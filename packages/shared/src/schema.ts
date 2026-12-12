import { isBulkOrderSignature } from "./seaport.ts";
import { z } from "zod";

/** Lower-cased 20-byte hex address. */
export const Address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "expected a 20-byte hex address")
  .transform((s) => s.toLowerCase() as `0x${string}`);

/** Unsigned integer in base units (wei), as a decimal string. */
export const WeiString = z.string().regex(/^\d{1,78}$/, "expected a decimal integer string");

export const HexString = z
  .string()
  .regex(/^0x[0-9a-fA-F]*$/, "expected a hex string")
  .transform((s) => s as `0x${string}`);

/**
 * Where an order lives. `native` is this hub's own Seaport book. `punks` is
 * the market built into the 2017 CryptoPunks contract.
 */
export const Source = z.enum(["native", "opensea", "nftx", "punks"]);
export type Source = z.infer<typeof Source>;

/** `ask` sells an NFT, `bid` buys one. */
export const Side = z.enum(["ask", "bid"]);
export type Side = z.infer<typeof Side>;

export const Order = z.object({
  /** `${source}:${orderHash}` for signed orders, `nftx:<pool>:ask` and `nftx:<pool>:bid` for pool quotes. */
  id: z.string().min(3).max(200),
  source: Source,
  side: Side,
  /** `null` means any token in the collection (collection bids, pool quotes). */
  tokenId: z.string().regex(/^\d{1,78}$/).nullable(),
  /** The maker's price before this hub's fee. */
  priceWei: WeiString,
  currency: z.string().min(1).max(64),
  maker: Address.nullable(),
  /** Unix seconds. */
  expiresAt: z.number().int().positive().nullable(),
  /** Unix milliseconds: when the source says this happened. */
  sourceTs: z.number().int().nonnegative(),
  /** Signed order data for native orders, kept so a taker can fill it. */
  payload: z.unknown().optional(),
});
export type Order = z.infer<typeof Order>;

export const RemoveReason = z.enum(["cancelled", "filled", "expired", "invalid"]);
export type RemoveReason = z.infer<typeof RemoveReason>;

export const HubEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("order.upsert"), order: Order }),
  z.object({
    type: z.literal("order.remove"),
    id: z.string().min(3).max(200),
    reason: RemoveReason,
    sourceTs: z.number().int().nonnegative(),
  }),
]);
export type HubEvent = z.infer<typeof HubEvent>;

/** What a listener posts to the hub. */
export const IngestBatch = z.object({
  chainId: z.number().int().positive(),
  collection: Address,
  /** Unix milliseconds: when the listener sent this batch. */
  sentAt: z.number().int().nonnegative(),
  events: z.array(HubEvent).min(1).max(500),
});
export type IngestBatch = z.infer<typeof IngestBatch>;

export const DepthLevel = z.object({
  id: z.string(),
  source: Source,
  tokenId: z.string().nullable(),
  /** The maker's price. */
  priceWei: WeiString,
  /** This hub's fee on the trade. */
  feeWei: WeiString,
  /** Native ask's signed marketplace recipient. Null for a signed zero fee. */
  feeRecipient: z.string().nullable().optional(),
  /** What the taker pays (asks) or receives (bids) once the fee is applied. */
  takerWei: WeiString,
  currency: z.string(),
  expiresAt: z.number().nullable(),
  /** Where the token's image is served, on reads that add it. */
  image: z.string().nullable().optional(),
  /** Who made the order: a listing's seller, an offer's bidder. Absent for pool prices. */
  maker: z.string().nullable().optional(),
  /** Read-only NFTX sell estimates and polled collection offers. */
  priceKind: z.enum(["estimate", "offer"]).optional(),
  /** Venue observation of changing Seaport consideration. */
  variablePrice: z.literal(true).optional(),
  venueVersion: z.enum(["v2", "v4"]).optional(),
  remainingQuantity: z.number().int().positive().optional(),
  grossPriceWei: WeiString.optional(),
  venueFeeWei: WeiString.optional(),
  /** A Hub listing's signed creator line and the seller's proceeds (its Hub fee is feeWei). */
  royaltyWei: WeiString.optional(),
  royaltyRecipient: z.string().nullable().optional(),
  sellerWei: WeiString.optional(),
  quoteAsOf: z.number().int().nonnegative().optional(),
  /** NFTX pool asks: the pool (`v4`, `v2-<vault>`) and the block its one-NFT quote was read at, when known. */
  poolId: z.string().optional(),
  quoteBlock: z.number().int().nonnegative().optional(),
  /**
   * What a Hub offer is for: every NFT in the collection, or only the NFTs
   * with one trait ("tokens"). A trait offer is never the collection's best offer.
   */
  scope: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("collection") }),
    z.object({ kind: z.literal("token"), tokenId: z.string() }),
    z.object({ kind: z.literal("tokens"), traitType: z.string(), traitValue: z.string(), count: z.number().int().positive() }),
  ]).optional(),
});
export type DepthLevel = z.infer<typeof DepthLevel>;

const SideCounts = z.object({ asks: z.number().int(), bids: z.number().int() });
export const SellSource = z.object({
  venue: z.enum(["opensea", "nftx-v2", "nftx-v4"]),
  status: z.enum(["pending", "ok", "unavailable", "stale"]),
  asOf: z.number().int().nonnegative(),
  message: z.string().optional(),
});
export type SellSource = z.infer<typeof SellSource>;

export const Depth = z.object({
  chainId: z.number().int(),
  collection: z.string(),
  /** Increases by one for every applied batch. */
  seq: z.number().int(),
  /** Unix milliseconds. */
  asOf: z.number().int(),
  feeBps: z.number().int(),
  /**
   * The best listing for each token, cheapest first. A token listed several
   * times appears once, at its lowest price. A pool price, which is for any
   * token, is its own entry.
   */
  asks: z.array(DepthLevel),
  bids: z.array(DepthLevel),
  /** How many different tokens have a listing, plus one for each pool price. */
  listed: z.number().int(),
  /** Operator book's distinct listed and pooled token IDs at the indicated inventory read. */
  observedInventory: z.object({ tokens: z.number().int().nonnegative(), asOf: z.number().int().nonnegative() }).optional(),
  /** Native order availability in the operator's book. Coverage counts refer to the last pass over live and suspended orders. */
  nativeOrderHealth: z.object({
    asOf: z.number().int().nonnegative().nullable(),
    validUntil: z.number().int().nonnegative().nullable(),
    asks: z.enum(["empty", "pending", "checked", "partial", "stale"]),
    bids: z.enum(["empty", "pending", "checked", "partial", "stale"]),
    coverage: z.object({
      asks: z.object({ checked: z.number().int().nonnegative(), total: z.number().int().nonnegative() }),
      bids: z.object({ checked: z.number().int().nonnegative(), total: z.number().int().nonnegative() }),
    }).nullable(),
  }).optional(),
  best: z.object({
    ask: DepthLevel.nullable(), bid: DepthLevel.nullable(),
    /** Highest net ETH/WETH proceeds for a collection-wide offer or pool. */
    collectionBid: DepthLevel.nullable().optional(),
    openSeaCollectionBid: DepthLevel.nullable().optional(),
  }),
  sellSources: z.array(SellSource).optional(),
  openSeaListings: z.object({
    status: z.enum(["ok", "unavailable", "stale"]),
    /** Unix milliseconds of the successful read, or of the failed attempt when unavailable. */
    asOf: z.number().int().nonnegative(),
    validUntil: z.number().int().positive().optional(),
    /** Operator marketplace's OpenSea asks window. Absent for older reads. */
    nextCursor: z.string().min(1).max(2048).nullable().optional(),
    floor: DepthLevel.nullable(),
  }).optional(),
  /** Orders held, by source. Several orders can be for one token. */
  counts: z.object({ native: SideCounts, opensea: SideCounts, nftx: SideCounts, punks: SideCounts }),
});
export type Depth = z.infer<typeof Depth>;

/** Messages the order book pushes over its WebSocket. */
export const BookMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("snapshot"), depth: Depth }),
  z.object({
    type: z.literal("delta"),
    seq: z.number().int(),
    /** Unix milliseconds: when the book applied the batch. */
    bookTs: z.number().int(),
    /** Unix milliseconds: when the listener sent the batch. */
    sentAt: z.number().int(),
    events: z.array(HubEvent),
    healthOrderIds: z.array(z.string()).optional(),
    listingWindowChanged: z.boolean().optional(),
    depth: Depth,
  }),
]);
export type BookMessage = z.infer<typeof BookMessage>;

const Uint = z.string().regex(/^\d{1,78}$/, "expected a decimal integer string");
const Bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "expected 32 bytes of hex");
const RawAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected a 20-byte hex address");

const SeaportItem = z.object({
  itemType: z.number().int().min(0).max(5),
  token: RawAddress,
  identifierOrCriteria: Uint,
  startAmount: Uint,
  endAmount: Uint,
});

/** Seaport order components as they travel over JSON: every uint256 a decimal string. */
export const OrderComponentsSchema = z.object({
  offerer: RawAddress,
  zone: RawAddress,
  offer: z.array(SeaportItem).min(1).max(8),
  consideration: z.array(SeaportItem.extend({ recipient: RawAddress })).min(1).max(8),
  orderType: z.number().int().min(0).max(3),
  startTime: Uint,
  endTime: Uint,
  zoneHash: Bytes32,
  salt: Uint,
  conduitKey: Bytes32,
  counter: Uint,
});

/** A native listing as a seller submits it: the order and their signature over it. */
export const SignedListing = z.object({
  order: OrderComponentsSchema,
  signature: z.string().refine((s) => /^0x(?:[0-9a-fA-F]{128}|[0-9a-fA-F]{130})$/.test(s) || isBulkOrderSignature(s), "expected a Seaport signature"),
});
export type SignedListing = z.infer<typeof SignedListing>;
