;(function () {
    'use strict';

    // Lampa's video screensavers (Aerial, Cub) destroy themselves with
    // html.remove() only. The detached <video> keeps playing and holds the
    // TV's hardware decoder, so the next film fails with "Не удалось
    // декодировать видео" (seen on Xiaomi MiTV: OMX.MS.AVC.Decoder err -12).
    // Release any <video> that leaves the document and does not come back.
    if (window.lampa_video_release_installed) return;
    window.lampa_video_release_installed = true;

    function connected(node) {
        if (typeof node.isConnected === 'boolean') return node.isConnected;
        return !!(document.documentElement && document.documentElement.contains(node));
    }

    function release(video) {
        if (connected(video)) return;
        if (!video.getAttribute('src') && !video.currentSrc) return;
        try {
            video.pause();
            video.removeAttribute('src');
            var sources = video.getElementsByTagName ? video.getElementsByTagName('source') : [];
            for (var i = sources.length - 1; i >= 0; i--) sources[i].parentNode.removeChild(sources[i]);
            video.load();
            console.log('VIDEO-RELEASE', 'freed decoder of a removed video', video.className || '');
        } catch (e) {}
    }

    function collect(node, out) {
        if (!node || node.nodeType !== 1) return;
        if (node.tagName === 'VIDEO') out.push(node);
        else if (node.getElementsByTagName) {
            var list = node.getElementsByTagName('video');
            for (var i = 0; i < list.length; i++) out.push(list[i]);
        }
    }

    function onMutations(records) {
        var removed = [];
        for (var i = 0; i < records.length; i++) {
            var nodes = records[i].removedNodes || [];
            for (var j = 0; j < nodes.length; j++) collect(nodes[j], removed);
        }
        if (!removed.length) return;
        // Lampa may move an element (remove + insert); check after the current task.
        setTimeout(function () {
            for (var k = 0; k < removed.length; k++) release(removed[k]);
        }, 0);
    }

    function install() {
        if (typeof MutationObserver === 'undefined' || !document.body) return;
        new MutationObserver(onMutations).observe(document.body, { childList: true, subtree: true });
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install);
    else install();
})();
