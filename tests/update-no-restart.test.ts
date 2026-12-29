import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { expect, it, vi } from "vitest";
import plugin from "../server.js";

it("keeps the shared service running after a successful Settings update", async () => {
  let handlers!: { installUpdate(input: object): Promise<unknown> };
  let dispose = () => {};
  const status = { binaryPath: "/fake/opencode", runningVersion: "2.6.6", targetVersion: "2.6.7" };
  const call = vi.fn()
    .mockResolvedValueOnce({ ...status, diskVersion: "2.6.6" })
    .mockResolvedValueOnce({ ...status, diskVersion: "2.6.7" });
  const installProviderCli = vi.fn(async () => [{ type: "completed", success: true }]);
  const bb = {
    hosts: { experimental_client: () => ({ call }) },
    storage: { kv: { get: vi.fn(), set: vi.fn() }, database: () => ({ exec: vi.fn(), prepare: vi.fn() }) },
    providers: { register: vi.fn() }, events: { on: vi.fn() },
    rpc: { register: (_: unknown, h: typeof handlers) => { handlers = h; } },
    ui: { registerMentionProvider: vi.fn() }, cli: { register: vi.fn() },
    onDispose: (fn: () => void) => { dispose = fn; }, log: { info: vi.fn(), warn: vi.fn() },
    sdk: { hosts: { list: async () => [{ id: "host", status: "connected" }], installProviderCli } },
  };
  await plugin(bb as unknown as BbPluginApi);
  try {
    expect(await handlers.installUpdate({})).toMatchObject({ ok: true, pendingRestart: true, runningVersion: "2.6.6" });
    expect(installProviderCli).toHaveBeenCalledOnce();
    expect(call.mock.calls.map(([method]) => method)).toEqual(["updateStatus", "updateStatus"]);
  } finally {
    dispose();
  }
});
