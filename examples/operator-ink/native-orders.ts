import { buildNativeListing, checkNativeListing, compromisedIn, orderHash, verifyOrderSignature, type OrderComponentsJson } from "@hub/shared";
import { TransactionNotFoundError, TransactionReceiptNotFoundError, concatHex, decodeFunctionResult, encodeFunctionData, keccak256, parseEventLogs, parseAbi, toHex, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { z } from "zod";
import { cancelAbi } from "../../apps/api/src/cancel.ts";
import { thinkers } from "./config.ts";
import { approvalTx, cancelTx, exchange, fillTx, orderNamespace } from "./native-tx.ts";
import { canonical, checkCancel, checkFill, listingState, NativeRefused, ordinaryWallet, requireNative, seaportStatus, type InkHead } from "./native-chain.ts";

export const hash = z.string().regex(/^0x[0-9a-f]{64}$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform(s => s.toLowerCase() as Address)
  .refine(s => s !== zeroAddress && !compromisedIn(s).length);
const uint = z.string().regex(/^(0|[1-9]\d{0,77})$/).refine(s => BigInt(s) < 2n ** 256n);
export const draft = z.object({ maker: address, tokenId: uint, priceWei: uint.refine(s => s !== "0"),
  days: z.union([z.literal(1), z.literal(7), z.literal(30)]) }).strict();
const draftNonce = hash.optional();
const terms = draft.extend({ start: z.number().int().nonnegative().safe(), salt: uint, draftNonce });
export const submission = terms.extend({ signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/), orderHash: hash });
export const purchase = z.object({ account: address, orderHash: hash, tokenId: uint, maxValueWei: uint }).strict();
export const cancellation = purchase.pick({ account: true, orderHash: true, tokenId: true });
// Recovery accepts only the bounded, direct THINKERS_ listing shape. This input
// is used solely for cancel and receipt checks. Admission always rebuilds terms.
const item = z.object({ itemType: z.literal(2), token: z.literal(thinkers.address), identifierOrCriteria: uint,
  startAmount: z.literal("1"), endAmount: z.literal("1") }).strict();
const payment = z.object({ itemType: z.literal(0), token: z.literal(zeroAddress), identifierOrCriteria: z.literal("0"),
  startAmount: uint, endAmount: uint, recipient: address }).strict();
const components = z.object({ offerer: address, zone: z.literal(zeroAddress), offer: z.array(item).length(1),
  consideration: z.array(payment).min(1).max(3), orderType: z.literal(0), startTime: uint, endTime: uint,
  zoneHash: z.literal(zeroHash), salt: uint, conduitKey: z.literal(zeroHash), counter: uint }).strict();
export const draftCancellation = cancellation.extend({ order: components, draftNonce });
const reviewed = z.object({ block: uint, chainId: z.literal(thinkers.chainId), to: address, valueWei: uint, dataHash: hash }).strict();
const baseReceipt = z.object({ account: address, tokenId: uint, txHash: hash.refine(s => s !== zeroHash) }).strict();
export const receipt = z.discriminatedUnion("kind", [
  baseReceipt.extend({ kind: z.literal("approval"), reviewed }),
  baseReceipt.extend({ kind: z.literal("buy"), orderHash: hash, reviewed: reviewed.optional(), legacyRecovery: z.literal(true).optional(),
    signed: z.object({ order: components, signature: submission.shape.signature }).strict().optional() }),
  baseReceipt.extend({ kind: z.literal("cancel"), orderHash: hash, reviewed: reviewed.optional(), legacyRecovery: z.literal(true).optional(), order: components.optional() }),
]);
export type Fee = { feeBps: number; feeRecipient?: string };
export type NativeOrder = { order: OrderComponentsJson; signature: Hex; orderHash: Hex; priceWei: string; fee: Fee };
export type NativeBlobs = {
  insert: (row: NativeOrder) => Promise<boolean>;
  get: (id: string) => Promise<NativeOrder | null>;
  page: (after: string | null) => Promise<{ rows: NativeOrder[]; next: string | null }>;
};

export type InkGuardState = "active" | "suspended" | "closed";
export type InkExposure = { id: string; tokenId: string; counter: string };
export type NativeStore = NativeBlobs & {
  exposure: (maker: string, tokenId: string) => Promise<InkExposure[]>;
  observe: (id: string, state: InkGuardState) => Promise<InkGuardState>;
};

export const MAX_INK_ORDERS = 100;
export function inkRoomProblem(rows: { id: string; tokenId: string }[], tokenId: string): string | null {
  const match = rows.find(row => row.tokenId === tokenId);
  if (match) return `Cancel the existing signed listing for NFT #${tokenId} before continuing. Order ${match.id}.`;
  if (rows.length >= MAX_INK_ORDERS) return `One maker may have up to ${MAX_INK_ORDERS} unexpired listings. Cancel a listing first.`;
  return null;
}

async function ensureInkRoom(h: InkHead, store: NativeStore, maker: Address, tokenId: string, submitting?: string) {
  const exposure = async () => (await store.exposure(maker, tokenId)).filter(row => row.id !== submitting);
  let rows = await exposure();
  // A finalized fill, cancel or counter change frees a slot, including cancellations made elsewhere.
  const relevant = rows.length >= MAX_INK_ORDERS ? rows : rows.filter(row => row.tokenId === tokenId);
  if (relevant.length) {
    const final = await h.client.getBlock({ blockTag: "finalized" });
    requireNative(final.number !== null && final.number <= h.block, "The finalized Ink block could not be verified.");
    const calls = [
      { to: exchange, data: encodeFunctionData({ abi: cancelAbi, functionName: "getCounter", args: [maker] }) },
      ...relevant.map(row => ({ to: exchange, data: encodeFunctionData({
        abi: cancelAbi, functionName: "getOrderStatus", args: [row.id as Hex],
      }) })),
    ];
    // One RPC call at the finalized state for the whole bounded set. Only Seaport's read methods are simulated.
    const result = await h.client.request({ method: "eth_simulateV1", params: [{ blockStateCalls: [{ calls }],
      validation: false }, toHex(final.number)] } as never) as { calls: { status: string; returnData: Hex }[] }[];
    const answers = result[0]?.calls;
    requireNative(answers?.length === calls.length && answers.every(a => a.status === "0x1"), "The existing signed listings could not be verified.");
    const counter = decodeFunctionResult({ abi: cancelAbi, functionName: "getCounter", data: answers[0]!.returnData });
    const closed = relevant.filter((row, i) => {
      const status = decodeFunctionResult({ abi: cancelAbi, functionName: "getOrderStatus", data: answers[i + 1]!.returnData });
      return counter > BigInt(row.counter) || status[1] || (status[3] > 0n && status[2] >= status[3]);
    });
    requireNative((await h.client.getBlock({ blockNumber: final.number })).hash === final.hash, "The finalized Ink block changed.");
    for (const row of closed) await store.observe(row.id, "closed");
    rows = await exposure();
  }
  const problem = inkRoomProblem(rows, tokenId);
  if (problem) throw new NativeRefused(problem);
}

async function build(h: InkHead, input: z.infer<typeof terms>, fee: Fee, origin: string) {
  const { maker, tokenId, priceWei, start, days, salt } = input;
  const end = start + days * 86400;
  requireNative(start <= h.now && end > h.now && toHex(BigInt(salt), { size: 32 }).startsWith(orderNamespace(origin, input.draftNonce)),
    "The listing is expired, from another marketplace, or outside its signing period.");
  const [state] = await Promise.all([listingState(h, maker, tokenId, priceWei), ordinaryWallet(h, maker),
    fee.feeBps ? ordinaryWallet(h, fee.feeRecipient as Address) : undefined]);
  requireNative(state.owner === maker, "Only this NFT’s current owner can list it.");
  const typedData = buildNativeListing({ chainId: thinkers.chainId, token: thinkers.address, tokenId,
    priceWei: BigInt(priceWei), offerer: maker, feeBps: BigInt(fee.feeBps), feeRecipient: fee.feeRecipient ?? zeroAddress,
    royalty: state.royalty, counter: state.counter, startTime: start, endTime: end, salt: BigInt(salt), conduitKey: zeroHash });
  return { typedData, state, id: orderHash(typedData.message) };
}

export async function prepare(h: InkHead, input: z.infer<typeof draft>, fee: Fee, origin: string, store: NativeStore) {
  await ensureInkRoom(h, store, input.maker, input.tokenId);
  const draftNonce = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const salt = BigInt(concatHex([orderNamespace(origin, draftNonce), toHex(crypto.getRandomValues(new Uint8Array(16)))])).toString();
  const intent = { ...input, start: h.now, salt, draftNonce };
  const { typedData, state, id } = await build(h, intent, fee, origin);
  const status = await seaportStatus(h, id);
  requireNative(!status[1] && status[2] === 0n, "This order is already closed.");
  await checkFill(h, typedData.message, "0x", state.approved);
  return { intent, orderHash: id, typedData, fee, royaltyWei: state.royalty.amountWei.toString(),
    previousApproval: state.approval, approval: state.approved ? null : approvalTx(input.maker, input.tokenId) };
}

export async function replaySubmission(input: z.infer<typeof submission>, origin: string, store: NativeStore) {
  const row = await store.get(input.orderHash);
  if (!row) return null;
  const { order } = row;
  const salt = toHex(BigInt(input.salt), { size: 32 });
  if (row.orderHash !== input.orderHash || orderHash(order) !== input.orderHash ||
      !salt.startsWith(orderNamespace(origin, input.draftNonce)) ||
      order.offerer !== input.maker || order.offer[0]?.token !== thinkers.address ||
      order.offer[0].identifierOrCriteria !== input.tokenId || row.priceWei !== input.priceWei ||
      order.salt !== input.salt || order.startTime !== String(input.start) ||
      order.endTime !== String(input.start + input.days * 86400) || compromisedIn(JSON.stringify(order)).length ||
      !await verifyOrderSignature(thinkers.chainId, order, input.signature)) return null;
  return { orderHash: row.orderHash, added: false };
}

export async function submit(h: InkHead, input: z.infer<typeof submission>, fee: Fee, origin: string, store: NativeStore) {
  const { typedData, state, id } = await build(h, input, fee, origin);
  const order = typedData.message;
  requireNative(id === input.orderHash && !compromisedIn(JSON.stringify(order)).length &&
    await verifyOrderSignature(thinkers.chainId, order, input.signature), "This signature does not match the current Ink listing terms.");
  const status = await seaportStatus(h, id);
  requireNative(!status[1] && status[2] === 0n, "This signed order is already closed.");
  requireNative(state.approved, "Approve this NFT to Seaport before publishing the listing.");
  await ensureInkRoom(h, store, input.maker, input.tokenId, id);
  const signature = input.signature as Hex;
  await checkFill(h, order, signature, state.approved);
  await canonical(h);
  const added = await store.insert({ order, orderHash: id, signature, priceWei: input.priceWei, fee });
  return { orderHash: id, added };
}

export async function health(h: InkHead, row: NativeOrder, store: NativeStore, feeWallet?: string) {
  const { order, fee, priceWei } = row;
  if (Number(order.endTime) <= h.now) return "closed";
  const tokenId = order.offer[0]!.identifierOrCriteria;
  const [seaport, state] = await Promise.all([
    seaportStatus(h, row.orderHash), listingState(h, order.offerer as Address, tokenId, priceWei),
    ordinaryWallet(h, order.offerer as Address), fee.feeBps ? ordinaryWallet(h, fee.feeRecipient as Address) : undefined,
  ]);
  if (seaport[1] || seaport[2] !== 0n || BigInt(order.counter) !== state.counter) return "closed";
  const check = checkNativeListing(order, { collection: thinkers.address, feeBps: BigInt(fee.feeBps),
    feeRecipient: fee.feeRecipient ?? zeroAddress, royalty: state.royalty, nowSeconds: h.now });
  const previousFee = feeWallet !== undefined && fee.feeBps > 0 && fee.feeRecipient?.toLowerCase() !== feeWallet;
  const active = !previousFee && check.ok && check.priceWei.toString() === priceWei && state.owner === order.offerer && state.approved;
  await canonical(h);
  return store.observe(row.orderHash, active ? "active" : "suspended");
}

export async function fromStore(store: NativeStore, input: { orderHash: string; tokenId: string }) {
  const row = await store.get(input.orderHash);
  requireNative(row && row.orderHash === input.orderHash && orderHash(row.order) === row.orderHash &&
    row.order.offer[0]?.identifierOrCriteria === input.tokenId && row.order.offer[0].token === thinkers.address &&
    row.order.conduitKey === zeroHash && row.order.zoneHash === zeroHash, "No matching local listing.");
  return row;
}

export async function buy(h: InkHead, input: z.infer<typeof purchase>, store: NativeStore, feeWallet?: string) {
  const row = await fromStore(store, input);
  requireNative(row.order.offerer !== input.account && BigInt(row.priceWei) <= BigInt(input.maxValueWei), "Check the buyer and the reviewed ETH limit.");
  requireNative(await health(h, row, store, feeWallet) === "active", "This listing is no longer available.");
  const [, balance] = await Promise.all([ordinaryWallet(h, input.account),
    h.client.getBalance({ address: input.account, blockNumber: h.block })]);
  requireNative(balance > BigInt(row.priceWei), "The buyer needs ETH for the price and Ink gas.");
  const tx = fillTx(row.order, row.signature, input.account);
  await checkFill(h, row.order, row.signature, true, input.account);
  // Estimate from the actual funded account. The node applies its OP fee rules.
  const gasPrice = await h.client.getGasPrice();
  const gas = await h.client.estimateGas({ account: input.account, to: tx.to, data: tx.data, value: BigInt(tx.value), gasPrice, blockNumber: h.block });
  requireNative(gas > 0n && gasPrice > 0n && balance >= BigInt(tx.value) + gas * gasPrice, "The buyer needs ETH for the price and Ink gas.");
  // Apply the RPC's transaction validation to this buyer at a real gas price,
  // without funding, fee or base-fee overrides.
  const verified = await h.client.request({ method: "eth_simulateV1", params: [{
    blockStateCalls: [{ calls: [{ ...tx, gas: toHex(gas), gasPrice: toHex(gasPrice) }] }], validation: true,
  }, toHex(h.block)] } as never) as { calls: { status: string; returnData: Hex }[] }[];
  requireNative(verified[0]?.calls[0]?.status === "0x1" && BigInt(verified[0].calls[0].returnData) === 1n,
    "The funded buyer transaction failed Ink RPC validation.");
  return { transaction: tx, gas: gas.toString(), gasPriceWei: gasPrice.toString(), orderHash: row.orderHash,
    listing: row };
}
export async function cancel(h: InkHead, input: z.infer<typeof cancellation>, store: NativeStore) {
  const row = await fromStore(store, input);
  const { signature: _signature, ...listing } = row;
  return { transaction: await reviewCancel(h, row.order, input.account), orderHash: row.orderHash, listing };
}
function recoveredOrder(input: z.infer<typeof cancellation>, order: OrderComponentsJson) {
  requireNative(orderHash(order) === input.orderHash && order.offer[0]?.identifierOrCriteria === input.tokenId,
    "Saved order differs from the reviewed order hash or token.");
  return order;
}
async function reviewCancel(h: InkHead, order: OrderComponentsJson, account: Address) {
  requireNative(order.offerer === account, "Only this listing’s maker can cancel it.");
  await ordinaryWallet(h, account);
  const status = await seaportStatus(h, orderHash(order));
  requireNative(!status[1] && status[2] === 0n, "This order was already filled or cancelled.");
  return checkCancel(h, order);
}
export async function cancelDraft(h: InkHead, input: z.infer<typeof draftCancellation>, origin: string) {
  const order = recoveredOrder(input, input.order);
  requireNative(toHex(BigInt(order.salt), { size: 32 }).startsWith(orderNamespace(origin, input.draftNonce)), "The draft belongs to a different marketplace.");
  return { transaction: await reviewCancel(h, order, input.account), orderHash: input.orderHash };
}

const ownership = parseAbi(["function ownerOf(uint256) view returns(address)"]);
const events = parseAbi([
  "event Approval(address indexed owner,address indexed approved,uint256 indexed id)",
  "event Transfer(address indexed from,address indexed to,uint256 indexed id)",
  "event OrderCancelled(bytes32 orderHash,address indexed offerer,address indexed zone)",
  "event OrderFulfilled(bytes32 orderHash,address indexed offerer,address indexed zone,address recipient,(uint8 itemType,address token,uint256 identifier,uint256 amount)[] offer,(uint8 itemType,address token,uint256 identifier,uint256 amount,address recipient)[] consideration)",
]);
export async function confirm(h: InkHead, input: z.infer<typeof receipt>, store: NativeStore) {
  let order: OrderComponentsJson | undefined;
  let expected;
  if (input.kind === "approval") {
    expected = approvalTx(input.account, input.tokenId);
  } else if (input.kind === "buy") {
    const signed = input.signed ?? await fromStore(store, input);
    order = recoveredOrder(input, signed.order);
    requireNative(order.offerer !== input.account && await verifyOrderSignature(thinkers.chainId, order, signed.signature),
      "The recovery order does not match the Ink seller signature or buyer.");
    expected = fillTx(order, signed.signature as Hex, input.account);
  } else {
    order = input.order ? recoveredOrder(input, input.order) : (await fromStore(store, input)).order;
    requireNative(order.offerer === input.account, "The recovery account must be the maker.");
    expected = cancelTx(order);
  }
  const review = input.reviewed;
  requireNative(!review || (review.to === expected.to.toLowerCase() && BigInt(review.valueWei) === BigInt(expected.value) && review.dataHash === keccak256(expected.data)),
    "Saved transaction terms differ from this action.");
  const txHash = input.txHash as Hex;
  let tx, mined;
  try {
    [tx, mined] = await Promise.all([h.client.getTransaction({ hash: txHash }), h.client.getTransactionReceipt({ hash: txHash })]);
  } catch (error) {
    if ((review || ("legacyRecovery" in input && input.legacyRecovery)) &&
      (error instanceof TransactionNotFoundError || error instanceof TransactionReceiptNotFoundError))
      return { confirmed: false, outcome: "pending" as const, txHash };
    throw error;
  }
  requireNative(tx.hash === txHash && mined.transactionHash === txHash && tx.chainId === thinkers.chainId &&
    mined.from.toLowerCase() === input.account && tx.from.toLowerCase() === input.account &&
    mined.to?.toLowerCase() === expected.to.toLowerCase() && tx.to?.toLowerCase() === expected.to.toLowerCase() &&
    tx.value === BigInt(expected.value) && tx.input.toLowerCase() === expected.data.toLowerCase() &&
    typeof mined.blockHash === "string" && mined.blockHash !== zeroHash && tx.blockHash === mined.blockHash && tx.blockNumber === mined.blockNumber && mined.blockNumber <= h.block &&
    (!review || mined.blockNumber > BigInt(review.block)) &&
    (await h.client.getBlock({ blockNumber: mined.blockNumber })).hash === mined.blockHash, "The receipt does not confirm the reviewed transaction.");
  if (mined.status === "reverted") {
    requireNative(review || ("legacyRecovery" in input && input.legacyRecovery), "The reviewed transaction reverted on Ink.");
    return { confirmed: false, outcome: "reverted" as const, txHash };
  }
  requireNative(mined.status === "success", "The receipt has no recognized execution status.");
  const logs = mined.logs.filter(l => l.address.toLowerCase() === exchange);
  if (input.kind === "approval") {
    const approvals = parseEventLogs({ abi: events, eventName: "Approval", logs: mined.logs.filter(l => l.address.toLowerCase() === thinkers.address) });
    requireNative(approvals.length === 1 && approvals[0]!.args.owner.toLowerCase() === input.account &&
      approvals[0]!.args.approved.toLowerCase() === exchange && approvals[0]!.args.id === BigInt(input.tokenId),
      "The receipt lacks the reviewed token approval.");
  } else if (input.kind === "buy") {
    requireNative(order, "Missing recovered purchase order.");
    const lines = order.consideration;
    const owner = await h.client.readContract({ address: thinkers.address, abi: ownership, functionName: "ownerOf",
      args: [BigInt(input.tokenId)], blockNumber: mined.blockNumber });
    requireNative(owner.toLowerCase() === input.account, "The buyer did not hold this NFT at the end of the receipt block.");
    const transfers = parseEventLogs({ abi: events, eventName: "Transfer", logs: mined.logs.filter(l => l.address.toLowerCase() === thinkers.address) });
    const fills = parseEventLogs({ abi: events, eventName: "OrderFulfilled", logs });
    const fill = fills[0]?.args;
    const nft = fill?.offer[0];
    requireNative(fills.length === 1 && transfers.length === 1 && transfers[0]!.args.id === BigInt(input.tokenId) &&
      transfers[0]!.args.from.toLowerCase() === order.offerer && transfers[0]!.args.to.toLowerCase() === input.account &&
      fill?.orderHash === input.orderHash && fill.offerer.toLowerCase() === order.offerer && fill.zone === zeroAddress &&
      fill.recipient.toLowerCase() === input.account && fill.offer.length === 1 && nft?.itemType === 2 &&
      nft.token.toLowerCase() === thinkers.address && nft.identifier === BigInt(input.tokenId) && nft.amount === 1n &&
      fill.consideration.length === lines.length && fill.consideration.every((line,i) =>
        line.itemType === 0 && line.token === zeroAddress && line.identifier === 0n && line.amount.toString() === lines[i]!.startAmount &&
        line.recipient.toLowerCase() === lines[i]!.recipient.toLowerCase()), "The receipt lacks the expected delivery and Seaport payments.");
  } else {
    const [event] = parseEventLogs({ abi: events, eventName: "OrderCancelled", logs });
    requireNative(event?.args.orderHash === input.orderHash && event.args.offerer.toLowerCase() === input.account && event.args.zone === zeroAddress, "The receipt lacks the expected Seaport cancellation.");
  }
  return { confirmed: true, outcome: "confirmed" as const, txHash, receiptBlock: mined.blockNumber.toString() };
}
