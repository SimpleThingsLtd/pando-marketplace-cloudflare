import { zeroAddress, zeroHash } from "viem";
import {
  type ConsiderationItemJson,
  ItemType,
  type OfferItemJson,
  type OrderComponentsJson,
  orderHash,
  SEAPORT_ADDRESS,
} from "./seaport.ts";
import {
  encodeFulfillment,
  type FulfillmentTransaction,
  type ReadyTransaction,
  UnsupportedFulfillment,
} from "./tip.ts";

type Json = Record<string, unknown>;

export interface AdvancedOrderParametersJson {
  offerer: string;
  zone: string;
  offer: OfferItemJson[];
  consideration: ConsiderationItemJson[];
  orderType: number;
  startTime: string;
  endTime: string;
  zoneHash: string;
  salt: string;
  conduitKey: string;
  totalOriginalConsiderationItems: string;
}

export interface AdvancedOrderJson {
  parameters: AdvancedOrderParametersJson;
  numerator: string;
  denominator: string;
  signature: string;
  extraData: string;
}

export interface FulfillmentComponentJson {
  orderIndex: string;
  itemIndex: string;
}

export interface SeaportCartPayment {
  recipient: string;
  amountWei: bigint;
}

/** One validated fixed-price ETH ERC-721 listing ready for `fulfillAvailableAdvancedOrders`. */
export interface SeaportCartOrder {
  source: "opensea" | "native";
  orderHash: string;
  token: string;
  tokenId: string;
  offerer: string;
  priceWei: bigint;
  /** Native ETH consideration lines signed in the order, unchanged. */
  payments: SeaportCartPayment[];
  advancedOrder: AdvancedOrderJson;
}

export interface SeaportCartCall {
  transaction: FulfillmentTransaction;
  ready: ReadyTransaction;
  totalValueWei: bigint;
  maximumFulfilled: number;
  offerFulfillments: FulfillmentComponentJson[][];
  considerationFulfillments: FulfillmentComponentJson[][];
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;

function big(value: unknown, field: string): bigint {
  if (typeof value === "bigint" && value >= 0n) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new UnsupportedFulfillment(`${field} is not an exact unsigned integer.`);
}

function obj(value: unknown, field: string): Json {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new UnsupportedFulfillment(`${field} is missing.`);
  }
  return value as Json;
}

function arr(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw new UnsupportedFulfillment(`${field} is missing.`);
  return value;
}

function addr(value: unknown, field: string): string {
  if (typeof value !== "string" || !ADDRESS.test(value)) {
    throw new UnsupportedFulfillment(`${field} is not an Ethereum address.`);
  }
  return value.toLowerCase();
}

function bytesHex(value: unknown, field: string): string {
  if (typeof value !== "string") throw new UnsupportedFulfillment(`${field} must be a byte string.`);
  if (value === "" || value === "0x") return "0x";
  if (/^0x(?:[0-9a-fA-F]{2})*$/.test(value)) return value;
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    const binary = atob(value);
    let hex = "0x";
    for (let i = 0; i < binary.length; i += 1) hex += binary.charCodeAt(i).toString(16).padStart(2, "0");
    return hex;
  }
  throw new UnsupportedFulfillment(`${field} is neither hex nor base64.`);
}

function bytes32(value: unknown, field: string): string {
  const hex = bytesHex(value, field);
  if (!BYTES32.test(hex)) throw new UnsupportedFulfillment(`${field} must be 32 bytes.`);
  return hex.toLowerCase();
}

/**
 * Converts a stored Hub listing (`OrderComponentsJson` + signature) into a
 * `SeaportCartOrder`. All signed consideration lines (seller, Hub fee, and any
 * creator royalty) are preserved verbatim.
 */
export function nativeOrderToCartOrder(
  order: OrderComponentsJson,
  signature: string,
  orderHashHex?: string,
): SeaportCartOrder {
  if (!Array.isArray(order.offer) || order.offer.length !== 1) {
    throw new UnsupportedFulfillment("Hub listing must offer exactly one NFT.");
  }
  const offer = order.offer[0]!;
  if (
    Number(offer.itemType) !== ItemType.ERC721
    || big(offer.startAmount, "offer.startAmount") !== 1n
    || big(offer.endAmount, "offer.endAmount") !== 1n
  ) {
    throw new UnsupportedFulfillment("Hub listing must offer a single ERC-721 NFT.");
  }
  if (!Array.isArray(order.consideration) || order.consideration.length === 0) {
    throw new UnsupportedFulfillment("Hub listing has no payment lines.");
  }
  const token = addr(offer.token, "offer.token");
  const tokenId = big(offer.identifierOrCriteria, "offer.identifierOrCriteria").toString();
  const offerer = addr(order.offerer, "order.offerer");
  const zone = addr(order.zone, "order.zone");
  const orderType = Number(big(order.orderType, "order.orderType"));
  if (orderType < 0 || orderType > 3) {
    throw new UnsupportedFulfillment("Hub listing has an unsupported orderType.");
  }

  let priceWei = 0n;
  const payments: SeaportCartPayment[] = [];
  const consideration: ConsiderationItemJson[] = [];
  for (const [i, line] of order.consideration.entries()) {
    const start = big(line.startAmount, `consideration[${i}].startAmount`);
    const end = big(line.endAmount, `consideration[${i}].endAmount`);
    const recipient = addr(line.recipient, `consideration[${i}].recipient`);
    if (
      Number(line.itemType) !== ItemType.NATIVE
      || addr(line.token, `consideration[${i}].token`) !== zeroAddress
      || big(line.identifierOrCriteria, `consideration[${i}].identifierOrCriteria`) !== 0n
      || start !== end
      || start <= 0n
    ) {
      throw new UnsupportedFulfillment("Hub listing must be priced in fixed positive ETH lines.");
    }
    priceWei += start;
    payments.push({ recipient, amountWei: start });
    consideration.push({
      itemType: ItemType.NATIVE,
      token: zeroAddress,
      identifierOrCriteria: "0",
      startAmount: start.toString(),
      endAmount: end.toString(),
      recipient,
    });
  }

  const normalizedHash = orderHashHex ? bytes32(orderHashHex, "orderHash") : orderHash(order).toLowerCase();
  const advancedOrder: AdvancedOrderJson = {
    parameters: {
      offerer,
      zone,
      offer: [
        {
          itemType: ItemType.ERC721,
          token,
          identifierOrCriteria: tokenId,
          startAmount: "1",
          endAmount: "1",
        },
      ],
      consideration,
      orderType,
      startTime: big(order.startTime, "order.startTime").toString(),
      endTime: big(order.endTime, "order.endTime").toString(),
      zoneHash: bytes32(order.zoneHash, "order.zoneHash"),
      salt: big(order.salt, "order.salt").toString(),
      conduitKey: bytes32(order.conduitKey, "order.conduitKey"),
      totalOriginalConsiderationItems: String(consideration.length),
    },
    numerator: "1",
    denominator: "1",
    signature: bytesHex(signature, "signature"),
    extraData: "0x",
  };

  return {
    source: "native",
    orderHash: normalizedHash,
    token,
    tokenId,
    offerer,
    priceWei,
    payments,
    advancedOrder,
  };
}

/**
 * Converts an OpenSea listing fulfilment transaction into a `SeaportCartOrder`.
 *
 * Strictly zero Hub fee is added: no tip line is appended, and pre-tipped
 * fills are refused. Both `fulfillBasicOrder` (`_efficient_6GL6yc`) and
 * `fulfillAdvancedOrder` (preserving signed-zone `extraData`) are handled.
 */
export function fulfillmentToCartOrder(
  fill: FulfillmentTransaction,
  opts: { orderHash: string; collection: string; tokenId: string; buyer: string; chainId?: number },
): SeaportCartOrder {
  const expectedChain = opts.chainId ?? 1;
  if (Number(fill.chain) !== expectedChain || addr(fill.to, "to") !== SEAPORT_ADDRESS.toLowerCase()) {
    throw new UnsupportedFulfillment("OpenSea returned an unexpected chain or transaction target.");
  }
  const collection = addr(opts.collection, "collection");
  const expectedTokenId = big(opts.tokenId, "tokenId");
  const buyer = addr(opts.buyer, "buyer");
  const fillValue = big(fill.value, "value");
  const normalizedHash = bytes32(opts.orderHash, "orderHash");
  const name = fill.function.split("(")[0]?.trim() ?? "";

  if (name === "fulfillBasicOrder" || name === "fulfillBasicOrder_efficient_6GL6yc") {
    const p = obj(fill.input_data.parameters, "input_data.parameters");
    const basicOrderType = Number(big(p.basicOrderType, "parameters.basicOrderType"));
    if (basicOrderType < 0 || basicOrderType > 3) {
      throw new UnsupportedFulfillment("OpenSea listing is not an ETH-for-ERC721 basic order.");
    }
    const offerToken = addr(p.offerToken, "parameters.offerToken");
    const offerIdentifier = big(p.offerIdentifier, "parameters.offerIdentifier");
    const offerAmount = big(p.offerAmount, "parameters.offerAmount");
    const considerationToken = addr(p.considerationToken, "parameters.considerationToken");
    const considerationIdentifier = big(p.considerationIdentifier, "parameters.considerationIdentifier");
    if (
      offerToken !== collection
      || offerIdentifier !== expectedTokenId
      || offerAmount !== 1n
      || considerationToken !== zeroAddress
      || considerationIdentifier !== 0n
    ) {
      throw new UnsupportedFulfillment("OpenSea did not return an ETH fill for the selected NFT.");
    }
    const offerer = addr(p.offerer, "parameters.offerer");
    const zone = addr(p.zone, "parameters.zone");
    const recipients = arr(p.additionalRecipients, "parameters.additionalRecipients");
    const originalAdditional = Number(big(p.totalOriginalAdditionalRecipients, "parameters.totalOriginalAdditionalRecipients"));
    if (recipients.length !== originalAdditional) {
      throw new UnsupportedFulfillment("OpenSea fill already carries an extra recipient line.");
    }

    const sellerAmount = big(p.considerationAmount, "parameters.considerationAmount");
    if (sellerAmount <= 0n) {
      throw new UnsupportedFulfillment("OpenSea listing consideration amount must be positive.");
    }
    const consideration: ConsiderationItemJson[] = [
      {
        itemType: ItemType.NATIVE,
        token: zeroAddress,
        identifierOrCriteria: "0",
        startAmount: sellerAmount.toString(),
        endAmount: sellerAmount.toString(),
        recipient: offerer,
      },
    ];
    const payments: SeaportCartPayment[] = [{ recipient: offerer, amountWei: sellerAmount }];
    let priceWei = sellerAmount;

    for (const [i, raw] of recipients.entries()) {
      const entry = obj(raw, `additionalRecipients[${i}]`);
      const amount = big(entry.amount, `additionalRecipients[${i}].amount`);
      const recipient = addr(entry.recipient, `additionalRecipients[${i}].recipient`);
      if (amount <= 0n) {
        throw new UnsupportedFulfillment("OpenSea listing additional recipient amount must be positive.");
      }
      priceWei += amount;
      payments.push({ recipient, amountWei: amount });
      consideration.push({
        itemType: ItemType.NATIVE,
        token: zeroAddress,
        identifierOrCriteria: "0",
        startAmount: amount.toString(),
        endAmount: amount.toString(),
        recipient,
      });
    }

    if (fillValue !== priceWei) {
      throw new UnsupportedFulfillment("OpenSea fill value does not equal the sum of its ETH lines.");
    }

    const advancedOrder: AdvancedOrderJson = {
      parameters: {
        offerer,
        zone,
        offer: [
          {
            itemType: ItemType.ERC721,
            token: offerToken,
            identifierOrCriteria: offerIdentifier.toString(),
            startAmount: "1",
            endAmount: "1",
          },
        ],
        consideration,
        orderType: basicOrderType,
        startTime: big(p.startTime, "parameters.startTime").toString(),
        endTime: big(p.endTime, "parameters.endTime").toString(),
        zoneHash: bytes32(p.zoneHash, "parameters.zoneHash"),
        salt: big(p.salt, "parameters.salt").toString(),
        conduitKey: bytes32(p.offererConduitKey, "parameters.offererConduitKey"),
        totalOriginalConsiderationItems: String(consideration.length),
      },
      numerator: "1",
      denominator: "1",
      signature: bytesHex(p.signature, "parameters.signature"),
      extraData: "0x",
    };

    return {
      source: "opensea",
      orderHash: normalizedHash,
      token: offerToken,
      tokenId: offerIdentifier.toString(),
      offerer,
      priceWei,
      payments,
      advancedOrder,
    };
  }

  if (name === "fulfillAdvancedOrder") {
    const resolvers = arr(fill.input_data.criteriaResolvers, "input_data.criteriaResolvers");
    if (resolvers.length !== 0) {
      throw new UnsupportedFulfillment("Criteria-based OpenSea fills are not supported in cart checkout.");
    }
    const recipient = addr(fill.input_data.recipient, "input_data.recipient");
    if (recipient !== buyer && recipient !== zeroAddress) {
      throw new UnsupportedFulfillment("OpenSea fill recipient does not match the buyer.");
    }
    const advanced = obj(fill.input_data.advancedOrder, "input_data.advancedOrder");
    const numerator = big(advanced.numerator, "advancedOrder.numerator");
    const denominator = big(advanced.denominator, "advancedOrder.denominator");
    if (numerator !== 1n || denominator !== 1n) {
      throw new UnsupportedFulfillment("Partial OpenSea fills are not supported in cart checkout.");
    }
    const p = obj(advanced.parameters, "advancedOrder.parameters");
    const offers = arr(p.offer, "parameters.offer");
    if (offers.length !== 1) {
      throw new UnsupportedFulfillment("OpenSea fill must offer exactly one NFT.");
    }
    const offer = obj(offers[0], "parameters.offer[0]");
    const offerToken = addr(offer.token, "parameters.offer[0].token");
    const offerId = big(offer.identifierOrCriteria, "parameters.offer[0].identifierOrCriteria");
    if (
      Number(big(offer.itemType, "parameters.offer[0].itemType")) !== ItemType.ERC721
      || offerToken !== collection
      || offerId !== expectedTokenId
      || big(offer.startAmount, "parameters.offer[0].startAmount") !== 1n
      || big(offer.endAmount, "parameters.offer[0].endAmount") !== 1n
    ) {
      throw new UnsupportedFulfillment("OpenSea did not return an ERC-721 fill for the selected NFT.");
    }

    const lines = arr(p.consideration, "parameters.consideration");
    const original = Number(big(p.totalOriginalConsiderationItems, "parameters.totalOriginalConsiderationItems"));
    if (lines.length === 0 || lines.length !== original) {
      throw new UnsupportedFulfillment("OpenSea fill carries missing or extra consideration lines.");
    }

    let priceWei = 0n;
    const payments: SeaportCartPayment[] = [];
    const consideration: ConsiderationItemJson[] = [];
    for (const [i, raw] of lines.entries()) {
      const line = obj(raw, `consideration[${i}]`);
      const start = big(line.startAmount, `consideration[${i}].startAmount`);
      const end = big(line.endAmount, `consideration[${i}].endAmount`);
      const lineRecipient = addr(line.recipient, `consideration[${i}].recipient`);
      if (
        Number(big(line.itemType, `consideration[${i}].itemType`)) !== ItemType.NATIVE
        || addr(line.token, `consideration[${i}].token`) !== zeroAddress
        || big(line.identifierOrCriteria, `consideration[${i}].identifierOrCriteria`) !== 0n
        || start !== end
        || start <= 0n
      ) {
        throw new UnsupportedFulfillment("OpenSea listing must be priced in fixed positive ETH lines.");
      }
      priceWei += start;
      payments.push({ recipient: lineRecipient, amountWei: start });
      consideration.push({
        itemType: ItemType.NATIVE,
        token: zeroAddress,
        identifierOrCriteria: "0",
        startAmount: start.toString(),
        endAmount: end.toString(),
        recipient: lineRecipient,
      });
    }

    if (fillValue !== priceWei) {
      throw new UnsupportedFulfillment("OpenSea fill value does not equal the sum of its ETH lines.");
    }

    const offerer = addr(p.offerer, "parameters.offerer");
    const orderType = Number(big(p.orderType, "parameters.orderType"));
    // 0 to 3 only: a CONTRACT order (4) is not a signed listing.
    if (orderType < 0 || orderType > 3) {
      throw new UnsupportedFulfillment("OpenSea listing has an unsupported orderType.");
    }

    const advancedOrder: AdvancedOrderJson = {
      parameters: {
        offerer,
        zone: addr(p.zone, "parameters.zone"),
        offer: [
          {
            itemType: ItemType.ERC721,
            token: offerToken,
            identifierOrCriteria: offerId.toString(),
            startAmount: "1",
            endAmount: "1",
          },
        ],
        consideration,
        orderType,
        startTime: big(p.startTime, "parameters.startTime").toString(),
        endTime: big(p.endTime, "parameters.endTime").toString(),
        zoneHash: bytes32(p.zoneHash, "parameters.zoneHash"),
        salt: big(p.salt, "parameters.salt").toString(),
        conduitKey: bytes32(p.conduitKey, "parameters.conduitKey"),
        totalOriginalConsiderationItems: String(consideration.length),
      },
      numerator: "1",
      denominator: "1",
      signature: bytesHex(advanced.signature, "advancedOrder.signature"),
      extraData: bytesHex(advanced.extraData ?? "0x", "advancedOrder.extraData"),
    };

    return {
      source: "opensea",
      orderHash: normalizedHash,
      token: offerToken,
      tokenId: offerId.toString(),
      offerer,
      priceWei,
      payments,
      advancedOrder,
    };
  }

  throw new UnsupportedFulfillment(`${name || "unknown"} is not supported in cart checkout.`);
}

/**
 * Builds `offerFulfillments` and `considerationFulfillments` for Seaport 1.6's
 * `fulfillAvailableAdvancedOrders`.
 *
 * ERC-721 offer items cannot be aggregated across orders, so each order gets
 * its own offer fulfilment group. Native ETH consideration items sharing a
 * recipient (e.g. OpenSea's fee recipient, a marketplace fee wallet, a creator royalty
 * address, or the same seller) are aggregated into one group; Seaport sums
 * only the available orders in each group and skips unavailable ones.
 */
export function buildFulfillmentComponents(orders: readonly SeaportCartOrder[]): {
  offerFulfillments: FulfillmentComponentJson[][];
  considerationFulfillments: FulfillmentComponentJson[][];
} {
  const offerFulfillments: FulfillmentComponentJson[][] = [];
  const considerationByKey = new Map<string, FulfillmentComponentJson[]>();

  for (let orderIndex = 0; orderIndex < orders.length; orderIndex += 1) {
    const order = orders[orderIndex]!;
    const params = order.advancedOrder.parameters;
    for (let itemIndex = 0; itemIndex < params.offer.length; itemIndex += 1) {
      // Non-fungible ERC-721 items must never be aggregated.
      offerFulfillments.push([{ orderIndex: String(orderIndex), itemIndex: String(itemIndex) }]);
    }
    for (let itemIndex = 0; itemIndex < params.consideration.length; itemIndex += 1) {
      const item = params.consideration[itemIndex]!;
      const key = `${item.itemType}:${item.token.toLowerCase()}:${BigInt(item.identifierOrCriteria)}:${item.recipient.toLowerCase()}`;
      const group = considerationByKey.get(key) ?? [];
      group.push({ orderIndex: String(orderIndex), itemIndex: String(itemIndex) });
      considerationByKey.set(key, group);
    }
  }

  return {
    offerFulfillments,
    considerationFulfillments: [...considerationByKey.values()],
  };
}

/**
 * Builds and ABI-encodes one Seaport 1.6 `fulfillAvailableAdvancedOrders` call
 * for any combination of OpenSea and Hub ERC-721 listings.
 *
 * `fulfillAvailableAdvancedOrders` buys every chosen listing that is still
 * available up to `maximumFulfilled` and refunds unspent ETH for any listing
 * that has gone stale (filled, cancelled, expired). It is not all-or-nothing.
 */
export function buildSeaportCartCall(input: {
  chainId: number;
  buyer: string;
  orders: readonly SeaportCartOrder[];
  maximumFulfilled?: number;
}): SeaportCartCall {
  if (input.orders.length === 0) {
    throw new UnsupportedFulfillment("At least one Seaport listing is required.");
  }
  const buyer = addr(input.buyer, "buyer");
  if (buyer === zeroAddress) {
    throw new UnsupportedFulfillment("The buyer cannot be the zero address.");
  }
  const maximumFulfilled = input.maximumFulfilled ?? input.orders.length;
  if (!Number.isInteger(maximumFulfilled) || maximumFulfilled < 1 || maximumFulfilled > input.orders.length) {
    throw new RangeError("maximumFulfilled must be between 1 and the number of orders.");
  }

  const totalValueWei = input.orders.reduce((sum, order) => sum + order.priceWei, 0n);
  const { offerFulfillments, considerationFulfillments } = buildFulfillmentComponents(input.orders);

  const transaction: FulfillmentTransaction = {
    function: "fulfillAvailableAdvancedOrders",
    chain: input.chainId,
    to: SEAPORT_ADDRESS,
    value: totalValueWei.toString(),
    input_data: {
      advancedOrders: input.orders.map((order) => order.advancedOrder),
      criteriaResolvers: [],
      offerFulfillments,
      considerationFulfillments,
      // Buyer pays native ETH via msg.value, which needs no conduit.
      fulfillerConduitKey: zeroHash,
      recipient: buyer,
      maximumFulfilled: String(maximumFulfilled),
    },
  };

  return {
    transaction,
    ready: encodeFulfillment(transaction),
    totalValueWei,
    maximumFulfilled,
    offerFulfillments,
    considerationFulfillments,
  };
}
