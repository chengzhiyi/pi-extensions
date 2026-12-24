import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeCompositeCenterOfMass,
  computeDynamicCapturePointXZ,
  computeSupportOverflowDistanceM,
  computeSupportPolygonXZ,
  runBalanceFeedbackSimulation,
  runThreeTierBalanceComparison,
} from '../src/contract/body-balance.ts';
import { createNeutralBipedContactScene } from '../src/contract/animation-samples.ts';
import { getActivePhysicsWorldCount } from '../src/contract/physics-runtime.ts';

test('hand-verifiable CoM and support polygon match exact math <= 1 mm, report missing-mass fallback, and skip static rule while airborne', () => {
  // Exact hand-calculated fixture: 2 kg at (0, 1, 0) + 6 kg at (0.4, 0.2, 0.8) => CoM = (0.3, 0.4, 0.6)
  const com = computeCompositeCenterOfMass([
    { id: 'upper', position: [0, 1.0, 0], velocity: [0, 0, 0], massKg: 2 },
    { id: 'lower', position: [0.4, 0.2, 0.8], velocity: [0.4, 0, 0], massKg: 6 },
  ]);
  assert.equal(com.massSource, 'explicit_segment_mass');
  assert.ok(Math.hypot(com.com[0] - 0.3, com.com[1] - 0.4, com.com[2] - 0.6) <= 0.001);
  assert.ok(Math.abs(com.comVelocity[0] - 0.3) <= 1e-6);

  // Missing mass triggers explicit fallback disclosure
  const fallbackCom = computeCompositeCenterOfMass([
    { id: 'a', position: [0, 1, 0] },
    { id: 'b', position: [0.2, 1, 0], massKg: 5 },
  ]);
  assert.equal(fallbackCom.massSource, 'estimated_uniform_fallback');
  assert.deepEqual(fallbackCom.missingMassSegmentIds, ['a']);

  // Support polygon square [-0.1, 0.1] x [-0.1, 0.1]: inside = 0, point (0.25, 0) = exactly 0.15 m outside
  const poly = computeSupportPolygonXZ([
    [-0.1, -0.1],
    [0.1, -0.1],
    [0.1, 0.1],
    [-0.1, 0.1],
  ]);
  assert.equal(poly.applicable, true);
  assert.equal(computeSupportOverflowDistanceM([0, 0], poly), 0);
  assert.ok(Math.abs(computeSupportOverflowDistanceM([0.25, 0], poly) - 0.15) <= 0.001);

  // Airborne never applies static support criterion
  const airbornePoly = computeSupportPolygonXZ([[-0.1, 0], [0.1, 0]], 'airborne_run');
  assert.equal(airbornePoly.applicable, false);
  assert.equal(computeSupportOverflowDistanceM([0.5, 0.5], airbornePoly), 0);

  // Dynamic capture point shifts forward along velocity
  const xcom = computeDynamicCapturePointXZ([0, 0.9, 0], [0.5, 0, 0]);
  assert.ok(xcom[0] > 0.1);
});

test('three-tier lateral push ON vs OFF improves overflow RMS on both recoverable tiers and flags instability on excessive push', () => {
  const scene = createNeutralBipedContactScene({ proportion: 'compact', includeContactIk: true });
  const rig = scene.animation!.rigs[0]!;
  const comparisons = runThreeTierBalanceComparison(rig);

  assert.equal(comparisons.length, 3);
  const mild = comparisons[0]!;
  const moderate = comparisons[1]!;
  const excessive = comparisons[2]!;

  assert.equal(mild.off.ok && mild.on.ok, true);
  assert.equal(mild.overflowRmsImproved, true, `mild tier overflow RMS must improve (off=${mild.off.overflowRmsM}, on=${mild.on.overflowRmsM})`);
  assert.equal(moderate.overflowRmsImproved, true, `moderate tier overflow RMS must improve (off=${moderate.off.overflowRmsM}, on=${moderate.on.overflowRmsM})`);
  assert.equal(mild.on.unstable, false);
  assert.equal(moderate.on.unstable, false);
  assert.ok(Number.isFinite(mild.sideEffects.headAccelRmsDeltaMps2));
  assert.ok(mild.sideEffects.peakBalanceForceN > 0);

  // Excessive push exceeds capacity -> explicit instability without freezing or teleporting!
  assert.equal(excessive.on.unstable, true, 'excessive push must report explicit instability');
  assert.equal(excessive.on.frozenOrTeleported, false, 'must not freeze or teleport under excessive push');
  assert.equal(excessive.on.hasNonFinite, false);
  assert.equal(getActivePhysicsWorldCount(), 0);
});

test('double-stance to single-stance shift distinguishes planned support, actual contacts, and preserves no-feedback mode', () => {
  const scene = createNeutralBipedContactScene({ proportion: 'tall', includeContactIk: true });
  const rig = scene.animation!.rigs[0]!;

  const shiftReport = runBalanceFeedbackSimulation(rig, {
    feedbackEnabled: true,
    stancePlan: 'double_to_single_left',
    singleStanceSwitchSec: 0.5,
    pushTimeSec: 0.6,
    pushImpulseNs: [10, 0, 0],
    durationSec: 1.4,
  });

  assert.equal(shiftReport.ok, true);
  const early = shiftReport.frames[3]!;
  const late = shiftReport.frames[shiftReport.frames.length - 5]!;
  assert.equal(early.plannedSupport, 'double_stance');
  assert.deepEqual(early.actualContactFeet, ['left', 'right']);
  assert.equal(late.plannedSupport, 'single_left');
  assert.deepEqual(late.actualContactFeet, ['left']);

  // Legacy feedback-OFF mode runs cleanly with zero applied balance force
  const offReport = runBalanceFeedbackSimulation(rig, {
    feedbackEnabled: false,
    stancePlan: 'double_stance',
    durationSec: 0.8,
  });
  assert.equal(offReport.ok, true);
  assert.equal(offReport.peakBalanceForceN, 0);
  assert.equal(getActivePhysicsWorldCount(), 0);
});
