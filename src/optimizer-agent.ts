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
import {
  ReadCacheTracker,
  buildDynamicTurnCursor,
  buildStablePromptPrefix,
} from "./deepseek-flash-client.ts";
import type { DeepSeekFlashClient } from "./deepseek-flash-client.ts";
import type { RulCodegraphClient } from "./rul-codegraph-client.ts";
import type { SandboxedWorkspaceTools } from "./workspace-tools.ts";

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

export interface OptimizerRunOptions {
  taskId: string;
  modulePrefix: string;
  goal: string;
  systemInstructions: string;
  maxTurns?: number;
  maxActionsPerTurn?: number;
  requireTurn1BlastRadius?: boolean;
  llm: Pick<DeepSeekFlashClient, "complete">;
  workspace: SandboxedWorkspaceTools;
  codegraph?: RulCodegraphClient | null;
}

export interface OptimizerRunResult {
  finished: boolean;
  summary: string;
  compatibilityNotes: string;
  turnsUsed: number;
  codegraphCalls: number;
  blastRadiusCalls: number;
  errors: string[];
  distilledLesson: OptimizerLesson | null;
}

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
  const requireTurn1Br = options.requireTurn1BlastRadius ?? Boolean(options.codegraph);
  const history: string[] = [];
  const errors: string[] = [];
  const readCache = new ReadCacheTracker();
  const stablePrefix = buildStablePromptPrefix({
    taskId: options.taskId,
    modulePrefix: options.modulePrefix,
    goal: options.goal,
  });
  let codegraphCalls = 0;
  let blastRadiusCalls = 0;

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
    for (const action of plan.actions) {
      const args = action.args ?? {};
      switch (action.tool) {
        case "graph_blast_radius": {
          if (!options.codegraph) {
            turnFeedback.push("graph_blast_radius: ERROR codegraph sidecar unavailable");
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
          if (r.ok) readCache.invalidate(target);
          turnFeedback.push(`edit_file: ${r.output}`);
          break;
        }
        case "create_file": {
          const target = String(args.path ?? "");
          const r = options.workspace.createFile(target, String(args.content ?? ""));
          if (r.ok) readCache.invalidate(target);
          turnFeedback.push(`create_file: ${r.output}`);
          break;
        }
        case "delete_file": {
          const target = String(args.path ?? "");
          const r = options.workspace.deleteFile(target);
          if (r.ok) readCache.invalidate(target);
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
          }
          turnFeedback.push(`move_file: ${r.output}`);
          break;
        }
        case "revert_file": {
          const target = String(args.path ?? "");
          const r = options.workspace.revertFile(target);
          if (r.ok) readCache.invalidate(target);
          turnFeedback.push(`revert_file: ${r.output}`);
          break;
        }
        case "git_diff_summary": {
          const r = options.workspace.gitDiffSummary();
          turnFeedback.push(`git_diff_summary: ${r.output}`);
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
            summary,
            compatibilityNotes,
            turnsUsed: turn,
            codegraphCalls,
            blastRadiusCalls,
            errors,
            distilledLesson: lesson,
          };
        }
        default: {
          turnFeedback.push(`${action.tool}: ERROR unknown tool`);
        }
      }
    }
    history.push(`[turn ${turn}] ${turnFeedback.join(" | ")}`);
  }

  return {
    finished: false,
    summary: `Turn budget exhausted (${maxTurns} turns)`,
    compatibilityNotes: "",
    turnsUsed: maxTurns,
    codegraphCalls,
    blastRadiusCalls,
    errors,
    distilledLesson: null,
  };
}
