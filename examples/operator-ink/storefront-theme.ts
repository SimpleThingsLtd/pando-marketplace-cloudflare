// Both operator storefronts serve this blocking script before the stylesheet.
export const storefrontThemePath = "/api/market-theme.js";

export const storefrontThemeScript = `(() => {
  const key = "nft-hub:theme";
  const root = document.documentElement;
  const defaultTheme = root.dataset.theme;
  const apply = (choice) => {
    const theme = choice === "light" || choice === "dark" ? choice : defaultTheme;
    root.dataset.theme = theme;
    const toggle = document.getElementById("theme-toggle");
    if (toggle) {
      toggle.setAttribute("aria-pressed", String(theme === "dark"));
      toggle.textContent = theme === "dark" ? "Light mode" : "Dark mode";
    }
  };
  let saved;
  try { saved = localStorage.getItem(key); } catch { /* use the site default */ }
  apply(saved);
  document.addEventListener("DOMContentLoaded", () => {
    apply(root.dataset.theme);
    document.getElementById("theme-toggle")?.addEventListener("click", () => {
      const choice = root.dataset.theme === "dark" ? "light" : "dark";
      try { localStorage.setItem(key, choice); } catch { /* apply for this page */ }
      apply(choice);
    });
  });
  window.addEventListener("storage", event => {
    if (event.key === key || event.key === null) apply(event.newValue);
  });
})();`;

export function storefrontTheme(request: Request) {
  return new Response(request.method === "HEAD" ? null : storefrontThemeScript, {
    headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" },
  });
}
