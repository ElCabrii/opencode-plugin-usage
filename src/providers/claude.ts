import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { renderVt100Screen, runClaudeUsagePty } from "../pty.js";
import type {
  ExtraQuotaInfo,
  ProviderFetchContext,
  ProviderUsageResult,
  UsageWindow,
} from "../types.js";
import {
  clampPercent,
  expandHome,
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

const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_BETA_HEADER = "oauth-2025-04-20";
const DEFAULT_CLAUDE_USER_AGENT = "claude-code/2.1.0";
const DEFAULT_CLAUDE_PROBE_DIR = "~/.cache/opencode-plugin-usage/claude-probe";

const CLAUDE_BINARY_CANDIDATES = [
  "~/.local/bin/claude",
  "~/.claude/local/claude",
  "/usr/local/bin/claude",
  "/opt/homebrew/bin/claude",
] as const;

interface ClaudeAuth {
  readonly accessToken: string;
  readonly source: string;
  readonly plan?: string;
  readonly expiresAtMs?: number;
}

const KNOWN_WINDOW_LABELS: Readonly<Record<string, string>> = {
  five_hour: "5-hour session",
  seven_day: "7-day all models",
  seven_day_sonnet: "7-day Sonnet",
  seven_day_opus: "7-day Opus",
  seven_day_oauth_apps: "7-day OAuth apps",
  seven_day_cowork: "7-day Cowork",
};

const MONTH_MAP: Readonly<Record<string, number>> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

function humanizeWindowKey(key: string): string {
  const known = KNOWN_WINDOW_LABELS[key];
  if (known) return known;
  return key
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function getZonedDateParts(
  epochMs: number,
  timeZone: string,
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(new Date(epochMs));
  const lookup = (type: string): number => {
    const raw = parts.find((p) => p.type === type)?.value;
    return raw ? Number.parseInt(raw, 10) : 0;
  };
  return {
    year: lookup("year"),
    month: lookup("month"),
    day: lookup("day"),
    hour: lookup("hour") % 24,
    minute: lookup("minute"),
    second: lookup("second"),
  };
}

function zonedWallTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = targetAsUtc;
  for (let pass = 0; pass < 2; pass++) {
    const zoned = getZonedDateParts(guess, timeZone);
    const zonedAsUtc = Date.UTC(
      zoned.year,
      zoned.month - 1,
      zoned.day,
      zoned.hour,
      zoned.minute,
      zoned.second,
      0,
    );
    const diff = zonedAsUtc - targetAsUtc;
    guess -= diff;
    if (diff === 0) break;
  }
  return guess;
}

function parseClockTime(
  hourStr: string,
  minuteStr: string | undefined,
  meridiem: string | undefined,
): { hour: number; minute: number } | undefined {
  let hour = Number.parseInt(hourStr, 10);
  const minute = minuteStr ? Number.parseInt(minuteStr, 10) : 0;
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return undefined;
  if (minute < 0 || minute > 59) return undefined;

  if (meridiem) {
    const m = meridiem.toLowerCase();
    if (hour < 1 || hour > 12) return undefined;
    if (m === "am") {
      hour = hour === 12 ? 0 : hour;
    } else if (m === "pm") {
      hour = hour === 12 ? 12 : hour + 12;
    }
  } else if (hour < 0 || hour > 23) {
    return undefined;
  }

  return { hour, minute };
}

/**
 * Strips trailing progress suffixes emitted by Claude CLI such as
 * `· day 2 of 7` or `· 3h 40m of 5h` or `• 1h 15m of 5h`.
 */
export function normalizeClaudeResetText(rawReset: string): string {
  return rawReset
    .replace(/^resets?\s+(?:at\s+)?/i, "")
    .replace(
      /\s*[·•]\s*(?:day\s+\d+\s+of\s+\d+|\d+\s*[dhm](?:\s+\d+\s*[dhm])*\s+of\s+\d+\s*[dhm]).*$/i,
      "",
    )
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Parses normalized Claude CLI reset strings like:
 * - `8:40am (Europe/Paris)`
 * - `Dec 23, 10pm (Europe/Paris)`
 * - `Jan 1, 2027, 12:30am (UTC)`
 * - `Jan 1, 2027 (Europe/Paris)`
 * into an ISO-8601 UTC timestamp when possible.
 */
export function parseClaudeResetTimestamp(
  normalizedReset: string,
  nowMs: number,
): string | undefined {
  if (!normalizedReset) return undefined;

  // Handle relative durations like "in 3h 40m" or "in 45m"
  const relMatch = normalizedReset.match(
    /^in\s+(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?$/i,
  );
  if (relMatch && (relMatch[1] || relMatch[2] || relMatch[3])) {
    const days = relMatch[1] ? Number.parseInt(relMatch[1], 10) : 0;
    const hours = relMatch[2] ? Number.parseInt(relMatch[2], 10) : 0;
    const mins = relMatch[3] ? Number.parseInt(relMatch[3], 10) : 0;
    const deltaMs = ((days * 24 + hours) * 60 + mins) * 60_000;
    if (deltaMs > 0) {
      return new Date(nowMs + deltaMs).toISOString();
    }
  }

  // Extract trailing "(IANA/Timezone)" if present
  let timeZone = "UTC";
  let core = normalizedReset;
  const tzMatch = normalizedReset.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
  if (tzMatch) {
    core = tzMatch[1]!.trim();
    timeZone = tzMatch[2]!.trim();
  }

  // Validate timeZone
  try {
    getZonedDateParts(nowMs, timeZone);
  } catch {
    return undefined;
  }

  const nowZoned = getZonedDateParts(nowMs, timeZone);

  // Pattern A: Time only — e.g. "8:40am", "10pm", "14:30"
  const timeOnlyMatch = core.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (timeOnlyMatch && (timeOnlyMatch[2] || timeOnlyMatch[3])) {
    const clock = parseClockTime(
      timeOnlyMatch[1]!,
      timeOnlyMatch[2],
      timeOnlyMatch[3],
    );
    if (!clock) return undefined;

    let candidateMs = zonedWallTimeToUtcMs(
      nowZoned.year,
      nowZoned.month,
      nowZoned.day,
      clock.hour,
      clock.minute,
      timeZone,
    );
    // If today's time already passed by more than 1 minute, it refers to tomorrow.
    if (candidateMs <= nowMs - 60_000) {
      const nextDay = new Date(
        Date.UTC(nowZoned.year, nowZoned.month - 1, nowZoned.day + 1),
      );
      candidateMs = zonedWallTimeToUtcMs(
        nextDay.getUTCFullYear(),
        nextDay.getUTCMonth() + 1,
        nextDay.getUTCDate(),
        clock.hour,
        clock.minute,
        timeZone,
      );
    }
    return new Date(candidateMs).toISOString();
  }

  // Pattern B: Month Day[, Year][, Time | at Time] — e.g. "Dec 23, 10pm", "Jan 1, 2027, 12am", "Dec 23"
  const dateMatch = core.match(
    /^([A-Za-z]+)\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:(?:,\s*|\s+at\s+|\s+)(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?$/i,
  );
  if (dateMatch) {
    const month = MONTH_MAP[dateMatch[1]!.toLowerCase()];
    const day = Number.parseInt(dateMatch[2]!, 10);
    if (!month || !Number.isFinite(day) || day < 1 || day > 31) {
      return undefined;
    }

    const explicitYear = dateMatch[3]
      ? Number.parseInt(dateMatch[3], 10)
      : undefined;
    let hour = 0;
    let minute = 0;
    if (dateMatch[4]) {
      const clock = parseClockTime(dateMatch[4], dateMatch[5], dateMatch[6]);
      if (!clock) return undefined;
      hour = clock.hour;
      minute = clock.minute;
    }

    const year = explicitYear ?? nowZoned.year;
    let candidateMs = zonedWallTimeToUtcMs(
      year,
      month,
      day,
      hour,
      minute,
      timeZone,
    );
    if (!explicitYear && candidateMs < nowMs - 24 * 60 * 60_000) {
      candidateMs = zonedWallTimeToUtcMs(
        year + 1,
        month,
        day,
        hour,
        minute,
        timeZone,
      );
    }
    return new Date(candidateMs).toISOString();
  }

  return undefined;
}

export interface ParsedClaudeCliUsage {
  readonly windows: UsageWindow[];
  readonly extras: ExtraQuotaInfo[];
  readonly error?: string;
  readonly rateLimited?: boolean;
}

interface MutableWindowDraft {
  id: string;
  label: string;
  windowSeconds?: number;
  usedPercent?: number;
  remainingPercent?: number;
  resetsAt?: string;
  resetsIn?: string;
}

interface MutableExtraDraft {
  label: string;
  enabled?: boolean;
  used?: string;
  limit?: string;
  balance?: string;
  utilizationPercent?: number;
  resetsAt?: string;
  detail?: string;
}

function parseScopedWeekHeader(
  line: string,
): { id: string; label: string } | undefined {
  const match = line.match(/^Current\s+week(?:\s*\(([^)]+)\))?$/i);
  if (!match) return undefined;

  const rawScope = match[1]?.trim();
  if (!rawScope || /^all\s+models$/i.test(rawScope)) {
    return { id: "seven_day", label: "7-day all models" };
  }

  const cleanScope = rawScope.replace(/\s+only$/i, "").trim();
  const slug = cleanScope
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const id = slug ? `seven_day_${slug}` : "seven_day_scoped";
  const label = KNOWN_WINDOW_LABELS[id] ?? `7-day ${cleanScope}`;
  return { id, label };
}

function parsePercentFromLine(
  line: string,
): { usedPercent: number; remainingPercent: number } | undefined {
  const match = line.match(/(\d+(?:\.\d+)?)\s*%\s*(used|left|remaining)?/i);
  if (!match) return undefined;
  const raw = Number.parseFloat(match[1]!);
  if (!Number.isFinite(raw)) return undefined;

  const qualifier = match[2]?.toLowerCase();
  if (qualifier === "left" || qualifier === "remaining") {
    const remainingPercent = clampPercent(raw);
    const usedPercent = clampPercent(100 - remainingPercent);
    return { usedPercent, remainingPercent };
  }
  return usedToRemaining(raw);
}

function detectClaudeCliError(
  screenText: string,
): { error: string; rateLimited?: boolean } | undefined {
  const lower = screenText.toLowerCase();

  if (
    lower.includes("rate limit exceeded") ||
    lower.includes("rate_limit_error") ||
    lower.includes("too many requests") ||
    /\b429\b/.test(lower)
  ) {
    return {
      error:
        "Claude CLI reported rate limiting while fetching usage. Try again shortly.",
      rateLimited: true,
    };
  }

  if (
    lower.includes("not logged in") ||
    lower.includes("please run /login") ||
    lower.includes("select login method") ||
    lower.includes("sign in to claude") ||
    lower.includes("choose the text style") ||
    lower.includes("claude auth login") ||
    lower.includes("token has expired") ||
    lower.includes("expired token") ||
    lower.includes("authentication_error") ||
    lower.includes("invalid api key") ||
    lower.includes("unauthorized")
  ) {
    return {
      error:
        "Claude CLI is not authenticated or its session has expired. Run `claude auth login` to sign in.",
    };
  }

  const failedMatch = screenText.match(
    /(?:failed to load usage|error loading usage|unable to fetch usage)[^\n]*/i,
  );
  if (failedMatch) {
    return { error: `Claude CLI usage error: ${failedMatch[0].trim()}` };
  }

  return undefined;
}

/**
 * Parses either raw PTY bytes (with ANSI/VT100 escape sequences) or an already
 * rendered screen capture of Claude Code's `/usage` panel.
 */
export function parseClaudeCliUsageOutput(
  input: string,
  nowMs: number,
): ParsedClaudeCliUsage {
  const rendered = input.includes("\x1b")
    ? renderVt100Screen(input)
    : input.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

  const lines = rendered.split("\n").map((line) => line.trim());

  const drafts: MutableWindowDraft[] = [];
  const extraDrafts: MutableExtraDraft[] = [];

  let currentWindow: MutableWindowDraft | undefined;
  let currentExtra: MutableExtraDraft | undefined;
  let inInsights = false;
  let inSessionFooter = false;

  const commitWindow = (): void => {
    if (currentWindow && currentWindow.usedPercent !== undefined) {
      drafts.push(currentWindow);
    }
    currentWindow = undefined;
  };

  const commitExtra = (): void => {
    if (
      currentExtra &&
      (currentExtra.enabled !== undefined ||
        currentExtra.used !== undefined ||
        currentExtra.limit !== undefined ||
        currentExtra.balance !== undefined ||
        currentExtra.utilizationPercent !== undefined ||
        currentExtra.detail !== undefined)
    ) {
      extraDrafts.push(currentExtra);
    }
    currentExtra = undefined;
  };

  for (const line of lines) {
    if (!line) continue;

    // Insights section: ignore all percentages inside it until another top-level heading starts
    if (/^what's contributing to your/i.test(line)) {
      commitWindow();
      commitExtra();
      inInsights = true;
      continue;
    }

    // Footer sections below usage/credits
    if (
      /^session$/i.test(line) ||
      /^plugin skill-listing footprint$/i.test(line) ||
      /^←\/→ to switch/i.test(line)
    ) {
      commitWindow();
      commitExtra();
      inInsights = false;
      inSessionFooter = true;
      continue;
    }

    // Current session window header
    if (/^current\s+session$/i.test(line)) {
      commitWindow();
      commitExtra();
      inInsights = false;
      inSessionFooter = false;
      currentWindow = {
        id: "five_hour",
        label: "5-hour session",
        windowSeconds: 5 * 3600,
      };
      continue;
    }

    // Current week (...) window header
    const weekHeader = parseScopedWeekHeader(line);
    if (weekHeader) {
      commitWindow();
      commitExtra();
      inInsights = false;
      inSessionFooter = false;
      currentWindow = {
        id: weekHeader.id,
        label: weekHeader.label,
        windowSeconds: 7 * 24 * 3600,
      };
      continue;
    }

    // Extra usage / Usage credits section header
    if (/^(?:extra\s+usage|usage\s+credits)$/i.test(line)) {
      commitWindow();
      commitExtra();
      inInsights = false;
      inSessionFooter = false;
      currentExtra = {
        label: /^extra\s+usage$/i.test(line) ? "Extra usage" : "Usage credits",
      };
      continue;
    }

    if (inInsights || inSessionFooter) {
      continue;
    }

    if (currentWindow) {
      if (currentWindow.usedPercent === undefined) {
        const pct = parsePercentFromLine(line);
        if (pct) {
          currentWindow.usedPercent = pct.usedPercent;
          currentWindow.remainingPercent = pct.remainingPercent;
          continue;
        }
      }
      if (/^resets?\b/i.test(line)) {
        const cleaned = normalizeClaudeResetText(line);
        if (cleaned) {
          const iso = parseClaudeResetTimestamp(cleaned, nowMs);
          if (iso) {
            currentWindow.resetsAt = iso;
            currentWindow.resetsIn = formatRelativeReset(iso, nowMs);
          } else {
            currentWindow.resetsAt = cleaned;
          }
        }
        continue;
      }
    }

    if (currentExtra) {
      if (/not\s+enabled/i.test(line)) {
        currentExtra.enabled = false;
        continue;
      }
      if (/out\s+of\s+usage\s+credits/i.test(line)) {
        currentExtra.enabled = false;
        currentExtra.detail = "Out of usage credits";
        continue;
      }

      const spendMatch = line.match(
        /([$€£]\s*\d+(?:,\d{3})*(?:\.\d{1,2})?)\s*\/\s*([$€£]\s*\d+(?:,\d{3})*(?:\.\d{1,2})?)(?:\s+spent)?/i,
      );
      if (spendMatch) {
        currentExtra.enabled = true;
        currentExtra.used = spendMatch[1]!.replace(/\s+/g, "");
        currentExtra.limit = spendMatch[2]!.replace(/\s+/g, "");
      } else {
        const balanceMatch = line.match(
          /([$€£]\s*\d+(?:,\d{3})*(?:\.\d{1,2})?)\s*(?:remaining|left|balance)/i,
        );
        if (balanceMatch) {
          currentExtra.enabled = true;
          currentExtra.balance = balanceMatch[1]!.replace(/\s+/g, "");
        }
      }

      if (currentExtra.utilizationPercent === undefined) {
        const pct = parsePercentFromLine(line);
        if (pct) {
          currentExtra.utilizationPercent = pct.usedPercent;
          if (currentExtra.enabled === undefined) {
            currentExtra.enabled = true;
          }
        }
      }

      const resetMatch = line.match(/resets?\s+([^·•]+?)(?:\s*[·•]|$)/i);
      if (resetMatch && !currentExtra.resetsAt) {
        const cleaned = normalizeClaudeResetText(`Resets ${resetMatch[1]!}`);
        if (cleaned) {
          currentExtra.resetsAt =
            parseClaudeResetTimestamp(cleaned, nowMs) ?? cleaned;
        }
      }
    }
  }

  commitWindow();
  commitExtra();

  const windows: UsageWindow[] = drafts.map((draft) => ({
    id: draft.id,
    label: draft.label,
    remainingPercent: draft.remainingPercent!,
    usedPercent: draft.usedPercent!,
    limited: draft.remainingPercent! <= 0,
    resetsAt: draft.resetsAt,
    resetsIn: draft.resetsIn,
    windowSeconds: draft.windowSeconds,
  }));

  const extras: ExtraQuotaInfo[] = extraDrafts.map((extra) => ({
    label: extra.label,
    enabled: extra.enabled,
    used: extra.used,
    limit: extra.limit,
    balance: extra.balance,
    utilizationPercent: extra.utilizationPercent,
    resetsAt: extra.resetsAt,
    detail: extra.detail,
  }));

  if (windows.length === 0) {
    const detected = detectClaudeCliError(rendered);
    if (detected) {
      return {
        windows: [],
        extras: [],
        error: detected.error,
        rateLimited: detected.rateLimited,
      };
    }
  }

  return { windows, extras };
}

function parseClaudeCredentialsJson(
  raw: string,
  source: string,
): ClaudeAuth | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;

  const oauth = isRecord(parsed.claudeAiOauth) ? parsed.claudeAiOauth : parsed;
  const accessToken =
    readString(oauth, "accessToken") ?? readString(oauth, "access_token");
  if (!accessToken) return undefined;

  const sub = readString(oauth, "subscriptionType");
  const tier = readString(oauth, "rateLimitTier");
  const planParts = [sub, tier].filter((v): v is string => Boolean(v));

  return {
    accessToken,
    source,
    plan: planParts.length > 0 ? planParts.join(" / ") : undefined,
    expiresAtMs: readNumber(oauth, "expiresAt"),
  };
}

async function resolveClaudeAuth(
  ctx: ProviderFetchContext,
): Promise<ClaudeAuth | undefined> {
  // 1. Check OpenCode managed OAuth credentials first.
  for (const integrationId of ["anthropic", "claude-agent"]) {
    const cred = await ctx.resolveCredential(integrationId);
    if (cred?.type === "oauth" && cred.access) {
      return {
        accessToken: cred.access,
        source: `opencode:${integrationId}`,
        expiresAtMs: cred.expires,
      };
    }
  }

  // 2. Read Claude Code credentials file (~/.claude/.credentials.json).
  const credPath = ctx.config.claudeCredentialsPath
    ? expandHome(ctx.config.claudeCredentialsPath)
    : path.join(
        process.env.CLAUDE_CONFIG_DIR
          ? expandHome(process.env.CLAUDE_CONFIG_DIR)
          : path.join(homedir(), ".claude"),
        ".credentials.json",
      );

  try {
    const raw = await readFile(credPath, "utf8");
    const parsed = parseClaudeCredentialsJson(raw, "claude-credentials-file");
    if (parsed) return parsed;
  } catch {
    // file missing or unreadable; continue to fallback
  }

  // 3. macOS Keychain fallback used by Claude Code on Darwin.
  if (process.platform === "darwin") {
    try {
      const { stdout } = await ctx.execFileImpl(
        "security",
        ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
        { timeoutMs: Math.min(ctx.config.timeoutMs, 5000), signal: ctx.signal },
      );
      const parsed = parseClaudeCredentialsJson(
        stdout.trim(),
        "macos-keychain",
      );
      if (parsed) return parsed;
    } catch {
      // not stored in keychain
    }
  }

  return undefined;
}

async function detectClaudeCliUserAgent(
  ctx: ProviderFetchContext,
): Promise<string> {
  try {
    const binary = await resolveBinary(
      ctx.config.claudePath,
      "claude",
      CLAUDE_BINARY_CANDIDATES,
    );
    const { stdout } = await ctx.execFileImpl(binary, ["--version"], {
      timeoutMs: Math.min(ctx.config.timeoutMs, 2500),
      signal: ctx.signal,
    });
    const match = stdout.trim().match(/^(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
    if (match?.[1]) {
      return `claude-cli/${match[1]} (external, cli)`;
    }
  } catch {
    // fall back to default UA
  }
  return DEFAULT_CLAUDE_USER_AGENT;
}

export function parseClaudeUsagePayload(
  payload: unknown,
  nowMs: number,
): { windows: UsageWindow[]; extras: ExtraQuotaInfo[] } {
  const windows: UsageWindow[] = [];
  const extras: ExtraQuotaInfo[] = [];

  if (!isRecord(payload)) return { windows, extras };

  const orderedKeys = [
    "five_hour",
    "seven_day",
    "seven_day_opus",
    "seven_day_sonnet",
    ...Object.keys(payload).filter(
      (key) =>
        key !== "five_hour" &&
        key !== "seven_day" &&
        key !== "seven_day_opus" &&
        key !== "seven_day_sonnet" &&
        key !== "extra_usage",
    ),
  ];

  const seen = new Set<string>();
  for (const key of orderedKeys) {
    if (seen.has(key)) continue;
    seen.add(key);

    const entry = payload[key];
    if (!isRecord(entry)) continue;
    const utilization = readNumber(entry, "utilization");
    if (utilization === undefined) continue;

    const { usedPercent, remainingPercent } = usedToRemaining(utilization);
    const resetsAt = normalizeTimestamp(
      readString(entry, "resets_at") ?? readNumber(entry, "resets_at"),
    );

    windows.push({
      id: key,
      label: humanizeWindowKey(key),
      remainingPercent,
      usedPercent,
      limited: remainingPercent <= 0,
      resetsAt,
      resetsIn: formatRelativeReset(resetsAt, nowMs),
    });
  }

  const extra = payload.extra_usage;
  if (isRecord(extra)) {
    const enabled = readBoolean(extra, "is_enabled");
    const monthlyLimit = readNumber(extra, "monthly_limit");
    const usedCredits = readNumber(extra, "used_credits");
    const utilization = readNumber(extra, "utilization");
    const currency = readString(extra, "currency") ?? "USD";

    const formatAmount = (val: number | undefined): string | undefined => {
      if (val === undefined) return undefined;
      return `${val.toFixed(2)} ${currency}`;
    };

    extras.push({
      label: "Extra usage",
      enabled,
      used: formatAmount(usedCredits),
      limit: formatAmount(monthlyLimit),
      utilizationPercent: utilization,
    });
  }

  return { windows, extras };
}

async function fetchClaudeViaCli(
  ctx: ProviderFetchContext,
  nowMs: number,
  fetchedAt: string,
): Promise<{ result: ProviderUsageResult; binaryMissing?: boolean }> {
  const claudeBinary = await resolveBinary(
    ctx.config.claudePath,
    "claude",
    CLAUDE_BINARY_CANDIDATES,
  );
  const probeDir = expandHome(
    ctx.config.claudeProbeDir ?? DEFAULT_CLAUDE_PROBE_DIR,
  );
  const ptyProbe = ctx.claudePtyProbeImpl ?? runClaudeUsagePty;
  const timeoutMs = Math.max(ctx.config.timeoutMs, 15_000);

  try {
    const capture = await ptyProbe({
      claudeBinary,
      probeDir,
      timeoutMs,
      signal: ctx.signal,
    });

    const input =
      capture.renderedScreen && capture.renderedScreen.trim().length > 0
        ? capture.renderedScreen
        : capture.rawOutput;
    const parsed = parseClaudeCliUsageOutput(input, nowMs);

    if (parsed.error) {
      return {
        result: {
          provider: "claude",
          displayName: "Claude",
          status: "error",
          source: "claude-cli",
          windows: [],
          rateLimited: parsed.rateLimited,
          error: parsed.error,
          fetchedAt,
        },
      };
    }

    if (parsed.windows.length === 0) {
      return {
        result: {
          provider: "claude",
          displayName: "Claude",
          status: "error",
          source: "claude-cli",
          windows: [],
          error:
            "Claude CLI `/usage` did not render any recognizable quota windows. Verify `claude` works interactively and run `claude auth login` if needed.",
          fetchedAt,
        },
      };
    }

    return {
      result: {
        provider: "claude",
        displayName: "Claude",
        status: "ok",
        source: "claude-cli",
        windows: parsed.windows,
        extras: parsed.extras.length > 0 ? parsed.extras : undefined,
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
          provider: "claude",
          displayName: "Claude",
          status: "unconfigured",
          windows: [],
          note: 'Claude Code CLI (`claude`) was not found. Install Claude Code and sign in with `claude auth login`, or set `claudeSource: "oauth"` to opt into direct OAuth HTTP.',
          fetchedAt,
        },
      };
    }

    return {
      result: {
        provider: "claude",
        displayName: "Claude",
        status: "error",
        source: "claude-cli",
        windows: [],
        error: `Failed to probe Claude CLI \`/usage\`: ${
          error instanceof Error ? error.message : String(error)
        }`,
        fetchedAt,
      },
    };
  }
}

async function fetchClaudeViaOAuth(
  ctx: ProviderFetchContext,
  nowMs: number,
  fetchedAt: string,
): Promise<ProviderUsageResult> {
  const auth = await resolveClaudeAuth(ctx);
  if (!auth) {
    return {
      provider: "claude",
      displayName: "Claude",
      status: "unconfigured",
      windows: [],
      note: "No Claude OAuth credentials found (checked OpenCode integrations and ~/.claude/.credentials.json). Standard Anthropic API keys do not have subscription usage windows.",
      fetchedAt,
    };
  }

  const expiredNote =
    auth.expiresAtMs && auth.expiresAtMs < nowMs
      ? "Local OAuth token appears expired; run `claude auth login` if this request fails."
      : undefined;

  const userAgent = await detectClaudeCliUserAgent(ctx);

  try {
    const payload = await fetchJson(
      ctx.fetchImpl,
      CLAUDE_USAGE_URL,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${auth.accessToken}`,
          "anthropic-beta": CLAUDE_BETA_HEADER,
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": userAgent,
        },
      },
      { timeoutMs: ctx.config.timeoutMs, signal: ctx.signal },
    );

    const { windows, extras } = parseClaudeUsagePayload(payload, nowMs);

    return {
      provider: "claude",
      displayName: "Claude",
      status: "ok",
      plan: auth.plan,
      source: auth.source,
      windows,
      extras: extras.length > 0 ? extras : undefined,
      fetchedAt,
    };
  } catch (error) {
    if (error instanceof HttpError) {
      if (error.status === 429) {
        return {
          provider: "claude",
          displayName: "Claude",
          status: "error",
          plan: auth.plan,
          source: auth.source,
          windows: [],
          rateLimited: true,
          error:
            "Anthropic usage endpoint rate-limited this request (HTTP 429). Try again shortly.",
          fetchedAt,
        };
      }
      if (error.status === 401 || error.status === 403) {
        return {
          provider: "claude",
          displayName: "Claude",
          status: "error",
          plan: auth.plan,
          source: auth.source,
          windows: [],
          error:
            expiredNote ??
            `Claude OAuth token rejected (HTTP ${error.status}). Run \`claude auth login\` to refresh credentials.`,
          fetchedAt,
        };
      }
      return {
        provider: "claude",
        displayName: "Claude",
        status: "error",
        plan: auth.plan,
        source: auth.source,
        windows: [],
        error: `Claude usage API returned ${error.message}.`,
        fetchedAt,
      };
    }

    return {
      provider: "claude",
      displayName: "Claude",
      status: "error",
      plan: auth.plan,
      source: auth.source,
      windows: [],
      error: error instanceof Error ? error.message : String(error),
      fetchedAt,
    };
  }
}

export async function fetchClaudeUsage(
  ctx: ProviderFetchContext,
): Promise<ProviderUsageResult> {
  const nowMs = ctx.now();
  const fetchedAt = new Date(nowMs).toISOString();
  const sourceMode = ctx.config.claudeSource;

  if (sourceMode === "oauth") {
    return fetchClaudeViaOAuth(ctx, nowMs, fetchedAt);
  }

  const cliAttempt = await fetchClaudeViaCli(ctx, nowMs, fetchedAt);
  if (sourceMode === "cli" || cliAttempt.result.status === "ok") {
    return cliAttempt.result;
  }

  // sourceMode === "auto": fall back to OAuth HTTP path if CLI failed or is absent.
  const oauthResult = await fetchClaudeViaOAuth(ctx, nowMs, fetchedAt);
  if (oauthResult.status === "ok" || cliAttempt.binaryMissing) {
    return oauthResult;
  }
  return cliAttempt.result;
}
