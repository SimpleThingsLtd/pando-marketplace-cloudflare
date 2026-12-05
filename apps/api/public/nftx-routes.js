import { nftxRoutes } from "./nftx-routes-data.js";

/** Find a rehearsed route for this collection, pool and direction. */
export function nftxRoutesFor(chainId, collection, direction) {
  if (chainId !== 1) return [];
  const address = collection.toLowerCase();
  return nftxRoutes.filter((route) => route.collection === address && route[direction].enabled);
}
