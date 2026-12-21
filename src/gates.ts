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

export const UPSTREAM_REPO = "openbot-hub/openbot";
export const FORK_REPO = "arcade-agent/openbot";
export const UPSTREAM_APPROVER = "tuannx";

export const VITAL_GATE_IDS = [
  "GATE-BUILD-TEST",
  "GATE-LINT-FORMAT",
  "GATE-ARCADE-L1-L2",
  "GATE-ARCADE-ATTEST",
  "GATE-REDTEAM-DOCTRINE",
  "GATE-DEFECT-PERSISTENCE-SYMMETRY",
  "GATE-DEFECT-MULTIPASS-GUARD",
  "GATE-DEFECT-EXCEPTION-CONTRACT",
  "GATE-DEFECT-OBSERVABILITY-TRAJECTORY",
  "GATE-RUL-CODEGRAPH",
  "GATE-DOGFOOD-SELFHOST",
  "GATE-SELF-REBUILD-RERUN",
] as const;

export const EXTENDED_GATE_IDS = [
  "GATE-PUBLIC-API-COMPAT",
  "GATE-SUPPLYCHAIN-HYGIENE",
] as const;

export const OPENBOT_CUSTOM_GATE_IDS = [
  "GATE-CUSTOM-OPENBOT-BIOME-KNIP",
  "GATE-CUSTOM-OPENBOT-MULTIPASS-TOOL-LOOP",
] as const;

export type VitalGateId = (typeof VITAL_GATE_IDS)[number];
export type ExtendedGateId = (typeof EXTENDED_GATE_IDS)[number];
export type OpenBotCustomGateId = (typeof OPENBOT_CUSTOM_GATE_IDS)[number];

export interface GateCheckResult {
  id: string;
  tier: "vital" | "extended" | "custom";
  blocking: boolean;
  passed: boolean;
  details: string;
}

export interface GateEvaluationSummary {
  vitalPassed: number;
  vitalTotal: number;
  extendedPassed: number;
  extendedTotal: number;
  customPassed: number;
  customTotal: number;
  allVitalPassed: boolean;
  allBlockingPassed: boolean;
  failedBlockingGates: string[];
  forkAutoMergeEligible: boolean;
}

/**
 * Evaluates all 12 Vital Gates, 2 Extended Gates, and 2 OpenBot Custom Gates.
 * Fails closed: any missing Vital or Extended gate is treated as failed.
 */
export function evaluateAllGates(results: GateCheckResult[]): GateEvaluationSummary {
  const byId = new Map<string, GateCheckResult>();
  for (const res of results) {
    byId.set(res.id, res);
  }

  const failedBlocking: string[] = [];
  let vitalPassed = 0;
  for (const id of VITAL_GATE_IDS) {
    const r = byId.get(id);
    if (r?.passed) {
      vitalPassed += 1;
    } else {
      failedBlocking.push(id);
    }
  }

  let extendedPassed = 0;
  for (const id of EXTENDED_GATE_IDS) {
    const r = byId.get(id);
    if (r?.passed) {
      extendedPassed += 1;
    } else {
      failedBlocking.push(id);
    }
  }

  let customPassed = 0;
  let customTotal = 0;
  for (const id of OPENBOT_CUSTOM_GATE_IDS) {
    customTotal += 1;
    const r = byId.get(id);
    if (r?.passed) {
      customPassed += 1;
    } else {
      failedBlocking.push(id);
    }
  }

  // Also enforce any extra custom blocking gates reported dynamically.
  for (const res of results) {
    if (
      res.tier === "custom" &&
      res.blocking &&
      !res.passed &&
      !failedBlocking.includes(res.id)
    ) {
      failedBlocking.push(res.id);
    }
  }

  const allVitalPassed = vitalPassed === VITAL_GATE_IDS.length;
  const allBlockingPassed = failedBlocking.length === 0;

  return {
    vitalPassed,
    vitalTotal: VITAL_GATE_IDS.length,
    extendedPassed,
    extendedTotal: EXTENDED_GATE_IDS.length,
    customPassed,
    customTotal,
    allVitalPassed,
    allBlockingPassed,
    failedBlockingGates: failedBlocking,
    forkAutoMergeEligible: allVitalPassed && allBlockingPassed,
  };
}
