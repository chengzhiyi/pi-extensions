import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { isHostedPluginManifest, type HostedBroker, type HostedInvocation } from '@chengzhiyi/pi-web-protocol';
import { createRuntime } from '../src/runtime/index.ts';

function createMockBroker(options: {
  workspaceList?: (input: Record<string, unknown>) => Promise<{ entries: unknown[]; truncated: boolean }> | { entries: unknown[]; truncated: boolean };
} = {}) {
  const states = new Map<string, { revision: number; schema: number; value: unknown }>();
  const files = new Map<string, { text?: string; base64?: string; hash: string }>();

  const broker: HostedBroker = {
    call: (async (method: string, raw: unknown) => {
      const input = (raw ?? {}) as Record<string, unknown>;
      if (method === 'state.read') {
        return states.get(String(input.key)) ?? null;
      }
      if (method === 'state.compareAndSwap') {
        const key = String(input.key);
        const cur = states.get(key);
        if ((cur?.revision ?? 0) !== input.expectedRevision) {
          throw new Error('revision_conflict');
        }
        const next = { revision: (input.expectedRevision as number) + 1, schema: input.schema as number, value: input.value };
        states.set(key, next);
        return next;
      }
      if (method === 'workspace.read') {
        const item = files.get(String(input.path));
        if (!item) return null;
        return item.base64 !== undefined
          ? { base64: item.base64, bytes: Buffer.from(item.base64, 'base64').length, hash: item.hash }
          : { text: item.text ?? '', hash: item.hash };
      }
      if (method === 'workspace.commit') {
        const path = String(input.path);
        const existing = files.get(path);
        if ((existing?.hash ?? null) !== (input.expectedHash ?? null)) {
          throw new Error('file_conflict');
        }
        const buf =
          typeof input.base64 === 'string'
            ? Buffer.from(input.base64, 'base64')
            : Buffer.from(String(input.text ?? ''), 'utf8');
        const hash = createHash('sha256').update(buf).digest('hex');
        files.set(path, {
          ...(typeof input.base64 === 'string' ? { base64: input.base64 } : { text: String(input.text ?? '') }),
          hash,
        });
        return { hash };
      }
      if (method === 'workspace.list') {
        if (options.workspaceList) return await options.workspaceList(input);
        throw Object.assign(new Error('method_denied: workspace.list unsupported'), {
          code: 'method_denied',
          status: 403,
        });
      }
      throw new Error(`Unexpected broker method: ${method}`);
    }) as HostedBroker['call'],
  };

  return { broker, states, files };
}

function makeReq(kind: 'tool' | 'action', action: string, input: Record<string, unknown>): HostedInvocation {
  return {
    requestId: `req-${Math.random().toString(36).slice(2)}`,
    generation: 1,
    kind,
    action,
    input,
    scope: { workspaceId: 'ws-1', sessionId: 'sess-1', cwd: '/tmp/ws' },
  };
}

test('Hosted runtime full flow: create -> lock -> agent patch conflict -> save .canvas -> chunked asset upload', async () => {
  const { broker, files } = createMockBroker();
  const runtime = await createRuntime({ pluginId: '@chengzhiyi/pi-canvas', version: '0.1.0', generation: 1, broker });

  const desc = await runtime.describe();
  assert.equal(desc.tools.length, 6);

  // 1. Agent creates a storyboard canvas
  const created = (await runtime.invoke(
    makeReq('tool', 'create', { title: 'Storyboard Demo', template: 'storyboard' }),
  )) as { canvasId: string; panel: string };
  assert.ok(created.panel.startsWith('canvas:'));

  // 2. Agent reads target shot with upstream dependencies
  const readRes = (await runtime.invoke(
    makeReq('tool', 'read', { canvasId: created.canvasId, nodeId: 'sb-shot-1', includeUpstream: true }),
  )) as { upstream: Array<{ nodeId: string; locked: boolean }> };
  assert.equal(readRes.upstream.length, 2);
  assert.ok(readRes.upstream.every((u) => u.locked));

  // 3. Agent attempts to patch a locked node -> preserved with proposal
  const patched = (await runtime.invoke(
    makeReq('tool', 'patch', {
      canvasId: created.canvasId,
      note: 'Try editing locked character',
      upsertNodes: [{ id: 'sb-character', type: 'text', text: 'Overwritten!' }],
    }),
  )) as { conflictedLockedNodes: string[] };
  assert.deepEqual(patched.conflictedLockedNodes, ['sb-character']);

  // 4. Save to workspace .canvas and verify valid JSON Canvas file
  const saved = (await runtime.invoke(
    makeReq('tool', 'save', { canvasId: created.canvasId, path: 'canvases/storyboard-demo.canvas' }),
  )) as { path: string; hash: string };
  assert.equal(saved.path, 'canvases/storyboard-demo.canvas');
  assert.ok(files.has('canvases/storyboard-demo.canvas'));

  // 5. Chunked upload for binary image asset import
  const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]).toString('base64');
  const payload = JSON.stringify({ fileName: 'hero.png', path: 'canvases/hero.png', base64: fakePng });
  const mid = Math.floor(payload.length / 2);
  await runtime.invoke(makeReq('action', 'upload', { id: 'up-1', index: 0, total: 2, data: payload.slice(0, mid) }));
  await runtime.invoke(makeReq('action', 'upload', { id: 'up-1', index: 1, total: 2, data: payload.slice(mid) }));
  const imported = (await runtime.invoke(makeReq('action', 'import_asset', { $upload: 'up-1' }))) as {
    path: string;
    mediaKind: string;
  };
  assert.equal(imported.path, 'canvases/hero.png');
  assert.equal(imported.mediaKind, 'image');

  const readAsset = (await runtime.invoke(makeReq('action', 'read_asset', { path: 'canvases/hero.png' }))) as {
    base64: string;
    mime: string;
  };
  assert.equal(readAsset.mime, 'image/png');
  assert.equal(readAsset.base64, fakePng);

  await runtime.dispose?.();
});

test('package.json piWebapp manifest passes isHostedPluginManifest and default empty canvas is neutral blank', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(isHostedPluginManifest(pkg.piWebapp), true);
  assert.equal('piWebappCatalog' in pkg, false);
  assert.ok(pkg.piWebapp.capabilities.includes('browser.media'));
  assert.equal(pkg.piWebapp.browser.media, true);
  const exts = pkg.piWebapp.workspace.files.map((f: { extension: string }) => f.extension);
  assert.ok(exts.includes('.pi3d'));
  assert.ok(exts.includes('.json'));

  const { broker } = createMockBroker();
  const runtime = await createRuntime({ pluginId: '@chengzhiyi/pi-canvas', version: '0.1.0', generation: 1, broker });

  const initial = (await runtime.invoke(makeReq('action', 'get', {}))) as {
    canvas: { id: string; title: string; nodeCount: number; document: { 'x-pi'?: { template?: string } } };
  };
  assert.equal(initial.canvas.title, 'Untitled Canvas');
  assert.equal(initial.canvas.nodeCount, 0);
  assert.equal(initial.canvas.document['x-pi']?.template, 'blank');

  // canvas:<id> panelAlias prefix resolves cleanly without error
  const aliased = (await runtime.invoke(
    makeReq('action', 'get', { canvasId: `canvas:${initial.canvas.id}` }),
  )) as { canvas: { id: string } };
  assert.equal(aliased.canvas.id, initial.canvas.id);

  // Rename action works with aliased canvasId
  const renamed = (await runtime.invoke(
    makeReq('action', 'rename', { canvasId: `canvas:${initial.canvas.id}`, title: 'Renamed Studio' }),
  )) as { canvas: { title: string } };
  assert.equal(renamed.canvas.title, 'Renamed Studio');

  // Graceful method_denied fallback on list_workspace_files
  const unsupported = (await runtime.invoke(makeReq('action', 'list_workspace_files', {}))) as {
    supported: boolean;
    entries: unknown[];
    truncated: boolean;
  };
  assert.deepEqual(unsupported, { supported: false, entries: [], truncated: false });

  await runtime.dispose?.();
});

test('list_workspace_files returns filtered .canvas files when workspace.list is supported', async () => {
  const { broker } = createMockBroker({
    workspaceList: () => ({
      entries: [
        { path: 'canvases/board.canvas', name: 'board.canvas', kind: 'file', bytes: 512 },
        { path: 'canvases/notes.md', name: 'notes.md', kind: 'file', bytes: 100 },
        { path: '.env', name: '.env', kind: 'file', bytes: 20 },
      ],
      truncated: false,
    }),
  });
  const runtime = await createRuntime({ pluginId: '@chengzhiyi/pi-canvas', version: '0.1.0', generation: 1, broker });
  const res = (await runtime.invoke(makeReq('action', 'list_workspace_files', { maxDepth: 4, maxEntries: 500 }))) as {
    supported: boolean;
    entries: Array<{ path: string }>;
    truncated: boolean;
  };
  assert.equal(res.supported, true);
  assert.equal(res.truncated, false);
  assert.deepEqual(
    res.entries.map((e) => e.path),
    ['canvases/board.canvas'],
  );
  await runtime.dispose?.();
});

test('runtime reads .pi3d/.json assets and evaluates production_impact against workspace production.json', async () => {
  const { broker, files } = createMockBroker();
  const sceneJson = JSON.stringify({ schema: 1, title: 'Opening Stage', objects: [] });
  const manifestJson = JSON.stringify({
    schema: 'pi-production/v1',
    scenes: [{ sceneId: 'scene-1', title: 'Opening', scene3dPath: 'scenes/opening.pi3d', cameraIds: ['cam-1'] }],
    shots: [{ shotId: 'shot-01', sceneId: 'scene-1', canvasNodeId: 'n-shot-1', cameraId: 'cam-1', startSec: 0, endSec: 4, lineIds: ['L01'], lockedByHuman: false, revision: 1 }],
    lines: [{ lineId: 'L01', characterId: 'char-1', shotId: 'shot-01', text: 'Opening narration', audioId: 'aud-1', lockedByHuman: false }],
    audio: [{ audioId: 'aud-1', lineId: 'L01', path: 'audio/L01.mp3', sha256: 'abc', durationSec: 3.5 }],
  });
  files.set('scenes/opening.pi3d', { text: sceneJson, hash: createHash('sha256').update(sceneJson).digest('hex') });
  files.set('production.json', { text: manifestJson, hash: createHash('sha256').update(manifestJson).digest('hex') });

  const runtime = await createRuntime({ pluginId: '@chengzhiyi/pi-canvas', version: '0.1.0', generation: 1, broker });

  const sceneAsset = (await runtime.invoke(makeReq('action', 'read_asset', { path: 'scenes/opening.pi3d' }))) as {
    path: string;
    mime: string;
    text: string;
  };
  assert.equal(sceneAsset.path, 'scenes/opening.pi3d');
  assert.equal(sceneAsset.mime, 'application/json');
  assert.match(sceneAsset.text, /Opening Stage/);

  const created = (await runtime.invoke(
    makeReq('tool', 'create', {
      title: 'Linked Studio',
      nodes: [
        { id: 'n-script', type: 'text', text: '[line:L01] Revised hook', 'x-pi': { role: 'script', lineIds: ['L01'] } },
        { id: 'n-shot-1', type: 'file', file: 'scenes/opening.pi3d', 'x-pi': { role: 'shot', shotId: 'shot-01', sceneId: 'scene-1', scene3dPath: 'scenes/opening.pi3d', lineIds: ['L01'] } },
      ],
    }),
  )) as { canvasId: string };

  const impactRes = (await runtime.invoke(
    makeReq('action', 'production_impact', { canvasId: created.canvasId, changedNodeIds: ['n-script'] }),
  )) as { manifestLoaded: boolean; impact: { affectedLineIds: string[]; affectedAudioIds: string[]; affectedShotIds: string[]; affectedSceneIds: string[] } };
  assert.equal(impactRes.manifestLoaded, true);
  assert.deepEqual(impactRes.impact.affectedLineIds, ['L01']);
  assert.deepEqual(impactRes.impact.affectedAudioIds, ['aud-1']);
  assert.deepEqual(impactRes.impact.affectedShotIds, ['shot-01']);
  assert.deepEqual(impactRes.impact.affectedSceneIds, ['scene-1']);

  await runtime.dispose?.();
});
