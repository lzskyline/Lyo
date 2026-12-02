FROM rust:1.86-bookworm AS builder
WORKDIR /src
COPY . .
RUN cargo build --release -p lyo-sync-server

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --create-home lyo
COPY --from=builder /src/target/release/lyo-sync-server /usr/local/bin/lyo-sync-server
RUN mkdir -p /var/lib/lyo && chown -R lyo:lyo /var/lib/lyo
USER lyo
WORKDIR /var/lib/lyo
ENV LYO_SERVER_DATA_DIR=/var/lib/lyo/data
ENV LYO_MIN_CLIENT_VERSION=0.1.0
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/usr/local/bin/lyo-sync-server", "health"]
ENTRYPOINT ["/usr/local/bin/lyo-sync-server"]
CMD ["serve", "--bind", "0.0.0.0:8080"]
