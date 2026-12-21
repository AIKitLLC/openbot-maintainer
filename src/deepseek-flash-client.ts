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

import crypto from "node:crypto";

export const DEEPSEEK_PROVIDER_NAME = "deepseek";
export const DEEPSEEK_DEFAULT_BASE_URL = "https://api.deepseek.com/v1";
export const DEEPSEEK_DEFAULT_MODEL = "deepseek-flash";
export const DEEPSEEK_DEFAULT_MODEL_CHAIN = ["deepseek-flash"] as const;
export const DEEPSEEK_DEFAULT_USER_ID = "osm-openbot";
export const DEEPSEEK_API_KEY_ENVS = ["DEEPSEEK_API_KEY"] as const;
export const DEEPSEEK_MODEL_ENV = "DEEPSEEK_MODEL";
export const DEEPSEEK_BASE_URL_ENV = "DEEPSEEK_BASE_URL";
export const DEEPSEEK_USER_ID_ENV = "DEEPSEEK_USER_ID";
export const DEEPSEEK_MAX_OUTPUT_TOKENS = 65_536;

export const OPENROUTER_DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
export const OPENROUTER_DEFAULT_MODEL = "google/gemini-2.5-flash";
export const GEMINI_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
export const GEMINI_DEFAULT_MODEL = "gemini-2.5-flash";

export interface PromptCacheUsage {
  promptTokens: number;
  completionTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  cacheHitRatePct: number;
}

export interface DeepSeekFlashConfig {
  provider: string;
  baseUrl: string;
  defaultModel: string;
  modelChain: string[];
  userId: string;
  apiKey: string | null;
  keyEnvSource: "DEEPSEEK_API_KEY" | null;
  maxOutputTokens: number;
  openRouterApiKey: string | null;
  openRouterBaseUrl: string;
  openRouterModel: string;
  geminiApiKey: string | null;
  geminiBaseUrl: string;
  geminiModel: string;
}

export interface DeepSeekFlashReadiness {
  provider: string;
  base_url: string;
  default_model: string;
  model_chain: string[];
  user_id: string;
  api_key_envs: string[];
  key_configured: boolean;
  key_env_source: "DEEPSEEK_API_KEY" | null;
  max_output_tokens: number;
  fallback_providers: string[];
}

export interface DeepSeekCompletionRequest {
  system: string;
  user: string;
  userId?: string;
  maxTokens?: number;
  temperature?: number;
}

export interface DeepSeekCompletionResponse {
  provider: string;
  model: string;
  text: string;
  status: number;
  attempts: number;
  usage: PromptCacheUsage | null;
}

export class DeepSeekFlashError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeepSeekFlashError";
  }
}

function nonBlank(env: NodeJS.ProcessEnv, name: string): string | null {
  const val = env[name];
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isAllowedLlmBaseUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]" ||
      parsed.hostname === "::1"
    );
  }
  return false;
}

/**
 * Parses OpenAI-compatible & DeepSeek KV-cache usage counters from a `/chat/completions` response.
 */
export function parsePromptCacheUsage(rawUsage: unknown): PromptCacheUsage | null {
  if (!rawUsage || typeof rawUsage !== "object") return null;
  const u = rawUsage as Record<string, unknown>;
  const details =
    u.prompt_tokens_details && typeof u.prompt_tokens_details === "object"
      ? (u.prompt_tokens_details as Record<string, unknown>)
      : null;

  const promptTokens = Number(u.prompt_tokens ?? 0) || 0;
  const completionTokens = Number(u.completion_tokens ?? 0) || 0;
  const explicitHit =
    typeof u.prompt_cache_hit_tokens === "number"
      ? u.prompt_cache_hit_tokens
      : typeof details?.cached_tokens === "number"
        ? details.cached_tokens
        : 0;
  const cacheHitTokens = Math.max(0, Math.round(explicitHit));
  const explicitMiss =
    typeof u.prompt_cache_miss_tokens === "number"
      ? u.prompt_cache_miss_tokens
      : Math.max(0, promptTokens - cacheHitTokens);
  const cacheMissTokens = Math.max(0, Math.round(explicitMiss));
  const denom = promptTokens > 0 ? promptTokens : cacheHitTokens + cacheMissTokens;
  const cacheHitRatePct =
    denom > 0 ? Math.round((cacheHitTokens / denom) * 10_000) / 100 : 0;

  return {
    promptTokens: denom,
    completionTokens,
    cacheHitTokens,
    cacheMissTokens,
    cacheHitRatePct,
  };
}

/**
 * Builds an immutable static prompt prefix so DeepSeek KV-prefix caching achieves >= 95% hits
 * across multi-turn optimizer sessions. Never embed turn counters or timestamps here.
 */
export function buildStablePromptPrefix(input: {
  taskId: string;
  modulePrefix: string;
  goal: string;
  systemInstructions?: string;
}): string {
  const parts = [
    `TASK_ID: ${input.taskId}`,
    `MODULE: ${input.modulePrefix}`,
    `GOAL: ${input.goal}`,
  ];
  if (input.systemInstructions && input.systemInstructions.trim().length > 0) {
    parts.push(`STATIC_RULES:\n${input.systemInstructions.trim()}`);
  }
  return parts.join("\n\n");
}

/**
 * Single-line dynamic turn cursor placed strictly at the tail of the prompt.
 */
export function buildDynamicTurnCursor(turn: number, maxTurns: number, blastRadiusVerified: boolean): string {
  return `TURN_CURSOR: ${turn}/${maxTurns} br=${blastRadiusVerified ? 1 : 0}`;
}

/**
 * Tracks unchanged file reads across turns and replaces repeated reads with a compact
 * `[cache-ref: <path> unchanged since Turn K]` marker to preserve KV-prefix stability and tokens.
 */
export class ReadCacheTracker {
  private readonly seen = new Map<string, { hash: string; turn: number }>();

  recordOrRef(filePath: string, content: string, turn: number): { deduplicated: boolean; text: string } {
    const key = filePath.trim().replace(/^\/+/, "");
    const hash = crypto.createHash("sha256").update(content).digest("hex").slice(0, 16);
    const prev = this.seen.get(key);
    if (prev && prev.hash === hash) {
      return {
        deduplicated: true,
        text: `[cache-ref: ${key} unchanged since Turn ${prev.turn}]`,
      };
    }
    this.seen.set(key, { hash, turn });
    return { deduplicated: false, text: content };
  }

  invalidate(filePath: string): void {
    const key = filePath.trim().replace(/^\/+/, "");
    this.seen.delete(key);
  }
}

export function resolveDeepSeekFlashConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides?: { baseUrl?: string; modelChain?: string[]; apiKey?: string; userId?: string },
): DeepSeekFlashConfig {
  const rawBaseUrl = (
    overrides?.baseUrl ??
    nonBlank(env, DEEPSEEK_BASE_URL_ENV) ??
    nonBlank(env, "OSM_DEEPSEEK_BASE_URL") ??
    DEEPSEEK_DEFAULT_BASE_URL
  ).replace(/\/+$/, "");

  if (!isAllowedLlmBaseUrl(rawBaseUrl)) {
    throw new DeepSeekFlashError(
      `Disallowed DeepSeek API base URL '${rawBaseUrl}': must use https:// or loopback http://`,
    );
  }

  let keyEnvSource: DeepSeekFlashConfig["keyEnvSource"] = null;
  let apiKey: string | null = null;
  if (overrides?.apiKey && overrides.apiKey.trim().length > 0) {
    apiKey = overrides.apiKey.trim();
    keyEnvSource = "DEEPSEEK_API_KEY";
  } else {
    const primary = nonBlank(env, "DEEPSEEK_API_KEY");
    if (primary) {
      apiKey = primary;
      keyEnvSource = "DEEPSEEK_API_KEY";
    }
  }

  const modelsRaw =
    nonBlank(env, DEEPSEEK_MODEL_ENV) ?? nonBlank(env, "OSM_DEEPSEEK_MODEL") ?? "";
  const parsedChain = overrides?.modelChain
    ? overrides.modelChain.map((m) => m.trim()).filter(Boolean)
    : modelsRaw.length > 0
      ? modelsRaw
          .split(",")
          .map((m) => m.trim())
          .filter(Boolean)
      : [...DEEPSEEK_DEFAULT_MODEL_CHAIN];
  const modelChain =
    parsedChain.length > 0 ? parsedChain : [DEEPSEEK_DEFAULT_MODEL];

  const userId =
    overrides?.userId?.trim() ||
    nonBlank(env, DEEPSEEK_USER_ID_ENV) ||
    DEEPSEEK_DEFAULT_USER_ID;

  const openRouterBaseUrl = (
    nonBlank(env, "OPENROUTER_BASE_URL") ?? OPENROUTER_DEFAULT_BASE_URL
  ).replace(/\/+$/, "");
  const geminiBaseUrl = (
    nonBlank(env, "GEMINI_OPENAI_BASE_URL") ?? GEMINI_DEFAULT_BASE_URL
  ).replace(/\/+$/, "");

  return {
    provider: DEEPSEEK_PROVIDER_NAME,
    baseUrl: rawBaseUrl,
    defaultModel: modelChain[0],
    modelChain,
    userId,
    apiKey,
    keyEnvSource,
    maxOutputTokens: DEEPSEEK_MAX_OUTPUT_TOKENS,
    openRouterApiKey: nonBlank(env, "OPENROUTER_API_KEY"),
    openRouterBaseUrl,
    openRouterModel: nonBlank(env, "OSM_OPENROUTER_MODEL") ?? OPENROUTER_DEFAULT_MODEL,
    geminiApiKey: nonBlank(env, "GEMINI_API_KEY"),
    geminiBaseUrl,
    geminiModel: nonBlank(env, "OSM_GEMINI_MODEL") ?? GEMINI_DEFAULT_MODEL,
  };
}

export function summarizeDeepSeekFlashReadiness(
  env: NodeJS.ProcessEnv = process.env,
): DeepSeekFlashReadiness {
  const cfg = resolveDeepSeekFlashConfig(env);
  const fallbacks: string[] = [];
  if (cfg.openRouterApiKey) fallbacks.push("openrouter-free");
  if (cfg.geminiApiKey) fallbacks.push("google-gemini-free");
  return {
    provider: cfg.provider,
    base_url: cfg.baseUrl,
    default_model: cfg.defaultModel,
    model_chain: [...cfg.modelChain],
    user_id: cfg.userId,
    api_key_envs: [...DEEPSEEK_API_KEY_ENVS],
    key_configured: cfg.apiKey !== null,
    key_env_source: cfg.keyEnvSource,
    max_output_tokens: cfg.maxOutputTokens,
    fallback_providers: fallbacks,
  };
}

interface ProviderAttempt {
  provider: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  maxTokens: number;
  includeUserId: boolean;
}

/**
 * OpenAI-compatible DeepSeek Flash client (`deepseek-flash` on `https://api.deepseek.com/v1`),
 * with sticky `"user_id": "osm-openbot"` KV-cache routing, prompt-cache usage parsing, and
 * automatic OpenRouter and Gemini OpenAI-compat fallbacks.
 */
export class DeepSeekFlashClient {
  private readonly config: DeepSeekFlashConfig;
  private readonly timeoutMs: number;

  constructor(config: DeepSeekFlashConfig, options?: { timeoutMs?: number }) {
    this.config = config;
    this.timeoutMs = Math.max(500, options?.timeoutMs ?? 60_000);
  }

  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    overrides?: { baseUrl?: string; modelChain?: string[]; apiKey?: string; userId?: string },
    options?: { timeoutMs?: number },
  ): DeepSeekFlashClient {
    return new DeepSeekFlashClient(resolveDeepSeekFlashConfig(env, overrides), options);
  }

  getReadiness(): DeepSeekFlashReadiness {
    const fallbacks: string[] = [];
    if (this.config.openRouterApiKey) fallbacks.push("openrouter-free");
    if (this.config.geminiApiKey) fallbacks.push("google-gemini-free");
    return {
      provider: this.config.provider,
      base_url: this.config.baseUrl,
      default_model: this.config.defaultModel,
      model_chain: [...this.config.modelChain],
      user_id: this.config.userId,
      api_key_envs: [...DEEPSEEK_API_KEY_ENVS],
      key_configured: this.config.apiKey !== null,
      key_env_source: this.config.keyEnvSource,
      max_output_tokens: this.config.maxOutputTokens,
      fallback_providers: fallbacks,
    };
  }

  private buildAttemptChain(req: DeepSeekCompletionRequest): ProviderAttempt[] {
    const chain: ProviderAttempt[] = [];
    if (this.config.apiKey) {
      for (const model of this.config.modelChain) {
        chain.push({
          provider: DEEPSEEK_PROVIDER_NAME,
          baseUrl: this.config.baseUrl,
          model,
          apiKey: this.config.apiKey,
          maxTokens: req.maxTokens ?? this.config.maxOutputTokens,
          includeUserId: true,
        });
      }
    }
    if (this.config.openRouterApiKey && isAllowedLlmBaseUrl(this.config.openRouterBaseUrl)) {
      chain.push({
        provider: "openrouter-free",
        baseUrl: this.config.openRouterBaseUrl,
        model: this.config.openRouterModel,
        apiKey: this.config.openRouterApiKey,
        maxTokens: Math.min(req.maxTokens ?? 16_384, 32_768),
        includeUserId: false,
      });
    }
    if (this.config.geminiApiKey && isAllowedLlmBaseUrl(this.config.geminiBaseUrl)) {
      chain.push({
        provider: "google-gemini-free",
        baseUrl: this.config.geminiBaseUrl,
        model: this.config.geminiModel,
        apiKey: this.config.geminiApiKey,
        maxTokens: Math.min(req.maxTokens ?? 16_384, 32_768),
        includeUserId: false,
      });
    }
    return chain;
  }

  async complete(req: DeepSeekCompletionRequest): Promise<DeepSeekCompletionResponse> {
    const chain = this.buildAttemptChain(req);
    if (chain.length === 0) {
      throw new DeepSeekFlashError(
        "No LLM API key configured (set DEEPSEEK_API_KEY, OPENROUTER_API_KEY, or GEMINI_API_KEY)",
      );
    }

    const errors: string[] = [];
    let attempts = 0;

    for (const target of chain) {
      attempts += 1;
      const endpoint = `${target.baseUrl}/chat/completions`;
      const body: Record<string, unknown> = {
        model: target.model,
        messages: [
          { role: "system", content: req.system },
          { role: "user", content: req.user },
        ],
        max_tokens: target.maxTokens,
      };
      if (target.includeUserId) {
        body.user_id = req.userId ?? this.config.userId;
      }
      if (typeof req.temperature === "number") {
        body.temperature = req.temperature;
      }

      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${target.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) {
          errors.push(`${target.provider}/${target.model}: HTTP ${res.status}`);
          continue;
        }
        const json = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
          usage?: unknown;
        };
        const content = json.choices?.[0]?.message?.content;
        if (typeof content !== "string" || content.length === 0) {
          errors.push(`${target.provider}/${target.model}: empty message content`);
          continue;
        }
        return {
          provider: target.provider,
          model: target.model,
          text: content,
          status: res.status,
          attempts,
          usage: parsePromptCacheUsage(json.usage),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${target.provider}/${target.model}: ${msg.slice(0, 120)}`);
      }
    }

    throw new DeepSeekFlashError(
      `LLM provider chain exhausted: ${errors.join("; ")}`,
    );
  }
}
