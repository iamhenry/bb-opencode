import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as importBatch from "../src/app/import-batch.js";
import * as importFilter from "../src/app/import-filter.js";
import * as importEnvironment from "../src/import-environment.js";

type Element = {
  type: string;
  props: Record<string, unknown> & { children?: Element | Element[] | string | null };
};

const harness = vi.hoisted(() => ({
  state: [] as unknown[],
  cursor: 0,
  calls: [] as Array<{ method: string; args: unknown }>,
  navigation: [] as string[],
  rows: [
    { id: "old", title: "Сессия imported", alreadyImported: true },
    { id: "pending", title: "Pending restore", alreadyImported: true, restoreState: "pending" },
    { id: "blocked", title: "Blocked", blocked: true },
    { id: "first", title: "Сессия первая" },
    { id: "second", title: "Сессия вторая" },
    { id: "other", title: "Other work" },
  ].map((row) => ({
    blocked: false,
    alreadyImported: false,
    blockReason: null,
    directory: "/project",
    ...row,
  })),
}));

const react = {
  useState(initial: unknown) {
    const index = harness.cursor++;
    if (!(index in harness.state)) harness.state[index] = typeof initial === "function" ? initial() : initial;
    return [harness.state[index], (value: unknown) => {
      harness.state[index] = typeof value === "function" ? value(harness.state[index]) : value;
    }];
  },
  useRef(initial: unknown) {
    const index = harness.cursor++;
    if (!(index in harness.state)) harness.state[index] = { current: initial };
    return harness.state[index];
  },
  useLayoutEffect(effect: () => void) {
    const index = harness.cursor++;
    if (!(index in harness.state)) {
      harness.state[index] = true;
      effect();
    }
  },
  createElement(type: string, props: Record<string, unknown> | null, ...children: Element[]) {
    return { type, props: { ...props, children } };
  },
};

const jsxRuntime = {
  Fragment: "fragment",
  jsxDEV: (type: string, props: Record<string, unknown>) => ({ type, props }),
};

const bbApp = {
  useRpc: () => ({ call: async (method: string, args: unknown) => {
    harness.calls.push({ method, args });
    if (method === "listImport") {
      return { hostId: "host", sessions: harness.rows, projects: [{ id: "p", name: "Project", paths: ["/project"] }] };
    }
    const sessionId = (args as { sessionId: string }).sessionId;
    if (sessionId === "first") throw new Error("Synthetic error");
    return { threadId: `thread-${sessionId}` };
  } }),
  useBbNavigate: () => ({ toThread: (id: string) => harness.navigation.push(id) }),
};

// The plugin host provides React. Exercise the real component and handlers with a
// small hook/JSX harness rather than adding React or a browser dependency to tests.
const source = readFileSync(new URL("../src/app/import-control.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSXDev, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const modules: Record<string, unknown> = {
  react,
  "react/jsx-dev-runtime": jsxRuntime,
  "@get-bb/plugin-sdk/app": bbApp,
  "../import-environment.js": importEnvironment,
  "./import-batch.js": importBatch,
  "./import-filter.js": importFilter,
};
const exports = {} as { ImportControl: () => Element };
new Function("require", "exports", compiled)((name: string) => {
  if (!(name in modules)) throw new Error(`Unexpected import: ${name}`);
  return modules[name];
}, exports);
const { ImportControl } = exports;

function render() {
  harness.cursor = 0;
  return ImportControl() as Element;
}

function descendants(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(descendants);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as Element;
  return [element, ...descendants(element.props.children)];
}

function text(node: unknown): string {
  if (Array.isArray(node)) return node.map(text).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (node && typeof node === "object" && "props" in node) return text((node as Element).props.children);
  return "";
}

function find(tree: Element, type: string, label: string) {
  const result = descendants(tree).find((element) => element.type === type && text(element) === label);
  if (!result) throw new Error(`Missing ${type}: ${label}`);
  return result;
}

function click(element: Element) {
  expect(element.props.disabled).not.toBe(true);
  (element.props.onClick as () => void)();
}

function change(element: Element, value: string | boolean) {
  (element.props.onChange as (event: unknown) => void)({
    target: typeof value === "boolean" ? { checked: value } : { value },
  });
}

function listLabels(tree: Element) {
  const list = descendants(tree).find((element) => element.type === "ul" && element.props.className === "oc-import__list");
  return descendants(list).filter((element) => element.type === "li").map(text);
}

async function load() {
  click(find(render(), "button", "Import OpenCode sessions"));
  await vi.waitFor(() => expect(text(render())).toContain("Search session titles"));
  return render();
}

function search(tree: Element, value: string) {
  const label = find(tree, "label", "Search session titles");
  const input = descendants(label).find((element) => element.type === "input");
  expect(input?.props.type).toBe("search");
  change(input!, value);
  return render();
}

describe("import picker interactions", () => {
  beforeEach(() => {
    harness.state = [];
    harness.cursor = 0;
    harness.calls = [];
    harness.navigation = [];
  });

  it("filters details and combines filters while preserving and clearing hidden selections", async () => {
    let tree = await load();
    tree = search(tree, "  СеССия  ");
    expect(listLabels(tree)).toEqual(["Сессия imported — Already imported", "Сессия первая", "Сессия вторая"]);
    expect(text(find(tree, "details", "Already imported sessionsСессия imported Open"))).toContain("Сессия imported");
    const hideLabel = find(tree, "label", " Hide already imported");
    change(descendants(hideLabel).find((element) => element.type === "input")!, true);
    tree = render();
    expect(listLabels(tree)).toEqual(["Сессия первая", "Сессия вторая"]);
    click(find(tree, "button", "Select all eligible"));
    tree = search(render(), "work");
    expect(text(tree)).toContain("2 selected sessions are hidden by filters.");
    click(find(tree, "button", "Select all eligible"));
    tree = search(render(), "nonexistent");
    expect(listLabels(tree)).toEqual([]);
    expect(text(tree)).toContain("No sessions match your search.");
    expect(text(tree)).toContain("3 selected sessions are hidden by filters.");
    expect(find(tree, "button", "Import selected (3)").props.disabled).toBe(false);
    expect(find(tree, "button", "Select all eligible").props.disabled).toBe(true);
    click(find(tree, "button", "Clear selection"));
    tree = search(render(), "");
    expect(find(tree, "button", "Clear selection").props.disabled).toBe(true);
    expect(descendants(tree).filter((element) => element.type === "input" && element.props.type === "checkbox" && element.props.checked === true)).toHaveLength(1);
    expect(harness.calls.map((call) => call.method)).toEqual(["listImport"]);
  });

  it("leaves project assignment, batch report and retry usable with no search matches", async () => {
    let tree = await load();
    tree = search(tree, "сессия");
    click(find(tree, "button", "Select all eligible"));
    tree = render();
    click(find(tree, "button", "Import selected (2)"));
    await vi.waitFor(() => expect(text(render())).toContain("Processed 2 of 2 sessions."));
    tree = search(render(), "no match");
    expect(text(tree)).toContain("Сессия первая: Failed — Synthetic error");
    expect(text(tree)).toContain("Сессия вторая: Imported");
    expect(find(tree, "button", "Retry failed").props.disabled).toBe(false);
    expect(harness.calls.filter((call) => call.method === "openImported").map((call) => call.args)).toEqual([
      { hostId: "host", sessionId: "first", projectId: "p" },
      { hostId: "host", sessionId: "second", projectId: "p" },
    ]);
    click(find(tree, "button", "Retry failed"));
    await vi.waitFor(() => expect(harness.calls.filter((call) => call.method === "openImported")).toHaveLength(3));
    expect(harness.calls.at(-1)?.args).toEqual({ hostId: "host", sessionId: "first", projectId: "p" });
    expect(harness.navigation).toEqual([]);
  });

  it("keeps search and clear-selection controls available when every session is already imported", async () => {
    const original = harness.rows;
    harness.rows = original.map((row) => ({ ...row, alreadyImported: true, blocked: false }));
    try {
      let tree = await load();
      expect(find(tree, "button", "Select all eligible").props.disabled).toBe(true);
      expect(find(tree, "button", "Clear selection").props.disabled).toBe(true);
      tree = search(tree, "ПЕРВАЯ");
      expect(listLabels(tree)).toEqual(["Сессия первая — Already imported"]);
      expect(text(tree)).toContain("Already imported sessionsСессия первая Open");
      const hideLabel = find(tree, "label", " Hide already imported");
      change(descendants(hideLabel).find((element) => element.type === "input")!, true);
      tree = search(render(), "");
      expect(listLabels(tree)).toEqual(["Pending restore — Restore pendingCheck status"]);
      expect(find(tree, "button", "Clear selection").props.disabled).toBe(true);
    } finally {
      harness.rows = original;
    }
  });
});
