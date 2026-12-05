// The wallet button in every page's header.
//
// Connecting shares an address with this page and nothing more: no signature
// is asked for, nothing is sent to the server, and no transaction is built
// here. A wallet is not touched until a visitor presses Connect. Having done
// so once is remembered in this browser, so the next page can show the same
// address without asking again; Disconnect forgets it and asks the wallet to
// withdraw this site's permission.
//
// The cart's purchase review keeps its own explicit connection step.
//
// Wallets are found by EIP-6963: each installed wallet answers a request
// event with its name, icon and provider. Listening for those answers asks no
// wallet for anything. With one wallet, Connect opens it; with several,
// Connect lists them and the visitor picks one, which this browser remembers
// for showing the connection again on the next page. With none, the wallet
// at window.ethereum is used, as before. Whatever follows the connection
// (cart, listing, offers, sell, cancel) reads the chosen one through
// wallet-provider.js.


import { chainOf, siteChain } from "./chains.js";
const KEY = "nft-hub:wallet";
const CHOICE = "nft-hub:wallet-choice";
/** How many announced wallets are kept and listed, and the largest icon kept (an inline image). */
const MAX_WALLETS = 10;
const MAX_ICON = 100_000;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const short = (address) => `${address.slice(0, 6)}…${address.slice(-4)}`;
/** What went wrong, in a sentence a visitor can act on. 4001 is the wallet's code for "the person said no". */
const reason = (error) => (error?.code === 4001 ? "The request was declined in your wallet."
  : error?.code === -32002 ? "Your wallet already has a request open. Finish it there first."
    : "Your wallet did not answer. Unlock it and try again.");

/**
 * The connection's state and the three things that change it. Kept apart
 * from the page so it can be tested against a stand-in wallet.
 */
export class WalletConnection {
  /** @param {{ provider?: any, storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null, onChange?: (state: WalletConnection) => void }} [options] */
  constructor({ provider = null, storage = null, onChange = () => {} } = {}) {
    this.storage = storage;
    this.onChange = onChange;
    this.account = null;
    this.chainId = null;
    this.busy = false;
    this.notice = "";
    this.provider = null;
    // Each restore, connect, disconnect or change of wallet starts a new
    // generation. An operation whose generation has passed changes nothing
    // when its wallet finally answers.
    this.generation = 0;
    // The wallet's own events, counted: an answer requested before the latest
    // event is older than it, and the event wins (review of PR #17, finding 5).
    this.chainEvents = 0;
    this.accountEvents = 0;
    this.lastAccounts = null;
    this.setProvider(provider);
  }
  /** Starts an operation on the current wallet; `current()` is false once a newer one has started. */
  begin() {
    const generation = ++this.generation;
    const provider = this.provider;
    return { provider, current: () => generation === this.generation && provider === this.provider };
  }

  /** True when this visitor connected here before and has not disconnected since. */
  get remembered() {
    try {
      return this.storage?.getItem(KEY) === "1";
    } catch {
      return false;
    }
  }

  remember(on) {
    try {
      if (on) this.storage?.setItem(KEY, "1");
      else this.storage?.removeItem(KEY);
    } catch {
      // Storage is blocked: the connection lasts for this page only.
    }
  }

  setProvider(provider) {
    if (this.provider === provider) return;
    this.generation += 1;
    this.provider?.removeListener?.("accountsChanged", this.accountsChanged);
    this.provider?.removeListener?.("chainChanged", this.chainChanged);
    this.provider = provider ?? null;
    this.account = null;
    this.chainId = null;
    // Only a connection this page made is followed. A wallet switching
    // account before anyone pressed Connect tells this page nothing.
    this.accountsChanged = (accounts) => {
      this.accountEvents += 1;
      this.lastAccounts = accounts;
      if (!this.account) return;
      this.take(accounts);
      if (!this.account) this.remember(false);
      this.onChange(this);
    };
    this.chainChanged = (chain) => {
      this.chainEvents += 1;
      const id = Number(chain);
      this.chainId = Number.isSafeInteger(id) ? id : null;
      this.onChange(this);
    };
    this.provider?.on?.("accountsChanged", this.accountsChanged);
    this.provider?.on?.("chainChanged", this.chainChanged);
  }

  take(accounts) {
    const first = Array.isArray(accounts) ? accounts[0] : null;
    this.account = typeof first === "string" && ADDRESS.test(first) ? first.toLowerCase() : null;
  }

  /** Reads the chain from `provider` (the operation's own); a superseded read changes nothing. */
  async readChain(provider = this.provider, current = () => true) {
    const seen = this.chainEvents;
    const fresh = () => current() && seen === this.chainEvents;
    try {
      const id = Number(await provider.request({ method: "eth_chainId" }));
      if (fresh()) this.chainId = Number.isSafeInteger(id) ? id : null;
    } catch {
      if (fresh()) this.chainId = null;
    }
  }
  /** The accounts to take from an answer requested when `seen` events had arrived: the latest event's, if one came since. */
  latest(accounts, seen) {
    return seen === this.accountEvents ? accounts : this.lastAccounts;
  }

  /** Shows a remembered connection again. Never opens the wallet: eth_accounts only reports what was already granted. */
  async restore() {
    if (!this.remembered || !this.provider?.request) return;
    // Pinned to the wallet it started on. A newer connect, disconnect or
    // choice supersedes it, so a late answer changes nothing.
    const { provider, current } = this.begin();
    const seen = this.accountEvents;
    try {
      const accounts = await provider.request({ method: "eth_accounts" });
      if (!current()) return;
      this.take(this.latest(accounts, seen));
      if (this.account) await this.readChain(provider, current);
      else this.remember(false); // The permission was withdrawn in the wallet.
    } catch {
      if (!current()) return;
      this.account = null;
    }
    if (current()) this.onChange(this);
  }

  /** Asks the wallet for an account. This is the only call that opens it. */
  async connect() {
    if (this.busy) return;
    if (!this.provider?.request) {
      this.notice = "No wallet was found in this browser. Install or unlock one, then reload this page.";
      this.onChange(this);
      return;
    }
    const { provider, current } = this.begin();
    this.busy = true;
    this.notice = "";
    this.onChange(this);
    const seen = this.accountEvents;
    try {
      const accounts = await provider.request({ method: "eth_requestAccounts" });
      if (!current()) return;
      this.take(this.latest(accounts, seen));
      if (!this.account) throw new Error("no account");
      await this.readChain(provider, current);
      if (current()) this.remember(true);
    } catch (error) {
      if (!current()) return;
      this.account = null;
      this.notice = reason(error);
    } finally {
      // A superseded connect leaves the newer operation's state alone.
      if (current()) {
        this.busy = false;
        this.onChange(this);
      }
    }
  }

  /** Forgets the connection here and asks the wallet to withdraw this site's permission. Not every wallet can. */
  async disconnect() {
    this.generation += 1; // Supersedes a restore or connect still waiting on the wallet.
    const provider = this.provider;
    this.busy = false;
    this.account = null;
    this.chainId = null;
    this.notice = "";
    this.remember(false);
    this.onChange(this);
    try {
      await provider?.request?.({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] });
    } catch {
      // The wallet keeps its own list of connected sites. This page no longer reads it.
    }
  }
}

/**
 * Collects the wallets that announce themselves (EIP-6963). Adding the
 * listener and sending the request event asks no wallet for anything; each
 * installed wallet answers with its details. `onChange` runs for each new one.
 * An announcement's name, icon and identifiers come from outside the page:
 * they are checked here and escaped wherever they are shown.
 */
export function discoverWallets(win, onChange = () => {}) {
  // In the order announced. The first announcement of a uuid, and of a
  // provider, wins; a later one that conflicts is ignored, so nothing can
  // replace a wallet already listed. Two providers claiming the same rdns stay
  // two entries: an rdns is self-reported, not proof of who a wallet is.
  const found = [];
  const announced = (event) => {
    const detail = event?.detail;
    const info = detail?.info;
    if (!info || typeof detail.provider?.request !== "function" || found.length >= MAX_WALLETS) return;
    const { uuid, name, rdns, icon } = info;
    if (typeof uuid !== "string" || !uuid || typeof name !== "string" || !name.trim() || typeof rdns !== "string" || !rdns) return;
    const kept = { uuid: uuid.slice(0, 100), name: name.trim().slice(0, 60), rdns: rdns.slice(0, 100), icon: typeof icon === "string" && icon.length <= MAX_ICON ? icon : "" };
    if (found.some((wallet) => wallet.info.uuid === kept.uuid || wallet.provider === detail.provider)) return;
    found.push({ info: kept, provider: detail.provider });
    onChange();
  };
  win.addEventListener("eip6963:announceProvider", announced);
  win.dispatchEvent(new Event("eip6963:requestProvider"));
  return {
    /** Every wallet announced so far, at most MAX_WALLETS, each provider once. */
    list: () => found.slice(),
    stop: () => win.removeEventListener("eip6963:announceProvider", announced),
  };
}

/**
 * Which wallet the header uses before anyone presses Connect, and whether a
 * remembered connection may be shown again from it.
 * @param {{ announced: Array<{ info: { rdns: string }, provider: any }>, remembered?: string | null, fallback?: any }} options
 * `remembered` is the identifier (rdns) of the wallet last connected here; `fallback` is window.ethereum.
 * @returns {{ provider: any, wallet: any, choose: boolean, restore: boolean }}
 *   `choose`: Connect must list the wallets. `restore`: the provider is the one the visitor connected with.
 */
export function selectWallet({ announced, remembered = null, fallback = null }) {
  const matches = remembered ? announced.filter((wallet) => wallet.info.rdns === remembered) : [];
  const choose = announced.length > 1;
  if (matches.length === 1) return { provider: matches[0].provider, wallet: matches[0], choose, restore: true };
  // Two providers claim the remembered rdns: neither is trusted to show the connection again.
  if (matches.length > 1) return { provider: null, wallet: null, choose, restore: false };
  if (announced.length === 1) return { provider: announced[0].provider, wallet: announced[0], choose, restore: !remembered };
  // No wallet announced itself: the older window.ethereum, unless the visitor
  // connected with an announced wallet that has since gone (or not yet answered).
  if (!announced.length) return { provider: fallback ?? null, wallet: null, choose, restore: !remembered };
  // Several, and the remembered one is not among them: nothing until the visitor picks.
  return { provider: null, wallet: null, choose, restore: false };
}

/** A wallet's icon, only as an inline image (the page's policy allows data: images and nothing from elsewhere). */
const ICON = /^data:image\/(?:png|jpeg|gif|webp|svg\+xml)(?:;base64)?,/;
const iconOf = (icon) => (typeof icon === "string" && icon.length <= MAX_ICON && ICON.test(icon) ? `<img class="wallet-icon" src="${esc(icon)}" alt="" width="20" height="20">` : "");

/**
 * The list Connect opens when several wallets are installed.
 * @param {Array<{ info: { uuid: string, name: string, rdns: string, icon?: string } }>} choices
 * @param {string | null} [last] the rdns of the wallet last connected here, listed first
 */
export function walletChooser(choices, last = null) {
  // Wallets with the same name are numbered in the order they announced, so each can be told apart.
  const seen = new Map();
  const named = choices.slice(0, MAX_WALLETS).map((choice) => {
    const n = (seen.get(choice.info.name) ?? 0) + 1;
    seen.set(choice.info.name, n);
    return { ...choice, label: n > 1 ? `${choice.info.name} (${n})` : choice.info.name };
  });
  // "Last used" only when one entry claims that rdns.
  const lastOne = named.filter((choice) => choice.info.rdns === last).length === 1 ? last : null;
  const ordered = named.sort((a, b) => Number(b.info.rdns === lastOne) - Number(a.info.rdns === lastOne));
  const items = ordered.map(({ info, label }) => `<li><button class="btn wallet-choice" type="button" data-wallet-choose="${esc(info.uuid)}">${iconOf(info.icon)}<span>${esc(label)}</span>${info.rdns === lastOne ? '<span class="wallet-last">Last used</span>' : ""}</button></li>`).join("");
  return `<p class="wallet-line"><span>Choose a wallet</span></p>
<ul class="wallet-choices" aria-label="Wallets in this browser">${items}</ul>
<p class="wallet-small">Connecting shares your address with this page. It does not sign or send anything.</p>`;
}

/** The button's words. @param {{ account: string | null, busy: boolean }} state */
export function walletLabel(state) {
  if (state.account) return `<span class="wallet-address">${esc(short(state.account))}</span>`;
  return state.busy ? "Connecting…" : 'Connect<span class="wallet-long"> wallet</span>';
}

/**
 * The panel under the button.
 * @param {{ account: string | null, chainId: number | null, notice: string }} state
 * @param {{ items?: string | null, choices?: any[] | null, last?: string | null }} [options] `items` is this collection's page of the visitor's own NFTs, when the page has one; `choices` the wallets to pick from (walletChooser)
 */
export function walletMenu(state, { items = null, choices = null, last = null } = {}) {
  if (!state.account) return (choices?.length ? walletChooser(choices, last) : "") + (state.notice ? `<p class="wallet-notice" role="status">${esc(state.notice)}</p>` : "");
  const site = siteChain();
  const name = site === 1 ? "Ethereum" : `the ${chainOf(site)?.name ?? `chain ${site}`}`;
  const network = state.chainId === site ? (site === 1 ? "Ethereum" : esc(chainOf(site)?.name ?? ""))
    : `Another network${state.chainId ? ` (chain ${esc(state.chainId)})` : ""}. Everything here is on ${esc(name)}.`;
  return `<p class="wallet-line"><span>Connected</span><code>${esc(state.account)}</code></p>
<p class="wallet-line"><span>Network</span><span${state.chainId === site ? "" : ' class="wallet-warn"'}>${network}</span></p>
<div class="wallet-actions"><button class="btn" type="button" data-wallet-copy="${esc(state.account)}">Copy address</button><a class="btn" href="/w/${esc(state.account)}">My NFTs</a>${items ? `<a class="btn" href="${esc(items)}?owner=${esc(state.account)}">Your NFTs here</a>` : ""}<button class="btn" type="button" data-wallet-disconnect>Disconnect</button></div>
<p class="wallet-small">Connecting shares your address with this page. It does not sign or send anything.</p>`;
}

/** Wires the header's button and panel to the browser's wallet. */
export function mountWallet(document, window) {
  const button = document.getElementById("wallet-button");
  const menu = document.getElementById("wallet-menu");
  if (!button || !menu) return null;
  // A collection with a page of every minted NFT can show the visitor's own.
  // On a site with one collection its pages are at the root (collectionPaths in render.js).
  const one = document.body?.hasAttribute("data-one-collection") && /^\/(items|for-sale)(\/|$)/.test(window.location.pathname);
  const slug = /^\/c\/([^/]+)/.exec(window.location.pathname)?.[1];
  const items = !document.querySelector(".catalogue-nav") ? null : one ? "/items" : slug ? `/c/${slug}` : null;
  let storage = null;
  try {
    storage = window.localStorage;
  } catch {
    // Blocked: nothing is remembered.
  }
  // True while the chooser is open (several wallets, Connect pressed).
  let choosing = false;
  const open = (on) => {
    if (!on) choosing = false;
    menu.hidden = !on;
    button.setAttribute("aria-expanded", String(on));
  };
  const lastChoice = () => {
    try {
      return storage?.getItem(CHOICE) ?? null;
    } catch {
      return null;
    }
  };
  let directory = null;
  // The connection as the flows that follow it see it (wallet-provider.js).
  // The epoch moves whenever the wallet, account or chain does, so an
  // operation started on one connection stops instead of continuing on another.
  let session = Object.freeze({ provider: null, account: null, chainId: null, epoch: 0 });
  const render = (state) => {
    if (session.provider !== state.provider || session.account !== state.account || session.chainId !== state.chainId) {
      session = Object.freeze({ provider: state.provider, account: state.account, chainId: state.chainId, epoch: session.epoch + 1 });
    }
    button.innerHTML = walletLabel(state);
    button.disabled = state.busy;
    button.dataset.connected = state.account ? "1" : "0";
    button.setAttribute("aria-label", state.account ? `Wallet ${state.account}. Open wallet menu` : "Connect wallet");
    menu.innerHTML = walletMenu(state, { items, choices: choosing && !state.account ? directory?.list() : null, last: lastChoice() });
    if (!state.account) open(Boolean(state.notice) || choosing);
    document.documentElement.dataset.wallet = state.account ?? "";
    window.dispatchEvent(new CustomEvent("hub:wallet", { detail: { account: state.account, chainId: state.chainId } }));
  };
  const wallet = new WalletConnection({ provider: null, storage, onChange: render });
  // Everything that follows this connection reads the chosen wallet from here (wallet-provider.js).
  Object.defineProperty(window, "hubWalletProvider", { configurable: true, get: () => wallet.provider });
  Object.defineProperty(window, "hubWalletSession", { configurable: true, get: () => (session.provider === wallet.provider ? session : { ...session, provider: wallet.provider }) });
  const selection = () => selectWallet({ announced: directory?.list() ?? [], remembered: lastChoice(), fallback: window.ethereum ?? null });
  // Picks up the wallet to use while nobody is connected. A remembered
  // connection is shown again only from the wallet it was made with.
  let mounted = false;
  const restoreOnLoad = !document.querySelector('meta[name="wallet-restore"][content="off"]');
  const adopt = () => {
    if (!mounted) return;
    if (wallet.account || wallet.busy) return;
    const before = wallet.provider;
    const chosen = selection();
    wallet.setProvider(chosen.provider);
    if (choosing) render(wallet);
    if (restoreOnLoad && chosen.restore && wallet.provider && wallet.provider !== before) void wallet.restore();
  };
  /** @param {any} provider @param {string | null} rdns the announced wallet's identifier, or null for window.ethereum */
  const connectWith = async (provider, rdns) => {
    open(false);
    wallet.setProvider(provider);
    await wallet.connect();
    if (wallet.account) {
      try {
        // A connection through window.ethereum forgets an announced wallet remembered before.
        if (rdns) storage?.setItem(CHOICE, rdns);
        else storage?.removeItem(CHOICE);
      } catch {
        // Blocked: the choice lasts for this page only.
      }
    }
  };
  button.addEventListener("click", () => {
    if (wallet.account) return open(menu.hidden);
    if (wallet.busy) return;
    const chosen = selection();
    if (chosen.choose) {
      // Several wallets: list them. Nothing is asked of any until one is picked.
      choosing = true;
      render(wallet);
      return;
    }
    void connectWith(chosen.provider, chosen.wallet?.info.rdns ?? null);
  });
  menu.addEventListener("click", async (event) => {
    const target = event.target instanceof Element ? event.target.closest("button") : null;
    const pick = target?.getAttribute("data-wallet-choose");
    if (pick) {
      const choice = directory?.list().find((item) => item.info.uuid === pick);
      if (choice) await connectWith(choice.provider, choice.info.rdns);
      return;
    }
    if (target?.hasAttribute("data-wallet-disconnect")) {
      open(false);
      await wallet.disconnect();
    } else if (target?.dataset.walletCopy) {
      try {
        await window.navigator.clipboard.writeText(target.dataset.walletCopy);
        target.textContent = "Copied";
      } catch {
        // Clipboard access was refused. The address is on the page to select.
      }
    }
  });
  document.addEventListener("click", (event) => {
    if (!menu.hidden && event.target instanceof Node && !menu.contains(event.target) && !button.contains(event.target)) open(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !menu.hidden) {
      open(false);
      button.focus();
    }
  });
  // Some wallets announce themselves after the page has loaded.
  window.addEventListener("ethereum#initialized", adopt, { once: true });
  // Announcements made in answer to the request arrive at once; they are
  // weighed together, so no single one is asked anything before the rest have answered.
  directory = discoverWallets(window, adopt);
  render(wallet);
  mounted = true;
  adopt();
  return wallet;
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  mountWallet(document, window);
}
