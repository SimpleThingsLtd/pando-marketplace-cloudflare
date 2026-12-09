// Listing an NFT you hold, from the NFT's sheet or its page.
//
// The Worker reads the chain and builds what the wallet signs; this file
// asks the wallet, and only when the holder presses a button: once to allow
// the exchange to transfer the NFT when it sells (a transaction, skipped if
// already allowed), and once to sign the listing (a signature, no gas). The
// signed listing goes back to the Worker, which checks it before it goes on
// the book. Nothing is listed or moved until the holder signs.

import { walletFormContext } from "./page-context.js";
import { shownCurrency, siteChain } from "./chains.js";
import { onSiteChain } from "./chains.js";
const { discardSent, followSent, loadSent, pageStorage, refreshSent, sendTracked, sentMarkup, trackSentHash } = /** @type {typeof import("./sent.js")} */
  (await import(`./sent.js${new URL(import.meta.url).search}`));
import { pinned, walletProvider } from "./wallet-provider.js";
const { checkListingPlan, withDomainType, CONDUIT, marketWarning, showEditedPrice } = await import(`./listing-review.js${new URL(import.meta.url).search}`);
export { withDomainType };
const { pandoCopy, listingReviewNote } = await import(`./render.js${new URL(import.meta.url).search}`);

const UINT = /^\d{1,78}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const message = (error) => (error?.code === 4001 ? "Declined in your wallet. Nothing was listed." : error instanceof Error ? error.message : String(error?.message ?? error));

/** "0.0123" ETH as wei, or null. At most 18 decimals, above zero. */
export function parseEth(text) {
  const match = /^\s*(\d{0,12})(?:\.(\d{0,18}))?\s*$/.exec(String(text ?? ""));
  if (!match || (match[1] === "" && !match[2])) return null;
  const wei = BigInt(match[1] || "0") * 10n ** 18n + BigInt((match[2] ?? "").padEnd(18, "0") || "0");
  return wei > 0n ? wei.toString() : null;
}
/** Wei as ETH, every significant digit. */
export function formatEth(wei) {
  const value = BigInt(wei);
  const whole = value / 10n ** 18n;
  const fraction = (value % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/**
 * The creator's line in an amounts list: what they receive and the full
 * address it goes to, shown before anything is signed. Empty for no royalty.
 */
export function creatorLine(wei, recipient, currency) {
  if (!wei || wei === "0" || !ADDRESS.test(recipient ?? "")) return "";
  return `<dt>Creator royalty</dt><dd>−${esc(formatEth(wei))} ${esc(shownCurrency(currency))}<span class="royalty-to">to ${esc(recipient)}</span></dd>`;
}

/** Some fees return to the selling wallet, for instance when the holder is the creator. */
export function sellerTotal(amounts, currency) {
  const total = BigInt(amounts.walletProceedsWei ?? amounts.sellerWei);
  const returned = total - BigInt(amounts.sellerWei);
  const unit = esc(shownCurrency(currency));
  const credit = returned > 0n ? `<dt>Fees paid to your wallet</dt><dd>+${formatEth(returned)} ${unit}</dd>` : "";
  return `${credit}<dt class="total">You receive</dt><dd class="total">${formatEth(total)} ${unit}</dd>`;
}

/** The markup for each step. `state` is a ListingFlow. */
export function listingMarkup(state) {
  if (!state.account) return `<p class="note list-connect">Hold this NFT? <button class="link-button" type="button" data-list-action="connect">Connect your wallet</button> to list it for sale.</p>`;
  if (state.account !== state.owner && state.phase !== "listed") return "";
  const head = `<h3 class="list-title">${pandoCopy("List on Pando")}</h3>`;
  if (state.phase === "listed" && state.listed?.replayed) {
    // The Hub already held this exact listing: say what the API says, not a fresh success.
    const already = state.listed.state === "suspended"
      ? `This listing was already here, and it is suspended: not shown to buyers now. ${esc(pandoCopy(state.listed.reason ?? ""))}`
      : "This listing was already on this collection's book. Nothing new was listed.";
    return `${head}<p class="list-done" role="status">${already}</p><p class="note">To cancel it, use Cancel under Your listing. That sends ${esc(state.prepared?.exchange ?? "the exchange")}'s own cancel from your wallet.</p>`;
  }
  if (state.phase === "listed") {
    // Drawn from what was signed, not from the form.
    const signed = state.signed ?? state.prepared;
    return `${head}<p class="list-done" role="status">Listed at <b>${esc(formatEth(signed.amounts.priceWei))} ${shownCurrency("ETH")}</b>. It is on this collection's book now, for anyone to buy until ${esc(new Date(signed.amounts.expiration * 1000).toUTCString())}.</p><p class="note">To cancel it before then, use Cancel under Your listing. That sends ${esc(signed.exchange)}'s own cancel from your wallet.</p>`;
  }
  const busy = ["preparing", "approving", "signing", "submitting"].includes(state.phase);
  if (state.ordersBlocked && !state.sent) return head + `<p class="note">${esc(state.ordersBlocked)}</p>`;
  const a = state.dirty ? null : state.prepared?.amounts;
  const feeTo = a?.feeWei !== "0" && ADDRESS.test(a?.feeRecipient ?? "") ? `<span class="royalty-to">to ${esc(a.feeRecipient)}</span>` : "";
  const seller = a ? `<dt class="total">You receive</dt><dd class="total">${esc(formatEth(a.sellerWei))} ${shownCurrency("ETH")}${state.feePolicy ? `<span class="royalty-to">to ${esc(state.owner)}</span>` : ""}</dd>` : "";
  const breakdown = a ? `<dl data-reviewed-terms class="list-amounts"><dt>Price</dt><dd>${esc(formatEth(a.priceWei))} ${shownCurrency("ETH")}</dd>${seller}<dt>${pandoCopy("Hub fee")} (${esc(a.feeBps / 100)}%)</dt><dd>−${esc(formatEth(a.feeWei))} ${shownCurrency("ETH")}${feeTo}</dd>${creatorLine(a.royaltyWei, a.royaltyRecipient, "ETH")}</dl><p data-reviewed-terms class="note">Expires ${esc(new Date(a.expiration * 1000).toUTCString())}. Settles through ${esc(state.prepared.exchange)}, an existing exchange contract that this site did not write. The buyer pays the price; gas for the approval, if one is needed, is extra.${a.royaltyWei !== "0" ? " The creator royalty is what this collection's contract reports for this NFT at this price, paid by the exchange in the same sale." : ""}</p>` : "";
  // Before the review the button sits on the form's own line; after it, the next wallet step sits under the amounts.
  const inline = !state.sent && (!state.prepared || state.dirty);
  let action = "";
  if (state.sent) action = sentMarkup(state.sent, "list");
  else if (inline) action = "";
  else if (!state.prepared.walletEnabled) action = `<button type="button" class="btn" data-list-action="prepare" hidden>Review again</button><p data-reviewed-terms class="note">Listing from a wallet is switched off on this site.</p>`;
  else if (state.priceWarning && !state.priceAccepted) action = `<p data-reviewed-terms class="note" role="alert">${esc(state.priceWarning)}</p><button class="btn" type="button" data-list-action="confirm-price">Keep this listing price</button>`;
  else if (state.prepared.approval) action = `<button class="btn primary" type="button" data-list-action="approve"${busy ? " disabled" : ""}>${state.phase === "approving" ? "Waiting for the approval…" : "1. Approve in wallet"}</button><p data-reviewed-terms class="note">OpenSea's conduit ${CONDUIT} can transfer NFTs in this collection for signed orders, including any you signed on OpenSea. One transaction; you pay its gas.</p>`;
  else action = `<button class="btn primary" type="button" data-list-action="sign"${busy ? " disabled" : ""}>${state.phase === "signing" ? "Sign in your wallet…" : state.phase === "submitting" ? "Listing…" : "Sign listing in wallet"}</button><p data-reviewed-terms class="note">A signature, not a transaction: no gas, and nothing moves until someone buys.</p>`;
  const go = inline ? `<button class="btn" type="button" data-list-action="prepare"${busy ? " disabled" : ""}>${state.phase === "preparing" ? "Checking…" : "Review listing"}</button>` : "";
  const hint = inline && !a ? '<p class="note">Signing a listing costs no gas. The first in a collection may need a one-time approval.</p>' : "";
  return `${head}<div class="list-form list-inline"><label class="list-price"><span class="vh">Price in ${shownCurrency("ETH")}</span><input type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-list-price value="${esc(state.priceText)}" placeholder="Price"${busy ? " disabled" : ""}><span class="unit" aria-hidden="true">${shownCurrency("ETH")}</span></label><label class="list-days"><span class="vh">Listed for</span><select data-list-days${busy ? " disabled" : ""}>${[1, 7, 30].map((d) => `<option value="${d}"${state.days === d ? " selected" : ""}>${d} ${d === 1 ? "day" : "days"}</option>`).join("")}</select></label>${go}</div>${hint}${breakdown}${action ? `<div class="bar">${action}</div>` : ""}<p class="purchase-status" role="status" aria-live="polite">${esc(pandoCopy(state.notice))}</p>`;
}

/**
 * One NFT's listing, from price to signed order. `provider` is the browser
 * wallet; `post` sends JSON to the Worker. Kept apart from the page so its
 * steps can be checked against a stand-in wallet.
 */
export class ListingFlow {
  /** @param {{ base: string, tokenId: string, owner: string, feePolicy?: { feeBps?: string, feeRecipient?: string } | null, provider?: any, post: (url: string, body: unknown) => Promise<any>, onChange?: (state: ListingFlow) => void, sleep?: (ms: number) => Promise<void>, storage?: any }} options */
  constructor({ base, tokenId, owner, feePolicy = null, provider = null, post, onChange = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), storage = null }) {
    Object.assign(this, { base, tokenId, feePolicy, owner: String(owner ?? "").toLowerCase(), provider, post, onChange, sleep, storage });
    // An approval the wallet has sent, until it is resolved (sent.js).
    this.sentKey = `${base}:list:${tokenId}`;
    this.sent = loadSent(this);
    this.following = false;
    this.signed = null;
    this.account = null;
    this.phase = "idle";
    this.priceText = "";
    this.days = 7;
    this.inputVersion = 0;
    this.priceAccepted = false;
    this.prepared = null;
    this.dirty = false;
    this.notice = "";
  }
  changed() { this.onChange(this); }
  setAccount(account) {
    const next = ADDRESS.test(account ?? "") ? account.toLowerCase() : null;
    if (this.account !== next) { this.inputVersion++; this.prepared = null; this.priceAccepted = false; }
    this.account = next;
    this.changed();
  }
  setInput(priceText, days) {
    if (priceText !== this.priceText || days !== this.days) {
      this.inputVersion++;
      this.dirty = Boolean(this.prepared);
      this.priceAccepted = false;
      if (this.dirty) this.notice = "Listing details changed. Review again.";
    }
    this.priceText = priceText;
    this.days = days;
  }
  checkPlan(plan) {

    // The site's own chain only: a form for another chain's collection reviews nothing.
    const collection = new RegExp(`^/v1/collections/${siteChain()}/(0x[0-9a-f]{40})$`, "i").exec(this.base)?.[1];
    if (!collection || this.owner !== this.account) throw new Error("Review the listing with the wallet that holds this NFT.");
    checkListingPlan(plan, { collection, seller: this.owner, tokenId: this.tokenId,
      priceWei: parseEth(this.priceText), durationSeconds: this.days * 86400 }, this.feePolicy);
  }
  get priceWarning() { return marketWarning(this.prepared?.amounts, "ask", value => formatEth(value) + " " + shownCurrency("ETH")); }
  confirmPrice() { if (this.phase === "idle" && !this.dirty && this.priceWarning) { this.priceAccepted = true; this.changed(); } }
  checkReviewed(p) {
    if (this.ordersBlocked || this.prepared !== p || this.dirty || !p.walletEnabled || this.priceWarning && !this.priceAccepted)
      throw new Error(this.ordersBlocked || "Review the current listing details before opening your wallet.");
    this.checkPlan(p);
  }
  async prepare() {
    if (this.ordersBlocked || this.phase !== "idle") return;
    const version = this.inputVersion;
    this.priceAccepted = false;
    const priceWei = parseEth(this.priceText);
    if (!priceWei) { this.notice = `Enter a price in ${shownCurrency("ETH")} above zero.`; return this.changed(); }
    this.phase = "preparing";
    this.notice = "";
    this.changed();
    try {
      const plan = await this.post(`${this.base}/listings/prepare`, { seller: this.account, tokenId: this.tokenId, priceWei, durationSeconds: this.days * 86_400 });
      if (version !== this.inputVersion) throw new Error("Listing details changed. Review again.");
      this.checkPlan(plan);
      this.prepared = plan;
      this.dirty = false;
      this.notice = this.prepared.approval ? "First allow the exchange to transfer this NFT when it sells." : "Check the amounts, then sign.";
    } catch (error) { this.prepared = null; this.notice = message(error); }
    this.phase = "idle";
    this.changed();
  }
  async approve() {
    const p = this.prepared;
    const tx = p?.approval;
    if (!tx || !this.provider || this.phase !== "idle" || refreshSent(this)) return;
    const wallet = pinned(this.provider);
    // The sender is the account this operation started on, never the connection when the hash arrives.
    const from = wallet.account ?? this.account;
    this.phase = "approving";
    this.notice = "Confirm the approval in your wallet.";
    this.changed();
    try {
      this.checkReviewed(p);
      await this.checkWallet(wallet);
      this.checkReviewed(p);
      const { outcome } = await sendTracked(this, wallet, { from, kind: "approval", what: "approval", tx: { ...tx, value: "0x0" } });
      this.phase = "idle";
      if (outcome === "confirmed") return await this.prepare();
    } catch (error) { this.notice = message(error); }
    this.phase = "idle";
    this.changed();
  }
  /** Follows a held approval again (after a change of connection, or when asked). */
  async resume() {
    if ((await followSent(this)) === "confirmed") await this.prepare();
  }
  discardSent() { discardSent(this); }
  /** A hash the visitor gives from the wallet: for a request whose answer was lost, or a replacement (sent.js). */
  async trackHash(hash) {
    try {
      await trackSentHash(this, hash);
      await this.resume();
    } catch (error) {
      this.notice = error instanceof Error ? error.message : String(error);
      this.changed();
    }
  }
  async sign() {
    const p = this.prepared;
    if (!p?.typedData || !this.provider || this.phase !== "idle" || refreshSent(this)) return;
    const wallet = pinned(this.provider);
    this.phase = "signing";
    this.notice = "Sign the listing in your wallet.";
    this.changed();
    try {
      this.checkReviewed(p);
      await this.checkWallet(wallet);
      this.checkReviewed(p);
      const signature = await wallet.request({ method: "eth_signTypedData_v4", params: [this.account, JSON.stringify(withDomainType(p.typedData))] });
      if (!/^0x[0-9a-fA-F]{128,130}$/.test(signature ?? "")) throw new Error("The wallet returned an unexpected signature. Nothing was listed.");
      this.phase = "submitting";
      this.notice = "Checking the signed listing…";
      this.changed();
      this.signed = { amounts: p.amounts, exchange: p.exchange };
      const body = { route: "seaport", order: p.typedData.message, signature };
      this.listed = await this.post(`${this.base}/listings/submit`, body);
      this.phase = "listed";
      this.notice = "";
    } catch (error) {
      this.phase = "idle";
      this.notice = message(error);
    }
    this.changed();
  }
  /** The wallet must still be the holder's, on Ethereum. eth_accounts never opens the wallet. */
  async checkWallet(wallet = this.provider) {
    const [accounts, chain] = await Promise.all([wallet.request({ method: "eth_accounts" }), wallet.request({ method: "eth_chainId" })]);
    if (String(accounts?.[0] ?? "").toLowerCase() !== this.owner) throw new Error("Switch your wallet to the account that holds this NFT.");
    await onSiteChain(wallet, chain);
  }
}

async function postJson(url, body) {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message ?? `The request failed (${response.status}).`);
  return data;
}

/**
 * Draws a listing form into `host` (an element with data-list-base,
 * data-list-token and data-list-owner) and wires it. The header's wallet
 * button owns connecting; this listens for it.
 */
export function mountListing(host, { document: doc = document, window: win = window } = {}) {
  if (!host || host.dataset.mounted === "1") return null;
  const { listBase: base, listToken: tokenId, listOwner: owner } = host.dataset;
  const context = walletFormContext(doc, base);
  if (!context || !UINT.test(tokenId ?? "") || !ADDRESS.test(owner ?? "")) return null;
  host.dataset.mounted = "1";
  const { feePolicy } = context;
  const flow = new ListingFlow({
    base, tokenId, owner, feePolicy, provider: walletProvider(win), post: postJson, storage: (() => { try { return win.sessionStorage ?? pageStorage; } catch { return pageStorage; } })(),
    onChange: (state) => {
      host.innerHTML = listingMarkup(state);
      // A new listing shows under Your listing (cancel.js), with its Cancel button.
      if (state.phase === "listed" && !state.announced) { state.announced = true; win.dispatchEvent(new CustomEvent("hub:orders", { detail: { owner: flow.owner, tokenId } })); }
    },
  });
  flow.ordersBlocked = "Checking your existing listings…";
  flow.priceText = host.dataset.initialPrice ?? "";
  flow.setAccount(doc.documentElement.dataset.wallet || null);
  if (flow.sent && flow.account) void flow.resume();
  // The holder's own Hub listings of this NFT, and their cancel (cancel.js).
  void import(`./cancel.js${new URL(import.meta.url).search}`).then(({ addYourOrders }) => addYourOrders(host, "ask", tokenId, { document: doc, window: win,
    onOrdersRead: state => {
      if (state.account !== flow.account) return;
      flow.ordersBlocked = state.readFailed ? "Your listings could not be checked. Retry below."
        : state.orders.length ? listingReviewNote(state.orders) : "";
      flow.changed();
    } })).catch(() => { flow.ordersBlocked = "Reload to check your existing listings."; flow.changed(); });
  const onOrders = (event) => {
    if (!host.isConnected) return win.removeEventListener("hub:orders", onOrders);
    // After a cancel, offer the form again rather than "Listed".
    if (event.detail?.cancelled && flow.phase === "listed") { flow.phase = "idle"; flow.prepared = null; flow.announced = false; flow.changed(); }
  };
  win.addEventListener("hub:orders", onOrders);
  // A held approval is followed again whenever the connection changes (sent.js).
  const onWallet = (event) => {
    if (!host.isConnected) return win.removeEventListener("hub:wallet", onWallet);
    if (flow.account !== event.detail?.account?.toLowerCase()) flow.ordersBlocked = "Checking your existing listings…";
    flow.setAccount(event.detail?.account ?? null);
    if (flow.sent && flow.account) void flow.resume();
  };
  win.addEventListener("hub:wallet", onWallet);
  const read = () => flow.setInput(host.querySelector("[data-list-price]")?.value ?? flow.priceText, Number(host.querySelector("[data-list-days]")?.value ?? flow.days));
  host.addEventListener("input", () => { read(); showEditedPrice(host, "list", flow); });
  // Redrawing on the price box's change event would replace the button being
  // clicked as the box loses focus; only the expiry choice redraws.
  host.addEventListener("change", (event) => { read(); if (event.target instanceof HTMLSelectElement) flow.changed(); });
  host.addEventListener("click", (event) => {
    const action = event.target instanceof Element ? event.target.closest("[data-list-action]")?.getAttribute("data-list-action") : null;
    if (!action) return;
    read();
    if (action === "connect") doc.getElementById("wallet-button")?.click();
    else if (action === "prepare") void flow.prepare();
    else if (action === "confirm-price") flow.confirmPrice();
    else if (action === "approve") void flow.approve();
    else if (action === "sign") void flow.sign();
    else if (action === "track") void flow.resume();
    else if (action === "discard") flow.discardSent();
    else if (action === "hash") void flow.trackHash(String(host.querySelector("[data-list-hash]")?.value ?? "").trim());
  });
  return flow;
}

if (typeof document !== "undefined") for (const host of document.querySelectorAll("[data-list-base]")) mountListing(host);
