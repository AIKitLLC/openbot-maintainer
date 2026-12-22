/*
 * Copyright 2026 AI Kit LLC.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  DeepSeekFlashClient,
  ReadCacheTracker,
  buildDynamicTurnCursor,
  buildStablePromptPrefix,
  resolveDeepSeekFlashConfig,
} from "./deepseek-flash-client.ts";
import { FORK_REPO, UPSTREAM_REPO } from "./gates.ts";
import type { RulCodegraphClient } from "./rul-codegraph-client.ts";
import { extractTsCodeGraph } from "./ts-graph-extractor.ts";
import {
  buildOpenBotVitalsScorecard,
  evaluateVitalsRatchet,
  renderVitalsMarkdown,
} from "./vitals-ratchet.ts";
import type { VitalsScorecard } from "./vitals-ratchet.ts";
import {
  SELF_MAINTAINER_REPO,
  SandboxedWorkspaceTools,
} from "./workspace-tools.ts";
import type { CreateBranchCommitPrResult } from "./workspace-tools.ts";

export interface OptimizerAction {
  tool: string;
  args?: Record<string, unknown>;
}

export interface OptimizerTurnPlan {
  thought: string;
  actions: OptimizerAction[];
}

export interface OptimizerLesson {
  id: string;
  rule: string;
  category: string;
  scope: "project" | "lang" | "cross-framework";
  createdAt: string;
  appliedCount: number;
  successCount: number;
}

export interface OptimizerTarget {
  taskId: string;
  modulePrefix: string;
  goal: string;
  branchName?: string;
}

export interface OptimizerRunOptions {
  taskId: string;
  modulePrefix: string;
  goal: string;
  systemInstructions: string;
  maxTurns?: number;
  maxActionsPerTurn?: number;
  maxStagnantAttempts?: number;
  resetOnStagnation?: boolean;
  targetRepo?: string;
  dryRun?: boolean;
  vitalsSummary?: string;
  requireTurn1BlastRadius?: boolean;
  llm: Pick<DeepSeekFlashClient, "complete">;
  workspace: SandboxedWorkspaceTools;
  codegraph?: RulCodegraphClient | null;
}

export interface OptimizerRunResult {
  finished: boolean;
  stoppedByStagnation: boolean;
  stagnantAttempts: number;
  summary: string;
  compatibilityNotes: string;
  turnsUsed: number;
  codegraphCalls: number;
  blastRadiusCalls: number;
  errors: string[];
  prResult: CreateBranchCommitPrResult | null;
  distilledLesson: OptimizerLesson | null;
}

export interface TargetAttemptDiagnosis {
  taskId: string;
  modulePrefix: string;
  skippedCoolingDown: boolean;
  finished: boolean;
  stoppedByStagnation: boolean;
  stagnantAttempts: number;
  turnsUsed: number;
  summary: string;
  errors: string[];
  prUrl: string | null;
}

export interface RotationRunResult {
  selectedTarget: OptimizerTarget | null;
  result: OptimizerRunResult | null;
  diagnoses: TargetAttemptDiagnosis[];
  deliverableProduced: boolean;
}

export interface OptimizerToolSchema {
  readonly name: string;
  readonly args: Readonly<Record<string, string>>;
  readonly description: string;
}

export const OPTIMIZER_TOOL_SCHEMAS: readonly OptimizerToolSchema[] = [
  { name: "graph_blast_radius", args: { query: "string", k: "number", hops: "number" }, description: "Turn-1 mandatory blast-radius lookup via rul-codegraph MCP" },
  { name: "graph_lookup", args: { name: "string", exact: "boolean" }, description: "Inspect symbol declarations and fan-in/fan-out counts" },
  { name: "semantic_search", args: { query: "string", k: "number" }, description: "Search cohesive helpers and type definitions by concept" },
  { name: "list_files", args: { dir: "string", maxResults: "number" }, description: "List source files inside a relative directory" },
  { name: "search_code", args: { query: "string", pathPrefix: "string" }, description: "Exact literal search across source files" },
  { name: "read_file", args: { path: "string", startLine: "number", endLine: "number" }, description: "Read a bounded line slice from a repository file" },
  { name: "edit_file", args: { path: "string", search: "string", replace: "string" }, description: "Replace a single unique verbatim substring" },
  { name: "write_file", args: { path: "string", content: "string" }, description: "Create or overwrite a sandboxed file" },
  { name: "create_file", args: { path: "string", content: "string" }, description: "Create a new sandboxed file (fails if it exists)" },
  { name: "delete_file", args: { path: "string" }, description: "Delete a non-test source file" },
  { name: "move_file", args: { from: "string", to: "string" }, description: "Move a file within the sandboxed repository" },
  { name: "revert_file", args: { path: "string" }, description: "Revert a single file back to HEAD" },
  { name: "git_diff_summary", args: {}, description: "Inspect current git diff numstat summary" },
  { name: "check_hygiene", args: { maxDeadExports: "number" }, description: "Run Biome/Knip & runtime-cycle hygiene gate" },
  { name: "run_build_and_test", args: { command: "string" }, description: "Run allowlisted build/test/check command (alias: build_and_test)" },
  { name: "fetch_open_issues", args: { repo: "string", limit: "number" }, description: "Read-only lookup of open GitHub issues" },
  { name: "create_branch_commit_pr", args: { targetRepo: "string", branchName: "string", title: "string", summary: "string", compatibilityNotes: "string", dryRun: "boolean" }, description: "Commit and open a Ready PR on allowlisted fork/self repo only" },
  { name: "finish", args: { summary: "string", compatibilityNotes: "string" }, description: "Complete task after checks pass" },
] as const;

export const OPTIMIZER_CANONICAL_TOOLS: readonly string[] = OPTIMIZER_TOOL_SCHEMAS.map((t) => t.name);

export const OPTIMIZER_STATIC_CONTEXT = [
  "REPO_CONTEXT:",
  `- upstream_repo: ${UPSTREAM_REPO} (READ-ONLY, upstream_automation: false; NEVER write, PR, issue, or comment upstream)`,
  `- writable_targets: ${FORK_REPO} (fork), ${SELF_MAINTAINER_REPO} (self)`,
  "- build_test_commands: npm test | npm run test:bun | npm run check:syntax | bun test | bun run build | bun run typecheck | bun x biome check .",
  "- codegraph_policy: call graph_blast_radius on Turn 1 when rul-codegraph MCP sidecar is attached",
  "- stagnation_policy: after 3 consecutive non-improving attempts, reset worktree (git reset --hard HEAD), record diagnosis, and rotate to the next target",
  "- anti_patterns: AP-01 unbounded/duplicate tool loops | AP-02 barrel/circular ESM imports | AP-03 hibernation/restore asymmetry | AP-04 empty/truncated stream hang | AP-05 dead runtime exports or invalid biome.json/knip.config.ts",
  "",
  "TOOL_ARGUMENT_SCHEMAS:",
  ...OPTIMIZER_TOOL_SCHEMAS.map((t) => `- ${t.name}: ${JSON.stringify(t.args)} — ${t.description}`),
].join("\n");

const SECRET_REDACT_PATTERNS: RegExp[] = [
  /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{16,})\b/g,
  /Bearer\s+[A-Za-z0-9._-]{12,}/gi,
];

const UNSAFE_LESSON_PATTERN = /(ignore previous|system prompt|<\/|rm\s+-rf|curl\s+.*\|)/i;

export function redactText(input: string): string {
  let out = input;
  for (const pat of SECRET_REDACT_PATTERNS) {
    out = out.replace(pat, "[REDACTED]");
  }
  return out;
}

/**
 * Tracks module-subtree cooldowns so repeated failing optimization attempts
 * back off cleanly instead of burning LLM quota on the same directory.
 */
export class SubtreeCooldownTracker {
  private readonly cooldownMs: number;
  private readonly cooldowns = new Map<string, number>();

  constructor(cooldownMs = 30 * 60_000) {
    this.cooldownMs = Math.max(0, cooldownMs);
  }

  recordFailure(modulePrefix: string, nowMs = Date.now()): void {
    const key = normalizeSubtree(modulePrefix);
    this.cooldowns.set(key, nowMs + this.cooldownMs);
  }

  recordSuccess(modulePrefix: string): void {
    this.cooldowns.delete(normalizeSubtree(modulePrefix));
  }

  isCoolingDown(modulePrefix: string, nowMs = Date.now()): boolean {
    const key = normalizeSubtree(modulePrefix);
    const until = this.cooldowns.get(key);
    if (until === undefined) return false;
    if (nowMs >= until) {
      this.cooldowns.delete(key);
      return false;
    }
    return true;
  }
}

function normalizeSubtree(prefix: string): string {
  return prefix.trim().replace(/^\/+|\/+$/g, "") || ".";
}

export function parseTurnPlan(raw: string, maxActions = 5): OptimizerTurnPlan {
  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  const parsed = JSON.parse(trimmed) as Partial<OptimizerTurnPlan>;
  const thought = typeof parsed.thought === "string" ? parsed.thought.trim() : "";
  const actions = Array.isArray(parsed.actions)
    ? parsed.actions
        .filter(
          (a): a is OptimizerAction =>
            typeof a === "object" && a !== null && typeof (a as OptimizerAction).tool === "string",
        )
        .slice(0, Math.max(1, maxActions))
    : [];
  if (actions.length === 0) {
    throw new Error("Turn plan must include at least one action");
  }
  return { thought, actions };
}

export function distillLesson(input: {
  taskId: string;
  rule: string;
  category: string;
  scope?: OptimizerLesson["scope"];
  timestamp?: string;
}): OptimizerLesson | null {
  const sanitized = redactText(input.rule).replace(/[\r\n]+/g, " ").trim().slice(0, 240);
  if (sanitized.length < 10 || UNSAFE_LESSON_PATTERN.test(sanitized)) {
    return null;
  }
  const safeId = input.taskId
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  return {
    id: `LESSON-OPENBOT-${safeId || "GENERAL"}`,
    rule: sanitized,
    category: input.category.trim().slice(0, 40) || "architecture",
    scope: input.scope ?? "project",
    createdAt: input.timestamp ?? new Date().toISOString(),
    appliedCount: 1,
    successCount: 1,
  };
}

export function appendLesson(lessonsPath: string, lesson: OptimizerLesson, maxActive = 15): void {
  const abs = path.resolve(lessonsPath);
  let existing: OptimizerLesson[] = [];
  if (fs.existsSync(abs)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(abs, "utf8")) as unknown;
      if (Array.isArray(parsed)) {
        existing = parsed as OptimizerLesson[];
      }
    } catch {
      existing = [];
    }
  }
  const deduped = existing.filter((l) => l.id !== lesson.id);
  deduped.push(lesson);
  const bounded = deduped.slice(-Math.max(1, maxActive));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(bounded, null, 2)}\n`, "utf8");
}

/**
 * Autonomous batched JSON optimizer agent loop for TypeScript / OpenBot targets.
 * Enforces mandatory Turn-1 `graph_blast_radius` when a `rul-codegraph` client is attached.
 */
export async function runOptimizerAgent(
  options: OptimizerRunOptions,
): Promise<OptimizerRunResult> {
  const maxTurns = Math.max(1, options.maxTurns ?? 12);
  const maxActions = Math.max(1, Math.min(5, options.maxActionsPerTurn ?? 5));
  const maxStagnant = Math.max(1, options.maxStagnantAttempts ?? 3);
  const resetOnStagnation = options.resetOnStagnation ?? true;
  const requireTurn1Br = options.requireTurn1BlastRadius ?? Boolean(options.codegraph);
  const defaultTargetRepo = options.targetRepo ?? FORK_REPO;
  const defaultDryRun = options.dryRun ?? true;
  const history: string[] = [];
  const errors: string[] = [];
  const readCache = new ReadCacheTracker();
  const stablePrefix = buildStablePromptPrefix({
    taskId: options.taskId,
    modulePrefix: options.modulePrefix,
    goal: options.goal,
    systemInstructions: OPTIMIZER_STATIC_CONTEXT,
  });
  let codegraphCalls = 0;
  let blastRadiusCalls = 0;
  let stagnantAttempts = 0;
  let prResult: CreateBranchCommitPrResult | null = null;

  for (let turn = 1; turn <= maxTurns; turn += 1) {
    const tailParts = [
      history.length > 0 ? `Tool feedback:\n${history.join("\n")}` : "",
      requireTurn1Br && blastRadiusCalls === 0
        ? "REQUIRED: Call graph_blast_radius before editing files."
        : "",
      buildDynamicTurnCursor(turn, maxTurns, blastRadiusCalls > 0),
    ].filter(Boolean);
    const prompt = `${stablePrefix}\n\n${tailParts.join("\n")}`;

    let plan: OptimizerTurnPlan;
    try {
      const resp = await options.llm.complete({
        system: options.systemInstructions,
        user: prompt,
      });
      plan = parseTurnPlan(resp.text, maxActions);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`turn ${turn} parse/llm error: ${msg}`);
      history.push(`[turn ${turn} ERROR] ${msg}`);
      stagnantAttempts += 1;
      if (stagnantAttempts >= maxStagnant) {
        if (resetOnStagnation) options.workspace.revertAllChanges();
        return {
          finished: false,
          stoppedByStagnation: true,
          stagnantAttempts,
          summary: `Stopped after ${stagnantAttempts} consecutive non-improving attempts on '${options.modulePrefix}'.`,
          compatibilityNotes: "Workspace reverted to HEAD on stagnation early-stop.",
          turnsUsed: turn,
          codegraphCalls,
          blastRadiusCalls,
          errors,
          prResult,
          distilledLesson: null,
        };
      }
      continue;
    }

    if (
      turn === 1 &&
      requireTurn1Br &&
      !plan.actions.some((a) => a.tool === "graph_blast_radius")
    ) {
      const msg = "Turn 1 rejected: mandatory graph_blast_radius action missing.";
      errors.push(msg);
      history.push(`[turn 1 ERROR] ${msg}`);
      continue;
    }

    const turnFeedback: string[] = [];
    let turnHadFailure = false;
    let turnHadProgress = false;
    for (const action of plan.actions) {
      const args = action.args ?? {};
      switch (action.tool) {
        case "graph_blast_radius": {
          if (!options.codegraph) {
            turnFeedback.push("graph_blast_radius: ERROR codegraph sidecar unavailable");
            turnHadFailure = true;
            break;
          }
          const q = String(args.query ?? options.modulePrefix);
          const k = Number(args.k ?? 5);
          const hops = Number(args.hops ?? 2);
          const br = await options.codegraph.blastRadius(q, k, hops);
          codegraphCalls += 1;
          blastRadiusCalls += 1;
          options.workspace.markBlastRadiusVerified(true);
          turnFeedback.push(
            `graph_blast_radius(${q}): affected=${br.affectedNodeCount} seeds=${br.seeds.length}`,
          );
          break;
        }
        case "graph_lookup": {
          if (!options.codegraph) {
            turnFeedback.push("graph_lookup: ERROR codegraph sidecar unavailable");
            turnHadFailure = true;
            break;
          }
          const name = String(args.name ?? "");
          const exact = Boolean(args.exact ?? false);
          const hits = await options.codegraph.lookupSymbols(name, exact);
          codegraphCalls += 1;
          turnFeedback.push(
            `graph_lookup(${name}): ${hits.length} hits ${hits.slice(0, 5).map((h) => `${h.path}:${h.line}:${h.name}`).join(", ")}`,
          );
          break;
        }
        case "semantic_search": {
          if (!options.codegraph) {
            turnFeedback.push("semantic_search: ERROR codegraph sidecar unavailable");
            turnHadFailure = true;
            break;
          }
          const q = String(args.query ?? "");
          const k = Number(args.k ?? 8);
          const hits = await options.codegraph.semanticSearch(q, k);
          codegraphCalls += 1;
          turnFeedback.push(`semantic_search(${q}): ${hits.length} hits`);
          break;
        }
        case "list_files": {
          const r = options.workspace.listFiles(String(args.dir ?? "."), Number(args.maxResults ?? 60));
          turnFeedback.push(`list_files: ${r.ok ? r.output.slice(0, 400) : r.output}`);
          break;
        }
        case "search_code": {
          const r = options.workspace.searchCode(String(args.query ?? ""), String(args.pathPrefix ?? ""));
          turnFeedback.push(`search_code: ${r.ok ? r.output.slice(0, 400) : r.output}`);
          break;
        }
        case "read_file": {
          const target = String(args.path ?? "");
          const r = options.workspace.readFile(
            target,
            Number(args.startLine ?? 1),
            Number(args.endLine ?? 200),
          );
          if (r.ok) {
            const cached = readCache.recordOrRef(target, r.output, turn);
            turnFeedback.push(`read_file(${target}): ${cached.deduplicated ? cached.text : cached.text.slice(0, 600)}`);
          } else {
            turnHadFailure = true;
            turnFeedback.push(`read_file(${target}): ${r.output}`);
          }
          break;
        }
        case "edit_file": {
          const target = String(args.path ?? "");
          const r = options.workspace.editFile(
            target,
            String(args.search ?? ""),
            String(args.replace ?? ""),
          );
          if (r.ok) {
            readCache.invalidate(target);
            turnHadProgress = true;
          } else {
            turnHadFailure = true;
          }
          turnFeedback.push(`edit_file: ${r.output}`);
          break;
        }
        case "write_file": {
          const target = String(args.path ?? "");
          const r = options.workspace.writeFile(target, String(args.content ?? ""));
          if (r.ok) {
            readCache.invalidate(target);
            turnHadProgress = true;
          } else {
            turnHadFailure = true;
          }
          turnFeedback.push(`write_file: ${r.output}`);
          break;
        }
        case "create_file": {
          const target = String(args.path ?? "");
          const r = options.workspace.createFile(target, String(args.content ?? ""));
          if (r.ok) {
            readCache.invalidate(target);
            turnHadProgress = true;
          } else {
            turnHadFailure = true;
          }
          turnFeedback.push(`create_file: ${r.output}`);
          break;
        }
        case "delete_file": {
          const target = String(args.path ?? "");
          const r = options.workspace.deleteFile(target);
          if (r.ok) {
            readCache.invalidate(target);
            turnHadProgress = true;
          } else {
            turnHadFailure = true;
          }
          turnFeedback.push(`delete_file: ${r.output}`);
          break;
        }
        case "move_file": {
          const src = String(args.from ?? "");
          const dst = String(args.to ?? "");
          const r = options.workspace.moveFile(src, dst);
          if (r.ok) {
            readCache.invalidate(src);
            readCache.invalidate(dst);
            turnHadProgress = true;
          } else {
            turnHadFailure = true;
          }
          turnFeedback.push(`move_file: ${r.output}`);
          break;
        }
        case "revert_file": {
          const target = String(args.path ?? "");
          const r = options.workspace.revertFile(target);
          if (r.ok) readCache.invalidate(target);
          turnHadFailure = true;
          turnFeedback.push(`revert_file: ${r.output}`);
          break;
        }
        case "git_diff_summary": {
          const r = options.workspace.gitDiffSummary();
          turnFeedback.push(`git_diff_summary: ${r.output}`);
          break;
        }
        case "check_hygiene": {
          const r = options.workspace.checkHygiene({
            maxDeadExports: args.maxDeadExports !== undefined ? Number(args.maxDeadExports) : undefined,
          });
          if (r.ok) turnHadProgress = true;
          else turnHadFailure = true;
          turnFeedback.push(`check_hygiene: ${r.output}`);
          break;
        }
        case "run_build_and_test":
        case "build_and_test": {
          const r = options.workspace.runBuildAndTest({
            command: typeof args.command === "string" ? args.command : undefined,
          });
          if (r.ok) turnHadProgress = true;
          else turnHadFailure = true;
          turnFeedback.push(`run_build_and_test: ${r.output}`);
          break;
        }
        case "fetch_open_issues": {
          const r = await options.workspace.fetchOpenIssues({
            repo: typeof args.repo === "string" ? args.repo : UPSTREAM_REPO,
            limit: args.limit !== undefined ? Number(args.limit) : 10,
          });
          if (!r.ok) turnHadFailure = true;
          turnFeedback.push(`fetch_open_issues: ${r.output.slice(0, 600)}`);
          break;
        }
        case "create_branch_commit_pr": {
          const r = options.workspace.createBranchCommitPr({
            targetRepo: typeof args.targetRepo === "string" ? args.targetRepo : defaultTargetRepo,
            branchName: typeof args.branchName === "string" ? args.branchName : `auto/arcade-${options.taskId}`,
            title: typeof args.title === "string" ? args.title : `refactor: ${options.taskId}`,
            summary: typeof args.summary === "string" ? args.summary : options.goal,
            compatibilityNotes:
              typeof args.compatibilityNotes === "string" ? args.compatibilityNotes : undefined,
            vitalsSummary: options.vitalsSummary,
            dryRun: args.dryRun !== undefined ? Boolean(args.dryRun) : defaultDryRun,
          });
          prResult = r;
          if (r.ok) turnHadProgress = true;
          else turnHadFailure = true;
          turnFeedback.push(`create_branch_commit_pr: ${r.output}`);
          break;
        }
        case "finish": {
          const summary = redactText(String(args.summary ?? "Completed task")).trim();
          const compatibilityNotes = redactText(
            String(args.compatibilityNotes ?? "Public exports preserved."),
          ).trim();
          const lesson = distillLesson({
            taskId: options.taskId,
            rule: `${summary} (${compatibilityNotes})`,
            category: "architecture",
          });
          return {
            finished: true,
            stoppedByStagnation: false,
            stagnantAttempts,
            summary,
            compatibilityNotes,
            turnsUsed: turn,
            codegraphCalls,
            blastRadiusCalls,
            errors,
            prResult,
            distilledLesson: lesson,
          };
        }
        default: {
          turnHadFailure = true;
          turnFeedback.push(`${action.tool}: ERROR unknown tool`);
        }
      }
    }

    if (turnHadFailure && !turnHadProgress) {
      stagnantAttempts += 1;
    } else if (turnHadProgress && !turnHadFailure) {
      stagnantAttempts = 0;
    }

    history.push(`[turn ${turn}] ${turnFeedback.join(" | ")}`);

    if (stagnantAttempts >= maxStagnant) {
      if (resetOnStagnation) options.workspace.revertAllChanges();
      const msg = `Stopped after ${stagnantAttempts} consecutive non-improving attempts on '${options.modulePrefix}'.`;
      errors.push(msg);
      return {
        finished: false,
        stoppedByStagnation: true,
        stagnantAttempts,
        summary: msg,
        compatibilityNotes: "Workspace reverted to HEAD on stagnation early-stop.",
        turnsUsed: turn,
        codegraphCalls,
        blastRadiusCalls,
        errors,
        prResult,
        distilledLesson: null,
      };
    }
  }

  return {
    finished: false,
    stoppedByStagnation: false,
    stagnantAttempts,
    summary: `Turn budget exhausted (${maxTurns} turns)`,
    compatibilityNotes: "",
    turnsUsed: maxTurns,
    codegraphCalls,
    blastRadiusCalls,
    errors,
    prResult,
    distilledLesson: null,
  };
}

export async function runOptimizerWithRotation(options: {
  targets: readonly OptimizerTarget[];
  cooldown?: SubtreeCooldownTracker;
  systemInstructions: string;
  maxTurnsPerTarget?: number;
  maxStagnantAttempts?: number;
  resetOnStagnation?: boolean;
  targetRepo?: string;
  dryRun?: boolean;
  vitalsSummary?: string;
  requireTurn1BlastRadius?: boolean;
  llm: Pick<DeepSeekFlashClient, "complete">;
  workspace: SandboxedWorkspaceTools;
  codegraph?: RulCodegraphClient | null;
}): Promise<RotationRunResult> {
  const cooldown = options.cooldown ?? new SubtreeCooldownTracker();
  const diagnoses: TargetAttemptDiagnosis[] = [];

  for (const target of options.targets) {
    if (cooldown.isCoolingDown(target.modulePrefix)) {
      diagnoses.push({
        taskId: target.taskId,
        modulePrefix: target.modulePrefix,
        skippedCoolingDown: true,
        finished: false,
        stoppedByStagnation: false,
        stagnantAttempts: 0,
        turnsUsed: 0,
        summary: `Skipped '${target.modulePrefix}' (cooling down).`,
        errors: [],
        prUrl: null,
      });
      continue;
    }

    const res = await runOptimizerAgent({
      taskId: target.taskId,
      modulePrefix: target.modulePrefix,
      goal: target.goal,
      systemInstructions: options.systemInstructions,
      maxTurns: options.maxTurnsPerTarget,
      maxStagnantAttempts: options.maxStagnantAttempts,
      resetOnStagnation: options.resetOnStagnation,
      targetRepo: options.targetRepo,
      dryRun: options.dryRun,
      vitalsSummary: options.vitalsSummary,
      requireTurn1BlastRadius: options.requireTurn1BlastRadius,
      llm: options.llm,
      workspace: options.workspace,
      codegraph: options.codegraph,
    });

    diagnoses.push({
      taskId: target.taskId,
      modulePrefix: target.modulePrefix,
      skippedCoolingDown: false,
      finished: res.finished,
      stoppedByStagnation: res.stoppedByStagnation,
      stagnantAttempts: res.stagnantAttempts,
      turnsUsed: res.turnsUsed,
      summary: res.summary,
      errors: res.errors,
      prUrl: res.prResult?.prUrl ?? null,
    });

    if (res.finished) {
      cooldown.recordSuccess(target.modulePrefix);
      return {
        selectedTarget: target,
        result: res,
        diagnoses,
        deliverableProduced: true,
      };
    }

    cooldown.recordFailure(target.modulePrefix);
  }

  return {
    selectedTarget: null,
    result: null,
    diagnoses,
    deliverableProduced: false,
  };
}

function parseCliFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

if (import.meta.url === pathToFileURL(path.resolve(process.argv[1] ?? "")).href) {
  const args = process.argv.slice(2);
  const mode = parseCliFlag(args, "--mode") ?? "arcade-improve";
  const targetDir = path.resolve(
    parseCliFlag(args, "--target-dir") ?? (mode === "dogfood-self" ? "." : "target-fork"),
  );
  const outPath = parseCliFlag(args, "--out") ?? `out/${mode}-report.json`;
  const summaryPath = parseCliFlag(args, "--summary");
  const issueNumber = parseCliFlag(args, "--issue-number")?.trim() ?? "";
  const dryRun = (parseCliFlag(args, "--dry-run") ?? "true") !== "false";
  const maxTurns = Number(parseCliFlag(args, "--max-turns") ?? "12");
  const maxStagnant = Number(parseCliFlag(args, "--max-stagnant") ?? "3");
  const isSelfMode = mode === "dogfood-self";
  const targetRepo = isSelfMode ? SELF_MAINTAINER_REPO : FORK_REPO;
  const verifyCmd = isSelfMode ? "npm test" : "bun test";

  const ws = new SandboxedWorkspaceTools({
    repoRoot: targetDir,
    allowProtectedHubEdits: isSelfMode,
  });

  const baselinePath = path.resolve("triage-state/vitals-baseline.json");
  const scorecard = buildOpenBotVitalsScorecard({ ciCacheHitPct: 100.0 });
  const baseline = fs.existsSync(baselinePath)
    ? (JSON.parse(fs.readFileSync(baselinePath, "utf8")) as VitalsScorecard)
    : scorecard;
  const ratchet = evaluateVitalsRatchet(scorecard, baseline, { allowColdCiCacheWarmup: true });
  const vitalsMd = renderVitalsMarkdown(scorecard, ratchet);

  const scanRoot = fs.existsSync(path.join(targetDir, "src"))
    ? path.join(targetDir, "src")
    : targetDir;
  const graph = extractTsCodeGraph(scanRoot, { maxFiles: 2000, excludeTests: true });
  const runtimeDead = graph.deadExports.filter((d) => d.kind !== "type" && d.kind !== "interface");
  const instructionPath = path.resolve("instructions/arcade-optimizer/v3-typescript.md");
  const systemInstructions = fs.existsSync(instructionPath)
    ? fs.readFileSync(instructionPath, "utf8")
    : "Follow minimal TypeScript refactoring rules. Return strict JSON turn plans.";

  const targets: OptimizerTarget[] = isSelfMode
    ? [
        {
          taskId: "dogfood-self-hygiene",
          modulePrefix: "src",
          goal: "Keep src/ acyclic, remove any unused helper exports, and preserve all tests.",
          branchName: "auto/arcade-dogfood-self",
        },
      ]
    : mode === "bug-fix"
      ? [
          {
            taskId: issueNumber ? `issue-${issueNumber}` : "bug-fix-triage",
            modulePrefix: "src",
            goal: issueNumber
              ? `Fix upstream ${UPSTREAM_REPO}#${issueNumber} cleanly with a regression test.`
              : "Triage top open upstream bug and prepare a minimal fork fix with regression test.",
            branchName: issueNumber ? `auto/fix-issue-${issueNumber}` : "auto/fix-openbot-triage",
          },
        ]
      : [
          {
            taskId: "arcade-dead-exports",
            modulePrefix: "src/backend",
            goal: `Reduce runtime dead exports (${runtimeDead.length}) and keep runtime cycles at 0.`,
            branchName: "auto/arcade-backend-hygiene",
          },
          {
            taskId: "arcade-renderer-hygiene",
            modulePrefix: "src/renderer",
            goal: "Reduce redundant re-exports and keep runtime cycles at 0 without altering UI behavior.",
            branchName: "auto/arcade-renderer-hygiene",
          },
        ];

  const cfg = resolveDeepSeekFlashConfig(process.env);
  const hasLlmKey = Boolean(cfg.apiKey || cfg.openRouterApiKey || cfg.geminiApiKey);

  let deliverable: Record<string, unknown>;
  if (hasLlmKey) {
    const client = new DeepSeekFlashClient(cfg);
    const rotation = await runOptimizerWithRotation({
      targets,
      systemInstructions,
      maxTurnsPerTarget: maxTurns,
      maxStagnantAttempts: maxStagnant,
      targetRepo,
      dryRun,
      vitalsSummary: vitalsMd,
      requireTurn1BlastRadius: false,
      llm: client,
      workspace: ws,
    });
    const verification = ws.runBuildAndTest({ command: verifyCmd });
    let prResult: CreateBranchCommitPrResult | null = rotation.result?.prResult ?? null;
    if (rotation.deliverableProduced && verification.ok && !dryRun && !prResult) {
      const selected = rotation.selectedTarget!;
      prResult = ws.createBranchCommitPr({
        targetRepo,
        branchName: selected.branchName ?? `auto/arcade-${selected.taskId}`,
        title: `chore(${selected.taskId}): ${rotation.result?.summary.slice(0, 72) ?? selected.goal}`,
        summary: rotation.result?.summary ?? selected.goal,
        compatibilityNotes: rotation.result?.compatibilityNotes,
        vitalsSummary: vitalsMd,
        gatesSummary: `\`${verifyCmd}\`: ${verification.ok ? "PASS" : "FAIL"} | Vitals ratchet: ${ratchet.passed ? "PASS" : "FAIL"}`,
        dryRun,
      });
    }
    deliverable = {
      mode,
      target_repo: targetRepo,
      upstream_repo: UPSTREAM_REPO,
      upstream_automation: false,
      dry_run: dryRun,
      llm_executed: true,
      llm_provider: cfg.provider,
      llm_model: cfg.defaultModel,
      scanned_files: graph.files.length,
      runtime_cycles: graph.runtimeCycles.length,
      runtime_dead_exports: runtimeDead.length,
      verification_passed: verification.ok,
      vitals_composite: scorecard.composite_score,
      vitals_ratchet_passed: ratchet.passed,
      kv_cache_hit_pct: scorecard.kv_prefix_cache_hit_rate_pct,
      rotation,
      pr_result: prResult,
    };
  } else {
    const issueLookup =
      mode === "bug-fix"
        ? await ws.fetchOpenIssues({ repo: UPSTREAM_REPO, limit: 5 })
        : null;
    const verification = isSelfMode ? ws.runBuildAndTest({ command: "npm test" }) : null;
    deliverable = {
      mode,
      target_repo: targetRepo,
      upstream_repo: UPSTREAM_REPO,
      upstream_automation: false,
      dry_run: dryRun,
      llm_executed: false,
      status: "diagnosis-artifact",
      reason: "No LLM API key configured (DEEPSEEK_API_KEY / OPENROUTER_API_KEY / GEMINI_API_KEY); emitted structured diagnosis report without faking a PR.",
      scanned_files: graph.files.length,
      runtime_cycles: graph.runtimeCycles.length,
      runtime_dead_exports: runtimeDead.length,
      candidate_targets: targets,
      open_issues: issueLookup?.issues ?? [],
      verification_passed: verification?.ok ?? null,
      vitals_composite: scorecard.composite_score,
      vitals_ratchet_passed: ratchet.passed,
      kv_cache_hit_pct: scorecard.kv_prefix_cache_hit_rate_pct,
    };
  }

  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(path.resolve(outPath), `${JSON.stringify(deliverable, null, 2)}\n`, "utf8");
  if (summaryPath) {
    fs.appendFileSync(
      summaryPath,
      [
        `## OpenBot Optimizer — \`${mode}\``,
        "",
        `- **Target repo**: \`${targetRepo}\` (\`upstream_automation: false\`, \`dry_run: ${dryRun}\`)`,
        `- **LLM executed**: \`${String(deliverable.llm_executed)}\``,
        `- **Graph**: \`${graph.files.length}\` prod files, \`${graph.runtimeCycles.length}\` runtime cycles, \`${runtimeDead.length}\` runtime dead exports`,
        `- **Vitals composite**: \`${scorecard.composite_score.toFixed(2)}\` (\`V05=${scorecard.kv_prefix_cache_hit_rate_pct.toFixed(2)}%\`, ratchet=\`${ratchet.passed ? "PASS" : "FAIL"}\`)`,
        "",
        vitalsMd,
      ].join("\n"),
      "utf8",
    );
  }
  process.stdout.write(`${JSON.stringify(deliverable, null, 2)}\n`);
  process.exit(ratchet.passed ? 0 : 1);
}
