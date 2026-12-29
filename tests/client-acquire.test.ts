import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireClient,
  createSdkClient,
  rememberEndpointHeaders,
  type OpenCodeClient,
} from "../src/client.js";

const openCodeMake = vi.hoisted(() => vi.fn());

vi.mock("@opencode/client", () => ({
  OpenCode: { make: openCodeMake },
}));

function stub(url: string): OpenCodeClient {
  return { url } as OpenCodeClient;
}

describe("acquireClient", () => {
  beforeEach(() => {
    openCodeMake.mockReset();
  });

  it.each(["ended", "failed"])("waits for the execution terminal after compaction %s", async (outcome) => {
    const pending: Array<(value: IteratorResult<unknown>) => void> = [];
    const stream = {
      [Symbol.asyncIterator]() { return this; },
      next() { return new Promise<IteratorResult<unknown>>((resolve) => pending.push(resolve)); },
    };
    const compact = vi.fn(async (_input: { id: string }) => ({}));
    openCodeMake.mockReturnValue({
      event: { subscribe: () => stream },
      session: { compact },
    });
    const client = createSdkClient("http://127.0.0.1:9");
    const events: Array<{ type: string; properties?: unknown }> = [];
    await client.subscribe((event) => events.push(event));
    let completed = false;
    const result = client.summarize("ses_1", { providerID: "p", modelID: "m" })
      .then(() => "success", (error: Error) => error.message)
      .finally(() => { completed = true; });
    await vi.waitFor(() => expect(pending.length).toBe(1));
    pending.shift()!({ value: {
      type: `session.compaction.${outcome}`,
      data: { sessionID: "ses_1", reason: "auto" },
    }, done: false });
    await vi.waitFor(() => expect(pending.length).toBe(1));
    pending.shift()!({ value: {
      type: "session.execution.succeeded", data: { sessionID: "ses_1" },
    }, done: false });
    await vi.waitFor(() => expect(pending.length).toBe(1));
    expect(completed).toBe(false);
    expect(events).toContainEqual({
      type: "session.recovery.terminal", properties: { sessionID: "ses_1", outcome: "succeeded", eventId: undefined },
    });
    pending.shift()!({ value: {
      type: "session.compaction.started",
      data: { sessionID: "ses_1", reason: "manual", inputID: compact.mock.calls[0][0].id },
    }, done: false });
    await vi.waitFor(() => expect(pending.length).toBe(1));
    pending.shift()!({ value: {
      type: `session.compaction.${outcome}`,
      data: { sessionID: "ses_1", reason: "manual", ...(outcome === "failed" ? { error: { message: "compact failed" } } : {}) },
    }, done: false });
    await vi.waitFor(() => expect(pending.length).toBe(1));
    expect(completed).toBe(false);
    pending.shift()!({ value: { type: "session.execution.succeeded", data: { sessionID: "ses_1" } }, done: false });
    expect(await result).toBe(outcome === "ended" ? "success" : "compact failed");
    expect(events).toContainEqual({
      type: "session.recovery.terminal", properties: { sessionID: "ses_1", outcome: "succeeded", eventId: undefined, compactTerminal: true },
    });
  });

  it.each(["failed", "interrupted"])("reports matching execution %s even without a compaction outcome", async (terminal) => {
    const pending: Array<(value: IteratorResult<unknown>) => void> = [];
    const compact = vi.fn(async (_input: { id: string }) => ({}));
    openCodeMake.mockReturnValue({
      event: { subscribe: () => ({ [Symbol.asyncIterator]() { return this; }, next() { return new Promise((resolve) => pending.push(resolve)); } }) },
      session: { compact },
    });
    const client = createSdkClient("http://127.0.0.1:9");
    await client.subscribe(() => {});
    const result = client.summarize("ses_1", { providerID: "p", modelID: "m" }).then(() => "success", (error: Error) => error.message);
    await vi.waitFor(() => expect(pending.length).toBe(1));
    pending.shift()!({ value: { type: "session.inbox.delivered", data: { sessionID: "ses_1", inboxID: compact.mock.calls[0][0].id } }, done: false });
    await vi.waitFor(() => expect(pending.length).toBe(1));
    pending.shift()!({ value: { type: `session.execution.${terminal}`, data: { sessionID: "ses_1", error: { message: "runner failed" } } }, done: false });
    expect(await result).toBe(terminal === "failed" ? "runner failed" : "Compaction execution interrupted");
  });

  it("recognizes SDK rejected compact requests without waiting for a terminal", async () => {
    openCodeMake.mockReturnValue({ event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) }, session: { compact: async () => { throw Object.assign(new Error("bad request"), { cause: { status: 400 } }); } } });
    const client = createSdkClient("http://127.0.0.1:9");
    await expect(client.summarize("ses_1", { providerID: "p", modelID: "m" })).rejects.toThrow("bad request");
  });

  it("replays a correlated terminal buffered before an ambiguous POST timeout, with runner failure overriding ended", async () => {
    vi.useFakeTimers();
    try {
      const pending: Array<(value: IteratorResult<unknown>) => void> = [];
      const compact = vi.fn((_input: { id: string }) => new Promise<never>(() => {}));
      openCodeMake.mockReturnValue({ event: { subscribe: () => ({ [Symbol.asyncIterator]() { return this; }, next() { return new Promise((resolve) => pending.push(resolve)); } }) }, session: { compact } });
      const client = createSdkClient("http://127.0.0.1:9");
      await client.subscribe(() => {});
      const result = client.summarize("ses_1", { providerID: "p", modelID: "m" }).then(() => "success", (error: Error) => error.message);
      const deliver = async (value: unknown) => { pending.shift()!({ value, done: false }); await Promise.resolve(); await Promise.resolve(); };
      const id = compact.mock.calls[0][0].id;
      await deliver({ type: "session.inbox.delivered", data: { sessionID: "ses_1", inboxID: id } });
      await deliver({ type: "session.compaction.ended", data: { sessionID: "ses_1", reason: "manual" } });
      await deliver({ type: "session.execution.failed", data: { sessionID: "ses_1", error: { message: "runner failed after summary" } } });
      await vi.advanceTimersByTimeAsync(8000);
      expect(await result).toBe("runner failed after summary");
    } finally { vi.useRealTimers(); }
  });

  it("keys clients by attach URL and recreates after eviction (ISC-67)", () => {
    const cache = new Map<string, OpenCodeClient>();
    let created = 0;
    const factory = (url: string) => {
      created += 1;
      return stub(url);
    };
    const a = acquireClient(factory, cache, "http://127.0.0.1:1");
    const a2 = acquireClient(factory, cache, "http://127.0.0.1:1");
    const b = acquireClient(factory, cache, "http://127.0.0.1:2");
    expect(a).toBe(a2);
    expect(a).not.toBe(b);
    expect(created).toBe(2);
    cache.delete("http://127.0.0.1:1");
    acquireClient(factory, cache, "http://127.0.0.1:1");
    expect(created).toBe(3);
  });

  it("does not route late events from a closed stream to its replacement", async () => {
    const reads: Array<(event: IteratorResult<unknown>) => void> = [];
    openCodeMake.mockReturnValue({ event: { subscribe: () => ({
      [Symbol.asyncIterator]() { return this; },
      next() { return new Promise(resolve => reads.push(resolve)); },
    }) } });
    const client = createSdkClient("http://127.0.0.1:9");
    const first = await client.subscribe(() => {});
    first.unsubscribe();
    const handler = vi.fn();
    const second = await client.subscribe(handler);
    const idle = { value: { type: "session.execution.succeeded", data: { sessionID: "ses_1" } }, done: false };
    reads.shift()!(idle);
    await Promise.resolve();
    expect(handler).not.toHaveBeenCalled();
    reads.shift()!(idle);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    second.unsubscribe();
  });

  it("keeps invalid interaction snapshots distinct from an empty queue", async () => {
    openCodeMake.mockReturnValue({
      session: { form: { list: async () => null } },
      permission: { list: async () => ({}) },
    });
    const client = createSdkClient("http://127.0.0.1:9");
    await expect(client.listPendingPermissions("ses_1")).rejects.toThrow("Invalid permission list");
    await expect(client.listPendingQuestions("ses_1")).rejects.toThrow("Invalid form list");
  });

  it("reads only ID, type and delivery from the public pending inbox", async () => {
    const list = vi.fn(async () => [{ id: "msg_1", type: "user", delivery: "steer", payload: { text: "private" } }]);
    openCodeMake.mockReturnValue({ session: { inbox: { list } } });
    const client = createSdkClient("http://127.0.0.1:9");
    await expect(client.sessionInbox!("ses_1")).resolves.toEqual([{ id: "msg_1", type: "user", delivery: "steer" }]);
    expect(list).toHaveBeenCalledWith({ sessionID: "ses_1" });
  });

  it("bounds checks for uncertain replies when the transport hangs", async () => {
    vi.useFakeTimers();
    try {
      const list = () => new Promise<never>(() => {});
      openCodeMake.mockReturnValue({ session: { form: { list } }, permission: { list } });
      const client = createSdkClient("http://127.0.0.1:9");
      const checks = Promise.all([
        expect(client.listPendingQuestions("ses_1")).rejects.toThrow("form.list timed out"),
        expect(client.listPendingPermissions("ses_1")).rejects.toThrow("permission.list timed out"),
      ]);
      await vi.advanceTimersByTimeAsync(8001);
      await checks;
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports an ambiguous command timeout without dispatching the command twice", async () => {
    vi.useFakeTimers();
    try {
      const command = vi.fn(() => new Promise<never>(() => {}));
      openCodeMake.mockReturnValue({ session: {
        get: async () => ({}), command,
        instructions: { entry: { list: async () => [{ key: "bb", value: "" }] } },
      } });
      const client = createSdkClient("http://127.0.0.1:9");
      const check = expect(client.sessionCommand("ses_1", { command: "review" }))
        .rejects.toThrow("session.command timed out");
      await vi.advanceTimersByTimeAsync(60_000);
      await check;
      expect(command).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not report idle for an invalid active-session response", async () => {
    openCodeMake.mockReturnValue({ session: { active: async () => null } });
    await expect(createSdkClient("http://127.0.0.1:9").sessionIsRunning("ses_1"))
      .rejects.toThrow("invalid response");
  });

  it("recreates a cached client when service authentication changes at the same URL", () => {
    const url = "http://fake-auth.invalid";
    const cache = new Map<string, OpenCodeClient>();
    const factory = vi.fn(stub);
    rememberEndpointHeaders(url, { authorization: "Basic first" });
    const first = acquireClient(factory, cache, url);
    expect(acquireClient(factory, cache, url)).toBe(first);
    rememberEndpointHeaders(url, { authorization: "Basic second" });
    expect(acquireClient(factory, cache, url)).not.toBe(first);
    expect(factory).toHaveBeenCalledTimes(2);
    rememberEndpointHeaders(url, undefined);
  });

  it("warms a cold workspace before accepting an empty model catalog", async () => {
    const calls: Array<{ method: string; input: unknown }> = [];
    let modelReads = 0;
    openCodeMake.mockReturnValue({
      provider: {
        async list(input: unknown) {
          calls.push({ method: "provider", input });
          return { data: [{ id: "openai", name: "OpenAI" }] };
        },
      },
      model: {
        async list(input: unknown) {
          calls.push({ method: "model", input });
          modelReads += 1;
          return modelReads === 1
            ? { data: [] }
            : {
                data: [
                  {
                    id: "gpt-test",
                    providerID: "openai",
                    enabled: true,
                  },
                ],
              };
        },
      },
    });

    const result = await createSdkClient("http://127.0.0.1:9").providers(
      "/tmp/cold-workspace",
    );

    expect(calls).toEqual([
      {
        method: "provider",
        input: { location: { directory: "/tmp/cold-workspace" } },
      },
      {
        method: "model",
        input: { location: { directory: "/tmp/cold-workspace" } },
      },
      {
        method: "model",
        input: { location: { directory: "/tmp/cold-workspace" } },
      },
    ]);
    expect(result.providers).toEqual([
      {
        id: "openai",
        name: "OpenAI",
        models: {
          "gpt-test": {
            id: "gpt-test",
            providerID: "openai",
            enabled: true,
          },
        },
      },
    ]);
  });
});
