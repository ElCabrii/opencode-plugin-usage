import type {
  ExtraQuotaInfo,
  ProviderUsageResult,
  UsageReport,
  UsageWindow,
} from "./types.js";

function formatPercent(value: number): string {
  return Number.isInteger(value) ? `${value}%` : `${value.toFixed(1)}%`;
}

function formatWindowLine(window: UsageWindow): string {
  const prefix = window.group ? `${window.group} — ${window.label}` : window.label;
  const resetParts: string[] = [];
  if (window.resetsIn) resetParts.push(`resets ${window.resetsIn}`);
  if (window.resetsAt) resetParts.push(window.resetsAt);
  const resetText = resetParts.length > 0 ? ` (${resetParts.join(", ")})` : "";
  const limitedTag = window.limited ? " [LIMIT REACHED]" : "";

  return `- ${prefix}: **${formatPercent(window.remainingPercent)} left** (${formatPercent(window.usedPercent)} used)${limitedTag}${resetText}`;
}

function formatExtraLine(extra: ExtraQuotaInfo): string {
  const details: string[] = [];
  if (extra.unlimited) details.push("unlimited");
  if (extra.enabled === false) details.push("disabled");
  if (extra.balance !== undefined) details.push(`balance: ${extra.balance}`);
  if (extra.used !== undefined && extra.limit !== undefined) {
    details.push(`${extra.used} / ${extra.limit}`);
  } else if (extra.used !== undefined) {
    details.push(`used: ${extra.used}`);
  } else if (extra.limit !== undefined) {
    details.push(`limit: ${extra.limit}`);
  }
  if (extra.utilizationPercent !== undefined) {
    details.push(`${formatPercent(extra.utilizationPercent)} used`);
  }
  if (extra.resetsAt) details.push(`resets ${extra.resetsAt}`);
  if (extra.detail) details.push(extra.detail);

  const summary = details.length > 0 ? details.join(", ") : "active";
  return `- ${extra.label}: ${summary}`;
}

function formatProviderSection(result: ProviderUsageResult): string {
  const metaParts: string[] = [];
  if (result.plan) metaParts.push(result.plan);
  if (result.cached) {
    metaParts.push(result.stale ? "cached/stale" : "cached");
  }
  const headingSuffix = metaParts.length > 0 ? ` (${metaParts.join(" · ")})` : "";
  const lines: string[] = [`### ${result.displayName}${headingSuffix}`];

  if (result.status === "unconfigured") {
    lines.push(`- Not configured: ${result.note ?? "No active credentials found."}`);
    return lines.join("\n");
  }

  if (result.status === "error") {
    lines.push(`- Error: ${result.error ?? "Unknown error."}`);
    return lines.join("\n");
  }

  if (result.windows.length === 0) {
    lines.push(`- No active quota windows reported.`);
  } else {
    for (const window of result.windows) {
      lines.push(formatWindowLine(window));
    }
  }

  if (result.extras && result.extras.length > 0) {
    for (const extra of result.extras) {
      lines.push(formatExtraLine(extra));
    }
  }

  if (result.note) {
    lines.push(`- Note: ${result.note}`);
  }

  return lines.join("\n");
}

export function formatUsageReport(report: UsageReport): string {
  const sections = report.providers.map(formatProviderSection);
  return [`## Provider Usage & Remaining Quota`, ...sections].join("\n\n");
}
