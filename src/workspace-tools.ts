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

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FORK_REPO, UPSTREAM_REPO } from "./gates.ts";
import { scrubEnvironment } from "./rul-codegraph-client.ts";
import { collectSourceFiles, extractTsCodeGraph } from "./ts-graph-extractor.ts";

export const SELF_MAINTAINER_REPO = "AIKitLLC/openbot-maintainer";
export const ALLOWED_PR_TARGET_REPOS: ReadonlySet<string> = new Set([
  FORK_REPO,
  SELF_MAINTAINER_REPO,
]);

export const OPENBOT_PROTECTED_HUB_PREFIXES = [
  "src/backend/agent/",
  "src/backend/workflows/",
  "src/main/",
  "src/preload/",
  "src/renderer/",
] as const;

const FORBIDDEN_WRITE_SEGMENTS = new Set([".git", "node_modules", ".github"]);
const FORBIDDEN_WRITE_FILES = new Set([
  "bun.lock",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
]);
const DEFAULT_READ_LINES = 200;
const MAX_SEARCH_RESULTS = 60;
const DEFAULT_BUILD_TIMEOUT_MS = 120_000;
const MAX_BUILD_TIMEOUT_MS = 300_000;
const MAX_COMMAND_OUTPUT_CHARS = 2_400;

const ALLOWED_BUILD_COMMANDS: ReadonlyMap<string, readonly [string, ...string[]]> = new Map([
  ["npm test", ["npm", "test"]],
  ["npm run test:bun", ["npm", "run", "test:bun"]],
  ["npm run check:syntax", ["npm", "run", "check:syntax"]],
  ["bun test", ["bun", "test"]],
  ["bun run build", ["bun", "run", "build"]],
  ["bun run typecheck", ["bun", "run", "typecheck"]],
  ["bun x biome check .", ["bun", "x", "biome", "check", "."]],
]);

const SAFE_PR_BRANCH_PATTERN = /^(?:auto\/(?:arcade|fix)[-/]|(?:fix|feat)\/)[A-Za-z0-9._-]+$/;

const SECRET_PATTERNS: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
];

const NET_NEW_FORBIDDEN_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "@ts-ignore", regex: /@ts-ignore\b/ },
  { label: "@ts-nocheck", regex: /@ts-nocheck\b/ },
  { label: "TODO/FIXME", regex: /\b(?:TODO|FIXME)\b/ },
  { label: ".skip(", regex: /\b(?:test|it|describe)\.skip\s*\(/ },
  { label: "process.exit(", regex: /\bprocess\.exit\s*\(/ },
];

export interface WorkspaceToolResult {
  ok: boolean;
  output: string;
  protectedHubTouched?: boolean;
  code?: string;
}

export interface CommandExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type ShellCommandRunner = (
  cmd: string,
  args: readonly string[],
  options: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv },
) => CommandExecutionResult;

export interface OpenIssueItem {
  number: number;
  title: string;
  state: string;
  htmlUrl: string;
  labels: string[];
}

export interface FetchOpenIssuesOptions {
  repo?: string;
  limit?: number;
  fetcher?: typeof fetch;
  token?: string;
}

export interface BuildAndTestOptions {
  command?: string;
  timeoutMs?: number;
  commandRunner?: ShellCommandRunner;
}

export interface CreateBranchCommitPrOptions {
  targetRepo: string;
  branchName: string;
  baseBranch?: string;
  title: string;
  commitMessage?: string;
  summary: string;
  why?: string;
  sky?: string;
  compatibilityNotes?: string;
  vitalsSummary?: string;
  gatesSummary?: string;
  dryRun?: boolean;
  commandRunner?: ShellCommandRunner;
}

export interface CreateBranchCommitPrResult {
  ok: boolean;
  code?: string;
  dryRun: boolean;
  targetRepo: string;
  branchName: string;
  prUrl: string | null;
  prBody: string;
  output: string;
}

export interface WorkspaceToolsOptions {
  repoRoot: string;
  allowedPrefix?: string;
  protectedHubPrefixes?: readonly string[];
  allowProtectedHubEdits?: boolean;
  blastRadiusVerified?: boolean;
}

export interface DiffSummary {
  changedFiles: string[];
  addedLines: number;
  deletedLines: number;
  totalChangedLines: number;
  protectedHubFiles: string[];
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

function truncateTail(text: string, maxChars = MAX_COMMAND_OUTPUT_CHARS): string {
  const cleaned = text.trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `...[truncated ${cleaned.length - maxChars} chars]\n${cleaned.slice(-maxChars)}`;
}

function defaultShellRunner(
  cmd: string,
  args: readonly string[],
  options: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv },
): CommandExecutionResult {
  const res = spawnSync(cmd, [...args], {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    timeout: options.timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    exitCode: res.status ?? (res.error ? 1 : 0),
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? (res.error ? res.error.message : ""),
  };
}

export function buildDeliverablePrBody(input: {
  targetRepo: string;
  branchName: string;
  summary: string;
  why?: string;
  sky?: string;
  compatibilityNotes?: string;
  vitalsSummary?: string;
  gatesSummary?: string;
}): string {
  const lines = [
    "<!-- AI-assisted Ready PR generated by openbot-maintainer. Zero LLM judge. -->",
    "",
    "## Summary",
    "",
    input.summary.trim() || "Automated improvement produced by openbot-maintainer.",
    "",
    "## 1. Seven Mandatory Axes",
    "",
    "| Axis | Summary & Verifiable Evidence |",
    "| --- | --- |",
    `| **WHY** | ${(input.why ?? input.summary).trim()} |`,
    `| **SKY** | ${(input.sky ?? "Minimal surgical change via SandboxedWorkspaceTools + rul-codegraph MCP").trim()} |`,
    `| **Goals** | Target \`${input.targetRepo}\` branch \`${input.branchName}\` (fork/self allowlist enforced). |`,
    `| **Rules** | Upstream \`${UPSTREAM_REPO}\` strictly read-only (\`upstream_automation: false\`); zero secrets or deleted tests. |`,
    `| **Gates** | ${(input.gatesSummary ?? "Verified via build/test + Biome/Knip + Multipass + Vitals Ratchet gates.").trim()} |`,
    `| **Arch** | ${(input.compatibilityNotes ?? "Public exports preserved; zero new runtime cycles.").trim()} |`,
    "| **Sec** | Diff scanned against secret & forbidden patterns before commit; scrubbed command env. |",
    "",
    "## 2. 20-Vital Scorecard (Before -> After -> Delta)",
    "",
    (input.vitalsSummary ?? "- Run `node --experimental-strip-types src/vitals-ratchet.ts` for live V01-V20 scorecard (`V05 >= 95.0%`, `V12 >= 95.0%`).").trim(),
    "",
    "## 3. Governance Checklist",
    "",
    `- [x] Target repo \`${input.targetRepo}\` is in allowlist (\`${FORK_REPO}\`, \`${SELF_MAINTAINER_REPO}\`) — never \`${UPSTREAM_REPO}\`.`,
    "- [x] Ready PR (never Draft); zero automated upstream writes.",
    "- [x] Zero secrets, zero `any`, zero deleted tests.",
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Sandboxed coding workspace tool executor for TypeScript / OpenBot repositories.
 * Exposes the 9 core editing tools plus bounded build/test, read-only issue lookup,
 * and allowlisted fork/self-repo branch+commit+PR delivery (`openbot-maintainer` Wave 8):
 * `list_files`, `search_code`, `read_file`, `edit_file`, `create_file`,
 * `delete_file`, `move_file`, `revert_file`, `git_diff_summary`,
 * `build_and_test`, `fetch_open_issues`, `create_branch_commit_pr`.
 */
export class SandboxedWorkspaceTools {
  public readonly repoRoot: string;
  private readonly allowedPrefix: string;
  private readonly protectedHubs: readonly string[];
  private readonly allowProtectedHubEdits: boolean;
  private blastRadiusVerified: boolean;

  constructor(options: WorkspaceToolsOptions) {
    this.repoRoot = path.resolve(options.repoRoot);
    const trimmed = (options.allowedPrefix ?? "").replace(/^\/+|\/+$/g, "");
    this.allowedPrefix = trimmed.length > 0 ? `${trimmed}/` : "";
    this.protectedHubs = options.protectedHubPrefixes ?? OPENBOT_PROTECTED_HUB_PREFIXES;
    this.allowProtectedHubEdits = options.allowProtectedHubEdits ?? false;
    this.blastRadiusVerified = options.blastRadiusVerified ?? false;
  }

  markBlastRadiusVerified(verified = true): void {
    this.blastRadiusVerified = verified;
  }

  private resolveSafePath(relPath: string, forWrite: boolean): { abs: string; rel: string } | null {
    const cleaned = relPath.trim();
    if (!cleaned || cleaned.includes("\0") || path.isAbsolute(cleaned)) {
      return null;
    }
    const candidate = path.resolve(this.repoRoot, cleaned);
    const rel = toPosix(path.relative(this.repoRoot, candidate));
    if (!rel || rel === "." || rel.startsWith("../") || rel === ".." || path.isAbsolute(rel)) {
      return null;
    }
    // Check existing symlink targets cannot escape repoRoot
    let checkPath = candidate;
    while (!fs.existsSync(checkPath)) {
      const parent = path.dirname(checkPath);
      if (parent === checkPath) break;
      checkPath = parent;
    }
    if (fs.existsSync(checkPath)) {
      const realRoot = fs.realpathSync(this.repoRoot);
      const realCheck = fs.realpathSync(checkPath);
      const realRel = toPosix(path.relative(realRoot, realCheck));
      if (realRel.startsWith("../") || realRel === ".." || path.isAbsolute(realRel)) {
        return null;
      }
    }
    if (forWrite) {
      const parts = rel.split("/");
      if (parts.some((seg) => FORBIDDEN_WRITE_SEGMENTS.has(seg))) return null;
      if (FORBIDDEN_WRITE_FILES.has(path.basename(rel))) return null;
      if (this.allowedPrefix && !rel.startsWith(this.allowedPrefix)) return null;
    }
    return { abs: candidate, rel };
  }

  private isProtectedHub(rel: string): boolean {
    return this.protectedHubs.some((prefix) => rel.startsWith(prefix));
  }

  private checkWritePolicy(rel: string, nextContent: string, prevContent: string): WorkspaceToolResult | null {
    if (this.isProtectedHub(rel) && !this.allowProtectedHubEdits && !this.blastRadiusVerified) {
      return {
        ok: false,
        code: "PROTECTED_HUB_GUARD",
        protectedHubTouched: true,
        output: `ERROR: '${rel}' is inside a protected hub. Run graph_blast_radius first or pass allowProtectedHubEdits.`,
      };
    }
    for (const pat of SECRET_PATTERNS) {
      if (pat.test(nextContent) && !pat.test(prevContent)) {
        return {
          ok: false,
          code: "SECRET_DETECTED",
          output: `ERROR: Refusing write to '${rel}' — potential secret pattern detected.`,
        };
      }
    }
    for (const { label, regex } of NET_NEW_FORBIDDEN_PATTERNS) {
      const prevMatches = (prevContent.match(new RegExp(regex.source, "g")) ?? []).length;
      const nextMatches = (nextContent.match(new RegExp(regex.source, "g")) ?? []).length;
      if (nextMatches > prevMatches) {
        return {
          ok: false,
          code: "FORBIDDEN_PATTERN",
          output: `ERROR: Refusing write to '${rel}' — net-new '${label}' introduced.`,
        };
      }
    }
    return null;
  }

  listFiles(relDir = ".", maxResults = 60): WorkspaceToolResult {
    const trimmed = relDir.trim() || ".";
    const absDir =
      trimmed === "."
        ? this.repoRoot
        : this.resolveSafePath(trimmed, false)?.abs ?? null;
    if (!absDir || !fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
      return { ok: false, output: `ERROR: Invalid or non-directory path '${relDir}'` };
    }
    const limit = Math.max(1, Math.min(200, maxResults));
    const files = collectSourceFiles(absDir, limit * 2, { excludeTests: false });
    const rels = files
      .map((f) => toPosix(path.relative(this.repoRoot, f)))
      .filter((r) => !r.startsWith("../"))
      .sort()
      .slice(0, limit);
    return { ok: true, output: rels.length === 0 ? "(empty)" : rels.join("\n") };
  }

  searchCode(query: string, pathPrefix = "", maxResults = MAX_SEARCH_RESULTS): WorkspaceToolResult {
    const q = query.trim();
    if (!q) return { ok: false, output: "ERROR: query must be non-empty" };
    const startDir =
      pathPrefix.trim().length > 0
        ? this.resolveSafePath(pathPrefix, false)?.abs ?? null
        : this.repoRoot;
    if (!startDir || !fs.existsSync(startDir)) {
      return { ok: false, output: `ERROR: Invalid pathPrefix '${pathPrefix}'` };
    }
    const files = collectSourceFiles(startDir, 1500, { excludeTests: false });
    const matches: string[] = [];
    const limit = Math.max(1, Math.min(120, maxResults));
    for (const file of files) {
      if (matches.length >= limit) break;
      const rel = toPosix(path.relative(this.repoRoot, file));
      const lines = fs.readFileSync(file, "utf8").split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].includes(q)) {
          matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 160)}`);
          if (matches.length >= limit) break;
        }
      }
    }
    return { ok: true, output: matches.length === 0 ? "(no matches)" : matches.join("\n") };
  }

  readFile(relPath: string, startLine = 1, endLine = DEFAULT_READ_LINES): WorkspaceToolResult {
    const resolved = this.resolveSafePath(relPath, false);
    if (!resolved || !fs.existsSync(resolved.abs) || !fs.statSync(resolved.abs).isFile()) {
      return { ok: false, output: `ERROR: File not found or out of bounds '${relPath}'` };
    }
    const lines = fs.readFileSync(resolved.abs, "utf8").split("\n");
    const safeStart = Math.max(1, startLine);
    const safeEnd = Math.min(lines.length, Math.max(safeStart, endLine));
    const slice = lines
      .slice(safeStart - 1, safeEnd)
      .map((line, idx) => `${safeStart + idx}: ${line}`)
      .join("\n");
    return { ok: true, output: slice };
  }

  editFile(relPath: string, search: string, replace: string): WorkspaceToolResult {
    const resolved = this.resolveSafePath(relPath, true);
    if (!resolved || !fs.existsSync(resolved.abs) || !fs.statSync(resolved.abs).isFile()) {
      return { ok: false, output: `ERROR: Cannot edit '${relPath}'` };
    }
    if (!search) {
      return { ok: false, output: "ERROR: search substring must be non-empty" };
    }
    const prev = fs.readFileSync(resolved.abs, "utf8");
    const firstIdx = prev.indexOf(search);
    if (firstIdx < 0) {
      return { ok: false, output: `ERROR: search text not found in '${resolved.rel}'` };
    }
    if (prev.indexOf(search, firstIdx + 1) >= 0) {
      return { ok: false, output: `ERROR: search text matched multiple locations in '${resolved.rel}'` };
    }
    const next = prev.slice(0, firstIdx) + replace + prev.slice(firstIdx + search.length);
    const violation = this.checkWritePolicy(resolved.rel, next, prev);
    if (violation) return violation;
    fs.writeFileSync(resolved.abs, next, "utf8");
    return {
      ok: true,
      protectedHubTouched: this.isProtectedHub(resolved.rel),
      output: `Edited '${resolved.rel}'`,
    };
  }

  createFile(relPath: string, content: string): WorkspaceToolResult {
    const resolved = this.resolveSafePath(relPath, true);
    if (!resolved) {
      return { ok: false, output: `ERROR: Invalid or forbidden path '${relPath}'` };
    }
    if (fs.existsSync(resolved.abs)) {
      return { ok: false, output: `ERROR: File already exists '${resolved.rel}'` };
    }
    const violation = this.checkWritePolicy(resolved.rel, content, "");
    if (violation) return violation;
    fs.mkdirSync(path.dirname(resolved.abs), { recursive: true });
    fs.writeFileSync(resolved.abs, content, "utf8");
    return {
      ok: true,
      protectedHubTouched: this.isProtectedHub(resolved.rel),
      output: `Created '${resolved.rel}'`,
    };
  }

  writeFile(relPath: string, content: string): WorkspaceToolResult {
    const resolved = this.resolveSafePath(relPath, true);
    if (!resolved) {
      return { ok: false, output: `ERROR: Invalid or forbidden path '${relPath}'` };
    }
    const existed = fs.existsSync(resolved.abs);
    if (existed && !fs.statSync(resolved.abs).isFile()) {
      return { ok: false, output: `ERROR: Path is not a regular file '${resolved.rel}'` };
    }
    const prev = existed ? fs.readFileSync(resolved.abs, "utf8") : "";
    const violation = this.checkWritePolicy(resolved.rel, content, prev);
    if (violation) return violation;
    fs.mkdirSync(path.dirname(resolved.abs), { recursive: true });
    fs.writeFileSync(resolved.abs, content, "utf8");
    return {
      ok: true,
      protectedHubTouched: this.isProtectedHub(resolved.rel),
      output: `${existed ? "Overwrote" : "Created"} '${resolved.rel}'`,
    };
  }

  deleteFile(relPath: string): WorkspaceToolResult {
    const resolved = this.resolveSafePath(relPath, true);
    if (!resolved || !fs.existsSync(resolved.abs) || !fs.statSync(resolved.abs).isFile()) {
      return { ok: false, output: `ERROR: Cannot delete '${relPath}'` };
    }
    if (/(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(resolved.rel)) {
      return { ok: false, output: `ERROR: Refusing to delete test file '${resolved.rel}'` };
    }
    if (this.isProtectedHub(resolved.rel) && !this.allowProtectedHubEdits && !this.blastRadiusVerified) {
      return {
        ok: false,
        code: "PROTECTED_HUB_GUARD",
        protectedHubTouched: true,
        output: `ERROR: '${resolved.rel}' is inside a protected hub. Run graph_blast_radius first.`,
      };
    }
    fs.unlinkSync(resolved.abs);
    return { ok: true, output: `Deleted '${resolved.rel}'` };
  }

  moveFile(fromPath: string, toPath: string): WorkspaceToolResult {
    const src = this.resolveSafePath(fromPath, true);
    const dst = this.resolveSafePath(toPath, true);
    if (!src || !dst || !fs.existsSync(src.abs) || !fs.statSync(src.abs).isFile()) {
      return { ok: false, output: `ERROR: Cannot move '${fromPath}' -> '${toPath}'` };
    }
    if (fs.existsSync(dst.abs)) {
      return { ok: false, output: `ERROR: Destination already exists '${dst.rel}'` };
    }
    const content = fs.readFileSync(src.abs, "utf8");
    const violation = this.checkWritePolicy(dst.rel, content, content);
    if (violation) return violation;
    if (this.isProtectedHub(src.rel) && !this.allowProtectedHubEdits && !this.blastRadiusVerified) {
      return {
        ok: false,
        code: "PROTECTED_HUB_GUARD",
        protectedHubTouched: true,
        output: `ERROR: '${src.rel}' is inside a protected hub. Run graph_blast_radius first.`,
      };
    }
    fs.mkdirSync(path.dirname(dst.abs), { recursive: true });
    fs.renameSync(src.abs, dst.abs);
    return { ok: true, output: `Moved '${src.rel}' -> '${dst.rel}'` };
  }

  revertFile(relPath: string): WorkspaceToolResult {
    const resolved = this.resolveSafePath(relPath, true);
    if (!resolved) {
      return { ok: false, output: `ERROR: Invalid path '${relPath}'` };
    }
    const res = spawnSync("git", ["-C", this.repoRoot, "checkout", "HEAD", "--", resolved.rel], {
      env: scrubEnvironment(),
      encoding: "utf8",
      timeout: 10_000,
    });
    if (res.status !== 0) {
      return { ok: false, output: `ERROR: git checkout failed for '${resolved.rel}': ${(res.stderr || "").trim()}` };
    }
    return { ok: true, output: `Reverted '${resolved.rel}'` };
  }

  gitDiffSummary(): WorkspaceToolResult {
    const res = spawnSync("git", ["-C", this.repoRoot, "diff", "--numstat", "HEAD"], {
      env: scrubEnvironment(),
      encoding: "utf8",
      timeout: 10_000,
    });
    if (res.status !== 0) {
      return { ok: false, output: `ERROR: git diff failed: ${(res.stderr || "").trim()}` };
    }
    const summary = parseNumstat(res.stdout ?? "", this.protectedHubs);
    return { ok: true, output: JSON.stringify(summary) };
  }

  checkHygiene(options?: { maxDeadExports?: number; forkRootDir?: string }): WorkspaceToolResult {
    const maxDeadExports = options?.maxDeadExports ?? 0;
    const graph = extractTsCodeGraph(this.repoRoot, { maxFiles: 2000, excludeTests: true });
    const runtimeDead = graph.deadExports.filter(
      (d) => d.kind !== "type" && d.kind !== "interface",
    );
    const biomePath = path.join(options?.forkRootDir ?? this.repoRoot, "biome.json");
    let biomeValid = true;
    let biomeNote = "biome.json=not-present";
    if (fs.existsSync(biomePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(biomePath, "utf8")) as unknown;
        biomeValid = typeof parsed === "object" && parsed !== null;
        biomeNote = biomeValid ? "biome.json=valid" : "biome.json=invalid-root";
      } catch (err) {
        biomeValid = false;
        biomeNote = `biome.json=parse-error(${err instanceof Error ? err.message : String(err)})`;
      }
    }
    const passed = biomeValid && graph.runtimeCycles.length === 0 && runtimeDead.length <= maxDeadExports;
    return {
      ok: passed,
      output: `${biomeNote}, cycles=${graph.runtimeCycles.length}, runtimeDeadExports=${runtimeDead.length}/${maxDeadExports}`,
    };
  }

  revertAllChanges(commandRunner: ShellCommandRunner = defaultShellRunner): WorkspaceToolResult {
    const res = commandRunner("git", ["-C", this.repoRoot, "reset", "--hard", "HEAD"], {
      cwd: this.repoRoot,
      timeoutMs: 10_000,
      env: scrubEnvironment(),
    });
    if (res.exitCode !== 0) {
      return { ok: false, output: `ERROR: git reset failed: ${truncateTail(res.stderr || res.stdout)}` };
    }
    return { ok: true, output: "Reset tracked changes to HEAD." };
  }

  runBuildAndTest(options?: BuildAndTestOptions): WorkspaceToolResult {
    const requested = (options?.command ?? "npm test").trim();
    const spec = ALLOWED_BUILD_COMMANDS.get(requested);
    if (!spec) {
      const allowed = [...ALLOWED_BUILD_COMMANDS.keys()].join(", ");
      return {
        ok: false,
        code: "COMMAND_NOT_ALLOWED",
        output: `ERROR: Command '${requested}' is not in allowlist (${allowed}).`,
      };
    }
    const timeoutMs = Math.max(
      1_000,
      Math.min(MAX_BUILD_TIMEOUT_MS, options?.timeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS),
    );
    const runner = options?.commandRunner ?? defaultShellRunner;
    const [cmd, ...args] = spec;
    const res = runner(cmd, args, {
      cwd: this.repoRoot,
      timeoutMs,
      env: scrubEnvironment(),
    });
    const combined = truncateTail([res.stdout, res.stderr].filter(Boolean).join("\n"));
    return {
      ok: res.exitCode === 0,
      code: res.exitCode === 0 ? "OK" : "BUILD_TEST_FAILED",
      output: `cmd='${requested}' exit=${res.exitCode}\n${combined}`,
    };
  }

  async fetchOpenIssues(options?: FetchOpenIssuesOptions): Promise<{
    ok: boolean;
    repo: string;
    issues: OpenIssueItem[];
    output: string;
  }> {
    const repo = (options?.repo ?? UPSTREAM_REPO).trim();
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      return { ok: false, repo, issues: [], output: `ERROR: Invalid repo slug '${repo}'.` };
    }
    const limit = Math.max(1, Math.min(30, options?.limit ?? 10));
    const fetcher = options?.fetcher ?? globalThis.fetch;
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "openbot-maintainer",
    };
    const token = (options?.token ?? process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? "").trim();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const url = `https://api.github.com/repos/${repo}/issues?state=open&per_page=${limit}`;
    try {
      const resp = await fetcher(url, { method: "GET", headers });
      if (!resp.ok) {
        return {
          ok: false,
          repo,
          issues: [],
          output: `ERROR: GitHub GET ${repo} issues returned HTTP ${resp.status}.`,
        };
      }
      const raw = (await resp.json()) as unknown;
      if (!Array.isArray(raw)) {
        return { ok: false, repo, issues: [], output: `ERROR: Unexpected issues payload for ${repo}.` };
      }
      const issues: OpenIssueItem[] = [];
      for (const entry of raw) {
        if (typeof entry !== "object" || entry === null) continue;
        const item = entry as Record<string, unknown>;
        if ("pull_request" in item && item.pull_request !== undefined) continue;
        if (typeof item.number !== "number" || typeof item.title !== "string") continue;
        const labels = Array.isArray(item.labels)
          ? item.labels
              .map((l) =>
                typeof l === "string"
                  ? l
                  : typeof l === "object" && l !== null && typeof (l as Record<string, unknown>).name === "string"
                    ? String((l as Record<string, unknown>).name)
                    : "",
              )
              .filter(Boolean)
          : [];
        issues.push({
          number: item.number,
          title: item.title,
          state: typeof item.state === "string" ? item.state : "open",
          htmlUrl: typeof item.html_url === "string" ? item.html_url : "",
          labels,
        });
      }
      return {
        ok: true,
        repo,
        issues,
        output: JSON.stringify({ repo, count: issues.length, issues }),
      };
    } catch (err) {
      return {
        ok: false,
        repo,
        issues: [],
        output: `ERROR: Failed to fetch open issues for ${repo}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  createBranchCommitPr(options: CreateBranchCommitPrOptions): CreateBranchCommitPrResult {
    const targetRepo = options.targetRepo.trim();
    const branchName = options.branchName.trim();
    const baseBranch = (options.baseBranch ?? "main").trim();
    const dryRun = options.dryRun ?? true;
    const prBody = buildDeliverablePrBody({
      targetRepo,
      branchName,
      summary: options.summary,
      why: options.why,
      sky: options.sky,
      compatibilityNotes: options.compatibilityNotes,
      vitalsSummary: options.vitalsSummary,
      gatesSummary: options.gatesSummary,
    });

    if (targetRepo === UPSTREAM_REPO || !ALLOWED_PR_TARGET_REPOS.has(targetRepo)) {
      return {
        ok: false,
        code: "UPSTREAM_WRITE_BLOCKED",
        dryRun,
        targetRepo,
        branchName,
        prUrl: null,
        prBody,
        output: `ERROR: Refusing PR write to '${targetRepo}' — allowlist permits only ${[...ALLOWED_PR_TARGET_REPOS].join(", ")}.`,
      };
    }
    if (!SAFE_PR_BRANCH_PATTERN.test(branchName)) {
      return {
        ok: false,
        code: "INVALID_BRANCH_NAME",
        dryRun,
        targetRepo,
        branchName,
        prUrl: null,
        prBody,
        output: `ERROR: Branch '${branchName}' must match auto/arcade-*, auto/fix-*, fix/*, or feat/*.`,
      };
    }

    const runner = options.commandRunner ?? defaultShellRunner;
    const gitEnv = scrubEnvironment();
    // Preserve GH_TOKEN solely for gh CLI / git push when explicitly supplied by caller env.
    const ghEnv: NodeJS.ProcessEnv = { ...gitEnv };
    if (process.env.GH_TOKEN) ghEnv.GH_TOKEN = process.env.GH_TOKEN;

    const diffRes = runner("git", ["-C", this.repoRoot, "diff", "HEAD"], {
      cwd: this.repoRoot,
      timeoutMs: 15_000,
      env: gitEnv,
    });
    const diffText = diffRes.stdout ?? "";
    for (const pat of SECRET_PATTERNS) {
      if (pat.test(diffText)) {
        return {
          ok: false,
          code: "SECRET_DETECTED",
          dryRun,
          targetRepo,
          branchName,
          prUrl: null,
          prBody,
          output: "ERROR: Refusing branch/commit/PR — potential secret detected in git diff.",
        };
      }
    }

    if (dryRun) {
      return {
        ok: true,
        code: "DRY_RUN_PLAN",
        dryRun: true,
        targetRepo,
        branchName,
        prUrl: null,
        prBody,
        output: `DRY_RUN: Would branch '${branchName}' from '${baseBranch}', commit, push, and open Ready PR on '${targetRepo}' (${options.title}).`,
      };
    }

    const checkoutRes = runner("git", ["-C", this.repoRoot, "checkout", "-B", branchName], {
      cwd: this.repoRoot,
      timeoutMs: 15_000,
      env: gitEnv,
    });
    if (checkoutRes.exitCode !== 0) {
      return {
        ok: false,
        code: "GIT_CHECKOUT_FAILED",
        dryRun: false,
        targetRepo,
        branchName,
        prUrl: null,
        prBody,
        output: `ERROR: git checkout failed: ${truncateTail(checkoutRes.stderr || checkoutRes.stdout)}`,
      };
    }

    const addRes = runner(
      "git",
      ["-C", this.repoRoot, "add", "-A", "--", ".", ":!.github", ":!node_modules"],
      { cwd: this.repoRoot, timeoutMs: 15_000, env: gitEnv },
    );
    if (addRes.exitCode !== 0) {
      return {
        ok: false,
        code: "GIT_ADD_FAILED",
        dryRun: false,
        targetRepo,
        branchName,
        prUrl: null,
        prBody,
        output: `ERROR: git add failed: ${truncateTail(addRes.stderr || addRes.stdout)}`,
      };
    }

    const statusRes = runner("git", ["-C", this.repoRoot, "diff", "--cached", "--name-only"], {
      cwd: this.repoRoot,
      timeoutMs: 10_000,
      env: gitEnv,
    });
    if (statusRes.exitCode !== 0 || statusRes.stdout.trim().length === 0) {
      return {
        ok: false,
        code: "NO_STAGED_CHANGES",
        dryRun: false,
        targetRepo,
        branchName,
        prUrl: null,
        prBody,
        output: "ERROR: No staged changes to commit.",
      };
    }

    const commitMsg = (options.commitMessage ?? options.title).trim();
    const commitRes = runner("git", ["-C", this.repoRoot, "commit", "-m", commitMsg], {
      cwd: this.repoRoot,
      timeoutMs: 15_000,
      env: gitEnv,
    });
    if (commitRes.exitCode !== 0) {
      return {
        ok: false,
        code: "GIT_COMMIT_FAILED",
        dryRun: false,
        targetRepo,
        branchName,
        prUrl: null,
        prBody,
        output: `ERROR: git commit failed: ${truncateTail(commitRes.stderr || commitRes.stdout)}`,
      };
    }

    const pushRes = runner("git", ["-C", this.repoRoot, "push", "-u", "origin", branchName], {
      cwd: this.repoRoot,
      timeoutMs: 60_000,
      env: ghEnv,
    });
    if (pushRes.exitCode !== 0) {
      return {
        ok: false,
        code: "GIT_PUSH_FAILED",
        dryRun: false,
        targetRepo,
        branchName,
        prUrl: null,
        prBody,
        output: `ERROR: git push failed: ${truncateTail(pushRes.stderr || pushRes.stdout)}`,
      };
    }

    const tmpBodyFile = path.join(os.tmpdir(), `openbot-pr-body-${Date.now()}.md`);
    fs.writeFileSync(tmpBodyFile, prBody, "utf8");
    try {
      const prRes = runner(
        "gh",
        [
          "pr",
          "create",
          "--repo",
          targetRepo,
          "--base",
          baseBranch,
          "--head",
          branchName,
          "--title",
          options.title,
          "--body-file",
          tmpBodyFile,
        ],
        { cwd: this.repoRoot, timeoutMs: 30_000, env: ghEnv },
      );
      if (prRes.exitCode !== 0) {
        return {
          ok: false,
          code: "PR_CREATE_FAILED",
          dryRun: false,
          targetRepo,
          branchName,
          prUrl: null,
          prBody,
          output: `ERROR: gh pr create failed: ${truncateTail(prRes.stderr || prRes.stdout)}`,
        };
      }
      const urlMatch = prRes.stdout.match(/https:\/\/github\.com\/[^\s]+\/pull\/\d+/);
      const prUrl = urlMatch ? urlMatch[0] : prRes.stdout.trim() || null;
      return {
        ok: true,
        code: "PR_CREATED",
        dryRun: false,
        targetRepo,
        branchName,
        prUrl,
        prBody,
        output: `Opened Ready PR: ${prUrl ?? branchName}`,
      };
    } finally {
      fs.rmSync(tmpBodyFile, { force: true });
    }
  }
}

function parseNumstat(stdout: string, protectedHubs: readonly string[]): DiffSummary {
  const changedFiles: string[] = [];
  const protectedHubFiles: string[] = [];
  let addedLines = 0;
  let deletedLines = 0;

  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const added = parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0;
    const deleted = parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0;
    const file = parts[2];
    changedFiles.push(file);
    addedLines += added;
    deletedLines += deleted;
    if (protectedHubs.some((p) => file.startsWith(p))) {
      protectedHubFiles.push(file);
    }
  }
  return {
    changedFiles,
    addedLines,
    deletedLines,
    totalChangedLines: addedLines + deletedLines,
    protectedHubFiles,
  };
}
