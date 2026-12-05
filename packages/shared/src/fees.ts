import type { Side, Source } from "./schema.ts";

export const BPS_DENOMINATOR = 10_000n;
/** 1% on every trade, whichever client built it. */
export const DEFAULT_FEE_BPS = 100n;

/** Fee on an amount, rounded down so the taker is never over-charged. */
export function feeOn(amountWei: bigint, feeBps: bigint = DEFAULT_FEE_BPS): bigint {
  if (amountWei < 0n) throw new RangeError("amount must not be negative");
  if (feeBps < 0n || feeBps > BPS_DENOMINATOR) throw new RangeError("fee must be between 0 and 10000 bps");
  return (amountWei * feeBps) / BPS_DENOMINATOR;
}

export interface TakerAmounts {
  /** This hub's fee. */
  feeWei: bigint;
  /** What the taker pays (asks) or receives (bids). */
  takerWei: bigint;
}

/**
 * How the fee lands for each kind of order.
 *
 * - Native ask: the fee is a line inside the signed order. The buyer pays the
 *   listed price and the seller receives the price less the fee.
 * - Aggregated ask (OpenSea, NFTX): the fee is added on top at fill time, so
 *   the buyer pays the source's price plus the fee.
 * - Any bid: the seller receives the bid less the fee. The seller pays it from
 *   their own account in the same atomic batch as the sale, so this includes
 *   NFTX sells and bids in the CryptoPunks market.
 * - A CryptoPunks market listing: no fee. A purchase there is one call to a
 *   2017 contract with no place to add a payment, so the price is the price.
 */
export function takerAmounts(
  source: Source,
  side: Side,
  priceWei: bigint,
  feeBps: bigint = DEFAULT_FEE_BPS,
): TakerAmounts {
  if (source === "punks" && side === "ask") return { feeWei: 0n, takerWei: priceWei };
  const feeWei = feeOn(priceWei, feeBps);
  if (side === "bid") return { feeWei, takerWei: priceWei - feeWei };
  if (source === "native") return { feeWei, takerWei: priceWei };
  return { feeWei, takerWei: priceWei + feeWei };
}

/**
 * A native listing's price split into its payment lines: the seller, the Hub
 * fee and, when the collection reports one, the creator royalty. The royalty
 * is an amount (ERC-2981 `royaltyInfo` answers in the sale currency), not a rate.
 */
export function splitNativeListing(
  priceWei: bigint,
  feeBps: bigint = DEFAULT_FEE_BPS,
  royaltyWei: bigint = 0n,
): { sellerWei: bigint; feeWei: bigint } {
  if (royaltyWei < 0n) throw new RangeError("royalty must not be negative");
  const feeWei = feeOn(priceWei, feeBps);
  return { sellerWei: priceWei - feeWei - royaltyWei, feeWei };
}

/** A creator royalty as a payment line: exactly this amount to exactly this recipient. */
export interface CreatorRoyalty {
  recipient: string;
  amountWei: bigint;
}
