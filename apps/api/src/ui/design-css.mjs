// Engine. Reads a design's stylesheets the way a browser does, closely enough
// to find every address one could fetch, and to tell whether a file ends where
// the next file in the page's one <style> element can start cleanly.
//
// Plain JavaScript with no imports, for the same reason as design-check.mjs.
//
// The tokenizer follows CSS Syntax Level 3 (https://www.w3.org/TR/css-syntax-3/)
// for the parts that decide what a browser fetches: comments, strings, escapes
// in names (so `\75 rl(` is `url(`), url tokens, functions and at-rules. It
// does not interpret numbers or values: those are passed over as single
// characters, which cannot form a name that fetches anything.

const isHex = ch => /^[0-9a-fA-F]$/.test(ch);
const isNameStart = ch => /^[A-Za-z_]$/.test(ch) || (ch !== undefined && ch.codePointAt(0) >= 0x80);
const isName = ch => isNameStart(ch) || /^[0-9-]$/.test(ch ?? '');
const isSpace = ch => ch === ' ' || ch === '\t' || ch === '\n';
const nonPrintable = ch => /[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(ch);

/**
 * Splits a stylesheet into tokens. Each token is { type, value, at } where `at`
 * is its offset in the text, and `value` has every escape already decoded.
 * Types: ws, ident, function, at, hash, string, bad-string, url, bad-url,
 * '(' ')' '[' ']' '{' '}' ',' ':' ';' and delim. `end` says what was still open
 * when the text ran out: 'comment', 'string', 'url', or null.
 * @param {string} input
 */
export function tokenize(input) {
  const text = input.replace(/\r\n?|\f/g, '\n');
  /** @type {{ type: string, value: string, at: number }[]} */
  const tokens = [];
  let i = 0;
  let end = null;
  const validEscape = at => text[at] === '\\' && text[at + 1] !== '\n' && text[at + 1] !== undefined;
  const startsName = at => isNameStart(text[at]) || validEscape(at) ||
    (text[at] === '-' && (isNameStart(text[at + 1]) || text[at + 1] === '-' || validEscape(at + 1)));
  function escape() {
    // At the character after the backslash.
    if (isHex(text[i])) {
      let hex = '';
      while (hex.length < 6 && isHex(text[i])) hex += text[i++];
      if (isSpace(text[i])) i++;
      const code = parseInt(hex, 16);
      return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '�' : String.fromCodePoint(code);
    }
    if (i >= text.length) return '�';
    const ch = String.fromCodePoint(text.codePointAt(i));
    i += ch.length;
    return ch;
  }
  function name() {
    let out = '';
    for (;;) {
      if (isName(text[i])) { const ch = String.fromCodePoint(text.codePointAt(i)); out += ch; i += ch.length; }
      else if (validEscape(i)) { i++; out += escape(); }
      else return out;
    }
  }
  function string(quote) {
    let out = '';
    i++;
    for (;;) {
      const ch = text[i];
      if (ch === undefined) { end = 'string'; return { type: 'string', value: out }; }
      if (ch === quote) { i++; return { type: 'string', value: out }; }
      if (ch === '\n') return { type: 'bad-string', value: out };
      if (ch === '\\') {
        if (text[i + 1] === undefined) { i++; continue; }
        if (text[i + 1] === '\n') { i += 2; continue; }
        i++; out += escape(); continue;
      }
      out += ch; i++;
    }
  }
  function badUrl() {
    while (i < text.length && text[i] !== ')') { if (validEscape(i)) { i++; escape(); } else i++; }
    if (i < text.length) i++;
    else end = 'url';
  }
  function url() {
    let out = '';
    while (isSpace(text[i])) i++;
    for (;;) {
      const ch = text[i];
      if (ch === undefined) { end = 'url'; return { type: 'url', value: out }; }
      if (ch === ')') { i++; return { type: 'url', value: out }; }
      if (isSpace(ch)) {
        while (isSpace(text[i])) i++;
        if (text[i] === ')') { i++; return { type: 'url', value: out }; }
        if (text[i] === undefined) { end = 'url'; return { type: 'url', value: out }; }
        badUrl(); return { type: 'bad-url', value: out };
      }
      if (ch === '"' || ch === "'" || ch === '(' || nonPrintable(ch)) { badUrl(); return { type: 'bad-url', value: out }; }
      if (ch === '\\') {
        if (validEscape(i)) { i++; out += escape(); continue; }
        badUrl(); return { type: 'bad-url', value: out };
      }
      out += ch; i++;
    }
  }
  while (i < text.length) {
    const at = i;
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) { end = 'comment'; break; }
      i = close + 2;
      continue;
    }
    if (isSpace(ch)) { while (isSpace(text[i])) i++; tokens.push({ type: 'ws', value: ' ', at }); continue; }
    if (ch === '"' || ch === "'") { tokens.push({ ...string(ch), at }); continue; }
    if (ch === '#' && (isName(text[i + 1]) || validEscape(i + 1))) { i++; tokens.push({ type: 'hash', value: name(), at }); continue; }
    if (ch === '@' && startsName(i + 1)) { i++; tokens.push({ type: 'at', value: name(), at }); continue; }
    if (startsName(i)) {
      const value = name();
      if (text[i] === '(') {
        i++;
        if (value.toLowerCase() === 'url') {
          let look = i;
          while (isSpace(text[look])) look++;
          if (text[look] !== '"' && text[look] !== "'") { tokens.push({ ...url(), at }); continue; }
        }
        tokens.push({ type: 'function', value, at });
        continue;
      }
      tokens.push({ type: 'ident', value, at });
      continue;
    }
    if ('()[]{},:;'.includes(ch)) { tokens.push({ type: ch, value: ch, at }); i++; continue; }
    const one = String.fromCodePoint(text.codePointAt(i));
    tokens.push({ type: 'delim', value: one, at });
    i += one.length;
  }
  return { tokens, end };
}

const OPENERS = { '(': ')', '[': ']', '{': '}', function: ')' };

/**
 * Every address a stylesheet could make the browser fetch, with the offset it
 * starts at: url() in either form, src(), the strings inside image-set(),
 * -webkit-image-set() and image(), and each @import, which is always refused.
 * Also reports what a file leaves open at its end, which would change how the
 * next file in the page's one <style> element is read.
 * @param {string} text
 */
export function cssAddresses(text) {
  const { tokens, end } = tokenize(text.replace(/^\ufeff/, ''));
  /** @type {{ value: string, at: number }[]} */ const addresses = [];
  /** @type {{ at: number, message: string }[]} */ const problems = [];
  /** @type {{ close: string, imageList: boolean, fetches: boolean, at: number }[]} */ const stack = [];
  for (let k = 0; k < tokens.length; k++) {
    const token = tokens[k];
    const name = token.value.toLowerCase();
    const top = stack[stack.length - 1];
    if (token.type === 'url') addresses.push({ value: token.value, at: token.at });
    else if (token.type === 'bad-url') problems.push({ at: token.at, message: 'This url( ) is malformed. Write it as url("/themes/<design>/<file>").' });
    else if (token.type === 'bad-string') problems.push({ at: token.at, message: 'A string runs onto a new line without a closing quote.' });
    else if (token.type === 'at' && name === 'import') {
      problems.push({ at: token.at, message: 'A design cannot use @import. List the file in "stylesheets" in theme.json instead.' });
      // A browser fetches the quoted form as well as url(): report its address too.
      let next = k + 1;
      while (tokens[next]?.type === 'ws') next++;
      if (tokens[next]?.type === 'string') addresses.push({ value: tokens[next].value, at: tokens[next].at });
    } else if (token.type === 'at' && name === 'namespace' && !stack.length) {
      problems.push({ at: token.at, message: 'A design cannot use @namespace: in the page\'s one <style> element it would change how every later stylesheet is read, or be ignored.' });
    } else if (token.type === 'at' && name === 'layer') {
      let next = k + 1;
      while (tokens[next]?.type === 'ws') next++;
      for (; next < tokens.length && !['{', ';'].includes(tokens[next].type); next++) {
        if (tokens[next].type === 'ident' && tokens[next].value === ENGINE_LAYER_NAME &&
            !(tokens[next - 1]?.type === 'delim' && tokens[next - 1].value === '.')) {
          problems.push({ at: tokens[next].at, message: `The layer name "${ENGINE_LAYER_NAME}" belongs to the engine's base styles. Give your layer another name.` });
        }
      }
    }
    else if (token.type === 'string' && top && (top.imageList || top.fetches)) {
      if (top.fetches && top.seen) problems.push({ at: token.at, message: `Only one address may be given inside ${top.name}( ).` });
      addresses.push({ value: token.value, at: token.at });
      if (top.fetches) top.seen = true;
    }
    if ((token.type === 'function' || token.type in OPENERS) && top && top.fetches) {
      problems.push({ at: token.at, message: `${top.name}( ) must hold one quoted address and nothing else.` });
      top.seen = true;
    }
    if (token.type === 'function') {
      if (name === 'var' && stack.some(context => context.imageList)) {
        problems.push({ at: token.at, message: 'A design must give the image address directly inside image-set() or image().' });
      }
      const fetches = name === 'url' || name === 'src';
      stack.push({ close: ')', name, imageList: ['image-set', '-webkit-image-set', 'image'].includes(name), fetches, seen: false, at: token.at });
    } else if (token.type in OPENERS) {
      stack.push({ close: OPENERS[token.type], name: token.type, imageList: false, fetches: false, seen: false, at: token.at });
    } else if (token.type === ')' || token.type === ']' || token.type === '}') {
      if (top && top.close === token.type) {
        stack.pop();
        if (top.fetches && !top.seen) problems.push({ at: top.at, message: `${top.name}( ) must hold one quoted address.` });
      } else problems.push({ at: token.at, message: `This "${token.type}" closes nothing.` });
    } else if (top && top.fetches && token.type !== 'ws' && token.type !== 'string') {
      // url("a" b) and src(var(--x)) can name an address this check cannot read.
      problems.push({ at: token.at, message: `${top.name}( ) must hold one quoted address and nothing else.` });
      top.seen = true;
    }
  }
  if (end) problems.push({ at: text.length, message: `The file ends inside a ${end}. Close it: the next stylesheet would be read as part of it.` });
  else if (!stack.length) {
    const open = unfinishedStatement(tokens);
    if (open) problems.push({ at: open.at, message: 'This statement is not finished when the file ends: close its block with "}" or end an at-rule with ";". ' +
      'The next stylesheet would be read as part of it.' });
  }
  for (const open of stack) problems.push({ at: open.at, message: `This "${open.name.length === 1 ? open.name : open.name + '('}" is never closed. The next stylesheet would be read as part of it.` });
  return { addresses, problems };
}

/** The cascade layer that holds the engine's base styles (engine-base.mjs). A design may not name it. */
const ENGINE_LAYER_NAME = 'engine';

/**
 * Where a stylesheet stops in the middle of a statement, if it does. The
 * engine joins a design's stylesheets into one <style> element, so each must
 * end where a browser would start reading a new rule: after a block closes at
 * the top level, or after an at-rule's ";". A qualified rule's prelude does not
 * end at ";", so `a;` at the end of a file would take the next file's first
 * rule as part of its selector. Called only when nothing is left open.
 * @param {{ type: string, value: string, at: number }[]} tokens
 * @returns {{ at: number } | null}
 */
function unfinishedStatement(tokens) {
  let depth = 0;
  /** @type {null | { kind: 'at' | 'rule', at: number }} */
  let statement = null;
  for (const token of tokens) {
    if (token.type === 'ws') continue;
    if (depth === 0 && !statement) statement = { kind: token.type === 'at' ? 'at' : 'rule', at: token.at };
    if (token.type === '{' || token.type === '(' || token.type === '[' || token.type === 'function') depth++;
    else if (token.type === '}' || token.type === ')' || token.type === ']') {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && token.type === '}') statement = null;
    } else if (token.type === ';' && depth === 0 && statement?.kind === 'at') statement = null;
  }
  return statement;
}
