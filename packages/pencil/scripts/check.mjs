// Syntax and manifest check for @chengzhiyi/pi-pencil.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

async function walkJs(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walkJs(full)));
    else if (/\.(?:m?js)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

const filesToCheck = [
  ...(await walkJs(join(root, 'src'))),
  ...(await walkJs(join(root, 'scripts'))),
  ...(await walkJs(join(root, 'test'))),
];

for (const file of filesToCheck) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}

const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
assert.equal(manifest.piWebapp?.apiVersion, 2, 'piWebapp.apiVersion must be 2');
assert.equal(manifest.piWebapp?.backend?.entry, './dist/runtime.js', 'backend entry must be ./dist/runtime.js');

const toolsMod = await import(new URL('../src/contract/tools.js', import.meta.url));
const tools = typeof toolsMod.pencilTools === 'function' ? toolsMod.pencilTools() : toolsMod.TOOLS;
assert.ok(Array.isArray(tools) && tools.length > 0, 'pencilTools() must return a non-empty array');

console.log(JSON.stringify({ checkedFiles: filesToCheck.length, tools: tools.length }));
