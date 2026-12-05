// The provider advertises its reviewed custodians. Never infer a vault from an address
// seen in the market's live feed, or from a row in the paid response.
export const inventoryKind = 'vault-inventory';
const custody = value => typeof value === 'string' && /^0x[0-9a-f]{40}$/.test(value) && !/^0x0{40}$/.test(value);
const venue = value => value === 'nftx-v2' || value === 'nftx-v4';
export const tokenId = value => typeof value === 'string' && /^(0|[1-9]\d{0,77})$/.test(value) && BigInt(value) < 2n ** 256n;

export function inventoryCapability(body, address, chainId) {
  const cap = body?.vaultInventory;
  if (body?.chainId !== chainId || body.collection !== address || !Array.isArray(cap?.vaults) ||
      cap.supported !== (cap.vaults.length > 0)) throw new Error('Invalid vault capability');
  const seen = new Set();
  const vaults = cap.vaults.map(row => {
    if (!venue(row?.venue) || !custody(row.custodyAddress) || seen.has(row.custodyAddress)) throw new Error('Invalid vault mapping');
    seen.add(row.custodyAddress);
    return { venue: row.venue, custodyAddress: row.custodyAddress };
  });
  return { chainId, collection: address, vaultInventory: { supported: cap.supported, vaults } };
}

export function inventoryPosition(cursor, address, chainId) {
  if (typeof cursor !== 'string' || cursor.length > 150) return null;
  const [version, chain, collection, head, id, ...extra] = cursor.split(':');
  if (extra.length || version !== 'vi1' || chain !== String(chainId) || collection !== address ||
      !/^(0|[1-9]\d{0,11})$/.test(head) || !tokenId(id)) return null;
  return { head: Number(head), id: BigInt(id) };
}

export function inventoryPage(body, address, chainId, cursor, vaults) {
  if (body.collection !== address || body.coverage !== 'observed-transfers') throw new Error('Invalid vault coverage');
  const head = body.indexedThrough;
  const position = inventoryPosition(cursor, address, chainId);
  const next = inventoryPosition(body.nextCursor, address, chainId);
  if ((cursor != null && position?.head !== head) || (body.nextCursor !== null && next?.head !== head) ||
      (position && next && next.id <= position.id)) throw new Error('Invalid vault cursor');
  let last = position?.id ?? -1n;
  const data = body.data.map(row => {
    if (!tokenId(row?.tokenId) || BigInt(row.tokenId) <= last || !venue(row.venue) || !custody(row.custodyAddress) ||
        !Number.isSafeInteger(row.lastTransferBlock) || row.lastTransferBlock < body.startBlock || row.lastTransferBlock > head ||
        !Number.isSafeInteger(row.lastTransferLogIndex) || row.lastTransferLogIndex < 0) throw new Error('Invalid vault observation');
    if (vaults && !vaults.some(v => row.venue === v.venue && row.custodyAddress === v.custodyAddress)) throw new Error('Unreviewed custodian');
    last = BigInt(row.tokenId);
    return { tokenId: row.tokenId, venue: row.venue, custodyAddress: row.custodyAddress,
      lastTransferBlock: row.lastTransferBlock, lastTransferLogIndex: row.lastTransferLogIndex };
  });
  // The scan boundary may be beyond the last returned holding, even on an empty page.
  if (next && next.id < last) throw new Error('Vault cursor overlaps this page');
  return { chainId, collection: address, startBlock: body.startBlock, indexedThrough: head,
    coverage: 'observed-transfers', data, nextCursor: body.nextCursor };
}
