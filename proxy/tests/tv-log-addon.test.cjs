const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const endpoint = 'https://lampa.example.test/debug/tv-log';
const code = fs.readFileSync(path.join(__dirname, '../tv-log-addon.js'), 'utf8')
    .replace('__TV_LOG_ENDPOINT_JSON__', JSON.stringify(endpoint));

function tv(store = {}) {
    let now = 1_000_000;
    const sent = [], intervals = [], timeouts = [], params = [], noty = [], listeners = {};
    class XHR {
        open(method, url) { this.method = method; this.url = url; }
        setRequestHeader(k, v) { this.contentType = v; }
        send(body) { this.body = JSON.parse(body); sent.push(this); this.status = 204; if (this.onload) this.onload(); }
    }
    const logged = [];
    const context = {
        console: { log: (...a) => logged.push(a), warn: () => {}, error: () => {} },
        navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 9; MiTV) Chrome/138' },
        screen: { width: 1920, height: 1080 },
        XMLHttpRequest: XHR,
        Date: class extends Date { constructor(...a) { super(...(a.length ? a : [now])); } static now() { return now; } },
        Math, JSON, String, Number, Error,
        setInterval(fn) { intervals.push(fn); return intervals.length; },
        clearInterval(id) { intervals[id - 1] = null; },
        setTimeout(fn) { timeouts.push(fn); },
        Lampa: {
            Storage: { get: k => store[k] ?? '', set: (k, v) => { store[k] = v; } },
            SettingsApi: { addParam: p => params.push(p) },
            Noty: { show: m => noty.push(m) },
            Player: { listener: { follow: (n, fn) => { listeners['player.' + n] = fn; } } },
            PlayerVideo: { listener: { follow: (n, fn) => { listeners['video.' + n] = fn; } } }
        }
    };
    context.window = context;
    context.window.addEventListener = (n, fn) => { listeners['window.' + n] = fn; };
    vm.runInNewContext(code, context);
    return {
        context, sent, params, noty, listeners, logged, store,
        tick(ms) { now += ms; },
        flush() { intervals.filter(Boolean).forEach(fn => fn()); }
    };
}

test('stays silent until enabled and registers a settings button', () => {
    const t = tv();
    assert.equal(t.params.length, 1);
    assert.equal(t.params[0].component, 'rezka4');
    t.context.console.error('before enable');
    t.flush();
    assert.equal(t.sent.length, 0);
    assert.equal(t.logged.length, 0);
});

test('toggle enables for 30 minutes, batches, dedupes and posts text/plain', () => {
    const t = tv();
    t.params[0].onChange();
    assert.match(t.noty[0], /включены до/);
    for (let i = 0; i < 5; i++) t.context.console.error('same failure');
    t.context.console.log('unrelated lampa chatter');
    t.context.console.log('REZKA4 stream ok');
    t.listeners['player.start']({ title: 'Film', url: 'https://lampa.example.test/torrserve/media/' + 'a'.repeat(64) });
    t.flush();
    assert.equal(t.sent.length, 1);
    const req = t.sent[0];
    assert.equal(req.url, endpoint);
    assert.equal(req.contentType, 'text/plain');
    const messages = req.body.e.map(e => e.m);
    assert.ok(messages.some(m => m.startsWith('tvlog.start')));
    assert.ok(!messages.includes('unrelated lampa chatter'));
    assert.ok(messages.includes('REZKA4 stream ok'));
    assert.equal(req.body.e.find(e => e.m === 'same failure').n, 5);
    assert.ok(messages.some(m => m.includes('/torrserve/media/<ticket>')));
    assert.ok(!JSON.stringify(req.body).includes('a'.repeat(64)));
    t.tick(31 * 60 * 1000);
    t.context.console.error('after expiry');
    t.flush();
    assert.equal(t.sent.length, 1);
});

test('batches of long or non-ASCII messages always fit the proxy body limit', () => {
    const t = tv();
    t.params[0].onChange();
    for (let i = 0; i < 120; i++) t.context.console.error('ошибка ' + i + ' ' + 'я'.repeat(600));
    for (let i = 0; i < 5; i++) t.flush();
    assert.ok(t.sent.length >= 2);
    for (const req of t.sent) assert.ok(Buffer.byteLength(JSON.stringify(req.body)) < 16 * 1024);
});

test('redacts credentials and caps the local queue', () => {
    const t = tv();
    t.params[0].onChange();
    t.context.console.error('Authorization: Basic dXNlcjpwYXNz https://u:p@torr.test/x?password=123&a=1 {"token":"abc"}');
    t.flush();
    const body = JSON.stringify(t.sent[0].body);
    assert.match(body, /Basic <redacted>/);
    for (const secret of ['dXNlcjpwYXNz', 'u:p@', 'password=123', '"abc"']) assert.ok(!body.includes(secret), secret);
    for (let i = 0; i < 400; i++) t.context.console.warn('w' + i);
    t.flush();
    assert.equal(t.sent[1].body.e.length, 50);
    assert.equal(t.sent[1].body.e[0].m, 'w200');
});
