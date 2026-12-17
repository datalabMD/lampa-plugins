# TorrServer with GStreamer

`ghcr.io/datalabmd/torrserver-gst:<version>` is the upstream [TorrServer](https://github.com/YouROK/TorrServer) `-gst` release binary (checked against its sha256) on Debian bookworm with GStreamer 1.22, ffmpeg and wget. It is built by `.github/workflows/torrserver-image.yml` on every change in this folder.

It is a drop-in replacement for `ghcr.io/yourok/torrserver`: same environment variables, `/docker-entrypoint.sh`, paths and port, so the Coolify TorrServe compose only changes its `image:` line. The data volume (`/opt/ts`) is kept.

Lampa shows "Транскодирование" in Settings → TorrServer once `/gst/echo` works. Enable it on televisions whose built-in player cannot decode AC3/E-AC3/DTS (Android TV WebView); leave it off elsewhere (VIDAA plays the original file directly).

To update TorrServer, change `TS_VERSION` and both `TS_SHA256_*` values (the release assets' `digest` field) and push. To roll back, set the compose image back to `ghcr.io/yourok/torrserver:<version>`.
