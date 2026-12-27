import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  attach: vi.fn(),
  list: vi.fn(),
  children: vi.fn(),
  get: vi.fn(),
}));

vi.mock("../src/process.js", async (original) => ({
  ...await original<typeof import("../src/process.js")>(),
  attachOrSpawn: mocks.attach,
  activeSessionIds: vi.fn().mockResolvedValue(new Set()),
}));
vi.mock("../src/client.js", async (original) => ({
  ...await original<typeof import("../src/client.js")>(),
  createSdkClient: () => ({
    listSessions: mocks.list,
    sessionChildren: mocks.children,
    getSession: mocks.get,
  }),
}));
vi.mock("../src/task-live.js", () => ({ listLiveTaskChildren: () => [] }));

import { evictClientsForTests, handleListSessions } from "../src/host-handlers.js";

describe("import session discovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    evictClientsForTests();
    mocks.attach.mockResolvedValue({ url: "http://fake-opencode" });
    mocks.list.mockResolvedValue([{ id: "root" }]);
    mocks.children.mockResolvedValue([]);
    mocks.get.mockResolvedValue({ directory: "/project" });
  });

  it("starts the canonical service and requests complete import listing", async () => {
    const result = await handleListSessions("/data");
    expect(mocks.attach).toHaveBeenCalledWith({ dataDir: "/data" });
    expect(mocks.list).toHaveBeenCalledWith({ forImport: true });
    expect(result.sessions.map((session) => session.id)).toEqual(["root"]);
  });

  it("surfaces global discovery failures", async () => {
    mocks.attach.mockRejectedValue(new Error("service failed"));
    await expect(handleListSessions("/data")).rejects.toThrow("service failed");
  });

  it("keeps parent discovery attach-only and tolerates a stopped service", async () => {
    mocks.attach.mockRejectedValue(new Error("not running"));
    await expect(handleListSessions("/data", "parent")).resolves.toEqual({ sessions: [] });
    expect(mocks.attach).toHaveBeenCalledWith({ dataDir: "/data", spawn: false });
  });

  it("reports a stopped service for explicit historical discovery without starting it", async () => {
    mocks.attach.mockRejectedValue(new Error("not running"));
    await expect(handleListSessions("/data", "parent", true)).rejects.toThrow("Start the OpenCode service and retry");
    expect(mocks.attach).toHaveBeenCalledWith({ dataDir: "/data", spawn: false });
  });
});
