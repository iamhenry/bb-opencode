import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingestOpenCodeEvent, resetBridgeForTests, syncLiveTurnParts } from "../src/bridge.js";
import { createFakeOpenCode, type FakeOpenCode } from "./fake-opencode.js";
import { flush, options, send } from "./recovery-fixture.js";

const session = { threadId: "thr_1", providerThreadId: "ses_1", cwd: "/tmp/a", instructionMode: "append", options };
const turn = { ...session, clientRequestId: "req_1", input: [{ type: "text", text: "work", mentions: [] }],
  options: { ...options, providerOptions: { agent: "build" } } };
const stop = { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" };

describe("Stop across dispatch and recovery", () => {
  let dir: string;
  let fake: FakeOpenCode;
  const writes: Array<Record<string, unknown>> = [];

  function boot(): void {
    resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
  }

  const deltas = () => writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
  const boundaries = () => deltas().filter(delta => delta.kind === "turn.boundary");
  const recordPath = () => join(dir, "turn-recovery", `${createHash("sha256").update("thr_1").digest("hex")}.json`);

  async function startThread(): Promise<void> {
    send({ id: "start", method: "thread/start", params: session });
    await flush();
  }

  async function startTurn(): Promise<string> {
    await startThread();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    return fake.lastPrompt!.body.messageID as string;
  }

  function retainedInput(inputId: string): void {
    fake.messages.set("ses_1", [{ info: { id: inputId, role: "user" }, parts: [] }]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
    ] });
    fake.runningIds.add("ses_1");
  }

  async function reconnect(): Promise<void> {
    vi.useFakeTimers();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(300);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bb-stop-recovery-"));
    vi.stubEnv("HOME", dir);
    fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    boot();
  });

  afterEach(() => {
    resetBridgeForTests(undefined, dir);
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
    writes.length = 0;
  });

  it("cancels agent discovery locally, retires the record, and permits an immediate next turn", async () => {
    await startThread();
    let finishDiscovery!: (agents: typeof fake.agents) => void;
    fake.client.agents = () => new Promise(resolve => { finishDiscovery = resolve; });
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    expect(finishDiscovery).toBeTypeOf("function");
    expect(existsSync(recordPath())).toBe(true);

    send({ id: "stop", method: "thread/stop", params: stop });
    expect(boundaries()).toEqual([expect.objectContaining({ status: "interrupted" })]);
    expect(boundaries()[0]).not.toHaveProperty("providerCheckpointId");
    expect(existsSync(recordPath())).toBe(false);
    expect(deltas().some(delta => delta.summary === "OpenCode stop unconfirmed")).toBe(false);
    expect(fake.calls.abort).toBe(0);

    fake.client.agents = async () => fake.agents;
    send({ id: "next", method: "turn/start", params: { ...turn, clientRequestId: "next" } });
    await flush();
    expect(writes).toContainEqual(expect.objectContaining({ id: "next", result: {} }));
    expect(fake.calls.promptAsync).toBe(1);
    finishDiscovery([]);
    await flush();
    expect(fake.calls.promptAsync).toBe(1);
    expect(boundaries()).toHaveLength(1);
  });

  it("ignores a late agent discovery rejection after a successor starts", async () => {
    await startThread();
    let rejectDiscovery!: (error: Error) => void;
    fake.client.agents = () => new Promise((_resolve, reject) => { rejectDiscovery = reject; });
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    send({ id: "stop", method: "thread/stop", params: stop });
    fake.client.agents = async () => fake.agents;
    send({ id: "next", method: "turn/start", params: { ...turn, clientRequestId: "next" } });
    await flush();
    expect(fake.calls.promptAsync).toBe(1);
    rejectDiscovery(new Error("discovery failed after Stop"));
    await flush();
    expect(boundaries()).toEqual([expect.objectContaining({ status: "interrupted" })]);
    expect(fake.calls.abort).toBe(0);
  });

  it("keeps Stop unconfirmed and blocks another prompt while submission is in flight", async () => {
    let finishPrompt!: () => void;
    fake.promptImpl = () => new Promise(resolve => { finishPrompt = () => resolve(undefined); });
    await startTurn();
    send({ id: "stop", method: "thread/stop", params: stop });
    expect(fake.calls.abort).toBe(0);
    expect(JSON.parse(readFileSync(recordPath(), "utf8"))).toMatchObject({ state: "stopped", ambiguousWrite: true });
    finishPrompt();
    await flush();
    send({ id: "next", method: "turn/start", params: { ...turn, clientRequestId: "next" } });
    await flush();
    expect(writes).toContainEqual(expect.objectContaining({ id: "next", error: expect.objectContaining({ message: expect.stringMatching(/stop.*unconfirmed/i) }) }));
    expect(fake.calls.promptAsync).toBe(1);
    expect(boundaries()).toHaveLength(1);
    expect(JSON.parse(readFileSync(recordPath(), "utf8"))).toMatchObject({ state: "stopped", ambiguousWrite: false });
  });

  it("confirms an in-flight Stop only after submission settles and the exact terminal is durable", async () => {
    let finishPrompt!: () => void;
    fake.promptImpl = () => new Promise(resolve => { finishPrompt = () => resolve(undefined); });
    const inputId = await startTurn();
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { id: "evt_done", type: "session.execution.succeeded" },
    ] });
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    send({ id: "stop", method: "thread/stop", params: stop });
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(1600);
    expect(existsSync(recordPath())).toBe(true);
    expect(deltas().some(delta => delta.summary === "OpenCode completed after Stop")).toBe(false);
    finishPrompt();
    await vi.advanceTimersByTimeAsync(0);
    expect(deltas()).toContainEqual(expect.objectContaining({ summary: "OpenCode completed after Stop" }));
    expect(existsSync(recordPath())).toBe(false);
    expect(fake.calls.abort).toBe(0);
  });

  it("fails closed on restart if an in-flight submission has no known outcome", async () => {
    fake.promptImpl = () => new Promise(() => undefined);
    await startTurn();
    send({ id: "stop", method: "thread/stop", params: stop });
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    send({ id: "next", method: "turn/start", params: { ...turn, clientRequestId: "next" } });
    await flush();
    expect(writes).toContainEqual(expect.objectContaining({ id: "next", error: expect.objectContaining({ message: expect.stringMatching(/stop.*unconfirmed/i) }) }));
    expect(fake.calls.abort).toBe(0);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("does not infer pre-dispatch cancellation from a restored active record", async () => {
    fake.promptImpl = () => new Promise(() => undefined);
    const inputId = await startTurn();
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    retainedInput(inputId);
    await syncLiveTurnParts("ses_1");
    send({ id: "stop", method: "thread/stop", params: stop });
    expect(deltas()).toContainEqual(expect.objectContaining({ summary: "OpenCode stop unconfirmed" }));
    expect(fake.calls.abort).toBe(0);
    expect(JSON.parse(readFileSync(recordPath(), "utf8"))).toMatchObject({ state: "stopped" });
  });

  it("immediately interrupts positively correlated work after reconnect", async () => {
    const inputId = await startTurn();
    retainedInput(inputId);
    await reconnect();
    send({ id: "stop", method: "thread/stop", params: stop });
    expect(fake.calls.abort).toBe(1);
    expect(fake.lastAbort).toMatchObject({ id: "ses_1" });
    await vi.advanceTimersByTimeAsync(0);
    expect(boundaries()).toEqual([expect.objectContaining({ status: "interrupted" })]);
    expect(deltas().some(delta => delta.summary === "OpenCode stop unconfirmed")).toBe(false);
    expect(existsSync(recordPath())).toBe(false);
  });

  it("interrupts correlated work after native shutdown recovery on the same connection", async () => {
    const inputId = await startTurn();
    retainedInput(inputId);
    await ingestOpenCodeEvent({ type: "session.recovery.interrupted", properties: { sessionID: "ses_1", reason: "shutdown" } });
    send({ id: "stop", method: "thread/stop", params: stop });
    expect(fake.calls.abort).toBe(1);
    await flush();
    expect(boundaries()).toEqual([expect.objectContaining({ status: "interrupted" })]);
  });

  it("never aborts offline or replays an offline Stop after reconnection", async () => {
    const inputId = await startTurn();
    retainedInput(inputId);
    vi.useFakeTimers();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    send({ id: "stop", method: "thread/stop", params: stop });
    expect(fake.calls.abort).toBe(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(fake.calls.abort).toBe(0);
    expect(deltas()).toContainEqual(expect.objectContaining({ summary: "OpenCode stop unconfirmed" }));
  });

  it.each(["newer-history", "newer-log", "missing-log", "terminal-history", "terminal-log"] as const)(
    "withholds a recovered Stop without current ownership evidence: %s", async scenario => {
      const inputId = await startTurn();
      retainedInput(inputId);
      if (scenario === "newer-history") fake.messages.get("ses_1")!.push({ info: { id: "newer", role: "user" }, parts: [] });
      if (scenario === "newer-log") fake.client.sessionLog = async () => ({ retained: true, events: [
        { type: "session.inbox.delivered", data: { inboxID: inputId } },
        { type: "session.inbox.delivered", data: { inboxID: "newer" } },
      ] });
      if (scenario === "missing-log") fake.client.sessionLog = async () => ({ retained: false, events: [] });
      if (scenario === "terminal-history") fake.messages.get("ses_1")!.push({ info: { id: "msg_old", role: "idle", outcome: "succeeded" }, parts: [] });
      if (scenario === "terminal-log") fake.client.sessionLog = async () => ({ retained: true, events: [
        { type: "session.inbox.delivered", data: { inboxID: inputId } },
        { type: "session.execution.succeeded", id: "evt_old" },
      ] });
      await reconnect();
      send({ id: "stop", method: "thread/stop", params: stop });
      expect(fake.calls.abort).toBe(0);
      expect(deltas()).toContainEqual(expect.objectContaining({ summary: "OpenCode stop unconfirmed" }));
      await vi.advanceTimersByTimeAsync(1500);
      expect(fake.calls.abort).toBe(0);
    },
  );

  it.each(["new-user", "idle", "disconnect"] as const)("invalidates recovered ownership on %s", async event => {
    const inputId = await startTurn();
    retainedInput(inputId);
    await reconnect();
    if (event === "new-user") await ingestOpenCodeEvent({ type: "message.updated", properties: { sessionID: "ses_1", info: { id: "newer", role: "user" } } });
    if (event === "idle") await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    if (event === "disconnect") await ingestOpenCodeEvent({ type: "server.disconnected" });
    send({ id: "stop", method: "thread/stop", params: stop });
    expect(fake.calls.abort).toBe(0);
    await vi.advanceTimersByTimeAsync(1500);
    expect(fake.calls.abort).toBe(0);
  });

  it("withholds Stop while a shutdown event is being checked for staleness", async () => {
    const inputId = await startTurn();
    retainedInput(inputId);
    await reconnect();
    let resumeLog!: (value: { retained: boolean; events: Array<{ type: string }> }) => void;
    let started!: () => void;
    const lookupStarted = new Promise<void>(resolve => { started = resolve; });
    fake.client.sessionLog = () => new Promise(resolve => { resumeLog = resolve; started(); });
    const event = ingestOpenCodeEvent({ type: "session.recovery.interrupted", properties: { sessionID: "ses_1", reason: "shutdown", eventId: "evt_shutdown" } });
    await lookupStarted;
    send({ id: "stop", method: "thread/stop", params: stop });
    expect(fake.calls.abort).toBe(0);
    resumeLog({ retained: false, events: [] });
    await event;
    expect(boundaries()).toHaveLength(1);
  });

  it("does not grant Stop authority to a history read overtaken by a newer user event", async () => {
    const inputId = await startTurn();
    vi.useFakeTimers();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(300);
    retainedInput(inputId);
    let resumeLog!: (value: { retained: boolean; events: Array<{ type: string; data?: Record<string, unknown> }> }) => void;
    let started!: () => void;
    const lookupStarted = new Promise<void>(resolve => { started = resolve; });
    fake.client.sessionLog = () => new Promise(resolve => { resumeLog = resolve; started(); });
    const checking = syncLiveTurnParts("ses_1");
    await lookupStarted;
    await ingestOpenCodeEvent({ type: "message.updated", properties: { sessionID: "ses_1", info: { id: "newer", role: "user" } } });
    resumeLog({ retained: true, events: [{ type: "session.inbox.delivered", data: { inboxID: inputId } }] });
    await checking;
    send({ id: "stop", method: "thread/stop", params: stop });
    expect(fake.calls.abort).toBe(0);
  });

  it("does not resurrect a stopped turn when a late ownership check completes", async () => {
    const inputId = await startTurn();
    vi.useFakeTimers();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(300);
    // Reconnect had no correlated input, so recovery is still unresolved.
    retainedInput(inputId);
    let resumeLog!: (value: { retained: boolean; events: Array<{ type: string; data?: Record<string, unknown> }> }) => void;
    let checkingStarted!: () => void;
    const started = new Promise<void>(resolve => { checkingStarted = resolve; });
    fake.client.sessionLog = () => new Promise(resolve => { resumeLog = resolve; checkingStarted(); });
    const checking = syncLiveTurnParts("ses_1");
    await started;
    send({ id: "stop", method: "thread/stop", params: stop });
    resumeLog({ retained: true, events: [{ type: "session.inbox.delivered", data: { inboxID: inputId } }] });
    await checking;
    expect(fake.calls.abort).toBe(0);
    expect(boundaries()).toHaveLength(1);
  });
});
