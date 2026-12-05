import { isPrunedHistory, wrappedEtherOf } from "./chain.ts";
import { chainOf, usesOrderBooks } from "../public/chains.js";
import { type Address, type Hex, createPublicClient, decodeEventLog, getAbiItem, http, parseAbi, toEventSelector, zeroAddress } from "viem";
import type { SyncConfig } from "./collections.ts";
import { type Env, rpcFor } from "./env.ts";
import { NFTX_V2_ZAP, NFTX_V4_FLETH, NFTX_V4_LOCKER, UNISWAP_V4_MANAGER, WETH } from "./purchases.ts";
import { CRYPTOPUNKS } from "./sources/punks.ts";

/**
 * What happened to a collection's NFTs, read from the chain: sales, mints,
 * transfers and burns.
 *
 * Nothing here comes from a marketplace's API. A collection's own Transfer
 * logs say which NFTs moved. For each transaction that moved one, the
 * receipt's other logs say whether a venue this file knows settled a trade in
 * it, and at what price:
 *
 *   Seaport 1.1 to 1.6   OrderFulfilled, which lists every item both sides gave
 *   NFTX V2              the Marketplace Zap's Buy and Sell, beside the vault's
 *                        own Redeemed and Minted
 *   NFTX V4              the Locker's TokenRedeem and TokenDeposit, priced by
 *                        the flETH the pool manager took or paid for the swap
 *   Payment Processor    BuyListingERC721 and AcceptOfferERC721
 *   CryptoPunks          PunkBought, from the 2017 contract itself
 *
 * Venue events count only when they come from the addresses below, so a
 * contract that imitates one cannot write a price into the log. A sale
 * settled anywhere else (LooksRare, X2Y2, Sudoswap, a private swap) is
 * recorded as a transfer: the NFT did move, and no price is claimed for it.
 *
 * A sale's price is what the buyer paid, venue fees and royalties included.
 * A sale into a pool is priced at what the seller received. When one payment
 * bought several NFTs the event does not say how it divides, so each gets an
 * equal share and `quantity` says how many shared it.
 *
 * The event shapes were checked against mainnet receipts on 18 November 2026
 * (test/activity-fixtures.ts holds them): the owner's three Space Poggers
 * purchases, whose amounts match docs/purchase-verification-2026-11-16.md to
 * the wei, a sale into the V4 pool, and two Payment Processor fills.
 */

export type ActivityType = "sale" | "mint" | "transfer" | "burn";
export type ActivityVenue = "opensea" | "seaport" | "nftx-v2" | "nftx-v4" | "punks" | "payment-processor";
export const ACTIVITY_TYPES: readonly ActivityType[] = ["sale", "mint", "transfer", "burn"];

export interface ActivityEvent {
  block: number;
  /** The log index of the NFT's first movement in the transaction. With the block, it identifies the event. */
  logIndex: number;
  tx: string;
  /** Unix seconds: the block's own time. */
  ts: number;
  tokenId: string;
  type: ActivityType;
  from: string;
  to: string;
  venue: ActivityVenue | null;
  /** buy: a listing was bought, or an NFT bought from a pool. sell: an offer was accepted, or an NFT sold into a pool. */
  side: "buy" | "sell" | null;
  /** Null for anything but a priced trade. A punk bid accepted before its price could be read is a sale with no price. */
  priceWei: string | null;
  /** "ETH", "WETH", or the address of another token. */
  currency: string | null;
  /** How many NFTs shared the payment this price is an equal share of. */
  quantity: number;
}

/** A log as an Ethereum RPC returns it. */
export interface RawLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber?: string | null;
  logIndex?: string | null;
  transactionHash?: string | null;
  blockTimestamp?: string | null;
  removed?: boolean;
}

export const SEAPORT_DEPLOYMENTS = new Set([
  "0x00000000006c3852cbef3e08e8df289169ede581", // 1.1
  "0x00000000000006c7676171937c444f6bde3d6282", // 1.2
  "0x0000000000000ad24e80fd803c6ac37206a45f15", // 1.3
  "0x00000000000001ad428e4906ae43d8f9852d0dd6", // 1.4
  "0x00000000000000adc04c56bf30ac9d3c0aaf14dc", // 1.5
  "0x0000000000000068f116a894984e2db1123eb395", // 1.6
]);
/** "OpenSea: Fees 3". A Seaport fill that pays it went through OpenSea. */
const OPENSEA_FEES = "0x0000a26b00c1f0df003000390027140000faa719";
const PAYMENT_PROCESSOR = "0x9a1d00bed7cd04bcda516d721a596eb22aac6834";
const ONE_TOKEN = 10n ** 18n;

const erc721Abi = parseAbi(["event Transfer(address indexed from,address indexed to,uint256 indexed id)"]);
const seaportAbi = parseAbi([
  "event OrderFulfilled(bytes32 orderHash,address indexed offerer,address indexed zone,address recipient,(uint8 itemType,address token,uint256 identifier,uint256 amount)[] offer,(uint8 itemType,address token,uint256 identifier,uint256 amount,address recipient)[] consideration)",
]);
const zapV2Abi = parseAbi([
  "event Buy(uint256 count,uint256 ethSpent,address to)",
  "event Sell(uint256 count,uint256 ethReceived,address to)",
]);
const vaultV2Abi = parseAbi([
  "event Redeemed(uint256[] nftIds,uint256[] specificIds,address to)",
  "event Minted(uint256[] nftIds,uint256[] amounts,address to)",
]);
const lockerAbi = parseAbi([
  "event TokenRedeem(address indexed collection,uint256[] tokenIds,address redeemer,address recipient)",
  "event TokenDeposit(address indexed collection,uint256[] tokenIds,address depositor,address recipient)",
]);
const managerAbi = parseAbi(["event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)"]);
const erc20Abi = parseAbi(["event Transfer(address indexed from,address indexed to,uint256 value)"]);
const processorAbi = parseAbi([
  "event BuyListingERC721(address indexed buyer,address indexed seller,address indexed tokenAddress,address beneficiary,address paymentCoin,uint256 tokenId,uint256 salePrice)",
  "event AcceptOfferERC721(address indexed seller,address indexed buyer,address indexed tokenAddress,address beneficiary,address paymentCoin,uint256 tokenId,uint256 salePrice)",
]);
const punkAbi = parseAbi([
  "event Assign(address indexed to,uint256 punkIndex)",
  "event Transfer(address indexed from,address indexed to,uint256 value)",
  "event PunkTransfer(address indexed from,address indexed to,uint256 punkIndex)",
  "event PunkBought(uint256 indexed punkIndex,uint256 value,address indexed fromAddress,address indexed toAddress)",
  "function punkBids(uint256) view returns (bool hasBid,uint256 punkIndex,address bidder,uint256 value)",
]);

const TRANSFER = toEventSelector("Transfer(address,address,uint256)");
const ORDER_FULFILLED = toEventSelector(getAbiItem({ abi: seaportAbi, name: "OrderFulfilled" }));
const ZAP_BUY = toEventSelector(getAbiItem({ abi: zapV2Abi, name: "Buy" }));
const ZAP_SELL = toEventSelector(getAbiItem({ abi: zapV2Abi, name: "Sell" }));
const VAULT_REDEEMED = toEventSelector(getAbiItem({ abi: vaultV2Abi, name: "Redeemed" }));
const VAULT_MINTED = toEventSelector(getAbiItem({ abi: vaultV2Abi, name: "Minted" }));
const LOCKER_REDEEM = toEventSelector(getAbiItem({ abi: lockerAbi, name: "TokenRedeem" }));
const LOCKER_DEPOSIT = toEventSelector(getAbiItem({ abi: lockerAbi, name: "TokenDeposit" }));
const MANAGER_SWAP = toEventSelector(getAbiItem({ abi: managerAbi, name: "Swap" }));
const BUY_LISTING = toEventSelector(getAbiItem({ abi: processorAbi, name: "BuyListingERC721" }));
const ACCEPT_OFFER = toEventSelector(getAbiItem({ abi: processorAbi, name: "AcceptOfferERC721" }));
const PUNK_ASSIGN = toEventSelector(getAbiItem({ abi: punkAbi, name: "Assign" }));
const PUNK_TRANSFER = toEventSelector(getAbiItem({ abi: punkAbi, name: "PunkTransfer" }));
const PUNK_BOUGHT = toEventSelector(getAbiItem({ abi: punkAbi, name: "PunkBought" }));

/** One movement of one NFT inside a transaction. */
interface Hop {
  tokenId: string;
  from: string;
  to: string;
  logIndex: number;
}

/** A trade a venue settled for one NFT. */
interface Fill {
  tokenId: string;
  venue: ActivityVenue;
  side: "buy" | "sell";
  /** A standing listing or a standing offer: a matched pair is one trade. */
  kind: "listing" | "offer";
  /** The payment the NFTs shared. Null when the venue logged a sale without its price. */
  totalWei: bigint | null;
  quantity: number;
  currency: string | null;
  /** The parties the venue names, used to find which movement this trade was. */
  seller?: string;
  buyer?: string;
}

const lower = (value: string) => value.toLowerCase();
const index = (log: RawLog) => Number(BigInt(log.logIndex ?? "0x0"));
/** A payment token by name: the chain's own wrapped ether is "WETH" (public/chains.js); anything else is its address. */
const coin = (token: string, wrapped: string = WETH) => (lower(token) === zeroAddress ? "ETH" : lower(token) === wrapped ? "WETH" : lower(token));

function decode<const abi extends readonly unknown[]>(abi: abi, log: RawLog) {
  try {
    return decodeEventLog({ abi, topics: log.topics as [Hex, ...Hex[]], data: log.data as Hex, strict: true });
  } catch {
    return null; // Another contract's event with the same first topic.
  }
}

/** Every trade of this collection's NFTs that a known venue settled in these logs. */
function venueFills(collection: string, logs: RawLog[], hops: Hop[], wrapped: string = WETH): Fill[] {
  const fills: Fill[] = [];
  const isNft = (item: { itemType: number }) => item.itemType === 2 || item.itemType === 3;
  const isPayment = (item: { itemType: number }) => item.itemType === 0 || item.itemType === 1;
  /** The amount paid, when every payment item is the same coin. */
  const paid = (items: readonly { token: string; amount: bigint }[]) => {
    const coins = new Set(items.map((item) => lower(item.token)));
    if (items.length === 0 || coins.size !== 1) return null;
    return { totalWei: items.reduce((sum, item) => sum + item.amount, 0n), currency: coin(items[0]!.token, wrapped) };
  };

  for (const log of logs) {
    const emitter = lower(log.address);
    const topic = log.topics[0];

    if (topic === ORDER_FULFILLED && SEAPORT_DEPLOYMENTS.has(emitter)) {
      const event = decode(seaportAbi, log);
      if (!event) continue;
      const { offerer, recipient, offer, consideration } = event.args;
      const ours = (item: { itemType: number; token: string }) => isNft(item) && lower(item.token) === collection;
      const venue: ActivityVenue = consideration.some((item) => lower(item.recipient) === OPENSEA_FEES) ? "opensea" : "seaport";
      const offered = offer.filter(ours);
      if (offered.length > 0) {
        // A listing: the offerer sells, and the buyer pays every consideration item.
        const payment = paid(consideration.filter(isPayment));
        const quantity = offer.filter(isNft).length;
        for (const item of offered) {
          fills.push({
            tokenId: item.identifier.toString(), venue, side: "buy", kind: "listing", quantity,
            totalWei: payment?.totalWei ?? null, currency: payment?.currency ?? null,
            seller: lower(offerer), ...(lower(recipient) === zeroAddress ? {} : { buyer: lower(recipient) }),
          });
        }
      }
      const wanted = consideration.filter(ours);
      if (wanted.length > 0) {
        // An offer: the offerer buys, paying what it offered. Fees come out of that.
        const payment = paid(offer.filter(isPayment));
        const quantity = consideration.filter(isNft).length;
        for (const item of wanted) {
          fills.push({
            tokenId: item.identifier.toString(), venue, side: "sell", kind: "offer", quantity,
            totalWei: payment?.totalWei ?? null, currency: payment?.currency ?? null, buyer: lower(item.recipient),
          });
        }
      }
      continue;
    }

    if (emitter === PAYMENT_PROCESSOR && (topic === BUY_LISTING || topic === ACCEPT_OFFER)) {
      const event = decode(processorAbi, log);
      if (!event || lower(event.args.tokenAddress) !== collection) continue;
      const listing = event.eventName === "BuyListingERC721";
      fills.push({
        tokenId: event.args.tokenId.toString(), venue: "payment-processor", side: listing ? "buy" : "sell", kind: listing ? "listing" : "offer",
        totalWei: event.args.salePrice, quantity: 1, currency: coin(event.args.paymentCoin, wrapped), seller: lower(event.args.seller),
      });
      continue;
    }
  }

  // NFTX V4. The Locker says which NFTs left or entered the pool. Each NFT is
  // one whole collection token, bought or sold for flETH through the Uniswap
  // V4 pool manager. Whoever made the swap (a router; more than one is in use)
  // is named by the manager, and the flETH that router paid the manager, or
  // was paid by it, is the price, pool fees included. All three contracts are
  // fixed addresses, so no router has to be trusted. The swap must be the only
  // one in the transaction and move exactly as many tokens as NFTs moved.
  const locker = logs.flatMap((log) => {
    if (lower(log.address) !== NFTX_V4_LOCKER || (log.topics[0] !== LOCKER_REDEEM && log.topics[0] !== LOCKER_DEPOSIT)) return [];
    const event = decode(lockerAbi, log);
    return event && lower(event.args.collection) === collection ? [event] : [];
  });
  const swaps = logs.filter((log) => lower(log.address) === UNISWAP_V4_MANAGER && log.topics[0] === MANAGER_SWAP);
  if (locker.length === 1 && swaps.length === 1 && locker[0]!.args.tokenIds.length > 0) {
    const swap = decode(managerAbi, swaps[0]!);
    const ids = locker[0]!.args.tokenIds.map(String);
    const buying = locker[0]!.eventName === "TokenRedeem";
    const tokens = BigInt(ids.length) * ONE_TOKEN * (buying ? 1n : -1n);
    const legs = swap ? [swap.args.amount0, swap.args.amount1] : [];
    // One leg is the collection tokens; the other, of the opposite sign, is flETH.
    const whole = legs.findIndex((amount) => amount === tokens);
    if (swap && whole >= 0 && (buying ? legs[1 - whole]! < 0n : legs[1 - whole]! > 0n)) {
      const router = lower(swap.args.sender);
      let totalWei = 0n;
      for (const log of logs) {
        if (lower(log.address) !== NFTX_V4_FLETH || log.topics[0] !== TRANSFER || log.topics.length !== 3) continue;
        const moved = decode(erc20Abi, log);
        if (!moved) continue;
        const [from, to] = [lower(moved.args.from), lower(moved.args.to)];
        if (buying ? from === router && to === UNISWAP_V4_MANAGER : from === UNISWAP_V4_MANAGER && to === router) totalWei += moved.args.value;
      }
      if (totalWei > 0n) {
        for (const tokenId of ids) {
          fills.push({
            tokenId, venue: "nftx-v4", side: buying ? "buy" : "sell", kind: buying ? "listing" : "offer", totalWei, quantity: ids.length, currency: "ETH",
            ...(buying ? { seller: NFTX_V4_LOCKER } : { buyer: NFTX_V4_LOCKER }),
          });
        }
      }
    }
  }

  // NFTX V2. The Zap's Buy and Sell carry a count and an amount but not the
  // vault, so they are tied to this collection through the vault's own
  // Redeemed and Minted events: the count must equal every NFT redeemed (or
  // minted) in the transaction, and each must be an NFT this collection moved
  // out of (or into) the contract that logged it. One that does not match
  // means the Zap's event is about something else, and nothing is priced.
  const poolFills = (zapTopic: Hex, vaultTopic: Hex, side: "buy" | "sell"): Fill[] => {
    const calls = logs.filter((log) => lower(log.address) === NFTX_V2_ZAP && log.topics[0] === zapTopic);
    if (calls.length !== 1) return [];
    const call = decode(zapV2Abi, calls[0]!);
    if (!call) return [];
    const moved = logs.flatMap((log) => {
      if (log.topics[0] !== vaultTopic) return [];
      const event = decode(vaultV2Abi, log);
      return event ? [{ vault: lower(log.address), ids: event.args.nftIds.map(String) }] : [];
    });
    const count = moved.reduce((sum, item) => sum + item.ids.length, 0);
    if (count === 0 || BigInt(count) !== call.args.count) return [];
    const totalWei = call.eventName === "Buy" ? call.args.ethSpent : call.args.ethReceived;
    const found: Fill[] = [];
    for (const { vault, ids } of moved) {
      for (const tokenId of ids) {
        if (!hops.some((hop) => hop.tokenId === tokenId && (side === "buy" ? hop.from : hop.to) === vault)) return [];
        found.push({
          tokenId, venue: "nftx-v2", side, kind: side === "buy" ? "listing" : "offer", totalWei, quantity: count, currency: "ETH",
          ...(side === "buy" ? { seller: vault } : { buyer: vault }),
        });
      }
    }
    return found;
  };
  fills.push(...poolFills(ZAP_BUY, VAULT_REDEEMED, "buy"), ...poolFills(ZAP_SELL, VAULT_MINTED, "sell"));
  return fills;
}

/** Two fills that are one trade: a listing matched against an offer. The buyer's total is the larger. */
function merge(a: Fill, b: Fill): Fill {
  const larger = (b.totalWei ?? -1n) > (a.totalWei ?? -1n) ? b : a;
  const matched = a.kind !== b.kind;
  return {
    ...larger,
    // Only a listing can be priced in ETH itself; an offer has to be a token.
    side: matched ? (larger.currency === "ETH" ? "buy" : "sell") : larger.side,
    seller: a.seller ?? b.seller,
    buyer: a.buyer ?? b.buyer,
  };
}

/**
 * Turns one NFT's movements in a transaction, and the trades venues settled
 * for it, into events. A trade is matched to the movement between its
 * parties. An NFT that passed through a router on the way to its buyer is one
 * sale, from the seller to whoever held it at the end.
 */
function settle(hops: Hop[], fills: Fill[], meta: { block: number; ts: number; tx: string }): ActivityEvent[] {
  const assigned = new Map<number, Fill>();
  for (const fill of fills) {
    let at = hops.findIndex((hop) => fill.seller !== undefined && hop.from === fill.seller);
    if (at < 0) at = hops.findIndex((hop) => fill.buyer !== undefined && hop.to === fill.buyer);
    if (at < 0) at = hops.findIndex((_, i) => !assigned.has(i));
    if (at < 0) at = 0;
    const existing = assigned.get(at);
    assigned.set(at, existing ? merge(existing, fill) : fill);
  }
  const event = (first: Hop, last: Hop, settled: Fill | undefined): ActivityEvent => {
    const priced = settled !== undefined && settled.totalWei !== null && settled.totalWei > 0n && settled.quantity > 0;
    // A venue moving an NFT for nothing (an NFT-for-NFT swap, a zero-price
    // fill) is a transfer. Only a punk's accepted bid is a sale before its
    // price is known: the 2017 contract does not log it.
    const fill = priced || (settled?.venue === "punks" && settled.totalWei === null) ? settled : undefined;
    return {
      block: meta.block, logIndex: first.logIndex, tx: meta.tx, ts: meta.ts, tokenId: first.tokenId,
      type: first.from === zeroAddress ? "mint" : last.to === zeroAddress ? "burn" : fill ? "sale" : "transfer",
      from: first.from, to: last.to,
      venue: fill?.venue ?? null, side: fill?.side ?? null,
      priceWei: priced ? (fill!.totalWei! / BigInt(fill!.quantity)).toString() : null,
      currency: priced ? fill!.currency : null,
      quantity: fill?.quantity ?? 1,
    };
  };
  // At most one trade: every movement is part of the same journey.
  if (assigned.size <= 1) return [event(hops[0]!, hops.at(-1)!, [...assigned.values()][0])];
  return hops.map((hop, i) => event(hop, hop, assigned.get(i)));
}

function byToken(hops: Hop[]): Map<string, Hop[]> {
  const grouped = new Map<string, Hop[]>();
  for (const hop of hops) grouped.set(hop.tokenId, [...(grouped.get(hop.tokenId) ?? []), hop]);
  return grouped;
}

/** This collection's ERC-721 movements among a transaction's logs, in order. */
export function transferHops(collection: string, logs: RawLog[]): Hop[] {
  const address = lower(collection);
  const hops: Hop[] = [];
  for (const log of logs) {
    // An ERC-20 Transfer has the same first topic and three topics, not four.
    if (log.removed || lower(log.address) !== address || log.topics[0] !== TRANSFER || log.topics.length !== 4) continue;
    const event = decode(erc721Abi, log);
    if (event) hops.push({ tokenId: event.args.id.toString(), from: lower(event.args.from), to: lower(event.args.to), logIndex: index(log) });
  }
  return hops.sort((a, b) => a.logIndex - b.logIndex);
}

/** True when a transaction's movements need no receipt: nothing but mints and burns. */
export function needsReceipt(hops: Hop[]): boolean {
  return hops.some((hop) => hop.from !== zeroAddress && hop.to !== zeroAddress);
}

/**
 * The events in one transaction for an ERC-721 collection. `logs` is the whole
 * receipt, or just the collection's own logs when nothing but mints and burns
 * happened.
 */
export function classifyTransaction(collection: string, logs: RawLog[], meta: { block: number; ts: number; tx: string }, chainId = 1): ActivityEvent[] {
  const address = lower(collection);
  const hops = transferHops(address, logs);
  if (hops.length === 0) return [];
  const fills = venueFills(address, logs.filter((log) => !log.removed), hops, chainId === 1 ? WETH : wrappedEtherOf(chainId));
  const events: ActivityEvent[] = [];
  for (const [tokenId, moves] of byToken(hops)) events.push(...settle(moves, fills.filter((fill) => fill.tokenId === tokenId), meta));
  return events.sort((a, b) => a.logIndex - b.logIndex);
}

/** A punk whose bid was accepted: the 2017 contract logs that sale with a zero price. */
export interface PunkBidLookup {
  /** Position in the events array. */
  event: number;
  punkIndex: string;
  buyer: string;
}

/**
 * The events in one transaction for the 2017 CryptoPunks contract, from its
 * own logs.
 *
 * buyPunk logs PunkBought with the price. acceptBidForPunk clears the bid
 * before logging, so its PunkBought has a zero price and a zero buyer: the
 * buyer is in the Transfer logged just before it, and the price has to be
 * read from the contract as it stood a block earlier (`bids`). A PunkBought at
 * zero to a named buyer is how wrappers and vaults take a punk, and is a
 * transfer.
 */
export function classifyPunkTransaction(logs: RawLog[], meta: { block: number; ts: number; tx: string }): { events: ActivityEvent[]; bids: PunkBidLookup[] } {
  const hops: Hop[] = [];
  const fills: (Fill & { at: number })[] = [];
  let moved: { from: string; to: string } | null = null;
  for (const log of [...logs].sort((a, b) => index(a) - index(b))) {
    if (log.removed || lower(log.address) !== CRYPTOPUNKS) continue;
    const topic = log.topics[0];
    if (topic === TRANSFER && log.topics.length === 3) {
      const event = decode(punkAbi, log);
      if (event?.eventName === "Transfer") moved = { from: lower(event.args.from), to: lower(event.args.to) };
    } else if (topic === PUNK_ASSIGN) {
      const event = decode(punkAbi, log);
      if (event?.eventName === "Assign") hops.push({ tokenId: event.args.punkIndex.toString(), from: zeroAddress, to: lower(event.args.to), logIndex: index(log) });
    } else if (topic === PUNK_TRANSFER) {
      const event = decode(punkAbi, log);
      if (event?.eventName === "PunkTransfer") hops.push({ tokenId: event.args.punkIndex.toString(), from: lower(event.args.from), to: lower(event.args.to), logIndex: index(log) });
    } else if (topic === PUNK_BOUGHT) {
      const event = decode(punkAbi, log);
      if (event?.eventName !== "PunkBought") continue;
      const tokenId = event.args.punkIndex.toString();
      const seller = lower(event.args.fromAddress);
      const named = lower(event.args.toAddress);
      const accepted = event.args.value === 0n && named === zeroAddress;
      const buyer = accepted ? (moved?.from === seller ? moved.to : null) : named;
      if (buyer === null) continue; // An accepted bid with no Transfer before it: not something the contract can log.
      hops.push({ tokenId, from: seller, to: buyer, logIndex: index(log) });
      if (event.args.value > 0n || accepted) {
        fills.push({
          at: hops.length - 1, tokenId, venue: "punks", side: accepted ? "sell" : "buy", kind: accepted ? "offer" : "listing",
          totalWei: accepted ? null : event.args.value, quantity: 1, currency: accepted ? null : "ETH", seller, buyer,
        });
      }
    }
  }
  const events: ActivityEvent[] = [];
  const bids: PunkBidLookup[] = [];
  for (const [tokenId, moves] of byToken(hops)) {
    const own = fills.filter((fill) => fill.tokenId === tokenId);
    // A punk's movements are settled one by one when it traded more than once.
    const settled = own.length <= 1
      ? settle(moves, own, meta)
      : moves.flatMap((hop) => settle([hop], own.filter((fill) => hops[fill.at] === hop), meta));
    for (const event of settled) {
      if (event.type === "sale" && event.side === "sell" && event.priceWei === null) bids.push({ event: events.length, punkIndex: tokenId, buyer: event.to });
      events.push(event);
    }
  }
  return { events, bids };
}

// ---------------------------------------------------------------- reading

/** A sale counts once the chain is this many blocks past it. */
export const CONFIRMATIONS = 3;
/** About thirty days of blocks: how far back a new log starts. */
export const BACKFILL_BLOCKS = 216_000;
/**
 * Blocks re-read behind the cursor once it has caught up. Shared RPC
 * endpoints answer from several nodes, and one a block or two behind returns
 * no logs for blocks it has not seen; reading them again costs nothing and
 * fills such a gap. It also picks up a block that replaced another.
 */
const OVERLAP = 12;
const FIRST_WINDOW = 10_000;
const MAX_WINDOW = 50_000;
const MIN_WINDOW = 50;
/**
 * Receipts fetched per pass, and how many at once. Kept low: every book
 * shares one public endpoint with the sell estimates and the catalogue, and
 * that endpoint refuses bursts. A long backlog takes hours; its newest
 * transactions are priced first.
 */
const RECEIPTS_PER_PASS = 12;
const RECEIPTS_AT_ONCE = 2;
/** A receipt that never arrives belongs to a transaction the chain dropped. */
export const MAX_ATTEMPTS = 40;

export interface ActivityState {
  /** The next block to read. Every block from `start` up to it has been read. */
  next: number;
  /** The oldest block this log covers. */
  start: number;
  /** Blocks asked for at a time while catching up. */
  window: number;
  /** The newest block the last pass saw. */
  head: number;
  /**
   * Blocks this log has not read because the RPC answered that it no longer keeps their logs
   * (only on a chain whose public node prunes them: public/chains.js). Read later by an RPC that
   * can serve them; the page names the two blocks meanwhile.
   */
  gap?: { from: number; to: number };
}

/** How far back to begin when the RPC has pruned older logs: inside the 10,000 blocks the public Sepolia node kept. */
export const PRUNED_RESTART_BLOCKS = 8_000;

export interface PendingTransaction {
  tx: string;
  block: number;
  ts: number;
  attempts: number;
}

/** Where events are kept. Implemented over the book's SQLite in activity-store.ts. */
export interface ActivitySink {
  known(tx: string): boolean;
  add(events: ActivityEvent[]): void;
  defer(tx: string, block: number, ts: number): void;
  pending(limit: number): PendingTransaction[];
  resolve(tx: string, events: ActivityEvent[]): void;
  retry(tx: string): void;
  save(state: ActivityState): void;
}

export interface ActivityChain {
  head(): Promise<number>;
  logs(from: number, to: number): Promise<RawLog[]>;
  /** Null while the node has not seen the transaction. */
  receipt(tx: string): Promise<{ status?: string | null; blockNumber?: string | null; logs: RawLog[] } | null>;
  blockTime(block: number): Promise<number>;
  punkBid(punkIndex: string, block: number): Promise<{ bidder: string; valueWei: bigint } | null>;
}

const hex = (n: number) => `0x${n.toString(16)}`;

export function activityChain(env: Env, config: SyncConfig): ActivityChain {
  const rpc = rpcFor(env, config.chainId);
  if (!rpc || !usesOrderBooks(config.chainId)) throw new Error("Activity is read on Ethereum and the Sepolia test network only.");
  // A shared endpoint answers 429 to a burst and asks for a few milliseconds' wait.
  const client = createPublicClient({ transport: http(rpc.url, { timeout: 10_000, retryCount: 2, retryDelay: 250 }) });
  const address = lower(config.collection) as Address;
  const topics = config.standard === "punks"
    ? [[TRANSFER, PUNK_ASSIGN, PUNK_TRANSFER, PUNK_BOUGHT]]
    : [[TRANSFER]];
  return {
    head: async () => Number(await client.request({ method: "eth_blockNumber" })),
    logs: async (from, to) =>
      (await client.request({ method: "eth_getLogs", params: [{ address, fromBlock: hex(from) as Hex, toBlock: hex(to) as Hex, topics: topics as never }] })) as unknown as RawLog[],
    receipt: async (tx) =>
      (await client.request({ method: "eth_getTransactionReceipt", params: [tx as Hex] })) as unknown as Awaited<ReturnType<ActivityChain["receipt"]>>,
    blockTime: async (block) => Number((await client.getBlock({ blockNumber: BigInt(block) })).timestamp),
    punkBid: async (punkIndex, block) => {
      const [hasBid, , bidder, value] = await client.readContract({ address, abi: punkAbi, functionName: "punkBids", args: [BigInt(punkIndex)], blockNumber: BigInt(block) });
      return hasBid ? { bidder: lower(bidder), valueWei: value } : null;
    },
  };
}

/** A transaction's events, from its receipt. Throws when the receipt, or a punk bid, cannot be read yet. */
async function eventsOf(chain: ActivityChain, config: SyncConfig, pending: PendingTransaction): Promise<ActivityEvent[] | null> {
  const receipt = await chain.receipt(pending.tx);
  if (!receipt) return null;
  if (receipt.status && receipt.status !== "0x1") return [];
  const block = receipt.blockNumber ? Number(BigInt(receipt.blockNumber)) : pending.block;
  // The time is the block's own. If the transaction moved to another block, ask for that one's.
  const meta = { block, ts: block === pending.block ? pending.ts : await chain.blockTime(block), tx: pending.tx };
  if (config.standard !== "punks") return classifyTransaction(config.collection, receipt.logs, meta, config.chainId);
  const { events, bids } = classifyPunkTransaction(receipt.logs, meta);
  for (const lookup of bids) {
    // The bid as it stood before the block that accepted it.
    const bid = await chain.punkBid(lookup.punkIndex, block - 1);
    const event = events[lookup.event]!;
    if (bid && bid.bidder === lookup.buyer && bid.valueWei > 0n) {
      event.priceWei = bid.valueWei.toString();
      event.currency = "ETH";
    }
  }
  return events;
}

/**
 * One pass: read the next stretch of the chain for this collection's logs,
 * then price up to twelve waiting transactions from their receipts,
 * newest first. Called once a minute by the book. Stopping at any point preserves progress: the
 * cursor moves only after a stretch's transactions are recorded or waiting.
 */
export async function advanceActivity(chain: ActivityChain, config: SyncConfig, state: ActivityState | null, sink: ActivitySink): Promise<ActivityState> {
  const head = await chain.head();
  const target = head - CONFIRMATIONS;
  const start = Math.max(0, target - BACKFILL_BLOCKS);
  let current: ActivityState = state ? { ...state, head } : { next: start, start, window: FIRST_WINDOW, head };

  const prunes = chainOf(config.chainId)?.prunedLogs === true;
  // A stretch's transactions: mints and burns are complete as they are; anything else waits for its receipt.
  const take = async (logs: RawLog[]) => {
    const grouped = new Map<string, RawLog[]>();
    for (const log of logs) grouped.set(log.transactionHash!, [...(grouped.get(log.transactionHash!) ?? []), log]);
    const times = new Map<number, number>();
    for (const [tx, own] of grouped) {
      if (sink.known(tx)) continue;
      const block = Number(BigInt(own[0]!.blockNumber!));
      if (!times.has(block)) times.set(block, own[0]!.blockTimestamp ? Number(BigInt(own[0]!.blockTimestamp)) : await chain.blockTime(block));
      const ts = times.get(block)!;
      const direct = config.standard !== "punks" && !needsReceipt(transferHops(config.collection, own));
      if (direct) sink.add(classifyTransaction(config.collection, own, { block, ts, tx }, config.chainId));
      else sink.defer(tx, block, ts);
    }
  };

  if (current.next <= target) {
    const caughtUp = target - current.next < OVERLAP * 4;
    const from = caughtUp ? Math.max(current.start, current.next - OVERLAP) : current.next;
    const to = Math.min(target, from + current.window - 1);
    let logs: RawLog[];
    try {
      logs = (await chain.logs(from, to)).filter((log) => !log.removed && log.transactionHash && log.blockNumber);
    } catch (error) {
      if (prunes && isPrunedHistory(error, config.chainId)) {
        // The node no longer keeps these logs, and asking again will not change that: the log goes on
        // where the node still answers and records the blocks it skipped, to be read later.
        const restart = target - PRUNED_RESTART_BLOCKS;
        // Far behind: go on where the node still keeps logs. Already there and still refused: halve the distance.
        const later = current.next < restart ? restart : current.next + Math.max(1, Math.ceil((target - current.next) / 2));
        const gap = { from: current.gap ? Math.min(current.gap.from, current.next) : current.next, to: Math.max(current.gap?.to ?? 0, later - 1) };
        current = { ...current, next: later, window: Math.min(current.window, FIRST_WINDOW), gap };
        sink.save(current);
        return current;
      }
      // Too wide a range, or too many logs in it: ask for less next time.
      sink.save({ ...current, window: Math.max(MIN_WINDOW, Math.floor(current.window / 4)) });
      throw error;
    }
    await take(logs);
    const window = logs.length > 1_500 ? Math.max(MIN_WINDOW, Math.floor(current.window / 2))
      : logs.length < 300 ? Math.min(MAX_WINDOW, current.window * 2) : current.window;
    current = { ...current, next: to + 1, window };
    sink.save(current);
  }

  // Up to the target: one window of the skipped blocks, oldest first, in every pass, whether or not the
  // head moved. On a live chain every pass has new blocks, so a gap read only when there were none
  // would never be read. An RPC that keeps the blocks (an archive node set as RPC_URL) fills the gap;
  // one that does not leaves it as it is. One window a pass, after the live tail: neither starves the other.
  // The read takes the place of one receipt, so a pass asks for no more than it did.
  let receipts = RECEIPTS_PER_PASS;
  let gapFailed: unknown;
  if (current.gap && current.next > target) {
    const { gap } = current;
    const to = Math.min(gap.to, gap.from + Math.min(current.window, FIRST_WINDOW) - 1);
    receipts -= 1;
    let logs: RawLog[] | null = null;
    try { logs = (await chain.logs(gap.from, to)).filter((log) => !log.removed && log.transactionHash && log.blockNumber); }
    // A refusal is the node's answer for these blocks. Another failure is reported after this pass's receipts.
    catch (error) { if (!isPrunedHistory(error, config.chainId)) gapFailed = error; }
    if (logs) {
      await take(logs);
      const { gap: _filled, ...rest } = current;
      current = to >= gap.to ? rest : { ...current, gap: { from: to + 1, to: gap.to } };
      sink.save(current);
    }
  }

  const waiting = sink.pending(receipts);
  let failed: unknown;
  const worker = async () => {
    for (let pending = waiting.shift(); pending !== undefined && failed === undefined; pending = waiting.shift()) {
      try {
        const events = await eventsOf(chain, config, pending);
        // No receipt: the node has not seen it, or the chain dropped it. Counted, and given up on in the end.
        if (events === null) sink.retry(pending.tx);
        else sink.resolve(pending.tx, events);
      } catch (error) {
        // The endpoint failed, not the transaction: leave the rest for the next pass.
        failed = error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(RECEIPTS_AT_ONCE, waiting.length) }, worker));
  if (failed !== undefined) throw failed;
  if (gapFailed !== undefined) throw gapFailed;
  return current;
}
