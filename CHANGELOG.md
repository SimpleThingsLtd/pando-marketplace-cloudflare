# Marketplace changelog

## 0.1.5

Cloudflare operators with Ethereum or Sepolia collections should upgrade, particularly if they enabled OpenSea or have quiet periods. Existing installations need to apply and deploy the update. No new secret, setting or manual migration is required. On first use, each existing book adds a column and indexes locally. Allow for one-time database work and check usage on large collections.

- Setup can still read each selected collection once. After that, viewing a collection keeps its regular market checks running for up to two minutes. Further visits renew interest. An eligible open WebSocket also keeps the book active. Orders still expire and OpenSea data still needs cleanup while nobody is browsing.
- Common anonymous listing and collection requests share responses. Changes to settings or the book invalidate the copy. Wallet actions and checkout keep their own checks. A slow shared render can return a 503 with a retry hint to waiting visitors.
- A successful OpenSea refresh keeps unchanged listings in place. Renewing a collection offer updates its quote deadline without rebuilding unrelated indexes. Large picture cleanups use bounded batches and delay retries when storage fails.

A busy tab or crawler can keep polling active. This release adds no dollar cap. Review [running costs and spending limits](https://github.com/SimpleThingsLtd/pando-marketplace-cloudflare/blob/v0.1.5/docs/marketplace-operator.md#running-costs) before enabling traffic. The fee wallet, signed orders and venue terms are unchanged.

## 0.1.4 — Security release

This update is for Cloudflare operators running a marketplace on Ethereum, Sepolia or Ink. Your site receives the changes when you deploy the update.

The wallet review checks the order, network, spender and amounts for the selected action. A price or quantity edit requires a fresh review. A bulk listing checks each selected NFT, payout and seven-day expiry before signing. On Ethereum, a new WETH approval requests the bid total and Sell now asks for an approval for one NFT when needed. The marketplace checks for outstanding orders, keeps suspended orders hidden, asks the seller to review a replacement offer, and verifies NFT delivery from a purchase receipt. Buyers can scroll through item prices and fees in the mobile cart with the spending limit and confirmation still in view.

### Before you upgrade

- Review the changed build files and their imports as described in the [update guide](docs/marketplace-updates.md). The new manifest records those files for future updates.
- For mainnet trading with fees or royalties, configure your own HTTPS Ethereum RPC. Set a strong `MARKET_ADMIN_TOKEN` in your dashboard if your current token fails the new check. The setup page explains how to generate one locally.
- If you buy optional collection data, set `PANDO_DATA_PAYMENT_POLICY` to the provider origin, payment network, USDC recipient and maximum amount you independently confirmed. Recovery of a payment already settled remains available.
- For a custom domain, check the HTTPS redirect, HSTS and DNS settings in the [operator guide](docs/marketplace-operator.md#secure-your-custom-domain). The Worker update also adds a separate budget for image requests.

Existing order signatures keep their on-chain terms. If an earlier listing should end, its maker must cancel it on-chain or wait for expiry.

## 0.1.3

Cloudflare operators can subscribe to release announcements from the template README or at the end of their site's setup page. Open **Get release updates** and choose **Watch → Custom → Releases** on GitHub.

This release adds a GitHub workflow that publishes notes in the official template repository. Your weekly updater opens a manual-update issue because a workflow file changed. Review the workflow and run `npm run update -- --allow-files-that-run` to prepare your update branch. Your existing settings continue to work. There are no new secrets or data migrations.

## 0.1.2

Meebits (`0x7bd29408f11d2bfc23c34f18275bbf23bb716bc7`) is built in, with the OpenSea slug `meebits`, so a Meebits marketplace no longer needs its name and slug typed at setup. A site whose settings already name Meebits as a collection of your own keeps working: that entry is now left out, and the built-in details are used. The same holds for an entry naming any built-in collection. A settings code for Meebits made before this release is refused as not in its written form: make a new one in the builder.

The template's own words no longer call its collections reviewed, or a collection you add one you reviewed. The built-in collections are the ones whose details come with the template; any other ERC-721 is one you name. The template does not confirm which contract is a collection's own. The settings field `reviews` and the variable `MARKET_REVIEWED_COLLECTIONS` keep their names.

No new secret or step by hand is needed.

## 0.1.1

The Ethereum Meebits contract (`0x7bd29408f11d2bfc23c34f18275bbf23bb716bc7`) is no longer on the shipped list of refused contracts. It was excluded for its 2021 launch-mint incident, which concerned how its rare tokens were first allocated, not approvals or transfers. Meebits is not on the reviewed list, so a Meebits marketplace still needs your own review of the contract at setup, as any such collection does.

No new secret or step by hand is needed.

## 0.1.0

First deployment needs an admin token, and your own OpenSea key if you turn OpenSea on. On Vercel, connect Postgres and supply its connection string. Your own Ethereum RPC is optional on both hosts: until you add one as `RPC_URL`, the site uses a shared public RPC, and its setup page says so. We recommend your own.

At a fee of 0% no fee wallet is needed. To add a fee later, make a new settings code with a rate above 0% and your fee wallet and follow **Change settings** on `/setup`, or, on a site set up by hand, set both `FEE_BPS` and `FEE_RECIPIENT` and redeploy.

On Cloudflare a site with exactly one Ethereum collection opens on a landing page for that collection. Each sentence and figure on it says only what a current read shows, and it says when it is reading for the first time or a read has failed or aged out. A design's `theme.json` can set `"home": "collection"` to open on the collection's items instead.

Your site's look is in `themes/<design>/`. An update never replaces a design file you edited: an untouched file takes the new default, an edited one is merged, and a conflict keeps your file and shows you the change. See the [design guide](docs/marketplace-design.md).

Run one marketplace per Cloudflare account for now: the template fixes its rate-limit namespace identifiers in its Wrangler configuration, which you should not edit.

Deploy into your own hosting account, then open setup on your site with the settings code from the builder. Review the collection, fee and wallet before saving.

Each tagged template includes a file manifest. Run `npm run check:release` to check your copy. Later releases can be reviewed on a branch with `npm run update`.

The updater leaves you on your current branch and tells you what to review. The weekly workflow opens an issue for changes that need approval by hand. Before pushing any update branch, follow the branch-build settings in the [update guide](docs/marketplace-updates.md).
