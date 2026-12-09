import { SEAPORT_ADDRESS } from "@hub/shared";
import type { Address, Hex } from "viem";
import { orderClient } from "./chain.ts";
import { healthAbi, MULTICALL3 } from "./order-health.ts";
import { bookFor, registryFor, type Env } from "./env.ts";
import type { CollectionRecord } from "./collections.ts";

export const MAX_MAKER_ORDERS = 100;
export const MIN_OFFER_WEI = 1_000_000_000_000n;
export const MIN_OFFER_MESSAGE = "The minimum offer is 0.000001 WETH per NFT.";

type Side = "ask" | "bid";
type Exposure = { id: string; side: Side; tokenId: string | null; state: string; counter: string | null };

/** One SQLite snapshot includes signed orders hidden from the public book. */
export function makerExposure(sql: SqlStorage, maker: string, side?: Side, tokenId?: string, after = "") {
  const match = "maker = ?1 AND (expires_at IS NULL OR expires_at > ?2) AND (?3 IS NULL OR side = ?3) AND (?4 IS NULL OR token_id = ?4) AND id > ?5";
  const columns = "id, side, token_id AS tokenId, CASE WHEN json_valid(payload) THEN json_extract(payload,'$.order.counter') END AS counter";
  return sql.exec<Exposure>(
    `SELECT ${columns}, 'live' AS state FROM orders WHERE source='native' AND ${match}
     UNION ALL SELECT ${columns}, 'suspended' AS state FROM suspended_orders WHERE ${match} ORDER BY id LIMIT ?6`,
    maker.toLowerCase(), Math.floor(Date.now() / 1000), side ?? null, tokenId ?? null, after, MAX_MAKER_ORDERS,
  ).toArray();
}

function requireNoExposure(rows: Exposure[], collection: string, side: Side, deny: (message: string) => never) {
  if (!rows.length) return;
  const summary = rows.slice(0, 3).map(row => `${row.state} ${side === "ask" ? "listing #" + row.tokenId : "offer"} ${row.id.slice(7)}`).join(", ");
  deny(`Cancel your existing ${side === "ask" ? "listing" : "offer"}${rows.length > 1 ? "s" : ""} on ${collection} before continuing. ${summary}${rows.length > 3 ? " and more" : ""}.`);
}

export async function requireClearOrders(env: Env, chainId: number, collection: string, maker: string, side: Side,
  tokenId: string | undefined, deny: (message: string) => never) {
  const rows = await bookFor(env, { chainId, collection }).makerExposure(maker, side, tokenId);
  requireNoExposure(rows, collection, side, deny);
}

/** Refuse an unavailable slot before the maker signs. The book enforces the limit again inside the admission write. */
export async function requireDraftRoom(env: Env, record: CollectionRecord, maker: string, count: number,
  deny: (message: string) => never, listing?: { tokenId?: string }) {
  const rows = await bookFor(env, { chainId: record.chainId, collection: record.address }).makerExposure(maker);
  if (listing) {
    const conflicting = rows.filter(row => row.side === "ask" && (listing.tokenId === undefined || row.tokenId === listing.tokenId));
    requireNoExposure(conflicting, record.address, "ask", deny);
  }
  if (rows.length + count > MAX_MAKER_ORDERS) deny(`One maker can have up to ${MAX_MAKER_ORDERS} unexpired orders per collection. Cancel an existing order or select fewer NFTs.`);
}

/** Removed collections no longer run a health pass. A finalized cancellation or fill there still releases its WETH guard. */
async function outstandingPastBids(env: Env, chainId: number, maker: string, rows: Exposure[]) {
  if (!rows.length) return [];
  try {
    const client = orderClient(env, chainId);
    if (await client.getChainId() !== chainId) return rows;
    const target = { address: SEAPORT_ADDRESS, abi: healthAbi } as const;
    const [counter, statuses] = await Promise.all([
      client.readContract({ ...target, functionName: "getCounter", args: [maker as Address], blockTag: "finalized" }),
      client.multicall({ multicallAddress: MULTICALL3, batchSize: 0, allowFailure: true, blockTag: "finalized",
        contracts: rows.map(row => ({ ...target, functionName: "getOrderStatus" as const, args: [row.id.slice(7) as Hex] as const })),
      }),
    ]);
    return rows.filter((row, i) => {
      if (row.counter && counter > BigInt(row.counter)) return false;
      const status = statuses[i];
      if (status?.status !== "success" || !Array.isArray(status.result)) return true;
      const [, cancelled, filled, size] = status.result;
      return !cancelled && !(size > 0n && filled >= size);
    });
  } catch { return rows; }
}

/** WETH approvals and deposits can fund offers in other collections on this chain. */
export async function requireClearBids(env: Env, record: CollectionRecord, maker: string, deny: (message: string) => never) {
  const addresses = new Set([record.address.toLowerCase(), ...(env.operatorMarket?.addresses ?? []), ...(env.priorOrderCollections ?? [])]);
  let cursor: string | undefined;
  do {
    const page = await registryFor(env).list({ limit: 100, includeHidden: true, cursor });
    for (const other of page.data) {
      if (other.chainId === record.chainId && other.standard === "erc721" && other.status !== "unverified") addresses.add(other.address.toLowerCase());
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  for (const address of addresses) {
    if (!env.operatorMarket || env.operatorMarket.addresses.includes(address)) {
      await requireClearOrders(env, record.chainId, address, maker, "bid", undefined, deny);
      continue;
    }
    const book = bookFor(env, { chainId: record.chainId, collection: address });
    let after: string | undefined;
    for (;;) {
      const rows = await book.makerExposure(maker, "bid", undefined, after);
      requireNoExposure(await outstandingPastBids(env, record.chainId, maker, rows), address, "bid", deny);
      if (rows.length < MAX_MAKER_ORDERS) break;
      after = rows.at(-1)!.id;
    }
  }
}
