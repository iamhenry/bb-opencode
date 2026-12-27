import { useState } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../../contract.js";
import { suggestImportProject } from "../import-environment.js";
import { clearSelection, selectAllEligible } from "../import-selection.js";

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
  const checked = sessions.filter((session) => selected[session.id] && !session.blocked);
  const session = checked.length === 1 ? checked[0] : undefined;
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
      setSelected(clearSelection(listed.sessions));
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
          <div className="oc-import__select">
            <button
              type="button"
              className="oc-settings__btn"
              onClick={() => {
                setSelected((current) => selectAllEligible(sessions, current));
                setProjectOverride(undefined);
              }}
              disabled={busy || sessions.length === 0}
            >
              Select all
            </button>
            <button
              type="button"
              className="oc-settings__btn"
              onClick={() => {
                setSelected(clearSelection(sessions));
                setProjectOverride(undefined);
              }}
              disabled={busy || sessions.length === 0}
            >
              Select none
            </button>
          </div>
          <ul>
            {sessions.map((session) => (
              <li key={session.id}>
                <label>
                  <input
                    type="checkbox"
                    checked={Boolean(selected[session.id])}
                    disabled={session.blocked || busy}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setSelected((previous) => ({ ...previous, [session.id]: checked }));
                      setProjectOverride(undefined);
                    }}
                  />
                  {session.title ?? session.id}
                  {session.parentID ? " (child)" : ""}
                  {session.blockReason ? ` — ${session.blockReason}` : ""}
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
          {sessions.length > 0 && !session ? <p>Select one session to open.</p> : null}
          <button
            type="button"
            className="oc-settings__btn"
            onClick={() => void openSelected()}
            disabled={busy || !session}
          >
            Open selected
          </button>
          <button
            type="button"
            className="oc-settings__btn"
            onClick={() => void openSelected()}
            disabled={busy || !session?.parentID}
          >
            Open this Task
          </button>
          {error ? <p role="alert">{error}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
