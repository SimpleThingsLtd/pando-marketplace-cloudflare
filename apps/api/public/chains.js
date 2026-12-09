// The facts of each chain a marketplace can run on, in one place that the server
// and the browser both read. A site has one chain, fixed by its settings. Code that
// differs by chain asks this module instead of testing a chain ID.
//
// Nothing here is a setting: an operator chooses a chain, never these facts. The
// contracts each chain uses are vetted in docs/contract-vetting-*.md (rule 6).

import { pageBoot } from "./page-context.js";

/**
 * @typedef {"opensea" | "nftx-v2" | "nftx-v4" | "native"} ChainVenue
 * @typedef {{
 *   id: number,
 *   hex: string,
 *   name: string,
 *   shortName: string,
 *   testnet: boolean,
 *   currency: string,
 *   wrappedCurrency: string,
 *   wrappedEther: string,
 *   explorer: string,
 *   publicRpc: string | null,
 *   venues: readonly ChainVenue[],
 *   dataService: boolean,
 *   orderBooks: boolean,
 *   prunedLogs: boolean,
 *   retriedReads: boolean,
 *   nftxV4OnChain: boolean,
 * }} Chain
 */

/** @type {Readonly<Record<number, Readonly<Chain>>>} */
export const CHAINS = Object.freeze({
  1: Object.freeze({
    id: 1, hex: "0x1", name: "Ethereum", shortName: "Ethereum", testnet: false,
    currency: "ETH", wrappedCurrency: "WETH",
    wrappedEther: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
    explorer: "https://etherscan.io",
    // viem's own default for Ethereum mainnet, a shared public endpoint that may be rate-limited.
    publicRpc: "https://ethereum.reth.rs/rpc",
    venues: Object.freeze(["opensea", "nftx-v2", "nftx-v4", "native"]),
    dataService: true, orderBooks: true, prunedLogs: false,
    retriedReads: false,
    // NFTX V4 is priced with NFTX's quote service and the rehearsed routes (public/nftx-routes-data.js).
    nftxV4OnChain: false,
  }),
  57073: Object.freeze({
    id: 57073, hex: "0xdef1", name: "Ink", shortName: "Ink", testnet: false,
    currency: "ETH", wrappedCurrency: "WETH",
    wrappedEther: "0x4200000000000000000000000000000000000006",
    explorer: "https://explorer.inkonchain.com",
    // An Ink site names its own RPC (INK_RPC_URL); there is no public default.
    publicRpc: null,
    venues: Object.freeze(["opensea", "nftx-v2", "nftx-v4", "native"]),
    // Ink runs its own reviewed-collection market (examples/operator-ink), not the order-book engine.
    dataService: true, orderBooks: false, prunedLogs: false,
    retriedReads: false,
    nftxV4OnChain: false,
  }),
  11155111: Object.freeze({
    id: 11155111, hex: "0xaa36a7", name: "Sepolia test network", shortName: "Sepolia", testnet: true,
    // Test ether is worth nothing. Amounts read as test ether so nobody takes them for ETH.
    currency: "SepoliaETH", wrappedCurrency: "Sepolia WETH",
    // WETH9 on Sepolia: the same code as mainnet WETH9 apart from the compiler's metadata hash
    // (docs/contract-vetting-2026-12-04-sepolia.md has the comparison and the choice).
    wrappedEther: "0xfff9976782d46cc05630d1f6ebab18b2324d6b14",
    explorer: "https://sepolia.etherscan.io",
    // A public endpoint that needs no key. It served eth_call with state overrides and log ranges on 4 December 2026.
    publicRpc: "https://ethereum-sepolia-rpc.publicnode.com",
    // OpenSea stopped serving test networks in 2025: a Sepolia site shows its own listings and
    // offers, and NFTX V4's test deployment, whose pools it reads from the chain (nftxV4OnChain).
    // NFTX never deployed V2 to Sepolia.
    venues: Object.freeze(["native", "nftx-v4"]),
    // The same order-book engine as Ethereum: Seaport 1.6 orders through OpenSea's conduit.
    dataService: false, orderBooks: true,
    // The public node keeps logs for about the last 10,000 blocks and answers older ranges with
    // JSON-RPC error 4444 (read on 4 December 2026). Only on such a chain do the indexers handle that.
    prunedLogs: true,
    // The public node is several nodes behind one address: a block number one gave can be
    // "block not found" at the next, and a read can be refused under load. The order paths ask
    // again a few times (src/chain.ts readRetryFetch).
    retriedReads: true,
    // NFTX's quote service has no Sepolia routes (404 UNISWAP_NO_QUOTE, 4 December 2026), so a
    // Sepolia site prices NFTX V4 from the chain: the Locker, NFTX's hook and Uniswap's V4Quoter,
    // whose code it checks against the vetting record first (apps/api/src/nftx-v4-onchain.ts,
    // docs/contract-vetting-2026-12-05-sepolia-nftx.md).
    nftxV4OnChain: true,
  }),
});

export const ETHEREUM = 1;
export const INK = 57073;
export const SEPOLIA = 11155111;

/** The chains an operator's Cloudflare marketplace can be set up for. */
export const MARKET_CHAIN_IDS = Object.freeze([ETHEREUM, INK, SEPOLIA]);

/** @param {unknown} id @returns {Readonly<Chain> | null} */
export function chainOf(id) {
  const n = typeof id === "string" && /^\d{1,9}$/.test(id) ? Number(id) : id;
  return typeof n === "number" && Object.hasOwn(CHAINS, n) ? CHAINS[n] ?? null : null;
}

/** Whether a site on this chain runs the order-book engine in apps/api (Ethereum and Sepolia). @param {unknown} id */
export const usesOrderBooks = id => chainOf(id)?.orderBooks === true;

/** @param {unknown} id */
export const isTestnet = id => chainOf(id)?.testnet === true;

/** Whether this chain's NFTX V4 pools are priced from the chain rather than NFTX's quote service (Sepolia). @param {unknown} id */
export const nftxV4OnChain = id => chainOf(id)?.nftxV4OnChain === true;

/** @param {unknown} id @param {ChainVenue} venue */
export const chainHasVenue = (id, venue) => chainOf(id)?.venues.includes(venue) === true;

/** A transaction, address or token link on the chain's block explorer, or null for an unknown chain. */
/** @param {unknown} id @param {"tx" | "address" | "token"} kind @param {string} value */
export function explorerLink(id, kind, value) {
  const chain = chainOf(id);
  return chain ? `${chain.explorer}/${kind}/${value}` : null;
}

/** The chain's native currency as shown beside an amount: "ETH", or "SepoliaETH" on the test network. */
/** @param {unknown} id */
export const currencyOf = id => chainOf(id)?.currency ?? "ETH";

/** The wrapped currency as shown beside an amount: "WETH", or "Sepolia WETH" on the test network. */
/** @param {unknown} id */
export const wrappedCurrencyOf = id => chainOf(id)?.wrappedCurrency ?? "WETH";

/**
 * The line every page of a test-network site carries, as markup, or "" on any other chain. Its
 * words are fixed here, so nothing from outside reaches it. It comes with its own style, so a
 * page on another chain carries neither the line nor its rules. role="note" keeps it in the
 * accessibility tree without announcing it as an alert on every page.
 */
/**
 * @param {unknown} id
 * @param {readonly string[]} [venues] the site's venues: with NFTX V4 on a chain whose pools are NFTX's test deployment, one more sentence says so
 */
export function testnetBanner(id, venues) {
  const notice = testnetNotice(id);
  if (!notice) return "";
  const pools = venues?.includes("nftx-v4") && nftxV4OnChain(id) ? ` ${NFTX_TEST_NOTICE}` : "";
  // Placed as the first child of <body>, after the design's styles. The design validator refuses any
  // stylesheet that names the notice (design-check.mjs), and these rules hold its box, visibility and
  // colours with !important under a selector of five ids, which an ordinary design rule cannot outrank.
  const at = "html > body > p#pando-testnet-notice#pando-testnet-notice#pando-testnet-notice#pando-testnet-notice#pando-testnet-notice.testnet-banner[data-testnet]";
  return `<style>${at}{display:block!important;visibility:visible!important;opacity:1!important;position:sticky!important;top:0!important;left:auto!important;z-index:2147483647!important;`
    + `box-sizing:border-box!important;width:auto!important;height:auto!important;min-height:0!important;max-height:none!important;margin:0!important;padding:10px 16px!important;`
    + `transform:none!important;clip:auto!important;clip-path:none!important;filter:none!important;mix-blend-mode:normal!important;overflow:visible!important;`
    + `background:#7a1f1f!important;color:#fff!important;font:600 15px/1.4 system-ui,sans-serif!important;text-align:center!important;text-indent:0!important;`
    + `border:0!important;border-bottom:3px solid #ffd24d!important;content-visibility:visible!important}`
    + `${at} strong{color:#ffd24d!important;letter-spacing:.02em}</style>`
    + `<p id="pando-testnet-notice" class="testnet-banner" role="note" data-testnet><strong>TEST NETWORK.</strong> ${notice}${pools}</p>`;
}

/** The sentence a test-network site with NFTX V4 adds to its notice. Fixed words, so nothing from outside reaches it. */
export const NFTX_TEST_NOTICE = "Its NFTX pool is NFTX's own test deployment, which NFTX can pause, and a sale into it fails if the pool's test ether runs out.";

/** The words every page of a test-network site carries. One sentence each, so a screen reader reads them whole. */
/** @param {unknown} id @returns {string | null} */
export function testnetNotice(id) {
  const chain = chainOf(id);
  if (!chain?.testnet) return null;
  return `This marketplace runs on the ${chain.name}. Its tokens, NFTs and prices have no real value, and nothing here is on Ethereum mainnet.`;
}

let serverChain = () => ETHEREUM;

/**
 * The chain of the site being drawn. In the browser the page says so on <body data-chain-id>,
 * which only a site on another chain than Ethereum carries; on the server the Worker registers
 * how to tell for the request being rendered (src/ui/operator-copy.ts).
 */
export function siteChain() {
  if (typeof document === "undefined") return serverChain();
  const id = Number(pageBoot(document)?.chainId ?? document.body?.dataset?.chainId);
  return chainOf(id) ? id : ETHEREUM;
}

/** @param {() => number} read */
export function setServerChain(read) { serverChain = read; }

/**
 * Before any signature or transaction: the wallet must be on the site's chain. `current` is the
 * wallet's eth_chainId as just read. On Ethereum the page says so and stops, as it always has. On
 * another chain the page asks the wallet to switch. A wallet that refuses (any wallet error, which
 * carries a numeric code) stops the step with a plain sentence and is asked for nothing more. A
 * switch changes the connection, which ends the operation pinned to it (wallet-provider.js), so
 * when that happens the step stops and says to press again: the next press runs on the site's
 * chain. A wallet that switched without ending the operation goes straight on.
 * @param {{ request: (args: { method: string, params?: unknown[] }) => Promise<unknown> }} wallet
 * @param {unknown} current
 * @param {number} [chainId]
 */
export async function onSiteChain(wallet, current, chainId = siteChain()) {
  if (Number(current) === chainId) return;
  const chain = chainOf(chainId);
  if (!chain || chainId === ETHEREUM) throw new Error("Switch your wallet to Ethereum.");
  const refused = `Your wallet is not on the ${chain.name}. Switch it to the ${chain.name} (chain ${chain.id}) and try again. Nothing was signed or sent.`;
  const switched = `Your wallet is now on the ${chain.name}. Press the button again to continue. Nothing was signed or sent.`;
  try { await wallet.request({ method: "wallet_switchEthereumChain", params: [{ chainId: chain.hex }] }); }
  catch (error) {
    if (typeof (/** @type {any} */ (error))?.code === "number") throw new Error(refused);
    throw new Error(switched);
  }
  let now;
  try { now = Number(await wallet.request({ method: "eth_chainId" })); }
  catch { throw new Error(switched); }
  if (now !== chainId) throw new Error(refused);
}

/**
 * What a JSON answer says about a test network: nothing on any other chain, so an Ethereum site's
 * answers are what they were; on a test network its name, that it is one, and the same sentence
 * the pages carry.
 * @param {unknown} id
 */
export function testnetFacts(id) {
  const chain = chainOf(id);
  if (!chain?.testnet) return {};
  return { network: { chainId: chain.id, name: chain.name, testnet: true, currency: chain.currency, notice: testnetNotice(chain.id) } };
}

/**
 * A currency as a page shows it: ETH and WETH on Ethereum, unchanged; SepoliaETH and Sepolia WETH on
 * the Sepolia test network, so an amount there is not taken for real ether.
 * @param {string | null | undefined} [currency]
 */
export function shownCurrency(currency) {
  const site = siteChain();
  const shown = currency ?? "ETH";
  if (site === ETHEREUM) return shown;
  return shown === "WETH" ? wrappedCurrencyOf(site) : shown === "ETH" ? currencyOf(site) : shown;
}

// Logs of native (ether) transfers are not a fact of a chain: they are read the same way on every
// chain, by one rule in apps/api/src/ether-logs.ts. A traced simulation reports them from 0xee…ee
// today; a chain with EIP-7708 (Sepolia since 6 October 2026, Ethereum and Ink on their own
// dates) logs them from 0xff…fe. Neither address has code on any chain here, so a chain that has
// not adopted the rule cannot produce the second form, and one that has needs no new release.
