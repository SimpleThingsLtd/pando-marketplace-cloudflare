import { operatorVenueCopy } from "../../public/listing-review.js";
import { esc } from "../../public/render.js";
import type { OperatorMarket } from "../env.ts";
import { chainOf, shownCurrency, siteChain } from "../../public/chains.js";
import { reviewedCollectionsPhrase } from "../chain.ts";

/** "Reviewed Ethereum ERC-721 collections only." on Ethereum, as it always read; on another chain, that chain's own. */
const onlyHere = () => siteChain() === 1 ? "Reviewed Ethereum ERC-721 collections only." : `Only the ERC-721 collections this site lists on the ${chainOf(siteChain())?.name}.`;

interface Endpoint {
  id: string;
  verb: "GET" | "POST" | "WS";
  path: string;
  summary: string;
  params?: [name: string, meaning: string][];
  /** A request body, shown in the example. */
  body?: unknown;
  /** GET examples can be run from the page. */
  runnable?: boolean;
  navLabel?: string;
}

interface Group {
  id: string;
  title: string;
  intro?: string;
  endpoints: Endpoint[];
}

export interface DocsSample {
  chainId: number;
  address: string;
  slug: string;
  tokenId: string;
}

const SELLER = "0x1111111111111111111111111111111111111111";
const BUYER = "0x2222222222222222222222222222222222222222";
const HASH = `0x${"ab".repeat(32)}`;

export interface DocsExtras {
  brand?: string;
  shortName?: string;
  feeBasics?: string;
  readBasics?: string;
  itemVenues?: string;
  intros?: Record<string, string>;
  endpoints?: Record<string, Partial<Endpoint>>;
  extraFills?: Endpoint[];
  beforeImages?: Group[];
  afterImages?: Group[];
}

function groups(s: DocsSample, market: OperatorMarket | undefined, extras: DocsExtras): Group[] {
  const { native, openSea, v2, v4, nftx, externalFee } = operatorVenueCopy(market?.venues);
  const brand = extras.shortName ?? "this marketplace";
  const orderLabel = extras.shortName ?? "marketplace";
  const pool = v4 ? "v4" : "v2-174";
  const poolVersions = [v2 && "V2", v4 && "V4"].filter(Boolean).join(" and ");
  const col = `/v1/collections/${s.chainId}/${s.address}`;
  return [
    {
      id: "collections",
      title: "Collections",
      intro: ["The collection response lists supported purchase routes.", externalFee].filter(Boolean).join(" "),
      endpoints: [
        {
          id: "list-collections",
          verb: "GET",
          path: "/v1/collections?limit=5",
          summary: `Every collection on ${brand}, highest 7-day volume first, each with its floor from the merged book.`,
          params: [
            ["limit", "1 to 100. Default 50."],
            ["cursor", "nextCursor from the previous page."],
            ["q", "Match on name, slug or contract address."],
          ],
          runnable: true,
        },
        {
          id: "get-collection",
          verb: "GET",
          path: col,
          summary: !openSea
            ? "One collection by chain id and contract address. The floor is the cheapest current price from the enabled venues. A null price is unavailable."
            : "One collection by chain id and contract address. comparison.openSeaFloor is the cheapest OpenSea listing in the last successful feed read, valid for at most three minutes. comparison.bestHere is the cheapest current listing or usable one-NFT pool quote. Both carry takerWei as decimal wei, currency, source and expiresAt in Unix seconds. A null price is unavailable.",
          runnable: true,
        },
        {
          id: "get-collection-by-slug",
          verb: "GET",
          path: `/v1/collections/${s.slug}`,
          summary: "The same collection by its slug, for when a person is typing.",
          runnable: true,
        },
      ],
    },
    {
      id: "book",
      title: "The book",
      intro:
        "Each collection has an order book for the enabled venues. The lowest current price comes first.",
      endpoints: [
        {
          id: "depth",
          verb: "GET",
          path: `${col}/depth?limit=5`,
          summary: [
            "Lists asks by total cost and bids by net proceeds before gas. best.collectionBid covers the whole collection.",
            nftx && "NFTX estimates expire and need a fresh purchase or sale simulation.",
            native && "New listings and offers made here carry the configured fee.",
          ].filter(Boolean).join(" "),
          params: [["limit", "Entries per side, 1 to 200. Default 25."]],
          runnable: true,
        },
        {
          id: "live",
          verb: "WS",
          path: `${col}/ws`,
          summary: "A WebSocket. It sends the current depth on connect, then the new depth each time the book changes. Send the text ping and it answers pong.",
        },
        {
          id: "tokens",
          verb: "GET",
          path: `${col}/tokens?limit=50`,
          summary: "Minted NFTs in numeric token-ID order. Each page includes known ownership, indexed listings and traits, and finalized indexing progress. Unlisted items have permanent token pages.",
          params: [
            ["cursor", "The decimal nextCursor from the previous page."],
            ["owner", !native ? "Filter by holder address." : `Filter by holder address. Add offers=1 to find tokens with ${orderLabel} offers.`],
            ["traitType, traitValue", "Use both to filter by an indexed trait."],
          ],
          runnable: true,
        },
        {
          id: "token",
          verb: "GET",
          path: `${col}/tokens/${s.tokenId}`,
          summary: "One token by its exact decimal ID. A missing token returns 404 when absence is established. An unresolved lookup returns 503.",
          runnable: true,
        },
        {
          id: "hub-offers",
          verb: "GET",
          path: `${col}/offers?tokenId=${s.tokenId}`,
          summary: `Live ${orderLabel} offers (signed here, paid in ${shownCurrency("WETH")}), best for the seller first, with the ${orderLabel} fee, any creator royalty and the seller's proceeds. scope is collection (any NFT), tokens (any NFT with one trait, signed for a Merkle root), or token (one NFT, signed for its exact tokenId). With tokenId, covers says whether that NFT can be sold into each offer. ${onlyHere()}`,
          params: [["tokenId", "Optional. A decimal token ID to check each offer against."]],
          runnable: true,
        },
        {
          id: "hub-offer-traits",
          verb: "GET",
          path: `${col}/offers/traits`,
          summary: `The traits a ${orderLabel} offer can be made for, each with how many NFTs carry it. complete is false until every NFT's traits have been read; offers for one trait are refused until then, so a trait always names an exact set.`,
          runnable: true,
        },
        {
          id: "items",
          verb: "GET",
          path: `${col}/items?limit=5`,
          summary: [
            nftx ? "Lists NFTs for sale and in NFTX pools, cheapest first." : "Lists NFTs for sale, cheapest first.",
            nftx && "Pool inventory carries an estimate while a current quote is available. A purchase needs a fresh quote.",
            "Items include venue and traits. Facets count matching items for each venue and trait.",
          ].filter(Boolean).join(" "),
          params: [
            ["venue", `Comma-separated: ${extras.itemVenues ?? market?.venues.join(", ") ?? "native"}.`],
            ["trait", "Type:Value, repeatable. Values of one type are alternatives; different types must all match. Items whose traits are unread never match."],
            ["q", "Words to match: a whole number matches a token ID exactly; any word matches trait text. Up to 100 characters."],
            ["like", "A token ID. Orders the list by how closely each NFT's traits match that token's: most trait values shared first, then rarer shared values, then cheapest. Values that only say a trait is missing (\"None\") are not counted. Each item gains match: matched of of trait values, and score (0 to 1, weighted by rarity). NFTs sharing no trait, or not yet read, are left out."],
            ["limit", "Items per page, 1 to 1000. Default 100."],
            ["cursor", "The nextCursor from the previous page."],
          ],
          runnable: true,
        },
        {
          id: "traits",
          verb: "GET",
          path: `${col}/traits`,
          summary: !openSea
            ? "Indexed traits as [type, value] pairs by token ID. read, pending and failed report progress for reviewed collections."
            : "Traits of every NFT that is listed or held by a pool, as [type, value] pairs by token ID. Read from each token's own metadata (OpenSea's copy where the metadata is on IPFS, which Workers cannot reach), for reviewed collections only, a few dozen tokens a minute. read, pending and failed say how far that has got.",
          runnable: true,
        },
        {
          id: "liquidity",
          verb: "GET",
          path: `${col}/liquidity`,
          summary: `NFTX ${poolVersions} inventory counts and indicative spot prices. Each pool reports its latest one-NFT quote, its expiry and whether it can be used to compare prices. Inventory, quotes and curves share a revision.`,
          params: [["include", "tokens, curves, or both separated by a comma. tokens adds every pool's token IDs, keyed by pool id; curves adds the buy curves the quotes were built from (only for pools whose quote may price them now). Every answer carries revision, which changes with each publication."]],
          runnable: true,
        },
        {
          id: "pool-tokens",
          verb: "GET",
          path: `${col}/liquidity/${pool}/tokens?limit=100`,
          summary: "Individual NFTs held by a pool. Use a pool id from the liquidity response and pass nextCursor to continue while hasMore is true.",
          params: [["limit", "Tokens per page, 1 to 100. Default 100."], ["cursor", "The opaque nextCursor from the previous page."]],
          runnable: true,
        },
        {
          id: "pool-impact",
          verb: "GET",
          path: `${col}/liquidity/${pool}/impact?quantity=2`,
          summary: [
            `Basket estimates for ${reviewedCollectionsPhrase()} with NFTX ${poolVersions} pools. Returns the basket cost and the next NFT’s marginal cost.`,
            v2 && "V2 includes swap and target-redemption fees.",
            v4 && "V4 includes the cost of swapping for collection tokens for floor redemption.",
            "The estimate excludes gas. A purchase needs a fresh check for the selected NFTs.",
          ].filter(Boolean).join(" "),
          params: [["quantity", "NFTs selected from this pool, 0 to 100, bounded by available inventory. Default 0. Use a pool id from the liquidity response."]],
          runnable: true,
        },
        {
          id: "activity",
          verb: "GET",
          path: `${col}/activity?type=sale&limit=5`,
          summary: "Sales, mints, transfers and burns, newest first. The book reads the chain and follows it three blocks behind. The index reports how far it has read.",
          params: [
            ["type", "Comma-separated: sale, mint, transfer, burn. Default: all four."],
            ["tokenId", "Only this token's events."],
            ["since", "Unix seconds. Nothing older."],
            ["limit", "Events per page, 1 to 1000. Default 50."],
            ["cursor", "The nextCursor from the previous page (an event id, blockNumber:logIndex)."],
          ],
          runnable: true,
        },
        {
          id: "floor-history",
          verb: "GET",
          path: `${col}/floor-history?range=7d`,
          summary: `The floor (what the cheapest NFT cost a buyer, after venue fees) and the best collection-wide offer (net to a seller), as the book recorded them: one point each time either changed, and at least one an hour. before is the record in force at the start of the range. A listing is signed off chain, so nothing earlier than recordingSince can be read back. ${shownCurrency("ETH")} and ${shownCurrency("WETH")} are counted 1:1.`,
          params: [["range", "1d, 7d, 30d or 90d. Default 7d."]],
          runnable: true,
        },
        {
          id: "stats",
          verb: "GET",
          path: `${col}/stats`,
          summary: "How many orders the book holds and how quickly events reach it, as percentiles in milliseconds.",
          runnable: true,
        },
      ],
    },
    {
      id: "wallets",
      title: "Wallets",
      intro: "Read a wallet’s holdings from the collection books. The address is public and the page /w/{address} shows the same information.",
      endpoints: [
        {
          id: "wallet",
          verb: "GET",
          path: `/v1/wallets/${SELLER}?limit=5`,
          summary: [
            "Returns holdings, the collection floor and best collection offer, and the last sale for each held NFT. The response identifies books and offer feeds that could not be read.",
            native ? "Includes the maker’s listings and offers made here." : "Includes orders the maker can still cancel.",
            openSea && "Includes the maker’s cheapest known OpenSea listing for each NFT.",
          ].filter(Boolean).join(" "),
          params: [
            ["limit", "NFTs per collection, 1 to 100. Default 24."],
            ["collection", "A contract address: only that collection."],
            ["cursor", "With collection: the nextCursor (a token ID) from the previous page. Each collection's next is the full URL."],
          ],
          runnable: true,
        },
      ],
    },
    {
      id: "listings",
      title: "Listings",
      intro: !openSea
        ? `A listing made here is a Seaport 1.6 order. Its price includes the configured fee and any royalty reported by the collection. Prepare the order, then submit the signature. ${onlyHere()}`
        : `A listing made here is a standard Seaport 1.6 order through OpenSea's conduit. Its payment lines are the seller's proceeds, the ${orderLabel} fee and, when the collection's royaltyInfo reports one, the creator royalty, exactly that amount to exactly that recipient, all inside the listed price. Listing is two calls: prepare, then submit the signature. ${onlyHere()}`,
      endpoints: [
        {
          id: "prepare-listing",
          verb: "POST",
          path: `${col}/listings/prepare`,
          summary: `Checks that the seller holds the NFT, reads their Seaport counter and the creator royalty for this NFT at this price, and returns the amounts (${orderLabel} fee, creator amount and recipient, seller proceeds) with either the approval transaction to send first or the typed data to sign. A royalty read that fails asks for a retry; an implausible one holds the collection.`,
          body: { seller: SELLER, tokenId: s.tokenId, priceWei: "1000000000000000000", durationSeconds: 604800 },
        },
        {
          id: "submit-listing",
          verb: "POST",
          path: `${col}/listings/submit`,
          summary: `Puts the signed order on the book once the signature, holder and approval check out and every payment line is the one ${brand} builds now, each in its role (seller, ${orderLabel} fee, creator).`,
          body: { route: "seaport", order: "the typedData.message from prepare", signature: "0x…" },
        },
        {
          id: "submit-listing-older",
          verb: "POST",
          path: `${col}/listings`,
          summary: "The older submit URL: the same { order, signature } goes through exactly the checks of listings/submit, and the answer is that route's. The older listings/build is retired (410); use listings/prepare.",
          body: { order: "the typedData.message from prepare", signature: "0x…" },
        },
      ],
    },
    {
      id: "fills",
      title: "Fills",
      intro:
        `The purchase quote simulates the chosen NFTs for the buyer on ${siteChain() === 1 ? "Ethereum" : `the ${chainOf(siteChain())?.name}`}. The buyer reviews and submits each transaction in their wallet.`,
      endpoints: [
        {
          id: "purchase-quote",
          verb: "POST",
          path: `${col}/purchases/quote`,
          summary: [
            `Simulates a purchase and returns an unsigned transaction, its maximum spend and its expiry. The buyer needs enough ${shownCurrency("ETH")} for the maximum and gas.`,
            openSea && "For OpenSea, pass source opensea, a token ID and the order hash.",
            native && "For a listing made here, pass source native, a token ID and the order hash.",
            nftx && "For NFTX, choose a supported pool from capabilities.nftxPurchasePoolIds and pass the token IDs.",
          ].filter(Boolean).join(" "),
          body: { tokenIds: [s.tokenId], buyer: BUYER, ...(openSea || native
              ? { source: openSea ? "opensea" : "native", orderHash: HASH } : { source: "nftx", poolId: pool }) },
        },
        {
          id: "fill-native",
          verb: "POST",
          path: `${col}/fills/native`,
          summary: `The transaction that buys one of ${brand}'s own listings. Withheld when the collection's creator royalty for that NFT at that price no longer matches the line the seller signed; the seller must then cancel and sign again.`,
          body: { orderHash: HASH, fulfiller: BUYER },
        },
        ...(extras.extraFills ?? []),
      ],
    },
    ...(extras.beforeImages ?? []),
    {
      id: "images",
      title: "Images",
      intro:
        `Token images are read from the chain once, stored, and served from here. They are served only for collections ${brand} has reviewed.`,
      endpoints: [
        {
          id: "token-image",
          verb: "GET",
          path: `/img/${s.chainId}/${s.address}/${s.tokenId}`,
          summary: "A token's image. Add ?size=full for the original; the default is a smaller copy when one was made.",
        },
        {
          id: "collection-image",
          verb: "GET",
          path: `/img/${s.chainId}/${s.address}`,
          summary: "The collection's own picture.",
        },
      ],
    },
    ...(extras.afterImages ?? []),
  ];
}

const ERRORS: [type: string, status: string, meaning: string][] = [
  ["invalid_request", "400", "A parameter is missing or malformed. param names it."],
  ["unauthorized", "401", "The route needs a token and did not get the right one."],
  ["not_found", "404", "No such collection, listing or image."],
  ["unprocessable", "422", "The request is well formed but cannot be carried out, such as a signature that does not match."],
  ["upstream_error", "502", "A source this marketplace depends on failed."],
  ["not_configured", "503", "This deployment is missing a setting the route needs."],
  ["rate_limited", "429", "Too many requests needing a fresh chain read (pool estimates, purchase quotes) from one address this minute. Retry-After says when to try again."],
  ["internal_error", "500", "A fault on our side. Quote the Request-Id."],
];

function example(origin: string, e: Endpoint): string {
  const url = origin + e.path;
  if (e.verb === "WS") return `wscat -c ${url.replace(/^http/, "ws")}`;
  if (e.verb === "GET") return `curl ${url}`;
  return `curl ${url} \\\n  -H 'content-type: application/json' \\\n  -d '${JSON.stringify(e.body)}'`;
}

function endpoint(origin: string, e: Endpoint): string {
  const shown = example(origin, e);
  const params = e.params
    ? `<div class="scroll"><table class="params"><tbody>${e.params.map(([n, m]) => `<tr><td>${esc(n)}</td><td>${esc(m)}</td></tr>`).join("")}</tbody></table></div>`
    : "";
  const run = e.runnable
    ? `<button class="btn primary" type="button" data-run="${esc(e.path)}">Run it</button>`
    : "";
  return `<article class="ep" id="${e.id}">
<div class="sig"><span class="verb verb-${e.verb.toLowerCase()}">${e.verb}</span><span>${esc(e.path.split("?")[0])}</span></div>
<p>${esc(e.summary)}</p>
${params}
<pre class="code wrapline" style="margin-top:12px"><code>${esc(shown)}</code></pre>
<div class="bar">${run}<button class="btn" type="button" data-copy="${esc(shown)}">Copy</button><span class="timing" role="status"></span></div>
<pre class="code out wrapline" hidden></pre>
</article>`;
}

export function renderDocs(origin: string, sample: DocsSample, market?: OperatorMarket, extras: DocsExtras = {}): string {
  const { native, nftx, externalFee } = operatorVenueCopy(market?.venues);
  const name = extras.shortName ?? "this marketplace";
  const all = groups(sample, market, extras).filter(g => !market || native || g.id !== "listings");
  for (const g of all) {
    g.intro = extras.intros?.[g.id] ?? g.intro;
    if (market) g.endpoints = g.endpoints.filter(e => (native || !["hub-offers", "hub-offer-traits", "fill-native"].includes(e.id)) &&
      (nftx || !["liquidity", "pool-tokens", "pool-impact"].includes(e.id)));
    g.endpoints = g.endpoints.map(e => ({ ...e, ...extras.endpoints?.[e.id] }));
  }
  const nav = [
    `<b>Start here</b><a href="#basics">Basics</a><a href="#errors">Errors</a>`,
    ...all.map((g) => `<b>${esc(g.title)}</b>${g.endpoints.map((e) => `<a href="#${e.id}">${esc(navLabel(e))}</a>`).join("")}`),
  ].join("");

  // The page's two columns may be no wider than the screen: a grid item's
  // smallest width is otherwise its longest unbroken line, which made the
  // page scroll sideways on a phone. Examples wrap rather than run past the
  // edge (Copy takes them as written), and so do an address or URL in a
  // sentence. Inline styles because these hold for every design.
  return `<div class="docs">
<nav class="docs-nav" aria-label="API reference" style="min-width:0">${nav}</nav>
<div style="min-width:0">
<h1>API reference</h1>
<p class="lede">${extras.brand ?? "This marketplace"} is an API first. This site is one client of it: every page is built from the calls below, and each example here runs against the live book.</p>

<section id="basics">
<h2>Basics</h2>
<p>The base URL is <code style="overflow-wrap:anywhere">${esc(origin)}</code>. Reads need no key. Requests and responses are JSON.</p>
<ul>
<li>A collection is named by its chain id and contract address, as in <code style="overflow-wrap:anywhere">${sample.chainId}/${esc(sample.address)}</code>.</li>
<li>Amounts are wei, as decimal strings, in fields ending in <code>Wei</code>. They are never floating-point numbers.</li>
${extras.brand || nftx ? `<li>NFTX liquidity prices are indicative spot prices before redemption fees, price impact and gas. A pool's inventory count does not mean all its NFTs can be bought for the displayed unit price. A purchase needs a fresh quote for the selected tokens and quantity.</li>` : ""}
<li>${extras.feeBasics ?? [
  "<code>priceWei</code> is the maker’s price.",
  native && "New listings and offers made here pay the configured fee inside that price.",
  externalFee, "Each purchase quote gives the buyer a maximum spend before gas.",
].filter(Boolean).join(" ")}</li>
<li>Lists come as <code>{ "object": "list", "data": [], "hasMore": false, "nextCursor": null }</code>. Pass <code>nextCursor</code> back as <code>cursor</code> for the next page.</li>
<li>Every response carries a <code>Request-Id</code> header. <code>Server-Timing</code> says how long ${esc(name)} spent on it.</li>
<li>${extras.readBasics ?? "Marketplace reads use the operator’s current collections and enabled venues."} For a live book, use the WebSocket.</li>
</ul>
</section>

<section id="errors">
<h2>Errors</h2>
<p>A failed request answers with a status code and one shape:</p>
<pre class="code wrapline"><code>{
  "error": {
    "type": "invalid_request",
    "message": "expected a 20-byte hex address",
    "param": "collection"
  }
}</code></pre>
<div class="scroll"><table class="params" style="margin-top:12px"><tbody>${ERRORS.map(([t, s, m]) => `<tr><td>${t}</td><td>${s}. ${esc(m.replace("this marketplace", name))}</td></tr>`).join("")}</tbody></table></div>
</section>

${all
  .map(
    (g) => `<section id="${g.id}">
<h2>${esc(g.title)}</h2>
${g.intro ? `<p>${esc(g.intro)}</p>` : ""}
${g.endpoints.map((e) => endpoint(origin, e)).join("")}
</section>`,
  )
  .join("")}
</div>
</div>`;
}

function navLabel(e: Endpoint): string {
  const labels: Record<string, string> = {
    "list-collections": "List collections",
    "get-collection": "Get a collection",
    "get-collection-by-slug": "Get by slug",
    depth: "Depth",
    live: "Live updates",
    items: "Items, filtered",
    traits: "Traits",
    liquidity: "NFTX pools",
    activity: "Activity",
    "floor-history": "Floor history",
    "pool-tokens": "Pool inventory",
    stats: "Book statistics",
    "build-listing": "Build a listing",
    "submit-listing": "Submit a listing",
    "fill-native": "Fill a marketplace listing",
    "purchase-quote": "Quote a purchase",
    "token-image": "Token image",
    "collection-image": "Collection image",
  };
  return e.navLabel ?? labels[e.id] ?? e.id;
}
