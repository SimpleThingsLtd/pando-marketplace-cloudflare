# Operate your Cloudflare marketplace

## OpenSea's terms, in short

If you switch OpenSea on, your site reads it with your own key, created in your own name with your true intended use. By default it keeps OpenSea's data out of its API, removes or updates what OpenSea removes or changes, deletes anything OpenSea has not confirmed for 12 hours, and credits OpenSea in every footer. A fee above 0% with OpenSea on needs your declaration that you hold OpenSea's written permission for commercial use, which only OpenSea can give. Your `/setup` page's **OpenSea data** section holds the switches, a remove-now control for when OpenSea asks, and the log of every removal. See the docs page "OpenSea's terms".

## Running costs

Start with one collection. The [Workers Paid plan](https://developers.cloudflare.com/workers/platform/pricing/) starts at $5 per account per month. Before opening your site, set a budget with a stop time and check the [account-wide Durable Objects spending limit](https://developers.cloudflare.com/durable-objects/platform/spend-management/). Check existing usage first. Hitting this limit affects every Durable Object on the account, including order checks and deletion alarms. Enforcement can lag. Workers, storage, images, RPC and other services have separate costs or limits.

On Ethereum and Sepolia, first use can initialise every selected book. An upgrade can build indexes in existing books. Subsequent visits to a collection renew up to two minutes of market polling for that book. An open live connection with access to the full feed can keep it polling. When OpenSea is private, public API reads without access to that feed do not renew it. Away from an active market, stored results can be stale. Check the time and venue status before acting.

Use the collection's own metadata and pictures where you can. The site rechecks any OpenSea copies while active. Confirming a page of 200 unchanged names and pictures alone took 800 SQL writes in a local test. A collection with 10,000 items can take 50 such pages to check.

Expiry, cleanup and previously started work can continue after visitors leave. A crawler, tab or busy venue can keep costs high. Leave Cron Triggers empty. Changing a password or hiding a link does not cancel existing alarms. To pause ingestion, disable optional venues in your settings and verify the change. Keep expiry and removal work running. Turning off a venue does not revoke existing signatures.

Watch rows written and read per book, requests, duration and upstream quotas at the first complete reporting interval and again after a full day. Include setup and the first 12-hour cleanup. Compare projected usage with the allowance left for this account. Reduce active collections or disable the costly feed before your budget is reached. [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)

## Secure your custom domain

1. **HTTPS and HSTS.** Select your domain in Cloudflare and open **SSL/TLS → Edge Certificates**. Confirm HTTPS works across the zone, then enable **Always Use HTTPS**. Under **HTTP Strict Transport Security (HSTS)** choose **Enable HSTS → I understand → Next**, enable HSTS, start with **1 month** and save. Leave **Preload** off initially. Enable **Apply HSTS policy to subdomains** once every affected hostname reliably serves HTTPS. Check that HTTP redirects to HTTPS and that the HTTPS response carries `Strict-Transport-Security`. [Cloudflare HSTS settings](https://developers.cloudflare.com/ssl/edge-certificates/additional-options/http-strict-transport-security/)
2. **DNSSEC.** Open **DNS → Settings → DNSSEC → Enable DNSSEC**. Cloudflare Registrar publishes the parent DS automatically. If your registrar requires manual entry, copy the key tag, algorithm, digest type and digest from Cloudflare’s **DS record** dialog to the registrar’s DNSSEC settings. Once the status is **Active**, a public DNS lookup for your root domain should return the matching DS. [Cloudflare DNSSEC instructions](https://developers.cloudflare.com/dns/dnssec/#enable-dnssec)
3. **CAA.** Confirm the issuers for your edge, wildcard and other publicly trusted certificates. Under **DNS → Records → Add record**, choose **CAA**, use `@` for the root domain, **Flags** `0` and **TTL** **Auto**. Under **Tag**, choose **Only allow specific hostnames** (`issue`). Enter the issuer’s CAA value in **CA domain name**, save and repeat for each issuer. If you have a separate wildcard policy, choose **Only allow wildcards** (`issuewild`) for each permitted wildcard issuer. Check the published CAA records with a public DNS lookup. Universal SSL can add its own renewal issuers to that answer. [Cloudflare CAA instructions](https://developers.cloudflare.com/ssl/edge-certificates/caa-records/)

## Set up your collection

1. Enable R2 in your Cloudflare account before deploying. The Worker provisions its media bucket and three SQLite Durable Object namespaces. The Images binding can cost money past Cloudflare’s free allowance. Run one marketplace per Cloudflare account for now because two copies share the template’s per-visitor rate-limit namespaces.
2. In the builder, select Ethereum mainnet or Ink mainnet. Find a built-in collection by name or contract, choose the venues, and set a native-order fee from 0% to 1%. Enter your public fee wallet if the fee is above 0%. Space Poggers is available on Ethereum. You can select multiple Ethereum collections for separate books on one domain. Ink supports THINKERS_ by itself.
3. Deploy the standalone template into your own account. Use the builder’s deploy button or connect your own copy of `<the template repository>` to Workers Builds. Use the repository root and a current Node 22.x version, at least 22.18. Leave the build command empty and set the deploy command to `npm run deploy`. Disable preview builds or isolate them from production resources and credentials.
4. Save `MARKET_ADMIN_TOKEN` as a Worker runtime secret in **Settings → Variables and Secrets**. Generate it locally with `openssl rand -hex 32` and save it in a password manager. If you enable OpenSea, add your own `OPENSEA_API_KEY`. Set your own HTTPS Ethereum RPC as `RPC_URL` before mainnet trading. For THINKERS_ on Ink, the network, optional OpenSea feed, native orders, purchase and receipt RPC requirements are in the [Ink guide](marketplace-operator-ink.md). Deploy any changes to secrets.
5. Paste the new site address into the builder, or paste your settings code on your site at `/setup`. Leave public marketplace variables empty for this route. Review the complete fee wallet and the other settings, enter your token and store the settings. Claim promptly because a person holding the token can set the initial fee wallet. Read the five setup checks and choose **Open your marketplace**. Setup starts a first read of the selected collections.
6. For manual setup, including with JavaScript disabled, follow **Set up by hand in Cloudflare** on `/setup`. Put the generated public variables in your hosting dashboard and redeploy. The settings table below lists their meanings. Existing Vercel installations use project environment variables, Node 22 and their own Postgres database.

For paid data, add a Worker variable named `PANDO_DATA_PAYMENT_POLICY`. Confirm the provider’s recipient and payment network separately. Set `origin` to the same HTTPS origin as the data provider, `network` to `eip155:8453` (Base) or `eip155:84532` (Base Sepolia), `payTo` to that recipient’s full address, and `maxAmount` to the most you will authorize per request, in millionths of USDC. Enter these four fields as one JSON object. The paying wallet and account appear on the review screen before a signature.

You can run the marketplace without buying Pando data. Leave the optional provider settings empty to use this path. You remain responsible for your hosting, RPC and OpenSea service costs. To add indexed data, set `PANDO_DATA_ORIGIN` and `MARKET_ADMIN_TOKEN` in your hosting dashboard, then redeploy and open the data console from `/setup`.

To change stored settings, open **Change settings** on `/setup`. If an older deployment may still be reachable, change the admin token before setting the unlock. Copy the code from `/setup`, set it as `MARKET_SETUP_UNLOCK` in your hosting dashboard and redeploy. Open the new settings link from the builder and enter your admin token. Once you save, delete `MARKET_SETUP_UNLOCK` and redeploy. A restore from backup can bring back the record that an old code unlocks.

To add a fee later, make a new settings code containing a positive fee and your fee wallet, then follow **Change settings**. For a site using hosting variables, set both `FEE_BPS` and `FEE_RECIPIENT` in your hosting dashboard and redeploy.

On Cloudflare, a site with exactly one Ethereum collection opens on a landing page for that collection, which says only what a current read shows and when it is still reading. A design's `theme.json` can set `"home": "collection"` to open on the items instead. Your site's look lives in `themes/<design>/`; an update never replaces a design file you edited, and merges your edit with the release's change where it can. See the [design guide](marketplace-design.md).

To switch from hosting variables to stored settings, remove `MARKET_CHAIN_ID`, `MARKET_COLLECTIONS`, `MARKET_REVIEWED_COLLECTIONS`, `FEE_RECIPIENT` and `FEE_BPS`, then redeploy and claim. Stored settings take precedence over hosting variables.

Correct tokens return their try. Someone on your network address can use the five tries with wrong guesses and delay a settings change for up to ten minutes at a time. The limit resets when the window expires.

| Setting | Value |
| --- | --- |
| `MARKET_CHAIN_ID` | `1` for Ethereum mainnet or `57073` for Ink mainnet. |
| `MARKET_COLLECTIONS` | One built-in address, or a comma-separated list on Ethereum. Space Poggers is `0x4a8b01e437c65fa8612e8b699266c0e0a98ff65c`. Bastard Gan Punks V2 is `0x31385d3520bced94f77aae104b406994d8f2168c`. |
| `FEE_RECIPIENT` | Your public fee wallet on the selected network. Required when `FEE_BPS` is above `0`. At `0`, leave it unset or empty. |
| `FEE_BPS` | Whole basis points from 0 through 100. For example, 50 charges 0.5% on eligible orders signed in your marketplace. |
| `OPENSEA_API_KEY` | Your own server-side OpenSea API key. OpenSea-sourced fills carry zero marketplace fee. Check the commercial rights for your planned use. |
| `RPC_URL` | Set your own HTTPS Ethereum endpoint for mainnet trading. It must support contract reads, gas estimation and `eth_simulateV1` with transfer tracing. Browsing can use a shared public endpoint. |
| `DATABASE_URL` | On Vercel, your pooled Postgres connection string. Required for Ethereum, and for Ink purchase and receipt quotas, native orders or publishing indexed data. Cloudflare provisions its own storage. |

Trading wallets submit their own transactions. Eligible native orders carry the marketplace fee, if any, and applicable creator royalties. NFTX purchases and OpenSea fills carry zero marketplace fee. Pando's data price is independent of trading volume and pays a separately configured data recipient. Listings keep their signed fee and wallet until they expire, up to 30 days. Offers keep their signed fee. Your site can accept offers with no marketplace fee, or offers that pay the currently configured fee wallet.

## Buy from an Ethereum collection

Open **For sale** on Cloudflare or the collection table on Vercel. Search by token ID or select a venue. Each native listing keeps its own price and signed payout. OpenSea shows the lowest loaded fixed ETH and WETH asks separately for each token. Changing-price observations carry their currency and an OpenSea link. Use the venue links for WETH, changing prices and pools that require checkout on NFTX. Each venue has its own pages. An empty search on loaded pages can have more matches on later pages.

Choose **NFTX V4 listings** to see NFTs with individual venue terms, such as a multiple of the floor or an amount in a named currency contract's raw units. The token link opens the venue listing. **NFTX V4** shows the separate pool inventory. Both can have further pages. A failed read is labeled, and a later successful empty read can remove previously shown rows.

If a venue's next page expires or repeats, use its restart control. The marketplace reads that venue from the beginning and keeps the pages you loaded from other venues. A failed vault read can leave the collection total unknown while other vaults still show their holdings.

On Vercel, choose **Check pool prices**. Cloudflare checks prices when its collection book refreshes. Select two or more NFTs from a priced pool to see the estimated cost of the basket and what one more NFT would add. The comparison requires current holdings and expires within one minute. V2 includes targeted redemption and swap fees. V4 covers the collection-token swap, and individual NFTs can carry an additional redemption premium. The wallet review checks the selected tokens together and shows the exact ETH limit before gas.

Choose the NFTs for one collection. Selecting a different venue for the same token replaces its cart entry. Review shows each transaction’s maximum in ETH, with gas extra. Up to 20 eligible OpenSea and native listings can go through Seaport together. Selected NFTX tokens are grouped by pool, up to ten in a transaction. Changing pools requires another wallet confirmation. An unavailable Seaport listing can be left out of the quote, with its reason and a reduced maximum.

For Space Poggers, you can also let NFTX V2 vault 174 choose the NFTs. On Cloudflare use the **Random NFT** card. On Vercel choose **Check pool prices**, select a random quantity and add it to the cart. The estimate includes the random redemption and swap fees. The cart counts random quantities separately from named NFTs, and the wallet review gives each transaction’s spending limit. The receipt lists the token IDs delivered from the vault.

Each later wallet request needs a fresh simulation within its reviewed limit. To stop the sequence, choose **Pause after this purchase** on Cloudflare or **Pause later purchases** on Vercel. After a reload, reconnect and check any pending receipt before reviewing the remaining selections. If the wallet broadcast a purchase but the site lost its response, enter the transaction hash from the wallet. The receipt identifies which NFTs reached the buyer. Trading and receipt checks use the operator’s infrastructure and the buyer’s wallet.

If a receipt shows partial delivery, check the transaction in your wallet before reviewing the remaining items. In the same tab, the cart keeps the outstanding quantity after reload and applies each receipt once.

On Vercel, sellers can return to **Pending listing transactions** in the same browser tab after an interrupted approval or cancellation. On a phone, choose **Track listing transaction**. Reconnect the original wallet and check the saved transaction, or enter the hash from wallet activity if the response was lost. A cancellation remains accessible here after its listing disappears.

## Add a new collection

Space Poggers and Bastard Gan Punks V2 are in the Ethereum starter list. The separate [THINKERS_ setup](marketplace-operator-ink.md) enables an Ink mainnet market. The Ethereum Meebits contract was excluded under the project's prior-exploit rule after its launch mint incident; it is allowed from release 0.1.1 and built in from release 0.1.2.

### Set up Ethereum trading on your domain

On `/setup`, select **Ethereum mainnet**. If the collection is built in, select it and save the generated settings. For any other ERC-721, give its contract address, display name and lowercase OpenSea slug in the builder and tick that you chose it. The template does not confirm which contract is a collection's own, or check it for you: check the contract, its transfer restrictions, its metadata and its OpenSea collection yourself.

Copy the generated public settings, including `MARKET_COLLECTIONS` and `MARKET_REVIEWED_COLLECTIONS`, into your hosting dashboard and redeploy. Individual venue execution depends on a supported route and a successful buyer or seller simulation. You can complete trading setup independently of the provider’s indexing decision.

### Request optional indexing or reuse an active collection

1. Open **Operator data**, or follow **check or request provider review** from the Ethereum review form. Enter your marketplace admin token and the Ethereum contract address, then choose **Check collection**. You can check an address before adding it to your marketplace.
2. Save the destination of **Bookmark this collection’s indexing status**. The URL contains just the collection address. On a return visit, enter your marketplace admin token and choose **Check collection** again. Checking status is free and requires no wallet connection.
3. Follow the provider’s decision below. Its review covers the collection data it can index. **Review trading setup for your marketplace** opens your own setup form with the address filled in.

| What the console shows | What to do |
| --- | --- |
| No indexing request | Choose **Request collection review** to submit the address for free. |
| Waiting for provider review | Return to the bookmarked page and check for a decision. |
| Declined | Read the public reason if available. The categories are an unsupported token standard, insufficient evidence and a security concern. Contact the data provider for clarification. A declined request is closed. |
| Approved | Choose **Get incorporation price**. Review the first indexed block, one-time USDC amount, payment network, recipient and collection. Choose **Authorize payment** only when you want to pay to start indexing. |
| Checking the incorporation payment | Keep the purchasing tab and its recovery copy. Check status again before attempting another payment. If the response was interrupted, **Send signed request** retries the original authorization. See the recovery instructions below for reconciliation if the outcome stays unclear. |
| Active | This provider has already incorporated the collection. Any operator can use it on their own marketplace without another incorporation charge. Complete your own trading setup and redeploy if the collection is new to your host. Buying and publishing data pages is optional and priced separately. |

An active index can still be **waiting for its first scan** or **catching up**. Read the start block, indexed-through block, last observed finalized head and scan time when available. **Caught up** means the index reached the finalized head observed at that scan. If indexing **has stalled**, check again later. If the provider is **verifying historical coverage**, historical completeness remains unknown. Your marketplace’s published page count shows what you have imported from that range.

If Pando already indexed your collection, submit the address and share the prior-index reference with the provider separately. The provider can verify that record and adopt it without an incorporation charge. A starter collection can be available for trading before it has an active data index. Each marketplace stores its own purchased pages.

New incorporation quotes include the reviewed start block. If the provider changes coverage, check status again and review a fresh quote. Older providers can leave the coverage start open in the payment terms. The console identifies that case before wallet authorization.

## Use the data

Published data appears on the selected collection’s marketplace page under **Indexed collection data**. The preview shows up to three rows each of finalized transfers, observed owners and published NFTX vault holdings. Each preview names its finalized block range on the selected NFT network. **Show full page** expands that product in place, with **Previous page** and **Next page** when more pages have been published for the same snapshot. **Browse published snapshots** also opens earlier snapshots. The marketplace loads this preview independently from its listings, and published data stays visible if you remove the provider or admin token settings. The preview uses the operator’s local store. Checkout and live ownership checks use their existing sources.

Open **Operator data** from the collection you want to publish. Its address carries through to the console. Choose the dataset, then choose how much to buy.

- **One page.** Get a quote for up to 100 rows. Review the USDC amount, network, provider and recipient. **Pay and publish this page** makes it public after payment. **Pay and publish later** saves it in the purchasing tab. Each further single-page purchase requires a fresh quote and wallet approval.
- **Several pages at one finalized block.** If the provider offers it, choose **Get snapshot access price**. The review names the dataset, block range, starting page, maximum pages, expiry and total one-time price. Pages can be empty, and the range can end before you use the allowance. Choose **Pay for snapshot access** to authorize that amount. The 24-hour window starts when the provider records the confirmed payment.

**Import remaining prepaid pages** publishes sequentially to your own store while the console stays open. **Pause after this page** lets the current page finish. To resume later, open the console, enter your admin token and choose **Check collection**. The host keeps the access credential and saved progress. Resuming a confirmed purchase requires only your admin token. After a failure, check progress before resuming. If a page was already saved when access expired, **Resume prepaid publication** can finish publishing that copy.

A newer finalized block can be purchased separately. **Get refresh price** quotes the first page, and the snapshot access review shows the full allowance for a bounded refresh. Visitors keep seeing the previous snapshot until the first refreshed page is published. Earlier snapshots stay accessible as the new one fills. At expiry or the page limit you can keep the published pages, or explicitly review another purchase for the remaining range. Reopening the console, refreshing the storefront and following visitor pagination never authorize a payment.

Visitors can browse pages and earlier snapshots at `/operator/data/view/<address>`. For datasets with three or more published pages, **Go to page** opens the chosen page directly, including with JavaScript disabled. API clients can read `/v1/market-data/<address>?kind=activity`, `?kind=ownership` or `?kind=vault-inventory`. The `Content-Location` header identifies the current page at its pinned head. The `first`, `last`, `prev` and `next` links navigate the published portion of the same snapshot. Ink includes `57073/` before the address in both URLs. An owner row is the last owner observed in the indexed range. Tokens with no transfer in that range are absent.

For an existing Vercel deployment, rerun `npm run db:setup` to add the vault product to the Postgres constraints. Existing snapshots and pages retain their keys.

On the collection page, **Find observed owner** searches all published ownership pages for a decimal token ID and links to the page containing the observation. A missing result means that the published pages contain no owner row for that ID. For the same lookup over HTTP, add `kind=ownership&snapshot=<indexedThrough>&tokenId=<decimal ID>` to your local market-data URL. A successful response includes the observed owner, last transfer block and page number in `match`, or `match: null`. `hasContinuation` indicates whether the last published page supplied a cursor for another import. This lookup uses the chosen finalized range. Checkout still checks live ownership.

**Observed NFTX vault holdings** appears when the provider's free capabilities response names reviewed custodians for the selected chain and collection. Older providers and collections without reviewed vaults still offer transfers and owners. Each vault row gives the NFT's last observed custody address, venue and transfer block within the published range. An NFT that stayed in custody throughout the range can be absent. Current pricing and redemption eligibility require separate live checks.

Each non-null continuation cursor identifies another page at the same finalized head, even when the current page has few or zero holdings. The scan can pass tokens that were deposited and later withdrawn. Only an explicit null cursor establishes that the provider reached the end. Earlier pages that lack continuation metadata have unknown import coverage. A change to the provider or its reviewed custody addresses requires a new vault snapshot at a newer head.

Public data pages and token-owner lookups expose this state in `importCoverage`. Its values are `partial`, `complete` and `unknown`. A complete import covers the provider’s pages for the selected blocks. The vault dataset also retains `coverage: "observed-transfers"` so visitors can tell how the provider identified custody.

The provider sets the per-page and incorporation prices. It can also enable bounded access by setting its separate price and page allowance. Base Sepolia uses test USDC. Base mainnet uses real USDC and requires an appropriate facilitator.

### Recover a payment or an interrupted publication

Reload `/operator/data` in the same tab and enter your marketplace admin token again. Under **Recover purchases**, find the original provider, collection and page or activation. Reloading only displays the records. You can replace an incorrect token and try again. The console saves neither the token nor wallet private keys.

- For a **Signed request**, choose **Send signed request**. The console reuses the exact authorization and page selection without opening the wallet. Before the displayed authorization deadline this can complete the original payment. The provider can return the original result and receipt for 24 hours after recorded settlement or confirmed reconciliation, including after the authorization deadline.
- For a **Paid page**, choose **Publish paid page**. The console replaces the signature with the page and settlement receipt as soon as it can save them. If publication succeeded and its acknowledgement was lost, publishing the same page again confirms it. Successful publication clears that recovery copy.
- If the outcome is unclear, keep the recovery copy. Give the provider the collection address and the displayed payment reference (`Pando-Payment-Id`) if supplied. After reconciliation, choose **Send signed request** so your marketplace can recover the receipt or record the confirmed unpaid outcome. When the console confirms the request incurred no charge, choose **Clear this purchase**, then **Check collection** for a fresh price. For a page conflict, use **View published collection data** to compare the snapshot and reconcile the purchase before clearing it. Clearing one recovery copy leaves other purchases and published pages intact.

Recovery uses the marketplace origin’s `sessionStorage`. Closing the tab normally discards its signed requests, unpublished pages and receipt copies. Browser session restoration can restore tab data, so use **Clear this purchase** to remove a copy intentionally. Published pages remain in the marketplace store. Provider-side settlement and reconciliation records follow the provider’s retention period. Recovering a provider response requires the exact signed header as well as the original URL.

If the browser blocks tab storage, keep the document open until publication. The console labels in-memory recovery and asks you to send explicitly if it could not save the signed request. If a paid page exceeds the storage quota, publish from the open document. The console indicates when an earlier saved request is available for replay after a reload.
