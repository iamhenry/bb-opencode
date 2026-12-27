import { describe, expect, it, vi } from "vitest";
import { waitForImport } from "../server.js";
import { IMPORT_COMPLETION } from "../src/import-input.js";

describe("durable import completion", () => {
  function clock() {
    let now = 0;
    return { now: () => now, delay: async (ms: number) => { now += ms; } };
  }

  it("waits through asynchronous provisioning until the matching event", async () => {
    const list = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ type: "thread/extensionState/updated", data: { kind: IMPORT_COMPLETION, payload: { sessionId: "other" } } }])
      .mockResolvedValue([{ type: "thread/extensionState/updated", data: { kind: IMPORT_COMPLETION, payload: { sessionId: "source" } } }]);
    const get = vi.fn().mockResolvedValue({ status: "idle" });
    const bb = { sdk: { threads: { get, events: { list } } } } as never;
    const result = waitForImport(bb, "thread", "source", false, clock());
    await expect(result).resolves.toBeUndefined();
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("reports a bounded pending result rather than treating idle as success", async () => {
    const bb = { sdk: { threads: {
      get: vi.fn().mockResolvedValue({ status: "idle" }),
      events: { list: vi.fn().mockResolvedValue([]) },
    } } } as never;
    const result = waitForImport(bb, "thread", "source", false, clock());
    const assertion = expect(result).rejects.toThrow("still pending");
    await assertion;
  });

  it("distinguishes an observed failed import from pending provisioning", async () => {
    const get = vi.fn().mockResolvedValueOnce({ status: "active" }).mockResolvedValue({ status: "error" });
    const bb = { sdk: { threads: { get, events: { list: vi.fn().mockResolvedValue([]) } } } } as never;
    const result = waitForImport(bb, "thread", "source", false, clock());
    const assertion = expect(result).rejects.toThrow("import failed");
    await assertion;
  });
});
