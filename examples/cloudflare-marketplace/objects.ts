import { RpcChainCheck, WrongChainRpc } from "./rpc-chain.ts";
import { usesOrderBooks } from "../../apps/api/public/chains.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { CollectionBook } from "../../apps/api/src/book.ts";
import { Registry } from "../../apps/api/src/registry.ts";
import { bookFor, collectionKey } from "../../apps/api/src/env.ts";
import { syncConfigOf, type SyncConfig } from "../../apps/api/src/collections.ts";
import { MarketChainError, selectMarketChain } from "../operator-ink/config.ts";
import { operatorEnv, OperatorSettingError, type OperatorBindings } from "./config.ts";
import { effectiveDeployment } from "./settings-store.ts";
import { SettingsError } from "../operator-settings/settings.ts";
import { SETTINGS_NAME } from "./placement.ts";
import { withheldMarket } from "../../apps/api/src/opensea-sharing.ts";

type BookEnv = ReturnType<typeof operatorEnv>;
/** Runs work inside an operator object's settings scope. Exported for tests that call a book directly. */
export const runWithSettings = Symbol("run with operator settings");
const checkChainFor = Symbol("check the RPC's chain before an entry point that reads the chain");

class EthereumInactive extends Error {}

/** A fresh snapshot at each RPC or alarm. Work already in progress keeps its own inputs. */
class OperatorScope {
  private readonly local = new AsyncLocalStorage<BookEnv>();
  private readonly raw: OperatorBindings;
  private readonly storage: DurableObjectStorage;
  private settingsName: string | undefined;
  readonly env: BookEnv;

  constructor(raw: OperatorBindings, storage: DurableObjectStorage) {
    this.raw = raw;
    this.storage = storage;
    this.env = new Proxy({} as BookEnv, {
      get: (_target, key) => Reflect.get(this.current(), key),
      has: (_target, key) => Reflect.has(this.current(), key),
      ownKeys: () => Reflect.ownKeys(this.current()),
      getOwnPropertyDescriptor: (_target, key) => Reflect.getOwnPropertyDescriptor(this.current(), key),
    });
  }

  active(): boolean { return Boolean(this.local.getStore()); }

  current(): BookEnv {
    const env = this.local.getStore();
    if (!env) throw new Error("An operator object used settings outside its operation.");
    return env;
  }

  run<T>(work: () => T): T | Promise<T> {
    if (this.local.getStore()) return work();
    return this.runFresh(work);
  }

  /** Runs work, and everything it awaits, with OpenSea left out of this operation's venues (opensea-sharing.ts). */
  withheld<T>(work: () => T): T {
    return this.local.run(withheldMarket(this.current()), work);
  }

  runFresh<T>(work: () => T): Promise<T> {
    return this.load().then(env => this.local.run(env, work));
  }

  async linkPlacement(name: string): Promise<void> {
    await this.storage.put("operator:settings-name", name);
    this.settingsName = name;
  }

  private async load(): Promise<BookEnv> {
    this.settingsName ??= await this.storage.get<string>("operator:settings-name") ?? SETTINGS_NAME;
    // Load the settings and their object names together. An operation keeps
    // the same configuration for its lifetime, even across a replacement.
    const { bindings: effective } = await effectiveDeployment(this.raw, this.settingsName);
    if (!usesOrderBooks(selectMarketChain(effective, { sepolia: true }))) throw new EthereumInactive();
    // Depth and registry reads are local, including when setup is waiting for a key.
    return operatorEnv(effective, true);
  }
}

/** The book entry points that read the chain, and so must first know the RPC answers for the site's chain. */
const READS_CHAIN = new Set(["sync", "ensureImage", "ensureLogo", "prepareDisplayImage", "prepareRowImages", "admissionHolders"]);

export class OperatorBook extends CollectionBook {
  private readonly scope: OperatorScope;
  private readonly media: R2Bucket;
  private started = false;
  private readonly chainCheck = new RpcChainCheck();

  /** Throws WrongChainRpc when an endpoint this book reads through answers for another chain. */
  private async onSiteChain(): Promise<void> {
    const env = this.scope.current();
    if (await this.chainCheck.check(env, env.operatorMarket.chainId ?? 1) === "wrong") throw new WrongChainRpc();
  }

  /** Called by the wrapped entry points before any that reads the chain. */
  async [checkChainFor](name: string): Promise<void> {
    if (READS_CHAIN.has(name)) await this.scope.run(() => this.onSiteChain());
  }

  constructor(ctx: DurableObjectState, raw: OperatorBindings) {
    const scope = new OperatorScope(raw, ctx.storage);
    super(ctx, scope.env, true);
    this.scope = scope;
    this.media = raw.MEDIA;
  }

  placementPing(): void {}

  linkPlacement(name: string): Promise<void> { return this.scope.linkPlacement(name); }

  protected override withheldView<T>(work: () => T): T {
    return this.scope.withheld(work);
  }

  protected override withReportSettings<T>(work: () => T): Promise<T> {
    // The reporter can outlive the operation that started it. Later reports
    // need the current venue rules and registry, even while that scope is open.
    return this.scope.runFresh(work);
  }

  [runWithSettings]<T>(work: () => T) {
    return this.scope.run(() => {
      if (!this.started) {
        this.started = true;
        this.startReports();
      }
      return work();
    });
  }

  private async inRegistry(registryName: string | undefined, work: () => Promise<void>): Promise<void> {
    await this.scope.run(() => {
      // Check before startReports can use the current registry. A claim may
      // have changed it since Cron read its marker and configuration.
      if (registryName !== undefined && registryName !== this.scope.current().operatorMarket.registryName) {
        throw new Error("The collection configuration for this book has changed.");
      }
      return this[runWithSettings](work);
    });
  }

  override configure(config: SyncConfig, registryName?: string): Promise<void> {
    return this.inRegistry(registryName, () => super.configure(config, registryName));
  }

  override unconfigure(registryName?: string): Promise<void> {
    return this.inRegistry(registryName, () => super.unconfigure(registryName));
  }

  override startFirstSync(config: SyncConfig, registryName?: string): Promise<void> {
    return this.inRegistry(registryName, async () => {
      await this.onSiteChain();
      return super.startFirstSync(config, registryName);
    });
  }

  override async alarm() {
    try { await this[runWithSettings](async () => { await this.onSiteChain(); return super.alarm(); }); }
    catch (error) {
      if (error instanceof WrongChainRpc) {
        // Nothing is read through it. Asked again in five minutes, in case the endpoint is put right.
        console.warn(error.message);
        await this.ctx.storage.setAlarm(Date.now() + 5 * 60_000);
        return;
      }
      if (error instanceof EthereumInactive || error instanceof SettingsError || error instanceof MarketChainError || error instanceof OperatorSettingError) {
        await super.unconfigure();
        for (const socket of this.ctx.getWebSockets()) socket.close(1000, "Collection configuration changed");
        // OpenSea's data still goes when its retention period ends (opensea-retention.ts).
        await this.retainWithoutSettings(this.media);
        return;
      }
      // A settings read can fail temporarily. Retry without running on hosting variables; nothing from
      // OpenSea outlives its retention period meanwhile.
      await this.retainWithoutSettings(this.media);
      await this.ctx.storage.setAlarm(Date.now() + 30_000);
    }
  }
}

export class OperatorRegistry extends Registry {
  private readonly scope: OperatorScope;
  private seeded: Promise<void> | undefined;

  constructor(ctx: DurableObjectState, raw: OperatorBindings) {
    const scope = new OperatorScope(raw, ctx.storage);
    super(ctx, scope.env);
    this.scope = scope;
  }

  placementPing(): void {}

  linkPlacement(name: string): Promise<void> { return this.scope.linkPlacement(name); }

  [runWithSettings]<T>(work: () => T) {
    return this.scope.run(async () => {
      const env = this.scope.current();
      if (!this.ctx.id.equals(env.REGISTRY.idFromName(env.operatorMarket.registryName))) {
        throw new Error("The collection configuration for this registry has changed.");
      }
      this.seeded ??= this.seed(env).catch(error => { this.seeded = undefined; throw error; });
      await this.seeded;
      return work();
    });
  }

  private async seed(env: BookEnv) {
    for (const pin of env.operatorMarket.pins) {
      const ident = { chainId: pin.chainId, collection: pin.address };
      const record = await super.get(collectionKey(ident)) ?? await super.upsert({ ...pin, slug: pin.openseaSlug! });
      if (record.status === "verified") {
        this.ctx.waitUntil(bookFor(env, ident).startFirstSync(syncConfigOf(record), env.operatorMarket.registryName)
          .catch(() => { /* An active book can still be on the previous deployment. */ }));
      }
    }
  }

  // Registry.upsert, report and other methods call this.get internally. Once
  // inside the operation, skip seeding again to avoid awaiting our own promise.
  override async get(key: string) {
    if (this.scope.active()) return super.get(key);
    return this[runWithSettings](() => super.get(key));
  }
}

// Wrangler exposes the same RPC names as the base classes. Wrap only their
// entry points, leaving the storage schema, WebSocket close and book alarm in place.
function wrap<Shape>(operator: { prototype: Shape }, base: { prototype: Shape }, names: readonly (keyof Shape)[]) {
  for (const name of names) {
    const original = base.prototype[name] as (...args: unknown[]) => unknown;
    Object.defineProperty(operator.prototype, name, {
      configurable: true, writable: true,
      value(this: { [runWithSettings](work: () => unknown): unknown; [checkChainFor]?: (name: string) => Promise<void> }, ...args: unknown[]) {
        const check = this[checkChainFor];
        if (check && READS_CHAIN.has(String(name))) return check.call(this, String(name)).then(() => this[runWithSettings](() => original.apply(this, args)));
        return this[runWithSettings](() => original.apply(this, args));
      },
    });
  }
}

wrap<CollectionBook>(OperatorBook, CollectionBook, [
  "activity", "recentActivity", "floorHistory", "catalogue", "findToken", "apply", "sync", "firstReadState",
  "liquidity", "poolTokenPage", "page", "traitIndex", "offerTraits", "traitSet", "putTokenSet", "tokenSet", "setsContaining",
  "items", "poolCurves", "poolCurveResource", "reserveOffersResync", "reserveFullResync", "releaseOffersResync",
  "absorb", "basketComparison", "prepareRowImages", "prepareDisplayImage", "ensureImage", "ensureLogo", "mediaMisses", "depth", "hubOffers",
  "alertOrders", "hubOrdersBy", "makerListingRows", "walletHoldings", "hubOrder", "applyHealth", "suspendedBy", "hubOrderState",
  "hubOrderSnapshot", "suspendedOrder", "admissionHolders", "payload", "stats",
  "note", "setNote", "fetch", "withheldCall", "purgeOpenSeaItem", "purgeOpenSeaCollection", "openSeaPurgeLog", "hasConfirmedOpenSeaSlug",
]);
wrap<Registry>(OperatorRegistry, Registry, ["list", "getBySlug", "count", "upsert", "report", "reportStats", "setStatus", "note", "setNote",
  "confirmOpenSeaDetails", "clearOpenSea", "openSeaPurgeLog"]);
