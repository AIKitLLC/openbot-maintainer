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

export const META_PROVIDER_NAME = "meta-model-api";
export const META_DEFAULT_BASE_URL = "https://api.meta.ai/v1";
export const META_DEFAULT_MODEL = "muse-ember-1.1";
export const META_DEFAULT_MODEL_CHAIN = ["muse-ember-1.1", "muse-ember-1.0"] as const;
export const META_API_KEY_ENVS = ["META_API_KEY", "MODEL_API_KEY"] as const;
export const META_MODELS_ENV = "OSM_META_MODELS";
export const META_MAX_OUTPUT_TOKENS = 262_144;

export const OPENROUTER_DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
export const OPENROUTER_DEFAULT_MODEL = "google/gemini-2.5-flash";
export const GEMINI_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
export const GEMINI_DEFAULT_MODEL = "gemini-2.5-flash";

export interface MetaMuseConfig {
  provider: string;
  baseUrl: string;
  defaultModel: string;
  modelChain: string[];
  apiKey: string | null;
  keyEnvSource: "META_API_KEY" | "MODEL_API_KEY" | null;
  maxOutputTokens: number;
  omitJsonObjectResponseFormat: true;
  openRouterApiKey: string | null;
  openRouterBaseUrl: string;
  openRouterModel: string;
  geminiApiKey: string | null;
  geminiBaseUrl: string;
  geminiModel: string;
}

export interface MetaMuseReadiness {
  provider: string;
  base_url: string;
  default_model: string;
  model_chain: string[];
  api_key_envs: string[];
  key_configured: boolean;
  key_env_source: "META_API_KEY" | "MODEL_API_KEY" | null;
  max_output_tokens: number;
  omit_json_object_response_format: true;
  fallback_providers: string[];
}

export interface MetaCompletionRequest {
  system: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
}

export interface MetaCompletionResponse {
  provider: string;
  model: string;
  text: string;
  status: number;
  attempts: number;
}

export class MetaMuseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetaMuseError";
  }
}

function nonBlank(env: NodeJS.ProcessEnv, name: string): string | null {
  const val = env[name];
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isAllowedMetaBaseUrl(rawUrl: string): boolean {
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

export function resolveMetaMuseConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides?: { baseUrl?: string; modelChain?: string[]; apiKey?: string },
): MetaMuseConfig {
  const rawBaseUrl = (
    overrides?.baseUrl ??
    nonBlank(env, "OSM_META_BASE_URL") ??
    META_DEFAULT_BASE_URL
  ).replace(/\/+$/, "");

  if (!isAllowedMetaBaseUrl(rawBaseUrl)) {
    throw new MetaMuseError(
      `Disallowed Meta Model API base URL '${rawBaseUrl}': must use https:// or loopback http://`,
    );
  }

  let keyEnvSource: MetaMuseConfig["keyEnvSource"] = null;
  let apiKey: string | null = null;
  if (overrides?.apiKey && overrides.apiKey.trim().length > 0) {
    apiKey = overrides.apiKey.trim();
    keyEnvSource = "META_API_KEY";
  } else {
    const primary = nonBlank(env, "META_API_KEY");
    const alias = nonBlank(env, "MODEL_API_KEY");
    if (primary) {
      apiKey = primary;
      keyEnvSource = "META_API_KEY";
    } else if (alias) {
      apiKey = alias;
      keyEnvSource = "MODEL_API_KEY";
    }
  }

  const modelsRaw =
    nonBlank(env, META_MODELS_ENV) ?? nonBlank(env, "OSM_META_MODEL") ?? "";
  const parsedChain = overrides?.modelChain
    ? overrides.modelChain.map((m) => m.trim()).filter(Boolean)
    : modelsRaw.length > 0
      ? modelsRaw
          .split(",")
          .map((m) => m.trim())
          .filter(Boolean)
      : [...META_DEFAULT_MODEL_CHAIN];
  const modelChain =
    parsedChain.length > 0 ? parsedChain : [META_DEFAULT_MODEL];

  const openRouterBaseUrl = (
    nonBlank(env, "OPENROUTER_BASE_URL") ?? OPENROUTER_DEFAULT_BASE_URL
  ).replace(/\/+$/, "");
  const geminiBaseUrl = (
    nonBlank(env, "GEMINI_OPENAI_BASE_URL") ?? GEMINI_DEFAULT_BASE_URL
  ).replace(/\/+$/, "");

  return {
    provider: META_PROVIDER_NAME,
    baseUrl: rawBaseUrl,
    defaultModel: modelChain[0],
    modelChain,
    apiKey,
    keyEnvSource,
    maxOutputTokens: META_MAX_OUTPUT_TOKENS,
    omitJsonObjectResponseFormat: true,
    openRouterApiKey: nonBlank(env, "OPENROUTER_API_KEY"),
    openRouterBaseUrl,
    openRouterModel: nonBlank(env, "OSM_OPENROUTER_MODEL") ?? OPENROUTER_DEFAULT_MODEL,
    geminiApiKey: nonBlank(env, "GEMINI_API_KEY"),
    geminiBaseUrl,
    geminiModel: nonBlank(env, "OSM_GEMINI_MODEL") ?? GEMINI_DEFAULT_MODEL,
  };
}

export function summarizeMetaMuseReadiness(
  env: NodeJS.ProcessEnv = process.env,
): MetaMuseReadiness {
  const cfg = resolveMetaMuseConfig(env);
  const fallbacks: string[] = [];
  if (cfg.openRouterApiKey) fallbacks.push("openrouter-free");
  if (cfg.geminiApiKey) fallbacks.push("google-gemini-free");
  return {
    provider: cfg.provider,
    base_url: cfg.baseUrl,
    default_model: cfg.defaultModel,
    model_chain: [...cfg.modelChain],
    api_key_envs: [...META_API_KEY_ENVS],
    key_configured: cfg.apiKey !== null,
    key_env_source: cfg.keyEnvSource,
    max_output_tokens: cfg.maxOutputTokens,
    omit_json_object_response_format: true,
    fallback_providers: fallbacks,
  };
}

interface ProviderAttempt {
  provider: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  maxTokens: number;
}

/**
 * OpenAI-compatible Meta Model API client (`muse-ember-1.1` -> `muse-ember-1.0` on
 * `https://api.meta.ai/v1`), with automatic OpenRouter and Gemini OpenAI-compat fallbacks.
 *
 * Wire contract:
 * - `POST <baseUrl>/chat/completions`
 * - `Authorization: Bearer <META_API_KEY | MODEL_API_KEY>`
 * - `max_tokens: 262144` (256K ceiling on Meta Muse)
 * - Strictly OMITS `response_format` (`json_object` unsupported on Meta Chat Completions)
 */
export class MetaMuseClient {
  private readonly config: MetaMuseConfig;
  private readonly timeoutMs: number;

  constructor(config: MetaMuseConfig, options?: { timeoutMs?: number }) {
    this.config = config;
    this.timeoutMs = Math.max(500, options?.timeoutMs ?? 60_000);
  }

  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    overrides?: { baseUrl?: string; modelChain?: string[]; apiKey?: string },
    options?: { timeoutMs?: number },
  ): MetaMuseClient {
    return new MetaMuseClient(resolveMetaMuseConfig(env, overrides), options);
  }

  getReadiness(): MetaMuseReadiness {
    const fallbacks: string[] = [];
    if (this.config.openRouterApiKey) fallbacks.push("openrouter-free");
    if (this.config.geminiApiKey) fallbacks.push("google-gemini-free");
    return {
      provider: this.config.provider,
      base_url: this.config.baseUrl,
      default_model: this.config.defaultModel,
      model_chain: [...this.config.modelChain],
      api_key_envs: [...META_API_KEY_ENVS],
      key_configured: this.config.apiKey !== null,
      key_env_source: this.config.keyEnvSource,
      max_output_tokens: this.config.maxOutputTokens,
      omit_json_object_response_format: true,
      fallback_providers: fallbacks,
    };
  }

  private buildAttemptChain(req: MetaCompletionRequest): ProviderAttempt[] {
    const chain: ProviderAttempt[] = [];
    if (this.config.apiKey) {
      for (const model of this.config.modelChain) {
        chain.push({
          provider: META_PROVIDER_NAME,
          baseUrl: this.config.baseUrl,
          model,
          apiKey: this.config.apiKey,
          maxTokens: req.maxTokens ?? this.config.maxOutputTokens,
        });
      }
    }
    if (this.config.openRouterApiKey && isAllowedMetaBaseUrl(this.config.openRouterBaseUrl)) {
      chain.push({
        provider: "openrouter-free",
        baseUrl: this.config.openRouterBaseUrl,
        model: this.config.openRouterModel,
        apiKey: this.config.openRouterApiKey,
        maxTokens: Math.min(req.maxTokens ?? 16_384, 32_768),
      });
    }
    if (this.config.geminiApiKey && isAllowedMetaBaseUrl(this.config.geminiBaseUrl)) {
      chain.push({
        provider: "google-gemini-free",
        baseUrl: this.config.geminiBaseUrl,
        model: this.config.geminiModel,
        apiKey: this.config.geminiApiKey,
        maxTokens: Math.min(req.maxTokens ?? 16_384, 32_768),
      });
    }
    return chain;
  }

  async complete(req: MetaCompletionRequest): Promise<MetaCompletionResponse> {
    const chain = this.buildAttemptChain(req);
    if (chain.length === 0) {
      throw new MetaMuseError(
        "No LLM API key configured (set META_API_KEY, MODEL_API_KEY, OPENROUTER_API_KEY, or GEMINI_API_KEY)",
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
      if (typeof req.temperature === "number") {
        body.temperature = req.temperature;
      }
      // Deliberately omit `response_format` across Meta Model API and compat endpoints.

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
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${target.provider}/${target.model}: ${msg.slice(0, 120)}`);
      }
    }

    throw new MetaMuseError(
      `LLM provider chain exhausted: ${errors.join("; ")}`,
    );
  }
}
