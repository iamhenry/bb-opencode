import { useEffect, useState } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../../contract.js";
import "./settings.css";

type TaskChild = {
  sessionId: string;
  title: string;
  running: boolean;
  threadId: string | null;
  openable: boolean;
};

export function TaskChildrenPanel({ threadId }: { threadId: string }) {
  return <TaskChildren key={threadId} threadId={threadId} />;
}

function TaskChildren({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [children, setChildren] = useState<TaskChild[] | null>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    void rpc.call("listTaskChildren", { threadId }).then(
      (result) => { if (active) setChildren(result.children); },
      (cause) => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); },
    );
    return () => { active = false; };
  }, [rpc, threadId, revision]);

  async function open(child: TaskChild) {
    setOpening(true);
    setError(null);
    try {
      const result = await rpc.call("openTaskChild", { parentThreadId: threadId, sessionId: child.sessionId });
      if (!result.threadId) throw new Error(result.error ?? "Could not open this Task.");
      navigate.toThread(result.threadId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setOpening(false);
    }
  }

  return (
    <div className="oc-task-children">
      <button type="button" className="oc-settings__btn" disabled={opening || (!children && !error)} onClick={() => {
        setError(null);
        setChildren(null);
        setRevision((value) => value + 1);
      }}>Refresh</button>
      {error ? <p role="alert">{error}</p> : null}
      {!children && !error ? <p role="status">Loading Tasks…</p> : null}
      {children?.length === 0 ? <p>No OpenCode Tasks in this thread.</p> : null}
      {children?.length ? (
        <ul>
          {children.map((child) => (
            <li key={child.sessionId}>
              <button type="button" className="oc-settings__btn" disabled={opening || !child.openable} onClick={() => void open(child)}>
                {child.title}{child.running ? " — running" : ""}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
