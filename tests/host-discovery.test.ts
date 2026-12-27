import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  attach: vi.fn(),
  client: { getSession: vi.fn(), sessionChildren: vi.fn(), sessionIsRunning: vi.fn(), sessionMessages: vi.fn() },
}));

vi.mock("../src/client.js", async (original) => ({
  ...await original<typeof import("../src/client.js")>(),
  createSdkClient: () => mocks.client,
}));
vi.mock("../src/process.js", async (original) => ({
  ...await original<typeof import("../src/process.js")>(),
  attachOrSpawn: mocks.attach,
  activeSessionIds: async () => new Set<string>(),
}));

import { discoveryResult, evictClientsForTests, handleListSessions, handleSessionSnapshot } from "../src/host-handlers.js";

describe("host discovery", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    evictClientsForTests();
    mocks.attach.mockResolvedValue({ url: "http://fake" });
    mocks.client.getSession.mockResolvedValue({ id: "parent", directory: "/" });
    mocks.client.sessionChildren.mockResolvedValue([]);
    mocks.client.sessionIsRunning.mockResolvedValue(false);
    mocks.client.sessionMessages.mockResolvedValue([]);
  });

  it("starts the service for explicit historical discovery but not passive discovery", async () => {
    await handleListSessions("/data", "parent", true);
    expect(mocks.attach).toHaveBeenLastCalledWith({ dataDir: "/data" });
    await handleListSessions("/data", "parent");
    expect(mocks.attach).toHaveBeenLastCalledWith({ dataDir: "/data", spawn: false });
  });

  it("keeps passive unavailable discovery empty but returns structured explicit errors", async () => {
    mocks.attach.mockRejectedValue(new Error("unavailable"));
    expect(await discoveryResult(() => handleListSessions("/data", "parent"))).toEqual({ sessions: [] });
    expect(await discoveryResult(() => handleListSessions("/data", "parent", true))).toMatchObject({ ok: false, code: "service_error", error: expect.stringContaining("unavailable") });
  });

  it("returns structured errors for service, running session and missing directory", async () => {
    mocks.client.getSession.mockRejectedValueOnce(new Error("lookup failed"));
    expect(await discoveryResult(() => handleSessionSnapshot("/data", "child", true))).toEqual({ ok: false, code: "service_error", error: "lookup failed" });
    mocks.client.getSession.mockResolvedValue({ id: "child", directory: "/definitely-missing-opencode-directory" });
    mocks.client.sessionIsRunning.mockResolvedValueOnce(true);
    expect(await discoveryResult(() => handleSessionSnapshot("/data", "child", true))).toMatchObject({ ok: false, code: "running" });
    expect(await discoveryResult(() => handleSessionSnapshot("/data", "child", true))).toMatchObject({ ok: false, code: "missing_directory" });
  });

  it("does not convert child-list failures to an empty successful list", async () => {
    mocks.client.sessionChildren.mockRejectedValue(new Error("list failed"));
    expect(await discoveryResult(() => handleListSessions("/data", "parent", true))).toEqual({ ok: false, code: "service_error", error: "list failed" });
  });
});
