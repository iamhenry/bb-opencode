import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "../server.js";
import { rpcContract } from "../contract.js";
import { IMPORT_COMPLETION } from "../src/import-input.js";

async function setup() {
  let handlers: any;
  let dispose = () => {};
  const values = new Map<string, any>();
  const claims = new Set<string>();
  const projects: any[] = [];
  const threads: any[] = [];
  const metadata = new Map<string, any>();
  let directory = "/work/non-git/";
  const create = vi.fn(async ({ name, source }: any) => {
    let project = projects.find((p) => p.sources.some((s: any) => s.hostId === source.hostId && s.path.replace(/\/+$/, "") === source.path.replace(/\/+$/, "")));
    if (!project) { project = { id: `project-${projects.length}`, name, sources: [source] }; projects.push(project); }
    return project;
  });
  const spawn = vi.fn(async (request: any) => {
    const id = `thread-${threads.length}`;
    const sessionId = request.pluginMetadata.openCodeImport.sessionId;
    const row = { id, projectId: request.projectId, providerId: "opencode", providerThreadId: sessionId, environmentHostId: "host", status: "active" };
    threads.push(row); metadata.set(id, request.pluginMetadata.openCodeImport);
    return row;
  });
  const bb = {
    hosts: { experimental_client: () => ({ call: async () => ({ parentID: null, directory, title: "Session", model: null }) }) },
    experimental_hooks: { on: vi.fn() },
    storage: {
      kv: { get: async (k: string) => values.get(k), set: async (k: string, v: any) => { values.set(k, v); }, delete: async (k: string) => { values.delete(k); } },
      database: () => ({ exec: () => {}, prepare: (sql: string) => ({ run: (host: string, session: string) => {
        const key = `${host}:${session}`;
        if (sql.startsWith("DELETE")) { claims.delete(key); return { changes: 1 }; }
        if (claims.has(key)) return { changes: 0 };
        claims.add(key); return { changes: 1 };
      } }) }),
    },
    providers: { register: vi.fn() }, events: { on: vi.fn() }, rpc: { register: (_: unknown, h: unknown) => { handlers = h; } },
    ui: { registerMentionProvider: vi.fn() }, cli: { register: vi.fn() }, onDispose: (fn: () => void) => { dispose = fn; }, log: { info: vi.fn(), warn: vi.fn() },
    sdk: {
      hosts: { list: async () => [{ id: "host" }] },
      projects: { list: async () => [...projects], create, get: async ({ projectId }: any) => projects.find((p) => p.id === projectId) },
      threads: { list: async ({ archived }: any) => archived ? [] : threads, get: async ({ threadId }: any) => threads.find((t) => t.id === threadId),
        getPluginMetadata: async ({ threadId }: any) => ({ openCodeImport: metadata.get(threadId) }),
        events: { list: async ({ threadId }: any) => [{ type: "thread/extensionState/updated", data: { kind: IMPORT_COMPLETION, payload: { sessionId: threads.find((t) => t.id === threadId)?.providerThreadId } } }] }, spawn },
    },
  };
  await plugin(bb as unknown as BbPluginApi);
  return { handlers, projects, threads, create, spawn, dispose: () => dispose(), setDirectory: (s: string) => { directory = s; } };
}

describe("import with new project", () => {
  it("creates only on import, reuses it, and preserves the original directory", async () => {
    const f = await setup();
    try {
      expect(f.create).not.toHaveBeenCalled();
      await f.handlers.openImported({ hostId: "host", sessionId: "a", createProjectFrom: "/work/non-git/" });
      await f.handlers.openImported({ hostId: "host", sessionId: "b", createProjectFrom: "/work/non-git/" });
      await f.handlers.openImported({ hostId: "host", sessionId: "a", createProjectFrom: "/work/non-git/" });
      expect(f.create).toHaveBeenCalledTimes(1);
      expect(f.create).toHaveBeenCalledWith({ name: "non-git", source: { type: "local_path", hostId: "host", path: "/work/non-git/" } });
      expect(f.spawn).toHaveBeenCalledTimes(2);
      expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project-0", environment: { type: "host", hostId: "host", workspace: { type: "unmanaged", path: "/work/non-git/" } } }));
    } finally { f.dispose(); }
  });

  it("rechecks an ancestor or ambiguous match before creating", async () => {
    const f = await setup();
    try {
      f.projects.push({ id: "one", sources: [{ hostId: "host", path: "/work" }] });
      await f.handlers.openImported({ hostId: "host", sessionId: "a", createProjectFrom: "/work/non-git/" });
      expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ projectId: "one" }));
      f.projects.push({ id: "two", sources: [{ hostId: "host", path: "/work/" }] });
      await expect(f.handlers.openImported({ hostId: "host", sessionId: "b", createProjectFrom: "/work/non-git/" })).rejects.toThrow(/Multiple projects/);
      expect(f.create).not.toHaveBeenCalled();
    } finally { f.dispose(); }
  });

  it("reuses BB's native idempotent local-path create for concurrent sessions", async () => {
    const f = await setup();
    try {
      await Promise.all(["concurrent-a", "concurrent-b"].map((sessionId) =>
        f.handlers.openImported({ hostId: "host", sessionId, createProjectFrom: "/work/non-git/" })));
      expect(f.projects).toHaveLength(1);
      expect(f.spawn).toHaveBeenCalledTimes(2);
      expect(f.spawn.mock.calls.every(([request]) => request.projectId === "project-0")).toBe(true);
    } finally { f.dispose(); }
  });

  it("reconciles an uncertain create on retry and validates mutually exclusive input", async () => {
    const f = await setup();
    try {
      f.create.mockImplementationOnce(async (input: any) => { f.projects.push({ id: "created", sources: [input.source] }); throw new Error("connection lost"); });
      await expect(f.handlers.openImported({ hostId: "host", sessionId: "a", createProjectFrom: "/work/non-git/" })).rejects.toThrow("connection lost");
      await f.handlers.openImported({ hostId: "host", sessionId: "a", createProjectFrom: "/work/non-git/" });
      expect(f.create).toHaveBeenCalledTimes(1);
      expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ projectId: "created" }));
      expect(rpcContract.openImported.input.safeParse({ hostId: "host", sessionId: "a", projectId: "x", createProjectFrom: "/work/non-git/" }).success).toBe(false);
    } finally { f.dispose(); }
  });

  it("refuses creation if the session moved since the user selected its path", async () => {
    const f = await setup();
    try {
      f.setDirectory("/elsewhere");
      await expect(f.handlers.openImported({ hostId: "host", sessionId: "moved", createProjectFrom: "/work/non-git/" })).rejects.toThrow(/directory changed.*Refresh/);
      expect(f.create).not.toHaveBeenCalled();
      expect(f.spawn).not.toHaveBeenCalled();
    } finally { f.dispose(); }
  });
});
