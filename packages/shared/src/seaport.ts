import { compactSignatureToSignature, concatHex, getTypesForEIP712Domain, hashStruct, keccak256, parseCompactSignature, recoverAddress, size, sliceHex, stringToHex, toHex, verifyTypedData, zeroAddress, zeroHash } from "viem";
import { type CreatorRoyalty, DEFAULT_FEE_BPS, feeOn, splitNativeListing } from "./fees.ts";

type Hex = `0x${string}`;

/** Seaport 1.6, the deployment OpenSea trades on. Same address on every chain. */
export const SEAPORT_ADDRESS: Hex = "0x0000000000000068F116a894984e2DB1123eB395";
export const SEAPORT_VERSION = "1.6";

/**
 * OpenSea's conduit. A native order that names this conduit key spends the
 * approval a seller already granted when trading on OpenSea, so no second
 * approval is needed. Pass `zeroHash` instead to use a direct Seaport approval.
 */
export const OPENSEA_CONDUIT_KEY: Hex = "0x0000007b02230091a7ed01230072f7006a004d60a8d4e71d599b8104250f0000";
export const OPENSEA_CONDUIT_ADDRESS: Hex = "0x1e0049783f008a0085193e00003d00cd54003c71";

/** Seaport item types. */
export const ItemType = { NATIVE: 0, ERC20: 1, ERC721: 2, ERC1155: 3 } as const;
/** Seaport order types. 0 = full fills only, anyone may fill, no zone. */
export const OrderType = { FULL_OPEN: 0, PARTIAL_OPEN: 1, FULL_RESTRICTED: 2, PARTIAL_RESTRICTED: 3 } as const;

export const EIP712_ORDER_TYPES = {
  OrderComponents: [
    { name: "offerer", type: "address" },
    { name: "zone", type: "address" },
    { name: "offer", type: "OfferItem[]" },
    { name: "consideration", type: "ConsiderationItem[]" },
    { name: "orderType", type: "uint8" },
    { name: "startTime", type: "uint256" },
    { name: "endTime", type: "uint256" },
    { name: "zoneHash", type: "bytes32" },
    { name: "salt", type: "uint256" },
    { name: "conduitKey", type: "bytes32" },
    { name: "counter", type: "uint256" },
  ],
  OfferItem: [
    { name: "itemType", type: "uint8" },
    { name: "token", type: "address" },
    { name: "identifierOrCriteria", type: "uint256" },
    { name: "startAmount", type: "uint256" },
    { name: "endAmount", type: "uint256" },
  ],
  ConsiderationItem: [
    { name: "itemType", type: "uint8" },
    { name: "token", type: "address" },
    { name: "identifierOrCriteria", type: "uint256" },
    { name: "startAmount", type: "uint256" },
    { name: "endAmount", type: "uint256" },
    { name: "recipient", type: "address" },
  ],
} as const;

/** JSON-safe order components: every uint256 is a decimal string. */
export interface OfferItemJson {
  itemType: number;
  token: string;
  identifierOrCriteria: string;
  startAmount: string;
  endAmount: string;
}
export interface ConsiderationItemJson extends OfferItemJson {
  recipient: string;
}
export interface OrderComponentsJson {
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
  counter: string;
}

export interface SeaportTypedData {
  domain: { name: "Seaport"; version: string; chainId: number; verifyingContract: Hex };
  types: typeof EIP712_ORDER_TYPES;
  primaryType: "OrderComponents";
  message: OrderComponentsJson;
}

export function seaportDomain(chainId: number): SeaportTypedData["domain"] {
  return { name: "Seaport", version: SEAPORT_VERSION, chainId, verifyingContract: SEAPORT_ADDRESS };
}

export interface NativeListingInput {
  chainId: number;
  /** The seller. */
  offerer: string;
  /** The ERC-721 contract. */
  token: string;
  tokenId: string;
  /** What the buyer pays, in wei of the chain's native currency. */
  priceWei: bigint;
  /** Wallet receiving the marketplace fee, if any. */
  feeRecipient: string | null;
  feeBps?: bigint;
  /**
   * The creator royalty for this token at this price, from the collection's
   * `royaltyInfo`. Paid inside the price as its own line after the Hub fee.
   * Absent or zero: no line, and the order is exactly the two-line order.
   */
  royalty?: CreatorRoyalty | null;
  /** Unix seconds. */
  startTime: number;
  endTime: number;
  /** The offerer's current Seaport counter, read with `getCounter`. */
  counter: bigint;
  /** Any unused uint256. Makes two otherwise identical orders distinct. */
  salt: bigint;
  conduitKey?: Hex;
}

/**
 * An ERC-721 listing for the native currency on Seaport 1.6, with this hub's
 * fee written in as its own payment line.
 *
 * Nothing here touches a contract of ours: the order is signed off-chain and
 * settles on the Seaport deployment that already exists.
 */
export function buildNativeListing(input: NativeListingInput): SeaportTypedData {
  const feeBps = input.feeBps ?? DEFAULT_FEE_BPS;
  if (input.priceWei <= 0n) throw new RangeError("price must be positive");
  if (input.endTime <= input.startTime) throw new RangeError("endTime must be after startTime");
  const royaltyWei = input.royalty?.amountWei ?? 0n;
  if (royaltyWei > 0n && BigInt(input.royalty!.recipient) === 0n) throw new RangeError("a royalty needs a recipient");
  const { sellerWei, feeWei } = splitNativeListing(input.priceWei, feeBps, royaltyWei);
  if (sellerWei <= 0n) throw new RangeError("price does not cover the Hub fee and the creator royalty");

  const currency = { itemType: ItemType.NATIVE, token: zeroAddress, identifierOrCriteria: "0" };
  const consideration: ConsiderationItemJson[] = [
    { ...currency, startAmount: sellerWei.toString(), endAmount: sellerWei.toString(), recipient: input.offerer },
  ];
  if (feeWei > 0n) {
    if (!input.feeRecipient) throw new RangeError("a marketplace fee needs a recipient");
    consideration.push({
      ...currency,
      startAmount: feeWei.toString(),
      endAmount: feeWei.toString(),
      recipient: input.feeRecipient,
    });
  }
  if (royaltyWei > 0n) {
    consideration.push({
      ...currency,
      startAmount: royaltyWei.toString(),
      endAmount: royaltyWei.toString(),
      recipient: input.royalty!.recipient,
    });
  }

  return {
    domain: seaportDomain(input.chainId),
    types: EIP712_ORDER_TYPES,
    primaryType: "OrderComponents",
    message: {
      offerer: input.offerer,
      zone: zeroAddress,
      offer: [
        {
          itemType: ItemType.ERC721,
          token: input.token,
          identifierOrCriteria: input.tokenId,
          startAmount: "1",
          endAmount: "1",
        },
      ],
      consideration,
      orderType: OrderType.FULL_OPEN,
      startTime: String(input.startTime),
      endTime: String(input.endTime),
      zoneHash: zeroHash,
      salt: input.salt.toString(),
      conduitKey: input.conduitKey ?? OPENSEA_CONDUIT_KEY,
      counter: input.counter.toString(),
    },
  };
}

/**
 * The same order with bigints where viem expects them. Pass the result as
 * `message` to viem's `signTypedData` when a seller signs a listing.
 */
export function toViemOrder(order: OrderComponentsJson) {
  const item = (i: OfferItemJson) => ({
    itemType: i.itemType,
    token: i.token as Hex,
    identifierOrCriteria: BigInt(i.identifierOrCriteria),
    startAmount: BigInt(i.startAmount),
    endAmount: BigInt(i.endAmount),
  });
  return {
    offerer: order.offerer as Hex,
    zone: order.zone as Hex,
    offer: order.offer.map(item),
    consideration: order.consideration.map((c) => ({ ...item(c), recipient: c.recipient as Hex })),
    orderType: order.orderType,
    startTime: BigInt(order.startTime),
    endTime: BigInt(order.endTime),
    zoneHash: order.zoneHash as Hex,
    salt: BigInt(order.salt),
    conduitKey: order.conduitKey as Hex,
    counter: BigInt(order.counter),
  };
}

/** The Seaport order hash: the EIP-712 struct hash of the order components. */
export function orderHash(order: OrderComponentsJson): Hex {
  return hashStruct({ data: toViemOrder(order), primaryType: "OrderComponents", types: EIP712_ORDER_TYPES });
}

/** Seaport's bulk tree uses ordered pairs and pads with zero-valued OrderComponents. */
const emptyBulkOrder: OrderComponentsJson = {
  offerer: zeroAddress, zone: zeroAddress, offer: [], consideration: [], orderType: 0,
  startTime: "0", endTime: "0", zoneHash: zeroHash, salt: "0", conduitKey: zeroHash, counter: "0",
};

export function bulkOrderTypes(height: number) {
  if (!Number.isInteger(height) || height < 1 || height > 24) throw new RangeError("Invalid Seaport bulk tree height.");
  return { ...EIP712_ORDER_TYPES, BulkOrder: [{ name: "tree", type: `OrderComponents${"[2]".repeat(height)}` }] };
}

export function bulkOrderTypeHash(height: number): Hex {
  const types = bulkOrderTypes(height);
  // EIP-712 places the primary type first, then its dependencies alphabetically.
  const definition = (name: keyof typeof types) =>
    `${name}(${types[name].map(field => `${field.type} ${field.name}`).join(",")})`;
  const dependencies = ["BulkOrder", "ConsiderationItem", "OfferItem", "OrderComponents"] as const;
  return keccak256(stringToHex(dependencies.map(definition).join("")));
}

type BulkNode = OrderComponentsJson | [BulkNode, BulkNode];

export function buildBulkOrders(chainId: number, orders: readonly OrderComponentsJson[], height = Math.max(1, Math.ceil(Math.log2(orders.length)))) {
  const types = bulkOrderTypes(height);
  if (orders.length < 1 || orders.length > 2 ** height) throw new RangeError("Invalid Seaport bulk order count.");
  function node(start: number, depth: number): BulkNode {
    if (!depth) return orders[start] ?? emptyBulkOrder;
    return [node(start, depth - 1), node(start + 2 ** (depth - 1), depth - 1)];
  }

  // Keep only occupied branches in the proof tree. An absent subtree has the
  // same hash at every position of the same depth.
  const padding = [orderHash(emptyBulkOrder)];
  const layers = [orders.map(orderHash)];
  for (let depth = 0; depth < height; depth++) {
    const previous = layers[depth]!;
    const blank = padding[depth]!;
    const next: Hex[] = [];
    for (let i = 0; i < previous.length; i += 2) next.push(keccak256(concatHex([previous[i]!, previous[i + 1] ?? blank])));
    layers.push(next);
    padding.push(keccak256(concatHex([blank, blank])));
  }
  return {
    get typedData() { return { domain: seaportDomain(chainId), types, primaryType: "BulkOrder" as const, message: { tree: node(0, height) } }; },
    root: layers[height]![0]!,
    signatureAt(index: number, signature: Hex) {
      if (!Number.isInteger(index) || index < 0 || index >= orders.length) throw new RangeError("Invalid bulk order index.");
      if (!/^0x(?:[0-9a-f]{128}|[0-9a-f]{130})$/i.test(signature)) throw new TypeError("Invalid wallet signature.");
      const siblings = layers.slice(0, height).map((layer, depth) => layer[(index >> depth) ^ 1] ?? padding[depth]!);
      return concatHex([signature, toHex(index, { size: 3 }), ...siblings]);
    },
  };
}

export function isBulkOrderSignature(signature: string): signature is Hex {
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(signature)) return false;
  const length = (signature.length - 2) / 2;
  return length >= 99 && length <= 836 && (length % 32 === 3 || length % 32 === 4);
}

async function verifyBulkOrderSignature(chainId: number, order: OrderComponentsJson, signature: Hex) {
  const length = size(signature);
  const sigLength = length % 32 === 3 ? 64 : 65;
  const height = (length - sigLength - 3) / 32;
  const key = Number(sliceHex(signature, sigLength, sigLength + 3));
  if (key >= 2 ** height) return false;
  let root = orderHash(order);
  for (let depth = 0; depth < height; depth++) {
    const sibling = sliceHex(signature, sigLength + 3 + 32 * depth, sigLength + 35 + 32 * depth);
    root = keccak256(concatHex((key >> depth) & 1 ? [sibling, root] : [root, sibling]));
  }
  const structHash = keccak256(concatHex([bulkOrderTypeHash(height), root]));
  const domain = seaportDomain(chainId);
  const domainHash = hashStruct({ data: domain, primaryType: "EIP712Domain", types: { EIP712Domain: getTypesForEIP712Domain({ domain }) } });
  const digest = keccak256(concatHex(["0x1901", domainHash, structHash]));
  const raw = sliceHex(signature, 0, sigLength);
  return (await recoverAddress({ hash: digest, signature: sigLength === 64 ? compactSignatureToSignature(parseCompactSignature(raw)) : raw })).toLowerCase() === order.offerer.toLowerCase();
}

/**
 * Checks an EOA signature over an order. Smart-contract wallets sign through
 * EIP-1271 and need an on-chain call, which the PoC does not make.
 */
export async function verifyOrderSignature(
  chainId: number,
  order: OrderComponentsJson,
  signature: string,
): Promise<boolean> {
  try {
    if (isBulkOrderSignature(signature)) return await verifyBulkOrderSignature(chainId, order, signature);
    return await verifyTypedData({
      address: order.offerer as Hex,
      domain: seaportDomain(chainId),
      types: EIP712_ORDER_TYPES,
      primaryType: "OrderComponents",
      message: toViemOrder(order),
      signature: signature as Hex,
    });
  } catch {
    return false;
  }
}

export type ListingCheck =
  | {
      ok: true;
      tokenId: string;
      priceWei: bigint;
      feeWei: bigint;
      royaltyWei: bigint;
      royaltyRecipient: string | null;
      sellerWei: bigint;
      endTime: number;
    }
  | { ok: false; reason: string };

/**
 * The token and price a signed listing names, before its lines are checked:
 * what the collection's `royaltyInfo` must be asked about. Null when the
 * order is not a single ERC-721 for whole native-currency amounts.
 */
export function nativeListingTerms(order: OrderComponentsJson): { tokenId: string; priceWei: bigint } | null {
  const offered = order.offer[0];
  if (order.offer.length !== 1 || !offered || !/^(0|[1-9]\d{0,77})$/.test(offered.identifierOrCriteria)) return null;
  let priceWei = 0n;
  for (const line of order.consideration) {
    if (!/^\d{1,78}$/.test(line.startAmount)) return null;
    priceWei += BigInt(line.startAmount);
  }
  return priceWei > 0n ? { tokenId: offered.identifierOrCriteria, priceWei } : null;
}

/**
 * Accepts only the one order shape the PoC books: a single ERC-721 from the
 * expected collection, paid in the native currency, open to any filler, with
 * exactly the lines `buildNativeListing` writes for its price, each checked
 * for its role: the seller first, then the Hub fee at exactly the configured
 * rate to the fee recipient, then the creator royalty, exactly the expected
 * amount to exactly the expected recipient. Two lines to one address stay two
 * lines (a creator and marketplace may share a recipient), so a royalty line is
 * never counted as Hub fee, nor the other way round.
 *
 * `royalty` is what the collection's `royaltyInfo` answers for this token at
 * this order's price (see `nativeListingTerms`); absent or zero means no line.
 */
export function checkNativeListing(
  order: OrderComponentsJson,
  expect: { collection: string; feeRecipient: string | null; feeBps?: bigint; royalty?: CreatorRoyalty | null; nowSeconds: number },
): ListingCheck {
  const feeBps = expect.feeBps ?? DEFAULT_FEE_BPS;
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

  if (order.orderType !== OrderType.FULL_OPEN) return { ok: false, reason: "order must be FULL_OPEN" };
  if (!same(order.zone, zeroAddress)) return { ok: false, reason: "order must not name a zone" };
  if (order.offer.length !== 1) return { ok: false, reason: "order must offer exactly one item" };

  const offered = order.offer[0]!;
  if (offered.itemType !== ItemType.ERC721) return { ok: false, reason: "offered item must be an ERC-721" };
  if (!same(offered.token, expect.collection)) return { ok: false, reason: "offered token is not this collection" };
  if (offered.startAmount !== "1" || offered.endAmount !== "1") return { ok: false, reason: "offer amount must be 1" };

  let priceWei = 0n;
  for (const line of order.consideration) {
    if (line.itemType !== ItemType.NATIVE || !same(line.token, zeroAddress) || line.identifierOrCriteria !== "0") {
      return { ok: false, reason: "payment must be in the native currency" };
    }
    if (line.startAmount !== line.endAmount) return { ok: false, reason: "price must not change over time" };
    priceWei += BigInt(line.startAmount);
  }
  if (priceWei <= 0n) return { ok: false, reason: "price must be positive" };

  // The lines the Hub builds for this price, in order, each with its role.
  const royaltyWei = expect.royalty?.amountWei ?? 0n;
  const feeWei = feeOn(priceWei, feeBps);
  const sellerWei = priceWei - feeWei - royaltyWei;
  if (sellerWei <= 0n) return { ok: false, reason: "price does not cover the Hub fee and the creator royalty" };
  const lines = order.consideration;
  const seller = lines[0]!;
  if (!same(seller.recipient, order.offerer)) return { ok: false, reason: "the first line must pay the seller" };
  let next = 1;
  if (feeWei > 0n) {
    const fee = lines[next];
    if (!fee || !expect.feeRecipient || !same(fee.recipient, expect.feeRecipient) || BigInt(fee.startAmount) !== feeWei) {
      return { ok: false, reason: "fee line is missing or too small" };
    }
    next += 1;
  }
  if (royaltyWei > 0n) {
    const creator = lines[next];
    if (!creator || !same(creator.recipient, expect.royalty!.recipient) || BigInt(creator.startAmount) !== royaltyWei) {
      return { ok: false, reason: "creator royalty line is missing or not the amount and recipient the collection reports" };
    }
    next += 1;
  }
  if (lines.length !== next) return { ok: false, reason: "order has payment lines the Hub did not build" };
  if (BigInt(seller.startAmount) !== sellerWei) return { ok: false, reason: "the seller's line is not the price less the Hub fee and the creator royalty" };

  const endTime = Number(order.endTime);
  if (!Number.isSafeInteger(endTime) || endTime <= expect.nowSeconds) return { ok: false, reason: "order has expired" };
  if (Number(order.startTime) > expect.nowSeconds + 60) return { ok: false, reason: "order is not active yet" };

  return {
    ok: true,
    tokenId: offered.identifierOrCriteria,
    priceWei,
    feeWei,
    royaltyWei,
    royaltyRecipient: royaltyWei > 0n ? expect.royalty!.recipient.toLowerCase() : null,
    sellerWei,
    endTime,
  };
}
