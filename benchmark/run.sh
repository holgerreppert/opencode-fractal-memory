#!/usr/bin/env bash
# Build the benchmark image and run one headless opencode scenario inside it.
#
# Usage:
#   ./run.sh --build                 # build image only
#   ./run.sh "fix the failing test"  # run one prompt in a fresh container
#
# Isolation guarantees:
#   - fresh container per run (always-fresh starting point)
#   - no mount of host ~/.config/opencode (image has its own OPENCODE_HOME)
#   - workdir starts empty; seed project deploy comes later (see README)
set -euo pipefail

cd "$(dirname "$0")/.."

IMAGE=opencode-bench

if [[ "${1:-}" == "--build" ]]; then
  docker build -f benchmark/Dockerfile -t "$IMAGE" .
  exit 0
fi

PROMPT="${1:?usage: run.sh [--build | \"<prompt>\"]}"

# API keys pass through from the environment (never baked into the image).
docker run --rm \
  ${OPENCODE_API_KEY:+-e OPENCODE_API_KEY="$OPENCODE_API_KEY"} \
  ${ANTHROPIC_API_KEY:+-e ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY"} \
  ${OPENROUTER_API_KEY:+-e OPENROUTER_API_KEY="$OPENROUTER_API_KEY"} \
  "$IMAGE" run --format json "$PROMPT"
