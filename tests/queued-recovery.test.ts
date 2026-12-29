import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingestOpenCodeEvent, resetBridgeForTests, syncLiveTurnParts } from "../src/bridge.js";
import { createFakeOpenCode, type FakeOpenCode } from "./fake-opencode.js";
import { options, send } from "./recovery-fixture.js";

const sessionId = "ses_1";
const threadId = "thr_1";
const params = (extra: Record<string, unknown> = {}) => ({
  threadId,
  providerThreadId: sessionId,
  clientRequestId: "first",
  input: [{ type: "text", text: "first question", mentions: [] }],
  options,
  ...extra,
});

describe("pre-shutdown queued prompts", () => {
  const writes: Array<Record<string, unknown>> = [];
  let home: string;
  let fake: FakeOpenCode;
  let prompts: Array<{ id: string; text: string }>;

  const deltas = () => writes.flatMap((message) =>
    (message.params as { deltas?: Array<Record<string, unknown>> } | undefined)?.deltas ?? []);
  const boundaries = () => deltas().filter((delta) => delta.kind === "turn.boundary");
  const accepted = (id: string) => deltas().filter((delta) => delta.kind === "input.accepted" && delta.clientRequestId === id);
  const sessionParams = (extra: Record<string, unknown> = {}) => ({ threadId, cwd: home, options, ...extra });
  const installBridge = () => resetBridgeForTests({
    dataDir: home,
    acquire: () => fake.client,
    attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }),
    write: (message) => writes.push(message),
  });
  const waitForReply = (id: string) => vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id, result: {} })));
  const enqueue = async (id: string) => {
    send({ id, method: "turn/start", params: params({ clientRequestId: id, input: [{ type: "text", text: id, mentions: [] }] }) });
    await waitForReply(id);
  };
  const shutdown = () => ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: sessionId, reason: "shutdown" } });
  const legacyIdle = () => ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: sessionId } });
  const recordSuccess = (marker = "msg_done") => fake.messages.get(sessionId)!.push(
    { info: { id: "answer-first", role: "assistant" }, parts: [{ type: "text", id: "first:t0", text: "answer one" }] },
    { info: { id: marker, role: "idle", outcome: "succeeded" }, parts: [] },
  );
  const matchingLog = (inputId: string, marker = "evt_done") => {
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: inputId } },
      { type: "session.execution.succeeded", id: marker },
    ] });
  };
  const finishQueued = async () => {
    fake.messages.get(sessionId)!.push(
      { info: { id: "answer-queued", role: "assistant" }, parts: [{ type: "text", id: "queued:t0", text: "answer two" }] },
      { info: { id: "msg_queued_done", role: "idle", outcome: "succeeded" }, parts: [] },
    );
    await legacyIdle();
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "bb-queued-recovery-"));
    vi.stubEnv("HOME", home);
    fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    prompts = [];
    fake.promptImpl = async (id, body) => {
      const messageId = String(body.messageID);
      const text = String((body.parts as Array<{ text: string }>)[0]?.text);
      prompts.push({ id: messageId, text });
      fake.messages.get(id)!.push({ info: { id: messageId, role: "user" }, parts: [{ type: "text", text }] });
    };
    installBridge();
  });

  afterEach(() => {
    resetBridgeForTests(undefined, home);
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    writes.length = 0;
  });

  async function start() {
    send({ id: "start", method: "thread/start", params: sessionParams() });
    await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "start", result: { providerThreadId: sessionId } })));
    send({ id: "turn", method: "turn/start", params: params() });
    await waitForReply("turn");
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
  }

  it("releases a held request only after a correlated successful terminal, preserving the original checkpoint", async () => {
    await start();
    const first = prompts[0]!.id;
    await enqueue("queued");
    expect(prompts).toHaveLength(1);
    expect(accepted("queued")).toHaveLength(0);

    await shutdown();
    await legacyIdle();
    await syncLiveTurnParts(sessionId);
    expect(prompts).toHaveLength(1);
    expect(boundaries()).toHaveLength(0);

    recordSuccess();
    matchingLog(first);
    fake.runningIds.add(sessionId);
    await syncLiveTurnParts(sessionId);
    fake.runningIds.delete(sessionId);
    matchingLog(first, "evt_other");
    await syncLiveTurnParts(sessionId);
    expect(prompts).toHaveLength(1);
    expect(accepted("queued")).toHaveLength(0);
    expect(boundaries()).toHaveLength(0);

    matchingLog(first);
    await syncLiveTurnParts(sessionId);
    expect(prompts.map((prompt) => prompt.text)).toEqual(["first question", "queued"]);
    expect(accepted("queued")).toHaveLength(1);
    expect(boundaries()).toHaveLength(0);
    await syncLiveTurnParts(sessionId);
    expect(prompts).toHaveLength(2);

    await finishQueued();
    await syncLiveTurnParts(sessionId);
    await legacyIdle();
    expect(prompts).toHaveLength(2);
    expect(accepted("queued")).toHaveLength(1);
    expect(boundaries()).toEqual([expect.objectContaining({ status: "completed", providerCheckpointId: first })]);

  });

  it("does not promote a request added while a pre-shutdown settlement is awaiting history", async () => {
    await start();
    const first = prompts[0]!.id;
    const originalRead = fake.client.sessionMessages;
    let release!: () => void;
    let started!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    let hold = true;
    fake.client.sessionMessages = async (...args) => {
      if (hold) {
        hold = false;
        started();
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return originalRead(...args);
    };
    const settling = legacyIdle();
    await reading;
    await enqueue("queued");
    await shutdown();
    release();
    await settling;
    expect(prompts).toHaveLength(1);
    expect(accepted("queued")).toHaveLength(0);
    expect(boundaries()).toHaveLength(0);

    recordSuccess();
    matchingLog(first);
    await syncLiveTurnParts(sessionId);
    expect(prompts.map((prompt) => prompt.text)).toEqual(["first question", "queued"]);
    expect(accepted("queued")).toHaveLength(1);
    await finishQueued();
    expect(boundaries()).toEqual([expect.objectContaining({ status: "completed", providerCheckpointId: first })]);
  });

  it("retries correlation after an older settlement releases without a second terminal event", async () => {
    await start();
    const first = prompts[0]!.id;
    const originalRead = fake.client.sessionMessages;
    let release!: () => void;
    let started!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    let hold = true;
    fake.client.sessionMessages = async (...args) => {
      if (hold) {
        hold = false;
        started();
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return originalRead(...args);
    };
    const settling = legacyIdle();
    await reading;
    await enqueue("queued");
    await shutdown();
    recordSuccess();
    matchingLog(first);
    await syncLiveTurnParts(sessionId);
    expect(prompts).toHaveLength(1);
    release();
    await settling;
    await syncLiveTurnParts(sessionId);
    expect(prompts.map((prompt) => prompt.text)).toEqual(["first question", "queued"]);
    expect(accepted("queued")).toHaveLength(1);
    await finishQueued();
    expect(boundaries()).toEqual([expect.objectContaining({ status: "completed", providerCheckpointId: first })]);
  });

  it("reconciles shutdown that races the final checkpoint during settlement", async () => {
    await start();
    const first = prompts[0]!.id;
    let release!: () => void;
    let reached!: () => void;
    const checkpointing = new Promise<void>((resolve) => { reached = resolve; });
    const providers = fake.client.providers;
    fake.client.providers = async (...args) => {
      reached();
      await new Promise<void>((resolve) => { release = resolve; });
      return providers(...args);
    };
    const settling = legacyIdle();
    await checkpointing;
    await enqueue("queued");
    await shutdown();
    recordSuccess();
    matchingLog(first);
    await syncLiveTurnParts(sessionId);
    release();
    await settling;
    expect(prompts).toHaveLength(1);
    expect(boundaries()).toHaveLength(0);
    await syncLiveTurnParts(sessionId);
    expect(prompts.map((prompt) => prompt.text)).toEqual(["first question", "queued"]);
    await finishQueued();
    expect(boundaries()).toEqual([expect.objectContaining({ status: "completed", providerCheckpointId: first })]);
  });

  it("keeps all held prompts until the preceding request really finishes", async () => {
    await start();
    const first = prompts[0]!.id;
    await enqueue("queued-one");
    await enqueue("queued-two");
    await shutdown();
    recordSuccess();
    matchingLog(first);
    await syncLiveTurnParts(sessionId);
    expect(prompts.map((prompt) => prompt.text)).toEqual(["first question", "queued-one"]);
    await syncLiveTurnParts(sessionId);
    expect(prompts).toHaveLength(2);
    expect(accepted("queued-two")).toHaveLength(0);
    expect(boundaries()).toHaveLength(0);
    fake.messages.get(sessionId)!.push(
      { info: { id: "answer-one", role: "assistant" }, parts: [{ type: "text", id: "one:t0", text: "answer to one" }] },
      { info: { id: "msg_one_done", role: "idle", outcome: "succeeded" }, parts: [] },
    );
    await legacyIdle();
    expect(prompts.map((prompt) => prompt.text)).toEqual(["first question", "queued-one", "queued-two"]);
    expect(accepted("queued-one")).toHaveLength(1);
    expect(accepted("queued-two")).toHaveLength(1);
    await finishQueued();
    await syncLiveTurnParts(sessionId);
    expect(prompts).toHaveLength(3);
    expect(boundaries()).toEqual([expect.objectContaining({ status: "completed", providerCheckpointId: first })]);
  });

  it("serializes concurrent recovery snapshots before handing off the queued request", async () => {
    await start();
    const first = prompts[0]!.id;
    await enqueue("queued-one");
    await enqueue("queued-two");
    await shutdown();
    recordSuccess();
    let release!: () => void;
    let reached!: () => void;
    const blocked = new Promise<void>((resolve) => { reached = resolve; });
    let reads = 0;
    fake.client.sessionLog = async () => {
      reads += 1;
      if (reads === 2) {
        reached();
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return { retained: true, events: [
        { type: "session.inbox.delivered", data: { inboxID: first } },
        { type: "session.execution.succeeded", id: "evt_done" },
      ] };
    };
    const a = syncLiveTurnParts(sessionId);
    const b = syncLiveTurnParts(sessionId);
    await blocked;
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    release();
    await Promise.all([a, b]);
    expect(prompts.map((prompt) => prompt.text)).toEqual(["first question", "queued-one"]);
    expect(accepted("queued-one")).toHaveLength(1);
    expect(accepted("queued-two")).toHaveLength(0);
    expect(boundaries()).toHaveLength(0);
  });

  it("keeps an interaction pending and does not dispatch a held prompt", async () => {
    await start();
    const first = prompts[0]!.id;
    await enqueue("queued");
    await shutdown();
    fake.client.listPendingQuestions = async () => [{
      id: "pending-question", sessionID: sessionId,
      questions: [{ question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }],
    }];
    await ingestOpenCodeEvent({ type: "session.recovery.terminal", properties: { sessionID: sessionId, eventId: "evt_done", outcome: "succeeded" } });
    recordSuccess();
    matchingLog(first);
    await syncLiveTurnParts(sessionId);
    await legacyIdle();
    expect(prompts).toHaveLength(1);
    expect(accepted("queued")).toHaveLength(0);
    expect(boundaries()).toHaveLength(0);
  });

  it("keeps later inputs after a rejected queued write and completes at the correct checkpoint", async () => {
    await start();
    const first = prompts[0]!.id;
    fake.promptImpl = async (id, body) => {
      const text = String((body.parts as Array<{ text: string }>)[0]?.text);
      const messageId = String(body.messageID);
      prompts.push({ id: messageId, text });
      if (text === "rejected") throw Object.assign(new Error("rejected"), { status: 400 });
      fake.messages.get(id)!.push({ info: { id: messageId, role: "user" }, parts: [{ type: "text", text }] });
    };
    await enqueue("rejected");
    await enqueue("later-queued");
    await shutdown();
    recordSuccess();
    matchingLog(first);
    await syncLiveTurnParts(sessionId);
    expect(prompts.map((prompt) => prompt.text)).toEqual(["first question", "rejected", "later-queued"]);
    expect(accepted("rejected")).toHaveLength(0);
    expect(accepted("later-queued")).toHaveLength(1);
    expect(deltas()).toContainEqual(expect.objectContaining({ kind: "provider.warning", summary: "Queued input dispatch failed" }));
    await finishQueued();
    await syncLiveTurnParts(sessionId);
    expect(prompts).toHaveLength(3);
    expect(boundaries()).toEqual([expect.objectContaining({ status: "completed", providerCheckpointId: first })]);
  });

  it("does not send the next held input if a queued write is rejected after shutdown", async () => {
    await start();
    const first = prompts[0]!.id;
    let reject!: () => void;
    let started!: () => void;
    const dispatching = new Promise<void>((resolve) => { started = resolve; });
    fake.promptImpl = async (id, body) => {
      const text = String((body.parts as Array<{ text: string }>)[0]?.text);
      const messageId = String(body.messageID);
      prompts.push({ id: messageId, text });
      if (text === "rejected") {
        started();
        await new Promise<void>((_resolve, fail) => { reject = () => fail(Object.assign(new Error("rejected"), { status: 400 })); });
      }
      fake.messages.get(id)!.push({ info: { id: messageId, role: "user" }, parts: [{ type: "text", text }] });
    };
    await enqueue("rejected");
    await enqueue("later-queued");
    const settling = legacyIdle();
    await dispatching;
    await shutdown();
    reject();
    await settling;
    expect(prompts.map((prompt) => prompt.text)).toEqual(["first question", "rejected"]);
    expect(accepted("later-queued")).toHaveLength(0);
    expect(boundaries()).toHaveLength(0);
    recordSuccess();
    matchingLog(first);
    await syncLiveTurnParts(sessionId);
    expect(prompts.map((prompt) => prompt.text)).toEqual(["first question", "rejected", "later-queued"]);
    expect(accepted("later-queued")).toHaveLength(1);
    await finishQueued();
    expect(boundaries()).toEqual([expect.objectContaining({ status: "completed", providerCheckpointId: first })]);
  });

  it("reconciles an accepted queued write when shutdown races its acknowledgement", async () => {
    await start();
    const first = prompts[0]!.id;
    let release!: () => void;
    let started!: () => void;
    const dispatching = new Promise<void>((resolve) => { started = resolve; });
    const originalPrompt = fake.promptImpl!;
    fake.promptImpl = async (id, body) => {
      await originalPrompt(id, body);
      started();
      await new Promise<void>((resolve) => { release = resolve; });
    };
    await enqueue("queued-one");
    await enqueue("queued-two");
    const settling = legacyIdle();
    await dispatching;
    const queuedId = prompts[1]!.id;
    await legacyIdle();
    await shutdown();
    release();
    await settling;
    await syncLiveTurnParts(sessionId);
    expect(prompts).toHaveLength(2);
    expect(accepted("queued-one")).toHaveLength(1);
    expect(accepted("queued-two")).toHaveLength(0);
    expect(boundaries()).toHaveLength(0);
    fake.messages.get(sessionId)!.push(
      { info: { id: "queued-answer", role: "assistant" }, parts: [{ type: "text", id: "queued:t0", text: "answer one" }] },
      { info: { id: "msg_queued_done", role: "idle", outcome: "succeeded" }, parts: [] },
    );
    matchingLog(queuedId, "evt_queued_done");
    fake.promptImpl = originalPrompt;
    await syncLiveTurnParts(sessionId);
    expect(prompts.map((prompt) => prompt.text)).toEqual(["first question", "queued-one", "queued-two"]);
    expect(accepted("queued-two")).toHaveLength(1);
    expect(boundaries()).toHaveLength(0);
    await syncLiveTurnParts(sessionId);
    expect(prompts).toHaveLength(3);
    await finishQueued();
    expect(boundaries()).toEqual([expect.objectContaining({ status: "completed", providerCheckpointId: first })]);
  });

  it("does not replay an ambiguously delivered queued request after recovery", async () => {
    await start();
    const first = prompts[0]!.id;
    const previousPrompt = fake.promptImpl!;
    fake.promptImpl = async (id, body) => {
      await previousPrompt(id, body);
      throw new Error("lost acknowledgement");
    };
    await enqueue("queued");
    await shutdown();
    recordSuccess();
    matchingLog(first);
    await syncLiveTurnParts(sessionId);
    expect(prompts.map((prompt) => prompt.text)).toEqual(["first question", "queued"]);
    expect(accepted("queued")).toHaveLength(0);
    expect(boundaries()).toHaveLength(0);
    await syncLiveTurnParts(sessionId);
    expect(prompts).toHaveLength(2);
    await finishQueued();
    await syncLiveTurnParts(sessionId);
    await legacyIdle();
    expect(prompts).toHaveLength(2);
    expect(accepted("queued")).toHaveLength(1);
    expect(boundaries()).toEqual([expect.objectContaining({ status: "completed", providerCheckpointId: first })]);
  });

  it("holds later requests when the first queued write has an unknown outcome", async () => {
    await start();
    const first = prompts[0]!.id;
    fake.promptImpl = async (_id, body) => {
      prompts.push({ id: String(body.messageID), text: String((body.parts as Array<{ text: string }>)[0]?.text) });
      throw new Error("lost acknowledgement");
    };
    await enqueue("queued-one");
    await enqueue("queued-two");
    await shutdown();
    recordSuccess();
    matchingLog(first);
    await syncLiveTurnParts(sessionId);
    await syncLiveTurnParts(sessionId);
    await legacyIdle();
    expect(prompts.map((prompt) => prompt.text)).toEqual(["first question", "queued-one"]);
    expect(accepted("queued-one")).toHaveLength(0);
    expect(accepted("queued-two")).toHaveLength(0);
    expect(boundaries()).toHaveLength(0);
  });

  it("retains the first checkpoint when the only queued write is rejected", async () => {
    await start();
    const first = prompts[0]!.id;
    fake.promptImpl = async (_id, body) => {
      prompts.push({ id: String(body.messageID), text: String((body.parts as Array<{ text: string }>)[0]?.text) });
      throw Object.assign(new Error("rejected"), { status: 400 });
    };
    await enqueue("queued");
    await shutdown();
    recordSuccess();
    matchingLog(first);
    await syncLiveTurnParts(sessionId);
    await syncLiveTurnParts(sessionId);
    expect(prompts).toHaveLength(2);
    expect(accepted("queued")).toHaveLength(0);
    expect(boundaries()).toEqual([expect.objectContaining({ status: "completed", providerCheckpointId: first })]);
    expect(deltas()).toContainEqual(expect.objectContaining({ kind: "provider.warning", summary: "Queued input dispatch failed" }));
  });

  it.each(["failed", "interrupted"] as const)("reports a recovered %s without silently losing a held request", async (outcome) => {
    await start();
    const first = prompts[0]!.id;
    await enqueue("queued");
    await shutdown();
    fake.messages.get(sessionId)!.push({ info: { id: "msg_end", role: "idle", outcome, error: { message: "execution failed" } }, parts: [] });
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: first } },
      { type: `session.execution.${outcome}`, id: "evt_end", data: outcome === "interrupted" ? { reason: "user" } : { error: { message: "execution failed" } } },
    ] });
    await syncLiveTurnParts(sessionId);
    await syncLiveTurnParts(sessionId);
    expect(prompts).toHaveLength(1);
    expect(accepted("queued")).toHaveLength(0);
    expect(boundaries()).toEqual([expect.objectContaining({ status: outcome, providerCheckpointId: first })]);
    expect(deltas()).toContainEqual(expect.objectContaining({ kind: "provider.warning", details: expect.stringContaining("queued") }));
  });
});
