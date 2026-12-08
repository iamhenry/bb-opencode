export type ImportSelectionRow = {
  id: string;
  blocked: boolean;
};

/**
 * Bulk selection for the import list. Blocked rows are not selectable, so both
 * actions leave their entries untouched; only eligible rows follow the action.
 */
export function selectAllEligible(
  sessions: ReadonlyArray<ImportSelectionRow>,
  current: Readonly<Record<string, boolean>>,
): Record<string, boolean> {
  const next: Record<string, boolean> = { ...current };
  for (const session of sessions) {
    if (!session.blocked) next[session.id] = true;
  }
  return next;
}

export function clearSelection(
  sessions: ReadonlyArray<ImportSelectionRow>,
): Record<string, boolean> {
  const next: Record<string, boolean> = {};
  for (const session of sessions) next[session.id] = false;
  return next;
}
