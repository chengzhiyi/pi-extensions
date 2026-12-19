// pi-video build: no bundler and no dependencies. Copies all server modules, frame client, and SVG assets
// into dist/ and writes the controlled resources.json the host verifies. OpenFilm itself is not shipped:
// the host installs and runs it.
import { readFile, writeFile, mkdir, rm, cp, readdir } from 'node:fs/promises';
import { join, extname, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = join(root, 'dist');
const mime = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml' };
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

const serverFiles = (await readdir(join(root, 'src/server'))).filter((f) => f.endsWith('.js')).sort();
const serverSet = new Set(serverFiles);
for (const f of serverFiles) await cp(join(root, 'src/server', f), join(dist, f));

const clientFiles = (await readdir(join(root, 'src/client')))
  .filter((f) => /\.(?:html|js|css)$/.test(f))
  .sort();
for (const f of clientFiles) {
  if (serverSet.has(f)) throw new Error(`Duplicate dist filename between src/server and src/client: ${f}`);
  await cp(join(root, 'src/client', f), join(dist, f));
}

for (const f of ['icon.svg', 'artwork.svg']) await cp(join(root, 'src/assets', f), join(dist, f));

const files = [];
for (const name of (await readdir(dist)).sort()) {
  const m = mime[extname(name)];
  if (!m) throw new Error(`Uncontrolled resource: ${name}`);
  const bytes = await readFile(join(dist, name));
  files.push({
    path: `./${relative(root, join(dist, name))}`,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    mime: m,
  });
}
await writeFile(join(dist, 'resources.json'), JSON.stringify({ version: 1, files }, null, 2) + '\n');
console.log(JSON.stringify({ resources: files.length, bytes: files.reduce((s, f) => s + f.bytes, 0) }));
