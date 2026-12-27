import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "../server.js";

describe("settings import list", () => {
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
