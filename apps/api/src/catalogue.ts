import { chainOf } from "../public/chains.js";
import { isPrunedHistory } from "./chain.ts";
import { usesOrderBooks } from "../public/chains.js";
import {
  type Address,
  type Hex,
  createPublicClient,
  decodeEventLog,
  http,
  parseAbi,
  toEventSelector,
  zeroAddress,
} from "viem";
import { SYZYGY, type SyncConfig } from "./collections.ts";
import { type Env, rpcFor } from "./env.ts";
import { CRYPTOPUNKS } from "./sources/punks.ts";

export { SYZYGY } from "./collections.ts";
export const validTokenId = (s: string) => /^(0|[1-9]\d{0,77})$/.test(s) && BigInt(s) < 2n ** 256n;
export const idKey = (id: string) => id.padStart(78, "0");
const batchSize = 300;
const multicallAddress = "0xca11bde05977b3631167028862be2a173976ca11";
const abi = parseAbi([
  "function totalMinted() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function tokenByIndex(uint256) view returns (uint256)",
  "function ownerOf(uint256) view returns (address)",
  "function punkIndexToAddress(uint256) view returns (address)",
  "function tokenExists(uint256) view returns (bool)",
  "function supportsInterface(bytes4) view returns (bool)",
  "function balanceOf(address,uint256) view returns (uint256)",
]);
const eventAbi = parseAbi([
  "event Transfer(address indexed from,address indexed to,uint256 indexed id)",
  "event ConsecutiveTransfer(uint256 indexed first,uint256 last,address indexed from,address indexed to)",
  "event TransferSingle(address indexed operator,address indexed from,address indexed to,uint256 id,uint256 value)",
  "event TransferBatch(address indexed operator,address indexed from,address indexed to,uint256[] ids,uint256[] values)",
  "event Assign(address indexed to,uint256 id)",
  "event PunkBought(uint256 indexed id,uint256 value,address indexed from,address indexed to)",
  "event PunkTransfer(address indexed from,address indexed to,uint256 id)",
  "event MetadataUpdate(uint256 id)",
  "event BatchMetadataUpdate(uint256 first,uint256 last)",
]);
type Mode = "syzygy" | "punks" | "enumerable" | "erc721-events" | "erc1155-events";
interface Block {
  n: number;
  hash: Hex;
}
interface Window {
  end: number;
  hash: Hex;
  skip: string;
}
export interface IndexState {
  mode: Mode;
  anchor: Block;
  tip: Block;
  history: number;
  size: string | null;
  offset: string;
  complete: boolean;
  tailWindow?: Window;
  historyWindow?: Window;
  /** When the list was last read again whole because the node no longer kept the logs since the last read (milliseconds). */
  restartedAt?: number;
}
export interface Holding {
  id: string;
  owner: string | null;
  block: number;
  balance?: string;
}
export interface ChangeSet {
  holdings: Holding[];
  reveals: [string, string][];
}
const empty = (): ChangeSet => ({ holdings: [], reveals: [] });
export function chainReader(env: Env, config: SyncConfig) {
  const rpc = rpcFor(env, config.chainId);
  if (!rpc || !usesOrderBooks(config.chainId) || !config.media) throw new Error("Catalogue unavailable for this collection.");
  const client = createPublicClient({ transport: http(rpc.url, { timeout: 8000, retryCount: 0 }) });
  const address = config.collection.toLowerCase() as Address;
  const block = async (n?: number): Promise<Block> => {
    const b = await client.getBlock(n === undefined ? { blockTag: "finalized" } : { blockNumber: BigInt(n) });
    return { n: Number(b.number), hash: b.hash };
  };
  const numberAt = (n: number) => ({ address, abi, blockNumber: BigInt(n) }) as const;
  async function initialize(anchor: Block): Promise<IndexState> {
    const opts = numberAt(anchor.n);
    let mode: Mode;
    let size: bigint | null = null;
    let history = 0;
    if (address === SYZYGY) {
      mode = "syzygy";
      size = await client.readContract({ ...opts, functionName: "totalMinted" });
    } else if (address === CRYPTOPUNKS) {
      mode = "punks";
      size = 10000n;
    } else {
      const supports = (x: Hex) => client.readContract({ ...opts, functionName: "supportsInterface", args: [x] });
      if (await supports("0xd9b67a26")) mode = "erc1155-events";
      else if (await supports("0x780e9d63")) {
        mode = "enumerable";
        size = await client.readContract({ ...opts, functionName: "totalSupply" });
      } else if (await supports("0x80ac58cd")) mode = "erc721-events";
      else throw new Error("Collection token standard could not be confirmed.");
      if (size === null) {
        // Start the historical scan at the first block containing this contract.
        let high = anchor.n;
        while (history < high) {
          const middle = Math.floor((history + high) / 2);
          const code = await client.getCode({ address, blockNumber: BigInt(middle) });
          if (code && code !== "0x") high = middle;
          else history = middle + 1;
        }
      }
    }
    return { mode, anchor, tip: anchor, history, size: size?.toString() ?? null, offset: "0", complete: size === 0n };
  }
  async function snapshot(s: IndexState): Promise<ChangeSet> {
    const start = BigInt(s.offset),
      size = BigInt(s.size!);
    const count = Number(size - start < BigInt(batchSize) ? size - start : BigInt(batchSize));
    const indexes = Array.from({ length: count }, (_, i) => start + BigInt(i));
    const options = {
      multicallAddress,
      blockNumber: BigInt(s.anchor.n),
      batchSize: 1_000_000,
      allowFailure: false,
    } as const;
    const ids =
      s.mode === "enumerable"
        ? await client.multicall({
            ...options,
            contracts: indexes.map(
              (i) =>
                ({
                  address,
                  abi,
                  functionName: "tokenByIndex",
                  args: [i],
                }) as const,
            ),
          })
        : indexes.map((i) => (s.mode === "syzygy" ? i + 1n : i));
    const owners = await client.multicall({
      ...options,
      contracts: ids.map(
        (id) =>
          ({
            address,
            abi,
            functionName: s.mode === "punks" ? "punkIndexToAddress" : "ownerOf",
            args: [id],
          }) as const,
      ),
    });
    s.offset = String(start + BigInt(count));
    s.complete = s.offset === s.size;
    return {
      holdings: ids.map((id, i) => ({
        id: String(id),
        owner: owners[i] === zeroAddress ? null : owners[i]!.toLowerCase(),
        block: s.anchor.n,
      })),
      reveals: [],
    };
  }
  async function scan(s: IndexState, tail: boolean, target: number): Promise<ChangeSet> {
    const start = tail ? s.tip.n + 1 : s.history;
    if (start > target) return empty();
    const key = tail ? "tailWindow" : "historyWindow";
    const pending = s[key];
    let end = pending?.end ?? Math.min(start + 49_999, target);
    const events = eventAbi.filter((e) => {
      if (e.name.includes("MetadataUpdate")) return tail;
      if (s.mode === "punks") return ["Assign", "PunkTransfer", "PunkBought"].includes(e.name);
      return s.mode === "erc1155-events"
        ? ["TransferSingle", "TransferBatch"].includes(e.name)
        : ["Transfer", "ConsecutiveTransfer"].includes(e.name);
    });
    const logsAt = (last: number) =>
      client.request({
        method: "eth_getLogs",
        params: [
          {
            address,
            fromBlock: `0x${start.toString(16)}`,
            toBlock: `0x${last.toString(16)}`,
            topics: [events.map((e) => toEventSelector(e))],
          },
        ],
      });
    // Retry a smaller interval on range limits, retaining the exact resume point.
    let logs;
    for (;;) {
      try {
        logs = await logsAt(end);
        break;
      } catch (e) {
        if (end === start || pending) throw e;
        end = start + Math.floor((end - start) / 4);
      }
    }
    if (!pending && logs.length > batchSize && end > start) {
      const cut = Number(BigInt(logs[batchSize - 1]!.blockNumber!));
      end = cut;
      logs = logs.filter((l) => Number(BigInt(l.blockNumber!)) <= cut);
    }
    logs.sort(
      (a, b) =>
        Number(BigInt(a.blockNumber!) - BigInt(b.blockNumber!)) || Number(BigInt(a.logIndex!) - BigInt(b.logIndex!)),
    );
    let skip = BigInt(pending?.skip ?? "0");
    let consumed = 0n;
    const changes = empty();
    const pairs = new Map<string, { id: bigint; who: Address }>();
    const punks = new Set<bigint>();
    let more = false;
    for (const l of logs) {
      if (l.removed) throw new Error("Displaced block in finalized log response.");
      // Legacy contracts can emit an ERC-20 Transfer with the same signature.
      if (l.topics[0] === toEventSelector(eventAbi[0]) && l.topics.length !== 4) continue;
      const event = decodeEventLog({ abi: eventAbi, topics: l.topics, data: l.data });
      let length = 1n;
      if (event.eventName === "ConsecutiveTransfer") length = event.args.last - event.args.first + 1n;
      if (event.eventName === "TransferBatch") length = BigInt(event.args.ids.length);
      if (skip >= length) {
        skip -= length;
        continue;
      }
      for (let i = skip; i < length; i++) {
        if (consumed === BigInt(batchSize)) {
          more = true;
          break;
        }
        consumed++;
        const n = Number(BigInt(l.blockNumber!));
        switch (event.eventName) {
          case "BatchMetadataUpdate":
            changes.reveals.push([String(event.args.first), String(event.args.last)]);
            break;
          case "MetadataUpdate":
            changes.reveals.push([String(event.args.id), String(event.args.id)]);
            break;
          case "Transfer":
          case "ConsecutiveTransfer": {
            const id = event.eventName === "Transfer" ? event.args.id : event.args.first + i;
            changes.holdings.push({
              id: String(id),
              owner: event.args.to === zeroAddress ? null : event.args.to.toLowerCase(),
              block: n,
            });
            break;
          }
          case "Assign":
          case "PunkTransfer":
          case "PunkBought":
            punks.add(event.args.id);
            break;
          case "TransferBatch":
          case "TransferSingle": {
            const id = event.eventName === "TransferSingle" ? event.args.id : event.args.ids[Number(i)]!;
            for (const who of [event.args.from, event.args.to])
              if (who !== zeroAddress) pairs.set(`${id}/${who}`, { id, who });
            break;
          }
        }
      }
      skip = 0n;
      if (more) break;
    }
    const opts = { multicallAddress, allowFailure: false, batchSize: 1_000_000, blockNumber: BigInt(end) } as const;
    if (punks.size) {
      const ids = [...punks];
      const owners = await client.multicall({
        ...opts,
        contracts: ids.map((id) => ({ address, abi, functionName: "punkIndexToAddress", args: [id] }) as const),
      });
      ids.forEach((id, i) =>
        changes.holdings.push({
          id: String(id),
          owner: owners[i] === zeroAddress ? null : owners[i]!.toLowerCase(),
          block: end,
        }),
      );
    }
    if (pairs.size) {
      const holders = [...pairs.values()];
      const balances = await client.multicall({
        ...opts,
        contracts: holders.map((p) => ({ address, abi, functionName: "balanceOf", args: [p.who, p.id] }) as const),
      });
      holders.forEach((p, i) =>
        changes.holdings.push({
          id: String(p.id),
          owner: p.who.toLowerCase(),
          balance: String(balances[i]),
          block: end,
        }),
      );
    }
    const endBlock = await block(end);
    if (pending && pending.hash !== endBlock.hash) throw new Error("Finalized window changed.");
    const last = logs.at(-1);
    if (last && Number(BigInt(last.blockNumber!)) === end && last.blockHash !== endBlock.hash)
      throw new Error("Finalized log hash changed.");
    if (more) s[key] = { end, hash: endBlock.hash, skip: String(BigInt(pending?.skip ?? "0") + consumed) };
    else {
      delete s[key];
      if (tail) s.tip = endBlock;
      else {
        s.history = end + 1;
        s.complete = end === s.anchor.n;
      }
    }
    return changes;
  }
  async function exact(s: IndexState, id: string): Promise<Holding | null> {
    if (s.mode === "erc1155-events") return null;
    const opts = numberAt(s.tip.n),
      args = [BigInt(id)] as const;
    if (s.mode === "punks" && BigInt(id) >= 10000n) return { id, owner: null, block: s.tip.n };
    if (s.mode === "syzygy" && !(await client.readContract({ ...opts, functionName: "tokenExists", args })))
      return { id, owner: null, block: s.tip.n };
    const owner = await client.readContract({
      ...opts,
      functionName: s.mode === "punks" ? "punkIndexToAddress" : "ownerOf",
      args,
    });
    return { id, owner: owner === zeroAddress ? null : owner.toLowerCase(), block: s.tip.n };
  }
  return { block, initialize, snapshot, scan, exact };
}

/** A list is read again whole after a pruned answer at most once in this long. */
export const PRUNED_RESTART_MS = 6 * 60 * 60_000;
/** Said when a second pruned answer comes within that time: the list stays as it is meanwhile. */
export const prunedWait = "This site's RPC no longer keeps the logs since this collection's list was last read. The list was read again whole less than six hours ago and will be read again after that.";

/** Said when a collection that is not enumerable can only be listed from logs the node no longer keeps. */
export const prunedList = "This site's RPC no longer keeps the logs this collection's list is read from. Set RPC_URL to a node that keeps full history.";

// The caller commits changed rows and this checkpoint in the same SQLite transaction.
export async function advanceIndex(
  chain: ReturnType<typeof chainReader>,
  state: IndexState | null,
  save: (state: IndexState, changes: ChangeSet) => void,
  reset: () => void,
  /** The collection's chain. A pruned answer is handled only where its public node prunes logs (public/chains.js). */
  chainId = 1,
) {
  const prunes = chainOf(chainId)?.prunedLogs === true;
  const head = await chain.block();
  if (state && head.n < state.tip.n) throw new Error("The RPC is behind the saved finalized block.");
  const marks = state
    ? [state.tip, ...[state.tailWindow, state.historyWindow].flatMap((w) => (w ? [{ n: w.end, hash: w.hash }] : []))]
    : [];
  if ((await Promise.all(marks.map(async (m) => (await chain.block(m.n)).hash !== m.hash))).some(Boolean)) {
    reset();
    state = null;
  }
  state ??= await chain.initialize(head);
  if (state.tip.n < head.n) {
    let tail: ChangeSet;
    try { tail = await chain.scan(state, true, head.n); }
    catch (error) {
      if (!prunes || !isPrunedHistory(error, chainId)) throw error;
      // The node no longer keeps the logs since the last read (a book stopped for days, on a node that
      // keeps about 10,000 blocks). A collection read by enumeration needs no logs: it is read again
      // whole at the current block, over the rows it has, which stay shown meanwhile and are each
      // rewritten as the new read reaches them. At most once in PRUNED_RESTART_MS. One that can only
      // be read from its logs needs a node with them.
      if (state.size === null) throw new Error(prunedList);
      const now = Date.now();
      if (state.restartedAt !== undefined && now - state.restartedAt < PRUNED_RESTART_MS) throw new Error(prunedWait);
      state = { ...await chain.initialize(head), restartedAt: now };
      save(state, empty());
      return;
    }
    save(state, tail);
  }
  if (!state.complete) {
    let changes: ChangeSet;
    try { changes = state.size === null ? await chain.scan(state, false, state.anchor.n) : await chain.snapshot(state); }
    catch (error) {
      if (state.size === null && prunes && isPrunedHistory(error, chainId)) throw new Error(prunedList);
      throw error;
    }
    save(state, changes);
  }
  else save(state, empty());
}
