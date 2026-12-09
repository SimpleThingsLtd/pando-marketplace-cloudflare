// These assets are served by URL, so the import graph cannot discover them.
export const marketplaceAssets = new Set(`
alerts.js app.js bulk-listings.js cancel.js capabilities.js catalogue.js chains.js checkout.js
depth.js favicon.svg filter.js fonts/hanken-grotesk.woff2 hub-offers.js impact.js insights.js
listing-review.js wallet-review.js listing.js market-data.js nftx-routes-data.js nftx-routes.js nftx-venue.js
operator-payment.js page-context.js render.js search.js sell.js sent.js site-voice.js sweep.js theme.js venue-pages.js
wallet-order-forms.js wallet-provider.js wallet.js venues/opensea-mark-black.svg venues/opensea-mark-white.svg
`.trim().split(/\s+/));
