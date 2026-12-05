// The sales and floor charts and the activity list above a collection's NFTs.
//
// Everything drawn here comes from two reads of the book: /activity (sales,
// mints and transfers the book read from the chain) and /floor-history (the
// floor and best offer as the book recorded them). The activity table beside
// the charts holds the same sales, so no value is reachable only by hovering.
//
// Colour follows the depth chart: what a buyer paid a seller's price for is
// the listing colour, what a seller took a buyer's price for is the offer
// colour, and each has its own shape as well. ETH and WETH are counted 1:1.

import { shownCurrency } from "./chains.js";
const version = new URL(import.meta.url).search;
const { ACTIVITY_VENUES, activityNote, activityRows, activityStatus, esc, fmtAgo, fmtAmount, fmtCount, fmtEth, ownVenueName } = await import(`./render.js${version}`);

export const RANGES = { "1d": 86_400, "7d": 7 * 86_400, "30d": 30 * 86_400 };
const SALES_KEPT = RANGES["30d"];
const FLOOR_NAMES = { opensea: "OpenSea", nftx: "NFTX", "nftx-v2": "NFTX V2", "nftx-v4": "NFTX V4", get native() { return ownVenueName(); }, punks: "Punks market" };
const toEth = (wei) => Number(BigInt(wei)) / 1e18;
const round = (n) => Math.round(n * 10) / 10;

/** A few round numbers across [lo, hi]. */
export function niceTicks(lo, hi, wanted) {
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
 * Times to label along [from, to] (Unix seconds): whole hours for a day or
 * two, whole days beyond that, in the reader's own time zone.
 * @param {number} from @param {number} to @param {number} wanted @param {string} [timeZone]
 */
export function timeTicks(from, to, wanted, timeZone = undefined) {
  const span = to - from;
  if (!(span > 0)) return [];
  const hourly = span <= 2 * 86_400;
  const steps = hourly ? [3_600, 2 * 3_600, 3 * 3_600, 6 * 3_600, 12 * 3_600] : [86_400, 2 * 86_400, 5 * 86_400, 7 * 86_400, 14 * 86_400];
  const step = steps.find((s) => span / s <= wanted) ?? steps.at(-1);
  // The offset of the reader's zone, so ticks fall on their midnights and round hours.
  const zoneParts = new Intl.DateTimeFormat("en-GB", { timeZone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(new Date(from * 1000)).reduce((parts, part) => ({ ...parts, [part.type]: part.value }), {});
  const asUtc = Date.UTC(Number(zoneParts.year), Number(zoneParts.month) - 1, Number(zoneParts.day), Number(zoneParts.hour) % 24, Number(zoneParts.minute), Number(zoneParts.second)) / 1000;
  const offset = asUtc - Math.floor(from);
  const label = new Intl.DateTimeFormat("en-GB", hourly ? { timeZone, hour: "2-digit", minute: "2-digit", hour12: false } : { timeZone, day: "numeric", month: "short" });
  const ticks = [];
  for (let t = Math.ceil((from + offset) / step) * step - offset; t <= to; t += step) ticks.push({ t, label: label.format(new Date(t * 1000)) });
  return ticks;
}

// ---------------------------------------------------------------- sales

/**
 * Sales with a price in ETH or WETH since `since`, oldest first.
 * @param {any[]} items activity items @param {number} since Unix seconds
 */
export function salesPoints(items, since) {
  return items
    .filter((item) => item.type === "sale" && item.priceWei !== null && (item.currency === "ETH" || item.currency === "WETH") && item.timestamp >= since)
    .map((item) => ({ t: item.timestamp, eth: toEth(item.priceWei), item }))
    .sort((a, b) => a.t - b.t);
}

/** Count, volume and median of the sales shown. */
export function salesSummary(points) {
  if (points.length === 0) return { count: 0, volume: 0, median: null };
  const prices = points.map((p) => p.eth).sort((a, b) => a - b);
  const mid = prices.length >> 1;
  return {
    count: points.length,
    volume: prices.reduce((sum, price) => sum + price, 0),
    median: prices.length % 2 ? prices[mid] : (prices[mid - 1] + prices[mid]) / 2,
  };
}

/**
 * The price window. With twenty sales or more it follows the middle of them
 * (the 5th to the 95th percentile, and half that span beyond each end); with
 * fewer, all of them. Either way it stays within a quarter and
 * three times the median, so a few sales far from the going price cannot
 * flatten the rest. A sale beyond the window is drawn at its edge.
 */
export function salesDomain(points) {
  const { median } = salesSummary(points);
  if (median === null) return null;
  const prices = points.map((p) => p.eth).sort((a, b) => a - b);
  const at = (q) => prices[Math.round(q * (prices.length - 1))];
  let lo = prices[0];
  let hi = prices.at(-1);
  if (prices.length >= 20) {
    const room = (at(0.95) - at(0.05)) * 0.5;
    lo = Math.max(lo, at(0.05) - room);
    hi = Math.min(hi, at(0.95) + room);
  }
  lo = Math.max(lo, median * 0.25);
  hi = Math.min(hi, median * 3);
  const pad = (hi - lo) * 0.08 || median * 0.1 || 0.001;
  return { lo: Math.max(0, lo - pad), hi: hi + pad };
}

const MARGIN = { top: 14, right: 14, bottom: 26, left: 56 };

/** Where a chart's plot sits, and how values map onto it. */
function frame({ width, height, from, to, lo, hi }) {
  const plotW = width - MARGIN.left - MARGIN.right;
  const plotH = height - MARGIN.top - MARGIN.bottom;
  const base = MARGIN.top + plotH;
  return {
    plotW, plotH, base, left: MARGIN.left, right: width - MARGIN.right,
    x: (t) => MARGIN.left + ((t - from) / (to - from)) * plotW,
    y: (eth) => base - ((eth - lo) / (hi - lo)) * plotH,
  };
}

/**
 * Price labels for evenly spaced ticks: as many decimals as the spacing
 * needs, so neighbouring ticks never read the same.
 * @param {number[]} ticks
 */
export function tickLabels(ticks) {
  const step = ticks.length > 1 ? ticks[1] - ticks[0] : ticks[0] ?? 0;
  const text = Number(Math.abs(step).toPrecision(3)).toString();
  const exponent = /e-(\d+)$/.exec(text);
  const fraction = (text.split("e")[0].split(".")[1] ?? "").length;
  const decimals = Math.min(12, exponent ? Number(exponent[1]) + fraction : fraction);
  return ticks.map((tick) => {
    const fixed = tick.toFixed(decimals);
    return fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
  });
}

/** Gridlines, the price axis and the time axis, shared by both charts. */
function axes(f, { width, height, from, to, lo, hi, timeZone }) {
  const all = niceTicks(lo, hi, 4);
  const names = tickLabels(all);
  const yTicks = all.map((tick, i) => ({ tick, name: names[i] })).filter(({ tick }) => f.y(tick) >= MARGIN.top - 0.5 && f.y(tick) <= f.base + 0.5);
  const grid = yTicks.map(({ tick, name }) => `<line class="depth-grid" x1="${f.left}" x2="${f.right}" y1="${round(f.y(tick))}" y2="${round(f.y(tick))}"/><text class="depth-tick" x="${f.left - 8}" y="${round(f.y(tick)) + 4}" text-anchor="end">${esc(name)}</text>`).join("");
  const xTicks = timeTicks(from, to, Math.max(2, Math.floor(f.plotW / 84)), timeZone)
    .filter((tick) => f.x(tick.t) >= f.left + 14 && f.x(tick.t) <= f.right - 14)
    .map((tick) => `<text class="depth-tick" x="${round(f.x(tick.t))}" y="${height - 7}" text-anchor="middle">${esc(tick.label)}</text>`).join("");
  return `${grid}<line class="depth-axis" x1="${f.left}" x2="${f.right}" y1="${f.base}" y2="${f.base}"/>${xTicks}<text class="depth-tick depth-unit" x="${f.left - 8}" y="${height - 7}" text-anchor="end">${shownCurrency("ETH")}</text>`;
}

/**
 * The sales chart as SVG, with where each mark was drawn so a pointer can
 * find the nearest one.
 * @param {ReturnType<typeof salesPoints>} points @param {{ width: number, height?: number, from: number, to: number, timeZone?: string }} size
 */
export function salesChart(points, { width, height = 196, from, to, timeZone }) {
  const domain = salesDomain(points);
  if (!domain || width < 160) return { markup: "", marks: [], beyond: 0 };
  const f = frame({ width, height, from, to, ...domain });
  // Many sales: smaller marks, so a busy day stays readable.
  const r = points.length > 160 ? 3.2 : 4.5;
  // A sale beyond the window sits at the edge it went past, hollow, and still answers a pointer with its real price.
  const marks = points.map((point) => {
    const out = point.eth > domain.hi || point.eth < domain.lo;
    const y = point.eth > domain.hi ? MARGIN.top + r : point.eth < domain.lo ? f.base - r : f.y(point.eth);
    return { point, out, x: round(f.x(point.t)), y: round(y) };
  });
  const drawn = marks.map(({ point, out, x, y }) => point.item.side === "sell"
    ? `<path class="mark mark-sell${out ? " mark-out" : ""}" d="M${x},${round(y - r * 1.25)}L${round(x + r * 1.25)},${y}L${x},${round(y + r * 1.25)}L${round(x - r * 1.25)},${y}Z"/>`
    : `<circle class="mark mark-buy${out ? " mark-out" : ""}" cx="${x}" cy="${y}" r="${r}"/>`).join("");
  const summary = salesSummary(points);
  const label = `Sales chart. ${fmtCount(summary.count)} sales, ${fmtAmount(summary.volume)} ${shownCurrency("ETH")} in total, median ${fmtAmount(summary.median)} ${shownCurrency("ETH")}. The activity list holds each one.`;
  const markup = `<svg class="depth-svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(label)}">
${axes(f, { width, height, from, to, ...domain, timeZone })}
${drawn}
<circle class="mark-hover" r="${r + 4}" hidden/>
</svg>`;
  return { markup, marks, beyond: marks.filter((mark) => mark.out).length, domain };
}

/** The mark nearest a pointer, within reach. */
export function nearestMark(marks, px, py, reach = 30) {
  let best = null;
  let bestDistance = reach * reach;
  for (const mark of marks) {
    const distance = (mark.x - px) ** 2 + (mark.y - py) ** 2;
    if (distance <= bestDistance) {
      best = mark;
      bestDistance = distance;
    }
  }
  return best;
}

const clock = (seconds) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(seconds * 1000));

/** Tooltip for one sale: the price first, then how and where it sold. */
export function saleTip(point, now = Date.now() / 1000) {
  const item = point.item;
  const how = [activityNote(item), ACTIVITY_VENUES[item.venue] ?? item.venue].filter(Boolean).join(" · ");
  return `<b>${fmtEth(item.priceWei)} ${esc(shownCurrency(item.currency))}</b><span class="depth-tip-total">${esc(how)}</span><span class="depth-tip-total">#${esc(item.tokenId)} · ${esc(fmtAgo(item.timestamp, now))} ago · ${esc(clock(item.timestamp))}</span>${item.quantity > 1 ? `<span class="depth-tip-total">An equal share of one payment for ${fmtCount(item.quantity)} NFTs</span>` : ""}`;
}

// ---------------------------------------------------------------- floor

/**
 * The floor and best offer as steps across [from, to]: each value holds from
 * its record until the next. `before` is the record in force at `from`.
 * @param {{ before: any, points: any[] }} history
 */
export function floorSeries(history, from, to) {
  const records = [...(history.before ? [{ ...history.before, timestamp: from }] : []), ...(history.points ?? [])]
    .filter((record) => record.timestamp <= to)
    .sort((a, b) => a.timestamp - b.timestamp);
  const line = (wei, source) => records.map((record) => ({ t: Math.max(from, record.timestamp), eth: record[wei] === null ? null : toEth(record[wei]), wei: record[wei], source: record[source] }));
  return { floor: line("floorWei", "floorSource"), offer: line("bestOfferWei", "bestOfferSource") };
}

/** The value of a stepped line at a time. */
export function stepAt(line, t) {
  let found = null;
  for (const point of line) {
    if (point.t <= t) found = point;
    else break;
  }
  return found && found.eth !== null ? found : null;
}

/** A stepped path, broken wherever there was no value. */
function stepPath(line, f, to) {
  let path = "";
  let drawing = false;
  line.forEach((point, i) => {
    const until = f.x(i + 1 < line.length ? line[i + 1].t : to);
    if (point.eth === null) {
      drawing = false;
      return;
    }
    path += `${drawing ? "V" + round(f.y(point.eth)) : `M${round(f.x(point.t))},${round(f.y(point.eth))}`}H${round(until)}`;
    drawing = true;
  });
  return path;
}

/** @param {ReturnType<typeof floorSeries>} series @param {{ width: number, height?: number, from: number, to: number, timeZone?: string }} size */
export function floorChart(series, { width, height = 196, from, to, timeZone }) {
  const values = [...series.floor, ...series.offer].map((point) => point.eth).filter((eth) => eth !== null);
  if (values.length === 0 || width < 160) return { markup: "", geometry: null };
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  const pad = (hi - lo) * 0.12 || hi * 0.05 || 0.001;
  lo = Math.max(0, lo - pad);
  hi += pad;
  const f = frame({ width, height, from, to, lo, hi });
  const ends = [["floor", "Floor"], ["offer", "Best offer"]].map(([key, name]) => {
    const last = stepAt(series[key], to);
    return last ? { key, name, y: f.y(last.eth), point: last } : null;
  }).filter(Boolean);
  // The floor's label sits above its line and the offer's below, which is
  // also where the two are furthest apart.
  const labels = ends.map((end) => `<circle class="chart-end chart-end-${end.key}" cx="${round(f.right)}" cy="${round(end.y)}" r="4"/><text class="depth-label" x="${round(f.right - 8)}" y="${round(end.key === "floor" ? Math.max(MARGIN.top + 10, end.y - 8) : Math.min(f.base - 5, end.y + 16))}" text-anchor="end">${esc(end.name)} ${esc(fmtEth(end.point.wei))}</text>`).join("");
  const summary = `Floor chart. ${ends.map((end) => `${end.name} ${fmtEth(end.point.wei)} ${shownCurrency("ETH")}`).join(", ") || "No current values"}.`;
  const markup = `<svg class="depth-svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(summary)}">
${axes(f, { width, height, from, to, lo, hi, timeZone })}
<path class="chart-line chart-line-offer" d="${stepPath(series.offer, f, to)}"/>
<path class="chart-line chart-line-floor" d="${stepPath(series.floor, f, to)}"/>
${labels}
<g class="depth-hover" hidden><line class="depth-cross" y1="${MARGIN.top}" y2="${f.base}"/><circle class="depth-dot chart-end-floor" r="4.5"/><circle class="depth-dot chart-end-offer" r="4.5"/></g>
</svg>`;
  return { markup, geometry: { left: f.left, right: f.right, base: f.base, lo, hi, from, to, top: MARGIN.top } };
}

/** Tooltip for a moment on the floor chart: both values, the floor first. */
export function floorTip(series, t) {
  const floor = stepAt(series.floor, t);
  const offer = stepAt(series.offer, t);
  const row = (key, name, point) => point
    ? `<span class="depth-tip-total"><i class="chart-tip-key chart-key-${key}"></i><b>${fmtEth(point.wei)} ${shownCurrency("ETH")}</b> ${esc(name)}${point.source ? ` · ${esc(FLOOR_NAMES[point.source] ?? point.source)}` : ""}</span>`
    : `<span class="depth-tip-total"><i class="chart-tip-key chart-key-${key}"></i>No ${esc(name.toLowerCase())}</span>`;
  const spread = floor && offer && floor.eth > 0 ? `<span class="depth-tip-total">Spread ${(((floor.eth - offer.eth) / floor.eth) * 100).toFixed(1)}%</span>` : "";
  return `${esc(clock(t))}${row("floor", "Floor", floor)}${row("offer", "Best offer", offer)}${spread}`;
}

// ---------------------------------------------------------------- the panel

/**
 * Brings the panel to life: tabs, the time range, both charts, the activity
 * list and its filter, refreshed while the page is visible.
 * @param {HTMLElement} root the #insights element
 * @param {{ onSales?: (items: any[]) => void }} [options]
 */
export function insightsView(root, { onSales = () => {} } = {}) {
  const $ = (id) => root.querySelector(`#${id}`);
  const base = root.dataset.base;
  const where = { chainId: Number(root.dataset.chain), address: root.dataset.address, media: root.dataset.media === "1", tokens: root.dataset.tokens || null };
  // The list starts on whichever filter the page was sent with: sales, or everything where there are none.
  const startType = root.querySelector('[data-activity-type][aria-pressed="true"]')?.dataset.activityType ?? "sale";
  const state = { tab: root.querySelector('[data-tab][aria-selected="true"]')?.dataset.tab ?? "sales", range: "7d", type: startType, sales: [], salesLoaded: false, floor: null, floorRange: "", items: [], nextCursor: null, loadingMore: false };
  const getJson = async (url) => {
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error?.message ?? `Request failed (${response.status})`);
    return body;
  };
  const now = () => Math.floor(Date.now() / 1000);

  /** A chart host: a plot that redraws on resize, and a tooltip. */
  const host = (element, draw) => {
    const plot = document.createElement("div");
    plot.className = "chart-plot";
    plot.tabIndex = 0;
    const tip = document.createElement("div");
    tip.className = "depth-tip";
    tip.hidden = true;
    const extra = document.createElement("div");
    element.replaceChildren(plot, tip, extra);
    let width = 0;
    const redraw = () => {
      width = Math.floor(plot.clientWidth);
      tip.hidden = true;
      if (width > 0) draw({ plot, tip, extra, width });
    };
    new ResizeObserver(() => { if (Math.floor(plot.clientWidth) !== width) redraw(); }).observe(plot);
    const place = (px, py) => {
      tip.hidden = false;
      const flip = px + 16 + tip.offsetWidth > plot.clientWidth;
      tip.style.left = `${Math.max(0, flip ? px - 16 - tip.offsetWidth : px + 16)}px`;
      tip.style.top = `${Math.max(0, py - tip.offsetHeight / 2)}px`;
    };
    return { plot, tip, redraw, place };
  };

  // Sales: every mark answers to the pointer nearest it, and to the arrow keys.
  let marks = [];
  let focused = -1;
  const pointAt = (mark) => {
    const ring = sales.plot.querySelector(".mark-hover");
    if (!mark) {
      sales.tip.hidden = true;
      ring?.setAttribute("hidden", "");
      return;
    }
    ring?.removeAttribute("hidden");
    ring?.setAttribute("cx", String(mark.x));
    ring?.setAttribute("cy", String(mark.y));
    sales.tip.innerHTML = saleTip(mark.point);
    sales.place(mark.x, mark.y);
  };
  const sales = host($("sales-chart"), ({ plot, extra, width }) => {
    const to = now();
    const from = to - RANGES[state.range];
    const points = salesPoints(state.sales, from);
    const chart = salesChart(points, { width, from, to });
    marks = chart.marks;
    focused = -1;
    const summary = salesSummary(points);
    $("sales-summary").innerHTML = !state.salesLoaded ? "Reading sales…"
      : summary.count === 0 ? "No priced sales in this range."
        : `<span><b>${fmtCount(summary.count)}</b> ${summary.count === 1 ? "sale" : "sales"}</span><span><b>${fmtAmount(summary.volume)} ${shownCurrency("ETH")}</b> volume</span><span><b>${fmtAmount(summary.median)} ${shownCurrency("ETH")}</b> median</span>`;
    if (!chart.markup) {
      plot.innerHTML = state.salesLoaded ? `<p class="chart-empty">No sale with a price in ${shownCurrency("ETH")} or ${shownCurrency("WETH")} has been read in this range. Sales through Seaport, NFTX, Payment Processor and the Punks market are priced; anything else an NFT did is in the list as a transfer.</p>` : "";
      extra.innerHTML = "";
      return;
    }
    plot.innerHTML = chart.markup;
    plot.setAttribute("aria-label", "Sales chart. Use the left and right arrow keys to step through sales.");
    extra.innerHTML = `<ul class="chart-key" aria-label="Key"><li class="chart-key-buy">Listing bought, or bought from a pool</li><li class="chart-key-sell">Offer accepted, or sold into a pool</li></ul>${chart.beyond ? `<p class="chart-note">${fmtCount(chart.beyond)} ${chart.beyond === 1 ? "sale" : "sales"} beyond this scale ${chart.beyond === 1 ? "sits" : "sit"} at its edge, hollow. Point at one for its price.</p>` : ""}`;
  });
  sales.plot.addEventListener("pointermove", (event) => {
    const box = sales.plot.getBoundingClientRect();
    pointAt(nearestMark(marks, event.clientX - box.left, event.clientY - box.top));
  });
  sales.plot.addEventListener("pointerleave", () => pointAt(null));
  sales.plot.addEventListener("blur", () => pointAt(null));
  sales.plot.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight"].includes(event.key) || marks.length === 0) return;
    event.preventDefault();
    focused = focused < 0 ? marks.length - 1 : Math.min(marks.length - 1, Math.max(0, focused + (event.key === "ArrowRight" ? 1 : -1)));
    pointAt(marks[focused]);
  });

  // Floor: a crosshair that follows the pointer along the time axis.
  let floorSeriesNow = { floor: [], offer: [] };
  let geometry = null;
  const floorAt = (px) => {
    const hover = floor.plot.querySelector(".depth-hover");
    if (!geometry || px === null || px < geometry.left || px > geometry.right) {
      floor.tip.hidden = true;
      hover?.setAttribute("hidden", "");
      return;
    }
    const t = geometry.from + ((px - geometry.left) / (geometry.right - geometry.left)) * (geometry.to - geometry.from);
    const y = (eth) => geometry.base - ((eth - geometry.lo) / (geometry.hi - geometry.lo)) * (geometry.base - geometry.top);
    hover.removeAttribute("hidden");
    const cross = hover.querySelector(".depth-cross");
    cross.setAttribute("x1", String(px));
    cross.setAttribute("x2", String(px));
    const dots = hover.querySelectorAll(".depth-dot");
    [stepAt(floorSeriesNow.floor, t), stepAt(floorSeriesNow.offer, t)].forEach((point, i) => {
      dots[i].toggleAttribute("hidden", !point);
      if (point) {
        dots[i].setAttribute("cx", String(px));
        dots[i].setAttribute("cy", String(y(point.eth)));
      }
    });
    floor.tip.innerHTML = floorTip(floorSeriesNow, t);
    floor.place(px, geometry.top + 24);
  };
  const floor = host($("floor-chart"), ({ plot, extra, width }) => {
    const history = state.floor;
    const to = now();
    const from = to - RANGES[state.range];
    floorSeriesNow = history ? floorSeries(history, from, to) : { floor: [], offer: [] };
    const chart = floorChart(floorSeriesNow, { width, from, to });
    geometry = chart.geometry;
    const since = history?.recordingSince ? new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" }).format(new Date(history.recordingSince * 1000)) : null;
    const why = "A listing is signed off chain, so a floor from before a book began recording it cannot be read back.";
    $("floor-summary").textContent = !history ? "Reading the floor's history…" : since ? `Recorded by this book since ${since}.` : "This book has not recorded a floor yet.";
    if (!chart.markup) {
      plot.innerHTML = history ? `<p class="chart-empty">${since ? "Nothing was for sale, and there was no offer, in this range." : "The floor and the best collection offer are recorded each time this book syncs, from its first sync on this version."} ${why}</p>` : "";
      extra.innerHTML = "";
      return;
    }
    plot.innerHTML = chart.markup;
    plot.setAttribute("aria-label", "Floor chart. Use the left and right arrow keys to move along it.");
    extra.innerHTML = `<ul class="chart-key" aria-label="Key"><li class="chart-key-floor">Floor: the cheapest NFT, what you pay</li><li class="chart-key-offer">Best offer: collection-wide, what you receive</li></ul><p class="chart-note">After venue fees, before gas. ${why}</p>`;
  });
  floor.plot.addEventListener("pointermove", (event) => floorAt(event.clientX - floor.plot.getBoundingClientRect().left));
  floor.plot.addEventListener("pointerleave", () => floorAt(null));
  floor.plot.addEventListener("blur", () => floorAt(null));
  let floorKey = null;
  floor.plot.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight"].includes(event.key) || !geometry) return;
    event.preventDefault();
    const step = (geometry.right - geometry.left) / 40;
    floorKey = Math.min(geometry.right, Math.max(geometry.left, (floorKey ?? geometry.right) + (event.key === "ArrowRight" ? step : -step)));
    floorAt(floorKey);
  });

  // ---- reading
  const drawLatestSale = () => {
    const to = now();
    const latest = salesPoints(state.sales, to - RANGES[state.range]).at(-1)?.item;
    const ticker = root.querySelector("[data-latest-sale]");
    if (!ticker) return;
    const age = latest ? fmtAgo(latest.timestamp, to) : "";
    ticker.textContent = latest
      ? `Latest sale in range · #${latest.tokenId} · ${fmtEth(latest.priceWei)} ${shownCurrency(latest.currency)} · ${age === "now" ? "just now" : `${age} ago`}`
      : "";
  };
  const loadSales = async () => {
    try {
      const body = await getJson(`${base}/activity?type=sale&limit=1000&since=${now() - SALES_KEPT}`);
      if (!Array.isArray(body.data)) return;
      state.sales = body.data;
      state.salesLoaded = true;
      drawLatestSale();
      sales.redraw();
      onSales(state.sales);
    } catch {
      // The last sales stay drawn; the next round tries again.
    }
  };
  const loadFloor = async () => {
    try {
      const range = state.range;
      const body = await getJson(`${base}/floor-history?range=${range}`);
      if (range !== state.range || !Array.isArray(body.points)) return;
      state.floor = body;
      state.floorRange = range;
      floor.redraw();
    } catch {
      // As above.
    }
  };
  const rows = $("activity-rows");
  const scroll = $("activity-scroll");
  const emptyText = () => (state.type === "sale" ? "No sales have been read yet." : state.type === "mint" ? "No mints have been read yet." : state.type ? "No transfers have been read yet." : "Nothing has been read here yet.");
  const drawActivity = () => { rows.innerHTML = activityRows(state.items, where, { empty: emptyText() }); };
  const loadActivity = async ({ fresh = false } = {}) => {
    // Someone reading further down keeps their place; the list refreshes once they return to the top.
    if (!fresh && scroll.scrollTop > 8) return;
    const type = state.type;
    if (fresh) scroll.setAttribute("aria-busy", "true");
    try {
      const body = await getJson(`${base}/activity?limit=50${type ? `&type=${encodeURIComponent(type)}` : ""}`);
      if (type !== state.type || !Array.isArray(body.data)) return;
      state.items = body.data;
      state.nextCursor = body.nextCursor;
      drawActivity();
      $("activity-status").textContent = activityStatus(body.index);
      if (fresh) scroll.scrollTop = 0;
    } catch {
      // The rows already shown stay.
    } finally {
      if (type === state.type) scroll.removeAttribute("aria-busy");
    }
  };
  scroll.addEventListener("scroll", async () => {
    if (state.loadingMore || !state.nextCursor || scroll.scrollTop + scroll.clientHeight < scroll.scrollHeight - 120) return;
    state.loadingMore = true;
    const type = state.type;
    try {
      const body = await getJson(`${base}/activity?limit=50&cursor=${encodeURIComponent(state.nextCursor)}${type ? `&type=${encodeURIComponent(type)}` : ""}`);
      if (type === state.type && Array.isArray(body.data)) {
        state.items = [...state.items, ...body.data];
        state.nextCursor = body.nextCursor;
        rows.insertAdjacentHTML("beforeend", activityRows(body.data, where));
      }
    } catch {
      // Scrolling again retries.
    } finally {
      state.loadingMore = false;
    }
  }, { passive: true });

  // ---- controls
  const tabs = [...root.querySelectorAll("[data-tab]")];
  const showTab = (name, focus = false) => {
    state.tab = name;
    for (const tab of tabs) {
      const on = tab.dataset.tab === name;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      $(`panel-${tab.dataset.tab}`).hidden = !on;
      if (on && focus) tab.focus();
    }
    // The depth chart is the book as it stands now: a time range does not apply to it.
    $("insights-ranges").hidden = name === "depth" || name === "activity";
    if (name === "sales") sales.redraw();
    if (name === "floor") {
      if (state.floorRange !== state.range) void loadFloor();
      floor.redraw();
    }
  };
  for (const tab of tabs) {
    tab.addEventListener("click", () => showTab(tab.dataset.tab));
    tab.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
      event.preventDefault();
      const next = tabs[(tabs.indexOf(tab) + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
      showTab(next.dataset.tab, true);
    });
  }
  $("insights-ranges").addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest("[data-range]") : null;
    if (!button || !(button.dataset.range in RANGES)) return;
    state.range = button.dataset.range;
    drawLatestSale();
    for (const other of root.querySelectorAll("[data-range]")) other.setAttribute("aria-pressed", String(other === button));
    sales.redraw();
    if (state.tab === "floor") void loadFloor();
  });
  $("activity-types").addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest("[data-activity-type]") : null;
    if (!button) return;
    state.type = button.dataset.activityType;
    for (const other of root.querySelectorAll("[data-activity-type]")) other.setAttribute("aria-pressed", String(other === button));
    void loadActivity({ fresh: true });
  });

  void loadSales();
  void loadActivity();
  let turn = 0;
  setInterval(() => {
    if (document.hidden) return;
    turn += 1;
    void loadActivity();
    if (turn % 2 === 0) void loadSales();
    if (turn % 10 === 0 && state.tab === "floor") void loadFloor();
  }, 30_000);
  return { showTab };
}
