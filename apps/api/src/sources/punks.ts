import type { HubEvent } from "@hub/shared";
import { createPublicClient, http, parseAbi } from "viem";
import { CRYPTOPUNKS } from "../collections.ts";
import { type Env, rpcFor } from "../env.ts";
import { SourceNotConfigured } from "./opensea.ts";

/**
 * The market built into the CryptoPunks contract.
 *
 * CryptoPunks predate ERC-721 and every marketplace protocol. A punk is put
 * up for sale, and bid on, by calls to the punk contract itself, and that is
 * where most punks for sale are listed. Offers and bids are on-chain state, so
 * they are read straight from the contract: no API, no key, and never stale,
 * because the contract clears an offer the moment the punk moves.
 *
 * A bid is for one punk. The bidder's ETH is held by the contract until the
 * bid is withdrawn or accepted, so a standing bid is always funded. Only the
 * punk's owner can accept it, with acceptBidForPunk(index, minPrice); the ETH
 * is then credited to them in the contract and paid out by withdraw().
 *
 * Reading means asking about all 10,000 punks, twice each: twenty batched
 * calls, so it runs every few minutes, not every sync.
 *
 * Fees. Buying is one call, buyPunk(index), paying the seller's price to the
 * contract, and there is nowhere in it to add a line, so asks carry no fee.
 * A seller accepting a bid can pay the Hub fee from their own account in the
 * same atomic batch as the sale and withdrawal (simulated on mainnet state, 17
 * November 2026: docs/cryptopunks-nftx-2026-11-17.md), so bids show 1% off.
 *
 * Offers were checked against live reads after deploy. Bids were checked
 * against a live read on 17 November 2026: ten standing bids, three of them
 * on punks a person holds.
 */

export { CRYPTOPUNKS } from "../collections.ts";
const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const ZERO = "0x0000000000000000000000000000000000000000";
const TOTAL_PUNKS = 10_000;
const PER_CALL = 1_000;

const abi = parseAbi([
  "function punksOfferedForSale(uint256) view returns (bool isForSale, uint256 punkIndex, address seller, uint256 minValue, address onlySellTo)",
  "function punkBids(uint256) view returns (bool hasBid, uint256 punkIndex, address bidder, uint256 value)",
  "function punkIndexToAddress(uint256) view returns (address)",
]);

export const punkOfferId = (index: number | string) => `punks:${index}`;
export const punkBidId = (index: number | string) => `punks:bid:${index}`;

export interface PunkMarket {
  /** Every punk on public offer. */
  asks: HubEvent[];
  /** Every standing bid whose punk has an owner who could accept it. */
  bids: HubEvent[];
}

/** Every punk's public offer and standing bid, as events the book can apply. */
export async function fetchPunkMarket(env: Env, chainId: number, total = TOTAL_PUNKS): Promise<PunkMarket> {
  const endpoint = rpcFor(env, chainId, "reads");
  if (!endpoint) throw new SourceNotConfigured(`no RPC is configured for chain ${chainId}`);
  const client = createPublicClient({ transport: http(endpoint.url, { timeout: 20_000 }) });
  const read = <T extends "punksOfferedForSale" | "punkBids" | "punkIndexToAddress">(functionName: T, index: number) =>
    ({ address: CRYPTOPUNKS, abi, functionName, args: [BigInt(index)] }) as const;
  const batch = (contracts: ReturnType<typeof read>[]) => client.multicall({
    multicallAddress: MULTICALL3,
    allowFailure: true,
    // Large enough that viem sends this batch as a single call.
    batchSize: 1_000_000,
    contracts,
  });

  const asks: HubEvent[] = [];
  const candidates: { index: number; bidder: `0x${string}`; value: bigint }[] = [];
  // Two questions per punk, PER_CALL questions per call, one call at a time:
  // a shared public endpoint will not thank us for twenty at once.
  const perCall = PER_CALL / 2;
  for (let from = 0; from < total; from += perCall) {
    const count = Math.min(perCall, total - from);
    const results = await batch(Array.from({ length: count }, (_, i) => [read("punksOfferedForSale", from + i), read("punkBids", from + i)]).flat());
    for (let i = 0; i < count; i += 1) {
      const index = from + i;
      const offer = results[2 * i]!;
      if (offer.status === "success") {
        const [isForSale, , seller, minValue, onlySellTo] = offer.result as readonly [boolean, bigint, `0x${string}`, bigint, `0x${string}`];
        // An offer to one named buyer is a private sale, not a listing. A price
        // of zero is how a punk is given away to a named buyer, so skip those too.
        if (isForSale && onlySellTo.toLowerCase() === ZERO && minValue > 0n) {
          asks.push(upsert(punkOfferId(index), "ask", index, minValue, seller));
        }
      }
      const bid = results[2 * i + 1]!;
      if (bid.status === "success") {
        const [hasBid, , bidder, value] = bid.result as readonly [boolean, bigint, `0x${string}`, bigint];
        if (hasBid && value > 0n) candidates.push({ index, bidder: bidder.toLowerCase() as `0x${string}`, value });
      }
    }
  }

  // A bid can only be accepted by the punk's owner. A punk whose owner is the
  // zero address can never be sold, so its bids are not offers anyone can take.
  const bids: HubEvent[] = [];
  for (let from = 0; from < candidates.length; from += PER_CALL) {
    const chunk = candidates.slice(from, from + PER_CALL);
    const owners = await batch(chunk.map((candidate) => read("punkIndexToAddress", candidate.index)));
    for (const [i, candidate] of chunk.entries()) {
      const owner = owners[i]!;
      if (owner.status !== "success") continue;
      const holder = (owner.result as `0x${string}`).toLowerCase();
      if (holder === ZERO || holder === candidate.bidder) continue;
      bids.push(upsert(punkBidId(candidate.index), "bid", candidate.index, candidate.value, candidate.bidder));
    }
  }
  return { asks, bids };
}

function upsert(id: string, side: "ask" | "bid", index: number, priceWei: bigint, maker: `0x${string}`): HubEvent {
  return {
    type: "order.upsert",
    order: {
      id,
      source: "punks",
      side,
      tokenId: String(index),
      priceWei: priceWei.toString(),
      currency: "ETH",
      maker: maker.toLowerCase() as `0x${string}`,
      // Neither offers nor bids expire; the contract clears them.
      expiresAt: null,
      // On-chain state has no event time here. Zero keeps it out of latency stats.
      sourceTs: 0,
    },
  };
}
