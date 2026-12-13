import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { HostedBroker } from '@chengzhiyi/pi-web-protocol';
import { setCameraLock, setObjectLock } from '../src/contract/merge.ts';
import type { Scene3DRecord } from '../src/contract/types.ts';
import { createRuntime } from '../src/runtime/index.ts';

function createFakeBroker() {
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
  assert.equal(tools.length, 6);
  assert.deepEqual(
    tools.map((t) => t.name),
    ['scene3d_guide', 'scene3d_read', 'scene3d_create', 'scene3d_patch', 'scene3d_save', 'scene3d_video_handoff'],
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
  })) as { text: string; details: { ready: boolean; filmHtml: string } };
  assert.equal(handoff.details.ready, true);
  assert.match(handoff.details.filmHtml, /<video src="assets\/launch-stage\.mp4"/);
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
