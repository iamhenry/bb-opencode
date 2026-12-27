import { describe, expect, it, vi } from "vitest";
import { importRowState, prepareImportJobs, runImportBatch, shouldNavigateAfterRetry, startImportBatch, type ImportResult } from "../src/app/import-batch.js";
import { matchImportProject } from "../src/import-environment.js";

describe("batch imports", () => {
  it("keeps incomplete restores visible but out of fresh bulk selection", () => {
    for (const restoreState of ["pending", "failed"] as const) {
      expect(importRowState({ blocked: false, alreadyImported: false, restoreState }, false))
        .toEqual({ eligible: false, visibleWhenHidingImported: true });
    }
    expect(importRowState({ blocked: false, alreadyImported: false }, true))
      .toEqual({ eligible: false, visibleWhenHidingImported: false });
  });
  it("runs sequentially, records partial failures, and retries only failures with the current project", async () => {
    const results: Record<string, ImportResult> = {};
    let release!: (value: { threadId: string }) => void;
    const first = new Promise<{ threadId: string }>((resolve) => {
      release = resolve;
    });
    const call = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockRejectedValueOnce(new Error("failed"))
      .mockResolvedValueOnce({ threadId: "thread-b" });
    const report = (job: { sessionId: string }, result: ImportResult) => {
      results[job.sessionId] = result;
    };
    const jobs = [
      { sessionId: "a", projectId: "p1" },
      { sessionId: "b", projectId: "p1" },
    ];
    const running = runImportBatch(jobs, call, () => true, report);
    expect(call).toHaveBeenCalledTimes(1);
    release({ threadId: "thread-a" });
    await running;
    expect(results).toEqual({ a: { threadId: "thread-a" }, b: { error: "failed" } });
    const retry = prepareImportJobs(
      [
        { sessionId: "a", projectId: "p2" },
        { sessionId: "b", projectId: "p2" },
      ],
      results,
    )!;
    expect(retry).toEqual([{ sessionId: "b", projectId: "p2" }]);
    await runImportBatch(retry, call, () => true, report);
    expect(call).toHaveBeenCalledTimes(3);
    expect(results.b).toEqual({ threadId: "thread-b" });
  });

  it("only navigates on retry for a failure from a single-session operation", () => {
    const jobs = [{ sessionId: "a", projectId: "p" }];
    expect(shouldNavigateAfterRetry(jobs, { a: { error: "failed", navigateOnRetry: true } })).toBe(true);
    expect(shouldNavigateAfterRetry(jobs, { a: { error: "failed", navigateOnRetry: false } })).toBe(false);
    expect(shouldNavigateAfterRetry([...jobs, { sessionId: "b", projectId: "p" }], {
      a: { error: "failed", navigateOnRetry: true },
    })).toBe(false);
  });

  it("creates projects for unmatched directories but requires a choice for ties", () => {
    const projects = [
      { id: "p1", paths: ["/repo"] },
      { id: "p2", paths: ["/repo"] },
    ];
    expect(matchImportProject("/other", projects).kind).toBe("none");
    expect(prepareImportJobs([{ sessionId: "a", createProjectFrom: "/other" }], {})).toHaveLength(1);
    expect(matchImportProject("/repo/sub", projects).kind).toBe("ambiguous");
    expect(prepareImportJobs([{ sessionId: "a", projectId: "" }], {})).toBeNull();
    expect(prepareImportJobs([{ sessionId: "a", projectId: "p2" }], {})).toHaveLength(1);
  });

  it("replaces the first batch report before retrying only the second batch failures", async () => {
    let results: Record<string, ImportResult> = {};
    const report = (job: { sessionId: string }, result: ImportResult) => { results[job.sessionId] = result; };
    await runImportBatch([{ sessionId: "a", projectId: "p" }, { sessionId: "b", projectId: "p" }],
      vi.fn().mockResolvedValueOnce({ threadId: "ta" }).mockRejectedValueOnce(new Error("old")), () => true, report);
    const imported = results.a.threadId;
    results = startImportBatch(results, false);
    await runImportBatch([{ sessionId: "c", projectId: "p" }],
      vi.fn().mockRejectedValueOnce(new Error("new")), () => true,
      (job, result) => report(job, { ...result, navigateOnRetry: true } as ImportResult));
    expect(imported).toBe("ta");
    expect(Object.keys(results)).toEqual(["c"]);
    const retryJobs = [{ sessionId: "c", projectId: "p" }];
    expect(shouldNavigateAfterRetry(retryJobs, results)).toBe(true);
    const call = vi.fn().mockResolvedValue({ threadId: "tc" });
    results = startImportBatch(results, true);
    await runImportBatch(retryJobs, call, () => true, report);
    expect(call).toHaveBeenCalledOnce();
    expect(call).toHaveBeenCalledWith(retryJobs[0]);
    expect(results).toEqual({ c: { threadId: "tc" } });
  });

  it("stops after unmount without reporting or launching another call", async () => {
    let release!: (value: { threadId: string }) => void;
    const call = vi.fn(
      () =>
        new Promise<{ threadId: string }>((resolve) => {
          release = resolve;
        }),
    );
    const report = vi.fn();
    let active = true;
    const running = runImportBatch(
      [
        { sessionId: "a", projectId: "p" },
        { sessionId: "b", projectId: "p" },
      ],
      call,
      () => active,
      report,
    );
    active = false;
    release({ threadId: "t" });
    await running;
    expect(call).toHaveBeenCalledTimes(1);
    expect(report).not.toHaveBeenCalled();
  });
});
