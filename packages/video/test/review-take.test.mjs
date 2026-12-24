import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acceptCandidateForSelectedShot,
  addReviewSelection,
  buildHostSelectionReferencePayload,
  computeShotBaselineDigest,
  createReviewSession,
  DualTakeSyncController,
  handleHostRestoreSelection,
  loadReviewSession,
  rejectCandidate,
  resolveDiagnosticOverlayAtFrame,
  saveReviewSession,
  undoPartialAccept,
} from '../src/server/review-take.js';

test('persists [19.4, 27.4) selection, hand bounding box, locks & annotations across reopen and bridges #37 host selection ref/restore', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pivideo-review-'));
  const filePath = join(dir, 'review-session.json');
  try {
    const session = createReviewSession({
      projectId: 'proj_anim_01',
      workspacePath: 'films/demo/project.json',
      projectVersion: 'rev-10',
      fps: 25,
      durationSec: 45,
      lockedTracks: ['camera_main', 'audio_voice'],
    });
    const sel = addReviewSelection(session, {
      selectionId: 'sel_hand_grip',
      shotId: 'shot_2',
      startSec: 19.4,
      endSec: 27.4,
      screenBox: { x: 0.42, y: 0.51, w: 0.18, h: 0.16 },
      note: 'Wrist grip drift during box hold',
    });
    assert.equal(sel.startFrame, 485);
    assert.equal(sel.endFrame, 685);

    await saveReviewSession(filePath, session);
    const reopened = await loadReviewSession(filePath);
    assert.deepEqual(reopened, session);

    // Build exact #37 host attachSelectionRef payload
    const hostPayload = buildHostSelectionReferencePayload(reopened, 'sel_hand_grip');
    assert.equal(hostPayload.workspacePath, 'films/demo/project.json');
    assert.equal(hostPayload.resourceVersion, 'rev-10');
    assert.deepEqual(hostPayload.preserve, ['camera_main', 'audio_voice']);
    assert.equal(hostPayload.locator.startSec, 19.4);
    assert.equal(hostPayload.locator.endSec, 27.4);

    // Host jump-back restore succeeds on matching version, refuses stale version!
    const okRestore = handleHostRestoreSelection(reopened, {
      refId: 'ref_1',
      workspacePath: hostPayload.workspacePath,
      resourceVersion: 'rev-10',
      resourceDigest: 'sha256:abc',
      selectionId: hostPayload.selectionId,
      locator: hostPayload.locator,
      summary: hostPayload.summary,
      preserve: hostPayload.preserve,
    });
    assert.equal(okRestore.ok, true);

    const staleRestore = handleHostRestoreSelection(reopened, {
      refId: 'ref_1',
      workspacePath: hostPayload.workspacePath,
      resourceVersion: 'rev-09-old',
      resourceDigest: 'sha256:old',
      selectionId: hostPayload.selectionId,
      locator: hostPayload.locator,
      summary: hostPayload.summary,
      preserve: hostPayload.preserve,
    });
    assert.equal(staleRestore.ok, false);
    assert.equal(staleRestore.code, 'version_changed');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('dual-take sync supports 1x, 0.5x, step, and loop within <= 1 frame; disables partial accept on ambiguous mapping', () => {
  const sync = new DualTakeSyncController({
    versionA: { id: 'v1', fps: 25, durationSec: 45, vfr: false },
    versionB: { id: 'v2', fps: 25, durationSec: 45, vfr: false },
    editableProject: true,
  });
  assert.equal(sync.compatibility.partialAcceptAllowed, true);
  sync.setLoop(19.4, 27.4);
  sync.seek(19.4);
  sync.play(0.5);
  const s1 = sync.tick(1.0); // half speed -> advances 0.5s = 12.5 frames -> 19.9s
  assert.ok(s1.alignmentErrorFrames <= 1);
  assert.ok(Math.abs(s1.currentTimeSec - 19.9) < 0.01);

  const fwd = sync.stepFrame(1);
  const back = sync.stepFrame(-1);
  assert.equal(fwd.alignmentErrorFrames, 0);
  assert.equal(back.alignmentErrorFrames, 0);
  assert.equal(back.frameA, s1.frameA);

  // Ambiguous mapping (VFR, mismatched FPS, or plain non-editable video) disables partial accept
  const vfrSync = new DualTakeSyncController({
    versionA: { id: 'v1', fps: 25, durationSec: 10, vfr: true },
    versionB: { id: 'v2', fps: 25, durationSec: 10, vfr: false },
  });
  assert.equal(vfrSync.compatibility.partialAcceptAllowed, false);
  assert.ok(vfrSync.compatibility.reason.includes('VFR'));

  const plainMp4 = new DualTakeSyncController({
    versionA: { id: 'v1', fps: 25, durationSec: 10, vfr: false },
    versionB: { id: 'v2', fps: 25, durationSec: 10, vfr: false },
    editableProject: false,
  });
  assert.equal(plainMp4.compatibility.partialAcceptAllowed, false);
});

test('partial accept preserves other shots/camera/audio, supports surgical undo keeping unrelated edits, rejects stale baseline, and gates diagnostic overlays', () => {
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
  const baselineDigest = computeShotBaselineDigest(project.shots[1]);
  const selection = { shotId: 'shot_2' };
  const candidate = {
    expectedBaselineDigest: baselineDigest,
    candidateRevision: 'm2-repaired',
    motionData: { gripOffsetMm: 2 },
  };

  // 1. Reject leaves original unchanged
  const rejected = rejectCandidate(project);
  assert.deepEqual(rejected, project);

  // 2. Accept updates ONLY shot_2; other shots, locked camera, and audio unchanged!
  const accepted = acceptCandidateForSelectedShot({ project, selection, candidate });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.project.shots[1].motionRevision, 'm2-repaired');
  assert.deepEqual(accepted.project.shots[0], project.shots[0]);
  assert.deepEqual(accepted.project.shots[2], project.shots[2]);
  assert.deepEqual(accepted.project.camera, project.camera);
  assert.deepEqual(accepted.project.audio, project.audio);

  // 3. Make an unrelated edit to shot_3, THEN undo shot_2 accept -> shot_2 restored AND shot_3 edit preserved!
  const withUnrelatedEdit = structuredClone(accepted.project);
  withUnrelatedEdit.shots[2].motionRevision = 'm3-unrelated-edit';
  const undone = undoPartialAccept(withUnrelatedEdit, accepted.undoRecord);
  assert.equal(undone.ok, true);
  assert.equal(undone.project.shots[1].motionRevision, 'm1');
  assert.equal(undone.project.shots[2].motionRevision, 'm3-unrelated-edit', 'unrelated edits must survive surgical undo');

  // 4. Stale baseline blocks silent overwrite!
  const staleRes = acceptCandidateForSelectedShot({
    project: accepted.project, // shot_2 already changed to m2-repaired!
    selection,
    candidate, // still expects m1 digest!
  });
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.code, 'stale_baseline');

  // 5. Frame-aligned diagnostic overlay checks version & fps strictly!
  const diagFixture = {
    projectVersion: 'rev-10',
    fps: 25,
    overlays: [
      {
        frame: 490,
        timeSec: 19.6,
        supportStates: { rig_compact: { foot_l: 'flat_stance' } },
        estimatedComByRig: { rig_compact: { position: [0, 0.65, 0], evidenceSource: 'estimated_com' } },
        markers: [{ kind: 'grasp_offset', rigId: 'rig_compact', jointId: 'wrist_r', value: 0.047, unit: 'm', evidenceSource: 'proxy_geometry' }],
      },
    ],
  };

  const okOverlay = resolveDiagnosticOverlayAtFrame({ diagnosticBundle: diagFixture, frame: 490, expectedProjectVersion: 'rev-10', expectedFps: 25 });
  assert.equal(okOverlay.visible, true);
  assert.deepEqual(okOverlay.dataSources, ['estimated_com', 'proxy_geometry']);

  assert.equal(
    resolveDiagnosticOverlayAtFrame({ diagnosticBundle: null, frame: 490, expectedProjectVersion: 'rev-10', expectedFps: 25 }).visible,
    false,
  );
  assert.equal(
    resolveDiagnosticOverlayAtFrame({ diagnosticBundle: diagFixture, frame: 490, expectedProjectVersion: 'rev-11', expectedFps: 25 }).visible,
    false,
  );
  assert.equal(
    resolveDiagnosticOverlayAtFrame({ diagnosticBundle: diagFixture, frame: 490, expectedProjectVersion: 'rev-10', expectedFps: 30 }).visible,
    false,
  );
});
