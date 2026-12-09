// Wallet orchestration only. The server quotes and simulates; a send happens
// solely in confirm(), after review of either one purchase or bounded queue
// spending. Every transaction still requires its own wallet confirmation.

import { chainOf, shownCurrency, siteChain } from "./chains.js";
const { checkPoolPurchase, checkPurchaseListings } = await import(`./wallet-review.js${new URL(import.meta.url).search}`);

/** The site's network as a sentence names it: Ethereum mainnet, or the Sepolia test network. */
const networkName = () => siteChain() === 1 ? "Ethereum mainnet" : `the ${chainOf(siteChain())?.name ?? "site's network"}`;
const switchSentence = () => `Switch your wallet to ${networkName()}.`;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const UINT = /^\d{1,78}$/;
const DATA = /^0x(?:[0-9a-fA-F]{2}){4,}$/;
const MAX_QUOTE_AGE = 30_000;
const MAX_QUEUE_CONSENT = 5 * 60_000;
const RPC_UINT = /^0x[0-9a-fA-F]+$/;
const keyOf = (id) => {
  if (typeof id !== "string" || !UINT.test(id)) throw new Error("A selected NFT has an invalid token ID.");
  return BigInt(id).toString();
};
const message = (error) => error instanceof Error ? error.message : String(error?.message ?? error);
const MAX_SEAPORT_CART = 20;
const SEAPORT_1_6 = "0x0000000000000068f116a894984e2db1123eb395";
const ERC721_TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/**
 * Which of a Seaport cart's NFTs the receipt shows reaching the buyer: ERC-721
 * Transfer logs from the collection to the buyer. Seaport skips a listing that
 * went stale, so a successful receipt does not mean every included NFT arrived.
 */
export function boughtFromReceipt(receipt, { buyer, collection, tokenIds }) {
  const word = (address) => `0x${String(address).toLowerCase().slice(2).padStart(64, "0")}`;
  const arrived = new Set();
  for (const log of Array.isArray(receipt?.logs) ? receipt.logs : []) {
    const t = log?.topics;
    if (!Array.isArray(t) || t.length !== 4 || String(t[0]).toLowerCase() !== ERC721_TRANSFER) continue;
    if (collection && String(log.address).toLowerCase() !== String(collection).toLowerCase()) continue;
    if (String(t[2]).toLowerCase() !== word(buyer)) continue;
    try { arrived.add(BigInt(t[3]).toString()); } catch { /* not a token id */ }
  }
  return tokenIds.filter((id) => arrived.has(BigInt(id).toString()));
}

/**
 * Every NFT of the collection the receipt shows reaching the buyer, in log
 * order: what a random redeem actually delivered (the vault picks them).
 * @param {any} receipt
 * @param {{ buyer: string, collection: string | null, from?: string | null }} recipient
 */
export function receivedFromReceipt(receipt, { buyer, collection, from = null }) {
  const word = (address) => `0x${String(address).toLowerCase().slice(2).padStart(64, "0")}`;
  const destination = word(buyer);
  const source = from ? word(from) : null;
  const received = new Set();
  for (const log of Array.isArray(receipt?.logs) ? receipt.logs : []) {
    const t = log?.topics;
    if (log?.removed || !Array.isArray(t) || t.length !== 4 || String(t[0]).toLowerCase() !== ERC721_TRANSFER || !HASH.test(t[3])) continue;
    if (!collection || String(log.address).toLowerCase() !== String(collection).toLowerCase()) continue;
    const id = BigInt(t[3]).toString();
    const sender = String(t[1]).toLowerCase();
    if (String(t[2]).toLowerCase() !== destination) received.delete(id);
    else if (!source || sender === source) received.add(id);
    else if (sender !== destination) received.delete(id);
  }
  return [...received];
}
const stepIdentity = (step) => JSON.stringify([step?.id, step?.source, step?.poolId ?? null, step?.orderHash ?? null, step?.listings ?? null, step?.tokenIds, step?.random ?? null]);
const RANDOM_POOL = /^v2-(0|[1-9][0-9]{0,5})$/;

/**
 * NFTX tokens share a purchase per pool (at most ten per call). Two or more
 * OpenSea and Hub listings share one Seaport 1.6 `fulfillAvailableAdvancedOrders`
 * call (at most twenty per call); a single listing keeps its direct step.
 */
export function buildPurchaseSteps(items) {
  if (!items.length) throw new Error("Select at least one NFT first.");
  if (items.length > 100) throw new Error("Select at most 100 NFTs for one purchase queue.");
  const seen = new Set();
  const grouped = new Map();
  // Random V2 redeems: a count per vault, no token IDs (the vault picks them).
  const random = new Map();
  for (const item of items) {
    if ((item?.source === "native" || item?.source === "nftx") && item.currency != null && item.currency !== "ETH") {
      throw new Error("This purchase requires a listing or pool priced in ETH. Refresh the selection.");
    }
    if (item?.random !== undefined) {
      if (item.source !== "nftx" || item.version !== "v2" || typeof item.poolId !== "string" || !RANDOM_POOL.test(item.poolId)
        || !Number.isInteger(item.random) || item.random < 1 || item.random > 100) throw new Error("A random NFT selection is invalid. Remove it and add it again.");
      random.set(item.poolId, (random.get(item.poolId) ?? 0) + item.random);
      continue;
    }
    const tokenId = keyOf(item.tokenId);
    if (seen.has(tokenId)) throw new Error(`Token #${tokenId} is selected more than once.`);
    seen.add(tokenId);
    if (item.source === "nftx" && typeof item.poolId === "string" &&
        ((item.version === "v2" && RANDOM_POOL.test(item.poolId)) || (item.version === "v4" && item.poolId === "v4"))) {
      const group = grouped.get(item.poolId) ?? [];
      group.push({ ...item, tokenId });
      grouped.set(item.poolId, group);
    } else if (item.source === "opensea" && /^opensea:0x[0-9a-fA-F]{64}$/.test(item.id)) {
      if (item.currency !== "ETH") throw new Error(`OpenSea checkout currently supports ETH-priced listings only. Remove token #${tokenId} priced in ${String(item.currency ?? "another currency")} to continue.`);
      const group = grouped.get("seaport") ?? [];
      group.push({ ...item, tokenId });
      grouped.set("seaport", group);
    } else if (item.source === "native" && /^native:0x[0-9a-fA-F]{64}$/.test(item.id)) {
      const group = grouped.get("seaport") ?? [];
      group.push({ ...item, tokenId });
      grouped.set("seaport", group);
    } else throw new Error(`Purchases from ${item.source === "native" ? `${ownVenueName()} listings` : item.source === "punks" ? "the Punks market" : "this source"} are not available in this queue. Remove those NFTs to continue.`);
  }
  const steps = [];
  for (const [key, group] of grouped.entries()) {
    if (key === "seaport") {
      if (group.length === 1) {
        const first = group[0];
        steps.push({
          id: `${first.source}:${steps.length}`,
          source: first.source,
          orderHash: first.id.slice(first.id.indexOf(":") + 1),
          tokenIds: [first.tokenId],
          items: [first],
          label: first.source === "native" ? `${ownVenueName()} listing` : "OpenSea",
        });
      } else {
        for (let i = 0; i < group.length; i += MAX_SEAPORT_CART) {
          const batch = group.slice(i, i + MAX_SEAPORT_CART);
          steps.push({
            id: `seaport:${steps.length}`,
            source: "seaport",
            listings: batch.map((item) => ({
              source: item.source,
              tokenId: item.tokenId,
              orderHash: item.id.slice(item.id.indexOf(":") + 1),
            })),
            tokenIds: batch.map((item) => item.tokenId),
            items: batch,
            label: `${batch.length} ${batch.length === 1 ? "listing" : "listings"} · Seaport`,
          });
        }
      }
      continue;
    }
    for (let i = 0; i < group.length; i += 10) {
      const batch = group.slice(i, i + 10);
      const first = batch[0];
      steps.push({
        id: `${first.source}:${steps.length}`,
        source: first.source,
        poolId: first.poolId,
        tokenIds: batch.map((item) => item.tokenId),
        items: batch,
        label: `NFTX ${first.version.toUpperCase()}`,
      });
    }
  }
  for (const [poolId, total] of random) {
    for (let left = total; left > 0; left -= 10) {
      const count = Math.min(10, left);
      steps.push({
        id: `nftx-random:${steps.length}`,
        source: "nftx",
        poolId,
        random: count,
        tokenIds: [],
        items: [{ id: `random:${poolId}`, source: "nftx", poolId, version: "v2", random: count }],
        label: `NFTX V2 · ${count} random`,
      });
    }
  }
  if (steps.reduce((sum, step) => sum + (step.random ?? step.tokenIds.length), 0) > 100) throw new Error("Select at most 100 NFTs for one purchase queue.");
  return steps;
}

function validTransaction(tx) {
  return tx?.chainId === siteChain() && ADDRESS.test(tx.to) && typeof tx.data === "string" && tx.data.length <= 200_002 &&
    DATA.test(tx.data) && typeof tx.value === "string" && UINT.test(tx.value);
}

// A transaction lookup can be missing or refer to a different hash. An
// operator receipt can release a purchase only for a complete, identified call.
function identifiedCall(tx, hash, buyer) {
  return tx?.hash?.toLowerCase() === hash.toLowerCase() && tx.from?.toLowerCase() === buyer
    && (tx.chainId == null || Number(tx.chainId) === siteChain()) && RPC_UINT.test(tx.nonce) && RPC_UINT.test(tx.value)
    && (tx.to === null || ADDRESS.test(tx.to)) && /^0x(?:[a-f\d]{2})*$/i.test(tx.input);
}

function validCartItems(quote) {
  if (quote.included !== undefined) {
    if (!Array.isArray(quote.included) || quote.included.length === 0) return false;
    for (const item of quote.included) {
      if (!item || !["opensea", "native"].includes(item.source) || typeof item.tokenId !== "string" || !UINT.test(item.tokenId)
        || typeof item.orderHash !== "string" || !HASH.test(item.orderHash) || typeof item.priceWei !== "string" || !UINT.test(item.priceWei)) return false;
    }
  }
  if (quote.skipped !== undefined) {
    if (!Array.isArray(quote.skipped)) return false;
    for (const item of quote.skipped) {
      if (!item || typeof item.tokenId !== "string" || !UINT.test(item.tokenId)
        || typeof item.orderHash !== "string" || !HASH.test(item.orderHash) || typeof item.reason !== "string") return false;
    }
  }
  return true;
}

export function validatePurchaseQuote(quote, startedAt, now) {
  if (!validTransaction(quote?.transaction) || quote?.simulation?.ok !== true || !UINT.test(quote.simulation.blockNumber)
    || typeof quote.quotedValueWei !== "string" || !UINT.test(quote.quotedValueWei)
    || typeof quote.maximumValueWei !== "string" || !UINT.test(quote.maximumValueWei)
    || quote.feeWei !== "0" || !Number.isFinite(quote.expiresAt) || !validCartItems(quote)) throw new Error("The purchase quote is incomplete. Request a new quote.");
  if (BigInt(quote.quotedValueWei) > BigInt(quote.maximumValueWei) || BigInt(quote.transaction.value) > BigInt(quote.maximumValueWei)) {
    throw new Error("The transaction exceeds the quoted maximum.");
  }
  if (now >= quote.expiresAt || now - startedAt >= MAX_QUOTE_AGE || now < startedAt) throw new Error("This quote has expired. Request a new quote.");
  return { ...quote, reviewedAt: startedAt, validUntil: Math.min(quote.expiresAt, startedAt + MAX_QUOTE_AGE) };
}

// Fixed-price listings name the selected order. A change to one listing must
// not be hidden by another cheaper listing (or a skipped listing) in a cart.
async function checkPurchase(step, quote, slippageBps, wallet, buyer, collection) {
  if (BigInt(quote.quotedValueWei) === 0n || (step.source !== "seaport" && quote.included !== undefined)) {
    throw new Error("The quote does not describe the selected purchase.");
  }
  if (step.source === "nftx") {
    const ceiling = (BigInt(quote.quotedValueWei) * (10_000n + BigInt(slippageBps)) + 9_999n) / 10_000n;
    if (quote.transaction.value !== quote.maximumValueWei || BigInt(quote.maximumValueWei) > ceiling) {
      throw new Error("The NFTX transaction does not match the reviewed route or spending limit.");
    }
    return checkPoolPurchase(quote.transaction, step, buyer, collection);
  }
  if (quote.transaction.to.toLowerCase() !== SEAPORT_1_6 || quote.transaction.value !== quote.maximumValueWei
    || quote.quotedValueWei !== quote.maximumValueWei) throw new Error("The fixed-price Seaport quote does not match its transaction.");
  const terms = { chainId: quote.transaction.chainId, collection, buyer, value: quote.transaction.value,
    expiresAt: quote.expiresAt, cart: step.source === "seaport" };
  function checkPrice(item, price, split) {
    const cap = item.takerWei ?? item.priceWei;
    if (cap != null && (!UINT.test(cap) || BigInt(price) > BigInt(cap))) {
      throw new Error("The listing price exceeds the displayed amount. Refresh the listings and review again.");
    }
    if (item.source === "native" && (split?.priceWei !== price ||
        ![split.sellerWei, split.hubFeeWei, split.royaltyWei].every(value => typeof value === "string" && UINT.test(value)) ||
        BigInt(split.sellerWei) + BigInt(split.hubFeeWei) + BigInt(split.royaltyWei) !== BigInt(price) ||
        (BigInt(split.hubFeeWei) > 0n && !ADDRESS.test(split.feeRecipient)) ||
        (BigInt(split.royaltyWei) > 0n && !ADDRESS.test(split.royaltyRecipient)))) {
      throw new Error("The native listing's signed payouts could not be verified. Request a fresh quote.");
    }
  }
  if (step.source !== "seaport") {
    checkPrice(step.items[0], quote.maximumValueWei, quote.listingSplit);
    return checkPurchaseListings(wallet, quote.transaction.data, { ...terms, listings: [{ source: step.source,
      tokenId: step.tokenIds[0], priceWei: quote.maximumValueWei, orderHash: step.orderHash, listingSplit: quote.listingSplit }] });
  }
  const selected = new Map(step.items.map(item => [item.id.toLowerCase(), item]));
  let total = 0n;
  for (const row of quote.included ?? []) {
    const key = row.source + ":" + row.orderHash.toLowerCase();
    const item = selected.get(key);
    if (!item || keyOf(item.tokenId) !== keyOf(row.tokenId)) throw new Error("The quote contains a different listing. Refresh the cart.");
    selected.delete(key);
    checkPrice(item, row.priceWei, row.listingSplit);
    total += BigInt(row.priceWei);
  }
  for (const row of quote.skipped ?? []) {
    const key = row.source + ":" + row.orderHash.toLowerCase();
    if (!selected.has(key) || keyOf(selected.get(key).tokenId) !== keyOf(row.tokenId)) {
      throw new Error("The skipped listing does not match this cart. Request a fresh quote.");
    }
    selected.delete(key);
  }
  if (selected.size) throw new Error("The quote does not account for every selected listing.");
  if (total <= 0n || total !== BigInt(quote.maximumValueWei)) throw new Error("The included listing prices do not add up to the wallet maximum.");
  if (quote.maximumFulfilled !== quote.included.length) throw new Error("The number of purchases differs from the included listings.");
  return checkPurchaseListings(wallet, quote.transaction.data, { ...terms, listings: quote.included });
}

/**
 * Dependencies are supplied so the financial state transitions can be
 * exercised without a browser, a real wallet, or a transaction on-chain.
 */
export class PurchaseQueue {
  /** @param {{provider: any, quote: Function, storage: any, storageKey: string, collection?: string | null, visible?: () => boolean, now?: () => number, onChange?: Function, onSuccess?: Function}} options */
  constructor({ provider, quote, storage, storageKey, collection = null, visible = () => globalThis.document?.hidden !== true, now = Date.now, onChange = () => {}, onSuccess = () => {} }) {
    this.provider = null;
    this.collection = collection;
    this.visible = visible;
    this.quoteRequest = quote;
    this.storage = storage;
    this.storageKey = storageKey;
    this.now = now;
    this.onChange = onChange;
    this.onSuccess = onSuccess;
    this.account = null;
    this.chainId = null;
    this.phase = "idle";
    this.steps = [];
    this.index = 0;
    this.quote = null;
    // Review and permission to advance are deliberately never persisted.
    this.review = null;
    this.autoContinue = false;
    this.reviewing = false;
    this.consent = null;
    this.workId = 0;
    this.continuing = false;
    this.pending = null;
    this.receipts = [];
    this.notice = "";
    this.epoch = 0;
    this.checking = false;
    this.connecting = false;
    this.restored = false;
    this.restore();
    this.setProvider(provider);
  }

  get locked() { return this.phase !== "idle" && this.phase !== "complete"; }
  get step() { return this.steps[this.index] ?? null; }
  get remainingItems() { return this.steps.slice(this.index).flatMap((step) => step.items); }
  changed() { this.onChange(this); }

  setProvider(provider) {
    if (this.provider && this.provider !== provider) this.invalidate("Wallet provider changed. Review the remaining purchases again.");
    if (this.provider?.removeListener) {
      this.provider.removeListener("accountsChanged", this.accountsChanged);
      this.provider.removeListener("chainChanged", this.chainChanged);
      this.provider.removeListener("disconnect", this.disconnected);
    }
    this.provider = provider;
    this.accountsChanged = (accounts) => {
      this.account = ADDRESS.test(accounts?.[0]) ? accounts[0].toLowerCase() : null;
      this.invalidate("Wallet account changed. Request a new quote for the current account.");
    };
    this.chainChanged = (chain) => {
      this.chainId = Number(chain);
      this.invalidate(`Wallet network changed. Use ${networkName()} to continue.`);
    };
    this.disconnected = () => {
      this.account = null;
      this.invalidate("The wallet disconnected. Reconnect to continue.");
    };
    provider?.on?.("accountsChanged", this.accountsChanged);
    provider?.on?.("chainChanged", this.chainChanged);
    provider?.on?.("disconnect", this.disconnected);
  }

  invalidate(notice) {
    this.epoch += 1;
    this.quote = null;
    this.revokeSequence();
    this.reviewing = false;
    // A wallet request or a submitted transaction may still be in flight.
    if (["quoted", "quoting", "ready"].includes(this.phase)) this.phase = "paused";
    this.notice = notice;
    this.changed();
  }

  /**
   * Follows the header's connection (wallet.js). The queue uses only the
   * wallet the header chose, and none until it has chosen one. A disconnect
   * or a different wallet withdraws any reviewed consent, whether or not the
   * wallet itself can withdraw this site's permission.
   * @param {{ provider?: any, account?: string | null }} [connection]
   */
  followWallet({ provider = null, account = null } = {}) {
    if (!account) {
      if (!this.provider && !this.account) return;
      this.setProvider(null);
      this.account = null;
      this.chainId = null;
      this.invalidate("The wallet disconnected. Connect and review the remaining purchases again.");
      return;
    }
    if (provider !== this.provider) this.setProvider(provider);
  }

  async refreshWallet(prompt = false) {
    if (!this.provider?.request) throw new Error("Install or open an Ethereum wallet to continue.");
    const provider = this.provider;
    const epoch = this.epoch;
    const [accounts, chain] = await Promise.all([
      this.provider.request({ method: prompt ? "eth_requestAccounts" : "eth_accounts" }),
      this.provider.request({ method: "eth_chainId" }),
    ]);
    if (provider !== this.provider || epoch !== this.epoch) throw new Error("The wallet changed while checking it. Review the remaining purchases again.");
    const account = ADDRESS.test(accounts?.[0]) ? accounts[0].toLowerCase() : null;
    const chainId = Number(chain);
    if (this.account !== account || this.chainId !== chainId) {
      this.account = account;
      this.chainId = chainId;
      this.invalidate(account ? "Wallet connected." : "Connect a wallet to continue.");
    }
    return { account, chainId };
  }

  async connect() {
    if (this.connecting) return;
    this.connecting = true;
    this.changed();
    try {
      await this.refreshWallet(true);
      this.notice = this.chainId === siteChain() ? "Wallet connected." : switchSentence();
    } catch (error) {
      this.notice = Number(error?.code) === 4001 ? "Wallet connection was declined." : message(error);
    }
    this.connecting = false;
    this.changed();
  }

  async switchToEthereum() {
    try {
      await this.provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: chainOf(siteChain())?.hex ?? "0x1" }] });
      await this.refreshWallet(false);
    } catch (error) { this.notice = Number(error?.code) === 4001 ? "Network change was declined." : message(error); }
    this.changed();
  }

  begin(items) {
    if (this.locked) throw new Error("Finish or leave the current purchase queue first.");
    this.workId += 1;
    this.epoch += 1;
    this.revokeSequence();
    this.steps = buildPurchaseSteps(items);
    this.index = 0;
    this.quote = null;
    this.pending = null;
    this.receipts = [];
    this.phase = "ready";
    this.notice = "Each purchase will be quoted and confirmed separately.";
    this.persist();
    this.changed();
  }

  edit() {
    if (this.pending || ["confirming", "pending", "uncertain", "quoting"].includes(this.phase)) return;
    this.epoch += 1;
    this.workId += 1;
    this.revokeSequence();
    this.steps = [];
    this.index = 0;
    this.quote = null;
    this.phase = "idle";
    this.notice = "Selection unlocked.";
    this.persist();
    this.changed();
  }

  revokeSequence() {
    this.autoContinue = false;
    this.consent = null;
    this.review = null;
  }

  pauseSequence() {
    this.workId += 1;
    this.invalidate(this.pending || this.phase === "confirming"
      ? "Later purchases are paused. The current wallet request or submitted transaction still needs to finish."
      : "Purchases paused. Review the remaining purchases when you are ready to continue.");
  }

  sequenceIsActive(review = this.consent) {
    return Boolean(review && this.autoContinue && this.consent === review && this.review === review
      && this.visible() && this.now() < review.expiresAt && review.buyer === this.account && review.epoch === this.epoch && this.chainId === siteChain());
  }

  assertReviewedStep(quote, review) {
    if (!this.visible() || this.now() >= review?.expiresAt) throw new Error("Guided checkout paused. Review the remaining purchases in this tab.");
    const approved = review?.steps.find((step) => step.id === this.step?.id);
    if (!approved || approved.identity !== stepIdentity(this.step)
      || review.buyer !== this.account || review.epoch !== this.epoch || this.chainId !== siteChain()
      || approved.to !== quote.transaction.to.toLowerCase()
      || (this.step?.source === "seaport" && quote.transaction.to.toLowerCase() !== SEAPORT_1_6)) {
      throw new Error("The purchase or wallet changed. Review the remaining purchases again.");
    }
    if (BigInt(quote.maximumValueWei) > BigInt(approved.maximumValueWei)
      || BigInt(quote.transaction.value) > BigInt(approved.maximumValueWei)) {
      throw new Error("The next purchase exceeds your reviewed maximum. Review the updated prices before continuing.");
    }
    if (Array.isArray(approved.included)) {
      const allowed = new Map(approved.included.map(item => [item.orderHash.toLowerCase(), item]));
      if (!Array.isArray(quote.included) || quote.included.some(item => {
        const signed = allowed.get(item.orderHash.toLowerCase());
        return !signed || signed.tokenId !== item.tokenId || signed.source !== item.source || BigInt(item.priceWei) > BigInt(signed.priceWei);
      })) {
        throw new Error("The listings in the Seaport cart changed. Review the remaining purchases again.");
      }
    }
  }

  async readStepQuote(step, buyer, epoch, slippageBps) {
    const startedAt = this.now();
    const identity = stepIdentity(step);
    const fixed = step.source === "opensea" || step.source === "native";
    const displayed = fixed ? step.items[0].takerWei ?? step.items[0].priceWei : null;
    const approved = this.consent?.steps.find(approved => approved.identity === identity);
    const accepted = approved?.maximumValueWei;
    const ceiling = accepted ?? displayed;
    const quote = await this.quoteRequest({
      source: step.source, ...(step.poolId ? { poolId: step.poolId } : {}),
      tokenIds: [...step.tokenIds], ...(step.random ? { random: step.random } : {}), ...(step.orderHash ? { orderHash: step.orderHash } : {}),
      ...(step.listings ? { listings: step.listings.map((item, i) => {
        const reviewed = approved?.included?.find(row => row.orderHash.toLowerCase() === item.orderHash.toLowerCase());
        const limit = reviewed?.priceWei ?? step.items[i].takerWei ?? step.items[i].priceWei;
        return { ...item, ...(limit != null && { maxValueWei: limit }) };
      }) } : {}),
      buyer, slippageBps, ...(ceiling != null ? { maxValueWei: ceiling } : {}),
    });
    if (epoch !== this.epoch || buyer !== this.account || this.chainId !== siteChain() || identity !== stepIdentity(step)) {
      throw new Error("The wallet or purchase changed while quoting. Review the remaining purchases again.");
    }
    const checked = validatePurchaseQuote(structuredClone(quote), startedAt, this.now());
    await checkPurchase(step, checked, slippageBps, this.provider, buyer, this.collection);
    if (epoch !== this.epoch || identity !== stepIdentity(step)) throw new Error("The wallet or purchase changed while checking the quote.");
    validatePurchaseQuote(checked, startedAt, this.now());
    return { ...checked, buyer, epoch, slippageBps, identity };
  }

  /** Review spending ceilings, not an atomic batch or reusable future calldata. */
  async prepareSequence(slippageBps = 100) {
    if (!this.step || this.pending || ["quoting", "confirming"].includes(this.phase)) return;
    const workId = ++this.workId;
    this.revokeSequence();
    this.quote = null;
    this.reviewing = true;
    this.phase = "quoting";
    this.notice = "Checking each remaining purchase and its maximum price…";
    this.changed();
    try {
      await this.refreshWallet(false);
      if (workId !== this.workId) return;
      if (!this.account) throw new Error("Connect a wallet first.");
      if (this.chainId !== siteChain()) throw new Error(switchSentence());
      this.phase = "quoting";
      this.reviewing = true;
      this.changed();
      const buyer = this.account;
      const epoch = this.epoch;
      const startIndex = this.index;
      const remaining = this.steps.slice(startIndex);
      const identities = remaining.map(stepIdentity);
      const quotes = new Array(remaining.length);
      let next = 0;
      let failed = false;
      const current = () => workId === this.workId && epoch === this.epoch && buyer === this.account
        && this.chainId === siteChain() && startIndex === this.index
        && JSON.stringify(identities) === JSON.stringify(this.steps.slice(startIndex).map(stepIdentity));
      const worker = async () => {
        try {
          while (!failed && current() && next < remaining.length) {
            const i = next++;
            quotes[i] = await this.readStepQuote(remaining[i], buyer, epoch, slippageBps);
          }
        } catch (error) { failed = true; throw error; }
      };
      // Two read-only simulations at a time keep large carts bounded.
      await Promise.all(Array.from({ length: Math.min(2, remaining.length) }, worker));
      if (workId !== this.workId) return;
      if (!current()) throw new Error("The wallet or selection changed. Review the remaining purchases again.");
      // Earlier results may have aged while the rest of a large cart was read.
      // Only their monetary ceilings are retained; future calls are re-quoted.
      if (this.now() >= quotes[0].validUntil) quotes[0] = await this.readStepQuote(remaining[0], buyer, epoch, slippageBps);
      if (workId !== this.workId) return;
      if (!current()) throw new Error("The wallet or selection changed. Review the remaining purchases again.");
      this.review = Object.freeze({
        buyer, epoch, slippageBps, startIndex, expiresAt: this.now() + MAX_QUEUE_CONSENT,
        maximumValueWei: quotes.reduce((total, quote) => total + BigInt(quote.maximumValueWei), 0n).toString(),
        steps: Object.freeze(remaining.map((step, i) => Object.freeze({
          id: step.id, label: step.label, tokenIds: Object.freeze([...step.tokenIds]), random: step.random ?? null, identity: identities[i],
          maximumValueWei: quotes[i].maximumValueWei, quotedValueWei: quotes[i].quotedValueWei,
          to: quotes[i].transaction.to.toLowerCase(),
          // A Hub listing's signed split, shown in the review (not part of the spending cap).
          listingSplit: quotes[i].listingSplit ?? null,
          included: Array.isArray(quotes[i].included) ? Object.freeze(quotes[i].included.map((item) => Object.freeze({ ...item }))) : null,
          skipped: Array.isArray(quotes[i].skipped) ? Object.freeze(quotes[i].skipped.map((item) => Object.freeze({ ...item }))) : null,
          maximumFulfilled: quotes[i].maximumFulfilled ?? null,
        }))),
      });
      this.quote = quotes[0];
      this.phase = "quoted";
      this.notice = remaining.length === 1 && remaining[0].source === "seaport"
        ? "Review which listings will be bought and the most that can be spent. A listing cancelled or bought by someone else meanwhile is skipped and refunded; if a seller moved an NFT another way, the whole transaction fails and only gas is spent."
        : "Review the maximum for each purchase. Start once here, then approve each request in your wallet.";
    } catch (error) {
      if (workId !== this.workId) return;
      this.revokeSequence();
      this.quote = null;
      this.phase = "paused";
      this.notice = message(error);
    } finally {
      if (workId === this.workId) { this.reviewing = false; this.changed(); }
    }
  }

  async confirmSequence() {
    if (this.phase !== "quoted" || !this.quote || !this.review || this.pending) return;
    try {
      this.assertReviewedStep(this.quote, this.review);
      this.consent = this.review;
      this.autoContinue = true;
      await this.confirm();
    } catch (error) {
      this.revokeSequence();
      this.quote = null;
      this.phase = "paused";
      this.notice = message(error);
      this.changed();
    }
  }

  async continueSequence(review) {
    if (this.continuing || !this.sequenceIsActive(review) || !this.step || this.pending || this.phase !== "ready") return;
    this.continuing = true;
    try {
      await this.prepare(review.slippageBps);
      if (this.sequenceIsActive(review) && this.phase === "quoted") await this.confirm();
    } finally {
      this.continuing = false;
      // A receipt poll can finish while confirm() is still learning a nonce.
      // That poll must not lose the next step merely because this lock was held.
      if (this.sequenceIsActive() && this.phase === "ready" && !this.pending) {
        await this.continueSequence(this.consent);
      }
    }
  }

  async prepare(slippageBps = 100) {
    if (!this.step || this.pending || ["quoting", "confirming"].includes(this.phase)) return;
    const workId = ++this.workId;
    this.quote = null;
    this.phase = "quoting";
    this.notice = "Checking availability, price and simulation…";
    this.changed();
    try {
      await this.refreshWallet(false);
      if (workId !== this.workId) return;
      if (!this.account) throw new Error("Connect a wallet first.");
      if (this.chainId !== siteChain()) throw new Error(switchSentence());
      this.phase = "quoting";
      this.changed();
      const buyer = this.account;
      const epoch = this.epoch;
      const step = this.step;
      const quote = await this.readStepQuote(step, buyer, epoch, slippageBps);
      if (workId !== this.workId) return;
      if (step !== this.step) throw new Error("The next purchase changed. Review the remaining purchases again.");
      if (this.autoContinue) this.assertReviewedStep(quote, this.consent);
      this.quote = quote;
      this.phase = "quoted";
      this.notice = "Review this purchase, then confirm it in your wallet.";
    } catch (error) {
      if (workId !== this.workId) return;
      this.revokeSequence();
      this.quote = null;
      this.phase = "paused";
      this.notice = message(error);
    }
    this.changed();
  }

  expireQuote() {
    if (this.consent && (!this.visible() || this.now() >= this.consent.expiresAt)) return this.pauseSequence();
    if (this.phase === "quoted" && this.now() >= this.quote.validUntil) {
      this.quote = null;
      this.revokeSequence();
      this.phase = "paused";
      this.notice = "The quote expired. Get a fresh quote before confirming.";
      this.changed();
    }
  }

  async confirm() {
    if (this.phase !== "quoted" || !this.quote || this.pending) return;
    const quote = structuredClone(this.quote);
    const consent = this.consent;
    const step = this.step;
    this.phase = "confirming";
    this.notice = "Checking your wallet before requesting confirmation…";
    this.changed();
    let requested = false;
    try {
      const { account, chainId } = await this.refreshWallet(false);
      if (account !== quote.buyer || chainId !== siteChain() || quote.epoch !== this.epoch) throw new Error("The wallet changed. Request a new quote.");
      if (step !== this.step || quote.identity !== stepIdentity(step)) throw new Error("The purchase changed. Review it again.");
      if (consent) {
        if (!this.sequenceIsActive(consent)) throw new Error("Purchases paused. Review the remaining purchases again.");
        this.assertReviewedStep(quote, consent);
      }
      validatePurchaseQuote(quote, quote.reviewedAt, this.now());
      await checkPurchase(step, quote, quote.slippageBps, this.provider, account, this.collection);
      if (quote.epoch !== this.epoch || this.step !== step || quote.identity !== stepIdentity(step) || (consent && !this.sequenceIsActive(consent))) {
        throw new Error("The wallet or purchase changed during verification. Review it again.");
      }
      validatePurchaseQuote(quote, quote.reviewedAt, this.now());
      const tx = quote.transaction;
      // Save an intent BEFORE opening the wallet. If the page reloads during
      // confirmation, it must not offer another send with an unknown outcome.
      this.pending = {
        hash: null, buyer: quote.buyer, transaction: tx, stepId: this.step.id, startedAt: this.now(),
        ...(Array.isArray(quote.included) ? { includedTokenIds: quote.included.map((item) => item.tokenId) } : {}),
      };
      this.persist();
      this.notice = `Wallet request ${this.index + 1} of ${this.steps.length}: ${step.label}, ${step.random ? step.random + " random NFTs" : step.tokenIds.map(id => "#" + id).join(", ")}.`;
      this.changed();
      requested = true;
      const hash = await this.provider.request({ method: "eth_sendTransaction", params: [{
        from: quote.buyer, to: tx.to, data: tx.data, value: `0x${BigInt(tx.value).toString(16)}`, chainId: chainOf(siteChain())?.hex ?? "0x1",
      }] });
      if (!HASH.test(hash)) throw new Error("The wallet did not return a transaction hash.");
      this.pending.hash = hash;
      this.phase = "pending";
      this.quote = null;
      this.notice = `Transaction submitted. Waiting for its ${siteChain() === 1 ? "Ethereum" : chainOf(siteChain())?.shortName ?? ""} receipt.`;
      try { this.persist(); } catch { this.notice += " Later purchases are paused. This tab could not save the hash; keep it open and copy the transaction link."; }
      this.changed();
      try { await this.observeNonce(); } catch { /* Some wallets do not index a newly sent transaction immediately. */ }
    } catch (error) {
      this.revokeSequence();
      this.quote = null;
      if (!requested || Number(error?.code) === 4001) {
        this.pending = null;
        this.phase = "paused";
        this.notice = Number(error?.code) === 4001 ? "Purchase declined in the wallet. Nothing else was sent." : message(error);
        try { this.persist(); } catch { /* The original storage error is already shown. */ }
      } else {
        this.phase = "uncertain";
        this.notice = "The wallet did not confirm whether it submitted the transaction. Check the wallet and enter its transaction hash below before continuing.";
        try { this.persist(); } catch { /* Retain the in-memory intent and block another send. */ }
      }
    }
    this.changed();
  }

  async discardUnsent(checkedActivity) {
    const held = this.pending;
    if (!checkedActivity || this.phase !== "uncertain" || !held || held.hash || held.originalHash || held.nonce != null) {
      throw new Error("Check wallet activity and confirm there is no submitted purchase first.");
    }
    await this.refreshWallet(false);
    if (this.pending !== held || this.phase !== "uncertain" || held.hash || this.account !== held.buyer || this.chainId !== siteChain()) {
      throw new Error("Reconnect the wallet that reviewed this purchase and check its activity.");
    }
    this.pending = null;
    this.revokeSequence();
    this.quote = null;
    this.phase = "paused";
    this.notice = "The unsent request was cleared. Review the purchase again to continue.";
    this.persist();
    this.changed();
  }

  async trackHash(hash) {
    const pending = this.pending;
    if (!pending || !HASH.test(hash)) throw new Error("Enter the full transaction hash from your wallet.");
    const heldHash = pending.hash;
    const stillCurrent = () => {
      if (this.pending !== pending || pending.hash !== heldHash) throw new Error("The pending purchase changed while checking the transaction. Review its current status.");
    };
    await this.refreshWallet(false);
    stillCurrent();
    if (this.chainId !== siteChain()) throw new Error(switchSentence());
    const originalNonce = pending.hash ? await this.observeNonce(pending) : null;
    stillCurrent();
    const tx = await this.provider.request({ method: "eth_getTransactionByHash", params: [hash] });
    stillCurrent();
    if (!tx || tx.from?.toLowerCase() !== pending.buyer || !RPC_UINT.test(tx.nonce) ||
        !identifiedCall(tx, hash, pending.buyer)) {
      throw new Error("That transaction does not match this purchase. Check the hash in your wallet.");
    }
    const nonce = BigInt(tx.nonce).toString();
    if (originalNonce !== null && nonce !== originalNonce) throw new Error("That transaction has a different nonce and cannot replace this purchase.");
    const purchase = this.matchesPurchase(tx, pending);
    const isOriginal = hash.toLowerCase() === (pending.originalHash ?? heldHash)?.toLowerCase();
    if (isOriginal && !purchase) throw new Error("The original transaction does not match the reviewed purchase.");
    if (originalNonce === null && !purchase) throw new Error("That transaction does not match this purchase. Its original nonce is unknown, so a cancellation cannot be verified.");
    if (originalNonce === null && tx.blockNumber != null) {
      const block = await this.provider.request({ method: "eth_getBlockByNumber", params: [tx.blockNumber, false] });
      stillCurrent();
      if (!RPC_UINT.test(block?.timestamp ?? "") || !Number.isFinite(pending.startedAt)) throw new Error("The transaction time could not be verified.");
      // Allow ordinary wallet/chain clock skew when the original hash was lost.
      if (Number(BigInt(block.timestamp)) * 1000 < pending.startedAt - 30_000) throw new Error("That transaction was mined before this purchase. Check the hash in your wallet.");
    }
    pending.originalHash ??= pending.hash ?? hash;
    pending.hash = hash;
    pending.nonce = nonce;
    pending.nonceVerified = true;
    pending.replacement = !purchase;
    this.phase = "pending";
    this.notice = purchase ? "Transaction found. Waiting for its receipt." : "Replacement found with the same nonce. Waiting for its receipt before deciding whether this purchase was cancelled.";
    this.persist();
    this.changed();
  }

  matchesPurchase(tx, pending = this.pending) {
    if (!pending) return false;
    const wanted = pending.transaction;
    return tx?.from?.toLowerCase() === pending.buyer && tx.to?.toLowerCase() === wanted.to.toLowerCase()
      && tx.input?.toLowerCase() === wanted.data.toLowerCase() && RPC_UINT.test(tx.value) && BigInt(tx.value) === BigInt(wanted.value);
  }

  /** Only an observed transaction establishes the original wallet nonce. */
  async observeNonce(pending = this.pending) {
    if (!pending || this.pending !== pending) throw new Error("The pending purchase changed. Check its current status.");
    if (typeof pending.nonce === "string" && UINT.test(pending.nonce) && pending.nonceVerified === true) return pending.nonce;
    if (!pending.hash) throw new Error("The original transaction hash is not known yet.");
    const tracked = pending.hash;
    const hash = pending.originalHash ?? tracked;
    const tx = await this.provider.request({ method: "eth_getTransactionByHash", params: [hash] });
    if (this.pending !== pending || pending.hash !== tracked) throw new Error("The tracked transaction changed. Check it again.");
    if (!this.matchesPurchase(tx, pending) || !RPC_UINT.test(tx.nonce) ||
        !identifiedCall(tx, hash, pending.buyer) ||
        (pending.nonce !== undefined && pending.nonce !== BigInt(tx.nonce).toString())) {
      throw new Error("The wallet cannot verify the original transaction and its nonce yet. Keep this purchase paused and try again when it appears in the wallet.");
    }
    pending.nonce = BigInt(tx.nonce).toString();
    pending.nonceVerified = true;
    pending.originalHash = hash;
    this.persist();
    return pending.nonce;
  }

  async checkReceipt() {
    // Nothing is asked of a wallet until the header has connected one.
    if (!this.pending?.hash || this.checking || !this.provider?.request) return;
    this.checking = true;
    const pending = this.pending;
    const hash = pending.hash;
    let advance = null;
    try {
      const chain = await this.provider.request({ method: "eth_chainId" });
      if (this.pending !== pending) return;
      if (Number(chain) !== siteChain()) throw new Error(`Switch your wallet to ${networkName()} to track this transaction.`);
      await this.observeNonce(pending);
      if (this.pending !== pending || pending.hash !== hash) return;
      const receipt = await this.provider.request({ method: "eth_getTransactionReceipt", params: [hash] });
      if (this.pending !== pending || pending.hash !== hash) return;
      if (!receipt) {
        this.notice = "Still waiting for confirmation. If the wallet replaced or cancelled the transaction, check its activity before proceeding.";
        return;
      }
      if (receipt.transactionHash?.toLowerCase() !== hash.toLowerCase() || !["0x0", "0x1"].includes(receipt.status) ||
          !RPC_UINT.test(receipt.blockNumber ?? "")) {
        throw new Error("The wallet returned an unexpected receipt. Tracking will continue.");
      }
      const tx = await this.provider.request({ method: "eth_getTransactionByHash", params: [hash] });
      if (this.pending !== pending || pending.hash !== hash) return;
      if (!identifiedCall(tx, hash, pending.buyer) || BigInt(tx.nonce).toString() !== pending.nonce ||
          receipt.from?.toLowerCase() !== pending.buyer || receipt.to?.toLowerCase() !== tx.to?.toLowerCase() ||
          (tx.to === null && receipt.to !== null)) {
        throw new Error("The receipt and transaction do not match the tracked purchase or its replacement. Tracking will continue.");
      }
      const samePurchase = this.matchesPurchase(tx, pending);
      const differentCall = !samePurchase && hash.toLowerCase() !== pending.originalHash?.toLowerCase();
      if (!(pending.replacement ? differentCall : samePurchase)) throw new Error("The mined call differs from the tracked transaction. Tracking will continue.");
      const step = this.step;
      if (this.pending.replacement) {
        this.revokeSequence();
        this.pending = null;
        this.phase = "paused";
        this.notice = "A replacement transaction consumed this purchase's nonce. This purchase was replaced or cancelled; its NFTs remain selected. Earlier successful purchases remain completed.";
        this.persist();
      } else if (receipt.status === "0x1") {
        // For a Seaport cart, only what the receipt shows arriving counts as
        // bought; for a random redeem, whatever the vault sent is what was bought.
        const expected = pending.includedTokenIds ?? step.tokenIds;
        const recipient = { buyer: pending.buyer, collection: this.collection };
        if (!Array.isArray(receipt.logs)) throw new Error("The wallet has not returned the NFT transfer logs for this receipt yet.");
        let from = null;
        if (step.random) {
          const { nftxRoutesFor } = await import(`./nftx-routes.js${new URL(import.meta.url).search}`);
          if (this.pending !== pending || pending.hash !== hash) return;
          const vault = nftxRoutesFor(1, this.collection, "buy").find(route => route.poolId === step.poolId && route.version === "v2" && route.legacy);
          if (!vault) throw new Error("The reviewed vault for this random redemption could not be identified.");
          from = vault.poolToken;
        }
        const arrived = receivedFromReceipt(receipt, { ...recipient, from });
        const boughtTokenIds = step.random ? arrived : expected.filter(id => arrived.includes(id));
        const missed = expected.filter(id => !boughtTokenIds.includes(id));
        const deliveryUnconfirmed = step.random ? boughtTokenIds.length !== step.random
          : pending.includedTokenIds ? !boughtTokenIds.length : missed.length > 0;
        this.receipts.push({ hash, label: step.label, tokenIds: boughtTokenIds, blockNumber: receipt.blockNumber,
          ...(missed.length ? { undeliveredTokenIds: missed } : {}),
          ...(deliveryUnconfirmed ? { deliveryUnconfirmed: true } : {}) });
        this.index += 1;
        this.pending = null;
        if (deliveryUnconfirmed || !this.sequenceIsActive()) this.revokeSequence();
        this.phase = this.step ? "ready" : "complete";
        this.notice = this.step
          ? this.sequenceIsActive() ? "Purchase confirmed. Preparing the next wallet request…" : "Purchase confirmed. Review the remaining purchases to continue."
          : "All purchases in this queue are confirmed.";
        if (step.random) this.notice += boughtTokenIds.length
          ? ` The vault sent ${boughtTokenIds.map((id) => `#${id}`).join(", ")}.`
          : " The receipt shows no NFT reaching this wallet; check the transaction on Etherscan.";
        if (deliveryUnconfirmed) this.notice = "Transaction confirmed. The receipt could not verify delivery of " +
          (step.random ? "the reviewed NFT count" : missed.map(id => "#" + id).join(", ")) + ". Check transaction " + hash + " before another purchase.";
        else if (missed.length) this.notice += " The receipt shows no delivery of " + missed.map(id => "#" + id).join(", ") + ". Check the transaction before another purchase.";
        try { this.persist(); } catch { this.notice += " Later purchases are paused. Keep this tab open; its saved state could not be updated."; }
        this.onSuccess({ ...step, tokenIds: boughtTokenIds, ...(deliveryUnconfirmed && step.random ? { random: Math.min(boughtTokenIds.length, step.random) } : {}) }, receipt);
        if (this.step && this.sequenceIsActive()) advance = this.consent;
        if (!this.step) this.revokeSequence();
      } else {
        this.revokeSequence();
        this.pending = null;
        this.phase = "paused";
        this.notice = "This transaction reverted. The remaining NFTs are still selected. Earlier successful purchases remain completed; gas may have been spent.";
        this.persist();
      }
    } catch (error) {
      this.revokeSequence();
      this.notice = `Receipt not confirmed: ${message(error)} The purchase will not be sent again automatically.`;
    } finally {
      this.checking = false;
      this.changed();
    }
    if (advance) await this.continueSequence(advance);
  }

  persist() {
    try {
      const saved = JSON.stringify({ version: 1, steps: this.steps, index: this.index, pending: this.pending, receipts: this.receipts });
      this.storage.setItem(this.storageKey, saved);
      if (this.pending && this.storage.getItem(this.storageKey) !== saved) throw new Error("Pending purchase was not saved.");
    } catch {
      this.revokeSequence();
      throw new Error("This tab cannot save purchase progress. Allow session storage before sending a transaction.");
    }
  }

  restore() {
    try {
      const text = this.storage?.getItem(this.storageKey);
      if (!text) return;
      const saved = JSON.parse(text);
      if (saved.version !== 1 || !Array.isArray(saved.steps) || !Number.isInteger(saved.index) || saved.index < 0 || saved.index > saved.steps.length) return;
      if (saved.steps.length === 0) return;
      const rebuilt = buildPurchaseSteps(saved.steps.flatMap((step) => step.items));
      if (JSON.stringify(rebuilt) !== JSON.stringify(saved.steps)) return;
      if (saved.pending && (!validTransaction(saved.pending.transaction) || !ADDRESS.test(saved.pending.buyer)
        || (saved.pending.hash !== null && !HASH.test(saved.pending.hash))
        || (saved.pending.nonce !== undefined && (typeof saved.pending.nonce !== "string" || !UINT.test(saved.pending.nonce)))
        || (saved.pending.originalHash !== undefined && !HASH.test(saved.pending.originalHash))
        || (saved.pending.includedTokenIds !== undefined && (!Array.isArray(saved.pending.includedTokenIds) || !saved.pending.includedTokenIds.every((id) => typeof id === "string" && UINT.test(id))))
        || saved.pending.stepId !== saved.steps[saved.index]?.id)) return;
      this.steps = saved.steps;
      this.index = saved.index;
      this.pending = saved.pending;
      this.receipts = Array.isArray(saved.receipts) ? saved.receipts.filter((receipt) => HASH.test(receipt.hash)
        && typeof receipt.label === "string" && Array.isArray(receipt.tokenIds) && receipt.tokenIds.every((id) => typeof id === "string" && UINT.test(id))) : [];
      this.phase = this.pending ? this.pending.hash ? "pending" : "uncertain" : this.step ? "ready" : "complete";
      this.notice = this.pending ? "Restored the pending purchase. Check its receipt before continuing." : "Restored your purchase queue. Each remaining purchase needs a fresh quote.";
      this.restored = true;
    } catch { /* Never resume an unreadable or invalid stored intent. */ }
  }
}

/** The site's own orders as a venue, as site-voice.js names them; kept here so this module loads with no import (the Vercel storefront serves it alone). */
function ownVenueName() {
  return typeof document !== "undefined" && document.body?.dataset?.operatorMarket !== undefined ? "Marketplace" : "Pando";
}
