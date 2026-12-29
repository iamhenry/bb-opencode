import { describe, expect, it } from "vitest";
import { correlatedTerminal } from "../src/recovery-evidence.js";

const delivery = (inboxID: string) => ({ type: "session.inbox.delivered", data: { inboxID } });
const success = { id: "evt_end", type: "session.execution.succeeded" };

describe("terminal evidence", () => {
  it("allows an admitted correction, but rejects a later independent input", () => {
    const log = { retained: true, events: [delivery("original"), delivery("correction"), success] };
    const steers = new Set(["correction"]);
    expect(correlatedTerminal(log, "original", "msg_end", steers)?.outcome).toBe("succeeded");
    log.events.splice(2, 0, delivery("later"));
    expect(correlatedTerminal(log, "original", "msg_end", steers)).toBeUndefined();
  });

  it.each(["shutdown", "unknown", ["user"], undefined].map(reason => ({ reason })))("keeps $reason unresolved", ({ reason }) => {
    const interrupted = { id: "evt_end", type: "session.execution.interrupted", data: { reason } };
    const log = { retained: true, events: [delivery("original"), interrupted] };
    expect(correlatedTerminal(log, "original", "msg_end")).toBeUndefined();
  });

  it("requires retained evidence at or after the observed event", () => {
    const log = { retained: true, events: [delivery("original"), success, { id: "evt_later", type: "session.execution.started" }] };
    expect(correlatedTerminal(log, "original", "msg_end", undefined, "evt_later")).toBeUndefined();
    expect(correlatedTerminal(log, "original", "msg_end", undefined, "evt_missing")).toBeUndefined();
    expect(correlatedTerminal({ ...log, retained: false }, "original", "msg_end")).toBeUndefined();
  });
});
