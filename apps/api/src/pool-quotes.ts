import type { HubEvent, Order } from "@hub/shared";
import { supportsPoolImpact, type collectionCapabilities } from "../public/capabilities.js";
import { floorInventoryCount } from "../public/nftx-venue.js";
import type { LiquidityPool } from "./sources/liquidity.ts";
import type { PoolCurve } from "./sources/pool-curve.ts";

/**
 * What one NFT costs from each NFTX pool, and whether that price may stand in
 * the book as an ask.
 *
 * The book used to book NFTX's `floorPrice`, a spot price, as `nftx:pool:ask`
 * and take it as the floor. Nobody can pay a spot price: buying one NFT also
 * pays swap and redeem fees and moves the pool. On 22 November 2026 Milady
 * showed 0.7095 and cost 0.7374. Now a pool's ask is the first point of its
 * stored buy curve (`totalsWei[0]`): NFTX's own quote for one NFT on V4, the
 * SushiSwap exact-output cost plus the redeem fee on V2. A pool with no curve
 * has no ask. Nothing here falls back to spot.
 */

/**
 * A pool is `thin` when one NFT from it costs more than the cheapest
 * marketplace listing by more than this, in basis points (1000 = 10%). On 22
 * November 2026 the measured V4 pools were 0.3% to 1.3% under OpenSea's floor,
 * MoonCats V2 8.6% over, and Milady V2 and BGAN V2 62% and 54% over. A thin
 * pool stays in /liquidity with its reason and is left out of the floor, the
 * best ask and the sweep.
 */
export const THIN_POOL_PREMIUM_BPS = 1_000n;

/**
 * A pool is also `thin`, whatever the listings say, when one NFT costs more
 * than this over the pool's own baseline (1 NFT at the pool's spot, after the
 * venue's known fees, with no price impact), in basis points (2000 = 20%).
 *
 * Calibrated on the eight pools of 22 November 2026
 * (docs/nftx-pool-prices-evidence-2026-11-22.json). V2's baseline is spot ×
 * (1 + targeted-redeem fee) / 0.997 (SushiSwap's fee). NFTX does not report
 * V4's swap fees with the price, so V4's baseline is the spot alone, which
 * counts its fees as impact and errs towards thin. The pools fell into two groups:
 *   - usable: Space Poggers V2-174 +0.4%, MoonCats V2-25 +1.9%, Lil Pudgys V4
 *     +2.9%, Milady V4 +4.5%, Space Poggers V4 +10.6% (12 NFTs in the pool);
 *   - thin: MoonCats V2-451 +23.4%, Milady V2-392 +103%, BGAN V2-12 +110%.
 * 20% sits between the two, 9.4 points above the dearest usable pool.
 */
export const THIN_POOL_IMPACT_BPS = 2_000n;

/**
 * How long a pool's quote counts after its last successful validation (a
 * curve rebuilt, or re-checked against a fresh inventory read and found
 * unchanged). V2 is re-validated every minute, so 5 minutes allows four missed
 * reads. V4 is re-validated after each fresh V4 inventory read (every 5
 * minutes, 2 to 3 after a failure), and a full re-quote has taken several
 * minutes (Milady, 22 November), so 15 minutes allows two missed cycles. Past
 * it the pool reads `unavailable` with a "stale" reason and its ask expires.
 */
export const POOL_QUOTE_MAX_AGE_MS = { v2: 5 * 60_000, v4: 15 * 60_000 } as const;

/** `pending`: no quote has been read for the pool yet. */
export type PoolQuoteStatus = "usable" | "thin" | "unavailable" | "pending";

export interface PoolQuote {
  poolId: string;
  version: "v2" | "v4";
  /** `usable`: the pool has an ask. `thin` and `unavailable`: it has none, and `reason` says why. */
  status: PoolQuoteStatus;
  /** One NFT from this pool: venue fees and price impact included, gas and any Hub fee not. Null without a curve. */
  oneWei: string | null;
  /** What a buyer pays for that NFT once the Hub's NFTX fee (`NFTX_FEE_BPS`) is added. */
  takerWei: string | null;
  /** Which curve priced it: a chosen NFT (`specific`) or a random redeem. */
  kind: "specific" | "random" | null;
  /** Always `estimate`: a quote for one NFT from the curve, never a spot price. */
  priceKind: "estimate";
  /** When the curve was quoted (Unix ms). An unchanged V2 pool keeps its first quote time. A V4 curve is begun again every ten minutes or so, and this moves with it. */
  quoteAsOf: number | null;
  /** The block of the one-NFT amount, when known (the V2 read block; NFTX's block for its one-NFT V4 quote). */
  quoteBlock: number | null;
  /** When the quote stops counting (Unix ms): its last validation plus `POOL_QUOTE_MAX_AGE_MS`. */
  validUntil: number | null;
  reason: string | null;
}

/** A quote on an operator's book whose latest read of the one-NFT price failed (book.ts), pending or not. */
export type PendingQuoteRead = PoolQuote & { readFailed?: true };

export interface PoolQuoteInput {
  pools: LiquidityPool[];
  curves: PoolCurve[];
  /** V2 vaults whose swap pool could not supply one NFT's tokens at the last curve read. */
  short: string[];
  /** The cheapest live marketplace listing's taker price (not a pool), or null with none. */
  cheapestListingWei: bigint | null;
  /**
   * False on a test network: its listings are priced by the operator to show the site working,
   * not by a market, so a pool is judged against its own baseline only. Ethereum leaves it unset.
   */
  listingComparison?: boolean;
  /** The Hub fee on NFTX trades, in basis points. */
  nftxFeeBps: bigint;
  /** Why a pool is not quoted at all (for example CryptoPunks V4), or null. */
  notQuoted: (pool: LiquidityPool) => string | null;
  /** When each version's curves were last validated (Unix ms), or null if never. */
  validatedAt: { v2: number | null; v4: number | null };
  now: number;
}

const ASK_ID = /^nftx:(v4|v2-(?:0|[1-9][0-9]{0,5})):ask$/;

export const poolAskId = (poolId: string) => `nftx:${poolId}:ask`;

/** The Hub fee and buyer's or seller's amount for an NFTX price, at the NFTX rate. */
export function nftxTakerAmounts(side: "ask" | "bid", priceWei: bigint, bps: bigint): { feeWei: bigint; takerWei: bigint } {
  const feeWei = (priceWei * bps) / 10_000n;
  return side === "ask" ? { feeWei, takerWei: priceWei + feeWei } : { feeWei, takerWei: priceWei - feeWei };
}

/** One V2 NFT at spot after the targeted-redeem fee and SushiSwap's 0.3%, with no price impact. */
export function v2BaselineWei(spotPerTokenWei: bigint, redeemFeeWei: bigint): bigint {
  return (spotPerTokenWei * (10n ** 18n + redeemFeeWei) * 1000n) / (10n ** 18n * 997n);
}

/** How far a one-NFT cost sits above the pool's baseline, in basis points. */
export function intrinsicPremiumBps(oneWei: bigint, baseWei: bigint): bigint {
  if (baseWei <= 0n) return 0n;
  return ((oneWei - baseWei) * 10_000n) / baseWei;
}

/**
 * Whether the pool asks need rewriting: the asks themselves (price, expiry,
 * quote fields) and the NFTX fee they are booked at, so a fee change moves them.
 */
export function poolAsksKey(events: HubEvent[], nftxFeeBps: bigint): string {
  return JSON.stringify({ nftxFeeBps: nftxFeeBps.toString(), events });
}

/** The Hub fee on NFTX trades. The owner set it to 0 on 22 November 2026, kept as an option. */
export function parseNftxFeeBps(value: string | undefined): bigint {
  const bps = BigInt(value || "0");
  if (bps < 0n || bps > 10_000n) throw new Error("NFTX_FEE_BPS must be between 0 and 10000");
  return bps;
}

/**
 * True for an NFTX ask shaped like the book's own. A second line of defence:
 * the ingest route refuses every NFTX event, so the book's reads are the only
 * way an NFTX price enters it (see `isNftxEvent`).
 */
export function isPoolQuoteAsk(order: Pick<Order, "id" | "source" | "side" | "tokenId" | "payload">): boolean {
  if (order.source !== "nftx" || order.side !== "ask") return true;
  const match = ASK_ID.exec(order.id);
  const payload = order.payload as { priceKind?: unknown; poolId?: unknown } | null | undefined;
  return Boolean(match && order.tokenId === null && payload?.priceKind === "estimate" && payload.poolId === match[1]);
}

/** A pool's quote before anything has been read for it. */
export function pendingQuote(pool: Pick<LiquidityPool, "id" | "version">): PoolQuote {
  return {
    poolId: pool.id, version: pool.version, status: "pending", oneWei: null, takerWei: null, kind: null,
    priceKind: "estimate", quoteAsOf: null, quoteBlock: null, validUntil: null,
    reason: "No buy quote for one NFT has been read for this pool yet.",
  };
}

/** Any event that would add, change or remove an NFTX price. */
export function isNftxEvent(event: HubEvent): boolean {
  return event.type === "order.upsert" ? event.order.source === "nftx" || event.order.id.startsWith("nftx:") : event.id.startsWith("nftx:");
}

/** Legacy spot-price rows, removed when a book starts and never read. */
export const LEGACY_POOL_QUOTE_IDS = ["nftx:pool:ask", "nftx:pool:bid"] as const;

export function poolQuotes(input: PoolQuoteInput): PoolQuote[] {
  return input.pools.map((pool): PoolQuote => {
    const validated = input.validatedAt[pool.version];
    // Whole seconds, so the quote and its ask (expiresAt, in seconds) expire at the same instant.
    const validUntil = validated === null ? null : Math.floor((validated + POOL_QUOTE_MAX_AGE_MS[pool.version]) / 1000) * 1000;
    const none = (status: "thin" | "unavailable", reason: string, curve?: PoolCurve, oneWei?: bigint): PoolQuote => ({
      poolId: pool.id, version: pool.version, status,
      oneWei: oneWei?.toString() ?? null,
      takerWei: oneWei === undefined ? null : nftxTakerAmounts("ask", oneWei, input.nftxFeeBps).takerWei.toString(),
      kind: curve?.kind ?? null, priceKind: "estimate",
      quoteAsOf: curve?.asOf ?? null, quoteBlock: curve?.block ?? null,
      // A thin quote shows its cost on its tiles, so it expires like a usable one.
      validUntil: oneWei === undefined ? null : validUntil, reason,
    });
    if (pool.status !== "available") return none("unavailable", pool.message ?? "The pool could not be read.");
    if (pool.priorInventoryAsOf !== undefined) return none("unavailable", "Current vault holdings could not be verified.");
    if (pool.inventoryCount <= 0) return none("unavailable", "The pool holds no NFTs.");
    const notQuoted = input.notQuoted(pool);
    if (notQuoted) return none("unavailable", notQuoted);
    const forPool = input.curves.filter((curve) => curve.poolId === pool.id && curve.totalsWei.length > 0);
    // A chosen NFT, as the items grid and the research script price it; a random redeem when that is all there is.
    const curve = forPool.find((candidate) => candidate.kind === "specific") ?? forPool.find((candidate) => candidate.kind === "random");
    if (!curve) {
      if (input.short.includes(pool.id)) return none("thin", "The swap pool cannot supply one NFT's worth of vault tokens.");
      return pendingQuote(pool);
    }
    if (validUntil === null || validUntil < input.now) {
      const age = validated === null ? "never validated" : `last validated ${Math.round((input.now - validated) / 60_000)} min ago`;
      return none("unavailable", `The pool's quote is stale: ${age}, and the limit is ${POOL_QUOTE_MAX_AGE_MS[pool.version] / 60_000} min.`, curve);
    }
    const oneWei = BigInt(curve.totalsWei[0]!);
    const { takerWei } = nftxTakerAmounts("ask", oneWei, input.nftxFeeBps);
    // The pool's own baseline, read with the curve. A curve without one (from
    // before this check) cannot be judged, so it gives no price.
    if (curve.baseWei === undefined || !/^\d{1,78}$/.test(curve.baseWei)) {
      return none("unavailable", "The pool's baseline has not been read with its curve yet.", curve);
    }
    const premium = intrinsicPremiumBps(oneWei, BigInt(curve.baseWei));
    if (premium > THIN_POOL_IMPACT_BPS) {
      return none("thin", `One NFT costs ${(Number(premium) / 100).toFixed(1)}% more than the pool's own baseline, so its swap pool is too thin (the limit is ${Number(THIN_POOL_IMPACT_BPS) / 100}%).`, curve, oneWei);
    }
    // Judged against marketplace listings only: a pool dearer than another
    // pool is not off the market (Space Poggers V4 cost 41% more than V2 on
    // 22 November and was still 2% under OpenSea's floor). With no listing
    // read, a pool is not judged, and its reason says so.
    if (input.listingComparison === false) {
      return {
        poolId: pool.id, version: pool.version, status: "usable",
        oneWei: oneWei.toString(), takerWei: takerWei.toString(), kind: curve.kind, priceKind: "estimate",
        quoteAsOf: curve.asOf, quoteBlock: curve.block ?? null, validUntil,
        reason: "On a test network a pool is checked against its own baseline only, not against the site's listings.",
      };
    }
    const cheapest = input.cheapestListingWei;
    if (cheapest !== null && cheapest > 0n && takerWei * 10_000n > cheapest * (10_000n + THIN_POOL_PREMIUM_BPS)) {
      const over = Number(((takerWei - cheapest) * 1000n) / cheapest) / 10;
      return none("thin", `One NFT costs ${over}% more than the cheapest listing (the limit is ${Number(THIN_POOL_PREMIUM_BPS) / 100}%).`, curve, oneWei);
    }
    return {
      poolId: pool.id, version: pool.version, status: "usable",
      oneWei: oneWei.toString(), takerWei: takerWei.toString(), kind: curve.kind, priceKind: "estimate",
      quoteAsOf: curve.asOf, quoteBlock: curve.block ?? null, validUntil,
      reason: cheapest === null ? "No marketplace listing was read, so this pool was checked against its own baseline only." : null,
    };
  });
}

/** One ask per usable pool. The caller applies them as the complete set of NFTX asks. */
export function poolAskEvents(quotes: PoolQuote[]): HubEvent[] {
  return quotes.flatMap((quote): HubEvent[] => quote.status !== "usable" || quote.oneWei === null ? [] : [{
    type: "order.upsert",
    order: {
      id: poolAskId(quote.poolId), source: "nftx", side: "ask", tokenId: null,
      priceWei: quote.oneWei, currency: "ETH", maker: null,
      // The ask expires when its quote goes stale, even if no sync runs to remove it.
      expiresAt: quote.validUntil === null ? null : Math.floor(quote.validUntil / 1000),
      // A stored quote has no event time. Zero keeps it out of latency stats.
      sourceTs: 0,
      payload: {
        priceKind: "estimate", poolId: quote.poolId, version: quote.version, kind: quote.kind,
        ...(quote.quoteAsOf !== null ? { quoteAsOf: quote.quoteAsOf } : {}),
        ...(quote.quoteBlock !== null ? { quoteBlock: quote.quoteBlock } : {}),
      },
    },
  }]);
}
/** Whether the book can quote one NFT from a V4 pool. */
export function v4PoolQuoteBlocker(
  pool: LiquidityPool,
  capabilities: ReturnType<typeof collectionCapabilities> | null,
  standard: string | undefined,
  operator: boolean,
): string | null {
  if (pool.version !== "v4") return null;
  if (operator) {
    const available = floorInventoryCount(pool);
    if (available === null) return "The reported inventory and listing counts disagree.";
    if (available === 0) return "The inventory read found no NFTs available for pool redemption.";
  }
  if (!capabilities) return "The collection is not configured, so its V4 pool is not quoted.";
  if (supportsPoolImpact(capabilities, "v4")) return null;
  return standard === "punks"
    ? "CryptoPunks pool purchases are not built, so no buy quote is read for this pool."
    : "This collection's V4 pool is not quoted until the collection is reviewed.";
}
