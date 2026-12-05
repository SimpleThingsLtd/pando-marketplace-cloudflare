/**
 * JSON.parse that does not corrupt large integers.
 *
 * OpenSea's fulfilment data carries uint256 values (wei amounts, salts) as bare
 * JSON numbers. `JSON.parse` reads those as doubles and silently rounds
 * anything above 2^53, which would change the order being filled. This parser
 * turns every bare integer of 16 or more digits into a string first.
 */
export function parseJsonLossless(text: string): unknown {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (ch === '"') {
      // Copy a string literal untouched, honouring escapes.
      let j = i + 1;
      while (j < n) {
        const c = text[j]!;
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === '"') break;
        j += 1;
      }
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      let j = i + 1;
      while (j < n && /[0-9.eE+-]/.test(text[j]!)) j += 1;
      const token = text.slice(i, j);
      const isBigInteger = /^-?\d{16,}$/.test(token);
      out += isBigInteger ? `"${token}"` : token;
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return JSON.parse(out);
}

/** JSON.stringify that writes bigints as decimal strings. */
export function stringifyWithBigInt(value: unknown, space?: number): string {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === "bigint" ? v.toString() : v), space);
}
