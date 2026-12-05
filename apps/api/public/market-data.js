// The collection preview reads only snapshots already published to this marketplace.
const products = [
  { kind: 'activity', title: 'Finalized transfers', empty: 'No transfer rows on this page.' },
  { kind: 'ownership', title: 'Observed owners', empty: 'No owner rows on this page.' },
  { kind: 'vault-inventory', title: 'Observed NFTX vault holdings', empty: 'No vault holdings observed on this page.' },
];
const activeReads = new WeakMap();
const previewLimit = 3;
const zeroAddress = '0x' + '0'.repeat(40);
const block = value => value.toLocaleString('en-US');

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function addressLabel(address, explorer) {
  const label = element('a', address.slice(0, 6) + '…' + address.slice(-4));
  label.href = explorer + '/address/' + address;
  label.rel = 'noreferrer';
  label.title = address;
  label.setAttribute('aria-label', address);
  return label;
}

function snapshotRow(row, kind, explorer) {
  const item = element('li', `#${row.tokenId} · `);
  if (kind === 'vault-inventory') {
    item.append(row.venue, ' · ', addressLabel(row.custodyAddress, explorer), ` · Block ${block(row.lastTransferBlock)}`);
  } else if (kind === 'ownership') {
    item.append(addressLabel(row.owner, explorer), ` · Block ${block(row.lastTransferBlock)}`);
  } else {
    const action = row.from === zeroAddress ? 'Mint' : row.to === zeroAddress ? 'Burn' : 'Transfer';
    const transaction = element('a', `${action} · Block ${block(row.block)}`);
    transaction.href = explorer + '/tx/' + row.transactionHash;
    transaction.title = row.transactionHash;
    transaction.rel = 'noreferrer';
    item.append(transaction);
    if (row.from !== zeroAddress) item.append(' · From ', addressLabel(row.from, explorer));
    if (row.to !== zeroAddress) item.append(' · To ', addressLabel(row.to, explorer));
  }
  return item;
}

// The public route emits query-only Link targets. Accept adjacent published
// pages for this product and finalized head, independently of version links.
function publishedLinks(header, path, kind, head, page) {
  const links = {};
  for (const item of (header ?? '').split(',')) {
    const link = /^\s*<(\?[^>]+)>; rel="(prev|next)"\s*$/.exec(item);
    if (!link) continue;
    const [, query, relation] = link;
    const params = new URLSearchParams(query);
    const target = page + (relation === 'prev' ? -1 : 1);
    if (target < 1 || params.size !== 3 || params.get('kind') !== kind ||
        params.get('snapshot') !== String(head) || params.get('page') !== String(target)) continue;
    links[relation] = { path: path + '?' + params, number: target };
  }
  return links;
}

async function readSnapshot({ address, chainId, path, signal, optional }, kind, target, range) {
  const response = await fetch(target?.path ?? `${path}?kind=${kind}${optional ? '&preview=1' : ''}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    mode: 'same-origin',
    redirect: 'error',
  });
  if (!target && (response.status === 404 || response.status === 204)) return null;
  if (!response.ok) throw new Error('Snapshot read failed.');
  const snapshot = await response.json();
  if (snapshot?.chainId !== chainId || snapshot.collection !== address || !Array.isArray(snapshot.data) ||
      (kind === 'vault-inventory' && snapshot.coverage !== 'observed-transfers') ||
      !Number.isSafeInteger(snapshot.startBlock) || !Number.isSafeInteger(snapshot.indexedThrough) ||
      snapshot.startBlock < 0 || snapshot.startBlock > snapshot.indexedThrough ||
      (range && (snapshot.startBlock !== range.startBlock || snapshot.indexedThrough !== range.indexedThrough))) {
    throw new Error('Invalid snapshot.');
  }
  const number = target?.number ?? 1;
  return { snapshot, number, links: publishedLinks(response.headers.get('Link'), path, kind, snapshot.indexedThrough, number) };
}

function ownershipLookup(snapshot, context) {
  const form = element('form', '', 'indexed-data-controls');
  const label = element('label', 'Token ID ');
  const input = element('input');
  input.type = 'text';
  input.inputMode = 'numeric';
  input.size = 12;
  input.maxLength = 78;
  input.autocomplete = 'off';
  input.required = true;
  label.append(input);
  const submit = element('button', 'Find observed owner');
  submit.type = 'submit';
  const status = element('p', '', 'note');
  status.setAttribute('role', 'status');
  form.append(label, submit);

  let pending;
  input.addEventListener('input', () => {
    pending?.abort();
    status.replaceChildren();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    pending?.abort();
    if (context.signal.aborted) return;
    const tokenId = input.value.trim();
    if (!/^(0|[1-9]\d{0,77})$/.test(tokenId) || BigInt(tokenId) >= 2n ** 256n) {
      status.textContent = 'Enter a valid decimal token ID.';
      return;
    }

    const controller = new AbortController();
    pending = controller;
    const request = new URLSearchParams({ kind: 'ownership', snapshot: snapshot.indexedThrough, tokenId });
    status.textContent = `Looking up #${tokenId} in published pages…`;
    try {
      const response = await fetch(context.path + '?' + request, {
        signal: AbortSignal.any([context.signal, controller.signal, AbortSignal.timeout(8000)]),
        mode: 'same-origin',
        redirect: 'error',
      });
      if (controller.signal.aborted || context.signal.aborted) return;
      if (response.status === 404) {
        status.textContent = 'This ownership snapshot is unavailable.';
        return;
      }
      if (!response.ok) throw new Error('Ownership lookup failed.');
      const result = await response.json();
      if (controller.signal.aborted || context.signal.aborted) return;
      if (result?.chainId !== snapshot.chainId || result.collection !== snapshot.collection ||
          result.indexedThrough !== snapshot.indexedThrough || result.startBlock !== snapshot.startBlock ||
          result.tokenId !== tokenId || !Number.isSafeInteger(result.publishedPages) || result.publishedPages < 1) throw new Error('Invalid ownership lookup.');
      if (result.match === null) {
        status.textContent = `#${tokenId} was not found in the published ownership pages.` +
          ' ' + importCoverageLabel(result.importCoverage ?? (result.hasContinuation ? 'partial' : 'unknown'));
        return;
      }
      const { owner, lastTransferBlock, page } = result.match;
      if (result.match.tokenId !== tokenId || !/^0x[\da-f]{40}$/.test(owner) || !Number.isSafeInteger(lastTransferBlock) ||
          lastTransferBlock < snapshot.startBlock || lastTransferBlock > snapshot.indexedThrough ||
          !Number.isSafeInteger(page) || page < 1 || page > result.publishedPages) {
        throw new Error('Invalid ownership match.');
      }
      const link = element('a', `View published page ${page}`);
      const selection = new URLSearchParams({ ownership: page, ownershipSnapshot: snapshot.indexedThrough });
      link.href = context.viewPath + '?' + selection + '#ownership';
      status.replaceChildren(`#${tokenId} last observed with `, addressLabel(owner, context.explorer), ` · Block ${block(lastTransferBlock)} · `, link);
    } catch {
      if (!controller.signal.aborted && !context.signal.aborted) status.textContent = 'Ownership lookup is temporarily unavailable. Try again.';
    }
  });
  return [form, status];
}

function importCoverageLabel(coverage) {
  if (coverage === 'complete') return 'All pages for this block range are published.';
  if (coverage === 'partial') return 'Partial import. More pages are available for this block range.';
  return 'Import coverage unknown. The last published page has no continuation information.';
}

function snapshotPreview(product, first, context) {
  const { kind, title, empty } = product;
  const { snapshot } = first;
  const preview = element('div');
  const network = context.chainId === 57073 ? 'Ink' : 'Ethereum';
  const range = `Finalized ${network} blocks ${block(snapshot.startBlock)}–${block(snapshot.indexedThrough)}.`;
  preview.append(element('h3', title), element('p', range, 'note'));
  if (kind === 'ownership') {
    preview.append(element('p', 'Last owners observed in this block range.', 'note'), ...ownershipLookup(snapshot, context));
  } else if (kind === 'vault-inventory') {
    preview.append(element('p', 'Historical custody. Tokens held throughout the range can be absent. Current price and redemption eligibility require a live check.', 'note'));
  }

  const rows = element('div');
  const controls = element('div', '', 'indexed-data-controls');
  const paging = element('div', '', 'indexed-data-controls');
  const status = element('p', '', 'note');
  status.setAttribute('role', 'status');
  const toggle = element('button');
  const previous = element('button', 'Previous page');
  const next = element('button', 'Next page');
  for (const button of [toggle, previous, next]) button.type = 'button';
  previous.setAttribute('aria-label', 'Previous page of ' + title.toLowerCase());
  next.setAttribute('aria-label', 'Next page of ' + title.toLowerCase());
  paging.append(previous, next);

  let current = first;
  let expanded = false;
  let loading = false;
  // Keep the first page and the most recently left page in memory.
  let lastPage = null;

  function renderRows(page, full) {
    const data = page.snapshot.data;
    const content = [element('p', importCoverageLabel(page.snapshot.importCoverage), 'note')];
    if (data.length) {
      if (kind === 'vault-inventory') content.push(element('p', data.length + ' observed on this page.', 'note'));
      const list = element('ul');
      list.append(...(full ? data : data.slice(0, previewLimit)).map(row => snapshotRow(row, kind, context.explorer)));
      content.push(list);
    } else {
      content.push(element('p', empty, 'note'));
    }
    rows.replaceChildren(...content);
  }

  function updateControls() {
    const label = expanded ? 'Collapse page' : 'Show full page';
    toggle.textContent = label;
    toggle.setAttribute('aria-label', `${label} of ${title.toLowerCase()}`);
    toggle.setAttribute('aria-expanded', String(expanded));
    paging.hidden = !expanded || (!current.links.prev && !current.links.next);
    status.hidden = !expanded && current.number === 1;
    previous.setAttribute('aria-disabled', String(loading || !current.links.prev));
    next.setAttribute('aria-disabled', String(loading || !current.links.next));
  }

  function pageStatus() {
    const count = current.snapshot.data.length;
    return `Page ${current.number} · ${count} ${count === 1 ? 'row' : 'rows'}`;
  }

  async function move(relation) {
    const target = current.links[relation];
    if (!expanded || !target || loading || context.signal.aborted) return;
    loading = true;
    updateControls();
    status.textContent = `Loading page ${target.number}…`;
    try {
      const cached = target.number === 1 ? first : lastPage?.number === target.number ? lastPage : null;
      const page = cached ?? await readSnapshot(context, kind, target, snapshot);
      if (context.signal.aborted) return;
      renderRows(page, expanded);
      lastPage = current;
      current = page;
      status.textContent = pageStatus();
    } catch {
      if (!context.signal.aborted) status.textContent = `${pageStatus()}. Page ${target.number} is unavailable. Try again.`;
    } finally {
      loading = false;
      if (!context.signal.aborted) updateControls();
    }
  }

  renderRows(first, false);
  if (snapshot.data.length > previewLimit || first.links.next) {
    toggle.addEventListener('click', () => {
      expanded = !expanded;
      renderRows(current, expanded);
      updateControls();
      if (!loading) status.textContent = pageStatus();
    });
    previous.addEventListener('click', () => void move('prev'));
    next.addEventListener('click', () => void move('next'));
    controls.append(toggle, paging);
    preview.append(controls, status);
    updateControls();
  }
  preview.append(rows);
  return preview;
}

async function renderPreviews(container, context) {
  const selectedHeads = new URLSearchParams();
  const results = await Promise.all(products.map(async product => {
    try {
      const first = await readSnapshot(context, product.kind);
      if (!first || context.signal.aborted) return null;
      const preview = snapshotPreview(product, first, context);
      return { preview, head: first.snapshot.indexedThrough, kind: product.kind };
    } catch {
      const preview = element('div');
      preview.append(element('h3', product.title), element('p', 'Temporarily unavailable.', 'note'));
      return { preview };
    }
  }));
  if (context.signal.aborted) return;
  const previews = results.filter(Boolean);
  if (!previews.length) return;

  const columns = element('div', '', 'indexed-data-previews');
  for (const { preview, head, kind } of previews) {
    columns.append(preview);
    if (head !== undefined) selectedHeads.set(kind + 'Snapshot', String(head));
  }
  const browse = element('a', 'Browse published snapshots');
  browse.href = context.viewPath + (selectedHeads.size ? '?' + selectedHeads : '');
  container.replaceChildren(element('h2', 'Indexed collection data'), columns, browse);
  container.hidden = false;
}

export function showMarketData(container, address, chainId = 1, optional = false) {
  if (!container) return;
  const previous = activeReads.get(container);
  if (previous?.address === address && previous?.chainId === chainId) return previous.ready;
  previous?.controller.abort();
  container.hidden = true;
  container.replaceChildren();
  if (![1, 57073].includes(chainId) || !/^0x[\da-f]{40}$/.test(address)) {
    activeReads.delete(container);
    return;
  }

  const ink = chainId === 57073;
  const identity = ink ? '57073/' + address : address;
  const controller = new AbortController();
  const context = {
    address, chainId, signal: controller.signal, optional, path: `/v1/market-data/${identity}`,
    viewPath: `/operator/data/view/${identity}`,
    explorer: ink ? 'https://explorer.inkonchain.com' : 'https://etherscan.io',
  };
  const ready = renderPreviews(container, context);
  activeReads.set(container, { address, chainId, controller, ready });
  return ready;
}

const catalogue = document.querySelector('[data-indexed-collection]');
if (catalogue) {
  const chainId = Number(catalogue.dataset.chainId ?? 1);
  void showMarketData(catalogue, catalogue.dataset.indexedCollection, chainId, chainId === 1);
}
