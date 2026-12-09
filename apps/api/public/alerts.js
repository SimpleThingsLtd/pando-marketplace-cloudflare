import { shownCurrency } from "./chains.js";
const { collectionPaths, fmtEth, onOneCollectionSite, orderAlertsMarkup } = await import(`./render.js${new URL(import.meta.url).search}`);

function priceAlert(listing, slug) {
  if (listing.sellerWei == null || listing.offerWei == null || BigInt(listing.offerWei) <= BigInt(listing.sellerWei)) return [];
  const venue = listing.offerId.startsWith("native:") ? "A Hub" : "An OpenSea";
  return [{
    id: listing.id, expiresAt: Math.min(listing.expiresAt ?? Infinity, listing.offerExpiry ?? Infinity),
    href: `${collectionPaths(slug, onOneCollectionSite()).tokens}/${encodeURIComponent(listing.tokenId)}#sell-now`,
    text: `${venue} offer would pay you about ${fmtEth(listing.offerWei)} ${shownCurrency("WETH")} (after fees, before gas) for #${listing.tokenId}, more than your listing’s ${fmtEth(listing.sellerWei)} ${shownCurrency(listing.currency)}, if it can still be taken. Sell now checks it again.`,
  }];
}

function fillAlert({id, status, priceWei, scope, tokenId, expiresAt}) {
  const token = scope?.tokenId ?? tokenId;
  const subject = token != null ? `#${token}` : scope?.kind === "tokens" ? `${scope.traitType}: ${scope.traitValue}` : "this collection";
  const terms = priceWei == null ? "" : ` for ${subject} at ${fmtEth(priceWei)} ${shownCurrency("WETH")}`;
  return { id: `${id}:${status}`, expiresAt, text: status === "filled" ? `Your offer was filled${terms}.` : `Your offer may have been filled${terms}. Awaiting finality.` };
}

export function mountAlerts(host, base, slug) {
  let owner = "", generation = 0, running = false, dirty = false, timer, expiryTimer;
  let bookExpiryTimer;
  const duringRead = new Set();
  let alerts = [], watched = new Set();
  const clocks = new Map();
  const dismissed = new Set();
  const key = id => `pando:alert:${base}:${owner}:${id}`;
  const isDismissed = id => {
    if (dismissed.has(key(id))) return true;
    try { return Boolean(localStorage.getItem(key(id))); } catch { return false; }
  };
  let lastMarkup = null;
  const render = () => {
    clearTimeout(expiryTimer);
    const now = Date.now() / 1000;
    const visible = alerts.filter(({ id, expiresAt }) => (expiresAt == null || expiresAt > now) && !isDismissed(id));
    const markup = orderAlertsMarkup(visible);
    // Compare with what was last written, not innerHTML: the browser does not keep esc()'s entities, and a needless rewrite re-announces the live region.
    if (lastMarkup !== markup) { host.innerHTML = markup; lastMarkup = markup; }
    const expiry = visible.reduce((at, item) => Math.min(at, item.expiresAt ?? Infinity), Infinity);
    if (Number.isFinite(expiry)) expiryTimer = setTimeout(render, Math.min(2147483647, Math.ceil((expiry - now) * 1000)));
  };
  host.addEventListener("click", e => {
    const id = e.target.closest("[data-dismiss-alert]")?.dataset.dismissAlert;
    if (!id) return;
    dismissed.add(key(id));
    try { localStorage.setItem(key(id), "1"); } catch { /* Page-local fallback. */ }
    render();
  });
  function schedule() {
    if (!owner) return;
    dirty = true;
    if (running || timer) return;
    timer = setTimeout(refresh, Math.max(0, (clocks.get(owner)?.next ?? 0) - Date.now()));
  }
  async function refresh() {
    const version = generation, seller = owner;
    timer = null;
    running = true;
    dirty = false;
    duringRead.clear();
    const clock = clocks.get(seller) ?? { failures: 0 };
    clocks.set(seller, clock);
    clock.next = Date.now() + 5000;
    try {
      const res = await fetch(`${base}/hub-orders/alerts?maker=${seller}`, {signal: AbortSignal.timeout(30000)});
      if (!res.ok) {
        if (res.status === 429 || res.status >= 500) throw Error("Retry book read");
        return;
      }
      const { data: { listings, fills, ownBids } } = await res.json();
      clock.failures = 0;
      if (version !== generation) return;
      watched = new Set([...ownBids, ...fills.map(f => f.id), ...listings.flatMap(l => [l.id, l.offerId])]);
      if ([...duringRead].some(id => watched.has(id))) dirty = true;
      clearTimeout(bookExpiryTimer);
      const expiry = listings.reduce((at, l) => Math.min(at, l.expiresAt ?? Infinity, l.offerExpiry ?? Infinity), Infinity);
      if (Number.isFinite(expiry) && expiry * 1000 - Date.now() <= 2147483647) {
        bookExpiryTimer = setTimeout(schedule, Math.max(0, expiry * 1000 - Date.now()));
      }
      alerts = [...fills.map(fillAlert), ...listings.flatMap(l => priceAlert(l, slug))];
      render();
    } catch {
      clock.next = Date.now() + Math.min(120000, 5000 * 2 ** Math.min(++clock.failures, 5));
      if (version === generation) dirty = true;
    } finally {
      running = false;
      if (dirty) schedule();
    }
  }
  function account(value) {
    const next = (value ?? "").toLowerCase();
    if (next === owner) return;
    clearTimeout(bookExpiryTimer);
    clearTimeout(timer);
    timer = null;
    owner = next;
    generation++;
    watched.clear();
    alerts = [];
    render();
    schedule();
  }
  window.addEventListener("hub:wallet", e => account(e.detail?.account));
  account(document.documentElement.dataset.wallet);
  return message => {
    if (!owner) return;
    const touched = [...(message.healthOrderIds ?? [])];
    let relevant = message.type === "snapshot";
    for (const event of message.events ?? []) {
      if (event.type === "order.upsert") {
        const order = event.order;
        if (!["native", "opensea"].includes(order.source)) continue;
        if (order.side === "bid" || order.maker?.toLowerCase() === owner) relevant = true;
        touched.push(order.id);
      } else touched.push(event.id);
    }
    for (const id of touched) {
      if (watched.has(id)) relevant = true;
      else if (running) duringRead.add(id);
    }
    if (relevant) schedule();
  };
}
