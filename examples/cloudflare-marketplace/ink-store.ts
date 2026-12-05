import { thinkers } from "../operator-ink/config.ts";
import type { NativeOrder, NativeStore } from "../operator-ink/native-orders.ts";

const prefix = `native-orders/${thinkers.chainId}/${thinkers.address}/`;
export function inkR2(bucket: R2Bucket): NativeStore {
  async function get(id: string) {
    const object = await bucket.get(prefix + id);
    return object ? object.json<NativeOrder>() : null;
  }
  return {
    get,
    async insert(row) {
      // One immutable object is both the order and its index entry.
      return Boolean(await bucket.put(prefix + row.orderHash, JSON.stringify(row),
        { onlyIf: new Headers({ "If-None-Match": "*" }) }));
    },
    async page(after) {
      const page = await bucket.list({ prefix, startAfter: after ? prefix + after : undefined, limit: 9 });
      const keys = page.objects.slice(0, 8).map(obj => obj.key.slice(prefix.length));
      const rows = await Promise.all(keys.map(get));
      if (rows.some(row => row === null)) throw new Error("Listed order unavailable.");
      return { rows: rows as NativeOrder[], next: page.truncated || page.objects.length > keys.length ? keys.at(-1)! : null };
    },
  };
}
