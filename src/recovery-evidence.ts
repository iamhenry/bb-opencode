import type { ProviderErrorInfo } from "@get-bb/plugin-sdk/provider-bridge";
import type { OpenCodeClient } from "./client.js";
import { interruptionReason } from "./v2-map.js";

type SessionLog = Awaited<ReturnType<NonNullable<OpenCodeClient["sessionLog"]>>>;

export function terminalOutcome(event?: SessionLog["events"][number]) {
  switch (event?.type) {
    case "session.execution.succeeded": return "succeeded";
    case "session.execution.failed": return "failed";
    case "session.execution.interrupted": return interruptionReason(event.data?.reason) ? "interrupted" : undefined;
  }
  return undefined;
}

/** An unrelated delivery between this input and the marker invalidates ownership. */
export function correlatedTerminal(log: SessionLog, inputId: string, markerId?: string,
  steers?: ReadonlySet<string>, earliestEventId?: string) {
  if (!markerId?.startsWith("msg_")) return;
  const delivered = deliveryIndex(log, inputId);
  const eventId = markerId.replace(/^msg_/, "evt_");
  const index = log.events.findIndex(event => event.id === eventId);
  if (delivered < 0 || index <= delivered) return;
  if (earliestEventId) {
    const earliest = log.events.findIndex(event => event.id === earliestEventId);
    if (earliest < 0 || index < earliest) return;
  }
  for (const event of log.events.slice(delivered + 1, index)) {
    if (event.type !== "session.inbox.delivered") continue;
    const id = event.data?.inboxID;
    if (typeof id !== "string" || (id !== inputId && !steers?.has(id))) return;
  }
  const event = log.events[index]!;
  const outcome = terminalOutcome(event);
  if (!outcome) return;
  return { outcome, reason: outcome === "interrupted" ? interruptionReason(event.data?.reason) : undefined };
}

/** Use the first delivery; callers decide whether subsequent steers are admissible. */
export function deliveryIndex(log: SessionLog | undefined, inputId: string | undefined): number {
  if (!inputId || !log?.retained) return -1;
  return log.events.findIndex(event => event.type === "session.inbox.delivered" && event.data?.inboxID === inputId);
}

export function hasLaterInput(log: SessionLog | undefined, delivered: number, inputId: string | undefined): boolean {
  return !!log?.events.some((event, index) => index > delivered &&
    event.type === "session.inbox.delivered" && event.data?.inboxID !== inputId);
}

export function retryableTerminalError(error: unknown): ProviderErrorInfo | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as { type?: unknown; name?: unknown; status?: unknown; data?: { status?: unknown } };
  const type = record.type ?? record.name;
  const status = record.status ?? record.data?.status;
  // BB also retries by HTTP status alone. Never forward a code from another category.
  if (type !== "provider.internal" || typeof status !== "number" || ![500, 502, 503, 504].includes(status)) return undefined;
  return { category: "internal", httpStatusCode: status, providerCode: null };
}

export function nativeRecoveryExhausted(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { type?: unknown; name?: unknown; message?: unknown; data?: { message?: unknown } };
  return (record.type ?? record.name) === "aborted" &&
    (record.data?.message ?? record.message) === "Execution was interrupted repeatedly and will not be resumed automatically.";
}
