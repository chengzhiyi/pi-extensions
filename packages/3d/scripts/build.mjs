import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

await rm('dist', { recursive: true, force: true });
await mkdir('dist', { recursive: true });

// 1. Self-contained Node.js hosted v2 runtime (zero runtime npm deps)
await build({
  entryPoints: ['src/runtime/index.ts'],
  outfile: 'dist/runtime.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
});

// 2. Self-contained browser iframe bundle (Three.js + React + WebCodecs muxers, 100% offline)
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

// 3. Standalone offline deterministic Stage3DEngine ESM bundle (for OpenFilm `window.film` & headless renderers)
await build({
  entryPoints: ['src/frame/engine-entry.ts'],
  outfile: 'dist/stage-engine.js',
  bundle: true,
  conditions: ['production'],
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  minify: true,
});

await cp('src/assets/icon.svg', 'dist/icon.svg');
await cp('src/assets/artwork.svg', 'dist/artwork.svg');
await cp('src/assets/presets', 'dist/presets', { recursive: true });
await cp('src/render/blender-bridge.py', 'dist/blender-bridge.py');
await cp('src/render/blender-forge.py', 'dist/blender-forge.py');

await writeFile(
  'dist/frame.html',
  '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>3D Stage</title><link rel="stylesheet" href="./frame.css"></head><body><div id="root"></div><script type="module" src="./frame.js"></script></body></html>\n',
);

// 4. Lightweight headless controller iframe (host handshake only, no Three.js/React bundle)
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
  '<!doctype html><html><head><meta charset="utf-8"><title>3D Stage controller</title></head><body><script type="module" src="./controller.js"></script></body></html>\n',
);

const MIME = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
  '.png': 'image/png',
  '.py': 'text/x-python',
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
console.log(`Built @chengzhiyi/pi-3d (${files.length} controlled resources, ${totalKb} KiB total)`);
