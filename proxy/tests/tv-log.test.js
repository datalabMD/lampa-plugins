import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import express from 'express';
import { createTvLog, LIMITS } from '../tv-log.js';

const KEY = 'k'.repeat(24);
const ENV = { TV_LOG_KEY: KEY, TV_LOG_ORIGIN: 'https://lampa.example.test' };

async function fixture(t, env = ENV) {
  let clock = 1_000_000;
  const log = createTvLog(env, () => clock);
  const app = express();
  app.use('/debug/tv-log', express.raw({ type: '*/*', limit: '16kb' }), log.handler, log.errorHandler);
  const server = http.createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(r => server.close(r)); });
  const base = 'http://127.0.0.1:' + server.address().port + '/debug/tv-log';
  return {
    log, base,
    tick(ms) { clock += ms; },
    post(body, device = 'tv1') {
      const payload = typeof body === 'string' ? body : JSON.stringify({ d: device, e: body });
      return fetch(base, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: payload });
    },
    read(query = '') { return fetch(base + '?key=' + KEY + query); }
  };
}

const entry = (m, l = 'error') => ({ t: 1, l, m, n: 1 });

test('disabled without a strong key or https origin', async t => {
  for (const env of [{}, { TV_LOG_KEY: 'short', TV_LOG_ORIGIN: ENV.TV_LOG_ORIGIN }, { TV_LOG_KEY: KEY, TV_LOG_ORIGIN: 'http://x.test' }]) {
    const log = createTvLog(env);
    assert.equal(log.enabled, false);
    assert.equal(log.renderAddon(), '');
  }
  const f = await fixture(t, {});
  assert.equal((await f.post([entry('x')])).status, 404);
});

test('stores a batch and reads it back only with the key', async t => {
  const f = await fixture(t);
  assert.equal((await f.post([entry('boom'), entry('player.start', 'event')])).status, 204);
  assert.equal((await fetch(f.base)).status, 404);
  assert.equal((await fetch(f.base + '?key=wrong')).status, 404);
  const body = await (await f.read()).json();
  assert.deepEqual(body.entries.map(e => [e.d, e.l, e.m]), [['tv1', 'error', 'boom'], ['tv1', 'event', 'player.start']]);
  const later = await (await f.read('&since=' + body.entries[0].s)).json();
  assert.equal(later.entries.length, 1);
});

test('rate limits each device to one batch per interval', async t => {
  const f = await fixture(t);
  assert.equal((await f.post([entry('a')])).status, 204);
  assert.equal((await f.post([entry('b')])).status, 429);
  assert.equal((await f.post([entry('c')], 'tv2')).status, 204);
  f.tick(LIMITS.intervalMs);
  assert.equal((await f.post([entry('d')])).status, 204);
  const body = await (await f.read()).json();
  assert.deepEqual(body.entries.map(e => e.m), ['a', 'c', 'd']);
});

test('caps batch size, message length and rejects large or malformed bodies', async t => {
  const f = await fixture(t);
  const many = Array.from({ length: 80 }, (_, i) => entry('m' + i));
  assert.equal((await f.post(many)).status, 204);
  f.tick(LIMITS.intervalMs);
  assert.equal((await f.post([entry('x'.repeat(2000))], 'tv2')).status, 204);
  const body = await (await f.read()).json();
  assert.equal(body.entries.length, LIMITS.batchEntries + 1);
  assert.equal(body.entries.at(-1).m.length, LIMITS.messageChars);
  assert.equal((await f.post('{not json', 'tv3')).status, 400);
  assert.equal((await f.post('x'.repeat(LIMITS.bodyBytes + 10))).status, 413);
});

test('ring buffer stays within entry and size limits', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 40; i++) {
    f.tick(LIMITS.intervalMs);
    const res = await f.post(Array.from({ length: 25 }, () => entry('y'.repeat(LIMITS.messageChars))));
    assert.equal(res.status, 204);
  }
  const stats = f.log.stats();
  assert.ok(stats.size <= LIMITS.ringEntries);
  assert.ok(stats.chars <= LIMITS.ringChars);
  assert.ok(stats.dropped > 0);
  const cleared = await (await f.read('&clear=1')).json();
  assert.equal(cleared.cleared, true);
  assert.equal(f.log.stats().size, 0);
});

test('tracks a bounded number of clients', async t => {
  const f = await fixture(t);
  for (let i = 0; i < LIMITS.trackedClients + 20; i++) await f.post([entry('z')], 'dev' + i);
  assert.equal((await f.post([entry('again')], 'dev' + (LIMITS.trackedClients + 19))).status, 429);
});

test('renders the addon with the public endpoint', () => {
  const code = createTvLog(ENV).renderAddon();
  assert.match(code, /"https:\/\/lampa\.example\.test\/debug\/tv-log"/);
  assert.doesNotMatch(code, /__TV_LOG_ENDPOINT_JSON__/);
  new Function(code);
});
