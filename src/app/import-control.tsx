import { useState } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../../contract.js";
import { suggestImportProject } from "../import-environment.js";

type ImportSession = {
  id: string;
  title: string | null;
  directory: string | null;
  parentID: string | null;
  parentProjectId: string | null;
  blocked: boolean;
  blockReason: string | null;
  alreadyImported: boolean;
};

export function ImportControl() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [projects, setProjects] = useState<Array<{ id: string; name: string; paths: string[] }>>([]);
  const [projectOverride, setProjectOverride] = useState<string>();
  const [open, setOpen] = useState(false);
  const [hostId, setHostId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<ImportSession[]>([]);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selectedSessions = sessions.filter((row) => selected[row.id] && !row.blocked);
  const session = selectedSessions[0];
  const chosenProjectId = session?.parentProjectId ?? projectOverride ??
    (session?.directory ? suggestImportProject(session.directory, projects) : null) ?? "";

  async function load() {
    setOpen(true);
    setBusy(true);
    setError(null);
    try {
      const listed = await rpc.call("listImport", null);
      setHostId(listed.hostId);
      setSessions(listed.sessions);
      setProjects(listed.projects);
      setSelected({});
      setProjectOverride(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function openSelected() {
    if (!session) return;
    setBusy(true);
    setError(null);
    try {
      if (!hostId) {
        setError("No enrolled host.");
        return;
      }
      const { threadId } = await rpc.call("openImported", {
        ...(chosenProjectId ? { projectId: chosenProjectId } : {}),
        hostId,
        sessionId: session.id,
      });
      navigate.toThread(threadId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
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
          {sessions.length === 0 ? <p>No sessions on this host.</p> : null}
          <ul>
            {sessions.map((row) => (
              <li key={row.id}>
                <label>
                  <input
                    type="checkbox"
                    checked={Boolean(selected[row.id])}
                    disabled={row.blocked || busy}
                    onChange={(event) => {
                      const next = { ...selected, [row.id]: event.target.checked };
                      const first = sessions.find((candidate) => next[candidate.id] && !candidate.blocked);
                      if (first?.id !== session?.id) setProjectOverride(undefined);
                      setSelected(next);
                    }}
                  />
                  {row.title ?? row.id}
                  {row.parentID ? " (child)" : ""}
                  {row.blockReason ? ` — ${row.blockReason}` : ""}
                </label>
              </li>
            ))}
          </ul>
          {session && !session.alreadyImported ? (
            <label>
              Project
              <select
                value={chosenProjectId}
                onChange={(event) => setProjectOverride(event.target.value)}
                disabled={busy || Boolean(session.parentProjectId)}
              >
                <option value="">Choose a project</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>{project.name}</option>
                ))}
              </select>
            </label>
          ) : null}
          {sessions.length > 0 && !session ? <p>Select at least one session to open.</p> : null}
          <button
            type="button"
            className="oc-settings__btn"
            onClick={() => void openSelected()}
            disabled={busy || !session}
          >
            {selectedSessions.length > 1 ? "Open first selected" : "Open selected"}
          </button>
          {error ? <p role="alert">{error}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
