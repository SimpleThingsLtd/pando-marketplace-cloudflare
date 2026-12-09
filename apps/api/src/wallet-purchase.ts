import { decodeFunctionData, encodeFunctionData, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { buildSeaportCartCall, fulfillmentToCartOrder } from "../../../packages/shared/src/seaport-cart.ts";
import { seaportAbi } from "../../../packages/shared/src/seaport-abi.ts";
import { OPENSEA_CONDUIT_KEY, SEAPORT_ADDRESS } from "../../../packages/shared/src/seaport.ts";
import { encodeFulfillment } from "../../../packages/shared/src/tip.ts";
import { purchasesAbi } from "./purchase-abi.ts";

interface Listing {
  source: "opensea" | "native";
  tokenId: string;
  orderHash: string;
  priceWei: string;
  listingSplit?: {
    sellerWei: string; hubFeeWei: string; feeRecipient: string | null;
    royaltyWei: string; royaltyRecipient: string | null;
  } | null;
}

function requirePurchase(valid: unknown): asserts valid {
  if (!valid) throw new Error("The purchase calldata differs from the selected listings or their payments. Review the cart again.");
}

const knownConduit = (key: string) => key === zeroHash || key.toLowerCase() === OPENSEA_CONDUIT_KEY;
const signedZone = "0x000056f7000000ece9003ca63978907a00ffd100";

/** Unpack the calldata independently of the quote JSON. Return the actual signed
 * terms so the wallet can bind each order to its selected hash and current counter. */
export function inspectPurchaseListings(data: Hex, terms: {
  chainId: number; buyer: Address; collection: Address; value: string; expiresAt: number; cart: boolean; listings: Listing[];
}) {
  const { chainId, buyer, collection, listings } = terms;
  const decoded = decodeFunctionData({ abi: seaportAbi, data });
  const checkListing = (row: Listing, name: string, input: Record<string, unknown>, buyerConduit: string) => {
    const fill = { chain: chainId, to: SEAPORT_ADDRESS, value: row.priceWei, function: name, input_data: input };
    const order = fulfillmentToCartOrder(fill, { chainId, collection, tokenId: row.tokenId, buyer, orderHash: row.orderHash });
    const p = order.advancedOrder.parameters;
    requirePurchase(order.offerer !== zeroAddress && order.offerer !== buyer.toLowerCase() && knownConduit(buyerConduit) &&
      knownConduit(p.conduitKey) && BigInt(p.startTime) < BigInt(p.endTime) && BigInt(terms.expiresAt) <= BigInt(p.endTime) * 1000n);
    if (row.source === "native") {
      requirePurchase(name === "fulfillAdvancedOrder" && buyerConduit === zeroHash && p.orderType === 0 && p.zone === zeroAddress &&
        p.zoneHash === zeroHash && order.advancedOrder.extraData === "0x");
      const split = row.listingSplit;
      requirePurchase(split);
      const payments = [[order.offerer, split.sellerWei], [split.feeRecipient, split.hubFeeWei], [split.royaltyRecipient, split.royaltyWei]]
        .filter(([, amount]) => BigInt(amount!) > 0n);
      requirePurchase(payments.length === order.payments.length && order.payments.every((line, i) =>
        line.recipient === payments[i]![0]?.toLowerCase() && line.amountWei === BigInt(payments[i]![1]!)));
    } else {
      requirePurchase(chainId === 1 && (p.zone === signedZone || (p.orderType < 2 && p.zone === zeroAddress)));
    }
    return { order, fill };
  };
  if (terms.cart) {
    requirePurchase(decoded.functionName === "fulfillAvailableAdvancedOrders");
    const [advanced, criteriaResolvers, , , fulfillerConduitKey, recipient] = decoded.args;
    requirePurchase(advanced.length === listings.length && listings.length > 0 && listings.length <= 20);
    const orders = advanced.map((advancedOrder, i) => checkListing(listings[i]!, "fulfillAdvancedOrder",
      { advancedOrder, criteriaResolvers, fulfillerConduitKey, recipient }, fulfillerConduitKey).order);
    // Rebuild every fulfillment component, the recipient, the empty criteria and
    // the exact maximumFulfilled. A stale selection may already have been dropped.
    const rebuilt = buildSeaportCartCall({ chainId, buyer, orders });
    requirePurchase(rebuilt.totalValueWei === BigInt(terms.value) && rebuilt.ready.data === data.toLowerCase());
    return orders;
  }
  requirePurchase(listings.length === 1 && BigInt(listings[0]!.priceWei) === BigInt(terms.value));
  const name = decoded.functionName;
  requirePurchase(name === "fulfillAdvancedOrder" || name === "fulfillBasicOrder" || name === "fulfillBasicOrder_efficient_6GL6yc");
  let input: Record<string, unknown>, key: string;
  if (decoded.functionName === "fulfillAdvancedOrder") {
    const [advancedOrder, criteriaResolvers, fulfillerConduitKey, recipient] = decoded.args;
    key = fulfillerConduitKey;
    input = { advancedOrder, criteriaResolvers, fulfillerConduitKey, recipient };
  } else {
    const [parameters] = decoded.args;
    key = parameters.fulfillerConduitKey;
    input = { parameters };
  }
  const { order, fill } = checkListing(listings[0]!, name, input, key);
  const canonical = encodeFulfillment(fill).data;
  const actual = data.toLowerCase();
  // OpenSea can attach its four attribution bytes to a direct fill.
  requirePurchase(actual === canonical || (listings[0]!.source === "opensea" && actual.startsWith(canonical) && actual.length === canonical.length + 8));
  return [order];
}

/** V4 delivers to msg.sender. V2 takes an explicit recipient and a two-token swap path. */
export function matchesPoolPurchase(data: Hex, terms: {
  poolId: string; collection: Address; tokenIds: string[]; value: string; buyer: Address;
  random?: number; weth?: Address; poolToken?: Address;
}) {
  const ids = terms.tokenIds.map(BigInt);
  if (terms.poolId === "v4" && terms.random === undefined && ids.length > 0) {
    return data.toLowerCase() === encodeFunctionData({ abi: purchasesAbi, functionName: "redeemFloorWithETH",
      args: [terms.collection, ids, BigInt(terms.value)] });
  }
  if (!/^v2-\d+$/.test(terms.poolId) || !terms.weth || !terms.poolToken || (terms.random === undefined) !== (ids.length > 0)) return false;
  return data.toLowerCase() === encodeFunctionData({ abi: purchasesAbi, functionName: "buyAndRedeem",
    args: [BigInt(terms.poolId.slice(3)), BigInt(terms.random ?? ids.length), ids, [terms.weth, terms.poolToken], terms.buyer] });
}
