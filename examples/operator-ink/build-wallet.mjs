import { copyFile, lstat, mkdir, mkdtemp, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const file = path => fileURLToPath(new URL(path, import.meta.url));
const local = createRequire(import.meta.url);
const vercel = createRequire(new URL('../vercel-marketplace/build.mjs', import.meta.url));
let build;
try { ({ build } = createRequire(local.resolve('wrangler'))('esbuild')); }
catch { ({ build } = vercel('esbuild')); }

export async function buildWallet(outfile) {
  return buildBrowserScript('./wallet.ts', outfile, 'esm');
}

export function buildWalletCodec(outfile) {
  return buildBrowserScript('../../apps/api/src/wallet-codec.ts', outfile, 'esm');
}

export async function buildSetup(outfile) {
  return buildBrowserScript('../operator-setup/browser.js', outfile, 'iife');
}

async function buildBrowserScript(entry, outfile, format) {
  const result = await build({
    entryPoints: [file(entry)], outfile, write: Boolean(outfile),
    bundle: true, format, platform: 'browser', target: 'es2022', minify: true,
    alias: { viem: dirname(vercel.resolve('viem/package.json')) },
  });
  return result.outputFiles?.[0]?.text;
}

const defaultOutput = file('../cloudflare-marketplace/.wrangler/operator-assets-current');
const readerGraceMs = 5 * 60_000;

const missing = error => {
  if (error.code !== 'ENOENT') throw error;
};

function alive(pid) {
  try { process.kill(Number(pid), 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

async function cleanAbandoned(output) {
  const parent = dirname(output);
  const prefix = basename(output) + '.';
  for (const name of await readdir(parent)) {
    if (!name.startsWith(prefix)) continue;
    const path = join(parent, name);
    if (/^ready-\d+-[a-zA-Z0-9]+\.retired$/.test(name.slice(prefix.length))) {
      if (!await lstat(path.slice(0, -'.retired'.length)).catch(missing)) await rm(path, { force: true });
      continue;
    }
    const match = /^(staging|ready|next)-(\d+)-[a-zA-Z0-9]+$/.exec(name.slice(prefix.length));
    if (!match || alive(match[2])) continue;
    if (match[1] === 'ready') {
      const current = await readlink(output).catch(missing);
      if (current && resolve(parent, current) === path) continue;
      // Start the reader grace period at retirement, even for an old generation.
      const marker = path + '.retired';
      await writeFile(marker, '', { flag: 'wx' }).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
      if (!await lstat(path).catch(missing)) {
        await rm(marker, { force: true });
        continue;
      }
      const stats = await lstat(marker).catch(missing);
      if (!stats || Date.now() - stats.mtimeMs < readerGraceMs) continue;
      await rm(path, { recursive: true, force: true });
      await rm(marker, { force: true });
      continue;
    }
    if (match[1] === 'next') {
      // The temporary link still exists, so the killed writer never published its generation.
      const ready = output + '.ready-' + name.slice((prefix + 'next-').length);
      await rm(ready, { recursive: true, force: true });
      await rm(ready + '.retired', { force: true });
    }
    await rm(path, { recursive: true, force: true });
  }
}

/** Publish a complete generation. Windows callers give Wrangler the generation's own path. */
export async function stageWorkerAssets(output = defaultOutput, { pinGeneration = process.platform === 'win32' } = {}) {
  output = resolve(output);
  await mkdir(dirname(output), { recursive: true });
  await cleanAbandoned(output);
  const staging = await mkdtemp(output + '.staging-' + process.pid + '-');
  const ready = output + '.ready-' + staging.slice((output + '.staging-').length);
  const next = output + '.next-' + staging.slice((output + '.staging-').length);
  let published = false;
  try {
    await fillAssets(staging);
    if (!pinGeneration) await symlink(basename(ready), next, 'dir');
    await rename(staging, ready);
    if (!pinGeneration) await rename(next, output);
    published = true;
    return pinGeneration ? ready : output;
  } finally {
    await rm(staging, { recursive: true, force: true });
    await rm(next, { force: true });
    if (!published) await rm(ready, { recursive: true, force: true });
  }
}

async function fillAssets(output) {
  const { marketplaceAssets } = await import('../cloudflare-marketplace/assets.mjs');
  await mkdir(output + '/fonts', { recursive: true });
  await mkdir(output + '/venues', { recursive: true });
  await Promise.all([
    copyFile(file('../cloudflare-marketplace/_headers'), output + '/_headers'),
    ...[...marketplaceAssets].map(asset => copyFile(file('../../apps/api/public/' + asset), output + '/' + asset)),
  ]);
  await Promise.all([buildWallet(output + '/ink-native.js'), buildSetup(output + '/operator-setup.js'), buildWalletCodec(output + '/wallet-codec-bundle.js')]);
  await buildWorkerDesigns(output);
}

// The design under themes/ is checked and bundled (a broken one stops the build
// with the file and line), and its fonts and images are served at
// /themes/<design>/<path>. Only files the check accepted are copied, so an
// operating system's litter or a file of a design that was set aside is never
// served. SVG files are never served: a logo reaches the page only as an image
// source (docs/marketplace-design.md).
async function buildWorkerDesigns(output) {
  const { buildDesigns, themesDir } = await import('../../apps/api/src/ui/design-build.mjs');
  const { SERVED_EXTENSIONS, extensionOf } = await import('../../apps/api/src/ui/design-check.mjs');
  const { source } = buildDesigns();
  for (const [name, files] of Object.entries(source.designs)) {
    for (const path of Object.keys(files)) {
      if (!SERVED_EXTENSIONS.includes(extensionOf(path))) continue;
      const to = output + '/themes/' + name + '/' + path;
      await mkdir(to.slice(0, to.lastIndexOf('/')), { recursive: true });
      await copyFile(themesDir + name + '/' + path, to);
    }
  }
}

async function runWrangler(args) {
  // Node's rename cannot portably replace a directory junction. Pin the completed
  // directory for this Wrangler invocation and leave concurrent invocations their own.
  const windows = process.platform === 'win32';
  const assets = windows ? await stageWorkerAssets() : null;
  const bin = join(dirname(local.resolve('wrangler/package.json')), 'bin/wrangler.js');
  const child = spawn(process.execPath, [bin, ...args, ...(assets ? ['--assets', assets] : [])], {
    stdio: 'inherit',
    env: assets ? { ...process.env, MARKETPLACE_ASSETS_STAGED: '1' } : process.env,
  });
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    const [code, signal] = await once(child, 'exit');
    process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1);
    if (assets && signal === null) await rm(assets, { recursive: true, force: true });
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

if (process.argv[1] === file('./build-wallet.mjs')) {
  const args = process.argv.slice(2);
  if (args[0] === '--market-wallet') await buildWalletCodec(file('../../apps/api/public/wallet-codec-bundle.js'));
  else if (args.length) await runWrangler(args);
  else if (process.platform !== 'win32') await stageWorkerAssets();
  else if (process.env.MARKETPLACE_ASSETS_STAGED !== '1') {
    throw new Error('On Windows, run Wrangler through npm run dev or npm run deploy in the template.');
  }
}
