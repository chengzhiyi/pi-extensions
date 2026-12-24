import assert from 'node:assert/strict';
import test from 'node:test';
import { runFallRecoverySimulation } from '../src/contract/fall-recover.ts';
import { createNeutralBipedContactScene } from '../src/contract/animation-samples.ts';
import { getActivePhysicsWorldCount } from '../src/contract/physics-runtime.ts';

test('weak push recovers without fall while strong push falls, contacts ground, braces, tucks, shifts CoM, unloads, and holds stable >= 1s', () => {
  const rig = createNeutralBipedContactScene({ proportion: 'compact' }).animation!.rigs[0]!;

  // Weak push stays standing
  const weak = runFallRecoverySimulation(rig, {
    pushImpulseNs: [0, 0, -10],
    durationSec: 2.5,
  });
  assert.equal(weak.ok, true);
  assert.equal(weak.fell, false);
  assert.equal(weak.outcome, 'recovered_without_fall');

  // Strong push falls with real physics ground contact & completes ordered recovery + >= 1s stability
  const strong = runFallRecoverySimulation(rig, {
    pushImpulseNs: [0, 0, -52],
    durationSec: 5.0,
  });
  assert.equal(strong.ok, true);
  assert.equal(strong.fell, true);
  assert.equal(strong.outcome, 'recovered_from_fall');
  assert.equal(strong.orderedStagesVerified, true, 'must strictly traverse brace -> leg_tuck -> com_shift -> hand_unload -> standing_recovered');
  assert.ok(strong.postRecoveryStableDurationSec >= 1.0, `post-recovery stability ${strong.postRecoveryStableDurationSec}s < 1.0s`);
  assert.ok(strong.recoveryDurationSec !== null && strong.recoveryDurationSec > 0.5);
  assert.ok(strong.frames.some((f) => f.realGroundContact), 'ground contact must come from real physics sampling');
  assert.ok(strong.maxRootStepJumpM < 0.12, `no root teleport allowed (max jump=${strong.maxRootStepJumpM}m)`);
  assert.equal(getActivePhysicsWorldCount(), 0);
});

test('missing support, locked joints, and explicit abort terminate cleanly without infinite retry and replay deterministically', () => {
  const rig = createNeutralBipedContactScene({ proportion: 'compact' }).animation!.rigs[0]!;

  const noSupport = runFallRecoverySimulation(rig, {
    pushImpulseNs: [0, 0, -52],
    supportAvailable: false,
    durationSec: 3.0,
  });
  assert.equal(noSupport.outcome, 'blocked');
  assert.ok(noSupport.failureReason?.includes('missing_ground_support'));

  const lockedKnees = runFallRecoverySimulation(rig, {
    pushImpulseNs: [0, 0, -52],
    lockedJoints: ['knee_l', 'knee_r'],
    durationSec: 3.0,
  });
  assert.equal(lockedKnees.outcome, 'blocked');
  assert.ok(lockedKnees.failureReason?.includes('locked_recovery_joints'));

  const abortedA = runFallRecoverySimulation(rig, {
    pushImpulseNs: [0, 0, -52],
    abortAtSec: 1.1,
    durationSec: 3.0,
  });
  const abortedB = runFallRecoverySimulation(rig, {
    pushImpulseNs: [0, 0, -52],
    abortAtSec: 1.1,
    durationSec: 3.0,
  });
  assert.equal(abortedA.outcome, 'aborted');
  assert.deepEqual(abortedA.transitions, abortedB.transitions, 'aborted replay is deterministic');
  assert.equal(getActivePhysicsWorldCount(), 0);
});
