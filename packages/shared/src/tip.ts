import { concatHex, encodeFunctionData, numberToHex, zeroAddress } from "viem";
import { DEFAULT_FEE_BPS, feeOn } from "./fees.ts";
import { ItemType } from "./seaport.ts";
import { seaportAbi } from "./seaport-abi.ts";

type Hex = `0x${string}`;
type Json = Record<string, unknown>;

/**
 * The `transaction` object OpenSea returns from
 * `POST /api/v2/listings/fulfillment_data`. Parse the response with
 * `parseJsonLossless`: its integers do not fit in a JavaScript number.
 */
export interface FulfillmentTransaction {
  /** Function name, or a full signature such as `fulfillBasicOrder_efficient_6GL6yc((...))`. */
  function: string;
  /** Chain id. */
  chain: number | string;
  to: string;
  /** Native currency to send, in wei. */
  value: string | number | bigint;
  input_data: Json;
  /** Four attribution bytes OpenSea asks callers to append to the calldata. */
  calldata_suffix?: string | null;
}

export interface TipResult {
  transaction: FulfillmentTransaction;
  /** The listing's full price, which the fee is calculated on. */
  basisWei: bigint;
  tipWei: bigint;
  /** `native`, or the ERC-20 address the listing is priced in. */
  currency: "native" | string;
}

export class UnsupportedFulfillment extends Error {
  override name = "UnsupportedFulfillment";
}

function functionName(tx: FulfillmentTransaction): string {
  return tx.function.split("(")[0]!.trim();
}

function big(value: unknown, field: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new TypeError(
    `${field} is not an exact unsigned integer (${String(value)}). Parse OpenSea's response with parseJsonLossless.`,
  );
}

function obj(value: unknown, field: string): Json {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${field} is missing`);
  return value as Json;
}

function arr(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${field} is missing`);
  return value;
}

/**
 * Adds this hub's fee to a listing fill as a Seaport tip.
 *
 * Seaport lets whoever fills an order append payment lines the seller never
 * signed. They are paid by the filler on top of the listed price, so the
 * seller's proceeds and the order hash are unchanged and no router is needed.
 *
 * Whether OpenSea's signed zone accepts a tipped fill is the PoC's first open
 * question. This function builds the transaction that tests it.
 */
export function addTip(
  tx: FulfillmentTransaction,
  opts: { recipient: string; feeBps?: bigint },
): TipResult {
  const feeBps = opts.feeBps ?? DEFAULT_FEE_BPS;
  const name = functionName(tx);
  const input = structuredClone(tx.input_data);
  let basisWei = 0n;
  let currency: "native" | string;

  if (name === "fulfillBasicOrder" || name === "fulfillBasicOrder_efficient_6GL6yc") {
    const p = obj(input.parameters, "input_data.parameters");
    const recipients = arr(p.additionalRecipients, "parameters.additionalRecipients");
    const original = Number(big(p.totalOriginalAdditionalRecipients, "totalOriginalAdditionalRecipients"));
    if (recipients.length !== original) {
      throw new UnsupportedFulfillment("this fill already carries a tip");
    }
    basisWei = big(p.considerationAmount, "considerationAmount");
    for (const [i, r] of recipients.entries()) {
      basisWei += big(obj(r, `additionalRecipients[${i}]`).amount, `additionalRecipients[${i}].amount`);
    }
    const token = String(p.considerationToken).toLowerCase();
    currency = token === zeroAddress ? "native" : token;
    const tipWei = feeOn(basisWei, feeBps);
    if (tipWei > 0n) recipients.push({ amount: tipWei.toString(), recipient: opts.recipient });
    return finish(tx, input, basisWei, tipWei, currency);
  }

  if (name === "fulfillAdvancedOrder") {
    const advanced = obj(input.advancedOrder, "input_data.advancedOrder");
    if (big(advanced.numerator, "numerator") !== big(advanced.denominator, "denominator")) {
      throw new UnsupportedFulfillment("partial fills are not handled in the PoC");
    }
    const p = obj(advanced.parameters, "advancedOrder.parameters");
    const lines = arr(p.consideration, "parameters.consideration");
    const original = Number(big(p.totalOriginalConsiderationItems, "totalOriginalConsiderationItems"));
    if (lines.length !== original) throw new UnsupportedFulfillment("this fill already carries a tip");

    let payment: { itemType: number; token: string } | undefined;
    for (const [i, raw] of lines.entries()) {
      const line = obj(raw, `consideration[${i}]`);
      const itemType = Number(line.itemType);
      if (itemType !== ItemType.NATIVE && itemType !== ItemType.ERC20) {
        // A consideration that includes an NFT means the order is a bid being accepted.
        throw new UnsupportedFulfillment("only listings can be tipped; this order pays out an NFT");
      }
      const token = String(line.token).toLowerCase();
      if (payment && (payment.itemType !== itemType || payment.token !== token)) {
        throw new UnsupportedFulfillment("listing is priced in more than one currency");
      }
      payment = { itemType, token };
      const start = big(line.startAmount, `consideration[${i}].startAmount`);
      if (start !== big(line.endAmount, `consideration[${i}].endAmount`)) {
        throw new UnsupportedFulfillment("listings whose price changes over time are not handled in the PoC");
      }
      basisWei += start;
    }
    if (!payment) throw new UnsupportedFulfillment("listing has no payment lines");
    currency = payment.itemType === ItemType.NATIVE ? "native" : payment.token;
    const tipWei = feeOn(basisWei, feeBps);
    if (tipWei > 0n) {
      lines.push({
        itemType: payment.itemType,
        token: payment.token,
        identifierOrCriteria: "0",
        startAmount: tipWei.toString(),
        endAmount: tipWei.toString(),
        recipient: opts.recipient,
      });
    }
    return finish(tx, input, basisWei, tipWei, currency);
  }

  throw new UnsupportedFulfillment(`${name} is not handled in the PoC`);
}

function finish(
  tx: FulfillmentTransaction,
  input: Json,
  basisWei: bigint,
  tipWei: bigint,
  currency: "native" | string,
): TipResult {
  const value = big(tx.value, "value") + (currency === "native" ? tipWei : 0n);
  return {
    transaction: { ...tx, input_data: input, value: value.toString() },
    basisWei,
    tipWei,
    currency,
  };
}

interface AbiParameter {
  readonly type: string;
  readonly name?: string;
  readonly components?: readonly AbiParameter[];
}

function toBytes(value: unknown, field: string): Hex {
  if (typeof value !== "string") throw new TypeError(`${field} must be a string`);
  if (value === "" || value === "0x") return "0x";
  if (/^0x[0-9a-fA-F]*$/.test(value)) return value as Hex;
  // The published spec marks byte fields as base64. Accept that form too.
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    const binary = atob(value);
    let hex = "0x";
    for (let i = 0; i < binary.length; i += 1) hex += binary.charCodeAt(i).toString(16).padStart(2, "0");
    return hex as Hex;
  }
  throw new TypeError(`${field} is neither hex nor base64`);
}

/** Converts JSON values into what viem's ABI encoder expects, by ABI type. */
export function coerceAbiValue(param: AbiParameter, value: unknown, path = param.name ?? "value"): unknown {
  if (param.type.endsWith("[]")) {
    const inner = { ...param, type: param.type.slice(0, -2) };
    return arr(value, path).map((v, i) => coerceAbiValue(inner, v, `${path}[${i}]`));
  }
  if (param.type === "tuple") {
    const source = obj(value, path);
    return Object.fromEntries(
      (param.components ?? []).map((c) => [c.name!, coerceAbiValue(c, source[c.name!], `${path}.${c.name}`)]),
    );
  }
  if (/^u?int\d*$/.test(param.type)) return big(value, path);
  if (/^bytes\d*$/.test(param.type)) return toBytes(value, path);
  if (param.type === "address") {
    if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) throw new TypeError(`${path} is not an address`);
    return value;
  }
  if (param.type === "bool") return Boolean(value);
  return value;
}

export interface ReadyTransaction {
  chainId: number;
  to: Hex;
  data: Hex;
  /** Hex wei, ready for `eth_sendTransaction`. */
  value: Hex;
}

/** ABI-encodes a fulfilment transaction so a wallet can send it. */
export function encodeFulfillment(tx: FulfillmentTransaction): ReadyTransaction {
  const name = functionName(tx);
  const fn = seaportAbi.find((f) => f.name === name && f.stateMutability === "payable");
  if (!fn) throw new UnsupportedFulfillment(`${name} is not handled in the PoC`);

  const args = fn.inputs.map((input) => coerceAbiValue(input, tx.input_data[input.name]));
  let data = encodeFunctionData({ abi: [fn], functionName: name, args } as never) as Hex;
  if (tx.calldata_suffix) data = concatHex([data, toBytes(tx.calldata_suffix, "calldata_suffix")]);

  return {
    chainId: Number(tx.chain),
    to: tx.to as Hex,
    data,
    value: numberToHex(big(tx.value, "value")),
  };
}
