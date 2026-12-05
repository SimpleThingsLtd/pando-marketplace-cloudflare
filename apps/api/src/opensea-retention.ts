// How long anything read from OpenSea's API may be kept, and how it is kept current.
//
// OpenSea's Platform Terms (section 7): API data that OpenSea deletes, suspends, withholds, modifies,
// disables, delists or otherwise removes must be deleted or modified "as soon as possible, and in any
// case within 24 hours". The rule here is stricter and simpler to check: nothing obtained from OpenSea's
// API is stored or served for more than OPENSEA_RETENTION_MS after OpenSea last confirmed it, and a known
// removal or change is acted on at once.
//
//   Removed or changed on a successful read: deleted or updated now (listings, collection details,
//     statistics, item names, traits and pictures).
//   Told it is gone (404 or 410, or a disabled flag): everything OpenSea-derived for that collection or
//     item is purged now, and logged.
//   Could not ask (a failed read, the venue switched off, the collection taken out of the settings): what
//     is stored stays until OPENSEA_RETENTION_MS after its last confirmation, then the book's own alarm
//     deletes it. Switching the venue off hides it at once (opensea-sharing.ts) and deletes nothing at
//     once, so switching it back on within that time loses nothing.
//
// Never touched: Hub orders (source native), NFTX rows, and anything read from the chain.

/** OpenSea's own limit. Nothing may outlive it. */
export const OPENSEA_REMOVAL_LIMIT_MS = 24 * 3_600_000;

/**
 * How long something read from OpenSea's API is kept after OpenSea last confirmed it. The one place to
 * change it. It must stay well under OPENSEA_REMOVAL_LIMIT_MS: the purge runs on an alarm (up to
 * OPENSEA_PURGE_EVERY_MS late) and a browser may keep a picture for OPENSEA_IMAGE_MAX_AGE_SECONDS.
 */
export const OPENSEA_RETENTION_MS = 12 * 3_600_000;

/** The longest the book's alarm waits between purge passes while it holds anything from OpenSea. */
export const OPENSEA_PURGE_EVERY_MS = 10 * 60_000;

/** How long a browser may keep a picture stored from OpenSea's copy (marketplace.ts serveImage). */
export const OPENSEA_IMAGE_MAX_AGE_SECONDS = 300;

/** Collection details (description, picture, supply) are read again at least this often. */
export const OPENSEA_DETAILS_EVERY_MS = 6 * 3_600_000;

/**
 * Items whose name, traits or picture came from OpenSea's copy are confirmed again at least this often,
 * by paging through OpenSea's list of the collection's NFTs. Shorter than the retention, so a round that
 * fails part-way has time to finish before anything it would have confirmed is deleted.
 */
export const OPENSEA_ITEMS_EVERY_MS = 8 * 3_600_000;

/** Pages of OpenSea's NFT list read per sync while a confirmation round is under way, and their size. */
export const OPENSEA_ITEM_PAGES_PER_SYNC = 1;
export const OPENSEA_ITEM_PAGE_SIZE = 200;

/** The longest anything from OpenSea can be held or shown, worst case: kept, purged late, and cached. */
export const OPENSEA_LONGEST_HOLD_MS = OPENSEA_RETENTION_MS + OPENSEA_PURGE_EVERY_MS + OPENSEA_IMAGE_MAX_AGE_SECONDS * 1000;

if (OPENSEA_LONGEST_HOLD_MS >= OPENSEA_REMOVAL_LIMIT_MS) {
  throw new Error("OPENSEA_RETENTION_MS leaves no room under OpenSea's 24-hour limit.");
}

/** Why a purge happened, as the purge log shows it. */
export const PURGE_REASONS = {
  expired: "Not confirmed by OpenSea within 12 hours",
  gone: "OpenSea answered that it no longer exists",
  disabled: "OpenSea marks it disabled",
  absent: "No longer in OpenSea's list of the collection's items",
  changed: "OpenSea changed it",
  byHand: "Removed by the operator",
} as const;
export type PurgeReason = keyof typeof PURGE_REASONS;

/** One line of a purge log: what was removed, when, and why. */
export interface PurgeEntry {
  at: number;
  collection: string;
  scope: "collection" | "item" | "expired";
  tokenId: string | null;
  reason: PurgeReason;
  /** What was removed, counted. */
  removed: Record<string, number>;
}

/** An OpenSea answer that says the thing asked for does not exist. */
export class OpenSeaGone extends Error {
  override name = "OpenSeaGone";
  readonly status: number;
  constructor(status: number, what: string) {
    super(`OpenSea ${what}: ${status}`);
    this.status = status;
  }
}
