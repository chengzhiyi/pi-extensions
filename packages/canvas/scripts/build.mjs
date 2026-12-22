import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

await rm('dist', { recursive: true, force: true });
await mkdir('dist', { recursive: true });

// 1. Self-contained Node.js hosted v2 runtime (zero external runtime deps)
await build({
  entryPoints: ['src/runtime/index.ts'],
  outfile: 'dist/runtime.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
});

// 2. Self-contained browser iframe bundle (@xyflow/react + React, 100% offline)
await build({
  entryPoints: ['src/frame/main.tsx'],
  outfile: 'dist/frame.js',
  bundle: true,
  conditions: ['production'],
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  jsx: 'automatic',
  minify: true,
  define: {
    'process.env.NODE_ENV': '"production"',
  },
});

await cp('src/assets/icon.svg', 'dist/icon.svg');
await cp('src/assets/artwork.svg', 'dist/artwork.svg');

await writeFile(
  'dist/frame.html',
  '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Canvas</title><link rel="stylesheet" href="./frame.css"></head><body><div id="root"></div><script type="module" src="./frame.js"></script></body></html>\n',
);

// 3. Lightweight headless controller iframe (host handshake only, no ReactFlow/React bundle)
await build({
  entryPoints: ['src/frame/controller.ts'],
  outfile: 'dist/controller.js',
  bundle: true,
  conditions: ['production'],
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  minify: true,
});
await writeFile(
  'dist/controller.html',
  '<!doctype html><html><head><meta charset="utf-8"><title>Canvas controller</title></head><body><script type="module" src="./controller.js"></script></body></html>\n',
);

const MIME = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
  '.png': 'image/png',
};

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else out.push(full);
  }
  return out;
}

const files = [];
for (const filePath of (await walk('dist')).sort()) {
  const mime = MIME[extname(filePath)];
  if (!mime) throw new Error(`Uncontrolled resource in dist/: ${filePath}`);
  const bytes = await readFile(filePath);
  files.push({
    path: `./${filePath.replace(/\\/g, '/')}`,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    mime,
  });
}

await writeFile('dist/resources.json', `${JSON.stringify({ version: 1, files }, null, 2)}\n`);
const totalKb = (files.reduce((acc, f) => acc + f.bytes, 0) / 1024).toFixed(1);
console.log(`Built @chengzhiyi/pi-canvas (${files.length} controlled resources, ${totalKb} KiB total)`);
