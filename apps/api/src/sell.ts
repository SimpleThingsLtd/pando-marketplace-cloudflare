// Selling one NFT now, into the best offer for it across venues.
//
// Nothing here signs or sends. For an NFT a wallet holds, this lists every
// offer it could sell into, ranked by what the seller receives after every
// venue fee and royalty, before gas:
//
// - Hub offers (hub-offers.ts, Seaport 1.6).
// - OpenSea collection offers (read into the book by sources/opensea-offers.ts)
//   and OpenSea offers on this one NFT. OpenSea's offer fulfillment data API
//   builds the Seaport 1.6 call, with the seller as fulfiller. No Hub fee:
//   OpenSea has not given written permission for commercial use of its API.
// - NFTX V2 and V4 pools with a recorded sell rehearsal,
//   through NFTX's own Zaps: V2 NFTXMarketplaceZap.mintAndSell721, V4
//   NFTXZap.sellNFTForETH. No Hub fee yet: taking one needs the sale and the
//   fee payment in one atomic batch from the seller's account
//   (docs/cryptopunks-nftx-2026-11-17.md), which is not built.
//
// Reviewing one option takes a fresh quote, checks the seller still holds the
// NFT, returns the approval the seller needs (if any) as its own wallet step,
// and simulates the sale from the seller's own account at one block
// (eth_simulateV1). The simulation must move this NFT, and only this NFT, out
// of the seller's wallet and raise the seller's WETH or ETH by exactly the
// amount shown. An option that fails is reported, and the browser moves on to
// the next one.

import { reviewedCollectionsPhrase } from "./chain.ts";
import { orderClient } from "./chain.ts";
import { chainHasVenue, shownCurrency } from "../public/chains.js";
import {
  coerceAbiValue,
  type FulfillmentTransaction,
  type HubEvent,
  matchAbi,
  OPENSEA_CONDUIT_ADDRESS,
  OPENSEA_CONDUIT_KEY,
  SEAPORT_ADDRESS,
  seaportAbi,
  WETH_ADDRESS,
} from "@hub/shared";
import {
  type Abi,
  type AbiFunction,
  type Address,
  type Hex,
  concatHex,
  createPublicClient,
  decodeAbiParameters,
  encodeFunctionData,
  http,
  parseAbi,
  toHex,
  zeroAddress,
  zeroHash,
} from "viem";
import { z } from "zod";
import type { CollectionRecord } from "./collections.ts";
import { bookFor, type Env, rpcFor, venueEnabled } from "./env.ts";
import { etherLogReader } from "./ether-logs.ts";
import { acceptOffer as acceptHubOffer, compareSellerProceeds, listOffers, offerRoute, saleReviewExpiry } from "./hub-offers.ts";
import { listingRoute, listingWallet } from "./listings.ts";
import { NFTX_V2_FACTORY, NFTX_V2_ZAP, NFTX_V4_ZAP, NFTX_V4_LOCKER } from "./purchases.ts";
import { fetchNftxV2Sell, fetchNftxV4Sell, fetchOnChainV4Sell, NFTX_V2_SELL_ID, NFTX_V4_SELL_ID, nftxSellVersions } from "./sources/nftx-sell.ts";
import { v4OnChain } from "./nftx-v4-onchain.ts";
import { inspectOpenSeaSale } from "../../../packages/shared/src/seaport-sale.ts";
import { orderHash } from "@hub/shared";
import { requireClearOrders } from "./order-limits.ts";
import { checkAtomicOpenSeaFill } from "./purchases-opensea.ts";
import { fetchBestNftOffer, fetchTokenOffers } from "./sources/opensea-offers.ts";
import { fetchOfferFulfillment } from "./sources/opensea.ts";

const WETH = WETH_ADDRESS[1]!.toLowerCase() as Address;
const lower = (value: string) => value.toLowerCase();
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const TRANSFER_SINGLE = "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62";
const TRANSFER_BATCH = "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb";
const APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const APPROVAL_FOR_ALL = "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31";
/**
 * An empty address the simulation gives a few bytes of code that return the
 * seller's ETH balance (PUSH20 seller, BALANCE, MSTORE, RETURN). Called just
 * before and just after the sale, at zero gas price, it measures the ETH the
 * sale paid the seller. It touches nothing the sale reads.
 */
export const BALANCE_READER = "0x0000000000000000000000000000000000005e11" as Address;
export const balanceReaderCode = (who: Address) => `0x73${who.slice(2)}3160005260206000f3` as Hex;

export class SellError extends Error { override name = "SellError"; }
const deny = (message: string): never => { throw new SellError(message); };

export type Venue = "hub" | "opensea" | "nftx-v2" | "nftx-v4";
const VENUES = ["hub", "opensea", "nftx-v2", "nftx-v4"] as const;

const uint = z.string().regex(/^(0|[1-9]\d{0,77})$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => lower(s) as Address).refine((s) => s !== zeroAddress, "expected a nonzero address");

export const SellOptionsInput = z.object({ seller: address });
export const SellReviewInput = z.object({
  seller: address,
  venue: z.enum(VENUES),
  /** A Hub or OpenSea order hash, or the NFTX book id. */
  id: z.union([z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform(lower), z.enum([NFTX_V2_SELL_ID, NFTX_V4_SELL_ID])]),
  /** How far an NFTX pool may move against the seller before the sale reverts. */
  slippageBps: z.number().int().min(0).max(500).default(100),
});

/** Whether a collection's NFTs can be sold here: reviewed Ethereum ERC-721 collections. */
export const sellSupported = (record: CollectionRecord) => listingRoute(record) !== null;

export type SellOption = {
  venue: Venue;
  id: string;
  /** collection: any NFT in it; token: this NFT only; pool: an NFTX pool buying any NFT in it. */
  scope: "collection" | "token" | "trait" | "pool";
  remainingQuantity?: number;
  label: string;
  /** What the buyer pays, or the pool's output. */
  grossWei: string;
  /** Venue fees and creator royalty, taken out of grossWei. */
  venueFeeWei: string;
  hubFeeWei: string;
  /** Sale proceeds after fee deductions, before gas. Indicative until reviewed. */
  sellerWei: string;
  /** Total received when a signed fee or royalty also pays the selling wallet. */
  walletProceedsWei?: string;
  expiresAt?: number | null;
  currency: "ETH" | "WETH";
  maker: string | null;
  /** A Hub offer's signed creator line, inside venueFeeWei: its amount and recipient. */
  royalty?: { amountWei: string; recipient: string };
};

function client(env: Env, chainId = 1) {
  return orderClient(env, chainId);
}
type Client = ReturnType<typeof client>;

const abi = parseAbi([
  "function ownerOf(uint256) view returns(address)",
  "function getApproved(uint256) view returns(address)",
  "function isApprovedForAll(address,address) view returns(bool)",
  "function getCounter(address) view returns(uint256)",
  "function approve(address,uint256)",
  "function vault(uint256) view returns(address)",
  "function mintAndSell721(uint256 vaultId, uint256[] ids, uint256 minEthOut, address[] path, address to)",
  "function sellNFTForETH(address collection, uint256[] tokenIds, uint256 minETHReceived) returns (uint256)",
]);

async function holderAt(c: Client, token: Address, tokenId: bigint, seller: Address, blockNumber?: bigint) {
  const owner = await c.readContract({ ...(blockNumber === undefined ? {} : { blockNumber }), address: token, abi, functionName: "ownerOf", args: [tokenId] })
    .catch(() => deny("This NFT's holder could not be read."));
  if (lower(owner) !== seller) deny("Only the wallet that holds this NFT can sell it. Connect the holder's wallet.");
}

/** Ranks options by the seller's proceeds, best first. Exported for tests. */
export const rankOptions = (options: SellOption[]) => [...options].filter((o) => BigInt(o.sellerWei) > 0n).sort(compareSellerProceeds);

/**
 * Every offer this NFT could be sold into now, best for the seller first.
 * Amounts are the book's and venues' current figures; each is checked again,
 * against the chain, when the seller reviews it.
 */
export async function sellOptions(env: Env, record: CollectionRecord, tokenIdText: string, input: z.infer<typeof SellOptionsInput>) {
  if (!sellSupported(record)) deny(`Selling is offered on ${reviewedCollectionsPhrase()}.`);
  const seller = input.seller;
  const token = lower(record.address) as Address;
  const tokenId = BigInt(tokenIdText);
  const c = client(env, record.chainId);
  await holderAt(c, token, tokenId, seller);
  const ident = { chainId: record.chainId, collection: token };
  const options: SellOption[] = [];
  const unavailable: string[] = [];

  if (venueEnabled(env, "native") && offerRoute(record)) {
    // Every collection offer, and a trait offer only when the book has this NFT in its token set.
    for (const o of await listOffers(env, record, tokenIdText, true, seller)) {
      if (!o.covers || lower(o.maker ?? "") === seller) continue;
      options.push({
        venue: "hub", expiresAt: o.expiresAt, id: o.orderHash, scope: o.scope.kind === "collection" ? "collection" : "token",
        label: o.scope.kind === "tokens" ? `Hub offer for ${o.scope.traitType}: ${o.scope.traitValue}` : o.scope.kind === "token" ? `Hub offer on #${o.scope.tokenId}` : "Hub offer", grossWei: o.priceWei, venueFeeWei: o.royaltyWei,
        hubFeeWei: o.feeWei, sellerWei: o.sellerWei, currency: "WETH", maker: o.maker, remainingQuantity: o.remaining,
        ...(o.walletProceedsWei && { walletProceedsWei: o.walletProceedsWei }),
        ...(o.royaltyRecipient && o.royaltyWei !== "0" ? { royalty: { amountWei: o.royaltyWei, recipient: o.royaltyRecipient } } : {}),
      });
    }
  }

  const depth = await bookFor(env, ident).depth(ident, 250);
  const versions = nftxSellVersions(record.chainId, token).filter(version => venueEnabled(env, `nftx-${version}`));
  const onChain = v4OnChain(record.chainId) !== null;
  const seenNftx = new Set<string>();
  for (const b of depth.bids) {
    if (b.tokenId !== null) continue;
    if (b.source === "opensea" && b.currency === "WETH" && b.priceKind === "offer" && b.id.startsWith("opensea:") && lower(b.maker ?? "") !== seller) {
      const gross = b.grossPriceWei ?? b.priceWei;
      options.push({
        venue: "opensea", expiresAt: b.expiresAt, id: b.id.slice("opensea:".length), scope: "collection", remainingQuantity: b.remainingQuantity ?? 1, label: "OpenSea collection offer",
        grossWei: gross, venueFeeWei: b.venueFeeWei ?? "0", hubFeeWei: "0", sellerWei: b.priceWei, currency: "WETH", maker: b.maker ?? null,
      });
    }
    const version = b.id === NFTX_V2_SELL_ID ? "v2" : b.id === NFTX_V4_SELL_ID ? "v4" : null;
    // On a chain priced from the chain (Sepolia) each NFT is priced below with its own royalty.
    if (b.source === "nftx" && version && versions.includes(version) && !onChain) {
      seenNftx.add(version);
      // The book shows the Hub fee a batched sale would pay. This sale has no
      // batch, so no Hub fee: the seller receives the pool's whole output.
      options.push({ ...nftxOption(version, b.priceWei), expiresAt: b.expiresAt });
    }
  }
  for (const version of versions.filter((v) => !seenNftx.has(v))) {
    try {
      const events = onChain ? await fetchOnChainV4Sell(env, record.chainId, token, tokenId)
        : version === "v2" ? await fetchNftxV2Sell(env, 1, token) : await fetchNftxV4Sell(env, 1, token);
      const quoted = events.find((e): e is Extract<HubEvent, { type: "order.upsert" }> => e.type === "order.upsert");
      if (quoted) options.push({ ...(onChain ? onChainOption(quoted) : nftxOption(version, quoted.order.priceWei)), expiresAt: quoted.order.expiresAt });
    } catch {
      unavailable.push(`NFTX ${version.toUpperCase()}'s sell price could not be read just now.`);
    }
  }
  if (depth.sellSources?.some((s) => s.venue === "opensea" && s.status === "unavailable")) unavailable.push("OpenSea collection offers could not be read just now.");

  if (record.openseaSlug && venueEnabled(env, "opensea")) {
    const [items, bestRead] = await Promise.allSettled([
      fetchTokenOffers(env, record.openseaSlug, record.chainId, token, tokenIdText),
      fetchBestNftOffer(env, record.openseaSlug, token, tokenIdText),
    ]);
    if (items.status === "fulfilled") {
      for (const o of items.value) {
        if (lower(o.maker) === seller) continue;
        options.push({
          venue: "opensea", expiresAt: o.expiresAt, id: o.id.slice("opensea:".length), scope: "token", label: `OpenSea offer on #${tokenIdText}`,
          grossWei: o.grossPriceWei, venueFeeWei: o.venueFeeWei, hubFeeWei: "0", sellerWei: o.priceWei, currency: "WETH", maker: o.maker,
        });
      }
    } else {
      unavailable.push("OpenSea offers on this NFT could not be read just now.");
    }
    try {
      if (bestRead.status === "rejected") throw bestRead.reason;
      const best = bestRead.value;
      if (best && best.maker !== seller) {
        const duplicate = options.findIndex((o) => o.venue === "opensea" && o.id === best.id);
        if (duplicate >= 0) options.splice(duplicate, 1);
        if (best.scope === "trait") await reviewOpenSeaOffer(env, token, tokenIdText, seller, best.id, {
          grossWei: BigInt(best.grossWei), venueFeeWei: BigInt(best.venueFeeWei), label: best.label,
        });
        options.push({ ...best, venue: "opensea", hubFeeWei: "0", currency: "WETH" });
      } else {
        // OpenSea's best offer could not be used here (filtered, or the seller's own), so offers below it are unread.
        unavailable.push("OpenSea’s best offer for this NFT cannot be taken here, so lower OpenSea offers on it were not checked.");
      }
    } catch {
      unavailable.push("OpenSea’s best offer for this NFT could not be verified just now.");
    }
  }
  return { seller, tokenId: tokenIdText, options: rankOptions(options), unavailable, walletEnabled: listingWallet(env) };
}

const nftxOption = (version: "v2" | "v4", wei: string): SellOption => ({
  venue: `nftx-${version}`, id: version === "v2" ? NFTX_V2_SELL_ID : NFTX_V4_SELL_ID, scope: "pool", label: `NFTX ${version.toUpperCase()} pool`,
  grossWei: wei, venueFeeWei: "0", hubFeeWei: "0", sellerWei: wei, currency: "ETH", maker: null,
});

/** An NFTX V4 sale on a chain priced from the chain: the pool's output, the royalty the Zap pays out of it, and what is left. */
function onChainOption(quoted: Extract<HubEvent, { type: "order.upsert" }>): SellOption {
  const payload = asObject(quoted.order.payload);
  const gross = typeof payload.grossWei === "string" ? payload.grossWei : quoted.order.priceWei;
  const royalty = typeof payload.royaltyFeeWei === "string" ? payload.royaltyFeeWei : "0";
  const recipient = typeof payload.royaltyRecipient === "string" ? payload.royaltyRecipient : null;
  return {
    ...nftxOption("v4", quoted.order.priceWei), grossWei: gross, venueFeeWei: royalty,
    ...(recipient && royalty !== "0" ? { royalty: { amountWei: royalty, recipient } } : {}),
  };
}

// ------------------------------------------------------------ OpenSea fulfillment

const OFFER_FILLS = new Set(["fulfillBasicOrder", "fulfillBasicOrder_efficient_6GL6yc", "fulfillAdvancedOrder", "matchAdvancedOrders"]);
const offerFillAbi = [...(seaportAbi as unknown as Abi), ...matchAbi].filter((f): f is AbiFunction => f.type === "function");

const asObject = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});

/**
 * ABI-encodes OpenSea's answer, and works out which address the seller must
 * approve to move the NFT. Only Seaport 1.6 calls that send no ETH and pay
 * any leftovers to the seller pass. The simulation is the final check.
 */
export function encodeOfferFill(fill: FulfillmentTransaction, seller: Address): { to: Address; data: Hex; value: "0x0"; operator: Address } {
  if (Number(fill.chain) !== 1 || lower(fill.to) !== lower(SEAPORT_ADDRESS)) deny("OpenSea returned an unexpected chain or contract for this sale.");
  if (BigInt(String(fill.value)) !== 0n) deny("OpenSea's sale asks the seller to send ETH. It was refused.");
  const name = fill.function.split("(")[0]!.trim();
  if (!OFFER_FILLS.has(name)) deny(`OpenSea returned a ${name || "different"} call, which the Hub does not handle for selling.`);
  const fn = offerFillAbi.find((f) => f.name === name && f.stateMutability === "payable")!;
  const input = fill.input_data;
  let conduitKey: unknown;
  let recipient: unknown = zeroAddress;
  if (name === "matchAdvancedOrders") {
    // The seller's own order (offering the NFT) names the conduit that moves it.
    const orders = Array.isArray(input.orders) ? input.orders : [];
    const mine = orders.map((o) => asObject(asObject(o).parameters)).find((p) => typeof p.offerer === "string" && lower(p.offerer) === seller);
    if (!mine) deny("OpenSea's sale does not include an order from your wallet.");
    conduitKey = mine!.conduitKey;
    recipient = input.recipient;
  } else if (name === "fulfillAdvancedOrder") {
    conduitKey = input.fulfillerConduitKey;
    recipient = input.recipient;
  } else {
    conduitKey = asObject(input.parameters).fulfillerConduitKey;
  }
  if (typeof recipient !== "string" || (lower(recipient) !== seller && lower(recipient) !== zeroAddress)) deny("OpenSea's sale sends leftovers to another wallet. It was refused.");
  const key = typeof conduitKey === "string" ? lower(conduitKey) : "";
  const operator = key === lower(OPENSEA_CONDUIT_KEY) ? OPENSEA_CONDUIT_ADDRESS : key === zeroHash ? SEAPORT_ADDRESS : deny("OpenSea's sale moves the NFT through an unknown conduit.");
  let data: Hex;
  try {
    const args = fn.inputs.map((p) => coerceAbiValue(p, input[p.name!]));
    data = encodeFunctionData({ abi: [fn], functionName: name, args } as never) as Hex;
  } catch {
    return deny("OpenSea's sale could not be read.");
  }
  const suffix = fill.calldata_suffix;
  if (suffix) {
    if (!/^0x([0-9a-fA-F]{2}){1,32}$/.test(suffix)) deny("OpenSea's sale had an unexpected suffix.");
    data = concatHex([data, suffix as Hex]);
  }
  return { to: lower(SEAPORT_ADDRESS) as Address, data, value: "0x0", operator: lower(operator) as Address };
}

// ------------------------------------------------------------ the simulation

type SimLog = { address: string; topics: Hex[]; data: Hex };
type SimCall = { status: string; returnData?: Hex; logs: SimLog[]; error?: { message?: string } };
const topic = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;

/**
 * Reads one simulated sale. It passes only if the NFT leaves the seller (to
 * `buyer`, when one is named), nothing else leaves the seller or is approved
 * by them, and the seller is paid in one currency only. Returns what the
 * seller received. Exported for tests.
 */
export function checkSale(
  sale: SimCall,
  e: { seller: Address; token: Address; tokenId: bigint; currency: "ETH" | "WETH"; buyer?: Address; maxWethOut?: bigint; ethBefore: bigint; ethAfter: bigint },
): bigint {
  if (sale.status !== "0x1") deny("Selling into this offer would fail now. It may have been taken or withdrawn, or the pool has moved.");
  const me = topic(e.seller);
  let delivered = false;
  let weth = 0n;
  let wethOut = 0n;
  // ETH is measured by the balance reads around the sale. After EIP-7708 every movement of ETH is
  // also a log, from the system address (or, traced, 0xee…ee), whether or not the simulation traces:
  // read with src/ether-logs.ts, never as a token. Today this simulation has no such log.
  const ether = etherLogReader(sale.logs);
  if (!ether.readable) deny("The sale could not be simulated just now. Try again.");
  for (const l of sale.logs) {
    const at = lower(l.address);
    const t0 = l.topics[0];
    const kind = ether.kind(l);
    if (kind === "skip") continue;
    if (kind === "ether") {
      // No sell route sends ETH from the seller, so any ETH leaving the seller for another address is something else leaving.
      const amount = t0 === TRANSFER && l.topics.length === 3 ? BigInt(l.data === "0x" ? 0 : l.data) : 0n;
      if (l.topics[1] === me && l.topics[2] !== me && amount > 0n) deny("The simulation moved something else out of your wallet. Nothing was sent.");
      continue;
    }
    if (t0 === TRANSFER && l.topics.length === 4 && l.topics[1] === me) {
      const ok = at === e.token && BigInt(l.topics[3]!) === e.tokenId && l.topics[2] !== me && (!e.buyer || l.topics[2] === topic(e.buyer));
      if (!ok || delivered) deny("The simulation moved something else out of your wallet. Nothing was sent.");
      delivered = true;
    } else if (t0 === TRANSFER && l.topics.length === 3) {
      const amount = BigInt(l.data);
      if (l.topics[1] === me) {
        if (at !== WETH) deny("The simulation moved a token out of your wallet. Nothing was sent.");
        wethOut += amount;
        if (wethOut > (e.maxWethOut ?? 0n)) deny("The sale spends more WETH from the seller than the reviewed fees.");
        weth -= amount;
      }
      if (l.topics[2] === me && at === WETH) weth += amount;
    } else if ((t0 === TRANSFER_SINGLE || t0 === TRANSFER_BATCH) && l.topics[2] === me) {
      deny("The simulation moved something else out of your wallet. Nothing was sent.");
    } else if ((t0 === APPROVAL_FOR_ALL || t0 === APPROVAL) && l.topics[1] === me) {
      // Some ERC-721 contracts emit approval clearing as part of this NFT's transfer.
      if (t0 === APPROVAL && l.topics.length === 4 && at === e.token && l.topics[2] === topic(zeroAddress) && BigInt(l.topics[3]!) === e.tokenId) continue;
      deny("The sale would grant an approval from your wallet. Nothing was sent.");
    }
  }
  if (!delivered) deny("The simulation did not move this NFT out of your wallet. Nothing was sent.");
  const eth = e.ethAfter - e.ethBefore;
  const received = e.currency === "WETH" ? weth : eth;
  const other = e.currency === "WETH" ? eth : weth;
  if (other !== 0n || received <= 0n) deny(`The simulation did not pay you in ${e.currency} alone. Nothing was sent.`);
  return received;
}

type Tx = { to: Address; data: Hex; value?: Hex | string };

/** The approval (if any) and the sale, from the seller's account, in one simulated block. */
async function simulateSale(c: Client, blockNumber: bigint, seller: Address, approval: Tx | null, sale: Tx, e: { token: Address; tokenId: bigint; currency: "ETH" | "WETH"; buyer?: Address; maxWethOut?: bigint }) {
  const reader = { from: seller, to: BALANCE_READER, data: "0x" as Hex };
  const zeroGas = { maxFeePerGas: "0x0", maxPriorityFeePerGas: "0x0" };
  const calls = [
    ...(approval ? [{ from: seller, to: approval.to, data: approval.data }] : []),
    reader,
    { from: seller, to: sale.to, data: sale.data, value: toHex(BigInt(sale.value ?? 0)) },
    reader,
  ].map((call) => ({ ...call, ...zeroGas }));
  const result = await c.request({
    method: "eth_simulateV1",
    params: [{
      blockStateCalls: [{ blockOverrides: { baseFeePerGas: "0x0" }, stateOverrides: { [BALANCE_READER]: { code: balanceReaderCode(seller) } }, calls }],
      validation: false,
    }, toHex(blockNumber)],
  } as never).catch(() => deny("The sale could not be simulated just now. Try again.")) as { calls: SimCall[] }[];
  const out = result?.[0]?.calls ?? [];
  if (out.length !== calls.length) deny("The sale could not be simulated just now. Try again.");
  const offset = approval ? 1 : 0;
  if (approval && out[0]!.status !== "0x1") deny("The approval would fail from your wallet.");
  const balance = (call: SimCall) => (call.status === "0x1" && call.returnData && call.returnData.length === 66 ? BigInt(call.returnData) : deny("The sale could not be simulated just now. Try again."));
  const ethBefore = balance(out[offset]!);
  const ethAfter = balance(out[offset + 2]!);
  const sold = out[offset + 1]!;
  return { received: checkSale(sold, { seller, ...e, ethBefore, ethAfter }), returnData: sold.returnData ?? "0x" };
}

// ------------------------------------------------------------ reviewing one option

async function approvalFor(c: Client, blockNumber: bigint, token: Address, tokenId: bigint, seller: Address, operator: Address, label: string) {
  const at = { blockNumber };
  const [forAll, approved] = await Promise.all([
    c.readContract({ ...at, address: token, abi, functionName: "isApprovedForAll", args: [seller, operator] }),
    c.readContract({ ...at, address: token, abi, functionName: "getApproved", args: [tokenId] }).catch(() => zeroAddress),
  ]);
  if (forAll || lower(approved) === operator) return null;
  const data = encodeFunctionData({ abi, functionName: "approve", args: [operator, tokenId] });
  return { to: token, data, value: "0x0", label };
}

export type SellReview = {
  venue: Venue;
  id: string;
  label: string;
  currency: "ETH" | "WETH";
  amounts: { grossWei: string; venueFeeWei: string; hubFeeWei: string; sellerWei: string; walletProceedsWei?: string; minimumWei: string; royaltyWei?: string; royaltyRecipient?: string | null };
  approval: { to: string; data: Hex; value: string; label: string } | null;
  /** `gas` only where the route needs more than a bare estimate (an NFTX sale on Sepolia). */
  transaction: { chainId: number; to: string; data: Hex; value: string; gas?: Hex } | null;
  blockNumber: string | null;
  reviewExpiresAt: number;
  note: string;
};

const fmt = (wei: bigint) => {
  const whole = wei / 10n ** 18n;
  const fraction = (wei % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "").slice(0, 6);
  return fraction ? `${whole}.${fraction}` : whole.toString();
};

/**
 * One option, checked for this seller now: the approval to send first, or the
 * sale transaction once a simulation from the seller's account pays exactly
 * the amount shown. With an approval outstanding, the simulation runs the
 * approval and then the sale, so a seller is never asked to approve for a
 * sale that would fail.
 */
export async function reviewSale(env: Env, record: CollectionRecord, tokenIdText: string, input: z.infer<typeof SellReviewInput>): Promise<SellReview> {
  if (!sellSupported(record)) deny(`Selling is offered on ${reviewedCollectionsPhrase()}.`);
  if (!listingWallet(env)) deny("Selling from a wallet is switched off.");
  const { seller, venue, id } = input;
  const token = lower(record.address) as Address;

  if (venue === "hub") {
    if (!offerRoute(record) || !id.startsWith("0x")) deny("Hub offers are not taken on this collection.");
    const r = await acceptHubOffer(env, record, id, { seller, tokenId: tokenIdText });
    return {
      venue, id, label: "Hub offer", currency: "WETH",
      amounts: { grossWei: r.amounts.priceWei, venueFeeWei: r.amounts.royaltyWei, hubFeeWei: r.amounts.feeWei, sellerWei: r.amounts.sellerWei,
        walletProceedsWei: r.amounts.walletProceedsWei, minimumWei: r.amounts.walletProceedsWei ?? r.amounts.sellerWei, royaltyWei: r.amounts.royaltyWei, royaltyRecipient: r.amounts.royaltyRecipient },
      approval: r.approval, transaction: r.transaction as SellReview["transaction"], blockNumber: null, reviewExpiresAt: r.reviewExpiresAt,
      note: "A Hub offer, settled through an existing exchange contract. The Hub fee and any creator royalty come out of the offer.",
    };
  }

  // OpenSea and NFTX exist only where the chain has them (public/chains.js): on Sepolia only the site's own offers.
  if (!chainHasVenue(record.chainId, venue === "opensea" ? "opensea" : venue)) deny("Only this site's own offers can be accepted on this network.");
  if (venue === "opensea") {
    if (!record.openseaSlug) deny("OpenSea offers are not read for this collection.");
    // The offer as the Hub shows it: from the book for a collection offer, or OpenSea's list for this NFT.
    const offer = await currentOpenSeaOffer(env, record, tokenIdText, id);
    return reviewOpenSeaOffer(env, token, tokenIdText, seller, id, offer);
  }
  return reviewNftxSale(env, token, tokenIdText, input, record.chainId);
}

type OpenSeaOffer = { grossWei: bigint; venueFeeWei: bigint; label: string };

export async function currentOpenSeaOffer(env: Env, record: CollectionRecord, tokenIdText: string, id: string): Promise<OpenSeaOffer> {
  if (!record.openseaSlug) deny("OpenSea offers are not read for this collection.");
  const token = lower(record.address) as Address;
  const ident = { chainId: record.chainId, collection: token };
  const stored = asObject(await bookFor(env, ident).payload(`opensea:${id}`));
  let offer: OpenSeaOffer | null = null;
  if (typeof stored.grossPriceWei === "string" && typeof stored.venueFeeWei === "string") {
    offer = { grossWei: BigInt(stored.grossPriceWei), venueFeeWei: BigInt(stored.venueFeeWei), label: "OpenSea collection offer" };
  } else {
    // An offer on this NFT, or OpenSea's best offer for it (which may be a trait offer).
    const [items, best] = await Promise.allSettled([
      fetchTokenOffers(env, record.openseaSlug!, record.chainId, token, tokenIdText),
      fetchBestNftOffer(env, record.openseaSlug!, token, tokenIdText),
    ]);
    const mine = items.status === "fulfilled" && items.value.find((o) => o.id === `opensea:${id}`);
    if (mine) offer = { grossWei: BigInt(mine.grossPriceWei), venueFeeWei: BigInt(mine.venueFeeWei), label: `OpenSea offer on #${tokenIdText}` };
    else if (best.status === "fulfilled" && best.value?.id === id) {
      offer = { grossWei: BigInt(best.value.grossWei), venueFeeWei: BigInt(best.value.venueFeeWei), label: best.value.label };
    } else if (items.status === "rejected" || best.status === "rejected") deny("That OpenSea offer could not be verified just now.");
  }
  if (!offer) return deny("That OpenSea offer is no longer current.");
  return offer;
}

export async function openSeaSaleCall(env: Env, token: Address, tokenIdText: string, seller: Address, id: string, offer: OpenSeaOffer) {
  let fill: FulfillmentTransaction;
  try {
    fill = await fetchOfferFulfillment(env, { chainId: 1, orderHash: id, fulfiller: seller, protocolAddress: SEAPORT_ADDRESS, collection: token, tokenId: tokenIdText });
  } catch (error) {
    const refused = error instanceof Error && /can ?not perform trading/i.test(error.message);
    return deny(refused
      ? "OpenSea refuses to prepare trades for this wallet (\"Account can not perform trading operations\")."
      : "OpenSea would not prepare this offer for your wallet. It may have been taken or withdrawn.");
  }
  let tx: ReturnType<typeof encodeOfferFill>;
  let checked: ReturnType<typeof inspectOpenSeaSale>;
  try {
    checkAtomicOpenSeaFill(fill);
    tx = encodeOfferFill(fill, seller);
    checked = inspectOpenSeaSale(tx.data, { collection: token, seller, tokenId: tokenIdText,
      priceWei: String(offer.grossWei), feeWei: String(offer.venueFeeWei) });
  } catch (error) {
    if (error instanceof SellError) throw error;
    return deny("The sale terms returned by OpenSea do not match the selected NFT and offer.");
  }
  const c = client(env);
  if (await c.getChainId() !== 1) deny("The RPC used to review the OpenSea sale is not on Ethereum mainnet.");
  const block = await c.getBlockNumber({ cacheTime: 0 });
  const counter = await c.readContract({ address: SEAPORT_ADDRESS, abi, functionName: "getCounter",
    args: [checked.bid.offerer as Address], blockNumber: block });
  if (orderHash({ ...checked.bid, counter: String(counter) }) !== lower(id)) deny("The sale does not fill the OpenSea order you selected.");
  return { ...tx, block, endsAt: checked.endsAt, buyer: checked.bid.offerer as Address, walletProceedsWei: checked.walletProceedsWei };
}

/** Accepting one OpenSea offer, as the Hub shows it, through OpenSea's fulfillment data for this seller and NFT. */
export async function reviewOpenSeaOffer(env: Env, token: Address, tokenIdText: string, seller: Address, id: string, offer: OpenSeaOffer): Promise<SellReview> {
  const started = Date.now();
  const c = client(env);
  const tokenId = BigInt(tokenIdText);
  const expected = offer.grossWei - offer.venueFeeWei;
  const tx = await openSeaSaleCall(env, token, tokenIdText, seller, id, offer);
  const block = tx.block;
  await holderAt(c, token, tokenId, seller, block);
  const approval = await approvalFor(c, block, token, tokenId, seller, tx.operator,
    `Allow ${tx.operator} to transfer NFT #${tokenId}, including for signed OpenSea orders`);
  if (approval) await requireClearOrders(env, 1, token, seller, "ask", tokenIdText, deny);
  const { received } = await simulateSale(c, block, seller, approval, tx, { token, tokenId, currency: "WETH", buyer: tx.buyer, maxWethOut: offer.venueFeeWei });
  if (received !== tx.walletProceedsWei) deny(`The simulation paid ${fmt(received)} WETH, not the ${fmt(tx.walletProceedsWei)} WETH shown. Nothing was sent.`);
  return {
    venue: "opensea", id, label: offer.label, currency: "WETH",
    amounts: { grossWei: offer.grossWei.toString(), venueFeeWei: offer.venueFeeWei.toString(), hubFeeWei: "0", sellerWei: expected.toString(),
      ...(received !== expected && { walletProceedsWei: received.toString() }), minimumWei: received.toString() },
    approval, transaction: approval ? null : { chainId: 1, to: tx.to, data: tx.data, value: "0x0" }, blockNumber: block.toString(),
    reviewExpiresAt: saleReviewExpiry(started, tx.endsAt),
    note: "Settled by Seaport 1.6 with OpenSea's fulfillment data. OpenSea's fee and any creator royalty come out of the offer. No Hub fee.",
  };
}

export async function quoteNftxSale(env: Env, token: Address, tokenId: bigint, input: Pick<z.infer<typeof SellReviewInput>, "seller" | "venue" | "id" | "slippageBps">, chainId = 1) {
  const { seller, venue, id } = input;
  const c = client(env, chainId);
  const onChain = v4OnChain(chainId);
  // NFTX: a fresh quote, then the Zap's sale with a minimum.
  const version = venue === "nftx-v2" ? "v2" : "v4";
  if ((venue !== "nftx-v2" && venue !== "nftx-v4") || !nftxSellVersions(chainId, token).includes(version) || id !== (version === "v2" ? NFTX_V2_SELL_ID : NFTX_V4_SELL_ID)) {
    deny(`NFTX ${version.toUpperCase()} does not buy this collection here.`);
  }
  let quoted: Extract<HubEvent, { type: "order.upsert" }> | undefined;
  try {
    const events = onChain ? await fetchOnChainV4Sell(env, chainId, token, tokenId)
      : version === "v2" ? await fetchNftxV2Sell(env, 1, token) : await fetchNftxV4Sell(env, 1, token);
    quoted = events.find((e): e is Extract<HubEvent, { type: "order.upsert" }> => e.type === "order.upsert");
  } catch {
    deny(`NFTX ${version.toUpperCase()}'s price could not be read just now.`);
  }
  if (!quoted) return deny(`NFTX ${version.toUpperCase()} is not buying this collection now.`);
  const quote = BigInt(quoted.order.priceWei);
  const payload = asObject(quoted.order.payload);
  const minimum = quote * BigInt(10_000 - input.slippageBps) / 10_000n;
  const zap = (version === "v2" ? NFTX_V2_ZAP : NFTX_V4_ZAP) as Address;
  let block: bigint, sale: Tx, recipient: Address;
  if (version === "v2") {
    // The V2 quote is Sushi's getAmountsOut at one block; the simulation runs at the same block, so they must agree to the wei.
    block = BigInt(String(payload.blockNumber));
    const vaultId = BigInt(String(payload.vaultId));
    const vault = await c.readContract({ blockNumber: block, address: NFTX_V2_FACTORY as Address, abi, functionName: "vault", args: [vaultId] });
    recipient = vault;
    sale = { to: zap, data: encodeFunctionData({ abi, functionName: "mintAndSell721", args: [vaultId, [tokenId], minimum, [vault, WETH], seller] }) };
  } else if (onChain) {
    // Priced from the chain at one block (fetchOnChainV4Sell); the simulation runs at that block, so they must agree to the wei.
    block = BigInt(String(payload.blockNumber));
    recipient = onChain.locker;
    sale = { to: onChain.zap, data: encodeFunctionData({ abi, functionName: "sellNFTForETH", args: [token, [tokenId], minimum] }) };
    return { version, quote, minimum, zap: onChain.zap, block, sale, recipient, onChain, payload };
  } else {
    block = await c.getBlockNumber({ cacheTime: 0 });
    recipient = NFTX_V4_LOCKER;
    sale = { to: zap, data: encodeFunctionData({ abi, functionName: "sellNFTForETH", args: [token, [tokenId], minimum] }) };
  }
  return { version, quote, minimum, zap, block, sale, recipient, onChain: null, payload };
}

/** Selling into an NFTX V2 or V4 pool through NFTX's own Zap, from a fresh quote. */
export async function reviewNftxSale(env: Env, token: Address, tokenIdText: string, input: Pick<z.infer<typeof SellReviewInput>, "seller" | "venue" | "id" | "slippageBps">, chainId = 1): Promise<SellReview> {
  const started = Date.now();
  const { seller, venue, id } = input;
  const c = client(env, chainId);
  const tokenId = BigInt(tokenIdText);
  const quoted = await quoteNftxSale(env, token, tokenId, input, chainId);
  const { version, quote, zap, block, onChain, payload } = quoted;
  let { minimum, sale } = quoted;
  if (onChain) return reviewOnChainSale(c, { started, token, tokenId, seller, venue, id, quote, minimum, zap, block, sale, payload, chainId, gasBps: onChain.saleGasBps, notice: onChain.notice });
  await holderAt(c, token, tokenId, seller, block);
  const approval = await approvalFor(c, block, token, tokenId, seller, zap, `Allow NFTX's ${version.toUpperCase()} Zap to take this NFT (this one only) when you sell`);
  const simulate = (tx: Tx) => simulateSale(c, block, seller, approval, tx, { token, tokenId, currency: "ETH" });
  const { received, returnData } = await simulate(sale);
  if (version === "v2" && received !== quote) deny(`The simulation paid ${fmt(received)} ETH, not the ${fmt(quote)} ETH quoted. Nothing was sent.`);
  if (version === "v4") {
    // The Zap returns what it paid; it must be what the seller's balance shows.
    const [paid] = returnData.length === 66 ? decodeAbiParameters([{ type: "uint256" }], returnData) : [-1n];
    if (paid !== received) deny("The simulation's payment did not match the Zap's own figure. Nothing was sent.");
    if (received < minimum) deny("NFTX's pool has moved below the quote. Review again.");
    // The venue quote can trail the pool. Protect the better price shown to the seller,
    // then simulate the exact bytes that will go to their wallet at the same block.
    const improvedMinimum = received * BigInt(10_000 - input.slippageBps) / 10_000n;
    if (improvedMinimum > minimum) {
      minimum = improvedMinimum;
      sale = { to: zap, data: encodeFunctionData({ abi, functionName: "sellNFTForETH", args: [token, [tokenId], minimum] }) };
      const final = await simulate(sale);
      if (final.received !== received || final.returnData !== returnData) deny("The final sale could not confirm the improved pool price. Review again.");
    }
  }
  return {
    venue, id, label: `NFTX ${version.toUpperCase()} pool`, currency: "ETH",
    amounts: { grossWei: received.toString(), venueFeeWei: "0", hubFeeWei: "0", sellerWei: received.toString(), minimumWei: minimum.toString() },
    approval, transaction: approval ? null : { chainId: 1, to: sale.to, data: sale.data, value: "0x0" }, blockNumber: block.toString(), reviewExpiresAt: saleReviewExpiry(started),
    note: version === "v2"
      ? "Sold into the NFTX V2 vault and its SushiSwap pool by NFTX's Zap. The vault's mint fee and the swap fee are included. No Hub fee."
      : "Sold into the NFTX V4 pool by NFTX's Zap. The swap fee is included; the collection pays no royalty. No Hub fee.",
  };
}


/**
 * A sale into an NFTX V4 pool priced from the chain (Sepolia): simulated from the seller at the
 * quote's own block, it must pay exactly the quoted amount after the collection's royalty, as the
 * Zap reports it. Once no approval is outstanding the sale is returned with a gas limit above the
 * node's estimate (OnChainV4Deployment.saleGasBps), because the Zap's royalty payment can run out
 * of gas on a bare estimate.
 */
async function reviewOnChainSale(c: Client, s: {
  started: number;
  token: Address; tokenId: bigint; seller: Address; venue: Venue; id: string; quote: bigint; minimum: bigint; zap: Address; block: bigint;
  sale: Tx; payload: Record<string, unknown>; chainId: number; gasBps: bigint; notice: string;
}): Promise<SellReview> {
  await holderAt(c, s.token, s.tokenId, s.seller, s.block);
  const approval = await approvalFor(c, s.block, s.token, s.tokenId, s.seller, s.zap, "Allow NFTX's V4 Zap to take this NFT (this one only) when you sell");
  const { received, returnData } = await simulateSale(c, s.block, s.seller, approval, s.sale, { token: s.token, tokenId: s.tokenId, currency: "ETH" });
  const gross = typeof s.payload.grossWei === "string" ? s.payload.grossWei : null;
  const royalty = typeof s.payload.royaltyFeeWei === "string" ? s.payload.royaltyFeeWei : "0";
  const royaltyRecipient = typeof s.payload.royaltyRecipient === "string" ? s.payload.royaltyRecipient : null;
  // A seller who is also the collection's royalty receiver (a creator selling their own NFT) is
  // paid the royalty as well, in the same sale: their balance rises by both.
  const royaltyBack = royaltyRecipient !== null && lower(royaltyRecipient) === s.seller ? BigInt(royalty) : 0n;
  const [paid] = returnData.length === 66 ? decodeAbiParameters([{ type: "uint256" }], returnData) : [-1n];
  if (paid !== s.quote) deny(`The simulation paid ${fmt(paid)} ${shownCurrency("ETH")}, not the ${fmt(s.quote)} ${shownCurrency("ETH")} quoted. Nothing was sent.`);
  if (received !== paid + royaltyBack) deny("The simulation's payment did not match the Zap's own figure. Nothing was sent.");
  let gas: Hex | undefined;
  if (!approval) {
    const estimate = await c.estimateGas({ account: s.seller, to: s.sale.to, data: s.sale.data, blockNumber: s.block })
      .catch(() => deny("The sale's gas could not be estimated just now. Try again."));
    gas = toHex((estimate * s.gasBps + 9_999n) / 10_000n);
  }
  return {
    venue: s.venue, id: s.id, label: "NFTX V4 pool", currency: "ETH",
    amounts: { grossWei: gross ?? paid.toString(), venueFeeWei: royalty, hubFeeWei: "0", sellerWei: paid.toString(), minimumWei: s.minimum.toString(), royaltyWei: royalty, royaltyRecipient },
    approval, transaction: approval ? null : { chainId: s.chainId, to: s.sale.to, data: s.sale.data, value: "0x0", ...(gas ? { gas } : {}) }, blockNumber: s.block.toString(), reviewExpiresAt: saleReviewExpiry(s.started),
    note: `Sold into the NFTX V4 pool by NFTX's Zap. The pool's swap fee is included and the collection's royalty is paid out of the sale. No marketplace fee. ${s.notice}`,
  };
}
