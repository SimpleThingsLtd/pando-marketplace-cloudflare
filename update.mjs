// Run from the operator's Git copy. Only Git objects are read from the template.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import {
  compareVersions, fileLayer, filesThatRun, git, log, nulList, parseManifest, sha256, treeFiles,
  updatedDeployment, validateTemplateFile, versionPattern, workingDifferences, workingMatches, workingMode,
} from './check-release.mjs';

function fetchTag(root, repository, [oid, version]) {
  git(root, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance', '--no-recurse-submodules', '--', repository, 'refs/tags/v' + version]);
  return git(root, ['rev-parse', '--verify', oid + '^{commit}']).trim();
}

// Hash the raw blobs, without checking out or executing anything in the tag.
function verifiedRelease(root, commit, version, current) {
  const objects = treeFiles(root, commit);
  for (const [path, { mode, type }] of objects) {
    if (type !== 'blob') throw new Error('Unexpected template tree entry: ' + path);
    validateTemplateFile(path, mode);
  }
  const release = objects.get('release.json');
  if (release?.mode !== '100644') throw new Error('Expected a non-executable release.json in the tag.');
  const manifest = parseManifest(git(root, ['cat-file', 'blob', release.oid]));
  if (manifest.name !== current.name || manifest.version !== version) throw new Error('Template or version differs from the tag.');

  const missing = new Set(Object.keys(manifest.files));
  const blobs = git(root, ['cat-file', '--batch'], { encoding: null, input: [...objects.values()].map(({ oid }) => oid).join('\n') + '\n' });
  let offset = 0;
  for (const [path, { mode, oid }] of objects) {
    const newline = blobs.indexOf(10, offset);
    const [id, type, size] = blobs.toString('ascii', offset, newline).split(' ');
    const end = newline + 1 + Number(size);
    if (id !== oid || type !== 'blob' || blobs[end] !== 10) throw new Error('Could not read template file ' + path);
    const entry = manifest.files[path];
    if (path !== 'release.json' && (mode !== entry?.mode || sha256(blobs.subarray(newline + 1, end)) !== entry.sha256)) {
      throw new Error('Fetched file differs from release.json: ' + path);
    }
    missing.delete(path);
    offset = end + 1;
  }
  if (missing.size) throw new Error('Missing files in the fetched tree:\n' + [...missing].join('\n'));
  return { manifest, objects };
}

function readBlob(root, file) {
  return git(root, ['cat-file', 'blob', file.oid], { encoding: null });
}

const maxMergeBytes = 1024 * 1024;
const binaryExtensions = new Set(['.woff2', '.png', '.ico']);
const utf8 = new TextDecoder('utf-8', { fatal: true });

function isText(bytes) {
  if (bytes.includes(0)) return false;
  try { utf8.decode(bytes); return true; }
  catch { return false; }
}

function mergeDesign(root, path, ours, original, incoming) {
  if (binaryExtensions.has(extname(path))) return { reason: 'Binary files need a manual merge.' };
  const files = [ours, original, incoming];
  if (files.some(file => Number(git(root, ['cat-file', '-s', file.oid])) > maxMergeBytes)) {
    return { reason: 'Files over 1 MiB need a manual merge.' };
  }
  const bytes = files.map(file => readBlob(root, file));
  if (!bytes.every(isText)) return { reason: 'Binary files need a manual merge.' };
  const temporary = mkdtempSync(join(tmpdir(), 'marketplace-merge-'));
  try {
    const names = ['operator', 'previous-release', 'next-release'].map(name => join(temporary, name));
    for (const [index, name] of names.entries()) writeFileSync(name, bytes[index]);
    // --stdout works with older Git versions. A nonzero conflict count is
    // returned as the exit status, capped at 127. Only store clean output.
    const result = mergeFile(temporary, names);
    if (result === undefined) return { reason: 'Both copies edit the same part of this file.' };
    const oid = git(root, ['hash-object', '-w', '--stdin'], { input: result }).trim();
    return { merged: { mode: ours.mode, oid } };
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

function mergeFile(directory, names) {
  const output = git(directory, ['merge-file', '--stdout', ...names], {
    encoding: null, withStatus: true, allowed: Array.from({ length: 128 }, (_, code) => code),
  });
  return output.status === 0 ? output.stdout : undefined;
}

async function matchesDesignDefault(root, file, expected) {
  if (file?.type !== 'blob' || file.mode !== expected.mode) return false;
  // Hash large committed assets without loading them into the process.
  const hash = createHash('sha256');
  const child = spawn('git', ['--no-replace-objects', 'cat-file', 'blob', file.oid],
    { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
  child.stdout.on('data', bytes => hash.update(bytes));
  const [status] = await once(child, 'close');
  return status === 0 && hash.digest('hex') === expected.sha256;
}

async function designUpdate(root, head, committed, current, next, nextCommit, objects, loadPrevious) {
  let previous;
  const paths = new Set([...Object.keys(current.files), ...objects.keys(), ...committed.keys()]);
  const report = { updated: [], removed: [], merged: [], manual: [], leftAlone: 0 };
  for (const path of [...paths].sort()) {
    if (fileLayer(path) !== 'design') continue;
    const ours = committed.get(path);
    const expected = current.files[path];
    const incoming = objects.get(path);
    function keepOurs() {
      if (ours) objects.set(path, ours);
      else objects.delete(path);
    }
    function needsHand(reason, verifiedBase, previousCommit) {
      keepOurs();
      const preview = () => designPreview(root, path, verifiedBase, previousCommit, nextCommit, incoming, head);
      report.manual.push({ path, reason, preview });
    }
    if (!expected) {
      if (!incoming) report.leftAlone++;
      else if (ours) needsHand('The release adds a file at your path.', true);
      else report.updated.push(path);
      continue;
    }
    if (!ours && !incoming) continue;
    if (await matchesDesignDefault(root, ours, expected)) {
      if (!incoming) report.removed.push(path);
      else if (!sameEntry(next.files[path], expected)) report.updated.push(path);
    } else if (sameEntry(next.files[path], expected)) {
      keepOurs();
      report.leftAlone++;
    } else {
      const { commit, files } = previous ??= loadPrevious();
      const original = files?.get(path);
      if (!await matchesDesignDefault(root, original, expected)) {
        needsHand(commit ? 'The previous release file failed verification.' : 'The previous release tag could not be fetched.', false);
      } else if (!incoming) needsHand('The release removes a file you changed.', true, commit);
      else if (!ours) needsHand('The release changes a file you deleted.', true, commit);
      else {
        const { merged, reason } = mergeDesign(root, path, ours, original, incoming);
        if (merged) {
          objects.set(path, merged);
          report.merged.push(path);
        } else needsHand(reason, true, commit);
      }
    }
  }
  return report;
}

const diffFlags = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];
const previewLines = 40;
const previewChars = 4000;
const previewBudget = 32_000;
const changelogBudget = 16_000;
const workflowBodyLimit = 65_536;

function designPreview(root, path, verifiedBase, previousCommit, nextCommit, incoming, head) {
  // For a new path there is no B. Use the empty tree to show its addition.
  const emptyTree = () => git(root, ['hash-object', '-w', '-t', 'tree', '--stdin'], { input: '' }).trim();
  const base = verifiedBase ? (previousCommit || emptyTree()) : head;
  const diff = ['diff', ...diffFlags, base, nextCommit, '--', path];
  const show = incoming
    ? 'git show ' + nextCommit + ':' + path
    : verifiedBase
      ? 'git show ' + base + ':' + path
      : 'git ls-tree ' + nextCommit + ' -- ' + path;
  const label = verifiedBase ? 'Change in the release' : 'Your committed copy compared with the new release';
  let raw;
  try { raw = git(root, diff); }
  catch (error) {
    if (error.code !== 'ENOBUFS') throw error;
    raw = 'The diff is too large to preview.\n';
  }
  const preview = raw.split('\n').slice(0, previewLines).join('\n').slice(0, previewChars);
  const excerpt = preview.trimEnd();
  return [
    label + ' (up to 40 lines and 4,000 characters).',
    excerpt ? excerpt.split('\n').map(line => '      ' + line.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '�')).join('\n') : '      No difference to display.',
    ...(preview.length < raw.length ? ['      … Preview truncated.'] : []),
    '      git ' + ['diff', ...diffFlags, '--binary', base, nextCommit, '--', path].join(' '),
    '      ' + show,
  ].join('\n\n');
}

// Git would otherwise silently remove a file when adding a directory at its
// path (or vice versa). Check the complete proposed tree before writing it.
function checkDesignCollisions(committed, oldPaths, objects) {
  const paths = new Set([...committed.keys()].filter(path => !oldPaths.has(path)));
  for (const path of objects.keys()) paths.add(path);
  const seen = new Map();
  for (const path of paths) {
    if (!/^themes(?:\/|$)/i.test(path)) continue;
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join('/');
      const key = prefix.toLowerCase();
      const directory = i < parts.length;
      const entry = seen.get(key);
      if (entry && (entry.prefix !== prefix || entry.directory !== directory)) {
        throw new Error('Design paths collide: ' + entry.prefix + ' and ' + path);
      }
      seen.set(key, { prefix, directory });
    }
  }
}

// Start from the operator's commit so any extra files keep their exact blobs and modes.
function updatedTree(root, head, oldPaths, objects) {
  const temporary = mkdtempSync(join(tmpdir(), 'marketplace-index-'));
  const env = { ...process.env, GIT_INDEX_FILE: join(temporary, 'index') };
  try {
    git(root, ['read-tree', head], { env });
    const zero = '0'.repeat(objects.get('release.json').oid.length);
    const records = [];
    for (const path of oldPaths) if (!objects.has(path)) records.push(`0 ${zero}\t${path}`);
    for (const [path, { mode, oid }] of objects) records.push(`${mode} ${oid}\t${path}`);
    git(root, ['update-index', '-z', '--index-info'], { env, input: records.join('\0') + '\0' });
    return git(root, ['write-tree'], { env }).trim();
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

function options(args) {
  const flags = new Map([
    ['--keep-going', false],
    ['--allow-files-that-run', false],
    ['--allow-prerelease', false],
    ['--allow-major', false],
    ['--allow-repository', true],
    ['--workflow-output', true],
  ]);
  const parsed = new Map();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const value = flags.get(flag) ? args[++i] : true;
    if (!flags.has(flag) || parsed.has(flag) || !value || (typeof value === 'string' && value.startsWith('--'))) {
      throw new Error('Usage: npm run update -- [--keep-going] [--allow-files-that-run] [--allow-prerelease] [--allow-major] [--allow-repository <address>]');
    }
    parsed.set(flag, value);
  }
  return parsed;
}

function sameEntry(a, b) {
  return a?.sha256 === b?.sha256 && a?.mode === b?.mode;
}

function designNotes(manual, budget) {
  if (!manual.length) return ' None.';
  const entries = manual.map(({ path, reason }) => '- `' + path + '`. ' + reason);
  if (budget === undefined) return '\n\n' + entries.join('\n\n');

  const help = '\n\nFetch the release tags from your template repository if the commits in the commands below are missing locally.\n\n';
  const omission = count => '\n\nPreview limit reached. Previews for ' + count + (count === 1 ? ' file were omitted.' : ' files were omitted.');
  let remaining = budget - help.length - omission(manual.length).length;
  let included = 0;
  for (const { preview } of manual) {
    if (remaining <= 0) break;
    const text = ' ' + preview();
    if (text.length > remaining) break;
    entries[included++] += text;
    remaining -= text.length;
  }
  return (included ? help : '\n\n') + entries.join('\n\n') +
    (included < manual.length ? omission(manual.length - included) : '');
}

function releaseSummary(current, next, jump, counts, scripts, replaced, design, budget) {
  const list = paths => paths.length ? '\n' + paths.map(path => '- `' + path + '`').join('\n') : ' None.';
  const address = current.repository === next.repository
    ? 'stays at `' + current.repository + '`.'
    : 'moves from `' + current.repository + '` to `' + next.repository + '`.';
  return [
    '## Update summary',
    'Version moves from `v' + current.version + '` to `v' + next.version + '` (' + jump + ').',
    'Template address ' + address,
    `Files in this update: ${counts.A} added, ${counts.M} changed, ${counts.D} removed.`,
    'Changed files that run.' + list(scripts),
    'Operator edits this update replaces.' + list(replaced),
    'Design files updated.' + list(design.updated),
    'Design files removed.' + list(design.removed),
    'Design files merged.' + list(design.merged),
    'Design files that need your hand.' + designNotes(design.manual, budget),
    'Design files you changed that this release leaves alone. ' + design.leftAlone + '.',
  ].join('\n\n');
}

function literalChangelog(changelog, limit) {
  if (!changelog) return '';
  const open = '<pre><code>';
  const close = '</code></pre>';
  const budget = limit - open.length - close.length;
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '@': '&#64;', '#': '&#35;' };
  // Keep the text literal and remove raw mention and issue markers. Escaping
  // every angle bracket keeps the release from ending the HTML code block.
  let text = changelog.slice(0, limit).replace(/[&<>@#]/g, char => entities[char]);
  if (text.length > budget) {
    const notice = '\n\n… Release changelog truncated.';
    if (budget < notice.length) return '';
    const cut = text.slice(0, budget - notice.length).replace(/&[^;]*$|[\uD800-\uDBFF]$/g, '');
    const lastLine = cut.lastIndexOf('\n');
    text = (lastLine > 0 ? cut.slice(0, lastLine) : cut) + notice;
  }
  return open + text + close;
}

function workflowBody(summary, tail, changelog = '') {
  const available = workflowBodyLimit - summary(0).length - tail.length - 1;
  if (available < 0) throw new Error('The review body is too long to list all files on GitHub. Prepare this update by hand.');

  const literal = literalChangelog(changelog, Math.min(changelogBudget, available));
  const budget = Math.min(previewBudget, workflowBodyLimit - summary().length - tail.length - literal.length - 1);
  return summary(budget) + tail + literal + '\n';
}

function writeWorkflowOutput(directory, result, body) {
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  if (body) writeFileSync(join(directory, 'body.md'), body);
  writeFileSync(join(directory, 'result.json'), JSON.stringify(result) + '\n');
}

async function update() {
  const args = options(process.argv.slice(2));
  const workflow = args.get('--workflow-output');
  const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
  const base = git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowed: [0, 1] }).trim();
  if (!base) throw new Error('Switch to your marketplace branch before preparing an update.');
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  const current = parseManifest(git(root, ['show', head + ':release.json']));
  const committed = treeFiles(root, head);
  const { engine: changes, dirtyDesign, staged, deployment } = workingDifferences(root, current, head, committed);
  if (dirtyDesign.length) {
    throw new Error('Commit or stash your design changes before preparing an update:\n' + dirtyDesign.join('\n'));
  }
  if (changes.length) {
    log('Your copy differs from its manifest:\n' + changes.join('\n'), process.stderr);
    if (!args.has('--keep-going')) throw new Error('Review these files. To replace the template files on the update branch, run npm run update -- --keep-going.');
  }
  const repository = process.env.MARKETPLACE_TEMPLATE_REPOSITORY || current.repository;
  const url = new URL(repository);
  if (!['https:', 'file:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTPS or file repository address without embedded credentials.');
  }
  const tags = git(root, ['ls-remote', '--tags', '--refs', '--', repository, 'refs/tags/v*']).trim().split('\n')
    .map(line => line.split('\trefs/tags/v')).filter(([oid, version]) => /^[a-f0-9]+$/.test(oid) && versionPattern.test(version))
    .sort((a, b) => compareVersions(b[1], a[1]));
  if (!tags.length) throw new Error('No tagged marketplace release found.');
  const selected = tags.find(([, version]) => args.has('--allow-prerelease') || !version.split('+', 1)[0].includes('-'));
  if (!selected) {
    log('Only prereleases are available. Pass --allow-prerelease to consider them.');
    writeWorkflowOutput(workflow, { action: 'none' });
    return;
  }
  const [, version] = selected;
  const commit = fetchTag(root, repository, selected);
  const { manifest: next, objects } = verifiedRelease(root, commit, version, current);
  if (compareVersions(version, current.version) <= 0) {
    log('Already running v' + current.version + ' or newer than the available tag.');
    writeWorkflowOutput(workflow, { action: 'none' });
    return;
  }
  const oldPaths = new Set(['release.json', ...Object.keys(current.files)]);
  const paths = [...new Set([...oldPaths, ...objects.keys()])];
  const ignored = nulList(git(root, ['check-ignore', '--no-index', '-z', '--stdin'], { allowed: [0, 1], input: paths.join('\0') + '\0' }));
  if (ignored.length) throw new Error('Update would touch ignored files:\n' + ignored.join('\n'));
  const tracked = new Set(nulList(git(root, ['ls-files', '-z'])));
  for (const path of paths) {
    if (oldPaths.has(path)) continue;
    const layer = fileLayer(path);
    if (layer === 'design') {
      // Untracked or uncommitted collisions must be committed or stashed first.
      if (workingMode(root, path, layer) && !committed.has(path)) {
        throw new Error('Commit or stash your design changes before preparing an update:\n' + path);
      }
    } else if (workingMode(root, path) || tracked.has(path)) {
      throw new Error('A new template file already exists in your copy: ' + path);
    }
  }

  function loadPrevious() {
    const tag = tags.find(([, tagVersion]) => tagVersion === current.version);
    if (!tag) return {};
    let commit;
    try {
      commit = fetchTag(root, repository, tag);
      return { commit, files: treeFiles(root, commit) };
    } catch { return { commit }; }
  }
  const design = await designUpdate(root, head, committed, current, next, commit, objects, loadPrevious);
  if (deployment) {
    const path = 'wrangler.jsonc';
    const incoming = objects.get(path);
    if (!incoming) throw new Error('The release removes wrangler.jsonc. Review the deployment by hand.');
    if (sameEntry(current.files[path], next.files[path])) objects.set(path, committed.get(path));
    else {
      const bytes = updatedDeployment(readBlob(root, incoming), deployment);
      const oid = git(root, ['hash-object', '-w', '--stdin'], { input: bytes }).trim();
      objects.set(path, { ...incoming, oid });
    }
    log('Cloudflare deployment settings preserved in wrangler.jsonc.');
  }
  checkDesignCollisions(committed, oldPaths, objects);
  const tree = updatedTree(root, head, oldPaths, objects);
  const delta = nulList(git(root, ['diff', '--name-status', '--no-renames', '-z', head, tree]));
  const changesInBranch = new Set();
  const counts = { A: 0, M: 0, D: 0 };
  for (let i = 0; i < delta.length; i += 2) {
    counts[delta[i] === 'T' ? 'M' : delta[i]]++;
    changesInBranch.add(delta[i + 1]);
  }
  const replaced = changes.filter(path => oldPaths.has(path) && (
    changesInBranch.has(path) || staged.has(path) || !workingMatches(root, path, next.files[path])
  ));
  const buildFiles = new Set([...(current.buildFiles ?? []), ...(next.buildFiles ?? [])]);
  const scripts = paths.filter(path => {
    if (fileLayer(path) === 'design') return false;
    const previous = current.files[path];
    const fetched = next.files[path];
    return (buildFiles.has(path) || filesThatRun(path) || previous?.mode === '100755' || fetched?.mode === '100755') &&
      (!sameEntry(previous, fetched) || changesInBranch.has(path));
  }).sort();

  const [oldMajor, oldMinor, oldPatch] = current.version.split(/[-+]/, 1)[0].split('.');
  const [newMajor, newMinor, newPatch] = version.split(/[-+]/, 1)[0].split('.');
  const major = oldMajor !== newMajor;
  const jump = major ? 'major update' : oldMinor !== newMinor ? 'minor update' : oldPatch !== newPatch ? 'patch update' : 'prerelease progression';
  // Titles have no code spans. A SemVer tag can still contain GH-26 or a
  // hexadecimal commit abbreviation in a version component.
  const title = 'Marketplace v' + version.replace(/gh(?=-\d)/gi, '$&·')
    .replace(/[a-f0-9]{7,}/gi, hash => hash.match(/.{1,6}/g).join('·'));
  const summary = budget => releaseSummary(current, next, jump, counts, scripts, replaced, design, budget);
  log(summary(workflow ? undefined : previewBudget));
  if (workflow && design.manual.length) log('Conflict previews are in the update body.');
  const gates = [];
  if (scripts.length && !args.has('--allow-files-that-run')) gates.push('Review the files that run, then pass `--allow-files-that-run`.');
  if (next.repository !== current.repository && args.get('--allow-repository') !== next.repository) {
    gates.push('Confirm the new template address with `--allow-repository ' + next.repository + '`.');
  }
  if (major && !args.has('--allow-major')) gates.push('Review the major version change, then pass `--allow-major`.');
  if (gates.length) {
    const reasons = gates.map(reason => '- ' + reason).join('\n');
    const instructions = 'Review and prepare this release by hand with `npm run update`.\n\n' + reasons;
    if (!workflow) throw new Error(instructions);
    log(instructions);
    writeWorkflowOutput(workflow, { action: 'issue', title: title + ' needs a manual update' },
      workflowBody(summary, '\n\n' + instructions));
    return;
  }

  const branch = 'marketplace-update/v' + version;
  const security = next.security ? '\n\nMarked as a security release by the template.' : '';
  const body = workflow ? workflowBody(summary, security + '\n\nThe text below was written by the template release.\n\n', next.changelog) : undefined;
  const updateCommit = git(root, ['commit-tree', tree, '-p', head, '-m', 'Update marketplace to v' + version]).trim();
  git(root, ['branch', branch, updateCommit]);
  const quotedBase = /^[a-zA-Z0-9._/-]+$/.test(base) ? base : "'" + base.replaceAll("'", "'\\''") + "'";
  log('Review without checking out the update:\ngit diff ' + quotedBase + '...' + branch + ' --stat');
  writeWorkflowOutput(workflow, { action: 'pr', title, branch, commit: updateCommit }, body);
}

try { await update(); } catch (error) {
  log(error.message, process.stderr);
  process.exitCode = 1;
}
