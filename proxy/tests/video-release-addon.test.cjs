const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const code = fs.readFileSync(path.join(__dirname, '../video-release-addon.js'), 'utf8');

function page() {
    let observer, timers = [];
    const logs = [];
    function el(tag, attrs = {}) {
        return {
            nodeType: 1, tagName: tag.toUpperCase(), isConnected: true, className: attrs.className || '',
            attrs: { ...attrs.attrs }, children: [], paused: false, loads: 0,
            getAttribute(k) { return this.attrs[k] ?? null; },
            removeAttribute(k) { delete this.attrs[k]; },
            get currentSrc() { return this.attrs.src || ''; },
            pause() { this.paused = true; },
            load() { this.loads++; },
            getElementsByTagName(t) {
                const out = [];
                const walk = n => n.children.forEach(c => { if (c.tagName === t.toUpperCase()) out.push(c); walk(c); });
                walk(this);
                return out;
            }
        };
    }
    const context = {
        console: { log: (...a) => logs.push(a.join(' ')) },
        setTimeout: fn => timers.push(fn),
        document: { readyState: 'complete', body: el('body'), addEventListener() {} },
        MutationObserver: class { constructor(fn) { observer = fn; } observe() {} }
    };
    context.window = context;
    vm.runInNewContext(code, context);
    return {
        el, logs,
        remove(node) {
            const mark = n => { n.isConnected = false; n.children.forEach(mark); };
            mark(node);
            observer([{ removedNodes: [node] }]);
        },
        reattach(node) { node.isConnected = true; },
        tick() { const t = timers; timers = []; t.forEach(fn => fn()); }
    };
}

test('a screensaver video removed with its container is stopped and unloaded', () => {
    const p = page();
    const saver = p.el('div', { className: 'screensaver' });
    const video = p.el('video', { className: 'screensaver__video', attrs: { src: 'http://aerial/1080.mov' } });
    saver.children.push(video);
    p.remove(saver);
    p.tick();
    assert.equal(video.paused, true);
    assert.equal(video.getAttribute('src'), null);
    assert.equal(video.loads, 1);
    assert.match(p.logs[0], /VIDEO-RELEASE/);
});

test('a video that is moved (removed and re-inserted) keeps playing', () => {
    const p = page();
    const video = p.el('video', { attrs: { src: 'https://lampa/torrserve/media/x' } });
    p.remove(video);
    p.reattach(video);
    p.tick();
    assert.equal(video.paused, false);
    assert.equal(video.getAttribute('src'), 'https://lampa/torrserve/media/x');
});

test('removed nodes without a loaded video are ignored', () => {
    const p = page();
    const empty = p.el('video');
    p.remove(p.el('div'));
    p.remove(empty);
    p.tick();
    assert.equal(empty.loads, 0);
    assert.equal(p.logs.length, 0);
});
