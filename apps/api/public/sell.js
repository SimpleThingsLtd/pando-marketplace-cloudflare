// Selling an NFT now, in the browser: the holder sells into the best offer
// for it across venues (Hub offers, OpenSea offers, NFTX pools).
//
// The Worker (src/sell.ts) lists the offers, best for the seller first, and
// for one of them takes a fresh quote and simulates the sale from the
// seller's own wallet. This file asks the wallet for nothing until its own
// buttons are pressed: "Review sale" is a server check only. If an offer
// fails its check, it is dropped and the next one is checked, still without
// a wallet call. The holder then approves the venue to move the NFT (a
// transaction, skipped if already allowed) and sends the sale.

import { onSiteChain, shownCurrency } from "./chains.js";
import { discardSent, followSent, loadSent, pageStorage, refreshSent, sendTracked, sentMarkup, trackSentHash } from "./sent.js";
import { pinned, walletProvider } from "./wallet-provider.js";
const { creatorLine, formatEth } = await import(`./listing.js${new URL(import.meta.url).search}`);
const { pandoCopy } = await import(`./render.js${new URL(import.meta.url).search}`);

const UINT = /^\d{1,78}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const failure = (error, nothing) => (error?.code === 4001 ? `Declined in your wallet. ${nothing}` : error instanceof Error ? error.message : String(error?.message ?? error));
/** Wei to at most six decimals, for display beside an exact figure. */
const roughEth = (wei) => { const [whole, fraction = ""] = formatEth(wei).split("."); return fraction ? `${whole}.${fraction.slice(0, 6).replace(/0+$/, "") || "0"}` : whole; };
const short = (a) => (ADDRESS.test(a ?? "") ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");

async function checkWallet(provider, account) {
  const [accounts, chain] = await Promise.all([provider.request({ method: "eth_accounts" }), provider.request({ method: "eth_chainId" })]);
  if (String(accounts?.[0] ?? "").toLowerCase() !== account) throw new Error("Your wallet switched accounts. Switch back, or reconnect.");
  await onSiteChain(provider, chain);
}

const optionKey = (o) => `${o.venue}:${o.id}`;

function amountsMarkup(a, currency, pool) {
  const fee = (label, wei) => (wei && wei !== "0" ? `<dt>${esc(label)}</dt><dd>−${esc(formatEth(wei))} ${esc(shownCurrency(currency))}</dd>` : "");
  // A Hub offer names its creator line (amount and recipient); other venues fold the royalty into their fee.
  const royaltyWei = a.royaltyWei ?? a.royalty?.amountWei ?? "0";
  const royaltyTo = a.royaltyRecipient ?? a.royalty?.recipient ?? null;
  const creator = creatorLine(royaltyWei, royaltyTo, currency);
  const venueWei = creator ? String(BigInt(a.venueFeeWei ?? "0") - BigInt(royaltyWei)) : a.venueFeeWei;
  return `<dl class="list-amounts"><dt>${pool ? "Pool pays" : "Offer"}</dt><dd>${esc(formatEth(a.grossWei))} ${esc(shownCurrency(currency))}</dd>${fee(creator ? "Venue fee" : "Venue fee and royalty", venueWei)}${creator}${fee(pandoCopy("Hub fee"), a.hubFeeWei)}<dt class="total">You receive</dt><dd class="total">${esc(formatEth(a.sellerWei))} ${esc(shownCurrency(currency))}</dd></dl>`;
}

export function sellMarkup(state) {
  if (!state.account || state.account !== state.owner) return "";
  if (state.phase === "sold") {
    // Drawn from what was sold, which a change of account cannot clear.
    const r = state.sold ?? state.review;
    return `<h3 class="list-title">Sold #${esc(state.tokenId)}</h3><p class="list-done" role="status">You sold into the ${esc(pandoCopy(r.label))} and received <b>${esc(formatEth(r.amounts.sellerWei))} ${esc(shownCurrency(r.currency))}</b>. The NFT has left your wallet.</p>`;
  }
  if (state.sent && !state.options[0]) return `<h3 class="list-title">Sell now</h3>${sentMarkup(state.sent, "sell")}<p class="purchase-status" role="status" aria-live="polite">${esc(pandoCopy(state.notice))}</p>`;
  if (state.phase === "loading") return `<h3 class="list-title">Sell now</h3><p class="note">Finding the best offer across venues…</p>`;
  const best = state.options[0];
  const gaps = state.unavailable.length ? `<p class="note">${state.unavailable.map(esc).join(" ")}</p>` : "";
  const dropped = state.dropped.length
    ? `<ul class="sell-dropped" aria-label="Offers that failed their check">${state.dropped.map((d) => `<li>${esc(pandoCopy(d.label))} (${esc(roughEth(d.sellerWei))} ${esc(shownCurrency(d.currency))}): ${esc(pandoCopy(d.reason))}</li>`).join("")}</ul>` : "";
  if (!best) {
    if (!state.loaded) return "";
    return `<h3 class="list-title">Sell now</h3><p class="note">${gaps ? "Offer availability is unknown for some sources." : state.dropped.length ? "No offer for this NFT passed its check just now." : "No offer for this NFT can be sold into here right now."}</p>${dropped}${gaps}`;
  }
  const busy = ["reviewing", "approving", "selling"].includes(state.phase);
  const r = state.review;
  const a = r?.amounts ?? best;
  const currency = r?.currency ?? best.currency;
  const current = state.options.filter((o) => !o.expiresAt || o.expiresAt * 1000 > Date.now());
  if (current[0] !== best && !state.sent && state.phase === "idle") {
    return `<h3 class="list-title">Sell now</h3><p class="note">The previous offer expired.</p><button type="button" class="btn" data-sell-action="refresh">Refresh offers</button>`;
  }
  const proceeds = (o) => BigInt((o === best && r ? r.amounts : o).sellerWei);
  const ranked = current.sort((a, b) => proceeds(a) < proceeds(b) ? 1 : proceeds(a) > proceeds(b) ? -1 : 0);
  const who = best.maker ? ` from ${esc(short(best.maker))}` : "";
  const scope = best.scope === "trait"
    ? (best.label === "OpenSea token-set offer" ? "for a set of NFTs that includes this one" : "for NFTs with this trait")
    : best.scope === "token" ? (best.venue === "hub" && !String(best.label).startsWith("Hub offer on #") ? "for NFTs with this trait" : "for this NFT only")
    : best.scope === "pool" ? "a pool that buys any NFT in the collection" : "for any NFT in this collection";
  // The next best three, and OpenSea's best wherever it ranks, so the comparison with OpenSea is never lost.
  const os = ranked.find((o) => o.venue === "opensea" && o !== best);
  const rest = ranked.filter((o) => o !== best);
  const next = [...rest.slice(0, 3), ...(os && !rest.slice(0, 3).includes(os) ? [os] : [])];
  const others = next.map((o) => `<li><span>${esc(pandoCopy(o.label))}</span><span>${esc(roughEth(o.sellerWei))} ${esc(shownCurrency(o.currency))}</span></li>`).join("");
  const shown = r ? r.amounts.sellerWei : best.sellerWei;
  const free = best.venue === "hub" ? "" : pandoCopy(" · No Pando fee");
  let action;
  if (state.sent) action = sentMarkup(state.sent, "sell");
  else if (!state.walletEnabled) action = `<p class="note">Selling from a wallet is switched off on this site.</p>`;
  else if (!r) action = `<button class="btn primary" type="button" data-sell-action="review" title="Checks a fresh price and simulates the sale from your wallet. Nothing is asked of your wallet yet."${busy ? " disabled" : ""}>${state.phase === "reviewing" ? "Checking…" : "Sell now"}</button>`;
  else if (r.approval) action = `<button class="btn primary" type="button" data-sell-action="approve"${busy ? " disabled" : ""}>${state.phase === "approving" ? "Waiting for the approval…" : "1. Approve in wallet"}</button>`;
  else action = `<button class="btn primary" type="button" data-sell-action="sell"${busy ? " disabled" : ""}>${state.phase === "selling" ? "Waiting for the sale…" : "Sell in wallet"}</button>`;
  // After the review the amounts are what the wallet will be asked to accept, so they are shown in full, not folded away.
  let step = "";
  if (state.sent || !state.walletEnabled) step = "";
  else if (r?.approval) step = `<p class="note">${esc(r.approval.label)}. One transaction; you pay its gas. Simulated with the sale that follows.</p>`;
  else if (r) {
    const floor = r.amounts.minimumWei !== r.amounts.sellerWei ? ` If the pool moves first, you receive at least ${esc(formatEth(r.amounts.minimumWei))} ${esc(shownCurrency(currency))} or the sale reverts.` : "";
    step = `<p class="note">Simulated just now from your wallet: the NFT leaves it and you receive the amount above, in ${esc(shownCurrency(currency))}.${floor} You pay the gas.</p>`;
  }
  const note = r?.note ? `<p class="note">${esc(pandoCopy(r.note))}</p>` : "";
  const breakdown = `${amountsMarkup(a, currency, best.scope === "pool")}${note}`;
  const why = `<p class="note">Best of ${esc(state.options.length)} ${state.options.length === 1 ? "offer" : "offers"} across venues: the ${esc(pandoCopy(best.label))}${who}, ${esc(scope)}.</p>`;
  const more = `<details class="sell-others"><summary>${r ? "Next best" : others ? "Breakdown and next best" : "Breakdown"}</summary>${r ? "" : breakdown}${why}${others ? `<ul class="sell-next">${others}</ul>` : ""}</details>`;
  return `<div class="sell-best"><div class="sell-figure"><span class="sell-label">Sell now</span><b class="sell-amount">${esc(roughEth(shown))}<span class="unit"> ${esc(shownCurrency(currency))}</span></b><span class="sell-venue">${esc(pandoCopy(best.label))} · after fees, before gas${free}</span></div><div class="sell-go">${action}</div></div>${r ? breakdown : ""}${step}<p class="purchase-status" role="status" aria-live="polite">${esc(pandoCopy(state.notice))}</p>${more}${dropped}${gaps}`;
}

/** Only the first NFT in the sell plan gets a background options read. The
 * rest use the book until they reach the front or the holder opens a review. */
export class SellerQuoteReads {
  constructor(read, changed) {
    this.read = read;
    this.changed = changed;
  }
  select(ids, refresh = false) {
    const [next] = ids;
    if (!refresh && next === this.id) return;
    this.controller?.abort();
    this.id = next;
    this.result = undefined;
    if (next !== undefined) {
      this.controller = new AbortController();
      void this.load(next, this.controller.signal);
    }
  }
  get(id) { return id === this.id ? this.result : undefined; }
  async load(id, signal) {
    let quote;
    try {
      quote = await this.read(id, signal);
    } catch {
      return; // Keep the labelled book estimates. Review checks again.
    }
    if (signal.aborted) return;
    this.result = quote;
    this.changed();
  }
}

/** A holder selling one NFT into the best offer for it across venues. */
export class SellFlow {
  /** @param {{ base: string, tokenId: string, owner: string, provider?: any, post: (url: string, body: unknown) => Promise<any>, onChange?: (state: SellFlow) => void, sleep?: (ms: number) => Promise<void>, storage?: any }} options */
  constructor({ base, tokenId, owner, provider = null, post, onChange = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), storage = null }) {
    Object.assign(this, { base, tokenId, owner: String(owner ?? "").toLowerCase(), provider, post, onChange, sleep, storage });
    // An approval or sale the wallet has sent, until it is resolved (sent.js).
    this.sentKey = `${base}:sell:${tokenId}`;
    this.sent = loadSent(this);
    this.following = false;
    this.sold = null;
    this.account = null;
    this.options = [];
    this.unavailable = [];
    this.dropped = [];
    this.walletEnabled = false;
    this.loaded = false;
    this.phase = "idle";
    this.review = null;
    this.notice = "";
  }
  changed() { this.onChange(this); }
  get url() { return `${this.base}/sell/${this.tokenId}`; }
  async setAccount(account) {
    const next = ADDRESS.test(account ?? "") ? account.toLowerCase() : null;
    if (next === this.account && this.loaded) return;
    this.account = next;
    this.review = null;
    this.dropped = [];
    if (this.account && this.account === this.owner) await this.load();
    this.changed();
  }
  /** The ranked offers. A server read only: it checks the holder, and asks the wallet nothing. */
  async load() {
    this.phase = "loading";
    this.changed();
    try {
      const result = await this.post(`${this.url}/options`, { seller: this.account });
      const dropped = new Set(this.dropped.map((d) => d.key));
      this.options = (result.options ?? []).filter((o) => !dropped.has(optionKey(o)));
      this.unavailable = result.unavailable ?? [];
      this.walletEnabled = Boolean(result.walletEnabled);
    } catch (error) {
      this.options = [];
      this.unavailable = [failure(error, "")];
    }
    this.loaded = true;
    this.phase = "idle";
  }
  /** Checks the best offer; if it fails, drops it and checks the next. */
  async reviewSale() {
    this.phase = "reviewing";
    this.notice = "";
    this.changed();
    while (this.options.length) {
      const best = this.options[0];
      try {
        this.review = await this.post(`${this.url}/review`, { seller: this.account, venue: best.venue, id: best.id });
        this.notice = this.review.approval ? "First allow the venue to move this NFT." : "Check the amount, then sell.";
        break;
      } catch (error) {
        this.review = null;
        this.dropped.push({ key: optionKey(best), label: best.label, sellerWei: best.sellerWei, currency: best.currency, reason: failure(error, "") });
        this.options = this.options.slice(1);
        this.notice = this.options.length ? `That offer failed its check; checking the next best.` : "";
        this.changed();
      }
    }
    this.phase = "idle";
    this.changed();
  }
  async approve() {
    if (!this.review?.approval || !this.provider || refreshSent(this)) return;
    const wallet = pinned(this.provider);
    // The sender is the account this operation started on, never the connection when the hash arrives.
    const from = wallet.account ?? this.account;
    this.phase = "approving";
    this.notice = "Confirm the approval in your wallet.";
    this.changed();
    try {
      await checkWallet(wallet, this.account);
      const { outcome, sent } = await sendTracked(this, wallet, { from, kind: "approval", what: "approval", tx: this.review.approval });
      this.phase = "idle";
      return await this.settled(outcome, sent);
    } catch (error) { this.notice = failure(error, "Nothing was sold."); }
    this.phase = "idle";
    this.changed();
  }
  /** What follows a held transaction's outcome. A transaction still unresolved stays held (sent.js). */
  async settled(outcome, sent) {
    if (outcome === "confirmed" && sent.kind === "approval") { this.review = null; return this.reviewSale(); }
    if (outcome === "confirmed" && sent.kind === "sale") { this.sold = sent.sold; this.phase = "sold"; this.notice = ""; }
    else if ((outcome === "failed" || outcome === "replaced") && sent.kind === "sale") {
      // The price or the offer may have moved: show the offers again, freshly read.
      const notice = this.notice;
      this.review = null;
      await this.load();
      this.phase = "idle";
      this.notice = notice;
    }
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
  async sell() {
    const r = this.review;
    const tx = r?.transaction;
    if (!tx || !this.provider || refreshSent(this)) return;
    const wallet = pinned(this.provider);
    // The sender is the account this operation started on, never the connection when the hash arrives.
    const from = wallet.account ?? this.account;
    this.phase = "selling";
    this.notice = "Confirm the sale in your wallet.";
    this.changed();
    try {
      await checkWallet(wallet, this.account);
      const sold = { venue: r.venue, id: r.id, remainingQuantity: this.options[0]?.remainingQuantity ?? 1,
        quoteExpiresAt: this.options[0]?.expiresAt,
        label: r.label, amounts: r.amounts, currency: r.currency };
      const { outcome, sent } = await sendTracked(this, wallet, { from, kind: "sale", what: "sale", tx, extra: { sold } });
      this.phase = "idle";
      return await this.settled(outcome, sent);
    } catch (error) {
      // The price or the offer may have moved: show the offers again, freshly read.
      this.phase = "idle";
      this.review = null;
      this.notice = failure(error, "Nothing was sold.");
      await this.load();
      this.phase = "idle";
    }
    this.changed();
  }
}

async function postJson(url, body) {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message ?? `The request failed (${response.status}).`);
  return data;
}

/** Draws the sell box into `host` (data-sell-base, data-sell-token, data-sell-owner), for the holder only. The header's wallet button owns connecting. */
export function mountSell(host, { document: doc = document, window: win = window } = {}) {
  if (!host || host.dataset.mounted === "1") return null;
  const { sellBase: base, sellToken: tokenId, sellOwner: owner } = host.dataset;
  if (!base || !UINT.test(tokenId ?? "") || !ADDRESS.test(owner ?? "")) return null;
  host.dataset.mounted = "1";
  const storage = (() => { try { return win.sessionStorage ?? pageStorage; } catch { return pageStorage; } })();
  let expiryTimer;
  const render = (state) => {
    clearTimeout(expiryTimer);
    host.innerHTML = sellMarkup(state);
    if (state.phase === "sold" && !state.announced) {
      state.announced = true;
      win.dispatchEvent(new CustomEvent("hub:sold", { detail: { owner: state.owner, tokenId, sale: state.sold } }));
    }
    const next = Math.min(...state.options.map((o) => o.expiresAt * 1000).filter((at) => at > Date.now()));
    if (Number.isFinite(next)) expiryTimer = setTimeout(() => { if (host.isConnected) render(state); }, Math.min(next - Date.now(), 2147483647));
  };
  const flow = new SellFlow({ base, tokenId, owner, provider: walletProvider(win), post: postJson, storage, onChange: render });
  // A held approval or sale is followed again whenever the connection changes (sent.js).
  const follow = async (account) => { await flow.setAccount(account); if (flow.sent && account) await flow.resume(); };
  void follow(doc.documentElement.dataset.wallet || null);
  const onWallet = (event) => { if (host.isConnected) void follow(event.detail?.account ?? null); else win.removeEventListener("hub:wallet", onWallet); };
  win.addEventListener("hub:wallet", onWallet);
  host.addEventListener("click", (event) => {
    const action = event.target instanceof Element ? event.target.closest("[data-sell-action]")?.getAttribute("data-sell-action") : null;
    if (action === "refresh") { flow.review = null; void flow.load().then(() => flow.changed()); }
    else if (action === "review") void flow.reviewSale();
    else if (action === "approve") void flow.approve();
    else if (action === "sell") void flow.sell();
    else if (action === "track") void flow.resume();
    else if (action === "discard") flow.discardSent();
    else if (action === "hash") void flow.trackHash(String(host.querySelector("[data-sell-hash]")?.value ?? "").trim());
  });
  return flow;
}

if (typeof document !== "undefined") {
  for (const host of document.querySelectorAll("[data-sell-base]")) mountSell(host);
}
