import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { CodexRpcError, runCodexAppServerRpc } from "../codex-rpc.js";
import type {
  ExtraQuotaInfo,
  ProviderFetchContext,
  ProviderUsageResult,
  UsageWindow,
} from "../types.js";
import {
  decodeJwtPayload,
  expandHome,
  fetchJson,
  formatRelativeReset,
  formatWindowDuration,
  HttpError,
  isRecord,
  normalizeTimestamp,
  readBoolean,
  readNumber,
  readString,
  resolveBinary,
  usedToRemaining,
} from "../utils.js";

const OPENAI_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const OPENAI_USER_AGENT = "codex-cli/0.1.0";

const CODEX_BINARY_CANDIDATES = [
  "~/.local/bin/codex",
  "/usr/local/bin/codex",
  "/opt/homebrew/bin/codex",
] as const;

const PLAN_LABELS: Readonly<Record<string, string>> = {
  pro: "Pro",
  prolite: "Pro Lite",
  pro_lite: "Pro Lite",
  "pro-lite": "Pro Lite",
  plus: "Plus",
  team: "Team",
  enterprise: "Enterprise",
  edu: "Edu",
  free: "Free",
  go: "Go",
  business: "Business",
};

interface OpenAIAuth {
  readonly accessToken: string;
  readonly accountId?: string;
  readonly source: string;
  readonly methodID?: string;
}

export function formatCodexPlanName(
  rawPlan: string | undefined,
): string | undefined {
  if (!rawPlan) return undefined;
  const trimmed = rawPlan.trim();
  if (!trimmed) return undefined;
  const mapped = PLAN_LABELS[trimmed.toLowerCase()];
  if (mapped) return mapped;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function parseRpcWindow(
  raw: unknown,
  id: string,
  fallbackLabel: string,
  nowMs: number,
  group?: string,
): UsageWindow | undefined {
  if (!isRecord(raw)) return undefined;
  const usedRaw =
    readNumber(raw, "usedPercent") ?? readNumber(raw, "used_percent");
  if (usedRaw === undefined) return undefined;

  const durationMins =
    readNumber(raw, "windowDurationMins") ??
    readNumber(raw, "window_duration_mins");
  const windowSeconds =
    durationMins !== undefined && durationMins > 0
      ? Math.round(durationMins * 60)
      : readNumber(raw, "limit_window_seconds");

  const resetRaw =
    readNumber(raw, "resetsAt") ??
    readString(raw, "resetsAt") ??
    readNumber(raw, "reset_at") ??
    readString(raw, "reset_at");
  const resetsAt = normalizeTimestamp(resetRaw);

  const { usedPercent, remainingPercent } = usedToRemaining(usedRaw);
  const label = windowSeconds
    ? formatWindowDuration(windowSeconds)
    : fallbackLabel;

  return {
    id,
    label,
    group,
    remainingPercent,
    usedPercent,
    limited: remainingPercent <= 0,
    resetsAt,
    resetsIn: formatRelativeReset(resetsAt, nowMs),
    windowSeconds,
  };
}

function parseRpcCredits(raw: unknown): ExtraQuotaInfo | undefined {
  if (!isRecord(raw)) return undefined;
  const hasCredits =
    readBoolean(raw, "hasCredits") ?? readBoolean(raw, "has_credits");
  const unlimited = readBoolean(raw, "unlimited");
  const balanceRaw = raw.balance;
  const balance =
    typeof balanceRaw === "number"
      ? String(balanceRaw)
      : typeof balanceRaw === "string" && balanceRaw.length > 0
        ? balanceRaw
        : undefined;

  if (hasCredits || unlimited || balance !== undefined) {
    return {
      label: "Credits",
      enabled: hasCredits,
      unlimited,
      balance,
    };
  }
  return undefined;
}

function extractPlanFromAccount(accountPayload: unknown): {
  plan?: string;
  authType?: string;
  loggedOut?: boolean;
} {
  if (!isRecord(accountPayload)) return {};
  const account = isRecord(accountPayload.account)
    ? accountPayload.account
    : accountPayload.account === null
      ? null
      : undefined;

  if (account === null) {
    return { loggedOut: true };
  }

  const target = account ?? accountPayload;
  const authType =
    readString(target, "type") ?? readString(accountPayload, "authMode");
  const rawPlan =
    readString(target, "planType") ??
    readString(target, "plan_type") ??
    readString(accountPayload, "planType") ??
    readString(accountPayload, "plan_type");

  return {
    plan: formatCodexPlanName(rawPlan),
    authType,
  };
}

/**
 * Parses Codex `app-server` `account/rateLimits/read` (and optional `account/read`)
 * JSON-RPC responses into normalized `UsageWindow[]` and `ExtraQuotaInfo[]`.
 */
export function parseCodexRpcRateLimits(
  rateLimitsPayload: unknown,
  accountPayload: unknown,
  nowMs: number,
): {
  plan?: string;
  windows: UsageWindow[];
  extras: ExtraQuotaInfo[];
  note?: string;
} {
  const windows: UsageWindow[] = [];
  const extras: ExtraQuotaInfo[] = [];

  const accountInfo = extractPlanFromAccount(accountPayload);
  let plan = accountInfo.plan;

  if (!isRecord(rateLimitsPayload)) {
    return { plan, windows, extras };
  }

  const primarySnapshot = isRecord(rateLimitsPayload.rateLimits)
    ? rateLimitsPayload.rateLimits
    : isRecord(rateLimitsPayload.rate_limits)
      ? rateLimitsPayload.rate_limits
      : isRecord(rateLimitsPayload.primary) ||
          isRecord(rateLimitsPayload.secondary)
        ? rateLimitsPayload
        : undefined;

  const byLimitId = isRecord(rateLimitsPayload.rateLimitsByLimitId)
    ? rateLimitsPayload.rateLimitsByLimitId
    : isRecord(rateLimitsPayload.rate_limits_by_limit_id)
      ? rateLimitsPayload.rate_limits_by_limit_id
      : undefined;

  let primaryKeyUsed: string | undefined;
  let effectivePrimary = primarySnapshot;

  if (!effectivePrimary && byLimitId) {
    if (isRecord(byLimitId.codex)) {
      effectivePrimary = byLimitId.codex;
      primaryKeyUsed = "codex";
    } else {
      const firstEntry = Object.entries(byLimitId).find(([, val]) =>
        isRecord(val),
      );
      if (firstEntry && isRecord(firstEntry[1])) {
        effectivePrimary = firstEntry[1];
        primaryKeyUsed = firstEntry[0];
      }
    }
  }

  if (effectivePrimary) {
    const snapshotPlan = formatCodexPlanName(
      readString(effectivePrimary, "planType") ??
        readString(effectivePrimary, "plan_type"),
    );
    if (snapshotPlan) plan = snapshotPlan;

    const pWin = parseRpcWindow(
      effectivePrimary.primary,
      "primary",
      "Primary window",
      nowMs,
    );
    if (pWin) windows.push(pWin);

    const sWin = parseRpcWindow(
      effectivePrimary.secondary,
      "secondary",
      "Secondary window",
      nowMs,
    );
    if (sWin) windows.push(sWin);

    const credits = parseRpcCredits(effectivePrimary.credits);
    if (credits) extras.push(credits);

    if (!primaryKeyUsed) {
      primaryKeyUsed =
        readString(effectivePrimary, "limitId") ??
        readString(effectivePrimary, "limit_id") ??
        "codex";
    }
  }

  if (byLimitId) {
    for (const [limitKey, rawSnapshot] of Object.entries(byLimitId)) {
      if (!isRecord(rawSnapshot)) continue;
      const limitId =
        readString(rawSnapshot, "limitId") ??
        readString(rawSnapshot, "limit_id") ??
        limitKey;

      if (
        primaryKeyUsed &&
        (limitKey === primaryKeyUsed || limitId === primaryKeyUsed)
      ) {
        continue;
      }

      const groupLabel =
        readString(rawSnapshot, "limitName") ??
        readString(rawSnapshot, "limit_name") ??
        limitKey;
      const slug = limitKey
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");

      const pWin = parseRpcWindow(
        rawSnapshot.primary,
        `${slug || "extra"}_primary`,
        "Primary window",
        nowMs,
        groupLabel,
      );
      if (pWin) windows.push(pWin);

      const sWin = parseRpcWindow(
        rawSnapshot.secondary,
        `${slug || "extra"}_secondary`,
        "Secondary window",
        nowMs,
        groupLabel,
      );
      if (sWin) windows.push(sWin);

      if (extras.length === 0) {
        const credits = parseRpcCredits(rawSnapshot.credits);
        if (credits) extras.push(credits);
      }
    }
  }

  if (extras.length === 0) {
    const topCredits = parseRpcCredits(rateLimitsPayload.credits);
    if (topCredits) extras.push(topCredits);
  }

  return { plan, windows, extras };
}

function classifyCodexRpcError(error: unknown): {
  status: "unconfigured" | "error";
  message: string;
  rateLimited?: boolean;
} {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const lower = rawMessage.toLowerCase();

  if (
    lower.includes("429") ||
    lower.includes("rate limit") ||
    lower.includes("too many requests")
  ) {
    return {
      status: "error",
      rateLimited: true,
      message: `Codex app-server rate-limited the usage request: ${rawMessage}`,
    };
  }

  if (
    lower.includes("not logged in") ||
    lower.includes("login required") ||
    lower.includes("no active account") ||
    lower.includes("not authenticated") ||
    lower.includes("sign in") ||
    lower.includes("api key")
  ) {
    return {
      status: "unconfigured",
      message: `Codex CLI is not signed in with a ChatGPT account (${rawMessage}). Run \`codex login\` to sign in.`,
    };
  }

  if (
    lower.includes("unauthorized") ||
    lower.includes("unauthenticated") ||
    lower.includes("401") ||
    lower.includes("403") ||
    lower.includes("expired") ||
    lower.includes("authentication") ||
    error instanceof CodexRpcError
  ) {
    return {
      status: "error",
      message: `Codex app-server returned an error: ${rawMessage}. If your session expired, run \`codex login\`.`,
    };
  }

  return {
    status: "error",
    message: `Failed to query Codex CLI \`app-server\`: ${rawMessage}`,
  };
}

async function fetchOpenAIViaCodexRpc(
  ctx: ProviderFetchContext,
  nowMs: number,
  fetchedAt: string,
): Promise<{ result: ProviderUsageResult; binaryMissing?: boolean }> {
  const codexBinary = await resolveBinary(
    ctx.config.codexPath,
    "codex",
    CODEX_BINARY_CANDIDATES,
  );
  const rpcImpl = ctx.codexRpcImpl ?? runCodexAppServerRpc;

  try {
    const { account, rateLimits } = await rpcImpl({
      codexBinary,
      timeoutMs: ctx.config.timeoutMs,
      signal: ctx.signal,
    });

    const accountInfo = extractPlanFromAccount(account);
    const { plan, windows, extras, note } = parseCodexRpcRateLimits(
      rateLimits,
      account,
      nowMs,
    );

    if (windows.length === 0 && accountInfo.loggedOut) {
      return {
        result: {
          provider: "openai",
          displayName: "OpenAI",
          status: "unconfigured",
          windows: [],
          note: "Codex CLI is not signed in. Run `codex login` to authenticate with ChatGPT.",
          fetchedAt,
        },
      };
    }

    if (
      windows.length === 0 &&
      accountInfo.authType?.toLowerCase() === "apikey"
    ) {
      return {
        result: {
          provider: "openai",
          displayName: "OpenAI",
          status: "unconfigured",
          windows: [],
          note: "Codex CLI is configured with a pay-as-you-go API key; subscription rate-limit windows require ChatGPT sign-in (`codex login`).",
          fetchedAt,
        },
      };
    }

    return {
      result: {
        provider: "openai",
        displayName: "OpenAI",
        status: "ok",
        plan,
        source: "codex-app-server",
        windows,
        extras: extras.length > 0 ? extras : undefined,
        note,
        fetchedAt,
      },
    };
  } catch (error) {
    const code =
      error instanceof Error
        ? (error as NodeJS.ErrnoException).code
        : undefined;
    if (code === "ENOENT") {
      return {
        binaryMissing: true,
        result: {
          provider: "openai",
          displayName: "OpenAI",
          status: "unconfigured",
          windows: [],
          note: 'Codex CLI (`codex`) was not found. Install `@openai/codex` and sign in with `codex login`, or set `openaiSource: "oauth"` to opt into direct HTTP.',
          fetchedAt,
        },
      };
    }

    const classified = classifyCodexRpcError(error);
    if (classified.status === "unconfigured") {
      return {
        result: {
          provider: "openai",
          displayName: "OpenAI",
          status: "unconfigured",
          windows: [],
          note: classified.message,
          fetchedAt,
        },
      };
    }

    return {
      result: {
        provider: "openai",
        displayName: "OpenAI",
        status: "error",
        source: "codex-app-server",
        windows: [],
        rateLimited: classified.rateLimited,
        error: classified.message,
        fetchedAt,
      },
    };
  }
}

function extractAccountIdFromMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  if (!metadata) return undefined;
  return (
    readString(metadata, "accountId") ??
    readString(metadata, "account_id") ??
    readString(metadata, "chatgptAccountId") ??
    readString(metadata, "chatgpt_account_id") ??
    readString(metadata, "workspaceId")
  );
}

function extractAccountIdFromJwt(token: string): string | undefined {
  const payload = decodeJwtPayload(token);
  if (!payload) return undefined;
  const authClaim = payload["https://api.openai.com/auth"];
  if (isRecord(authClaim)) {
    const id = readString(authClaim, "chatgpt_account_id");
    if (id) return id;
  }
  return (
    readString(payload, "chatgpt_account_id") ??
    readString(payload, "account_id")
  );
}

async function readCodexAuthFile(
  ctx: ProviderFetchContext,
): Promise<OpenAIAuth | undefined> {
  const codexPath = ctx.config.codexAuthPath
    ? expandHome(ctx.config.codexAuthPath)
    : path.join(
        process.env.CODEX_HOME
          ? expandHome(process.env.CODEX_HOME)
          : path.join(homedir(), ".codex"),
        "auth.json",
      );

  try {
    const raw = await readFile(codexPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) {
      const tokens = isRecord(parsed.tokens) ? parsed.tokens : parsed;
      const accessToken =
        readString(tokens, "access_token") ?? readString(tokens, "accessToken");
      if (accessToken) {
        const idToken = readString(tokens, "id_token");
        const accountId =
          readString(tokens, "account_id") ??
          readString(tokens, "accountId") ??
          (idToken ? extractAccountIdFromJwt(idToken) : undefined) ??
          extractAccountIdFromJwt(accessToken);
        return {
          accessToken,
          accountId,
          source: "codex-auth-file",
        };
      }
    }
  } catch {
    // file missing or unreadable
  }
  return undefined;
}

async function resolveOpenAIAuthCandidates(
  ctx: ProviderFetchContext,
): Promise<{ candidates: OpenAIAuth[]; apiKeyOnly?: boolean }> {
  const candidates: OpenAIAuth[] = [];
  const cred = await ctx.resolveCredential("openai");
  const codexAuth = await readCodexAuthFile(ctx);

  let openCodeOAuth: OpenAIAuth | undefined;
  if (cred?.type === "oauth" && cred.access) {
    const accountId =
      extractAccountIdFromMetadata(cred.metadata) ??
      extractAccountIdFromJwt(cred.access);
    openCodeOAuth = {
      accessToken: cred.access,
      accountId,
      source: "opencode:openai",
      methodID: cred.methodID,
    };
  }

  // OpenAI's "Sign in with ChatGPT" token-sharing tokens (`chatgpt-token-sharing`)
  // are scoped to inference only and rejected by `chatgpt.com/backend-api/wham/usage`.
  // Prefer `~/.codex/auth.json` when available, then try the OpenCode OAuth token.
  if (openCodeOAuth?.methodID === "chatgpt-token-sharing") {
    if (codexAuth) candidates.push(codexAuth);
    candidates.push(openCodeOAuth);
  } else {
    if (openCodeOAuth) candidates.push(openCodeOAuth);
    if (codexAuth) candidates.push(codexAuth);
  }

  if (candidates.length === 0 && cred?.type === "key") {
    return { candidates, apiKeyOnly: true };
  }
  return { candidates };
}

function parseRateLimitWindow(
  raw: unknown,
  id: string,
  fallbackLabel: string,
  nowMs: number,
  group?: string,
  limitReached?: boolean,
): UsageWindow | undefined {
  if (!isRecord(raw)) return undefined;
  const usedRaw = readNumber(raw, "used_percent");
  if (usedRaw === undefined) return undefined;

  const windowSeconds = readNumber(raw, "limit_window_seconds");
  const resetAfterSeconds = readNumber(raw, "reset_after_seconds");
  const resetAtRaw = readNumber(raw, "reset_at") ?? readString(raw, "reset_at");

  let resetsAt = normalizeTimestamp(resetAtRaw);
  if (!resetsAt && resetAfterSeconds !== undefined && resetAfterSeconds > 0) {
    resetsAt = new Date(nowMs + resetAfterSeconds * 1000).toISOString();
  }

  const { usedPercent, remainingPercent } = usedToRemaining(usedRaw);
  const label = windowSeconds
    ? formatWindowDuration(windowSeconds)
    : fallbackLabel;

  return {
    id,
    label,
    group,
    remainingPercent,
    usedPercent,
    limited: limitReached || remainingPercent <= 0,
    resetsAt,
    resetsIn: formatRelativeReset(resetsAt, nowMs),
    windowSeconds,
  };
}

export function parseOpenAIUsagePayload(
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

  const plan = readString(payload, "plan_type");
  let note: string | undefined;

  const rateLimit = payload.rate_limit;
  if (isRecord(rateLimit)) {
    const allowed = readBoolean(rateLimit, "allowed");
    const limitReached = readBoolean(rateLimit, "limit_reached");
    if (allowed === false) {
      note = "Account rate limit currently blocks requests (`allowed: false`).";
    }

    const primary = parseRateLimitWindow(
      rateLimit.primary_window,
      "primary",
      "Primary window",
      nowMs,
      undefined,
      limitReached,
    );
    if (primary) windows.push(primary);

    const secondary = parseRateLimitWindow(
      rateLimit.secondary_window,
      "secondary",
      "Secondary window",
      nowMs,
      undefined,
      limitReached,
    );
    if (secondary) windows.push(secondary);
  }

  const codeReview = payload.code_review_rate_limit;
  if (isRecord(codeReview)) {
    const limitReached = readBoolean(codeReview, "limit_reached");
    const primary = parseRateLimitWindow(
      codeReview.primary_window,
      "code_review_primary",
      "Primary window",
      nowMs,
      "Code Review",
      limitReached,
    );
    if (primary) windows.push(primary);
    const secondary = parseRateLimitWindow(
      codeReview.secondary_window,
      "code_review_secondary",
      "Secondary window",
      nowMs,
      "Code Review",
      limitReached,
    );
    if (secondary) windows.push(secondary);
  }

  const additional = payload.additional_rate_limits;
  if (Array.isArray(additional)) {
    for (let i = 0; i < additional.length; i++) {
      const item = additional[i];
      if (!isRecord(item)) continue;
      const limitName =
        readString(item, "limit_name") ??
        readString(item, "metered_feature") ??
        `Additional #${i + 1}`;
      const rl = isRecord(item.rate_limit) ? item.rate_limit : item;
      const limitReached = readBoolean(rl, "limit_reached");

      const primary = parseRateLimitWindow(
        rl.primary_window,
        `additional_${i}_primary`,
        "Primary window",
        nowMs,
        limitName,
        limitReached,
      );
      if (primary) windows.push(primary);

      const secondary = parseRateLimitWindow(
        rl.secondary_window,
        `additional_${i}_secondary`,
        "Secondary window",
        nowMs,
        limitName,
        limitReached,
      );
      if (secondary) windows.push(secondary);
    }
  }

  const credits = payload.credits;
  if (isRecord(credits)) {
    const hasCredits = readBoolean(credits, "has_credits");
    const unlimited = readBoolean(credits, "unlimited");
    const balanceRaw = credits.balance;
    const balance =
      typeof balanceRaw === "number"
        ? String(balanceRaw)
        : typeof balanceRaw === "string" && balanceRaw.length > 0
          ? balanceRaw
          : undefined;

    if (hasCredits || unlimited || balance !== undefined) {
      extras.push({
        label: "Credits",
        enabled: hasCredits,
        unlimited,
        balance,
      });
    }
  }

  return { plan, windows, extras, note };
}

async function fetchOpenAIViaOAuth(
  ctx: ProviderFetchContext,
  nowMs: number,
  fetchedAt: string,
): Promise<ProviderUsageResult> {
  const { candidates, apiKeyOnly } = await resolveOpenAIAuthCandidates(ctx);
  if (candidates.length === 0) {
    return {
      provider: "openai",
      displayName: "OpenAI",
      status: "unconfigured",
      windows: [],
      note: apiKeyOnly
        ? "OpenAI is connected with a pay-as-you-go API key; subscription usage windows require ChatGPT/Codex OAuth sign-in."
        : "No OpenAI ChatGPT/Codex OAuth credentials found (checked OpenCode `openai` integration and ~/.codex/auth.json).",
      fetchedAt,
    };
  }

  let lastAuth: OpenAIAuth = candidates[0]!;
  let lastError: unknown;

  for (const auth of candidates) {
    lastAuth = auth;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${auth.accessToken}`,
      Accept: "application/json",
      "User-Agent": OPENAI_USER_AGENT,
    };
    if (auth.accountId) {
      headers["ChatGPT-Account-Id"] = auth.accountId;
    }

    try {
      const payload = await fetchJson(
        ctx.fetchImpl,
        OPENAI_USAGE_URL,
        { method: "GET", headers },
        { timeoutMs: ctx.config.timeoutMs, signal: ctx.signal },
      );

      const { plan, windows, extras, note } = parseOpenAIUsagePayload(
        payload,
        nowMs,
      );

      return {
        provider: "openai",
        displayName: "OpenAI",
        status: "ok",
        plan,
        source: auth.source,
        windows,
        extras: extras.length > 0 ? extras : undefined,
        note,
        fetchedAt,
      };
    } catch (error) {
      lastError = error;
      // Only try the next credential candidate on auth rejection (401/403).
      if (
        !(error instanceof HttpError) ||
        (error.status !== 401 && error.status !== 403)
      ) {
        break;
      }
    }
  }

  if (lastError instanceof HttpError) {
    if (lastError.status === 429) {
      return {
        provider: "openai",
        displayName: "OpenAI",
        status: "error",
        source: lastAuth.source,
        windows: [],
        rateLimited: true,
        error:
          "OpenAI usage endpoint rate-limited this request (HTTP 429). Try again shortly.",
        fetchedAt,
      };
    }
    if (lastError.status === 401 || lastError.status === 403) {
      const isTokenSharing =
        lastAuth.methodID === "chatgpt-token-sharing" ||
        lastError.body.includes("rejected_by_access_enforcement") ||
        lastError.body.includes("no_matching_rule");

      return {
        provider: "openai",
        displayName: "OpenAI",
        status: "error",
        source: lastAuth.source,
        windows: [],
        error: isTokenSharing
          ? 'OpenAI\'s "Sign in with ChatGPT" token-sharing OAuth token is scoped to model inference only and is rejected by chatgpt.com/backend-api/wham/usage (HTTP 401). Sign in via Codex CLI (`codex login` -> ~/.codex/auth.json) or OpenCode\'s Codex OAuth method to read OpenAI usage programmatically, or view usage at https://chatgpt.com/settings/usage.'
          : `OpenAI OAuth token rejected (HTTP ${lastError.status}). Re-authenticate OpenAI in OpenCode (\`opencode auth login\`).`,
        fetchedAt,
      };
    }
    return {
      provider: "openai",
      displayName: "OpenAI",
      status: "error",
      source: lastAuth.source,
      windows: [],
      error: `OpenAI usage API returned ${lastError.message}.`,
      fetchedAt,
    };
  }

  return {
    provider: "openai",
    displayName: "OpenAI",
    status: "error",
    source: lastAuth.source,
    windows: [],
    error: lastError instanceof Error ? lastError.message : String(lastError),
    fetchedAt,
  };
}

export async function fetchOpenAIUsage(
  ctx: ProviderFetchContext,
): Promise<ProviderUsageResult> {
  const nowMs = ctx.now();
  const fetchedAt = new Date(nowMs).toISOString();
  const sourceMode = ctx.config.openaiSource;

  if (sourceMode === "oauth") {
    return fetchOpenAIViaOAuth(ctx, nowMs, fetchedAt);
  }

  const rpcAttempt = await fetchOpenAIViaCodexRpc(ctx, nowMs, fetchedAt);
  if (sourceMode === "cli" || rpcAttempt.result.status === "ok") {
    return rpcAttempt.result;
  }

  // sourceMode === "auto": fall back to OAuth HTTP path if Codex CLI failed or is absent.
  const oauthResult = await fetchOpenAIViaOAuth(ctx, nowMs, fetchedAt);
  if (oauthResult.status === "ok" || rpcAttempt.binaryMissing) {
    return oauthResult;
  }
  return rpcAttempt.result;
}
