;(function () {
    'use strict';

    var sourceOrigin = __TORRSERVE_SOURCE_ORIGIN_JSON__;
    var ticketEndpoint = __TORRSERVE_TICKET_ENDPOINT_JSON__;
    var playbackPrefix = ticketEndpoint.slice(0, ticketEndpoint.lastIndexOf('/') + 1);
    // Tickets requested at most per launch (current file, qualities, playlist).
    var MAX_SIGNED = 30;

    function isTorrServeStream(url) {
        if (typeof url !== 'string' || url.indexOf(sourceOrigin + '/stream/') !== 0) return false;
        try {
            var parsed;
            if (typeof window.URL === 'function') parsed = new window.URL(url);
            else {
                parsed = document.createElement('a');
                parsed.href = url;
            }
            return parsed.protocol + '//' + parsed.host === sourceOrigin &&
                parsed.pathname.indexOf('/stream/') === 0 && !parsed.hash;
        } catch (e) {
            return false;
        }
    }

    // TorrServer -gst builds: Lampa plays <server>/gst/<hash>/master.m3u8?index=N&audio=M
    // (HLS with the audio transcoded to AAC) when "Транскодирование" is enabled.
    var GST = /^\/gst\/([a-f0-9]{40})\/master\.m3u8$/i;

    function parse(url) {
        if (typeof window.URL === 'function') return new window.URL(url);
        var a = document.createElement('a');
        a.href = url;
        return a;
    }

    function gstHash(url) {
        if (typeof url !== 'string' || url.indexOf(sourceOrigin + '/gst/') !== 0) return null;
        try {
            var parsed = parse(url);
            var match = GST.exec(parsed.pathname);
            return parsed.protocol + '//' + parsed.host === sourceOrigin && !parsed.hash && match ? match[1].toLowerCase() : null;
        } catch (e) {
            return null;
        }
    }

    function isTorrServeMedia(url) {
        return isTorrServeStream(url) || !!gstHash(url);
    }

    function validTicket(reply) {
        // The gateway enforces expiry using its own clock.
        return reply && typeof reply.url === 'string' && reply.url.indexOf(playbackPrefix) === 0 &&
            /^(?:(?:media|play)\/[a-f0-9]{64}|gst\/[a-f0-9]{64}\/master\.m3u8\?[a-z0-9=&]+)$/.test(reply.url.slice(playbackPrefix.length)) &&
            typeof reply.expiresAt === 'number' && isFinite(reply.expiresAt) &&
            reply.expiresAt === Math.floor(reply.expiresAt) && reply.expiresAt > 0;
    }

    function install() {
        var app = window.Lampa;
        if (!app || !app.Player || !app.Player.listener) return setTimeout(install, 200);
        if (window.datalabTorrServePlayerInstalled) return;
        window.datalabTorrServePlayerInstalled = true;

        var pending = null, active = null, replaying = null;

        // Lampa re-opens a gst stream itself (audio track switch, playback info) through
        // Torserver.toPlayUrl(original URL). Point those at the active gateway session.
        function gstSession(url) {
            var job = active;
            if (!job || !job.gstBase || gstHash(url) !== job.gstHash) return url;
            var query = url.indexOf('?') >= 0 ? url.slice(url.indexOf('?')) : '';
            return job.gstBase + 'master.m3u8' + query;
        }
        try {
            if (app.Torserver && typeof app.Torserver.toPlayUrl === 'function' && !app.Torserver.toPlayUrl.datalabGst) {
                var stockToPlayUrl = app.Torserver.toPlayUrl;
                var wrapped = function (url) {
                    var result = stockToPlayUrl.apply(this, arguments);
                    try { return gstSession(result); } catch (e) { return result; }
                };
                wrapped.datalabGst = true;
                app.Torserver.toPlayUrl = wrapped;
            }
        } catch (e) {}
        var subtitleTimer = null, subtitleGeneration = 0;

        function cancelSubtitles() {
            subtitleGeneration++;
            if (subtitleTimer !== null) {
                try { clearTimeout(subtitleTimer); } catch (e) {}
                subtitleTimer = null;
            }
        }

        function selectedNativeSubtitle(job, video) {
            if (!job || active !== job || !video || app.PlayerVideo.video() !== video ||
                video.tagName !== 'VIDEO' || video.customSubs || video.webos_subs || video.destroy) return null;
            function owns(url) {
                return job.urls.some(function (original) { return job.tickets[original] === url; });
            }
            // During source loading, keep stock selection instead of disabling a track we may lose.
            if (!video.currentSrc || video.currentSrc !== video.src || !owns(video.src)) return null;
            var tracks = video.textTracks, selected = null;
            if (!tracks) return null;
            for (var i = 0; i < tracks.length; i++) {
                if (tracks[i].selected === true) {
                    if (selected) return null;
                    selected = tracks[i];
                }
            }
            return selected && !selected.onSelect &&
                (selected.kind === 'subtitles' || selected.kind === 'captions') ? selected : null;
        }

        function nativeSubtitleSelected() {
            cancelSubtitles();
            var generation = subtitleGeneration, job = active, video, selected, src, currentSrc;
            function enableCurrent() {
                if (generation === subtitleGeneration && selected && video.src === src &&
                    video.currentSrc === currentSrc && selectedNativeSubtitle(job, video) === selected &&
                    selected.mode !== 'showing') {
                    selected.mode = 'showing';
                }
            }
            try {
                video = app.PlayerVideo.video();
                selected = selectedNativeSubtitle(job, video);
                if (!selected || selected.mode !== 'showing') return;
                src = video.src;
                currentSrc = video.currentSrc;
                // VIDAA workaround: emulate the user's working Off -> On sequence once.
                // 200ms is a bounded off interval, not a guaranteed firmware timing requirement.
                selected.mode = 'disabled';
                subtitleTimer = setTimeout(function () {
                    if (generation !== subtitleGeneration) return;
                    subtitleTimer = null;
                    try { enableCurrent(); }
                    catch (e) { try { enableCurrent(); } catch (ignored) {} }
                }, 200);
            } catch (e) {
                // A failed setter/timer must not strand the still-current choice in Off.
                try { enableCurrent(); } catch (ignored) {}
            }
        }

        try {
            var ua = window.navigator && window.navigator.userAgent || '';
            if (/\bVIDAA\b/i.test(ua) && !/Android|Roku|CrKey|lampa_client/i.test(ua) &&
                app.PlayerPanel && app.PlayerPanel.listener && app.PlayerVideo &&
                typeof app.PlayerVideo.video === 'function' && app.PlayerVideo.listener) {
                app.PlayerPanel.listener.follow('subsview', nativeSubtitleSelected);
                app.PlayerVideo.listener.follow('destroy', cancelSubtitles);
            }
        } catch (e) {}

        function cancel() {
            cancelSubtitles();
            if (!pending) return;
            var job = pending;
            pending = null;
            if (job.retryTimer !== null) {
                clearTimeout(job.retryTimer);
                job.retryTimer = null;
            }
            var xhr = job.xhr;
            job.xhr = null;
            if (xhr) xhr.abort();
            app.Loading.stop();
        }

        // The stock player compares playlist items by their original URL. Restore it
        // once video.src is set. Keep signed quality choices until playback ends.
        function restoreUrl(job) {
            job.urls.forEach(function (url) {
                if (job.data.url === job.tickets[url]) job.data.url = url;
            });
            if (job.playlist) {
                job.playlist.forEach(function (item, i) {
                    if (item && job.tickets[job.playlistUrls[i]] === item.url) item.url = job.playlistUrls[i];
                });
            }
        }

        function externalAndroid(data) {
            try {
                if (!app.Platform || typeof app.Platform.is !== 'function' || !app.Platform.is('android')) return false;
                var need = data.torrent_hash ? 'player_torrent' : 'player';
                return data.launch_player === 'android' || (!data.launch_player && app.Storage.field(need) === 'android');
            } catch (e) {
                return false;
            }
        }

        function release() {
            cancelSubtitles();
            if (!active) return;
            restoreUrl(active);
            if (active.variants && active.data.quality === active.variants) active.data.quality = active.quality;
            active = null;
        }

        function fail(job, message) {
            if (pending !== job) return;
            cancel();
            app.Noty.show(message);
        }

        function replay(job) {
            var data = job.data;
            if (job.quality) {
                // Player.play can replace data.url from the quality selector before
                // setting video.src. Preserve its metadata and sign each direct file.
                job.variants = {};
                Object.keys(job.quality).forEach(function (key) {
                    var item = job.quality[key];
                    var signed = job.tickets[typeof item === 'string' ? item : item && item.url];
                    if (signed && typeof item === 'object') {
                        var copy = {};
                        Object.keys(item).forEach(function (name) { copy[name] = item[name]; });
                        copy.url = signed;
                        job.variants[key] = copy;
                    } else job.variants[key] = signed || item;
                });
                data.quality = job.variants;
            }
            data.url = job.tickets[job.urls[0]];
            job.gstHash = gstHash(job.urls[0]);
            if (job.gstHash) job.gstBase = data.url.slice(0, data.url.indexOf('master.m3u8'));
            if (job.external) {
                job.playlist = data.playlist;
                job.playlistUrls = job.playlist.map(function (item) { return item && item.url; });
                job.playlist.forEach(function (item) {
                    if (item && job.tickets[item.url]) item.url = job.tickets[item.url];
                });
            }
            pending = null;
            app.Loading.stop();
            active = job;
            replaying = data;
            try { app.Player.play(data); }
            finally { replaying = null; }
        }

        function request(job, index, authorization, isRetry) {
            if (pending !== job) return;
            if (index === job.urls.length) return replay(job);
            try {
                sendTicket(job, index, authorization, isRetry);
            } catch (e) {
                fail(job, 'TorrServe: не удалось запросить ссылку для воспроизведения.');
            }
        }

        function sendTicket(job, index, authorization, isRetry) {
            var xhr = new window.XMLHttpRequest();
            job.xhr = xhr;
            xhr.open('POST', ticketEndpoint, true);
            xhr.timeout = 12000;
            xhr.setRequestHeader('Content-Type', 'application/json');
            xhr.setRequestHeader('Authorization', authorization);
            xhr.onload = function () {
                if (pending !== job || job.xhr !== xhr) return;
                job.xhr = null;
                var reply;
                if (xhr.status === 200) {
                    try { reply = JSON.parse(xhr.responseText); } catch (e) {}
                }
                if (!validTicket(reply)) {
                    fail(job, xhr.status === 401 ? 'TorrServe: проверьте логин и пароль.' :
                        'TorrServe: не удалось получить ссылку для воспроизведения.');
                    return;
                }
                job.tickets[job.urls[index]] = reply.url;
                request(job, index + 1, authorization);
            };
            function transportFailed(message) {
                if (pending !== job || job.xhr !== xhr) return;
                job.xhr = null;
                if (isRetry) return fail(job, message);
                var timer = setTimeout(function () {
                    if (pending !== job || job.retryTimer !== timer) return;
                    job.retryTimer = null;
                    request(job, index, authorization, true);
                }, 750);
                job.retryTimer = timer;
            }
            xhr.onerror = function () {
                transportFailed('TorrServe: ошибка сети при получении ссылки (2 попытки).');
            };
            xhr.ontimeout = function () {
                transportFailed('TorrServe: истекло время ожидания ссылки (2 попытки).');
            };
            // Lampa treats /play/<word> as live MPEG-TS. Request an unambiguous
            // media URL; older gateways may still return the supported legacy route.
            xhr.send(JSON.stringify({url: job.urls[index], playback: 'media'}));
        }

        app.Player.listener.follow('create', function (event) {
            cancelSubtitles();
            var data = event.data;
            if (replaying && replaying === data) {
                replaying = null;
                return;
            }
            cancel();
            release();
            if (!data || !isTorrServeMedia(data.url) || typeof event.abort !== 'function') return;
            // Lampa stores a single login for its selected TorrServer. A URL
            // supplied by another plugin must never borrow an unrelated login.
            if (!app.Torserver || typeof app.Torserver.url !== 'function' ||
                String(app.Torserver.url()).replace(/\/+$/, '') !== sourceOrigin ||
                !app.Storage.field('torrserver_auth')) return;
            event.abort();
            var job = {data: data, urls: [data.url], tickets: Object.create(null), quality: data.quality, retryTimer: null};
            if (job.quality && typeof job.quality === 'object') {
                Object.keys(job.quality).forEach(function (key) {
                    var item = job.quality[key];
                    var url = typeof item === 'string' ? item : item && item.url;
                    if (isTorrServeMedia(url) && job.urls.indexOf(url) === -1) job.urls.push(url);
                });
            }
            // The Android app starts an external player at the playlist item whose
            // URL equals data.url, falling back to the first raw (unauthorized) item.
            job.external = externalAndroid(data) && Array.isArray(data.playlist);
            if (job.external) {
                var items = data.playlist, start = 0;
                for (var p = 0; p < items.length; p++) if (items[p] && items[p].url === data.url) { start = p; break; }
                for (var q = 0; q < items.length && job.urls.length < MAX_SIGNED; q++) {
                    var entry = items[(start + q) % items.length];
                    var link = entry && entry.url;
                    if (isTorrServeMedia(link) && job.urls.indexOf(link) === -1) job.urls.push(link);
                }
            }
            pending = job;
            app.Loading.start(function () { if (pending === job) cancel(); }, 'TorrServe: открываем видео');
            try {
                var login = app.Storage.get('torrserver_login');
                // Storage.get converts all-digit strings to integers, losing leading zeros.
                var password = app.Storage.value('torrserver_password');
                if (!login || !password) return fail(job, 'TorrServe: укажите логин и пароль в настройках Lampa.');
                request(job, 0, 'Basic ' + window.btoa(login + ':' + password));
            } catch (e) {
                fail(job, 'TorrServe: не удалось запросить ссылку для воспроизведения.');
            }
        });

        app.Player.listener.follow('ready', function (data) {
            if (active && active.data === data) restoreUrl(active);
        });
        // The Android bridge serialized the signed URLs synchronously; give Lampa
        // back its original playlist for timelines and the next launch.
        app.Player.listener.follow('external', function (data) {
            if (active && active.data === data) release();
        });
        function close() { cancel(); release(); }
        app.Player.listener.follow('close', close);
        app.Player.listener.follow('destroy', close);
    }

    install();
})();
