import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type {
  ProviderFetchContext,
  ProviderUsageResult,
  UsageWindow,
} from "../types.js";
import {
  expandHome,
  fetchJson,
  formatRelativeReset,
  HttpError,
  isRecord,
  normalizeTimestamp,
  readNumber,
  readString,
  remainingFractionToPercents,
  resolveBinary,
} from "../utils.js";

const CLOUDCODE_QUOTA_URLS = [
  "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
  "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
] as const;

const CLOUDCODE_MODELS_URL =
  "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";

function normalizeAntigravityWindowLabel(
  name: string | undefined,
  window: string | undefined,
  id: string,
): string {
  if (name) {
    return name.replace(/\s+Remaining$/i, "");
  }
  if (window === "5h") return "Five Hour Limit";
  if (window === "weekly") return "Weekly Limit";
  return id;
}

export function parseAgyUsagePayload(
  payload: unknown,
  nowMs: number,
): { windows: UsageWindow[]; note?: string } {
  const windows: UsageWindow[] = [];
  if (!isRecord(payload)) return { windows };

  const command = isRecord(payload.command) ? payload.command : undefined;
  const data = isRecord(command?.data) ? command.data : payload;
  const groups = Array.isArray(data.groups) ? data.groups : [];

  const modelNotes: string[] = [];

  for (const group of groups) {
    if (!isRecord(group)) continue;
    const groupName =
      readString(group, "name") ??
      readString(group, "displayName") ??
      "Antigravity";
    const groupDescription = readString(group, "description");
    if (groupDescription) {
      modelNotes.push(`${groupName}: ${groupDescription}`);
    }

    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const bucket of buckets) {
      if (!isRecord(bucket)) continue;
      const fraction =
        readNumber(bucket, "remaining_fraction") ??
        readNumber(bucket, "remainingFraction");
      if (fraction === undefined) continue;

      const id =
        readString(bucket, "id") ??
        readString(bucket, "bucketId") ??
        `${groupName}-${readString(bucket, "window") ?? "quota"}`;
      const windowKind = readString(bucket, "window");
      const label = normalizeAntigravityWindowLabel(
        readString(bucket, "name"),
        windowKind,
        id,
      );
      const resetsAt = normalizeTimestamp(
        readString(bucket, "reset_time") ?? readString(bucket, "resetTime"),
      );
      const { usedPercent, remainingPercent } =
        remainingFractionToPercents(fraction);

      windows.push({
        id,
        label,
        group: groupName,
        remainingPercent,
        usedPercent,
        limited: remainingPercent <= 0,
        resetsAt,
        resetsIn: formatRelativeReset(resetsAt, nowMs),
        detail: readString(bucket, "description"),
      });
    }
  }

  return {
    windows,
    note: modelNotes.length > 0 ? modelNotes.join(" | ") : undefined,
  };
}

export function parseFetchAvailableModelsPayload(
  payload: unknown,
  nowMs: number,
): UsageWindow[] {
  if (!isRecord(payload) || !isRecord(payload.models)) return [];
  const windows: UsageWindow[] = [];

  for (const [modelId, rawModel] of Object.entries(payload.models)) {
    if (!isRecord(rawModel) || !isRecord(rawModel.quotaInfo)) continue;
    const quota = rawModel.quotaInfo;
    const fraction = readNumber(quota, "remainingFraction");
    if (fraction === undefined) continue;

    const resetsAt = normalizeTimestamp(readString(quota, "resetTime"));
    const { usedPercent, remainingPercent } =
      remainingFractionToPercents(fraction);
    const label = readString(rawModel, "displayName") ?? modelId;

    windows.push({
      id: modelId,
      label,
      remainingPercent,
      usedPercent,
      limited: remainingPercent <= 0,
      resetsAt,
      resetsIn: formatRelativeReset(resetsAt, nowMs),
    });
  }

  return windows;
}

async function resolveFallbackAntigravityToken(
  ctx: ProviderFetchContext,
): Promise<{ accessToken: string; project?: string; source: string } | undefined> {
  for (const integrationId of ["antigravity", "google"]) {
    const cred = await ctx.resolveCredential(integrationId);
    if (cred?.type === "oauth" && cred.access) {
      return {
        accessToken: cred.access,
        project: readString(cred.metadata, "project"),
        source: `opencode:${integrationId}`,
      };
    }
  }

  const accountsPath = ctx.config.antigravityAccountsPath
    ? expandHome(ctx.config.antigravityAccountsPath)
    : path.join(homedir(), ".config", "opencode", "antigravity-accounts.json");

  try {
    const raw = await readFile(accountsPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && Array.isArray(parsed.accounts)) {
      const activeIndex = readNumber(parsed, "activeIndex") ?? 0;
      const candidate =
        parsed.accounts[activeIndex] ?? parsed.accounts[0];
      if (isRecord(candidate)) {
        const accessToken =
          readString(candidate, "accessToken") ??
          readString(candidate, "access_token") ??
          readString(candidate, "access");
        if (accessToken) {
          return {
            accessToken,
            project:
              readString(candidate, "projectId") ??
              readString(candidate, "managedProjectId"),
            source: "antigravity-accounts-file",
          };
        }
      }
    }
  } catch {
    // file does not exist
  }

  return undefined;
}

async function fetchViaCloudCodeFallback(
  ctx: ProviderFetchContext,
  nowMs: number,
  fetchedAt: string,
): Promise<ProviderUsageResult | undefined> {
  const token = await resolveFallbackAntigravityToken(ctx);
  if (!token) return undefined;

  const headers = {
    Authorization: `Bearer ${token.accessToken}`,
    "Content-Type": "application/json",
    "User-Agent": "antigravity",
  };
  const body = JSON.stringify(token.project ? { project: token.project } : {});

  let lastError: unknown;
  for (const url of CLOUDCODE_QUOTA_URLS) {
    try {
      const payload = await fetchJson(
        ctx.fetchImpl,
        url,
        { method: "POST", headers, body },
        { timeoutMs: ctx.config.timeoutMs, signal: ctx.signal },
      );
      const { windows, note } = parseAgyUsagePayload(payload, nowMs);
      if (windows.length > 0) {
        return {
          provider: "antigravity",
          displayName: "Antigravity",
          status: "ok",
          source: `${token.source}:retrieveUserQuotaSummary`,
          windows,
          note,
          fetchedAt,
        };
      }
    } catch (error) {
      lastError = error;
    }
  }

  // Secondary endpoint fallback: fetchAvailableModels
  try {
    const payload = await fetchJson(
      ctx.fetchImpl,
      CLOUDCODE_MODELS_URL,
      { method: "POST", headers, body },
      { timeoutMs: ctx.config.timeoutMs, signal: ctx.signal },
    );
    const windows = parseFetchAvailableModelsPayload(payload, nowMs);
    if (windows.length > 0) {
      return {
        provider: "antigravity",
        displayName: "Antigravity",
        status: "ok",
        source: `${token.source}:fetchAvailableModels`,
        windows,
        fetchedAt,
      };
    }
  } catch (error) {
    lastError = error;
  }

  if (lastError instanceof HttpError) {
    return {
      provider: "antigravity",
      displayName: "Antigravity",
      status: "error",
      source: token.source,
      windows: [],
      rateLimited: lastError.status === 429,
      error: `Antigravity Cloud Code API returned ${lastError.message}.`,
      fetchedAt,
    };
  }

  return {
    provider: "antigravity",
    displayName: "Antigravity",
    status: "error",
    source: token.source,
    windows: [],
    error:
      lastError instanceof Error
        ? lastError.message
        : "Failed to query Antigravity Cloud Code quota endpoints.",
    fetchedAt,
  };
}

export async function fetchAntigravityUsage(
  ctx: ProviderFetchContext,
): Promise<ProviderUsageResult> {
  const nowMs = ctx.now();
  const fetchedAt = new Date(nowMs).toISOString();
  const sourceMode = ctx.config.antigravitySource;

  if (sourceMode === "oauth") {
    const cloudCodeResult = await fetchViaCloudCodeFallback(
      ctx,
      nowMs,
      fetchedAt,
    );
    if (cloudCodeResult) return cloudCodeResult;
    return {
      provider: "antigravity",
      displayName: "Antigravity",
      status: "unconfigured",
      windows: [],
      note: "No Antigravity / Google OAuth credentials were found for Cloud Code API.",
      fetchedAt,
    };
  }

  // 1. Primary path: official `agy usage --json` CLI (matches antigravity-acp).
  const agyBinary = await resolveBinary(ctx.config.agyPath, "agy", [
    "~/.local/bin/agy",
    "/usr/local/bin/agy",
    "/opt/homebrew/bin/agy",
  ]);

  let agyError: Error | undefined;
  let agyNotFound = false;

  try {
    const { stdout } = await ctx.execFileImpl(agyBinary, ["usage", "--json"], {
      timeoutMs: ctx.config.timeoutMs,
      signal: ctx.signal,
    });
    const parsed: unknown = JSON.parse(stdout);
    const { windows, note } = parseAgyUsagePayload(parsed, nowMs);
    return {
      provider: "antigravity",
      displayName: "Antigravity",
      status: "ok",
      source: "agy-cli",
      windows,
      note,
      fetchedAt,
    };
  } catch (error) {
    const code =
      error instanceof Error
        ? (error as NodeJS.ErrnoException).code
        : undefined;
    if (code === "ENOENT") {
      agyNotFound = true;
    } else {
      agyError = error instanceof Error ? error : new Error(String(error));
    }
  }

  // 2. Opt-in fallback path ("auto"): direct Cloud Code API if Google/Antigravity OAuth token is configured.
  if (sourceMode === "auto") {
    const cloudCodeResult = await fetchViaCloudCodeFallback(
      ctx,
      nowMs,
      fetchedAt,
    );
    if (cloudCodeResult) {
      return cloudCodeResult;
    }
  }

  if (agyNotFound) {
    return {
      provider: "antigravity",
      displayName: "Antigravity",
      status: "unconfigured",
      windows: [],
      note:
        sourceMode === "cli"
          ? 'Antigravity CLI (`agy`) was not found. Install and authenticate `agy`, or set `antigravitySource: "oauth"` / `"auto"` to opt into Cloud Code HTTP.'
          : "Neither `agy` CLI nor Antigravity OAuth credentials were found.",
      fetchedAt,
    };
  }

  return {
    provider: "antigravity",
    displayName: "Antigravity",
    status: "error",
    source: "agy-cli",
    windows: [],
    error: agyError
      ? `Failed to run \`agy usage --json\`: ${agyError.message}`
      : "Failed to fetch Antigravity usage.",
    fetchedAt,
  };
}
