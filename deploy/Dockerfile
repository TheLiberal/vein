# Hardened minimal runtime Dockerfile for Vein (Blood Durable Execution Engine)
# Includes optional zero-config Litestream WAL replication when VEIN_BACKUP_S3_URL is set.
FROM debian:bookworm-slim AS runtime

ARG TARGETARCH=arm64
ARG BIN_PATH=bin/vein
ARG LITESTREAM_VERSION=0.3.13

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL "https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION}/litestream-v${LITESTREAM_VERSION}-linux-${TARGETARCH}.tar.gz" \
       | tar -xz -C /usr/local/bin litestream \
    && chmod 755 /usr/local/bin/litestream \
    && useradd --system --uid 10001 --create-home --shell /usr/sbin/nologin vein \
    && mkdir -p /data && chown vein:vein /data

COPY ${BIN_PATH} /usr/local/bin/vein
COPY deploy/entrypoint.sh /usr/local/bin/vein-entrypoint.sh
RUN chmod 755 /usr/local/bin/vein /usr/local/bin/vein-entrypoint.sh

USER 10001:10001
ENV VEIN_PORT=8288 \
    VEIN_DB=/data/vein.db \
    VEIN_SYNC_MODE=full \
    VEIN_PROD=true

EXPOSE 8288
VOLUME ["/data"]

HEALTHCHECK --interval=10s --timeout=3s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${VEIN_PORT}/healthz" || exit 1

ENTRYPOINT ["/usr/local/bin/vein-entrypoint.sh"]
