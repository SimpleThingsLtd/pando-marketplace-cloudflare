import { authoritativeNoCharge, individualPageKey, individualPagePosition, individualPendingKey, latestSnapshotAccess, leaseDatasetPayment, markIndividualPending,
  relaySnapshotAccess, snapshotAccessAt, snapshotAccessCapability } from './snapshot-access.mjs';
import { inventoryCapability, inventoryKind, inventoryPage, inventoryPosition, tokenId as validTokenId } from './vault-inventory.mjs';
import { adminTokenRequirement, checkAdminToken, usableAdminToken } from '../operator-setup/admin-token.ts';
import { paymentTypedData, readSignedPayment, withinPaymentPolicy } from '../../apps/api/public/operator-payment.js';
import { createPublicClient, http, verifyTypedData } from 'viem';
import { base, baseSepolia } from 'viem/chains';

// Both hosts supply their own secret, selected collections and durable snapshot store.
const addressPattern = /^0x[0-9a-f]{40}$/i;
const hashPattern = /^0x[0-9a-f]{64}$/i;
const zeroAddress = '0x' + '0'.repeat(40);
const maxBody = 128 * 1024;
const kinds = ['activity', 'ownership', inventoryKind];
const validCursor = (cursor, kind) => typeof cursor === 'string' &&
  (kind === 'activity' ? /^(?:\d{1,12}:)?\d{1,12}:\d{1,9}$/ : /^\d{1,12}:(?:0|[1-9]\d{0,77})$/).test(cursor);
const commonHeaders = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
};

function json(value, status = 200, extra = {}) {
  return Response.json(value, { status, headers: { ...commonHeaders, ...extra } });
}

function page(title, body, marketplace = '/', pageJump = false) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>
:root{font:100%/1.55 system-ui,sans-serif;color:#192821;background:#f7f9f5;color-scheme:light}
body{max-width:52rem;margin:0 auto;padding:clamp(1.25rem,5vw,4rem)}
h1{font-size:clamp(1.9rem,5vw,3rem);line-height:1.08;letter-spacing:-.035em}h2{font-size:1.35rem}
a{color:#215b47}label{display:block;font-weight:600;margin:1rem 0 .25rem}
input,select,button{font:inherit;padding:.6rem .8rem;border:1px solid #9aad9e;border-radius:.4rem}
input,select{width:100%;box-sizing:border-box}button{background:#16543d;color:white;cursor:pointer}
button:disabled{opacity:.5}.actions{display:flex;gap:.6rem;flex-wrap:wrap;margin:1rem 0}
section{background:#fff;border:1px solid #d7e1d5;border-radius:.7rem;padding:1.25rem;margin:1.25rem 0}
nav a{margin-inline-start:.65rem}.page-jump{display:flex;align-items:baseline;gap:.5rem;flex-wrap:wrap}.page-jump input{width:7rem}
p,dd,code,td{overflow-wrap:anywhere}table{width:100%;border-collapse:collapse}th,td{text-align:left;border-bottom:1px solid #d7e1d5;padding:.55rem .25rem}dt{font-weight:600}dd{margin:0 0 .65rem}
</style></head><body><a href="${marketplace}">← ${marketplace === '/' ? 'Marketplace' : 'Collection marketplace'}</a><main><h1>${title}</h1>${body}</main></body></html>`;
  return new Response(html, { headers: { ...commonHeaders, 'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action '${pageJump ? 'self' : 'none'}'; frame-ancestors 'none'` } });
}

function providerOrigin(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.protocol === 'http:';
    return (url.protocol === 'https:' || local) && (local || /^[a-z0-9.-]+$/.test(url.hostname)) && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password ? url.origin : null;
  } catch { return null; }
}

async function limitedJson(message) {
  if (!message.body || Number(message.headers.get('Content-Length')) > maxBody) throw new Error('Invalid response size');
  const reader = message.body.getReader();
  const decoder = new TextDecoder();
  let text = '', size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBody) { await reader.cancel(); throw new Error('Response too large'); }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally { reader.releaseLock(); }
}

const blockNumber = n => Number.isSafeInteger(n) && n >= 0;

/** Project only public finalized observations. A provider response can never add HTML, signatures or orders. */
export function snapshotOf(body, address, kind = 'activity', chainId = 1, cursor = null, vaults) {
  if (body?.chainId !== chainId || body.collection?.toLowerCase() !== address ||
      !blockNumber(body.startBlock) || !blockNumber(body.indexedThrough) || body.startBlock > body.indexedThrough ||
      !Array.isArray(body.data) || body.data.length > 100) throw new Error('Invalid collection data page');
  if (kind === inventoryKind) return inventoryPage(body, address, chainId, cursor, vaults);
  const data = body.data.map(row => {
    const tokenId = row?.tokenId;
    if (!validTokenId(tokenId)) throw new Error('Invalid token ID');
    if (kind === 'ownership') {
      if (!addressPattern.test(row.owner) || row.owner.toLowerCase() === zeroAddress ||
          !blockNumber(row.lastTransferBlock) || row.lastTransferBlock < body.startBlock || row.lastTransferBlock > body.indexedThrough ||
          !blockNumber(row.lastTransferLogIndex)) throw new Error('Invalid indexed owner');
      return { tokenId, owner: row.owner.toLowerCase(), lastTransferBlock: row.lastTransferBlock, lastTransferLogIndex: row.lastTransferLogIndex };
    }
    if (!blockNumber(row?.block) || row.block < body.startBlock || row.block > body.indexedThrough ||
        !blockNumber(row.logIndex) || !hashPattern.test(row.transactionHash) ||
        !addressPattern.test(row.from) || !addressPattern.test(row.to)) throw new Error('Invalid transfer');
    return { block: row.block, logIndex: row.logIndex, transactionHash: row.transactionHash.toLowerCase(),
      tokenId: row.tokenId, from: row.from.toLowerCase(), to: row.to.toLowerCase() };
  });
  const snapshot = { chainId, collection: address, startBlock: body.startBlock, indexedThrough: body.indexedThrough, data };
  if (body.nextCursor === undefined) return snapshot;
  const last = data.at(-1);
  const boundary = last && (kind === 'ownership' ? `${body.indexedThrough}:${last.tokenId}` : `${last.block}:${last.logIndex}`);
  const pinnedActivity = kind === 'activity' && last && `${body.indexedThrough}:${boundary}`;
  if (body.nextCursor !== null && (!validCursor(body.nextCursor, kind) ||
      (body.nextCursor !== boundary && body.nextCursor !== pinnedActivity))) throw new Error('Invalid next cursor');
  return { ...snapshot, nextCursor: body.nextCursor };
}

// The provider orders by these same keys. A continuation must move strictly
// beyond its predecessor, which also rules out overlap and cursor cycles.
function validateOrder(snapshot, kind, cursor) {
  const [block, position] = cursor?.split(':').slice(-2) ?? [];
  let last = cursor ? [Number(block), BigInt(position)] : null;
  for (const row of snapshot.data) {
    const current = kind === 'ownership' ? [snapshot.indexedThrough, BigInt(row.tokenId)] : [row.block, BigInt(row.logIndex)];
    if (last && (kind === 'ownership' ? current[1] <= last[1] :
      current[0] > last[0] || (current[0] === last[0] && current[1] >= last[1]))) throw new Error('Page overlaps the previous data');
    last = current;
  }
}

function pageOf(body, address, kind, chainId, previous, cursor, providerPage = false, vaults) {
  let snapshot = snapshotOf(body, address, kind, chainId, cursor, vaults);
  if (previous) {
    if (snapshot.startBlock !== previous.startBlock || (kind !== inventoryKind && !snapshot.data.length)) throw new Error('Page belongs to a different finalized range');
    if (snapshot.indexedThrough !== previous.indexedThrough) {
      // Legacy activity cursors bound the query below the last published log,
      // even when the provider reports a newer head. Pinned cursors must match exactly.
      const legacy = providerPage && kind === 'activity' && cursor.split(':').length === 2 &&
        (!snapshot.nextCursor || snapshot.nextCursor.split(':').length === 2);
      if (!legacy || snapshot.indexedThrough < previous.indexedThrough) throw new Error('Page belongs to a different finalized range');
      snapshot = snapshotOf({ ...snapshot, indexedThrough: previous.indexedThrough }, address, kind, chainId);
    }
  }
  if (kind !== inventoryKind) validateOrder(snapshot, kind, cursor);
  return snapshot;
}

function integer(value, minimum = 0) {
  if (!/^(0|[1-9]\d{0,15})$/.test(value ?? '') || !Number.isSafeInteger(Number(value)) || Number(value) < minimum) {
    throw new Error('Invalid number');
  }
  return Number(value);
}

// Lexical order is newest first, with a point key for every finalized head.
const manifestKey = head => 'snapshots/' + String(Number.MAX_SAFE_INTEGER - head).padStart(16, '0');
const pageKey = (head, number) => 'pages/' + head + '/' + number;
const positionKey = (head, cursor) => 'positions/' + head + '/' + cursor;

function snapshotStore(storage, address, kind, chainId) {
  const read = key => storage.read(address, kind, key);
  const write = (key, value, saved) => storage.write(address, kind, key, value, saved);
  async function legacy() {
    if (kind === inventoryKind) return null;
    const value = (await read('legacy'))?.value;
    if (!value) return null;
    const pages = Object.hasOwn(value, 'pages') ? value.pages : [value];
    if (!pages.length) throw new Error('Invalid legacy snapshot');
    const first = snapshotOf(pages[0], address, kind, chainId);
    const last = snapshotOf(pages.at(-1), address, kind, chainId);
    return { pages, manifest: { count: pages.length, legacyCount: pages.length, startBlock: first.startBlock,
      head: first.indexedThrough, nextCursor: last.nextCursor ?? null } };
  }
  async function find(head) {
    const record = head === null ? await storage.find(address, kind, 'snapshots/') : await read(manifestKey(head));
    if (record) return { manifest: record.value, record };
    const old = await legacy();
    return old && (head === null || old.manifest.head === head) ? { ...old, record: null } : null;
  }
  async function older(head) {
    const record = await storage.find(address, kind, 'snapshots/', manifestKey(head));
    if (record) return record.value.head;
    const old = await legacy();
    return old && old.manifest.head < head ? old.manifest.head : null;
  }
  async function readPage(saved, number) {
    if (!saved || number > saved.manifest.count) return null;
    if (number <= saved.manifest.legacyCount) {
      const pages = saved.pages ?? (await legacy())?.pages;
      return { snapshot: pages[number - 1], cursor: pages[number - 2]?.nextCursor ?? null };
    }
    const record = await read(pageKey(saved.manifest.head, number));
    if (!record) throw new Error('Published page missing');
    return record.value;
  }
  async function position(saved, cursor) {
    const entry = await read(positionKey(saved.manifest.head, cursor));
    if (entry) return entry.value.number;
    if (!saved.manifest.legacyCount) return null;
    const pages = saved.pages ?? (await legacy()).pages;
    const index = pages.findIndex(page => page.nextCursor === cursor);
    return index >= 0 && index + 1 < pages.length ? index + 2 : null;
  }
  async function commit(saved, snapshot, number, cursor, source, grant) {
    const head = snapshot.indexedThrough;
    const key = pageKey(head, number);
    const candidate = { snapshot, cursor, ...(source && { source }), ...(grant && { grant }) };
    // The immutable slot is staged before the manifest makes it public. If a
    // request dies between writes, a retry can complete the same slot.
    const inserted = await write(key, candidate, null);
    const winner = inserted ? candidate : (await read(key))?.value;
    if (!winner || winner.cursor !== cursor) throw new Error('Staged page unavailable');
    if (winner.grant && !grant || grant && winner.grant !== grant) return winner;
    if (cursor !== null) await write(positionKey(head, cursor), { number }, null);
    const next = { count: number, legacyCount: saved?.manifest.legacyCount ?? 0, startBlock: winner.snapshot.startBlock,
      head, nextCursor: winner.snapshot.nextCursor ?? null, ...(winner.source && { source: winner.source }) };
    const committed = await write(manifestKey(head), next, saved?.record ?? null);
    if (!committed && ((await read(manifestKey(head)))?.value.count ?? 0) < number) throw new Error('Manifest update unavailable');
    return winner;
  }
  const staged = async (head, number) => (await read(pageKey(head, number)))?.value;
  return { find, older, readPage, position, staged, commit };
}

// A null manifest cursor was also written for legacy pages that omitted it.
async function importCoverage(store, saved, lastPage) {
  if (saved.manifest.nextCursor) return 'partial';
  const last = lastPage ?? await store.readPage(saved, saved.manifest.count);
  if (last.snapshot.nextCursor === null) return 'complete';
  return typeof last.snapshot.nextCursor === 'string' ? 'partial' : 'unknown';
}

async function findPublishedOwner(storage, address, chainId, head, tokenId) {
  const store = snapshotStore(storage, address, 'ownership', chainId);
  const saved = await store.find(head);
  if (!saved) return json({ error: 'No ownership snapshot published at this block.' }, 404);

  const { count, startBlock, nextCursor } = saved.manifest;
  if (saved.manifest.head !== head || !Number.isSafeInteger(count) || count < 1) {
    throw new Error('Invalid ownership manifest');
  }
  let lastPage;
  const result = async match => json({
    chainId, collection: address, startBlock, indexedThrough: head,
    tokenId, publishedPages: count, hasContinuation: Boolean(nextCursor), importCoverage: await importCoverage(store, saved, lastPage), match,
  });

  const target = BigInt(tokenId);
  let first = 1, last = count;
  while (first <= last) {
    const page = first + Math.floor((last - first) / 2);
    const value = await store.readPage(saved, page);
    if (page === count) lastPage = value;
    const snapshot = snapshotOf(value.snapshot, address, 'ownership', chainId);
    if (snapshot.indexedThrough !== head || snapshot.startBlock !== startBlock) {
      throw new Error('Ownership page belongs to a different snapshot');
    }

    const { data } = snapshot;
    if (count === 1) {
      // The original single-page publisher did not enforce token order.
      let match = null;
      for (const row of data) {
        if (row.tokenId === tokenId && (!match || row.lastTransferBlock > match.lastTransferBlock ||
            (row.lastTransferBlock === match.lastTransferBlock && row.lastTransferLogIndex > match.lastTransferLogIndex))) {
          match = row;
        }
      }
      return result(match ? { page, ...match } : null);
    }

    // Paged publication enforces ascending IDs within and across pages.
    if (!data.length) {
      if (page !== count || nextCursor) throw new Error('Empty page in paged ownership snapshot');
      last = page - 1;
      continue;
    }
    if (target < BigInt(data[0].tokenId)) last = page - 1;
    else if (target > BigInt(data.at(-1).tokenId)) first = page + 1;
    else {
      const match = data.find(row => row.tokenId === tokenId);
      return result(match ? { page, ...match } : null);
    }
  }
  return result(null);
}

function publicData(snapshot) {
  const { nextCursor, ...data } = snapshot;
  return data;
}

function configuredPayment(origin, value) {
  try {
    const pin = typeof value === 'string' ? JSON.parse(value) : value;
    if (pin?.origin === origin && ['eip155:8453', 'eip155:84532'].includes(pin.network) &&
        addressPattern.test(pin.payTo) && pin.payTo.toLowerCase() !== zeroAddress &&
        typeof pin.maxAmount === 'string' && /^[1-9]\d{0,17}$/.test(pin.maxAmount)) {
      return { origin, network: pin.network, payTo: pin.payTo.toLowerCase(), maxAmount: pin.maxAmount };
    }
  } catch { /* A missing or malformed policy disables payment reviews. */ }
  return null;
}

// Recovery may replay an exact header previously released for this resource. A
// signature saved in the tab alone has not yet passed the relay's spending policy.
async function checkSignedPayment(header, endpoint, policy, forwarded, activation, fetchPaymentChain) {
  const invalid = () => json({ code: 'invalid_authorization', error: 'The signed USDC authorization does not match this request.' }, 400);
  let payment;
  try { payment = readSignedPayment(header, endpoint); } catch { return invalid(); }
  if (forwarded) return null;
  const now = Math.floor(Date.now() / 1000);
  const deadline = Number(payment.authorization.validBefore);
  if (deadline > now + payment.terms.maxTimeoutSeconds + 30) return invalid();
  if (withinPaymentPolicy(payment, policy)) return null;
  // Earlier operators kept no activation-attempt marker. Release an untracked
  // signature outside policy only once its actual EIP-3009 deadline has passed
  // on the finalized payment chain. Neither RPC read includes the authorization.
  if (activation && deadline <= now) {
    try {
      if (!await verifyTypedData({ ...paymentTypedData(payment.network, payment.authorization),
        address: payment.authorization.from, signature: payment.signature })) return invalid();
    } catch { return invalid(); }
    const chain = payment.network.chain === base.id ? base : baseSepolia;
    const rpc = createPublicClient({ chain, transport: http(undefined, { fetchFn: fetchPaymentChain,
      fetchOptions: { redirect: 'error' }, retryCount: 0, timeout: 5000 }) });
    try {
      if (await rpc.getChainId() === chain.id) {
        const block = await rpc.getBlock({ blockTag: 'finalized' });
        if (block.number !== null && hashPattern.test(block.hash) && block.timestamp >= BigInt(deadline)) return null;
      }
    } catch { /* The signature stays here if finality cannot be checked. */ }
  }
  return json({ code: 'payment_policy', error: 'This authorization differs from the current payment policy and was not forwarded. Check the paying wallet and your hosting dashboard.' +
    (activation ? ' An older activation receipt can be recovered once the payment chain has finalized its signed deadline.' : '') }, 409);
}

function operatorPage(origin, collections, enabled, network, selected, marketplace, policy) {
  const setup = network.id === 1 ? '<p><a href="/setup' + (selected ? '?collection=' + selected : '') + '">Review trading setup for your marketplace</a></p>' : '';
  if (!origin || !enabled) return page('Indexed collection data', '<p>Set PANDO_DATA_ORIGIN and MARKET_ADMIN_TOKEN in your hosting dashboard to request or track provider indexing.</p>' + setup, marketplace);
  const options = collections.filter(a => addressPattern.test(a)).map(a => `<option value="${a}"></option>`).join('');
  const first = selected === null ? collections.find(a => addressPattern.test(a)) ?? '' : selected;
  const limits = policy ? ` data-pay-network="${policy.network}" data-pay-to="${policy.payTo}" data-max-amount="${policy.maxAmount}"` : '';
  // URL.origin is canonical and cannot contain quote characters in its host.
  return page('Import collection data', `<p>Check provider indexing, request a free collection review or import finalized data. Your marketplace has a separate trading review.</p>
<section id="operator-console" data-origin="${origin}"${limits} data-chain-id="${network.id}"><label for="token">Marketplace admin token</label><input type="password" id="token" autocomplete="off">
<label for="collection">${network.name} collection address</label><input id="collection" value="${first}" list="collections" spellcheck="false" autocomplete="off"><datalist id="collections">${options}</datalist>
<div class="actions"><button id="check">Check collection</button><button type="button" id="wallet-button" aria-controls="wallet-menu">Connect paying wallet</button></div>
<div id="wallet-menu" hidden></div>${limits ? '' : '<p>To pay for data, set PANDO_DATA_PAYMENT_POLICY in your hosting dashboard with the provider’s agreed payment address, network and maximum amount.</p>'}
<p><a id="tracking" hidden>Bookmark this collection’s indexing status</a></p><p id="index-progress" role="status" hidden></p>
<p><a id="setup-link" href="/setup${first ? '?collection=' + first : ''}"${network.id === 1 ? '' : ' hidden'}>Review trading setup for your marketplace</a></p>
<p id="storage-notice"></p>
<p id="state" role="status" aria-live="polite"></p>
<div id="product" hidden><label for="kind">Data to publish</label><select id="kind"><option value="activity">Recent transfers</option><option value="ownership">Token owners</option><option id="vault-product" value="vault-inventory" hidden disabled>Observed NFTX vault holdings</option></select>
<p id="vault-notice"></p></div>
<div class="actions"><button id="next" hidden></button><button id="refresh" hidden></button><button id="snapshot-price" hidden>Get snapshot access price</button><button id="snapshot-newer" hidden>Get snapshot access price for latest blocks</button></div>
<p id="snapshot-state" role="status" aria-live="polite" hidden></p><div class="actions"><button id="snapshot-import" hidden>Import remaining prepaid pages</button><button id="snapshot-pause" hidden>Pause after this page</button></div></section>
<section id="recovery" hidden><h2>Recover purchases</h2><p>Enter your marketplace admin token above. Choose a signed request to send it or a paid page to publish it.</p><fieldset id="purchases" aria-label="Purchases awaiting recovery"></fieldset></section>
<section id="review" hidden><h2>Review data payment</h2><dl id="terms"></dl>
<div class="actions"><button id="pay-publish" hidden>Pay and publish this page</button><button id="pay">Authorize payment</button></div></section>
<p><a id="published" hidden>View published collection data</a></p><script type="module" src="/wallet.js"></script><script type="module" src="/operator-payment.js"></script>`, marketplace);
}

function publicSnapshot(address, numbers, views, network, marketplace) {
  const activity = views.activity.snapshot, ownership = views.ownership.snapshot, inventory = views[inventoryKind].snapshot;
  const vaultRows = (inventory?.data ?? []).map(row =>
    `<tr><td>#${row.tokenId}</td><td>${row.venue}</td><td><a href="${network.explorer}/address/${row.custodyAddress}" rel="noreferrer">${row.custodyAddress}</a></td><td>${row.lastTransferBlock}</td></tr>`).join('');
  const walletLink = value => value === zeroAddress ? '—' :
    `<a href="${network.explorer}/address/${value}" aria-label="${value}" title="${value}" rel="noreferrer">${value.slice(0, 6)}…${value.slice(-4)}</a>`;
  const transferRows = (activity?.data ?? []).map(row => {
    const kind = row.from === zeroAddress ? 'Mint' : row.to === zeroAddress ? 'Burn' : 'Transfer';
    return `<tr><td>#${row.tokenId}</td><td>${kind}</td><td>${walletLink(row.from)}</td><td>${walletLink(row.to)}</td><td><a href="${network.explorer}/tx/${row.transactionHash}" title="${row.transactionHash}" rel="noreferrer">${row.block}</a></td></tr>`;
  }).join('');
  const ownerRows = (ownership?.data ?? []).map(row =>
    `<tr><td>#${row.tokenId}</td><td><a href="${network.explorer}/address/${row.owner}" rel="noreferrer">${row.owner}</a></td><td>${row.lastTransferBlock}</td></tr>`).join('');
  const coverageLabel = { complete: 'All pages for this block range are published.',
    partial: 'Partial import. More pages are available for this block range.',
    unknown: 'Import coverage unknown. The last published page has no continuation information.' };
  const range = snapshot => `Finalized ${network.name} blocks ${snapshot.startBlock} through ${snapshot.indexedThrough}. ${coverageLabel[snapshot.importCoverage]}`;
  const table = (headers, rows) => rows ? '<table><thead><tr>' + headers.map(h => '<th>' + h + '</th>').join('') +
    '</tr></thead><tbody>' + rows + '</tbody></table>' : '<p>No matching rows on this page.</p>';
  const labels = { activity: 'Transfer', ownership: 'Ownership', [inventoryKind]: 'Vault inventory' };
  const links = kind => {
    const number = numbers[kind], { head, count, older, latest } = views[kind];
    const selection = (target, snapshot) => {
      const params = new URLSearchParams();
      for (const product of kinds) {
        const selected = product === kind ? snapshot : views[product].head;
        params.set(product, String(product === kind ? target : numbers[product]));
        if (selected !== null) params.set(product + 'Snapshot', String(selected));
      }
      return params;
    };
    const link = (target, snapshot, label) =>
      `<a href="?${selection(target, snapshot).toString().replaceAll('&', '&amp;')}#${kind}">${label}</a>`;
    const pinned = selection(number, head);
    pinned.delete(kind);
    const jump = count > 2 ? `<form class="page-jump" action="#${kind}" method="get">
      ${[...pinned].map(([key, value]) => `<input type="hidden" name="${key}" value="${value}">`).join('')}
      <label for="jump-${kind}">${labels[kind]} page</label>
      <input type="number" name="${kind}" id="jump-${kind}" min="1" max="${count}" step="1" required value="${number}">
      <button type="submit">Go to page</button></form>` : '';
    return `<nav aria-label="${labels[kind]} snapshots and pages">Page ${number} of ${count}
      ${number > 1 ? link(number - 1, head, 'Previous page') : ''}
      ${number < count ? link(number + 1, head, 'Next page') : ''}
      ${older !== null ? link(1, older, 'Earlier snapshot') : ''}
      ${head !== latest ? link(1, latest, 'Latest snapshot') : ''}</nav>${jump}`;
  };
  return page('Indexed collection data', `<p><code>${address}</code></p>` +
    (ownership ? '<section id="ownership"><h2>Token owners</h2><p>' + range(ownership) + ' This page shows up to 100 tokens observed in that range.</p>' +
      table(['Token', 'Last observed owner', 'Block'], ownerRows) + links('ownership') + '</section>' : '') +
    (activity ? '<section id="activity"><h2>Recent transfers</h2><p>' + range(activity) + '</p>' + table(['Token', 'Event', 'From', 'To', 'Block'], transferRows) + links('activity') + '</section>' : '') +
    (inventory ? '<section id="vault-inventory"><h2>Observed NFTX vault holdings</h2><p>' + range(inventory) +
      ' Historical custody observed in finalized transfers. Tokens held throughout the range can be absent. Current price and redemption eligibility require a live check.</p>' +
      (vaultRows ? table(['Token', 'Venue', 'Last observed custodian', 'Block'], vaultRows) : '<p>No holdings observed on this page.</p>') +
      links(inventoryKind) + '</section>' : '') +
    (!ownership && !activity && !inventory ? '<p>The operator has not published a snapshot yet.</p>' : ''), marketplace, true);
}

const states = new Set(['requested', 'declined', 'approved', 'settlement_pending', 'active']);

async function fingerprint(fields) {
  const bytes = new TextEncoder().encode(JSON.stringify(fields));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

const dataNetworks = new Map([
  [1, { id: 1, name: 'Ethereum', explorer: 'https://etherscan.io' }],
  [57073, { id: 57073, name: 'Ink', explorer: 'https://explorer.inkonchain.com' }],
]);

export function isOperatorDataPath(path) {
  return path === '/operator/data' || path.startsWith('/operator/data/') ||
    /^\/v1\/market-data\/(?:(?:1|57073)\/)?0x[\da-f]{40}$/i.test(path);
}

// Keep all existing Ethereum storage keys. Namespace every Ink entry, including
// payment attempts and legacy lookups, even if the operator changes chains.
function storageForChain(backend, chainId) {
  if (chainId === 1) return backend;
  const key = entry => 'chains/' + chainId + '/' + entry;
  return {
    read: (address, kind, entry) => backend.read(address, kind, key(entry)),
    find: (address, kind, prefix, after) => backend.find(address, kind, key(prefix), after && key(after)),
    write: (address, kind, entry, value, saved) => backend.write(address, kind, key(entry), value, saved),
  };
}

export async function operatorData(request, { origin, adminToken, adminAttempts, collections, paymentPolicy = '', chainId = 1, storefront,
  fetchProvider = fetch, fetchPaymentChain = fetch, ...backend }) {
  const url = new URL(request.url);
  const network = dataNetworks.get(chainId);
  if (!network) return json({ error: 'Unknown collection network.' }, 404);
  const storage = storageForChain(backend, chainId);
  let path = url.pathname;
  const scoped = /^(\/(?:v1\/market-data|operator\/data\/(?:api|view)))\/(?:(\d+)\/)?(0x[\da-f]{40})(?=\/|$)/i.exec(path);
  if (scoped) {
    if ((scoped[2] ?? '1') !== String(chainId)) return json({ error: 'Collection network is outside this marketplace.' }, 404);
    path = scoped[1] + '/' + scoped[3] + path.slice(scoped[0].length);
  }
  const provider = providerOrigin(origin);
  const policy = configuredPayment(provider, paymentPolicy);
  const marketplace = address => !address ? '/' : chainId === 57073 ? '/c/thinkers_' :
    storefront === 'cloudflare' ? '/c/' + address : '/?collection=' + address;
  if (path === '/operator/data' && request.method === 'GET') {
    if (!usableAdminToken(adminToken)) return json({ result: 'not_ready', error: adminTokenRequirement, field: 'MARKET_ADMIN_TOKEN' }, 503);
    const selected = url.searchParams.get('collection')?.toLowerCase() ?? null;
    if (selected !== null && (!addressPattern.test(selected) || selected === zeroAddress || url.searchParams.getAll('collection').length !== 1)) {
      return json({ error: 'Use one valid collection address. Open /operator/data to enter it manually.' }, 400);
    }
    return operatorPage(provider, collections, Boolean(adminToken), network, selected, marketplace(collections.includes(selected) ? selected : null), policy);
  }

  const publicRoute = /^\/(v1\/market-data|operator\/data\/view)\/(0x[\da-fA-F]{40})$/.exec(path);
  if (publicRoute && request.method === 'GET') {
    const address = publicRoute[2].toLowerCase();
    if (!collections.includes(address)) return json({ error: 'Collection is outside this marketplace.' }, 404);
    const kind = url.searchParams.get('kind') ?? 'activity';
    if (!kinds.includes(kind)) return json({ error: 'Unknown data product.' }, 400);
    const html = publicRoute[1] === 'operator/data/view';
    const lookup = url.searchParams.get('tokenId');
    if (lookup !== null) {
      if (html || kind !== 'ownership' || !validTokenId(lookup) ||
          url.searchParams.getAll('tokenId').length !== 1 || url.searchParams.getAll('kind').length !== 1 ||
          url.searchParams.getAll('snapshot').length !== 1 || url.searchParams.has('page')) {
        return json({ error: 'Use one decimal token ID and one ownership snapshot block for a lookup.' }, 400);
      }
      let head;
      try { head = integer(url.searchParams.get('snapshot')); }
      catch { return json({ error: 'Invalid ownership snapshot block.' }, 400); }
      try { return await findPublishedOwner(storage, address, chainId, head, lookup); }
      catch { return json({ error: 'Stored ownership data is unavailable.' }, 503); }
    }
    let numbers, heads;
    try {
      const products = html ? kinds : [kind];
      numbers = Object.fromEntries(products.map(product => [product, integer(url.searchParams.get(html ? product : 'page') ?? '1', 1)]));
      heads = Object.fromEntries(products.map(product => {
        const value = url.searchParams.get(html ? product + 'Snapshot' : 'snapshot');
        return [product, value === null ? null : integer(value)];
      }));
    } catch { return json({ error: 'Invalid page or snapshot number.' }, 400); }
    try {
      async function stored(kind) {
        const store = snapshotStore(storage, address, kind, chainId);
        const saved = await store.find(heads[kind]);
        const value = await store.readPage(saved, numbers[kind]);
        const head = saved?.manifest.head ?? null;
        const older = head === null ? null : await store.older(head);
        const latest = heads[kind] === null ? head : (await store.find(null))?.manifest.head ?? null;
        if (value && kind === inventoryKind && (value.snapshot.indexedThrough !== head ||
            value.snapshot.startBlock !== saved.manifest.startBlock || value.source !== saved.manifest.source)) {
          throw new Error('Stored vault page belongs to a different snapshot');
        }
        const count = saved?.manifest.count ?? 0;
        const snapshot = value ? publicData(snapshotOf(value.snapshot, address, kind, chainId, value.cursor)) : null;
        if (snapshot) snapshot.importCoverage = await importCoverage(store, saved, numbers[kind] === count ? value : null);
        return { snapshot, count, head, older, latest };
      }
      if (html) {
        const views = Object.fromEntries(await Promise.all(kinds.map(async kind => [kind, await stored(kind)])));
        if (kinds.some(kind => !views[kind].snapshot && (numbers[kind] > 1 || heads[kind] !== null))) {
          return json({ error: 'No such published page.' }, 404);
        }
        return publicSnapshot(address, numbers, views, network, marketplace(address));
      }
      const { snapshot, count, head, older, latest } = await stored(kind);
      const number = numbers[kind];
      const pageUrl = page => `?kind=${kind}&snapshot=${head}&page=${page}`;
      const links = [
        `<${pageUrl(1)}>; rel="first"`,
        `<${pageUrl(count)}>; rel="last"`,
        number > 1 && `<?kind=${kind}&snapshot=${head}&page=${number - 1}>; rel="prev"`,
        number < count && `<?kind=${kind}&snapshot=${head}&page=${number + 1}>; rel="next"`,
        older !== null && `<?kind=${kind}&snapshot=${older}>; rel="predecessor-version"`,
        latest !== head && `<?kind=${kind}&snapshot=${latest}>; rel="latest-version"`,
      ].filter(Boolean);
      return snapshot ? json(snapshot, 200, { Link: links.join(', '), 'Content-Location': url.pathname + pageUrl(number) }) :
        json({ error: 'No snapshot published at this page.' }, 404);
    } catch { return json({ error: 'Stored collection data is unavailable.' }, 503); }
  }

  const route = /^\/operator\/data\/api\/(0x[\da-fA-F]{40})\/(status|capabilities|imports|request|activate|activity|ownership|vault-inventory|publish|publish-ownership|publish-vault-inventory)$/.exec(path);
  if (!route) return null;
  if (request.method !== 'POST') return json({ error: 'Use POST.' }, 405, { Allow: 'POST' });
  const auth = await checkAdminToken(adminToken, adminAttempts, () => {
    const header = request.headers.get('Authorization') ?? '';
    return header.startsWith('Bearer ') && header.length <= 4096 ? header.slice(7) : undefined;
  });
  if (auth) return json({ result: auth.result, error: auth.message, ...('field' in auth && { field: auth.field }) },
    auth.status, 'retryAfter' in auth ? { 'Retry-After': auth.retryAfter } : undefined);
  if (!provider) return json({ error: 'Configure PANDO_DATA_ORIGIN first.' }, 503);
  const address = route[1].toLowerCase(), action = route[2];
  const publishing = action.startsWith('publish');
  const kind = action === 'publish' ? 'activity' : action.replace(/^publish-/, '');
  const dataAction = kinds.includes(kind);
  if ((dataAction || action === 'imports') && !collections.includes(address)) {
    return json({ error: 'Add this collection to your marketplace before importing data.' }, 409);
  }
  const cursor = url.searchParams.get('cursor');
  const vaultPosition = kind === inventoryKind ? inventoryPosition(cursor, address, chainId) : null;
  const cursorValid = kind === inventoryKind ? vaultPosition !== null : validCursor(cursor, kind);
  if (url.searchParams.getAll('cursor').length > 1 || (cursor !== null && (!dataAction || !cursorValid))) {
    return json({ error: 'Invalid page cursor.' }, 400);
  }

  const mode = url.searchParams.get('access');
  if (mode !== null && (!kinds.includes(action) || !['snapshot', 'import'].includes(mode) ||
      url.searchParams.getAll('access').length !== 1 ||
      (mode === 'import' && (cursor !== null || request.headers.has('Payment-Signature'))))) {
    return json({ error: 'Invalid snapshot access operation.' }, 400);
  }
  let head = null, refresh = null, number = null;
  try {
    for (const param of ['snapshot', 'refresh', 'page']) {
      if (!url.searchParams.has(param)) continue;
      if (!dataAction || url.searchParams.getAll(param).length !== 1) throw new Error('Invalid parameter');
      const value = integer(url.searchParams.get(param), param === 'page' ? (mode !== null ? 1 : 2) : 0);
      if (param === 'snapshot') head = value;
      if (param === 'refresh') refresh = value;
      if (param === 'page') number = value;
    }
    if (vaultPosition) {
      head ??= vaultPosition.head;
      if (head !== vaultPosition.head) throw new Error('Cursor belongs to a different snapshot');
    }
    if (mode !== null ? head === null || refresh !== null || !url.searchParams.has('snapshot') :
        (cursor === null ? head !== null || number !== null : refresh !== null)) throw new Error('Invalid operation');
  } catch { return json({ error: 'Invalid snapshot or page selection.' }, 400); }

  if (action === 'imports') {
    try {
      const providerKey = await fingerprint([provider]);
      const products = await Promise.all(kinds.map(async kind => {
        const store = snapshotStore(storage, address, kind, chainId);
        const [saved, access] = await Promise.all([store.find(null), latestSnapshotAccess(storage, store, address, kind, providerKey)]);
        const item = saved?.manifest;
        return [kind, { pages: item?.count ?? 0, nextCursor: item?.nextCursor ?? null,
          ...(saved && { importCoverage: await importCoverage(store, saved) }),
          startBlock: item?.startBlock ?? null, indexedThrough: item?.head ?? null, ...(access && { access }) }];
      }));
      return json(Object.fromEntries(products));
    } catch { return json({ error: 'Stored collection data is unavailable.' }, 503); }
  }

  const conflict = () => json({ code: 'page_conflict', error: 'This page is already published or the snapshot changed. Check collection data before buying another page.' }, 409);
  const signature = request.headers.get('Payment-Signature');
  if (signature && ((!kinds.includes(action) && action !== 'activate') || signature.length > 16384)) {
    return json({ error: 'Unexpected payment header.' }, 400);
  }
  const collectionUrl = `${provider}/v1/collections/${chainId}/${address}`;
  async function capabilities() {
    const response = await fetchProvider(collectionUrl + '/capabilities', {
      headers: { Accept: 'application/json' }, redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(5000),
    });
    if (response.status === 404 || response.status === 405) {
      // An older provider can still serve the original two products.
      return { chainId, collection: address, vaultInventory: { supported: false, vaults: [] } };
    }
    if (!response.ok) throw new Error('Capabilities unavailable');
    const body = await limitedJson(response);
    const snapshotAccess = snapshotAccessCapability(body);
    return { ...inventoryCapability(body, address, chainId), ...(snapshotAccess && { snapshotAccess }) };
  }
  if (action === 'capabilities') {
    try { return json(await capabilities()); }
    catch { return json({ error: 'Vault inventory support is unknown.' }, 502); }
  }
  if (mode !== null) {
    return relaySnapshotAccess({
      mode, head, cursor, number, address, kind, chainId, provider, policy, collectionUrl, signature, storage,
      store: snapshotStore(storage, address, kind, chainId), fetchProvider, capabilities, fingerprint, limitedJson, conflict, json,
      preparePage(body, position, vaults) {
        const snapshot = pageOf(body, address, kind, chainId, null, position, true, vaults);
        if (kind === 'ownership' && snapshot.nextCursor && !snapshot.nextCursor.startsWith(head + ':') ||
            kind === 'activity' && snapshot.nextCursor && snapshot.nextCursor.split(':').length === 3 &&
            !snapshot.nextCursor.startsWith(head + ':')) throw new Error('Page cursor belongs to a different snapshot');
        return snapshot;
      },
    });
  }
  // A local acknowledgement binds publication to the exact checked, paid page.
  // It contains neither the payment signature nor the facilitator receipt.
  const checkedPageKey = async snapshot => 'checked-pages/' + await fingerprint([provider, cursor, refresh, snapshot]);
  let previous, vaults, source, legacyPayment;
  if (dataAction) {
    const store = snapshotStore(storage, address, kind, chainId);
    try {
      if (publishing) {
        let body;
        try { body = await limitedJson(request); }
        catch { return json({ error: 'Invalid collection data page.' }, 400); }
        let snapshot;
        try { snapshot = pageOf(body, address, kind, chainId, null, cursor); }
        catch { return json({ error: 'Invalid collection data page.' }, 400); }
        if (kind === inventoryKind) {
          source = (await storage.read(address, kind, await checkedPageKey(snapshot)))?.value.source;
          if (!source) return json({ error: 'Recover the checked paid vault page before publishing.' }, 409);
        }
        const target = snapshot.indexedThrough;
        if (head !== null && head !== target) return conflict();
        const saved = await store.find(target);
        const current = saved?.manifest;
        if (kind !== inventoryKind && cursor !== null && current?.source) {
          source = (await storage.read(address, kind, await checkedPageKey(snapshot)))?.value.source;
          if (!source) return json({ error: 'Recover the checked paid page before publishing.' }, 409);
        }
        const equal = item => item?.cursor === cursor && item.source === source &&
          JSON.stringify(snapshotOf(item.snapshot, address, kind, chainId)) === JSON.stringify(snapshot);
        const published = page => json({ published: true, page, indexedThrough: target });
        if (cursor === null) {
          if (refresh !== null && (target <= refresh || !await store.find(refresh))) return conflict();
          if (current) return equal(await store.readPage(saved, 1)) ? published(1) : conflict();
          if (refresh === null && await store.find(null) && !await storage.read(address, kind, 'paid-initial/' + target)) return conflict();
          number = 1;
        } else {
          if (!current || source !== current.source || snapshot.startBlock !== current.startBlock || (kind !== inventoryKind && !snapshot.data.length)) return conflict();
          number ??= current.nextCursor === cursor ? current.count + 1 : await store.position(saved, cursor);
          if (number === null) return conflict();
          if (number <= current.count) return equal(await store.readPage(saved, number)) ? published(number) : conflict();
          if (number !== current.count + 1 || current.nextCursor !== cursor) return conflict();
        }
        const committed = await store.commit(saved, snapshot, number, cursor, source);
        return !committed.grant && equal(committed) ? published(number) : conflict();
      }

      // Only an authorization previously forwarded for this operation can
      // recover a response once its destination has already been published.
      const operation = [signature, cursor, head, number, refresh];
      if (kind === inventoryKind) operation.push(provider);
      const attempt = signature && 'attempts/' + await fingerprint(operation);
      const retry = attempt && await storage.read(address, kind, attempt);
      const saved = await store.find(cursor === null ? refresh : head);
      const current = saved?.manifest;
      if (cursor !== null) {
        if (!current) return conflict();
        const requested = number ?? current.count + 1;
        if (requested === current.count + 1 && current.nextCursor === cursor) {
          previous = { startBlock: current.startBlock, indexedThrough: current.head };
        } else {
          // A signed retry may recover an already settled response. The same
          // authorization is replayed by the provider, with no new wallet call.
          const item = retry && await store.readPage(saved, requested);
          if (!item || item.cursor !== cursor) return conflict();
          previous = { startBlock: current.startBlock, indexedThrough: current.head };
        }
      } else if (refresh !== null) {
        if (!current) return conflict();
        if (!retry) {
          if ((await store.find(null))?.manifest.head !== refresh) return conflict();
          const response = await fetchProvider(collectionUrl + '/status', {
            headers: { Accept: 'application/json' }, redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(60000),
          });
          if (!response.ok) throw new Error('Provider status unavailable');
          const status = await limitedJson(response);
          if (status.chainId !== chainId || status.collection?.toLowerCase() !== address || status.status !== 'active' ||
              !blockNumber(status.indexedThrough) || status.indexedThrough <= refresh) {
            return json({ error: 'The provider has no newer finalized snapshot yet.' }, 409);
          }
        }
      } else if (current && !retry) return conflict();
      const providerKey = await fingerprint([provider]);
      const previousAccess = async () => previous ?
        snapshotAccessAt(storage, store, address, kind, providerKey, previous.indexedThrough) :
        latestSnapshotAccess(storage, store, address, kind, providerKey);
      async function duplicatePayment() {
        if (retry) return false;
        const access = await previousAccess();
        return (access?.canResumeStaged || ['active', 'pending'].includes(access?.status)) &&
          (cursor === null ? access.page === 1 && (refresh === null || access.indexedThrough > refresh) : access.cursor === cursor);
      }
      const useAccess = () => json({ code: 'access_active', error: 'Recover the pending payment or import the prepaid page before buying individually.' }, 409);
      if (await duplicatePayment()) return useAccess();
      let review;
      if (kind === inventoryKind) {
        // Pin the advertised custodians when forwarding an authorization. A signed
        // replay uses that review even if the provider's capabilities later change.
        review = retry?.value;
        if (!review) {
          vaults = (await capabilities()).vaultInventory.vaults;
          if (!vaults.length) return json({ error: 'The provider has no reviewed vaults for this collection.' }, 422);
          const pairs = vaults.map(v => v.venue + '/' + v.custodyAddress).sort();
          review = { vaults, source: await fingerprint([provider, pairs]) };
          if (previous && current.source !== review.source) return conflict();
        }
        ({ vaults, source } = review);
        if (previous && current.source !== source) return conflict();
      } else if (previous && current.source) {
        source = await fingerprint([provider]);
        if (source !== current.source) return conflict();
      }
      if (attempt) {
        async function samePosition() {
          if (retry) return true;
          if (previous) {
            const latest = (await store.find(previous.indexedThrough))?.manifest;
            return latest?.nextCursor === cursor && (number === null || latest.count + 1 === number);
          }
          return ((await store.find(null))?.manifest.head ?? null) === refresh;
        }
        legacyPayment = { providerKey, attempt, retry, review, samePosition, duplicatePayment, useAccess,
          pendingKey: individualPendingKey(providerKey, individualPagePosition(previous?.indexedThrough, cursor, refresh)) };
      }
    } catch {
      return json({ error: 'Collection data is unavailable. Retry this request or retry publishing the paid page.' }, 503);
    }
  }

  const query = new URLSearchParams();
  if (cursor !== null) query.set('cursor', kind === 'activity' && head !== null && cursor.split(':').length === 2 ? head + ':' + cursor : cursor);
  if (refresh !== null) query.set('refresh', String(refresh));
  const endpoint = collectionUrl + '/' + action + (query.size ? '?' + query : '');
  const upstreamHeaders = { Accept: 'application/json' };
  const resultHeaders = {};
  let release, markedPending = false, clearPending = false;
  try {
    if (signature) {
      const activation = action === 'activate';
      const activationKey = activation && 'attempts/' + await fingerprint([endpoint, signature]);
      let prior = legacyPayment?.retry;
      if (activationKey) {
        // Onboarding also works before the optional snapshot store is connected.
        try { prior = await storage.read(address, 'activation', activationKey); } catch { /* Treat as first use. */ }
      }
      const refused = await checkSignedPayment(signature, endpoint, policy, Boolean(prior), activation, fetchPaymentChain);
      if (refused) return refused;
      if (activationKey && !prior) {
        try { await storage.write(address, 'activation', activationKey, { forwarded: true }, null); }
        catch { /* Stateless onboarding still checked the currently configured policy. */ }
      }
      upstreamHeaders['Payment-Signature'] = signature;
    }
    if (legacyPayment) {
      const { providerKey, attempt, retry, review, pendingKey, samePosition, duplicatePayment, useAccess } = legacyPayment;
      release = await leaseDatasetPayment(storage, address, kind, providerKey, 'individual');
      if (!release) return json({ code: 'access_pending', error: 'Another payment for this dataset is in progress. Retry the same request.' }, 409);
      if (await duplicatePayment()) return useAccess();
      if (!await samePosition()) return conflict();
      if (!retry) await storage.write(address, kind, attempt, review ?? { forwarded: true }, null);
      await markIndividualPending(storage, address, kind, pendingKey, attempt, true);
      markedPending = true;
    }
    const response = await fetchProvider(endpoint, { method: ['request','activate'].includes(action) ? 'POST' : 'GET',
      headers: upstreamHeaders, redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(60000) });
    if (response.status === 402) {
      clearPending = !response.headers.has('Payment-Response') && !response.headers.has('Pando-Payment-Id');
      const required = response.headers.get('Payment-Required');
      if (!required || required.length > 16384) return json({ error: 'The provider returned an invalid payment challenge.' }, 502);
      return json({ resource: endpoint }, 402, { 'Payment-Required': required });
    }
    if (!response.ok) {
      clearPending = await authoritativeNoCharge(response, signature);
      const details = {};
      if (signature) {
        const id = response.headers.get('Pando-Payment-Id');
        const receipt = response.headers.get('Payment-Response');
        if (id && /^[0-9a-f]{64}$/.test(id)) details['Pando-Payment-Id'] = id;
        if (receipt && receipt.length <= 16384) details['Payment-Response'] = receipt;
      }
      if (clearPending && (action === 'activate' || markedPending)) {
        if (markedPending) {
          await markIndividualPending(storage, address, kind, legacyPayment.pendingKey, legacyPayment.attempt, false);
          markedPending = false;
        }
        return json({ paymentOutcome: 'no-charge', error: 'The provider confirmed that this authorization incurred no charge.' }, response.status, details);
      }
      if (action === 'status' && response.status === 404) {
        const body = await limitedJson(response);
        if (body?.error?.type === 'not_found' && body.error.message === 'Collection is unknown') {
          return json({ code: 'unknown_collection', error: 'Collection is unknown to the data provider.' }, 404);
        }
        return json({ error: 'The collection status endpoint is unavailable. Check PANDO_DATA_ORIGIN.' }, 502);
      }
      return json({ error: response.status === 404 ? 'Collection is unknown to the data provider.' :
        response.status === 409 ? 'Review or settlement is pending. Check collection status before paying.' :
        'The provider could not complete this request. Check collection status and your wallet before retrying.' }, response.status >= 400 && response.status <= 599 ? response.status : 502, details);
    }
    const receipt = response.headers.get('Payment-Response');
    if (signature && receipt && receipt.length <= 16384) resultHeaders['Payment-Response'] = receipt;
    const body = await limitedJson(response);
    if (kinds.includes(action)) {
      if (!signature || !resultHeaders['Payment-Response']) return json({ error: 'Payment receipt unavailable. Check the paying wallet before retrying.' }, 502);
      const snapshot = pageOf(body, address, kind, chainId, previous, cursor, true, vaults);
      if (refresh !== null && snapshot.indexedThrough <= refresh) throw new Error('Refresh did not advance');
      if (source) await storage.write(address, kind, await checkedPageKey(snapshot), { source }, null);
      await storage.write(address, kind, individualPageKey(legacyPayment.providerKey, snapshot.indexedThrough, cursor), { paid: true }, null);
      clearPending = true;
      if (cursor === null && refresh === null) {
        // Two initial authorizations can straddle a newly indexed block.
        // Both returned pages remain publishable even if one publishes first.
        const entry = 'paid-initial/' + snapshot.indexedThrough;
        try { await storage.write(address, kind, entry, { settled: true }, null); }
        catch { return json({ error: 'Retry the same authorization to recover this paid page.' }, 503, resultHeaders); }
      }
      return json(snapshot, 200, resultHeaders);
    }
    if (body?.chainId !== chainId || body.collection?.toLowerCase() !== address || !states.has(body.status)) throw new Error('Invalid status');
    if (body.status === 'declined') {
      const declineReason = ['unsupported_standard', 'insufficient_evidence', 'security_concern'].includes(body.declineReason)
        ? body.declineReason : null;
      return json({ chainId, collection: address, status: 'declined', declineReason, marketplaceConfigured: collections.includes(address) });
    }
    const indexState = ['awaiting_first_scan', 'catching_up', 'caught_up', 'stalled', 'coverage_unverified'].includes(body.indexState) ? body.indexState : null;
    const lastScanAt = typeof body.lastScanAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(body.lastScanAt) ? body.lastScanAt : null;
    return json({ chainId, collection: address, status: body.status, marketplaceConfigured: collections.includes(address),
      indexState, lastScanAt, finalizedHead: blockNumber(body.finalizedHead) ? body.finalizedHead : null,
      startBlock: blockNumber(body.startBlock) ? body.startBlock : null,
      indexedThrough: blockNumber(body.indexedThrough) ? body.indexedThrough : null }, 200, resultHeaders);
  } catch { return json({ error: 'The provider response was unavailable. Check status and your wallet before making another payment.' }, 502, resultHeaders); }
  finally {
    if (clearPending && markedPending) {
      try { await markIndividualPending(storage, address, kind, legacyPayment.pendingKey, legacyPayment.attempt, false); }
      catch { /* Keep the marker until the same authorization is recovered. */ }
    }
    await release?.();
  }
}
