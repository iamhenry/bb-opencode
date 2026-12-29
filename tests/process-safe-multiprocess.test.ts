import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import timers from "node:timers/promises";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

type LogEntry = { event: "start" | "exit"; pid: number; time: number };
type Worker = { child: ChildProcess; done: Promise<void>; output: () => string; name: string };

describe.skipIf(!["darwin", "linux"].includes(process.platform))("safe acquisition across real processes", () => {
  let home: string;
  let bundle: string;
  let binary: string;
  let workers: Worker[];

  beforeEach(async () => {
    // Compilation is part of the test; the real HOME / XDG paths are untouched.
    home = mkdtempSync(join(process.env.OPENCODE_TEST_TMP_ROOT ?? tmpdir(), "bb-safe-multiprocess-"));
    workers = [];
    bundle = join(home, "worker.mjs");
    await build({ entryPoints: [resolve("tests/process-safe-worker.ts")], outfile: bundle, bundle: true, platform: "node", format: "esm", logLevel: "silent" });
    binary = join(home, "fake-opencode");
    const fake = resolve("tests/process-safe-contender.mjs");
    writeFileSync(binary, `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${fake.replaceAll("'", "'\\''")}' "$@"\n`);
    chmodSync(binary, 0o700);
  });

  const file = (name: string) => join(home, name);
  const mark = (name: string) => writeFileSync(file(name), "1");
  const logs = (): LogEntry[] => existsSync(file("contenders.log"))
    ? readFileSync(file("contenders.log"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as LogEntry)
    : [];
  const starts = () => logs().filter(entry => entry.event === "start");
  const result = (name: string) => JSON.parse(readFileSync(file(`result-${name}`), "utf8")) as { ok: boolean; spawned?: boolean; url?: string; error?: string };

  async function waitFor(test: () => boolean, description: string, timeout = 20_000): Promise<void> {
    const deadline = Date.now() + timeout;
    while (!test()) {
      if (Date.now() >= deadline) throw new Error(`Timed out: ${description}; workers: ${workers.map(worker => `${worker.name}=${worker.child.exitCode ?? worker.child.signalCode ?? "running"}`).join(", ")}; ${workers.map(worker => worker.output()).filter(Boolean).join(" | ")}`);
      await timers.setTimeout(25);
    }
  }

  function run(name: string, pauseGate = false): Worker {
    const child = spawn(process.execPath, [bundle], {
      cwd: home,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        XDG_STATE_HOME: join(home, "state"),
        XDG_CONFIG_HOME: join(home, "config"),
        XDG_DATA_HOME: join(home, "data-home"),
        TMPDIR: home,
        TEST_CONTROL: home,
        TEST_BINARY: binary,
        TEST_WORKER: name,
        ...(pauseGate ? { TEST_PAUSE_GATE: "1" } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout?.on("data", chunk => { output += String(chunk).slice(0, 1000); });
    child.stderr?.on("data", chunk => { output += String(chunk).slice(0, 1000); });
    const done = new Promise<void>((resolveDone, reject) => {
      child.once("error", reject);
      child.once("close", () => resolveDone());
    });
    const worker = { child, done, output: () => output, name };
    workers.push(worker);
    return worker;
  }

  afterEach(async () => {
    // Signal only processes created by this test. Never touch OpenCode or BB.
    for (const entry of starts()) mark(`exit-${entry.pid}`);
    for (const worker of workers) {
      if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill("SIGKILL");
    }
    await Promise.all(workers.map(worker => worker.done));
    await waitFor(() => starts().every(entry => logs().some(end => end.event === "exit" && end.pid === entry.pid)), "test contenders exit", 5_000);
    rmSync(home, { recursive: true, force: true });
  });

  it("starts exactly one contender for 42 cold simultaneous callers", async () => {
    const all = Array.from({ length: 42 }, (_, i) => run(String(i)));
    await waitFor(() => readdirSync(home).filter(name => name.startsWith("ready-")).length === 42, "42 workers ready", 35_000);
    mark("publish");
    mark("go");
    await Promise.all(all.map(worker => worker.done));
    const results = all.map(worker => result(worker.name));
    expect(results.every(value => value.ok)).toBe(true);
    expect(new Set(results.map(value => value.url)).size).toBe(1);
    expect(results.filter(value => value.spawned)).toHaveLength(1);
    expect(starts()).toHaveLength(1);
  }, 65_000);

  it("recovers after the owner dies before it can authorize the contender", async () => {
    const owner = run("owner", true);
    await waitFor(() => existsSync(file("ready-owner")), "owner ready");
    mark("go");
    await waitFor(() => existsSync(file("gate-owner")), "owner holds lock");
    expect(starts()).toHaveLength(0);
    owner.child.kill("SIGKILL");
    await owner.done;
    mark("publish");
    const successor = run("successor");
    await successor.done;
    expect(result(successor.name).ok).toBe(true);
    expect(starts()).toHaveLength(1);
  }, 35_000);

  it("recovers a stale token from a dead legacy owner without unlinking the lock", async () => {
    const directory = file(".bb/plugins/opencode");
    mkdirSync(directory, { recursive: true });
    const lock = join(directory, "opencode.service-start.lock");
    const token = `2147483647-${Date.now() - 30000}-abc`;
    writeFileSync(lock, token);
    mark("publish");
    mark("go");
    const worker = run("stale");
    await worker.done;
    expect(result("stale").ok).toBe(true);
    expect(starts()).toHaveLength(1);
    expect(readFileSync(lock, "utf8")).toBe(token);
  }, 20_000);

  it("refuses an older token lock whose child status cannot be known", async () => {
    const lockDirectory = file(".bb/plugins/opencode");
    mkdirSync(lockDirectory, { recursive: true });
    writeFileSync(join(lockDirectory, "opencode.service-start.lock"), "1234-old-token");
    const worker = run("legacy");
    await waitFor(() => existsSync(file("ready-legacy")), "worker ready");
    mark("go");
    await worker.done;
    expect(result("legacy")).toMatchObject({ ok: false, error: expect.stringMatching(/Ambiguous legacy/) });
    expect(starts()).toHaveLength(0);
    expect(readFileSync(join(lockDirectory, "opencode.service-start.lock"), "utf8")).toBe("1234-old-token");
  }, 20_000);

  it("does not start if the lock inode changes before permission", async () => {
    const worker = run("replace", true);
    await waitFor(() => existsSync(file("ready-replace")), "worker ready");
    mark("go");
    await waitFor(() => existsSync(file("gate-replace")), "gate locked");
    const lock = file(".bb/plugins/opencode/opencode.service-start.lock");
    renameSync(lock, `${lock}.original`);
    writeFileSync(lock, "");
    // SIGCONT releases the test's paused acknowledgement without any effect on
    // production code or processes outside this temporary test environment.
    worker.child.kill("SIGCONT");
    await worker.done;
    expect(result("replace")).toMatchObject({ ok: false, error: expect.stringMatching(/lock changed/) });
    expect(starts()).toHaveLength(0);
  }, 20_000);

  it("keeps a dead owner's live child protected, then admits one successor", async () => {
    const owner = run("owner");
    await waitFor(() => existsSync(file("ready-owner")), "owner ready");
    mark("go");
    await waitFor(() => starts().length === 1, "first contender starts");
    const first = starts()[0]!;
    owner.child.kill("SIGKILL");
    await owner.done;
    const successors = Array.from({ length: 8 }, (_, i) => run(`successor-${i}`));
    await waitFor(() => successors.every(worker => existsSync(file(`ready-${worker.name}`))), "successors ready");
    await timers.setTimeout(1_500);
    expect(starts()).toHaveLength(1);
    mark(`exit-${first.pid}`);
    await waitFor(() => starts().length === 2, "new contender after first exits");
    mark("publish");
    await Promise.all(successors.map(worker => worker.done));
    expect(successors.map(worker => result(worker.name)).every(value => value.ok)).toBe(true);
    expect(starts()).toHaveLength(2);
    const exitFirst = logs().find(entry => entry.event === "exit" && entry.pid === first.pid)!;
    expect(starts()[1]!.time).toBeGreaterThanOrEqual(exitFirst.time);
  }, 45_000);

  it("retains the lock after a real start timeout while the contender lives", async () => {
    const owner = run("owner");
    await waitFor(() => existsSync(file("ready-owner")), "owner ready");
    mark("go");
    await owner.done;
    expect(result("owner")).toMatchObject({ ok: false, error: expect.stringMatching(/Timed out waiting/) });
    expect(starts()).toHaveLength(1);
    const first = starts()[0]!;
    const successor = run("successor");
    await waitFor(() => existsSync(file("ready-successor")), "successor ready");
    await timers.setTimeout(1_500);
    expect(starts()).toHaveLength(1);
    mark(`exit-${first.pid}`);
    await waitFor(() => starts().length === 2, "successor starts after exit");
    mark("publish");
    await successor.done;
    expect(result("successor").ok).toBe(true);
    expect(starts()).toHaveLength(2);
  }, 40_000);
});
