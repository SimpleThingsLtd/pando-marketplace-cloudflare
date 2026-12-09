// Engine. Checks a design under themes/ and turns its files into what pages use.
//
// Plain JavaScript that imports only its plain-JavaScript siblings, because
// three different places run it: the host's build (Node, before any bundler,
// possibly without TypeScript support), the operator's `npm run check:theme`,
// and the Worker itself.
//
// What a design file may do is in docs/marketplace-design.md. In short, a design
// cannot run code, cannot reach outside its own folder, cannot stand in for an
// element the engine's scripts look for, and cannot hide what the engine
// requires on the page (except through the operator's own CSS).
//
// What it cannot do is tell whether a page looks right. It checks that a design
// is complete (its manifest lists stylesheets that exist and hold rules) and
// contains nothing it may not. A design that says nothing about a layout
// container still gets a working page from the engine's base layer
// (engine-base.mjs). Whether the result looks as intended is for a preview.
//
// The rule for what happens when a design is wrong:
//   - A problem in the template's default design (`trader` on Cloudflare) stops
//     the build, with the file and line. The site keeps serving the deploy
//     before it.
//   - A problem in any other design sets that design aside: pages that choose
//     it use the default, the build prints a warning and /setup says so in one
//     line. Its files are never bundled or served.
//   - A design written for the other template is ignored, as if absent.

import { cssAddresses, tokenize } from './design-css.mjs';
import { RESERVED_CLASSES } from './reserved-classes.mjs';

/** Every contract this engine reads. An engine keeps reading the old ones. */
export const DESIGN_CONTRACTS = [1];

/** @typedef {{ file: string, line: number, message: string }} Problem */
/** @typedef {{ label: string, href: string }} DesignLink */
/**
 * @typedef {{ name: string, label: string, contract: number, template: string, defaultView: 'rows' | 'grid', stylesheets?: string[], css: string,
 *   oneCollectionCss?: string, oneCollectionMissing?: true, customCss?: string,
 *   tokens: string, logo?: string, frame?: string[], links?: DesignLink[], home?: 'landing' | 'collection', intro?: string }} Design
 */
/** @typedef {Record<string, string | null>} DesignFiles */
export const DEFAULT_DESIGN = 'trader';
/**
 * Cloudflare. A design's stylesheet for a site with exactly one Ethereum
 * collection: the landing page, that site's header and nav, and its versions of
 * the collection pages. Optional. When present it is loaded on such a site only,
 * after the files in "stylesheets" and before custom.css; other sites never
 * receive it. A design without it (one older than the file) still gets a
 * working landing page from the engine's one-collection base layer.
 */
export const ONE_COLLECTION_SHEET = 'one-collection.css';
/** Files the engine loads by name, never through "stylesheets". */
const NAMED_SHEETS = ['tokens.css', ONE_COLLECTION_SHEET, 'custom.css'];
export const DESIGN_EXTENSIONS = ['.css', '.html', '.svg', '.json', '.woff2', '.png', '.ico', '.md'];
/** Files the engine reads as text. The rest are served or ignored (.md is for people). */
export const TEXT_EXTENSIONS = ['.css', '.html', '.svg', '.json'];
/** Binary design files the Cloudflare template serves at /themes/<design>/<path>. */
export const SERVED_EXTENSIONS = ['.woff2', '.png', '.ico'];
/** logo.svg's limit, in bytes of the file as saved (UTF-8). */
export const LOGO_LIMIT = 32 * 1024;
/** The engine's own font, which every page's head already preloads. A stylesheet may name it. */
export const ENGINE_FONT = '/fonts/hanken-grotesk.woff2';
/**
 * Files an operating system or an editor leaves behind. When Git does not track
 * one, the build and the check skip it, exactly as the operator's updater does
 * (examples/operator-update/check-release.mjs; a test keeps the two equal).
 * A tracked one is refused.
 */
export const DESIGN_LITTER = /^(?:\.DS_Store|Thumbs\.db|desktop\.ini)$|(?:~|\.sw[po])$/;

/**
 * The templates a design can be written for, and what each one's pages need.
 * `slots`: the slots a frame may place, true where the frame must place it.
 * `phrasing`: the slots whose engine markup is phrasing content only (text,
 *   links, buttons, inline elements: never a block, a heading, a paragraph or a
 *   list item). Only these may stand inside a frame's <p> or heading. Every
 *   other slot holds blocks, which a browser would not leave inside either.
 *   Keep this true when a slot's markup changes: design.node-tests.mjs and the
 *   Vercel template's design tests fill every slot inside every element a frame
 *   may use and compare the nesting Chromium builds with the nesting checked here.
 * `exampleSheets`: the default design's own stylesheets, named in messages.
 * There is no list of classes a design must style: no such list can tell
 * whether a page has a usable layout. Cloudflare pages get a working floor from
 * the engine's base layer (engine-base.mjs); the Vercel page keeps what it
 * needs to work in its slots, which the engine fills (see marketplace-design.md).
 */
export const TEMPLATES = {
  cloudflare: {
    label: 'Cloudflare',
    defaultDesign: 'trader',
    slots: {
      brand: false,
      nav: false,
      search: true,
      wallet: true,
      'theme-toggle': false,
      alerts: true,
      content: true,
      disclosure: true,
      'footer-links': false,
      links: false,
    },
    phrasing: ['brand', 'search', 'theme-toggle', 'disclosure'],
    exampleSheets: ['site.css', 'market.css'],
  },
  vercel: {
    label: 'Vercel',
    defaultDesign: 'plain',
    slots: {
      brand: false,
      'operator-data': true,
      'theme-toggle': false,
      wallet: true,
      collection: true,
      'indexed-data': true,
      inventory: true,
      sidebar: true,
      links: false,
      intro: false,
    },
    phrasing: ['brand', 'operator-data', 'theme-toggle', 'wallet'],
    exampleSheets: ['market.css'],
  },
};
/** @deprecated Use TEMPLATES.cloudflare.slots. Kept for code that read it before templates. */
export const FRAME_SLOTS = TEMPLATES.cloudflare.slots;

const VIEWS = ['rows', 'grid'];
/** What `/` shows on a site with one collection (Cloudflare): the landing page, or the collection's items. */
export const HOME_PAGES = ['landing', 'collection'];
/** The operator's own line introducing the collection, as plain text. */
export const INTRO_LIMIT = 280;
const KNOWN_KEYS = ['name', 'contract', 'template', 'defaultView', 'stylesheets', 'links', 'home', 'intro'];
export const LINK_LIMIT = 6;
export const LINK_LABEL_LIMIT = 40;
export const LINK_ADDRESS_LIMIT = 200;

// A frame holds layout and text, and nothing else. Anything that runs, loads,
// submits, takes input, or hides what is inside it is refused, along with any
// element not listed here.
const FRAME_ELEMENTS = new Set(['div', 'span', 'p', 'a', 'header', 'footer', 'main', 'nav', 'section', 'article', 'aside',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hgroup', 'strong', 'em', 'b', 'i', 'u', 's', 'small', 'mark', 'abbr', 'cite', 'q',
  'code', 'kbd', 'samp', 'var', 'sub', 'sup', 'time', 'bdi', 'bdo', 'br', 'hr', 'wbr', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'blockquote', 'figure', 'figcaption', 'address']);
const VOID_ELEMENTS = new Set(['br', 'hr', 'wbr']);
// How a browser's parser treats the elements above (https://html.spec.whatwg.org/#parsing-main-inbody).
// A start tag of one of these closes any <p> still open, wherever it is.
const CLOSES_P = new Set(['address', 'article', 'aside', 'blockquote', 'div', 'dl', 'dd', 'dt', 'figcaption', 'figure', 'footer',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'section', 'ul']);
const HEADINGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
// "Special" elements among the above other than address, div and p: they stop
// a new <li>, <dt> or <dd> from closing one further out.
const LIST_ITEM_SCOPE = new Set(['article', 'aside', 'blockquote', 'dd', 'dl', 'dt', 'figcaption', 'figure', 'footer',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'li', 'main', 'nav', 'ol', 'section', 'ul']);
// Named so the message can say what they do, and refused whatever else changes.
const REFUSED_ELEMENTS = new Set(['script', 'style', 'link', 'meta', 'base', 'iframe', 'frame', 'frameset', 'object', 'embed',
  'applet', 'form', 'template', 'noscript', 'noembed', 'noframes', 'textarea', 'title', 'xmp', 'plaintext', 'html', 'head',
  'body', 'portal', 'slot', 'details', 'dialog', 'svg', 'math', 'img', 'picture', 'video', 'audio', 'input', 'button', 'select']);
// Attributes a frame element may carry. Everything else, including id, name,
// hidden, style, every data- and aria- attribute but aria-label, is refused.
const FRAME_ATTRIBUTES = new Set(['class', 'href', 'aria-label', 'title', 'lang', 'dir', 'datetime']);
const RESERVED = new Set(RESERVED_CLASSES);

export const extensionOf = path => {
  const dot = path.lastIndexOf('.');
  return dot > path.lastIndexOf('/') ? path.slice(dot).toLowerCase() : '';
};
export const designNamePattern = /^[a-z0-9][a-z0-9-]{0,39}$/;
const filePattern = /^[\w.-]+(?:\/[\w.-]+)*$/;
/** True for an operating-system or editor file the build skips when Git does not track it. */
export const isLitter = name => DESIGN_LITTER.test(name.slice(name.lastIndexOf('/') + 1));

const lineAt = (text, index) => text.slice(0, Math.max(0, index)).split('\n').length;
const byteLength = text => new TextEncoder().encode(text).length;

function problem(list, design, file, line, message) {
  list.push({ file: `themes/${design}/${file}`, line, message });
}
export const formatProblem = p => `${p.file}${p.line ? ':' + p.line : ''}: ${p.message}`;

function decodeEntities(value) {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff)))
    .replace(/&#(\d+);?/g, (_, dec) => String.fromCodePoint(Math.min(Number(dec), 0x10ffff)))
    .replace(/&colon;/gi, ':').replace(/&tab;/gi, '\t').replace(/&newline;/gi, '\n');
}
const scriptAddress = value => /(?:java|vb)script:/i.test(decodeEntities(value).replace(/[\u0000- \u007f-\u009f]+/g, ''));

/**
 * A link in a frame goes to a page of this site: a path from the site's root,
 * or a query or fragment on the current page. Written plainly: no character
 * references other than &amp;, no spaces, no backslashes, nothing a browser
 * would rewrite into another address.
 */
export function siteLink(value) {
  if (value.replace(/&amp;/g, '').includes('&')) return false;
  return /^(?:\/(?![/\\])|[?#])[A-Za-z0-9\-._~!$&'()*+,;=:@%/?#]*$/.test(value.replace(/&amp;/g, '&'));
}

/**
 * Splits a frame into markup and slots. Throws nothing: returns problems with
 * the line each starts on. The frame is the inside of <body>, without the
 * engine's own scripts and boot data.
 * @param {string} text
 * @param {string} [design]
 * @param {string} [file]
 * @param {Record<string, boolean>} [slots] The template's slots.
 */
export function parseFrame(text, design = DEFAULT_DESIGN, file = 'frame.html', slots = TEMPLATES.cloudflare.slots) {
  const problems = [];
  const parts = [''];
  const seen = new Map();
  /** @type {{ name: string, line: number }[]} */
  const open = [];
  const phrasing = new Set(Object.values(TEMPLATES).find(template => template.slots === slots)?.phrasing ?? []);
  const fail = (index, message) => problem(problems, design, file, lineAt(text, index), message);
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt < 0) { parts[parts.length - 1] += text.slice(i); break; }
    parts[parts.length - 1] += text.slice(i, lt);
    // A slot name is read widely so that a wrong one is named in the message,
    // and looked up as the template's own key, never as anything an object
    // inherits ("constructor", "__proto__", "toString").
    const slot = /^<!-- slot:([A-Za-z0-9_$-]{1,40}) -->/.exec(text.slice(lt, lt + 64));
    if (slot) {
      const name = slot[1];
      if (!Object.hasOwn(slots, name)) fail(lt, `There is no slot called "${name}". The slots are: ${Object.keys(slots).join(', ')}.`);
      else if (seen.has(name)) fail(lt, `The slot "${name}" is used twice (first on line ${seen.get(name)}).`);
      else {
        const link = open.find(element => element.name === 'a');
        const block = !phrasing.has(name) && open.find(element => element.name === 'p' || HEADINGS.has(element.name));
        if (link) fail(lt, `The slot "${name}" is inside the <a> opened on line ${link.line}. A slot cannot be placed inside a link: the engine's links and buttons would stop working.`);
        else if (block) {
          fail(lt, `The slot "${name}" is inside the <${block.name}> opened on line ${block.line}. The engine fills it with blocks, and a browser would close the <${block.name}> before them. Move the slot outside it, into a <div> for example.`);
        }
        seen.set(name, lineAt(text, lt));
        parts.push(name, '');
      }
      i = lt + slot[0].length;
      continue;
    }
    if (text.startsWith('<!', lt) || text.startsWith('<?', lt)) {
      fail(lt, text.startsWith('<!--', lt)
        ? 'A frame cannot hold comments other than slots, written exactly as <!-- slot:name -->.'
        : 'A frame cannot hold a doctype, CDATA or processing instruction.');
      const end = text.indexOf('>', lt);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    const tag = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/.exec(text.slice(lt, lt + 64));
    if (!tag) { fail(lt, 'Write &lt; for a literal "<".'); parts[parts.length - 1] += '<'; i = lt + 1; continue; }
    const closing = tag[1] === '/';
    const name = tag[2].toLowerCase();
    if (REFUSED_ELEMENTS.has(name)) fail(lt, `A frame cannot contain <${name}>.`);
    else if (!FRAME_ELEMENTS.has(name)) fail(lt, `A frame cannot contain <${name}>. A frame holds text and layout elements only: ${[...FRAME_ELEMENTS].join(', ')}.`);
    // Read the tag to its closing ">" the way an HTML parser does
    // (https://html.spec.whatwg.org/#before-attribute-name-state and the
    // states after it): a value may be double-quoted, single-quoted or
    // unquoted, with space around "=", and an unquoted value runs to the next
    // space or ">", "/" included. A "<" outside a quoted value is refused.
    let j = lt + tag[0].length;
    let quote = '';
    /** @type {'before' | 'name' | 'after' | 'value' | 'unquoted' | 'quoted'} */
    let state = 'before';
    /** @type {{ name: string, value: string, hasValue: boolean, at: number }[]} */
    const attributes = [];
    let current = null;
    const begin = (ch, at) => { current = { name: ch.toLowerCase(), value: '', hasValue: false, at }; attributes.push(current); state = 'name'; };
    for (; j < text.length; j++) {
      const ch = text[j];
      const space = /[\t\n\f\r ]/.test(ch);
      if (state === 'quoted') {
        if (ch === quote) { quote = ''; state = 'before'; }
        else current.value += ch;
        continue;
      }
      if (ch === '<') { fail(j, `The tag <${name}> opened on line ${lineAt(text, lt)} is not closed with ">".`); break; }
      if (ch === '>') break;
      if (state === 'unquoted') {
        if (space) state = 'before';
        else current.value += ch;
      } else if (state === 'value') {
        if (space) continue;
        current.hasValue = true;
        if (ch === '"' || ch === "'") { quote = ch; state = 'quoted'; }
        else { current.value += ch; state = 'unquoted'; }
      } else if (state === 'name') {
        if (space) state = 'after';
        else if (ch === '/') state = 'before';
        else if (ch === '=') state = 'value';
        else current.name += ch.toLowerCase();
      } else if (state === 'after') {
        if (space) continue;
        if (ch === '/') state = 'before';
        else if (ch === '=') state = 'value';
        else begin(ch, j);
      } else if (!space && ch !== '/') begin(ch, j);
    }
    if (j >= text.length || quote) { fail(lt, `The tag <${name}> is not closed with ">".`); break; }
    if (closing && attributes.length) fail(lt, `The closing tag </${name}> cannot carry attributes.`);
    for (const attribute of attributes) {
      const value = attribute.value;
      if (value.includes('<!-- slot:')) fail(attribute.at, 'A slot must stand between tags, not inside an attribute.');
      if (scriptAddress(value)) fail(attribute.at, 'A frame cannot contain a javascript: or vbscript: address.');
      if (attribute.name.startsWith('on')) fail(attribute.at, `A frame cannot use event attributes such as ${attribute.name}=.`);
      else if (attribute.name === 'id' || attribute.name === 'name') {
        fail(attribute.at, `A frame cannot use ${attribute.name}=. The engine's scripts find their own elements by ${attribute.name}, so an element of the frame could stand in for one. Use a class.`);
      } else if (attribute.name.startsWith('data-')) {
        fail(attribute.at, `A frame cannot use data- attributes such as ${attribute.name}=. The engine's scripts act on elements that carry them.`);
      } else if (!FRAME_ATTRIBUTES.has(attribute.name)) {
        fail(attribute.at, `A frame cannot use the ${attribute.name}= attribute. A frame element may carry only: ${[...FRAME_ATTRIBUTES].join(', ')}.`);
      } else if (attribute.name === 'class') {
        if (value.includes('&')) { fail(attribute.at, 'Write class names without character references.'); continue; }
        for (const word of value.split(/[ \t\n\f\r]+/).filter(Boolean)) {
          if (!/^-?[A-Za-z_][\w-]*$/.test(word)) fail(attribute.at, `"${word}" is not a class name. Use letters, digits, "-" and "_".`);
          else if (RESERVED.has(word)) fail(attribute.at, `The class "${word}" is one the engine's scripts look for. A frame element with it could stand in for the engine's own. Choose another name.`);
        }
      } else if (attribute.name === 'href') {
        if (name !== 'a') fail(attribute.at, 'Only <a> may carry href=.');
        else if (value !== value.trim()) fail(attribute.at, `Write the link "${value.trim()}" without space around it inside the quotes.`);
        else if (!siteLink(value)) {
          fail(attribute.at, `The link "${value}" leaves this site. A frame links only to this site's own pages, written from the root, such as href="/docs". Links to other sites go in "links" in theme.json.`);
        }
      } else if (attribute.name === 'dir' && !['ltr', 'rtl', 'auto'].includes(value.toLowerCase())) {
        fail(attribute.at, 'dir= must be ltr, rtl or auto.');
      }
    }
    // Every element is closed, in the order it was opened, and none is opened
    // where a browser would close another for it: so the document a browser
    // builds has exactly the nesting written here, and each slot's markup lands
    // where the slot is.
    if (FRAME_ELEMENTS.has(name) && text[j] === '>') {
      const opened = (test) => open.findLast(test);
      if (VOID_ELEMENTS.has(name)) {
        if (closing) fail(lt, `<${name}> has no closing tag. Write <${name}> alone and remove </${name}>.`);
        else if (name === 'hr' && opened(element => element.name === 'p')) {
          fail(lt, `<hr> cannot stand inside the <p> opened on line ${opened(element => element.name === 'p').line}: a browser would close the <p> first. Close the <p> before it.`);
        }
      } else if (!closing) {
        const paragraph = CLOSES_P.has(name) && opened(element => element.name === 'p');
        const link = name === 'a' && opened(element => element.name === 'a');
        const heading = HEADINGS.has(name) && opened(element => HEADINGS.has(element.name));
        let item = null;
        if (name === 'li' || name === 'dt' || name === 'dd') {
          const same = name === 'li' ? ['li'] : ['dt', 'dd'];
          for (let k = open.length - 1; k >= 0; k--) {
            if (same.includes(open[k].name)) { item = open[k]; break; }
            if (LIST_ITEM_SCOPE.has(open[k].name)) break;
          }
        }
        const outer = paragraph || link || heading || item;
        if (outer) {
          fail(lt, `<${name}> cannot stand inside the <${outer.name}> opened on line ${outer.line}: a browser would close the <${outer.name}> first. ` +
            (item ? `Put a <${name === 'li' ? 'ul' : 'dl'}> between them, or close the <${outer.name}> first.` : `Close the <${outer.name}> before it.`));
        }
        open.push({ name, line: lineAt(text, lt) });
      } else if (open.length && open[open.length - 1].name === name) {
        open.pop();
      } else {
        const at = open.map(element => element.name).lastIndexOf(name);
        const top = open[open.length - 1];
        if (at < 0) fail(lt, `</${name}> closes nothing: no <${name}> is open here. Remove it, or add the <${name}> it closes.`);
        else {
          fail(lt, `</${name}> closes the <${name}> opened on line ${open[at].line} while the <${top.name}> opened on line ${top.line} inside it is still open. Close the <${top.name}> first, with </${top.name}>.`);
          open.length = at;
        }
      }
    }
    parts[parts.length - 1] += text.slice(lt, j + 1);
    i = j + 1;
  }
  for (const element of open) {
    problem(problems, design, file, element.line, `The <${element.name}> opened on line ${element.line} is never closed. Add </${element.name}> where it ends.`);
  }
  for (const [name, required] of Object.entries(slots)) {
    if (required && !seen.has(name)) {
      problem(problems, design, file, 1, `The slot "${name}" is missing from this frame, and the page cannot work without it. Add <!-- slot:${name} --> on a line of its own where it should appear. The design guide (docs/marketplace-design.md, "Change the frame") says what each slot holds.`);
    }
  }
  return { parts, problems };
}

/** Fills a parsed frame. Slot values are engine markup, already escaped. */
export function fillFrame(parts, values) {
  let out = '';
  for (let i = 0; i < parts.length; i++) out += i % 2 ? (Object.hasOwn(values, parts[i]) ? values[parts[i]] ?? '' : '') : parts[i];
  return out;
}

/**
 * The data: addresses a stylesheet may use: images only, which the page's
 * content security policy allows (img-src 'self' data:). A font is a file in
 * the design's folder: the policy's font-src is 'self', so a data: font would
 * pass this check and then never load.
 */
const dataAddress = /^data:image\/(?:png|gif|webp|jpeg|svg\+xml)(?:;[a-z0-9-]+=[a-z0-9._-]+)*(?:;base64)?,/i;

/** Where a stylesheet address may point. Returns null when allowed, or why not. */
function addressProblem(value, design, files) {
  if (dataAddress.test(value)) return null;
  if (value === ENGINE_FONT) return null;
  const prefix = `/themes/${design}/`;
  if (/^data:/i.test(value)) {
    return `A data: address other than an image would not load: the page's content security policy blocks it. Put a font in themes/${design}/ as a .woff2 file and write url("${prefix}<file>.woff2").`;
  }
  const path = value.startsWith(prefix) ? value.slice(prefix.length) : null;
  const outside = `"${value}" reaches outside this design. A stylesheet may use the files in themes/${design}/ that the site serves ` +
    `(${SERVED_EXTENSIONS.join(', ')}), written as "${prefix}<file>", or a data: image.`;
  if (path === null || !filePattern.test(path) || path.split('/').some(part => part === '.' || part === '..')) return outside;
  if (!SERVED_EXTENSIONS.includes(extensionOf(path))) return `"${value}" is not served: only ${SERVED_EXTENSIONS.join(', ')} files in a design are.`;
  if (!(path in files)) return `"${value}" names a file this design does not have.`;
  return null;
}

/** True when a stylesheet holds at least one rule or at-rule, not only comments and space. */
function holdsRule(text) {
  const { tokens } = tokenize(text.replace(/^\ufeff/, ''));
  return tokens.some(token => token.type === '{') || tokens.some(token => token.type === 'at');
}

function checkCss(problems, design, file, text, files) {
  const close = /<\/style/i.exec(text);
  if (close) problem(problems, design, file, lineAt(text, close.index), 'A stylesheet cannot contain "</style".');
  if (text.includes('\u0000')) problem(problems, design, file, lineAt(text, text.indexOf('\u0000')), 'A stylesheet cannot contain a NUL character.');
  // The test-network notice (public/chains.js testnetBanner) belongs to the engine: a design may not
  // name it by class, attribute or id, however the name is escaped.
  const unescaped = text.replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_, hex) => String.fromCodePoint(Math.min(Number.parseInt(hex, 16), 0x10ffff) || 0xfffd))
    .replace(/\\(.)/g, '$1');
  const protectedLink = /theme-links/i.exec(unescaped);
  if (protectedLink) problem(problems, design, file, lineAt(unescaped, protectedLink.index), "The engine styles the theme-links navigation and its external link labels.");
  const named = /testnet|pando-testnet-notice/i.exec(unescaped);
  if (named) problem(problems, design, file, 1, 'A stylesheet cannot name the test-network notice (testnet-banner, data-testnet, #pando-testnet-notice). The engine shows it on every page of a test-network site.');
  const { addresses, problems: syntax } = cssAddresses(text);
  for (const item of syntax) problem(problems, design, file, lineAt(text, item.at), item.message);
  for (const address of addresses) {
    const why = addressProblem(address.value, design, files);
    if (why) problem(problems, design, file, lineAt(text, address.at), why);
  }
}

function jsonLine(text, error) {
  const message = String(error && error.message || '');
  const position = /position (\d+)/.exec(message);
  if (position) return lineAt(text, Number(position[1]));
  const line = /line (\d+)/.exec(message);
  return line ? Number(line[1]) : 1;
}
const keyLine = (text, key) => { const index = text.indexOf(`"${key}"`); return index < 0 ? 1 : lineAt(text, index); };

// The logo is only ever an image source, never markup in the page: an SVG
// shown through <img> runs no script and loads nothing else.
const svgDataUri = svg => 'data:image/svg+xml,' + encodeURIComponent(svg.trim());

/**
 * Which template a design is for, from its theme.json: "cloudflare" when the
 * key is absent or the file cannot be read, and null for a value no template has.
 * @param {DesignFiles} files
 */
export function designTemplate(files) {
  let manifest;
  try { manifest = JSON.parse(String(files?.['theme.json'])); } catch { return 'cloudflare'; }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || manifest.template === undefined) return 'cloudflare';
  return typeof manifest.template === 'string' && Object.hasOwn(TEMPLATES, manifest.template) ? manifest.template : null;
}

/**
 * An address an operator declares in theme.json: https, a host name, no user
 * name or password, no fragment, written exactly as a browser would write it.
 */
export function declaredLinkProblem(href) {
  if (typeof href !== 'string' || !href || href.length > LINK_ADDRESS_LIMIT) return `must be an https address of at most ${LINK_ADDRESS_LIMIT} characters`;
  if (!/^[\x21-\x7e]+$/.test(href)) return 'must be written in plain ASCII with no spaces (write an international domain in its xn-- form)';
  let url;
  try { url = new URL(href); } catch { return 'is not an address'; }
  if (url.protocol !== 'https:') return 'must start with https://';
  if (url.username || url.password || href.slice(8).split(/[/?#]/)[0].includes('@')) return 'cannot carry a user name or password';
  if (href.includes('#')) return 'cannot carry a fragment (#)';
  // A browser accepts "example.com." (the fully qualified form) as written. It is refused here, as a
  // site address with a final dot is refused elsewhere in this project: nothing is repaired, and an
  // address in a design is written the one ordinary way.
  if (url.hostname.endsWith('.')) return 'must not end its host name with "." (write https://example.com/, not https://example.com./)';
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(url.hostname)) return 'must name a host such as example.com';
  if (url.href !== href) return `must be written as a browser writes it: "${url.href}"`;
  return null;
}

/**
 * Why an operator's intro line cannot be used, or null. It is one line of plain
 * text: the engine escapes it, and refuses anything that looks like markup
 * rather than showing it, so that a design never seems to hold HTML it cannot.
 */
export function introProblem(intro) {
  if (typeof intro !== 'string' || !intro.trim() || intro.trim().length > INTRO_LIMIT) return `must be plain text of 1 to ${INTRO_LIMIT} characters`;
  if (/[<>]/.test(intro)) return 'must be plain text: it cannot hold markup, so "<" and ">" are refused';
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(intro)) return 'must be one line, with no line breaks or control characters';
  return null;
}

function readLinks(problems, design, manifestText, links) {
  const line = keyLine(manifestText, 'links');
  if (!Array.isArray(links)) { problem(problems, design, 'theme.json', line, '"links" must be a list such as [{"label": "Discord", "href": "https://discord.gg/example"}].'); return []; }
  if (links.length > LINK_LIMIT) problem(problems, design, 'theme.json', line, `"links" may hold at most ${LINK_LIMIT} links.`);
  const out = [];
  for (const [index, link] of links.entries()) {
    const at = `Link ${index + 1} in "links"`;
    if (!link || typeof link !== 'object' || Array.isArray(link) || Object.keys(link).some(key => key !== 'label' && key !== 'href')) {
      problem(problems, design, 'theme.json', line, `${at} must be {"label": "...", "href": "https://..."} and nothing else.`);
      continue;
    }
    const label = typeof link.label === 'string' ? link.label.trim() : '';
    if (!label || label.length > LINK_LABEL_LIMIT || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(label)) {
      problem(problems, design, 'theme.json', line, `${at}: "label" must be plain text of 1 to ${LINK_LABEL_LIMIT} characters.`);
      continue;
    }
    const why = declaredLinkProblem(link.href);
    if (why) { problem(problems, design, 'theme.json', line, `${at}: "href" ${why}.`); continue; }
    out.push({ label, href: link.href });
  }
  return out;
}

/**
 * Checks one design. `files` maps each path under themes/<design>/ to its text,
 * or to null for a binary file. Returns `errors` (stop the build), `setAside`
 * (the design cannot be used, pages fall back), `warnings`, `ignored` (the
 * design is for another template) and, when usable, the design as pages use it.
 * @param {string} design
 * @param {DesignFiles} files
 * @param {{ template?: string | null, treeProblems?: Problem[] }} [options] `template`: the template being
 *   built; null checks each design under its own template's rules.
 */
export function checkDesign(design, files, { template = 'cloudflare', treeProblems = [] } = {}) {
  /** @type {Problem[]} */ const problems = [...treeProblems];
  /** @type {Problem[]} */ const warnings = [];
  const own = designTemplate(files);
  /** @type {{ name: string, errors: Problem[], setAside: Problem[], warnings: Problem[], ignored?: boolean, template: string | null, design?: Design }} */
  const out = { name: design, errors: [], setAside: [], warnings, template: own };
  const rules = TEMPLATES[template ?? own ?? 'cloudflare'];
  if (template && own && own !== template && design !== rules.defaultDesign) return { ...out, ignored: true };
  const settle = () => {
    if (design === rules.defaultDesign) out.errors = problems;
    else out.setAside = problems;
    return out;
  };
  if (!designNamePattern.test(design)) {
    problems.push({ file: `themes/${design}`, line: 0, message: 'A design folder name uses lower-case letters, digits and hyphens only.' });
    return settle();
  }
  for (const [path, text] of Object.entries(files)) {
    const kind = extensionOf(path);
    if (!filePattern.test(path) || path.split('/').some(part => part.startsWith('.') || part.endsWith('.') || /^(?:node_modules|\.wrangler|\.vercel)$/i.test(part))) {
      problem(problems, design, path, 0, 'Design file names use letters, digits, ".", "-" and "_" only, do not start or end with ".", and no folder is called node_modules.');
    } else if (!DESIGN_EXTENSIONS.includes(kind)) {
      problem(problems, design, path, 0, `This kind of file is not allowed in a design. Allowed: ${DESIGN_EXTENSIONS.join(' ')}.`);
    } else if (/^(?:package(?:-lock)?|tsconfig.*|jsconfig.*|deno.*|vercel|build(?:[.-].*)?)\.json$|^wrangler\.jsonc?$/i.test(path.split('/').pop())) {
      problem(problems, design, path, 0, 'This file name is reserved for files that run; it cannot be part of a design.');
    } else if (TEXT_EXTENSIONS.includes(kind) && typeof text !== 'string') {
      problem(problems, design, path, 0, 'Could not read this file as text.');
    }
  }
  const manifestText = files['theme.json'];
  if (typeof manifestText !== 'string') {
    problem(problems, design, 'theme.json', 0, 'Every design needs a theme.json.');
    return settle();
  }
  let manifest;
  try { manifest = JSON.parse(manifestText); }
  catch (error) { problem(problems, design, 'theme.json', jsonLine(manifestText, error), 'theme.json is not valid JSON.'); return settle(); }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    problem(problems, design, 'theme.json', 1, 'theme.json must be one JSON object.');
    return settle();
  }
  for (const key of Object.keys(manifest)) {
    if (!KNOWN_KEYS.includes(key)) warnings.push({ file: `themes/${design}/theme.json`, line: keyLine(manifestText, key), message: `"${key}" is not read by this engine and is ignored.` });
  }
  if (!own) {
    problem(problems, design, 'theme.json', keyLine(manifestText, 'template'), `"template" must be ${Object.keys(TEMPLATES).map(name => `"${name}"`).join(' or ')}.`);
    return settle();
  }
  if (template && own !== template) {
    problem(problems, design, 'theme.json', keyLine(manifestText, 'template'), `This design says it is for the ${TEMPLATES[own].label} template, but this copy is the ${rules.label} template. Set "template" to "${template}" in theme.json.`);
    return settle();
  }
  if (!rules.slots) {
    problem(problems, design, 'theme.json', keyLine(manifestText, 'template'),
      `This design is for the ${rules.label} template, and this engine cannot check ${rules.label} designs yet: it does not have the list of slots that template's page holds.`);
    return settle();
  }
  if (typeof manifest.name !== 'string' || !manifest.name.trim() || manifest.name.length > 60) {
    problem(problems, design, 'theme.json', keyLine(manifestText, 'name'), '"name" must be the design\'s name as shown to people, 1 to 60 characters.');
  }
  if (!Number.isInteger(manifest.contract) || manifest.contract < 1) {
    problem(problems, design, 'theme.json', keyLine(manifestText, 'contract'), '"contract" must be a whole number, 1 or more.');
  } else if (!DESIGN_CONTRACTS.includes(manifest.contract)) {
    problem(problems, design, 'theme.json', keyLine(manifestText, 'contract'), `This design is written for contract ${manifest.contract}; this engine reads contract ${DESIGN_CONTRACTS.join(', ')}.`);
  }
  const defaultView = manifest.defaultView ?? 'rows';
  if (!VIEWS.includes(defaultView)) {
    problem(problems, design, 'theme.json', keyLine(manifestText, 'defaultView'), '"defaultView" must be "rows" or "grid".');
  }
  const home = manifest.home ?? 'landing';
  if (!HOME_PAGES.includes(home)) {
    problem(problems, design, 'theme.json', keyLine(manifestText, 'home'), '"home" must be "landing" or "collection".');
  }
  let intro;
  if (manifest.intro !== undefined) {
    const why = introProblem(manifest.intro);
    if (why) problem(problems, design, 'theme.json', keyLine(manifestText, 'intro'), `"intro" ${why}.`);
    else intro = manifest.intro.trim();
  }
  const listed = manifest.stylesheets ?? [];
  const stylesheetsLine = keyLine(manifestText, 'stylesheets');
  if (!Array.isArray(listed) || listed.some(item => typeof item !== 'string')) {
    problem(problems, design, 'theme.json', stylesheetsLine, `"stylesheets" must be a list of file names, such as ["${rules.exampleSheets[0]}"].`);
  } else {
    for (const item of listed) {
      if (NAMED_SHEETS.includes(item)) {
        problem(problems, design, 'theme.json', stylesheetsLine, item === ONE_COLLECTION_SHEET
          ? `Leave ${item} out of "stylesheets": the engine loads it by name, on a site with one collection only, before custom.css.`
          : `Leave ${item} out of "stylesheets": the engine always loads tokens.css first and custom.css last.`);
      } else if (extensionOf(item) !== '.css' || !filePattern.test(item)) {
        problem(problems, design, 'theme.json', stylesheetsLine, `"${item}" in "stylesheets" is not a .css file in this design.`);
      } else if (typeof files[item] !== 'string') {
        problem(problems, design, 'theme.json', stylesheetsLine, `"stylesheets" names ${item}, which is missing.`);
      }
    }
    if (new Set(listed).size !== listed.length) problem(problems, design, 'theme.json', stylesheetsLine, '"stylesheets" names a file twice.');
  }
  const links = manifest.links === undefined ? [] : readLinks(problems, design, manifestText, manifest.links);
  if (typeof files['tokens.css'] !== 'string') problem(problems, design, 'tokens.css', 0, 'Every design needs a tokens.css.');
  for (const [path, text] of Object.entries(files)) if (extensionOf(path) === '.css' && typeof text === 'string') checkCss(problems, design, path, text, files);

  let logo;
  const svg = files['logo.svg'];
  if (typeof svg === 'string') {
    if (byteLength(svg) > LOGO_LIMIT) problem(problems, design, 'logo.svg', 0, `logo.svg is larger than ${LOGO_LIMIT / 1024} KB (${LOGO_LIMIT.toLocaleString('en-GB')} bytes).`);
    else if (!/^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(svg)) problem(problems, design, 'logo.svg', 1, 'logo.svg must start with an <svg> element.');
    else logo = svgDataUri(svg);
  }
  let frame;
  if (typeof files['frame.html'] === 'string') {
    const parsed = parseFrame(files['frame.html'], design, 'frame.html', rules.slots);
    problems.push(...parsed.problems);
    frame = parsed.parts;
  }
  const sheets = Array.isArray(listed) ? listed.filter(item => typeof files[item] === 'string' && !NAMED_SHEETS.includes(item)) : [];
  // Structural completeness: the manifest names at least one stylesheet besides
  // the tokens, and each one it names (and tokens.css) holds at least one rule.
  // This catches a manifest that lost its "stylesheets" line or a file emptied
  // by accident. It cannot say whether the page looks right: that is for a preview.
  if (Array.isArray(listed) && !listed.length) {
    const example = JSON.stringify(rules.exampleSheets).replace(/","/g, '", "');
    problem(problems, design, 'theme.json', stylesheetsLine,
      `"stylesheets" must name at least one stylesheet besides tokens.css, such as ${example}.`);
  }
  for (const path of ['tokens.css', ...sheets]) {
    if (typeof files[path] === 'string' && !holdsRule(files[path])) {
      problem(problems, design, path, 1, `${path} holds no rules once comments are removed. A stylesheet the design lists must hold at least one rule.`);
    }
  }
  // Joined as they are: each file has been checked to end where a new rule can
  // start. A leading byte order mark is dropped, because in the middle of the
  // page's <style> element it would be read as part of the next selector.
  const stylesheets = ['tokens.css', ...sheets, ...(typeof files['custom.css'] === 'string' ? ['custom.css'] : [])];
  const join = list => list.map(path => (typeof files[path] === 'string' ? files[path] : '').replace(/^\ufeff/, '')).join('');
  const css = join(stylesheets);
  // A site with one collection: the same files with one-collection.css before
  // custom.css. Only the Cloudflare template has such a page.
  const customCss = join(['custom.css']);
  const oneCollection = own === 'cloudflare' && typeof files[ONE_COLLECTION_SHEET] === 'string' && holdsRule(files[ONE_COLLECTION_SHEET])
    ? join(['tokens.css', ...sheets, ONE_COLLECTION_SHEET, ...(typeof files['custom.css'] === 'string' ? ['custom.css'] : [])]) : css;
  if (problems.length) return settle();
  out.design = { name: design, label: manifest.name.trim(), contract: manifest.contract, template: own, defaultView, stylesheets, css, oneCollectionCss: oneCollection, customCss, tokens: files['tokens.css'], logo, frame, links, home, ...(intro && { intro }),
    ...(own === 'cloudflare' && typeof files[ONE_COLLECTION_SHEET] !== 'string' && { oneCollectionMissing: true }) };
  return out;
}

/**
 * Checks every design and settles which ones pages may use. Throws nothing.
 * `source.treeProblems` holds what reading the folder found for each design;
 * `source.setAside` holds designs a build already set aside, with why.
 * @param {{ designs: Record<string, DesignFiles>, treeProblems?: Record<string, Problem[]>, setAside?: Record<string, Problem[]> }} source
 * @param {{ template?: string | null }} [options] The template being built, or null to check each design under its own.
 */
export function checkDesigns(source, { template = 'cloudflare' } = {}) {
  const designs = source?.designs ?? {};
  const results = Object.keys(designs).sort()
    .map(name => checkDesign(name, designs[name], { template, treeProblems: source?.treeProblems?.[name] ?? [] }))
    .filter(result => !result.ignored);
  const errors = results.flatMap(result => result.errors);
  const usable = Object.fromEntries(results.filter(result => result.design).map(result => [result.name, result.design]));
  const setAside = Object.fromEntries(results.filter(result => !result.design && !result.errors.length).map(result => [result.name, result.setAside]));
  for (const [name, reasons] of Object.entries(source?.setAside ?? {})) if (!usable[name] && !setAside[name]) setAside[name] = reasons;
  const requiredDefaults = template === null
    ? [...new Set(results.map(result => TEMPLATES[result.template]?.defaultDesign).filter(Boolean))]
    : [TEMPLATES[template]?.defaultDesign].filter(Boolean);
  if (template === null && !results.length) {
    errors.push({ file: 'themes', line: 0, message: 'No design was found under themes/. Restore the default design from your release.' });
  }
  for (const name of requiredDefaults) {
    if (!results.some(result => result.name === name)) {
      errors.push({ file: `themes/${name}`, line: 0, message: `The default design is missing. Restore themes/${name}/ from your release.` });
    }
  }
  return { errors, warnings: results.flatMap(result => result.warnings), usable, setAside, ignored: Object.keys(designs).filter(name => !results.some(result => result.name === name)) };
}
