import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  HOSTED_FRAME_REVISION_CHANGED,
  HOSTED_REVISION_CAPABILITY,
  HOSTED_REVISION_RESTORE_ACTION,
  VIDEO_REVISION_FORMAT,
  computeShotBaselineDigest,
  createRuntime,
  undoPartialAccept,
} from '../src/server/runtime.js';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));

function makeRevisionBroker() {
  const revisions = new Map();
  const calls = [];
  return {
    revisions,
    calls,
    async call(method, input) {
      calls.push([method, structuredClone(input)]);
      const arg = input ?? {};
      if (method === 'revisions.record') {
        const scope = String(arg.scope ?? 'workspace');
        const key = `${scope}:${String(arg.entityId)}`;
        const list = revisions.get(key) ?? [];
        const payloadJson = JSON.stringify(arg.payload);
        const digest = createHash('sha256').update(payloadJson).digest('hex');
        const head = list[list.length - 1];
        if (head && head.sha256 === digest && arg.actor !== 'revert') {
          return { meta: structuredClone(head), deduplicated: true };
        }
        const seq = list.length + 1;
        const entry = {
          revId: `rev_${seq}`,
          seq,
          entityId: arg.entityId,
          scope,
          title: arg.title,
          actor: arg.actor,
          summary: arg.summary,
          sourceAction: arg.sourceAction,
          pluginRev: arg.pluginRev,
          revertedFromRevId: arg.revertedFromRevId,
          format: arg.payload.format,
          encoding: arg.payload.encoding,
          sha256: digest,
          bytes: Buffer.byteLength(payloadJson, 'utf8'),
          createdAt: Date.now(),
          payload: structuredClone(arg.payload),
        };
        list.push(entry);
        revisions.set(key, list);
        return { meta: structuredClone(entry), deduplicated: false };
      }
      if (method === 'revisions.get') {
        const scope = String(arg.scope ?? 'workspace');
        const key = `${scope}:${String(arg.entityId)}`;
        const list = revisions.get(key) ?? [];
        const found = list.find((item) => item.revId === arg.revId);
        return found ? structuredClone(found) : null;
      }
      throw Object.assign(new Error(`Unsupported broker method: ${method}`), { code: 'method_denied' });
    },
  };
}

test('manifest declares revisions capability without state and keeps zero dependencies', async () => {
  const pkg = JSON.parse(await readFile(join(pkgRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  assert.ok(Array.isArray(pkg.piWebapp?.capabilities));
  assert.equal(pkg.piWebapp.capabilities.includes(HOSTED_REVISION_CAPABILITY), true);
  assert.equal(pkg.piWebapp.capabilities.includes('state'), false);
});

test('project AI edit -> revision recording -> revision_restore -> append-only revert with lightweight media externalRefs', async (t) => {
  const ws = join(pkgRoot, `.tmp-test-rev-${process.pid}-${randomBytes(4).toString('hex')}`);
  await mkdir(join(ws, 'videos/demo/media'), { recursive: true });
  await mkdir(join(ws, 'videos/other'), { recursive: true });
  t.after(async () => {
    await rm(ws, { recursive: true, force: true });
  });

  // Heavy binary media files on disk that MUST NEVER be inlined or overwritten
  const mp4Bytes = Buffer.concat([Buffer.from('FAKE_MP4_HEADER_'), randomBytes(64 * 1024)]);
  const wavBytes = Buffer.concat([Buffer.from('RIFF_FAKE_WAV___'), randomBytes(32 * 1024)]);
  const mp4Path = join(ws, 'videos/demo/media/clip-01.mp4');
  const wavPath = join(ws, 'videos/demo/media/voice.wav');
  await writeFile(mp4Path, mp4Bytes);
  await writeFile(wavPath, wavBytes);
  const mp4Sha = createHash('sha256').update(mp4Bytes).digest('hex');
  const wavSha = createHash('sha256').update(wavBytes).digest('hex');

  // Sibling project to verify isolation
  const siblingPath = join(ws, 'videos/other/project.json');
  const siblingInitial = { title: 'Other Film', version: 1, shots: [{ id: 'o1', durationSec: 4 }] };
  await writeFile(siblingPath, `${JSON.stringify(siblingInitial, null, 2)}\n`, 'utf8');

  const broker = makeRevisionBroker();
  const rt = createRuntime({ broker });
  let reqId = 0;
  const invoke = (kind, action, input = {}) =>
    rt.invoke({
      requestId: `rev-${++reqId}`,
      generation: 1,
      scope: { cwd: ws, sessionId: 'sess-rev', workspaceId: 'ws-rev' },
      kind,
      action,
      input,
    });

  // 1. Human saves initial project timeline JSON referencing .mp4 and .wav media
  const initialProject = {
    title: 'Launch Trailer',
    version: 1,
    fps: 25,
    camera: { id: 'cam_main', locked: true, fov: 42 },
    audio: { mainTrackRef: 'videos/demo/media/voice.wav', locked: true },
    shots: [
      { id: 'shot_1', clipRef: 'media/clip-01.mp4', motionRevision: 'm1', motionData: { gripOffsetMm: 2 } },
      { id: 'shot_2', clipRef: 'media/clip-01.mp4', motionRevision: 'm1', motionData: { gripOffsetMm: 47 } },
    ],
  };
  const saved = await invoke('action', 'project_save', {
    folder: 'videos/demo',
    projectPath: 'videos/demo/project.json',
    project: initialProject,
    summary: 'Initial timeline save',
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.entityId, 'file:videos/demo/project.json');
  assert.equal(saved.externalRefs.length, 2);
  assert.deepEqual(saved.externalRefs, [
    { path: 'videos/demo/media/clip-01.mp4', sha256: mp4Sha, bytes: mp4Bytes.length },
    { path: 'videos/demo/media/voice.wav', sha256: wavSha, bytes: wavBytes.length },
  ]);

  // 2. AI mutates project (also attempts to attach binary Buffer + inline data:video/mp4 base64 which MUST be stripped!)
  const aiProject = {
    ...structuredClone(initialProject),
    version: 2,
    shots: [
      initialProject.shots[0],
      { id: 'shot_2', clipRef: 'media/clip-01.mp4', motionRevision: 'm2-ai', motionData: { gripOffsetMm: 1 } },
    ],
    rawBufferAttempt: Buffer.from('SHOULD_NEVER_BE_INLINED'),
    inlineMediaAttempt: 'data:video/mp4;base64,AAAAIGZ0eXBpc29t',
  };
  const aiSaved = await invoke('tool', 'project_save', {
    folder: 'videos/demo',
    projectPath: 'videos/demo/project.json',
    project: aiProject,
    summary: 'AI refined shot_2 motion',
  });
  assert.equal(aiSaved.ok, true);

  const entityKey = 'workspace:file:videos/demo/project.json';
  const stream = broker.revisions.get(entityKey);
  assert.ok(stream && stream.length === 2, 'deduplicated baseline + AI edit produces 2 revisions');
  assert.equal(stream[0].actor, 'human');
  assert.equal(stream[0].format, VIDEO_REVISION_FORMAT);
  assert.equal(stream[0].encoding, 'json');
  assert.equal(stream[1].actor, 'agent');
  assert.equal(stream[1].summary, 'AI refined shot_2 motion');

  // Verify snapshot payload is strictly lightweight (no binary buffers, no inline video data URIs, tiny byte size)
  const serializedAiSnap = JSON.stringify(stream[1].payload);
  assert.ok(Buffer.byteLength(serializedAiSnap, 'utf8') < 4096, 'snapshot must remain lightweight (< 4 KB)');
  assert.doesNotMatch(serializedAiSnap, /SHOULD_NEVER_BE_INLINED/);
  assert.doesNotMatch(serializedAiSnap, /data:video\/mp4;base64/);
  assert.equal(stream[1].payload.data.project.rawBufferAttempt, undefined);
  assert.equal(stream[1].payload.data.project.inlineMediaAttempt, '[omitted-binary-media]');
  assert.deepEqual(stream[1].payload.externalRefs, [
    { path: 'videos/demo/media/clip-01.mp4', sha256: mp4Sha, bytes: mp4Bytes.length },
    { path: 'videos/demo/media/voice.wav', sha256: wavSha, bytes: wavBytes.length },
  ]);

  // 3. Reject revision_restore if called with kind === "tool"
  await assert.rejects(
    invoke('tool', HOSTED_REVISION_RESTORE_ACTION, {
      entityId: 'file:videos/demo/project.json',
      targetRevId: stream[0].revId,
    }),
    (err) => err.code === 'action_denied' && err.status === 403,
  );

  // 4. Restore via standard host action (accepting video: panel alias prefix too)
  const restored = await invoke('action', HOSTED_REVISION_RESTORE_ACTION, {
    entityId: 'video:file:videos/demo/project.json',
    targetRevId: stream[0].revId,
  });
  assert.equal(restored.entityId, 'file:videos/demo/project.json');
  assert.equal(restored.restoredToRevId, stream[0].revId);
  assert.equal(restored.restoredToSeq, 1);
  assert.equal(restored.newSeq, 3);
  assert.equal(restored.newRevId, 'rev_3');
  assert.equal(restored.diskSync, 'synced');

  // Verify append-only forward "revert" revision was recorded
  assert.equal(stream.length, 3);
  assert.equal(stream[2].actor, 'revert');
  assert.equal(stream[2].revertedFromRevId, stream[0].revId);
  assert.equal(stream[2].sourceAction, HOSTED_REVISION_RESTORE_ACTION);
  assert.equal(stream[2].summary, 'Reverted to v1');

  // Verify disk project JSON rolled back cleanly to v1
  const diskAfter = JSON.parse(await readFile(join(ws, 'videos/demo/project.json'), 'utf8'));
  assert.equal(diskAfter.version, 1);
  assert.equal(diskAfter.shots[1].motionRevision, 'm1');
  assert.equal(diskAfter.shots[1].motionData.gripOffsetMm, 47);

  // Verify binary media files on disk remained 100% untouched byte-for-byte
  assert.deepEqual(await readFile(mp4Path), mp4Bytes);
  assert.deepEqual(await readFile(wavPath), wavBytes);

  // Verify sibling project remained completely untouched
  assert.deepEqual(JSON.parse(await readFile(siblingPath, 'utf8')), siblingInitial);
});

test('review-take partial accept & undoPartialAccept remain 100% compatible and integrate with revisions', async (t) => {
  const ws = join(pkgRoot, `.tmp-test-rev-take-${process.pid}-${randomBytes(4).toString('hex')}`);
  await mkdir(join(ws, 'films/demo'), { recursive: true });
  t.after(async () => {
    await rm(ws, { recursive: true, force: true });
  });

  const projectPath = join(ws, 'films/demo/project.json');
  const project = {
    version: 3,
    camera: { id: 'cam_main', locked: true, fov: 42 },
    audio: { mainTrackRef: 'audio/voice.wav', locked: true },
    shots: [
      { id: 'shot_1', motionRevision: 'm1', motionData: { gripOffsetMm: 2 } },
      { id: 'shot_2', motionRevision: 'm1', motionData: { gripOffsetMm: 47 } },
      { id: 'shot_3', motionRevision: 'm1', motionData: { gripOffsetMm: 1 } },
    ],
  };
  await writeFile(projectPath, `${JSON.stringify(project, null, 2)}\n`, 'utf8');

  const broker = makeRevisionBroker();
  const rt = createRuntime({ broker });
  const invoke = (kind, action, input = {}) =>
    rt.invoke({
      requestId: `rt-${action}`,
      generation: 1,
      scope: { cwd: ws, sessionId: 's-take', workspaceId: 'w-take' },
      kind,
      action,
      input,
    });

  const baselineDigest = computeShotBaselineDigest(project.shots[1]);
  const accepted = await invoke('action', 'project_accept_candidate', {
    folder: 'films/demo',
    projectPath: 'films/demo/project.json',
    selection: { shotId: 'shot_2' },
    candidate: {
      expectedBaselineDigest: baselineDigest,
      candidateRevision: 'm2-repaired',
      motionData: { gripOffsetMm: 2 },
    },
  });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.project.shots[1].motionRevision, 'm2-repaired');

  // Verify pre-AI baseline + agent revision were recorded
  const stream = broker.revisions.get('workspace:file:films/demo/project.json');
  assert.equal(stream.length, 2);
  assert.equal(stream[0].actor, 'human');
  assert.equal(stream[1].actor, 'agent');

  // Pure undoPartialAccept remains 100% compatible
  const pureUndone = undoPartialAccept(accepted.project, accepted.undoRecord);
  assert.equal(pureUndone.ok, true);
  assert.equal(pureUndone.project.shots[1].motionRevision, 'm1');

  // Disk-backed project_undo_partial also works and records a human revision
  const diskUndone = await invoke('action', 'project_undo_partial', {
    folder: 'films/demo',
    projectPath: 'films/demo/project.json',
    undoRecord: accepted.undoRecord,
  });
  assert.equal(diskUndone.ok, true);
  assert.equal(diskUndone.project.shots[1].motionRevision, 'm1');
  assert.equal(stream.length, 3);
  assert.equal(stream[2].actor, 'human');
});

test('captions_patch and dual_aspect record AI revisions and restore cleanly; corrupt binary restore targets are rejected', async (t) => {
  const ws = join(pkgRoot, `.tmp-test-rev-cap-${process.pid}-${randomBytes(4).toString('hex')}`);
  await mkdir(join(ws, 'videos/demo'), { recursive: true });
  t.after(async () => {
    await rm(ws, { recursive: true, force: true });
  });

  const broker = makeRevisionBroker();
  const rt = createRuntime({ broker });
  const invoke = (kind, action, input = {}) =>
    rt.invoke({
      requestId: `rc-${action}`,
      generation: 1,
      scope: { cwd: ws, sessionId: 's-cap', workspaceId: 'w-cap' },
      kind,
      action,
      input,
    });

  // Initial captions file
  await invoke('tool', 'captions_patch', {
    folder: 'videos/demo',
    vttPath: 'captions.vtt',
    incomingCues: [
      { id: 'c1', start: '00:00:00.000', end: '00:00:02.000', text: 'Original caption' },
    ],
  });
  // AI updates caption
  await invoke('tool', 'captions_patch', {
    folder: 'videos/demo',
    vttPath: 'captions.vtt',
    incomingCues: [
      { id: 'c1', start: '00:00:00.000', end: '00:00:02.000', text: 'AI updated caption' },
    ],
  });

  const vttFile = join(ws, 'videos/demo/captions.vtt');
  assert.match(await readFile(vttFile, 'utf8'), /AI updated caption/);

  const capStream = broker.revisions.get('workspace:file:videos/demo/captions.vtt');
  assert.ok(capStream && capStream.length >= 2);
  const firstRev = capStream[0];

  // Restore captions to initial revision
  const restoredCap = await invoke('action', HOSTED_REVISION_RESTORE_ACTION, {
    entityId: 'file:videos/demo/captions.vtt',
    targetRevId: firstRev.revId,
  });
  assert.equal(restoredCap.diskSync, 'synced');
  assert.match(await readFile(vttFile, 'utf8'), /Original caption/);

  // Inject a malicious snapshot attempting to overwrite an .mp4 file -> MUST reject!
  broker.revisions.set('workspace:videos/demo', [
    {
      revId: 'rev_bad',
      seq: 1,
      entityId: 'videos/demo',
      scope: 'workspace',
      actor: 'agent',
      summary: 'bad',
      format: VIDEO_REVISION_FORMAT,
      encoding: 'json',
      sha256: '0'.repeat(64),
      bytes: 64,
      createdAt: Date.now(),
      payload: {
        format: VIDEO_REVISION_FORMAT,
        encoding: 'json',
        data: {
          kind: 'project-files',
          files: { 'videos/demo/render.mp4': 'corrupted' },
        },
      },
    },
  ]);
  await assert.rejects(
    invoke('action', HOSTED_REVISION_RESTORE_ACTION, {
      entityId: 'videos/demo',
      targetRevId: 'rev_bad',
    }),
    (err) => err.code === 'invalid_snapshot' && err.status === 409,
  );
});

test('gracefully degrades when host broker does not support revisions', async (t) => {
  const ws = join(pkgRoot, `.tmp-test-rev-legacy-${process.pid}-${randomBytes(4).toString('hex')}`);
  await mkdir(join(ws, 'videos/demo'), { recursive: true });
  t.after(async () => {
    await rm(ws, { recursive: true, force: true });
  });

  const legacyBroker = {
    async call(method) {
      throw Object.assign(new Error(`Unknown method ${method}`), { code: 'method_denied' });
    },
  };
  const rt = createRuntime({ broker: legacyBroker });
  const saved = await rt.invoke({
    requestId: 'r-legacy',
    generation: 1,
    scope: { cwd: ws, sessionId: 's-leg', workspaceId: 'w-leg' },
    kind: 'action',
    action: 'project_save',
    input: {
      projectPath: 'videos/demo/project.json',
      project: { version: 1, shots: [] },
    },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.revision, null);
});

test('frame client handles HOSTED_FRAME_REVISION_CHANGED (revisionChanged) cleanly', async () => {
  const frameJs = await readFile(join(pkgRoot, 'src/client/frame.js'), 'utf8');
  assert.match(frameJs, new RegExp(`HOSTED_FRAME_REVISION_CHANGED\\s*=\\s*['"]${HOSTED_FRAME_REVISION_CHANGED}['"]`));
  assert.match(frameJs, /case HOSTED_FRAME_REVISION_CHANGED:/);
  assert.match(frameJs, /reloadAfterRevisionChange/);
  assert.match(frameJs, /return \{ reloaded: true \}/);
});
