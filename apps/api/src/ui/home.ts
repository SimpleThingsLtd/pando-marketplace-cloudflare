import { collectionRow } from "../../public/render.js";
import type { CollectionRecord } from "../collections.ts";

export function renderHome(collections: CollectionRecord[], operator = false): string {
  const rows = collections.map((c) => collectionRow(c)).join("");
  return `<section class="intro">
<h1>Every NFT listing, one book</h1>
<p>${operator ? "Browse the collections offered on this marketplace. Prices include marketplace and venue fees before gas." : "Listings from OpenSea, NFTX, the CryptoPunks contract and Pando’s own book, merged for each collection and ranked by what you pay. The fee is already in every price."}</p>
</section>
<div class="find">
<input type="search" id="find" placeholder="Find a collection or address" autocomplete="off" spellcheck="false" aria-label="Find a collection">
<output id="found" for="find">${collections.length} ${collections.length === 1 ? "collection" : "collections"}</output>
</div>
<div class="rows" id="rows">
<div class="rows-head" aria-hidden="true"><span>Collection</span><span>Best price here</span><span>Cheapest on</span><span>Listed</span><span>7-day volume</span></div>
${rows || `<p class="empty">No collections yet. The first ones are added within a minute of a deploy.</p>`}
</div>
${operator ? "" : '<p class="after">These are the first collections. Adding any collection by its contract address comes next.</p>'}`;
}
