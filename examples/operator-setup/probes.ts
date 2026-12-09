import { etherLogReader } from "../../apps/api/src/ether-logs.ts";
import type { OperatorSettings } from "../operator-settings/settings.ts";
import type { ProbeResult, SetupProbes } from "./claim.ts";
import { notTextCopy } from "./variables.ts";
import { reviewedCollections } from "../operator-data/collections.ts";
import { thinkers } from "../operator-ink/config.ts";
import { usesOrderBooks } from "../../apps/api/public/chains.js";

export const probeCopy = {
  key: {
    pass: "OpenSea key works.",
    missing: "Set OPENSEA_API_KEY in your hosting dashboard.",
    fail: "OpenSea refused this key. Create a new one and replace it in your hosting dashboard.",
    unread: "Couldn't read OpenSea. Retry.",
  },
  rpc: {
    pass: "RPC answers and can simulate a sale.",
    missing: "Set RPC_URL in your hosting dashboard.",
    fail: "The RPC couldn't simulate a transfer with tracing. Check your RPC provider.",
    unread: "Couldn't read the RPC. Retry.",
  },
  storage: {
    pass: "Storage ready.",
    missing: "Set up storage in your hosting dashboard.",
    fail: "Storage couldn't be read. Check your hosting dashboard.",
    unread: "Couldn't read storage. Retry.",
  },
  book: {
    pass: "First book read complete.",
    missing: "Waiting for your marketplace settings.",
    fail: "The first book read failed. Retry.",
    unread: "Couldn't read the book. Retry.",
  },
  credits: {
    pass: "Your footer credits each data source you use.",
    missing: "Waiting for your marketplace settings.",
    fail: "Your footer doesn't credit every data source you use. Put the disclosure slot back in your design's frame.",
    unread: "Couldn't render your home page to check its footer. Retry.",
  },
} as const;

export const bookReading = {
  book: "Reading the first book…",
  pools: "Reading the first NFTX pool prices…",
} as const;

const inkRpcMissing = "Set INK_RPC_URL in your hosting dashboard.";
export const sharedRpcPass = "The shared public RPC answers and can simulate a sale.";
const wrongChain = "The RPC answered for a different chain. Check the endpoint in your hosting dashboard.";
const rpcRedirect = "The RPC address redirects. Set RPC_URL to the final address in your hosting dashboard.";
const inkRpcRedirect = "The RPC address redirects. Set INK_RPC_URL to the final address in your hosting dashboard.";
const readRpcWrongChain = "READ_RPC_URL answered for a different chain. Set it to an Ethereum mainnet endpoint in your hosting dashboard.";
const readRpcRedirect = "The read RPC address redirects. Set READ_RPC_URL to the final address in your hosting dashboard.";
const readRpcUnread = "Couldn't read the chain and latest block from READ_RPC_URL. Retry.";
const timeout = () => AbortSignal.timeout(5_000);
const notText = (value: unknown) => value !== undefined && typeof value !== "string";

export function fixedProbe(kind: keyof typeof probeCopy, result: ProbeResult, settings: OperatorSettings | null): ProbeResult {
  const state = Object.hasOwn(probeCopy[kind], result.state) ? result.state : "unread";
  if (kind === "book" && state === "unread" &&
      (result.sentence === bookReading.book || result.sentence === bookReading.pools)) return { state, sentence: result.sentence };
  if (kind === "key" && state === "fail" && slugSentences.includes(result.sentence)) return { state, sentence: result.sentence };
  if (kind === "key" && state === "unread" && result.sentence === keyUnconfirmed) return { state, sentence: keyUnconfirmed };
  if (state === "fail" && ((kind === "key" && result.sentence === notTextCopy.OPENSEA_API_KEY) ||
      (kind === "rpc" && result.sentence === (settings?.chainId === 57073 ? notTextCopy.INK_RPC_URL : notTextCopy.RPC_URL)))) {
    return { state, sentence: result.sentence };
  }
  if (kind === "rpc" && state === "missing" && settings?.chainId === 57073) return { state, sentence: inkRpcMissing };
  if (kind === "rpc" && state === "pass" && usesOrderBooks(settings?.chainId) && result.sentence === sharedRpcPass) return { state, sentence: sharedRpcPass };
  if (kind === "rpc" && state === "fail" && result.sentence === wrongChain) return { state, sentence: wrongChain };
  if (kind === "rpc" && state === "fail" && result.sentence === (settings?.chainId === 57073 ? inkRpcRedirect : rpcRedirect)) {
    return { state, sentence: result.sentence };
  }
  if (kind === "rpc" && settings?.chainId === 1 &&
      ((state === "fail" && (result.sentence === readRpcWrongChain || result.sentence === readRpcRedirect)) ||
       (state === "unread" && result.sentence === readRpcUnread))) return { state, sentence: result.sentence };
  return { state, sentence: probeCopy[kind][state] };
}

const sender = "0x0d8096f7a464bc346c9e8fcd05a6a22a7c915c1a";
const receiver = "0x28124a2244756ab5460b221c8a83f47b9a2c377a";
const topic = (address: string) => "0x" + address.slice(2).padStart(64, "0");
const transfer = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const quantity = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i;
const isQuantity = (value: unknown): value is string => typeof value === "string" && quantity.test(value);

function tracedTransfer(value: unknown): boolean {
  if (!Array.isArray(value) || value.length !== 1) return false;
  const call = value[0]?.calls?.[0];
  if (call?.status !== "0x1" || !Array.isArray(call.logs)) return false;
  // The traced one-wei transfer: from 0xee…ee today, from EIP-7708's system address on a chain that has it
  // (Sepolia now), read on every chain by one rule (apps/api/src/ether-logs.ts). Two forms that disagree fail.
  const wellFormed = call.logs.filter((log: { address?: unknown; topics?: unknown; data?: unknown } | null) => typeof log?.address === "string" &&
    Array.isArray(log.topics) && log.topics.every((t: unknown) => typeof t === "string") && typeof log.data === "string");
  const ether = etherLogReader(wellFormed as { address: string; topics: string[]; data: string }[]);
  if (!ether.readable) return false;
  return call.logs.some((log: { address?: unknown; topics?: unknown; data?: unknown } | null) => {
    if (typeof log?.address !== "string" || ether.kind({ address: log.address }) !== "ether" ||
        typeof log.data !== "string" || !/^0x0{63}1$/i.test(log.data)) return false;
    const topics: unknown = log.topics;
    return Array.isArray(topics) && topics.length === 3 &&
      [transfer, topic(sender), topic(receiver)].every((expected, index) => {
        const actual: unknown = topics[index];
        return typeof actual === "string" && actual.toLowerCase() === expected;
      });
  });
}

/**
 * The setup page's sentences for a slug OpenSea does not hold, or holds for another contract. Each says
 * where the slug can be corrected: the field under the checks for stored settings (claim.ts changeOptions),
 * the hosting dashboard for a site set up by hand (claim.ts status picks it), and nowhere on the site for
 * a slug that comes with this kit's built-in list or THINKERS_.
 */
export const slugMismatch = "OpenSea doesn't list your collection's contract under its slug. Correct the OpenSea slug below.";
export const slugMismatchByHand = "OpenSea doesn't list your collection's contract under its slug. Correct its openseaSlug in MARKET_REVIEWED_COLLECTIONS in your hosting dashboard.";
export const slugMismatchFixed = "OpenSea doesn't list this collection's contract under the slug that comes with the template. Switch OpenSea off, or update your marketplace once a release corrects it.";
const slugSentences: string[] = [slugMismatch, slugMismatchByHand, slugMismatchFixed];

/**
 * OpenSea answered the key check's request without a key as well, so its answer said nothing about the key.
 * Unread, not a pass: OpenSea refused requests with no key or a made-up one when this was written
 * (5 December 2026), and this keeps the line true if it stops doing so.
 */
export const keyUnconfirmed = "OpenSea answered without a key too, so this check could not confirm your key.";

/** The OpenSea slug and contract of the site's first collection, as its settings give them, and whether the slug is the operator's own. */
function firstCollection(settings: OperatorSettings): { slug: string; address: string; chain: string; own: boolean } | null {
  const address = settings.collections[0];
  if (!address) return null;
  if (settings.chainId === 57073) return address === thinkers.address ? { slug: thinkers.slug, address, chain: "ink", own: false } : null;
  const own = ownOpenSeaSlug(settings);
  if (own) return { ...own, chain: "ethereum", own: true };
  const pin = reviewedCollections().find(pin => pin.address === address);
  return pin?.openseaSlug ? { slug: pin.openseaSlug, address, chain: "ethereum", own: false } : null;
}

/**
 * The first collection's OpenSea slug when the operator named that collection themselves, on Ethereum:
 * the one slug the key check reads that the setup page can correct in place. Null for the built-in
 * collections, THINKERS_ and Sepolia, whose slugs are not the operator's to change.
 */
export function ownOpenSeaSlug(settings: OperatorSettings): { address: string; slug: string } | null {
  const address = settings.collections[0];
  const review = settings.chainId === 1 ? settings.reviews.find(review => review.address === address) : undefined;
  return review?.openseaSlug ? { address: review.address, slug: review.openseaSlug } : null;
}

/**
 * The operator's own key, tried on the operator's own collection: OpenSea's record of the collection's
 * slug, which also says whether that slug belongs to the site's contract. A 200 counts for the key only
 * if OpenSea refuses the same request with no key, so it is asked once more without one.
 */
export function openSeaProbe(key: string | undefined, fetcher: typeof fetch = fetch): SetupProbes["key"] {
  return async settings => {
    const result = (state: keyof typeof probeCopy.key): ProbeResult => ({ state, sentence: probeCopy.key[state] });
    if (notText(key)) return { state: "fail", sentence: notTextCopy.OPENSEA_API_KEY };
    if (!key?.trim()) return result("missing");
    const collection = firstCollection(settings);
    if (!collection) return result("unread");
    const mismatch: ProbeResult = { state: "fail", sentence: collection.own ? slugMismatch : slugMismatchFixed };
    const url = `https://api.opensea.io/api/v2/collections/${encodeURIComponent(collection.slug)}`;
    // Workers supports "manual". A redirect is unread and the key stays on this origin.
    const read = (headers: Record<string, string>) => fetcher(url, { headers, redirect: "manual", signal: timeout() });
    const drop = (response: Response) => { void response.body?.cancel().catch(() => undefined); };
    try {
      const response = await read({ "X-API-KEY": key.trim() });
      if (response.status === 401 || response.status === 403) { drop(response); return result("fail"); }
      if (response.status === 404) { drop(response); return mismatch; }
      if (!response.ok) { drop(response); return result("unread"); }
      const body = await response.json() as { contracts?: { address?: string; chain?: string }[] };
      const matches = (body.contracts ?? []).some(contract =>
        contract.address?.toLowerCase() === collection.address && contract.chain === collection.chain);
      if (!matches) return mismatch;
      // The same request once more, with no key. Only OpenSea refusing it shows the 200 was the key's doing.
      const keyless = await read({});
      drop(keyless);
      if (keyless.status === 401 || keyless.status === 403) return result("pass");
      return keyless.ok ? { state: "unread", sentence: keyUnconfirmed } : result("unread");
    } catch { return result("unread"); }
  };
}

/** Uses only the deployment's endpoint. The one-wei transfer exists only in the simulation. */
export function rpcProbe(
  endpoints: { ethereum?: string; ethereumRead?: string; ink?: string; sharedEthereum?: boolean }, fetcher: typeof fetch = fetch,
): SetupProbes["rpc"] {
  return async settings => {
    const ink = settings.chainId === 57073;
    const given: unknown = ink ? endpoints.ink : endpoints.ethereum;
    if (notText(given)) return { state: "fail", sentence: ink ? notTextCopy.INK_RPC_URL : notTextCopy.RPC_URL };
    const endpoint = (given as string | undefined)?.trim();
    const result = (state: keyof typeof probeCopy.rpc): ProbeResult => ({ state, sentence: probeCopy.rpc[state] });
    if (!endpoint) return { state: "missing", sentence: ink ? inkRpcMissing : probeCopy.rpc.missing };
    const signal = timeout();
    const redirected = new Error("RPC redirected.");
    async function read(method: string, params: unknown[] = [], url = endpoint!) {
      const response = await fetcher(url, {
        method: "POST", headers: { "Content-Type": "application/json" }, redirect: "manual", signal,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status >= 300 && response.status < 400) throw redirected;
        throw new Error("RPC request failed.");
      }
      const answer = await response.json() as { result?: unknown; error?: { code?: number } } | null;
      return answer?.error ? { error: answer.error.code ?? 0 } : { value: answer?.result };
    }
    try {
      const chain = (await read("eth_chainId")).value;
      if (!isQuantity(chain)) return result("unread");
      if (BigInt(chain) !== BigInt(settings.chainId)) return { state: "fail", sentence: wrongChain };
      if (settings.chainId === 1 && endpoints.ethereumRead && endpoints.ethereumRead !== endpoint) {
        try {
          const readChain = (await read("eth_chainId", [], endpoints.ethereumRead)).value;
          if (!isQuantity(readChain)) return { state: "unread", sentence: readRpcUnread };
          if (BigInt(readChain) !== 1n) return { state: "fail", sentence: readRpcWrongChain };
          const readBlock = (await read("eth_blockNumber", [], endpoints.ethereumRead)).value;
          if (!isQuantity(readBlock)) return { state: "unread", sentence: readRpcUnread };
        } catch (error) {
          return error === redirected ? { state: "fail", sentence: readRpcRedirect } : { state: "unread", sentence: readRpcUnread };
        }
      }
      const block = (await read("eth_blockNumber")).value;
      if (!isQuantity(block)) return result("unread");
      const simulated = await read("eth_simulateV1", [{
        validation: false, traceTransfers: true,
        blockStateCalls: [{
          blockOverrides: { baseFeePerGas: "0x0" },
          stateOverrides: { [sender]: { balance: "0x1000000000000000000", code: "0x" }, [receiver]: { code: "0x" } },
          calls: [{ from: sender, to: receiver, value: "0x1", maxFeePerGas: "0x0", maxPriorityFeePerGas: "0x0" }],
        }],
      }, block]);
      if (!tracedTransfer(simulated.value)) return result("fail");
      return !ink && endpoints.sharedEthereum ? { state: "pass", sentence: sharedRpcPass } : result("pass");
    } catch (error) {
      if (error === redirected) return { state: "fail", sentence: ink ? inkRpcRedirect : rpcRedirect };
      return result("unread");
    }
  };
}
