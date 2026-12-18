# opencode-plugin-usage

An **OpenCode v2** plugin that exposes a `provider_usage` tool so models can check remaining subscription quota and rate-limit windows across your connected providers.

## Official-CLI-Only Safe Defaults

By default, all four providers query their **official local CLIs** (`source: "cli"`) rather than reading or replaying OAuth tokens against undocumented third-party HTTP endpoints:

| Provider | Default Safe Mode (`"cli"`) | Opt-in Direct Mode (`"oauth"` / `"auto"`) |
| --- | --- | --- |
| **Claude** (`claude`) | Official `claude` CLI headless PTY probe (`/usage`) in an isolated probe dir with automatic transcript cleanup (`source: "claude-cli"`) | `GET https://api.anthropic.com/api/oauth/usage` using OpenCode OAuth or `~/.claude/.credentials.json` (disabled by default) |
| **OpenAI / Codex** (`openai`) | Official `codex -s read-only -a never app-server` JSON-RPC (`account/read` + `account/rateLimits/read`, `source: "codex-app-server"`) | `GET https://chatgpt.com/backend-api/wham/usage` using OpenCode OAuth or `~/.codex/auth.json` (disabled by default) |
| **Google Antigravity** (`antigravity`) | Official `agy usage --json` (`source: "agy-cli"`) | Google Cloud Code `retrieveUserQuotaSummary` / `fetchAvailableModels` HTTP fallback (disabled by default) |
| **OpenCode Go** (`opencode-go`) | Official `opencode api experimental.usage.limits` (`source: "opencode-api:experimental.usage.limits"`) | `GET https://opencode.ai/zen/go/v1/usage` when an explicit `opencode-go` API key is configured |

When a provider's source mode is `"cli"` (the default), this plugin **never** reads `~/.claude/.credentials.json`, `~/.codex/auth.json`, or OpenCode OAuth credentials, and **never** sends HTTP requests to `api.anthropic.com/api/oauth/usage`, `chatgpt.com/backend-api/wham/usage`, or `cloudcode-pa.googleapis.com`.

### Prerequisites per Provider (Default `"cli"` Mode)

- **Claude**: Install [Claude Code](https://docs.anthropic.com/en/docs/claude-code) (`claude`) and sign in with `claude auth login`. Requires `python3` (stdlib `pty`) on Linux/macOS for the headless PTY `/usage` probe.
- **OpenAI / Codex**: Install `@openai/codex` (`codex`) and sign in with `codex login`. If `codex` is not installed, OpenAI reports `status: "unconfigured"` cleanly.
- **Google Antigravity**: Install and authenticate the `agy` CLI.
- **OpenCode Go**: Authenticate with `opencode auth login` (or configure an `opencode-go` API key).

## Installation

### Build locally

```bash
npm install
npm run build
npm test
```

### Add to OpenCode v2 (`~/.config/opencode/opencode.json`)

Add the plugin directory path to the `"plugins"` array:

```json
{
  "plugins": [
    "/home/gabriel/projects/opencode-plugin-usage"
  ]
}
```

Or pass custom options:

```json
{
  "plugins": [
    {
      "package": "/home/gabriel/projects/opencode-plugin-usage",
      "options": {
        "cacheTtlSeconds": 60,
        "timeoutMs": 10000,
        "providers": ["claude", "openai", "antigravity", "opencode-go"],
        "claudeSource": "cli",
        "openaiSource": "cli",
        "antigravitySource": "cli"
      }
    }
  ]
}
```

Then reload OpenCode (`opencode reload`).

## Tool: `provider_usage`

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `provider` | `"all" \| "claude" \| "openai" \| "antigravity" \| "opencode-go"` | `"all"` | Which provider to inspect. |
| `refresh` | `boolean` | `false` | Bypass the in-memory cache (default 60s TTL) and fetch fresh values. |

### Caching & Rate-Limit Protection

Successful results are cached per provider for `cacheTtlSeconds` (default `60s`), which keeps repeated tool calls instant (especially for Claude's ~2–4s PTY probe) and avoids hammering rate-limited endpoints. If a live refresh is rate-limited (`HTTP 429` or CLI rate-limit error), the plugin falls back to the most recent cached snapshot (up to 15 minutes old) with a staleness note.

## Plugin Options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `cacheTtlSeconds` | `number` | `60` | Cache TTL for successful responses (set `0` to disable). |
| `timeoutMs` | `number` | `10000` | Per-request / per-CLI timeout in milliseconds (Claude PTY probes use at least `15000ms`). |
| `providers` | `string[]` | `["claude", "openai", "antigravity", "opencode-go"]` | Default providers queried when `provider: "all"`. |
| `claudeSource` | `"cli" \| "oauth" \| "auto"` | `"cli"` | Source strategy for Claude (`"cli"` = PTY `/usage` only, `"oauth"` = direct HTTP only, `"auto"` = CLI then OAuth fallback). |
| `openaiSource` | `"cli" \| "oauth" \| "auto"` | `"cli"` | Source strategy for OpenAI (`"cli"` = `codex app-server` JSON-RPC only, `"oauth"` = direct HTTP only, `"auto"` = CLI then OAuth fallback). |
| `antigravitySource` | `"cli" \| "oauth" \| "auto"` | `"cli"` | Source strategy for Antigravity (`"cli"` = `agy usage --json` only, `"oauth"` = Cloud Code HTTP only, `"auto"` = CLI then Cloud Code fallback). |
| `claudePath` | `string` | auto-detected | Custom path to the `claude` binary. |
| `codexPath` | `string` | auto-detected | Custom path to the `codex` binary. |
| `agyPath` | `string` | auto-detected | Custom path to the `agy` binary. |
| `opencodePath` | `string` | auto-detected | Custom path to the `opencode` binary. |
| `claudeProbeDir` | `string` | `~/.cache/opencode-plugin-usage/claude-probe` | Isolated working directory used when running Claude CLI PTY probes. |
| `claudeCredentialsPath` | `string` | `~/.claude/.credentials.json` | Custom path to Claude Code credentials JSON (opt-in `"oauth"` / `"auto"` only). |
| `codexAuthPath` | `string` | `~/.codex/auth.json` | Custom path to Codex CLI auth JSON (opt-in `"oauth"` / `"auto"` only). |
| `antigravityAccountsPath` | `string` | `~/.config/opencode/antigravity-accounts.json` | Custom path to Antigravity OAuth accounts JSON (opt-in `"oauth"` / `"auto"` only). |

> **Note on OpenAI opt-in `"oauth"` mode (`chatgpt-token-sharing`):** OpenAI scopes "Sign in with ChatGPT" token-sharing OAuth tokens to inference only and rejects them with `HTTP 401` on `chatgpt.com/backend-api/wham/usage`. In opt-in `"oauth"` / `"auto"` mode, the plugin prefers `~/.codex/auth.json` when present. In default `"cli"` mode, `codex app-server` avoids direct HTTP entirely.
