import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, readdir, rmdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { ClaudePtyProbeOptions, ClaudePtyProbeResult } from "./types.js";
import { expandHome } from "./utils.js";

const DEFAULT_PTY_COLS = 120;
const DEFAULT_PTY_ROWS = 40;

/**
 * Minimal VT100 cell-grid screen emulator for replaying raw PTY output
 * (specifically Claude Code's Ink TUI incremental redraws using CSI cursor
 * positioning, CHA `\x1b[<n>G`, erase display/line, and DECSC/DECRC).
 */
export function renderVt100Screen(
  raw: string,
  cols = DEFAULT_PTY_COLS,
  rows = DEFAULT_PTY_ROWS,
): string {
  const grid: string[][] = Array.from({ length: rows }, () =>
    Array<string>(cols).fill(" "),
  );
  let r = 0;
  let c = 0;
  let savedR = 0;
  let savedC = 0;
  let i = 0;
  const n = raw.length;

  const scrollUp = (): void => {
    grid.shift();
    grid.push(Array<string>(cols).fill(" "));
  };

  while (i < n) {
    const ch = raw[i]!;
    if (ch === "\x1b") {
      if (i + 1 >= n) break;
      const nxt = raw[i + 1]!;
      if (nxt === "[") {
        // CSI sequence: ESC [ <params> <intermediate> <final>
        let j = i + 2;
        while (j < n) {
          const code = raw.charCodeAt(j);
          if (code >= 0x40 && code <= 0x7e) break;
          j++;
        }
        if (j >= n) break;
        const paramsStr = raw.slice(i + 2, j);
        const cmd = raw[j]!;
        i = j + 1;

        if (
          paramsStr.startsWith("?") ||
          paramsStr.startsWith(">") ||
          paramsStr.startsWith("<")
        ) {
          continue;
        }

        const nums = paramsStr
          ? paramsStr.split(";").map((part) => {
              const parsed = Number.parseInt(part, 10);
              return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
            })
          : [];
        const p1 = nums[0] && nums[0] > 0 ? nums[0] : 1;

        if (cmd === "A") {
          r = Math.max(0, r - p1);
        } else if (cmd === "B") {
          r = Math.min(rows - 1, r + p1);
        } else if (cmd === "C") {
          c = Math.min(cols - 1, c + p1);
        } else if (cmd === "D") {
          c = Math.max(0, c - p1);
        } else if (cmd === "G") {
          c = Math.max(0, Math.min(cols - 1, p1 - 1));
        } else if (cmd === "H" || cmd === "f") {
          const row = (nums[0] && nums[0] > 0 ? nums[0] : 1) - 1;
          const col = (nums[1] && nums[1] > 0 ? nums[1] : 1) - 1;
          r = Math.max(0, Math.min(rows - 1, row));
          c = Math.max(0, Math.min(cols - 1, col));
        } else if (cmd === "J") {
          const mode = nums[0] ?? 0;
          if (mode === 0) {
            const curRow = grid[r]!;
            for (let x = c; x < cols; x++) curRow[x] = " ";
            for (let y = r + 1; y < rows; y++) {
              grid[y] = Array<string>(cols).fill(" ");
            }
          } else if (mode === 1) {
            for (let y = 0; y < r; y++) {
              grid[y] = Array<string>(cols).fill(" ");
            }
            const curRow = grid[r]!;
            for (let x = 0; x <= c; x++) curRow[x] = " ";
          } else if (mode === 2 || mode === 3) {
            for (let y = 0; y < rows; y++) {
              grid[y] = Array<string>(cols).fill(" ");
            }
          }
        } else if (cmd === "K") {
          const mode = nums[0] ?? 0;
          const curRow = grid[r]!;
          if (mode === 0) {
            for (let x = c; x < cols; x++) curRow[x] = " ";
          } else if (mode === 1) {
            for (let x = 0; x <= c; x++) curRow[x] = " ";
          } else if (mode === 2) {
            grid[r] = Array<string>(cols).fill(" ");
          }
        }
        continue;
      }

      if (nxt === "]") {
        // OSC sequence terminated by BEL (\x07) or ST (\x1b\\)
        let j = i + 2;
        while (j < n) {
          if (raw[j] === "\x07") {
            j += 1;
            break;
          }
          if (raw[j] === "\x1b" && j + 1 < n && raw[j + 1] === "\\") {
            j += 2;
            break;
          }
          j++;
        }
        i = j;
        continue;
      }

      if (nxt === "7") {
        savedR = r;
        savedC = c;
        i += 2;
        continue;
      }
      if (nxt === "8") {
        r = savedR;
        c = savedC;
        i += 2;
        continue;
      }
      if (nxt === "(" || nxt === ")") {
        i += 3;
        continue;
      }
      i += 2;
      continue;
    }

    if (ch === "\r") {
      c = 0;
      i += 1;
      continue;
    }
    if (ch === "\n") {
      if (r === rows - 1) {
        scrollUp();
      } else {
        r += 1;
      }
      i += 1;
      continue;
    }
    if (ch === "\b") {
      c = Math.max(0, c - 1);
      i += 1;
      continue;
    }
    if (ch === "\t") {
      c = Math.min(cols - 1, (Math.floor(c / 8) + 1) * 8);
      i += 1;
      continue;
    }

    const codePoint = raw.codePointAt(i)!;
    const step = codePoint > 0xffff ? 2 : 1;
    if (codePoint < 32 || codePoint === 0x7f) {
      i += step;
      continue;
    }

    if (c >= cols) {
      c = 0;
      if (r === rows - 1) {
        scrollUp();
      } else {
        r += 1;
      }
    }
    grid[r]![c] = raw.slice(i, i + step);
    c += 1;
    i += step;
  }

  return grid
    .map((row) => row.join("").trimEnd())
    .join("\n")
    .replace(/^\n+|\n+$/g, "");
}

/**
 * Matches Claude Code's `~/.claude/projects/<encoded>` directory naming
 * (every character outside `[a-zA-Z0-9-]` is replaced with `-`).
 */
export function encodeClaudeProjectDir(dirPath: string): string {
  return path.resolve(dirPath).replace(/[^a-zA-Z0-9-]/g, "-");
}

/**
 * Removes `.jsonl` session transcript files generated inside the isolated
 * probe directory's `~/.claude/projects/<encoded-probe-dir>/` folder.
 */
export async function cleanupClaudeProbeTranscripts(
  probeDir: string,
  claudeConfigDir?: string,
): Promise<void> {
  const configRoot = claudeConfigDir
    ? expandHome(claudeConfigDir)
    : path.join(homedir(), ".claude");
  const encodedDir = path.join(
    configRoot,
    "projects",
    encodeClaudeProjectDir(probeDir),
  );

  let entries: string[];
  try {
    entries = await readdir(encodedDir);
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.endsWith(".jsonl")) continue;
    try {
      await unlink(path.join(encodedDir, entry));
    } catch {
      // ignore races or already-removed files
    }
  }

  try {
    const remaining = await readdir(encodedDir);
    if (remaining.length === 0) {
      await rmdir(encodedDir);
    }
  } catch {
    // ignore if non-empty or already removed
  }
}

const PYTHON_PTY_SCRIPT = String.raw`
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time

claude_bin = sys.argv[1]
probe_dir = sys.argv[2]
timeout_sec = float(sys.argv[3])
COLS = 120
ROWS = 40

aborted = False

def handle_signal(signum, frame):
    global aborted
    aborted = True

signal.signal(signal.SIGTERM, handle_signal)
signal.signal(signal.SIGINT, handle_signal)

class VT100:
    def __init__(self, cols=COLS, rows=ROWS):
        self.cols = cols
        self.rows = rows
        self.grid = [[" "] * cols for _ in range(rows)]
        self.r = 0
        self.c = 0
        self.sr = 0
        self.sc = 0
        self.pending = ""

    def _scroll(self):
        self.grid.pop(0)
        self.grid.append([" "] * self.cols)

    def feed(self, text):
        raw = self.pending + text
        self.pending = ""
        i = 0
        n = len(raw)
        while i < n:
            ch = raw[i]
            if ch == "\x1b":
                if i + 1 >= n:
                    self.pending = raw[i:]
                    break
                nxt = raw[i + 1]
                if nxt == "[":
                    j = i + 2
                    while j < n and not ("@" <= raw[j] <= "~"):
                        j += 1
                    if j >= n:
                        self.pending = raw[i:]
                        break
                    params_str = raw[i + 2 : j]
                    cmd = raw[j]
                    i = j + 1
                    if params_str.startswith(("?", ">", "<")):
                        continue
                    nums = [int(p) if p.isdigit() else 0 for p in params_str.split(";")] if params_str else []
                    p1 = nums[0] if len(nums) >= 1 and nums[0] > 0 else 1
                    if cmd == "A":
                        self.r = max(0, self.r - p1)
                    elif cmd == "B":
                        self.r = min(self.rows - 1, self.r + p1)
                    elif cmd == "C":
                        self.c = min(self.cols - 1, self.c + p1)
                    elif cmd == "D":
                        self.c = max(0, self.c - p1)
                    elif cmd == "G":
                        self.c = max(0, min(self.cols - 1, p1 - 1))
                    elif cmd in ("H", "f"):
                        row = (nums[0] if len(nums) >= 1 and nums[0] > 0 else 1) - 1
                        col = (nums[1] if len(nums) >= 2 and nums[1] > 0 else 1) - 1
                        self.r = max(0, min(self.rows - 1, row))
                        self.c = max(0, min(self.cols - 1, col))
                    elif cmd == "J":
                        mode = nums[0] if nums else 0
                        if mode == 0:
                            for x in range(self.c, self.cols):
                                self.grid[self.r][x] = " "
                            for y in range(self.r + 1, self.rows):
                                self.grid[y] = [" "] * self.cols
                        elif mode == 1:
                            for y in range(0, self.r):
                                self.grid[y] = [" "] * self.cols
                            for x in range(0, self.c + 1):
                                self.grid[self.r][x] = " "
                        elif mode in (2, 3):
                            self.grid = [[" "] * self.cols for _ in range(self.rows)]
                    elif cmd == "K":
                        mode = nums[0] if nums else 0
                        if mode == 0:
                            for x in range(self.c, self.cols):
                                self.grid[self.r][x] = " "
                        elif mode == 1:
                            for x in range(0, self.c + 1):
                                self.grid[self.r][x] = " "
                        elif mode == 2:
                            self.grid[self.r] = [" "] * self.cols
                    continue
                elif nxt == "]":
                    j = i + 2
                    found = False
                    while j < n:
                        if raw[j] == "\x07":
                            j += 1
                            found = True
                            break
                        if raw[j] == "\x1b" and j + 1 < n and raw[j + 1] == "\\":
                            j += 2
                            found = True
                            break
                        j += 1
                    if not found:
                        self.pending = raw[i:]
                        break
                    i = j
                    continue
                elif nxt == "7":
                    self.sr, self.sc = self.r, self.c
                    i += 2
                    continue
                elif nxt == "8":
                    self.r, self.c = self.sr, self.sc
                    i += 2
                    continue
                elif nxt in ("(", ")"):
                    if i + 2 >= n:
                        self.pending = raw[i:]
                        break
                    i += 3
                    continue
                else:
                    i += 2
                    continue
            elif ch == "\r":
                self.c = 0
                i += 1
            elif ch == "\n":
                if self.r == self.rows - 1:
                    self._scroll()
                else:
                    self.r += 1
                i += 1
            elif ch == "\b":
                self.c = max(0, self.c - 1)
                i += 1
            elif ch == "\t":
                self.c = min(self.cols - 1, ((self.c // 8) + 1) * 8)
                i += 1
            elif ord(ch) < 32 or ch == "\x7f":
                i += 1
            else:
                if self.c >= self.cols:
                    self.c = 0
                    if self.r == self.rows - 1:
                        self._scroll()
                    else:
                        self.r += 1
                self.grid[self.r][self.c] = ch
                self.c += 1
                i += 1

    def text(self):
        return "\n".join("".join(row).rstrip() for row in self.grid).strip("\n")

master, slave = pty.openpty()
winsize = struct.pack("HHHH", ROWS, COLS, 0, 0)
fcntl.ioctl(slave, termios.TIOCSWINSZ, winsize)

env = os.environ.copy()
env["TERM"] = "xterm-256color"
env.pop("NO_COLOR", None)

pid = os.fork()
if pid == 0:
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    os.dup2(slave, 0)
    os.dup2(slave, 1)
    os.dup2(slave, 2)
    os.close(master)
    os.close(slave)
    os.chdir(probe_dir)
    try:
        os.execvpe(claude_bin, ["claude", "--allowed-tools", ""], env)
    except FileNotFoundError:
        os._exit(127)
    except PermissionError:
        os._exit(126)
    except Exception:
        os._exit(125)

os.close(slave)
raw_buf = bytearray()
vt = VT100(COLS, ROWS)
start = time.monotonic()
last_data_time = start
sent_trust = False
sent_usage = False
enter_retries = 0
last_usage_send = 0.0
saw_usage = False
saw_usage_time = 0.0
captured_screen = None
captured_raw = None
exit_code = None

AUTH_MARKERS = (
    "select login method",
    "sign in to claude",
    "please run /login",
    "not logged in",
    "choose the text style",
    "claude auth login",
    "invalid api key",
    "token has expired",
    "authentication_error",
)

USAGE_ERROR_MARKERS = (
    "failed to load usage",
    "error loading usage",
    "rate limit exceeded",
    "rate_limit_error",
    "unauthorized",
)

def drain_master(wait_timeout):
    global last_data_time
    try:
        r, _, _ = select.select([master], [], [], wait_timeout)
    except InterruptedError:
        return False
    if not r:
        return False
    try:
        data = os.read(master, 65536)
    except OSError as exc:
        if exc.errno == errno.EIO:
            return False
        raise
    if not data:
        return False
    raw_buf.extend(data)
    vt.feed(data.decode("utf-8", errors="replace"))
    last_data_time = time.monotonic()
    return True

try:
    while not aborted and (time.monotonic() - start) < timeout_sec:
        drain_master(0.1)

        if exit_code is None:
            try:
                wpid, status = os.waitpid(pid, os.WNOHANG)
                if wpid == pid:
                    exit_code = os.waitstatus_to_exitcode(status)
                    while drain_master(0.05):
                        pass
                    break
            except ChildProcessError:
                exit_code = 0
                break

        now = time.monotonic()
        screen = vt.text()
        lower = screen.lower()
        quiet_for = now - last_data_time

        if not sent_trust and ("trust this folder" in lower or "quick safety check" in lower):
            if quiet_for < 0.25:
                continue
            no_idx = lower.find("no, exit")
            yes_idx = lower.find("yes, i trust")
            if no_idx != -1 and yes_idx != -1 and no_idx < yes_idx:
                os.write(master, b"\x1b[B")
                time.sleep(0.15)
                os.write(master, b"\r")
            else:
                os.write(master, b"\r")
            sent_trust = True
            last_data_time = time.monotonic()
            continue

        if any(marker in lower for marker in AUTH_MARKERS):
            if quiet_for >= 0.35:
                break
            continue

        if not sent_usage:
            in_trust = "trust this folder" in lower or "quick safety check" in lower
            prompt_ready = (
                not in_trust
                and (
                    "? for shortcuts" in lower
                    or "claude code v" in lower
                    or "welcome back" in lower
                    or 'try "' in lower
                )
            )
            if prompt_ready and quiet_for >= 0.25:
                os.write(master, b"/usage\r")
                sent_usage = True
                last_usage_send = time.monotonic()
                continue

        if sent_usage and not saw_usage:
            if ("current session" in lower or "current week" in lower) and "%" in screen:
                saw_usage = True
                saw_usage_time = now
            elif any(marker in lower for marker in USAGE_ERROR_MARKERS) and quiet_for >= 0.35:
                captured_screen = screen
                captured_raw = bytes(raw_buf)
                os.write(master, b"\x1b")
                time.sleep(0.15)
                break
            elif enter_retries < 3 and (now - last_usage_send) >= 0.8:
                os.write(master, b"\r")
                enter_retries += 1
                last_usage_send = now

        if saw_usage:
            is_refreshing = "refreshing" in lower
            if not is_refreshing and quiet_for >= 0.35 and (now - saw_usage_time) >= 0.4:
                captured_screen = screen
                captured_raw = bytes(raw_buf)
                try:
                    os.write(master, b"\x1b")
                except OSError:
                    pass
                time.sleep(0.15)
                break
            if (now - saw_usage_time) >= 8.0:
                captured_screen = screen
                captured_raw = bytes(raw_buf)
                try:
                    os.write(master, b"\x1b")
                except OSError:
                    pass
                time.sleep(0.15)
                break
finally:
    if exit_code is None:
        try:
            os.killpg(pid, signal.SIGTERM)
        except OSError:
            pass
        deadline = time.monotonic() + 0.4
        while time.monotonic() < deadline:
            try:
                wpid, status = os.waitpid(pid, os.WNOHANG)
                if wpid == pid:
                    exit_code = os.waitstatus_to_exitcode(status)
                    break
            except ChildProcessError:
                exit_code = 0
                break
            time.sleep(0.05)
        if exit_code is None:
            try:
                os.killpg(pid, signal.SIGKILL)
            except OSError:
                pass
            try:
                os.waitpid(pid, 0)
            except OSError:
                pass
    try:
        os.close(master)
    except OSError:
        pass

error_code = None
if exit_code == 127:
    error_code = "ENOENT"
elif exit_code == 126:
    error_code = "EACCES"

final_raw = captured_raw if captured_raw is not None else bytes(raw_buf)
final_screen = captured_screen if captured_screen is not None else vt.text()

sys.stdout.write(json.dumps({
    "raw": final_raw.decode("utf-8", errors="replace"),
    "screen": final_screen,
    "errorCode": error_code,
    "aborted": aborted,
}))
sys.stdout.flush()
`;

async function verifyExecutableIfPath(binary: string): Promise<void> {
  // If resolveBinary found a concrete path (contains path separator), verify access early.
  // If it returned bare "claude" (meaning not found anywhere in PATH or extraCandidates),
  // throw ENOENT immediately so we don't spin up python3 unnecessarily.
  if (!binary.includes(path.sep)) {
    const err = new Error(`spawn ${binary} ENOENT`) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }
  try {
    await access(binary, constants.X_OK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "ENOENT";
    const err = new Error(
      `Cannot execute ${binary} (${code})`,
    ) as NodeJS.ErrnoException;
    err.code = code;
    throw err;
  }
}

export async function runClaudeUsagePty(
  options: ClaudePtyProbeOptions,
): Promise<ClaudePtyProbeResult> {
  await verifyExecutableIfPath(options.claudeBinary);

  const probeDir = expandHome(options.probeDir);
  await mkdir(probeDir, { recursive: true });

  const timeoutSec = Math.max(5, options.timeoutMs / 1000);

  try {
    return await new Promise<ClaudePtyProbeResult>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(
          options.signal.reason instanceof Error
            ? options.signal.reason
            : new Error("Claude CLI PTY probe aborted"),
        );
        return;
      }

      const child = spawn(
        "python3",
        ["-c", PYTHON_PTY_SCRIPT, options.claudeBinary, probeDir, String(timeoutSec)],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: process.env,
        },
      );

      let stdout = "";
      let stderr = "";
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;

      const terminateChild = (): void => {
        if (child.killed || child.exitCode !== null) return;
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        killTimer = setTimeout(() => {
          if (child.exitCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
          }
        }, 1000);
        killTimer.unref();
      };

      const hardTimeout = setTimeout(() => {
        terminateChild();
        if (!settled) {
          settled = true;
          cleanupListeners();
          reject(
            new Error(
              `Claude CLI PTY probe timed out after ${options.timeoutMs}ms`,
            ),
          );
        }
      }, options.timeoutMs + 2000);
      hardTimeout.unref();

      const onAbort = (): void => {
        terminateChild();
        if (!settled) {
          settled = true;
          cleanupListeners();
          reject(
            options.signal?.reason instanceof Error
              ? options.signal.reason
              : new Error("Claude CLI PTY probe aborted"),
          );
        }
      };

      const cleanupListeners = (): void => {
        clearTimeout(hardTimeout);
        if (killTimer) clearTimeout(killTimer);
        options.signal?.removeEventListener("abort", onAbort);
      };

      options.signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        reject(err);
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        cleanupListeners();

        if (!stdout.trim()) {
          reject(
            new Error(
              stderr.trim() ||
                `Claude CLI PTY helper exited with code ${code ?? "unknown"}`,
            ),
          );
          return;
        }

        try {
          const parsed = JSON.parse(stdout) as {
            raw?: unknown;
            screen?: unknown;
            errorCode?: unknown;
          };
          if (parsed.errorCode === "ENOENT") {
            const err = new Error(
              `spawn ${options.claudeBinary} ENOENT`,
            ) as NodeJS.ErrnoException;
            err.code = "ENOENT";
            reject(err);
            return;
          }
          if (parsed.errorCode === "EACCES") {
            const err = new Error(
              `Permission denied executing ${options.claudeBinary}`,
            ) as NodeJS.ErrnoException;
            err.code = "EACCES";
            reject(err);
            return;
          }
          resolve({
            rawOutput: typeof parsed.raw === "string" ? parsed.raw : "",
            renderedScreen:
              typeof parsed.screen === "string" ? parsed.screen : undefined,
          });
        } catch (parseErr) {
          reject(
            new Error(
              `Failed to parse Claude CLI PTY output: ${
                parseErr instanceof Error ? parseErr.message : String(parseErr)
              }`,
            ),
          );
        }
      });
    });
  } finally {
    await cleanupClaudeProbeTranscripts(
      probeDir,
      process.env.CLAUDE_CONFIG_DIR,
    );
  }
}
