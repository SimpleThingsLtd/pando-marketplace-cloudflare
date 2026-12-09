import { walletFormContext } from "./page-context.js";
import { shownCurrency } from "./chains.js";
import { onSiteChain, siteChain } from "./chains.js";
const { discardSent, followSent, loadSent, pageStorage, sendTracked, sentMarkup, trackSentHash } = /** @type {typeof import("./sent.js")} */
  (await import(`./sent.js${new URL(import.meta.url).search}`));
import { walletProvider } from "./wallet-provider.js";
const { formatEth, parseEth, withDomainType } = await import(`./listing.js${new URL(import.meta.url).search}`);
const { pandoCopy, esc } = await import(`./render.js${new URL(import.meta.url).search}`);

const { BULK_LISTING_SECONDS, checkBulkApproval, checkBulkReview, checkBulkTree, CONDUIT, marketWarning } = await import(`./listing-review.js${new URL(import.meta.url).search}`);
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
  let prepared, buildWindow, input, submission, results;
  let busy = false, priceAccepted = false, formVersion = 0;
  const priceWarning = line => marketWarning(line, "ask", value => formatEth(value) + " " + shownCurrency("ETH"));
  const needsConfirmation = () => !priceAccepted && prepared?.listings.some(priceWarning);
  const selectedListings = () => rows.filter(row => !row.hidden && row.querySelector("input").checked).map(row => ({
    collection: row.dataset.collection, tokenId: row.dataset.token, priceWei: parseEth(row.querySelector("[inputmode]").value),
    durationSeconds: BULK_LISTING_SECONDS,
  }));

  function render() {
    for (const control of form.elements) control.disabled = busy || Boolean(submission);
    for (const button of host.querySelectorAll(":scope > button")) button.disabled = busy || Boolean(submission);
    const breakdown = prepared?.listings.map(line => {
      const price = formatEth(line.priceWei);
      const feeTo = line.feeRecipient && line.feeWei !== "0" ? ` to ${esc(line.feeRecipient)}` : "";
      const royalty = line.royaltyRecipient ? ` · creator ${formatEth(line.royaltyWei)} ${shownCurrency("ETH")} to ${esc(line.royaltyRecipient)}` : "";
      const name = rows.find(row => row.dataset.collection === line.collection && row.dataset.token === line.tokenId)?.querySelector("label")?.textContent.trim();
      return `<li>${esc(name)} · ${price} ${shownCurrency("ETH")} · seller ${formatEth(line.sellerWei)} ${shownCurrency("ETH")} · ${pandoCopy("Hub fee")} ${formatEth(line.feeWei)} ETH${feeTo}${royalty} · expires ${esc(new Date(line.expiration * 1000).toUTCString())} ${esc(priceWarning(line))}</li>`;
    }).join("");
    const next = results ? `<ul>${results.map(result => {
      const row = rows.find(item => item.dataset.collection === result.collection && item.dataset.token === result.tokenId);
      const name = row?.querySelector("label")?.textContent.trim() ?? `#${result.tokenId}`;
      return `<li>${esc(name)} · ${result.ok ? "Listed" : esc(result.reason)}</li>`;
    }).join("")}</ul>`
      : submission ? '<button type="button" class="btn" data-bulk-action="submit">Retry publishing signed listings</button>'
      : flow.sent ? sentMarkup(flow.sent, "bulk")
      : needsConfirmation() ? '<button type="button" class="btn" data-bulk-action="confirm-price">Keep the flagged listing prices</button>'
      : prepared?.approvals.length ? `<p>OpenSea's conduit ${CONDUIT} can transfer NFTs in each approved collection for unexpired orders you signed here or on OpenSea.</p>` +
        prepared.approvals.map((approval, index) => `<button type="button" class="btn" data-bulk-action="approve" data-index="${index}">Approve ${esc(rows.find(row => row.dataset.collection === approval.to)?.dataset.name ?? approval.to)} in wallet</button>`).join("")
      : prepared?.typedData ? '<button type="button" class="btn primary" data-bulk-action="sign">Sign listings in wallet</button>' : "";
    review.innerHTML = (breakdown && !results ? `<ul>${breakdown}</ul>` : "") + next;
    for (const button of review.querySelectorAll("button")) button.disabled = busy;
    status.textContent = pandoCopy(flow.notice);
  }

  async function checkWallet(wallet) {
    if (wallet.account !== owner) throw new Error("Connect the wallet shown on this page.");
    const [accounts, chain] = await Promise.all([wallet.request({ method: "eth_accounts" }), wallet.request({ method: "eth_chainId" })]);
    if (accounts?.[0]?.toLowerCase() !== owner) throw new Error("Connect the wallet shown on this page.");
    await onSiteChain(wallet, chain);
  }

  function checkCollections(plan) {
    for (const line of plan.listings) {
      const context = walletFormContext(host.ownerDocument, `/v1/collections/${siteChain()}/${line.collection}`);
      if (!context) throw new Error("This collection does not belong to this portfolio page.");
      const { feeBps, feeRecipient } = context.feePolicy;
      const fee = BigInt(line.priceWei) * BigInt(feeBps) / 10000n;
      if (fee !== BigInt(line.feeWei) || (fee > 0n && line.feeRecipient?.toLowerCase() !== feeRecipient.toLowerCase())) {
        throw new Error("The fee in this listing differs from the marketplace fee shown on the page.");
      }
    }
  }

  async function build() {
    const version = formVersion;
    prepared = undefined;
    const requestedAt = Math.floor(Date.now() / 1000);
    const next = await post("/v1/listings/bulk/build", input);
    const receivedAt = Math.floor(Date.now() / 1000);
    if (version !== formVersion || JSON.stringify(selectedListings()) !== JSON.stringify(input.listings))
      throw new Error("The selection or prices changed. Review the current listings again.");
    // Nothing the server returns is shown or signed until it matches the selection.
    buildWindow = { requestedAt, receivedAt };
    if (next.typedData) checkBulkTree(next, input, owner, receivedAt, buildWindow);
    else checkBulkReview(next, input, receivedAt, buildWindow);
    checkCollections(next);
    for (const approval of next.approvals ?? []) checkBulkApproval(approval, input);
    prepared = next;
    priceAccepted = false;
    flow.notice = prepared.approvals.length
      ? "Each collection approval costs gas."
      : "Review every NFT and amount. Sign this group of listings only on the marketplace where you selected them.";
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
    formVersion++;
    prepared = undefined;
    results = undefined;
    render();
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    void run(async () => {
      prepared = undefined;
      results = undefined;
      const listings = selectedListings();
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
      if (action === "confirm-price") { priceAccepted = true; return; }
      if (action === "submit") return publish();
      if (action === "discard") return discardSent(flow);
      const wallet = provider.pin();
      await checkWallet(wallet);
      if (["approve", "sign"].includes(action)) {
        if (!prepared || needsConfirmation() || JSON.stringify(selectedListings()) !== JSON.stringify(input.listings))
          throw new Error("Review the current selection and prices before opening your wallet.");
        checkCollections(prepared);
      }
      if (action === "approve") {
        const tx = prepared?.approvals[Number(button.dataset.index)];
        if (!tx || flow.sent) return;
        checkBulkReview(prepared, input, Math.floor(Date.now() / 1000), buildWindow);
        checkBulkApproval(tx, input);
        const { outcome } = await sendTracked(flow, wallet, { from: owner, kind: "approval", what: "collection approval", tx: { ...tx, value: "0x0" } });
        if (outcome === "confirmed") await build();
      } else if (action === "sign" && prepared?.typedData && !flow.sent) {
        checkBulkTree(prepared, input, owner, Math.floor(Date.now() / 1000), buildWindow);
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
