/**
 * Engine. The tokens the engine's own pages use: /setup, the data console and
 * the fallback a page gets if no design can be used. They match the Trader
 * design's tokens.css but never read it, so a design file an operator breaks
 * cannot break setup. The storefront's stylesheets live in themes/ (see
 * design.ts and docs/marketplace-design.md).
 */
export const themeTokens = `
@font-face{font-family:"Hanken Grotesk";src:url("/fonts/hanken-grotesk.woff2") format("woff2");font-weight:100 900;font-display:swap}
:root{
  --paper:#fff;--wash:#f4f5f7;--line:#e2e5ea;--ink:#0d1526;--soft:#586174;--faint:#8a93a3;
  --accent:#0b7a53;--accent-wash:#e6f4ee;--opensea:#1f6fd6;--nftx:#c02a6b;--punks:#5a7f8c;--warn:#a8500a;
  --bid:#0f8a74;--ask:#d9480f;
  --code-bg:#0d1526;--code-ink:#e6eaf2;--code-soft:#8c96a8;
  --font:"Hanken Grotesk",system-ui,-apple-system,"Segoe UI",sans-serif;
  --mono:ui-monospace,"SF Mono","Cascadia Code",Menlo,Consolas,monospace;
  --s1:4px;--s2:8px;--s3:12px;--s4:16px;--s5:24px;--s6:32px;
  --r1:6px;--r2:8px;--r3:12px;--r4:16px;
  --t-xs:12px;--t-sm:13px;--t-md:14px;--t-lg:16px;--t-xl:20px;--t-2xl:28px;
  --raise:#fff;--on-accent:#fff;--accent-strong:#096544;--warn-wash:#fdf1e3;--shadow:0 12px 34px rgb(13 21 38/.14);--scrim:rgb(13 21 38/.46);
  color-scheme:light;
}
/* Light is the default; the header toggle (public/theme.js) sets dark. */
:root[data-theme="dark"]{
  --paper:#0c1016;--wash:#151a23;--line:#242b37;--ink:#eef1f6;--soft:#a2abbb;--faint:#6f7889;
  --accent:#3ecf95;--accent-wash:#10271f;--opensea:#4f93f5;--nftx:#e2578f;--punks:#8fb5c2;--warn:#f0a35a;
  --bid:#16a08a;--ask:#e45f2b;
  --code-bg:#151a23;--code-ink:#e6eaf2;--code-soft:#8c96a8;
  --raise:#131821;--on-accent:#06281b;--accent-strong:#5fdcab;--warn-wash:#2a1e10;--shadow:0 12px 34px rgb(0 0 0/.5);--scrim:rgb(0 0 0/.6);
  color-scheme:dark;
}
`;
