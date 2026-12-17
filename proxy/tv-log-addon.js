;(function () {
    'use strict';

    // Opt-in remote console for debugging Lampa on TVs. Off by default,
    // switches itself off after 30 minutes, batches and caps everything.
    if (window.lampa_tv_log_installed) return;
    window.lampa_tv_log_installed = true;

    var endpoint = __TV_LOG_ENDPOINT_JSON__;
    var SESSION_MS = 30 * 60 * 1000;
    var FLUSH_MS = 10000;
    var BATCH = 50;
    var BATCH_BYTES = 14000;
    var QUEUE_MAX = 200;
    var MESSAGE_MAX = 500;
    var RELEVANT = /rezka|torrserv|history|playlist|tvlog|player|video|mpegts|hls|subtit|codec|error/i;

    var queue = [];
    var timer = null;
    var skip = 0;
    var hooked = false;
    var sending = false;

    function storage(name, value) {
        try {
            if (arguments.length > 1) return Lampa.Storage.set(name, value);
            return Lampa.Storage.get(name, '');
        } catch (e) { return ''; }
    }

    function until() { return Number(storage('tvlog_until')) || 0; }
    function active() { return until() > Date.now(); }

    function device() {
        var id = String(storage('tvlog_device') || '');
        if (!/^[\w.-]{4,32}$/.test(id)) {
            var ua = navigator.userAgent || '';
            var kind = /VIDAA|Hisense/i.test(ua) ? 'vidaa' : /Android/i.test(ua) ? 'android' : /Tizen/i.test(ua) ? 'tizen' : /Web0S|webOS/i.test(ua) ? 'webos' : 'tv';
            id = kind + '-' + Math.random().toString(36).slice(2, 8);
            storage('tvlog_device', id);
        }
        return id;
    }

    function redact(text) {
        return String(text)
            .replace(/(\/torrserve\/(?:media|play)\/)[A-Za-z0-9_-]+/g, '$1<ticket>')
            .replace(/(Basic|Bearer)\s+[A-Za-z0-9+\/=._-]+/gi, '$1 <redacted>')
            .replace(/([?&](?:password|passwd|pass|token|key|auth|login|sid|session)=)[^&\s"']*/gi, '$1<redacted>')
            .replace(/(\/\/)[^\/\s:@]+:[^\/\s@]+@/g, '$1<redacted>@')
            .replace(/("(?:password|token|authorization)"\s*:\s*")[^"]*/gi, '$1<redacted>');
    }

    function stringify(args) {
        var parts = [];
        for (var i = 0; i < args.length; i++) {
            var a = args[i];
            try {
                if (a instanceof Error) parts.push(a.name + ': ' + a.message + (a.stack ? ' | ' + String(a.stack).split('\n').slice(0, 3).join(' | ') : ''));
                else if (typeof a === 'object' && a !== null) parts.push(JSON.stringify(a).slice(0, MESSAGE_MAX));
                else parts.push(String(a));
            } catch (e) { parts.push('[unserializable]'); }
        }
        return redact(parts.join(' ')).slice(0, MESSAGE_MAX);
    }

    function add(level, message) {
        if (!active()) return;
        var last = queue[queue.length - 1];
        if (last && last.l === level && last.m === message) { last.n++; return; }
        queue.push({ t: Date.now(), l: level, m: message, n: 1 });
        if (queue.length > QUEUE_MAX) queue.splice(0, queue.length - QUEUE_MAX);
    }

    function flush() {
        if (!active()) { stop(); return; }
        if (skip > 0) { skip--; return; }
        if (sending || !queue.length) return;
        // Stay well under the proxy's 16 KB body limit.
        var batch = [], bytes = 64;
        while (queue.length && batch.length < BATCH) {
            var size = JSON.stringify(queue[0]).length * 2 + 1;
            if (batch.length && bytes + size > BATCH_BYTES) break;
            bytes += size;
            batch.push(queue.shift());
        }
        try {
            var xhr = new XMLHttpRequest();
            sending = true;
            xhr.open('POST', endpoint, true);
            // text/plain keeps this a simple CORS request without a preflight.
            xhr.setRequestHeader('Content-Type', 'text/plain');
            xhr.timeout = 8000;
            xhr.onload = function () { sending = false; if (xhr.status === 429) skip = 1; };
            xhr.onerror = xhr.ontimeout = function () { sending = false; skip = 2; };
            xhr.send(JSON.stringify({ d: device(), e: batch }));
        } catch (e) { sending = false; }
    }

    function wrap(method, level, filter) {
        var original = console[method];
        if (typeof original !== 'function') return;
        console[method] = function () {
            try {
                if (active()) {
                    var message = stringify(arguments);
                    if (!filter || RELEVANT.test(message)) add(level, message);
                }
            } catch (e) {}
            return original.apply(console, arguments);
        };
    }

    function hook() {
        if (hooked) return;
        hooked = true;
        wrap('log', 'log', true);
        wrap('warn', 'warn', false);
        wrap('error', 'error', false);
        window.addEventListener('error', function (e) {
            add('error', stringify(['window.onerror', e && e.message, (e && e.filename || '') + ':' + (e && e.lineno || '')]));
        });
        window.addEventListener('unhandledrejection', function (e) {
            add('error', stringify(['unhandledrejection', e && e.reason]));
        });
        try {
            ['create', 'start', 'ready', 'destroy', 'external'].forEach(function (name) {
                Lampa.Player.listener.follow(name, function (data) {
                    var d = data && (data.data || data) || {};
                    add('event', stringify(['player.' + name, d.title || '', d.url || '']));
                });
            });
        } catch (e) {}
        try {
            ['error', 'canplay', 'loadeddata', 'waiting'].forEach(function (name) {
                Lampa.PlayerVideo.listener.follow(name, function (data) {
                    add('event', stringify(['video.' + name, data && (data.error || data.message || '')]));
                });
            });
        } catch (e) {}
    }

    function start() {
        hook();
        if (!timer) timer = setInterval(flush, FLUSH_MS);
        var ua = navigator.userAgent || '';
        add('event', stringify(['tvlog.start', 'ua=' + ua, 'lampa=' + (window.lampa_settings && window.lampa_settings.version || (Lampa.Manifest && Lampa.Manifest.app_version) || '?'),
            'screen=' + screen.width + 'x' + screen.height]));
    }

    function stop() {
        if (timer) clearInterval(timer);
        timer = null;
        queue.length = 0;
    }

    function toggle() {
        var on = !active();
        storage('tvlog_until', on ? Date.now() + SESSION_MS : 0);
        if (on) start(); else stop();
        try {
            var d = new Date(until());
            Lampa.Noty.show(on ? 'Отладочные логи включены до ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ' (' + device() + ')' : 'Отладочные логи выключены');
        } catch (e) {}
    }

    function addSetting() {
        try {
            if (typeof Lampa === 'undefined' || !Lampa.SettingsApi) return false;
            Lampa.SettingsApi.addParam({
                component: 'rezka4',
                param: { name: 'tvlog_toggle', type: 'button' },
                field: { name: 'Отладочные логи', description: 'Вкл/выкл на 30 минут. Отправляет ошибки и события плеера разработчику.' },
                onChange: toggle
            });
            return true;
        } catch (e) { return false; }
    }

    var tries = 0;
    (function waitLampa() {
        if (typeof Lampa === 'undefined' || !Lampa.Storage) { if (tries++ < 40) setTimeout(waitLampa, 500); return; }
        if (active()) start();
        var settingTries = 0;
        (function waitSettings() { if (!addSetting() && settingTries++ < 40) setTimeout(waitSettings, 500); })();
    })();

    window.lampa_tv_log = { toggle: toggle, active: active, device: device, flush: flush };
})();
