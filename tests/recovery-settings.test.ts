import { afterEach, describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "../server.js";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeRecoveryTimeout } from "../src/recovery-timeout.js";

const disposers: Array<() => void> = [];
afterEach(() => { for (const dispose of disposers.splice(0)) dispose(); });

async function fixture() {
  const values = new Map<string, unknown>();
  let handlers!: {
    recoveryTimeout(): Promise<{ seconds: string }>;
    setRecoveryTimeout(input: { seconds: string }): Promise<{ seconds: string }>;
  };
  const call = vi.fn(async () => ({ ok: true }));
  const bb = {
    hosts: { experimental_client: () => ({ call }) },
    storage: { kv: {
      get: async (key: string) => values.get(key),
      set: async (key: string, value: unknown) => { values.set(key, value); },
    } },
    providers: { register: vi.fn() }, events: { on: vi.fn() },
    rpc: { register: (_: unknown, value: typeof handlers) => { handlers = value; } },
    ui: { registerMentionProvider: vi.fn() }, cli: { register: vi.fn() },
    onDispose: (fn: () => void) => { disposers.push(fn); },
    log: { info: vi.fn(), warn: vi.fn() },
    sdk: { hosts: { list: async () => [{ id: "host-1" }] } },
  };
  await plugin(bb as unknown as BbPluginApi);
  return { handlers, call };
}

describe("recovery timeout setting", () => {
  it("removes the temporary settings file when atomic replacement fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "bb-timeout-"));
    try {
      mkdirSync(join(dir, "recovery-timeout-seconds"));
      expect(() => writeRecoveryTimeout(dir, "15")).toThrow();
      expect(readdirSync(dir)).toEqual(["recovery-timeout-seconds"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defaults to unlimited and rejects invalid edits without changing the last value", async () => {
    const { handlers } = await fixture();
    expect(await handlers.recoveryTimeout()).toEqual({ seconds: "" });
    expect(await handlers.setRecoveryTimeout({ seconds: "12" })).toEqual({ seconds: "12" });
    for (const seconds of ["-1", "1.5", "1s", "NaN"]) {
      await expect(handlers.setRecoveryTimeout({ seconds })).rejects.toThrow();
      expect(await handlers.recoveryTimeout()).toEqual({ seconds: "12" });
    }
    expect(await handlers.setRecoveryTimeout({ seconds: "0" })).toEqual({ seconds: "0" });
    expect(await handlers.setRecoveryTimeout({ seconds: "" })).toEqual({ seconds: "" });
  });

  it("publishes a valid live edit to each connected host", async () => {
    const { handlers, call } = await fixture();
    await handlers.setRecoveryTimeout({ seconds: "10" });
    expect(call).toHaveBeenCalledWith("setRecoveryTimeout", { seconds: "10" }, { hostId: "host-1" });
  });
});
