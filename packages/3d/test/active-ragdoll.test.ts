import assert from 'node:assert/strict';
import test from 'node:test';
import { runActiveRagdollSimulation } from '../src/contract/active-ragdoll.ts';
import { createNeutralBipedContactScene } from '../src/contract/animation-samples.ts';
import { getActivePhysicsWorldCount } from '../src/contract/physics-runtime.ts';
import { evaluateSceneAt } from '../src/contract/timeline.ts';

test('passive, active, and partial ragdoll modes show active RMS < passive RMS and disabled arm hangs under gravity', () => {
  const scene = createNeutralBipedContactScene({ proportion: 'compact', includeContactIk: true });
  const rig = scene.animation!.rigs[0]!;

  const targetAnglesDeg: Record<string, number | [number, number, number]> = {
    elbow_l: 65,
    elbow_r: 65,
    shoulder_l: [35, 0, 0],
    shoulder_r: [35, 0, 0],
  };

  const rootSupport = {
    enabled: true,
    stiffnessNPerM: 1200,
    dampingNsPerM: 160,
    maxForceN: 900,
    uprightStiffnessNmPerRad: 220,
    uprightDampingNmsPerRad: 30,
    maxUprightTorqueNm: 180,
  };

  const passive = runActiveRagdollSimulation(rig, {
    mode: 'passive',
    targetAnglesDeg,
    durationSec: 1.0,
    rootSupport,
  });
  const active = runActiveRagdollSimulation(rig, {
    mode: 'active',
    targetAnglesDeg,
    durationSec: 1.0,
    rootSupport,
  });
  const partial = runActiveRagdollSimulation(rig, {
    mode: 'partial',
    targetAnglesDeg,
    jointWeights: { elbow_r: 0, shoulder_r: 0, wrist_r: 0 },
    durationSec: 1.0,
    rootSupport,
  });

  assert.equal(passive.ok, true);
  assert.equal(active.ok, true);
  assert.equal(partial.ok, true);
  assert.ok(
    active.trackingAngleRmsDeg < passive.trackingAngleRmsDeg,
    `active RMS (${active.trackingAngleRmsDeg}) must be lower than passive RMS (${passive.trackingAngleRmsDeg})`,
  );
  assert.equal(partial.exportedJointWeights.joint_link_elbow_r, 0);
  assert.equal(partial.exportedJointWeights.joint_link_elbow_l, 1);

  // Disabled right elbow has much larger error / lower curl than actively driven left elbow
  const finalPartial = partial.frames[partial.frames.length - 1]!;
  const leftElbowDeg = (finalPartial.jointTelemetry.joint_link_elbow_l?.angleRad ?? 0) * (180 / Math.PI);
  const rightElbowDeg = (finalPartial.jointTelemetry.joint_link_elbow_r?.angleRad ?? 0) * (180 / Math.PI);
  assert.ok(leftElbowDeg > rightElbowDeg + 15, `active left elbow (${leftElbowDeg}deg) must track higher than disabled right elbow (${rightElbowDeg}deg)`);
  assert.equal(getActivePhysicsWorldCount(), 0);
});

test('lateral push produces measurable displacement, non-zero pose error, weak-push recovery, and strong-push explicit instability', () => {
  const scene = createNeutralBipedContactScene({ proportion: 'compact', includeContactIk: true });
  const rig = scene.animation!.rigs[0]!;
  const rootSupport = {
    enabled: true,
    stiffnessNPerM: 600,
    dampingNsPerM: 90,
    maxForceN: 550,
    uprightStiffnessNmPerRad: 180,
    uprightDampingNmsPerRad: 28,
    maxUprightTorqueNm: 140,
  };

  // Weak recoverable lateral push
  const weakPush = runActiveRagdollSimulation(rig, {
    mode: 'active',
    targetAnglesDeg: { elbow_l: 30, elbow_r: 30 },
    durationSec: 1.8,
    rootSupport,
    impulses: [{ timeSec: 0.25, impulseNs: [12, 0, 0] }],
  });
  assert.equal(weakPush.ok, true);
  assert.ok(weakPush.peakRootDisplacementM > 0.015, `expected measurable displacement, got ${weakPush.peakRootDisplacementM}m`);
  assert.ok(weakPush.peakJointErrorDeg > 0, 'must report non-zero tracking error');
  assert.equal(weakPush.unstable, false, 'weak push should remain recoverable');
  assert.ok(weakPush.recoveryTimeSec !== null && weakPush.recoveryTimeSec > 0, 'weak push must recover with measured recoveryTimeSec');

  // Strong destabilizing push beyond root support authority
  const strongPush = runActiveRagdollSimulation(rig, {
    mode: 'active',
    targetAnglesDeg: { elbow_l: 30, elbow_r: 30 },
    durationSec: 1.5,
    rootSupport: { ...rootSupport, maxForceN: 120, maxUprightTorqueNm: 25 },
    impulses: [{ timeSec: 0.2, impulseNs: [95, 0, 0] }],
  });
  assert.equal(strongPush.ok, true);
  assert.equal(strongPush.unstable, true, 'strong push must explicitly report instability without masking');
  assert.ok(strongPush.instabilityFrame !== null && strongPush.instabilityReason !== null);
});

test('mode switches stay continuous with 0 teleport, 0 duplicate steps, deterministic replay, and intact legacy scenes', () => {
  const scene = createNeutralBipedContactScene({ proportion: 'tall', includeContactIk: true });
  const rig = scene.animation!.rigs[0]!;
  const cfg = {
    mode: 'active' as const,
    targetAnglesDeg: { elbow_l: 45, elbow_r: 45 },
    durationSec: 1.2,
    fixedDt: 1 / 120,
    rootSupport: {
      enabled: true,
      stiffnessNPerM: 900,
      dampingNsPerM: 120,
      maxForceN: 800,
      uprightStiffnessNmPerRad: 200,
      uprightDampingNmsPerRad: 30,
      maxUprightTorqueNm: 160,
    },
    modeSwitches: [
      { timeSec: 0.4, mode: 'partial' as const, jointWeights: { elbow_r: 0 } },
      { timeSec: 0.8, mode: 'active' as const },
    ],
  };

  const run1 = runActiveRagdollSimulation(rig, cfg);
  const run2 = runActiveRagdollSimulation(rig, cfg);

  assert.equal(run1.ok, true);
  assert.equal(run1.hasNonFinite, false);
  assert.equal(run1.transitionLogs.length, 2);
  assert.equal(run1.maxTransitionPositionJumpM, 0, 'mode switch must not teleport any body');
  assert.equal(run1.totalSimSteps, Math.round(1.2 * 120), 'mode switch must not advance duplicate sim steps');
  assert.equal(run1.peakRootDisplacementM, run2.peakRootDisplacementM, 'identical input must replay identically');
  assert.equal(run1.trackingAngleRmsDeg, run2.trackingAngleRmsDeg);

  // Legacy scene without physics unaffected
  const legacyFrame = evaluateSceneAt(scene, 1.5);
  assert.equal(legacyFrame.animation?.ok, true);
  assert.equal(getActivePhysicsWorldCount(), 0);
});
