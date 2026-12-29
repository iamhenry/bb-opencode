import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  experimental_providerBridge,
  getCreateCount,
  handleLine,
  hydrateBoundSession,
  ingestOpenCodeEvent,
  recentUnknownLogLines,
  resetBridgeForTests as resetBridge,
  syncLiveTurnParts,
  syncSessionRevert,
  syncSessionTitle,
} from "../src/bridge.js";
import { createFakeOpenCode, type FakeOpenCode } from "./fake-opencode.js";
import { isDefaultOpenCodeTitle } from "../src/session-title.js";
import { TASK_CHILD_BIND_TEXT } from "../src/task-thread.js";
import { writeLivePermissionMode } from "../src/permission-mode-live.js";
import { createV2EventState, translateV2Event } from "../src/v2-map.js";
import hostEntry from "../host.js";
import { tmpdir } from "node:os";
import { readRecoveryTimeout } from "../src/recovery-timeout.js";

const fullOptions = {
  permissionMode: "full",
  permissionScope: "full",
  approvalReviewer: null,
  permissionEscalation: null,
};

function sessionParams(extra: Record<string, unknown> = {}) {
  return {
    threadId: "thr_1",
    cwd: "/tmp/a",
    instructionMode: "append",
    options: fullOptions,
    ...extra,
  };
}

function turnParams(extra: Record<string, unknown> = {}) {
  return {
    threadId: "thr_1",
    providerThreadId: "ses_1",
    clientRequestId: "req_1",
    input: [{ type: "text", text: "ping", mentions: [] }],
    options: { ...fullOptions, providerOptions: { agent: "build" } },
    ...extra,
  };
}

function send(message: Record<string, unknown>): void {
  handleLine(JSON.stringify({ jsonrpc: "2.0", ...message }));
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 30));
}

describe("provider bridge", () => {
  const messages: Array<Record<string, unknown>> = [];
  let fixtureDir: string;
  function resetBridgeForTests(next?: Parameters<typeof resetBridge>[0]) {
    fixtureDir ||= mkdtempSync(join(tmpdir(), "bb-bridge-"));
    resetBridge(next, fixtureDir);
  }

  afterEach(() => {
    resetBridgeForTests();
    rmSync(fixtureDir, { recursive: true, force: true });
    fixtureDir = "";
    vi.useRealTimers();
    messages.length = 0;
  });

  function installFake() {
    const fake = createFakeOpenCode();
    resetBridgeForTests({
      acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }),
      write: (message) => {
        messages.push(message);
      },
    });
    return fake;
  }

  function threadDeltas(): Array<Record<string, unknown>> {
    return messages.flatMap(
      (message) =>
        ((message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []),
    );
  }

  function turnBoundaries(): Array<Record<string, unknown>> {
    return threadDeltas().filter((delta) => delta.kind === "turn.boundary");
  }

  async function startLiveTurn(fake: FakeOpenCode): Promise<void> {
    fake.emitIdleAfterPrompt = false;
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "turn", method: "turn/start", params: turnParams() });
    await flush();
  }

  it("steers a live turn natively without aborting or switching agent", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const before = fake.calls.promptAsync;
    send({
      id: "steer",
      method: "turn/steer",
      params: turnParams({
        expectedTurnId: "turn_1",
        input: [{ type: "text", text: "change course", mentions: [] }],
        options: { ...fullOptions, providerOptions: { steerDelivery: "inject" } },
      }),
    });
    await flush();
    expect(fake.calls.abort).toBe(0);
    expect(fake.calls.promptAsync).toBe(before + 1);
    expect(fake.lastPrompt?.body).toMatchObject({
      delivery: "steer",
      parts: [{ type: "text", text: "change course" }],
    });
    expect(fake.lastPrompt?.body).not.toHaveProperty("agent");
    expect(String(fake.lastPrompt?.body.system)).toContain("[BB safety]");
  });

  it("reconciles an admitted steer after a lost acknowledgement before sending later corrections", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const original = fake.lastPrompt!.body.messageID as string;
    const sent: Array<Record<string, unknown>> = [];
    let inbox: Array<{ id: string; type: string; delivery: string }> = [];
    (fake.client as typeof fake.client & { sessionInbox: () => Promise<typeof inbox> }).sessionInbox = async () => inbox;
    fake.messages.set("ses_1", [{ info: { id: original, role: "user" }, parts: [] }]);
    fake.promptImpl = async (_id, body) => {
      sent.push(body);
      if (sent.length === 1) throw new Error("lost acknowledgement");
    };
    const steer = (id: string) => send({ id, method: "turn/steer", params: turnParams({
      expectedTurnId: "turn_1", clientRequestId: id, input: [{ type: "text", text: id, mentions: [] }],
    }) });
    steer("first");
    await flush();
    steer("second");
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ messageID: expect.stringMatching(/^msg_/), delivery: "steer" });
    expect(threadDeltas().filter(d => d.kind === "input.accepted" && ["first", "second"].includes(String(d.clientRequestId)))).toEqual([]);

    inbox = [{ id: sent[0].messageID as string, type: "user", delivery: "steer" }];
    await syncLiveTurnParts("ses_1");
    await flush();
    expect(sent.map(body => (body.parts as Array<{ text: string }>)[0].text)).toEqual(["first", "second"]);
    expect(sent.map(body => body.delivery)).toEqual(["steer", "steer"]);
    expect(threadDeltas().filter(d => d.kind === "input.accepted" && ["first", "second"].includes(String(d.clientRequestId))).map(d => d.clientRequestId)).toEqual(["first", "second"]);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("does not accept an ambiguous steer whose inbox delivery mode changed", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const original = fake.lastPrompt!.body.messageID as string;
    fake.promptImpl = async () => { throw new Error("lost acknowledgement"); };
    send({ id: "steer", method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: "steer",
      input: [{ type: "text", text: "correction", mentions: [] }] }) });
    await flush();
    const correction = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [{ info: { id: original, role: "user" }, parts: [] }]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.enqueued", data: { inboxID: correction, item: { type: "user", delivery: "steer" } } },
      { type: "session.inbox.delivery.changed", data: { inboxID: correction, delivery: "queue" } },
    ] });
    fake.client.sessionInbox = async () => [{ id: correction, type: "user", delivery: "queue" }];
    await syncLiveTurnParts("ses_1");
    expect(threadDeltas()).not.toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "steer" }));
    expect(fake.calls.promptAsync).toBe(2);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("recovers a terminal after delivered corrections but does not include a later queued turn", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const original = fake.lastPrompt!.body.messageID as string;
    const corrections: string[] = [];
    fake.promptImpl = async (_id, body) => { corrections.push(body.messageID as string); };
    for (const id of ["first", "second"]) {
      send({ id, method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: id,
        input: [{ type: "text", text: id, mentions: [] }] }) });
    }
    await flush();
    expect(corrections).toHaveLength(2);
    const state = createV2EventState();
    for (const event of translateV2Event(state, { type: "session.execution.interrupted", data: { sessionID: "ses_1", reason: "shutdown" } })) {
      await ingestOpenCodeEvent(event);
    }
    fake.messages.set("ses_1", [
      { info: { id: original, role: "user" }, parts: [] },
      { info: { id: "before", role: "assistant" }, parts: [{ type: "text", id: "before:t0", text: "before" }] },
      { info: { id: corrections[0], role: "user" }, parts: [] },
      { info: { id: corrections[1], role: "user" }, parts: [] },
      { info: { id: "after", role: "assistant" }, parts: [{ type: "text", id: "after:t0", text: "after" }] },
      { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
      { info: { id: "later", role: "user" }, parts: [] },
      { info: { id: "other", role: "assistant" }, parts: [{ type: "text", id: "other:t0", text: "not this turn" }] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: original } },
      ...corrections.map(inboxID => ({ type: "session.inbox.delivered", data: { inboxID } })),
      { type: "session.execution.succeeded", id: "evt_done" },
      { type: "session.inbox.delivered", data: { inboxID: "later" } },
    ] });
    await syncLiveTurnParts("ses_1");
    expect(threadDeltas().filter(d => d.kind === "item.textDelta").map(d => d.text)).toEqual(["before", "after"]);
    expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "completed", providerCheckpointId: original })]);
    expect(fake.calls.promptAsync).toBe(3);
  });

  it("keeps later corrections unaccepted and unsent when Stop follows an uncertain steer", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const sent: Array<Record<string, unknown>> = [];
    fake.promptImpl = async (_id, body) => { sent.push(body); throw new Error("connection lost"); };
    const steer = (id: string) => send({ id, method: "turn/steer", params: turnParams({
      expectedTurnId: "turn_1", clientRequestId: id, input: [{ type: "text", text: id, mentions: [] }],
    }) });
    steer("first");
    await flush();
    steer("second");
    await flush();
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    fake.client.sessionLog = async () => ({ retained: true, events: [{ type: "session.inbox.delivered", data: { inboxID: sent[0].messageID } }] });
    await syncLiveTurnParts("ses_1");
    send({ id: "next", method: "turn/start", params: turnParams({ clientRequestId: "next" }) });
    await flush();
    expect(sent).toHaveLength(1);
    expect(fake.calls.abort).toBe(0);
    expect(threadDeltas().filter(d => d.kind === "input.accepted" && ["first", "second"].includes(String(d.clientRequestId)))).toEqual([]);
    expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "interrupted" })]);
    expect(messages).toContainEqual(expect.objectContaining({ id: "next", error: expect.objectContaining({ message: expect.stringMatching(/stop.*unconfirmed/i) }) }));
  });

  it("keeps future turn/start input out of the resumed execution", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const original = fake.lastPrompt!.body.messageID as string;
    const sent: string[] = [];
    fake.promptImpl = async (_id, body) => { sent.push((body.parts as Array<{ text: string }>)[0].text); };
    const state = createV2EventState();
    for (const event of translateV2Event(state, { type: "session.execution.interrupted", data: { sessionID: "ses_1", reason: "shutdown" } })) {
      await ingestOpenCodeEvent(event);
    }
    send({ id: "queued", method: "turn/start", params: turnParams({ clientRequestId: "queued",
      input: [{ type: "text", text: "future task", mentions: [] }] }) });
    await flush();
    expect(sent).toEqual([]);
    fake.messages.set("ses_1", [
      { info: { id: original, role: "user" }, parts: [] },
      { info: { id: "msg_original", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    await syncLiveTurnParts("ses_1");
    expect(sent).toEqual([]);
    expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "completed", providerCheckpointId: original })]);
    expect(threadDeltas()).not.toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "queued" }));
    expect(messages).toContainEqual(expect.objectContaining({ id: "queued", error: expect.objectContaining({ message: expect.stringMatching(/queued/i) }) }));
    send({ id: "next", method: "turn/start", params: turnParams({ clientRequestId: "queued",
      input: [{ type: "text", text: "future task", mentions: [] }] }) });
    await flush();
    expect(sent).toEqual(["future task"]);
    expect(threadDeltas().filter(d => d.kind === "input.accepted" && d.clientRequestId === "queued")).toHaveLength(1);
  });

  it("delivers an unsent correction only after the original execution is confirmed running", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const original = fake.lastPrompt!.body.messageID as string;
    const sent: Array<Record<string, unknown>> = [];
    fake.promptImpl = async (_id, body) => { sent.push(body); };
    const state = createV2EventState();
    for (const event of translateV2Event(state, { type: "session.execution.interrupted", data: { sessionID: "ses_1", reason: "shutdown" } })) {
      await ingestOpenCodeEvent(event);
    }
    send({ id: "steer", method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: "held",
      input: [{ type: "text", text: "correct course", mentions: [] }] }) });
    await flush();
    expect(sent).toEqual([]);
    expect(threadDeltas()).not.toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "held" }));
    fake.messages.set("ses_1", [{ info: { id: original, role: "user" }, parts: [] }]);
    fake.runningIds.add("ses_1");
    await syncLiveTurnParts("ses_1");
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ delivery: "steer", parts: [{ type: "text", text: "correct course" }] });
    expect(threadDeltas().filter(d => d.kind === "input.accepted" && d.clientRequestId === "held")).toHaveLength(1);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("keeps a correction pending when its original execution completes before reconnect", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const original = fake.lastPrompt!.body.messageID as string;
    const sent: string[] = [];
    fake.promptImpl = async (_id, body) => { sent.push((body.parts as Array<{ text: string }>)[0].text); };
    const state = createV2EventState();
    for (const event of translateV2Event(state, { type: "session.execution.interrupted", data: { sessionID: "ses_1", reason: "shutdown" } })) {
      await ingestOpenCodeEvent(event);
    }
    send({ id: "steer", method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: "held",
      input: [{ type: "text", text: "too late", mentions: [] }] }) });
    await flush();
    fake.messages.set("ses_1", [
      { info: { id: original, role: "user" }, parts: [] },
      { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    await syncLiveTurnParts("ses_1");
    await syncLiveTurnParts("ses_1");
    expect(sent).toEqual([]);
    expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "completed", providerCheckpointId: original })]);
    expect(threadDeltas()).not.toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "held" }));
  });

  it("reconciles an exact cancellation without acknowledging or replaying the cancelled correction", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const original = fake.lastPrompt!.body.messageID as string;
    const sent: Array<Record<string, unknown>> = [];
    fake.promptImpl = async (_id, body) => { sent.push(body); if (sent.length === 1) throw new Error("lost response"); };
    const steer = (id: string) => send({ id, method: "turn/steer", params: turnParams({
      expectedTurnId: "turn_1", clientRequestId: id, input: [{ type: "text", text: id, mentions: [] }],
    }) });
    steer("first");
    await flush();
    steer("second");
    await flush();
    fake.messages.set("ses_1", [{ info: { id: original, role: "user" }, parts: [] }]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.enqueued", data: { inboxID: sent[0].messageID } },
      { type: "session.inbox.cancelled", data: { inboxID: sent[0].messageID } },
    ] });
    await syncLiveTurnParts("ses_1");
    await flush();
    expect(sent.map(body => (body.parts as Array<{ text: string }>)[0].text)).toEqual(["first", "second"]);
    expect(threadDeltas()).not.toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "first" }));
    expect(threadDeltas().filter(d => d.kind === "input.accepted" && d.clientRequestId === "second")).toHaveLength(1);
    expect(threadDeltas()).toContainEqual(expect.objectContaining({ kind: "provider.warning", summary: "Follow-up cancelled" }));
  });

  it("keeps an uncertain correction and following input blocked when evidence is unavailable", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const sent: string[] = [];
    fake.promptImpl = async (_id, body) => { sent.push((body.parts as Array<{ text: string }>)[0].text); throw new Error("lost response"); };
    for (const id of ["first", "second", "third"]) {
      send({ id, method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: id,
        input: [{ type: "text", text: id, mentions: [] }] }) });
      await flush();
    }
    fake.client.sessionLog = async () => { throw new Error("log unavailable"); };
    fake.client.sessionInbox = async () => { throw new Error("inbox unavailable"); };
    await syncLiveTurnParts("ses_1");
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(sent).toEqual(["first"]);
    expect(threadDeltas().filter(d => d.kind === "input.accepted" && ["first", "second", "third"].includes(String(d.clientRequestId)))).toEqual([]);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("does not send held corrections into a newer execution observed after recovery", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const original = fake.lastPrompt!.body.messageID as string;
    const sent: string[] = [];
    fake.promptImpl = async (_id, body) => { sent.push((body.parts as Array<{ text: string }>)[0].text); };
    const state = createV2EventState();
    for (const event of translateV2Event(state, { type: "session.execution.interrupted", data: { sessionID: "ses_1", reason: "shutdown" } })) {
      await ingestOpenCodeEvent(event);
    }
    send({ id: "steer", method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: "held",
      input: [{ type: "text", text: "only the original task", mentions: [] }] }) });
    await flush();
    fake.messages.set("ses_1", [
      { info: { id: original, role: "user" }, parts: [] },
      { info: { id: "msg_original", role: "idle", outcome: "succeeded" }, parts: [] },
      { info: { id: "newer", role: "user" }, parts: [] },
    ]);
    fake.runningIds.add("ses_1");
    await syncLiveTurnParts("ses_1");
    await flush();
    expect(sent).toEqual([]);
    expect(turnBoundaries()).toHaveLength(0);
    expect(threadDeltas()).not.toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "held" }));
  });

  it("does not send held corrections while a recovered question is awaiting an answer", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const original = fake.lastPrompt!.body.messageID as string;
    const sent: string[] = [];
    fake.promptImpl = async (_id, body) => { sent.push((body.parts as Array<{ text: string }>)[0].text); };
    const state = createV2EventState();
    for (const event of translateV2Event(state, { type: "session.execution.interrupted", data: { sessionID: "ses_1", reason: "shutdown" } })) {
      await ingestOpenCodeEvent(event);
    }
    send({ id: "steer", method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: "held",
      input: [{ type: "text", text: "correction", mentions: [] }] }) });
    await flush();
    fake.messages.set("ses_1", [{ info: { id: original, role: "user" }, parts: [] }]);
    fake.runningIds.add("ses_1");
    await ingestOpenCodeEvent({ type: "question.v2.asked", properties: { id: "q-held", sessionID: "ses_1",
      questions: [{ question: "Proceed?", options: [{ label: "Yes" }] }] } });
    await syncLiveTurnParts("ses_1");
    await flush();
    expect(sent).toEqual([]);
    expect(messages.filter(message => message.id === "oc-q-q-held")).toHaveLength(1);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("rechecks the original execution before dispatch when newer work races reattachment", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const original = fake.lastPrompt!.body.messageID as string;
    const sent: string[] = [];
    fake.promptImpl = async (_id, body) => { sent.push((body.parts as Array<{ text: string }>)[0].text); };
    const state = createV2EventState();
    for (const event of translateV2Event(state, { type: "session.execution.interrupted", data: { sessionID: "ses_1", reason: "shutdown" } })) {
      await ingestOpenCodeEvent(event);
    }
    send({ id: "steer", method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: "held",
      input: [{ type: "text", text: "correction", mentions: [] }] }) });
    await flush();
    fake.messages.set("ses_1", [{ info: { id: original, role: "user" }, parts: [] }]);
    fake.client.sessionIsRunning = async () => {
      fake.messages.set("ses_1", [
        { info: { id: original, role: "user" }, parts: [] },
        { info: { id: "msg_old", role: "idle", outcome: "succeeded" }, parts: [] },
        { info: { id: "newer", role: "user" }, parts: [] },
      ]);
      return true;
    };
    await syncLiveTurnParts("ses_1");
    await flush();
    expect(sent).toEqual([]);
    expect(threadDeltas()).not.toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "held" }));
  });

  it("does not project later execution output after an admitted correction", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const original = fake.lastPrompt!.body.messageID as string;
    send({ id: "steer", method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: "steer",
      input: [{ type: "text", text: "correction", mentions: [] }] }) });
    await flush();
    const correction = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: original, role: "user" }, parts: [] },
      { info: { id: "msg_end", role: "idle", outcome: "succeeded" }, parts: [] },
      { info: { id: correction, role: "user" }, parts: [] },
      { info: { id: "unrelated", role: "assistant" }, parts: [{ type: "text", id: "unrelated:t0", text: "later execution" }] },
    ]);
    await syncLiveTurnParts("ses_1");
    expect(threadDeltas().filter(d => d.kind === "item.textDelta" && d.text === "later execution")).toEqual([]);
  });

  it("keeps Stop unconfirmed when an admitted steer is still pending in the inbox", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    send({ id: "steer", method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: "steer",
      input: [{ type: "text", text: "correction", mentions: [] }] }) });
    await flush();
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    await flush();
    expect(fake.calls.abort).toBe(0);
    expect(threadDeltas()).toContainEqual(expect.objectContaining({ kind: "provider.warning", summary: "OpenCode stop unconfirmed" }));
    send({ id: "next", method: "turn/start", params: turnParams({ clientRequestId: "next" }) });
    await flush();
    expect(fake.calls.promptAsync).toBe(2);
    expect(messages).toContainEqual(expect.objectContaining({ id: "next", error: expect.objectContaining({ message: expect.stringMatching(/stop.*unconfirmed/i) }) }));
  });

  it("keeps a steer unsent if the opening prompt acknowledgement is uncertain", async () => {
    const fake = installFake();
    let reject!: (error: Error) => void;
    fake.promptImpl = () => new Promise((_resolve, fail) => { reject = fail; });
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "turn", method: "turn/start", params: turnParams() });
    send({ id: "steer", method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: "held",
      input: [{ type: "text", text: "correction", mentions: [] }] }) });
    await flush();
    reject(new Error("lost opening acknowledgement"));
    await flush();
    expect(fake.calls.promptAsync).toBe(1);
    expect(threadDeltas()).not.toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "held" }));
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("does not inject an old turn's delayed steer into a later turn", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    send({ id: "old-steer", method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: "old-steer",
      input: [{ type: "text", text: "old correction", mentions: [] }] }) });
    await flush();
    fake.messages.set("ses_1", []);
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    send({ id: "next", method: "turn/start", params: turnParams({ clientRequestId: "next",
      input: [{ type: "text", text: "new task", mentions: [] }] }) });
    await flush();
    const before = fake.calls.promptAsync;
    send({ id: "delayed", method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: "delayed",
      input: [{ type: "text", text: "old correction", mentions: [] }] }) });
    await flush();
    expect(fake.calls.promptAsync).toBe(before);
    expect(threadDeltas()).not.toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "delayed" }));
  });

  it("keeps omitted instructions but applies explicit updates", async () => {
    const fake = installFake();
    const systems: string[] = [];
    fake.promptImpl = async (_id, body) => {
      if (typeof body.system === "string") systems.push(body.system);
      return {};
    };
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        options: { ...fullOptions, instructions: "initial policy" },
      }),
    });
    await flush();

    for (const [id, clientRequestId, instructions] of [
      ["omitted", "creq_23456789ab", undefined],
      ["updated", "creq_23456789ac", "updated policy"],
      ["omitted-again", "creq_23456789ad", undefined],
    ] as const) {
      send({
        id,
        method: "turn/start",
        params: turnParams({
          clientRequestId,
          input: [{ type: "text", text: id, mentions: [] }],
          options: {
            ...fullOptions,
            ...(instructions ? { instructions } : {}),
            providerOptions: { agent: "build" },
          },
        }),
      });
      await flush();
    }

    expect(systems).toHaveLength(3);
    expect(systems[0]).toContain("initial policy");
    expect(systems[1]).toContain("updated policy");
    expect(systems[1]).not.toContain("initial policy");
    expect(systems[2]).toContain("updated policy");
    expect(systems.every((system) => system.includes("[BB safety]"))).toBe(true);
  });

  it("includes recorded Opus cache writes in the hydrated context meter", async () => {
    const fake = installFake();
    const sessionId = "ses_recorded_cache_miss";
    fake.sessions.set(sessionId, { id: sessionId, directory: "/tmp/a" });
    fake.messages.set(sessionId, [
      { info: { id: "u1", role: "user" }, parts: [] },
      {
        info: {
          id: "a1",
          role: "assistant",
          providerID: "anthropic",
          modelID: "claude-opus-5-5",
          tokens: {
            input: 4,
            output: 4,
            reasoning: 0,
            cache: { read: 0, write: 34245 },
          },
        },
        parts: [],
      },
    ]);

    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        options: {
          ...fullOptions,
          providerOptions: { adoptSessionId: sessionId },
        },
      }),
    });
    await flush();

    expect(threadDeltas()).toContainEqual(
      expect.objectContaining({ kind: "contextWindow", used: 34249 }),
    );
  });

  it("injects turn/steer into the live turn immediately", async () => {
    const fake = installFake();
    fake.emitIdleAfterPrompt = false;
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "turn", method: "turn/start", params: turnParams() });
    await flush();
    const asyncPrompts = fake.calls.promptAsync;
    const persistedPrompts = fake.calls.prompt;
    messages.length = 0;
    send({
      id: "steer",
      method: "turn/steer",
      params: turnParams({
        expectedTurnId: "turn_1",
        clientRequestId: "req_queue",
        input: [
          { type: "text", text: "after this, update the README", mentions: [] },
        ],
        options: {
          ...fullOptions,
          providerOptions: { agent: "build" },
        },
      }),
    });
    await flush();
    expect(fake.calls.promptAsync).toBe(asyncPrompts + 1);
    expect(messages).toContainEqual(expect.objectContaining({ id: "steer", result: {} }));
    expect(
      messages.flatMap(
        (message) =>
          ((message.params as { deltas?: Array<Record<string, unknown>> })
            ?.deltas ?? []),
      ),
    ).toContainEqual({ kind: "input.accepted", clientRequestId: "req_queue" });

    expect(fake.lastPrompt?.body).toEqual(
      expect.objectContaining({
        delivery: "steer",
        parts: [{ type: "text", text: "after this, update the README" }],
      }),
    );
    expect(fake.calls.abort).toBe(0);
    expect(fake.calls.prompt).toBe(persistedPrompts);
  });

  it("queues during initial prompt submission", async () => {
    const fake = installFake();
    let releaseInitial: (() => void) | undefined;
    fake.promptImpl = () =>
      fake.calls.promptAsync === 1
        ? new Promise<void>((resolve) => {
            releaseInitial = resolve;
          })
        : Promise.resolve();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "turn", method: "turn/start", params: turnParams() });
    send({
      id: "steer",
      method: "turn/steer",
      params: turnParams({
        expectedTurnId: "turn_1",
        clientRequestId: "req_steer",
        input: [{ type: "text", text: "change course", mentions: [] }],
      }),
    });
    await flush();
    expect(fake.calls.promptAsync).toBe(1);
    expect(messages.some((message) => message.id === "steer" && "result" in message)).toBe(true);

    releaseInitial?.();
    await flush();
    expect(fake.calls.promptAsync).toBe(2);
    expect(fake.lastPrompt?.body).toEqual(
      expect.objectContaining({
        parts: [{ type: "text", text: "change course" }],
      }),
    );
    expect(messages).toContainEqual(expect.objectContaining({ id: "steer", result: {} }));
  });

  it("tracks steer work that starts without a live turn", async () => {
    const fake = installFake();
    fake.emitIdleAfterPrompt = false;
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    messages.length = 0;
    send({
      id: "steer",
      method: "turn/steer",
      params: turnParams({
        expectedTurnId: "turn_1",
        options: {
          ...fullOptions,
          providerOptions: { agent: "build", steerDelivery: "inject" },
        },
      }),
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "session.idle",
      properties: { sessionID: "ses_1" },
    });
    expect(
      messages.flatMap(
        (message) =>
          ((message.params as { deltas?: Array<Record<string, unknown>> })
            ?.deltas ?? []),
      ),
    ).toContainEqual(expect.objectContaining({ kind: "turn.boundary", status: "completed" }));
  });

  it("cancels corrected work when stop overlaps replay", async () => {
    const fake = installFake();
    fake.emitIdleAfterPrompt = false;
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "turn", method: "turn/start", params: turnParams() });
    await flush();

    const asyncPrompts = fake.calls.promptAsync;
    let stopped = false;
    fake.promptImpl = async (_id, body) => {
      if (body.noReply === true || stopped) return;
      stopped = true;
      send({
        id: "stop",
        method: "thread/stop",
        params: {
          threadId: "thr_1",
          providerThreadId: "ses_1",
          intent: "interrupt",
        },
      });
    };
    messages.length = 0;
    send({
      id: "steer",
      method: "turn/steer",
      params: turnParams({
        expectedTurnId: "turn_1",
        clientRequestId: "req_stop_replay",
        options: {
          ...fullOptions,
          providerOptions: { agent: "build", steerDelivery: "inject" },
        },
      }),
    });
    await flush();
    await flush();

    expect(fake.calls.promptAsync).toBe(asyncPrompts + 1);
    const deltas = messages.flatMap(
      (message) =>
        ((message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []),
    );
    expect(
      deltas.filter(
        (delta) => delta.kind === "turn.boundary" && delta.status === "interrupted",
      ),
    ).toHaveLength(1);
    expect(
      deltas.some(
        (delta) => delta.kind === "turn.boundary" && delta.status === "completed",
      ),
    ).toBe(false);
  });

  it("starts a session once and resumes without create (ISC-9, ISC-10, ISC-10.1)", async () => {
    const fake = installFake();
    send({
      id: "init",
      method: "initialize",
      params: {
        protocolVersion: 2,
        client: { name: "test", version: "0" },
      },
    });
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams(),
    });
    await flush();
    expect(fake.calls.create).toBe(1);
    const identity = messages.find((message) => message.method === "thread/identity");
    expect(identity).toMatchObject({
      params: { threadId: "thr_1" },
    });

    expect(identity?.params).toMatchObject({ providerThreadId: "ses_1" });

    const createAfterStart = fake.calls.create;
    messages.length = 0;
    send({
      id: "resume",
      method: "thread/resume",
      params: sessionParams({ providerThreadId: "ses_1" }),
    });
    await flush();
    expect(fake.calls.create).toBe(createAfterStart);
    expect(fake.calls.get).toBeGreaterThan(0);
    const resumeDeltas = messages.filter(
      (message) =>
        message.method === "thread/delta" &&
        (message.params as { threadId?: string }).threadId === "thr_1",
    );
    const kinds = resumeDeltas.flatMap(
      (message) =>
        ((message.params as { deltas?: Array<{ kind: string }> }).deltas ?? []).map(
          (delta) => delta.kind,
        ),
    );
    expect(kinds).not.toContain("session.reset");
    expect(kinds).not.toContain("turn.open");
  });

  it("joins a running session on resume without replaying history", async () => {
    const fake = installFake();
    fake.sessions.set("ses_1", { id: "ses_1" });
    fake.runningIds.add("ses_1");
    fake.messages.set("ses_1", [
      {
        info: { id: "u1", role: "user" },
        parts: [{ type: "text", text: "keep going" }],
      },
      {
        info: { id: "a1", role: "assistant" },
        parts: [{ id: "t1", type: "text", text: "working" }],
      },
    ]);
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        options: { ...fullOptions, providerOptions: { adoptSessionId: "ses_1" } },
      }),
    });
    await flush();
    messages.length = 0;
    send({
      id: "resume",
      method: "thread/resume",
      params: sessionParams({ providerThreadId: "ses_1" }),
    });
    await flush();
    const kinds = messages
      .filter((message) => message.method === "thread/delta")
      .flatMap(
        (message) =>
          ((message.params as { deltas?: Array<{ kind: string }> }).deltas ?? []).map(
            (delta) => delta.kind,
          ),
      );
    expect(kinds).not.toContain("session.reset");
    expect(kinds).toContain("turn.open");
    expect(kinds).not.toContain("turn.boundary");
  });

  it("errors when session.create has no id instead of returning empty identity", async () => {
    const fake = installFake();
    fake.client.createSession = async () => ({}) as never;
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "start",
          error: expect.objectContaining({
            message: expect.stringContaining("no session id"),
          }),
        }),
      ]),
    );
    expect(messages.some((message) => message.method === "thread/identity")).toBe(
      false,
    );
  });

  it.each(["OpenCode serve did not answer health (timed out)", "OpenCode service did not answer health (health timed out after 5000ms)"])("bounded startup recovery retries one transient health stall then starts the thread once: %s", async (detail) => {
    const fake = createFakeOpenCode();
    let clock = 1000;
    resetBridgeForTests({
      acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }),
      write: (message) => {
        messages.push(message);
      },
      now: () => clock,
    });
    let healthCalls = 0;
    fake.client.health = async () => {
      clock += 120;
      healthCalls += 1;
      if (healthCalls === 1) {
        throw new Error(detail);
      }
      return { healthy: true, version: "2.0.18" };
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "start",
          result: { providerThreadId: "ses_1" },
        }),
      ]),
    );
    expect(healthCalls).toBe(2);
    expect(fake.calls.create).toBe(1);
    expect(
      messages.filter((message) => message.method === "thread/identity"),
    ).toHaveLength(1);
    const recovery = recentUnknownLogLines().filter((line) =>
      line.startsWith("startup-recovery stage=health"),
    );
    expect(recovery).toHaveLength(2);
    expect(recovery[0]).toContain("decision=recover");
    expect(recovery[0]).toMatch(/elapsed_ms=120/);
    expect(recovery[1]).toContain("decision=recovered");
    expect(recovery[1]).toMatch(/elapsed_ms=240/);
  });

  it("bounded startup recovery reconciles an ambiguous session.create timeout without a second create", async () => {
    const fake = installFake();
    let createCalls = 0;
    let listCalls = 0;
    fake.client.createSession = async (args) => {
      createCalls += 1;
      // The server-side session lands before the client-visible timeout:
      // an ambiguous failure, not a proven one.
      fake.sessions.set("ses_1", {
        id: "ses_1",
        directory: args.directory,
        title: args.title ?? "New session",
      });
      throw Object.assign(new Error("session.create timed out after 8000ms"), {
        name: "TimeoutError",
      });
    };
    fake.client.listSessions = async () => {
      listCalls += 1;
      return [...fake.sessions.values()];
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "start",
          result: { providerThreadId: "ses_1" },
        }),
      ]),
    );
    expect(listCalls).toBe(1);
    expect(createCalls).toBe(1);
    expect(isDefaultOpenCodeTitle(fake.sessions.get("ses_1")?.title ?? "")).toBe(
      true,
    );
    expect(
      messages.filter((message) => message.method === "thread/identity"),
    ).toHaveLength(1);
  });

  it("bounded startup recovery fails closed after one retry when the attach stall persists", async () => {
    const fake = installFake();
    let attachCalls = 0;
    resetBridgeForTests({
      acquire: () => fake.client,
      attach: async () => {
        attachCalls += 1;
        throw new Error(
          "OpenCode serve on :4242 did not answer in time. Not spawning another.",
        );
      },
      write: (message) => {
        messages.push(message);
      },
    });
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(attachCalls).toBe(2);
    expect(messages).toEqual([
      {
        id: "start",
        error: {
          code: -32000,
          message: expect.stringContaining("stage=attach"),
        },
      },
    ]);
    const error = (messages[0] as { error: { message: string } }).error.message;
    expect(error).toContain("decision=fail-closed");
    expect(error).toContain("Reload OpenCode only after confirming active work is safe to interrupt");
    expect(error).not.toContain("4242");
    expect(fake.calls.create).toBe(0);
    expect(
      messages.some((message) => message.method === "thread/identity"),
    ).toBe(false);
  });

  it("bounded startup recovery fails closed after one retry when the health probe stalls", async () => {
    const fake = installFake();
    let healthCalls = 0;
    fake.client.health = async () => {
      healthCalls += 1;
      throw new Error("OpenCode serve did not answer health (timed out)");
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(healthCalls).toBe(2);
    expect(fake.calls.create).toBe(0);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "start",
          error: expect.objectContaining({
            message: expect.stringContaining("stage=health"),
          }),
        }),
      ]),
    );
    expect(
      (messages[0] as { error: { message: string } }).error.message,
    ).toContain("decision=fail-closed");
  });

  it("does not retry a non-timeout health failure wrapped in did-not-answer text", async () => {
    const fake = installFake();
    let healthCalls = 0;
    fake.client.health = async () => {
      healthCalls += 1;
      // Exactly what client.health() emits for an HTTP/auth failure: same
      // wrapper, but the detail proves it was not a stall.
      throw new Error("OpenCode serve did not answer health (OpenCode health failed: 401)");
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(healthCalls).toBe(1);
    expect(fake.calls.create).toBe(0);
    expect(messages).toEqual([
      {
        id: "start",
        error: {
          code: -32000,
          message: "OpenCode serve did not answer health (OpenCode health failed: 401)",
        },
      },
    ]);
    expect(
      recentUnknownLogLines().filter((line) =>
        line.startsWith("startup-recovery"),
      ),
    ).toHaveLength(0);
    expect(
      messages.some((message) => message.method === "thread/identity"),
    ).toBe(false);
  });

  it("returns a healthy cached client without any recovery attempt", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(fake.client.health).toBeDefined();
    // Second startup reuses the cache: exactly one more health probe, no
    // reattach, no recovery diagnostics, no second create.
    const created = fake.calls.create;
    fake.calls.create = 0;
    fake.calls.subscribe = 0;
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({ threadId: "thr_warm" }),
    });
    await flush();
    expect(fake.calls.create).toBe(1);
    expect(
      recentUnknownLogLines().filter((line) =>
        line.startsWith("startup-recovery"),
      ),
    ).toHaveLength(0);
  });

  it("gives a warm cached eligible stall exactly one reattach and no third health boundary", async () => {
    const fake = createFakeOpenCode();
    let healthCalls = 0;
    let attachCalls = 0;
    fake.client.health = async () => {
      healthCalls += 1;
      if (healthCalls === 2) {
        // Warm cached probe stalls (attempt 1 of the shared budget).
        throw new Error("OpenCode serve did not answer health (timed out)");
      }
      return { healthy: true, version: "2.0.18" };
    };
    resetBridgeForTests({
      acquire: () => fake.client,
      attach: async () => {
        attachCalls += 1;
        return { url: fake.client.url, pid: 1, port: 9 };
      },
      write: (message) => {
        messages.push(message);
      },
    });
    // Start 1: cold attempt fills the cache (health 1, attach 1, create 1).
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(healthCalls).toBe(1);
    expect(attachCalls).toBe(1);
    messages.length = 0;
    // Start 2: the cached probe stalls (health 2), and exactly one recovery
    // reattach runs (attach 2, health 3). No third stall boundary is probed.
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({ threadId: "thr_warm_recover" }),
    });
    await flush();
    expect(healthCalls).toBe(3);
    expect(attachCalls).toBe(2);
    expect(fake.calls.create).toBe(2);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "start",
          result: { providerThreadId: "ses_2" },
        }),
      ]),
    );
  });

  it("surfaces a warm cached non-timeout health failure immediately with no reattach", async () => {
    const fake = createFakeOpenCode();
    let healthCalls = 0;
    let attachCalls = 0;
    fake.client.health = async () => {
      healthCalls += 1;
      if (healthCalls === 1) {
        return { healthy: true, version: "2.0.18" };
      }
      // Warm cached probe: auth failure wrapped in the same envelope.
      throw new Error("OpenCode serve did not answer health (OpenCode health failed: 401)");
    };
    resetBridgeForTests({
      acquire: () => fake.client,
      attach: async () => {
        attachCalls += 1;
        return { url: fake.client.url, pid: 1, port: 9 };
      },
      write: (message) => {
        messages.push(message);
      },
    });
    // Start 1: cold attempt fills the cache (health 1, attach 1, create 1).
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(healthCalls).toBe(1);
    expect(attachCalls).toBe(1);
    const coldCreates = fake.calls.create;
    messages.length = 0;
    // Start 2: warm cached probe fails with a non-timeout error; the startup
    // must surface it immediately — no reattach, no recovery diagnostics.
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({ threadId: "thr_warm_bad" }),
    });
    await flush();
    expect(healthCalls).toBe(2);
    expect(attachCalls).toBe(1);
    expect(fake.calls.create).toBe(coldCreates);
    expect(messages).toEqual([
      {
        id: "start",
        error: {
          code: -32000,
          message: "OpenCode serve did not answer health (OpenCode health failed: 401)",
        },
      },
    ]);
    expect(
      recentUnknownLogLines().filter((line) =>
        line.startsWith("startup-recovery"),
      ),
    ).toHaveLength(0);
    expect(
      messages.some((message) => message.method === "thread/identity"),
    ).toBe(false);
  });

  it("does not reuse a failed recovery candidate; the next startup reattaches and resubscribes", async () => {
    const fake = createFakeOpenCode();
    let attachCalls = 0;
    let acquireCalls = 0;
    let healthCalls = 0;
    fake.client.health = async () => {
      healthCalls += 1;
      // First attempt + recovery retry both fail health after acquire.
      // Under the leak, that acquired candidate would stay module-global.
      if (healthCalls <= 2) {
        throw new Error("OpenCode serve did not answer health (timed out)");
      }
      return { healthy: true, version: "2.0.18" };
    };
    resetBridgeForTests({
      acquire: () => {
        acquireCalls += 1;
        return fake.client;
      },
      attach: async () => {
        attachCalls += 1;
        return { url: fake.client.url, pid: 1, port: 9 };
      },
      write: (message) => {
        messages.push(message);
      },
    });
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(attachCalls).toBe(2);
    expect(acquireCalls).toBe(2);
    expect(healthCalls).toBe(2);
    expect(fake.calls.create).toBe(0);
    expect(fake.calls.subscribe).toBe(0);
    expect(messages).toEqual([
      {
        id: "start",
        error: {
          code: -32000,
          message: expect.stringContaining("stage=health"),
        },
      },
    ]);
    messages.length = 0;
    // Next startup must not warm-probe the failed candidate: a fresh
    // attach/acquire runs, health passes, and bind restores SSE subscribe.
    send({
      id: "start2",
      method: "thread/start",
      params: sessionParams({ threadId: "thr_after_fail" }),
    });
    await flush();
    expect(attachCalls).toBe(3);
    expect(acquireCalls).toBe(3);
    expect(healthCalls).toBe(3);
    expect(fake.calls.create).toBe(1);
    expect(fake.calls.subscribe).toBe(1);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "start2",
          result: { providerThreadId: "ses_1" },
        }),
      ]),
    );
  });

  it("bounded startup recovery fails closed with stage=health when every health probe stalls", async () => {
    const fake = installFake();
    fake.client.health = async () => {
      throw new Error("OpenCode serve did not answer health (timed out)");
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(messages).toEqual([
      {
        id: "start",
        error: {
          code: -32000,
          message: expect.stringContaining("stage=health"),
        },
      },
    ]);
    const error = (messages[0] as { error: { message: string } }).error.message;
    expect(error).toContain("decision=fail-closed");
    expect(fake.calls.create).toBe(0);
  });

  it("does not retry version skew or other non-stall startup failures", async () => {
    const fake = installFake();
    let healthCalls = 0;
    fake.client.health = async () => {
      healthCalls += 1;
      return { healthy: true, version: "1.17.0" };
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(healthCalls).toBe(1);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "start",
          error: expect.objectContaining({
            message: expect.stringContaining("outside the pinned window"),
          }),
        }),
      ]),
    );
    expect(fake.calls.create).toBe(0);
  });

  it("fails session reconciliation closed on zero matches without binding", async () => {
    const fake = installFake();
    let createCalls = 0;
    fake.client.createSession = async () => {
      createCalls += 1;
      throw Object.assign(new Error("session.create timed out after 8000ms"), {
        name: "TimeoutError",
      });
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(createCalls).toBe(1);
    expect(messages).toEqual([
      {
        id: "start",
        error: {
          code: -32000,
          message: expect.stringContaining("stage=session-create"),
        },
      },
    ]);
    expect(
      (messages[0] as { error: { message: string } }).error.message,
    ).toContain("decision=fail-closed");
    expect(
      messages.some((message) => message.method === "thread/identity"),
    ).toBe(false);
  });

  it("fails session reconciliation closed on multiple matches without binding", async () => {
    const fake = installFake();
    let createCalls = 0;
    fake.client.createSession = async (args) => {
      createCalls += 1;
      // Two servers recorded the same correlation title: ambiguous identity.
      const first = {
        id: "ses_dup_a",
        directory: args.directory,
        title: args.title ?? "New session",
      };
      const second = { ...first, id: "ses_dup_b" };
      fake.sessions.set(first.id, first);
      fake.sessions.set(second.id, second);
      throw Object.assign(new Error("session.create timed out after 8000ms"), {
        name: "TimeoutError",
      });
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(createCalls).toBe(1);
    expect(messages).toEqual([
      {
        id: "start",
        error: {
          code: -32000,
          message: expect.stringContaining("stage=session-create"),
        },
      },
    ]);
    expect(
      (messages[0] as { error: { message: string } }).error.message,
    ).toContain("decision=fail-closed");
    expect(
      messages.some((message) => message.method === "thread/identity"),
    ).toBe(false);
  });

  it("fails session reconciliation closed when the list call itself errors", async () => {
    const fake = installFake();
    let createCalls = 0;
    fake.client.createSession = async () => {
      createCalls += 1;
      throw Object.assign(new Error("session.create timed out after 8000ms"), {
        name: "TimeoutError",
      });
    };
    fake.client.listSessions = async () => {
      throw new Error("list exploded");
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(createCalls).toBe(1);
    expect(messages).toEqual([
      {
        id: "start",
        error: {
          code: -32000,
          message: expect.stringContaining("stage=session-create"),
        },
      },
    ]);
  });

  it("does not replay session.create when the failure is a proven no-id error", async () => {
    const fake = installFake();
    let createCalls = 0;
    fake.client.createSession = async () => {
      createCalls += 1;
      return {} as never;
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(createCalls).toBe(1);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "start",
          error: expect.objectContaining({
            message: expect.stringContaining("no session id"),
          }),
        }),
      ]),
    );
  });

  it("keeps recovery diagnostics privacy-safe with sentinel exclusion", async () => {
    const fake = installFake();
    const secretDirectory = "/tmp/bb-private-sentinel";
    const SENTINELS = {
      prompt: "SENTINEL-prompt-text",
      credential: "SENTINEL-credential-value",
      rawError: "SENTINEL-raw-server-error",
      sessionId: "SENTINEL-session-id",
    };
    fake.client.health = async () => {
      const stall = new Error("OpenCode serve did not answer health (timed out)");
      // Plan-required sentinel classes ride on non-message channels only:
      // cause, stack, and extra properties on an otherwise exactly recognized
      // timeout. Production logging must never surface them.
      (stall as Error & { cause?: unknown; stack?: string }).cause = {
        prompt: SENTINELS.prompt,
        credential: SENTINELS.credential,
        raw: SENTINELS.rawError,
        sessionID: SENTINELS.sessionId,
      };
      stall.stack = `${SENTINELS.rawError}\n    at secret`;
      throw stall;
    };
    resetBridgeForTests({
      acquire: () => fake.client,
      attach: async () => ({
        url: fake.client.url,
        pid: 1,
        port: 9,
      }),
      write: (message) => {
        messages.push(message);
      },
    });
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({ cwd: secretDirectory }),
    });
    await flush();
    const logLines = recentUnknownLogLines()
      .filter((line) => line.startsWith("startup-recovery"));
    expect(logLines.length).toBeGreaterThan(0);
    const forbidden = [
      secretDirectory,
      "timed out",
      "ses_",
      "bb-thread-start",
      SENTINELS.prompt,
      SENTINELS.credential,
      SENTINELS.rawError,
      SENTINELS.sessionId,
      "http://",
      ":9",
      "thr_",
    ];
    for (const line of logLines) {
      expect(line).toMatch(
        /^startup-recovery stage=(health|attach|session-create) elapsed_ms=\d+ decision=(recover|recovered|fail-closed|reconcile) action=(none|inspect-status-and-reload-when-safe)$/,
      );
      for (const sentinel of forbidden) {
        expect(line).not.toContain(sentinel);
      }
    }
    const publicError = (messages[0] as { error: { message: string } }).error
      .message;
    for (const sentinel of forbidden) {
      expect(publicError).not.toContain(sentinel);
    }
  });

  it("reports the retry's own failing stage when attempts mix health and attach", async () => {
    const fake = createFakeOpenCode();
    let healthCalls = 0;
    let attachCalls = 0;
    resetBridgeForTests({
      acquire: () => fake.client,
      attach: async () => {
        attachCalls += 1;
        if (attachCalls === 1) {
          return { url: fake.client.url, pid: 1, port: 9 };
        }
        throw new Error(
          "Timed out waiting for the other worker to publish the OpenCode lock",
        );
      },
      write: (message) => {
        messages.push(message);
      },
    });
    // First attempt: attach succeeds, health stalls (stage=health).
    // Retry: attach itself now fails (stage=attach). Mixed outcome must
    // report the retry's own boundary, not the first attempt's stage.
    fake.client.health = async () => {
      healthCalls += 1;
      throw new Error("OpenCode serve did not answer health (timed out)");
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(attachCalls).toBe(2);
    expect(healthCalls).toBe(1);
    expect(messages).toEqual([
      {
        id: "start",
        error: {
          code: -32000,
          message: expect.stringContaining("stage=attach"),
        },
      },
    ]);
    expect(
      (messages[0] as { error: { message: string } }).error.message,
    ).toContain("decision=fail-closed");
  });

  it("reports the retry's own failing stage when health recovers into an attach stall", async () => {
    const fake = createFakeOpenCode();
    let healthCalls = 0;
    fake.client.health = async () => {
      healthCalls += 1;
      if (healthCalls === 1) {
        throw new Error("OpenCode serve did not answer health (timed out)");
      }
      return { healthy: true, version: "2.0.18" };
    };
    let attachCalls = 0;
    resetBridgeForTests({
      acquire: () => fake.client,
      attach: async () => {
        attachCalls += 1;
        if (attachCalls === 1) {
          return { url: fake.client.url, pid: 1, port: 9 };
        }
        throw new Error(
          "Timed out waiting for the other worker to publish the OpenCode lock",
        );
      },
      write: (message) => {
        messages.push(message);
      },
    });
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(attachCalls).toBe(2);
    expect(healthCalls).toBe(1);
    expect(messages).toEqual([
      {
        id: "start",
        error: {
          code: -32000,
          message: expect.stringContaining("stage=attach"),
        },
      },
    ]);
  });

  it("reports stage=health when the retry's attach succeeds but health fails again", async () => {
    const fake = createFakeOpenCode();
    let healthCalls = 0;
    fake.client.health = async () => {
      healthCalls += 1;
      throw new Error("OpenCode serve did not answer health (timed out)");
    };
    let attachCalls = 0;
    resetBridgeForTests({
      acquire: () => fake.client,
      attach: async () => {
        attachCalls += 1;
        return { url: fake.client.url, pid: 1, port: 9 };
      },
      write: (message) => {
        messages.push(message);
      },
    });
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(attachCalls).toBe(2);
    expect(healthCalls).toBe(2);
    expect(messages).toEqual([
      {
        id: "start",
        error: {
          code: -32000,
          message: expect.stringContaining("stage=health"),
        },
      },
    ]);
  });

  it("session-create reconciliation diagnostics carry injected-clock elapsed values", async () => {
    const fake = createFakeOpenCode();
    let clock = 5000;
    let createCalls = 0;
    let listCalls = 0;
    resetBridgeForTests({
      acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }),
      write: (message) => {
        messages.push(message);
      },
      now: () => clock,
    });
    fake.client.createSession = async (args) => {
      createCalls += 1;
      clock += 120;
      fake.sessions.set("ses_1", {
        id: "ses_1",
        directory: args.directory,
        title: args.title ?? "New session",
      });
      throw new Error("session.create timed out after 8000ms");
    };
    fake.client.listSessions = async () => {
      listCalls += 1;
      clock += 60;
      return [...fake.sessions.values()];
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "start",
          result: { providerThreadId: "ses_1" },
        }),
      ]),
    );
    expect(createCalls).toBe(1);
    expect(listCalls).toBe(1);
    const recovery = recentUnknownLogLines().filter((line) =>
      line.startsWith("startup-recovery stage=session-create"),
    );
    expect(recovery).toHaveLength(2);
    expect(recovery[0]).toContain("decision=reconcile");
    expect(recovery[0]).toMatch(/elapsed_ms=120/);
    expect(recovery[1]).toContain("decision=recovered");
    expect(recovery[1]).toMatch(/elapsed_ms=180/);
  });

  it("does not reconcile when session.create fails with an unrelated server error", async () => {
    const fake = installFake();
    let createCalls = 0;
    let listCalls = 0;
    fake.client.createSession = async () => {
      createCalls += 1;
      throw new Error("session.create failed with 500: server exploded");
    };
    fake.client.listSessions = async () => {
      listCalls += 1;
      return [...fake.sessions.values()];
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(createCalls).toBe(1);
    expect(listCalls).toBe(0);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "start",
          error: expect.objectContaining({
            message: expect.stringContaining("server exploded"),
          }),
        }),
      ]),
    );
    expect(
      messages.some((message) => message.method === "thread/identity"),
    ).toBe(false);
  });

  it("does not reconcile when the only listed match has no valid id", async () => {
    const fake = installFake();
    fake.client.createSession = async (args) => {
      fake.sessions.set("ses_broken", {
        id: "",
        directory: args.directory,
        title: args.title ?? "New session",
      });
      throw new Error("session.create timed out after 8000ms");
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "start",
          error: expect.objectContaining({
            message: expect.stringContaining("stage=session-create"),
          }),
        }),
      ]),
    );
    expect(
      (messages[0] as { error: { message: string } }).error.message,
    ).toContain("decision=fail-closed");
    expect(
      messages.some((message) => message.method === "thread/identity"),
    ).toBe(false);
  });

  it("does not reconcile when only the directory mismatches on an exact title", async () => {
    const fake = installFake();
    fake.client.createSession = async (args) => {
      // Exact matching correlation title, wrong directory: identity is
      // ambiguous on directory alone and must fail closed.
      fake.sessions.set("ses_other", {
        id: "ses_other",
        directory: "/tmp/somewhere-else",
        title: args.title ?? "New session",
      });
      throw new Error("session.create timed out after 8000ms");
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "start",
          error: expect.objectContaining({
            message: expect.stringContaining("stage=session-create"),
          }),
        }),
      ]),
    );
    expect(
      (messages[0] as { error: { message: string } }).error.message,
    ).toContain("decision=fail-closed");
    expect(
      messages.some((message) => message.method === "thread/identity"),
    ).toBe(false);
  });

  it("fails closed without extra side effects when reconciliation finds nothing usable", async () => {
    const fake = installFake();
    let createCalls = 0;
    let listCalls = 0;
    fake.client.createSession = async () => {
      createCalls += 1;
      throw new Error("session.create timed out after 8000ms");
    };
    fake.client.listSessions = async () => {
      listCalls += 1;
      return [];
    };
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({ threadId: "thr_recon" }),
    });
    await flush();
    expect(createCalls).toBe(1);
    expect(listCalls).toBe(1);
    expect(
      messages.filter((message) => message.method === "thread/identity"),
    ).toHaveLength(0);
    expect(fake.calls.prompt).toBe(0);
    expect(fake.calls.promptAsync).toBe(0);
  });

  it("never publishes the correlation placeholder as a thread name and a later real title still lands", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    const session = fake.sessions.get("ses_1");
    expect(isDefaultOpenCodeTitle(session?.title ?? "")).toBe(true);
    expect(session?.title?.startsWith("bb-thread-start ")).toBe(false);
    expect(
      fake.calls.update.some(
        (call) => call.id === "ses_1" && isDefaultOpenCodeTitle(call.title),
      ),
    ).toBe(true);
    // A leftover correlation echo must still stay unpublished.
    await ingestOpenCodeEvent({
      type: "session.updated",
      properties: {
        sessionID: "ses_1",
        title: "bb-thread-start leftover-uuid",
      },
    });
    await ingestOpenCodeEvent({
      type: "session.updated",
      properties: { sessionID: "ses_1", title: "Real thread name" },
    });
    const names = messages
      .filter((message) => message.method === "thread/delta")
      .flatMap(
        (message) =>
          (message.params as { deltas?: Array<{ kind: string; name?: string }> })
            .deltas ?? [],
      )
      .filter((delta) => delta.kind === "thread.name")
      .map((delta) => delta.name);
    expect(names).toEqual(["Real thread name"]);
  });

  it("counts the session.create attempt even when creation times out ambiguously", async () => {
    const fake = installFake();
    fake.client.createSession = async () => {
      throw new Error("session.create timed out after 8000ms");
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(getCreateCount()).toBe(1);
  });

  it("keeps recovery diagnostics privacy-safe with sentinel exclusion", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(
      recentUnknownLogLines().filter((line) =>
        line.startsWith("startup-recovery"),
      ),
    ).toHaveLength(0);
    expect(fake.calls.create).toBe(1);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "start",
          result: { providerThreadId: "ses_1" },
        }),
      ]),
    );
  });

  it("forks at a message checkpoint without session.create", async () => {
    const fake = installFake();
    fake.messages.set("ses_1", [
      {
        info: { id: "u1", role: "user" },
        parts: [{ type: "text", text: "hi" }],
      },
    ]);
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams(),
    });
    await flush();
    const created = fake.calls.create;
    send({
      id: "fork",
      method: "thread/fork",
      params: sessionParams({
        threadId: "thr_fork",
        sourceProviderThreadId: "ses_1",
        sourceProviderCheckpointId: "u1",
      }),
    });
    await flush();
    expect(fake.calls.create).toBe(created);
    expect(fake.calls.fork).toEqual([
      { id: "ses_1", body: { messageID: "u1" } },
    ]);
    expect(fake.calls.revert).toBe(0);
    expect(messages.some((message) => message.id === "fork")).toBe(true);
    expect(
      messages.find((message) => message.id === "fork"),
    ).toMatchObject({
      result: { providerThreadId: "ses_fork_1" },
    });
  });

  it("issues session.prompt once per turn/start (ISC-14, ISC-29.1)", async () => {
    const fake = installFake();
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams(),
    });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams(),
    });
    await flush();
    expect(fake.calls.prompt).toBe(0);
    expect(fake.calls.promptAsync).toBe(1);
    expect(fake.lastPrompt?.body).toMatchObject({ agent: "build" });
  });

  it("keeps the session's saved agent when the turn carries no pick (#39)", async () => {
    const fake = installFake();
    fake.agents = [
      { name: "build", mode: "primary" },
      { name: "plan", mode: "primary" },
    ];
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    const noPick = {
      options: { ...fullOptions, providerOptions: { defaultAgent: "build" } },
    };
    send({ id: "fresh", method: "turn/start", params: turnParams(noPick) });
    await flush();
    expect(fake.lastPrompt?.body).toMatchObject({ agent: "build" });

    const session = fake.sessions.get("ses_1");
    fake.sessions.set("ses_1", { ...session!, agent: "plan" });
    send({
      id: "after-restart",
      method: "turn/start",
      params: turnParams({ ...noPick, clientRequestId: "creq_23456789ae" }),
    });
    await flush();
    expect(fake.lastPrompt?.body).toMatchObject({ agent: "plan" });
  });

  it("pins the composer model on every session.prompt", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        options: {
          ...fullOptions,
          model: "xai/grok-4.6",
          providerOptions: { agent: "build" },
        },
      }),
    });
    await flush();
    expect(fake.lastPrompt?.body).toMatchObject({
      agent: "build",
      model: { providerID: "xai", modelID: "grok-4.6" },
    });
  });

  it("stamps the turn's own prompt as providerCheckpointId, not a later notice", async () => {
    const fake = installFake();
    let promptId = "";
    fake.promptImpl = async (id, body) => {
      promptId = String((body as { messageID?: unknown }).messageID);
      fake.messages.set(id, [
        {
          info: { id: promptId, role: "user" },
          parts: [{ type: "text", text: "hi" }],
        },
        {
          info: {
            id: "a_chk",
            role: "assistant",
            providerID: "opencode",
            modelID: "gpt-4.1",
            tokens: {
              input: 100,
              output: 10,
              reasoning: 0,
              cache: { read: 900, write: 0 },
            },
          },
          parts: [{ type: "text", text: "yo" }],
        },
        {
          info: { id: "u_notice", role: "user" },
          parts: [{ type: "text", text: "[bb system] subagent completed" }],
        },
      ]);
      return {};
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "turn", method: "turn/start", params: turnParams() });
    await flush();
    const deltas = messages.flatMap(
      (message) =>
        ((message.params as { deltas?: Array<Record<string, unknown>> })
          ?.deltas ?? []),
    );
    expect(promptId).toMatch(/^msg_/);
    expect(
      deltas.some(
        (delta) =>
          delta.kind === "turn.boundary" &&
          delta.status === "completed" &&
          delta.providerCheckpointId === promptId,
      ),
    ).toBe(true);
    expect(
      deltas.some(
        (delta) =>
          delta.kind === "contextWindow" &&
          delta.used === 1000 &&
          delta.size === 1_047_576,
      ),
    ).toBe(true);
  });

  it("settles Read/Task rows even if session.idle fires first (ISC-71)", async () => {
    const fake = installFake();
    fake.promptImpl = async (id, body) => {
      fake.messages.set(id, [
        {
          info: { id: body.messageID, role: "user" },
          parts: [{ type: "text", text: "read" }],
        },
        {
          info: { role: "assistant" },
          parts: [
            {
              id: "r1",
              type: "tool",
              tool: "read",
              state: {
                status: "completed",
                input: { filePath: "package.json" },
              },
            },
          ],
        },
        {
          info: { role: "assistant" },
          parts: [
            {
              id: "k1",
              type: "tool",
              tool: "task",
              state: { status: "completed", title: "general" },
            },
          ],
        },
        {
          info: { role: "assistant" },
          parts: [{ id: "t1", type: "text", text: "bb-plugin-opencode" }],
        },
      ]);
      fake.emit({ type: "session.idle", properties: { sessionID: id } });
      return {};
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "turn", method: "turn/start", params: turnParams() });
    await flush();
    const deltas = messages.flatMap(
      (message) =>
        ((message.params as { deltas?: Array<Record<string, unknown>> })
          ?.deltas ?? []),
    );
    expect(
      deltas.some(
        (delta) =>
          delta.kind === "item.open" &&
          (delta.item as { type?: string } | undefined)?.type === "fileRead",
      ),
    ).toBe(true);
    expect(
      deltas.some(
        (delta) =>
          delta.kind === "item.open" &&
          (delta.item as { type?: string } | undefined)?.type === "delegation",
      ),
    ).toBe(true);
    expect(
      deltas.some(
        (delta) =>
          delta.kind === "item.textDelta" &&
          delta.text === "bb-plugin-opencode",
      ),
    ).toBe(true);
  });

  it("keeps persisted assistant messages before late SSE text at idle", async () => {
    const fake = installFake();
    const readMessages = fake.client.sessionMessages.bind(fake.client);
    let settling = false;
    let releaseSettle: (() => void) | undefined;
    let markSettleStarted: (() => void) | undefined;
    const settleStarted = new Promise<void>((resolve) => {
      markSettleStarted = resolve;
    });
    fake.client.sessionMessages = async (id) => {
      if (!settling) return readMessages(id);
      markSettleStarted?.();
      await new Promise<void>((resolve) => {
        releaseSettle = resolve;
      });
      return fake.messages.get(id) ?? [];
    };
    fake.promptImpl = async (id, body) => {
      fake.messages.set(id, [
        {
          info: { id: body.messageID, role: "user" },
          parts: [{ id: "user-text", type: "text", text: "ping" }],
        },
        {
          info: { id: "a1", role: "assistant" },
          parts: [{ id: "goal-text", type: "text", text: "GOAL first" }],
        },
        {
          info: { id: "a2", role: "assistant" },
          parts: [{ id: "final-text", type: "text", text: "final answer" }],
        },
      ]);
      settling = true;
      return {};
    };

    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "turn", method: "turn/start", params: turnParams() });
    await settleStarted;
    messages.length = 0;
    fake.emit({
      type: "session.next.text.delta",
      properties: {
        sessionID: "ses_1",
        textID: "late-final",
        delta: "final answer",
      },
    });
    await Promise.resolve();
    expect(messages).toHaveLength(0);

    releaseSettle?.();
    await flush();
    const text = messages.flatMap(
      (message) =>
        ((message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? [])
          .filter((delta) => delta.kind === "item.textDelta")
          .map((delta) => delta.text),
    );
    expect(text).toEqual(["GOAL first", "final answer"]);
  });

  it("does not create a session when Task starts (ISC-71.1)", async () => {
    const fake = installFake();
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams(),
    });
    await flush();
    const created = getCreateCount();
    await ingestOpenCodeEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "task-1",
          type: "tool",
          tool: "task",
          sessionID: "ses_1",
          state: { status: "running" },
        },
      },
    });
    expect(getCreateCount()).toBe(created);
    expect(fake.calls.create).toBe(1);
  });

  it("nests Task child tools without duplicating child prose", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "task-1",
          callID: "task-call-1",
          type: "tool",
          tool: "task",
          sessionID: "ses_1",
          state: {
            status: "running",
            title: "Task",
            input: { description: "Trace todo event flow" },
            metadata: { sessionID: "ses_child" },
          },
        },
      },
    });
    messages.length = 0;
    await ingestOpenCodeEvent({
      type: "message.part.updated",
      properties: {
        parentID: "ses_1",
        sessionID: "ses_child",
        part: {
          id: "text-1",
          type: "text",
          text: "final child prose",
          sessionID: "ses_child",
        },
      },
    });
    await ingestOpenCodeEvent({
      type: "message.part.delta",
      properties: {
        parentID: "ses_1",
        sessionID: "ses_child",
        part: {
          id: "reasoning-1",
          type: "reasoning-delta",
          text: "private child reasoning",
          sessionID: "ses_child",
        },
      },
    });
    await ingestOpenCodeEvent({
      type: "session.next.text.delta",
      properties: {
        parentID: "ses_1",
        sessionID: "ses_child",
        textID: "next-text-1",
        delta: "next child prose",
      },
    });
    await ingestOpenCodeEvent({
      type: "session.next.reasoning.delta",
      properties: {
        parentID: "ses_1",
        sessionID: "ses_child",
        reasoningID: "next-reasoning-1",
        delta: "next child reasoning",
      },
    });
    expect(
      messages.flatMap(
        (message) =>
          ((message.params as { deltas?: Array<Record<string, unknown>> })
            ?.deltas ?? []),
      ),
    ).toEqual([]);
    await ingestOpenCodeEvent({
      type: "message.part.updated",
      properties: {
        parentID: "ses_1",
        sessionID: "ses_child",
        part: {
          id: "read-1",
          type: "tool",
          tool: "read",
          sessionID: "ses_child",
          state: { status: "running", input: { filePath: "ISA.md" } },
        },
      },
    });
    const deltas = messages.flatMap(
      (message) =>
        ((message.params as { deltas?: Array<Record<string, unknown>> })
          ?.deltas ?? []),
    );
    expect(
      deltas.some(
        (delta) =>
          delta.kind === "turn.open" &&
          delta.providerTurnId === "ses_child" &&
          delta.parentRef === "task-call-1",
      ),
    ).toBe(true);
    expect(
      deltas.some((delta) => {
        const item = delta.item as { type?: string; path?: string } | undefined;
        const key = delta.key as { parentRef?: string } | undefined;
        return (
          delta.kind === "item.open" &&
          item?.type === "fileRead" &&
          item.path === "ISA.md" &&
          key?.parentRef === "task-call-1"
        );
      }),
    ).toBe(true);
  });

  it("does not bound the parent when a child goes idle (ISC-73)", async () => {
    installFake();
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams(),
    });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    messages.length = 0;
    await ingestOpenCodeEvent({
      type: "session.idle",
      properties: { sessionID: "child_1" },
    });
    const boundaries = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<{ kind: string }> })?.deltas ?? []
      ).filter((delta) => delta.kind === "turn.boundary");
    });
    expect(boundaries).toHaveLength(0);
  });

  it("tallies unknown events without failing the turn (ISC-25)", async () => {
    installFake();
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams(),
    });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "mystery.event",
      properties: { sessionID: "ses_1" },
    });
    await ingestOpenCodeEvent({
      type: "session.idle",
      properties: { sessionID: "ses_1" },
    });
    await flush();
    expect(recentUnknownLogLines().join(" ")).toContain("mystery.event");
  });

  it("refetches and does not retry prompt after a failed send (ISC-24, ISC-32)", async () => {
    const fake = installFake();
    fake.promptImpl = async () => {
      throw new Error("busy");
    };
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams(),
    });
    await flush();
    const prompts = fake.calls.prompt;
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    expect(fake.calls.promptAsync).toBe(prompts + 1);
    expect(fake.calls.messages).toBeGreaterThan(0);
  });

  it("adopts without session.create (ISC-42.1)", async () => {
    const fake = installFake();
    fake.sessions.set("existing", { id: "existing", directory: "/tmp/a" });
    fake.messages.set("existing", []);
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        options: { ...fullOptions, providerOptions: { adoptSessionId: "existing" } },
      }),
    });
    await flush();
    expect(fake.calls.create).toBe(0);
    expect(getCreateCount()).toBe(0);
  });

  it("does not interrupt the parent or listed children before prompt acceptance (ISC-19)", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    fake.sessions.set("child_1", {
      id: "child_1",
      directory: "/tmp/a",
      parentID: "ses_1",
    });
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "session.created",
      properties: { sessionID: "child_1", parentID: "ses_1" },
    });
    send({
      id: "stop",
      method: "thread/stop",
      params: {
        threadId: "thr_1",
        providerThreadId: "ses_1",
        intent: "interrupt",
      },
    });
    await flush();
    expect(fake.calls.abort).toBe(0);
    expect(threadDeltas()).toContainEqual(expect.objectContaining({ kind: "provider.warning", summary: "OpenCode stop unconfirmed" }));
    const boundaries = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<{ kind: string; status?: string }> })
          ?.deltas ?? []
      ).filter((delta) => delta.kind === "turn.boundary");
    });
    expect(boundaries.some((delta) => delta.status === "interrupted")).toBe(true);
    // A stopped turn stays revertable at the prompt that opened it.
    const promptId = (fake.lastPrompt?.body as { messageID?: string } | undefined)?.messageID;
    expect(promptId).toMatch(/^msg_/);
    expect(
      boundaries.some(
        (delta) =>
          delta.status === "interrupted" &&
          (delta as { providerCheckpointId?: string }).providerCheckpointId === promptId,
      ),
    ).toBe(true);
  });

  it("isolates child session items from the parent thread (ISC-22)", async () => {
    installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    messages.length = 0;
    await ingestOpenCodeEvent({
      type: "message.part.updated",
      properties: {
        sessionID: "child_1",
        part: { id: "c", type: "text", text: "from-child", sessionID: "child_1" },
      },
    });
    const texts = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<{ kind: string; text?: string }> })
          ?.deltas ?? []
      )
        .filter((delta) => delta.kind === "item.textDelta")
        .map((delta) => delta.text);
    });
    expect(texts).not.toContain("from-child");
  });

  it("polls live session parts when SSE is silent", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    const currentUserId = String(fake.lastPrompt?.body.messageID);
    fake.messages.set("ses_1", [
      {
        info: { id: currentUserId, role: "user" },
        parts: [{ type: "text", text: "go" }],
      },
      {
        info: { id: "a1", role: "assistant" },
        parts: [{ id: "t1", type: "text", text: "SMOKE_OK" }],
      },
    ]);
    messages.length = 0;
    expect(await syncLiveTurnParts("ses_1")).toBe(true);
    const texts = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<{ kind: string; text?: string }> })
          ?.deltas ?? []
      )
        .filter((delta) => delta.kind === "item.textDelta")
        .map((delta) => delta.text);
    });
    expect(texts).toContain("SMOKE_OK");
    expect(await syncLiveTurnParts("ses_1")).toBe(false);
  });

  it("does not repeat V2 text when history wins the race against its first live delta", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_assistant", role: "assistant" }, parts: [
        { id: "msg_assistant:t0", type: "text", text: "hello" },
      ] },
    ]);
    await ingestOpenCodeEvent({ type: "session.next.text.started", properties: {
      sessionID: "ses_1", textID: "msg_assistant:t0",
    } });
    await syncLiveTurnParts("ses_1");
    await ingestOpenCodeEvent({ type: "session.next.text.delta", properties: {
      sessionID: "ses_1", textID: "msg_assistant:t0", delta: "hello",
    } });
    expect(threadDeltas().filter(delta => delta.kind === "item.textDelta").map(delta => delta.text)).toEqual(["hello"]);
  });

  it("keeps V2 text streamed beyond a history snapshot when the catch-up is chunked", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_assistant", role: "assistant" }, parts: [
        { id: "msg_assistant:t0", type: "text", text: "hello" },
      ] },
    ]);
    await ingestOpenCodeEvent({ type: "session.next.text.started", properties: {
      sessionID: "ses_1", textID: "msg_assistant:t0",
    } });
    await syncLiveTurnParts("ses_1");
    for (const delta of ["hel", "lo world"]) await ingestOpenCodeEvent({
      type: "session.next.text.delta", properties: { sessionID: "ses_1", textID: "msg_assistant:t0", delta },
    });
    await ingestOpenCodeEvent({ type: "session.next.text.ended", properties: {
      sessionID: "ses_1", textID: "msg_assistant:t0", text: "hello world",
    } });
    expect(threadDeltas().filter(delta => delta.kind === "item.textDelta").map(delta => delta.text)).toEqual(["hello", " world"]);
  });

  it("preserves a repeated suffix when the live stream did not observe the part start", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_assistant", role: "assistant" }, parts: [
        { id: "msg_assistant:t0", type: "text", text: "hello" },
      ] },
    ]);
    await syncLiveTurnParts("ses_1");
    await ingestOpenCodeEvent({ type: "session.next.text.delta", properties: {
      sessionID: "ses_1", textID: "msg_assistant:t0", delta: "hello",
    } });
    expect(threadDeltas().filter(delta => delta.kind === "item.textDelta").map(delta => delta.text)).toEqual(["hello", "hello"]);
  });

  it("deduplicates history-first text when the live start was queued behind it", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_assistant", role: "assistant" }, parts: [
        { id: "msg_assistant:t0", type: "text", text: "hello" },
      ] },
    ]);
    await syncLiveTurnParts("ses_1");
    await ingestOpenCodeEvent({ type: "session.next.text.started", properties: {
      sessionID: "ses_1", textID: "msg_assistant:t0",
    } });
    await ingestOpenCodeEvent({ type: "session.next.text.delta", properties: {
      sessionID: "ses_1", textID: "msg_assistant:t0", delta: "hello",
    } });
    expect(threadDeltas().filter(delta => delta.kind === "item.textDelta").map(delta => delta.text)).toEqual(["hello"]);
  });

  it("advances the catch-up boundary when history grows before the live delta", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    const part = { id: "msg_assistant:t0", type: "text", text: "hello" };
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_assistant", role: "assistant" }, parts: [part] },
    ]);
    await ingestOpenCodeEvent({ type: "session.next.text.started", properties: {
      sessionID: "ses_1", textID: part.id,
    } });
    await syncLiveTurnParts("ses_1");
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "ses_1", reason: "shutdown" } });
    part.text = "hello world";
    await syncLiveTurnParts("ses_1");
    await ingestOpenCodeEvent({ type: "session.next.text.delta", properties: {
      sessionID: "ses_1", textID: part.id, delta: "hello world",
    } });
    expect(threadDeltas().filter(delta => delta.kind === "item.textDelta").map(delta => delta.text)).toEqual(["hello", " world"]);
  });

  it("keeps new text when a grown snapshot is caught up exactly", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    const part = { id: "msg_assistant:t0", type: "text", text: "hello" };
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_assistant", role: "assistant" }, parts: [part] },
    ]);
    await ingestOpenCodeEvent({ type: "session.next.text.started", properties: { sessionID: "ses_1", textID: part.id } });
    await syncLiveTurnParts("ses_1");
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "ses_1", reason: "shutdown" } });
    part.text = "hello world";
    await syncLiveTurnParts("ses_1");
    for (const delta of ["hello world", " world"]) await ingestOpenCodeEvent({
      type: "session.next.text.delta", properties: { sessionID: "ses_1", textID: part.id, delta },
    });
    expect(threadDeltas().filter(delta => delta.kind === "item.textDelta").map(delta => delta.text)).toEqual(["hello", " world", " world"]);
  });

  it("advances a partial catch-up while a later snapshot is rendered", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    const part = { id: "msg_assistant:t0", type: "text", text: "hello" };
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_assistant", role: "assistant" }, parts: [part] },
    ]);
    await ingestOpenCodeEvent({ type: "session.next.text.started", properties: { sessionID: "ses_1", textID: part.id } });
    await syncLiveTurnParts("ses_1");
    await ingestOpenCodeEvent({ type: "session.next.text.delta", properties: { sessionID: "ses_1", textID: part.id, delta: "hel" } });
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "ses_1", reason: "shutdown" } });
    part.text = "hello world";
    await syncLiveTurnParts("ses_1");
    for (const delta of ["lo world", " world"]) await ingestOpenCodeEvent({
      type: "session.next.text.delta", properties: { sessionID: "ses_1", textID: part.id, delta },
    });
    expect(threadDeltas().filter(delta => delta.kind === "item.textDelta").map(delta => delta.text)).toEqual(["hello", " world", " world"]);
  });

  it("does not remint same-turn text when poll sees a different part id", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "session.next.text.delta",
      properties: {
        sessionID: "ses_1",
        textID: "sse_1",
        delta: "LIVE",
      },
    });
    fake.messages.set("ses_1", [
      {
        info: { id: "u1", role: "user" },
        parts: [{ type: "text", text: "go" }],
      },
      {
        info: { id: "a1", role: "assistant" },
        parts: [{ id: "persist_1", type: "text", text: "LIVE" }],
      },
    ]);
    messages.length = 0;
    expect(await syncLiveTurnParts("ses_1")).toBe(false);
    const texts = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<{ kind: string; text?: string }> })
          ?.deltas ?? []
      )
        .filter((delta) => delta.kind === "item.textDelta")
        .map((delta) => delta.text);
    });
    expect(texts).not.toContain("LIVE");
  });

  it("closes streamed text under its SSE id when persist id differs", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "session.next.text.delta",
      properties: {
        sessionID: "ses_1",
        textID: "sse_1",
        delta: "LIVE",
      },
    });
    messages.length = 0;
    await ingestOpenCodeEvent({
      type: "message.part.updated",
      properties: {
        sessionID: "ses_1",
        part: { id: "persist_1", type: "text", text: "LIVE" },
      },
    });
    await ingestOpenCodeEvent({
      type: "session.idle",
      properties: { sessionID: "ses_1" },
    });
    await flush();
    const kinds = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<{ kind: string; text?: string; key?: { channel?: string; providerItemId?: string }; item?: { text?: string } }> })
          ?.deltas ?? []
      )
        .filter(
          (delta) =>
            delta.kind === "item.textDelta" || delta.kind === "item.close" || delta.kind === "item.textClose",
        )
        .map((delta) => `${delta.kind}:${delta.key?.providerItemId ?? delta.key?.channel ?? ""}:${delta.item?.text ?? delta.text ?? ""}`);
    });
    expect(kinds.some((row) => row.includes("persist_1"))).toBe(false);
    expect(kinds.filter((row) => row === "item.close:assistant:0:LIVE")).toHaveLength(1);
  });

  it("closes message.part text-delta when persist id differs", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "message.part.delta",
      properties: {
        sessionID: "ses_1",
        part: { id: "sse_1", type: "text-delta" },
        delta: "LIVE",
      },
    });
    fake.messages.set("ses_1", [
      {
        info: { id: "u1", role: "user" },
        parts: [{ type: "text", text: "go" }],
      },
      {
        info: { id: "a1", role: "assistant" },
        parts: [{ id: "persist_1", type: "text", text: "LIVE" }],
      },
    ]);
    messages.length = 0;
    await ingestOpenCodeEvent({
      type: "message.part.updated",
      properties: {
        sessionID: "ses_1",
        part: { id: "persist_1", type: "text", text: "LIVE" },
      },
    });
    await ingestOpenCodeEvent({
      type: "session.idle",
      properties: { sessionID: "ses_1" },
    });
    await flush();
    const closes = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<{ kind: string; key?: { channel?: string; providerItemId?: string }; item?: { text?: string } }> })
          ?.deltas ?? []
      )
        .filter((delta) => delta.kind === "item.close" || delta.kind === "item.textClose")
        .map((delta) => delta.key?.providerItemId ?? delta.key?.channel);
    });
    expect(closes).toEqual(["assistant:0"]);
  });

  it("does not remint FIRST after an empty text.ended", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    messages.length = 0;
    await ingestOpenCodeEvent({
      type: "session.next.text.delta",
      properties: { sessionID: "ses_1", textID: "sse_1", delta: "FIRST" },
    });
    await ingestOpenCodeEvent({
      type: "session.next.text.ended",
      properties: { sessionID: "ses_1", textID: "sse_1", text: "" },
    });
    fake.messages.set("ses_1", [
      {
        info: { id: "u1", role: "user" },
        parts: [{ type: "text", text: "go" }],
      },
      {
        info: { id: "a1", role: "assistant" },
        parts: [{ id: "persist_1", type: "text", text: "FIRST" }],
      },
    ]);
    await ingestOpenCodeEvent({
      type: "message.part.updated",
      properties: {
        sessionID: "ses_1",
        part: { id: "persist_1", type: "text", text: "FIRST" },
      },
    });
    await ingestOpenCodeEvent({
      type: "session.idle",
      properties: { sessionID: "ses_1" },
    });
    await flush();
    const closes = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<{ kind: string; text?: string; key?: { channel?: string; providerItemId?: string }; item?: { text?: string } }> })
          ?.deltas ?? []
      )
        .filter((delta) => delta.kind === "item.close" || delta.kind === "item.textClose")
        .map((delta) => `${delta.key?.providerItemId ?? delta.key?.channel}:${delta.item?.text ?? delta.text ?? ""}`);
    });
    expect(closes).toEqual(["assistant:0:FIRST"]);
  });

  it("does not close ended streamed text again at idle", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    messages.length = 0;
    await ingestOpenCodeEvent({
      type: "session.next.text.delta",
      properties: { sessionID: "ses_1", textID: "sse_1", delta: "LIVE" },
    });
    await ingestOpenCodeEvent({
      type: "session.next.text.ended",
      properties: { sessionID: "ses_1", textID: "sse_1", text: "LIVE" },
    });
    fake.messages.set("ses_1", [
      {
        info: { id: "u1", role: "user" },
        parts: [{ type: "text", text: "go" }],
      },
      {
        info: { id: "a1", role: "assistant" },
        parts: [{ id: "persist_1", type: "text", text: "LIVE" }],
      },
    ]);
    await ingestOpenCodeEvent({
      type: "message.part.updated",
      properties: {
        sessionID: "ses_1",
        part: { id: "persist_1", type: "text", text: "LIVE" },
      },
    });
    await ingestOpenCodeEvent({
      type: "session.idle",
      properties: { sessionID: "ses_1" },
    });
    await flush();
    const closes = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<{ kind: string; key?: { channel?: string; providerItemId?: string }; item?: { text?: string } }> })
          ?.deltas ?? []
      )
        .filter((delta) => delta.kind === "item.close" || delta.kind === "item.textClose")
        .map((delta) => delta.key?.providerItemId ?? delta.key?.channel);
    });
    expect(closes).toEqual(["assistant:0"]);
  });

  it("closes a 3-message turn on streamed ids when only FIRST lacks ended", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    messages.length = 0;
    await ingestOpenCodeEvent({
      type: "session.next.text.delta",
      properties: { sessionID: "ses_1", textID: "sse_first", delta: "FIRST" },
    });
    await ingestOpenCodeEvent({
      type: "session.next.text.delta",
      properties: { sessionID: "ses_1", textID: "sse_mid", delta: "MIDDLE" },
    });
    await ingestOpenCodeEvent({
      type: "session.next.text.ended",
      properties: { sessionID: "ses_1", textID: "sse_mid", text: "MIDDLE" },
    });
    await ingestOpenCodeEvent({
      type: "session.next.text.delta",
      properties: { sessionID: "ses_1", textID: "sse_final", delta: "FINAL" },
    });
    await ingestOpenCodeEvent({
      type: "session.next.text.ended",
      properties: { sessionID: "ses_1", textID: "sse_final", text: "FINAL" },
    });
    fake.messages.set("ses_1", [
      {
        info: { id: "u1", role: "user" },
        parts: [{ type: "text", text: "go" }],
      },
      {
        info: { id: "a1", role: "assistant" },
        parts: [{ id: "persist_first", type: "text", text: "FIRST" }],
      },
      {
        info: { id: "a2", role: "assistant" },
        parts: [{ id: "persist_mid", type: "text", text: "MIDDLE" }],
      },
      {
        info: { id: "a3", role: "assistant" },
        parts: [{ id: "persist_final", type: "text", text: "FINAL" }],
      },
    ]);
    for (const [id, text] of [
      ["persist_first", "FIRST"],
      ["persist_mid", "MIDDLE"],
      ["persist_final", "FINAL"],
    ] as const) {
      await ingestOpenCodeEvent({
        type: "message.part.updated",
        properties: {
          sessionID: "ses_1",
          part: { id, type: "text", text },
        },
      });
    }
    await ingestOpenCodeEvent({
      type: "session.idle",
      properties: { sessionID: "ses_1" },
    });
    await flush();
    const closes = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<{ kind: string; text?: string; key?: { channel?: string; providerItemId?: string }; item?: { text?: string } }> })
          ?.deltas ?? []
      )
        .filter((delta) => delta.kind === "item.close" || delta.kind === "item.textClose")
        .map((delta) => `${delta.key?.providerItemId ?? delta.key?.channel}:${delta.item?.text ?? delta.text ?? ""}`);
    });
    expect(closes.filter((row) => row.includes("persist_"))).toEqual([]);
    expect(closes.filter((row) => row.startsWith("assistant:0:"))).toEqual([
      "assistant:0:FIRST",
    ]);
    expect(closes.filter((row) => row.startsWith("assistant:1:"))).toEqual([
      "assistant:1:MIDDLE",
    ]);
    expect(closes.filter((row) => row.startsWith("assistant:2:"))).toEqual([
      "assistant:2:FINAL",
    ]);
  });

  it("closes a streamed text bubble before the next item opens", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    messages.length = 0;
    await ingestOpenCodeEvent({
      type: "session.next.text.delta",
      properties: { sessionID: "ses_1", textID: "sse_first", delta: "FIRST" },
    });
    await ingestOpenCodeEvent({
      type: "session.next.tool.called",
      properties: {
        sessionID: "ses_1",
        callID: "call_1",
        tool: "read",
        input: { filePath: "package.json" },
      },
    });
    await ingestOpenCodeEvent({
      type: "session.next.text.delta",
      properties: { sessionID: "ses_1", textID: "sse_mid", delta: "MIDDLE" },
    });
    await flush();
    const timeline = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as {
          deltas?: Array<{ kind: string; key?: { channel?: string; providerItemId?: string }; item?: { text?: string } }>;
        })?.deltas ?? []
      ).map((delta) => `${delta.kind}:${delta.key?.providerItemId ?? delta.key?.channel ?? "item"}`);
    });
    const first = timeline.indexOf("item.close:assistant:0");
    const tool = timeline.findIndex(
      (row) => row.startsWith("item.open:") && !row.includes("assistant:"),
    );
    expect(first).toBeGreaterThanOrEqual(0);
    expect(tool).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(tool);
  });

  it("closes FIRST on its opened id when the tool starts first", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "session.next.tool.called",
      properties: {
        sessionID: "ses_1",
        callID: "call_1",
        tool: "read",
        input: { filePath: "package.json" },
      },
    });
    await ingestOpenCodeEvent({
      type: "session.next.text.delta",
      properties: { sessionID: "ses_1", textID: "sse_first", delta: "FIRST" },
    });
    fake.messages.set("ses_1", [
      {
        info: { id: "u1", role: "user" },
        parts: [{ type: "text", text: "go" }],
      },
      {
        info: { id: "a1", role: "assistant" },
        parts: [
          { id: "persist_1", type: "text", text: "FIRST" },
          { id: "persist_2", type: "text", text: "MIDDLE" },
        ],
      },
    ]);
    await ingestOpenCodeEvent({
      type: "session.next.text.delta",
      properties: { sessionID: "ses_1", textID: "sse_mid", delta: "MIDDLE" },
    });
    await ingestOpenCodeEvent({
      type: "session.idle",
      properties: { sessionID: "ses_1" },
    });
    await flush();
    const closes = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (
          message.params as {
            deltas?: Array<{
              kind: string;
              key?: { providerItemId?: string };
              item?: { text?: string };
            }>;
          }
        )?.deltas ?? []
      )
        .filter(
          (delta) =>
            delta.kind === "item.close" &&
            String(delta.key?.providerItemId ?? "").startsWith("assistant:"),
        )
        .map((delta) => `${delta.key?.providerItemId}:${delta.item?.text ?? ""}`);
    });
    expect(closes.sort()).toEqual(["assistant:0:FIRST", "assistant:1:MIDDLE"]);
  });

  it("moves resumed chunked text to a fresh item after interleaving", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    messages.length = 0;

    const chunk = (textID: string, delta: string) =>
      ingestOpenCodeEvent({
        type: "session.next.text.delta",
        properties: { sessionID: "ses_1", textID, delta },
      });
    const foreign = (reasoningID: string) =>
      ingestOpenCodeEvent({
        type: "session.next.reasoning.delta",
        properties: { sessionID: "ses_1", reasoningID, delta: "thinking" },
      });

    // FIRST streams in chunks, a foreign item opens mid-stream, then FIRST resumes.
    await chunk("sse_first", "FIR");
    await chunk("sse_first", "S");
    await foreign("r1");
    await chunk("sse_first", "T");
    await chunk("sse_mid", "MIDDLE");
    await ingestOpenCodeEvent({
      type: "session.next.text.ended",
      properties: { sessionID: "ses_1", textID: "sse_mid", text: "MIDDLE" },
    });
    await flush();

    const timeline = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as {
          deltas?: Array<{ kind: string; text?: string; key?: { channel?: string } }>;
        })?.deltas ?? []
      ).map((delta) => {
        const key = delta.key as { providerItemId?: string; channel?: string };
        const id = key?.providerItemId ?? key?.channel ?? "?";
        return `${delta.kind}:${id}:${delta.text ?? ""}`;
      });
    });

    expect(timeline).toEqual([
      "item.open:assistant:0:",
      "item.textDelta:assistant:0:FIR",
      "item.textDelta:assistant:0:S",
      "item.close:assistant:0:",
      "item.textDelta:reasoning:r1:thinking",
      "item.open:assistant:1:",
      "item.textDelta:assistant:1:T",
      "item.close:assistant:1:",
      "item.open:assistant:2:",
      "item.textDelta:assistant:2:MIDDLE",
      "item.close:assistant:2:",
    ]);
  });

  it("does not remint prior-turn text on a follow-up poll", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    const firstUserId = String(fake.lastPrompt?.body.messageID);
    fake.messages.set("ses_1", [
      {
        info: { id: firstUserId, role: "user" },
        parts: [{ type: "text", text: "go" }],
      },
      {
        info: { id: "a1", role: "assistant" },
        parts: [{ id: "t1", type: "text", text: "OLD_ANSWER" }],
      },
    ]);
    expect(await syncLiveTurnParts("ses_1")).toBe(true);
    await ingestOpenCodeEvent({
      type: "session.idle",
      properties: { sessionID: "ses_1" },
    });
    await flush();
    send({
      id: "turn2",
      method: "turn/start",
      params: turnParams({
        clientRequestId: "req_2",
        input: [{ type: "text", text: "again", mentions: [] }],
      }),
    });
    await flush();
    const secondUserId = String(fake.lastPrompt?.body.messageID);
    expect(messages.find(message => message.id === "turn2")).toMatchObject({ result: {} });
    expect(secondUserId).not.toBe(firstUserId);
    messages.length = 0;
    expect(await syncLiveTurnParts("ses_1")).toBe(false);
    const stale = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<{ kind: string; text?: string }> })
          ?.deltas ?? []
      )
        .filter((delta) => delta.kind === "item.textDelta")
        .map((delta) => delta.text);
    });
    expect(stale).not.toContain("OLD_ANSWER");
    fake.messages.set("ses_1", [
      {
        info: { id: firstUserId, role: "user" },
        parts: [{ type: "text", text: "go" }],
      },
      {
        info: { id: "a1", role: "assistant" },
        parts: [{ id: "t1", type: "text", text: "OLD_ANSWER" }],
      },
      {
        info: { id: secondUserId, role: "user" },
        parts: [{ type: "text", text: "again" }],
      },
      {
        info: { id: "a2", role: "assistant" },
        parts: [{ id: "t2", type: "text", text: "NEW_ANSWER" }],
      },
    ]);
    expect(await syncLiveTurnParts("ses_1")).toBe(true);
    const next = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<{ kind: string; text?: string }> })
          ?.deltas ?? []
      )
        .filter((delta) => delta.kind === "item.textDelta")
        .map((delta) => delta.text);
    });
    expect(next).toContain("NEW_ANSWER");
    expect(next).not.toContain("OLD_ANSWER");
  });

  it("does not replay a 5,000-message old tool-heavy turn when bounded history omits its user", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    const oldHistory = [
      {
        info: { id: "old-user", role: "user" },
        parts: [{ type: "text", text: "old prompt" }],
      },
      ...Array.from({ length: 5_000 }, (_, index) => ({
        info: { id: `old-assistant-${index}`, role: "assistant" },
        parts: [
          {
            id: `old-tool-${index}`,
            type: "tool",
            tool: "bash",
            state: { status: "completed", output: `OLD_${index}` },
          },
        ],
      })),
    ];
    fake.messages.set("ses_1", oldHistory);
    fake.client.sessionMessages = async (id, limit) => {
      const history = fake.messages.get(id) ?? [];
      return limit ? history.slice(-limit) : history;
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "new prompt", mentions: [] }] }),
    });
    await flush();

    messages.length = 0;
    expect(await syncLiveTurnParts("ses_1")).toBe(false);
    expect(messages).toEqual([]);

    await ingestOpenCodeEvent({
      type: "session.idle",
      properties: { sessionID: "ses_1" },
    });
    expect(JSON.stringify(messages)).not.toContain("OLD_");

    // Start another turn to prove the exact boundary resumes reconciliation
    // as soon as it appears in the bounded tail.
    send({
      id: "turn2",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "new prompt", mentions: [] }] }),
    });
    await flush();
    const currentUserId = String(fake.lastPrompt?.body.messageID);
    expect(messages.find(message => message.id === "turn2")).toMatchObject({ result: {} });
    expect(fake.calls.promptAsync).toBe(2);
    fake.messages.set("ses_1", [
      ...oldHistory,
      {
        info: { id: currentUserId, role: "user" },
        parts: [{ type: "text", text: "new prompt" }],
      },
      {
        info: { id: "current-assistant", role: "assistant" },
        parts: [{ id: "current-text", type: "text", text: "CURRENT" }],
      },
    ]);
    expect(await syncLiveTurnParts("ses_1")).toBe(true);
    const text = messages.flatMap((message) =>
      message.method === "thread/delta"
        ? ((message.params as { deltas?: Array<{ kind: string; text?: string }> })
            .deltas ?? []).flatMap((delta) => delta.text ?? [])
        : [],
    );
    expect(text).toContain("CURRENT");
    expect(text.some((value) => value.startsWith("OLD_"))).toBe(false);
  });

  it("bounds live reconciliation and turn settlement history reads", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "turn", method: "turn/start", params: turnParams() });
    await flush();
    const currentUserId = String(fake.lastPrompt?.body.messageID);
    fake.messages.set("ses_1", [
      {
        info: { id: currentUserId, role: "user" },
        parts: [{ type: "text", text: "go" }],
      },
      {
        info: { id: "current-assistant", role: "assistant" },
        parts: [{ id: "current-text", type: "text", text: "DONE" }],
      },
    ]);

    await syncLiveTurnParts("ses_1");
    await ingestOpenCodeEvent({
      type: "session.idle",
      properties: { sessionID: "ses_1" },
    });

    const reads = fake.calls.messageReads.filter((read) => read.id === "ses_1");
    expect(reads.some((read) => read.limit === 150)).toBe(true);
    expect(reads.every((read) => read.limit !== undefined)).toBe(true);
  });

  it("still polls current-turn text if the last-user snapshot fails", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    const inner = fake.client.sessionMessages.bind(fake.client);
    let failSeed = true;
    fake.client.sessionMessages = async (id) => {
      if (failSeed) {
        failSeed = false;
        throw new Error("snapshot down");
      }
      return inner(id);
    };
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    const currentUserId = String(fake.lastPrompt?.body.messageID);
    fake.messages.set("ses_1", [
      {
        info: { id: currentUserId, role: "user" },
        parts: [{ type: "text", text: "go" }],
      },
      {
        info: { id: "a1", role: "assistant" },
        parts: [{ id: "t1", type: "text", text: "SMOKE_OK" }],
      },
    ]);
    messages.length = 0;
    expect(await syncLiveTurnParts("ses_1")).toBe(true);
    const texts = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<{ kind: string; text?: string }> })
          ?.deltas ?? []
      )
        .filter((delta) => delta.kind === "item.textDelta")
        .map((delta) => delta.text);
    });
    expect(texts).toContain("SMOKE_OK");
  });

  it("recovers a title when OpenCode ensureTitle never lands", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    fake.messages.set("ses_1", [
      {
        info: { role: "user", agent: "build" },
        parts: [{ type: "text", text: "What's good" }],
      },
    ]);
    messages.length = 0;
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        input: [{ type: "text", text: "What's good", mentions: [] }],
      }),
    });
    await flush();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(fake.sessions.get("ses_1")?.title).toBe("Casual greeting");
    expect(fake.calls.update.some((call) => call.title === "Casual greeting")).toBe(
      true,
    );
    expect(fake.calls.messageReads.some((read) => read.limit === 50)).toBe(true);
    expect(
      messages.some((message) => {
        const deltas = (message.params as { deltas?: Array<{ kind: string; name?: string }> })
          ?.deltas;
        return deltas?.some(
          (delta) => delta.kind === "thread.name" && delta.name === "Casual greeting",
        );
      }),
    ).toBe(true);
  });

  it("does not stamp OpenCode placeholder titles onto BB", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    const session = fake.sessions.get("ses_1");
    if (session) session.title = "New session - 2026-07-06T22:33:57.776Z";
    messages.length = 0;
    expect(await syncSessionTitle("ses_1")).toBe(false);
    expect(
      messages.some((message) => {
        const deltas = (message.params as { deltas?: Array<{ kind: string }> })
          ?.deltas;
        return deltas?.some((delta) => delta.kind === "thread.name");
      }),
    ).toBe(false);
  });

  it("updates the BB title when OpenCode title changes without SSE (ISC-12)", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    const session = fake.sessions.get("ses_1");
    if (session) session.title = "Polled title";
    messages.length = 0;
    await syncSessionTitle("ses_1");
    expect(
      messages.some((message) => {
        const deltas = (message.params as { deltas?: Array<{ kind: string; name?: string }> })
          ?.deltas;
        return deltas?.some(
          (delta) => delta.kind === "thread.name" && delta.name === "Polled title",
        );
      }),
    ).toBe(true);
  });

  it("tracks revert cursor changes without replaying duplicate history", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    fake.messages.set("ses_1", [
      {
        info: { id: "u1", role: "user" },
        parts: [{ type: "text", text: "sup" }],
      },
      {
        info: { id: "a1", role: "assistant" },
        parts: [{ type: "text", text: "hey" }],
      },
    ]);
    const session = fake.sessions.get("ses_1");
    if (session) session.revert = { messageID: "u1" };
    messages.length = 0;
    expect(await syncSessionRevert("ses_1")).toBe(true);
    expect(messages).toEqual([]);
    expect(await syncSessionRevert("ses_1")).toBe(false);
  });

  it("hydrates the BB timeline after revert (ISC-30)", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    fake.messages.set("ses_1", [
      {
        info: { id: "m1", role: "assistant" },
        parts: [{ id: "t1", type: "text", text: "after-revert" }],
      },
    ]);
    messages.length = 0;
    expect(await hydrateBoundSession("ses_1")).toBe(true);
    expect(
      messages.some((message) => {
        const deltas = (message.params as { deltas?: Array<{ kind: string }> })?.deltas;
        return deltas?.some((delta) => delta.kind === "session.reset");
      }),
    ).toBe(true);
  });

  it("ignores session.updated placeholder titles until ensureTitle lands", async () => {
    installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    messages.length = 0;
    await ingestOpenCodeEvent({
      type: "session.updated",
      properties: {
        sessionID: "ses_1",
        title: "New session - 2026-07-06T22:33:57.776Z",
      },
    });
    expect(
      messages.some((message) => {
        const deltas = (message.params as { deltas?: Array<{ kind: string }> })
          ?.deltas;
        return deltas?.some((delta) => delta.kind === "thread.name");
      }),
    ).toBe(false);
    await ingestOpenCodeEvent({
      type: "session.updated",
      properties: { sessionID: "ses_1", title: "Ask a yes or no question" },
    });
    expect(
      messages.some((message) => {
        const deltas = (message.params as { deltas?: Array<{ kind: string; name?: string }> })
          ?.deltas;
        return deltas?.some(
          (delta) =>
            delta.kind === "thread.name" && delta.name === "Ask a yes or no question",
        );
      }),
    ).toBe(true);
  });

  it("updates the BB title from session.updated (ISC-12)", async () => {
    installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    messages.length = 0;
    await ingestOpenCodeEvent({
      type: "session.updated",
      properties: { sessionID: "ses_1", title: "Renamed live" },
    });
    expect(
      messages.some((message) => {
        const deltas = (message.params as { deltas?: Array<{ kind: string; name?: string }> })
          ?.deltas;
        return deltas?.some(
          (delta) => delta.kind === "thread.name" && delta.name === "Renamed live",
        );
      }),
    ).toBe(true);
  });

  it("keeps live turns when the event stream drops but serve is healthy", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    messages.length = 0;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    expect(
      messages.some((message) => {
        const deltas = (message.params as { deltas?: Array<{ kind: string; status?: string }> })
          ?.deltas;
        return deltas?.some(
          (delta) => delta.kind === "turn.boundary" && delta.status === "failed",
        );
      }),
    ).toBe(false);
  });

  it("ends the local wait immediately when Stop is requested offline, without aborting on reconnect", async () => {
    const { fake, attach } = await startReconnectFixture();
    attach.mockRejectedValue(new Error("unavailable"));
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    messages.length = 0;
    send({ id: "stop", method: "thread/stop", params: {
      threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt",
    } });

    expect(messages).toContainEqual(expect.objectContaining({ id: "stop", result: {} }));
    expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "interrupted" })]);
    expect(threadDeltas()).toContainEqual(expect.objectContaining({
      kind: "provider.warning",
      details: expect.stringMatching(/(cannot|could not|unconfirmed).*(stop|stopped)|stop.*(cannot|could not|unconfirmed)/i),
    }));
    expect(fake.calls.abort).toBe(0);

    attach.mockResolvedValue({ url: fake.client.url, pid: 1, port: 9 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fake.calls.abort).toBe(0);
    expect(fake.calls.promptAsync).toBe(1);
    expect(turnBoundaries()).toHaveLength(1);
  });

  it("keeps Stop in effect across repeated requests and a newer execution in the same session", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    send({ id: "stop-one", method: "thread/stop", params: {
      threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt",
    } });
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "newer", role: "user" }, parts: [] },
    ]);
    fake.runningIds.add("ses_1");
    await vi.advanceTimersByTimeAsync(250);
    send({ id: "stop-two", method: "thread/stop", params: {
      threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt",
    } });
    send({ id: "retry", method: "turn/start", params: turnParams({ clientRequestId: "retry" }) });
    await vi.advanceTimersByTimeAsync(30_000);

    expect(messages).toContainEqual(expect.objectContaining({ id: "stop-two", result: {} }));
    expect(messages).toContainEqual(expect.objectContaining({ id: "retry", error: expect.objectContaining({ message: expect.stringMatching(/stop.*unconfirmed/i) }) }));
    expect(fake.calls.abort).toBe(0);
    expect(fake.calls.promptAsync).toBe(1);
    expect(turnBoundaries()).toHaveLength(1);
  });

  it("interrupts an accepted online turn once and allows the next prompt", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const params = { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" };
    send({ id: "stop", method: "thread/stop", params });
    send({ id: "duplicate", method: "thread/stop", params });
    expect(fake.calls.abort).toBe(1);
    expect(fake.lastAbort?.id).toBe("ses_1");
    await flush();
    expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "interrupted" })]);
    expect(threadDeltas().some(delta => delta.summary === "OpenCode stop unconfirmed")).toBe(false);
    send({ id: "next", method: "turn/start", params: turnParams({ clientRequestId: "next" }) });
    await flush();
    expect(fake.calls.promptAsync).toBe(2);
  });

  it("immediately stops identifiable live Task children of an accepted turn without replaying Stop", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const aborted: string[] = [];
    fake.abortImpl = async id => { aborted.push(id); return true; };
    await ingestOpenCodeEvent({ type: "session.created", properties: { sessionID: "child_live", parentID: "ses_1" } });
    await ingestOpenCodeEvent({ type: "session.created", properties: { sessionID: "child_done", parentID: "ses_1" } });
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "child_done", parentID: "ses_1" } });
    await ingestOpenCodeEvent({ type: "session.created", properties: { sessionID: "unrelated", parentID: "ses_other" } });
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    expect(aborted).toEqual(["ses_1", "child_live"]);
    await flush();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await flush();
    expect(aborted).toEqual(["ses_1", "child_live"]);
    expect(fake.calls.promptAsync).toBe(1);
    expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "interrupted" })]);
  });

  it("does not stop a Task child whose terminal arrived before its history projection", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const aborted: string[] = [];
    fake.abortImpl = async id => { aborted.push(id); return true; };
    await ingestOpenCodeEvent({ type: "session.created", properties: { sessionID: "child", parentID: "ses_1" } });
    await ingestOpenCodeEvent({ type: "session.recovery.terminal", properties: { sessionID: "child", eventId: "evt_done", outcome: "succeeded" } });
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    expect(aborted).toEqual(["ses_1"]);
    await flush();
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("does not replay a failed online interrupt after reconnect", async () => {
    const { fake } = await startReconnectFixture();
    fake.abortImpl = async () => { throw new Error("transport disconnected"); };
    send({ id: "stop", method: "thread/stop", params: {
      threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt",
    } });

    expect(messages).toContainEqual(expect.objectContaining({ id: "stop", result: {} }));
    expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "interrupted" })]);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(threadDeltas()).toContainEqual(expect.objectContaining({ kind: "provider.warning", summary: expect.stringMatching(/stop.*unconfirmed/i) }));
    expect(fake.calls.abort).toBe(1);
  });

  it("keeps Stop unconfirmed when an interrupted=false result or unrelated terminal appears", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "later-user", role: "user" }, parts: [] },
      { info: { id: "msg_other", role: "idle", outcome: "interrupted" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.inbox.delivered", data: { inboxID: "later-user" } },
      { id: "evt_other", type: "session.execution.interrupted", data: { reason: "user" } },
    ] });
    await vi.advanceTimersByTimeAsync(2500);
    send({ id: "retry", method: "turn/start", params: turnParams({ clientRequestId: "retry" }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toContainEqual(expect.objectContaining({ id: "retry", error: expect.objectContaining({ message: expect.stringMatching(/stop.*unconfirmed/i) }) }));
    expect(fake.calls.abort).toBe(0);
    expect(fake.calls.promptAsync).toBe(1);
    expect(turnBoundaries()).toHaveLength(1);
  });

  it("resolves a stopped wait only from the matching terminal, then permits a later turn", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_original", role: "idle", outcome: "succeeded" }, parts: [] },
      { info: { id: "later-user", role: "user" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { id: "evt_original", type: "session.execution.succeeded" },
      { type: "session.inbox.delivered", data: { inboxID: "later-user" } },
    ] });
    await vi.advanceTimersByTimeAsync(1000);
    expect(threadDeltas()).toContainEqual(expect.objectContaining({ kind: "provider.warning", summary: expect.stringMatching(/completed.*stop/i) }));
    expect(turnBoundaries()).toHaveLength(1);
    send({ id: "next", method: "turn/start", params: turnParams({ clientRequestId: "next" }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toContainEqual(expect.objectContaining({ id: "next", result: {} }));
    expect(fake.calls.promptAsync).toBe(2);
    expect(fake.calls.abort).toBe(0);
  });

  it("does not report a matching shutdown interruption as a confirmed stop", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { id: "evt_shutdown", type: "session.execution.interrupted", data: { reason: "shutdown" } },
      { type: "session.execution.started" },
    ] });
    await vi.advanceTimersByTimeAsync(2500);
    send({ id: "retry", method: "turn/start", params: turnParams({ clientRequestId: "retry" }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toContainEqual(expect.objectContaining({ id: "retry", error: expect.objectContaining({ message: expect.stringMatching(/stop.*unconfirmed/i) }) }));
    expect(threadDeltas().some(delta => /interruption confirmed/i.test(String(delta.summary)))).toBe(false);
    expect(fake.calls.abort).toBe(0);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("does not confirm a terminal from a different execution during a native restart", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { id: "evt_shutdown", type: "session.execution.interrupted", data: { reason: "shutdown" } },
      { type: "session.execution.started" },
      { id: "evt_resumed", type: "session.execution.succeeded" },
    ] });
    await vi.advanceTimersByTimeAsync(2500);
    send({ id: "retry", method: "turn/start", params: turnParams({ clientRequestId: "retry" }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toContainEqual(expect.objectContaining({ id: "retry", error: expect.objectContaining({ message: expect.stringMatching(/stop.*unconfirmed/i) }) }));
    expect(fake.calls.abort).toBe(0);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("keeps Stop effective while a late failure of the original submission settles", async () => {
    const fake = installFake();
    let rejectPrompt!: (error: Error) => void;
    fake.promptImpl = () => new Promise((_resolve, reject) => { rejectPrompt = reject; });
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    rejectPrompt(Object.assign(new Error("rejected"), { status: 400 }));
    await flush();
    send({ id: "next", method: "turn/start", params: turnParams({ clientRequestId: "next" }) });
    await flush();
    expect(messages).toContainEqual(expect.objectContaining({ id: "next", error: expect.objectContaining({ message: expect.stringMatching(/stop.*unconfirmed/i) }) }));
    expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "interrupted", providerCheckpointId: inputId })]);
    expect(fake.calls.promptAsync).toBe(1);
    expect(fake.calls.abort).toBe(0);
  });

  it("suppresses a late question or permission from an unconfirmed stopped session", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    messages.length = 0;
    await ingestOpenCodeEvent({ type: "question.v2.asked", properties: {
      id: "late-question", sessionID: "ses_1",
      questions: [{ question: "Continue?", options: [{ label: "Yes" }] }],
    } });
    await ingestOpenCodeEvent({ type: "permission.asked", properties: {
      id: "late-permission", sessionID: "ses_1", permission: "bash", patterns: ["*"],
    } });
    expect(messages.some(message => message.method === "interaction/request")).toBe(false);
    expect(fake.calls.questionReject).toHaveLength(0);
    expect(fake.calls.reply).toHaveLength(0);
  });

  it("discards unanswered and already queued interaction responses on Stop", async () => {
    const fake = installFake();
    const reply = vi.fn(async () => undefined);
    fake.client.replyQuestion = reply;
    await startLiveTurn(fake);
    await ingestOpenCodeEvent({ type: "question.v2.asked", properties: {
      id: "pending-question", sessionID: "ses_1",
      questions: [{ question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] }],
    } });
    expect(messages.some(message => message.method === "interaction/request")).toBe(true);
    vi.useFakeTimers();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    send({ id: "oc-q-pending-question", result: { kind: "user_answer", answers: { "pending-question:q1": { selected: ["Yes"] } } } });
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    await vi.advanceTimersByTimeAsync(5000);
    expect(reply).not.toHaveBeenCalled();
    expect(fake.calls.questionReject).toHaveLength(0);
  });

  it("rejects Stop for a different provider session without touching either turn", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    send({ id: "wrong-stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_other", intent: "interrupt" } });
    await flush();
    expect(messages).toContainEqual(expect.objectContaining({ id: "wrong-stop", error: expect.anything() }));
    expect(fake.calls.abort).toBe(0);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("does not interrupt a session when Stop arrives after its turn has settled", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(turnBoundaries()).toHaveLength(1);
    send({ id: "late-stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    await flush();
    expect(messages).toContainEqual(expect.objectContaining({ id: "late-stop", result: {} }));
    expect(fake.calls.abort).toBe(0);
    expect(turnBoundaries()).toHaveLength(1);
  });

  it("does not reject late questions from a stopped turn's child session", async () => {
    const fake = installFake();
    fake.abortImpl = async () => false;
    await startLiveTurn(fake);
    fake.sessions.set("child_1", { id: "child_1", parentID: "ses_1", directory: "/tmp/a" });
    await ingestOpenCodeEvent({ type: "session.created", properties: { sessionID: "child_1", parentID: "ses_1" } });
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    await ingestOpenCodeEvent({ type: "question.v2.asked", properties: {
      id: "child-question", sessionID: "child_1",
      questions: [{ question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }],
    } });
    expect(fake.calls.questionReject).toHaveLength(0);
    expect(fake.calls.abort).toBe(2);
  });

  it("keeps Stop unconfirmed when the original input is found only in truncated history", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { id: "evt_other", type: "session.execution.succeeded" },
    ] });
    fake.client.sessionMessages = async () => [
      { info: { id: "unrelated", role: "user" }, parts: [] },
      { info: { id: "msg_other", role: "idle", outcome: "succeeded" }, parts: [] },
    ];
    await vi.advanceTimersByTimeAsync(2500);
    send({ id: "retry", method: "turn/start", params: turnParams({ clientRequestId: "retry" }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toContainEqual(expect.objectContaining({ id: "retry", error: expect.objectContaining({ message: expect.stringMatching(/stop.*unconfirmed/i) }) }));
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("does not auto-approve a child permission while its parent stop is unconfirmed", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    fake.sessions.set("child_1", { id: "child_1", parentID: "ses_1", directory: "/tmp/a" });
    await ingestOpenCodeEvent({ type: "session.created", properties: { sessionID: "child_1", parentID: "ses_1" } });
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    await ingestOpenCodeEvent({ type: "permission.asked", properties: {
      id: "child-permission", sessionID: "child_1", permission: "bash", patterns: ["*"],
      metadata: { command: "git status" },
    } });
    expect(fake.calls.reply).toHaveLength(0);
  });

  it("confirms a matching remote interruption only after its terminal becomes durable", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { id: "evt_user_stop", type: "session.execution.interrupted", data: { reason: "user" } },
    ] });
    fake.messages.set("ses_1", [{ info: { id: inputId, role: "user" }, parts: [] }]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(threadDeltas().some(delta => /interruption confirmed/i.test(String(delta.summary)))).toBe(false);
    fake.messages.get("ses_1")!.push({ info: { id: "msg_user_stop", role: "idle", outcome: "interrupted" }, parts: [] });
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(500);
    expect(threadDeltas().filter(delta => /interruption confirmed/i.test(String(delta.summary)))).toHaveLength(1);
    expect(turnBoundaries()).toHaveLength(1);
    expect(fake.calls.abort).toBe(0);
  });

  it("rejects a stale confirmed interruption even when matching history later succeeds", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { id: "evt_stale", type: "session.execution.interrupted", data: { reason: "user" } },
    ] });
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_stale", role: "idle", outcome: "interrupted" }, parts: [] },
      { info: { id: "msg_later", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    await vi.advanceTimersByTimeAsync(250);
    send({ id: "retry", method: "turn/start", params: turnParams({ clientRequestId: "retry" }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toContainEqual(expect.objectContaining({ id: "retry", error: expect.objectContaining({ message: expect.stringMatching(/stop.*unconfirmed/i) }) }));
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("ignores a setup failure arriving after Stop while client health is pending", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    let rejectHealth!: (error: Error) => void;
    fake.client.health = () => new Promise((_resolve, reject) => { rejectHealth = reject; });
    send({ id: "turn", method: "turn/start", params: turnParams() });
    await flush();
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    rejectHealth(new Error("unavailable"));
    await flush();
    expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "interrupted" })]);
    expect(fake.calls.promptAsync).toBe(0);
    expect(fake.calls.abort).toBe(0);
  });

  it("does not dispatch a steer whose health check finishes after Stop", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    let resumeHealth!: (value: { healthy: boolean; version: string }) => void;
    fake.client.health = () => new Promise(resolve => { resumeHealth = resolve; });
    send({ id: "steer", method: "turn/steer", params: turnParams({
      expectedTurnId: "turn_1", clientRequestId: "steer-after-stop",
      input: [{ type: "text", text: "late steer", mentions: [] }],
    }) });
    await flush();
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    resumeHealth({ healthy: true, version: "2.0.18" });
    await flush();
    expect(fake.calls.promptAsync).toBe(1);
    expect(threadDeltas()).not.toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "steer-after-stop" }));
    expect(turnBoundaries()).toHaveLength(1);
  });

  it("keeps Stop unconfirmed when an in-flight steer may have reached OpenCode", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    let finishSteer!: () => void;
    fake.promptImpl = () => new Promise(resolve => { finishSteer = () => resolve(undefined); });
    send({ id: "steer", method: "turn/steer", params: turnParams({
      expectedTurnId: "turn_1", clientRequestId: "racing-steer",
      input: [{ type: "text", text: "racing steer", mentions: [] }],
    }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.calls.promptAsync).toBe(2);
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { id: "evt_end", type: "session.execution.succeeded" },
    ] });
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_end", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    finishSteer();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    send({ id: "retry", method: "turn/start", params: turnParams({ clientRequestId: "retry" }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toContainEqual(expect.objectContaining({ id: "retry", error: expect.objectContaining({ message: expect.stringMatching(/stop.*unconfirmed/i) }) }));
    expect(threadDeltas()).not.toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "racing-steer" }));
    expect(fake.calls.abort).toBe(0);
  });

  it("keeps Stop unconfirmed when a permission response may still reach OpenCode", async () => {
    const fake = installFake();
    const reply = vi.fn(() => new Promise<void>(() => undefined));
    fake.client.replyQuestion = reply;
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "question.v2.asked", properties: {
      id: "pending-question", sessionID: "ses_1",
      questions: [{ question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }],
    } });
    send({ id: "oc-q-pending-question", result: { kind: "user_answer", answers: { "pending-question:q1": { selected: ["Yes"] } } } });
    expect(reply).toHaveBeenCalledTimes(1);
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { id: "evt_end", type: "session.execution.succeeded" },
    ] });
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_end", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    vi.useFakeTimers();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    send({ id: "retry", method: "turn/start", params: turnParams({ clientRequestId: "retry" }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toContainEqual(expect.objectContaining({ id: "retry", error: expect.objectContaining({ message: expect.stringMatching(/stop.*unconfirmed/i) }) }));
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("does not rejoin an unconfirmed stopped task during thread resume", async () => {
    const fake = installFake();
    fake.abortImpl = async () => false;
    await startLiveTurn(fake);
    fake.runningIds.add("ses_1");
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    messages.length = 0;
    send({ id: "resume", method: "thread/resume", params: {
      ...sessionParams(), providerThreadId: "ses_1",
    } });
    await flush();
    expect(messages).toContainEqual(expect.objectContaining({ id: "resume", result: expect.anything() }));
    expect(threadDeltas().some(delta => delta.kind === "turn.open")).toBe(false);
    expect(fake.calls.abort).toBe(1);
  });

  it("reports an unconfirmed Stop when thread resume rebinds the session", async () => {
    const fake = installFake();
    fake.abortImpl = async () => false;
    await startLiveTurn(fake);
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    messages.length = 0;
    send({ id: "resume", method: "thread/resume", params: { ...sessionParams(), providerThreadId: "ses_1" } });
    await flush();
    expect(threadDeltas()).toContainEqual(expect.objectContaining({ kind: "provider.warning", summary: "OpenCode stop unconfirmed" }));
    expect(fake.calls.abort).toBe(1);
  });

  it("does not let an in-flight child permission lookup approve after Stop", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const child = { id: "child_lookup", parentID: "ses_1", directory: "/tmp/a" };
    let release!: () => void;
    const getSession = fake.client.getSession;
    fake.client.getSession = async (id) => id === child.id
      ? new Promise(resolve => { release = () => resolve(child); })
      : getSession(id);
    const ask = ingestOpenCodeEvent({ type: "permission.asked", properties: {
      id: "child-permission", sessionID: child.id, permission: "bash", patterns: ["*"],
      metadata: { command: "git status" },
    } });
    expect(release).toBeDefined();
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    release();
    await ask;
    expect(fake.calls.reply).toHaveLength(0);
    expect(fake.calls.abort).toBe(1);
  });

  it("keeps Stop for one session from affecting another live thread", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    send({ id: "second-start", method: "thread/start", params: sessionParams({ threadId: "thr_2" }) });
    await flush();
    send({ id: "second-turn", method: "turn/start", params: turnParams({ threadId: "thr_2", providerThreadId: "ses_2", clientRequestId: "req_2" }) });
    await flush();
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_2" } });
    expect(turnBoundaries().filter(boundary => boundary.status === "interrupted")).toHaveLength(1);
    expect(turnBoundaries().filter(boundary => boundary.status === "completed")).toHaveLength(1);
    expect(fake.calls.abort).toBe(1);
    expect(fake.lastAbort?.id).toBe("ses_1");
    expect(fake.calls.promptAsync).toBe(2);
  });

  it("keeps Stop and recovery timeout isolated between concurrent threads", async () => {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    resetBridgeForTests({ acquire: () => fake.client, getRecoveryTimeoutSeconds: () => 1,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => messages.push(message) });
    vi.useFakeTimers();
    const perThread = (threadId: string) => messages.flatMap(message => {
      const params = message.params as { threadId?: string; deltas?: Array<Record<string, unknown>> } | undefined;
      return params?.threadId === threadId ? params.deltas ?? [] : [];
    });
    for (const [threadId, sessionId, requestId] of [["thr_1", "ses_1", "req_1"], ["thr_2", "ses_2", "req_2"]]) {
      send({ id: `start-${threadId}`, method: "thread/start", params: sessionParams({ threadId }) });
      await vi.advanceTimersByTimeAsync(0);
      send({ id: `turn-${threadId}`, method: "turn/start", params: turnParams({ threadId, providerThreadId: sessionId, clientRequestId: requestId }) });
      await vi.advanceTimersByTimeAsync(0);
    }
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "ses_1", reason: "shutdown" } });
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "ses_2", reason: "shutdown" } });
    send({ id: "stop-one", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(perThread("thr_1").filter(d => d.kind === "turn.boundary")).toEqual([expect.objectContaining({ status: "interrupted" })]);
    expect(perThread("thr_1").some(d => d.kind === "provider.warning" && /timed out/i.test(String(d.summary)))).toBe(false);
    expect(perThread("thr_2").filter(d => d.kind === "turn.boundary")).toEqual([expect.objectContaining({ status: "interrupted" })]);
    expect(perThread("thr_2")).toContainEqual(expect.objectContaining({ kind: "provider.warning", summary: "OpenCode recovery timed out" }));
    expect(fake.calls.promptAsync).toBe(2);
    expect(fake.calls.abort).toBe(0);
  });

  it("keeps the original turn open when a shutdown interruption is followed by stale idle", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const sent = fake.calls.promptAsync;
    const state = createV2EventState();
    for (const event of translateV2Event(state, {
      type: "session.execution.interrupted",
      id: "evt_shutdown",
      created: Date.now(),
      data: { sessionID: "ses_1", reason: "shutdown" },
    })) await ingestOpenCodeEvent(event);
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });

    expect(turnBoundaries()).toHaveLength(0);
    expect(fake.calls.promptAsync).toBe(sent);
  });

  it("waits through an idle restart gap and recovers the matching terminal result once", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    const state = createV2EventState();
    const emitV2 = async (type: string, data: Record<string, unknown>) => {
      for (const event of translateV2Event(state, { type, data: { sessionID: "ses_1", ...data } })) {
        await ingestOpenCodeEvent(event);
      }
    };
    await emitV2("session.text.delta", { assistantMessageID: "a1", ordinal: 0, delta: "before" });
    await emitV2("session.execution.interrupted", { reason: "shutdown" });
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "a1", role: "assistant", time: { completed: 1 } }, parts: [{ type: "text", id: "a1:t0", text: "before" }] },
    ]);
    await syncLiveTurnParts("ses_1");
    expect(turnBoundaries()).toHaveLength(0);

    fake.messages.set("ses_1", [
      ...fake.messages.get("ses_1")!,
      { info: { id: "a2", role: "assistant", time: { completed: 2 } }, parts: [{ type: "text", id: "a2:t0", text: "after" }] },
      { info: { id: "idle1", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    await syncLiveTurnParts("ses_1");
    await syncLiveTurnParts("ses_1");
    expect(turnBoundaries()).toHaveLength(1);
    expect(turnBoundaries()[0]).toMatchObject({ status: "completed", providerCheckpointId: inputId });
    expect(threadDeltas().filter(delta => delta.kind === "item.textDelta").map(delta => delta.text)).toEqual(["before", "after"]);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("pages past 150 messages to recover a long original turn exactly once", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      ...Array.from({ length: 205 }, (_, i) => ({
        info: { id: `step_${i}`, role: "assistant" },
        parts: [{ type: "text", id: `step_${i}:t0`, text: `output ${i}` }],
      })),
      { info: { id: "msg_long_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.succeeded", id: "evt_long_done" },
    ] });
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(2500);
    expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "completed", providerCheckpointId: inputId })]);
    expect(threadDeltas().filter(delta => delta.kind === "item.textDelta" && delta.text === "output 0")).toHaveLength(1);
    expect(threadDeltas().filter(delta => delta.kind === "item.textDelta" && delta.text === "output 204")).toHaveLength(1);
    expect(fake.calls.messageReads.some(read => read.id === "ses_1" && read.limit === 150 && read.before)).toBe(true);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("recovers an empty successful result after an abrupt disconnect without submitting another prompt", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "idle-empty", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(turnBoundaries()).toHaveLength(1);
    expect(turnBoundaries()[0]).toMatchObject({ status: "completed", providerCheckpointId: inputId });
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("keeps recovery open when an idle marker belongs to a later user request", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "other-user", role: "user" }, parts: [] },
      { info: { id: "other-idle", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(turnBoundaries()).toHaveLength(0);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("restores a pending question once after an abrupt disconnect", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [{ info: { id: inputId, role: "user" }, parts: [] }]);
    fake.client.listPendingQuestions = async () => [{
      id: "q-recovered", sessionID: "ses_1",
      questions: [{ question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }],
    }];
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(2500);
    expect(messages.filter(message => message.id === "oc-q-q-recovered")).toHaveLength(1);
    expect(turnBoundaries()).toHaveLength(0);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("reports a confirmed missing session after reconnect without creating a replacement", async () => {
    const { fake } = await startReconnectFixture();
    fake.client.getSession = async () => { throw Object.assign(new Error("not found"), { status: 404 }); };
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(turnBoundaries()).toHaveLength(1);
    expect(turnBoundaries()[0]).toMatchObject({ status: "failed", error: { message: expect.stringMatching(/session.*(missing|found)/i) } });
    expect(fake.calls.create).toBe(1);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("reports confirmed native resumption once but not the restart notice alone", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [{ info: { id: inputId, role: "user" }, parts: [] }]);
    const state = createV2EventState();
    const emitV2 = async (type: string, data: Record<string, unknown> = {}) => {
      for (const event of translateV2Event(state, { type, data: { sessionID: "ses_1", ...data } })) {
        await ingestOpenCodeEvent(event);
      }
    };
    await emitV2("session.execution.interrupted", { reason: "shutdown" });
    await emitV2("session.synthetic", { metadata: { notice: "restart" }, text: "private restart text" });
    expect(threadDeltas().filter(delta => delta.kind === "provider.warning")).toHaveLength(0);
    fake.runningIds.add("ses_1");
    await emitV2("session.execution.started");
    await syncLiveTurnParts("ses_1");
    await syncLiveTurnParts("ses_1");
    expect(threadDeltas().filter(delta => delta.kind === "provider.warning" && /resum|reattach/i.test(String(delta.summary)))).toHaveLength(1);
    expect(turnBoundaries()).toHaveLength(0);
    expect(fake.calls.promptAsync).toBe(1);
    expect(recentUnknownLogLines().join("\n")).not.toContain("private restart text");
  });

  it("ignores a stale terminal from the previous request when the current request has started", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: "old-user", role: "user" }, parts: [] },
      { info: { id: "old-idle", role: "idle", outcome: "interrupted" }, parts: [] },
      { info: { id: inputId, role: "user" }, parts: [] },
    ]);
    const state = createV2EventState();
    for (const event of translateV2Event(state, { type: "session.execution.interrupted", data: { sessionID: "ses_1", reason: "user" } })) {
      await ingestOpenCodeEvent(event);
    }
    expect(turnBoundaries()).toHaveLength(0);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("settles a matching user interruption and preserves an unrelated thread", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    send({ id: "second-start", method: "thread/start", params: sessionParams({ threadId: "thr_2" }) });
    await flush();
    send({ id: "second-turn", method: "turn/start", params: turnParams({ threadId: "thr_2", providerThreadId: "ses_2", clientRequestId: "req_2" }) });
    await flush();
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_ended", role: "idle", outcome: "interrupted" }, parts: [] },
    ]);
    const state = createV2EventState();
    for (const event of translateV2Event(state, { id: "evt_ended", type: "session.execution.interrupted", data: { sessionID: "ses_1", reason: "user" } })) {
      await ingestOpenCodeEvent(event);
    }
    expect(turnBoundaries()).toHaveLength(1);
    expect(turnBoundaries()[0]).toMatchObject({ status: "interrupted", providerCheckpointId: inputId });
    expect(fake.calls.promptAsync).toBe(2);
  });

  it.each(["user", "superseded", "inactivity"])("reports the matching interruption reason %s", async reason => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_ended", role: "idle", outcome: "interrupted" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.interrupted", id: "evt_ended", data: { reason } },
    ] });
    for (const event of translateV2Event(createV2EventState(), { id: "evt_ended", type: "session.execution.interrupted", data: { sessionID: "ses_1", reason } })) await ingestOpenCodeEvent(event);
    expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "interrupted", providerCheckpointId: inputId })]);
    expect(threadDeltas()).toContainEqual(expect.objectContaining({ kind: "provider.warning", details: expect.stringContaining(reason) }));
    expect(fake.calls.promptAsync).toBe(1);
  });

  it.each(["user", "superseded", "inactivity"])("recovers a missed %s interruption from the retained log on reconnect", async reason => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "answer", role: "assistant" }, parts: [{ type: "text", id: "answer:t0", text: "partial result" }] },
      { info: { id: "msg_ended", role: "idle", outcome: "interrupted" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.interrupted", id: "evt_ended", data: { reason } },
    ] });

    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    await syncLiveTurnParts("ses_1");
    expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "interrupted", providerCheckpointId: inputId })]);
    expect(threadDeltas().filter(delta => delta.kind === "item.textDelta").map(delta => delta.text)).toEqual(["partial result"]);
    expect(threadDeltas().filter(delta => delta.kind === "provider.warning" && delta.summary === "OpenCode execution interrupted"))
      .toEqual([expect.objectContaining({ details: expect.stringContaining(reason) })]);
    expect(fake.calls.promptAsync).toBe(1);
    expect(fake.calls.abort).toBe(0);
  });

  it("recovers a missed interruption after an earlier expired terminal was retired", async () => {
    let timeout: number | null = 0;
    const { fake } = await startReconnectFixture(() => timeout);
    const oldInput = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    fake.messages.set("ses_1", [
      { info: { id: oldInput, role: "user" }, parts: [] },
      { info: { id: "msg_old_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: oldInput } },
      { type: "session.execution.succeeded", id: "evt_old_done" },
    ] });
    timeout = null;
    send({ id: "new-turn", method: "turn/start", params: turnParams({ clientRequestId: "new-turn" }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toContainEqual(expect.objectContaining({ id: "new-turn", result: {} }));
    const inputId = fake.lastPrompt!.body.messageID as string;
    expect(inputId).not.toBe(oldInput);
    fake.messages.get("ses_1")!.push(
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_new_ended", role: "idle", outcome: "interrupted" }, parts: [] },
    );
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: oldInput } },
      { type: "session.execution.succeeded", id: "evt_old_done" },
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.interrupted", id: "evt_new_ended", data: { reason: "superseded" } },
    ] });

    const boundaryCount = turnBoundaries().length;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(500);
    expect(turnBoundaries().slice(boundaryCount)).toEqual([expect.objectContaining({ status: "interrupted", providerCheckpointId: inputId })]);
    expect(threadDeltas()).toContainEqual(expect.objectContaining({ kind: "provider.warning", details: expect.stringContaining("superseded") }));
    expect(fake.calls.promptAsync).toBe(2);
    expect(fake.calls.abort).toBe(0);
  });

  it("recovers a missed interruption after the bridge restarts", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "bb-missed-interruption-"));
    try {
      const fake = createFakeOpenCode();
      fake.emitIdleAfterPrompt = false;
      const boot = () => resetBridgeForTests({ dataDir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => messages.push(message) });
      boot();
      await startLiveTurn(fake);
      const inputId = fake.lastPrompt!.body.messageID as string;
      fake.messages.set("ses_1", [
        { info: { id: inputId, role: "user" }, parts: [] },
        { info: { id: "msg_ended", role: "idle", outcome: "interrupted" }, parts: [] },
      ]);
      fake.client.sessionLog = async () => ({ retained: true, events: [
        { type: "session.inbox.delivered", data: { inboxID: inputId } },
        { type: "session.execution.interrupted", id: "evt_ended", data: { reason: "inactivity" } },
      ] });
      boot();
      messages.length = 0;
      send({ id: "resume", method: "thread/resume", params: sessionParams({ providerThreadId: "ses_1" }) });
      await flush();
      expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "interrupted", providerCheckpointId: inputId })]);
      expect(threadDeltas()).toContainEqual(expect.objectContaining({ kind: "provider.warning", details: expect.stringContaining("inactivity") }));
      expect(fake.calls.promptAsync).toBe(1);
      expect(fake.calls.abort).toBe(0);
    } finally {
      resetBridgeForTests();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("keeps recovery unresolved after a missed unknown interruption until a recognized later terminal", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_unknown", role: "idle", outcome: "interrupted" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.interrupted", id: "evt_unknown", data: { reason: "unknown" } },
    ] });
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(turnBoundaries()).toHaveLength(0);

    fake.messages.get("ses_1")!.push({ info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] });
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.interrupted", id: "evt_unknown", data: { reason: "unknown" } },
      { type: "session.execution.succeeded", id: "evt_done" },
    ] });
    await syncLiveTurnParts("ses_1");
    expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "completed", providerCheckpointId: inputId })]);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("does not skip a missed unknown interruption to settle another user's terminal", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_unknown", role: "idle", outcome: "interrupted" }, parts: [] },
      { info: { id: "msg_other", role: "user" }, parts: [] },
      { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.interrupted", id: "evt_unknown", data: { reason: "unknown" } },
      { type: "session.inbox.delivered", data: { inboxID: "msg_other" } },
      { type: "session.execution.succeeded", id: "evt_done" },
    ] });
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(turnBoundaries()).toHaveLength(0);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("keeps recovery unresolved after a missed shutdown marker until the native continuation finishes", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_shutdown", role: "idle", outcome: "interrupted" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.interrupted", id: "evt_shutdown", data: { reason: "shutdown" } },
    ] });
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(turnBoundaries()).toHaveLength(0);

    fake.messages.get("ses_1")!.push({ info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] });
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.interrupted", id: "evt_shutdown", data: { reason: "shutdown" } },
      { type: "session.execution.succeeded", id: "evt_done" },
    ] });
    await syncLiveTurnParts("ses_1");
    expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "completed", providerCheckpointId: inputId })]);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it.each([
    { name: "unknown", reason: "other" },
    { name: "shutdown", reason: "shutdown" },
    { name: "array masquerading as a reason", reason: ["user"] },
    { name: "object masquerading as a reason", reason: { toString: (): string => "user" } },
  ])("does not settle a missed interruption with $name evidence", async ({ reason }) => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_ended", role: "idle", outcome: "interrupted" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.interrupted", id: "evt_ended", data: { reason } },
    ] });

    const [translated] = translateV2Event(createV2EventState(), { id: "evt_ended", type: "session.execution.interrupted", data: { sessionID: "ses_1", reason } });
    expect(translated?.type).toBe("session.recovery.interrupted");
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(turnBoundaries()).toHaveLength(0);
    expect(fake.calls.promptAsync).toBe(1);
    expect(fake.calls.abort).toBe(0);
  });

  it.each(["missing log", "wrong marker", "wrong input", "later input", "wrong outcome"])("does not use %s as missed interruption evidence", async scenario => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_ended", role: "idle", outcome: "interrupted" }, parts: [] },
    ]);
    if (scenario !== "missing log") fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: scenario === "wrong input" ? "msg_other" : inputId } },
      ...(scenario === "later input" ? [{ type: "session.inbox.delivered", data: { inboxID: "msg_later" } }] : []),
      { type: scenario === "wrong outcome" ? "session.execution.succeeded" : "session.execution.interrupted", id: scenario === "wrong marker" ? "evt_other" : "evt_ended", data: { reason: "user" } },
    ] });

    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(turnBoundaries()).toHaveLength(0);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("keeps Stop unconfirmed when an interruption reason only stringifies to user", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_ended", role: "idle", outcome: "interrupted" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.interrupted", id: "evt_ended", data: { reason: ["user"] } },
    ] });

    await vi.advanceTimersByTimeAsync(250);
    send({ id: "retry", method: "turn/start", params: turnParams({ clientRequestId: "retry" }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toContainEqual(expect.objectContaining({ id: "retry", error: expect.objectContaining({ message: expect.stringMatching(/stop.*unconfirmed/i) }) }));
    expect(threadDeltas().some(delta => /interruption confirmed/i.test(String(delta.summary)))).toBe(false);
    expect(fake.calls.promptAsync).toBe(1);
    expect(fake.calls.abort).toBe(0);
  });

  it("keeps recovery unresolved after a connection returns without execution evidence", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "partial", role: "assistant", time: { completed: 1 } }, parts: [] },
    ]);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(turnBoundaries()).toHaveLength(0);
    expect(threadDeltas().filter(delta => delta.kind === "provider.warning" && /connection interrupted/i.test(String(delta.summary)))).toHaveLength(1);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("does not settle on an idle marker from a different execution even with the same outcome", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_other", role: "idle", outcome: "interrupted" }, parts: [] },
    ]);
    const state = createV2EventState();
    for (const event of translateV2Event(state, { id: "evt_old", type: "session.execution.interrupted", data: { sessionID: "ses_1", reason: "user" } })) {
      await ingestOpenCodeEvent(event);
    }
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("recovers a terminal failure without presenting it as a stopped turn", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_failed", role: "idle", outcome: "failed", error: { name: "api", data: { message: "provider unavailable" } } }, parts: [] },
    ]);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(turnBoundaries()).toHaveLength(1);
    expect(turnBoundaries()[0]).toMatchObject({ status: "failed", error: { message: "provider unavailable" } });
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("ignores a terminal event whose projected marker is not yet visible and recovers when it arrives", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_other", role: "idle", outcome: "interrupted" }, parts: [] },
    ]);
    const state = createV2EventState();
    for (const event of translateV2Event(state, { id: "evt_latest", type: "session.execution.succeeded", data: { sessionID: "ses_1" } })) {
      await ingestOpenCodeEvent(event);
    }
    expect(turnBoundaries()).toHaveLength(0);
    fake.messages.get("ses_1")!.push({ info: { id: "msg_latest", role: "idle", outcome: "succeeded" }, parts: [] });
    await syncLiveTurnParts("ses_1");
    expect(turnBoundaries()).toHaveLength(1);
    expect(turnBoundaries()[0]).toMatchObject({ status: "completed" });
  });

  it("recovers after a stale terminal event even when its own terminal event was missed", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: "msg_old", role: "idle", outcome: "succeeded" }, parts: [] },
      { info: { id: inputId, role: "user" }, parts: [] },
    ]);
    const state = createV2EventState();
    for (const event of translateV2Event(state, { id: "evt_old", type: "session.execution.succeeded", data: { sessionID: "ses_1" } })) {
      await ingestOpenCodeEvent(event);
    }
    fake.messages.get("ses_1")!.push({ info: { id: "msg_new", role: "idle", outcome: "succeeded" }, parts: [] });
    vi.useFakeTimers();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(turnBoundaries()).toHaveLength(1);
    expect(turnBoundaries()[0]).toMatchObject({ status: "completed" });
  });

  it("keeps recovered text from unrelated later prompts out of the original turn", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_original", role: "idle", outcome: "succeeded" }, parts: [] },
      { info: { id: "other-user", role: "user" }, parts: [] },
      { info: { id: "other-answer", role: "assistant" }, parts: [{ type: "text", id: "other-text", text: "not our answer" }] },
    ]);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(turnBoundaries()).toHaveLength(1);
    expect(turnBoundaries()[0]).toMatchObject({ status: "completed", providerCheckpointId: inputId });
    expect(threadDeltas().some(delta => delta.kind === "item.textDelta" && delta.text === "not our answer")).toBe(false);
  });

  it("recovers newly persisted text even if it matches an earlier completed message", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    const state = createV2EventState();
    for (const event of translateV2Event(state, { type: "session.text.ended", data: { sessionID: "ses_1", assistantMessageID: "a1", ordinal: 0, text: "same" } })) {
      await ingestOpenCodeEvent(event);
    }
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "a1", role: "assistant" }, parts: [{ type: "text", id: "a1:t0", text: "same" }] },
      { info: { id: "a2", role: "assistant" }, parts: [{ type: "text", id: "a2:t0", text: "same" }] },
      { info: { id: "msg_end", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    vi.useFakeTimers();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(threadDeltas().filter(delta => delta.kind === "item.textDelta" && delta.text === "same")).toHaveLength(2);
    expect(turnBoundaries()).toHaveLength(1);
  });

  it("keeps an unknown interruption reason open even if unrelated terminal history exists", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_other", role: "idle", outcome: "interrupted" }, parts: [] },
    ]);
    const state = createV2EventState();
    for (const event of translateV2Event(state, { id: "evt_unknown", type: "session.execution.interrupted", data: { sessionID: "ses_1", reason: "other" } })) {
      await ingestOpenCodeEvent(event);
    }
    await syncLiveTurnParts("ses_1");
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("retains unknown interruptions without a durable event ID until new evidence appears", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_other", role: "idle", outcome: "interrupted" }, parts: [] },
    ]);
    const state = createV2EventState();
    for (const event of translateV2Event(state, { type: "session.execution.interrupted", data: { sessionID: "ses_1", reason: "other" } })) {
      await ingestOpenCodeEvent(event);
    }
    await syncLiveTurnParts("ses_1");
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("keeps a matching unknown interruption uncertain after disconnect until a recognized terminal arrives", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_unknown", role: "idle", outcome: "interrupted" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.interrupted", id: "evt_unknown", data: { reason: "other" } },
    ] });
    for (const event of translateV2Event(createV2EventState(), { id: "evt_unknown", type: "session.execution.interrupted", data: { sessionID: "ses_1", reason: "other" } })) await ingestOpenCodeEvent(event);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(turnBoundaries()).toHaveLength(0);
    fake.messages.get("ses_1")!.push({ info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] });
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.interrupted", id: "evt_unknown", data: { reason: "other" } },
      { type: "session.execution.succeeded", id: "evt_done" },
    ] });
    for (const event of translateV2Event(createV2EventState(), { id: "evt_done", type: "session.execution.succeeded", data: { sessionID: "ses_1" } })) await ingestOpenCodeEvent(event);
    expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "completed", providerCheckpointId: inputId })]);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("confirms a recovered pending permission only under the existing approval policy", async () => {
    const { fake } = await startReconnectFixture();
    writeLivePermissionMode(fixtureDir, "thr_1", "accept-edits");
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [{ info: { id: inputId, role: "user" }, parts: [] }]);
    fake.pendingPermissions = [{ id: "p-restored", sessionID: "ses_1", permission: "bash", metadata: { command: "ls" } }];
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(messages.filter(message => message.id === "oc-perm-p-restored")).toHaveLength(1);
    expect(fake.calls.reply).toHaveLength(0);
    expect(turnBoundaries()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(threadDeltas().some(delta => delta.kind === "provider.warning" && /connection interrupted/i.test(String(delta.summary)))).toBe(false);
  });

  it("keeps recovery unresolved after a truncated history omits the original input", async () => {
    const { fake } = await startReconnectFixture();
    fake.messages.set("ses_1", [...Array.from({ length: 151 }, (_, index) => ({
      info: { id: `assistant-${index}`, role: "assistant" }, parts: [],
    })), { info: { id: "msg_end", role: "idle", outcome: "succeeded" }, parts: [] }]);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("keeps an observed background child open during shutdown and closes it on confirmed completion", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    await ingestOpenCodeEvent({ type: "message.part.updated", properties: { sessionID: "ses_1", part: {
      id: "task1", callID: "task1", type: "tool", tool: "task", sessionID: "ses_1",
      state: { status: "running", input: { description: "child" }, metadata: { sessionID: "ses_child", background: true } },
    } } });
    const state = createV2EventState();
    for (const event of translateV2Event(state, { id: "evt_child_shutdown", type: "session.execution.interrupted", data: { sessionID: "ses_child", reason: "shutdown" } })) {
      await ingestOpenCodeEvent(event);
    }
    expect(threadDeltas().some(delta => delta.kind === "item.close" && (delta.item as { childRef?: string })?.childRef === "ses_child")).toBe(false);
    fake.sessions.set("ses_child", { id: "ses_child", parentID: "ses_1", directory: "/tmp/a" });
    fake.messages.set("ses_child", [{ info: { id: "msg_child_done", role: "idle", outcome: "succeeded" }, parts: [] }]);
    for (const event of translateV2Event(state, { id: "evt_child_done", type: "session.execution.succeeded", data: { sessionID: "ses_child" } })) {
      await ingestOpenCodeEvent(event);
    }
    expect(threadDeltas().filter(delta => delta.kind === "item.close" && (delta.item as { childRef?: string })?.childRef === "ses_child")).toHaveLength(1);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("keeps a recovering background child open on idle without blocking another child", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    for (const id of ["ses_child_a", "ses_child_b"]) {
      fake.sessions.set(id, { id, parentID: "ses_1", directory: "/tmp/a" });
      await ingestOpenCodeEvent({ type: "message.part.updated", properties: { sessionID: "ses_1", part: {
        id: `task_${id}`, callID: `task_${id}`, type: "tool", tool: "task", sessionID: "ses_1",
        state: { status: "running", input: { description: id }, metadata: { sessionID: id, background: true } },
      } } });
    }
    const closes = () => threadDeltas().filter(delta => delta.kind === "item.close" &&
      ["ses_child_a", "ses_child_b"].includes(String((delta.item as { childRef?: string })?.childRef)));
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "ses_child_a", reason: "shutdown" } });
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_child_a" } });
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_child_b" } });
    expect(closes().map(delta => (delta.item as { childRef: string }).childRef)).toEqual(["ses_child_b"]);
    expect(turnBoundaries()).toHaveLength(0);

    fake.messages.set("ses_child_a", [{ info: { id: "msg_child_done", role: "idle", outcome: "succeeded" }, parts: [] }]);
    const state = createV2EventState();
    for (const event of translateV2Event(state, { id: "evt_child_done", type: "session.execution.succeeded", data: { sessionID: "ses_child_a" } })) {
      await ingestOpenCodeEvent(event);
      await ingestOpenCodeEvent(event);
    }
    expect(closes().map(delta => (delta.item as { childRef: string }).childRef)).toEqual(["ses_child_b", "ses_child_a"]);
    expect(turnBoundaries()).toHaveLength(0);
    expect(fake.calls.create).toBe(1);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("keeps a background child open after its parent finishes and the child restarts", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    fake.sessions.set("ses_child", { id: "ses_child", parentID: "ses_1", directory: "/tmp/a" });
    await ingestOpenCodeEvent({ type: "message.part.updated", properties: { sessionID: "ses_1", part: {
      id: "task", callID: "task", type: "tool", tool: "task", sessionID: "ses_1",
      state: { status: "running", input: { description: "child" }, metadata: { sessionID: "ses_child", background: true } },
    } } });
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(turnBoundaries()).toHaveLength(1);
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "ses_child", reason: "shutdown" } });
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_child" } });
    const closes = () => threadDeltas().filter(delta => delta.kind === "item.close" && (delta.item as { childRef?: string })?.childRef === "ses_child");
    expect(closes()).toHaveLength(0);
    fake.messages.set("ses_child", [{ info: { id: "msg_child_done", role: "idle", outcome: "succeeded" }, parts: [] }]);
    for (const event of translateV2Event(createV2EventState(), { id: "evt_child_done", type: "session.execution.succeeded", data: { sessionID: "ses_child" } })) {
      await ingestOpenCodeEvent(event);
      await ingestOpenCodeEvent(event);
    }
    expect(closes()).toHaveLength(1);
    expect(turnBoundaries()).toHaveLength(1);
  });

  it("keeps a background delegation open when its separately bound child enters recovery", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    fake.sessions.set("ses_child", { id: "ses_child", parentID: "ses_1", directory: "/tmp/a" });
    fake.runningIds.add("ses_child");
    await ingestOpenCodeEvent({ type: "message.part.updated", properties: { sessionID: "ses_1", part: {
      id: "task", callID: "task", type: "tool", tool: "task", sessionID: "ses_1",
      state: { status: "running", input: { description: "child" }, metadata: { sessionID: "ses_child", background: true } },
    } } });
    send({ id: "bind-child", method: "thread/start", params: sessionParams({ threadId: "thr_child",
      options: { ...fullOptions, providerOptions: { adoptSessionId: "ses_child", bindOnly: true } } }) });
    await flush();
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "ses_child", reason: "shutdown" } });
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_child" } });
    expect(threadDeltas().filter(delta => delta.kind === "item.close" && (delta.item as { childRef?: string })?.childRef === "ses_child")).toHaveLength(0);
  });

  it("emits one parent delegation close at the BB boundary while rejecting a competing child dispatch", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    fake.sessions.set("ses_child", { id: "ses_child", parentID: "ses_1", directory: "/tmp/a" });
    fake.messages.set("ses_child", [{ info: { id: "msg_child_input", role: "user" }, parts: [] }]);
    fake.runningIds.add("ses_child");
    await ingestOpenCodeEvent({ type: "message.part.updated", properties: { sessionID: "ses_1", part: {
      id: "task", callID: "task", type: "tool", tool: "task", sessionID: "ses_1",
      state: { status: "running", input: { description: "child" }, metadata: { sessionID: "ses_child", background: true } },
    } } });
    send({ id: "bind-child", method: "thread/start", params: sessionParams({ threadId: "thr_child",
      options: { ...fullOptions, providerOptions: { adoptSessionId: "ses_child", bindOnly: true } } }) });
    await flush();
    send({ id: "seed-child", method: "turn/start", params: turnParams({ threadId: "thr_child", providerThreadId: "ses_child" }) });
    await flush();
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "ses_child", reason: "shutdown" } });
    send({ id: "competing-child", method: "turn/start", params: turnParams({ threadId: "thr_child", providerThreadId: "ses_child", clientRequestId: "worker" }) });
    await flush();
    expect(messages).toContainEqual(expect.objectContaining({ id: "competing-child", error: expect.anything() }));
    expect(fake.calls.promptAsync).toBe(1);
    fake.runningIds.delete("ses_child");
    fake.messages.get("ses_child")!.push({ info: { id: "msg_child_done", role: "idle", outcome: "succeeded" }, parts: [] });
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: "msg_child_input" } },
      { type: "session.execution.succeeded", id: "evt_child_done" },
    ] });
    const terminal = { type: "session.recovery.terminal", properties: { sessionID: "ses_child", eventId: "evt_child_done", outcome: "succeeded" } };
    await ingestOpenCodeEvent(terminal);
    await ingestOpenCodeEvent(terminal);
    const perThread = (threadId: string) => messages.flatMap(message => {
      const params = message.params as { threadId?: string; deltas?: Array<Record<string, unknown>> } | undefined;
      return params?.threadId === threadId ? params.deltas ?? [] : [];
    });
    expect(perThread("thr_1").filter(delta => delta.kind === "item.close" && (delta.item as { childRef?: string })?.childRef === "ses_child"))
      .toEqual([expect.objectContaining({ status: "completed", item: expect.objectContaining({ type: "delegation", background: true }) })]);
    expect(perThread("thr_child").filter(delta => delta.kind === "turn.boundary")).toEqual([expect.objectContaining({ status: "completed" })]);
    expect(perThread("thr_1").filter(delta => delta.kind === "turn.boundary")).toHaveLength(0);
    expect(fake.calls.create).toBe(1);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("settles a completed child when its terminal event arrives before its history projection", async () => {
    const fake = installFake();
    vi.useFakeTimers();
    fake.emitIdleAfterPrompt = false;
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await vi.advanceTimersByTimeAsync(0);
    send({ id: "turn", method: "turn/start", params: turnParams() });
    await vi.advanceTimersByTimeAsync(0);
    await ingestOpenCodeEvent({ type: "message.part.updated", properties: { sessionID: "ses_1", part: {
      id: "task1", callID: "task1", type: "tool", tool: "task", sessionID: "ses_1",
      state: { status: "running", input: { description: "child" }, metadata: { sessionID: "ses_child", background: true } },
    } } });
    fake.sessions.set("ses_child", { id: "ses_child", parentID: "ses_1", directory: "/tmp/a" });
    fake.messages.set("ses_child", []);
    const state = createV2EventState();
    for (const event of translateV2Event(state, { id: "evt_child_done", type: "session.execution.succeeded", data: { sessionID: "ses_child" } })) {
      await ingestOpenCodeEvent(event);
    }
    fake.messages.set("ses_child", [{ info: { id: "msg_child_done", role: "idle", outcome: "succeeded" }, parts: [] }]);
    await vi.advanceTimersByTimeAsync(800);
    expect(threadDeltas().filter(delta => delta.kind === "item.close" && (delta.item as { childRef?: string })?.childRef === "ses_child")).toHaveLength(1);
  });

  it("keeps a recovered request open when terminal history conflicts with a pending question", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_end", role: "idle", outcome: "failed", error: { name: "api", data: { message: "error" } } }, parts: [] },
    ]);
    fake.client.listPendingQuestions = async () => [{
      id: "q-pending", sessionID: "ses_1", questions: [{ question: "Proceed?", options: [{ label: "Yes" }] }],
    }];
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(messages.filter(message => message.id === "oc-q-q-pending")).toHaveLength(1);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("keeps recovered output in order when live output arrives during history reconciliation", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    const history = [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "a1", role: "assistant" }, parts: [{ type: "text", id: "a1:t0", text: "missed" }] },
    ];
    fake.messages.set("ses_1", history);
    let release!: () => void;
    let reading!: () => void;
    const started = new Promise<void>(resolve => { reading = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const read = fake.client.sessionMessages;
    let blocked = true;
    fake.client.sessionMessages = async (...args) => {
      if (blocked && args[0] === "ses_1") { blocked = false; reading(); await wait; }
      return read(...args);
    };
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    await started;
    fake.emit({ type: "session.next.text.ended", properties: { sessionID: "ses_1", textID: "a2:t0", text: "live" } });
    await vi.advanceTimersByTimeAsync(0);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(threadDeltas().filter(delta => delta.kind === "item.textDelta").map(delta => delta.text)).toEqual(["missed", "live"]);
  });

  it("does not duplicate output already present in both recovery history and buffered live events", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "a1", role: "assistant" }, parts: [{ type: "text", id: "a1:t0", text: "hello" }] },
    ]);
    let release!: () => void;
    let reading!: () => void;
    const started = new Promise<void>(resolve => { reading = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const read = fake.client.sessionMessages;
    let blocked = true;
    fake.client.sessionMessages = async (...args) => {
      if (blocked && args[0] === "ses_1") { blocked = false; reading(); await wait; }
      return read(...args);
    };
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    await started;
    fake.emit({ type: "session.next.text.delta", properties: { sessionID: "ses_1", textID: "a1:t0", delta: "hello" } });
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(threadDeltas().filter(delta => delta.kind === "item.textDelta").map(delta => delta.text)).toEqual(["hello"]);
  });

  it("keeps recovery diagnostics free of message contents", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    const sensitive = "SECRET_RECOVERY_SENTINEL";
    await ingestOpenCodeEvent({ type: "session.next.text.ended", properties: { sessionID: "ses_1", textID: "a1:t0", text: sensitive } });
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "a1", role: "assistant" }, parts: [{ type: "text", id: "a1:t0", text: sensitive }] },
      { info: { id: "msg_end", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    vi.useFakeTimers();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(turnBoundaries()).toHaveLength(1);
    expect(recentUnknownLogLines().join("\n")).not.toContain(sensitive);
  });

  it("keeps recovery open when the pending interaction snapshot is unavailable", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_end", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    fake.client.listPendingQuestions = async () => { throw new Error("unavailable"); };
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("does not settle a prompt whose acceptance was never confirmed when unrelated work is active", async () => {
    const fake = installFake();
    fake.promptImpl = async () => { throw new Error("connection lost after send"); };
    await startLiveTurn(fake);
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.runningIds.add("ses_1");
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "other-user", role: "user" }, parts: [] },
    ]);
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(250);
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(turnBoundaries()).toHaveLength(0);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("rejects an idle marker when the retained execution log shows it belongs to older work", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_old", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.execution.succeeded", data: { sessionID: "ses_1" } },
      { type: "session.inbox.delivered", data: { sessionID: "ses_1", inboxID: inputId } },
    ] });
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("uses retained execution history to confirm the matching outcome", async () => {
    const { fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: inputId, role: "user" }, parts: [] },
      { info: { id: "msg_end", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { sessionID: "ses_1", inboxID: inputId } },
      { id: "evt_end", type: "session.execution.succeeded", data: { sessionID: "ses_1" } },
    ] });
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(turnBoundaries()).toHaveLength(1);
    expect(turnBoundaries()[0]).toMatchObject({ status: "completed", providerCheckpointId: inputId });
  });

  it("retains live turns when the event stream and health temporarily fail", async () => {
    const { fake, attach } = await startReconnectFixture();
    fake.healthy = false;
    const before = fake.calls.subscribe;
    messages.length = 0;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(fake.calls.subscribe).toBe(before);
    fake.healthy = true;
    await vi.advanceTimersByTimeAsync(500);
    expect(attach).toHaveBeenCalledTimes(3);
    expect(fake.calls.subscribe).toBe(before + 1);
    expect(turnBoundaries()).toHaveLength(0);
  });

  async function startReconnectFixture(getRecoveryTimeoutSeconds?: () => number | null) {
    const fake = createFakeOpenCode();
    const attach = vi.fn(async () => ({ url: fake.client.url, pid: 1, port: 9 }));
    resetBridgeForTests({ acquire: () => fake.client, attach, write: (message) => messages.push(message), getRecoveryTimeoutSeconds });
    await startLiveTurn(fake);
    vi.useFakeTimers();
    return { fake, attach };
  }

  it("ends the wait once on confirmed connection loss when the timeout is zero", async () => {
    const { fake, attach } = await startReconnectFixture(() => 0);
    attach.mockRejectedValue(new Error("unavailable"));
    messages.length = 0;
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    expect(turnBoundaries()).toHaveLength(1);
    expect(threadDeltas()).toContainEqual(expect.objectContaining({
      kind: "provider.warning",
      details: expect.stringMatching(/may still be (running|working).*check/i),
    }));
    expect(fake.calls.abort).toBe(0);
    expect(fake.calls.promptAsync).toBe(1);
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(turnBoundaries()).toHaveLength(1);
  });

  it("ignores a late question after expiry rather than rejecting it remotely", async () => {
    const { fake } = await startReconnectFixture(() => 0);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(300);
    await ingestOpenCodeEvent({ type: "question.v2.asked", properties: {
      id: "late-question", sessionID: "ses_1",
      questions: [{ question: "Continue?", options: [{ label: "Yes" }] }],
    } });
    expect(fake.calls.questionReject).toHaveLength(0);
    expect(turnBoundaries()).toHaveLength(1);
  });

  it("starts the timeout for a shutdown interruption before the stream is lost", async () => {
    await startReconnectFixture(() => 2);
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "ses_1", reason: "shutdown" } });
    await vi.advanceTimersByTimeAsync(1999);
    expect(turnBoundaries()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(turnBoundaries()).toHaveLength(1);
  });

  it.each([true, false])("clears the shutdown deadline only for confirmed activity (running=%s)", async running => {
    const { fake } = await startReconnectFixture(() => 2);
    fake.messages.set("ses_1", [{ info: { id: fake.lastPrompt!.body.messageID, role: "user" }, parts: [] }]);
    const state = createV2EventState();
    for (const type of ["session.execution.interrupted", "session.execution.started"]) {
      for (const event of translateV2Event(state, { type, data: { sessionID: "ses_1", reason: "shutdown" } })) {
        await ingestOpenCodeEvent(event);
      }
    }
    if (running) fake.runningIds.add("ses_1");
    await syncLiveTurnParts("ses_1");
    await vi.advanceTimersByTimeAsync(2001);
    expect(turnBoundaries()).toHaveLength(running ? 0 : 1);
  });

  it("does not mistake transient idle after shutdown for a completed turn", async () => {
    await startReconnectFixture(() => 5);
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "ses_1", reason: "shutdown" } });
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("does not retry or reopen an expired turn when a late prompt request fails", async () => {
    const fake = createFakeOpenCode();
    let rejectPrompt!: (error: Error) => void;
    fake.promptImpl = () => new Promise((_resolve, reject) => { rejectPrompt = reject; });
    resetBridgeForTests({ acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }),
      write: message => messages.push(message), getRecoveryTimeoutSeconds: () => 0 });
    await startLiveTurn(fake);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    expect(turnBoundaries()).toHaveLength(1);
    rejectPrompt(new Error("request rejected"));
    await flush();
    expect(turnBoundaries()).toHaveLength(1);
    expect(fake.calls.abort).toBe(0);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("keeps the first deadline across a short reconnection and honors an extension", async () => {
    let seconds: number | null = 20;
    const { attach } = await startReconnectFixture(() => seconds);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(5000);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    attach.mockRejectedValue(new Error("unavailable"));
    await vi.advanceTimersByTimeAsync(10000);
    seconds = 30;
    await vi.advanceTimersByTimeAsync(5000);
    expect(turnBoundaries()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(9999);
    expect(turnBoundaries()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(turnBoundaries()).toHaveLength(1);
  });

  it("restarts the outage clock after ten stable seconds when connectivity drops again", async () => {
    const { attach, fake } = await startReconnectFixture(() => 30);
    fake.runningIds.add("ses_1");
    fake.messages.set("ses_1", [{ info: { id: fake.lastPrompt!.body.messageID, role: "user" }, parts: [] }]);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(10_500);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    attach.mockRejectedValue(new Error("unavailable"));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(turnBoundaries()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(turnBoundaries()).toHaveLength(1);
  });

  it("retains the first outage clock if confirmed work reconnects for less than ten seconds", async () => {
    const { attach, fake } = await startReconnectFixture(() => 20);
    fake.runningIds.add("ses_1");
    fake.messages.set("ses_1", [{ info: { id: fake.lastPrompt!.body.messageID, role: "user" }, parts: [] }]);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(5000);
    fake.runningIds.delete("ses_1");
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    attach.mockRejectedValue(new Error("unavailable"));
    await vi.advanceTimersByTimeAsync(14_999);
    expect(turnBoundaries()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(turnBoundaries()).toHaveLength(1);
  });

  it("keeps timing an unresolved turn even after the transport is stable", async () => {
    await startReconnectFixture(() => 15);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(turnBoundaries()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(turnBoundaries()).toHaveLength(1);
  });

  it("resets a stable outage clock when activity is confirmed after the stability timer", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "bb-late-recovery-"));
    try {
      const fake = createFakeOpenCode();
      fake.emitIdleAfterPrompt = false;
      const attach = vi.fn(async () => ({ url: fake.client.url, pid: 1, port: 9 }));
      const boot = () => resetBridgeForTests({ dataDir, acquire: () => fake.client, attach,
        getRecoveryTimeoutSeconds: () => 20, write: message => messages.push(message) });
      boot();
      await startLiveTurn(fake);
      const inputId = fake.lastPrompt!.body.messageID as string;
      fake.messages.set("ses_1", [{ info: { id: inputId, role: "user" }, parts: [] }]);
      const record = join(dataDir, "turn-recovery", `${createHash("sha256").update("thr_1").digest("hex")}.json`);
      vi.useFakeTimers();

      await ingestOpenCodeEvent({ type: "server.disconnected" });
      const since = JSON.parse(readFileSync(record, "utf8")).since;
      await vi.advanceTimersByTimeAsync(10_500);
      expect(JSON.parse(readFileSync(record, "utf8")).since).toBe(since);
      expect(turnBoundaries()).toHaveLength(0);

      fake.runningIds.add("ses_1");
      await syncLiveTurnParts("ses_1");
      expect(JSON.parse(readFileSync(record, "utf8"))).not.toHaveProperty("since");
      expect(turnBoundaries()).toHaveLength(0);

      fake.runningIds.delete("ses_1");
      await ingestOpenCodeEvent({ type: "server.disconnected" });
      attach.mockRejectedValue(new Error("unavailable"));
      expect(JSON.parse(readFileSync(record, "utf8")).since).toBe(Date.now());
      await vi.advanceTimersByTimeAsync(19_999);
      expect(turnBoundaries()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "interrupted", providerCheckpointId: inputId })]);
      expect(fake.calls.promptAsync).toBe(1);
      expect(fake.calls.abort).toBe(0);
    } finally {
      resetBridgeForTests();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("retains an unresolved deadline after stable connectivity across a plugin restart", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "bb-unresolved-restart-"));
    try {
      const fake = createFakeOpenCode();
      fake.emitIdleAfterPrompt = false;
      const boot = () => resetBridgeForTests({ dataDir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }),
        getRecoveryTimeoutSeconds: () => 20, write: message => messages.push(message) });
      boot();
      await startLiveTurn(fake);
      const inputId = fake.lastPrompt!.body.messageID as string;
      fake.messages.set("ses_1", [{ info: { id: inputId, role: "user" }, parts: [] }]);
      const record = join(dataDir, "turn-recovery", `${createHash("sha256").update("thr_1").digest("hex")}.json`);
      vi.useFakeTimers();

      await ingestOpenCodeEvent({ type: "server.disconnected" });
      const since = JSON.parse(readFileSync(record, "utf8")).since;
      await vi.advanceTimersByTimeAsync(10_500);
      expect(JSON.parse(readFileSync(record, "utf8")).since).toBe(since);
      boot();
      send({ id: "resume-after-stable", method: "thread/resume", params: sessionParams({ providerThreadId: "ses_1" }) });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(9_499);
      expect(turnBoundaries()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "interrupted", providerCheckpointId: inputId })]);
      expect(fake.calls.promptAsync).toBe(1);
      expect(fake.calls.abort).toBe(0);
    } finally {
      resetBridgeForTests();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("retains an unresolved deadline when the stable transport drops again", async () => {
    const { attach } = await startReconnectFixture(() => 20);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(10_500);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    attach.mockRejectedValue(new Error("unavailable"));
    await vi.advanceTimersByTimeAsync(9_499);
    expect(turnBoundaries()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(turnBoundaries()).toHaveLength(1);
  });

  it("does not resurrect a reset outage clock after a plugin restart", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "bb-cleared-restart-"));
    try {
      const fake = createFakeOpenCode();
      fake.emitIdleAfterPrompt = false;
      const boot = () => resetBridgeForTests({ dataDir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }),
        getRecoveryTimeoutSeconds: () => 20, write: message => messages.push(message) });
      boot();
      await startLiveTurn(fake);
      const inputId = fake.lastPrompt!.body.messageID as string;
      fake.messages.set("ses_1", [{ info: { id: inputId, role: "user" }, parts: [] }]);
      const record = join(dataDir, "turn-recovery", `${createHash("sha256").update("thr_1").digest("hex")}.json`);
      vi.useFakeTimers();

      await ingestOpenCodeEvent({ type: "server.disconnected" });
      await vi.advanceTimersByTimeAsync(10_500);
      fake.runningIds.add("ses_1");
      await syncLiveTurnParts("ses_1");
      expect(JSON.parse(readFileSync(record, "utf8"))).not.toHaveProperty("since");
      boot();
      await vi.advanceTimersByTimeAsync(11_000);
      send({ id: "resume-after-reset", method: "thread/resume", params: sessionParams({ providerThreadId: "ses_1" }) });
      await vi.advanceTimersByTimeAsync(0);
      expect(messages).toContainEqual(expect.objectContaining({ id: "resume-after-reset", result: expect.anything() }));
      expect(turnBoundaries()).toHaveLength(0);
      expect(fake.calls.promptAsync).toBe(1);
      expect(fake.calls.abort).toBe(0);
    } finally {
      resetBridgeForTests();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("keeps waiting without a deadline by default", async () => {
    const { attach } = await startReconnectFixture();
    attach.mockRejectedValue(new Error("unavailable"));
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("does not expire a confirmed pending question after reattachment", async () => {
    const { fake } = await startReconnectFixture(() => 5);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(300);
    await ingestOpenCodeEvent({ type: "question.v2.asked", properties: {
      id: "que_timeout", sessionID: "ses_1",
      questions: [{ question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] }],
    } });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(turnBoundaries()).toHaveLength(0);
    expect(fake.calls.abort).toBe(0);
  });

  it("applies a shorter live setting immediately against elapsed outage time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "timeout-"));
    try {
      const { attach } = await startReconnectFixture(() => readRecoveryTimeout(dir));
      attach.mockRejectedValue(new Error("unavailable"));
      await ingestOpenCodeEvent({ type: "server.disconnected" });
      await vi.advanceTimersByTimeAsync(5000);
      expect(turnBoundaries()).toHaveLength(0);
      await hostEntry.handlers.setRecoveryTimeout({ seconds: "3" }, { experimental_paths: { dataDir: dir, tempDir: dir } } as never);
      await vi.advanceTimersByTimeAsync(100);
      expect(turnBoundaries()).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("increases delays across short-lived streams and resets after stable recovery", async () => {
    const { attach } = await startReconnectFixture();
    for (const delay of [250, 500, 1000, 2000, 4000, 8000, 10000, 10000, 250]) {
      const before = attach.mock.calls.length;
      await ingestOpenCodeEvent({ type: "server.disconnected" });
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(attach).toHaveBeenCalledTimes(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(attach).toHaveBeenCalledTimes(before + 1);
      await vi.advanceTimersByTimeAsync(before === 8 ? 10001 : 15);
    }
  });

  it("stops polling an idle bridge and rediscovers on the next request", async () => {
    const fake = createFakeOpenCode();
    const endpoint = { url: fake.client.url, pid: 1, port: 9 };
    const attach = vi.fn(async () => endpoint);
    resetBridgeForTests({ acquire: () => fake.client, attach, write: message => messages.push(message) });
    send({ id: "first", method: "thread/start", params: sessionParams() });
    await flush();
    vi.useFakeTimers();
    attach.mockRejectedValue(new Error("unavailable"));
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(attach).toHaveBeenCalledTimes(9);
    attach.mockResolvedValue(endpoint);
    send({ id: "second", method: "thread/start", params: sessionParams({ threadId: "next" }) });
    await vi.advanceTimersByTimeAsync(50);
    expect(attach).toHaveBeenCalledTimes(10);
    expect(messages).toContainEqual(expect.objectContaining({ id: "second", result: expect.anything() }));
  });

  it("subscribes on the new port and suppresses warnings after a brief outage", async () => {
    const old = createFakeOpenCode();
    const replacement = createFakeOpenCode();
    const url = "http://127.0.0.1:39123";
    const attach = vi.fn(async () => ({ url, port: 39123, pid: 2 }))
      .mockResolvedValueOnce({ url: old.client.url, port: 9, pid: 1 });
    resetBridgeForTests({ acquire: target => target === url ? replacement.client : old.client,
      attach, write: message => messages.push(message) });
    await startLiveTurn(old);
    replacement.sessions.set("ses_1", { id: "ses_1", directory: "/tmp/a" });
    replacement.messages.set("ses_1", [{ info: { id: old.lastPrompt!.body.messageID, role: "user" }, parts: [] }]);
    replacement.runningIds.add("ses_1");
    vi.useFakeTimers();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(replacement.calls.subscribe).toBe(1);
    expect(replacement.calls.promptAsync).toBe(0);
    expect(threadDeltas().some(delta => delta.kind === "provider.warning")).toBe(false);
  });

  it("warns once during a long outage without requesting a restart or closing the turn", async () => {
    const { attach } = await startReconnectFixture();
    messages.length = 0;
    attach.mockRejectedValue(new Error("unavailable"));
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    const warnings = () => threadDeltas().filter(delta => delta.kind === "provider.warning");
    await vi.advanceTimersByTimeAsync(14999);
    expect(warnings()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(warnings()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60000);
    expect(warnings()).toHaveLength(1);
    expect(messages.some(message => message.method === "provider/recovery")).toBe(false);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("rearms the warning after a stable connection and cancels retries on disposal", async () => {
    const { attach, fake } = await startReconnectFixture();
    const inputId = fake.lastPrompt!.body.messageID as string;
    const warnings = () => threadDeltas().filter(delta => delta.kind === "provider.warning");
    attach.mockRejectedValue(new Error("unavailable"));
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(warnings()).toHaveLength(1);
    fake.messages.set("ses_1", [{ info: { id: inputId, role: "user" }, parts: [] }]);
    fake.runningIds.add("ses_1");
    attach.mockResolvedValue({ url: fake.client.url, pid: 1, port: 9 });
    await vi.advanceTimersByTimeAsync(11_000);
    const warningsAfterRecovery = warnings().length;
    attach.mockRejectedValue(new Error("unavailable"));
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(warnings()).toHaveLength(warningsAfterRecovery + 1);
    const count = attach.mock.calls.length;
    resetBridgeForTests({ attach });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attach).toHaveBeenCalledTimes(count);
  });

  it("rediscovers with backoff and restores SSE without replaying a live prompt", async () => {
    const { fake, attach } = await startReconnectFixture();
    const sent = fake.calls.promptAsync;
    const before = fake.calls.subscribe;
    messages.length = 0;
    attach.mockRejectedValueOnce(new Error("unavailable"));
    await Promise.all([
      ingestOpenCodeEvent({ type: "server.disconnected" }),
      ingestOpenCodeEvent({ type: "server.disconnected" }),
    ]);
    await vi.advanceTimersByTimeAsync(250);
    expect(attach).toHaveBeenCalledTimes(2);
    expect(turnBoundaries()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(attach).toHaveBeenCalledTimes(3);
    expect(fake.calls.subscribe).toBe(before + 1);
    expect(fake.calls.promptAsync).toBe(sent);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("retries when the replacement stream disconnects during subscription", async () => {
    const { fake, attach } = await startReconnectFixture();
    const subscribe = fake.client.subscribe;
    let first = true;
    fake.client.subscribe = async (handler, directory) => {
      const sub = await subscribe(handler, directory);
      if (first) {
        first = false;
        handler({ type: "server.disconnected" });
      }
      return sub;
    };
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    await vi.advanceTimersByTimeAsync(500);
    expect(attach).toHaveBeenCalledTimes(3);
    expect(turnBoundaries()).toHaveLength(0);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("retries a rejected first subscription without needing a disconnect event", async () => {
    const fake = installFake();
    const subscribe = vi.spyOn(fake.client, "subscribe").mockRejectedValueOnce(new Error("unavailable"));
    vi.useFakeTimers();
    send({ id: "first", method: "thread/start", params: sessionParams() });
    await vi.advanceTimersByTimeAsync(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(fake.calls.create).toBe(1);
  });

  it("delivers an answer arriving during history reconciliation after reconnect", async () => {
    const { fake } = await startReconnectFixture();
    const reply = vi.spyOn(fake.client, "replyQuestion");
    await ingestOpenCodeEvent({ type: "question.v2.asked", properties: {
      id: "que_1", sessionID: "ses_1",
      questions: [{ question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] }],
    } });
    const read = fake.client.sessionMessages;
    const duringRead = vi.spyOn(fake.client, "sessionMessages").mockImplementationOnce(async (...params) => {
      send({ id: "oc-q-que_1", result: {
        kind: "user_answer", answers: { "que_1:q1": { selected: ["Yes"] } },
      } });
      return read(...params);
    });
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(500);
    expect(duringRead).toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("does not resend an ambiguously delivered initial prompt", async () => {
    const fake = installFake();
    fake.promptImpl = async () => { throw new Error("session.prompt timed out after 30000ms"); };
    await startLiveTurn(fake);
    expect(fake.calls.promptAsync).toBe(1);
    expect(turnBoundaries()).toHaveLength(0);
    expect(fake.lastPrompt?.body.messageID).toBeTypeOf("string");
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(turnBoundaries()).toHaveLength(0);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("reconciles an accepted prompt and missed idle only after an authoritative terminal marker", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const messageID = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [
      { info: { id: messageID, role: "user" }, parts: [] },
      { info: { id: "assistant_done", role: "assistant", time: { completed: Date.now() } }, parts: [{ type: "text", id: "done", text: "done" }] },
      { info: { id: "terminal", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    vi.useFakeTimers();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(fake.calls.promptAsync).toBe(1);
    expect(turnBoundaries()).toHaveLength(1);
    expect(turnBoundaries()[0]).toMatchObject({ status: "completed" });
  });

  it("auto-approves only under full and writes once (ISC-35)", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    await ingestOpenCodeEvent({
      type: "permission.asked",
      properties: {
        id: "p-full",
        sessionID: "ses_1",
        permission: "bash",
        metadata: { command: "ls" },
      },
    });
    expect(fake.calls.reply).toEqual([{ requestID: "p-full", reply: "once" }]);
  });

  it("auto-approves the next ask after a live stamp to full", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        options: {
          permissionMode: "auto",
          permissionScope: "full",
          approvalReviewer: null,
          permissionEscalation: null,
        },
      }),
    });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        options: {
          permissionMode: "auto",
          permissionScope: "full",
          approvalReviewer: null,
          permissionEscalation: null,
          providerOptions: { agent: "build" },
        },
      }),
    });
    await flush();
    writeLivePermissionMode(fixtureDir, "thr_1", "full");
    await ingestOpenCodeEvent({
      type: "permission.asked",
      properties: {
        id: "p-live-full",
        sessionID: "ses_1",
        permission: "bash",
        metadata: { command: "ls" },
      },
    });
    expect(fake.calls.reply).toEqual([
      { requestID: "p-live-full", reply: "once" },
    ]);
    expect(
      messages.some((message) => message.method === "interaction/request"),
    ).toBe(false);
  });

  it("shows a card on the next ask after a live stamp to accept-edits", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams(),
    });
    await flush();
    writeLivePermissionMode(fixtureDir, "thr_1", "accept-edits");
    await ingestOpenCodeEvent({
      type: "permission.asked",
      properties: {
        id: "p-live-card",
        sessionID: "ses_1",
        permission: "bash",
        metadata: { command: "ls" },
      },
    });
    expect(fake.calls.reply).toEqual([]);
    expect(
      messages.some((message) => message.method === "interaction/request"),
    ).toBe(true);
  });

  it("surfaces a 1.18 permission.updated ask as a card (ISC-33 dialect)", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        options: {
          permissionMode: "accept-edits",
          permissionScope: "full",
          approvalReviewer: null,
          permissionEscalation: null,
        },
      }),
    });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: {
        ...turnParams({
          options: {
            permissionMode: "accept-edits",
            permissionScope: "full",
            approvalReviewer: null,
            permissionEscalation: null,
            providerOptions: { agent: "build" },
          },
        }),
      },
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "permission.updated",
      properties: {
        id: "p-118",
        sessionID: "ses_1",
        type: "bash",
        pattern: "echo *",
        callID: "call_118",
        metadata: { command: "echo ISC33_PERM_PROBE" },
      },
    });
    expect(fake.calls.reply).toEqual([]);
    expect(
      messages.some((message) => message.method === "interaction/request"),
    ).toBe(true);
  });

  it("opens the bash row before the Allow card and keeps later output on it", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        options: {
          permissionMode: "accept-edits",
          permissionScope: "full",
          approvalReviewer: null,
          permissionEscalation: null,
        },
      }),
    });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: {
        ...turnParams({
          options: {
            permissionMode: "accept-edits",
            permissionScope: "full",
            approvalReviewer: null,
            permissionEscalation: null,
            providerOptions: { agent: "build" },
          },
        }),
      },
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "permission.updated",
      properties: {
        id: "p-row",
        sessionID: "ses_1",
        type: "bash",
        callID: "call_row",
        metadata: { command: "echo hi" },
      },
    });
    const deltasOf = (message: Record<string, unknown>) =>
      ((message.params as { deltas?: Array<Record<string, unknown>> } | undefined)
        ?.deltas ?? []);
    const openIndex = messages.findIndex(
      (message) =>
        message.method === "thread/delta" &&
        deltasOf(message).some(
          (delta) =>
            delta.kind === "item.open" &&
            (delta.key as { providerItemId?: string } | undefined)
              ?.providerItemId === "call_row",
        ),
    );
    const cardIndex = messages.findIndex(
      (message) => message.method === "interaction/request",
    );
    expect(openIndex).toBeGreaterThanOrEqual(0);
    expect(cardIndex).toBeGreaterThan(openIndex);
    await ingestOpenCodeEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "prt_row",
          sessionID: "ses_1",
          type: "tool",
          tool: "bash",
          callID: "call_row",
          state: {
            status: "completed",
            input: { command: "echo hi" },
            metadata: { output: "hi\n" },
          },
        },
      },
    });
    const commandOpens = messages.flatMap((message) =>
      message.method === "thread/delta"
        ? deltasOf(message).filter(
            (delta) =>
              delta.kind === "item.open" &&
              (delta.item as { type?: string } | undefined)?.type === "command",
          )
        : [],
    );
    expect(commandOpens).toHaveLength(1);
    expect(
      messages.some(
        (message) =>
          message.method === "thread/delta" &&
          deltasOf(message).some(
            (delta) =>
              delta.kind === "item.close" &&
              (delta.key as { providerItemId?: string } | undefined)
                ?.providerItemId === "call_row",
          ),
      ),
    ).toBe(true);
  });

  it("surfaces a 1.18 permission.v2.asked edit as a card", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        options: {
          permissionMode: "accept-edits",
          permissionScope: "full",
          approvalReviewer: null,
          permissionEscalation: null,
        },
      }),
    });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: {
        ...turnParams({
          options: {
            permissionMode: "accept-edits",
            permissionScope: "full",
            approvalReviewer: null,
            permissionEscalation: null,
            providerOptions: { agent: "build" },
          },
        }),
      },
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "permission.v2.asked",
      properties: {
        id: "per_v2",
        sessionID: "ses_1",
        action: "edit",
        resources: ["scratch/isc33-probe.txt"],
        source: { type: "tool", messageID: "msg_1", callID: "call_v2" },
      },
    });
    expect(fake.calls.reply).toEqual([]);
    expect(
      messages.some((message) => message.method === "interaction/request"),
    ).toBe(true);
  });

  it("does not auto-approve under accept-edits (ISC-36)", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        options: {
          permissionMode: "accept-edits",
          permissionScope: "full",
          approvalReviewer: null,
          permissionEscalation: null,
        },
      }),
    });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: {
        ...turnParams({
          options: {
            permissionMode: "accept-edits",
            permissionScope: "full",
            approvalReviewer: null,
            permissionEscalation: null,
            providerOptions: { agent: "build" },
          },
        }),
      },
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "permission.asked",
      properties: {
        id: "p-edit",
        sessionID: "ses_1",
        permission: "bash",
        metadata: { command: "ls" },
      },
    });
    expect(fake.calls.reply).toEqual([]);
    expect(
      messages.some(
        (message) => message.method === "interaction/request",
      ),
    ).toBe(true);
  });

  it("cards OpenCode question.v2.asked as native user_question", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "turn", method: "turn/start", params: turnParams() });
    await flush();
    const ask = {
      type: "question.v2.asked",
      properties: {
        id: "que_1",
        sessionID: "ses_1",
        questions: [
          {
            question: "Is the plugin done?",
            header: "Done?",
            options: [{ label: "Yes" }, { label: "No" }],
          },
        ],
      },
    };
    await ingestOpenCodeEvent(ask);
    await ingestOpenCodeEvent(ask);
    const request = messages.find(
      (message) => message.method === "interaction/request",
    );
    expect(request).toMatchObject({
      id: "oc-q-que_1",
      params: {
        payload: {
          kind: "user_question",
          questions: [{ id: "que_1:q1", prompt: "Is the plugin done?" }],
        },
      },
    });
    send({
      id: "oc-q-que_1",
      result: {
        kind: "user_answer",
        answers: { "que_1:q1": { selected: ["Yes"] } },
      },
    });
    await ingestOpenCodeEvent(ask);
    await flush();
    expect(
      messages.filter((message) => message.method === "interaction/request"),
    ).toHaveLength(1);
    expect(fake.calls.questionReply).toEqual([
      { requestID: "que_1", answers: [["Yes"]] },
    ]);
    expect(fake.lastQuestionDirectory).toBe("/tmp/a");
  });

  it("cards a question tool part as native user_question", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    fake.client.listPendingQuestions = async (_sessionID, directory) => {
      fake.lastQuestionDirectory = directory;
      return [
        {
          id: "que_stale",
          sessionID: "ses_1",
          questions: [
            {
              question: "Old question?",
              options: [{ label: "Old" }],
            },
          ],
          tool: { messageID: "msg_old", callID: "call_old" },
        },
        {
          id: "que_1",
          sessionID: "ses_1",
          questions: [
            {
              question: "Section name?",
              options: [{ label: "A" }, { label: "B" }],
            },
          ],
          tool: { messageID: "msg_q", callID: "call_q" },
        },
      ];
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "turn", method: "turn/start", params: turnParams() });
    await flush();
    messages.length = 0;
    await ingestOpenCodeEvent({
      type: "message.part.updated",
      properties: {
        sessionID: "ses_1",
        part: {
          id: "prt_q",
          messageID: "msg_q",
          callID: "call_q",
          type: "tool",
          tool: "question",
          state: {
            status: "running",
            input: {
              questions: [
                {
                  question: "Section name?",
                  options: [{ label: "A" }, { label: "B" }],
                },
              ],
            },
          },
        },
      },
    });
    const request = messages.find(
      (message) => message.method === "interaction/request",
    );
    expect(request).toMatchObject({
      id: "oc-q-que_1",
      params: {
        payload: {
          kind: "user_question",
          questions: [{ id: "que_1:q1", prompt: "Section name?" }],
        },
      },
    });
    expect(
      messages.filter((message) => message.method === "interaction/request"),
    ).toHaveLength(1);
    expect(
      messages.some((message) => {
        const deltas = (message.params as { deltas?: Array<{ kind?: string; tool?: string }> })
          ?.deltas;
        return deltas?.some((delta) => delta.tool === "question");
      }),
    ).toBe(false);
    expect(fake.lastQuestionDirectory).toBe("/tmp/a");
  });

  it("delivers an offline question answer once when the connection returns", async () => {
    const fake = installFake();
    const reply = vi.fn(async () => undefined);
    fake.client.replyQuestion = reply;
    await startLiveTurn(fake);
    await ingestOpenCodeEvent({ type: "question.v2.asked", properties: {
      id: "que_1", sessionID: "ses_1",
      questions: [{ question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] }],
    } });
    vi.useFakeTimers();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    const answer = { id: "oc-q-que_1", result: {
      kind: "user_answer", answers: { "que_1:q1": { selected: ["Yes"] } },
    } };
    send(answer);
    send(answer);
    expect(reply).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("retries a saved question only while the same request remains pending across repeated failures", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const ask = {
      id: "que_retry", sessionID: "ses_1",
      questions: [{ question: "Continue?", options: [{ label: "Yes" }] }],
    };
    await ingestOpenCodeEvent({ type: "question.v2.asked", properties: ask });
    const reply = vi.fn(async () => {
      if (reply.mock.calls.length < 3) throw new Error("connection lost");
    });
    const list = vi.fn(async () => {
      if (list.mock.calls.length === 1) throw new Error("connection lost while checking");
      return [ask];
    });
    fake.client.replyQuestion = reply;
    fake.client.listPendingQuestions = list;
    vi.useFakeTimers();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    const answer = { id: "oc-q-que_retry", result: {
      kind: "user_answer", answers: { "que_retry:q1": { selected: ["Yes"] } },
    } };
    send(answer);
    send(answer);
    await vi.advanceTimersByTimeAsync(250);
    expect(reply).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(reply).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(reply).toHaveBeenCalledTimes(3);
    expect(list).toHaveBeenCalledTimes(4); // Includes discovery of missed questions.
    expect(reply.mock.calls.every((args) => JSON.stringify(args).includes('"Yes"'))).toBe(true);
    expect(fake.calls.questionReject).toEqual([]);
    expect(turnBoundaries()).toHaveLength(0);
    send(answer);
    await vi.advanceTimersByTimeAsync(1000);
    expect(reply).toHaveBeenCalledTimes(3);
  });

  it("keeps an in-flight answer across a reconnect without concurrent or duplicate sends", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const ask = {
      id: "que_inflight", sessionID: "ses_1",
      questions: [{ question: "Continue?", options: [{ label: "Yes" }] }],
    };
    await ingestOpenCodeEvent({ type: "question.v2.asked", properties: ask });
    let rejectWrite!: (error: Error) => void;
    const reply = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectWrite = reject; }));
    const list = vi.fn(async () => [ask]);
    fake.client.replyQuestion = reply;
    fake.client.listPendingQuestions = list;
    vi.useFakeTimers();
    send({ id: "oc-q-que_inflight", result: {
      kind: "user_answer", answers: { "que_inflight:q1": { selected: ["Yes"] } },
    } });
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(reply).toHaveBeenCalledTimes(1);
    rejectWrite(new Error("old write failed"));
    await vi.advanceTimersByTimeAsync(500);
    expect(reply).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenCalledTimes(2); // Includes discovery of missed questions.
    expect(fake.calls.questionReject).toEqual([]);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("does not repeat a question answer when the server accepted it but the reply was lost", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const ask = {
      id: "que_accepted", sessionID: "ses_1",
      questions: [{ question: "Continue?", options: [{ label: "Yes" }] }],
    };
    await ingestOpenCodeEvent({ type: "question.v2.asked", properties: ask });
    const reply = vi.fn(async () => { throw new Error("response lost"); });
    const list = vi.fn(async () => [{ ...ask, id: "another_question" }]);
    fake.client.replyQuestion = reply;
    fake.client.listPendingQuestions = list;
    vi.useFakeTimers();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    send({ id: "oc-q-que_accepted", result: {
      kind: "user_answer", answers: { "que_accepted:q1": { selected: ["Yes"] } },
    } });
    await vi.advanceTimersByTimeAsync(750);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(2); // Includes discovery of missed questions.
    expect(fake.calls.questionReject).toEqual([]);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("retains an uncertain answer when the pending snapshot is invalid", async () => {
    const fake = installFake();
    await startLiveTurn(fake);
    const ask = {
      id: "que_invalid", sessionID: "ses_1",
      questions: [{ question: "Continue?", options: [{ label: "Yes" }] }],
    };
    await ingestOpenCodeEvent({ type: "question.v2.asked", properties: ask });
    const reply = vi.fn(async () => {
      if (reply.mock.calls.length === 1) throw new Error("response lost");
    });
    const list = vi.fn(async (): Promise<unknown[]> =>
      list.mock.calls.length === 1 ? [{}] : [ask]);
    fake.client.replyQuestion = reply;
    fake.client.listPendingQuestions = list;
    vi.useFakeTimers();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    send({ id: "oc-q-que_invalid", result: {
      kind: "user_answer", answers: { "que_invalid:q1": { selected: ["Yes"] } },
    } });
    await vi.advanceTimersByTimeAsync(750);
    expect(reply).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(reply).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenCalledTimes(3); // Includes discovery of missed questions.
    expect(fake.calls.questionReject).toEqual([]);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it.each([false, true])("reconciles an offline permission through repeated drops (accepted=%s)", async (accepted) => {
    const fake = installFake();
    writeLivePermissionMode(fixtureDir, "thr_1", "accept-edits");
    await startLiveTurn(fake);
    const ask = { id: "p_retry", sessionID: "ses_1", permission: "bash", metadata: { command: "ls" } };
    await ingestOpenCodeEvent({ type: "permission.asked", properties: ask });
    const reply = vi.fn(async (_args: Parameters<FakeOpenCode["client"]["replyPermission"]>[0]) => {
      if (reply.mock.calls.length === 1) throw new Error("response lost");
    });
    const other = { ...ask, id: "p_other" };
    const list = vi.fn(async () => {
      if (list.mock.calls.length === 1) throw new Error("list unavailable");
      return accepted ? [other] : [ask];
    });
    fake.client.replyPermission = reply;
    fake.client.listPendingPermissions = list;
    vi.useFakeTimers();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    const answer = { id: "oc-perm-p_retry", result: { decision: "allow_once" } };
    send(answer);
    send(answer);
    await vi.advanceTimersByTimeAsync(250);
    expect(reply).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(reply).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(reply).toHaveBeenCalledTimes(accepted ? 1 : 2);
    expect(reply.mock.calls.every(([args]) => args.reply === "once")).toBe(true);
    expect(turnBoundaries()).toHaveLength(0);
    send(answer);
    await vi.advanceTimersByTimeAsync(1000);
    expect(reply).toHaveBeenCalledTimes(accepted ? 1 : 2);
  });

  it("does not lose a different buffered permission when a sibling tool is rejected", async () => {
    const fake = installFake();
    writeLivePermissionMode(fixtureDir, "thr_1", "accept-edits");
    await startLiveTurn(fake);
    const ask = { id: "p_other", sessionID: "ses_1", permission: "bash", metadata: { command: "pwd" } };
    await ingestOpenCodeEvent({ type: "permission.asked", properties: ask });
    vi.useFakeTimers();
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    send({ id: "oc-perm-p_other", result: { decision: "allow_once" } });
    await ingestOpenCodeEvent({ type: "message.part.updated", properties: {
      sessionID: "ses_1", part: { type: "tool", tool: "bash", state: { status: "error", error: "rejected permission" } },
    } });
    await vi.advanceTimersByTimeAsync(250);
    expect(fake.calls.reply).toEqual([{ requestID: "p_other", reply: "once" }]);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("retains a permission answer received while idle is checking the card", async () => {
    const fake = installFake();
    writeLivePermissionMode(fixtureDir, "thr_1", "accept-edits");
    await startLiveTurn(fake);
    const ask = { id: "p_idle", sessionID: "ses_1", permission: "bash", metadata: { command: "pwd" } };
    await ingestOpenCodeEvent({ type: "permission.asked", properties: ask });
    let finishList!: (asks: unknown[]) => void;
    fake.client.listPendingPermissions = () => new Promise((resolve) => { finishList = resolve; });
    let rejectReply!: (error: Error) => void;
    const reply = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectReply = reject; }));
    fake.client.replyPermission = reply;
    vi.useFakeTimers();
    const idle = ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    send({ id: "oc-perm-p_idle", result: { decision: "allow_once" } });
    finishList([]);
    await idle;
    expect(turnBoundaries()).toHaveLength(0);
    expect(reply).toHaveBeenCalledTimes(1);
    fake.client.listPendingPermissions = async () => [ask];
    rejectReply(new Error("response lost"));
    await vi.advanceTimersByTimeAsync(250);
    expect(reply).toHaveBeenCalledTimes(2);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("retains a failed question reply without rejecting the question or failing the turn", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    fake.client.replyQuestion = async () => {
      throw new Error("reply unavailable");
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "turn", method: "turn/start", params: turnParams() });
    await flush();
    await ingestOpenCodeEvent({
      type: "question.v2.asked",
      properties: {
        id: "que_1",
        sessionID: "ses_1",
        questions: [
          {
            question: "Continue?",
            options: [{ label: "Yes" }, { label: "No" }],
          },
        ],
      },
    });
    send({
      id: "oc-q-que_1",
      result: {
        kind: "user_answer",
        answers: { "que_1:q1": { selected: ["Yes"] } },
      },
    });
    await flush();
    expect(fake.calls.questionReject).toEqual([]);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("routes a listed /command through session.command (ISC-81)", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        input: [{ type: "text", text: "/init repo", mentions: [] }],
      }),
    });
    await flush();
    expect(fake.calls.prompt).toBe(0);
    expect(fake.calls.command).toEqual([
      {
        id: "ses_1",
        body: { command: "init", arguments: "repo", agent: "build" },
      },
    ]);
  });

  it("reconciles an acknowledged slash command after losing the idle event", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    fake.messages.set("ses_1", [{ info: { id: "old", role: "assistant" }, parts: [] }]);
    fake.client.sessionCommand = async () => {
      fake.calls.command.push({ id: "ses_1", body: { command: "init" } });
      fake.messages.get("ses_1")!.push(
        { info: { id: "cmd_user", role: "user" }, parts: [] },
        { info: { id: "cmd_assistant", role: "assistant", time: { completed: 2 } }, parts: [] },
        { info: { id: "cmd_terminal", role: "idle", outcome: "succeeded" }, parts: [] },
      );
    };
    vi.useFakeTimers();
    send({ id: "turn", method: "turn/start", params: turnParams({
      input: [{ type: "text", text: "/init repo", mentions: [] }],
    }) });
    await vi.advanceTimersByTimeAsync(0);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(250);
    expect(fake.calls.command).toHaveLength(1);
    expect(fake.calls.promptAsync).toBe(0);
    expect(turnBoundaries()).toHaveLength(1);
    expect(turnBoundaries()[0]).toMatchObject({ status: "completed", providerCheckpointId: "cmd_user" });
  });

  it("does not repeat an accepted slash command across disconnects when its identity is unavailable", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    fake.messages.set("ses_1", [
      { info: { id: "old_user", role: "user" }, parts: [] },
      { info: { id: "old_assistant", role: "assistant", time: { completed: 1 } }, parts: [] },
    ]);
    const command = vi.fn(async () => {
      fake.messages.get("ses_1")!.push(
        { info: { id: "cmd_user", role: "user" }, parts: [{ type: "text", text: "/init repo" }] },
        { info: { id: "cmd_assistant", role: "assistant", time: { completed: 2 } }, parts: [{ type: "text", id: "cmd_text", text: "initialized" }] },
      );
      throw new Error("response lost");
    });
    fake.client.sessionCommand = command;
    let historyFailures = 2;
    const originalMessages = fake.client.sessionMessages;
    fake.client.sessionMessages = async (...args) => {
      if (command.mock.calls.length && historyFailures-- > 0) throw new Error("disconnected again");
      return originalMessages(...args);
    };
    vi.useFakeTimers();
    send({ id: "turn", method: "turn/start", params: turnParams({
      input: [{ type: "text", text: "/init repo", mentions: [] }],
    }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(command).toHaveBeenCalledTimes(1);
    expect(turnBoundaries()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(250);
    expect(turnBoundaries()).toHaveLength(0);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(500);
    expect(turnBoundaries()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(800);
    await syncLiveTurnParts("ses_1");
    expect(command).toHaveBeenCalledTimes(1);
    expect(fake.calls.promptAsync).toBe(0);
    expect(turnBoundaries()).toHaveLength(0);
    await ingestOpenCodeEvent({ type: "session.status", properties: { sessionID: "ses_1", status: { type: "busy" } } });
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("keeps an ambiguous slash command open when only older history and idle are visible", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    fake.messages.set("ses_1", [
      { info: { id: "old_user", role: "user" }, parts: [] },
      { info: { id: "old_assistant", role: "assistant", time: { completed: 1 } }, parts: [] },
    ]);
    const command = vi.fn(async () => { throw new Error("response lost"); });
    fake.client.sessionCommand = command;
    vi.useFakeTimers();
    send({ id: "turn", method: "turn/start", params: turnParams({
      input: [{ type: "text", text: "/init repo", mentions: [] }],
    }) });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(250);
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    await vi.advanceTimersByTimeAsync(500);
    expect(command).toHaveBeenCalledTimes(1);
    expect(fake.calls.promptAsync).toBe(0);
    expect(turnBoundaries()).toHaveLength(0);
    fake.messages.get("ses_1")!.push(
      { info: { id: "cmd_user", role: "user" }, parts: [] },
      { info: { id: "cmd_assistant", role: "assistant", time: { completed: 2 } }, parts: [] },
    );
    await syncLiveTurnParts("ses_1");
    expect(turnBoundaries()).toHaveLength(0);
    await ingestOpenCodeEvent({ type: "session.status", properties: { sessionID: "ses_1", status: { type: "busy" } } });
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(turnBoundaries()).toHaveLength(0);
    expect(command).toHaveBeenCalledTimes(1);
  });

  it("does not infer an ambiguous slash command from unrelated activity across another disconnection", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    fake.messages.set("ses_1", [{ info: { id: "old", role: "assistant" }, parts: [] }]);
    const command = vi.fn(async () => { throw new Error("response lost"); });
    fake.client.sessionCommand = command;
    vi.useFakeTimers();
    send({ id: "turn", method: "turn/start", params: turnParams({
      input: [{ type: "text", text: "/init repo", mentions: [] }],
    }) });
    await vi.advanceTimersByTimeAsync(0);
    fake.runningIds.add("ses_1");
    fake.messages.get("ses_1")!.push({ info: { id: "cmd_user", role: "user" }, parts: [] });
    await vi.advanceTimersByTimeAsync(250);
    expect(turnBoundaries()).toHaveLength(0);
    await ingestOpenCodeEvent({ type: "server.disconnected" });
    fake.runningIds.delete("ses_1");
    fake.messages.get("ses_1")!.push({
      info: { id: "cmd_assistant", role: "assistant", time: { completed: 2 } }, parts: [],
    });
    await vi.advanceTimersByTimeAsync(500);
    await syncLiveTurnParts("ses_1");
    expect(command).toHaveBeenCalledTimes(1);
    expect(fake.calls.promptAsync).toBe(0);
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("posts the composer model on listed session.command", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        input: [{ type: "text", text: "/init repo", mentions: [] }],
        options: {
          ...fullOptions,
          model: "openai/gpt-5.6",
          providerOptions: { agent: "build" },
        },
      }),
    });
    await flush();
    expect(fake.calls.prompt).toBe(0);
    expect(fake.calls.command).toEqual([
      {
        id: "ses_1",
        body: {
          command: "init",
          arguments: "repo",
          agent: "build",
          model: "openai/gpt-5.6",
        },
      },
    ]);
  });

  it("does not route a slash send that also has an attachment (ISC-83)", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        input: [
          { type: "text", text: "/init", mentions: [] },
          { type: "localFile", path: "/tmp/note.md", name: "note.md" },
        ],
      }),
    });
    await flush();
    expect(fake.calls.command).toEqual([]);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("forwards an unknown slash as a prompt (ISC-82)", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        input: [{ type: "text", text: "/not-a-command", mentions: [] }],
      }),
    });
    await flush();
    expect(fake.calls.command).toEqual([]);
    expect(fake.lastPrompt?.body).toMatchObject({
      parts: [{ type: "text", text: "/not-a-command" }],
    });
  });

  it("advertises skills configuration before accepting BB skill roots", async () => {
    installFake();
    send({ id: "initialize", method: "initialize", params: {} });
    expect(messages.find((message) => message.id === "initialize")).toMatchObject({
      result: { capabilities: { skills: { configure: true } } },
    });
  });

  it("appends BB skills after skills/configure (ISC-84, ISC-85)", async () => {
    const fake = installFake();
    send({
      id: "skills",
      method: "skills/configure",
      params: {
        roots: [
          {
            id: "plugin",
            path: "/tmp/bb-skills",
            skills: [{ name: "bb-cli", description: "Use bb" }],
          },
        ],
      },
    });
    await flush();
    expect(messages.find((message) => message.id === "skills")).toMatchObject({
      result: { ok: true },
    });
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        input: [{ type: "text", text: "hello", mentions: [] }],
      }),
    });
    await flush();
    const texts = (fake.lastPrompt?.body.parts as Array<{ text?: string }>) ?? [];
    expect(texts.some((part) => part.text?.includes("bb-cli: Use bb"))).toBe(
      false,
    );
    expect(String(fake.lastPrompt?.body.system ?? "")).toContain("bb-cli: Use bb");
  });

  it("forwards @subagent text unchanged (ISC-77)", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        input: [{ type: "text", text: "ask @general to look", mentions: [] }],
      }),
    });
    await flush();
    expect(fake.lastPrompt?.body).toMatchObject({
      agent: "build",
      parts: [{ type: "text", text: "ask @general to look" }],
    });
    expect(fake.calls.create).toBe(1);
  });

  it("lists OpenCode models and never agent ids (ISC-27, ISC-27.1)", async () => {
    const fake = installFake();
    send({
      id: "models",
      method: "model/list",
      params: { cwd: "/tmp/a" },
    });
    await flush();
    const result = messages.find((message) => message.id === "models")?.result as {
      models?: Array<{ id: string }>;
    };
    const ids = (result?.models ?? []).map((model) => model.id);
    expect(ids).toContain("opencode/gpt-4.1");
    expect(ids).not.toContain("build");
    expect(ids).not.toContain("plan");
    const names = (result?.models ?? []).map(
      (model) => (model as { displayName?: string }).displayName,
    );
    expect(names).toContain("opencode/gpt-4.1");
    expect(fake.lastProvidersDirectory).toBe("/tmp/a");
    expect(fake.lastConfigDirectory).toBe("/tmp/a");
  });

  it("runs a root asked for a subagent as that subagent on its own model", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        options: {
          ...fullOptions,
          providerOptions: { agent: "general" },
        },
      }),
    });
    await flush();
    expect(fake.lastPrompt?.body).toMatchObject({
      agent: "general",
      model: { providerID: "openai", modelID: "gpt-6-luna" },
      variant: "xhigh",
    });
  });

  it("keeps a manually picked model once the session already runs the helper agent", async () => {
    const fake = installFake();
    const getSession = fake.client.getSession.bind(fake.client);
    fake.client.getSession = async (id: string) => ({
      ...(await getSession(id)),
      agent: "general",
    });
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        options: {
          ...fullOptions,
          model: "anthropic/claude-sonnet-5-5",
          providerOptions: { agent: "general" },
        },
      }),
    });
    await flush();
    expect(fake.lastPrompt?.body).toMatchObject({
      agent: "general",
      model: { providerID: "anthropic", modelID: "claude-sonnet-5-5" },
    });
  });

  it("finds a global agent a still-loading worktree has not listed yet", async () => {
    const fake = installFake();
    const builtins = fake.agents.filter((agent) => agent.mode !== "subagent");
    fake.client.agents = async (directory?: string) =>
      directory
        ? builtins
        : [...builtins, { name: "qa", mode: "subagent", model: "openai/gpt-6-luna" }];
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        options: { ...fullOptions, providerOptions: { agent: "qa" } },
      }),
    });
    await flush();
    expect(fake.lastPrompt?.body).toMatchObject({
      agent: "qa",
      model: { providerID: "openai", modelID: "gpt-6-luna" },
    });
  });

  it("does not approve unknown permission asks under full (ISC-64)", async () => {
    const fake = installFake();
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams(),
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "permission.asked",
      properties: { permission: "bash" },
    });
    expect(fake.calls.reply).toEqual([]);
  });

  it("does not reject an unmappable ask that still has an id", async () => {
    const fake = installFake();
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams(),
    });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams(),
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "permission.asked",
      properties: { id: "p-bad", sessionID: "ses_1" },
    });
    expect(fake.calls.reply).toEqual([]);
  });

  it("waits for the bash command instead of rejecting an empty ask", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    const accept = {
      permissionMode: "accept-edits",
      permissionScope: "full",
      approvalReviewer: null,
      permissionEscalation: null,
    };
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({ options: accept }),
    });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        options: { ...accept, providerOptions: { agent: "build" } },
      }),
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "permission.asked",
      properties: { id: "p-wait", sessionID: "ses_1", permission: "bash" },
    });
    expect(fake.calls.reply).toEqual([]);
    expect(
      messages.some((message) => message.method === "interaction/request"),
    ).toBe(false);
    await ingestOpenCodeEvent({
      type: "permission.updated",
      properties: {
        id: "p-wait",
        sessionID: "ses_1",
        type: "bash",
        callID: "call_wait",
        metadata: { command: "echo SMOKE" },
      },
    });
    expect(fake.calls.reply).toEqual([]);
    expect(
      messages.some((message) => message.method === "interaction/request"),
    ).toBe(true);
  });

  it("does not reject a dropped foreign permission ask", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "go", mentions: [] }] }),
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "permission.asked",
      properties: {
        id: "p-foreign",
        sessionID: "ses_other",
        permission: "bash",
        metadata: { command: "ls" },
      },
    });
    expect(fake.calls.reply).toEqual([]);
  });

  it("does not settle a live turn while a permission card is open", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    const accept = {
      permissionMode: "accept-edits",
      permissionScope: "full",
      approvalReviewer: null,
      permissionEscalation: null,
    };
    send({ id: "start", method: "thread/start", params: sessionParams({ options: accept }) });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        options: { ...accept, providerOptions: { agent: "build" } },
      }),
    });
    await flush();
    const ask = {
      id: "p-card",
      sessionID: "ses_1",
      permission: "bash",
      metadata: { command: "echo SMOKE" },
    };
    fake.pendingPermissions = [ask];
    await ingestOpenCodeEvent({
      type: "permission.asked",
      properties: ask,
    });
    messages.length = 0;
    await ingestOpenCodeEvent({
      type: "session.idle",
      properties: { sessionID: "ses_1" },
    });
    await flush();
    expect(
      messages.some((message) => {
        const deltas = (message.params as { deltas?: Array<{ kind: string }> })?.deltas;
        return deltas?.some((delta) => delta.kind === "turn.boundary");
      }),
    ).toBe(false);
  });

  it("settles when OpenCode idles after a ghost permission card", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    const accept = {
      permissionMode: "accept-edits",
      permissionScope: "full",
      approvalReviewer: null,
      permissionEscalation: null,
    };
    send({ id: "start", method: "thread/start", params: sessionParams({ options: accept }) });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        options: { ...accept, providerOptions: { agent: "build" } },
      }),
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "permission.asked",
      properties: {
        id: "p-ghost",
        sessionID: "ses_1",
        permission: "bash",
        metadata: { command: "echo SMOKE" },
      },
    });
    messages.length = 0;
    await ingestOpenCodeEvent({
      type: "session.idle",
      properties: { sessionID: "ses_1" },
    });
    await flush();
    expect(
      messages.some((message) => {
        const deltas = (message.params as { deltas?: Array<{ kind: string }> })?.deltas;
        return deltas?.some((delta) => delta.kind === "turn.boundary");
      }),
    ).toBe(true);
    expect(fake.calls.reply).toEqual([]);
  });

  it("forwards BB reasoningLevel as OpenCode variant", async () => {
    const fake = installFake();
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams(),
    });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        options: {
          ...fullOptions,
          reasoningLevel: "high",
          providerOptions: { agent: "build" },
        },
      }),
    });
    await flush();
    expect(fake.lastPrompt?.body).toMatchObject({ variant: "high" });
  });

  it("bind-only adopt hydrates without prompting", async () => {
    const fake = installFake();
    fake.sessions.set("child", { id: "child", directory: "/tmp/a" });
    fake.messages.set("child", [
      {
        info: { id: "m1", role: "user" },
        parts: [{ type: "text", text: "explore" }],
      },
    ]);
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        input: [{ type: "text", text: "seed", mentions: [] }],
        options: {
          ...fullOptions,
          providerOptions: { adoptSessionId: "child", bindOnly: true },
        },
      }),
    });
    await flush();
    expect(fake.calls.create).toBe(0);
    expect(fake.calls.prompt).toBe(0);
    const kinds = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<{ kind: string }> })?.deltas ?? []
      ).map((delta) => delta.kind);
    });
    expect(kinds).toContain("turn.open");
    expect(fake.calls.prompt).toBe(0);
  });

  it("re-hydrating a Task child shows its prompt once and keeps later turns", async () => {
    const fake = installFake();
    fake.sessions.set("child", { id: "child", directory: "/tmp/a", parentID: "parent" });
    fake.messages.set("child", [
      {
        info: { id: "m1", role: "user" },
        parts: [{ type: "text", text: "You are a subagent spawned by another session.\nexplore" }],
      },
      { info: { id: "a1", role: "assistant" }, parts: [{ id: "t1", type: "text", text: "done" }] },
      { info: { id: "m2", role: "user" }, parts: [{ type: "text", text: "and more" }] },
    ]);
    // No bindOnly: the path a restarted plugin takes, with no in-memory seed.
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        options: { ...fullOptions, providerOptions: { adoptSessionId: "child" } },
      }),
    });
    await flush();
    const inputs = messages.flatMap((message) =>
      message.method === "thread/delta"
        ? ((message.params as { deltas?: Array<{ kind: string; text?: string }> }).deltas ?? [])
            .filter((delta) => delta.kind === "input.provider")
            .map((delta) => delta.text)
        : [],
    );
    expect(inputs).toEqual(["and more"]);
  });

  it("bind-only running child stays open until idle", async () => {
    const fake = installFake();
    fake.sessions.set("child", { id: "child", directory: "/tmp/a" });
    fake.messages.set("child", []);
    fake.runningIds.add("child");
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        threadId: "thr_child",
        input: [{ type: "text", text: "seed", mentions: [] }],
        options: {
          ...fullOptions,
          providerOptions: { adoptSessionId: "child", bindOnly: true },
        },
      }),
    });
    await flush();
    expect(fake.calls.prompt).toBe(0);
    const beforeIdle = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<{ kind: string }> })?.deltas ?? []
      ).map((delta) => delta.kind);
    });
    expect(beforeIdle).toContain("turn.open");
    expect(beforeIdle).not.toContain("turn.boundary");
    await ingestOpenCodeEvent({
      type: "session.idle",
      properties: { sessionID: "child" },
    });
    const afterIdle = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<{ kind: string }> })?.deltas ?? []
      ).map((delta) => delta.kind);
    });
    expect(afterIdle).toContain("turn.boundary");
  });

  it("does not dispatch another worker into a bind-only child during recovery", async () => {
    const fake = installFake();
    fake.runningIds.add("child");
    fake.sessions.set("child", { id: "child", directory: "/tmp/a" });
    fake.messages.set("child", [{ info: { id: "child_input", role: "user" }, parts: [] }]);
    send({ id: "start-child", method: "thread/start", params: sessionParams({
      threadId: "thr_child", input: [{ type: "text", text: "seed", mentions: [] }],
      options: { ...fullOptions, providerOptions: { adoptSessionId: "child", bindOnly: true } },
    }) });
    await flush();
    send({ id: "seed-child", method: "turn/start", params: turnParams({ threadId: "thr_child", providerThreadId: "child" }) });
    await flush();
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "child", reason: "shutdown" } });
    send({ id: "retry-child", method: "turn/start", params: turnParams({ threadId: "thr_child", providerThreadId: "child", clientRequestId: "retry" }) });
    await flush();
    expect(messages).toContainEqual(expect.objectContaining({ id: "retry-child", error: expect.objectContaining({ message: expect.stringMatching(/active|queued/i) }) }));
    expect(turnBoundaries()).toHaveLength(0);
    expect(fake.calls.promptAsync).toBe(0);
    expect(fake.calls.create).toBe(0);
  });

  it("keeps a bound child open through reconnect until its recovered terminal is visible", async () => {
    const fake = installFake();
    fake.runningIds.add("child");
    fake.sessions.set("child", { id: "child", directory: "/tmp/a" });
    fake.messages.set("child", [{ info: { id: "child_input", role: "user" }, parts: [] }]);
    send({ id: "start-child", method: "thread/start", params: sessionParams({
      threadId: "thr_child", input: [{ type: "text", text: "seed", mentions: [] }],
      options: { ...fullOptions, providerOptions: { adoptSessionId: "child", bindOnly: true } },
    }) });
    await flush();
    send({ id: "seed-child", method: "turn/start", params: turnParams({ threadId: "thr_child", providerThreadId: "child" }) });
    await flush();
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "child", reason: "shutdown" } });
    fake.runningIds.delete("child");
    fake.messages.set("child", [
      { info: { id: "child_input", role: "user" }, parts: [] },
      { info: { id: "answer", role: "assistant" }, parts: [{ type: "text", id: "answer:t0", text: "working" }] },
    ]);
    await syncLiveTurnParts("child");
    expect(turnBoundaries()).toHaveLength(0);
    fake.messages.set("child", [
      ...fake.messages.get("child")!,
      { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    const state = createV2EventState();
    for (const event of translateV2Event(state, { id: "evt_done", type: "session.execution.succeeded", data: { sessionID: "child" } })) {
      await ingestOpenCodeEvent(event);
      await ingestOpenCodeEvent(event);
    }
    expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "completed" })]);
    expect(fake.calls.promptAsync).toBe(0);
  });

  it("keeps a bound child owned through a plugin restart during the idle restart gap", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "bb-bound-recovery-"));
    try {
      const fake = createFakeOpenCode();
      fake.runningIds.add("child");
      fake.sessions.set("child", { id: "child", directory: "/tmp/a" });
      fake.messages.set("child", [{ info: { id: "msg_child_input", role: "user" }, parts: [] }]);
      const boot = () => resetBridgeForTests({ dataDir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => messages.push(message) });
      boot();
      send({ id: "start-child", method: "thread/start", params: sessionParams({
        threadId: "thr_child", input: [{ type: "text", text: "seed", mentions: [] }],
        options: { ...fullOptions, providerOptions: { adoptSessionId: "child", bindOnly: true } },
      }) });
      await flush();
      send({ id: "seed-child", method: "turn/start", params: turnParams({ threadId: "thr_child", providerThreadId: "child" }) });
      await flush();
      await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "child", reason: "shutdown" } });
      fake.runningIds.delete("child");
      boot();
      messages.length = 0;
      send({ id: "resume-child", method: "thread/resume", params: sessionParams({ threadId: "thr_child", providerThreadId: "child" }) });
      await flush();
      send({ id: "retry-child", method: "turn/start", params: turnParams({ threadId: "thr_child", providerThreadId: "child", clientRequestId: "retry" }) });
      await flush();
      expect(messages).toContainEqual(expect.objectContaining({ id: "retry-child", error: expect.objectContaining({ message: expect.stringMatching(/active|queued/i) }) }));
      expect(turnBoundaries()).toHaveLength(0);
      expect(fake.calls.promptAsync).toBe(0);
      expect(fake.calls.create).toBe(0);
      await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "child" } });
      expect(turnBoundaries()).toHaveLength(0);
      fake.messages.set("child", [
        { info: { id: "msg_child_input", role: "user" }, parts: [] },
        { info: { id: "answer", role: "assistant" }, parts: [{ type: "text", id: "answer:t0", text: "recovered child" }] },
        { info: { id: "msg_child_done", role: "idle", outcome: "succeeded" }, parts: [] },
      ]);
      const state = createV2EventState();
      for (const event of translateV2Event(state, { id: "evt_child_done", type: "session.execution.succeeded", data: { sessionID: "child" } })) {
        await ingestOpenCodeEvent(event);
        await ingestOpenCodeEvent(event);
      }
      expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "completed" })]);
      expect(threadDeltas().filter(delta => delta.kind === "item.textDelta").map(delta => delta.text)).toContain("recovered child");
    } finally {
      resetBridgeForTests();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("recovers a bound child's result from history when completion was missed during plugin restart", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "bb-bound-history-"));
    try {
      const fake = createFakeOpenCode();
      fake.runningIds.add("child");
      fake.sessions.set("child", { id: "child", directory: "/tmp/a" });
      fake.messages.set("child", [{ info: { id: "msg_original", role: "user" }, parts: [] }]);
      const boot = () => resetBridgeForTests({ dataDir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => messages.push(message) });
      boot();
      send({ id: "start-child", method: "thread/start", params: sessionParams({
        threadId: "thr_child", input: [{ type: "text", text: "seed", mentions: [] }],
        options: { ...fullOptions, providerOptions: { adoptSessionId: "child", bindOnly: true } },
      }) });
      await flush();
      send({ id: "seed-child", method: "turn/start", params: turnParams({ threadId: "thr_child", providerThreadId: "child" }) });
      await flush();
      await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "child", reason: "shutdown" } });
      fake.runningIds.delete("child");
      fake.messages.set("child", [
        { info: { id: "msg_original", role: "user" }, parts: [] },
        { info: { id: "answer", role: "assistant" }, parts: [{ type: "text", id: "answer:t0", text: "history result" }] },
        { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
      ]);
      fake.client.sessionLog = async () => ({ retained: true, events: [
        { type: "session.inbox.delivered", data: { inboxID: "msg_original" } },
        { type: "session.execution.succeeded", id: "evt_done" },
      ] });
      boot();
      messages.length = 0;
      send({ id: "resume-child", method: "thread/resume", params: sessionParams({ threadId: "thr_child", providerThreadId: "child" }) });
      await flush();
      expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "completed" })]);
      expect(threadDeltas().filter(delta => delta.kind === "item.textDelta").map(delta => delta.text)).toContain("history result");
      expect(fake.calls.promptAsync).toBe(0);
      expect(fake.calls.create).toBe(0);
    } finally {
      resetBridgeForTests();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("keeps a bound child open when a retained interruption reason is not a string", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "bb-bound-invalid-reason-"));
    try {
      const fake = createFakeOpenCode();
      fake.runningIds.add("child");
      fake.sessions.set("child", { id: "child", directory: "/tmp/a" });
      fake.messages.set("child", [{ info: { id: "msg_original", role: "user" }, parts: [] }]);
      const boot = () => resetBridgeForTests({ dataDir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => messages.push(message) });
      boot();
      send({ id: "start-child", method: "thread/start", params: sessionParams({
        threadId: "thr_child", input: [{ type: "text", text: "seed", mentions: [] }],
        options: { ...fullOptions, providerOptions: { adoptSessionId: "child", bindOnly: true } },
      }) });
      await flush();
      await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "child", reason: "shutdown" } });
      fake.runningIds.delete("child");
      fake.messages.set("child", [
        { info: { id: "msg_original", role: "user" }, parts: [] },
        { info: { id: "msg_done", role: "idle", outcome: "interrupted" }, parts: [] },
      ]);
      fake.client.sessionLog = async () => ({ retained: true, events: [
        { type: "session.inbox.delivered", data: { inboxID: "msg_original" } },
        { type: "session.execution.interrupted", id: "evt_done", data: { reason: ["user"] } },
      ] });
      boot();
      messages.length = 0;
      send({ id: "resume-child", method: "thread/resume", params: sessionParams({ threadId: "thr_child", providerThreadId: "child" }) });
      await flush();
      await syncLiveTurnParts("child");
      expect(turnBoundaries()).toHaveLength(0);
      expect(fake.calls.promptAsync).toBe(0);
      expect(fake.calls.abort).toBe(0);
    } finally {
      resetBridgeForTests();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("keeps a bound child open when its terminal projection has a newer log entry", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "bb-bound-conflict-"));
    try {
      const fake = createFakeOpenCode();
      fake.runningIds.add("child");
      fake.sessions.set("child", { id: "child", directory: "/tmp/a" });
      fake.messages.set("child", [{ info: { id: "msg_original", role: "user" }, parts: [] }]);
      const boot = () => resetBridgeForTests({ dataDir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => messages.push(message) });
      boot();
      send({ id: "start-child", method: "thread/start", params: sessionParams({
        threadId: "thr_child", input: [{ type: "text", text: "seed", mentions: [] }],
        options: { ...fullOptions, providerOptions: { adoptSessionId: "child", bindOnly: true } },
      }) });
      await flush();
      await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "child", reason: "shutdown" } });
      fake.runningIds.delete("child");
      fake.messages.set("child", [
        { info: { id: "msg_original", role: "user" }, parts: [] },
        { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
      ]);
      fake.client.sessionLog = async () => ({ retained: true, events: [
        { type: "session.inbox.delivered", data: { inboxID: "msg_original" } },
        { type: "session.execution.succeeded", id: "evt_done" },
        { type: "session.inbox.delivered", data: { inboxID: "msg_newer" } },
      ] });
      boot();
      messages.length = 0;
      send({ id: "resume-child", method: "thread/resume", params: sessionParams({ threadId: "thr_child", providerThreadId: "child" }) });
      await flush();
      for (const event of translateV2Event(createV2EventState(), { id: "evt_done", type: "session.execution.succeeded", data: { sessionID: "child" } })) {
        await ingestOpenCodeEvent(event);
      }
      expect(turnBoundaries()).toHaveLength(0);
      expect(fake.calls.promptAsync).toBe(0);
    } finally {
      resetBridgeForTests();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("does not recover a bound child's result from a later request", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "bb-bound-newer-"));
    try {
      const fake = createFakeOpenCode();
      fake.runningIds.add("child");
      fake.sessions.set("child", { id: "child", directory: "/tmp/a" });
      fake.messages.set("child", [{ info: { id: "msg_original", role: "user" }, parts: [] }]);
      const boot = () => resetBridgeForTests({ dataDir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => messages.push(message) });
      boot();
      send({ id: "start-child", method: "thread/start", params: sessionParams({
        threadId: "thr_child", input: [{ type: "text", text: "seed", mentions: [] }],
        options: { ...fullOptions, providerOptions: { adoptSessionId: "child", bindOnly: true } },
      }) });
      await flush();
      await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "child", reason: "shutdown" } });
      fake.runningIds.delete("child");
      fake.messages.set("child", [
        { info: { id: "msg_original", role: "user" }, parts: [] },
        { info: { id: "msg_newer", role: "user" }, parts: [] },
        { info: { id: "answer", role: "assistant" }, parts: [{ type: "text", id: "answer:t0", text: "newer result" }] },
        { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
      ]);
      fake.client.sessionLog = async () => ({ retained: true, events: [
        { type: "session.inbox.delivered", data: { inboxID: "msg_original" } },
        { type: "session.inbox.delivered", data: { inboxID: "msg_newer" } },
        { type: "session.execution.succeeded", id: "evt_done" },
      ] });
      boot();
      messages.length = 0;
      send({ id: "resume-child", method: "thread/resume", params: sessionParams({ threadId: "thr_child", providerThreadId: "child" }) });
      await flush();
      expect(turnBoundaries()).toHaveLength(0);
      expect(threadDeltas().filter(delta => delta.kind === "item.textDelta").map(delta => delta.text)).not.toContain("newer result");
      expect(fake.calls.promptAsync).toBe(0);
    } finally {
      resetBridgeForTests();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("does not treat a child's queued later request as confirmed resumption", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "bb-bound-active-"));
    try {
      const fake = createFakeOpenCode();
      fake.runningIds.add("child");
      fake.sessions.set("child", { id: "child", directory: "/tmp/a" });
      fake.messages.set("child", [{ info: { id: "msg_original", role: "user" }, parts: [] }]);
      const boot = () => resetBridgeForTests({ dataDir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => messages.push(message) });
      boot();
      send({ id: "start-child", method: "thread/start", params: sessionParams({
        threadId: "thr_child", input: [{ type: "text", text: "seed", mentions: [] }],
        options: { ...fullOptions, providerOptions: { adoptSessionId: "child", bindOnly: true } },
      }) });
      await flush();
      fake.client.sessionLog = async () => ({ retained: true, events: [
        { type: "session.inbox.delivered", data: { inboxID: "msg_original" } },
        { type: "session.execution.interrupted", data: { reason: "shutdown" } },
        { type: "session.inbox.delivered", data: { inboxID: "msg_newer" } },
      ] });
      fake.client.sessionInbox = async () => [{ id: "msg_newer", type: "user", delivery: "queue" }];
      boot();
      messages.length = 0;
      send({ id: "resume-child", method: "thread/resume", params: sessionParams({ threadId: "thr_child", providerThreadId: "child" }) });
      await flush();
      fake.runningIds.delete("child");
      await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "child", reason: "shutdown" } });
      await ingestOpenCodeEvent({ type: "session.recovery.attempt", properties: { sessionID: "child" } });
      fake.runningIds.add("child");
      await syncLiveTurnParts("child");
      expect(threadDeltas().some(delta => delta.kind === "provider.warning" && /resum|reattach/i.test(String(delta.summary)))).toBe(false);
      expect(turnBoundaries()).toHaveLength(0);
    } finally {
      resetBridgeForTests();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("restores only unseen bound-child output after a plugin restart", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "bb-bound-output-"));
    try {
      const fake = createFakeOpenCode();
      fake.runningIds.add("child");
      fake.sessions.set("child", { id: "child", directory: "/tmp/a" });
      fake.messages.set("child", [{ info: { id: "msg_original", role: "user" }, parts: [] }]);
      const boot = () => resetBridgeForTests({ dataDir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => messages.push(message) });
      boot();
      send({ id: "start-child", method: "thread/start", params: sessionParams({
        threadId: "thr_child", input: [{ type: "text", text: "seed", mentions: [] }],
        options: { ...fullOptions, providerOptions: { adoptSessionId: "child", bindOnly: true } },
      }) });
      await flush();
      await ingestOpenCodeEvent({ type: "session.next.text.delta", properties: { sessionID: "child", textID: "answer:t0", delta: "already " } });
      await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "child", reason: "shutdown" } });
      fake.runningIds.delete("child");
      fake.messages.set("child", [
        { info: { id: "msg_original", role: "user" }, parts: [] },
        { info: { id: "answer", role: "assistant" }, parts: [{ type: "text", id: "answer:t0", text: "already recovered" }] },
        { info: { id: "msg_done", role: "idle", outcome: "succeeded" }, parts: [] },
      ]);
      fake.client.sessionLog = async () => ({ retained: true, events: [
        { type: "session.inbox.delivered", data: { inboxID: "msg_original" } },
        { type: "session.execution.succeeded", id: "evt_done" },
      ] });
      boot();
      messages.length = 0;
      send({ id: "resume-child", method: "thread/resume", params: sessionParams({ threadId: "thr_child", providerThreadId: "child" }) });
      await flush();
      expect(threadDeltas().filter(delta => delta.kind === "item.textDelta").map(delta => delta.text)).toEqual(["recovered"]);
      expect(turnBoundaries()).toHaveLength(1);
    } finally {
      resetBridgeForTests();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("bind-only does not close on the first completed assistant step", async () => {
    const fake = installFake();
    fake.runningIds.add("child");
    fake.sessions.set("child", { id: "child", directory: "/tmp/a" });
    fake.messages.set("child", [
      {
        info: { id: "u1", role: "user" },
        parts: [{ type: "text", text: "explore" }],
      },
      {
        info: { id: "a1", role: "assistant" },
        parts: [
          {
            id: "t1",
            type: "text",
            text: "GOAL",
            state: { status: "completed" },
          },
          {
            id: "tool1",
            type: "tool",
            tool: "read",
            state: { status: "completed", input: { filePath: "a.ts" } },
          },
        ],
      },
    ]);
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        threadId: "thr_child",
        input: [{ type: "text", text: "seed", mentions: [] }],
        options: {
          ...fullOptions,
          providerOptions: { adoptSessionId: "child", bindOnly: true },
        },
      }),
    });
    await flush();
    const kinds = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<{ kind: string }> })?.deltas ?? []
      ).map((delta) => delta.kind);
    });
    expect(kinds).toContain("item.textDelta");
    expect(kinds.filter((kind) => kind === "turn.boundary")).toEqual([]);
  });

  it("bind-only does not re-prompt a running subagent with the parent agent", async () => {
    const fake = installFake();
    fake.runningIds.add("child");
    fake.sessions.set("child", { id: "child", directory: "/tmp/a" });
    fake.messages.set("child", [
      {
        info: {
          id: "u1",
          role: "user",
          agent: "explore",
          model: { providerID: "openai", modelID: "gpt-5.6-luna", variant: "high" },
        },
        parts: [{ type: "text", text: "explore" }],
      },
    ]);
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        threadId: "thr_child",
        input: [{ type: "text", text: "Explore the event flow", mentions: [] }],
        options: {
          ...fullOptions,
          model: "xai/grok-4.6",
          reasoningLevel: "medium",
          providerOptions: { adoptSessionId: "child", bindOnly: true, agent: "build" },
        },
      }),
    });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        threadId: "thr_child",
        providerThreadId: "child",
        input: [{ type: "text", text: "Explore the event flow", mentions: [] }],
        options: {
          ...fullOptions,
          model: "xai/grok-4.6",
          reasoningLevel: "medium",
          providerOptions: { agent: "build" },
        },
      }),
    });
    await flush();
    expect(fake.calls.prompt).toBe(0);
    expect(fake.calls.promptAsync).toBe(0);
  });

  it("bind-only does not re-prompt when the child becomes idle before BB starts its seed turn", async () => {
    const fake = installFake();
    fake.runningIds.add("child");
    fake.sessions.set("child", { id: "child", directory: "/tmp/a" });
    fake.messages.set("child", [
      {
        info: { id: "u1", role: "user" },
        parts: [{ type: "text", text: "explore" }],
      },
      {
        info: { id: "a1", role: "assistant" },
        parts: [
          {
            id: "t1",
            type: "text",
            text: "done",
            state: { status: "completed" },
          },
        ],
      },
    ]);
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        threadId: "thr_child",
        input: [{ type: "text", text: TASK_CHILD_BIND_TEXT, mentions: [] }],
        options: {
          ...fullOptions,
          providerOptions: { adoptSessionId: "child", bindOnly: true },
        },
      }),
    });
    await flush();
    fake.runningIds.delete("child");
    await ingestOpenCodeEvent({
      type: "session.idle",
      properties: { sessionID: "child" },
    });
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        threadId: "thr_child",
        providerThreadId: "child",
        input: [{ type: "text", text: TASK_CHILD_BIND_TEXT, mentions: [] }],
      }),
    });
    await flush();
    expect(fake.calls.prompt).toBe(0);
    expect(fake.calls.promptAsync).toBe(0);
  });

  it("follow-up on a bound build child uses its spawned custom model", async () => {
    const fake = installFake();
    fake.sessions.set("child", { id: "child", directory: "/tmp/a" });
    fake.messages.set("child", [
      {
        info: {
          id: "u1",
          role: "user",
          agent: "build",
          model: { providerID: "opencode-go", modelID: "glm-5.3-flash" },
        },
        parts: [{ type: "text", text: "deliberate" }],
      },
    ]);
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        threadId: "thr_child",
        input: [{ type: "text", text: TASK_CHILD_BIND_TEXT, mentions: [] }],
        options: {
          ...fullOptions,
          model: "opencode-go/glm-5.3-flash",
          providerOptions: { adoptSessionId: "child", bindOnly: true, agent: "build" },
        },
      }),
    });
    await flush();
    send({
      id: "seed",
      method: "turn/start",
      params: turnParams({
        threadId: "thr_child",
        providerThreadId: "child",
        input: [{ type: "text", text: TASK_CHILD_BIND_TEXT, mentions: [] }],
        options: {
          ...fullOptions,
          model: "opencode-go/glm-5.3-flash",
          providerOptions: { agent: "build" },
        },
      }),
    });
    await flush();
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "child" } });
    send({
      id: "followup",
      method: "turn/start",
      params: turnParams({
        threadId: "thr_child",
        providerThreadId: "child",
        input: [{ type: "text", text: "continue", mentions: [] }],
        options: {
          ...fullOptions,
          model: "opencode-go/glm-5.3-flash",
          providerOptions: { agent: "build" },
        },
      }),
    });
    await flush();
    expect(fake.lastPrompt?.body).toMatchObject({
      agent: "build",
      model: { providerID: "opencode-go", modelID: "glm-5.3-flash" },
    });
  });

  function deltaKinds(): string[] {
    return messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<{ kind: string }> })?.deltas ?? []
      ).map((delta) => delta.kind);
    });
  }

  it("opens then fails the first turn if prompt setup dies after identity", async () => {
    const fake = installFake();
    fake.client.agents = async () => {
      throw new Error("agents down");
    };
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        input: [{ type: "text", text: "write scratch/isc33-probe.txt", mentions: [] }],
        options: { ...fullOptions, providerOptions: { agent: "build" } },
      }),
    });
    await flush();
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "start",
          result: expect.objectContaining({ providerThreadId: "ses_1" }),
        }),
      ]),
    );
    expect(deltaKinds()).toEqual(
      expect.arrayContaining(["session.reset", "turn.open", "turn.boundary"]),
    );
    const failed = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<Record<string, unknown>> })
          ?.deltas ?? []
      );
    }).find((delta) => delta.kind === "turn.boundary");
    expect(failed).toMatchObject({
      kind: "turn.boundary",
      status: "failed",
      error: { message: "agents down" },
    });
    expect(fake.calls.prompt).toBe(0);
  });

  it("sends with the picked agent when OpenCode returns no agents yet, asking the thread's folder", async () => {
    const fake = installFake();
    const askedDirs: Array<string | undefined> = [];
    fake.client.agents = async (directory?: string) => {
      askedDirs.push(directory);
      return [];
    };
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        input: [{ type: "text", text: "hello", mentions: [] }],
        options: { ...fullOptions, providerOptions: { agent: "build" } },
      }),
    });
    await flush();
    expect(askedDirs[0]).toBe("/tmp/a");
    expect(fake.calls.promptAsync).toBe(1);
    expect(fake.lastPrompt?.body).toMatchObject({ agent: "build" });
  });

  it("pins BB bare model ids as provider/model on the first prompt", async () => {
    const fake = installFake();
    fake.client.providers = async () => ({
      providers: [{ id: "openai", models: { "gpt-5.6-luna": {} } }],
    });
    send({
      id: "start",
      method: "thread/start",
      params: sessionParams({
        input: [{ type: "text", text: "write scratch/isc33-probe.txt", mentions: [] }],
        options: {
          ...fullOptions,
          model: "gpt-5.6-luna",
          providerOptions: { agent: "build" },
        },
      }),
    });
    await flush();
    expect(fake.lastPrompt?.body).toMatchObject({
      agent: "build",
      model: { providerID: "openai", modelID: "gpt-5.6-luna" },
    });
    const failed = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<Record<string, unknown>> })
          ?.deltas ?? []
      );
    }).find(
      (delta) => delta.kind === "turn.boundary" && delta.status === "failed",
    );
    expect(failed).toBeUndefined();
  });

  it("routes standalone /compact through session.summarize (ISC-92)", async () => {
    const fake = installFake();
    fake.commands.push({ name: "compact" });
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        input: [
          {
            type: "text",
            text: "/compact",
            mentions: [
              {
                start: 0,
                end: 8,
                resource: {
                  kind: "command",
                  name: "compact",
                  origin: "builtin",
                },
              },
            ],
          },
        ],
      }),
    });
    await flush();
    expect(fake.calls.prompt).toBe(0);
    expect(fake.calls.command).toEqual([]);
    expect(fake.calls.summarize).toEqual([
      {
        id: "ses_1",
        body: { providerID: "opencode", modelID: "gpt-4.1" },
      },
    ]);
    expect(deltaKinds()).toEqual(
      expect.arrayContaining([
        "turn.open",
        "item.open",
        "item.close",
        "context.compacted",
        "turn.boundary",
        "session.reset",
      ]),
    );
  });

  it("reports failed compaction while completing the utility turn", async () => {
    const fake = installFake();
    fake.client.summarize = async () => {
      throw new Error("Invalid summary template");
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    messages.length = 0;
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "/compact" }] }),
    });
    await flush();
    const deltas = messages.flatMap((message) =>
      message.method === "thread/delta"
        ? ((message.params as { deltas?: Array<Record<string, unknown>> }).deltas ?? [])
        : [],
    );
    expect(deltas).toContainEqual(expect.objectContaining({
      kind: "item.close", key: { channel: "compaction" },
      status: "failed", item: { type: "compaction" },
    }));
    expect(deltas).toContainEqual(expect.objectContaining({
      kind: "provider.warning", category: "general", vouchedTurn: true,
      summary: "Context compaction failed", details: "Invalid summary template",
    }));
    expect(deltas.filter((delta) => delta.kind === "context.compacted")).toEqual([]);
    expect(deltas.filter((delta) => delta.kind === "turn.boundary")).toEqual([
      expect.objectContaining({ kind: "turn.boundary", status: "completed" }),
    ]);
  });

  it.each(["success", "skip", "failure"])("retains steers during compaction %s in order", async (result) => {
    const fake = installFake();
    fake.emitIdleAfterPrompt = false;
    let finish!: (value: boolean) => void;
    let fail!: (error: Error) => void;
    fake.client.summarize = () => new Promise<boolean>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const prompts: Array<Record<string, unknown>> = [];
    fake.promptImpl = async (_id, body) => { prompts.push(body); return {}; };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "compact", method: "turn/start", params: turnParams({ input: [{ type: "text", text: "/compact" }] }) });
    await flush();
    for (const [id, text] of [["one", "first follow-up"], ["two", "second follow-up"]]) {
      send({ id, method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: id, input: [{ type: "text", text, mentions: [] }] }) });
    }
    await flush();
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(prompts).toHaveLength(0);
    expect(turnBoundaries()).toHaveLength(0);
    expect(threadDeltas().filter((d) => d.kind === "input.accepted" && (d.clientRequestId === "one" || d.clientRequestId === "two"))).toHaveLength(0);
    if (result === "success") finish(true);
    else fail(new Error(result === "skip" ? "Nothing to compact" : "Invalid summary template"));
    await flush();
    expect(prompts).toHaveLength(1);
    expect(JSON.stringify(prompts[0])).toContain("first follow-up");
    expect(prompts[0]).not.toHaveProperty("delivery");
    expect(turnBoundaries()).toHaveLength(0);
    expect(threadDeltas()).toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "one" }));
    expect(threadDeltas()).not.toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "two" }));
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts[1])).toContain("second follow-up");
    expect(threadDeltas()).toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "two" }));
    expect(turnBoundaries()).toHaveLength(0);
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(turnBoundaries()).toHaveLength(1);
  });

  it.each(["success", "failure"])("ignores stale compaction %s after stop", async (result) => {
    const fake = installFake();
    fake.abortImpl = async () => false;
    let finish!: (value: boolean) => void;
    let fail!: (error: Error) => void;
    fake.client.summarize = () => new Promise<boolean>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "turn", method: "turn/start", params: turnParams({ input: [{ type: "text", text: "/compact" }] }) });
    await flush();
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    await flush();
    messages.length = 0;
    if (result === "success") finish(true);
    else fail(new Error("late failure"));
    await flush();
    send({ id: "next", method: "turn/start", params: turnParams({ input: [{ type: "text", text: "after" }] }) });
    await flush();
    expect(messages).toContainEqual(expect.objectContaining({ id: "next", error: expect.objectContaining({ message: expect.stringMatching(/stop.*unconfirmed/i) }) }));
    expect(deltaKinds()).not.toContain("turn.boundary");
    expect(deltaKinds()).not.toContain("context.compacted");
    expect(deltaKinds()).not.toContain("provider.warning");
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(deltaKinds()).not.toContain("turn.boundary");
  });

  it("discards compaction-held steers on stop", async () => {
    const fake = installFake();
    let finish!: (value: boolean) => void;
    fake.client.summarize = () => new Promise<boolean>((resolve) => { finish = resolve; });
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "compact", method: "turn/start", params: turnParams({ input: [{ type: "text", text: "/compact" }] }) });
    await flush();
    send({ id: "steer", method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: "held", input: [{ type: "text", text: "not after stop", mentions: [] }] }) });
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    await flush();
    finish(true);
    await flush();
    expect(fake.calls.promptAsync).toBe(0);
    expect(threadDeltas()).not.toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "held" }));
    expect(turnBoundaries()).toEqual([expect.objectContaining({ status: "interrupted" })]);
    expect(threadDeltas().filter((d) => d.kind === "item.close" && d.status === "interrupted" && (d.key as { channel?: string })?.channel === "compaction")).toHaveLength(1);
  });

  it.each(["rejected", "timeout"])("handles a held dispatch %s without losing later inputs", async (mode) => {
    const fake = installFake();
    fake.emitIdleAfterPrompt = false;
    let finish!: (value: boolean) => void;
    fake.client.summarize = () => new Promise<boolean>((resolve) => { finish = resolve; });
    const prompts: string[] = [];
    fake.promptImpl = async (_id, body) => {
      prompts.push(JSON.stringify(body));
      if (prompts.length === 1) throw mode === "timeout" ? new Error("session.prompt timed out after 30000ms") : Object.assign(new Error("invalid input"), { cause: { status: 400 } });
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "compact", method: "turn/start", params: turnParams({ input: [{ type: "text", text: "/compact" }] }) });
    await flush();
    for (const id of ["first", "second"]) send({ id, method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: id, input: [{ type: "text", text: id, mentions: [] }] }) });
    finish(true);
    await flush();
    expect(prompts).toHaveLength(mode === "timeout" ? 1 : 2);
    if (mode === "rejected") expect(prompts[1]).toContain("second");
    else {
      await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
      expect(prompts).toHaveLength(1);
      expect(turnBoundaries()).toHaveLength(0);
    }
  });

  it("keeps held inputs blocked when compaction outcome is unknown", async () => {
    const fake = installFake();
    let fail!: (error: Error) => void;
    fake.client.summarize = () => new Promise<boolean>((_resolve, reject) => { fail = reject; });
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "compact", method: "turn/start", params: turnParams({ input: [{ type: "text", text: "/compact" }] }) });
    await flush();
    send({ id: "held", method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: "held", input: [{ type: "text", text: "held", mentions: [] }] }) });
    fail(new Error("Compaction outcome unknown; stop this turn before continuing: timeout"));
    await flush();
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(fake.calls.promptAsync).toBe(0);
    expect(turnBoundaries()).toHaveLength(0);
    await ingestOpenCodeEvent({ type: "bridge.compaction.recovered", properties: { sessionID: "ses_1" } });
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("settles a queued prompt only after its dispatch completes when idle races it", async () => {
    const fake = installFake();
    let finishCompact!: (value: boolean) => void;
    let finishPrompt!: () => void;
    fake.client.summarize = () => new Promise<boolean>((resolve) => { finishCompact = resolve; });
    fake.promptImpl = () => new Promise<void>((resolve) => { finishPrompt = resolve; });
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "compact", method: "turn/start", params: turnParams({ input: [{ type: "text", text: "/compact" }] }) });
    await flush();
    send({ id: "steer", method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: "held", input: [{ type: "text", text: "follow up", mentions: [] }] }) });
    finishCompact(true);
    await flush();
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(turnBoundaries()).toHaveLength(0);
    expect(threadDeltas()).not.toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "held" }));
    finishPrompt();
    await flush();
    expect(threadDeltas()).toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "held" }));
    expect(turnBoundaries()).toHaveLength(1);
  });

  it("keeps a steer arriving during the compaction handoff behind the first", async () => {
    const fake = installFake();
    fake.emitIdleAfterPrompt = false;
    let finishCompact!: (value: boolean) => void;
    let finishFirst!: () => void;
    fake.client.summarize = () => new Promise<boolean>((resolve) => { finishCompact = resolve; });
    const prompts: Array<Record<string, unknown>> = [];
    fake.promptImpl = async (_id, body) => {
      prompts.push(body);
      if (prompts.length === 1) await new Promise<void>((resolve) => { finishFirst = resolve; });
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "compact", method: "turn/start", params: turnParams({ input: [{ type: "text", text: "/compact" }] }) });
    await flush();
    const steer = (id: string) => send({
      id, method: "turn/steer",
      params: turnParams({ expectedTurnId: "turn_1", clientRequestId: id, input: [{ type: "text", text: id, mentions: [] }] }),
    });
    steer("first");
    finishCompact(true);
    await flush();
    steer("second");
    await flush();
    expect(prompts).toHaveLength(1);
    finishFirst();
    await flush();
    expect(prompts).toHaveLength(1);
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts[1])).toContain("second");
    expect(threadDeltas()).toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "second" }));
    expect(turnBoundaries()).toHaveLength(0);
  });

  it("ignores the tagged compact terminal even when delivered after follow-up dispatch", async () => {
    const fake = installFake();
    fake.emitIdleAfterPrompt = false;
    let finish!: (value: boolean) => void;
    fake.client.summarize = () => new Promise<boolean>((resolve) => { finish = resolve; });
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "compact", method: "turn/start", params: turnParams({ input: [{ type: "text", text: "/compact" }] }) });
    await flush();
    send({ id: "steer", method: "turn/steer", params: turnParams({ expectedTurnId: "turn_1", clientRequestId: "held", input: [{ type: "text", text: "follow up", mentions: [] }] }) });
    finish(true);
    await flush();
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1", compactTerminal: true } });
    expect(turnBoundaries()).toHaveLength(0);
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "ses_1" } });
    expect(turnBoundaries()).toHaveLength(1);
  });

  it("does not summarize again when OpenCode auto-compacts (ISC-92)", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    const before = fake.calls.summarize.length;
    await ingestOpenCodeEvent({
      type: "session.compacted",
      properties: { sessionID: "ses_1" },
    });
    expect(fake.calls.summarize.length).toBe(before);
    expect(deltaKinds()).toContain("context.compacted");
  });

  it("does not replay earlier replies after a compact", async () => {
    const fake = installFake();
    fake.commands.push({ name: "compact" });
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    fake.messages.set("ses_1", [
      { info: { id: "u1", role: "user" }, parts: [{ type: "text", text: "hi" }] },
      { info: { id: "a1", role: "assistant" }, parts: [{ id: "t1", type: "text", text: "PONG" }] },
    ]);
    messages.length = 0;
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({ input: [{ type: "text", text: "/compact" }] }),
    });
    await flush();
    await ingestOpenCodeEvent({ type: "session.compacted", properties: { sessionID: "ses_1" } });
    await ingestOpenCodeEvent({ type: "session.compacted", properties: { sessionID: "ses_1" } });
    expect(fake.calls.summarize.length).toBe(1);
    expect(deltaKinds()).toContain("context.compacted");
    expect(JSON.stringify(messages)).not.toContain("PONG");
    send({ id: "next", method: "turn/start", params: turnParams({ input: [{ type: "text", text: "after" }] }) });
    await flush();
    expect(JSON.stringify(fake.lastPrompt?.body)).toContain("after");
  });

  it("maps todo.updated onto native planSteps (ISC-93)", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    await ingestOpenCodeEvent({
      type: "todo.updated",
      properties: {
        sessionID: "ses_1",
        todos: [{ id: "t1", content: "Ship compact", status: "in_progress" }],
      },
    });
    const plan = messages.flatMap((message) => {
      if (message.method !== "thread/delta") return [];
      return (
        (message.params as { deltas?: Array<Record<string, unknown>> })
          ?.deltas ?? []
      );
    }).find((delta) => delta.kind === "item.close");
    expect(plan).toMatchObject({
      kind: "item.close",
      key: { channel: "planSteps" },
      item: {
        type: "planSteps",
        steps: [{ step: "Ship compact", status: "active" }],
      },
    });
    expect(fake.todos.size).toBe(0);
  });

  it("discards a stale subscription that resolves after its generation closes", async () => {
    const fake = installFake();
    let release: (() => void) | undefined;
    const subscribed = new Promise<void>((resolve) => {
      release = resolve;
    });
    let unsubscribe = 0;
    fake.client.subscribe = async () => {
      await subscribed;
      return { unsubscribe: () => { unsubscribe += 1; } };
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();

    experimental_providerBridge.onClose?.();
    release?.();
    await flush();

    expect(unsubscribe).toBe(1);
  });

  it("releases subscriptions when the BB bridge generation closes", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(fake.calls.subscribe).toBe(1);

    experimental_providerBridge.onClose?.();

    expect(fake.calls.unsubscribe).toBe(1);
  });

  it("subscribes to the bound project directory", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    expect(fake.lastSubscribeDirectory).toBe("/tmp/a");
  });

  it("aborts a running write with no permission card after a short poll", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams(),
    });
    await flush();
    const currentUserId = String(fake.lastPrompt?.body.messageID);
    fake.messages.set("ses_1", [
      {
        info: { role: "user", id: currentUserId },
        parts: [{ type: "text", text: "write" }],
      },
      {
        info: { role: "assistant", id: "a1" },
        parts: [
          {
            type: "tool",
            tool: "apply_patch",
            state: {
              status: "running",
              input: { patchText: "*** Begin Patch\n*** Update File: a.ts\n" },
            },
          },
        ],
      },
    ]);
    await syncLiveTurnParts("ses_1");
    await syncLiveTurnParts("ses_1");
    await syncLiveTurnParts("ses_1");
    expect(fake.calls.abort).toBe(1);
    expect(JSON.stringify(messages)).toContain(
      "OpenCode write is waiting without a permission card",
    );
  });

  it("warns once on OpenCode retry and keeps the turn open", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        input: [{ type: "text", text: "go", mentions: [] }],
      }),
    });
    await flush();
    messages.length = 0;
    await ingestOpenCodeEvent({
      type: "session.status",
      properties: {
        sessionID: "ses_1",
        status: { type: "retry", attempt: 2, message: "rate limited" },
      },
    });
    await ingestOpenCodeEvent({
      type: "message.part.updated",
      properties: {
        part: {
          type: "retry",
          sessionID: "ses_1",
          attempt: 2,
          error: { name: "APIError", data: { message: "rate limited" } },
        },
      },
    });
    const deltas = messages.flatMap(
      (message) =>
        ((message.params as { deltas?: Array<Record<string, unknown>> })
          ?.deltas ?? []),
    );
    const warnings = deltas.filter((delta) => delta.kind === "provider.warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      summary: "OpenCode attempt 2",
      details: "rate limited",
    });
    expect(deltas.some((delta) => delta.kind === "turn.boundary")).toBe(false);
  });

  it("fails a session.error with the real message and flushes text", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        input: [{ type: "text", text: "go", mentions: [] }],
      }),
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "message.part.updated",
      properties: {
        part: { id: "t1", type: "text", sessionID: "ses_1", text: "partial" },
      },
    });
    messages.length = 0;
    await ingestOpenCodeEvent({
      type: "session.error",
      properties: {
        sessionID: "ses_1",
        error: { name: "APIError", data: { message: "provider 503" } },
      },
    });
    const deltas = messages.flatMap(
      (message) =>
        ((message.params as { deltas?: Array<Record<string, unknown>> })
          ?.deltas ?? []),
    );
    expect(deltas).toContainEqual(
      expect.objectContaining({
        kind: "item.close",
        item: { type: "agentMessage", text: "partial" },
      }),
    );
    expect(deltas).toContainEqual(
      expect.objectContaining({
        kind: "turn.boundary",
        status: "failed",
        error: { message: "provider 503" },
      }),
    );
  });

  it("treats MessageAbortedError as interrupted, not failed", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        input: [{ type: "text", text: "go", mentions: [] }],
      }),
    });
    await flush();
    messages.length = 0;
    await ingestOpenCodeEvent({
      type: "session.error",
      properties: {
        sessionID: "ses_1",
        error: { name: "MessageAbortedError", data: { message: "aborted" } },
      },
    });
    const deltas = messages.flatMap(
      (message) =>
        ((message.params as { deltas?: Array<Record<string, unknown>> })
          ?.deltas ?? []),
    );
    expect(deltas).toContainEqual(
      expect.objectContaining({
        kind: "turn.boundary",
        status: "interrupted",
      }),
    );
    expect(
      deltas.some(
        (delta) => delta.kind === "turn.boundary" && delta.status === "failed",
      ),
    ).toBe(false);
  });

  it("does not retire a child Task on busy status", async () => {
    const fake = installFake();
    fake.promptImpl = () => new Promise(() => undefined);
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "turn",
      method: "turn/start",
      params: turnParams({
        input: [{ type: "text", text: "go", mentions: [] }],
      }),
    });
    await flush();
    await ingestOpenCodeEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "task-1",
          type: "tool",
          tool: "task",
          sessionID: "ses_1",
          state: {
            status: "running",
            title: "Task",
            input: { description: "Explore" },
            metadata: { sessionID: "ses_child" },
          },
        },
      },
    });
    messages.length = 0;
    await ingestOpenCodeEvent({
      type: "session.status",
      properties: {
        sessionID: "ses_child",
        parentID: "ses_1",
        status: { type: "busy" },
      },
    });
    await ingestOpenCodeEvent({
      type: "message.part.updated",
      properties: {
        parentID: "ses_1",
        sessionID: "ses_child",
        part: {
          id: "read-1",
          type: "tool",
          tool: "read",
          state: { status: "running", input: { filePath: "README.md" } },
        },
      },
    });
    const deltas = messages.flatMap(
      (message) =>
        ((message.params as { deltas?: Array<Record<string, unknown>> })
          ?.deltas ?? []),
    );
    expect(deltas.some((delta) => delta.kind === "turn.boundary")).toBe(false);
    expect(deltas).toContainEqual(
      expect.objectContaining({
        kind: "item.open",
        item: expect.objectContaining({ type: "fileRead", path: "README.md" }),
      }),
    );
  });

  it("writes a user rename onto the OpenCode session", async () => {
    const fake = installFake();
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({
      id: "rename",
      method: "thread/name/set",
      params: {
        threadId: "thr_1",
        providerThreadId: "ses_1",
        title: "My probe",
      },
    });
    await flush();
    expect(messages.find((message) => message.id === "rename")).toMatchObject({
      result: {},
    });
    expect(fake.calls.update).toContainEqual({ id: "ses_1", title: "My probe" });
    fake.sessions.get("ses_1")!.title = "Create scratch/isc33-probe.txt";
    expect(await syncSessionTitle("ses_1")).toBe(false);
    expect(fake.sessions.get("ses_1")?.title).toBe("Create scratch/isc33-probe.txt");
  });

  it("answers provider/usage without inventing a quota", async () => {
    installFake();
    send({ id: "usage", method: "provider/usage", params: {} });
    await flush();
    expect(messages.find((message) => message.id === "usage")).toMatchObject({
      result: {
        supported: true,
        usage: {
          status: "error",
          planLabel: "OpenCode",
        },
      },
    });
  });

  it("background task: opens delegation, skips launch close, closes on child idle", async () => {
    const fake = installFake();
    fake.emitIdleAfterPrompt = false;
    let childIdled = false;
    // Parent turn: a background task part completes (launch) but the child
    // session keeps running until we emit its idle below.
    fake.promptImpl = async (id, body) => {
      fake.messages.set(id, [
        {
          info: { id: body.messageID, role: "user" },
          parts: [{ type: "text", text: "go" }],
        },
        {
          info: { role: "assistant" },
          parts: [
            {
              id: "bg-task",
              callID: "call_bg",
              type: "tool",
              tool: "task",
              state: {
                status: "completed",
                title: "Research things",
                metadata: { background: true, sessionId: "ses_child" },
                input: { description: "Research things", subagent_type: "voyager" },
              },
            },
          ],
        },
      ]);
      // Child session exists under the parent so reconcile sees it.
      fake.sessions.set("ses_child", {
        id: "ses_child",
        directory: "/tmp/a",
        title: "Research things",
        parentID: id,
      });
      fake.messages.set("ses_child", []);
      queueMicrotask(() => {
        fake.emit({
          type: "message.part.updated",
          properties: {
            part: {
              id: "bg-task",
              callID: "call_bg",
              type: "tool",
              tool: "task",
              sessionID: id,
              state: {
                status: "completed",
                title: "Research things",
                metadata: { background: true, sessionId: "ses_child" },
                input: { description: "Research things", subagent_type: "voyager" },
              },
            },
          },
        });
      });
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "turn", method: "turn/start", params: turnParams() });
    await flush();
    const delegationDeltas = messages.flatMap(
      (message) =>
        ((message.params as { deltas?: Array<Record<string, unknown>> })
          ?.deltas ?? []),
    );
    // Launched: delegation row opened with background: true…
    expect(
      delegationDeltas.some(
        (delta) =>
          delta.kind === "item.open" &&
          (delta.item as { type?: string; background?: boolean })?.type ===
            "delegation" &&
          (delta.item as { background?: boolean }).background === true,
      ),
    ).toBe(true);
    // …and NO close at launch (the child is still running).
    expect(
      delegationDeltas.some(
        (delta) =>
          delta.kind === "item.close" &&
          (delta.item as { type?: string })?.type === "delegation",
      ),
    ).toBe(false);
    messages.length = 0;

    // Parent settled (emitIdleAfterPrompt = false; settle already happened
    // via the completed part path) — now the child finishes.
    childIdled = true;
    fake.emit({ type: "session.idle", properties: { sessionID: "ses_child" } });
    await flush();
    const closeDeltas = messages.flatMap(
      (message) =>
        ((message.params as { deltas?: Array<Record<string, unknown>> })
          ?.deltas ?? []),
    );
    expect(
      closeDeltas.some(
        (delta) =>
          delta.kind === "item.close" &&
          delta.status === "completed" &&
          (delta.item as { type?: string; background?: boolean })?.type ===
            "delegation" &&
          (delta.item as { background?: boolean }).background === true,
      ),
    ).toBe(true);
  });

  it("foreground task still closes at part completion", async () => {
    const fake = installFake();
    fake.emitIdleAfterPrompt = false;
    fake.promptImpl = async (id, body) => {
      fake.messages.set(id, [
        {
          info: { id: body.messageID, role: "user" },
          parts: [{ type: "text", text: "go" }],
        },
        {
          info: { role: "assistant" },
          parts: [
            {
              id: "fg-task",
              callID: "call_fg",
              type: "tool",
              tool: "task",
              state: {
                status: "completed",
                title: "Quick lookup",
                metadata: { sessionId: "ses_fg_child" },
                input: { description: "Quick lookup", subagent_type: "atlas" },
              },
            },
          ],
        },
      ]);
      fake.emit({
        type: "message.part.updated",
        properties: {
          part: {
            id: "fg-task",
            callID: "call_fg",
            type: "tool",
            tool: "task",
            sessionID: id,
            state: {
              status: "completed",
              title: "Quick lookup",
              metadata: { sessionId: "ses_fg_child" },
              input: { description: "Quick lookup", subagent_type: "atlas" },
            },
          },
        },
      });
    };
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await flush();
    send({ id: "turn", method: "turn/start", params: turnParams() });
    await flush();
    const deltas = messages.flatMap(
      (message) =>
        ((message.params as { deltas?: Array<Record<string, unknown>> })
          ?.deltas ?? []),
    );
    expect(
      deltas.some(
        (delta) =>
          delta.kind === "item.open" &&
          (delta.item as { type?: string; background?: boolean })?.type ===
            "delegation" &&
          (delta.item as { background?: boolean }).background === false,
      ),
    ).toBe(true);
    expect(
      deltas.some(
        (delta) =>
          delta.kind === "item.close" &&
          (delta.item as { type?: string })?.type === "delegation",
      ),
    ).toBe(true);
  });
});
