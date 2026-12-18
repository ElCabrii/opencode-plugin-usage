import { UsageCache } from "./cache.js";
import { fetchAntigravityUsage } from "./providers/antigravity.js";
import { fetchClaudeUsage } from "./providers/claude.js";
import { fetchOpenAIUsage } from "./providers/openai.js";
import { fetchOpenCodeGoUsage } from "./providers/opencode-go.js";
import type {
  ProviderFetchContext,
  ProviderId,
  ProviderUsageResult,
  UsageReport,
} from "./types.js";

const MAX_STALE_FALLBACK_MS = 15 * 60_000;

type ProviderFetcher = (
  ctx: ProviderFetchContext,
) => Promise<ProviderUsageResult>;

const PROVIDER_FETCHERS: Readonly<Record<ProviderId, ProviderFetcher>> = {
  claude: fetchClaudeUsage,
  openai: fetchOpenAIUsage,
  antigravity: fetchAntigravityUsage,
  "opencode-go": fetchOpenCodeGoUsage,
};

export interface UsageQueryOptions {
  readonly provider?: ProviderId | "all";
  readonly refresh?: boolean;
}

export class UsageService {
  private readonly cache = new UsageCache();

  async query(
    ctx: ProviderFetchContext,
    options: UsageQueryOptions = {},
  ): Promise<UsageReport> {
    const requested: readonly ProviderId[] =
      !options.provider || options.provider === "all"
        ? ctx.config.providers
        : [options.provider];

    const providers = await Promise.all(
      requested.map((providerId) =>
        this.fetchOne(providerId, ctx, Boolean(options.refresh)),
      ),
    );

    return {
      fetchedAt: new Date(ctx.now()).toISOString(),
      providers,
    };
  }

  clearCache(): void {
    this.cache.clear();
  }

  private async fetchOne(
    provider: ProviderId,
    ctx: ProviderFetchContext,
    forceRefresh: boolean,
  ): Promise<ProviderUsageResult> {
    const ttlMs = ctx.config.cacheTtlSeconds * 1000;
    const nowMs = ctx.now();

    if (!forceRefresh) {
      const cached = this.cache.getFresh(provider, ttlMs, nowMs);
      if (cached) return cached;
    }

    const fetcher = PROVIDER_FETCHERS[provider];
    const result = await fetcher(ctx);

    if (result.status === "ok") {
      this.cache.set(provider, result, ctx.now());
      return result;
    }

    // If rate-limited (e.g. Anthropic's strict /api/oauth/usage limiter), return
    // a recent cached snapshot rather than failing completely.
    if (result.rateLimited) {
      const stale = this.cache.getStale(
        provider,
        MAX_STALE_FALLBACK_MS,
        ctx.now(),
      );
      if (stale) {
        return {
          ...stale,
          note: [
            stale.note,
            `Live refresh was rate-limited (HTTP 429); showing cached snapshot from ${stale.fetchedAt}.`,
          ]
            .filter(Boolean)
            .join(" "),
        };
      }
    }

    return result;
  }
}
