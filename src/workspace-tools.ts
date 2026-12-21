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
import path from "node:path";
import { scrubEnvironment } from "./rul-codegraph-client.ts";
import { collectSourceFiles, extractTsCodeGraph } from "./ts-graph-extractor.ts";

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

/**
 * Sandboxed coding workspace tool executor for TypeScript / OpenBot repositories.
 * Exposes all 9 tools with parity to `CodingWorkspaceTools.kt`:
 * `list_files`, `search_code`, `read_file`, `edit_file`, `create_file`,
 * `delete_file`, `move_file`, `revert_file`, `git_diff_summary`.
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
