// Where a log of a transfer of ether comes from: one rule for every reader
// of simulated or real logs on Ethereum (docs/ether-transfer-logs-2026-12-04.md).
//
// Today a node's eth_simulateV1 with `traceTransfers: true` reports each
// movement of ether as an ERC-20-shaped Transfer(from, to, value) log from the
// pseudo-address 0xee…ee, and a real receipt carries no log for ether at all.
//
// EIP-7708 (in the Glamsterdam upgrade; live on Sepolia since 6 October 2026,
// no mainnet date yet) makes the protocol log every nonzero transfer of ether
// to a different account in that same shape from the system address 0xff…fe,
// in real receipts and in simulations alike. A node may then report the new
// log, the old one or both.
//
// The rule, for one set of logs (one call's or one receipt's):
//
// - With one form only, the set is read as it is, from that emitter.
// - With both, it is readable only if the two describe the same movements:
//   the (from, to, value) of every Transfer from each emitter, leaving out a
//   movement from an address to itself and one of no value, compared as
//   multisets. If they match, the set is read with the system address's logs
//   and the older form is passed over, so nothing is counted twice. Nodes
//   trace a transfer to oneself in the older form and EIP-7708 does not log
//   one; it moves nothing, which is why it is left out of the comparison.
// - If they do not match, the set is unreadable. Every reader refuses it with
//   the refusal it gives for a simulation it cannot read. Nothing guesses
//   which form is complete.
//
// Before the upgrade nothing changes: no log can come from the system address
// (it has no code) until the protocol itself emits one, so every set today has
// the older form only and is read as before.

/** EIP-7708's emitter: the system address of EIP-4788. */
export const SYSTEM_ETHER_EMITTER = "0xfffffffffffffffffffffffffffffffffffffffe";
/** eth_simulateV1's emitter for traced ether movements before EIP-7708. */
export const TRACED_ETHER_EMITTER = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
/** The system address is preferred when both forms appear and agree. */
export const ETHER_LOG_EMITTERS: readonly string[] = Object.freeze([SYSTEM_ETHER_EMITTER, TRACED_ETHER_EMITTER]);

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

type AnyLog = { address?: string | null; topics?: readonly string[] | null; data?: string | null };

/** Thrown by a reader's `kind` on a set whose two forms disagree: a reader must check `readable` first. */
export class EtherLogsDisagree extends Error { override name = "EtherLogsDisagree"; }

const lower = (value: unknown) => String(value ?? "").toLowerCase();

/** Whether `address` is one of ETHER_LOG_EMITTERS: never a token, an NFT or a venue. */
export const isEtherEmitter = (address: string | null | undefined) => ETHER_LOG_EMITTERS.includes(lower(address));

/** The movements one emitter's logs describe, as a multiset of "from|to|value", without self-transfers or zero values. */
function movements(logs: readonly AnyLog[], emitter: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const log of logs) {
    if (lower(log?.address) !== emitter) continue;
    const topics = (log.topics ?? []).map(lower);
    let key: string;
    if (topics[0] === TRANSFER && topics.length === 3) {
      const from = topics[1]!.slice(-40);
      const to = topics[2]!.slice(-40);
      let value: bigint | null;
      try { value = BigInt(!log.data || log.data === "0x" ? 0 : log.data); } catch { value = null; }
      if (value === 0n || (from === to && value !== null)) continue;
      key = `${from}|${to}|${value ?? lower(log.data)}`;
    } else {
      // Not a transfer in the expected shape: it can only match the same log in the other form.
      key = `?|${topics.join(",")}|${lower(log.data)}`;
    }
    out.set(key, (out.get(key) ?? 0) + 1);
  }
  return out;
}

const sameMultiset = (a: Map<string, number>, b: Map<string, number>) =>
  a.size === b.size && [...a].every(([key, count]) => b.get(key) === count);

export type EtherLogReader =
  | { readable: true; emitter: string | null; kind(log: AnyLog): "ether" | "skip" | null }
  | { readable: false; emitter: null; kind(log: AnyLog): never };

/**
 * How to read a set of logs. When `readable`, `emitter` is the address whose
 * logs are its movements of ether (null when there are none), and `kind` says
 * of each log: "ether" (one of those movements), "skip" (the other form,
 * passed over) or null (no ether log at all). When not readable, the two forms
 * disagree and `kind` throws.
 */
export function etherLogReader(logs: readonly AnyLog[]): EtherLogReader {
  const present = new Set(logs.map((log) => lower(log?.address)));
  const hasSystem = present.has(SYSTEM_ETHER_EMITTER);
  const hasTraced = present.has(TRACED_ETHER_EMITTER);
  if (hasSystem && hasTraced && !sameMultiset(movements(logs, SYSTEM_ETHER_EMITTER), movements(logs, TRACED_ETHER_EMITTER))) {
    return { readable: false, emitter: null, kind: () => { throw new EtherLogsDisagree("The two forms of ether-transfer log describe different movements."); } };
  }
  const emitter = hasSystem ? SYSTEM_ETHER_EMITTER : hasTraced ? TRACED_ETHER_EMITTER : null;
  return {
    readable: true,
    emitter,
    kind(log) {
      const address = lower(log?.address);
      if (emitter !== null && address === emitter) return "ether";
      return isEtherEmitter(address) ? "skip" : null;
    },
  };
}

/** The emitter a readable set's ether movements come from, or null when it has none. Throws EtherLogsDisagree on an unreadable set. */
export function etherEmitter(logs: readonly AnyLog[]): string | null {
  const reader = etherLogReader(logs);
  if (!reader.readable) throw new EtherLogsDisagree("The two forms of ether-transfer log describe different movements.");
  return reader.emitter;
}
