import { spawn } from "node:child_process";
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import timers from "node:timers/promises";
import { Service } from "@opencode/client/service";
import { endpointHeadersFor, rememberEndpointHeaders } from "./client.js";
import { exclusiveKind, holdBlockMessage, inspectHold } from "./hold.js";
import { managedServiceEnvironment } from "./managed-subagents.js";

const SERVICE_LOG_LIMIT = 40;
const SERVICE_LOG_TAIL_BYTES = 256 * 1024;
const INFO_TIMEOUT_MS = 2_000;
const DISCOVER_TIMEOUT_MS = 3_000;
const START_TIMEOUT_MS = 15_000;

export interface AttachResult {
  url: string;
  pid: number;
  port: number;
  spawned: boolean;
  cwd?: string;
  startedAt?: string;
}

export interface ServiceInfo {
  url: string;
  version: string;
  pid: number;
}

/** Plugin-owned state dir shared by every BB bridge on this machine. */
export function sharedLockDir(): string {
  return join(process.env.HOME ?? "/tmp", ".bb", "plugins", "opencode");
}

export function isAbortTimeout(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  const message = (error as { message?: unknown }).message;
  return (
    name === "TimeoutError" ||
    name === "AbortError" ||
    (typeof message === "string" && /aborted due to timeout/i.test(message))
  );
}

export function canonicalPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

export function resolveOpenCodeBinary(): string | undefined {
  const override = process.env.OPENCODE_BIN;
  if (override) {
    return canonicalPath(override);
  }
  const home = process.env.HOME ?? "";
  const candidates = [
    join(home, ".opencode", "bin", "opencode"),
    "/opt/homebrew/bin/opencode",
    "/usr/local/bin/opencode",
  ];
  for (const candidate of candidates) {
    const resolved = canonicalPath(candidate);
    if (resolved) return resolved;
  }
  return undefined;
}

/** Recent server warnings/errors from OpenCode's own service log (V2 has no BB-owned serve stdout). */
export function recentServeLog(limit = SERVICE_LOG_LIMIT): string[] {
  const path = join(
    process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"),
    "opencode",
    "log",
    "opencode.log",
  );
  try {
    const size = statSync(path).size;
    const length = Math.min(size, SERVICE_LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const fd = openSync(path, "r");
    try {
      readSync(fd, buffer, 0, length, size - length);
    } finally {
      closeSync(fd);
    }
    return buffer
      .toString("utf8")
      .split(/\r?\n/)
      // Warnings and errors only: INFO lines echo every session's shell commands.
      .filter((line) => line.includes("role=server") && /level=(WARN|ERROR)/.test(line))
      .slice(-Math.max(1, limit))
      .map((line) => line.slice(0, 300));
  } catch {
    return [];
  }
}

async function register(endpoint: {
  url: string;
  auth?: { type: "basic"; username: string; password: string };
}): Promise<string> {
  rememberEndpointHeaders(endpoint.url, Service.headers(endpoint));
  return endpoint.url;
}

/** Version and pid of the running shared service, without starting one. */
export async function serviceInfo(): Promise<ServiceInfo | null> {
  try {
    const endpoint = await Service.discover();
    if (!endpoint) return null;
    const url = await register(endpoint);
    const response = await fetch(`${url}/api/info`, {
      headers: endpointHeadersFor(url),
      signal: AbortSignal.timeout(INFO_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { version?: unknown; pid?: unknown };
    if (typeof body.version !== "string") return null;
    return { url, version: body.version, pid: typeof body.pid === "number" ? body.pid : 0 };
  } catch {
    return null;
  }
}

/** IDs of sessions the shared service is currently running, or null when unknown. */
export async function activeSessionIds(url: string): Promise<Set<string> | null> {
  try {
    const response = await fetch(`${url}/api/session/active`, {
      headers: endpointHeadersFor(url),
      signal: AbortSignal.timeout(INFO_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { data?: unknown };
    if (!body?.data || typeof body.data !== "object" || Array.isArray(body.data)) return null;
    return new Set(Object.keys(body.data));
  } catch {
    return null;
  }
}

/** True when the shared service reports no running session. */
export async function serviceIdle(url: string): Promise<boolean | "unknown"> {
  const active = await activeSessionIds(url);
  return active ? active.size === 0 : "unknown";
}

/** Stop the shared service and start it again from `binary` (TUI clients reconnect). */
export async function restartService(binary: string): Promise<void> {
  const env = managedServiceEnvironment(sharedLockDir());
  await Service.stop();
  await register(await Service.ensure({ command: [binary, "serve", "--service"], env }));
}

// Match the SDK's default registration path, including its homedir fallback.
function registrationPath(): string {
  return join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "opencode", "service.json");
}

type RegistrationState = "startable" | "live" | "unknown";

/** A failed probe is not proof of death. Only ESRCH permits a new start. */
function registrationState(file: string): RegistrationState {
  let text: string;
  try {
    if (!lstatSync(file).isFile()) return "unknown";
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        // A dangling symlink is an existing, ambiguous registration, not a
        // missing file. Never replace it through the service process.
        lstatSync(file);
        return "unknown";
      } catch (statError) {
        return (statError as NodeJS.ErrnoException).code === "ENOENT" ? "startable" : "unknown";
      }
    }
    return "unknown";
  }
  try {
    const record = JSON.parse(text) as { pid?: unknown; url?: unknown; version?: unknown; id?: unknown; password?: unknown } | null;
    if (!record || typeof record !== "object" || Array.isArray(record) || typeof record.url !== "string") return "unknown";
    const url = new URL(record.url);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname || url.username || url.password) return "unknown";
    if ((record.version !== undefined && typeof record.version !== "string") ||
        (record.id !== undefined && typeof record.id !== "string") ||
        (record.password !== undefined && typeof record.password !== "string")) return "unknown";
    return pidState(record.pid);
  } catch {
    return "unknown";
  }
}

function pidState(pid: unknown): RegistrationState {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return "unknown";
  try {
    process.kill(pid, 0);
    return "live";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "startable" : "unknown";
  }
}

function legacyStartDelay(lock: string): number {
  const token = readFileSync(lock, "utf8");
  if (!token) return 0;
  // The earlier BB lock was pid-timestamp-randomHex. Never unlink the inode:
  // concurrent successors still need the same kernel lock. A detached child
  // may be registering after its parent died, so allow a full startup window.
  const owner = /^([1-9]\d*)-(\d{13})-[a-f0-9]+$/.exec(token);
  if (!owner || Number(owner[2]) > Date.now() || pidState(Number(owner[1])) !== "startable") {
    throw new Error("Ambiguous legacy OpenCode start lock; not starting another service");
  }
  return Math.max(0, START_TIMEOUT_MS - (Date.now() - Number(owner[2])));
}

function assertStartable(file: string): void {
  if (registrationState(file) !== "startable") {
    throw new Error("OpenCode registration is live or cannot be verified; not starting another service");
  }
}

async function discover(file: string): Promise<Awaited<ReturnType<typeof Service.discover>>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Service.discover({ file }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("OpenCode discovery timed out")), DISCOVER_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const starts = new Map<string, Promise<AttachResult>>();

// On macOS lockf(1) retains this advisory lock while the command runs. `-k`
// is essential: unlinking the lock file can split waiters across two inodes.
// The shell publishes its PID while holding the lock, then waits for BB's
// permission before exec. Thus BB dying before permission cannot start a child,
// and after permission lockf survives BB, waiting until the contender exits.
const START_GATE = `
printf '%s\\n' "$$" >&3 || exit 1
exec 3>&-
IFS= read -r permission || exit 1
[ "$permission" = start ] || exit 1
exec "$@"
`;

function launchUnderLock(lock: string, binary: string, env: NodeJS.ProcessEnv) {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new Error("No supported OpenCode startup lock. Start OpenCode manually on this host.");
  }
  const [tool, ...flags] = process.platform === "darwin"
    ? ["/usr/bin/lockf", "-k", "-t", "0"]
    : ["/usr/bin/flock", "-n", "-E", "75", "-o"];
  return spawn(tool!, [...flags, lock, "/bin/sh", "-c", START_GATE,
    "bb-opencode-start", binary, "serve", "--service"], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore", "pipe"],
    env,
  });
}

async function attach(args: { dataDir: string; binary?: string; spawn?: boolean }, file: string): Promise<AttachResult> {
  let endpoint = await discover(file);
  if (!endpoint && args.spawn === false) {
    if (registrationState(file) !== "startable") throw new Error("OpenCode is registered but unavailable. Retry the connection later.");
    throw new Error("OpenCode service is not running. Start a thread to launch it, or run `opencode service start`.");
  }
  if (!endpoint && registrationState(file) === "live") {
    // Keep this caller group in discovery-only mode even if the registration
    // disappears during recovery. A later call can reassess a genuine exit.
    for (const wait of [250, 500, 1_000, 2_000]) {
      await timers.setTimeout(wait);
      endpoint = await discover(file);
      if (endpoint) break;
    }
    if (!endpoint) throw new Error("OpenCode is still unavailable; not starting another service");
  }
  let spawned = false;
  if (!endpoint) {
    const lock = join(sharedLockDir(), "opencode.service-start.lock");
    mkdirSync(sharedLockDir(), { recursive: true });
    try {
      writeFileSync(lock, "", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const lockStat = lstatSync(lock);
    if (!lockStat.isFile() || lockStat.nlink !== 1) throw new Error("Invalid OpenCode start lock");
    const grace = legacyStartDelay(lock);
    if (grace) {
      await timers.setTimeout(grace);
      const existing = await discover(file);
      if (existing) {
        const url = await register(existing);
        return { url, pid: 0, port: Number(new URL(url).port) || 0, spawned: false };
      }
    }
    let gateExited = false;
    let lockBusy = false;
    let cancelled = false;
    let contenderPid: number | undefined;
    let startError: Error | undefined;
    const deadline = Date.now() + START_TIMEOUT_MS;
    let gate: ReturnType<typeof launchUnderLock> | undefined;
    try {
      assertStartable(file);
      const env = managedServiceEnvironment(sharedLockDir());
      const attemptLock = () => {
        gateExited = false;
        lockBusy = false;
        const current = launchUnderLock(lock, args.binary ?? resolveOpenCodeBinary() ?? "opencode", { ...process.env, ...env });
        gate = current;
        current.once("error", (error) => { startError = new Error("Failed to acquire OpenCode start lock", { cause: error }); gateExited = true; });
        current.once("exit", (code) => {
          gateExited = true;
          // lockf's EX_TEMPFAIL (75) means another contender owns the lock.
          lockBusy = code === 75;
          if (!lockBusy && !spawned && !startError) startError = new Error("Failed to acquire OpenCode start lock");
        });
        current.stdin?.on("error", (error) => { startError = new Error("Failed to authorize OpenCode start", { cause: error }); });
        const output = current.stdio[3];
        let acknowledgement = "";
        output?.on("data", (chunk: Buffer) => {
          if (cancelled) return;
          acknowledgement += chunk.toString("utf8");
          if (!acknowledgement.includes("\n") && acknowledgement.length <= 32) return;
          const pid = Number(acknowledgement.trim());
          if (acknowledgement.length > 32 || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff || contenderPid !== undefined) {
            startError = new Error("Invalid OpenCode start lock acknowledgement");
            current.stdin?.end();
            return;
          }
          contenderPid = pid;
          try {
            // Recheck under the cross-process lock immediately before permission.
            // External actors that ignore this lock may still race this check.
            const currentLock = lstatSync(lock);
            if (!currentLock.isFile() || currentLock.dev !== lockStat.dev || currentLock.ino !== lockStat.ino ||
                currentLock.nlink !== 1) {
              throw new Error("OpenCode start lock changed; not starting another service");
            }
            if (legacyStartDelay(lock)) throw new Error("OpenCode start lock changed; not starting another service");
            assertStartable(file);
            if (inspectHold().status !== "clear") throw new Error(holdBlockMessage() ?? "OpenCode maintenance already in progress");
            spawned = true;
            current.stdin?.end("start\n");
          } catch (error) {
            startError = error instanceof Error ? error : new Error(String(error));
            current.stdin?.end();
          }
        });
      };
      attemptLock();
      let pause = 100;
      while (!endpoint && Date.now() < deadline) {
        if (startError) throw startError;
        await timers.setTimeout(Math.min(pause, Math.max(0, deadline - Date.now())));
        if (Date.now() >= deadline) break;
        endpoint = await discover(file);
        if (!endpoint && gateExited && spawned && registrationState(file) === "startable") {
          throw startError ?? new Error("OpenCode exited before registering its service");
        }
        if (!endpoint && gateExited && lockBusy && registrationState(file) === "startable") attemptLock();
        pause = Math.min(pause * 2, 1_000);
      }
      if (!endpoint) throw startError ?? new Error("Timed out waiting for the OpenCode service to start");
    } finally {
      // EOF cancels an unapproved gate; after approval the detached lockf
      // retains ownership even if BB times out or exits.
      cancelled = true;
      gate?.stdin?.end();
      gate?.unref();
      (gate?.stdin as { unref?: () => void } | undefined)?.unref?.();
      const output = gate?.stdio[3];
      (output as { unref?: () => void; resume?: () => void } | undefined)?.unref?.();
      (output as { resume?: () => void } | undefined)?.resume?.();
    }
  }
  const url = await register(endpoint);
  return { url, pid: 0, port: Number(new URL(url).port) || 0, spawned };
}

/**
 * Attach to OpenCode V2's shared background service (the same one the TUI
 * uses). `spawn: false` only discovers. Automatic starts never use ensure(),
 * which can terminate or replace an existing, temporarily unresponsive service.
 */
export async function attachOrSpawn(args: {
  dataDir: string;
  binary?: string;
  spawn?: boolean;
  during?: string;
}): Promise<AttachResult> {
  if (args.during !== "restart" && inspectHold().status !== "clear") {
    throw new Error(holdBlockMessage() ?? "OpenCode maintenance already in progress");
  }
  const busy = exclusiveKind();
  if (busy && busy !== args.during) {
    throw new Error(`OpenCode ${busy} already in progress`);
  }
  mkdirSync(args.dataDir, { recursive: true });
  const file = registrationPath();
  if (args.spawn === false) return attach(args, file);
  const pending = starts.get(file);
  if (pending) return pending;
  const start = attach(args, file);
  starts.set(file, start);
  try {
    return await start;
  } finally {
    if (starts.get(file) === start) starts.delete(file);
  }
}
