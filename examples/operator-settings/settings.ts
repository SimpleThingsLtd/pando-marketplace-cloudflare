// One settings object for an operator's marketplace. The builder writes it, the
// settings code carries it, /setup on the operator's own site checks and stores it,
// and both hosts read it back. Every check on a setting lives here.
//
// Secrets (OpenSea key, RPC addresses, database address, admin token) are never
// settings. They stay in the operator's hosting dashboard.
import { isAddress, keccak256, stringToBytes } from "viem";
import { feeBpsPattern, thinkers, validFeeRecipient } from "../operator-ink/config.ts";
import { maxOperatorReviews, namedTestCollections, OPENSEA_SLUG, reviewedCollections } from "../operator-data/collections.ts";
import { chainOf, SEPOLIA } from "../../apps/api/public/chains.js";

export const SETTINGS_VERSION = 1;
export const CHAINS = [1, 57073, 11155111] as const;
/** "native" is listings and offers made on the operator's own site. */
export const VENUES = ["opensea", "nftx-v2", "nftx-v4", "native"] as const;
export const THEMES = ["light", "dark"] as const;
export const DESIGNS = ["trader", "gallery"] as const;
export const DEFAULT_DESIGN = "trader";
export const MAX_COLLECTIONS = 100;
export const MAX_SITE_NAME = 40;
export const DEFAULT_SITE_NAME = "Marketplace";
export const CODE_PREFIX = "pando1.";
/** A hundred collections and a hundred reviews fit well inside this. */
export const MAX_CODE_LENGTH = 65_536;

export type ChainId = typeof CHAINS[number];
export type Venue = typeof VENUES[number];
export type Theme = typeof THEMES[number];
export type Design = typeof DESIGNS[number];
export type OperatorReview = { address: string; name: string; openseaSlug: string };

export type OperatorSettings = {
  v: typeof SETTINGS_VERSION;
  chainId: ChainId;
  /** Lowercase contract addresses, in the operator's order. The first is the default collection. */
  collections: string[];
  /**
   * Ethereum collections outside the built-in list that the operator named themselves. On Sepolia,
   * every collection the site lists, named by the operator, each with an empty OpenSea slug.
   */
  reviews: OperatorReview[];
  venues: Venue[];
  /** Basis points on listings and offers made on the operator's own site. 0 to 100. */
  feeBps: number;
  /** Lowercase address, or "" with a zero fee. */
  feeRecipient: string;
  siteName: string;
  theme: Theme;
  /** Which storefront design the site uses on Cloudflare. Default "trader". */
  design: Design;
  /** HTTPS origin of an optional data provider, or "". */
  dataOrigin: string;
  /**
   * Whether the site's public API (anything another site or program can call) carries data read from
   * OpenSea's API. Off by default: OpenSea's terms do not allow passing its data to third parties without
   * its written permission, and switching this on is the operator saying they have it. The site's own
   * pages show OpenSea's data either way.
   */
  shareOpenSeaData: boolean;
  /**
   * The operator's declaration that they hold OpenSea's written permission for commercial use of its API.
   * Only OpenSea can give that permission. Without it, a site with OpenSea on charges no fee.
   */
  openSeaCommercialUse: boolean;
  /**
   * Features that use OpenSea's data to draw a seller away from it: the comparison note on a listing
   * made on the site, and the prompts to list here too beside a holder's OpenSea orders. Off by default.
   */
  openSeaComparisons: boolean;
};

/**
 * Fields added after the first release, each with the value a record made before it had. A settings
 * code or stored record that leaves one out reads as that value, and its code stays valid.
 */
export const OPTIONAL_SETTINGS = { design: DEFAULT_DESIGN, shareOpenSeaData: false, openSeaCommercialUse: false, openSeaComparisons: false } as const;

/**
 * OpenSea's terms treat use as commercial when you make money from a product that uses its API, and
 * allow it only with OpenSea's written permission. A fee above 0% with OpenSea on therefore needs the
 * operator's declaration that they hold it. Only OpenSea can give it.
 */
export const COMMERCIAL_USE_REFUSAL = "With OpenSea on, a fee above 0% needs OpenSea's written permission for commercial use of its API, which only OpenSea can give. Keep the fee at 0%, switch OpenSea off, or declare that you hold that permission.";
type OptionalSetting = keyof typeof OPTIONAL_SETTINGS;

/** A settings record with the later fields optional, so records and fixtures made before them keep working. */
export type SettingsInput = Omit<OperatorSettings, OptionalSetting> & Partial<Pick<OperatorSettings, OptionalSetting>>;

export type SettingsField = keyof OperatorSettings | "code";

export class SettingsError extends Error {
  readonly field: SettingsField;
  constructor(field: SettingsField, message: string) {
    super(message);
    this.field = field;
  }
}

/** The environment variables a deployment set up by hand uses for the same settings. */
export type SettingVariables = {
  MARKET_CHAIN_ID?: string;
  MARKET_COLLECTIONS?: string;
  MARKET_REVIEWED_COLLECTIONS?: string;
  FEE_RECIPIENT?: string;
  FEE_BPS?: string;
  PANDO_DATA_ORIGIN?: string;
  /** The four below are optional for a site set up by hand: a name, light or dark, a design, and a comma-separated list of VENUES. */
  MARKET_SITE_NAME?: string;
  MARKET_THEME?: string;
  MARKET_DESIGN?: string;
  MARKET_VENUES?: string;
  /** "true" to let the public API carry OpenSea's data (see OperatorSettings.shareOpenSeaData). Anything else is off. */
  MARKET_SHARE_OPENSEA_DATA?: string;
  /** "true" to declare OpenSea's written permission for commercial use (see OperatorSettings.openSeaCommercialUse). Anything else is no. */
  MARKET_OPENSEA_COMMERCIAL_USE?: string;
  /** "true" to show comparisons against OpenSea (see OperatorSettings.openSeaComparisons). Anything else is off. */
  MARKET_OPENSEA_COMPARISONS?: string;
};

/** A yes-or-no setting: absent means its default, and anything but a boolean is refused. */
function flag(raw: Record<string, unknown>, field: Exclude<OptionalSetting, "design">, message: string): boolean {
  const value = raw[field] === undefined ? OPTIONAL_SETTINGS[field] : raw[field];
  return typeof value === "boolean" ? value : fail(field, message);
}

const lowerAddress = /^0x[0-9a-f]{40}$/;
/**
 * Characters that change how a name reads without showing: control characters,
 * direction overrides and marks, zero-width spaces, line separators and blank
 * filler letters. The joiners that emoji and some scripts need are left alone.
 */
const hidden = /[\p{Cc}\p{Zl}\p{Zp}\u061C\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u115F\u1160\u2800\u3164\uFFA0]/u;
const fail = (field: SettingsField, message: string): never => { throw new SettingsError(field, message); };

function origin(value: unknown): string {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string") return fail("dataOrigin", "The data provider must be an HTTPS address.");
  let url: URL;
  try { url = new URL(value.trim()); } catch { return fail("dataOrigin", "The data provider must be an HTTPS address."); }
  if (url.protocol !== "https:" || url.username || url.password || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    return fail("dataOrigin", "The data provider must be an HTTPS address with no path.");
  }
  return url.origin;
}

/**
 * Checks any value and returns the settings in canonical form: fixed key order,
 * lowercase addresses, venues in VENUES order. Throws SettingsError naming the field.
 */
/** How many collections the kit has built in: reviewedCollections lists them first. */
const BUILT_IN_COUNT = reviewedCollections().length;

export function checkSettings(input: unknown): OperatorSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail("code", "These are not marketplace settings.");
  const raw = input as Record<string, unknown>;
  if (raw.v !== SETTINGS_VERSION) return fail("v", "These settings were made by a different version of the builder.");
  if (raw.chainId !== 1 && raw.chainId !== 57073 && raw.chainId !== SEPOLIA) return fail("chainId", "Choose Ethereum, Ink or the Sepolia test network.");
  const chainId: ChainId = raw.chainId;
  const ink = chainId === 57073;
  if (chainId === SEPOLIA) return checkTestSettings(raw, chainId);

  if (!Array.isArray(raw.reviews) || raw.reviews.length > maxOperatorReviews) return fail("reviews", "Check the collections you named yourself.");
  if (ink && raw.reviews.length) return fail("reviews", "An Ink marketplace takes no collections of your own.");
  let known;
  try { known = reviewedCollections(raw.reviews.length ? JSON.stringify(raw.reviews) : undefined); }
  catch { return fail("reviews", "Check the addresses, names and OpenSea slugs of the collections you named yourself."); }
  // The operator's own entries follow the built-in ones; one for a built-in contract was left out.
  const reviews = known.slice(BUILT_IN_COUNT).map(({ address, name, openseaSlug }) => ({ address, name, openseaSlug: openseaSlug! }));
  // Markup characters are allowed here, as they always were: every page escapes a name it draws.
  if (reviews.some(review => hidden.test(review.name))) return fail("reviews", "Take the hidden characters out of the names of the collections you named yourself.");

  if (!Array.isArray(raw.collections) || !raw.collections.length || raw.collections.length > MAX_COLLECTIONS ||
      !raw.collections.every(item => typeof item === "string" && lowerAddress.test(item)) ||
      new Set(raw.collections).size !== raw.collections.length) {
    return fail("collections", `Choose between 1 and ${MAX_COLLECTIONS} collections.`);
  }
  const collections = raw.collections as string[];
  if (ink) {
    if (collections.length !== 1 || collections[0] !== thinkers.address) return fail("collections", "An Ink marketplace lists THINKERS_ on its own.");
  } else if (!collections.every(address => known.some(pin => pin.address === address))) {
    return fail("collections", "Every collection must be built in or named by you.");
  }

  if (!Array.isArray(raw.venues) || !raw.venues.length || new Set(raw.venues).size !== raw.venues.length ||
      !raw.venues.every(venue => (VENUES as readonly unknown[]).includes(venue))) {
    return fail("venues", "Choose at least one place to buy from.");
  }
  const venues = VENUES.filter(venue => (raw.venues as unknown[]).includes(venue));

  if (typeof raw.feeBps !== "number" || !Number.isInteger(raw.feeBps) || !feeBpsPattern.test(String(raw.feeBps))) {
    return fail("feeBps", "Set the fee from 0 to 1%.");
  }
  const feeBps = raw.feeBps;
  if (typeof raw.feeRecipient !== "string") return fail("feeRecipient", "Enter the wallet your fee goes to.");
  const feeRecipient = raw.feeRecipient.trim();
  if (feeRecipient === "" ? feeBps !== 0 : !(lowerAddress.test(feeRecipient) && validFeeRecipient(feeRecipient, collections))) {
    return fail("feeRecipient", "Enter a wallet you control. It cannot be a collection, a blocked address or the zero address.");
  }

  const { siteName, theme, design } = checkPresentation(raw);
  const shareOpenSeaData = flag(raw, "shareOpenSeaData", "Choose whether the public API may carry OpenSea's data.");
  const openSeaCommercialUse = flag(raw, "openSeaCommercialUse", "Say whether you hold OpenSea's written permission for commercial use.");
  if (feeBps > 0 && venues.includes("opensea") && !openSeaCommercialUse) return fail("openSeaCommercialUse", COMMERCIAL_USE_REFUSAL);
  const openSeaComparisons = flag(raw, "openSeaComparisons", "Choose whether the site shows comparisons with OpenSea.");

  return { v: SETTINGS_VERSION, chainId, collections, reviews, venues, feeBps, feeRecipient, siteName, theme, design,
    dataOrigin: origin(raw.dataOrigin), shareOpenSeaData, openSeaCommercialUse, openSeaComparisons };
}

/** The site's name, light or dark, and its design: the same checks on every chain. */
function checkPresentation(raw: Record<string, unknown>): Pick<OperatorSettings, "siteName" | "theme" | "design"> {
  if (typeof raw.siteName !== "string") return fail("siteName", "Give the site a name.");
  const siteName = raw.siteName.trim().replace(/\s+/g, " ");
  // Plain characters only: no markup, and nothing invisible or direction-changing that
  // could make the name read as something else on the screen that confirms it.
  if (!siteName || siteName.length > MAX_SITE_NAME || hidden.test(siteName) || /[<>"'`\\]/u.test(siteName)) {
    return fail("siteName", `Give the site a name of up to ${MAX_SITE_NAME} plain characters.`);
  }
  if (raw.theme !== "light" && raw.theme !== "dark") return fail("theme", "Choose light or dark.");
  const design = raw.design === undefined ? DEFAULT_DESIGN : raw.design;
  if (design !== "trader" && design !== "gallery") return fail("design", "Choose Trader or Gallery.");
  return { siteName, theme: raw.theme, design };
}

/**
 * A Sepolia site: the operator names every collection, the site's own listings and offers and
 * NFTX V4's test deployment exist there (OpenSea serves no test network and NFTX never deployed
 * V2 to Sepolia), and the data service knows only Ethereum and Ink.
 */
function checkTestSettings(raw: Record<string, unknown>, chainId: typeof SEPOLIA): OperatorSettings {
  const chain = chainOf(chainId)!;
  if (!Array.isArray(raw.reviews) || !raw.reviews.length || raw.reviews.length > maxOperatorReviews) {
    return fail("reviews", "Name each Sepolia collection the site lists, with its address and a name.");
  }
  let named;
  try { named = namedTestCollections(JSON.stringify(raw.reviews), chainId); }
  catch { return fail("reviews", "Name each Sepolia collection once, with its address, a name and an empty OpenSea slug."); }
  const reviews = named.map(({ address, name }) => ({ address, name, openseaSlug: "" }));
  if (reviews.some(review => hidden.test(review.name))) return fail("reviews", "Take the hidden characters out of the names of your collections.");
  if (!Array.isArray(raw.collections) || !raw.collections.length || raw.collections.length > MAX_COLLECTIONS ||
      !raw.collections.every(item => typeof item === "string" && lowerAddress.test(item)) ||
      new Set(raw.collections).size !== raw.collections.length) {
    return fail("collections", `Choose between 1 and ${MAX_COLLECTIONS} collections.`);
  }
  const collections = raw.collections as string[];
  if (!collections.every(address => reviews.some(review => review.address === address))) {
    return fail("collections", "Name every Sepolia collection the site lists.");
  }
  if (!Array.isArray(raw.venues) || !raw.venues.length || new Set(raw.venues).size !== raw.venues.length ||
      !raw.venues.every(venue => (VENUES as readonly unknown[]).includes(venue))) {
    return fail("venues", "Choose at least one place to buy from.");
  }
  if (!raw.venues.every(venue => (chain.venues as readonly unknown[]).includes(venue))) {
    return fail("venues", "OpenSea and NFTX V2 are not on the Sepolia test network. A Sepolia marketplace shows its own listings and offers, and NFTX V4's test pools.");
  }
  const venues = VENUES.filter(venue => (raw.venues as unknown[]).includes(venue));
  if (raw.dataOrigin !== undefined && raw.dataOrigin !== null && raw.dataOrigin !== "") {
    return fail("dataOrigin", "The data provider serves Ethereum and Ink only. Leave it empty on a Sepolia marketplace.");
  }
  const feeBps = raw.feeBps;
  if (typeof feeBps !== "number" || !Number.isInteger(feeBps) || !feeBpsPattern.test(String(feeBps))) return fail("feeBps", "Set the fee from 0 to 1%.");
  if (typeof raw.feeRecipient !== "string") return fail("feeRecipient", "Enter the wallet your fee goes to.");
  const feeRecipient = raw.feeRecipient.trim();
  if (feeRecipient === "" ? feeBps !== 0 : !(lowerAddress.test(feeRecipient) && validFeeRecipient(feeRecipient, collections))) {
    return fail("feeRecipient", "Enter a wallet you control. It cannot be a collection, a blocked address or the zero address.");
  }
  // OpenSea is not on Sepolia, so its three choices are read only to keep the record's shape.
  return { v: SETTINGS_VERSION, chainId, collections, reviews, venues, feeBps, feeRecipient, ...checkPresentation(raw), dataOrigin: "",
    shareOpenSeaData: flag(raw, "shareOpenSeaData", "Choose whether the public API may carry OpenSea's data."),
    openSeaCommercialUse: flag(raw, "openSeaCommercialUse", "Say whether you hold OpenSea's written permission for commercial use."),
    openSeaComparisons: flag(raw, "openSeaComparisons", "Choose whether the site shows comparisons with OpenSea.") };
}

/**
 * The OpenSea slug in what the operator gave: the slug itself, or the one in the collection's OpenSea link
 * (opensea.io/collection/<slug>). Nothing is asked of OpenSea. The builder and the setup page both read a
 * typed slug through this, and OPENSEA_SLUG is the rule it must then pass.
 */
export function openSeaSlugFrom(typed: string): string {
  const link = /^(?:https?:\/\/)?(?:www\.)?opensea\.io\/collection\/([A-Za-z0-9][A-Za-z0-9_-]{0,59})(?:[/?#].*)?$/.exec(typed.trim());
  return link ? link[1]!.toLowerCase() : typed.trim();
}

/**
 * The same settings with the OpenSea slug of one of the operator's own entries replaced, checked by
 * checkSettings as any record is. Only an Ethereum collection the operator named themselves has a slug
 * of their choosing: the built-in slugs and THINKERS_ on Ink come with this kit, and a Sepolia
 * collection has none. The setup page's correction of a slug OpenSea does not hold uses this (claim.ts).
 */
export function withOpenSeaSlug(settings: OperatorSettings, address: string, typed: string): OperatorSettings {
  const index = settings.chainId === 1 ? settings.reviews.findIndex(review => review.address === address) : -1;
  if (index < 0) return fail("reviews", "Only a collection you named yourself has an OpenSea slug you can correct here.");
  const slug = openSeaSlugFrom(typed);
  if (!OPENSEA_SLUG.test(slug)) return fail("reviews", "Give the collection's OpenSea slug, or its OpenSea link: lowercase letters, digits, - and _.");
  if (reviewedCollections().some(pin => pin.openseaSlug === slug) ||
      settings.reviews.some((review, at) => at !== index && review.openseaSlug === slug)) {
    return fail("reviews", "Another collection already has that OpenSea slug.");
  }
  return checkSettings({ ...settings, reviews: settings.reviews.map((review, at) => at === index ? { ...review, openseaSlug: slug } : review) });
}

/** Takes a fee wallet as typed, checksum included, and returns the stored form or throws. */
export function feeWallet(typed: string): string {
  const value = typed.trim();
  if (!isAddress(value)) return fail("feeRecipient", lowerAddress.test(value.toLowerCase())
    ? "Check the wallet's checksum. Copy the address again from your wallet."
    : "Enter a wallet address: 0x and 40 characters.");
  return value.toLowerCase();
}

const base64url = (bytes: Uint8Array) => btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(""))
  .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const check = (bytes: Uint8Array) => keccak256(bytes).slice(2, 10);
function encodeCanonical(value: object): string {
  const bytes = stringToBytes(JSON.stringify(value));
  return CODE_PREFIX + base64url(bytes) + "." + check(bytes);
}

/** The settings code: the canonical record, readable by anyone who holds it, with a check against a cut-off paste. */
export function encodeSettings(settings: SettingsInput): string {
  return encodeCanonical(checkSettings(settings));
}

export function decodeSettings(code: string): OperatorSettings {
  const text = typeof code === "string" ? code.trim() : "";
  const match = text.length <= MAX_CODE_LENGTH ? /^pando1\.([A-Za-z0-9_-]+)\.([0-9a-f]{8})$/.exec(text) : null;
  if (!match) return fail("code", "This is not a settings code. Copy it again from the builder.");
  let bytes: Uint8Array;
  let parsed: unknown;
  try {
    bytes = Uint8Array.from(atob(match[1]!.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));
    if (check(bytes) !== match[2]) throw new Error("check");
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch { return fail("code", "This settings code is incomplete. Copy it again from the builder."); }
  const settings = checkSettings(parsed);
  // One record has one code: a code that is not in canonical form was not written by encodeSettings.
  // A code made before a later field (OPTIONAL_SETTINGS) leaves that field out, and reads as its default:
  // its canonical form is this record without each field it left out, when that field has its default.
  const canonical = encodeCanonical(settings);
  const left = (Object.keys(OPTIONAL_SETTINGS) as OptionalSetting[])
    .filter(field => !Object.hasOwn(parsed as object, field) && settings[field] === OPTIONAL_SETTINGS[field]);
  const legacy = left.length
    ? encodeCanonical(Object.fromEntries(Object.entries(settings).filter(([field]) => !left.includes(field as OptionalSetting))))
    : null;
  if (text !== canonical && text !== legacy) return fail("code", "This settings code is not in its written form. Copy it again from the builder.");
  return settings;
}

/** The link the builder opens on the operator's new site. A fragment is sent to no server. */
export const SETTINGS_FRAGMENT = "settings=";
export function codeFromFragment(hash: string): string | null {
  const value = hash.startsWith("#") ? hash.slice(1) : hash;
  return value.startsWith(SETTINGS_FRAGMENT) ? value.slice(SETTINGS_FRAGMENT.length) : null;
}
/**
 * Addresses that are Pando's own, now or before. None is an operator's site. The retired Worker
 * address is compared by its keccak256 hash, so no template file carries it.
 */
// The site (sales page and builder), its docs and Pando's own marketplace. Any name under
// these is refused too (www. included); the subdomains are listed so the intent is plain.
const PANDO_HOSTS = ["pandoexchange.com", "marketplace.pandoexchange.com", "docs.pandoexchange.com"];
const RETIRED_PANDO_HOSTS = new Set(["0xdd4d90ceb2cad86007c61f82a46ba79e3403ad6ca72b2d7e1a869a68d24bd0cb"]);
const pandoHost = (hostname: string) => {
  if (PANDO_HOSTS.some(host => hostname === host || hostname.endsWith("." + host))) return true;
  const labels = hostname.split(".");
  return labels.some((_, index) => RETIRED_PANDO_HOSTS.has(keccak256(stringToBytes(labels.slice(index).join(".")))));
};

/**
 * The origin of the operator's new site, from the address as they pasted it.
 * Nothing is repaired. The address must already be a host name, with or without
 * https:// in front and a path behind: a line break, a backslash, an @, a %, an
 * extra slash, a trailing dot or a short form of an IP address is refused, so the
 * link can only open where the person can see it will. Plain HTTP is taken only
 * for localhost or 127.0.0.1, and only when the caller says the builder itself is
 * running on this machine (`local`). Pando's own addresses are refused.
 */
export function setupOrigin(site: string, options: { local?: boolean } = {}): string {
  const refuse = (message: string): never => { throw new SettingsError("code", message); };
  const typed = typeof site === "string" ? site.replace(/^ +| +$/g, "") : "";
  if (!typed) return refuse("Paste your site's address.");
  if (/[\s\p{Cc}\p{Cf}]/u.test(typed)) return refuse("Paste your site's address on one line, with no spaces.");
  const parts = /^(?:(https?):\/\/)?([\p{L}\p{N}](?:[\p{L}\p{N}.-]*[\p{L}\p{N}])?)(:\d{1,5})?(?:[/?#][^\\]*)?$/iu.exec(typed);
  if (!parts || parts[2]!.includes("..")) return refuse("This is not a site address. Copy it again from your host.");
  const scheme = (parts[1] ?? "https").toLowerCase();
  let url: URL;
  try { url = new URL(scheme + "://" + parts[2] + (parts[3] ?? "")); }
  catch { return refuse("This is not a site address. Copy it again from your host."); }
  // An address written in plain letters must be the host a browser will open, character for
  // character. That refuses 127.1, a bare number and other short forms of an IP address.
  if (/^[\x00-\x7f]+$/.test(parts[2]!) && parts[2]!.toLowerCase() !== url.hostname) return refuse("Write your site's address out in full.");
  // A host written in other characters may become a name, never a number: full-width digits
  // would otherwise be turned into an IP address the person did not write.
  if (!/^[\x00-\x7f]+$/.test(parts[2]!) && /^[\d.]+$/.test(url.hostname)) return refuse("Write your site's address out in full.");
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (scheme !== "https" && !(options.local && loopback)) return refuse("Your site's address must start with https://.");
  if (pandoHost(url.hostname)) return refuse("That is Pando's address. Paste the address of your own new site.");
  return url.origin;
}
export function setupLink(site: string, code: string, options: { local?: boolean } = {}): string {
  return setupOrigin(site, options) + "/setup#" + SETTINGS_FRAGMENT + code;
}

/** Settings from the variables of a deployment set up by hand, or null when it has none. */
export function settingsFromVariables(env: SettingVariables): OperatorSettings | null {
  const text = (value: string | undefined) => value?.trim() ?? "";
  const chain = text(env.MARKET_CHAIN_ID);
  const list = text(env.MARKET_COLLECTIONS);
  if (!chain && !list && !text(env.FEE_RECIPIENT) && !text(env.FEE_BPS)) return null;
  const collections = list ? list.split(",").map(item => item.trim().toLowerCase()) : [];
  const sepolia = chain === String(SEPOLIA);
  const ink = !sepolia && (chain === "57073" || collections.includes(thinkers.address));
  if (chain && chain !== "1" && chain !== "57073" && !sepolia) return fail("chainId", "Set MARKET_CHAIN_ID to 1 for Ethereum, 11155111 for the Sepolia test network or 57073 for Ink.");
  if (ink && chain === "1") return fail("chainId", "THINKERS_ is on Ink (57073).");
  let reviews: unknown = [];
  if (text(env.MARKET_REVIEWED_COLLECTIONS)) {
    try { reviews = JSON.parse(env.MARKET_REVIEWED_COLLECTIONS!); } catch { return fail("reviews", "MARKET_REVIEWED_COLLECTIONS is not a list."); }
  }
  const fee = text(env.FEE_BPS) || (ink ? "0" : "");
  if (!feeBpsPattern.test(fee)) return fail("feeBps", "Set FEE_BPS to a whole number from 0 to 100.");
  const wallet = text(env.FEE_RECIPIENT);
  return checkSettings({
    v: SETTINGS_VERSION, chainId: sepolia ? SEPOLIA : ink ? 57073 : 1, collections, reviews,
    feeBps: Number(fee), feeRecipient: wallet ? feeWallet(wallet) : "",
    venues: text(env.MARKET_VENUES) ? text(env.MARKET_VENUES).split(",").map(item => item.trim().toLowerCase())
      // OpenSea is a deliberate choice: a site set up by hand reads it only when MARKET_VENUES names it.
      : sepolia ? [...chainOf(SEPOLIA)!.venues] : VENUES.filter(venue => venue !== "opensea"),
    siteName: text(env.MARKET_SITE_NAME) || DEFAULT_SITE_NAME, theme: text(env.MARKET_THEME).toLowerCase() || "light",
    design: text(env.MARKET_DESIGN).toLowerCase() || DEFAULT_DESIGN,
    dataOrigin: text(env.PANDO_DATA_ORIGIN),
    shareOpenSeaData: text(env.MARKET_SHARE_OPENSEA_DATA).toLowerCase() === "true",
    openSeaCommercialUse: text(env.MARKET_OPENSEA_COMMERCIAL_USE).toLowerCase() === "true",
    openSeaComparisons: text(env.MARKET_OPENSEA_COMPARISONS).toLowerCase() === "true",
  });
}

/** The same settings as variables, for the code that still reads variables. */
export function variablesFromSettings(settings: SettingsInput): Required<SettingVariables> {
  return {
    MARKET_CHAIN_ID: String(settings.chainId),
    MARKET_COLLECTIONS: settings.collections.join(","),
    MARKET_REVIEWED_COLLECTIONS: settings.reviews.length ? JSON.stringify(settings.reviews) : "",
    FEE_RECIPIENT: settings.feeRecipient,
    FEE_BPS: String(settings.feeBps),
    PANDO_DATA_ORIGIN: settings.dataOrigin,
    MARKET_SITE_NAME: settings.siteName,
    MARKET_THEME: settings.theme,
    MARKET_DESIGN: settings.design ?? DEFAULT_DESIGN,
    MARKET_VENUES: settings.venues.join(","),
    // Outside the list that binds signed orders to a site's settings (operator-setup/order-revision.ts).
    MARKET_SHARE_OPENSEA_DATA: String(settings.shareOpenSeaData ?? false),
    MARKET_OPENSEA_COMMERCIAL_USE: String(settings.openSeaCommercialUse ?? false),
    MARKET_OPENSEA_COMPARISONS: String(settings.openSeaComparisons ?? false),
  };
}

/**
 * A stored record always wins over variables. Returns the environment with the
 * stored settings laid over it, and the secrets and bindings untouched.
 */
export function withStoredSettings<T extends object>(env: T, stored: SettingsInput | null): T {
  return stored ? { ...env, ...variablesFromSettings(stored) } : env;
}
