<!--
  AI-assisted draft disclosure: if an agent prepared or assisted this PR, state it explicitly.
  Every claim must map to verifiable evidence (test name, artifact field, schema record, or commit SHA).
  No LLM judge. See AGENTS.md and maintainer.yaml.
-->

## 1. Seven Mandatory Axes

| Axis | Summary & Verifiable Evidence (test name, artifact field, SHA, or link) |
| --- | --- |
| **WHY** | |
| **SKY** | |
| **Goals** | |
| **Rules** | |
| **Gates** | |
| **Arch** | |
| **Sec** | |

## 2. Vital Gates, Extended Gates & OpenBot Custom Gates (Before → After → Delta)

All **12 Vital Gates**, **2 Extended Gates**, and **2 Custom OpenBot Gates** must pass for fork-only `auto/arcade-*` or `auto/fix-*` auto-merge eligibility on `arcade-agent/openbot`.

| Gate | Canonical ID | Before | After | Delta | Passed? | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| 1. Build & Test (Node 22 + Bun) | `GATE-BUILD-TEST` | | | | [ ] | |
| 2. Lint & Format (Biome / oxlint) | `GATE-LINT-FORMAT` | | | | [ ] | |
| 3. Arcade 2-Level (`L1` / `L2`) | `GATE-ARCADE-L1-L2` | | | | [ ] | |
| 4. ArcadeAttest | `GATE-ARCADE-ATTEST` | | | | [ ] | `decision-record.json` |
| 5. Redteam Doctrine (`0/0/0/0`) | `GATE-REDTEAM-DOCTRINE` | | | | [ ] | |
| 6a. Persistence / Restore Symmetry | `GATE-DEFECT-PERSISTENCE-SYMMETRY` | | | | [ ] | |
| 6b. Multi-Pass / N+1 Guard | `GATE-DEFECT-MULTIPASS-GUARD` | | | | [ ] | |
| 6c. Exception Contract | `GATE-DEFECT-EXCEPTION-CONTRACT` | | | | [ ] | |
| 6d. Observability & Trajectory | `GATE-DEFECT-OBSERVABILITY-TRAJECTORY` | | | | [ ] | |
| 7. `rul-codegraph` MCP (`lang="ts"`) | `GATE-RUL-CODEGRAPH` | | | | [ ] | `triage-state/benchmarks/codegraph-receipt.json` |
| 8. Dogfood Self-Host | `GATE-DOGFOOD-SELFHOST` | | | | [ ] | `maintainer.yaml` |
| 9. Self-Rebuild & Re-Run (`gen N -> N+1`) | `GATE-SELF-REBUILD-RERUN` | | | | [ ] | `triage-state/runtime-manifest.json` |
| Ext. Public API Compat | `GATE-PUBLIC-API-COMPAT` | | | | [ ] | |
| Ext. Supply-Chain Hygiene | `GATE-SUPPLYCHAIN-HYGIENE` | | | | [ ] | |
| Custom Biome/Knip Hygiene | `GATE-CUSTOM-OPENBOT-BIOME-KNIP` | | | | [ ] | |
| Custom Multipass Tool Loop | `GATE-CUSTOM-OPENBOT-MULTIPASS-TOOL-LOOP` | | | | [ ] | |

## 3. 20-Vital Scorecard (Before -> After -> Delta)

Attach `triage-state/vitals.json` vs `triage-state/vitals-baseline.json` (run `node --experimental-strip-types src/vitals-ratchet.ts`).

| Metric | Floor | Before | After | Delta | Passed? |
| --- | --- | ---: | ---: | ---: | --- |
| Composite (`V01`–`V20`, sum weight = `1.00`) | `>= baseline` | | | | [ ] |
| `V05` LLM Prompt Cache Hit Rate (DeepSeek KV-prefix) | `>= 95.0%` | | | | [ ] |
| `V12` CI Cache Hit Rate | `>= 95.0%` | | | | [ ] |
| Critical Non-Regressing Vitals (`L4` Security/Safety) | `>= baseline` | | | | [ ] |

## 4. Merge & Upstream Governance Checklist

- [ ] Target is fork `arcade-agent/openbot` or self `AIKitLLC/openbot-maintainer` (never upstream `openbot-hub/openbot`).
- [ ] Zero automated writes, PRs, issues, or comments sent to `openbot-hub/openbot` (owner `tuannx` approval required).
- [ ] `maintainer-loop.yml` remains manual `workflow_dispatch` only (zero `cron` / `schedule`).
- [ ] Ready PR (never Draft); zero secrets, deleted tests, or fabricated metrics (`unmappedClaims == 0`).
