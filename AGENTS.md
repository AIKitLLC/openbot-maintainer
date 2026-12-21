# Agents

Standalone self-dogfooding OSS maintainer agent for **`openbot-hub/openbot`** (read-only upstream) and **`arcade-agent/openbot`** (owned fork), built in zero-dependency TypeScript ESM runnable on both **Node 22** (`--experimental-strip-types`) and **Bun**.

## Source of Truth (SSOT)

1. **`maintainer.yaml`** — canonical config: upstream/fork pair, `merge_policy` (`upstream_automation: false`, `upstream_approver: "tuannx"`), `llm_provider` (`meta-model-api` / `muse-ember-1.1` → `muse-ember-1.0` on `https://api.meta.ai/v1`), `dogfood` lifecycle commands, `rul_codegraph_mcp` (`lang: "ts"`), 12 Vital Gates, 2 Extended Gates, and 2 OpenBot Custom Gates.
2. **`triage-state` branch** — orphan branch storing `metrics.jsonl`, `lessons.json`, `xref-index.json`, `runtime-manifest.json`, and `benchmarks/codegraph-receipt.json`. Never commit fabricated PR numbers, SHAs, benchmark scores, or secrets.
3. **`instructions/arcade-optimizer/v3-typescript.md`** — mandatory Turn-1 `rul-codegraph` MCP (`graph_blast_radius`), barrel-cycle elimination, ESM specifier rules, and `oxlint`/`biome` verification.
4. **`.github/PULL_REQUEST_TEMPLATE.md`** — 7 Mandatory Axes + 12 Vital / 2 Extended / 2 Custom gate delta table.

## Merge, Upstream & Trigger Governance

1. **Fork Internal Auto-Merge (`arcade-agent/openbot` only)**: Allowed **only** on `auto/arcade-*` or `auto/fix-*` branches when **100% of all 12 Vital Gates, 2 Extended Gates, and 2 Custom Gates pass**, `secretsFound == 0`, `unresolvedSymbols == 0`, `unmappedClaims == 0`, `newSmells == 0`, zero deleted tests, and diff limits (`<= 10` files, `<= 400` lines) hold.
2. **Upstream Protection (`openbot-hub/openbot`)**: Strictly read-only. Zero automated PRs, issues, comments, labels, or merges. Every upstream action requires explicit owner (**`tuannx`**) approval.
3. **Workflow Triggers**: `.github/workflows/maintainer-loop.yml` is strictly manual **`workflow_dispatch` only** (zero `cron` / `schedule` triggers).
4. **Review Doctrine**: Every claim maps to verifiable evidence (test name, artifact field, or commit SHA). No LLM judge.
5. **Protected Hubs**: `src/backend/agent/`, `src/backend/workflows/`, `src/main/`, `src/preload/`, and `src/renderer/` require `graph_blast_radius` verification before `SandboxedWorkspaceTools` allows edits.

## 12 Vital + 2 Extended + 2 Custom Gates

- **12 Vital Gates**: `GATE-BUILD-TEST`, `GATE-LINT-FORMAT`, `GATE-ARCADE-L1-L2`, `GATE-ARCADE-ATTEST`, `GATE-REDTEAM-DOCTRINE`, `GATE-DEFECT-PERSISTENCE-SYMMETRY`, `GATE-DEFECT-MULTIPASS-GUARD`, `GATE-DEFECT-EXCEPTION-CONTRACT`, `GATE-DEFECT-OBSERVABILITY-TRAJECTORY`, `GATE-RUL-CODEGRAPH`, `GATE-DOGFOOD-SELFHOST`, `GATE-SELF-REBUILD-RERUN`.
- **2 Extended Gates**: `GATE-PUBLIC-API-COMPAT`, `GATE-SUPPLYCHAIN-HYGIENE`.
- **2 Custom OpenBot Gates**: `GATE-CUSTOM-OPENBOT-BIOME-KNIP`, `GATE-CUSTOM-OPENBOT-MULTIPASS-TOOL-LOOP`.

## Commands

```bash
npm test          # Node 22 native strip-types test suite
npm run test:bun  # Bun test suite
npm run selfcheck # Self-check + live rulite-mcp receipt (when installed)
npm run mcp:serve # Inbound stdio MCP server exposing 6 osm.* tools
```
