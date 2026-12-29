import childProcess from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import timers from "node:timers/promises";

const control = process.env.TEST_CONTROL!;
const worker = process.env.TEST_WORKER!;

// Test-only crash point: the gate owns the OS lock but has not received
// permission to exec. The parent test sends SIGKILL after the marker appears.
if (process.env.TEST_PAUSE_GATE === "1") {
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = ((...args: Parameters<typeof originalSpawn>) => {
    const child = originalSpawn(...args);
    const output = child.stdio[3];
    output?.once("readable", () => {
      writeFileSync(join(control, `gate-${worker}`), "ready");
      process.kill(process.pid, "SIGSTOP");
    });
    return child;
  }) as typeof originalSpawn;
  syncBuiltinESMExports();
}

const { attachOrSpawn } = await import("../src/process.js");
writeFileSync(join(control, `ready-${worker}`), "ready");
while (!existsSync(join(control, "go"))) await timers.setTimeout(20);
try {
  const result = await attachOrSpawn({ dataDir: join(control, "data"), binary: process.env.TEST_BINARY! });
  writeFileSync(join(control, `result-${worker}`), JSON.stringify({ ok: true, ...result }));
} catch (error) {
  writeFileSync(join(control, `result-${worker}`), JSON.stringify({ ok: false, error: String(error) }));
}
