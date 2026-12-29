import {
  BRIDGE_INBOUND_REQUEST_METHODS,
  BRIDGE_JSON_RPC_ERRORS,
  BRIDGE_NOTIFICATION_METHODS,
  BRIDGE_REQUEST_METHODS,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V3,
  THREAD_DELTA_NOTIFICATION_METHOD,
  experimental_defineProviderBridge,
  initializeParamsSchema,
  modelListParamsSchema,
  skillsConfigureParamsSchema,
  threadForkParamsSchema,
  threadResumeParamsSchema,
  threadStartParamsSchema,
  threadNameSetParamsSchema,
  threadStopParamsSchema,
  turnStartParamsSchema,
  turnSteerParamsSchema,
} from "@get-bb/plugin-sdk/provider-bridge";
import type { PromptInput, ProviderErrorInfo } from "@get-bb/plugin-sdk/provider-bridge";
import { createSdkClient, isMissingSession, isRejectedSessionRequest, OPENCODE_SETUP_MS, type OpenCodeClient, type OpenCodeSession } from "./client.js";
import { debugLog, recentDebugLog, resetDebugLogForTests } from "./debug-log.js";
import { OrderedEventPump } from "./event-pump.js";
import { parseRecoveryTimeout, readRecoveryTimeout, RecoveryTimeout, writeRecoveryTimeout } from "./recovery-timeout.js";
import { readCompleteHistory } from "./history-pages.js";
import { classifyNativeSteerAdmission } from "./native-steer-admission.js";
import {
  defaultOpenCodeRootTitle,
  firstVisibleUserText,
  greetingSessionTitle,
  shouldPublishOpenCodeTitle,
} from "./session-title.js";
import { taskChildPrompt, taskChildSessionId, taskDelegationLabel } from "./task-child.js";
import { noteLiveTaskChild } from "./task-live.js";
import {
  coerceModelRef,
  configDefaultModelId,
  lastModelIdFromMessages,
  lastVariantFromMessages,
  listPickerModels,
} from "./catalog.js";
import {
  isCompactRequest,
  isCompactionSkipError,
  isOpenCodeCompactCommand,
} from "./compaction.js";
import { splitModelRef, stripSubagentPrefix } from "./task-thread.js";
import {
  parseOpenCodeTodos,
  todoPlanDeltas,
  todoSnapshotKey,
} from "./todos.js";
import {
  describeSessionError,
  readSessionStatus,
  retryFromPart,
  retryKey,
} from "./session-status.js";
import {
  nextUncardedWriteStreak,
  runningFileToolName,
} from "./uncarded-write.js";
import {
  assistantsAfterLastUser,
  completedTurnBoundary,
  filterMessagesByRevertPoint,
  firstUserText,
  hydrateDeltas,
  lastAssistantSettled,
  lastUserMessageId,
  revertMessageIdOf,
  type HydrateMessage,
} from "./hydrate.js";
import {
  closeOpenedItems,
  closeText,
  createMapDeltaState,
  mapPartDelta,
  mapSessionNextEvent,
  openCommandItem,
  outputWatermarks,
  resolveAgentTextChannel,
  restoreOutputWatermarks,
  sealOpenTextChannel,
  tallyUnknown,
  type MapDeltaState,
  type OutputWatermark,
  type ThreadDelta,
} from "./map-delta.js";
import {
  decisionToReply,
  isPermissionAskEvent,
  mapPermissionAsk,
  shouldAutoApprove,
  shouldShowCard,
  unwrapPermissionAsk,
} from "./permissions/map.js";
import {
  rememberModelWindows,
  usageDeltasFromMessages,
} from "./usage.js";
import {
  answersForOpenCode,
  isQuestionAskEvent,
  isQuestionToolName,
  toUserQuestionPayload,
  unwrapQuestionAsk,
  type BbUserQuestionPayload,
} from "./questions.js";
import { attachOrSpawn, isAbortTimeout } from "./process.js";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomicJson } from "./recovery-storage.js";
import { correlatedTerminal, deliveryIndex, hasLaterInput, nativeRecoveryExhausted, retryableTerminalError, terminalOutcome } from "./recovery-evidence.js";
import { interruptionReason, type InterruptionReason } from "./v2-map.js";
import { buildPrompt } from "./prompt-builder.js";
import { formatSkillAppendix, type SkillConfigureRoot } from "./skill-appendix.js";
import {
  firstTextPart,
  hasNonTextParts,
  matchListedCommand,
  parseLeadingSlash,
} from "./slash-command.js";
import {
  defaultReasoningEffortFor,
  openCodeVariantFor,
  reasoningLevelOf,
  supportedReasoningEffortsForModel,
} from "./reasoning.js";
import {
  resolvePermissionAttach,
} from "./permissions/target.js";
import {
  clearLivePermissionModes,
  readLivePermissionMode,
} from "./permission-mode-live.js";
import {
  resolveContinueAgent,
  type OpenCodeAgent,
} from "./selectable-primaries.js";
import {
  isVersionInWindow,
  SERVER_VERSION_MIN,
  versionSkewMessage,
} from "./identity.js";
import { acquireStartGuard, exclusiveKind, releaseStartGuard } from "./hold.js";
import {
  providerInstallationRun,
  providerInstallationStatus,
} from "./update.js";

type JsonRpcId = string | number;

const PROMPT_HISTORY_LIMIT = 100;
/** SSE is authoritative; polling only reconciles a bounded recent tail. */
const RECONCILE_HISTORY_LIMIT = 150;
const TITLE_HISTORY_LIMIT = 50;

export interface BridgeDeps {
  acquire(url: string): OpenCodeClient;
  attach(dataDir: string): Promise<{ url: string; pid: number; port: number }>;
  write(message: Record<string, unknown>): void;
  now?: () => number;
  getRecoveryTimeoutSeconds?: () => number | null;
  dataDir?: string;
}

interface ChildWork {
  parentItemId: string;
  mapState: MapDeltaState;
  turnOpened: boolean;
}

interface SteerRestart {
  phase: "persisting" | "aborting" | "replaying" | "running";
  idleSeen: boolean;
  lastError?: {
    status: "failed" | "interrupted";
    message: string;
    phase: SteerRestart["phase"];
  };
}

interface PendingPrompt {
  body: Record<string, unknown>;
  clientRequestId?: string;
}

type PendingResponse =
  | { kind: "question-answer"; answers: string[][]; state: ResponseState }
  | { kind: "permission"; reply: "once" | "always" | "reject"; state: ResponseState };

type ResponseState = "queued" | "checking" | "sending" | "uncertain";

interface PendingInteraction {
  requestId: string;
  sessionId: string;
  threadId: string;
  status: "pending" | "settled";
  response?: PendingResponse;
}

interface PendingQuestion extends PendingInteraction {
  payload: BbUserQuestionPayload;
}

interface SlashCommandState {
  previousMessageId?: string;
  emptyHistory: boolean;
  accepted: boolean;
  messageId?: string;
}

interface LiveTurn {
  threadId: string;
  sessionId: string;
  clientRequestId?: string;
  expectedBbTurnId?: string;
  promptIssued: boolean;
  promptAccepted?: boolean;
  /** The initial write began or may have begun before a bridge restart. */
  initialDispatchStarted?: boolean;
  initialPromptInFlight?: boolean;
  /** This turn was newly created for this prompt, not an observed session. */
  localOpening?: boolean;
  compactDispatched?: boolean;
  mapState: MapDeltaState;
  textBuffers: Map<string, string>;
  /** Text first observed in a V2 history snapshot before its live stream catches up. */
  historyTextAhead?: Map<string, { snapshot: string; received: string }>;
  historyTextCandidates?: Set<string>;
  streamTextSeen?: Set<string>;
  streamTextStarted?: Set<string>;
  parentBoundaryEmitted: boolean;
  liveChildIds: Set<string>;
  /** Children created on this uninterrupted, accepted turn, not historical listings. */
  stopEligibleChildIds: Set<string>;
  childWork: Map<string, ChildWork>;
  pendingPrompts: PendingPrompt[];
  compacting?: boolean;
  compactItemOpen?: boolean;
  handoffBlocked?: boolean;
  ambiguousPrompt?: PendingPrompt;
  /** Native corrections are serialized until their admission is known. */
  pendingNativeSteers?: PendingPrompt[];
  uncertainNativeSteer?: PendingPrompt;
  dispatchingNativeSteers?: boolean;
  checkingNativeSteer?: boolean;
  admittedNativeSteers?: Set<string>;
  /** IDs of writes whose admission must be verified after a bridge restart. */
  restartSteers?: Map<string, { clientRequestId?: string; admitted: boolean }>;
  restoredSteers?: boolean;
  restoredOutput?: OutputWatermark[];
  restoringPlugin?: boolean;
  restoredInteractionSafe?: boolean;
  restoredPermissionUncertain?: boolean;
  restoredQuestionUncertain?: boolean;
  restoredOwnershipUncertain?: boolean;
  responseWriteUncertain?: boolean;
  restoredInteractions?: Set<string>;
  restartAmbiguousWrite?: boolean;
  restoredAmbiguousWrite?: boolean;
  restoredChildrenUncertain?: boolean;
  dispatchingQueued?: boolean;
  /** Includes opening and health checks, before the actual write starts. */
  steerWrites?: number;
  inputVersion?: number;
  steerWritesInFlight?: number;
  steerWaitingForOpening?: number;
  queuedIdleSeen?: boolean;
  retryWarned: Set<string>;
  userMessageIds: Set<string>;
  bindOnly?: boolean;
  /** The user message for the prompt currently owned by this BB turn. */
  pollUserMessageId?: string;
  /** The first prompt of this BB turn; the turn's revert checkpoint. */
  turnUserMessageId?: string;
  settling?: boolean;
  idleSeen?: boolean;
  ambiguousInitialPrompt?: boolean;
  slashCommand?: SlashCommandState;
  recoverMissedIdle?: boolean;
  /** The current execution needs evidence beyond an idle/status observation. */
  recovering?: boolean;
  recoveryAttempt?: boolean;
  recoveryNotified?: boolean;
  recoveryUncertain?: boolean;
  /** Correlation of positively confirmed running work to this connection. */
  stopRecoveryEvidence?: { epoch: number; inputId: string };
  stopOwnershipUncertain?: boolean;
  recoveryWarned?: boolean;
  recoveryTimer?: ReturnType<typeof setTimeout>;
  stopEvidenceRevision?: number;
  terminalEventId?: string;
  unknownInterruption?: boolean;
  interruptionReason?: InterruptionReason;
  recoveryPermissionsKnown?: boolean;
  recoveryQuestionsKnown?: boolean;
  recoverySince?: number;
  stopping?: boolean;
  steerRestart?: SteerRestart;
  startGuard?: string;
}

interface BoundSession {
  threadId: string;
  sessionId: string;
  cwd: string;
  bindOnly?: boolean;
  bindSeedPending?: boolean;
  /** Task child prompt BB shows as the spawn bubble; hydrate must not echo it. */
  seededPrompt?: string;
  permissionMode?: string;
  instructions?: string;
  disallowedTools: string[];
  lastSnapshot?: unknown;
  /** BB 0.52 does not label retry dispatches at the bridge boundary. */
  retryGuard?: { inputId: string; markerId: string };
  retryGuardUnknown?: boolean;
  recoveryRecordInvalid?: boolean;
  /** Reattachment cannot identify whether the next input is an automatic retry. */
  verifyReattachedInput?: boolean;
  /** Serialize verification and opening so two requests cannot claim one guard. */
  verifyingTurnStart?: boolean;
  cancelVerifyingStart?: boolean;
}

const sessions = new Map<string, BoundSession>();
const sessionToThread = new Map<string, string>();
const liveTurns = new Map<string, LiveTurn>();
/** BB does not include its turn ID in turn/start. Remember IDs observed on
 * steer so a late correction cannot be applied to a different local turn. */
const retiredBbTurnIds = new Map<string, Set<string>>();
const expiredRecoverySessions = new Set<string>();
const expiredRecoveryRecords = new Map<string, RecoveryRecord>();
const expiredTerminalEvents = new Map<string, Set<string>>();
/** An unconfirmed Stop owns its original prompt, not any later session work. */
interface UnconfirmedStop { threadId: string; inputId?: string; ambiguousWrite: boolean; initialPromptInFlight?: boolean; checking?: boolean }
const unconfirmedStops = new Map<string, UnconfirmedStop>();

interface RecoveryRecord {
  version: 1;
  threadId: string;
  sessionId: string;
  state: "active" | "stopped" | "expired" | "verified";
  clientRequestId?: string;
  inputId?: string;
  expectedBbTurnId?: string;
  steers?: Array<{ inputId: string; clientRequestId?: string; admitted: boolean }>;
  since?: number;
  ambiguousWrite?: boolean;
  observed?: boolean;
  accepted?: boolean;
  hasChildren?: boolean;
  retiredTerminals?: string[];
  output?: OutputWatermark[];
  interactions?: string[];
  interruption?: { unknown: boolean; eventId?: string; reason?: InterruptionReason };
}

function restoreLiveOutput(live: LiveTurn, messages: readonly HydrateMessage[]): boolean {
  if (!live.restoredOutput?.length) return true;
  if (!restoreOutputWatermarks(live.mapState, live.restoredOutput, messages)) return false;
  live.restoredOutput = undefined;
  return true;
}

function recoveryRecordPath(threadId: string): string {
  return join(dataDir, "turn-recovery", `${createHash("sha256").update(threadId).digest("hex")}.json`);
}

function writeRecoveryRecord(record: RecoveryRecord): boolean {
  if (!recoveryStorageEnabled) return true;
  return Boolean(dataDir) && writeAtomicJson(recoveryRecordPath(record.threadId), record);
}

function persistLiveRecovery(live: LiveTurn): boolean {
  // Async writes can settle after Stop, expiry, or replacement of this turn.
  if (liveTurns.get(live.threadId) !== live || live.stopping || live.parentBoundaryEmitted ||
      unconfirmedStops.has(live.sessionId) || expiredRecoverySessions.has(live.sessionId)) return false;
  const steers = [...(live.restartSteers ?? new Map())].map(([inputId, value]) => ({ inputId, ...value }));
  const output = live.restoredOutput?.length ? live.restoredOutput : outputWatermarks(live.mapState);
  const interactions = [...pendingQuestion, ...pendingPermission]
    .filter(([, pending]) => pending.threadId === live.threadId && pending.status === "pending")
    .map(([id]) => id);
  for (const id of live.restoredInteractions ?? []) if (!interactions.includes(id)) interactions.push(id);
  return writeRecoveryRecord({
    version: 1, threadId: live.threadId, sessionId: live.sessionId, state: "active",
    ...(live.clientRequestId ? { clientRequestId: live.clientRequestId } : {}),
    ...(live.bindOnly && !live.promptIssued ? { observed: true } : {}),
    ...(live.promptAccepted ? { accepted: true } : {}),
    ...(live.liveChildIds.size || live.restoredChildrenUncertain ? { hasChildren: true } : {}),
    ...(live.turnUserMessageId ? { inputId: live.turnUserMessageId } : {}),
    ...(live.expectedBbTurnId ? { expectedBbTurnId: live.expectedBbTurnId } : {}),
    ...(steers.length ? { steers } : {}),
    ...(live.restartAmbiguousWrite || live.responseWriteUncertain ? { ambiguousWrite: true } : {}),
    ...(live.recoverySince !== undefined ? { since: live.recoverySince } : {}),
    ...(expiredTerminalEvents.get(live.sessionId)?.size ? { retiredTerminals: [...expiredTerminalEvents.get(live.sessionId)!] } : {}),
    ...(live.unknownInterruption || live.interruptionReason ? { interruption: {
      unknown: Boolean(live.unknownInterruption), ...(live.terminalEventId ? { eventId: live.terminalEventId } : {}),
      ...(live.interruptionReason ? { reason: live.interruptionReason } : {}),
    } } : {}),
    ...(output.length ? { output } : {}),
    ...(interactions.length ? { interactions } : {}),
  });
}

function retireRecoveryRecord(threadId: string): void {
  if (!recoveryStorageEnabled || !dataDir) return;
  try { unlinkSync(recoveryRecordPath(threadId)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") debugLog("turn-recovery record=retire-failed");
  }
}

/** A stale active snapshot must never undo a Stop or expiry. */
function persistTerminalRecovery(record: RecoveryRecord): void {
  if (writeRecoveryRecord(record)) return;
  // If an atomic replacement fails, invalidate the old snapshot when possible;
  // invalid records deliberately fail closed during reattachment.
  try { writeFileSync(recoveryRecordPath(record.threadId), "", { flag: "w" }); }
  catch { debugLog("turn-recovery record=terminal-persist-failed"); }
}

function restoreRecoveryRecord(session: BoundSession): RecoveryRecord | undefined {
  if (!recoveryStorageEnabled || !dataDir) return undefined;
  try {
    const raw = JSON.parse(readFileSync(recoveryRecordPath(session.threadId), "utf8")) as Record<string, unknown>;
    const optionalString = (value: unknown) => value === undefined || (typeof value === "string" && value.length > 0);
    const validSteers = raw.steers === undefined || (Array.isArray(raw.steers) && raw.steers.every((value: unknown) => {
      if (!value || typeof value !== "object") return false;
      const steer = value as Record<string, unknown>;
      return typeof steer.inputId === "string" && steer.inputId.startsWith("msg_") && optionalString(steer.clientRequestId) && typeof steer.admitted === "boolean";
    }));
    const validOutput = raw.output === undefined || (Array.isArray(raw.output) && raw.output.every((value: unknown) => {
      if (!value || typeof value !== "object") return false;
      const output = value as Record<string, unknown>;
      return typeof output.partId === "string" && typeof output.channel === "string" && /^assistant:\d+$/.test(output.channel) &&
        Number.isSafeInteger(output.length) && Number(output.length) >= 0 && typeof output.closed === "boolean";
    }));
    const validInteractions = raw.interactions === undefined || (Array.isArray(raw.interactions) && raw.interactions.every((value: unknown) =>
      typeof value === "string" && (value.startsWith("oc-q-") || value.startsWith("oc-perm-"))));
    const validRetiredTerminals = raw.retiredTerminals === undefined || (Array.isArray(raw.retiredTerminals) &&
      raw.retiredTerminals.every((value: unknown) => typeof value === "string" && value.startsWith("evt_")));
    const interruption = raw.interruption as Record<string, unknown> | undefined;
    const validInterruption = interruption === undefined || (interruption && typeof interruption === "object" &&
      (interruption.unknown === true || (interruption.unknown === false && interruptionReason(interruption.reason))) &&
      (interruption.eventId === undefined || (typeof interruption.eventId === "string" && interruption.eventId.startsWith("evt_"))));
    if (raw.version !== 1 || raw.threadId !== session.threadId || raw.sessionId !== session.sessionId ||
        typeof raw.state !== "string" || !["active", "stopped", "expired", "verified"].includes(raw.state) || !optionalString(raw.clientRequestId) ||
        !optionalString(raw.expectedBbTurnId) || !optionalString(raw.inputId) ||
        (raw.inputId !== undefined && !(raw.inputId as string).startsWith("msg_")) || !validSteers || !validOutput || !validInteractions || !validInterruption || !validRetiredTerminals ||
        (raw.since !== undefined && (typeof raw.since !== "number" || !Number.isFinite(raw.since) || raw.since < 0)) ||
        (raw.ambiguousWrite !== undefined && typeof raw.ambiguousWrite !== "boolean") ||
        (raw.observed !== undefined && raw.observed !== true) || (raw.accepted !== undefined && raw.accepted !== true) ||
        (raw.hasChildren !== undefined && raw.hasChildren !== true)) throw new Error("invalid recovery record");
    return raw as unknown as RecoveryRecord;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      session.recoveryRecordInvalid = true;
      session.retryGuardUnknown = true;
    }
    return undefined;
  }
}

/** A background Task child whose delegation row is still open in BB. */
interface BackgroundChild {
  threadId: string;
  parentSessionId: string;
  parentItemId: string;
  label: string;
}

/**
 * Turn-independent registry for background Task children: they outlive the
 * spawning turn, and the real delegation close fires on child idle, which can
 * be long after the parent turn dropped its LiveTurn.
 */
const backgroundChildren = new Map<string, BackgroundChild>();
const pendingChildTerminals = new Map<string, unknown>();
// Idle and uncorrelated errors during recovery are not child outcomes.
const recoveringChildren = new Set<string>();

function dropLiveTurn(threadId: string, retire = true): void {
  const live = liveTurns.get(threadId);
  if (live && retire && !unconfirmedStops.has(live.sessionId) && !expiredRecoverySessions.has(live.sessionId)) {
    const retired = expiredTerminalEvents.get(live.sessionId);
    if (!retired?.size || !writeRecoveryRecord({ version: 1, threadId, sessionId: live.sessionId, state: "verified", retiredTerminals: [...retired] })) {
      if (!retired?.size) retireRecoveryRecord(threadId);
    }
  }
  if (live?.expectedBbTurnId) {
    const retired = retiredBbTurnIds.get(threadId) ?? new Set<string>();
    retired.add(live.expectedBbTurnId);
    if (retired.size > 200) retired.delete(retired.values().next().value!);
    retiredBbTurnIds.set(threadId, retired);
  }
  if (live?.recoveryTimer) clearTimeout(live.recoveryTimer);
  if (live) recoveryTimeout.recovered(live);
  if (live?.startGuard) releaseStartGuard(live.startGuard);
  Map.prototype.delete.call(liveTurns, threadId);
}

function parkStartGuardOnLive(threadId: string, token: string): void {
  const live = liveTurns.get(threadId);
  if (live && !live.startGuard) {
    live.startGuard = token;
    return;
  }
  if (live?.startGuard === token) return;
  releaseStartGuard(token);
}
let configuredSkillRoots: SkillConfigureRoot[] = [];
const openingTurns = new Map<string, Promise<void>>();
const forkHydrations = new Map<string, Promise<void>>();
const pendingPermission = new Map<string, PendingInteraction>();
const pendingQuestion = new Map<string, PendingQuestion>();

let dataDir = "";
let recoveryStorageEnabled = true;
let client: OpenCodeClient | undefined;
const subscriptions = new Map<string, { unsubscribe(): void }>();
const recoveryStreamGates = new Map<string, { active: OpenCodeClient; events: Array<{ type: string; properties?: unknown }> }>();
let createCount = 0;
let unknownLogLines: string[] = [];
let titleTimer: ReturnType<typeof setInterval> | undefined;
let titleWatchEpoch = 0;
const pollInFlight = new Set<string>();
const lastHistoryMetricAt = new Map<string, number>();
const lastHistoryRssMb = new Map<string, number>();
const emptyAskStreak = new Map<string, number>();
const lastPermissionCount = new Map<string, number>();
const lastTitles = new Map<string, string>();
const userPinnedTitles = new Set<string>();
const lastRevertCursors = new Map<string, string | null>();
const lastTodos = new Map<string, string>();
const compactIssued = new Set<string>();
const compactInFlight = new Set<string>();
const modelContextWindows = new Map<string, number>();
const lastPromptedModels = new Map<string, string>();
let lastPromptedModel: string | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let reconnectPromise: Promise<void> | undefined;
const INITIAL_RETRY_MS = 250;
const MAX_RETRY_MS = 10_000;
const STABLE_STREAM_MS = 10_000;
const OUTAGE_NOTICE_MS = 15_000;
const IDLE_RETRY_LIMIT = 8;
let reconnectAttempts = 0;
let outageNoticeDue = false;
let reconnectDelay = INITIAL_RETRY_MS;
let stableStreamTimer: ReturnType<typeof setTimeout> | undefined;
/** Whether the current reconnected stream passed its stability window. */
let streamStable = false;
let outageTimer: ReturnType<typeof setTimeout> | undefined;
let reconnectNeeded = false;
let connectionEpoch = 0;
let ensurePromise: Promise<OpenCodeClient> | undefined;
let subscriptionGeneration = 0;
let deps: BridgeDeps = {
  acquire: createSdkClient,
  attach: async (dir) => attachOrSpawn({ dataDir: dir }),
  write: (message) => {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  },
};

const recoveryTimeout = new RecoveryTimeout<LiveTurn>(
  () => deps.getRecoveryTimeoutSeconds ? deps.getRecoveryTimeoutSeconds() : readRecoveryTimeout(dataDir),
  () => deps.now?.() ?? Date.now(),
  (live) => {
    if (liveTurns.get(live.threadId) !== live || live.parentBoundaryEmitted || live.stopping) return;
    const expired: RecoveryRecord = { version: 1, threadId: live.threadId, sessionId: live.sessionId,
      state: "expired", ...(live.turnUserMessageId ? { inputId: live.turnUserMessageId } : {}),
      ...(live.clientRequestId ? { clientRequestId: live.clientRequestId } : {}),
      ...(live.expectedBbTurnId ? { expectedBbTurnId: live.expectedBbTurnId } : {}),
      ...(live.recoverySince !== undefined ? { since: live.recoverySince } : {}),
      ...(expiredTerminalEvents.get(live.sessionId)?.size ? { retiredTerminals: [...expiredTerminalEvents.get(live.sessionId)!] } : {}),
      ...(!live.promptAccepted || live.handoffBlocked || live.ambiguousInitialPrompt || live.restoredAmbiguousWrite || live.restoredChildrenUncertain ||
        live.unknownInterruption || live.restoredOutput?.length || live.restoredPermissionUncertain || live.restoredQuestionUncertain ||
        live.restartAmbiguousWrite || live.responseWriteUncertain || live.steerWritesInFlight || live.uncertainNativeSteer ||
        live.restartSteers?.size || live.pendingNativeSteers?.length || live.liveChildIds.size ||
        [...pendingQuestion.values(), ...pendingPermission.values()].some(p => p.threadId === live.threadId && (p.status === "pending" || p.response))
        ? { ambiguousWrite: true } : {}) };
    persistTerminalRecovery(expired);
    expiredRecoveryRecords.set(live.sessionId, expired);
    expiredRecoverySessions.add(live.sessionId);
    for (const childId of live.liveChildIds) {
      expiredRecoverySessions.add(childId);
      recoveringChildren.delete(childId);
      pendingChildTerminals.delete(childId);
    }
    for (const [childId, child] of backgroundChildren) {
      if (child.parentSessionId === live.sessionId) {
        expiredRecoverySessions.add(childId);
        backgroundChildren.delete(childId);
        recoveringChildren.delete(childId);
        pendingChildTerminals.delete(childId);
      }
    }
    for (const [id, pending] of [...pendingQuestion, ...pendingPermission]) {
      if (pending.threadId === live.threadId) {
        pending.status = "settled";
        delete pending.response;
        pendingQuestion.delete(id);
        pendingPermission.delete(id);
      }
    }
    debugLog(`recovery timeout thread=${live.threadId} ses=${live.sessionId}`);
    emitDeltas(live.threadId, [{
      kind: "provider.warning",
      category: "general",
      summary: "OpenCode recovery timed out",
      details: "OpenCode may still be running. Check its state before sending another message or choosing Retry or Continue.",
      vouchedTurn: true,
    }]);
    closeLiveTurn(live.threadId, "interrupted");
  },
);

export function getCreateCount(): number {
  return createCount;
}

export function resetBridgeForTests(next?: Partial<BridgeDeps>, fixtureDir = "/tmp/bb-oc-bridge-test"): void {
  disposeBridgeRuntime();
  resetDebugLogForTests();
  createCount = 0;
  unknownLogLines = [];
  // Fixture paths isolate permission and checkpoint files without enabling recovery persistence.
  dataDir = next?.dataDir ?? fixtureDir;
  recoveryStorageEnabled = Boolean(next?.dataDir);
  clearLivePermissionModes(dataDir);
  deps = {
    acquire: next?.acquire ?? createSdkClient,
    attach: next?.attach ?? (async (dir) => attachOrSpawn({ dataDir: dir })),
    write:
      next?.write ??
      ((message) => {
        process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
      }),
    now: next?.now,
    getRecoveryTimeoutSeconds: next?.getRecoveryTimeoutSeconds ?? (() => null),
  };
}

export async function ingestOpenCodeEvent(event: {
  type: string;
  properties?: unknown;
}): Promise<void> {
  await onOpenCodeEvent(event);
}

export function recentUnknownLogLines(): string[] {
  return [...unknownLogLines, ...recentDebugLog()].slice(-80);
}

function respondResult(id: JsonRpcId, result: unknown): void {
  deps.write({ id, result });
}

function respondError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): void {
  deps.write({
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  });
}

function notify(method: string, params: Record<string, unknown>): void {
  deps.write({ method, params });
}

/**
 * BB only keeps the newest item's key resolvable, so a text bubble must be closed
 * before any other item opens. This is the one choke point every delta passes.
 */
function sealTextBeforeForeignItems(
  threadId: string,
  deltas: ThreadDelta[],
): ThreadDelta[] {
  const live = liveTurns.get(threadId);
  if (!live) return deltas;
  const sealed: ThreadDelta[] = [];
  for (const delta of deltas) {
    const open = live.mapState.openTextChannel;
    if (open) {
      const key = delta.key as { channel?: unknown; providerItemId?: unknown } | undefined;
      const itemId =
        typeof key?.providerItemId === "string"
          ? key.providerItemId
          : typeof key?.channel === "string"
            ? key.channel.replace(/^text:/, "")
            : undefined;
      const isAgentTextLifecycle =
        itemId?.startsWith("assistant:") &&
        (delta.kind === "item.textDelta" ||
          delta.kind === "item.textClose" ||
          delta.kind === "item.open" ||
          delta.kind === "item.close");
      if (!isAgentTextLifecycle) sealed.push(...sealOpenTextChannel(live.mapState));
    }
    sealed.push(delta);
  }
  return sealed;
}

function emitDeltas(threadId: string, input: ThreadDelta[]): void {
  const deltas = sealTextBeforeForeignItems(threadId, input);
  if (deltas.length === 0) return;
  for (const delta of deltas) {
    if (delta.kind !== "item.textDelta" && delta.kind !== "item.textClose") {
      continue;
    }
    debugLog(
      `emit ${delta.kind} text_length=${String(delta.text ?? "").length}`,
    );
  }
  notify(THREAD_DELTA_NOTIFICATION_METHOD, { threadId, deltas });
}

function publicErrorMessage(error: unknown): string {
  if (isAbortTimeout(error)) {
    return "OpenCode serve did not answer in time";
  }
  return error instanceof Error ? error.message : String(error);
}

/** Fixed startup stages; assigned at the operation boundary, never inferred from server output. */
type StartupStage = "health" | "attach" | "session-create";

const PERSISTENT_STALL_GUIDANCE =
  "Inspect bb opencode status. Use Tools → OpenCode → Reload OpenCode only after confirming active work is safe to interrupt.";

/**
 * Exact production stall shapes only. `client.health()` wraps every failure as
 * `…did not answer health (<detail>)`, and only the `(timed out)` detail is a
 * real stall; HTTP/auth/parse details share the wrapper and must not retry.
 * Attach matches the process layer's live-lock refusal and claim-race timeout
 * verbatim (src/process.ts). Configuration, binary, validation, and
 * version-window failures never retry.
 */
const RECOVERY_ELIGIBLE_SHAPES = [
  /^OpenCode service did not answer health \(health timed out after \d+ms\)$/,
  /^OpenCode serve did not answer health \(timed out\)$/,
  /^OpenCode serve on :\d+ did not answer in time\. Not spawning another\.$/,
  /^Timed out waiting for the other worker to publish the OpenCode lock$/,
];

function isRecoveryEligibleStall(error: unknown): boolean {
  return (
    isAbortTimeout(error) ||
    (error instanceof Error &&
      RECOVERY_ELIGIBLE_SHAPES.some((shape) => shape.test(error.message)))
  );
}

/**
 * Privacy-safe fixed-literal diagnostics: stage, elapsed milliseconds, and
 * bounded decision only. Never interpolate caught errors, URLs, ports, paths,
 * session IDs, titles, or user input.
 */
function logRecoveryDecision(
  stage: StartupStage,
  elapsedMs: number,
  decision: "recover" | "recovered" | "fail-closed" | "reconcile",
  action: "none" | "inspect-status-and-reload-when-safe",
): void {
  debugLog(
    `startup-recovery stage=${stage} elapsed_ms=${Math.max(0, Math.round(elapsedMs))} decision=${decision} action=${action}`,
  );
}

function persistentStallMessage(stage: StartupStage, elapsedMs: number): string {
  return `OpenCode startup stalled at stage=${stage} elapsed_ms=${Math.max(0, Math.round(elapsedMs))} decision=fail-closed. ${PERSISTENT_STALL_GUIDANCE}`;
}

/** Carries the operation boundary that actually failed, never inferred from messages. */
type StagedError = Error & { startupStage?: StartupStage };

function requireCurrentConnection(epoch: number): void {
  if (epoch !== connectionEpoch) throw new Error("OpenCode connection attempt was superseded");
}

async function attemptAttach(dataDir: string, epoch: number): Promise<void> {
  // The candidate stays local until attach, health, and version validation
  // all succeed; global `client` is never an unvalidated intermediate state.
  let candidate: OpenCodeClient;
  try {
    requireCurrentConnection(epoch);
    const attached = await deps.attach(dataDir);
    candidate = deps.acquire(attached.url);
  } catch (error) {
    throw Object.assign(error as StagedError, {
      startupStage: "attach" as const,
    });
  }
  try {
    const health = await candidate.health();
    if (!health.healthy) throw new Error("OpenCode service is not ready");
    if (!isVersionInWindow(health.version)) {
      throw new Error(versionSkewMessage(health.version));
    }
  } catch (error) {
    throw Object.assign(error as StagedError, {
      startupStage: "health" as const,
    });
  }
  requireCurrentConnection(epoch);
  client = candidate;
}

function ensureClient(): Promise<OpenCodeClient> {
  if (ensurePromise) return ensurePromise;
  if (reconnectPromise) {
    return reconnectPromise.then(() => {
      if (client && !reconnectNeeded) return client;
      return ensureClient();
    });
  }
  const pending = ensureClientOnce(connectionEpoch);
  ensurePromise = pending;
  void pending.finally(() => {
    if (ensurePromise === pending) ensurePromise = undefined;
  }).catch(() => undefined);
  return pending;
}

async function ensureClientOnce(epoch: number): Promise<OpenCodeClient> {
  const startedAt = deps.now?.() ?? Date.now();
  const elapsed = () => (deps.now?.() ?? Date.now()) - startedAt;

  // One recovery budget shared by warm and cold starts: the first failed
  // health/attach boundary may receive exactly one reattach — a cached probe
  // plus one reattach is the ceiling, never a third health boundary.
  let firstError: StagedError | undefined;
  if (client) {
    // Cheap liveness probe: the serve may have died and come back on a
    // different port (lock file updated); a cached client pointing at the
    // old URL never heals on its own. The probe is itself the first attempt.
    try {
      const health = await client.health();
      if (!health.healthy) throw new Error("OpenCode service is not ready");
      requireCurrentConnection(epoch);
      return client;
    } catch (error) {
      if (epoch !== connectionEpoch) throw error;
      firstError = Object.assign(error as StagedError, {
        startupStage: "health" as const,
      });
      dropSubscriptions();
      client = undefined;
      if (sessions.size && (isRecoveryEligibleStall(error) || liveTurns.size)) scheduleReconnect();
    }
  }
  if (!firstError) {
    if (!dataDir) throw new Error("bridge dataDir is not set");
    try {
      await attemptAttach(dataDir, epoch);
    } catch (error) {
      firstError = error as StagedError;
      if (epoch === connectionEpoch) client = undefined;
    }
  }
  if (!firstError) {
    subscribeInBackground(client!);
    return client!;
  }
  // A warm cached non-timeout failure surfaces immediately for this startup
  // call: no silent heal, no reattach, no recovery diagnostics.
  if (!isRecoveryEligibleStall(firstError)) {
    throw new Error(publicErrorMessage(firstError));
  }
  if (!dataDir) throw new Error("bridge dataDir is not set");
  const stage = firstError.startupStage ?? "attach";
  logRecoveryDecision(stage, elapsed(), "recover", "none");
  try {
    await attemptAttach(dataDir, epoch);
    logRecoveryDecision(stage, elapsed(), "recovered", "none");
  } catch (retryError) {
    if (!isRecoveryEligibleStall(retryError)) {
      throw new Error(publicErrorMessage(retryError));
    }
    // The reattach's own failing boundary decides the final reported stage.
    const retryStage = (retryError as StagedError).startupStage ?? "attach";
    logRecoveryDecision(retryStage, elapsed(), "fail-closed", "inspect-status-and-reload-when-safe");
    throw new Error(persistentStallMessage(retryStage, elapsed()));
  }
  subscribeInBackground(client!);
  return client!;
}

const CORRELATION_TITLE_PREFIX = "bb-thread-start ";
/**
 * Exact client timeout shapes only: `withTimeout`'s `${label} timed out after
 * ${ms}ms` and transport-level aborts via the existing classifier. No broad
 * text matching, so unrelated server errors never trigger reconciliation.
 */
const CREATE_TIMEOUT_PATTERN =
  /^session\.create timed out after \d+ms$/;

function isAmbiguousCreateTimeout(error: unknown): boolean {
  return (
    isAbortTimeout(error) ||
    (error instanceof Error && CREATE_TIMEOUT_PATTERN.test(error.message))
  );
}

/**
 * session.create is structurally single-call: a POST is never replayed. The
 * only recovery path after a recognized ambiguous timeout is one bounded,
 * read-only listSessions reconciliation. The correlation title is an opaque
 * request-local UUID used only for that match; it is never logged, published,
 * or left on the session (OpenCode's title agent skips non-default titles).
 */
async function restoreDefaultOpenCodeTitle(
  active: OpenCodeClient,
  sessionId: string,
  createdAt?: number,
): Promise<void> {
  // V2 only auto-titles a session whose title is exactly the fallback for its
  // own creation time, so stamp that time rather than "now".
  const created = typeof createdAt === "number" ? new Date(createdAt) : undefined;
  await active.updateSession(sessionId, { title: defaultOpenCodeRootTitle(created) });
}

async function createOrReconcileSession(
  active: OpenCodeClient,
  directory: string,
): Promise<string> {
  const correlationTitle = `${CORRELATION_TITLE_PREFIX}${randomUUID()}`;
  const startedAt = deps.now?.() ?? Date.now();
  const elapsed = () => (deps.now?.() ?? Date.now()) - startedAt;
  // Counted at the POST attempt: an ambiguous timeout still consumed a create.
  createCount += 1;
  try {
    const created = await active.createSession({
      directory,
      title: correlationTitle,
    });
    const sessionId = requireSessionId(created.id, "session.create");
    await restoreDefaultOpenCodeTitle(active, sessionId, created.time?.created);
    return sessionId;
  } catch (error) {
    if (!isAmbiguousCreateTimeout(error)) {
      throw error;
    }
  }
  logRecoveryDecision("session-create", elapsed(), "reconcile", "none");
  let listed: OpenCodeSession[];
  try {
    listed = await active.listSessions();
  } catch {
    listed = [];
  }
  const matches = (Array.isArray(listed) ? listed : []).filter(
    (session) =>
      typeof session.id === "string" &&
      session.id.length > 0 &&
      session.title === correlationTitle &&
      session.directory === directory,
  );
  if (matches.length !== 1) {
    logRecoveryDecision("session-create", elapsed(), "fail-closed", "inspect-status-and-reload-when-safe");
    throw new Error(persistentStallMessage("session-create", elapsed()));
  }
  logRecoveryDecision("session-create", elapsed(), "recovered", "none");
  const sessionId = matches[0]!.id;
  await restoreDefaultOpenCodeTitle(active, sessionId, matches[0]!.time?.created);
  return sessionId;
}

function boundDirectory(sessionId: string): string | undefined {
  const threadId = sessionToThread.get(sessionId);
  const cwd = threadId ? sessions.get(threadId)?.cwd : undefined;
  return cwd && cwd.length > 0 ? cwd : undefined;
}

const HISTORY_METRIC_INTERVAL_MS = 30_000;
const HISTORY_ESTIMATE_MAX_BYTES = 16 * 1024 * 1024;

function estimateHistoryBytes(messages: readonly HydrateMessage[]): number {
  let bytes = 0;
  const seen = new WeakSet<object>();
  const visit = (value: unknown, depth: number): void => {
    if (bytes >= HISTORY_ESTIMATE_MAX_BYTES || value == null) return;
    if (typeof value === "string") {
      bytes += Buffer.byteLength(value);
      return;
    }
    if (depth > 6 || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    for (const item of Object.values(value as Record<string, unknown>)) {
      visit(item, depth + 1);
    }
  };
  visit(messages, 0);
  return Math.min(bytes, HISTORY_ESTIMATE_MAX_BYTES);
}

async function readSessionMessages(
  active: OpenCodeClient,
  sessionId: string,
  purpose: string,
  limit?: number,
): Promise<HydrateMessage[]> {
  const startedAt = deps.now?.() ?? Date.now();
  const messages = (await active.sessionMessages(sessionId, limit)) as HydrateMessage[];
  const finishedAt = deps.now?.() ?? Date.now();
  const durationMs = Math.max(0, finishedAt - startedAt);
  const metricKey = `${purpose}:${sessionId}`;
  const lastLoggedAt = lastHistoryMetricAt.get(metricKey) ?? 0;
  const shouldLog =
    limit === undefined || durationMs >= 250 || messages.length >= (limit ?? Infinity);
  if (shouldLog && finishedAt - lastLoggedAt >= HISTORY_METRIC_INTERVAL_MS) {
    lastHistoryMetricAt.set(metricKey, finishedAt);
    const bytes = estimateHistoryBytes(messages);
    const rssMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
    const rssDeltaMb = rssMb - (lastHistoryRssMb.get(metricKey) ?? rssMb);
    lastHistoryRssMb.set(metricKey, rssMb);
    debugLog(
      `history purpose=${purpose} ses=${sessionId} count=${messages.length} limit=${limit ?? "all"} bytes~=${bytes} ms=${durationMs} rssMb=${rssMb} rssDeltaMb=${rssDeltaMb}`,
    );
  }
  return messages;
}

/** Read the recent tail in bounded pages until the exact owned input is visible. */
async function readRecoveryHistory(active: OpenCodeClient, sessionId: string, purpose: string, inputId?: string): Promise<HydrateMessage[]> {
  let messages = await readSessionMessages(active, sessionId, purpose, RECONCILE_HISTORY_LIMIT);
  if (!inputId) return messages;
  const seen = new Set<string>();
  const seenIds = new Set(messages.flatMap(message => typeof message.info.id === "string" ? [message.info.id] : []));
  while (!messages.some(message => message.info.role === "user" && message.info.id === inputId) && messages.length >= RECONCILE_HISTORY_LIMIT) {
    const before = messages[0]?.info.id;
    if (typeof before !== "string" || !before || seen.has(before)) break;
    seen.add(before);
    const page = await active.sessionMessages(sessionId, RECONCILE_HISTORY_LIMIT, before) as HydrateMessage[];
    if (!page.length || page.some(message => typeof message.info.id === "string" && seenIds.has(message.info.id))) break;
    for (const message of page) if (typeof message.info.id === "string") seenIds.add(message.info.id);
    messages = [...page, ...messages];
    if (page.length < RECONCILE_HISTORY_LIMIT) break;
  }
  return messages;
}

function dropSubscriptions(): void {
  subscriptionGeneration += 1;
  recoveryStreamGates.clear();
  for (const sub of subscriptions.values()) {
    try {
      sub.unsubscribe();
    } catch {
      /* already closed */
    }
  }
  subscriptions.clear();
}

function failIssuedTurn(threadId: string, message: string): void {
  const sessionId = sessions.get(threadId)?.sessionId;
  if (sessionId && expiredRecoverySessions.has(sessionId)) return;
  const live = liveTurns.get(threadId);
  if (live) {
    emptyAskStreak.delete(live.sessionId);
    lastPermissionCount.delete(live.sessionId);
  }
  if (live?.parentBoundaryEmitted) {
    dropLiveTurn(threadId);
    return;
  }
  if (live) {
    live.parentBoundaryEmitted = true;
    dropLiveTurn(threadId);
  }
  emitDeltas(threadId, [
    finalProviderError(message),
    {
      kind: "turn.boundary",
      status: "failed",
      error: { message },
    },
  ]);
}

function emitRetryWarning(args: {
  threadId: string;
  sessionId: string;
  messageId?: string;
  attempt?: number;
  message: string;
}): void {
  const live = liveTurns.get(args.threadId);
  if (!live || live.parentBoundaryEmitted) return;
  const key = retryKey({
    sessionId: args.sessionId,
    messageId: args.messageId,
    attempt: args.attempt,
  });
  if (live.retryWarned.has(key)) return;
  live.retryWarned.add(key);
  const attempt =
    typeof args.attempt === "number" ? `attempt ${args.attempt}` : "retry";
  debugLog(`retry ses=${args.sessionId} ${attempt}`);
  emitDeltas(args.threadId, [
    {
      kind: "provider.warning",
      category: "general",
      summary: `OpenCode ${attempt}`,
      details: args.message,
      vouchedTurn: true,
    },
  ]);
}

function isUserMessageText(
  live: LiveTurn,
  part: Record<string, unknown>,
): boolean {
  if (part.type !== "text" && part.type !== "text-delta") return false;
  const messageID =
    typeof part.messageID === "string" ? part.messageID : undefined;
  return Boolean(messageID && live.userMessageIds.has(messageID));
}

/**
 * Real terminal close for a background delegation: the child session went
 * idle or errored. The parent turn may already be gone, so the thread comes
 * from the background-children registry, not the live turn.
 */
const backgroundRefreshedAt = new Map<string, number>();
const BACKGROUND_REFRESH_MS = 5_000;

/**
 * Keep a running background helper listed so the sidebar poll retries its
 * thread until it binds, even after the spawning turn is gone.
 */
function refreshBackgroundChild(childId: string, eventType: string): void {
  if (eventType === "session.idle" || eventType === "session.error") {
    backgroundRefreshedAt.delete(childId);
    return;
  }
  const registered = backgroundChildren.get(childId);
  const now = Date.now();
  if (!registered) return;
  if (now - (backgroundRefreshedAt.get(childId) ?? 0) < BACKGROUND_REFRESH_MS) {
    return;
  }
  backgroundRefreshedAt.set(childId, now);
  noteLiveTaskChild({
    parentThreadId: registered.threadId,
    parentSessionId: registered.parentSessionId,
    childSessionId: childId,
    running: true,
  });
}

function closeBackgroundChild(
  childId: string,
  status: "failed" | "completed",
  errorText?: string,
): void {
  const registered = backgroundChildren.get(childId);
  if (!registered) return;
  backgroundChildren.delete(childId);
  recoveringChildren.delete(childId);
  pendingChildTerminals.delete(childId);
  const key = { providerItemId: registered.parentItemId };
  emitDeltas(registered.threadId, [
    {
      kind: "item.close",
      key,
      status,
      item: {
        type: "delegation",
        childRef: childId,
        label: registered.label,
        background: true,
        ...(errorText ? { summary: errorText } : {}),
      },
      presentation: {
        label: {
          pending: "Running subagent",
          completed: status === "failed" ? "Subagent failed" : "Subagent finished",
        },
        icon: { glyph: "Bot" },
      },
    },
  ]);
}

function isChildProseType(type: unknown): boolean {
  if (typeof type !== "string") return false;
  return (
    type === "text" ||
    type === "text-delta" ||
    type === "reasoning" ||
    type === "reasoning-delta" ||
    type.startsWith("session.next.text.") ||
    type.startsWith("session.next.reasoning.")
  );
}

function toolPartFromEvent(
  record: { part?: Record<string, unknown>; callID?: unknown } | undefined,
): Record<string, unknown> | undefined {
  const part = record?.part ?? record;
  if (!part || typeof part !== "object" || !("type" in part)) return undefined;
  const callID =
    typeof part.callID === "string"
      ? part.callID
      : typeof record?.callID === "string"
        ? record.callID
        : undefined;
  return callID && part.callID !== callID ? { ...part, callID } : part;
}

/** Stopped turns stay revertable: tag them with the prompt's OpenCode message. */
function liveTurnCheckpoint(live: LiveTurn): { providerCheckpointId?: string } {
  return live.promptIssued && live.turnUserMessageId
    ? { providerCheckpointId: live.turnUserMessageId }
    : {};
}

const NONRETRYABLE_ERROR: ProviderErrorInfo = {
  category: "unknown", httpStatusCode: null, providerCode: null,
};

type RetryGuard = NonNullable<BoundSession["retryGuard"]>;

function retryGuardPath(threadId: string): string {
  return join(dataDir, "retry-guards", `${createHash("sha256").update(threadId).digest("hex")}.json`);
}

function persistRetryGuard(session: BoundSession, guard: RetryGuard): boolean {
  if (!dataDir) return false;
  if (!writeAtomicJson(retryGuardPath(session.threadId), { sessionId: session.sessionId, ...guard })) return false;
  session.retryGuard = guard;
  return true;
}

function restoreRetryGuard(session: BoundSession): void {
  try {
    const record = JSON.parse(readFileSync(retryGuardPath(session.threadId), "utf8")) as Record<string, unknown>;
    if (record.sessionId === session.sessionId && typeof record.inputId === "string" && typeof record.markerId === "string" && record.markerId.startsWith("msg_")) {
      session.retryGuard = { inputId: record.inputId, markerId: record.markerId };
    } else {
      session.retryGuardUnknown = true;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") session.retryGuardUnknown = true;
  }
}

/** Delete only the guard still owned by this session. A failed unlink keeps it. */
function retireRetryGuard(session: BoundSession, guard: RetryGuard): boolean {
  if (session.retryGuard !== guard) return false;
  try {
    unlinkSync(retryGuardPath(session.threadId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      debugLog("retry-guard record=retire-failed");
      return false;
    }
  }
  delete session.retryGuard;
  return true;
}

/** Retire only the exact old guard, after the successor's ownership is durable. */
function retireRetryGuardForLive(live: LiveTurn, terminalConfirmed: boolean): void {
  const session = sessions.get(live.threadId);
  const guard = session?.retryGuard;
  if (!session || session.sessionId !== live.sessionId || !guard || !live.promptAccepted ||
      !live.turnUserMessageId || live.turnUserMessageId === guard.inputId || live.stopping ||
      !live.pollUserMessageId || live.pollUserMessageId !== live.turnUserMessageId || live.inputVersion ||
      live.restartSteers?.size || live.pendingPrompts.length || live.pendingNativeSteers?.length || live.liveChildIds.size ||
      live.handoffBlocked || live.ambiguousInitialPrompt || live.restoredAmbiguousWrite || live.restartAmbiguousWrite ||
      live.responseWriteUncertain || live.steerWritesInFlight || live.uncertainNativeSteer ||
      liveTurns.get(live.threadId) !== live || unconfirmedStops.has(live.sessionId) || expiredRecoverySessions.has(live.sessionId) ||
      !terminalConfirmed || !persistLiveRecovery(live)) return;
  retireRetryGuard(session, guard);
}

/** BB uses the last provider error in a request, even when it is stale. */
function finalProviderError(message: string, errorInfo: ProviderErrorInfo = NONRETRYABLE_ERROR): ThreadDelta {
  return { kind: "provider.error", message, errorInfo };
}

/** Fail closed if activity, queued inputs, or interactions cannot be checked. */
async function sessionIsQuiescent(active: OpenCodeClient, session: BoundSession, stillCurrent: () => boolean): Promise<boolean> {
  if (!active.sessionInbox) return false;
  const inbox = await active.sessionInbox(session.sessionId);
  if (!Array.isArray(inbox) || inbox.length || !stillCurrent()) return false;
  const permissions = outstandingRequestIds(await active.listPendingPermissions(session.sessionId, session.cwd), session.sessionId);
  const questions = outstandingRequestIds(await active.listPendingQuestions(session.sessionId, session.cwd), session.sessionId);
  if (!permissions || permissions.size || !questions || questions.size || !stillCurrent()) return false;
  return !await active.sessionIsRunning(session.sessionId, session.cwd) && stillCurrent();
}

function connectionIsCurrent(active: OpenCodeClient, epoch: number): boolean {
  return client === active && connectionEpoch === epoch && !reconnectNeeded;
}

type RetryLog = Awaited<ReturnType<NonNullable<OpenCodeClient["sessionLog"]>>>;

/** The same retained failure must still be the last work owned by this input. */
function retryLogOwnsFailure(log: RetryLog | undefined, guard: RetryGuard, expected?: ProviderErrorInfo): boolean {
  if (!log?.retained) return false;
  const delivered = deliveryIndex(log, guard.inputId);
  const terminal = log.events.findIndex(event => event.id === guard.markerId.replace(/^msg_/, "evt_") && event.type === "session.execution.failed");
  if (delivered < 0 || terminal <= delivered || terminal !== log.events.length - 1) return false;
  if (log.events.slice(delivered + 1, terminal).some(event => event.type === "session.inbox.delivered")) return false;
  if (!expected) return true;
  const sameFailure = retryableTerminalError(log.events[terminal]?.data?.error);
  if (!sameFailure || sameFailure.httpStatusCode !== expected.httpStatusCode) return false;
  return !log.events.slice(delivered + 1, terminal).some(event =>
    event.type === "session.execution.interrupted" ||
    (event.type.startsWith("session.inbox.") && event.data?.inboxID !== guard.inputId) ||
    (event.type === "session.step.failed" && !retryableTerminalError(event.data?.error)) ||
    (event.type === "session.retry.scheduled" && !retryableTerminalError(event.data?.error)) ||
    event.type === "session.compaction.failed" ||
    (event.type === "session.synthetic" && (event.data?.metadata as { notice?: unknown } | undefined)?.notice === "restart"),
  );
}

async function retryOwnershipStillSafe(active: OpenCodeClient, session: BoundSession): Promise<boolean> {
  const guard = session.retryGuard;
  if (!guard || !active.sessionLog || !active.sessionInbox) return false;
  try {
    const epoch = connectionEpoch;
    const stillCurrent = () => connectionIsCurrent(active, epoch) &&
      sessions.get(session.threadId) === session && !liveTurns.has(session.threadId) && session.retryGuard === guard && !session.cancelVerifyingStart;
    const log = await active.sessionLog(session.sessionId);
    if (!stillCurrent() || !retryLogOwnsFailure(log, guard) || !await sessionIsQuiescent(active, session, stillCurrent)) return false;
    // Work can be delivered and finish while inbox, interactions and status
    // are being checked. The original terminal must still be the log tail.
    const latest = await active.sessionLog?.(session.sessionId);
    return stillCurrent() && retryLogOwnsFailure(latest, guard);
  } catch {
    return false;
  }
}

async function reattachedInputStillSafe(active: OpenCodeClient, session: BoundSession): Promise<boolean> {
  if (!active.sessionInbox) return false;
  const epoch = connectionEpoch;
  const stillCurrent = () => connectionIsCurrent(active, epoch) &&
    sessions.get(session.threadId) === session && !liveTurns.has(session.threadId) && !session.cancelVerifyingStart;
  try {
    return await sessionIsQuiescent(active, session, stillCurrent);
  } catch {
    return false;
  }
}

/** Caller serializes this check with other turn starts and fresh steers. */
async function verifyInputOwnership(session: BoundSession): Promise<string | undefined> {
  if (session.retryGuardUnknown) return "Cannot verify OpenCode retry ownership. Check the session before retrying or continuing.";
  if (!session.retryGuard && !session.verifyReattachedInput) return undefined;
  const guard = session.retryGuard;
  try {
    const active = await ensureClient();
    const safe = guard
      ? await retryOwnershipStillSafe(active, session)
      : await reattachedInputStillSafe(active, session);
    if (!safe || !inputOwnershipStillCurrent(session, guard)) {
      return "OpenCode may have active or pending work. Check the session before retrying or continuing.";
    }
    return undefined;
  } catch {
    return "Cannot verify OpenCode retry ownership. Check the session before retrying or continuing.";
  }
}

/** Recheck after the caller resumes; Stop or a rebind may have raced the proof. */
function inputOwnershipStillCurrent(session: BoundSession, guard: RetryGuard | undefined): boolean {
  return sessions.get(session.threadId) === session && !liveTurns.has(session.threadId) &&
    session.retryGuard === guard && !session.retryGuardUnknown && !session.cancelVerifyingStart &&
    !unconfirmedStops.has(session.sessionId) && !expiredRecoverySessions.has(session.sessionId);
}

/** Verify the expired execution before accepting a new turn; never replay it. */
async function verifyExpiredRecovery(active: OpenCodeClient, session: BoundSession): Promise<boolean> {
  const record = expiredRecoveryRecords.get(session.sessionId);
  if (!record?.inputId || record.ambiguousWrite) return false;
  const epoch = connectionEpoch;
  const stillCurrent = () => connectionIsCurrent(active, epoch) &&
    sessions.get(session.threadId) === session && !liveTurns.has(session.threadId) &&
    expiredRecoveryRecords.get(session.sessionId) === record && expiredRecoverySessions.has(session.sessionId) && !session.cancelVerifyingStart;
  try {
    const readLog = async () => {
      try { return await active.sessionLog?.(session.sessionId); }
      catch { return undefined; }
    };
    const log = await readLog();
    if (!stillCurrent()) return false;
    const delivered = deliveryIndex(log, record.inputId);
    const last = log?.retained ? log.events.at(-1) : undefined;
    if (log?.retained && (delivered < 0 || !last?.id?.startsWith("evt_") ||
        log.events.slice(delivered + 1).some(event => event.type === "session.inbox.delivered") ||
        !terminalOutcome(last))) return false;
    const children = await active.sessionChildren(session.sessionId, session.cwd);
    if (!Array.isArray(children) || !stillCurrent()) return false;
    // A later child execution is indistinguishable here, so require every child idle.
    for (const child of children) {
      if (!child.id || !await sessionIsQuiescent(active, { ...session, sessionId: child.id }, stillCurrent)) return false;
    }
    const history = await readRecoveryHistory(active, session.sessionId, "expired-verification", record.inputId);
    const index = history.findIndex(message => message.info.id === record.inputId && message.info.role === "user");
    const remaining = history.slice(index + 1);
    let terminal = -1;
    for (let i = remaining.length - 1; i >= 0; i--) {
      if (remaining[i]?.info.role === "idle") { terminal = i; break; }
    }
    const marker = remaining[terminal];
    const outcome = terminalOutcome(last);
    if (index < 0 || history.filter(message => message.info.role === "user" && message.info.id === record.inputId).length !== 1 ||
        terminal < 0 || typeof marker?.info.id !== "string" || !marker.info.id.startsWith("msg_") ||
        (last ? marker.info.id !== last.id!.replace(/^evt_/, "msg_") || marker.info.outcome !== outcome
          : marker.info.outcome !== "succeeded" && marker.info.outcome !== "failed") ||
        remaining.slice(0, terminal).some(message => message.info.role === "user") ||
        remaining.slice(terminal + 1).length > 0 ||
        !stillCurrent() || !await sessionIsQuiescent(active, session, stillCurrent)) return false;
    // Re-read history and the optional log after the activity checks. A newly
    // delivered or completed request invalidates this snapshot, not just busy status.
    const latestHistory = await readRecoveryHistory(active, session.sessionId, "expired-verification-final", record.inputId);
    const identity = (messages: HydrateMessage[]) => messages.map(message => [message.info.id, message.info.role, message.info.outcome]);
    if (JSON.stringify(identity(history)) !== JSON.stringify(identity(latestHistory)) || !stillCurrent()) return false;
    const latest = await readLog();
    if ((log?.retained || latest?.retained) &&
        (!log?.retained || !latest?.retained || latest.events.at(-1)?.id !== last?.id)) return false;
    const latestChildren = await active.sessionChildren(session.sessionId, session.cwd);
    if (!Array.isArray(latestChildren) || latestChildren.length !== children.length ||
        latestChildren.some(child => !children.some(previous => previous.id === child.id))) return false;
    for (const child of latestChildren) {
      if (!child.id || !await sessionIsQuiescent(active, { ...session, sessionId: child.id }, stillCurrent)) return false;
    }
    if (!await sessionIsQuiescent(active, session, stillCurrent) || !stillCurrent()) return false;
    const retired = new Set(expiredTerminalEvents.get(session.sessionId) ?? []);
    for (const message of remaining) {
      if (message.info.role === "idle" && typeof message.info.id === "string" && message.info.id.startsWith("msg_")) {
        retired.add(message.info.id.replace(/^msg_/, "evt_"));
      }
    }
    if (latest?.retained) for (const event of latest.events.slice(delivered)) {
      if (event.id?.startsWith("evt_") && /^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type)) retired.add(event.id);
    }
    if (!writeRecoveryRecord({ version: 1, threadId: session.threadId, sessionId: session.sessionId, state: "verified", retiredTerminals: [...retired] })) return false;
    // The expired execution may itself have been the accepted retry. Its
    // correlated successful terminal supersedes the older failure guard.
    const guard = session.retryGuard;
    if (guard && guard.inputId !== record.inputId && marker.info.outcome === "succeeded" && !retireRetryGuard(session, guard)) return false;
    expiredTerminalEvents.set(session.sessionId, retired);
    expiredRecoveryRecords.delete(session.sessionId);
    expiredRecoverySessions.delete(session.sessionId);
    session.verifyReattachedInput = true;
    return true;
  } catch { return false; }
}

/** A terminal marker alone does not exclude newer or pending work. */
async function confirmedRetryableFailure(
  active: OpenCodeClient,
  live: LiveTurn,
  terminal: HydrateMessage,
): Promise<ProviderErrorInfo | undefined> {
  const info = retryableTerminalError(terminal.info.error);
  const inputId = live.pollUserMessageId;
  const markerId = terminal.info.id;
  const session = sessions.get(live.threadId);
  if (!info || !inputId || !markerId?.startsWith("msg_") || !active.sessionLog || !active.sessionInbox ||
      !session || session.sessionId !== live.sessionId ||
      !live.promptIssued || live.bindOnly || live.compacting || live.slashCommand || live.steerRestart || live.inputVersion || live.restartSteers?.size || live.restartAmbiguousWrite ||
      live.stopping || live.handoffBlocked || live.ambiguousInitialPrompt || live.ambiguousPrompt ||
      live.pendingPrompts.length || live.dispatchingQueued || live.steerWrites || live.liveChildIds.size) return undefined;
  const epoch = connectionEpoch;
  const inputVersion = live.inputVersion;
  const unchanged = () => connectionIsCurrent(active, epoch) &&
    sessions.get(live.threadId) === session && liveTurns.get(live.threadId) === live && !live.parentBoundaryEmitted && !live.stopping &&
    live.pollUserMessageId === inputId && live.inputVersion === inputVersion && !live.restartSteers?.size && !live.restartAmbiguousWrite && !live.compacting && !live.slashCommand && !live.steerRestart &&
    !live.handoffBlocked && !live.ambiguousInitialPrompt && !live.ambiguousPrompt &&
    live.pendingPrompts.length === 0 && !live.dispatchingQueued && !live.steerWrites && live.liveChildIds.size === 0 &&
    ![...pendingQuestion.values(), ...pendingPermission.values()].some((p) => p.threadId === live.threadId && (p.status === "pending" || p.response));
  try {
    const guard = { inputId, markerId };
    const log = await active.sessionLog(live.sessionId);
    if (!unchanged() || !retryLogOwnsFailure(log, guard, info) || !await sessionIsQuiescent(active, session, unchanged)) return undefined;
    const latest = await active.sessionLog?.(live.sessionId);
    return unchanged() && retryLogOwnsFailure(latest, guard, info) ? info : undefined;
  } catch {
    return undefined;
  }
}

function closeLiveTurn(
  threadId: string,
  status: "failed" | "interrupted",
  message?: string,
  errorInfo?: ProviderErrorInfo,
): void {
  const live = liveTurns.get(threadId);
  if (!live || live.parentBoundaryEmitted) {
    dropLiveTurn(threadId);
    return;
  }
  live.parentBoundaryEmitted = true;
  const flushed = closePendingAgentText(live);
  dropLiveTurn(threadId);
  emitDeltas(threadId, [
    ...flushed,
    ...(status === "failed" ? [finalProviderError(message ?? "OpenCode session error", errorInfo)] : []),
    {
      kind: "turn.boundary",
      status,
      ...liveTurnCheckpoint(live),
      ...(status === "failed" && message ? { error: { message } } : {}),
    },
  ]);
}

function rememberSteerTerminal(
  live: LiveTurn,
  terminal:
    | { kind: "idle" }
    | { kind: "error"; status: "failed" | "interrupted"; message: string },
): void {
  const restart = live.steerRestart;
  if (!restart) return;
  if (terminal.kind === "idle") {
    restart.idleSeen = true;
  } else {
    restart.lastError = {
      status: terminal.status,
      message: terminal.message,
      phase: restart.phase,
    };
  }
  debugLog(
    `steer terminal fact=${terminal.kind} phase=${restart.phase} ses=${live.sessionId}`,
  );
}

function clearOutage(stable = false): void {
  if (stableStreamTimer) clearTimeout(stableStreamTimer);
  if (outageTimer) clearTimeout(outageTimer);
  stableStreamTimer = undefined;
  outageTimer = undefined;
  outageNoticeDue = false;
  reconnectAttempts = 0;
  reconnectDelay = INITIAL_RETRY_MS;
  streamStable = stable;
  if (stable) {
    for (const live of liveTurns.values()) {
      clearResolvedRecoveryClock(live);
    }
  }
}

/** Stability alone must not erase the deadline of an unresolved turn. */
function clearResolvedRecoveryClock(live: LiveTurn): void {
  if (!streamStable || reconnectNeeded || live.recoveryUncertain || recoveryTimeout.isPending(live) || live.recoverySince === undefined) return;
  live.recoverySince = undefined;
  if (live.promptIssued || live.bindOnly) persistLiveRecovery(live);
}

function showOutageWarning(): void {
  outageNoticeDue = false;
  for (const [threadId, live] of liveTurns) {
    if (live.parentBoundaryEmitted || live.recoveryWarned || !live.recoveryUncertain) continue;
    live.recoveryWarned = true;
    emitDeltas(threadId, [{
      kind: "provider.warning",
      category: "general",
      summary: "OpenCode connection interrupted",
      details: "BB is reconnecting. Your task may still be running. Wait before sending the prompt again.",
      vouchedTurn: true,
    }]);
  }
}

function beginTurnRecovery(live: LiveTurn): void {
  // After an outage a child session may contain newer work. Its old identity
  // cannot authorize an interrupt against the whole session.
  live.stopEligibleChildIds.clear();
  live.stopEvidenceRevision = (live.stopEvidenceRevision ?? 0) + 1;
  live.stopRecoveryEvidence = undefined;
  live.stopOwnershipUncertain = true;
  if (!live.recoveryUncertain) {
    live.recoveryWarned = false;
    live.recoveryNotified = false;
    live.recoveryAttempt = false;
  }
  live.recoverMissedIdle = true;
  live.recovering = true;
  live.recoveryUncertain = true;
  live.idleSeen = false;
  if (!live.unknownInterruption && !live.interruptionReason) live.terminalEventId = undefined;
  live.recoveryPermissionsKnown = false;
  live.recoveryQuestionsKnown = false;
  if (live.recoveryTimer || live.recoveryWarned) return;
  live.recoveryTimer = setTimeout(() => {
    live.recoveryTimer = undefined;
    if (liveTurns.get(live.threadId) !== live || !live.recoveryUncertain || live.recoveryWarned) return;
    live.recoveryWarned = true;
    emitDeltas(live.threadId, [{
      kind: "provider.warning", category: "general", summary: "OpenCode connection interrupted",
      details: "BB is waiting for evidence about your task. It may still be running; wait before resending.", vouchedTurn: true,
    }]);
  }, OUTAGE_NOTICE_MS);
  live.recoveryTimer.unref?.();
}

/** A resumed status alone cannot authorize an interrupt of the whole session. */
function stopLogOwnsInput(
  log: Awaited<ReturnType<NonNullable<OpenCodeClient["sessionLog"]>>> | undefined,
  inputId: string | undefined,
): boolean {
  const delivered = deliveryIndex(log, inputId);
  if (!inputId || !log?.retained || delivered < 0 ||
      log.events.filter(event => event.type === "session.inbox.delivered" && event.data?.inboxID === inputId).length !== 1 ||
      hasLaterInput(log, delivered, inputId)) return false;
  return !log.events.slice(delivered + 1).some(event =>
    (event.type.startsWith("session.inbox.") &&
      (event.data?.inboxID !== inputId || event.type === "session.inbox.enqueued" || event.type === "session.inbox.delivery.changed")) ||
    event.type === "session.execution.succeeded" || event.type === "session.execution.failed" ||
    (event.type === "session.execution.interrupted" && event.data?.reason !== "shutdown"));
}

function confirmRecovery(
  live: LiveTurn,
  result: "resumed" | "completed" | "interaction",
  stopEvidence?: { active: OpenCodeClient; epoch: number; inputId: string },
): void {
  if (result === "resumed" && stopEvidence && client === stopEvidence.active &&
      connectionEpoch === stopEvidence.epoch && !reconnectNeeded &&
      liveTurns.get(live.threadId) === live && !live.stopping &&
      live.pollUserMessageId === stopEvidence.inputId) {
    live.stopRecoveryEvidence = { epoch: stopEvidence.epoch, inputId: stopEvidence.inputId };
    live.stopOwnershipUncertain = false;
  } else {
    live.stopRecoveryEvidence = undefined;
    live.stopOwnershipUncertain = true;
  }
  recoveryTimeout.recovered(live);
  live.recoveryUncertain = false;
  clearResolvedRecoveryClock(live);
  if (result === "resumed") void drainNativeSteers(live);
  if (live.recoveryTimer) clearTimeout(live.recoveryTimer);
  live.recoveryTimer = undefined;
  if (live.recoveryNotified || (!live.recoveryAttempt && !live.recoveryWarned)) return;
  live.recoveryNotified = true;
  const summary = result === "resumed" ? "OpenCode resumed work" : result === "completed" ? "OpenCode completed the task" : "OpenCode interaction restored";
  emitDeltas(live.threadId, [{ kind: "provider.warning", category: "general", summary, details: "BB is following the original task.", vouchedTurn: true }]);
  debugLog(`turn-recovery reason=${result} decision=confirmed`);
}

function showUnconfirmedStop(threadId: string): void {
  emitDeltas(threadId, [{
    kind: "provider.warning",
    category: "general",
    summary: "OpenCode stop unconfirmed",
    details: "BB cannot confirm the remote stop. OpenCode may resume before reconnecting; check the session before retrying or continuing.",
    vouchedTurn: true,
  }]);
}

function trackOutage(): void {
  streamStable = false;
  if (stableStreamTimer) clearTimeout(stableStreamTimer);
  stableStreamTimer = undefined;
  for (const childId of backgroundChildren.keys()) recoveringChildren.add(childId);
  for (const live of liveTurns.values()) {
    for (const childId of live.liveChildIds) recoveringChildren.add(childId);
  }
  for (const live of liveTurns.values()) {
    beginTurnRecovery(live);
    live.recoverySince ??= deps.now?.() ?? Date.now();
    if (live.promptIssued || live.bindOnly) persistLiveRecovery(live);
    recoveryTimeout.lost(live, live.recoverySince);
  }
  if (outageNoticeDue) showOutageWarning();
  if (outageTimer) return;
  // Keep the handle until stability is confirmed: one notice per outage.
  outageTimer = setTimeout(() => {
    if (stableStreamTimer) outageNoticeDue = true;
    else showOutageWarning();
  }, OUTAGE_NOTICE_MS);
  outageTimer.unref?.();
}

function cancelReconnect(): void {
  connectionEpoch += 1;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  reconnectPromise = undefined;
  ensurePromise = undefined;
  clearOutage();
  reconnectNeeded = false;
}

/** Recover subscriptions in the background without closing turns or replaying writes. */
function scheduleReconnect(): void {
  if (reconnectTimer || reconnectPromise || !dataDir) return;
  // Idle bridges can rediscover on the next command. Keep watching ongoing
  // work and unanswered interactions until recovery or bridge disposal.
  if (reconnectAttempts >= IDLE_RETRY_LIMIT && !liveTurns.size && !unconfirmedStops.size &&
      ![...pendingQuestion.values(), ...pendingPermission.values()].some(p => p.status === "pending")) {
    clearOutage();
    reconnectNeeded = false;
    return;
  }
  reconnectAttempts++;
  trackOutage();
  const epoch = connectionEpoch;
  const wait = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, MAX_RETRY_MS);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    const pending = (async () => {
      try {
        if (ensurePromise) await ensurePromise.catch(() => undefined);
        if (epoch !== connectionEpoch) return;
        reconnectNeeded = false;
        // A foreground request may already have rediscovered the service.
        if (!client) await attemptAttach(dataDir, epoch);
        const active = client;
        if (!active || epoch !== connectionEpoch) return;
        const gates = [...new Set([...sessions.values()].map((session) => session.cwd.trim()).filter(Boolean))];
        for (const directory of gates) recoveryStreamGates.set(directory, { active, events: [] });
        await resubscribeBoundDirectories(active);
        if (epoch !== connectionEpoch) return;
        if (reconnectNeeded) {
          dropSubscriptions();
          client = undefined;
          return;
        }
        // A response remains owned by the queue until the server confirms it.
        // An uncertain write is checked against the server before any retry.
        for (const [id, interaction] of [...pendingQuestion, ...pendingPermission]) {
          if (!interaction.response) continue;
          await deliverPendingResponse(id, interaction, active);
          if (epoch !== connectionEpoch || reconnectNeeded) return;
        }
        await Promise.all([...liveTurns.values()]
          .filter((live) => !live.parentBoundaryEmitted)
          .map((live) => reconcileActiveSession(live.sessionId)));
        await Promise.all([...unconfirmedStops.keys()].map(reconcileStoppedSession));
        for (const directory of gates) {
          const gate = recoveryStreamGates.get(directory);
          if (!gate || gate.active !== active) continue;
          const bufferedText = new Map<string, string>();
          while (gate.events.length && client === active && !reconnectNeeded && epoch === connectionEpoch) {
            const event = gate.events.shift()!;
            if (event.type === "session.next.text.delta") {
              const properties = event.properties as { sessionID?: unknown; textID?: unknown; delta?: unknown } | undefined;
              if (typeof properties?.sessionID === "string" && typeof properties.textID === "string" && typeof properties.delta === "string") {
                const key = `${properties.sessionID}\0${properties.textID}`;
                const previous = bufferedText.get(key) ?? "";
                const next = previous + properties.delta;
                bufferedText.set(key, next);
                const threadId = sessionToThread.get(properties.sessionID);
                const live = threadId ? liveTurns.get(threadId) : undefined;
                const channel = live?.mapState.textChannelByPart.get(properties.textID);
                const snapshot = channel ? live?.mapState.emittedText.get(channel) : undefined;
                if (snapshot && snapshot.startsWith(previous)) {
                  const overlap = Math.min(snapshot.length - previous.length, properties.delta.length);
                  if (snapshot.slice(previous.length, previous.length + overlap) === properties.delta.slice(0, overlap)) {
                    if (overlap === properties.delta.length) continue;
                    await onOpenCodeEvent({ ...event, properties: { ...properties, delta: properties.delta.slice(overlap) } });
                    continue;
                  }
                }
              }
            }
            await onOpenCodeEvent(event);
          }
          if (recoveryStreamGates.get(directory) === gate) recoveryStreamGates.delete(directory);
        }
      } catch {
        // Keep the live turn and its pending inputs: an unavailable service is
        // not an authoritative terminal event. Retry after backoff.
        if (epoch === connectionEpoch) {
          dropSubscriptions();
          client = undefined;
        }
      }
    })();
    reconnectPromise = pending;
    void pending.finally(() => {
      if (reconnectPromise !== pending) return;
      reconnectPromise = undefined;
      // Input can arrive while the history refresh is awaiting I/O, after
      // this attempt took its snapshot of pending interactions.
      if (epoch === connectionEpoch && (!client || [...sessions.values()].some((session) =>
        session.cwd.trim() && !subscriptions.has(session.cwd.trim()),
      ) || reconnectNeeded)) {
        dropSubscriptions();
        client = undefined;
        scheduleReconnect();
      } else if (epoch === connectionEpoch && client) {
        // subscribe() returns before a transport failure can reach the pump.
        stableStreamTimer = setTimeout(() => clearOutage(true), STABLE_STREAM_MS);
        stableStreamTimer.unref?.();
        for (const [id, interaction] of [...pendingQuestion, ...pendingPermission]) {
          if (interaction.response) void deliverPendingResponse(id, interaction, client);
        }
      }
    });
  }, wait);
  reconnectTimer.unref?.();
}

async function onStreamClosed(directory?: string): Promise<void> {
  debugLog(`sse off dir=${directory?.trim() || "-"}`);
  reconnectNeeded = true;
  // There may be multiple directory subscriptions on the same underlying
  // stream. Tear all down once; no stale handler may remove a new subscription.
  if (!reconnectTimer && !reconnectPromise) {
    connectionEpoch += 1;
    ensurePromise = undefined;
    dropSubscriptions();
    client = undefined;
    scheduleReconnect();
  }
}

async function ensureSubscribed(
  active: OpenCodeClient,
  directory?: string,
): Promise<void> {
  const key = directory?.trim() ?? "";
  if (!key || subscriptions.has(key)) return;
  const generation = subscriptionGeneration;
  const pending = {
    unsubscribe() {
      /* pending */
    },
  };
  subscriptions.set(key, pending);
  try {
    let overloaded = false;
    let lastMetricAt = 0;
    const pump = new OrderedEventPump(
      async (event) => {
        if (generation !== subscriptionGeneration) return;
        if (event.type === "server.disconnected") {
          await onStreamClosed(key);
          return;
        }
        const gate = recoveryStreamGates.get(key);
        if (gate?.active === active) {
          gate.events.push(event);
          return;
        }
        await onOpenCodeEvent(event);
      },
      {
        onError() {
          unknownLogLines.push("event-handler-error");
        },
        onOverload(stats) {
          overloaded = true;
          debugLog(
            `event backlog dir=${key} depth=${stats.peakDepth} handled=${stats.handled} coalesced=${stats.coalesced} dropped=${stats.dropped} maxAgeMs=${stats.maxQueueAgeMs}`,
          );
        },
        async onIdle(stats) {
          const now = deps.now?.() ?? Date.now();
          if (now - lastMetricAt >= HISTORY_METRIC_INTERVAL_MS) {
            lastMetricAt = now;
            debugLog(
              `event metrics dir=${key} enqueued=${stats.enqueued} handled=${stats.handled} peakDepth=${stats.peakDepth} maxAgeMs=${stats.maxQueueAgeMs} maxHandlerMs=${stats.maxHandlerMs} coalesced=${stats.coalesced} dropped=${stats.dropped}`,
            );
          }
          if (!overloaded) return;
          overloaded = false;
          const sessionIds = [...liveTurns.values()]
            .filter(
              (live) =>
                !live.parentBoundaryEmitted && boundDirectory(live.sessionId) === key,
            )
            .map((live) => live.sessionId);
          debugLog(
            `event reconcile dir=${key} sessions=${sessionIds.length}`,
          );
          await Promise.all(sessionIds.map(reconcileActiveSession));
        },
      },
    );
    const sub = await active.subscribe((event) => pump.enqueue(event), key);
    if (generation !== subscriptionGeneration) {
      pump.close();
      sub.unsubscribe();
      return;
    }
    subscriptions.set(key, {
      unsubscribe() {
        pump.close();
        sub.unsubscribe();
      },
    });
    debugLog(`sse on dir=${key}`);
  } catch (error) {
    if (subscriptions.get(key) === pending) subscriptions.delete(key);
    throw error;
  }
}

function subscribeInBackground(active: OpenCodeClient, directory?: string): void {
  const generation = subscriptionGeneration;
  const pending = directory ? ensureSubscribed(active, directory) : resubscribeBoundDirectories(active);
  void pending.catch((error) => {
    if (generation !== subscriptionGeneration || active !== client) return;
    debugLog(`sse subscribe=failed cause=${error instanceof Error ? error.name : "unknown"}`);
    void onStreamClosed(directory);
  });
}

async function resubscribeBoundDirectories(
  active: OpenCodeClient,
): Promise<void> {
  const dirs = new Set(
    [...sessions.values()]
      .map((session) => session.cwd.trim())
      .filter(Boolean),
  );
  for (const directory of dirs) {
    await ensureSubscribed(active, directory);
  }
}

function requireSessionId(sessionId: string | undefined, action: string): string {
  if (typeof sessionId === "string" && sessionId.length > 0) return sessionId;
  throw new Error(`OpenCode ${action} returned no session id`);
}

function bindSession(threadId: string, session: BoundSession): void {
  requireSessionId(session.sessionId, "bind");
  if (session.verifyReattachedInput) restoreRetryGuard(session);
  sessions.set(threadId, session);
  sessionToThread.set(session.sessionId, threadId);
  if (!lastRevertCursors.has(session.sessionId)) {
    lastRevertCursors.set(session.sessionId, null);
  }
  notify(BRIDGE_NOTIFICATION_METHODS.threadIdentity, {
    threadId,
    providerThreadId: session.sessionId,
  });
  startTitlePoller();
  void syncSessionTitle(session.sessionId);
  watchEnsureTitle(session.sessionId);
  if (client && session.cwd) {
    subscribeInBackground(client, session.cwd);
  }
}

async function reconcileActiveSession(sessionId: string): Promise<void> {
  if (pollInFlight.has(sessionId)) return;
  pollInFlight.add(sessionId);
  try {
    const active = client;
    const threadId = sessionToThread.get(sessionId);
    const live = threadId ? liveTurns.get(threadId) : undefined;
    if (active && live?.recovering && !reconnectNeeded) {
      const epoch = connectionEpoch;
      try {
        await active.getSession(sessionId);
      } catch (error) {
        if (isMissingSession(error) && client === active && connectionEpoch === epoch &&
            !reconnectNeeded && threadId && liveTurns.get(threadId) === live) {
          debugLog("turn-recovery reason=missing-session decision=failed");
          closeLiveTurn(threadId, "failed", "OpenCode session not found; no replacement was created.");
        }
        return;
      }
    }
    if (active && live?.restoringPlugin && live.pollUserMessageId) {
      try {
        const history = await readRecoveryHistory(active, sessionId, "restart-interaction", live.pollUserMessageId);
        const owned = history.some(message => message.info.id === live.pollUserMessageId && message.info.role === "user") && lastUserBelongsToTurn(live, history);
        live.restoredOwnershipUncertain = !owned;
        live.restoredInteractionSafe = owned && await active.sessionIsRunning(sessionId, boundDirectory(sessionId));
      } catch { live.restoredInteractionSafe = false; }
      if (client !== active || !threadId || liveTurns.get(threadId) !== live || reconnectNeeded) return;
    }
    if (active && !reconnectNeeded) {
      for (const [id, pending] of [...pendingQuestion, ...pendingPermission]) {
        if (pending.sessionId !== sessionId || !pending.response) continue;
        await deliverPendingResponse(id, pending, active);
        if (client !== active || reconnectNeeded) return;
      }
    }
    await syncSessionTitle(sessionId);
    await syncPendingPermissions(sessionId);
    await syncPendingQuestions(sessionId);
    await syncLiveTurnParts(sessionId);
    await syncSessionRevert(sessionId);
    await syncSessionTodos(sessionId);
  } finally {
    pollInFlight.delete(sessionId);
  }
}

/** Confirm a terminal for the stopped prompt from the public ordered log only. */
async function reconcileStoppedSession(sessionId: string): Promise<void> {
  const stop = unconfirmedStops.get(sessionId);
  const active = client;
  if (!stop || stop.checking || stop.ambiguousWrite || stop.initialPromptInFlight || !stop.inputId || !active?.sessionLog || reconnectNeeded) return;
  stop.checking = true;
  const epoch = connectionEpoch;
  try {
    const log = await active.sessionLog(sessionId);
    if (!log.retained || client !== active || connectionEpoch !== epoch || reconnectNeeded ||
        unconfirmedStops.get(sessionId) !== stop) return;
    const input = log.events.findIndex((event) =>
      event.type === "session.inbox.delivered" && event.data?.inboxID === stop.inputId);
    if (input < 0) return;
    for (const event of log.events.slice(input + 1)) {
      if (event.type === "session.inbox.delivered") return;
      // An execution start after shutdown is a different attempt. Without a
      // per-execution identity it is not proof that its terminal belongs to
      // the stopped request rather than another client's work.
      if (event.type === "session.execution.started" ||
          (event.type === "session.execution.interrupted" && event.data?.reason === "shutdown")) return;
      const outcome = terminalOutcome(event);
      if (!outcome) continue;
      if (!event.id?.startsWith("evt_")) return;
      const history = await readRecoveryHistory(active, sessionId, "stop-verification", stop.inputId);
      if (client !== active || connectionEpoch !== epoch || reconnectNeeded ||
          unconfirmedStops.get(sessionId) !== stop) return;
      const inputIndex = history.findIndex((message) => message.info.id === stop.inputId && message.info.role === "user");
      if (inputIndex < 0) return;
      const tail = history.slice(inputIndex + 1);
      const marker = tail.findIndex((message) => message.info.id === event.id!.replace(/^evt_/, "msg_") &&
        message.info.role === "idle" && message.info.outcome === outcome);
      if (marker < 0 || tail.slice(0, marker).some((message) => message.info.role === "user" || message.info.role === "idle")) return;
      const remainder = tail.slice(marker + 1);
      const nextUser = remainder.findIndex((message) => message.info.role === "user");
      if ((nextUser < 0 ? remainder : remainder.slice(0, nextUser)).some((message) => message.info.role === "idle")) return;
      unconfirmedStops.delete(sessionId);
      retireRecoveryRecord(stop.threadId);
      emitDeltas(stop.threadId, [{
        kind: "provider.warning",
        category: "general",
        summary: outcome === "succeeded" ? "OpenCode completed after Stop" : outcome === "failed" ? "OpenCode failed after Stop" : "OpenCode interruption confirmed",
        details: "The original task is no longer running. Check the OpenCode session for its final state.",
        vouchedTurn: true,
      }]);
      debugLog(`stop-verification decision=${outcome === "succeeded" ? "completed" : outcome}`);
      return;
    }
  } catch {
    // Missing or unavailable evidence never confirms a stop.
  } finally {
    stop.checking = false;
  }
}

function startTitlePoller(): void {
  if (titleTimer) return;
  titleTimer = setInterval(() => {
    // SSE drives idle sessions. Poll only active/recovering turns as a bounded
    // watchdog for missed provider events.
    const activeSessionIds = new Set(
      [...liveTurns.values()]
        .filter((live) => !live.parentBoundaryEmitted)
        .map((live) => live.sessionId),
    );
    for (const pending of pendingPermission.values()) {
      activeSessionIds.add(pending.sessionId);
    }
    for (const pending of pendingQuestion.values()) {
      activeSessionIds.add(pending.sessionId);
    }
    void Promise.all([...activeSessionIds].map(reconcileActiveSession));
    void Promise.all([...unconfirmedStops.keys()].map(reconcileStoppedSession));
    if (client && !reconnectNeeded) {
      const active = client;
      for (const [id, terminal] of pendingChildTerminals) void settleObservedChild(id, terminal, active);
    }
  }, 800);
  titleTimer.unref?.();
}

function hasStreamedAgentText(live: LiveTurn): boolean {
  return [...live.mapState.emittedText.keys()].some(
    (key) => !key.startsWith("reasoning:"),
  );
}

function currentAssistantMessages(
  live: LiveTurn,
  messages: readonly HydrateMessage[],
): HydrateMessage[] {
  if (live.bindOnly) {
    if (live.pollUserMessageId) {
      const start = messages.findIndex(message => message.info.role === "user" && message.info.id === live.pollUserMessageId);
      if (start < 0) return [];
      const tail = messages.slice(start + 1);
      const end = tail.findIndex(message => message.info.role === "user" || message.info.role === "idle");
      return (end < 0 ? tail : tail.slice(0, end)).filter(message => message.info.role === "assistant");
    }
    if (live.recovering) return [];
    return messages.filter((message) => message.info.role === "assistant");
  }
  if (live.slashCommand) {
    const tail = slashCommandTail(live.slashCommand, messages);
    if (!tail) return [];
    const user = live.pollUserMessageId ?? live.slashCommand.messageId;
    const index = user ? tail.findIndex((message) => message.info.id === user) : -1;
    if (user && index < 0) return [];
    return user
      ? assistantsAfterLastUser(tail.slice(index))
      : tail.filter((message) => message.info.role === "assistant");
  }
  const userMessageId = live.pollUserMessageId;
  if (!userMessageId) return assistantsAfterLastUser(messages);
  const boundary = messages.findIndex(
    (message) =>
      message.info.role === "user" && message.info.id === userMessageId,
  );
  if (boundary < 0) return [];
  if (live.recovering || live.admittedNativeSteers?.size) {
    const tail = messages.slice(boundary + 1);
    const end = tail.findIndex((message) => message.info.role === "idle" ||
      (message.info.role === "user" && !live.admittedNativeSteers?.has(String(message.info.id))));
    return (end < 0 ? tail : tail.slice(0, end)).filter((message) => message.info.role === "assistant");
  }
  if (
    messages
      .slice(boundary + 1)
      .some((message) => message.info.role === "user" && !live.admittedNativeSteers?.has(String(message.info.id)))
  ) {
    return [];
  }
  return messages
    .slice(boundary + 1)
    .filter((message) => message.info.role === "assistant");
}

function lastUserBelongsToTurn(live: LiveTurn, messages: readonly HydrateMessage[]): boolean {
  const last = lastUserMessageId(messages);
  return last === live.pollUserMessageId || Boolean(last && live.admittedNativeSteers?.has(last));
}

/** A missing baseline in a bounded history is unknown, never a new command. */
function slashCommandTail(
  slash: SlashCommandState,
  messages: readonly HydrateMessage[],
): HydrateMessage[] | undefined {
  if (slash.emptyHistory) return [...messages];
  if (!slash.previousMessageId) return undefined;
  const index = messages.findIndex((message) => message.info.id === slash.previousMessageId);
  return index < 0 ? undefined : messages.slice(index + 1);
}

function closePendingAgentText(live: LiveTurn): ThreadDelta[] {
  const deltas: ThreadDelta[] = [];
  for (const [id, text] of live.textBuffers) {
    if (live.mapState.closedTextChannels.has(id)) continue;
    deltas.push(...closeText(id, text));
    live.mapState.closedTextChannels.add(id);
  }
  live.textBuffers.clear();
  for (const [id, text] of live.mapState.emittedText) {
    if (id.startsWith("reasoning:") || live.mapState.closedTextChannels.has(id)) continue;
    deltas.push(...closeText(id, text));
    live.mapState.closedTextChannels.add(id);
  }
  return deltas;
}

export async function syncLiveTurnParts(sessionId: string): Promise<boolean> {
  if (!client) return false;
  const threadId = sessionToThread.get(sessionId);
  if (!threadId) return false;
  const live = liveTurns.get(threadId);
  if (!live || live.parentBoundaryEmitted || live.sessionId !== sessionId) {
    return false;
  }
  const active = client;
  const epoch = connectionEpoch;
  const stopEvidenceRevision = live.stopEvidenceRevision;
  try {
    const stillCurrent = () => connectionIsCurrent(active, epoch) &&
      liveTurns.get(threadId) === live && !live.parentBoundaryEmitted;
    const messages = live.recovering
      ? await readRecoveryHistory(active, sessionId, "live", live.pollUserMessageId)
      : await readSessionMessages(active, sessionId, "live", RECONCILE_HISTORY_LIMIT);
    if (!stillCurrent()) return false;
    if (live.stopRecoveryEvidence) {
      const start = messages.findIndex(message => message.info.id === live.stopRecoveryEvidence?.inputId && message.info.role === "user");
      if (start < 0 || messages.slice(start + 1).some(message => message.info.role === "user" || message.info.role === "idle")) {
        live.stopEvidenceRevision = (live.stopEvidenceRevision ?? 0) + 1;
        live.stopRecoveryEvidence = undefined;
        live.stopOwnershipUncertain = true;
      }
    }
    await reconcileNativeSteers(active, live, messages);
    if (!stillCurrent()) return false;
    // Do not guess whether previously streamed bytes were already shown.
    if (!restoreLiveOutput(live, messages)) return false;
    if (live.pollUserMessageId && !live.restoredOwnershipUncertain && !live.restoredPermissionUncertain && !live.restoredQuestionUncertain &&
        live.recoveryPermissionsKnown && live.recoveryQuestionsKnown) live.restoringPlugin = false;
    const leftovers: ThreadDelta[] = [];
    for (const message of messages) {
      if (message.info.role === "user" && typeof message.info.id === "string") {
        live.userMessageIds.add(message.info.id);
      }
    }
    const slashTail = live.slashCommand
      ? slashCommandTail(live.slashCommand, messages)
      : undefined;
    if (live.slashCommand) {
      const newUserId = slashTail?.find((message) =>
        message.info.role === "user" && typeof message.info.id === "string",
      )?.info.id;
      if (newUserId && live.slashCommand.accepted) {
        live.slashCommand.messageId = newUserId;
        live.pollUserMessageId ??= newUserId;
        live.turnUserMessageId ??= newUserId;
      }
      if (!slashTail) return false;
      // The command API exposes no correlation ID; other clients' activity
      // cannot prove an ambiguously delivered command was accepted.
      if (!live.slashCommand.accepted) return false;
    }
    // Poll only after OpenCode has persisted the exact user message dispatched
    // for this BB turn. A bounded tail may contain only assistant step messages,
    // so inferring this boundary from prior history can remint an older turn.
    if (
      live.promptIssued &&
      !live.bindOnly &&
      (!live.recovering && !live.admittedNativeSteers?.size && !live.pendingNativeSteers?.length && !live.uncertainNativeSteer && (live.slashCommand
        ? Boolean(live.pollUserMessageId && lastUserMessageId(messages) !== live.pollUserMessageId)
        : (!live.pollUserMessageId || lastUserMessageId(messages) !== live.pollUserMessageId)))
    ) {
      return false;
    }
    const assistantMessages = currentAssistantMessages(live, messages);
    // ponytail: SSE already painted this turn; persist part ids differ and remint new BB items
    const streamedText = hasStreamedAgentText(live);
    for (const message of assistantMessages) {
      for (const part of message.parts) {
        rememberTaskChild(live, part);
        if (live.recovering && part.type === "text" && part.id && !live.mapState.textChannelByPart.has(part.id)) {
          // V2 text IDs are stable across live events and history. Identical
          // text in a different step is not a replay of an earlier part.
          live.mapState.textChannelByPart.set(part.id, `assistant:${live.mapState.nextTextSeq++}`);
        }
        if (!live.recovering && part.type === "text" && part.id?.startsWith("msg_") && typeof part.text === "string" &&
            !live.streamTextSeen?.has(part.id) && !live.mapState.textChannelByPart.has(part.id)) {
          (live.historyTextCandidates ??= new Set()).add(part.id);
          if (live.streamTextStarted?.has(part.id)) {
            (live.historyTextAhead ??= new Map()).set(part.id, { snapshot: part.text, received: "" });
          }
        }
        const ahead = part.id ? live.historyTextAhead?.get(part.id) : undefined;
        if (ahead && typeof part.text === "string" && part.text.startsWith(ahead.snapshot)) ahead.snapshot = part.text;
        if (streamedText && !live.recovering && (part.type === "text" || part.type === "text-delta")) {
          continue;
        }
        leftovers.push(
          ...mapPartDelta({
            state: live.mapState,
            part,
            sessionId,
          }),
        );
        void maybeCardQuestionFromPart(
          sessionId,
          part as Record<string, unknown>,
        );
      }
    }
    try {
      const children = await client.sessionChildren(sessionId);
      for (const child of children) {
        const newlyObserved = !live.liveChildIds.has(child.id);
        live.liveChildIds.add(child.id);
        if (newlyObserved && (live.promptIssued || live.bindOnly)) persistLiveRecovery(live);
        if (!live.childWork.has(child.id)) {
          for (const message of messages) {
            for (const part of message.parts) {
              if (taskChildSessionId(part) === child.id) {
                rememberTaskChild(live, part);
              }
            }
          }
        }
        if (!live.childWork.has(child.id)) continue;
        const childMessages = await readSessionMessages(
          client,
          child.id,
          "child-live",
          RECONCILE_HISTORY_LIMIT,
        );
        leftovers.push(
          ...projectChildParts(
            live,
            child.id,
            childMessages.flatMap((message) =>
              message.parts.map((part) => part as Record<string, unknown>),
            ),
          ),
        );
      }
    } catch {
      /* children are best-effort; parent leftovers still apply */
    }
    if (!stillCurrent()) return false;
    await maybeFailUncardedWrite(sessionId, messages);
    if (!stillCurrent()) return false;
    if (leftovers.length > 0) {
      if (live.promptIssued || live.bindOnly) persistLiveRecovery(live);
      emitDeltas(threadId, leftovers);
    }
    await completeBindOnlyIfIdle(threadId, sessionId, messages);
    const current = liveTurns.get(threadId);
    if (current?.bindOnly && current.recoveryUncertain && current.pollUserMessageId &&
        lastUserBelongsToTurn(current, messages) && messages.some(message => message.info.id === current.pollUserMessageId)) {
      try {
        const inbox = await active.sessionInbox?.(sessionId);
        const log = await active.sessionLog?.(sessionId);
        const delivered = deliveryIndex(log, current.pollUserMessageId);
        const newer = hasLaterInput(log, delivered, current.pollUserMessageId);
        if (log?.retained && delivered >= 0 && !newer && Array.isArray(inbox) && !inbox.length &&
            await active.sessionIsRunning(sessionId, boundDirectory(sessionId)) && stillCurrent()) confirmRecovery(current, "resumed");
      } catch { /* Activity is not known. */ }
    }
    if (current?.bindOnly && current.recovering && current.recoveryPermissionsKnown && current.recoveryQuestionsKnown &&
        !current.restoredAmbiguousWrite && !current.restoredPermissionUncertain && !current.restoredQuestionUncertain && active.sessionLog) {
      // Bind-only children were started by OpenCode, so the bridge has no
      // preallocated input ID. Do not equate the latest session result with
      // the original child unless its input identity was observed beforehand.
      try {
        if (!current.pollUserMessageId) return leftovers.length > 0;
        const log = await active.sessionLog(sessionId);
        const last = log.events.at(-1);
        const outcome = terminalOutcome(last);
        const marker = last?.id?.replace(/^evt_/, "msg_");
        const inbox = await active.sessionInbox?.(sessionId);
        const running = await active.sessionIsRunning(sessionId, boundDirectory(sessionId));
        const waiting = [...pendingQuestion.values(), ...pendingPermission.values()].some(p => p.threadId === threadId && (p.status === "pending" || p.response));
        const delivered = deliveryIndex(log, current.pollUserMessageId);
        const laterInput = hasLaterInput(log, delivered, current.pollUserMessageId);
        if (stillCurrent() && log.retained && delivered >= 0 && !laterInput && last?.id?.startsWith("evt_") && outcome && Array.isArray(inbox) && !inbox.length && !running && !waiting &&
            messages.some(message => message.info.id === marker && message.info.role === "idle" && message.info.outcome === outcome)) {
          void settleObservedChild(sessionId, { eventId: last.id, outcome, error: last.data?.error }, active);
        }
      } catch { /* Missing evidence leaves the observed child open. */ }
    }
    const promptPresent = current?.slashCommand
      ? current.slashCommand.accepted && Boolean(slashTail?.length) &&
        (!current.pollUserMessageId || messages.some((message) => message.info.id === current.pollUserMessageId))
      : current?.pollUserMessageId &&
        messages.some((message) => message.info.id === current.pollUserMessageId);
    if (current?.ambiguousInitialPrompt && promptPresent) {
      current.ambiguousInitialPrompt = false;
      current.handoffBlocked = false;
    }
    if (current?.recovering && !current.bindOnly && current.recoveryUncertain && promptPresent && client === active &&
          lastUserBelongsToTurn(current, messages)) {
      try {
        const inputId = current.pollUserMessageId;
        const inputVersion = current.inputVersion;
        const inputIndex = messages.findIndex(message => message.info.id === inputId && message.info.role === "user");
        const noLaterBoundary = inputIndex >= 0 && !messages.slice(inputIndex + 1).some(message =>
          message.info.role === "user" || message.info.role === "idle");
        const log = noLaterBoundary && active.sessionLog ? await active.sessionLog(sessionId).catch(() => undefined) : undefined;
        const owned = inputId && noLaterBoundary && stopLogOwnsInput(log, inputId);
        if (await active.sessionIsRunning(sessionId, boundDirectory(sessionId)) && current.inputVersion === inputVersion &&
            liveTurns.get(threadId) === current && connectionIsCurrent(active, epoch)) {
          confirmRecovery(current, "resumed", owned && current.stopEvidenceRevision === stopEvidenceRevision
            ? { active, epoch, inputId } : undefined);
        }
      } catch { /* An unavailable activity snapshot is not evidence. */ }
    }
    // A projected terminal is ordered after its input. Neither an idle status
    // nor a completed model step proves the execution itself has finished.
    let confirmedRecoveredSuccess = false;
    if (current?.recovering && current.promptIssued && !current.handoffBlocked && !current.uncertainNativeSteer && !current.restoredAmbiguousWrite &&
        !current.restoredPermissionUncertain && !current.restoredQuestionUncertain &&
        ![...(current.restartSteers?.values() ?? [])].some(steer => !steer.admitted) &&
        !current.steerWritesInFlight && promptPresent) {
      // Held prompts have not been sent to OpenCode, so they do not prevent
      // correlating the current execution's terminal. They remain held until
      // success and the idle check below permit the existing handoff.
      if (current.steerWrites || current.dispatchingQueued || current.settling) return leftovers.length > 0;
      const inputVersion = current.inputVersion;
      const inputId = current.pollUserMessageId;
      const inputIndex = messages.findIndex(message => message.info.id === current.pollUserMessageId);
      const tail = messages.slice(inputIndex + 1);
      const expectedTerminal = current.terminalEventId?.replace(/^evt_/, "msg_");
      let terminal = tail.find(message => message.info.role === "idle" &&
        (!expectedTerminal || message.info.id === expectedTerminal));
      let terminalEvidence: { reason?: InterruptionReason } | undefined;
      if (current.unknownInterruption) {
        const unknownIndex = expectedTerminal ? tail.findIndex(message => message.info.id === expectedTerminal) : -1;
        terminal = undefined;
        for (const candidate of tail.slice(Math.max(0, unknownIndex))) {
          if (candidate.info.role === "user" && !current.admittedNativeSteers?.has(String(candidate.info.id))) break;
          if (candidate.info.role !== "idle") continue;
          const evidence = await retainedRecognizedTerminal(active, sessionId, current.pollUserMessageId!, candidate, current.terminalEventId, current.admittedNativeSteers);
          if (evidence) { terminal = candidate; terminalEvidence = evidence; break; }
        }
      } else if (terminal && expiredTerminalEvents.get(sessionId)?.size) {
        const eventId = terminal.info.id?.replace(/^msg_/, "evt_");
        // A public terminal after the new input is sufficient when the log is
        // not retained. If a log is retained, it must agree (checked below).
        if (eventId && !expiredTerminalEvents.get(sessionId)?.has(eventId)) {
          const needsReason = terminal.info.outcome === "interrupted" &&
            !(terminal.info.id === expectedTerminal && current.interruptionReason);
          let retained = false;
          try { retained = (await active.sessionLog?.(sessionId))?.retained === true; } catch { /* use public history */ }
          terminalEvidence = needsReason || retained
            ? await retainedRecognizedTerminal(active, sessionId, current.pollUserMessageId!, terminal, undefined, current.admittedNativeSteers)
            : {};
        }
      } else if (terminal?.info.outcome === "interrupted" &&
          !(terminal.info.id === expectedTerminal && current.interruptionReason)) {
        // The terminal event may have been lost along with the stream. An
        // idle projection does not carry its reason; recover it only from the
        // matching, ordered public execution event.
        terminalEvidence = await retainedRecognizedTerminal(active, sessionId, current.pollUserMessageId!, terminal, undefined, current.admittedNativeSteers);
      }
      // An interruption found only in history can remain unresolved while a
      // later execution finishes. Require ordered log evidence before moving
      // past that marker, and never cross an unrelated user input.
      if (terminal?.info.outcome === "interrupted" && !terminalEvidence?.reason &&
          !(terminal.info.id === expectedTerminal && current.interruptionReason) && !current.unknownInterruption) {
        const unknownEventId = terminal.info.id?.startsWith("msg_") ? terminal.info.id.replace(/^msg_/, "evt_") : undefined;
        const remaining = tail.slice(tail.indexOf(terminal) + 1);
        terminal = undefined;
        terminalEvidence = undefined;
        if (unknownEventId) {
          for (const candidate of remaining) {
            if (candidate.info.role === "user" && !current.admittedNativeSteers?.has(String(candidate.info.id))) break;
            if (candidate.info.role !== "idle" ||
                (candidate.info.id && expiredTerminalEvents.get(sessionId)?.has(candidate.info.id.replace(/^msg_/, "evt_")))) continue;
            const evidence = await retainedRecognizedTerminal(active, sessionId, current.pollUserMessageId!, candidate, unknownEventId, current.admittedNativeSteers);
            if (evidence) { terminal = candidate; terminalEvidence = evidence; break; }
          }
        }
      }
      if (client !== active || connectionEpoch !== epoch || reconnectNeeded || liveTurns.get(threadId) !== current) return leftovers.length > 0;
      if (terminal && current.recoveryPermissionsKnown && current.recoveryQuestionsKnown &&
          (!current.unknownInterruption || terminalEvidence) &&
          (!expiredTerminalEvents.get(sessionId)?.size || Boolean(terminalEvidence)) &&
          !tail.slice(0, tail.indexOf(terminal)).some(message => message.info.role === "user" &&
            !current.admittedNativeSteers?.has(String(message.info.id)))) {
        if (!await retainedLogAllowsTerminal(active, sessionId, current.pollUserMessageId!, terminal, current.admittedNativeSteers)) return leftovers.length > 0;
        if (client !== active || connectionEpoch !== epoch || reconnectNeeded || liveTurns.get(threadId) !== current ||
            !current.recovering || current.pollUserMessageId !== inputId || current.dispatchingQueued || current.settling) return leftovers.length > 0;
        const awaitingReply = [...pendingQuestion.values(), ...pendingPermission.values()].some(
          (interaction) => interaction.threadId === threadId && interaction.status === "pending",
        );
        if (awaitingReply) return leftovers.length > 0;
        // A terminal from an older execution must not close currently active
        // work (or a new native continuation); inability to verify stays open.
        try {
          if (await active.sessionIsRunning(sessionId, boundDirectory(sessionId))) return leftovers.length > 0;
        } catch { return leftovers.length > 0; }
        if (client !== active || connectionEpoch !== epoch || reconnectNeeded || liveTurns.get(threadId) !== current || current.stopping) return leftovers.length > 0;
        if (!current.recovering || current.pollUserMessageId !== inputId || current.dispatchingQueued || current.settling ||
            current.inputVersion !== inputVersion || current.steerWrites || current.steerWritesInFlight || current.uncertainNativeSteer || current.handoffBlocked) return leftovers.length > 0;
        if (current.pendingNativeSteers?.length) {
          current.pendingNativeSteers = [];
          emitDeltas(threadId, [{ kind: "provider.warning", category: "general", summary: "Follow-up was not delivered",
            details: "The original task finished before the correction could be sent. Review the result before continuing.", vouchedTurn: true }]);
        }
        if (terminal.info.outcome === "succeeded") {
          // A correlated terminal proves an earlier ambiguous prompt arrived.
          current.promptAccepted = true;
          retireRetryGuardForLive(current, true);
          confirmRecovery(current, "completed");
          current.recovering = false;
          current.idleSeen = true;
          confirmedRecoveredSuccess = true;
        } else if (terminal.info.outcome === "failed" || terminal.info.outcome === "interrupted") {
          const reason = terminal.info.outcome === "interrupted"
            ? (terminalEvidence?.reason ?? (terminal.info.id === expectedTerminal ? current.interruptionReason : undefined))
            : undefined;
          if (terminal.info.outcome === "interrupted" && !reason) return leftovers.length > 0;
          const described = describeSessionError(terminal.info.error);
          let errorInfo = terminal.info.outcome === "failed"
            ? await confirmedRetryableFailure(active, current, terminal)
            : undefined;
          if (client !== active || connectionEpoch !== epoch || reconnectNeeded || liveTurns.get(threadId) !== current || current.stopping) return leftovers.length > 0;
          if (!current.recovering || current.pollUserMessageId !== inputId || current.dispatchingQueued || current.settling ||
              current.inputVersion !== inputVersion || current.steerWrites || current.steerWritesInFlight || current.uncertainNativeSteer || current.pendingNativeSteers?.length || current.handoffBlocked) return leftovers.length > 0;
          if (terminal.info.outcome === "failed" && nativeRecoveryExhausted(terminal.info.error)) {
            emitDeltas(threadId, [{ kind: "provider.warning", category: "general", summary: "OpenCode recovery exhausted", details: "Automatic recovery stopped. Check the session before manually choosing Retry or Continue.", vouchedTurn: true }]);
          }
          if (errorInfo && current.pollUserMessageId && terminal.info.id) {
            const bound = sessions.get(threadId);
            if (!bound || bound.sessionId !== sessionId || !persistRetryGuard(bound, { inputId: current.pollUserMessageId, markerId: terminal.info.id })) errorInfo = undefined;
          }
          if (reason) {
            emitDeltas(threadId, [{ kind: "provider.warning", category: "general", summary: "OpenCode execution interrupted",
              details: `OpenCode reported the interruption reason: ${reason}.`, vouchedTurn: true }]);
            debugLog(`turn-recovery reason=${reason} decision=interrupted`);
          }
          if (current.pendingPrompts.length) {
            const ids = current.pendingPrompts.map(prompt => prompt.clientRequestId).filter(Boolean).join(", ");
            emitDeltas(threadId, [{ kind: "provider.warning", category: "general", summary: "Queued input not delivered",
              details: `The original task ended before the held input was sent. Review the unaccepted input before resending. Held request IDs: ${ids || "unavailable"}`,
              vouchedTurn: true }]);
          }
          closeLiveTurn(threadId, terminal.info.outcome === "failed" ? "failed" : "interrupted", described.message, errorInfo);
          return leftovers.length > 0;
        }
      }
    }
    if (current?.idleSeen && !current.handoffBlocked && client) {
      current.idleSeen = false;
      if (confirmedRecoveredSuccess && expiredTerminalEvents.get(sessionId)?.size) {
        await settleIssuedTurn(threadId, sessionId, active);
        return leftovers.length > 0;
      }
      await onOpenCodeEvent({ type: "session.idle", properties: { sessionID: sessionId } });
      return leftovers.length > 0;
    }
    if (current?.steerRestart?.phase === "running") {
      await settleIssuedTurn(threadId, sessionId, client);
    }
    return leftovers.length > 0;
  } catch {
    return false;
  }
}

/** Recover a recognized terminal and its reason from the ordered public log. */
async function retainedRecognizedTerminal(
  active: OpenCodeClient, sessionId: string, inputId: string, marker: HydrateMessage, unknownEventId?: string, steers?: ReadonlySet<string>,
): Promise<{ reason?: InterruptionReason } | undefined> {
  const markerId = marker.info.id;
  if (!active.sessionLog || !markerId?.startsWith("msg_")) return undefined;
  try {
    const log = await active.sessionLog(sessionId);
    if (!log.retained) return undefined;
    const evidence = correlatedTerminal(log, inputId, markerId, steers, unknownEventId);
    return evidence?.outcome === marker.info.outcome ? evidence : undefined;
  } catch { return undefined; }
}

/** Use ordered public events when retained. A missing or unavailable log is not negative evidence. */
async function retainedLogAllowsTerminal(active: OpenCodeClient, sessionId: string, inputId: string, marker: HydrateMessage, steers?: ReadonlySet<string>): Promise<boolean> {
  if (!active.sessionLog) return true;
  try {
    const log = await active.sessionLog(sessionId);
    if (!log.retained) return true;
    const evidence = correlatedTerminal(log, inputId, marker.info.id, steers);
    return !!evidence && evidence.outcome === marker.info.outcome;
  } catch {
    return true;
  }
}

export async function syncSessionRevert(sessionId: string): Promise<boolean> {
  if (!client) return false;
  const threadId = sessionToThread.get(sessionId);
  if (!threadId) return false;
  try {
    const session = await client.getSession(sessionId);
    const cursor = revertMessageIdOf(session) ?? null;
    if (lastRevertCursors.get(sessionId) === cursor) return false;
    lastRevertCursors.set(sessionId, cursor);
    // The BB event log is append-only: replaying retained provider messages
    // here duplicates the visible prefix instead of replacing the old suffix.
    // The app projects the reversible suffix from the authoritative cursor;
    // normal resume hydration remains responsible for a newly bound session.
    return true;
  } catch {
    return false;
  }
}

export async function syncSessionTitle(sessionId: string): Promise<boolean> {
  if (!client) return false;
  if (userPinnedTitles.has(sessionId)) return false;
  const threadId = sessionToThread.get(sessionId);
  if (!threadId) return false;
  try {
    const session = await client.getSession(sessionId);
    let title = session.title;
    // Correlation placeholders are private plumbing and are restored to a
    // default title after create; never publish one if an echo still arrives.
    if (title?.startsWith(CORRELATION_TITLE_PREFIX)) title = undefined;
    if (title && lastTitles.get(sessionId) !== title) {
      lastTitles.set(sessionId, title);
      if (!shouldPublishOpenCodeTitle(title)) return false;
      emitDeltas(threadId, [{ kind: "thread.name", name: title }]);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

async function syncPendingPermissions(sessionId: string): Promise<void> {
  if (!client) return;
  const threadId = sessionToThread.get(sessionId);
  if (!threadId) return;
  const live = liveTurns.get(threadId);
  if (!live || live.parentBoundaryEmitted) return;
  try {
    const active = client;
    const epoch = connectionEpoch;
    const pending = await active.listPendingPermissions(
      sessionId,
      boundDirectory(sessionId),
    );
    if (!Array.isArray(pending) || client !== active || connectionEpoch !== epoch || reconnectNeeded || liveTurns.get(threadId) !== live) return;
    if (live.recovering) live.recoveryPermissionsKnown = true;
    lastPermissionCount.set(sessionId, pending.length);
    if (live.restoringPlugin) {
      live.restoredPermissionUncertain = !live.restoredInteractionSafe && pending.length > 0;
      if (live.restoredPermissionUncertain) return;
    }
    for (const ask of pending) {
      await handlePermissionAsked(ask, sessionId);
    }
    if (live.recovering && pending.length && [...pendingPermission.values()].some(
      (interaction) => interaction.sessionId === sessionId && interaction.status === "pending",
    )) confirmRecovery(live, "interaction");
  } catch {
    /* list is best-effort; SSE remains the primary path */
  }
}

async function syncPendingQuestions(sessionId: string): Promise<void> {
  if (!client) return;
  const threadId = sessionToThread.get(sessionId);
  const live = threadId ? liveTurns.get(threadId) : undefined;
  if (!threadId || !live || live.parentBoundaryEmitted) return;
  try {
    const active = client;
    const epoch = connectionEpoch;
    const pending = await active.listPendingQuestions(sessionId, boundDirectory(sessionId));
    if (client !== active || connectionEpoch !== epoch || reconnectNeeded || liveTurns.get(threadId) !== live) return;
    if (!Array.isArray(pending)) return;
    if (live.recovering) live.recoveryQuestionsKnown = true;
    if (live.restoringPlugin) {
      live.restoredQuestionUncertain = !live.restoredInteractionSafe && pending.length > 0;
      if (live.restoredQuestionUncertain) return;
    }
    for (const ask of pending) await handleQuestionAsked(ask, sessionId);
    if (live.recovering && pending.length && [...pendingQuestion.values()].some(
      (interaction) => interaction.sessionId === sessionId && interaction.status === "pending",
    )) confirmRecovery(live, "interaction");
  } catch {
    /* A failed list says nothing about pending questions. */
  }
}

async function maybeFailUncardedWrite(
  sessionId: string,
  messages: Array<{ parts?: Array<Record<string, unknown>> }>,
): Promise<void> {
  if (!client) return;
  const threadId = sessionToThread.get(sessionId);
  if (!threadId) return;
  const live = liveTurns.get(threadId);
  if (!live || live.parentBoundaryEmitted) return;
  if (live.recovering || live.restoringPlugin) return;
  const runningTool = runningFileToolName(messages);
  const hasCard = [...pendingPermission.values()].some(
    (pending) => pending.sessionId === sessionId,
  );
  const next = nextUncardedWriteStreak({
    runningTool,
    pendingAskCount: lastPermissionCount.get(sessionId) ?? 0,
    hasCard,
    streak: emptyAskStreak.get(sessionId) ?? 0,
  });
  if (next.streak === 0) emptyAskStreak.delete(sessionId);
  else emptyAskStreak.set(sessionId, next.streak);
  if (!next.giveUp || !runningTool) return;
  debugLog(`ask timeout ses=${sessionId} tool=${runningTool} abort`);
  try {
    await client.abort(sessionId, boundDirectory(sessionId));
  } catch {
    /* still fail the BB turn */
  }
  failIssuedTurn(
    threadId,
    "OpenCode write is waiting without a permission card",
  );
}

export async function syncSessionTodos(sessionId: string): Promise<boolean> {
  if (!client) return false;
  const threadId = sessionToThread.get(sessionId);
  if (!threadId) return false;
  try {
    const todos = parseOpenCodeTodos(await client.sessionTodos(sessionId));
    const key = todoSnapshotKey(todos);
    if (lastTodos.get(sessionId) === key) return false;
    lastTodos.set(sessionId, key);
    emitDeltas(threadId, todoPlanDeltas(todos) as ThreadDelta[]);
    return true;
  } catch {
    return false;
  }
}

export async function hydrateBoundSession(sessionId: string): Promise<boolean> {
  const threadId = sessionToThread.get(sessionId);
  if (!threadId || !client) return false;
  await replayHydrate(threadId, sessionId, client);
  return true;
}

function providerOptions(options: unknown): Record<string, unknown> {
  if (!options || typeof options !== "object") return {};
  const record = options as { providerOptions?: unknown };
  if (!record.providerOptions || typeof record.providerOptions !== "object") {
    return {};
  }
  return record.providerOptions as Record<string, unknown>;
}

function syncRecoveryTimeoutOption(options: unknown): void {
  const value = providerOptions(options).recoveryTimeoutSeconds;
  if (typeof value !== "string") return;
  try {
    parseRecoveryTimeout(value);
    writeRecoveryTimeout(dataDir, value);
    recoveryTimeout.update();
  } catch { /* an invalid or unavailable setting is never used */ }
}

function permissionModeOf(options: unknown): string | undefined {
  if (!options || typeof options !== "object") return undefined;
  const mode = (options as { permissionMode?: unknown }).permissionMode;
  return typeof mode === "string" ? mode : undefined;
}

function instructionsOf(options: unknown): string | undefined {
  if (!options || typeof options !== "object") return undefined;
  const value = (options as { instructions?: unknown }).instructions;
  return typeof value === "string" && value.trim() ? value : undefined;
}

function disallowedToolsOf(params: unknown): string[] {
  if (!params || typeof params !== "object") return [];
  const value = (params as { disallowedTools?: unknown }).disallowedTools;
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
}

function sessionPolicy(params: unknown): Pick<
  BoundSession,
  "instructions" | "disallowedTools"
> {
  return {
    instructions: instructionsOf(
      params && typeof params === "object"
        ? (params as { options?: unknown }).options
        : undefined,
    ),
    disallowedTools: disallowedToolsOf(params),
  };
}

/** Missing instructions on a BB notice turn mean keep the bound project text;
 * a new non-empty value is an explicit update and remains authoritative. */
function refreshSessionPolicy(bound: BoundSession, params: unknown): void {
  const policy = sessionPolicy(params);
  bound.disallowedTools = policy.disallowedTools;
  if (policy.instructions !== undefined) bound.instructions = policy.instructions;
}

async function replayHydrate(
  threadId: string,
  sessionId: string,
  active: OpenCodeClient,
  options?: { skipUserInput?: boolean },
): Promise<void> {
  const session = await active.getSession(sessionId);
  const cursor = revertMessageIdOf(session) ?? null;
  lastRevertCursors.set(sessionId, cursor);
  const startedAt = deps.now?.() ?? Date.now();
  const complete = await readCompleteHistory(active, sessionId);
  const messages = filterMessagesByRevertPoint(
    complete.messages,
    cursor ?? undefined,
  );
  debugLog(
    `history hydrate-complete ses=${sessionId} count=${messages.length} pages=${complete.pages} paginated=${complete.paginated} durationMs=${Math.max(0, (deps.now?.() ?? Date.now()) - startedAt)} bytes~=${estimateHistoryBytes(messages)} rssMb=${Math.round(process.memoryUsage().rss / 1024 / 1024)}`,
  );
  await rememberCatalogWindows(active);
  const bound = sessions.get(threadId);
  // Task child threads are spawned with the first prompt as their BB bubble;
  // parentID keeps that true after a plugin restart lost the in-memory seed.
  if (bound && !bound.seededPrompt && (options?.skipUserInput || session.parentID)) {
    bound.seededPrompt = stripSubagentPrefix(firstUserText(complete.messages) ?? "") || undefined;
  }
  emitDeltas(threadId, [
    ...hydrateDeltas({
      sessionId,
      messages,
      skipUserInput: options?.skipUserInput,
      seededPrompt: bound?.seededPrompt,
    }),
    ...usageDeltasFromMessages(messages, modelContextWindows),
  ]);
  try {
    const todos = parseOpenCodeTodos(await active.sessionTodos(sessionId));
    lastTodos.set(sessionId, todoSnapshotKey(todos));
    // V2 has no todos; an empty plan would render a blank "Updating plan" row.
    if (todos.length > 0) emitDeltas(threadId, todoPlanDeltas(todos) as ThreadDelta[]);
  } catch {
    /* todos are best-effort */
  }
}

function attachObservedTurn(threadId: string, sessionId: string, announce = true): void {
  if (liveTurns.has(threadId) || unconfirmedStops.has(sessionId)) return;
  liveTurns.set(threadId, {
    threadId,
    sessionId,
    promptIssued: false,
    mapState: createMapDeltaState(),
    textBuffers: new Map(),
    parentBoundaryEmitted: false,
    liveChildIds: new Set(),
    stopEligibleChildIds: new Set(),
    childWork: new Map(),
    pendingPrompts: [],
    retryWarned: new Set(),
    userMessageIds: new Set(),
  });
  if (announce) emitDeltas(threadId, [{ kind: "turn.open" }]);
}

async function joinRunningSession(
  threadId: string,
  sessionId: string,
): Promise<void> {
  attachObservedTurn(threadId, sessionId);
  await syncLiveTurnParts(sessionId);
}

function completeBindOnlyTurn(
  threadId: string,
  messages?: readonly HydrateMessage[],
): boolean {
  const live = liveTurns.get(threadId);
  if (!live || live.parentBoundaryEmitted || live.promptIssued || !live.bindOnly) {
    return false;
  }
  live.parentBoundaryEmitted = true;
  // BB's parent notifications read completed agent messages, not text
  // deltas. History reconciliation can leave the last text channel open.
  // The mapped text may have advanced beyond an earlier streaming buffer.
  for (const id of live.textBuffers.keys()) {
    const latest = live.mapState.emittedText.get(id);
    if (latest !== undefined) live.textBuffers.set(id, latest);
  }
  const flushed = closePendingAgentText(live);
  dropLiveTurn(threadId);
  emitDeltas(threadId, [...flushed, completedTurnBoundary(messages)]);
  return true;
}

/** First completed assistant step is not idle. Close only when OpenCode is idle. */
async function completeBindOnlyIfIdle(
  threadId: string,
  sessionId: string,
  messages: readonly HydrateMessage[],
): Promise<boolean> {
  const live = liveTurns.get(threadId);
  if (!live || live.parentBoundaryEmitted || live.promptIssued || !live.bindOnly) {
    return false;
  }
  if (live.recovering) return false;
  if (!lastAssistantSettled(messages) || !client) return false;
  try {
    if (await client.sessionIsRunning(sessionId, boundDirectory(sessionId))) {
      return false;
    }
  } catch {
    return false;
  }
  return completeBindOnlyTurn(threadId, messages);
}

async function finishBindOnlyStart(args: {
  threadId: string;
  sessionId: string;
  active: OpenCodeClient;
}): Promise<void> {
  if (unconfirmedStops.has(args.sessionId)) return;
  if (!liveTurns.has(args.threadId)) {
    liveTurns.set(args.threadId, {
      threadId: args.threadId,
      sessionId: args.sessionId,
      promptIssued: false,
      mapState: createMapDeltaState(),
      textBuffers: new Map(),
      parentBoundaryEmitted: false,
      liveChildIds: new Set(),
      stopEligibleChildIds: new Set(),
      childWork: new Map(),
      pendingPrompts: [],
      retryWarned: new Set(),
      userMessageIds: new Set(),
      bindOnly: true,
    });
    emitDeltas(args.threadId, [{ kind: "turn.open" }]);
  } else {
    const live = liveTurns.get(args.threadId);
    if (live) live.bindOnly = true;
  }
  const live = liveTurns.get(args.threadId);
  if (live && !persistLiveRecovery(live)) {
    failIssuedTurn(args.threadId, "Cannot persist OpenCode recovery ownership; check the existing child session.");
    return;
  }
  await syncLiveTurnParts(args.sessionId);
  if (liveTurns.get(args.threadId) === live && live?.bindOnly) {
    try {
      const history = await readSessionMessages(args.active, args.sessionId, "child-identity", RECONCILE_HISTORY_LIMIT);
      const users = history.filter(message => message.info.role === "user" && typeof message.info.id === "string");
      const inputId = users.length === 1 ? users[0]?.info.id : undefined;
      if (liveTurns.get(args.threadId) === live && inputId?.startsWith("msg_")) {
        live.pollUserMessageId = live.turnUserMessageId = inputId;
        persistLiveRecovery(live);
      }
    } catch { /* Without an input identity, keep the observed child guarded. */ }
  }
}

async function rememberCatalogWindows(active: OpenCodeClient): Promise<void> {
  if (modelContextWindows.size > 0) return;
  try {
    const catalog = await active.providers();
    rememberModelWindows(modelContextWindows, catalog.providers ?? []);
  } catch {
    /* size stays unknown; meter still gets used tokens */
  }
}

function questionPartFromEvent(event: {
  type: string;
  properties?: unknown;
}): Record<string, unknown> | undefined {
  const properties =
    event.properties && typeof event.properties === "object"
      ? (event.properties as Record<string, unknown>)
      : undefined;
  if (!properties) return undefined;
  if (event.type === "session.next.tool.called") {
    const tool = typeof properties.tool === "string" ? properties.tool : undefined;
    if (!isQuestionToolName(tool)) return undefined;
    return {
      id: properties.callID,
      callID: properties.callID,
      tool,
      state: { status: "running", input: properties.input },
    };
  }
  if (
    event.type === "message.part.updated" ||
    event.type === "message.part.delta"
  ) {
    const part =
      properties.part && typeof properties.part === "object"
        ? (properties.part as Record<string, unknown>)
        : properties;
    if (!part || typeof part.tool !== "string") return undefined;
    if (!isQuestionToolName(part.tool)) return undefined;
    return part;
  }
  return undefined;
}

function eventSessionId(event: { type: string; properties?: unknown }): string | undefined {
  const properties = event.properties;
  if (!properties || typeof properties !== "object") return undefined;
  const record = properties as Record<string, unknown>;
  if (typeof record.sessionID === "string") return record.sessionID;
  const unwrapped = unwrapPermissionAsk(record);
  if (
    unwrapped &&
    typeof unwrapped === "object" &&
    typeof (unwrapped as { sessionID?: unknown }).sessionID === "string"
  ) {
    return (unwrapped as { sessionID: string }).sessionID;
  }
  const info = record.info;
  if (info && typeof info === "object") {
    const rec = info as { sessionID?: unknown; id?: unknown };
    if (typeof rec.sessionID === "string") return rec.sessionID;
    if (typeof rec.id === "string") return rec.id;
  }
  const part = record.part;
  if (part && typeof part === "object" && typeof (part as { sessionID?: unknown }).sessionID === "string") {
    return (part as { sessionID: string }).sessionID;
  }
  return undefined;
}

async function onOpenCodeEvent(event: {
  type: string;
  properties?: unknown;
}): Promise<void> {
  if (event.type === "server.disconnected") {
    await onStreamClosed();
    return;
  }
  if (event.type === "question.replied" || event.type === "question.rejected" ||
      event.type === "permission.replied" || event.type === "permission.resolved") {
    const raw = unwrapPermissionAsk(event.properties);
    const record = raw && typeof raw === "object"
      ? raw as { id?: unknown; requestID?: unknown; sessionID?: unknown }
      : undefined;
    if (typeof record?.sessionID === "string" && expiredRecoverySessions.has(record.sessionID)) return;
    const requestId = record?.requestID;
    const isQuestion = event.type.startsWith("question.");
    const id = typeof requestId === "string" ? `${isQuestion ? "oc-q-" : "oc-perm-"}${requestId}` : "";
    const pending = isQuestion ? pendingQuestion.get(id) : pendingPermission.get(id);
    if (pending && record?.sessionID === pending.sessionId) {
      pending.status = "settled";
      if (pending.response?.state !== "sending" && pending.response?.state !== "checking") delete pending.response;
    }
    return;
  }
  const stoppedSession = eventSessionId(event);
  if (stoppedSession && unconfirmedStops.has(stoppedSession)) return;
  if (event.type === "session.execution.interrupted" && event.properties && typeof event.properties === "object" &&
      (event.properties as { reason?: unknown }).reason === "shutdown") {
    return onOpenCodeEvent({ ...event, type: "session.recovery.interrupted" });
  }
  let interruptionObservedAt: number | undefined;
  if (event.type === "session.recovery.interrupted") {
    const properties = event.properties as { reason?: unknown; eventId?: unknown; staleBeforeInputId?: unknown } | undefined;
    const sessionId = eventSessionId(event);
    const eventId = properties?.eventId;
    if (properties?.reason === "shutdown") interruptionObservedAt = deps.now?.() ?? Date.now();
    if (properties?.reason === "shutdown" && sessionId && typeof eventId === "string" && eventId.startsWith("evt_") && eventId.length > 4) {
      const threadId = sessionToThread.get(sessionId);
      const current = threadId ? liveTurns.get(threadId) : undefined;
      if (expiredTerminalEvents.get(sessionId)?.has(eventId) ||
          (current?.sessionId === sessionId && current.pollUserMessageId && properties.staleBeforeInputId === current.pollUserMessageId)) return;
    }
    // A shutdown may be current even while its event is checked for staleness.
    // Withhold session-wide Stop during that asynchronous check.
    const recoveringThread = sessionId ? sessionToThread.get(sessionId) : undefined;
    const recoveringLive = recoveringThread ? liveTurns.get(recoveringThread) : undefined;
    const previousStopEvidence = recoveringLive?.stopRecoveryEvidence;
    const previousStopUncertain = recoveringLive?.stopOwnershipUncertain;
    let interruptionRevision: number | undefined;
    if (recoveringLive && recoveringLive.sessionId === sessionId) {
      recoveringLive.stopEvidenceRevision = (recoveringLive.stopEvidenceRevision ?? 0) + 1;
      interruptionRevision = recoveringLive.stopEvidenceRevision;
      recoveringLive.stopRecoveryEvidence = undefined;
      recoveringLive.stopOwnershipUncertain = true;
    }
    if (properties?.reason === "shutdown" && sessionId && typeof eventId === "string" && eventId.startsWith("evt_") && eventId.length > 4) {
      const threadId = sessionToThread.get(sessionId);
      const live = threadId ? liveTurns.get(threadId) : undefined;
      const active = client;
      const inputId = live?.pollUserMessageId;
      if (live && sessionId === live.sessionId && inputId && active?.sessionLog && !expiredRecoverySessions.has(sessionId)) {
        const epoch = connectionEpoch;
        let stale = false;
        let lookupTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          // A slow or unavailable log must not postpone the configured loss
          // deadline. At expiry, unproven ownership follows the usual policy.
          const since = live.recoverySince ?? interruptionObservedAt!;
          const startedAt = Date.now();
          const log = await Promise.race([
            active.sessionLog(sessionId),
            new Promise<undefined>(resolve => {
              const check = () => {
                const configured = deps.getRecoveryTimeoutSeconds ? deps.getRecoveryTimeoutSeconds() : readRecoveryTimeout(dataDir);
                const remaining = configured === null ? Infinity :
                  configured * 1000 - Math.max(0, (deps.now?.() ?? Date.now()) - since);
                const lookupRemaining = OPENCODE_SETUP_MS - (Date.now() - startedAt);
                if (remaining <= 0 || lookupRemaining <= 0) return resolve(undefined);
                lookupTimer = setTimeout(check, Math.min(100, remaining, lookupRemaining));
              };
              // Let an already available log establish staleness even at zero.
              lookupTimer = setTimeout(check, 0);
            }),
          ]);
          if (log?.retained) {
            const matching = log.events.map((item, index) => ({ item, index })).filter(({ item }) => item.id === eventId);
            const delivered = log.events.map((item, index) => ({ item, index })).filter(({ item }) =>
              item.type === "session.inbox.delivered" && item.data?.inboxID === inputId);
            const match = matching[0];
            stale = matching.length === 1 && delivered.length === 1 && match!.index < delivered[0]!.index &&
              match!.item.type === "session.execution.interrupted" && match!.item.data?.reason === "shutdown" &&
              (match!.item.data?.sessionID === undefined || match!.item.data.sessionID === sessionId) &&
              (delivered[0]!.item.data?.sessionID === undefined || delivered[0]!.item.data?.sessionID === sessionId);
          }
        } catch { /* Missing evidence does not rule out a current shutdown. */ }
        finally { if (lookupTimer) clearTimeout(lookupTimer); }
        // The asynchronous lookup must not apply an old event to a replacement turn.
        if (client !== active || connectionEpoch !== epoch || liveTurns.get(threadId!) !== live ||
            live.pollUserMessageId !== inputId || live.stopping || live.parentBoundaryEmitted) return;
        if (stale) {
          if (live === recoveringLive && live.stopEvidenceRevision === interruptionRevision) {
            live.stopRecoveryEvidence = previousStopEvidence;
            live.stopOwnershipUncertain = previousStopUncertain;
          }
          return;
        }
      }
    }
  }
  if (event.type === "session.recovery.interrupted") {
    const interruptedSession = eventSessionId(event);
    if (interruptedSession) for (const turn of liveTurns.values()) turn.stopEligibleChildIds.delete(interruptedSession);
    if (interruptedSession && backgroundChildren.has(interruptedSession)) {
      recoveringChildren.add(interruptedSession);
      pendingChildTerminals.delete(interruptedSession);
    }
  }
  if (event.type === "session.idle" || event.type === "session.status") {
    const idleSession = eventSessionId(event);
    const threadId = idleSession ? sessionToThread.get(idleSession) : undefined;
    const live = threadId ? liveTurns.get(threadId) : undefined;
    const idle = event.type === "session.idle" || readSessionStatus(event.properties).kind === "idle";
    if (idle && live && live.sessionId === idleSession) {
      live.stopEvidenceRevision = (live.stopEvidenceRevision ?? 0) + 1;
      live.stopRecoveryEvidence = undefined;
      live.stopOwnershipUncertain = true;
    }
    if (idle && live && (recoveryTimeout.isPending(live) || (live.bindOnly && live.recovering))) return;
  }
  const sessionId = eventSessionId(event);
  if (!sessionId) {
    if (event.type === "session.error") {
      const error =
        event.properties && typeof event.properties === "object"
          ? (event.properties as { error?: unknown }).error
          : undefined;
      const described = describeSessionError(error);
      for (const [threadId, live] of liveTurns) {
        if (live.recovering || live.stopping || live.ambiguousInitialPrompt || live.handoffBlocked || live.steerWrites ||
            [...pendingQuestion.values(), ...pendingPermission.values()].some((p) => p.threadId === threadId && (p.status === "pending" || p.response))) continue;
        closeLiveTurn(threadId, described.status, described.message);
      }
      return;
    }
    if (isQuestionAskEvent(event.type)) {
      const ask = unwrapQuestionAsk(event.properties);
      if (ask) await handleQuestionAsked(event.properties, ask.sessionID);
    }
    if (event.type.startsWith("permission.")) {
      return;
    }
    return;
  }
  if (event.type === "session.recovery.terminal") {
    for (const turn of liveTurns.values()) turn.stopEligibleChildIds.delete(sessionId);
  }
  if (expiredRecoverySessions.has(sessionId)) return;
  const resolved = resolveLiveTurn(sessionId, event.properties);
  const threadId = resolved?.threadId ?? sessionToThread.get(sessionId);
  const live = resolved?.live ?? (threadId ? liveTurns.get(threadId) : undefined);
  const childId = resolved?.childId;

  if ((childId || backgroundChildren.has(sessionId)) && event.type === "session.recovery.interrupted") {
    recoveringChildren.add(sessionId);
    pendingChildTerminals.delete(sessionId);
    return;
  }
  if (recoveringChildren.has(sessionId) &&
      (event.type === "session.idle" || event.type === "session.error" ||
        (event.type === "session.status" && readSessionStatus(event.properties).kind === "idle"))) return;

  if (live?.restoringPlugin && live.promptIssued && client &&
      (isQuestionAskEvent(event.type) || isPermissionAskEvent(event.type))) {
    await reconcileActiveSession(live.sessionId);
    return;
  }
  if (isQuestionAskEvent(event.type)) {
    await handleQuestionAsked(event.properties, sessionId);
    return;
  }
  if (isPermissionAskEvent(event.type)) {
    await handlePermissionAsked(event.properties, sessionId);
    return;
  }
  const questionPart = questionPartFromEvent(event);
  if (questionPart) {
    await maybeCardQuestionFromPart(sessionId, questionPart);
  }

  // A background Task child outlives the spawning turn; once the parent's
  // LiveTurn is gone, only the registry knows its delegation row. Terminal
  // child events still close the row.
  if (!resolved && backgroundChildren.has(sessionId)) {
    refreshBackgroundChild(sessionId, event.type);
    if (event.type === "session.recovery.terminal" && client) {
      await settleObservedChild(sessionId, event.properties, client);
      return;
    }
    if (event.type === "session.idle") {
      closeBackgroundChild(sessionId, "completed");
      return;
    }
    if (event.type === "session.error") {
      const error =
        event.properties && typeof event.properties === "object"
          ? (event.properties as { error?: unknown }).error
          : undefined;
      const described = describeSessionError(error);
      closeBackgroundChild(
        sessionId,
        described.status === "failed" ? "failed" : "completed",
        described.message,
      );
      return;
    }
    return;
  }

  if (event.type === "todo.updated") {
    const bound = sessionToThread.get(sessionId);
    if (!bound) return;
    const todos = parseOpenCodeTodos(
      event.properties && typeof event.properties === "object"
        ? (event.properties as { todos?: unknown }).todos
        : event.properties,
    );
    const key = todoSnapshotKey(todos);
    if (lastTodos.get(sessionId) === key) return;
    lastTodos.set(sessionId, key);
    emitDeltas(bound, todoPlanDeltas(todos) as ThreadDelta[]);
    return;
  }

  if (event.type === "session.compacted") {
    const bound = sessionToThread.get(sessionId);
    if (!bound) return;
    if (compactIssued.has(sessionId) || compactInFlight.has(sessionId)) {
      compactIssued.delete(sessionId);
      return;
    }
    // Marker only: the transcript is unchanged, so replaying it would duplicate replies.
    emitDeltas(bound, [{ kind: "context.compacted" }]);
    return;
  }

  if (event.type === "session.created") {
    const parentId = eventParentId(event.properties);
    if (parentId && expiredRecoverySessions.has(parentId)) return;
    const parentThreadId = parentId ? sessionToThread.get(parentId) : undefined;
    // Any child of a BB-bound session is a helper, whether or not the parent's
    // turn is still live (background helpers outlive it). Same rule as
    // OpenChamber and the OpenCode app: parentID decides, not timing.
    if (parentId && parentThreadId) {
      const parent = liveTurns.get(parentThreadId);
      parent?.liveChildIds.add(sessionId);
      if (parent?.promptAccepted && !parent.recovering && !parent.recoveryUncertain && !reconnectNeeded) {
        parent.stopEligibleChildIds.add(sessionId);
        persistLiveRecovery(parent);
      }
      noteLiveTaskChild({
        parentThreadId,
        parentSessionId: parentId,
        childSessionId: sessionId,
        title: sessionTitle(event.properties),
        running: true,
      });
    }
    return;
  }

  if (event.type === "session.updated" || event.type === "session.diff") {
    if (childId) return;
    if (userPinnedTitles.has(sessionId)) {
      void syncSessionRevert(sessionId);
      return;
    }
    const title = sessionTitle(event.properties);
    if (title && threadId) {
      // A correlation placeholder is never thread identity: do not cache it in
      // title state, so a later legitimate title still publishes normally.
      if (title.startsWith(CORRELATION_TITLE_PREFIX)) {
        void syncSessionRevert(sessionId);
        return;
      }
      lastTitles.set(sessionId, title);
      if (shouldPublishOpenCodeTitle(title)) {
        emitDeltas(threadId, [{ kind: "thread.name", name: title }]);
      }
    } else {
      void syncSessionTitle(sessionId);
    }
    void syncSessionRevert(sessionId);
    return;
  }

  if (!threadId || !live) {
    if (threadId && event.type) {
      unknownLogLines.push(`unknown-events session=${sessionId} ${event.type}=1`);
    }
    return;
  }

  if (event.type === "session.recovery.interrupted" && sessionId === live.sessionId) {
    beginTurnRecovery(live);
    const properties = event.properties as { reason?: unknown; eventId?: unknown } | undefined;
    if (properties?.reason !== "shutdown") {
      live.unknownInterruption = true;
      live.interruptionReason = undefined;
    }
    if (!live.stopping) {
      live.recoverySince ??= interruptionObservedAt ?? deps.now?.() ?? Date.now();
    }
    if (properties?.reason !== "shutdown" && typeof properties?.eventId === "string" && properties.eventId.startsWith("evt_")) {
      live.terminalEventId = properties.eventId;
    }
    if (live.promptIssued || live.bindOnly) persistLiveRecovery(live);
    if (!live.stopping) {
      recoveryTimeout.lost(live, live.recoverySince);
      if (liveTurns.get(threadId) !== live) return;
    }
    debugLog("turn-recovery reason=interrupted decision=reconcile");
    if (client && !live.compacting) await reconcileActiveSession(sessionId);
    return;
  }
  if (event.type === "session.recovery.attempt" && sessionId === live.sessionId && live.recovering) {
    live.recoveryAttempt = true;
    live.stopEvidenceRevision = (live.stopEvidenceRevision ?? 0) + 1;
    live.stopRecoveryEvidence = undefined;
    live.stopOwnershipUncertain = true;
    return;
  }
  if (event.type === "session.error" && sessionId === live.sessionId) {
    live.stopEvidenceRevision = (live.stopEvidenceRevision ?? 0) + 1;
    live.stopRecoveryEvidence = undefined;
    live.stopOwnershipUncertain = true;
  }
  if (event.type === "session.recovery.terminal" && sessionId === live.sessionId) {
    live.stopEvidenceRevision = (live.stopEvidenceRevision ?? 0) + 1;
    live.stopRecoveryEvidence = undefined;
    live.stopOwnershipUncertain = true;
    if ((event.properties as { compactTerminal?: boolean } | undefined)?.compactTerminal) return;
    const properties = event.properties as { eventId?: unknown; outcome?: unknown; reason?: unknown } | undefined;
    const eventId = properties?.eventId;
    if (typeof eventId === "string" && expiredTerminalEvents.get(sessionId)?.has(eventId)) return;
    // An uncorrelated or stale terminal event cannot erase prior uncertainty.
    // A recognized later terminal may still be proven from the retained log.
    if (live.unknownInterruption) {
      if (!client) return;
      await syncPendingPermissions(sessionId);
      await syncPendingQuestions(sessionId);
      await syncLiveTurnParts(sessionId);
      return;
    }
    const alreadyRecovering = live.recovering;
    beginTurnRecovery(live);
    if (!alreadyRecovering && live.recoveryTimer) {
      clearTimeout(live.recoveryTimer);
      live.recoveryTimer = undefined;
      live.recoveryUncertain = false;
    }
    const reason = properties?.outcome === "interrupted" ? interruptionReason(properties.reason) : undefined;
    if (properties?.outcome === "interrupted" && !reason) return;
    live.terminalEventId = typeof eventId === "string" && eventId.startsWith("evt_") ? eventId : undefined;
    live.unknownInterruption = false;
    live.interruptionReason = reason;
    if (live.promptIssued || live.bindOnly) persistLiveRecovery(live);
    if (!live.promptIssued || live.bindOnly) {
      if (client) await settleObservedChild(sessionId, event.properties, client);
      return;
    }
    if (client && !live.compacting) {
      await syncPendingPermissions(sessionId);
      await syncPendingQuestions(sessionId);
      await syncLiveTurnParts(sessionId);
    }
    return;
  }

  // ID-less idle/error may belong to a verified expired task. Idle can still
  // trigger a read of the successor's correlated durable projection.
  if (sessionId === live.sessionId && expiredTerminalEvents.get(sessionId)?.size) {
    const idle = event.type === "session.idle" ||
      (event.type === "session.status" && readSessionStatus(event.properties).kind === "idle");
    if (idle && client) {
      beginTurnRecovery(live);
      await syncPendingPermissions(sessionId);
      await syncPendingQuestions(sessionId);
      await syncLiveTurnParts(sessionId);
    }
    if (idle || event.type === "session.error") return;
  }

  // An ID-less command or setup interrupted by a bridge restart cannot be
  // correlated to subsequent session activity. Keep it guarded rather than
  // projecting another client's output as the original request.
  if (live.restoringPlugin && live.promptIssued && !live.pollUserMessageId) return;

  if (childId || sessionId !== live.sessionId) {
    const id = childId ?? sessionId;
    const parentId = eventParentId(event.properties);
    if (parentId === live.sessionId) live.liveChildIds.add(id);
    if (event.type === "session.recovery.terminal" && client) {
      if (await settleObservedChild(id, event.properties, client)) live.liveChildIds.delete(id);
      return;
    }
    const childPrompt = userPromptFromEvent(event);
    if (childPrompt) {
      noteLiveTaskChild({
        parentThreadId: live.threadId,
        parentSessionId: live.sessionId,
        childSessionId: id,
        prompt: childPrompt,
        running: true,
      });
    }
    if (event.type === "session.idle" || event.type === "session.status") {
      const childStatus =
        event.type === "session.idle"
          ? { kind: "idle" as const }
          : readSessionStatus(event.properties);
      if (childStatus.kind === "retry") {
        emitRetryWarning({
          threadId,
          sessionId: id,
          attempt: childStatus.attempt,
          message: childStatus.message || "Retrying",
        });
        return;
      }
      if (childStatus.kind === "busy") {
        debugLog(`status busy ses=${id}`);
        return;
      }
      if (childStatus.kind === "idle" || event.type === "session.idle") {
        live.liveChildIds.delete(id);
        live.stopEligibleChildIds.delete(id);
        if (live.promptIssued || live.bindOnly) persistLiveRecovery(live);
        noteLiveTaskChild({
          parentThreadId: live.threadId,
          parentSessionId: live.sessionId,
          childSessionId: id,
          running: false,
        });
        // Background delegation: this idle is the real terminal signal.
        closeBackgroundChild(id, "completed");
      }
      return;
    }
    if (event.type.startsWith("session.next.")) {
      // BB renders final child prose from the delegation summary; nesting it duplicates Output.
      if (isChildProseType(event.type)) return;
      const work = live.childWork.get(id);
      if (!work) return;
      const nextDeltas = mapSessionNextEvent({
        type: event.type,
        properties: event.properties,
        state: work.mapState,
        sessionId: id,
        parentRef: work.parentItemId,
      });
      if (nextDeltas.length > 0) emitDeltas(threadId, nextDeltas);
      return;
    }
    if (event.type === "message.part.delta" || event.type === "message.part.updated") {
      const record =
        event.properties && typeof event.properties === "object"
          ? (event.properties as { part?: Record<string, unknown>; callID?: unknown })
          : undefined;
      const part = toolPartFromEvent(record);
      if (part) {
        const retry = retryFromPart(part);
        if (retry) {
          emitRetryWarning({
            threadId,
            sessionId: id,
            messageId: retry.messageId,
            attempt: retry.attempt,
            message: retry.message,
          });
        }
        const nested = projectChildParts(live, id, [
          part as Record<string, unknown>,
        ]);
        if (nested.length > 0) emitDeltas(threadId, nested);
      }
    }
    return;
  }

  if (event.type === "message.updated") {
    const info =
      event.properties && typeof event.properties === "object"
        ? (event.properties as { info?: unknown }).info
        : undefined;
    const record =
      info && typeof info === "object" ? (info as { id?: unknown; role?: unknown }) : undefined;
    if (record?.role === "user" && typeof record.id === "string") {
      live.userMessageIds.add(record.id);
      if (record.id !== live.pollUserMessageId) {
        live.stopEvidenceRevision = (live.stopEvidenceRevision ?? 0) + 1;
        live.stopRecoveryEvidence = undefined;
        live.stopOwnershipUncertain = true;
      }
    }
    const usage = usageDeltasFromMessages(
      [{ info }],
      modelContextWindows,
      "open",
    );
    if (usage.length > 0) emitDeltas(threadId, usage);
    return;
  }

  if (event.type.startsWith("session.next.")) {
    if (live.restoringPlugin || live.restoredOutput?.length) return;
    if (event.type === "session.next.text.started") {
      const properties = event.properties as { textID?: unknown } | undefined;
      if (typeof properties?.textID === "string") {
        const id = properties.textID;
        (live.streamTextStarted ??= new Set()).add(id);
        const channel = live.mapState.textChannelByPart.get(id);
        const snapshot = channel ? live.mapState.emittedText.get(channel) : undefined;
        if (snapshot && live.historyTextCandidates?.has(id) && !live.streamTextSeen?.has(id)) {
          (live.historyTextAhead ??= new Map()).set(id, { snapshot, received: "" });
        }
      }
      return;
    } else if (event.type === "session.next.text.delta") {
      const properties = event.properties as { textID?: unknown; delta?: unknown } | undefined;
      if (typeof properties?.textID === "string" && typeof properties.delta === "string") {
        const id = properties.textID;
        (live.streamTextSeen ??= new Set()).add(id);
        live.historyTextCandidates?.delete(id);
        live.streamTextStarted?.delete(id);
        const ahead = live.historyTextAhead?.get(id);
        if (ahead) {
          const next = ahead.received + properties.delta;
          if (ahead.snapshot.startsWith(next)) {
            ahead.received = next;
            if (next.length === ahead.snapshot.length) live.historyTextAhead?.delete(id);
            return;
          }
          live.historyTextAhead?.delete(id);
          if (next.startsWith(ahead.snapshot)) {
            event = { ...event, properties: { ...properties, delta: next.slice(ahead.snapshot.length) } };
          }
        }
      }
    } else if (event.type === "session.next.text.ended") {
      const properties = event.properties as { textID?: unknown } | undefined;
      if (typeof properties?.textID === "string") {
        live.historyTextAhead?.delete(properties.textID);
        live.historyTextCandidates?.delete(properties.textID);
        live.streamTextStarted?.delete(properties.textID);
      }
    }
    const nextDeltas = mapSessionNextEvent({
      type: event.type,
      properties: event.properties,
      state: live.mapState,
      sessionId,
    });
    const properties =
      event.properties && typeof event.properties === "object"
        ? (event.properties as { textID?: unknown })
        : undefined;
    const textId =
      typeof properties?.textID === "string" ? properties.textID : undefined;
    if (textId) {
      debugLog(
        `sse ${event.type} text_length=${String((properties as { text?: unknown }).text ?? "").length}`,
      );
    }
    if (textId && event.type === "session.next.text.delta") {
      const channel = resolveAgentTextChannel(live.mapState, textId);
      const text = live.mapState.emittedText.get(channel);
      if (text && !live.mapState.closedTextChannels.has(channel)) live.textBuffers.set(channel, text);
    } else if (textId && event.type === "session.next.text.ended") {
      const endedText =
        typeof (properties as { text?: unknown }).text === "string"
          ? (properties as { text: string }).text
          : undefined;
      const channel = resolveAgentTextChannel(live.mapState, textId, endedText);
      const final =
        endedText?.trim() ? endedText : (live.mapState.emittedText.get(channel) ?? "");
      if (final.trim()) {
        live.textBuffers.delete(channel);
        live.mapState.closedTextChannels.add(channel);
      }
    }
    if (textId && (live.promptIssued || live.bindOnly)) persistLiveRecovery(live);
    if (nextDeltas.length > 0) emitDeltas(threadId, nextDeltas);
    return;
  }

  if (event.type === "message.part.delta" || event.type === "message.part.updated") {
    if (live.restoringPlugin || live.restoredOutput?.length) return;
    const record =
      event.properties && typeof event.properties === "object"
        ? (event.properties as {
            part?: Record<string, unknown>;
            delta?: unknown;
            callID?: unknown;
          })
        : undefined;
    const part = toolPartFromEvent(record);
    const delta = typeof record?.delta === "string" ? record.delta : undefined;
    if (part) {
      const retry = retryFromPart(part);
      if (retry) {
        emitRetryWarning({
          threadId,
          sessionId,
          messageId: retry.messageId,
          attempt: retry.attempt,
          message: retry.message,
        });
      }
      if (isUserMessageText(live, part)) return;
      rememberTaskChild(live, part as { id?: string; tool?: string; callID?: string; state?: { sessionID?: unknown; sessionId?: unknown; input?: Record<string, unknown>; metadata?: Record<string, unknown> } });
      const partDeltas = mapPartDelta({
          state: live.mapState,
          part,
          sessionId,
          delta,
        });
      if (live.promptIssued || live.bindOnly) persistLiveRecovery(live);
      emitDeltas(threadId, partDeltas);
      if (toolPartWasRejected(part)) {
        forgetPendingPermissions(threadId);
      }
      const typed = part as { id?: string; type?: string; text?: string };
      if ((typed.type === "text" || typed.type === "text-delta") && typed.id) {
        debugLog(
          `part ${event.type} text_length=${String(typed.text ?? "").length}`,
        );
        const channel = resolveAgentTextChannel(
          live.mapState,
          typed.id,
          typed.text,
        );
        const latest = live.mapState.emittedText.get(channel);
        if (latest && !live.mapState.closedTextChannels.has(channel)) {
          live.textBuffers.set(channel, latest);
        }
      }
    }
    return;
  }

  if (event.type === "bridge.compaction.recovered") {
    if (sessionId === live.sessionId && live.compacting && !live.compactItemOpen && !live.stopping && client) {
      await finishCompactTurn({ threadId, sessionId, active: client }, live);
    }
    return;
  }

  if (event.type === "session.idle" || event.type === "session.status") {
    if ((event.properties as { compactTerminal?: boolean } | undefined)?.compactTerminal) return;
    if (live.recovering && (event.type === "session.idle" || readSessionStatus(event.properties).kind === "idle")) {
      return;
    }
    if (sessionId === live.sessionId && live.ambiguousInitialPrompt &&
        (event.type === "session.idle" || readSessionStatus(event.properties).kind === "idle")) {
      live.idleSeen = true;
      if (client) await syncLiveTurnParts(sessionId);
      return;
    }
    if (sessionId === live.sessionId && event.type === "session.idle" && live.handoffBlocked && live.ambiguousPrompt && client) {
      try {
        const messages = await readSessionMessages(client, sessionId, "queued-reconcile", RECONCILE_HISTORY_LIMIT);
        if (liveTurns.get(threadId) !== live || live.stopping) return;
        if (messages.some((message) => message.info.id === live.pollUserMessageId)) {
          if (live.ambiguousPrompt.clientRequestId) emitDeltas(threadId, [{ kind: "input.accepted", clientRequestId: live.ambiguousPrompt.clientRequestId }]);
          live.ambiguousPrompt = undefined;
          live.handoffBlocked = false;
          live.compacting = false;
          await settleIssuedTurn(threadId, sessionId, client);
        }
      } catch { /* remain blocked until explicit recovery */ }
      return;
    }
    const status =
      event.type === "session.idle"
        ? { kind: "idle" as const }
        : readSessionStatus(event.properties);
    if (status.kind === "retry") {
      emitRetryWarning({
        threadId,
        sessionId,
        attempt: status.attempt,
        message: status.message || "Retrying",
      });
      return;
    }
    if (status.kind === "busy") {
      debugLog(`status busy ses=${sessionId}`);
      if (live.recovering && live.recoveryAttempt && !live.recoveryNotified && client) {
        const active = client;
        const epoch = connectionEpoch;
        const inputId = live.pollUserMessageId;
        const inputVersion = live.inputVersion;
        const stopEvidenceRevision = live.stopEvidenceRevision;
        try {
          const history = await readRecoveryHistory(active, sessionId, "recovery-activity", inputId);
          const inputIndex = history.findIndex(message => message.info.id === inputId && message.info.role === "user");
          const noLaterBoundary = inputIndex >= 0 && !history.slice(inputIndex + 1).some(message =>
            message.info.role === "user" || message.info.role === "idle");
          const log = noLaterBoundary && active.sessionLog ? await active.sessionLog(sessionId).catch(() => undefined) : undefined;
          const owned = inputId && noLaterBoundary && stopLogOwnsInput(log, inputId);
          if (liveTurns.get(threadId) === live && connectionIsCurrent(active, epoch) &&
              history.some(message => message.info.id === inputId) &&
              lastUserBelongsToTurn(live, history) &&
              await active.sessionIsRunning(sessionId, boundDirectory(sessionId)) &&
              live.inputVersion === inputVersion && liveTurns.get(threadId) === live && connectionIsCurrent(active, epoch)) {
            confirmRecovery(live, "resumed", owned && live.stopEvidenceRevision === stopEvidenceRevision
              ? { active, epoch, inputId } : undefined);
          }
        } catch { /* Activity cannot be correlated yet. */ }
      }
      return;
    }
    const idle = event.type === "session.idle" || status.kind === "idle";
    if (!idle) return;
    if (sessionId === live.sessionId) live.idleSeen = true;
    if (sessionId === live.sessionId && live.slashCommand && !live.slashCommand.accepted) {
      if (client) await syncLiveTurnParts(sessionId);
      return;
    }
    if (sessionId === live.sessionId && live.steerRestart) {
      rememberSteerTerminal(live, { kind: "idle" });
      if (live.steerRestart.phase !== "running" || live.stopping) {
        return;
      }
      if (client) await settleIssuedTurn(threadId, sessionId, client);
      return;
    }
    if (sessionId === live.sessionId && live.steerWaitingForOpening) return;
    if (sessionId !== live.sessionId) {
      live.liveChildIds.delete(sessionId);
      closeBackgroundChild(sessionId, "completed");
      return;
    }
    if (
      [...pendingQuestion.values()].some(
        (pending) =>
          pending.threadId === threadId && pending.status !== "settled",
      )
    ) {
      debugLog(`idle wait question ses=${sessionId}`);
      return;
    }
    if (
      [...pendingPermission.values()].some(
        (pending) => pending.threadId === threadId && pending.status !== "settled",
      )
    ) {
      if (client) {
        let stillWaiting = false;
        try {
          const active = client;
          const epoch = connectionEpoch;
          const currentRequests = new Map([...pendingPermission].filter(([, pending]) => pending.threadId === threadId));
          const asks = await active.listPendingPermissions(
            sessionId,
            boundDirectory(sessionId),
          );
          const waitingIds = outstandingRequestIds(asks, sessionId);
          stillWaiting = client !== active || connectionEpoch !== epoch || reconnectNeeded ||
            waitingIds === undefined || [...currentRequests.values()].some((pending) =>
              pending.sessionId !== sessionId || Boolean(pending.response) || waitingIds.has(pending.requestId),
            );
          if (!stillWaiting) {
            for (const [id, pending] of currentRequests) {
              if (pendingPermission.get(id) === pending && !pending.response) pendingPermission.delete(id);
            }
          }
        } catch {
          stillWaiting = true;
        }
        if (stillWaiting) {
          debugLog(`idle wait card ses=${sessionId}`);
          return;
        }
        await settleIssuedTurn(threadId, sessionId, client);
        return;
      }
      debugLog(`idle wait card ses=${sessionId}`);
      return;
    }
    if (client) {
      await settleIssuedTurn(threadId, sessionId, client);
      return;
    }
    // An idle event without a live client cannot be reconciled against history.
    // Preserve it until connectivity and the session snapshot are restored.
    return;
  }

  if (event.type === "session.error") {
    if ((event.properties as { compactTerminal?: boolean } | undefined)?.compactTerminal) return;
    const error =
      event.properties && typeof event.properties === "object"
        ? (event.properties as { error?: unknown }).error
        : undefined;
    const described = describeSessionError(error);
    debugLog(`session error ses=${sessionId} ${described.status}`);
    if (sessionId === live.sessionId) {
      if (live.compacting) return;
      if (live.steerRestart) {
        rememberSteerTerminal(live, {
          kind: "error",
          status: described.status,
          message: described.message,
        });
        if (live.steerRestart.phase !== "running" || live.stopping) return;
        if (client) await settleIssuedTurn(threadId, sessionId, client);
        return;
      }
      if (live.recovering || live.stopping || live.ambiguousInitialPrompt || live.handoffBlocked || live.steerWrites ||
          live.steerWritesInFlight || live.uncertainNativeSteer || live.pendingNativeSteers?.length || live.dispatchingNativeSteers ||
          [...pendingQuestion.values(), ...pendingPermission.values()].some((p) => p.threadId === threadId && (p.status === "pending" || p.response))) {
        if ((live.steerWrites || live.steerWritesInFlight || live.uncertainNativeSteer || live.pendingNativeSteers?.length) && !live.recovering) beginTurnRecovery(live);
        if (client && !live.stopping) await reconcileActiveSession(sessionId);
        return;
      }
      // Session errors have no execution identity. Confirm the session is not
      // still active before treating one as terminal.
      const inputVersion = live.inputVersion;
      if (client) {
        const active = client;
        const epoch = connectionEpoch;
        try {
          if (await active.sessionIsRunning(sessionId, boundDirectory(sessionId))) return;
        } catch { return; }
        if (client !== active || connectionEpoch !== epoch || reconnectNeeded || liveTurns.get(threadId) !== live || live.stopping ||
            live.recovering || live.inputVersion !== inputVersion || live.steerWrites || live.steerWritesInFlight ||
            live.uncertainNativeSteer || live.pendingNativeSteers?.length || live.dispatchingNativeSteers) return;
      } else {
        return;
      }
      closeLiveTurn(threadId, described.status, described.message);
    }
    return;
  }

  tallyUnknown(live.mapState, event.type);
}

/** Observed child terminals still require the matching durable projection. */
async function settleObservedChild(sessionId: string, properties: unknown, active: OpenCodeClient): Promise<boolean> {
  const record = properties as { eventId?: unknown; outcome?: unknown; error?: unknown } | undefined;
  if (typeof record?.eventId !== "string" || !record.eventId.startsWith("evt_")) return false;
  pendingChildTerminals.set(sessionId, properties);
  const expected = record.eventId.replace(/^evt_/, "msg_");
  const epoch = connectionEpoch;
  let claimed = false;
  try {
    const observedThread = sessionToThread.get(sessionId);
    const observed = observedThread ? liveTurns.get(observedThread) : undefined;
    if (observed?.bindOnly && observed.recovering) {
      await syncPendingPermissions(sessionId);
      await syncPendingQuestions(sessionId);
      if (!observed.recoveryPermissionsKnown || !observed.recoveryQuestionsKnown || observed.restoredAmbiguousWrite || observed.restoredPermissionUncertain || observed.restoredQuestionUncertain ||
          [...pendingQuestion.values(), ...pendingPermission.values()].some(p => p.threadId === observedThread && (p.status === "pending" || p.response)) ||
          await active.sessionIsRunning(sessionId, boundDirectory(sessionId))) return false;
      const inbox = await active.sessionInbox?.(sessionId);
      if (!Array.isArray(inbox) || inbox.length) return false;
      if (observed.pollUserMessageId && active.sessionLog) {
        const log = await active.sessionLog(sessionId);
        const delivered = deliveryIndex(log, observed.pollUserMessageId);
        if (log.retained && (log.events.at(-1)?.id !== record.eventId || delivered < 0 ||
            hasLaterInput(log, delivered, observed.pollUserMessageId))) return false;
      }
    }
    const history = await readRecoveryHistory(active, sessionId, "child-terminal", observed?.pollUserMessageId);
    if (client !== active || connectionEpoch !== epoch || reconnectNeeded) return false;
    const marker = history.find((message) => message.info.id === expected && message.info.role === "idle");
    if (!marker || marker.info.outcome !== record.outcome) return false;
    if (recoveringChildren.has(sessionId) && active.sessionLog) {
      const log = await active.sessionLog(sessionId);
      if (client !== active || connectionEpoch !== epoch || reconnectNeeded ||
          (log.retained && log.events.at(-1)?.id !== record.eventId)) return false;
    }
    const failed = marker.info.outcome === "failed";
    const owner = sessionToThread.get(sessionId);
    const boundTurn = owner ? liveTurns.get(owner) : undefined;
    if (boundTurn?.bindOnly && boundTurn.recovering &&
        (boundTurn.restoredAmbiguousWrite || !restoreLiveOutput(boundTurn, history))) return false;
    if (pendingChildTerminals.get(sessionId) !== properties) return false;
    pendingChildTerminals.delete(sessionId);
    claimed = true;
    if (boundTurn && (!boundTurn.promptIssued || boundTurn.bindOnly)) {
      // Reconcile output before the terminal boundary; the terminal event may
      // arrive before the polling pass, especially after a bridge restart.
      await syncLiveTurnParts(sessionId);
      if (client !== active || connectionEpoch !== epoch || reconnectNeeded || liveTurns.get(owner!) !== boundTurn) {
        if (client === active && liveTurns.get(owner!) === boundTurn && !pendingChildTerminals.has(sessionId)) pendingChildTerminals.set(sessionId, properties);
        return false;
      }
      if (failed || marker.info.outcome === "interrupted") {
        closeLiveTurn(owner!, failed ? "failed" : "interrupted", failed ? describeSessionError(marker.info.error ?? record.error).message : undefined);
      } else if (boundTurn.bindOnly) {
        completeBindOnlyTurn(owner!, history);
      } else {
        await settleIssuedTurn(owner!, sessionId, active);
      }
    }
    recoveringChildren.delete(sessionId);
    closeBackgroundChild(sessionId, failed ? "failed" : "completed", failed ? describeSessionError(marker.info.error ?? record.error).message : undefined);
    const resolved = resolveLiveTurn(sessionId, properties);
    resolved?.live.liveChildIds.delete(sessionId);
    resolved?.live.stopEligibleChildIds.delete(sessionId);
    return true;
  } catch {
    if (claimed && !pendingChildTerminals.has(sessionId)) pendingChildTerminals.set(sessionId, properties);
    return false;
  }
}

function eventParentId(properties: unknown): string | undefined {
  if (!properties || typeof properties !== "object") return undefined;
  const record = properties as Record<string, unknown>;
  if (typeof record.parentID === "string") return record.parentID;
  const info = record.info;
  if (info && typeof info === "object") {
    const parentID = (info as { parentID?: unknown }).parentID;
    if (typeof parentID === "string") return parentID;
  }
  return undefined;
}

function userPromptFromEvent(event: {
  type: string;
  properties?: unknown;
}): string | undefined {
  if (!event.properties || typeof event.properties !== "object") return undefined;
  const record = event.properties as Record<string, unknown>;
  const info =
    record.info && typeof record.info === "object"
      ? (record.info as { role?: unknown; parts?: unknown })
      : undefined;
  if (info?.role && info.role !== "user") return undefined;
  const blobs: unknown[] = [];
  if (Array.isArray(record.parts)) blobs.push(...record.parts);
  if (Array.isArray(info?.parts)) blobs.push(...info.parts);
  if (record.part) blobs.push(record.part);
  const texts: string[] = [];
  for (const blob of blobs) {
    if (!blob || typeof blob !== "object") continue;
    const part = blob as { type?: unknown; text?: unknown };
    if (part.type && part.type !== "text") continue;
    if (typeof part.text === "string" && part.text.trim()) texts.push(part.text.trim());
  }
  if (typeof record.text === "string" && record.text.trim()) texts.push(record.text.trim());
  return texts.length > 0 ? texts.join("\n") : undefined;
}

function rememberTaskChild(
  live: LiveTurn,
  part: {
    id?: string;
    tool?: string;
    callID?: string;
    state?: {
      sessionID?: unknown;
      sessionId?: unknown;
      input?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
    };
  },
): ChildWork | undefined {
  const childId = taskChildSessionId(part);
  const parentItemId = part.callID ?? part.id;
  if (!childId || !parentItemId) return undefined;
  const newlyObserved = !live.liveChildIds.has(childId);
  live.liveChildIds.add(childId);
  if (newlyObserved && (live.promptIssued || live.bindOnly)) persistLiveRecovery(live);
  const background = part.state?.metadata?.background === true;
  if (background) {
    // A background delegation outlives its spawning turn; the parent turn may
    // drop its LiveTurn before the child idles. Track those children in a
    // turn-independent registry keyed by child session id so the real close
    // still routes. Foreground children stay on the turn-local map.
    backgroundChildren.set(childId, {
      threadId: live.threadId,
      parentSessionId: live.sessionId,
      parentItemId,
      label: taskDelegationLabel(part),
    });
    live.childWork.delete(childId);
    noteLiveTaskChild({
      parentThreadId: live.threadId,
      parentSessionId: live.sessionId,
      childSessionId: childId,
      prompt: taskChildPrompt(part),
      running: true,
    });
    return undefined;
  }
  noteLiveTaskChild({
    parentThreadId: live.threadId,
    parentSessionId: live.sessionId,
    childSessionId: childId,
    prompt: taskChildPrompt(part),
    running: true,
  });
  const existing = live.childWork.get(childId);
  if (existing) return existing;
  const work: ChildWork = {
    parentItemId,
    mapState: createMapDeltaState(),
    turnOpened: false,
  };
  live.childWork.set(childId, work);
  return work;
}

function projectChildParts(
  live: LiveTurn,
  childId: string,
  parts: Array<Record<string, unknown>>,
): ThreadDelta[] {
  const work = live.childWork.get(childId);
  if (!work) return [];
  const activityParts = parts.filter((part) => !isChildProseType(part.type));
  if (activityParts.length === 0) return [];
  const deltas: ThreadDelta[] = [];
  if (!work.turnOpened) {
    work.turnOpened = true;
    deltas.push({
      kind: "turn.open",
      providerTurnId: childId,
      parentRef: work.parentItemId,
    });
  }
  for (const part of activityParts) {
    deltas.push(
      ...mapPartDelta({
        state: work.mapState,
        part,
        sessionId: childId,
        parentRef: work.parentItemId,
      }),
    );
  }
  return deltas;
}

function resolveLiveTurn(
  sessionId: string,
  properties?: unknown,
): { threadId: string; live: LiveTurn; childId?: string } | undefined {
  const bound = sessionToThread.get(sessionId);
  if (bound) {
    const live = liveTurns.get(bound);
    if (live) {
      return {
        threadId: bound,
        live,
        childId: sessionId === live.sessionId ? undefined : sessionId,
      };
    }
  }
  const parentId = eventParentId(properties);
  if (parentId) {
    const threadId = sessionToThread.get(parentId);
    const live = threadId ? liveTurns.get(threadId) : undefined;
    if (threadId && live && live.sessionId === parentId) {
      live.liveChildIds.add(sessionId);
      return { threadId, live, childId: sessionId };
    }
  }
  for (const [threadId, live] of liveTurns) {
    if (live.childWork.has(sessionId) || live.liveChildIds.has(sessionId)) {
      return { threadId, live, childId: sessionId };
    }
  }
  return undefined;
}

function sessionTitle(properties: unknown): string | undefined {
  if (!properties || typeof properties !== "object") return undefined;
  const record = properties as Record<string, unknown>;
  if (typeof record.title === "string" && record.title.length > 0) {
    return record.title;
  }
  const info = record.info;
  if (info && typeof info === "object") {
    const title = (info as { title?: unknown }).title;
    if (typeof title === "string" && title.length > 0) return title;
  }
  return undefined;
}

function forgetPendingPermissions(threadId: string): void {
  for (const [key, pending] of pendingPermission) {
    if (pending.threadId === threadId && !pending.response) pendingPermission.delete(key);
  }
}

/** A malformed or cross-session snapshot is never evidence of absence. */
function outstandingRequestIds(asks: unknown, sessionId: string): Set<string> | undefined {
  if (!Array.isArray(asks)) return undefined;
  const ids = new Set<string>();
  for (const ask of asks) {
    const raw = unwrapPermissionAsk(ask);
    if (!raw || typeof raw !== "object") return undefined;
    const record = raw as { id?: unknown; sessionID?: unknown };
    if (typeof record.id !== "string" || !record.id ||
        (record.sessionID !== undefined && record.sessionID !== sessionId)) return undefined;
    ids.add(record.id);
  }
  return ids;
}

function queueResponse(id: string, pending: PendingInteraction, response: PendingResponse): void {
  pending.response = response;
  if (client && !reconnectNeeded && !reconnectPromise) {
    void deliverPendingResponse(id, pending, client);
  } else {
    scheduleReconnect();
  }
}

function updateResponseRecoveryGuard(threadId: string): boolean {
  const live = liveTurns.get(threadId);
  if (!live) return true;
  for (const id of live.restoredInteractions ?? []) {
    const pending = pendingQuestion.get(id) ?? pendingPermission.get(id);
    if (pending && pending.status === "settled" && !pending.response) live.restoredInteractions?.delete(id);
  }
  live.responseWriteUncertain = [...pendingQuestion.values(), ...pendingPermission.values()].some(p =>
    p.threadId === threadId && ["sending", "uncertain", "checking"].includes(p.response?.state ?? ""));
  return (!live.promptIssued && !live.bindOnly) || persistLiveRecovery(live);
}

/** Deliver one saved interaction, serializing checks and writes for its ID. */
async function deliverPendingResponse(
  id: string,
  pending: PendingInteraction,
  active: OpenCodeClient,
): Promise<void> {
  const response = pending.response;
  if (!response || response.state === "checking" || response.state === "sending") return;
  const epoch = connectionEpoch;
  const connected = () => client === active && epoch === connectionEpoch && !reconnectNeeded;
  const stillPending = () =>
    (pendingQuestion.get(id) === pending || pendingPermission.get(id) === pending) &&
    pending.response === response;
  if (!connected() || !stillPending()) return;

  try {
    if (response.state === "uncertain") {
      response.state = "checking";
      const asks = response.kind === "permission"
        ? await active.listPendingPermissions(pending.sessionId, boundDirectory(pending.sessionId))
        : await active.listPendingQuestions(pending.sessionId, boundDirectory(pending.sessionId));
      if (!stillPending()) return;
      if (!connected()) {
        response.state = "uncertain";
        if (client && !reconnectNeeded && !reconnectPromise) {
          void deliverPendingResponse(id, pending, client);
        }
        return;
      }
      if (pending.status === "settled") {
        delete pending.response;
        updateResponseRecoveryGuard(pending.threadId);
        if (!reconnectPromise && liveTurns.get(pending.threadId)?.idleSeen) {
          void reconcileActiveSession(pending.sessionId);
        }
        return;
      }
      const waiting = outstandingRequestIds(asks, pending.sessionId);
      if (!waiting) throw new Error("Invalid pending interaction snapshot");
      if (!waiting.has(pending.requestId)) {
        pending.status = "settled";
        delete pending.response;
        updateResponseRecoveryGuard(pending.threadId);
        if (!reconnectPromise && liveTurns.get(pending.threadId)?.idleSeen) {
          void reconcileActiveSession(pending.sessionId);
        }
        return;
      }
      response.state = "queued";
    }
    if (!connected() || !stillPending()) return;
    response.state = "sending";
    if (!updateResponseRecoveryGuard(pending.threadId)) {
      response.state = "queued";
      emitDeltas(pending.threadId, [{ kind: "provider.warning", category: "general", summary: "Could not save interaction state",
        details: "The response was not sent. Check the OpenCode session before retrying.", vouchedTurn: true }]);
      return;
    }
    const request = {
      requestID: pending.requestId,
      sessionID: pending.sessionId,
      directory: boundDirectory(pending.sessionId),
    };
    if (response.kind === "permission") {
      await active.replyPermission({ ...request, reply: response.reply });
    } else {
      await active.replyQuestion({ ...request, answers: response.answers });
    }
    if (!stillPending()) return;
    pending.status = "settled";
    delete pending.response;
    updateResponseRecoveryGuard(pending.threadId);
  } catch {
    if (!stillPending()) return;
    if (pending.status === "settled") {
      delete pending.response;
      updateResponseRecoveryGuard(pending.threadId);
      if (!reconnectPromise && liveTurns.get(pending.threadId)?.idleSeen) {
        void reconcileActiveSession(pending.sessionId);
      }
      return;
    }
    // Neither a timeout nor a failed list proves whether the write arrived.
    response.state = "uncertain";
    if (connected()) await onStreamClosed();
    else if (client && !reconnectNeeded && !reconnectPromise) {
      void deliverPendingResponse(id, pending, client);
    }
  }
  if (pending.status === "settled" && !pending.response && liveTurns.get(pending.threadId)?.settling) {
    await Promise.resolve();
  }
  if (pending.status === "settled" && !pending.response && client && !reconnectNeeded &&
      !reconnectPromise && liveTurns.get(pending.threadId)?.idleSeen) {
    void reconcileActiveSession(pending.sessionId);
  }
}

function toolPartWasRejected(part: unknown): boolean {
  if (!part || typeof part !== "object") return false;
  const state = (part as { state?: { status?: unknown; error?: unknown } })
    .state;
  if (!state || state.status !== "error") return false;
  return String(state.error ?? "").includes("rejected permission");
}

async function denyPermissionAsk(args: {
  active: OpenCodeClient;
  requestId?: string;
  sessionId: string;
  threadId: string;
  reason: string;
}): Promise<void> {
  if (args.requestId) {
    try {
      await args.active.replyPermission({
        requestID: args.requestId,
        sessionID: args.sessionId,
        reply: "reject",
        directory: boundDirectory(args.sessionId),
      });
    } catch {
      /* already settled */
    }
  }
  const denyKey = {
    providerItemId: `perm-deny-${args.requestId ?? "unknown"}`,
  };
  const denyPresentation = {
    label: { pending: "Permission denied", completed: "Permission denied" },
    icon: { glyph: "ShieldOff" },
    detail: args.reason.slice(0, 280),
  };
  emitDeltas(args.threadId, [
    {
      kind: "item.open",
      key: denyKey,
      item: { type: "tool", tool: "permission" },
      presentation: denyPresentation,
    },
    {
      kind: "item.close",
      key: denyKey,
      status: "failed",
      item: {
        type: "tool",
        tool: "permission",
        error: args.reason,
      },
      presentation: denyPresentation,
    },
  ]);
}

async function handleQuestionAsked(
  raw: unknown,
  fallbackSessionId: string,
): Promise<void> {
  const ask = unwrapQuestionAsk(raw);
  const sessionId = ask?.sessionID ?? fallbackSessionId;
  const threadId = sessionToThread.get(sessionId);
  const live = threadId ? liveTurns.get(threadId) : undefined;
  const requestId = ask?.id;
  const payload = ask ? toUserQuestionPayload(ask) : undefined;
  // Every BB bridge process sees the shared V2 event stream; a session this
  // bridge does not own belongs to another bridge, so leave its form alone.
  if (!threadId) return;
  if (expiredRecoverySessions.has(sessionId) || unconfirmedStops.has(sessionId)) return;
  if (live && recoveryTimeout.isPending(live) && live.recoverySince !== undefined && reconnectNeeded) return;
  if (!client) return;
  if (!live || !requestId || !payload) {
    if (client && requestId) {
      await client
        .rejectQuestion({
          requestID: requestId,
          sessionID: sessionId,
          directory: boundDirectory(sessionId),
        })
        .catch(() => undefined);
    }
    return;
  }
  if (!reconnectNeeded && live.recoveryUncertain) confirmRecovery(live, "interaction");
  const existing = `oc-q-${requestId}`;
  if (pendingQuestion.has(existing)) return;
  pendingQuestion.set(existing, {
    requestId,
    sessionId,
    threadId,
    payload,
    status: "pending",
  });
  if (live.restoredInteractions?.has(existing)) return;
  if (live.promptIssued || live.bindOnly) persistLiveRecovery(live);
  deps.write({
    id: existing,
    method: BRIDGE_INBOUND_REQUEST_METHODS.interactionRequest,
    params: {
      providerThreadId: sessionId,
      threadId,
      turnId: null,
      providerNativeIds: true,
      payload,
    },
  });
}

async function maybeCardQuestionFromPart(
  sessionId: string,
  part: Record<string, unknown>,
): Promise<void> {
  if (!isQuestionToolName(
    typeof part.tool === "string" ? part.tool : undefined,
  )) {
    return;
  }
  const state =
    part.state && typeof part.state === "object"
      ? (part.state as { status?: unknown })
      : undefined;
  if (state?.status !== "running") return;
  if (!client) return;
  try {
    const pending = await client.listPendingQuestions(
      sessionId,
      boundDirectory(sessionId),
    );
    const asks = pending.flatMap((raw) => {
      const ask = unwrapQuestionAsk(raw);
      return ask ? [ask] : [];
    });
    const callID = typeof part.callID === "string" ? part.callID : undefined;
    const messageID =
      typeof part.messageID === "string" ? part.messageID : undefined;
    const matched = asks.filter(
      (ask) =>
        (callID && ask.tool?.callID === callID) ||
        (messageID && ask.tool?.messageID === messageID),
    );
    const candidates = matched.length > 0 ? matched : asks.length === 1 ? asks : [];
    for (const ask of candidates) {
      await handleQuestionAsked(ask, sessionId);
    }
  } catch {
    /* polling retries; tool-part IDs are not provider question IDs */
  }
}

function forgetQuestions(threadId: string): void {
  for (const [key, pending] of pendingQuestion) {
    if (pending.threadId === threadId && !pending.response) pendingQuestion.delete(key);
  }
}

async function handlePermissionAsked(
  properties: unknown,
  sessionId: string,
): Promise<void> {
  const mapped = mapPermissionAsk(properties);
  const active = client;
  if (!active) return;

  const parentThread = sessionToThread.get(sessionId);
  if (expiredRecoverySessions.has(sessionId) || unconfirmedStops.has(sessionId) ||
      (parentThread && !liveTurns.has(parentThread) && expiredRecoverySessions.has(sessions.get(parentThread)?.sessionId ?? ""))) return;
  let parentSessionId: string | null = null;
  if (!parentThread) {
    try {
      const session = await active.getSession(sessionId);
      parentSessionId = session.parentID ?? null;
    } catch {
      parentSessionId = null;
    }
  }
  const parentThreadId = parentSessionId
    ? sessionToThread.get(parentSessionId) ?? null
    : null;
  if (parentSessionId && unconfirmedStops.has(parentSessionId)) return;
  const parentLive = parentThreadId ? liveTurns.get(parentThreadId) : undefined;
  const attach = resolvePermissionAttach({
    askSessionId: sessionId,
    boundThreadId: parentThread ?? null,
    parentSessionId,
    parentThreadId,
    parentInFlight: Boolean(parentLive && !parentLive.parentBoundaryEmitted),
  });
  if (attach.action === "drop") {
    debugLog(`ask drop ses=${sessionId} ${attach.reason}`);
    return;
  }
  const targetThreadId = attach.threadId;
  if (parentLive && parentSessionId) {
    parentLive.liveChildIds.add(sessionId);
  }

  const live = liveTurns.get(targetThreadId);
  if (expiredRecoverySessions.has(sessionId) || (parentSessionId && expiredRecoverySessions.has(parentSessionId))) return;
  if (live && recoveryTimeout.isPending(live) && reconnectNeeded) return;
  const permissionMode =
    readLivePermissionMode(dataDir, targetThreadId) ??
    sessions.get(targetThreadId)?.permissionMode;

  if (mapped.requestId) {
    const existing = `oc-perm-${mapped.requestId}`;
    if (pendingPermission.has(existing)) return;
  }
  if (mapped.tag === "deferred") {
    debugLog(`ask wait ses=${sessionId} bash command pending`);
    return;
  }
  if (mapped.tag === "unknown" || !mapped.requestId || !mapped.subject) {
    debugLog(
      `ask ignore ses=${sessionId} ${mapped.reason ?? "unmappable permission ask"}`,
    );
    return;
  }
  if (live?.recoveryUncertain && !reconnectNeeded) confirmRecovery(live, "interaction");
  const blocked = sessions.get(targetThreadId)?.disallowedTools ?? [];
  const permissionName = (mapped.permission ?? "").toLowerCase();
  const toolName =
    mapped.subject?.kind === "tool_use"
      ? mapped.subject.tool.toLowerCase()
      : "";
  if (
    blocked.some((name) => {
      const needle = name.toLowerCase();
      return needle === permissionName || needle === toolName;
    })
  ) {
    await denyPermissionAsk({
      active,
      requestId: mapped.requestId,
      sessionId,
      threadId: targetThreadId,
      reason: `BB disallowed tool: ${mapped.permission ?? toolName}`,
    });
    return;
  }
  if (shouldAutoApprove({ tag: mapped.tag, permissionMode })) {
    await active.replyPermission({
      requestID: mapped.requestId,
      sessionID: sessionId,
      reply: "once",
      directory: boundDirectory(sessionId),
    });
    return;
  }
  if (!shouldShowCard({ tag: mapped.tag, permissionMode }) || !live) {
    debugLog(
      `ask ignore ses=${sessionId} ${
        !live ? "no live turn" : "permission ask not shown"
      }`,
    );
    return;
  }

  const requestId = `oc-perm-${mapped.requestId}`;
  debugLog(`ask card ses=${sessionId} id=${mapped.requestId}`);
  if (mapped.subject.kind === "command") {
    emitDeltas(
      targetThreadId,
      openCommandItem(live.mapState, {
        itemId: mapped.subject.itemId,
        command: mapped.subject.command,
        cwd: mapped.subject.cwd,
      }),
    );
  }
  pendingPermission.set(requestId, {
    requestId: mapped.requestId,
    sessionId,
    threadId: targetThreadId,
    status: "pending",
  });
  if (live.restoredInteractions?.has(requestId)) return;
  if (live.promptIssued || live.bindOnly) persistLiveRecovery(live);
  deps.write({
    id: requestId,
    method: BRIDGE_INBOUND_REQUEST_METHODS.interactionRequest,
    params: {
      providerThreadId: sessionId,
      threadId: targetThreadId,
      turnId: null,
      providerNativeIds: true,
      payload: {
        kind: "approval",
        subject: mapped.subject,
        reason: null,
        availableDecisions: ["allow_once", "allow_for_session", "deny"],
      },
    },
  });
}

async function resolveSelectableAgent(args: {
  active: OpenCodeClient;
  agents: OpenCodeAgent[];
  requested: string | undefined;
  /** Agent for a session OpenCode has no saved agent for yet. */
  fallback?: string;
  sessionId: string;
}): Promise<
  | {
      ok: true;
      agent: string;
      inheritSession: boolean;
      model?: string;
      variant?: string;
    }
  | { ok: false; reason: string }
> {
  const agents = args.agents;
  if (
    !args.requested ||
    agents.some(
      (agent) => agent.name === args.requested && agent.mode === "subagent",
    )
  ) {
    const session = await args.active.getSession(args.sessionId);
    if (
      session.parentID &&
      session.agent &&
      (!args.requested || args.requested === session.agent)
    ) {
      // Keep the child's agent without ignoring an explicit model/reasoning pick.
      return { ok: true, agent: session.agent, inheritSession: false };
    }
    // No pick this turn: keep the agent OpenCode saved on the session, as the
    // OpenCode TUI and OpenChamber do (#39).
    if (
      !args.requested &&
      session.agent &&
      (agents.length === 0 ||
        agents.some(
          (agent) => agent.name === session.agent && agent.hidden !== true,
        ))
    ) {
      debugLog(`agent.keep session=${args.sessionId} agent=${session.agent}`);
      return { ok: true, agent: session.agent, inheritSession: false };
    }
  }
  const requested = args.requested ?? args.fallback;
  // An empty list means OpenCode's workspace was still booting, not that the
  // agent is unknown. Trust the picked agent and let OpenCode validate it.
  if (agents.length === 0) {
    return { ok: true, agent: requested || "build", inheritSession: false };
  }
  // Not listed even after OpenCode finished loading: pass it through so
  // OpenCode fails the turn visibly ("Agent not found"). Never `build`.
  if (
    args.requested &&
    !agents.some((agent) => agent.name === args.requested)
  ) {
    return { ok: true, agent: args.requested, inheritSession: false };
  }
  // ponytail: skip session.messages before prompt; this store wedges serve (~11GB RSS)
  const resolved = resolveContinueAgent({
    requested,
    lastUserAgent: undefined,
    agents,
  });
  if (!resolved.ok) return resolved;
  // Switching to a helper agent starts it on its own configured model, as
  // native subagents do. Once the session runs that agent, the thread's model
  // (shown in BB, maybe picked by hand) wins, as in OpenCode and OpenChamber.
  const match = agents.find((agent) => agent.name === resolved.agent);
  if (match?.mode !== "subagent" || !match.model) return resolved;
  const session = await args.active.getSession(args.sessionId);
  return session.agent === resolved.agent
    ? resolved
    : { ...resolved, model: match.model, variant: match.variant };
}

/**
 * A fresh worktree can list only built-in agents while OpenCode loads its
 * config. Global agents (qa, reviewer) are already loaded on the server's
 * default location, so fall back to that list instead of waiting.
 */
async function listAgentsFor(
  active: OpenCodeClient,
  sessionId: string,
  requested: string | undefined,
): Promise<OpenCodeAgent[]> {
  const agents = (await active.agents(boundDirectory(sessionId))) as OpenCodeAgent[];
  if (!requested || agents.some((agent) => agent.name === requested)) {
    return agents;
  }
  const global = (await active.agents()) as OpenCodeAgent[];
  const match = global.find((agent) => agent.name === requested);
  return match ? [...agents, match] : agents;
}

const handlers: Record<string, (id: JsonRpcId, params: unknown) => void> = {
  [BRIDGE_REQUEST_METHODS.initialize]: (id, params) => {
    const parsed = initializeParamsSchema.safeParse(params);
    if (!parsed.success) {
      respondError(
        id,
        BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
        "Invalid params for initialize",
        parsed.error.issues,
      );
      return;
    }
    respondResult(id, {
      protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
      capabilities: {
        sessionRestore: true,
        skills: { configure: true },
        threadRename: true,
        fork: "checkpoint",
        approvalEnforcedBy: "provider",
        steerMode: "queue",
        grammarVersions: [THREAD_DELTA_GRAMMAR_V3, THREAD_DELTA_GRAMMAR_V3],
      },
    });
  },

  [BRIDGE_REQUEST_METHODS.providerHealth]: (id) => {
    void (async () => {
      try {
        const active = await ensureClient();
        const health = await active.health();
        const ready = isVersionInWindow(health.version);
        respondResult(id, {
          supported: true,
          health: {
            status: ready ? "ready" : "unsupported_version",
            statusMessage: ready ? null : versionSkewMessage(health.version),
            accountEmail: null,
            planLabel: null,
            installedVersion: health.version,
            minimumSupportedVersion: SERVER_VERSION_MIN,
            canInstall: false,
            canUpdate: false,
            loginCommand: null,
          },
        });
      } catch (error) {
        respondResult(id, {
          supported: true,
          health: {
            status: "unknown",
            statusMessage:
              error instanceof Error ? error.message : String(error),
            accountEmail: null,
            planLabel: null,
            installedVersion: null,
            minimumSupportedVersion: SERVER_VERSION_MIN,
            canInstall: false,
            canUpdate: false,
            loginCommand: null,
          },
        });
      }
    })();
  },

  [BRIDGE_REQUEST_METHODS.providerInstallationStatus]: (id) => {
    void (async () => {
      try {
        respondResult(id, await providerInstallationStatus());
      } catch (error) {
        respondError(
          id,
          BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
          error instanceof Error ? error.message : String(error),
        );
      }
    })();
  },

  [BRIDGE_REQUEST_METHODS.providerInstallationRun]: (id, params) => {
    const action =
      params &&
      typeof params === "object" &&
      ((params as { action?: unknown }).action === "install" ||
        (params as { action?: unknown }).action === "update")
        ? (params as { action: "install" | "update" }).action
        : undefined;
    if (!action) {
      respondError(
        id,
        BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
        "Invalid params for provider/installation/run",
      );
      return;
    }
    void (async () => {
      try {
        respondResult(id, await providerInstallationRun(action));
      } catch (error) {
        respondError(
          id,
          BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
          error instanceof Error ? error.message : String(error),
        );
      }
    })();
  },

  [BRIDGE_REQUEST_METHODS.providerUsage]: (id) => {
    respondResult(id, {
      supported: true,
      usage: {
        status: "error",
        message:
          "OpenCode does not expose account quota. Use the thread context meter.",
        accountEmail: null,
        planLabel: "OpenCode",
      },
    });
  },

  [BRIDGE_REQUEST_METHODS.modelList]: (id, params) => {
    const parsed = modelListParamsSchema.safeParse(params);
    if (!parsed.success) {
      respondError(
        id,
        BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
        "Invalid params for model/list",
        parsed.error.issues,
      );
      return;
    }
    void (async () => {
      try {
        const directory = parsed.data.cwd;
        const active = await ensureClient();
        const catalog = await active.providers(directory);
        rememberModelWindows(modelContextWindows, catalog.providers ?? []);
        const models = listPickerModels(catalog.providers ?? []).map((row) => {
          const supportedReasoningEfforts = supportedReasoningEffortsForModel(
            row.raw,
          );
          return {
            id: row.id,
            model: row.model,
            displayName: row.displayName,
            description: row.description,
            routeProviderId: row.routeProviderId,
            supportedReasoningEfforts,
            defaultReasoningEffort: defaultReasoningEffortFor(
              supportedReasoningEfforts,
            ),
            isDefault: false,
          };
        });
        let configured: string | undefined;
        try {
          configured = configDefaultModelId(await active.getConfig(directory));
        } catch {
          configured = undefined;
        }
        const preferred =
          models.find((model) => model.id === lastPromptedModel) ??
          models.find((model) => model.id === configured) ??
          models.find((model) => /openai|anthropic|opencode/i.test(model.id)) ??
          models[0];
        if (preferred) preferred.isDefault = true;
        respondResult(id, { models, selectedOnlyModels: [] });
      } catch (error) {
        respondError(
          id,
          BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
          error instanceof Error ? error.message : String(error),
        );
      }
    })();
  },

  [BRIDGE_REQUEST_METHODS.threadStart]: (id, params) => {
    const parsed = threadStartParamsSchema.safeParse(params);
    if (!parsed.success) {
      respondError(
        id,
        BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
        "Invalid params for thread/start",
        parsed.error.issues,
      );
      return;
    }
    syncRecoveryTimeoutOption(parsed.data.options);
    const startGuard = acquireStartGuard();
    if (!startGuard) {
      respondError(
        id,
        BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
        `OpenCode ${exclusiveKind() ?? "maintenance"} already in progress`,
      );
      return;
    }
    void (async () => {
      let answered = false;
      try {
        const active = await ensureClient();
        const options = providerOptions(parsed.data.options);
        const adoptId =
          typeof options.adoptSessionId === "string"
            ? options.adoptSessionId
            : undefined;
        if (adoptId && unconfirmedStops.has(adoptId)) {
          throw new Error("OpenCode stop is unconfirmed. Check the original session before retrying or continuing.");
        }
        let sessionId = adoptId;
        if (!sessionId) {
          sessionId = await createOrReconcileSession(active, parsed.data.cwd);
        }
        const bound: BoundSession = {
          threadId: parsed.data.threadId,
          sessionId,
          cwd: parsed.data.cwd,
          bindOnly: options.bindOnly === true,
          bindSeedPending: options.bindOnly === true,
          permissionMode: permissionModeOf(parsed.data.options),
          ...sessionPolicy(parsed.data),
        };
        bindSession(parsed.data.threadId, bound);
        emitDeltas(parsed.data.threadId, [{ kind: "session.reset" }]);
        respondResult(id, { providerThreadId: sessionId });
        answered = true;
        if (adoptId) {
          await replayHydrate(parsed.data.threadId, sessionId, active, {
            skipUserInput: options.bindOnly === true,
          });
        }
        if (options.bindOnly === true) {
          await finishBindOnlyStart({
            threadId: parsed.data.threadId,
            sessionId,
            active,
          });
          return;
        }
        const input = parsed.data.input ?? [];
        if (input.length > 0) {
          await runOpeningPrompt({
            threadId: parsed.data.threadId,
            sessionId,
            input,
            options: parsed.data.options,
            clientRequestId: undefined,
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!answered) {
          respondError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR, message);
          return;
        }
        failIssuedTurn(parsed.data.threadId, message);
      } finally {
        parkStartGuardOnLive(parsed.data.threadId, startGuard);
      }
    })();
  },

  [BRIDGE_REQUEST_METHODS.threadResume]: (id, params) => {
    const parsed = threadResumeParamsSchema.safeParse(params);
    if (!parsed.success) {
      respondError(
        id,
        BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
        "Invalid params for thread/resume",
        parsed.error.issues,
      );
      return;
    }
    syncRecoveryTimeoutOption(parsed.data.options);
    const startGuard = acquireStartGuard();
    if (!startGuard) {
      respondError(
        id,
        BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
        `OpenCode ${exclusiveKind() ?? "maintenance"} already in progress`,
      );
      return;
    }
    void (async () => {
      let answered = false;
      try {
        const bound: BoundSession = {
          threadId: parsed.data.threadId,
          sessionId: parsed.data.providerThreadId,
          cwd: parsed.data.cwd,
          verifyReattachedInput: true,
          permissionMode: permissionModeOf(parsed.data.options),
          ...sessionPolicy(parsed.data),
        };
        bindSession(parsed.data.threadId, bound);
        const record = restoreRecoveryRecord(bound);
        if (record?.retiredTerminals?.length) expiredTerminalEvents.set(bound.sessionId, new Set(record.retiredTerminals));
        if (record?.state === "stopped") {
          unconfirmedStops.set(bound.sessionId, { threadId: bound.threadId, inputId: record.inputId,
            ambiguousWrite: Boolean(record.ambiguousWrite) });
        } else if (record?.state === "expired") {
          expiredRecoverySessions.add(bound.sessionId);
          expiredRecoveryRecords.set(bound.sessionId, record);
        } else if (record?.state === "active" && !liveTurns.has(bound.threadId)) {
          attachObservedTurn(bound.threadId, bound.sessionId, false);
          const live = liveTurns.get(bound.threadId)!;
          live.promptIssued = record.observed !== true;
          // A persisted active record cannot establish whether the old process
          // stopped before or after beginning its remote write.
          live.initialDispatchStarted = true;
          live.promptAccepted = record.accepted === true;
          live.bindOnly = record.observed === true;
          live.clientRequestId = record.clientRequestId;
          live.pollUserMessageId = record.inputId;
          live.turnUserMessageId = record.inputId;
          live.expectedBbTurnId = record.expectedBbTurnId;
          live.restoredOutput = record.output;
          live.restoredInteractions = new Set(record.interactions ?? []);
          live.restoringPlugin = true;
          live.restartAmbiguousWrite = record.ambiguousWrite === true;
          live.restoredAmbiguousWrite = record.ambiguousWrite === true;
          live.restoredChildrenUncertain = record.hasChildren === true;
          live.restartSteers = new Map(record.steers?.map(({ inputId, clientRequestId, admitted }) => [inputId, { clientRequestId, admitted }]) ?? []);
          live.restoredSteers = true;
          live.admittedNativeSteers = new Set(record.steers?.filter(steer => steer.admitted).map(steer => steer.inputId));
          live.recoverySince = record.since ?? (deps.now?.() ?? Date.now());
          beginTurnRecovery(live);
          live.unknownInterruption = record.interruption?.unknown;
          live.terminalEventId = record.interruption?.eventId;
          live.interruptionReason = record.interruption?.reason;
          persistLiveRecovery(live);
          recoveryTimeout.lost(live, live.recoverySince);
        }
        respondResult(id, { providerThreadId: parsed.data.providerThreadId });
        answered = true;
        if (bound.recoveryRecordInvalid) return;
        const stopped = unconfirmedStops.get(parsed.data.providerThreadId);
        if (stopped) {
          stopped.threadId = parsed.data.threadId;
          showUnconfirmedStop(parsed.data.threadId);
          const active = await ensureClient();
          if (client === active) await reconcileStoppedSession(bound.sessionId);
          return;
        }
        if (expiredRecoverySessions.has(bound.sessionId)) return;
        const active = await ensureClient();
        try {
          await active.getSession(parsed.data.providerThreadId);
        } catch {
          /* BB already has this session id; lookup must not stall resume */
        }
        if (record?.state === "active") {
          await reconcileActiveSession(bound.sessionId);
        } else if (await active.sessionIsRunning(parsed.data.providerThreadId) &&
            !unconfirmedStops.has(parsed.data.providerThreadId)) {
          await joinRunningSession(
            parsed.data.threadId,
            parsed.data.providerThreadId,
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!answered) {
          respondError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR, message);
          return;
        }
        debugLog(`resume follow-up ${message}`);
      } finally {
        parkStartGuardOnLive(parsed.data.threadId, startGuard);
      }
    })();
  },

  [BRIDGE_REQUEST_METHODS.threadFork]: (id, params) => {
    const parsed = threadForkParamsSchema.safeParse(params);
    if (!parsed.success) {
      respondError(
        id,
        BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
        "Invalid params for thread/fork",
        parsed.error.issues,
      );
      return;
    }
    const startGuard = acquireStartGuard();
    if (!startGuard) {
      respondError(
        id,
        BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
        `OpenCode ${exclusiveKind() ?? "maintenance"} already in progress`,
      );
      return;
    }
    void (async () => {
      try {
        const active = await ensureClient();
        const forked = await active.forkSession(
          parsed.data.sourceProviderThreadId,
          parsed.data.sourceProviderCheckpointId
            ? { messageID: parsed.data.sourceProviderCheckpointId }
            : {},
        );
        const forkedId = requireSessionId(forked.id, "session.fork");
        bindSession(parsed.data.threadId, {
          threadId: parsed.data.threadId,
          sessionId: forkedId,
          cwd: parsed.data.cwd,
          permissionMode: permissionModeOf(parsed.data.options),
          ...sessionPolicy(parsed.data),
        });
        // BB may send the fork's first prompt as soon as it has the id; that
        // turn must wait until the copied history is replayed, or the replayed
        // turn boundaries close it and its live output is lost.
        const hydrated = replayHydrate(parsed.data.threadId, forked.id, active);
        forkHydrations.set(parsed.data.threadId, hydrated.catch(() => undefined));
        respondResult(id, { providerThreadId: forkedId });
        try {
          await hydrated;
        } finally {
          forkHydrations.delete(parsed.data.threadId);
        }
      } catch (error) {
        respondError(
          id,
          BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        parkStartGuardOnLive(parsed.data.threadId, startGuard);
      }
    })();
  },

  [BRIDGE_REQUEST_METHODS.turnStart]: (id, params) => {
    const parsed = turnStartParamsSchema.safeParse(params);
    if (!parsed.success) {
      respondError(
        id,
        BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
        "Invalid params for turn/start",
        parsed.error.issues,
      );
      return;
    }
    syncRecoveryTimeoutOption(parsed.data.options);
    const startGuard = acquireStartGuard();
    if (!startGuard) {
      respondError(
        id,
        BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
        `OpenCode ${exclusiveKind() ?? "maintenance"} already in progress`,
      );
      return;
    }
    void (async () => {
      let claimedStart: BoundSession | undefined;
      let answered = false;
      try {
        const bound = sessions.get(parsed.data.threadId);
        if (!bound) {
          respondError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR, "Unknown thread");
          return;
        }
        if (bound.verifyingTurnStart) {
          respondError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR, "OpenCode is already verifying a turn start; keep this input queued.");
          return;
        }
        const mustVerify = expiredRecoverySessions.has(bound.sessionId) || Boolean(bound.retryGuard || bound.verifyReattachedInput);
        if (mustVerify) {
          bound.verifyingTurnStart = true;
          bound.cancelVerifyingStart = false;
          claimedStart = bound;
        }
        if (expiredRecoverySessions.has(bound.sessionId)) {
          // BB's retry scheduler marks its hidden continuation agent-only, but
          // turn/start does not otherwise expose retry provenance. Never let a
          // scheduled continuation clear an expiry or dispatch automatically.
          if (parsed.data.input.some(item => item.visibility === "agent-only")) {
            respondError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
              "Recovery timed out. Check the OpenCode session before sending another visible message; this retry cannot be distinguished from an automatic retry.");
            return;
          }
          const active = await ensureClient();
          if (!await verifyExpiredRecovery(active, bound)) {
            respondError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
              "Recovery timed out; cannot verify the OpenCode task is finished and idle. Check its session before continuing.");
            return;
          }
        }
        if (unconfirmedStops.has(bound.sessionId)) {
          respondError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
            "OpenCode stop is unconfirmed. Check the original session before retrying or continuing.");
          return;
        }
        // A connected multi-request turn queues follow-ups for the next idle
        // boundary. During recovery BB must retain ownership of future input.
        const existingLive = liveTurns.get(parsed.data.threadId);
        if (existingLive && !bound.bindSeedPending &&
            (!(existingLive.promptAccepted || existingLive.slashCommand?.accepted) || existingLive.bindOnly ||
             existingLive.stopping || existingLive.restoringPlugin || existingLive.parentBoundaryEmitted ||
             existingLive.recovering || existingLive.recoveryUncertain || existingLive.recoveryAttempt ||
             reconnectNeeded || recoveryTimeout.isPending(existingLive))) {
          respondError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
            "The current OpenCode turn is still active; keep this input queued until it finishes.");
          return;
        }
        if (bound.retryGuardUnknown || bound.retryGuard || bound.verifyReattachedInput) {
          const guard = bound.retryGuard;
          const ownershipError = await verifyInputOwnership(bound);
          if (ownershipError || !inputOwnershipStillCurrent(bound, guard)) {
            respondError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
              ownershipError ?? "OpenCode may have active or pending work. Check the session before retrying or continuing.");
            return;
          }
          bound.verifyReattachedInput = false;
        }
        if (mustVerify) {
          delete bound.verifyingTurnStart;
          delete bound.cancelVerifyingStart;
          claimedStart = undefined;
        }
        bound.permissionMode = permissionModeOf(parsed.data.options);
        refreshSessionPolicy(bound, parsed.data);
        respondResult(id, {});
        answered = true;
        // Only a fresh fork waits; an unconditional await would let a steer
        // that races turn/start run ahead of the first prompt.
        const forkHydration = forkHydrations.get(parsed.data.threadId);
        if (forkHydration) await forkHydration;
        // ponytail: bind-only input seeds BB display; the OpenCode turn already exists
        if (bound.bindSeedPending) {
          bound.bindSeedPending = false;
          bound.bindOnly = false;
          if (parsed.data.clientRequestId) {
            emitDeltas(parsed.data.threadId, [
              {
                kind: "input.accepted",
                clientRequestId: parsed.data.clientRequestId,
              },
            ]);
          }
          return;
        }
        await runOpeningPrompt({
          threadId: parsed.data.threadId,
          sessionId: bound.sessionId,
          input: parsed.data.input,
          options: parsed.data.options,
          clientRequestId: parsed.data.clientRequestId,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (answered) failIssuedTurn(parsed.data.threadId, message);
        else respondError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR, message);
      } finally {
        if (claimedStart) {
          delete claimedStart.verifyingTurnStart;
          delete claimedStart.cancelVerifyingStart;
        }
        parkStartGuardOnLive(parsed.data.threadId, startGuard);
      }
    })();
  },

  [BRIDGE_REQUEST_METHODS.turnSteer]: (id, params) => {
    const parsed = turnSteerParamsSchema.safeParse(params);
    if (!parsed.success) {
      respondError(
        id,
        BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
        "Invalid params for turn/steer",
        parsed.error.issues,
      );
      return;
    }
    const bound = sessions.get(parsed.data.threadId);
    if (!bound) {
      respondError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR, "Unknown thread");
      return;
    }
    if (bound.recoveryRecordInvalid) {
      respondError(id, BRIDGE_JSON_RPC_ERRORS.NO_ACTIVE_TURN, "Cannot verify recovery ownership; check OpenCode before continuing.");
      return;
    }
    if (expiredRecoverySessions.has(bound.sessionId)) {
      respondError(id, BRIDGE_JSON_RPC_ERRORS.NO_ACTIVE_TURN, "Recovery timed out; check OpenCode before continuing.");
      return;
    }
    if (unconfirmedStops.has(bound.sessionId)) {
      respondError(id, BRIDGE_JSON_RPC_ERRORS.NO_ACTIVE_TURN, "OpenCode stop is unconfirmed; check the session before continuing.");
      return;
    }
    const steerLive = liveTurns.get(parsed.data.threadId);
    if (bound.verifyingTurnStart) {
      respondError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR, "OpenCode is already verifying a turn start; keep this input queued.");
      return;
    }
    if (steerLive?.restoredAmbiguousWrite || retiredBbTurnIds.get(parsed.data.threadId)?.has(parsed.data.expectedTurnId) ||
        (steerLive?.expectedBbTurnId && steerLive.expectedBbTurnId !== parsed.data.expectedTurnId)) {
      respondError(id, BRIDGE_JSON_RPC_ERRORS.NO_ACTIVE_TURN, "The requested turn is no longer active.");
      return;
    }
    if (steerLive) steerLive.expectedBbTurnId ??= parsed.data.expectedTurnId;
    if (steerLive?.promptIssued && !persistLiveRecovery(steerLive)) {
      respondError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR, "Cannot persist OpenCode recovery ownership; follow-up was not sent.");
      return;
    }
    const startGuard = liveTurns.get(parsed.data.threadId)?.startGuard
      ? undefined
      : acquireStartGuard();
    if (startGuard === null) {
      respondError(
        id,
        BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
        `OpenCode ${exclusiveKind() ?? "maintenance"} already in progress`,
      );
      return;
    }
    const dispatch = () => {
      bound.permissionMode = permissionModeOf(parsed.data.options);
      refreshSessionPolicy(bound, parsed.data);
      respondResult(id, {});
      return runSteer({
        threadId: parsed.data.threadId,
        sessionId: bound.sessionId,
        input: parsed.data.input,
        options: parsed.data.options,
        clientRequestId: parsed.data.clientRequestId,
      });
    };
    const reportSteerFailure = (error: unknown) => {
      unknownLogLines.push(`steer-error ${String(error)}`);
      emitDeltas(parsed.data.threadId, [{
        kind: "provider.warning",
        category: "general",
        summary: "Could not deliver follow-up",
        details: error instanceof Error ? error.message : String(error),
        vouchedTurn: true,
      }]);
    };
    if (!steerLive && (bound.retryGuardUnknown || bound.retryGuard || bound.verifyReattachedInput)) {
      bound.verifyingTurnStart = true;
      bound.cancelVerifyingStart = false;
      void (async () => {
        let claimed = true;
        let answered = false;
        try {
          const guard = bound.retryGuard;
          const ownershipError = await verifyInputOwnership(bound);
          if (ownershipError || !inputOwnershipStillCurrent(bound, guard)) {
            respondError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
              ownershipError ?? "OpenCode may have active or pending work. Check the session before retrying or continuing.");
            return;
          }
          bound.verifyReattachedInput = false;
          delete bound.verifyingTurnStart;
          delete bound.cancelVerifyingStart;
          claimed = false;
          answered = true;
          await dispatch();
        } catch (error) {
          if (answered) reportSteerFailure(error);
          else respondError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR, error instanceof Error ? error.message : String(error));
        } finally {
          if (claimed) {
            delete bound.verifyingTurnStart;
            delete bound.cancelVerifyingStart;
          }
          if (startGuard) parkStartGuardOnLive(parsed.data.threadId, startGuard);
        }
      })();
      return;
    }
    void dispatch()
      .catch(reportSteerFailure)
      .finally(() => {
        if (startGuard) parkStartGuardOnLive(parsed.data.threadId, startGuard);
      });
  },

  [BRIDGE_REQUEST_METHODS.skillsConfigure]: (id, params) => {
    const parsed = skillsConfigureParamsSchema.safeParse(params);
    if (!parsed.success) {
      respondError(
        id,
        BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
        "Invalid params for skills/configure",
        parsed.error.issues,
      );
      return;
    }
    configuredSkillRoots = parsed.data.roots as SkillConfigureRoot[];
    respondResult(id, { ok: true });
  },

  [BRIDGE_REQUEST_METHODS.threadNameSet]: (id, params) => {
    const parsed = threadNameSetParamsSchema.safeParse(params);
    if (!parsed.success) {
      respondError(
        id,
        BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
        "Invalid params for thread/name/set",
        parsed.error.issues,
      );
      return;
    }
    void (async () => {
      try {
        const sessionId = parsed.data.providerThreadId;
        const title = parsed.data.title.trim();
        if (!title) {
          respondError(
            id,
            BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
            "Thread title is empty",
          );
          return;
        }
        const active = await ensureClient();
        lastTitles.set(sessionId, title);
        userPinnedTitles.add(sessionId);
        await active.updateSession(sessionId, { title });
        debugLog(`title set ses=${sessionId} ${title}`);
        respondResult(id, {});
      } catch (error) {
        respondError(
          id,
          BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
          error instanceof Error ? error.message : String(error),
        );
      }
    })();
  },

  [BRIDGE_REQUEST_METHODS.threadStop]: (id, params) => {
    const parsed = threadStopParamsSchema.safeParse(params);
    if (!parsed.success) {
      respondError(
        id,
        BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
        "Invalid params for thread/stop",
        parsed.error.issues,
      );
      return;
    }
    if (parsed.data.intent !== "interrupt") {
      respondResult(id, {});
      return;
    }
    const stoppingLive = liveTurns.get(parsed.data.threadId);
    const bound = sessions.get(parsed.data.threadId);
    if (bound && bound.sessionId !== parsed.data.providerThreadId) {
      respondError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR, "OpenCode session does not match the thread.");
      return;
    }
    if (bound?.verifyingTurnStart && !stoppingLive) bound.cancelVerifyingStart = true;
    if (parsed.data.intent === "interrupt" && unconfirmedStops.has(parsed.data.providerThreadId)) {
      respondResult(id, {});
      return;
    }
    if (stoppingLive && stoppingLive.sessionId === parsed.data.providerThreadId) {
      stoppingLive.stopping = true;
      // Only a locally-created, unrestored turn can prove no remote write was
      // attempted. Observed/restored turns may already be running elsewhere.
      const noDispatch = stoppingLive.promptIssued && stoppingLive.localOpening && !stoppingLive.bindOnly &&
        !stoppingLive.initialDispatchStarted && !stoppingLive.promptAccepted && !stoppingLive.slashCommand &&
        !stoppingLive.compactDispatched && !stoppingLive.restartAmbiguousWrite && !stoppingLive.restoredAmbiguousWrite &&
        !stoppingLive.handoffBlocked && !stoppingLive.steerWritesInFlight && !stoppingLive.uncertainNativeSteer &&
        !stoppingLive.admittedNativeSteers?.size && !stoppingLive.dispatchingQueued && !stoppingLive.liveChildIds.size &&
        ![...pendingQuestion.values(), ...pendingPermission.values()].some(pending => pending.threadId === stoppingLive.threadId);
      const stop: UnconfirmedStop = {
        threadId: stoppingLive.threadId,
        inputId: stoppingLive.pollUserMessageId,
        initialPromptInFlight: stoppingLive.initialPromptInFlight,
        ambiguousWrite: Boolean(!stoppingLive.promptIssued || stoppingLive.restartAmbiguousWrite || stoppingLive.restoredAmbiguousWrite || stoppingLive.steerWritesInFlight || stoppingLive.uncertainNativeSteer || stoppingLive.admittedNativeSteers?.size || stoppingLive.dispatchingQueued ||
          stoppingLive.handoffBlocked || stoppingLive.ambiguousInitialPrompt ||
          [...pendingQuestion.values(), ...pendingPermission.values()].some((pending) =>
            pending.threadId === stoppingLive.threadId &&
            ["sending", "uncertain", "checking"].includes(pending.response?.state ?? ""))),
      };
      if (!noDispatch) {
        unconfirmedStops.set(stoppingLive.sessionId, stop);
        persistTerminalRecovery({ version: 1, threadId: stoppingLive.threadId, sessionId: stoppingLive.sessionId,
          state: "stopped", ...(stop.inputId ? { inputId: stop.inputId } : {}),
          ambiguousWrite: stop.ambiguousWrite || Boolean(stop.initialPromptInFlight) || stoppingLive.stopEligibleChildIds.size > 0 });
      }
      // Interrupt only on the current connection, before any await. The API
      // targets the whole session, so never enqueue this write for recovery.
      const active = client;
      const epoch = connectionEpoch;
      const sessionId = stoppingLive.sessionId;
      const evidence = stoppingLive.stopRecoveryEvidence;
      const ownsRecoveredWork = Boolean(evidence && evidence.epoch === epoch &&
        evidence.inputId === stoppingLive.pollUserMessageId && !stoppingLive.bindOnly &&
        !stoppingLive.restoredOwnershipUncertain && !stoppingLive.restoredPermissionUncertain &&
        !stoppingLive.restoredQuestionUncertain && !stoppingLive.restoredChildrenUncertain);
      const online = !noDispatch && active && !reconnectNeeded && !reconnectPromise && !stop.ambiguousWrite && !stop.initialPromptInFlight && !stoppingLive.stopOwnershipUncertain &&
        (!stoppingLive.recovering || ownsRecoveredWork) && !stoppingLive.recoveryUncertain && !stoppingLive.idleSeen &&
        !stoppingLive.parentBoundaryEmitted && (stoppingLive.promptAccepted ||
          stoppingLive.slashCommand?.accepted || stoppingLive.compactDispatched);
      recoveryTimeout.recovered(stoppingLive);
      if (online) {
        stop.checking = true;
        const parentAbort = active.abort(sessionId, boundDirectory(sessionId)).catch(() => false);
        // Snapshot only children observed on this accepted, uninterrupted turn.
        // Issue all writes now: neither child nor parent Stop is ever replayed.
        const childAborts = [...stoppingLive.stopEligibleChildIds].map(childId =>
          active.abort(childId, bound?.cwd).catch(() => false));
        void (async () => {
          const [interrupted, ...childrenInterrupted] = await Promise.all([parentAbort, ...childAborts]);
          if (unconfirmedStops.get(sessionId) !== stop) return;
          stop.checking = false;
          const connected = client === active && connectionEpoch === epoch && !reconnectNeeded;
          if (interrupted && connected && childrenInterrupted.every(Boolean)) {
            unconfirmedStops.delete(sessionId);
            retireRecoveryRecord(stop.threadId);
          } else {
            // A failed or ambiguous child interrupt cannot be proved by the
            // parent's log. Keep the durable guard rather than replaying it.
            stop.ambiguousWrite ||= childrenInterrupted.some(result => !result) || (!connected && childAborts.length > 0);
            persistTerminalRecovery({ version: 1, threadId: stop.threadId, sessionId, state: "stopped",
              ...(stop.inputId ? { inputId: stop.inputId } : {}), ambiguousWrite: stop.ambiguousWrite });
            showUnconfirmedStop(stop.threadId);
          }
        })();
      }
      for (const [key, pending] of [...pendingQuestion, ...pendingPermission]) {
        if (pending.threadId !== stoppingLive.threadId) continue;
        pending.status = "settled";
        delete pending.response;
        pendingQuestion.delete(key);
        pendingPermission.delete(key);
      }
      for (const [childId, child] of backgroundChildren) {
        if (child.parentSessionId === stoppingLive.sessionId) {
          backgroundChildren.delete(childId);
          recoveringChildren.delete(childId);
          pendingChildTerminals.delete(childId);
        }
      }
      if (!online && !noDispatch) showUnconfirmedStop(parsed.data.threadId);
      if (stoppingLive.compactItemOpen) {
        stoppingLive.compactItemOpen = false;
        emitDeltas(parsed.data.threadId, [{ kind: "item.close", key: { channel: "compaction" }, status: "interrupted", item: { type: "compaction" } }]);
      }
      if (noDispatch) {
        // A preallocated ID is not a provider checkpoint until dispatch.
        stoppingLive.pollUserMessageId = undefined;
        stoppingLive.turnUserMessageId = undefined;
        // Make Stop durable even if removal of the earlier active snapshot
        // fails; closeLiveTurn will normally remove this verified record.
        persistTerminalRecovery({ version: 1, threadId: stoppingLive.threadId,
          sessionId: stoppingLive.sessionId, state: "verified",
          ...(expiredTerminalEvents.get(stoppingLive.sessionId)?.size
            ? { retiredTerminals: [...expiredTerminalEvents.get(stoppingLive.sessionId)!] } : {}) });
        // A successor must not wait on abandoned agent/model discovery.
        openingTurns.delete(parsed.data.threadId);
      }
      emitDeltas(parsed.data.threadId, closeOpenedItems(stoppingLive.mapState));
      closeLiveTurn(parsed.data.threadId, "interrupted");
      respondResult(id, {});
      return;
    }
    respondResult(id, {});
  },
};

async function settleIssuedTurn(
  threadId: string,
  sessionId: string,
  active: OpenCodeClient,
): Promise<void> {
  const liveAfter = liveTurns.get(threadId);
  if (!liveAfter || liveAfter.parentBoundaryEmitted || liveAfter.settling || liveAfter.stopping) return;
  if (liveAfter.recovering || liveAfter.recoveryUncertain || recoveryTimeout.isPending(liveAfter)) return;
  const epoch = connectionEpoch;
  if ([...pendingQuestion.values(), ...pendingPermission.values()].some(
    (pending) => pending.threadId === threadId && Boolean(pending.response),
  )) return;
  if (liveAfter.uncertainNativeSteer || liveAfter.dispatchingNativeSteers || liveAfter.pendingNativeSteers?.length) return;
  if (liveAfter.dispatchingQueued) {
    liveAfter.queuedIdleSeen = true;
    return;
  }
  if (liveAfter.compacting || liveAfter.handoffBlocked) return;
  const settlementRestart = liveAfter.steerRestart;
  if (settlementRestart && settlementRestart.phase !== "running") {
    debugLog(`settle wait steer restart ses=${sessionId}`);
    return;
  }
  if (!settlementRestart) {
    const queued = takeQueuedSteer(liveAfter);
    if (queued) {
      await flushSteerBody(threadId, sessionId, active, liveAfter, queued);
      return;
    }
  }
  liveAfter.settling = true;
  let messages: HydrateMessage[];
  if (settlementRestart) {
    const reconciliation = await reconcileSteerRestart(
      threadId,
      sessionId,
      active,
      settlementRestart,
    );
    if (
      liveTurns.get(threadId) !== liveAfter ||
      liveAfter.parentBoundaryEmitted
    ) {
      return;
    }
    if (!reconciliation) {
      liveAfter.settling = false;
      return;
    }
    if (reconciliation.status === "failed") {
      liveAfter.settling = false;
      closeLiveTurn(
        threadId,
        "failed",
        reconciliation.message ?? "OpenCode corrected turn failed",
      );
      return;
    }
    messages = reconciliation.messages;
  } else {
    try {
      messages = await readSessionMessages(
        active,
        sessionId,
        "settle",
        RECONCILE_HISTORY_LIMIT,
      );
    } catch (error) {
      liveAfter.settling = false;
      debugLog(`turn settlement=deferred cause=${isAbortTimeout(error) ? "timeout" : "unavailable"}`);
      void onStreamClosed();
      return;
    }
  }
  if (client !== active || connectionEpoch !== epoch || reconnectNeeded || liveTurns.get(threadId) !== liveAfter ||
      liveAfter.recovering || liveAfter.recoveryUncertain || recoveryTimeout.isPending(liveAfter)) {
    liveAfter.settling = false;
    return;
  }
  if ([...pendingQuestion.values()].some(
    (pending) => pending.threadId === threadId && pending.status !== "settled",
  )) {
    liveAfter.settling = false;
    return;
  }
  if ([...pendingPermission.values()].some(
    (pending) => pending.threadId === threadId && pending.status !== "settled" && !pending.response,
  )) {
    try {
      const currentRequests = new Map([...pendingPermission].filter(([, pending]) =>
        pending.threadId === threadId && pending.sessionId === sessionId && !pending.response,
      ));
      const asks = await active.listPendingPermissions(sessionId, boundDirectory(sessionId));
      const waitingIds = outstandingRequestIds(asks, sessionId);
      if (client !== active || connectionEpoch !== epoch || reconnectNeeded ||
          liveTurns.get(threadId) !== liveAfter || liveAfter.stopping || liveAfter.recovering || liveAfter.recoveryUncertain || recoveryTimeout.isPending(liveAfter) || waitingIds === undefined ||
          [...currentRequests.values()].some((pending) => waitingIds.has(pending.requestId))) {
        liveAfter.settling = false;
        return;
      }
      for (const [id, pending] of currentRequests) {
        if (pendingPermission.get(id) === pending && !pending.response) {
          pendingPermission.delete(id);
        }
      }
    } catch {
      liveAfter.settling = false;
      return;
    }
  }
  if ([...pendingQuestion.values(), ...pendingPermission.values()].some(
    (pending) => pending.threadId === threadId && Boolean(pending.response),
  )) {
    liveAfter.settling = false;
    for (const [id, pending] of [...pendingQuestion, ...pendingPermission]) {
      if (pending.threadId === threadId && pending.response && client === active && !reconnectNeeded) {
        void deliverPendingResponse(id, pending, active);
      }
    }
    return;
  }
  if ([...pendingQuestion.values()].some(
    (pending) => pending.threadId === threadId && pending.status !== "settled",
  )) {
    liveAfter.settling = false;
    return;
  }
  if ([...pendingPermission.values()].some(
    (pending) => pending.threadId === threadId && pending.status !== "settled",
  )) {
    liveAfter.settling = false;
    return;
  }
  if ([...pendingPermission.values()].some(
    (pending) => pending.threadId === threadId && pending.status === "settled",
  )) {
    for (const [id, pending] of pendingPermission) {
      if (pending.threadId === threadId && pending.status === "settled" && !pending.response) pendingPermission.delete(id);
    }
  }
  if (client !== active || connectionEpoch !== epoch || reconnectNeeded ||
      liveTurns.get(threadId) !== liveAfter || liveAfter.stopping || liveAfter.recovering || liveAfter.recoveryUncertain || recoveryTimeout.isPending(liveAfter)) {
    liveAfter.settling = false;
    return;
  }
  if (liveAfter.steerRestart !== settlementRestart) {
    liveAfter.settling = false;
    debugLog(`settle wait changed steer restart ses=${sessionId}`);
    return;
  }
  const lateQueued = takeQueuedSteer(liveAfter);
  if (lateQueued) {
    if (settlementRestart) liveAfter.steerRestart = undefined;
    liveAfter.settling = false;
    await flushSteerBody(threadId, sessionId, active, liveAfter, lateQueued);
    return;
  }
  const leftovers: ThreadDelta[] = [];
  const streamedText = hasStreamedAgentText(liveAfter);
  debugLog(
    `settle streamed=${streamedText} emitted_count=${liveAfter.mapState.emittedText.size} closed_count=${liveAfter.mapState.closedTextChannels.size} buffer_count=${liveAfter.textBuffers.size}`,
  );
  const assistantMessages = currentAssistantMessages(liveAfter, messages);
  if (
    liveAfter.pollUserMessageId &&
    assistantMessages.length === 0 &&
    !messages.some((message) => message.info.id === liveAfter.pollUserMessageId)
  ) {
    debugLog(
      `settle boundary outside bounded history ses=${sessionId} limit=${RECONCILE_HISTORY_LIMIT}`,
    );
  }
  for (const message of assistantMessages) {
    for (const part of message.parts) {
      if (part.type === "text" || part.type === "text-delta") {
        if (streamedText) {
          const body = part.text;
          if (typeof body === "string" && body.length > 0) {
            for (const [id, text] of liveAfter.mapState.emittedText) {
              if (id.startsWith("reasoning:") || liveAfter.mapState.closedTextChannels.has(id)) {
                continue;
              }
              if (text === body) {
                leftovers.push(...closeText(id, text));
                liveAfter.mapState.closedTextChannels.add(id);
                liveAfter.textBuffers.delete(id);
                break;
              }
            }
          }
          continue;
        }
        leftovers.push(
          ...mapPartDelta({
            state: liveAfter.mapState,
            part,
            sessionId,
          }),
        );
        if (part.text && part.id) {
          leftovers.push(
            ...closeText(
              resolveAgentTextChannel(liveAfter.mapState, part.id, part.text),
              part.text,
            ),
          );
        }
        continue;
      }
      leftovers.push(
        ...mapPartDelta({
          state: liveAfter.mapState,
          part,
          sessionId,
        }),
      );
    }
  }
  leftovers.push(...closePendingAgentText(liveAfter));
  if (leftovers.length > 0) emitDeltas(threadId, leftovers);
  await rememberCatalogWindows(active);
  if (client !== active || connectionEpoch !== epoch || reconnectNeeded ||
      liveTurns.get(threadId) !== liveAfter || liveAfter.stopping || liveAfter.parentBoundaryEmitted ||
      liveAfter.recovering || liveAfter.recoveryUncertain || recoveryTimeout.isPending(liveAfter)) {
    liveAfter.settling = false;
    return;
  }
  if (liveAfter.steerRestart !== settlementRestart ||
      [...pendingQuestion.values(), ...pendingPermission.values()].some((pending) =>
        pending.threadId === threadId && (pending.status !== "settled" || Boolean(pending.response)),
      )) {
    liveAfter.settling = false;
    return;
  }
  const queuedAfterCatalog = takeQueuedSteer(liveAfter);
  if (queuedAfterCatalog) {
    if (settlementRestart) liveAfter.steerRestart = undefined;
    liveAfter.settling = false;
    await flushSteerBody(threadId, sessionId, active, liveAfter, queuedAfterCatalog);
    return;
  }
  // A legacy ID-less idle alone cannot retire a guard after an accepted write.
  const owned = messages.findIndex(message => message.info.role === "user" && message.info.id === liveAfter.turnUserMessageId);
  const tail = messages.slice(owned + 1);
  const terminal = tail.findIndex(message => message.info.role === "idle" && message.info.outcome === "succeeded");
  retireRetryGuardForLive(liveAfter, owned >= 0 && terminal >= 0 &&
    !tail.slice(0, terminal).some(message => message.info.role === "user") &&
    !tail.slice(terminal + 1).some(message => message.info.role === "user" || message.info.role === "idle"));
  liveAfter.parentBoundaryEmitted = true;
  forgetQuestions(threadId);
  dropLiveTurn(threadId);
  emitDeltas(threadId, [
    {
      ...completedTurnBoundary(messages),
      ...liveTurnCheckpoint(liveAfter),
    },
    ...usageDeltasFromMessages(messages, modelContextWindows),
  ]);
  // Native ensureTitle forks on the first prompt step and may finish after idle.
  await syncSessionTitle(sessionId);
  watchEnsureTitle(sessionId);
}

function publishedOpenCodeTitle(sessionId: string): boolean {
  const title = lastTitles.get(sessionId);
  return Boolean(title && shouldPublishOpenCodeTitle(title));
}

const TITLE_WATCH_MS = process.env.VITEST
  ? [1, 1, 1]
  : [800, 2000, 4000, 8000, 15000];

/** ensureTitle is `forkIn` and often dies when `small_model` 503s. */
function watchEnsureTitle(sessionId: string): void {
  if (publishedOpenCodeTitle(sessionId)) return;
  const epoch = titleWatchEpoch;
  void (async () => {
    for (const delay of TITLE_WATCH_MS) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (epoch !== titleWatchEpoch) return;
      if (publishedOpenCodeTitle(sessionId)) return;
      if (await syncSessionTitle(sessionId)) return;
    }
    if (epoch !== titleWatchEpoch) return;
    await recoverEnsureTitle(sessionId);
  })();
}

async function recoverEnsureTitle(sessionId: string): Promise<boolean> {
  if (!client || publishedOpenCodeTitle(sessionId)) return false;
  if (userPinnedTitles.has(sessionId)) return false;
  const threadId = sessionToThread.get(sessionId);
  if (!threadId) return false;
  try {
    const session = await client.getSession(sessionId);
    if (session.parentID) return false;
    const currentTitle = session.title;
    if (
      currentTitle &&
      shouldPublishOpenCodeTitle(currentTitle) &&
      !currentTitle.startsWith(CORRELATION_TITLE_PREFIX)
    ) {
      return syncSessionTitle(sessionId);
    }
    const messages = await readSessionMessages(
      client,
      sessionId,
      "title",
      TITLE_HISTORY_LIMIT,
    );
    const title = greetingSessionTitle(firstVisibleUserText(messages));
    if (!title) return false;
    debugLog(`title recover ses=${sessionId} ${title}`);
    const updated = await client.updateSession(sessionId, { title });
    const next = updated.title ?? title;
    lastTitles.set(sessionId, next);
    if (!shouldPublishOpenCodeTitle(next)) return false;
    emitDeltas(threadId, [{ kind: "thread.name", name: next }]);
    return true;
  } catch {
    return false;
  }
}

function takeQueuedSteer(live: LiveTurn): PendingPrompt | undefined {
  return live.pendingPrompts.shift();
}

function usableSteerLive(
  threadId: string,
  sessionId: string,
): LiveTurn | undefined {
  const live = liveTurns.get(threadId);
  if (
    !live ||
    live.parentBoundaryEmitted ||
    live.stopping ||
    live.sessionId !== sessionId
  ) {
    return undefined;
  }
  return live;
}

interface SteerReconciliation {
  messages: HydrateMessage[];
  status: "completed" | "failed";
  message?: string;
}

async function reconcileSteerRestart(
  threadId: string,
  sessionId: string,
  active: OpenCodeClient,
  restart: SteerRestart,
): Promise<SteerReconciliation | undefined> {
  const live = liveTurns.get(threadId);
  if (
    !live ||
    live.parentBoundaryEmitted ||
    live.stopping ||
    live.sessionId !== sessionId ||
    live.steerRestart !== restart ||
    restart.phase !== "running"
  ) {
    return undefined;
  }
  const fact = restart.lastError
    ? "error"
    : restart.idleSeen
      ? "idle"
      : "none";
  let running: boolean;
  try {
    running = await active.sessionIsRunning(sessionId, boundDirectory(sessionId));
  } catch {
    return undefined;
  }
  if (running) {
    debugLog(`steer reconcile fact=${fact} live=busy ses=${sessionId}`);
    return undefined;
  }

  let messages: HydrateMessage[];
  try {
    messages = await readSessionMessages(
      active,
      sessionId,
      "steer-reconcile",
      RECONCILE_HISTORY_LIMIT,
    );
  } catch {
    return undefined;
  }
  const assistants = currentAssistantMessages(live, messages);
  if (assistants.length === 0 || !lastAssistantSettled(assistants)) {
    debugLog(
      `steer reconcile fact=${fact} live=idle assistant=pending ses=${sessionId}`,
    );
    return undefined;
  }

  try {
    if (await active.sessionIsRunning(sessionId, boundDirectory(sessionId))) {
      debugLog(
        `steer reconcile fact=${fact} live=busy-after-history ses=${sessionId}`,
      );
      return undefined;
    }
  } catch {
    return undefined;
  }
  const finalAssistant = assistants.at(-1);
  const failed = finalAssistant?.parts.some(
    (part) => part.state?.status === "error",
  );
  debugLog(
    `steer reconcile fact=${fact} live=idle assistant=terminal ses=${sessionId}`,
  );
  return {
    messages,
    status: failed ? "failed" : "completed",
    ...(failed &&
      restart.lastError?.phase === "running" &&
      restart.lastError.status === "failed"
      ? { message: restart.lastError.message }
      : {}),
  };
}

let lastOpenCodeIdTimestamp = 0;
let openCodeIdCounter = 0;

/** OpenCode Identifier.ascending wire format for client-owned prompt boundaries. */
function nextOpenCodeId(prefix: "msg" | "prt"): string {
  const now = Date.now();
  if (now !== lastOpenCodeIdTimestamp) {
    lastOpenCodeIdTimestamp = now;
    openCodeIdCounter = 0;
  }
  openCodeIdCounter += 1;
  const value = BigInt(now) * 0x1000n + BigInt(openCodeIdCounter);
  const hex = (value & 0xffffffffffffn).toString(16).padStart(12, "0");
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  let random = "";
  for (let index = 0; index < 14; index += 1) {
    random += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `${prefix}_${hex}${random}`;
}

function nextMessageId(): string {
  return nextOpenCodeId("msg");
}

function stableSteerPrompt(body: Record<string, unknown>): {
  messageID: string;
  body: Record<string, unknown>;
} {
  const messageID = nextMessageId();
  return {
    messageID,
    body: { ...body, messageID },
  };
}

async function promptForLiveTurn(
  active: OpenCodeClient,
  sessionId: string,
  live: LiveTurn,
  body: Record<string, unknown>,
  directory?: string,
): Promise<void> {
  const messageID = live.dispatchingQueued || live.promptAccepted || !live.pollUserMessageId ? nextMessageId() : live.pollUserMessageId;
  live.pollUserMessageId = messageID;
  live.turnUserMessageId ??= messageID;
  if (!persistLiveRecovery(live)) throw new Error("Cannot persist OpenCode recovery ownership; prompt was not sent.");
  if (live.dispatchingQueued) {
    live.stopEvidenceRevision = (live.stopEvidenceRevision ?? 0) + 1;
    live.stopRecoveryEvidence = undefined;
    live.stopOwnershipUncertain = false;
  }
  live.initialDispatchStarted = true;
  live.initialPromptInFlight = true;
  try {
    await active.promptAsync(sessionId, { ...body, messageID }, directory);
  } finally {
    live.initialPromptInFlight = false;
    const stop = unconfirmedStops.get(sessionId);
    if (live.stopping && stop?.inputId === messageID && stop.threadId === live.threadId) {
      stop.initialPromptInFlight = false;
      persistTerminalRecovery({ version: 1, threadId: stop.threadId, sessionId, state: "stopped",
        inputId: messageID, ambiguousWrite: stop.ambiguousWrite });
      void reconcileStoppedSession(sessionId);
    }
  }
  live.promptAccepted = true;
  if (live.restartAmbiguousWrite) {
    live.restartAmbiguousWrite = false;
  }
  persistLiveRecovery(live);
}

async function flushSteerBody(
  threadId: string,
  sessionId: string,
  active: OpenCodeClient,
  live: LiveTurn,
  queued: PendingPrompt,
): Promise<void> {
  live.dispatchingQueued = true;
  // The idle that opened this handoff belongs to the preceding request.
  live.idleSeen = false;
  try {
    let current: PendingPrompt | undefined = queued;
    while (current && liveTurns.get(threadId) === live && !live.stopping) {
      const previousPollId = live.pollUserMessageId;
      const previousCheckpointId = live.turnUserMessageId;
      try {
        // This legacy handoff changes the execution boundary. A crash during
        // its acknowledgement must not settle or replay the preceding turn.
        live.restartAmbiguousWrite = true;
        if (!persistLiveRecovery(live)) throw new Error("Cannot persist OpenCode recovery ownership; follow-up was not sent.");
        await promptForLiveTurn(active, sessionId, live, current.body, boundDirectory(sessionId));
        if (current.clientRequestId && liveTurns.get(threadId) === live && !live.stopping) {
          emitDeltas(threadId, [{ kind: "input.accepted", clientRequestId: current.clientRequestId }]);
        }
        break;
      } catch (error) {
        if (liveTurns.get(threadId) !== live || live.stopping) return;
        emitDeltas(threadId, [{
          kind: "provider.warning",
          category: "general",
          summary: "Queued input dispatch failed",
          details: error instanceof Error ? error.message : String(error),
          vouchedTurn: true,
        }]);
        if (!isRejectedSessionRequest(error)) {
          // The service may have accepted this prompt. Wait for its exact message in history.
          live.handoffBlocked = true;
          live.ambiguousPrompt = current;
          const uncertain = current;
          setTimeout(() => {
            if (liveTurns.get(threadId) !== live || live.ambiguousPrompt !== uncertain || live.stopping) return;
            const ids = [uncertain, ...live.pendingPrompts]
              .map((prompt) => prompt.clientRequestId)
              .filter(Boolean)
              .join(", ");
            emitDeltas(threadId, [{
              kind: "provider.warning",
              category: "general",
              summary: "Queued input outcome unknown",
              details: `Stop this turn; do not resend the first input until checking history. Held request IDs: ${ids || "unavailable"}`,
              vouchedTurn: true,
            }]);
          }, 60_000).unref();
          return;
        }
        live.pollUserMessageId = previousPollId;
        live.turnUserMessageId = previousCheckpointId;
        live.restartAmbiguousWrite = false;
        persistLiveRecovery(live);
        // The rejected write did not consume the later inputs. If recovery
        // began while it was in flight, leave them in place until the prior
        // execution is correlated again instead of sending into an outage.
        if (live.recovering || live.recoveryUncertain || recoveryTimeout.isPending(live) || reconnectNeeded) return;
        current = takeQueuedSteer(live);
        if (!current) live.queuedIdleSeen = true;
      }
    }
  } finally {
    live.dispatchingQueued = false;
    if (live.recovering || live.recoveryUncertain || recoveryTimeout.isPending(live) || reconnectNeeded) {
      // An idle that raced the acknowledgement may be the shutdown gap.
      // Recovery will prove the actual terminal before the next handoff.
      live.queuedIdleSeen = false;
    }
    if (live.queuedIdleSeen && !live.handoffBlocked && liveTurns.get(threadId) === live && !live.stopping) {
      live.queuedIdleSeen = false;
      await settleIssuedTurn(threadId, sessionId, active);
    }
  }
}

function steerPromptBody(args: {
  threadId: string;
  sessionId: string;
  input: readonly PromptInput[];
  options: unknown;
}): { ok: true; body: Record<string, unknown> } | { ok: false; reason: string } {
  const options = providerOptions(args.options);
  // V2 agent/model/instructions are sticky session state: a follow-up that
  // names no agent must not switch the running session back to build, and
  // must keep the bound project instructions.
  const explicitAgent = typeof options.agent === "string" ? options.agent : undefined;
  const model =
    typeof (args.options as { model?: unknown })?.model === "string"
      ? ((args.options as { model: string }).model as string)
      : (lastPromptedModels.get(args.sessionId) ?? lastPromptedModel);
  const built = buildPrompt({
    agent: explicitAgent ?? "build",
    input: args.input,
    model,
    instructions: sessions.get(args.threadId)?.instructions ?? instructionsOf(args.options),
  });
  if (!built.ok) return built;
  const variant = openCodeVariantFor(reasoningLevelOf(args.options));
  const body: Record<string, unknown> = { ...built.prompt, ...(variant ? { variant } : {}) };
  if (!explicitAgent) delete body.agent;
  return { ok: true, body };
}

async function waitForSteerRunnerRelease(
  active: OpenCodeClient,
  sessionId: string,
  directory?: string,
): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (await active.sessionIsRunning(sessionId, directory)) {
    if (Date.now() >= deadline) {
      throw new Error("OpenCode session did not stop after abort");
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** An acknowledgement means admission, not that the correction was delivered. */
function acknowledgeNativeSteer(live: LiveTurn, prompt: PendingPrompt): void {
  if (typeof prompt.body.messageID === "string") {
    (live.admittedNativeSteers ??= new Set()).add(prompt.body.messageID);
    (live.restartSteers ??= new Map()).set(prompt.body.messageID, { clientRequestId: prompt.clientRequestId, admitted: true });
    if (!persistLiveRecovery(live)) return;
  }
  if (prompt.clientRequestId && usableSteerLive(live.threadId, live.sessionId) === live) {
    emitDeltas(live.threadId, [{ kind: "input.accepted", clientRequestId: prompt.clientRequestId }]);
  }
}

async function drainNativeSteers(live: LiveTurn): Promise<void> {
  if (live.dispatchingNativeSteers || live.uncertainNativeSteer || !live.pendingNativeSteers?.length) return;
  live.dispatchingNativeSteers = true;
  try {
    while (live.pendingNativeSteers.length && !live.uncertainNativeSteer &&
           usableSteerLive(live.threadId, live.sessionId) === live) {
      await openingTurns.get(live.threadId);
      if (usableSteerLive(live.threadId, live.sessionId) !== live) return;
      let active: OpenCodeClient;
      try {
        active = await ensureClient();
      } catch {
        // No prompt write was attempted; retain the input for the next reconciliation.
        return;
      }
      if (usableSteerLive(live.threadId, live.sessionId) !== live || reconnectNeeded || live.recoveryUncertain) return;
      if (live.ambiguousInitialPrompt || live.handoffBlocked || live.compacting) return;
      if ([...pendingQuestion.values(), ...pendingPermission.values()].some(p =>
        p.threadId === live.threadId && (p.status === "pending" || Boolean(p.response)))) return;
      // Re-read the execution boundary before a correction that waited through
      // recovery; a different client may have started newer work meanwhile.
      if (live.recovering) {
        const epoch = connectionEpoch;
        try {
          const history = await readSessionMessages(active, live.sessionId, "steer-before", RECONCILE_HISTORY_LIMIT);
          const start = history.findIndex(message => message.info.id === live.pollUserMessageId && message.info.role === "user");
          if (start < 0 || !lastUserBelongsToTurn(live, history) || history.slice(start + 1).some(message => message.info.role === "idle") ||
              !await active.sessionIsRunning(live.sessionId, boundDirectory(live.sessionId)) ||
              client !== active || connectionEpoch !== epoch || reconnectNeeded || live.recoveryUncertain ||
              usableSteerLive(live.threadId, live.sessionId) !== live ||
              [...pendingQuestion.values(), ...pendingPermission.values()].some(p => p.threadId === live.threadId && (p.status === "pending" || Boolean(p.response)))) return;
        } catch { return; }
      }
      const current = live.pendingNativeSteers.shift()!;
      const inputId = current.body.messageID;
      if (typeof inputId === "string") {
        (live.restartSteers ??= new Map()).set(inputId, { clientRequestId: current.clientRequestId, admitted: false });
        if (!persistLiveRecovery(live)) {
          live.restartSteers.delete(inputId);
          emitDeltas(live.threadId, [{ kind: "provider.warning", category: "general", summary: "Could not deliver follow-up",
            details: "Cannot persist recovery ownership. The correction was not sent.", vouchedTurn: true }]);
          return;
        }
      }
      live.steerWritesInFlight = (live.steerWritesInFlight ?? 0) + 1;
      try {
        await active.promptAsync(live.sessionId, current.body, boundDirectory(live.sessionId));
        acknowledgeNativeSteer(live, current);
      } catch (error) {
        if (usableSteerLive(live.threadId, live.sessionId) !== live) return;
        if (isRejectedSessionRequest(error)) {
          if (typeof inputId === "string") live.restartSteers?.delete(inputId);
          persistLiveRecovery(live);
          emitDeltas(live.threadId, [{ kind: "provider.warning", category: "general", summary: "Could not deliver follow-up",
            details: error instanceof Error ? error.message : String(error), vouchedTurn: true }]);
        } else {
          live.uncertainNativeSteer = current;
          emitDeltas(live.threadId, [{ kind: "provider.warning", category: "general", summary: "Follow-up delivery unconfirmed",
            details: "BB is checking whether OpenCode accepted this correction. Do not resend it.", vouchedTurn: true }]);
        }
      } finally {
        live.steerWritesInFlight -= 1;
      }
    }
  } finally {
    live.dispatchingNativeSteers = false;
  }
}

/** Match only an exact client-owned ID; absence in a snapshot is never rejection. */
async function reconcileNativeSteers(active: OpenCodeClient, live: LiveTurn, messages: readonly HydrateMessage[]): Promise<void> {
  if (live.restoredSteers && live.restartSteers?.size) {
    const epoch = connectionEpoch;
    for (const [id, steer] of live.restartSteers) {
      if (steer.admitted || live.steerWritesInFlight || live.uncertainNativeSteer?.body.messageID === id) continue;
      const state = await classifyNativeSteerAdmission(active, live.sessionId, id, messages);
      if (client !== active || connectionEpoch !== epoch || reconnectNeeded || liveTurns.get(live.threadId) !== live || live.stopping) return;
      // Another reconciliation (or a new live write) may have resolved this ID while awaiting evidence.
      if (live.restartSteers?.get(id) !== steer || steer.admitted || live.steerWritesInFlight || live.uncertainNativeSteer?.body.messageID === id) continue;
      if (state === "unknown") continue;
      if (state === "cancelled") live.restartSteers.delete(id);
      else {
        steer.admitted = true;
        (live.admittedNativeSteers ??= new Set()).add(id);
      }
      if (!persistLiveRecovery(live)) {
        if (state === "cancelled") live.restartSteers.set(id, steer);
        else { steer.admitted = false; live.admittedNativeSteers?.delete(id); }
        return;
      }
      if (state === "admitted" && steer.clientRequestId) emitDeltas(live.threadId, [{ kind: "input.accepted", clientRequestId: steer.clientRequestId }]);
      if (state === "cancelled") emitDeltas(live.threadId, [{ kind: "provider.warning", category: "general", summary: "Follow-up cancelled",
        details: "OpenCode cancelled the pending correction.", vouchedTurn: true }]);
    }
  }
  const pending = live.uncertainNativeSteer;
  if (pending && !live.checkingNativeSteer) {
    live.checkingNativeSteer = true;
    const epoch = connectionEpoch;
    try {
      const id = pending.body.messageID;
      const state = typeof id === "string"
        ? await classifyNativeSteerAdmission(active, live.sessionId, id, messages)
        : "unknown";
      if (client !== active || connectionEpoch !== epoch || reconnectNeeded ||
          usableSteerLive(live.threadId, live.sessionId) !== live || live.uncertainNativeSteer !== pending) return;
      if (state !== "unknown") {
        live.uncertainNativeSteer = undefined;
        if (state === "admitted") acknowledgeNativeSteer(live, pending);
        else {
          if (typeof id === "string") live.restartSteers?.delete(id);
          persistLiveRecovery(live);
          emitDeltas(live.threadId, [{ kind: "provider.warning", category: "general", summary: "Follow-up cancelled",
            details: "OpenCode cancelled the pending correction.", vouchedTurn: true }]);
        }
      }
    } finally {
      live.checkingNativeSteer = false;
    }
  }
  if (!live.uncertainNativeSteer && !live.recoveryUncertain) void drainNativeSteers(live);
}

async function runSteer(args: {
  threadId: string;
  sessionId: string;
  input: readonly PromptInput[];
  options: unknown;
  clientRequestId?: string;
}): Promise<void> {
  const built = steerPromptBody(args);
  if (!built.ok) {
    emitDeltas(args.threadId, [
      {
        kind: "provider.warning",
        category: "general",
        summary: "Could not deliver follow-up",
        details: built.reason,
        vouchedTurn: true,
      },
    ]);
    return;
  }
  const present = liveTurns.get(args.threadId);
  if (present) present.inputVersion = (present.inputVersion ?? 0) + 1;
  const live = usableSteerLive(args.threadId, args.sessionId);
  // turn/steer means the sender chose steer: always inject. "Queue" is a
  // separate BB message mode that BB delivers as a new turn after idle.
  if (!live) {
    if (present) return;
    await runPrompt(args);
    return;
  }

  if (live.compacting || live.handoffBlocked || live.dispatchingQueued || live.pendingPrompts.length > 0) {
    live.pendingPrompts.push({ body: built.body, clientRequestId: args.clientRequestId });
    return;
  }

  // BB owns queue mode; only explicit turn/steer corrections enter this inbox.
  const stable = stableSteerPrompt({ ...built.body, delivery: "steer" });
  (live.pendingNativeSteers ??= []).push({ body: stable.body, clientRequestId: args.clientRequestId });
  await drainNativeSteers(live);
}

function runOpeningPrompt(args: Parameters<typeof runPrompt>[0]): Promise<void> {
  const prompt = runPrompt(args);
  openingTurns.set(args.threadId, prompt);
  return prompt.finally(() => {
    if (openingTurns.get(args.threadId) === prompt) openingTurns.delete(args.threadId);
  });
}

function rememberPromptedModel(sessionId: string, model: string): void {
  lastPromptedModels.set(sessionId, model);
  lastPromptedModel = model;
}

async function resolvePromptModel(
  sessionId: string,
  options: unknown,
  active: OpenCodeClient,
  preferSession = false,
): Promise<{ ok: true; id?: string } | { ok: false; reason: string }> {
  if (preferSession) {
    try {
      const fromHistory = lastModelIdFromMessages(
        await readSessionMessages(
          active,
          sessionId,
          "model",
          PROMPT_HISTORY_LIMIT,
        ),
      );
      if (fromHistory) {
        rememberPromptedModel(sessionId, fromHistory);
        return { ok: true, id: fromHistory };
      }
    } catch {
      /* history is best-effort */
    }
    return { ok: true };
  }
  const raw =
    typeof (options as { model?: unknown })?.model === "string"
      ? ((options as { model: string }).model as string).trim()
      : undefined;
  const remembered = lastPromptedModels.get(sessionId) ?? lastPromptedModel;
  let providers: Array<{ id: string; models?: unknown }> = [];
  let configured: string | undefined;
  if (raw && !raw.includes("/")) {
    try {
      const catalog = await active.providers();
      providers = catalog.providers ?? [];
    } catch {
      /* catalog is best-effort */
    }
    try {
      configured = configDefaultModelId(await active.getConfig());
    } catch {
      configured = undefined;
    }
  }
  const coerced = coerceModelRef(raw, {
    providers,
    lastPrompted: remembered,
    configured,
  });
  if (coerced) {
    rememberPromptedModel(sessionId, coerced);
    return { ok: true, id: coerced };
  }
  try {
    const fromHistory = lastModelIdFromMessages(
      await readSessionMessages(
        active,
        sessionId,
        "model-fallback",
        PROMPT_HISTORY_LIMIT,
      ),
    );
    if (fromHistory) {
      rememberPromptedModel(sessionId, fromHistory);
      return { ok: true, id: fromHistory };
    }
  } catch {
    /* history is best-effort */
  }
  return { ok: true };
}

async function resolveCompactModel(
  active: OpenCodeClient,
  options: unknown,
): Promise<{ providerID: string; modelID: string } | null> {
  const model =
    typeof (options as { model?: unknown })?.model === "string"
      ? ((options as { model: string }).model as string)
      : undefined;
  return (
    splitModelRef(model) ??
    splitModelRef(configDefaultModelId(await active.getConfig()))
  );
}

async function runCompact(args: {
  threadId: string;
  sessionId: string;
  options: unknown;
  active: OpenCodeClient;
}): Promise<void> {
  const live = liveTurns.get(args.threadId);
  if (!live) return;
  if (compactInFlight.has(args.sessionId)) {
    emitDeltas(args.threadId, [
      {
        kind: "provider.warning",
        category: "compaction-skipped",
        summary: "Context compaction skipped",
        details: "A compact is already running",
        vouchedTurn: true,
      },
    ]);
    await finishCompactTurn(args, live);
    return;
  }
  compactInFlight.add(args.sessionId);
  compactIssued.add(args.sessionId);
  const key = { channel: "compaction" };
  live.compactItemOpen = true;
  emitDeltas(args.threadId, [
    {
      kind: "item.open",
      key,
      item: { type: "compaction" },
      presentation: {
        label: { pending: "Compacting context", completed: "Compacted context" },
        icon: { glyph: "FoldVertical" },
      },
    },
  ]);
  try {
    const model = await resolveCompactModel(args.active, args.options);
    if (liveTurns.get(args.threadId) !== live || live.stopping) return;
    if (!model) {
      throw new Error("No OpenCode model available to compact");
    }
    live.compactDispatched = true;
    live.initialDispatchStarted = true;
    try {
      await args.active.summarize(args.sessionId, model);
    } finally {
      live.compactDispatched = false;
    }
    if (liveTurns.get(args.threadId) !== live || live.stopping) return;
    live.compactItemOpen = false;
    emitDeltas(args.threadId, [
      {
        kind: "item.close",
        key,
        status: "completed",
        item: { type: "compaction" },
        presentation: {
          label: {
            pending: "Compacting context",
            completed: "Compacted context",
          },
          icon: { glyph: "FoldVertical" },
        },
      },
      { kind: "context.compacted" },
    ]);
  } catch (error) {
    if (liveTurns.get(args.threadId) !== live || live.stopping) return;
    const message = error instanceof Error ? error.message : String(error);
    live.compactItemOpen = false;
    if (isCompactionSkipError(message)) {
      emitDeltas(args.threadId, [
        {
          kind: "provider.warning",
          category: "compaction-skipped",
          summary: "Context compaction skipped",
          details: message,
          vouchedTurn: true,
        },
        {
          kind: "item.close",
          key,
          status: "completed",
          item: { type: "compaction" },
        },
      ]);
      compactIssued.delete(args.sessionId);
    } else {
      compactIssued.delete(args.sessionId);
      emitDeltas(args.threadId, [
        {
          kind: "item.close",
          key,
          status: "failed",
          item: { type: "compaction" },
        },
        {
          kind: "provider.warning",
          category: "general",
          summary: "Context compaction failed",
          details: message,
          vouchedTurn: true,
        },
      ]);
    }
    if (message.startsWith("Compaction outcome unknown;")) {
      const ids = live.pendingPrompts.map((prompt) => prompt.clientRequestId).filter(Boolean).join(", ");
      emitDeltas(args.threadId, [{ kind: "provider.warning", category: "general", summary: "Held inputs need recovery", details: `Stop this turn if compaction does not finish. Held request IDs: ${ids || "unavailable"}`, vouchedTurn: true }]);
      return;
    }
  } finally {
    compactInFlight.delete(args.sessionId);
    compactIssued.delete(args.sessionId);
  }
  await finishCompactTurn(args, live);
}

async function finishCompactTurn(
  args: { threadId: string; sessionId: string; active: OpenCodeClient },
  live: LiveTurn,
): Promise<void> {
  if (liveTurns.get(args.threadId) !== live || live.stopping) return;
  live.compacting = false;
  const queued = takeQueuedSteer(live);
  if (queued) {
    await flushSteerBody(args.threadId, args.sessionId, args.active, live, queued);
    return;
  }
  live.parentBoundaryEmitted = true;
  dropLiveTurn(args.threadId);
  emitDeltas(args.threadId, [completedTurnBoundary()]);
}

async function runPrompt(args: {
  threadId: string;
  sessionId: string;
  input: readonly PromptInput[];
  options: unknown;
  clientRequestId?: string;
}): Promise<void> {
  const existing = liveTurns.get(args.threadId);
  if (existing?.promptIssued) {
    const built = steerPromptBody(args);
    if (built.ok) {
      existing.pendingPrompts.push({
        body: built.body,
        clientRequestId: args.clientRequestId,
      });
    }
    return;
  }
  if (!existing) {
    attachObservedTurn(args.threadId, args.sessionId);
  }
  const live = liveTurns.get(args.threadId);
  if (!live) return;
  live.localOpening = !existing;
  live.promptIssued = true;
  live.clientRequestId = args.clientRequestId;
  live.compacting = isCompactRequest(args.input);
  if (!live.compacting) live.pollUserMessageId = live.turnUserMessageId = nextMessageId();
  if (!persistLiveRecovery(live)) {
    failIssuedTurn(args.threadId, "Cannot persist OpenCode recovery ownership; prompt was not sent.");
    return;
  }
  if (args.clientRequestId) {
    emitDeltas(args.threadId, [
      {
        kind: "input.accepted",
        clientRequestId: args.clientRequestId,
      },
    ]);
  }

  let active: OpenCodeClient;
  try {
    active = await ensureClient();
  } catch (error) {
    if (liveTurns.get(args.threadId) !== live || live.stopping) return;
    failIssuedTurn(
      args.threadId,
      error instanceof Error ? error.message : String(error),
    );
    return;
  }
  if (liveTurns.get(args.threadId) !== live || live.parentBoundaryEmitted || live.stopping) return;
  if (live.compacting) {
    if (liveTurns.get(args.threadId) !== live || live.stopping) return;
    await runCompact({
      threadId: args.threadId,
      sessionId: args.sessionId,
      options: args.options,
      active,
    });
    return;
  }
  const options = providerOptions(args.options);
  const requested =
    typeof options.agent === "string" ? options.agent : undefined;
  let agents: OpenCodeAgent[];
  try {
    agents = await listAgentsFor(active, args.sessionId, requested);
  } catch (error) {
    if (liveTurns.get(args.threadId) !== live || live.parentBoundaryEmitted || live.stopping) return;
    throw error;
  }
  if (liveTurns.get(args.threadId) !== live || live.parentBoundaryEmitted || live.stopping) return;
  let resolved: Awaited<ReturnType<typeof resolveSelectableAgent>>;
  try {
    resolved = await resolveSelectableAgent({
      active,
      agents,
      requested,
      fallback:
        typeof options.defaultAgent === "string" ? options.defaultAgent : undefined,
      sessionId: args.sessionId,
    });
  } catch (error) {
    if (liveTurns.get(args.threadId) !== live || live.parentBoundaryEmitted || live.stopping) return;
    throw error;
  }
  if (liveTurns.get(args.threadId) !== live || live.parentBoundaryEmitted || live.stopping) return;
  if (!resolved.ok) {
    failIssuedTurn(args.threadId, resolved.reason);
    return;
  }
  const bound = sessions.get(args.threadId);
  const model = resolved.model
    ? ({ ok: true, id: resolved.model } as const)
    : await resolvePromptModel(
        args.sessionId,
        args.options,
        active,
        resolved.inheritSession,
      );
  if (liveTurns.get(args.threadId) !== live || live.parentBoundaryEmitted || live.stopping) return;
  if (!model.ok) {
    failIssuedTurn(args.threadId, model.reason);
    return;
  }
  const built = buildPrompt({
    agent: resolved.agent,
    input: args.input,
    model: model.id,
    instructions:
      bound?.instructions ?? instructionsOf(args.options),
  });
  if (!built.ok) {
    failIssuedTurn(args.threadId, built.reason);
    return;
  }
  try {
    const variant = resolved.inheritSession
      ? lastVariantFromMessages([])
      : resolved.model
        ? resolved.variant
        : openCodeVariantFor(reasoningLevelOf(args.options));
    const slash = parseLeadingSlash(firstTextPart(args.input));
    compactIssued.delete(args.sessionId);
    if (slash && !hasNonTextParts(args.input)) {
      const cwd = sessions.get(args.threadId)?.cwd;
      const listed = await active.listCommands(cwd);
      const matched = matchListedCommand(slash.name, listed);
      if (matched && !isOpenCodeCompactCommand(matched.name)) {
        // The command API does not expose a caller-supplied message ID. Keep
        // a pre-dispatch history boundary rather than inventing one or retrying.
        const history = await readSessionMessages(active, args.sessionId, "command-before", RECONCILE_HISTORY_LIMIT);
        if (liveTurns.get(args.threadId) !== live || live.stopping) return;
        const last = history.at(-1);
        if (last && !last.info.id) throw new Error("OpenCode command history has no boundary ID");
        const command: SlashCommandState = {
          previousMessageId: last?.info.id,
          emptyHistory: history.length === 0,
          accepted: false,
        };
        // The command endpoint cannot accept our preallocated input ID.
        live.pollUserMessageId = undefined;
        live.turnUserMessageId = undefined;
        live.restartAmbiguousWrite = true;
        if (!persistLiveRecovery(live)) throw new Error("Cannot persist OpenCode recovery ownership; command was not sent.");
        live.slashCommand = command;
        live.handoffBlocked = true;
        live.initialDispatchStarted = true;
        try {
          await active.sessionCommand(
            args.sessionId,
            {
              command: matched.name,
              arguments: slash.arguments,
              agent: built.prompt.agent,
              ...(model.id ? { model: model.id } : {}),
              ...(variant ? { variant } : {}),
            },
            cwd,
          );
          command.accepted = true;
          live.handoffBlocked = false;
          if (live.idleSeen && client) await syncLiveTurnParts(args.sessionId);
        } catch (error) {
          if (isRejectedSessionRequest(error)) {
            live.slashCommand = undefined;
            live.handoffBlocked = false;
            throw error;
          }
          // A lost response says nothing about whether the command ran.
          live.handoffBlocked = true;
          emitDeltas(args.threadId, [{
            kind: "provider.warning",
            category: "general",
            summary: "OpenCode command outcome unknown",
            details: "Check the OpenCode session before retrying. This command will not be sent again automatically.",
            vouchedTurn: true,
          }]);
          void onStreamClosed();
          return;
        }
        // V2 `command` returns once queued; live events stream the run and
        // `session.idle` closes the turn, exactly like a normal prompt.
        return;
      }
    }
    const appendix = formatSkillAppendix(configuredSkillRoots);
    if (liveTurns.get(args.threadId) !== live || live.parentBoundaryEmitted || live.stopping) return;
    const system = [built.prompt.system, appendix].filter(Boolean).join("\n\n");
    const prompt = system
      ? { ...built.prompt, system }
      : built.prompt;
    await promptForLiveTurn(
      active,
      args.sessionId,
      live,
      {
        ...prompt,
        ...(variant ? { variant } : {}),
      },
      sessions.get(args.threadId)?.cwd,
    );
  } catch (error) {
    if (liveTurns.get(args.threadId) !== live || live.parentBoundaryEmitted) return;
    if (!isRejectedSessionRequest(error) && live.pollUserMessageId) {
      // The write may have reached OpenCode. Preserve its identity, never
      // resend it, and wait for that exact message before settling the turn.
      live.ambiguousInitialPrompt = true;
      live.handoffBlocked = true;
      void onStreamClosed();
      return;
    }
    failIssuedTurn(args.threadId, error instanceof Error ? error.message : String(error));
    try { await replayHydrate(args.threadId, args.sessionId, active); } catch { /* best-effort */ }
  }
}

export function handleLine(line: string): void {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof message !== "object" || message === null || Array.isArray(message)) {
    return;
  }
  const { id, method, params, result, error } = message as {
    id?: unknown;
    method?: unknown;
    params?: unknown;
    result?: unknown;
    error?: unknown;
  };
  if (typeof method !== "string") {
    if (typeof id === "string" && pendingQuestion.has(id)) {
      const pending = pendingQuestion.get(id)!;
      if (pending.status !== "pending" || pending.response) return;
      if (error !== undefined || !result || typeof result !== "object") return;
      const resolution =
        result as {
          kind?: unknown;
          answers?: Record<string, { selected?: string[]; freeText?: string }>;
        };
      if (resolution.kind !== "user_answer") return;
      queueResponse(id, pending, { kind: "question-answer", answers: answersForOpenCode(pending.payload, resolution), state: "queued" });
      return;
    }
    if (typeof id === "string" && pendingPermission.has(id)) {
      const pending = pendingPermission.get(id)!;
      if (pending.status !== "pending" || pending.response) return;
      if (error === undefined && result && typeof result === "object") {
        const decision = (result as { decision?: unknown }).decision;
        const reply =
          typeof decision === "string" ? decisionToReply(decision) : undefined;
        if (reply) queueResponse(id, pending, { kind: "permission", reply, state: "queued" });
      }
    }
    return;
  }
  if (typeof id !== "string" && typeof id !== "number") {
    return;
  }
  const handler = handlers[method];
  if (!handler) {
    respondError(id, -32601, `Method not found: ${method}`);
    return;
  }
  handler(id, params);
}

function disposeBridgeRuntime(): void {
  cancelReconnect();
  recoveryTimeout.dispose();
  titleWatchEpoch += 1;
  if (titleTimer) {
    clearInterval(titleTimer);
    titleTimer = undefined;
  }
  dropSubscriptions();
  sessions.clear();
  sessionToThread.clear();
  expiredRecoverySessions.clear();
  expiredRecoveryRecords.clear();
  expiredTerminalEvents.clear();
  unconfirmedStops.clear();
  for (const id of [...liveTurns.keys()]) dropLiveTurn(id, false);
  retiredBbTurnIds.clear();
  configuredSkillRoots = [];
  openingTurns.clear();
  backgroundChildren.clear();
  recoveringChildren.clear();
  pendingPermission.clear();
  pendingQuestion.clear();
  pendingChildTerminals.clear();
  lastTitles.clear();
  userPinnedTitles.clear();
  lastRevertCursors.clear();
  lastTodos.clear();
  compactIssued.clear();
  compactInFlight.clear();
  pollInFlight.clear();
  emptyAskStreak.clear();
  lastPermissionCount.clear();
  lastHistoryMetricAt.clear();
  lastHistoryRssMb.clear();
  modelContextWindows.clear();
  lastPromptedModels.clear();
  lastPromptedModel = undefined;
  client = undefined;
}

function disposeBridgeRuntimeAndExit(): never {
  disposeBridgeRuntime();
  // BB's bridge bootstrap installs this callback as the signal handler. Once a
  // handler is installed, Node no longer exits by default, so terminate after
  // releasing subscriptions, timers, queues, and client references.
  process.exit(0);
}

export const experimental_providerBridge = experimental_defineProviderBridge({
  handleLine,
  start(context) {
    dataDir = context.dataDir;
    recoveryStorageEnabled = true;
  },
  onClose: disposeBridgeRuntime,
  onSigterm: disposeBridgeRuntimeAndExit,
  onSigint: disposeBridgeRuntimeAndExit,
});
