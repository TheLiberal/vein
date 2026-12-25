# Hardened minimal runtime Dockerfile for Vein (Blood Durable Execution Engine)
# Uses ubuntu:24.04 (glibc 2.39) to match the Linux release build runners (glibc >= 2.38).
# Includes optional zero-config Litestream WAL replication when VEIN_BACKUP_S3_URL is set.
FROM ubuntu:24.04 AS runtime

# Release multi-arch builds place binaries at amd64/vein and arm64/vein;
# for local single-arch builds from `bin/vein`, pass `--build-arg BIN_PATH=bin/vein`.
ARG TARGETARCH
ARG BIN_PATH=${TARGETARCH}/vein
ARG LITESTREAM_VERSION=0.3.13

ENV DEBIAN_FRONTEND=noninteractive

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
