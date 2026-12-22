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

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  FORK_REPO,
  OPTIMIZER_CANONICAL_TOOLS,
  OPTIMIZER_STATIC_CONTEXT,
  OPTIMIZER_TOOL_SCHEMAS,
  SELF_MAINTAINER_REPO,
  SandboxedWorkspaceTools,
  UPSTREAM_REPO,
  runOptimizerAgent,
} from "../src/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function parseMarkdownToolSchemas(md: string): Map<string, string[]> {
  const sectionStart = md.indexOf("### Tool Argument Schemas");
  assert.ok(sectionStart >= 0, "Missing '### Tool Argument Schemas' section in v3-typescript.md");
  const sectionBody = md.slice(sectionStart).split("\n## ")[0];
  const map = new Map<string, string[]>();
  for (const line of sectionBody.split("\n")) {
    const match = line.match(/^- `([a-z_]+)`:\s*`(\{[^`]*\})`/);
    if (!match) continue;
    const [, toolName, jsonText] = match;
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    map.set(toolName, Object.keys(parsed).sort());
  }
  return map;
}

function parseStaticContextToolSchemas(ctx: string): Map<string, string[]> {
  const idx = ctx.indexOf("TOOL_ARGUMENT_SCHEMAS:");
  assert.ok(idx >= 0, "Missing TOOL_ARGUMENT_SCHEMAS: in OPTIMIZER_STATIC_CONTEXT");
  const map = new Map<string, string[]>();
  for (const line of ctx.slice(idx).split("\n")) {
    const match = line.match(/^- ([a-z_]+):\s*(\{[^}]*\})/);
    if (!match) continue;
    const [, toolName, jsonText] = match;
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    map.set(toolName, Object.keys(parsed).sort());
  }
  return map;
}

function parseDispatcherCaseBlocks(src: string): Map<string, string> {
  const switchStart = src.indexOf("switch (action.tool) {");
  assert.ok(switchStart >= 0, "Missing switch (action.tool) in optimizer-agent.ts");
  const switchSlice = src.slice(switchStart, src.indexOf("\n        default: {", switchStart));
  const cases = new Map<string, string>();
  const re = /case "([a-z_]+)":/g;
  const hits: Array<{ name: string; index: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(switchSlice)) !== null) {
    hits.push({ name: m[1], index: m.index });
  }
  for (let i = 0; i < hits.length; i += 1) {
    const start = hits[i].index;
    const end = i + 1 < hits.length ? hits[i + 1].index : switchSlice.length;
    let body = switchSlice.slice(start, end);
    // For fallthrough alias (e.g. case "run_build_and_test":\n case "build_and_test": { ... }), borrow the next block body.
    if (!body.includes("break;") && !body.includes("return {") && i + 1 < hits.length) {
      const nextEnd = i + 2 < hits.length ? hits[i + 2].index : switchSlice.length;
      body = switchSlice.slice(start, nextEnd);
    }
    cases.set(hits[i].name, body);
  }
  return cases;
}

test("100% 1:1 tool-name and argument-key parity across v3-typescript.md, OPTIMIZER_STATIC_CONTEXT, and dispatcher", () => {
  const mdText = fs.readFileSync(
    path.join(REPO_ROOT, "instructions/arcade-optimizer/v3-typescript.md"),
    "utf8",
  );
  const optSrc = fs.readFileSync(path.join(REPO_ROOT, "src/optimizer-agent.ts"), "utf8");

  const mdSchemas = parseMarkdownToolSchemas(mdText);
  const staticSchemas = parseStaticContextToolSchemas(OPTIMIZER_STATIC_CONTEXT);
  const dispatcherCases = parseDispatcherCaseBlocks(optSrc);

  const canonicalSorted = [...OPTIMIZER_CANONICAL_TOOLS].sort();
  assert.deepEqual([...mdSchemas.keys()].sort(), canonicalSorted, "v3-typescript.md tools must match OPTIMIZER_CANONICAL_TOOLS");
  assert.deepEqual([...staticSchemas.keys()].sort(), canonicalSorted, "OPTIMIZER_STATIC_CONTEXT tools must match OPTIMIZER_CANONICAL_TOOLS");

  // Dispatcher supports all canonical tools plus explicit backwards-compat alias build_and_test.
  const expectedDispatcher = [...OPTIMIZER_CANONICAL_TOOLS, "build_and_test"].sort();
  assert.deepEqual([...dispatcherCases.keys()].sort(), expectedDispatcher, "Dispatcher tools must match canonical tools + build_and_test alias");

  for (const schema of OPTIMIZER_TOOL_SCHEMAS) {
    const schemaKeys = Object.keys(schema.args).sort();
    assert.deepEqual(mdSchemas.get(schema.name), schemaKeys, `Arg keys mismatch in v3-typescript.md for ${schema.name}`);
    assert.deepEqual(staticSchemas.get(schema.name), schemaKeys, `Arg keys mismatch in OPTIMIZER_STATIC_CONTEXT for ${schema.name}`);
    const body = dispatcherCases.get(schema.name) ?? "";
    for (const key of schemaKeys) {
      assert.ok(
        body.includes(`args.${key}`),
        `Dispatcher case '${schema.name}' must read args.${key}`,
      );
    }
  }
});

test("OPTIMIZER_STATIC_CONTEXT is immutable and contains complete OpenBot repo context", () => {
  assert.ok(OPTIMIZER_STATIC_CONTEXT.includes(UPSTREAM_REPO));
  assert.ok(OPTIMIZER_STATIC_CONTEXT.includes("upstream_automation: false"));
  assert.ok(OPTIMIZER_STATIC_CONTEXT.includes(FORK_REPO));
  assert.ok(OPTIMIZER_STATIC_CONTEXT.includes(SELF_MAINTAINER_REPO));
  assert.ok(OPTIMIZER_STATIC_CONTEXT.includes("graph_blast_radius"));
  assert.ok(OPTIMIZER_STATIC_CONTEXT.includes("3 consecutive non-improving attempts"));
  for (const ap of ["AP-01", "AP-02", "AP-03", "AP-04", "AP-05"]) {
    assert.ok(OPTIMIZER_STATIC_CONTEXT.includes(ap), `Missing ${ap} in OPTIMIZER_STATIC_CONTEXT`);
  }
  // Zero volatile timestamps, UUIDs, or turn counters in immutable prefix.
  assert.equal(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(OPTIMIZER_STATIC_CONTEXT), false);
  assert.equal(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(OPTIMIZER_STATIC_CONTEXT), false);
  assert.equal(/TURN_CURSOR/i.test(OPTIMIZER_STATIC_CONTEXT), false);
});

test("runOptimizerAgent dispatches write_file, run_build_and_test, and legacy build_and_test alias", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-parity-"));
  try {
    const ws = new SandboxedWorkspaceTools({ repoRoot: dir });
    let turn = 0;
    const seenPrompts: string[] = [];
    const res = await runOptimizerAgent({
      taskId: "parity-smoke",
      modulePrefix: "src",
      goal: "Verify write_file and run_build_and_test dispatch",
      systemInstructions: "Follow minimal TS rules.",
      maxTurns: 3,
      requireTurn1BlastRadius: false,
      workspace: ws,
      llm: {
        async complete(req) {
          seenPrompts.push(req.user);
          turn += 1;
          if (turn === 1) {
            return {
              provider: "mock",
              model: "mock",
              status: 200,
              attempts: 1,
              text: JSON.stringify({
                thought: "write then run allowlisted tests",
                actions: [
                  { tool: "write_file", args: { path: "src/helper.ts", content: "export const v = 1;\n" } },
                  { tool: "write_file", args: { path: "src/helper.ts", content: "export const v = 2;\n" } },
                  { tool: "run_build_and_test", args: { command: "rm -rf /" } },
                  { tool: "build_and_test", args: { command: "rm -rf /" } },
                ],
              }),
            };
          }
          return {
            provider: "mock",
            model: "mock",
            status: 200,
            attempts: 1,
            text: JSON.stringify({ thought: "done", actions: [{ tool: "finish", args: { summary: "Parity verified", compatibilityNotes: "No breaking changes" } }] }),
          };
        },
      },
    });
    assert.equal(res.finished, true);
    assert.equal(fs.readFileSync(path.join(dir, "src/helper.ts"), "utf8"), "export const v = 2;\n");
    assert.ok(seenPrompts[0].includes("TOOL_ARGUMENT_SCHEMAS:"));
    assert.ok(seenPrompts[1].includes("run_build_and_test: ERROR: Command 'rm -rf /' is not in allowlist"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("repository has zero stale muse-ember, META_API_KEY, tuannx/agents, or arcade-agent/openbot references", () => {
  const forbidden = new RegExp(
    ["muse-ember", "META_API_KEY", "tuannx/agents", ["arcade-agent", "openbot"].join("/")].join("|"),
  );
  const roots = ["src", "test", "instructions", ".github", "README.md", "AGENTS.md", "maintainer.yaml"];
  const selfFile = path.join(REPO_ROOT, "test/tool-context-parity.test.ts");

  const walk = (target: string): void => {
    const abs = path.join(REPO_ROOT, target);
    if (!fs.existsSync(abs)) return;
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(abs)) {
        walk(path.join(target, entry));
      }
      return;
    }
    if (abs === selfFile) return;
    const content = fs.readFileSync(abs, "utf8");
    const match = content.match(forbidden);
    assert.equal(match, null, `Found stale reference '${match?.[0]}' in ${target}`);
  };

  for (const r of roots) walk(r);
});
