import { spawn } from "node:child_process";
import type { CodexRpcOptions, CodexRpcResult } from "./types.js";
import { isRecord, readNumber, readString } from "./utils.js";

const CLIENT_INFO = {
  name: "opencode-plugin-usage",
  version: "0.1.0",
} as const;

const SIGKILL_GRACE_MS = 500;

export class CodexRpcError extends Error {
  readonly code?: number;
  readonly data?: unknown;

  constructor(message: string, code?: number, data?: unknown) {
    super(message);
    this.name = "CodexRpcError";
    this.code = code;
    this.data = data;
  }
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Spawns `codex -s read-only -a never app-server` and performs the read-only
 * JSON-RPC 2.0 handshake + `account/read` (best-effort) +
 * `account/rateLimits/read` over stdio.
 */
export async function runCodexAppServerRpc(
  options: CodexRpcOptions,
): Promise<CodexRpcResult> {
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error("Codex RPC request aborted");
  }

  const child = spawn(
    options.codexBinary,
    ["-s", "read-only", "-a", "never", "app-server"],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    },
  );

  let stderr = "";
  let buffer = "";
  let closed = false;
  let spawnError: Error | undefined;
  const pending = new Map<number, PendingRequest>();

  const rejectAllPending = (err: Error): void => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(err);
    }
  };

  const onAbort = (): void => {
    const err =
      options.signal?.reason instanceof Error
        ? options.signal.reason
        : new Error("Codex RPC request aborted");
    rejectAllPending(err);
    terminateChild();
  };

  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const terminateChild = (): void => {
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    if (!killTimer) {
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }, SIGKILL_GRACE_MS);
      killTimer.unref();
    }
  };

  const waitForExit = (): Promise<void> =>
    new Promise((resolve) => {
      if (closed || child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const onDone = (): void => {
        clearTimeout(guard);
        resolve();
      };
      const guard = setTimeout(onDone, SIGKILL_GRACE_MS + 250);
      guard.unref();
      child.once("close", onDone);
      child.once("error", onDone);
    });

  options.signal?.addEventListener("abort", onAbort, { once: true });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    if (stderr.length < 4096) {
      stderr += chunk;
    }
  });

  child.on("error", (err) => {
    spawnError = err;
    closed = true;
    rejectAllPending(err);
  });

  child.on("close", (code, signal) => {
    closed = true;
    if (pending.size > 0) {
      const detail = stderr.trim();
      const msg = detail
        ? `codex app-server exited prematurely (${signal ?? code ?? "unknown"}): ${detail}`
        : `codex app-server exited prematurely (${signal ?? code ?? "unknown"})`;
      rejectAllPending(spawnError ?? new Error(msg));
    }
  });

  const handleLine = (rawLine: string): void => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Ignore non-JSON startup/diagnostic lines on stdout.
      return;
    }
    if (!isRecord(parsed)) return;

    // Ignore JSON-RPC notifications (messages without a numeric id).
    const id = readNumber(parsed, "id");
    if (id === undefined) return;

    const entry = pending.get(id);
    if (!entry) return;

    clearTimeout(entry.timer);
    pending.delete(id);

    if (isRecord(parsed.error)) {
      const errMsg =
        readString(parsed.error, "message") ?? "JSON-RPC error from codex";
      const errCode = readNumber(parsed.error, "code");
      entry.reject(new CodexRpcError(errMsg, errCode, parsed.error.data));
      return;
    }

    entry.resolve(parsed.result);
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newlineIdx = buffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const line = buffer.slice(0, newlineIdx);
      buffer = buffer.slice(newlineIdx + 1);
      handleLine(line);
      newlineIdx = buffer.indexOf("\n");
    }
  });

  const sendMessage = (payload: Record<string, unknown>): void => {
    if (spawnError) throw spawnError;
    if (closed) throw new Error("codex app-server stdio closed");
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  };

  const sendRequest = (
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (spawnError) {
        reject(spawnError);
        return;
      }
      if (closed) {
        reject(new Error("codex app-server closed before request was sent"));
        return;
      }

      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(
            `codex app-server request "${method}" timed out after ${options.timeoutMs}ms`,
          ),
        );
      }, options.timeoutMs);
      timer.unref();

      pending.set(id, { resolve, reject, timer });

      try {
        sendMessage({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

  try {
    // 1. Initialize handshake
    await sendRequest(1, "initialize", { clientInfo: CLIENT_INFO });

    // 2. Initialized notification
    sendMessage({ jsonrpc: "2.0", method: "initialized", params: {} });

    // 3. Best-effort account/read (plan/auth info)
    let account: unknown;
    try {
      account = await sendRequest(2, "account/read", {});
    } catch {
      // Optional metadata call — do not fail if unsupported or partial.
    }

    // 4. Read rate limits
    const rateLimits = await sendRequest(3, "account/rateLimits/read", {});

    return { account, rateLimits };
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    terminateChild();
    await waitForExit();
    if (killTimer) clearTimeout(killTimer);
  }
}
