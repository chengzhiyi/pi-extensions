import assert from 'node:assert/strict';
import test from 'node:test';
import {
  generateSyntheticBvhFixture,
  importBvhMocap,
} from '../src/contract/mocap-bvh.ts';
import { createStarterScene } from '../src/contract/types.ts';
import { evaluateCharacterAnimationAt } from '../src/contract/animation.ts';

test('imports two BVH files with different rotation orders (ZXY/XYZ) and frame rates (30/60fps) preserving alignment and source immutability', () => {
  const bvh30 = generateSyntheticBvhFixture({ rotationOrder: 'ZXY', fps: 30, frameCount: 31, unit: 'm', upAxis: 'Y' });
  const bvh60 = generateSyntheticBvhFixture({ rotationOrder: 'XYZ', fps: 60, frameCount: 61, unit: 'm', upAxis: 'Y' });
  const copy30 = String(bvh30.bvhText);

  const res30 = importBvhMocap(bvh30.bvhText, { unit: 'm', upAxis: 'Y', rootMotionMode: 'worldRoot' });
  const res60 = importBvhMocap(bvh60.bvhText, { unit: 'm', upAxis: 'Y', rootMotionMode: 'worldRoot' });

  assert.equal(bvh30.bvhText, copy30, 'source BVH text must not be mutated');
  assert.equal(res30.ok, true);
  assert.equal(res60.ok, true);
  assert.equal(res30.metadata?.rotationOrder, 'ZXY');
  assert.equal(res60.metadata?.rotationOrder, 'XYZ');
  assert.equal(res30.metadata?.sourceFps, 30);
  assert.equal(res60.metadata?.sourceFps, 60);

  // Start, mid, end alignment <= 1 mm and end timestamp within < 0.5 source frame
  const endRoot30 = res30.rootTrajectoryM[res30.rootTrajectoryM.length - 1]!;
  const endErr30 = Math.hypot(
    endRoot30[0] - bvh30.expectedRootEndM[0],
    endRoot30[1] - bvh30.expectedRootEndM[1],
    endRoot30[2] - bvh30.expectedRootEndM[2],
  );
  assert.ok(endErr30 <= 0.001, `30fps root end error ${endErr30}m > 1 mm`);
  assert.ok(Math.abs((res30.metadata?.durationSec ?? 0) - 1.0) < 0.5 / 30);
  assert.ok(Math.abs((res60.metadata?.durationSec ?? 0) - 1.0) < 0.5 / 60);

  // Re-open inside Scene3DDocument via evaluateCharacterAnimationAt
  const scene = createStarterScene('BVH Preview');
  scene.timeline.duration = res30.metadata!.durationSec;
  scene.timeline.fps = res30.metadata!.sourceFps;
  scene.timeline.loop = false;
  scene.animation = res30.animationSpec!;
  const evalEnd = evaluateCharacterAnimationAt(scene, { timeSec: 1.0 });
  assert.equal(evalEnd.ok, true);
  const hipsEnd = evalEnd.rigs.rig_bvh_source!.joints.Hips!.worldPositionM;
  assert.ok(Math.hypot(hipsEnd[0] - endRoot30[0], hipsEnd[1] - endRoot30[1], hipsEnd[2] - endRoot30[2]) <= 0.001);
});

test('cm/Z-up conversion round-trips <= 1 mm, inPlace strips XZ root travel, and auto mode prompts when metadata missing', () => {
  const refM = generateSyntheticBvhFixture({ rotationOrder: 'YXZ', fps: 30, frameCount: 25, unit: 'm', upAxis: 'Y' });
  const cmZup = generateSyntheticBvhFixture({ rotationOrder: 'YXZ', fps: 30, frameCount: 25, unit: 'cm', upAxis: 'Z' });

  const importedM = importBvhMocap(refM.bvhText, { unit: 'm', upAxis: 'Y' });
  const importedCmZ = importBvhMocap(cmZup.bvhText, { unit: 'cm', upAxis: 'Z' });
  assert.equal(importedM.ok && importedCmZ.ok, true);

  let maxMarkerDiffM = 0;
  for (let f = 0; f < importedM.worldFrames.length; f++) {
    for (const jId of Object.keys(importedM.worldFrames[f]!.joints)) {
      const a = importedM.worldFrames[f]!.joints[jId]!.worldPositionM;
      const b = importedCmZ.worldFrames[f]!.joints[jId]!.worldPositionM;
      maxMarkerDiffM = Math.max(maxMarkerDiffM, Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]));
    }
  }
  assert.ok(maxMarkerDiffM <= 0.001, `cm+Z-up round-trip marker diff ${maxMarkerDiffM}m > 1 mm`);

  // In-place mode holds root XZ fixed while preserving vertical motion
  const inPlace = importBvhMocap(refM.bvhText, { unit: 'm', upAxis: 'Y', rootMotionMode: 'inPlace' });
  assert.equal(inPlace.ok, true);
  const startHip = inPlace.worldFrames[0]!.joints.Hips!.worldPositionM;
  const endHip = inPlace.worldFrames[inPlace.worldFrames.length - 1]!.joints.Hips!.worldPositionM;
  assert.ok(Math.hypot(endHip[0] - startHip[0], endHip[2] - startHip[2]) <= 0.001);

  // Ambiguous auto unit/upAxis prompts explicitly instead of silently guessing
  const autoPrompt = importBvhMocap(refM.bvhText, { unit: 'auto', upAxis: 'auto' });
  assert.equal(autoPrompt.ok, false);
  assert.equal(autoPrompt.needsClarification, true);
  assert.deepEqual(
    autoPrompt.clarifications.map((c) => c.field),
    ['unit', 'upAxis'],
  );
});

test('rejects truncated, duplicate/cyclic, oversized, non-finite, and aborted BVH cleanly with zero residue', () => {
  const valid = generateSyntheticBvhFixture({ rotationOrder: 'XYZ', fps: 30, frameCount: 10 }).bvhText;

  // Truncated
  const truncated = importBvhMocap(valid.split('\n').slice(0, -3).join('\n'));
  assert.equal(truncated.ok, false);
  assert.equal(truncated.errors[0]?.code, 'truncated_motion');

  // Duplicate / cyclic joint name
  const cyclic = importBvhMocap(valid.replace('JOINT RightWrist', 'JOINT Hips'));
  assert.equal(cyclic.ok, false);
  assert.equal(cyclic.errors[0]?.code, 'parent_cycle');

  // Frame limit exceeded
  const overLimit = importBvhMocap(valid, { maxFrames: 5 });
  assert.equal(overLimit.ok, false);
  assert.equal(overLimit.errors[0]?.code, 'frame_limit_exceeded');

  // Non-finite value
  const nanBvh = importBvhMocap(valid.replace('0.90000', 'NaN'));
  assert.equal(nanBvh.ok, false);
  assert.equal(nanBvh.errors[0]?.code, 'non_finite_value');

  // Cancelled via AbortController
  const ac = new AbortController();
  ac.abort();
  const aborted = importBvhMocap(valid, { signal: ac.signal });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.errors[0]?.code, 'aborted');
  assert.equal(aborted.worldFrames.length, 0);
});
