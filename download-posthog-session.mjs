#!/usr/bin/env node

/**
 * download-posthog-session.mjs
 * 
 * Downloads a PostHog Session Recording directly from the PostHog API
 * using the key from .env.local, decompresses the snapshot data, merges them,
 * and automatically calls parse-posthog-session.mjs to generate a Markdown timeline.
 * 
 * Usage:
 *   node scripts/download-posthog-session.mjs <session_id> [output_dir]
 */

import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const args = process.argv.slice(2);
if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
  console.log(`
Usage:
  node scripts/download-posthog-session.mjs <session_id> [output_dir]

Options:
  <session_id>    The PostHog Session Recording UUID (e.g. 019f1f46-f22b-78b4-a9f5-3a505182331c)
  [output_dir]    (Optional) Directory where JSON and MD report should be saved. Defaults to current directory.
`);
  process.exit(0);
}

const sessionId = args[0];
const outputDir = args[1] ? path.resolve(args[1]) : process.cwd();

// Load POSTHOG_PERSONAL_API_KEY from .env.local
const envPath = path.resolve(__dirname, './.env.local');
if (!fs.existsSync(envPath)) {
  console.error(`Error: .env.local file not found at "${envPath}"`);
  process.exit(1);
}

const envContent = fs.readFileSync(envPath, 'utf8');
const apiKeyMatch = envContent.match(/POSTHOG_PERSONAL_API_KEY\s*=\s*(phx_[a-zA-Z0-9]+)/);
if (!apiKeyMatch) {
  console.error('Error: POSTHOG_PERSONAL_API_KEY not found in .env.local');
  process.exit(1);
}
const apiKey = apiKeyMatch[1];
// Defaults target the BookYourMat project. Other tools (e.g.
// stramp-posthog-watch) can point the same downloader at a different project
// via env vars without touching this file's BYM behavior.
const projectId = Number(process.env.POSTHOG_PROJECT_ID || 334176); // Scoped project ID for BookYourMat
const host = process.env.POSTHOG_HOST || 'https://us.posthog.com';

const MAX_RETRIES = 5;
// A batch caller can hand us its absolute deadline. Interactive downloads
// retain their existing retry policy when no deadline was supplied.
const deadline = Number(process.env.POSTHOG_DOWNLOAD_DEADLINE_MS) || Infinity;

// Scheduled callers share their service cgroup with the downloader and parser.
// Budget both response bytes and embedded gzip expansion across all blob batches.
const batchMode = Number.isFinite(deadline);
let snapshotBytesLeft = 32 * 1024 * 1024;
class ReplayTooLarge extends Error {}
// A caller that only reads the start of a timeline (the studio digest keeps
// 9,000 characters) can ask for the replay's prefix up to the budget instead
// of nothing. Without this an all-day tab lost its timeline after spending
// ~10 batch requests of the shared snapshot quota (OPS-1952).
const keepPrefix = batchMode && process.env.POSTHOG_DOWNLOAD_KEEP_PREFIX === '1';
// Optional [from, to] in epoch ms: fetch only blobs whose recorded time
// overlaps it, when the sources list carries timestamps.
const windowFrom = Number(process.env.POSTHOG_DOWNLOAD_FROM_MS) || -Infinity;
const windowTo = Number(process.env.POSTHOG_DOWNLOAD_TO_MS) || Infinity;

function blobsInWindow(blobs, from = windowFrom, to = windowTo) {
  if (from === -Infinity && to === Infinity) return blobs;
  const kept = blobs.filter((b) => {
    const start = Date.parse(b.start_timestamp);
    const end = Date.parse(b.end_timestamp);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return true;
    return end >= from && start <= to;
  });
  return kept.length ? kept : blobs;
}

class PosthogThrottled extends Error {
  constructor(retryAt) {
    super('PostHog 429 throttled');
    this.retryAt = retryAt;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// PostHog throttles this endpoint; DRF's 429 response carries a `Retry-After`
// header in seconds (and repeats the number in the body, e.g. "Request was
// throttled. Expected available in 15 seconds."). Batches were previously
// fired back-to-back regardless of that hint, so once a session hit one 429
// every remaining batch in the same run failed too — 9 of 12 sessions in one
// digest came back as "(download/parse failed: ... 429 ...)" with no
// timeline. Honor the hint (falling back to a fixed delay if it's absent)
// and retry before giving up.
function retryAfterSeconds(res, bodyText) {
  const header = res.headers.get('retry-after');
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds;
    const when = Date.parse(header);
    if (Number.isFinite(when)) return Math.max(0, (when - Date.now()) / 1000);
  }
  const match = bodyText.match(/available in (\d+(?:\.\d+)?) seconds?/i);
  if (match) return Number(match[1]);
  return 15;
}

// PostHog also returns transient 5xx ("Queries are a little too busy right
// now...") during busy hours, with no Retry-After header. These were thrown
// immediately (unlike 429s, which already retry above) — one busy-hour 503
// dropped a session's timeline from the digest with no retry at all. Same
// fixed backoff as the no-header 429 fallback.
const RETRYABLE_5XX = new Set([502, 503, 504]);
const FIXED_BACKOFF_SEC = 15;

async function fetchWithRetry(url, parse) {
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const res = await fetch(url, {
      headers: { 'Authorization': `Bearer ${apiKey}` }
    });
    if (res.status === 429) {
      const bodyText = await res.text();
      const waitSec = retryAfterSeconds(res, bodyText);
      const retryAt = Date.now() + Math.ceil(waitSec * 1000);
      if (deadline !== Infinity && (retryAt >= deadline || attempt === MAX_RETRIES)) {
        throw new PosthogThrottled(retryAt);
      }
      if (attempt === MAX_RETRIES) {
        throw new Error(`API returned HTTP 429 after ${MAX_RETRIES} attempts: ${bodyText}`);
      }
      console.warn(`  Throttled (429) — waiting ${waitSec}s before retry ${attempt + 1}/${MAX_RETRIES}...`);
      await sleep(waitSec * 1000);
      continue;
    }
    if (RETRYABLE_5XX.has(res.status)) {
      const bodyText = await res.text();
      if (attempt === MAX_RETRIES) {
        throw new Error(`API returned HTTP ${res.status} after ${MAX_RETRIES} attempts: ${bodyText}`);
      }
      console.warn(`  Server busy (${res.status}) — waiting ${FIXED_BACKOFF_SEC}s before retry ${attempt + 1}/${MAX_RETRIES}...`);
      await sleep(FIXED_BACKOFF_SEC * 1000);
      continue;
    }
    if (!res.ok) {
      throw new Error(`API returned HTTP ${res.status}: ${await res.text()}`);
    }
    return parse(res);
  }
}

async function requestJson(url) {
  return fetchWithRetry(url, (res) => res.json());
}

async function requestText(url) {
  return fetchWithRetry(url, async (res) => {
    if (!batchMode) return res.text();
    if (!res.body) return '';
    const chunks = [];
    for await (const chunk of res.body) {
      snapshotBytesLeft -= chunk.byteLength;
      if (snapshotBytesLeft < 0) throw new ReplayTooLarge();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  });
}

function inflateSnapshot(buffer) {
  if (!batchMode) return zlib.gunzipSync(buffer);
  if (snapshotBytesLeft === 0) throw new ReplayTooLarge();
  try {
    const bytes = zlib.gunzipSync(buffer, { maxOutputLength: snapshotBytesLeft });
    snapshotBytesLeft -= bytes.length;
    return bytes;
  } catch (error) {
    if (error.code === 'ERR_BUFFER_TOO_LARGE') throw new ReplayTooLarge();
    throw error;
  }
}

async function main() {
  try {
    console.log(`--- Fetching Metadata for Session ${sessionId} ---`);
    const metaUrl = `${host}/api/projects/${projectId}/session_recordings/${sessionId}`;
    const meta = await requestJson(metaUrl);
    console.log(`Recording User: ${meta.person?.properties?.email || meta.person?.name || 'Anonymous'}`);
    console.log(`Duration: ${meta.duration}s`);
    
    console.log(`\n--- Fetching Snapshot Blobs List ---`);
    const sourcesUrl = `${metaUrl}/snapshots`;
    const sourcesData = await requestJson(sourcesUrl);
    const blobs = sourcesData.sources || [];
    console.log(`Found ${blobs.length} blobs in this session.`);
    if (blobs.length === 0) {
      console.error('Error: No snapshot blobs found for this session.');
      return;
    }
    
    const wanted = blobsInWindow(blobs);
    if (wanted.length < blobs.length) console.log(`Keeping ${wanted.length} of ${blobs.length} blobs inside the requested window.`);
    const blobKeys = wanted.map(b => b.blob_key);
    console.log('Blob keys to fetch:', blobKeys.join(', '));
    
    // PostHog rejects a scripted (personal API key) range spanning more than 20
    // keys, and every batch request counts against the plan's snapshot rate
    // limit (60/hour on the free tier), so use the whole 20 (OPS-1961).
    const batchSize = 20;
    let allSnapshots = [];
    let truncated = null;
    
    for (let i = 0; i < blobKeys.length && !truncated; i += batchSize) {
      const batch = blobKeys.slice(i, i + batchSize);
      const startKey = batch[0];
      const endKey = batch[batch.length - 1];
      const batchUrl = `${metaUrl}/snapshots?source=blob_v2&start_blob_key=${startKey}&end_blob_key=${endKey}`;
      
      console.log(`Fetching batch ${Math.floor(i / batchSize) + 1}... (blobs ${startKey} to ${endKey})`);
      let rawText;
      try {
        rawText = await requestText(batchUrl);
      } catch (err) {
        if (!(err instanceof ReplayTooLarge) || !keepPrefix || allSnapshots.length === 0) throw err;
        truncated = { blobsFetched: i, blobsTotal: blobs.length };
        break;
      }
      
      // PostHog snapshot API returns JSON Lines (JSONL) where each line is: [windowId, eventObject]
      const lines = rawText.split('\n').filter(line => line.trim().length > 0);
      console.log(`  Received ${lines.length} lines.`);
      
      for (const [index, line] of lines.entries()) {
        try {
          const parsed = JSON.parse(line);
          if (!Array.isArray(parsed) || parsed.length < 2) continue;
          
          const windowId = parsed[0];
          const eventObject = parsed[1];
          eventObject.windowId = windowId;
          
          // Decompress data if it is GZIP compressed
          if (eventObject.data && typeof eventObject.data === 'string') {
            const buffer = Buffer.from(eventObject.data, 'binary');
            if (buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
              const decompressed = inflateSnapshot(buffer);
              eventObject.data = JSON.parse(decompressed.toString('utf8'));
            }
          }
          
          allSnapshots.push(eventObject);
        } catch (err) {
          if (!(err instanceof ReplayTooLarge)) {
            console.warn(`  Warning: Failed to parse line ${index + 1} in batch: ${err.message}`);
            continue;
          }
          if (!keepPrefix || allSnapshots.length === 0) throw err;
          truncated = { blobsFetched: i, blobsTotal: blobs.length };
          break;
        }
      }
    }
    if (truncated) {
      truncated.blobsSkippedOutsideWindow = blobs.length - wanted.length;
      console.error('POSTHOG_REPLAY_TRUNCATED');
    }
    
    console.log(`\nTotal events decompressed & merged: ${allSnapshots.length}`);
    
    // Construct standard JSON export format
    const outputJSON = {
      version: '2023-04-28',
      data: {
        id: sessionId,
        person: {
          id: meta.person?.id || 0,
          name: meta.person?.name || '',
          distinct_ids: meta.distinct_id ? [meta.distinct_id] : [],
          properties: meta.person?.properties || {}
        },
        snapshots: allSnapshots,
        ...(truncated && { truncated }),
      }
    };
    
    // Save JSON file
    const jsonPath = path.join(outputDir, `posthog-session-${sessionId}.json`);
    fs.writeFileSync(jsonPath, JSON.stringify(outputJSON, null, batchMode ? 0 : 2));
    console.log(`Saved raw session recording JSON to:\n👉 "${jsonPath}"`);
    
    // Automatically run the parsing script
    console.log('\n--- Generating Markdown Timeline Report ---');
    const parserPath = path.join(__dirname, 'parse-posthog-session.mjs');
    const mdPath = path.join(outputDir, `posthog-session-${sessionId}.timeline.md`);
    
    execSync(`node "${parserPath}" "${jsonPath}" "${mdPath}"`, { stdio: 'inherit' });
    
  } catch (error) {
    if (error instanceof ReplayTooLarge) {
      console.error('POSTHOG_REPLAY_TOO_LARGE');
      process.exitCode = 76;
      return;
    }
    if (error instanceof PosthogThrottled) {
      console.error(`POSTHOG_RETRY_AT_MS=${error.retryAt}`);
      process.exitCode = 75;
      return;
    }
    console.error('\n❌ Execution failed:', error.message);
    process.exit(1);
  }
}

main();
