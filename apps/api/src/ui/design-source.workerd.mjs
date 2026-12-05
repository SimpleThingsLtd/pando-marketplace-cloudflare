// Engine. In the Workers runtime (Wrangler's bundle and the vitest pool) there
// are no files to read, so the page code takes the module design-build.mjs
// wrote from themes/ just before. Chosen by the "#design-source" entry in
// apps/api/package.json. If this import fails to resolve, run
// `node apps/api/src/ui/design-build.mjs` (both Workers' builds run it).
export { designSource } from '../../.wrangler/design/designs.mjs';
