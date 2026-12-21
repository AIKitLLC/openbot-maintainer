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
  RulCodegraphClient,
  checkBiomeKnipHygieneGate,
  checkMultipassToolLoopGate,
  executeBoundedToolLoop,
  extractTsCodeGraph,
  resolveRuliteBinaryPath,
  runOpenBotRebuildCycle,
  runOpenBotSelfCheck,
  scrubEnvironment,
} from "../src/index.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("executeBoundedToolLoop deduplicates N+1 calls and caps runaway turns", () => {
  const res = executeBoundedToolLoop(
    [
      [
        { name: "search", argsKey: "q=1" },
        { name: "search", argsKey: "q=1" },
      ],
      [
        { name: "search", argsKey: "q=1" },
        { name: "lookup", argsKey: "s=A" },
      ],
      [{ name: "lookup", argsKey: "s=B" }],
    ],
    2,
  );
  assert.equal(res.turnsExecuted, 2);
  assert.equal(res.terminatedByCap, true);
  assert.equal(res.uniqueDispatches, 2);
  assert.equal(res.dedupHits, 2);
  assert.equal(res.bounded, true);
});

test("GATE-CUSTOM-OPENBOT-MULTIPASS-TOOL-LOOP passes invariant check", () => {
  const res = checkMultipassToolLoopGate(8);
  assert.equal(res.id, "GATE-CUSTOM-OPENBOT-MULTIPASS-TOOL-LOOP");
  assert.equal(res.passed, true);
});

test("GATE-CUSTOM-OPENBOT-BIOME-KNIP flags dead exports and invalid biome.json", () => {
  const dir = makeTempDir("openbot-knip-");
  try {
    fs.writeFileSync(path.join(dir, "biome.json"), "{ invalid json");
    fs.writeFileSync(path.join(dir, "orphan.ts"), "export function deadFn() { return 1; }\n");
    const bad = checkBiomeKnipHygieneGate(dir, { maxDeadExports: 0, forkRootDir: dir });
    assert.equal(bad.id, "GATE-CUSTOM-OPENBOT-BIOME-KNIP");
    assert.equal(bad.passed, false);

    fs.writeFileSync(path.join(dir, "biome.json"), JSON.stringify({ formatter: { enabled: true } }));
    fs.writeFileSync(
      path.join(dir, "index.ts"),
      "import { deadFn } from './orphan.ts';\nexport const used = deadFn();\n",
    );
    const good = checkBiomeKnipHygieneGate(dir, { maxDeadExports: 0, forkRootDir: dir });
    assert.equal(good.passed, true, good.details);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runOpenBotRebuildCycle handles gen 0 -> 1, post-patch gen 2, and rollback on failure", () => {
  const dir = makeTempDir("openbot-rebuild-");
  const forkDir = path.join(dir, "fork");
  const manifestPath = path.join(dir, "runtime-manifest.json");
  try {
    fs.mkdirSync(path.join(forkDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(forkDir, "biome.json"), JSON.stringify({ linter: { enabled: true } }));
    fs.writeFileSync(
      path.join(forkDir, "src/index.ts"),
      "import { run } from './worker.ts';\nexport const boot = run;\n",
    );
    fs.writeFileSync(path.join(forkDir, "src/worker.ts"), "export function run() { return 1; }\n");

    const cmds: string[] = [];
    const first = runOpenBotRebuildCycle({
      forkDir,
      manifestPath,
      runner: (cmd) => {
        cmds.push(cmd);
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
      verifyGates: (gen) => {
        if (gen === 1) {
          fs.writeFileSync(path.join(forkDir, "src/worker.ts"), "export function run() { return 2; }\n");
          return { passed: true, failedGates: [], modifiedForkTree: true };
        }
        return { passed: true, failedGates: [] };
      },
    });
    assert.equal(first.rebuilt, true);
    assert.equal(first.rerunPassed, true);
    assert.equal(first.generationBefore, 0);
    assert.equal(first.generationAfter, 2);
    assert.equal(cmds[0], "bun run build");

    // Broken patch triggers fail-closed rollback to last_known_good_generation (2)
    fs.writeFileSync(path.join(forkDir, "src/worker.ts"), "export function run() { return 3; }\n");
    const rolledBack = runOpenBotRebuildCycle({
      forkDir,
      manifestPath,
      runner: () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
      verifyGates: () => ({ passed: false, failedGates: ["GATE-CUSTOM-OPENBOT-BIOME-KNIP"] }),
    });
    assert.equal(rolledBack.rolledBack, true);
    assert.equal(rolledBack.rerunPassed, false);
    assert.equal(rolledBack.status, "rolled-back");
    assert.equal(rolledBack.generationAfter, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("own src/ graph is acyclic and scrubEnvironment strips credential keys", () => {
  const srcDir = path.resolve(import.meta.dirname, "..", "src");
  const graph = extractTsCodeGraph(srcDir, { excludeTests: true });
  assert.equal(
    graph.runtimeCycles.length,
    0,
    `Expected 0 runtime cycles in src/, got: ${JSON.stringify(graph.runtimeCycles)}`,
  );
  const env = scrubEnvironment({
    PATH: "/usr/bin",
    HOME: "/tmp/home",
    META_API_KEY: "dummy-value",
    GITHUB_TOKEN: "dummy-value",
    DB_PASSWORD: "dummy-value",
  });
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "PATH"]);
});

test("runOpenBotSelfCheck passes end-to-end and exercises live rulite-mcp when installed", async () => {
  const dir = makeTempDir("openbot-receipt-");
  const receiptPath = path.join(dir, "codegraph-receipt.json");
  try {
    const report = await runOpenBotSelfCheck({
      mode: "selfcheck",
      receiptOut: receiptPath,
    });
    assert.equal(report.passed, true, JSON.stringify(report.gates, null, 2));
    assert.equal(report.project, "openbot");
    assert.equal(report.llmProvider.provider, "meta-model-api");
    assert.equal(report.llmProvider.default_model, "muse-ember-1.1");
    assert.equal(report.llmProvider.base_url, "https://api.meta.ai/v1");
    assert.equal(report.llmProvider.max_output_tokens, 262_144);
    assert.equal(report.llmProvider.omit_json_object_response_format, true);

    const bin = resolveRuliteBinaryPath();
    if (bin) {
      assert.equal(fs.existsSync(receiptPath), true);
      const parsed = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as Record<string, unknown>;
      const requiredKeys = [
        "schema_version",
        "project",
        "language",
        "mcp_binary_version",
        "ingested_nodes",
        "ingested_edges",
        "codegraph_calls",
        "blast_radius_calls",
        "lookup_calls",
        "max_affected_nodes",
        "hub_fanout_delta",
        "passed",
        "timestamp",
      ].sort();
      assert.deepEqual(Object.keys(parsed).sort(), requiredKeys);
      assert.equal(parsed.passed, true);
      assert.equal(parsed.language, "typescript");

      // Direct semanticSearch smoke against live rulite-mcp
      const client = await RulCodegraphClient.start({ binaryPath: bin, timeoutMs: 15_000 });
      try {
        await client.ingestTypeScriptRepo(path.resolve(import.meta.dirname, "..", "src"));
        const sem = await client.semanticSearch("executeBoundedToolLoop", 5);
        assert.ok(sem.length >= 1, "Expected semanticSearch to return >=1 hit");
      } finally {
        await client.close();
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
