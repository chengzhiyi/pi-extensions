import assert from 'node:assert/strict';
import test from 'node:test';
import { retargetMotionClip, type RetargetSourceClipInput } from '../src/contract/retarget.ts';
import { createNeutralBipedContactScene } from '../src/contract/animation-samples.ts';

function makeWalkAndHoldSource(): RetargetSourceClipInput {
  const compactScene = createNeutralBipedContactScene({ proportion: 'compact', includeContactIk: true });
  const srcRig = compactScene.animation!.rigs[0]!;
  const srcClip = compactScene.animation!.clips![0]!;
  const fps = 25;
  const sampledFrames = [];
  for (let f = 0; f < 30; f++) {
    const t = f / fps;
    const z = f * 0.015;
    sampledFrames.push({
      frame: f,
      timeSec: t,
      pelvisPosM: [0, 0.56, z] as [number, number, number],
      leftFootPosM: [-0.08, 0, f <= 15 ? 0.05 : 0.05 + (f - 15) * 0.02] as [number, number, number],
      rightFootPosM: [0.08, f <= 15 ? 0.04 : 0, f <= 15 ? f * 0.018 : 0.27] as [number, number, number],
      leftWristPosM: [-0.14, 0.82, z + 0.24] as [number, number, number],
      rightWristPosM: [0.14, 0.82, z + 0.24] as [number, number, number],
    });
  }
  return {
    id: 'src_walk_hold',
    rig: srcRig,
    clip: srcClip,
    fps,
    contactWindows: [
      { id: 'stance_l', kind: 'foot_flat', side: 'left', startFrame: 0, endFrame: 14, groundY: 0 },
      { id: 'stance_r', kind: 'foot_flat', side: 'right', startFrame: 16, endFrame: 29, groundY: 0 },
      { id: 'hold_l', kind: 'hand_hold', side: 'left', startFrame: 5, endFrame: 25, targetWorldPosM: [-0.18, 1.15, 0.34] },
      { id: 'hold_r', kind: 'hand_hold', side: 'right', startFrame: 5, endFrame: 25, targetWorldPosM: [0.18, 1.15, 0.34] },
    ],
    sampledFrames,
  };
}

test('retargets walk and two-hand hold across >= 20% leg/arm difference preserving target bone length, <=1% foot drift, <=1cm grip, and source digest', () => {
  const source = makeWalkAndHoldSource();
  const sourceSnapshot = JSON.stringify(source);
  const tallRig = createNeutralBipedContactScene({ proportion: 'tall', includeContactIk: true }).animation!.rigs[0]!;

  const res = retargetMotionClip(source, tallRig);

  assert.equal(JSON.stringify(source), sourceSnapshot, 'source clip must never be mutated');
  assert.equal(res.ok, true);
  assert.ok(res.legScaleRatio >= 1.2 && res.armScaleRatio >= 1.2, 'limb proportions differ by >= 20%');
  assert.equal(res.durationSec, source.clip.endTime - source.clip.startTime);
  assert.ok(res.maxBoneLengthDriftM <= 0.001, 'target bone lengths strictly preserved');
  assert.ok(res.maxFootFlatDriftLegRatio <= 0.01, `foot drift ratio ${res.maxFootFlatDriftLegRatio} > 1%`);
  assert.ok(res.maxHoldGripErrorM <= 0.01, `hold grip error ${res.maxHoldGripErrorM}m > 1 cm`);
  assert.equal(res.contactsVerified, true);
  assert.equal(res.motionQa.coverage.bone_length.anomalyCount, 0);

  // Undo snapshot cleanly restores pre-retarget scene
  const dummyScene = { clipId: 'original', version: 1 };
  const snap = res.createUndoSnapshot(dummyScene);
  dummyScene.clipId = res.targetClip.id;
  assert.deepEqual(snap.undo(), { clipId: 'original', version: 1 });
});

test('pinpoints L/R naming ambiguity, missing critical joint, unreachable target without stretching, and unverified no-contact clips', () => {
  const source = makeWalkAndHoldSource();
  const tallRig = createNeutralBipedContactScene({ proportion: 'tall', includeContactIk: true }).animation!.rigs[0]!;

  // 1. Ambiguous L/R joint name resolved via manualMappingOverrides
  const ambiguousSource = structuredClone(source);
  ambiguousSource.rig.joints.push({ id: 'Arm_1', parentId: 'chest', restPosition: [0.1, 0, 0] });
  const ambRes = retargetMotionClip(ambiguousSource, tallRig);
  assert.equal(ambRes.ok, false);
  assert.equal(ambRes.ambiguousMappings[0]?.jointOrContactId, 'Arm_1');

  const fixedRes = retargetMotionClip(ambiguousSource, tallRig, {
    manualMappingOverrides: { Arm_1: 'shoulder_r' },
  });
  assert.equal(fixedRes.ambiguousMappings.length, 0);

  // 2. Missing critical joint on target rig
  const brokenTarget = structuredClone(tallRig);
  brokenTarget.joints = brokenTarget.joints.filter((j) => j.slot !== 'knee_r');
  const missingRes = retargetMotionClip(source, brokenTarget);
  assert.equal(missingRes.ok, false);
  assert.ok(missingRes.missingCriticalJoints.some((m) => m.jointOrContactId === 'knee_r'));

  // 3. Unreachable contact reports residual WITHOUT stretching bones
  const farRes = retargetMotionClip(source, tallRig, {
    targetContactOverrides: { hold_r: [0.18, 1.15, 2.5] },
  });
  assert.equal(farRes.ok, false);
  assert.ok(farRes.unreachableContacts.some((u) => u.jointOrContactId === 'hold_r' && (u.residualM ?? 0) > 1.0));
  assert.ok(farRes.maxBoneLengthDriftM <= 0.001, 'unreachable target must NEVER stretch bones');

  // 4. Clip without contact tags explicitly reports contactsVerified: false
  const noContacts = retargetMotionClip({ ...source, contactWindows: undefined }, tallRig);
  assert.equal(noContacts.contactsVerified, false);
});
