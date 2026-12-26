import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { readWorkspace } from './workspace.mjs';

const execFileAsync = promisify(execFile);

export function validatePackedPackage(tarball, expected, versions) {
  const files = execFileSync('tar', ['-tf', tarball], { encoding: 'utf8' }).trim().split('\n');
  assert.equal(new Set(files).size, files.length, 'Duplicate tar members');
  // Reject symlinks, hardlinks, absolute paths, and directory traversal BEFORE extracting anything.
  const listing = execFileSync('tar', ['-tvf', tarball], { encoding: 'utf8' }).trim().split('\n');
  assert(listing.every(line => /^[d-]/.test(line)), 'Links and special archive members are forbidden');
  assert(
    files.every(file => !file.startsWith('/') && !file.split('/').some(part => part === '..')),
    'Unsafe archive path',
  );

  const extractDir = mkdtempSync(join(tmpdir(), 'pi-pack-validate-'));
  try {
    execFileSync('tar', ['-xzf', tarball, '-C', extractDir]);
    const manifest = JSON.parse(readFileSync(join(extractDir, 'package/package.json'), 'utf8'));
    const allowed = new Set(['package/package.json', 'package/README.md', 'package/LICENSE', 'package/NOTICE.txt']);
    if (manifest.piWebapp?.apiVersion === 2) {
      const resourcePath = manifest.piWebapp.resourcesManifest;
      assert(/^\.\/dist\/[\w.-]+\.json$/.test(resourcePath), 'Invalid resources manifest');
      const resourceFile = `package/${resourcePath.slice(2)}`;
      allowed.add(resourceFile);
      const resources = JSON.parse(readFileSync(join(extractDir, resourceFile), 'utf8'));
      assert.equal(resources.version, 1);
      assert(Array.isArray(resources.files) && resources.files.length <= 4096);
      for (const item of resources.files) {
        // Same types the host validates for hosted plugins (web assets + host-executed .py bridge scripts).
        assert(
          /^\.\/dist\/(?:[\w.-]+\/)*[\w.-]+\.(?:js|cjs|css|html|json|woff2?|ttf|otf|wasm|txt|svg|png|py)$/.test(item.path) &&
            !item.path.split('/').slice(1).some(p => p === '.' || p === '..'),
          'Uncontrolled resource',
        );
        const path = `package/${item.path.slice(2)}`;
        assert(!allowed.has(path), 'Duplicate resource');
        allowed.add(path);
        const bytes = readFileSync(join(extractDir, path));
        assert.equal(bytes.length, item.bytes, `Resource size mismatch: ${path}`);
        assert.equal(createHash('sha256').update(bytes).digest('hex'), item.sha256, `Resource hash mismatch: ${path}`);
      }
      assert(
        files.filter(path => path.endsWith('/')).every(path => [...allowed].some(file => file.startsWith(path))),
        'Uncontrolled archive directory',
      );
    }
    assert(
      files.every(
        file =>
          file.endsWith('/') ||
          allowed.has(file) ||
          (manifest.piWebapp?.apiVersion !== 2 && /^package\/dist\/[^/]+\.(js|css|d\.ts)$/.test(file)),
      ),
      `Unexpected files in ${expected.name}`,
    );
    assert.equal(manifest.name, expected.name);
    assert.equal(manifest.version, expected.version);
    assert(files.includes('package/LICENSE'), `Missing license in ${expected.name}`);
    const entrypoints = [
      manifest.main,
      manifest.types,
      ...(manifest.pi?.extensions ?? []),
      manifest.piWebapp?.client,
      manifest.piWebapp?.style,
      manifest.piWebapp?.backend?.entry,
      manifest.piWebapp?.frontend?.document,
      manifest.piWebapp?.frontend?.controller,
      manifest.piWebapp?.display?.icon,
      manifest.piWebapp?.display?.artwork,
      manifest.piWebapp?.resourcesManifest,
    ].filter(Boolean);
    for (const entry of entrypoints) assert(files.includes(`package/${entry.replace(/^\.\//, '')}`), `Missing entrypoint ${entry}`);
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']) {
      for (const [name, version] of Object.entries(manifest[field] ?? {})) {
        assert(!/^(workspace:|file:|link:)/.test(version), `Local dependency ${name} in ${expected.name}`);
        if (versions.has(name)) assert.equal(version, versions.get(name), `Incorrect workspace version for ${name}`);
      }
    }
    return manifest;
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }
}

export async function packWorkspace(root, destination) {
  const packages = await readWorkspace(root);
  const versions = new Map(packages.map(pkg => [pkg.manifest.name, pkg.manifest.version]));
  const results = new Array(packages.length);
  const concurrency = Math.min(4, Math.max(1, packages.length));
  let cursor = 0;

  async function worker() {
    while (cursor < packages.length) {
      const idx = cursor++;
      const pkg = packages[idx];
      const stageDir = await mkdtemp(join(destination, '.pack-'));
      try {
        await execFileAsync('pnpm', ['pack', '--pack-destination', stageDir], {
          cwd: join(root, pkg.dir),
          maxBuffer: 16 * 1024 * 1024,
        });
        const added = (await readdir(stageDir)).filter(file => file.endsWith('.tgz'));
        assert.equal(added.length, 1, `Expected one tarball for ${pkg.manifest.name}`);
        const finalPath = join(destination, added[0]);
        await rename(join(stageDir, added[0]), finalPath);
        validatePackedPackage(finalPath, pkg.manifest, versions);
        results[idx] = { name: pkg.manifest.name, path: finalPath };
      } finally {
        await rm(stageDir, { recursive: true, force: true });
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

/** Install the exact archives outside the checkout, including Pi's external peers. */
export async function verifyInstallation(root, tarballs) {
  const directory = await mkdtemp(join(tmpdir(), 'pi-package-install-'));
  try {
    await writeFile(join(directory, 'package.json'), '{"private":true,"type":"module"}\n');
    const plugin = JSON.parse(await readFile(join(root, 'packages/plan-mode/package.json'), 'utf8'));
    const workspace = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    const dependencies = ['@earendil-works/pi-coding-agent', 'typebox', 'react'].map(name => `${name}@${plugin.devDependencies[name]}`);
    dependencies.push(`jsdom@${workspace.devDependencies.jsdom}`);
    execFileSync('npm', ['install', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund', ...tarballs.map(item => item.path), ...dependencies], { cwd: directory, stdio: 'pipe', timeout: 180000 });
    const smoke = `import assert from 'node:assert/strict';
      import React from 'react';
      import { JSDOM } from 'jsdom';
      import { isPiWebManifest } from '@chengzhiyi/pi-web-protocol';
      import extension from './node_modules/@chengzhiyi/pi-plan-mode/dist/extension.js';
      import { readFile } from 'node:fs/promises';
      const manifest = JSON.parse(await readFile('./node_modules/@chengzhiyi/pi-plan-mode/package.json', 'utf8'));
      assert(isPiWebManifest(manifest.piWebapp));
      assert.equal(typeof extension, 'function');
      const dom = new JSDOM('<!doctype html><html><body></body></html>');
      globalThis.document = dom.window.document;
      globalThis.window = dom.window;
      globalThis.__PI_WEBAPP_REACT__ = React;
      const { default: client } = await import('./node_modules/@chengzhiyi/pi-plan-mode/dist/client.js');
      assert.equal(client.id, manifest.name);
      assert.equal(client.apiVersion, 1);
      assert.equal(typeof client.activate, 'function');
      dom.window.close();
      console.log('Standalone package installation and both plugin entrypoints passed');`;
    await writeFile(join(directory, 'smoke.mjs'), smoke);
    execFileSync(process.execPath, ['smoke.mjs'], { cwd: directory, stdio: 'inherit', timeout: 30000 });
    if (tarballs.some(item => item.name === '@chengzhiyi/pi-excalidraw')) {
      await writeFile(join(directory, 'hosted-smoke.mjs'), `import assert from 'node:assert/strict';
        import { readFile } from 'node:fs/promises';
        import { createRuntime } from '@chengzhiyi/pi-excalidraw';
        const manifest = JSON.parse(await readFile('./node_modules/@chengzhiyi/pi-excalidraw/package.json', 'utf8'));
        assert.equal(manifest.piWebapp.apiVersion, 2);
        let state = null;
        const runtime = await createRuntime({pluginId: 'excalidraw', version: manifest.version, generation: 1,
          broker: {async call(method, input) {
            if (method === 'state.read') return structuredClone(state);
            if (method === 'legacy.read') return null;
            if (method === 'state.compareAndSwap') {
              assert.equal(input.expectedRevision, state?.revision ?? 0);
              return state = {revision: input.expectedRevision + 1, schema: input.schema, value: structuredClone(input.value)};
            }
            throw new Error('Unexpected broker call: ' + method);
          }}});
        assert.equal((await runtime.health()).ok, true);
        assert.equal((await runtime.describe()).tools.length, 6);
        const request = {requestId: 'archive-smoke', generation: 1, kind: 'action',
          scope: {cwd: process.cwd(), workspaceId: 'archive', sessionId: 'archive'}, action: 'new', input: {}};
        const draft = await runtime.invoke(request);
        assert.equal(state.revision, 1);
        assert.equal((await runtime.invoke({...request, action: 'get', input: {id: draft.id}})).id, draft.id);
        await assert.rejects(runtime.invoke({...request, generation: 0}), /Stale/);
        await runtime.dispose();
        assert.equal((await runtime.health()).ok, false);
        await assert.rejects(runtime.invoke(request), /disposed/);
        console.log('Installed hosted v2 archive runtime, state CAS and lifecycle passed');`);
      execFileSync(process.execPath, ['hosted-smoke.mjs'], { cwd: directory, stdio: 'inherit', timeout: 30000 });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = process.cwd();
  const destination = await mkdtemp(join(tmpdir(), 'pi-package-pack-'));
  try {
    const tarballs = await packWorkspace(root, destination);
    await verifyInstallation(root, tarballs);
  } finally {
    await rm(destination, { recursive: true, force: true });
  }
}
