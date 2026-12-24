# Hardened minimal runtime Dockerfile for Vein (Blood Durable Execution Engine)
# Works both in multi-arch CI (using prebuilt binaries/linux-$TARGETARCH/vein)
# and locally (using bin/vein).
FROM debian:bookworm-slim AS runtime

ARG TARGETARCH
ARG BIN_PATH=bin/vein

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --create-home --shell /usr/sbin/nologin vein \
    && mkdir -p /data && chown vein:vein /data

COPY ${BIN_PATH} /usr/local/bin/vein
RUN chmod 755 /usr/local/bin/vein

USER 10001:10001
ENV VEIN_PORT=8288 \
    VEIN_DB=/data/vein.db \
    VEIN_SYNC_MODE=full \
    VEIN_PROD=true

EXPOSE 8288
VOLUME ["/data"]

HEALTHCHECK --interval=10s --timeout=3s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${VEIN_PORT}/healthz" || exit 1

ENTRYPOINT ["/usr/local/bin/vein"]
