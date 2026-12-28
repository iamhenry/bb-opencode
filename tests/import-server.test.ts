import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "../server.js";
import { IMPORT_COMPLETION } from "../src/import-input.js";

describe("historical child import", () => {
  it("scopes discovery, checks the relationship, and imports into the parent project once", async () => {
    let handlers: any;
    let dispose: () => void = () => {};
    let claim = false;
    const values = new Map<string, unknown>();
    const rows: any[] = [{ id: "parent-thread", projectId: "parent-project", providerId: "opencode", providerThreadId: "parent-session", environmentId: "env", environmentHostId: "host" }];
    let metadata: unknown;
    const call = vi.fn(async (method: string, input: any) => {
      if (method === "listSessions" && !input.parentSessionId) return { sessions: [{ id: "root-a", title: null, directory: "/a", parentID: null, running: false }, { id: "root-b", title: null, directory: "/b", parentID: null, running: false }] };
      if (method === "listSessions") return { sessions: [{ id: "child-session", parentID: "parent-session", title: "Child", directory: "/child", running: false }] };
      if (method === "sessionSnapshot" && input.sessionId.startsWith("root-")) return { parentID: null, directory: `/${input.sessionId}`, title: null, model: null };
      if (method === "sessionSnapshot") return { parentID: "parent-session", directory: "/child", title: "Child", model: null };
      throw new Error(`Unexpected call ${method}: ${JSON.stringify(input)}`);
    });
    const spawn = vi.fn(async (request: any) => {
      metadata = request.pluginMetadata.openCodeImport;
      const sessionId = request.pluginMetadata.openCodeImport.sessionId;
      const id = sessionId === "child-session" ? "child-thread" : `thread-${sessionId}`;
      rows.push({ id, projectId: request.projectId, parentThreadId: request.parentThreadId, providerId: "opencode", environmentHostId: "host", providerThreadId: sessionId });
      return { id };
    });
    const bb = {
      hosts: { experimental_client: () => ({ call }) },
      experimental_hooks: { on: vi.fn() },
      storage: {
        kv: { get: async (key: string) => values.get(key), set: async (key: string, value: unknown) => { values.set(key, value); }, delete: async (key: string) => { values.delete(key); } },
        database: () => ({ exec: () => {}, prepare: (sql: string) => ({ run: () => {
          if (sql.startsWith("DELETE")) { claim = false; return { changes: 1 }; }
          if (claim) return { changes: 0 };
          claim = true; return { changes: 1 };
        } }) }),
      },
      providers: { register: vi.fn() }, events: { on: vi.fn() },
      rpc: { register: (_: unknown, value: unknown) => { handlers = value; } },
      ui: { registerMentionProvider: vi.fn() }, cli: { register: vi.fn() },
      onDispose: (fn: () => void) => { dispose = fn; }, log: { info: vi.fn(), warn: vi.fn() },
      sdk: {
        hosts: { list: async () => [{ id: "host" }] },
        environments: { get: async () => ({ hostId: "host" }) },
        projects: { get: async ({ projectId }: any) => ({ id: projectId }), list: async () => [] },
        threads: {
          get: async ({ threadId }: any) => rows.find((row) => row.id === threadId),
          getPluginMetadata: async () => ({ openCodeImport: metadata }),
          events: { list: async ({ threadId }: { threadId: string }) => [{ type: "thread/extensionState/updated", data: { kind: IMPORT_COMPLETION, payload: { sessionId: rows.find((row) => row.id === threadId)?.providerThreadId } } }] },
          list: vi.fn(async ({ archived }: any) => archived ? [] : rows),
          spawn,
        },
      },
    };
    await plugin(bb as unknown as BbPluginApi);
    try {
      expect((await handlers.listTaskChildren({ threadId: "parent-thread" })).children).toHaveLength(1);
      expect(call).toHaveBeenCalledWith("listSessions", { parentSessionId: "parent-session", requireAvailable: true }, { hostId: "host" });
      expect(await handlers.openTaskChild({ parentThreadId: "parent-thread", projectId: "wrong", sessionId: "other" })).toMatchObject({ threadId: null, error: "Unknown OpenCode session" });
      const listsBefore = bb.sdk.threads.list.mock.calls.length;
      expect(await handlers.openTaskChild({ parentThreadId: "parent-thread", projectId: "wrong", sessionId: "child-session" })).toMatchObject({ threadId: "child-thread", created: true });
      expect(bb.sdk.threads.list.mock.calls.length - listsBefore).toBe(2); // live and archived, once each
      expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ projectId: "parent-project", parentThreadId: "parent-thread", environment: { type: "host", hostId: "host", workspace: { type: "unmanaged", path: "/child" } } }));
      expect(await handlers.openTaskChild({ parentThreadId: "parent-thread", sessionId: "child-session" })).toMatchObject({ threadId: "child-thread", created: false });
      expect(spawn).toHaveBeenCalledTimes(1);
      await handlers.listImport();
      const listsAfterDiscovery = bb.sdk.threads.list.mock.calls.length;
      for (const sessionId of ["root-a", "root-b"]) {
        expect(await handlers.openImported({ hostId: "host", projectId: "parent-project", sessionId })).toEqual({ threadId: `thread-${sessionId}` });
        expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({ title: `OpenCode session ${sessionId}` }));
      }
      expect(bb.sdk.threads.list.mock.calls.length).toBe(listsAfterDiscovery);
    } finally { dispose(); }
  });

  it("uses the validated original directory on older bb", async () => {
    let handlers: any;
    let dispose = () => {};
    const values = new Map<string, unknown>();
    const parent = { id: "parent", projectId: "project", providerId: "opencode", providerThreadId: "root", environmentId: "env", environmentHostId: "host" };
    const call = vi.fn(async (method: string) => method === "listSessions"
      ? { sessions: [{ id: "child", parentID: "root", running: false }] }
      : { parentID: "root", directory: "/original", title: "Child", model: null });
    const spawn = vi.fn(async () => ({ id: "bound" }));
    const bb = {
      hosts: { experimental_client: () => ({ call }) },
      storage: { kv: { get: async (k: string) => values.get(k), set: async (k: string, v: unknown) => { values.set(k, v); } },
        database: () => ({ exec: () => {}, prepare: () => ({ run: () => ({ changes: 1 }) }) }) },
      providers: { register: vi.fn() }, events: { on: vi.fn() }, rpc: { register: (_: unknown, h: unknown) => { handlers = h; } },
      ui: { registerMentionProvider: vi.fn() }, cli: { register: vi.fn() }, onDispose: (fn: () => void) => { dispose = fn; }, log: { info: vi.fn(), warn: vi.fn() },
      sdk: { hosts: { list: async () => [{ id: "host" }] }, environments: { get: async () => ({ hostId: "host" }) },
        threads: { get: async () => parent, list: async ({ archived }: any) => archived ? [] : [parent], spawn } },
    };
    await plugin(bb as unknown as BbPluginApi);
    try {
      expect(await handlers.openTaskChild({ parentThreadId: "parent", sessionId: "child" })).toMatchObject({ threadId: "bound", created: true });
      expect(call).toHaveBeenCalledWith("sessionSnapshot", { sessionId: "child", requireIdleDirectory: true }, { hostId: "host" });
      expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ environment: { type: "host", hostId: "host", workspace: { type: "unmanaged", path: "/original" } } }));
    } finally { dispose(); }
  });
});
