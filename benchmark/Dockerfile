# Benchmark runner image: opencode CLI + this plugin + tooling.
# Part of the trajectory record→rerun benchmark (plan:trajectory-record-rerun-benchmark).
#
# Build from the REPO ROOT (context = source, Dockerfile = this file):
#   docker build -f benchmark/Dockerfile -t opencode-bench .
# Base image ships only the opencode binary (Alpine + ripgrep) — we add git, bun,
# the plugin built from source, and an isolated OPENCODE_HOME so benchmark runs
# never touch the host's ~/.config/opencode (985+ node production DB).
FROM ghcr.io/anomalyco/opencode:2.6.7 AS plugin

USER root

# git = worktree/HEAD snapshots + repo state recording; curl/ca-cert = provider APIs
RUN apk add --no-cache git curl ca-certificates bash

# bun: single package manager for this repo (build + tests inside the container).
# Base image is Alpine (musl) — must take the -alpine variant, the glibc build
# from oven/bun:1 fails with "required file not found".
COPY --from=oven/bun:1-alpine /usr/local/bin/bun /usr/local/bin/bun

# Non-root user matching typical host uid (avoids root-owned artifacts in mounted
# volumes). MUST exist before any --chown=bench:bench below.
RUN adduser -D -u 1000 bench

# Plugin source (see .dockerignore — node_modules/tests/dbs/.git excluded)
COPY --chown=bench:bench . /home/bench/plugin
RUN cd /home/bench/plugin && bun install --frozen-lockfile && bun run build \
    # ONNX embedding/cross-encoder assets for offline retrieval scoring
    && bun run src/ensure-models.ts

# Isolated opencode home: fresh config, plugin registered by absolute path,
# NO mount of host ~/.config/opencode — every container starts with a clean slate.
ENV OPENCODE_HOME=/home/bench/.config/opencode
RUN mkdir -p "$OPENCODE_HOME" && chown -R bench:bench /home/bench && \
    printf '%s\n' \
      '{' \
      '  "$schema": "https://opencode.ai/config.json",' \
      '  "plugins": ["/home/bench/plugin"]' \
      '}' > "$OPENCODE_HOME/opencode.json" && \
    chown -R bench:bench /home/bench/.config

ENV HOME=/home/bench
USER bench
WORKDIR /home/bench/work

ENTRYPOINT ["opencode"]
CMD ["--version"]
