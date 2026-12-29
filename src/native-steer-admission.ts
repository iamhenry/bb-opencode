import type { OpenCodeClient } from "./client.js";
import type { HydrateMessage } from "./hydrate.js";

type Delivery = "steer" | "queue";
export type NativeSteerAdmission = "admitted" | "cancelled" | "unknown";

/** Classify a lost acknowledgement using only evidence for the exact input ID. */
export async function classifyNativeSteerAdmission(
  active: Pick<OpenCodeClient, "sessionLog" | "sessionInbox">,
  sessionId: string,
  id: string,
  messages: readonly HydrateMessage[],
): Promise<NativeSteerAdmission> {
  let delivery: Delivery | undefined;
  let delivered: Delivery | "unknown" | undefined;
  let cancelled = false;
  let sawQueueDelivery = false;
  if (active.sessionLog) {
    try {
      const log = await active.sessionLog(sessionId);
      if (log.retained) {
        for (const event of log.events) {
          if (event.data?.inboxID !== id) continue;
          if (event.type === "session.inbox.cancelled") cancelled = true;
          else if (event.type === "session.inbox.enqueued") {
            const item = event.data?.item as { type?: unknown; delivery?: unknown } | undefined;
            if (item?.type === "user" && (item.delivery === "steer" || item.delivery === "queue")) delivery = item.delivery;
          } else if (event.type === "session.inbox.delivery.changed") {
            if (event.data?.delivery === "steer" || event.data?.delivery === "queue") delivery = event.data.delivery;
          } else if (event.type === "session.inbox.delivered") {
            delivered = delivery ?? "unknown";
            if (delivery === "queue") sawQueueDelivery = true;
          }
        }
      }
    } catch { /* Other independent evidence may still establish admission. */ }
  }
  if (cancelled) return "cancelled";

  let inboxSteer = false;
  let inboxQueue = false;
  if (active.sessionInbox) {
    try {
      const items = await active.sessionInbox(sessionId);
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const entry = item as { id?: unknown; type?: unknown; delivery?: unknown };
        if (entry.id !== id || entry.type !== "user") continue;
        if (entry.delivery === "steer") inboxSteer = true;
        if (entry.delivery === "queue") inboxQueue = true;
      }
    } catch { /* An unavailable inbox is not evidence of rejection. */ }
  }

  // History proves only that a user message exists, not its delivery mode.
  // A queued or conflicting snapshot must not be absorbed into the current turn.
  if (inboxQueue || delivery === "queue" || sawQueueDelivery) return "unknown";
  if (inboxSteer || delivered === "steer") return "admitted";
  if (delivery === "steer" && delivered === undefined &&
      messages.some(message => message.info.id === id && message.info.role === "user")) return "admitted";
  return "unknown";
}
