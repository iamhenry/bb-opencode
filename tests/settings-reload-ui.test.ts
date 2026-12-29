import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

type Element = {
  type: unknown;
  props: Record<string, unknown>;
};

// BB supplies React at runtime. Exercise the actual settings component with a
// small hook/element harness rather than adding React or a browser dependency.
function renderSettings(options?: { refreshFailure?: boolean }) {
  const slots: unknown[] = [];
  let cursor = 0;
  const focus = vi.fn();
  const reload = deferred<{ ok: boolean; error: string | null }>();
  const install = deferred<{
    ok: boolean;
    error: string | null;
    diskVersion: string | null;
    pendingRestart: boolean;
  }>();
  const call = vi.fn((method: string, _input: unknown) => {
    switch (method) {
      case "probe":
        return options?.refreshFailure && reloadRequested
          ? Promise.reject(new Error("Probe failed"))
          : Promise.resolve({ serverVersion: "1.0.0" });
      case "updateStatus":
        return Promise.resolve({
          diskVersion: "1.0.0",
          runningVersion: "1.0.0",
          targetVersion: "1.1.0",
          eligible: true,
          current: false,
          canRestart: true,
          error: null,
        });
      case "defaultAgent":
        return Promise.resolve({ agent: "build", options: ["build"], error: null });
      case "recoveryTimeout":
        return Promise.resolve({ seconds: "" });
      case "setRecoveryTimeout":
        return Promise.resolve(_input);
      case "reload":
        reloadRequested = true;
        return reload.promise;
      case "installUpdate":
        return install.promise;
      default:
        throw new Error(`Unexpected RPC: ${method}`);
    }
  });
  let reloadRequested = false;
  const rpc = { call };
  const hooks = {
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) {
        slots[index] = typeof initial === "function" ? initial() : initial;
      }
      return [slots[index], (next: unknown) => {
        slots[index] = typeof next === "function" ? next(slots[index]) : next;
      }];
    },
    useRef(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useId() {
      return `test-id-${cursor++}`;
    },
    useEffect(effect: () => void, dependencies?: unknown[]) {
      const index = cursor++;
      const previous = slots[index] as unknown[] | undefined;
      if (!dependencies || !previous || dependencies.some((value, i) => value !== previous[i])) {
        slots[index] = dependencies ?? [];
        effect();
      }
    },
    useLayoutEffect(effect: () => void, dependencies?: unknown[]) {
      const index = cursor++;
      const previous = slots[index] as unknown[] | undefined;
      if (!dependencies || !previous || dependencies.some((value, i) => value !== previous[i])) {
        slots[index] = dependencies ?? [];
        effect();
      }
    },
  };
  const jsx = (type: unknown, props: Record<string, unknown>): Element => {
    if (type === "button" && props.ref) {
      (props.ref as { current: unknown }).current = { focus };
    }
    return { type, props };
  };
  const modules: Record<string, unknown> = {
    react: hooks,
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "@get-bb/plugin-sdk/app": { useRpc: () => rpc },
    "./import-control.js": { ImportControl: () => null },
    "./settings.css": {},
  };
  const source = readFileSync(
    new URL("../src/app/settings-section.tsx", import.meta.url),
    "utf8",
  );
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  const exports = {} as { SettingsSection: () => Element };
  const requireMock = (name: string) => {
    if (!(name in modules)) throw new Error(`Unexpected import: ${name}`);
    return modules[name];
  };
  new Function("require", "exports", compiled)(requireMock, exports);

  return {
    call,
    focus,
    reload,
    install,
    render() {
      cursor = 0;
      return exports.SettingsSection();
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function descendants(value: unknown): Element[] {
  if (Array.isArray(value)) return value.flatMap(descendants);
  if (!value || typeof value !== "object" || !("props" in value)) return [];
  const element = value as Element;
  return [element, ...descendants(element.props.children)];
}

function text(value: unknown): string {
  if (Array.isArray(value)) return value.map(text).join("");
  if (value && typeof value === "object" && "props" in value) {
    return text((value as Element).props.children);
  }
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function button(tree: Element, label: string): Element {
  const result = descendants(tree).find((element) =>
    element.type === "button" && text(element) === label,
  );
  expect(result, `button ${label}`).toBeDefined();
  return result!;
}

function click(element: Element) {
  (element.props.onClick as () => void)();
}

async function flush() {
  for (let index = 0; index < 8; index++) await Promise.resolve();
}

describe("manual OpenCode reload confirmation", () => {
  it("shows and saves a recovery timeout with blank meaning unlimited", async () => {
    const ui = renderSettings();
    ui.render();
    await flush();
    const tree = ui.render();
    const input = descendants(tree).find((element) => element.type === "input" && element.props["aria-label"] === "Recovery timeout (seconds)");
    expect(input).toBeDefined();
    expect(text(tree)).toContain("Leave blank for unlimited");
    (input!.props.onChange as (event: unknown) => void)({ target: { value: "20" } });
    click(button(ui.render(), "Save timeout"));
    await flush();
    expect(ui.call).toHaveBeenCalledWith("setRecoveryTimeout", { seconds: "20" });
  });
  it("warns about the shared server, interruption and busy checks; cancellation sends nothing", async () => {
    const ui = renderSettings();
    let tree = ui.render();
    await flush();
    tree = ui.render();
    const trigger = button(tree, "Reload OpenCode");
    expect(trigger.props["aria-expanded"]).toBe(false);
    click(trigger);

    tree = ui.render();
    expect(button(tree, "Reload OpenCode").props["aria-expanded"]).toBe(true);
    const alert = descendants(tree).find((element) => element.props.role === "alert");
    expect(text(alert)).toContain("stops the shared OpenCode server and disconnects all clients");
    expect(text(alert)).toContain("Active work could be interrupted and unsaved progress lost");
    expect(text(alert)).toContain("blocked if sessions are busy or their status is unknown");
    expect(button(tree, "Update OpenCode").props.disabled).toBe(true);
    expect(ui.call.mock.calls.filter(([method]) => method === "reload")).toHaveLength(0);

    const staleConfirm = button(tree, "Confirm reload");
    click(button(tree, "Cancel"));
    click(staleConfirm);
    tree = ui.render();
    expect(descendants(tree).some((element) => element.props.role === "alert")).toBe(false);
    expect(button(tree, "Reload OpenCode").props["aria-expanded"]).toBe(false);
    expect(ui.focus).toHaveBeenCalledOnce();
    expect(ui.call.mock.calls.filter(([method]) => method === "reload")).toHaveLength(0);
  });

  it("sends one guarded reload after confirmation, even before a re-render", async () => {
    const ui = renderSettings();
    ui.render();
    await flush();
    click(button(ui.render(), "Reload OpenCode"));
    const confirm = button(ui.render(), "Confirm reload");
    click(confirm);
    click(confirm);
    expect(ui.call.mock.calls.filter(([method]) => method === "reload")).toEqual([
      ["reload", {}],
    ]);
    const pending = ui.render();
    expect(button(pending, "Reloading…").props.disabled).toBe(true);
    expect(button(pending, "Update OpenCode").props.disabled).toBe(true);
    expect(descendants(pending).some((element) => element.props.role === "alert")).toBe(false);

    ui.reload.resolve({ ok: true, error: null });
    await flush();
    const done = ui.render();
    expect(button(done, "Reload OpenCode").props.disabled).toBe(false);
    expect(text(descendants(done).find((element) => element.props.role === "status"))).toBe("Reloaded.");
    expect(ui.focus).toHaveBeenCalledOnce();
  });

  it("keeps the reload result and lock until status refresh finishes", async () => {
    const ui = renderSettings();
    ui.render();
    await flush();
    click(button(ui.render(), "Reload OpenCode"));
    const confirm = button(ui.render(), "Confirm reload");
    click(confirm);
    const probe = deferred<{ serverVersion: string }>();
    ui.call.mockImplementationOnce(() => probe.promise);
    ui.reload.resolve({ ok: true, error: null });
    await flush();
    const refreshing = ui.render();
    expect(text(descendants(refreshing).find((element) => element.props.role === "status"))).toBe("Reloaded.");
    expect(button(refreshing, "Reloading…").props.disabled).toBe(true);
    click(confirm);
    expect(ui.call.mock.calls.filter(([method]) => method === "reload")).toHaveLength(1);
    probe.resolve({ serverVersion: "1.1.0" });
    await flush();
    expect(button(ui.render(), "Reload OpenCode").props.disabled).toBe(false);
  });

  it.each(["OpenCode sessions are busy", "BB session idleness is unknown"])(
    "surfaces the server refusal (%s) and requires confirmation to retry",
    async (error) => {
      const ui = renderSettings({ refreshFailure: true });
      ui.render();
      await flush();
      click(button(ui.render(), "Reload OpenCode"));
      click(button(ui.render(), "Confirm reload"));
      ui.reload.resolve({ ok: false, error });
      await flush();
      const refused = ui.render();
      expect(text(descendants(refused).find((element) => element.props.role === "status"))).toBe(error);
      expect(button(refused, "Reload OpenCode").props.disabled).toBe(false);
      expect(descendants(refused).some((element) => text(element) === "Confirm reload")).toBe(false);
      expect(ui.call.mock.calls.filter(([method]) => method === "reload")).toEqual([["reload", {}]]);
    },
  );

  it("blocks concurrent update and reload, including stale click handlers", async () => {
    const ui = renderSettings();
    ui.render();
    await flush();
    const initial = ui.render();
    const update = button(initial, "Update OpenCode");
    const trigger = button(initial, "Reload OpenCode");
    click(trigger);
    click(update);
    expect(ui.call.mock.calls.filter(([method]) => method === "installUpdate")).toHaveLength(0);
    click(button(ui.render(), "Cancel"));
    click(update);
    click(update);
    click(trigger);
    const updating = ui.render();
    expect(ui.call.mock.calls.filter(([method]) => method === "installUpdate")).toHaveLength(1);
    expect(button(updating, "Reload OpenCode").props.disabled).toBe(true);
    expect(descendants(updating).some((element) => element.props.role === "alert")).toBe(false);
    expect(ui.call.mock.calls.filter(([method]) => method === "reload")).toHaveLength(0);

    ui.install.resolve({ ok: true, error: null, diskVersion: "1.1.0", pendingRestart: true });
    await flush();
    expect(button(ui.render(), "Reload OpenCode").props.disabled).toBe(false);
  });

  it("clears the in-flight lock after an RPC error", async () => {
    const ui = renderSettings();
    ui.render();
    await flush();
    click(button(ui.render(), "Reload OpenCode"));
    click(button(ui.render(), "Confirm reload"));
    ui.reload.reject(new Error("Connection lost"));
    await flush();
    const failed = ui.render();
    expect(text(descendants(failed).find((element) => element.props.role === "status"))).toBe("Connection lost");
    click(button(failed, "Reload OpenCode"));
    expect(button(ui.render(), "Confirm reload")).toBeDefined();
  });
});

describe("host reload safety gate", () => {
  it("refuses busy or unknown state and never calls restartService", async () => {
    vi.resetModules();
    const restartService = vi.fn();
    const bbSessionsIdle = vi.fn<() => Promise<true | false | "unknown">>();
    const releaseExclusive = vi.fn();
    vi.doMock("../src/process.js", () => ({
      serviceInfo: vi.fn().mockResolvedValue({ url: "http://fake-opencode" }),
      restartService,
      resolveOpenCodeBinary: vi.fn(() => "opencode"),
    }));
    vi.doMock("../src/hold.js", () => ({
      holdBlockMessage: () => null,
      acquireExclusive: () => "test-token",
      exclusiveKind: () => null,
      releaseExclusive,
    }));
    vi.doMock("../src/update.js", () => ({ bbSessionsIdle }));
    vi.doMock("../src/bridge.js", () => ({}));

    try {
      const { handleReload } = await import("../src/host-handlers.js");
      bbSessionsIdle.mockResolvedValueOnce(false).mockResolvedValueOnce("unknown");
      await expect(handleReload("/unused")).resolves.toEqual({
        ok: false,
        error: "OpenCode sessions are busy",
      });
      await expect(handleReload("/unused")).resolves.toEqual({
        ok: false,
        error: "BB session idleness is unknown",
      });
      expect(bbSessionsIdle).toHaveBeenCalledTimes(2);
      expect(restartService).not.toHaveBeenCalled();
      expect(releaseExclusive).toHaveBeenCalledTimes(2);
    } finally {
      vi.doUnmock("../src/process.js");
      vi.doUnmock("../src/hold.js");
      vi.doUnmock("../src/update.js");
      vi.doUnmock("../src/bridge.js");
      vi.resetModules();
    }
  });
});
