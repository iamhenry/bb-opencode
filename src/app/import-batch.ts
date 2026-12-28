export type ImportResult =
  | { threadId: string; error?: never; navigateOnRetry?: never }
  | { error: string; threadId?: never; navigateOnRetry?: boolean };

export type ImportJob = { sessionId: string } & ({ projectId: string; createProjectFrom?: never } | { createProjectFrom: string; projectId?: never });

/** A new batch replaces its report; retries retain only that batch's report. */
export function startImportBatch(results: Readonly<Record<string, ImportResult>>, retry: boolean): Record<string, ImportResult> {
  return retry ? { ...results } : {};
}

export function importRowState(row: { blocked: boolean; alreadyImported: boolean; restoreState?: "pending" | "failed" }, imported: boolean) {
  const incomplete = Boolean(row.restoreState);
  return {
    eligible: !row.blocked && !row.alreadyImported && !incomplete && !imported,
    visibleWhenHidingImported: incomplete || (!row.alreadyImported && !imported),
  };
}

export function prepareImportJobs(
  jobs: readonly ImportJob[],
  results: Readonly<Record<string, ImportResult>>,
): ImportJob[] | null {
  const pending = jobs.filter((job) => !results[job.sessionId]?.threadId);
  return pending.some((job) => !job.projectId && !job.createProjectFrom) ? null : pending;
}

export function shouldNavigateAfterRetry(
  jobs: readonly ImportJob[],
  results: Readonly<Record<string, ImportResult>>,
): boolean {
  return jobs.length === 1 && results[jobs[0].sessionId]?.navigateOnRetry === true;
}

/** Process a snapshot in order, stopping immediately when the view is gone. */
export async function runImportBatch(
  jobs: readonly ImportJob[],
  call: (job: ImportJob) => Promise<{ threadId: string }>,
  active: () => boolean,
  report: (job: ImportJob, result: ImportResult, completed: number) => void,
) {
  for (const [index, job] of jobs.entries()) {
    if (!active()) return;
    let result: ImportResult;
    try {
      result = await call(job);
    } catch (cause) {
      result = { error: cause instanceof Error ? cause.message : String(cause) };
    }
    if (!active()) return;
    report(job, result, index + 1);
  }
}
