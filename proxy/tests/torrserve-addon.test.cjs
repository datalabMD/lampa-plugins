const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const addon = path.join(__dirname, '../torrserve-addon.js');
const source = 'https://torr.datalab.md';
const endpoint = 'https://lampa.datalab.md/torrserve/ticket';
const original = source + '/stream/film.mp4?link=' + 'a'.repeat(40) + '&index=1&preload';
const second = original.replace('index=1', 'index=2');
const gateway = 'https://lampa.datalab.md/torrserve/play/';
const mediaGateway = 'https://lampa.datalab.md/torrserve/media/';
const signed = gateway + 'a'.repeat(64);
const otherSigned = gateway + 'b'.repeat(64);

function tv(options = {}) {
    const calls = [], plays = [], errors = [], handlers = {}, reads = [];
    const timers = [];
    let back;
    function emit(type, data) {
        (handlers[type] || []).forEach(fn => fn(data));
    }
    const player = {
        listener: {follow(type, fn) { (handlers[type] ||= []).push(fn); }},
        play(data) {
            let stopped = false;
            emit('create', {data, abort() { stopped = true; }});
            if (stopped) return;
            if (options.android && options.torrentPlayer === 'android' && data.torrent_hash) {
                // Lampa: data.url and playlist items go through Torserver.toPlayUrl, then
                // AndroidJS.openPlayer(url, JSON.stringify(data)) and 'external'.
                data.url = Lampa.Torserver.toPlayUrl(data.url);
                if (Array.isArray(data.playlist)) data.playlist.forEach(a => { a.url = Lampa.Torserver.toPlayUrl(a.url); });
                plays.push({data, url: data.url, external: JSON.parse(JSON.stringify(data))});
                emit('external', data);
                return;
            }
            // Lampa chooses the default quality before sending 'start' and setting video.src.
            if (data.quality && Object.keys(data.quality).length > 1 && data.quality['1080p']) {
                data.url = data.quality['1080p'].url || data.quality['1080p'];
            }
            // Preroll ads are skipped only when data.url points at TorrServer.
            const preroll = typeof data.url === 'string' && data.url.indexOf(options.server || source) === 0;
            emit('start', data);
            plays.push({data, url: Lampa.Torserver.toPlayUrl(data.url), quality: data.quality, dataUrl: data.url, torrentForAds: preroll});
            emit('ready', data);
        }
    };
    const Lampa = {
        Player: player,
        Torserver: {url() { return options.server || source; }, toPlayUrl(u) { return u; }},
        Platform: {is(name) { return name === 'android' && !!options.android; }},
        Storage: {
            field(k) {
                if (k === 'player_torrent') return options.torrentPlayer || 'inner';
                return k === 'torrserver_auth' && options.auth !== false;
            },
            get(k) { reads.push(k); return k === 'torrserver_login' ? 'lampa' : 123; },
            value(k) { reads.push(k); return k === 'torrserver_password' ? '000123' : ''; }
        },
        Loading: {start(fn) { back = fn; }, stop() { back = null; }},
        Noty: {show(msg) {errors.push(msg);}}
    };
    class XHR {
        constructor() { this.headers = {}; calls.push(this); }
        open(method, url) { this.method = method; this.url = url; }
        setRequestHeader(k, v) { this.headers[k.toLowerCase()] = v; }
        send(body) {
            if (options.sendErrorAt === calls.length) throw new Error('send failed');
            this.body = JSON.parse(body);
        }
        abort() { this.aborted = true; if (this.onabort) this.onabort(); }
        reply(url = signed, expiresAt = Math.floor(Date.now()/1000) + 60, status = 200) {
            this.status = status;
            this.responseText = JSON.stringify({url, expiresAt});
            this.onload();
        }
    }
    const window = {Lampa, appready: true, btoa, XMLHttpRequest: XHR, URL};
    const ctx = {window, Lampa, btoa, XMLHttpRequest: XHR, URL, Date: options.clock || Date,
        setTimeout(fn, delay) {
            const timer = {fn, delay, cancelled: false};
            timers.push(timer);
            return timer;
        },
        clearTimeout(timer) { timer.cancelled = true; }};
    // Before the addon is bundled, this is the unmodified stock Player boundary.
    if (fs.existsSync(addon)) {
        const script = fs.readFileSync(addon, 'utf8')
            .replace('__TORRSERVE_TICKET_ENDPOINT_JSON__', JSON.stringify(endpoint))
            .replace('__TORRSERVE_SOURCE_ORIGIN_JSON__', JSON.stringify(source));
        vm.runInNewContext(script, ctx);
    }
    return {Lampa, play: player.play, emit, calls, plays, errors, reads, timers, get back() { return back; }};
}

test('native playback waits for authorization and replays the same item with callbacks and playlist intact', () => {
    const t = tv();
    const viewed = () => {}, timeline = {time: 15}, playlist = [{url: second}];
    const data = {url: original, id: 1, torrent_hash: 'a'.repeat(40), timeline, playlist, viewed};
    t.play(data);
    assert.equal(t.plays.length, 0, 'stock VIDAA received a plain unauthenticated stream URL');
    const req = t.calls[0];
    assert.equal(req.url, endpoint);
    assert.equal(req.method, 'POST');
    assert.equal(req.headers.authorization, 'Basic ' + Buffer.from('lampa:000123').toString('base64'));
    assert.deepEqual(req.body, {url: original, playback: 'media'});
    req.reply();
    assert.equal(t.plays[0].url, signed);
    assert.equal(t.plays[0].dataUrl, original, 'Lampa sees the TorrServer URL');
    assert.equal(t.plays[0].torrentForAds, true, 'no preroll ad before a torrent');
    assert.equal(t.plays[0].data, data);
    assert.equal(data.viewed, viewed);
    assert.equal(data.timeline, timeline);
    assert.equal(data.playlist, playlist);
    assert.equal(data.torrent_hash, 'a'.repeat(40));
    assert.equal(data.id, 1);
    assert.equal(t.calls.length, 1);
    t.play(data);
    assert.equal(t.calls.length, 2, 'same item must get a new ticket on re-open');
    assert.equal(t.calls[1].body.url, original);
    t.calls[1].reply(otherSigned);
    assert.equal(t.plays[1].url, otherSigned);
});

test('ordinary files use the media ticket without matching Lampa raw MPEG-TS URLs', () => {
    const t = tv();
    const data = {url: original.replace('film.mp4', 'film.mkv')};
    t.play(data);
    const media = mediaGateway + 'c'.repeat(64);
    t.calls[0].reply(media);
    assert.deepEqual(t.errors, []);
    assert.equal(t.calls[0].body.playback, 'media');
    assert.equal(t.plays[0].url, media);
    // Lampa a299315 (2026-12-13) treats any /play/<word> as live MPEG-TS.
    const astraStreamHint = /\/play\/[\w\-]+\/?$/i;
    assert.equal(astraStreamHint.test(new URL(t.plays[0].url).pathname), false);
    assert.equal(data.url, original.replace('film.mp4', 'film.mkv'), 'restore the original URL for torrent stats');
});

test('foreign, prefixed-host, non-stream and normalized out-of-scope URLs never access TV credentials', () => {
    const t = tv();
    for (const url of ['https://example.com/stream/a', source+'.evil.test/stream/a', source+'/gst/hash/master.m3u8',
        source+'/stream/../settings', 'https://other@torr.datalab.md/stream/a', source+'/streaming/file']) {
        t.play({url});
        assert.equal(t.plays.at(-1).url, url);
    }
    assert.equal(t.calls.length, 0);
    assert.equal(t.reads.length, 0);
});

test('new same-item, other playback, Back, close and destroy each cancel pending replies', () => {
    for (const event of ['same', 'unrelated', 'back', 'close', 'destroy']) {
        const t = tv();
        const data = {url: original};
        t.play(data);
        switch (event) {
        case 'same': t.play(data); break;
        case 'unrelated': t.play({url: 'https://example.com/film'}); break;
        case 'back': t.back(); break;
        default: t.emit(event, {}); break;
        }
        const req = t.calls[0];
        assert.equal(req.aborted,true,event);
        req.reply(); // Simulate a response callback already queued before abort.
        assert.deepEqual(t.plays.map(p => p.url),event === 'unrelated' ? ['https://example.com/film'] : [],event);
        if (event === 'same') {
            t.calls[1].reply(otherSigned);
            assert.equal(t.plays[0].url,otherSigned);
        }
    }
});

test('a ticket just issued by the gateway plays when the TV clock is one day fast', () => {
    const serverNow = 1800000000;
    const t = tv({clock: {now: () => (serverNow + 24 * 3600) * 1000}});
    t.play({url: original});
    t.calls[0].reply(signed, serverNow + 6 * 3600);
    assert.deepEqual(t.plays.map(p => p.url), [signed]);
});

test('an error, malformed expiry or off-contract playback URL never reaches the player', () => {
    for (const [url, expires, status] of [
        [signed, 0, 200], [signed, -1, 200], [signed, 1.5, 200], [signed, '123', 200], ['https://example.com/film', Date.now(), 200],
        [signed + '?x=1', Date.now(), 200], [gateway + 'short', Date.now(), 200],
        [mediaGateway + 'short', Date.now(), 200],
        [mediaGateway + 'c'.repeat(64) + '?x=1', Date.now(), 200],
        [mediaGateway.replace('lampa.datalab.md', 'lampa.datalab.md.evil.test') + 'c'.repeat(64), Date.now(), 200],
        [signed, Date.now(), 401], [signed, Date.now(), 429], [signed, Date.now(), 503]
    ]) {
        const t = tv();
        t.play({url: original});
        t.calls[0].reply(url,expires,status);
        assert.equal(t.plays.length,0);
        assert.equal(t.errors.length,1);
        assert.equal(t.timers.length, 0);
    }
});

test('quality selection uses its own ticket, preserves quality metadata and leaves third-party variants alone', () => {
    const t = tv();
    const variants = {'720p': original, '1080p': {url: second, label: 'HD'}, '360p': 'https://other.example/movie'};
    const data = {url: original, quality: variants};
    t.play(data);
    const low = t.calls.find(c => c.body.url === original);
    const high = t.calls.find(c => c.body.url === second);
    // Finish requests in either sequence, permitting sequential or concurrent clients.
    assert.ok(low);
    low.reply(signed);
    assert.equal(t.plays.length,0);
    (high || t.calls.find(c => c.body.url === second)).reply(otherSigned);
    assert.equal(t.plays[0].url,otherSigned);
    assert.equal(t.plays[0].quality,variants,'Lampa keeps its own quality map');
    assert.equal(t.plays[0].quality['1080p'].label,'HD');
    // Switching quality: PlayerVideo.url(Torserver.toPlayUrl(e.url))
    assert.equal(t.Lampa.Torserver.toPlayUrl(original),signed);
    assert.equal(t.Lampa.Torserver.toPlayUrl(variants['360p']),variants['360p']);
    assert.equal(t.calls.length,2);
    t.emit('destroy',{});
    assert.equal(data.quality,variants);
    assert.equal(variants['1080p'].url,second);
});

test('credentials for a different configured server or a disabled login are never used to mint a ticket', () => {
    for (const options of [{server: 'https://other.example'}, {auth: false}]) {
        const t = tv(options);
        t.play({url: original});
        assert.equal(t.calls.length, 0);
        assert.deepEqual(t.reads, []);
        assert.equal(t.plays[0].url, original);
    }
});


test('a transport failure retries that variant once without restarting playback or allowing stale events', () => {
    const t = tv();
    t.play({url: original, quality: {'720p': original, '1080p': second}});
    const back = t.back;
    for (const [i, url, token] of [[0, original, signed], [1, second, otherSigned]]) {
        const first = t.calls[i * 2];
        first.onerror();
        first.ontimeout();
        first.reply();
        assert.deepEqual(t.errors, []);
        assert.equal(t.plays.length, 0);
        assert.equal(t.calls.length, i * 2 + 1);
        assert.equal(t.back, back, 'keep the original cancellable loader');
        assert.equal(t.timers.length, i + 1);
        const timer = t.timers[i];
        assert.equal(timer.delay, 750);
        timer.fn();
        timer.fn(); // A stale timer must be harmless once its retry is in progress.
        const retry = t.calls[i * 2 + 1];
        for (const request of [first, retry]) {
            assert.equal(request.url, endpoint);
            assert.equal(request.method, 'POST');
            assert.equal(request.timeout, 12000);
            assert.equal(request.headers.authorization, 'Basic ' + Buffer.from('lampa:000123').toString('base64'));
            assert.deepEqual(request.body, {url, playback: 'media'});
        }
        first.reply();
        first.onerror();
        assert.equal(t.calls.length, i * 2 + 2);
        assert.equal(t.plays.length, 0);
        retry.reply(token);
        retry.ontimeout();
        retry.reply();
    }
    assert.deepEqual(t.plays.map(play => play.url), [otherSigned]);
    assert.deepEqual(t.errors, []);
    assert.equal(t.timers.length, 2);
    assert.equal(t.back, null);
});

test('the second transport failure stops the loader and distinguishes timeout from network error', () => {
    for (const [event, message] of [['ontimeout', /время|тайм-аут/i], ['onerror', /сет[ие]/i]]) {
        const t = tv();
        t.play({url: original});
        t.calls[0].ontimeout();
        assert.deepEqual(t.errors, []);
        t.timers[0].fn();
        t.calls[1][event]();
        t.calls[1][event]();
        t.calls[1].reply();
        assert.equal(t.errors.length, 1);
        assert.match(t.errors[0], message);
        assert.match(t.errors[0], /2 попыт/i);
        assert.equal(t.timers.length, 1);
        assert.equal(t.calls.length, 2);
        assert.equal(t.plays.length, 0);
        assert.equal(t.back, null);
    }
});

test('Back, close, destroy and a different file cancel even an already queued retry callback', () => {
    for (const action of ['back', 'close', 'destroy', 'new file']) {
        const t = tv();
        t.play({url: original});
        t.calls[0].onerror();
        assert.equal(t.timers.length, 1);
        const stale = t.timers[0];
        if (action === 'back') t.back();
        else if (action === 'new file') t.play({url: second});
        else t.emit(action, {});
        assert.equal(stale.cancelled, true);
        stale.fn();
        t.calls[0].reply();
        t.calls[0].ontimeout();
        assert.equal(t.calls.length, action === 'new file' ? 2 : 1);
        assert.equal(t.plays.length, 0);
        assert.deepEqual(t.errors, []);
        if (action === 'new file') {
            t.calls[1].reply(otherSigned);
            assert.deepEqual(t.plays.map(play => play.url), [otherSigned]);
        }
    }
});

test('Back aborts an in-flight retry and late failure or success leaves the player closed', () => {
    const t = tv();
    t.play({url: original});
    t.calls[0].ontimeout();
    assert.equal(t.timers.length, 1);
    t.timers[0].fn();
    const retry = t.calls[1];
    t.back();
    assert.equal(retry.aborted, true);
    retry.onerror();
    retry.reply();
    assert.deepEqual(t.errors, []);
    assert.equal(t.plays.length, 0);
    assert.equal(t.back, null);
});

test('a transport setup exception in the delayed retry ends the loading state', () => {
    const t = tv({sendErrorAt: 2});
    t.play({url: original});
    t.calls[0].onerror();
    assert.equal(t.timers.length, 1);
    assert.doesNotThrow(() => t.timers[0].fn());
    assert.equal(t.errors.length, 1);
    assert.equal(t.back, null);
    assert.equal(t.plays.length, 0);
    assert.equal(t.timers.length, 1);
});

test('Android external player gets signed playlist items and Lampa keeps the original playlist', () => {
    const t = tv({android: true, torrentPlayer: 'android'});
    const third = original.replace('index=1', 'index=3');
    const playlist = [{url: original, title: 'e1'}, {url: second, title: 'e2'}, {url: third, title: 'e3'}];
    const data = {url: second, torrent_hash: 'a'.repeat(40), playlist};
    t.play(data);
    assert.deepEqual(t.calls.map(c => c.body && c.body.url), [second]);
    const tickets = ['b', 'c', 'd'].map(ch => mediaGateway + ch.repeat(64));
    t.calls[0].reply(tickets[0]);
    t.calls[1].reply(tickets[1]);
    t.calls[2].reply(tickets[2]);
    assert.deepEqual(t.calls.map(c => c.body.url), [second, third, original], 'current item first, then the rest');
    const sent = t.plays[0].external;
    assert.equal(sent.url, tickets[0]);
    assert.deepEqual(sent.playlist.map(i => i.url), [tickets[2], tickets[0], tickets[1]]);
    assert.equal(sent.playlist.findIndex(i => i.url === sent.url), 1, 'the app starts at the clicked episode');
    assert.deepEqual(playlist.map(i => i.url), [original, second, third], 'restored after hand-over');
    assert.equal(data.url, second);
});

test('inner player on Android keeps playlist URLs untouched', () => {
    const t = tv({android: true, torrentPlayer: 'inner'});
    const playlist = [{url: original}, {url: second}];
    t.play({url: original, torrent_hash: 'a'.repeat(40), playlist});
    assert.equal(t.calls.length, 1);
    t.calls[0].reply();
    assert.deepEqual(playlist.map(i => i.url), [original, second]);
});

test('long external playlists are capped', () => {
    const t = tv({android: true, torrentPlayer: 'android'});
    const playlist = Array.from({length: 80}, (_, i) => ({url: original.replace('index=1', 'index=' + (i + 1))}));
    t.play({url: original, torrent_hash: 'a'.repeat(40), playlist});
    for (let i = 0; i < 40 && t.calls[i]; i++) t.calls[i].reply(mediaGateway + String(i % 10).repeat(64));
    assert.equal(t.calls.length, 30);
    assert.equal(t.plays.length, 1);
});

test('transcoded (gst) playback gets an HLS ticket and audio switches stay on the gateway session', () => {
    const t = tv();
    const hash = 'b'.repeat(40);
    const gst = source + '/gst/' + hash + '/master.m3u8?index=2&audio=0';
    const data = {url: gst, torrent_hash: hash};
    t.play(data);
    assert.equal(t.plays.length, 0);
    assert.deepEqual(t.calls[0].body, {url: gst, playback: 'media'});
    const token = 'e'.repeat(64);
    const hls = mediaGateway.replace(/media\/$/, 'gst/') + token + '/master.m3u8?index=2&audio=0';
    t.calls[0].reply(hls);
    assert.equal(t.plays[0].url, hls);
    assert.equal(data.url, gst, 'restored for Lampa after start');
    // Lampa's gst audio switch: PlayerVideo.url(Torserver.toPlayUrl(withAudio(data.url, 1)))
    assert.equal(t.Lampa.Torserver.toPlayUrl(gst.replace('audio=0', 'audio=1')),
        mediaGateway.replace(/media\/$/, 'gst/') + token + '/master.m3u8?index=2&audio=1');
    assert.equal(t.Lampa.Torserver.toPlayUrl(source + '/gst/' + 'c'.repeat(40) + '/master.m3u8?index=1'),
        source + '/gst/' + 'c'.repeat(40) + '/master.m3u8?index=1', 'another torrent is untouched');
    t.emit('destroy');
    assert.equal(t.Lampa.Torserver.toPlayUrl(gst), gst, 'no session after the player closes');
});

test('a gateway reply that is not a ticket for this gateway is rejected', () => {
    const t = tv();
    const gst = source + '/gst/' + 'b'.repeat(40) + '/master.m3u8?index=2&audio=0';
    t.play({url: gst, torrent_hash: 'b'.repeat(40)});
    t.calls[0].reply('https://evil.test/torrserve/gst/' + 'e'.repeat(64) + '/master.m3u8?index=2');
    assert.equal(t.plays.length, 0);
    assert.equal(t.errors.length, 1);
});
