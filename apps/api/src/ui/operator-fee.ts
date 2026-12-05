import { operatorVenueCopy } from "../../public/listing-review.js";
import { esc } from "../../public/render.js";
import type { OperatorMarket } from "../env.ts";

export function operatorFeeDisclosure(feeBps: number, recipient?: string, venues?: Readonly<OperatorMarket["venues"]>, orders: "listings" | "listings and offers" = "listings and offers") {
  const { native, externalFee } = operatorVenueCopy(venues);
  const fee = feeBps > 0 && recipient
    ? `New ${orders} made here include a ${feeBps / 100}% marketplace fee payable to <code>${esc(recipient)}</code>.`
    : `New ${orders} made here carry no marketplace fee.`;
  return [
    native ? `<span data-fee-bps="${esc(feeBps)}" data-fee-recipient="${esc(recipient ?? "")}">${fee}</span>` : "",
    // Vercel's initial listing panel gets the enabled venues from /api/config.
    venues ? externalFee : '<span data-external-fee></span>',
    native ? "Pando receives no trading fee." : "",
  ].filter(Boolean).join(" ");
}
