import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type {
  ExecResult,
  PluginConfig,
  ProviderId,
  ProviderSourceMode,
} from "./types.js";
import { ALL_PROVIDERS } from "./types.js";

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.min(100, Math.max(0, value));
  return Math.round(clamped * 10) / 10;
}

export function usedToRemaining(usedPercent: number): {
  usedPercent: number;
  remainingPercent: number;
} {
  const used = clampPercent(usedPercent);
  const remaining = clampPercent(100 - used);
  return { usedPercent: used, remainingPercent: remaining };
}

export function remainingFractionToPercents(fraction: number): {
  usedPercent: number;
  remainingPercent: number;
} {
  const remaining = clampPercent(fraction * 100);
  const used = clampPercent(100 - remaining);
  return { usedPercent: used, remainingPercent: remaining };
}

export function normalizeTimestamp(
  value: string | number | null | undefined,
): string | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    // Heuristic: values < 1e12 are Unix seconds; >= 1e12 are Unix milliseconds.
    const ms = value < 1e12 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function formatRelativeReset(
  isoTimestamp: string | undefined,
  nowMs: number,
): string | undefined {
  if (!isoTimestamp) return undefined;
  const targetMs = Date.parse(isoTimestamp);
  if (Number.isNaN(targetMs)) return undefined;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return "now";

  const totalMinutes = Math.floor(diffMs / 60_000);
  if (totalMinutes < 1) {
    const seconds = Math.max(1, Math.ceil(diffMs / 1000));
    return `in ${seconds}s`;
  }

  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) {
    return hours > 0 ? `in ${days}d ${hours}h` : `in ${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `in ${hours}h ${minutes}m` : `in ${hours}h`;
  }
  return `in ${minutes}m`;
}

export function formatWindowDuration(seconds: number | undefined): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return "Window";
  const hours = seconds / 3600;
  if (hours < 24) {
    const rounded = Math.round(hours * 10) / 10;
    return `${rounded}h window`;
  }
  const days = Math.round((hours / 24) * 10) / 10;
  if (days === 7) return "Weekly window";
  return `${days}d window`;
}

export function decodeJwtPayload(
  token: string,
): Record<string, unknown> | undefined {
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  const payload = parts[1];
  if (!payload) return undefined;
  try {
    const padded = payload.replace(/-/g, "+").replace(/_/g, "/");
    const json = Buffer.from(padded, "base64").toString("utf8");
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readString(
  obj: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  if (!obj) return undefined;
  const val = obj[key];
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

export function readNumber(
  obj: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  if (!obj) return undefined;
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

export function readBoolean(
  obj: Record<string, unknown> | undefined,
  key: string,
): boolean | undefined {
  if (!obj) return undefined;
  const val = obj[key];
  return typeof val === "boolean" ? val : undefined;
}

export function expandHome(filePath: string): string {
  if (filePath === "~") return homedir();
  if (filePath.startsWith("~/")) {
    return path.join(homedir(), filePath.slice(2));
  }
  return filePath;
}

export function combineSignals(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const onParentAbort = () => {
    controller.abort(parentSignal?.reason ?? new Error("Aborted"));
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

export class HttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, statusText: string, body: string) {
    super(`HTTP ${status}${statusText ? ` ${statusText}` : ""}`);
    this.name = "HttpError";
    this.status = status;
    this.body = body;
  }
}

export async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
): Promise<unknown> {
  const { signal, cleanup } = combineSignals(options.timeoutMs, options.signal);
  try {
    const response = await fetchImpl(url, { ...init, signal });
    const text = await response.text();
    if (!response.ok) {
      throw new HttpError(response.status, response.statusText, text.slice(0, 500));
    }
    if (!text.trim()) return {};
    return JSON.parse(text) as unknown;
  } finally {
    cleanup();
  }
}

export function defaultExecFile(
  file: string,
  args: readonly string[],
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        timeout: options.timeoutMs,
        signal: options.signal,
        maxBuffer: 2 * 1024 * 1024,
        env: process.env,
      },
      (error, stdout, stderr) => {
        if (error) {
          const message =
            stderr.trim() ||
            (error instanceof Error ? error.message : String(error));
          const wrapped = new Error(message);
          if (typeof (error as NodeJS.ErrnoException).code === "string") {
            (wrapped as NodeJS.ErrnoException).code = (
              error as NodeJS.ErrnoException
            ).code;
          }
          reject(wrapped);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

export async function resolveBinary(
  configuredPath: string | undefined,
  binaryName: string,
  extraCandidates: readonly string[],
): Promise<string> {
  if (configuredPath) return expandHome(configuredPath);

  const pathDirs = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean);
  const candidates = [
    ...pathDirs.map((dir) => path.join(dir, binaryName)),
    ...extraCandidates.map(expandHome),
  ];

  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // continue searching
    }
  }
  return binaryName;
}

function parseSourceMode(
  opts: Record<string, unknown>,
  key: string,
): ProviderSourceMode {
  const val = readString(opts, key);
  if (val === "cli" || val === "oauth" || val === "auto") {
    return val;
  }
  return "cli";
}

export function parsePluginConfig(
  rawOptions: Record<string, unknown> | undefined,
): PluginConfig {
  const opts = rawOptions ?? {};

  const cacheTtlRaw = readNumber(opts, "cacheTtlSeconds");
  const cacheTtlSeconds =
    cacheTtlRaw !== undefined && cacheTtlRaw >= 0 ? cacheTtlRaw : 60;

  const timeoutRaw = readNumber(opts, "timeoutMs");
  const timeoutMs =
    timeoutRaw !== undefined && timeoutRaw >= 1000 ? timeoutRaw : 10_000;

  const providersRaw = opts.providers;
  let providers: ProviderId[] = [...ALL_PROVIDERS];
  if (Array.isArray(providersRaw)) {
    const valid = providersRaw.filter(
      (item): item is ProviderId =>
        typeof item === "string" &&
        (ALL_PROVIDERS as readonly string[]).includes(item),
    );
    if (valid.length > 0) {
      providers = valid;
    }
  }

  return {
    cacheTtlSeconds,
    timeoutMs,
    providers,
    claudeSource: parseSourceMode(opts, "claudeSource"),
    openaiSource: parseSourceMode(opts, "openaiSource"),
    antigravitySource: parseSourceMode(opts, "antigravitySource"),
    claudePath: readString(opts, "claudePath"),
    codexPath: readString(opts, "codexPath"),
    agyPath: readString(opts, "agyPath"),
    opencodePath: readString(opts, "opencodePath"),
    claudeProbeDir: readString(opts, "claudeProbeDir"),
    claudeCredentialsPath: readString(opts, "claudeCredentialsPath"),
    codexAuthPath: readString(opts, "codexAuthPath"),
    antigravityAccountsPath: readString(opts, "antigravityAccountsPath"),
  };
}
