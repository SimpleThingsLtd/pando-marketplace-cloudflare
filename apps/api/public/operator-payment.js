import { pinWallet } from "./wallet-provider.js";
// The operator pays for one data request. The server receives only an expiring x402 authorization.
const networks = new Map([
  ['eip155:84532', { chain: 84532, label: 'Base Sepolia (test)', asset: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', name: 'USDC' }],
  ['eip155:8453', { chain: 8453, label: 'Base mainnet', asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', name: 'USD Coin' }],
]);
const address = /^0x[0-9a-f]{40}$/i;
const domainFields = [['name','string'], ['version','string'], ['chainId','uint256'], ['verifyingContract','address']];
const transferFields = [['from','address'], ['to','address'], ['value','uint256'], ['validAfter','uint256'], ['validBefore','uint256'], ['nonce','bytes32']];
const fields = list => list.map(([name, type]) => ({ name, type }));
const decodeHeader = value => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(value), c => c.charCodeAt(0))));

function exactPayment(terms, resource) {
  const network = networks.get(terms?.network);
  if (!network || terms.scheme !== 'exact' || terms.asset?.toLowerCase() !== network.asset ||
      terms.extra?.name !== network.name || terms.extra.version !== '2' || ![undefined,'eip3009'].includes(terms.extra.assetTransferMethod) ||
      ![undefined,'authorization'].includes(terms.extra.paymentFlow) || !address.test(terms.payTo) || /^0x0{40}$/i.test(terms.payTo) ||
      typeof terms.amount !== 'string' || !/^[1-9]\d{0,77}$/.test(terms.amount) || BigInt(terms.amount) >= 2n ** 256n ||
      !Number.isSafeInteger(terms.maxTimeoutSeconds) || terms.maxTimeoutSeconds < 1 || terms.maxTimeoutSeconds > 600) {
    throw new Error('This wallet console supports exact USDC payments on Base and Base Sepolia with an expiry of up to ten minutes.');
  }
  const decimal = BigInt(terms.amount);
  const fraction = String(decimal % 1000000n).padStart(6, '0').replace(/0+$/, '');
  const displayAmount = String(decimal / 1000000n) + (fraction ? '.' + fraction : '') + ' USDC';
  return { resource, terms, network, displayAmount };
}

export function withinPaymentPolicy({ resource, terms }, policy) {
  return Boolean(policy && new URL(resource).origin === policy.origin && terms.network === policy.network &&
    terms.payTo.toLowerCase() === policy.payTo?.toLowerCase() && /^[1-9]\d{0,17}$/.test(policy.maxAmount ?? '') &&
    BigInt(terms.amount) <= BigInt(policy.maxAmount));
}

export function reviewChallenge(encoded, resource, policy) {
  const declaration = decodeHeader(encoded);
  if (declaration.x402Version !== 2 || declaration.resource?.url !== resource ||
      declaration.accepts?.length !== 1 || Object.keys(declaration.extensions ?? {}).length) throw new Error('Unexpected x402 resource or terms.');
  const quote = exactPayment(declaration.accepts[0], resource);
  if (!withinPaymentPolicy(quote, policy)) throw new Error('The payment differs from the provider, recipient, network or spending limit configured in your hosting dashboard.');
  return quote;
}

export function readSignedPayment(encoded, resource) {
  const signed = decodeHeader(encoded);
  if (signed.x402Version !== 2 || signed.resource?.url !== resource || Object.keys(signed.extensions ?? {}).length) {
    throw new Error('The signed payment is for a different resource or protocol.');
  }
  const quote = exactPayment(signed.accepted, resource);
  const { authorization, signature } = signed.payload;
  if (Object.keys(signed.payload).length !== 2 || !/^0x[0-9a-f]{130}$/i.test(signature) ||
      !address.test(authorization?.from) || authorization.to?.toLowerCase() !== quote.terms.payTo.toLowerCase() ||
      authorization.value !== quote.terms.amount || authorization.validAfter !== '0' ||
      typeof authorization.validBefore !== 'string' || !/^[1-9]\d{0,11}$/.test(authorization.validBefore) ||
      !/^0x[0-9a-f]{64}$/i.test(authorization.nonce)) throw new Error('The signed USDC authorization differs from its payment terms.');
  return { ...quote, authorization, signature };
}

export function paymentTypedData(network, authorization) {
  return { primaryType: 'TransferWithAuthorization', types: { EIP712Domain: fields(domainFields), TransferWithAuthorization: fields(transferFields) },
    domain: { name: network.name, version: '2', chainId: network.chain, verifyingContract: network.asset }, message: authorization };
}

export async function signPayment(quote, wallet, reviewedAccount) {
  if (!wallet?.request) throw new Error('Choose an installed wallet.');
  const { terms, network } = quote;
  const [account] = await wallet.request({ method: 'eth_accounts' });
  if (!address.test(account) || account.toLowerCase() !== reviewedAccount?.toLowerCase()) throw new Error('The paying account changed. Review the price again.');
  if (Number(await wallet.request({ method: 'eth_chainId' })) !== network.chain) throw new Error('Switch your wallet to ' + network.label + ' and try again.');
  const nonce = '0x' + Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
  const authorization = { from: account, to: terms.payTo, value: terms.amount, validAfter: '0',
    validBefore: String(Math.floor(Date.now() / 1000) + terms.maxTimeoutSeconds), nonce };
  const typed = paymentTypedData(network, authorization);
  const signature = await wallet.request({ method: 'eth_signTypedData_v4', params: [account, JSON.stringify(typed)] });
  if (!/^0x[0-9a-f]{130}$/i.test(signature)) throw new Error('The wallet returned an unsupported signature.');
  const payload = { x402Version: 2, resource: { url: quote.resource }, accepted: terms, payload: { authorization, signature } };
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  return btoa(Array.from(bytes, b => String.fromCharCode(b)).join(''));
}

const inventoryKind = 'vault-inventory';
const dataLabels = { activity: 'recent transfers', ownership: 'indexed owners', [inventoryKind]: 'observed NFTX vault holdings' };
const payable = action => action === 'activate' || Object.hasOwn(dataLabels, action);
const vaultCoverage = 'Historical holdings observed in finalized transfers. A live quote and redemption check are separate. A short or empty page can have a paid continuation.';
const keyPrefix = 'pando.operator.payment.v1/';
// Keep pre-Ink session keys readable when the operator upgrades an Ethereum market.
const scopedAsset = (asset, chainId = 1) => chainId === 1 ? asset : chainId + '/' + asset;
const purchaseKey = ({ provider, asset, chainId, action, query }) => keyPrefix + JSON.stringify([provider, scopedAsset(asset, chainId), action, query]);

function resourceUrl({ provider, asset, action, query, chainId = 1 }) {
  const selection = new URLSearchParams(query);
  const params = new URLSearchParams();
  if (selection.get('access') === 'snapshot') {
    params.set('access', 'snapshot');
    params.set('snapshot', selection.get('snapshot'));
  }
  const cursor = selection.get('cursor');
  if (cursor) {
    const legacy = action === 'activity' && cursor.split(':').length === 2;
    params.set('cursor', legacy ? selection.get('snapshot') + ':' + cursor : cursor);
  }
  if (selection.has('refresh')) params.set('refresh', selection.get('refresh'));
  return provider + '/v1/collections/' + chainId + '/' + asset + '/' + action + (params.size ? '?' + params : '');
}

function purchaseLabel({ action, query }) {
  if (action === 'activate') return 'One-time collection indexing';
  const selection = new URLSearchParams(query);
  if (selection.get('access') === 'snapshot') return 'Prepaid snapshot access for ' + dataLabels[action];
  const page = selection.has('refresh') ? 'Refresh from a finalized head newer than ' + selection.get('refresh') + ', page 1' :
    'Page ' + (selection.get('page') ?? 1);
  return page + ' of ' + dataLabels[action];
}

function tabPurchases() {
  const entries = new Map();
  let storage;
  try {
    storage = window.sessionStorage;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key.startsWith(keyPrefix)) continue;
      try {
        const purchase = JSON.parse(storage.getItem(key));
        if (![1, 57073].includes(purchase.chainId ?? 1) || purchaseKey(purchase) !== key || !address.test(purchase.asset) || !payable(purchase.action) ||
            typeof purchase.query !== 'string' || new URL(purchase.provider).origin !== purchase.provider) throw new Error();
        if (purchase.page) {
          if (purchase.action === 'activate' || !purchase.receipt || purchase.signature || purchase.page.collection !== purchase.asset ||
              purchase.page.chainId !== (purchase.chainId ?? 1) || !Array.isArray(purchase.page.data)) throw new Error();
        } else {
          readSignedPayment(purchase.signature, resourceUrl(purchase));
        }
        entries.set(key, { purchase, saved: true });
      } catch { entries.set(key, { saved: true }); }
    }
  } catch { storage = null; }
  function save(purchase) {
    const key = purchaseKey(purchase);
    const entry = { purchase, saved: false, previous: entries.get(key)?.saved || entries.get(key)?.previous };
    entries.set(key, entry);
    try {
      storage.setItem(key, JSON.stringify(purchase));
      entry.saved = true;
    } catch { /* Keep the current version in memory and any earlier atomic write on disk. */ }
    return entry.saved;
  }
  function remove(key) {
    const entry = entries.get(key);
    if (entry.saved || entry.previous) {
      try { storage.removeItem(key); }
      catch { throw new Error('Tab storage could not clear this recovery copy. Try clearing it again before closing the tab.'); }
    }
    entries.delete(key);
  }
  return { entries, available: Boolean(storage), save, remove };
}

function mount(root) {
  document.body.dataset.dataPayment = "";
  const policy = { origin: root.dataset.origin, network: root.dataset.payNetwork, payTo: root.dataset.payTo, maxAmount: root.dataset.maxAmount };
  const chainId = Number(root.dataset.chainId ?? 1);
  if (![1, 57073].includes(chainId)) return;
  const byId = id => document.getElementById(id);
  const token = byId('token'), collection = byId('collection'), state = byId('state');
  const check = byId('check'), next = byId('next'), pay = byId('pay'), review = byId('review');
  const refresh = byId('refresh'), payPublish = byId('pay-publish');
  const published = byId('published'), kindSelect = byId('kind');
  const priceAccess = byId('snapshot-price'), importAccess = byId('snapshot-import');
  const newerAccess = byId('snapshot-newer'), pauseAccess = byId('snapshot-pause'), accessState = byId('snapshot-state');
  let snapshotTerms = null, providerStart = null, paused = false;
  const purchases = tabPurchases();
  let pending = null, nextAction = null, imports = null, providerHead = null, busy = false;
  window.addEventListener('hub:wallet', () => {
    if (pending && (window.hubWalletSession?.epoch !== pending.epoch)) {
      pending = null;
      review.hidden = true;
      state.textContent = 'The paying wallet changed. Check the price again.';
    }
  });
  function reset() {
    priceAccess.hidden = newerAccess.hidden = importAccess.hidden = pauseAccess.hidden = accessState.hidden = true;
    snapshotTerms = providerStart = null;
    next.hidden = refresh.hidden = review.hidden = published.hidden = byId('product').hidden = true;
    pending = nextAction = imports = providerHead = null;
    state.textContent = '';
    byId('index-progress').hidden = byId('tracking').hidden = true;
    byId('setup-link').href = '/setup';
  }
  token.addEventListener('input', reset);
  collection.addEventListener('input', reset);
  function offer(label, action) {
    next.textContent = label;
    next.hidden = false;
    nextAction = action;
  }
  async function run(action) {
    if (busy || !action) return;
    busy = true;
    const controls = [check, next, refresh, priceAccess, newerAccess, importAccess, pay, payPublish, token, collection, kindSelect, byId('purchases')];
    for (const element of controls) element.disabled = true;
    try { await action(); }
    catch (error) { state.textContent = error.message || 'Request failed.'; }
    finally {
      busy = false;
      for (const element of controls) element.disabled = false;
    }
  }
  function marketAddress() {
    const value = collection.value.trim().toLowerCase();
    if (!address.test(value) || /^0x0{40}$/.test(value)) throw new Error('Enter a collection address for this network.');
    return value;
  }
  async function call(action, options = {}) {
    const asset = options.asset ?? marketAddress();
    if (!token.value) throw new Error('Enter your hosting project’s MARKET_ADMIN_TOKEN.');
    const headers = { Authorization: 'Bearer ' + token.value };
    if (options.signature) headers['Payment-Signature'] = options.signature;
    if (options.body) headers['Content-Type'] = 'application/json';
    const query = options.query ? '?' + options.query : '';
    return fetch('/operator/data/api/' + scopedAsset(asset, chainId) + '/' + action + query, { method: 'POST', headers, redirect: 'error',
      cache: 'no-store', credentials: 'omit', body: options.body ? JSON.stringify(options.body) : undefined });
  }
  async function showStatus() {
    reset();
    const asset = marketAddress();
    const bookmark = '/operator/data?collection=' + asset;
    byId('tracking').href = bookmark;
    byId('tracking').hidden = false;
    byId('setup-link').href = '/setup?collection=' + asset;
    const response = await call('status');
    const status = await response.json();
    if (response.status === 404 && status.code === 'unknown_collection') {
      state.textContent = 'The provider has no indexing request for this collection. Request a free review, then return to this status page.';
      return offer('Request collection review', () => requestResource('request'));
    }
    if (!response.ok) throw new Error(status.error);
    switch (status.status) {
      case 'declined': {
        const reason = {
          unsupported_standard: 'The collection uses an unsupported token standard.',
          insufficient_evidence: 'The provider had insufficient evidence to approve indexing.',
          security_concern: 'The provider identified a security concern.',
        };
        const explanation = Object.hasOwn(reason, status.declineReason) ? reason[status.declineReason] : '';
        state.textContent = ['The provider declined this indexing request.', explanation,
          'Contact the data provider if you need clarification about the decision.'].filter(Boolean).join(' ');
        break;
      }
      case 'requested': state.textContent = 'The collection is waiting for provider review. Return to this page and choose Check collection for the decision.'; break;
      case 'settlement_pending': state.textContent = 'The provider is checking the incorporation payment. Check status again later.'; break;
      case 'approved':
        state.textContent = Number.isSafeInteger(status.startBlock)
          ? 'The provider approved indexing from block ' + status.startBlock + '.'
          : 'The provider approved this collection for indexing.';
        offer('Get incorporation price', () => requestResource('activate', {}, status.startBlock));
        break;
      case 'active':
        providerHead = status.indexedThrough;
        providerStart = status.startBlock;
        const progress = byId('index-progress');
        const messages = {
          awaiting_first_scan: 'Waiting for the first finalized block scan.',
          catching_up: 'Catching up with the last observed finalized block.',
          caught_up: 'Caught up to the finalized head at the last scan.',
          stalled: 'Indexing has stalled. Check again later for progress.',
          coverage_unverified: 'The provider is verifying historical coverage.',
        };
        progress.textContent = 'Provider indexing is active. No further incorporation payment is needed. ' +
          (messages[status.indexState] ?? 'Check again for updated scan progress.');
        if (Number.isSafeInteger(providerStart)) progress.textContent += ' Start block ' + providerStart + '.';
        if (Number.isSafeInteger(providerHead)) progress.textContent += ' Indexed through block ' + providerHead + '.';
        if (Number.isSafeInteger(status.finalizedHead)) progress.textContent += ' Last observed finalized head ' + status.finalizedHead + '.';
        if (status.lastScanAt) progress.textContent += ' Last scan ' + status.lastScanAt + '.';
        progress.hidden = false;
        if (status.marketplaceConfigured === false) {
          state.textContent = 'Add this collection to your marketplace before importing data.';
          break;
        }
        if (status.indexedThrough !== null) {
          const [response, capability] = await Promise.all([
            call('imports'),
            call('capabilities').then(res => res.ok ? res.json() : null).catch(() => null),
          ]);
          const data = await response.json();
          if (!response.ok) throw new Error(data.error);
          imports = data;
          const terms = capability?.snapshotAccess;
          if (capability?.chainId === chainId && capability.collection === marketAddress() &&
              Number.isSafeInteger(terms?.maxPages) && terms.maxPages > 0 &&
              terms.pageSize === 100 && terms.durationSeconds === 86400) snapshotTerms = terms;
          const available = capability?.chainId === chainId && capability.collection === marketAddress() &&
            capability.vaultInventory?.supported === true && Boolean(data[inventoryKind]);
          const option = byId('vault-product');
          option.disabled = option.hidden = !available;
          if (!available && kindSelect.value === inventoryKind) kindSelect.value = 'activity';
          byId('vault-notice').textContent = available ? '' : 'NFTX vault inventory support is unknown or unavailable for this collection.';
          byId('product').hidden = false;
          selectProduct();
        }
        published.href = '/operator/data/view/' + scopedAsset(marketAddress(), chainId);
        published.hidden = false;
        break;
    }
  }
  function selectProduct() {
    if (!imports) return;
    pending = nextAction = null;
    next.hidden = refresh.hidden = review.hidden = true;
    const action = kindSelect.value;
    if (action === inventoryKind && byId('vault-product').disabled) return;
    if (!byId('vault-product').disabled) byId('vault-notice').textContent = action === inventoryKind ? vaultCoverage : '';
    const progress = imports[action];
    showAccess(progress);
    const access = progress.access;
    const prepaid = Boolean(access && (access.status === 'active' || access.status === 'pending' || access.canResumeStaged));
    if (!progress.pages) {
      state.textContent = 'No pages published for this dataset.';
      if (!prepaid || access.indexedThrough !== providerHead) offer('Get price for page 1', () => requestResource(action));
      return;
    }
    state.textContent = progress.pages + ' page(s) published for finalized blocks ' + progress.startBlock + '–' + progress.indexedThrough + '.';
    if (progress.nextCursor) {
      if (!prepaid || access.indexedThrough !== progress.indexedThrough) offer('Get price for page ' + (progress.pages + 1), () => requestResource(action, {
        cursor: progress.nextCursor, snapshot: progress.indexedThrough, page: progress.pages + 1,
      }));
    } else {
      state.textContent += progress.importCoverage === 'complete' ? ' All pages for this block range are published.' :
        ' Import coverage unknown. No continuation information is available.';
    }
    refresh.hidden = !(providerHead > progress.indexedThrough) || (prepaid && access.indexedThrough === providerHead);
    refresh.textContent = 'Get refresh price';
  }
  function canImport(access) {
    return access?.canResumeStaged === true || (access?.status === 'active' && access.expiresAt > Date.now() / 1000);
  }
  function showAccess(progress) {
    const access = progress.access;
    priceAccess.hidden = newerAccess.hidden = importAccess.hidden = accessState.hidden = true;
    if (!snapshotTerms && !access) return;
    accessState.hidden = false;
    let message = '';
    if (access) {
      const states = {
        active: 'Prepaid access is ready to import.',
        expired: 'Prepaid access expired.',
        exhausted: 'Prepaid page allowance exhausted.',
        complete: 'Snapshot import complete.',
        pending: 'Payment confirmation pending. Check status or retry the saved signed request.',
        failed: 'Snapshot access failed. Check status before retrying.',
      };
      message = states[access.status] ?? 'Snapshot access status unknown. Check collection again.';
      if (Number.isSafeInteger(access.startBlock) && Number.isSafeInteger(access.indexedThrough)) message += ' Finalized blocks ' + access.startBlock + '–' + access.indexedThrough + '.';
      if (Number.isSafeInteger(access.pagesUsed)) message += ' ' + access.pagesUsed + ' of ' + access.maxPages + ' prepaid pages used.';
      if (Number.isSafeInteger(access.expiresAt)) message += ' Expires ' + new Date(access.expiresAt * 1000).toISOString() + '.';
      if (canImport(access)) {
        importAccess.hidden = false;
        importAccess.textContent = access.canResumeStaged ? 'Resume prepaid publication' : 'Import remaining prepaid pages';
        if (access.canResumeStaged) message += ' A saved page is ready to publish.';
      } else if (access.status === 'active') message = 'Prepaid access expired. Check collection again.';
    }
    const target = snapshotTarget(progress);
    if (snapshotTerms && !access?.canResumeStaged && (!access || ['expired', 'exhausted', 'complete'].includes(access.status))) {
      const valid = choice => Number.isSafeInteger(choice.start) && Number.isSafeInteger(choice.head) && choice.head >= choice.start;
      if (target && valid(target)) {
        priceAccess.hidden = false;
        message += ' One payment covers up to ' + snapshotTerms.maxPages + ' pages of this dataset for 24 hours.';
        newerAccess.hidden = !(providerHead > target.head && valid({ start: providerStart, head: providerHead }));
      }
    }
    accessState.textContent = message.trim();
    accessState.hidden = !accessState.textContent;
  }
  function snapshotTarget(progress) {
    const access = progress.access;
    if (['expired', 'exhausted'].includes(access?.status) && (access.page === 1 || access.cursor)) {
      return { start: access.startBlock, head: access.indexedThrough, page: access.page, cursor: access.cursor };
    }
    if (progress.pages && progress.nextCursor) return { start: progress.startBlock, head: progress.indexedThrough,
      page: progress.pages + 1, cursor: progress.nextCursor };
    if (!progress.pages || providerHead > progress.indexedThrough) return { start: providerStart, head: providerHead };
    return null;
  }
  function requestAccess(latest) {
    const kind = kindSelect.value;
    const target = latest ? { start: providerStart, head: providerHead } : snapshotTarget(imports[kind]);
    const selection = { access: 'snapshot', snapshot: target.head };
    if (target.cursor) Object.assign(selection, { cursor: target.cursor, page: target.page });
    return requestResource(kind, selection, target.start, snapshotTerms);
  }
  priceAccess.addEventListener('click', () => run(() => requestAccess(false)));
  newerAccess.addEventListener('click', () => run(() => requestAccess(true)));
  pauseAccess.addEventListener('click', () => {
    paused = true;
    pauseAccess.hidden = true;
    accessState.textContent = 'Finishing the current page before pausing.';
  });
  importAccess.addEventListener('click', () => run(async () => {
    const kind = kindSelect.value, progress = imports[kind];
    let access = progress.access;
    paused = false;
    pauseAccess.hidden = false;
    try {
      while (!paused && canImport(access)) {
        const { page, indexedThrough, maxPages, pagesUsed } = access;
        if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pagesUsed) ||
            pagesUsed < 0 || !Number.isSafeInteger(maxPages) || (pagesUsed >= maxPages && !access.canResumeStaged)) throw new Error('Unknown prepaid page allowance.');
        accessState.textContent = 'Importing prepaid page ' + page + '…';
        const query = new URLSearchParams({ access: 'import', snapshot: indexedThrough, page }).toString();
        const response = await call(kind, { query });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || 'The host could not import this page.');
        if (body.published !== true || body.page !== page || body.indexedThrough !== indexedThrough ||
            body.access?.indexedThrough !== indexedThrough || body.access.maxPages !== maxPages ||
            body.access.pagesUsed !== pagesUsed + 1 || (body.access.status === 'active' && body.access.page !== page + 1)) {
          throw new Error('Publication progress is unknown.');
        }
        access = body.access;
      }
      await statusAfter(paused ? 'Import paused.' : 'Prepaid import stopped.');
    } catch (error) {
      pauseAccess.hidden = importAccess.hidden = true;
      accessState.textContent = 'Import stopped. ' + (error.message || 'Publication is unconfirmed.') +
        ' Choose Check collection for saved progress before resuming. Retrying a prepaid page uses the existing payment.';
    } finally { pauseAccess.hidden = true; }
  }));
  kindSelect.addEventListener('change', selectProduct);
  refresh.addEventListener('click', () => run(() => {
    const action = kindSelect.value;
    return requestResource(action, { refresh: imports[action].indexedThrough });
  }));

  function renderPurchases() {
    const list = byId('purchases');
    list.replaceChildren();
    byId('storage-notice').textContent = purchases.available ?
      'Saved purchases can be recovered after reloading this tab. Closing the tab normally ends browser recovery.' :
      'Tab storage is unavailable. Keep this page open through payment and publication. Reloading or closing it loses in-memory recovery.';
    byId('recovery').hidden = purchases.entries.size === 0;
    for (const [key, entry] of purchases.entries) {
      const purchase = entry.purchase;
      const card = document.createElement('article');
      const actions = document.createElement('div');
      actions.className = 'actions';
      function add(tag, text, parent = card) {
        const node = document.createElement(tag);
        node.textContent = text;
        parent.append(node);
        return node;
      }
      function button(label, action) {
        add('button', label, actions).addEventListener('click', () => run(action));
      }
      if (purchase) {
        add('h3', (purchase.page ? 'Paid page' : 'Signed request') + ' · ' + purchaseLabel(purchase));
        add('p', resourceUrl(purchase));
        const selection = new URLSearchParams(purchase.query);
        if (selection.has('snapshot')) add('p', 'Selected snapshot ' + selection.get('snapshot') + (selection.has('cursor') ? ', cursor ' + selection.get('cursor') : '') + '.');
        if (purchase.page) {
          add('p', 'Finalized through block ' + purchase.page.indexedThrough + '. Publishing this saved page is free.');
        } else {
          const signed = readSignedPayment(purchase.signature, resourceUrl(purchase));
          const auth = signed.authorization;
          add('p', signed.displayAmount + ' on ' + signed.network.label + ' to ' + auth.to + '.');
          add('p', 'Paying wallet ' + auth.from + '. Authorization deadline ' + new Date(Number(auth.validBefore) * 1000).toISOString() +
            '. A retry before expiry can complete this payment. A recorded result can be recovered for 24 hours after settlement or confirmed reconciliation.');
        }
        if (purchase.paymentId) add('p', 'Payment reference for provider reconciliation: ' + purchase.paymentId);
        if (purchase.receipt) {
          const details = add('details', '');
          add('summary', 'Settlement receipt', details);
          add('p', purchase.receipt, details);
        }
        if (purchase.action !== 'activate') {
          const link = add('a', 'View published collection data');
          const head = purchase.page?.indexedThrough ?? selection.get('snapshot');
          const target = head == null ? '' : '?' + purchase.action + 'Snapshot=' + head + '&' + purchase.action + '=' + (selection.get('page') ?? 1);
          link.href = '/operator/data/view/' + scopedAsset(purchase.asset, purchase.chainId) + target + '#' + purchase.action;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
        }
        if (entry.saved) add('p', 'Saved for reload in this tab.');
        else add('p', 'In memory only. Keep this page open.' + (entry.previous ? ' A reload restores the earlier saved request.' : ' Reloading loses this purchase’s recovery details.'));
        if (purchase.provider === root.dataset.origin && (purchase.chainId ?? 1) === chainId) {
          button(purchase.page ? 'Publish paid page' : 'Send signed request', () => recover(purchase));
        } else {
          add('p', 'Restore the original data provider and collection network in your hosting settings, then reload this tab to recover this purchase.');
        }
      } else {
        add('p', 'Unreadable saved purchase. Check your paying wallet and published data before clearing it.');
      }
      button('Clear this purchase', () => {
        const label = purchase ? purchaseLabel(purchase) + ' for ' + purchase.asset + ' at ' + purchase.provider : 'this unreadable purchase';
        if (!window.confirm('Clear the recovery copy of ' + label + '? This cannot cancel a payment. Save any needed receipt or payment reference first.')) return;
        purchases.remove(key);
        renderPurchases();
        reset();
        state.textContent = 'Recovery copy cleared. Check collection to continue.';
      });
      card.append(actions);
      list.append(card);
    }
  }

  async function recover(purchase, publishOnSuccess = false) {
    if (purchase.provider !== root.dataset.origin || (purchase.chainId ?? 1) !== chainId) throw new Error('Restore the original collection network and data provider before recovery.');
    if (!token.value) throw new Error('Enter your hosting project’s MARKET_ADMIN_TOKEN.');
    reset();
    collection.value = purchase.asset;
    if (purchase.action !== 'activate') kindSelect.value = purchase.action;
    const action = purchase.page ? (purchase.action === 'activity' ? 'publish' : 'publish-' + purchase.action) : purchase.action;
    state.textContent = purchase.page ? 'Publishing the paid page…' : 'Waiting for the data provider…';
    let response, body;
    try {
      response = await call(action, { asset: purchase.asset, query: purchase.query, signature: purchase.signature, body: purchase.page });
      // The response body can be interrupted after its reconciliation headers arrive.
      const id = response.headers.get('Pando-Payment-Id')?.match(/^[0-9a-f]{64}$/)?.[0];
      const receipt = response.headers.get('Payment-Response');
      if (!purchase.page && (receipt || id)) {
        if (receipt) purchase.receipt = receipt;
        if (id) purchase.paymentId = id;
        purchases.save(purchase);
        renderPurchases();
      }
      body = await response.json();
    } catch {
      throw new Error(purchase.page ? 'Publication confirmation was interrupted. Retry publishing the saved paid page.' :
        'The response was interrupted. Choose Send signed request to retry the same authorization.');
    }
    if (!response.ok) {
      if (response.status === 401) throw new Error('Replace the marketplace admin token above and retry.');
      if (body.code === 'payment_policy' || body.code === 'invalid_authorization') throw new Error(body.error);
      if (!purchase.page && body.paymentOutcome === 'no-charge') {
        if (purchase.receipt) throw new Error('The provider’s result conflicts with the saved settlement receipt. Keep this purchase and contact the provider to reconcile it.');
        throw new Error('The provider confirmed this purchase incurred no charge. Choose Clear this purchase, then Check collection for a new price.');
      }
      if (body.code === 'page_conflict') throw new Error('The published page or snapshot conflicts with this purchase. Check the published data and your wallet. Clear this purchase when reconciled, then check collection to continue.');
      const guidance = purchase.page ? ' Retry publishing the saved paid page.' :
        ' Keep this purchase and retry the same authorization. If the outcome stays unclear, ask the provider to reconcile it, then send the same signed request to recover the result.';
      throw new Error((body.error || 'Request incomplete.') + guidance);
    }
    if (purchase.page) {
      if (body.published !== true || body.indexedThrough !== purchase.page.indexedThrough ||
          body.page !== Number(new URLSearchParams(purchase.query).get('page') ?? 1)) {
        throw new Error('Publication is unconfirmed. Retry publishing the saved paid page.');
      }
      purchases.remove(purchaseKey(purchase));
      renderPurchases();
      await statusAfter('Published page ' + body.page + ' through finalized block ' + body.indexedThrough + '.');
      if (purchase.page.nextCursor && kindSelect.value === purchase.action &&
          imports?.[purchase.action]?.indexedThrough !== body.indexedThrough) {
        state.textContent = 'Published page ' + body.page + ' of snapshot ' + body.indexedThrough + '. Another page is available for this snapshot.';
        offer('Get price for page ' + (body.page + 1) + ' of snapshot ' + body.indexedThrough, () =>
          requestResource(purchase.action, { cursor: purchase.page.nextCursor, snapshot: body.indexedThrough, page: body.page + 1 }));
      }
      return;
    }
    if (purchase.action === 'activate') {
      if (body.status !== 'active' || body.collection !== purchase.asset || body.chainId !== (purchase.chainId ?? 1)) {
        throw new Error('Activation is unconfirmed. Check collection status or retry this request.');
      }
      if (!purchase.receipt) {
        throw new Error('Collection indexing is active. The provider returned no receipt for this payment. Check your paying wallet and clear this purchase when accounted for.');
      }
      purchases.remove(purchaseKey(purchase));
      renderPurchases();
      return statusAfter('Collection indexing is active. Settlement receipt ' + purchase.receipt + '.');
    }
    const selected = new URLSearchParams(purchase.query);
    if (selected.get('access') === 'snapshot') {
      if (!purchase.receipt || body.access?.indexedThrough !== Number(selected.get('snapshot')) ||
          !['active', 'complete', 'exhausted', 'expired'].includes(body.access.status)) {
        throw new Error('Snapshot payment is unconfirmed. Retry the same signed request.');
      }
      purchases.remove(purchaseKey(purchase));
      renderPurchases();
      return statusAfter('Snapshot payment confirmed.');
    }
    if (!response.headers.get('Payment-Response') || body?.collection !== purchase.asset || body.chainId !== (purchase.chainId ?? 1) || !Array.isArray(body.data)) {
      throw new Error('The paid page or its receipt is incomplete. Retry the same authorization.');
    }
    // Replace the signature atomically before offering publication. If quota is
    // exhausted the paid page stays in memory and the previous disk copy can replay.
    const { signature, ...context } = purchase;
    const paid = { ...context, page: body };
    purchases.save(paid);
    renderPurchases();
    if (publishOnSuccess) return recover(paid);
    state.textContent = 'Payment confirmed. Choose Publish paid page to make it visible to visitors.';
  }

  async function statusAfter(message) {
    try { await showStatus(); }
    catch { state.textContent = 'Check collection again for the latest status.'; }
    state.textContent = message + ' ' + state.textContent;
  }

  async function requestResource(action, selection = {}, startBlock, accessTerms) {
    reset();
    const purchase = { provider: root.dataset.origin, chainId, asset: marketAddress(), action, query: new URLSearchParams(selection).toString() };
    if (purchases.entries.has(purchaseKey(purchase))) {
      throw new Error('This purchase already has a recovery copy. Use Recover purchases below.');
    }
    const response = await call(action, purchase);
    const body = await response.json();
    if (response.status === 402 && payable(action)) {
      const quote = reviewChallenge(response.headers.get('Payment-Required'), resourceUrl(purchase), policy);
      const quotedStart = quote.terms.extra.indexStartBlock;
      if (action === 'activate' && quotedStart !== undefined &&
          (!Number.isSafeInteger(quotedStart) || quotedStart < 1 || quotedStart !== startBlock)) {
        throw new Error('The incorporation quote and collection status disagree about the first indexed block. Choose Check collection for the current coverage.');
      }
      if (accessTerms) {
        const quoted = quote.terms.extra.snapshotAccess;
        if (quoted?.maxPages !== accessTerms.maxPages || quoted.pageSize !== accessTerms.pageSize ||
            quoted.durationSeconds !== accessTerms.durationSeconds) {
          throw new Error('Snapshot access terms changed. Check collection again for the current page allowance and price.');
        }
      }
      const session = window.hubWalletSession;
      if (!session?.account) throw new Error('Connect your paying wallet, then request the price again.');
      const wallet = pinWallet(window);
      const accounts = await wallet.request({ method: 'eth_accounts' });
      if (!address.test(accounts?.[0]) || accounts[0].toLowerCase() !== session.account.toLowerCase() ||
          Number(await wallet.request({ method: 'eth_chainId' })) !== quote.network.chain) throw new Error('Choose the paying account on ' + quote.network.label + ' and check the price again.');
      pending = { purchase, quote, wallet, account: session.account, epoch: session.epoch };
      const details = byId('terms');
      details.replaceChildren();
      const terms = [['Purchase', purchaseLabel(purchase)], [accessTerms ? 'Total one-time price' : action === 'activate' ? 'Amount' : 'Price for this page', quote.displayAmount],
        ['Paying account', session.account], ['Payment network', quote.network.label], ['Recipient', quote.terms.payTo],
        ['Collection network', chainId === 57073 ? 'Ink mainnet' : 'Ethereum mainnet'], ['Collection', purchase.asset], ['Data provider', purchase.provider]];
      if (action === inventoryKind) terms.push(['Coverage', vaultCoverage]);
      payPublish.hidden = action === 'activate' || Boolean(accessTerms);
      pay.textContent = accessTerms ? 'Pay for snapshot access' : action === 'activate' ? 'Authorize payment' : 'Pay and publish later';
      if (selection.snapshot !== undefined) terms.push(['Finalized through block', String(selection.snapshot)]);
      if (accessTerms) terms.push(['First indexed block', String(startBlock)], ['Page allowance', 'Up to ' + accessTerms.maxPages +
        ' pages starting at page ' + (selection.page ?? 1) + ', up to 100 rows per page. Pages may be empty and the snapshot may end early.'],
        ['Expiry', '24 hours from purchase. No recurring charge.'], ['Publication', 'Choose Import remaining prepaid pages after payment to publish them. You can pause after any page.']);
      else if (action !== 'activate') terms.push(['Publication', 'Pay and publish makes this page public to marketplace visitors after payment. Pay and publish later saves it for manual publication.']);
      if (action === 'activate') {
        if (quotedStart !== undefined) terms.push(['First indexed block', String(quotedStart)]);
        else terms.push(['Coverage', 'This provider leaves the start block open in its payment terms.' +
          (Number.isSafeInteger(startBlock) ? ' Last reported start block ' + startBlock + '.' : '')]);
      }
      for (const [label, value] of terms) {
        const term = document.createElement('dt'), description = document.createElement('dd');
        term.textContent = label; description.textContent = value; details.append(term, description);
      }
      review.hidden = false;
      return;
    }
    if (!response.ok) throw new Error(body.error || 'Check collection before requesting another price.');
    return showStatus();
  }
  check.addEventListener('click', () => run(showStatus));
  next.addEventListener('click', () => run(nextAction));
  async function authorize(publishOnSuccess) {
    if (!pending) return;
    const { purchase, quote, wallet, account } = pending;
    const signature = await signPayment(quote, wallet, account);
    pending = null;
    review.hidden = true;
    const signed = { ...purchase, signature };
    const saved = purchases.save(signed);
    renderPurchases();
    if (saved) await recover(signed, publishOnSuccess);
    else state.textContent = 'The signed request is in memory only. Keep this page open and choose Send signed request to continue.';
  }
  pay.addEventListener('click', () => run(() => authorize(false)));
  payPublish.addEventListener('click', () => run(() => authorize(true)));
  renderPurchases();
}

if (typeof document !== 'undefined') {
  const root = document.querySelector('#operator-console');
  if (root) mount(root);
}
