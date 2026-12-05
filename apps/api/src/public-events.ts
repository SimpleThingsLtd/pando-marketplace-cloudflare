// What a book's public WebSocket may say about an order event. A Hub order's
// payload holds the signed order and its signature, which would let anyone
// fill it outside the fill routes and their checks (the creator royalty
// re-check in particular), so it never leaves the Worker that way. A delta
// carries what depth carries for a Hub order: its public fields. Its depth
// entry, in the same message, has the signed split.
import type { HubEvent } from "@hub/shared";

/** True for an order the Hub signed for: source native, or an id in the native: namespace. */
export const isHubOrderEvent = (event: HubEvent) =>
  event.type === "order.upsert" ? event.order.source === "native" || event.order.id.startsWith("native:") : event.id.startsWith("native:");

export function publicEvents(events: readonly HubEvent[]): HubEvent[] {
  return events.map((event) => {
    if (event.type !== "order.upsert") return event;
    if (!isHubOrderEvent(event)) {
      const payload = event.order.payload;
      if (event.order.source !== "opensea" || !payload || typeof payload !== "object" || !("sellerWei" in payload)) return event;
      const { sellerWei: _split, ...rest } = payload;
      const { payload: _payload, ...order } = event.order;
      return { ...event, order: Object.keys(rest).length ? { ...order, payload: rest } : order };
    }
    const { payload: _signed, ...order } = event.order;
    return { ...event, order };
  });
}
