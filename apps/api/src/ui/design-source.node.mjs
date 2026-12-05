// Engine. In Node (scripts, the export, type checks) the page code reads the
// designs straight from themes/, so an edit shows at once and nothing needs
// building first. Chosen by the "#design-source" entry in apps/api/package.json.
import { readDesignSource } from './design-build.mjs';

const { designs, treeProblems } = readDesignSource();
export const designSource = { designs, treeProblems };
