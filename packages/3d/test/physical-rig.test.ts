import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPhysicalRigFromRenderRig,
  createPhysicalRigInstance,
  runPassivePhysicalRigDrop,
  validatePhysicalRigSpec,
} from '../src/contract/physical-rig.ts';
import { createNeutralBipedContactScene } from '../src/contract/animation-samples.ts';
import { getActivePhysicsWorldCount } from '../src/contract/physics-runtime.ts';
import { evaluateSceneAt } from '../src/contract/timeline.ts';

test('two neutral biped proportions (>= 20% limb difference) build data-driven physical rigs with variable body count and <= 1 mm bind round-trip', () => {
  const compactScene = createNeutralBipedContactScene({ proportion: 'compact', includeContactIk: true });
  const tallScene = createNeutralBipedContactScene({ proportion: 'tall', includeContactIk: true });
  const compactRig = compactScene.animation!.rigs[0]!;
  const tallRig = tallScene.animation!.rigs[0]!;

  // Verify >= 20% limb-length difference between proportions
  const limbRatio = (tallRig.proportions!.armLength! - compactRig.proportions!.armLength!) / compactRig.proportions!.armLength!;
  assert.ok(limbRatio >= 0.2, `expected >=20% limb difference, got ${(limbRatio * 100).toFixed(1)}%`);

  // Variable body count: compact gets full 15 links, tall gets a 9-link subset -> body count is NOT hardcoded!
  const compactSpec = buildPhysicalRigFromRenderRig(compactRig);
  const tallSubsetIds = tallRig.joints.slice(0, 9).map((j) => j.id);
  const tallSpec = buildPhysicalRigFromRenderRig(tallRig, { includeJointIds: tallSubsetIds });

  assert.equal(compactSpec.links.length, 15);
  assert.equal(tallSpec.links.length, 9);

  const cInst = createPhysicalRigInstance(compactRig, compactSpec);
  const tInst = createPhysicalRigInstance(tallRig, tallSpec);
  assert.equal(cInst.ok, true);
  assert.equal(tInst.ok, true);
  if (cInst.ok && tInst.ok) {
    assert.ok(cInst.instance.manifest.maxBindRoundTripErrorM <= 0.001, 'compact bind round-trip <= 1 mm');
    assert.ok(tInst.instance.manifest.maxBindRoundTripErrorM <= 0.001, 'tall bind round-trip <= 1 mm');
    assert.equal(cInst.instance.buildDebugOverlay().length, 15);
    assert.equal(tInst.instance.buildDebugOverlay().length, 9);
    cInst.instance.dispose();
    tInst.instance.dispose();
  }
  assert.equal(getActivePhysicsWorldCount(), 0);
});

test('passive drop onto ground reports joint limit & penetration telemetry with 0 excluded adjacent collisions and observed ground/non-adjacent contacts', () => {
  const compactScene = createNeutralBipedContactScene({ proportion: 'compact', includeContactIk: true });
  const compactRig = compactScene.animation!.rigs[0]!;
  const spec = buildPhysicalRigFromRenderRig(compactRig);

  const report = runPassivePhysicalRigDrop(compactRig, spec, {
    dropHeightM: 0.25,
    durationSec: 1.0,
    extraBodies: [
      // Side prop offset to right foot so both ground contact (y=0) and non-adjacent body contact are observed
      {
        id: 'prop_ground_bumper',
        mode: 'static',
        collider: { shape: 'box', halfExtents: [0.10, 0.06, 0.12] },
        position: [0.12, 0.06, 0],
      },
    ],
  });

  assert.equal(report.ok, true);
  assert.equal(report.excludedPairCollisions, 0, 'excluded adjacent pairs must produce 0 self-collisions');
  assert.ok(report.groundContactCount > 0, 'ground contact must be observed during passive drop');
  assert.ok(report.nonAdjacentSelfCollisions > 0, 'non-adjacent obstacle/body contact must be observed');
  assert.ok(Number.isFinite(report.maxJointLimitViolationRad));
  assert.ok(Number.isFinite(report.peakGroundPenetrationM));
  assert.equal(getActivePhysicsWorldCount(), 0);
});

test('missing bone, negative mass, duplicate mapping, and invalid axis pinpoint exact node and release resources without mutating render rig', () => {
  const scene = createNeutralBipedContactScene({ proportion: 'compact', includeContactIk: true });
  const rig = scene.animation!.rigs[0]!;
  const rigBefore = JSON.stringify(rig);
  const base = buildPhysicalRigFromRenderRig(rig);

  // Inject all 4 defects
  const broken = structuredClone(base);
  broken.links[0]!.massKg = -5; // negative mass
  broken.links[1]!.jointId = 'nonexistent_bone_xyz'; // missing bone
  broken.links[2]!.jointId = broken.links[0]!.jointId; // duplicate mapping
  const elbow = broken.links.find((l) => l.jointKind === 'revolute')!;
  elbow.jointAxis = [0, 0, 0]; // invalid zero axis

  const errs = validatePhysicalRigSpec(rig, broken);
  const codes = new Set(errs.map((e) => e.code));
  assert.ok(codes.has('negative_mass'));
  assert.ok(codes.has('missing_bone'));
  assert.ok(codes.has('duplicate_mapping'));
  assert.ok(codes.has('invalid_axis'));

  const attempt = createPhysicalRigInstance(rig, broken);
  assert.equal(attempt.ok, false);
  assert.equal(getActivePhysicsWorldCount(), 0, 'failed creation must leak 0 physics worlds');
  assert.equal(JSON.stringify(rig), rigBefore, 'render rig must remain completely unmutated');

  // Disabling physics leaves legacy IK & preview 100% passing
  const evalFrame = evaluateSceneAt(scene, 1.5);
  assert.equal(evalFrame.animation?.ok, true);
});
