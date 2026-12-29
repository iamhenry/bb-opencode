import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingestOpenCodeEvent, resetBridgeForTests } from "../src/bridge.js";
import { flush, options, send } from "./recovery-fixture.js";
import { createV2EventState, translateV2Event } from "../src/v2-map.js";
import { createFakeOpenCode } from "./fake-opencode.js";

const installedRetry = process.env.BB_PROVIDER_RETRY_TEST_PATH ?? join(
  homedir(), ".local/share/bb-npm/prefix/lib/node_modules/bb-app/server/dist/builtin-plugins/provider-retry/dist/server.js",
);

// Copy the installed plugin into a disposable test directory. Its newer
// host SDK exports are supplied by an inert registration shim; retry policy
// and the installed plugin's event handler remain unmodified.
let testDataDir: string;
async function retryHarness() {
  const dir = mkdtempSync(join(testDataDir, "harness-"));
  const modulePath = join(dir, "server.mjs");
  writeFileSync(join(dir, "sdk.mjs"), `export const defineRpcContract = x => x;
export const cliCommand = x => x;
export const defineCli = x => x;
export class PluginCliError extends Error {}`);
  writeFileSync(modulePath, readFileSync(installedRetry, "utf8")
    .replaceAll('"@get-bb/plugin-sdk"', '"./sdk.mjs"')
    .replace(/\/\/# sourceMappingURL=[^\r\n]*/g, ""));
  const { default: plugin } = await import(/* @vite-ignore */ pathToFileURL(modulePath).href);
  const listeners = new Map<string, (event: unknown) => Promise<void>>();
  const values = new Map<string, unknown>();
  const queue: Array<Record<string, unknown>> = [];
  let accepted = false;
  await plugin({
    settings: { define: () => ({ get: async () => ({ maximumWait: "6 hours" }), onChange: () => {} }) },
    events: { on: (name: string, callback: (event: unknown) => Promise<void>) => listeners.set(name, callback) },
    rpc: { register: () => {} },
    cli: { register: () => {} },
    storage: { kv: { get: async (key: string) => values.get(key), set: async (key: string, value: unknown) => values.set(key, value) } },
    log: { info: () => {}, warn: () => {} },
    sdk: {
      plugins: { experimental_discoverRpc: async () => [] },
      threads: {
        retry: async (args: Record<string, unknown>) => {
          if (args.threadId !== "thr_1" || args.turnRequestId !== "req_1") throw new Error("retry must target the failed request");
          queue.push({
            threadId: args.threadId,
            sendAt: args.sendAt,
            payload: { kind: "retry", retryOfTurnRequestId: args.turnRequestId, attempt: 2, reason: args.reason },
            input: [{ type: "text", text: accepted ? "Please continue." : "original input", mentions: [], visibility: "agent-only" }],
          });
        },
        queue: { list: async () => queue },
      },
    },
  });
  return {
    queue,
    values,
    async settle(deltas: Array<Record<string, unknown>>) {
      accepted = deltas.some((delta) => delta.kind === "input.accepted" && delta.clientRequestId === "req_1");
      const lastError = deltas.filter((delta) => delta.kind === "provider.error").at(-1);
      const boundary = deltas.find((delta) => delta.kind === "turn.boundary");
      if (boundary?.status !== "failed") return;
      await listeners.get("turn.failed")!({
        threadId: "thr_1", requestId: "req_1", turnId: "turn_1", inputAccepted: accepted,
        errorInfo: lastError?.errorInfo ?? null, rateLimits: null, attemptNumber: 1, originPluginId: null,
      });
    },
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}


describe.skipIf(!existsSync(installedRetry))("BB provider retry integration", () => {
  const writes: Array<Record<string, unknown>> = [];
  beforeEach(() => {
    testDataDir = mkdtempSync(join(tmpdir(), "bb-retry-data-"));
    // The bridge's maintenance mutex lives under HOME, independently of dataDir.
    vi.stubEnv("HOME", testDataDir);
  });
  afterEach(() => {
    resetBridgeForTests();
    vi.unstubAllEnvs();
    rmSync(testDataDir, { recursive: true, force: true });
    writes.length = 0;
    vi.useRealTimers();
  });

  async function startTurn() {
      const fake = createFakeOpenCode();
      fake.emitIdleAfterPrompt = false;
      resetBridgeForTests({ dataDir: testDataDir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: (message) => writes.push(message) });
      send({ id: "start", method: "thread/start", params: { threadId: "thr_1", cwd: "/tmp/a", options } });
      await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "start", result: expect.anything() })));
      send({ id: "turn", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_1", input: [{ type: "text", text: "ping", mentions: [] }], options } });
      // BB accepts input before OpenCode receives the prompt.
      await vi.waitFor(() => expect(fake.lastPrompt?.body.messageID).toEqual(expect.any(String)));
      return fake;
  }

  async function terminal(fake: ReturnType<typeof createFakeOpenCode>, error: Record<string, unknown>, prior: Array<{ type: string; data?: Record<string, unknown> }> = [], retained = true) {
      const inputId = fake.lastPrompt!.body.messageID as string;
      fake.messages.set("ses_1", [
        { info: { id: inputId, role: "user" }, parts: [] },
        { info: { id: "msg_end", role: "idle", outcome: "failed", error }, parts: [] },
      ]);
      fake.client.sessionLog = retained ? async () => ({ retained: true, events: [
        { type: "session.inbox.delivered", data: { inboxID: inputId } },
        ...prior,
        { id: "evt_end", type: "session.execution.failed", data: { error } },
      ] }) : undefined;
      for (const event of translateV2Event(createV2EventState(), { id: "evt_end", type: "session.execution.failed", data: { sessionID: "ses_1", error } })) {
        await ingestOpenCodeEvent(event);
      }
      return writes.flatMap((message) => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
  }

  it("queues BB's accepted-turn continuation after a correlated terminal provider failure", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      expect(deltas).toContainEqual(expect.objectContaining({ kind: "provider.error", errorInfo: { category: "internal", httpStatusCode: 503, providerCode: null } }));
      expect(deltas.findIndex((delta) => delta.kind === "provider.error")).toBeLessThan(deltas.findIndex((delta) => delta.kind === "turn.boundary"));
      await bb.settle(deltas);
      expect(bb.queue).toEqual([expect.objectContaining({
        threadId: "thr_1",
        payload: expect.objectContaining({ kind: "retry", retryOfTurnRequestId: "req_1", attempt: 2 }),
        input: [expect.objectContaining({ type: "text", text: "Please continue.", visibility: "agent-only" })],
      })]);
      expect(fake.calls.promptAsync).toBe(1);
    } finally {
      bb.dispose();
    }
  });

  it("does not retry when an earlier error in the same execution was nonretryable", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" }, [
        { type: "session.step.failed", data: { error: { type: "provider.invalid-request", status: 400, message: "invalid request" } } },
      ]);
      await bb.settle(deltas);
      expect(bb.queue).toHaveLength(0);
      expect(deltas.filter((delta) => delta.kind === "provider.error").at(-1)).toMatchObject({
        errorInfo: { category: "unknown", httpStatusCode: null },
      });
    } finally {
      bb.dispose();
    }
  });

  it("replaces a stale retryable error before settling a later local failure", async () => {
    const bb = await retryHarness();
    try {
      await startTurn();
      const deltas = writes.flatMap((message) => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
      deltas.push({ kind: "provider.error", message: "earlier outage", errorInfo: { category: "internal", httpStatusCode: 503, providerCode: null } });
      await ingestOpenCodeEvent({ type: "session.error", properties: { sessionID: "ses_1", error: { name: "ProviderAuthError", data: { message: "invalid credentials", status: 503 } } } });
      const resulting = writes.flatMap((message) => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
      // Model BB's earlier persisted error, then the bridge's later settlement.
      const stale = deltas.at(-1)!;
      const later = resulting.slice(deltas.length - 1);
      const events = [...deltas.slice(0, -1), stale, ...later];
      await bb.settle(events);
      expect(bb.queue).toHaveLength(0);
      expect(events.filter((delta) => delta.kind === "provider.error").at(-1)).toMatchObject({ errorInfo: { category: "unknown", httpStatusCode: null } });
    } finally { bb.dispose(); }
  });

  it("does not settle or retry on a transient error during native recovery", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "ses_1", reason: "shutdown" } });
      await ingestOpenCodeEvent({ type: "session.error", properties: { sessionID: "ses_1", error: { name: "APIError", data: { message: "provider unavailable", status: 503 } } } });
      const deltas = writes.flatMap((message) => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
      await bb.settle(deltas);
      expect(deltas.some((delta) => delta.kind === "turn.boundary")).toBe(false);
      expect(bb.queue).toHaveLength(0);
      expect(fake.calls.promptAsync).toBe(1);
    } finally { bb.dispose(); }
  });

  it("preserves a confirmed native-exhaustion diagnostic and permits manual continuation", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "aborted", message: "Execution was interrupted repeatedly and will not be resumed automatically." }, [
        { type: "session.execution.interrupted", data: { reason: "shutdown" } },
      ]);
      await bb.settle(deltas);
      expect(bb.queue).toHaveLength(0);
      expect(deltas).toContainEqual(expect.objectContaining({ kind: "provider.error", message: expect.stringMatching(/interrupted repeatedly.*not be resumed automatically/i), errorInfo: { category: "unknown", httpStatusCode: null, providerCode: null } }));
      expect(deltas).toContainEqual(expect.objectContaining({ kind: "provider.warning", details: expect.stringMatching(/manual/i) }));
      send({ id: "manual", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_manual", input: [{ type: "text", text: "continue", mentions: [] }], options } });
      await flush();
      expect(fake.calls.promptAsync).toBe(2);
    } finally { bb.dispose(); }
  });

  it("blocks an indistinguishable scheduled continuation if OpenCode has resumed", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      await bb.settle(deltas);
      expect(bb.queue).toHaveLength(1);
      fake.runningIds.add("ses_1");
      send({ id: "queued-retry", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_retry", input: [{ type: "text", text: "Please continue.", mentions: [] }], options } });
      await flush();
      expect(fake.calls.promptAsync).toBe(1);
      expect(writes).toContainEqual(expect.objectContaining({ id: "queued-retry", error: expect.objectContaining({ message: expect.stringMatching(/active|running|retry/i) }) }));
    } finally { bb.dispose(); }
  });

  it("fails closed when a queued retry reaches a reattached bridge without retry provenance", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      await bb.settle(deltas);
      expect(bb.queue).toHaveLength(1);
      resetBridgeForTests({ dataDir: testDataDir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: (message) => writes.push(message) });
      send({ id: "resume", method: "thread/resume", params: { threadId: "thr_1", providerThreadId: "ses_1", cwd: "/tmp/a", options } });
      await flush();
      fake.runningIds.add("ses_1");
      send({ id: "retry-after-restart", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_retry", input: [{ type: "text", text: "Please continue.", mentions: [] }], options } });
      await flush();
      expect(fake.calls.promptAsync).toBe(1);
      expect(writes).toContainEqual(expect.objectContaining({ id: "retry-after-restart", error: expect.objectContaining({ message: expect.stringMatching(/active|running|retry/i) }) }));
    } finally { bb.dispose(); }
  });

  it.each([false, true])("retires the durable failure guard after an accepted successful retry (restart=%s)", async restart => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      await bb.settle(deltas);
      expect(bb.queue).toHaveLength(1);
      const guardDir = join(testDataDir, "retry-guards");
      const { readdirSync } = await import("node:fs");
      expect(readdirSync(guardDir)).toHaveLength(1);
      const originalId = fake.lastPrompt!.body.messageID as string;
      send({ id: "queued-retry", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_retry", input: [{ type: "text", text: "Please continue.", mentions: [], visibility: "agent-only" }], options } });
      await vi.waitFor(() => expect(fake.calls.promptAsync).toBe(2));
      const retryId = fake.lastPrompt!.body.messageID as string;
      expect(retryId).not.toBe(originalId);
      expect(readdirSync(guardDir)).toHaveLength(1);
      fake.messages.set("ses_1", [
        { info: { id: originalId, role: "user" }, parts: [] },
        { info: { id: "msg_end", role: "idle", outcome: "failed" }, parts: [] },
        { info: { id: retryId, role: "user" }, parts: [] },
        { info: { id: "msg_retry_done", role: "idle", outcome: "succeeded" }, parts: [] },
      ]);
      fake.client.sessionLog = async () => ({ retained: true, events: [
        { type: "session.inbox.delivered", data: { inboxID: originalId } },
        { id: "evt_end", type: "session.execution.failed" },
        { type: "session.inbox.delivered", data: { inboxID: retryId } },
        { id: "evt_retry_done", type: "session.execution.succeeded" },
      ] });
      await ingestOpenCodeEvent({ type: "session.recovery.terminal", properties: { sessionID: "ses_1", eventId: "evt_retry_done", outcome: "succeeded" } });
      const boundaries = () => writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? [])
        .filter(delta => delta.kind === "turn.boundary");
      await vi.waitFor(() => expect(boundaries()).toHaveLength(2));
      expect(boundaries().at(-1)).toMatchObject({ status: "completed", providerCheckpointId: retryId });
      expect(readdirSync(guardDir)).toEqual([]);
      if (restart) {
        resetBridgeForTests({ dataDir: testDataDir, acquire: () => fake.client,
          attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
        send({ id: "resume-after-success", method: "thread/resume", params: { threadId: "thr_1", providerThreadId: "ses_1", cwd: "/tmp/a", options } });
        await flush();
      }
      send({ id: "next", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_next", input: [{ type: "text", text: "next task", mentions: [] }], options } });
      await vi.waitFor(() => expect(fake.calls.promptAsync).toBe(3));
      expect(writes).toContainEqual(expect.objectContaining({ id: "next", result: {} }));
    } finally { bb.dispose(); }
  });

  it("keeps the durable guard when retry delivery is ambiguous across restart", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      await bb.settle(deltas);
      fake.promptImpl = async () => { throw new Error("lost acknowledgement"); };
      send({ id: "ambiguous-retry", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_retry", input: [{ type: "text", text: "Please continue.", mentions: [], visibility: "agent-only" }], options } });
      await vi.waitFor(() => expect(fake.calls.promptAsync).toBe(2));
      const { readdirSync } = await import("node:fs");
      expect(readdirSync(join(testDataDir, "retry-guards"))).toHaveLength(1);
      resetBridgeForTests({ dataDir: testDataDir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
      send({ id: "resume-ambiguous", method: "thread/resume", params: { threadId: "thr_1", providerThreadId: "ses_1", cwd: "/tmp/a", options } });
      await flush();
      send({ id: "competing", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_competing", input: [{ type: "text", text: "next", mentions: [] }], options } });
      await flush();
      expect(writes).toContainEqual(expect.objectContaining({ id: "competing", error: expect.anything() }));
      expect(fake.calls.promptAsync).toBe(2);
    } finally { bb.dispose(); }
  });

  it("retains the guard after an acknowledged retry that expires with uncertain delivery", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      await bb.settle(deltas);
      send({ id: "queued-retry", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_retry", input: [{ type: "text", text: "Please continue.", mentions: [], visibility: "agent-only" }], options } });
      await vi.waitFor(() => expect(fake.calls.promptAsync).toBe(2));
      const { readdirSync } = await import("node:fs");
      expect(readdirSync(join(testDataDir, "retry-guards"))).toHaveLength(1);
      resetBridgeForTests({ dataDir: testDataDir, acquire: () => fake.client, getRecoveryTimeoutSeconds: () => 0,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
      send({ id: "resume-with-expiry", method: "thread/resume", params: { threadId: "thr_1", providerThreadId: "ses_1", cwd: "/tmp/a", options } });
      await flush();
      send({ id: "competing-after-expiry", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_next", input: [{ type: "text", text: "continue", mentions: [] }], options } });
      await flush();
      expect(writes).toContainEqual(expect.objectContaining({ id: "competing-after-expiry", error: expect.anything() }));
      expect(fake.calls.promptAsync).toBe(2);
      expect(readdirSync(join(testDataDir, "retry-guards"))).toHaveLength(1);
    } finally { bb.dispose(); }
  });

  it("retires an old failure guard when the expired retry is later verified successful", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      await bb.settle(deltas);
      const originalId = fake.lastPrompt!.body.messageID as string;
      send({ id: "queued-retry", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_retry", input: [{ type: "text", text: "Please continue.", mentions: [], visibility: "agent-only" }], options } });
      await vi.waitFor(() => expect(fake.calls.promptAsync).toBe(2));
      const retryId = fake.lastPrompt!.body.messageID as string;
      await flush();
      resetBridgeForTests({ dataDir: testDataDir, acquire: () => fake.client, getRecoveryTimeoutSeconds: () => 0,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
      send({ id: "resume-with-expiry", method: "thread/resume", params: { threadId: "thr_1", providerThreadId: "ses_1", cwd: "/tmp/a", options } });
      await flush();
      fake.messages.set("ses_1", [
        { info: { id: originalId, role: "user" }, parts: [] },
        { info: { id: "msg_end", role: "idle", outcome: "failed" }, parts: [] },
        { info: { id: retryId, role: "user" }, parts: [] },
        { info: { id: "msg_retry_done", role: "idle", outcome: "succeeded" }, parts: [] },
      ]);
      // Public history is sufficient even when the server does not retain logs.
      fake.client.sessionLog = undefined;
      send({ id: "visible-next", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_next", input: [{ type: "text", text: "next task", mentions: [] }], options } });
      await vi.waitFor(() => expect(fake.calls.promptAsync).toBe(3));
      expect(writes).toContainEqual(expect.objectContaining({ id: "visible-next", result: {} }));
      const { readdirSync } = await import("node:fs");
      expect(readdirSync(join(testDataDir, "retry-guards"))).toEqual([]);
    } finally { bb.dispose(); }
  });

  it("keeps the previous guard when the expired retry fails without sufficient eligibility evidence", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      await bb.settle(deltas);
      const originalId = fake.lastPrompt!.body.messageID as string;
      send({ id: "queued-retry", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_retry", input: [{ type: "text", text: "Please continue.", mentions: [], visibility: "agent-only" }], options } });
      await vi.waitFor(() => expect(fake.calls.promptAsync).toBe(2));
      const retryId = fake.lastPrompt!.body.messageID as string;
      await flush();
      resetBridgeForTests({ dataDir: testDataDir, acquire: () => fake.client, getRecoveryTimeoutSeconds: () => 0,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
      send({ id: "resume-with-expiry", method: "thread/resume", params: { threadId: "thr_1", providerThreadId: "ses_1", cwd: "/tmp/a", options } });
      await flush();
      fake.messages.set("ses_1", [
        { info: { id: originalId, role: "user" }, parts: [] },
        { info: { id: "msg_end", role: "idle", outcome: "failed" }, parts: [] },
        { info: { id: retryId, role: "user" }, parts: [] },
        { info: { id: "msg_retry_done", role: "idle", outcome: "failed" }, parts: [] },
      ]);
      fake.client.sessionLog = undefined;
      send({ id: "unsafe-next", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_next", input: [{ type: "text", text: "next task", mentions: [] }], options } });
      await flush();
      expect(writes).toContainEqual(expect.objectContaining({ id: "unsafe-next", error: expect.anything() }));
      const { readdirSync } = await import("node:fs");
      expect(readdirSync(join(testDataDir, "retry-guards"))).toHaveLength(1);
      expect(fake.calls.promptAsync).toBe(2);
    } finally { bb.dispose(); }
  });

  it("retires an old guard after correlated retry success following a bridge restart", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      await bb.settle(deltas);
      const originalId = fake.lastPrompt!.body.messageID as string;
      let acknowledge!: () => void;
      fake.promptImpl = () => new Promise<void>(resolve => { acknowledge = resolve; });
      send({ id: "pending-retry", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_retry", input: [{ type: "text", text: "Please continue.", mentions: [], visibility: "agent-only" }], options } });
      await vi.waitFor(() => expect(acknowledge).toBeDefined());
      const retryId = fake.lastPrompt!.body.messageID as string;
      fake.messages.set("ses_1", [
        { info: { id: originalId, role: "user" }, parts: [] },
        { info: { id: "msg_end", role: "idle", outcome: "failed" }, parts: [] },
        { info: { id: retryId, role: "user" }, parts: [] },
        { info: { id: "msg_retry_done", role: "idle", outcome: "succeeded" }, parts: [] },
      ]);
      fake.client.sessionLog = async () => ({ retained: true, events: [
        { type: "session.inbox.delivered", data: { inboxID: originalId } },
        { id: "evt_end", type: "session.execution.failed" },
        { type: "session.inbox.delivered", data: { inboxID: retryId } },
        { id: "evt_retry_done", type: "session.execution.succeeded" },
      ] });
      resetBridgeForTests({ dataDir: testDataDir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
      fake.promptImpl = undefined;
      send({ id: "resume-completed-retry", method: "thread/resume", params: { threadId: "thr_1", providerThreadId: "ses_1", cwd: "/tmp/a", options } });
      const boundaries = () => writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? [])
        .filter(delta => delta.kind === "turn.boundary");
      await vi.waitFor(() => expect(boundaries().at(-1)).toMatchObject({ status: "completed", providerCheckpointId: retryId }));
      const { readdirSync } = await import("node:fs");
      expect(readdirSync(join(testDataDir, "retry-guards"))).toEqual([]);
      send({ id: "next-after-restored-retry", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_next", input: [{ type: "text", text: "next", mentions: [] }], options } });
      await vi.waitFor(() => expect(fake.calls.promptAsync).toBe(3));
      acknowledge();
    } finally { bb.dispose(); }
  });

  it("allows only one concurrent claimant while checking a failed retry guard", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      await bb.settle(deltas);
      let release!: (items: unknown[]) => void;
      fake.client.sessionInbox = () => new Promise(resolve => { release = resolve; });
      const request = (id: string) => send({ id, method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: id, input: [{ type: "text", text: "continue", mentions: [] }], options } });
      request("first");
      await vi.waitFor(() => expect(release).toBeDefined());
      request("second");
      await flush();
      expect(writes.filter(message => message.id === "second")).toEqual([
        expect.objectContaining({ id: "second", error: expect.anything() }),
      ]);
      expect(fake.calls.promptAsync).toBe(1);
      release([]);
      await vi.waitFor(() => expect(fake.calls.promptAsync).toBe(2));
    } finally { bb.dispose(); }
  });

  it.each(["newer completed work", "running", "pending inbox", "missing retained log"])(
    "does not turn a steer into a fresh prompt with a retry guard and %s", async condition => {
      const bb = await retryHarness();
      try {
        const fake = await startTurn();
        const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
        await bb.settle(deltas);
        expect(bb.queue).toHaveLength(1);
        if (condition === "newer completed work") {
          const previous = fake.client.sessionLog!;
          fake.client.sessionLog = async id => {
            const log = await previous(id);
            return { ...log, events: [...log.events,
              { type: "session.inbox.delivered", data: { inboxID: "msg_external" } },
              { id: "evt_external", type: "session.execution.succeeded" },
            ] };
          };
        }
        if (condition === "running") fake.runningIds.add("ses_1");
        if (condition === "pending inbox") fake.client.sessionInbox = async () => [{ id: "queued" }];
        if (condition === "missing retained log") fake.client.sessionLog = undefined;
        send({ id: "guarded-steer", method: "turn/steer", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_steer", expectedTurnId: "turn_1", input: [{ type: "text", text: "continue", mentions: [] }], options } });
        await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "guarded-steer", error: expect.anything() })));
        expect(fake.calls.promptAsync).toBe(1);
        const emitted = writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
        expect(emitted).not.toContainEqual(expect.objectContaining({ kind: "input.accepted", clientRequestId: "req_steer" }));
      } finally { bb.dispose(); }
    },
  );

  it("allows a fresh steer after the retry guard is verified and retains it until success", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      await bb.settle(deltas);
      send({ id: "safe-guarded-steer", method: "turn/steer", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_steer", expectedTurnId: "turn_1", input: [{ type: "text", text: "continue", mentions: [] }], options } });
      await vi.waitFor(() => expect(fake.calls.promptAsync).toBe(2));
      expect(writes).toContainEqual(expect.objectContaining({ id: "safe-guarded-steer", result: {} }));
      expect(readdirSync(join(testDataDir, "retry-guards"))).toHaveLength(1);
    } finally { bb.dispose(); }
  });

  it("rejects a steer with an unreadable retry guard after reattachment", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      await bb.settle(deltas);
      const guardDir = join(testDataDir, "retry-guards");
      const [guardFile] = readdirSync(guardDir);
      expect(guardFile).toBeDefined();
      writeFileSync(join(guardDir, guardFile!), "invalid");
      resetBridgeForTests({ dataDir: testDataDir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: message => writes.push(message) });
      send({ id: "resume-with-invalid-guard", method: "thread/resume", params: { threadId: "thr_1", providerThreadId: "ses_1", cwd: "/tmp/a", options } });
      await flush();
      send({ id: "unknown-guard-steer", method: "turn/steer", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_steer", expectedTurnId: "turn_1", input: [{ type: "text", text: "continue", mentions: [] }], options } });
      await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "unknown-guard-steer", error: expect.anything() })));
      expect(fake.calls.promptAsync).toBe(1);
    } finally { bb.dispose(); }
  });

  it("rejects a steer while a guarded turn start is verifying ownership", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      await bb.settle(deltas);
      let release!: (items: unknown[]) => void;
      fake.client.sessionInbox = () => new Promise(resolve => { release = resolve; });
      send({ id: "verifying-start", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_retry", input: [{ type: "text", text: "continue", mentions: [] }], options } });
      await vi.waitFor(() => expect(release).toBeDefined());
      send({ id: "concurrent-steer", method: "turn/steer", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_steer", expectedTurnId: "turn_1", input: [{ type: "text", text: "continue", mentions: [] }], options } });
      await flush();
      expect(writes).toContainEqual(expect.objectContaining({ id: "concurrent-steer", error: expect.anything() }));
      expect(fake.calls.promptAsync).toBe(1);
      release([]);
      await vi.waitFor(() => expect(fake.calls.promptAsync).toBe(2));
      expect(writes).toContainEqual(expect.objectContaining({ id: "verifying-start", result: {} }));
    } finally { bb.dispose(); }
  });

  it.each(["delivered", "completed", "retention lost", "log unavailable"])("rechecks retained retry ownership when %s occurs during idle verification", async state => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      await bb.settle(deltas);
      const initial = await fake.client.sessionLog!("ses_1");
      const events = [...initial.events];
      let changed = false;
      fake.client.sessionLog = async () => {
        if (changed && state === "log unavailable") throw new Error("offline");
        return { retained: !(changed && state === "retention lost"), events: [...events] };
      };
      fake.client.sessionIsRunning = async () => {
        if (!changed) {
          changed = true;
          if (state === "delivered" || state === "completed") events.push({ type: "session.inbox.delivered", data: { inboxID: "msg_external" } });
          if (state === "completed") events.push({ id: "evt_external", type: "session.execution.succeeded" });
        }
        return false;
      };
      send({ id: "racing-retry", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_retry", input: [{ type: "text", text: "continue", mentions: [] }], options } });
      await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "racing-retry", error: expect.anything() })));
      expect(changed).toBe(true);
      expect(fake.calls.promptAsync).toBe(1);
      expect(readdirSync(join(testDataDir, "retry-guards"))).toHaveLength(1);
    } finally { bb.dispose(); }
  });

  it.each([
    ["pending inbox", (fake: ReturnType<typeof createFakeOpenCode>) => { fake.client.sessionInbox = async () => [{ id: "queued" }]; }],
    ["active execution", (fake: ReturnType<typeof createFakeOpenCode>) => { fake.runningIds.add("ses_1"); }],
    ["unknown inbox", (fake: ReturnType<typeof createFakeOpenCode>) => { fake.client.sessionInbox = async () => { throw new Error("offline"); }; }],
    ["missing retained log", (fake: ReturnType<typeof createFakeOpenCode>) => { delete fake.client.sessionLog; }],
  ])("declines retry for a confirmed terminal with %s", async (_label, arrange) => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      arrange(fake);
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" }, [], _label !== "missing retained log");
      await bb.settle(deltas);
      expect(bb.queue).toHaveLength(0);
      if (_label === "active execution") {
        expect(deltas.some((delta) => delta.kind === "turn.boundary")).toBe(false);
      } else {
        expect(deltas.filter((delta) => delta.kind === "provider.error").at(-1)).toMatchObject({ errorInfo: { category: "unknown", httpStatusCode: null } });
      }
    } finally { bb.dispose(); }
  });

  it.each([429, 500, 502, 503, 504])("does not forward HTTP %s from a nonretryable category", async (status) => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.invalid-request", status, message: "invalid request" });
      await bb.settle(deltas);
      expect(bb.queue).toHaveLength(0);
      expect(deltas.filter((delta) => delta.kind === "provider.error").at(-1)).toMatchObject({ errorInfo: { category: "unknown", httpStatusCode: null } });
    } finally { bb.dispose(); }
  });

  it("keeps a pending interaction open instead of retrying a failed terminal", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      fake.client.listPendingQuestions = async () => [{ id: "q1", sessionID: "ses_1", questions: [{ question: "Proceed?", options: [{ label: "Yes" }] }] }];
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      await bb.settle(deltas);
      expect(deltas.some((delta) => delta.kind === "turn.boundary")).toBe(false);
      expect(bb.queue).toHaveLength(0);
      expect(fake.calls.promptAsync).toBe(1);
    } finally { bb.dispose(); }
  });

  it("does not retry a missing session after a stale provider error", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      fake.client.getSession = async () => { throw Object.assign(new Error("not found"), { status: 404 }); };
      await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "ses_1", reason: "shutdown" } });
      const deltas = writes.flatMap((message) => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
      const stale = { kind: "provider.error", message: "earlier outage", errorInfo: { category: "internal", httpStatusCode: 503, providerCode: null } };
      const failure = deltas.findIndex((delta) => delta.kind === "provider.error");
      expect(failure).toBeGreaterThanOrEqual(0);
      expect(deltas).toContainEqual(expect.objectContaining({ kind: "turn.boundary", status: "failed" }));
      const events = [...deltas.slice(0, failure), stale, ...deltas.slice(failure)];
      await bb.settle(events);
      expect(bb.queue).toHaveLength(0);
      expect(events.filter((delta) => delta.kind === "provider.error").at(-1)).toMatchObject({ errorInfo: { category: "unknown", httpStatusCode: null } });
      expect(fake.calls.create).toBe(1);
    } finally { bb.dispose(); }
  });

  it("does not replay a failed maintenance operation", async () => {
    const bb = await retryHarness();
    try {
      const fake = createFakeOpenCode();
      fake.emitIdleAfterPrompt = false;
      fake.client.summarize = async () => { fake.calls.summarize.push({ id: "ses_1", body: {} }); throw new Error("provider unavailable"); };
      resetBridgeForTests({ dataDir: testDataDir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: (message) => writes.push(message) });
      send({ id: "start", method: "thread/start", params: { threadId: "thr_1", cwd: "/tmp/a", options } });
      await flush();
      send({ id: "compact", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_1", input: [{ type: "text", text: "/compact", mentions: [] }], options } });
      await flush();
      const deltas = writes.flatMap((message) => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
      await bb.settle(deltas);
      expect(bb.queue).toHaveLength(0);
      expect(fake.calls.summarize).toHaveLength(1);
      expect(fake.calls.promptAsync).toBe(0);
    } finally { bb.dispose(); }
  });

  it("keeps ambiguous prompt delivery and timeout from triggering retry", async () => {
    const bb = await retryHarness();
    try {
      const fake = createFakeOpenCode();
      fake.emitIdleAfterPrompt = false;
      fake.promptImpl = async () => { throw new Error("request timed out"); };
      resetBridgeForTests({ dataDir: testDataDir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: (message) => writes.push(message), getRecoveryTimeoutSeconds: () => 0 });
      send({ id: "start", method: "thread/start", params: { threadId: "thr_1", cwd: "/tmp/a", options } });
      await flush();
      send({ id: "turn", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_1", input: [{ type: "text", text: "ping", mentions: [] }], options } });
      await flush();
      const deltas = writes.flatMap((message) => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
      await bb.settle(deltas);
      expect(bb.queue).toHaveLength(0);
      expect(deltas).toContainEqual(expect.objectContaining({ kind: "turn.boundary", status: "interrupted" }));
      expect(fake.calls.promptAsync).toBe(1);
      expect(fake.calls.abort).toBe(0);
    } finally { bb.dispose(); }
  });

  it("does not retry after Stop even if a terminal error arrives", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
      await flush();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      await bb.settle(deltas);
      expect(bb.queue).toHaveLength(0);
      expect(deltas.filter((delta) => delta.kind === "turn.boundary")).toEqual([expect.objectContaining({ status: "interrupted" })]);
      expect(fake.calls.promptAsync).toBe(1);
    } finally { bb.dispose(); }
  });

  it("does not schedule a competing retry while the failed session still owns a child", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      fake.sessions.set("child", { id: "child", parentID: "ses_1", directory: "/tmp/a" });
      await ingestOpenCodeEvent({ type: "session.created", properties: { sessionID: "child", parentID: "ses_1" } });
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      await bb.settle(deltas);
      expect(bb.queue).toHaveLength(0);
      expect(deltas.filter(delta => delta.kind === "provider.error").at(-1)).toMatchObject({ errorInfo: { category: "unknown", httpStatusCode: null } });
      expect(fake.calls.create).toBe(1);
      expect(fake.calls.promptAsync).toBe(1);
    } finally { bb.dispose(); }
  });

  it("fails closed if a newer input was enqueued and cancelled during the failed request", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" }, [
        { type: "session.inbox.enqueued", data: { inboxID: "other" } },
        { type: "session.inbox.cancelled", data: { inboxID: "other" } },
      ]);
      await bb.settle(deltas);
      expect(bb.queue).toHaveLength(0);
      expect(deltas.filter((delta) => delta.kind === "provider.error").at(-1)).toMatchObject({ errorInfo: { category: "unknown", httpStatusCode: null } });
    } finally { bb.dispose(); }
  });

  it("does not settle a failure while a steer begins during the retry evidence check", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const inboxWaiters: Array<(items: unknown[]) => void> = [];
      fake.client.sessionInbox = () => new Promise((resolve) => { inboxWaiters.push(resolve); });
      const failure = terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      await vi.waitFor(() => expect(inboxWaiters.length).toBeGreaterThan(0));
      const originalId = fake.lastPrompt!.body.messageID;
      send({ id: "steer-during-proof", method: "turn/steer", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_steer", expectedTurnId: "turn_1", input: [{ type: "text", text: "correction", mentions: [] }], options } });
      await flush();
      // The terminal is already durable: never wake it with a correction
      // while a BB retry decision is in progress.
      expect(fake.lastPrompt!.body.messageID).toBe(originalId);
      expect(fake.calls.promptAsync).toBe(1);
      expect(writes).toContainEqual(expect.objectContaining({ id: "steer-during-proof", result: {} }));
      expect(inboxWaiters.length).toBeGreaterThan(0);
      for (const resolve of inboxWaiters) resolve([]);
      const deltas = await failure;
      await bb.settle(deltas);
      expect(bb.queue).toHaveLength(0);
      expect(deltas.some((delta) => delta.kind === "turn.boundary")).toBe(false);
    } finally { bb.dispose(); }
  });

  it.each(["newer completed work", "retention lost", "log unavailable"])(
    "does not schedule a retry when %s arrives during the terminal idle check", async condition => {
      const bb = await retryHarness();
      try {
        const fake = await startTurn();
        let release!: (items: unknown[]) => void;
        fake.client.sessionInbox = () => new Promise(resolve => { release = resolve; });
        const failure = terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
        await vi.waitFor(() => expect(release).toBeDefined());
        const previous = fake.client.sessionLog!;
        fake.client.sessionLog = async id => {
          if (condition === "log unavailable") throw new Error("offline");
          const log = await previous(id);
          if (condition === "retention lost") return { ...log, retained: false };
          return { ...log, events: [...log.events,
            { type: "session.inbox.delivered", data: { inboxID: "msg_external" } },
            { id: "evt_external", type: "session.execution.succeeded" },
          ] };
        };
        release([]);
        const deltas = await failure;
        await bb.settle(deltas);
        expect(bb.queue).toHaveLength(0);
        expect(deltas.filter(delta => delta.kind === "provider.error").at(-1)).toMatchObject({ errorInfo: { category: "unknown", httpStatusCode: null } });
        expect(fake.calls.promptAsync).toBe(1);
      } finally { bb.dispose(); }
    },
  );

  it("keeps Stop authoritative while terminal evidence is pending", async () => {
    const bb = await retryHarness();
    const fake = await startTurn();
    let release!: (items: unknown[]) => void;
    fake.client.sessionInbox = () => new Promise(resolve => { release = resolve; });
    const failure = terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
    await vi.waitFor(() => expect(release).toBeDefined());
    send({ id: "stop", method: "thread/stop", params: { threadId: "thr_1", providerThreadId: "ses_1", intent: "interrupt" } });
    release([]);
    const deltas = await failure;
    await bb.settle(deltas);
    expect(deltas.filter(d => d.kind === "turn.boundary")).toEqual([expect.objectContaining({ status: "interrupted" })]);
    expect(deltas.some(d => d.kind === "provider.error")).toBe(false);
    expect(bb.queue).toHaveLength(0);
  });

  it("fails closed if an earlier native execution in the same request was interrupted", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" }, [
        { type: "session.execution.interrupted", data: { reason: "shutdown" } },
      ]);
      await bb.settle(deltas);
      expect(bb.queue).toHaveLength(0);
      expect(deltas.filter((delta) => delta.kind === "provider.error").at(-1)).toMatchObject({ errorInfo: { category: "unknown", httpStatusCode: null } });
    } finally { bb.dispose(); }
  });

  it("keeps earlier retryable errors eligible after native provider retries finish", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const error = { type: "provider.internal", status: 503, message: "provider unavailable" };
      const deltas = await terminal(fake, error, [
        { type: "session.step.failed", data: { error } },
        { type: "session.retry.scheduled", data: { error } },
      ]);
      await bb.settle(deltas);
      expect(bb.queue).toHaveLength(1);
    } finally { bb.dispose(); }
  });

  it("blocks a retry after reattachment when newer work completed outside BB", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      const deltas = await terminal(fake, { type: "provider.internal", status: 503, message: "provider unavailable" });
      await bb.settle(deltas);
      const previousLog = fake.client.sessionLog!;
      fake.client.sessionLog = async () => {
        const log = await previousLog("ses_1");
        return { ...log, events: [...log.events,
          { type: "session.inbox.delivered", data: { inboxID: "other" } },
          { id: "evt_other", type: "session.execution.succeeded" },
        ] };
      };
      resetBridgeForTests({ dataDir: testDataDir, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: (message) => writes.push(message) });
      send({ id: "resume-after-newer", method: "thread/resume", params: { threadId: "thr_1", providerThreadId: "ses_1", cwd: "/tmp/a", options } });
      await flush();
      send({ id: "stale-retry", method: "turn/start", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_retry", input: [{ type: "text", text: "Please continue.", mentions: [] }], options } });
      await flush();
      expect(fake.calls.promptAsync).toBe(1);
    } finally { bb.dispose(); }
  });

  it("does not settle a terminal error which races an unresolved steer write", async () => {
    const bb = await retryHarness();
    try {
      const fake = await startTurn();
      let release!: () => void;
      fake.promptImpl = async () => new Promise<void>((resolve) => { release = resolve; });
      send({ id: "steer", method: "turn/steer", params: { threadId: "thr_1", providerThreadId: "ses_1", clientRequestId: "req_steer", expectedTurnId: "turn_1", input: [{ type: "text", text: "correction", mentions: [] }], options } });
      await flush();
      await ingestOpenCodeEvent({ type: "session.error", properties: { sessionID: "ses_1", error: { name: "APIError", data: { message: "provider unavailable", status: 503 } } } });
      const deltas = writes.flatMap((message) => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
      await bb.settle(deltas);
      expect(bb.queue).toHaveLength(0);
      expect(deltas.some((delta) => delta.kind === "turn.boundary")).toBe(false);
      release();
    } finally { bb.dispose(); }
  });
});
