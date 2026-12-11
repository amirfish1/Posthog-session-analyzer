import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const parser = fileURLToPath(new URL('../parse-posthog-session.mjs', import.meta.url));

test('checkout replay distinguishes a captured status, a start without a response, and an HTTP failure', (t) => {
  const timestamp = Date.parse('2026-12-10T18:00:00Z');
  const url = 'https://example.com/api/v1/pilates/public/purchase';
  const start = {
    name: `${url}/start`, method: 'POST', initiatorType: 'fetch',
    startTime: 100, duration: 218, responseEnd: 318,
  };
  const data = { snapshots: [
    { type: 4, timestamp, windowId: 'w1', data: { href: 'https://example.com/checkout' } },
    {
      type: 6, timestamp: timestamp + 500, windowId: 'w1',
      data: { plugin: 'rrweb/network@1', payload: { requests: [
        { ...start, method: undefined, responseStatus: 200, isInitial: true },
        { ...start, status: 200 },
        { name: `${url}/start`, method: 'POST', startTime: 350, responseStatus: 0, status: 0 },
        { name: `${url}/pay`, method: 'POST', startTime: 410, duration: 10, responseStatus: 503 },
      ] } },
    },
  ] };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-checkout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'replay.json');
  const output = path.join(dir, 'timeline.md');
  fs.writeFileSync(input, JSON.stringify({ data }));

  execFileSync(process.execPath, [parser, input, output], { stdio: 'ignore' });
  const timeline = fs.readFileSync(output, 'utf8');
  assert.match(timeline, /POST .*\/purchase\/start \(Status: 200\)` \(x1\)/);
  assert.equal([...timeline.matchAll(/\/purchase\/start \(Status:/g)].length, 2);
  assert.match(timeline, /POST .*\/purchase\/start \(Status: no response captured/);
  assert.match(timeline, /POST .*\/purchase\/pay \(Status: 503\)/);
});
