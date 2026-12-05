// Offers to buy any NFT in a set, settled on Seaport 1.6.
//
// The buyer signs an order offering WETH for one ERC-721 "with criteria": a
// zero root means any NFT in the collection; a token-set root (for a trait
// offer) means any NFT in that set. The Hub fee is its own WETH line to the
// fee recipient. A creator royalty, when the collection reports one, is a
// further WETH line to the creator's recipient, after the Hub fee.
//
// The seller accepts with matchAdvancedOrders: the buyer's order beside an
// unsigned order of the seller's own that offers the NFT. Seaport pays the
// fee line out of the buyer's WETH and sends the unspent rest to the seller,
// so the seller needs only the NFT approval, never a WETH one.
//
// An offer can be for several NFTs at one price each (`quantity`). It is then
// a PARTIAL_OPEN order whose NFT line asks for `quantity` NFTs and whose WETH,
// fee and royalty lines are each `quantity` times one NFT's amount. Each
// acceptance fills 1/quantity of it: one NFT from one seller, paid one NFT's
// share of every line. Seaport moves an ERC-721 only in an amount of 1, so a
// larger fraction reverts. Every line is a whole multiple of the quantity, so
// each fraction is exact. An offer for one NFT is FULL_OPEN, byte for byte the
// order built before quantities existed.

import { encodeFunctionData, keccak256, encodeAbiParameters, parseAbi, zeroAddress, zeroHash } from "viem";
import { type CreatorRoyalty, feeOn } from "./fees.ts";
import { EIP712_ORDER_TYPES, OPENSEA_CONDUIT_KEY, type OrderComponentsJson, OrderType, SEAPORT_ADDRESS, type SeaportTypedData, seaportDomain } from "./seaport.ts";

type Hex = `0x${string}`;
const ERC20 = 1;
const ERC721 = 2;
const ERC721_WITH_CRITERIA = 4;

/** The most NFTs one offer may ask for. */
export const MAX_OFFER_QUANTITY = 20;

/** WETH on each chain the Hub reads. */
export const WETH_ADDRESS: Record<number, Hex> = {
  1: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
  // WETH9 on the Sepolia test network (apps/api/public/chains.js holds the same address; a test checks they agree).
  11155111: "0xfff9976782d46cc05630d1f6ebab18b2324d6b14",
};

export interface OfferOrderInput {
  chainId: number;
  /** The buyer. */
  offerer: string;
  /** The ERC-721 contract. */
  token: string;
  /**
   * The token set as a Seaport criteria root: "0" for any NFT in the
   * collection, or the Merkle root of a set of token IDs (see `tokenSetRoot`).
   */
  criteriaRoot: string;
  /** An exact ERC-721 identifier, signed without criteria when supplied. */
  tokenId?: string;
  /** What the buyer pays for each NFT, in WETH wei. The Hub fee comes out of it. */
  priceWei: bigint;
  /** How many NFTs the offer buys at most, one per acceptance. Default 1. */
  quantity?: number;
  feeRecipient: string | null;
  feeBps: bigint;
  /**
   * The creator royalty, in WETH out of the offer. The NFT is not known when
   * a collection or trait offer is signed, so this is the collection's
   * `royaltyInfo` for a representative token at this price; acceptance reads
   * it again for the NFT sold. Absent or zero: no line.
   */
  royalty?: CreatorRoyalty | null;
  startTime: number;
  endTime: number;
  counter: bigint;
  salt: bigint;
  conduitKey?: Hex;
}

/** The typed data a buyer signs for an offer on any NFT in a set. */
export function buildOfferOrder(input: OfferOrderInput): SeaportTypedData {
  const weth = WETH_ADDRESS[input.chainId];
  if (!weth) throw new RangeError("offers are paid in WETH, which this chain does not have here");
  if (input.priceWei <= 0n) throw new RangeError("price must be positive");
  if (input.endTime <= input.startTime) throw new RangeError("endTime must be after startTime");
  if (!/^(0|[1-9]\d{0,77})$/.test(input.criteriaRoot)) throw new RangeError("criteriaRoot must be a uint256");
  if (input.tokenId !== undefined && (!/^(0|[1-9]\d{0,77})$/.test(input.tokenId) || BigInt(input.tokenId) >= 2n ** 256n)) throw new RangeError("tokenId must be a uint256");
  const feeWei = feeOn(input.priceWei, input.feeBps);
  const royaltyWei = input.royalty?.amountWei ?? 0n;
  if (royaltyWei < 0n) throw new RangeError("royalty must not be negative");
  if (royaltyWei > 0n && BigInt(input.royalty!.recipient) === 0n) throw new RangeError("a royalty needs a recipient");
  if (input.priceWei - feeWei - royaltyWei <= 0n) throw new RangeError("offer does not cover the Hub fee and the creator royalty");
  const quantity = input.quantity ?? 1;
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_OFFER_QUANTITY) throw new RangeError(`quantity must be a whole number from 1 to ${MAX_OFFER_QUANTITY}`);
  if (quantity > 1 && input.tokenId !== undefined) throw new RangeError("an offer for one exact NFT buys one NFT");
  const n = BigInt(quantity);
  const price = (input.priceWei * n).toString();
  const consideration: OrderComponentsJson["consideration"] = [
    { itemType: input.tokenId === undefined ? ERC721_WITH_CRITERIA : ERC721, token: input.token, identifierOrCriteria: input.tokenId ?? input.criteriaRoot, startAmount: String(quantity), endAmount: String(quantity), recipient: input.offerer },
  ];
  if (feeWei > 0n) {
    if (!input.feeRecipient) throw new RangeError("a marketplace fee needs a recipient");
    consideration.push({ itemType: ERC20, token: weth, identifierOrCriteria: "0", startAmount: (feeWei * n).toString(), endAmount: (feeWei * n).toString(), recipient: input.feeRecipient });
  }
  if (royaltyWei > 0n) consideration.push({ itemType: ERC20, token: weth, identifierOrCriteria: "0", startAmount: (royaltyWei * n).toString(), endAmount: (royaltyWei * n).toString(), recipient: input.royalty!.recipient });
  return {
    domain: seaportDomain(input.chainId),
    types: EIP712_ORDER_TYPES,
    primaryType: "OrderComponents",
    message: {
      offerer: input.offerer,
      zone: zeroAddress,
      offer: [{ itemType: ERC20, token: weth, identifierOrCriteria: "0", startAmount: price, endAmount: price }],
      consideration,
      orderType: quantity > 1 ? OrderType.PARTIAL_OPEN : OrderType.FULL_OPEN,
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
 * How many NFTs an offer order asks for: its NFT line's amount. Throws unless
 * the order has the shape `buildOfferOrder` gives a quantity: the NFT line
 * first, start and end amounts equal, 1 to MAX_OFFER_QUANTITY, an exact NFT
 * only ever 1, PARTIAL_OPEN above 1, and every other amount a whole multiple
 * of it, so each fill of one NFT is an exact fraction.
 */
export function offerQuantity(order: OrderComponentsJson): bigint {
  const nft = order.consideration[0];
  if (!nft || (nft.itemType !== ERC721 && nft.itemType !== ERC721_WITH_CRITERIA)) throw new RangeError("the offer's first line is not an NFT");
  if (!/^[1-9]\d{0,2}$/.test(nft.startAmount) || nft.startAmount !== nft.endAmount) throw new RangeError("the offer's NFT amount is malformed");
  const n = BigInt(nft.startAmount);
  if (n > BigInt(MAX_OFFER_QUANTITY)) throw new RangeError(`an offer buys at most ${MAX_OFFER_QUANTITY} NFTs`);
  if (n > 1n && nft.itemType === ERC721) throw new RangeError("an offer for one exact NFT buys one NFT");
  if (order.orderType !== (n > 1n ? OrderType.PARTIAL_OPEN : OrderType.FULL_OPEN)) throw new RangeError("the offer's order type does not match its quantity");
  for (const item of [...order.offer, ...order.consideration.slice(1)]) {
    if (!/^\d{1,78}$/.test(item.startAmount) || item.startAmount !== item.endAmount || BigInt(item.startAmount) % n !== 0n) throw new RangeError("an amount in the offer is not a whole multiple of its quantity");
  }
  return n;
}

/**
 * The same offer order with every amount divided by its quantity: what one
 * acceptance moves. For reading amounts only; it is not the signed order and
 * must never be hashed, signed or sent.
 */
export function offerPerNft(order: OrderComponentsJson): OrderComponentsJson {
  const n = offerQuantity(order);
  const per = <T extends { startAmount: string; endAmount: string }>(item: T): T => ({ ...item, startAmount: (BigInt(item.startAmount) / n).toString(), endAmount: (BigInt(item.endAmount) / n).toString() });
  return { ...order, offer: order.offer.map(per), consideration: order.consideration.map(per) };
}

export type OfferCheck =
  | { ok: true; priceWei: bigint; quantity: number; feeWei: bigint; royaltyWei: bigint; royaltyRecipient: string | null; sellerWei: bigint; criteriaRoot: string; endTime: number }
  | { ok: false; reason: string };

/**
 * Accepts only an order `buildOfferOrder` would have built for these terms:
 * it is rebuilt from the order's own fields and compared line by line, so
 * each line keeps its role (NFT, Hub fee, creator royalty) even when the fee
 * and the royalty go to one address.
 */
export function checkOfferOrder(
  order: OrderComponentsJson,
  expect: { chainId: number; collection: string; criteriaRoot: string; tokenId?: string; feeRecipient: string | null; feeBps: bigint; royalty?: CreatorRoyalty | null; nowSeconds: number; maxSeconds: number },
): OfferCheck {
  const total = order.offer[0]?.startAmount;
  if (!total || !/^\d{1,78}$/.test(total) || !/^\d{1,20}$/.test(order.startTime) || !/^\d{1,20}$/.test(order.endTime)) return { ok: false, reason: "malformed amounts or times" };
  let rebuilt: SeaportTypedData;
  let quantity: bigint;
  try {
    quantity = offerQuantity(order);
    rebuilt = buildOfferOrder({
      chainId: expect.chainId, offerer: order.offerer, token: expect.collection, criteriaRoot: expect.criteriaRoot, tokenId: expect.tokenId, priceWei: BigInt(total) / quantity, quantity: Number(quantity),
      feeRecipient: expect.feeRecipient, feeBps: expect.feeBps, royalty: expect.royalty, startTime: Number(order.startTime), endTime: Number(order.endTime),
      counter: BigInt(order.counter), salt: BigInt(order.salt), conduitKey: order.conduitKey as Hex,
    });
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "invalid order" };
  }
  const norm = (o: OrderComponentsJson) => JSON.stringify(o, (_k, v) => (typeof v === "string" ? v.toLowerCase() : v));
  if (norm(rebuilt.message) !== norm(order)) return { ok: false, reason: "the order is not the one the Hub builds for these terms" };
  const endTime = Number(order.endTime);
  if (endTime <= expect.nowSeconds) return { ok: false, reason: "order has expired" };
  if (endTime > expect.nowSeconds + expect.maxSeconds) return { ok: false, reason: "order lasts too long" };
  if (Number(order.startTime) > expect.nowSeconds + 60) return { ok: false, reason: "order is not active yet" };
  const priceWei = BigInt(total) / quantity;
  const feeWei = feeOn(priceWei, expect.feeBps);
  const royaltyWei = expect.royalty?.amountWei ?? 0n;
  const royaltyRecipient = royaltyWei > 0n ? expect.royalty!.recipient.toLowerCase() : null;
  return { ok: true, priceWei, quantity: Number(quantity), feeWei, royaltyWei, royaltyRecipient, sellerWei: priceWei - feeWei - royaltyWei, criteriaRoot: expect.criteriaRoot, endTime };
}

/**
 * The Seaport criteria root of a set of token IDs, and the proof for one of
 * them. Leaves are keccak256 of each ID as a uint256; pairs are hashed in
 * sorted order, as Seaport's CriteriaResolution verifies.
 */
export function tokenSetRoot(tokenIds: readonly (string | bigint)[]): string {
  return BigInt(merkleLayers(tokenIds, leaf).at(-1)![0]!).toString();
}
export function tokenSetProof(tokenIds: readonly (string | bigint)[], tokenId: string | bigint): Hex[] {
  return merkleProof(merkleLayers(tokenIds, leaf), leaf(tokenId));
}

const leaf = (id: string | bigint) => keccak256(encodeAbiParameters([{ type: "uint256" }], [BigInt(id)]));
function merkleProof(layers: Hex[][], target: Hex): Hex[] {
  let index = layers[0]!.indexOf(target);
  if (index < 0) throw new RangeError("that token is not in the set");
  const proof: Hex[] = [];
  for (const layer of layers.slice(0, -1)) {
    const sibling = layer[index ^ 1];
    if (sibling) proof.push(sibling);
    index >>= 1;
  }
  return proof;
}
function merkleLayers(tokenIds: readonly (string | bigint)[], toLeaf: (id: bigint) => Hex): Hex[][] {
  const leaves = [...new Set(tokenIds.map((id) => BigInt(id)))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map(toLeaf);
  if (!leaves.length) throw new RangeError("a token set needs at least one token");
  const layers = [leaves];
  while (layers.at(-1)!.length > 1) {
    const prev = layers.at(-1)!;
    const next: Hex[] = [];
    for (let i = 0; i < prev.length; i += 2) {
      const [a, b] = [prev[i]!, prev[i + 1]];
      next.push(b === undefined ? a : keccak256(`0x${(BigInt(a) < BigInt(b) ? [a, b] : [b, a]).map((h) => h.slice(2)).join("")}`));
    }
    layers.push(next);
  }
  return layers;
}

export const matchAbi = parseAbi([
  "struct OfferItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; }",
  "struct ConsiderationItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; address recipient; }",
  "struct OrderParameters { address offerer; address zone; OfferItem[] offer; ConsiderationItem[] consideration; uint8 orderType; uint256 startTime; uint256 endTime; bytes32 zoneHash; uint256 salt; bytes32 conduitKey; uint256 totalOriginalConsiderationItems; }",
  "struct AdvancedOrder { OrderParameters parameters; uint120 numerator; uint120 denominator; bytes signature; bytes extraData; }",
  "struct CriteriaResolver { uint256 orderIndex; uint8 side; uint256 index; uint256 identifier; bytes32[] criteriaProof; }",
  "struct FulfillmentComponent { uint256 orderIndex; uint256 itemIndex; }",
  "struct Fulfillment { FulfillmentComponent[] offerComponents; FulfillmentComponent[] considerationComponents; }",
  "function matchAdvancedOrders(AdvancedOrder[] orders, CriteriaResolver[] criteriaResolvers, Fulfillment[] fulfillments, address recipient) payable",
]);

export const matchParameters = (order: OrderComponentsJson) => ({
  offerer: order.offerer as Hex, zone: order.zone as Hex,
  offer: order.offer.map((i) => ({ itemType: i.itemType, token: i.token as Hex, identifierOrCriteria: BigInt(i.identifierOrCriteria), startAmount: BigInt(i.startAmount), endAmount: BigInt(i.endAmount) })),
  consideration: order.consideration.map((i) => ({ itemType: i.itemType, token: i.token as Hex, identifierOrCriteria: BigInt(i.identifierOrCriteria), startAmount: BigInt(i.startAmount), endAmount: BigInt(i.endAmount), recipient: i.recipient as Hex })),
  orderType: order.orderType, startTime: BigInt(order.startTime), endTime: BigInt(order.endTime), zoneHash: order.zoneHash as Hex,
  salt: BigInt(order.salt), conduitKey: order.conduitKey as Hex, totalOriginalConsiderationItems: BigInt(order.consideration.length),
});

/**
 * The seller's transaction accepting an offer order for one NFT they hold.
 * `proof` is empty for a collection offer, or the token-set proof for a trait offer.
 * An offer for several NFTs is filled 1/quantity: this NFT, and one NFT's share of each line.
 */
export function buildOfferAcceptance(input: {
  order: OrderComponentsJson;
  signature: string;
  seller: string;
  tokenId: string;
  proof?: Hex[];
  nowSeconds: number;
  salt: bigint;
}): { to: Hex; data: Hex; value: "0" } {
  const o = input.order;
  const nft = o.consideration[0]!;
  // A partial order is filled one NFT's share at a time (its NFT line's amount is how many it buys); any other order whole.
  const partial = o.orderType === OrderType.PARTIAL_OPEN || o.orderType === OrderType.PARTIAL_RESTRICTED;
  const quantity = partial ? offerQuantity(o) : 1n;
  if (!partial && nft.startAmount !== "1") throw new RangeError("an order filled whole must ask for exactly one NFT");
  // The seller's side: their NFT, through the same conduit, asking nothing.
  // Seaport needs no signature from the caller's own order.
  const mirror: OrderComponentsJson = {
    offerer: input.seller, zone: zeroAddress,
    offer: [{ itemType: ERC721, token: nft.token, identifierOrCriteria: input.tokenId, startAmount: "1", endAmount: "1" }],
    consideration: [], orderType: OrderType.FULL_OPEN, startTime: String(input.nowSeconds - 60), endTime: String(input.nowSeconds + 3_600),
    zoneHash: zeroHash, salt: input.salt.toString(), conduitKey: o.conduitKey, counter: "0",
  };
  const fulfillments = [{ offerComponents: [{ orderIndex: 1n, itemIndex: 0n }], considerationComponents: [{ orderIndex: 0n, itemIndex: 0n }] }];
  // Each fee line is paid from the buyer's WETH; whatever is left goes to the seller as the recipient.
  for (let i = 1; i < o.consideration.length; i += 1) fulfillments.push({ offerComponents: [{ orderIndex: 0n, itemIndex: 0n }], considerationComponents: [{ orderIndex: 0n, itemIndex: BigInt(i) }] });
  const data = encodeFunctionData({
    abi: matchAbi,
    functionName: "matchAdvancedOrders",
    args: [
      [
        { parameters: matchParameters(o), numerator: 1n, denominator: quantity, signature: input.signature as Hex, extraData: "0x" },
        { parameters: matchParameters(mirror), numerator: 1n, denominator: 1n, signature: "0x", extraData: "0x" },
      ],
      nft.itemType === ERC721_WITH_CRITERIA ? [{ orderIndex: 0n, side: 1, index: 0n, identifier: BigInt(input.tokenId), criteriaProof: input.proof ?? [] }] : [],
      fulfillments,
      input.seller as Hex,
    ],
  });
  return { to: SEAPORT_ADDRESS, data, value: "0" };
}
