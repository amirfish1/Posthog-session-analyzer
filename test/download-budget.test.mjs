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

async function download(t, batches, { scheduled = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'posthog-download-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, 'download-posthog-session.mjs');
  for (const name of ['download-posthog-session.mjs', 'parse-posthog-session.mjs']) {
    await writeFile(join(dir, name), await readFile(new URL(`../${name}`, import.meta.url)));
  }
  await writeFile(join(dir, '.env.local'), 'POSTHOG_PERSONAL_API_KEY=phx_fixture\n');
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.endsWith('/snapshots')) return res.end('{}');
    if (!url.search) {
      const sources = Array.from({ length: 15 * batches.length }, (_, blob_key) => ({ blob_key }));
      return res.end(JSON.stringify({ sources }));
    }
    const batchIndex = Number(url.searchParams.get('start_blob_key')) / 15;
    // No Content-Length, so the downloader needs to enforce the actual bytes.
    for (const part of batches[batchIndex]) res.write(part);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    dir,
    result: exec(process.execPath, [script, session, dir], {
      env: {
        ...process.env,
        POSTHOG_HOST: `http://127.0.0.1:${server.address().port}`,
        POSTHOG_DOWNLOAD_DEADLINE_MS: scheduled ? String(Date.now() + 25_000) : '',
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
