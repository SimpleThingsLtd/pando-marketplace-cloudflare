// Owner, venue, trait and text filters for a collection's items.
//
// Shared by the Worker (the /items API) and the browser (the collection
// page), so a filter means the same thing in both. Pure functions only; this
// file imports nothing, so the Worker can bundle it and the browser can load
// it beside render.js.
//
// An item is a listing ({ source, tokenId }) or an NFT held by an NFTX pool
// ({ source: "nftx", poolId, version, tokenId }). A random-redeem entry has a
// poolId and no tokenId. Traits are [type, value] pairs; `undefined` means the
// token's traits have not been read yet, which is not the same as having none.

/** Venues in the order filter chips show them. */
import { ownVenueName } from "./site-voice.js";

export const VENUES = ["opensea", "nftx-v2", "nftx-v4", "nftx-v4-listings", "punks", "native"];

export const VENUE_NAMES = {
  opensea: "OpenSea",
  "nftx-v2": "NFTX V2",
  "nftx-v4": "NFTX V4",
  "nftx-v4-listings": "NFTX V4 listings",
  punks: "Punks market",
  // Pando on Pando, the marketplace's own on an operator's site (site-voice.js).
  get native() { return ownVenueName(); },
};

const MAX_QUERY = 100;
const MAX_TRAIT_FILTERS = 50;

/** @param {{ source?: string, poolId?: string | null, version?: string | null, tokenId?: string | null }} item */
export function venueOf(item) {
  if (item.source === "nftx-listing") return "nftx-v4-listings";
  if (item.poolId) return item.version === "v4" || item.poolId === "v4" ? "nftx-v4" : "nftx-v2";
  return String(item.source ?? "");
}

/**
 * `like` is a token ID: the list is then ordered by how closely each NFT's
 * traits match that token's, closest first, and NFTs sharing none are left out.
 * @typedef {{ venues: string[], traits: Record<string, string[]>, q: string, like: string, owner: string }} ItemFilter
 * @typedef {[string, string][]} TraitPairs
 */

/** An empty filter matches everything. */
export function emptyFilter() {
  return { venues: [], traits: {}, q: "", like: "", owner: "" };
}

/** True when any part of the filter narrows or reorders the list. */
export function isFiltered(filter) {
  return Boolean(filter.owner) || filter.venues.length > 0 || filter.q.trim() !== "" || Boolean(filter.like) || Object.values(filter.traits).some((values) => values.length > 0);
}

/** True when the filter needs traits (so a random redeem cannot satisfy it). */
export function needsTraits(filter) {
  return filter.q.trim() !== "" || Boolean(filter.like) || Object.values(filter.traits).some((values) => values.length > 0);
}

/**
 * Reads `venue=opensea,nftx-v2`, repeated `trait=Type:Value` and `q=` from
 * URL parameters. Unknown venues are dropped. The first colon separates a
 * trait's type from its value.
 * @param {URLSearchParams} params
 * @returns {ItemFilter}
 */
export function filterFromParams(params, operator = false) {
  const filter = emptyFilter();
  const venues = new Set();
  for (const raw of params.getAll("venue")) {
    for (const venue of raw.split(",")) if (VENUES.includes(venue.trim())) venues.add(venue.trim());
  }
  filter.venues = [...venues];
  const traits = new Map();
  let count = 0;
  for (const raw of params.getAll("trait")) {
    const at = raw.indexOf(":");
    if (at <= 0 || at === raw.length - 1 || count >= MAX_TRAIT_FILTERS) continue;
    const type = raw.slice(0, at);
    const value = raw.slice(at + 1);
    const values = traits.get(type) ?? [];
    traits.set(type, values);
    if (!values.includes(value)) {
      values.push(value);
      count += 1;
    }
  }
  filter.traits = Object.fromEntries(traits);
  filter.owner = ownerAddress(params.get("owner"));
  filter.q = String(params.get("q") ?? "").slice(0, MAX_QUERY);
  if (operator) filter.q = operatorTokenQuery(filter.q);
  const like = String(params.get("like") ?? "").replace(/^#/, "");
  filter.like = /^\d{1,78}$/.test(like) ? BigInt(like).toString() : "";
  return filter;
}

/** @param {ItemFilter} filter @returns {URLSearchParams} */
export function filterToParams(filter) {
  const params = new URLSearchParams();
  if (filter.venues.length) params.set("venue", filter.venues.join(","));
  for (const [type, values] of Object.entries(filter.traits)) for (const value of values) params.append("trait", `${type}:${value}`);
  const q = filter.q.slice(0, MAX_QUERY).trim();
  if (q) params.set("q", q);
  if (filter.owner) params.set("owner", filter.owner);
  if (filter.like) params.set("like", filter.like);
  return params;
}

/** @param {string | null | undefined} value */
export function ownerAddress(value) {
  return value && /^0x[0-9a-fA-F]{40}$/.test(value) && !/^0x0{40}$/.test(value) ? value.toLowerCase() : "";
}

/** @param {string} q */
export const searchWords = (q) => q.toLowerCase().replace(/#/g, " ").split(/\s+/).filter(Boolean);

/** Digits supplied alone or after a hash, with leading zeroes preserved. @param {string} q */
export const numericQuery = (q) => /^#?(\d+)$/.exec(q.trim())?.[1] ?? null;

/** @param {string} digits */
export const isCanonicalTokenId = (digits) => /^(0|[1-9]\d{0,77})$/.test(digits) && BigInt(digits) < (1n << 256n);

/** An explicit token lookup can include leading zeroes without changing the ID. @param {string} query */
export function operatorTokenQuery(query) {
  const digits = /^#(\d+)$/.exec(query.trim())?.[1];
  if (digits === undefined) return query;
  const id = digits.replace(/^0+(?=\d)/, "");
  return isCanonicalTokenId(id) ? "#" + id : query;
}

/** @typedef {(item: {tokenId?: string | null}, traits: TraitPairs | undefined, name?: string | null) => boolean} ItemQueryMatcher */

/** Prefer a real token ID in this inventory, then fall back to exact trait values. @param {string} q @param {(id: string) => boolean} hasTokenId @returns {ItemQueryMatcher} */
export function itemQueryMatcher(q, hasTokenId) {
  const digits = numericQuery(q);
  if (digits !== null) {
    if (isCanonicalTokenId(digits) && hasTokenId(digits)) return (item) => item.tokenId === digits;
    return (_item, traits) => traits?.some(([, value]) => value === digits) ?? false;
  }
  const wanted = searchWords(q);
  if (wanted.length === 0) return () => true;
  return (item, traits, name) => {
    const text = [...(traits ?? []).map(([type, value]) => `${type} ${value}`), name ?? ""].join("\n").toLowerCase();
    return wanted.every((word) => (/^\d+$/.test(word) && String(item.tokenId) === word) || text.includes(word));
  };
}

/**
 * Whether one item passes the filter. `skip` leaves out one part, which is
 * how facet counts show what choosing another value would give:
 * "venue", "q", or "trait:<type>".
 * Within a trait type the chosen values are alternatives; across types each
 * must hold. An item whose traits are unknown fails any trait condition.
 * @param {any} item @param {TraitPairs | undefined} traits @param {ItemFilter} filter @param {string} [skip] @param {string | null} [name] @param {ItemQueryMatcher} [matchesQuery]
 */
export function itemMatches(item, traits, filter, skip = "", name = null, matchesQuery) {
  if (skip !== "venue" && filter.venues.length > 0 && !filter.venues.includes(venueOf(item))) return false;
  for (const [type, values] of Object.entries(filter.traits)) {
    if (values.length === 0 || skip === `trait:${type}`) continue;
    if (!traits || !traits.some(([t, v]) => t === type && values.includes(v))) return false;
  }
  if (skip !== "q" && filter.q.trim() &&
    !(matchesQuery ?? itemQueryMatcher(filter.q, (id) => item.tokenId === id))(item, traits, name)) return false;
  return true;
}

/**
 * Counts for the filter controls, each computed with every other condition
 * applied: how many items each venue and each trait value would show.
 * @param {any[]} items
 * @param {(item: any) => TraitPairs | undefined} traitsOf
 * @param {ItemFilter} filter
 * @param {ItemQueryMatcher} [matchesQuery]
 * @returns {{ venues: Record<string, number>, traits: Record<string, Record<string, number>>, unknown: number }}
 */
export function facetCounts(items, traitsOf, filter, matchesQuery = itemQueryMatcher(filter.q, (id) => items.some((item) => item.tokenId === id))) {
  /** @type {Record<string, number>} */
  const venues = {};
  /** @type {Record<string, Record<string, number>>} */
  const traits = {};
  let unknown = 0;
  for (const item of items) {
    const pairs = traitsOf(item);
    if (itemMatches(item, pairs, filter, "venue", null, matchesQuery)) {
      const venue = venueOf(item);
      venues[venue] = (venues[venue] ?? 0) + 1;
    }
    if (!pairs) {
      // A random redeem is not a token; it never has traits to read.
      if (item.tokenId !== null && item.tokenId !== undefined) unknown += 1;
      continue;
    }
    const types = new Set(pairs.map(([type]) => type));
    for (const type of types) {
      if (!itemMatches(item, pairs, filter, `trait:${type}`, null, matchesQuery)) continue;
      const counts = traits[type] ?? (traits[type] = {});
      for (const [t, value] of pairs) if (t === type) counts[value] = (counts[value] ?? 0) + 1;
    }
  }
  return { venues, traits, unknown };
}

/** Count venue rows separately from the NFTs they cover in the operator's loaded collection pages.
 * @param {any[]} items
 * @param {any[]} matched
 * @param {ItemFilter} filter
 * @param {(item: any) => TraitPairs | undefined} traitsOf
 */
export function loadedFilterCounts(items, matched, filter, traitsOf) {
  const loadedIds = new Set(items.map(item => item.tokenId));
  const matchedIds = new Set(matched.map(item => item.tokenId));
  const unread = new Set();
  if (needsTraits(filter)) {
    const digits = numericQuery(filter.q);
    const exact = digits !== null && isCanonicalTokenId(digits) && loadedIds.has(digits) ? digits : null;
    for (const item of items) {
      const id = item.tokenId;
      if (matchedIds.has(id) || id === filter.like || (exact !== null && id !== exact)) continue;
      if (filter.venues.length && !filter.venues.includes(venueOf(item))) continue;
      if (traitsOf(item) === undefined) unread.add(id);
    }
  }
  return { matched: matched.length, total: items.length, matchedNfts: matchedIds.size, loadedNfts: loadedIds.size, unknown: unread.size };
}

/**
 * Trait types and values for display: types alphabetically, values by count
 * then name. Chosen values stay listed even when no item now has them, so
 * they can be cleared.
 * @param {Record<string, Record<string, number>>} counts @param {ItemFilter} filter
 * @returns {{ type: string, values: { value: string, count: number, chosen: boolean }[] }[]}
 */
export function traitGroups(counts, filter) {
  const types = new Set([...Object.keys(counts), ...Object.keys(filter.traits).filter((type) => filter.traits[type].length)]);
  return [...types].sort((a, b) => a.localeCompare(b)).map((type) => {
    const known = counts[type] ?? {};
    const chosen = new Set(Object.hasOwn(filter.traits, type) ? filter.traits[type] : []);
    const values = new Set([...Object.keys(known), ...chosen]);
    return {
      type,
      values: [...values]
        .map((value) => ({ value, count: known[value] ?? 0, chosen: chosen.has(value) }))
        .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value, undefined, { numeric: true })),
    };
  });
}

/** Adds or removes one trait value. Returns a new filter. @param {ItemFilter} filter */
export function toggleTrait(filter, type, value) {
  const values = new Set(Object.hasOwn(filter.traits, type) ? filter.traits[type] : []);
  if (values.has(value)) values.delete(value);
  else values.add(value);
  const traits = { ...filter.traits, [type]: [...values] };
  if (traits[type].length === 0) delete traits[type];
  return { ...filter, traits };
}

/** Shows one venue, or every venue when `venue` is empty. @param {ItemFilter} filter */
export function chooseVenue(filter, venue) {
  return { ...filter, venues: venue ? [venue] : [] };
}

// ---------------------------------------------------------------- likeness

const pairKey = (type, value) => `${type}\u0000${value}`;

/**
 * How much sharing each trait value says, from how many NFTs have it: a value
 * most NFTs share (such as "Neckwear: None") counts for little, a rare one for
 * a lot. `lists` holds each NFT's pairs; unread NFTs (undefined) are skipped.
 * @param {Iterable<TraitPairs | undefined>} lists
 * @returns {Map<string, number>}
 */
export function traitWeights(lists) {
  const counts = new Map();
  let n = 0;
  for (const pairs of lists) {
    if (!pairs) continue;
    n += 1;
    for (const key of new Set(pairs.map(([type, value]) => pairKey(type, value)))) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const weights = new Map();
  for (const [key, count] of counts) weights.set(key, Math.log(1 + n / count));
  return weights;
}

/** A value that says a trait is missing ("None", "Nothing", BGAN's "NUTTIN'"), not that it is shared. */
export function isAbsent(value) {
  return /^\s*(none|nothing|nuttin'?|n\/a|null|empty|blank|no\s+\S+|-+)\s*$/i.test(String(value));
}

/**
 * How closely `candidate` matches `target`. `matched` counts the target's trait
 * values the candidate also has, out of `of`; `score` (0 to 1) weighs each by
 * its rarity, so it separates NFTs that share as many. Values that only say a
 * trait is missing ("None") are left out, unless the target has nothing else.
 * Null when either NFT's traits are unread.
 * @param {TraitPairs | undefined} target @param {TraitPairs | undefined} candidate @param {Map<string, number>} weights
 * @returns {{ score: number, matched: number, of: number } | null}
 */
export function likeness(target, candidate, weights) {
  if (!target || target.length === 0 || !candidate) return null;
  const present = target.filter(([, value]) => !isAbsent(value));
  const compared = present.length > 0 ? present : target;
  const have = new Set(candidate.map(([type, value]) => pairKey(type, value)));
  const seen = new Set();
  let total = 0;
  let shared = 0;
  let matched = 0;
  for (const [type, value] of compared) {
    const key = pairKey(type, value);
    if (seen.has(key)) continue;
    seen.add(key);
    const weight = weights.get(key) ?? Math.log(2);
    total += weight;
    if (have.has(key)) {
      shared += weight;
      matched += 1;
    }
  }
  return total > 0 ? { score: shared / total, matched, of: seen.size } : null;
}

/**
 * Most traits shared first, then rarer shared traits; equally close NFTs keep
 * the order they came in (cheapest first, when sorted by price beforehand).
 * @param {{ score: number, matched: number }} a @param {{ score: number, matched: number }} b
 */
export function byLikeness(a, b) {
  return b.matched - a.matched || b.score - a.score;
}
