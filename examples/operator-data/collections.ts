import { COMPROMISED_CONTRACTS } from "../../packages/shared/src/compromised.ts";
import { PINNED, SHARED_CONTRACTS, type NewCollection } from "../../apps/api/src/collections.ts";

function reviewed(name: string, openseaSlug: string, address: string): NewCollection {
  return { name, openseaSlug, address, chainId: 1, standard: "erc721", status: "verified", origin: "pinned" };
}

// The additional ERC-721s in the deployed 17-collection catalogue. The 2017 CryptoPunks
// contract uses a different standard and cannot enter these ERC-721 marketplaces.
const builtIn = [
  ...PINNED.filter(pin => pin.chainId === 1 && pin.status === "verified" && pin.standard === "erc721"),
  reviewed("Bored Ape Yacht Club", "boredapeyachtclub", "0xbc4ca0eda7647a8ab7c2061c2e118a18a936f13d"),
  reviewed("Pudgy Penguins", "pudgypenguins", "0xbd3531da5cf5857e7cfaa92426877b022e612cf8"),
  reviewed("Mutant Ape Yacht Club", "mutant-ape-yacht-club", "0x60e4d786628fea6478f785a6d7e704777c86a7c6"),
  reviewed("Argonauts", "argonauts", "0x387c41b0b2f1128de44db1bcf8baad085f26392c"),
  reviewed("Azuki", "azuki", "0xed5af388653567af2f388e6224dc7c4b3241c544"),
  reviewed("Lil Pudgys", "lilpudgys", "0x524cab2ec69124574082676e6f654a18df49a048"),
  reviewed("JPEGZ", "jpegz", "0x9c0da87bbbe41a813461422e0521bc12f5386e28"),
  reviewed("Identity MD", "identitymd", "0x0000ec93127baa929e58e97dd0095a2bfb38ec1d"),
  reviewed("Doodles", "doodles-official", "0x8a90cab2b38dba80c64b7734e58ee1db38b8992e"),
  reviewed("Otherdeed Expanded", "otherdeed-expanded", "0x790b2cf29ed4f310bf7641f013c65d4560d28371"),
  // Allowed on the owner's word on 6 December 2026 (release 0.1.1) and built in from release 0.1.2.
  reviewed("Meebits", "meebits", "0x7bd29408f11d2bfc23c34f18275bbf23bb716bc7"),
];

export const maxOperatorReviews = 100;

/** An OpenSea collection slug as an operator's review may name it: the one rule, used wherever a slug is checked. */
export const OPENSEA_SLUG = /^[a-z0-9][a-z0-9_-]{0,59}$/;

/**
 * The built-in collections, then the Ethereum ERC-721s the operator names in their own configuration. An
 * entry for a contract that is built in is left out and the built-in details are used, so settings stored
 * before a release built a collection in (Meebits, from 0.1.2) keep working.
 */
export function reviewedCollections(raw?: string): NewCollection[] {
  const result = [...builtIn];
  if (!raw?.trim()) return result;
  const builtInAddresses = new Set(builtIn.map(pin => pin.address));
  const error = () => new Error("MARKET_REVIEWED_COLLECTIONS must contain distinct reviewed Ethereum ERC-721 addresses, names and OpenSea slugs.");
  let records: unknown;
  try { records = JSON.parse(raw); } catch { throw error(); }
  if (!Array.isArray(records) || records.length > maxOperatorReviews) throw error();
  const excluded = new Set([...SHARED_CONTRACTS, ...Object.keys(COMPROMISED_CONTRACTS), ...PINNED.map(pin => pin.address)]);
  for (const item of records) {
    const address = typeof item?.address === "string" ? item.address.toLowerCase() : "";
    if (builtInAddresses.has(address)) continue;
    const { name, openseaSlug } = item ?? {};
    if (!/^0x[0-9a-f]{40}$/.test(address) || /^0x0{40}$/.test(address) || excluded.has(address) ||
        typeof name !== "string" || !name.trim() || name.length > 100 ||
        typeof openseaSlug !== "string" || !OPENSEA_SLUG.test(openseaSlug) ||
        result.some(pin => pin.address === address || pin.openseaSlug === openseaSlug)) throw error();
    result.push(reviewed(name.trim(), openseaSlug, address));
  }
  return result;
}

/**
 * Sepolia has no built-in list of ours and no OpenSea: the operator names each test collection in
 * their own settings (MARKET_REVIEWED_COLLECTIONS, the settings' `reviews`), with its address and a
 * name, and an empty OpenSea slug, because there is none to be had. The page path comes from the
 * name. Naming a collection is the operator's choice of it, as an extra Ethereum entry is: images
 * are fetched and served only for collections named here (rule 5).
 */
export function namedTestCollections(raw: string | undefined, chainId: number): NewCollection[] {
  const error = () => new Error("MARKET_REVIEWED_COLLECTIONS must name each Sepolia collection once, with its address, a name and an empty OpenSea slug.");
  if (!raw?.trim()) return [];
  let records: unknown;
  try { records = JSON.parse(raw); } catch { throw error(); }
  if (!Array.isArray(records) || records.length > maxOperatorReviews) throw error();
  const excluded = new Set([...SHARED_CONTRACTS, ...Object.keys(COMPROMISED_CONTRACTS)]);
  const result: NewCollection[] = [];
  for (const item of records) {
    const address = typeof item?.address === "string" ? item.address.toLowerCase() : "";
    const { name, openseaSlug } = item ?? {};
    if (!/^0x[0-9a-f]{40}$/.test(address) || /^0x0{40}$/.test(address) || excluded.has(address) ||
        typeof name !== "string" || !name.trim() || name.length > 100 || openseaSlug !== "" ||
        result.some(pin => pin.address === address)) throw error();
    result.push({ name: name.trim(), address, chainId, standard: "erc721", status: "verified", origin: "pinned", openseaSlug: null });
  }
  return result;
}
