import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { parsePromptParams } from "../src/prompt-schema-compat.js";

// Load the installed bundle rather than the permissive bridge test shim.
Object.assign(globalThis, { require: createRequire(import.meta.url) });
const sdkPath = new URL("../node_modules/@get-bb/plugin-sdk/dist/provider-bridge.js", import.meta.url).href;
const { threadStartParamsSchema, turnStartParamsSchema, turnSteerParamsSchema } =
  await import(/* @vite-ignore */ sdkPath) as typeof import("@get-bb/plugin-sdk/provider-bridge");

const options = { permissionMode: "full", permissionScope: "full", approvalReviewer: null, permissionEscalation: null };
const skill = { start: 0, end: 6, resource: { kind: "command", trigger: "$", name: "skill", source: "skill", origin: "user", label: "$skill", argumentHint: null } };
const path = { start: 7, end: 9, resource: { kind: "path", source: "workspace", entryKind: "file", path: "a", label: "a" } };
const input = [{ type: "text", text: "$skill @a", mentions: [skill, path] }];
const base = { threadId: "thread", providerThreadId: "session", clientRequestId: "creq_abcdefghij", input, options };

describe("SDK prompt compatibility", () => {
  for (const [name, schema, params] of [
    ["thread/start", threadStartParamsSchema, { ...base, cwd: "/tmp", instructionMode: "append" }],
    ["turn/start", turnStartParamsSchema, base],
    ["turn/steer", turnSteerParamsSchema, { ...base, expectedTurnId: "turn" }],
  ] as Array<[string, { safeParse(value: unknown): { success: true; data: { input?: unknown } } | { success: false } }, Record<string, unknown> & { input: typeof input }]>) {
    it(`validates and preserves $skill and other mentions for ${name}`, () => {
      expect(schema.safeParse(params).success).toBe(false);
      const parsed = parsePromptParams(schema, params);
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data.input).toEqual(input);
      expect(params.input).toEqual(input);
    });
    it(`still rejects invalid fields for ${name}`, () => {
      const invalid = { ...params, input: [{ ...input[0], mentions: [{ ...skill, start: -1 }] }] };
      expect(parsePromptParams(schema, invalid).success).toBe(false);
      const invalidTrigger = { ...params, input: [{ ...input[0], mentions: [{ ...skill, resource: { ...skill.resource, source: "command" } }] }] };
      expect(parsePromptParams(schema, invalidTrigger).success).toBe(false);
    });
  }
  it("retains legacy slash mentions", () => {
    const slash = { ...skill, resource: { ...skill.resource, trigger: "/" } };
    const result = parsePromptParams(turnStartParamsSchema, { ...base, input: [{ type: "text", text: "/skill", mentions: [slash] }] });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.input[0]).toMatchObject({ mentions: [slash] });
  });
});
