import { spawn, type ChildProcess } from "node:child_process";
import { access, chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { createServer, connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenCode } from "@opencode/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recentUnknownLogLines, resetBridgeForTests } from "../src/bridge.js";
import { send } from "./recovery-fixture.js";
import { createSdkClient, rememberEndpointHeaders } from "../src/client.js";
import { attachOrSpawn } from "../src/process.js";

// Requires a real V2 binary. Never opt this in against an existing service.
const live = process.env.BB_OPENCODE_RECOVERY_SMOKE === "1" ? it : it.skip;
const prompt = "RECOVERY_SMOKE_ORIGINAL";
const firstText = "Before restart. ";
const finalText = "Recovered answer.";
const options = {
  permissionMode: "full", permissionScope: "full", approvalReviewer: null,
  permissionEscalation: null, model: "fixture/chat", providerOptions: { agent: "build" },
};

type Registration = { pid: number; url: string; password?: string };

async function listenPort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function stopChild(child: ChildProcess | undefined, signal: "SIGTERM" | "SIGKILL") {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve, reject) => {
    child.once("close", () => resolve());
    child.once("error", reject);
  });
  child.kill(signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      exited,
      // Graceful shutdown drains in-flight model requests and persists recovery state.
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Test service did not exit after ${signal}`)),
          signal === "SIGTERM" ? 30_000 : 10_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe("isolated managed OpenCode recovery", () => {
  afterEach(() => {
    resetBridgeForTests();
    vi.unstubAllEnvs();
  });

  live.each(["stream", "graceful", "abrupt"] as const)(
    "follows one bridge request through %s loss without resubmitting it",
    async (fault) => {
      const root = await mkdtemp(join(process.env.OPENCODE_TEST_TMP_ROOT ?? tmpdir(), "bb-recovery-service-"));
      const workspace = join(root, "workspace");
      const state = join(root, "state");
      const registration = join(state, "opencode", "service.json");
      const database = join(root, "recovery.db");
      const writes: Array<Record<string, unknown>> = [];
      let child: ChildProcess | undefined;
      let spawnError: Error | undefined;
      let endpoint = "";
      let headers: Record<string, string> | undefined;
      let starts = 0;
      let promptCalls = 0;
      let modelCalls = 0;
      const observed: Array<{ type: string; textID?: string }> = [];
      const historyTextIds = new Set<string>();
      let faultInjected = false;
      const preFaultText: unknown[] = [];
      let held: ServerResponse | undefined;
      const connections = new Set<Socket>();
      const proxy = createServer(socket => {
        const upstream = connect(servicePort, "127.0.0.1");
        connections.add(socket);
        connections.add(upstream);
        socket.on("close", () => connections.delete(socket));
        upstream.on("close", () => connections.delete(upstream));
        socket.on("error", () => upstream.destroy());
        upstream.on("error", () => socket.destroy());
        socket.pipe(upstream).pipe(socket);
      });
      const chunk = (delta: object, finish_reason: string | null) => ({
        id: "fixture", object: "chat.completion.chunk", created: 1, model: "chat",
        choices: [{ index: 0, delta, finish_reason }],
      });
      const frame = (delta: object, finish: string | null = null) => `data: ${JSON.stringify(chunk(delta, finish))}\n\n`;
      const finish = (response: ServerResponse, text: string) => {
        response.end(`${frame({ role: "assistant", content: text })}${frame({}, "stop")}data: [DONE]\n\n`);
      };
      const model = createHttpServer((request, response) => {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (part: string) => { body += part; });
        request.on("end", () => {
          if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
            response.writeHead(404).end();
            return;
          }
          response.writeHead(200, { "content-type": "text/event-stream" });
          const parsed = JSON.parse(body) as { messages?: Array<{ role?: string; content?: unknown }> };
          // Title generation wraps the original in a different user message.
          // Count only requests carrying the exact user input, including a resume.
          if (!parsed.messages?.some(message => message.role === "user" && message.content === prompt)) {
            finish(response, "Recovery smoke");
            return;
          }
          modelCalls++;
          if (modelCalls === 1) {
            held = response;
            response.write(frame({ role: "assistant", content: firstText }));
          } else {
            finish(response, finalText);
          }
        });
      });
      let servicePort = 0;
      try {
        await mkdir(workspace, { recursive: true });
        await mkdir(join(root, "tmp"));
        await new Promise<void>((resolve, reject) => model.once("error", reject).listen(0, "127.0.0.1", resolve));
        const modelPort = (model.address() as { port: number }).port;
        servicePort = await listenPort();
        await new Promise<void>((resolve, reject) => proxy.once("error", reject).listen(0, "127.0.0.1", resolve));
        endpoint = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;

        // The parent uses these paths too: bridge locks and recovery records must be isolated.
        vi.stubEnv("HOME", root);
        vi.stubEnv("XDG_STATE_HOME", state);
        vi.stubEnv("OC_TASK_LIVE_PATH", join(root, "task-live.json"));
        const env = {
          PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, OPENCODE_TEST_HOME: root,
          TMPDIR: join(root, "tmp"), XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"),
          XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: state, OPENCODE_DB: database,
          OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
          OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1",
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            update: "disable", share: "disabled", model: "fixture/chat", small_model: "fixture/chat",
            providers: { fixture: { package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: `http://127.0.0.1:${modelPort}/v1`, apiKey: "fixture" },
              models: { chat: { capabilities: { tools: true, input: ["text"], output: ["text"] },
                limit: { context: 32768, output: 1024 } } } } },
          }),
        };
        const start = async () => {
          starts++;
          child = spawn("opencode", ["serve", "--service", "--hostname", "127.0.0.1", "--port", String(servicePort)], {
            cwd: workspace, env, stdio: ["ignore", "ignore", "ignore"],
          });
          child.on("error", error => { spawnError = error; });
          const ownChild = child;
          let record: Registration | undefined;
          await vi.waitFor(async () => {
            if (spawnError) throw spawnError;
            if (ownChild.exitCode !== null || ownChild.signalCode !== null) throw new Error("Test service exited before registration");
            record = JSON.parse(await readFile(registration, "utf8")) as Registration;
            expect(record.pid).toBe(ownChild.pid);
            expect(record.url).toBe(`http://127.0.0.1:${servicePort}`);
            const authorization = record.password
              ? `Basic ${Buffer.from(`opencode:${record.password}`).toString("base64")}` : undefined;
            const result = await fetch(`${record.url}/api/info`, { headers: authorization ? { authorization } : {} });
            expect(result.ok).toBe(true);
            const info = await result.json() as { pid: number; version: string };
            expect(info.pid).toBe(ownChild.pid);
            expect(info.version).toMatch(/^2\./);
          }, { timeout: 20_000, interval: 100 });
          headers = record!.password
            ? { authorization: `Basic ${Buffer.from(`opencode:${record!.password}`).toString("base64")}` } : undefined;
          rememberEndpointHeaders(endpoint, headers);
        };
        await start();
        // This read-only check is against our registered PID and temporary storage only.
        const actual = createSdkClient(endpoint);
        const proxiedInfo = await fetch(`${endpoint}/api/info`, { headers });
        expect(proxiedInfo.ok).toBe(true);
        expect(await proxiedInfo.json()).toMatchObject({ pid: child!.pid });
        expect(await actual.listSessions()).toEqual([]);
        if (fault === "stream" && process.platform !== "win32") {
          const sentinel = join(root, "unexpected-start");
          const fakeBinary = join(root, "unexpected-opencode");
          await writeFile(fakeBinary, `#!/bin/sh\nprintf spawned > '${sentinel.replaceAll("'", "'\\''")}'\n`);
          await chmod(fakeBinary, 0o700);
          const before = await readFile(registration, "utf8");
          const ownChild = child!;
          expect(ownChild.kill("SIGSTOP")).toBe(true);
          try {
            await expect(attachOrSpawn({ dataDir: join(root, "bb"), binary: fakeBinary })).rejects.toThrow(/not starting another service|discovery timed out/);
            expect((await readFile(registration, "utf8")) === before).toBe(true);
            expect(await access(sentinel).then(() => true, () => false)).toBe(false);
            expect(ownChild.exitCode).toBeNull();
            expect(ownChild.signalCode).toBeNull();
          } finally {
            ownChild.kill("SIGCONT");
          }
          await vi.waitFor(async () => expect((await actual.health()).healthy).toBe(true), { timeout: 10_000 });
        }
        const attach = async () => {
          if (!child || child.exitCode !== null || child.signalCode !== null) throw new Error("Test service offline");
          const record = JSON.parse(await readFile(registration, "utf8")) as Registration;
          if (record.pid !== child.pid || record.url !== `http://127.0.0.1:${servicePort}`) throw new Error("Foreign registration");
          return { url: endpoint, pid: child.pid!, port: servicePort, spawned: false };
        };
        resetBridgeForTests({ dataDir: join(root, "bb"), attach, write: message => {
          writes.push(message);
          if (!faultInjected) {
            const params = message.params as { deltas?: Array<Record<string, unknown>> } | undefined;
            preFaultText.push(...(params?.deltas ?? []).filter(delta => delta.kind === "item.textDelta").map(delta => ({
              key: delta.key, length: String(delta.text ?? "").length,
            })));
          }
        },
          acquire: url => {
            const client = createSdkClient(url);
            const send = client.promptAsync.bind(client);
            client.promptAsync = async (...args) => { promptCalls++; return send(...args); };
            const subscribe = client.subscribe.bind(client);
            client.subscribe = (handler, directory) => subscribe(event => {
              const p = event.properties as { textID?: unknown } | undefined;
              observed.push({ type: event.type, ...(typeof p?.textID === "string" ? { textID: p.textID } : {}) });
              handler(event);
            }, directory);
            const readMessages = client.sessionMessages.bind(client);
            client.sessionMessages = async (...args) => {
              const messages = await readMessages(...args);
              for (const message of messages) for (const part of message.parts) {
                if (part.type === "text" && part.text === firstText && typeof part.id === "string") historyTextIds.add(part.id);
              }
              return messages;
            };
            return client;
          } });
        const deltas = () => writes.flatMap(message => (message.params as { deltas?: Array<Record<string, unknown>> })?.deltas ?? []);
        send({ id: "start", method: "thread/start", params: { threadId: "thr_live", cwd: workspace, instructionMode: "append", options } });
        await vi.waitFor(() => expect(writes.find(message => message.id === "start")?.result).toMatchObject({ providerThreadId: expect.any(String) }), { timeout: 15_000 });
        const sessionId = (writes.find(message => message.id === "start")!.result as { providerThreadId: string }).providerThreadId;
        send({ id: "turn", method: "turn/start", params: { threadId: "thr_live", providerThreadId: sessionId,
          clientRequestId: "req_live", input: [{ type: "text", text: prompt, mentions: [] }], options } });
        await vi.waitFor(() => {
          expect(promptCalls).toBe(1);
          expect(modelCalls).toBe(1);
          expect(deltas().filter(delta => delta.kind === "item.textDelta").map(delta => delta.text).join("")).toContain(firstText);
        }, { timeout: 20_000, interval: 100 });
        expect(deltas().filter(delta => delta.kind === "turn.boundary")).toHaveLength(0);

        faultInjected = true;
        if (fault === "stream") {
          for (const socket of connections) socket.destroy();
          finish(held!, finalText);
        } else {
          await stopChild(child, fault === "graceful" ? "SIGTERM" : "SIGKILL");
          await start();
        }
        await vi.waitFor(() => expect(deltas().filter(delta => delta.kind === "turn.boundary")).toEqual([
          expect.objectContaining({ status: "completed" }),
        ]), { timeout: 35_000, interval: 100 });
        const history = await createSdkClient(endpoint).sessionMessages(sessionId);
        expect(history.filter(message => message.info.role === "user")).toHaveLength(1);
        expect(promptCalls).toBe(1);
        expect(starts).toBe(fault === "stream" ? 1 : 2);
        expect(modelCalls).toBe(fault === "stream" ? 1 : 2);
        if (fault !== "stream") {
          const sdk = OpenCode.make({ baseUrl: endpoint, headers } as never);
          const raw = await sdk.message.list({ sessionID: sessionId, order: "asc", limit: 200 } as never);
          expect(raw.data.some(message => message.type === "synthetic" && message.metadata?.notice === "restart"),
            JSON.stringify(raw.data.map(message => ({ type: message.type, keys: Object.keys(message) })))).toBe(true);
        }
        const textDeltas = deltas().filter(delta => delta.kind === "item.textDelta");
        expect(textDeltas.map(delta => delta.text).join(""), JSON.stringify({ fault,
          textDeltas: textDeltas.map(delta => ({ key: delta.key, length: String(delta.text ?? "").length })),
          preFaultText, observed, historyTextIds: [...historyTextIds], logs: recentUnknownLogLines(),
        })).toBe(firstText + finalText);
      } finally {
        rememberEndpointHeaders(endpoint, undefined);
        resetBridgeForTests();
        let stopped = false;
        try {
          try { await stopChild(child, "SIGTERM"); } catch { await stopChild(child, "SIGKILL"); }
          stopped = true;
        } finally {
          for (const socket of connections) socket.destroy();
          await new Promise<void>(resolve => proxy.close(() => resolve()));
          model.closeAllConnections();
          await new Promise<void>(resolve => model.close(() => resolve()));
          // Do not remove storage out from under a child that could not be stopped.
          if (stopped) await rm(root, { recursive: true, force: true });
        }
      }
    }, 100_000,
  );
});
