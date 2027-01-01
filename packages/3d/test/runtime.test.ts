import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { HostedBroker } from '@chengzhiyi/pi-web-protocol';
import { setCameraLock, setObjectLock } from '../src/contract/merge.ts';
import type { Scene3DRecord } from '../src/contract/types.ts';
import { createRuntime } from '../src/runtime/index.ts';

function createFakeBroker(options: { supportList?: boolean } = {}) {
  let state: { revision: number; schema: number; value: unknown } | null = null;
  const files = new Map<string, { text?: string; base64?: string; hash: string }>();

  const broker: HostedBroker = {
    async call(method: string, rawInput: unknown): Promise<any> {
      const input = (rawInput ?? {}) as Record<string, any>;
      if (method === 'state.read') return state ? structuredClone(state) : null;
      if (method === 'state.compareAndSwap') {
        assert.equal(input.expectedRevision, state?.revision ?? 0);
        state = {
          revision: input.expectedRevision + 1,
          schema: input.schema,
          value: structuredClone(input.value),
        };
        return structuredClone(state);
      }
      if (method === 'workspace.read') {
        const entry = files.get(input.path);
        if (!entry) return null;
        return entry.base64 !== undefined
          ? { base64: entry.base64, bytes: Buffer.from(entry.base64, 'base64').length, hash: entry.hash }
          : { text: entry.text, hash: entry.hash };
      }
      if (method === 'workspace.commit') {
        const existing = files.get(input.path);
        if ((existing?.hash ?? null) !== input.expectedHash) {
          throw new Error('file_conflict');
        }
        const buf = input.base64 !== undefined ? Buffer.from(input.base64, 'base64') : Buffer.from(input.text, 'utf8');
        const hash = createHash('sha256').update(buf).digest('hex');
        files.set(
          input.path,
          input.base64 !== undefined ? { base64: input.base64, hash } : { text: input.text, hash },
        );
        return { hash };
      }
      if (method === 'workspace.list') {
        if (options.supportList === false) {
          const err = new Error('method_denied: workspace.list');
          (err as Error & { code?: string }).code = 'method_denied';
          throw err;
        }
        return {
          entries: [...files.entries()].map(([path, v]) => ({
            path,
            size: v.base64 !== undefined ? Buffer.from(v.base64, 'base64').length : Buffer.byteLength(v.text ?? '', 'utf8'),
          })),
        };
      }
      throw new Error(`Unexpected broker call: ${method}`);
    },
  };
  return { broker, files, getState: () => state };
}

const SCOPE = { cwd: '/tmp/workspace', workspaceId: 'ws-1', sessionId: 'sess-1' };

test('hosted v2 runtime end-to-end: create, human lock, conflict-safe patch, chunked video export & pi-video handoff', async () => {
  const { broker, files } = createFakeBroker();
  const runtime = await createRuntime({ pluginId: '@chengzhiyi/pi-3d', version: '0.1.0', generation: 1, broker });

  assert.equal((await runtime.health() as { ok: boolean }).ok, true);
  const { tools } = await runtime.describe();
  assert.equal(tools.length, 12);
  assert.deepEqual(
    tools.map((t) => t.name),
    [
      'scene3d_guide',
      'scene3d_read',
      'scene3d_create',
      'scene3d_patch',
      'scene3d_save',
      'scene3d_video_handoff',
      'scene3d_inspect_world',
      'scene3d_look',
      'scene3d_bundle',
      'scene3d_render',
      'scene3d_material_pack',
      'scene3d_character_forge',
    ],
  );

  // 1. Agent creates a 3D stage and saves `.pi3d`
  const created = (await runtime.invoke({
    requestId: 'r1',
    generation: 1,
    scope: SCOPE,
    kind: 'tool',
    action: 'create',
    input: { title: 'Launch Stage', preset: 'hero-stage', workspacePath: 'scenes/launch.pi3d' },
  })) as { details: { sceneId: string; workspacePath: string } };

  const sceneId = created.details.sceneId;
  assert.equal(created.details.workspacePath, 'scenes/launch.pi3d');
  assert.ok(files.has('scenes/launch.pi3d'));

  // 2. Human locks camera and moves+locks hero-sculpture via UI `sync`
  const rec = (await runtime.invoke({
    requestId: 'r2',
    generation: 1,
    scope: SCOPE,
    kind: 'action',
    action: 'get',
    input: { sceneId },
  })) as Scene3DRecord;

  let humanScene = setCameraLock(rec.scene, true);
  humanScene = setObjectLock(humanScene, 'hero-sculpture', true);
  humanScene.camera.position = [3.3, 2.2, 4.4];
  humanScene.objects = humanScene.objects.map((o) =>
    o.id === 'hero-sculpture' ? { ...o, position: [1.5, 2.5, 0.5] } : o,
  );

  const synced = (await runtime.invoke({
    requestId: 'r3',
    generation: 1,
    scope: SCOPE,
    kind: 'action',
    action: 'sync',
    input: { sceneId, expectedRevision: rec.revision, scene: humanScene },
  })) as Scene3DRecord;
  assert.equal(synced.scene.humanEdits.cameraLocked, true);

  // 3. Agent patches camera + locked object + adds a new ring — locked edits MUST stay untouched
  const patched = (await runtime.invoke({
    requestId: 'r4',
    generation: 1,
    scope: SCOPE,
    kind: 'tool',
    action: 'patch',
    input: {
      sceneId,
      note: 'Add floating accent & try new camera',
      updateCamera: { position: [9, 9, 9] },
      upsertObjects: [
        { id: 'hero-sculpture', position: [-5, 0, 0] },
        { id: 'extra-orb', type: 'sphere', position: [-2, 2, 0] },
      ],
    },
  })) as { details: { hasPendingCandidate: boolean; protectedConflicts: unknown[] } };

  assert.equal(patched.details.hasPendingCandidate, true);
  assert.equal(patched.details.protectedConflicts.length, 2);

  const afterPatch = (await runtime.invoke({
    requestId: 'r5',
    generation: 1,
    scope: SCOPE,
    kind: 'action',
    action: 'get',
    input: { sceneId },
  })) as Scene3DRecord;

  assert.deepEqual(afterPatch.scene.camera.position, [3.3, 2.2, 4.4]);
  assert.deepEqual(afterPatch.scene.objects.find((o) => o.id === 'hero-sculpture')!.position, [1.5, 2.5, 0.5]);
  assert.ok(afterPatch.scene.objects.some((o) => o.id === 'extra-orb'));
  assert.ok(afterPatch.pendingCandidate);

  // 4. Human chooses "keep_human"
  const kept = (await runtime.invoke({
    requestId: 'r6',
    generation: 1,
    scope: SCOPE,
    kind: 'action',
    action: 'resolve_candidate',
    input: { sceneId, mode: 'keep_human' },
  })) as Scene3DRecord;
  assert.equal(kept.pendingCandidate, null);
  assert.deepEqual(kept.scene.camera.position, [3.3, 2.2, 4.4]);

  // 4b. Import a `.glb` model with embedded animations & sub-nodes via UI action `import_glb`
  const imported = (await runtime.invoke({
    requestId: 'r6b',
    generation: 1,
    scope: SCOPE,
    kind: 'action',
    action: 'import_glb',
    input: {
      sceneId,
      fileName: 'SportsCar.glb',
      name: 'Sports Car',
      base64: Buffer.from('glTF-fake-binary-bytes').toString('base64'),
      position: [0, 0, 0],
      scale: [1, 1, 1],
      glbMeta: {
        animations: [{ name: 'OpenDoors', duration: 1.8 }],
        subNodes: [
          { name: 'Door_FL', parentName: null, isMesh: true },
          { name: 'Wheel_FL', parentName: null, isMesh: true },
        ],
      },
    },
  })) as {
    object: {
      id: string;
      type: string;
      geometry: { assetPath: string };
      glbAnimation?: { clip?: string | null; enabled?: boolean };
      glbMeta?: { animations: Array<{ name: string }>; subNodes: Array<{ name: string }> };
    };
    path: string;
  };
  assert.equal(imported.object.type, 'glb');
  assert.match(imported.path, /^scenes\/sportscar-.*\.glb$/);
  assert.equal(imported.object.geometry.assetPath, imported.path);
  assert.equal(imported.object.glbAnimation?.clip, 'OpenDoors');
  assert.equal(imported.object.glbAnimation?.enabled, true);
  assert.equal(imported.object.glbMeta?.subNodes[0]?.name, 'Door_FL');
  assert.ok(files.has(imported.path));

  // 5. Commit chunked MP4 export to workspace and verify `scene3d_video_handoff`
  const payload = JSON.stringify({
    sceneId,
    kind: 'mp4',
    path: 'scenes/launch-stage.mp4',
    width: 1920,
    height: 1080,
    fps: 30,
    duration: 6,
    base64: Buffer.from('fake-mp4-bytes').toString('base64'),
  });
  const half = Math.ceil(payload.length / 2);
  await runtime.invoke({
    requestId: 'r7a',
    generation: 1,
    scope: SCOPE,
    kind: 'action',
    action: 'upload',
    input: { id: 'up-1', index: 0, total: 2, data: payload.slice(0, half) },
  });
  await runtime.invoke({
    requestId: 'r7b',
    generation: 1,
    scope: SCOPE,
    kind: 'action',
    action: 'upload',
    input: { id: 'up-1', index: 1, total: 2, data: payload.slice(half) },
  });
  const committed = (await runtime.invoke({
    requestId: 'r7c',
    generation: 1,
    scope: SCOPE,
    kind: 'action',
    action: 'commit_export',
    input: { $upload: 'up-1' },
  })) as { export: { path: string; kind: string } };
  assert.equal(committed.export.path, 'scenes/launch-stage.mp4');
  assert.ok(files.has('scenes/launch-stage.mp4'));

  const handoff = (await runtime.invoke({
    requestId: 'r8',
    generation: 1,
    scope: SCOPE,
    kind: 'tool',
    action: 'video_handoff',
    input: { sceneId, filmFolder: 'videos/launch-demo' },
  })) as { text: string; details: { ready: boolean; headlessReady: boolean; filmHtml: string; filmSceneHtml: string } };
  assert.equal(handoff.details.ready, true);
  assert.equal(handoff.details.headlessReady, true);
  assert.match(handoff.details.filmHtml, /<video src="assets\/launch-stage\.mp4"/);
  assert.match(handoff.details.filmSceneHtml, /stage-engine\.js/);
  assert.match(handoff.details.filmSceneHtml, /waitReady\(\)/);
  assert.match(handoff.details.filmSceneHtml, /renderDeterministicFrame/);
  assert.match(handoff.details.filmSceneHtml, /window\.film/);
  assert.match(handoff.text, /video_open/);

  // 6. Stale generation & dispose fencing
  await assert.rejects(
    runtime.invoke({ requestId: 'r9', generation: 0, scope: SCOPE, kind: 'action', action: 'list', input: {} }),
    /Stale/,
  );
  await runtime.dispose();
  assert.equal((await runtime.health() as { ok: boolean }).ok, false);
  await assert.rejects(
    runtime.invoke({ requestId: 'r10', generation: 1, scope: SCOPE, kind: 'action', action: 'list', input: {} }),
    /disposed/,
  );
});

test('scene3d_inspect_world, scene3d_look (with & without renderBridge), headless handoff, and read_asset', async () => {
  const { broker, files } = createFakeBroker();
  const fakePngBase64 = Buffer.from('fake-png-data').toString('base64');
  const fakeTexHash = createHash('sha256').update(Buffer.from(fakePngBase64, 'base64')).digest('hex');
  files.set('scenes/albedo.png', { base64: fakePngBase64, hash: fakeTexHash });

  // Write a raw .pi3d scene with >300 objects, a missing GLB, a valid texture, and a transparent depthWrite hazard
  const rawTruncatedScene = {
    schema: 'pi3d/v1',
    title: 'QA Scene',
    camera: { position: [0, 1.5, 7], target: [0, 1, 0], fov: 45 },
    environment: { preset: 'studio', toneMapping: 'neutral', hdrPath: 'scenes/missing.hdr', floor: { enabled: true, y: 0 } },
    objects: [
      { id: 'hero', type: 'box', geometry: { width: 1, height: 2, depth: 1 }, position: [0, 1, 0], material: { map: 'scenes/albedo.png' } },
      { id: 'missing-model', type: 'glb', geometry: { assetPath: 'scenes/missing.glb' }, position: [0, 0, 0] },
      { id: 'glass-pane', type: 'plane', position: [0, 1, 1.5], material: { opacity: 0.4, depthWrite: true } },
      ...Array.from({ length: 300 }, (_, i) => ({ id: `filler-${i}`, type: 'box', position: [10, 0, i] })),
    ],
  };
  const rawText = JSON.stringify(rawTruncatedScene);
  files.set('scenes/qa.pi3d', {
    text: rawText,
    hash: createHash('sha256').update(rawText).digest('hex'),
  });
  const baselineText = JSON.stringify({ ...rawTruncatedScene, objects: rawTruncatedScene.objects.slice(0, 1) });
  files.set('scenes/baseline.pi3d', {
    text: baselineText,
    hash: createHash('sha256').update(baselineText).digest('hex'),
  });

  const renderBridge = {
    async renderFrames(req: { times: number[]; width: number; height: number }) {
      return req.times.map((time) => ({
        time,
        data: fakePngBase64,
        mimeType: 'image/png' as const,
        width: req.width,
        height: req.height,
      }));
    },
  };

  const runtime = createRuntime(
    { pluginId: '@chengzhiyi/pi-3d', version: '0.1.0', generation: 1, broker },
    { renderBridge },
  );

  // 1. `read_asset` reads workspace textures & rejects traversal paths
  const tex = (await runtime.invoke({
    requestId: 'a1',
    generation: 1,
    scope: SCOPE,
    kind: 'action',
    action: 'read_asset',
    input: { path: 'scenes/albedo.png' },
  })) as { base64: string; mime: string };
  assert.equal(tex.base64, fakePngBase64);
  assert.equal(tex.mime, 'image/png');
  await assert.rejects(
    runtime.invoke({
      requestId: 'a2',
      generation: 1,
      scope: SCOPE,
      kind: 'action',
      action: 'read_asset',
      input: { path: '../outside.png' },
    }),
    /路径/,
  );

  // 2. `scene3d_read` surfaces truncation warnings when opening truncated `.pi3d`
  const readRes = (await runtime.invoke({
    requestId: 'a3',
    generation: 1,
    scope: SCOPE,
    kind: 'tool',
    action: 'read',
    input: { path: 'scenes/qa.pi3d' },
  })) as { details: { sceneId: string; warnings: string[] } };
  assert.ok(readRes.details.warnings.length >= 1);
  assert.match(readRes.details.warnings[0]!, /300 objects/);

  // 3. `scene3d_video_handoff` returns offline `filmSceneHtml` even with 0 browser exports!
  const headlessHandoff = (await runtime.invoke({
    requestId: 'a4',
    generation: 1,
    scope: SCOPE,
    kind: 'tool',
    action: 'video_handoff',
    input: { sceneId: readRes.details.sceneId, filmFolder: 'videos/qa-direct' },
  })) as { details: { ready: boolean; headlessReady: boolean; filmSceneHtml: string; filmHtml: string } };
  assert.equal(headlessHandoff.details.ready, false);
  assert.equal(headlessHandoff.details.headlessReady, true);
  assert.match(headlessHandoff.details.filmSceneHtml, /stage-engine\.js/);
  assert.match(headlessHandoff.details.filmSceneHtml, /waitReady\(\)/);
  assert.match(headlessHandoff.details.filmSceneHtml, /renderDeterministicFrame/);
  assert.doesNotMatch(headlessHandoff.details.filmSceneHtml, /https?:\/\//i, 'filmSceneHtml must be 100% offline');

  // 4. `scene3d_inspect_world` detects truncation, missing assets, depthWrite hazards, contacts & safe zones
  const inspectRes = (await runtime.invoke({
    requestId: 'a5',
    generation: 1,
    scope: SCOPE,
    kind: 'tool',
    action: 'inspect_world',
    input: {
      path: 'scenes/qa.pi3d',
      times: [0],
      contactPairs: [{ source: 'hero', target: '__floor__' }],
      safeZoneNodes: ['hero'],
    },
  })) as {
    text: string;
    details: {
      truncatedObjects: number;
      warnings: string[];
      missingAssets: Array<{ path: string; kind: string }>;
      transparentDepthWriteHazards: Array<{ id: string }>;
      frames: Array<{ contacts: Array<{ status: string }>; safeZone: { nodes: Array<{ inSafeZone9x16: boolean }> } }>;
    };
  };
  assert.equal(inspectRes.details.truncatedObjects, 3);
  assert.ok(inspectRes.details.warnings.length >= 1);
  assert.ok(inspectRes.details.missingAssets.some((a) => a.path === 'scenes/missing.glb'));
  assert.ok(inspectRes.details.missingAssets.some((a) => a.path === 'scenes/missing.hdr'));
  assert.ok(!inspectRes.details.missingAssets.some((a) => a.path === 'scenes/albedo.png'));
  assert.equal(inspectRes.details.transparentDepthWriteHazards.length, 1);
  assert.equal(inspectRes.details.transparentDepthWriteHazards[0]!.id, 'glass-pane');
  assert.equal(inspectRes.details.frames[0]!.contacts[0]!.status, 'contact');
  assert.equal(inspectRes.details.frames[0]!.safeZone.nodes[0]!.inSafeZone9x16, true);

  // 5. `scene3d_look` with renderBridge returns HostedToolResult with PNG image blocks + scene diff
  const lookRes = (await runtime.invoke({
    requestId: 'a6',
    generation: 1,
    scope: SCOPE,
    kind: 'tool',
    action: 'look',
    input: {
      path: 'scenes/qa.pi3d',
      times: [0, 1.5],
      width: 640,
      height: 360,
      qualityPreset: 'cinema',
      compareWithPath: 'scenes/baseline.pi3d',
      showSafeZone: true,
    },
  })) as {
    $hosted: string;
    content: Array<{ type: string; data?: string; mimeType?: string }>;
    details: {
      renderedFrameCount: number;
      sceneDiff: { addedObjectIds: string[] };
      renderSpec: { qualityPreset: string; filmSceneHtml: string };
    };
  };
  assert.equal(lookRes.$hosted, 'tool-result');
  assert.ok(Array.isArray(lookRes.content) && lookRes.content.length === 3);
  assert.equal(lookRes.content[0]!.type, 'text');
  assert.equal(lookRes.details.renderedFrameCount, 2);
  assert.equal(lookRes.content.filter((c) => c.type === 'image' && c.mimeType === 'image/png' && typeof c.data === 'string').length, 2);
  assert.ok(lookRes.details.sceneDiff.addedObjectIds.length > 0);
  assert.equal(lookRes.details.renderSpec.qualityPreset, 'cinema');
  assert.match(lookRes.details.renderSpec.filmSceneHtml, /stage-engine\.js/);

  await runtime.dispose();
});

test('list_assets categorizes workspace assets and gracefully falls back on method_denied', async () => {
  // 1. Host supporting workspace.list
  const { broker, files } = createFakeBroker({ supportList: true });
  const putBin = (p: string, txt: string) => {
    const b64 = Buffer.from(txt).toString('base64');
    files.set(p, { base64: b64, hash: createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex') });
  };
  files.set('episodes/ep01/scenes/shot01.pi3d', { text: '{}', hash: 'h1' });
  putBin('episodes/ep01/characters/lead.glb', 'glb-data');
  putBin('episodes/ep01/materials/wood.png', 'png-data');
  putBin('episodes/ep01/audio/vo.mp3', 'mp3-data');
  putBin('episodes/ep01/environments/dawn.hdr', 'hdr-data');

  const rt1 = createRuntime({ pluginId: '@chengzhiyi/pi-3d', version: '0.1.0', generation: 1, broker });
  const listed = (await rt1.invoke({
    requestId: 'l1',
    generation: 1,
    scope: SCOPE,
    kind: 'action',
    action: 'list_assets',
    input: {},
  })) as {
    supported: boolean;
    entries: Array<{ path: string; category: string }>;
    grouped: Record<string, Array<{ path: string }>>;
  };
  assert.equal(listed.supported, true);
  assert.equal(listed.entries.length, 5);
  assert.equal(listed.grouped.scenes?.length, 1);
  assert.equal(listed.grouped.characters?.length, 1);
  assert.equal(listed.grouped.materials?.length, 1);
  assert.equal(listed.grouped.audio?.length, 1);
  assert.equal(listed.grouped.environments?.length, 1);
  await rt1.dispose();

  // 2. Older host denying workspace.list (`method_denied`) -> graceful fallback
  const denied = createFakeBroker({ supportList: false });
  const rt2 = createRuntime({ pluginId: '@chengzhiyi/pi-3d', version: '0.1.0', generation: 1, broker: denied.broker });
  const fallback = (await rt2.invoke({
    requestId: 'l2',
    generation: 1,
    scope: SCOPE,
    kind: 'action',
    action: 'list_assets',
    input: {},
  })) as { supported: boolean; entries: unknown[] };
  assert.equal(fallback.supported, false);
  assert.deepEqual(fallback.entries, []);
  await rt2.dispose();
});

test('relative-to-scene resolution and portable scene3d_bundle export/import with SHA-256 verification', async () => {
  const { broker, files } = createFakeBroker({ supportList: true });
  const putBin = (p: string, data: string) => {
    const buf = Buffer.from(data, 'utf8');
    files.set(p, { base64: buf.toString('base64'), hash: createHash('sha256').update(buf).digest('hex') });
  };
  putBin('episodes/ep01/characters/hero.glb', 'FAKE_GLB_HERO_BYTES');
  putBin('episodes/ep01/scenes/textures/cloth.png', 'FAKE_PNG_CLOTH_BYTES');
  putBin('episodes/ep01/lighting/studio.hdr', 'FAKE_HDR_STUDIO_BYTES');
  putBin('episodes/ep01/audio/narration.mp3', 'FAKE_MP3_VOICE_BYTES');

  const sceneJson = JSON.stringify({
    schema: 'pi3d/v1',
    title: 'Shot 01',
    environment: { preset: 'studio', hdrPath: '../lighting/studio.hdr' },
    objects: [
      { id: 'hero', type: 'glb', geometry: { assetPath: '../characters/hero.glb' }, position: [0, 0, 0] },
      { id: 'cloth', type: 'plane', position: [0, 1, 0], material: { map: './textures/cloth.png' } },
    ],
    timeline: {
      duration: 4,
      fps: 24,
      loop: false,
      audioRef: { path: '../audio/narration.mp3', offsetSec: 0, volume: 0.9 },
    },
  });
  files.set('episodes/ep01/scenes/shot01.pi3d', {
    text: sceneJson,
    hash: createHash('sha256').update(sceneJson).digest('hex'),
  });

  const runtime = createRuntime({ pluginId: '@chengzhiyi/pi-3d', version: '0.1.0', generation: 1, broker });

  // 1. Inspect world resolves ALL ./ and ../ assets cleanly relative to shot01.pi3d (0 missing!)
  const inspectRes = (await runtime.invoke({
    requestId: 'b1',
    generation: 1,
    scope: SCOPE,
    kind: 'tool',
    action: 'inspect_world',
    input: { path: 'episodes/ep01/scenes/shot01.pi3d', times: [0] },
  })) as { details: { referencedAssets: unknown[]; missingAssets: unknown[] } };
  assert.equal(inspectRes.details.referencedAssets.length, 4);
  assert.equal(inspectRes.details.missingAssets.length, 0);

  // 2. `read_glb` and `read_asset` resolve relative to scenePath
  const glbRead = (await runtime.invoke({
    requestId: 'b2',
    generation: 1,
    scope: SCOPE,
    kind: 'action',
    action: 'read_glb',
    input: { path: '../characters/hero.glb', scenePath: 'episodes/ep01/scenes/shot01.pi3d' },
  })) as { path: string; base64: string };
  assert.equal(glbRead.path, 'episodes/ep01/characters/hero.glb');
  assert.equal(Buffer.from(glbRead.base64, 'base64').toString('utf8'), 'FAKE_GLB_HERO_BYTES');

  // 3. `scene3d_bundle` export packages scene + assets + SHA-256 + provenance manifests
  const exported = (await runtime.invoke({
    requestId: 'b3',
    generation: 1,
    scope: SCOPE,
    kind: 'tool',
    action: 'bundle',
    input: {
      mode: 'export',
      path: 'episodes/ep01/scenes/shot01.pi3d',
      targetDir: 'bundles/shot01-portable',
      provenance: { author: 'Creator', license: 'CC-BY-4.0', source: 'local-studio' },
    },
  })) as {
    details: {
      bundleDir: string;
      scenePath: string;
      manifestPath: string;
      assetsManifestPath: string;
      assets: Array<{ bundlePath: string; sha256: string }>;
      missingAssets: unknown[];
    };
  };
  assert.equal(exported.details.bundleDir, 'bundles/shot01-portable');
  assert.equal(exported.details.assets.length, 4);
  assert.equal(exported.details.missingAssets.length, 0);
  assert.ok(files.has('bundles/shot01-portable/scene.pi3d'));
  assert.ok(files.has('bundles/shot01-portable/bundle-manifest.json'));
  assert.ok(files.has('bundles/shot01-portable/assets/manifest.json'));

  const bundledScene = JSON.parse(files.get('bundles/shot01-portable/scene.pi3d')!.text!);
  assert.equal(bundledScene.objects[0].geometry.assetPath, './assets/hero.glb');
  assert.equal(bundledScene.objects[1].material.map, './assets/cloth.png');
  assert.equal(bundledScene.environment.hdrPath, './assets/studio.hdr');
  assert.equal(bundledScene.timeline.audioRef.path, './assets/narration.mp3');

  const assetsManifest = JSON.parse(files.get('bundles/shot01-portable/assets/manifest.json')!.text!);
  assert.equal(assetsManifest.provenance.license, 'CC-BY-4.0');
  assert.equal(assetsManifest.entries.length, 4);

  // 4. `scene3d_bundle` import migrates into brand-new folder with verified SHA-256 checksums!
  const imported = (await runtime.invoke({
    requestId: 'b4',
    generation: 1,
    scope: SCOPE,
    kind: 'tool',
    action: 'bundle',
    input: {
      mode: 'import',
      path: 'bundles/shot01-portable',
      targetDir: 'migrated/ep99/shot01',
    },
  })) as { details: { workspacePath: string; verifiedAssets: unknown[] } };
  assert.equal(imported.details.workspacePath, 'migrated/ep99/shot01/scene.pi3d');
  assert.equal(imported.details.verifiedAssets.length, 4);
  assert.ok(files.has('migrated/ep99/shot01/assets/hero.glb'));

  // 5. Inspect migrated scene -> 0 broken links!
  const migratedInspect = (await runtime.invoke({
    requestId: 'b5',
    generation: 1,
    scope: SCOPE,
    kind: 'tool',
    action: 'inspect_world',
    input: { path: 'migrated/ep99/shot01/scene.pi3d', times: [0] },
  })) as { details: { missingAssets: unknown[] } };
  assert.equal(migratedInspect.details.missingAssets.length, 0);

  // 6. Tampering a bundled asset MUST fail-closed with checksum_mismatch on import!
  putBin('bundles/shot01-portable/assets/hero.glb', 'CORRUPTED_BYTES');
  await assert.rejects(
    runtime.invoke({
      requestId: 'b6',
      generation: 1,
      scope: SCOPE,
      kind: 'tool',
      action: 'bundle',
      input: { mode: 'import', path: 'bundles/shot01-portable' },
    }),
    /SHA-256/,
  );

  await runtime.dispose();
});

test('open_file opens a workspace .glb as a studio preview scene without overwriting the .glb on save', async () => {
  const { broker, files } = createFakeBroker();
  const putBin = (path: string, content: string) => {
    const buf = Buffer.from(content, 'utf8');
    files.set(path, {
      base64: buf.toString('base64'),
      hash: createHash('sha256').update(buf).digest('hex'),
    });
  };
  putBin('assets/characters/amo/amo-head.glb', 'FAKE_GLB_HEAD_V1');
  putBin('assets/characters/amo/amo-body.glb', 'FAKE_GLB_BODY_V1');
  files.set('assets/notes.txt', {
    text: 'plain text',
    hash: createHash('sha256').update('plain text').digest('hex'),
  });

  const runtime = await createRuntime({ pluginId: '@chengzhiyi/pi-3d', version: '0.1.9', generation: 1, broker }, { renderBridge: null });

  // 1. Open `.glb` directly -> creates a clean studio preview scene referencing the asset with `workspacePath: null`
  const headRec = (await runtime.invoke({
    requestId: 'g1',
    generation: 1,
    scope: SCOPE,
    kind: 'action',
    action: 'open_file',
    input: { path: 'assets/characters/amo/amo-head.glb' },
  })) as Scene3DRecord;
  assert.equal(headRec.title, 'amo-head');
  assert.equal(headRec.workspacePath, null);
  assert.equal(headRec.sourceModelPath, 'assets/characters/amo/amo-head.glb');
  assert.equal(headRec.fileHash, files.get('assets/characters/amo/amo-head.glb')!.hash);
  assert.equal(headRec.scene.objects.length, 1);
  assert.equal(headRec.scene.objects[0]!.type, 'glb');
  assert.equal(headRec.scene.objects[0]!.geometry?.assetPath, 'assets/characters/amo/amo-head.glb');

  // 2. Re-opening the unchanged `.glb` reuses the existing preview draft (no duplicate scenes)
  const headReopen = (await runtime.invoke({
    requestId: 'g2',
    generation: 1,
    scope: SCOPE,
    kind: 'action',
    action: 'open_file',
    input: { path: 'assets/characters/amo/amo-head.glb' },
  })) as Scene3DRecord;
  assert.equal(headReopen.sceneId, headRec.sceneId);
  assert.equal(headReopen.revision, headRec.revision);

  // 3. Opening a second `.glb` creates a distinct preview draft
  const bodyRec = (await runtime.invoke({
    requestId: 'g3',
    generation: 1,
    scope: SCOPE,
    kind: 'action',
    action: 'open_file',
    input: { path: 'assets/characters/amo/amo-body.glb' },
  })) as Scene3DRecord;
  assert.notEqual(bodyRec.sceneId, headRec.sceneId);
  assert.equal(bodyRec.title, 'amo-body');
  assert.equal(bodyRec.workspacePath, null);
  assert.equal(bodyRec.sourceModelPath, 'assets/characters/amo/amo-body.glb');

  // 4. Updating `.glb` bytes on disk bumps revision & updates fileHash on re-open
  putBin('assets/characters/amo/amo-head.glb', 'FAKE_GLB_HEAD_V2');
  const headUpdated = (await runtime.invoke({
    requestId: 'g4',
    generation: 1,
    scope: SCOPE,
    kind: 'action',
    action: 'open_file',
    input: { path: 'assets/characters/amo/amo-head.glb' },
  })) as Scene3DRecord;
  assert.equal(headUpdated.sceneId, headRec.sceneId);
  assert.equal(headUpdated.revision, headRec.revision + 1);
  assert.equal(headUpdated.fileHash, files.get('assets/characters/amo/amo-head.glb')!.hash);

  // 5. Saving the preview draft writes a `.pi3d` scene and NEVER overwrites the source `.glb`
  const saved = (await runtime.invoke({
    requestId: 'g5',
    generation: 1,
    scope: SCOPE,
    kind: 'action',
    action: 'save_file',
    input: { sceneId: headRec.sceneId },
  })) as Scene3DRecord;
  assert.equal(saved.workspacePath, 'scenes/amo-head.pi3d');
  assert.equal(saved.sourceModelPath ?? null, null);
  assert.ok(files.has('scenes/amo-head.pi3d'));
  assert.equal(
    Buffer.from(files.get('assets/characters/amo/amo-head.glb')!.base64!, 'base64').toString('utf8'),
    'FAKE_GLB_HEAD_V2',
  );

  // 6. Fail-closed errors for missing `.glb`, traversal paths, and unsupported extensions
  await assert.rejects(
    runtime.invoke({
      requestId: 'g6',
      generation: 1,
      scope: SCOPE,
      kind: 'action',
      action: 'open_file',
      input: { path: 'assets/characters/amo/missing.glb' },
    }),
    /不存在/,
  );
  await assert.rejects(
    runtime.invoke({
      requestId: 'g7',
      generation: 1,
      scope: SCOPE,
      kind: 'action',
      action: 'open_file',
      input: { path: '../escape.glb' },
    }),
    /非法|不能包含/,
  );
  await assert.rejects(
    runtime.invoke({
      requestId: 'g8',
      generation: 1,
      scope: SCOPE,
      kind: 'action',
      action: 'open_file',
      input: { path: 'assets/notes.txt' },
    }),
    /扩展名/,
  );

  await runtime.dispose();
});

test('package.json registers both .pi3d and .glb as default editor fileHandlers', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    piWebapp: { contribution: { fileHandlers: Array<{ extensions: string[]; mode: string; panelKind: string }> } };
  };
  assert.deepEqual(pkg.piWebapp.contribution.fileHandlers, [
    { extensions: ['.pi3d', '.glb'], mode: 'default', panelKind: 'editor' },
  ]);
});
