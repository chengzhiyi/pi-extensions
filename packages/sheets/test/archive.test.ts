import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isHostedPluginManifest } from '@chengzhiyi/pi-web-protocol';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('package.json declares a valid hosted v2 manifest with .xlsx, .csv, and .pisheet workspace rules', async () => {
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@chengzhiyi/pi-sheets');
  assert.equal(isHostedPluginManifest(pkg.piWebapp), true, 'piWebapp manifest must pass protocol validation');
  assert.equal(pkg.piWebapp.apiVersion, 2);

  const extensions = pkg.piWebapp.workspace.files.map((f: { extension: string }) => f.extension);
  assert.deepEqual(extensions, ['.xlsx', '.csv', '.pisheet']);
  assert.equal(pkg.piWebapp.workspace.files[0].binary, true);
  assert.equal(pkg.dependencies, undefined, 'Hosted v2 plugin should bundle dependencies with no runtime npm deps');

  await stat(join(ROOT, 'LICENSE'));
  await stat(join(ROOT, 'NOTICE.txt'));
  await stat(join(ROOT, 'README.md'));
});

test('built dist/ resources manifest is integrity-verified, under 64 MiB, offline-only, and free of Univer Pro', async (t) => {
  const manifestPath = join(ROOT, 'dist/resources.json');
  const manifestStat = await stat(manifestPath).catch(() => null);
  if (!manifestStat) {
    t.skip('dist/ not built yet; run pnpm build to verify built artifacts');
    return;
  }

  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    version: number;
    files: Array<{ path: string; bytes: number; sha256: string; mime: string }>;
  };
  assert.equal(manifest.version, 1);
  assert.ok(manifest.files.length > 0 && manifest.files.length <= 4096);

  let totalBytes = 0;
  for (const item of manifest.files) {
    assert.match(
      item.path,
      /^\.\/dist\/(?:[\w.-]+\/)*[\w.-]+\.(?:js|cjs|css|html|json|woff2?|ttf|otf|wasm|txt|svg|png)$/,
    );
    const bytes = await readFile(join(ROOT, item.path));
    assert.equal(bytes.length, item.bytes, `Size mismatch for ${item.path}`);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), item.sha256, `Hash mismatch for ${item.path}`);
    totalBytes += bytes.length;
  }
  assert.ok(totalBytes < 64 * 1024 * 1024, `dist/ (${totalBytes} bytes) must stay well below 64 MiB`);

  const notices = await readFile(join(ROOT, 'dist/THIRD-PARTY-NOTICES.txt'), 'utf8');
  assert.match(notices, /@univerjs\/preset-sheets-core/);
  assert.match(notices, /exceljs/);
  assert.doesNotMatch(notices, /@univerjs-pro/i, 'Univer Pro packages must never be bundled');

  const frameHtml = await readFile(join(ROOT, 'dist/frame.html'), 'utf8');
  assert.doesNotMatch(frameHtml, /https?:\/\//i, 'frame.html must not load external CDN resources');
});
