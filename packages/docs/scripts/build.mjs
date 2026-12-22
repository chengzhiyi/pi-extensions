/**
 * Build script for @chengzhiyi/pi-docs:
 * 1. Offline Vite bundle for the Tiptap collaborative docs iframe (dist/frame.html + dist/assets/*)
 * 2. Self-contained Node ESM bundle for the hosted v2 runtime (dist/runtime.js)
 * 3. Open-source license gate & dist/THIRD-PARTY-NOTICES.txt
 * 4. dist/resources.json SHA-256 inventory
 */
import { createHash } from 'node:crypto';
import { cp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import { build as viteBuild } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = join(root, 'dist');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const MIME_TYPES = {
  '.cjs': 'text/javascript',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const PERMISSIVE_LICENSE = /\b(MIT|Apache-2\.0|BSD-2-Clause|BSD-3-Clause|ISC|CC0-1\.0|Unlicense|0BSD|BlueOak-1\.0\.0)\b/i;
const BANNED_LICENSES = /\b(GPL|AGPL|PROPRIETARY|COMMERCIAL)\b/i;

function isAllowedLicense(spdx) {
  if (!spdx) return true;
  if (/\bOR\b/i.test(spdx)) {
    return spdx.split(/\bOR\b/i).some((part) => PERMISSIVE_LICENSE.test(part));
  }
  return !BANNED_LICENSES.test(spdx) || /LGPL/i.test(spdx);
}

await rm(dist, { recursive: true, force: true });

// 1. Build offline Tiptap iframe via Vite
const frameModules = new Set();
const collectModulesPlugin = {
  name: 'docs-collect-modules',
  generateBundle(_, bundle) {
    for (const chunk of Object.values(bundle)) {
      const ids = chunk.moduleIds ?? Object.keys(chunk.modules ?? {});
      for (const id of ids) frameModules.add(id);
    }
  },
};

await viteBuild({
  configFile: join(root, 'vite.config.mjs'),
  logLevel: 'warn',
  plugins: [collectModulesPlugin],
});

// 1b. Build lightweight headless controller iframe (host handshake only, no Tiptap/React bundle)
await esbuild({
  entryPoints: { controller: join(root, 'src/frame/controller.ts') },
  outdir: dist,
  bundle: true,
  splitting: false,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  logLevel: 'warning',
  legalComments: 'none',
});
await writeFile(
  join(dist, 'controller.html'),
  '<!doctype html><html><head><meta charset="utf-8"><title>pi-docs controller</title></head><body><script type="module" src="./controller.js"></script></body></html>\n',
);

// 2. Build self-contained Node ESM backend runtime via esbuild
const backend = await esbuild({
  entryPoints: { runtime: join(root, 'src/runtime/index.ts') },
  outdir: dist,
  bundle: true,
  splitting: false,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  conditions: ['node', 'import'],
  metafile: true,
  logLevel: 'warning',
  legalComments: 'none',
});

// 3. Collect all third-party packages and enforce permissive open-source license gate
async function findPackageRoot(filePath) {
  for (let dir = dirname(filePath); dirname(dir) !== dir; dir = dirname(dir)) {
    try {
      const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
      if (manifest.name && manifest.version) return { dir, manifest };
    } catch {
      // Keep walking up
    }
  }
  return null;
}

const allInputs = [
  ...frameModules,
  ...Object.keys(backend.metafile.inputs).map((p) => join(root, p)),
];

const bundledPackages = new Map();
for (const rawInput of allInputs) {
  const cleaned = rawInput.replace(/^\0+/, '').split('?')[0];
  if (!/[/\\]node_modules[/\\]/.test(cleaned)) continue;
  const resolved = await realpath(cleaned).catch(() => cleaned);
  const pkg = await findPackageRoot(resolved);
  if (!pkg) continue;
  const license = typeof pkg.manifest.license === 'string' ? pkg.manifest.license : '';
  if (!isAllowedLicense(license)) {
    throw new Error(`Disallowed license (${license}) in bundled package ${pkg.manifest.name}`);
  }
  const key = `${pkg.manifest.name}@${pkg.manifest.version}`;
  if (!bundledPackages.has(key)) bundledPackages.set(key, pkg);
}

let noticeText =
  'Third-party notices for @chengzhiyi/pi-docs\n\nGenerated at build time from all packages bundled into dist/.\n';
for (const [, { dir, manifest }] of [...bundledPackages].sort(([a], [b]) => a.localeCompare(b))) {
  noticeText += `\n--- ${manifest.name} ${manifest.version} (${manifest.license ?? 'see upstream'}) ---\n`;
  const files = (await readdir(dir))
    .filter((f) => /^(licen[cs]e|copying|notice)(\.|-|$)/i.test(f))
    .sort();
  for (const file of files) {
    noticeText += `${(await readFile(join(dir, file), 'utf8')).trim()}\n`;
  }
}

await writeFile(join(dist, 'THIRD-PARTY-NOTICES.txt'), noticeText);
await cp(join(root, 'src/assets/icon.svg'), join(dist, 'icon.svg'));
await cp(join(root, 'src/assets/artwork.svg'), join(dist, 'artwork.svg'));

// 4. Build controlled resources.json manifest
async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else out.push(full);
  }
  return out;
}

const resources = [];
for (const filePath of (await walk(dist)).sort()) {
  const rel = `./${relative(root, filePath).replaceAll('\\', '/')}`;
  const mime = MIME_TYPES[extname(filePath)];
  if (!mime) throw new Error(`Uncontrolled resource extension in dist/: ${rel}`);
  if (!/^\.\/dist\/(?:[\w.-]+\/)*[\w.-]+\.(?:js|cjs|css|html|json|woff2?|ttf|otf|txt|svg|png)$/.test(rel)) {
    throw new Error(`Uncontrolled resource path in dist/: ${rel}`);
  }
  const bytes = await readFile(filePath);
  resources.push({
    path: rel,
    bytes: bytes.length,
    sha256: sha256(bytes),
    mime,
  });
}

await writeFile(join(dist, 'resources.json'), `${JSON.stringify({ version: 1, files: resources }, null, 2)}\n`);

const totalBytes = resources.reduce((sum, item) => sum + item.bytes, 0);
const maxBytes = 64 * 1024 * 1024;
if (totalBytes >= maxBytes) {
  throw new Error(`dist/ size (${(totalBytes / 1048576).toFixed(2)} MiB) exceeds 64 MiB limit`);
}

console.log(
  JSON.stringify(
    {
      resources: resources.length,
      bundledPackages: bundledPackages.size,
      totalMiB: +(totalBytes / 1048576).toFixed(2),
      largest: [...resources]
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 6)
        .map((f) => `${f.path} ${(f.bytes / 1048576).toFixed(2)}MiB`),
    },
    null,
    2,
  ),
);
