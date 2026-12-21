# openbot-maintainer

Standalone self-dogfooding OSS maintainer agent for **`openbot-hub/openbot`** (read-only upstream) ↔ **`arcade-agent/openbot`** (owned fork), achieving full parity with [`AIKitLLC/oss-maintainer-agent`](https://github.com/AIKitLLC/oss-maintainer-agent) in zero-dependency TypeScript ESM (**Node 22** + **Bun**).

## Capabilities

- **Self-Dogfooding Fork Runtime (`src/openbot-maintainer.ts`, `scripts/link-fork-openbot.sh`)**: Dynamically binds `OPENBOT_FORK_DIR` (`dist/index.js`), enforces bounded multipass tool-loop dedup/capping (`GATE-CUSTOM-OPENBOT-MULTIPASS-TOOL-LOOP`), Biome/Knip dead-export & circular-import hygiene (`GATE-CUSTOM-OPENBOT-BIOME-KNIP`), and executes the `gen N -> gen N+1` drift-detect → rebuild → re-run → fail-closed rollback state machine.
- **Sandboxed Coding Workspace (`src/workspace-tools.ts`)**: 9 jailed tools (`list_files`, `search_code`, `read_file`, `edit_file`, `create_file`, `delete_file`, `move_file`, `revert_file`, `git_diff_summary`) with symlink escape blocking, secret/forbidden-pattern refusal, and protected-hub guards (`src/backend/agent/`, `src/backend/workflows/`, `src/main/`, `src/preload/`, `src/renderer/`).
- **`rul-codegraph` MCP Client (`src/rul-codegraph-client.ts`, `src/ts-graph-extractor.ts`)**: Stdio JSON-RPC 2.0 client for `rulite-mcp` (`lang: "ts"` native oxc AST with `doc_ingest` + `rulite-sql` fallback), Turn-1 `graph_blast_radius`, `graph_lookup`, `semanticSearch`, barrel-cycle detection, and schema-valid `codegraph-receipt.json` emission.
- **DeepSeek Flash LLM Client (`src/deepseek-flash-client.ts`)**: Default `deepseek` (`deepseek-flash` on `https://api.deepseek.com/v1`, `DEEPSEEK_API_KEY`, overrides `DEEPSEEK_BASE_URL` / `OSM_DEEPSEEK_BASE_URL` and `DEEPSEEK_MODEL` / `OSM_DEEPSEEK_MODEL`) with automatic OpenRouter (`OPENROUTER_API_KEY`) and Gemini (`GEMINI_API_KEY`) fallbacks.
- **Autonomous Optimizer & Fork PR Reviewer (`src/optimizer-agent.ts`, `src/fork-pr-reviewer.ts`)**: Batched JSON tool loop (≤5 actions/turn), mandatory Turn-1 `graph_blast_radius`, subtree cooldown tracker, redacted lesson distillation, and strictly fork-only auto-merge gating (`auto/arcade-*`, `auto/fix-*`, 12/12 Vital + 2/2 Extended + 2/2 Custom gates).
- **Inbound Stdio MCP Server (`src/osm-mcp-server.ts`)**: Exposes the 6 deterministic `osm.*` tools: `osm.list_pairs`, `osm.detect_drift`, `osm.run_dogfood_selfcheck`, `osm.self_rebuild_rerun`, `osm.cross_compare`, `osm.query_lessons`.

## Quick Start

```bash
# Run on Node 22 (zero install)
npm test

# Run on Bun (zero install)
npm run test:bun

# Build optional rul-codegraph MCP native sidecar (~/.local/bin/rulite-mcp)
bash scripts/build-rulite-mcp.sh

# Self-check (live rulite-mcp receipt when installed)
bash scripts/link-fork-openbot.sh --mode selfcheck

# Start inbound stdio MCP server
npm run mcp:serve
```

## Governance

- **Upstream (`openbot-hub/openbot`)**: Strictly read-only. Zero automated PRs, issues, or comments (`upstream_automation: false`, owner `tuannx` approval required).
- **Workflows**: `.github/workflows/maintainer-loop.yml` uses manual `workflow_dispatch` only (zero `cron` / `schedule`).
- **License**: Apache License, Version 2.0.
