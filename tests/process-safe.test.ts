import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  discover: vi.fn(), ensure: vi.fn(), stop: vi.fn(), spawn: vi.fn(),
}));
vi.mock("node:timers/promises", () => ({ default: {
  setTimeout: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
} }));
vi.mock("@opencode/client/service", () => ({ Service: {
  discover: mocks.discover,
  ensure: mocks.ensure,
  stop: mocks.stop,
  headers: (endpoint: { auth?: { username: string; password: string } }) => endpoint.auth
    ? { authorization: `Basic ${Buffer.from(`${endpoint.auth.username}:${endpoint.auth.password}`).toString("base64")}` }
    : undefined,
} }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));

import { endpointHeadersFor } from "../src/client.js";
import { attachOrSpawn, restartService, serviceIdle } from "../src/process.js";

describe("safe service acquisition", () => {
  let home: string;
  let state: string;
  let registration: string;
  const original = { home: process.env.HOME, state: process.env.XDG_STATE_HOME, config: process.env.OPENCODE_CONFIG };

  beforeEach(() => {
    vi.clearAllMocks();
    home = mkdtempSync(join(tmpdir(), "bb-safe-process-"));
    state = join(home, "state");
    registration = join(state, "opencode", "service.json");
    process.env.HOME = home;
    process.env.XDG_STATE_HOME = state;
    delete process.env.OPENCODE_CONFIG;
    mocks.discover.mockResolvedValue(undefined);
    mocks.spawn.mockImplementation(() => {
      const input = new PassThrough();
      const output = new PassThrough();
      const child = Object.assign(new EventEmitter(), { stdin: input, stdio: [input, null, null, output], unref: vi.fn() });
      queueMicrotask(() => output.write("12345\n"));
      return child;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    if (original.home === undefined) delete process.env.HOME; else process.env.HOME = original.home;
    if (original.state === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = original.state;
    if (original.config === undefined) delete process.env.OPENCODE_CONFIG; else process.env.OPENCODE_CONFIG = original.config;
    rmSync(home, { recursive: true, force: true });
  });

  function writeRegistration(value: string) {
    mkdirSync(join(state, "opencode"), { recursive: true });
    writeFileSync(registration, value);
  }
  const args = () => ({ dataDir: join(home, "data"), binary: "/fake/opencode" });

  it("attaches using discovered authentication and never schedules a restart", async () => {
    const endpoint = { url: "http://127.0.0.1:1234", auth: { type: "basic", username: "opencode", password: "test-only" } };
    mocks.discover.mockResolvedValue(endpoint);
    vi.useFakeTimers();
    expect(await attachOrSpawn(args())).toMatchObject({ url: endpoint.url, port: 1234 });
    expect(endpointHeadersFor(endpoint.url)).toEqual({ authorization: `Basic ${Buffer.from("opencode:test-only").toString("base64")}` });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.ensure).not.toHaveBeenCalled();
    expect(mocks.stop).not.toHaveBeenCalled();
  });

  it("shares discovery across 42 callers until the live service recovers", async () => {
    vi.useFakeTimers();
    const url = "http://127.0.0.1:1234";
    writeRegistration(JSON.stringify({ url, pid: process.pid }));
    for (let i = 0; i < 4; i++) mocks.discover.mockResolvedValueOnce(undefined);
    mocks.discover.mockResolvedValueOnce({ url });
    const pending = Promise.all(Array.from({ length: 42 }, () => attachOrSpawn(args())));
    await vi.advanceTimersByTimeAsync(4_000);
    expect((await pending).every(result => result.url === url)).toBe(true);
    expect(mocks.discover).toHaveBeenCalledTimes(5);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.ensure).not.toHaveBeenCalled();
    expect(mocks.stop).not.toHaveBeenCalled();
  });

  it.each([
    ["live", JSON.stringify({ url: "http://127.0.0.1:1234", pid: process.pid })],
    ["missing pid", "{}"],
    ["zero pid", '{"url":"http://127.0.0.1:1234","pid":0}'],
    ["negative pid", '{"url":"http://127.0.0.1:1234","pid":-1}'],
    ["fractional pid", '{"url":"http://127.0.0.1:1234","pid":1.5}'],
    ["dead pid with malformed URL", '{"url":"invalid","pid":54321}'],
    ["corrupt registration", "{"],
  ])("fails closed for %s", async (_label, data) => {
    writeRegistration(data);
    const kill = vi.spyOn(process, "kill");
    await expect(attachOrSpawn(args())).rejects.toThrow(/not starting another service/);
    expect(readFileSync(registration, "utf8")).toBe(data);
    expect(kill.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.ensure).not.toHaveBeenCalled();
    expect(mocks.stop).not.toHaveBeenCalled();
  });

  it("treats a permission-denied PID as unknown", async () => {
    writeRegistration('{"url":"http://127.0.0.1:1234","pid":54321}');
    vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("denied"), { code: "EPERM" }); });
    await expect(attachOrSpawn(args())).rejects.toThrow(/not starting another service/);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("fails closed on a dangling registration symlink", async () => {
    mkdirSync(join(state, "opencode"), { recursive: true });
    symlinkSync(join(home, "missing"), registration);
    await expect(attachOrSpawn(args())).rejects.toThrow(/not starting another service/);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each(["absent", "dead"])("starts one detached contender for %s registration and discovers its auth", async (kind) => {
    if (kind === "dead") {
      writeRegistration('{"url":"http://127.0.0.1:1234","pid":54321}');
      vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
    }
    const endpoint = { url: "http://127.0.0.1:7654", auth: { type: "basic", username: "opencode", password: "secret" } };
    mocks.discover.mockResolvedValueOnce(undefined).mockResolvedValue(endpoint);
    const [a, b] = await Promise.all([attachOrSpawn(args()), attachOrSpawn(args())]);
    expect(a.url).toBe(endpoint.url);
    expect(b.url).toBe(endpoint.url);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    const [binary, argv, options] = mocks.spawn.mock.calls[0]!;
    expect(binary).toBe(process.platform === "darwin" ? "/usr/bin/lockf" : "/usr/bin/flock");
    expect(argv.slice(-3)).toEqual(["/fake/opencode", "serve", "--service"]);
    expect(options).toMatchObject({ detached: true, stdio: ["pipe", "ignore", "ignore", "pipe"], env: { XDG_STATE_HOME: state, OPENCODE_CONFIG: expect.any(String) } });
    const config = JSON.parse(readFileSync(options.env.OPENCODE_CONFIG, "utf8"));
    expect(config.plugins[0]).toContain("bb-background-subagents");
    if (kind === "dead") expect(readFileSync(registration, "utf8")).toBe('{"url":"http://127.0.0.1:1234","pid":54321}');
    expect(mocks.ensure).not.toHaveBeenCalled();
    expect(mocks.stop).not.toHaveBeenCalled();
  });

  it("never starts with spawn:false", async () => {
    await expect(attachOrSpawn({ ...args(), spawn: false })).rejects.toThrow(/not running/);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("bounds an unresponsive discovery and does not start anything", async () => {
    vi.useFakeTimers();
    mocks.discover.mockReturnValue(new Promise(() => {}));
    const result = attachOrSpawn(args()).then(() => "ok", (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(3_001);
    expect(await result).toMatch(/discovery timed out/);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("keeps the start claim after a timeout while the spawned contender is alive", async () => {
    vi.useFakeTimers();
    let launched = 0;
    let approved = 0;
    mocks.spawn.mockImplementation(() => {
      const input = new PassThrough();
      const output = new PassThrough();
      const child = Object.assign(new EventEmitter(), { stdin: input, stdio: [input, null, null, output], unref: vi.fn() });
      launched++;
      input.on("data", () => { approved++; });
      queueMicrotask(() => launched === 1 ? output.write("12345\n") : child.emit("exit", 75));
      return child;
    });
    const result = attachOrSpawn(args()).then(() => "ok", (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(15_001);
    expect(await result).toMatch(/Timed out waiting/);
    expect(mocks.spawn).toHaveBeenCalledOnce();
    const next = attachOrSpawn(args()).then(() => "ok", (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(15_001);
    expect(await next).toMatch(/Timed out waiting/);
    expect(mocks.spawn.mock.calls.length).toBeGreaterThan(1);
    expect(approved).toBe(1);
    expect(mocks.ensure).not.toHaveBeenCalled();
  });

  it("does not start if another process registers between discovery and the start claim", async () => {
    mocks.discover.mockImplementationOnce(async () => {
      writeRegistration(JSON.stringify({ url: "http://127.0.0.1:1234", pid: process.pid }));
      return undefined;
    });
    await expect(attachOrSpawn(args())).rejects.toThrow(/not starting another service/);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("allows discovery-only calls to remain read-only while a start is in flight", async () => {
    vi.useFakeTimers();
    const start = attachOrSpawn(args()).then(() => "ok", (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(1);
    await expect(attachOrSpawn({ ...args(), spawn: false })).rejects.toThrow(/not running/);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await start).toMatch(/Timed out waiting/);
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });

  it("retains explicit manual restart", async () => {
    mocks.ensure.mockResolvedValue({ url: "http://127.0.0.1:1234" });
    await restartService("/fake/opencode");
    expect(mocks.stop).toHaveBeenCalledOnce();
    expect(mocks.ensure).toHaveBeenCalledOnce();
  });

  it("does not mistake an invalid active-session response for an idle service", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));
    await expect(serviceIdle("http://fake.invalid")).resolves.toBe("unknown");
  });
});
