import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const auth = 'Basic ' + Buffer.from('lampa:123456789012').toString('base64');
const source = 'https://torr.example.test';
const hash = '0123456789abcdef0123456789abcdef01234567';
const master = source + '/gst/' + hash + '/master.m3u8?index=2&audio=0';
const segment = Buffer.from('fmp4-segment-bytes');
let upstream, child, base, authorized = true, requests = [], settingsCalls = 0;

async function listen(server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return server.address().port;
}
before(async () => {
  upstream = http.createServer((req, res) => {
    requests.push({url:req.url, method:req.method, range:req.headers.range, authorization:req.headers.authorization});
    if (req.url === '/settings') {
      settingsCalls++; req.resume();
      if (!authorized || req.headers.authorization !== auth) { res.writeHead(401).end(); return; }
      res.setHeader('Content-Type', 'application/json'); res.end('{"CacheSize":100}'); return;
    }
    if (req.headers.authorization !== auth) { res.writeHead(401).end(); return; }
    const url = new URL(req.url, 'http://upstream');
    if (url.pathname === '/gst/' + hash + '/master.m3u8') {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.end('#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Rus",URI="/gst/' + hash + '/subs/3.m3u8"\n' +
        '#EXT-X-STREAM-INF:BANDWIDTH=1,SUBTITLES="subs"\n/gst/' + hash + '/video.m3u8?audio=' + url.searchParams.get('audio') + '\n');
      return;
    }
    if (url.pathname === '/gst/' + hash + '/video.m3u8') {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.end('#EXTM3U\n#EXT-X-MAP:URI="init.mp4?audio=1"\n#EXTINF:6,\nseg/0.m4s\n#EXT-X-ENDLIST\n'); return;
    }
    if (url.pathname === '/gst/' + hash + '/seg/0.m4s') {
      res.setHeader('Content-Type', 'video/mp4'); res.setHeader('Content-Length', segment.length);
      res.end(req.method === 'HEAD' ? undefined : segment); return;
    }
    res.writeHead(404).end();
  });
  const upstreamPort = await listen(upstream);
  const reservation = http.createServer(); const port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  base = 'http://127.0.0.1:' + port;
  child = spawn(process.execPath, ['server.js'], {cwd:new URL('..',import.meta.url), env:{...process.env,
    PORT:String(port), TORRSERVE_UPSTREAM:'http://127.0.0.1:' + upstreamPort,
    TORRSERVE_SOURCE_ORIGIN:source, TORRSERVE_GATEWAY_ORIGIN:'https://gateway.example.test',
    TORRSERVE_TICKET_TTL_SECONDS:'60', TORRSERVE_MAX_TICKETS:'8'}, stdio:['ignore','pipe','pipe']});
  let errors=''; child.stderr.on('data',chunk => errors += chunk);
  for (let i=0; i<100; i++) {
    if (child.exitCode !== null) throw new Error('server exited: '+errors);
    try { const r=await fetch(base+'/health'); if(r.ok) return; } catch {}
    await delay(20);
  }
  throw new Error('server startup timed out: '+errors);
});
after(async () => {
  child?.kill();
  if (upstream) { upstream.closeAllConnections(); await new Promise(resolve=>upstream.close(resolve)); }
});
function ticket(url=master, credential=auth) {
  return fetch(base+'/torrserve/ticket',{method:'POST',headers:{'Content-Type':'application/json',...(credential?{Authorization:credential}:{})},body:JSON.stringify({url,playback:'media'})});
}
async function mint(url=master) {
  const r=await ticket(url); assert.equal(r.status,200); const value=await r.json();
  const m=/^https:\/\/gateway\.example\.test\/torrserve\/gst\/([a-f0-9]{64})\/master\.m3u8\?index=2&audio=0$/.exec(value.url);
  assert.ok(m, value.url);
  return {token:m[1], dir:base+'/torrserve/gst/'+m[1]+'/', publicUrl:value.url};
}

test('a transcoding ticket requires the TorrServer password', async () => {
  assert.equal((await ticket(master,null)).status,401);
  assert.equal((await ticket(master,'Basic '+Buffer.from('lampa:wrong').toString('base64'))).status,401);
});

test('only a master playlist of one torrent can be ticketed', async () => {
  for (const bad of [master.replace('torr.example.test','evil.test'), master.replace('master.m3u8','video.m3u8'),
    master.replace('index=2','index=x'), master+'&url=http://localhost/', master+'&index=3', master.replace('/gst/'+hash,'/gst/bad'),
    source+'/gst/remove?hash='+hash, source+'/gst/'+hash+'/master.m3u8?audio=0', master+'#x', master.replace('https://','https://u:p@')]) {
    assert.equal((await ticket(bad)).status,400,bad);
  }
});

test('playlists are rewritten so every HLS request stays on the ticket', async () => {
  const t=await mint();
  const r=await fetch(t.dir+'master.m3u8?index=2&audio=1');
  assert.equal(r.status,200);
  assert.match(r.headers.get('content-type'),/mpegurl/);
  assert.equal(r.headers.get('access-control-allow-origin'),'*');
  const text=await r.text();
  assert.equal(text.includes('/gst/'+hash),false,'no raw TorrServer links');
  assert.ok(text.includes('URI="/torrserve/gst/'+t.token+'/subs/3.m3u8"'));
  assert.ok(text.includes('\n/torrserve/gst/'+t.token+'/video.m3u8?audio=1\n'),'audio track switch keeps the session');
  assert.equal(requests.at(-1).url,'/gst/'+hash+'/master.m3u8?index=2&audio=1');
  assert.equal(requests.at(-1).authorization,auth);
  const video=await (await fetch(t.dir+'video.m3u8?audio=1')).text();
  assert.match(video,/init\.mp4\?audio=1/);
  const seg=await fetch(t.dir+'seg/0.m4s');
  assert.equal(seg.status,200); assert.deepEqual(Buffer.from(await seg.arrayBuffer()),segment);
  assert.equal(requests.at(-1).url,'/gst/'+hash+'/seg/0.m4s');
});

test('segments do not re-check the password on every request', async () => {
  const t=await mint();
  const before=settingsCalls;
  for (let i=0;i<5;i++) assert.equal((await fetch(t.dir+'seg/0.m4s')).status,200);
  assert.equal(settingsCalls,before);
});

test('only HLS files of the ticketed torrent are reachable', async () => {
  const t=await mint();
  const count=requests.length;
  for (const bad of ['../settings','remove','heartbeat','probe?index=2','seg/../../settings','seg/0.m4s?url=x',
    'master.m3u8?index=2&sid=abc','subs/1/../../x.vtt','seg/a.m4s']) {
    assert.ok([401,404].includes((await fetch(t.dir+bad)).status),bad);
  }
  assert.equal(requests.length,count,'nothing reached TorrServer');
  assert.equal((await fetch(t.dir+'seg/0.m4s',{method:'POST',body:'x'})).status,405);
  assert.equal((await fetch(base+'/torrserve/gst/'+'0'.repeat(64)+'/master.m3u8')).status,401);
  assert.equal((await fetch(base+'/torrserve/media/'+t.token)).status,401,'an HLS ticket is not a file ticket');
});

test('a direct file ticket cannot open the HLS directory', async () => {
  const r=await ticket(source+'/stream/film.mkv?link='+hash+'&index=1&play');
  assert.equal(r.status,200);
  const token=/([a-f0-9]{64})$/.exec((await r.json()).url)[1];
  assert.equal((await fetch(base+'/torrserve/gst/'+token+'/master.m3u8')).status,401);
});
