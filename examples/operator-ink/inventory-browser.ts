export const inventoryScript = "/api/ink/inventory.js";

// The server renders the observations and links. Only an explicit navigation reads the venues again.
export const inventoryBrowser = String.raw`
const book = document.getElementById("inventory");
let timer;
function update() {
  if (!book) return;
  clearTimeout(timer);
  const now = Date.now();
  let next = Infinity;
  for (const status of book.querySelectorAll("[data-source-until]")) {
    const until = Number(status.dataset.sourceUntil);
    status.hidden = now < until;
    if (status.hidden) next = Math.min(next, until);
  }
  for (const row of book.querySelectorAll("[data-row-until]")) {
    const until = Number(row.dataset.rowUntil);
    const end = Number(row.dataset.orderEnd ?? Infinity);
    if (end > now) next = Math.min(next, end);
    if (now < Math.min(until, end)) {
      next = Math.min(next, until);
      continue;
    }
    const price = row.querySelector("[data-ink-price]");
    price.textContent = now >= end ? "Expired ask" : row.hasAttribute("data-ask") ? "Stale ask" : "Earlier observation";
    const buy = row.querySelector('[data-ink-purchase],[data-action="buy"]');
    if (buy) buy.hidden = true;
    if (buy?.dataset.reviewed) {
      delete buy.dataset.reviewed;
      buy.parentElement.querySelector("[role=status]").textContent = "";
    }
    if (!row.hasAttribute("data-aged")) {
      row.setAttribute("data-aged", "");
      row.parentElement.append(row);
    }
  }
  if (Number.isFinite(next)) timer = setTimeout(update, Math.min(next - now, 2_147_483_647));
}
update();
window.addEventListener("pageshow", update);
window.addEventListener("focus", update);
document.addEventListener("visibilitychange", update);
`;
