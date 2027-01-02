import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  HOSTED_REVISION_CAPABILITY,
  HOSTED_REVISION_RESTORE_ACTION,
  type HostedBroker,
  type HostedInvocation,
  type HostedRevisionRestoreResult,
} from '@chengzhiyi/pi-web-protocol';
import type { Scene3DRecord } from '../src/contract/types.ts';
import { createRuntime } from '../src/runtime/index.ts';
import { STAGE3D_REVISION_FORMAT } from '../src/runtime/revisions.ts';

interface StoredRevision {
  revId: string;
  seq: number;
  entityId: string;
  scope: 'workspace' | 'session';
  title?: string;
  actor: 'agent' | 'human' | 'import' | 'revert';
  summary: string;
  sourceAction?: string;
  pluginRev?: number;
  revertedFromRevId?: string;
  coalesceKey?: string;
  format: string;
  encoding: string;
  sha256: string;
  bytes: number;
  createdAt: number;
  payload: {
    format: string;
    encoding: string;
    data: unknown;
    externalRefs?: Array<{ path: string; sha256: string; bytes: number }>;
  };
}

function createRevisionsFakeBroker() {
  const state = new Map<string, { revision: number; schema: number; value: unknown }>();
  const files = new Map<string, { text?: string; base64?: string; hash: string }>();
  const revisions = new Map<string, StoredRevision[]>();
  const recordCalls: Array<Record<string, unknown>> = [];

  const broker: HostedBroker = {
    async call(method: string, rawInput?: unknown): Promise<any> {
      const arg = (rawInput ?? {}) as Record<string, any>;
      if (method === 'state.read') {
        const rec = state.get(String(arg.key));
        return rec ? structuredClone(rec) : null;
      }
      if (method === 'state.compareAndSwap') {
        const key = String(arg.key);
        const cur = state.get(key);
        const expected = Number(arg.expectedRevision);
        if ((cur?.revision ?? 0) !== expected) {
          throw Object.assign(new Error('CAS conflict'), { status: 409 });
        }
        const next = { revision: expected + 1, schema: Number(arg.schema ?? 1), value: structuredClone(arg.value) };
        state.set(key, next);
        return structuredClone(next);
      }
      if (method === 'workspace.read') {
        const entry = files.get(String(arg.path));
        if (!entry) return null;
        return entry.base64 !== undefined
          ? { base64: entry.base64, bytes: Buffer.from(entry.base64, 'base64').length, hash: entry.hash }
          : { text: entry.text, hash: entry.hash };
      }
      if (method === 'workspace.commit') {
        const existing = files.get(String(arg.path));
        if ((existing?.hash ?? null) !== arg.expectedHash) {
          throw Object.assign(new Error('file_conflict'), { status: 409 });
        }
        const buf =
          arg.base64 !== undefined ? Buffer.from(String(arg.base64), 'base64') : Buffer.from(String(arg.text), 'utf8');
        const hash = createHash('sha256').update(buf).digest('hex');
        files.set(
          String(arg.path),
          arg.base64 !== undefined ? { base64: String(arg.base64), hash } : { text: String(arg.text), hash },
        );
        return { hash };
      }
      if (method === 'revisions.record') {
        recordCalls.push(structuredClone(arg));
        const scope = (arg.scope ?? 'workspace') as 'workspace' | 'session';
        const key = `${scope}:${String(arg.entityId)}`;
        const list = revisions.get(key) ?? [];
        const payloadJson = JSON.stringify(arg.payload);
        const digest = createHash('sha256').update(payloadJson).digest('hex');
        const head = list[list.length - 1];
        if (head && head.sha256 === digest && arg.actor !== 'revert') {
          return { meta: structuredClone(head), deduplicated: true };
        }
        if (
          head &&
          arg.actor === 'human' &&
          typeof arg.coalesceKey === 'string' &&
          head.actor === 'human' &&
          head.coalesceKey === arg.coalesceKey
        ) {
          const coalesced: StoredRevision = {
            ...head,
            title: arg.title,
            summary: arg.summary,
            sourceAction: arg.sourceAction,
            pluginRev: arg.pluginRev,
            sha256: digest,
            bytes: payloadJson.length,
            createdAt: Date.now(),
            payload: structuredClone(arg.payload),
          };
          list[list.length - 1] = coalesced;
          return { meta: structuredClone(coalesced), deduplicated: false, coalesced: true };
        }
        const seq = list.length + 1;
        const entry: StoredRevision = {
          revId: `rev_${seq}`,
          seq,
          entityId: String(arg.entityId),
          scope,
          title: arg.title,
          actor: arg.actor,
          summary: String(arg.summary),
          sourceAction: arg.sourceAction,
          pluginRev: arg.pluginRev,
          revertedFromRevId: arg.revertedFromRevId,
          coalesceKey: arg.coalesceKey,
          format: arg.payload.format,
          encoding: arg.payload.encoding,
          sha256: digest,
          bytes: payloadJson.length,
          createdAt: Date.now(),
          payload: structuredClone(arg.payload),
        };
        list.push(entry);
        revisions.set(key, list);
        return { meta: structuredClone(entry), deduplicated: false };
      }
      if (method === 'revisions.get') {
        const scope = (arg.scope ?? 'workspace') as 'workspace' | 'session';
        const key = `${scope}:${String(arg.entityId)}`;
        const list = revisions.get(key) ?? [];
        const found = list.find((item) => item.revId === arg.revId);
        return found ? structuredClone(found) : null;
      }
      throw Object.assign(new Error(`Unsupported: ${method}`), { code: 'method_denied' });
    },
  };

  return { broker, files, revisions, recordCalls };
}

const SCOPE = { cwd: '/tmp/workspace', workspaceId: 'ws-1', sessionId: 'sess-1' };

test('package.json declares unified revisions capability', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    piWebapp: { capabilities: string[] };
  };
  assert.ok(pkg.piWebapp.capabilities.includes(HOSTED_REVISION_CAPABILITY));
});

test('pi-3d unified revisions: AI edit -> restore target scene -> sibling scene isolation + append-only revert + tool rejection', async () => {
  const { broker, revisions } = createRevisionsFakeBroker();
  const rt = createRuntime(
    { pluginId: '@chengzhiyi/pi-3d', version: '0.1.16', generation: 1, broker },
    { renderBridge: null },
  );
  let seq = 0;
  const invoke = <T = Record<string, unknown>>(
    kind: 'tool' | 'action',
    action: string,
    input: Record<string, unknown> = {},
  ) =>
    rt.invoke({
      requestId: `req-${++seq}`,
      generation: 1,
      scope: SCOPE,
      kind,
      action,
      input,
    } as HostedInvocation) as Promise<T>;

  // 1. Create two independent scenes in the same session checkpoint
  const createdA = await invoke<{ details: { sceneId: string } }>('tool', 'create', {
    title: 'Stage A',
    preset: 'blank',
    scene: {
      schema: 'pi3d/v1',
      title: 'Stage A',
      objects: [{ id: 'cube-a', type: 'box', position: [0, 0.5, 0] }],
    },
  });
  const idA = createdA.details.sceneId;

  const createdB = await invoke<{ details: { sceneId: string } }>('tool', 'create', {
    title: 'Stage B',
    preset: 'blank',
    scene: {
      schema: 'pi3d/v1',
      title: 'Stage B',
      objects: [{ id: 'sphere-b', type: 'sphere', position: [2, 1, 0] }],
    },
  });
  const idB = createdB.details.sceneId;

  // 2. Human edits Stage A rapidly twice via UI sync (coalesced by coalesceKey)
  const recA1 = await invoke<Scene3DRecord>('action', 'get', { sceneId: idA });
  const humanScene1 = structuredClone(recA1.scene);
  humanScene1.objects[0]!.position = [1, 0.5, 0];
  const synced1 = await invoke<Scene3DRecord>('action', 'sync', {
    sceneId: idA,
    expectedRevision: recA1.revision,
    scene: humanScene1,
  });

  const humanScene2 = structuredClone(synced1.scene);
  humanScene2.objects[0]!.position = [1.5, 0.5, 0];
  await invoke<Scene3DRecord>('action', 'sync', {
    sceneId: idA,
    expectedRevision: synced1.revision,
    scene: humanScene2,
  });

  const revsABeforePatch = revisions.get(`session:${idA}`) ?? [];
  assert.equal(revsABeforePatch.length, 2, 'Rapid human syncs should coalesce into one human revision');
  assert.equal(revsABeforePatch[0]!.actor, 'agent');
  assert.equal(revsABeforePatch[1]!.actor, 'human');
  assert.equal(revsABeforePatch[1]!.coalesceKey, `human:sync:${idA}`);

  // 3. AI patches Stage A
  await invoke('tool', 'patch', {
    sceneId: idA,
    note: 'Add accent pillar',
    title: 'Stage A (AI Edited)',
    upsertObjects: [{ id: 'pillar-ai', type: 'cylinder', position: [-2, 1, 0] }],
  });

  const revsAAfterPatch = revisions.get(`session:${idA}`) ?? [];
  assert.equal(revsAAfterPatch.length, 3, 'Pre-AI baseline deduplicates against human HEAD, AI edit appends v3');
  assert.equal(revsAAfterPatch[2]!.actor, 'agent');
  assert.equal(revsAAfterPatch[2]!.format, STAGE3D_REVISION_FORMAT);
  assert.equal(revsAAfterPatch[2]!.encoding, 'json');
  assert.match(revsAAfterPatch[2]!.summary, /Patched "Stage A \(AI Edited\)"/);

  // 4. Reject revision_restore if called as a tool (`kind === "tool"`)
  await assert.rejects(
    invoke('tool', HOSTED_REVISION_RESTORE_ACTION, {
      entityId: idA,
      targetRevId: revsAAfterPatch[1]!.revId,
    }),
    /cannot be invoked as an agent tool|forbidden/i,
  );

  // 5. Restore Stage A to pre-AI human state (v2) via panelAlias prefix `scene3d:<idA>`
  const restored = await invoke<HostedRevisionRestoreResult>('action', HOSTED_REVISION_RESTORE_ACTION, {
    entityId: `scene3d:${idA}`,
    targetRevId: revsAAfterPatch[1]!.revId,
  });
  assert.equal(restored.entityId, idA);
  assert.equal(restored.restoredToRevId, revsAAfterPatch[1]!.revId);
  assert.equal(restored.restoredToSeq, 2);
  assert.equal(restored.newSeq, 4);
  assert.equal(restored.diskSync, 'none');

  // Verify append-only forward "revert" revision was recorded
  const revsAAfterRestore = revisions.get(`session:${idA}`) ?? [];
  assert.equal(revsAAfterRestore.length, 4);
  assert.equal(revsAAfterRestore[3]!.actor, 'revert');
  assert.equal(revsAAfterRestore[3]!.revertedFromRevId, revsAAfterPatch[1]!.revId);

  // Verify Stage A reverted cleanly while sibling Stage B was completely untouched!
  const gotA = await invoke<Scene3DRecord>('action', 'get', { sceneId: idA });
  assert.equal(gotA.title, 'Stage A');
  assert.deepEqual(
    gotA.scene.objects.map((o) => o.id),
    ['cube-a'],
  );
  assert.deepEqual(gotA.scene.objects[0]!.position, [1.5, 0.5, 0]);

  const gotB = await invoke<Scene3DRecord>('action', 'get', { sceneId: idB });
  assert.equal(gotB.title, 'Stage B');
  assert.equal(gotB.revision, 1);
  assert.deepEqual(
    gotB.scene.objects.map((o) => o.id),
    ['sphere-b'],
  );
  assert.equal((revisions.get(`session:${idB}`) ?? []).length, 1);

  await rt.dispose();
});

test('pi-3d unified revisions: bound .pi3d diskSync (synced vs dirty) and non-inlined GLB externalRefs', async () => {
  const { broker, files, revisions } = createRevisionsFakeBroker();
  const rt = createRuntime(
    { pluginId: '@chengzhiyi/pi-3d', version: '0.1.16', generation: 1, broker },
    { renderBridge: null },
  );
  let seq = 0;
  const invoke = <T = Record<string, unknown>>(
    kind: 'tool' | 'action',
    action: string,
    input: Record<string, unknown> = {},
  ) =>
    rt.invoke({
      requestId: `req-${++seq}`,
      generation: 1,
      scope: SCOPE,
      kind,
      action,
      input,
    } as HostedInvocation) as Promise<T>;

  // 1. Create a workspace-bound `.pi3d` scene
  const created = await invoke<{ details: { sceneId: string; workspacePath: string } }>('tool', 'create', {
    title: 'Showroom',
    workspacePath: 'scenes/showroom.pi3d',
    scene: {
      schema: 'pi3d/v1',
      title: 'Showroom',
      objects: [{ id: 'pedestal', type: 'cylinder', position: [0, 0.5, 0] }],
    },
  });
  const sceneId = created.details.sceneId;
  const fileEntityId = 'file:scenes/showroom.pi3d';

  assert.equal((revisions.get(`session:${sceneId}`) ?? []).length, 1);
  assert.equal((revisions.get(`workspace:${fileEntityId}`) ?? []).length, 1);

  // 2. Import a `.glb` model: snapshot MUST NOT inline raw GLB bytes, and SHOULD attach externalRefs
  const fakeGlbMarker = 'GLTF_HEAVY_BINARY_PAYLOAD_DO_NOT_INLINE_1234567890';
  const glbBase64 = Buffer.from(fakeGlbMarker, 'utf8').toString('base64');
  const expectedGlbHash = createHash('sha256').update(Buffer.from(fakeGlbMarker, 'utf8')).digest('hex');

  const imported = await invoke<{ path: string; bytes: number }>('action', 'import_glb', {
    sceneId,
    fileName: 'HeroCar.glb',
    name: 'Hero Car',
    base64: glbBase64,
  });

  const wsRevsAfterImport = revisions.get(`workspace:${fileEntityId}`) ?? [];
  assert.equal(wsRevsAfterImport.length, 2);
  const importRev = wsRevsAfterImport[1]!;
  assert.equal(importRev.actor, 'import');
  assert.equal(importRev.payload.format, STAGE3D_REVISION_FORMAT);
  assert.equal(importRev.payload.encoding, 'json');
  const serializedPayload = JSON.stringify(importRev.payload);
  assert.ok(!serializedPayload.includes(glbBase64), 'Snapshot must NEVER inline binary GLB base64 bytes');
  assert.ok(!serializedPayload.includes(fakeGlbMarker), 'Snapshot must NEVER inline raw GLB bytes');
  assert.deepEqual(importRev.payload.externalRefs, [
    { path: imported.path, sha256: expectedGlbHash, bytes: imported.bytes },
  ]);

  // 3. Save `.pi3d` to workspace, then AI patches and saves again
  await invoke('action', 'save_file', { sceneId });
  await invoke('tool', 'patch', {
    sceneId,
    title: 'Showroom v2',
    upsertObjects: [{ id: 'backdrop', type: 'plane', position: [0, 2, -4] }],
  });
  await invoke('tool', 'save', { sceneId });

  const wsRevsBeforeRestore = revisions.get(`workspace:${fileEntityId}`) ?? [];
  const revWithCar = wsRevsBeforeRestore[1]!;

  // 4. Restore to revWithCar while disk hash matches -> diskSync === "synced" and disk `.pi3d` updated
  const syncedRestore = await invoke<HostedRevisionRestoreResult>('action', HOSTED_REVISION_RESTORE_ACTION, {
    entityId: fileEntityId,
    targetRevId: revWithCar.revId,
  });
  assert.equal(syncedRestore.diskSync, 'synced');
  assert.equal(syncedRestore.restoredToRevId, revWithCar.revId);

  const diskAfterSync = JSON.parse(files.get('scenes/showroom.pi3d')!.text!) as {
    title: string;
    objects: Array<{ id: string }>;
  };
  assert.equal(diskAfterSync.title, 'Showroom');
  assert.ok(!diskAfterSync.objects.some((o) => o.id === 'backdrop'));
  assert.ok(diskAfterSync.objects.some((o) => o.id === 'pedestal'));

  // 5. Simulate external edit to `.pi3d` on disk -> restore MUST NOT clobber disk (`diskSync === "dirty"`)
  const externalText = JSON.stringify({ schema: 'pi3d/v1', title: 'External Disk Edit', objects: [] });
  files.set('scenes/showroom.pi3d', {
    text: externalText,
    hash: createHash('sha256').update(externalText).digest('hex'),
  });

  const dirtyRestore = await invoke<HostedRevisionRestoreResult>('action', HOSTED_REVISION_RESTORE_ACTION, {
    entityId: fileEntityId,
    targetRevId: wsRevsBeforeRestore[0]!.revId,
  });
  assert.equal(dirtyRestore.diskSync, 'dirty');
  assert.equal(files.get('scenes/showroom.pi3d')!.text, externalText, 'Externally modified disk file must not be overwritten');

  await rt.dispose();
});
