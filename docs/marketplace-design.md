# Changing how your marketplace looks

Your marketplace's look lives in one folder: `themes/trader/` on Cloudflare (or `themes/gallery/`, if your Cloudflare site uses Gallery), or `themes/plain/` on Vercel, which has that one design only. Everything in it is plain CSS, HTML, JSON or an image. You do not need to write TypeScript. You edit a file, commit it and deploy as usual. Your host's normal build picks the change up.

The rest of the repository is the engine: it reads venues, builds orders, shows the review before a wallet signs, and keeps the page secure. An update replaces engine files. It never replaces your edits under `themes/` (see the last section).

## The files

Replace `<design>` with `trader` on Cloudflare or `plain` on Vercel.

| File | What it does |
| --- | --- |
| `themes/<design>/theme.json` | The design's name, its contract number, which template it is for, the order of its stylesheets, any links to your other sites, and (Cloudflare) the default view. |
| `themes/<design>/tokens.css` | Colours and type (and on Cloudflare, spacing and corner sizes), for light and dark. Loaded first. |
| `themes/trader/site.css` | Cloudflare only. The header, the footer, the token pages, the cart, the forms and the API page. |
| `themes/<design>/market.css` | On Cloudflare, the collection pages: rows, cards, filters, charts and activity. On Vercel, the storefront layout, panels, inventory table, filters and cart dialog. |
| `themes/trader/one-collection.css` | Cloudflare only, optional. The landing page, the header and nav of a site with one collection, and that site's versions of the collection pages. Sent only on a site with exactly one Ethereum collection (below). |
| `themes/<design>/custom.css` | Your own rules. Loaded last. Ships holding only a comment. |
| `themes/<design>/frame.html` | The page's outer markup: where the header, the main content and (Cloudflare) the footer go. |
| `themes/<design>/logo.svg` | Optional. Your logo, shown beside the site name. |

The engine loads `tokens.css`, then each file named in `stylesheets` in `theme.json`, in that order, then, on a Cloudflare site with exactly one Ethereum collection, `one-collection.css`, then `custom.css`. On Cloudflare, all of them go into every page inside one `<style>` element, so the first paint needs no second request. On Vercel, the build writes each stylesheet to `/themes/plain/` and the page loads them with `<link rel="stylesheet">` tags in that order.

Only these kinds of file are allowed under `themes/`: `.css`, `.html`, `.svg`, `.json`, `.woff2`, `.png`, `.ico` and `.md`. The build refuses anything else. File and folder names use letters, digits, `.`, `-` and `_`, and do not start or end with `.`. Links (symbolic links) are refused anywhere under `themes/`, including `themes/` itself.

Files your computer or editor leaves behind are ignored when Git does not track them: `.DS_Store`, `Thumbs.db`, `desktop.ini`, and names ending in `~`, `.swp` or `.swo`. They are never copied to your site. If one is committed, the build refuses it; remove it with `git rm --cached <file>`. The updater treats the same files the same way.

## theme.json

Cloudflare (`themes/trader/theme.json`):

```json
{
  "name": "Trader",
  "contract": 1,
  "template": "cloudflare",
  "defaultView": "rows",
  "stylesheets": ["site.css", "market.css"]
}
```

Vercel (`themes/plain/theme.json`):

```json
{
  "name": "Plain",
  "contract": 1,
  "template": "vercel",
  "stylesheets": ["market.css"]
}
```

- `name`: the design's name as people see it, 1 to 60 characters.
- `contract`: the version of the rules the design is written for. Leave it at `1`.
- `template`: `"cloudflare"` or `"vercel"`. Leaving it out means `"cloudflare"`. Each template ignores designs written for the other template, as if their folders were not there. On Cloudflare, a site whose settings name a design for Vercel uses Trader, and `/setup` says so.
- `defaultView` (Cloudflare only): `"rows"` or `"grid"` (below).
- `stylesheets`: the files loaded between `tokens.css` and `custom.css`, in order.
- `links`: optional links to your other sites (below).
- `home` (Cloudflare only): what the home page of a site with one collection shows, `"landing"` (the default) or `"collection"` (below).
- `intro`: optional. One line of your own, in plain text, introducing your collection: up to 280 characters, no line breaks, and no `<` or `>`, because it cannot hold markup. The engine escapes it. On Cloudflare it leads the landing page; on Vercel it leads the introduction above the table. Without it, both pages still read well.

`stylesheets` must name at least one file, and every file it names, and `tokens.css`, must hold at least one rule once comments are removed. `custom.css` alone may hold only a comment. If one of these is missing or empty, the build stops for the template's default design (Trader on Cloudflare, Plain on Vercel), with the file and line, and sets any other design aside. This catches a manifest that lost its `stylesheets` line, or a file emptied by accident. It is the same on both templates.

There is no list of classes your stylesheets must style, on either template. Such a list cannot tell whether a page has a usable layout: a stylesheet of empty rules would pass it, and a sound design written another way would fail it. What keeps the page working instead:

- On Cloudflare, the engine's base styles (next section).
- On Vercel, the engine's own markup. The parts the page cannot work without are filled into the frame's slots by the engine, whole: the sidebar with its cart, wallet review and purchase tracking (`<!-- slot:sidebar -->`), the fee line, the inventory table and its filters, the wallet button, and the cart dialog and its launcher, which the engine places after the frame. They rely on nothing in a design's stylesheets to open or to be seen. A Vercel design whose `market.css` holds one empty rule still gives a page on which the cart opens on a phone and the review, its buttons and the fee line can be read; the template's tests check exactly that. What such a page loses is its look: the two columns, the panels, the fixed "View cart" button on a phone, and the sticky sidebar. The Vercel page has no base styles of its own, because none of this is needed for it to work.

## The engine's base styles (Cloudflare)

Before your design, every Cloudflare page carries a small set of base styles from the engine, in a CSS cascade layer called `engine`. They give the page a working layout when a design says nothing about it: the item grid is a grid, the cart and the token sheet open where they should, and the header holds together. They also style markup a later engine release adds before your design knows about it.

Any rule you write wins over them without effort, because rules outside a layer beat rules inside one, and so does a layer of your own. The Cloudflare template's two designs, Trader and Gallery, repeat every base rule in their own stylesheets, so the base changes nothing on their pages. Do not name a layer of your own `engine`: the build refuses it.

These base styles make a page work. They do not stop your own stylesheets hiding what the engine shows: see **Your stylesheets can hide anything**, below.

## Change a colour

Open `themes/trader/tokens.css` (Cloudflare) or `themes/plain/tokens.css` (Vercel). The first `:root{` block is light mode. The block under `:root[data-theme="dark"]{` is dark mode. Each colour is one line.

To change the green used for buttons and links (and on Cloudflare, the live dot), change `--accent` in both blocks:

```css
  --accent:#c2410c;
```

Every shipped design uses `--paper` for the page background, `--ink` for the text, `--soft` for secondary text, `--line` for hairlines and `--on-accent` for text on an accent background. On Cloudflare, `--accent-strong` is the hover shade and `--accent-wash` is the pale background behind selected items; change them too if the new colour needs it. On Vercel, `--panel` is the card background, `--header` and `--header-ink` colour the top bar, `--focus` is the focus ring, and `--scrim` and `--shadow` style the cart dialog and narrow-screen cart button.

## Change the font

The font is `--font` in `tokens.css`. To use a font already on your visitors' machines, change that line:

```css
  --font:Georgia,"Times New Roman",serif;
```

To use your own font file (replacing `<design>` with `trader` on Cloudflare or `plain` on Vercel):

1. Put the file at `themes/<design>/fonts/brand.woff2`. Only `.woff2` fonts are served. A font is always a file in your design's folder: the page's security policy loads fonts from your own site only, on both templates, so a font written into the stylesheet itself would never load, and the build refuses one.
2. Add this to `themes/<design>/custom.css`:

   ```css
   @font-face{font-family:"Brand";src:url("/themes/<design>/fonts/brand.woff2") format("woff2");font-display:swap}
   :root{--font:"Brand",system-ui,sans-serif}
   ```

The build copies `.woff2`, `.png` and `.ico` files from `themes/<design>/` to `/themes/<design>/` on your site. Check that your font's licence lets you serve it from your own site.

## Where a stylesheet's files must live

A stylesheet can only use files from its own design folder, and only the kinds the site serves: `.woff2`, `.png` and `.ico`. Write each address from the site's root, with the design's folder name, such as `url("/themes/trader/img/stripe.png")` or `url("/themes/plain/img/stripe.png")`. A relative address such as `url("img/stripe.png")` is refused; on Cloudflare, styles are part of each page and a relative address would be read from the page's own path, so both templates enforce the same root-relative form.

Two other kinds of address are allowed:

- `/fonts/hanken-grotesk.woff2`, the engine's own font, which both templates serve;
- a `data:` image (`data:image/png`, `gif`, `webp`, `jpeg` or `svg+xml`). It holds the image inside the address, so nothing is fetched. Fonts cannot be written this way (see **Change the font**).

Anything else is refused with the file and line: an address on another site, `//`, another design's folder, a file the design does not have, an `.svg` file (not served), and `@import` (list the file in `stylesheets` instead). The check reads `url()`, `src()`, `image-set()`, `-webkit-image-set()` and `@import` the way a browser does, whatever the case, quoting, comments or escapes.

On Cloudflare the files are joined into one `<style>` element, so each stylesheet must end where a browser would start reading a new rule: after a closing `}`, or after the `;` that ends an at-rule such as `@layer base;`. A file that ends with anything still open (a comment, a string, a bracket, a block), or in the middle of a rule (`@layer base` with no `;`, a selector with no block, a stray `\` or `/`), is refused with the file and the line the unfinished part starts on, because it would swallow or change the next file's first rule. `@namespace` is refused for the same reason: it would change how every later file is read. Vercel loads each file on its own, but the same rules apply there, so a stylesheet is written the same way for either template.

On Cloudflare, `--mono` is the font for addresses and code.

## Change spacing and corners

On Cloudflare, `themes/trader/tokens.css` holds the spacing steps `--s1` to `--s6` (4 to 32 pixels), the corner sizes `--r1` to `--r4` and the text sizes `--t-xs` to `--t-2xl`. The collection pages use them most; much of the other spacing is written directly in `site.css` and `market.css`. On Vercel, spacing and corner sizes are written directly in `themes/plain/market.css`. To change one part of a page on either template, add a rule to `custom.css` (below).

## Add your logo

Save your logo as `themes/trader/logo.svg` (Cloudflare) or `themes/plain/logo.svg` (Vercel). The header shows it beside your site name (24 pixels high on Cloudflare, `1.5rem` high on Vercel). Without the file, the header shows the name alone.

The file must start with an `<svg` element and be no larger than 32 KB, counted in bytes as the file is saved (32,768 bytes; letters outside English take two to four bytes each). The engine puts it on the page as an image (an `<img>` whose address holds the file), never as markup, so nothing inside the SVG can run. A script or a link to another site inside the file does nothing.

## Add your own rules

Put your own CSS in `themes/trader/custom.css` (Cloudflare) or `themes/plain/custom.css` (Vercel). It is loaded after every other file in the design, so a rule there wins over the same rule elsewhere. For example, on Cloudflare, to make the header taller and the site name larger:

```css
.top .wrap{height:72px}
.brand{font-size:22px}
```

On Vercel:

```css
header{padding-block:1.5rem}
header strong{font-size:1.25rem}
```

Releases never change `custom.css`, so an update never has to merge it. Keeping your changes there is the easiest way to keep updates clean.

## Your stylesheets can hide anything

This is true on both templates, of every stylesheet in your design: `tokens.css`, `custom.css` and each file named in `stylesheets`.

A stylesheet can hide anything on the page, including a price, a fee line, a venue, the listing form, and the text of a review or its buttons. It can do it with `display:none`, with text the colour of its background, by covering the text with something else, by moving it off the screen, and in many other ways. `npm run check:theme` and the build cannot detect this, because CSS can do it in too many ways for a check to list. If you edit a stylesheet, you are responsible for what your visitors can no longer see.

After any change to a stylesheet, preview your site (**See your change locally**, below), on a phone-sized window as well as a wide one, in light and dark. Then look at two things before you deploy:

- **A purchase review.** Put an NFT in the cart and open the review your wallet is asked to approve (on Vercel, **Review cart**). The review's text, the amounts and fees in it, and the buttons to confirm and to dismiss it must be readable.
- **A listing review.** Start a listing and open its review (on Vercel, fill in **List an NFT** and press **Review listing**). The price, the fee line and your proceeds must be readable.

The designs as shipped are checked in a browser by the templates' own tests: on Vercel, that the review's text and buttons, the fee line, the venue selector and the listing form are painted where a visitor can see them; on Cloudflare, that prices, venues, fee lines, the disclosure, the wallet button and the review buttons are legible in each shipped design. Those tests run on the shipped designs, not on your edits.

## Change the default view (Cloudflare)

On Cloudflare, collection pages show NFTs as rows or as cards. The design chooses which a visitor sees first. In `themes/trader/theme.json`, change `defaultView` to `"grid"` for cards or `"rows"` for rows:

```json
  "defaultView": "grid",
```

A visitor who presses Rows or Cards keeps their own choice in their browser.

## The home page of a site with one collection (Cloudflare)

Most sites carry one collection. On those, the home page is a landing page: the collection's name and art, your `intro` line (or, without one, a sentence that opens with a figure: the listing behind the floor, its price and where it is), the floor, how many are for sale and the best offer, a button into the items, and a section for each thing the site does for a buyer or a seller.

Every sentence on it says only what is so for your site and your collection at that moment:

- A venue is named only when it can trade the collection here. OpenSea when it is on; your own listings when they are on and the collection's transfer rules allow them; an NFTX pool only when the book holds a current quote for it. A pool that has not been read, or whose read failed, is not mentioned.
- The sweep appears only when the site's own checkout can buy from at least one of those, and says "across" only when there is more than one. Listings that can only be bought on OpenSea are said to be left out of it.
- A saving from letting the pool choose is claimed only when the two prices differ as printed.
- The fee is stated as a term of listings and offers signed from now, including when it is zero; orders already signed keep the terms they were signed with.
- The promise that a purchase is simulated from the visitor's address covers the site's own checkout, never a listing that opens on its venue.
- A site on which nothing can be bought or sold says so plainly.

The figures are the collection page's own. A figure that could not be read says Unknown. For sale is the exact count when every venue you have on gave a complete read, "At least" a number when only part of it was read, and Unknown when nothing can be said. A site with several collections keeps its list of collections as the home page, and on Vercel no introduction.

Buying leads: comparing venues and sweeping get the room, with letting the pool choose and basket pricing inside the sweep, and the note on the visitor's wallet beside them. Finding, selling and listing follow, smaller.

To open on the collection's items instead, as sites did before the landing page, set `"home": "collection"` in `theme.json`:

```json
  "home": "collection",
```

On a site with one collection, the header's links go to All items and For sale, and the site's name is the way home. On a phone the two links give way to the name, the search, the wallet and the theme switch. The name is never cut off: when it and the controls do not fit on one line, the controls move to a second line under it, and a name longer than the line wraps, between letters if it has no spaces.

The landing page's classes, for `custom.css`:

| Class | What it is |
| --- | --- |
| `.landing` | The whole page |
| `.landing-hero` | The first screen: name, art, figures and buttons |
| `.landing-id`, `.landing-logo`, `.landing-lead` | The logo and name, and your `intro` line (or the engine's sentence) |
| `.landing-figures`, `.landing-figure` | The floor, for sale and best offer |
| `.landing-actions`, `.landing-enter` | The buttons; `.landing-enter` is the way into the items |
| `.landing-art` | Some of the NFTs for sale, cheapest first |
| `.landing-price` | The figure in the engine's opening sentence |
| `.landing-points` | Everything between the first screen and the last button |
| `.landing-buy` | Comparing and sweeping, and the wallet note (an `aside`) beside them |
| `.landing-subpoints` | Inside the sweep: letting the pool choose and basket pricing (each with an `h3`) |
| `.landing-more` | Finding, selling and listing |
| `.landing-point`, `.landing-feature` | Each section, and the feature it names |
| `.landing-close` | The last button |

Each section also carries `data-landing` with its name (`venues`, `sweep`, `random`, `pools`, `find`, `sell`, `list`, `wallet`), so you can style one alone, for example `[data-landing="wallet"]{...}`. The engine's base styles lay the page out even if your design predates it.

### one-collection.css

Everything that exists only for a site with one collection lives in its own file, `themes/<design>/one-collection.css`: the landing page, that site's header and nav, and its versions of the collection pages (Trader's rows that never cut a price off, Gallery's phone layout with the art first). The engine sends it only on a Cloudflare site whose settings list exactly one Ethereum collection, after the files in `stylesheets` and before `custom.css`. A site with several collections, an Ink site and Pando's own marketplace never receive it, so nothing in it can change how they look.

Do not list it in `stylesheets`: the engine loads it by name, and the build refuses it there. It obeys every rule the other stylesheets do: the kinds of address it may use, how it must end, no `</style`. Like `custom.css`, it may hold only a comment.

Every page of such a site carries `data-one-collection` on `<body>`. Start every selector in `one-collection.css` with `:where([data-one-collection])`, which matches only there and adds nothing to a selector's weight, so the rule wins or loses exactly as it would without it:

```css
:where([data-one-collection]) .landing h1{font-size:56px}
```

Write `[data-one-collection]` without `:where()` when the rule must outweigh a rule in your other stylesheets, as the shipped header rules do. Then a rule stays where it belongs even if it is later copied into another file. The shipped designs follow this, and a test in this repository fails if any rule in their `one-collection.css` could apply on another site. Inside the file, use `@media`, `@supports` and `@container` freely; leave `@font-face`, `@keyframes`, `@import` and `@layer` statements to the other files.

Gallery's `one-collection.css` starts with Trader's, byte for byte, and adds Gallery's own rules after it, as Gallery keeps Trader's `site.css` and `market.css` and adds `gallery.css`.

**A design without the file.** A design written before `one-collection.css` existed, or one whose file you removed, still gets a working landing page: the engine's base styles (above) carry a one-collection layer of their own, sent only on these sites, that lays out the landing page (the first screen, the figures, the art as a grid of squares, the sections). Your design's other stylesheets style the rest as they always have. The header then behaves as it does on a site with several collections. To get the shipped header, rows and landing look, copy `one-collection.css` from your release into your design's folder. The build prints a warning that the file is missing, and `/setup` on a site with one collection says the same in one line. Neither stops anything: the site works on the fallback. A site with several collections never loads the file, so its `/setup` says nothing about it.

The engine reserves the name `one-collection.css` for styles loaded only on a Cloudflare site with one Ethereum collection.

## Change the frame

`themes/trader/frame.html` (Cloudflare) or `themes/plain/frame.html` (Vercel) is the page's outer markup, the inside of `<body>`. It places named slots, each written exactly as `<!-- slot:name -->` on its own. The engine fills every slot and escapes anything in it that came from outside.

Cloudflare slots (`themes/trader/frame.html`):

| Slot | What the engine puts there | Required |
| --- | --- | --- |
| `brand` | The logo and site name, linked to the home page | No |
| `nav` | The Collections and API links; on a site with one collection, All items and For sale | No |
| `search` | The search button | Yes |
| `wallet` | The Connect wallet button and its menu | Yes |
| `theme-toggle` | The light and dark switch | No |
| `alerts` | Price and order alerts | Yes |
| `content` | The page itself | Yes |
| `disclosure` | The footer's notice about fees, gas and keys | Yes |
| `footer-links` | Operator data and API reference links | No |
| `links` | The links you declare in `theme.json` (below) | No |

Vercel slots (`themes/plain/frame.html`):

| Slot | What the engine puts there | Required |
| --- | --- | --- |
| `brand` | The logo and site name | No |
| `operator-data` | The Operator data link | Yes |
| `theme-toggle` | The light and dark switch | No |
| `wallet` | The Connect wallet button | Yes |
| `collection` | The collection heading, switcher and collection actions | Yes |
| `indexed-data` | The indexed floor and listing summary panel | Yes |
| `intro` | A short introduction above the table: your `intro` line, if set, and two or three sentences on what the site does. Without the slot it follows `collection` | No |
| `inventory` | The listings table, filters and paging controls | Yes |
| `sidebar` | The wallet status, fee disclosure, cart, listing form and review panel | Yes |
| `links` | The links you declare in `theme.json` (below) | No |

On Vercel, the engine places the cart dialog and narrow-screen cart button after the frame, and keeps the checkout panel inside `sidebar` so the page script can move it to the top during order review.

You can add your own elements, classes and text around the slots, for example a banner above the header:

```html
<p class="announce">Mint day is Friday.</p>
<header>
```

Style them in `custom.css`.

A frame holds text and layout, and nothing else. It may use only these elements: `div`, `span`, `p`, `a`, `header`, `footer`, `main`, `nav`, `section`, `article`, `aside`, `h1` to `h6`, `hgroup`, `strong`, `em`, `b`, `i`, `u`, `s`, `small`, `mark`, `abbr`, `cite`, `q`, `code`, `kbd`, `samp`, `var`, `sub`, `sup`, `time`, `bdi`, `bdo`, `br`, `hr`, `wbr`, `ul`, `ol`, `li`, `dl`, `dt`, `dd`, `blockquote`, `figure`, `figcaption` and `address`. An element may carry only `class`, `aria-label`, `title`, `lang`, `dir`, `datetime`, and `href` on `<a>`.

A frame may not:

- contain any other element. That rules out everything that runs, loads or submits something (`<script>`, `<style>`, `<link>`, `<iframe>`, `<img>`, `<svg>`, `<form>`, `<button>` and others), and everything that hides what is inside it until a visitor acts (`<details>`, `<dialog>`, `<template>`, `<noscript>`);
- give an element an `id` or a `name`, or any `data-` attribute. The engine's scripts find their own elements by these. A frame element carrying one could be found first, and the page would then act on it, for example reading fees from it;
- use a class the engine's scripts look for, such as `card`, `row` or `wallet-actions`. The build names the class. The full list is in `apps/api/src/ui/reserved-classes.mjs`, worked out from the scripts themselves. Classes the scripts do not look for, such as `top`, `wrap` and `layout`, are free to use;
- use `hidden`, `style`, `inert`, `popover`, `aria-hidden`, an event attribute such as `onclick=`, or any other attribute not listed above;
- link anywhere but this site's own pages. Write a link from the site's root (`href="/docs"`, `href='/docs'` or `href=/docs` all read the same), or as `#part` or `?query`, with no space inside the quotes. Links to another site, `//`, backslashes and character references in an address are refused. To link to your project, Discord or X, declare the link in `theme.json` (below);
- contain a `javascript:` or `vbscript:` address;
- contain HTML comments other than slots;
- leave an element open, or close elements in a different order from the one they were opened in. Write `<p>Text</p>`, not `<p>Text`, and `<b><i>x</i></b>`, not `<b><i>x</b></i>`. A browser would repair either, and the repair would move your markup, or the engine's, somewhere you did not put it;
- put an element where a browser would close another one for it: a block (such as `<div>`, `<ul>`, a heading or `<hr>`) inside a `<p>`, a heading inside a heading, a link inside a link, or a list item inside a list item without its own `<ul>`, `<ol>` or `<dl>` between them;
- put a slot inside a link (`<a>`), put a slot inside an attribute, use a slot twice, name a slot that does not exist, or leave out a required slot;
- put a slot that the engine fills with blocks inside a `<p>` or a heading. The slots that hold only text, links and buttons may stand there: `brand`, `search`, `theme-toggle` and `disclosure` on Cloudflare, and `brand`, `operator-data`, `theme-toggle` and `wallet` on Vercel. Every other slot holds blocks: put it in a `<div>`, `<section>`, `<li>` or another block;
- use a bare `<` in text. Write `&lt;`.

The build stops and names the file and line of each problem it finds. A missing slot has no line of its own, so the message points at the frame's first line and names the slot.

The frame check cannot see your CSS: see **Your stylesheets can hide anything**, above.

## Link to your other sites

A frame cannot link to another site, so that a link out is never hidden in markup. Declare such links in `theme.json` instead, where anyone reading a change to your design sees them:

```json
  "links": [
    {"label": "Discord", "href": "https://discord.gg/yourserver"},
    {"label": "Project", "href": "https://example.com/"}
  ]
```

Each link has a `label` of 1 to 40 characters and an `href` of at most 200 characters. An address must start with `https://`, name a host such as `example.com`, carry no user name, password or `#` fragment, and be written as a browser writes it (`https://example.com/`, with the final `/`). A host name that ends in a dot (`https://example.com./`) is refused: browsers accept that form, but an address in a design is written the one ordinary way, and nothing is repaired. At most six links. The engine writes them as their own group, `<nav class="theme-links" aria-label="Other sites">`, after the visible words "Other sites:", so that a declared link is never taken for one of the engine's own, even with the same label. It escapes each label and marks each link `rel="noopener noreferrer"`.

Put `<!-- slot:links -->` in `frame.html` where you want them. Without that slot, on Cloudflare they appear at the end of the footer's links, and on Vercel they appear after the frame.

If you delete `frame.html`, the engine uses its own frame, which is the same as the one shipped.

On Cloudflare, the engine also checks the frame when the Worker starts; a frame that fails is never used. On Vercel, the build checks the frame before writing `.vercel/output/` and embeds only the validated design into the server bundle.

## What a design cannot change

Some parts of every page belong to the engine, so that no design, and no update to a design, can weaken them:

- **The review before a signature or a payment.** What a wallet is asked to sign or send, the amounts, the fee lines and the warnings are written by the engine. A design can restyle them. It cannot remove or rewrite them.
- **Fee lines and disclosures.** Their text comes from your settings and the engine.
- **Scripts.** Every script is an engine file. A design file cannot run code.
- **The page's head and its security policy.** The engine writes the `<head>`, the content security policy and the data the page scripts read. The policy forbids inline scripts and loads nothing from other sites, so a design cannot load a stylesheet, font or image from another address. Serve your own files from `themes/trader/` (Cloudflare) or `themes/plain/` (Vercel).
- **Setup and the data console.** `/setup` and `/operator/data` use the engine's own styles, so they stay readable whatever a design file contains.

## See your change locally

Follow **Run locally** in `README.md`, then run:

```bash
npm run dev
```

- **Cloudflare:** open `http://127.0.0.1:8787/`. To see the storefront before you have claimed settings, add the lines below to `.dev.vars`, then stop and restart `npm run dev`. While `npm run dev` runs, saving a file under `themes/` rebuilds the design; reload the page to see it. If the design has a problem, the terminal names the file and line, and the local site does not answer until you fix the file and save it again.
- **Vercel:** open `http://127.0.0.1:3000/`. Make sure `DATABASE_URL` and `RPC_URL` are set in `.env.local` and `npm run db:setup` has run. To see the storefront before you have claimed settings, add the lines below to `.env.local`, then restart `npm run dev`. After editing a file under `themes/plain/`, stop and restart `npm run dev` so the build checks the design and writes `.vercel/output/` again.

```
MARKET_COLLECTIONS=0x4a8b01e437c65fa8612e8b699266c0e0a98ff65c
FEE_BPS=0
FEE_RECIPIENT=0xYourOwnWalletAddress
MARKET_SITE_NAME=My Market
MARKET_VENUES=native
```

`MARKET_VENUES=native` lets the storefront start without an OpenSea key. Leave that line out if you have set `OPENSEA_API_KEY`.

## Check your design

```bash
npm run check:theme
```

It checks every design under `themes/`: the kinds of file, `theme.json`, that the stylesheets it lists exist and hold rules, the addresses in them, how each one ends, and the frame. It prints each problem with its file and line, and `No problems found` when there are none. It fails on a problem in any design. On Cloudflare it checks each design under the rules of the template its `theme.json` names. On Vercel it checks every design under the Vercel template's rules, so a `themes/plain/theme.json` that names another template is reported at its `"template"` line.

`npm run check:theme` confirms that a design is complete and contains nothing it may not. It cannot tell anyone whether the page looks right: preview it (**See your change locally**, above).

Your host's build runs the same check:

- On Cloudflare, a problem in `trader` stops the deploy, so your live site keeps the version before it. A problem in any other Cloudflare design does not stop it: the build prints a warning, leaves that design out of the site, and a site whose settings name it uses `trader`, with one line on `/setup` saying why.
- On Vercel, a problem in `plain` prints the file and line and stops the build before `.vercel/output/` is touched, so your live site keeps the version before it. The Vercel template serves `themes/plain/` only: a problem in another folder you add for Vercel is printed as a warning, and that folder is never used.
- Either template leaves out designs written for the other template without a warning.

In a copy made from a release:

```bash
node check-release.mjs
```

lists the design files you have changed and passes when those are the only changes. It fails if an engine file differs from the release.

## What an update does to your changes

An update never touches your settings. A design file you have not edited takes the new version. A file you edited, which the release did not change, stays as it is. When both you and the release changed the same file, the updater merges the two line by line, as Git does for a fork. If the lines you changed are the ones the release changed, it keeps your file as it is and lists it under **Design files that need your hand**, with the release's change for you to apply. Edits in `custom.css` never conflict. [Updating your marketplace](marketplace-updates.md) has the details.

## The two designs: Trader and Gallery

On Cloudflare, your copy carries two designs. Each is its own folder under `themes/`, and your site uses one of them. A Vercel copy carries Plain only (`themes/plain/`), and nothing in this section applies to it.

**Trader** (`themes/trader/`) is the default. It puts prices and venues first: collection pages open as a dense table, one NFT to a row, with charts and activity above, for people who compare prices.

**Gallery** (`themes/gallery/`) has the same pages, the same features and the same words with the art first. On an Ethereum site, collection pages open as a grid of large tiles that show each image whole, on warm paper with more space and larger names. Every price, fee line, venue label, warning and review that Trader shows is in Gallery too, readable in full in light and dark at screen widths from 320 to 1,920 pixels: a long price wraps inside its own card or row rather than being cut off, and the main buttons are at least 44 by 44 pixels on a phone. A test in this repository checks Gallery for this at eight widths, from what the browser actually paints. Gallery's `site.css` and `market.css` are byte for byte the same files as Trader's, and its `one-collection.css` starts with Trader's. Its look is in `tokens.css`, `gallery.css`, the end of `one-collection.css` and `frame.html`; the frame also lays the footer out differently, with the disclosure as a paragraph and the links under it. On a phone, on a site with one collection, a collection's All items and For sale pages put the art in the first screen: the name, the three main figures on one line (volume, owners and supply fold away; the Charts panel has the history), the views, the search and filters in one row that scrolls sideways when the phone is narrow, and then the art.

An Ink site's page has its own layout in either design. It takes the chosen design's colours and type, not its grid or its stylesheets.

To switch, choose the design in the builder and store the new settings code on `/setup`, the same way as any other change to stored settings: see [Set up your collection](marketplace-operator.md#set-up-your-collection) for the unlock steps. On a site set up by hand, set `MARKET_DESIGN` to `gallery` and deploy again; for Trader, the default, unset `MARKET_DESIGN`. Any other value is refused on an Ethereum site: the home page shows `/setup` and the other pages show the setting's error until you correct it. Visitors can still press Rows or Cards: the design only sets which they see first.

Switching changes nothing in either folder. Your edits to `themes/trader/` stay there while your site uses Gallery, and are back when you switch again. Edits to one design never reach the other, so a change you want in both, such as your logo or a rule in `custom.css`, goes in both folders. An update treats each folder the same way, as described in **What an update does to your changes** above.
