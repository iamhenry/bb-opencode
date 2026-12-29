import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomicText } from "./recovery-storage.js";

/** Parse the persisted/UI representation; null means unlimited. */
export function parseRecoveryTimeout(value: string): number | null {
  if (value === "") return null;
  if (!/^\d+$/.test(value)) throw new Error("Enter a nonnegative whole number of seconds, or leave blank for unlimited.");
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds)) throw new Error("Enter a nonnegative whole number of seconds, or leave blank for unlimited.");
  return seconds;
}

const SETTINGS_FILE = "recovery-timeout-seconds";

export function writeRecoveryTimeout(dataDir: string, value: string): void {
  parseRecoveryTimeout(value);
  writeAtomicText(join(dataDir, SETTINGS_FILE), value);
}

export function readRecoveryTimeout(dataDir: string): number | null {
  try { return parseRecoveryTimeout(readFileSync(join(dataDir, SETTINGS_FILE), "utf8")); }
  catch { return null; }
}

/** Deadlines apply to unresolved recovery, never to the remote execution. */
export class RecoveryTimeout<T> {
  private readonly pending = new Map<T, { since: number; timer?: ReturnType<typeof setTimeout> }>();
  private monitor?: ReturnType<typeof setInterval>;
  private lastTimeout: number | null | undefined;

  constructor(
    private readonly timeoutSeconds: () => number | null,
    private readonly now: () => number,
    private readonly expire: (turn: T) => void,
  ) {}

  lost(turn: T, since = this.now()): void {
    if (!this.pending.has(turn)) this.pending.set(turn, { since });
    this.schedule(turn);
    if (this.pending.size && !this.monitor) {
      this.lastTimeout = this.timeoutSeconds();
      this.monitor = setInterval(() => {
        const current = this.timeoutSeconds();
        if (current !== this.lastTimeout) this.update();
      }, 100);
      this.monitor.unref?.();
    }
  }

  recovered(turn: T): void {
    const entry = this.pending.get(turn);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.pending.delete(turn);
    this.stopMonitorIfIdle();
  }

  isPending(turn: T): boolean {
    return this.pending.has(turn);
  }

  update(): void {
    this.lastTimeout = this.timeoutSeconds();
    for (const turn of [...this.pending.keys()]) this.schedule(turn, this.lastTimeout);
  }

  dispose(): void {
    for (const turn of [...this.pending.keys()]) this.recovered(turn);
  }

  private stopMonitorIfIdle(): void {
    if (this.pending.size || !this.monitor) return;
    clearInterval(this.monitor);
    this.monitor = undefined;
    this.lastTimeout = undefined;
  }

  private schedule(turn: T, configured = this.timeoutSeconds()): void {
    const entry = this.pending.get(turn);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    const seconds = configured;
    if (seconds === null) return;
    const remaining = seconds * 1000 - Math.max(0, this.now() - entry.since);
    if (remaining <= 0) {
      this.pending.delete(turn);
      this.stopMonitorIfIdle();
      this.expire(turn);
      return;
    }
    entry.timer = setTimeout(() => this.schedule(turn), Math.min(remaining, 2_147_483_647));
    entry.timer.unref?.();
  }
}
