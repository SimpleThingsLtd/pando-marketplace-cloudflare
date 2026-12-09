import { chainHasVenue, SEPOLIA, testnetBanner, usesOrderBooks } from "../../apps/api/public/chains.js";
import { getAddress } from "viem";
import { esc } from "../../apps/api/public/render.js";
import { reviewedCollections } from "../operator-data/collections.ts";
import { thinkers } from "../operator-ink/config.ts";
import { MAX_CODE_LENGTH, type Design, type SettingsField } from "../operator-settings/settings.ts";
import { marketplaceVariables, storedSettingsInvalid, type EffectiveSettings, type Host, type SetupStatus } from "./claim.ts";
import { ownOpenSeaSlug } from "./probes.ts";
import { setupCss } from "./styles.ts";
import { MARKETPLACE_VERSION } from "./version.ts";

// img-src 'self' lets the browser ask this site for its own icon; without it
// Firefox logs a policy error on every load. Nothing else on the page is an image.
export const setupHeaders = {
  "Cache-Control": "private, no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex",
};

const variable: Partial<Record<SettingsField, string>> = {
  chainId: "MARKET_CHAIN_ID", collections: "MARKET_COLLECTIONS", reviews: "MARKET_REVIEWED_COLLECTIONS",
  feeRecipient: "FEE_RECIPIENT", feeBps: "FEE_BPS", dataOrigin: "PANDO_DATA_ORIGIN",
  siteName: "MARKET_SITE_NAME", venues: "MARKET_VENUES", theme: "MARKET_THEME", design: "MARKET_DESIGN",
  shareOpenSeaData: "MARKET_SHARE_OPENSEA_DATA", openSeaCommercialUse: "MARKET_OPENSEA_COMMERCIAL_USE", openSeaComparisons: "MARKET_OPENSEA_COMPARISONS",
};
const designNames: Record<Design, string> = { trader: "Trader", gallery: "Gallery" };
const designText = (design: Design, host: Host) => {
  const label = designNames[design] ?? design;
  // The Vercel template's one design is Plain (themes/plain/), whatever the settings record holds.
  return host === "Vercel" ? "Plain · This template has one design." : label;
};

const how = {
  settings: "The marketplace reads your stored settings or the values set in your hosting dashboard.",
  key: "Your key reads your first collection's record on OpenSea, and the same request without a key must be refused, when that venue is switched on.",
  rpc: "The chain ID, a block number and a one-wei transfer simulation with transfer tracing.",
  storage: "A read from your marketplace’s storage.",
  book: "A read from the book for the first collection in your settings.",
  credits: "Your home page, rendered, checked for a footer credit to each data source that is on.",
};
const line = (kind: keyof SetupStatus["checks"], sentence: string, state = "unread") =>
  `<li data-check="${kind}" data-state="${state}"><span class="mark" aria-hidden="true">${state === "pass" ? "✓" : "·"}</span><span class="sentence" title="${esc(how[kind])}">${esc(sentence)}</span></li>`;

const listingWalletChange = "Listings keep their signed fee and wallet.";
const offerWalletChange = "Offers keep their signed fee. Your site can accept offers with no marketplace fee, or offers that pay the currently configured fee wallet.";
const changeSteps = (offers: boolean, unlock?: string) => `<ol>
<li>If an older deployment of your site may still be reachable, change <code>MARKET_ADMIN_TOKEN</code> first. Generate a new token with at least 32 random characters.</li>
<li>Set <code>MARKET_SETUP_UNLOCK</code> to ${unlock ? `<code id="unlock-code">${esc(unlock)}</code>` : '<a href="/setup" target="_blank" rel="noopener">the current code under Change settings</a>'} in your hosting dashboard and redeploy.</li>
<li>Make a new settings code in the builder. To add a fee, set a rate above 0% and enter your fee wallet.</li>
<li>Open the setup link and enter your admin token.</li>
<li>After saving, delete <code>MARKET_SETUP_UNLOCK</code> and redeploy. An old code can work again if you restore older settings from a backup.</li></ol>
<p>${listingWalletChange}${offers ? " " + offerWalletChange : ""}</p>`;

/**
 * The OpenSea section of the setup page: whether the public API carries OpenSea's data, changed here with
 * the admin token (claim.ts OPTIONS_PATH), or in the hosting dashboard for a site set up by hand.
 */
export const shareOpenSeaSentence = "Your site's pages show OpenSea listings, offers, names, traits and pictures either way. Your site's API (anything another site or program can call) leaves them out unless this is on. OpenSea's terms don't allow passing its data to third parties without its written permission. Switching this on says you have that permission.";
/** The declaration, in the operator's words, and what it means. Only OpenSea can give the permission it declares. */
export const commercialUseLabel = "I hold OpenSea's written permission for commercial use of its API";
export const commercialUseSentence = "OpenSea's terms count use as commercial when you make money from a product that uses its API, such as a fee on orders made on your site, and allow it only with OpenSea's written permission. Only OpenSea can give it. Without it, keep your fee at 0% or switch OpenSea off.";

/** What the comparisons setting covers (apps/api/public/render.js listingSaving, src/ui/wallet.ts). */
export const comparisonsSentence = "Off by default. On: a listing made on your site shows the price that would give the seller the same proceeds on OpenSea beside its own, and a holder's OpenSea listings and offers show a prompt to list here too. Ranking every venue by price is not affected.";

/** The declaration as a form on its own, for a stored record this rule refuses (see renderSetup). */
function commercialUseForm(): string {
  return `<form id="options-form" class="block" autocomplete="off">
<label class="check"><input type="checkbox" id="commercial-use"> ${esc(commercialUseLabel)}</label>
<label for="options-token">Admin token</label><input class="input" id="options-token" type="password" spellcheck="false" autocapitalize="off" required>
<p class="notice" id="options-error" role="status" hidden></p>
<button class="btn" type="submit">Save</button></form>`;
}

function openSeaSection(settings: NonNullable<EffectiveSettings["settings"]>, stored: boolean) {
  if (settings.chainId !== 1) return "";
  const on = settings.venues.includes("opensea");
  const state = !on ? "OpenSea is switched off. Anything your site still holds from it is deleted within 12 hours." : settings.shareOpenSeaData ? "Shared through your API." : "Not shared through your API.";
  const change = !on ? "" : stored
    ? `<form id="options-form" class="block" autocomplete="off">
<label class="check"><input type="checkbox" id="share-opensea"${settings.shareOpenSeaData ? " checked" : ""}> Share OpenSea data through your API</label>
<label class="check"><input type="checkbox" id="commercial-use"${settings.openSeaCommercialUse ? " checked" : ""}> ${esc(commercialUseLabel)}</label>
<label class="check"><input type="checkbox" id="opensea-comparisons"${settings.openSeaComparisons ? " checked" : ""}> Show comparisons with OpenSea to sellers</label>
<p class="note">${esc(comparisonsSentence)}</p>
<p class="note">${esc(commercialUseSentence)}${settings.feeBps > 0 ? " Your fee is above 0%, so this cannot be unticked while OpenSea is on." : ""}</p>
<label for="options-token">Admin token</label><input class="input" id="options-token" type="password" spellcheck="false" autocapitalize="off" required>
<p class="notice" id="options-error" role="status" hidden></p>
<button class="btn" type="submit">Save</button></form>`
    : `<p>Set <code>MARKET_SHARE_OPENSEA_DATA</code> to <code>true</code> in your hosting dashboard to share it, or leave it unset to keep it out. With a fee above 0%, set <code>MARKET_OPENSEA_COMMERCIAL_USE</code> to <code>true</code> only if you hold OpenSea's written permission for commercial use.</p>`;
  const collections = settings.collections;
  const purge = `<h3>Remove OpenSea's data now</h3>
<p class="note">${esc(purgeSentence)}</p>
<form id="purge-form" class="block" autocomplete="off">
<label for="purge-collection">Collection contract</label><input class="input" id="purge-collection" value="${esc(collections.length === 1 ? collections[0]! : "")}" placeholder="0x… (empty for every collection)" spellcheck="false" autocapitalize="off">
<label for="purge-token">Token ID (empty for the whole collection)</label><input class="input" id="purge-token" inputmode="numeric" spellcheck="false" autocapitalize="off">
<label for="purge-admin">Admin token</label><input class="input" id="purge-admin" type="password" spellcheck="false" autocapitalize="off" required>
<p class="notice" id="purge-result" role="status" hidden></p>
<button class="btn" type="submit" name="purge">Remove now</button> <button class="quiet" type="button" id="purge-log-button">Show the purge log</button></form>
<div id="purge-log" hidden></div>`;
  return `<details class="block replace" id="opensea-options"><summary>OpenSea data</summary>
<p id="share-state">${state}</p><p class="note">${esc(shareOpenSeaSentence)} <a href="https://opensea.io/tos" target="_blank" rel="noopener noreferrer">OpenSea's terms</a></p>
${change}
<p class="note">${esc(retentionSentence)}</p>
${purge}</details>`;
}

/**
 * The field the key check points at when OpenSea does not list the first collection's contract under its
 * slug (probes.ts slugMismatch). Hidden until that line says so (browser.js). Only for stored settings and a
 * collection the operator named themselves: the change goes through OPTIONS_PATH and keeps the order binding.
 */
function slugForm(own: { address: string; slug: string }) {
  return `<form id="slug-form" class="block" autocomplete="off" data-collection="${esc(own.address)}" hidden>
<label for="slug-input">OpenSea slug, or the collection's OpenSea link</label><input class="input" id="slug-input" value="${esc(own.slug)}" spellcheck="false" autocapitalize="off" required>
<p class="note">${esc(slugFormSentence)}</p>
<label for="slug-token">Admin token</label><input class="input" id="slug-token" type="password" spellcheck="false" autocapitalize="off" required>
<p class="notice" id="slug-error" role="status" hidden></p>
<button class="btn" type="submit">Save the slug</button></form>`;
}
export const slugFormSentence = "The slug is the last part of the collection's address on OpenSea, opensea.io/collection/slug. Your site checks a new slug with OpenSea before it reads anything under it. Listings and offers made on your site stay valid: no signed order names the slug.";

/** What the site keeps from OpenSea and for how long (apps/api/src/opensea-retention.ts). */
export const retentionSentence = "Your site keeps what it reads from OpenSea only while OpenSea keeps confirming it: anything OpenSea removes or changes is removed or changed when your site next reads it, and anything not confirmed for 12 hours is deleted. Every removal is logged.";
export const purgeSentence = "When OpenSea asks you to remove something, remove it here: every OpenSea listing, offer, name, trait and picture your site holds for that item or collection is deleted at once. Listings and offers made on your site and anything read from the chain stay.";

const databaseCheckNote = "Until you connect your database, each function instance runs its own setup checks and status requests have no per-visitor limit.";

export function renderSetup(host: Host, effective: EffectiveSettings | null, dataConfigured: boolean, status = 200, unlock?: string, databaseMissing = false, chainAsked: number | null = null) {
  const settings = effective?.settings;
  const offers = host === "Cloudflare" && settings?.chainId !== 57073;
  const stored = effective?.from === "stored";
  const hosting = effective?.from === "variables";
  const invalid = effective?.from === "stored" ? effective.error : null;
  const dashboard = host === "Vercel" ? "Vercel project → Settings → Environment Variables" : "Cloudflare Worker → Settings → Variables and Secrets";
  const needsAttention = effective?.from === "variables"
    ? new Set([...(effective.issues.blocking ?? []), ...(effective.error ? [variable[effective.error.field] ?? effective.error.field] : [])])
    : new Set<string>();
  const hostingInstructions = hosting ? `<p>To use stored settings, remove ${marketplaceVariables.map(name => `<code>${name}</code>`).join(", ")} in your hosting dashboard, redeploy, then claim your settings.</p>
${[...needsAttention].map(name => `<p>Check <code>${esc(name)}</code> in your hosting dashboard.</p>`).join("")}
${effective.issues.ignored?.includes("MARKET_REVIEWED_COLLECTIONS") ? "<p>Ink ignores MARKET_REVIEWED_COLLECTIONS. You can remove it in your hosting dashboard.</p>" : ""}` : "";
  const firstAddress = settings?.collections[0];
  const ownSlug = settings ? ownOpenSeaSlug(settings) : null;
  const collection = firstAddress === thinkers.address ? thinkers.name
    : settings?.reviews.find(entry => entry.address === firstAddress)?.name
      ?? reviewedCollections().find(entry => entry.address === firstAddress)?.name ?? firstAddress;
  // A chain OpenSea does not serve (Sepolia) asks for no key.
  const rpcDescription = settings?.chainId === SEPOLIA
    ? " is optional on Sepolia. Your marketplace can use the shared public Sepolia RPC."
    : " is required for Ethereum mainnet trading. Set your own HTTPS endpoint. Browsing can use a shared public RPC.";
  const secrets = ["MARKET_ADMIN_TOKEN", ...(settings && !chainHasVenue(settings.chainId, "opensea") ? [] : ["OPENSEA_API_KEY"]),
    ...(settings?.chainId === 57073 ? ["INK_RPC_URL", "INK_PURCHASE_RPC_URL"]
      : usesOrderBooks(settings?.chainId) ? ["RPC_URL"]
      : ["RPC_URL", "INK_RPC_URL", "INK_PURCHASE_RPC_URL"]),
    ...(host === "Vercel" ? ["DATABASE_URL"] : []),
  ];
  const html = `<!doctype html><html lang="en" data-theme="${settings?.theme ?? "light"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Marketplace setup · ${host}</title><script src="/operator-setup.js" defer></script><style>${setupCss}</style></head>
<body>${testnetBanner(settings?.chainId ?? chainAsked)}<main id="setup" class="frame" data-configured="${Boolean(settings)}" data-host="${host}">
<header class="top"><span id="site-name" class="brand">${esc(settings?.siteName ?? "Marketplace setup")}</span><span id="top-status" class="top-status">${settings ? "Checking" : "Setup"}</span><button id="theme-toggle" class="theme-toggle" type="button" data-waiting>${settings?.theme === "dark" ? "Light mode" : "Dark mode"}</button></header>
${invalid ? `<aside class="step" aria-labelledby="invalid-settings-title">
<h2 id="invalid-settings-title">${storedSettingsInvalid}</h2>
<p>Field <code>${esc(invalid.field)}</code>. ${esc(invalid.message)}</p>
<p>Trading is unavailable until you replace these settings.</p>
${invalid.field === "openSeaCommercialUse" ? `<div class="block"><h3>Three ways forward</h3><p>Keep the fee at 0% or switch OpenSea off with a new settings code (below), or, if you hold OpenSea's written permission for commercial use of its API, declare it here.</p><p class="note">${esc(commercialUseSentence)}</p>${commercialUseForm()}</div>` : ""}
<div class="block replace"><h3>Change settings</h3>${changeSteps(offers, unlock)}</div></aside>` : ""}
<section id="finish" ${settings || hosting ? "" : "hidden"} aria-labelledby="finish-title"><div class="step">
<h1 id="finish-title" tabindex="-1"${hosting ? " data-hosting" : ""}>${hosting ? "This site is set up with hosting variables." : "Checking your marketplace"}</h1>
${settings ? `<dl id="active-settings" class="block terms">
<div><dt>Marketplace fee</dt><dd title="${settings.feeBps} basis points">${settings.feeBps / 100}%</dd></div>
<div class="wide"><dt>Your fee wallet</dt><dd>${settings.feeRecipient ? `<code>${esc(getAddress(settings.feeRecipient))}</code>` : "None"}</dd></div>
<div><dt>Collection</dt><dd><bdi>${esc(collection ?? "")}</bdi>${settings.collections.length > 1 ? ` and ${settings.collections.length - 1} more` : ""}</dd></div>
<div><dt>Default theme</dt><dd>${settings.theme === "dark" ? "Dark" : "Light"}</dd></div>
<div><dt>Design</dt><dd>${esc(designText(settings.design, host))}</dd></div>
<div><dt>Settings source</dt><dd>${stored ? "Stored settings" : "Hosting variables"}</dd></div>
</dl>` : ""}
${hosting ? hostingInstructions : ""}
<ul class="lines" role="status" aria-label="Setup checks">
${settings ? line("settings", stored ? "Settings applied." : "Settings come from hosting variables.", "pass")
  : line("settings", "Check the marketplace settings in your hosting dashboard.", "fail")}
${line("key", "Checking the OpenSea key…")}
${line("rpc", "Checking the RPC…")}
${line("storage", "Checking storage…")}
${line("book", "Reading the first book…")}
${host === "Cloudflare" && settings?.chainId !== 57073 ? line("credits", "Checking the footer credits…") : ""}</ul>
${stored && settings && ownSlug ? slugForm(ownSlug) : ""}
${databaseMissing && (settings || hosting) ? `<p class="note">${databaseCheckNote}</p>` : ""}
<p class="note" id="shared-rpc-note" hidden></p>
<p class="note" id="running-version">Version ${MARKETPLACE_VERSION}</p>
<p id="status-error" class="notice" role="status" hidden></p>
<noscript><p>Turn on JavaScript and reload to run the setup checks. You can also <a href="/setup/status">read the checks as text</a>.</p></noscript>
${settings ? openSeaSection(settings, stored) : ""}
${stored && settings ? `<details class="block replace"><summary>Change settings</summary>${changeSteps(offers, unlock)}<button id="replace-settings" class="quiet block" type="button" hidden>Enter a new code</button></details>` : ""}
</div><div class="foot" id="finish-actions" hidden><button class="quiet" id="retry-checks" type="button" hidden>Check again</button><a class="btn" id="open-market" href="/" hidden>Open your marketplace</a></div>
${host === "Cloudflare" && settings ? `<p class="note">Want to hear when Pando Exchange publishes a new marketplace version? <a href="https://github.com/SimpleThingsLtd/pando-marketplace-cloudflare" rel="noreferrer" target="_blank">Get release updates</a> on GitHub. Choose <b>Watch → Custom → Releases</b>.</p>` : ""}</section>
${hosting ? ""
  : !effective ? `<section class="step"><h1>Couldn't read settings storage.</h1><p>Check your hosting dashboard, then reload this page.</p></section>`
  : `<section id="enter" ${settings ? "hidden" : ""} aria-labelledby="enter-title"><div class="step">
<h1 id="enter-title" tabindex="-1">${stored ? "Enter a new settings code" : "Now give your site its settings."}</h1>
<p id="enter-instructions">${effective.from === "none" ? "This site has no settings yet. " : ""}Get a settings code from the <a href="https://pandoexchange.com/build">Pando Exchange builder</a>, then paste it below.</p>
<form id="code-form" class="block" autocomplete="off"><label for="settings-code">Settings code</label>
<textarea class="input" id="settings-code" maxlength="${MAX_CODE_LENGTH}" spellcheck="false" autocapitalize="off" required disabled></textarea>
<p class="notice" id="code-error" role="status" hidden></p></form>
<noscript><p>Turn on JavaScript to review and store your code. You can also set up the marketplace by hand in your hosting dashboard.</p></noscript>
</div><div class="foot" id="code-actions" hidden><button class="btn" type="submit" form="code-form">Review settings</button></div></section>
<section id="review" hidden aria-labelledby="review-title"><div class="step">
<h1 id="review-title" tabindex="-1">Check your settings</h1>
<p class="notice" id="claim-error" role="status" hidden></p>
<div id="claim-unlock-steps" class="replace" hidden><h2>Change settings</h2>${changeSteps(offers)}</div>
<dl id="terms" class="block terms"></dl>
<form id="claim-form" class="block" autocomplete="off"><label for="admin-token">Admin token</label>
<input class="input" id="admin-token" type="password" spellcheck="false" autocapitalize="off" required>
<p class="note">Enter the <code>MARKET_ADMIN_TOKEN</code> you set in your hosting dashboard.</p></form>
</div><div class="foot"><button class="quiet" id="edit-code" type="button">Change code</button><button class="btn" id="store-settings" type="submit" form="claim-form">Store settings</button></div></section>`}
<details class="manual" id="manual-settings"${settings ? "" : " open"}><summary>Set up by hand in ${host}</summary>
<p>Open ${dashboard}. Keep these values in your hosting dashboard.</p>
${host === "Cloudflare" ? `<p>For a custom domain, select your domain in Cloudflare and open <strong>SSL/TLS → Edge Certificates</strong>. After HTTPS works on the zone’s hostnames, enable <strong>Always Use HTTPS</strong> and <strong>HTTP Strict Transport Security (HSTS)</strong>.</p>
<p>Enable <strong>DNSSEC</strong> under <strong>DNS → Settings</strong>. Add <strong>CAA</strong> records for your certificate issuers under <strong>DNS → Records</strong>. <a href="https://docs.pandoexchange.com/deploy#require-https-on-your-domain" rel="noreferrer">Custom domain setup and verification</a></p>` : ""}
<ul>${secrets.map(name => `<li><code>${name}</code>${name === "RPC_URL" ? rpcDescription : ""}</li>`).join("")}</ul>
${databaseMissing && !settings && !hosting ? `<p>${databaseCheckNote}</p>` : ""}
${settings?.chainId === SEPOLIA ? `<p>To use hosting variables, set <code>MARKET_CHAIN_ID</code> to 11155111, <code>MARKET_COLLECTIONS</code> and <code>FEE_BPS</code>. Set <code>FEE_RECIPIENT</code> when the fee is above 0%. To add a fee later, set both fee variables and redeploy. Name each Sepolia collection in the JSON array in <code>MARKET_REVIEWED_COLLECTIONS</code>, with its address, a name and an empty OpenSea slug. OpenSea and NFTX V2 are not on the Sepolia test network, and the optional indexed data covers Ethereum and Ink only. Leave <code>PANDO_DATA_ORIGIN</code> unset. Unset, <code>MARKET_VENUES</code> means your own listings and offers and NFTX V4's test pools; set it to <code>native</code> for your own only.</p>`
  : `<p>To use hosting variables, set <code>MARKET_CHAIN_ID</code>, <code>MARKET_COLLECTIONS</code> and <code>FEE_BPS</code>. Set <code>FEE_RECIPIENT</code> when the fee is above 0%. To add a fee later, set both fee variables and redeploy. For an Ethereum collection that is not built in, append a record to the JSON array in <code>MARKET_REVIEWED_COLLECTIONS</code>. You can set <code>PANDO_DATA_ORIGIN</code> for optional indexed data.</p>`}
${dataConfigured ? '<p><a href="/operator/data">Operator data</a></p>' : ""}</details>
</main></body></html>`;
  return new Response(html, { status, headers: { ...setupHeaders, "Content-Type": "text/html; charset=utf-8" } });
}

/** Compatibility for the Vercel entry point until it calls the shared routes directly. */
export function marketplaceSetup(host: Host, _fields: string[], options: { status?: number; dataConfigured?: boolean; [key: string]: unknown } = {}) {
  return renderSetup(host, { from: "none", settings: null }, Boolean(options.dataConfigured), options.status);
}
