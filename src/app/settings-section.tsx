import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../../contract.js";
import { ImportControl } from "./import-control.js";
import "./settings.css";

type Probe = {
  binaryPath: string | null;
  serverVersion: string | null;
  attached: boolean;
  spawned: boolean;
  port: number | null;
  pid: number | null;
  supportedRange: string;
  sdkPin: string;
  authError: string | null;
  error: string | null;
  needsConfiguration: boolean;
  serveCwd: string | null;
  configSummary: string | null;
  serveLog: string[];
};

type UpdateStatus = {
  diskVersion: string | null;
  runningVersion: string | null;
  latestVersion: string | null;
  targetVersion: string | null;
  eligible: boolean;
  current: boolean;
  canRestart: boolean;
  error: string | null;
};

type DefaultAgent = {
  agent: string;
  options: string[];
  error: string | null;
};

export function SettingsSection() {
  const rpc = useRpc<typeof rpcContract>();
  const [probe, setProbe] = useState<Probe | null>(null);
  const [update, setUpdate] = useState<UpdateStatus | null>(null);
  const [defaultAgent, setDefaultAgent] = useState<DefaultAgent | null>(null);
  const [savingAgent, setSavingAgent] = useState(false);
  const [agentMessage, setAgentMessage] = useState<string | null>(null);
  const [timeoutSeconds, setTimeoutSeconds] = useState("");
  const [timeoutLoaded, setTimeoutLoaded] = useState(false);
  const [timeoutMessage, setTimeoutMessage] = useState<string | null>(null);
  const [savingTimeout, setSavingTimeout] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [reloadMessage, setReloadMessage] = useState<string | null>(null);
  const [confirmingReload, setConfirmingReload] = useState(false);
  const reloadConfirmationOpen = useRef(false);
  const maintenanceInProgress = useRef(false);
  const reloadButton = useRef<HTMLButtonElement>(null);
  const restoreReloadFocus = useRef(false);
  const reloadConfirmationId = useId();

  useEffect(() => {
    let cancelled = false;
    void rpc.call("probe", null).then((result) => {
      if (!cancelled) setProbe(result);
    });
    void rpc.call("updateStatus", {}).then((result) => {
      if (!cancelled) setUpdate(result);
    });
    void rpc.call("defaultAgent", null).then((result) => {
      if (!cancelled) setDefaultAgent(result);
    });
    void rpc.call("recoveryTimeout", null).then((result) => {
      if (!cancelled) { setTimeoutSeconds(result.seconds); setTimeoutLoaded(true); }
    }).catch(() => {
      if (!cancelled) setTimeoutMessage("Could not load recovery timeout.");
    });
    return () => {
      cancelled = true;
    };
  }, [rpc]);

  useLayoutEffect(() => {
    if (!reloading && restoreReloadFocus.current) {
      restoreReloadFocus.current = false;
      reloadButton.current?.focus();
    }
  }, [reloading]);

  function toggleReloadConfirmation() {
    if (maintenanceInProgress.current) return;
    reloadConfirmationOpen.current = !reloadConfirmationOpen.current;
    setConfirmingReload(reloadConfirmationOpen.current);
    setReloadMessage(null);
  }

  function cancelReload() {
    reloadConfirmationOpen.current = false;
    setConfirmingReload(false);
    reloadButton.current?.focus();
  }

  async function reload() {
    if (!reloadConfirmationOpen.current || maintenanceInProgress.current) return;
    reloadConfirmationOpen.current = false;
    maintenanceInProgress.current = true;
    restoreReloadFocus.current = true;
    setConfirmingReload(false);
    setReloading(true);
    setReloadMessage(null);
    try {
      const result = await rpc.call("reload", {});
      setReloadMessage(result.ok ? "Reloaded." : (result.error ?? "Reload failed"));
      await Promise.allSettled([
        Promise.resolve().then(() => rpc.call("probe", null)).then(setProbe),
        Promise.resolve().then(() => rpc.call("updateStatus", {})).then(setUpdate),
      ]);
    } catch (error) {
      setReloadMessage(error instanceof Error ? error.message : String(error));
    } finally {
      maintenanceInProgress.current = false;
      setReloading(false);
    }
  }

  async function installUpdate() {
    if (maintenanceInProgress.current || reloadConfirmationOpen.current) return;
    maintenanceInProgress.current = true;
    setUpdating(true);
    setReloadMessage(null);
    try {
      const result = await rpc.call("installUpdate", {});
      setUpdate(await rpc.call("updateStatus", {}));
      setProbe(await rpc.call("probe", null));
      setReloadMessage(
        result.pendingRestart
          ? `Updated to ${result.diskVersion}. ${result.error ?? "Restart pending"}.`
          : result.ok
            ? `Updated to ${result.diskVersion ?? "the latest version"}.`
            : (result.error ?? "Update failed"),
      );
    } catch (error) {
      setReloadMessage(error instanceof Error ? error.message : String(error));
    } finally {
      maintenanceInProgress.current = false;
      setUpdating(false);
    }
  }

  async function saveDefaultAgent(agent: string) {
    setSavingAgent(true);
    setAgentMessage(null);
    try {
      const saved = await rpc.call("setDefaultAgent", { agent });
      setDefaultAgent((current) =>
        current ? { ...current, agent: saved.agent } : current,
      );
      setAgentMessage("Saved.");
    } catch (error) {
      setAgentMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingAgent(false);
    }
  }

  async function saveTimeout() {
    setSavingTimeout(true);
    setTimeoutMessage(null);
    try {
      const saved = await rpc.call("setRecoveryTimeout", { seconds: timeoutSeconds });
      setTimeoutSeconds(saved.seconds);
      setTimeoutMessage("Saved.");
    } catch (error) {
      setTimeoutMessage(error instanceof Error ? error.message : String(error));
    } finally { setSavingTimeout(false); }
  }

  return (
    <section data-opencode-settings="true">
      <div className="oc-settings__group">
        <label className="oc-settings__field">
          <span>Default OpenCode agent</span>
          <select
            aria-label="Default OpenCode agent"
            value={defaultAgent?.agent ?? ""}
            disabled={!defaultAgent?.options.length || savingAgent}
            onChange={(event) => void saveDefaultAgent(event.target.value)}
          >
            {defaultAgent && !defaultAgent.options.includes(defaultAgent.agent) ? (
              <option value={defaultAgent.agent}>{defaultAgent.agent}</option>
            ) : null}
            {(defaultAgent?.options ?? []).map((agent) => (
              <option key={agent} value={agent}>
                {agent}
              </option>
            ))}
          </select>
        </label>
        <label className="oc-settings__field">
          <span>Recovery timeout (seconds)</span>
          <input
            aria-label="Recovery timeout (seconds)"
            aria-describedby="recovery-timeout-help"
            type="text"
            inputMode="numeric"
            value={timeoutSeconds}
            disabled={!timeoutLoaded || savingTimeout}
            onChange={(event) => setTimeoutSeconds(event.target.value)}
          />
        </label>
        <p id="recovery-timeout-help">Leave blank for unlimited. Use whole seconds; zero stops waiting on connection loss.</p>
        <button type="button" className="oc-settings__btn" disabled={!timeoutLoaded || savingTimeout} onClick={() => void saveTimeout()}>
          {savingTimeout ? "Saving…" : "Save timeout"}
        </button>
        {timeoutMessage ? <p className="oc-settings__msg" role="status" data-ok={timeoutMessage === "Saved."}>{timeoutMessage}</p> : null}
        <div className="oc-settings__lane">
          <span>OpenCode version</span>
          <span className="oc-settings__value">
            {probe?.serverVersion ?? update?.diskVersion ?? "—"}
          </span>
        </div>
        <div className="oc-settings__actions">
          <span>OpenCode server</span>
          <button
            type="button"
            className="oc-settings__btn"
            ref={reloadButton}
            disabled={reloading || updating}
            aria-busy={reloading}
            aria-expanded={confirmingReload}
            aria-controls={confirmingReload ? reloadConfirmationId : undefined}
            onClick={toggleReloadConfirmation}
          >
            {reloading ? "Reloading…" : "Reload OpenCode"}
          </button>
        </div>
        {confirmingReload ? (
          <div className="oc-settings__confirmation" id={reloadConfirmationId}>
            <p role="alert">
              Reloading stops the shared OpenCode server and disconnects all clients.
              Active work could be interrupted and unsaved progress lost. Reload is{" "}
              blocked if sessions are busy or their status is unknown.
            </p>
            <div className="oc-settings__confirmation-actions">
              <button type="button" className="oc-settings__btn" onClick={cancelReload}>
                Cancel
              </button>
              <button type="button" className="oc-settings__btn" onClick={() => void reload()}>
                Confirm reload
              </button>
            </div>
          </div>
        ) : null}
        {update?.eligible && !update.current ? (
          <div className="oc-settings__actions">
            <span>
              Update available: {update.diskVersion} → {update.targetVersion}
            </span>
            <button
              type="button"
              className="oc-settings__btn"
              disabled={updating || reloading || confirmingReload}
              onClick={() => void installUpdate()}
            >
              {updating ? "Updating…" : "Update OpenCode"}
            </button>
          </div>
        ) : null}
        {update?.canRestart ? (
          <p className="oc-settings__msg" data-ok="true">
            Installed {update.diskVersion}, running {update.runningVersion}. Reload
            OpenCode when no session is busy to apply.
          </p>
        ) : null}
        <ImportControl />
      </div>
      {defaultAgent?.error ? (
        <p className="oc-settings__msg" data-ok="false">
          {defaultAgent.error}
        </p>
      ) : null}
      {agentMessage ? (
        <p className="oc-settings__msg" data-ok={agentMessage === "Saved."}>
          {agentMessage}
        </p>
      ) : null}
      {probe?.authError ? <p>Auth: {probe.authError}</p> : null}
      {probe?.error ? <p>{probe.error}</p> : null}
      {reloadMessage ? (
        <p
          className="oc-settings__msg"
          role="status"
          data-ok={reloadMessage === "Reloaded." || reloadMessage.startsWith("Updated")}
        >
          {reloadMessage}
        </p>
      ) : null}
    </section>
  );
}
