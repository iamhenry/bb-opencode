import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "../server.js";
import { IMPORT_COMPLETION } from "../src/import-input.js";

describe("settings import list", () => {
  it("keeps incomplete metadata identities visible, caches durable completions, and reopens failures without a project", async () => {
    let handlers: any;
    let dispose = () => {};
    const values = new Map<string, any>();
    const sessions = ["native", "done", "pending", "failed"].map((id) => ({ id, title: id, directory: null, parentID: null, running: true }));
    const rows = sessions.map(({ id }) => ({ id: `thread-${id}`, providerId: "opencode", providerThreadId: id, environmentHostId: "host", projectId: "project", status: id === "failed" ? "error" : "idle" }));
    const metadata = (id: string) => ({ token: `token-${id}`, hostId: "host", sessionId: id });
    const listEvents = vi.fn(async ({ threadId }: { threadId: string }) => threadId === "thread-done"
      ? [{ type: "thread/extensionState/updated", data: { kind: IMPORT_COMPLETION, payload: { sessionId: "done" } } }]
      : [{ type: "thread/extensionState/updated", data: { kind: IMPORT_COMPLETION, payload: { sessionId: "wrong" } } }]);
    const send = vi.fn(async () => {});
    const spawn = vi.fn();
    const bb = {
      hosts: { experimental_client: () => ({ call: async () => ({ sessions }) }) },
      experimental_hooks: { on: vi.fn() },
      storage: { kv: { get: async (key: string) => values.get(key), set: async (key: string, value: any) => { values.set(key, value); } },
        database: () => ({ exec: () => {}, prepare: () => ({ run: () => ({ changes: 1 }) }) }) },
      providers: { register: vi.fn() }, events: { on: vi.fn() }, rpc: { register: (_: unknown, h: unknown) => { handlers = h; } },
      ui: { registerMentionProvider: vi.fn() }, cli: { register: vi.fn() }, onDispose: (fn: () => void) => { dispose = fn; }, log: { info: vi.fn(), warn: vi.fn() },
      sdk: { hosts: { list: async () => [{ id: "host" }] }, projects: { list: async () => [] }, threads: {
        list: async ({ archived }: any) => archived ? [] : rows,
        experimental_listPluginMetadata: async () => ({ threads: ["done", "pending", "failed"].map((id) => ({ threadId: `thread-${id}`, metadata: { openCodeImport: metadata(id) } })) }),
        get: async ({ threadId }: any) => rows.find((row) => row.id === threadId),
        events: { list: listEvents }, send, spawn,
      } },
    };
    await plugin(bb as unknown as BbPluginApi);
    try {
      const result = await handlers.listImport();
      expect(result.sessions).toEqual([
        expect.objectContaining({ id: "native", alreadyImported: true }),
        expect.objectContaining({ id: "done", alreadyImported: true }),
        expect.objectContaining({ id: "pending", alreadyImported: false, restoreState: "pending", blocked: false }),
        expect.objectContaining({ id: "failed", alreadyImported: false, restoreState: "failed", blocked: false }),
      ]);
      await handlers.listImport();
      expect(listEvents.mock.calls.filter(([arg]) => arg.threadId === "thread-done")).toHaveLength(1);
      listEvents.mockImplementation(async ({ threadId }) => threadId === "thread-pending"
        ? [{ type: "thread/extensionState/updated", data: { kind: IMPORT_COMPLETION, payload: { sessionId: "pending" } } }]
        : []);
      expect((await handlers.listImport()).sessions[2]).toMatchObject({ alreadyImported: true });
      // The failed bootstrap is retried on its original identity, without creating a project or thread.
      listEvents.mockImplementation(async ({ threadId }) => threadId === "thread-failed" && send.mock.calls.length
        ? [{ type: "thread/extensionState/updated", data: { kind: IMPORT_COMPLETION, payload: { sessionId: "failed" } } }]
        : []);
      expect(await handlers.openImported({ hostId: "host", sessionId: "failed" })).toEqual({ threadId: "thread-failed" });
      expect(send).toHaveBeenCalledTimes(1);
      expect(spawn).not.toHaveBeenCalled();
    } finally { dispose(); }
  });
  it("bounds concurrent completion lookups", async () => {
    let handlers: any;
    let dispose = () => {};
    let active = 0;
    let peak = 0;
    const ids = Array.from({ length: 25 }, (_, i) => `s${i}`);
    const bb = {
      hosts: { experimental_client: () => ({ call: async () => ({ sessions: ids.map((id) => ({ id, title: null, directory: "/p", parentID: null, running: false })) }) }) },
      storage: { kv: { get: vi.fn() } }, providers: { register: vi.fn() }, events: { on: vi.fn() },
      rpc: { register: (_: unknown, h: unknown) => { handlers = h; } }, ui: { registerMentionProvider: vi.fn() }, cli: { register: vi.fn() },
      onDispose: (fn: () => void) => { dispose = fn; }, log: { info: vi.fn(), warn: vi.fn() },
      sdk: { hosts: { list: async () => [{ id: "host" }] }, projects: { list: async () => [] }, threads: {
        list: async ({ archived }: any) => archived ? [] : ids.map((id) => ({ id, providerId: "opencode", status: "idle" })),
        experimental_listPluginMetadata: async () => ({ threads: ids.map((id) => ({ threadId: id, metadata: { openCodeImport: { token: id, hostId: "host", sessionId: id } } })) }),
        events: { list: async () => { peak = Math.max(peak, ++active); await new Promise((resolve) => setTimeout(resolve, 1)); active--; return []; } },
      } },
    };
    await plugin(bb as unknown as BbPluginApi);
    try {
      expect((await handlers.listImport()).sessions).toHaveLength(25);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(8);
    } finally { dispose(); }
  });
  it("only lists root sessions while retaining existing and blocked roots", async () => {
    vi.useFakeTimers();
    let handlers!: { listImport(): Promise<{ sessions: Array<{ id: string; alreadyImported: boolean; blocked: boolean }> }> };
    let dispose!: () => void;
    const hostCall = vi.fn().mockResolvedValue({ sessions: [
      { id: "root", title: "Root", directory: "/project", parentID: null, running: false },
      { id: "child", title: "Child", directory: "/project", parentID: "root", running: false },
      { id: "existing", title: "Existing", directory: null, parentID: null, running: true },
      { id: "blocked", title: "Blocked", directory: null, parentID: null, running: false },
    ] });
    const bb = {
      hosts: { experimental_client: () => ({ call: hostCall }) },
      storage: { kv: { get: vi.fn().mockResolvedValue(undefined) } },
      providers: { register: vi.fn() }, events: { on: vi.fn() },
      rpc: { register: (_contract: unknown, value: typeof handlers) => { handlers = value; } },
      ui: { registerMentionProvider: vi.fn() }, cli: { register: vi.fn() },
      onDispose: (fn: () => void) => { dispose = fn; },
      log: { info: vi.fn(), warn: vi.fn() },
      sdk: {
        hosts: { list: async () => [{ id: "host" }] },
        projects: { list: async () => [] },
        threads: { list: async ({ archived }: { archived: boolean }) => archived ? [] : [
          { id: "thread", providerId: "opencode", providerThreadId: "existing", environmentHostId: "host" },
        ] },
      },
    };
    try {
      await plugin(bb as unknown as BbPluginApi);
      const result = await handlers.listImport();
      expect(hostCall).toHaveBeenCalledWith("listSessions", {}, { hostId: "host" });
      expect(result.sessions.map((session) => session.id)).toEqual(["root", "existing", "blocked"]);
      expect(result.sessions[1]).toMatchObject({ alreadyImported: true, blocked: false });
      expect(result.sessions[2]).toMatchObject({ alreadyImported: false, blocked: true });
    } finally {
      dispose?.();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
