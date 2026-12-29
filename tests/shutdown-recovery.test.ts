import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingestOpenCodeEvent, resetBridgeForTests } from "../src/bridge.js";
import { createV2EventState, translateV2Event } from "../src/v2-map.js";
import { createFakeOpenCode } from "./fake-opencode.js";
import { options, send } from "./recovery-fixture.js";

type LogEvent = { id?: string; type: string; data?: Record<string, unknown> };

describe("shutdown recovery ownership", () => {
  let dir: string;
  const writes: Array<Record<string, unknown>> = [];
  let fake: ReturnType<typeof createFakeOpenCode>;
  let events: LogEvent[];
  let timeout: number | null;
  let now: number;
  const session = () => ({ threadId: "thr_1", providerThreadId: "ses_1", cwd: dir, instructionMode: "append", options });
  const turn = (id: string) => ({ ...session(), clientRequestId: id,
    input: [{ type: "text", text: id, mentions: [] }] });
  const deltas = () => writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
  const boundaries = () => deltas().filter(delta => delta.kind === "turn.boundary");
  const delivered = (inputId: string): LogEvent => ({ type: "session.inbox.delivered", data: { sessionID: "ses_1", inboxID: inputId } });
  const shutdown = (id: string): LogEvent => ({ id, type: "session.execution.interrupted", data: { sessionID: "ses_1", reason: "shutdown" } });
  const succeeded = (id: string): LogEvent => ({ id, type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
  const emit = async (event: LogEvent) => {
    for (const mapped of translateV2Event(createV2EventState(), event)) await ingestOpenCodeEvent(mapped);
  };
  const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
    attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }),
    now: () => now, getRecoveryTimeoutSeconds: () => timeout, write: message => writes.push(message) });
  const start = async () => {
    send({ id: "start", method: "thread/start", params: session() });
    await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "start", result: expect.anything() })), { interval: 5 });
    send({ id: "old", method: "turn/start", params: turn("old") });
    await vi.waitFor(() => expect(fake.calls.promptAsync).toBe(1), { interval: 5 });
    await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "old", result: {} })), { interval: 5 });
    return fake.lastPrompt!.body.messageID as string;
  };
  const startSuccessor = async () => {
    send({ id: "new", method: "turn/start", params: turn("new") });
    await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "new", result: {} })), { interval: 5 });
    await vi.waitFor(() => expect(fake.calls.promptAsync).toBe(2), { interval: 5 });
    return fake.lastPrompt!.body.messageID as string;
  };
  const history = (inputId: string, marker?: string) => [
    { info: { id: inputId, role: "user" }, parts: [] },
    ...(marker ? [{ info: { id: marker, role: "idle", outcome: "succeeded" }, parts: [] }] : []),
  ];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bb-shutdown-recovery-"));
    vi.stubEnv("HOME", dir);
    fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    events = [];
    timeout = 0;
    now = 1_000;
    fake.client.sessionLog = async () => ({ retained: true, events });
    boot();
  });

  afterEach(() => {
    resetBridgeForTests(undefined, dir);
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
    writes.length = 0;
  });

  it("preserves event IDs and session ownership when translating shutdown", () => {
    expect(translateV2Event(createV2EventState(), shutdown("evt_old_shutdown"))).toEqual([
      { type: "session.recovery.interrupted", properties: { sessionID: "ses_1", eventId: "evt_old_shutdown", reason: "shutdown" } },
    ]);
  });

  it("ignores a replay older than the current delivery's durable sequence without a retained log", async () => {
    const old = await start();
    fake.messages.set("ses_1", history(old, "msg_old_done"));
    events = [delivered(old), succeeded("evt_old_done")];
    await emit(succeeded("evt_old_done"));
    const next = await startSuccessor();
    fake.messages.get("ses_1")!.push(...history(next));
    fake.client.sessionLog = undefined;
    const state = createV2EventState();
    expect(translateV2Event(state, { ...delivered(next), id: "evt_delivery", durable: { aggregateID: "ses_1", seq: 10, version: 1 } })).toEqual([]);
    const mapped = translateV2Event(state, { ...shutdown("evt_old_shutdown"), durable: { aggregateID: "ses_1", seq: 5, version: 1 } });
    expect(mapped).toEqual([{ type: "session.recovery.interrupted", properties: {
      sessionID: "ses_1", eventId: "evt_old_shutdown", reason: "shutdown", staleBeforeInputId: next,
    } }]);
    for (const event of mapped) await ingestOpenCodeEvent(event);
    expect(boundaries()).toHaveLength(1);
    fake.messages.get("ses_1")!.push({ info: { id: "msg_new_done", role: "idle", outcome: "succeeded" }, parts: [] });
    await emit(succeeded("evt_new_done"));
    expect(boundaries()).toHaveLength(2);
    expect(boundaries().at(-1)).toMatchObject({ status: "completed", providerCheckpointId: next });
  });

  it.each(["wrong aggregate", "wrong version", "fractional sequence", "negative sequence", "wrong session", "empty input ID", "duplicate sequence"])(
    "does not infer stale ownership from %s", condition => {
      const state = createV2EventState();
      const delivery = { ...delivered("msg_new"), id: "evt_delivery", durable: { aggregateID: "ses_1", seq: 10, version: 1 } };
      if (condition === "wrong aggregate") delivery.durable.aggregateID = "ses_other";
      if (condition === "wrong version") delivery.durable.version = 2;
      if (condition === "fractional sequence") delivery.durable.seq = 1.5;
      if (condition === "negative sequence") delivery.durable.seq = -1;
      if (condition === "wrong session") delivery.data = { sessionID: "ses_other", inboxID: "msg_new" };
      if (condition === "empty input ID") delivery.data = { sessionID: "ses_1", inboxID: "msg_" };
      translateV2Event(state, delivery);
      if (condition === "duplicate sequence") {
        translateV2Event(state, { ...delivered("msg_other"), id: "evt_other", durable: { aggregateID: "ses_1", seq: 10, version: 1 } });
      }
      expect(translateV2Event(state, { ...shutdown("evt_old"), durable: { aggregateID: "ses_1", seq: 5, version: 1 } })).toEqual([
        { type: "session.recovery.interrupted", properties: { sessionID: "ses_1", eventId: "evt_old", reason: "shutdown" } },
      ]);
    },
  );

  it("does not assign a queued input's earlier shutdown to the owning turn", async () => {
    const input = await start();
    const state = createV2EventState();
    translateV2Event(state, { ...delivered("msg_queued"), id: "evt_delivery", durable: { aggregateID: "ses_1", seq: 10, version: 1 } });
    const mapped = translateV2Event(state, { ...shutdown("evt_owned"), durable: { aggregateID: "ses_1", seq: 5, version: 1 } });
    for (const event of mapped) await ingestOpenCodeEvent(event);
    expect(boundaries()).toEqual([expect.objectContaining({ status: "interrupted", providerCheckpointId: input })]);
    expect(deltas()).toContainEqual(expect.objectContaining({ summary: "OpenCode recovery timed out" }));
  });

  it("does not treat a shutdown after an admitted steer as older than its turn", async () => {
    timeout = null;
    const input = await start();
    fake.messages.set("ses_1", history(input));
    let steerId = "";
    fake.promptImpl = async (_id, body) => { if (body.delivery === "steer") steerId = String(body.messageID); };
    send({ id: "steer", method: "turn/steer", params: { ...turn("steer"), expectedTurnId: "turn_1" } });
    await vi.waitFor(() => expect(steerId).toMatch(/^msg_/), { interval: 5 });
    await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "steer", result: {} })), { interval: 5 });
    const state = createV2EventState();
    translateV2Event(state, { ...delivered(steerId), id: "evt_steer", durable: { aggregateID: "ses_1", seq: 10, version: 1 } });
    const mapped = translateV2Event(state, { ...shutdown("evt_owned"), durable: { aggregateID: "ses_1", seq: 5, version: 1 } });
    timeout = 0;
    events = [delivered(input), shutdown("evt_owned"), delivered(steerId)];
    for (const event of mapped) await ingestOpenCodeEvent(event);
    expect(boundaries()).toEqual([expect.objectContaining({ status: "interrupted", providerCheckpointId: input })]);
  });

  it("ignores a delivery replay at an older sequence and retains the current owner's boundary", () => {
    const state = createV2EventState();
    translateV2Event(state, { ...delivered("msg_new"), id: "evt_new_input", durable: { aggregateID: "ses_1", seq: 10, version: 1 } });
    translateV2Event(state, { ...delivered("msg_old"), id: "evt_old_input", durable: { aggregateID: "ses_1", seq: 1, version: 1 } });
    expect(translateV2Event(state, { ...shutdown("evt_old"), durable: { aggregateID: "ses_1", seq: 5, version: 1 } })).toEqual([
      { type: "session.recovery.interrupted", properties: { sessionID: "ses_1", eventId: "evt_old", reason: "shutdown", staleBeforeInputId: "msg_new" } },
    ]);
  });

  it("does not use a durable sequence to discard a current shutdown", async () => {
    const input = await start();
    const state = createV2EventState();
    translateV2Event(state, { ...delivered(input), id: "evt_delivery", durable: { aggregateID: "ses_1", seq: 10, version: 1 } });
    const mapped = translateV2Event(state, { ...shutdown("evt_owned"), durable: { aggregateID: "ses_1", seq: 11, version: 1 } });
    expect(mapped[0]?.properties).not.toHaveProperty("staleBeforeInputId");
    for (const event of mapped) await ingestOpenCodeEvent(event);
    expect(boundaries()).toEqual([expect.objectContaining({ status: "interrupted", providerCheckpointId: input })]);
  });

  it.each(["retained log", "history only"])("ignores a retired shutdown replay after expiry using %s", async source => {
    const old = await start();
    await emit(shutdown("evt_first_loss"));
    expect(boundaries()).toHaveLength(1);
    fake.messages.set("ses_1", [
      ...history(old),
      { info: { id: "msg_old_shutdown", role: "idle", outcome: "interrupted" }, parts: [] },
      { info: { id: "msg_old_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    events = [delivered(old), shutdown("evt_old_shutdown"), succeeded("evt_old_done")];
    if (source === "history only") fake.client.sessionLog = undefined;
    const next = await startSuccessor();
    fake.messages.get("ses_1")!.push(...history(next));
    events.push(delivered(next));

    await emit(shutdown("evt_old_shutdown"));
    expect(boundaries()).toHaveLength(1);
    expect(deltas().filter(delta => delta.summary === "OpenCode recovery timed out")).toHaveLength(1);
    fake.messages.get("ses_1")!.push({ info: { id: "msg_new_done", role: "idle", outcome: "succeeded" }, parts: [] });
    events.push(succeeded("evt_new_done"));
    await emit(succeeded("evt_new_done"));
    expect(boundaries()).toHaveLength(2);
    expect(boundaries()[1]).toMatchObject({ status: "completed", providerCheckpointId: next });
    expect(fake.calls.promptAsync).toBe(2);
    expect(fake.calls.abort).toBe(0);
  });

  it("ignores a shutdown proven to precede a successor by the retained session log", async () => {
    const old = await start();
    fake.messages.set("ses_1", history(old, "msg_old_done"));
    events = [delivered(old), shutdown("evt_old_shutdown"), succeeded("evt_old_done")];
    await emit(succeeded("evt_old_done"));
    expect(boundaries()).toHaveLength(1);
    const next = await startSuccessor();
    fake.messages.get("ses_1")!.push(...history(next));
    events.push(delivered(next));
    await emit(shutdown("evt_old_shutdown"));
    expect(boundaries()).toHaveLength(1);
    fake.messages.get("ses_1")!.push({ info: { id: "msg_new_done", role: "idle", outcome: "succeeded" }, parts: [] });
    events.push(succeeded("evt_new_done"));
    await emit(succeeded("evt_new_done"));
    expect(boundaries()).toHaveLength(2);
    expect(boundaries()[1]).toMatchObject({ status: "completed", providerCheckpointId: next });
  });

  it("keeps retired shutdown IDs across a bridge restart during the successor", async () => {
    const old = await start();
    await emit(shutdown("evt_first_loss"));
    fake.messages.set("ses_1", [
      ...history(old),
      { info: { id: "msg_old_shutdown", role: "idle", outcome: "interrupted" }, parts: [] },
      { info: { id: "msg_old_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    events = [delivered(old), shutdown("evt_old_shutdown"), succeeded("evt_old_done")];
    const next = await startSuccessor();
    fake.messages.get("ses_1")!.push(...history(next));
    events.push(delivered(next));
    fake.runningIds.add("ses_1");
    timeout = null;
    boot();
    send({ id: "resume", method: "thread/resume", params: session() });
    await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "resume", result: expect.anything() })), { interval: 5 });
    const previous = boundaries().length;
    await emit(shutdown("evt_old_shutdown"));
    expect(boundaries()).toHaveLength(previous);
    fake.runningIds.delete("ses_1");
    fake.messages.get("ses_1")!.push({ info: { id: "msg_new_done", role: "idle", outcome: "succeeded" }, parts: [] });
    events.push(succeeded("evt_new_done"));
    await emit(succeeded("evt_new_done"));
    expect(boundaries()).toHaveLength(previous + 1);
    expect(boundaries().at(-1)).toMatchObject({ status: "completed", providerCheckpointId: next });
    expect(fake.calls.promptAsync).toBe(2);
  });

  it("never applies a delayed log lookup to a successor turn", async () => {
    const old = await start();
    fake.messages.set("ses_1", history(old, "msg_old_done"));
    events = [delivered(old), shutdown("evt_old_shutdown"), succeeded("evt_old_done")];
    let release!: () => void;
    const log: NonNullable<typeof fake.client.sessionLog> = async () => ({ retained: true, events });
    fake.client.sessionLog = () => new Promise(resolve => {
      release = () => resolve({ retained: true, events: [delivered(old), shutdown("evt_old_shutdown")] });
    });
    const delayed = emit(shutdown("evt_old_shutdown"));
    await vi.waitFor(() => expect(release).toBeDefined(), { interval: 5 });
    fake.client.sessionLog = log;
    await emit(succeeded("evt_old_done"));
    const next = await startSuccessor();
    fake.messages.get("ses_1")!.push(...history(next));
    events.push(delivered(next));
    release();
    await delayed;
    expect(boundaries()).toHaveLength(1);
    fake.messages.get("ses_1")!.push({ info: { id: "msg_new_done", role: "idle", outcome: "succeeded" }, parts: [] });
    events.push(succeeded("evt_new_done"));
    await emit(succeeded("evt_new_done"));
    expect(boundaries()).toHaveLength(2);
    expect(boundaries().at(-1)).toMatchObject({ status: "completed", providerCheckpointId: next });
  });

  it("preserves recovered ownership after proving a shutdown belongs to the previous input", async () => {
    timeout = null;
    const old = await start();
    fake.messages.set("ses_1", history(old, "msg_old_done"));
    events = [delivered(old), shutdown("evt_old_shutdown"), succeeded("evt_old_done")];
    await emit(succeeded("evt_old_done"));
    const next = await startSuccessor();
    fake.messages.get("ses_1")!.push(...history(next));
    events.push(delivered(next));
    fake.runningIds.add("ses_1");
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.waitFor(() => expect(fake.calls.subscribe).toBeGreaterThan(1), { interval: 20 });
    await vi.waitFor(() => expect(fake.calls.messageReads.length).toBeGreaterThan(0), { interval: 5 });
    await emit(shutdown("evt_old_shutdown"));
    send({ id: "stop", method: "thread/stop", params: { ...session(), intent: "interrupt" } });
    await vi.waitFor(() => expect(fake.calls.abort).toBe(1), { interval: 5 });
    expect(fake.lastAbort?.id).toBe("ses_1");
  });

  it("charges a true shutdown deadline from observation, not after the log lookup", async () => {
    timeout = 1;
    const input = await start();
    fake.messages.set("ses_1", history(input));
    let release!: () => void;
    fake.client.sessionLog = () => new Promise(resolve => { release = () => resolve({ retained: false, events: [] }); });
    const handling = emit(shutdown("evt_current"));
    await vi.waitFor(() => expect(release).toBeDefined(), { interval: 5 });
    now += 1_100;
    release();
    await handling;
    expect(boundaries().at(-1)).toMatchObject({ status: "interrupted", providerCheckpointId: input });
    expect(deltas()).toContainEqual(expect.objectContaining({ summary: "OpenCode recovery timed out" }));
  });

  it("does not wait for a hung log beyond the zero-second shutdown deadline", async () => {
    const input = await start();
    fake.client.sessionLog = () => new Promise(() => {});
    await emit(shutdown("evt_current"));
    expect(boundaries()).toEqual([expect.objectContaining({ status: "interrupted", providerCheckpointId: input })]);
    expect(deltas()).toContainEqual(expect.objectContaining({ summary: "OpenCode recovery timed out" }));
    expect(fake.calls.abort).toBe(0);
  });

  it("honors a recovery-timeout change while shutdown ownership is being checked", async () => {
    timeout = null;
    const input = await start();
    let requested = false;
    fake.client.sessionLog = () => { requested = true; return new Promise(() => {}); };
    const handling = emit(shutdown("evt_current"));
    await vi.waitFor(() => expect(requested).toBe(true), { interval: 5 });
    timeout = 0;
    await handling;
    expect(boundaries()).toEqual([expect.objectContaining({ status: "interrupted", providerCheckpointId: input })]);
    expect(deltas()).toContainEqual(expect.objectContaining({ summary: "OpenCode recovery timed out" }));
  });

  it.each(["matching log", "missing ID", "empty ID", "unavailable log", "throwing log", "unretained log", "mismatched log event", "wrong session", "duplicate event ID", "duplicate input"])(
    "still expires a genuine or unproven shutdown at zero timeout: %s", async source => {
      const input = await start();
      fake.messages.set("ses_1", history(input));
      events = [delivered(input), shutdown("evt_current")];
      if (source === "unavailable log") fake.client.sessionLog = undefined;
      if (source === "throwing log") fake.client.sessionLog = async () => { throw new Error("offline"); };
      if (source === "unretained log") fake.client.sessionLog = async () => ({ retained: false, events });
      if (source === "mismatched log event") events = [succeeded("evt_current"), delivered(input)];
      if (source === "wrong session") events = [{ ...shutdown("evt_current"), data: { sessionID: "ses_other", reason: "shutdown" } }, delivered(input)];
      if (source === "duplicate event ID") events = [shutdown("evt_current"), delivered(input), shutdown("evt_current")];
      if (source === "duplicate input") events = [shutdown("evt_current"), delivered(input), delivered(input)];
      const event = shutdown("evt_current");
      if (source === "missing ID") delete event.id;
      if (source === "empty ID") event.id = "evt_";
      await emit(event);
      expect(boundaries()).toEqual([expect.objectContaining({ status: "interrupted", providerCheckpointId: input })]);
      expect(deltas()).toContainEqual(expect.objectContaining({ summary: "OpenCode recovery timed out" }));
      expect(fake.calls.promptAsync).toBe(1);
      expect(fake.calls.abort).toBe(0);
    },
  );
});
