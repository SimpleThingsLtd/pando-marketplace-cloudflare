// What the order paths need to know about the chain a collection is on, from
// public/chains.js. A Hub order is built, checked and simulated on the chain of
// its collection's record, never on a chain written into the code.
import { createPublicClient, http, type Address } from "viem";
import { WETH_ADDRESS } from "@hub/shared";
import { chainOf, siteChain } from "../public/chains.js";
import { rpcFor, type Env } from "./env.ts";

/** The wrapped ether a Hub offer is paid in on this chain, lowercase. Throws for a chain with none. */
export function wrappedEtherOf(chainId: number): Address {
  const address = chainOf(chainId)?.wrappedEther;
  // The shared order builder keeps its own table (packages/shared/src/offer.ts); the two must agree.
  if (!address || WETH_ADDRESS[chainId]?.toLowerCase() !== address) throw new Error(`No wrapped ether is known for chain ${chainId}.`);
  return address as Address;
}

/** A client for the order paths on this chain: RPC_URL, or the chain's public default. */
export function orderClient(env: Pick<Env, "RPC_URL" | "READ_RPC_URL">, chainId: number, use: "reads" | "all" = "all") {
  const endpoint = rpcFor(env, chainId, use);
  if (!endpoint) throw new Error(`No RPC is configured for chain ${chainId}.`);
  const fetchFn = readRetryFetch(chainId);
  return createPublicClient({ transport: http(endpoint.url, { timeout: 12_000, retryCount: 0, ...(fetchFn ? { fetchFn } : {}) }) });
}

/** Asks again after a retried read this many times at most. */
const READ_ATTEMPTS = 4;
let retried = 0;
/** How many reads were asked again in this isolate (for a rehearsal's report). */
export const readRetries = () => retried;

/**
 * On a chain whose public node needs it (public/chains.js `retriedReads`), a fetch that asks
 * again, up to three more times with a short wait, when the node answers "block not found" or
 * "header not found" (it is behind the node that gave the block number), refuses the read
 * (HTTP 403, 429 or 5xx) or does not answer. Undefined elsewhere: an Ethereum site's requests are
 * exactly what they were.
 */
export function readRetryFetch(chainId: number): typeof fetch | undefined {
  if (chainOf(chainId)?.retriedReads !== true) return undefined;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    for (let attempt = 1; ; attempt += 1) {
      const last = attempt >= READ_ATTEMPTS || init?.signal?.aborted;
      let response: Response;
      try { response = await fetch(input, init); }
      catch (error) {
        if (last) throw error;
        retried += 1; await new Promise(resolve => setTimeout(resolve, 300 * attempt)); continue;
      }
      if (!last && [403, 429, 500, 502, 503, 504].includes(response.status)) {
        void response.body?.cancel().catch(() => undefined);
        retried += 1; await new Promise(resolve => setTimeout(resolve, 300 * attempt)); continue;
      }
      if (!last && response.ok) {
        const text = await response.clone().text();
        if (/"error"/.test(text) && /(?:block|header) not found|unknown block/i.test(text)) {
          retried += 1; await new Promise(resolve => setTimeout(resolve, 300 * attempt)); continue;
        }
      }
      return response;
    }
  }) as typeof fetch;
}

/** The refusal when the RPC answers for another chain. Ethereum's words are the ones it always had. */
export function wrongChainMessage(chainId: number): string {
  if (chainId === 1) return "The RPC is not Ethereum mainnet.";
  const chain = chainOf(chainId);
  return chain ? `The RPC is not the ${chain.name}.` : `The RPC is not chain ${chainId}.`;
}

/**
 * Whether a log request was refused because the node no longer keeps those logs. Only on a chain
 * whose public node prunes logs (public/chains.js `prunedLogs`): on Ethereum and Ink this is
 * always false, so their indexers behave as they always have whatever an RPC answers. And only
 * when the JSON-RPC answer's own error code is 4444, as the public Sepolia node answered on
 * 4 December 2026 ("pruned history unavailable"): no reading of messages. viem keeps the node's
 * answer as an RpcRequestError, wrapped once in the error it maps the code to.
 */
export function isPrunedHistory(error: unknown, chainId: number): boolean {
  if (chainOf(chainId)?.prunedLogs !== true) return false;
  const top = error as { name?: string; code?: unknown; cause?: { name?: string; code?: unknown } } | null;
  if (!top || typeof top !== "object") return false;
  const answer = top.name === "RpcRequestError" ? top : top.cause?.name === "RpcRequestError" ? top.cause : top;
  return answer.code === 4444;
}

/**
 * Which collections a refusal speaks of: on Ethereum the words they always had; on another chain
 * the collections this site lists on it, with the chain's name.
 */
export function reviewedCollectionsPhrase(): string {
  const site = siteChain();
  return site === 1 ? "reviewed Ethereum ERC-721 collections" : `the ERC-721 collections this site lists on the ${chainOf(site)?.name ?? `chain ${site}`}`;
}
