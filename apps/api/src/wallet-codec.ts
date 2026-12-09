// Bundled for the browser so the page checks the bytes with the same Seaport
// definitions used by the book. All functions are local, without a provider.
import { decodeEventLog, decodeFunctionData, encodeFunctionData, parseAbi, toEventSelector, type Hex } from 'viem';
import { seaportCancelAbi } from '../../../packages/shared/src/fill.ts';
import { orderHash } from '../../../packages/shared/src/seaport.ts';
export { buildOfferOrder, tokenSetRoot } from '../../../packages/shared/src/offer.ts';
export { orderHash } from '../../../packages/shared/src/seaport.ts';
export { inspectOpenSeaSale } from '../../../packages/shared/src/seaport-sale.ts';
export { inspectPurchaseListings, matchesPoolPurchase } from './wallet-purchase.ts';
export { checkInkWalletPurchase } from "../../../examples/operator-ink/purchase.ts";
export { etherLogReader } from './ether-logs.ts';

export function matchesCancel(data: Hex, maker: string, hash: string): boolean {
  try {
    const decoded = decodeFunctionData({ abi: seaportCancelAbi, data });
    const orders = decoded.args[0];
    if (decoded.functionName !== 'cancel' || orders.length !== 1 || orders[0]!.offerer.toLowerCase() !== maker.toLowerCase()) return false;
    if (encodeFunctionData({ abi: seaportCancelAbi, functionName: 'cancel', args: [orders] }).toLowerCase() !== data.toLowerCase()) return false;
    const order = JSON.parse(JSON.stringify(orders[0], (_, value) => typeof value === 'bigint' ? value.toString() : value));
    return orderHash(order).toLowerCase() === hash.toLowerCase();
  } catch { return false; }
}

export function matchesPoolSale(data: Hex, terms: { version: string; collection: Hex; tokenId: string; minimum: string; seller: Hex; weth: Hex; poolId?: string; poolToken?: Hex }) {
  const { version, tokenId, minimum, collection, seller, weth, poolId, poolToken } = terms;
  const ids = [BigInt(tokenId)], min = BigInt(minimum);
  if (version === 'v4') return data.toLowerCase() === encodeFunctionData({ abi: poolAbi, functionName: 'sellNFTForETH', args: [collection, ids, min] });
  if (!poolToken || !poolId || !/^v2-\d+$/.test(poolId)) return false;
  return data.toLowerCase() === encodeFunctionData({ abi: poolAbi, functionName: 'mintAndSell721', args: [BigInt(poolId.slice(3)), ids, min, [poolToken, weth], seller] });
}

const poolAbi = parseAbi([
  'function sellNFTForETH(address collection, uint256[] tokenIds, uint256 minETHReceived)',
  'function mintAndSell721(uint256 vaultId, uint256[] ids, uint256 minEthOut, address[] path, address to)',
]);

const v2SaleEvent = parseAbi(["event Sell(uint256 count,uint256 ethReceived,address to)"]);
const v2SaleTopic = toEventSelector("Sell(uint256,uint256,address)");

/** Mainnet receipts before EIP-7708 still record the V2 Zap's actual payment. */
export function v2ReceiptPayment(logs: {address: string; topics: [Hex, ...Hex[]]; data: Hex}[], zap: string, seller: string) {
  const events = logs.filter(log => log.address?.toLowerCase() === zap && log.topics?.[0]?.toLowerCase() === v2SaleTopic);
  if (events.length !== 1) return null;
  try {
    const { args } = decodeEventLog({ abi: v2SaleEvent, ...events[0]! });
    return args.count === 1n && args.to.toLowerCase() === seller.toLowerCase() ? args.ethReceived.toString() : null;
  } catch { return null; }
}
