// The wallet the header's Connect button chose, for every flow that follows it.
//
// With several wallets installed, whichever one claims `window.ethereum`
// answers there, which may not be the one the visitor picked in the header's
// chooser (wallet.js). wallet.js publishes its connection as
// `window.hubWalletSession`: the chosen provider, account and chain, and an
// epoch that changes whenever any of them does (connect, disconnect, another
// wallet, another account or chain). Until it has run, or on a page without
// the header, `window.ethereum` stands in, as before.
//
// Kept apart from wallet.js on purpose: wallet.js mounts the header when it
// is evaluated, and the page loads it with a version tag, so importing it
// from another module would mount the header twice.

const NO_WALLET = "No wallet is connected. Press Connect in the header first.";
export const WALLET_CHANGED = "Your wallet connection changed, so this step stopped and nothing more was asked of your wallet. Anything your wallet already sent is unaffected; check it there, then try again.";
/** Requests that act for the visitor. Their answer is kept even if the connection changes while the wallet is open: the wallet has done it. */
const ACTS = new Set(["eth_sendTransaction", "wallet_sendCalls", "eth_signTypedData_v4", "personal_sign", "eth_sign"]);

function session(win) {
  if (win && "hubWalletSession" in win) return win.hubWalletSession ?? { provider: null, epoch: 0 };
  return { provider: win?.ethereum ?? null, epoch: 0 };
}

/** The provider the header chose, or `window.ethereum` where it has not run. Null when there is none. */
export function chosenProvider(win) {
  return session(win).provider ?? null;
}

/**
 * The wallet as it is now, held for one operation. Every request goes to that
 * provider and no other. If the header's connection changes (disconnect,
 * another wallet, account or chain), the next request is refused, and so is
 * the answer to a check that was in flight, so a check one wallet answered
 * never leads to a request to another.
 */
export function pinWallet(win) {
  const start = session(win);
  const live = () => {
    const now = session(win);
    return now.provider === start.provider && now.epoch === start.epoch;
  };
  return {
    provider: start.provider,
    // The account the operation started on, as the header published it (absent where the header has not run).
    account: typeof start.account === "string" ? start.account.toLowerCase() : undefined,
    async request(args) {
      if (!start.provider?.request) throw new Error(NO_WALLET);
      if (!live()) throw new Error(WALLET_CHANGED);
      const result = await start.provider.request(args);
      if (!ACTS.has(args?.method) && !live()) throw new Error(WALLET_CHANGED);
      return result;
    },
  };
}

/**
 * What the flows are given: `pin()` holds the wallet for one operation; a
 * lone `request` is its own operation.
 */
export function walletProvider(win) {
  return {
    request: (args) => pinWallet(win).request(args),
    pin: () => pinWallet(win),
  };
}

/** For a flow's operation: the pinned wallet, or the provider itself where it cannot be pinned (a test's stand-in). */
export const pinned = (provider) => (typeof provider?.pin === "function" ? provider.pin() : provider);
