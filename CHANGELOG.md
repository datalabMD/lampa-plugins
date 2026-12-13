# Changelog

## 2026-12-13 TorrServe playback after a Lampa player update

**Resolved on Hisense VIDAA.** Lampa 3.5.3 showed a loading spinner for ordinary
video files even after TorrServer finished preloading. The speed in the info
panel measures [TorrServer downloads](https://github.com/yumata/lampa/blob/a299315ae0c738e86c22c4b394dbddd7418cc699/app.min.js#L30901-L30918).
It can keep updating while playback stalls.

### What changed upstream

[Lampa commit a299315](https://github.com/yumata/lampa/commit/a299315ae0c738e86c22c4b394dbddd7418cc699)
added [a URL rule for Astra/Cesbo live streams](https://github.com/yumata/lampa/blob/a299315ae0c738e86c22c4b394dbddd7418cc699/app.min.js#L27697-L27734).
Our existing `/torrserve/play/<ticket>` URLs matched that rule regardless of
the original file format. On the affected TV, Lampa
[selected mpegts.js](https://github.com/yumata/lampa/blob/a299315ae0c738e86c22c4b394dbddd7418cc699/app.min.js#L30083-L30089)
before inspecting the media. The TV console showed `use mpegts.js for` and
`mpegts.js start` for an AVI file.

### Fix and verification

[PR #1](https://github.com/datalabMD/lampa-plugins/pull/1) introduced
`/torrserve/media/<ticket>` for updated addons. Cached addons can still request
the legacy path. Both routes share authorization, expiry and HTTP Range handling.

After deployment, playback was confirmed on the affected TV. If the same
symptom returns, fully restart Lampa to reload the addon. For an ordinary MKV
or MP4, check **Console → Player** for `video load url` with `/torrserve/media/`.
Redact the ticket before sharing logs.

The [addon tests](proxy/tests/torrserve-addon.test.cjs) and
[HTTP tests](proxy/tests/torrserve-media-route.test.js) cover the URL collision,
legacy clients, seeking and access checks. All 57 tests passed on Node.js 20.
