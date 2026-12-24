import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getJointMotorCapabilityTable,
  runSingleAxisElbowMotorTest,
  runTwoLinkArmMotorChainTest,
} from '../src/contract/joint-motors.ts';
import { getActivePhysicsWorldCount } from '../src/contract/physics-runtime.ts';

test('single-axis elbow 0->45 deg step converges within <= 3 deg at 1s and stays parent-rotation invariant', () => {
  const unrotated = runSingleAxisElbowMotorTest({
    durationSec: 1.0,
    targetAngleDeg: 45,
    stiffness: 22,
    damping: 3.2,
    maxTorqueNm: 18,
    gravity: [0, 0, 0], // isolate pure step accuracy first, then also test under gravity!
  });
  assert.equal(unrotated.ok, true);
  assert.ok(unrotated.finalErrorDeg <= 3.0, `zero-gravity step error ${unrotated.finalErrorDeg}deg > 3 deg`);
  assert.ok(unrotated.peakTorqueNm > 0 && unrotated.peakTorqueNm <= 18 + 1e-4);
  assert.ok(unrotated.peakImpulseNms > 0);

  // Under full Earth gravity AND rotated parent upper arm (35 deg yaw + 20 deg roll)
  const underGravityRotatedParent = runSingleAxisElbowMotorTest({
    durationSec: 1.2,
    parentRotationDeg: [0, 35, 20],
    targetAngleDeg: 45,
    stiffness: 42,
    damping: 4.5,
    maxTorqueNm: 24,
    gravity: [0, -9.81, 0],
  });
  assert.equal(underGravityRotatedParent.ok, true);
  assert.ok(
    underGravityRotatedParent.finalErrorDeg <= 3.0,
    `gravity + rotated parent error ${underGravityRotatedParent.finalErrorDeg}deg > 3 deg`,
  );
  assert.equal(getActivePhysicsWorldCount(), 0);
});

test('out-of-limit command and obstacle block clamp torque, report saturation/limit, and recover when obstacle clears', () => {
  // 1. Out-of-limit target angle with low torque cap -> triggers both saturation and joint limit
  const overLimit = runSingleAxisElbowMotorTest({
    durationSec: 1.0,
    targetAngleDeg: 165,
    limitsDeg: [-10, 110],
    stiffness: 40,
    damping: 3.5,
    maxTorqueNm: 10,
    gravity: [0, 0, 0],
  });
  assert.equal(overLimit.ok, true);
  assert.equal(overLimit.everSaturated, true, 'command exceeding maxTorque must report saturation');
  assert.ok(overLimit.peakTorqueNm <= 10 + 1e-4, 'applied torque must never exceed configured maxTorque');
  assert.equal(overLimit.everLimitClamped, true, 'must clamp at joint limit');
  assert.ok(overLimit.finalAngleDeg <= 113, `angle should stay near 110 deg limit, got ${overLimit.finalAngleDeg}`);

  // 2. Obstacle placed right in front of the forearm sweep, then removed at t = 0.8s
  // Forearm hangs along -Y from elbow at [0, 1.1, 0]; rotating +X swings distal tip toward -Z!
  const blockedThenCleared = runSingleAxisElbowMotorTest({
    durationSec: 2.0,
    targetAngleDeg: 60,
    stiffness: 25,
    damping: 3.0,
    maxTorqueNm: 8,
    gravity: [0, 0, 0],
    obstacle: {
      position: [0, 0.96, -0.075],
      halfExtents: [0.14, 0.14, 0.03],
      removeAtSec: 0.9,
    },
  });
  assert.equal(blockedThenCleared.ok, true);
  assert.ok(blockedThenCleared.peakTorqueNm <= 8 + 1e-4, 'torque strictly clamped during obstacle block');
  // Mid-block (around t=0.6s) angle is arrested well below 60 deg; after removal (t=2.0s) it recovers close to 60 deg
  const midSample = blockedThenCleared.samples.find((s) => s.timeSec >= 0.6)!;
  assert.ok(midSample.angleDeg < 45, `obstacle should impede swing at t=0.6s (got ${midSample.angleDeg} deg)`);
  assert.ok(
    blockedThenCleared.finalErrorDeg <= 4.0,
    `arm should recover to 60 deg after obstacle removal (final=${blockedThenCleared.finalAngleDeg} deg)`,
  );
});

test('disabling motor lets forearm swing freely under gravity without transform overwrites', () => {
  // Start rotated horizontally (parent tilted 85 deg) with motor OFF so gravity swings forearm down!
  const passive = runSingleAxisElbowMotorTest({
    durationSec: 1.0,
    parentRotationDeg: [85, 0, 0],
    targetAngleDeg: 45,
    motorEnabled: false,
    gravity: [0, -9.81, 0],
  });
  assert.equal(passive.ok, true);
  assert.equal(passive.peakTorqueNm, 0, 'disabled motor applies 0 torque');
  const maxSwing = Math.max(...passive.samples.map((s) => Math.abs(s.angleDeg)));
  assert.ok(maxSwing > 10, `disabled motor forearm must swing under gravity (maxSwing=${maxSwing} deg)`);
});

test('two-link arm chain and two fixed timesteps (1/120s and 1/240s) stay finite, deterministic, and report backend capabilities', () => {
  const chain120 = runTwoLinkArmMotorChainTest({ fixedDt: 1 / 120, shoulderTargetDeg: 35, elbowTargetDeg: 45 });
  const chain240 = runTwoLinkArmMotorChainTest({ fixedDt: 1 / 240, shoulderTargetDeg: 35, elbowTargetDeg: 45 });
  const chain120Repeat = runTwoLinkArmMotorChainTest({ fixedDt: 1 / 120, shoulderTargetDeg: 35, elbowTargetDeg: 45 });

  assert.equal(chain120.ok, true);
  assert.equal(chain240.ok, true);
  assert.equal(chain120.hasNonFinite, false);
  assert.equal(chain240.hasNonFinite, false);
  assert.equal(chain120.shoulderFinalDeg, chain120Repeat.shoulderFinalDeg);
  assert.equal(chain120.elbowFinalDeg, chain120Repeat.elbowFinalDeg);
  assert.ok(chain120.shoulderErrorDeg <= 5, `shoulder err ${chain120.shoulderErrorDeg}`);
  assert.ok(chain120.elbowErrorDeg <= 5, `elbow err ${chain120.elbowErrorDeg}`);
  assert.ok(chain240.shoulderErrorDeg <= 5);
  assert.ok(chain240.elbowErrorDeg <= 5);

  const capTable = getJointMotorCapabilityTable();
  assert.equal(capTable.length, 3);
  assert.equal(capTable.find((r) => r.jointKind === 'revolute')?.motorSupported, true);
  assert.equal(getActivePhysicsWorldCount(), 0);
});
