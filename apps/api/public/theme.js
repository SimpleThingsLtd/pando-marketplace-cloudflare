// Light or dark, and rows or grid, decided before the page paints.
//
// Loaded as a plain, blocking script in <head> (pages allow no inline
// script), so a visitor who chose dark never sees a flash of light. Light is
// the default on Pando; operator sites render their own default. The toggle switches, and
// the choice is kept in this browser only. Every page loads this file, so
// the toggle works on pages without the main page script too.
(() => {
  const KEY = "nft-hub:theme";
  const root = document.documentElement;
  const defaultTheme = root.dataset.theme;
  const stored = () => {
    try {
      return localStorage.getItem(KEY);
    } catch {
      return null; // Storage blocked: stay on the default.
    }
  };
  const apply = (theme) => {
    const dark = theme === "dark";
    root.dataset.theme = dark ? "dark" : "light";
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", dark ? "#0c1016" : "#ffffff");
    for (const button of document.querySelectorAll("[data-theme-toggle]")) {
      button.setAttribute("aria-pressed", String(dark));
      button.setAttribute("aria-label", dark ? "Switch to light mode" : "Switch to dark mode");
      button.setAttribute("title", dark ? "Light mode" : "Dark mode");
    }
  };
  const preferred = (theme) => theme === "light" || theme === "dark" ? theme : defaultTheme;
  apply(preferred(stored()));
  // NFTs as rows or as a grid of cards. The stylesheet lays the same markup
  // out either way from this one attribute. The page arrives with its design's
  // default view (theme.json), which a visitor's own choice replaces.
  const VIEW_KEY = "nft-hub:view";
  const defaultView = root.dataset.view === "grid" ? "grid" : "rows";
  const applyView = (view) => {
    root.dataset.view = view === "grid" || view === "rows" ? view : defaultView;
    for (const button of document.querySelectorAll("[data-view-set]")) {
      button.setAttribute("aria-pressed", String(button.dataset.viewSet === root.dataset.view));
    }
  };
  try {
    applyView(localStorage.getItem(VIEW_KEY));
  } catch {
    applyView(null);
  }
  const MARKET_KEY = "nft-hub:market";
  try {
    root.dataset.marketPreference = localStorage.getItem(MARKET_KEY) === "closed" ? "closed" : "open";
  } catch {
    root.dataset.marketPreference = "open";
  }
  if (matchMedia("(min-width: 1280px) and (min-height: 601px)").matches) root.dataset.market = root.dataset.marketPreference;
  // The toggles are in the page, which is parsed after this script runs.
  document.addEventListener("DOMContentLoaded", () => {
    apply(root.dataset.theme);
    applyView(root.dataset.view);
  });
  document.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest("[data-view-set]") : null;
    if (!button) return;
    try {
      localStorage.setItem(VIEW_KEY, button.dataset.viewSet);
    } catch {
      // Not remembered, but still switched for this page.
    }
    applyView(button.dataset.viewSet);
  });
  document.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest("[data-theme-toggle]") : null;
    if (!button) return;
    const next = root.dataset.theme === "dark" ? "light" : "dark";
    try {
      localStorage.setItem(KEY, next);
    } catch {
      // Not remembered, but still switched for this page.
    }
    apply(next);
  });
  // A choice made in another tab follows here.
  window.addEventListener("storage", (event) => {
    if (event.key === KEY) apply(preferred(event.newValue));
    if (event.key === VIEW_KEY) applyView(event.newValue);
    if (event.key === MARKET_KEY) root.dataset.marketPreference = event.newValue === "closed" ? "closed" : "open";
  });
})();
