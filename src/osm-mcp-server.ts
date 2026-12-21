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

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import {
  EXTENDED_GATE_IDS,
  FORK_REPO,
  OPENBOT_CUSTOM_GATE_IDS,
  UPSTREAM_REPO,
  VITAL_GATE_IDS,
} from "./gates.ts";
import { runOpenBotRebuildCycle, runOpenBotSelfCheck } from "./openbot-maintainer.ts";
import { detectRuntimeDrift, loadRuntimeManifest } from "./self-rebuild-loop.ts";

const PROTOCOL_VERSION = "2024-11-05";

export const OSM_MCP_TOOL_NAMES = [
  "osm.list_pairs",
  "osm.detect_drift",
  "osm.run_dogfood_selfcheck",
  "osm.self_rebuild_rerun",
  "osm.cross_compare",
  "osm.query_lessons",
] as const;

export interface McpToolSpec {
  name: (typeof OSM_MCP_TOOL_NAMES)[number];
  description: string;
  inputSchema: Record<string, unknown>;
}

export const OSM_MCP_TOOLS: McpToolSpec[] = [
  {
    name: "osm.list_pairs",
    description:
      "Returns the registered openbot upstream/fork pair, 12 Vital + 2 Extended + 2 Custom Gates, and runtime-manifest.json state.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "osm.detect_drift",
    description: "Detects git HEAD / watched source-tree SHA-256 drift for OPENBOT_FORK_DIR.",
    inputSchema: {
      type: "object",
      properties: {
        forkDir: { type: "string", description: "Optional override for OPENBOT_FORK_DIR" },
        manifestPath: { type: "string", description: "Optional path to runtime-manifest.json" },
      },
    },
  },
  {
    name: "osm.run_dogfood_selfcheck",
    description: "Runs OpenBot self-host gates and live rul-codegraph MCP receipt verification.",
    inputSchema: {
      type: "object",
      properties: {
        forkDir: { type: "string" },
        receiptOut: { type: "string" },
      },
    },
  },
  {
    name: "osm.self_rebuild_rerun",
    description: "Runs autonomous gen N -> N+1 drift-detect, rebuild, gate check, and rollback loop.",
    inputSchema: {
      type: "object",
      properties: {
        forkDir: { type: "string" },
        manifestPath: { type: "string" },
        forceRebuild: { type: "boolean" },
      },
      required: ["forkDir"],
    },
  },
  {
    name: "osm.cross_compare",
    description:
      "Returns deterministic gate readiness summary and Guild feed metadata (TS+Py+Cross).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "osm.query_lessons",
    description: "Filters distilled lessons and bidirectional xref-index entries from triage-state.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        lessonsPath: { type: "string" },
      },
    },
  },
];

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

export interface McpServerOptions {
  repoRoot?: string;
  manifestPath?: string;
  lessonsPath?: string;
}

export async function handleMcpRequest(
  req: JsonRpcRequest,
  options?: McpServerOptions,
): Promise<JsonRpcResponse | null> {
  const id = req.id ?? null;
  if (req.method === "notifications/initialized") {
    return null;
  }
  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "openbot-maintainer-mcp", version: "0.1.0" },
        instructions:
          "Standalone OpenBot OSS Maintainer MCP server exposing 6 deterministic osm.* tools for openbot-hub/openbot <-> arcade-agent/openbot.",
      },
    };
  }
  if (req.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: OSM_MCP_TOOLS },
    };
  }
  if (req.method !== "tools/call") {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${String(req.method)}` },
    };
  }

  const toolName = String(req.params?.name ?? "");
  const args =
    req.params?.arguments && typeof req.params.arguments === "object"
      ? (req.params.arguments as Record<string, unknown>)
      : {};
  const repoRoot = path.resolve(options?.repoRoot ?? process.cwd());
  const defaultManifest =
    options?.manifestPath ?? path.join(repoRoot, "triage-state", "runtime-manifest.json");
  const defaultLessons =
    options?.lessonsPath ?? path.join(repoRoot, "triage-state", "lessons.json");

  try {
    let payload: Record<string, unknown>;
    switch (toolName) {
      case "osm.list_pairs": {
        const manifest = loadRuntimeManifest(defaultManifest, "openbot", "openbot-bun-runtime");
        payload = {
          pairs: [
            {
              id: "openbot",
              language: "typescript",
              lang_tag: "TS",
              upstream_repo: UPSTREAM_REPO,
              fork_repo: FORK_REPO,
              upstream_automation: false,
              guild: ["OSS/Agent-Harness Guild (TS+Py+Cross)"],
              vital_gates: [...VITAL_GATE_IDS],
              extended_gates: [...EXTENDED_GATE_IDS],
              custom_gates: [...OPENBOT_CUSTOM_GATE_IDS],
              runtime_manifest: manifest,
            },
          ],
        };
        break;
      }
      case "osm.detect_drift": {
        const forkDir = String(args.forkDir ?? process.env.OPENBOT_FORK_DIR ?? repoRoot);
        const manifestPath = String(args.manifestPath ?? defaultManifest);
        const manifest = loadRuntimeManifest(manifestPath, "openbot", "openbot-bun-runtime");
        const drift = detectRuntimeDrift(
          path.resolve(forkDir),
          ["src", "package.json", "bun.lock", "biome.json", "knip.config.ts"],
          manifest,
        );
        payload = { project: "openbot", drift };
        break;
      }
      case "osm.run_dogfood_selfcheck": {
        const report = await runOpenBotSelfCheck({
          mode: "selfcheck",
          forkDir: typeof args.forkDir === "string" ? args.forkDir : undefined,
          receiptOut: typeof args.receiptOut === "string" ? args.receiptOut : undefined,
        });
        payload = report as unknown as Record<string, unknown>;
        break;
      }
      case "osm.self_rebuild_rerun": {
        const forkDir = typeof args.forkDir === "string" ? args.forkDir.trim() : "";
        if (!forkDir) {
          throw new Error("forkDir is required for osm.self_rebuild_rerun");
        }
        const manifestPath = String(args.manifestPath ?? defaultManifest);
        const report = runOpenBotRebuildCycle({
          forkDir: path.resolve(forkDir),
          manifestPath: path.resolve(manifestPath),
          forceRebuild: Boolean(args.forceRebuild ?? false),
        });
        payload = report as unknown as Record<string, unknown>;
        break;
      }
      case "osm.cross_compare": {
        const manifest = loadRuntimeManifest(defaultManifest, "openbot", "openbot-bun-runtime");
        payload = {
          project: "openbot",
          lang_tag: "TS",
          guild_channel: "OSS/Agent-Harness Guild (TS+Py+Cross)",
          vital_gate_count: VITAL_GATE_IDS.length,
          extended_gate_count: EXTENDED_GATE_IDS.length,
          custom_gate_count: OPENBOT_CUSTOM_GATE_IDS.length,
          runtime_generation: manifest.generation,
          runtime_status: manifest.status,
          upstream_automation: false,
        };
        break;
      }
      case "osm.query_lessons": {
        const lessonsPath = String(args.lessonsPath ?? defaultLessons);
        const q = String(args.query ?? "").trim().toLowerCase();
        let lessons: Array<Record<string, unknown>> = [];
        if (fs.existsSync(lessonsPath)) {
          const parsed = JSON.parse(fs.readFileSync(lessonsPath, "utf8")) as unknown;
          if (Array.isArray(parsed)) {
            lessons = parsed as Array<Record<string, unknown>>;
          }
        }
        const filtered = q
          ? lessons.filter((l) => JSON.stringify(l).toLowerCase().includes(q))
          : lessons;
        payload = { project: "openbot", count: filtered.length, lessons: filtered };
        break;
      }
      default:
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: `Unknown tool: ${toolName}` }],
          },
        };
    }

    return {
      jsonrpc: "2.0",
      id,
      result: {
        isError: false,
        structuredContent: payload,
        content: [{ type: "text", text: JSON.stringify(payload) }],
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      jsonrpc: "2.0",
      id,
      result: {
        isError: true,
        content: [{ type: "text", text: msg }],
      },
    };
  }
}

export function startStdioMcpServer(options?: McpServerOptions): void {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
      );
      return;
    }
    void handleMcpRequest(parsed, options).then((res) => {
      if (res) {
        process.stdout.write(`${JSON.stringify(res)}\n`);
      }
    });
  });
}

if (import.meta.url === pathToFileURL(path.resolve(process.argv[1] ?? "")).href) {
  startStdioMcpServer();
}
