FROM node:24-bookworm-slim AS frontend
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig*.json vite.config.ts ./
COPY src ./src
COPY scripts/ssh-agent-install-local.sh scripts/ssh-agent-install-remote.sh scripts/ssh-agent-probe.sh ./scripts/
RUN npm run build

FROM rust:bookworm AS backend
WORKDIR /build
COPY agent-cli/Cargo.toml agent-cli/Cargo.lock ./agent-cli/
# Build the dependency graph against stub sources in its own layer, so a source
# edit does not re-download and recompile every crate (bundled SQLite alone
# takes minutes).
RUN mkdir -p agent-cli/src \
    && echo 'fn main() {}' > agent-cli/src/main.rs \
    && echo 'fn main() {}' > agent-cli/src/web.rs \
    && touch agent-cli/src/lib.rs \
    && cargo build --locked --release --manifest-path agent-cli/Cargo.toml \
        --features web --bin yterminal-agent --bin yterminal-web \
    && rm -rf agent-cli/src
COPY agent-cli/src ./agent-cli/src
COPY src-tauri/src ./src-tauri/src
# COPY keeps the context's mtimes, which can predate the stub build above;
# touching the crate roots makes cargo rebuild yterminal from real sources.
RUN touch agent-cli/src/main.rs agent-cli/src/web.rs agent-cli/src/lib.rs \
    && cargo build --locked --release --manifest-path agent-cli/Cargo.toml \
        --features web --bin yterminal-agent --bin yterminal-web

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates git openssh-client procps curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --shell /bin/bash --uid 1000 yterminal

COPY --from=frontend /build/dist /opt/yterminal/dist
COPY --from=backend /build/agent-cli/target/release/yterminal-agent /usr/local/bin/
COPY --from=backend /build/agent-cli/target/release/yterminal-web /usr/local/bin/
COPY --chmod=755 docker/entrypoint.sh /usr/local/bin/yterminal-entrypoint

ENV HOME=/home/yterminal \
    SHELL=/bin/bash \
    YTERMINAL_WEB_ASSETS=/opt/yterminal/dist \
    YTERMINAL_WEB_LISTEN=0.0.0.0:8080
USER yterminal
WORKDIR /home/yterminal
EXPOSE 8080
HEALTHCHECK CMD curl -fsS http://127.0.0.1:8080/ >/dev/null
ENTRYPOINT ["/usr/local/bin/yterminal-entrypoint"]
