/**
 * Engine. Which design a page uses, and what it is made of.
 *
 * The designs are whatever folders exist under themes/ when the Worker is
 * built (or, in Node, when this module is first imported): there is no list in
 * code. A site's settings name one (`OperatorMarket.design`); Pando's own
 * marketplace and a site that names none use `trader`. A design this copy does
 * not have, or one the engine set aside, also gives `trader`, and
 * `designNotice()` says so in one line for /setup.
 *
 * Nothing here can produce a broken page. If even `trader` cannot be used (only
 * possible when the build step was skipped), pages get the engine's own tokens
 * and a plain fallback, and the notice says why.
 */
import { designSource } from "#design-source";
import { checkDesigns, DEFAULT_DESIGN, formatProblem, type Design } from "./design-check.mjs";
import { themeTokens } from "./styles.ts";

export type { Design };

interface Settled {
  usable: Partial<Record<string, Design>>;
  setAside: Record<string, string>;
  failure: string | null;
}

let settled: Settled | undefined;

/** Readable for any design, whatever a design file contains. */
const fallbackCss = `${themeTokens}*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:400 15px/1.5 var(--font)}
a{color:inherit}.wrap{max-width:1120px;margin:0 auto;padding:0 20px}
.top .wrap,footer .wrap{display:flex;flex-wrap:wrap;align-items:center;gap:16px;padding-top:12px;padding-bottom:12px}
[hidden]{display:none!important}img,svg{max-width:100%;height:auto}
`;

type Source = Parameters<typeof checkDesigns>[0];

function settle(source?: Source): Settled {
  if (settled && !source) return settled;
  let result: ReturnType<typeof checkDesigns>;
  try { result = checkDesigns(source ?? designSource as Source); }
  catch (error) { result = { errors: [{ file: "themes", line: 0, message: String(error) }], warnings: [], usable: {}, setAside: {}, ignored: [] }; }
  const setAside = Object.fromEntries(Object.entries(result.setAside).map(([name, reasons]) => [name, reasons.map(formatProblem).join(" ")]));
  const failure = result.usable[DEFAULT_DESIGN] ? null : result.errors.map(formatProblem)[0] ?? "themes/trader could not be read.";
  const out = { usable: result.usable, setAside, failure };
  if (!source) settled = out;
  return out;
}

const fallback = (): Design => ({
  name: DEFAULT_DESIGN, label: "Fallback", contract: 1, template: "cloudflare", defaultView: "rows", css: fallbackCss, tokens: themeTokens,
});

/** The design a page uses. Never throws. */
export function designFor(requested?: string, source?: Source): Design {
  const { usable } = settle(source);
  return (requested ? usable[requested] : undefined) ?? usable[DEFAULT_DESIGN] ?? fallback();
}

/** The designs this copy can use, by folder name. */
export function designNames(): string[] {
  return Object.keys(settle().usable);
}

/**
 * One plain sentence for /setup when the pages are not using the design the
 * site asked for or, on a site with exactly one Ethereum collection (the only
 * site that loads it), the design's one-collection stylesheet is missing or
 * empty.
 */
export function designNotice(requested?: string, source?: Source, { oneCollection = false }: { oneCollection?: boolean } = {}): string | null {
  const { usable, setAside, failure } = settle(source);
  if (failure) return `The design files under themes/ could not be used, so pages use a plain fallback style. ${failure}`;
  const name = requested || DEFAULT_DESIGN;
  if (usable[name]) {
    const design = usable[name];
    if (!oneCollection || design.oneCollectionCss !== design.css) return null;
    return design.oneCollectionMissing
      ? `The design "${name}" has no one-collection.css file. This site's pages use the engine's base styles for a one-collection site.`
      : `The design "${name}" has no one-collection.css rules. This site's pages use the engine's base styles for a one-collection site.`;
  }
  if (setAside[name]) return `The design "${name}" could not be used, so pages use "${DEFAULT_DESIGN}". ${setAside[name]}`;
  return `This site's settings name the design "${name}", which this copy does not have, so pages use "${DEFAULT_DESIGN}".`;
}
