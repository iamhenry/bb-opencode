import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingestOpenCodeEvent, resetBridgeForTests } from "../src/bridge.js";
import { flush, options, send } from "./recovery-fixture.js";
import { createFakeOpenCode } from "./fake-opencode.js";

const session = { threadId: "thr_1", providerThreadId: "ses_1", cwd: "/tmp/a", instructionMode: "append", options };
const turn = { ...session, clientRequestId: "req_1", input: [{ type: "text", text: "private request", mentions: [] }] };

describe("provider bridge plugin restart", () => {
  let dir: string;
  const writes: Array<Record<string, unknown>> = [];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bb-plugin-restart-"));
    vi.stubEnv("HOME", dir);
  });
  afterEach(() => {
    resetBridgeForTests();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
    writes.length = 0;
  });

  it("reconciles the original turn after a bridge restart without sending another prompt", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "answer", role: "assistant" }, parts: [{ type: "text", id: "answer:t0", text: "recovered answer" }] },
      { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.succeeded", id: "evt_done" },
    ] });
    writes.length = 0;
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    const deltas = writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
    expect(deltas).toContainEqual(expect.objectContaining({ kind: "turn.boundary", status: "completed", providerCheckpointId: inputId }));
    expect(deltas.filter(delta => delta.kind === "item.textDelta").map(delta => delta.text)).toContain("recovered answer");
    expect(fake.calls.promptAsync).toBe(1);
    expect(fake.calls.create).toBe(1);
  });

  it.each(["running", "pending inbox", "unknown inbox"])(
    "rejects a steer with %s on a reattached session that has no live turn", async condition => {
      const fake = createFakeOpenCode();
      fake.emitIdleAfterPrompt = false;
      const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
      boot();
      send({ id: "start", method: "thread/start", params: session });
      await flush();
      boot();
      send({ id: "resume", method: "thread/resume", params: session });
      await flush();
      if (condition === "running") fake.runningIds.add("ses_1");
      if (condition === "pending inbox") fake.client.sessionInbox = async () => [{ id: "other" }];
      if (condition === "unknown inbox") fake.client.sessionInbox = async () => { throw new Error("offline"); };
      send({ id: "reattached-steer", method: "turn/steer", params: { ...turn, clientRequestId: "steer", expectedTurnId: "bb-turn" } });
      await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "reattached-steer", error: expect.anything() })));
      expect(fake.calls.promptAsync).toBe(0);
      const deltas = writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
      expect(deltas).not.toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "steer" }));
    },
  );

  it("rejects a steer while a reattached start is verifying and lets the start finish", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    let release!: (items: unknown[]) => void;
    fake.client.sessionInbox = () => new Promise(resolve => { release = resolve; });
    send({ id: "verifying-start", method: "turn/start", params: turn });
    await vi.waitFor(() => expect(release).toBeDefined());
    send({ id: "concurrent-steer", method: "turn/steer", params: { ...turn, clientRequestId: "steer", expectedTurnId: "bb-turn" } });
    await flush();
    expect(writes).toContainEqual(expect.objectContaining({ id: "concurrent-steer", error: expect.anything() }));
    expect(fake.calls.promptAsync).toBe(0);
    release([]);
    await vi.waitFor(() => expect(fake.calls.promptAsync).toBe(1));
    expect(writes).toContainEqual(expect.objectContaining({ id: "verifying-start", result: {} }));
  });

  it("allows a steer to open a quiescent reattached session", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    send({ id: "safe-steer", method: "turn/steer", params: { ...turn, clientRequestId: "steer", expectedTurnId: "bb-turn" } });
    await vi.waitFor(() => expect(fake.calls.promptAsync).toBe(1));
    expect(writes).toContainEqual(expect.objectContaining({ id: "safe-steer", result: {} }));
  });

  it("keeps Stop authoritative while a fresh steer is verifying reattachment", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    let release!: (items: unknown[]) => void;
    fake.client.sessionInbox = () => new Promise(resolve => { release = resolve; });
    send({ id: "verifying-steer", method: "turn/steer", params: { ...turn, clientRequestId: "steer", expectedTurnId: "bb-turn" } });
    await vi.waitFor(() => expect(release).toBeDefined());
    send({ id: "stop-during-steer-verification", method: "thread/stop", params: { ...session, intent: "interrupt" } });
    release([]);
    await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "verifying-steer", error: expect.anything() })));
    expect(fake.calls.promptAsync).toBe(0);
    expect(fake.calls.abort).toBe(0);
  });

  it("serializes a fresh steer verification against another steer and a turn start", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    let release!: (items: unknown[]) => void;
    fake.client.sessionInbox = () => new Promise(resolve => { release = resolve; });
    send({ id: "first-steer", method: "turn/steer", params: { ...turn, clientRequestId: "first", expectedTurnId: "bb-turn" } });
    await vi.waitFor(() => expect(release).toBeDefined());
    send({ id: "second-steer", method: "turn/steer", params: { ...turn, clientRequestId: "second", expectedTurnId: "bb-turn" } });
    send({ id: "competing-start", method: "turn/start", params: { ...turn, clientRequestId: "competing" } });
    await flush();
    expect(writes).toContainEqual(expect.objectContaining({ id: "second-steer", error: expect.anything() }));
    expect(writes).toContainEqual(expect.objectContaining({ id: "competing-start", error: expect.anything() }));
    expect(fake.calls.promptAsync).toBe(0);
    release([]);
    await vi.waitFor(() => expect(fake.calls.promptAsync).toBe(1));
    expect(writes).toContainEqual(expect.objectContaining({ id: "first-steer", result: {} }));
  });

  it("keeps independent resumed threads owned across a bridge restart", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    const second = { ...session, threadId: "thr_2", providerThreadId: "ses_2" };
    const deltas = (threadId: string) => writes.flatMap(message => {
      const params = message.params as { threadId?: string; deltas?: Array<Record<string, unknown>> } | undefined;
      return params?.threadId === threadId ? params.deltas ?? [] : [];
    });
    boot();
    send({ id: "start-1", method: "thread/start", params: session });
    await flush();
    send({ id: "start-2", method: "thread/start", params: second });
    await flush();
    send({ id: "turn-1", method: "turn/start", params: turn });
    await flush();
    const firstInput = fake.lastPrompt!.body.messageID as string;
    send({ id: "turn-2", method: "turn/start", params: { ...turn, ...second, clientRequestId: "req_2" } });
    await flush();
    const secondInput = fake.lastPrompt!.body.messageID as string;
    expect(firstInput).not.toBe(secondInput);
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "ses_1", reason: "shutdown" } });
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "ses_2", reason: "shutdown" } });
    fake.messages.set("ses_1", [
      { info: { id: firstInput, role: "user" }, parts: [] },
      { info: { id: "answer", role: "assistant" }, parts: [{ type: "text", id: "answer:t0", text: "recovered first" }] },
      { info: { id: "msg_first_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    fake.messages.set("ses_2", [{ info: { id: secondInput, role: "user" }, parts: [] }]);
    fake.runningIds.add("ses_2");
    fake.client.sessionLog = async id => ({ retained: true, events: id === "ses_1" ? [
      { type: "session.inbox.delivered", data: { inboxID: firstInput } },
      { type: "session.execution.succeeded", id: "evt_first_done" },
    ] : [{ type: "session.inbox.delivered", data: { inboxID: secondInput } }] });
    writes.length = 0;
    boot();
    send({ id: "resume-1", method: "thread/resume", params: session });
    send({ id: "resume-2", method: "thread/resume", params: second });
    await flush();
    expect(deltas("thr_1").filter(delta => delta.kind === "turn.boundary")).toEqual([
      expect.objectContaining({ status: "completed", providerCheckpointId: firstInput }),
    ]);
    expect(deltas("thr_1").filter(delta => delta.kind === "item.textDelta").map(delta => delta.text)).toContain("recovered first");
    expect(deltas("thr_2").filter(delta => delta.kind === "turn.boundary")).toEqual([]);
    send({ id: "retry-2", method: "turn/start", params: { ...turn, ...second, clientRequestId: "retry_2" } });
    await flush();
    expect(writes).toContainEqual(expect.objectContaining({ id: "retry-2", error: expect.objectContaining({ message: expect.stringMatching(/active|queued/i) }) }));
    expect(fake.calls.create).toBe(2);
    expect(fake.calls.promptAsync).toBe(2);
  });

  it("replays only the unseen suffix of streamed output after restart", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "session.next.text.delta", properties: { sessionID: "ses_1", textID: "answer:t0", delta: "already " } });
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "answer", role: "assistant" }, parts: [{ type: "text", id: "answer:t0", text: "already recovered" }] },
      { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.succeeded", id: "evt_done" },
    ] });
    const record = readdirSync(join(dir, "turn-recovery"))[0];
    expect(readFileSync(join(dir, "turn-recovery", record), "utf8")).not.toContain("already");
    writes.length = 0;
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    const deltas = writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
    expect(deltas.filter(delta => delta.kind === "item.textDelta").map(delta => delta.text)).toEqual(["recovered"]);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("keeps Stop unconfirmed and never aborts a newer execution after restart", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    send({ id: "stop", method: "thread/stop", params: { ...session, intent: "interrupt", activeTurnId: null } });
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "newer", role: "user" }, parts: [] },
    ]);
    fake.runningIds.add("ses_1");
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.inbox.delivered", data: { inboxID: "newer" } },
    ] });
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    send({ id: "retry", method: "turn/start", params: { ...turn, clientRequestId: "retry" } });
    await flush();
    expect(writes).toContainEqual(expect.objectContaining({ id: "retry", error: expect.objectContaining({ message: expect.stringMatching(/stop.*unconfirmed/i) }) }));
    expect(fake.calls.abort).toBe(0);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("counts process downtime against recovery expiry and rejects a late retry", async () => {
    let now = 100_000;
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client, now: () => now,
      getRecoveryTimeoutSeconds: () => 10,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    now += 11_000;
    writes.length = 0;
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    send({ id: "retry", method: "turn/start", params: { ...turn, clientRequestId: "retry" } });
    await flush();
    const deltas = writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
    expect(deltas.filter(delta => delta.kind === "turn.boundary")).toEqual([expect.objectContaining({ status: "interrupted" })]);
    expect(writes).toContainEqual(expect.objectContaining({ id: "retry", error: expect.objectContaining({ message: expect.stringMatching(/timed out/i) }) }));
    expect(fake.calls.promptAsync).toBe(1);
    expect(fake.calls.abort).toBe(0);
  });

  it.each(["retained", "not retained", "unavailable"])("accepts a verified manual next turn after expiry with logs %s", async logs => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      getRecoveryTimeoutSeconds: () => 0,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await flush();
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    send({ id: "unverified", method: "turn/start", params: { ...turn, clientRequestId: "unverified" } });
    await flush();
    expect(writes).toContainEqual(expect.objectContaining({ id: "unverified", error: expect.anything() }));
    expect(fake.calls.promptAsync).toBe(1);

    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    const originalLog = [{ type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.succeeded", id: "evt_done" }];
    fake.client.sessionLog = logs === "unavailable" ? undefined : async () => ({ retained: logs === "retained", events: originalLog });
    send({ id: "automatic-retry", method: "turn/start", params: { ...turn, clientRequestId: "automatic-retry",
      input: [{ type: "text", text: "Please continue.", mentions: [], visibility: "agent-only" }] } });
    await flush();
    expect(writes).toContainEqual(expect.objectContaining({ id: "automatic-retry", error: expect.anything() }));
    expect(fake.calls.promptAsync).toBe(1);
    fake.runningIds.add("ses_1");
    send({ id: "still-running", method: "turn/start", params: { ...turn, clientRequestId: "still-running" } });
    await flush();
    expect(writes).toContainEqual(expect.objectContaining({ id: "still-running", error: expect.anything() }));
    fake.runningIds.delete("ses_1");
    send({ id: "manual-next", method: "turn/start", params: { ...turn, clientRequestId: "manual-next", input: [{ type: "text", text: "new work", mentions: [] }] } });
    await flush();
    expect(writes).toContainEqual(expect.objectContaining({ id: "manual-next", result: {} }));
    expect(fake.calls.promptAsync).toBe(2);
    const newInput = fake.lastPrompt!.body.messageID as string;
    expect(newInput).not.toBe(inputId);
    fake.messages.get("ses_1")!.push({ info: { id: newInput, role: "user" }, parts: [] });
    const countBoundaries = () => writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? [])
      .filter(delta => delta.kind === "turn.boundary").length;
    const beforeLate = countBoundaries();
    await ingestOpenCodeEvent({ type: "session.recovery.terminal", properties: { sessionID: "ses_1", eventId: "evt_done", outcome: "succeeded" } });
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(countBoundaries()).toBe(beforeLate);
    fake.messages.get("ses_1")!.push({ info: { id: "msg_new_done", role: "idle", outcome: "succeeded" }, parts: [] });
    if (logs === "retained") fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.succeeded", id: "evt_done" },
      { type: "session.inbox.delivered", data: { inboxID: newInput } },
      { type: "session.execution.succeeded", id: "evt_new_done" },
    ] });
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(countBoundaries()).toBe(beforeLate + 1);
  });

  it("fails closed on a cross-session interaction snapshot when verifying expiry", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      getRecoveryTimeoutSeconds: () => 0,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await flush();
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    fake.pendingPermissions.push({ id: "other-permission", sessionID: "ses_2" });
    fake.client.listPendingQuestions = async () => [{ id: "other-question", sessionID: "ses_2" }];
    send({ id: "manual-next", method: "turn/start", params: { ...turn, clientRequestId: "manual-next" } });
    await flush();
    expect(fake.calls.promptAsync).toBe(1);
    expect(writes).toContainEqual(expect.objectContaining({ id: "manual-next", error: expect.anything() }));
  });

  it.each(["missing input", "idle only", "unknown interruption", "newer input", "pending inbox", "permission", "question", "running child", "history unavailable"])(
    "keeps expiry guarded when public evidence has %s", async condition => {
      const fake = createFakeOpenCode();
      fake.emitIdleAfterPrompt = false;
      const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
        getRecoveryTimeoutSeconds: () => 0,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
      boot();
      send({ id: "start", method: "thread/start", params: session });
      await flush();
      send({ id: "turn", method: "turn/start", params: turn });
      await flush();
      const inputId = fake.lastPrompt!.body.messageID as string;
      await ingestOpenCodeEvent({ type: "server.disconnected" });
      await flush();
      boot();
      send({ id: "resume", method: "thread/resume", params: session });
      await flush();
      fake.messages.set("ses_1", [
        { info: { id: inputId, role: "user" }, parts: [] },
        { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
      ]);
      if (condition === "missing input") fake.messages.set("ses_1", [{ info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] }]);
      if (condition === "idle only") fake.messages.get("ses_1")![1]!.info.outcome = undefined;
      if (condition === "unknown interruption") fake.messages.get("ses_1")![1]!.info.outcome = "interrupted";
      if (condition === "newer input") fake.messages.get("ses_1")!.push({ info: { id: "msg_newer", role: "user" }, parts: [] });
      if (condition === "pending inbox") fake.client.sessionInbox = async () => [{ id: "queued" }];
      if (condition === "permission") fake.pendingPermissions.push({ id: "permission", sessionID: "ses_1" });
      if (condition === "question") fake.client.listPendingQuestions = async () => [{ id: "question", sessionID: "ses_1" }];
      if (condition === "running child") {
        fake.sessions.set("child", { id: "child", parentID: "ses_1", directory: "/tmp/a" });
        fake.runningIds.add("child");
      }
      if (condition === "history unavailable") fake.client.sessionMessages = async () => { throw new Error("offline"); };
      send({ id: "manual", method: "turn/start", params: { ...turn, clientRequestId: "manual" } });
      await flush();
      expect(writes).toContainEqual(expect.objectContaining({ id: "manual", error: expect.anything() }));
      expect(fake.calls.promptAsync).toBe(1);
      expect(fake.calls.abort).toBe(0);
    },
  );

  it("rejects newer history arriving during expiry verification", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      getRecoveryTimeoutSeconds: () => 0,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await flush();
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    const readMessages = fake.client.sessionMessages;
    let reads = 0;
    fake.client.sessionMessages = async (...args) => {
      reads++;
      if (reads === 2) fake.messages.get("ses_1")!.push({ info: { id: "msg_newer", role: "user" }, parts: [] });
      return readMessages(...args);
    };
    send({ id: "manual", method: "turn/start", params: { ...turn, clientRequestId: "manual" } });
    await flush();
    expect(writes).toContainEqual(expect.objectContaining({ id: "manual", error: expect.anything() }));
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("honors Stop while expiry verification is pending", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      getRecoveryTimeoutSeconds: () => 0,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await flush();
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    let release!: (items: unknown[]) => void;
    fake.client.sessionInbox = () => new Promise(resolve => { release = resolve; });
    send({ id: "manual", method: "turn/start", params: { ...turn, clientRequestId: "manual" } });
    await vi.waitFor(() => expect(release).toBeDefined());
    send({ id: "stop-during-verification", method: "thread/stop", params: { ...session, intent: "interrupt" } });
    release([]);
    await flush();
    expect(writes).toContainEqual(expect.objectContaining({ id: "manual", error: expect.anything() }));
    expect(fake.calls.promptAsync).toBe(1);
    expect(fake.calls.abort).toBe(0);
  });

  it("retains public-history terminal quarantine when the bridge restarts during the next turn", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    let timeout: number | null = 0;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      getRecoveryTimeoutSeconds: () => timeout,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await flush();
    boot();
    send({ id: "resume-expired", method: "thread/resume", params: session });
    await flush();
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    send({ id: "manual-next", method: "turn/start", params: { ...turn, clientRequestId: "manual-next" } });
    await vi.waitFor(() => expect(fake.calls.promptAsync).toBe(2));
    const nextId = fake.lastPrompt!.body.messageID as string;
    fake.messages.get("ses_1")!.push({ info: { id: nextId, role: "user" }, parts: [] });
    fake.runningIds.add("ses_1");
    timeout = null;
    boot();
    send({ id: "resume-next", method: "thread/resume", params: session });
    await flush();
    const boundaries = () => writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? [])
      .filter(delta => delta.kind === "turn.boundary");
    const beforeLate = boundaries().length;
    await ingestOpenCodeEvent({ type: "session.recovery.terminal", properties: { sessionID: "ses_1", eventId: "evt_done", outcome: "succeeded" } });
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(boundaries()).toHaveLength(beforeLate);
    fake.messages.get("ses_1")!.push({ info: { id: "msg_next_done", role: "idle", outcome: "succeeded" }, parts: [] });
    fake.runningIds.delete("ses_1");
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(boundaries().at(-1)).toMatchObject({ status: "completed", providerCheckpointId: nextId });
    expect(boundaries()).toHaveLength(beforeLate + 1);
    expect(fake.calls.promptAsync).toBe(2);
  });

  it("keeps ambiguous pre-acceptance delivery owned instead of repeating it", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    fake.promptImpl = () => new Promise(() => {});
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [{ info: { id: inputId, role: "user" }, parts: [] }]);
    fake.runningIds.add("ses_1");
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    send({ id: "restart-retry", method: "turn/start", params: { ...turn, clientRequestId: "retry" } });
    await flush();
    expect(writes).toContainEqual(expect.objectContaining({ id: "restart-retry", error: expect.objectContaining({ message: expect.stringMatching(/active|queued/i) }) }));
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("fails closed if the bridge restarts before the first OpenCode write", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    fake.client.health = () => new Promise(() => {});
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    expect(fake.calls.promptAsync).toBe(0);
    boot();
    fake.client.health = async () => ({ healthy: true, version: "2.0.18" });
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    send({ id: "retry", method: "turn/start", params: { ...turn, clientRequestId: "retry" } });
    await flush();
    expect(writes).toContainEqual(expect.objectContaining({ id: "retry", error: expect.objectContaining({ message: expect.stringMatching(/active|queued/i) }) }));
    expect(fake.calls.promptAsync).toBe(0);
  });

  it.each(["retry-like", "queued"])("blocks %s competing dispatch during native resume", async kind => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "ses_1", reason: "shutdown" } });
    fake.messages.set("ses_1", [{ info: { id: inputId, role: "user" }, parts: [] }]);
    fake.runningIds.add("ses_1");
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    send({ id: "competing", method: "turn/start", params: { ...turn, clientRequestId: kind } });
    await flush();
    expect(writes).toContainEqual(expect.objectContaining({ id: "competing", error: expect.objectContaining({ message: expect.stringMatching(/active|queued/i) }) }));
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("reconciles an admitted correction ID after restart without confusing it with queued input", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    send({ id: "steer", method: "turn/steer", params: { ...turn, clientRequestId: "steer", expectedTurnId: "bb-turn" } });
    await flush();
    const steerId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: steerId, role: "user" }, parts: [] },
      { info: { id: "answer", role: "assistant" }, parts: [{ type: "text", id: "answer:t0", text: "corrected" }] },
      { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
      { info: { id: "later", role: "user" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.inbox.delivered", data: { inboxID: steerId } },
      { type: "session.execution.succeeded", id: "evt_done" },
      { type: "session.inbox.delivered", data: { inboxID: "later" } },
    ] });
    writes.length = 0;
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    const deltas = writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
    expect(deltas.filter(delta => delta.kind === "turn.boundary")).toEqual([expect.objectContaining({ status: "completed", providerCheckpointId: inputId })]);
    expect(fake.calls.promptAsync).toBe(2);
  });

  it("keeps recovery records limited to correlation and retires a completed turn", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    const file = join(dir, "turn-recovery", readdirSync(join(dir, "turn-recovery"))[0]);
    const serialized = readFileSync(file, "utf8");
    expect(serialized).not.toContain("private request");
    expect(JSON.parse(serialized)).toEqual(expect.objectContaining({ version: 1, threadId: "thr_1", sessionId: "ses_1", inputId, clientRequestId: "req_1", state: "active" }));
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.succeeded", id: "evt_done" },
    ] });
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    expect(readdirSync(join(dir, "turn-recovery"))).toEqual([]);
  });

  it("restores an original pending question without answering it automatically", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [{ info: { id: inputId, role: "user" }, parts: [] }]);
    fake.runningIds.add("ses_1");
    fake.client.listPendingQuestions = async () => [{ id: "question", sessionID: "ses_1", questions: [{ question: "Proceed?", options: [{ label: "Yes" }] }] }];
    writes.length = 0;
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    expect(writes.filter(message => message.method === "interaction/request")).toHaveLength(1);
    expect(fake.calls.questionReply).toHaveLength(0);
    expect(fake.calls.questionReject).toHaveLength(0);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("does not claim a pending question belonging to a newer session request", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "newer", role: "user" }, parts: [] },
    ]);
    fake.runningIds.add("ses_1");
    fake.client.listPendingQuestions = async () => [{ id: "question", sessionID: "ses_1", questions: [{ question: "Proceed?", options: [{ label: "Yes" }] }] }];
    writes.length = 0;
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    expect(writes.some(message => message.method === "interaction/request")).toBe(false);
    expect(fake.calls.questionReply).toHaveLength(0);
    expect(fake.calls.questionReject).toHaveLength(0);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it.each(["stopped", "expired"])("keeps the %s record when a steer acknowledgement arrives late", async state => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      getRecoveryTimeoutSeconds: () => state === "expired" ? 0 : null,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    let acknowledge!: () => void;
    fake.promptImpl = () => new Promise<void>(resolve => { acknowledge = resolve; });
    send({ id: "steer", method: "turn/steer", params: { ...turn, clientRequestId: "steer", expectedTurnId: "bb-turn" } });
    await flush();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    if (state === "stopped") send({ id: "stop", method: "thread/stop", params: { ...session, intent: "interrupt", activeTurnId: null } });
    acknowledge();
    await flush();
    const file = join(dir, "turn-recovery", readdirSync(join(dir, "turn-recovery"))[0]);
    expect(JSON.parse(readFileSync(file, "utf8")).state).toBe(state);
  });

  it.each(["Stop", "expiry"])("keeps %s authoritative when its durable record cannot be updated", async kind => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    const file = join(dir, "turn-recovery", readdirSync(join(dir, "turn-recovery"))[0]);
    const { chmodSync } = await import("node:fs");
    chmodSync(join(dir, "turn-recovery"), 0o500);
    try {
      if (kind === "Stop") send({ id: "stop", method: "thread/stop", params: { ...session, intent: "interrupt", activeTurnId: null } });
      else {
        resetBridgeForTests({ dataDir: dir, acquire: () => fake.client, getRecoveryTimeoutSeconds: () => 0,
          attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
        send({ id: "expire", method: "thread/resume", params: session });
        await flush();
      }
    } finally { chmodSync(join(dir, "turn-recovery"), 0o700); }
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.succeeded", id: "evt_done" },
    ] });
    expect(readFileSync(file, "utf8")).toBe("");
    fake.runningIds.add("ses_1");
    writes.length = 0;
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    send({ id: "steer", method: "turn/steer", params: { ...turn, clientRequestId: "steer", expectedTurnId: "bb-turn" } });
    await flush();
    expect(writes).toContainEqual(expect.objectContaining({ id: "steer", error: expect.anything() }));
    expect(fake.calls.promptAsync).toBe(1);
    const deltas = writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
    expect(deltas.some(delta => delta.kind === "turn.open")).toBe(false);
    expect(deltas.some(delta => delta.kind === "turn.boundary" && delta.status === "completed")).toBe(false);
  });

  it("does not repeat an interaction response whose acknowledgement was lost across restart", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    fake.client.replyQuestion = async args => {
      fake.calls.questionReply.push({ requestID: args.requestID, answers: args.answers });
      return new Promise(() => {});
    };
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "question.v2.asked", properties: { id: "q1", sessionID: "ses_1",
      questions: [{ question: "Proceed?", options: [{ label: "Yes" }] }] } });
    send({ id: "oc-q-q1", result: { kind: "user_answer", answers: { "q1:q1": { selected: ["Yes"] } } } });
    expect(fake.calls.questionReply).toHaveLength(1);
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.succeeded", id: "evt_done" },
    ] });
    writes.length = 0;
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    const deltas = writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
    expect(deltas.some(delta => delta.kind === "turn.boundary")).toBe(false);
    expect(fake.calls.questionReply).toHaveLength(1);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("reconciles an uncertain steer by ID after restart without resending it", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.promptImpl = async () => { throw new Error("lost response"); };
    send({ id: "steer", method: "turn/steer", params: { ...turn, clientRequestId: "steer", expectedTurnId: "bb-turn" } });
    await flush();
    const steerId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: steerId, role: "user" }, parts: [] },
      { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.inbox.enqueued", data: { inboxID: steerId, item: { type: "user", delivery: "steer" } } },
      { type: "session.inbox.delivered", data: { inboxID: steerId } },
      { type: "session.execution.succeeded", id: "evt_done" },
    ] });
    writes.length = 0;
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    const deltas = writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
    expect(deltas.filter(delta => delta.kind === "input.accepted" && delta.clientRequestId === "steer")).toHaveLength(1);
    expect(deltas.filter(delta => delta.kind === "turn.boundary")).toEqual([expect.objectContaining({ status: "completed" })]);
    expect(fake.calls.promptAsync).toBe(2);
  });

  it("does not reissue an interaction already presented before the restart", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    const ask = { id: "q1", sessionID: "ses_1", questions: [{ question: "Proceed?", options: [{ label: "Yes" }] }] };
    await ingestOpenCodeEvent({ type: "question.v2.asked", properties: ask });
    expect(writes.filter(message => message.method === "interaction/request")).toHaveLength(1);
    fake.messages.set("ses_1", [{ info: { id: inputId, role: "user" }, parts: [] }]);
    fake.runningIds.add("ses_1");
    fake.client.listPendingQuestions = async () => [ask];
    writes.length = 0;
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    expect(writes.filter(message => message.method === "interaction/request")).toHaveLength(0);
    send({ id: "oc-q-q1", result: { kind: "user_answer", answers: { "q1:q1": { selected: ["Yes"] } } } });
    await flush();
    expect(fake.calls.questionReply).toHaveLength(1);
  });

  it("withholds live output from a later request after the restored turn finishes", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
      { info: { id: "newer", role: "user" }, parts: [] },
    ]);
    fake.runningIds.add("ses_1");
    writes.length = 0;
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    await ingestOpenCodeEvent({ type: "session.next.text.delta", properties: { sessionID: "ses_1", textID: "other:t0", delta: "other work" } });
    const deltas = writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
    expect(deltas.some(delta => delta.kind === "item.textDelta" && delta.text === "other work")).toBe(false);
    expect(deltas.some(delta => delta.kind === "turn.boundary")).toBe(false);
  });

  it("retains uncertainty when an aborted execution had an unknown reason before restart", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "session.recovery.interrupted", properties: { sessionID: "ses_1", reason: "unknown" } });
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_other", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    writes.length = 0;
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    const deltas = writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
    expect(deltas.some(delta => delta.kind === "turn.boundary")).toBe(false);
  });

  it("retains a matching unknown interruption over repeated disconnects and a bridge restart", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_unknown", role: "idle", outcome: "interrupted" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.interrupted", id: "evt_unknown", data: { reason: "other" } },
    ] });
    await ingestOpenCodeEvent({ type: "session.recovery.interrupted", properties: { sessionID: "ses_1", reason: "other", eventId: "evt_unknown" } });
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    writes.length = 0;
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await flush();
    const deltas = writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
    expect(deltas.filter(delta => delta.kind === "turn.boundary")).toEqual([]);
    expect(fake.calls.promptAsync).toBe(1);
  });
});
