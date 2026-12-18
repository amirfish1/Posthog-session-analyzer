import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

const exec = promisify(execFile);
const session = '00000000-0000-4000-8000-000000000000';
const MiB = 1024 * 1024;
const snapshot = (data) => JSON.stringify(['window', { type: 4, timestamp: 1760000000000, data }]) + '\n';

async function download(t, batches, { scheduled = true, env = {}, sources: sourceList } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'posthog-download-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, 'download-posthog-session.mjs');
  for (const name of ['download-posthog-session.mjs', 'parse-posthog-session.mjs']) {
    await writeFile(join(dir, name), await readFile(new URL(`../${name}`, import.meta.url)));
  }
  await writeFile(join(dir, '.env.local'), 'POSTHOG_PERSONAL_API_KEY=phx_fixture\n');
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.endsWith('/snapshots')) return res.end('{}');
    if (!url.search) {
      const sources = sourceList ?? Array.from({ length: 15 * batches.length }, (_, blob_key) => ({ blob_key }));
      requests.push('sources');
      return res.end(JSON.stringify({ sources }));
    }
    requests.push(`${url.searchParams.get('start_blob_key')}-${url.searchParams.get('end_blob_key')}`);
    const batchIndex = Math.floor(Number(url.searchParams.get('start_blob_key')) / 15);
    // No Content-Length, so the downloader needs to enforce the actual bytes.
    for (const part of batches[batchIndex]) res.write(part);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    dir,
    requests,
    result: exec(process.execPath, [script, session, dir], {
      env: {
        ...process.env,
        POSTHOG_HOST: `http://127.0.0.1:${server.address().port}`,
        POSTHOG_DOWNLOAD_DEADLINE_MS: scheduled ? String(Date.now() + 25_000) : '',
        ...env,
      },
      timeout: 25_000,
    }),
  };
}

test('batch download stops on the cumulative streamed response size', async (t) => {
  const padding = Buffer.alloc(17 * MiB, ' ');
  const { dir, result } = await download(t, [[padding, '\n'], [padding, '\n']]);
  await assert.rejects(result, { code: 76, stderr: /POSTHOG_REPLAY_TOO_LARGE/ });
  assert.equal((await readdir(dir)).some((name) => name.startsWith('posthog-session-')), false);
});

test('batch download stops before parsing an oversize expanded gzip snapshot', async (t) => {
  const inflated = Buffer.concat([Buffer.from('"'), Buffer.alloc(33 * MiB, 'x'), Buffer.from('"')]);
  const compressed = gzipSync(inflated).toString('latin1');
  const { dir, result } = await download(t, [[snapshot(compressed)]]);
  await assert.rejects(result, { code: 76, stderr: /POSTHOG_REPLAY_TOO_LARGE/ });
  assert.equal((await readdir(dir)).some((name) => name.startsWith('posthog-session-')), false);
});

test('ordinary compressed snapshots still produce the same export and timeline in either mode', async (t) => {
  const event = { href: 'https://example.invalid/book', width: 900 };
  const compressed = gzipSync(JSON.stringify(event)).toString('latin1');
  const outputs = [];
  for (const scheduled of [true, false]) {
    const { dir, result } = await download(t, [[snapshot(compressed)]], { scheduled });
    await result;
    const prefix = join(dir, `posthog-session-${session}`);
    const raw = JSON.parse(await readFile(`${prefix}.json`, 'utf8'));
    const timeline = await readFile(`${prefix}.timeline.md`, 'utf8');
    assert.deepEqual(raw.data.snapshots[0].data, event);
    assert.equal(raw.data.snapshots[0].windowId, 'window');
    outputs.push({ raw, timeline });
  }
  assert.deepEqual(outputs[0], outputs[1]);
});

// OPS-1952: an all-day tab used to lose its whole timeline AND spend the
// snapshot quota the next replays needed. A caller that reads only the start
// of the timeline gets the prefix that fits, and no further batch requests.
test('a prefix-keeping batch download returns the events before the budget and stops fetching', async (t) => {
  const small = snapshot({ href: 'https://example.invalid/book/first', width: 900 });
  const padding = Buffer.alloc(33 * MiB, ' ');
  const tail = snapshot({ href: 'https://example.invalid/never-fetched', width: 900 });
  const { dir, requests, result } = await download(t, [[small], [padding, '\n'], [tail]], {
    env: { POSTHOG_DOWNLOAD_KEEP_PREFIX: '1' },
  });
  const { stderr } = await result;
  assert.match(stderr, /POSTHOG_REPLAY_TRUNCATED/);
  const raw = JSON.parse(await readFile(join(dir, `posthog-session-${session}.json`), 'utf8'));
  assert.deepEqual(raw.data.snapshots.map((s) => s.data.href), ['https://example.invalid/book/first']);
  assert.equal(raw.data.truncated.blobsTotal, 45);
  assert.equal(requests.includes('30-44'), false);
  const timeline = await readFile(join(dir, `posthog-session-${session}.timeline.md`), 'utf8');
  assert.match(timeline, /book\/first/);
  assert.match(timeline, /REPLAY_TRUNCATED/);
});

test('a requested window fetches only the blobs that overlap it', async (t) => {
  const at = (minute) => new Date(Date.UTC(2026, 11, 17, 12, minute)).toISOString();
  const sources = Array.from({ length: 30 }, (_, blob_key) => ({
    blob_key, start_timestamp: at(blob_key), end_timestamp: at(blob_key + 1),
  }));
  const event = snapshot({ href: 'https://example.invalid/book', width: 900 });
  const { requests, result } = await download(t, [[event], [event]], {
    sources,
    env: {
      POSTHOG_DOWNLOAD_FROM_MS: String(Date.parse(at(20))),
      POSTHOG_DOWNLOAD_TO_MS: String(Date.parse(at(40))),
    },
  });
  await result;
  assert.deepEqual(requests, ['sources', '19-29']);
});
