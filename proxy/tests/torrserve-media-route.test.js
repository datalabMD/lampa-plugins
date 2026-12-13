import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import express from 'express';
import { createTorrserveGateway } from '../torrserve-gateway.js';

const auth = 'Basic ' + Buffer.from('media-test:private-password').toString('base64');
const hash = '0123456789abcdef0123456789abcdef01234567';
const input = 'https://torr.example.test/stream/movie.avi?link=' + hash + '&index=1&preload';
const bytes = Buffer.from('0123456789abcdef');
// Lampa's TS_URL_HINTS classifies any final /play/<word> segment as MPEG-TS.
// Source: yumata/lampa-source, src/interaction/player/video/mpegts.js, observed 2026-12-13.
const lampaTsPlayHint = /\/play\/[\w\-]+\/?$/i;

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t) {
  let authorized = true, settingsRequests = 0, mediaRequests = 0, server;
  const upstream = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/settings') {
      settingsRequests++;
      if (!authorized || req.headers.authorization !== auth) return res.writeHead(401).end();
      return res.writeHead(200, {'Content-Type':'application/json'}).end('{"CacheSize":100}');
    }
    mediaRequests++;
    if (!authorized || req.headers.authorization !== auth) return res.writeHead(401).end();
    if (req.url !== '/stream?link=' + hash + '&index=1&play') return res.writeHead(404).end();
    res.setHeader('Content-Type', 'video/x-msvideo');
    res.setHeader('Accept-Ranges', 'bytes');
    if (req.headers.range === 'bytes=4-7') {
      res.writeHead(206, {'Content-Length':4, 'Content-Range':'bytes 4-7/16'});
      return res.end(req.method === 'HEAD' ? undefined : bytes.subarray(4, 8));
    }
    res.setHeader('Content-Length', bytes.length);
    res.end(req.method === 'HEAD' ? undefined : bytes);
  });
  t.after(async () => {
    await Promise.all([server, upstream].filter(Boolean).map(instance => {
      instance.closeAllConnections();
      return new Promise(resolve => instance.close(resolve));
    }));
  });
  const upstreamOrigin = await listen(upstream);
  const gateway = createTorrserveGateway({
    TORRSERVE_UPSTREAM:upstreamOrigin,
    TORRSERVE_SOURCE_ORIGIN:'https://torr.example.test',
    TORRSERVE_GATEWAY_ORIGIN:'https://gateway.example.test'
  });
  const app = express();
  app.use('/torrserve', express.raw({type:'*/*', limit:'16kb'}), gateway.handler);
  server = http.createServer(app);
  const base = await listen(server);
  return {
    get settingsRequests() { return settingsRequests; },
    get mediaRequests() { return mediaRequests; },
    revoke() { authorized = false; },
    fetch(path, options = {}) { return fetch(base + path, {...options, signal:AbortSignal.timeout(2000)}); },
    async mint(playback) {
      const response = await fetch(base + '/torrserve/ticket', {
        method:'POST', headers:{Authorization:auth, 'Content-Type':'application/json'},
        body:JSON.stringify({url:input, ...(playback === undefined ? {} : {playback})}),
        signal:AbortSignal.timeout(2000)
      });
      assert.equal(response.status, 200);
      return response.json();
    }
  };
}

test('opted-in media tickets avoid Lampa TS detection and deliver original Range bytes', async t => {
  const f = await fixture(t);
  const ticket = await f.mint('media');
  assert.equal(lampaTsPlayHint.test(ticket.url), false, 'an AVI ticket must not select Lampa mpegts.js');
  assert.match(ticket.url, /^https:\/\/gateway\.example\.test\/torrserve\/media\/[a-f0-9]{64}$/);
  assert.ok(Number.isInteger(ticket.expiresAt));
  const path = new URL(ticket.url).pathname;
  const range = await f.fetch(path, {headers:{Range:'bytes=4-7'}});
  assert.equal(range.status, 206);
  assert.equal(await range.text(), '4567');
  assert.equal(range.headers.get('content-range'), 'bytes 4-7/16');
  assert.equal(range.headers.get('content-length'), '4');
  assert.equal(range.headers.get('content-type'), 'video/x-msvideo');
  assert.equal(range.headers.get('accept-ranges'), 'bytes');
  const head = await f.fetch(path, {method:'HEAD'});
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal(head.headers.get('content-length'), '16');
  assert.equal(head.headers.get('content-type'), 'video/x-msvideo');
  assert.equal(f.settingsRequests, 3, 'ticket, Range GET and HEAD each verify authorization');
});

test('legacy and unrecognized ticket requests retain the playable legacy URL', async t => {
  const f = await fixture(t);
  for (const playback of [undefined, 'MEDIA']) {
    const ticket = await f.mint(playback);
    assert.match(ticket.url, /^https:\/\/gateway\.example\.test\/torrserve\/play\/[a-f0-9]{64}$/);
    assert.equal(lampaTsPlayHint.test(ticket.url), true, 'the regression detector must recognize legacy URLs');
    const response = await f.fetch(new URL(ticket.url).pathname);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    assert.equal(response.headers.get('content-type'), 'video/x-msvideo');
  }
});

test('forged or extended media tickets are denied before accessing the upstream', async t => {
  const f = await fixture(t);
  const ticket = await f.mint('media');
  const token = new URL(ticket.url).pathname.split('/').pop();
  const path = '/torrserve/media/' + token;
  const settingsBefore = f.settingsRequests;
  for (const invalid of ['/torrserve/media/' + '0'.repeat(64), path + '?extra=1', path + 'a']) {
    const response = await f.fetch(invalid);
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error, 'invalid_or_expired_ticket');
  }
  assert.equal(f.settingsRequests, settingsBefore);
  assert.equal(f.mediaRequests, 0);
});

test('a revoked password prevents a new media request from reaching the video upstream', async t => {
  const f = await fixture(t);
  const ticket = await f.mint('media');
  const token = new URL(ticket.url).pathname.split('/').pop();
  f.revoke();
  const response = await f.fetch('/torrserve/media/' + token);
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, 'invalid_or_expired_ticket');
  assert.equal(f.settingsRequests, 2);
  assert.equal(f.mediaRequests, 0);
});
