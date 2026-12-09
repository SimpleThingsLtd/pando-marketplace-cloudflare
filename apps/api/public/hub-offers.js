// Hub offers in the browser: making an offer for any NFT in a collection, or
// for any NFT with one trait, and a holder accepting the best one for an NFT
// they hold (a trait offer only if their NFT has the trait).
//
// The Worker reads the chain, builds what the wallet signs or sends, and
// simulates every acceptance. This file asks the wallet, and only when its
// own buttons are pressed. Making an offer: wrap ETH into WETH if needed (a
// transaction), allow the exchange to spend the WETH (a transaction, skipped
// if already allowed), then sign the offer (a signature, no gas). Nothing
// moves until a holder accepts. Accepting: allow the exchange to transfer the
// NFT (skipped if already allowed), then send the sale.

import { walletFormContext } from "./page-context.js";
import { chainOf, onSiteChain, shownCurrency, siteChain } from "./chains.js";
const { discardSent, followSent, loadSent, pageStorage, refreshSent, sendTracked, sentMarkup, trackSentHash } = /** @type {typeof import("./sent.js")} */
  (await import(`./sent.js${new URL(import.meta.url).search}`));
import { pinned, walletProvider } from "./wallet-provider.js";
const { creatorLine, formatEth, parseEth, sellerTotal, withDomainType } = await import(`./listing.js${new URL(import.meta.url).search}`);
const { CONDUIT, marketWarning, showEditedPrice } = await import(`./listing-review.js${new URL(import.meta.url).search}`);
const { checkOfferPlan, checkWrapBalance, collectionOf, checkSalePlan, checkSaleHash, receiptSale } = await import(`./wallet-review.js${new URL(import.meta.url).search}`);
const { pandoCopy } = await import(`./render.js${new URL(import.meta.url).search}`);

const UINT = /^\d{1,78}$/;
/** Wei as ETH to at most six decimals, for a balance (amounts being signed keep every digit). */
const roughEth = (wei) => { const [whole, fraction = ""] = formatEth(wei).split("."); return fraction ? `${whole}.${fraction.slice(0, 6).replace(/0+$/, "") || "0"}` : whole; };
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const failure = (error, nothing) => (error?.code === 4001 ? `Declined in your wallet. ${nothing}` : error instanceof Error ? error.message : String(error?.message ?? error));

async function checkWallet(provider, account) {
  const [accounts, chain] = await Promise.all([provider.request({ method: "eth_accounts" }), provider.request({ method: "eth_chainId" })]);
  if (String(accounts?.[0] ?? "").toLowerCase() !== account) throw new Error("Your wallet switched accounts. Switch back, or reconnect.");
  await onSiteChain(provider, chain);
}

// ------------------------------------------------------------ making an offer

const SEP = "\u0001";
/** The key the trait picker uses for a scope ("" for the whole collection). */
export const scopeKey = (scope) => (scope?.kind === "tokens" ? `${scope.traitType}${SEP}${scope.traitValue}` : "");
const traitLabel = (scope) => `${scope.traitType}: ${scope.traitValue}`;
const nfts = (n) => `${Number(n).toLocaleString("en-GB")} ${n === 1 ? "NFT" : "NFTs"}`;
/** The most NFTs one offer may ask for (MAX_OFFER_QUANTITY in packages/shared/src/offer.ts). */
export const MAX_QUANTITY = 20;
/** The quantity field's text as a whole number from 1 to MAX_QUANTITY, or null. */
const parseQuantity = (text) => (/^\s*\d{1,3}\s*$/.test(String(text)) && Number(text) >= 1 && Number(text) <= MAX_QUANTITY ? Number(text) : null);

/** The "For" picker: the whole collection, or one trait with how many NFTs carry it. */
function scopePicker(state, busy) {
  const t = state.traits;
  if (!t || state.tokenId !== null) return "";
  const chosen = scopeKey(state.scope);
  const groups = new Map();
  for (const trait of t.complete ? t.traits : []) {
    if (!groups.has(trait.type)) groups.set(trait.type, []);
    groups.get(trait.type).push(trait);
  }
  const options = [`<option value=""${chosen === "" ? " selected" : ""}>Any NFT in the collection${t.total ? ` (${esc(nfts(t.total))})` : ""}</option>`]
    .concat([...groups].map(([type, list]) => `<optgroup label="${esc(type)}">${list.map((trait) => {
      const key = `${trait.type}${SEP}${trait.value}`;
      return `<option value="${esc(key)}"${key === chosen ? " selected" : ""}>${esc(trait.value)} (${esc(nfts(trait.count))})</option>`;
    }).join("")}</optgroup>`)).join("");
  const count = state.scope.kind === "tokens" ? (t.traits.find((trait) => `${trait.type}${SEP}${trait.value}` === chosen)?.count ?? state.scope.count) : null;
  const note = !t.complete
    ? `<p class="note">Offers for one trait open once every NFT's traits have been read${t.total ? `: ${esc((t.total - t.unread).toLocaleString("en-GB"))} of ${esc(t.total.toLocaleString("en-GB"))} so far` : ""}.</p>`
    : count ? `<p class="note" data-offer-qualify>${esc(nfts(count))} qualify. Only a holder of one of them can accept.</p>` : "";
  return `<label class="offer-scope">For <select data-offer-scope${busy ? " disabled" : ""}>${options}</select></label>${note}`;
}

/** After an offer: the form again, for a new offer (each offer is its own signature and stands alone). */
const ANOTHER = `<div class="bar"><button class="btn primary" type="button" data-offer-action="another">Make another offer</button></div>`;

/** Said beside each wallet step before the signature: the Hub may still refuse the offer after it. */
const STAYS = () => `If Pando refuses the offer later, a completed ${shownCurrency("ETH")} wrap stays in effect and any remaining allowance can still be used.`;

export function offerMarkup(state) {
  const trait = state.scope?.kind === "tokens" ? state.scope : null;
  const exact = state.scope?.kind === "token" ? `${esc(state.name)} #${esc(state.scope.tokenId)}` : null;
  const what = exact ?? (trait ? `any ${esc(state.name)} with ${esc(traitLabel(trait))}` : `any ${esc(state.name)}`);
  const head = `<h3 class="list-title">Make an offer on ${what}</h3>`;
  if (!state.account) return `${head}<p class="note list-connect"><button class="link-button" type="button" data-offer-action="connect">Connect your wallet</button> to make an offer. ${exact ? "The holder of this NFT can accept it." : "Any holder can accept it."}</p>`;
  if (state.phase === "made" && state.made?.replayed) {
    // The Hub already held this exact offer: say what the API says, not a fresh success.
    const already = state.made.state === "suspended"
      ? `This offer was already here, and it is suspended: not shown to sellers now. ${esc(pandoCopy(state.made.reason ?? ""))}`
      : "This offer was already on this collection's book. Nothing new was made.";
    return `${head}<p class="list-done" role="status">${already}</p><p class="note">To cancel it, use Cancel under Your offers. That sends ${esc(state.prepared?.exchange ?? "the exchange")}'s own cancel from your wallet.</p>${ANOTHER}`;
  }
  if (state.phase === "made") {
    const made = state.made?.scope?.kind === "tokens" ? state.made.scope : trait;
    // Drawn from what was signed, which a change of account cannot clear.
    const signed = state.signed ?? state.prepared;
    const q = Number(signed.amounts.quantity ?? 1);
    const who = exact ?? (q > 1
      ? (made ? `each of up to ${q} of the ${esc(nfts(made.count))} with ${esc(traitLabel(made))}` : `each of up to ${q} ${esc(state.name)} NFTs`)
      : (made ? `any one of the ${esc(nfts(made.count))} with ${esc(traitLabel(made))}` : `any one ${esc(state.name)}`));
    return `${head}<p class="list-done" role="status">Offer made: <b>${esc(formatEth(signed.amounts.priceWei))} ${shownCurrency("WETH")}</b> for ${who}, until ${esc(new Date(signed.amounts.expiration * 1000).toUTCString())}. It is on the book now; ${exact ? "the holder of this NFT" : made ? "a holder of one of them" : "any holder"} can accept it.${q > 1 ? ` Each sale buys one NFT, until ${q} have been bought.` : ""}</p><p class="note">The ${shownCurrency("WETH")} stays in your wallet until then. To cancel it, use Cancel under Your offers. That sends ${esc(signed.exchange)}'s own cancel from your wallet.</p>${ANOTHER}`;
  }
  const busy = ["preparing", "wrapping", "approving", "signing", "submitting"].includes(state.phase);
  const a = state.dirty ? null : state.prepared?.amounts;
  const q = Number(a?.quantity ?? 1);
  const most = q > 1 ? `<dt class="total">Most you spend, if all ${q} are bought</dt><dd class="total">${esc(formatEth(a.totalWei))} ${shownCurrency("WETH")}</dd>` : "";
  const breakdown = a ? `<dl data-reviewed-terms class="list-amounts"><dt>You offer${q > 1 ? ", for each NFT" : ""}</dt><dd>${esc(formatEth(a.priceWei))} ${shownCurrency("WETH")}</dd><dt>${pandoCopy("Hub fee")} (${esc(a.feeBps / 100)}%)</dt><dd>−${esc(formatEth(a.feeWei))} ${shownCurrency("WETH")}</dd>${creatorLine(a.royaltyWei, a.royaltyRecipient, "WETH")}<dt class="total">${q > 1 ? "Each seller receives" : "The seller receives"}</dt><dd class="total">${esc(formatEth(a.sellerWei))} ${shownCurrency("WETH")}</dd>${most}</dl><p data-reviewed-terms class="note">${exact ? `For ${exact}.` : q > 1 ? `For up to ${q} NFTs, one from each holder ${state.prepared.scope?.kind === "tokens" ? `of one with ${esc(traitLabel(state.prepared.scope))} ` : ""}who chooses to sell you one.` : `For one NFT, whichever ${state.prepared.scope?.kind === "tokens" ? `holder of one with ${esc(traitLabel(state.prepared.scope))} chooses` : "a holder chooses"} to sell you.`} Settles through ${esc(state.prepared.exchange)}, an existing exchange contract that this site did not write. You hold ${esc(roughEth(a.wethWei))} ${shownCurrency("WETH")} now.${a.royaltyTokenId ? ` ${a.royaltyWei && a.royaltyWei !== "0" ? "The creator royalty is what" : "No creator royalty is what"} the collection reports for #${esc(a.royaltyTokenId)} at this price. The royalty is read again for the NFT a holder sells; if that NFT's royalty differs, ${pandoCopy("Pando will not settle the sale.").replace("Marketplace will", "this site will")}` : ""}</p>` : "";
  const ids = !state.dirty && trait && state.prepared?.traitTokenIds;
  const tokenList = ids?.length ? `<details data-reviewed-terms><summary>View ${esc(nfts(ids.length))} covered by this offer</summary><p>${ids.map(id => `<a href="${esc(chainOf(siteChain()).explorer)}/nft/${esc(collectionOf(state.base))}/${esc(id)}" target="_blank" rel="noopener noreferrer">#${esc(id)}</a>`).join(", ")}</p></details>` : "";
  const p = state.prepared;
  let action = "";
  if (state.sent) action = sentMarkup(state.sent, "offer");
  else if (!p || state.dirty) action = `<button class="btn primary" type="button" data-offer-action="prepare"${busy ? " disabled" : ""}>${state.phase === "preparing" ? "Checking…" : "Review offer"}</button>`;
  else if (!p.walletEnabled) action = `<button type="button" class="btn" data-offer-action="prepare" hidden>Review again</button><p data-reviewed-terms class="note">Making offers from a wallet is switched off on this site.</p>`;
  else if (state.priceWarning && !state.priceAccepted) action = `<p data-reviewed-terms class="note" role="alert">${esc(state.priceWarning)}</p><button class="btn" type="button" data-offer-action="confirm-price">Keep this bid price</button>`;
  else if (p.wrap) action = `<button class="btn primary" type="button" data-offer-action="wrap"${busy ? " disabled" : ""}>${state.phase === "wrapping" ? "Waiting for the wrap…" : `1. Wrap ${shownCurrency("ETH")} in wallet`}</button><p data-reviewed-terms class="note">Wrap ${esc(formatEth(BigInt(a.totalWei) - BigInt(a.wethWei)))} ${shownCurrency("ETH")} into ${shownCurrency("WETH")} one for one.${siteChain() === 1 ? " If you already approved OpenSea’s conduit, an unexpired bid you signed on OpenSea can use this WETH as soon as the wrap confirms." : ""} You pay gas for the wrap. ${pandoCopy(STAYS())}</p>`;
  else if (p.approval) action = `<button class="btn primary" type="button" data-offer-action="approve"${busy ? " disabled" : ""}>${state.phase === "approving" ? "Waiting for the approval…" : `Allow ${shownCurrency("WETH")} in wallet`}</button><p data-reviewed-terms class="note">Allow OpenSea's conduit ${CONDUIT} to spend up to ${esc(formatEth(a.totalWei))} ${shownCurrency('WETH')}, including on bids you previously signed on OpenSea. One transaction; you pay its gas. ${pandoCopy(STAYS())}</p>`;
  else action = `<button class="btn primary" type="button" data-offer-action="sign"${busy ? " disabled" : ""}>${state.phase === "signing" ? "Sign in your wallet…" : state.phase === "submitting" ? "Making the offer…" : "Sign offer in wallet"}</button><p data-reviewed-terms class="note">A signature, not a transaction: no gas, and nothing moves until a holder accepts.</p>`;
  return `${head}${scopePicker(state, busy)}<div class="list-form"><label>Offer in ${shownCurrency("WETH")} <input type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-offer-price value="${esc(state.priceText)}" placeholder="0.005"${busy ? " disabled" : ""}></label>${state.tokenId === null ? `<label>How many <input type="number" inputmode="numeric" min="1" max="${MAX_QUANTITY}" step="1" data-offer-quantity value="${esc(state.quantityText)}"${busy ? " disabled" : ""}></label>` : ""}<label>Lasts <select data-offer-days${busy ? " disabled" : ""}>${[1, 7, 30].map((d) => `<option value="${d}"${state.days === d ? " selected" : ""}>${d} ${d === 1 ? "day" : "days"}</option>`).join("")}</select></label></div>${breakdown}${tokenList}<div class="bar">${action}</div><p class="purchase-status" role="status" aria-live="polite">${esc(pandoCopy(state.notice))}</p>`;
}

/** One offer, for the whole collection or one trait, from amount to signed order on the book. */
export class OfferFlow {
  /** @param {{ base: string, name: string, tokenId?: string | null, feePolicy?: any, provider?: any, get?: (url: string) => Promise<any>, post: (url: string, body: unknown) => Promise<any>, onChange?: (state: OfferFlow) => void, sleep?: (ms: number) => Promise<void>, storage?: any }} options */
  constructor({ base, name, tokenId = null, feePolicy = null, provider = null, get = null, post, onChange = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), storage = null }) {
    Object.assign(this, { base, name, tokenId, feePolicy, provider, get, post, onChange, sleep, storage });
    // A wrap or approval the wallet has sent, until it is resolved (sent.js).
    this.sentKey = tokenId === null ? `${base}:offer` : `${base}:offer:${tokenId}`;
    this.sent = loadSent(this);
    this.following = false;
    /** @type {{ amounts: any, exchange: string } | null} what was signed, for the confirmation */
    this.signed = null;
    this.account = null;
    this.phase = "idle";
    this.priceText = "";
    this.days = 7;
    this.inputVersion = 0;
    this.priceAccepted = false;
    // How many NFTs the offer buys at most, as typed ("1" by default; an offer on one NFT is always 1).
    this.quantityText = "1";
    this.prepared = null;
    this.dirty = false;
    this.notice = "";
    // The whole collection, or { kind: "tokens", traitType, traitValue } for one trait.
    this.scope = tokenId === null ? { kind: "collection" } : { kind: "token", tokenId };
    /** @type {{ complete: boolean, total: number, unread: number, traits: { type: string, value: string, count: number }[] } | null} */
    this.traits = null;
  }
  /** Reads the traits an offer can be made for. A read of the Hub's book: no wallet, no chain. */
  async loadTraits() {
    if (!this.get || this.tokenId !== null) return;
    try { this.traits = await this.get(`${this.base}/offers/traits`); } catch { this.traits = null; }
    this.changed();
  }
  /** Chooses what the offer is for, by the picker's key ("" for the whole collection). */
  setScope(key) {
    if (this.tokenId !== null) return;
    if (key === scopeKey(this.scope)) return;
    const trait = key ? this.traits?.traits.find((t) => `${t.type}${SEP}${t.value}` === key) : null;
    this.scope = trait ? { kind: "tokens", traitType: trait.type, traitValue: trait.value, count: trait.count } : { kind: "collection" };
    this.inputVersion++;
    this.priceAccepted = false;
    if (this.prepared) { this.dirty = true; this.notice = "Offer details changed. Review again."; }
    if (this.phase === "made") { this.phase = "idle"; this.prepared = null; this.dirty = false; }
    this.changed();
  }
  changed() { this.onChange(this); }
  /**
   * Back to the form after an offer was made (or one was cancelled), keeping
   * the amount, length and scope to change. The offer already made stays on
   * the book until it is cancelled, accepted or expires.
   */
  another(notice = "") {
    if (this.phase !== "made") return;
    Object.assign(this, { phase: "idle", prepared: null, dirty: false, signed: null, made: null, announced: false, notice });
    this.changed();
  }
  setAccount(account) {
    const next = ADDRESS.test(account ?? "") ? account.toLowerCase() : null;
    if (next !== this.account) { this.inputVersion++; this.priceAccepted = false; this.prepared = null; this.notice = ""; if (this.phase !== "made") this.phase = "idle"; }
    this.account = next;
    this.changed();
  }
  setInput(priceText, days, quantityText = this.quantityText) {
    if (priceText !== this.priceText || days !== this.days || quantityText !== this.quantityText) {
      this.inputVersion++;
      this.dirty = Boolean(this.prepared);
      this.priceAccepted = false;
      if (this.dirty) this.notice = "Offer details changed. Review again.";
    }
    this.priceText = priceText;
    this.days = days;
    this.quantityText = quantityText;
  }
  get priceWarning() { return marketWarning(this.prepared?.amounts, "bid", value => formatEth(value) + " " + shownCurrency("ETH")); }
  confirmPrice() { if (this.phase === "idle" && !this.dirty && this.priceWarning) { this.priceAccepted = true; this.changed(); } }
  checkPlan(plan) {
    checkOfferPlan(plan, { collection: collectionOf(this.base), buyer: this.account, priceWei: parseEth(this.priceText),
      quantity: this.tokenId === null ? parseQuantity(this.quantityText) : 1, durationSeconds: this.days * 86400, scope: this.scope }, this.feePolicy);
  }
  checkReviewed(plan) {
    if (this.prepared !== plan || this.dirty || !plan.walletEnabled || this.priceWarning && !this.priceAccepted)
      throw new Error("Review the current offer details before opening your wallet.");
    this.checkPlan(plan);
  }
  async prepare() {
    if (this.phase !== "idle") return;
    const version = this.inputVersion;
    this.priceAccepted = false;
    const priceWei = parseEth(this.priceText);
    if (!priceWei) { this.notice = `Enter an amount in ${shownCurrency("WETH")} above zero.`; return this.changed(); }
    const quantity = this.tokenId === null ? parseQuantity(this.quantityText) : 1;
    if (!quantity) { this.notice = `Enter how many NFTs, from 1 to ${MAX_QUANTITY}.`; return this.changed(); }
    this.phase = "preparing";
    this.notice = "";
    this.changed();
    try {
      const scope = this.scope.kind === "tokens" ? { kind: "tokens", traitType: this.scope.traitType, traitValue: this.scope.traitValue } : this.scope;
      const next = await this.post(`${this.base}/offers/prepare`, { buyer: this.account, priceWei, durationSeconds: this.days * 86_400, scope, quantity });
      if (this.inputVersion !== version) throw new Error("Offer details changed. Review again.");
      this.checkPlan(next);
      this.prepared = next;
      this.dirty = false;
      this.notice = this.prepared.wrap ? `First wrap enough ${shownCurrency("ETH")} into ${shownCurrency("WETH")}.` : this.prepared.approval ? `Next, allow the exchange to spend the ${shownCurrency("WETH")} if a holder accepts.` : "Check the amounts, then sign.";
    } catch (error) { this.prepared = null; this.notice = failure(error, "No offer was made."); }
    this.phase = "idle";
    this.changed();
  }
  async step(kind) {
    const p = this.prepared;
    const tx = p?.[kind === "wrapping" ? "wrap" : "approval"];
    if (!tx || !this.provider || this.phase !== "idle" || refreshSent(this)) return;
    const wallet = pinned(this.provider);
    // The sender is the account this operation started on, never the connection when the hash arrives.
    const from = wallet.account ?? this.account;
    this.phase = kind;
    this.notice = "Confirm in your wallet.";
    this.changed();
    try {
      this.checkReviewed(p);
      await checkWallet(wallet, this.account);
      if (kind === "wrapping") await checkWrapBalance(wallet, from, p.amounts);
      this.checkReviewed(p);
      const { outcome } = await sendTracked(this, wallet, { from, kind, what: kind === "wrapping" ? "wrap" : "approval", tx });
      this.phase = "idle";
      if (outcome === "confirmed") return await this.prepare();
    } catch (error) { this.notice = failure(error, "No offer was made."); }
    this.phase = "idle";
    this.changed();
  }
  /** Follows a held wrap or approval again (after a change of connection, or when asked). */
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
    this.notice = "Sign the offer in your wallet.";
    this.changed();
    try {
      this.checkReviewed(p);
      await checkWallet(wallet, this.account);
      this.checkReviewed(p);
      const signature = await wallet.request({ method: "eth_signTypedData_v4", params: [this.account, JSON.stringify(withDomainType(p.typedData))] });
      if (!/^0x[0-9a-fA-F]{130}$/.test(signature ?? "")) throw new Error("The wallet returned an unexpected signature. No offer was made.");
      this.phase = "submitting";
      this.notice = "Checking the signed offer…";
      this.changed();
      // The wallet has signed: submit it, and draw the confirmation from what was signed.
      this.signed = { amounts: p.amounts, exchange: p.exchange };
      const body = { route: "seaport", scope: p.scope, order: p.typedData.message, signature };
      this.made = await this.post(`${this.base}/offers/submit`, body);
      this.phase = "made";
      this.notice = "";
    } catch (error) {
      this.phase = "idle";
      this.notice = failure(error, "No offer was made.");
    }
    this.changed();
  }
}

// ------------------------------------------------------------ accepting an offer

export function acceptMarkup(state) {
  if (!state.account || state.account !== state.owner) return "";
  if (state.phase === "confirmed") return `<p role="status">Transaction confirmed. The receipt did not verify the transfer of #${esc(state.tokenId)}. Check the transaction in your wallet.</p>`;
  if (state.phase === "sold") return `<h3 class="list-title">Sold #${esc(state.tokenId)}</h3><p class="list-done" role="status">The receipt shows your NFT left your wallet.${state.sold.receivedWei != null ? ` You received <b>${esc(formatEth(state.sold.receivedWei))} ${shownCurrency("WETH")}</b> before gas.` : " The receipt does not report the amount paid."}</p>`;
  const best = state.offers[0];
  if (!best && !state.sent) return "";
  if (!best) return `<h3 class="list-title">Sell #${esc(state.tokenId)} now</h3>${sentMarkup(state.sent, "accept")}<p class="purchase-status" role="status" aria-live="polite">${esc(pandoCopy(state.notice))}</p>`;
  const busy = ["reviewing", "approving", "selling"].includes(state.phase);
  const r = state.review?.reviewExpiresAt > Date.now() / 1000 ? state.review : null;
  const a = r?.amounts ?? best;
  const others = state.offers.length > 1 ? pandoCopy(` · ${state.offers.length} Pando offers`) : "";
  const trait = best.scope?.kind === "tokens" ? best.scope : null;
  const amounts = `<dl class="list-amounts"><dt>Offer</dt><dd>${esc(formatEth(a.priceWei))} ${shownCurrency("WETH")}</dd><dt>${pandoCopy("Hub fee")}</dt><dd>−${esc(formatEth(a.feeWei))} ${shownCurrency("WETH")}</dd>${creatorLine(a.royaltyWei, a.royaltyRecipient, "WETH")}${sellerTotal(a, "WETH")}</dl>`;
  let action;
  if (state.sent) action = sentMarkup(state.sent, "accept");
  else if (!r) action = `<button class="btn primary" type="button" data-accept-action="review"${busy ? " disabled" : ""}>${state.phase === "reviewing" ? "Checking…" : "Review sale"}</button>`;
  else if (r.approval) action = `<button class="btn primary" type="button" data-accept-action="approve"${busy ? " disabled" : ""}>${state.phase === "approving" ? "Waiting for the approval…" : "1. Approve in wallet"}</button><p class="note">Allow OpenSea's conduit ${CONDUIT} to move NFT #${esc(state.tokenId)}, including for your previously signed OpenSea orders. One transaction; you pay its gas.</p>`;
  else action = `<button class="btn primary" type="button" data-accept-action="sell"${busy ? " disabled" : ""}>${state.phase === "selling" ? "Waiting for the sale…" : "Accept offer in wallet"}</button><p class="note">Checked just now in a simulation from your wallet: the NFT goes to the buyer and you receive the amount above, in ${shownCurrency("WETH")}. You pay the gas.</p>`;
  return `<h3 class="list-title">Sell #${esc(state.tokenId)} now${esc(others)}</h3><p class="note">${pandoCopy("The best Pando offer")} for ${trait ? `any NFT with ${esc(traitLabel(trait))}, which #${esc(state.tokenId)} has` : "any NFT in this collection"}, from ${esc(best.maker.slice(0, 6))}…${esc(best.maker.slice(-4))}.</p>${amounts}<div class="bar">${action}</div><p class="purchase-status" role="status" aria-live="polite">${esc(pandoCopy(state.notice))}</p>`;
}

/** A holder selling one NFT into the best Hub offer. */
export class AcceptFlow {
  /** @param {{ base: string, tokenId: string, owner: string, provider?: any, get: (url: string) => Promise<any>, post: (url: string, body: unknown) => Promise<any>, onChange?: (state: AcceptFlow) => void, sleep?: (ms: number) => Promise<void>, storage?: any }} options */
  constructor({ base, tokenId, owner, provider = null, get, post, onChange = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), storage = null }) {
    Object.assign(this, { base, tokenId, owner: String(owner ?? "").toLowerCase(), provider, get, post, onChange, sleep, storage });
    this.sentKey = `${base}:accept:${tokenId}`;
    this.sent = loadSent(this);
    this.following = false;
    /** @type {{ amounts: any } | null} what was sold, for the confirmation */
    this.sold = null;
    this.account = null;
    this.offers = [];
    this.phase = "idle";
    this.review = null;
    this.notice = "";
  }
  changed() { this.onChange(this); }
  async setAccount(account) {
    this.account = ADDRESS.test(account ?? "") ? account.toLowerCase() : null;
    this.review = null;
    if (this.account && this.account === this.owner) await this.load();
    this.changed();
  }
  /** The live Hub offers this NFT can fill: every collection offer, and a trait offer only if the Hub says the NFT is in its set. */
  async load() {
    try {
      const { data } = await this.get(`${this.base}/offers?tokenId=${encodeURIComponent(this.tokenId)}&seller=${encodeURIComponent(this.owner)}`);
      this.offers = (data ?? []).filter((o) => (o.scope?.kind === "collection" || (["tokens", "token"].includes(o.scope?.kind) && o.covers === true)) && o.maker?.toLowerCase() !== this.owner);
    } catch { this.offers = []; }
  }
  checkPlan(plan, best = this.offers[0]) {
    const a = plan.amounts;
    const sale = { ...plan, venue: "hub", id: best.orderHash, currency: "WETH", amounts: {
      grossWei: a.priceWei, venueFeeWei: a.royaltyWei, hubFeeWei: a.feeWei, sellerWei: a.sellerWei,
      walletProceedsWei: a.walletProceedsWei, minimumWei: a.walletProceedsWei ?? a.sellerWei, royaltyWei: a.royaltyWei, royaltyRecipient: a.royaltyRecipient } };
    return checkSalePlan(sale, { ...best, id: best.orderHash, venue: "hub", currency: "WETH" }, this);
  }
  async reviewSale() {
    const best = this.offers[0];
    if (!best || this.phase !== "idle" || this.account !== this.owner) return;
    this.phase = "reviewing";
    this.notice = "";
    this.changed();
    try {
      const plan = await this.post(`${this.base}/offers/${best.orderHash}/accept`, { seller: this.account, tokenId: this.tokenId });
      if (this.account !== this.owner || this.offers[0] !== best) throw new Error("Review the current offer again.");
      this.checkPlan(plan, best);
      this.review = plan;
      this.notice = this.review.approval ? "First allow the exchange to transfer this NFT." : "Check the amount, then accept.";
    } catch (error) {
      this.review = null;
      this.notice = failure(error, "Nothing was sold.");
      // An offer that cannot settle has left the book; show the next one.
      await this.load();
    }
    this.phase = "idle";
    this.changed();
  }
  async approve() {
    const plan = this.review;
    if (!plan?.approval || !this.provider || this.phase !== "idle" || refreshSent(this)) return;
    const wallet = pinned(this.provider);
    // The sender is the account this operation started on, never the connection when the hash arrives.
    const from = wallet.account ?? this.account;
    this.phase = "approving";
    this.notice = "Confirm the approval in your wallet.";
    this.changed();
    try {
      this.checkPlan(plan);
      await checkWallet(wallet, this.account);
      if (this.review !== plan) throw new Error("Review this offer again.");
      this.checkPlan(plan);
      const { outcome, sent } = await sendTracked(this, wallet, { from, kind: "approval", what: "approval", tx: plan.approval, extra: { orderHash: this.offers[0].orderHash } });
      this.phase = "idle";
      return await this.settled(outcome, sent);
    } catch (error) { this.review = null; this.notice = failure(error, "Nothing was sold."); }
    this.phase = "idle";
    this.changed();
  }
  async sell() {
    const review = this.review;
    const tx = review?.transaction;
    if (!tx || !this.provider || this.phase !== "idle" || refreshSent(this)) return;
    const wallet = pinned(this.provider);
    // The sender is the account this operation started on, never the connection when the hash arrives.
    const from = wallet.account ?? this.account;
    this.phase = "selling";
    this.notice = "Confirm the sale in your wallet.";
    this.changed();
    try {
      const inspected = this.checkPlan(review);
      const hash = this.offers[0].orderHash;
      await checkWallet(wallet, this.account);
      await checkSaleHash(wallet, inspected, hash);
      if (this.review !== review || this.offers[0]?.orderHash !== hash) throw new Error("Review this offer again.");
      this.checkPlan(review);
      const { outcome, sent } = await sendTracked(this, wallet, { from, kind: "sale", what: "sale", tx, extra: { amounts: review.amounts } });
      this.phase = "idle";
      return await this.settled(outcome, sent);
    } catch (error) {
      this.phase = "idle";
      this.review = null;
      this.notice = failure(error, "Nothing was sold.");
    }
    this.changed();
  }
  /** What follows a held transaction's outcome. A transaction still unresolved stays held (sent.js). */
  async settled(outcome, sent) {
    if (outcome === "confirmed" && sent.kind === "approval") { this.review = null; if (sent.orderHash === this.offers[0]?.orderHash) return this.reviewSale(); }
    if (outcome === "confirmed" && sent.kind === "sale") { this.sold = { amounts: sent.amounts, ...receiptSale(this.confirmedReceipt, this, "WETH") }; this.phase = this.sold.moved ? "sold" : "confirmed"; this.notice = ""; }
    else if ((outcome === "failed" || outcome === "replaced") && sent.kind === "sale") this.review = null;
    this.changed();
  }
  async resume() {
    const sent = this.sent;
    await this.settled(await followSent(this), sent);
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
}

// ------------------------------------------------------------ mounting

async function getJson(url) {
  const response = await fetch(url, { cache: "no-store" });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message ?? `The request failed (${response.status}).`);
  return data;
}
async function postJson(url, body) {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message ?? `The request failed (${response.status}).`);
  return data;
}
function followWallet(host, flow, doc, win) {
  // A held transaction is followed again whenever the connection changes (sent.js).
  const follow = async (account) => {
    const owner = host.dataset.mirrorOwner;
    await flow.setAccount(owner && account?.toLowerCase() !== owner ? null : account);
    if (flow.sent && flow.account) await flow.resume();
  };
  void follow(doc.documentElement.dataset.wallet || null);
  const onWallet = (event) => { if (host.isConnected) void follow(event.detail?.account ?? null); else win.removeEventListener("hub:wallet", onWallet); };
  win.addEventListener("hub:wallet", onWallet);
}
/** This tab's session storage, where a sent transaction's hash is kept (sent.js). */
function tabStorage(win) {
  try { return win.sessionStorage ?? pageStorage; } catch { return pageStorage; }
}

/** Draws the offer form into `host` (data-offer-base, data-offer-name). The header's wallet button owns connecting. */
export function mountOffer(host, { document: doc = document, window: win = window } = {}) {
  if (!host || host.dataset.mounted === "1") return null;
  const { offerBase: base, offerName: name, offerToken: tokenId } = host.dataset;
  const context = walletFormContext(doc, base);
  if (!context) return null;
  host.dataset.mounted = "1";
  const flow = new OfferFlow({
    base: context.base, feePolicy: context.feePolicy, name: name || "NFT", tokenId: tokenId ?? null, provider: walletProvider(win), get: getJson, post: postJson, storage: tabStorage(win),
    onChange: (state) => {
      host.innerHTML = offerMarkup(state);
      // A new offer shows under Your offers (cancel.js), with its Cancel button.
      if (state.phase === "made" && !state.announced) { state.announced = true; win.dispatchEvent(new CustomEvent("hub:orders")); }
    },
  });
  followWallet(host, flow, doc, win);
  // A cancel sent from Your offers (cancel.js) opens the form again at once: the
  // cancelled offer is already off the book, so a new one need not wait for finality.
  const onOrders = (event) => {
    if (!host.isConnected) return win.removeEventListener("hub:orders", onOrders);
    if (event.detail?.cancelled) flow.another("Offer cancelled. You can make a new one now.");
  };
  win.addEventListener("hub:orders", onOrders);
  if (!host.dataset.mirrorOwner) void flow.loadTraits();
  // The wallet's own Hub offers on this collection, and their cancel (cancel.js).
  void import(`./cancel.js${new URL(import.meta.url).search}`).then(({ addYourOrders }) => addYourOrders(host, "bid", tokenId ?? null, { document: doc, window: win })).catch(() => {});
  const read = () => flow.setInput(host.querySelector("[data-offer-price]")?.value ?? flow.priceText, Number(host.querySelector("[data-offer-days]")?.value ?? flow.days), host.querySelector("[data-offer-quantity]")?.value ?? flow.quantityText);
  host.addEventListener("input", () => { read(); showEditedPrice(host, "offer", flow); });
  // As in listing.js: only the expiry choice redraws, so a click is never swallowed.
  host.addEventListener("change", (event) => {
    if (event.target instanceof HTMLSelectElement && event.target.matches("[data-offer-scope]")) { read(); flow.setScope(event.target.value); return; }
    read();
    if (event.target instanceof HTMLSelectElement) flow.changed();
  });
  host.addEventListener("click", (event) => {
    const action = event.target instanceof Element ? event.target.closest("[data-offer-action]")?.getAttribute("data-offer-action") : null;
    if (!action) return;
    read();
    if (action === "connect") doc.getElementById("wallet-button")?.click();
    else if (action === "prepare") void flow.prepare();
    else if (action === "confirm-price") flow.confirmPrice();
    else if (action === "wrap") void flow.step("wrapping");
    else if (action === "approve") void flow.step("approving");
    else if (action === "sign") void flow.sign();
    else if (action === "another") { flow.another(); host.querySelector("[data-offer-price]")?.focus(); }
    else if (action === "track") void flow.resume();
    else if (action === "discard") flow.discardSent();
    else if (action === "hash") void flow.trackHash(String(host.querySelector("[data-offer-hash]")?.value ?? "").trim());
  });
  return flow;
}

/** Draws the accept box into `host` (data-accept-base, data-accept-token, data-accept-owner), for the holder only. */
export function mountAccept(host, { document: doc = document, window: win = window } = {}) {
  if (!host || host.dataset.mounted === "1") return null;
  const { acceptBase: base, acceptToken: tokenId, acceptOwner: owner } = host.dataset;
  if (!walletFormContext(doc, base) || !UINT.test(tokenId ?? "") || !ADDRESS.test(owner ?? "")) return null;
  host.dataset.mounted = "1";
  const flow = new AcceptFlow({ base, tokenId, owner, provider: walletProvider(win), get: getJson, post: postJson, storage: tabStorage(win), onChange: (state) => { host.innerHTML = acceptMarkup(state); } });
  followWallet(host, flow, doc, win);
  host.addEventListener("click", (event) => {
    const action = event.target instanceof Element ? event.target.closest("[data-accept-action]")?.getAttribute("data-accept-action") : null;
    if (action === "review") void flow.reviewSale();
    else if (action === "approve") void flow.approve();
    else if (action === "sell") void flow.sell();
    else if (action === "track") void flow.resume();
    else if (action === "discard") flow.discardSent();
    else if (action === "hash") void flow.trackHash(String(host.querySelector("[data-accept-hash]")?.value ?? "").trim());
  });
  return flow;
}

if (typeof document !== "undefined") {
  for (const host of document.querySelectorAll("[data-offer-base]")) mountOffer(host);
  for (const host of document.querySelectorAll("[data-accept-base]")) mountAccept(host);
}
