import { homedir } from "node:os";
import {
  experimental_defineHostEntry,
  experimental_filterResolvedNativeRoots,
  experimental_nativeRootsHostContract,
} from "@get-bb/plugin-sdk/host";
import { hostContract } from "./contract.js";
import { PROVIDER_ID } from "./src/identity.js";
import { resolveOpenCodeNativeRoots } from "./src/native-roots.js";
import { writeRecoveryTimeout } from "./src/recovery-timeout.js";
import {
  handleListAgents,
  handleListCommands,
  handleListMessageMeta,
  handleListSessions,
  handleLogs,
  handleProbe,
  handleReload,
  handleRevert,
  handleRevertCommit,
  handleRevertState,
  handleSessionSnapshot,
  handleSettleSession,
  handleStampPermissionMode,
  handleSummarize,
  handleUnrevert,
  handleUpdateStatus,
  handleRestartToApply,
} from "./src/host-handlers.js";

export { experimental_providerBridge } from "./src/bridge.js";

const waitAt = process.argv.indexOf("--oc-install-wait");
if (waitAt >= 0) {
  const { runInstallWait } = await import("./src/update.js");
  process.exit(await runInstallWait(process.argv.slice(waitAt + 1)));
}
const wrapAt = process.argv.indexOf("--oc-install-wrap");
if (wrapAt >= 0) {
  const { runInstallWrap } = await import("./src/update.js");
  process.exit(await runInstallWrap(process.argv.slice(wrapAt + 1)));
}

export default experimental_defineHostEntry({
  contract: { ...hostContract, ...experimental_nativeRootsHostContract },
  handlers: {
    async setRecoveryTimeout({ seconds }, context) {
      writeRecoveryTimeout(context.experimental_paths.dataDir, seconds);
      return { ok: true };
    },
    async probe(_input, context) {
      const result = await handleProbe(context.experimental_paths.dataDir);
      return {
        binaryPath: result.binaryPath ?? null,
        serverVersion: result.serverVersion ?? null,
        attached: result.attached,
        spawned: result.spawned,
        port: result.port ?? null,
        pid: result.pid ?? null,
        supportedRange: result.supportedRange,
        sdkPin: result.sdkPin,
        authError: result.authError ?? null,
        error: result.error ?? null,
        needsConfiguration: result.needsConfiguration,
        serveCwd: result.serveCwd ?? null,
        configSummary: result.configSummary ?? null,
        serveLog: result.serveLog ?? [],
      };
    },
    async logs(input) {
      return handleLogs(input.limit);
    },
    async reload(_input, context) {
      return handleReload(context.experimental_paths.dataDir);
    },
    async listSessions(input, context) {
      return handleListSessions(
        context.experimental_paths.dataDir,
        input.parentSessionId,
      );
    },
    async sessionSnapshot(input, context) {
      return handleSessionSnapshot(
        context.experimental_paths.dataDir,
        input.sessionId,
      );
    },
    async settleSession(input, context) {
      return handleSettleSession(
        context.experimental_paths.dataDir,
        input.sessionId,
      );
    },
    async revert(input, context) {
      return handleRevert(context.experimental_paths.dataDir, input.sessionId, {
        messageID: input.messageID,
        role: input.role,
        text: input.text,
      });
    },
    async unrevert(input, context) {
      return handleUnrevert(context.experimental_paths.dataDir, input.sessionId);
    },
    async revertCommit(input, context) {
      return handleRevertCommit(context.experimental_paths.dataDir, input.sessionId);
    },
    async revertState(input, context) {
      return handleRevertState(
        context.experimental_paths.dataDir,
        input.sessionId,
      );
    },
    async listAgents(input, context) {
      return handleListAgents(context.experimental_paths.dataDir, input.directory);
    },
    async listCommands(input, context) {
      return handleListCommands(
        context.experimental_paths.dataDir,
        input.directory,
      );
    },
    async summarize(input, context) {
      return handleSummarize(
        context.experimental_paths.dataDir,
        input.sessionId,
        input.model,
      );
    },
    async listMessageMeta(input, context) {
      return handleListMessageMeta(
        context.experimental_paths.dataDir,
        input.sessionId,
      );
    },
    async stampPermissionMode(input, context) {
      return handleStampPermissionMode(
        context.experimental_paths.dataDir,
        input.threadId,
        input.permissionMode,
      );
    },
    async updateStatus(_input, context) {
      return handleUpdateStatus(context.experimental_paths.dataDir);
    },
    async restartToApply(_input, context) {
      return handleRestartToApply(context.experimental_paths.dataDir);
    },
    async resolveNativeRoots(input) {
      if (input.providerId !== PROVIDER_ID) {
        return { skills: [], commands: [] };
      }
      const { answer } = experimental_filterResolvedNativeRoots(
        await resolveOpenCodeNativeRoots({
          cwd: input.cwd,
          homeDir: homedir(),
        }),
        { warn: (message) => console.warn(message) },
      );
      return answer;
    },
  },
});
