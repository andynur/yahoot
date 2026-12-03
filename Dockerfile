FROM rust:1.100.1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY apps/server-rust apps/server-rust
RUN cargo build --locked --release

FROM scratch AS binary
COPY --from=build /src/target/release/yahoot-server /yahoot-server
COPY apps/web/dist /web

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl \
 && rm -rf /var/lib/apt/lists/* \
 && install -d -o 10001 -g 10001 /data /app/apps/server/uploads
WORKDIR /app
COPY --from=binary /yahoot-server ./yahoot-server
COPY --from=binary /web ./web
ENV NODE_ENV=production \
    PORT=3020 \
    WEB_DIST=/app/web \
    DATABASE_PATH=/data/yahoot.db \
    UPLOAD_DIR=/app/apps/server/uploads
USER 10001:10001
VOLUME ["/data", "/app/apps/server/uploads"]
EXPOSE 3020
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null || exit 1
ENTRYPOINT ["/app/yahoot-server"]
