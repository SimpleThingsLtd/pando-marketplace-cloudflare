// Whether the RPC a book is about to read through answers for the site's chain. Asked by the book
// itself, where it first uses an endpoint, so no path that starts a book (a page view, a claim,
// the registry's seeding, an alarm) can go around it.
//
// Kept in memory for the life of the object, keyed by the endpoint in memory only: an RPC address
// can carry a key, so nothing derived from it is stored. A well-formed answer for another chain
// refuses. A timeout, an error or a malformed answer is "unread": the book goes on, as before, and
// asks again next time, so nothing a failed read leaves behind excuses a later start.
import { rpcFor, type Env } from "../../apps/api/src/env.ts";

export type ChainVerdict = "match" | "wrong" | "unread";

export class RpcChainCheck {
  private readonly verdicts = new Map<string, ChainVerdict>();
  private readonly fetcher: typeof fetch;
  constructor(fetcher: typeof fetch = (...args) => fetch(...args)) { this.fetcher = fetcher; }

  /** The verdict for every endpoint the book reads through on `chainId`; "wrong" if any answers for another chain. */
  async check(env: Pick<Env, "RPC_URL" | "READ_RPC_URL">, chainId: number): Promise<ChainVerdict> {
    const endpoints = new Set([rpcFor(env, chainId)?.url, rpcFor(env, chainId, "reads")?.url].filter((url): url is string => Boolean(url)));
    let verdict: ChainVerdict = "match";
    for (const url of endpoints) {
      const known = this.verdicts.get(url);
      const now = known ?? await this.read(url, chainId);
      if (now !== "unread") this.verdicts.set(url, now);
      if (now === "wrong") return "wrong";
      if (now === "unread") verdict = "unread";
    }
    return verdict;
  }

  private async read(url: string, chainId: number): Promise<ChainVerdict> {
    try {
      const response = await this.fetcher(url, {
        method: "POST", headers: { "Content-Type": "application/json" }, redirect: "manual", signal: AbortSignal.timeout(5_000),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      if (!response.ok) { void response.body?.cancel().catch(() => undefined); return "unread"; }
      const { result } = await response.json() as { result?: unknown };
      if (typeof result !== "string" || !/^0x[0-9a-f]{1,16}$/i.test(result)) return "unread";
      return BigInt(result) === BigInt(chainId) ? "match" : "wrong";
    } catch { return "unread"; }
  }
}

export class WrongChainRpc extends Error {
  constructor() { super("This site's RPC answers for another chain. Check RPC_URL in your hosting dashboard."); }
}
