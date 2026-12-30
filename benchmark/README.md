# Benchmark harness (Docker)

Isolated environment for the trajectory record→rerun benchmark
(`plan:trajectory-record-rerun-benchmark`). The host's production
`~/.config/opencode/memory.db` (985+ nodes) is **never** touched: every run
gets a fresh project dir with its own small codebase and empty `memory.db`.

## Layout

```
benchmark/
├── Dockerfile       # opencode 2.6.7 + git + bun + plugin built from source,
│                    #   isolated OPENCODE_HOME (no host config mount)
├── run.sh           # build image / run one scenario headless (JSON output)
├── scenarios/       # message chains + verifiers (TODO)
└── seed/            # small fixture project deployed into the container (TODO)
```

## Quick start

```bash
# from the repo root (context = source, Dockerfile references ./benchmark/Dockerfile):
docker build -f benchmark/Dockerfile -t opencode-bench .
# or: benchmark/run.sh --build
docker run --rm opencode-bench --version   # sanity check

# one headless scenario run (API keys pass through env, never baked in):
benchmark/run.sh "fix the failing test"
```

## Design (from the refined plan)

1. **Seed**: deploy a small project + fresh `memory.db` into a container workdir.
2. **Spawn**: headless `opencode run "<msg>"` chains, one container per arm
   (memory ON vs OFF), same seed, same model, pinned opencode version.
3. **Record**: actions/turns/token usage from CLI output + plugin session_metrics.
4. **Score**: deterministic verifier (bun test exit / fail-to-pass predicates).

Isolation rules:
- image pins opencode version (2.6.7) — no drift between runs
- container gets no mount of host `~/.config/opencode`
- fresh workdir per run = always-fresh starting point
- benchmark dir is gitignored for artifacts (traces/, *.db)
