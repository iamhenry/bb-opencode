import { useLayoutEffect, useRef, useState } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../../contract.js";
import { matchImportProject } from "../import-environment.js";
import { prepareImportJobs, runImportBatch, shouldNavigateAfterRetry, startImportBatch, type ImportResult } from "./import-batch.js";
import { importPickerRows, selectVisibleEligible } from "./import-filter.js";

const CREATE_PROJECT = "create-project";
const existingProject = (id: string) => `project:${id}`;

type ImportSession = {
  id: string;
  title: string | null;
  directory: string | null;
  blocked: boolean;
  blockReason: string | null;
  alreadyImported: boolean;
  restoreState?: "pending" | "failed";
};

export function ImportControl() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const mounted = useRef(false);
  const generation = useRef(0);
  const working = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    generation.current++;
    working.current = false;
    return () => {
      mounted.current = false;
      generation.current++;
    };
  }, []);
  const [projects, setProjects] = useState<Array<{ id: string; name: string; paths: string[] }>>(
    [],
  );
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [open, setOpen] = useState(false);
  const [hostId, setHostId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<ImportSession[]>([]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [results, setResults] = useState<Record<string, ImportResult>>({});
  const [imported, setImported] = useState<Record<string, string>>({});
  const [search, setSearch] = useState("");
  const [hideImported, setHideImported] = useState(false);
  const [progress, setProgress] = useState<{ completed: number; total: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { eligible, visibleSessions, visibleEligible, selectedRows, hiddenSelected, failedRows, previousImports } =
    importPickerRows(sessions, imported, results, selected, search, hideImported);
  const hasSearch = Boolean(search.trim());
  const projectFor = (row: ImportSession) => {
    const match = row.directory ? matchImportProject(row.directory, projects) : null;
    return overrides[row.id] ?? (match?.kind === "match" ? existingProject(match.projectId)
      : match?.kind === "none" ? CREATE_PROJECT : "");
  };
  const assignmentRows = eligible.filter(
    (row) => selected.has(row.id) || results[row.id]?.error !== undefined,
  );
  const unresolved = assignmentRows.filter((row) => !projectFor(row) || projectFor(row) === CREATE_PROJECT);
  const suggested = assignmentRows.filter((row) => projectFor(row) && projectFor(row) !== CREATE_PROJECT);
  const selectedUnresolved = selectedRows.some((row) => !projectFor(row));
  const retryUnresolved = failedRows.some((row) => !projectFor(row));

  function beginWork() {
    if (working.current) return null;
    working.current = true;
    const lifetime = generation.current;
    setBusy(true);
    setError(null);
    return () => mounted.current && generation.current === lifetime;
  }

  function endWork(active: () => boolean) {
    if (active()) {
      working.current = false;
      setBusy(false);
    }
  }

  async function load() {
    const active = beginWork();
    if (!active) return;
    setOpen(true);
    setLoading(true);
    setLoaded(false);
    setSessions([]);
    setHostId(null);
    setSelected(new Set());
    setOverrides({});
    setResults({});
    setImported({});
    setProgress(null);
    try {
      const listed = await rpc.call("listImport", null);
      if (!active()) return;
      setHostId(listed.hostId);
      setSessions(listed.sessions);
      setProjects(listed.projects);
      setLoaded(true);
    } catch (cause) {
      if (active()) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (active()) {
        setLoading(false);
      }
      endWork(active);
    }
  }

  async function importRows(rows: ImportSession[], retry: boolean) {
    const jobs = prepareImportJobs(
      rows.map((row) => projectFor(row) === CREATE_PROJECT
        ? { sessionId: row.id, createProjectFrom: row.directory ?? "" }
        : { sessionId: row.id, projectId: projectFor(row).slice("project:".length) }),
      results,
    );
    if (working.current || !jobs?.length) return;
    if (!hostId) {
      setError("No enrolled host.");
      return;
    }
    const active = beginWork();
    if (!active) return;
    const navigateSingle = retry ? shouldNavigateAfterRetry(jobs, results) : jobs.length === 1;
    setResults(startImportBatch(results, retry));
    setProgress({ completed: 0, total: jobs.length });
    try {
      await runImportBatch(
        jobs,
        (job) => rpc.call("openImported", { hostId, ...job }),
        active,
        (job, result, completed) => {
          const recorded = result.error !== undefined
            ? { ...result, navigateOnRetry: retry ? results[job.sessionId]?.navigateOnRetry : navigateSingle }
            : result;
          setResults((previous) => ({ ...previous, [job.sessionId]: recorded }));
          setProgress({ completed, total: jobs.length });
          const threadId = result.threadId;
          if (threadId) {
            setImported((previous) => ({ ...previous, [job.sessionId]: threadId }));
            setSelected((previous) => {
              const next = new Set(previous);
              next.delete(job.sessionId);
              return next;
            });
            if (navigateSingle) navigate.toThread(threadId);
          }
        },
      );
    } finally {
      endWork(active);
    }
  }

  async function openExisting(row: ImportSession) {
    if (working.current) return;
    if (!hostId) {
      setError("No enrolled host.");
      return;
    }
    const active = beginWork();
    if (!active) return;
    try {
      const { threadId } = await rpc.call("openImported", { hostId, sessionId: row.id });
      if (active()) {
        setImported((previous) => ({ ...previous, [row.id]: threadId }));
        setSessions((previous) => previous.map((session) => session.id === row.id
          ? { ...session, alreadyImported: true, restoreState: undefined } : session));
        navigate.toThread(threadId);
      }
    } catch (cause) {
      if (active()) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      endWork(active);
    }
  }

  function projectSelector(row: ImportSession) {
    return (
      <label className="oc-settings__field" key={row.id}>
        Project for {row.title ?? row.id}
        <select
          value={projectFor(row)}
          disabled={busy}
          onChange={(event) => {
            const value = event.target.value;
            setOverrides((previous) => ({ ...previous, [row.id]: value }));
          }}
        >
          <option value="">Choose a project</option>
          {row.directory && matchImportProject(row.directory, projects).kind === "none" ? (
            <option value={CREATE_PROJECT}>Add project from {row.directory}</option>
          ) : null}
          {projects.map((project) => (
            <option key={project.id} value={existingProject(project.id)}>
              {project.name}
            </option>
          ))}
        </select>
      </label>
    );
  }

  return (
    <div data-opencode-import="true">
      <div className="oc-settings__actions">
        <span>Session history</span>
        <button
          type="button"
          className="oc-settings__btn"
          onClick={() => void load()}
          disabled={busy}
        >
          Import OpenCode sessions
        </button>
      </div>
      {open ? (
        <div>
          {loading ? <p role="status">Loading sessions…</p> : null}
          {loaded && !hostId ? <p>Connect a host to bb to list OpenCode sessions.</p> : null}
          {loaded && hostId && sessions.length === 0 ? <p>No sessions on this host.</p> : null}
          {loaded && sessions.length > 0 ? (
            <>
              <label className="oc-settings__field oc-import__search">
                Search session titles
                <input
                  type="search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </label>
              <div className="oc-import__selection">
                <button
                  type="button"
                  className="oc-settings__btn"
                  disabled={busy || !visibleEligible.some((row) => !selected.has(row.id))}
                  onClick={() => setSelected((previous) => selectVisibleEligible(previous, visibleEligible))}
                >
                  Select all eligible
                </button>
                <button
                  type="button"
                  className="oc-settings__btn"
                  disabled={busy || selected.size === 0}
                  onClick={() => setSelected(new Set())}
                >
                  Clear selection
                </button>
                <label>
                  <input
                    type="checkbox"
                    checked={hideImported}
                    onChange={(event) => setHideImported(event.target.checked)}
                  />{" "}
                  Hide already imported
                </label>
                <span role="status" aria-atomic="true">
                  {hiddenSelected
                    ? `${hiddenSelected} selected ${hiddenSelected === 1 ? "session is" : "sessions are"} hidden by filters.`
                    : ""}
                </span>
              </div>
            </>
          ) : null}
          {loaded && sessions.length > 0 && visibleSessions.length === 0 ? (
            <p role="status">
              {hasSearch
                ? `No sessions match your search. Try another title.${hideImported ? " You can also turn off “Hide already imported”." : ""}`
                : "No sessions to show. Turn off “Hide already imported” to see imported sessions."}
            </p>
          ) : null}
          <ul className="oc-import__list">
            {visibleSessions.map((row) => (
              <li key={row.id}>
                <label>
                  <input
                    type="checkbox"
                    checked={selected.has(row.id)}
                    disabled={
                      busy ||
                      row.blocked ||
                      Boolean(row.restoreState) ||
                      row.alreadyImported ||
                      Boolean(imported[row.id])
                    }
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setSelected((previous) => {
                        const next = new Set(previous);
                        if (checked) next.add(row.id);
                        else next.delete(row.id);
                        return next;
                      });
                    }}
                  />
                  <span>
                    {row.title ?? row.id}
                    {row.restoreState ? ` — Restore ${row.restoreState}` : row.alreadyImported || imported[row.id] ? " — Already imported" : ""}
                    {!row.restoreState && !row.alreadyImported && row.blockReason ? ` — ${row.blockReason}` : ""}
                  </span>
                </label>
                {row.restoreState ? (
                  <button type="button" className="oc-settings__btn" disabled={busy}
                    onClick={() => void openExisting(row)}>
                    {row.restoreState === "pending" ? "Check status" : "Retry"}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
          <div className="oc-import__actions">
            {unresolved.map(projectSelector)}
            {assignmentRows.some((row) => projectFor(row) === CREATE_PROJECT) ? (
              <p>Import will add projects for the selected directories if they do not already match a project.</p>
            ) : null}
            {suggested.length === 1 ? suggested.map(projectSelector) : null}
            {suggested.length > 1 ? (
              <details>
                <summary>Review project assignments ({suggested.length})</summary>
                {suggested.map(projectSelector)}
              </details>
            ) : null}
            {selectedRows.length === 0 && loaded && eligible.length > 0 ? (
              <p>Select sessions to import.</p>
            ) : null}
            {selectedUnresolved ? (
              <p>Choose a project for each selected session before importing.</p>
            ) : null}
            <button
              type="button"
              className="oc-settings__btn"
              onClick={() => void importRows(selectedRows, false)}
              disabled={busy || !selectedRows.length || selectedUnresolved}
            >
              Import selected{selectedRows.length ? ` (${selectedRows.length})` : ""}
            </button>
            {progress ? (
              <p role="status">
                Processed {progress.completed} of {progress.total} sessions.
              </p>
            ) : null}
            {sessions.map((row) => {
              const result = results[row.id];
              if (!result) return null;
              const { error, threadId } = result;
              const title = row.title ?? row.id;
              return (
                <div key={row.id}>
                  <span>
                    {title}: {error !== undefined ? `Failed — ${error}` : "Imported"}
                  </span>{" "}
                  {threadId ? (
                    <button
                      type="button"
                      className="oc-settings__btn"
                      aria-label={`Open ${title}`}
                      disabled={busy}
                      onClick={() => navigate.toThread(threadId)}
                    >
                      Open
                    </button>
                  ) : null}
                </div>
              );
            })}
            {failedRows.length ? (
              <button
                type="button"
                className="oc-settings__btn"
                disabled={busy || retryUnresolved}
                onClick={() => void importRows(failedRows, true)}
              >
                Retry failed
              </button>
            ) : null}
            {!hideImported && previousImports.length > 0 ? (
              <details>
                <summary>Already imported sessions</summary>
                {previousImports.map((row) => (
                    <div key={row.id}>
                      {row.title ?? row.id}{" "}
                      <button
                        type="button"
                        className="oc-settings__btn"
                        disabled={busy}
                        onClick={() => imported[row.id] ? navigate.toThread(imported[row.id]) : void openExisting(row)}
                      >
                        Open
                      </button>
                    </div>
                  ))}
              </details>
            ) : null}
            {error ? <p role="alert">{error}</p> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
