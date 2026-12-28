# syntax=docker/dockerfile:1

# Stage 1: Build React + Ant Design Pro frontend
FROM node:22-alpine AS frontend-builder
WORKDIR /build/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

# Stage 2: Build Rust Axum backend
FROM rust:1-bookworm AS backend-builder
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build/backend
COPY backend/Cargo.toml backend/Cargo.lock ./
# Pre-compile dependencies for faster incremental Docker builds
RUN mkdir -p src && echo 'fn main() {}' > src/main.rs \
    && cargo build --release --locked \
    && rm -rf src target/release/awspanel-backend target/release/deps/awspanel_backend*
COPY backend/src ./src
RUN cargo build --release --locked

# Stage 3: Minimal Debian runtime (non-root)
FROM debian:bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libssl3 curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -r -u 10001 -m -d /app -s /usr/sbin/nologin awspanel

WORKDIR /app
COPY --from=backend-builder /build/backend/target/release/awspanel-backend /app/awspanel-backend
COPY --from=frontend-builder /build/frontend/dist /app/frontend/dist
RUN mkdir -p /app/data && chown -R awspanel:awspanel /app

USER awspanel

ENV BIND_ADDR=0.0.0.0:3001
ENV DATA_DIR=/app/data
ENV RUST_LOG=awspanel_backend=info,tower_http=info

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -fsS http://127.0.0.1:3001/api/health || exit 1

ENTRYPOINT ["/app/awspanel-backend"]
