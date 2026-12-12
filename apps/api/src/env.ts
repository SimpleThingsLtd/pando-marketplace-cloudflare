import { parseNftxFeeBps } from "./pool-quotes.ts";
import { chainOf } from "../public/chains.js";
import { loopbackHost } from "./transport.ts";
import type { OperatorSettings, Venue } from "../../../examples/operator-settings/settings.ts";

export interface OperatorMarket extends Pick<OperatorSettings, "siteName" | "theme" | "venues"> {
  registryName: string;
  pins: import("./collections.ts").NewCollection[];
  addresses: string[];
  feeBps: number;
  feeRecipient: string;
  /** Which design under themes/ the pages use. Missing means the first design. */
  design?: string;
  /** The operator's choice that the public API may carry data read from OpenSea's API (opensea-sharing.ts). */
  shareOpenSeaData?: boolean;
  /**
   * Set on the copy of the settings that answers a caller without the site's own pages' standing while
   * OpenSea's data is not shared: OpenSea is left out of `venues` for that request alone.
   */
  openSeaWithheld?: boolean;
  /** Comparisons with OpenSea shown to sellers (settings openSeaComparisons). Off unless chosen. */
  openSeaComparisons?: boolean;
  /** The site's one chain (public/chains.js). Missing means Ethereum, as before the field existed. */
  chainId?: number;
}

export const venueEnabled = (env: Pick<Env, "operatorMarket">, venue: Venue) =>
  env.operatorMarket?.venues.includes(venue) ?? true;

export const poolVenue = (poolId: string): Venue => poolId === "v4" ? "nftx-v4" : "nftx-v2";

/** Bindings added by a deployment that mounts additional routes. */
export interface DeploymentBindings {}

export type Env = DeploymentBindings & {
  BOOK: DurableObjectNamespace<import("./book.ts").CollectionBook>;
  REGISTRY: DurableObjectNamespace<import("./registry.ts").Registry>;
  ASSETS: Fetcher;
  CF_VERSION: WorkerVersionMetadata;
  CHAIN_READS: RateLimit;
  /** Public picture reads, separately budgeted so a grid of cached images cannot exhaust wallet actions. */
  MEDIA_READS?: RateLimit;
  IMAGES: ImagesBinding;
  MEDIA: R2Bucket;
  DEFAULT_COLLECTION: string;
  DEFAULT_CHAIN_ID: string;
  DEFAULT_OPENSEA_SLUG: string;
  FEE_RECIPIENT: string;
  FEE_BPS?: string;
  NFTX_FEE_BPS: string;
  OPENSEA_API_BASE: string;
  NFTX_API_BASE: string;
  IPFS_GATEWAYS: string;
  MEDIA_EPOCH: string;
  operatorMarket?: OperatorMarket;
  /** Filled only by the template's internal GET response cache while rendering an eligible view. */
  browseDeadline?: (until: number | null) => void;
  /** Operator-only settings check after the signed-order replay lookup. */
  checkNewOrder?: (salt: string, refuse: (message: string) => never) => Promise<void>;
  mediaUserAgent?: string;
  OPENSEA_API_KEY?: string;
  /** An Ethereum RPC for the tip check. RPC URLs often embed a key, so it is a secret. */
  RPC_URL?: string;
  /**
   * An Ethereum mainnet RPC used only for plain reads (eth_call, eth_blockNumber,
   * eth_chainId): pool inventory and curves, pool estimates, the CryptoPunks
   * market, token images and traits. These are nearly all of the hub's RPC
   * traffic. It may allow only those methods; balances, gas estimates and code
   * checks (purchase quotes and the NFTX sell feed) use RPC_URL.
   * A secret: its URL names its owner and may carry a key.
   */
  READ_RPC_URL?: string;
  /** When "true", every registered book syncs on the cron and test gates open. */
  FORCE_TESTING?: string;
  /** "true" opens listing from a wallet and buying Hub listings, while the owner tests. */
  LISTING_WALLET_ENABLED?: string;
  /** The wallet routes' own per-visitor limit (wrangler.jsonc). Possibly unbound in a local run. */
  WALLET_READS?: RateLimit;
  /**
   * Pre-fill a mirrored Hub order's price from the maker's OpenSea order. Set only by Pando's own
   * Worker (legacy-env.ts), from a switch no template carries; an operator's site never has it.
   */
  mirrorPrefill?: boolean;
  /** "false" builds Hub listings and offers with no creator royalty line. Anything else, or unset, honours royaltyInfo. */
  ROYALTIES_ENABLED?: string;
  SUSPEND_PAST_FEE_LISTINGS?: string;
  /** Collections previously active in this site’s placement, including ones removed from the current settings. */
  priorOrderCollections?: string[];
};

/**
 * Error text safe to store or show anyone: one line, no URLs (an RPC URL
 * carries its key and names its owner), no long hex keys, at most 200
 * characters. viem's shortMessage is preferred; its full message repeats
 * the URL and the request body.
 */
export function publicMessage(error: unknown, fallback = "The source could not be read."): string {
  const short = error instanceof Error && "shortMessage" in error && typeof error.shortMessage === "string" ? error.shortMessage : null;
  const text = short ?? (error instanceof Error ? error.message : String(error));
  const line = (text.split("\n")[0] ?? "")
    .replace(/\b(?:https?|wss?):\/\/\S+/gi, "[endpoint]")
    .replace(/\b[0-9a-f]{32,}\b/gi, "[redacted]")
    .trim()
    .slice(0, 200);
  return line || fallback;
}

export function feeBps(env: Env): bigint {
  const bps = BigInt(env.FEE_BPS || "0");
  if (bps < 0n || bps > 10_000n) throw new Error("FEE_BPS must be between 0 and 10000");
  return bps;
}

const ABORT = Symbol("abort");

/**
 * The same bindings, carrying a signal that aborts every request made with
 * them (see `requestSignal`). A pool refresh passes its deadline this way, so
 * no read it started outlives the deadline.
 */
export function withAbort<T extends object>(env: T, signal: AbortSignal | undefined): T {
  return signal ? Object.assign(Object.create(env), { [ABORT]: signal }) : env;
}

/** The bindings' abort signal, if any. For a client that times each request itself (viem). */
export function abortSignalOf(env: Env): AbortSignal | undefined {
  return (env as unknown as Record<symbol, AbortSignal | undefined>)[ABORT];
}

/** Waits `ms`, or rejects at once when the bindings' abort signal fires. */
export function pause(env: Env, ms: number): Promise<void> {
  const abort = abortSignalOf(env);
  if (abort?.aborted) return Promise.reject(abort.reason);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { abort?.removeEventListener("abort", stop); resolve(); }, ms);
    const stop = () => { clearTimeout(timer); reject(abort?.reason); };
    abort?.addEventListener("abort", stop, { once: true });
  });
}

/** A request's signal: its own timeout, and the bindings' abort signal when there is one. */
export function requestSignal(env: object, timeoutMs: number): AbortSignal {
  const abort = (env as unknown as Record<symbol, AbortSignal | undefined>)[ABORT];
  return abort ? AbortSignal.any([AbortSignal.timeout(timeoutMs), abort]) : AbortSignal.timeout(timeoutMs);
}

/**
 * True once an NFTX checkout takes the Hub fee (the one-transaction batch,
 * unbuilt). Until then no NFTX buy or sell pays one, so a non-zero
 * `NFTX_FEE_BPS` could only show a fee nobody is charged.
 */
export const NFTX_FEE_CHARGED = false;
let warnedNftxFee = false;

/**
 * The Hub fee shown on NFTX prices (pool asks and sell estimates). It reads
 * `NFTX_FEE_BPS` but stays 0, with one warning, while `NFTX_FEE_CHARGED` is false.
 */
export function nftxFeeBps(env: Env): bigint {
  const bps = parseNftxFeeBps(env.NFTX_FEE_BPS);
  if (bps === 0n || NFTX_FEE_CHARGED) return bps;
  if (!warnedNftxFee) {
    warnedNftxFee = true;
    console.warn(`NFTX_FEE_BPS is ${bps}, but no NFTX checkout takes a Hub fee yet; NFTX prices are shown with none.`);
  }
  return 0n;
}

/** The configured fee wallet, or `null` when it has not been configured yet. */
export function feeRecipient(env: Env): `0x${string}` | null {
  const value = (env.FEE_RECIPIENT ?? "").trim();
  return /^0x[0-9a-fA-F]{40}$/.test(value) ? (value.toLowerCase() as `0x${string}`) : null;
}

/** The key a collection goes by everywhere: chain id, a colon, the lower-cased contract. */
export function collectionKey(ident: { chainId: number; collection: string }): string {
  return `${ident.chainId}:${ident.collection.toLowerCase()}`;
}

/** The order book for one collection. One Durable Object per chain and contract. */
export function bookFor(env: Pick<Env, "BOOK">, ident: { chainId: number; collection: string }) {
  return env.BOOK.get(env.BOOK.idFromName(collectionKey(ident)));
}

/** The one registry object. It is placed in western Europe when first created. */
export function registryFor(env: Pick<Env, "REGISTRY" | "operatorMarket">) {
  const name = env.operatorMarket?.registryName ?? "main";
  return env.REGISTRY.get(env.REGISTRY.idFromName(name), { locationHint: "weur" });
}

const ETHEREUM_MAINNET = 1;

/**
 * The RPC for one chain. `use: "reads"` is for code that only makes plain
 * reads (eth_call, eth_blockNumber, eth_chainId) and may use READ_RPC_URL;
 * everything else gets RPC_URL, or the chain's public default (public/chains.js):
 * viem's own default on Ethereum mainnet, a keyless public endpoint on Sepolia.
 * Both are shared and may be rate-limited.
 */
export function rpcFor(env: Pick<Env, "RPC_URL" | "READ_RPC_URL">, chainId: number, use: "reads" | "all" = "all"): { url: string; configured: boolean } | null {
  const binding = use === "reads" && chainId === ETHEREUM_MAINNET && env.READ_RPC_URL?.trim() ? env.READ_RPC_URL : env.RPC_URL;
  const configured = binding?.trim();
  if (configured) {
    try {
      const url = new URL(configured);
      if (url.protocol === "https:" || (url.protocol === "http:" && loopbackHost(url))) return { url: configured, configured: true };
    } catch { /* Do not fall back when a configured endpoint is malformed. */ }
    return null;
  }
  const fallback = chainOf(chainId)?.publicRpc;
  return fallback ? { url: fallback, configured: false } : null;
}

/** The chain an operator's site runs on, or Ethereum for Pando's own Worker. */
export const siteChainId = (env: Pick<Env, "operatorMarket">): number => env.operatorMarket?.chainId ?? ETHEREUM_MAINNET;
