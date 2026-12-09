// One Seaport 1.6 `fulfillAvailableAdvancedOrders` call for a cart's OpenSea
// and Hub listings.
//
// Fresh quotes and fulfilment data are fetched for every listing first. Zero
// Hub fee is added to OpenSea-sourced listings; Hub listings carry their
// signed consideration lines unchanged (seller, Hub fee, optional creator
// royalty). If OpenSea refuses fulfilment data for a listing, that listing is
// left out with the reason, never guessed.
//
// `fulfillAvailableAdvancedOrders` buys every chosen listing that is still
// available up to `maximumFulfilled` and refunds unspent ETH for a listing
// that was cancelled or filled meanwhile. A listing whose NFT moved, whose
// approval was revoked or whose seller's counter changed reverts the whole call
// (seen on mainnet state in the review of PR #36).

import { etherLogReader } from "./ether-logs.ts";
import { shownCurrency } from "../public/chains.js";
import { chainHasVenue } from "../public/chains.js";
import {
  buildSeaportCartCall,
  fulfillmentToCartOrder,
  nativeOrderToCartOrder,
  OPENSEA_CONDUIT_ADDRESS,
  OPENSEA_CONDUIT_KEY,
  SEAPORT_ADDRESS,
  seaportAbi,
  UnsupportedFulfillment,
  type SeaportCartOrder,
} from "@hub/shared";
import {
  type Address,
  decodeFunctionResult,
  encodeFunctionData,
  type Hex,
  parseAbi,
  toHex,
  zeroAddress,
  zeroHash,
} from "viem";
import type { CollectionRecord } from "./collections.ts";
import type { Env } from "./env.ts";
import {
  approvedForToken,
  checkListingRoyalty,
  ListingError,
  listingRoute,
  listingSplit,
  listingWallet,
  purchasable,
  SEAPORT_REFUSED,
  SEAPORT_REFUSED_REASON,
  storedListing,
} from "./listings.ts";
import { fateMessage, settleHubOrderById } from "./order-health.ts";
import {
  PurchaseInvalidRequest,
  PurchaseSimulationFailed,
  PurchaseUnavailable,
  rpcClient,
  type PurchaseTransaction,
  seaportQuoteExpiry,
} from "./purchases.ts";
import { signedRoyaltyOf } from "./royalties.ts";
import { checkAtomicOpenSeaFill, checkOpenSeaOrderHash } from "./purchases-opensea.ts";
import { fetchListingFulfillment, SourceNotConfigured } from "./sources/opensea.ts";

export const MAX_SEAPORT_CART_LISTINGS = 20;

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const TRANSFER_SINGLE = "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62";
const TRANSFER_BATCH = "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb";

const erc721Abi = parseAbi([
  "function ownerOf(uint256) view returns(address)",
  "function isApprovedForAll(address,address) view returns(bool)",
  "function getApproved(uint256) view returns(address)",
]);

const lower = (value: string) => value.toLowerCase();
const fromTopic = (topic: string | undefined) => (topic && topic.length === 66 ? `0x${topic.slice(26)}`.toLowerCase() : "");

export interface SeaportCartListingRequest {
  maxValueWei?: string;
  source: "opensea" | "native";
  tokenId: string;
  orderHash: string;
}

export interface SeaportCartIncludedItem {
  source: "opensea" | "native";
  tokenId: string;
  orderHash: string;
  priceWei: string;
  listingSplit: ReturnType<typeof listingSplit> | null;
}

export interface SeaportCartSkippedItem {
  source: "opensea" | "native";
  tokenId: string;
  orderHash: string;
  reason: string;
}

export interface SeaportCartQuote {
  transaction: PurchaseTransaction;
  quotedValueWei: string;
  maximumValueWei: string;
  expiresAt: number;
  simulation: {
    blockNumber: string;
    ok: true;
    filledCount: number;
    skippedCount: number;
    refundedWei: string;
  };
  /** Added by the Hub at checkout: always 0. Hub listing fees live inside each signed price; OpenSea fills carry zero Hub fee. */
  feeWei: "0";
  label: string;
  maximumFulfilled: number;
  included: SeaportCartIncludedItem[];
  skipped: SeaportCartSkippedItem[];
}

export interface SimulatedLog {
  address: string;
  topics: Hex[];
  data: Hex;
}

export interface SimulatedCallResult {
  status: string;
  returnData?: Hex;
  logs?: SimulatedLog[];
  gasUsed?: Hex;
  error?: { message?: string; data?: Hex };
}

export interface VerifiedSeaportCartSimulation {
  filled: SeaportCartOrder[];
  skipped: SeaportCartOrder[];
  availableOrders: boolean[];
  valueSentWei: bigint;
  netSpentWei: bigint;
  refundedWei: bigint;
  gasUsed: bigint | null;
}

/** Extracts an address returned by an in-block `ownerOf(uint256)` call, or null. */
export function ownerFromSimulatedCall(call: SimulatedCallResult | undefined): Address | null {
  if (call?.status !== "0x1" || !call.returnData || call.returnData.length !== 66) return null;
  return `0x${call.returnData.slice(26)}`.toLowerCase() as Address;
}

/**
 * Verifies a simulated `fulfillAvailableAdvancedOrders` call:
 * 1. Decodes `availableOrders` from the return data and requires at least one fill.
 * 2. Requires every NFT Seaport marks as filled to transfer to `buyer` AND be
 *    held by `buyer` according to the post-call `ownerOf` check.
 * 3. Requires every NFT Seaport marks as unavailable (`false`) NOT to transfer
 *    to `buyer`.
 * 4. Requires zero unexpected ERC-20 / ERC-721 / ERC-1155 outflows from `buyer`.
 * 5. Requires `traceTransfers` ETH logs and checks to the exact wei:
 *    - `buyer` sent exactly `valueSentWei` to Seaport (and nothing elsewhere),
 *    - Seaport retained 0 wei,
 *    - each consideration recipient of the filled orders received its exact
 *      summed amount (and no unapproved address was paid),
 *    - `buyer` received the exact refund `valueSentWei - sum(filled prices)`,
 *    - net ETH spent by `buyer` equals `sum(filled prices)` exactly.
 */
export function verifySeaportCartSimulation(input: {
  orders: readonly SeaportCartOrder[];
  buyer: string;
  valueSentWei: bigint;
  call: SimulatedCallResult;
  postOwners: readonly (string | null)[];
  /** The cart's chain. Ether-transfer logs are read the same way on every chain (src/ether-logs.ts), so the check does not use it. */
  chainId?: number;
}): VerifiedSeaportCartSimulation {
  const { orders, valueSentWei, call, postOwners } = input;
  const buyer = lower(input.buyer);
  const seaport = lower(SEAPORT_ADDRESS);

  if (orders.length === 0) {
    throw new PurchaseSimulationFailed("Cannot verify an empty Seaport cart simulation.");
  }
  if (postOwners.length !== orders.length) {
    throw new PurchaseSimulationFailed("The simulation did not return post-call owner checks for every listing.");
  }
  if (call.status !== "0x1") {
    throw new PurchaseSimulationFailed("This cart transaction reverted in simulation. One or more listings may have moved or lost approval.");
  }
  if (!call.returnData || call.returnData === "0x") {
    throw new PurchaseSimulationFailed("Seaport did not return fulfilment results from the simulation.");
  }

  let availableOrders: readonly boolean[];
  try {
    const decoded = decodeFunctionResult({
      abi: seaportAbi,
      functionName: "fulfillAvailableAdvancedOrders",
      data: call.returnData,
    });
    availableOrders = decoded[0];
  } catch {
    throw new PurchaseSimulationFailed("Seaport returned unreadable fulfilment results from the simulation.");
  }

  if (availableOrders.length !== orders.length) {
    throw new PurchaseSimulationFailed("Seaport returned an unexpected number of order results.");
  }

  const filled: SeaportCartOrder[] = [];
  const skipped: SeaportCartOrder[] = [];
  for (let i = 0; i < orders.length; i += 1) {
    if (availableOrders[i]) filled.push(orders[i]!);
    else skipped.push(orders[i]!);
  }
  if (filled.length === 0) {
    throw new PurchaseUnavailable("None of the selected listings could be filled right now.");
  }

  const logs = call.logs ?? [];
  // Traced ETH comes from 0xee…ee today and from EIP-7708's system address after the upgrade, on every chain (src/ether-logs.ts).
  const ether = etherLogReader(logs);
  if (!ether.readable) {
    throw new PurchaseUnavailable(`The simulation reported ${shownCurrency("ETH")} movements in two forms that do not agree, so the spend and refund could not be verified.`);
  }
  const deliveredToBuyer = new Set<string>();
  let tracedEth = false;
  let buyerOutTotal = 0n;
  let seaportOutTotal = 0n;
  const seaportOutByRecipient = new Map<string, bigint>();

  for (const log of logs) {
    const address = lower(log.address);
    const topic0 = log.topics[0]?.toLowerCase();
    if (topic0 === TRANSFER && log.topics.length === 4) {
      const from = fromTopic(log.topics[1]);
      const to = fromTopic(log.topics[2]);
      const tokenId = BigInt(log.topics[3]!).toString();
      if (from === buyer) {
        throw new PurchaseSimulationFailed("The simulation unexpectedly moved an NFT out of your wallet.");
      }
      if (to === buyer) deliveredToBuyer.add(`${address}:${tokenId}`);
    } else if (topic0 === TRANSFER && log.topics.length === 3 && ether.kind(log) !== "skip") {
      const from = fromTopic(log.topics[1]);
      const to = fromTopic(log.topics[2]);
      const amount = BigInt(log.data === "0x" ? 0 : log.data);
      if (ether.kind(log) === "ether") {
        tracedEth = true;
        if (from === buyer && amount > 0n) {
          if (to !== seaport) {
            throw new PurchaseSimulationFailed(`The simulation sent ${shownCurrency("ETH")} from your wallet to an unexpected target.`);
          }
          buyerOutTotal += amount;
        }
        if (from === seaport && amount > 0n) {
          seaportOutTotal += amount;
          seaportOutByRecipient.set(to, (seaportOutByRecipient.get(to) ?? 0n) + amount);
        }
      } else if (from === buyer && amount > 0n) {
        throw new PurchaseSimulationFailed("The simulation unexpectedly spent an ERC-20 token from your wallet.");
      }
    } else if ((topic0 === TRANSFER_SINGLE || topic0 === TRANSFER_BATCH) && fromTopic(log.topics[2]) === buyer) {
      throw new PurchaseSimulationFailed("The simulation unexpectedly moved an ERC-1155 token out of your wallet.");
    }
  }

  for (let i = 0; i < orders.length; i += 1) {
    const order = orders[i]!;
    const key = `${lower(order.token)}:${BigInt(order.tokenId)}`;
    const postOwner = postOwners[i] ? lower(postOwners[i]!) : null;
    if (availableOrders[i]) {
      if (!deliveredToBuyer.has(key)) {
        throw new PurchaseSimulationFailed(`The simulation did not transfer #${order.tokenId} to your wallet.`);
      }
      if (postOwner !== buyer) {
        throw new PurchaseSimulationFailed(`Post-call ownership check failed for #${order.tokenId}.`);
      }
    } else if (deliveredToBuyer.has(key)) {
      throw new PurchaseSimulationFailed(`The simulation transferred skipped listing #${order.tokenId} unexpectedly.`);
    }
  }

  if (!tracedEth) {
    throw new PurchaseUnavailable(`The simulation did not trace ${shownCurrency("ETH")} movements, so the spend and refund could not be verified.`);
  }
  if (buyerOutTotal !== valueSentWei) {
    throw new PurchaseSimulationFailed(`The simulation debited ${buyerOutTotal} wei from your wallet, not the ${valueSentWei} wei transaction value.`);
  }
  if (seaportOutTotal !== valueSentWei) {
    throw new PurchaseSimulationFailed(`Seaport disbursed ${seaportOutTotal} wei instead of ${valueSentWei} wei.`);
  }

  const expectedSpentWei = filled.reduce((sum, order) => sum + order.priceWei, 0n);
  const expectedRefundWei = valueSentWei - expectedSpentWei;
  if (expectedRefundWei < 0n) {
    throw new PurchaseSimulationFailed(`Filled listing prices exceed the ${shownCurrency("ETH")} sent.`);
  }

  const expectedByRecipient = new Map<string, bigint>();
  for (const order of filled) {
    for (const payment of order.payments) {
      const who = lower(payment.recipient);
      expectedByRecipient.set(who, (expectedByRecipient.get(who) ?? 0n) + payment.amountWei);
    }
  }

  const buyerConsiderationWei = expectedByRecipient.get(buyer) ?? 0n;
  const expectedToBuyer = expectedRefundWei + buyerConsiderationWei;
  const actualToBuyer = seaportOutByRecipient.get(buyer) ?? 0n;
  if (actualToBuyer !== expectedToBuyer) {
    throw new PurchaseSimulationFailed(
      `The simulation refunded ${actualToBuyer} wei to your wallet, not the expected ${expectedToBuyer} wei.`,
    );
  }

  for (const [who, expected] of expectedByRecipient) {
    if (who === buyer) continue;
    const actual = seaportOutByRecipient.get(who) ?? 0n;
    if (actual !== expected) {
      throw new PurchaseSimulationFailed(`The simulation paid ${actual} wei to ${who}, not the expected ${expected} wei.`);
    }
  }

  for (const [who, actual] of seaportOutByRecipient) {
    if (actual === 0n || who === buyer) continue;
    if (!expectedByRecipient.has(who)) {
      throw new PurchaseSimulationFailed(`The simulation sent ${actual} wei to an unexpected address ${who}.`);
    }
  }

  const netSpentWei = buyerOutTotal - expectedRefundWei;
  if (netSpentWei !== expectedSpentWei) {
    throw new PurchaseSimulationFailed(`Net ${shownCurrency("ETH")} spent (${netSpentWei} wei) does not equal the filled listings' total (${expectedSpentWei} wei).`);
  }

  return {
    filled,
    skipped,
    availableOrders: [...availableOrders],
    valueSentWei,
    netSpentWei,
    refundedWei: expectedRefundWei,
    gasUsed: call.gasUsed ? BigInt(call.gasUsed) : null,
  };
}

type Client = Awaited<ReturnType<typeof rpcClient>>;

function openSeaRefusalReason(error: unknown): string {
  if (error instanceof SourceNotConfigured) return "OpenSea API is not configured.";
  const text = error instanceof Error ? error.message : "";
  const match = /\bfailed:\s*(\d{3})\b/.exec(text);
  const status = match ? Number(match[1]) : null;
  if (status === 400 || status === 404 || status === 410 || status === 422) {
    return `OpenSea refused fulfilment data for this listing (HTTP ${status}; it may have sold, expired, or been cancelled).`;
  }
  if (status === 429) return "OpenSea rate-limited fulfilment data for this listing. Try again shortly.";
  if (status) return `OpenSea refused fulfilment data for this listing (HTTP ${status}).`;
  return "OpenSea refused fulfilment data for this listing.";
}

async function checkOpenSeaListingOnChain(
  client: Client,
  order: SeaportCartOrder,
  blockNumber: bigint,
): Promise<string | null> {
  const conduitKey = lower(order.advancedOrder.parameters.conduitKey);
  const operator = conduitKey === zeroHash
    ? SEAPORT_ADDRESS
    : conduitKey === lower(OPENSEA_CONDUIT_KEY)
      ? OPENSEA_CONDUIT_ADDRESS
      : null;
  if (!operator) return "This listing uses an unvetted Seaport conduit.";
  const token = order.token as Address;
  const tokenId = BigInt(order.tokenId);
  const offerer = order.offerer as Address;
  // An ownerOf that reverts (a burned token) makes this one listing stale, not the whole quote fail.
  const [owner, approvedAll] = await Promise.all([
    client.readContract({ address: token, abi: erc721Abi, functionName: "ownerOf", args: [tokenId], blockNumber }).catch(() => null),
    client.readContract({ address: token, abi: erc721Abi, functionName: "isApprovedForAll", args: [offerer, operator], blockNumber }),
  ]);
  if (!owner || lower(owner) !== offerer) return "This listing is stale: the seller no longer holds the NFT.";
  if (!approvedAll) {
    const approvedOne = await approvedForToken(client as never, blockNumber, token, tokenId, operator);
    if (!approvedOne) return "This listing is stale: the seller's exchange approval is no longer in place.";
  }
  return null;
}

interface PreparedEntry {
  order: SeaportCartOrder;
  split: ReturnType<typeof listingSplit> | null;
}

async function prepareOneListing(
  env: Env,
  client: Client,
  record: CollectionRecord,
  buyer: Address,
  blockNumber: bigint,
  item: SeaportCartListingRequest,
): Promise<{ ok: true; entry: PreparedEntry } | { ok: false; skipped: SeaportCartSkippedItem }> {
  const orderHash = lower(item.orderHash);
  const tokenId = BigInt(item.tokenId).toString();
  const skip = (reason: string) => ({ ok: false as const, skipped: { source: item.source, tokenId, orderHash, reason } });

  if (item.source === "native") {
    if (!listingRoute(record)) {
      return skip(SEAPORT_REFUSED.has(lower(record.address)) ? SEAPORT_REFUSED_REASON : "Hub listings are not offered on this collection.");
    }
    if (!listingWallet(env)) return skip("Buying Hub listings is switched off.");
    let stored;
    try {
      stored = await storedListing(env, record, orderHash);
    } catch (error) {
      if (error instanceof ListingError) return skip(error.message);
      throw error;
    }
    if (!stored) return skip("That Hub listing is no longer on the book.");
    let cartOrder: SeaportCartOrder;
    let split: ReturnType<typeof listingSplit>;
    try {
      cartOrder = nativeOrderToCartOrder(stored.order, stored.signature, orderHash);
      split = listingSplit(stored.raw, stored.order);
    } catch (error) {
      return skip(error instanceof Error ? error.message : "That Hub listing is not supported.");
    }
    if (cartOrder.token !== lower(record.address) || cartOrder.tokenId !== tokenId) {
      return skip("That Hub listing does not match the selected NFT.");
    }
    if (cartOrder.offerer === buyer) return skip("This is your own listing.");
    const fate = fateMessage(await settleHubOrderById(env, record, `native:${orderHash}`), "listing");
    if (fate) return skip(fate);
    if (signedRoyaltyOf(stored.raw).checked) {
      try {
        await checkListingRoyalty(env, record, stored.raw, stored.order, blockNumber);
      } catch (error) {
        if (error instanceof ListingError) return skip(error.message);
        throw error;
      }
    }
    return { ok: true, entry: { order: cartOrder, split } };
  }

  // OpenSea serves no test network: a listing from it cannot be in a cart on one (public/chains.js).
  if (!chainHasVenue(record.chainId, "opensea")) return skip("OpenSea listings are not offered on this network.");
  let fill;
  try {
    fill = await fetchListingFulfillment(env, {
      chainId: 1,
      fulfiller: buyer,
      orderHash,
      protocolAddress: SEAPORT_ADDRESS,
    });
  } catch (error) {
    return skip(openSeaRefusalReason(error));
  }

  let cartOrder: SeaportCartOrder;
  try {
    checkAtomicOpenSeaFill(fill);
    cartOrder = fulfillmentToCartOrder(fill, {
      orderHash,
      collection: record.address,
      tokenId,
      buyer,
      chainId: 1,
    });
    await checkOpenSeaOrderHash(client, cartOrder, blockNumber);
  } catch (error) {
    if (error instanceof UnsupportedFulfillment || error instanceof PurchaseUnavailable) return skip(error.message);
    return skip("OpenSea did not return a supported ETH fill for this listing.");
  }
  if (cartOrder.offerer === buyer) return skip("This is your own listing.");

  const stale = await checkOpenSeaListingOnChain(client, cartOrder, blockNumber);
  if (stale) return skip(stale);

  return { ok: true, entry: { order: cartOrder, split: null } };
}

async function simulateCartAt(
  client: Client,
  buyer: Address,
  collection: Address,
  orders: readonly SeaportCartOrder[],
  valueSentWei: bigint,
  data: Hex,
  blockNumber: bigint,
  chainId = 1,
): Promise<VerifiedSeaportCartSimulation> {
  const calls = [
    { from: buyer, to: SEAPORT_ADDRESS, data, value: toHex(valueSentWei) },
    ...orders.map((order) => ({
      from: buyer,
      to: collection,
      data: encodeFunctionData({ abi: erc721Abi, functionName: "ownerOf", args: [BigInt(order.tokenId)] }),
    })),
  ];

  let results: { calls: SimulatedCallResult[] }[];
  try {
    results = await client.request({
      method: "eth_simulateV1",
      params: [
        {
          blockStateCalls: [{ calls }],
          traceTransfers: true,
          validation: false,
        },
        toHex(blockNumber),
      ],
    } as never) as { calls: SimulatedCallResult[] }[];
  } catch {
    throw new PurchaseUnavailable("The cart transaction could not be simulated right now. Try again shortly.");
  }

  const out = results?.[0]?.calls;
  if (!out || out.length !== calls.length) {
    throw new PurchaseUnavailable("The simulation returned an unexpected result.");
  }
  const postOwners = out.slice(1).map(ownerFromSimulatedCall);
  return verifySeaportCartSimulation({
    orders,
    buyer,
    valueSentWei,
    call: out[0]!,
    postOwners,
    chainId,
  });
}

async function checkBuyerFundsAndGas(
  client: Client,
  buyer: Address,
  tx: { to: Address; data: Hex; value: bigint },
  blockNumber: bigint,
): Promise<void> {
  const balance = await client.getBalance({ address: buyer, blockNumber });
  if (balance < tx.value) {
    throw new PurchaseSimulationFailed(`The wallet does not have enough ${shownCurrency("ETH")} for the purchase maximum.`);
  }
  try {
    const [gas, gasPrice] = await Promise.all([
      client.estimateGas({ account: buyer, to: tx.to, data: tx.data, value: tx.value, blockNumber }),
      client.getGasPrice(),
    ]);
    if (gas <= 0n || gasPrice <= 0n) {
      throw new PurchaseSimulationFailed("A gas estimate could not be verified.");
    }
    const reserve = ((gas * 120n + 99n) / 100n) * gasPrice * 2n;
    if (balance < tx.value + reserve) {
      throw new PurchaseSimulationFailed(`The wallet needs more ${shownCurrency("ETH")} to cover the purchase maximum and gas.`);
    }
  } catch (error) {
    if (error instanceof PurchaseSimulationFailed) throw error;
    throw new PurchaseSimulationFailed("This purchase did not simulate successfully for the connected wallet. One or more listings may have changed.");
  }
}

/**
 * Quotes and simulates one Seaport 1.6 `fulfillAvailableAdvancedOrders` call
 * across a cart's OpenSea and Hub listings on a reviewed Ethereum ERC-721
 * collection.
 */
export async function quoteSeaportCart(
  env: Env,
  record: CollectionRecord,
  input: {
    buyer: string;
    listings: SeaportCartListingRequest[];
    maxValueWei?: string;
  },
): Promise<SeaportCartQuote> {
  const started = Date.now();
  if (!purchasable(record)) {
    throw new PurchaseInvalidRequest("Seaport checkout covers reviewed Ethereum ERC-721 collections. CryptoPunks are not on Seaport.");
  }
  if (!input.listings.length || input.listings.length > MAX_SEAPORT_CART_LISTINGS) {
    throw new PurchaseInvalidRequest(`Choose between 1 and ${MAX_SEAPORT_CART_LISTINGS} Seaport listings.`);
  }
  const buyer = lower(input.buyer) as Address;
  if (buyer === zeroAddress) throw new PurchaseInvalidRequest("The buyer cannot be the zero address.");

  const seenTokens = new Set<string>();
  const limitsByHash = new Map<string, string | undefined>();
  for (const item of input.listings) {
    const tokenKey = BigInt(item.tokenId).toString();
    const hashKey = lower(item.orderHash);
    if (seenTokens.has(tokenKey)) throw new PurchaseInvalidRequest(`Choose token #${tokenKey} once.`);
    if (limitsByHash.has(hashKey)) throw new PurchaseInvalidRequest("Choose each listing once.");
    seenTokens.add(tokenKey);
    limitsByHash.set(hashKey, item.maxValueWei);
  }

  const client = await rpcClient(env, record.chainId);
  const blockNumber = await client.getBlockNumber();
  const collection = lower(record.address) as Address;

  const prepared = await Promise.all(
    input.listings.map((item) => prepareOneListing(env, client, record, buyer, blockNumber, item)),
  );

  let entries: PreparedEntry[] = [];
  const skipped: SeaportCartSkippedItem[] = [];
  const nowSeconds = BigInt(Math.floor(Date.now() / 1000));
  for (const item of prepared) {
    if (!item.ok) {
      skipped.push(item.skipped);
      continue;
    }
    const { order } = item.entry;
    if (BigInt(order.advancedOrder.parameters.endTime) <= nowSeconds) {
      skipped.push({ source: order.source, tokenId: order.tokenId, orderHash: order.orderHash, reason: "This listing has expired." });
      continue;
    }
    entries.push(item.entry);
  }

  if (entries.length === 0) {
    const details = skipped.map((item) => `#${item.tokenId}: ${item.reason}`).join("; ");
    throw new PurchaseUnavailable(`None of the selected listings can be bought right now. ${details}`);
  }

  let built = buildSeaportCartCall({
    chainId: record.chainId,
    buyer,
    orders: entries.map((e) => e.order),
  });

  let verified = await simulateCartAt(
    client,
    buyer,
    collection,
    entries.map((e) => e.order),
    built.totalValueWei,
    built.ready.data,
    blockNumber,
    record.chainId,
  );

  // If Seaport skipped one or more stale listings during simulation, we have
  // already verified their exact refund. Drop those stale listings and rebuild
  // the call so the buyer only locks ETH for listings still available now.
  if (verified.skipped.length > 0) {
    const skippedHashes = new Set(verified.skipped.map((o) => lower(o.orderHash)));
    for (const stale of verified.skipped) {
      skipped.push({
        source: stale.source,
        tokenId: stale.tokenId,
        orderHash: stale.orderHash,
        reason: "This listing went stale on Seaport (filled, cancelled, or expired) and was left out.",
      });
    }
    entries = entries.filter((e) => !skippedHashes.has(lower(e.order.orderHash)));
    built = buildSeaportCartCall({
      chainId: record.chainId,
      buyer,
      orders: entries.map((e) => e.order),
    });
    verified = await simulateCartAt(
      client,
      buyer,
      collection,
      entries.map((e) => e.order),
      built.totalValueWei,
      built.ready.data,
      blockNumber,
      record.chainId,
    );
    if (verified.skipped.length > 0) {
      throw new PurchaseSimulationFailed("Listing availability changed while verifying the cart. Refresh and try again.");
    }
  }

  for (const { order } of entries) {
    const limit = limitsByHash.get(lower(order.orderHash));
    if (limit !== undefined && order.priceWei > BigInt(limit)) {
      throw new PurchaseInvalidRequest(`Listing #${order.tokenId} exceeds its maximum spend. Review a new quote.`);
    }
  }
  if (input.maxValueWei !== undefined && built.totalValueWei > BigInt(input.maxValueWei)) {
    throw new PurchaseInvalidRequest("The cart exceeds the maximum spend you accepted. Review a new quote.");
  }

  await checkBuyerFundsAndGas(
    client,
    buyer,
    { to: built.ready.to, data: built.ready.data, value: built.totalValueWei },
    blockNumber,
  );

  const value = built.totalValueWei.toString();
  const included: SeaportCartIncludedItem[] = entries.map((entry) => ({
    source: entry.order.source,
    tokenId: entry.order.tokenId,
    orderHash: entry.order.orderHash,
    priceWei: entry.order.priceWei.toString(),
    listingSplit: entry.split,
  }));

  return {
    transaction: {
      chainId: record.chainId,
      to: built.ready.to,
      data: built.ready.data,
      value,
    },
    quotedValueWei: value,
    maximumValueWei: value,
    expiresAt: seaportQuoteExpiry(started, entries.map(({ order }) => order.advancedOrder.parameters.endTime)),
    simulation: {
      blockNumber: blockNumber.toString(),
      ok: true,
      filledCount: verified.filled.length,
      skippedCount: skipped.length,
      refundedWei: verified.refundedWei.toString(),
    },
    feeWei: "0",
    label: `${included.length} ${included.length === 1 ? "listing" : "listings"} · Seaport`,
    maximumFulfilled: built.maximumFulfilled,
    included,
    skipped,
  };
}
