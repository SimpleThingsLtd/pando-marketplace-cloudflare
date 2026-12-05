import { idKey, type IndexState } from "./catalogue.ts";
import type { SellSource } from "@hub/shared";
import type { PricePoint } from "./collections.ts";

/**
 * One wallet's NFTs in one collection, read from that collection's book alone:
 * the owner index, the orders table and the activity log. No chain read and
 * no call to OpenSea, so a wallet page costs one book read per collection.
 *
 * The wallet route (wallet.ts) fans out to every book and calls this through
 * CollectionBook.walletHoldings.
 */

/** A listing the wallet itself made, as the book holds it. */
export interface WalletListing {
  /** The book's order id: `native:<hash>` or `opensea:<hash>`. */
  id: string;
  mirrorSellerWei?: string;
  /** The Seaport order hash, which is what a later relist ("Mirror") or a cancel names. */
  orderHash: string | null;
  /** The maker's price as signed. On a Hub listing the Hub fee is inside it; on OpenSea it is OpenSea's price. */
  priceWei: string;
  feeWei: string;
  /** What a buyer pays through the Hub. */
  takerWei: string;
  currency: string;
  /** Unix seconds; null for no expiry. */
  expiresAt: number | null;
}

/** The last priced sale of one NFT, from the book's chain-read activity log. */
export interface WalletSale {
  priceWei: string;
  currency: string | null;
  venue: string | null;
  /** Unix seconds. */
  timestamp: number;
  blockNumber: number;
  transaction: string;
}

export interface WalletHolding {
  tokenId: string;
  name: string | null;
  /** ERC-1155 only: how many the wallet holds. */
  balance: string | null;
  hubListing: WalletListing | null;
  openseaListing: WalletListing | null;
  lastSale: WalletSale | null;
}

/** One of the wallet's own live Hub offers in this collection. */
export interface WalletOffer {
  id: string;
  orderHash: string | null;
  priceWei: string;
  currency: string;
  expiresAt: number | null;
  /** `collection`, or one trait (`tokens`). */
  scope: { kind: "token"; tokenId: string } | { kind: "collection" } | { kind: "tokens"; traitType: string; traitValue: string; count: number } | null;
}

export interface WalletBookRead {
  /** How many NFTs (distinct token IDs) the owner index says this wallet holds here. */
  held: number;
  holdings: WalletHolding[];
  nextCursor: string | null;
  hubOffers: WalletOffer[];
  openseaOffers: { id: string; sellerWei: string | null; expiresAt: number | null }[];
  floor: PricePoint | null;
  /** The best collection-wide offer, net of fees, as the book last read it, leaving out the wallet's own offers. Indicative: no fresh quote. */
  bestOffer: PricePoint | null;
  /** Each offer feed the book reads and how its last read went. One that is not `ok` means bestOffer may be missing or too low: unknown, not none. */
  sellSources: SellSource[];
  /** The block the owner index had read through when these holdings were read. Null before its first read. */
  holdingsAtBlock: number | null;
  index: {
    mode: string | null;
    /** False while the catalogue is still reading earlier tokens: then a wallet may hold more than shown. */
    complete: boolean;
    indexedThrough: number | null;
    issue: string | null;
  };
  asOf: number;
}

export const WALLET_PAGE_MAX = 100;

const LISTING = (source: "native" | "opensea", orderVenues: string) => `(SELECT json_object('id',id,'priceWei',price_wei,'feeWei',fee_wei,'takerWei',taker_wei,'currency',currency, 'expiresAt',expires_at${source === "opensea" ? ",'mirrorSellerWei',json_extract(payload,'$.mirrorSellerWei')" : ""})
  FROM orders WHERE token_id=c.id AND side='ask' AND source='${source}' AND maker=? AND (expires_at IS NULL OR expires_at>?) AND ${orderVenues}
  ORDER BY taker_sort LIMIT 1)`;

const hashOf = (id: string) => {
  const m = id.match(/^(?:native|opensea):(0x[0-9a-f]{64})$/i);
  return m ? m[1]!.toLowerCase() : null;
};

function scopeOf(payload: string | null): WalletOffer["scope"] {
  if (!payload) return null;
  try {
    const scope = JSON.parse(payload)?.scope;
    if (scope?.kind === "collection") return { kind: "collection" };
    if (scope?.kind === "token" && typeof scope.tokenId === "string") return { kind: "token", tokenId: scope.tokenId };
    if (scope?.kind === "tokens" && typeof scope.traitType === "string" && typeof scope.traitValue === "string" && Number.isSafeInteger(scope.count))
      return { kind: "tokens", traitType: scope.traitType, traitValue: scope.traitValue, count: scope.count };
  } catch { /* An opaque payload has no scope to show. */ }
  return null;
}

/**
 * The wallet's holdings in token ID order, `limit` at a time after `cursor`
 * (a token ID from the previous page). `owner` must be a lowercase address.
 */
export function readWalletHoldings(
  sql: SqlStorage,
  state: IndexState | null,
  owner: string,
  page: { limit: number; cursor?: string | null },
  market: { floor: PricePoint | null; bestOffer: PricePoint | null; sellSources: SellSource[] },
  issue: string | null,
  orderVenues = "1",
  /** Leave out names stored from OpenSea's copy (book.ts copiesShown). */
  hideCopies = false,
): WalletBookRead {
  const now = Math.floor(Date.now() / 1000);
  const limit = Math.min(Math.max(1, Math.trunc(page.limit)), WALLET_PAGE_MAX);
  const multi = state?.mode === "erc1155-events";
  const mine = multi
    ? "c.id IN (SELECT id FROM catalogue_holders WHERE owner=? AND balance!='0')"
    : "c.owner=?";
  const held = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM catalogue c WHERE c.active=1 AND ${mine}`, owner).one().n;
  const rows = sql.exec<{ id: string; name: string | null; balance: string | null; hub: string | null; os: string | null; sale: string | null }>(
    `SELECT c.id, ${hideCopies ? "CASE WHEN m.note='opensea' THEN NULL ELSE m.name END AS name" : "m.name"},
       ${multi ? "(SELECT balance FROM catalogue_holders WHERE id=c.id AND owner=?)" : "NULL"} AS balance,
       ${LISTING("native", orderVenues)} AS hub,
       ${LISTING("opensea", orderVenues)} AS os,
       (SELECT json_object('priceWei',price_wei,'currency',currency,'venue',venue,'timestamp',ts,'blockNumber',block,'transaction',tx)
          FROM activity WHERE token_id=c.id AND type='sale' AND price_wei IS NOT NULL ORDER BY block DESC, idx DESC LIMIT 1) AS sale
     FROM catalogue c LEFT JOIN token_meta m ON m.token_id=c.id
     WHERE c.active=1 AND ${mine}${page.cursor ? " AND c.k>?" : ""}
     ORDER BY c.k LIMIT ?`,
    ...(multi ? [owner] : []),
    owner, now,
    owner, now,
    owner,
    ...(page.cursor ? [idKey(page.cursor)] : []),
    limit + 1,
  ).toArray();
  const more = rows.length > limit;
  if (more) rows.pop();
  const listing = (json: string | null): WalletListing | null => {
    if (!json) return null;
    const l = JSON.parse(json) as Omit<WalletListing, "orderHash">;
    if (!l.mirrorSellerWei) delete l.mirrorSellerWei;
    return { ...l, orderHash: hashOf(l.id) };
  };
  const hubOffers = sql.exec<{ id: string; price_wei: string; currency: string; expires_at: number | null; payload: string | null }>(
    `SELECT id, price_wei, currency, expires_at, payload FROM orders
     WHERE source='native' AND side='bid' AND maker=? AND (expires_at IS NULL OR expires_at>?) AND ${orderVenues}
     ORDER BY taker_sort DESC LIMIT 50`,
    owner, now,
  ).toArray().map((r): WalletOffer => ({
    id: r.id, orderHash: hashOf(r.id), priceWei: r.price_wei, currency: r.currency, expiresAt: r.expires_at, scope: scopeOf(r.payload),
  }));
  return {
    held,
    holdings: rows.map((r) => ({
      tokenId: r.id,
      name: r.name,
      balance: r.balance,
      hubListing: listing(r.hub),
      openseaListing: listing(r.os),
      lastSale: r.sale ? (JSON.parse(r.sale) as WalletSale) : null,
    })),
    nextCursor: more ? rows.at(-1)!.id : null,
    hubOffers,
    openseaOffers: sql.exec<{ id: string; sellerWei: string | null; expiresAt: number | null }>(
      `SELECT id, CASE WHEN json_extract(payload,'$.priceKind')='offer'
         AND json_type(payload,'$.venueFeeWei')='text' THEN price_wei END AS sellerWei, expires_at AS expiresAt FROM orders
       WHERE source='opensea' AND side='bid' AND token_id IS NULL AND currency='WETH'
       AND maker=? AND (expires_at IS NULL OR expires_at>?) AND ${orderVenues} ORDER BY taker_sort DESC, id`, owner, now,
    ).toArray(),
    floor: market.floor,
    bestOffer: market.bestOffer,
    sellSources: market.sellSources,
    holdingsAtBlock: state?.tip.n ?? null,
    index: {
      mode: state?.mode ?? null,
      complete: state?.complete ?? false,
      indexedThrough: state?.tip.n ?? null,
      issue,
    },
    asOf: Date.now(),
  };
}
