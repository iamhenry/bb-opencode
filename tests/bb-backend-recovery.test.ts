import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingestOpenCodeEvent, resetBridgeForTests } from "../src/bridge.js";
import { send } from "./recovery-fixture.js";
import { createFakeOpenCode } from "./fake-opencode.js";

const installedServer = process.env.BB_BACKEND_TEST_PATH ?? join(
  homedir(), ".local/share/bb-npm/prefix/lib/node_modules/bb-app/server/dist/start-server.js",
);

type Row = Record<string, any>;
type DeltaAssembler = {
  assemble: (args: { threadId: string; deltas: Row[] }) => Row[];
  getOpenTurnId: (threadId: string) => string | undefined;
};
type Transition = { next: Row; effects: Row[]; refusal: string | null };
type Backend = {
  createDeltaAssembler: (options: Row) => DeltaAssembler;
  transitionThreadLifecycle: (state: Row, input: Row) => Transition;
  createAutomaticQueuedMessageGroupEligibility: (deps: Row, args: Row) => (group: Row[]) => boolean;
  createAsyncRerunner: () => { run: (key: string, task: () => Promise<void>) => Promise<void> };
  runThreadReadyDispatch: (deps: Row, threadId: string) => Promise<void>;
  applyEventEffects: (deps: Row, events: Row[], hostId: string | null) => Promise<Row[]>;
  executeTurnEndFollowUpBestEffort: (deps: Row, followUp: Row) => Promise<void>;
};

// BB's server does not export these internal functions. Execute exact source
// slices from the installed bundle, not a local reimplementation. Only their
// database, execution options, scheduling and template dependencies are inert
// in-memory doubles. Missing or changed anchors fail instead of silently
// switching to a lookalike. Nothing imports or starts the BB server.
function bbBackend() {
  const source = readFileSync(installedServer, "utf8");
  function section(start: string, end: string): string {
    const first = source.indexOf(start);
    if (first < 0 || source.indexOf(start, first + start.length) !== -1) {
      throw new Error(`BB backend anchor missing or ambiguous: ${start}`);
    }
    const last = source.indexOf(end, first + start.length);
    if (last < 0) throw new Error(`BB backend end anchor missing: ${end}`);
    return source.slice(first, last);
  }

  const data = {
    threads: new Map<string, Row>(),
    lifecycle: new Map<string, Row>(),
    started: new Set<string>(),
    finalOutput: new Map<string, string>(),
    queue: [] as Row[],
    parentWakeTimes: [] as number[],
    queueWakes: [] as Row[],
    queuedEvents: [] as Row[],
    errors: [] as unknown[],
    inputQueue: [] as Row[],
    dispatches: [] as Row[],
    activeWorkflowCounts: new Map<string, number>(),
    nextRow: 0,
  };

  const deps: Row = {
    db: { transaction: (fn: (tx: unknown) => unknown) => fn(deps.db) },
    config: {},
    hub: { notifyThread: vi.fn() },
    logger: { error: (...args: unknown[]) => data.errors.push(args), warn: vi.fn() },
  };
  const getThread = (_db: unknown, id: string) => data.threads.get(id) ?? null;
  const createQueuedThreadMessageInTransaction = (_tx: unknown, input: Row) => {
    const row = { ...input, id: `row_${++data.nextRow}`, state: "scheduled", coalesceState: input.coalesce?.state ?? null };
    data.queue.push(row);
    return row;
  };
  const updateCoalescedQueuedThreadMessageInTransaction = (_tx: unknown, input: Row) => {
    const row = data.queue.find((entry) => entry.id === input.id);
    if (!row) return null;
    Object.assign(row, { content: input.content, systemNotice: input.systemNotice,
      coalesceState: input.coalesceState, sendAt: input.windowEndsAt });
    return row;
  };

  const bindings: Row = {
    THREAD_DELTA_KEY_SEPARATOR: "\x1f",
    randomUUID5: () => "test-uuid",
    threadScope: () => ({ kind: "thread" }),
    turnScope: (turnId: string) => ({ kind: "turn", turnId }),
    COMPETING_TURN_ERROR_CODE: "competing_turn",
    TURN_START_UNCONFIRMED_ERROR_CODE: "turn_start_unconfirmed",
    STEER_UNCONFIRMED_ERROR_CODE: "steer_unconfirmed",
    getActiveTurnId: (_deps: unknown, id: string) => data.lifecycle.get(id)?.activeTurnId ?? null,
    isActiveTurnMainRunIdle: (_deps: unknown, thread: Row) => thread.mainRunIdle === true,
    isQueuedMessageFailedState: (state: string) => state === "failed_retrying" || state === "failed_exhausted",
    parseStoredQueuedThreadMessageWaitingOn: (row: Row) => row.waitingOn,
    getThread,
    getPendingCoalescedQueuedThreadMessage: (_tx: unknown, args: Row) =>
      data.queue.find((row) => row.threadId === args.threadId && row.coalesce?.key === args.coalesceKey && row.state === "scheduled") ?? null,
    createQueuedThreadMessageInTransaction,
    updateCoalescedQueuedThreadMessageInTransaction,
    deleteCoalescedQueuedThreadMessageInTransaction: () => { throw new Error("unexpected delete"); },
    toThreadQueuedMessage: (row: Row) => row,
    emitPluginMessageQueued: (row: Row) => data.queuedEvents.push(row),
    emitPluginMessageCancelled: () => { throw new Error("unexpected cancellation"); },
    buildExecutionOptions: async () => ({ model: null, reasoningLevel: null, permissionMode: "full", serviceTier: null }),
    requestQueuedMessageDispatchAt: (_deps: unknown, at: number) => data.parentWakeTimes.push(at),
    requestQueuedMessageDispatch: () => { throw new Error("unexpected asynchronous dispatch"); },
    listActiveBackgroundTaskCountsByThreadIds: (_db: unknown, args: Row) =>
      args.threadIds.map((id: string) => ({ activeWorkflowCount: data.activeWorkflowCounts.get(id) ?? 0 })),
    getTurnFinalOutput: (_db: unknown, args: Row) => data.finalOutput.get(`${args.threadId}:${args.turnId}`) ?? null,
    getLastThreadErrorMessage: () => null,
    sliceUtf16Head: (text: string, n: number) => text.slice(0, n),
    renderTemplate: (_name: string, args: Row) => args.updates,
    childThreadTurnNotificationBatchSchema: { parse: (value: unknown) => value },
    requireThreadEventScopeTurnId: (args: Row) => {
      if (args.scope.kind !== "turn") throw new Error("expected turn scope");
      return args.scope.turnId;
    },
    isTurnAimedAtByEarlierStop: (_db: unknown, args: Row) => data.threads.get(args.threadId)?.aimedAtByStop === true,
    hasRootStoredTurnStarted: (_db: unknown, args: Row) => data.started.has(`${args.threadId}:${args.turnId}`),
    wasTurnManuallyStopped: () => false,
    getTurnInterruption: () => undefined,
    findEnvironmentDirectoryContinuation: () => null,
    hasStoredThreadCommandFailureSystemErrorForTurn: () => false,
    isStoredTurnContextCompactionOnly: () => false,
    finishThreadLifecycle: async () => {},
    runQueuedMessageDispatch: async (_deps: unknown, wake: Row) => { data.queueWakes.push(wake); },
    claimNextQueuedThreadMessageGroup: (_db: unknown, _hub: unknown, id: string, eligible: (group: Row[]) => boolean) => {
      const row = data.inputQueue.find((entry) => entry.threadId === id && !entry.claimed);
      if (!row || !eligible([row])) return null;
      row.claimed = true;
      return [row];
    },
    sendClaimedQueuedMessageForThread: async (_deps: unknown, args: Row) => {
      data.dispatches.push({ threadId: args.thread.id, ids: args.queuedMessages.map((row: Row) => row.id) });
      for (const row of args.queuedMessages) row.sent = true;
    },
    releaseQueuedMessageClaims: () => { throw new Error("unexpected claim release"); },
    isManualCompactionActive: () => false,
    isHeldByPluginOnIdleThread: () => false,
    recordQueuedMessageDrainFailure: () => { throw new Error("unexpected drain failure"); },
    isQueuedMessageClaimLostError: () => false,
    isQueuedMessageAutoSendPausedError: () => false,
    ThreadContextClearInProgressError: class extends Error {},
    activeQueuedMessageClaimTokens: new Set(),
    isCommandTimeoutError: () => false,
    runtimeErrorLogFields: () => ({}),
    runThreadLifecycleTransaction: (_deps: unknown, id: string, input: Row) => {
      const state = data.lifecycle.get(id);
      if (!state) throw new Error(`missing in-memory state: ${id}`);
      const result: Transition = backend.transitionThreadLifecycle(state, input);
      data.lifecycle.set(id, { ...state, ...result.next });
      const thread = data.threads.get(id)!;
      const previousStatus = thread.status;
      thread.status = result.next.status;
      return { threadId: id, thread, previousStatus, statusChanged: previousStatus !== thread.status,
        effects: result.effects, refusal: result.refusal };
    },
  };

  const lifecycleTable = section("    THREAD_LIFECYCLE_EVENT_PREDICATES = {", "\n  }\n});");
  // Keep the mock projection tied to BB's installed final-output query. A BB
  // schema change must fail this suite, not silently validate the wrong rule.
  const finalOutputQuery = section("function getTurnFinalAgentMessageEventRow(db, args) {", "\nfunction listLatestTurnFinalAgentMessageEventRows(db, args) {");
  for (const predicate of ['eq(events.type, "item/completed")', 'eq(events.itemKind, "agentMessage")', "isNull(events.parentToolCallId)"]) {
    if (!finalOutputQuery.includes(predicate)) throw new Error(`BB final-output predicate changed: ${predicate}`);
  }
  const code = [
    "var THREAD_LIFECYCLE_EVENT_PREDICATES, THREAD_LIFECYCLE;",
    lifecycleTable,
    section("function isRecord3(value) {", "\n\n// ../../packages/provider-bridge-protocol/src/bridge-kit/adapter-utils.ts"),
    section("function withParentToolCallId(item, parentToolCallId) {", "\n\n// ../../packages/provider-bridge-protocol/src/assembler/delta-assembler.ts"),
    section('var UNSTAMPED_THREAD_ID = "";', "\n// src/services/providers/server-bridge-runtime.ts"),
    section("function createAsyncRerunner() {", "\n// src/services/machines/environment-storage.ts"),
    section('var UNCONFIRMED_STEER_MESSAGE = ', "\n// src/services/threads/lifecycle/run.ts"),
    section("function isParentNotifiableChildThread(thread, outcome) {", "\nfunction isLiveParentThread(args) {"),
    section("function createAutomaticQueuedMessageGroupEligibility(deps, args) {", "\nfunction admitQueuedMessage(db, thread) {"),
    section("function isQueuedMessageAutoSendCandidate(thread) {", "\nvar STALE_QUEUED_MESSAGE_CLAIM_MS"),
    section("async function withActiveQueuedMessageClaims(queuedMessages, task) {", "\nfunction claimQueuedThreadMessageForSend(deps, args) {"),
    section("async function sendNextQueuedMessageIfPresent(deps, args) {", "\nfunction isHeldByPluginOnIdleThread(deps, lead) {"),
    section("async function runThreadReadyDispatch(deps, threadId) {", "\nasync function runTurnStartedDispatch(deps, threadId) {"),
    section("function postCoalescedSystemNotice(deps, args) {", "\n// src/services/threads/parent-system-messages.ts"),
    section("function splitRenderedParentSystemSlot(args) {", "\n// src/services/threads/system-message-kind.ts"),
    section("function childOutcomeSystemMessageKind(turnStatus) {", "\n\n// src/services/threads/child-thread-notifications.ts"),
    section("var CHILD_THREAD_TURN_NOTIFICATION_BATCH_DELAY_MS = ", "\n// src/services/threads/environment-directory-continuation.ts"),
    section("function addParentTurnNotificationFollowUp(args) {", "\nasync function runReleasedTurnFollowUps(deps, args) {"),
    section("async function applyEventEffects(deps, events2, hostId) {", "\nfunction findUnstartedTurnRequestId(deps, threadId) {"),
    "return { createDeltaAssembler, transitionThreadLifecycle, createAutomaticQueuedMessageGroupEligibility, createAsyncRerunner, runThreadReadyDispatch, applyEventEffects, executeTurnEndFollowUpBestEffort };",
  ].join("\n");
  const backend = new Function(...Object.keys(bindings), code)(...Object.values(bindings)) as Backend;
  return { backend, data, deps };
}

const options = { permissionMode: "full", permissionScope: "full", approvalReviewer: null, permissionEscalation: null };

describe.skipIf(!existsSync(installedServer))("isolated installed BB backend recovery", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bb-backend-recovery-"));
    vi.stubEnv("HOME", root);
    vi.stubEnv("XDG_STATE_HOME", join(root, "state"));
    vi.stubEnv("OC_TASK_LIVE_PATH", join(root, "task-live.json"));
    vi.stubEnv("OC_TASK_BOUND_PATH", join(root, "task-bound.json"));
  });
  afterEach(() => {
    resetBridgeForTests();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ["auto", "completed", true, "stream", false], ["auto", "completed", true, "history", false],
    ["auto", "completed", true, "history", true],
    ["auto", "completed", true, "partial", false], ["auto", "completed", true, "partial", true],
    ["auto", "completed", true, "history-intermediate", false],
    ["auto", "completed", true, "closed-intermediate", false],
    ["auto", "completed", true, "partial-intermediate", false],
    ["auto", "completed", true, "closed", false], ["auto", "completed", true, "closed", true],
    ["auto", "completed", true, "empty", false],
    ["stuck", "completed", false, "stream", false], ["off", "completed", false, "stream", false],
    ["auto", "failed", true, "stream", false], ["stuck", "failed", true, "stream", false], ["off", "failed", false, "stream", false],
  ])("routes a recovered %s-policy child with %s outcome (%s notification, %s text, plugin restarted: %s) through BB", async (policy, outcome, notifies, textSource, restartPlugin) => {
    const { backend, data, deps } = bbBackend();
    const assembler = backend.createDeltaAssembler({ providerId: "opencode", entropyPrefix: "test", textDeltaFlushMs: 0 });
    const writes: Row[] = [];
    const assembled: Row[] = [];
    const fake = createFakeOpenCode();
    fake.emitIdleAfterPrompt = false;
    fake.sessions.set("child", { id: "child", parentID: "parent", directory: root });
    fake.messages.set("child", [{ info: { id: "msg_original", role: "user" }, parts: [] }]);
    fake.runningIds.add("child");
    data.threads.set("parent", { id: "parent", status: "active", archivedAt: null, deletedAt: null });
    data.threads.set("child", { id: "child", projectId: "project", title: "Child", parentThreadId: "parent",
      parentNotifications: policy, originKind: null, status: "active", archivedAt: null, deletedAt: null });
    data.lifecycle.set("child", { status: "active", archived: false, deleted: false, provisioning: false,
      activeTurnId: null, requests: [], heldCompletion: null, stop: null });
    deps.lifecycleDedupers = { queuedMessageDispatch: backend.createAsyncRerunner() };
    data.inputQueue.push({ id: "waiting-work", threadId: "child", claimToken: "fixture-token",
      state: "waiting", waitingOn: { kind: "thread-busy" } });
    resetBridgeForTests({ dataDir: root, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: (message) => {
        writes.push(message);
        const params = message.params as { threadId?: string; deltas?: Row[] } | undefined;
        if (message.method === "thread/delta" && params?.threadId === "child") {
          assembled.push(...assembler.assemble({ threadId: "child", deltas: params.deltas ?? [] }));
        }
      } });
    send({ id: "bind", method: "thread/start", params: { threadId: "child", cwd: root,
      input: [{ type: "text", text: "display-only seed", mentions: [] }],
      options: { ...options, providerOptions: { adoptSessionId: "child", bindOnly: true } } } });
    await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "bind", result: expect.anything() })));
    await vi.waitFor(() => expect(assembler.getOpenTurnId("child")).toBeDefined());
    const turnId = assembler.getOpenTurnId("child")!;
    data.lifecycle.get("child")!.activeTurnId = turnId;
    data.started.add(`child:${turnId}`);
    send({ id: "seed", method: "turn/start", params: { threadId: "child", providerThreadId: "child", clientRequestId: "seed",
      input: [{ type: "text", text: "display-only seed", mentions: [] }], options } });
    await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "seed", result: {} })));
    if (textSource === "partial" || textSource === "closed" || textSource === "closed-intermediate" || textSource === "partial-intermediate") {
      const observed = textSource === "partial" ? "Recovered" : textSource === "partial-intermediate" ? "Before" : textSource === "closed-intermediate" ? "Before tool" : "Recovered result";
      await ingestOpenCodeEvent({ type: "session.next.text.delta", properties: { sessionID: "child", textID: "answer:t0", delta: observed } });
      if (textSource === "closed" || textSource === "closed-intermediate") {
        await ingestOpenCodeEvent({ type: "session.next.text.ended", properties: { sessionID: "child", textID: "answer:t0", text: observed } });
      }
      fake.messages.set("child", [
        { info: { id: "msg_original", role: "user" }, parts: [] },
        { info: { id: "answer", role: "assistant" }, parts: [{ type: "text", id: "answer:t0", text: observed }] },
      ]);
    }
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "child", reason: "shutdown" } });
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "child" } });

    const eligible = () => backend.createAutomaticQueuedMessageGroupEligibility(deps, {
      thread: data.threads.get("child"), now: Date.now(), retryingFailure: false,
    })([{ state: "waiting", waitingOn: { kind: "thread-busy" } }]);
    expect(assembler.getOpenTurnId("child")).toBe(turnId);
    expect(assembled.filter((event) => event.type === "turn/completed")).toEqual([]);
    expect(data.threads.get("child")!.status).toBe("active");
    expect(eligible()).toBe(false);
    expect(data.queue).toHaveLength(0);
    await backend.runThreadReadyDispatch(deps, "child");
    expect(deps.logger.warn).not.toHaveBeenCalled();
    expect(data.dispatches).toEqual([]);
    expect(data.inputQueue[0].claimed).toBeUndefined();
    expect(data.errors).toEqual([]);
    expect(fake.calls.create).toBe(0);
    expect(fake.calls.promptAsync).toBe(0);

    if (restartPlugin) {
      // Reattach the plugin with the same BB turn still open: no future task
      // may be dispatched while ownership is unresolved in the restart gap.
      resetBridgeForTests({ dataDir: root, acquire: () => fake.client,
        attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: (message) => {
          writes.push(message);
          const params = message.params as { threadId?: string; deltas?: Row[] } | undefined;
          if (message.method === "thread/delta" && params?.threadId === "child") {
            assembled.push(...assembler.assemble({ threadId: "child", deltas: params.deltas ?? [] }));
          }
        } });
      fake.runningIds.delete("child");
      send({ id: "reattach", method: "thread/resume", params: { threadId: "child", providerThreadId: "child", cwd: root, options } });
      await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "reattach", result: expect.anything() })));
      await backend.runThreadReadyDispatch(deps, "child");
      expect(deps.logger.warn).not.toHaveBeenCalled();
      expect(assembler.getOpenTurnId("child")).toBe(turnId);
      expect(data.dispatches).toEqual([]);
      expect(data.queue).toEqual([]);
    }

    send({ id: "competing", method: "turn/start", params: { threadId: "child", providerThreadId: "child", clientRequestId: "competitor",
      input: [{ type: "text", text: "must not dispatch", mentions: [] }], options } });
    await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "competing", error: expect.anything() })));
    expect(fake.calls.promptAsync).toBe(0);

    fake.runningIds.delete("child");
    const error = { type: "provider.internal", status: 503, message: "fixture failure" };
    fake.messages.set("child", [
      { info: { id: "msg_original", role: "user" }, parts: [] },
      ...(outcome === "completed" && textSource !== "empty" ? [{ info: { id: "answer", role: "assistant" }, parts: [
        { type: "text", id: "answer:t0", text: textSource.endsWith("-intermediate") ? "Before tool" : "Recovered result" },
        ...(textSource.endsWith("-intermediate") ? [
          { type: "tool", id: "tool", callID: "tool", tool: "read", state: { status: "completed", input: { filePath: "/fixture" } } },
          { type: "text", id: "answer:t1", text: "Recovered result" },
        ] : []),
      ] }] : []),
      { info: { id: "msg_end", role: "idle", outcome: outcome === "completed" ? "succeeded" : "failed", ...(outcome === "failed" ? { error } : {}) }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: "msg_original" } },
      { type: outcome === "completed" ? "session.execution.succeeded" : "session.execution.failed", id: "evt_end", ...(outcome === "failed" ? { data: { error } } : {}) },
    ] });
    if (outcome === "completed" && textSource === "stream") {
      await ingestOpenCodeEvent({ type: "session.next.text.ended", properties: { sessionID: "child", textID: "answer:t0", text: "Recovered result" } });
    }
    const terminal = { type: "session.recovery.terminal", properties: { sessionID: "child", eventId: "evt_end", outcome: outcome === "completed" ? "succeeded" : "failed", ...(outcome === "failed" ? { error } : {}) } };
    await ingestOpenCodeEvent(terminal);
    await ingestOpenCodeEvent(terminal);
    const completions = assembled.filter((event) => event.type === "turn/completed");
    expect(completions).toEqual([expect.objectContaining({ status: outcome, scope: { kind: "turn", turnId } })]);
    for (const event of assembled) {
      if (event.type === "item/completed" && event.item?.type === "agentMessage") data.finalOutput.set(`child:${turnId}`, event.item.text);
    }
    if (outcome === "completed") {
      const finalItems = assembled.filter((event) => event.type === "item/completed" && event.item?.type === "agentMessage");
      if (textSource === "empty") {
        expect.soft(finalItems).toEqual([]);
      } else if (textSource.endsWith("-intermediate")) {
        expect.soft(finalItems.map((event) => event.item.text)).toEqual(["Before tool", "Recovered result"]);
        expect.soft(assembled.filter((event) => event.type === "item/agentMessage/delta").map((event) => event.delta).join(""))
          .toBe("Before toolRecovered result");
        expect.soft(assembled.indexOf(finalItems[1])).toBeLessThan(assembled.indexOf(completions[0]));
      } else {
        expect.soft(finalItems).toEqual([expect.objectContaining({ item: expect.objectContaining({ text: "Recovered result" }) })]);
        expect.soft(assembled.filter((event) => event.type === "item/agentMessage/delta").map((event) => event.delta).join(""))
          .toBe("Recovered result");
        expect.soft(assembled.indexOf(finalItems[0])).toBeLessThan(assembled.indexOf(completions[0]));
      }
    }
    const followUps = await backend.applyEventEffects(deps, [{ threadId: "child", event: completions[0] }], null);
    for (const followUp of followUps) await backend.executeTurnEndFollowUpBestEffort(deps, followUp);
    expect(data.errors).toEqual([]);
    expect(data.threads.get("child")!.status).toBe(outcome === "completed" ? "idle" : "error");
    expect(data.queue).toHaveLength(notifies ? 1 : 0);
    expect(data.queuedEvents).toHaveLength(notifies ? 1 : 0);
    expect(data.parentWakeTimes).toHaveLength(notifies ? 1 : 0);
    expect(deps.hub.notifyThread).toHaveBeenCalledTimes(notifies ? 1 : 0);
    expect(data.queueWakes).toEqual(outcome === "completed" ? [{ kind: "thread-ready", threadId: "child" }] : []);
    if (notifies) {
      expect(data.queue[0]).toMatchObject({ threadId: "parent", systemNotice: { kind: `child-${outcome}`, subject: { threadId: "child" } } });
      expect(data.queue[0]).toMatchObject({ sendAt: expect.any(Number), deliveryMode: "steer-if-supported",
        waitingOn: { kind: "time" }, payload: { kind: "inline" } });
      if (outcome === "completed") expect.soft(data.queue[0].content[0].text).toContain(textSource === "empty" ? "No final output was recorded." : "Recovered result");
      expect(data.queue[0].content[0].mentions).toEqual([expect.objectContaining({ resource: expect.objectContaining({ kind: "thread", threadId: "child" }) })]);
    }
    await backend.runThreadReadyDispatch(deps, "child");
    expect(deps.logger.warn).not.toHaveBeenCalled();
    expect(data.dispatches).toEqual(outcome === "completed" ? [{ threadId: "child", ids: ["waiting-work"] }] : []);
    expect(fake.calls.create).toBe(0);
    expect(fake.calls.promptAsync).toBe(0);
  });

  it("keeps independent hidden and visible children in separate BB queue lanes", async () => {
    const { backend, data, deps } = bbBackend();
    deps.lifecycleDedupers = { queuedMessageDispatch: backend.createAsyncRerunner() };
    for (const id of ["hidden", "visible"]) {
      data.threads.set(id, { id, visibility: id === "hidden" ? "hidden" : "normal", originKind: null,
        status: "active", archivedAt: null, deletedAt: null });
      data.lifecycle.set(id, { activeTurnId: `turn-${id}` });
      data.inputQueue.push({ id: `row-${id}`, threadId: id, claimToken: `token-${id}`,
        state: "waiting", waitingOn: { kind: "thread-busy" } });
    }
    await Promise.all([backend.runThreadReadyDispatch(deps, "hidden"), backend.runThreadReadyDispatch(deps, "visible")]);
    expect(data.dispatches).toEqual([]);
    data.threads.get("hidden")!.status = "idle";
    await Promise.all([backend.runThreadReadyDispatch(deps, "hidden"), backend.runThreadReadyDispatch(deps, "visible")]);
    expect(data.dispatches).toEqual([{ threadId: "hidden", ids: ["row-hidden"] }]);
    expect(data.inputQueue.find((row) => row.id === "row-visible")!.claimed).toBeUndefined();
    expect(data.errors).toEqual([]);
    expect(deps.logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["manual stop", { aimedAtByStop: true }],
    ["fork-origin child", { originKind: "fork" }],
    ["no parent", { parentThreadId: null }],
  ])("does not plan a parent outcome for %s", async (_name, overrides) => {
    const { backend, data, deps } = bbBackend();
    data.threads.set("child", { id: "child", projectId: "project", title: "Child", parentThreadId: "parent",
      parentNotifications: "auto", originKind: null, status: "active", archivedAt: null, deletedAt: null, ...overrides });
    data.lifecycle.set("child", { status: "active", archived: false, deleted: false, provisioning: false,
      activeTurnId: "turn", requests: [], heldCompletion: null, stop: null });
    data.started.add("child:turn");
    const event = { type: "turn/completed", scope: { kind: "turn", turnId: "turn" }, status: "completed" };
    const followUps = await backend.applyEventEffects(deps, [{ threadId: "child", event }], null);
    expect(followUps.filter((followUp) => followUp.kind === "parent-turn-notification")).toEqual([]);
    expect(data.queue).toEqual([]);
    expect(data.errors).toEqual([]);
  });

  it("keeps recovery gaps quiet at BB's parent boundary even for native background delegations", async () => {
    const { backend } = bbBackend();
    const assembler = backend.createDeltaAssembler({ providerId: "opencode", entropyPrefix: "parent", textDeltaFlushMs: 0 });
    const fake = createFakeOpenCode();
    const assembled: Row[] = [];
    const writes: Row[] = [];
    fake.emitIdleAfterPrompt = false;
    resetBridgeForTests({ dataDir: root, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: (message) => {
        writes.push(message);
        const params = message.params as { threadId?: string; deltas?: Row[] } | undefined;
        if (message.method === "thread/delta" && params?.threadId === "parent") {
          assembled.push(...assembler.assemble({ threadId: "parent", deltas: params.deltas ?? [] }));
        }
      } });
    send({ id: "parent-start", method: "thread/start", params: { threadId: "parent", cwd: root, options } });
    await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "parent-start", result: expect.anything() })));
    send({ id: "parent-turn", method: "turn/start", params: { threadId: "parent", providerThreadId: "ses_1", clientRequestId: "original",
      input: [{ type: "text", text: "original", mentions: [] }], options } });
    await vi.waitFor(() => expect(fake.calls.promptAsync).toBe(1));
    fake.sessions.set("child", { id: "child", parentID: "ses_1", directory: root });
    await ingestOpenCodeEvent({ type: "message.part.updated", properties: { sessionID: "ses_1", part: {
      id: "task", callID: "task", type: "tool", tool: "task", sessionID: "ses_1",
      state: { status: "running", input: { description: "child" }, metadata: { sessionID: "child", background: true } },
    } } });
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "child", reason: "shutdown" } });
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "child" } });
    const closures = () => assembled.filter((event) => event.type === "item/delegation/completed" && event.item?.childRef === "child");
    expect(closures()).toEqual([]);
    expect(assembled.filter((event) => event.type === "turn/completed")).toEqual([]);
    fake.messages.set("child", [{ info: { id: "msg_end", role: "idle", outcome: "succeeded" }, parts: [] }]);
    const terminal = { type: "session.recovery.terminal", properties: { sessionID: "child", eventId: "evt_end", outcome: "succeeded" } };
    await ingestOpenCodeEvent(terminal);
    await ingestOpenCodeEvent(terminal);
    expect(closures()).toEqual([expect.objectContaining({ item: expect.objectContaining({
      type: "delegation", childRef: "child", background: true, status: "completed",
    }) })]);
    expect(assembled.filter((event) => event.type === "turn/completed")).toEqual([]);
    expect(fake.calls.create).toBe(1);
    expect(fake.calls.promptAsync).toBe(1);
  });

  it("coalesces repeated BB child outcomes into one scheduled parent notice before dispatch", async () => {
    const { backend, data, deps } = bbBackend();
    data.threads.set("parent", { id: "parent", status: "active", archivedAt: null, deletedAt: null });
    data.finalOutput.set("child:turn", "Recovered result");
    const followUp = { kind: "parent-turn-notification", childThreadId: "child", projectId: "project",
      parentThreadId: "parent", title: "Child", turnStatus: "completed", turnId: "turn" };
    await backend.executeTurnEndFollowUpBestEffort(deps, followUp);
    await backend.executeTurnEndFollowUpBestEffort(deps, followUp);
    expect(data.errors).toEqual([]);
    expect(data.queue).toHaveLength(1);
    expect(data.queuedEvents).toHaveLength(1);
    expect(data.parentWakeTimes).toHaveLength(2);
    expect(deps.hub.notifyThread).toHaveBeenCalledTimes(2);
    expect(JSON.parse(data.queue[0].coalesceState)).toHaveLength(1);
    expect(data.queue[0].systemNotice.subject.outcomes).toEqual([{ threadId: "child", status: "completed" }]);
    expect(data.queue[0].content[0].text).toContain("Recovered result");
  });

  it("preserves bound-child text and places it before an ordinary idle completion", async () => {
    const { backend } = bbBackend();
    const assembler = backend.createDeltaAssembler({ providerId: "opencode", entropyPrefix: "idle", textDeltaFlushMs: 0 });
    const fake = createFakeOpenCode();
    const assembled: Row[] = [];
    const writes: Row[] = [];
    fake.sessions.set("child", { id: "child", parentID: "parent", directory: root });
    fake.messages.set("child", [{ info: { id: "msg_original", role: "user" }, parts: [] }]);
    fake.runningIds.add("child");
    resetBridgeForTests({ dataDir: root, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: (message) => {
        writes.push(message);
        const params = message.params as { threadId?: string; deltas?: Row[] } | undefined;
        if (message.method === "thread/delta" && params?.threadId === "child") {
          assembled.push(...assembler.assemble({ threadId: "child", deltas: params.deltas ?? [] }));
        }
      } });
    send({ id: "bind", method: "thread/start", params: { threadId: "child", cwd: root,
      input: [{ type: "text", text: "display-only seed", mentions: [] }],
      options: { ...options, providerOptions: { adoptSessionId: "child", bindOnly: true } } } });
    await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "bind", result: expect.anything() })));
    await vi.waitFor(() => expect(assembler.getOpenTurnId("child")).toBeDefined());
    await ingestOpenCodeEvent({ type: "session.next.text.delta", properties: { sessionID: "child", textID: "answer:t0", delta: "Streamed result" } });
    fake.runningIds.delete("child");
    await ingestOpenCodeEvent({ type: "session.idle", properties: { sessionID: "child" } });
    const text = assembled.filter((event) => event.type === "item/completed" && event.item?.type === "agentMessage");
    const completion = assembled.filter((event) => event.type === "turn/completed");
    expect(text).toEqual([expect.objectContaining({ item: expect.objectContaining({ text: "Streamed result" }) })]);
    expect(completion).toEqual([expect.objectContaining({ status: "completed" })]);
    expect(assembled.indexOf(text[0])).toBeLessThan(assembled.indexOf(completion[0]));
    expect(fake.calls.promptAsync).toBe(0);
  });

  it("closes only visible bound-child text when the recovered history ends with a DCP tag", async () => {
    const { backend } = bbBackend();
    const assembler = backend.createDeltaAssembler({ providerId: "opencode", entropyPrefix: "dcp", textDeltaFlushMs: 0 });
    const fake = createFakeOpenCode();
    const assembled: Row[] = [];
    const writes: Row[] = [];
    fake.sessions.set("child", { id: "child", parentID: "parent", directory: root });
    fake.messages.set("child", [{ info: { id: "msg_original", role: "user" }, parts: [] }]);
    fake.runningIds.add("child");
    resetBridgeForTests({ dataDir: root, acquire: () => fake.client,
      attach: async () => ({ url: fake.client.url, pid: 1, port: 9 }), write: (message) => {
        writes.push(message);
        const params = message.params as { threadId?: string; deltas?: Row[] } | undefined;
        if (message.method === "thread/delta" && params?.threadId === "child") {
          assembled.push(...assembler.assemble({ threadId: "child", deltas: params.deltas ?? [] }));
        }
      } });
    send({ id: "bind", method: "thread/start", params: { threadId: "child", cwd: root,
      input: [{ type: "text", text: "display-only seed", mentions: [] }],
      options: { ...options, providerOptions: { adoptSessionId: "child", bindOnly: true } } } });
    await vi.waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ id: "bind", result: expect.anything() })));
    await vi.waitFor(() => expect(assembler.getOpenTurnId("child")).toBeDefined());
    await ingestOpenCodeEvent({ type: "session.execution.interrupted", properties: { sessionID: "child", reason: "shutdown" } });
    fake.runningIds.delete("child");
    fake.messages.set("child", [
      { info: { id: "msg_original", role: "user" }, parts: [] },
      { info: { id: "answer", role: "assistant" }, parts: [{ type: "text", id: "answer:t0", text: "Visible @12@" }] },
      { info: { id: "msg_end", role: "idle", outcome: "succeeded" }, parts: [] },
    ]);
    fake.client.sessionLog = async () => ({ retained: true, events: [
      { type: "session.inbox.delivered", data: { inboxID: "msg_original" } },
      { type: "session.execution.succeeded", id: "evt_end" },
    ] });
    await ingestOpenCodeEvent({ type: "session.recovery.terminal", properties: { sessionID: "child", eventId: "evt_end", outcome: "succeeded" } });
    expect(assembled.filter((event) => event.type === "item/completed" && event.item?.type === "agentMessage"))
      .toEqual([expect.objectContaining({ item: expect.objectContaining({ text: "Visible" }) })]);
    expect(assembled.filter((event) => event.type === "turn/completed")).toHaveLength(1);
    expect(fake.calls.promptAsync).toBe(0);
  });

  it("does not queue an outcome for an archived or deleted parent", async () => {
    for (const field of ["archivedAt", "deletedAt"]) {
      const { backend, data, deps } = bbBackend();
      data.threads.set("parent", { id: "parent", status: "idle", archivedAt: null, deletedAt: null, [field]: 1 });
      await backend.executeTurnEndFollowUpBestEffort(deps, { kind: "parent-turn-notification", childThreadId: "child", projectId: "project",
        parentThreadId: "parent", title: "Child", turnStatus: "completed", turnId: "turn" });
      expect(data.errors).toEqual([]);
      expect(data.queue).toEqual([]);
      expect(data.parentWakeTimes).toEqual([]);
    }
  });

  it("uses BB's active-workflow guidance instead of treating an intermediate child result as final", async () => {
    const { backend, data, deps } = bbBackend();
    data.threads.set("parent", { id: "parent", status: "active", archivedAt: null, deletedAt: null });
    data.activeWorkflowCounts.set("child", 1);
    data.finalOutput.set("child:turn", "Intermediate result");
    await backend.executeTurnEndFollowUpBestEffort(deps, { kind: "parent-turn-notification", childThreadId: "child", projectId: "project",
      parentThreadId: "parent", title: "Child", turnStatus: "completed", turnId: "turn" });
    expect(data.errors).toEqual([]);
    expect(data.queue).toHaveLength(1);
    expect(data.queue[0].content[0].text).toContain("Intermediate result");
    expect(data.queue[0].content[0].text).toContain("workflow still running");
    expect(data.queue[0].content[0].text).toContain("not its final result");
  });

  it("serializes BB queue-dispatch callbacks per child while allowing independent children", async () => {
    const { backend } = bbBackend();
    const rerunner = backend.createAsyncRerunner();
    const active = new Map<string, number>();
    const peak = new Map<string, number>();
    const entered: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const task = (id: string, block = false) => async () => {
      active.set(id, (active.get(id) ?? 0) + 1);
      peak.set(id, Math.max(peak.get(id) ?? 0, active.get(id)!));
      entered.push(id);
      if (block) await held;
      active.set(id, active.get(id)! - 1);
    };
    const first = rerunner.run("child-a", task("child-a", true));
    const duplicateWake = rerunner.run("child-a", task("child-a"));
    const other = rerunner.run("child-b", task("child-b"));
    await other;
    expect(entered).toEqual(["child-a", "child-b"]);
    expect(peak.get("child-a")).toBe(1);
    release();
    await Promise.all([first, duplicateWake]);
    expect(entered).toEqual(["child-a", "child-b", "child-a"]);
    expect(peak.get("child-a")).toBe(1);
  });
});

if (process.env.BB_BACKEND_TEST_PATH && !existsSync(installedServer)) {
  throw new Error("BB_BACKEND_TEST_PATH does not point to an installed BB server bundle");
}
