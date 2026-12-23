# Multi-stage Dockerfile for Vein (Blood Durable Execution Engine)
FROM debian:bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data

COPY bin/vein /usr/local/bin/vein
RUN chmod +x /usr/local/bin/vein

EXPOSE 8288
VOLUME ["/data"]

HEALTHCHECK --interval=10s --timeout=3s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8288/health || exit 1

ENTRYPOINT ["/usr/local/bin/vein"]
CMD ["--port", "8288", "--db", "/data/vein.db", "--poll-ms", "20"]
