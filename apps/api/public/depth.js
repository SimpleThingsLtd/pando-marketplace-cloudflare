// The book as a depth chart: how many NFTs you could buy up to a price
// (listings, cheapest first, the order the sweep would buy them), and how many
// you could sell down to a price (collection offers, best first). A Hub
// offer for one trait is for some NFTs only, so it is never on the offer
// curve: it is marked on the price axis, apart, and counted separately.
//
// Prices are what the taker pays or receives: venue fees in, gas out. A pool
// gets dearer as you buy from it, so its NFTs appear one marginal price at a
// time. A pool's sell quote covers its first NFT only, so on the offer side
// each pool counts once. ETH and WETH are counted 1:1.

import { shownCurrency } from "./chains.js";
const version = new URL(import.meta.url).search;
const { esc, fmtAmount, fmtCount, fmtEth, ownVenueName } = await import(`./render.js${version}`);

const VENUE_NAMES = { opensea: "OpenSea", "nftx-v2": "NFTX V2", "nftx-v4": "NFTX V4", nftx: "NFTX", get native() { return ownVenueName(); }, punks: "Punks market" };
const venueName = (venue) => VENUE_NAMES[venue] ?? venue;
const toEth = (wei) => Number(wei) / 1e18;
const toWei = (value) => {
  try { return value === null || value === undefined || value === "" ? null : BigInt(value); } catch { return null; }
};

/** The venue one sweep step buys from. */
function stepVenue(step) {
  if (step.kind === "listing") return step.level?.source ?? "opensea";
  return step.version === "v4" ? "nftx-v4" : "nftx-v2";
}

/**
 * Cumulative points for each side.
 * @param {{ price: bigint | null, kind: string, version?: string, level?: { source: string } }[]} steps planSweep's steps, cheapest first
 * @param {{ takerWei: string, source: string, tokenId: string | null, venueVersion?: string, currency?: string, priceKind?: string }[]} bids
 */
export function depthSeries(steps, bids) {
  let count = 0;
  let total = 0n;
  const asks = steps.flatMap((step) => {
    if (step.price === null || step.price <= 0n) return [];
    count += 1;
    total += step.price;
    return [{ wei: step.price, eth: toEth(step.price), count, totalWei: total, venue: stepVenue(step) }];
  });
  const usable = (bid) => ["ETH", "WETH"].includes(bid.currency ?? "ETH") && toWei(bid.takerWei) !== null && toWei(bid.takerWei) > 0n;
  const isTrait = (bid) => bid.scope?.kind === "tokens";
  const traits = bids
    .filter((bid) => usable(bid) && isTrait(bid))
    .map((bid) => ({ wei: BigInt(bid.takerWei), eth: toEth(BigInt(bid.takerWei)), venue: bid.source, trait: `${bid.scope.traitType}: ${bid.scope.traitValue}`, count: bid.scope.count }))
    .sort((a, b) => (a.wei > b.wei ? -1 : a.wei < b.wei ? 1 : 0));
  const offers = bids
    .filter((bid) => usable(bid) && bid.tokenId === null && !isTrait(bid))
    .map((bid) => ({ wei: BigInt(bid.takerWei), venue: bid.venueVersion ? `nftx-${bid.venueVersion}` : bid.source, estimate: bid.priceKind === "estimate" }))
    .sort((a, b) => (a.wei > b.wei ? -1 : a.wei < b.wei ? 1 : 0));
  count = 0;
  total = 0n;
  const sells = offers.map((offer) => {
    count += 1;
    total += offer.wei;
    return { ...offer, eth: toEth(offer.wei), count, totalWei: total };
  });
  const tokenOffers = bids.filter((bid) => bid.scope?.kind === "token" && usable(bid))
    .map((bid) => ({ wei: BigInt(bid.takerWei), eth: toEth(BigInt(bid.takerWei)), tokenId: bid.scope.tokenId, currency: bid.currency ?? "WETH" }));
  return { asks, bids: sells, traits, tokenOffers };
}

/** A few round numbers across [lo, hi]. */
function niceTicks(lo, hi, wanted) {
  const span = hi - lo;
  if (!(span > 0)) return [lo];
  const raw = span / wanted;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => span / s <= wanted) ?? 10 * power;
  const ticks = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi + step * 1e-9; t += step) ticks.push(Number(t.toPrecision(12)));
  return ticks;
}

/**
 * The price window. It centres on the spread and leaves out far outliers, so
 * one listing at ten times the floor cannot flatten the rest.
 */
export function depthDomain(series) {
  const bestBid = series.bids[0]?.eth;
  const floor = series.asks[0]?.eth;
  let prices = [...series.asks.map((p) => p.eth), ...series.bids.map((p) => p.eth)];
  // Trait offers set the window only when there is nothing else to show.
  if (prices.length === 0) prices = [...(series.traits ?? []), ...(series.tokenOffers ?? [])].map((p) => p.eth);
  if (prices.length === 0) return null;
  const mid = bestBid !== undefined && floor !== undefined ? (bestBid + floor) / 2 : (floor ?? bestBid ?? prices[0]);
  let lo = Math.max(Math.min(...prices), mid * 0.2);
  let hi = Math.min(Math.max(...prices), mid * 3);
  const pad = (hi - lo) * 0.05 || mid * 0.1;
  lo = Math.max(0, lo - pad);
  hi += pad;
  return { lo, hi, mid };
}

/**
 * The chart as SVG markup, drawn at the host's pixel width. The hover layer
 * reads its geometry from the data attributes.
 * @param {ReturnType<typeof depthSeries>} series @param {{ width: number, height?: number }} size
 */
export function depthChart(series, { width, height = 260 }) {
  const domain = depthDomain(series);
  if (!domain || width < 120) return '<p class="depth-empty">No listings or offers to chart yet.</p>';
  const { lo, hi } = domain;
  const m = { top: 40, right: 14, bottom: 28, left: 40 };
  const plotW = width - m.left - m.right;
  const plotH = height - m.top - m.bottom;
  const asks = series.asks.filter((p) => p.eth <= hi);
  const bids = series.bids.filter((p) => p.eth >= lo);
  const top = Math.max(asks.at(-1)?.count ?? 0, bids.at(-1)?.count ?? 0, 1);
  const yTicks = niceTicks(0, top, 4).filter((t) => Number.isInteger(t));
  const yMax = Math.max(top, yTicks.at(-1) ?? top);
  const x = (eth) => m.left + ((eth - lo) / (hi - lo)) * plotW;
  const y = (count) => m.top + plotH - (count / yMax) * plotH;
  const r = (n) => Math.round(n * 10) / 10;
  const base = r(y(0));

  let askLine = "";
  let askArea = "";
  if (asks.length) {
    askLine = `M${r(x(asks[0].eth))},${base}`;
    asks.forEach((p, i) => {
      askLine += `V${r(y(p.count))}`;
      askLine += `H${r(x(i + 1 < asks.length ? asks[i + 1].eth : hi))}`;
    });
    askArea = `${askLine}V${base}Z`;
  }
  let bidLine = "";
  let bidArea = "";
  if (bids.length) {
    bidLine = `M${r(x(bids[0].eth))},${base}`;
    bids.forEach((p, i) => {
      bidLine += `V${r(y(p.count))}`;
      bidLine += `H${r(x(i + 1 < bids.length ? bids[i + 1].eth : lo))}`;
    });
    bidArea = `${bidLine}V${base}Z`;
  }

  const grid = yTicks.map((t) => `<line class="depth-grid" x1="${m.left}" x2="${width - m.right}" y1="${r(y(t))}" y2="${r(y(t))}"/><text class="depth-tick" x="${m.left - 8}" y="${r(y(t)) + 4}" text-anchor="end">${fmtCount(t)}</text>`).join("");
  const xValues = niceTicks(lo, hi, Math.max(3, Math.floor(plotW / 100)))
    .filter((t) => x(t) >= m.left + 12 && x(t) <= width - m.right - 24);
  const xTicks = xValues
    .map((t, i) => `<text class="depth-tick" x="${r(x(t))}" y="${height - 8}" text-anchor="middle">${esc(fmtAmount(t))}${i === xValues.length - 1 ? ` ${shownCurrency("ETH")}` : ""}</text>`).join("");

  // The spread: the gap between the best offer and the cheapest listing.
  let spread = "";
  const bestBid = series.bids[0];
  const floor = series.asks[0];
  if (bestBid && floor && bestBid.eth >= lo && floor.eth <= hi) {
    const gap = floor.eth - bestBid.eth;
    const midX = (x(bestBid.eth) + x(floor.eth)) / 2;
    const pct = gap / ((floor.eth + bestBid.eth) / 2);
    const label = gap >= 0
      ? `Spread ${fmtEth(String(floor.wei - bestBid.wei))} · ${(pct * 100).toFixed(Math.abs(pct) < 0.1 ? 1 : 0)}%`
      : `Best offer is ${fmtEth(String(bestBid.wei - floor.wei))} ${shownCurrency("ETH")} above the cheapest listing`;
    spread = `<line class="depth-spread" x1="${r(midX)}" x2="${r(midX)}" y1="18" y2="${base}"/><text class="depth-spread-label" x="${r(Math.min(Math.max(midX, m.left + label.length * 2.8), width - m.right - label.length * 2.8))}" y="12" text-anchor="middle">${esc(label)}</text>`;
  }

  // Direct labels at the outer end of each curve, which is where the two
  // sides are furthest apart, so colour is never the only key.
  const labels = [];
  if (bids.length) labels.push(`<text class="depth-label" x="${m.left + 6}" y="${r(Math.max(m.top + 12, y(bids.at(-1).count) - 7))}" text-anchor="start">Offers</text>`);
  if (asks.length) labels.push(`<text class="depth-label" x="${width - m.right - 6}" y="${r(Math.min(base - 6, y(asks.at(-1).count) + 16))}" text-anchor="end">Listings</text>`);

  const clippedAsks = series.asks.length - asks.length;
  const clippedBids = series.bids.length - bids.length;
  // Trait offers: a mark on the price axis each, apart from the offer curve.
  const traitOffers = series.traits ?? [];
  const shownTraits = traitOffers.filter((p) => p.eth >= lo && p.eth <= hi);
  const traitMarks = shownTraits.map((p) => {
    const cx = r(x(p.eth));
    return `<path class="depth-trait" d="M${cx},${base - 9}l5,5l-5,5l-5,-5Z"><title>${esc(`Trait offer: ${fmtEth(String(p.wei))} ${shownCurrency("ETH")} for an NFT with ${p.trait} (${p.count} NFTs), not for every NFT`)}</title></path>`;
  }).join("");
  const tokenOffers = series.tokenOffers ?? [];
  const tokenMarks = tokenOffers.filter((p) => p.eth >= lo && p.eth <= hi).map((p) =>
    `<path class="depth-trait" d="M${r(x(p.eth))},${base - 9}l5,5l-5,5l-5,-5Z"><title>${esc(`Single-NFT offer on #${p.tokenId}: ${fmtEth(String(p.wei))} ${shownCurrency(p.currency)}`)}</title></path>`
  ).join("");
  const tokenNote = tokenOffers.length ? ` ${fmtCount(tokenOffers.length)} ${tokenOffers.length === 1 ? "single-NFT offer" : "single-NFT offers"}.` : "";
  const traitNote = traitOffers.length ? ` ${fmtCount(traitOffers.length)} ${traitOffers.length === 1 ? "trait offer" : "trait offers"}, for some NFTs only, marked apart and not counted as collection offers.` : "";
  const summary = `Depth chart. ${bids.length ? `${fmtCount(series.bids.length)} collection offers, best ${fmtEth(String(series.bids[0].wei))} ${shownCurrency("ETH")}.` : "No collection offers."} ${asks.length ? `${fmtCount(series.asks.length)} cheapest NFTs for sale, from ${fmtEth(String(series.asks[0].wei))} ${shownCurrency("ETH")}.` : "No listings."}${traitNote}${tokenNote}`;
  return `<svg class="depth-svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(summary)}" data-lo="${lo}" data-hi="${hi}" data-mid="${domain.mid}" data-left="${m.left}" data-right="${width - m.right}" data-top="${m.top}" data-base="${base}" data-ymax="${yMax}">
${grid}
<line class="depth-axis" x1="${m.left}" x2="${width - m.right}" y1="${base}" y2="${base}"/>
${bidArea ? `<path class="depth-area depth-area-bid" d="${bidArea}"/><path class="depth-line depth-line-bid" d="${bidLine}"/>` : ""}
${askArea ? `<path class="depth-area depth-area-ask" d="${askArea}"/><path class="depth-line depth-line-ask" d="${askLine}"/>` : ""}
${spread}
${traitMarks}
${tokenMarks}
${labels.join("")}
${xTicks}
<text class="depth-tick depth-unit" x="${m.left - 8}" y="${m.top - 10}" text-anchor="end">NFTs</text>
<g class="depth-hover" hidden><line class="depth-cross" y1="${m.top}" y2="${base}"/><circle class="depth-dot" r="4.5"/></g>
<rect class="depth-hit" x="${m.left}" y="0" width="${plotW}" height="${height}" fill="transparent"/>
</svg>${tokenNote ? `<p class="depth-clip depth-trait-note">${esc(tokenNote.trim())} Best on #${esc(tokenOffers[0].tokenId)} at ${fmtEth(String(tokenOffers[0].wei))} ${esc(shownCurrency(tokenOffers[0].currency))}.</p>` : ""}${traitOffers.length ? `<p class="depth-clip depth-trait-note"><svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path class="depth-trait" d="M5,0l5,5l-5,5l-5,-5Z"/></svg> ${fmtCount(traitOffers.length)} ${traitOffers.length === 1 ? "trait offer" : "trait offers"}, best ${fmtEth(String(traitOffers[0].wei))} ${shownCurrency("ETH")} for ${esc(traitOffers[0].trait)}: for NFTs with that trait only, so not on the offer curve.</p>` : ""}${clippedAsks || clippedBids ? `<p class="depth-clip">${[clippedBids ? `${fmtCount(clippedBids)} ${clippedBids === 1 ? "offer" : "offers"} below ${esc(fmtAmount(lo))} ${shownCurrency("ETH")}` : "", clippedAsks ? `${fmtCount(clippedAsks)} ${clippedAsks === 1 ? "listing" : "listings"} above ${esc(fmtAmount(hi))} ${shownCurrency("ETH")}` : ""].filter(Boolean).join(" and ")} not shown.</p>` : ""}`;
}

/**
 * What a reader is pointing at: on the listing side, every NFT you could buy
 * up to that price; on the offer side, every NFT you could sell down to it.
 */
export function depthAt(series, eth, mid) {
  if (eth >= mid) {
    let point = null;
    for (const p of series.asks) { if (p.eth <= eth) point = p; else break; }
    return point ? { side: "ask", point, upTo: series.asks.slice(0, point.count) } : null;
  }
  let point = null;
  for (const p of series.bids) { if (p.eth >= eth) point = p; else break; }
  return point ? { side: "bid", point, upTo: series.bids.slice(0, point.count) } : null;
}

/** Tooltip text for depthAt's answer. */
export function depthTip(found) {
  const { side, point, upTo } = found;
  const venues = new Map();
  for (const p of upTo) venues.set(p.venue, (venues.get(p.venue) ?? 0) + 1);
  const mix = [...venues].map(([venue, n]) => `<span class="depth-tip-venue src src-${esc(venue.startsWith("nftx") ? "nftx" : venue)}"><i aria-hidden="true"></i>${esc(venueName(venue))} ${fmtCount(n)}</span>`).join("");
  const n = point.count;
  const each = n === 1 ? "NFT" : "NFTs";
  const avg = point.totalWei / BigInt(n);
  if (side === "ask") {
    return `<b>Buy ${fmtCount(n)} ${each}</b> at up to ${fmtEth(String(point.wei))} ${shownCurrency("ETH")} each<span class="depth-tip-total">${fmtEth(String(point.totalWei))} ${shownCurrency("ETH")} in total${n > 1 ? ` · ${fmtEth(String(avg))} average` : ""}</span><span class="depth-tip-mix">${mix}</span>`;
  }
  return `<b>Sell ${fmtCount(n)} ${each}</b> at ${fmtEth(String(point.wei))} ${shownCurrency("ETH")} or better<span class="depth-tip-total">Receive ${fmtEth(String(point.totalWei))} ${shownCurrency("ETH")} in total${upTo.some((p) => p.estimate) ? " · pool prices are estimates" : ""}</span><span class="depth-tip-mix">${mix}</span>`;
}

/**
 * Draws the chart into `host` and keeps it drawn: on resize, and whenever
 * `redraw()` is called with fresh series. The hover follows the pointer and
 * snaps to the step it is over.
 * @param {HTMLElement} host
 */
export function depthView(host) {
  let series = null;
  let drawnKey = "";
  const tip = document.createElement("div");
  tip.className = "depth-tip";
  tip.hidden = true;
  const plot = document.createElement("div");
  plot.className = "depth-plot";
  plot.innerHTML = '<p class="depth-empty" role="status">Reading listings…</p>';
  host.replaceChildren(plot, tip);
  const draw = (force = false) => {
    if (!series) return;
    const width = Math.floor(plot.clientWidth);
    const key = `${width}|${series.asks.map((p) => `${p.wei}:${p.venue}`).join(",")}|${series.bids.map((p) => `${p.wei}:${p.venue}`).join(",")}|${(series.traits ?? []).map((p) => `${p.wei}:${p.trait}`).join(",")}|${(series.tokenOffers ?? []).map((p) => `${p.wei}:${p.tokenId}`).join(",")}`;
    if (!force && key === drawnKey) return;
    drawnKey = key;
    plot.innerHTML = depthChart(series, { width, height: width < 520 ? 220 : 260 });
    tip.hidden = true;
  };
  new ResizeObserver(() => draw()).observe(plot);
  const hide = () => {
    tip.hidden = true;
    const hover = plot.querySelector(".depth-hover");
    if (hover) hover.setAttribute("hidden", "");
  };
  plot.addEventListener("pointerleave", hide);
  plot.addEventListener("pointermove", (event) => {
    const svg = plot.querySelector("svg");
    if (!svg) return;
    const d = svg.dataset;
    const box = svg.getBoundingClientRect();
    const px = event.clientX - box.left;
    const left = Number(d.left);
    const right = Number(d.right);
    if (px < left || px > right) return hide();
    const lo = Number(d.lo);
    const hi = Number(d.hi);
    const found = depthAt(series, lo + ((px - left) / (right - left)) * (hi - lo), Number(d.mid));
    if (!found) return hide();
    const yMax = Number(d.ymax);
    const top = Number(d.top);
    const base = Number(d.base);
    const pointY = base - (found.point.count / yMax) * (base - top);
    const hover = svg.querySelector(".depth-hover");
    hover.removeAttribute("hidden");
    hover.setAttribute("class", `depth-hover depth-hover-${found.side}`);
    const cross = hover.querySelector(".depth-cross");
    cross.setAttribute("x1", String(px));
    cross.setAttribute("x2", String(px));
    const dot = hover.querySelector(".depth-dot");
    dot.setAttribute("cx", String(px));
    dot.setAttribute("cy", String(pointY));
    tip.innerHTML = depthTip(found);
    tip.hidden = false;
    const tipW = tip.offsetWidth;
    const flip = px + 16 + tipW > box.width;
    tip.style.left = `${Math.max(0, flip ? px - 16 - tipW : px + 16)}px`;
    tip.style.top = `${Math.max(0, Math.min(pointY - 20, base - tip.offsetHeight))}px`;
  });
  return {
    showStatus(message) {
      if (!series) plot.firstElementChild.textContent = message;
    },
    redraw(next) {
      series = next;
      draw();
    },
  };
}
