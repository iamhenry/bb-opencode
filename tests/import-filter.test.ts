import { describe, expect, it } from "vitest";
import { prepareImportJobs, startImportBatch, type ImportResult } from "../src/app/import-batch.js";
import { importPickerRows, selectVisibleEligible } from "../src/app/import-filter.js";

const sessions = [
  { id: "old", title: "Сессия imported", blocked: false, alreadyImported: true },
  { id: "pending", title: "Сессия pending", blocked: false, alreadyImported: true, restoreState: "pending" as const },
  { id: "failed-restore", title: "Сессия restore failed", blocked: false, alreadyImported: true, restoreState: "failed" as const },
  { id: "blocked", title: "Сессия running", blocked: true, alreadyImported: false },
  { id: "first", title: "Сессия первая", blocked: false, alreadyImported: false },
  { id: "second", title: "СЕССИЯ вторая", blocked: false, alreadyImported: false },
  { id: "third", title: "Other work", blocked: false, alreadyImported: false },
  { id: "untitled", title: null, blocked: false, alreadyImported: false },
  { id: "fresh", title: "Сессия new import", blocked: false, alreadyImported: false },
];

const ids = (rows: readonly { id: string }[]) => rows.map((row) => row.id);
const imported = { fresh: "thread-fresh" };

describe("import picker filtering", () => {
  it("matches trimmed, case-insensitive title substrings, not identifiers", () => {
    expect(ids(importPickerRows(sessions, imported, {}, new Set(), " \n сЕсСиЯ \t", false).visibleSessions))
      .toEqual(["old", "pending", "failed-restore", "blocked", "first", "second", "fresh"]);
    expect(ids(importPickerRows(sessions, imported, {}, new Set(), "  WoRk  ", false).visibleSessions)).toEqual(["third"]);
    expect(ids(importPickerRows(sessions, imported, {}, new Set(), "untitled", false).visibleSessions)).toEqual([]);
    expect(importPickerRows(sessions, imported, {}, new Set(), " \t ", false).visibleSessions).toEqual(sessions);
  });

  it("combines the title filter with completed-import hiding while preserving restore states and eligibility", () => {
    const shown = importPickerRows(sessions, imported, {}, new Set(), "сессия", true);
    expect(ids(shown.visibleSessions)).toEqual(["pending", "failed-restore", "blocked", "first", "second"]);
    expect(ids(shown.visibleEligible)).toEqual(["first", "second"]);
    expect(shown.previousImports).toEqual([]);
    expect(ids(shown.eligible)).toEqual(["first", "second", "third", "untitled"]);
  });

  it("adds only visible eligible rows, retains hidden selections, and clears after no matches", () => {
    let selected = new Set(["third"]);
    let view = importPickerRows(sessions, imported, {}, selected, "сессия", true);
    expect(view.hiddenSelected).toBe(1);
    selected = selectVisibleEligible(selected, view.visibleEligible);
    expect([...selected]).toEqual(["third", "first", "second"]);
    view = importPickerRows(sessions, imported, {}, selected, "work", false);
    expect(ids(view.selectedRows)).toEqual(["first", "second", "third"]);
    expect(view.hiddenSelected).toBe(2);
    expect(ids(view.visibleEligible)).toEqual(["third"]);
    view = importPickerRows(sessions, imported, {}, selected, "not found", true);
    expect(view.visibleSessions).toEqual([]);
    expect(view.hiddenSelected).toBe(3);
    expect(selectVisibleEligible(selected, view.visibleEligible)).toEqual(selected);
    selected = new Set();
    view = importPickerRows(sessions, imported, {}, selected, "", false);
    expect(view.selectedRows).toEqual([]);
    expect(view.hiddenSelected).toBe(0);
  });

  it("filters previous-import details without filtering the batch report or retry jobs", () => {
    const results: Record<string, ImportResult> = {
      first: { error: "failed" },
      fresh: { threadId: "thread-fresh" },
    };
    let view = importPickerRows(sessions, imported, results, new Set(), "сессия", false);
    expect(ids(view.previousImports)).toEqual(["old"]);
    view = importPickerRows(sessions, imported, results, new Set(), "no match", true);
    expect(view.visibleSessions).toEqual([]);
    expect(view.previousImports).toEqual([]);
    expect(ids(view.failedRows)).toEqual(["first"]);
    expect(startImportBatch(results, true)).toEqual(results);
    expect(prepareImportJobs(view.failedRows.map((row) => ({ sessionId: row.id, projectId: "project" })), results))
      .toEqual([{ sessionId: "first", projectId: "project" }]);
  });

  it("keeps completed rows searchable in the previous-import details after a later batch", () => {
    const view = importPickerRows(sessions, imported, {}, new Set(), "NEW IMPORT", false);
    expect(ids(view.previousImports)).toEqual(["fresh"]);
    expect(importPickerRows(sessions, imported, {}, new Set(), "NEW IMPORT", true).previousImports).toEqual([]);
  });
});
