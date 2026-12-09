// Transactions the listing, offer, accept, sell and cancel flows send, held
// until they are known to have confirmed, failed or been replaced, or the
// visitor knowingly discards them.
//
// The rules are the cart's (checkout.js, PurchaseQueue), mirrored here
// because its pending purchase is tied to its queue. The two trackers should
// be merged later.
//   - The intent is recorded before the wallet opens. An intent with no hash
//     (the prompt was open when the page went away, or the wallet's answer was
//     lost) blocks another send until the visitor gives the hash from the
//     wallet or discards it: the cart's "uncertain" submission.
//   - A hold is keyed by what would be sent (sender, chain, target, calldata,
//     value) and checked at the moment of sending, so the same transaction is
//     one hold whichever form, sheet or page asks, and different
//     transactions never block each other.
//   - What is recorded comes from the operation's start (its pinned wallet's
//     account), never from the live connection when the hash arrives.
//   - A hold clears only on a receipt whose transaction hash is the held hash
//     and whose sender is the recorded sender, after the transaction itself
//     has been read by hash and matches (cart: observeNonce, matchesPurchase).
//   - A replacement is accepted only from the same sender with the same nonce
//     (cart: trackHash). One that does the same thing (sped up) counts as the
//     original; any other (a cancel) releases the hold as replaced.
//   - Holds live in this tab's session storage, as the cart's purchases do,
//     and in memory for the page. Like the cart, there is no guard across tabs.
//     Once a write to the storage has failed, the page's copy is what is read,
//     so a storage that can be read but not written cannot hide a hold.
//   - With the nonce unknown, a hash the visitor gives is accepted only for a
//     transaction that does the same thing and was not mined before this one
//     was started: an earlier identical transaction is not this one.

import { chainOf, siteChain } from "./chains.js";
import { pinned, WALLET_CHANGED } from "./wallet-provider.js";

const HASH = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const RPC_UINT = /^0x[0-9a-fA-F]+$/;
const KEY = "nft-hub:holds";
const RECOVERY_UNAVAILABLE = "This tab could not save the transaction for recovery. Enable session storage and try again before opening the wallet.";
/** How far the visitor's clock may run ahead of the chain's before a mined transaction counts as earlier than a hold. */
const EARLIER_SLACK_MS = 120_000;
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const short = (value) => `${value.slice(0, 10)}…${value.slice(-6)}`;
const lower = (value) => String(value ?? "").toLowerCase();
const quantity = (value) => { try { return BigInt(value ?? 0).toString(); } catch { return null; } };

/** What identifies a transaction for the hold: the same sender, chain, target, calldata and value is the same hold. */
export function holdKey({ from, chainId = 1, to, data, value }) {
  return [lower(from), String(chainId), lower(to), lower(data), quantity(value)].join("|");
}

// A copy kept in memory for each storage object, used when that storage
// cannot be read or written. A flow given no storage keeps its own.
const copies = new WeakMap();
const copyFor = (owner) => {
  if (!copies.has(owner)) copies.set(owner, new Map());
  return copies.get(owner);
};

/** For pages whose session storage is blocked: one store in memory shared by every form on the page. */
export const pageStorage = (() => {
  const items = new Map();
  return { getItem: (k) => items.get(k) ?? null, setItem: (k, v) => { items.set(k, String(v)); }, removeItem: (k) => { items.delete(k); } };
})();

// Storages whose last write failed. Their contents are then behind the
// page's copy, even though reading them still works.
const unwritable = new WeakSet();

function storedHolds(storage) {
  const stored = JSON.parse(storage.getItem(KEY) ?? "[]");
  const all = new Map();
  if (Array.isArray(stored)) for (const hold of stored) if (valid(hold)) all.set(hold.key, hold);
  return all;
}
function readAll(flow, requirePersistence = false) {
  const storage = flow.storage;
  if (storage && (!unwritable.has(storage) || requirePersistence)) {
    try {
      const all = storedHolds(storage);
      if (!unwritable.has(storage)) return all;
    } catch {
      // An unreadable store may still contain an earlier submission.
      if (requirePersistence) throw new Error(RECOVERY_UNAVAILABLE);
    }
  }
  return new Map(copyFor(storage ?? flow.holdOwner ?? flow));
}
function valid(hold) {
  return hold && typeof hold.key === "string" && ADDRESS.test(hold.from) && ADDRESS.test(hold.to) && typeof hold.data === "string"
    && (hold.hash === null || HASH.test(hold.hash)) && typeof hold.kind === "string" && typeof hold.what === "string" && typeof hold.scope === "string";
}
function writeAll(flow, all, requirePersistence = false) {
  const storage = flow.storage;
  const copy = copyFor(storage ?? flow.holdOwner ?? flow);
  copy.clear();
  for (const [key, hold] of all) copy.set(key, hold);
  try {
    const encoded = JSON.stringify([...all.values()]);
    storage?.setItem(KEY, encoded);
    if (requirePersistence && (!storage || storage === pageStorage || storage.getItem(KEY) !== encoded)) {
      throw new Error("The tab could not read back the saved hold.");
    }
    if (storage) unwritable.delete(storage);
    return Boolean(storage && storage !== pageStorage);
  } catch {
    // Blocked: the page's copy is the hold, for reads too.
    if (storage) unwritable.add(storage);
    return false;
  }
}
function save(flow, hold) {
  const all = readAll(flow);
  all.set(hold.key, hold);
  writeAll(flow, all);
}
function drop(flow, hold) {
  const all = readAll(flow);
  all.delete(hold.key);
  writeAll(flow, all);
}

/** The hold this flow shows (by its scope), if any: one it made, or one found when it tried to send. */
export function loadSent(flow) {
  if (!flow.sentKey) return null;
  for (const hold of readAll(flow).values()) if (hold.scope === flow.sentKey) return hold;
  return null;
}

/** Scopes with outstanding submissions for a family of actions. */
export function sentScopes(flow, prefix) {
  return [...new Set([...readAll(flow).values()].map((hold) => hold.scope).filter((scope) => scope.startsWith(prefix)))];
}

/**
 * Brings the flow's view of its hold up to date with what any form on the
 * page or tab has recorded since: a hash that arrived elsewhere, a hold
 * resolved elsewhere, or a hold another form made for this flow.
 * @returns the hold, or null
 */
export function refreshSent(flow) {
  const all = readAll(flow);
  if (flow.sent) flow.sent = all.get(flow.sent.key) ?? null;
  if (!flow.sent && flow.sentKey) flow.sent = loadSent(flow);
  return flow.sent;
}

// Another form in the tab can replace or discard the hold during an RPC read.
function stillHeld(flow, sent, hash) {
  if (flow.sent !== sent || sent.hash !== hash) return false;
  const stored = readAll(flow).get(sent.key);
  return stored?.hash === hash && stored.startedAt === sent.startedAt;
}

const waiting = (sent) => `Your ${sent.what} transaction was sent from ${sent.from.slice(0, 6)}…${sent.from.slice(-4)}. This page will follow it when your wallet is back on that account, on ${(sent.chainId ?? 1) === 1 ? "Ethereum" : `the ${chainOf(sent.chainId)?.name ?? `chain ${sent.chainId}`}`}.`;
/** True for an error raised before the wallet was asked (nothing was sent). */
const notAsked = (error) => error instanceof Error && (error.message === WALLET_CHANGED || /^No wallet is connected/.test(error.message));

/**
 * Sends `tx` from the account the operation started with, unless the same
 * transaction is already held, in which case the existing hold is shown.
 * @param {any} flow
 * @param {any} wallet the operation's pinned wallet
 * @param {{ from: string, kind: string, what: string, tx: { to: string, data: string, value?: string, gas?: string }, extra?: Record<string, unknown> }} send
 * @returns {Promise<{ outcome: "confirmed" | "failed" | "replaced" | "waiting" | "held", sent: any }>}
 */
export async function sendTracked(flow, wallet, { from, kind, what, tx, extra = {} }, { tries = 120, requirePersistence = false } = {}) {
  // Only the Sepolia NFTX sale needs headroom over the wallet estimate.
  // Its ceiling is two million gas. Other routes use the wallet estimate.
  let gas = {};
  if (tx.gas !== undefined) {
    if (kind !== "sale" || siteChain() !== 11155111 || !/^0x[0-9a-f]{1,6}$/i.test(tx.gas) || BigInt(tx.gas) < 21000n || BigInt(tx.gas) > 2000000n)
      throw new Error("The requested gas limit is outside the sale's reviewed range.");
    gas = { gas: tx.gas };
  }
  const value = tx.value ?? "0x0";
  const chainId = siteChain();
  const key = holdKey({ from, chainId, to: tx.to, data: tx.data, value });
  // Checked now, at the moment of sending, against every form on the page and this tab.
  const all = readAll(flow, requirePersistence);
  const existing = all.get(key);
  if (existing) {
    flow.sent = existing;
    flow.notice = "This transaction was already sent, or its wallet request is still open. It is followed here rather than sent again.";
    flow.changed();
    return { outcome: "held", sent: existing };
  }
  const hold = { key, scope: flow.sentKey ?? "", from: lower(from), chainId, to: lower(tx.to), data: lower(tx.data), value: quantity(value), kind, what, hash: null, startedAt: Date.now(), ...extra };
  // The intent, before the wallet opens.
  all.set(key, hold);
  const persisted = writeAll(flow, all, requirePersistence);
  if (requirePersistence && !persisted) {
    drop(flow, hold);
    flow.sent = null;
    flow.changed();
    throw new Error(RECOVERY_UNAVAILABLE);
  }
  flow.sent = hold;
  let hash;
  try {
    // A gas limit only where the server names one (an NFTX sale on Sepolia, whose royalty payment can run out on a bare estimate).
    hash = await wallet.request({ method: "eth_sendTransaction", params: [{ from: hold.from, to: tx.to, data: tx.data, value, chainId: chainOf(chainId)?.hex ?? "0x1", ...gas }] });
  } catch (error) {
    if (error?.code === 4001 || notAsked(error)) { drop(flow, hold); flow.sent = null; throw error; }
    // The wallet may or may not have sent it: keep the intent, as the cart keeps an uncertain submission.
    flow.notice = "The wallet did not say whether it sent this transaction. Check its activity and enter the transaction hash below, or discard this if you are sure nothing was sent.";
    flow.changed();
    return { outcome: "waiting", sent: hold };
  }
  if (!HASH.test(hash ?? "")) {
    flow.notice = "The wallet did not return a transaction hash. Check its activity and enter the hash below, or discard this if you are sure nothing was sent.";
    flow.changed();
    return { outcome: "waiting", sent: hold };
  }
  hold.hash = hash;
  save(flow, hold);
  flow.notice = `Sent. Waiting for the ${what} to confirm…`;
  flow.changed();
  // The pinned wallet already guarantees the connection the send was checked on.
  return { outcome: tries > 0 ? await followSent(flow, wallet, { verified: true, tries }) : "waiting", sent: hold };
}

function matches(tx, hold) {
  return lower(tx?.from) === hold.from && lower(tx?.to) === hold.to && lower(tx?.input ?? tx?.data) === hold.data
    && RPC_UINT.test(tx?.value ?? "") && quantity(tx.value) === hold.value;
}

function identified(tx, hash, sent) {
  return tx && lower(tx.hash) === lower(hash) && lower(tx.from) === sent.from && RPC_UINT.test(tx.nonce ?? "")
    && (tx.chainId == null || Number(tx.chainId) === (sent.chainId ?? 1));
}

function completeCall(tx) {
  return (tx.to === null || ADDRESS.test(tx.to ?? "")) && /^0x(?:[0-9a-f]{2})*$/i.test(tx.input ?? tx.data ?? "") && RPC_UINT.test(tx.value ?? "");
}

// Older holds may record a nonce from an RPC response that omitted the
// transaction hash. Before using that nonce to accept a different call,
// verify it against the original transaction.
async function verifyOriginalNonce(wallet, sent) {
  if (sent.nonce === undefined) return false;
  if (sent.nonceVerified) return true;
  const hash = sent.originalHash ?? sent.hash;
  if (!HASH.test(hash ?? "")) return false;
  const tx = await wallet.request({ method: "eth_getTransactionByHash", params: [hash] });
  return identified(tx, hash, sent) && matches(tx, sent) && quantity(tx.nonce) === sent.nonce;
}

async function heldTransaction(wallet, sent, hash) {
  const tx = await wallet.request({ method: "eth_getTransactionByHash", params: [hash] });
  if (!identified(tx, hash, sent)) return null;
  const nonce = quantity(tx.nonce);
  if (sent.nonce !== undefined && nonce !== sent.nonce) return null;
  const original = !sent.originalHash || lower(sent.originalHash) === lower(hash);
  const same = matches(tx, sent);
  if (sent.replacement) {
    if (original || same || !completeCall(tx)) return null;
  } else if (!same) return null;
  if (!original && !await verifyOriginalNonce(wallet, sent)) return null;
  return tx;
}

/**
 * Follows the held transaction from the account it was sent from, on Ethereum.
 * @returns {Promise<"confirmed" | "failed" | "replaced" | "waiting">}
 */
export async function followSent(flow, wallet = pinned(flow.provider), { verified = false, tries = 120 } = {}) {
  if (flow.following) return "waiting";
  refreshSent(flow);
  const sent = flow.sent;
  if (!sent || !wallet?.request) return "waiting";
  if (!sent.hash) { flow.changed(); return "waiting"; } // An intent: only the visitor can resolve it.
  flow.following = true;
  try {
    if (!verified) {
      const [accounts, chain] = await Promise.all([wallet.request({ method: "eth_accounts" }), wallet.request({ method: "eth_chainId" })]);
      if (lower(accounts?.[0]) !== sent.from || Number(chain) !== (sent.chainId ?? 1)) { flow.notice = waiting(sent); return "waiting"; }
    }
    let transaction = null;
    for (let i = 0; i < tries; i += 1) {
      const hash = sent.hash;
      if (lower(transaction?.hash) !== lower(hash)) {
        transaction = await heldTransaction(wallet, sent, hash);
        if (!stillHeld(flow, sent, hash)) return "waiting";
        if (transaction && !sent.nonceVerified) {
          sent.nonce = quantity(transaction.nonce);
          sent.nonceVerified = true;
          save(flow, sent);
        }
      }
      const receipt = transaction ? await wallet.request({ method: "eth_getTransactionReceipt", params: [hash] }) : null;
      if (!stillHeld(flow, sent, hash)) return "waiting";
      // Only the held hash's own receipt, from the recorded sender.
      if (receipt && lower(receipt.transactionHash) === lower(hash) && lower(receipt.from) === sent.from
          && (receipt.to === undefined || lower(receipt.to) === lower(transaction.to)) && ["0x0", "0x1"].includes(receipt.status)) {
        drop(flow, sent);
        flow.sent = null;
        if (sent.replacement) { flow.notice = `A replacement transaction used this ${sent.what}'s place, so it was replaced or cancelled. You can try again.`; return "replaced"; }
        if (receipt.status === "0x1") { flow.confirmedReceipt = receipt; flow.notice = ""; return "confirmed"; }
        flow.notice = `The ${sent.what} transaction failed. You can try again.`;
        return "failed";
      }
      if (i + 1 < tries) await flow.sleep(3000);
    }
    flow.notice = transaction
      ? `The ${sent.what} has not confirmed yet. If you sped it up or cancelled it in your wallet, enter the new transaction hash below.`
      : `Could not verify the transaction details for this ${sent.what}. Check it again or enter the replacement hash from your wallet.`;
    return "waiting";
  } catch (error) {
    flow.notice = error instanceof Error && error.message === WALLET_CHANGED ? waiting(sent)
      : `Could not check the ${sent.what} just now (${error instanceof Error ? error.message : String(error?.message ?? error)}). It is still followed here.`;
    return "waiting";
  } finally {
    flow.following = false;
    flow.changed();
  }
}

/**
 * The visitor gives a hash from the wallet: for an intent whose answer was
 * lost, or for a replacement (sped up or cancelled). Accepted only from the
 * recorded sender, with the original's nonce when that is known; with the
 * nonce unknown, only the very transaction that was asked for (cart: trackHash).
 */
export async function trackSentHash(flow, hash, wallet = pinned(flow.provider)) {
  const sent = flow.sent;
  if (!sent || !HASH.test(hash ?? "")) throw new Error("Enter the full transaction hash from your wallet.");
  const heldHash = sent.hash;
  const [accounts, chain] = await Promise.all([wallet.request({ method: "eth_accounts" }), wallet.request({ method: "eth_chainId" })]);
  if (lower(accounts?.[0]) !== sent.from || Number(chain) !== (sent.chainId ?? 1)) throw new Error(waiting(sent));
  const tx = await wallet.request({ method: "eth_getTransactionByHash", params: [hash] });
  const changed = () => !stillHeld(flow, sent, heldHash);
  if (changed()) throw new Error("The held transaction changed while checking. Look at it again.");
  if (!identified(tx, hash, sent)) throw new Error("That transaction does not match this one. Check the hash in your wallet.");
  const nonce = quantity(tx.nonce);
  if (sent.nonce !== undefined && nonce !== sent.nonce) throw new Error("That transaction has a different nonce, so it cannot replace this one.");
  const same = matches(tx, sent);
  const original = lower(hash) === lower(sent.originalHash ?? heldHash);
  if (!same && (!completeCall(tx) || original || sent.nonce === undefined)) {
    throw new Error("That transaction does not match this one, and the original's nonce could not be verified.");
  }
  if (!original && sent.nonce !== undefined && !await verifyOriginalNonce(wallet, sent)) {
    throw new Error("The original transaction's nonce could not be verified. Check again using the same wallet.");
  }
  if (changed()) throw new Error("The held transaction changed while checking. Look at it again.");
  // Doing the same thing is then all that ties this hash to the hold, and an
  // earlier identical transaction does the same thing. One already mined
  // before this hold was started cannot be the one it is waiting for.
  if (sent.nonce === undefined && tx.blockNumber && Number.isFinite(sent.startedAt)) {
    const block = await wallet.request({ method: "eth_getBlockByNumber", params: [tx.blockNumber, false] });
    if (changed()) throw new Error("The held transaction changed while checking. Look at it again.");
    if (!block || !RPC_UINT.test(block.timestamp ?? "")) throw new Error("Could not check when that transaction was mined. Try again.");
    if (Number(BigInt(block.timestamp)) * 1000 < sent.startedAt - EARLIER_SLACK_MS) {
      throw new Error("That transaction was mined before this one was started, so it is an earlier one. Check the hash in your wallet.");
    }
  }
  sent.originalHash ??= sent.hash ?? hash;
  sent.hash = hash;
  sent.nonce = nonce;
  sent.nonceVerified = true;
  sent.replacement = !same;
  save(flow, sent);
  flow.notice = same ? "Transaction found. Waiting for its receipt." : "A replacement with the same nonce was found. Waiting for its receipt.";
  flow.changed();
  return sent;
}

/** The visitor says to forget the held transaction, having been told it may still be pending. */
export function discardSent(flow) {
  if (flow.sent) drop(flow, flow.sent);
  flow.sent = null;
  flow.notice = "";
  flow.changed();
}

/**
 * What a flow shows in place of its action while a transaction is held.
 * `prefix` names the flow's data attribute (data-<prefix>-action); the hash
 * box is data-<prefix>-hash.
 */
export function sentMarkup(sent, prefix) {
  const head = sent.hash
    ? `<p class="note">Your ${esc(sent.what)} transaction <code title="${esc(sent.hash)}">${esc(short(sent.hash))}</code> is waiting to confirm. It may still be pending in your wallet, so it is not offered again here until it is resolved.</p>`
    : `<p class="note">A wallet request for this ${esc(sent.what)} was opened and its outcome is unknown. If your wallet sent it, enter its transaction hash. It is not offered again here until this is resolved.</p>`;
  const recover = `<details class="purchase-help"${sent.hash ? "" : " open"}><summary>${sent.hash ? "Sped up or cancelled in your wallet?" : "Enter the transaction hash"}</summary><div class="purchase-recovery"><label>Transaction hash from your wallet <input data-${prefix}-hash placeholder="0x…" autocomplete="off" spellcheck="false"></label><button class="btn" type="button" data-${prefix}-action="hash">Track transaction</button></div></details>`;
  const check = sent.hash ? `<button class="btn primary" type="button" data-${prefix}-action="track">Check transaction</button> ` : "";
  return `<div class="sent-tx" role="status">${head}<div class="bar">${check}<button class="btn" type="button" data-${prefix}-action="discard">Discard (only if it was dropped; it may still be pending)</button></div>${recover}</div>`;
}
