// The same checks run in the operator's copy and against a fetched Git tree.
// A manifest describes a release. Its contents cannot authenticate its author.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { devNull } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

export function log(message, stream = process.stdout) {
  // Keep LF as the only line break. Escape terminal controls and neutralise
  // both workflow command prefixes even when the runner trims indentation.
  const lines = String(message).split('\n').map(line => line
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char => '\\u' + char.codePointAt(0).toString(16).padStart(4, '0'))
    .replace(/^(\s*)::/u, '$1| ::')
    .replaceAll('##[', '## ['));
  stream.write(lines.join('\n') + '\n');
}

export function git(cwd, args, options = {}) {
  const { allowed = [0], withStatus = false, ...io } = options;
  const result = spawnSync('git', ['--no-replace-objects', '-c', 'core.hooksPath=' + devNull, ...args], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...io });
  if (result.error) throw result.error;
  if (!allowed.includes(result.status)) throw new Error(`git ${args[0]} failed. ${String(result.stderr).trim()}`);
  return withStatus ? result : result.stdout;
}

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const nulList = text => text.split('\0').filter(Boolean);
export const manifestFormat = 3;
export const regularMode = mode => mode === '100644' || mode === '100755';
export const fileMode = stat => stat.mode & 0o100 ? '100755' : '100644';
const number = '(?:0|[1-9]\\d*)';
const prerelease = '(?:' + number + '|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)';
export const versionPattern = new RegExp(
  '^' + number + '\\.' + number + '\\.' + number +
  '(?:-' + prerelease + '(?:\\.' + prerelease + ')*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$',
);

// SemVer compares numeric components as integers and puts a final release after its prereleases.
export function compareVersions(a, b) {
  const split = value => value.split('+', 1)[0].match(/^([^-]+)(?:-(.+))?$/).slice(1);
  const [left, preLeft] = split(a);
  const [right, preRight] = split(b);
  function comparePart(x, y) {
    if (x === y) return 0;
    const numericX = /^\d+$/.test(x);
    const numericY = /^\d+$/.test(y);
    if (numericX && numericY) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (numericX !== numericY) return numericX ? -1 : 1;
    return x < y ? -1 : 1;
  }
  function compareList(x, y) {
    const first = x.split('.');
    const second = y.split('.');
    for (let i = 0; i < Math.min(first.length, second.length); i++) {
      const result = comparePart(first[i], second[i]);
      if (result) return result;
    }
    return first.length - second.length;
  }
  const main = compareList(left, right);
  if (main || preLeft === preRight) return main;
  if (!preLeft || !preRight) return preLeft ? -1 : 1;
  return compareList(preLeft, preRight);
}

export function templatePath(path) {
  const parts = path.split('/');
  return parts.every(part => /^[\w.-]+$/.test(part) && !part.endsWith('.') &&
    !/^\.git(?:modules|attributes)?$|^git~\d+$|^(?:node_modules|\.wrangler|\.vercel)$/i.test(part) &&
    (!/^(?:\.env|\.dev\.vars)/i.test(part) || (parts.length === 1 && ['.env.example', '.dev.vars.example'].includes(part))));
}

export function filesThatRun(path) {
  // Also protect upgrades from a release whose manifest predates buildFiles.
  if (['apps/api/src/ui/design-build.mjs', 'apps/api/src/ui/design-check.mjs', 'apps/api/src/ui/design-css.mjs',
    'apps/api/src/ui/reserved-classes.mjs', 'examples/cloudflare-marketplace/assets.mjs'].includes(path)) return true;
  return /(?:^|\/)(?:\.github\/(?:workflows|actions)|\.circleci|\.buildkite)\//i.test(path) ||
    /^(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|\.npmrc|update\.mjs|check-release\.mjs|build.*\.(?:[cm]?js|ts)|build(?:[.-].*)?\.json|(?:tsconfig|jsconfig|deno)(?:\..*)?\.json|db-setup\.mjs|schema\.sql|wrangler\.(?:jsonc?|toml)|vercel\.json|\.gitlab-ci\.ya?ml|bitbucket-pipelines\.ya?ml)$/i.test(basename(path));
}

const designExtensions = new Set(['.css', '.html', '.svg', '.json', '.woff2', '.png', '.ico', '.md']);
const designLitter = /^(?:\.DS_Store|Thumbs\.db|desktop\.ini)$|(?:~|\.sw[po])$/;

export function fileLayer(path) {
  if (!path.toLowerCase().startsWith('themes/')) return 'engine';
  if (!path.startsWith('themes/') || path.split('/').length < 3 || !templatePath(path) ||
      !designExtensions.has(extname(path)) || filesThatRun(path)) {
    throw new Error('Disallowed design file: ' + path);
  }
  return 'design';
}

export function validateTemplateFile(path, mode) {
  if (!templatePath(path) || path.toLowerCase() === 'themes' || !regularMode(mode)) {
    throw new Error('Expected a regular template file at ' + path);
  }
  const layer = fileLayer(path);
  if (layer === 'design' && mode !== '100644') throw new Error('Design files must be non-executable: ' + path);
  return layer;
}

export function parseManifest(bytes) {
  let m;
  try { m = JSON.parse(bytes); } catch { throw new Error('Invalid JSON in release.json.'); }
  if (m?.format !== manifestFormat) throw new Error('Unsupported release.json format. Expected format ' + manifestFormat + '.');
  if (!m || !['cloudflare', 'vercel'].includes(m.host) || m.name !== 'pando-marketplace-' + m.host ||
      typeof m.version !== 'string' || !versionPattern.test(m.version) || typeof m.security !== 'boolean' ||
      typeof m.changelog !== 'string' || !m.changelog.trim() ||
      typeof m.repository !== 'string' || !/^https:\/\/[\w.-]+\/[\w./-]+$/.test(m.repository) ||
      !m.files || typeof m.files !== 'object' || Array.isArray(m.files) || !Object.keys(m.files).length) {
    throw new Error('Invalid release.json metadata.');
  }
  if (m.buildFiles !== undefined && (!Array.isArray(m.buildFiles) || m.buildFiles.some(path => typeof path !== 'string' || m.files[path]?.layer !== 'engine'))) {
    throw new Error('Invalid build files in release.json.');
  }
  const names = new Set(['release.json']);
  for (const [path, entry] of Object.entries(m.files)) {
    if (names.has(path.toLowerCase()) || typeof entry?.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      throw new Error('Invalid release.json entry: ' + path);
    }
    if (entry.layer !== validateTemplateFile(path, entry.mode)) throw new Error('Incorrect layer in release.json: ' + path);
    names.add(path.toLowerCase());
  }
  return m;
}

// Never follow directory links when reading a working file.
export function workingMode(root, path, layer) {
  let current = root;
  const parts = path.split('/');
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return undefined;
    const leaf = index === parts.length - 1;
    if (layer === 'design' && (leaf ? stat.isDirectory() : stat.isFile())) return undefined;
    if (leaf ? !stat.isFile() : !stat.isDirectory()) {
      throw new Error('Expected a regular template file at ' + path);
    }
    if (leaf) {
      if (layer === 'design' && stat.mode & 0o111) throw new Error('Design files must be non-executable: ' + path);
      return fileMode(stat);
    }
  }
}

export function workingMatches(root, path, entry) {
  const mode = workingMode(root, path, fileLayer(path));
  return entry ? mode === entry.mode && sha256(readFileSync(join(root, path))) === entry.sha256 : !mode;
}

export function treeFiles(root, ref) {
  return new Map(nulList(git(root, ['ls-tree', '-rz', ref])).map(line => {
    const tab = line.indexOf('\t');
    const [mode, type, oid] = line.slice(0, tab).split(' ');
    return [line.slice(tab + 1), { mode, type, oid }];
  }));
}

// Wrangler emits JSON with comments. The shipped config uses full-line comments.
function deploymentConfig(text) {
  const json = text.replace(/^[ \t]*\/\/[^\r\n]*/gm, '');
  // Refuse ambiguous duplicate fields. In JSON, every colon outside a string
  // separates one field, including in objects nested inside arrays.
  const fields = json.replace(/"(?:\\.|[^"\\])*"/g, '').split(':').length - 1;
  let keys = 0;
  const parsed = JSON.parse(json, (_key, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) keys += Object.keys(value).length;
    return value;
  });
  if (keys !== fields) throw new Error('Duplicate field in Wrangler configuration.');
  return parsed;
}

function applyDeployment(config, settings) {
  if (settings.name) config.name = settings.name;
  if (settings.account_id) config.account_id = settings.account_id;
  if (settings.bucket_name) {
    const media = config.r2_buckets?.find(bucket => bucket.binding === 'MEDIA');
    if (!media) throw new Error('The release changes the MEDIA binding. Review the new storage configuration by hand.');
    media.bucket_name = settings.bucket_name;
  }
  return config;
}

function deploymentSettings(entry, bytes) {
  if (typeof entry?.defaults !== 'string' || sha256(entry.defaults) !== entry.sha256) return;
  try {
    const base = deploymentConfig(entry.defaults);
    const local = deploymentConfig(bytes.toString('utf8'));
    const settings = {};
    if (local.name !== base.name && typeof local.name === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(local.name)) settings.name = local.name;
    if (local.account_id !== base.account_id && typeof local.account_id === 'string' && /^[0-9a-f]{32}$/i.test(local.account_id)) settings.account_id = local.account_id;
    const media = config => config.r2_buckets?.find(bucket => bucket.binding === 'MEDIA');
    const bucket = media(local)?.bucket_name;
    if (bucket !== media(base)?.bucket_name && typeof bucket === 'string' && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) settings.bucket_name = bucket;
    if (isDeepStrictEqual(applyDeployment(base, settings), local)) return settings;
  } catch { /* Other edits follow the regular engine-file checks. */ }
}

export function updatedDeployment(bytes, settings) {
  return JSON.stringify(applyDeployment(deploymentConfig(bytes.toString('utf8')), settings), null, 2) + '\n';
}

export function workingDifferences(root, manifest, head, committed) {
  const tracked = new Map(nulList(git(root, ['ls-files', '--stage', '-z'])).map(line => {
    const tab = line.indexOf('\t');
    return [line.slice(tab + 1), line.slice(0, 6)];
  }));
  const differences = new Set(tracked.keys());
  differences.delete('release.json');
  if (tracked.get('release.json') !== '100644' || workingMode(root, 'release.json') !== '100644') differences.add('release.json');
  for (const [path, entry] of Object.entries(manifest.files)) {
    if (tracked.get(path) === entry.mode && workingMatches(root, path, entry)) {
      differences.delete(path);
    } else differences.add(path);
  }
  // Also catch index-only edits, mode changes and a modified manifest.
  const staged = nulList(git(root, ['diff', '--cached', '--name-only', '--no-renames', '-z', head]));
  const unstaged = nulList(git(root, ['diff', '--name-only', '--no-renames', '-z']));
  const dirty = new Set([...staged, ...unstaged]);
  for (const path of dirty) differences.add(path);
  let deployment;
  const path = 'wrangler.jsonc';
  const config = manifest.files[path];
  if (manifest.host === 'cloudflare' && differences.has(path) && !dirty.has(path) &&
      tracked.get(path) === '100644' && committed.get(path)?.mode === '100644' &&
      config?.mode === '100644' && workingMode(root, path) === '100644') {
    const bytes = readFileSync(join(root, path));
    // Check HEAD too, even with assume-unchanged or Git's newline filters.
    if (bytes.equals(git(root, ['cat-file', 'blob', committed.get(path).oid], { encoding: null }))) {
      deployment = deploymentSettings(config, bytes);
      if (deployment) differences.delete(path);
    }
  }
  const untracked = nulList(git(root, ['ls-files', '--others', '-z', '--', ':(top,icase)themes']))
    // Git reports a nested repository as a directory, with a trailing slash.
    .filter(path => path.endsWith('/') || !designLitter.test(basename(path)) ||
      !lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile());
  const design = new Set();
  const dirtyDesign = [];
  for (const path of new Set([...Object.keys(manifest.files), ...committed.keys(), ...tracked.keys(), ...untracked])) {
    if (fileLayer(path) !== 'design') continue;
    const old = committed.get(path);
    if (old) validateTemplateFile(path, old.mode);
    if (tracked.has(path)) validateTemplateFile(path, tracked.get(path));
    const mode = workingMode(root, path, 'design');
    // Compare raw bytes with HEAD as well as asking Git, which can normalize
    // line endings or omit paths marked assume-unchanged or skip-worktree.
    const oid = mode ? git(root, ['hash-object', '--no-filters', '--', path]).trim() : undefined;
    const workingChanged = mode !== old?.mode || oid !== old?.oid;
    if (workingChanged || dirty.has(path)) dirtyDesign.push(path);
    if (workingChanged || differences.has(path)) design.add(path);
  }
  return {
    engine: [...differences].filter(path => !design.has(path)).sort(),
    design: [...design].sort(),
    dirtyDesign: dirtyDesign.sort(),
    deployment,
    staged: new Set(staged),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
    if (!workingMode(root, 'release.json')) throw new Error('Missing release.json');
    const bytes = readFileSync(join(root, 'release.json'));
    const manifest = parseManifest(bytes);
    const head = git(root, ['rev-parse', 'HEAD']).trim();
    const { engine, design, deployment } = workingDifferences(root, manifest, head, treeFiles(root, head));
    const tag = 'v' + manifest.version;
    const ref = git(root, ['rev-parse', '--verify', '--quiet', 'refs/tags/' + tag], { allowed: [0, 1] }).trim();
    if (ref) {
      const tagged = git(root, ['ls-tree', ref, '--', 'release.json']).trim();
      const match = /^100644 blob ([0-9a-f]+)\trelease\.json$/.exec(tagged);
      if (!match || !bytes.equals(git(root, ['cat-file', 'blob', match[1]], { encoding: null }))) {
        engine.push('release.json differs from tag ' + tag);
      } else log('release.json matches local tag ' + tag + '.');
    } else log('Local tag ' + tag + ' is missing. Could not compare release.json with the tagged manifest.');
    if (deployment) log('Cloudflare deployment settings preserved in wrangler.jsonc.');
    if (design.length) log('Design files you have changed:\n' + design.join('\n'));
    if (engine.length) throw new Error('Files differ from release.json:\n' + engine.join('\n'));
    log(design.length || deployment ? 'Engine files match release.json.' : 'All tracked files match release.json.');
  } catch (error) {
    log(error.message, process.stderr);
    process.exitCode = 1;
  }
}
