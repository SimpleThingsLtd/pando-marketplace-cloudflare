const venue = "https://nftx.io/";

/** NFTX includes individually listed tokens in the V4 custody total. */
export function floorInventoryCount(pool) {
  const count = pool.inventoryCount;
  const listed = pool.version === "v4" ? pool.publicListingCount ?? 0 : 0;
  return Number.isSafeInteger(count) && count >= 0 && Number.isSafeInteger(listed) && listed >= 0 && listed <= count ? count - listed : null;
}

/** The venue's own collection slug. OpenSea and the marketplace have separate slugs. */
export function validNftxSlug(slug) {
  return typeof slug === "string" && slug.length <= 160 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug);
}

/** NFTX's collection or token page. Never accept an upstream link or redirect target.
 * @param {string|null|undefined} [slug]
 * @param {string} [tokenId]
 * @param {number} [chainId]
 */
export function nftxV4VenueUrl(slug, tokenId, chainId = 1) {
  const network = chainId === 1 ? "ethereum" : chainId === 57073 ? "ink" : null;
  if (!network || !validNftxSlug(slug)) return venue;
  const collection = venue + network + "/collections/" + slug;
  return typeof tokenId === "string" && /^(0|[1-9][0-9]{0,77})$/.test(tokenId) ? collection + "/" + tokenId : collection;
}

/** Venue-observed terms, with no assumed ETH equivalent or wallet spending limit. */
export function nftxListingTerms(listing) {
  const parts = [listing.format === "DUTCH" ? "Dutch listing" : "Liquid listing"];
  const { floorMultiple, liveFloorMultiple, price } = listing;
  if (liveFloorMultiple !== null && liveFloorMultiple !== undefined) {
    parts.push(`observed at ${liveFloorMultiple / 100}× floor`);
  } else if (floorMultiple !== null && floorMultiple !== undefined) {
    parts.push(`listed at ${floorMultiple / 100}× floor`);
  }
  if (price) parts.push(`venue amount ${price.amount} in raw units of ${price.currency}`);
  if (parts.length === 1) parts.push("price on NFTX");
  return parts.join(" · ");
}
