import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "../server.js";

describe("historical child import", () => {
  it("scopes discovery, checks the relationship, and imports into the parent project once", async () => {
    let handlers: any;
    let dispose: () => void = () => {};
    let claim = false;
    const values = new Map<string, unknown>();
    const rows: any[] = [{ id: "parent-thread", projectId: "parent-project", providerId: "opencode", providerThreadId: "parent-session", environmentId: "env", environmentHostId: "host" }];
    const call = vi.fn(async (method: string, input: any) => {
      if (method === "listSessions") return { sessions: [{ id: "child-session", parentID: "parent-session", title: "Child", directory: "/child", running: false }] };
      if (method === "sessionSnapshot") return { parentID: "parent-session", directory: "/child", title: "Child", model: null };
      throw new Error(`Unexpected call ${method}: ${JSON.stringify(input)}`);
    });
    const spawn = vi.fn(async (request: any) => {
      rows.push({ id: "child-thread", projectId: request.projectId, parentThreadId: request.parentThreadId, providerId: "opencode", environmentHostId: "host", providerThreadId: "child-session" });
      return { id: "child-thread" };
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
        projects: { get: async ({ projectId }: any) => ({ id: projectId }) },
        threads: { get: async ({ threadId }: any) => rows.find((row) => row.id === threadId), list: async ({ archived }: any) => archived ? [] : rows, spawn },
      },
    };
    await plugin(bb as unknown as BbPluginApi);
    try {
      expect((await handlers.listTaskChildren({ threadId: "parent-thread" })).children).toHaveLength(1);
      expect(call).toHaveBeenCalledWith("listSessions", { parentSessionId: "parent-session" }, { hostId: "host" });
      expect(await handlers.openTaskChild({ parentThreadId: "parent-thread", projectId: "wrong", sessionId: "other" })).toMatchObject({ threadId: null, error: "Unknown OpenCode session" });
      expect(await handlers.openTaskChild({ parentThreadId: "parent-thread", projectId: "wrong", sessionId: "child-session" })).toMatchObject({ threadId: "child-thread", created: true });
      expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ projectId: "parent-project", parentThreadId: "parent-thread", environment: { type: "host", hostId: "host", workspace: { type: "unmanaged", path: "/child" } } }));
      expect(await handlers.openTaskChild({ parentThreadId: "parent-thread", sessionId: "child-session" })).toMatchObject({ threadId: "child-thread", created: false });
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally { dispose(); }
  });
});
