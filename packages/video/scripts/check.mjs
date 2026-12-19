// Zero-dependency syntax and manifest check for @chengzhiyi/pi-video.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

async function listJs(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && /\.(?:m?js)$/.test(e.name))
    .map((e) => join(dir, e.name))
    .sort();
}

const filesToCheck = [
  ...(await listJs(join(root, 'src/server'))),
  ...(await listJs(join(root, 'src/client'))),
  ...(await listJs(join(root, 'scripts'))),
  ...(await listJs(join(root, 'test'))),
];

for (const file of filesToCheck) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}

const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
assert.equal(manifest.dependencies, undefined, '@chengzhiyi/pi-video must keep zero runtime dependencies');
assert.equal(manifest.piWebapp?.apiVersion, 2, 'piWebapp.apiVersion must be 2');

const motionClientSource = await readFile(join(root, 'src/client/motion-components.js'), 'utf8');
assert.doesNotMatch(motionClientSource, /https?:\/\//i, 'motion-components.js must not reference remote URLs');
assert.doesNotMatch(motionClientSource, /\beval\s*\(|\bnew\s+Function\b/, 'motion-components.js must not use eval or new Function');
assert.doesNotMatch(motionClientSource, /from\s+['"]node:/, 'motion-components.js must remain browser-compatible without node: imports');

const runtime = await import(new URL('../src/server/runtime.js', import.meta.url));
assert.equal(typeof runtime.createRuntime, 'function');
assert(Array.isArray(runtime.TOOLS) && runtime.TOOLS.length >= 10);
for (const tool of runtime.TOOLS) {
  assert.equal(tool.parameters.type, 'object', `tool ${tool.name} parameters must be object`);
  assert.equal(tool.parameters.additionalProperties, false, `tool ${tool.name} must forbid additionalProperties`);
  assert.doesNotMatch(JSON.stringify(tool.parameters), /\$ref/, `tool ${tool.name} schema must be flat`);
}

console.log(JSON.stringify({ checkedFiles: filesToCheck.length, tools: runtime.TOOLS.length }));
