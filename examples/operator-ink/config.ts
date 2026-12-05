import { isAddress, keccak256, stringToBytes } from "viem";
import { compromisedIn } from "../../packages/shared/src/compromised.ts";
import type { SettingVariables } from "../operator-settings/settings.ts";
import { isHttpsRpcUrl, notTextCopy, textVariables } from "../operator-setup/variables.ts";

export const thinkers = {
  name: "THINKERS_",
  chainId: 57073,
  address: "0xf0eb4d1ee2278b0874fb68af83e6443c04af7300",
  slug: "thinkers_",
} as const;

export type MarketChainSettings = {
  MARKET_CHAIN_ID?: string;
  MARKET_COLLECTIONS?: string;
};

export class MarketChainError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.field = field;
  }
}

export type MarketChain = 1 | 57073 | 11155111;

/** Said by a host that has no Sepolia support (the parked Vercel template). */
export const sepoliaNotOnThisHost = "This template does not run on the Sepolia test network. Deploy the Cloudflare template for a Sepolia marketplace.";

/**
 * The site's one chain. Sepolia (11155111) is accepted only where the caller says it can run
 * (the Cloudflare template); any other caller refuses it with one sentence.
 */
export function selectMarketChain(env: MarketChainSettings): 1 | 57073;
export function selectMarketChain(env: MarketChainSettings, options: { sepolia: true }): MarketChain;
export function selectMarketChain(env: MarketChainSettings, options: { sepolia?: boolean } = {}): MarketChain {
  env = textVariables(env);
  const configured = env.MARKET_CHAIN_ID?.trim() || undefined;
  if (configured === "11155111") {
    if (!options.sepolia) throw new MarketChainError("MARKET_CHAIN_ID", sepoliaNotOnThisHost);
    const addresses = env.MARKET_COLLECTIONS?.split(",").map(item => item.trim().toLowerCase()) ?? [];
    if (addresses.includes(thinkers.address)) {
      throw new MarketChainError("MARKET_COLLECTIONS", "The reviewed THINKERS_ address is on Ink (57073), not Sepolia.");
    }
    return 11155111;
  }
  if (configured && configured !== "1" && configured !== "57073") {
    throw new MarketChainError("MARKET_CHAIN_ID", options.sepolia
      ? "Set MARKET_CHAIN_ID to 1 for Ethereum, 11155111 for the Sepolia test network or 57073 for THINKERS_ on Ink."
      : "Set MARKET_CHAIN_ID to 1 for Ethereum or 57073 for THINKERS_ on Ink.");
  }
  const addresses = env.MARKET_COLLECTIONS?.split(",").map(item => item.trim().toLowerCase()) ?? [];
  const containsThinkers = addresses.includes(thinkers.address);
  if (configured === "57073" || containsThinkers) {
    if (configured === "1") {
      throw new MarketChainError("MARKET_CHAIN_ID", "The reviewed THINKERS_ address is on Ink (57073).");
    }
    if (addresses.length !== 1 || !containsThinkers) {
      throw new MarketChainError("MARKET_COLLECTIONS", "An Ink market requires only the reviewed THINKERS_ address in MARKET_COLLECTIONS.");
    }
    return 57073;
  }
  return 1;
}

export type InkSettings = MarketChainSettings & {
  INK_RPC_URL?: string;
  PANDO_DATA_ORIGIN?: string;
  OPENSEA_API_KEY?: string;
  INK_PURCHASE_RPC_URL?: string;
  FEE_BPS?: string;
  FEE_RECIPIENT?: string;
};

export function inkVariables<T extends SettingVariables>(env: T): T {
  // Ethereum review variables do not apply on Ink.
  return { ...textVariables(env), MARKET_REVIEWED_COLLECTIONS: undefined };
}

export function inkVariableIssues(env: InkSettings & SettingVariables) {
  env = textVariables(env);
  const ignored = env.MARKET_REVIEWED_COLLECTIONS?.trim() ? ["MARKET_REVIEWED_COLLECTIONS"] : [];
  try { inkSettings(env); }
  catch (error) {
    if (!(error instanceof MarketChainError)) throw error;
    return { ignored, blocking: [error.field] };
  }
  return { ignored };
}

export const feeBpsPattern = /^(?:0|[1-9]\d?|100)$/;

// Keccak-256 of the lowercase Pando fee wallet, encoded as UTF-8.
const pandoFeeWalletHash = "0x90a7529fa8701d9922006786f9e33ff6f16bb2d91d4781f32a5a613f294219ef";

export function validFeeRecipient(wallet: string, collections: readonly string[]) {
  const address = wallet.toLowerCase();
  return isAddress(wallet) && !/^0x0{40}$/.test(address) && keccak256(stringToBytes(address)) !== pandoFeeWalletHash &&
    !compromisedIn(address).length && !collections.includes(address);
}

export function inkSettings(env: InkSettings) {
  env = textVariables(env);
  if (env.INK_RPC_URL !== undefined && typeof env.INK_RPC_URL !== "string") {
    throw new MarketChainError("INK_RPC_URL", notTextCopy.INK_RPC_URL);
  }
  if (env.INK_RPC_URL && (!/^https:\/\/[^\s]+$/.test(env.INK_RPC_URL) || !isHttpsRpcUrl(env.INK_RPC_URL))) {
    throw new MarketChainError("INK_RPC_URL", "INK_RPC_URL must be an HTTPS Ink mainnet URL.");
  }
  const feeBps = env.FEE_BPS?.trim() || "0";
  if (!feeBpsPattern.test(feeBps)) {
    throw new MarketChainError("FEE_BPS", "Set FEE_BPS to a whole number from 0 to 100.");
  }
  const wallet = env.FEE_RECIPIENT?.trim();
  const feeRecipient = wallet?.toLowerCase();
  if (wallet ? !validFeeRecipient(wallet, [thinkers.address]) : feeBps !== "0") {
    throw new MarketChainError("FEE_RECIPIENT", "Set FEE_RECIPIENT to the operator's own nonzero fee wallet on Ink.");
  }
  if (env.OPENSEA_API_KEY !== undefined && typeof env.OPENSEA_API_KEY !== "string") {
    throw new MarketChainError("OPENSEA_API_KEY", notTextCopy.OPENSEA_API_KEY);
  }
  return { openSeaKey: env.OPENSEA_API_KEY?.trim(), feeBps: Number(feeBps), feeRecipient };
}
