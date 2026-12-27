import { importRowState, type ImportResult } from "./import-batch.js";

type ImportFilterRow = {
  id: string;
  title: string | null;
  blocked: boolean;
  alreadyImported: boolean;
  restoreState?: "pending" | "failed";
};

/** Filtering changes the picker, not the selection, batch report, or retry set. */
export function importPickerRows<T extends ImportFilterRow>(
  sessions: readonly T[],
  imported: Readonly<Record<string, string>>,
  results: Readonly<Record<string, ImportResult>>,
  selected: ReadonlySet<string>,
  search: string,
  hideImported: boolean,
) {
  const query = search.trim().toLowerCase();
  const eligible = sessions.filter((row) => importRowState(row, Boolean(imported[row.id])).eligible);
  const visibleSessions = sessions.filter((row) =>
    (!query || row.title?.toLowerCase().includes(query)) &&
    (!hideImported || importRowState(row, Boolean(imported[row.id])).visibleWhenHidingImported),
  );
  const visibleEligible = visibleSessions.filter((row) => importRowState(row, Boolean(imported[row.id])).eligible);
  const selectedRows = eligible.filter((row) => selected.has(row.id));
  const visibleIds = new Set(visibleSessions.map((row) => row.id));
  const hiddenSelected = selectedRows.filter((row) => !visibleIds.has(row.id)).length;
  const failedRows = sessions.filter((row) => results[row.id]?.error !== undefined);
  const previousImports = visibleSessions.filter((row) =>
    !row.restoreState && !row.blocked && !results[row.id]?.threadId &&
    (row.alreadyImported || imported[row.id]),
  );
  return { eligible, visibleSessions, visibleEligible, selectedRows, hiddenSelected, failedRows, previousImports };
}

export function selectVisibleEligible<T extends { id: string }>(
  selected: ReadonlySet<string>,
  visibleEligible: readonly T[],
): Set<string> {
  return new Set([...selected, ...visibleEligible.map((row) => row.id)]);
}
