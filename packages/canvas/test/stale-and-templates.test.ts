import assert from 'node:assert/strict';
import test from 'node:test';
import { createTemplateDocument } from '../src/contract/templates.ts';
import { normalizeCanvas, type CanvasDocument } from '../src/contract/types.ts';
import { reconcileCanvasAssetStates } from '../src/contract/stale.ts';
import type { WorkspaceAssetManifest } from '@chengzhiyi/pi-web-protocol';

const HASH_BEAT_V1 = '1'.repeat(64);
const HASH_BEAT_V2 = '2'.repeat(64);
const HASH_RIG_V1 = 'a'.repeat(64);
const HASH_RIG_V2 = 'b'.repeat(64);
const HASH_RENDER_V1 = 'f'.repeat(64);

function makeManifest(overrides?: { beat?: string; rig?: string; render?: string }): WorkspaceAssetManifest {
  return {
    schema: 'pi-assets/v1',
    workspaceId: 'ws-test',
    updatedAt: 1766400000000,
    assets: [
      {
        assetId: 'asset_beat',
        path: 'episodes/ep01/01-beat.md',
        title: '01-beat.md',
        category: 'document',
        mime: 'text/markdown',
        bytes: 120,
        sha256: overrides?.beat ?? HASH_BEAT_V1,
        origin: { kind: 'local', ownerNode: 'local', sourceUri: null },
        updatedAt: 1766400000000,
      },
      {
        assetId: 'asset_protagonist_rig',
        path: 'assets/characters/protagonist/rig.glb',
        title: 'Protagonist Rig',
        category: 'character',
        mime: 'model/gltf-binary',
        bytes: 1024,
        sha256: overrides?.rig ?? HASH_RIG_V1,
        origin: { kind: 'local', ownerNode: 'local', sourceUri: null },
        updatedAt: 1766400000000,
      },
      {
        assetId: 'asset_render',
        path: 'renders/ep01/scene-main.mp4',
        title: 'scene-main.mp4',
        category: 'video',
        mime: 'video/mp4',
        bytes: 4096,
        sha256: overrides?.render ?? HASH_RENDER_V1,
        origin: { kind: 'local', ownerNode: 'local', sourceUri: null },
        updatedAt: 1766400000000,
      },
    ],
    snapshots: [],
  };
}

test('generic workflow templates and v1/v2 backward-compatible normalization', () => {
  const generic = createTemplateDocument('generic-pipeline', 'My Generic Flow');
  assert.equal(generic['x-pi']?.version, 2);
  assert.equal(generic['x-pi']?.template, 'generic-pipeline');
  assert.ok(generic.nodes.some(n => n['x-pi']?.role === 'step'));

  const storyFlow = createTemplateDocument('story-excalidraw-3d-video', 'EP01 Pipeline');
  assert.equal(storyFlow['x-pi']?.version, 2);
  assert.equal(storyFlow['x-pi']?.template, 'story-excalidraw-3d-video');
  assert.equal(storyFlow['x-pi']?.assetManifestPath, 'assets/manifest.json');
  assert.ok(storyFlow.nodes.some(n => n['x-pi']?.pluginHint === '@chengzhiyi/pi-docs' && n['x-pi']?.runMode === 'agent'));
  assert.ok(storyFlow.nodes.some(n => n['x-pi']?.pluginHint === '@chengzhiyi/pi-excalidraw'));
  assert.ok(storyFlow.nodes.some(n => n['x-pi']?.pluginHint === '@chengzhiyi/pi-3d'));
  assert.ok(storyFlow.nodes.some(n => n['x-pi']?.pluginHint === '@chengzhiyi/pi-video' && n['x-pi']?.runMode === 'job'));

  // Legacy v1 storyboard canvas still normalizes without data loss
  const legacyV1 = createTemplateDocument('storyboard', 'Legacy SB');
  const roundtripped = normalizeCanvas(legacyV1);
  assert.equal(roundtripped.nodes.length, legacyV1.nodes.length);
  assert.equal(roundtripped.nodes.find(n => n.id === 'sb-shot-1')?.['x-pi']?.gate, 2);
});

test('reconcileCanvasAssetStates propagates stale to unlocked downstream, respects locked nodes and pinned asset-refs', () => {
  const baseDoc: CanvasDocument = normalizeCanvas({
    'x-pi': { version: 2, title: 'EP01', template: 'story-excalidraw-3d-video', assetManifestPath: 'assets/manifest.json' },
    nodes: [
      {
        id: 'node-script',
        type: 'file',
        file: 'episodes/ep01/01-beat.md',
        x: 0, y: 0, width: 300, height: 180,
        'x-pi': { role: 'step', pluginHint: '@chengzhiyi/pi-docs', runMode: 'agent', runState: 'idle', locked: false },
      },
      {
        id: 'node-rig-pinned',
        type: 'file',
        file: 'assets/characters/protagonist/rig.glb',
        x: 0, y: 240, width: 280, height: 180,
        'x-pi': { role: 'asset-ref', assetId: 'asset_protagonist_rig', pinMode: 'pinned', pinnedSha256: HASH_RIG_V1 },
      },
      {
        id: 'node-render-unlocked',
        type: 'file',
        file: 'renders/ep01/scene-main.mp4',
        x: 420, y: 0, width: 320, height: 220,
        'x-pi': { role: 'step', runMode: 'job', runState: 'idle', locked: false },
      },
      {
        id: 'node-render-locked',
        type: 'file',
        file: 'renders/ep01/scene-main.mp4',
        x: 420, y: 260, width: 320, height: 220,
        'x-pi': { role: 'step', runMode: 'job', runState: 'idle', locked: true },
      },
    ],
    edges: [
      { id: 'e1', fromNode: 'node-script', toNode: 'node-render-unlocked', 'x-pi': { semantic: 'flow' } },
      { id: 'e2', fromNode: 'node-rig-pinned', toNode: 'node-render-unlocked', 'x-pi': { semantic: 'reference' } },
      { id: 'e3', fromNode: 'node-script', toNode: 'node-render-locked', 'x-pi': { semantic: 'flow' } },
    ],
  });

  // 1. Baseline sync initializes observedSha256 & upstreamDigest cleanly (nothing stale yet)
  const initial = reconcileCanvasAssetStates(baseDoc, makeManifest());
  assert.deepEqual(initial.staleNodeIds, []);
  assert.deepEqual(initial.lockedSkippedIds, []);

  // 2. Updating rig.glb while node-rig-pinned is pinned to HASH_RIG_V1 does NOT mark downstream stale!
  const afterPinnedAssetChange = reconcileCanvasAssetStates(initial.document, makeManifest({ rig: HASH_RIG_V2 }));
  assert.deepEqual(afterPinnedAssetChange.staleNodeIds, []);
  assert.equal(afterPinnedAssetChange.document.nodes.find(n => n.id === 'node-render-unlocked')?.['x-pi']?.runState, 'idle');

  // 3. Switching node-rig-pinned to pinMode: 'latest' DOES mark unlocked downstream stale!
  const unpinnedDoc = normalizeCanvas(afterPinnedAssetChange.document);
  unpinnedDoc.nodes.find(n => n.id === 'node-rig-pinned')!['x-pi']!.pinMode = 'latest';
  const afterUnpin = reconcileCanvasAssetStates(unpinnedDoc, makeManifest({ rig: HASH_RIG_V2 }));
  assert.deepEqual(afterUnpin.staleNodeIds, ['node-render-unlocked']);
  assert.equal(afterUnpin.document.nodes.find(n => n.id === 'node-render-unlocked')?.['x-pi']?.runState, 'stale');

  // 4. Updating upstream script marks unlocked downstream stale, while locked node stays idle with badge flag!
  const afterScriptChange = reconcileCanvasAssetStates(initial.document, makeManifest({ beat: HASH_BEAT_V2 }));
  assert.deepEqual(afterScriptChange.staleNodeIds, ['node-render-unlocked']);
  assert.deepEqual(afterScriptChange.lockedSkippedIds, ['node-render-locked']);
  const lockedNode = afterScriptChange.document.nodes.find(n => n.id === 'node-render-locked');
  assert.equal(lockedNode?.['x-pi']?.runState, 'idle');
  assert.equal(lockedNode?.['x-pi']?.upstreamChangedWhileLocked, true);
});
