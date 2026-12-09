import type { Source } from "@hub/shared";

export const CRYPTOPUNKS = "0xb47e3cd837ddf8e4c57f05d70ab865de6e193bbb";
export const SYZYGY = "0xeee6674eee16d03e6e3e69b4eba866d98b881a23";

/**
 * How a collection's tokens are read.
 *   erc721 / erc1155: the usual `tokenURI` / `uri` call.
 *   punks: the original CryptoPunks contract, which predates ERC-721. It has
 *     no token URI; its art is read from the CryptoPunks data contract.
 */
export type Standard = "erc721" | "erc1155" | "punks";

/**
 * verified: chosen by us. Images are shown.
 * unverified: added by someone else and not yet reviewed. Listed, no images.
 * hidden: kept out of lists.
 */
export type Status = "verified" | "unverified" | "hidden";

/** pinned: named in this file. volume: taken from a volume ranking. submitted: added by a user. */
export type Origin = "pinned" | "volume" | "submitted";

export interface PricePoint {
  /** What the taker pays (ask) or receives (bid), fee included. */
  takerWei: string;
  /** The maker's price before the fee. */
  priceWei: string;
  source: Source;
  tokenId: string | null;
  id?: string;
  currency?: string;
  expiresAt?: number | null;
  priceKind?: "estimate" | "offer";
  venueVersion?: "v2" | "v4";
  grossPriceWei?: string;
  venueFeeWei?: string;
  quoteAsOf?: number;
  quoteBlock?: number;
  poolId?: string;
}

/** One collection as the registry holds it. */
export interface CollectionRecord {
  /** `${chainId}:${address}` */
  key: string;
  chainId: number;
  address: string;
  /** Unique, URL-safe. */
  slug: string;
  name: string;
  description: string | null;
  standard: Standard;
  status: Status;
  /** Set on page boot when FORCE_TESTING is on. Not stored in the registry. */
  forceTesting?: boolean;
  origin: Origin;
  openseaSlug: string | null;
  /** Where the collection's own logo was found. It is copied into storage once. */
  imageSource: string | null;
  /** When OpenSea last confirmed the description, picture address and supply (opensea-retention.ts). Absent before it was recorded. */
  detailsAt?: number | null;
  totalSupply: number | null;
  owners: number | null;
  /** ETH, from OpenSea's statistics. */
  volume7d: number | null;
  volumeAll: number | null;
  statsAt: number | null;
  /** From this hub's own book. */
  floor: PricePoint | null;
  bestBid: PricePoint | null;
  /** Comparison candidates. Deployed records predate these fields. */
  openSeaFloor?: PricePoint | null;
  otherFloor?: PricePoint | null;
  /** The best collection offer and the listing count without OpenSea, for a public API that leaves OpenSea out (opensea-sharing.ts). */
  otherBestBid?: PricePoint | null;
  otherListed?: number;
  listed: number;
  sources: Source[];
  bookSeq: number;
  bookAt: number | null;
  /** The number of the book's report these book fields came from (book.ts reportSummary). Absent before the first numbered one. */
  reportRev?: number;
  addedAt: number;
}

/** Show current comparable book prices alongside a listing or bid before a wallet is asked. */
export function marketReferences(record: CollectionRecord, showOpenSea: boolean) {
  const wei = (point: PricePoint | null) => point && (!point.expiresAt || point.expiresAt > Date.now() / 1000)
    && (!point.currency || ["ETH", "WETH", "SepoliaETH", "Sepolia WETH"].includes(point.currency)) ? point.takerWei : null;
  const point = (best: PricePoint | null, other: PricePoint | null | undefined) => showOpenSea ? best : other !== undefined ? other : best?.source === "opensea" ? null : best;
  return { floorWei: wei(point(record.floor, record.otherFloor)), bestOfferWei: wei(point(record.bestBid, record.otherBestBid)) };
}

/** What a caller supplies to add a collection. The registry fills in the rest. */
export type NewCollection = Pick<CollectionRecord, "chainId" | "address" | "name" | "standard" | "status" | "origin"> &
  Partial<Pick<CollectionRecord, "slug" | "description" | "openseaSlug" | "imageSource" | "totalSupply">>;

/** What a book reports about itself after each sync. */
export type BookSummary = Pick<CollectionRecord, "floor" | "bestBid" | "openSeaFloor" | "otherFloor" | "otherBestBid" | "otherListed" | "listed" | "sources" | "bookSeq" | "bookAt" | "reportRev">;
/**
 * What the registry says to a book's report: taken; not taken because the registry has no such collection;
 * or not taken because it holds a report numbered `heldRev`, which is higher (registry.ts report).
 */
export type ReportAnswer = { accepted: true } | { accepted: false; reason: "unknown" } | { accepted: false; reason: "older"; heldRev: number };
export type MarketStats = Pick<CollectionRecord, "owners" | "volume7d" | "volumeAll" | "totalSupply" | "statsAt">;

/** What a book needs to know to keep itself in sync. */
export interface SyncConfig {
  chainId: number;
  collection: string;
  openseaSlug: string | null;
  standard: Standard;
  imageSource: string | null;
  /** Images are fetched and served only when this is true. */
  media: boolean;
}

export function syncConfigOf(record: CollectionRecord): SyncConfig {
  return {
    chainId: record.chainId,
    collection: record.address,
    openseaSlug: record.openseaSlug,
    standard: record.standard,
    imageSource: record.imageSource,
    media: record.status === "verified",
  };
}

const ETHEREUM = 1;

/**
 * Collections that are always present. The OpenSea slug here is a starting
 * point: seeding asks OpenSea which collection the contract belongs to and
 * uses its answer when it gives one.
 */
export const PINNED: NewCollection[] = [
  {
    chainId: ETHEREUM,
    address: CRYPTOPUNKS,
    name: "CryptoPunks",
    openseaSlug: "cryptopunks",
    standard: "punks",
    status: "verified",
    origin: "pinned",
  },
  {
    chainId: ETHEREUM,
    // The ERC-721 wrapper. The 2017 MoonCatRescue contract predates the standard.
    address: "0xc3f733ca98e0dad0386979eb96fb1722a1a05e69",
    name: "Acclimated MoonCats",
    openseaSlug: "acclimatedmooncats",
    standard: "erc721",
    status: "verified",
    origin: "pinned",
  },
  {
    chainId: ETHEREUM,
    address: "0xbad6186e92002e312078b5a1dafd5ddf63d3f731",
    name: "Anonymice",
    openseaSlug: "anonymice",
    standard: "erc721",
    status: "verified",
    origin: "pinned",
  },
  {
    chainId: ETHEREUM,
    address: "0x4a8b01e437c65fa8612e8b699266c0e0a98ff65c",
    name: "Space Poggers",
    openseaSlug: "spacepoggers",
    standard: "erc721",
    status: "verified",
    origin: "pinned",
  },
  {
    chainId: ETHEREUM,
    address: "0x5af0d9827e0c53e4799bb226655a1de152a425a5",
    name: "Milady Maker",
    openseaSlug: "milady",
    standard: "erc721",
    status: "verified",
    origin: "pinned",
  },
  {
    chainId: ETHEREUM,
    // Read on chain 17 Nov 2026: "BASTARD GAN PUNKS V2" (BGANPUNKV2), ERC-721, 11,305 minted.
    address: "0x31385d3520bced94f77aae104b406994d8f2168c",
    name: "Bastard Gan Punks V2",
    openseaSlug: "bastard-gan-punks-v2",
    standard: "erc721",
    status: "verified",
    origin: "pinned",
  },
  {
    chainId: ETHEREUM,
    address: SYZYGY,
    name: "Syzygy Bodies",
    openseaSlug: "project-syzygy",
    standard: "erc721",
    status: "verified",
    origin: "pinned",
  },
];

/**
 * Contracts that hold many unrelated collections. A book is keyed by contract,
 * so these cannot be added until books can be keyed by something narrower.
 */
export const SHARED_CONTRACTS = new Set([
  "0x495f947276749ce646f68ac8c248420045cb7b5e", // OpenSea shared storefront
  "0x059edd72cd353df5106d2b9cc5ab83a52287ac3a", // Art Blocks v0
  "0xa7d8d9ef8d8ce8992df33d8b8cf4aebabd5bd270", // Art Blocks v1
  "0x99a9b7c1116f9ceeb1652de04d5969cce509b069", // Art Blocks v3
]);

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}
