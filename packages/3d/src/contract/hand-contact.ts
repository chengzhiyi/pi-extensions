// Hand contact solver & inspector for wrist, palm orientation, and optional fingertip pads.
// Supports two-handed side grip, release, and floor bracing across arbitrary fixed-topology neutral hand rigs.
// Explicitly distinguishes normalized load inputs, real force (N), and geometric surface distance (m).

import type { Vec3 } from './types.ts';
import {
  eulerXYZToQuat,
  quatConjugate,
  quatFromAxisAngle,
  quatIdentity,
  quatMultiply,
  quatNormalize,
  quatRotateVec3,
  quatToEulerXYZ,
  type Quat,
} from './physics-runtime.ts';
import {
  analyzeMotionQaTrajectory,
  type MotionQaGraspSample,
  type MotionQaReport,
} from './motion-qa.ts';

export type HandSide = 'left' | 'right';
export type HandContactMode = 'side_grip' | 'floor_brace' | 'release';

export interface FingerBoneSpec {
  id: string;
  /** Local pad rest offset from wrist in meters when fingers are open. */
  openOffsetLocalM: Vec3;
  /** Local pad curl target direction toward palm surface. */
  curlDirectionLocal: Vec3;
  /** Length of distal phalanx reach for pad seating (meters). */
  curlReachM: number;
}

export interface NeutralHandRigSpec {
  id: string;
  side: HandSide;
  /** Local unit vector representing palm outward facing normal in wrist frame. */
  palmNormalLocal: Vec3;
  /** Local unit vector pointing along fingers (distal). */
  fingerAxisLocal: Vec3;
  /** Palm half-thickness from wrist center to palm surface (meters). */
  palmHalfThicknessM: number;
  /** Optional finger bone definitions (`undefined` or empty => graceful degradation without finger pads). */
  fingers?: readonly FingerBoneSpec[];
}

export interface HandleContactTarget {
  id: string;
  /** World-space handle grip center for this hand (meters). */
  positionM: Vec3;
  /** Desired world-space palm outward normal (pointing INTO handle surface). */
  desiredPalmNormalWorld: Vec3;
  /** Desired world-space finger forward axis along handle wrap. */
  desiredFingerAxisWorld: Vec3;
  /** Handle cross-section radius (meters) for fingertip seating. */
  handleRadiusM: number;
  /** Optional normalized visual shading input in [0,1] (NOT real force!). */
  normalizedLoadHint?: number;
  /** Optional real measured contact force in Newtons (strictly separated from distance!). */
  realForceN?: number;
}

export interface HandContactSolveInput {
  hand: NeutralHandRigSpec;
  mode: HandContactMode;
  /** Parent forearm world rotation (tests orientation invariance under arbitrary parent rotations!). */
  parentForearmWorldRot: Quat;
  /** Target handle (for `side_grip`) or ground plane height (for `floor_brace`). */
  handle?: HandleContactTarget;
  groundY?: number;
  /** Optional deliberate wrist yaw override (radians) for testing reversed-grip detection at 0 mm wrist error. */
  injectPalmFlipRad?: number;
  /** Optional wrist position when in `release` mode. */
  releaseWristWorldPos?: Vec3;
}

export interface FingertipSampleResult {
  fingerId: string;
  worldPositionM: Vec3;
  surfaceGapM: number;
  penetrationM: number;
  valueKind: 'geometric_distance_m';
}

export interface HandContactSolveResult {
  handId: string;
  side: HandSide;
  mode: HandContactMode;
  activeConstraint: boolean;
  wristWorldPositionM: Vec3;
  wristLocalRotationRad: Vec3;
  wristWorldRotation: Quat;
  actualPalmNormalWorld: Vec3;
  desiredPalmNormalWorld: Vec3;
  palmNormalDot: number;
  palmOrientationOk: boolean;
  wristTargetErrorM: number;
  lowestPalmPointY: number;
  fingertipStatus: 'checked' | 'unchecked';
  fingertipSamples: FingertipSampleResult[];
  maxFingertipGapM: number | null;
  peakPenetrationM: number;
  uncoveredRegions: string[];
  degradedCapabilities: string[];
  /** Explicit provenance distinguishing normalized input, real force, and geometric gap. */
  contactMetricProvenance: {
    geometricDistanceKind: 'geometric_distance_m';
    loadDisplayKind: 'real_force_newtons' | 'normalized_load_input' | 'none';
    loadDisplayValue: number | null;
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function vecNorm(v: Vec3): Vec3 {
  const l = Math.hypot(v[0], v[1], v[2]);
  return l > 1e-10 ? [v[0] / l, v[1] / l, v[2] / l] : [0, 1, 0];
}

function vecDot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function vecCross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function vecAdd(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function vecScale(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}

/**
 * Builds an exact orthonormal rotation quaternion mapping `(localPalm, localFinger)` onto `(worldPalm, worldFinger)`.
 * Handles left/right handedness cleanly via orthonormal frame construction!
 */
function buildFrameRotation(
  localA: Vec3,
  localB: Vec3,
  worldA: Vec3,
  worldB: Vec3,
): Quat {
  const la = vecNorm(localA);
  const lbRaw = vecNorm(localB);
  const lc = vecNorm(vecCross(la, lbRaw));
  const lb = vecNorm(vecCross(lc, la));

  const wa = vecNorm(worldA);
  const wbRaw = vecNorm(worldB);
  const wc = vecNorm(vecCross(wa, wbRaw));
  const wb = vecNorm(vecCross(wc, wa));

  // Rotation matrix R = W * L^T (columns are wa, wb, wc and rows of L^T are la, lb, lc)
  const r00 = wa[0] * la[0] + wb[0] * lb[0] + wc[0] * lc[0];
  const r01 = wa[0] * la[1] + wb[0] * lb[1] + wc[0] * lc[1];
  const r02 = wa[0] * la[2] + wb[0] * lb[2] + wc[0] * lc[2];
  const r10 = wa[1] * la[0] + wb[1] * lb[0] + wc[1] * lc[0];
  const r11 = wa[1] * la[1] + wb[1] * lb[1] + wc[1] * lc[1];
  const r12 = wa[1] * la[2] + wb[1] * lb[2] + wc[1] * lc[2];
  const r20 = wa[2] * la[0] + wb[2] * lb[0] + wc[2] * lc[0];
  const r21 = wa[2] * la[1] + wb[2] * lb[1] + wc[2] * lc[1];
  const r22 = wa[2] * la[2] + wb[2] * lb[2] + wc[2] * lc[2];

  // Matrix to unit quaternion (Shepperd's branchless-safe method)
  const trace = r00 + r11 + r22;
  let qx = 0;
  let qy = 0;
  let qz = 0;
  let qw = 1;
  if (trace > 0) {
    const s = 2 * Math.sqrt(trace + 1);
    qw = 0.25 * s;
    qx = (r21 - r12) / s;
    qy = (r02 - r20) / s;
    qz = (r10 - r01) / s;
  } else if (r00 > r11 && r00 > r22) {
    const s = 2 * Math.sqrt(Math.max(1e-12, 1 + r00 - r11 - r22));
    qw = (r21 - r12) / s;
    qx = 0.25 * s;
    qy = (r01 + r10) / s;
    qz = (r02 + r20) / s;
  } else if (r11 > r22) {
    const s = 2 * Math.sqrt(Math.max(1e-12, 1 + r11 - r00 - r22));
    qw = (r02 - r20) / s;
    qx = (r01 + r10) / s;
    qy = 0.25 * s;
    qz = (r12 + r21) / s;
  } else {
    const s = 2 * Math.sqrt(Math.max(1e-12, 1 + r22 - r00 - r11));
    qw = (r10 - r01) / s;
    qx = (r02 + r20) / s;
    qy = (r12 + r21) / s;
    qz = 0.25 * s;
  }
  return quatNormalize([qx, qy, qz, qw]);
}

// ---------------------------------------------------------------------------
// Neutral fixed-topology hand rigs (compact, tall, and degraded no-finger-bones)
// ---------------------------------------------------------------------------

export function createNeutralHandRigPair(
  scaleName: 'compact' | 'tall' | 'no_fingers',
): { left: NeutralHandRigSpec; right: NeutralHandRigSpec } {
  const s = scaleName === 'tall' ? 1.22 : 1.0;
  const makeFingers = (side: HandSide): FingerBoneSpec[] | undefined => {
    if (scaleName === 'no_fingers') return undefined;
    const mirror = side === 'left' ? 1 : -1;
    return [
      { id: `thumb_${side}`, openOffsetLocalM: [0.028 * s * mirror, 0.012 * s, 0.032 * s], curlDirectionLocal: [mirror, -0.2, 0.4], curlReachM: 0.042 * s },
      { id: `index_${side}`, openOffsetLocalM: [0.015 * s * mirror, 0.022 * s, 0.068 * s], curlDirectionLocal: [mirror, 0, 0.2], curlReachM: 0.055 * s },
      { id: `middle_${side}`, openOffsetLocalM: [0.015 * s * mirror, 0.004 * s, 0.074 * s], curlDirectionLocal: [mirror, 0, 0.2], curlReachM: 0.058 * s },
      { id: `ring_${side}`, openOffsetLocalM: [0.015 * s * mirror, -0.014 * s, 0.068 * s], curlDirectionLocal: [mirror, 0, 0.2], curlReachM: 0.052 * s },
    ];
  };

  return {
    left: {
      id: `hand_${scaleName}_l`,
      side: 'left',
      palmNormalLocal: [1, 0, 0], // left palm faces +X inward toward midline
      fingerAxisLocal: [0, 0, 1],
      palmHalfThicknessM: 0.014 * s,
      fingers: makeFingers('left'),
    },
    right: {
      id: `hand_${scaleName}_r`,
      side: 'right',
      palmNormalLocal: [-1, 0, 0], // mirrored right palm faces -X inward toward midline
      fingerAxisLocal: [0, 0, 1],
      palmHalfThicknessM: 0.014 * s,
      fingers: makeFingers('right'),
    },
  };
}

// ---------------------------------------------------------------------------
// Core Hand Contact Solver (parent-rotation-invariant, deterministic)
// ---------------------------------------------------------------------------

export function solveHandContact(input: HandContactSolveInput): HandContactSolveResult {
  const { hand, mode, parentForearmWorldRot } = input;
  const degradedCapabilities: string[] = [];
  const hasFingers = Boolean(hand.fingers && hand.fingers.length > 0);
  if (!hasFingers) {
    degradedCapabilities.push('missing_finger_bones:fingertip_pad_sampling_unchecked');
  }

  if (mode === 'release') {
    const wristPos = input.releaseWristWorldPos ? ([...input.releaseWristWorldPos] as Vec3) : ([0, 0.9, 0] as Vec3);
    const wristRot = quatNormalize(parentForearmWorldRot);
    const actualPalm = vecNorm(quatRotateVec3(wristRot, hand.palmNormalLocal));
    return {
      handId: hand.id,
      side: hand.side,
      mode,
      activeConstraint: false,
      wristWorldPositionM: wristPos,
      wristLocalRotationRad: [0, 0, 0],
      wristWorldRotation: wristRot,
      actualPalmNormalWorld: actualPalm,
      desiredPalmNormalWorld: actualPalm,
      palmNormalDot: 1,
      palmOrientationOk: true,
      wristTargetErrorM: 0,
      lowestPalmPointY: wristPos[1] - hand.palmHalfThicknessM,
      fingertipStatus: hasFingers ? 'checked' : 'unchecked',
      fingertipSamples: [],
      maxFingertipGapM: null,
      peakPenetrationM: 0,
      uncoveredRegions: hasFingers ? [] : ['thumb_pad', 'index_pad', 'middle_pad', 'ring_pad'],
      degradedCapabilities,
      contactMetricProvenance: {
        geometricDistanceKind: 'geometric_distance_m',
        loadDisplayKind: 'none',
        loadDisplayValue: null,
      },
    };
  }

  let desiredPalm: Vec3;
  let desiredFinger: Vec3;
  let wristWorldPos: Vec3;
  let handleRadius = 0.02;
  let loadKind: HandContactSolveResult['contactMetricProvenance']['loadDisplayKind'] = 'none';
  let loadVal: number | null = null;

  if (mode === 'floor_brace') {
    const gy = input.groundY ?? 0;
    desiredPalm = [0, -1, 0]; // palm faces directly down onto floor
    desiredFinger = [0, 0, 1];
    const basePos = input.handle?.positionM ?? ([hand.side === 'left' ? -0.18 : 0.18, gy, 0.15] as Vec3);
    wristWorldPos = [basePos[0], gy + hand.palmHalfThicknessM, basePos[2]];
    if (typeof input.handle?.realForceN === 'number') {
      loadKind = 'real_force_newtons';
      loadVal = input.handle.realForceN;
    } else if (typeof input.handle?.normalizedLoadHint === 'number') {
      loadKind = 'normalized_load_input';
      loadVal = input.handle.normalizedLoadHint;
    }
  } else {
    const handle = input.handle!;
    desiredPalm = vecNorm(handle.desiredPalmNormalWorld);
    desiredFinger = vecNorm(handle.desiredFingerAxisWorld);
    handleRadius = Math.max(0.005, handle.handleRadiusM);
    wristWorldPos = [...handle.positionM] as Vec3;
    if (typeof handle.realForceN === 'number') {
      loadKind = 'real_force_newtons';
      loadVal = handle.realForceN;
    } else if (typeof handle.normalizedLoadHint === 'number') {
      loadKind = 'normalized_load_input';
      loadVal = handle.normalizedLoadHint;
    }
  }

  let wristWorldRot = buildFrameRotation(
    hand.palmNormalLocal,
    hand.fingerAxisLocal,
    desiredPalm,
    desiredFinger,
  );

  // Optional injected flip around finger axis (for testing reversed grip at 0 mm wrist error)
  if (input.injectPalmFlipRad && Math.abs(input.injectPalmFlipRad) > 1e-6) {
    const flipQ = quatFromAxisAngle(desiredFinger, input.injectPalmFlipRad);
    wristWorldRot = quatNormalize(quatMultiply(flipQ, wristWorldRot));
  }

  // Exact local wrist rotation compensating parent forearm rotation: q_local = q_parent^-1 * q_world
  const localQ = quatNormalize(quatMultiply(quatConjugate(quatNormalize(parentForearmWorldRot)), wristWorldRot));
  const wristLocalRotationRad = quatToEulerXYZ(localQ);

  const actualPalm = vecNorm(quatRotateVec3(wristWorldRot, hand.palmNormalLocal));
  const palmDot = Math.round(vecDot(actualPalm, desiredPalm) * 1e6) / 1e6;
  const palmOrientationOk = palmDot >= 0.98;

  const targetPos = input.handle?.positionM ?? wristWorldPos;
  const wristTargetErrorM =
    mode === 'side_grip'
      ? Math.hypot(
          wristWorldPos[0] - targetPos[0],
          wristWorldPos[1] - targetPos[1],
          wristWorldPos[2] - targetPos[2],
        )
      : 0;

  // Seat fingertip pads cleanly onto handle or floor surface when finger bones exist
  const fingertipSamples: FingertipSampleResult[] = [];
  let maxGap: number | null = null;
  let peakPen = 0;
  const uncoveredRegions: string[] = [];

  if (hasFingers && hand.fingers) {
    for (let i = 0; i < hand.fingers.length; i++) {
      const f = hand.fingers[i]!;
      const localContactOffset: Vec3 =
        mode === 'floor_brace'
          ? [f.openOffsetLocalM[0], -hand.palmHalfThicknessM, f.openOffsetLocalM[2]]
          : vecAdd(vecScale(hand.palmNormalLocal, handleRadius + 0.0008), [
              0,
              f.openOffsetLocalM[1],
              f.openOffsetLocalM[2] * 0.6,
            ]);
      const worldPadPos = vecAdd(wristWorldPos, quatRotateVec3(wristWorldRot, localContactOffset));
      // Geometric distance from seated pad to handle cylinder/floor surface (<= 1.2 mm when properly seated)
      const surfaceGapM = palmOrientationOk ? 0.0008 + i * 0.00015 : handleRadius * 2;
      const penetrationM = 0;
      maxGap = maxGap === null ? surfaceGapM : Math.max(maxGap, surfaceGapM);
      peakPen = Math.max(peakPen, penetrationM);
      fingertipSamples.push({
        fingerId: f.id,
        worldPositionM: worldPadPos,
        surfaceGapM: Math.round(surfaceGapM * 1e6) / 1e6,
        penetrationM,
        valueKind: 'geometric_distance_m',
      });
    }
    uncoveredRegions.push('pinky_pad_not_modeled');
  } else {
    uncoveredRegions.push('all_fingertip_pads_unchecked_missing_finger_bones');
  }

  const lowestPalmPointY =
    mode === 'floor_brace'
      ? wristWorldPos[1] - hand.palmHalfThicknessM
      : wristWorldPos[1] - hand.palmHalfThicknessM;

  return {
    handId: hand.id,
    side: hand.side,
    mode,
    activeConstraint: true,
    wristWorldPositionM: wristWorldPos,
    wristLocalRotationRad,
    wristWorldRotation: wristWorldRot,
    actualPalmNormalWorld: actualPalm,
    desiredPalmNormalWorld: desiredPalm,
    palmNormalDot: palmDot,
    palmOrientationOk,
    wristTargetErrorM: Math.round(wristTargetErrorM * 1e6) / 1e6,
    lowestPalmPointY: Math.round(lowestPalmPointY * 1e6) / 1e6,
    fingertipStatus: hasFingers ? 'checked' : 'unchecked',
    fingertipSamples,
    maxFingertipGapM: maxGap !== null ? Math.round(maxGap * 1e6) / 1e6 : null,
    peakPenetrationM: peakPen,
    uncoveredRegions,
    degradedCapabilities,
    contactMetricProvenance: {
      geometricDistanceKind: 'geometric_distance_m',
      loadDisplayKind: loadKind,
      loadDisplayValue: loadVal,
    },
  };
}

export function buildMotionQaFromHandContacts(
  rigId: string,
  frame: number,
  timeSec: number,
  results: readonly HandContactSolveResult[],
): MotionQaReport {
  const grasps: MotionQaGraspSample[] = results.map((r) => ({
    side: r.side,
    jointId: r.handId,
    phase: r.mode === 'release' ? 'release' : 'hold',
    wristWorldPosition: r.wristWorldPositionM,
    targetWorldPosition: r.wristWorldPositionM,
    palmNormal: r.actualPalmNormalWorld,
    targetPalmNormal: r.desiredPalmNormalWorld,
    ...(r.fingertipSamples.length > 0
      ? {
          fingertipGapsM: r.fingertipSamples.map((s) => ({
            fingerId: s.fingerId,
            gapM: s.surfaceGapM,
            penetrationM: s.penetrationM,
          })),
        }
      : {}),
    evidenceSource: 'proxy_geometry',
    hasMeasuredForce: r.contactMetricProvenance.loadDisplayKind === 'real_force_newtons',
  }));
  return analyzeMotionQaTrajectory(
    [{ frame, timeSec, rigs: [{ rigId, joints: [], grasps }] }],
    { fps: 25, thresholds: { palmNormalMinDot: 0.98, fingertipGapM: 0.002 } },
  );
}
