# TorrServer with GStreamer (HLS remux + audio transcoding to AAC).
# Upstream publishes the -gst build only as release binaries, not as a Docker image.
# Runtime behaviour (env vars, /docker-entrypoint.sh, paths) matches ghcr.io/yourok/torrserver.
FROM debian:bookworm-slim

ARG TS_VERSION=MatriX.152
ARG TARGETARCH
# sha256 digests of the release assets (GitHub release "digest" field).
ARG TS_SHA256_AMD64=7654b63fa411bb0016a3abbfa2c19cee8877244aff0567996995bd1d5b34122a
ARG TS_SHA256_ARM64=043a27cb8031d600307a536eb8bdb684ba139b05f3c3b0218fcc58798d1c8af2

ENV TS_CONF_PATH="/opt/ts/config" \
    TS_LOG_PATH="/opt/ts/log" \
    TS_TORR_DIR="/opt/ts/torrents" \
    TS_PORT=8090 \
    GODEBUG=madvdontneed=1

# GStreamer 1.22 (bookworm) with the package set from the TorrServer README.
# ffmpeg keeps the /ffp (ffprobe) track info that the stock image provides; wget serves the healthcheck.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      libgstreamer1.0-0 libgstreamer-plugins-base1.0-0 \
      gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-plugins-bad \
      gstreamer1.0-plugins-base-apps gstreamer1.0-plugins-ugly gstreamer1.0-libav gstreamer1.0-tools \
      ffmpeg wget ca-certificates \
 && rm -rf /var/lib/apt/lists/*

RUN case "$TARGETARCH" in \
      amd64) sum="$TS_SHA256_AMD64" ;; \
      arm64) sum="$TS_SHA256_ARM64" ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && wget -q -O /usr/bin/torrserver \
      "https://github.com/YouROK/TorrServer/releases/download/${TS_VERSION}/TorrServer-gst-linux-${TARGETARCH}" \
 && echo "$sum  /usr/bin/torrserver" | sha256sum -c - \
 && chmod 755 /usr/bin/torrserver

COPY docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod 755 /docker-entrypoint.sh

CMD ["/docker-entrypoint.sh"]
