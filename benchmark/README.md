# Benchmark harness (Docker)

Isolated environment for the trajectory record→rerun benchmark
(`plan:trajectory-record-rerun-benchmark`). The host's production
`~/.config/opencode/memory.db` (985+ nodes) is **never** touched: every run
gets a fresh project dir with its own small codebase and empty `memory.db`.

## Layout

```
benchmark/
├── Dockerfile       # SOURCE variant (opencode-bench): plugin baked from repo source,
│                    #   built at image build time; isolated OPENCODE_HOME
├── Dockerfile.npm   # NPM variant (opencode-bench:npm): plugin loaded via opencode's
│                    #   automatic npm mechanism (bare name + `opencode plugin add
│                    #   opencode-fractal-memory@0.10.3` pre-install), resolved from
│                    #   opencode's package cache at runtime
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

# npm variant — plugin via opencode's automatic npm plugin mechanism:
docker build -f benchmark/Dockerfile.npm -t opencode-bench:npm .
docker run --rm opencode-bench:npm --version
```

## Plugin loading — two verified variants

Both load v0.10.3 into an isolated `OPENCODE_HOME`; the `PLUGIN_LOADED_FROM`
beacon in `$OPENCODE_HOME/logs/memory-plugin.log` shows which path served it:

| Variant | Config entry | Beacon `resolvedDir` |
|---|---|---|
| `opencode-bench` (source) | `"/home/bench/plugin"` | `/home/bench/plugin/dist/plugin` |
| `opencode-bench:npm` (npm) | `"opencode-fractal-memory"` | `~/.cache/opencode/npm/opencode-fractal-memory@0.10.3/…/dist/plugin` |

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
