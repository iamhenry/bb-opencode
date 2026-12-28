import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const permissionModeSchema = z.enum(["accept-edits", "auto", "full"]);

const revertStateOutput = z
  .object({
    active: z.boolean(),
    messageID: z.string().nullable(),
    promptText: z.string().nullable(),
    messages: z.array(
      z
        .object({
          id: z.string(),
          text: z.string(),
          attachments: z.array(z.string()),
        })
        .strict(),
    ),
  })
  .strict();

const probeOutput = z
  .object({
    binaryPath: z.string().nullable(),
    serverVersion: z.string().nullable(),
    attached: z.boolean(),
    spawned: z.boolean(),
    port: z.number().nullable(),
    pid: z.number().nullable(),
    supportedRange: z.string(),
    sdkPin: z.string(),
    authError: z.string().nullable(),
    error: z.string().nullable(),
    needsConfiguration: z.boolean(),
    serveCwd: z.string().nullable(),
    configSummary: z.string().nullable(),
    serveLog: z.array(z.string()),
  })
  .strict();

const updateStatusOutput = z
  .object({
    binaryPath: z.string().nullable(),
    diskVersion: z.string().nullable(),
    runningVersion: z.string().nullable(),
    latestVersion: z.string().nullable(),
    targetVersion: z.string().nullable(),
    method: z.string().nullable(),
    eligible: z.boolean(),
    canRestart: z.boolean(),
    current: z.boolean(),
    error: z.string().nullable(),
  })
  .strict();

const mutationOutput = z
  .object({
    ok: z.boolean(),
    error: z.string().nullable(),
    diskVersion: z.string().nullable(),
    targetVersion: z.string().nullable(),
    runningVersion: z.string().nullable(),
    pendingRestart: z.boolean(),
  })
  .strict();

const discoveryFailure = z.object({
  ok: z.literal(false),
  code: z.enum(["running", "missing_directory", "service_error"]),
  error: z.string(),
}).strict();

export const hostContract = defineRpcContract({
  probe: {
    input: z.object({}).strict(),
    output: probeOutput,
  },
  reload: {
    input: z.object({}).strict(),
    output: z.object({ ok: z.boolean(), error: z.string().nullable() }).strict(),
  },
  logs: {
    input: z.object({ limit: z.number().int().positive().max(200).optional() }).strict(),
    output: z.object({ lines: z.array(z.string()) }).strict(),
  },
  listSessions: {
    input: z.object({
      parentSessionId: z.string().min(1).optional(),
      requireAvailable: z.boolean().optional(),
    }).strict(),
    output: z.object({
      sessions: z.array(
        z
          .object({
            id: z.string(),
            title: z.string().nullable(),
            directory: z.string().nullable(),
            parentID: z.string().nullable(),
            running: z.boolean(),
          })
          .strict(),
      ),
    }).strict().or(discoveryFailure),
  },
  sessionSnapshot: {
    input: z.object({
      sessionId: z.string().min(1),
      requireIdleDirectory: z.boolean().optional(),
    }).strict(),
    output: z
      .object({
        id: z.string(),
        title: z.string().nullable(),
        directory: z.string().nullable(),
        parentID: z.string().nullable(),
        lastUserAgent: z.string().nullable(),
        model: z.string().nullable(),
        firstUserText: z.string().nullable().optional(),
        reasoningLevel: z
          .enum([
            "none",
            "low",
            "medium",
            "high",
            "xhigh",
            "ultracode",
            "max",
            "ultra",
          ])
          .nullable(),
      })
      .strict().or(discoveryFailure),
  },
  settleSession: {
    input: z.object({ sessionId: z.string().min(1) }).strict(),
    output: z.object({ ok: z.boolean(), error: z.string().nullable() }).strict(),
  },
  revert: {
    input: z
      .object({
        sessionId: z.string().min(1),
        messageID: z.string().min(1).optional(),
        role: z.enum(["user", "assistant"]).optional(),
        text: z.string().optional(),
      })
      .strict(),
    output: z.object({ ok: z.boolean(), error: z.string().nullable() }).strict(),
  },
  unrevert: {
    input: z.object({ sessionId: z.string().min(1) }).strict(),
    output: z.object({ ok: z.boolean(), error: z.string().nullable() }).strict(),
  },
  revertCommit: {
    input: z.object({ sessionId: z.string().min(1) }).strict(),
    output: z.object({ ok: z.boolean(), error: z.string().nullable() }).strict(),
  },
  revertState: {
    input: z.object({ sessionId: z.string().min(1) }).strict(),
    output: revertStateOutput,
  },
  listCommands: {
    input: z
      .object({
        directory: z.string().min(1).optional(),
      })
      .strict(),
    output: z
      .object({
        commands: z.array(
          z
            .object({
              name: z.string(),
              description: z.string().nullable(),
            })
            .strict(),
        ),
      })
      .strict(),
  },
  listAgents: {
    input: z
      .object({
        directory: z.string().min(1).optional(),
      })
      .strict(),
    output: z
      .object({
        agents: z.array(
          z
            .object({
              name: z.string(),
              mode: z.string().nullable(),
              hidden: z.boolean(),
              description: z.string().nullable(),
              model: z.string().nullable().optional(),
              variant: z.string().nullable().optional(),
            })
            .strict(),
        ),
      })
      .strict(),
  },
  summarize: {
    input: z
      .object({
        sessionId: z.string().min(1),
        model: z.string().min(1).optional(),
      })
      .strict(),
    output: z.object({ ok: z.boolean(), error: z.string().nullable() }).strict(),
  },
  stampPermissionMode: {
    input: z
      .object({
        threadId: z.string().min(1),
        permissionMode: permissionModeSchema,
      })
      .strict(),
    output: z.object({ ok: z.boolean() }).strict(),
  },
  updateStatus: {
    input: z.object({}).strict(),
    output: updateStatusOutput,
  },
  restartToApply: {
    input: z.object({}).strict(),
    output: mutationOutput,
  },
  listMessageMeta: {
    input: z.object({ sessionId: z.string().min(1) }).strict(),
    output: z
      .object({
        messages: z.array(
          z
            .object({
              role: z.enum(["user", "assistant"]),
              agent: z.string(),
              providerId: z.string(),
              modelId: z.string(),
              reasoning: z.string().optional(),
            })
            .strict(),
        ),
      })
      .strict(),
  },
});

export const rpcContract = defineRpcContract({
  defaultAgent: {
    input: z.null(),
    output: z
      .object({
        agent: z.string(),
        options: z.array(z.string()),
        error: z.string().nullable(),
      })
      .strict(),
  },
  setDefaultAgent: {
    input: z.object({ agent: z.string().min(1) }).strict(),
    output: z.object({ agent: z.string() }).strict(),
  },
  threadProvider: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z.object({ providerId: z.string().nullable() }).strict(),
  },
  probe: {
    input: z.null(),
    output: probeOutput,
  },
  reload: {
    input: z.object({}).strict(),
    output: z.object({ ok: z.boolean(), error: z.string().nullable() }).strict(),
  },
  updateStatus: {
    input: z.object({ hostId: z.string().min(1).optional() }).strict(),
    output: updateStatusOutput,
  },
  installUpdate: {
    input: z.object({ hostId: z.string().min(1).optional() }).strict(),
    output: mutationOutput,
  },
  restartToApply: {
    input: z.object({ hostId: z.string().min(1).optional() }).strict(),
    output: mutationOutput,
  },
  stampAgent: {
    input: z
      .object({
        threadId: z.string().nullable().optional(),
        projectId: z.string().nullable().optional(),
        agent: z.string().min(1),
        queued: z.boolean(),
      })
      .strict(),
    output: z.object({ ok: z.boolean() }).strict(),
  },
  stampPermissionMode: {
    input: z
      .object({
        threadId: z.string().min(1),
        permissionMode: permissionModeSchema,
      })
      .strict(),
    output: z.object({ ok: z.boolean() }).strict(),
  },
  composerChrome: {
    input: z
      .object({
        threadId: z.string().min(1).nullable(),
        projectId: z.string().min(1).nullable(),
      })
      .strict(),
    output: z
      .object({
        providerId: z.string().nullable(),
        status: z.enum(["selected", "default", "unknown", "hidden"]),
        agent: z.string(),
        options: z.array(
          z.object({ name: z.string(), description: z.string().nullable() }),
        ),
        error: z.string().nullable(),
      })
      .strict(),
  },
  hydratePicker: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z
      .object({
        status: z.enum(["selected", "default", "unknown", "hidden"]),
        agent: z.string(),
        options: z.array(z.object({ name: z.string(), description: z.string().nullable() })),
        error: z.string().nullable(),
      })
      .strict(),
  },
  listImport: {
    input: z.null(),
    output: z
      .object({
        hostId: z.string().nullable(),
        projects: z.array(z.object({
          id: z.string(),
          name: z.string(),
          paths: z.array(z.string()),
        }).strict()),
        sessions: z.array(
          z
            .object({
              id: z.string(),
              title: z.string().nullable(),
              directory: z.string().nullable(),
              parentID: z.string().nullable(),
              blocked: z.boolean(),
              blockReason: z.string().nullable(),
              alreadyImported: z.boolean(),
              restoreState: z.enum(["pending", "failed"]).optional(),
            })
            .strict(),
        ),
      })
      .strict(),
  },
  confirmImport: {
    input: z
      .object({
        projectId: z.string().min(1),
        hostId: z.string().min(1),
        sessionIds: z.array(z.string().min(1)).min(1),
      })
      .strict(),
    output: z.object({ written: z.number().int() }).strict(),
  },
  openImported: {
    input: z
      .object({
        projectId: z.string().min(1).optional(),
        createProjectFrom: z.string().min(1).optional(),
        hostId: z.string().min(1),
        sessionId: z.string().min(1),
      })
      .strict().refine((value) => !(value.projectId && value.createProjectFrom), "Choose an existing project or create one, not both"),
    output: z.object({ threadId: z.string() }).strict(),
  },
  undo: {
    input: z
      .object({
        threadId: z.string().min(1),
        messageID: z.string().min(1).optional(),
        messageId: z.string().min(1).optional(),
        role: z.enum(["user", "assistant"]).optional(),
        text: z.string().optional(),
      })
      .strict(),
    output: z.object({ ok: z.boolean(), error: z.string().nullable() }).strict(),
  },
  redo: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z.object({ ok: z.boolean(), error: z.string().nullable() }).strict(),
  },
  revertCommit: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z.object({ ok: z.boolean(), error: z.string().nullable() }).strict(),
  },
  revertState: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: revertStateOutput
      .extend({
        error: z.string().nullable(),
        hiddenRowIds: z.array(z.string()),
      })
      .strict(),
  },
  forkFromMessage: {
    input: z
      .object({
        threadId: z.string().min(1),
        sourceSeqEnd: z.number().int().nonnegative(),
      })
      .strict(),
    output: z
      .object({
        threadId: z.string().nullable(),
        projectId: z.string().nullable(),
        error: z.string().nullable(),
      })
      .strict(),
  },
  summarize: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z.object({ ok: z.boolean(), error: z.string().nullable() }).strict(),
  },
  listTaskChildren: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z
      .object({
        children: z.array(
          z
            .object({
              sessionId: z.string(),
              title: z.string(),
              running: z.boolean(),
              threadId: z.string().nullable(),
              openable: z.boolean(),
            })
            .strict(),
        ),
      })
      .strict(),
  },
  openTaskChild: {
    input: z
      .object({
        // Legacy callers may send this; the parent thread's project is authoritative.
        projectId: z.string().min(1).optional(),
        parentThreadId: z.string().min(1),
        sessionId: z.string().min(1),
      })
      .strict(),
    output: z
      .object({
        threadId: z.string().nullable(),
        created: z.boolean(),
        error: z.string().nullable(),
      })
      .strict(),
  },
  messageRunChips: {
    input: z
      .object({
        threadIds: z.array(z.string().min(1)).min(1).max(8),
      })
      .strict(),
    output: z
      .object({
        rows: z.array(
          z
            .object({
              id: z.string(),
              label: z.string(),
              title: z.string(),
            })
            .strict(),
        ),
      })
      .strict(),
  },
  listCommands: {
    input: z
      .object({
        directory: z.string().min(1).optional(),
      })
      .strict(),
    output: z
      .object({
        commands: z.array(
          z
            .object({
              name: z.string(),
              description: z.string().nullable(),
            })
            .strict(),
        ),
      })
      .strict(),
  },
});
