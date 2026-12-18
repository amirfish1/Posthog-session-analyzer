#!/usr/bin/env node

/**
 * parse-posthog-session.mjs
 * 
 * A utility script to parse a raw PostHog Session Recording Player export file (.json)
 * and generate a high-level, human-readable timeline report (Markdown).
 * 
 * Usage:
 *   node scripts/parse-posthog-session.mjs <input_path.json> [output_path.md]
 */

import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

/**
 * PostHog records a clicked element twice as source-5 "input" events: once as a
 * JSON blob ({classList, imageUrl, innerText, tag, ...}) carrying the element's
 * REAL text, and once as a flattened copy with every digit run replaced by "0"
 * ("50 min / $80" -> "0 min$0"). The blob's innerText sat past the 500-char
 * display cut behind classList/imageUrl, so only the masked twin was readable
 * and the digest reported class cards rendering "0 min · $0" (BECKY-1826).
 * Lead with innerText, and drop the masked twin when its blob is present.
 */
export function readableInputText(text) {
  if (typeof text !== 'string' || !text.trimStart().startsWith('{')) return text;
  try {
    const o = JSON.parse(text);
    if (o && typeof o.innerText === 'string') {
      const label = o.innerText.split('\n').map((l) => l.trim()).filter(Boolean).join(' / ');
      return `<${o.tag || 'element'}> ${label}`;
    }
  } catch {}
  return text;
}

const maskDigits = (t) => t.replace(/\s+/g, '').replace(/\d+/g, '0');

export function isDigitMaskedTwin(e, timeline) {
  if (!e.rawText || e.rawText.trimStart().startsWith('{')) return false;
  const masked = e.rawText.replace(/\s+/g, '');
  return timeline.some((o) =>
    o !== e && o.type === 'INPUT' && o.win === e.win && Math.abs(o.ts - e.ts) <= 50 &&
    o.rawText && o.rawText.trimStart().startsWith('{') &&
    (() => { try { const j = JSON.parse(o.rawText); return typeof j.innerText === 'string' && maskDigits(j.innerText) === masked && maskDigits(j.innerText) !== j.innerText.replace(/\s+/g, ''); } catch { return false; } })(),
  );
}

/**
 * rrweb mutation payloads (`adds`, `texts`, `attributes`) arrive from PostHog
 * as gzip blobs packed into latin-1 strings, not arrays. Without unpacking
 * them, nothing that renders AFTER page load — a modal, a checkout step, an
 * inline form — is visible in the timeline: clicks inside it count as bare
 * numbers, and the digest concluded a client's checkout waiver "never came
 * up" when the recording shows it rendering at once (BECKY-1948: she could
 * not reach the signature field below the fold).
 */
export function unpackMutationField(v) {
  if (Array.isArray(v)) return v;
  if (typeof v !== 'string' || !v) return [];
  try {
    const out = JSON.parse(zlib.gunzipSync(Buffer.from(v, 'latin1')).toString('utf8'));
    return Array.isArray(out) ? out : [];
  } catch {
    return [];
  }
}

const LABEL_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'button', 'label']);

function orderSiblings(siblings) {
  if (siblings.size < 2) return [...siblings.keys()];
  const before = new Map();
  const after = new Map();
  const anchored = new Set();
  for (const [id, links] of siblings) {
    const { nextId, previousId } = links ?? {};
    const hasNext = nextId !== -1 && nextId !== id && siblings.has(nextId);
    // A reciprocal previousId describes the same relation as its peer's nextId.
    const hasPrevious = previousId !== -1 && previousId !== id && siblings.has(previousId)
      && siblings.get(previousId)?.nextId !== id;
    const anchor = hasNext ? nextId : hasPrevious ? previousId : undefined;
    if (anchor === undefined) continue;
    const side = hasNext ? before : after;
    if (!side.has(anchor)) side.set(anchor, []);
    side.get(anchor).push(id);
    anchored.add(id);
  }
  if (anchored.size === 0) return [...siblings.keys()];

  // Keep unanchored nodes in serialized/arrival order and emit linked siblings
  // around their anchor. An explicit stack handles long chains of flat adds.
  const order = [];
  const stack = [...siblings.keys()].filter(id => !anchored.has(id)).reverse().map(id => [id, false]);
  while (stack.length) {
    const [id, emit] = stack.pop();
    if (emit) {
      order.push(id);
      continue;
    }
    for (const child of after.get(id) ?? []) stack.push([child, false]);
    stack.push([id, true]);
    const preceding = before.get(id) ?? [];
    for (let i = preceding.length - 1; i >= 0; i -= 1) stack.push([preceding[i], false]);
  }
  // An incomplete or contradictory replay can leave a cycle with no anchor.
  if (order.length < siblings.size) {
    const emitted = new Set(order);
    for (const id of siblings.keys()) {
      if (!emitted.has(id)) order.push(id);
    }
  }
  return order;
}

/**
 * Headings, buttons and form labels inside newly added DOM — enough to say
 * which dialog/step the user was looking at, without dumping body copy.
 */
export function shownUiLabels(adds) {
  // rrweb flattens an inserted subtree: each descendant is its own add entry
  // pointing at its parent, so rebuild the tree before reading any text.
  const nodes = new Map();
  const kids = new Map();
  const register = (n, pid, links) => {
    if (!n || typeof n !== 'object' || n.id == null) return;
    nodes.set(n.id, n);
    if (pid != null) {
      if (!kids.has(pid)) kids.set(pid, new Map());
      kids.get(pid).set(n.id, links);
    }
    (n.childNodes || []).forEach((c) => register(c, n.id));
  };
  for (const a of unpackMutationField(adds)) register(a?.node, a?.parentId, a);
  const orderedKids = new Map();
  for (const [pid, siblings] of kids) orderedKids.set(pid, orderSiblings(siblings));
  const textOf = (id, depth = 0) => {
    const n = nodes.get(id);
    if (!n || depth > 12) return '';
    if (n.type === 3) return n.textContent || '';
    return (orderedKids.get(id) || []).map((c) => textOf(c, depth + 1)).join('');
  };
  const labels = [];
  for (const n of nodes.values()) {
    if (n.type !== 2) continue;
    const tag = String(n.tagName).toLowerCase();
    if (LABEL_TAGS.has(tag)) {
      const t = textOf(n.id).replace(/\s+/g, ' ').trim();
      if (t) labels.push(t.length > 80 ? t.slice(0, 80) + '…' : t);
    } else if (tag === 'input' && n.attributes?.placeholder) {
      labels.push(`[field: ${n.attributes.placeholder}]`);
    }
  }
  return [...new Set(labels)];
}


// Parse command line arguments
const args = process.argv.slice(2);
if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
  console.log(`
Usage:
  node scripts/parse-posthog-session.mjs <input_path.json> [output_path.md]

Options:
  <input_path.json>   Path to the exported PostHog session recording JSON.
  [output_path.md]    (Optional) Path to save the Markdown report. Defaults to input path with .timeline.md extension.
`);
  process.exit(0);
}

const inputPath = path.resolve(args[0]);
const outputPath = args[1] 
  ? path.resolve(args[1]) 
  : inputPath.replace(/\.json$/i, '') + '.timeline.md';

if (!fs.existsSync(inputPath)) {
  console.error(`Error: File not found at "${inputPath}"`);
  process.exit(1);
}

console.log(`Reading "${inputPath}"...`);
let rawData;
try {
  rawData = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
} catch (e) {
  console.error(`Error parsing JSON file: ${e.message}`);
  process.exit(1);
}

const fileData = rawData.data || rawData;
if (!fileData || !fileData.snapshots) {
  console.error('Error: Invalid format. Could not find "snapshots" array inside JSON.');
  process.exit(1);
}

const person = fileData.person || {};
const personProperties = person.properties || {};
const email = personProperties.email || person.name || 'Anonymous User';
const orgId = personProperties.organization_id || 'N/A';
const browser = personProperties.$browser || 'Unknown';
const os = personProperties.$os || 'Unknown';
const device = personProperties.$device_type || 'Unknown';
const location = `${personProperties.$geoip_city_name || 'Unknown'}, ${personProperties.$geoip_subdivision_1_name || ''} (${personProperties.$geoip_country_code || ''})`.replace(/, \(\)/, '');

console.log(`Processing ${fileData.snapshots.length} player events...`);

const timeline = [];

/**
 * PostHog emits every network request TWICE: once as the captured request
 * (carrying `method` and the request/response headers) and once as a bare
 * PerformanceResourceTiming replayed out of the browser's buffer, flagged
 * `isInitial: true` and carrying NO method. Both describe the same request —
 * identical `startTime`, `duration` and HTTP status, differing only in
 * `timeOrigin`/`timestamp`.
 *
 * Emitting both used to do two kinds of damage in the report:
 *  - the method-less copy fell through `r.method || 'GET'` and rendered a
 *    second, invented line with the WRONG VERB. A single failing
 *    `POST /api/.../preview` printed as both a POST 500 and a GET 500, and the
 *    twice-daily studio digest filed that phantom GET as a real broken
 *    endpoint (BECKY-1425, 2026-09-07 — the route exports no GET at all).
 *  - every request's `(xN)` occurrence count was doubled.
 *
 * Key each request on its identity and prefer the copy that records the verb.
 */
const seenNetworkEntries = new Map();

function recordedHttpStatus({ responseStatus, status }) {
  // Performance entries use responseStatus. Fetch captures can use status.
  // Zero is a browser sentinel for an unavailable HTTP status.
  for (const value of [responseStatus, status]) {
    if (typeof value === 'number' || (typeof value === 'string' && /^[1-5]\d{2}$/.test(value))) {
      const code = Number(value);
      if (Number.isInteger(code) && code >= 100 && code <= 599) return code;
    }
  }
  return undefined;
}

/**
 * One PostHog recording can contain snapshots from SEVERAL browser tabs —
 * every snapshot carries a top-level `windowId`, and PostHog merges all
 * windows of a session into one export. Treating the merged stream as a
 * single page sequence manufactures phantom navigations: a parked /login
 * tab's periodic checkpoints interleave with the active dashboard tab and
 * read as "dashboard -> /login -> dashboard", i.e. a mid-session sign-out
 * bounce that never happened (BECKY-1701, 2026-09-23 — the dashboard kept
 * issuing API calls throughout the "/login" segments because it was a
 * different tab). Every event is therefore tagged with its window and the
 * timeline is segmented per tab.
 */
const NO_WINDOW = 'default';

/**
 * When the recorder starts it replays the tab's whole performance buffer as
 * `isInitial` entries — including requests made long BEFORE this recording,
 * all stamped with the recording's own snapshot time. A Mobile Safari tab kept
 * open for days carried a 400 from a swap attempt into a later session, and
 * the digest reported it as happening "9:05 AM, on a screen she had been
 * working for several minutes" (BECKY-1892 — the entry's own timing said
 * three days earlier). Mark those entries so nobody places them in-session.
 * Safari pauses this clock while a tab sleeps, so the computed time is only a
 * lower bound — "earlier than this recording", not an exact moment.
 */
const recordingStartTs = fileData.snapshots.reduce(
  (min, s) => (s.timestamp && s.timestamp < min ? s.timestamp : min),
  Infinity,
);
function preRecordingAt(r) {
  if (!r.isInitial) return null;
  const at = r.timeOrigin != null && r.startTime != null ? r.timeOrigin + r.startTime : r.timestamp;
  return Number.isFinite(at) && at < recordingStartTs - 60_000 ? at : null;
}

fileData.snapshots.forEach(s => {
  const ts = s.timestamp;
  if (!ts) return;
  const win = s.windowId || NO_WINDOW;

  // Page view / URL change (Type 4 Meta)
  if (s.type === 4 && s.data && s.data.href) {
    timeline.push({
      ts,
      type: 'NAV',
      url: s.data.href,
      win
    });
  }

  // URL Changed (Type 5 Custom tag: $url_changed)
  if (s.type === 5 && s.data && (s.data.tag === '$url_changed' || s.data.tag === '$pageview')) {
    let url = '';
    if (typeof s.data.payload === 'string') {
      url = s.data.payload;
    } else if (s.data.payload && s.data.payload.current_url) {
      url = s.data.payload.current_url;
    } else if (s.data.href) {
      url = s.data.href;
    }
    if (url) {
      timeline.push({
        ts,
        type: 'NAV',
        url,
        win
      });
    }
  }
  
  // Network Request (Type 6 rrweb/network@1)
  if (s.type === 6 && s.data && s.data.plugin === 'rrweb/network@1' && s.data.payload && s.data.payload.requests) {
    s.data.payload.requests.forEach(r => {
      const name = r.name || '';
      if (!name) return;
      
      // Filter out static resources and external trackers
      const isStatic = /\.(png|jpg|jpeg|gif|svg|woff2|woff|ttf|css|js)/i.test(name) || name.includes('/_next/') || name.includes('/static/');
      const isTracker = name.includes('posthog') || name.includes('google-analytics') || name.includes('facebook.com') || name.includes('hotjar') || name.includes('doubleclick') || name.includes('google.com/pagead');
      
      if (!isStatic && !isTracker) {
        // See seenNetworkEntries above: the same request arrives twice and only
        // one copy knows its method. The window is part of the identity — two
        // tabs issuing the same request are two real requests.
        const status = recordedHttpStatus(r);
        const identity = `${win}|${name}|${r.startTime}|${r.duration}|${status}`;
        const previous = seenNetworkEntries.get(identity);
        if (previous && (previous.methodCaptured || !r.method)) return;

        const entry = {
          ts,
          type: 'API',
          url: name,
          win,
          // Only default to GET when the entry is one the browser never had a
          // method for (navigations, scripts, iframes). Never invent a verb for
          // a fetch/XHR — a wrong verb reads as a different endpoint.
          method: r.method || (/^(fetch|xmlhttprequest)$/i.test(r.initiatorType || '') ? '(method not captured)' : 'GET'),
          methodCaptured: Boolean(r.method),
          status,
          // The network plugin emits a request-start record at fetch time even
          // when no response ever arrives (dead connection, hang, abort) — such
          // records lack responseEnd/duration. Distinguish them from a captured
          // response. A missing response is NOT proof the request failed: the
          // recorder also drops responses that did arrive (a Mobile Safari
          // inbox poll logged 22 start-only records while Vercel served every
          // one 200, BECKY-1827). It is a lead to confirm server-side — for a
          // write, the row's updated_at (BECKY-1821); for a read, request logs.
          responded: status != null || r.responseEnd != null || r.duration != null,
          preRecordingAt: preRecordingAt(r),
        };
        if (previous) {
          Object.assign(previous, entry);
        } else {
          seenNetworkEntries.set(identity, entry);
          timeline.push(entry);
        }
      }
    });
  }
  
  // Inputs (Type 3 source 5)
  if (s.type === 3 && s.data && s.data.source === 5) {
    if (s.data.text && s.data.text.trim().length > 0) {
      timeline.push({
        ts,
        type: 'INPUT',
        nodeId: s.data.id,
        text: readableInputText(s.data.text),
        rawText: s.data.text,
        win
      });
    }
  }
  
  // UI rendered after load (Type 3 source 0 mutation) — see shownUiLabels.
  if (s.type === 3 && s.data && s.data.source === 0 && s.data.adds) {
    const labels = shownUiLabels(s.data.adds);
    if (labels.length) timeline.push({ ts, type: 'SHOWN', labels, win });
  }

  // Clicks (Type 3 source 2 type 2)
  if (s.type === 3 && s.data && s.data.source === 2 && s.data.type === 2) {
    timeline.push({
      ts,
      type: 'CLICK',
      nodeId: s.data.id,
      win
    });
  }

  // Console Logs/Errors (Type 6 rrweb/console@1)
  if (s.type === 6 && s.data && s.data.plugin === 'rrweb/console@1' && s.data.payload && s.data.payload.logs) {
    s.data.payload.logs.forEach(log => {
      if (log.level === 'error' || log.level === 'warn') {
        timeline.push({
          ts,
          type: 'CONSOLE',
          level: log.level,
          message: log.payload.join(' '),
          win
        });
      }
    });
  }
});

// Sort chronologically
timeline.sort((a, b) => a.ts - b.ts);

// Deduplicate consecutive navigation segments to same URL — PER WINDOW. A
// parked tab re-emits its current href on every ~5 min checkpoint; inside its
// own window those dedupe to one segment instead of looking like the user
// kept navigating back to it.
const dedupedNavs = [];
const lastNavUrlByWin = new Map();
timeline.forEach(e => {
  if (e.type === 'NAV') {
    const cleanUrl = e.url.split('?')[0]; // Compare without query parameters to prevent duplicates
    if (lastNavUrlByWin.get(e.win) !== cleanUrl) {
      dedupedNavs.push(e);
      lastNavUrlByWin.set(e.win, cleanUrl);
    }
  }
});

// Segment events by pageview, per window. A segment only absorbs events from
// its own tab — clicks and API calls in other tabs are parallel activity, not
// interactions on this page.
const navsByWin = new Map();
dedupedNavs.forEach(n => {
  if (!navsByWin.has(n.win)) navsByWin.set(n.win, []);
  navsByWin.get(n.win).push(n);
});

const segments = [];
navsByWin.forEach((navs, win) => {
  for (let i = 0; i < navs.length; i++) {
    const current = navs[i];
    const next = navs[i + 1];
    const startTime = current.ts;
    const endTime = next ? next.ts : Infinity;

    const segment = {
      url: current.url,
      startTime,
      endTime,
      win,
      clicks: 0,
      inputs: {},
      apiCalls: {},
      consoleErrors: [],
      shown: []
    };

    timeline.forEach(e => {
      if (e.win === win && e.ts >= startTime && e.ts < endTime) {
        if (e.type === 'CLICK') {
          segment.clicks++;
        } else if (e.type === 'INPUT') {
          if (isDigitMaskedTwin(e, timeline)) return;
          segment.inputs[e.nodeId] = e.text;
        } else if (e.type === 'API') {
          const statusLabel = e.status != null
            ? String(e.status)
            : e.responded === false
              ? 'no response captured — recorder saw only the request start; confirm server-side before calling it failed'
              : 'N/A';
          const before = e.preRecordingAt != null
            ? ` [BEFORE THIS RECORDING — replayed from the page's buffer; browser timing says ${new Date(e.preRecordingAt).toISOString()} or earlier, not during this session]`
            : '';
          const key = `${e.method} ${e.url.split('?')[0]} (Status: ${statusLabel})${before}`;
          segment.apiCalls[key] = (segment.apiCalls[key] || 0) + 1;
        } else if (e.type === 'SHOWN') {
          segment.shown.push(e);
        } else if (e.type === 'CONSOLE') {
          segment.consoleErrors.push(`[${e.level.toUpperCase()}] ${e.message}`);
        }
      }
    });

    segments.push(segment);
  }
});
segments.sort((a, b) => a.startTime - b.startTime);

// Label tabs by first activity so a multi-window recording reads as parallel
// pages, not one user teleporting between them.
const windowOrder = [];
segments.forEach(seg => {
  if (!windowOrder.includes(seg.win)) windowOrder.push(seg.win);
});
const windowLabel = new Map(windowOrder.map((w, i) => [w, `Tab ${i + 1}`]));
const multiWindow = windowOrder.length > 1;

// Generate Markdown report
let md = `# PostHog Session Onboarding Report
**User:** \`${email}\`  
**Organization ID:** \`${orgId}\`  
**Location:** ${location}  
**Environment:** ${device} (${browser} on ${os})  
**Analyzed Events:** ${fileData.snapshots.length} raw snapshots
${fileData.truncated ? `
> **Partial recording (REPLAY_TRUNCATED):** the download stopped at its size budget
> after ${fileData.truncated.blobsFetched} of ${fileData.truncated.blobsTotal} snapshot blobs, so this
> timeline covers only the start of the recording. Absence of a later step is unknown, not evidence it did not happen.
` : ''}${multiWindow ? `
> **This recording spans ${windowOrder.length} browser tabs.** Every row is one
> tab's page; rows in different tabs are PARALLEL pages open at the same time,
> not the user navigating. A tab that sits on one URL for the whole recording
> (e.g. a parked /login) appears as a single long segment — it is not a
> bounce back to that page.
` : ''}
---

## Onboarding Timeline Summary

| Time Spent | Page / URL Path |${multiWindow ? ' Tab |' : ''} Clicks | Inputs | API Calls |
| :--- | :--- |${multiWindow ? ' :--- |' : ''} :--- | :--- | :--- |
`;

segments.forEach(seg => {
  const durationSec = seg.endTime === Infinity ? 'End' : `${Math.round((seg.endTime - seg.startTime) / 1000)}s`;
  const urlPath = seg.url.replace(/^https?:\/\/[^\/]+/i, '');
  const apiCount = Object.values(seg.apiCalls).reduce((sum, count) => sum + count, 0);
  const inputCount = Object.keys(seg.inputs).length;

  md += `| **${durationSec}** | \`${urlPath || '/'}\` |${multiWindow ? ` ${windowLabel.get(seg.win)} |` : ''} ${seg.clicks} | ${inputCount} | ${apiCount} |\n`;
});

md += `\n---\n\n## Detailed Interaction Flow\n`;

segments.forEach(seg => {
  const durationSec = seg.endTime === Infinity ? 'End' : `${Math.round((seg.endTime - seg.startTime) / 1000)}s`;
  const timeString = new Date(seg.startTime).toISOString();

  md += `\n### 🌐 Page: \`${seg.url}\`${multiWindow ? ` (${windowLabel.get(seg.win)})` : ''}  \n`;
  md += `* **Time:** \`${timeString}\` (Duration: **${durationSec}**)\n`;
  md += `* **Clicks:** ${seg.clicks} interactions  \n`;
  
  // Log non-empty inputs
  const inputKeys = Object.keys(seg.inputs);
  if (inputKeys.length > 0) {
    md += `* **Form Inputs Filled:**\n`;
    inputKeys.forEach(id => {
      const val = seg.inputs[id];
      const displayVal = val.length > 500 ? val.substring(0, 500) + '...' : val;
      md += `  * Node #${id}: \`${displayVal}\`\n`;
    });
  }
  
  // UI that rendered after load: dialogs, checkout steps, inline forms.
  // Labels already reported earlier in the segment are skipped, so a list
  // that re-renders on every poll does not drown the steps that matter.
  if (seg.shown.length > 0) {
    const seen = new Set();
    const lines = [];
    seg.shown.forEach(e => {
      const fresh = e.labels.filter(l => !seen.has(l));
      fresh.forEach(l => seen.add(l));
      if (fresh.length) lines.push(`\`${new Date(e.ts).toISOString().slice(11, 19)}Z\` ${fresh.slice(0, 12).join(' · ')}`);
    });
    if (lines.length) {
      md += `* **UI that appeared after load (headings, buttons, fields):**\n`;
      lines.slice(0, 25).forEach(l => { md += `  * ${l}\n`; });
      if (lines.length > 25) md += `  * *...and ${lines.length - 25} more*\n`;
    }
  }

  // Log unique API calls
  const apiKeys = Object.keys(seg.apiCalls);
  if (apiKeys.length > 0) {
    md += `* **Key API Calls:**\n`;
    apiKeys.forEach(key => {
      md += `  * \`${key}\` (x${seg.apiCalls[key]})\n`;
    });
  }
  
  // Log Console errors/warnings
  if (seg.consoleErrors.length > 0) {
    md += `* **⚠️ Console Logs/Errors:**\n`;
    const uniqueErrors = Array.from(new Set(seg.consoleErrors)).slice(0, 10);
    uniqueErrors.forEach(err => {
      md += `  * \`${err}\`\n`;
    });
    if (seg.consoleErrors.length > 10) {
      md += `  * *...and ${seg.consoleErrors.length - 10} more console events*\n`;
    }
  }
});

fs.writeFileSync(outputPath, md);
console.log(`\nTimeline Markdown report successfully generated at:`);
console.log(`👉 "${outputPath}"`);
