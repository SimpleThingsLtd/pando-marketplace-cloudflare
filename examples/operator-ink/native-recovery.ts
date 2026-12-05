// Each record belongs to this marketplace origin and the reviewed Ink chain.
// Only a wallet address, order terms, signature or transaction are stored.
import type { Address, Hex } from "viem";
import type { OrderComponentsJson } from "../../packages/shared/src/seaport.ts";
import type { prepare } from "./native-orders.ts";

export type Transaction = { from: string; to: string; data: Hex; value: string; chainId?: number | Hex };
type Identity = { account: Address; tokenId: string };
export type DraftRecord = Identity & {
  kind: "draft"; order: OrderComponentsJson; orderHash: Hex; signature?: Hex;
  intent: Omit<Awaited<ReturnType<typeof prepare>>["intent"], "draftNonce"> & { draftNonce?: Hex };
};
export type TxRecord = Identity & {
  kind: "approval" | "buy" | "cancel"; orderHash?: string; order?: OrderComponentsJson; signature?: Hex;
  transaction?: Transaction; block?: string; txHash?: Hex;
};
export type Record = TxRecord | DraftRecord;
export type Saved = { key: string; storage: Storage; record: Record };
const prefix = "thinkers/57073/native/";
const oldPrefix = "thinkers/57073/receipts/";

export function records(): Saved[] {
  const found: Saved[] = [];
  for (const [storage, namespace] of [[localStorage, prefix], [sessionStorage, oldPrefix]] as const) {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key?.startsWith(namespace)) continue;
      const raw = storage.getItem(key);
      if (raw) found.push({ key, storage, record: JSON.parse(raw) as Record });
    }
  }
  return found;
}

export function checkFree({ account, tokenId, orderHash }: Identity & { orderHash?: string }, kind: Record["kind"]) {
  const listing = kind === "approval" || kind === "draft";
  const held = records().some(({ record }) => {
    if (record.account !== account || record.tokenId !== tokenId) return false;
    return listing ? record.kind === "approval" || record.kind === "draft" : record.kind === kind && record.orderHash === orderHash;
  });
  if (held) {
    throw new Error("This NFT has a saved wallet action. Use the recovery controls before reviewing another.");
  }
}

export function save(record: Record): Saved {
  checkFree(record, record.kind);
  const saved = { storage: localStorage, key: prefix + [record.account, record.kind, record.orderHash ?? record.tokenId].join("/"), record };
  update(saved, record);
  return saved;
}
export function update(saved: Saved, record: Record) {
  const raw = JSON.stringify(record);
  try {
    saved.storage.setItem(saved.key, raw);
    if (saved.storage.getItem(saved.key) !== raw) throw new Error();
  } catch { throw new Error("Browser storage could not save the Ink recovery record."); }
  saved.record = record;
}
export function remove(saved: Saved) {
  saved.storage.removeItem(saved.key);
  if (saved.storage.getItem(saved.key) !== null) throw new Error("Browser storage could not clear this recovery record.");
}

// A second tab may show the same saved action while the wallet is open.
// Never queue a wallet request to run when another tab releases its lock.
export function exclusive<T>(id: Identity, run: () => Promise<T>) {
  if (!navigator.locks) throw new Error("Use an HTTPS browser with Web Locks to protect saved actions across tabs.");
  return navigator.locks.request(prefix + id.account + "/" + id.tokenId, { ifAvailable: true }, lock => {
    if (!lock) throw new Error("Finish the wallet action in the other marketplace tab first.");
    return run();
  });
}
