import { afterEach, describe, expect, it, vi } from "vitest";
import { waitForImport } from "../server.js";
import { IMPORT_COMPLETION } from "../src/import-input.js";

describe("durable import completion", () => {
  afterEach(() => vi.useRealTimers());

  it("waits through asynchronous provisioning until the matching event", async () => {
    vi.useFakeTimers();
    const list = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ type: "thread/extensionState/updated", data: { kind: IMPORT_COMPLETION, payload: { sessionId: "other" } } }])
      .mockResolvedValue([{ type: "thread/extensionState/updated", data: { kind: IMPORT_COMPLETION, payload: { sessionId: "source" } } }]);
    const get = vi.fn().mockResolvedValue({ status: "idle" });
    const bb = { sdk: { threads: { get, events: { list } } } } as never;
    const result = waitForImport(bb, "thread", "source");
    await vi.advanceTimersByTimeAsync(500);
    await expect(result).resolves.toBeUndefined();
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("reports a bounded pending result rather than treating idle as success", async () => {
    vi.useFakeTimers();
    const bb = { sdk: { threads: {
      get: vi.fn().mockResolvedValue({ status: "idle" }),
      events: { list: vi.fn().mockResolvedValue([]) },
    } } } as never;
    const result = waitForImport(bb, "thread", "source");
    const assertion = expect(result).rejects.toThrow("still pending");
    await vi.advanceTimersByTimeAsync(30_000);
    await assertion;
  });

  it("distinguishes an observed failed import from pending provisioning", async () => {
    vi.useFakeTimers();
    const get = vi.fn().mockResolvedValueOnce({ status: "active" }).mockResolvedValue({ status: "error" });
    const bb = { sdk: { threads: { get, events: { list: vi.fn().mockResolvedValue([]) } } } } as never;
    const result = waitForImport(bb, "thread", "source");
    const assertion = expect(result).rejects.toThrow("import failed");
    await vi.advanceTimersByTimeAsync(250);
    await assertion;
  });
});
