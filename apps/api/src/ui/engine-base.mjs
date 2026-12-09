// Engine. The base layer every storefront page sends before its design.
//
// Plain JavaScript with no imports, for the same reason as design-check.mjs.
//
// It sits in the CSS cascade layer `engine`, sent first, so any rule a design
// writes outside a layer (or in a layer of its own, declared later) wins over
// it without effort. What it is for:
//   - a design that says nothing about a layout container still gets a page
//     that works: the item grid is a grid, the cart and the token sheet open
//     where they should, the header holds together;
//   - markup a later engine release adds is styled before a design knows of it.
//
// The rule that keeps it from changing a shipped design: every declaration in
// ENGINE_BASE_COPIED appears, character for character, on the same selector
// under the same @media condition in Trader's stylesheets (and so in
// Gallery's, which share them), outside any layer. An unlayered declaration
// always beats a layered one, so on those designs no base declaration ever
// decides a value. design.node-tests.mjs checks this rule for every shipped
// design, and the populated-page comparison confirms it in a browser.
// ENGINE_BASE_OWN holds rules for engine markup no shipped design styles
// (the test checks that none of their selectors appears in a shipped design).
//
// Keep it small: it is a floor, not a design. No transitions, no animations,
// no !important (inside a layer, !important would beat a design's own rule).

export const ENGINE_LAYER = 'engine';

/** Copied from themes/trader/site.css and market.css. See the rule above. */
export const ENGINE_BASE_COPIED = `*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:400 15px/1.5 var(--font)}
.wrap{max-width:1120px;margin:0 auto;padding:0 20px}
.top{position:sticky;top:0;z-index:5;border-bottom:1px solid var(--line);background:color-mix(in srgb,var(--paper) 86%,transparent)}
.top .wrap{display:flex;align-items:center;gap:28px;height:56px}
.wallet{position:relative;flex:none;margin-left:auto}
.wallet-menu{position:absolute;right:0;top:calc(100% + 10px);z-index:6;width:min(356px,calc(100vw - 32px));padding:14px;border:1px solid var(--line);border-radius:12px;background:var(--paper);box-shadow:0 10px 30px rgb(0 0 0/.14);font-size:13px}
.wallet-menu[hidden]{display:none}
footer{margin-top:64px;border-top:1px solid var(--line);color:var(--soft);font-size:13px}
footer .wrap{padding-top:18px;padding-bottom:32px;display:flex;flex-wrap:wrap;gap:8px 24px;justify-content:space-between}
footer nav{display:flex;gap:18px}
.btn{font:550 14px/1 var(--font);padding:9px 14px;border-radius:8px;border:1px solid var(--line);background:var(--paper);color:var(--ink);cursor:pointer}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(146px,100%),1fr));gap:24px 16px;margin-top:16px}
.grid .empty{grid-column:1/-1}
.card{all:unset;display:block;cursor:pointer;min-width:0}
.art{display:block;aspect-ratio:1;background:var(--wash);border-radius:10px;overflow:hidden}
.art img{display:block;width:100%;height:100%;object-fit:cover}
.market-layout{min-width:0}
:root{--side-w:min(360px,calc(100vw - 2 * var(--edge)));--bar-h:68px;--edge:32px;--side-top:76px}
body:has(.market-layout){padding-bottom:calc(var(--bar-h) + 24px)}
.sweep{position:fixed;z-index:18;left:0;right:0;bottom:0;padding:10px 0 calc(10px + env(safe-area-inset-bottom));background:color-mix(in srgb,var(--paper) 94%,transparent);border-top:1px solid var(--line)}
.sweep[hidden]{display:none}
.cart{border:1px solid var(--line);border-radius:16px;background:var(--paper);min-width:0;overflow:hidden}
.cart-close,.cart-remove{display:grid;place-items:center;flex:none;font:400 24px/1 var(--font);width:32px;height:32px;padding:0;border:0;border-radius:7px;background:none;color:var(--soft);cursor:pointer}
.cart-backdrop{display:none}
.cart.drawer{background:var(--raise)}
.cart.drawer .cart-close{display:grid}
.market-col{min-width:0}
.market-close{display:none;place-items:center;flex:none;width:32px;height:32px;padding:0;border:0;border-radius:7px;background:none;color:var(--soft);font:400 24px/1 var(--font);cursor:pointer}
.market-close{align-self:flex-end}
.sheet{border:0;padding:0;border-radius:16px;width:min(500px,calc(100vw - 24px));max-height:calc(100dvh - 24px);background:var(--paper);color:var(--ink);overflow:auto}
.sheet::backdrop{background:rgb(13 21 38/.6)}
.sheet .sheet-art{display:grid;place-items:center;width:min(100%,54vh);aspect-ratio:1;margin:0 auto;border-radius:0;background:var(--wash);overflow:hidden}
.sheet .sheet-art img{width:100%;height:100%;object-fit:contain}
.sheet[open]{display:flex;flex-direction:column}
@media (min-width:901px) and (min-height:601px){
.cart.drawer{position:fixed;z-index:25;top:var(--side-top);bottom:var(--bar-h);right:var(--edge);width:var(--side-w);max-height:none;margin:0;border-bottom:0;border-radius:16px 16px 0 0;display:flex;flex-direction:column;box-shadow:var(--shadow);transform:translateX(calc(100% + var(--edge) + 12px));visibility:hidden}
.cart.drawer[data-open="1"]{transform:none;visibility:visible}
}
@media (max-width:900px),(max-height:600px){
body.cart-open{overflow:hidden}
.cart.drawer{position:fixed;z-index:31;bottom:0;left:0;right:0;width:min(100%,560px);margin:0 auto;border-radius:18px 18px 0 0;max-height:85dvh;display:none}
.cart[data-open="1"]{display:flex;flex-direction:column}
.cart-close{display:grid}
.cart-backdrop:not([hidden]){display:block;position:fixed;z-index:30;inset:0;border:0;border-radius:0;background:rgb(13 21 38/.5);cursor:pointer}
}
@media (min-width:1280px) and (min-height:601px){
[data-market="open"] .market-layout{display:grid;grid-template-columns:minmax(0,1fr) var(--side-w);gap:28px;align-items:start}
:root:not([data-market="open"]) .market-col{display:none}
.market-col{position:sticky;top:76px;display:flex;flex-direction:column;height:calc(100dvh - var(--side-top) - var(--bar-h));overflow:auto}
}
@media (max-width:1279px),(max-height:600px){
.market-col{position:fixed;z-index:24;top:var(--side-top);right:var(--edge);bottom:var(--bar-h);width:var(--side-w);display:flex;flex-direction:column;gap:10px;padding:6px;border:1px solid var(--line);border-bottom:0;border-radius:18px 18px 0 0;background:var(--paper);box-shadow:var(--shadow);overflow:auto;transform:translateX(calc(100% + var(--edge) + 12px));visibility:hidden}
[data-market="open"] .market-col{transform:none;visibility:visible}
.market-close{display:grid}
}
@media (max-width:900px),(max-height:600px){
.market-col{z-index:31;top:auto;left:0;right:0;bottom:0;width:min(100%,560px);max-height:85dvh;margin:0 auto;border-radius:18px 18px 0 0;transform:translateY(105%)}
}
@media (min-width:760px){
.sheet{width:min(1000px,calc(100vw - 48px))}
}
`;

/**
 * Engine markup that no shipped design styles. Today: the links an operator
 * declares in theme.json, shown as a group of their own.
 */
export const ENGINE_BASE_OWN = `.theme-links,.theme-links>*{all:revert!important;visibility:visible!important;opacity:1!important;position:static!important}
.theme-links{display:flex!important;flex-wrap:wrap!important;align-items:baseline!important;gap:4px 14px!important}
.theme-links-label{display:inline!important;font-weight:600!important}
.theme-links a{text-decoration:underline!important}
.theme-links a::before,.theme-links a::after{content:none!important}
`;

/**
 * The floor for a site with exactly one Ethereum collection: its landing page.
 * Sent only on such a site (layout.ts), after ENGINE_BASE and in the same
 * layer, so Pando's own pages and a site with several collections never carry
 * it. The same copying rule holds against each shipped design's
 * one-collection.css: every declaration here appears there on the same
 * selector, so on a shipped design it decides nothing. A design with no
 * one-collection.css (one older than the file) still gets a landing page laid
 * out by these rules. Every selector is scoped to [data-one-collection].
 */
export const ENGINE_BASE_ONE_COLLECTION_COPIED = `:where([data-one-collection]) .landing{display:grid;gap:48px;padding-top:32px}
:where([data-one-collection]) .landing-hero{display:grid;gap:20px 48px;grid-template-columns:minmax(0,1fr)}
:where([data-one-collection]) .landing-id{display:flex;align-items:center;gap:16px;min-width:0}
:where([data-one-collection]) .landing-id>div{min-width:0}
:where([data-one-collection]) .landing-logo{display:grid;place-items:center;flex:none;width:72px;height:72px;border-radius:var(--r3);background:var(--wash);object-fit:cover}
:where([data-one-collection]) .landing h1{font-size:clamp(30px,4.6vw,48px);line-height:1.05;letter-spacing:-.03em;font-weight:750;overflow-wrap:anywhere}
:where([data-one-collection]) .landing-lead{max-width:56ch;color:var(--soft);font-size:17px;line-height:1.5;overflow-wrap:anywhere}
:where([data-one-collection]) .landing-figures{display:grid;grid-template-columns:repeat(3,minmax(0,auto));justify-content:start;margin:0;padding:14px 0;border-block:1px solid var(--line)}
:where([data-one-collection]) .landing-figure{min-width:0;padding-right:28px;margin-right:28px;border-right:1px solid var(--line)}
:where([data-one-collection]) .landing-figure:last-child{padding-right:0;margin-right:0;border-right:0}
:where([data-one-collection]) .landing-figure dt{color:var(--soft);font-size:13px}
:where([data-one-collection]) .landing-figure dd{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 8px;margin-top:2px;font-size:20px;font-weight:650}
:where([data-one-collection]) .landing-actions{display:flex;flex-wrap:wrap;gap:12px}
:where([data-one-collection]) .landing-actions .btn,:where([data-one-collection]) .landing-close .btn{display:inline-flex;align-items:center;justify-content:center;text-decoration:none}
:where([data-one-collection]) .landing-art{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin:0;padding:0;list-style:none}
:where([data-one-collection]) .landing-art a{display:block;aspect-ratio:1;overflow:hidden;border-radius:var(--r3);background:var(--wash)}
:where([data-one-collection]) .landing-art img{display:block;width:100%;height:100%;object-fit:cover}
:where([data-one-collection]) .landing-points{display:grid;gap:40px}
:where([data-one-collection]) .landing-buy{display:grid;grid-template-columns:minmax(0,1fr);gap:16px}
:where([data-one-collection]) .landing-point{display:flex;flex-direction:column;gap:10px;min-width:0;padding:0;border:0;border-radius:0;background:none}
:where([data-one-collection]) .landing-point p{color:var(--soft);line-height:1.55}
:where([data-one-collection]) .landing-point code{font:13px var(--mono);white-space:nowrap}
:where([data-one-collection]) .landing-subpoints{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr));gap:16px;margin-top:8px;padding-top:18px;border-top:1px solid var(--line)}
:where([data-one-collection]) .landing-more{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(260px,100%),1fr));gap:28px 32px}
:where([data-one-collection]) .landing-close{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:16px;padding:28px 0 0;border-top:1px solid var(--line)}
@media (max-width:760px){
:where([data-one-collection]) .landing-figure{padding-right:16px;margin-right:16px}
:where([data-one-collection]) .landing-logo{width:48px;height:48px}
:where([data-one-collection]) .landing-lead{font-size:16px}
}
`;

/** The layer as it goes into a page's <style>, before the design. */
export const ENGINE_BASE = `@layer ${ENGINE_LAYER}{\n${ENGINE_BASE_COPIED}${ENGINE_BASE_OWN}}\n`;

/** The one-collection floor as it goes into a page's <style>, after ENGINE_BASE. */
export const ENGINE_BASE_ONE_COLLECTION = `@layer ${ENGINE_LAYER}{\n${ENGINE_BASE_ONE_COLLECTION_COPIED}}\n`;


/**
 * Layout for shared markup on pages whose design has no one-collection rules.
 * These rules follow the shared design styles and precede the operator's custom.css.
 */
export const ENGINE_ONE_COLLECTION_FALLBACK = `[data-one-collection] .top .wrap{
  flex-wrap:wrap;
  height:auto;
  min-height:56px;
  row-gap:6px;
  padding-top:6px;
  padding-bottom:6px;
}
[data-one-collection] .top .brand{flex:0 1 auto;min-width:0;max-width:100%;visibility:visible}
[data-one-collection] .top .brand>span:last-child{
  display:block;
  min-width:0;
  max-width:none;
  overflow:visible;
  -webkit-line-clamp:none;
  line-clamp:none;
  overflow-wrap:anywhere;
  line-height:1.2;
}
[data-one-collection] .top .wrap{flex-direction:row-reverse;flex-wrap:wrap-reverse;justify-content:flex-end}
[data-one-collection] .top .wrap>*{order:1}
[data-one-collection] .top .wallet{order:2;flex:none;margin-left:0}
[data-one-collection] .top .search-launch{order:3;margin-left:auto}
[data-one-collection] .top .main{order:4}
[data-one-collection] .top .brand{order:5}
@media(max-width:600px){
  [data-one-collection] .top .wrap{column-gap:8px}
  [data-one-collection] .top .brand>span:last-child{font-size:15px;line-height:1.15}
  :where([data-one-collection]) .main-single a{white-space:nowrap}
}
@media(max-width:480px){
  :where([data-one-collection]) .top .main-single{display:none}
}
/* Long names elsewhere: the collection's name, the operator's name in the footer,
   and a price written to many decimals wrap inside their box instead of
   pushing the page sideways or over the next figure. */
[data-one-collection] .desk-band h1,[data-one-collection] .col-head h1{min-width:0;overflow-wrap:anywhere}
[data-one-collection] .col-head>div{min-width:0}
[data-one-collection] footer .wrap>*{min-width:0;max-width:100%;overflow-wrap:anywhere}
[data-one-collection] .landing-figure dd .px,[data-one-collection] .desk-stats dd .px{white-space:normal;overflow-wrap:anywhere}
[data-one-collection] .landing-figure,[data-one-collection] .desk-stats .stat{min-width:0}
/* Trader's rows on a one-collection site: a price, a venue or a token's name is
   never cut off. Each wraps inside its cell, between words first and then
   between digits for a price written to many decimals. */
[data-one-collection]:is(:root[data-view="rows"] *) .catalogue-inventory .token-tile .cat-market,
[data-one-collection]:is(:root[data-view="rows"] *) .catalogue-inventory .token-tile .cat-name{
  white-space:normal;
  overflow:visible;
  text-overflow:clip;
  overflow-wrap:anywhere;
}
[data-one-collection]:is(:root[data-view="rows"] *) .catalogue-inventory .token-tile .cat-market{line-height:1.3}
[data-one-collection]:is(:root[data-view="rows"] *) .list-wrap .price{white-space:normal;overflow-wrap:anywhere}
@container catalogue (max-width:439px){
  [data-one-collection]:is(:root[data-view="rows"] *) .catalogue-inventory .token-tile>.card{grid-template-columns:36px max-content minmax(0,1fr)}
}
/* For sale's rows on a phone: the token and its venue keep their width, the price takes the rest and wraps in it. */
@container list (max-width:429px){
  [data-one-collection]:is(:root[data-view="rows"] *) .list-head,
  [data-one-collection]:is(:root[data-view="rows"] *) .list-wrap .card{grid-template-columns:36px max-content minmax(0,1fr)}
}
/* A missing image in a row's small thumbnail: a quiet pattern rather than a
   token number too large for the box (the number is in the next cell). */
[data-one-collection]:is(:root[data-view="rows"] *) .token-tile .art-plain span{font-size:0}
/* A token's name on a card wraps inside the card. */
[data-one-collection] .token-tile .cat-name{min-width:0;overflow-wrap:anywhere}
[data-one-collection] footer [data-fee-recipient] code{overflow-wrap:anywhere}
[data-one-collection] .logo-lg.logo-plain{display:grid;font-size:26px}
@media(max-width:600px){
  [data-one-collection] .sheet-price{flex-wrap:wrap}
  [data-one-collection] .sheet-price b{min-width:0;overflow-wrap:anywhere}
  [data-one-collection] .bar-cart .total{white-space:normal;overflow:visible;overflow-wrap:anywhere;text-align:left}
}
`;
