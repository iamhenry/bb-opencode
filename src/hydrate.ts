import {
  closeReasoning,
  closeText,
  createMapDeltaState,
  mapPartDelta,
  type ThreadDelta,
} from "./map-delta.js";
import { stripSubagentPrefix } from "./task-thread.js";

export interface HydrateMessage {
  info: {
    id?: string;
    role?: string;
    agent?: string;
  };
  parts: Array<{
    id?: string;
    type?: string;
    text?: string;
    filename?: string;
    url?: string;
    tool?: string;
    state?: {
      status?: string;
      input?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
      output?: string;
      title?: string;
    };
  }>;
}

/** OpenCode revert is a cursor: keep messages strictly before `revert.messageID`. */
export function revertMessageIdOf(session: { revert?: unknown }): string | undefined {
  const revert = session.revert;
  if (!revert || typeof revert !== "object") return undefined;
  const id = (revert as { messageID?: unknown }).messageID;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

export function filterMessagesByRevertPoint<T extends { info: { id?: string } }>(
  messages: readonly T[],
  revertMessageId?: string,
): T[] {
  if (!revertMessageId) return [...messages];
  const index = messages.findIndex((message) => message.info.id === revertMessageId);
  if (index < 0) return [...messages];
  return messages.slice(0, index);
}

export function lastUserMessageId(
  messages: readonly HydrateMessage[],
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const id = messages[i]?.info.id;
    if (messages[i]?.info.role === "user" && typeof id === "string" && id) {
      return id;
    }
  }
  return undefined;
}

/** Inclusive fork/rewind cursor: last OpenCode message this turn should keep. */
export function retainThroughMessageId(
  messages: readonly HydrateMessage[],
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const id = messages[i]?.info.id;
    if (typeof id === "string" && id.length > 0) return id;
  }
  return undefined;
}

export function lastUserAgent(messages: readonly HydrateMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.info.role === "user" && typeof message.info.agent === "string") {
      return message.info.agent;
    }
  }
  return undefined;
}

/** Latest effective agent, including assistant-only windows from long Task runs. */
export function lastAgent(messages: readonly HydrateMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const agent = messages[i]?.info.agent;
    if (typeof agent === "string" && agent) return agent;
  }
  return undefined;
}

export function lastAssistantSettled(
  messages: readonly HydrateMessage[],
): boolean {
  const last = messages.at(-1);
  if (!last || last.info.role !== "assistant") return false;
  return last.parts.every((part) => {
    const status = part.state?.status;
    return !status || status === "completed" || status === "error";
  });
}

export function assistantsAfterLastUser(
  messages: readonly HydrateMessage[],
): HydrateMessage[] {
  let lastUser = -1;
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.info.role === "user") lastUser = i;
  }
  if (lastUser < 0) {
    return messages.filter((message) => message.info.role === "assistant");
  }
  return messages
    .slice(lastUser + 1)
    .filter((message) => message.info.role === "assistant");
}

export function completedTurnBoundary(
  messages?: readonly HydrateMessage[],
): ThreadDelta {
  const checkpoint = messages ? lastUserMessageId(messages) : undefined;
  return {
    kind: "turn.boundary",
    status: "completed",
    ...(checkpoint ? { providerCheckpointId: checkpoint } : {}),
  };
}

function rawUserText(message: HydrateMessage): string {
  return message.parts
    .filter((part) => part.type === "text" && part.text)
    .map((part) => part.text ?? "")
    .join("");
}

function userText(message: HydrateMessage): string {
  return rawUserText(message).trim();
}

function userAttachments(message: HydrateMessage): string[] {
  return message.parts.filter((part) => part.type === "file").map((part) => {
    const name = (part.filename || "Attachment").replace(/[\r\n]/g, " ").replace(/[\\[\]]/g, "\\$&");
    if (!part.url) return `Attachment: ${name}`;
    try {
      const url = new URL(part.url);
      if (["file:", "https:", "http:"].includes(url.protocol)) {
        return `Attachment: [${name}](<${url.href.replace(/[<>]/g, encodeURIComponent)}>)`;
      }
    } catch { /* not a portable link */ }
    return `Attachment: ${name} (retained in OpenCode)`;
  });
}

export function firstUserText(messages: readonly HydrateMessage[]): string | undefined {
  const first = messages.find((message) => message.info.role === "user");
  return (first && userText(first)) || undefined;
}

export function hydrateDeltas(args: {
  sessionId: string;
  messages: readonly HydrateMessage[];
  skipUserInput?: boolean;
  /** Task child prompt BB already shows as the spawn bubble; not echoed again. */
  seededPrompt?: string;
}): ThreadDelta[] {
  const state = createMapDeltaState();
  const deltas: ThreadDelta[] = [{ kind: "session.reset" }];
  let turnOpen = false;
  let checkpoint: string | undefined;
  const seed = args.seededPrompt?.trim();
  let firstUser = true;
  const closeTurn = () => {
    if (!turnOpen) return;
    deltas.push({
      kind: "turn.boundary",
      status: "completed",
      ...(checkpoint ? { providerCheckpointId: checkpoint } : {}),
    });
    turnOpen = false;
  };
  for (let i = 0; i < args.messages.length; i += 1) {
    const message = args.messages[i];
    if (!message) continue;
    if (message.info.role === "user") {
      closeTurn();
      const originalText = userText(message);
      const seeded = firstUser && !!seed && stripSubagentPrefix(originalText) === seed;
      const attachments = userAttachments(message);
      const rawText = rawUserText(message);
      const replayText = [!seeded ? rawText : "", ...attachments]
        .filter(Boolean).join("\n\n");
      firstUser = false;
      if (args.skipUserInput) {
        if (rawText || attachments.length) {
          if (!turnOpen) {
            deltas.push({ kind: "turn.open" });
            turnOpen = true;
          }
          if (replayText) deltas.push({ kind: "input.provider", text: replayText });
        }
        checkpoint =
          typeof message.info.id === "string" ? message.info.id : undefined;
        continue;
      }
      deltas.push({ kind: "turn.open" });
      turnOpen = true;
      if (replayText) deltas.push({ kind: "input.provider", text: replayText });
      checkpoint =
        typeof message.info.id === "string" ? message.info.id : undefined;
      continue;
    }
    if (!turnOpen) {
      deltas.push({ kind: "turn.open" });
      turnOpen = true;
    }
    for (const part of message.parts) {
      const mapped = mapPartDelta({
        state,
        part,
        sessionId: args.sessionId,
      });
      deltas.push(...mapped);
      if (part.type === "text" && part.text) {
        const channel = state.textChannelByPart.get(part.id ?? "anon");
        if (channel && !state.closedTextChannels.has(channel)) {
          deltas.push(...closeText(channel, part.text));
          state.closedTextChannels.add(channel);
          if (state.openTextChannel === channel) state.openTextChannel = undefined;
        }
      }
      if (part.type === "reasoning" && part.text) {
        deltas.push(...closeReasoning(part.id ?? "anon", part.text));
      }
    }
  }
  if (!args.skipUserInput) closeTurn();
  return deltas;
}
