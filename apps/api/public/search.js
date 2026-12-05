// Search reads the registry and catalogue. Actions reuse controls already on the page.
import { shownCurrency } from "./chains.js";
import { usesOrderBooks } from "./chains.js";
import { isCanonicalTokenId, numericQuery, operatorTokenQuery } from "./filter.js";

const { cartLevel, fmtEth, poolName, searchDialog, searchGroup, SOURCE_NAMES } = await import(
  `./render.js${new URL(import.meta.url).search}`
);

export function score(name, query) {
  const text = name.toLowerCase();
  const q = query.trim().toLowerCase();
  if (text === q) return 0;
  if (text.startsWith(q)) return 1;
  if (text.split(/\s+/).some(word => word.startsWith(q))) return 2;
  return text.includes(q) ? 3 : -1;
}

export function ranked(rows, query, limit) {
  return rows.map(row => ({
    row, rank: score(row.name, query), alias: score(row.keys ?? "", query),
  })).filter(hit => hit.rank >= 0 || hit.alias >= 0)
    .sort((a, b) => (a.rank < 0 ? 4 + a.alias : a.rank) - (b.rank < 0 ? 4 + b.alias : b.rank))
    .slice(0, limit).map(hit => hit.row);
}

export function editableField(target) {
  const field = target.closest?.("input, textarea, select, [role=textbox]");
  return target.isContentEditable || (field && !(field.tagName === "INPUT" &&
    ["button", "checkbox", "radio", "range", "submit"].includes(field.type)));
}

export function collectionActions(root) {
  const actions = [];
  for (const [name, selectors, icon, keys] of [
    ["Make an offer", ["[data-make-collection-offer]", "[data-search-offer]"], "+", "bid WETH"],
    ["Buy cheapest", ["[data-buy-cheapest]"], "↓", "cart floor"],
    ["List or sell yours", ['[data-trade="sell"][data-has-holdings]'], "↑", "owned holdings"],
  ]) {
    const target = selectors.map(selector => root.querySelector(selector)).find(Boolean);
    if (target && !target.hidden && !target.disabled) actions.push({ name, icon, keys, run: () => target.click() });
  }
  return actions;
}

export function traitUrl(href, catalogue, type, value) {
  const url = new URL(href);
  url.searchParams.delete("cursor");
  if (catalogue) {
    url.searchParams.set("traitType", type);
    url.searchParams.set("traitValue", value);
  } else url.searchParams.append("trait", type + ":" + value);
  return url;
}

export function savedSearches(key) {
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (Array.isArray(saved)) return saved.filter(q => typeof q === "string" && q.length <= 80).slice(0, 5);
  } catch { /* Storage is optional. */ }
  return [];
}

export function tokenFilterUrl(href, id) {
  const url = new URL(href);
  url.searchParams.delete("cursor");
  url.searchParams.delete("like");
  url.searchParams.set("q", "#" + id);
  return url;
}

export function mount() {
  // Pando names itself in the dialog; an operator's site does not.
  document.body.insertAdjacentHTML("beforeend", document.body.dataset.operatorMarket === undefined ? searchDialog.replace('aria-label="Search"', 'aria-label="Search Pando"') : searchDialog);
  const dialog = document.querySelector(".palette");
  const input = dialog.querySelector("input");
  const list = dialog.querySelector("[role=listbox]");
  const status = dialog.querySelector("[role=status]");
  const boot = JSON.parse(document.getElementById("boot")?.textContent || "null");
  const collection = ["catalogue", "collection"].includes(document.body.dataset.page) && boot;
  const base = collection && `/v1/collections/${boot.chainId}/${boot.address}`;
  const key = "pando:recent-searches";
  let recent = savedSearches(key);
  let opener, timer, controller, rows = [], active = -1, facetRequest;
  const navigate = url => () => location.assign(url);
  function applyFilter(url) {
    if (!boot.catalogue && !window.dispatchEvent(new CustomEvent("hub:search-filter", { detail: url.search, cancelable: true }))) return;
    location.assign(url);
  }
  function actions() {
    const result = collection ? collectionActions(document) : [];
    function control(name, selector, icon, keys) {
      const target = document.querySelector(selector);
      if (target && !target.disabled) result.push({ name, keys, icon, run: () => target.click() });
    }
    control("Go to Portfolio", ".wallet-actions a[href^='/w/']", "◇", "my NFTs wallet");
    control("Toggle theme", "[data-theme-toggle]", "◐", "light dark");
    return result;
  }

  function highlight(index, scroll = false) {
    const previous = list.querySelector('[aria-selected="true"]');
    previous?.setAttribute("aria-selected", "false");
    active = rows.length ? (index + rows.length) % rows.length : -1;
    const next = list.querySelector(`[data-index="${active}"]`);
    if (!next) return input.removeAttribute("aria-activedescendant");
    next.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", next.id);
    if (scroll) next.scrollIntoView({ block: "nearest" });
  }
  function draw(groups, message = "") {
    rows = [];
    list.innerHTML = groups.map(([name, items]) => {
      const html = searchGroup(name, items, rows.length);
      rows.push(...items);
      return html;
    }).join("");
    status.textContent = message || (rows.length ? "" : "No results");
    input.setAttribute("aria-expanded", String(rows.length > 0));
    highlight(0);
  }
  async function read(url, signal) {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error("Search unavailable");
    return response.json();
  }
  function nft(tokenId, item, level = item && cartLevel(item)) {
    const venue = level && (level.version ? poolName(level.version) : SOURCE_NAMES[level.source] ?? level.source);
    return {
      name: "Filter by #" + tokenId, sub: item?.name || item?.traits?.slice(0, 2).map(trait => trait.value).join(" · "),
      image: boot.media && item && `/img/${boot.chainId}/${boot.address}/${tokenId}`, icon: "#",
      detail: !level ? "" : level.takerWei == null ? `No current price · ${venue}` : `${fmtEth(level.takerWei)} ${shownCurrency(level.currency)} · ${venue}${level.poolId ? " est." : ""}`,
      run: () => applyFilter(tokenFilterUrl(location.href, tokenId)),
    };
  }
  function update() {
    clearTimeout(timer);
    controller?.abort();
    const q = input.value.trim();
    const commands = ranked(actions(), q, 8);
    if (!q) {
      const searches = recent.map(name => ({ name, icon: "↶", fill: true }));
      if (searches.length) searches.push({ name: "Clear", clear: true });
      return draw([["Recent", searches], ["Actions", commands]]);
    }
    draw([], "Searching…");
    controller = new AbortController();
    const { signal } = controller;
    timer = setTimeout(async () => {
      const token = numericQuery(boot?.operatorFee ? operatorTokenQuery(q) : q);
      const digits = token ?? "";
      const numeric = isCanonicalTokenId(digits);
      const params = new URLSearchParams({ q, limit: "100" });
      const hasCatalogue = base && boot.media && usesOrderBooks(boot.chainId);
      if (base && !facetRequest) {
        facetRequest = read(base + (hasCatalogue ? "/tokens" : "/items") + "?limit=1").then(result =>
          hasCatalogue ? result.facets : Object.entries(result.facets.traits).flatMap(([type, values]) =>
            Object.entries(values).map(([value, n]) => ({ type, value, n })))
        ).catch(error => { facetRequest = undefined; throw error; });
      }
      const [registry, facetResult, catalogue, market] = await Promise.allSettled([
        read("/v1/collections?" + params, signal), facetRequest,
        hasCatalogue && numeric ? read(base + "/tokens?limit=6&facets=0&idPrefix=" + digits, signal) : null,
        base && numeric ? read(base + "/items?limit=100&q=" + digits, signal) : null,
      ]);
      if (signal.aborted) return;
      const facets = facetResult.value;
      const book = catalogue.value;
      const tokens = numeric && collection ? (book?.data ?? []).map(item => nft(item.tokenId, item)) : [];
      const exactIndex = book?.data.findIndex(item => item.tokenId === digits) ?? -1;
      const exact = book?.data[exactIndex];
      const listing = market.value?.data.find(item => item.tokenId === digits);
      if (listing && (!exact || !cartLevel(exact))) {
        const version = listing.poolId ? (listing.poolId === "v4" ? "v4" : "v2") : undefined;
        const row = nft(digits, exact ?? listing, { ...listing, version });
        if (exact) tokens[exactIndex] = row;
        else tokens.unshift(row);
      }
      const exactTraits = token !== null && tokens.length === 0 ? (facets ?? []).filter(({ value }) => value === digits) : [];
      if (!exact && !listing && exactTraits.length === 0 && hasCatalogue && numeric && Number.isSafeInteger(boot.totalSupply) &&
          BigInt(digits) >= 1n && BigInt(digits) <= BigInt(boot.totalSupply)) {
        tokens.unshift(nft(digits, null));
      }
      const traits = (token === null ? facets ?? [] : exactTraits).map(({ type, value, n }) => ({
        name: value, sub: type, keys: type + " " + value, detail: n.toLocaleString() + " for trait", icon: "◇",
        run() {
          const url = traitUrl(location.href, boot.catalogue, type, value);
          if (token !== null && numericQuery(url.searchParams.get("q") ?? "") !== null) url.searchParams.delete("q");
          applyFilter(url);
        },
      }));
      const collections = (registry.value?.data ?? []).filter(c => c.slug !== collection?.slug).map(c => ({
        name: c.name, keys: c.slug, image: c.image && "/img/" + c.chainId + "/" + c.address, icon: "◇",
        detail: c.floor ? `Floor ${fmtEth(c.floor.takerWei)} ${shownCurrency(c.floor.currency)}` : "Floor unavailable",
        run: navigate("/c/" + encodeURIComponent(c.slug)),
      }));
      draw([["NFTs in this collection", tokens], ["Trait values", token === null ? ranked(traits, q, 6) : traits.slice(0, 6)],
        ["Collections", ranked(collections, q, 5)], ["Actions", commands]],
        [registry, facetResult, catalogue, market].some(r => r.status === "rejected") ? "Some results are unavailable." : "");
    }, 120);
  }
  function choose(index) {
    const row = rows[index];
    if (!row) return;
    if (row.clear) {
      recent = [];
      try { localStorage.removeItem(key); } catch { /* This tab keeps its searches. */ }
      input.focus();
      update();
      return;
    }
    if (row.fill) { input.value = row.name; input.focus(); update(); return; }
    const q = input.value.trim();
    if (q) {
      recent = [q, ...recent.filter(r => r.toLowerCase() !== q.toLowerCase())].slice(0, 5);
      try { localStorage.setItem(key, JSON.stringify(recent)); } catch { /* This tab keeps its searches. */ }
    }
    close();
    row.run();
  }
  function open(seed = "", trigger = document.activeElement) {
    if (!dialog.open) {
      opener = trigger;
      dialog.showModal();
      input.value = seed;
      update();
    }
    input.focus();
  }
  function close() {
    controller?.abort();
    clearTimeout(timer);
    dialog.close();
    opener?.focus?.({ preventScroll: true });
  }
  document.addEventListener("click", event => {
    const trigger = event.target.closest("[data-search-open]");
    if (trigger && !editableField(event.target)) { event.preventDefault(); open("", trigger); }
  });
  document.addEventListener("keydown", event => {
    if (event.isComposing || event.defaultPrevented) return;
    const trigger = event.target.closest("[data-search-open]");
    const editable = editableField(event.target);
    const key = event.key.toLowerCase();
    const chord = !event.shiftKey && !event.altKey && (event.metaKey || event.ctrlKey) && key === "k";
    const plain = !event.ctrlKey && !event.metaKey && !event.altKey;
    const plainShortcut = plain && !editable && (key === "/" || (key === "k" && !event.shiftKey));
    const modalOpen = !dialog.open && (chord || (plain && !editable)) && document.querySelector('dialog[open], [aria-modal="true"]');
    if (modalOpen) {
      if (chord || plainShortcut) event.preventDefault();
      return;
    }
    if (chord) {
      event.preventDefault();
      if (dialog.open) close(); else open();
    }
    else if (dialog.open && event.key === "Tab") {
      event.preventDefault();
      (document.activeElement === input ? dialog.querySelector(".palette-top button") : input).focus();
    }
    else if (dialog.open && event.target === input) {
      if (event.key === "Enter") { event.preventDefault(); choose(active); }
      if (["ArrowDown", "ArrowUp"].includes(event.key)) {
        event.preventDefault(); highlight(active + (event.key === "ArrowDown" ? 1 : -1), true);
      }
    } else if (dialog.open || editable || !plain) return;
    else if (key === "k" && event.shiftKey) return;
    else if (trigger && (event.key === "Enter" || event.key.length === 1)) {
      event.preventDefault(); open(["Enter", " ", "/"].includes(event.key) ? "" : event.key, trigger);
    } else if (plainShortcut) {
      event.preventDefault(); open();
    }
  });
  dialog.addEventListener("cancel", event => { event.preventDefault(); close(); });
  dialog.addEventListener("click", event => {
    if (event.target === dialog) {
      const rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX >= rect.right || event.clientY < rect.top || event.clientY >= rect.bottom) close();
    }
    if (event.target.closest(".palette-top button")) close();
    const option = event.target.closest("[data-index]");
    if (option) choose(Number(option.dataset.index));
  });
  list.addEventListener("pointermove", event => {
    const option = event.target.closest("[data-index]");
    if (option && Number(option.dataset.index) !== active) highlight(Number(option.dataset.index));
  });
  list.addEventListener("error", event => {
    if (event.target instanceof HTMLImageElement) event.target.replaceWith("◇");
  }, true);
  input.addEventListener("input", update);
}
if (typeof document !== "undefined") mount();
