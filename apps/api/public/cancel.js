// Your own Hub listings and offers, and cancelling them.
//
// The Worker lists the connected wallet's orders from the book, builds the
// exchange's cancel transaction and simulates it from that wallet. This file
// asks the wallet only when a Cancel button here is pressed: one transaction
// to the exchange (Seaport's cancel). After the receipt the Worker
// reads the exchange itself and takes the order off the book.
//
// Withdrawing the approval behind an order is offered as a weaker second
// choice: it stops the order filling but does not cancel it.

import { walletFormContext } from "./page-context.js";
import { shownCurrency } from "./chains.js";
import { onSiteChain } from "./chains.js";
const { discardSent, followSent, loadSent, pageStorage, refreshSent, sendTracked, sentMarkup, sentScopes, trackSentHash } = /** @type {typeof import("./sent.js")} */
  (await import(`./sent.js${new URL(import.meta.url).search}`));
import { pinned, walletProvider } from "./wallet-provider.js";
const { checkCancellation } = await import(`./wallet-review.js${new URL(import.meta.url).search}`);
const { CONDUIT } = await import(`./listing-review.js${new URL(import.meta.url).search}`);
const { pandoCopy, listingReviewNote, pendingOrderLabel } = await import(`./render.js${new URL(import.meta.url).search}`);

/** Wei as ETH, every significant digit (as listing.js formatEth; not imported, so this module loads alone). */
function formatEth(wei) {
  const value = BigInt(wei);
  const whole = value / 10n ** 18n;
  const fraction = (value % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const UINT = /^\d{1,78}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const failure = (error) => (error?.code === 4001 ? "Declined in your wallet. Nothing was cancelled." : error instanceof Error ? error.message : String(error?.message ?? error));
const BUSY = ["reviewing", "sending", "confirming"];

/** The panel's markup. `state` is a YourOrders. */
export function yourOrdersMarkup(state) {
  if (!state.account || (!state.orders.length && !state.finished && !state.sent && !state.readFailed)) return "";
  const ask = state.side === "ask";
  const all = state.side === "all";
  const title = all ? "Your listings and offers" : ask ? (state.orders.length > 1 ? "Your listings of this NFT" : "Your listing") : (state.orders.length === 1 ? "Your offer" : "Your offers");
  const busy = BUSY.includes(state.phase);
  const a = state.active;
  const rows = state.orders.map((o) => {
    const ask = o.side === "ask" || state.side === "ask";
    const until = o.expiresAt ? `until ${new Date(o.expiresAt * 1000).toUTCString()}` : "no expiry";
    const several = !ask && o.quantity > 1;
    const what = (all ? (ask ? "Listing for " : "Offer for ") : "") + (ask ? `#${o.tokenId}` : o.scope?.kind === "collection" ? (several ? `up to ${o.quantity} NFTs, each` : "any one NFT") : o.scope?.kind === "token" ? `only #${o.scope.tokenId}` : o.scope?.traitType ? `${several ? `up to ${o.quantity}, each,` : "any one"} with ${o.scope.traitType}: ${o.scope.traitValue}` : "some NFTs");
    const open = a?.orderHash === o.orderHash;
    const tracking = state.holdFor?.(o.orderHash);
    const button = open || (pendingOrderLabel(o) && !tracking) ? "" : `<button class="btn" type="button" data-cancel-action="review" data-cancel-hash="${esc(o.orderHash)}"${busy ? " disabled" : ""}>${tracking ? "Track transaction" : "Cancel"}</button>`;
    // Suspended by the book's health check (order-health.ts): off the book until it can fill again.
    const held = o.suspended ? `<span class="note order-suspended">Not shown to ${ask ? "buyers" : "sellers"} now. ${esc(pendingOrderLabel(o) || pandoCopy(o.suspended.reason ?? ""))}</span>` : "";
    return `<li><b>${esc(formatEth(o.priceWei))} ${esc(shownCurrency(o.currency))}</b><span>${esc(what)} · ${esc(until)} · ${esc(o.exchange)}</span>${held}${button}</li>`;
  }).join("");
  let panel = "";
  // A cancel or withdrawal the wallet has sent, until it is resolved (sent.js).
  if (state.sent) panel = sentMarkup(state.sent, "cancel");
  else if (a) {
    const p = a.plan;
    if (!p) panel = `<p class="note">Checking the cancel…</p>`;
    else if (p.already) panel = `<p class="note">The exchange already shows this order ${p.already === "filled" ? "filled" : "cancelled"}. Taking it off the book…</p>`;
    else {
      const sim = p.simulation ? `Simulated just now from your wallet at block ${esc(p.simulation.block)}: the exchange shows the order cancelled afterwards.` : "";
      const send = state.phase === "sending" && a.kind === "cancel" ? "Waiting for the cancel…" : state.phase === "confirming" ? "Checking the exchange…" : "Cancel in wallet";
      const alt = p.alternative
        ? `<details class="cancel-alt"><summary>Or withdraw the approval instead (weaker)</summary><p class="note">Withdraw the approval for OpenSea's conduit ${CONDUIT}. ${esc(pandoCopy(p.alternative.note))}</p><button class="btn" type="button" data-cancel-action="withdraw"${busy ? " disabled" : ""}>${state.phase === "sending" && a.kind === "withdraw" ? "Waiting for the transaction…" : `${esc(p.alternative.label)} in wallet`}</button></details>` : "";
      panel = `<p class="list-title">${esc(pandoCopy(p.label))}</p><p class="note">${esc(pandoCopy(p.effect))}</p><p class="note">${sim} One transaction; you pay its gas.</p><div class="bar"><button class="btn primary" type="button" data-cancel-action="send"${busy ? " disabled" : ""}>${esc(send)}</button> <button class="btn" type="button" data-cancel-action="back"${busy ? " disabled" : ""}>Keep it</button></div>${alt}`;
    }
  }
  const retry = state.readFailed ? `<p role="status">Couldn't read your ${all ? "orders" : ask ? "listings" : "offers"}. <button type="button" class="btn" data-cancel-action="retry"${state.retrying ? " disabled" : ""}>${state.retrying ? "Checking…" : "Retry"}</button></p>` : "";
  const reprice = state.replacingListing && state.orders.length ? `<p>${listingReviewNote(state.orders)}</p>` : "";
  const list = state.orders.length ? `<ul class="os-offers your-orders">${rows}</ul>` : "";
  return `${reprice}<h3 class="list-title">${esc(all || state.orders.length ? title : ask ? "Your listing" : "Your offers")}</h3>${retry}${list}${panel}<p class="purchase-status" role="status" aria-live="polite">${esc(pandoCopy(state.notice))}</p>`;
}

/**
 * One wallet's Hub orders of one kind (listings of one NFT, or offers on the
 * collection), and the cancel of one of them at a time. `provider` is the
 * browser wallet; `get` and `post` talk to the Worker.
 */
export class YourOrders {
  /** @param {{ base: string, side: "ask" | "bid" | "all", tokenId?: string | null, provider?: any, get: (url: string) => Promise<any>, post: (url: string, body?: unknown) => Promise<any>, onChange?: (state: YourOrders) => void, sleep?: (ms: number) => Promise<void>, onCancelled?: () => void, storage?: any }} options */
  constructor({ base, side, tokenId = null, provider = null, get, post, onChange = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), onCancelled = () => {}, storage = null }) {
    Object.assign(this, { base, side, tokenId, provider, get, post, onChange, sleep, onCancelled, storage });
    this.panelKey = `${base}:cancel:${side}:${tokenId ?? "any"}`;
    this.sentKey = this.panelKey;
    this.sent = loadSent(this);
    this.following = false;
    this.account = null;
    this.orders = [];
    this.active = null;
    this.phase = "idle";
    this.notice = "";
    this.finished = false;
    this.readFailed = false;
    this.readVersion = 0;
    this.retrying = false;
  }
  changed() { this.onChange(this); }
  holdFor(hash) {
    const scope = `${this.panelKey}:${this.account}:${hash}`;
    const hold = loadSent({ holdOwner: this, storage: this.storage, sentKey: scope });
    if (hold) return hold;
    // Keep an outstanding cancel made on an earlier version recoverable.
    const old = loadSent({ holdOwner: this, storage: this.storage, sentKey: this.panelKey });
    return old?.from === this.account && old?.orderHash === hash ? old : null;
  }
  async setAccount(account) {
    const next = ADDRESS.test(account ?? "") ? account.toLowerCase() : null;
    if (next !== this.account) { this.readFailed = false; this.orders = []; this.active = null; this.notice = ""; this.finished = false; this.phase = "idle"; }
    this.account = next;
    if (this.sent?.from !== next) this.sent = null;
    if (next && !this.sent) {
      const first = sentScopes(this, `${this.panelKey}:${next}:`)[0];
      this.sentKey = first ?? this.panelKey;
      const held = loadSent(this);
      if (held?.from === next) this.sent = held;
    }
    await this.load();
    this.changed();
  }
  /** The book's orders for this wallet. A server read: the wallet is not asked. */
  async load() {
    const version = ++this.readVersion;
    if (!this.account) { this.orders = []; return; }
    try {
      const tokenFilter = this.side === "ask" && this.tokenId !== null ? "&tokenId=" + this.tokenId : "";
      const { data } = await this.get(`${this.base}/hub-orders?maker=${this.account}${tokenFilter}`);
      if (version !== this.readVersion) return;
      this.orders = data.filter((o) => (o.side === this.side || (this.side === "all" && ["ask", "bid"].includes(o.side))) && HASH.test(o.orderHash ?? "") && (this.tokenId === null || o.tokenId === this.tokenId));
      this.readFailed = false;
    } catch {
      if (version !== this.readVersion) return;
      this.orders = [];
      this.readFailed = true;
    }
    if (this.active && !this.orders.some((o) => o.orderHash === this.active.orderHash)) this.active = null;
  }
  async retry() {
    if (this.retrying) return;
    this.retrying = true;
    this.changed();
    await this.load();
    this.retrying = false;
    this.changed();
  }
  async review(orderHash, mode = "order") {
    if (BUSY.includes(this.phase) || !this.orders.some((o) => o.orderHash === orderHash)) return;
    const hold = this.holdFor(orderHash);
    this.sentKey = hold?.scope ?? `${this.panelKey}:${this.account}:${orderHash}`;
    this.sent = hold;
    this.active = { orderHash, mode, plan: null, kind: null };
    if (hold) { this.notice = "Follow the transaction for this order."; this.changed(); return; }
    this.phase = "reviewing";
    this.notice = "";
    this.changed();
    try {
      const plan = await this.post(`${this.base}/hub-orders/${orderHash}/cancel`, { maker: this.account, mode });
      if (this.active?.orderHash !== orderHash) return;
      const row = this.orders.find(o => o.orderHash === orderHash);
      if (!plan.already) {
        checkCancellation(plan, "cancel", row, this.account, this.base);
        if (plan.alternative) checkCancellation(plan, "withdraw", row, this.account, this.base);
      }
      this.active.plan = plan;
      if (plan.already) { this.phase = "idle"; await this.confirm(orderHash); return; }
      this.notice = "Check what the cancel does, then confirm it in your wallet.";
    } catch (error) {
      this.active = null;
      this.notice = failure(error);
    }
    this.phase = "idle";
    this.changed();
  }
  back() {
    if (BUSY.includes(this.phase)) return;
    this.active = null;
    this.notice = "";
    this.changed();
  }
  /** `kind` "cancel" sends the exchange's cancel; "withdraw" sends the weaker approval withdrawal. */
  async send(kind = "cancel") {
    const a = this.active;
    const tx = kind === "withdraw" ? a?.plan?.alternative : a?.plan?.transaction;
    if (!tx || !this.provider || BUSY.includes(this.phase) || refreshSent(this)) return;
    const wallet = pinned(this.provider);
    // The sender is the account this operation started on, never the connection when the hash arrives.
    const from = wallet.account ?? this.account;
    // Keep following this hash even if the visitor reviews a different order.
    const selected = () => this.active === a && this.account === from;
    const tracker = { holdOwner: this, sentKey: this.sentKey, sent: this.sent, provider: this.provider, storage: this.storage, sleep: this.sleep,
      changed: () => { if (selected()) { this.sent = tracker.sent; this.notice = tracker.notice; if (tracker.sent?.hash) this.phase = "idle"; this.changed(); } } };
    a.kind = kind;
    this.phase = "sending";
    this.notice = "Confirm in your wallet.";
    this.changed();
    try {
      const [accounts, chain] = await Promise.all([wallet.request({ method: "eth_accounts" }), wallet.request({ method: "eth_chainId" })]);
      if (String(accounts?.[0] ?? "").toLowerCase() !== this.account) throw new Error("Switch your wallet to the account that signed this order.");
      await onSiteChain(wallet, chain);
      if (!selected()) throw new Error("Review the selected order again.");
      checkCancellation(a.plan, kind, this.orders.find(o => o.orderHash === a.orderHash), from, this.base);
      const { outcome } = await sendTracked(tracker, wallet, { from, kind, what: kind === "withdraw" ? "approval withdrawal" : "cancel", tx, extra: { orderHash: a.orderHash } });
      if (outcome === "confirmed") return await this.confirm(a.orderHash, selected);
      if (!selected()) return;
      this.sent = tracker.sent;
    } catch (error) { if (!selected()) return; this.notice = failure(error); }
    this.phase = "idle";
    this.changed();
  }
  /** Follows a held cancel again (after a change of connection, or when asked). */
  async resume() {
    const sent = this.sent;
    if ((await followSent(this)) === "confirmed") await this.confirm(sent.orderHash);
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
  /** Asks the Worker to read the exchange. It takes the order off the book only if the chain shows it dead. */
  async confirm(orderHash, selected = () => true) {
    if (!selected()) {
      await this.post(`${this.base}/hub-orders/${orderHash}/confirm-cancel`).catch(() => null);
      await this.load(); this.changed(); return;
    }
    this.phase = "confirming";
    this.notice = "Checking the exchange…";
    this.changed();
    let result = null;
    try {
      for (let i = 0; i < 5; i += 1) {
        result = await this.post(`${this.base}/hub-orders/${orderHash}/confirm-cancel`);
        if (result.state !== "live") break;
        await this.sleep(4000);
      }
    } catch (error) { this.notice = failure(error); }
    if (!selected()) { await this.load(); this.changed(); return; }
    if (result) {
      this.notice = result.state === "cancelled" ? `Cancelled on chain and taken off the book.${result.removed.length > 1 ? ` ${result.removed.length} orders were removed.` : ""}`
        : result.state === "suspended" || result.state === "confirming" || result.state === "unreadable" ? result.detail
        : result.state === "expired" ? "This order has expired, so it was taken off the book."
          : result.state === "filled" ? "The exchange shows this order filled, so it was taken off the book."
            : result.state === "absent" ? "That order is no longer on the book."
              : result.detail;
      // A suspended order is still signed and still listed under your orders, with its reason.
      if (result.state === "suspended" || result.state === "unreadable") this.active = null;
      else if (result.state !== "live") { this.active = null; this.finished = true; this.onCancelled(); }
    }
    this.phase = "idle";
    await this.load();
    this.changed();
  }
}

async function getJson(url) {
  const response = await fetch(url, { cache: "no-store" });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message ?? `The request failed (${response.status}).`);
  return data;
}
async function postJson(url, body) {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message ?? `The request failed (${response.status}).`);
  return data;
}

/**
 * Draws the panel into `host` (data-cancel-base, data-cancel-side and, for
 * listings, data-cancel-token) and follows the header's wallet connection.
 * Reloads when a listing or offer is made on the page ("hub:orders").
 */
export function mountYourOrders(host, { document: doc = document, window: win = window, replacingListing = false, onOrdersRead = null } = {}) {
  if (!host || host.dataset.mounted === "1") return null;
  const { cancelBase: base, cancelSide: side, cancelToken: token, cancelOwner: owner } = host.dataset;
  if (!walletFormContext(doc, base) || !["ask", "bid", "all"].includes(side) || (side === "ask" && !UINT.test(token ?? ""))) return null;
  host.dataset.mounted = "1";
  const disconnected = owner ? host.innerHTML : "";
  const flow = new YourOrders({
    base, side, tokenId: side === "ask" ? token : null, provider: walletProvider(win), get: getJson, post: postJson,
    storage: (() => { try { return win.sessionStorage ?? pageStorage; } catch { return pageStorage; } })(),
    onChange: (state) => { host.innerHTML = state.account ? yourOrdersMarkup(state) : disconnected; onOrdersRead?.(state); },
    onCancelled: () => win.dispatchEvent(new CustomEvent("hub:orders", { detail: { cancelled: true } })),
  });
  flow.replacingListing = replacingListing;
  // A held cancel is followed again whenever the connection changes (sent.js).
  const follow = async (account) => {
    await flow.setAccount(owner && owner !== account ? null : account);
    if (flow.sent && flow.account) await flow.resume();
  };
  void follow(doc.documentElement.dataset.wallet || null);
  const onWallet = (event) => { if (host.isConnected) void follow(event.detail?.account ?? null); else win.removeEventListener("hub:wallet", onWallet); };
  const onOrders = (event) => { if (!host.isConnected) win.removeEventListener("hub:orders", onOrders); else void flow.load().then(() => flow.changed()); };
  win.addEventListener("hub:wallet", onWallet);
  win.addEventListener("hub:orders", onOrders);
  host.addEventListener("click", (event) => {
    const el = event.target instanceof Element ? event.target.closest("[data-cancel-action]") : null;
    const action = el?.getAttribute("data-cancel-action");
    if (action === "retry") void flow.retry();
    else if (action === "review") void flow.review(el.getAttribute("data-cancel-hash"));
    else if (action === "send") void flow.send("cancel");
    else if (action === "withdraw") void flow.send("withdraw");
    else if (action === "back") flow.back();
    else if (action === "track") void flow.resume();
    else if (action === "discard") flow.discardSent();
    else if (action === "hash") void flow.trackHash(String(host.querySelector("[data-cancel-hash]")?.value ?? "").trim());
  });
  return flow;
}

/** Puts a "your orders" panel after `host`, loading this module's mount. */
export function addYourOrders(host, side, tokenId, options) {
  const doc = options?.document ?? document;
  const section = doc.createElement("section");
  section.className = "list-nft";
  section.dataset.cancelBase = host.dataset.listBase ?? host.dataset.offerBase;
  section.dataset.cancelSide = side;
  if (tokenId) section.dataset.cancelToken = tokenId;
  host.after(section);
  return mountYourOrders(section, options);
}
