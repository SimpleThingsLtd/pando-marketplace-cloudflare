// Served as an external module on both hosts, including standalone exports.
export const purchaseBrowser = String.raw`
import { checkInkWalletPurchase } from "/wallet-codec-bundle.js";
const path = "/api/ink/purchase";
const chain = "0xdef1";
const address = /^0x[\da-f]{40}$/i;
const hash = /^0x[\da-f]{64}$/i;
const lower = value => typeof value === "string" ? value.toLowerCase() : "";
const states = new WeakMap();
const providerEpochs = new WeakMap();
let busy = false;

async function post(url, body) {
  const response = await fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "Checkout is unavailable.");
  return result;
}

function providerEpoch(provider) {
  if (!providerEpochs.has(provider)) {
    if (typeof provider.on !== "function") throw new Error("This wallet cannot report connection changes.");
    const state = { epoch: 0 };
    providerEpochs.set(provider, state);
    for (const event of ["accountsChanged", "chainChanged", "disconnect"]) {
      provider.on(event, () => { state.epoch += 1; });
    }
  }
  return providerEpochs.get(provider).epoch;
}

async function walletState(provider, method) {
  const [buyer] = await provider.request({ method });
  if (!address.test(buyer)) throw new Error("Connect an Ink wallet to review this listing.");
  if (lower(await provider.request({ method: "eth_chainId" })) !== chain) {
    throw new Error("Switch your wallet to Ink (57073), then review the listing.");
  }
  return lower(buyer);
}

async function checkQuote(provider, quote, input) {
  const tx = quote.transaction;
  if (quote.buyer !== input.buyer || quote.orderHash !== input.orderHash || quote.tokenId !== input.tokenId ||
      quote.maxValueWei !== input.maxValueWei || quote.feeWei !== "0" || !hash.test(quote.calldataHash) ||
      typeof quote.estimatedExecutionFeeWei !== "string" || !/^[1-9][0-9]{0,77}$/.test(quote.estimatedExecutionFeeWei) ||
      !Number.isFinite(quote.expiresAt) || quote.expiresAt <= Date.now() || tx?.chainId !== 57073 ||
      lower(tx.to) !== "0x0000000000000068f116a894984e2db1123eb395" ||
      !/^0x(?:fb0f3ee1|00000000)(?:[\da-f]{2})+$/i.test(tx.data) ||
      !/^0x[\da-f]+$/i.test(tx.value) || BigInt(tx.value) !== BigInt(input.maxValueWei)) {
    throw new Error("The purchase review expired or changed. Review it again.");
  }
  await checkInkWalletPurchase((method, params) => provider.request({ method, params }), tx, input, quote.calldataHash);
}

function requireCurrentAsk(button) {
  if (!(Date.now() < Number(button.dataset.reviewUntil))) {
    throw new Error("This ask has expired or needs a fresh venue read. Refresh these pages.");
  }
}

function ether(wei) {
  const digits = wei.padStart(19, "0");
  const fraction = digits.slice(-18).replace(/0+$/, "");
  return digits.slice(0, -18) + (fraction ? "." + fraction : "") + " ETH";
}

const prefix = "ink-opensea:";
const records = new Map();
const unsaved = new Set();
let panel;

function restore() {
  try {
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      if (!key?.startsWith(prefix) || !hash.test(key.slice(prefix.length))) continue;
      let entry;
      try { entry = JSON.parse(sessionStorage.getItem(key)); } catch { /* Keep unreadable records visible for reconciliation. */ }
      records.set(key, entry && typeof entry === "object" ? entry : {});
    }
  } catch { /* A review can still be viewed if storage is disabled. */ }
}

function save(key, entry, beforeSend = false) {
  let persisted = true;
  try {
    sessionStorage.setItem(key, JSON.stringify(entry));
    unsaved.delete(key);
  }
  catch {
    persisted = false;
    if (beforeSend) throw new Error("Enable tab storage to keep track of this wallet request, or open the listing on OpenSea.");
    unsaved.add(key);
  }
  records.set(key, entry);
  return persisted;
}

function clear(key) {
  sessionStorage.removeItem(key);
  records.delete(key);
  unsaved.delete(key);
}

function element(tag, text) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

function outcomeMessage(entry) {
  if (entry.outcome === "delivered") return "NFT delivered on Ink. Transaction " + entry.hash;
  if (entry.outcome === "reverted") return "The purchase reverted on Ink. You can review the listing again. Transaction " + entry.hash;
  return entry.hash ? "Waiting for delivery on Ink. Transaction " + entry.hash :
    "The wallet request has no recorded hash. Check its activity before another purchase.";
}

async function checkDelivery(key, entry, candidate) {
  if (!hash.test(candidate)) throw new Error("Enter the transaction hash from your Ink wallet.");
  const result = await post(path + "/receipt", { ...entry.input, calldataHash: entry.calldataHash, hash: candidate });
  if (!["delivered", "pending", "reverted"].includes(result.status)) throw new Error("The receipt could not be verified.");
  if (result.status === "pending" && entry.hash && lower(candidate) !== entry.hash) {
    return { entry, message: "That wallet hash is still pending. The previous hash is retained until the replacement receipt verifies." };
  }
  const updated = { input: entry.input, calldataHash: entry.calldataHash, hash: lower(candidate), outcome: result.status };
  const persisted = save(key, updated);
  return { entry: updated, message: outcomeMessage(updated) + (persisted ? "" : " Copy this hash before leaving the tab.") };
}

function recoveryButton(parent, label, action, status) {
  const button = element("button", label);
  button.type = "button";
  button.addEventListener("click", async () => {
    if (busy) return;
    busy = button.disabled = true;
    try { await action(); }
    catch (error) { status.textContent = (error?.message || "Could not check that transaction.") + " Your recovery record is still here."; }
    finally { busy = button.disabled = false; }
  });
  parent.append(button);
}

function renderRecovery() {
  const main = document.querySelector("main");
  if (!main) return;
  if (!records.size) { panel?.remove(); panel = undefined; return; }
  if (!panel) {
    panel = element("section");
    panel.setAttribute("aria-label", "OpenSea purchase recovery");
    main.prepend(panel);
  }
  panel.replaceChildren(element("h2", "OpenSea purchases in this tab"));
  for (const [key, entry] of records) {
    const card = element("div");
    const id = entry.input?.tokenId;
    card.append(element("h3", id ? "THINKERS_ #" + id : "OpenSea order " + key.slice(prefix.length)));
    const status = element("p", outcomeMessage(entry));
    status.setAttribute("role", "status");
    card.append(status);
    if (entry.hash && hash.test(entry.hash)) {
      const link = element("a", "View transaction on Ink");
      link.href = "https://explorer.inkonchain.com/tx/" + entry.hash;
      card.append(link);
      if (unsaved.has(key)) card.append(element("p", "Tab storage could not save this hash. Copy it before reloading or closing this tab."));
    }
    const finished = ["reverted", "delivered"].includes(entry.outcome);
    if (!finished && entry.input?.orderHash === key.slice(prefix.length) && hash.test(entry.calldataHash)) {
      const label = element("label", "Transaction hash from your wallet ");
      const field = element("input");
      field.value = entry.hash || "";
      field.autocomplete = "off";
      field.spellcheck = false;
      label.append(field);
      card.append(label);
      recoveryButton(card, "Check delivery", async () => {
        const checked = await checkDelivery(key, entry, field.value.trim());
        renderRecovery();
        const live = panel?.querySelector('[data-order="' + key.slice(prefix.length) + '"] [role=status]');
        if (live) live.textContent = checked.message;
      }, status);
    }
    recoveryButton(card, finished ? "Dismiss receipt" : "Clear after checking wallet", () => {
      if (!finished && !window.confirm("Clear this purchase record? A transaction can still be pending. Check your Ink wallet first.")) return;
      clear(key);
      renderRecovery();
    }, status);
    card.dataset.order = key.slice(prefix.length);
    panel.append(card);
  }
}

restore();
renderRecovery();

document.addEventListener("click", async event => {
  const button = event.target.closest("button[data-ink-purchase]");
  if (!button || busy || button.disabled) return;
  const status = button.parentElement.querySelector("[role=status]");
  const { tokenId, orderHash, maxValueWei, price } = button.dataset;
  const key = prefix + orderHash;
  const original = "Review purchase";
  busy = true;
  button.disabled = true;
  let state;
  let done = false;
  let submitted = false;
  try {
    const held = records.get(key);
    if (held && held.outcome !== "reverted") {
      submitted = true;
      if (held.hash) {
        const checked = await checkDelivery(key, held, held.hash);
        done = checked.entry.outcome === "delivered";
        button.textContent = done ? "Delivered" : checked.entry.outcome === "reverted" ? original : "Check delivery";
        status.textContent = checked.message;
        renderRecovery();
      } else {
        button.textContent = "Check wallet";
        status.textContent = "Check the wallet request under OpenSea purchases in this tab.";
      }
      return;
    }
    requireCurrentAsk(button);
    state = states.get(button);
    if (!state) {
      const provider = window.ethereum;
      if (!provider?.request || provider.providers?.length > 1) {
        throw new Error("Use a single injected wallet, or open this listing on OpenSea.");
      }
      const buyer = await walletState(provider, "eth_requestAccounts");
      const epoch = providerEpoch(provider);
      const input = { buyer, tokenId, orderHash, maxValueWei };
      requireCurrentAsk(button);
      const quote = await post(path, input);
      await checkQuote(provider, quote, input);
      if (provider !== window.ethereum || await walletState(provider, "eth_accounts") !== buyer ||
          provider !== window.ethereum || providerEpoch(provider) !== epoch) {
        throw new Error("Your wallet changed. Review the purchase again.");
      }
      requireCurrentAsk(button);
      state = { provider, epoch, input, quote };
      states.set(button, state);
      button.dataset.reviewed = "true";
      button.textContent = "Buy for " + price;
      status.textContent = "Reviewed price " + price + ". Estimated Ink execution fee " + ether(quote.estimatedExecutionFeeWei) +
        ". Your wallet shows the final network fee, including L1 data. Added fee 0 ETH.";
      return;
    }
    const { provider, epoch, input, quote } = state;
    await checkQuote(provider, quote, input);
    if (provider !== window.ethereum || await walletState(provider, "eth_accounts") !== input.buyer || provider !== window.ethereum ||
        providerEpoch(provider) !== epoch || Date.now() >= quote.expiresAt) {
      throw new Error("Your wallet changed or the review expired. Review the purchase again.");
    }
    const { to, value, data } = quote.transaction;
    requireCurrentAsk(button);
    delete button.dataset.reviewed;
    const intent = { input, calldataHash: quote.calldataHash, sending: true };
    save(key, intent, true);
    states.delete(button);
    renderRecovery();
    submitted = true;
    const sent = await provider.request({ method: "eth_sendTransaction", params: [{ from: input.buyer, to, value, data, chainId: chain }] });
    if (!hash.test(sent)) throw new Error("The wallet did not return a transaction hash. Check its activity.");
    state = { input, calldataHash: quote.calldataHash, hash: lower(sent) };
    const persisted = save(key, state);
    renderRecovery();
    button.textContent = "Check delivery";
    status.textContent = "Submitted on Ink. Transaction " + state.hash + (persisted ? "" : " Copy this hash before leaving the tab.");
    const checked = await checkDelivery(key, state, state.hash);
    done = checked.entry.outcome === "delivered";
    button.textContent = done ? "Delivered" : checked.entry.outcome === "reverted" ? original : "Check delivery";
    status.textContent = checked.message;
    renderRecovery();
  } catch (error) {
    delete button.dataset.reviewed;
    if (submitted && error?.code === 4001 && !records.get(key)?.hash) {
      try { clear(key); submitted = false; } catch { /* Keep the record until the tab can clear it. */ }
    }
    states.delete(button);
    const saved = records.get(key);
    button.textContent = !submitted ? original : saved?.hash ? "Check delivery" : "Check wallet";
    status.textContent = (error?.message || "Checkout is unavailable.") +
      (submitted ? (saved?.hash ? " Transaction " + saved.hash : " Check wallet activity.") : " You can open the listing on OpenSea.");
    renderRecovery();
  } finally {
    busy = false;
    button.disabled = done;
  }
});
`;
