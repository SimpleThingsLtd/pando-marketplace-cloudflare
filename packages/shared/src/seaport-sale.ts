import { concatHex, decodeFunctionData, encodeFunctionData, keccak256, toHex, zeroAddress, zeroHash, type Hex } from "viem";
import { matchAbi, matchParameters, WETH_ADDRESS } from "./offer.ts";
import { OPENSEA_CONDUIT_KEY, type OrderComponentsJson } from "./seaport.ts";
import { seaportAbi } from "./seaport-abi.ts";

const saleAbi = [...matchAbi, ...seaportAbi];
const signedZone = "0x000056f7000000ece9003ca63978907a00ffd100";

function requireSale(value: unknown): asserts value {
  if (!value) throw new Error("The Seaport sale differs from the selected NFT, offer or proceeds.");
}

type Parameters = ReturnType<typeof matchParameters>;
type Order = { parameters: Parameters; numerator: bigint; denominator: bigint; signature: Hex; extraData: Hex };
type Resolver = { orderIndex: bigint; side: number; index: bigint; identifier: bigint; criteriaProof: readonly Hex[] };
type SaleTerms = { seller: string; collection: string; tokenId: string; priceWei: string; feeWei: string; chainId?: number };

/** Check the actual ABI bytes, including every seller obligation, before simulation or wallet review. */
export function inspectOpenSeaSale(data: Hex, terms: SaleTerms) {
  const decoded = decodeFunctionData({ abi: saleAbi, data });
  const canonical = encodeFunctionData({ abi: saleAbi, functionName: decoded.functionName, args: decoded.args } as never);
  const bytes = data.toLowerCase();
  requireSale(bytes === canonical || (bytes.startsWith(canonical) && bytes.length === canonical.length + 8));
  const seller = terms.seller.toLowerCase(), token = terms.collection.toLowerCase(), id = BigInt(terms.tokenId);
  const gross = BigInt(terms.priceWei), fees = BigInt(terms.feeWei);
  const weth = WETH_ADDRESS[terms.chainId ?? 1]?.toLowerCase();
  requireSale(weth && fees >= 0n && gross > fees);
  const knownKey = (key: string) => key.toLowerCase() === OPENSEA_CONDUIT_KEY || key === zeroHash;
  const checkCommon = (p: Parameters) => {
    requireSale(p.orderType < 4 && (p.zone.toLowerCase() === signedZone || (p.zone === zeroAddress && p.orderType < 2)) &&
      knownKey(p.conduitKey) && BigInt(p.consideration.length) === p.totalOriginalConsiderationItems && p.startTime < p.endTime);
  };
  const exactWeth = (line: Parameters["offer"][number]) => line.itemType === 1 && line.token.toLowerCase() === weth &&
    line.identifierOrCriteria === 0n && line.startAmount > 0n && line.startAmount === line.endAmount;
  let order: Order, resolvers: readonly Resolver[] = [], bidIndex = 0;
  let mirror: Order | undefined;
  let endsAt: bigint | undefined;
  if (decoded.functionName === "fulfillBasicOrder" || decoded.functionName === "fulfillBasicOrder_efficient_6GL6yc") {
    const [p] = decoded.args;
    // BasicOrderType 16–19 is ERC20 offered for ERC721. Additional recipients are paid from the offered WETH.
    requireSale(p.basicOrderType >= 16 && p.basicOrderType < 20 && p.considerationToken.toLowerCase() === token &&
      p.considerationIdentifier === id && p.considerationAmount === 1n && p.offerToken.toLowerCase() === weth &&
      p.offerIdentifier === 0n && p.offerAmount === gross && knownKey(p.fulfillerConduitKey) &&
      p.totalOriginalAdditionalRecipients === BigInt(p.additionalRecipients.length));
    const payment = { itemType: 1, token: p.offerToken, identifierOrCriteria: 0n, startAmount: gross, endAmount: gross };
    const nft = { itemType: 2, token: p.considerationToken, identifierOrCriteria: id, startAmount: 1n, endAmount: 1n, recipient: p.offerer };
    order = { numerator: 1n, denominator: 1n, signature: p.signature, extraData: "0x", parameters: {
      offerer: p.offerer, zone: p.zone, offer: [payment], consideration: [nft, ...p.additionalRecipients.map(r =>
        ({ ...payment, startAmount: r.amount, endAmount: r.amount, recipient: r.recipient }))],
      orderType: p.basicOrderType % 4, startTime: p.startTime, endTime: p.endTime, zoneHash: p.zoneHash, salt: p.salt,
      conduitKey: p.offererConduitKey, totalOriginalConsiderationItems: p.totalOriginalAdditionalRecipients + 1n,
    } };
  } else if (decoded.functionName === "fulfillAdvancedOrder") {
    const [advanced, criteria, key, recipient] = decoded.args;
    requireSale(knownKey(key) && [seller, zeroAddress].includes(recipient.toLowerCase()));
    order = advanced as Order;
    resolvers = criteria;
  } else if (decoded.functionName === "matchAdvancedOrders") {
    const [orders, criteria, fulfillments, recipient] = decoded.args;
    requireSale(orders.length === 2 && [seller, zeroAddress].includes(recipient.toLowerCase()));
    bidIndex = orders.findIndex(o => o.parameters.offerer.toLowerCase() !== seller);
    requireSale(bidIndex >= 0);
    order = orders[bidIndex]! as Order;
    const mirrorIndex = 1 - bidIndex;
    mirror = orders[mirrorIndex]! as Order;
    const p = mirror.parameters, item = p.offer[0];
    checkCommon(p);
    requireSale(p.offerer.toLowerCase() === seller && p.zone === zeroAddress && p.orderType === 0 && p.zoneHash === zeroHash &&
      mirror.numerator === 1n && mirror.denominator === 1n && mirror.signature === "0x" && mirror.extraData === "0x" &&
      p.offer.length === 1 && item?.itemType === 2 && item.token.toLowerCase() === token &&
      item.identifierOrCriteria === id && item.startAmount === 1n && item.endAmount === 1n &&
      p.consideration.length <= 1 && p.consideration.every(l => exactWeth(l) && l.recipient.toLowerCase() === seller && l.startAmount === gross - fees));
    endsAt = p.endTime;
    resolvers = criteria;
    // Each consideration item must be sourced exactly once, from the matching NFT or the bid's WETH.
    const filled = new Set<string>();
    for (const f of fulfillments) {
      requireSale(f.offerComponents.length === 1 && f.considerationComponents.length > 0);
      const source = f.offerComponents[0]!;
      requireSale(source.itemIndex === 0n && (source.orderIndex === BigInt(bidIndex) || source.orderIndex === BigInt(mirrorIndex)));
      for (const dest of f.considerationComponents) {
        const destOrder = orders[Number(dest.orderIndex)];
        const line = destOrder?.parameters.consideration[Number(dest.itemIndex)];
        const key = dest.orderIndex + "/" + dest.itemIndex;
        requireSale(line && !filled.has(key) && ((line.itemType === 1) === (source.orderIndex === BigInt(bidIndex))));
        filled.add(key);
      }
    }
    requireSale(filled.size === order.parameters.consideration.length + p.consideration.length);
  } else return requireSale(false) as never;

  const p = order.parameters;
  checkCommon(p);
  requireSale(p.offerer !== zeroAddress && p.offerer.toLowerCase() !== seller && p.offer.length === 1 && exactWeth(p.offer[0]!) &&
    order.numerator > 0n && order.denominator >= order.numerator &&
    (order.denominator === order.numerator || (p.orderType & 1) === 1));
  requireSale(p.offer[0]!.startAmount * order.numerator === gross * order.denominator);
  const nftIndex = p.consideration.findIndex(i => i.itemType === 2 || i.itemType === 4);
  const nft = p.consideration[nftIndex];
  requireSale(nft && nft.token.toLowerCase() === token && nft.recipient.toLowerCase() === p.offerer.toLowerCase() &&
    nft.startAmount === nft.endAmount && nft.startAmount * order.numerator === order.denominator);
  let feeTotal = 0n, feesToSeller = 0n;
  for (const [index, line] of p.consideration.entries()) {
    if (index === nftIndex) continue;
    requireSale(exactWeth(line) && line.recipient !== zeroAddress &&
      line.startAmount * order.numerator % order.denominator === 0n);
    const amount = line.startAmount * order.numerator / order.denominator;
    feeTotal += amount;
    if (line.recipient.toLowerCase() === seller) feesToSeller += amount;
  }
  requireSale(feeTotal === fees);
  if (nft.itemType === 2) requireSale(nft.identifierOrCriteria === id && resolvers.length === 0);
  else {
    const r = resolvers[0];
    requireSale(resolvers.length === 1 && r && r.orderIndex === BigInt(bidIndex) && r.side === 1 && r.index === BigInt(nftIndex) && r.identifier === id);
    if (nft.identifierOrCriteria === 0n) requireSale(r.criteriaProof.length === 0);
    else {
      let node = keccak256(toHex(id, { size: 32 }));
      for (const sibling of r.criteriaProof) node = keccak256(concatHex(BigInt(node) < BigInt(sibling) ? [node, sibling] : [sibling, node]));
      requireSale(BigInt(node) === nft.identifierOrCriteria);
    }
  }
  const item = (i: Parameters["offer"][number]) => ({ itemType: i.itemType, token: i.token, identifierOrCriteria: String(i.identifierOrCriteria),
    startAmount: String(i.startAmount), endAmount: String(i.endAmount) });
  const bid: Omit<OrderComponentsJson, "counter"> = { offerer: p.offerer, zone: p.zone, offer: p.offer.map(item),
    consideration: p.consideration.map(l => ({ ...item(l), recipient: l.recipient })), orderType: p.orderType,
    startTime: String(p.startTime), endTime: String(p.endTime), zoneHash: p.zoneHash, salt: String(p.salt), conduitKey: p.conduitKey };
  return { bid, endsAt: endsAt && endsAt < p.endTime ? endsAt : p.endTime, walletProceedsWei: gross - feeTotal + feesToSeller };
}
