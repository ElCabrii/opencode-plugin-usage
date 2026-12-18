import type { ProviderId, ProviderUsageResult } from "./types.js";

interface CacheEntry {
  readonly result: ProviderUsageResult;
  readonly storedAtMs: number;
}

export class UsageCache {
  private readonly entries = new Map<ProviderId, CacheEntry>();

  getFresh(
    provider: ProviderId,
    ttlMs: number,
    nowMs: number,
  ): ProviderUsageResult | undefined {
    if (ttlMs <= 0) return undefined;
    const entry = this.entries.get(provider);
    if (!entry) return undefined;
    if (nowMs - entry.storedAtMs > ttlMs) return undefined;
    return {
      ...entry.result,
      cached: true,
    };
  }

  getStale(
    provider: ProviderId,
    maxStaleMs: number,
    nowMs: number,
  ): ProviderUsageResult | undefined {
    const entry = this.entries.get(provider);
    if (!entry) return undefined;
    if (nowMs - entry.storedAtMs > maxStaleMs) return undefined;
    return {
      ...entry.result,
      cached: true,
      stale: true,
    };
  }

  set(provider: ProviderId, result: ProviderUsageResult, nowMs: number): void {
    // Only cache successful lookups so transient errors don't stick.
    if (result.status !== "ok") return;
    this.entries.set(provider, { result, storedAtMs: nowMs });
  }

  clear(): void {
    this.entries.clear();
  }
}
