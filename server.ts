import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { posix, win32 } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { hostContract, rpcContract } from "./contract.js";
import {
  createAgentStampStore,
  peekAgent,
  settleTurn,
  stampAgent,
} from "./src/agent-stamp.js";
import { PROVIDER_DISPLAY_NAME, PROVIDER_ID, SDK_PIN } from "./src/identity.js";
import {
  resolveImportEnvironment,
  matchImportProject,
  normalizePath,
} from "./src/import-environment.js";
import { IMPORT_COMPLETION, IMPORT_INPUT, isImportInput } from "./src/import-input.js";
import {
  armNextAdopt,
  consumeNextAdopt,
  createNextAdoptStore,
  disarmNextAdopt,
} from "./src/next-adopt.js";
import {
  armNextAgent,
  createNextAgentStore,
  takeNextAgent,
  resolveComposerProvider,
  resolvePromptAgent,
  UNBOUND_NEXT_AGENT_KEY,
} from "./src/next-agent.js";
import {
  pendingAdoptStorageKey,
  type PendingAdoptRecord,
} from "./src/pending-adopt.js";
import { classifyImportRow } from "./src/import-row.js";
import { listAgentMentions, mentionResolveContext } from "./src/mentions.js";
import {
  isPromptDerivedTitle,
  persistPublishedOpenCodeTitle,
} from "./src/session-title.js";
import { sessionIdFromThreadEvents } from "./src/session-bind.js";
import {
  BB_REASONING_ORDER,
  bbReasoningLevelForVariant,
  type BbReasoningLevel,
} from "./src/reasoning.js";
import {
  EMPTY_REVERT_STATE,
  OPENCODE_REVERT_CHANNEL,
} from "./src/revert-state.js";
import {
  commitRevertProjection,
  EMPTY_REVERT_PROJECTION,
  hiddenRevertRowIds,
  rowIdsHiddenByRevert,
  stageRevertProjection,
  undoRevertProjection,
  type RevertProjectionState,
  type RevertTimelineRow,
} from "./src/revert-projection.js";
import {
  assignRunChips,
  collectChipTargets,
  flattenChipTargetPages,
  reasoningByTurnFromEvents,
  type RunChipMessage,
  type RunChipRow,
} from "./src/run-chip.js";
import {
  isThreadNotFoundError,
  taskChildBindInput,
  taskChildThreadTitle,
} from "./src/task-thread.js";
import {
  resolveRevertCheckpointId,
  revertTurnIdForMessage,
} from "./src/revert-target.js";
import {
  boundThreadForTaskChild,
  listLiveTaskChildren,
  rememberBoundTaskChild,
} from "./src/task-live.js";
import {
  hydratePickerAgent,
  listSelectablePrimaries,
  pickerHydrationAgent,
  pickerOptionsFromAgents,
  type OpenCodeAgent,
} from "./src/selectable-primaries.js";
import {
  emptyUpdateStatus,
  exactPostInstall,
  selectEnrolledHost,
} from "./src/update.js";

const stamps = createAgentStampStore();
const nextAdopts = createNextAdoptStore();
const nextAgents = createNextAgentStore();
const seenThreadIds = new Set<string>();
const importInFlight = new Map<string, Promise<{ threadId: string; created: boolean }>>();

// These fields are in bb 0.52's plugin SDK. The dependency is pinned to 0.4.16.
type ImportRuntime = {
  experimental_hooks: {
    on(name: "message.dispatch", handler: (context: {
      thread: { id: string; projectId: string; providerId: string };
      originPluginId: string | null;
      input: { blocks: Array<{ type: string; text?: string }> };
      experimental_submission: { pluginId: string; data: unknown } | null;
    }) => Promise<{ action: "proceed" } | { action: "reject"; message: string }>): void;
  };
};
type ImportMetadata = { token: string; hostId: string; sessionId: string };
type ImportRequest = { projectId?: string; createProjectFrom?: string; hostId: string; sessionId: string; parentThreadId?: string };
type ImportAttempt = ImportMetadata & { projectId: string; startedAt: number; threadId?: string; retryQueued?: boolean };
type ImportIdentity = {
  thread: ReturnType<typeof fullThreadFields>;
  metadata?: ImportMetadata;
};
type ImportThreads = BbPluginApi["sdk"]["threads"] & {
  getPluginMetadata(args: { threadId: string }): Promise<{ openCodeImport?: unknown }>;
  experimental_listPluginMetadata(args: { threadIds: string[] }): Promise<{
    threads: Array<{ threadId: string; metadata: { openCodeImport?: unknown } }>;
  }>;
};
const IMPORT_SETTLEMENT_MS = 120_000;
const IMPORT_WAIT_MS = 30_000;
const IMPORT_POLL_MS = 250;
const IMPORT_CLAIM_WAIT_MS = 10_000;
const IMPORT_CLAIM_POLL_MS = 100;
const IMPORT_LOOKUP_CONCURRENCY = 8;
const completedImports = new WeakMap<BbPluginApi, Set<string>>();
// Reuse discovery for already-listed roots. Any explicit import writes a
// durable attempt under the session claim before spawning; a repeat or an
// ambiguous attempt always reconciles against BB before creating anything.
const discoveredRoots = new WeakMap<BbPluginApi, { hostId: string; expiresAt: number; sessions: Set<string> }>();

function parseImportMetadata(value: unknown): ImportMetadata | undefined {
  if (!value || typeof value !== "object") return;
  const { token, hostId, sessionId } = value as Partial<ImportMetadata>;
  if (typeof token === "string" && typeof hostId === "string" && typeof sessionId === "string") {
    return { token, hostId, sessionId };
  }
}

function importKey(hostId: string, sessionId: string): string {
  return `import-attempt:${hostId}:${sessionId}`;
}
const DEFAULT_AGENT_KEY = "default-agent";
const taskPollTimers = ((globalThis as {
  __ocTaskPollTimers?: Set<ReturnType<typeof setInterval>>;
}).__ocTaskPollTimers ??= new Set());

export default async function plugin(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const importBindings = new Map<string, ImportMetadata>();
  const importRuntime = bb as BbPluginApi & Partial<ImportRuntime>;
  importRuntime.experimental_hooks?.on("message.dispatch", async (ctx) => {
    if (ctx.thread.providerId !== PROVIDER_ID || !isImportInput(ctx.input.blocks)) {
      return { action: "proceed" };
    }
    const submission = ctx.experimental_submission;
    if (ctx.originPluginId === PROVIDER_ID) {
      // The submission is only present on the initial attempt, not after queueing.
      const metadata = parseImportMetadata(
        submission?.pluginId === PROVIDER_ID
          ? submission.data
          : (await (bb.sdk.threads as ImportThreads).getPluginMetadata({ threadId: ctx.thread.id })).openCodeImport,
      );
      if (!metadata) return { action: "reject", message: "This OpenCode import request is no longer valid." };
      const attempt = await bb.storage.kv.get<ImportAttempt>(importKey(metadata.hostId, metadata.sessionId));
      if (attempt?.token === metadata.token && attempt.projectId === ctx.thread.projectId &&
          (!attempt.threadId || attempt.threadId === ctx.thread.id)) {
        if (attempt.threadId === undefined) {
          await bb.storage.kv.set(importKey(metadata.hostId, metadata.sessionId), { ...attempt, threadId: ctx.thread.id });
        }
        importBindings.set(ctx.thread.id, metadata);
        return { action: "proceed" };
      }
    }
    return { action: "reject", message: "This OpenCode import request is no longer valid." };
  });
  const storedAgent = await bb.storage.kv.get<unknown>(DEFAULT_AGENT_KEY);
  let configuredAgent =
    typeof storedAgent === "string" && storedAgent.trim()
      ? storedAgent.trim()
      : "build";
  bb.providers.register({
    id: PROVIDER_ID,
    displayName: PROVIDER_DISPLAY_NAME,
    icon: "./assets/icon.svg",
    maintenance: { health: true, usage: true, installation: true },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: true,
      fork: "checkpoint",
      supportsManualCompaction: true,
      supportsThreadArchive: false,
      supportsThreadRename: true,
      permissionModes: ["accept-edits", "auto", "full"],
      reasoningLevels: [...BB_REASONING_ORDER],
    },
    composerActions: [],
    extensionKinds: { "import-completion": { state: z.object({ sessionId: z.string() }).strict() } },
    experimental_visibility: "always",
    experimental_resolvesNativeRoots: true,
    strings: {
      signInHint: "Run `opencode auth` on this machine, then send again.",
      expiredHint: "OpenCode auth expired. Run `opencode auth` and send again.",
      installUrl: "https://opencode.ai/docs",
      brandPrefix: "OpenCode ",
    },
    env: { passthrough: ["OPENCODE_BIN"] },
    deriveProviderOptions(ctx) {
      const isNewThread = !seenThreadIds.has(ctx.threadId);
      const imported = importBindings.get(ctx.threadId);
      const adopt = imported ? undefined : consumeNextAdopt(nextAdopts, {
        projectId: ctx.projectId,
        isNewThread,
      });
      const stamped = peekAgent(stamps, ctx.threadId);
      const next =
        imported || stamped || adopt || !isNewThread
          ? undefined
          : takeNextAgent(nextAgents, ctx.projectId);
      const agent = resolvePromptAgent({
        stamped,
        next: adopt?.agent ?? next,
        configured: configuredAgent,
      });
      // Only a real pick switches the session. Otherwise the bridge keeps the
      // agent OpenCode saved on the session and uses `defaultAgent` only for a
      // session that has none yet; a restart that wipes `stamps` must not
      // overwrite it (#39).
      const picked = Boolean(stamped || adopt?.agent || next);
      bb.log.info(
        `agent.derive thread=${ctx.threadId} project=${ctx.projectId} stamped=${stamped ?? "-"} next=${next ?? "-"} agent=${picked ? agent : `session-or-${agent}`}`,
      );
      seenThreadIds.add(ctx.threadId);
      // A new thread taking a helper agent starts on that agent's settings.
      // Later turns keep whatever the thread shows, so a manual pick sticks.
      if (isNewThread && (next || adopt?.agent)) {
        void syncThreadToAgent(bb, host, {
          threadId: ctx.threadId,
          agent,
        });
      }
      return {
        ...(picked ? { agent } : {}),
        defaultAgent: agent,
        ...(adopt
          ? {
              adoptSessionId: adopt.opencodeSessionId,
              ...(adopt.bindOnly ? { bindOnly: true } : {}),
            }
          : {}),
        ...(imported ? { adoptSessionId: imported.sessionId, importOnly: true } : {}),
        permissionMode: ctx.permissionMode,
      };
    },
  });

  bb.events.on("thread.active", ({ thread }) => {
    schedulePublishedTitlePersist(bb, thread);
  });
  bb.events.on("thread.idle", ({ thread }) => {
    importBindings.delete(thread.id);
    settleTurn(stamps, thread.id);
    schedulePublishedTitlePersist(bb, thread);
  });
  bb.events.on("thread.failed", ({ thread }) => {
    importBindings.delete(thread.id);
    settleTurn(stamps, thread.id);
    schedulePublishedTitlePersist(bb, thread);
  });

  bb.rpc.register(rpcContract, {
    async defaultAgent() {
      const hostId = await firstHostId(bb);
      if (!hostId) {
        return {
          agent: configuredAgent,
          options: [],
          error: "No enrolled host",
        };
      }
      try {
        const agents = await loadAgents(host, hostId);
        return {
          agent: configuredAgent,
          options: listSelectablePrimaries(agents).map((agent) => agent.name),
          error: null,
        };
      } catch (error) {
        return {
          agent: configuredAgent,
          options: [],
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
    async setDefaultAgent({ agent }) {
      const hostId = await firstHostId(bb);
      if (!hostId) throw new Error("No enrolled host");
      const agents = await loadAgents(host, hostId);
      if (!listSelectablePrimaries(agents).some((item) => item.name === agent)) {
        throw new Error(`Unknown OpenCode primary agent: ${agent}`);
      }
      await bb.storage.kv.set(DEFAULT_AGENT_KEY, agent);
      configuredAgent = agent;
      bb.log.info(`agent.default agent=${agent}`);
      return { agent };
    },
    async threadProvider({ threadId }) {
      try {
        const thread = await bb.sdk.threads.get({ threadId });
        return { providerId: thread.providerId ?? null };
      } catch {
        return { providerId: null };
      }
    },
    async probe() {
      const hostId = await firstHostId(bb);
      if (!hostId) {
        return {
          binaryPath: null,
          serverVersion: null,
          attached: false,
          spawned: false,
          port: null,
          pid: null,
          supportedRange: "",
          sdkPin: SDK_PIN,
          authError: null,
          error: "No enrolled host",
          needsConfiguration: true,
          serveCwd: null,
          configSummary: null,
          serveLog: [],
        };
      }
      const result = await host.call("probe", {}, { hostId });
      if (result.needsConfiguration) {
        bb.status.needsConfiguration(
          result.error ??
            "OpenCode is missing or outside the pinned version window.",
        );
      }
      return result;
    },
    async reload() {
      const hostId = await firstHostId(bb);
      if (!hostId) return { ok: false, error: "No enrolled host" };
      return host.call("reload", {}, { hostId });
    },
    async updateStatus(input) {
      const selected = await enrolledHostId(bb, input.hostId);
      if (!selected.ok) return emptyUpdateStatus(selected.error);
      return host.call("updateStatus", {}, { hostId: selected.hostId });
    },
    async installUpdate(input) {
      const selected = await enrolledHostId(bb, input.hostId);
      if (!selected.ok) {
        return {
          ok: false,
          error: selected.error,
          diskVersion: null,
          targetVersion: null,
          runningVersion: null,
          pendingRestart: false,
        };
      }
      try {
        const before = await host.call("updateStatus", {}, {
          hostId: selected.hostId,
        });
        const events = await bb.sdk.hosts.installProviderCli({
          hostId: selected.hostId,
          provider: PROVIDER_ID,
          actionKind: "update",
        });
        const after = await host.call("updateStatus", {}, {
          hostId: selected.hostId,
        });
        const disk = exactPostInstall({
          events,
          expectedPath: before.binaryPath,
          expectedTarget: before.targetVersion,
          after,
        });
        if (!disk.ok) return disk;
        const activated = await host.call("restartToApply", {}, {
          hostId: selected.hostId,
        });
        if (activated.ok) {
          return { ...activated, pendingRestart: false };
        }
        return {
          ...disk,
          pendingRestart: true,
          error: activated.error ?? "Installed—restart pending",
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          diskVersion: null,
          targetVersion: null,
          runningVersion: null,
          pendingRestart: false,
        };
      }
    },
    async restartToApply(input) {
      const selected = await enrolledHostId(bb, input.hostId);
      if (!selected.ok) {
        return {
          ok: false,
          error: selected.error,
          diskVersion: null,
          targetVersion: null,
          runningVersion: null,
          pendingRestart: false,
        };
      }
      return host.call("restartToApply", {}, { hostId: selected.hostId });
    },
    async stampAgent(input) {
      const threadId = input.threadId?.trim() || undefined;
      const projectId = input.projectId?.trim() || undefined;
      if (threadId) {
        stampAgent(stamps, {
          threadId,
          agent: input.agent,
          queued: input.queued,
        });
        void syncOnAgentSwitch(bb, host, { threadId, agent: input.agent });
      } else {
        armNextAgent(
          nextAgents,
          projectId ?? UNBOUND_NEXT_AGENT_KEY,
          input.agent,
        );
      }
      bb.log.info(
        `agent.stamp thread=${threadId ?? "-"} project=${projectId ?? "-"} agent=${input.agent} queued=${input.queued}`,
      );
      return { ok: true };
    },
    async stampPermissionMode(input) {
      try {
        const thread = threadFields(
          await bb.sdk.threads.get({ threadId: input.threadId }),
        );
        if (thread.providerId !== PROVIDER_ID) return { ok: true };
        const hostId = await resolveHostId(bb, thread.environmentId);
        if (!hostId) return { ok: false };
        await host.call("stampPermissionMode", input, { hostId });
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },
    async composerChrome({ threadId, projectId }) {
      return loadComposerChrome(bb, host, {
        threadId,
        projectId,
        defaultAgent: configuredAgent,
      });
    },
    async hydratePicker({ threadId }) {
      try {
        const thread = threadFields(await bb.sdk.threads.get({ threadId }));
        const hostId = await resolveHostId(bb, thread.environmentId);
        if (!hostId || thread.providerId !== PROVIDER_ID) {
          return {
            status: "hidden" as const,
            agent: "",
            options: [],
            error: null,
          };
        }
        const sessionId = await resolveSessionId(
          bb,
          threadId,
          thread.providerThreadId,
        );
        const snapshot = sessionId
          ? requireDiscovery(await host.call("sessionSnapshot", { sessionId }, { hostId }))
          : null;
        const agents = await loadAgents(host, hostId, snapshot?.directory ?? undefined);
        const hydrated = hydratePickerAgent({
          lastUserAgent: snapshot?.lastUserAgent ?? undefined,
          agents,
        });
        const options = listSelectablePrimaries(agents).map((agent) => ({
          name: agent.name,
          description: agent.description ?? null,
        }));
        if (hydrated.status === "unknown") {
          return {
            status: "unknown" as const,
            agent: hydrated.agent,
            options,
            error: `Unknown OpenCode agent: ${hydrated.agent}. Pick a listed agent before sending.`,
          };
        }
        return {
          status: hydrated.status,
          agent: hydrated.agent,
          options,
          error: null,
        };
      } catch (error) {
        return {
          status: "hidden" as const,
          agent: "",
          options: [],
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
    async listImport() {
      bb.log.info("import.list");
      const hostId = await firstHostId(bb);
      if (!hostId) return { hostId: null, sessions: [], projects: [] };
      const listed = requireDiscovery(await host.call("listSessions", {}, { hostId }));
      const importedThreads = await importThreadIdentities(bb, hostId);
      const roots = listed.sessions.filter((session) => !session.parentID);
      const states = await mapConcurrent(roots, IMPORT_LOOKUP_CONCURRENCY, async (session) => {
        const identity = importedThreads.get(session.id);
        if (!identity) return undefined;
        if (!identity.metadata || await importCompleted(bb, identity.thread.id!, session.id, identity.metadata.token)) return "completed" as const;
        return identity.thread.status === "error" ? "failed" as const : "pending" as const;
      });
      const completed = new Set(roots.filter((_, i) => states[i] === "completed").map((row) => row.id));
      discoveredRoots.set(bb, {
        hostId,
        expiresAt: Date.now() + IMPORT_SETTLEMENT_MS,
        sessions: new Set(roots.filter((session) => !importedThreads.has(session.id)).map((session) => session.id)),
      });
      const projects = await loadImportProjects(bb, hostId);
      return {
        hostId,
        projects,
        sessions: roots.map((session, index) => {
          const state = states[index];
          const classified = classifyImportRow({
            id: session.id,
            directory: session.directory,
            running: session.running,
            importedIds: completed,
          });
          return {
            id: session.id,
            title: session.title,
            directory: session.directory,
            parentID: session.parentID,
            blocked: state && state !== "completed" ? false : classified.blocked,
            blockReason: state && state !== "completed" ? null : classified.blockReason,
            alreadyImported: classified.alreadyImported,
            ...(state && state !== "completed" ? { restoreState: state } : {}),
          };
        }),
      };
    },
    async confirmImport({ projectId, hostId, sessionIds }) {
      const resolvedHostId = (await firstHostId(bb)) ?? hostId;
      let written = 0;
      for (const sessionId of sessionIds) {
        const record: PendingAdoptRecord = {
          projectId,
          hostId: resolvedHostId,
          opencodeSessionId: sessionId,
          createdAt: Date.now(),
        };
        await bb.storage.kv.set(pendingAdoptStorageKey(record), record);
        written += 1;
      }
      return { written };
    },
    async openImported(input) {
      if (!importRuntime.experimental_hooks) throw new Error("OpenCode import requires bb 0.52 or later.");
      const { threadId } = await openImported(bb, host, input);
      return { threadId };
    },
    async summarize({ threadId }) {
      try {
        const thread = fullThreadFields(await bb.sdk.threads.get({ threadId }));
        if (thread.providerId !== PROVIDER_ID) {
          return { ok: false, error: null };
        }
        const hostId = await resolveHostId(bb, thread.environmentId);
        const sessionId = await resolveSessionId(
          bb,
          threadId,
          thread.providerThreadId,
        );
        if (!hostId || !sessionId) {
          return { ok: false, error: "Thread is not bound to an OpenCode session" };
        }
        return host.call(
          "summarize",
          {
            sessionId,
            ...(thread.model ? { model: thread.model } : {}),
          },
          { hostId },
        );
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
    async listTaskChildren({ threadId }) {
      return listTaskChildren(bb, host, threadId);
    },
    async openTaskChild(input) {
      return openTaskChildThread(bb, host, input, Boolean(importRuntime.experimental_hooks));
    },
    async listCommands({ directory }) {
      const hostId = await firstHostId(bb);
      if (!hostId) return { commands: [] };
      return host.call("listCommands", { directory }, { hostId });
    },
    async messageRunChips({ threadIds }) {
      return { rows: await loadMessageRunChips(bb, host, threadIds) };
    },
    async undo({ threadId, messageID, messageId, role, text }) {
      return revertThread(bb, host, threadId, "revert", {
        messageID,
        bbMessageId: messageId,
        role,
        text,
      });
    },
    async redo({ threadId }) {
      return revertThread(bb, host, threadId, "unrevert");
    },
    async revertCommit({ threadId }) {
      return revertThread(bb, host, threadId, "revertCommit");
    },
    async revertState({ threadId }) {
      try {
        const thread = threadFields(await bb.sdk.threads.get({ threadId }));
        if (thread.providerId !== PROVIDER_ID) {
          return {
            ...EMPTY_REVERT_STATE,
            error: null,
            hiddenRowIds: [],
          };
        }
        const hostId = await resolveHostId(bb, thread.environmentId);
        const sessionId = await resolveSessionId(
          bb,
          threadId,
          thread.providerThreadId,
        );
        if (!hostId || !sessionId) {
          return {
            ...EMPTY_REVERT_STATE,
            error: "Thread is not bound to an OpenCode session",
            hiddenRowIds: [],
          };
        }
        const state = await host.call(
          "revertState",
          { sessionId },
          { hostId },
        );
        let projection = await readRevertProjection(bb, threadId);
        if (!state.active && projection.stagedRowIds.length > 0) {
          projection = commitRevertProjection(projection);
          await writeRevertProjection(bb, threadId, projection);
        }
        return {
          ...state,
          error: null,
          hiddenRowIds: hiddenRevertRowIds(projection),
        };
      } catch (error) {
        const projection = await readRevertProjection(bb, threadId).catch(
          () => EMPTY_REVERT_PROJECTION,
        );
        return {
          ...EMPTY_REVERT_STATE,
          error: error instanceof Error ? error.message : String(error),
          hiddenRowIds: hiddenRevertRowIds(projection),
        };
      }
    },
    async forkFromMessage({ threadId, sourceSeqEnd }) {
      try {
        const thread = threadFields(await bb.sdk.threads.get({ threadId }));
        if (thread.providerId !== PROVIDER_ID) {
          return { threadId: null, projectId: null, error: null };
        }
        const created = await bb.sdk.threads.fork({
          sourceThreadId: threadId,
          sourceSeqEnd,
          workspace: "reuse",
        });
        return {
          threadId: created.id,
          projectId: created.projectId,
          error: null,
        };
      } catch (error) {
        return {
          threadId: null,
          projectId: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  bb.ui.registerMentionProvider({
    id: "opencode-subagent",
    label: "OpenCode agents",
    triggers: ["@"],
    async search({ query, threadId, projectId }) {
      try {
        if (threadId) {
          const thread = threadFields(await bb.sdk.threads.get({ threadId }));
          if (thread.providerId !== PROVIDER_ID) {
            bb.log.info(
              `mention skip thread=${threadId} provider=${thread.providerId ?? "none"}`,
            );
            return [];
          }
        }
        const hostId = await firstHostId(bb);
        const agents = hostId
          ? await loadAgents(host, hostId).catch((error) => {
              bb.log.warn(`mention loadAgents failed: ${String(error)}`);
              return fallbackSelectableAgents();
            })
          : fallbackSelectableAgents();
        if (!hostId) {
          bb.log.warn("mention: no enrolled host; using fallback agents");
        }
        const items = listAgentMentions(agents, query);
        bb.log.info(
          `mention q=${JSON.stringify(query)} thread=${threadId ?? "new"} project=${projectId ?? "none"} agents=${agents.length} hits=${items.length}`,
        );
        return items;
      } catch (error) {
        bb.log.warn(`mention search failed: ${String(error)}`);
        return listAgentMentions(fallbackSelectableAgents(), query);
      }
    },
    resolve(itemId) {
      return mentionResolveContext(itemId);
    },
  });

  setTimeout(() => {
    void (async () => {
      const hostId = await firstHostId(bb);
      if (!hostId) {
        bb.status.needsConfiguration("No enrolled host for OpenCode.");
        return;
      }
      const probe = await host.call("probe", {}, { hostId });
      if (probe.needsConfiguration) {
        bb.status.needsConfiguration(
          probe.error ??
            "OpenCode binary missing or version outside the pinned window.",
        );
      }
    })().catch((error) => {
      bb.log.warn(`OpenCode probe failed: ${String(error)}`);
    });
  }, 0);

  let taskPollInFlight = false;
  let taskPollDisposed = false;
  let timer: ReturnType<typeof setInterval>;
  const stopTaskPoll = () => {
    taskPollDisposed = true;
    clearInterval(timer);
    taskPollTimers.delete(timer);
  };
  const pollTaskChildren = () => {
    if (taskPollDisposed || taskPollInFlight) return;
    taskPollInFlight = true;
    void ensureRunningTaskChildThreads(bb, host)
      .catch((error) => {
        const message = String(error);
        if (message.includes("PluginContextStaleError")) {
          stopTaskPoll();
          return;
        }
        bb.log.warn(`OpenCode task-child bind failed: ${message}`);
      })
      .finally(() => {
        taskPollInFlight = false;
      });
  };
  for (const previous of taskPollTimers) clearInterval(previous);
  taskPollTimers.clear();
  timer = setInterval(pollTaskChildren, 750);
  taskPollTimers.add(timer);
  bb.onDispose(stopTaskPoll);

  bb.cli.register({
    name: "opencode",
    summary: "Check and manage the OpenCode server",
    commands: [
      {
        name: "status",
        summary: "Show whether OpenCode is running and how to reach it",
        usage: "bb opencode status",
      },
      {
        name: "version",
        summary: "Show which OpenCode version is connected",
        usage: "bb opencode version",
      },
      {
        name: "logs",
        summary: "Show recent OpenCode activity and errors",
        usage: "bb opencode logs",
      },
      {
        name: "commands",
        summary: "List the slash commands OpenCode offers",
        usage: "bb opencode commands [directory]",
      },
    ],
    async run(argv) {
      const hostId = await firstHostId(bb);
      if (!hostId) {
        return { exitCode: 1, stderr: "No enrolled host\n" };
      }
      const command = argv[0] ?? "status";
      if (command === "status") {
        const probe = await host.call("probe", {}, { hostId });
        return {
          exitCode: probe.needsConfiguration ? 1 : 0,
          stdout:
            [
              `binary: ${probe.binaryPath ?? "missing"}`,
              `server: ${probe.serverVersion ?? "unknown"}`,
              `attached: ${probe.attached}`,
              `spawned: ${probe.spawned}`,
              `port: ${probe.port ?? "-"}`,
              `pid: ${probe.pid ?? "-"}`,
              `range: ${probe.supportedRange}`,
              `sdk: ${probe.sdkPin}`,
              probe.authError ? `auth: ${probe.authError}` : "",
              probe.error ? `error: ${probe.error}` : "",
              probe.configSummary ? `config: ${probe.configSummary}` : "",
              probe.serveLog.length > 0
                ? `serveLog:\n${probe.serveLog.join("\n")}`
                : "",
            ]
              .filter(Boolean)
              .join("\n") + "\n",
        };
      }
      if (command === "version") {
        const probe = await host.call("probe", {}, { hostId });
        return {
          exitCode: 0,
          stdout: `sdk ${probe.sdkPin}\nserver ${probe.serverVersion ?? "unattached"}\n`,
        };
      }
      if (command === "logs") {
        const logs = await host.call("logs", { limit: 80 }, { hostId });
        return { exitCode: 0, stdout: `${logs.lines.join("\n")}\n` };
      }
      if (command === "commands") {
        const directory = argv[1];
        const listed = await host.call(
          "listCommands",
          directory ? { directory } : {},
          { hostId },
        );
        return {
          exitCode: 0,
          stdout:
            listed.commands
              .map((item) =>
                item.description
                  ? `/${item.name}  ${item.description}`
                  : `/${item.name}`,
              )
              .join("\n") + "\n",
        };
      }
      return { exitCode: 1, stderr: `Unknown command ${command}\n` };
    },
  });

}

// ponytail: title agent is ~15–20s; retries cover that while the turn is still active.
const TITLE_PERSIST_MS = process.env.VITEST ? [0, 1] : [0, 1500, 4000, 8000, 20000, 40000];

function schedulePublishedTitlePersist(
  bb: BbPluginApi,
  thread: {
    id: string;
    providerId?: string | null;
    title?: string | null;
    titleFallback?: string | null;
  },
): void {
  if (thread.providerId !== PROVIDER_ID) return;
  if (
    thread.title &&
    !isPromptDerivedTitle({
      title: thread.title,
      titleFallback: thread.titleFallback,
    })
  ) {
    return;
  }
  void (async () => {
    for (const delay of TITLE_PERSIST_MS) {
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      try {
        const latest = await bb.sdk.threads.get({ threadId: thread.id });
        const applied = await persistPublishedOpenCodeTitle({
          providerId: latest.providerId ?? null,
          title: latest.title ?? null,
          titleFallback: latest.titleFallback ?? null,
          listEvents: () =>
            bb.sdk.threads.events.list({
              threadId: thread.id,
              types: ["thread/name/updated"],
              order: "desc",
              limit: "20",
            }),
          updateTitle: async (title) => {
            await bb.sdk.threads.update({ threadId: thread.id, title });
          },
        });
        if (applied) return;
        if (
          latest.title &&
          !isPromptDerivedTitle({
            title: latest.title,
            titleFallback: latest.titleFallback,
          })
        ) {
          return;
        }
      } catch {
        return;
      }
    }
  })();
}

const MAX_CHIP_TIMELINE_PAGES = 2;
const CHIP_CACHE_MS = 4000;
const chipCache = new Map<string, { at: number; rows: RunChipRow[] }>();

async function loadMessageRunChips(
  bb: BbPluginApi,
  host: ReturnType<BbPluginApi["hosts"]["experimental_client"]>,
  threadIds: readonly string[],
): Promise<RunChipRow[]> {
  const rows: RunChipRow[] = [];
  const now = Date.now();
  for (const threadId of threadIds) {
    const cached = chipCache.get(threadId);
    if (cached && now - cached.at < CHIP_CACHE_MS) {
      rows.push(...cached.rows);
      continue;
    }
    try {
      const thread = fullThreadFields(await bb.sdk.threads.get({ threadId }));
      if (thread.providerId !== PROVIDER_ID) {
        chipCache.set(threadId, { at: now, rows: [] });
        continue;
      }
      const hostId = await resolveHostId(bb, thread.environmentId);
      const sessionId = await resolveSessionId(
        bb,
        threadId,
        thread.providerThreadId,
      );
      if (!hostId || !sessionId) {
        chipCache.set(threadId, { at: now, rows: [] });
        continue;
      }

      const [targets, reasoningByTurn, listed] = await Promise.all([
        collectThreadChipTargets(bb, threadId),
        collectThreadReasoning(bb, threadId),
        host.call("listMessageMeta", { sessionId }, { hostId }) as Promise<{
          messages: RunChipMessage[];
        }>,
      ]);

      const painted = assignRunChips({
        targets,
        messages: listed.messages,
        reasoningByTurn,
      });
      chipCache.set(threadId, { at: now, rows: painted });
      rows.push(...painted);
    } catch {
      chipCache.set(threadId, { at: now, rows: [] });
    }
  }
  return rows;
}

async function collectThreadChipTargets(
  bb: BbPluginApi,
  threadId: string,
) {
  const pages = [];
  let beforeAnchorSeq: string | undefined;
  let beforeAnchorId: string | undefined;
  for (let page = 0; page < MAX_CHIP_TIMELINE_PAGES; page += 1) {
    const timeline = await bb.sdk.threads.timeline({
      threadId,
      includeNestedRows: "true",
      ...(beforeAnchorSeq && beforeAnchorId
        ? { beforeAnchorSeq, beforeAnchorId }
        : {}),
    });
    pages.push(collectChipTargets(timeline.rows));
    const older = timeline.timelinePage?.olderCursor;
    if (!timeline.timelinePage?.hasOlderRows || !older) break;
    beforeAnchorSeq = String(older.anchorSeq);
    beforeAnchorId = older.anchorId;
  }
  return flattenChipTargetPages(pages);
}

async function collectThreadReasoning(bb: BbPluginApi, threadId: string) {
  try {
    const events = await bb.sdk.threads.events.list({
      threadId,
      types: ["client/turn/requested"],
      order: "asc",
      limit: "200",
    });
    return reasoningByTurnFromEvents(events);
  } catch {
    return new Map<string, string>();
  }
}

async function firstHostId(bb: BbPluginApi): Promise<string | undefined> {
  const hosts = await bb.sdk.hosts.list();
  return hosts[0]?.id;
}

async function enrolledHostId(
  bb: BbPluginApi,
  requested?: string,
): Promise<{ ok: true; hostId: string } | { ok: false; error: string }> {
  const hosts = await bb.sdk.hosts.list();
  // Settings → OpenCode shows and reloads hosts[0]; update the same machine.
  return selectEnrolledHost(hosts, requested ?? hosts[0]?.id);
}

async function resolveSessionId(
  bb: BbPluginApi,
  threadId: string,
  fallback: string | null,
): Promise<string | null> {
  if (fallback) return fallback;
  try {
    const rows = await bb.sdk.threads.events.list({
      threadId,
      types: ["thread/identity"],
      order: "desc",
      limit: "20",
    });
    return sessionIdFromThreadEvents(rows);
  } catch {
    return null;
  }
}

function threadFields(thread: unknown): {
  providerId: string | null;
  providerThreadId: string | null;
  environmentId: string | null;
} {
  const record = fullThreadFields(thread);
  return {
    providerId: record.providerId,
    providerThreadId: record.providerThreadId,
    environmentId: record.environmentId,
  };
}

function fullThreadFields(thread: unknown): {
  id: string | null;
  projectId: string | null;
  parentThreadId: string | null;
  providerId: string | null;
  providerThreadId: string | null;
  environmentId: string | null;
  model: string | null;
  reasoningLevel: string | null;
  status: string | null;
} {
  const record = thread as {
    id?: string | null;
    projectId?: string | null;
    parentThreadId?: string | null;
    providerId?: string | null;
    providerThreadId?: string | null;
    environmentId?: string | null;
    model?: string | null;
    reasoningLevel?: string | null;
    status?: string | null;
  };
  return {
    id: record.id ?? null,
    projectId: record.projectId ?? null,
    parentThreadId: record.parentThreadId ?? null,
    providerId: record.providerId ?? null,
    providerThreadId: record.providerThreadId ?? null,
    environmentId: record.environmentId ?? null,
    model: record.model ?? null,
    reasoningLevel: record.reasoningLevel ?? null,
    status: record.status ?? null,
  };
}

function requireDiscovery<T>(result: T): Exclude<T, { ok: false }> {
  if (typeof result === "object" && result !== null && "ok" in result && result.ok === false && "error" in result) {
    throw new Error(String(result.error));
  }
  return result as Exclude<T, { ok: false }>;
}

type ListedSessions = {
  sessions: Array<{
    id: string;
    title: string | null;
    directory: string | null;
    parentID: string | null;
    running: boolean;
  }>;
};

type SessionSnapshot = {
  title: string | null;
  directory: string | null;
  parentID: string | null;
  model: string | null;
  lastUserAgent: string | null;
  reasoningLevel: BbReasoningLevel | null;
  firstUserText?: string | null;
};

const spawningTaskChildren = new Set<string>();
const skippedTaskChildrenUntil = new Map<string, number>();

async function listProjectThreads(bb: BbPluginApi) {
  return bb.sdk.threads.list({
    includeHidden: true,
    limit: 200,
  });
}

async function loadImportProjects(bb: BbPluginApi, hostId: string) {
  return (await bb.sdk.projects.list({ includePersonal: true })).map((project) => ({
    id: project.id,
    name: project.name,
    paths: project.sources.filter((source) => source.hostId === hostId).map((source) => source.path),
  }));
}

async function mapConcurrent<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  }));
  return results;
}

async function importThreadIdentities(bb: BbPluginApi, hostId: string) {
  const sdk = bb.sdk.threads as ImportThreads;
  const result = new Map<string, ImportIdentity>();
  for (const archived of [false, true]) {
    for (let offset = 0; ; offset += 200) {
      // Include new, not-yet-provisioned threads (they have no host on their environment yet).
      const page = await sdk.list({ archived, includeHidden: true, limit: 200, offset });
      const opencode = page.filter((item) => item.providerId === PROVIDER_ID);
      const metadata = opencode.length && sdk.experimental_listPluginMetadata
        ? (await sdk.experimental_listPluginMetadata({ threadIds: opencode.map((item) => item.id) })).threads
        : [];
      const metadataByThread = new Map(metadata.map((entry) => [
        entry.threadId, parseImportMetadata(entry.metadata.openCodeImport),
      ]));
      const matches = await mapConcurrent(opencode, IMPORT_LOOKUP_CONCURRENCY, async (item) => {
        const thread = fullThreadFields(item);
        const metadata = metadataByThread.get(item.id);
        if (metadata) {
          return metadata.hostId === hostId ? { sessionId: metadata.sessionId, thread, metadata } : null;
        }
        if (item.environmentHostId !== hostId) return null;
        const sessionId = thread.providerThreadId ?? sessionIdFromThreadEvents(await sdk.events.list({
          threadId: item.id,
          types: ["thread/identity"],
          order: "desc",
          limit: "20",
        }));
        return sessionId ? { sessionId, thread } : null;
      });
      for (const match of matches) {
        // Preserve the established preference for a live thread over an archived duplicate.
        if (match && !result.has(match.sessionId)) result.set(match.sessionId, match);
      }
      if (page.length < 200) break;
    }
  }
  return result;
}

const liveBindingKey = (hostId: string, sessionId: string) =>
  `task-child-binding:${encodeURIComponent(hostId)}:${encodeURIComponent(sessionId)}`;

async function findImportedIdentity(bb: BbPluginApi, hostId: string, sessionId: string) {
  const identity = (await importThreadIdentities(bb, hostId)).get(sessionId);
  if (identity) return identity;
  return findLiveChildBinding(bb, hostId, sessionId);
}

async function findLiveChildBinding(bb: BbPluginApi, hostId: string, sessionId: string): Promise<ImportIdentity | undefined> {
  // A freshly spawned live child may not yet have emitted its provider identity.
  const threadId = await bb.storage.kv.get<string>(liveBindingKey(hostId, sessionId));
  if (!threadId) return undefined;
  try {
    const thread = fullThreadFields(await bb.sdk.threads.get({ threadId }));
    return thread.id && thread.providerId === PROVIDER_ID ? { thread } : undefined;
  } catch (error) {
    if (isThreadNotFoundError(error)) return undefined;
    throw error;
  }
}

const importBootstrapInput = [{
  type: "text" as const, text: IMPORT_INPUT, mentions: [], visibility: "agent-only" as const,
}];

async function reopenImport(bb: BbPluginApi, threadId: string, metadata: ImportMetadata): Promise<void> {
  const thread = await bb.sdk.threads.get({ threadId });
  if ((thread.status !== "error" && thread.status !== "idle") ||
      (thread as { queuedMessageCount?: number }).queuedMessageCount) return;
  if (await importCompleted(bb, threadId, metadata.sessionId, metadata.token)) return;
  const attempt = await bb.storage.kv.get<ImportAttempt>(importKey(metadata.hostId, metadata.sessionId));
  // An idle thread can still be waiting for asynchronous provisioning. Never
  // enqueue a second bootstrap until that window has expired.
  if (attempt && Date.now() - attempt.startedAt < IMPORT_SETTLEMENT_MS &&
      (thread.status === "idle" || attempt.retryQueued)) return;
  await bb.storage.kv.set(importKey(metadata.hostId, metadata.sessionId), {
    ...metadata, projectId: thread.projectId, threadId, startedAt: Date.now(), retryQueued: true,
  });
  await bb.sdk.threads.send({ threadId, mode: "queue-if-active", input: importBootstrapInput });
}

async function importCompleted(bb: BbPluginApi, threadId: string, sessionId: string, token?: string): Promise<boolean> {
  const cacheKey = token ? JSON.stringify([threadId, sessionId, token]) : undefined;
  if (cacheKey && completedImports.get(bb)?.has(cacheKey)) return true;
  let beforeSeq: string | undefined;
  while (true) {
    const events = await bb.sdk.threads.events.list({
      threadId, types: ["thread/extensionState/updated"],
      order: "desc", limit: "100", beforeSeq,
    });
    if (events.some((row) => row.type === "thread/extensionState/updated" &&
          row.data.kind === IMPORT_COMPLETION &&
          (row.data.payload as { sessionId?: string } | null)?.sessionId === sessionId)) {
      if (cacheKey) {
        let cache = completedImports.get(bb);
        if (!cache) completedImports.set(bb, cache = new Set());
        cache.add(cacheKey);
      }
      return true;
    }
    if (events.length < 100) break;
    beforeSeq = String(events[events.length - 1]!.seq);
  }
  return false;
}

export async function waitForImport(bb: BbPluginApi, threadId: string, sessionId: string, newlyCreated = false, clock: { now(): number; delay(ms: number): Promise<void> } = { now: Date.now, delay }): Promise<void> {
  let observedActive = newlyCreated;
  const deadline = clock.now() + IMPORT_WAIT_MS;
  do {
    if (await importCompleted(bb, threadId, sessionId)) return;
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.status === "starting" || thread.status === "active") observedActive = true;
    if (thread.status === "error" && observedActive) {
      throw new Error("OpenCode history import failed. Open the session again to retry on the same thread.");
    }
    await clock.delay(IMPORT_POLL_MS);
  } while (clock.now() < deadline);
  throw new Error("OpenCode history import is still pending. Open the session again shortly to check or retry on the same thread.");
}

async function openImported(
  bb: BbPluginApi,
  host: ReturnType<BbPluginApi["hosts"]["experimental_client"]>,
  input: ImportRequest,
): Promise<{ threadId: string; created: boolean }> {
  const key = importKey(input.hostId, input.sessionId);
  const active = importInFlight.get(key);
  if (active) return { ...(await active), created: false };
  const operation = openImportedOnce(bb, host, input);
  importInFlight.set(key, operation);
  try {
    return await operation;
  } finally {
    importInFlight.delete(key);
  }
}

async function openImportedOnce(
  bb: BbPluginApi,
  host: ReturnType<BbPluginApi["hosts"]["experimental_client"]>,
  input: ImportRequest,
): Promise<{ threadId: string; created: boolean }> {
  const hosts = await bb.sdk.hosts.list();
  if (!hosts.some((entry) => entry.id === input.hostId)) throw new Error("Selected host is not enrolled");
  const result = await withImportClaim(bb, input.hostId, input.sessionId, () => restoreImportedThread(bb, host, input));
  if (result.waitForCompletion) await waitForImport(bb, result.threadId, input.sessionId, result.created);
  return { threadId: result.threadId, created: result.created };
}

async function withImportClaim<T>(
  bb: BbPluginApi,
  hostId: string,
  sessionId: string,
  run: () => Promise<T>,
): Promise<T> {
  const db = bb.storage.database();
  db.exec(`CREATE TABLE IF NOT EXISTS import_claims (
    host_id TEXT NOT NULL, session_id TEXT NOT NULL, token TEXT NOT NULL,
    started_at INTEGER NOT NULL, PRIMARY KEY (host_id, session_id)
  )`);
  const token = randomUUID();
  const claim = db.prepare(`INSERT INTO import_claims (host_id, session_id, token, started_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(host_id, session_id) DO UPDATE SET token = excluded.token, started_at = excluded.started_at
    WHERE import_claims.started_at < ?`);
  const deadline = Date.now() + IMPORT_CLAIM_WAIT_MS;
  do {
    const now = Date.now();
    if (claim.run(hostId, sessionId, token, now, now - IMPORT_SETTLEMENT_MS).changes) {
      try {
        return await run();
      } finally {
        db.prepare("DELETE FROM import_claims WHERE host_id = ? AND session_id = ? AND token = ?")
          .run(hostId, sessionId, token);
      }
    }
    await delay(IMPORT_CLAIM_POLL_MS);
  } while (Date.now() < deadline);
  throw new Error("The previous import may still be starting. Try opening the session again shortly.");
}

async function restoreImportedThread(
  bb: BbPluginApi,
  host: ReturnType<BbPluginApi["hosts"]["experimental_client"]>,
  input: ImportRequest,
): Promise<{ threadId: string; created: boolean; waitForCompletion: boolean }> {
  const markerKey = importKey(input.hostId, input.sessionId);
  const hint = await bb.storage.kv.get<ImportAttempt>(markerKey);
  if (hint?.threadId && hint.hostId === input.hostId && hint.sessionId === input.sessionId) {
    const sdk = bb.sdk.threads as ImportThreads;
    try {
      const thread = await sdk.get({ threadId: hint.threadId });
      const metadata = parseImportMetadata((await sdk.getPluginMetadata({ threadId: hint.threadId })).openCodeImport);
      if (!metadata || metadata.token !== hint.token || metadata.hostId !== input.hostId || metadata.sessionId !== input.sessionId ||
          thread.providerId !== PROVIDER_ID || (input.parentThreadId && thread.parentThreadId !== input.parentThreadId)) {
        throw new Error("The saved import identity could not be verified; resolve it before retrying.");
      }
      await reopenImport(bb, thread.id, metadata);
      return { threadId: thread.id, created: false, waitForCompletion: true };
    } catch (error) {
      if (!isThreadNotFoundError(error)) throw error;
      await bb.storage.kv.delete(markerKey);
    }
  }
  const discovery = discoveredRoots.get(bb);
  const knownRoot = !hint && !input.parentThreadId &&
    discovery?.hostId === input.hostId && discovery.expiresAt > Date.now() &&
    discovery.sessions.has(input.sessionId);
  const identities = knownRoot ? undefined : await importThreadIdentities(bb, input.hostId);
  const existing = identities?.get(input.sessionId) ?? await findLiveChildBinding(bb, input.hostId, input.sessionId);
  if (existing?.thread.id) {
    if (input.parentThreadId && existing.thread.parentThreadId !== input.parentThreadId) {
      throw new Error("This OpenCode Task is bound to a different BB parent thread.");
    }
    if (existing.metadata) await reopenImport(bb, existing.thread.id, existing.metadata);
    return { threadId: existing.thread.id, created: false, waitForCompletion: !!existing.metadata };
  }
  const snapshot = requireDiscovery(await host.call("sessionSnapshot", {
    sessionId: input.sessionId,
    requireIdleDirectory: true,
  }, { hostId: input.hostId })) as SessionSnapshot;
  if (knownRoot && snapshot.parentID) throw new Error("This session is now a Task. Open it from its parent thread.");
  if (!snapshot.directory?.trim()) throw new Error("OpenCode session has no directory; cannot import it");
  let parent = snapshot.parentID ? identities?.get(snapshot.parentID)?.thread : undefined;
  if (input.parentThreadId) {
    parent = fullThreadFields(await bb.sdk.threads.get({ threadId: input.parentThreadId }));
    const parentSessionId = await resolveSessionId(bb, input.parentThreadId, parent.providerThreadId);
    if (!parentSessionId || snapshot.parentID !== parentSessionId) throw new Error("OpenCode session is not a child of this thread");
  }
  const lastAttempt = await bb.storage.kv.get<ImportAttempt>(markerKey);
  if (lastAttempt && Date.now() - lastAttempt.startedAt < IMPORT_SETTLEMENT_MS) {
    throw new Error("The previous import may still be starting. Try opening the session again shortly.");
  }
  let projectId = parent?.projectId ?? input.projectId;
  if (!projectId && input.createProjectFrom) {
    if (normalizePath(input.createProjectFrom) !== normalizePath(snapshot.directory)) {
      throw new Error("The session directory changed. Refresh the session list before importing.");
    }
    const projects = await loadImportProjects(bb, input.hostId);
    const match = matchImportProject(snapshot.directory, projects);
    if (match.kind === "ambiguous") throw new Error("Multiple projects match this directory. Choose an existing project.");
    if (match.kind === "match") projectId = match.projectId;
    else {
      const path = snapshot.directory;
      const pathApi = /^[a-zA-Z]:[\\/]|^\\\\/.test(path) ? win32 : posix;
      const name = pathApi.basename(pathApi.normalize(path)) || path;
      // BB's local-path project creation is idempotent for a host and path.
      projectId = (await bb.sdk.projects.create({ name, source: { type: "local_path", hostId: input.hostId, path } })).id;
    }
  }
  if (!projectId) throw new Error("Select an existing project.");
  await bb.sdk.projects.get({ projectId });
  const decision = resolveImportEnvironment({
    hostId: input.hostId, currentProjectId: projectId, directory: snapshot.directory,
  });
  const metadata = {
    token: randomUUID(), hostId: input.hostId, sessionId: input.sessionId,
  };
  await bb.storage.kv.set(markerKey, { ...metadata, projectId, startedAt: Date.now() });
  const request = {
    projectId,
    providerId: PROVIDER_ID,
    // Completing a historical child must not start a new model turn in its parent.
    ...(parent?.id ? { parentThreadId: parent.id, parentNotifications: "off" as const } : {}),
    title: snapshot.title?.trim() || `OpenCode session ${input.sessionId}`,
    ...(snapshot.model ? { model: snapshot.model } : {}),
    input: importBootstrapInput,
    environment: decision.environment,
    pluginMetadata: { openCodeImport: metadata },
    pluginSubmission: { pluginId: PROVIDER_ID, data: metadata },
  };
  let thread: Awaited<ReturnType<typeof bb.sdk.threads.spawn>>;
  try {
    thread = await bb.sdk.threads.spawn(request);
  } catch (error) {
    // BB rolls back rejected creates. A transport failure may have committed;
    // keep the marker so a retry first reconciles against persisted metadata.
    const status = (error as { status?: number }).status;
    if (status && status >= 400 && status < 500) await bb.storage.kv.delete(markerKey);
    throw error;
  }
  // The dispatch hook may have saved this already; retain the durable positive
  // identity across restarts even before provisioning begins.
  await bb.storage.kv.set(markerKey, { ...metadata, projectId, threadId: thread.id, startedAt: Date.now() });
  if (input.projectId) {
    await bb.storage.kv.delete(pendingAdoptStorageKey({
      projectId: input.projectId, hostId: input.hostId, opencodeSessionId: input.sessionId,
    })).catch((error) => bb.log.warn(`OpenCode pending import cleanup failed: ${String(error)}`));
  }
  return { threadId: thread.id, created: true, waitForCompletion: true };
}

async function spawnBoundTaskChild(
  bb: BbPluginApi,
  args: {
    projectId: string;
    hostId: string;
    parentThreadId: string;
    environmentId: string | null;
    directory?: string | null;
    sessionId: string;
    title: string | null;
    bindOnly: boolean;
    model?: string | null;
    agent?: string | null;
    reasoningLevel?: BbReasoningLevel | null;
    bindInput?: string;
  },
) {
  armNextAdopt(nextAdopts, {
    projectId: args.projectId,
    hostId: args.hostId,
    opencodeSessionId: args.sessionId,
    bindOnly: args.bindOnly,
    ...(args.agent ? { agent: args.agent } : {}),
  });
  try {
    const thread = await bb.sdk.threads.spawn({
      projectId: args.projectId,
      providerId: PROVIDER_ID,
      parentThreadId: args.parentThreadId,
      title: taskChildThreadTitle(args.title),
      ...(args.model ? { model: args.model } : {}),
      ...(args.reasoningLevel ? { reasoningLevel: args.reasoningLevel } : {}),
      // Native session settings are adoption seeds, not project preferences.
      executionInputSources: {
        providerId: "explicit",
        ...(args.model ? { model: "explicit" as const } : {}),
        ...(args.reasoningLevel ? { reasoningLevel: "explicit" as const } : {}),
      },
      input: taskChildBindInput(args.bindInput),
      environment: args.directory
        ? { type: "host", hostId: args.hostId, workspace: { type: "unmanaged", path: args.directory } }
        : args.environmentId
        ? { type: "reuse", environmentId: args.environmentId }
        : { type: "project-default" },
    });
    return thread.id;
  } catch (error) {
    disarmNextAdopt(nextAdopts, {
      projectId: args.projectId,
      opencodeSessionId: args.sessionId,
    });
    throw error;
  }
}

async function ensureRunningTaskChildThreads(
  bb: BbPluginApi,
  host: ReturnType<BbPluginApi["hosts"]["experimental_client"]>,
): Promise<void> {
  const threads = await listProjectThreads(bb);
  for (const live of listLiveTaskChildren().filter((row) => row.running)) {
    if (!live.parentThreadId) continue;
    if (
      spawningTaskChildren.has(live.childSessionId) ||
      boundThreadForTaskChild(live.childSessionId) ||
      live.boundThreadId
    ) {
      continue;
    }
    const now = Date.now();
    if ((skippedTaskChildrenUntil.get(live.childSessionId) ?? 0) > now) continue;
    const listedParent = threads
      .map((thread) => fullThreadFields(thread))
      .find((thread) => thread.id === live.parentThreadId);
    let parent = listedParent;
    if (!parent) {
      try {
        parent = fullThreadFields(
          await bb.sdk.threads.get({ threadId: live.parentThreadId }),
        );
      } catch (error) {
        skippedTaskChildrenUntil.set(
          live.childSessionId,
          now + (isThreadNotFoundError(error) ? 300_000 : 30_000),
        );
        if (!isThreadNotFoundError(error)) {
          bb.log.warn(
            `OpenCode Task parent lookup failed ${live.parentThreadId}: ${String(error)}`,
          );
        }
        continue;
      }
    }
    if (parent.providerId !== PROVIDER_ID || !parent.id || !parent.projectId) continue;
    const { id: parentThreadId, projectId, environmentId } = parent;
    spawningTaskChildren.add(live.childSessionId);
    try {
      const hostId = await resolveThreadHostId(bb, environmentId);
      if (!hostId) continue;
      await withImportClaim(bb, hostId, live.childSessionId, async () => {
        const existing = await findImportedIdentity(bb, hostId, live.childSessionId);
        if (existing?.thread.id) {
          rememberBoundTaskChild(live.childSessionId, existing.thread.id);
          return;
        }
        const snapshot = (requireDiscovery(await host.call(
          "sessionSnapshot",
          { sessionId: live.childSessionId },
          { hostId },
        ))) as SessionSnapshot;
        const childThreadId = await spawnBoundTaskChild(bb, {
          projectId,
          hostId,
          parentThreadId,
          environmentId,
          sessionId: live.childSessionId,
          title: live.title,
          bindOnly: true,
          model: snapshot.model,
          agent: snapshot.lastUserAgent,
          reasoningLevel: snapshot.reasoningLevel,
          // Stored first message is what hydrate compares; streamed Task input may be partial.
          bindInput: snapshot.firstUserText ?? live.prompt ?? undefined,
        });
        await bb.storage.kv.set(liveBindingKey(hostId, live.childSessionId), childThreadId);
        rememberBoundTaskChild(live.childSessionId, childThreadId);
        bb.log.info(
          `OpenCode bound Task child ${live.childSessionId} -> ${childThreadId} parent=${parent.id}`,
        );
      });
    } catch (error) {
      skippedTaskChildrenUntil.set(live.childSessionId, now + 30_000);
      bb.log.warn(
        `OpenCode Task child bind failed ${live.childSessionId}: ${String(error)}`,
      );
    } finally {
      spawningTaskChildren.delete(live.childSessionId);
    }
  }
}

async function listTaskChildren(
  bb: BbPluginApi,
  host: ReturnType<BbPluginApi["hosts"]["experimental_client"]>,
  threadId: string,
) {
  const parent = fullThreadFields(await bb.sdk.threads.get({ threadId }));
  if (parent.providerId !== PROVIDER_ID) return { children: [] };
  const hostId = await resolveThreadHostId(bb, parent.environmentId);
  const parentSessionId = await resolveSessionId(
    bb,
    threadId,
    parent.providerThreadId,
  );
  if (!hostId || !parentSessionId) return { children: [] };
  const listed = (requireDiscovery(await host.call("listSessions", { parentSessionId, requireAvailable: true }, { hostId }))) as ListedSessions;
  const identities = await importThreadIdentities(bb, hostId);
  const threadBySession = new Map<string, string>();
  for (const [sessionId, identity] of identities) {
    if (identity.thread.id) threadBySession.set(sessionId, identity.thread.id);
  }
  return {
    children: listed.sessions
      .filter((session) => session.parentID === parentSessionId)
      .map((session) => {
        const childThreadId = threadBySession.get(session.id) ?? null;
        return {
          sessionId: session.id,
          title: taskChildThreadTitle(session.title),
          running: session.running,
          threadId: childThreadId,
          openable: Boolean(childThreadId) || !session.running,
        };
      }),
  };
}

async function openTaskChildThread(
  bb: BbPluginApi,
  host: ReturnType<BbPluginApi["hosts"]["experimental_client"]>,
  input: { projectId?: string; parentThreadId: string; sessionId: string },
  supportsImport: boolean,
): Promise<{ threadId: string | null; created: boolean; error: string | null }> {
  try {
    const parent = fullThreadFields(
      await bb.sdk.threads.get({ threadId: input.parentThreadId }),
    );
    if (parent.providerId !== PROVIDER_ID || !parent.projectId) {
      return { threadId: null, created: false, error: "Not an OpenCode thread" };
    }
    const hostId = await resolveThreadHostId(bb, parent.environmentId);
    if (!hostId) {
      return { threadId: null, created: false, error: "No enrolled host" };
    }
    const parentSessionId = await resolveSessionId(bb, input.parentThreadId, parent.providerThreadId);
    if (!parentSessionId) throw new Error("Parent thread is not bound to an OpenCode session");
    const listed = (requireDiscovery(await host.call("listSessions", { parentSessionId, requireAvailable: true }, { hostId }))) as ListedSessions;
    const row = listed.sessions.find((session) => session.id === input.sessionId && session.parentID === parentSessionId);
    if (!row) {
      return { threadId: null, created: false, error: "Unknown OpenCode session" };
    }
    if (row.running) {
      const existing = await withImportClaim(bb, hostId, input.sessionId, () => findImportedIdentity(bb, hostId, input.sessionId));
      if (existing?.thread.id) return { threadId: existing.thread.id, created: false, error: null };
      return {
        threadId: null,
        created: false,
        error: "Cannot open a running OpenCode session",
      };
    }
    if (supportsImport) {
      const result = await openImported(bb, host, {
        projectId: parent.projectId, parentThreadId: input.parentThreadId, hostId, sessionId: input.sessionId,
      });
      return { ...result, error: null };
    }
    return await withImportClaim(bb, hostId, input.sessionId, async () => {
      const existing = await findImportedIdentity(bb, hostId, input.sessionId);
      if (existing?.thread.id) return { threadId: existing.thread.id, created: false, error: null };
      const snapshot = (requireDiscovery(await host.call(
        "sessionSnapshot",
        { sessionId: input.sessionId, requireIdleDirectory: true },
        { hostId },
      ))) as SessionSnapshot;
      if (!snapshot.directory?.trim()) throw new Error("OpenCode session has no directory; cannot import it");
      const threadId = await spawnBoundTaskChild(bb, {
        projectId: parent.projectId!,
        hostId,
        parentThreadId: input.parentThreadId,
        environmentId: null,
        sessionId: input.sessionId,
        title: snapshot.title,
        bindOnly: true,
        model: snapshot.model,
        agent: snapshot.lastUserAgent,
        reasoningLevel: snapshot.reasoningLevel,
        bindInput: snapshot.firstUserText ?? undefined,
        directory: snapshot.directory,
      });
      await bb.storage.kv.set(liveBindingKey(hostId, input.sessionId), threadId);
      return { threadId, created: true, error: null };
    });
  } catch (error) {
    return {
      threadId: null,
      created: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function resolveThreadHostId(bb: BbPluginApi, environmentId: string | null): Promise<string | undefined> {
  if (!environmentId) return undefined;
  const environment = await bb.sdk.environments.get({ environmentId });
  const hostId = environment.hostId;
  if (!hostId) return undefined;
  return (await bb.sdk.hosts.list()).some((host) => host.id === hostId) ? hostId : undefined;
}

async function resolveHostId(
  bb: BbPluginApi,
  environmentId: string | null,
): Promise<string | undefined> {
  if (environmentId) {
    try {
      const environment = await bb.sdk.environments.get({
        environmentId,
      });
      if (environment.hostId) return environment.hostId;
    } catch {
      /* fall through */
    }
  }
  return firstHostId(bb);
}

async function loadComposerChrome(
  bb: BbPluginApi,
  host: ReturnType<BbPluginApi["hosts"]["experimental_client"]>,
  args: {
    threadId: string | null;
    projectId: string | null;
    defaultAgent: string;
  },
) {
  const hidden = {
    providerId: null as string | null,
    status: "hidden" as const,
    agent: "",
    options: [] as Array<{ name: string; description: string | null }>,
    error: null as string | null,
  };
  try {
    let threadProviderId: string | null = null;
    let environmentId: string | null = null;
    let lastUserAgent: string | undefined;
    let directory: string | undefined;
    if (args.threadId) {
      const thread = threadFields(await bb.sdk.threads.get({ threadId: args.threadId }));
      threadProviderId = thread.providerId;
      environmentId = thread.environmentId;
      const hostId = await resolveHostId(bb, environmentId);
      const sessionId = await resolveSessionId(
        bb,
        args.threadId,
        thread.providerThreadId,
      );
      if (hostId && sessionId) {
        const snapshot = (requireDiscovery(await host.call(
          "sessionSnapshot",
          { sessionId },
          { hostId },
        ))) as { lastUserAgent: string | null; directory: string | null };
        lastUserAgent = snapshot.lastUserAgent ?? undefined;
        directory = snapshot.directory ?? undefined;
      }
    }
    let projectDefaultProviderId: string | null = null;
    if (!threadProviderId && args.projectId) {
      try {
        const defaults = await bb.sdk.projects.defaultExecutionOptions({
          projectId: args.projectId,
        });
        projectDefaultProviderId = defaults?.providerId ?? null;
      } catch {
        projectDefaultProviderId = null;
      }
    }
    const providerId = resolveComposerProvider({
      threadProviderId,
      projectDefaultProviderId,
      composeKind: args.threadId ? "thread" : "new-thread",
    });
    if (providerId !== PROVIDER_ID) {
      // New-thread can already be on OpenCode via the live model chip while
      // the project default is not. Keep providerId honest so Pi composers
      // stay hidden; attach live primaries so a visible OpenCode picker is
      // not the hardcoded fallback.
      if (args.threadId) return { ...hidden, providerId };
      const hostId = await resolveHostId(bb, environmentId);
      const listed = hostId
        ? await loadAgents(host, hostId).catch(() => [] as OpenCodeAgent[])
        : [];
      return {
        ...hidden,
        providerId,
        options: pickerOptionsFromAgents(listed),
      };
    }
    const hostId = await resolveHostId(bb, environmentId);
    const listed = hostId
      ? await loadAgents(host, hostId, directory).catch(() => fallbackSelectableAgents())
      : fallbackSelectableAgents();
    const agents =
      listSelectablePrimaries(listed).length > 0
        ? listed
        : fallbackSelectableAgents();
    const hydrated = hydratePickerAgent({
      lastUserAgent: pickerHydrationAgent({
        lastUserAgent,
        isNewThread: !args.threadId,
        defaultAgent: args.defaultAgent,
      }),
      agents,
    });
    const options = pickerOptionsFromAgents(agents);
    if (hydrated.status === "unknown") {
      return {
        providerId,
        status: "unknown" as const,
        agent: hydrated.agent,
        options,
        error: `Unknown OpenCode agent: ${hydrated.agent}. Pick a listed agent before sending.`,
      };
    }
    return {
      providerId,
      status: hydrated.status,
      agent: hydrated.agent,
      options,
      error: null,
    };
  } catch (error) {
    return {
      ...hidden,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function fallbackSelectableAgents(): OpenCodeAgent[] {
  return [
    { name: "build", mode: "primary", description: "Default OpenCode primary" },
    { name: "plan", mode: "primary", description: "Planning primary" },
    { name: "orchestrator", mode: "primary", description: "Orchestrator primary" },
  ];
}

async function loadAgents(
  host: ReturnType<BbPluginApi["hosts"]["experimental_client"]>,
  hostId: string,
  directory?: string,
): Promise<OpenCodeAgent[]> {
  const listed = (await host.call("listAgents", { directory }, { hostId })) as {
    agents: Array<{
      name: string;
      mode: string | null;
      hidden: boolean;
      description: string | null;
      model?: string | null;
      variant?: string | null;
    }>;
  };
  return listed.agents.map((agent) => ({
    name: agent.name,
    mode: agent.mode ?? undefined,
    hidden: agent.hidden,
    description: agent.description ?? undefined,
    model: agent.model ?? undefined,
    variant: agent.variant ?? undefined,
  }));
}

const syncingAgentThreads = new Set<string>();

/**
 * Switching a thread to another agent loads that agent's model and reasoning,
 * like OpenCode's and OpenChamber's pickers. Re-stamping the same agent (the
 * composer does it on every mount) leaves a manual model pick alone.
 */
async function syncOnAgentSwitch(
  bb: BbPluginApi,
  host: ReturnType<BbPluginApi["hosts"]["experimental_client"]>,
  args: { threadId: string; agent: string },
): Promise<void> {
  try {
    const thread = fullThreadFields(
      await bb.sdk.threads.get({ threadId: args.threadId }),
    );
    if (thread.providerId !== PROVIDER_ID) return;
    const hostId = await resolveHostId(bb, thread.environmentId);
    const sessionId = await resolveSessionId(
      bb,
      args.threadId,
      thread.providerThreadId,
    );
    if (!hostId || !sessionId) return;
    const snapshot = (requireDiscovery(await host.call(
      "sessionSnapshot",
      { sessionId },
      { hostId },
    ))) as { lastUserAgent: string | null };
    if (snapshot.lastUserAgent === args.agent) return;
    await syncThreadToAgent(bb, host, args);
  } catch (error) {
    bb.log.warn(`agent.switch failed thread=${args.threadId}: ${String(error)}`);
  }
}

/**
 * A thread running a helper agent with its own model shows and keeps that
 * model and reasoning level in BB, so the composer matches what OpenCode runs
 * and follow-up turns send the agent's settings instead of the thread's.
 */
async function syncThreadToAgent(
  bb: BbPluginApi,
  host: ReturnType<BbPluginApi["hosts"]["experimental_client"]>,
  args: { threadId: string; agent: string },
): Promise<void> {
  if (syncingAgentThreads.has(args.threadId)) return;
  syncingAgentThreads.add(args.threadId);
  try {
    const thread = fullThreadFields(
      await bb.sdk.threads.get({ threadId: args.threadId }),
    );
    const hostId = await resolveHostId(bb, thread.environmentId);
    if (!hostId) return;
    const match = (await loadAgents(host, hostId)).find(
      (agent) => agent.name === args.agent,
    );
    if (match?.mode !== "subagent" || !match.model) return;
    const reasoningLevel = bbReasoningLevelForVariant(match.variant);
    if (
      thread.model === match.model &&
      (!reasoningLevel || thread.reasoningLevel === reasoningLevel)
    ) {
      return;
    }
    await bb.sdk.threads.update({
      threadId: args.threadId,
      model: match.model,
      ...(reasoningLevel ? { reasoningLevel } : {}),
    });
    bb.log.info(
      `agent.sync thread=${args.threadId} agent=${args.agent} model=${match.model} reasoning=${reasoningLevel ?? "-"}`,
    );
  } catch (error) {
    bb.log.warn(`agent.sync failed thread=${args.threadId}: ${String(error)}`);
  } finally {
    syncingAgentThreads.delete(args.threadId);
  }
}

const REVERT_THREAD_SETTLE_TIMEOUT_MS = 15_000;
const REVERT_THREAD_SETTLE_POLL_MS = 100;
const REVERT_PROJECTION_KEY_PREFIX = "revert-projection:";

function revertProjectionKey(threadId: string): string {
  return `${REVERT_PROJECTION_KEY_PREFIX}${threadId}`;
}

async function readRevertProjection(
  bb: BbPluginApi,
  threadId: string,
): Promise<RevertProjectionState> {
  const stored = await bb.storage.kv.get<Partial<RevertProjectionState>>(
    revertProjectionKey(threadId),
  );
  return {
    committedRowIds: Array.isArray(stored?.committedRowIds)
      ? stored.committedRowIds.filter(
          (value): value is string => typeof value === "string" && value.length > 0,
        )
      : [],
    stagedRowIds: Array.isArray(stored?.stagedRowIds)
      ? stored.stagedRowIds.filter(
          (value): value is string => typeof value === "string" && value.length > 0,
        )
      : [],
  };
}

async function writeRevertProjection(
  bb: BbPluginApi,
  threadId: string,
  state: RevertProjectionState,
): Promise<void> {
  if (hiddenRevertRowIds(state).length === 0) {
    await bb.storage.kv.delete(revertProjectionKey(threadId));
    return;
  }
  await bb.storage.kv.set(revertProjectionKey(threadId), state);
}

async function timelineRowsHiddenFromMessage(
  bb: BbPluginApi,
  threadId: string,
  messageId: string | undefined,
): Promise<string[]> {
  if (!messageId) return [];
  const timeline = (await bb.sdk.threads.timeline({ threadId })) as {
    rows?: RevertTimelineRow[];
  };
  return rowIdsHiddenByRevert(timeline.rows ?? [], messageId);
}

async function revertCheckpointForMessage(
  bb: BbPluginApi,
  threadId: string,
  messageId: string,
): Promise<string | undefined> {
  const timeline = await bb.sdk.threads.timeline({ threadId });
  const turnId = revertTurnIdForMessage(timeline.rows, messageId);
  if (!turnId) return undefined;
  let afterSeq: string | undefined;
  while (true) {
    const boundaries = await bb.sdk.threads.events.list({
      threadId,
      types: ["turn/completed"],
      order: "asc",
      limit: "100",
      ...(afterSeq ? { afterSeq } : {}),
    });
    const checkpoint = resolveRevertCheckpointId({
      rows: timeline.rows,
      messageId,
      boundaries,
    });
    if (checkpoint) return checkpoint;
    if (
      boundaries.some(
        (event) =>
          event.type === "turn/completed" &&
          event.scope.kind === "turn" &&
          event.scope.turnId === turnId,
      )
    ) {
      return undefined;
    }
    const last = boundaries.at(-1);
    if (!last || boundaries.length < 100) return undefined;
    afterSeq = String(last.seq);
  }
}

async function waitForThreadRevertQuiescence(
  bb: BbPluginApi,
  threadId: string,
): Promise<void> {
  let thread = fullThreadFields(await bb.sdk.threads.get({ threadId }));
  if (thread.status !== "idle" && thread.status !== "error") {
    // OpenCode abort settles the provider first. BB stop then closes any
    // pending interaction/turn and releases the bridge without fabricating a
    // replacement prompt; the next send resumes this same provider session.
    await bb.sdk.threads.stop({ threadId });
  }
  const deadline = Date.now() + REVERT_THREAD_SETTLE_TIMEOUT_MS;
  while (true) {
    thread = fullThreadFields(await bb.sdk.threads.get({ threadId }));
    if (thread.status === "idle" || thread.status === "error") return;
    if (Date.now() >= deadline) {
      throw new Error("BB thread did not settle before revert");
    }
    await new Promise((resolve) =>
      setTimeout(resolve, REVERT_THREAD_SETTLE_POLL_MS),
    );
  }
}

async function revertThread(
  bb: BbPluginApi,
  host: ReturnType<BbPluginApi["hosts"]["experimental_client"]>,
  threadId: string,
  kind: "revert" | "unrevert" | "revertCommit",
  target?: {
    messageID?: string;
    bbMessageId?: string;
    role?: "user" | "assistant";
    text?: string;
  },
): Promise<{ ok: boolean; error: string | null }> {
  try {
    const thread = threadFields(await bb.sdk.threads.get({ threadId }));
    if (thread.providerId !== PROVIDER_ID) {
      return { ok: false, error: null };
    }
    const hostId = await resolveHostId(bb, thread.environmentId);
    const sessionId = await resolveSessionId(
      bb,
      threadId,
      thread.providerThreadId,
    );
    if (!hostId || !sessionId) {
      return { ok: false, error: "Thread is not bound to an OpenCode session" };
    }
    const settled = (await host.call(
      "settleSession",
      { sessionId },
      { hostId },
    )) as { ok: boolean; error: string | null };
    if (!settled.ok) {
      return {
        ok: false,
        error: settled.error ?? "OpenCode session did not settle",
      };
    }
    await waitForThreadRevertQuiescence(bb, threadId);
    const providerMessageID =
      kind === "revert" && target?.bbMessageId !== undefined
        ? await revertCheckpointForMessage(bb, threadId, target.bbMessageId)
        : target?.messageID;
    if (
      kind === "revert" &&
      target?.bbMessageId !== undefined &&
      !providerMessageID
    ) {
      return { ok: false, error: "Can't revert this older message" };
    }
    const hiddenByThisRevert =
      kind === "revert"
        ? await timelineRowsHiddenFromMessage(bb, threadId, target?.bbMessageId)
        : [];
    if (
      kind === "revert" &&
      target?.bbMessageId &&
      hiddenByThisRevert.length === 0
    ) {
      return { ok: false, error: "Could not locate that BB message" };
    }

    if (kind === "revert") {
      const result = (await host.call(
        "revert",
        {
          sessionId,
          messageID: providerMessageID,
          role: target?.role,
          text: target?.text,
        },
        { hostId },
      )) as { ok: boolean; error: string | null };
      if (!result.ok) {
        return {
          ok: false,
          error: result.error ?? "Could not match that message",
        };
      }
    } else if (kind === "unrevert") {
      const result = (await host.call(
        "unrevert",
        { sessionId },
        { hostId },
      )) as { ok: boolean; error: string | null };
      if (!result.ok) {
        return { ok: false, error: result.error ?? "nothing to redo" };
      }
    } else {
      const result = (await host.call(
        "revertCommit",
        { sessionId },
        { hostId },
      )) as { ok: boolean; error: string | null };
      if (!result.ok) {
        return {
          ok: false,
          error: result.error ?? "Could not commit the staged revert",
        };
      }
    }

    const projection = await readRevertProjection(bb, threadId);
    await writeRevertProjection(
      bb,
      threadId,
      kind === "revert"
        ? stageRevertProjection(projection, hiddenByThisRevert)
        : kind === "unrevert"
          ? undoRevertProjection(projection)
          : commitRevertProjection(projection),
    );
    bb.realtime.publish(OPENCODE_REVERT_CHANNEL, { threadId });
    return { ok: true, error: null };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
