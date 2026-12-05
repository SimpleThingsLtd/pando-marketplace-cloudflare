/**
 * Engine. On the server, which site the page being rendered belongs to, so the
 * shared markup in render.js (and everything that uses `pandoCopy`) names an
 * operator's own orders as the marketplace's and never as Pando's. The browser
 * reads the same fact from <body data-operator-market>.
 *
 * The answer lives in an AsyncLocalStorage scope per request, set by the
 * marketplace app's first middleware, so two requests rendered side by side in
 * one isolate (an operator's page and Pando's, in tests) cannot see each other's.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { setServerOperator } from "../../public/render.js";
import { setServerComparisons } from "../../public/site-voice.js";
import { setServerChain } from "../../public/chains.js";

const scope = new AsyncLocalStorage<boolean>();
setServerOperator(() => scope.getStore() === true);
const comparisons = new AsyncLocalStorage<boolean>();
setServerComparisons(() => comparisons.getStore() ?? true);
// The chain of the site being drawn, for the shared markup's explorer links and network names.
const chainScope = new AsyncLocalStorage<number>();
setServerChain(() => chainScope.getStore() ?? 1);

/** Runs `render` with the shared markup drawing for a site on `chainId`. */
export function withSiteChain<T>(chainId: number, render: () => T): T {
  return chainScope.run(chainId, render);
}

/** Runs `render` with the shared markup speaking for an operator's site (true) or Pando's own (false). */
export function withOperatorCopy<T>(operator: boolean, render: () => T, showComparisons = !operator): T {
  return scope.run(operator, () => comparisons.run(showComparisons, render));
}
