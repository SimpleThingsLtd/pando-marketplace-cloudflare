import { OpenSeaGone } from "./opensea-retention.ts";
import type { HubEvent, SellSource, Side, Source } from "@hub/shared";
import type { SyncConfig } from "./collections.ts";
import { type Env, publicMessage, venueEnabled } from "./env.ts";
import { fetchNftxV2Sell, fetchNftxV4Sell, nftxSellVersions } from "./sources/nftx-sell.ts";
import { fetchCollectionOffers } from "./sources/opensea-offers.ts";
import { fetchListingWindow } from "./sources/opensea.ts";
import { fetchPunkMarket, type PunkMarket } from "./sources/punks.ts";

export interface SyncReport {
  /** The book's sequence number after the last source applied, or null if none did. */
  seq: number | null;
  sources: Record<string, { events: number; deferred?: number; confirming?: number } | { error: string; deferred?: number; confirming?: number }>;
}

export interface LoadedSource {
  name: string;
  /** Set when the events are the complete current set for one source and side. */
  replace?: { source: Source; side: Side; collectionOnly?: boolean };
  events?: HubEvent[];
  /** Present only for a successful OpenSea asks read. null means the feed ended. */
  nextCursor?: string | null;
  error?: string;
  /** OpenSea answered that the collection no longer exists (404 or 410): its data is purged at once. */
  gone?: true;
}

// Source errors reach /depth (sellSources) and the resync report: never raw.
const message = (error: unknown) => publicMessage(error);

export const SELL_SOURCE_VENUES: Record<string, SellSource["venue"]> = {
  "opensea-offers": "opensea", "nftx-v2-sell": "nftx-v2", "nftx-v4-sell": "nftx-v4",
};
export function sellVenues(config: SyncConfig): SellSource["venue"][] {
  const result: SellSource["venue"][] = [];
  if (config.chainId === 1 && config.openseaSlug && config.standard === "erc721") result.push("opensea");
  for (const version of nftxSellVersions(config.chainId, config.collection)) result.push(`nftx-${version}`);
  return result;
}

/**
 * Reads every source's current state for one collection.
 *
 * Sources are independent: one failing does not stop the others, and each
 * reports its own outcome. OpenSea's cheapest listings are treated as the
 * complete set of OpenSea asks, so a listing that has been filled or
 * cancelled disappears at the next sync even when no stream event reported it.
 *
 * `slow` adds the sources too heavy to read every minute. Today that is the
 * CryptoPunks market (offers and bids), which means asking the chain about
 * every punk.
 */
export async function loadSources(
  env: Env,
  config: SyncConfig,
  options: { slow?: boolean; offersOnly?: boolean } = {},
): Promise<LoadedSource[]> {
  const jobs: { name: string; replace?: LoadedSource["replace"]; load: () => Promise<HubEvent[] | { events: HubEvent[]; nextCursor: string | null }> }[] = [];
  const slug = config.openseaSlug;
  if (slug && venueEnabled(env, "opensea")) {
    if (!options.offersOnly) {
      jobs.push({
        name: "opensea",
        replace: { source: "opensea", side: "ask" },
        load: () => fetchListingWindow(env, slug, 100, config.collection, env.operatorMarket ? config.chainId : undefined),
      });
    }
    if (config.chainId === 1 && config.standard === "erc721") jobs.push({
      name: "opensea-offers",
      replace: { source: "opensea", side: "bid", collectionOnly: true },
      load: () => fetchCollectionOffers(env, slug, config.chainId, config.collection),
    });
  }
  // No NFTX read is on the market path. Pool asks come from stored curves and
  // sell estimates from the pool refresh (loadSellEstimates), both written by
  // the book's commitPoolQuotes, so a listing read never waits on NFTX.
  if (!options.offersOnly && options.slow && config.standard === "punks") {
    // One pass over the contract reads both sides; each side replaces its own set.
    let market: Promise<PunkMarket> | undefined;
    const read = () => (market ??= fetchPunkMarket(env, config.chainId));
    jobs.push({ name: "punks", replace: { source: "punks", side: "ask" }, load: async () => (await read()).asks });
    jobs.push({ name: "punks-bids", replace: { source: "punks", side: "bid" }, load: async () => (await read()).bids });
  }

  const settled = await Promise.allSettled(jobs.map((job) => job.load()));
  return jobs.map((job, i) => {
    const result = settled[i]!;
    if (result.status === "rejected") return { name: job.name, error: message(result.reason), ...(result.reason instanceof OpenSeaGone ? { gone: true as const } : {}) };
    const loaded = Array.isArray(result.value) ? { events: result.value } : result.value;
    return { name: job.name, replace: job.replace, ...loaded };
  });
}

/** True for a source whose results are NFTX sell estimates (pool reads, not market reads). */
export function isSellEstimate(name: string): boolean {
  return name === "nftx-v2-sell" || name === "nftx-v4-sell";
}

/**
 * The NFTX sell estimates for one collection, read in the background pool
 * refresh. Generic buy-basket estimates do not establish net sell proceeds, so
 * automatic sell feeds stay at the verified scope until royalties and
 * eligibility are established for each collection; a swap output alone is not
 * net. Each estimate carries its own expiry.
 */
export async function loadSellEstimates(env: Env, config: SyncConfig): Promise<LoadedSource[]> {
  const versions = nftxSellVersions(config.chainId, config.collection);
  const jobs: { name: string; load: () => Promise<HubEvent[]> }[] = [];
  if (versions.includes("v2") && venueEnabled(env, "nftx-v2")) jobs.push({ name: "nftx-v2-sell", load: () => fetchNftxV2Sell(env, config.chainId, config.collection) });
  if (versions.includes("v4") && venueEnabled(env, "nftx-v4")) jobs.push({ name: "nftx-v4-sell", load: () => fetchNftxV4Sell(env, config.chainId, config.collection) });
  const settled = await Promise.allSettled(jobs.map((job) => job.load()));
  return jobs.map((job, i) => {
    const result = settled[i]!;
    return result.status === "fulfilled" ? { name: job.name, events: result.value } : { name: job.name, error: message(result.reason) };
  });
}
