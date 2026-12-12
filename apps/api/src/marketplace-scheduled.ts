import { chainHasVenue } from "../public/chains.js";
import { type CollectionRecord, syncConfigOf } from "./collections.ts";
import { bookFor, collectionKey, type Env, publicMessage, registryFor } from "./env.ts";
import { fetchCollection } from "./sources/opensea.ts";

export async function configureBooks(env: Env, data: CollectionRecord[]) {
  const started = await Promise.allSettled(
    data.map(async (record) => {
      const book = bookFor(env, { chainId: record.chainId, collection: record.address });
      if (record.status === "hidden") return book.unconfigure(env.operatorMarket?.registryName);
      await book.configure(syncConfigOf(record), env.operatorMarket?.registryName);
      return env.FORCE_TESTING === "true" ? book.sync() : undefined;
    }),
  );
  const failed = started.filter((result) => result.status === "rejected").length;
  if (failed > 0) console.warn(`${failed} of ${data.length} books could not be configured`);
}

/**
 * The once-only read of each selected collection's description, picture and supply, retried
 * after ten minutes while it fails. A visitor's request may call it: the registry gives out
 * each try in one call.
 */
export async function seedOperatorDescriptions(env: Env, now: number, collection?: string) {
  const registry = registryFor(env);
  const retryMs = 10 * 60_000;
  const failed: Record<string, string> = {};
  let attempted = false;
  for (const pin of env.operatorMarket?.pins ?? []) {
    // A collection with no OpenSea slug, or on a chain OpenSea does not serve (Sepolia), has nothing to read there.
    if (collection && pin.address !== collection) continue;
    if (!pin.openseaSlug || !chainHasVenue(pin.chainId, "opensea")) continue;
    const key = collectionKey({ chainId: pin.chainId, collection: pin.address });
    const note = `operator:description:${key}`;
    // One reservation in the registry: a visitor's request can start this, and two that arrive
    // together must not both spend a read on the operator's OpenSea key.
    if (!await registry.reserveNote(note, now, retryMs)) continue;
    attempted = true;
    try {
      const info = await fetchCollection(env, pin.openseaSlug!);
      if (info.contracts.some(contract => contract.chain === "ethereum" && contract.address === pin.address)) {
        await registry.upsert({ ...pin, description: info.description, imageSource: info.imageUrl, totalSupply: info.totalSupply });
        await registry.setNote(note, "done");
      }
    } catch (error) {
      failed[pin.name] = publicMessage(error);
    }
  }
  if (attempted) console.log("registry seeded", JSON.stringify({ pinned: { added: [], failed }, volume: "off" }));
}

/** The operator registry already seeds reviewed identities on its first read. */
export async function runOperatorScheduled(env: Env, now: number) {
  await seedOperatorDescriptions(env, now);
  const registry = registryFor(env);
  const { data } = await registry.list({ limit: 100, includeHidden: true });
  const addresses = env.operatorMarket?.addresses;
  await configureBooks(env, addresses ? data.filter(record => addresses.includes(record.address)) : data);
}
