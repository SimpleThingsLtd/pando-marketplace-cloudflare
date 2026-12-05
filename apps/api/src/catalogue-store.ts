import { isCanonicalTokenId, numericQuery, searchWords, type ItemFilter } from "../public/filter.js";
import { idKey, type ChangeSet, type IndexState } from "./catalogue.ts";

/** A marker from normalized operator-owned OpenSea observations. */
export const variableAskSql = (prefix = "") =>
  `CASE WHEN ${prefix}source='opensea' AND json_valid(${prefix}payload) THEN coalesce(json_extract(${prefix}payload,'$.variablePrice')=1,0) ELSE 0 END`;

export function initCatalogue(sql: SqlStorage) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS catalogue(id TEXT PRIMARY KEY,k TEXT UNIQUE NOT NULL,owner TEXT,active INTEGER NOT NULL,block INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS catalogue_page ON catalogue(active,k);
    CREATE INDEX IF NOT EXISTS catalogue_owner ON catalogue(owner,active,k);
    CREATE TABLE IF NOT EXISTS catalogue_holders(id TEXT,owner TEXT,balance TEXT,block INTEGER,PRIMARY KEY(id,owner));
    CREATE INDEX IF NOT EXISTS catalogue_positive ON catalogue_holders(id) WHERE balance!='0';
    CREATE INDEX IF NOT EXISTS catalogue_wallet ON catalogue_holders(owner,id) WHERE balance!='0';
    CREATE TABLE IF NOT EXISTS catalogue_stats(id INTEGER PRIMARY KEY CHECK(id=1),total INTEGER NOT NULL);
    INSERT OR IGNORE INTO catalogue_stats VALUES(1,0);
    CREATE TRIGGER IF NOT EXISTS catalogue_added AFTER INSERT ON catalogue BEGIN
      UPDATE catalogue_stats SET total=total+new.active;
    END;
    CREATE TRIGGER IF NOT EXISTS catalogue_changed AFTER UPDATE OF active ON catalogue WHEN old.active!=new.active BEGIN
      UPDATE catalogue_stats SET total=total+new.active-old.active;
    END;
    CREATE TABLE IF NOT EXISTS catalogue_metadata(id TEXT PRIMARY KEY,due INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS catalogue_metadata_due ON catalogue_metadata(due);
    CREATE TABLE IF NOT EXISTS catalogue_facets(type TEXT,value TEXT,n INTEGER NOT NULL,PRIMARY KEY(type,value));
    CREATE INDEX IF NOT EXISTS catalogue_facet_counts ON catalogue_facets(n DESC,type,value);
    CREATE TRIGGER IF NOT EXISTS facet_add AFTER INSERT ON traits WHEN EXISTS(SELECT 1 FROM catalogue WHERE id=new.token_id AND active=1) BEGIN
      INSERT INTO catalogue_facets VALUES(new.trait_type,new.value,1) ON CONFLICT(type,value) DO UPDATE SET n=n+1;
    END;
    CREATE TRIGGER IF NOT EXISTS facet_remove AFTER DELETE ON traits WHEN EXISTS(SELECT 1 FROM catalogue WHERE id=old.token_id AND active=1) BEGIN
      UPDATE catalogue_facets SET n=n-1 WHERE type=old.trait_type AND value=old.value;
    END;
    CREATE TRIGGER IF NOT EXISTS facet_token_add AFTER INSERT ON catalogue WHEN new.active=1 BEGIN
      INSERT INTO catalogue_facets SELECT trait_type,value,1 FROM traits WHERE token_id=new.id ON CONFLICT(type,value) DO UPDATE SET n=n+1;
    END;
    CREATE TRIGGER IF NOT EXISTS facet_token_change AFTER UPDATE OF active ON catalogue WHEN old.active!=new.active BEGIN
      INSERT INTO catalogue_facets SELECT trait_type,value,new.active-old.active FROM traits WHERE token_id=new.id ON CONFLICT(type,value) DO UPDATE SET n=n+excluded.n;
    END;
    CREATE TABLE IF NOT EXISTS catalogue_reveal(start TEXT PRIMARY KEY,end TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS catalogue_traits_page ON traits(trait_type,value,length(token_id),token_id);
    CREATE TABLE IF NOT EXISTS token_offers(hash TEXT PRIMARY KEY,id TEXT NOT NULL,buyer TEXT NOT NULL,price TEXT NOT NULL,expiry INTEGER NOT NULL,payload TEXT NOT NULL,checked INTEGER NOT NULL,eligible INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS offers_by_token ON token_offers(id,price DESC);
    CREATE INDEX IF NOT EXISTS offers_checked ON token_offers(checked);
    CREATE INDEX IF NOT EXISTS offers_expire ON token_offers(expiry);
  `);
}
export function resetCatalogue(sql: SqlStorage) {
  sql.exec(
    "DELETE FROM catalogue; DELETE FROM catalogue_facets; DELETE FROM catalogue_holders; UPDATE catalogue_stats SET total=0; DELETE FROM catalogue_metadata; DELETE FROM catalogue_reveal; DELETE FROM meta WHERE k='catalogueState'",
  );
}
export function applyCatalogue(sql: SqlStorage, changes: ChangeSet) {
  for (const h of changes.holdings) {
    let active = Number(h.owner !== null),
      owner = h.owner;
    if (h.balance !== undefined) {
      sql.exec(
        `INSERT INTO catalogue_holders VALUES(?,?,?,?) ON CONFLICT(id,owner) DO UPDATE SET balance=excluded.balance,block=excluded.block WHERE excluded.block>=block`,
        h.id,
        h.owner,
        h.balance,
        h.block,
      );
      active = Number(
        !!sql.exec("SELECT 1 FROM catalogue_holders WHERE id=? AND balance!='0' LIMIT 1", h.id).toArray()[0],
      );
      owner = null;
    }
    sql.exec(
      `INSERT INTO catalogue VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,active=excluded.active,block=MAX(block,excluded.block)
      WHERE excluded.block>=block OR ?`,
      h.id,
      idKey(h.id),
      owner,
      active,
      h.block,
      Number(h.balance !== undefined),
    );
    if (active)
      sql.exec(
        `INSERT OR IGNORE INTO catalogue_metadata SELECT ?,0 WHERE NOT EXISTS(SELECT 1 FROM token_meta WHERE token_id=? AND state='ok')`,
        h.id,
        h.id,
      );
  }
  for (const [start, end] of changes.reveals)
    sql.exec(
      "INSERT INTO catalogue_reveal VALUES(?,?) ON CONFLICT(start) DO UPDATE SET end=MAX(end,excluded.end)",
      idKey(start),
      idKey(end),
    );
}

export const ITEM_SORTS = ["low", "high", "token"] as const;
export type ItemSort = typeof ITEM_SORTS[number];

export interface Browse {
  sort?: ItemSort;
  limit: number;
  cursor?: string;
  owner?: string;
  traitType?: string;
  traitValue?: string;
  id?: string;
  idPrefix?: string;
  facets?: "0";
  offersOnly?: boolean;
  filter?: Pick<ItemFilter, "venues" | "traits" | "q">;
}
export interface PoolPrice {
  poolId: string;
  priceWei: string;
  kind: "estimate" | "indicative";
  asOf: number;
}
export function readCatalogue(
  sql: SqlStorage,
  state: IndexState | null,
  q: Browse,
  issue: string | null,
  prices: PoolPrice[] = [],
  checkoutPools?: string[],
  orderVenues = "1",
  poolVenues = "1",
  /** Leave out names and traits stored from OpenSea's copy (book.ts copiesShown). */
  hideCopies = false,
) {
  const now = Math.floor(Date.now() / 1000);
  const copied = "(SELECT token_id FROM token_meta WHERE state='ok' AND note='opensea')";
  // Every read of traits below goes through this, so a hidden trait can neither be shown nor matched.
  const traitRows = hideCopies ? `(SELECT * FROM traits WHERE token_id NOT IN ${copied})` : "traits";
  const args: (string | number)[] = [];
  const where = ["c.active=1"];
  if (q.id) {
    where.push("c.id=?");
    args.push(q.id);
  }
  if (q.idPrefix) {
    where.push("c.id GLOB ?");
    args.push(q.idPrefix + "*");
  }
  let from = "catalogue c";
  if (q.traitType && q.traitValue) {
    from = `${traitRows} t CROSS JOIN catalogue c ON c.id=t.token_id`;
    where.push("t.trait_type=? AND t.value=?");
    args.push(q.traitType, q.traitValue);
  }
  if (q.owner) {
    if (state?.mode === "erc1155-events")
      where.push("c.id IN (SELECT id FROM catalogue_holders WHERE owner=? AND balance!='0')");
    else where.push("c.owner=?");
    args.push(q.owner.toLowerCase());
  }
  const venues = q.filter?.venues ?? [];
  const traitsWanted = Object.entries(q.filter?.traits ?? {});
  const search = q.filter?.q ?? "";
  const digits = numericQuery(search);
  const words = digits === null ? searchWords(search) : [];
  const listing = `token_id=c.id AND side='ask' AND source!='nftx' AND (expires_at IS NULL OR expires_at>?)
    AND ${orderVenues}
    AND (maker IS NULL OR c.owner IS NULL OR lower(maker)=c.owner)
    ${venues.length ? "AND source IN (SELECT value FROM venues)" : ""}`;
  const poolVenue = "CASE WHEN pt.pool_id='v4' THEN 'nftx-v4' ELSE 'nftx-v2' END";
  const operator = checkoutPools !== undefined;
  const comparisonPrices = operator ? prices.filter(pool => checkoutPools.includes(pool.poolId)) : prices;
  const checkoutCurrency = operator ? "AND currency = 'ETH'" : "";
  const currencyRank = operator ? "CASE WHEN currency = 'ETH' THEN 0 ELSE 1 END, " : "";
  const wethAsk = operator ? `(SELECT json_object('priceWei',taker_wei,'currency',currency) FROM orders
    WHERE ${listing} AND source='opensea' AND currency='WETH' AND NOT (${variableAskSql()}) ORDER BY taker_sort LIMIT 1)` : "NULL";
  if (venues.length) {
    where.push(`(EXISTS (SELECT 1 FROM orders WHERE ${listing}) OR EXISTS (
      SELECT 1 FROM pool_tokens pt WHERE pt.token_id=c.id AND ${poolVenues} AND ${poolVenue} IN (SELECT value FROM venues)))`);
    args.push(now);
  }
  if (traitsWanted.length) {
    where.push(`NOT EXISTS (SELECT 1 FROM json_each(?) wanted WHERE NOT EXISTS (
      SELECT 1 FROM ${traitRows} t WHERE t.token_id=c.id AND t.trait_type=json_extract(wanted.value, '$[0]')
        AND t.value IN (SELECT value FROM json_each(wanted.value, '$[1]'))))`);
    args.push(JSON.stringify(traitsWanted));
  }
  if (digits !== null) {
    const found = isCanonicalTokenId(digits) &&
      sql.exec("SELECT 1 FROM catalogue WHERE id=? AND active=1", digits).toArray().length > 0;
    where.push(found ? "c.id=?" : `EXISTS (SELECT 1 FROM ${traitRows} t WHERE t.token_id=c.id AND t.value=?)`);
    args.push(digits);
  } else if (words.length) {
    where.push(`NOT EXISTS (SELECT 1 FROM json_each(?) word
      WHERE NOT (word.value NOT GLOB '*[^0-9]*' AND c.id=word.value)
        AND instr(lower(coalesce(${hideCopies ? "CASE WHEN m.note='opensea' THEN NULL ELSE m.name END" : "m.name"},'')),word.value)=0
        AND NOT EXISTS (SELECT 1 FROM ${traitRows} t WHERE t.token_id=c.id
          AND instr(lower(t.trait_type || ' ' || t.value),word.value)>0))`);
    args.push(JSON.stringify(words));
  }
  if (q.offersOnly) {
    where.push("EXISTS (SELECT 1 FROM token_offers WHERE id=c.id AND expiry>? AND eligible!=0)");
    args.push(now);
  }
  // Price sorts keep unpriced items last. Token ID breaks price ties.
  const m = q.cursor?.match(/^(z|\d{78})\.(\d{1,78})$/);
  const cursor = m ? { pk: m[1]!, k: idKey(m[2]!) } : null;
  const sort = q.sort ?? (q.idPrefix ? "token" : "low");
  const order = sort === "token" ? "k" : sort === "high" ? "(pk='z'),pk DESC,k" : "pk,k";
  const after = !cursor ? "" : sort === "token" ? "WHERE k>?" : sort === "high"
    ? "WHERE (pk='z')>(?='z') OR ((pk='z')=(?='z') AND (pk<? OR (pk=? AND k>?)))" : "WHERE (pk,k)>(?,?)";
  const cursorArgs = !cursor ? [] : sort === "token" ? [cursor.k] : sort === "high"
    ? [cursor.pk, cursor.pk, cursor.pk, cursor.pk, cursor.k] : [cursor.pk, cursor.k];
  const rows = sql
    .exec<{
      id: string;
      k: string | number;
      pk: string;
      owner: string | null;
      block: number;
      name: string | null;
      meta: string | null;
      ask: string | null;
      variable_ask: string | null;
      weth_ask: string | null;
      bid: string | null;
      venue_bid: string | null;
    }>(
      `
    WITH venues AS (SELECT value FROM json_each(?)), pp(pool_id,s) AS (${comparisonPrices.length ? `VALUES ${comparisonPrices.map(() => "(?,?)").join(",")}` : "SELECT NULL,NULL WHERE 0"})
    SELECT * FROM (SELECT c.id,c.k,c.owner,c.block,
    ${hideCopies ? "CASE WHEN m.note='opensea' THEN NULL ELSE m.name END AS name, CASE WHEN m.note='opensea' THEN NULL ELSE m.state END AS meta" : "m.name,m.state AS meta"},
    min(coalesce((SELECT taker_sort FROM orders WHERE ${listing} AND NOT (${variableAskSql()}) ${checkoutCurrency} ORDER BY taker_sort LIMIT 1),'z'),
      coalesce((SELECT min(pp.s) FROM pool_tokens pt JOIN pp ON pp.pool_id=pt.pool_id WHERE pt.token_id=c.id
        ${venues.length ? `AND ${poolVenue} IN (SELECT value FROM venues)` : ""}),'z')) AS pk,
    (SELECT json_object('id',id,'venue',source,'maker',maker,'priceWei',taker_wei,'currency',currency,'asOf',book_ts,'expiresAt',expires_at,
      'variablePrice',CASE WHEN ${variableAskSql()} THEN json('true') END,
      'sellerWei',CASE WHEN source='native' THEN json_extract(payload,'$.sellerWei') END,
      'royaltyWei',CASE WHEN source='native' THEN json_extract(payload,'$.royaltyWei') END) FROM orders
      WHERE ${listing} ORDER BY ${variableAskSql()}, ${currencyRank}taker_sort LIMIT 1) AS ask,
    (SELECT json_object('priceWei',taker_wei,'currency',currency) FROM orders
      WHERE ${listing} AND (${variableAskSql()}) ORDER BY taker_sort LIMIT 1) AS variable_ask,
    ${wethAsk} AS weth_ask,
    (SELECT json_object('priceWei',taker_wei,'currency',currency,'venue',source) FROM orders WHERE token_id=c.id AND side='bid' AND (expires_at IS NULL OR expires_at>?) AND ${orderVenues} ORDER BY taker_sort DESC LIMIT 1) AS venue_bid,
    (SELECT json_object('priceWei',ltrim(price,'0'),'currency','WETH','expiresAt',expiry) FROM token_offers WHERE id=c.id AND eligible=1 AND expiry>? AND checked>? ORDER BY price DESC LIMIT 1) AS bid
    FROM ${from} LEFT JOIN token_meta m ON m.token_id=c.id WHERE ${where.join(" AND ")})
    ${after} ORDER BY ${order} LIMIT ?
  `,
      JSON.stringify(venues),
      ...comparisonPrices.flatMap((x) => [x.poolId, x.priceWei.padStart(78, "0")]),
      now,
      now,
      now,
      ...(operator ? [now] : []),
      now,
      now,
      Date.now() - 300_000,
      ...args,
      ...cursorArgs,
      q.limit + 1,
    )
    .toArray();
  const more = rows.length > q.limit;
  if (more) rows.pop();
  const ids = rows.map((r) => r.id);
  const placeholders = ids.map(() => "?").join(",");
  const traits = new Map<string, { type: string; value: string }[]>(),
    pools = new Map<string, string[]>();
  if (ids.length) {
    for (const t of sql.exec<{ token_id: string; trait_type: string; value: string }>(
      `SELECT * FROM ${traitRows} WHERE token_id IN (${placeholders})`,
      ...ids,
    )) {
      const list = traits.get(t.token_id) ?? [];
      list.push({ type: t.trait_type, value: t.value });
      traits.set(t.token_id, list);
    }
    for (const t of sql.exec<{ token_id: string; pool_id: string }>(
      `SELECT * FROM pool_tokens pt WHERE token_id IN (${placeholders}) AND ${poolVenues}`,
      ...ids,
    )) {
      if (venues.length && !venues.includes(t.pool_id === "v4" ? "nftx-v4" : "nftx-v2")) continue;
      const list = pools.get(t.token_id) ?? [];
      list.push(t.pool_id);
      pools.set(t.token_id, list);
    }
  }
  const total = sql.exec<{ total: number }>("SELECT total FROM catalogue_stats WHERE id=1").one().total;
  return {
    object: "list",
    total,
    facets: q.facets === "0" ? [] : sql
      .exec<{
        type: string;
        value: string;
        n: number;
      }>(hideCopies
        ? `SELECT t.trait_type AS type, t.value AS value, COUNT(*) AS n FROM ${traitRows} t JOIN catalogue c ON c.id=t.token_id AND c.active=1
           GROUP BY t.trait_type, t.value ORDER BY type, n DESC, value LIMIT 2000`
        : "SELECT * FROM catalogue_facets WHERE n>0 ORDER BY type,n DESC,value LIMIT 2000")
      .toArray(),
    data: rows.map((r) => {
      const holdings = pools.get(r.id) ?? [];
      const eligible = prices.filter(pool => holdings.includes(pool.poolId)).sort((a, b) =>
        BigInt(a.priceWei) < BigInt(b.priceWei) ? -1 : BigInt(a.priceWei) > BigInt(b.priceWei) ? 1 : 0,
      );
      return {
        tokenId: r.id,
        owner: r.owner,
        observedAtBlock: r.block,
        name: r.name,
        traits: r.meta === "ok" ? (traits.get(r.id) ?? []) : null,
        ask: r.ask
          ? (JSON.parse(r.ask) as { id: string; venue: string; maker?: string | null; priceWei: string; currency: string; asOf: number; expiresAt?: number | null; sellerWei?: string | null; royaltyWei?: string | null; variablePrice?: true | null })
          : null,
        ...(r.variable_ask ? { variableAsk: JSON.parse(r.variable_ask) as { priceWei: string; currency: string } } : {}),
        ...(r.weth_ask ? { wethAsk: JSON.parse(r.weth_ask) as { priceWei: string; currency: string } } : {}),
        pools: holdings,
        poolAsk: eligible[0] ?? null,
        ...(operator ? { checkoutPoolAsk: eligible.find(pool => checkoutPools.includes(pool.poolId)) ?? null } : {}),
        venueBid: r.venue_bid ? (JSON.parse(r.venue_bid) as { priceWei: string; currency: string; venue: string }) : null,
        signedOffer: r.bid ? (JSON.parse(r.bid) as { priceWei: string; currency: string; expiresAt: number }) : null,
      };
    }),
    nextCursor: more ? `${rows.at(-1)!.pk}.${ids.at(-1)!}` : null,
    index: {
      mode: state?.mode ?? null,
      baselineComplete: state?.complete ?? false,
      indexedThrough: state?.tip.n ?? null,
      snapshotBlock: state?.anchor.n ?? null,
      snapshotSize: state?.size ?? null,
      historyNextBlock: state?.mode.endsWith("-events") ? state.history : null,
      issue,
    },
  };
}
export type CataloguePage = ReturnType<typeof readCatalogue>;
