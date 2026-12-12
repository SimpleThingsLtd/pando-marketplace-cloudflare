# Run your collection marketplace on Cloudflare

This template runs an NFT marketplace on your domain. Buyers and sellers confirm transactions in their own wallets. Your account hosts the catalogue, order books, wallet pages and cart. You receive any fee you set on eligible native orders. With one Ethereum collection, visitors land on its overview and can open **All items** or **For sale**. Several Ethereum collections share a searchable directory. For THINKERS_ on Ink, follow the [Ink setup guide](docs/marketplace-operator-ink.md).

**Before you deploy**, read [running costs and spending limits](docs/marketplace-operator.md#running-costs). The hosted builder is paused. You can configure your own copy using the manual settings below and your own Cloudflare account.

## Set up your site

[Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2FSimpleThingsLtd%2Fpando-marketplace-cloudflare)

1. **Enable R2 first.** In your Cloudflare account, enable R2 before deploying. Wrangler provisions a media bucket and applies migrations for three SQLite Durable Object namespaces for books, the registry and setup. You pay for your account’s Worker usage and storage. The Images binding resizes NFT images and can cost money past Cloudflare’s free allowance. Run one marketplace per Cloudflare account for now. Two sites in one account would share the template’s rate-limit namespaces and their per-visitor limits. [R2 setup](https://developers.cloudflare.com/r2/get-started/) · [Cloudflare Images pricing](https://developers.cloudflare.com/images/pricing/)
2. **Choose your settings in the builder.** Select your collection, venues, design and site name. Choose a native-order fee from 0% to 1%. A positive fee needs your public fee wallet. Save the settings code or keep the builder open for the handoff. If you deploy first, you can paste the code on your site’s `/setup` page later.
3. **Connect your repository.** Use the deploy button offered by the builder, or copy `<the template repository>` to your own Git account and connect that copy through **Workers & Pages → Workers Builds**. The deploy button copies its target directory from a public repository. Grant Cloudflare’s Git integration access to your copy. Choose an unused Worker name and your production branch. Use the repository root, set the build variable `NODE_VERSION` to `22` (22.18 or later in the 22.x series), leave the build command empty, and use `npm run deploy` as the deploy command. Workers Builds installs the dependencies. Turn off preview builds for this Worker or configure an isolated preview with separate resources and credentials. [Workers Builds settings](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)
4. **Set your setup token and deploy.** Run `openssl rand -hex 32` in a private terminal on your computer and save the result in your password manager. Enter the value as the secret `MARKET_ADMIN_TOKEN` on the deploy form or in your Worker’s **Settings → Variables and Secrets**. Only this token is needed to claim a settings code. If you enabled OpenSea, add your own `OPENSEA_API_KEY` as a runtime secret from **OpenSea → Settings → Developer**. Your OpenSea terms and quotas apply. Set your own HTTPS Ethereum RPC as `RPC_URL` for mainnet trading. Browsing can use a shared public RPC. For Ink, use the secrets in the Ink guide. Leave the public marketplace variables empty when using the builder. If you add secrets after the first deployment, deploy the changes before claiming.
5. **Claim the site.** Paste your Worker’s HTTPS address into the builder, or open `/setup` on your Worker and paste the settings code. Review the collection, fee and full fee wallet, enter your admin token and choose **Store settings**. Claim promptly. Whoever holds that token can set the initial fee wallet and use the operator data console. Check the five results for settings, OpenSea, RPC, storage and the first book read. Then choose **Open your marketplace**. Storing your settings starts each selected book. Inventory, ownership and prices arrive as their sources answer.
6. **Get release updates (optional).** If you want to hear when Pando Exchange publishes a new version, open the [public template](https://github.com/SimpleThingsLtd/pando-marketplace-cloudflare) and choose **Watch → Custom → Releases**.

If Cloudflare proposes a change to `wrangler.jsonc`, check its Worker name, account and R2 media bucket against your dashboard. The updater preserves those committed deployment values. Review other changes as engine edits. [Updates](docs/marketplace-updates.md)

**Secure your custom domain before sharing it.** In the Cloudflare dashboard, select your domain and open **SSL/TLS → Edge Certificates**. Confirm that HTTPS works across the zone, then enable **Always Use HTTPS**. Under **HTTP Strict Transport Security (HSTS)** choose **Enable HSTS → I understand → Next**, enable HSTS, start with **1 month**, and save. Enable **Apply HSTS policy to subdomains** only after every affected hostname supports HTTPS. Check an HTTP request redirects and an HTTPS response carries `Strict-Transport-Security`. [Cloudflare HSTS settings](https://developers.cloudflare.com/ssl/edge-certificates/additional-options/http-strict-transport-security/)

On the same domain, open **DNS → Settings → DNSSEC → Enable DNSSEC**. Cloudflare Registrar publishes the DS record automatically. If your registrar requires manual entry, copy Cloudflare’s DS values there. Under **DNS → Records → Add record**, choose **CAA** and select **Only allow specific hostnames** (`issue`) for each issuer you use. Use `@` for the root domain, flag `0` and TTL **Auto**. Check wildcard and renewal issuers first. [Verify HTTPS, DNSSEC and CAA](docs/marketplace-operator.md#secure-your-custom-domain)

## Run locally

From the standalone repository root, install Node 22.18 or later in the 22.x series and run `npm ci`. Copy `operator-settings.example` to `.dev.vars`, which Git ignores. Set `MARKET_ADMIN_TOKEN` to a fresh local token and fill in the optional secrets for the venues you selected.

Run `npm run dev` and open `http://127.0.0.1:8787/setup`. The builder can open setup on this loopback address. Storing settings starts the first read; allow the book’s background alarm about half a minute to read inventory. The template ships without a Cron Trigger. Each book schedules its own expiry and cleanup. Opening a collection renews its regular market checks for up to two minutes. An eligible live connection keeps it active.

Run `npm run deploy -- --dry-run` to bundle the Worker and count its assets locally. The export ships a design check and has no application test suite. On Windows, restart local Wrangler after changing assets so it reads the new build.

## Design

Trader and Gallery live in `themes/trader/` and `themes/gallery/`. Edit the CSS, HTML frame or design settings and run `npm run check:theme`. A one-collection design can set `"home": "collection"` in `theme.json` to open directly on All items. [Design guide](docs/marketplace-design.md)

## Updates

[Get release updates](https://github.com/SimpleThingsLtd/pando-marketplace-cloudflare). On GitHub, choose **Watch → Custom → Releases** to hear when a new version is available.

In a tagged release, run `node check-release.mjs` to compare your copy with the release manifest. Run `npm run update` to prepare a local review branch. GitHub can propose weekly updates. GitLab and Bitbucket operators run the update by hand. Read the branch and preview instructions before enabling the workflow or pushing a review branch. [Update instructions](docs/marketplace-updates.md)

## Change stored settings

To change stored settings, open **Change settings** on `/setup`. If an older deployment may still be reachable, change the admin token before setting the unlock. Copy the code from `/setup`, set it as `MARKET_SETUP_UNLOCK` in your Cloudflare dashboard and redeploy. Open the new settings link from the builder and enter your admin token. Once you save, delete `MARKET_SETUP_UNLOCK` and redeploy. A restore from backup can bring back the record that an old code unlocks.

To switch from hosting variables to stored settings, remove `MARKET_CHAIN_ID`, `MARKET_COLLECTIONS`, `MARKET_REVIEWED_COLLECTIONS`, `FEE_RECIPIENT` and `FEE_BPS`, then redeploy and claim. Stored settings take precedence over hosting variables.

Correct tokens return their try. Someone on your network address can use the five tries with wrong guesses and delay a settings change for up to ten minutes at a time. The limit resets when the window expires.

## Configure the marketplace by hand

Use the manual settings on `/setup` if JavaScript is disabled. Choose a chain with `MARKET_CHAIN_ID` and use the variables below. Settings saved on your site take precedence.

| Runtime binding | Set it to |
| --- | --- |
| `MARKET_COLLECTIONS` | A comma-separated list of distinct, reviewed Ethereum ERC-721 contract addresses. For example, select Space Poggers with `0x4a8b01e437c65fa8612e8b699266c0e0a98ff65c`. |
| `FEE_RECIPIENT` | Your public fee wallet on the selected network. Required when `FEE_BPS` is above `0`. At `0`, leave it unset or empty. The template rejects the original Pando fee wallet. |
| `FEE_BPS` | A text integer from `0` through `100`. For example, `50` charges 0.5% on new marketplace listings and offers. The bulk-signing client independently enforces the 1% ceiling. |
| `OPENSEA_API_KEY` | When OpenSea is enabled, your own developer key, created in your own name with your site's true intended use, stored as a **secret**. Use it according to OpenSea's API terms. |
| `MARKET_VENUES` | A comma-separated list of `opensea`, `nftx-v2`, `nftx-v4` and `native`. Unset means `nftx-v2,nftx-v4,native`: OpenSea is read only when you name it. On Sepolia the choices are `native` and `nftx-v4` (NFTX's own test deployment, priced from the chain), and unset means both. |
| `MARKET_SHARE_OPENSEA_DATA` | `true` to let your API carry OpenSea's data. Anything else keeps it out. Switch it on only with OpenSea's written permission. |
| `MARKET_OPENSEA_COMMERCIAL_USE` | `true` to declare that you hold OpenSea's written permission for commercial use of its API. Required for a fee above `0` with OpenSea on. |
| `MARKET_OPENSEA_COMPARISONS` | `true` to show sellers comparisons with OpenSea. Off otherwise. |

Set the secret `RPC_URL` to your own HTTPS Ethereum endpoint for mainnet trading. Browsing can use a shared public endpoint. Choose a node that supports the existing routes' `eth_simulateV1` with transfer tracing, state overrides, gas estimation and normal contract reads. Quotes and admission can fail on a limited RPC. You can set a separate `READ_RPC_URL` secret for plain chain reads. Cloudflare usage, image transformations, storage and upstream quotas are on your accounts.

## OpenSea's terms

OpenSea's Platform Terms ask four things of whoever holds a key. By default the template keeps OpenSea's data out of your API (`MARKET_SHARE_OPENSEA_DATA`), removes what OpenSea removes or changes and deletes anything not confirmed for 12 hours, and credits OpenSea, NFTX and Flayer in every page's footer. A fee above 0% with OpenSea on needs your declaration that you hold OpenSea's written permission for commercial use. Your site's `/setup` page has an **OpenSea data** section: the switches, a control to remove OpenSea's data for an item or a collection at once when OpenSea asks, and the log of every removal. Your site cannot stop someone scraping its pages, and only OpenSea can give its permission. The docs' "OpenSea's terms" page has the detail.

## Select collections and manage fees

To add a fee to a site using stored settings, follow **Change settings** on `/setup` with a new code containing a positive fee and your fee wallet. For a site using hosting variables, set both `FEE_BPS` and `FEE_RECIPIENT` and redeploy.

The template has seventeen Ethereum ERC-721 collections built in. Any other ERC-721 can be named in the builder, with its name and OpenSea slug. The template does not confirm which contract is a collection's own, or check it for you: check the contract, its metadata, its OpenSea slug and its transfer restrictions before adding it. When setting up by hand, add an entry to `MARKET_REVIEWED_COLLECTIONS` and select the address in `MARKET_COLLECTIONS`. Existing route-specific restrictions still apply. Syzygy Bodies, for example, cannot take marketplace listings or offers through Seaport. A newly discovered NFTX pool can supply inventory while wallet checkout requires a reviewed purchase route. [Built-in collection definitions](examples/operator-data/collections.ts)

Collection configuration controls the directory, search, wallet aggregation, image reads, WebSockets, scheduled polling, bulk signing and trade APIs. Changing the selection switches the active registry. Existing books retain their SQLite data. Removed books stop their sync loop when their next alarm runs. A changed fee applies to newly prepared orders. Existing Seaport signatures have their original terms and remain subject to on-chain cancellation and expiry. The template adds no operator fee to OpenSea fills or supported NFTX checkout; venue charges, creator payments and gas may still apply. Creator royalties on marketplace orders come from the collection contract.

Open **For sale** to compare native orders, OpenSea asks and individual NFTs held in each NFTX pool. Each native order keeps its signed terms. OpenSea shows the lowest loaded ask for each token and currency, so the ETH and WETH prices can both appear. Use the venue filters or search a token ID. Choosing a second listing for the same NFT replaces its source in the cart. WETH asks link to OpenSea and unreviewed NFTX purchase routes link to their pool.

The book polls up to five OpenSea pages or 200 distinct tokens, and up to twenty NFTX V4 custody pages. **Load more OpenSea listings** and **Load more NFTX V4 inventory** continue those feeds independently with the operator's accounts. A page can contain no eligible listings and still have a continuation. The page identifies stale or unavailable feeds and keeps the last known local rows visible on a failed refresh. A complete “For sale” total counts each token once across venues. Current inventory and checkout use the venue feeds independently of the optional indexed-data service.

API clients can continue the local book with the cursor from `/items`. For later OpenSea pages, pass `openSeaListings.nextCursor` from `/depth` to `GET /v1/collections/1/:address/opensea-listings?cursor=…`. For NFTX use `/liquidity/:poolId/tokens`. Pass each returned `nextCursor` verbatim until it is null. OpenSea continues through the operator's own key. Either venue can change between requests.

The `nativeOrderHealth` field in `/depth` reports listing and offer checks separately in `asks` and `bids`. Its `coverage` counts the signed orders considered by the last pass, including suspended orders. A timed-out or incomplete pass keeps the last recorded state. The collection page marks availability unknown and withholds an affected aggregate. API clients can still read the recorded orders and prices in `/items` and `/depth`. An `empty` side has no unexpired live or suspended orders. A `checked` side has a `validUntil` timestamp in Unix milliseconds. Checkout always requires a fresh simulation.

Use **NFTX V4 listings** for NFTs with individual liquid or Dutch listing terms. The same-origin feed is `GET /v1/collections/1/:address/nftx-v4-listings`. Follow its own `nextCursor` for the next page. A venue link opens the individual token on NFTX. The separate **NFTX V4** filter shows pool holdings used for selected-token quotes.

For a basket estimate, use `GET /v1/collections/1/:address/liquidity/:poolId/impact?quantity=2`. The response gives the aggregate cost in `basketPriceWei`, the cost of adding another NFT in `nextUnitPriceWei` when available, and the display deadline in `validUntil` (Unix milliseconds). The estimate needs a current pool inventory and matching one-NFT price. HTTP 409 means the comparison needs a refresh. A V4 selected token may carry an additional redemption premium.

API clients can use `POST /v1/collections/1/:address/purchases/quote` for OpenSea purchases. It checks the collection, token, buyer and ETH amount and runs the buyer simulation. The public purchase route requires a reviewed quote. Raw fill construction and internal administration routes are unavailable.

## Optional indexed collection data

For paid data, add a Worker variable named `PANDO_DATA_PAYMENT_POLICY`. Confirm the provider’s recipient and payment network separately. Set `origin` to the same HTTPS origin as the data provider, `network` to `eip155:8453` (Base) or `eip155:84532` (Base Sepolia), `payTo` to that recipient’s full address, and `maxAmount` to the most you will authorize per request, in millionths of USDC. Enter these four fields as one JSON object. The paying wallet and account appear on the review screen before a signature.

The Worker checks this policy again before it first forwards a saved authorization. If you lose the response, use **Recover purchases** to retry that same authorization. The recovery card shows the signed amount, network, recipient, payer and expiry. Publishing a saved paid page is free.

Choose the provider in your settings code, or set `PANDO_DATA_ORIGIN` when setting up by hand. Open **Operator data** in the footer to manage purchases or request indexing for another address. You can also open `/operator/data` before selecting a reviewed collection. Each collection page links to **Indexed collection data** beside its catalogue when the provider is configured. The combined view reads published transfers, owners and observed NFTX vault holdings from your R2 bucket, including after you disable the provider. API readers can use `/v1/market-data/:address` for transfers, `?kind=ownership` for owners or `?kind=vault-inventory` for historical custody. Buying a data page requires an explicit operator wallet action.

## Verification

Local Workers with stand-ins exercised one and several collections, SQLite and R2 storage, Seaport fee lines, zero-fee OpenSea and NFTX quotes, and removal and reselection of a collection. Inventory fixtures included 205 V2 holdings, overlapping V4 results, an empty OpenSea continuation and ETH prices one wei apart. A browser retried a failed continuation, switched the venue of a cart item, followed a WETH listing, and retained native orders when other feeds failed. A local Worker also read real Space Poggers inventory with OpenSea off. Hosted provisioning, authenticated OpenSea reads and a wallet transaction through a hosted template still need verification.

[Operator guide](docs/marketplace-operator.md)

## Licence

This template is licensed under the Apache License, Version 2.0. The licence's text is in `LICENSE`, and third-party notices are in `NOTICE`. The licence does not cover the names Pando and Pando Exchange: it grants no right to use them.
