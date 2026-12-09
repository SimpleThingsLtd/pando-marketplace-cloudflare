import { feeBpsPattern, selectMarketChain, validFeeRecipient, type MarketChainSettings } from "../operator-ink/config.ts";
import { COMPROMISED_CONTRACTS } from "@hub/shared";
import { keccak256, toHex } from "viem";
import { namedTestCollections, reviewedCollections } from "../operator-data/collections.ts";
import { chainHasVenue, usesOrderBooks } from "../../apps/api/public/chains.js";
import { settingsFromVariables, SettingsError, VENUES, type SettingVariables } from "../operator-settings/settings.ts";
import { ethereumRpcUrl, requiredOpenSeaKey } from "../operator-setup/configuration.ts";
import type { Env, OperatorMarket } from "../../apps/api/src/env.ts";

type RuntimeBindings = Pick<Env, "BOOK" | "REGISTRY" | "ASSETS" | "MEDIA" | "IMAGES" | "CHAIN_READS" | "MEDIA_READS" | "WALLET_READS" | "CF_VERSION">;
export type OperatorBindings = RuntimeBindings & MarketChainSettings & SettingVariables & Partial<Pick<Env, "OPENSEA_API_KEY" | "RPC_URL" | "READ_RPC_URL" | "SUSPEND_PAST_FEE_LISTINGS">> & {
  SETTINGS?: DurableObjectNamespace<import("./settings-store.ts").OperatorSettingsStorage>;
  INK_PURCHASE_RPC_URL?: string;
  INK_RPC_URL?: string;
  MARKET_ADMIN_TOKEN?: string;
  PANDO_DATA_PAYMENT_POLICY?: string;
};

const validAddress = (value: string) => /^0x[0-9a-f]{40}$/.test(value) && !/^0x0{40}$/.test(value)
  && !Object.hasOwn(COMPROMISED_CONTRACTS, value);

export class OperatorSettingError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.field = field;
  }
}

function addressesOf(value: string | undefined): string[] {
  const addresses = (value ?? "").split(",").map(item => item.trim().toLowerCase());
  if (!addresses.every(validAddress) || new Set(addresses).size !== addresses.length || addresses.length > 100) {
    throw new OperatorSettingError("MARKET_COLLECTIONS", "Set MARKET_COLLECTIONS to a comma-separated list of distinct Ethereum contract addresses.");
  }
  return addresses;
}

/** The site's chain, for the order-book engine: Ethereum or the Sepolia test network. */
export function bookChain(bindings: OperatorBindings): 1 | 11155111 {
  const chainId = selectMarketChain(bindings, { sepolia: true });
  if (!usesOrderBooks(chainId)) throw new OperatorSettingError("MARKET_CHAIN_ID", "Order books run on Ethereum (1) or the Sepolia test network (11155111).");
  return chainId as 1 | 11155111;
}

export function selectedCollections(bindings: OperatorBindings) {
  const chainId = bookChain(bindings);
  const addresses = addressesOf(bindings.MARKET_COLLECTIONS);
  let reviews;
  if (chainId === 1) {
    try { reviews = reviewedCollections(bindings.MARKET_REVIEWED_COLLECTIONS); }
    catch { throw new OperatorSettingError("MARKET_REVIEWED_COLLECTIONS", "Check the addresses, names and OpenSea slugs in MARKET_REVIEWED_COLLECTIONS."); }
  } else {
    try { reviews = namedTestCollections(bindings.MARKET_REVIEWED_COLLECTIONS, chainId); }
    catch { throw new OperatorSettingError("MARKET_REVIEWED_COLLECTIONS", "Name each Sepolia collection in MARKET_REVIEWED_COLLECTIONS with its address, a name and an empty OpenSea slug."); }
  }
  return addresses.map(address => {
    const reviewed = reviews.find(pin => pin.address === address);
    if (!reviewed) throw new OperatorSettingError("MARKET_COLLECTIONS", chainId === 1
      ? "MARKET_COLLECTIONS contains a collection outside the reviewed Ethereum ERC-721 list."
      : "MARKET_COLLECTIONS contains a collection not named in MARKET_REVIEWED_COLLECTIONS.");
    return reviewed;
  });
}

export function operatorConfig(bindings: OperatorBindings, allowMissingOpenSeaKey = false) {
  const pins = selectedCollections(bindings);
  const addresses = pins.map(pin => pin.address);
  const wallet = bindings.FEE_RECIPIENT?.trim() ?? "";
  const recipient = wallet.toLowerCase();
  // The rate first: whether a wallet is needed depends on it. The existing wallet UI independently
  // checks a maximum of 1% for bulk signatures.
  if (typeof bindings.FEE_BPS !== "string" || !feeBpsPattern.test(bindings.FEE_BPS)) throw new OperatorSettingError("FEE_BPS", "Set FEE_BPS to a whole number from 0 to 100.");
  if (wallet ? !validFeeRecipient(wallet, addresses) : bindings.FEE_BPS !== "0") {
    throw new OperatorSettingError("FEE_RECIPIENT", "Set FEE_RECIPIENT to the operator's own nonzero fee wallet.");
  }
  const { siteName, theme, design, venues, shareOpenSeaData, openSeaComparisons } = storefrontSettings(bindings);
  const chainId = pins[0]!.chainId;
  // The settings check refuses these already; this keeps a hand-edited record from reaching a venue the chain lacks.
  if (venues.some(venue => !chainHasVenue(chainId, venue))) {
    throw new OperatorSettingError("MARKET_VENUES", "OpenSea and NFTX V2 are not on the Sepolia test network. A Sepolia marketplace shows its own listings and offers, and NFTX V4's test pools.");
  }
  const rpcUrl = ethereumRpcUrl(bindings.RPC_URL);
  const readRpcUrl = ethereumRpcUrl(bindings.READ_RPC_URL, "READ_RPC_URL");
  const openSeaKey = !venues.includes("opensea") ? undefined : allowMissingOpenSeaKey
    ? (typeof bindings.OPENSEA_API_KEY === "string" ? bindings.OPENSEA_API_KEY.trim() : undefined)
    : requiredOpenSeaKey(bindings.OPENSEA_API_KEY);
  const identities = JSON.stringify([...pins].sort((a, b) => a.address.localeCompare(b.address)));
  const operatorMarket: OperatorMarket = {
    // A venue change must never serve a summary made with a different set of venues.
    registryName: keccak256(toHex(identities + (venues.length === VENUES.length ? "" : "|" + venues.join(",")))),
    pins, addresses, feeRecipient: recipient, feeBps: Number(bindings.FEE_BPS), siteName, theme, venues, design, chainId, shareOpenSeaData, openSeaComparisons,
  };
  return { operatorMarket, openSeaKey, rpcUrl, readRpcUrl };
}

export function operatorEnv(bindings: OperatorBindings, allowMissingOpenSeaKey = false): Env & { operatorMarket: OperatorMarket } {
  const { operatorMarket, openSeaKey, rpcUrl, readRpcUrl } = operatorConfig(bindings, allowMissingOpenSeaKey);
  // Deliberately select each binding. Dashboard or build settings for a different
  // Worker cannot enable its debug gates, commercial API, upstream host or listener.
  return {
    BOOK: bindings.BOOK, REGISTRY: bindings.REGISTRY, MEDIA: bindings.MEDIA, ASSETS: bindings.ASSETS,
    IMAGES: bindings.IMAGES, CHAIN_READS: bindings.CHAIN_READS, MEDIA_READS: bindings.MEDIA_READS, WALLET_READS: bindings.WALLET_READS, CF_VERSION: bindings.CF_VERSION,
    operatorMarket, SUSPEND_PAST_FEE_LISTINGS: bindings.SUSPEND_PAST_FEE_LISTINGS,
    FEE_BPS: String(operatorMarket.feeBps), FEE_RECIPIENT: operatorMarket.feeRecipient, NFTX_FEE_BPS: "0",
    LISTING_WALLET_ENABLED: "true", ROYALTIES_ENABLED: "true", FORCE_TESTING: "false",
    DEFAULT_COLLECTION: operatorMarket.pins[0]!.address, DEFAULT_OPENSEA_SLUG: operatorMarket.pins[0]!.openseaSlug ?? "",
    DEFAULT_CHAIN_ID: String(operatorMarket.chainId),
    // A chain OpenSea does not serve gets no key, whatever is configured, so no code path can ask it.
    OPENSEA_API_KEY: chainHasVenue(operatorMarket.chainId, "opensea") ? openSeaKey : undefined, OPENSEA_API_BASE: "https://api.opensea.io",
    // Empty on a chain NFTX does not serve, so health reports no NFTX and nothing can address it.
    NFTX_API_BASE: chainHasVenue(operatorMarket.chainId, "nftx-v4") ? "https://nftx-v4-api-production.up.railway.app" : "",
    IPFS_GATEWAYS: "https://ipfs.io/ipfs/,https://dweb.link/ipfs/", MEDIA_EPOCH: "1",
    READ_RPC_URL: readRpcUrl, RPC_URL: rpcUrl,
  };
}

function storefrontSettings(bindings: OperatorBindings) {
  try { return settingsFromVariables(bindings)!; }
  catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    const fields: Record<string, string> = {
      siteName: "MARKET_SITE_NAME", theme: "MARKET_THEME", design: "MARKET_DESIGN", venues: "MARKET_VENUES", dataOrigin: "PANDO_DATA_ORIGIN",
      shareOpenSeaData: "MARKET_SHARE_OPENSEA_DATA", openSeaCommercialUse: "MARKET_OPENSEA_COMMERCIAL_USE", openSeaComparisons: "MARKET_OPENSEA_COMPARISONS",
    };
    throw new OperatorSettingError(fields[error.field] ?? error.field, error.message);
  }
}
