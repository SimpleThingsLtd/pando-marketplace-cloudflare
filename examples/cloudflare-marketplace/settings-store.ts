import { DurableObject } from "cloudflare:workers";
import { randomBytes } from "node:crypto";
import { withStoredSettings } from "../operator-settings/settings.ts";
import { checkStoredSettings, hasHostingVariables, type SetupStatus } from "../operator-setup/claim.ts";
import { CLAIM_ATTEMPTS, CLAIM_WINDOW_MS, readStoredSettings, storedOrderBinding, type SettingsStore, type StoredSettings, type StoredSettingsRecord } from "../operator-setup/store.ts";
import type { OperatorBindings } from "./config.ts";
import { collectionKey } from "../../apps/api/src/env.ts";
import type { CollectionBook } from "../../apps/api/src/book.ts";
import { inkRoomProblem, MAX_INK_ORDERS, type InkExposure, type InkGuardState, type NativeOrder } from "../operator-ink/native-orders.ts";
import { inkR2 } from "./ink-store.ts";
import { textVariables } from "../operator-setup/variables.ts";
import { bindingsAtPlacement, SETTINGS_NAME, type Placement } from "./placement.ts";

import { olderDeployment, STATUS_TTL_MS, statusRevision, statusSlot, statusTtl, type RankedStatusReservation, type StatusTag } from "../operator-setup/status-cache.ts";

/** A singleton settings row, and separately named objects for visitors' attempt windows. */
export class OperatorSettingsStorage extends DurableObject<OperatorBindings> {
  private readonly sql: SqlStorage;
  private mutations: Promise<unknown> = Promise.resolve();
  private deploymentCache?: { changes: number; stored: StoredSettingsRecord | null; placement: Placement | null };

  constructor(ctx: DurableObjectState, env: OperatorBindings) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS settings (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), token_check TEXT NOT NULL, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), start INTEGER NOT NULL, count INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS setup_status (
        deployment TEXT NOT NULL, revision TEXT NOT NULL, lease TEXT NOT NULL UNIQUE, until INTEGER NOT NULL, result TEXT,
        PRIMARY KEY (deployment, revision)
      );
      CREATE TABLE IF NOT EXISTS setup_status_deployments (
        deployment TEXT NOT NULL, revision TEXT NOT NULL, lease TEXT NOT NULL UNIQUE, until INTEGER NOT NULL, result TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (deployment, revision)
      );
      CREATE TABLE IF NOT EXISTS hosting_order_key (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS object_placement (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), value TEXT NOT NULL);
    `);
    // Keep an empty table for older claim code. A previous Worker must not rewrite its input-derived tags.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS status_probe (singleton INTEGER PRIMARY KEY, lease TEXT, until INTEGER, result TEXT);
      DELETE FROM status_probe;
      CREATE TRIGGER IF NOT EXISTS retire_setup_probe BEFORE INSERT ON status_probe
      BEGIN SELECT RAISE(ABORT, 'The previous setup cache is retired.'); END;
      DELETE FROM setup_status;
      CREATE TRIGGER IF NOT EXISTS retire_setup_status BEFORE INSERT ON setup_status
      BEGIN SELECT RAISE(ABORT, 'The previous setup cache is retired.'); END;
    `);
  }

  read(): StoredSettingsRecord | null {
    const row = this.sql.exec<{ record: string; token_check: string }>("SELECT record, token_check FROM settings WHERE singleton = 1").toArray()[0];
    if (!row) return null;
    let record: unknown;
    try { record = JSON.parse(row.record); } catch { /* The stored token can still unlock this row. */ }
    return readStoredSettings(record, row.token_check);
  }

  readDeployment(): { stored: StoredSettingsRecord | null; placement: Placement | null } {
    // Every Worker request still validates its current settings. The connection counter
    // changes synchronously on a claim or placement write and reads no table rows.
    const changes = this.sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
    if (this.deploymentCache?.changes !== changes) {
      const row = this.sql.exec<{ value: string }>("SELECT value FROM object_placement WHERE singleton = 1").toArray()[0];
      this.deploymentCache = { changes, stored: this.read(), placement: row ? JSON.parse(row.value) as Placement : null };
    }
    const { stored, placement } = this.deploymentCache;
    return { stored, placement };
  }

  readPlacementCandidate() {
    const hasHostingKey = this.sql.exec("SELECT 1 FROM hosting_order_key WHERE singleton = 1").toArray().length > 0;
    return { occupied: this.tokenCheck() !== null, hasHostingKey };
  }

  private writePlacement(placement: Placement): void {
    this.sql.exec("INSERT OR REPLACE INTO object_placement VALUES (1, ?)", JSON.stringify(placement));
  }

  rememberPlacement(placement: Placement): Promise<void> {
    return this.mutate(() => this.writePlacement(placement));
  }

  /** Called on a separate, fixed object. A settings name can never be the coordinator. */
  serializePlacement(work: () => Promise<void>): Promise<void> {
    return this.mutate(() => work());
  }

  hostingOrderKey(): string {
    const row = this.sql.exec<{ value: string }>("SELECT value FROM hosting_order_key WHERE singleton = 1").toArray()[0];
    if (row) return row.value;
    const key = randomBytes(32).toString("hex");
    // Both statements are synchronous in this object, so no request can interleave them.
    this.sql.exec("INSERT INTO hosting_order_key VALUES (1, ?)", key);
    return key;
  }

  private tokenCheck() {
    const row = this.sql.exec<{ token_check: string }>("SELECT token_check FROM settings WHERE singleton = 1").toArray()[0];
    return row?.token_check ?? null;
  }

  private mutate<T>(write: () => T | Promise<T>): Promise<T> {
    // Claims and the final admission writes share a queue. Reads remain
    // available when a book loads its settings during an admission write.
    const result = this.mutations.then(write);
    this.mutations = result.catch(() => undefined);
    return result;
  }

  claim(record: StoredSettings, replaces: string | null, placement?: Placement): Promise<boolean> {
    return this.mutate(() => this.ctx.storage.transactionSync(() => {
      if (this.tokenCheck() !== replaces) return false;
      this.sql.exec("INSERT OR REPLACE INTO settings VALUES (1, ?, ?)", record.tokenCheck, JSON.stringify(record));
      if (placement) this.writePlacement(placement);
      this.sql.exec("DELETE FROM setup_status_deployments");
      return true;
    }));
  }

  admitEthereum(binding: string | null, input: Parameters<CollectionBook["apply"]>[0], extra?: Parameters<CollectionBook["apply"]>[1]):
      Promise<Awaited<ReturnType<CollectionBook["apply"]>> | null> {
    return this.mutate(async () => {
      const { stored, placement } = this.readDeployment();
      const books = bindingsAtPlacement(this.env, placement).BOOK;
      const book = books.get(books.idFromName(collectionKey(input)));
      if (storedOrderBinding(stored) !== binding) {
        // Another submission may have committed between the replay lookup and this write.
        const [event] = input.events;
        if (input.events.length !== 1 || event?.type !== "order.upsert" || event.order.source !== "native") return null;
        const id = event.order.id;
        const { state, row } = await book.hubOrderSnapshot(id);
        return state && (row || state.state === "gone") ? { seq: 0, applied: 0, bookTs: Date.now(), held: [id] } : null;
      }
      const result = await book.apply(input, extra);
      try { return structuredClone(result); }
      finally { (result as Partial<Disposable>)[Symbol.dispose]?.(); }
    });
  }

  /** Index immutable R2 orders already present on an upgraded site. A large backfill resumes at its last page. */
  private async prepareInkIndex() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS ink_orders (
        id TEXT PRIMARY KEY, maker TEXT NOT NULL, token_id TEXT NOT NULL, expires INTEGER NOT NULL,
        counter TEXT NOT NULL, state TEXT NOT NULL, pending TEXT
      );
      CREATE INDEX IF NOT EXISTS ink_by_maker ON ink_orders(maker, expires);
      CREATE TABLE IF NOT EXISTS ink_backfill (singleton INTEGER PRIMARY KEY, cursor TEXT);
    `);
    const blobs = inkR2(this.env.MEDIA);
    // Complete an interrupted write from the signed order journal before answering another guard.
    for (const row of this.sql.exec<{ id: string; pending: string }>("SELECT id, pending FROM ink_orders WHERE pending IS NOT NULL").toArray()) {
      await blobs.insert(JSON.parse(row.pending) as NativeOrder);
      this.sql.exec("UPDATE ink_orders SET pending = NULL WHERE id = ?", row.id);
    }
    let marker = this.sql.exec<{ cursor: string | null }>("SELECT cursor FROM ink_backfill WHERE singleton = 1").toArray()[0];
    for (let pages = 0; !marker || marker.cursor !== null; pages++) {
      if (pages >= 16) throw new Error("Indexing saved listings. Retry the review.");
      const page = await blobs.page(marker?.cursor ?? null);
      this.ctx.storage.transactionSync(() => {
        for (const row of page.rows) {
          this.sql.exec("INSERT OR IGNORE INTO ink_orders VALUES (?, ?, ?, ?, ?, 'active', NULL)",
            row.orderHash, row.order.offerer.toLowerCase(), row.order.offer[0]!.identifierOrCriteria, Number(row.order.endTime), row.order.counter);
        }
        this.sql.exec("INSERT OR REPLACE INTO ink_backfill VALUES (1, ?)", page.next);
      });
      marker = { cursor: page.next };
    }
  }

  private inkMakerRows(maker: string, tokenId: string) {
    return this.sql.exec<InkExposure>(
      `SELECT id, token_id AS tokenId, counter FROM ink_orders WHERE maker = ?1 AND state != 'closed' AND expires > ?2
       ORDER BY token_id = ?3 DESC LIMIT ?4`, maker.toLowerCase(), Math.floor(Date.now()/1000), tokenId, MAX_INK_ORDERS).toArray();
  }

  inkExposure(maker: string, tokenId: string) {
    return this.mutate(async () => { await this.prepareInkIndex(); return this.inkMakerRows(maker, tokenId); });
  }

  observeInk(id: string, state: InkGuardState): Promise<InkGuardState> {
    return this.mutate(async () => {
      await this.prepareInkIndex();
      if (state !== "active") this.sql.exec("UPDATE ink_orders SET state = ? WHERE id = ? AND state != 'closed'", state, id);
      return this.sql.exec<{ state: InkGuardState }>("SELECT state FROM ink_orders WHERE id = ?", id).one().state;
    });
  }

  admitInk(binding: string | null, order: NativeOrder) {
    return this.mutate(async () => {
      await this.prepareInkIndex();
      const store = inkR2(this.env.MEDIA);
      if (await store.get(order.orderHash)) return false;
      if (storedOrderBinding(this.read()) !== binding) return null;
      const maker = order.order.offerer.toLowerCase(), tokenId = order.order.offer[0]!.identifierOrCriteria;
      const problem = inkRoomProblem(this.inkMakerRows(maker, tokenId), tokenId);
      if (problem) return { refused: problem };
      this.sql.exec("INSERT INTO ink_orders VALUES (?, ?, ?, ?, ?, 'active', ?)", order.orderHash, maker, tokenId, Number(order.order.endTime), order.order.counter, JSON.stringify(order));
      const added = await store.insert(order);
      this.sql.exec("UPDATE ink_orders SET pending = NULL WHERE id = ?", order.orderHash);
      return added;
    });
  }

  async attempt(now: number) {
    const verdict = this.ctx.storage.transactionSync(() => {
      const row = this.sql.exec<{ start: number; count: number }>("SELECT start, count FROM attempts WHERE singleton = 1").toArray()[0];
      const current = row && now < row.start + CLAIM_WINDOW_MS ? row : { start: now, count: 0 };
      const retryAfterSeconds = Math.max(1, Math.ceil((current.start + CLAIM_WINDOW_MS - now) / 1000));
      if (current.count >= CLAIM_ATTEMPTS) return { allowed: false, retryAfterSeconds, windowStart: current.start, expiresAt: null };
      this.sql.exec("INSERT OR REPLACE INTO attempts VALUES (1, ?, ?)", current.start, current.count + 1);
      return { allowed: true, retryAfterSeconds, windowStart: current.start, expiresAt: current === row ? null : current.start + CLAIM_WINDOW_MS };
    });
    if (verdict.expiresAt !== null) await this.ctx.storage.setAlarm(verdict.expiresAt);
    return { allowed: verdict.allowed, retryAfterSeconds: verdict.retryAfterSeconds, windowStart: verdict.windowStart };
  }

  refundAttempt(windowStart: number): void {
    // One SQLite statement holds the decrement and its window check together.
    this.sql.exec("UPDATE attempts SET count = count - 1 WHERE singleton = 1 AND start = ? AND count > 0", windowStart);
  }

  override async alarm() {
    const row = this.sql.exec<{ start: number }>("SELECT start FROM attempts WHERE singleton = 1").toArray()[0];
    if (row && row.start + CLAIM_WINDOW_MS > Date.now()) {
      await this.ctx.storage.setAlarm(row.start + CLAIM_WINDOW_MS);
      return;
    }
    this.sql.exec("DELETE FROM attempts");
  }

  reserveRankedSetupStatus(tag: StatusTag, now: number): RankedStatusReservation {
    return this.ctx.storage.transactionSync(() => {
      if (statusRevision(this.read()) !== tag.revision) return null;
      this.sql.exec("DELETE FROM setup_status_deployments WHERE revision <> ?", tag.revision);
      const rows = this.sql.exec<{ deployment: string; createdAt: number; until: number; result: string | null }>(
        'SELECT deployment, created_at AS "createdAt", until, result FROM setup_status_deployments WHERE revision = ?', tag.revision,
      ).toArray();
      const cached = rows.find(row => row.deployment === tag.deployment);
      if (cached && cached.until > now) return cached.result ? { result: JSON.parse(cached.result) as SetupStatus } : null;
      const evicted = cached ? cached.deployment : statusSlot(rows, tag);
      if (evicted === olderDeployment) return olderDeployment;
      if (evicted !== null) this.sql.exec("DELETE FROM setup_status_deployments WHERE deployment = ? AND revision = ?", evicted, tag.revision);
      const lease = crypto.randomUUID();
      this.sql.exec("INSERT INTO setup_status_deployments VALUES (?, ?, ?, ?, NULL, ?)",
        tag.deployment, tag.revision, lease, now + STATUS_TTL_MS, cached?.createdAt ?? tag.createdAt);
      return { lease };
    });
  }

  finishRankedSetupStatus(tag: StatusTag, lease: string, result: SetupStatus, now: number): boolean {
    return this.ctx.storage.transactionSync(() => {
      if (statusRevision(this.read()) !== tag.revision) return false;
      return this.sql.exec(
        "UPDATE setup_status_deployments SET result = ?, until = ? WHERE deployment = ? AND revision = ? AND lease = ? AND until > ?",
        JSON.stringify(result), now + statusTtl(result), tag.deployment, tag.revision, lease, now,
      ).rowsWritten === 1;
    });
  }
}

export function settingsStorage(raw: OperatorBindings, name = SETTINGS_NAME) {
  const namespace = raw.SETTINGS;
  if (!namespace) return null;
  return namespace.get(namespace.idFromName(name));
}

export function hasSettingsBinding(raw: OperatorBindings): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(raw, "SETTINGS");
  return Boolean(descriptor && (descriptor.get || descriptor.value));
}

export function settingsStore(raw: OperatorBindings, access?: Pick<SettingsStore, "read" | "claim">): SettingsStore | null {
  if (!hasSettingsBinding(raw)) return null;
  const visitorStorage = (visitor: string) => settingsStorage(raw, "visitor/" + visitor)!;
  return {
    read: access?.read ?? (async () => await settingsStorage(raw)?.read() ?? null),
    claim: access?.claim ?? ((record, replaces) => settingsStorage(raw)!.claim(record, replaces)),
    attempt: (visitor, now) => visitorStorage(visitor).attempt(now),
    refundAttempt: (visitor, windowStart) => visitorStorage(visitor).refundAttempt(windowStart),
  };
}

export async function effectiveDeployment(raw: OperatorBindings, settingsName: string) {
  const snapshot = await settingsStorage(raw, settingsName)?.readDeployment();
  return deploymentFromRecord(raw, snapshot?.stored ?? null, snapshot?.placement ?? null);
}

export function deploymentFromRecord(raw: OperatorBindings, stored: StoredSettingsRecord | null, placement: Placement | null = null) {
  return {
    bindings: bindingsAtPlacement(withStoredSettings(textVariables(raw), stored ? checkStoredSettings(stored) : null), placement),
    orderBinding: storedOrderBinding(stored) ?? null,
    revision: statusRevision(stored),
    unconfigured: !stored && !hasHostingVariables(raw),
  };
}
