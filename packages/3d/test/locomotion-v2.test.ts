import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createStandardLocomotionRoutePlan,
  evaluateLocomotionV2,
} from '../src/contract/locomotion-v2.ts';
import { createNeutralBipedContactScene } from '../src/contract/animation-samples.ts';

test('single start/walk/jog/turn/hard-stop route reproduces on two proportions with walk support, jog airborne frames, <=1% leg drift, and zero stretch', () => {
  const plan = createStandardLocomotionRoutePlan({ balanceFeedbackEnabled: true, fps: 25 });
  for (const prop of ['compact', 'tall'] as const) {
    const rig = createNeutralBipedContactScene({ proportion: prop }).animation!.rigs[0]!;
    const res = evaluateLocomotionV2(rig, plan);

    assert.equal(res.ok, true, `${prop} locomotion must pass bone & slip checks`);
    assert.equal(res.hasWalkSupportFrames, true, `${prop} walk must have grounded flat_stance support`);
    assert.ok(res.airborneFrameCount > 0, `${prop} jog must produce true airborne flight frames`);
    assert.ok(res.decelerationFrameCount > 0, `${prop} hard-stop must exhibit smooth deceleration`);
    assert.ok(
      res.maxFlatStanceDriftLegRatio <= 0.01 + 1e-6,
      `${prop} flat-stance drift ratio ${res.maxFlatStanceDriftLegRatio} exceeded 1% of leg length`,
    );
    assert.ok(res.maxLegBoneDriftM <= 0.001, `${prop} leg bone stretch ${res.maxLegBoneDriftM}m exceeded 1 mm`);
    assert.equal(res.motionQa.coverage.bone_length.anomalyCount, 0);
    assert.equal(res.motionQa.coverage.foot_slip.anomalyCount, 0);
  }
});

test('speed change measurably shifts stride/timing and identical replay produces identical footprint sequence', () => {
  const rig = createNeutralBipedContactScene({ proportion: 'tall' }).animation!.rigs[0]!;
  const slowPlan = createStandardLocomotionRoutePlan({ speedScale: 0.75 });
  const fastPlan = createStandardLocomotionRoutePlan({ speedScale: 1.35 });

  const slowA = evaluateLocomotionV2(rig, slowPlan);
  const slowB = evaluateLocomotionV2(rig, slowPlan);
  const fast = evaluateLocomotionV2(rig, fastPlan);

  assert.deepEqual(slowA.footprints, slowB.footprints, 'repeated identical input must produce identical footprint sequence');

  const meanStride = (fpsList: typeof slowA.footprints): number =>
    fpsList.reduce((acc, fp) => acc + fp.strideLengthM, 0) / Math.max(1, fpsList.length);
  assert.ok(
    meanStride(fast.footprints) > meanStride(slowA.footprints) + 0.04,
    `faster speed must measurably lengthen stride (${meanStride(fast.footprints)} vs ${meanStride(slowA.footprints)})`,
  );

  // Baseline (feedback OFF) vs Candidate (feedback ON) comparison produces distinct measurable forward lean
  const baseline = evaluateLocomotionV2(rig, createStandardLocomotionRoutePlan({ balanceFeedbackEnabled: false }));
  const candidate = evaluateLocomotionV2(rig, createStandardLocomotionRoutePlan({ balanceFeedbackEnabled: true }));
  const maxLeanBase = Math.max(...baseline.frames.map((f) => Math.abs(f.torsoForwardLeanRad)));
  const maxLeanCand = Math.max(...candidate.frames.map((f) => Math.abs(f.torsoForwardLeanRad)));
  assert.ok(maxLeanCand > maxLeanBase + 0.05);
});
