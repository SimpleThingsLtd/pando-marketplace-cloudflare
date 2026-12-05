import {
  addTip, compromisedIn, encodeFulfillment, fulfillmentToCartOrder, OPENSEA_CONDUIT_KEY,
  orderHash, SEAPORT_ADDRESS, seaportAbi, type FulfillmentTransaction, type SeaportCartOrder,
} from "@hub/shared";
import { type Address as EthAddress, zeroAddress, zeroHash } from "viem";
import { z } from "zod";
import type { Env } from "./env.ts";
import { PurchaseInvalidRequest, PurchaseUnavailable, type rpcClient, seaportQuoteExpiry, simulatePurchase } from "./purchases.ts";
import { SIGNED_ZONE } from "./sources/opensea-offers.ts";
import { fetchListingFulfillment } from "./sources/opensea.ts";

const ExactInteger = z.union([z.string().regex(/^\d{1,78}$/), z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)]).transform((v) => BigInt(v));
const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => s.toLowerCase());
const Basic = z.object({
  offerToken: Address, offerIdentifier: ExactInteger, offerAmount: ExactInteger,
  considerationToken: Address, considerationIdentifier: ExactInteger, basicOrderType: ExactInteger, endTime: ExactInteger,
});
const Advanced = z.object({
  advancedOrder: z.object({
    numerator: ExactInteger, denominator: ExactInteger,
    parameters: z.object({ endTime: ExactInteger, offer: z.array(z.object({
      itemType: ExactInteger, token: Address, identifierOrCriteria: ExactInteger, startAmount: ExactInteger, endAmount: ExactInteger,
    })).length(1) }),
  }),
  recipient: Address,
  criteriaResolvers: z.array(z.unknown()).length(0),
});

/** The fill must deliver exactly the NFT selected, to this buyer, for ETH. */
export function validateSelectedOpenSeaFill(fill: FulfillmentTransaction, collection: string, tokenId: string, buyer: string): bigint {
  if (Number(fill.chain) !== 1 || fill.to.toLowerCase() !== SEAPORT_ADDRESS.toLowerCase()) {
    throw new PurchaseUnavailable("OpenSea returned an unexpected chain or transaction target.");
  }
  const name = fill.function.split("(")[0]?.trim();
  if (name === "fulfillBasicOrder" || name === "fulfillBasicOrder_efficient_6GL6yc") {
    const p = Basic.safeParse(fill.input_data.parameters);
    if (p.success && p.data.offerToken === collection && p.data.offerIdentifier === BigInt(tokenId)
      && p.data.offerAmount === 1n && p.data.considerationToken === zeroAddress && p.data.considerationIdentifier === 0n
      && p.data.basicOrderType >= 0n && p.data.basicOrderType <= 3n) return p.data.endTime;
  } else if (name === "fulfillAdvancedOrder") {
    const p = Advanced.safeParse(fill.input_data);
    const offer = p.success ? p.data.advancedOrder.parameters.offer[0]! : null;
    if (p.success && offer && p.data.advancedOrder.numerator === 1n && p.data.advancedOrder.denominator === 1n
      && (p.data.recipient === buyer || p.data.recipient === zeroAddress)
      && offer.itemType === 2n && offer.token === collection && offer.identifierOrCriteria === BigInt(tokenId)
      && offer.startAmount === 1n && offer.endAmount === 1n) return p.data.advancedOrder.parameters.endTime;
  }
  throw new PurchaseUnavailable("OpenSea did not return a supported ETH purchase of the selected NFT for this wallet.");
}

/**
 * One OpenSea listing on a reviewed Ethereum ERC-721 collection. The caller
 * checks the collection's review and standard; this checks everything the
 * buyer would sign: the NFT, the recipient, ETH only, and a passing simulation.
 */
async function prepareOpenSeaPurchase(env: Env, input: {
  chainId: number; collection: string; buyer: string; tokenIds: string[]; orderHash?: string; maxValueWei?: string; name?: string; atomic?: boolean;
}) {
  const collection = input.collection.toLowerCase();
  const buyer = input.buyer.toLowerCase();
  if (input.chainId !== 1 || input.tokenIds.length !== 1 || !input.orderHash) {
    throw new PurchaseInvalidRequest("OpenSea checkout buys one listing on Ethereum per transaction.");
  }
  let fill: FulfillmentTransaction;
  try {
    fill = await fetchListingFulfillment(env, { chainId: 1, fulfiller: buyer, orderHash: input.orderHash, protocolAddress: SEAPORT_ADDRESS });
  } catch {
    throw new PurchaseUnavailable("OpenSea could not prepare this listing. It may have sold or its API may be unavailable.");
  }
  const endTime = validateSelectedOpenSeaFill(fill, collection, input.tokenIds[0]!, buyer);
  // Reuse the strict fixed-price/payment validation, with zero extra fee.
  // Commercial permission is absent; no mainnet Hub tip is added.
  const checked = addTip(fill, { recipient: zeroAddress, feeBps: 0n });
  if (checked.currency !== "native" || BigInt(fill.value) !== checked.basisWei) {
    throw new PurchaseUnavailable("This purchase must be priced entirely in ETH at the quoted fixed price.");
  }
  const value = checked.basisWei.toString();
  if (input.maxValueWei !== undefined && checked.basisWei > BigInt(input.maxValueWei)) {
    throw new PurchaseInvalidRequest("The listing exceeds the maximum spend you accepted. Review a new quote.");
  }
  const encoded = encodeFulfillment(checked.transaction);
  const zoneRestricted = input.atomic ? checkAtomicOpenSeaFill(fill) : false;
  return { fill, endTime, transaction: { ...encoded, value }, zoneRestricted };
}

export async function openSeaPurchaseCall(env: Env, input: Parameters<typeof prepareOpenSeaPurchase>[1]) {
  const { transaction, zoneRestricted } = await prepareOpenSeaPurchase(env, input);
  return { ...transaction, zoneRestricted };
}

/** Seaport supplies the current counter when hashing a fill. Calldata contains only the remaining signed terms. */
export async function checkOpenSeaOrderHash(client: Awaited<ReturnType<typeof rpcClient>>, order: SeaportCartOrder, blockNumber: bigint) {
  const counter = await client.readContract({
    address: SEAPORT_ADDRESS, abi: seaportAbi, functionName: "getCounter", args: [order.offerer as EthAddress], blockNumber,
  }).catch(() => null);
  if (counter === null) throw new PurchaseUnavailable("The seller's Seaport counter could not be read to verify the selected OpenSea order.");
  const actual = orderHash({ ...order.advancedOrder.parameters, counter: counter.toString() });
  if (actual !== order.orderHash) throw new PurchaseUnavailable("The fulfillment does not match the selected OpenSea order hash. Refresh the listing.");
}

/** For C2, accept only the vetted exchange, conduits and SignedZone. */
export function checkAtomicOpenSeaFill(fill: FulfillmentTransaction): boolean {
  const unexpected = () => { throw new PurchaseUnavailable("OpenSea returned an unsupported zone, conduit or order type for an atomic trade."); };
  const name = fill.function.split("(")[0]?.trim();
  const order = z.object({ parameters: z.object({
    orderType: ExactInteger, zone: Address, conduitKey: z.string().toLowerCase(),
  }) });
  const knownConduit = (key: unknown) => typeof key === "string"
    && [zeroHash, OPENSEA_CONDUIT_KEY.toLowerCase()].includes(key.toLowerCase());
  const checkZone = (orderType: bigint, zone: string) => {
    if (orderType > 3n || (zone !== SIGNED_ZONE && (orderType >= 2n || zone !== zeroAddress))) unexpected();
    return orderType >= 2n;
  };
  if (compromisedIn(JSON.stringify(fill)).length) unexpected();
  if (name === "fulfillBasicOrder" || name === "fulfillBasicOrder_efficient_6GL6yc") {
    const basic = z.object({ parameters: z.object({
      basicOrderType: ExactInteger, zone: Address, offererConduitKey: z.string(), fulfillerConduitKey: z.string(),
    }) }).safeParse(fill.input_data);
    if (!basic.success) return unexpected();
    const p = basic.data.parameters;
    if (!knownConduit(p.offererConduitKey) || !knownConduit(p.fulfillerConduitKey)) unexpected();
    return checkZone(p.basicOrderType % 4n, p.zone);
  }
  const matched = name === "matchAdvancedOrders";
  const data = matched
    ? z.object({ orders: z.array(order).length(2) }).safeParse(fill.input_data)
    : z.object({ advancedOrder: order, fulfillerConduitKey: z.string() }).safeParse(fill.input_data);
  if (!data.success) return unexpected();
  if ("fulfillerConduitKey" in data.data && !knownConduit(data.data.fulfillerConduitKey)) unexpected();
  const orders = "orders" in data.data ? data.data.orders : [data.data.advancedOrder];
  const restricted = orders.map(({ parameters }) => {
    if (!knownConduit(parameters.conduitKey)) unexpected();
    return checkZone(parameters.orderType, parameters.zone);
  });
  return restricted.some(Boolean);
}

export async function quoteOpenSeaPurchase(env: Env, input: Parameters<typeof openSeaPurchaseCall>[1]) {
  const started = Date.now();
  const { transaction, fill, endTime } = await prepareOpenSeaPurchase(env, input);
  const value = transaction.value;
  const order = input.atomic ? fulfillmentToCartOrder(fill, {
    orderHash: input.orderHash!, collection: input.collection, tokenId: input.tokenIds[0]!, buyer: input.buyer,
  }) : null;
  const simulation = await simulatePurchase(env, input.buyer.toLowerCase(), transaction,
    order ? (client, block) => checkOpenSeaOrderHash(client, order, block) : undefined);
  return {
    transaction, quotedValueWei: value, maximumValueWei: value,
    expiresAt: seaportQuoteExpiry(started, [endTime]), simulation, feeWei: "0" as const,
    label: `OpenSea · ${input.name ?? "NFT"} #${input.tokenIds[0]}`,
  };
}
