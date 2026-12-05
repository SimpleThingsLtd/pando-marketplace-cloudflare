import { nftxV4OnChain, usesOrderBooks } from "./chains.js";
import { nftxRoutesFor } from "./nftx-routes.js";

// Shared by collection pages, the registry API and the browser. Inventory
// discovery does not establish that a collection has a verified purchase route.
const SPACE_POGGERS = "0x4a8b01e437c65fa8612e8b699266c0e0a98ff65c";
const CRYPTOPUNKS = "0xb47e3cd837ddf8e4c57f05d70ab865de6e193bbb";

/** @param {number} chainId @param {string} address */
export function hasRowThumbnails(chainId, address) {
  return chainId === 1 && address.toLowerCase() === SPACE_POGGERS;
}

/** @param {{chainId?: number, address?: string, standard?: string, status?: string, media?: boolean, forceTesting?: boolean, venues?: string[], operatorFee?: { feeBps: number, feeRecipient: string }}} collection */
export function collectionCapabilities(collection = {}) {
  const address = String(collection.address ?? "").toLowerCase();
  const reviewed = collection.status !== undefined ? collection.status === "verified" : collection.media === true;
  const force = collection.forceTesting === true;
  // Sepolia's NFTX V4 is priced from the chain (nftxV4OnChain); it has no V2.
  const onChain = nftxV4OnChain(collection.chainId);
  const poolImpact = (collection.chainId === 1 || onChain) && reviewed
    && (onChain ? !collection.venues || collection.venues.includes("nftx-v4")
      : !collection.venues || collection.venues.includes("nftx-v2") || collection.venues.includes("nftx-v4"))
    && /^0x[0-9a-f]{40}$/.test(address) && !/^0x0{40}$/.test(address)
    && (force || (collection.standard === "erc721" && address !== CRYPTOPUNKS));
  const reason = collection.operatorFee ? "Checkout requires a fresh quote on a supported route."
    : !reviewed ? "This collection has not been reviewed. Purchase and fee previews are unavailable."
    : collection.chainId !== 1 && !onChain ? "Purchase and fee routes have not been verified on this chain."
    : collection.standard === "punks" || address === CRYPTOPUNKS
      ? "CryptoPunks use their original market contract. Purchases and fee previews are not available yet."
      : "Purchase and fee routes have not been verified for this collection yet.";
  return {
    chainId: collection.chainId ?? null,
    collection: address,
    cart: true,
    feePreview: false,
    feePoolIds: /** @type {string[]} */ ([]),
    poolImpact,
    forceTesting: force,
    walletPurchases: Boolean(collection.operatorFee && reviewed && collection.standard === "erc721" && usesOrderBooks(collection.chainId)),
    // Only reviewed NFTX routes can join the ordinary purchase queue.
    // On a chain whose NFTX V4 pools are priced from the chain (Sepolia), the one V4 route is
    // checked at each quote instead of against a rehearsal record (apps/api/src/nftx-v4-onchain.ts).
    nftxPurchasePoolIds: reviewed && collection.standard === "erc721" && onChain
      ? (!collection.venues || collection.venues.includes("nftx-v4") ? ["v4"] : [])
      : reviewed && collection.standard === "erc721"
      ? nftxRoutesFor(collection.chainId, address, "buy")
        .filter(route => !collection.venues || collection.venues.includes("nftx-" + route.version))
        .map(route => route.poolId) : [],
    hubFeeBps: collection.operatorFee?.feeBps ?? 0,
    openSeaHubFeeBps: 0,
    feeRecipient: collection.operatorFee?.feeRecipient ?? null,
    reason,
    poolImpactNote: poolImpact
      ? "Basket estimates are read-only. A purchase needs a fresh check of the selected NFTs."
      : "Pool basket estimates are not available for this collection. Pool selections are excluded from the subtotal.",
  };
}

/** Read-only estimates do not establish that a collection has a purchase route. */
export function supportsPoolImpact(capabilities, poolId) {
  return capabilities?.poolImpact === true
    && (capabilities.chainId === 1 || (poolId === "v4" && nftxV4OnChain(capabilities.chainId)))
    && typeof capabilities.collection === "string" && /^0x[0-9a-f]{40}$/.test(capabilities.collection)
    && !/^0x0{40}$/.test(capabilities.collection)
    && (capabilities.forceTesting === true || capabilities.collection !== CRYPTOPUNKS)
    && (poolId === "v4" || typeof poolId === "string" && /^v2-(0|[1-9][0-9]{0,5})$/.test(poolId));
}

/** Only pool inventory on a rehearsed purchase route can enter checkout. */
export function supportsNftxPurchase(capabilities, item) {
  return item?.source === "nftx" && capabilities?.nftxPurchasePoolIds?.includes(item.poolId);
}

/** Listings and reviewed pool routes enter the ordinary purchase queue. */
export function checkoutQueueable(capabilities, item) {
  return item.source === "opensea" || item.source === "native" || supportsNftxPurchase(capabilities, item);
}

/** Operator markets send unsupported denominations and unreviewed pool routes to the venue. */
export function venueCheckoutOnly(capabilities, item) {
  return (item.source === "opensea" && (item.currency !== "ETH" || item.variablePrice)) ||
    (item.source === "nftx" && !supportsNftxPurchase(capabilities, item));
}
