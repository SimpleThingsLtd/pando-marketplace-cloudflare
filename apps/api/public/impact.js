// Selection previews are read-only. A newer basket always invalidates an older
// response, even if the upstream request cannot be cancelled in time.
export class PoolImpactLoader {
  constructor({ request, stateFor, onChange, onStart = () => {}, delay = 240, retainPendingPrice = true }) {
    this.request = request;
    this.stateFor = stateFor;
    this.onChange = onChange;
    // Told when a debounced request starts, so a page can say it is reading from then on.
    this.onStart = onStart;
    this.delay = delay;
    this.retainPendingPrice = retainPendingPrice;
    this.jobs = new Map();
  }

  schedule(poolId, quantity, force = false) {
    const previous = this.jobs.get(poolId);
    if (!force && previous?.quantity === quantity) return;
    clearTimeout(previous?.timer);
    previous?.controller.abort();
    const state = this.stateFor(poolId);
    const job = { quantity, controller: new AbortController(), timer: null };
    this.jobs.set(poolId, job);
    state.impact = null;
    if (!this.retainPendingPrice) delete state.displayPriceWei;
    state.impactLoading = true;
    state.impactRequested = false;
    state.impactError = "";
    job.timer = setTimeout(async () => {
      // Read only from here on: the page says it is reading once the request has started, not
      // while it waits out the debounce.
      state.impactRequested = true;
      this.onStart(poolId);
      try {
        const result = await this.request(poolId, quantity, job.controller.signal);
        if (this.jobs.get(poolId) !== job) return;
        const wei = (n) => typeof n === "string" && /^\d{1,78}$/.test(n);
        if (result.object !== "pool_impact" || result.poolId !== poolId || result.quantity !== quantity
          || result.priceKind !== "estimate" || !wei(result.basketPriceWei)
          || !(result.currentUnitPriceWei === null || wei(result.currentUnitPriceWei))
          || !(result.nextUnitPriceWei === null || wei(result.nextUnitPriceWei))
          || !Number.isSafeInteger(result.availableCount) || result.availableCount < quantity
          || !(result.impactBps === null || Number.isSafeInteger(result.impactBps))) {
          throw new Error("The pool returned an invalid price estimate.");
        }
        if (result.validUntil !== undefined) {
          const remaining = result.validUntil - Date.now();
          if (!Number.isSafeInteger(result.validUntil) || remaining <= 0) throw new Error("The pool estimate expired. Refresh pool prices.");
          job.timer = setTimeout(() => {
            if (this.jobs.get(poolId) !== job) return;
            this.invalidate(poolId, "The pool estimate expired. Refresh pool prices.");
            this.onChange();
          }, Math.min(remaining, 2_147_483_647));
        }
        state.impact = result;
        state.displayPriceWei = result.nextUnitPriceWei;
      } catch (error) {
        if (this.jobs.get(poolId) !== job) return;
        delete state.displayPriceWei;
        state.impactError = error.name === "TimeoutError" ? "The pool estimate timed out. Refresh to retry." : error.message;
      } finally {
        if (this.jobs.get(poolId) === job) {
          state.impactLoading = false;
          state.impactRequested = false;
          this.onChange();
        }
      }
    }, this.delay);
  }

  invalidate(poolId, message) {
    const previous = this.jobs.get(poolId);
    clearTimeout(previous?.timer);
    previous?.controller.abort();
    this.jobs.delete(poolId);
    Object.assign(this.stateFor(poolId), { impact: null, impactLoading: false, impactRequested: false, impactError: message });
    delete this.stateFor(poolId).displayPriceWei;
  }
}
