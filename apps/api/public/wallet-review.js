// Independent checks at the wallet boundary. The ABI and hashing code is bundled
// at deploy time, using the same definitions as the server. Node reads the source.
import { chainOf, siteChain } from "./chains.js";
import { nftxRoutesFor } from "./nftx-routes.js";
const { checkDomain, CONDUIT, ORDER_TYPES, SEAPORT } = /** @type {typeof import("./listing-review.js")} */
  (await import(`./listing-review.js${new URL(import.meta.url).search}`));
const codec = typeof document === "undefined"
  ? await import("../src/wallet-codec.ts")
  : await import(`./wallet-codec-bundle.js${new URL(import.meta.url).search}`);

const HASH = /^0x[0-9a-f]{64}$/i;
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const UINT = /^(0|[1-9]\d{0,77})$/;
const LIMIT = 1n << 256n;
const ZERO = "0x" + "0".repeat(40);
const WETH = () => chainOf(siteChain())?.wrappedEther;
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const validRecipient = value => ADDRESS.test(value) && !same(value, ZERO);
const uint = value => (typeof value === "number" && Number.isSafeInteger(value) || typeof value === "string") && UINT.test(value) && BigInt(value) < LIMIT ? BigInt(value) : -1n;
const word = value => BigInt(value).toString(16).padStart(64, "0");
const approve = (operator, amount) => "0x095ea7b3" + word(operator) + word(amount);
const isZero = value => value === undefined || [0, "0", "0x0"].includes(value);
const need = (ok, reason) => { if (!ok) throw new Error(`The wallet request differs from your review (${reason}). Review again.`); };
export function collectionOf(base) {
  const match = new RegExp(`^/v1/collections/${siteChain()}/(0x[0-9a-f]{40})$`, "i").exec(base);
  need(match, "collection and network");
  return match[1].toLowerCase();
}

export function checkOfferPlan(plan, input, policy, now = Math.floor(Date.now() / 1000)) {
  const { buyer, collection, scope, priceWei, quantity, durationSeconds } = input;
  const a = plan?.amounts, got = plan?.scope;
  need(validRecipient(buyer) && validRecipient(collection) && plan?.route === "seaport" && plan.exchange === "Seaport 1.6"
    && typeof plan.walletEnabled === "boolean" && a && got?.kind === scope.kind, "bid");
  const price = uint(priceWei), n = uint(quantity), total = price * n;
  need(price > 0n && n >= 1n && n <= 20n && uint(a.quantity) === n && uint(a.totalWei) === total && uint(a.priceWei) === price, "price or quantity");
  const bps = uint(policy ? policy.feeBps : a.feeBps), fee = uint(a.feeWei), royalty = uint(a.royaltyWei);
  need(bps >= 0n && bps <= 100n && uint(a.feeBps) === bps && fee === price * bps / 10000n && (fee === 0n ? a.feeRecipient == null
    : validRecipient(a.feeRecipient) && (!policy || same(a.feeRecipient, policy.feeRecipient))), "marketplace fee");
  need(royalty >= 0n && royalty * 10000n <= price * 1000n && (royalty === 0n ? a.royaltyRecipient == null : validRecipient(a.royaltyRecipient))
    && uint(a.sellerWei) > 0n && uint(a.sellerWei) + fee + royalty === price, "royalty or seller proceeds");
  const end = uint(a.expiration), duration = uint(durationSeconds);
  need(duration > 0n && duration <= 30n * 86400n && end > BigInt(now) && end >= BigInt(now) + duration - 300n && end <= BigInt(now) + duration + 300n, "expiry");
  let criteriaRoot = "0";
  if (scope.kind === "token") need(n === 1n && uint(scope.tokenId) >= 0n && got.tokenId === scope.tokenId, "token");
  else if (scope.kind === "tokens") {
    const ids = plan.traitTokenIds;
    need(got.traitType === scope.traitType && got.traitValue === scope.traitValue && Array.isArray(ids) && ids.length > 0 && ids.length === got.count &&
      (scope.count == null || scope.count === got.count) && n <= BigInt(ids.length) && ids.every(id => typeof id === "string" && uint(id) >= 0n) && new Set(ids).size === ids.length, "trait token IDs");
    criteriaRoot = codec.tokenSetRoot(ids);
    need(HASH.test(got.root) && BigInt(got.root) === BigInt(criteriaRoot) && BigInt(criteriaRoot) > 0n, "trait set");
  } else need(scope.kind === "collection", "scope");
  need(uint(a.wethWei) >= 0n && WETH() && [plan.wrap, plan.approval, plan.typedData].filter(Boolean).length === 1, "wallet step");
  const shortfall = total - uint(a.wethWei);
  if (plan.wrap) {
    const tx = plan.wrap;
    need(same(tx.to, WETH()) && same(tx.data, "0xd0e30db0") && shortfall > 0n && same(tx.value, "0x" + shortfall.toString(16)), "WETH wrap");
    return;
  }
  need(shortfall <= 0n, "WETH balance");
  if (plan.approval) {
    const tx = plan.approval;
    need(same(tx.to, WETH()) && same(tx.data, approve(CONDUIT, total)) && isZero(tx.value), "WETH approval");
    return;
  }
  const typed = plan.typedData;
  checkDomain(typed, why => need(false, why));
  need(typed.primaryType === "OrderComponents" && JSON.stringify(typed.types) === JSON.stringify(ORDER_TYPES), "signature fields");
  const o = typed.message;
  need(uint(o?.salt) >= 0n && uint(o?.counter) >= 0n, "order salt or counter");
  const wanted = codec.buildOfferOrder({ chainId: siteChain(), offerer: buyer, token: collection, criteriaRoot,
    tokenId: scope.kind === "token" ? scope.tokenId : undefined, priceWei: price, quantity: Number(n),
    feeBps: bps, feeRecipient: a.feeRecipient, royalty: royalty > 0n ? { amountWei: royalty, recipient: a.royaltyRecipient } : null,
    startTime: Number(end - duration - 60n), endTime: Number(end), counter: uint(o.counter), salt: uint(o.salt) });
  need(same(codec.orderHash(o), codec.orderHash(wanted.message)), "signed bid");
}

export async function checkWrapBalance(wallet, buyer, amounts) {
  const result = await wallet.request({ method: "eth_call", params: [{ to: WETH(), data: "0x70a08231" + word(buyer) }, "latest"] });
  need(HASH.test(result) && BigInt(result) === uint(amounts.wethWei), "current WETH balance");
}

export const NFTX_ZAPS = { "nftx-v2": "0x0fc584529a2aefa997697fafacba5831fac0c22d", "nftx-v4": "0x000000144106c1bfc69fbbd04d56220e1a0a9a3c" };

export function checkPoolPurchase(tx, step, buyer, collection) {
  const chain = siteChain(), version = step.items[0].version;
  need(validRecipient(collection) && validRecipient(buyer) && same(tx.to, NFTX_ZAPS["nftx-" + version]), "pool or buyer");
  const route = nftxRoutesFor(chain, collection, "buy").find(r => r.poolId === step.poolId && r.version === version);
  need(version === "v2" ? route?.legacy === true : version === "v4" && step.poolId === "v4" && (route || chainOf(chain)?.nftxV4OnChain), "selected pool");
  need(codec.matchesPoolPurchase(tx.data, { collection, buyer, value: tx.value, tokenIds: step.tokenIds,
    poolId: step.poolId, random: step.random, poolToken: route?.poolToken, weth: WETH() }), "pool purchase");
}

async function orderCounter(wallet, maker) {
  const counter = await wallet.request({ method: "eth_call", params: [{ to: SEAPORT, data: "0xf07ec373" + word(maker) }, "latest"] });
  need(HASH.test(counter), "Seaport counter");
  return BigInt(counter).toString();
}

export async function checkPurchaseListings(wallet, data, terms) {
  let orders;
  try { orders = codec.inspectPurchaseListings(data, terms); }
  catch { throw new Error("The purchase calldata does not match the reviewed listings, buyer or payments. Request a fresh quote."); }
  // The counter is absent from Seaport calldata. Read it once per seller for this
  // check, even where one seller has supplied several listings in a cart.
  const counters = new Map();
  for (const order of orders) {
    if (!counters.has(order.offerer)) counters.set(order.offerer, orderCounter(wallet, order.offerer));
  }
  await Promise.all(orders.map(async order => {
    const counter = await counters.get(order.offerer);
    need(same(codec.orderHash({ ...order.advancedOrder.parameters, counter }), order.orderHash), "signed listing hash");
  }));
}

export function checkSalePlan(plan, option, { base, owner, tokenId }, now = Date.now() / 1000) {
  const collection = collectionOf(base), venue = option?.venue, pool = venue === "nftx-v2" || venue === "nftx-v4";
  const a = plan?.amounts, chain = siteChain();
  const version = pool ? venue.slice(-2) : null;
  const routes = pool ? nftxRoutesFor(chain, collection, "sell").filter(route => route.version === version) : [];
  need(validRecipient(owner) && uint(tokenId) >= 0n && option && plan?.venue === venue && plan.id === option.id && plan.currency === option.currency
    && Number.isSafeInteger(plan.reviewExpiresAt) && plan.reviewExpiresAt > now && plan.reviewExpiresAt <= now + 90
    && (option.expiresAt == null || option.expiresAt > now) && a, "selected sale or expiry");
  const royalty = uint(a.royaltyWei ?? "0");
  const walletProceeds = uint(a.walletProceedsWei ?? a.sellerWei);
  need([plan.approval, plan.transaction].filter(Boolean).length === 1 &&
    uint(a.sellerWei) > 0n && uint(a.minimumWei) > 0n && uint(a.hubFeeWei) >= 0n && uint(a.venueFeeWei) >= royalty &&
    royalty >= 0n && (royalty === 0n || validRecipient(a.royaltyRecipient)) &&
    uint(a.sellerWei) + uint(a.hubFeeWei) + uint(a.venueFeeWei) === uint(a.grossWei) &&
    walletProceeds >= uint(a.sellerWei) && walletProceeds <= uint(a.grossWei) && (!pool || walletProceeds === uint(a.sellerWei)), "sale proceeds");
  if (pool) {
    const supported = routes.length > 0 || version === "v4" && chainOf(chain)?.nftxV4OnChain;
    need(supported && plan.currency === "ETH" && plan.id === `nftx:${version}:bid` && uint(a.hubFeeWei) === 0n &&
      uint(a.minimumWei) <= uint(a.sellerWei) && uint(a.minimumWei) >= uint(a.sellerWei) * 99n / 100n, "pool, currency or minimum proceeds");
  } else {
    need((venue === "hub" || venue === "opensea" && chain === 1) && HASH.test(option.id) && plan.currency === "WETH" &&
      uint(a.minimumWei) === walletProceeds && uint(option.sellerWei) === uint(a.sellerWei) &&
      (venue !== "hub" || uint(option.walletProceedsWei ?? option.sellerWei) === walletProceeds), "selected offer proceeds");
  }
  const tx = plan.approval ?? plan.transaction;
  need(isZero(tx.value) && (tx.chainId === undefined || tx.chainId === chain), "transaction value or network");
  if (tx.gas !== undefined) need(!plan.approval && chain === 11155111 && venue === "nftx-v4", "sale gas");
  if (plan.approval) {
    const operators = pool ? [NFTX_ZAPS[venue]] : venue === "hub" ? [CONDUIT] : [CONDUIT, SEAPORT];
    const operator = operators.find(spender => same(tx.data, approve(spender, tokenId)));
    need(same(tx.to, collection) && operator, "one-NFT approval");
    return operator;
  }
  if (pool) {
    const terms = { version, collection, tokenId, minimum: a.minimumWei, seller: owner, weth: WETH() };
    need(same(tx.to, NFTX_ZAPS[venue]) && (version === "v4" ? codec.matchesPoolSale(tx.data, terms)
      : routes.some(route => codec.matchesPoolSale(tx.data, { ...terms, poolId: route.poolId, poolToken: route.poolToken }))), "pool sale");
    return;
  }
  need(same(tx.to, SEAPORT), "sale exchange");
  const sale = codec.inspectOpenSeaSale(tx.data, { seller: owner, collection, tokenId, priceWei: a.grossWei, feeWei: (uint(a.grossWei) - uint(a.sellerWei)).toString(), chainId: chain });
  need(sale.walletProceedsWei === walletProceeds, "payments to the selling wallet");
  need(sale.endsAt > BigInt(Math.floor(now)), "signed offer expiry");
  return sale;
}

/** Read the counter from the wallet's chain and bind the actual calldata to the selected bid. */
export async function checkSaleHash(wallet, inspected, orderHash) {
  if (!inspected?.bid) return;
  const bid = inspected.bid;
  const counter = await orderCounter(wallet, bid.offerer);
  need(same(codec.orderHash({ ...bid, counter }), orderHash), "signed offer hash");
}

export function checkCancellation(plan, kind, row, maker, base) {
  const collection = collectionOf(base), tx = kind === "withdraw" ? plan.alternative : plan.transaction;
  need(plan.route === "seaport" && plan.mode === "order" && same(plan.orderHash, row.orderHash) && plan.side === row.side
    && tx && isZero(tx.value) && (tx.chainId === undefined || tx.chainId === siteChain()), "cancel selection");
  if (kind === "withdraw") {
    const ask = row.side === "ask";
    need(same(tx.to, ask ? collection : WETH()) && same(tx.data, ask ? "0xa22cb465" + word(CONDUIT) + word(0) : approve(CONDUIT, 0)), "approval withdrawal");
  } else need(same(tx.to, SEAPORT) && codec.matchesCancel(tx.data, maker, row.orderHash), "one-order cancel");
}

/**
 * Count the selected NFT and only a pinned currency's net transfers to the recorded seller.
 * @param {string | null} [venue]
 */
export function receiptSale(receipt, { base, tokenId, owner }, currency, venue = null) {
  const logs = Array.isArray(receipt?.logs) ? receipt.logs : [];
  const transfer = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const from = "0x" + word(owner);
  const collection = collectionOf(base);
  let moved = false;
  for (const log of logs) {
    const t = log.topics;
    if (!same(log.address, collection) || t?.length !== 4 || !same(t[0], transfer) || !same(t[3], "0x" + word(tokenId))) continue;
    if (same(t[2], from)) moved = false;
    else if (same(t[1], from) && /^0x0{24}[0-9a-f]{40}$/i.test(t[2]) && BigInt(t[2]) !== 0n) moved = true;
  }
  const ether = codec.etherLogReader(logs);
  if (!moved || currency === "ETH" && !ether.readable) return { moved, receivedWei: null };
  let net = 0n, observed = false;
  for (const log of logs) {
    if (currency === "ETH" ? ether.kind(log) !== "ether" : !same(log.address, WETH())) continue;
    if (log.topics?.length !== 3 || !same(log.topics[0], transfer) || !HASH.test(log.data)) continue;
    if (same(log.topics[2], from)) { net += BigInt(log.data); observed = true; }
    if (same(log.topics[1], from)) net -= BigInt(log.data);
  }
  if (!observed && currency === "ETH" && venue === "nftx-v2" && siteChain() === 1 && ether.emitter === null) {
    return { moved, receivedWei: codec.v2ReceiptPayment(logs, NFTX_ZAPS[venue], owner) };
  }
  return { moved, receivedWei: observed && net >= 0n ? net.toString() : null };
}
