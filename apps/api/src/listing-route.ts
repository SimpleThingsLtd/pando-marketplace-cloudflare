import { usesOrderBooks } from "../public/chains.js";
import { CRYPTOPUNKS, SYZYGY, type CollectionRecord } from "./collections.ts";

/**
 * Reviewed ERC-721 collections on an order-book chain (Ethereum, or the Sepolia test network:
 * public/chains.js), which Seaport can settle. Punks are not ERC-721.
 */
type ListingCollection = Pick<CollectionRecord, "address" | "chainId" | "standard" | "status">;
export const purchasable = (record: ListingCollection) =>
  record.status === "verified" && usesOrderBooks(record.chainId) && record.standard === "erc721" && record.address.toLowerCase() !== CRYPTOPUNKS;

/**
 * Collections whose transfer validator refuses Seaport and OpenSea's conduit.
 * Their only allowed operators are Limit Break's Payment Processors, which
 * are compromised, so the Hub offers them no listings, offers or sales.
 */
export const SEAPORT_REFUSED = new Set<string>([SYZYGY]);

/** Which exchange a Hub listing on this collection uses, or null where listing is not offered. */
export function listingRoute(record: ListingCollection): "seaport" | null {
  if (!purchasable(record)) return null;
  return SEAPORT_REFUSED.has(record.address.toLowerCase()) ? null : "seaport";
}
