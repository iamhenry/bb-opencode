import { describe, expect, it } from "vitest";
import {
  clearSelection,
  selectAllEligible,
  type ImportSelectionRow,
} from "../src/import-selection.js";

const rows: ImportSelectionRow[] = [
  { id: "parent", blocked: false },
  { id: "child", blocked: false },
  { id: "running", blocked: true },
  { id: "missing", blocked: true },
];

describe("import bulk selection", () => {
  it("selects every eligible row", () => {
    const next = selectAllEligible(rows, {});
    expect(next.parent).toBe(true);
    expect(next.child).toBe(true);
  });

  it("leaves blocked entries exactly as they were", () => {
    const next = selectAllEligible(rows, { running: false, missing: false });
    expect(next).toEqual({
      parent: true,
      child: true,
      running: false,
      missing: false,
    });
  });

  it("does not select blocked rows that were never in the map", () => {
    const next = selectAllEligible(rows, {});
    expect(next.running).toBeUndefined();
    expect(next.missing).toBeUndefined();
  });

  it("clears every row", () => {
    expect(clearSelection(rows)).toEqual({
      parent: false,
      child: false,
      running: false,
      missing: false,
    });
  });

  it("returns new objects instead of mutating the current selection", () => {
    const current = { parent: false, child: false };
    const all = selectAllEligible(rows, current);
    expect(all).not.toBe(current);
    expect(current).toEqual({ parent: false, child: false });
    expect(clearSelection(rows)).not.toBe(all);
  });

  it("round-trips the load default through select all then select none", () => {
    // Mirrors load(): idle children pre-checked when present, else parents.
    const listed = [
      { id: "p", parentID: null, blocked: false },
      { id: "c", parentID: "p", blocked: false },
      { id: "r", parentID: null, blocked: true },
    ];
    const idleChildren = listed.filter((s) => !s.blocked && s.parentID);
    const initial: Record<string, boolean> = {};
    for (const s of listed) {
      initial[s.id] = idleChildren.length
        ? !s.blocked && Boolean(s.parentID)
        : !s.blocked && !s.parentID;
    }
    expect(initial).toEqual({ p: false, c: true, r: false });
    const all = selectAllEligible(listed, initial);
    expect(all).toEqual({ p: true, c: true, r: false });
    expect(clearSelection(listed)).toEqual({ p: false, c: false, r: false });
  });
});
