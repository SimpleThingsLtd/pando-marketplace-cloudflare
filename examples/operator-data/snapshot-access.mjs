import { reviewChallenge } from '../../apps/api/public/operator-payment.js';

const pageSize = 100;
const durationSeconds = 86400;
const now = () => Math.floor(Date.now() / 1000);

export function snapshotAccessCapability(body) {
  const value = body?.snapshotAccess;
  if (!Number.isSafeInteger(value?.maxPages) || value.maxPages < 2 || value.maxPages > 1000 ||
      value.pageSize !== pageSize || value.durationSeconds !== durationSeconds) return undefined;
  return { maxPages: value.maxPages, pageSize, durationSeconds };
}

const headKey = head => String(Number.MAX_SAFE_INTEGER - head).padStart(16, '0');

async function publishedGrantPages(store, manifest, start, grant) {
  if (!manifest || !grant || start > manifest.count) return 0;
  // A grant's published pages form a contiguous prefix of its window.
  // Later individual purchases and renewed grants occupy subsequent slots.
  const matches = async offset => (await store.readPage({ manifest }, start + offset - 1))?.grant === grant.id;
  let low = 0;
  let high = Math.min(grant.maxPages, manifest.count - start + 1);
  if (await matches(high)) return high;
  while (low < high - 1) {
    const middle = Math.floor((low + high) / 2);
    if (await matches(middle)) low = middle;
    else high = middle;
  }
  return low;
}

async function accessProgress(value, manifest, store) {
  if (!value) return undefined;
  const count = manifest?.count ?? 0;
  const cursor = count ? manifest.nextCursor : null;
  const grant = value.grant;
  // A quote alone does not appear as purchased access in the console.
  if (!grant && !value.attempt) return undefined;
  const [used, staged] = await Promise.all([
    publishedGrantPages(store, manifest, value.page, grant),
    grant && (!count || cursor) && store.staged(value.head, count + 1),
  ]);
  return {
    ...(staged?.grant === grant?.id && staged && { canResumeStaged: true }),
    status: count && !cursor ? 'complete' : value.attempt && !grant ? 'pending' :
      grant.expiresAt <= now() || value.stopped === 'expired' ? 'expired' :
      used >= grant.maxPages || value.stopped === 'exhausted' ? 'exhausted' : 'active',
    indexedThrough: value.head, startBlock: value.startBlock,
    expiresAt: grant?.expiresAt ?? null, maxPages: grant?.maxPages ?? value.maxPages,
    pageSize, cursor, pagesUsed: used, page: count + 1,
  };
}

const accessKey = (providerKey, head) => 'access/' + providerKey + '/' + headKey(head);
const purchaseIndex = providerKey => 'access-purchases/' + providerKey + '/';

export async function snapshotAccessAt(storage, store, address, kind, providerKey, head) {
  const [entry, saved] = await Promise.all([storage.read(address, kind, accessKey(providerKey, head)), store.find(head)]);
  return accessProgress(entry?.value, saved?.manifest, store);
}

export async function latestSnapshotAccess(storage, store, address, kind, providerKey) {
  const prefix = purchaseIndex(providerKey);
  let after;
  while (true) {
    const entry = await storage.find(address, kind, prefix, after);
    if (!entry) return undefined;
    const access = await snapshotAccessAt(storage, store, address, kind, providerKey, entry.value.head);
    if (access) return access;
    after = prefix + headKey(entry.value.head);
  }
}

export async function leaseDatasetPayment(storage, address, kind, providerKey, mode) {
  const key = 'payment-send/' + providerKey;
  const lease = { id: crypto.randomUUID(), until: now() + 90, mode };
  async function update(add) {
    for (let tries = 0; tries < 10; tries++) {
      const saved = await storage.read(address, kind, key) ?? null;
      const senders = (saved?.value.senders ?? []).filter(item => item.until > now() && item.id !== lease.id);
      if (add && senders.some(sender => mode === 'bounded' || sender.mode !== mode)) return false;
      if (add) senders.push(lease);
      if (await storage.write(address, kind, key, { senders }, saved)) return true;
    }
    return false;
  }
  if (!await update(true)) return null;
  return async () => {
    try { await update(false); }
    catch { /* An interrupted send leaves a finite lease. */ }
  };
}

export const individualPagePosition = (head, cursor, refresh) =>
  cursor === null ? 'first/' + (refresh ?? 'initial') : 'next/' + head + '/' + cursor;
export const individualPageKey = (providerKey, head, cursor) => 'individual-pages/' + providerKey + '/' + head + '/' + (cursor ?? 'first');
export const individualPendingKey = (providerKey, position) => 'individual-pending/' + providerKey + '/' + position;

export async function markIndividualPending(storage, address, kind, key, attempt, add) {
  for (let tries = 0; tries < 10; tries++) {
    const saved = await storage.read(address, kind, key) ?? null;
    const pending = (saved?.value.pending ?? []).filter(id => id !== attempt);
    if (add) pending.push(attempt);
    if (await storage.write(address, kind, key, { pending }, saved)) return;
  }
  throw new Error('Could not record individual payment');
}

export async function authoritativeNoCharge(response, signature) {
  const outcome = response.headers.get('Pando-Payment-Status');
  const unsettled = response.status === 409 && outcome === 'no-charge' ||
    response.status === 400 && outcome === 'unreserved';
  if (!signature || !unsettled || response.headers.has('Payment-Response')) return false;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(signature));
  const id = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  return response.headers.get('Pando-Payment-Id') === id;
}

function selection(endpoint, head, cursor, purchase) {
  const params = new URLSearchParams();
  if (purchase) params.set('access', 'snapshot');
  params.set('snapshot', String(head));
  if (cursor !== null) params.set('cursor', cursor);
  return endpoint + '?' + params.toString();
}

function termsOf(terms) {
  return [terms.scheme, terms.network, terms.asset, terms.payTo, terms.amount, terms.maxTimeoutSeconds,
    terms.extra?.name, terms.extra?.version, terms.extra?.assetTransferMethod ?? 'eip3009',
    terms.extra?.paymentFlow ?? 'authorization', snapshotAccessCapability(terms.extra)?.maxPages ?? null];
}

function matchAuthorization(header, resource, terms) {
  if (header.length > 8192) return false;
  const signed = JSON.parse(atob(header));
  const auth = signed.payload?.authorization;
  return signed.x402Version === 2 && signed.resource?.url === resource &&
    signed.payload?.permit2Authorization === undefined &&
    JSON.stringify(termsOf(signed.accepted)) === JSON.stringify(terms) &&
    typeof auth?.validBefore === 'string' && /^[1-9]\d{0,11}$/.test(auth.validBefore) &&
    Number(auth.validBefore) > now() && Number(auth.validBefore) <= now() + terms[5] + 30 &&
    typeof auth.from === 'string' && /^0x[0-9a-f]{40}$/i.test(auth.from) &&
    typeof auth.nonce === 'string' && /^0x[0-9a-f]{64}$/i.test(auth.nonce) &&
    typeof signed.payload.signature === 'string' && /^0x[0-9a-f]{130}$/i.test(signed.payload.signature) &&
    auth.to?.toLowerCase() === terms[3].toLowerCase() && auth.value === terms[4] && auth.validAfter === '0';
}

function exactRange(body, head, startBlock) {
  return body?.indexedThrough === head && body.startBlock === startBlock;
}

export async function relaySnapshotAccess({
  mode, head, cursor, number, address, kind, chainId, provider, collectionUrl, signature, store, storage,
  policy, fetchProvider, capabilities, fingerprint, limitedJson, preparePage, conflict, json,
}) {
  const blocked = (code, error, status = 409, headers, access) => json({ code, error, ...(access && { access }) }, status, headers);
  const pending = headers => blocked('access_pending', 'Retry the same signed authorization to recover snapshot access.', 409, headers);
  const unpaid = paymentId => json({ code: 'access_review_required', paymentOutcome: 'no-charge',
    error: 'The provider confirmed that this authorization incurred no charge.' }, 409, { 'Pando-Payment-Id': paymentId });
  const providerKey = await fingerprint([provider]);
  const key = accessKey(providerKey, head);
  const read = async () => await storage.read(address, kind, key) ?? null;
  const write = (value, saved) => storage.write(address, kind, key, value, saved);
  const retrieve = (url, headers = {}) => fetchProvider(url, { method: 'GET',
    headers: { Accept: 'application/json', ...headers }, redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(60000),
  });
  const endpoint = collectionUrl + '/' + kind;
  const upstreamCursor = position => kind === 'activity' && position?.split(':').length === 2 ? head + ':' + position : position;
  const resultHeaders = {};
  let release;
  try {
    const [record, saved] = await Promise.all([read(), store.find(head)]);
    const value = record?.value;
    const manifest = saved?.manifest;
    const progress = await accessProgress(value, manifest, store);
    const expectedPage = (manifest?.count ?? 0) + 1;
    const expectedCursor = manifest?.nextCursor ?? null;

    if (mode === 'import') {
      if (!value?.grant) return progress?.status === 'pending' ? pending() :
        blocked('access_missing', 'Buy snapshot access before importing a page.', 404);
      const page = number ?? expectedPage;
      if (page < expectedPage) {
        const published = await store.readPage(saved, page);
        if (!published?.grant || published.source !== value.source) return conflict();
        return json({ published: true, indexedThrough: head, page, access: progress });
      }
      if (page !== expectedPage || progress.status === 'complete') return conflict();
      const staged = await store.staged(head, page);
      if (staged && (staged.grant !== value.grant.id || staged.cursor !== expectedCursor)) return conflict();
      if (progress.status !== 'active' && !staged) {
        return blocked('access_' + progress.status, 'Get a new snapshot access quote to continue.',
          progress.status === 'expired' ? 410 : 409, undefined, progress);
      }
      if (manifest && ((manifest.source ?? null) !== value.previousSource && manifest.source !== value.source ||
          !exactRange({ indexedThrough: manifest.head, startBlock: manifest.startBlock }, head, value.startBlock))) return conflict();
      if (page === value.page && expectedCursor !== value.cursor) return conflict();

      release = await leaseDatasetPayment(storage, address, kind, providerKey, 'import');
      if (!release) return blocked('access_pending', 'Another operation for this dataset is in progress. Retry the same request.');
      let snapshot = staged?.snapshot;
      if (!snapshot) {
        const response = await retrieve(selection(endpoint, head, upstreamCursor(expectedCursor), false), { 'Pando-Data-Access': value.grant.token });
        if (response.status === 409 || response.status === 410) {
          const stopped = response.status === 410 ? 'expired' : 'exhausted';
          await write({ ...value, stopped }, record);
          return blocked('access_' + stopped, 'Get a new snapshot access quote to continue.', response.status, undefined,
            await accessProgress({ ...value, stopped }, manifest, store));
        }
        if (!response.ok) throw new Error('Snapshot access unavailable');
        const body = await limitedJson(response);
        if (!exactRange(body, head, value.startBlock) || !Object.hasOwn(body, 'nextCursor')) throw new Error('Invalid snapshot page range');
        snapshot = preparePage(body, expectedCursor, value.vaults);
      }
      const published = await store.commit(saved, snapshot, page, expectedCursor, value.source, value.grant.id);
      if (published.grant !== value.grant.id) return conflict();
      const latest = (await store.find(head)).manifest;
      return json({ published: true, indexedThrough: head, page, access: await accessProgress(value, latest, store) });
    }

    const resource = selection(endpoint, head, upstreamCursor(cursor), true);
    const attempt = signature ? await fingerprint([signature]) : null;
    const requestedPage = number ?? 1;
    const receiptKey = attempt && 'access-receipts/' + providerKey + '/' + headKey(head) + '/' + attempt;
    if (attempt && value?.grant?.id !== attempt) {
      const issued = (await storage.read(address, kind, receiptKey))?.value;
      if (issued?.expiresAt > now() && issued.page === requestedPage && issued.cursor === cursor) {
        if (issued.noCharge) {
          if (value?.attempt === attempt) {
            const { attempt: oldAttempt, prior, ...quote } = value;
            if (!await write(prior ? { ...prior, offer: quote } : quote, record)) return pending();
          }
          return unpaid(issued.noCharge);
        }
        if (value?.attempt !== attempt) {
          const issuedAccess = await accessProgress({ head, page: issued.page, startBlock: issued.startBlock,
            grant: { id: attempt, maxPages: issued.maxPages, expiresAt: issued.expiresAt } }, manifest, store);
          return json({ access: issuedAccess }, 200, { 'Payment-Response': issued.receipt });
        }
      }
    }
    if (value?.attempt && value.page === requestedPage && value.cursor === cursor) {
      if (!value.grant && value.attempt !== attempt) return pending();
      if (value.grant && signature && value.attempt === attempt) {
        return json({ access: progress }, 200, { 'Payment-Response': value.grant.receipt });
      }
    }
    if (value?.attempt && !value.grant && (requestedPage !== value.page || cursor !== value.cursor)) return pending();
    if (requestedPage !== expectedPage || cursor !== expectedCursor || (manifest && !expectedCursor)) return conflict();
    if (value?.grant && (await store.staged(head, expectedPage))?.grant === value.grant.id) {
      return blocked('access_staged', 'Retry importing the staged page before buying access again.');
    }
    if (progress?.status === 'active') return blocked('access_active', 'Import the remaining prepaid pages before buying access again.', 409, undefined, progress);
    async function individualPurchase() {
      const latest = !manifest && (await store.find(null))?.manifest;
      const position = individualPagePosition(head, cursor, latest?.head);
      const [paid, pending] = await Promise.all([
        storage.read(address, kind, individualPageKey(providerKey, head, cursor)),
        storage.read(address, kind, individualPendingKey(providerKey, position)),
      ]);
      return paid || pending?.value.pending?.length;
    }
    const existingPage = () => blocked('access_individual_page', 'Recover and publish the individually purchased page before buying snapshot access.');
    const replay = Boolean(value?.attempt && value.attempt === attempt);
    let reserved = value;
    if (!signature) {
      if (await individualPurchase()) return existingPage();
      const capability = await capabilities();
      const available = capability.snapshotAccess;
      if (!available) return blocked('access_unavailable', 'The provider does not offer snapshot access for this collection.', 422);
      const vaults = kind === 'vault-inventory' ? capability.vaultInventory.vaults : undefined;
      if (vaults && !vaults.length) return blocked('access_unavailable', 'The provider has no reviewed vaults for this collection.', 422);
      const pairs = vaults?.map(v => v.venue + '/' + v.custodyAddress).sort();
      const source = await fingerprint(vaults ? [provider, pairs] : [provider]);
      if (manifest?.source && manifest.source !== source) return conflict();
      let startBlock = manifest?.startBlock;
      if (!manifest) {
        const latest = (await store.find(null))?.manifest;
        if (latest && head <= latest.head) return conflict();
        const statusResponse = await retrieve(collectionUrl + '/status');
        if (!statusResponse.ok) throw new Error('Provider status unavailable');
        const status = await limitedJson(statusResponse);
        if (status.chainId !== chainId || status.collection !== address || status.status !== 'active' ||
            !Number.isSafeInteger(status.indexedThrough) || status.indexedThrough < head || !Number.isSafeInteger(status.startBlock) ||
            status.startBlock < 0 || status.startBlock > head) return conflict();
        startBlock = status.startBlock;
      }
      const response = await retrieve(resource);
      const challenge = response.headers.get('Payment-Required');
      if (response.status !== 402 || !challenge || challenge.length > 16384) throw new Error('Invalid payment challenge');
      const quote = reviewChallenge(challenge, resource, policy);
      if (snapshotAccessCapability(quote.terms.extra)?.maxPages !== available.maxPages) throw new Error('Invalid snapshot access terms');
      const offer = { head, startBlock, page: requestedPage, cursor, source, previousSource: manifest?.source ?? null,
        ...(vaults && { vaults }), maxPages: available.maxPages, terms: termsOf(quote.terms) };
      // Preserve grant history and resume metadata until a new authorization
      // is reserved. A conditional write makes a concurrent quote safe.
      if (!await write(value?.grant ? { ...value, offer } : offer, record)) return conflict();
      return json({ resource }, 402, { 'Payment-Required': challenge });
    }
    if (!replay) {
      const quote = value?.offer ?? value;
      let matches = false;
      try { matches = quote?.page === requestedPage && quote.cursor === cursor && matchAuthorization(signature, resource, quote.terms); }
      catch { /* Malformed authorization cannot reserve a purchase. */ }
      if (!matches) return blocked('access_review_required', 'Get a fresh snapshot access quote before sending payment.', 400);
      const capability = await capabilities();
      if (capability.snapshotAccess?.maxPages !== quote.maxPages) return conflict();
      if (quote.vaults && await fingerprint([provider, capability.vaultInventory.vaults.map(v => v.venue + '/' + v.custodyAddress).sort()]) !== quote.source) return conflict();
      const current = await retrieve(resource);
      const challenge = current.headers.get('Payment-Required');
      if (current.status !== 402 || !challenge || challenge.length > 16384 ||
          JSON.stringify(termsOf(reviewChallenge(challenge, resource, policy).terms)) !== JSON.stringify(quote.terms)) return conflict();
      const { offer, ...grantHistory } = value;
      reserved = { ...quote, attempt, ...(value.grant && { prior: grantHistory }) };
    }
    release = await leaseDatasetPayment(storage, address, kind, providerKey, 'bounded');
    if (!release) return blocked('access_pending', 'Another payment for this dataset is in progress. Retry the same request.');
    if (!replay) {
      const current = (await store.find(head))?.manifest;
      if ((current?.count ?? 0) + 1 !== requestedPage || (current?.nextCursor ?? null) !== cursor) return conflict();
      if (await individualPurchase()) return existingPage();
    }
    await storage.write(address, kind, purchaseIndex(providerKey) + headKey(head), { head }, null);
    if (!replay && !await write(reserved, record)) return pending();
    const reservation = await read();
    if (reservation?.value.attempt !== attempt) return pending();
    if (reservation.value.grant) {
      return json({ access: await accessProgress(reservation.value, (await store.find(head))?.manifest, store) },
        200, { 'Payment-Response': reservation.value.grant.receipt });
    }
    const response = await retrieve(resource, { 'Payment-Signature': signature });
    const paymentId = response.headers.get('Pando-Payment-Id');
    const receipt = response.headers.get('Payment-Response');
    if (paymentId && /^[0-9a-f]{64}$/.test(paymentId)) resultHeaders['Pando-Payment-Id'] = paymentId;
    if (receipt && receipt.length <= 16384) resultHeaders['Payment-Response'] = receipt;
    if (!response.ok) {
      // A provider challenge without a reservation or receipt means verification
      // rejected the authorization before settlement. Ambiguous replies stay locked.
      const noCharge = await authoritativeNoCharge(response, signature);
      if (noCharge || (!receipt && response.status === 402 && !paymentId && response.headers.has('Payment-Required'))) {
        if (noCharge) await storage.write(address, kind, receiptKey, { page: requestedPage, cursor, noCharge: paymentId,
          expiresAt: now() + durationSeconds }, null);
        const { attempt: failed, prior, ...quote } = reserved;
        if (reservation?.value.attempt !== failed || !await write(prior ? { ...prior, offer: quote } : quote, reservation)) return pending(resultHeaders);
        if (noCharge) return unpaid(paymentId);
        return blocked('access_review_required', 'The provider rejected this authorization. Get a fresh snapshot access quote.', 409);
      }
      return pending(resultHeaders);
    }
    const grant = await limitedJson(response);
    const expiry = grant?.expiresAt;
    if (!resultHeaders['Payment-Response'] || !exactRange(grant, head, reserved.startBlock) ||
        grant.chainId !== chainId || grant.collection !== address || grant.kind !== kind ||
        grant.cursor !== upstreamCursor(cursor) || grant.pageSize !== pageSize || grant.maxPages !== reserved.maxPages ||
        !Number.isSafeInteger(expiry) || expiry <= 0 || expiry > now() + durationSeconds + 60 ||
        typeof grant.accessToken !== 'string' || !/^[a-f0-9]{64}$/.test(grant.accessToken)) throw new Error('Invalid snapshot grant');
    await storage.write(address, kind, receiptKey, { expiresAt: expiry, page: requestedPage, cursor,
      maxPages: grant.maxPages, startBlock: grant.startBlock, receipt: resultHeaders['Payment-Response'] }, null);
    const { prior, ...settled } = reserved;
    const completed = { ...settled, grant: { id: attempt, token: grant.accessToken, expiresAt: expiry,
      maxPages: grant.maxPages, receipt: resultHeaders['Payment-Response'] } };
    if (reservation?.value.attempt === attempt && !reservation.value.grant) await write(completed, reservation);
    const latest = await read();
    if (latest?.value.attempt !== attempt || !latest.value.grant) return pending(resultHeaders);
    return json({ access: await accessProgress(latest.value, (await store.find(head))?.manifest, store) }, 200, resultHeaders);
  } catch {
    return json({ error: 'Snapshot access is temporarily unavailable. Retry the same operation.' }, 502, resultHeaders);
  } finally {
    await release?.();
  }
}
