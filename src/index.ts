import { Plugin } from "@opencode/plugin";
import { runCodexAppServerRpc } from "./codex-rpc.js";
import { formatUsageReport } from "./format.js";
import { runClaudeUsagePty } from "./pty.js";
import { UsageService } from "./service.js";
import {
  ALL_PROVIDERS,
  type ProviderFetchContext,
  type ProviderId,
  type ResolvedCredential,
} from "./types.js";
import { defaultExecFile, isRecord, parsePluginConfig } from "./utils.js";

export const PLUGIN_ID = "opencode-plugin-usage";
export const TOOL_NAME = "provider_usage";

export type {
  ClaudePtyProbeFn,
  ClaudePtyProbeOptions,
  ClaudePtyProbeResult,
  CodexRpcFn,
  CodexRpcOptions,
  CodexRpcResult,
  ExtraQuotaInfo,
  PluginConfig,
  ProviderFetchContext,
  ProviderId,
  ProviderSourceMode,
  ProviderStatus,
  ProviderUsageResult,
  ResolvedCredential,
  UsageReport,
  UsageWindow,
} from "./types.js";
export { ALL_PROVIDERS } from "./types.js";
export { formatUsageReport } from "./format.js";
export { UsageService } from "./service.js";

function toResolvedCredential(value: unknown): ResolvedCredential | undefined {
  if (!isRecord(value)) return undefined;
  if (value.type === "oauth" && typeof value.access === "string") {
    return {
      type: "oauth",
      methodID:
        typeof value.methodID === "string" ? value.methodID : undefined,
      access: value.access,
      refresh: typeof value.refresh === "string" ? value.refresh : undefined,
      expires: typeof value.expires === "number" ? value.expires : undefined,
      metadata: isRecord(value.metadata) ? value.metadata : undefined,
    };
  }
  if (value.type === "key" && typeof value.key === "string") {
    return {
      type: "key",
      key: value.key,
      metadata: isRecord(value.metadata) ? value.metadata : undefined,
    };
  }
  if (value.type === "external" && typeof value.methodID === "string") {
    return {
      type: "external",
      methodID: value.methodID,
      metadata: isRecord(value.metadata) ? value.metadata : undefined,
    };
  }
  return undefined;
}

function parseProviderInput(raw: unknown): ProviderId | "all" {
  if (raw === undefined || raw === null || raw === "all") return "all";
  if (
    typeof raw === "string" &&
    (ALL_PROVIDERS as readonly string[]).includes(raw)
  ) {
    return raw as ProviderId;
  }
  throw new Error(
    `Invalid provider "${String(raw)}". Expected one of: all, ${ALL_PROVIDERS.join(", ")}.`,
  );
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const config = parsePluginConfig(ctx.options);
    const service = new UsageService();

    const resolveCredential = async (
      integrationId: string,
    ): Promise<ResolvedCredential | undefined> => {
      try {
        const connection = await ctx.integration.connection.active(integrationId);
        if (!connection) return undefined;
        const resolved = await ctx.integration.connection.resolve(connection);
        return toResolvedCredential(resolved);
      } catch {
        return undefined;
      }
    };

    const registration = await ctx.tool.transform((editor) => {
      editor.add({
        name: TOOL_NAME,
        description:
          "Check remaining usage quota and rate-limit windows across connected AI providers (Claude, OpenAI / ChatGPT Codex, Google Antigravity, and OpenCode Go). Returns remaining percentage, used percentage, and reset times per window.",
        input: {
          type: "object",
          properties: {
            provider: {
              type: "string",
              enum: ["all", ...ALL_PROVIDERS],
              description:
                'Provider to query: "all" (default), "claude", "openai", "antigravity", or "opencode-go".',
            },
            refresh: {
              type: "boolean",
              description:
                "Set true to bypass the short in-memory cache and fetch fresh data from provider endpoints. Defaults to false.",
            },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            fetchedAt: { type: "string" },
            providers: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  provider: { type: "string" },
                  displayName: { type: "string" },
                  status: { type: "string", enum: ["ok", "unconfigured", "error"] },
                  plan: { type: "string" },
                  source: { type: "string" },
                  windows: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        id: { type: "string" },
                        label: { type: "string" },
                        group: { type: "string" },
                        remainingPercent: { type: "number" },
                        usedPercent: { type: "number" },
                        limited: { type: "boolean" },
                        resetsAt: { type: "string" },
                        resetsIn: { type: "string" },
                        windowSeconds: { type: "number" },
                        detail: { type: "string" },
                      },
                      required: ["id", "label", "remainingPercent", "usedPercent"],
                    },
                  },
                  extras: { type: "array", items: { type: "object" } },
                  note: { type: "string" },
                  error: { type: "string" },
                  rateLimited: { type: "boolean" },
                  fetchedAt: { type: "string" },
                  cached: { type: "boolean" },
                  stale: { type: "boolean" },
                },
                required: ["provider", "displayName", "status", "windows", "fetchedAt"],
              },
            },
          },
          required: ["fetchedAt", "providers"],
        },
        options: {
          codemode: {
            pinned: true,
            idempotent: true,
          },
        },
        async execute(rawInput, toolCtx) {
          const input = isRecord(rawInput) ? rawInput : {};
          const provider = parseProviderInput(input.provider);
          const refresh = input.refresh === true;

          const fetchCtx: ProviderFetchContext = {
            config,
            signal: toolCtx.signal,
            now: () => Date.now(),
            resolveCredential,
            fetchImpl: globalThis.fetch,
            execFileImpl: defaultExecFile,
            claudePtyProbeImpl: runClaudeUsagePty,
            codexRpcImpl: runCodexAppServerRpc,
          };

          const report = await service.query(fetchCtx, { provider, refresh });
          const jsonOutput = JSON.parse(JSON.stringify(report)) as Record<
            string,
            unknown
          >;
          const okCount = report.providers.filter((p) => p.status === "ok").length;
          const errorCount = report.providers.filter(
            (p) => p.status === "error",
          ).length;

          return {
            content: formatUsageReport(report),
            output: jsonOutput,
            metadata: {
              provider,
              refresh,
              queried: report.providers.length,
              ok: okCount,
              errors: errorCount,
              fetchedAt: report.fetchedAt,
            },
          };
        },
      });
    });

    return async () => {
      service.clearCache();
      await registration.dispose();
    };
  },
});
