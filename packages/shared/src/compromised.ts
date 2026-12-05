// Contracts the Hub must never ask a wallet to approve, sign for or call.
//
// Every contract a wallet is pointed at is vetted for known exploits, pauses
// and security-partner flags before it is used (AGENTS.md, rule 6;
// docs/contract-vetting-2026-11-20.md, which found nothing else to drop).
// A contract that fails goes here, with why and where that was established.
// The Worker refuses any successful response to a wallet-building request
// that names one of these, in any form: a transaction target, an approval
// spender inside calldata, or a typed-data domain (apps/api/src/http.ts
// refuseCompromised), and a test keeps them out of the code.

export interface CompromisedContract {
  name: string;
  reason: string;
  /** When the problem became known (ISO date). */
  since: string;
  sources: string[];
}

export const COMPROMISED_CONTRACTS: Record<string, CompromisedContract> = {
  "0x7bd29408f11d2bfc23c34f18275bbf23bb716bc7": {
    name: "Meebits",
    reason: "The ERC-721 and launch mint share this deployment. Its May 2021 mint exploit affected the allocation of rare tokens. The collection falls under the marketplace rule excluding previously exploited contracts.",
    since: "2021-05-08",
    sources: ["docs/contract-vetting-2026-11-29-operator-collections.md"],
  },
  "0x9a1d00bed7cd04bcda516d721a596eb22aac6834": {
    name: "Limit Break Payment Processor v2",
    reason:
      "Exploited from 24 September 2026: the sender relayed by its trusted forwarder could be forged, so anyone could take NFTs approved to it for nothing and spend WETH approved to it without a signature. Immutable and unpausable; Limit Break says revoke all approvals.",
    since: "2026-09-24",
    sources: [
      "https://x.com/MagicEden/status/2103435423389241569",
      "https://cryptoticker.io/en/magic-eden-limit-break-exploit-weth-nfts-revoke-approvals/",
      "https://www.cryptotimes.io/2026/09/25/limit-break-nft-exploit-yuga-labs-quit-rescues-23155-nfts-says-660-weth-lost/",
    ],
  },
  "0x9a1d0059f5534e7a6c6c4dae390ebd3a731bd7dc": {
    name: "Limit Break Payment Processor v2 ModuleTrades",
    reason: "The trades module Payment Processor v2 delegates acceptOffer and buyListing to; part of the exploited contract.",
    since: "2026-09-24",
    sources: ["docs/contract-vetting-2026-11-20.md"],
  },
  "0x9a1d001670c8b17f8b7900e8d7a41e785b3f0515": {
    name: "Limit Break Payment Processor v2 (second deployment)",
    reason:
      "Another PaymentProcessor \"2\" deployment by the same deployer (February 2024), on Syzygy's transfer whitelist. Not shown to be free of the v2 forwarder flaw, so treated as compromised.",
    since: "2026-09-24",
    sources: ["https://sourcify.dev/server/v2/contract/1/0x9A1D001670C8b17F8B7900E8d7a41e785B3F0515?fields=compilation"],
  },
  "0x9a1d00000000fc540e2000560054812452eb5366": {
    name: "Limit Break Payment Processor v3",
    reason: "Same flaw as v2 per Limit Break's statement; Limit Break paused it. Revoke advised.",
    since: "2026-09-24",
    sources: ["https://cryptoticker.io/en/magic-eden-limit-break-exploit-weth-nfts-revoke-approvals/"],
  },
};

/** The compromised contracts named anywhere in `text` (an address with or without 0x, any case, or left-padded in calldata). */
export function compromisedIn(text: string): string[] {
  const haystack = text.toLowerCase();
  return Object.keys(COMPROMISED_CONTRACTS).filter((address) => haystack.includes(address.slice(2)));
}
