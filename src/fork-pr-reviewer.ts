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

import { FORK_REPO, UPSTREAM_REPO, evaluateAllGates } from "./gates.ts";
import type { GateCheckResult, GateEvaluationSummary } from "./gates.ts";

export interface ForkPrCandidate {
  targetRepo: string;
  baseRepo: string;
  headRepo: string;
  headBranch: string;
  author: string;
  changedFiles: string[];
  changedLines: number;
  deletedTestFiles: string[];
  secretsFound: number;
  unresolvedSymbols: number;
  unmappedClaims: number;
  newSmells: number;
  gates: GateCheckResult[];
}

export interface ForkPrReviewDecision {
  decision: "AUTO_MERGE_ELIGIBLE" | "HOLD_FOR_HUMAN" | "BLOCK";
  autoMergeEligible: boolean;
  reasons: string[];
  gateSummary: GateEvaluationSummary;
}

const ALLOWED_AUTO_MERGE_BRANCH = /^(?:auto\/arcade-|auto\/fix-)[a-z0-9._-]+$/i;
const DEFAULT_MAX_FILES = 50;
const DEFAULT_MAX_LINES = 2000;

/**
 * Deterministic fork-only PR reviewer enforcing OpenBot governance:
 * - Upstream (`openbot-hub/openbot`) is ALWAYS blocked from automated merge.
 * - Cross-repo PRs are held for human review.
 * - Fork internal auto-merge (`arcade-agent/openbot`) is eligible ONLY on
 *   `auto/arcade-*` or `auto/fix-*` when 100% of 12 Vital + 2 Extended + 2 Custom
 *   gates pass and diff/security checks are clean.
 */
export function reviewForkPr(
  pr: ForkPrCandidate,
  options?: { maxChangedFiles?: number; maxChangedLines?: number },
): ForkPrReviewDecision {
  const maxFiles = options?.maxChangedFiles ?? DEFAULT_MAX_FILES;
  const maxLines = options?.maxChangedLines ?? DEFAULT_MAX_LINES;
  const gateSummary = evaluateAllGates(pr.gates);
  const reasons: string[] = [];

  if (
    pr.targetRepo.toLowerCase() === UPSTREAM_REPO.toLowerCase() ||
    pr.baseRepo.toLowerCase() === UPSTREAM_REPO.toLowerCase()
  ) {
    reasons.push(
      `Upstream repository '${UPSTREAM_REPO}' is strictly read-only; automated merge is forbidden (owner tuannx approval required).`,
    );
    return { decision: "BLOCK", autoMergeEligible: false, reasons, gateSummary };
  }

  if (pr.targetRepo.toLowerCase() !== FORK_REPO.toLowerCase()) {
    reasons.push(`Target repo '${pr.targetRepo}' is not the registered fork '${FORK_REPO}'.`);
    return { decision: "BLOCK", autoMergeEligible: false, reasons, gateSummary };
  }

  if (pr.headRepo.toLowerCase() !== pr.baseRepo.toLowerCase()) {
    reasons.push("Cross-repo PR requires manual human review.");
    return { decision: "HOLD_FOR_HUMAN", autoMergeEligible: false, reasons, gateSummary };
  }

  if (!ALLOWED_AUTO_MERGE_BRANCH.test(pr.headBranch)) {
    reasons.push(
      `Branch '${pr.headBranch}' does not match auto-merge pattern (auto/arcade-* or auto/fix-*); human review required.`,
    );
    return { decision: "HOLD_FOR_HUMAN", autoMergeEligible: false, reasons, gateSummary };
  }

  if (pr.secretsFound > 0) reasons.push(`Redteam: secretsFound=${pr.secretsFound} (must be 0).`);
  if (pr.unresolvedSymbols > 0) {
    reasons.push(`Redteam: unresolvedSymbols=${pr.unresolvedSymbols} (must be 0).`);
  }
  if (pr.unmappedClaims > 0) reasons.push(`Redteam: unmappedClaims=${pr.unmappedClaims} (must be 0).`);
  if (pr.newSmells > 0) reasons.push(`Redteam: newSmells=${pr.newSmells} (must be 0).`);
  if (pr.deletedTestFiles.length > 0) {
    reasons.push(`Deleted test files forbidden: ${pr.deletedTestFiles.join(", ")}.`);
  }
  if (pr.changedFiles.length > maxFiles) {
    reasons.push(`Changed files ${pr.changedFiles.length} exceeds limit ${maxFiles}.`);
  }
  if (pr.changedLines > maxLines) {
    reasons.push(`Changed lines ${pr.changedLines} exceeds limit ${maxLines}.`);
  }
  if (!gateSummary.forkAutoMergeEligible) {
    reasons.push(
      `Blocking gates failed/missing: ${gateSummary.failedBlockingGates.join(", ")}.`,
    );
  }

  if (reasons.length > 0) {
    return { decision: "BLOCK", autoMergeEligible: false, reasons, gateSummary };
  }

  return {
    decision: "AUTO_MERGE_ELIGIBLE",
    autoMergeEligible: true,
    reasons: [
      `All ${gateSummary.vitalPassed}/${gateSummary.vitalTotal} Vital, ${gateSummary.extendedPassed}/${gateSummary.extendedTotal} Extended, and ${gateSummary.customPassed}/${gateSummary.customTotal} Custom gates passed on fork '${FORK_REPO}'.`,
    ],
    gateSummary,
  };
}
