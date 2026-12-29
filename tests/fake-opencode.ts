import type { OpenCodeClient, OpenCodeSession } from "../src/client.js";

export interface FakeOpenCode {
  client: OpenCodeClient;
  calls: {
    create: number;
    prompt: number;
    promptAsync: number;
    abort: number;
    revert: number;
    unrevert: number;
    revertCommit: number;
    revertTargets: Array<{ id: string; messageID: string }>;
    unrevertTargets: string[];
    revertCommitTargets: string[];
    reply: Array<{ requestID: string; reply: string }>;
    questionReply: Array<{ requestID: string; answers?: string[][] }>;
    questionReject: string[];
    command: Array<{ id: string; body: Record<string, unknown> }>;
    get: number;
    update: Array<{ id: string; title: string }>;
    messages: number;
    messageReads: Array<{ id: string; limit?: number; before?: string }>;
    fork: Array<{ id: string; body: Record<string, unknown> }>;
    summarize: Array<{ id: string; body: Record<string, unknown> }>;
    subscribe: number;
    unsubscribe: number;
  };
  runningIds: Set<string>;
  todos: Map<string, unknown[]>;
  commands: Array<{ name: string; description?: string }>;
  sessions: Map<string, OpenCodeSession>;
  messages: Map<
    string,
    Array<{ info: Record<string, unknown>; parts: Array<Record<string, unknown>> }>
  >;
  agents: Array<{
    name: string;
    mode?: string;
    hidden?: boolean;
    description?: string;
    model?: string;
    variant?: string;
  }>;
  emit: (event: { type: string; properties?: unknown }) => void;
  promptImpl?: (id: string, body: Record<string, unknown>) => Promise<unknown>;
  abortImpl?: (id: string, directory?: string) => Promise<boolean>;
  revertImpl?: (id: string, body: Record<string, unknown>) => Promise<void>;
  lastAbort?: { id: string; directory?: string };
  lastPrompt?: { id: string; body: Record<string, unknown> };
  lastRevert?: { id: string; body: Record<string, unknown> };
  lastPermissionDirectory?: string;
  lastQuestionDirectory?: string;
  lastSubscribeDirectory?: string;
  lastConfigDirectory?: string;
  lastProvidersDirectory?: string;
  pendingPermissions: unknown[];
  healthy: boolean;
  emitIdleAfterPrompt: boolean;
}

export function createFakeOpenCode(): FakeOpenCode {
  let handler: ((event: { type: string; properties?: unknown }) => void) | undefined;
  const fake: FakeOpenCode = {
    calls: {
      create: 0,
      prompt: 0,
      promptAsync: 0,
      abort: 0,
      revert: 0,
      unrevert: 0,
      revertCommit: 0,
      revertTargets: [],
      unrevertTargets: [],
      revertCommitTargets: [],
      reply: [],
      questionReply: [],
      questionReject: [],
      command: [],
      get: 0,
      update: [],
      messages: 0,
      messageReads: [],
      fork: [],
      summarize: [],
      subscribe: 0,
      unsubscribe: 0,
    },
    runningIds: new Set(),
    todos: new Map(),
    commands: [{ name: "init", description: "guided AGENTS.md setup" }],
    sessions: new Map(),
    messages: new Map(),
    agents: [
      { name: "build", mode: "primary" },
      { name: "plan", mode: "primary" },
      { name: "custom", mode: "primary" },
      { name: "compaction", mode: "primary", hidden: true },
      { name: "title", mode: "primary", hidden: true },
      { name: "explore", mode: "subagent" },
      { name: "general", mode: "subagent", model: "openai/gpt-6-luna", variant: "xhigh" },
    ],
    emit(event) {
      handler?.(event);
    },
    lastPrompt: undefined,
    pendingPermissions: [],
    healthy: true,
    emitIdleAfterPrompt: true,
    client: {
      url: "http://127.0.0.1:9",
      async health() {
        return { healthy: fake.healthy, version: "2.0.18" };
      },
      async createSession(args) {
        fake.calls.create += 1;
        const id = `ses_${fake.calls.create}`;
        const session: OpenCodeSession = {
          id,
          directory: args.directory,
          title: args.title ?? `New session - ${new Date().toISOString()}`,
          parentID: args.parentID,
        };
        fake.sessions.set(id, session);
        fake.messages.set(id, []);
        return session;
      },
      async getSession(id) {
        fake.calls.get += 1;
        const session = fake.sessions.get(id);
        if (!session) throw new Error(`missing session ${id}`);
        return session;
      },
      async updateSession(id, body) {
        fake.calls.update.push({ id, title: body.title });
        const session = fake.sessions.get(id);
        if (!session) throw new Error(`missing session ${id}`);
        session.title = body.title;
        return session;
      },
      async listSessions() {
        return [...fake.sessions.values()];
      },
      async sessionChildren(id) {
        return [...fake.sessions.values()].filter((session) => session.parentID === id);
      },
      async sessionMessages(id, limit, before) {
        fake.calls.messages += 1;
        fake.calls.messageReads.push({ id, limit, before });
        let messages = fake.messages.get(id) ?? [];
        if (before !== undefined) {
          const boundary = messages.findIndex((message) => message.info.id === before);
          messages = boundary < 0 ? [] : messages.slice(0, boundary);
        }
        return limit === undefined ? messages : messages.slice(-limit);
      },
      async sessionInbox() {
        return [];
      },
      async promptAsync(id, body) {
        fake.calls.promptAsync += 1;
        fake.lastPrompt = { id, body };
        if (fake.promptImpl) await fake.promptImpl(id, body);
        if (fake.emitIdleAfterPrompt) {
          queueMicrotask(() => {
            fake.emit({ type: "session.idle", properties: { sessionID: id } });
          });
        }
      },
      async prompt(id, body) {
        fake.calls.prompt += 1;
        fake.lastPrompt = { id, body };
        if (fake.promptImpl) return fake.promptImpl(id, body);
        if (fake.emitIdleAfterPrompt) {
          queueMicrotask(() => {
            fake.emit({ type: "session.idle", properties: { sessionID: id } });
          });
        }
        return {};
      },
      async abort(id, directory) {
        fake.calls.abort += 1;
        fake.lastAbort = { id, directory };
        return fake.abortImpl ? fake.abortImpl(id, directory) : true;
      },
      async revert(id, body) {
        fake.calls.revert += 1;
        const target = body ?? {};
        fake.lastRevert = { id, body: target };
        fake.calls.revertTargets.push({
          id,
          messageID: typeof target.messageID === "string" ? target.messageID : "",
        });
        await fake.revertImpl?.(id, target);
        const session = fake.sessions.get(id);
        if (session && typeof target.messageID === "string") {
          session.revert = { messageID: target.messageID };
        }
        return {};
      },
      async unrevert(id) {
        fake.calls.unrevert += 1;
        fake.calls.unrevertTargets.push(id);
        const session = fake.sessions.get(id);
        if (session) delete session.revert;
        return {};
      },
      async revertCommit(id) {
        fake.calls.revertCommit += 1;
        fake.calls.revertCommitTargets.push(id);
        const session = fake.sessions.get(id);
        if (session) delete session.revert;
      },
      async forkSession(id, body) {
        fake.calls.fork.push({ id, body: body ?? {} });
        const forked = {
          id: `ses_fork_${fake.calls.fork.length}`,
          directory: fake.sessions.get(id)?.directory,
          title: fake.sessions.get(id)?.title,
        };
        fake.sessions.set(forked.id, forked);
        fake.messages.set(forked.id, [
          ...(fake.messages.get(id) ?? []),
        ]);
        return forked;
      },
      async agents() {
        return fake.agents;
      },
      async getConfig(directory) {
        fake.lastConfigDirectory = directory;
        return { model: "opencode/gpt-4.1" };
      },
      async providers(directory) {
        fake.lastProvidersDirectory = directory;
        return {
          providers: [
            {
              id: "opencode",
              models: {
                "gpt-4.1": { limit: { context: 1_047_576 } },
                "claude-sonnet-4": { limit: { context: 200_000 } },
              },
            },
          ],
        };
      },
      async listCommands() {
        return fake.commands;
      },
      async sessionCommand(id, body) {
        fake.calls.command.push({ id, body });
        return {};
      },
      async replyQuestion({ requestID, answers, directory }) {
        fake.calls.questionReply.push({ requestID, answers });
        fake.lastQuestionDirectory = directory;
      },
      async rejectQuestion({ requestID, directory }) {
        fake.calls.questionReject.push(requestID);
        fake.lastQuestionDirectory = directory;
      },
      async listPendingQuestions(_sessionID, directory) {
        fake.lastQuestionDirectory = directory;
        return [];
      },
      async replyPermission({ requestID, reply, directory }) {
        fake.calls.reply.push({ requestID, reply });
        fake.lastPermissionDirectory = directory;
        fake.pendingPermissions = fake.pendingPermissions.filter((ask) => {
          if (!ask || typeof ask !== "object") return true;
          return (ask as { id?: unknown }).id !== requestID;
        });
      },
      async listPendingPermissions(_sessionID, directory) {
        fake.lastPermissionDirectory = directory;
        return fake.pendingPermissions;
      },
      async sessionTodos(id) {
        return fake.todos.get(id) ?? [];
      },
      async sessionIsRunning(id) {
        return fake.runningIds.has(id);
      },
      async summarize(id, body) {
        fake.calls.summarize.push({ id, body });
        return true;
      },
      async subscribe(next, directory) {
        fake.calls.subscribe += 1;
        fake.lastSubscribeDirectory = directory;
        handler = next;
        return {
          unsubscribe() {
            fake.calls.unsubscribe += 1;
            handler = undefined;
          },
        };
      },
    },
  };
  return fake;
}
