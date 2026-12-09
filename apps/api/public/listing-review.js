import { siteChain } from "./chains.js";

/**
 * Venue-dependent wording shared by the marketplace pages and API reference.
 * @param {readonly string[]} [venues]
 */
export function operatorVenueCopy(venues = ["native"]) {
  const native = venues.includes("native");
  const openSea = venues.includes("opensea");
  const v2 = venues.includes("nftx-v2");
  const v4 = venues.includes("nftx-v4");
  const external = [openSea && "OpenSea", (v2 || v4) && "NFTX"].filter(Boolean).join(" and ");
  return { native, openSea, v2, v4, nftx: v2 || v4,
    externalFee: external ? `This marketplace adds no fee of its own to ${external} purchases; venue charges, creator payments and gas may still apply.` : "",
  };
}

export const closedOrderNotice = "This marketplace no longer takes listings or offers, and the orders below stay valid until they are cancelled or expire.";

export const SEAPORT = "0x0000000000000068f116a894984e2db1123eb395";
export const CONDUIT = "0x1e0049783f008a0085193e00003d00cd54003c71";
const CONDUIT_KEY = "0x0000007b02230091a7ed01230072f7006a004d60a8d4e71d599b8104250f0000";
const ZERO = "0x0000000000000000000000000000000000000000";
const ZERO_HASH = `0x${"0".repeat(64)}`;
const MAX_LIFETIME = 30 * 24 * 60 * 60;
export const BULK_LISTING_SECONDS = 7 * 86_400;
const field = (name, type) => ({ name, type });
const ITEM = [field("itemType", "uint8"), field("token", "address"), field("identifierOrCriteria", "uint256"), field("startAmount", "uint256"), field("endAmount", "uint256")];
export const ORDER_TYPES = {
  OrderComponents: [field("offerer", "address"), field("zone", "address"), field("offer", "OfferItem[]"), field("consideration", "ConsiderationItem[]"),
    field("orderType", "uint8"), field("startTime", "uint256"), field("endTime", "uint256"), field("zoneHash", "bytes32"), field("salt", "uint256"),
    field("conduitKey", "bytes32"), field("counter", "uint256")],
  OfferItem: ITEM,
  ConsiderationItem: [...ITEM, field("recipient", "address")],
};
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
// Only plain non-negative integers: decimal strings, or safe integers as numbers. Anything else is -1.
const UINT_LIMIT = 1n << 256n;
function num(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(value)) return -1n;
  const integer = BigInt(value);
  return integer < UINT_LIMIT ? integer : -1n;
}
const isAddress = (v) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
const MAX_FEE_BPS = 100n;
const MAX_ROYALTY_BPS = 1000n;

/** One reviewed line against what the visitor typed: same NFT and price, parts that add up, fee and royalty within bounds. */
function checkLine(line, want, index, fail) {
  if (!line || !same(line.collection, want.collection) || String(line.tokenId) !== String(want.tokenId) || num(line.priceWei) !== num(want.priceWei) || num(want.priceWei) <= 0n) fail(`review of NFT ${index + 1}`);
  const price = num(want.priceWei), seller = num(line.sellerWei), fee = num(line.feeWei ?? "0"), royalty = num(line.royaltyWei ?? "0");
  if (seller <= 0n || fee < 0n || royalty < 0n || seller + fee + royalty !== price) fail(`amounts of NFT ${index + 1}`);
  if (fee * 10000n > price * MAX_FEE_BPS) fail(`${ownVenueName()} fee of NFT ${index + 1}`);
  if (fee > 0n && line.feeRecipient !== undefined && (!isAddress(line.feeRecipient) || same(line.feeRecipient, ZERO))) fail(`fee recipient of NFT ${index + 1}`);
  if (royalty * 10000n > price * MAX_ROYALTY_BPS || (royalty > 0n && (!isAddress(line.royaltyRecipient) || same(line.royaltyRecipient, ZERO)))) fail(`creator line of NFT ${index + 1}`);
}

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function checkDomain(typedData, fail) {
  const d = typedData?.domain;
  if (!d || d.name !== "Seaport" || d.version !== "1.6" || num(d.chainId) !== BigInt(siteChain()) || !same(d.verifyingContract, SEAPORT)
    || Object.keys(d).some((k) => !["name", "version", "chainId", "verifyingContract"].includes(k))) fail("exchange");
  // The page adds the domain's type itself; a server-sent one could change what the wallet hashes.
  if (typedData.types && Object.hasOwn(typedData.types, "EIP712Domain")) fail("exchange");
}

// The expiry is the selected duration from a block read during the build.
// A batch reads a block per NFT. Allow five minutes for block/browser clock
// skew, and keep the original build window while the seller reads the review.
function validListingExpiry(end, duration, nowSeconds, { requestedAt = nowSeconds, receivedAt = nowSeconds } = {}) {
  return end > BigInt(nowSeconds) && end >= BigInt(requestedAt) + duration - 300n
    && end <= BigInt(receivedAt) + duration + 300n;
}

function checkOrder(leaf, line, want, owner, index, duration, fail) {
  if (!leaf || Array.isArray(leaf) || !Array.isArray(leaf.offer) || !Array.isArray(leaf.consideration)) fail(`order ${index + 1}`);
  const nft = leaf.offer[0];
  if (!same(leaf.offerer, owner) || !same(leaf.zone, ZERO) || num(leaf.orderType) !== 0n || !same(leaf.zoneHash, ZERO_HASH) || !same(leaf.conduitKey, CONDUIT_KEY)
    || leaf.offer.length !== 1 || !nft || num(nft.itemType) !== 2n || !same(nft.token, want.collection) || num(nft.identifierOrCriteria) !== num(want.tokenId)
    || num(nft.startAmount) !== 1n || num(nft.endAmount) !== 1n) fail(`NFT ${index + 1}`);
  if (!isAddress(nft.token) || num(nft.identifierOrCriteria) < 0n || num(leaf.salt) < 0n || num(leaf.counter) < 0n) fail(`NFT ${index + 1}`);
  const pay = leaf.consideration;
  if (!pay.length || pay.some((c) => !c || num(c.itemType) !== 0n || !same(c.token, ZERO) || num(c.identifierOrCriteria) !== 0n || num(c.startAmount) !== num(c.endAmount) || num(c.startAmount) <= 0n || !isAddress(c.recipient))) fail(`payment of NFT ${index + 1}`);
  if (pay.reduce((t, c) => t + num(c.startAmount), 0n) !== num(want.priceWei)) fail(`price of NFT ${index + 1}`);
  if (!same(pay[0].recipient, owner) || num(pay[0].startAmount) !== num(line.sellerWei)) fail(`your proceeds for NFT ${index + 1}`);
  const others = pay.slice(1).map((c) => [num(c.startAmount), String(c.recipient).toLowerCase()]);
  const expected = [...(num(line.feeWei) > 0n ? [num(line.feeWei)] : []), ...(num(line.royaltyWei) > 0n ? [num(line.royaltyWei)] : [])];
  if (others.length !== expected.length || others.some(([amount], i) => amount !== expected[i])) fail(`fee lines of NFT ${index + 1}`);
  if (num(line.feeWei) > 0n && line.feeRecipient !== undefined && !same(others[0][1], line.feeRecipient)) fail(`fee recipient of NFT ${index + 1}`);
  if (num(line.royaltyWei) > 0n && !same(others.at(-1)[1], line.royaltyRecipient)) fail(`creator line of NFT ${index + 1}`);
  // The builder backdates the start by one minute from its reference block.
  const end = num(leaf.endTime), start = num(leaf.startTime);
  if (start < 0n || end !== num(line.expiration) || end - start !== duration + 60n) fail(`dates of NFT ${index + 1}`);
}

function checkBulkLine(line, want, index, nowSeconds, buildWindow, fail) {
  checkLine(line, want, index, fail);
  if (!validListingExpiry(num(line.expiration), BigInt(BULK_LISTING_SECONDS), nowSeconds, buildWindow)) fail(`dates of NFT ${index + 1}`);
}

/** Before any approval: the review list is the selection, with sound amounts. */
export function checkBulkReview(prepared, input, nowSeconds = Math.floor(Date.now() / 1000), buildWindow = {}) {
  const fail = (why) => { throw new Error(`The listings to review did not match your selection (${why}).`); };
  const chosen = input?.listings ?? [];
  if (!Array.isArray(prepared?.listings) || prepared.listings.length !== chosen.length) fail("number of listings");
  chosen.forEach((want, index) => checkBulkLine(prepared.listings[index], want, index, nowSeconds, buildWindow, fail));
  return true;
}

/**
 * Check, in the browser, that the tree the server asks the wallet to sign is
 * exactly the visitor's selection: one leaf per chosen NFT, in order, at the
 * price typed, paying the seller what the review shows, and every other leaf
 * Seaport's empty order. Throws with the reason; the wallet is not asked.
 */
export function checkBulkTree(prepared, input, owner, nowSeconds = Math.floor(Date.now() / 1000), buildWindow = {}) {
  const fail = (why) => { throw new Error(`The listings to sign did not match your selection (${why}). Nothing was signed.`); };
  const { typedData, orders, listings } = prepared ?? {};
  const chosen = input?.listings ?? [];
  checkDomain(typedData, fail);
  if (typedData.primaryType !== "BulkOrder") fail("kind of signature");
  const treeType = typedData.types?.BulkOrder;
  const height = Array.isArray(treeType) && treeType.length === 1 && treeType[0].name === "tree" ? (/^OrderComponents((?:\[2\])+)$/.exec(treeType[0].type)?.[1].length ?? 0) / 3 : 0;
  // At most 100 listings, so at most height 7.
  if (height < 1 || height > 7) fail("tree shape");
  const { BulkOrder, ...rest } = typedData.types;
  if (!sameJson(rest, ORDER_TYPES)) fail("order fields");
  if (!chosen.length || chosen.length > 2 ** height) fail("tree size");
  if (!Array.isArray(orders) || orders.length !== chosen.length || !Array.isArray(listings) || listings.length !== chosen.length) fail("number of listings");
  const leaves = [];
  const walk = (node, depth) => {
    if (depth === 0) return void leaves.push(node);
    if (!Array.isArray(node) || node.length !== 2) fail("tree shape");
    walk(node[0], depth - 1); walk(node[1], depth - 1);
  };
  walk(typedData.message?.tree, height);
  leaves.forEach((leaf, index) => {
    if (index >= chosen.length) {
      const empty = leaf && typeof leaf === "object" && !Array.isArray(leaf) && same(leaf.offerer, ZERO) && same(leaf.zone, ZERO) && Array.isArray(leaf.offer) && !leaf.offer.length
        && Array.isArray(leaf.consideration) && !leaf.consideration.length && num(leaf.orderType) === 0n && num(leaf.startTime) === 0n
        && num(leaf.endTime) === 0n && same(leaf.zoneHash, ZERO_HASH) && num(leaf.salt) === 0n && same(leaf.conduitKey, ZERO_HASH) && num(leaf.counter) === 0n;
      if (!empty) fail(`extra order in slot ${index + 1}`);
      return;
    }
    const want = chosen[index];
    const line = listings[index];
    if (!sameJson(leaf, orders[index])) fail(`order ${index + 1} differs from the one submitted`);
    checkBulkLine(line, want, index, nowSeconds, buildWindow, fail);
    checkOrder(leaf, line, want, owner, index, BigInt(BULK_LISTING_SECONDS), fail);
  });
  return true;
}

/** An approval is only ever setApprovalForAll(OpenSea's conduit, true) on a collection being listed. */
export function checkBulkApproval(tx, input) {
  const data = `0xa22cb465${CONDUIT.slice(2).padStart(64, "0")}${"1".padStart(64, "0")}`;
  if (!tx || !input?.listings.some((l) => same(l.collection, tx.to)) || !same(tx.data, data) || ![undefined, 0, "0", "0x0"].includes(tx.value)) {
    throw new Error("The approval asked for is not the one this page expects. Nothing was sent.");
  }
  return true;
}

/** Match a single new listing to the form and the fee terms displayed by this host. */
export function checkListingPlan(plan, input, feePolicy, nowSeconds = Math.floor(Date.now() / 1000)) {
  const fail = why => { throw new Error(`The listing differs from your review (${why}). Refresh the page and review it again.`); };
  const { amounts, typedData } = plan ?? {};
  if (!isAddress(input?.collection) || !isAddress(input.seller) || num(input.tokenId) < 0n) fail("selection");
  if (plan?.route !== "seaport" || plan.exchange !== "Seaport 1.6" || typeof plan.walletEnabled !== "boolean" || !amounts) fail("exchange");
  const line = { ...amounts, collection: input.collection, tokenId: input.tokenId };
  if (num(amounts.royaltyWei) < 0n || (num(amounts.royaltyWei) === 0n && amounts.royaltyRecipient != null)) fail("creator royalty");
  checkLine(line, input, 0, fail);
  const bps = num(feePolicy ? feePolicy.feeBps : amounts.feeBps);
  if (bps < 0n || bps > MAX_FEE_BPS || num(amounts.feeBps) !== bps
    || num(amounts.feeWei) !== num(input.priceWei) * bps / 10000n
    || (num(amounts.feeWei) === 0n && amounts.feeRecipient != null)
    || (num(amounts.feeWei) > 0n && (!isAddress(amounts.feeRecipient) || same(amounts.feeRecipient, ZERO) || (feePolicy && !same(amounts.feeRecipient, feePolicy.feeRecipient))))) fail("marketplace fee");
  const duration = num(input.durationSeconds);
  if (duration <= 0n || duration > BigInt(MAX_LIFETIME) || !validListingExpiry(num(amounts.expiration), duration, nowSeconds)) fail("expiry");
  if (plan.approval) {
    checkBulkApproval(plan.approval, { listings: [input] });
    if (typedData) fail("approval");
    return;
  }
  checkDomain(typedData, fail);
  if (typedData.primaryType !== "OrderComponents" || !sameJson(typedData.types, ORDER_TYPES)) fail("signature fields");
  checkOrder(typedData.message, line, input, input.seller, 0, duration, fail);
}

/** The EIP712Domain type wallets expect alongside the message's types. */
export function withDomainType(typedData) {
  const fields = [["name", "string"], ["version", "string"], ["chainId", "uint256"], ["verifyingContract", "address"]]
    .filter(([name]) => typedData.domain?.[name] !== undefined).map(([name, type]) => ({ name, type }));
  // The domain's type is always the one worked out here, whatever the server's typed data carries.
  return { ...typedData, types: { ...typedData.types, EIP712Domain: fields } };
}

/** The site's own orders as a venue, as site-voice.js names them; kept here so this module loads with no import (the Vercel storefront serves it alone). */
function ownVenueName() {
  return typeof document !== "undefined" && document.body?.dataset?.operatorMarket !== undefined ? "Marketplace" : "Pando";
}

/** A warning is advisory until the maker explicitly accepts this reviewed price. */
export function marketWarning(amounts, side, format) {
  if (!amounts || num(amounts.priceWei) <= 0n) return "";
  const price = num(amounts.priceWei), floor = num(amounts.floorWei), bid = num(amounts.bestOfferWei);
  if (side === "bid" && floor > 0n && price * 100n > floor * 120n)
    return `Your bid is more than 20% above the collection floor of ${format(floor)}.`;
  if (side === "ask") {
    const reference = floor >= bid ? floor : bid;
    if (reference > 0n && price * 100n < reference * 80n)
      return `Your listing is more than 20% below the ${floor >= bid ? "collection floor" : "best collection offer"} of ${format(reference)}.`;
  }
  return "";
}

/** Invalidate the buttons in place while the visitor types. Keep focus and the insertion point. */
export function showEditedPrice(host, prefix, flow) {
  if (!flow.dirty) return;
  for (const previous of host.querySelectorAll("[data-reviewed-terms]")) previous.hidden = true;
  const selector = `[data-${prefix}-action]`;
  const button = [...host.querySelectorAll(selector)].find(el =>
    ["wrap", "approve", "sign", "confirm-price", "prepare"].includes(el.getAttribute(`data-${prefix}-action`)));
  if (button) {
    button.setAttribute(`data-${prefix}-action`, "prepare");
    button.hidden = false;
    button.textContent = prefix === "list" ? "Review listing again" : "Review offer again";
  }
  const status = host.querySelector(".purchase-status");
  if (status) status.textContent = flow.notice;
}
