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
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import {
  DEEPSEEK_DEFAULT_USER_ID,
  DeepSeekFlashClient,
  ReadCacheTracker,
  VITAL_DEFINITIONS,
  VITAL_LEVELS,
  WEIGHTED_AXES,
  buildOpenBotVitalsScorecard,
  evaluateVitalsRatchet,
  parsePromptCacheUsage,
  resolveDeepSeekFlashConfig,
  simulate40TurnKvPrefixCache,
} from "../src/index.ts";

test("DeepSeekFlashClient sends user_id=osm-openbot and parses prompt cache usage", async () => {
  const seenBodies: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += String(c); });
    req.on("end", () => {
      seenBodies.push(JSON.parse(raw) as Record<string, unknown>);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "ok" } }],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 50,
            prompt_cache_hit_tokens: 960,
            prompt_cache_miss_tokens: 40,
          },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const cfg = resolveDeepSeekFlashConfig({
      DEEPSEEK_BASE_URL: baseUrl,
      DEEPSEEK_API_KEY: "test-ds-placeholder",
    });
    const client = new DeepSeekFlashClient(cfg, { timeoutMs: 5000 });
    const resp = await client.complete({ system: "sys", user: "usr" });
    assert.equal(seenBodies[0].user_id, DEEPSEEK_DEFAULT_USER_ID);
    assert.equal(seenBodies[0].user_id, "osm-openbot");
    assert.equal(resp.usage?.cacheHitTokens, 960);
    assert.equal(resp.usage?.cacheMissTokens, 40);
    assert.equal(resp.usage?.cacheHitRatePct, 96);

    const openaiDetails = parsePromptCacheUsage({
      prompt_tokens: 200,
      prompt_tokens_details: { cached_tokens: 190 },
    });
    assert.equal(openaiDetails?.cacheHitTokens, 190);
    assert.equal(openaiDetails?.cacheHitRatePct, 95);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("ReadCacheTracker deduplicates unchanged reads and invalidates on edit", () => {
  const tracker = new ReadCacheTracker();
  const first = tracker.recordOrRef("src/a.ts", "export const a = 1;", 2);
  assert.equal(first.deduplicated, false);

  const second = tracker.recordOrRef("src/a.ts", "export const a = 1;", 5);
  assert.equal(second.deduplicated, true);
  assert.equal(second.text, "[cache-ref: src/a.ts unchanged since Turn 2]");

  tracker.invalidate("src/a.ts");
  const third = tracker.recordOrRef("src/a.ts", "export const a = 2;", 6);
  assert.equal(third.deduplicated, false);
});

test("20-Vital scorecard weights sum to 1.00 and 40-turn KV-prefix sim achieves >= 95%", () => {
  const repoRoot = path.resolve(import.meta.dirname, "..");
  assert.equal(VITAL_DEFINITIONS.length, 20);
  const vSum = VITAL_DEFINITIONS.reduce((s, d) => s + d.weight, 0);
  const aSum = Object.values(WEIGHTED_AXES).reduce((s, a) => s + a.weight, 0);
  const lSum = Object.values(VITAL_LEVELS).reduce((s, l) => s + l.weight, 0);
  assert.ok(Math.abs(vSum - 1.0) < 1e-9, `vital weight sum=${vSum}`);
  assert.ok(Math.abs(aSum - 1.0) < 1e-9, `axis weight sum=${aSum}`);
  assert.ok(Math.abs(lSum - 1.0) < 1e-9, `level weight sum=${lSum}`);

  const sim = simulate40TurnKvPrefixCache(repoRoot);
  assert.equal(sim.turns, 40);
  assert.ok(sim.hitPct >= 95.0, `Expected V05 >= 95.0%, got ${sim.hitPct}%`);
  assert.ok(sim.dedupReads >= 1, "Expected unchanged-read dedup hits");

  const card = buildOpenBotVitalsScorecard({ repoRoot, ciCacheHitPct: 100.0 });
  const pass = evaluateVitalsRatchet(card, card);
  assert.equal(pass.passed, true, pass.violations.join("; "));

  // Regress V05 -> FAIL
  const lowV05 = buildOpenBotVitalsScorecard({ repoRoot, v05OverridePct: 80.0, ciCacheHitPct: 100.0 });
  const failV05 = evaluateVitalsRatchet(lowV05, card);
  assert.equal(failV05.passed, false);
  assert.ok(failV05.violations.some((v) => v.includes("V05")));

  // Regress V12 -> FAIL
  const lowV12 = buildOpenBotVitalsScorecard({ repoRoot, ciCacheHitPct: 50.0 });
  const failV12 = evaluateVitalsRatchet(lowV12, card);
  assert.equal(failV12.passed, false);
  assert.ok(failV12.violations.some((v) => v.includes("V12")));

  // Saved baseline/vitals exist if present
  const baselinePath = path.join(repoRoot, "triage-state", "vitals-baseline.json");
  if (fs.existsSync(baselinePath)) {
    const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8")) as typeof card;
    const againstBase = evaluateVitalsRatchet(card, baseline);
    assert.equal(againstBase.passed, true, againstBase.violations.join("; "));
  }
});
