import { mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBridgeForTests, syncLiveTurnParts } from "../src/bridge.js";
import { send } from "./recovery-fixture.js";
import { createFakeOpenCode, type FakeOpenCode } from "./fake-opencode.js";

const options = { permissionMode: "full", permissionScope: "full", approvalReviewer: null, permissionEscalation: null };
const session = { threadId: "thr_1", providerThreadId: "ses_1", cwd: "/tmp/a", instructionMode: "append", options };
const turn = { ...session, clientRequestId: "initial", input: [{ type: "text", text: "original", mentions: [] }] };
const flush = () => new Promise(resolve => setTimeout(resolve, 30));

type LogEvent = { type: string; data?: Record<string, unknown> };
type Evidence = {
  log?: "error" | { retained: boolean; events: (id: string) => LogEvent[] };
  inbox?: (id: string) => unknown[];
  history?: boolean;
};

describe("native steer admission", () => {
  let dir: string;
  const writes: Array<Record<string, unknown>> = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bb-steer-admission-"));
    vi.stubEnv("HOME", dir);
  });

  afterEach(() => {
    resetBridgeForTests();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
    writes.length = 0;
  });

  const deltas = () => writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
  const accepted = (id: string) => deltas().filter(delta => delta.kind === "input.accepted" && delta.clientRequestId === id);
  const cancelled = () => deltas().filter(delta => delta.kind === "provider.warning" && delta.summary === "Follow-up cancelled");

  async function prepare() {
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    const boot = () => resetBridgeForTests({ dataDir: dir, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
    boot();
    send({ id: "start", method: "thread/start", params: session });
    await flush();
    send({ id: "turn", method: "turn/start", params: turn });
    await flush();
    const initialId = fake.lastPrompt!.body.messageID as string;
    fake.messages.set("ses_1", [{ info: { id: initialId, role: "user" }, parts: [] }]);
    fake.runningIds.add("ses_1");
    fake.promptImpl = async () => { throw new Error("lost acknowledgement"); };
    send({ id: "steer", method: "turn/steer", params: { ...turn, clientRequestId: "steer", expectedTurnId: "bb-turn" } });
    await flush();
    const steerId = fake.lastPrompt!.body.messageID as string;
    expect(steerId).not.toBe(initialId);
    expect(fake.calls.promptAsync).toBe(2);
    expect(accepted("steer")).toHaveLength(0);
    return { fake, boot, initialId, steerId };
  }

  function setEvidence(fake: FakeOpenCode, initialId: string, steerId: string, evidence: Evidence) {
    fake.messages.set("ses_1", [
      { info: { id: initialId, role: "user" }, parts: [] },
      ...(evidence.history ? [
        { info: { id: steerId, role: "user" }, parts: [] },
        { info: { id: "msg_after", role: "assistant" }, parts: [{ type: "text", id: "after:t0", text: "after correction" }] },
      ] : []),
    ]);
    const log = evidence.log;
    if (log === "error") fake.client.sessionLog = async () => { throw new Error("log unavailable"); };
    else if (log) fake.client.sessionLog = async () => ({ retained: log.retained, events: log.events(steerId) });
    else fake.client.sessionLog = undefined;
    fake.client.sessionInbox = async () => evidence.inbox?.(steerId) ?? [];
  }

  const enqueued = (id: string, delivery: "steer" | "queue"): LogEvent =>
    ({ type: "session.inbox.enqueued", data: { inboxID: id, item: { type: "user", delivery } } });
  const changed = (id: string, delivery: "steer" | "queue"): LogEvent =>
    ({ type: "session.inbox.delivery.changed", data: { inboxID: id, delivery } });
  const delivered = (id: string): LogEvent => ({ type: "session.inbox.delivered", data: { inboxID: id } });

  const cases: Array<{ name: string; evidence: Evidence; outcome: "unknown" | "admitted" | "cancelled" }> = [
    { name: "retained queue change and delivered history", evidence: { history: true, log: { retained: true,
      events: id => [enqueued(id, "steer"), changed(id, "queue"), delivered(id)] } }, outcome: "unknown" },
    { name: "pending queue item and matching history without a log", evidence: { history: true,
      inbox: id => [{ id, type: "user", delivery: "queue" }] }, outcome: "unknown" },
    { name: "queue delivery followed by a contradictory steer change", evidence: { history: true, log: { retained: true,
      events: id => [enqueued(id, "queue"), delivered(id), changed(id, "steer"), delivered(id)] } }, outcome: "unknown" },
    { name: "history without any delivery-mode proof when the log fails", evidence: { history: true,
      log: "error" }, outcome: "unknown" },
    { name: "explicit pending steer when the log fails", evidence: { log: "error",
      inbox: id => [{ id, type: "user", delivery: "steer" }] }, outcome: "admitted" },
    { name: "exact cancellation despite matching history and inbox", evidence: { history: true,
      log: { retained: true, events: id => [enqueued(id, "steer"), { type: "session.inbox.cancelled", data: { inboxID: id } }] },
      inbox: id => [{ id, type: "user", delivery: "steer" }] }, outcome: "cancelled" },
    { name: "retained delivery as a steer", evidence: { log: { retained: true,
      events: id => [enqueued(id, "steer"), delivered(id)] } }, outcome: "admitted" },
    { name: "queue explicitly changed back to steer before delivery", evidence: { log: { retained: true,
      events: id => [enqueued(id, "queue"), changed(id, "steer"), delivered(id)] } }, outcome: "admitted" },
    { name: "matching history plus retained steer mode", evidence: { history: true, log: { retained: true,
      events: id => [enqueued(id, "steer")] } }, outcome: "admitted" },
    { name: "steer mode without history or inbox admission", evidence: { log: { retained: true,
      events: id => [enqueued(id, "steer")] } }, outcome: "unknown" },
    { name: "events for another input do not prove admission or cancellation", evidence: { history: true,
      log: { retained: true, events: () => [enqueued("other", "steer"), delivered("other"),
        { type: "session.inbox.cancelled", data: { inboxID: "other" } }] },
      inbox: () => [{ id: "other", type: "user", delivery: "steer" }] }, outcome: "unknown" },
    { name: "unretained cancellation and an explicit pending steer", evidence: { log: { retained: false,
      events: id => [{ type: "session.inbox.cancelled", data: { inboxID: id } }] },
      inbox: id => [{ id, type: "user", delivery: "steer" }] }, outcome: "admitted" },
    { name: "an unavailable inbox and explicit retained steer delivery", evidence: { log: { retained: true,
      events: id => [enqueued(id, "steer"), delivered(id)] }, inbox: () => { throw new Error("inbox unavailable"); } }, outcome: "admitted" },
  ];

  for (const restored of [false, true]) {
    describe(restored ? "after bridge restart" : "during the live turn", () => {
      it.each(cases)("classifies $name", async ({ evidence, outcome }) => {
        const { fake, boot, initialId, steerId } = await prepare();
        setEvidence(fake, initialId, steerId, evidence);
        if (restored) {
          writes.length = 0;
          boot();
          send({ id: "resume", method: "thread/resume", params: session });
          await flush();
        }
        await syncLiveTurnParts("ses_1");
        await syncLiveTurnParts("ses_1");
        expect(accepted("steer")).toHaveLength(outcome === "admitted" ? 1 : 0);
        expect(cancelled()).toHaveLength(outcome === "cancelled" ? 1 : 0);
        expect(fake.calls.promptAsync).toBe(2);
        if (outcome === "unknown" && evidence.history) {
          expect(deltas()).not.toContainEqual(expect.objectContaining({ kind: "item.textDelta", text: "after correction" }));
        }
      });
    });
  }

  it("keeps later corrections blocked until a queued input is proven delivered as steer", async () => {
    const { fake, initialId, steerId } = await prepare();
    send({ id: "later", method: "turn/steer", params: { ...turn, clientRequestId: "later", expectedTurnId: "bb-turn" } });
    await flush();
    setEvidence(fake, initialId, steerId, { history: true, log: { retained: true,
      events: id => [enqueued(id, "steer"), changed(id, "queue"), delivered(id)] } });
    await syncLiveTurnParts("ses_1");
    await flush();
    expect(fake.calls.promptAsync).toBe(2);
    expect(accepted("steer")).toHaveLength(0);
    expect(accepted("later")).toHaveLength(0);

    // The correction remains pending until newer evidence identifies a steer.
    fake.promptImpl = async () => {};
    setEvidence(fake, initialId, steerId, { history: true, log: { retained: true,
      events: id => [enqueued(id, "queue"), changed(id, "steer"), delivered(id)] } });
    await syncLiveTurnParts("ses_1");
    await flush();
    expect(fake.calls.promptAsync).toBe(3);
    expect(accepted("steer")).toHaveLength(1);
    expect(accepted("later")).toHaveLength(1);
  });

  it("does not acknowledge an in-flight live steer twice after a restart", async () => {
    const { fake, boot, initialId, steerId } = await prepare();
    setEvidence(fake, initialId, steerId, { history: true, log: { retained: true,
      events: id => [enqueued(id, "steer"), delivered(id)] } });
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    expect(accepted("steer")).toHaveLength(1);

    let finishWrite: (() => void) | undefined;
    fake.promptImpl = () => new Promise<void>(resolve => { finishWrite = resolve; });
    send({ id: "new-steer", method: "turn/steer", params: { ...turn, clientRequestId: "new-steer", expectedTurnId: "bb-turn" } });
    await flush();
    expect(fake.calls.promptAsync).toBe(3);
    const newId = fake.lastPrompt!.body.messageID as string;
    fake.client.sessionLog = async () => ({ retained: true, events: [enqueued(newId, "steer")] });
    fake.client.sessionInbox = async () => [{ id: newId, type: "user", delivery: "steer" }];
    await syncLiveTurnParts("ses_1");
    expect(accepted("new-steer")).toHaveLength(0);
    expect(finishWrite).toBeDefined();
    finishWrite!();
    await flush();
    await syncLiveTurnParts("ses_1");
    expect(accepted("new-steer")).toHaveLength(1);
    expect(fake.calls.promptAsync).toBe(3);
  });

  it("retries a restored admission after recovery persistence fails", async () => {
    const { fake, boot, initialId, steerId } = await prepare();
    setEvidence(fake, initialId, steerId, {});
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();
    expect(accepted("steer")).toHaveLength(0);

    // Break only the recovery-record destination while retaining the original bytes.
    const records = join(dir, "turn-recovery");
    const saved = join(dir, "turn-recovery-saved");
    renameSync(records, saved);
    writeFileSync(records, "not a directory");
    setEvidence(fake, initialId, steerId, { log: "error", inbox: id => [{ id, type: "user", delivery: "steer" }] });
    await syncLiveTurnParts("ses_1");
    expect(accepted("steer")).toHaveLength(0);
    unlinkSync(records);
    renameSync(saved, records);
    await syncLiveTurnParts("ses_1");
    expect(accepted("steer")).toHaveLength(1);
  });

  it("retries a restored cancellation after recovery persistence fails", async () => {
    const { fake, boot, initialId, steerId } = await prepare();
    setEvidence(fake, initialId, steerId, {});
    boot();
    send({ id: "resume", method: "thread/resume", params: session });
    await flush();

    const records = join(dir, "turn-recovery");
    const saved = join(dir, "turn-recovery-saved");
    renameSync(records, saved);
    writeFileSync(records, "not a directory");
    setEvidence(fake, initialId, steerId, { log: { retained: true,
      events: id => [{ type: "session.inbox.cancelled", data: { inboxID: id } }] } });
    await syncLiveTurnParts("ses_1");
    expect(cancelled()).toHaveLength(0);
    unlinkSync(records);
    renameSync(saved, records);
    await syncLiveTurnParts("ses_1");
    await syncLiveTurnParts("ses_1");
    expect(cancelled()).toHaveLength(1);
    expect(accepted("steer")).toHaveLength(0);
    expect(fake.calls.promptAsync).toBe(2);
  });
});
