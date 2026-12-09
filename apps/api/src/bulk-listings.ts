import { buildBulkOrders, COMPROMISED_CONTRACTS, compromisedIn, OrderComponentsSchema } from "@hub/shared";
import { z } from "zod";
import { type CollectionRecord } from "./collections.ts";
import { type Env, siteChainId } from "./env.ts";
import { ListingError, ListingInput, listingRoute, prepareListingOrder, submitListing } from "./listings.ts";
import { AdmissionUnavailable } from "./order-admission.ts";
import { PurchaseUnavailable } from "./purchases.ts";

const walletSignature = z.string().regex(/^0x(?:[0-9a-fA-F]{128}|[0-9a-fA-F]{130})$/).transform(s => s as `0x${string}`);
export const BulkListingBuild = z.object({
  seller: ListingInput.shape.seller,
  listings: ListingInput.omit({ seller: true }).extend({ collection: ListingInput.shape.seller }).array().min(1).max(100),
});
export const BulkListingSubmit = z.object({
  orders: OrderComponentsSchema.array().min(1).max(100),
  signature: walletSignature,
});

type Lookup = (collection: string) => Promise<CollectionRecord | null>;

async function reviewed(lookup: Lookup, collection: string) {
  if (Object.hasOwn(COMPROMISED_CONTRACTS, collection.toLowerCase())) throw new ListingError("Hub listings are unavailable for this collection.");
  const record = await lookup(collection.toLowerCase());
  if (!record || !listingRoute(record)) throw new ListingError("Hub listings are unavailable for this collection.");
  return record;
}

function reason(error: unknown) {
  if (error instanceof ListingError || error instanceof PurchaseUnavailable || error instanceof AdmissionUnavailable) return error.message;
  return "The chain or book could not be read to check this listing. Try again.";
}

export async function buildBulkListings(env: Env, lookup: Lookup, body: z.infer<typeof BulkListingBuild>) {
  const seen = new Set<string>();
  const selected = new Map<string, number>();
  for (const { collection } of body.listings) selected.set(collection, (selected.get(collection) ?? 0) + 1);
  const approvals = new Map<string, NonNullable<Awaited<ReturnType<typeof prepareListingOrder>>["approval"]>>();
  const listings = [];
  const orders = [];
  for (const input of body.listings) {
    const id = `${input.collection}:${input.tokenId}`;
    if (seen.has(id)) throw new ListingError(`NFT ${id} was selected twice.`);
    seen.add(id);
    try {
      const record = await reviewed(lookup, input.collection);
      const prepared = await prepareListingOrder(env, record, { ...input, seller: body.seller }, selected.get(input.collection)!);
      if (prepared.approval) approvals.set(input.collection, prepared.approval);
      orders.push(prepared.typedData.message);
      listings.push({ collection: input.collection, tokenId: input.tokenId, ...prepared.amounts });
    } catch (error) {
      throw new ListingError(`${id}: ${reason(error)}`);
    }
  }
  return {
    listings, approvals: [...approvals.values()],
    ...(!approvals.size ? { orders, typedData: buildBulkOrders(siteChainId(env), orders).typedData } : { orders: null, typedData: null }),
  };
}

export async function submitBulkListings(env: Env, lookup: Lookup, body: z.infer<typeof BulkListingSubmit>) {
  // The site's one chain: a bulk signature made for another chain's Seaport domain does not verify here.
  const bulk = buildBulkOrders(siteChainId(env), body.orders);
  const results = [];
  for (const [index, order] of body.orders.entries()) {
    const item = order.offer[0]!;
    const collection = item.token.toLowerCase();
    const identity = { index, collection: Object.hasOwn(COMPROMISED_CONTRACTS, collection) ? null : collection, tokenId: item.identifierOrCriteria };
    try {
      if (compromisedIn(JSON.stringify(order)).length) throw new ListingError("The order names a compromised contract.");
      const record = await reviewed(lookup, collection);
      const listing = await submitListing(env, record, { route: "seaport", order, signature: bulk.signatureAt(index, body.signature) });
      results.push({ ...identity, ok: true as const, listing });
    } catch (error) {
      results.push({ ...identity, ok: false as const, reason: reason(error) });
    }
  }
  return { results };
}
