import { shownCurrency } from "./chains.js";
import { onSiteChain, siteChain } from "./chains.js";
import { discardSent, followSent, loadSent, pageStorage, sendTracked, sentMarkup, trackSentHash } from "./sent.js";
import { walletProvider } from "./wallet-provider.js";
const { formatEth, parseEth, withDomainType } = await import(`./listing.js${new URL(import.meta.url).search}`);
const { pandoCopy, esc } = await import(`./render.js${new URL(import.meta.url).search}`);

const { checkBulkApproval, checkBulkReview, checkBulkTree } = await import(`./listing-review.js${new URL(import.meta.url).search}`);
export { checkBulkApproval, checkBulkReview, checkBulkTree };

async function postJson(path, body) {
  const response = await fetch(path, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(body), cache: "no-store",
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message ?? "The request failed.");
  return data;
}

export function mountBulkListings(host, { win = window, post = postJson, suggestPrice } = {}) {
  const { owner } = host.dataset;
  const form = host.querySelector("form");
  const review = host.querySelector("[data-bulk-review]");
  const status = host.querySelector("[data-bulk-status]");
  const rows = [...form.querySelectorAll("[data-bulk-row]")];
  const provider = walletProvider(win);
  const storage = (() => { try { return win.sessionStorage ?? pageStorage; } catch { return pageStorage; } })();
  const flow = { provider, storage, sentKey: `bulk-listings:${owner}`, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), changed: render };
  flow.sent = loadSent(flow);
  let prepared, input, submission, results;
  let busy = false;

  function render() {
    for (const control of form.elements) control.disabled = busy || Boolean(submission);
    for (const button of host.querySelectorAll(":scope > button")) button.disabled = busy || Boolean(submission);
    const breakdown = prepared?.listings.map(line => {
      const price = formatEth(line.priceWei);
      const feeTo = line.feeRecipient && line.feeWei !== "0" ? ` to ${esc(line.feeRecipient)}` : "";
      const royalty = line.royaltyRecipient ? ` · creator ${formatEth(line.royaltyWei)} ${shownCurrency("ETH")} to ${esc(line.royaltyRecipient)}` : "";
      const name = rows.find(row => row.dataset.collection === line.collection && row.dataset.token === line.tokenId)?.querySelector("label")?.textContent.trim();
      return `<li>${esc(name)} · ${price} ${shownCurrency("ETH")} · seller ${formatEth(line.sellerWei)} ${shownCurrency("ETH")} · ${pandoCopy("Hub fee")} ${formatEth(line.feeWei)} ETH${feeTo}${royalty} · expires ${esc(new Date(line.expiration * 1000).toUTCString())}</li>`;
    }).join("");
    const next = results ? `<ul>${results.map(result => {
      const row = rows.find(item => item.dataset.collection === result.collection && item.dataset.token === result.tokenId);
      const name = row?.querySelector("label")?.textContent.trim() ?? `#${result.tokenId}`;
      return `<li>${esc(name)} · ${result.ok ? "Listed" : esc(result.reason)}</li>`;
    }).join("")}</ul>`
      : submission ? '<button type="button" class="btn" data-bulk-action="submit">Retry publishing signed listings</button>'
      : flow.sent ? sentMarkup(flow.sent, "bulk")
      : prepared?.approvals.length ? prepared.approvals.map((approval, index) =>
        `<button type="button" class="btn" data-bulk-action="approve" data-index="${index}">Approve ${esc(rows.find(row => row.dataset.collection === approval.to)?.dataset.name ?? approval.to)} in wallet</button>`).join("")
      : prepared?.typedData ? '<button type="button" class="btn primary" data-bulk-action="sign">Sign listings in wallet</button>' : "";
    review.innerHTML = (breakdown && !results ? `<ul>${breakdown}</ul>` : "") + next;
    for (const button of review.querySelectorAll("button")) button.disabled = busy;
    status.textContent = pandoCopy(flow.notice);
  }

  async function checkWallet(wallet) {
    const [accounts, chain] = await Promise.all([wallet.request({ method: "eth_accounts" }), wallet.request({ method: "eth_chainId" })]);
    if (accounts?.[0]?.toLowerCase() !== owner) throw new Error("Connect the wallet shown on this page.");
    await onSiteChain(wallet, chain);
  }

  async function build() {
    const next = await post("/v1/listings/bulk/build", input);
    // Nothing the server returns is shown or signed until it matches the selection.
    if (next.typedData) checkBulkTree(next, input, owner);
    else checkBulkReview(next, input);
    for (const approval of next.approvals ?? []) checkBulkApproval(approval, input);
    prepared = next;
    flow.notice = prepared.approvals.length
      ? "Allow OpenSea’s conduit to transfer NFTs from each collection listed below when they sell. Each approval costs gas."
      : "Review the amounts before signing.";
  }

  async function publish() {
    ({ results } = await post("/v1/listings/bulk/submit", submission));
    submission = null;
    flow.notice = "Each listing was checked separately.";
  }

  async function run(action) {
    if (busy) return;
    busy = true;
    flow.notice = "";
    render();
    try {
      await action();
    } catch (error) {
      flow.notice = error?.code === 4001 ? "Declined in your wallet." : error.message;
    } finally {
      busy = false;
      render();
    }
  }

  form.addEventListener("input", () => {
    prepared = undefined;
    results = undefined;
    render();
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    void run(async () => {
      prepared = undefined;
      results = undefined;
      const listings = rows.filter(row => !row.hidden && row.querySelector("input").checked).map(row => ({
        collection: row.dataset.collection, tokenId: row.dataset.token, priceWei: parseEth(row.querySelector("[inputmode]").value),
      }));
      if (!listings.length || listings.length > 100 || listings.some(row => !row.priceWei)) throw new Error("Choose 1 to 100 NFTs and enter a price above zero for each.");
      input = { seller: owner, listings };
      await build();
    });
  });
  host.addEventListener("click", event => {
    const button = event.target.closest("[data-bulk-action]");
    if (!button || busy) return;
    const action = button.dataset.bulkAction;
    const hash = review.querySelector("[data-bulk-hash]")?.value.trim();
    void run(async () => {
      if (action === "select" || action === "mirror") {
        form.hidden = false;
        prepared = undefined;
        results = undefined;
        const mirror = action === "mirror";
        await Promise.all(rows.map(async row => {
          row.hidden = mirror && !row.hasAttribute("data-mirrorable");
          row.querySelector("input").checked = mirror && !row.hidden;
          const price = row.querySelector("[inputmode]");
          price.value = "";
          const { collection, net, token } = row.dataset;
          if (mirror && !row.hidden && net && suggestPrice) {
            const suggestion = await suggestPrice(`/v1/collections/${siteChain()}/${collection}`, net, token);
            if (suggestion) price.value = formatEth(suggestion);
          }
        }));
        return;
      }
      if (action === "submit") return publish();
      if (action === "discard") return discardSent(flow);
      const wallet = provider.pin();
      await checkWallet(wallet);
      if (action === "approve") {
        const tx = prepared?.approvals[Number(button.dataset.index)];
        if (!tx || flow.sent) return;
        checkBulkApproval(tx, input);
        const { outcome } = await sendTracked(flow, wallet, { from: owner, kind: "approval", what: "collection approval", tx: { ...tx, value: "0x0" } });
        if (outcome === "confirmed") await build();
      } else if (action === "sign" && prepared?.typedData && !flow.sent) {
        checkBulkTree(prepared, input, owner);
        const signature = await wallet.request({ method: "eth_signTypedData_v4", params: [owner, JSON.stringify(withDomainType(prepared.typedData))] });
        if (!/^0x(?:[0-9a-fA-F]{128}|[0-9a-fA-F]{130})$/.test(signature ?? "")) throw new Error("The wallet returned an unexpected signature.");
        submission = { orders: prepared.orders, signature };
        await publish();
      } else if (action === "track" || action === "hash") {
        if (action === "hash") await trackSentHash(flow, hash, wallet);
        if (await followSent(flow, wallet) === "confirmed" && input) await build();
      }
    });
  });
  render();
}
