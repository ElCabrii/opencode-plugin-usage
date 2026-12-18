import type {
  ExtraQuotaInfo,
  ProviderFetchContext,
  ProviderUsageResult,
  UsageWindow,
} from "../types.js";
import {
  fetchJson,
  formatRelativeReset,
  HttpError,
  isRecord,
  normalizeTimestamp,
  readBoolean,
  readNumber,
  readString,
  resolveBinary,
  usedToRemaining,
} from "../utils.js";

const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";

const GO_WINDOW_LABELS: Readonly<Record<string, string>> = {
  rolling: "5-hour rolling",
  weekly: "Weekly",
  monthly: "Monthly",
};

function parseGoMeters(
  metersObj: Record<string, unknown>,
  nowMs: number,
): UsageWindow[] {
  const windows: UsageWindow[] = [];

  for (const key of ["rolling", "weekly", "monthly"]) {
    const meter = metersObj[key];
    if (!isRecord(meter)) continue;
    const percentRaw = readNumber(meter, "percent");
    if (percentRaw === undefined) continue;

    // Normalize both 0..100 percentages and occasional 0..1 fractions?
    // OpenCode Go returns 0..100 integers/floats (e.g. 0, 28, 32).
    const { usedPercent, remainingPercent } = usedToRemaining(percentRaw);
    const limited =
      readBoolean(meter, "limited") ??
      (readString(meter, "status")?.toLowerCase() === "limited" ||
        remainingPercent <= 0);
    const resetsAt = normalizeTimestamp(
      readNumber(meter, "resetsAt") ??
        readString(meter, "resetsAt") ??
        readNumber(meter, "resets_at") ??
        readString(meter, "resets_at"),
    );

    windows.push({
      id: key,
      label: GO_WINDOW_LABELS[key] ?? key,
      remainingPercent,
      usedPercent,
      limited,
      resetsAt,
      resetsIn: formatRelativeReset(resetsAt, nowMs),
    });
  }

  return windows;
}

export function parseOpenCodeServerUsagePayload(
  payload: unknown,
  nowMs: number,
): {
  plan?: string;
  windows: UsageWindow[];
  extras: ExtraQuotaInfo[];
  note?: string;
} {
  const windows: UsageWindow[] = [];
  const extras: ExtraQuotaInfo[] = [];

  if (!isRecord(payload)) return { windows, extras };
  const data = isRecord(payload.data) ? payload.data : payload;

  const workspace = isRecord(data.workspace) ? data.workspace : undefined;
  const workspaceName = readString(workspace, "name");
  const plan = workspaceName ? `Workspace: ${workspaceName}` : undefined;

  if (isRecord(data.go)) {
    windows.push(...parseGoMeters(data.go, nowMs));
  }

  if (Array.isArray(data.budgets)) {
    for (const budget of data.budgets) {
      if (!isRecord(budget)) continue;
      const limit = readNumber(budget, "limit");
      const spent = readNumber(budget, "spent");
      const scope = readString(budget, "scope");
      const per = readString(budget, "per");
      const resetsAt = normalizeTimestamp(
        readNumber(budget, "resetsAt") ?? readString(budget, "resetsAt"),
      );
      const utilizationPercent =
        limit && limit > 0 && spent !== undefined
          ? Math.round((spent / limit) * 1000) / 10
          : undefined;

      extras.push({
        label: `Budget (${scope ?? "workspace"}/${per ?? "set"})`,
        used: spent !== undefined ? `$${spent.toFixed(2)}` : undefined,
        limit: limit !== undefined ? `$${limit.toFixed(2)}` : undefined,
        utilizationPercent,
        resetsAt,
      });
    }
  }

  let note: string | undefined;
  if (windows.length === 0 && extras.length === 0) {
    note =
      "Connected to OpenCode workspace, but no active OpenCode Go subscription or spend budgets were reported.";
  }

  return { plan, windows, extras, note };
}

export function parseOpenCodeZenUsagePayload(
  payload: unknown,
  nowMs: number,
): UsageWindow[] {
  if (!isRecord(payload)) return [];
  const usage = isRecord(payload.usage) ? payload.usage : payload;
  return parseGoMeters(usage, nowMs);
}

async function fetchViaOpenCodeCli(
  ctx: ProviderFetchContext,
  nowMs: number,
  fetchedAt: string,
): Promise<ProviderUsageResult | undefined> {
  const opencodeBin = await resolveBinary(ctx.config.opencodePath, "opencode", [
    "~/.opencode/bin/opencode",
    "~/.local/bin/opencode",
    "/usr/local/bin/opencode",
    "/opt/homebrew/bin/opencode",
  ]);

  try {
    const { stdout } = await ctx.execFileImpl(
      opencodeBin,
      ["api", "experimental.usage.limits"],
      { timeoutMs: ctx.config.timeoutMs, signal: ctx.signal },
    );
    const parsed: unknown = JSON.parse(stdout);
    const { plan, windows, extras, note } = parseOpenCodeServerUsagePayload(
      parsed,
      nowMs,
    );
    return {
      provider: "opencode-go",
      displayName: "OpenCode Go",
      status: "ok",
      plan,
      source: "opencode-api:experimental.usage.limits",
      windows,
      extras: extras.length > 0 ? extras : undefined,
      note,
      fetchedAt,
    };
  } catch {
    return undefined;
  }
}

async function resolveOpenCodeApiKey(
  ctx: ProviderFetchContext,
): Promise<{ token: string; source: string } | undefined> {
  for (const integrationId of ["opencode-go", "opencode"]) {
    const cred = await ctx.resolveCredential(integrationId);
    if (cred?.type === "key" && cred.key) {
      return { token: cred.key, source: `opencode:${integrationId}:key` };
    }
    if (cred?.type === "oauth" && cred.access) {
      return { token: cred.access, source: `opencode:${integrationId}:oauth` };
    }
  }
  const envKey = process.env.OPENCODE_API_KEY;
  if (envKey) {
    return { token: envKey, source: "env:OPENCODE_API_KEY" };
  }
  return undefined;
}

export async function fetchOpenCodeGoUsage(
  ctx: ProviderFetchContext,
): Promise<ProviderUsageResult> {
  const nowMs = ctx.now();
  const fetchedAt = new Date(nowMs).toISOString();

  // Check if an explicit `opencode-go` API key is configured; if so, query the direct endpoint first.
  const goKeyCred = await ctx.resolveCredential("opencode-go");
  const hasExplicitGoKey = goKeyCred?.type === "key" && Boolean(goKeyCred.key);

  if (!hasExplicitGoKey) {
    // 1. Primary path for OpenCode v2 accounts: query OpenCode's official usage limits API.
    const cliResult = await fetchViaOpenCodeCli(ctx, nowMs, fetchedAt);
    if (cliResult) return cliResult;
  }

  // 2. Direct HTTP endpoint using API key or OAuth token.
  const tokenInfo = await resolveOpenCodeApiKey(ctx);
  if (!tokenInfo) {
    return {
      provider: "opencode-go",
      displayName: "OpenCode Go",
      status: "unconfigured",
      windows: [],
      note: "No OpenCode / OpenCode Go credentials found and OpenCode usage limits API is unavailable. Connect OpenCode via `opencode auth login`.",
      fetchedAt,
    };
  }

  try {
    const payload = await fetchJson(
      ctx.fetchImpl,
      OPENCODE_GO_USAGE_URL,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${tokenInfo.token}`,
          Accept: "application/json",
        },
      },
      { timeoutMs: ctx.config.timeoutMs, signal: ctx.signal },
    );
    const windows = parseOpenCodeZenUsagePayload(payload, nowMs);
    return {
      provider: "opencode-go",
      displayName: "OpenCode Go",
      status: "ok",
      source: `${tokenInfo.source}:zen-go-usage`,
      windows,
      fetchedAt,
    };
  } catch (error) {
    // If direct key path failed and we didn't try the CLI yet, try CLI as fallback.
    if (hasExplicitGoKey) {
      const cliFallback = await fetchViaOpenCodeCli(ctx, nowMs, fetchedAt);
      if (cliFallback) return cliFallback;
    }

    if (error instanceof HttpError) {
      return {
        provider: "opencode-go",
        displayName: "OpenCode Go",
        status: "error",
        source: tokenInfo.source,
        windows: [],
        rateLimited: error.status === 429,
        error: `OpenCode Go usage API returned ${error.message}.`,
        fetchedAt,
      };
    }

    return {
      provider: "opencode-go",
      displayName: "OpenCode Go",
      status: "error",
      source: tokenInfo.source,
      windows: [],
      error: error instanceof Error ? error.message : String(error),
      fetchedAt,
    };
  }
}
