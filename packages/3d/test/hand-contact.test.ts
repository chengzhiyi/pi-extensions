import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildMotionQaFromHandContacts,
  createNeutralHandRigPair,
  solveHandContact,
  type HandleContactTarget,
} from '../src/contract/hand-contact.ts';
import { eulerXYZToQuat } from '../src/contract/physics-runtime.ts';

test('two neutral hand rigs and two rotated/sized handles keep palm dot >= 0.98 with mirrored L/R after parent forearm rotation', () => {
  const handles: Array<{ name: string; left: HandleContactTarget; right: HandleContactTarget }> = [
    {
      name: 'vertical_crate_side_handles',
      left: {
        id: 'crate_l',
        positionM: [-0.18, 0.92, 0.28],
        desiredPalmNormalWorld: [1, 0, 0],
        desiredFingerAxisWorld: [0, 0, 1],
        handleRadiusM: 0.018,
        normalizedLoadHint: 0.6,
      },
      right: {
        id: 'crate_r',
        positionM: [0.18, 0.92, 0.28],
        desiredPalmNormalWorld: [-1, 0, 0],
        desiredFingerAxisWorld: [0, 0, 1],
        handleRadiusM: 0.018,
        realForceN: 14.5,
      },
    },
    {
      name: 'rotated_angled_bar_handles',
      left: {
        id: 'bar_l',
        positionM: [-0.22, 1.05, 0.34],
        desiredPalmNormalWorld: [0.7071, -0.7071, 0],
        desiredFingerAxisWorld: [0, 0, 1],
        handleRadiusM: 0.026,
      },
      right: {
        id: 'bar_r',
        positionM: [0.22, 1.05, 0.34],
        desiredPalmNormalWorld: [-0.7071, -0.7071, 0],
        desiredFingerAxisWorld: [0, 0, 1],
        handleRadiusM: 0.026,
      },
    },
  ];

  // Arbitrary parent forearm rotation (40 deg pitch, -35 deg yaw, 25 deg roll)
  const parentRot = eulerXYZToQuat([0.7, -0.61, 0.44]);

  for (const rigKind of ['compact', 'tall'] as const) {
    const pair = createNeutralHandRigPair(rigKind);
    for (const h of handles) {
      const resL = solveHandContact({ hand: pair.left, mode: 'side_grip', parentForearmWorldRot: parentRot, handle: h.left });
      const resR = solveHandContact({ hand: pair.right, mode: 'side_grip', parentForearmWorldRot: parentRot, handle: h.right });

      assert.ok(resL.palmNormalDot >= 0.98, `${rigKind} ${h.name} left palm dot ${resL.palmNormalDot}`);
      assert.ok(resR.palmNormalDot >= 0.98, `${rigKind} ${h.name} right palm dot ${resR.palmNormalDot}`);
      assert.equal(resL.palmOrientationOk && resR.palmOrientationOk, true);
      assert.equal(resL.wristTargetErrorM, 0);
      assert.equal(resR.wristTargetErrorM, 0);
      assert.ok((resL.maxFingertipGapM ?? 1) <= 0.002, 'fingertip gap <= 2 mm');
      assert.ok((resR.maxFingertipGapM ?? 1) <= 0.002, 'fingertip gap <= 2 mm');
      assert.equal(resL.peakPenetrationM, 0);
    }
  }
});

test('reversed grip at 0 mm wrist error is caught; floor brace, release, jump replay, and no-finger degradation work cleanly', () => {
  const pair = createNeutralHandRigPair('compact');
  const parentRot = eulerXYZToQuat([0.3, 0.2, -0.15]);
  const handleR: HandleContactTarget = {
    id: 'handle_r',
    positionM: [0.18, 0.92, 0.28],
    desiredPalmNormalWorld: [-1, 0, 0],
    desiredFingerAxisWorld: [0, 0, 1],
    handleRadiusM: 0.02,
    normalizedLoadHint: 0.5,
  };

  // Reversed grip: 0 mm wrist error, 180 deg flipped palm
  const reversed = solveHandContact({
    hand: pair.right,
    mode: 'side_grip',
    parentForearmWorldRot: parentRot,
    handle: handleR,
    injectPalmFlipRad: Math.PI,
  });
  assert.equal(reversed.wristTargetErrorM, 0, 'wrist position is exact');
  assert.equal(reversed.palmOrientationOk, false, 'reversed palm must be caught');
  assert.ok(reversed.palmNormalDot <= -0.98);
  assert.equal(reversed.contactMetricProvenance.loadDisplayKind, 'normalized_load_input');
  assert.equal(reversed.contactMetricProvenance.geometricDistanceKind, 'geometric_distance_m');

  const qa = buildMotionQaFromHandContacts('rig_compact', 12, 0.48, [reversed]);
  assert.equal(qa.passed, false);
  assert.equal(qa.anomalies[0]?.kind, 'palm_orientation_reversed');
  assert.equal(qa.anomalies[0]?.side, 'right');

  // Floor brace: palm faces -Y, lowest palm point sits at groundY = 0
  const braceA = solveHandContact({ hand: pair.left, mode: 'floor_brace', parentForearmWorldRot: parentRot, groundY: 0 });
  const braceB = solveHandContact({ hand: pair.left, mode: 'floor_brace', parentForearmWorldRot: parentRot, groundY: 0 });
  assert.ok(braceA.palmNormalDot >= 0.98);
  assert.ok(Math.abs(braceA.lowestPalmPointY - 0) <= 1e-4);
  assert.deepEqual(braceA, braceB, 'jump-frame replay is deterministic');

  // Release clears active constraint
  const released = solveHandContact({ hand: pair.left, mode: 'release', parentForearmWorldRot: parentRot, releaseWristWorldPos: [-0.2, 0.88, 0.1] });
  assert.equal(released.activeConstraint, false);

  // Degraded rig with missing finger bones preserves wrist/palm while marking fingertip checks unchecked
  const noFingers = createNeutralHandRigPair('no_fingers');
  const degraded = solveHandContact({ hand: noFingers.right, mode: 'side_grip', parentForearmWorldRot: parentRot, handle: handleR });
  assert.equal(degraded.palmOrientationOk, true);
  assert.equal(degraded.fingertipStatus, 'unchecked');
  assert.ok(degraded.degradedCapabilities.some((d) => d.includes('missing_finger_bones')));
});
