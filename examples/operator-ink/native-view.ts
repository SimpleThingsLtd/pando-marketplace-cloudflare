import { esc } from "../../apps/api/public/render.js";
import { operatorFeeDisclosure } from "../../apps/api/src/ui/operator-fee.ts";
import { closedOrderNotice } from "../../apps/api/public/listing-review.js";
import type { OperatorMarket } from "../../apps/api/src/env.ts";
import { VENUES } from "../operator-settings/settings.ts";
import type { Fee } from "./native-orders.ts";
import type { nativePage } from "./native.ts";

export type NativePage = Awaited<ReturnType<typeof nativePage>>;
export type NativeRow = NativePage["rows"][number];

export function nativeSection(fee: Fee, book: string, venues: Readonly<OperatorMarket["venues"]> = VENUES) {
  const canList = venues.includes("native");
  return `<section id="native" data-fee-bps="${fee.feeBps}" data-fee-recipient="${esc(fee.feeRecipient ?? "")}"><h2>${canList ? "Manage listings" : "Your listings"}</h2>
  <p>${canList ? operatorFeeDisclosure(fee.feeBps, fee.feeRecipient, venues, "listings") : closedOrderNotice}</p>
  <button type="button" id="ink-connect">Connect wallet on Ink</button>
  <p id="ink-account"></p>
  ${canList ? `<label>Token ID <input id="ink-token" inputmode="numeric" size="7"></label>
  <label>Ask in ETH <input id="ink-price" inputmode="decimal" size="12"></label>
  <label>Duration <select id="ink-days"><option value="1">1 day</option><option value="7">7 days</option><option value="30">30 days</option></select></label>
  <button type="button" id="ink-list">Review listing</button>` : ""}
  <p role="status" id="ink-status"></p><div id="ink-review" hidden><p id="ink-detail"></p>
  ${canList ? `<label id="ink-price-warning" hidden><input type="checkbox" id="ink-price-ack"> I want to list more than 20% below the lowest fresh fixed ETH ask on the loaded pages.</label>` : ""}
  <button type="button" id="ink-confirm">Confirm</button> <button type="button" id="ink-close">Dismiss</button></div>
  ${canList ? "<h3>Your open listings</h3>" : ""}
  <ul id="ink-maker-rows" aria-label="Your open listings"></ul><div id="ink-maker-pages"></div><p role="status" id="ink-maker-status"></p>
  ${book}
  <script type="module" src="/ink-native.js"></script></section>`;
}
