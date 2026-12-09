// Bundled for both hosts. Only click handlers may connect, sign, or send.
import { buildNativeListing, checkNativeListing, EIP712_ORDER_TYPES, orderHash, verifyOrderSignature, type OrderComponentsJson } from "../../packages/shared/src/seaport.ts";
import { compromisedIn } from "../../packages/shared/src/compromised.ts";
import { decodeFunctionResult, encodeFunctionData, formatEther, getTypesForEIP712Domain, keccak256, parseAbi, parseEther, toHex, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { approvalTx, cancelTx, exchange, fillTx, orderNamespace, splitter } from "./native-tx.ts";
import { thinkers } from "./config.ts";
import type { prepare, buy, cancel, cancelDraft, confirm, submit, NativeOrder } from "./native-orders.ts";
import type { NativePage } from "./native-view.ts";
import { checkFree, exclusive, records, remove, save, update, type DraftRecord, type Saved, type Transaction, type TxRecord } from "./native-recovery.ts";

type Provider = { request: (args: { method: string; params?: unknown[] }) => Promise<any>; on?: (event: string, fn: () => void) => void };
type Session = { provider: Provider; account: Address; epoch: number };
const el = (id: string) => document.getElementById("ink-" + id)!;
const section = document.getElementById("native")!;
const makerRows = el("maker-rows");
const listButton = el("list");
const confirmButton = el("confirm") as HTMLButtonElement;
const priceAck = el("price-ack") as HTMLInputElement | null;
const listingChanged = "Listing details changed. Review again.";
const input = (id: string) => (el(id) as HTMLInputElement).value.trim();
const status = (message: string) => { el("status").textContent = message; };
let session: Session | undefined;
let epoch = 0;
let listingRevision = 0;
const observed = new WeakSet<Provider>();
let review: (() => Promise<void>) | undefined;
let reviewTimer: ReturnType<typeof setTimeout> | undefined;
let busy = false;
const injected = () => (window as Window & { ethereum?: Provider }).ethereum;
function insist(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
function dismiss() { clearTimeout(reviewTimer); review = undefined; el("review").hidden = true; }
function reset() {
  epoch++;
  session = undefined;
  dismiss();
  el("account").textContent = "";
  makerRows.replaceChildren();
  el("maker-pages").replaceChildren();
  el("maker-status").textContent = "";
  for (const button of section.querySelectorAll<HTMLElement>('[data-action="cancel"]')) button.hidden = true;
  status("Reconnect on Ink to review a wallet action.");
}
async function check(s: Session) {
  const [accounts, chain] = await Promise.all([s.provider.request({ method: "eth_accounts" }), s.provider.request({ method: "eth_chainId" })]);
  insist(s === session && s.epoch === epoch && s.provider === injected() && chain === "0xdef1" && accounts[0]?.toLowerCase() === s.account,
    "Account or chain changed. Reconnect and review again.");
}
type Actions = { prepare: typeof prepare; buy: typeof buy; cancel: typeof cancel; "cancel-draft": typeof cancelDraft; receipt: typeof confirm; submit: typeof submit };
type Reply<A extends keyof Actions> = Awaited<ReturnType<Actions[A]>> & { validUntil: number; block: string };
async function api<A extends keyof Actions>(action: A, body: unknown): Promise<Reply<A>> {
  const response = await fetch("/api/ink/native/" + action, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json() as { error?: string };
  insist(response.ok, data.error || "Ink request failed.");
  insist(!compromisedIn(JSON.stringify(data)).length, "A contract in this response is blocked.");
  return data as Reply<A>;
}
function click(element: HTMLElement, action: () => Promise<void>) {
  element.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    try { await action(); } catch (error) { dismiss(); status(error instanceof Error ? error.message : "Wallet action failed."); }
    finally { busy = false; renderRecovery(); }
  });
}
function show(label: string, detail: string, s: Session, expiry: number, action: () => Promise<void>, priceWarning = false) {
  insist(s === session && Date.now() < expiry, "Review expired. Request a fresh review.");
  el("detail").textContent = detail;
  confirmButton.textContent = label;
  confirmButton.disabled = priceWarning;
  if (priceAck) {
    priceAck.checked = false;
    el("price-warning").hidden = !priceWarning;
  }
  el("review").hidden = false;
  clearTimeout(reviewTimer);
  reviewTimer = setTimeout(() => { dismiss(); status("Review expired. Request a fresh review."); }, expiry - Date.now());
  review = async () => {
    insist(!priceWarning || priceAck?.checked, "Acknowledge the listing price before continuing.");
    dismiss();
    await check(s);
    insist(Date.now() < expiry, "Review expired. Request a fresh review.");
    await action();
  };
}
function connected() { insist(session, "Connect your Ink wallet first."); return session; }
function checkedTx(server: Transaction, expected: Transaction) {
  insist((server.chainId === undefined || Number(server.chainId) === thinkers.chainId) &&
    server.from.toLowerCase() === expected.from && server.to.toLowerCase() === expected.to.toLowerCase() &&
    server.data.toLowerCase() === expected.data.toLowerCase() && BigInt(server.value) === BigInt(expected.value), "Transaction differs from the reviewed order.");
}
const hashPattern = /^0x[0-9a-f]{64}$/i;
function normalizedHash(value: unknown) {
  return typeof value === "string" && hashPattern.test(value) && value.toLowerCase() !== zeroHash ? value.toLowerCase() as Hex : undefined;
}
function rejected(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === 4001;
}
function requireSaved(saved: Saved) {
  insist(saved.storage.getItem(saved.key) === JSON.stringify(saved.record), "The saved action changed. Review it again.");
}

async function receiptCheck(saved: Saved, held: TxRecord, txHash: Hex) {
  requireSaved(saved);
  const { kind, tokenId, account, orderHash, order, signature, transaction, block } = held;
  if (transaction) insist(transaction.chainId === "0xdef1" && transaction.from === account, "Saved wallet account or chain differs.");
  else insist(txHash === held.txHash, "Use the original transaction hash for this older saved action.");
  const proof = await api("receipt", { kind, tokenId, account, orderHash, txHash,
    reviewed: transaction && { block, chainId: Number(transaction.chainId), to: transaction.to, valueWei: BigInt(transaction.value).toString(), dataHash: keccak256(transaction.data) },
    signed: kind === "buy" && order ? { order, signature } : undefined, order: kind === "cancel" ? order : undefined,
    legacyRecovery: transaction ? undefined : true });
  insist(proof.txHash === txHash, "Receipt check returned a different transaction hash.");
  if (proof.outcome === "pending") {
    if (!held.txHash) update(saved, { ...held, txHash });
    status("Waiting for a canonical Ink receipt. Check again using the saved action. " + txHash);
    return;
  }
  insist((proof.outcome === "reverted" && proof.confirmed === false) || (proof.confirmed === true && proof.outcome === "confirmed"),
    "The receipt did not confirm the saved action.");
  if (kind === "cancel" && proof.confirmed) {
    for (const draft of records()) if (draft.record.kind === "draft" && draft.record.account === account &&
      draft.record.orderHash === orderHash) remove(draft);
  }
  remove(saved);
  const message = proof.outcome === "reverted" ? "Transaction reverted on Ink. Review again to retry." :
    kind === "approval" ? "Approval mined. Review the listing again to sign." :
    kind === "buy" ? "Purchase and delivery confirmed on Ink." : "Cancellation confirmed on Ink.";
  status(message + " " + txHash);
}

async function send(s: Session, held: TxRecord & { transaction: Transaction; block: string }, expiry: number, checkListing?: () => void) {
  await exclusive(held, async () => {
    await check(s);
    checkListing?.();
    insist(Date.now() < expiry && /^\d+$/.test(held.block), "Review expired. Request a fresh review.");
    const transaction = { ...held.transaction, chainId: "0xdef1" as const };
    const pending = { ...held, transaction };
    const saved = save(pending);
    let answer;
    try { answer = await s.provider.request({ method: "eth_sendTransaction", params: [transaction] }); }
    catch (error) {
      const cause = error as { transactionHash?: unknown; receipt?: { transactionHash?: unknown }; data?: { txHash?: unknown; transactionHash?: unknown } } | null;
      answer = cause?.transactionHash ?? cause?.receipt?.transactionHash ?? cause?.data?.txHash ?? cause?.data?.transactionHash;
      if (!normalizedHash(answer) && rejected(error)) { remove(saved); throw new Error("Wallet request rejected."); }
    }
    const txHash = normalizedHash(answer);
    insist(txHash, "Wallet outcome unknown. Check wallet activity and enter the transaction hash in the saved action.");
    const submitted = { ...pending, txHash };
    try { update(saved, submitted); }
    catch { throw new Error("Save this transaction hash and check it in the saved action. " + txHash); }
    await receiptCheck(saved, submitted, txHash);
  });
}

async function publish(s: Session, saved: Saved, draft: DraftRecord) {
  requireSaved(saved);
  checkFree(draft, "cancel");
  await check(s);
  insist(draft.account === s.account && draft.signature && orderHash(draft.order) === draft.orderHash &&
    await verifyOrderSignature(thinkers.chainId, draft.order, draft.signature), "This saved signature differs from the listing.");
  const result = await api("submit", { ...draft.intent, orderHash: draft.orderHash, signature: draft.signature });
  insist(result.orderHash === draft.orderHash && typeof result.added === "boolean", "Admission did not confirm this listing.");
  remove(saved);
  status("Listing recorded. " + draft.orderHash + " Reload to see the latest listings.");
}

async function reviewDraftCancel(saved: Saved, draft: DraftRecord) {
  dismiss();
  requireSaved(saved);
  const s = connected();
  insist(s.account === draft.account && draft.order.offerer === s.account && orderHash(draft.order) === draft.orderHash &&
    draft.order.offer[0]?.token === thinkers.address && draft.order.offer[0].identifierOrCriteria === draft.tokenId,
    "Connect the saved listing’s maker on Ink.");
  checkFree(draft, "cancel");
  const req = { account: s.account, tokenId: draft.tokenId, orderHash: draft.orderHash, order: draft.order, draftNonce: draft.intent.draftNonce };
  const tx = cancelTx(draft.order);
  const simulate = async () => {
    requireSaved(saved);
    const plan = await api("cancel-draft", req);
    insist(plan.orderHash === draft.orderHash, "Unexpected cancellation order.");
    checkedTx(plan.transaction, tx);
    return plan;
  };
  const plan = await simulate();
  show("Cancel in wallet", `Cancel saved listing for THINKERS_ #${draft.tokenId} on Ink. Order ${draft.orderHash}. Your wallet pays gas.`,
    s, plan.validUntil, async () => {
      const fresh = await simulate();
      await send(s, { ...req, kind: "cancel", transaction: tx, block: fresh.block }, fresh.validUntil);
    });
}

let recovery: HTMLElement | undefined;
function renderRecovery() {
  let actions;
  try { actions = records(); }
  catch { status("Browser storage is unavailable or unreadable. Restore it to use Ink wallet actions."); return; }
  recovery?.remove();
  recovery = undefined;
  if (!actions.length) return;
  recovery = document.createElement("section");
  recovery.setAttribute("aria-label", "Saved Ink wallet actions");
  const title = document.createElement("h3");
  title.textContent = "Saved Ink wallet actions";
  recovery.appendChild(title);
  for (const saved of actions) {
    const held = saved.record;
    const group = document.createElement("div");
    const label = document.createElement("p");
    label.textContent = `${held.kind === "draft" ? "Listing draft" : held.kind} · THINKERS_ #${held.tokenId} · ${held.account}` +
      (held.orderHash ? " · Order " + held.orderHash : "");
    group.appendChild(label);
    const button = (name: string, fn: () => Promise<void>) => {
      const b = document.createElement("button");
      b.type = "button"; b.textContent = name; click(b, fn); group.appendChild(b);
    };
    if (held.kind === "draft") {
      if (held.signature && listButton) button("Retry publication", () => exclusive(held, () => publish(connected(), saved, held)));
      button("Review cancellation", () => reviewDraftCancel(saved, held));
    } else {
      const label = document.createElement("label");
      label.textContent = "Ink transaction hash ";
      const field = document.createElement("input");
      field.value = held.txHash ?? ""; field.maxLength = 66; field.readOnly = !held.transaction;
      label.appendChild(field); group.appendChild(label);
      button("Check receipt", () => exclusive(held, async () => {
        const hash = normalizedHash(field.value.trim());
        insist(hash, "Enter the Ink transaction hash from wallet activity.");
        await receiptCheck(saved, held, hash);
      }));
    }
    button(held.kind === "draft" ? "Forget local draft" : "Discard dropped action", () => exclusive(held, async () => {
      requireSaved(saved);
      const warning = held.kind === "draft" ? "Forget this draft? A signed listing can still fill until expiry or on-chain cancellation." :
        "Discard this local hold? Check wallet activity first. A pending transaction can still be mined.";
      if (window.confirm(warning)) { dismiss(); remove(saved); status("Local recovery record discarded."); }
    }));
    recovery.appendChild(group);
  }
  const anchor = el("status");
  anchor.parentNode!.insertBefore(recovery, anchor.nextSibling);
}
window.addEventListener("storage", event => {
  if (!event.key || event.key.startsWith("thinkers/57073/")) { dismiss(); renderRecovery(); }
});
renderRecovery();

async function loadMaker(s: Session, after?: string) {
  const query = new URLSearchParams({ maker: s.account });
  if (after) query.set("after", after);
  const response = await fetch("/api/ink/native?" + query, { cache: "no-store" });
  insist(response.ok, "Couldn’t read your listings. Retry.");
  const page = await response.json() as NativePage;
  if (s !== session) return;
  for (const row of page.rows) {
    if (row.maker !== s.account) continue;
    const item = document.createElement("li");
    Object.assign(item.dataset, { hash: row.orderHash, id: row.tokenId, maker: row.maker });
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.action = "cancel";
    button.textContent = "Review cancel";
    bindOrderAction(button);
    const state = row.state === "active" ? "Active" : row.state === "suspended" ? "Suspended" : "Status unverified";
    const hash = document.createElement("code");
    hash.textContent = row.orderHash;
    item.append(`#${row.tokenId} · ${formatEther(BigInt(row.priceWei))} ETH · ${state} · `, hash, " ", button);
    makerRows.append(item);
  }
  const pages = el("maker-pages");
  pages.replaceChildren();
  if (page.next) {
    const more = document.createElement("button");
    more.type = "button";
    more.textContent = "Load more of your listings";
    click(more, () => loadMaker(s, page.next!));
    pages.append(more);
  }
  el("maker-status").textContent = page.status === "partial" ? "Some listing states could not be read."
    : !page.next && !makerRows.children.length ? "No open listings found." : "";
}

click(el("connect"), async () => {
  reset();
  const provider = injected();
  insist(provider, "Open the marketplace with your wallet.");
  const version = epoch;
  const accounts = await provider.request({ method: "eth_requestAccounts" });
  const account = accounts?.[0]?.toLowerCase();
  insist(/^0x[0-9a-f]{40}$/.test(account) && await provider.request({ method: "eth_chainId" }) === "0xdef1" && version === epoch, "Switch the wallet to Ink mainnet and reconnect.");
  const s = session = { provider, account, epoch };
  await check(s);
  if (!observed.has(provider)) {
    observed.add(provider);
    const changed = () => { if (session?.provider === provider) reset(); };
    provider.on?.("accountsChanged", changed);
    provider.on?.("chainChanged", changed);
    provider.on?.("disconnect", changed);
  }
  el("account").textContent = account;
  for (const row of section.querySelectorAll<HTMLElement>("[data-maker]")) {
    row.querySelector<HTMLElement>('[data-action="cancel"]')!.hidden = row.dataset.maker !== account;
  }
  status("");
  el("maker-status").textContent = "Loading your listings…";
  void loadMaker(s).catch(() => {
    if (s === session) el("maker-status").textContent = "Couldn’t read your listings. Reconnect to retry.";
  });
});

const royaltyAbi = parseAbi(["function royaltyInfo(uint256,uint256) view returns(address,uint256)"]);
async function royalty(s: Session, tokenId: string, price: bigint) {
  const data = encodeFunctionData({ abi: royaltyAbi, functionName: "royaltyInfo", args: [BigInt(tokenId), price] });
  await check(s);
  const answer = await s.provider.request({ method: "eth_call", params: [{ to: thinkers.address, data }, "latest"] });
  const [recipient, amountWei] = decodeFunctionResult({ abi: royaltyAbi, functionName: "royaltyInfo", data: answer });
  insist(amountWei * 10n <= price, "The creator royalty exceeds 10% at this price.");
  insist(recipient.toLowerCase() === splitter, "The royalty recipient changed.");
  return { recipient: splitter, amountWei };
}
function payouts(order: OrderComponentsJson, feeBps: number, recipient: string, creator: { recipient: string; amountWei: bigint }) {
  const check = checkNativeListing(order, { collection: thinkers.address, feeBps: BigInt(feeBps), feeRecipient: recipient,
    royalty: creator, nowSeconds: Math.floor(Date.now()/1000) });
  insist(check.ok, "Signed payouts differ from the reviewed terms.");
  return `Seller ${formatEther(check.sellerWei)} ETH to ${order.offerer}. Operator fee ${formatEther(check.feeWei)} ETH${check.feeWei ? " to " + recipient : ""}. Creator royalty ${formatEther(check.royaltyWei)} ETH to ${splitter}.`;
}
function lowestFixedAsk() {
  const raw = document.getElementById("inventory")?.dataset.fixedEthAsks ?? "[]";
  const now = Date.now();
  let lowest: { wei: bigint; until: number } | undefined;
  for (const [price, until] of JSON.parse(raw) as [string, number][]) {
    if (until <= now) continue;
    const wei = BigInt(price);
    if (wei <= 0n) continue;
    if (!lowest || wei < lowest.wei || (wei === lowest.wei && until > lowest.until)) {
      lowest = { wei, until };
    }
  }
  return lowest;
}
if (listButton) click(listButton, async () => {
  dismiss();
  const s = connected();
  const revision = listingRevision;
  const tokenId = input("token"), price = input("price"), duration = input("days");
  const days = Number(duration);
  const checkListing = () => insist(revision === listingRevision && tokenId === input("token") &&
    price === input("price") && duration === input("days"), listingChanged);
  insist(/^(0|[1-9]\d{0,77})$/.test(tokenId) && /^\d+(\.\d{1,18})?$/.test(price) && parseEther(price) > 0n, "Enter a token ID and a positive ETH price with at most 18 decimals.");
  const priceWei = parseEther(price);
  checkFree({ account: s.account, tokenId }, "draft");
  const req = { maker: s.account, tokenId, priceWei: String(priceWei), days };
  const plan = await api("prepare", req);
  checkListing();
  const feeBps = Number(section.dataset.feeBps), feeRecipient = section.dataset.feeRecipient || zeroAddress;
  const creator = await royalty(s, tokenId, priceWei);
  checkListing();
  const order: OrderComponentsJson = plan.typedData.message;
  const start = plan.intent.start;
  insist(Number.isSafeInteger(start) && Math.abs(Date.now()/1000 - start) < 90 && [1,7,30].includes(days), "Unexpected listing period.");
  // Build the exact typed data locally; server-provided EIP-712 fields never reach the signer.
  const typed = buildNativeListing({ chainId: 57073, token: thinkers.address, offerer: s.account, tokenId, priceWei,
    feeBps: BigInt(feeBps), feeRecipient, royalty: creator, counter: BigInt(order.counter), salt: BigInt(plan.intent.salt),
    startTime: start, endTime: start + days * 86400, conduitKey: zeroHash });
  insist(toHex(BigInt(typed.message.salt), { size: 32 }).startsWith(orderNamespace(location.origin, plan.intent.draftNonce)) &&
    orderHash(typed.message) === plan.orderHash && orderHash(order) === plan.orderHash, "Ink order differs from your selected NFT or price.");
  const reference = lowestFixedAsk();
  const comparison = reference ? `The lowest fresh fixed ETH ask on the loaded pages is ${formatEther(reference.wei)} ETH.` :
    "No fresh fixed ETH ask is available on the loaded pages.";
  const priceWarning = Boolean(reference && priceWei * 100n < reference.wei * 80n);
  const expiry = Math.min(plan.validUntil, reference?.until ?? Infinity);
  const summary = `List THINKERS_ #${tokenId} on Ink at ${price} ETH for ${days} days. ${comparison} ` + payouts(typed.message, feeBps, feeRecipient, creator);
  if (plan.approval) {
    const tx = approvalTx(s.account, tokenId);
    checkedTx(plan.approval, tx);
    show("Approve one NFT", summary + ` Approve Seaport ${exchange} to transfer #${tokenId}. The approval can also fill existing orders signed for this NFT. This replaces its current token approval (${plan.previousApproval}) and costs gas.`, s, expiry, async () => {
      await send(s, { kind: "approval", account: s.account, tokenId, transaction: tx, block: plan.block }, expiry, checkListing);
    }, priceWarning);
  } else {
    show("Sign listing", summary + " Anyone may fill this order until expiry or on-chain cancellation.", s, expiry, async () => {
      const types = { ...EIP712_ORDER_TYPES, EIP712Domain: getTypesForEIP712Domain({ domain: typed.domain }) };
      const draft: DraftRecord = { kind: "draft", account: s.account, tokenId, orderHash: plan.orderHash, order: typed.message,
        intent: { ...req, days: days as 1 | 7 | 30, start, salt: typed.message.salt, draftNonce: plan.intent.draftNonce } };
      await exclusive(draft, async () => {
        await check(s);
        checkListing();
        insist(Date.now() < expiry, "Review expired. Request a fresh review.");
        const saved = save(draft);
        let signature;
        try { signature = await s.provider.request({ method: "eth_signTypedData_v4", params: [s.account, JSON.stringify({ ...typed, types })] }); }
        catch (error) {
          if (rejected(error)) { remove(saved); throw new Error("Signature rejected."); }
          throw new Error("Signature outcome unknown. Recover the saved order to review cancellation.");
        }
        insist(typeof signature === "string" && /^0x[0-9a-f]{130}$/i.test(signature), "Invalid signature. The exact draft is saved for cancellation.");
        const signed = { ...draft, signature: signature as Hex };
        update(saved, signed);
        await publish(s, saved, signed);
      });
    }, priceWarning);
  }
});

function bindOrderAction(button: HTMLElement) {
  click(button, async () => {
    dismiss();
    const s = connected(), row = button.closest<HTMLElement>("[data-hash]")!.dataset;
    const kind = button.dataset.action === "buy" ? "buy" : "cancel";
    const reviewUntil = kind === "buy" ? Number(button.dataset.reviewUntil) : Infinity;
    insist(Date.now() < reviewUntil, "This ask has expired or needs a fresh read. Refresh these pages.");
    const req = { account: s.account, tokenId: row.id!, orderHash: row.hash! };
    checkFree(req, kind);
    const body = kind === "buy" ? { ...req, maxValueWei: row.price! } : req;
    const plan = await api(kind, body);
    const listing: Omit<NativeOrder, "signature"> & { signature?: Hex } = plan.listing;
    const { order: o, signature } = listing;
    // A cancellation needs the order components. Only a fill needs the signature.
    const verified = signature ? await verifyOrderSignature(57073, o, signature) : kind === "cancel";
    insist(orderHash(o) === row.hash && o.offerer === row.maker && o.offer.length === 1 && o.offer[0]?.token === thinkers.address &&
      o.offer[0].identifierOrCriteria === row.id && o.zoneHash === zeroHash && o.conduitKey === zeroHash &&
      verified, "Incorrect Ink listing identity or signature.");
    const tx = kind === "buy" ? fillTx(o, signature!, s.account) : cancelTx(o);
    checkedTx(plan.transaction, tx);
    let detail = `Cancel your listing for THINKERS_ #${row.id} on Ink. Order ${row.hash}. Your wallet pays gas.`;
    if (kind === "buy") {
      const value = BigInt(tx.value);
      insist(value === BigInt(row.price!) && s.account !== o.offerer, "Price or buyer changed.");
      const split = payouts(o, listing.fee.feeBps, listing.fee.feeRecipient || zeroAddress, await royalty(s, row.id!, value));
      detail = `Buy THINKERS_ #${row.id} on Ink for ${formatEther(value)} ETH. ${split} Estimated execution gas ${"gas" in plan ? plan.gas : ""} units. The wallet also charges Ink’s L1 data fee.`;
    } else insist(o.offerer === s.account, "Only the maker may cancel.");
    show(kind === "buy" ? "Buy in wallet" : "Cancel in wallet", detail, s, Math.min(plan.validUntil, reviewUntil), async () => {
      const fresh = await api(kind, body);
      checkedTx(fresh.transaction, tx);
      await send(s, { ...req, kind, transaction: tx, block: fresh.block, order: o,
        signature: kind === "buy" ? signature : undefined }, Math.min(fresh.validUntil, reviewUntil));
    });
  });
}
for (const button of section.querySelectorAll<HTMLElement>("[data-action]")) bindOrderAction(button);
click(confirmButton, async () => { if (review) await review(); });
priceAck?.addEventListener("change", () => { confirmButton.disabled = !priceAck.checked; });
for (const field of ["token", "price", "days"]) el(field)?.addEventListener("input", () => {
  listingRevision++;
  if (review) status(listingChanged);
  dismiss();
});
el("close").addEventListener("click", dismiss);
