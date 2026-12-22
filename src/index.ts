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

export {
  EXTENDED_GATE_IDS,
  FORK_REPO,
  OPENBOT_CUSTOM_GATE_IDS,
  UPSTREAM_APPROVER,
  UPSTREAM_REPO,
  VITAL_GATE_IDS,
  evaluateAllGates,
} from "./gates.ts";
export type {
  ExtendedGateId,
  GateCheckResult,
  GateEvaluationSummary,
  OpenBotCustomGateId,
  VitalGateId,
} from "./gates.ts";

export {
  collectSourceFiles,
  extractTsCodeGraph,
  stripCommentsPreservingLines,
} from "./ts-graph-extractor.ts";
export type {
  BarrelCycle,
  DeadExport,
  SymbolKind,
  TsCodeGraph,
  TsImportEdge,
  TsSymbolNode,
} from "./ts-graph-extractor.ts";

export {
  RulCodegraphClient,
  RuliteMcpError,
  queryRuliteVersion,
  resolveRuliteBinaryPath,
  scrubEnvironment,
  writeCodegraphReceipt,
} from "./rul-codegraph-client.ts";
export type {
  BlastRadiusHit,
  BlastRadiusReport,
  CodegraphReceipt,
  ReceiptPolicy,
  TsIngestResult,
} from "./rul-codegraph-client.ts";

export {
  computeWatchedTreeHash,
  createInitialManifest,
  defaultCommandRunner,
  detectRuntimeDrift,
  loadRuntimeManifest,
  runSelfRebuildLoop,
  saveRuntimeManifest,
} from "./self-rebuild-loop.ts";
export type {
  CommandResult,
  CommandRunner,
  DriftReason,
  DriftReport,
  GenerationStep,
  RuntimeManifest,
  RuntimeManifestStatus,
  SelfRebuildOptions,
  SelfRebuildReport,
} from "./self-rebuild-loop.ts";

export {
  DEEPSEEK_API_KEY_ENVS,
  DEEPSEEK_BASE_URL_ENV,
  DEEPSEEK_DEFAULT_BASE_URL,
  DEEPSEEK_DEFAULT_MODEL,
  DEEPSEEK_DEFAULT_MODEL_CHAIN,
  DEEPSEEK_DEFAULT_USER_ID,
  DEEPSEEK_MAX_OUTPUT_TOKENS,
  DEEPSEEK_MODEL_ENV,
  DEEPSEEK_PROVIDER_NAME,
  DEEPSEEK_USER_ID_ENV,
  DeepSeekFlashClient,
  DeepSeekFlashError,
  GEMINI_DEFAULT_BASE_URL,
  GEMINI_DEFAULT_MODEL,
  OPENROUTER_DEFAULT_BASE_URL,
  OPENROUTER_DEFAULT_MODEL,
  ReadCacheTracker,
  buildDynamicTurnCursor,
  buildStablePromptPrefix,
  isAllowedLlmBaseUrl,
  parsePromptCacheUsage,
  resolveDeepSeekFlashConfig,
  summarizeDeepSeekFlashReadiness,
} from "./deepseek-flash-client.ts";
export type {
  DeepSeekCompletionRequest,
  DeepSeekCompletionResponse,
  DeepSeekFlashConfig,
  DeepSeekFlashReadiness,
  PromptCacheUsage,
} from "./deepseek-flash-client.ts";

export {
  ALLOWED_PR_TARGET_REPOS,
  OPENBOT_PROTECTED_HUB_PREFIXES,
  SELF_MAINTAINER_REPO,
  SandboxedWorkspaceTools,
  buildDeliverablePrBody,
} from "./workspace-tools.ts";
export type {
  BuildAndTestOptions,
  CommandExecutionResult,
  CreateBranchCommitPrOptions,
  CreateBranchCommitPrResult,
  DiffSummary,
  FetchOpenIssuesOptions,
  OpenIssueItem,
  ShellCommandRunner,
  WorkspaceToolResult,
  WorkspaceToolsOptions,
} from "./workspace-tools.ts";

export {
  checkBiomeKnipHygieneGate,
  checkMultipassToolLoopGate,
  executeBoundedToolLoop,
  runOpenBotRebuildCycle,
  runOpenBotSelfCheck,
  tryBindOpenBotFork,
} from "./openbot-maintainer.ts";
export type {
  OpenBotForkBinding,
  OpenBotGateResult,
  OpenBotSelfCheckReport,
  OpenBotToolCall,
  ToolLoopResult,
} from "./openbot-maintainer.ts";

export {
  OPTIMIZER_CANONICAL_TOOLS,
  OPTIMIZER_STATIC_CONTEXT,
  OPTIMIZER_TOOL_SCHEMAS,
  SubtreeCooldownTracker,
  appendLesson,
  distillLesson,
  parseTurnPlan,
  redactText,
  runOptimizerAgent,
  runOptimizerWithRotation,
} from "./optimizer-agent.ts";
export type {
  OptimizerAction,
  OptimizerLesson,
  OptimizerRunOptions,
  OptimizerRunResult,
  OptimizerTarget,
  OptimizerToolSchema,
  OptimizerTurnPlan,
  RotationRunResult,
  TargetAttemptDiagnosis,
} from "./optimizer-agent.ts";

export { reviewForkPr } from "./fork-pr-reviewer.ts";
export type {
  ForkPrCandidate,
  ForkPrReviewDecision,
} from "./fork-pr-reviewer.ts";

export {
  OSM_MCP_TOOLS,
  OSM_MCP_TOOL_NAMES,
  handleMcpRequest,
  startStdioMcpServer,
} from "./osm-mcp-server.ts";
export type {
  JsonRpcRequest,
  JsonRpcResponse,
  McpServerOptions,
  McpToolSpec,
} from "./osm-mcp-server.ts";

export {
  MIN_V05_CACHE_HIT_PCT,
  MIN_V12_CI_CACHE_HIT_PCT,
  VITAL_DEFINITIONS,
  VITAL_LEVELS,
  WEIGHTED_AXES,
  buildOpenBotVitalsScorecard,
  evaluateVitalsRatchet,
  renderVitalsMarkdown,
  simulate40TurnKvPrefixCache,
} from "./vitals-ratchet.ts";
export type {
  GroupScore,
  RatchetVerdict,
  VitalDefinition,
  VitalLevelKey,
  VitalMeasurement,
  VitalsScorecard,
  WeightedAxisKey,
} from "./vitals-ratchet.ts";
