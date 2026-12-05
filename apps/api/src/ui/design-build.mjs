// Engine. Reads the designs under themes/, checks them, and writes the module
// the Worker bundles (apps/api/.wrangler/design/designs.mjs, never tracked).
//
//   node apps/api/src/ui/design-build.mjs           check, then write the module
//   node apps/api/src/ui/design-build.mjs --check   check only (npm run check:theme)
//
// Both Workers run the first form before Wrangler bundles: Pando's own through
// the `build` command in apps/api/wrangler.jsonc, the template through
// examples/operator-ink/build-wallet.mjs. Node scripts and tests that import
// the page code read themes/ directly (design-source.node.mjs), so nothing
// needs building before they run.
//
// Nothing is read until it is shown to be a real file or folder inside themes/:
// a link at any level (themes/ itself, a design folder, a file) is refused, and
// every file is opened without following links.
import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDesigns, extensionOf, formatProblem, isLitter, TEXT_EXTENSIONS } from './design-check.mjs';

export const themesDir = fileURLToPath(new URL('../../../../themes/', import.meta.url));
const repositoryDir = fileURLToPath(new URL('../../../../', import.meta.url));
export const builtModule = fileURLToPath(new URL('../../.wrangler/design/designs.mjs', import.meta.url));

/** Paths under `root` that Git tracks, relative to it. Empty when `root` is not in a Git checkout. */
function trackedUnder(root) {
  try {
    return new Set(execFileSync('git', ['ls-files', '-z', '--', '.'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\0').filter(Boolean));
  } catch { return new Set(); }
}

function readNoFollow(path) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(fd).isFile()) throw new Error('not a file');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

/**
 * Reads every design's files. Text files as text, others as null.
 * Returns `problems` that stop any build (themes/ itself), and `treeProblems`
 * for each design (they stop the build for the default design and set any
 * other design aside).
 */
export function readDesignSource(root = themesDir) {
  /** @type {Record<string, Record<string, string | null>>} */
  const designs = {};
  /** @type {{ file: string, line: number, message: string }[]} */
  const problems = [];
  /** @type {Record<string, { file: string, line: number, message: string }[]>} */
  const treeProblems = {};
  const base = resolve(root);
  let rootStat;
  try { rootStat = lstatSync(base); }
  catch { return { designs, problems: [{ file: 'themes', line: 0, message: 'There is no themes/ folder.' }], treeProblems }; }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { designs, problems: [{ file: 'themes', line: 0, message: 'themes/ must be a real folder in this repository, not a link or a file. Nothing under it was read.' }], treeProblems };
  }
  let real;
  try { real = realpathSync(base); } catch { real = ''; }
  if (base === resolve(themesDir) && real !== join(realpathSync(repositoryDir), 'themes')) {
    return { designs, problems: [{ file: 'themes', line: 0, message: 'themes/ resolves outside this repository. Nothing under it was read.' }], treeProblems };
  }
  let tracked;
  const isTracked = path => (tracked ??= trackedUnder(base)).has(path);
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    const at = join(base, entry.name);
    if (entry.isSymbolicLink()) {
      if (designs[entry.name] === undefined) designs[entry.name] = {};
      treeProblems[entry.name] = [{ file: 'themes/' + entry.name, line: 0, message: 'A design folder cannot be a link. Nothing in it was read.' }];
      continue;
    }
    if (!entry.isDirectory()) {
      if (entry.isFile() && isLitter(entry.name) && !isTracked(entry.name)) continue;
      problems.push({ file: 'themes/' + entry.name, line: 0, message: entry.isFile() && isLitter(entry.name)
        ? 'This file is left by an operating system or editor and is tracked by Git. Remove it from Git (git rm --cached).'
        : 'Files go inside a design folder, such as themes/trader/.' });
      continue;
    }
    /** @type {Record<string, string | null>} */
    const files = {};
    const issues = [];
    const walk = dir => {
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, item.name);
        const name = relative(at, path).split(sep).join('/');
        const file = `themes/${entry.name}/${name}`;
        if (item.isSymbolicLink() || !(item.isFile() || item.isDirectory())) {
          issues.push({ file, line: 0, message: 'Only plain files and folders are allowed under themes/. Links are refused.' });
          continue;
        }
        let realItem;
        try { realItem = realpathSync(path); } catch { realItem = ''; }
        if (!realItem.startsWith(real + sep)) {
          issues.push({ file, line: 0, message: 'This path resolves outside themes/.' });
          continue;
        }
        if (item.isDirectory()) { walk(path); continue; }
        if (isLitter(item.name)) {
          if (!isTracked(`${entry.name}/${name}`)) continue;
          issues.push({ file, line: 0, message: 'This file is left by an operating system or editor and is tracked by Git. Remove it from Git (git rm --cached).' });
          continue;
        }
        if (lstatSync(path).mode & 0o111) {
          issues.push({ file, line: 0, message: 'Design files must not be executable (chmod -x).' });
          continue;
        }
        let bytes;
        try { bytes = readNoFollow(path); }
        catch { issues.push({ file, line: 0, message: 'Could not read this file as a plain file.' }); continue; }
        files[name] = TEXT_EXTENSIONS.includes(extensionOf(name)) ? bytes.toString('utf8') : null;
      }
    };
    walk(at);
    designs[entry.name] = files;
    if (issues.length) treeProblems[entry.name] = issues;
  }
  return { designs, problems, treeProblems };
}

/**
 * Checks every design. Returns { errors, warnings, usable, setAside, ignored, source }.
 * `template`: the template being built ('cloudflare' for both Workers), or
 * null to check each design under its own template's rules (check:theme).
 */
export function checkThemes(root = themesDir, { template = 'cloudflare' } = {}) {
  const { designs, problems, treeProblems } = readDesignSource(root);
  const result = checkDesigns({ designs, treeProblems }, { template });
  return { ...result, errors: [...problems, ...result.errors], source: { designs } };
}

function reportWarnings(result, log) {
  for (const [name, design] of Object.entries(result.usable)) {
    if (design.template === 'cloudflare' && design.oneCollectionCss === design.css) {
      log(`warning themes/${name}/one-collection.css ${design.oneCollectionMissing ? 'is missing' : 'has no rules'}. One-collection sites use the engine's base styles.`);
    }
  }
  for (const warning of result.warnings) log('warning ' + formatProblem(warning));
}

function report(result, log) {
  reportWarnings(result, log);
  for (const [name, reasons] of Object.entries(result.setAside)) {
    log(`warning themes/${name} is set aside; a site that chooses it gets "trader". ${reasons.map(formatProblem).join(' ')}`);
  }
}

/**
 * Checks, then writes the module the Worker bundles: the files of the designs
 * pages may use, and why any other design was set aside. Throws if the default
 * design or themes/ itself has a problem.
 */
export function buildDesigns({ root = themesDir, output = builtModule, log = console.log } = {}) {
  const result = checkThemes(root);
  report(result, log);
  if (result.errors.length) {
    throw new Error('The design under themes/ has problems; nothing was built.\n' + result.errors.map(formatProblem).join('\n'));
  }
  const designs = Object.fromEntries(Object.keys(result.usable).map(name => [name, result.source.designs[name]]));
  mkdirSync(dirname(output), { recursive: true });
  const temporary = output + '.' + process.pid + '.tmp';
  writeFileSync(temporary, '// Written by apps/api/src/ui/design-build.mjs from themes/. Not tracked; do not edit.\n' +
    'export const designSource = ' + JSON.stringify({ designs, setAside: result.setAside }) + ';\n');
  renameSync(temporary, output);
  return { ...result, source: { designs } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const check = process.argv.includes('--check');
  try {
    if (check) {
      // Stricter than the build: a design set aside is a problem to fix here.
      const result = checkThemes(themesDir, { template: null });
      reportWarnings(result, console.log);
      const problems = [...result.errors, ...Object.values(result.setAside).flat()];
      if (problems.length) {
        throw new Error(problems.map(formatProblem).join('\n') +
          (Object.keys(result.setAside).length ? `\nThe build sets aside ${Object.keys(result.setAside).map(name => 'themes/' + name).join(', ')}: a site that chooses one gets "trader".` : ''));
      }
      console.log(`Designs checked: ${Object.keys(result.usable).join(', ')}. No problems found.`);
    } else {
      const result = buildDesigns();
      console.log(`Designs built: ${Object.keys(result.usable).join(', ')}.`);
    }
  } catch (error) {
    console.error(String(error.message));
    process.exitCode = 1;
  }
}
