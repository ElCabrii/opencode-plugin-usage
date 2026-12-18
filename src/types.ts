export const ALL_PROVIDERS = [
  "claude",
  "openai",
  "antigravity",
  "opencode-go",
] as const;

export type ProviderId = (typeof ALL_PROVIDERS)[number];

export type ProviderStatus = "ok" | "unconfigured" | "error";

export type ProviderSourceMode = "cli" | "oauth" | "auto";

export interface UsageWindow {
  readonly id: string;
  readonly label: string;
  readonly group?: string;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly limited?: boolean;
  readonly resetsAt?: string;
  readonly resetsIn?: string;
  readonly windowSeconds?: number;
  readonly detail?: string;
}

export interface ExtraQuotaInfo {
  readonly label: string;
  readonly enabled?: boolean;
  readonly unlimited?: boolean;
  readonly balance?: string;
  readonly used?: string;
  readonly limit?: string;
  readonly utilizationPercent?: number;
  readonly resetsAt?: string;
  readonly detail?: string;
}

export interface ProviderUsageResult {
  readonly provider: ProviderId;
  readonly displayName: string;
  readonly status: ProviderStatus;
  readonly plan?: string;
  readonly source?: string;
  readonly windows: readonly UsageWindow[];
  readonly extras?: readonly ExtraQuotaInfo[];
  readonly note?: string;
  readonly error?: string;
  readonly rateLimited?: boolean;
  readonly fetchedAt: string;
  readonly cached?: boolean;
  readonly stale?: boolean;
}

export interface UsageReport {
  readonly fetchedAt: string;
  readonly providers: readonly ProviderUsageResult[];
}

export type ResolvedCredential =
  | {
      readonly type: "oauth";
      readonly methodID?: string;
      readonly access: string;
      readonly refresh?: string;
      readonly expires?: number;
      readonly metadata?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: "key";
      readonly key: string;
      readonly metadata?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: "external";
      readonly methodID: string;
      readonly metadata?: Readonly<Record<string, unknown>>;
    };

export interface PluginConfig {
  readonly cacheTtlSeconds: number;
  readonly timeoutMs: number;
  readonly providers: readonly ProviderId[];
  readonly claudeSource: ProviderSourceMode;
  readonly openaiSource: ProviderSourceMode;
  readonly antigravitySource: ProviderSourceMode;
  readonly claudePath?: string;
  readonly codexPath?: string;
  readonly agyPath?: string;
  readonly opencodePath?: string;
  readonly claudeProbeDir?: string;
  readonly claudeCredentialsPath?: string;
  readonly codexAuthPath?: string;
  readonly antigravityAccountsPath?: string;
}

export interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
) => Promise<ExecResult>;

export interface ClaudePtyProbeOptions {
  readonly claudeBinary: string;
  readonly probeDir: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface ClaudePtyProbeResult {
  readonly rawOutput: string;
  readonly renderedScreen?: string;
}

export type ClaudePtyProbeFn = (
  options: ClaudePtyProbeOptions,
) => Promise<ClaudePtyProbeResult>;

export interface CodexRpcOptions {
  readonly codexBinary: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface CodexRpcResult {
  readonly account?: unknown;
  readonly rateLimits: unknown;
}

export type CodexRpcFn = (options: CodexRpcOptions) => Promise<CodexRpcResult>;

export interface ProviderFetchContext {
  readonly config: PluginConfig;
  readonly signal?: AbortSignal;
  readonly now: () => number;
  readonly resolveCredential: (
    integrationId: string,
  ) => Promise<ResolvedCredential | undefined>;
  readonly fetchImpl: typeof fetch;
  readonly execFileImpl: ExecFileFn;
  readonly claudePtyProbeImpl?: ClaudePtyProbeFn;
  readonly codexRpcImpl?: CodexRpcFn;
}
