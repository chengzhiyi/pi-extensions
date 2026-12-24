import assert from 'node:assert/strict';
import test from 'node:test';
import {
  runLoadedWalkComparison,
  runLoadTransferSimulation,
} from '../src/contract/load-transfer.ts';
import { createNeutralBipedContactScene } from '../src/contract/animation-samples.ts';
import { getActivePhysicsWorldCount } from '../src/contract/physics-runtime.ts';

test('light, heavy, and overload tiers show delayed heavy lift, unliftable overload, <= 1 cm hold grip gap, and clean release', () => {
  const rig = createNeutralBipedContactScene({ proportion: 'tall' }).animation!.rigs[0]!;
  const maxLiftForceN = 200;

  const light = runLoadTransferSimulation(rig, { boxMassKg: 3.5, maxLiftForceN, loadFeedbackEnabled: true });
  const heavy = runLoadTransferSimulation(rig, { boxMassKg: 15.0, maxLiftForceN, loadFeedbackEnabled: true });
  const overload = runLoadTransferSimulation(rig, { boxMassKg: 35.0, maxLiftForceN, loadFeedbackEnabled: true });

  assert.equal(light.ok && heavy.ok && overload.ok, true);
  assert.equal(light.driveMode, 'bidirectional_force');
  assert.equal(light.liftedOff, true, 'light box must lift');
  assert.equal(heavy.liftedOff, true, 'heavy box must lift');
  assert.equal(overload.liftedOff, false, 'overload box must NOT lift');
  assert.ok(overload.failureReason?.includes('overload_exceeds_force_cap'));

  assert.ok(
    (heavy.liftoffTimeSec ?? 0) > (light.liftoffTimeSec ?? 0),
    `heavy liftoff (${heavy.liftoffTimeSec}s) must be later than light (${light.liftoffTimeSec}s)`,
  );
  assert.ok(heavy.peakEffortForceN > light.peakEffortForceN);
  assert.ok(light.maxHoldGripGapM <= 0.01, `light hold grip gap ${light.maxHoldGripGapM}m > 1 cm`);
  assert.ok(heavy.maxHoldGripGapM <= 0.01, `heavy hold grip gap ${heavy.maxHoldGripGapM}m > 1 cm`);
  assert.equal(light.boxTeleported, false);
  assert.equal(overload.boxTeleported, false);

  // Release inherits velocity and lands back on ground with constraint cleared
  assert.ok((light.releaseInheritedVxMps ?? 0) > 0.25, `released box must inherit carry velocity (got ${light.releaseInheritedVxMps})`);
  assert.equal(light.landedAfterRelease, true, 'released box must fall and land on ground');
  const postReleaseFrame = light.frames[light.frames.length - 1]!;
  assert.equal(postReleaseFrame.graspConstraintActive, false);
  assert.equal(getActivePhysicsWorldCount(), 0);
});

test('disabling load feedback proves body posture and reaction respond to load; loaded walk differs between light and heavy', () => {
  const rig = createNeutralBipedContactScene({ proportion: 'tall' }).animation!.rigs[0]!;
  const withFb = runLoadTransferSimulation(rig, { boxMassKg: 15.0, maxLiftForceN: 200, loadFeedbackEnabled: true });
  const noFb = runLoadTransferSimulation(rig, { boxMassKg: 15.0, maxLiftForceN: 200, loadFeedbackEnabled: false });

  assert.equal(noFb.driveMode, 'unidirectional_kinematic');
  assert.equal(noFb.peakCharacterReactionForceN, 0);
  assert.ok(withFb.peakCharacterReactionForceN > 100);
  assert.ok(
    withFb.peakTorsoLeanRad > noFb.peakTorsoLeanRad + 0.1,
    `load feedback must visibly increase lean (${withFb.peakTorsoLeanRad} vs ${noFb.peakTorsoLeanRad})`,
  );

  const walkCmp = runLoadedWalkComparison(rig);
  assert.ok(walkCmp.strideDeltaM < 0, `heavy carry stride (${walkCmp.heavy.meanStrideM}) must shorten vs light (${walkCmp.light.meanStrideM})`);
  assert.ok(walkCmp.forwardLeanDeltaRad > 0.05);
  assert.ok(walkCmp.liftoffDelaySec > 0);
  assert.equal(getActivePhysicsWorldCount(), 0);
});
