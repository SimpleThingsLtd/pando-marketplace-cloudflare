import { parseAbi, zeroHash } from "viem";
import { ItemType, type OrderComponentsJson, SEAPORT_ADDRESS } from "./seaport.ts";
import type { FulfillmentTransaction } from "./tip.ts";

/**
 * The transaction a buyer sends to fill one of this hub's own listings.
 *
 * The fee needs no tip here: it is already a payment line in the order the
 * seller signed, so filling the order pays it.
 */
export function buildNativeFill(input: {
  chainId: number;
  order: OrderComponentsJson;
  signature: string;
  /** The buyer, who also receives the NFT. */
  fulfiller: string;
}): FulfillmentTransaction {
  const { counter: _counter, ...parameters } = input.order;
  let value = 0n;
  for (const line of input.order.consideration) {
    if (line.itemType === ItemType.NATIVE) value += BigInt(line.startAmount);
  }
  return {
    function: "fulfillAdvancedOrder",
    chain: input.chainId,
    to: SEAPORT_ADDRESS,
    value: value.toString(),
    input_data: {
      advancedOrder: {
        parameters: { ...parameters, totalOriginalConsiderationItems: String(input.order.consideration.length) },
        numerator: "1",
        denominator: "1",
        signature: input.signature,
        extraData: "0x",
      },
      criteriaResolvers: [],
      // The buyer pays in the native currency, which needs no conduit.
      fulfillerConduitKey: zeroHash,
      recipient: input.fulfiller,
    },
  };
}

/** Seaport 1.6's cancel(OrderComponents[]). */
export const seaportCancelAbi = parseAbi([
  "struct OfferItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; }",
  "struct ConsiderationItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; address recipient; }",
  "struct OrderComponents { address offerer; address zone; OfferItem[] offer; ConsiderationItem[] consideration; uint8 orderType; uint256 startTime; uint256 endTime; bytes32 zoneHash; uint256 salt; bytes32 conduitKey; uint256 counter; }",
  "function cancel(OrderComponents[] orders) returns (bool cancelled)",
]);
