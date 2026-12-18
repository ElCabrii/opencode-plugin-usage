# Handoff: Refactor `opencode-plugin-usage` to Official-CLI-Only Safe Defaults

## 1. Objective

Refactor [opencode-plugin-usage](file:///home/gabriel/projects/opencode-plugin-usage) so that **all four providers use their official local CLIs by default**, avoiding third-party OAuth token replay against undocumented Anthropic/OpenAI HTTP endpoints (to eliminate account ban risk):

| Provider | Default Safe Mode (`"cli"`) | Opt-in Direct Mode (`"oauth"` / `"auto"`) |
| --- | --- | --- |
| **Claude** | Official `claude` CLI headless PTY probe (`/usage`) in an isolated probe dir with transcript cleanup | `GET https://api.anthropic.com/api/oauth/usage` (disabled by default) |
| **OpenAI** | Official `codex -s read-only -a never app-server` JSON-RPC (`account/rateLimits/read`) | `GET https://chatgpt.com/backend-api/wham/usage` (disabled by default) |
| **Antigravity** | Official `agy usage --json` *(already works — keep as-is)* | Cloud Code API fallback (disabled by default) |
| **OpenCode Go** | Official `opencode api experimental.usage.limits` *(already works — keep as-is)* | `GET https://opencode.ai/zen/go/v1/usage` (API key only) |

This follows the official-CLI strategies documented in [steipete/CodexBar](https://github.com/steipete/CodexBar) (`docs/claude.md` → `CLI PTY` and `docs/codex.md` → `Codex CLI RPC`).

---

## 2. Current Workspace & Environment State

- **Repository**: `/home/gabriel/projects/opencode-plugin-usage`
- **Build & Tests**: `npm run typecheck`, `npm run build`, `npm test` (currently 11/11 passing, zero runtime dependencies).
- **Host Environment**:
  - OS: Linux
  - OpenCode: `v2.4.6` (`/home/gabriel/.opencode/bin/opencode`)
  - Claude Code CLI: `v2.1.339` (`/home/gabriel/.local/bin/claude`) — authenticated (`~/.claude/.credentials.json` exists)
  - Antigravity CLI: `/home/gabriel/.local/bin/agy` — authenticated (`agy usage --json` returns live Gemini + Claude/GPT buckets)
  - Codex CLI: **not currently installed** (installing `@openai/codex` + `codex login` is up to the user; plugin must return a clean `unconfigured` status when `codex` is absent)
  - Node: `v26.13.1`, Bun: `1.4.4`, Python 3: installed
- **Global Config**: `~/.config/opencode/opencode.json` has **not** been modified yet (do not modify unless the user asks).

### Existing File Map

- [package.json](file:///home/gabriel/projects/opencode-plugin-usage/package.json) — ESM package with `"."` and `"./server"` exports, `@opencode/plugin` as `peerDependency`/`devDependency`.
- [src/types.ts](file:///home/gabriel/projects/opencode-plugin-usage/src/types.ts) — Shared types (`ProviderId`, `UsageWindow`, `ProviderUsageResult`, `PluginConfig`, `ProviderFetchContext`).
- [src/utils.ts](file:///home/gabriel/projects/opencode-plugin-usage/src/utils.ts) — Config parser, timestamp/percent helpers, `fetchJson`, `defaultExecFile`, `resolveBinary`.
- [src/cache.ts](file:///home/gabriel/projects/opencode-plugin-usage/src/cache.ts) — TTL cache with stale-on-429 fallback.
- [src/service.ts](file:///home/gabriel/projects/opencode-plugin-usage/src/service.ts) — Parallel query orchestrator + cache layer.
- [src/format.ts](file:///home/gabriel/projects/opencode-plugin-usage/src/format.ts) — Markdown formatter for LLM consumption.
- [src/index.ts](file:///home/gabriel/projects/opencode-plugin-usage/src/index.ts) — OpenCode v2 `Plugin.define` entrypoint registering `provider_usage`.
- [src/providers/claude.ts](file:///home/gabriel/projects/opencode-plugin-usage/src/providers/claude.ts) — Currently uses direct OAuth HTTP. **Refactor primary path to `claude` CLI PTY `/usage`.**
- [src/providers/openai.ts](file:///home/gabriel/projects/opencode-plugin-usage/src/providers/openai.ts) — Currently uses direct `wham/usage` HTTP. **Refactor primary path to `codex app-server` JSON-RPC.**
- [src/providers/antigravity.ts](file:///home/gabriel/projects/opencode-plugin-usage/src/providers/antigravity.ts) — Uses `agy usage --json` first; **gate Cloud Code HTTP fallback behind `antigravitySource`.**
- [src/providers/opencode-go.ts](file:///home/gabriel/projects/opencode-plugin-usage/src/providers/opencode-go.ts) — Uses `opencode api experimental.usage.limits` first. **Keep as-is.**
- [tests/usage.test.ts](file:///home/gabriel/projects/opencode-plugin-usage/tests/usage.test.ts) — Unit tests using `node:test`.

---

## 3. Detailed Implementation Requirements

### A. Plugin Configuration (`src/types.ts`, `src/utils.ts`)

Add per-provider source selection and binary path options to `PluginConfig` and `parsePluginConfig`:

```ts
export type ProviderSourceMode = "cli" | "oauth" | "auto";
```

Add to `PluginConfig`:
- `claudeSource: ProviderSourceMode` — **default `"cli"`**
- `openaiSource: ProviderSourceMode` — **default `"cli"`**
- `antigravitySource: ProviderSourceMode` — **default `"cli"`**
- `claudePath?: string`
- `codexPath?: string`
- `claudeProbeDir?: string` (default: `~/.cache/opencode-plugin-usage/claude-probe`)

**Strict safety invariant**:
- When a provider's source is `"cli"` (the default), it must **never** read `~/.claude/.credentials.json`, `~/.codex/auth.json`, or OpenCode OAuth tokens, and must **never** call `api.anthropic.com/api/oauth/usage`, `chatgpt.com/backend-api/wham/usage`, or `cloudcode-pa.googleapis.com`.
- `"oauth"` uses only the direct OAuth HTTP path.
- `"auto"` tries `"cli"` first, then falls back to `"oauth"`.

Add an injectable PTY runner and/or RPC runner to `ProviderFetchContext` so unit tests can mock PTY captures and JSON-RPC streams deterministically without spawning real CLIs.

---

### B. Claude Provider: Official `claude` CLI PTY `/usage` Probe (`src/providers/claude.ts`)

Reference behavior from CodexBar's `ClaudeStatusProbe`:

1. **Binary resolution**:
   - Resolve `claude` via `config.claudePath`, `PATH`, `~/.local/bin/claude`, `~/.claude/local/claude`, `/usr/local/bin/claude`, `/opt/homebrew/bin/claude`.
   - If not found (`ENOENT`), return `status: "unconfigured"` with a clear message.
2. **Isolated probe directory**:
   - Use `config.claudeProbeDir` (default `~/.cache/opencode-plugin-usage/claude-probe`). Create if missing.
   - Never run the probe inside the user's active project directory.
3. **Headless PTY execution (zero native npm deps)**:
   - Use a small inline `python3` PTY helper (via stdlib `pty`, `os`, `select`, `fcntl`, `termios`, `struct`, `signal`) OR a dedicated helper module `src/pty.ts` that spawns `claude --allowed-tools ""` inside a `120×40` PTY with `TERM=xterm-256color`, `cwd: probeDir`.
   - Respect `config.timeoutMs` (note: Claude CLI startup + `/usage` takes ~2–6s, so consider using `Math.max(config.timeoutMs, 15_000)` for PTY probes) and cooperative `ctx.signal` abort.
   - Always terminate the child process group (`SIGTERM` → grace → `SIGKILL`) in `finally` so no orphan `claude` processes remain.
4. **Interactive flow inside PTY**:
   - **First step before writing parser**: Run a single live probe against the installed `/home/gabriel/.local/bin/claude` (`2.1.339`) to observe the exact prompt sequence, trust dialog (if any), and `/usage` output format!
   - Handle trust dialog in the isolated probe directory if shown (`Yes, I trust this folder` → Enter).
   - Once the prompt is ready, send `/usage\r` (with bounded Enter retries if the autocomplete menu intercepts the first Enter).
   - Wait until the panel renders quota percentages (`Current session` or `Current week` + `%` value) AND any `Refreshing…` indicator clears.
   - Send `\x1b` (Escape) to dismiss the panel, then exit cleanly.
5. **Transcript cleanup**:
   - After the probe exits, clean up any `.jsonl` session transcripts created by the probe under `~/.claude/projects/<encoded-probe-dir>/` so background `/usage` probes do not clutter Claude Code's conversation history. (Verify how Claude Code encodes the probe directory name under `~/.claude/projects/`.)
6. **Screen replay / parsing**:
   - Strip ANSI SGR color sequences and handle cursor positioning / carriage returns cleanly (either a tiny VT100 cell-grid replay or line-normalized ANSI stripping — verify against live `claude 2.1.339` output!).
   - Parse:
     - `Current session` (`five_hour`)
     - `Current week (all models)` (`seven_day`)
     - Scoped weekly limits (`Current week (Sonnet)`, `Current week (Opus)`, etc.)
     - `Extra usage` / `Usage credits` spend line if shown
   - Carefully detect whether the CLI prints `% used` vs `% left` and convert accurately to `{ usedPercent, remainingPercent }`.
   - Ignore percentages inside any `"What's contributing to your limits usage?"` insights block.
   - Strip trailing progress suffixes like `· day 2 of 7` or `· 1h 15m of 5h` when normalizing reset text.
   - Surface CLI auth errors cleanly (e.g., not logged in / expired token → tell user to run `claude auth login`).
7. **Opt-in OAuth mode (`claudeSource: "oauth" | "auto"`)**:
   - Keep existing `api.anthropic.com/api/oauth/usage` implementation behind explicit opt-in.
   - Optionally detect installed `claude --version` for the `User-Agent` (`claude-cli/<version> (external, cli)`) rather than hardcoding `claude-code/2.1.0`.

---

### C. OpenAI Provider: Official `codex app-server` JSON-RPC (`src/providers/openai.ts`)

Reference behavior from CodexBar's `Codex CLI RPC`:

1. **Binary resolution**:
   - Resolve `codex` via `config.codexPath`, `PATH`, `~/.local/bin/codex`, `/usr/local/bin/codex`, `/opt/homebrew/bin/codex`.
   - If not found (`ENOENT`) and `openaiSource === "cli"`, return `status: "unconfigured"` explaining: install `@openai/codex` and sign in with `codex login` (or set `openaiSource: "oauth"` to opt into direct HTTP).
2. **JSON-RPC over stdio (no PTY needed)**:
   - Spawn `codex -s read-only -a never app-server` with `stdio: ["pipe", "pipe", "pipe"]`.
   - Bound startup + per-request timeouts by `config.timeoutMs` and `ctx.signal`.
   - On completion, error, or timeout: close stdin, send `SIGTERM`, escalate to `SIGKILL` after a short grace period (~500ms).
   - Send newline-delimited JSON-RPC 2.0 messages:
     1. Request `id: 1`: `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"opencode-plugin-usage","version":"0.1.0"}}}`
     2. Wait for `id: 1` response, then send notification: `{"jsonrpc":"2.0","method":"initialized","params":{}}`
     3. Request `id: 2`: `{"jsonrpc":"2.0","id":2,"method":"account/read","params":{}}` *(best-effort — do not fail if unsupported or partial)*
     4. Request `id: 3`: `{"jsonrpc":"2.0","id":3,"method":"account/rateLimits/read","params":{}}`
   - Ignore interleaved JSON-RPC notifications (messages without `id`) while waiting for matching response IDs.
3. **Response parsing**:
   - Check CodexBar's `UsageFetcher.swift` (or Codex CLI's `account/rateLimits/read` schema on GitHub) to verify exact field names (`rateLimits.primary`, `rateLimits.secondary`, `usedPercent`, `windowDurationMins`, `resetsAt`, `credits`, `planType`, `rateLimitsByLimitId` / `limitName`).
   - Normalize into `UsageWindow[]` and `ExtraQuotaInfo[]` with `source: "codex-app-server"`.
   - Map plan names cleanly (e.g. `pro` → `Pro`, `prolite` → `Pro Lite`, `plus` → `Plus`).
   - If RPC returns an auth/login-required error, return `status: "error"` (or `"unconfigured"` if not logged in) with guidance to run `codex login`.
4. **Opt-in OAuth mode (`openaiSource: "oauth" | "auto"`)**:
   - Keep existing `chatgpt.com/backend-api/wham/usage` implementation (including the `chatgpt-token-sharing` diagnostic) strictly gated behind opt-in.

---

### D. Antigravity Provider (`src/providers/antigravity.ts`)

- Gate `fetchViaCloudCodeFallback(...)` so it only runs when `ctx.config.antigravitySource !== "cli"` (`"oauth"` or `"auto"`).
- Default `"cli"` uses only `agy usage --json` and returns `unconfigured` if `agy` is not installed.

---

## 4. OpenCode v2 Gotchas Already Verified (Do Not Regress)

1. **Strict JSON `output` in Code Mode**: OpenCode v2.4.6 rejects tool `output` if any nested object property has value `undefined` (`Tool returned a non-JSON value for its output schema`). Keep `JSON.parse(JSON.stringify(report))` in `src/index.ts` and keep the strict-JSON unit test.
2. **Code Mode discoverability**: Keep `options: { codemode: { pinned: true, idempotent: true } }` on `provider_usage` so models see the tool immediately without needing a `search()` call first.
3. **Runtime dependency boundary**: OpenCode's host injects `@opencode/plugin` and `effect` at runtime. Keep `@opencode/plugin` as `peerDependency` + `devDependency` only; never bundle `effect` or `@opencode/plugin`.
4. **Caching**: Keep `UsageCache` (default 60s TTL, bypassed with `refresh: true`) — this is even more helpful once Claude uses a ~2–4s PTY probe.

---

## 5. Verification Checklist

1. **Live Claude PTY check**: Test the probe against `/home/gabriel/.local/bin/claude` directly and verify:
   - Accurate `five_hour` (`Current session`), `seven_day` (`Current week`), and any model-specific/extra usage rows.
   - No lingering `claude` child processes (`pgrep -af claude`).
   - No accumulated probe `.jsonl` transcripts under `~/.claude/projects/`.
2. **Unit tests (`npm run typecheck && npm run build && npm test`)**:
   - Add tests for default `"cli"` mode asserting `fetchImpl` is **never** called for Claude, OpenAI, or Antigravity.
   - Add tests for Claude PTY output parsing (including ANSI codes, `% used` vs `% left`, scoped weekly rows, insights section exclusion, reset progress suffix stripping, and error states).
   - Add tests for Codex `app-server` JSON-RPC handshake + `account/read` + `account/rateLimits/read` parsing, notification skipping, timeout cleanup, and missing binary (`ENOENT`).
   - Keep existing OAuth tests passing under explicit `claudeSource: "oauth"` / `openaiSource: "oauth"` / `antigravitySource: "oauth"`.
3. **End-to-end OpenCode v2 live verification**:
   - Create a temp dir with `opencode.json` containing `"plugins": ["/home/gabriel/projects/opencode-plugin-usage"]`.
   - Run:
     ```bash
     opencode run --archived --auto -m opencode-go/gemini-4-argon \
       "Call the provider_usage tool with provider='all' and return the exact result."
     ```
   - Confirm `claude` (`source: "claude-cli"`), `antigravity` (`source: "agy-cli"`), and `opencode-go` (`source: "opencode-api:experimental.usage.limits"`) all return `status: "ok"`, and `openai` returns clean `status: "unconfigured"` (until `codex` is installed).
4. **Docs**: Update [README.md](file:///home/gabriel/projects/opencode-plugin-usage/README.md) with the new default `"cli"` behavior and `claudeSource` / `openaiSource` / `antigravitySource` options.
