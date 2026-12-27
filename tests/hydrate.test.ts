import { describe, expect, it } from "vitest";
import {
  assistantsAfterLastUser,
  filterMessagesByRevertPoint,
  firstUserText,
  hydrateDeltas,
  lastAgent,
  lastAssistantSettled,
  lastUserAgent,
  lastUserMessageId,
  retainThroughMessageId,
  revertMessageIdOf,
} from "../src/hydrate.js";

describe("hydrate", () => {
  it("preserves text whitespace in replay while retaining trimmed titles", () => {
    const messages = [{ info: { role: "user" }, parts: [
      { type: "text", text: "  first\n" },
      { type: "text", text: " second  \n" },
    ] }];
    expect(firstUserText(messages)).toBe("first\n second");
    for (const skipUserInput of [false, true]) {
      expect(hydrateDeltas({ sessionId: "s", messages, skipUserInput })).toContainEqual({
        kind: "input.provider", text: "  first\n second  \n",
      });
    }
  });

  it("matches trimmed Task seeds without dropping attachments or later prompts", () => {
    const messages = [
      { info: { id: "u1", role: "user" }, parts: [
        { type: "text", text: "  You are a subagent spawned by another session.\nDo X  \n" },
        { type: "file", filename: "image.png", url: "data:image/png;base64,private" },
      ] },
      { info: { id: "u2", role: "user" }, parts: [{ type: "text", text: " Do X " }] },
    ];
    for (const skipUserInput of [false, true]) {
      const inputs = hydrateDeltas({ sessionId: "s", messages, skipUserInput, seededPrompt: "Do X" })
        .filter((delta) => delta.kind === "input.provider");
      expect(inputs).toEqual([
        { kind: "input.provider", text: "Attachment: image.png (retained in OpenCode)" },
        { kind: "input.provider", text: " Do X " },
      ]);
      expect(JSON.stringify(inputs)).not.toContain("base64,private");
    }
  });

  it("keeps attachment-only user turns and file names in replayed history", () => {
    const deltas = hydrateDeltas({
      sessionId: "s",
      messages: [{ info: { id: "u1", role: "user" }, parts: [
        { type: "file", filename: "report.pdf", url: "file:///tmp/report.pdf" },
        { type: "file", filename: "image.png", url: "data:image/png;base64,private" },
      ] }],
    });
    expect(deltas).toContainEqual({
      kind: "input.provider",
      text: "Attachment: [report.pdf](<file:///tmp/report.pdf>)\n\nAttachment: image.png (retained in OpenCode)",
    });
  });

  it("does not echo a Task child's spawn prompt, but keeps later user turns", () => {
    const messages = [
      {
        info: { id: "u1", role: "user" },
        parts: [{ type: "text", text: "You are a subagent spawned by another session.\nDo X" }],
      },
      { info: { role: "assistant" }, parts: [{ id: "a", type: "text", text: "done" }] },
      { info: { id: "u2", role: "user" }, parts: [{ type: "text", text: "Now Y" }] },
    ];
    for (const skipUserInput of [true, false]) {
      const deltas = hydrateDeltas({ sessionId: "s", messages, skipUserInput, seededPrompt: "Do X" });
      expect(deltas.filter((delta) => delta.kind === "input.provider")).toEqual([
        { kind: "input.provider", text: "Now Y" },
      ]);
      expect(deltas[1]).toEqual({ kind: "turn.open" });
      expect(deltas).toContainEqual({
        kind: "turn.boundary",
        status: "completed",
        providerCheckpointId: "u1",
      });
    }
    const mismatch = hydrateDeltas({ sessionId: "s", messages, seededPrompt: "Other" });
    expect(mismatch.filter((delta) => delta.kind === "input.provider")).toHaveLength(2);
  });

  it("replays a full refetch starting with session.reset (ISC-11)", () => {
    const deltas = hydrateDeltas({
      sessionId: "s",
      messages: [
        {
          info: { role: "user", agent: "plan" },
          parts: [{ id: "u", type: "text", text: "hi" }],
        },
        {
          info: { role: "assistant" },
          parts: [{ id: "a", type: "text", text: "yo" }],
        },
      ],
    });
    expect(deltas[0]).toEqual({ kind: "session.reset" });
    expect(deltas).toEqual(
      expect.arrayContaining([
        { kind: "turn.open" },
        { kind: "input.provider", text: "hi" },
      ]),
    );
    expect(
      deltas.filter((delta) => delta.kind === "input.provider"),
    ).toHaveLength(1);
    const textDelta = deltas.find((delta) => delta.kind === "item.textDelta");
    const textClose = deltas.find((delta) => delta.kind === "item.close");
    expect(textDelta).toBeDefined();
    expect(textClose).toMatchObject({ key: textDelta && "key" in textDelta ? textDelta.key : null });
    const skipped = hydrateDeltas({
      sessionId: "s",
      skipUserInput: true,
      messages: [
        {
          info: { role: "user" },
          parts: [{ type: "text", text: "hi" }],
        },
        {
          info: { role: "assistant" },
          parts: [{ id: "a", type: "text", text: "yo" }],
        },
      ],
    });
    expect(skipped.filter((delta) => delta.kind === "input.provider")).toEqual([
      { kind: "input.provider", text: "hi" },
    ]);
    expect(skipped).toEqual(
      expect.arrayContaining([
        { kind: "session.reset" },
        { kind: "turn.open" },
      ]),
    );
    expect(
      assistantsAfterLastUser([
        {
          info: { role: "user" },
          parts: [{ type: "text", text: "hi" }],
        },
        {
          info: { role: "assistant" },
          parts: [{ type: "tool", tool: "read", id: "r1" }],
        },
        {
          info: { role: "assistant" },
          parts: [{ type: "tool", tool: "task", id: "t1" }],
        },
        {
          info: { role: "assistant" },
          parts: [{ type: "text", text: "done" }],
        },
      ]).map((message) => message.parts[0]?.tool ?? message.parts[0]?.type),
    ).toEqual(["read", "task", "text"]);
    expect(
      lastUserMessageId([
        { info: { id: "u1", role: "user" }, parts: [] },
        { info: { id: "a1", role: "assistant" }, parts: [] },
        { info: { id: "u2", role: "user" }, parts: [] },
      ]),
    ).toBe("u2");
    expect(
      retainThroughMessageId([
        { info: { id: "u1", role: "user" }, parts: [] },
        { info: { id: "a1", role: "assistant" }, parts: [] },
      ]),
    ).toBe("a1");
    const twoTurns = hydrateDeltas({
      sessionId: "s",
      messages: [
        { info: { id: "u1", role: "user" }, parts: [{ type: "text", text: "one" }] },
        { info: { id: "a1", role: "assistant" }, parts: [{ type: "text", text: "ok" }] },
        { info: { id: "u2", role: "user" }, parts: [{ type: "text", text: "two" }] },
        { info: { id: "a2", role: "assistant" }, parts: [{ type: "text", text: "ok" }] },
      ],
    }).filter(
      (delta) =>
        delta.kind === "turn.boundary" && delta.status === "completed",
    );
    expect(twoTurns.map((delta) => delta.providerCheckpointId)).toEqual([
      "u1",
      "u2",
    ]);
    expect(
      lastAssistantSettled([
        { info: { role: "user" }, parts: [{ type: "text", text: "hi" }] },
        {
          info: { role: "assistant" },
          parts: [{ type: "text", text: "yo", state: { status: "completed" } }],
        },
      ]),
    ).toBe(true);
    expect(lastUserAgent([
      { info: { role: "user", agent: "plan" }, parts: [] },
      { info: { role: "assistant" }, parts: [] },
    ])).toBe("plan");
    expect(lastAgent([
      { info: { role: "assistant", agent: "general" }, parts: [] },
    ])).toBe("general");
  });

  it("hydrates thousands of messages with exact source-order checkpoints", () => {
    const messages = Array.from({ length: 2_000 }, (_, index) =>
      index % 2 === 0
        ? {
            info: { id: `u${index}`, role: "user" },
            parts: [{ id: `ut${index}`, type: "text", text: `prompt ${index}` }],
          }
        : {
            info: { id: `a${index}`, role: "assistant" },
            parts: [{ id: `at${index}`, type: "text", text: `answer ${index}` }],
          },
    );
    const boundaries = hydrateDeltas({ sessionId: "s", messages }).filter(
      (delta) => delta.kind === "turn.boundary",
    );
    expect(boundaries).toHaveLength(1_000);
    expect(boundaries.at(-1)?.providerCheckpointId).toBe("u1998");
  });

  it("does not reuse an earlier checkpoint when a turn has no user message ID", () => {
    const boundaries = hydrateDeltas({
      sessionId: "s",
      messages: [
        { info: { id: "u1", role: "user" }, parts: [] },
        { info: { id: "a1", role: "assistant" }, parts: [] },
        { info: { role: "user" }, parts: [] },
        { info: { id: "a2", role: "assistant" }, parts: [] },
      ],
    }).filter((delta) => delta.kind === "turn.boundary");
    expect(boundaries.map((delta) => delta.providerCheckpointId)).toEqual([
      "u1",
      undefined,
    ]);
  });

  it("hides the revert cursor and everything after it, like OpenChamber",
    () => {
      expect(revertMessageIdOf({ revert: { messageID: "u1" } })).toBe("u1");
      expect(
        filterMessagesByRevertPoint(
          [
            { info: { id: "u1", role: "user" }, parts: [] },
            { info: { id: "a1", role: "assistant" }, parts: [] },
          ],
          "u1",
        ).map((message) => message.info.id),
      ).toEqual([]);
    },
  );
});
