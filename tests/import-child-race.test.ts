import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

const live = vi.hoisted(() => ({ rows: [] as any[] }));
vi.mock("../src/task-live.js", () => ({
  listLiveTaskChildren: () => live.rows,
  boundThreadForTaskChild: () => null,
  rememberBoundTaskChild: vi.fn(),
}));
import plugin from "../server.js";

describe("Task child claim", () => {
  it("reconciles a live spawn before a concurrent manual import", async () => {
    let handlers: any;
    let dispose = () => {};
    let locked = false;
    let release!: () => void;
    let started!: () => void;
    const spawnStarted = new Promise<void>((resolve) => { started = resolve; });
    const spawnGate = new Promise<void>((resolve) => { release = resolve; });
    const values = new Map<string, unknown>();
    const rows: any[] = [{ id: "parent", projectId: "project", providerId: "opencode", providerThreadId: "root", environmentId: "env", environmentHostId: "host" }];
    live.rows = [{ parentThreadId: "parent", parentSessionId: "root", childSessionId: "child", running: true, title: "Child", prompt: null }];
    const spawn = vi.fn(async () => {
      started();
      await spawnGate;
      // The identity event is deliberately not yet visible.
      rows.push({ id: "bound", parentThreadId: "parent", projectId: "project", providerId: "opencode", environmentHostId: null });
      return { id: "bound" };
    });
    const call = vi.fn(async (method: string) => {
      if (method === "listSessions") return { sessions: [{ id: "child", parentID: "root", running: false, directory: "/child", title: "Child" }] };
      if (method === "sessionSnapshot") return { parentID: "root", directory: "/child", title: "Child", model: null };
      throw new Error(method);
    });
    const bb = {
      hosts: { experimental_client: () => ({ call }) }, experimental_hooks: { on: vi.fn() },
      storage: {
        kv: { get: async (k: string) => values.get(k), set: async (k: string, v: unknown) => { values.set(k, v); }, delete: async (k: string) => { values.delete(k); } },
        database: () => ({ exec: () => {}, prepare: (sql: string) => ({ run: () => {
          if (sql.startsWith("DELETE")) { locked = false; return { changes: 1 }; }
          if (locked) return { changes: 0 };
          locked = true; return { changes: 1 };
        } }) }),
      },
      providers: { register: vi.fn() }, events: { on: vi.fn() }, rpc: { register: (_: unknown, h: unknown) => { handlers = h; } },
      ui: { registerMentionProvider: vi.fn() }, cli: { register: vi.fn() }, onDispose: (fn: () => void) => { dispose = fn; }, log: { info: vi.fn(), warn: vi.fn() },
      sdk: { hosts: { list: async () => [{ id: "other-host" }, { id: "host" }] }, environments: { get: async () => ({ hostId: "host" }) }, projects: { get: async () => ({}) },
        threads: { get: async ({ threadId }: any) => rows.find((r) => r.id === threadId), list: async ({ archived }: any) => archived ? [] : rows, spawn } },
    };
    await plugin(bb as unknown as BbPluginApi);
    try {
      await spawnStarted;
      const manual = handlers.openTaskChild({ parentThreadId: "parent", sessionId: "child" });
      release();
      expect(await manual).toMatchObject({ threadId: "bound", created: false, error: null });
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(call).toHaveBeenCalledWith("sessionSnapshot", { sessionId: "child" }, { hostId: "host" });
    } finally { live.rows = []; release(); dispose(); }
  }, 5000);
});
