import { getAddress } from "viem";
import { reviewedCollections } from "../operator-data/collections.ts";
import { thinkers } from "../operator-ink/config.ts";
import { codeFromFragment, decodeSettings, SettingsError } from "../operator-settings/settings.ts";
import { sharedRpcPass, slugMismatch } from "./probes.ts";
import { chainOf, isTestnet } from "../../apps/api/public/chains.js";

const byId = id => document.getElementById(id);
const root = byId("setup");
const sections = ["enter", "review", "finish"];
const theme = byId("theme-toggle");
const input = byId("settings-code");
const token = byId("admin-token");
const confirmation = byId("store-settings");
const configured = root.dataset.configured === "true";
const venues = {
  opensea: "OpenSea", "nftx-v2": "NFTX V2", "nftx-v4": "NFTX V4", native: "Listings and offers made on your site",
};
const designs = { trader: "Trader", gallery: "Gallery" };
const designText = value => {
  const label = designs[value] ?? value;
  // The Vercel template's one design is Plain (themes/plain/), whatever the settings record holds.
  return root.dataset.host === "Vercel" ? "Plain · This template has one design." : label;
};
let code = "";
let submitting = false;

function show(section) {
  sections.forEach(id => { byId(id).hidden = id !== section; });
  byId(section + "-title").focus();
}

function message(id, text) {
  const node = byId(id);
  node.textContent = text;
  node.hidden = !text;
}

function setTheme(value) {
  document.documentElement.dataset.theme = value;
  theme.textContent = value === "dark" ? "Light mode" : "Dark mode";
}

// The button holds its place from the first paint (data-waiting hides it without moving the header).
theme.removeAttribute("data-waiting");
setTheme(document.documentElement.dataset.theme);
theme.addEventListener("click", () => setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));

function item(tag, text) {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}

function collections(settings) {
  const box = document.createElement("div");
  box.className = "collection-box";
  box.tabIndex = 0;
  box.setAttribute("role", "region");
  box.setAttribute("aria-label", "Collections");
  const kit = new Map([...reviewedCollections(), thinkers].map(entry => [entry.address, entry.name]));
  const reviews = new Map(settings.reviews.map(entry => [entry.address, entry]));
  const ul = document.createElement("ul");
  ul.className = "value-list";
  for (const address of new Set([...settings.collections, ...reviews.keys()])) {
    const review = reviews.get(address);
    const li = document.createElement("li");
    const label = item("strong", "");
    label.append(item("bdi", review?.name ?? kit.get(address)));
    if (review) {
      label.append(" ", item("span", "Reviewed by you"));
      if (!settings.collections.includes(address)) label.append(" ", item("span", "Outside this marketplace"));
    }
    li.append(label, item("code", getAddress(address)));
    if (review) li.append(item("small", `OpenSea slug ${review.openseaSlug}`));
    ul.append(li);
  }
  box.append(ul);
  return box;
}

function review(value, linked = false) {
  token.value = "";
  let settings;
  try { settings = decodeSettings(value); }
  catch (error) {
    message("code-error", error instanceof SettingsError ? error.message : "Couldn't read this settings code.");
    return;
  }
  code = value.trim();
  byId("manual-settings").open = false;
  input.value = "";
  const terms = byId("terms");
  terms.replaceChildren();
  function term(label, content, wide = false) {
    const row = document.createElement("div");
    row.classList.toggle("wide", wide);
    const value = document.createElement("dd");
    value.append(content);
    row.append(item("dt", label), value);
    terms.append(row);
  }
  term("Settings source", linked ? "From the link you opened. Check the recipient and permissions before storing." : "Pasted on this page");
  term("Marketplace fee", `${settings.feeBps / 100}%`);
  term("Fee recipient", settings.feeRecipient ? item("code", getAddress(settings.feeRecipient)) : "None", true);
  term(settings.collections.length > 1 ? `Collections (${settings.collections.length})` : "Collections", collections(settings), true);
  term("Site name", item("bdi", settings.siteName));
  term("Chain", settings.chainId === 1 ? "Ethereum (1)" : settings.chainId === 57073 ? "Ink (57073)"
    : `${chainOf(settings.chainId)?.name ?? "Chain"} (${settings.chainId})${isTestnet(settings.chainId) ? ". Tokens on it have no real value." : ""}`);
  term("Venues", settings.venues.map(venue => venues[venue]).join(", "));
  term("Share OpenSea data through the public API", settings.shareOpenSeaData ? "On" : "Off");
  term("Show OpenSea price comparisons", settings.openSeaComparisons ? "On" : "Off");
  term("Operator declares written OpenSea commercial permission", settings.openSeaCommercialUse ? "Yes" : "No");
  term("Default theme", settings.theme === "dark" ? "Dark" : "Light");
  term("Design", designText(settings.design));
  term("Data provider", settings.dataOrigin ? item("code", settings.dataOrigin) : "None");
  term("Settings format", String(settings.v));
  byId("site-name").textContent = settings.siteName;
  setTheme(settings.theme);
  message("claim-error", "");
  byId("claim-unlock-steps").hidden = true;
  show("review");
}

function fromLink() {
  const value = codeFromFragment(location.hash);
  if (value === null) return;
  history.replaceState(null, "", location.pathname);
  if (input && !submitting) {
    show("enter");
    review(value, true);
  }
}

if (input) {
  input.disabled = false;
  byId("code-actions").hidden = false;
}
byId("code-form")?.addEventListener("submit", event => {
  event.preventDefault();
  review(input.value);
});
byId("replace-settings")?.addEventListener("click", () => {
  byId("enter-title").textContent = "Enter a new settings code";
  byId("enter-instructions").textContent = "Paste the new settings code you made in the builder.";
  show("enter");
  input.focus();
});
if (byId("replace-settings")) byId("replace-settings").hidden = false;
byId("edit-code")?.addEventListener("click", () => {
  if (submitting) return;
  input.value = code;
  token.value = "";
  message("code-error", "");
  show("enter");
  input.focus();
});
byId("claim-form")?.addEventListener("submit", async event => {
  event.preventDefault();
  if (submitting || !code) return;
  submitting = true;
  confirmation.disabled = true;
  const body = JSON.stringify({ code, token: token.value });
  token.value = "";
  message("claim-error", "");
  byId("claim-unlock-steps").hidden = true;
  try {
    const response = await fetch("/setup/claim", {
      method: "POST", headers: { "Content-Type": "application/json" }, body, redirect: "error", cache: "no-store",
    });
    const answer = await response.json();
    if (answer.result === "stored") {
      code = "";
      location.replace("/setup");
      return;
    }
    if (answer.result === "already_configured" && !byId("invalid-settings-title")) byId("claim-unlock-steps").hidden = false;
    message("claim-error", answer.message);
    byId("claim-error").scrollIntoView({ block: "nearest" });
  } catch { message("claim-error", "Couldn't store the settings. Try again."); }
  finally {
    submitting = false;
    confirmation.disabled = false;
  }
});

const marks = { pass: "✓", fail: "!", missing: "!", unread: "·" };
const retry = byId("retry-checks");
// The two sentences the book check gives while the first read is still running (probes.ts, bookReading).
// The server keeps such an answer for three seconds only, so the page asks again by itself, every
// five seconds: twelve requests a minute for each open tab.
const stillReading = new Set(["Reading the first book…", "Reading the first NFTX pool prices…"]);
const READING_POLLS = 36;
const READING_WAIT_MS = 5_000;
async function checkStatus() {
  byId("finish-actions").hidden = true;
  retry.hidden = true;
  message("status-error", "");
  message("shared-rpc-note", "");
  try {
    let checkingPolls = 0;
    for (let poll = 0; poll < READING_POLLS; poll++) {
      const response = await fetch("/setup/status", { redirect: "error", cache: "no-store" });
      if (!response.ok) throw new Error("Unavailable");
      const result = await response.json();
      let ready = true;
      for (const row of root.querySelectorAll("[data-check]")) {
        // The footer-credit line comes once the first book read has passed.
        const check = result.checks[row.dataset.check] ?? { state: "unread", sentence: "Waiting for the first book read." };
        row.dataset.state = check.state;
        row.querySelector(".mark").textContent = marks[check.state];
        row.querySelector(".sentence").textContent = check.sentence;
        ready &&= check.state === "pass";
      }
      // The key line points at the slug field when OpenSea does not list the contract under its slug (page.ts slugForm).
      const slugForm = byId("slug-form");
      if (slugForm) slugForm.hidden = result.checks.key?.sentence !== slugMismatch;
      // Everything else has passed and the first read is under way: wait for it, without a button to press.
      const book = result.checks.book;
      const reading = !result.checking && book.state === "unread" && stillReading.has(book.sentence) &&
        Object.entries(result.checks).every(([name, check]) => name === "book" || check.state === "pass");
      if (reading && poll < READING_POLLS - 1) {
        const title = byId("finish-title");
        if (!title.hasAttribute("data-hosting")) title.textContent = "Reading your collection for the first time";
        await new Promise(resolve => setTimeout(resolve, READING_WAIT_MS));
        continue;
      }
      if (!result.checking) {
        message("status-error", result.message ?? "");
        const rpc = result.checks.rpc;
        if (rpc.state === "pass" && rpc.sentence === sharedRpcPass) {
          message("shared-rpc-note", "No RPC_URL is set. Your marketplace simulates purchases on the shared public RPC. We recommend setting RPC_URL to your own endpoint.");
        }
        const title = byId("finish-title");
        if (!title.hasAttribute("data-hosting")) title.textContent = ready ? "Your marketplace is live." : "Finish your marketplace setup";
        byId("top-status").textContent = ready ? "Live" : "Setup";
        byId("top-status").toggleAttribute("data-live", ready);
        byId("open-market").hidden = !ready;
        // Check again whenever the site is not live: a provider that failed a check can recover, and
        // a re-check after a hosting change is the next step for a refused configuration too.
        retry.hidden = ready;
        byId("finish-actions").hidden = false;
        return;
      }
      if (++checkingPolls >= 8) break;
      await new Promise(resolve => setTimeout(resolve, 1_000));
    }
    throw new Error("Still checking");
  } catch {
    byId("open-market").hidden = true;
    message("status-error", "Couldn't finish the checks. Try again.");
    retry.hidden = false;
    byId("finish-actions").hidden = false;
  }
}
retry.addEventListener("click", checkStatus);
fromLink();
addEventListener("hashchange", fromLink);
if (configured || byId("finish-title").hasAttribute("data-hosting")) void checkStatus();

// The setup page's own options (claim.ts OPTIONS_PATH): stored with the admin token, no new settings code.
byId("options-form")?.addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const tokenField = byId("options-token");
  const share = byId("share-opensea");
  const body = JSON.stringify({ token: tokenField.value, ...(share ? { shareOpenSeaData: share.checked } : {}),
    ...(byId("commercial-use") ? { openSeaCommercialUse: byId("commercial-use").checked } : {}),
    ...(byId("opensea-comparisons") ? { openSeaComparisons: byId("opensea-comparisons").checked } : {}) });
  tokenField.value = "";
  message("options-error", "");
  for (const control of form.elements) control.disabled = true;
  try {
    const response = await fetch("/setup/options", { method: "POST", headers: { "Content-Type": "application/json" }, body, redirect: "error", cache: "no-store" });
    const answer = await response.json();
    if (answer.result === "stored") { location.replace("/setup"); return; }
    message("options-error", answer.message);
  } catch { message("options-error", "Couldn't store the change. Try again."); }
  finally { for (const control of form.elements) control.disabled = false; }
});

// The OpenSea slug of a collection the operator reviewed, corrected in place (claim.ts OPTIONS_PATH): no new settings code.
byId("slug-form")?.addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const tokenField = byId("slug-token");
  const body = JSON.stringify({ token: tokenField.value, collection: form.dataset.collection, openSeaSlug: byId("slug-input").value });
  tokenField.value = "";
  message("slug-error", "");
  for (const control of form.elements) control.disabled = true;
  try {
    const response = await fetch("/setup/options", { method: "POST", headers: { "Content-Type": "application/json" }, body, redirect: "error", cache: "no-store" });
    const answer = await response.json();
    if (answer.result === "stored") { location.replace("/setup"); return; }
    message("slug-error", answer.message);
  } catch { message("slug-error", "Couldn't store the slug. Try again."); }
  finally { for (const control of form.elements) control.disabled = false; }
});

// The OpenSea purge control and its log (claim.ts OPENSEA_PATH).
async function openSeaControl(body) {
  const response = await fetch("/setup/opensea", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), redirect: "error", cache: "no-store" });
  return response.json();
}
const purgeForm = byId("purge-form");
const purgeAdmin = byId("purge-admin");
purgeForm?.addEventListener("submit", async event => {
  event.preventDefault();
  const token = purgeAdmin.value;
  purgeAdmin.value = "";
  try {
    const answer = await openSeaControl({ token, action: "purge", collection: byId("purge-collection").value, tokenId: byId("purge-token").value });
    message("purge-result", answer.result === "purged"
      ? answer.message + " " + Object.entries(answer.removed ?? {}).map(([what, count]) => `${what}: ${count}`).join(", ")
      : answer.message);
  } catch { message("purge-result", "Couldn't reach your site. Try again."); }
});
byId("purge-log-button")?.addEventListener("click", async () => {
  const token = purgeAdmin.value;
  if (!token) { message("purge-result", "Enter your admin token to read the log."); return; }
  try {
    const answer = await openSeaControl({ token, action: "log" });
    if (answer.result !== "log") { message("purge-result", answer.message); return; }
    const box = byId("purge-log");
    box.replaceChildren();
    const table = document.createElement("table");
    const head = table.insertRow();
    for (const title of ["When (UTC)", "Collection", "Item", "Why", "Removed"]) head.insertCell().textContent = title;
    for (const entry of answer.entries) {
      const row = table.insertRow();
      row.insertCell().textContent = new Date(entry.at).toISOString().replace("T", " ").slice(0, 19);
      row.insertCell().textContent = entry.collection;
      row.insertCell().textContent = entry.tokenId ?? (entry.scope === "expired" ? "expired items" : "whole collection");
      row.insertCell().textContent = entry.why ?? entry.reason;
      row.insertCell().textContent = Object.entries(entry.removed).map(([what, count]) => `${what}: ${count}`).join(", ");
    }
    box.append(answer.entries.length ? table : Object.assign(document.createElement("p"), { textContent: "Nothing has been purged yet." }));
    box.hidden = false;
  } catch { message("purge-result", "Couldn't reach your site. Try again."); }
});
