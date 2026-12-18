import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { CodexRpcError, runCodexAppServerRpc } from "../src/codex-rpc.js";
import { formatUsageReport } from "../src/format.js";
import plugin, { PLUGIN_ID, TOOL_NAME } from "../src/index.js";
import { fetchAntigravityUsage } from "../src/providers/antigravity.js";
import {
  fetchClaudeUsage,
  normalizeClaudeResetText,
  parseClaudeCliUsageOutput,
} from "../src/providers/claude.js";
import {
  fetchOpenAIUsage,
  formatCodexPlanName,
  parseCodexRpcRateLimits,
} from "../src/providers/openai.js";
import { fetchOpenCodeGoUsage } from "../src/providers/opencode-go.js";
import {
  cleanupClaudeProbeTranscripts,
  encodeClaudeProjectDir,
  renderVt100Screen,
} from "../src/pty.js";
import { UsageService } from "../src/service.js";
import {
  ALL_PROVIDERS,
  type PluginConfig,
  type ProviderFetchContext,
  type ResolvedCredential,
} from "../src/types.js";
import { parsePluginConfig } from "../src/utils.js";

const NOW_MS = Date.parse("2026-12-18T06:00:00.000Z");

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(
    JSON.stringify({ alg: "none", typ: "JWT" }),
  ).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeEnoentError(bin: string): NodeJS.ErrnoException {
  const err = new Error(`spawn ${bin} ENOENT`) as NodeJS.ErrnoException;
  err.code = "ENOENT";
  return err;
}

function makeCtx(
  overrides: Partial<ProviderFetchContext> & {
    configOverrides?: Partial<PluginConfig>;
  } = {},
): ProviderFetchContext {
  const { configOverrides, ...rest } = overrides;
  return {
    config: {
      cacheTtlSeconds: 60,
      timeoutMs: 5000,
      providers: [...ALL_PROVIDERS],
      claudeSource: "cli",
      openaiSource: "cli",
      antigravitySource: "cli",
      claudePath: "/nonexistent/claude",
      codexPath: "/nonexistent/codex",
      agyPath: "/nonexistent/agy",
      claudeCredentialsPath: "/nonexistent/claude-creds.json",
      codexAuthPath: "/nonexistent/codex-auth.json",
      antigravityAccountsPath: "/nonexistent/antigravity-accounts.json",
      ...configOverrides,
    },
    now: () => NOW_MS,
    resolveCredential: async () => undefined,
    fetchImpl: async () => {
      throw new Error("unexpected fetch call");
    },
    execFileImpl: async () => {
      throw makeEnoentError("exec");
    },
    claudePtyProbeImpl: async ({ claudeBinary }) => {
      throw makeEnoentError(claudeBinary);
    },
    codexRpcImpl: async ({ codexBinary }) => {
      throw makeEnoentError(codexBinary);
    },
    ...rest,
  };
}

describe("Plugin config defaults", () => {
  it("defaults all three provider sources to cli and parses custom paths", () => {
    const defaults = parsePluginConfig(undefined);
    assert.equal(defaults.claudeSource, "cli");
    assert.equal(defaults.openaiSource, "cli");
    assert.equal(defaults.antigravitySource, "cli");
    assert.equal(defaults.claudePath, undefined);
    assert.equal(defaults.codexPath, undefined);
    assert.equal(defaults.claudeProbeDir, undefined);

    const custom = parsePluginConfig({
      claudeSource: "auto",
      openaiSource: "oauth",
      antigravitySource: "invalid-mode",
      claudePath: "/custom/claude",
      codexPath: "/custom/codex",
      claudeProbeDir: "~/my-probe",
    });
    assert.equal(custom.claudeSource, "auto");
    assert.equal(custom.openaiSource, "oauth");
    assert.equal(custom.antigravitySource, "cli");
    assert.equal(custom.claudePath, "/custom/claude");
    assert.equal(custom.codexPath, "/custom/codex");
    assert.equal(custom.claudeProbeDir, "~/my-probe");
  });
});

describe("Default CLI-only safety invariant", () => {
  it("never calls fetchImpl or resolveCredential in default cli mode for Claude, OpenAI, and Antigravity", async () => {
    let fetchCalls = 0;
    let credentialCalls = 0;

    const dir = await mkdtemp(path.join(tmpdir(), "oc-usage-safe-"));
    const claudeCredFile = path.join(dir, ".credentials.json");
    const codexAuthFile = path.join(dir, "auth.json");
    const agyAccountsFile = path.join(dir, "antigravity-accounts.json");

    await writeFile(
      claudeCredFile,
      JSON.stringify({ claudeAiOauth: { accessToken: "secret-claude" } }),
    );
    await writeFile(
      codexAuthFile,
      JSON.stringify({ tokens: { access_token: "secret-codex" } }),
    );
    await writeFile(
      agyAccountsFile,
      JSON.stringify({ accounts: [{ accessToken: "secret-agy" }] }),
    );

    try {
      const ctx = makeCtx({
        configOverrides: {
          claudeCredentialsPath: claudeCredFile,
          codexAuthPath: codexAuthFile,
          antigravityAccountsPath: agyAccountsFile,
        },
        resolveCredential: async () => {
          credentialCalls++;
          return { type: "oauth", access: "should-never-be-read" };
        },
        fetchImpl: async () => {
          fetchCalls++;
          throw new Error("fetchImpl must never be called in cli mode");
        },
      });

      const [claude, openai, antigravity] = await Promise.all([
        fetchClaudeUsage(ctx),
        fetchOpenAIUsage(ctx),
        fetchAntigravityUsage(ctx),
      ]);

      assert.equal(claude.status, "unconfigured");
      assert.equal(openai.status, "unconfigured");
      assert.equal(antigravity.status, "unconfigured");
      assert.equal(fetchCalls, 0);
      assert.equal(credentialCalls, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Claude provider (CLI PTY default + opt-in OAuth)", () => {
  it("replays VT100/ANSI screen sequences, parses % used/left, scoped weekly rows, extras, strips reset suffixes, and ignores insights", () => {
    // Raw PTY output using CSI <n>G horizontal positioning, SGR color codes, and incremental redraw
    const rawAnsi = [
      "\x1b[2J\x1b[H",
      "\x1b[38;5;246m  Settings  Status  Config  \x1b[1mUsage\x1b[22m  Stats\x1b[39m\r\n\r\n",
      "\x1b[3GCurrent\x1b[11Gsession\r\n",
      "\x1b[3G██████████\x1b[40G63%\x1b[44Gused\r\n",
      "\x1b[3GResets\x1b[10G8:40am\x1b[17G(Europe/Paris)\x1b[32G·\x1b[34G3h\x1b[37G40m\x1b[41Gof\x1b[44G5h\r\n\r\n",
      "\x1b[3GCurrent\x1b[11Gweek\x1b[16G(all\x1b[21Gmodels)\r\n",
      "\x1b[3G█████\x1b[40G75%\x1b[44Gleft\r\n",
      "\x1b[3GResets\x1b[10GDec\x1b[14G23,\x1b[18G10pm\x1b[23G(Europe/Paris)\x1b[38G·\x1b[40Gday\x1b[44G2\x1b[46Gof\x1b[49G7\r\n\r\n",
      "\x1b[3GCurrent week (Sonnet only)\r\n",
      "\x1b[3G██\x1b[40G12% used\r\n",
      "\x1b[3GResets Dec 24, 10pm (Europe/Paris) · day 2 of 7\r\n\r\n",
      "\x1b[3GWhat's contributing to your usage?\r\n",
      "\x1b[3GApproximate · sessions on this computer only\r\n",
      "\x1b[3G85%  Turn off opencode when you don't need it\r\n",
      "\x1b[3G71%  Start fresh when you switch tasks\r\n",
      "\x1b[3GMCP servers             % of usage\r\n",
      "\x1b[3Gopencode                       85%\r\n\r\n",
      "\x1b[3GExtra usage\r\n",
      "\x1b[3G██████                                  14% used\r\n",
      "\x1b[3G$14.00 / $100.00 spent · Resets Jan 1, 2027 (Europe/Paris)\r\n\r\n",
      "\x1b[3GSession\r\n",
      "\x1b[3GEstimated cost: $0.0000\r\n",
    ].join("");

    const rendered = renderVt100Screen(rawAnsi);
    assert.match(rendered, /Current session/);
    assert.match(rendered, /63% used/);

    const parsed = parseClaudeCliUsageOutput(rawAnsi, NOW_MS);
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.windows.length, 3);

    // 1. Current session (63% used -> 37% left, 8:40am Europe/Paris = 07:40Z on 2026-12-18)
    assert.equal(parsed.windows[0]?.id, "five_hour");
    assert.equal(parsed.windows[0]?.label, "5-hour session");
    assert.equal(parsed.windows[0]?.usedPercent, 63);
    assert.equal(parsed.windows[0]?.remainingPercent, 37);
    assert.equal(parsed.windows[0]?.resetsAt, "2026-12-18T07:40:00.000Z");
    assert.equal(parsed.windows[0]?.resetsIn, "in 1h 40m");

    // 2. Current week (all models) printed as 75% left -> 25% used
    assert.equal(parsed.windows[1]?.id, "seven_day");
    assert.equal(parsed.windows[1]?.label, "7-day all models");
    assert.equal(parsed.windows[1]?.usedPercent, 25);
    assert.equal(parsed.windows[1]?.remainingPercent, 75);
    assert.equal(parsed.windows[1]?.resetsAt, "2026-12-23T21:00:00.000Z");

    // 3. Scoped weekly Sonnet
    assert.equal(parsed.windows[2]?.id, "seven_day_sonnet");
    assert.equal(parsed.windows[2]?.label, "7-day Sonnet");
    assert.equal(parsed.windows[2]?.usedPercent, 12);
    assert.equal(parsed.windows[2]?.remainingPercent, 88);

    // Extra usage parsed after insights block; insights percentages (85%, 71%) NOT included
    assert.equal(parsed.extras.length, 1);
    assert.equal(parsed.extras[0]?.label, "Extra usage");
    assert.equal(parsed.extras[0]?.enabled, true);
    assert.equal(parsed.extras[0]?.used, "$14.00");
    assert.equal(parsed.extras[0]?.limit, "$100.00");
    assert.equal(parsed.extras[0]?.utilizationPercent, 14);
  });

  it("ignores 'What's contributing to your limits usage?' and parses Usage credits out-of-credits state", () => {
    const screen = [
      "Current session",
      "10% used",
      "Resets 9:00am (UTC) · 1h 15m of 5h",
      "",
      "What's contributing to your limits usage?",
      "92% Heavy tool use",
      "",
      "Usage credits",
      "You're out of usage credits · /usage-credits to buy more",
    ].join("\n");

    assert.equal(
      normalizeClaudeResetText("Resets 9:00am (UTC) · 1h 15m of 5h"),
      "9:00am (UTC)",
    );
    assert.equal(
      normalizeClaudeResetText("Resets Dec 23, 10pm (Europe/Paris) · day 2 of 7"),
      "Dec 23, 10pm (Europe/Paris)",
    );

    const parsed = parseClaudeCliUsageOutput(screen, NOW_MS);
    assert.equal(parsed.windows.length, 1);
    assert.equal(parsed.windows[0]?.remainingPercent, 90);
    assert.equal(parsed.extras.length, 1);
    assert.equal(parsed.extras[0]?.label, "Usage credits");
    assert.equal(parsed.extras[0]?.enabled, false);
    assert.equal(parsed.extras[0]?.detail, "Out of usage credits");
  });

  it("surfaces CLI auth and rate-limit errors cleanly", async () => {
    const authRes = await fetchClaudeUsage(
      makeCtx({
        configOverrides: { claudePath: "/usr/bin/claude" },
        claudePtyProbeImpl: async () => ({
          rawOutput: "",
          renderedScreen: "Not logged in. Please run /login to authenticate.",
        }),
      }),
    );
    assert.equal(authRes.status, "error");
    assert.equal(authRes.source, "claude-cli");
    assert.match(authRes.error ?? "", /claude auth login/);

    const rateRes = await fetchClaudeUsage(
      makeCtx({
        configOverrides: { claudePath: "/usr/bin/claude" },
        claudePtyProbeImpl: async () => ({
          rawOutput: "",
          renderedScreen: "Error: rate limit exceeded (429)",
        }),
      }),
    );
    assert.equal(rateRes.status, "error");
    assert.equal(rateRes.rateLimited, true);
  });

  it("returns ok with source 'claude-cli' via injected PTY probe", async () => {
    let seenTimeout = 0;
    const result = await fetchClaudeUsage(
      makeCtx({
        configOverrides: { claudePath: "/usr/bin/claude", timeoutMs: 5000 },
        claudePtyProbeImpl: async (opts) => {
          seenTimeout = opts.timeoutMs;
          return {
            rawOutput: "",
            renderedScreen: [
              "Current session",
              "40% used",
              "Resets 10:00am (UTC)",
              "",
              "Current week (all models)",
              "20% used",
              "Resets Dec 24, 10:00am (UTC)",
            ].join("\n"),
          };
        },
      }),
    );

    assert.equal(result.status, "ok");
    assert.equal(result.source, "claude-cli");
    assert.equal(seenTimeout, 15_000);
    assert.equal(result.windows.length, 2);
    assert.equal(result.windows[0]?.remainingPercent, 60);
    assert.equal(result.windows[1]?.remainingPercent, 80);
  });

  it("cleans up probe .jsonl transcripts without touching other project directories", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "oc-usage-cleanup-"));
    const probeDir = path.join(tempRoot, "my.probe", "dir");
    const claudeConfigDir = path.join(tempRoot, ".claude");
    const encoded = encodeClaudeProjectDir(probeDir);
    const probeProjectDir = path.join(claudeConfigDir, "projects", encoded);
    const otherProjectDir = path.join(
      claudeConfigDir,
      "projects",
      "-home-user-real-project",
    );

    await mkdir(probeProjectDir, { recursive: true });
    await mkdir(otherProjectDir, { recursive: true });
    await writeFile(path.join(probeProjectDir, "session-1.jsonl"), "{}\n");
    await writeFile(path.join(otherProjectDir, "keep.jsonl"), "{}\n");

    try {
      await cleanupClaudeProbeTranscripts(probeDir, claudeConfigDir);

      const remainingDirs = await readdir(
        path.join(claudeConfigDir, "projects"),
      );
      assert.deepEqual(remainingDirs, ["-home-user-real-project"]);
      const otherFiles = await readdir(otherProjectDir);
      assert.deepEqual(otherFiles, ["keep.jsonl"]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("parses five_hour, seven_day, model windows, and extra_usage in explicit oauth mode", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "oc-usage-claude-"));
    const credFile = path.join(dir, ".credentials.json");
    await writeFile(
      credFile,
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "test-claude-token",
          subscriptionType: "max",
          rateLimitTier: "default_claude_max_5x",
          expiresAt: NOW_MS + 3_600_000,
        },
      }),
    );

    let capturedHeaders: Record<string, string> = {};
    try {
      const result = await fetchClaudeUsage(
        makeCtx({
          configOverrides: {
            claudeSource: "oauth",
            claudeCredentialsPath: credFile,
          },
          execFileImpl: async (_file, args) => {
            if (args[0] === "--version") {
              return { stdout: "2.1.339 (Claude Code)\n", stderr: "" };
            }
            throw makeEnoentError("exec");
          },
          fetchImpl: async (_input, init) => {
            capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
            return jsonResponse({
              five_hour: {
                utilization: 37.0,
                resets_at: "2026-12-18T10:30:00.000Z",
              },
              seven_day: {
                utilization: 26.5,
                resets_at: "2026-12-23T06:00:00.000Z",
              },
              seven_day_opus: null,
              seven_day_sonnet: {
                utilization: 12.0,
                resets_at: "2026-12-24T06:00:00.000Z",
              },
              extra_usage: {
                is_enabled: false,
                monthly_limit: null,
                used_credits: null,
                utilization: null,
              },
            });
          },
        }),
      );

      assert.equal(result.status, "ok");
      assert.equal(result.plan, "max / default_claude_max_5x");
      assert.equal(capturedHeaders["anthropic-beta"], "oauth-2025-04-20");
      assert.equal(capturedHeaders.Authorization, "Bearer test-claude-token");
      assert.equal(
        capturedHeaders["User-Agent"],
        "claude-cli/2.1.339 (external, cli)",
      );
      assert.equal(result.windows.length, 3);
      assert.equal(result.windows[0]?.id, "five_hour");
      assert.equal(result.windows[0]?.remainingPercent, 63);
      assert.equal(result.windows[0]?.resetsIn, "in 4h 30m");
      assert.equal(result.windows[1]?.remainingPercent, 73.5);
      assert.equal(result.windows[2]?.label, "7-day Sonnet");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("marks HTTP 429 as rateLimited in explicit oauth mode", async () => {
    const result = await fetchClaudeUsage(
      makeCtx({
        configOverrides: { claudeSource: "oauth" },
        resolveCredential: async (id) =>
          id === "anthropic"
            ? { type: "oauth", access: "tok" }
            : undefined,
        fetchImpl: async () => jsonResponse({ error: "rate_limited" }, 429),
      }),
    );

    assert.equal(result.status, "error");
    assert.equal(result.rateLimited, true);
  });
});

describe("OpenAI provider (Codex app-server RPC default + opt-in OAuth)", () => {
  it("performs real stdio JSON-RPC handshake, skips notifications, tolerates account/read error, and parses rateLimits", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "oc-usage-codex-rpc-"));
    const mockCodex = path.join(dir, "mock-codex.mjs");
    await writeFile(
      mockCodex,
      `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let sawInitialized = false;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    // Emit noise and an interleaved notification before the response
    process.stdout.write("starting codex app-server...\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "server/ready", params: {} }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "codex" } } }) + "\\n");
  } else if (msg.method === "initialized") {
    sawInitialized = true;
  } else if (msg.method === "account/read") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { account: { type: "chatgpt", planType: "prolite" } } }) + "\\n");
  } else if (msg.method === "account/rateLimits/read") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "account/rateLimits/updated", params: {} }) + "\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        rateLimits: {
          limitId: "codex",
          planType: sawInitialized ? "prolite" : "unknown",
          primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: ${Math.floor(NOW_MS / 1000) + 7200} },
          secondary: { usedPercent: 45, windowDurationMins: 10080, resetsAt: ${Math.floor(NOW_MS / 1000) + 259200} },
          credits: { hasCredits: true, unlimited: false, balance: "12.50" }
        },
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            primary: { usedPercent: 18, windowDurationMins: 300 }
          },
          "gpt-5-spark": {
            limitId: "gpt-5-spark",
            limitName: "GPT-5 Spark",
            primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: ${Math.floor(NOW_MS / 1000) + 3600} }
          }
        }
      }
    }) + "\\n");
  }
});
`,
    );
    await chmod(mockCodex, 0o755);

    try {
      const result = await fetchOpenAIUsage(
        makeCtx({
          configOverrides: { codexPath: mockCodex, openaiSource: "cli" },
          codexRpcImpl: runCodexAppServerRpc,
        }),
      );

      assert.equal(result.status, "ok");
      assert.equal(result.source, "codex-app-server");
      assert.equal(result.plan, "Pro Lite");
      // Primary codex bucket should not be duplicated; extra GPT-5 Spark bucket included
      assert.equal(result.windows.length, 3);
      assert.equal(result.windows[0]?.id, "primary");
      assert.equal(result.windows[0]?.label, "5h window");
      assert.equal(result.windows[0]?.remainingPercent, 82);
      assert.equal(result.windows[0]?.resetsIn, "in 2h");
      assert.equal(result.windows[1]?.id, "secondary");
      assert.equal(result.windows[1]?.label, "Weekly window");
      assert.equal(result.windows[1]?.remainingPercent, 55);
      assert.equal(result.windows[2]?.group, "GPT-5 Spark");
      assert.equal(result.windows[2]?.remainingPercent, 95);
      assert.equal(result.extras?.[0]?.label, "Credits");
      assert.equal(result.extras?.[0]?.balance, "12.50");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("times out and cleans up a hanging codex app-server child process", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "oc-usage-codex-hang-"));
    const hangingCodex = path.join(dir, "hang-codex.mjs");
    await writeFile(
      hangingCodex,
      `#!/usr/bin/env node
// Never replies to initialize; ignores stdin to test timeout + SIGTERM cleanup
setInterval(() => {}, 10000);
`,
    );
    await chmod(hangingCodex, 0o755);

    try {
      await assert.rejects(
        () =>
          runCodexAppServerRpc({
            codexBinary: hangingCodex,
            timeoutMs: 250,
          }),
        /timed out/i,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("maps plan names and handles missing codex binary and auth errors cleanly", async () => {
    assert.equal(formatCodexPlanName("pro"), "Pro");
    assert.equal(formatCodexPlanName("prolite"), "Pro Lite");
    assert.equal(formatCodexPlanName("plus"), "Plus");

    const parsedFallback = parseCodexRpcRateLimits(
      {
        rateLimits: {
          primary: { usedPercent: 30, windowDurationMins: 300 },
        },
      },
      { account: { planType: "pro" } },
      NOW_MS,
    );
    assert.equal(parsedFallback.plan, "Pro");
    assert.equal(parsedFallback.windows[0]?.remainingPercent, 70);

    const missingRes = await fetchOpenAIUsage(makeCtx());
    assert.equal(missingRes.status, "unconfigured");
    assert.match(missingRes.note ?? "", /@openai\/codex/);
    assert.match(missingRes.note ?? "", /codex login/);

    const loginErr = await fetchOpenAIUsage(
      makeCtx({
        configOverrides: { codexPath: "/usr/bin/codex" },
        codexRpcImpl: async () => {
          throw new CodexRpcError("Not logged in", -32001);
        },
      }),
    );
    assert.equal(loginErr.status, "unconfigured");
    assert.match(loginErr.note ?? "", /codex login/);
  });

  it("resolves OpenCode OAuth credential, extracts ChatGPT-Account-Id from JWT, and parses windows in explicit oauth mode", async () => {
    const jwt = makeJwt({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_12345" },
    });

    let capturedHeaders: Record<string, string> = {};
    const result = await fetchOpenAIUsage(
      makeCtx({
        configOverrides: { openaiSource: "oauth" },
        resolveCredential: async (
          id,
        ): Promise<ResolvedCredential | undefined> =>
          id === "openai" ? { type: "oauth", access: jwt } : undefined,
        fetchImpl: async (_input, init) => {
          capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
          return jsonResponse({
            plan_type: "plus",
            rate_limit: {
              allowed: true,
              limit_reached: false,
              primary_window: {
                used_percent: 14,
                limit_window_seconds: 18000,
                reset_after_seconds: 14220,
                reset_at: Math.floor(NOW_MS / 1000) + 14220,
              },
              secondary_window: {
                used_percent: 42,
                limit_window_seconds: 604800,
                reset_after_seconds: 345600,
                reset_at: Math.floor(NOW_MS / 1000) + 345600,
              },
            },
            credits: {
              has_credits: false,
              unlimited: false,
              balance: null,
            },
          });
        },
      }),
    );

    assert.equal(result.status, "ok");
    assert.equal(result.plan, "plus");
    assert.equal(capturedHeaders["ChatGPT-Account-Id"], "acct_12345");
    assert.equal(result.windows.length, 2);
    assert.equal(result.windows[0]?.label, "5h window");
    assert.equal(result.windows[0]?.remainingPercent, 86);
    assert.equal(result.windows[1]?.label, "Weekly window");
    assert.equal(result.windows[1]?.remainingPercent, 58);
  });

  it("reports unconfigured clearly when only an OpenAI API key is set in explicit oauth mode", async () => {
    const result = await fetchOpenAIUsage(
      makeCtx({
        configOverrides: { openaiSource: "oauth" },
        resolveCredential: async (id) =>
          id === "openai" ? { type: "key", key: "sk-test" } : undefined,
      }),
    );
    assert.equal(result.status, "unconfigured");
    assert.match(result.note ?? "", /API key/);
  });

  it("prefers codex auth.json when OpenCode uses chatgpt-token-sharing, and explains 401 scope limits in explicit oauth mode", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "oc-usage-codex-"));
    const codexFile = path.join(dir, "auth.json");
    await writeFile(
      codexFile,
      JSON.stringify({
        tokens: {
          access_token: "codex-oauth-token",
          account_id: "acct_codex",
        },
      }),
    );

    try {
      let seenAuth = "";
      const withCodex = await fetchOpenAIUsage(
        makeCtx({
          configOverrides: { openaiSource: "oauth", codexAuthPath: codexFile },
          resolveCredential: async (id) =>
            id === "openai"
              ? {
                  type: "oauth",
                  methodID: "chatgpt-token-sharing",
                  access: "siwc-token",
                }
              : undefined,
          fetchImpl: async (_input, init) => {
            const headers = (init?.headers ?? {}) as Record<string, string>;
            seenAuth = headers.Authorization ?? "";
            return jsonResponse({
              plan_type: "pro",
              rate_limit: {
                allowed: true,
                limit_reached: false,
                primary_window: {
                  used_percent: 25,
                  limit_window_seconds: 18000,
                },
              },
            });
          },
        }),
      );

      assert.equal(seenAuth, "Bearer codex-oauth-token");
      assert.equal(withCodex.status, "ok");
      assert.equal(withCodex.source, "codex-auth-file");
      assert.equal(withCodex.windows[0]?.remainingPercent, 75);

      const withoutCodex = await fetchOpenAIUsage(
        makeCtx({
          configOverrides: { openaiSource: "oauth" },
          resolveCredential: async (id) =>
            id === "openai"
              ? {
                  type: "oauth",
                  methodID: "chatgpt-token-sharing",
                  access: "siwc-token",
                }
              : undefined,
          fetchImpl: async () =>
            jsonResponse({ detail: "rejected_by_access_enforcement" }, 401),
        }),
      );

      assert.equal(withoutCodex.status, "error");
      assert.match(withoutCodex.error ?? "", /token-sharing/);
      assert.match(withoutCodex.error ?? "", /codex login/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Antigravity provider", () => {
  it("parses `agy usage --json` groups and buckets in default cli mode", async () => {
    const agyPayload = {
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              description: "Models within this group: Gemini 4 Neon",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.8599,
                  reset_time: "2026-12-22T15:14:44Z",
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.9884,
                  reset_time: "2026-12-18T10:24:15Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 1,
                },
              ],
            },
          ],
        },
      },
    };

    const result = await fetchAntigravityUsage(
      makeCtx({
        configOverrides: { agyPath: "/usr/bin/agy" },
        execFileImpl: async () => ({
          stdout: JSON.stringify(agyPayload),
          stderr: "",
        }),
      }),
    );

    assert.equal(result.status, "ok");
    assert.equal(result.source, "agy-cli");
    assert.equal(result.windows.length, 3);
    assert.equal(result.windows[0]?.group, "Gemini Models");
    assert.equal(result.windows[0]?.label, "Weekly Limit");
    assert.equal(result.windows[0]?.remainingPercent, 86);
    assert.equal(result.windows[1]?.remainingPercent, 98.8);
    assert.equal(result.windows[2]?.remainingPercent, 100);
  });

  it("falls back to Cloud Code retrieveUserQuotaSummary when agy is missing in opt-in auto mode", async () => {
    const result = await fetchAntigravityUsage(
      makeCtx({
        configOverrides: { antigravitySource: "auto" },
        resolveCredential: async (id) =>
          id === "google" ? { type: "oauth", access: "goog-tok" } : undefined,
        fetchImpl: async () =>
          jsonResponse({
            groups: [
              {
                displayName: "Gemini Models",
                buckets: [
                  {
                    bucketId: "gemini-5h",
                    window: "5h",
                    remainingFraction: 0.75,
                    resetTime: "2026-12-18T09:00:00Z",
                  },
                ],
              },
            ],
          }),
      }),
    );

    assert.equal(result.status, "ok");
    assert.equal(result.windows[0]?.remainingPercent, 75);
    assert.equal(result.windows[0]?.usedPercent, 25);
  });

  it("queries Cloud Code directly in explicit oauth mode without running agy", async () => {
    let execCalled = false;
    const result = await fetchAntigravityUsage(
      makeCtx({
        configOverrides: { antigravitySource: "oauth" },
        execFileImpl: async () => {
          execCalled = true;
          throw makeEnoentError("agy");
        },
        resolveCredential: async (id) =>
          id === "antigravity"
            ? { type: "oauth", access: "ag-tok" }
            : undefined,
        fetchImpl: async () =>
          jsonResponse({
            groups: [
              {
                displayName: "Gemini Models",
                buckets: [
                  {
                    bucketId: "gemini-5h",
                    window: "5h",
                    remainingFraction: 0.5,
                  },
                ],
              },
            ],
          }),
      }),
    );

    assert.equal(execCalled, false);
    assert.equal(result.status, "ok");
    assert.equal(result.windows[0]?.remainingPercent, 50);
  });
});

describe("OpenCode Go provider", () => {
  it("parses `opencode api experimental.usage.limits` response including budgets", async () => {
    const result = await fetchOpenCodeGoUsage(
      makeCtx({
        configOverrides: { opencodePath: "/usr/bin/opencode" },
        execFileImpl: async () => ({
          stdout: JSON.stringify({
            data: {
              workspace: { id: "wrk_1", name: "Default" },
              go: {
                rolling: {
                  percent: 0,
                  limited: false,
                  resetsAt: NOW_MS + 18_000_000,
                },
                weekly: {
                  percent: 28,
                  limited: false,
                  resetsAt: NOW_MS + 259_200_000,
                },
                monthly: {
                  percent: 32,
                  limited: false,
                  resetsAt: NOW_MS + 1_296_000_000,
                },
              },
              budgets: [
                {
                  id: "b1",
                  limit: 100,
                  spent: 25.5,
                  scope: "each",
                  per: "set",
                  resetsAt: NOW_MS + 1_296_000_000,
                },
              ],
            },
          }),
          stderr: "",
        }),
      }),
    );

    assert.equal(result.status, "ok");
    assert.equal(result.plan, "Workspace: Default");
    assert.equal(result.windows.length, 3);
    assert.equal(result.windows[0]?.remainingPercent, 100);
    assert.equal(result.windows[1]?.remainingPercent, 72);
    assert.equal(result.windows[2]?.remainingPercent, 68);
    assert.equal(result.extras?.[0]?.used, "$25.50");
    assert.equal(result.extras?.[0]?.limit, "$100.00");
  });

  it("uses direct zen/go/v1/usage endpoint when an explicit opencode-go API key is configured", async () => {
    let calledUrl = "";
    const result = await fetchOpenCodeGoUsage(
      makeCtx({
        resolveCredential: async (id) =>
          id === "opencode-go" ? { type: "key", key: "oc_sk_123" } : undefined,
        fetchImpl: async (input) => {
          calledUrl = String(input);
          return jsonResponse({
            usage: {
              rolling: {
                status: "ok",
                percent: 10,
                resetsAt: "2026-12-18T11:00:00Z",
              },
              weekly: {
                status: "ok",
                percent: 45,
                resetsAt: "2026-12-21T00:00:00Z",
              },
              monthly: {
                status: "ok",
                percent: 50,
                resetsAt: "2027-01-01T00:00:00Z",
              },
            },
          });
        },
      }),
    );

    assert.equal(calledUrl, "https://opencode.ai/zen/go/v1/usage");
    assert.equal(result.status, "ok");
    assert.equal(result.windows[0]?.remainingPercent, 90);
    assert.equal(result.windows[1]?.remainingPercent, 55);
  });
});

describe("UsageService caching & formatting", () => {
  it("caches successful responses, supports refresh, and falls back to stale cache on 429", async () => {
    const service = new UsageService();
    let calls = 0;
    let currentTime = NOW_MS;

    const ctx = makeCtx({
      configOverrides: { claudeSource: "oauth" },
      now: () => currentTime,
      resolveCredential: async (id) =>
        id === "anthropic" ? { type: "oauth", access: "tok" } : undefined,
      fetchImpl: async () => {
        calls++;
        if (calls === 1) {
          return jsonResponse({
            five_hour: { utilization: 20, resets_at: "2026-12-18T10:00:00Z" },
          });
        }
        return jsonResponse({ error: "rate_limited" }, 429);
      },
    });

    // 1. Live fetch
    const first = await service.query(ctx, { provider: "claude" });
    assert.equal(calls, 1);
    assert.equal(first.providers[0]?.cached, undefined);
    assert.equal(first.providers[0]?.windows[0]?.remainingPercent, 80);

    // 2. Cached hit within TTL
    currentTime += 10_000;
    const second = await service.query(ctx, { provider: "claude" });
    assert.equal(calls, 1);
    assert.equal(second.providers[0]?.cached, true);

    // 3. Force refresh hits 429 -> returns stale cached snapshot with note
    currentTime += 70_000;
    const third = await service.query(ctx, {
      provider: "claude",
      refresh: true,
    });
    assert.equal(calls, 2);
    assert.equal(third.providers[0]?.status, "ok");
    assert.equal(third.providers[0]?.stale, true);
    assert.match(third.providers[0]?.note ?? "", /429/);

    const formatted = formatUsageReport(third);
    assert.match(formatted, /### Claude/);
    assert.match(formatted, /80% left/);
  });
});

describe("OpenCode v2 plugin wiring", () => {
  it("registers provider_usage via ctx.tool.transform and returns strictly JSON-safe output", async () => {
    assert.equal(plugin.id, PLUGIN_ID);

    let addedTool:
      | {
          name: string;
          execute: (
            input: unknown,
            ctx: { signal: AbortSignal },
          ) => Promise<{ content?: unknown; output?: unknown }>;
        }
      | undefined;
    let disposed = false;

    const fakeCtx = {
      options: {
        providers: ["claude"],
        claudePath: "/nonexistent/claude",
        claudeCredentialsPath: "/nonexistent/creds.json",
      },
      integration: {
        connection: {
          active: async () => undefined,
          resolve: async () => undefined,
        },
      },
      tool: {
        transform: async (
          cb: (editor: { add: (t: unknown) => void }) => void,
        ) => {
          cb({
            add: (t: unknown) => {
              addedTool = t as typeof addedTool;
            },
          });
          return {
            dispose: async () => {
              disposed = true;
            },
          };
        },
      },
    };

    const cleanup = await plugin.setup(fakeCtx as never);
    assert.ok(addedTool, "expected provider_usage tool to be registered");
    assert.equal(addedTool.name, TOOL_NAME);

    const result = await addedTool.execute(
      { provider: "claude" },
      { signal: new AbortController().signal },
    );
    assert.equal(typeof result.content, "string");
    assert.ok(result.output && typeof result.output === "object");

    // Verify no `undefined` property values exist anywhere in `output` (OpenCode Code Mode requires strict JSON).
    const assertStrictJson = (val: unknown, at = "$"): void => {
      assert.notEqual(val, undefined, `unexpected undefined at ${at}`);
      if (Array.isArray(val)) {
        val.forEach((item, i) => assertStrictJson(item, `${at}[${i}]`));
      } else if (val && typeof val === "object") {
        for (const [k, v] of Object.entries(val)) {
          assertStrictJson(v, `${at}.${k}`);
        }
      }
    };
    assertStrictJson(result.output);

    if (typeof cleanup === "function") {
      await cleanup();
    }
    assert.equal(disposed, true);
  });
});
