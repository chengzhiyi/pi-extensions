// Center-of-Mass (CoM), Support Polygon, Dynamic Capture Point (XCoM),
// and bounded closed-loop active balance feedback controller built on Active Ragdoll (#51).
// Zero DOM / Three.js dependencies. Strictly separates geometric CoM estimation from dynamic response,
// never applies static support rules during airborne states, and preserves legacy no-feedback mode.

import type { Vec3 } from './types.ts';
import type { CharacterRigDefinition } from './animation.ts';
import { buildPhysicalRigFromRenderRig, createPhysicalRigInstance, type PhysicalRigSpec } from './physical-rig.ts';
import { BUILTIN_PHYSICS_BACKEND_ID, quatToEulerXYZ, type PhysicsBodyState } from './physics-runtime.ts';
import { applyJointMotorCommand } from './joint-motors.ts';
import type { MotionQaSupportState } from './motion-qa.ts';

export type Vec2XZ = [number, number];

export interface MassSegmentSample {
  id: string;
  position: Vec3;
  velocity?: Vec3;
  massKg?: number;
}

export interface CompositeComResult {
  com: Vec3;
  comVelocity: Vec3;
  totalMassKg: number;
  massSource: 'explicit_segment_mass' | 'estimated_uniform_fallback';
  missingMassSegmentIds: string[];
}

export interface SupportPolygonResult {
  hullXZ: Vec2XZ[];
  centroidXZ: Vec2XZ;
  areaM2: number;
  applicable: boolean;
  reason?: string;
}

export interface BalanceFrameDiagnostic {
  frame: number;
  timeSec: number;
  plannedSupport: 'double_stance' | 'single_left' | 'single_right' | 'airborne';
  actualContactFeet: Array<'left' | 'right'>;
  supportState: MotionQaSupportState;
  staticSupportApplicable: boolean;
  com: Vec3;
  comVelocity: Vec3;
  dynamicCapturePointXZ: Vec2XZ;
  supportCentroidXZ: Vec2XZ;
  comOverflowM: number;
  xcomOverflowM: number;
  headAccelerationMps2: number;
  appliedBalanceForceN: Vec3;
  unstable: boolean;
}

export interface BalanceSimulationOptions {
  feedbackEnabled: boolean;
  stancePlan?: 'double_stance' | 'single_left' | 'double_to_single_left';
  singleStanceSwitchSec?: number;
  pushTimeSec?: number;
  pushImpulseNs?: Vec3;
  fixedDt?: number;
  displayFps?: number;
  durationSec?: number;
  /** Bounded balance actuator gain & saturation limits. */
  balanceFeedback?: {
    kpNPerM: number;
    kdNsPerM: number;
    maxCorrectionForceN: number;
    maxCorrectionTorqueNm: number;
  };
  /** Base passive/structural stance support (identical between feedback OFF and ON!). */
  baseSupport?: {
    stiffnessNPerM: number;
    dampingNsPerM: number;
    maxForceN: number;
    uprightStiffnessNmPerRad: number;
    uprightDampingNmsPerRad: number;
    maxUprightTorqueNm: number;
  };
  instabilityOverflowThresholdM?: number;
}

export interface BalanceSimulationReport {
  ok: boolean;
  feedbackEnabled: boolean;
  stancePlan: string;
  fixedDt: number;
  displayFps: number;
  measurementWindowSec: [number, number];
  overflowRmsM: number;
  peakOverflowM: number;
  headAccelRmsMps2: number;
  peakHeadAccelMps2: number;
  peakBalanceForceN: number;
  recoveryTimeSec: number | null;
  unstable: boolean;
  instabilityFrame: number | null;
  instabilityReason: string | null;
  hasNonFinite: boolean;
  frozenOrTeleported: boolean;
  frames: BalanceFrameDiagnostic[];
}

export interface BalanceTierComparison {
  tierId: string;
  pushImpulseNs: Vec3;
  expectedRecoverable: boolean;
  off: BalanceSimulationReport;
  on: BalanceSimulationReport;
  overflowRmsDeltaM: number;
  overflowRmsImproved: boolean;
  sideEffects: {
    headAccelRmsDeltaMps2: number;
    peakBalanceForceN: number;
    recoveryTimeDeltaSec: number | null;
  };
}

// ---------------------------------------------------------------------------
// Exact analytical CoM, Support Polygon (Convex Hull), and Dynamic Capture Point (XCoM)
// ---------------------------------------------------------------------------

export function computeCompositeCenterOfMass(segments: readonly MassSegmentSample[]): CompositeComResult {
  const missing: string[] = [];
  for (const s of segments) {
    if (typeof s.massKg !== 'number' || !Number.isFinite(s.massKg) || s.massKg <= 0) {
      missing.push(s.id);
    }
  }
  const useUniform = missing.length > 0;
  let sumM = 0;
  let cx = 0;
  let cy = 0;
  let cz = 0;
  let vx = 0;
  let vy = 0;
  let vz = 0;

  for (const s of segments) {
    const m = useUniform ? 1.0 : s.massKg!;
    sumM += m;
    cx += m * s.position[0];
    cy += m * s.position[1];
    cz += m * s.position[2];
    if (s.velocity) {
      vx += m * s.velocity[0];
      vy += m * s.velocity[1];
      vz += m * s.velocity[2];
    }
  }

  const inv = sumM > 1e-12 ? 1 / sumM : 0;
  return {
    com: [cx * inv, cy * inv, cz * inv],
    comVelocity: [vx * inv, vy * inv, vz * inv],
    totalMassKg: sumM,
    massSource: useUniform ? 'estimated_uniform_fallback' : 'explicit_segment_mass',
    missingMassSegmentIds: missing,
  };
}

function cross2(o: Vec2XZ, a: Vec2XZ, b: Vec2XZ): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

export function computeSupportPolygonXZ(
  contactPointsXZ: readonly Vec2XZ[],
  supportState: MotionQaSupportState = 'flat_stance',
): SupportPolygonResult {
  if (supportState === 'airborne_run') {
    return {
      hullXZ: [],
      centroidXZ: [0, 0],
      areaM2: 0,
      applicable: false,
      reason: 'Static support polygon is not applicable while airborne.',
    };
  }
  if (contactPointsXZ.length === 0) {
    return {
      hullXZ: [],
      centroidXZ: [0, 0],
      areaM2: 0,
      applicable: false,
      reason: 'No active ground support contacts.',
    };
  }
  const pts = [...contactPointsXZ].sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  if (pts.length <= 2) {
    const cx = pts.reduce((acc, p) => acc + p[0], 0) / pts.length;
    const cz = pts.reduce((acc, p) => acc + p[1], 0) / pts.length;
    return { hullXZ: pts, centroidXZ: [cx, cz], areaM2: 0, applicable: true };
  }

  const lower: Vec2XZ[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross2(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Vec2XZ[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i]!;
    while (upper.length >= 2 && cross2(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  const hull = lower.concat(upper);

  let area2 = 0;
  let cx = 0;
  let cz = 0;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]!;
    const b = hull[(i + 1) % hull.length]!;
    const cr = a[0] * b[1] - b[0] * a[1];
    area2 += cr;
    cx += (a[0] + b[0]) * cr;
    cz += (a[1] + b[1]) * cr;
  }
  const area = Math.abs(area2) * 0.5;
  const centroid: Vec2XZ =
    Math.abs(area2) > 1e-12
      ? [cx / (3 * area2), cz / (3 * area2)]
      : [
          hull.reduce((acc, p) => acc + p[0], 0) / hull.length,
          hull.reduce((acc, p) => acc + p[1], 0) / hull.length,
        ];

  return { hullXZ: hull, centroidXZ: centroid, areaM2: area, applicable: true };
}

function pointToSegmentDist2D(p: Vec2XZ, a: Vec2XZ, b: Vec2XZ): number {
  const vx = b[0] - a[0];
  const vz = b[1] - a[1];
  const wx = p[0] - a[0];
  const wz = p[1] - a[1];
  const len2 = vx * vx + vz * vz;
  const t = len2 > 1e-12 ? Math.max(0, Math.min(1, (wx * vx + wz * vz) / len2)) : 0;
  return Math.hypot(p[0] - (a[0] + t * vx), p[1] - (a[1] + t * vz));
}

/**
 * Returns `0` if point lies inside/on convex CCW support polygon, or exact positive Euclidean distance outside it.
 */
export function computeSupportOverflowDistanceM(pointXZ: Vec2XZ, polygon: SupportPolygonResult): number {
  if (!polygon.applicable || polygon.hullXZ.length === 0) return 0;
  const hull = polygon.hullXZ;
  if (hull.length === 1) {
    return Math.hypot(pointXZ[0] - hull[0]![0], pointXZ[1] - hull[0]![1]);
  }
  if (hull.length === 2) {
    return pointToSegmentDist2D(pointXZ, hull[0]!, hull[1]!);
  }
  let inside = true;
  let minEdgeDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]!;
    const b = hull[(i + 1) % hull.length]!;
    if (cross2(a, b, pointXZ) < -1e-9) inside = false;
    minEdgeDist = Math.min(minEdgeDist, pointToSegmentDist2D(pointXZ, a, b));
  }
  return inside ? 0 : minEdgeDist;
}

/**
 * Linear Inverted Pendulum Extrapolated Center of Mass (Dynamic Capture Point / XCoM):
 * XCoM_xz = CoM_xz + v_com_xz / omega_0, where omega_0 = sqrt(g / h_com).
 */
export function computeDynamicCapturePointXZ(
  com: Vec3,
  comVelocity: Vec3,
  gravityMps2 = 9.81,
): Vec2XZ {
  const h = Math.max(0.15, com[1]);
  const omega0 = Math.sqrt(Math.max(0.1, gravityMps2) / h);
  return [com[0] + comVelocity[0] / omega0, com[2] + comVelocity[2] / omega0];
}

// ---------------------------------------------------------------------------
// Closed-Loop Active Balance Controller Simulation (ON vs OFF controlled A/B)
// ---------------------------------------------------------------------------

function clampVec3(v: Vec3, maxMag: number): Vec3 {
  const m = Math.hypot(v[0], v[1], v[2]);
  if (m <= maxMag || m <= 1e-12) return v;
  const s = maxMag / m;
  return [v[0] * s, v[1] * s, v[2] * s];
}

function buildFootContactPatch(centerXZ: Vec2XZ, halfW: number, halfL: number): Vec2XZ[] {
  return [
    [centerXZ[0] - halfW, centerXZ[1] - halfL],
    [centerXZ[0] + halfW, centerXZ[1] - halfL],
    [centerXZ[0] + halfW, centerXZ[1] + halfL],
    [centerXZ[0] - halfW, centerXZ[1] + halfL],
  ];
}

export function runBalanceFeedbackSimulation(
  renderRig: CharacterRigDefinition,
  options: BalanceSimulationOptions,
  physicalSpec?: PhysicalRigSpec,
): BalanceSimulationReport {
  const fixedDt = options.fixedDt ?? 1 / 120;
  const displayFps = options.displayFps ?? 25;
  const durationSec = options.durationSec ?? 2.0;
  const stancePlan = options.stancePlan ?? 'double_stance';
  const singleSwitchSec = options.singleStanceSwitchSec ?? 0.6;
  const pushTimeSec = options.pushTimeSec ?? 0.3;
  const pushImpulseNs: Vec3 = options.pushImpulseNs ?? [0, 0, 0];

  const baseSupport = options.baseSupport ?? {
    stiffnessNPerM: 220,
    dampingNsPerM: 32,
    maxForceN: 420,
    uprightStiffnessNmPerRad: 110,
    uprightDampingNmsPerRad: 18,
    maxUprightTorqueNm: 95,
  };
  const feedbackGains = options.balanceFeedback ?? {
    kpNPerM: 520,
    kdNsPerM: 95,
    maxCorrectionForceN: 280,
    maxCorrectionTorqueNm: 90,
  };
  const instabilityThresholdM = options.instabilityOverflowThresholdM ?? 0.24;

  const spec = physicalSpec ?? buildPhysicalRigFromRenderRig(renderRig);
  const rootLink = spec.links.find((l) => l.parentLinkId === null) ?? spec.links[0]!;
  const headLink = spec.links.find((l) => l.jointId.includes('head')) ?? spec.links[spec.links.length - 1]!;
  const leftFootLink = spec.links.find((l) => l.jointId.includes('foot_l') || l.jointId.includes('ankle_l'));
  const rightFootLink = spec.links.find((l) => l.jointId.includes('foot_r') || l.jointId.includes('ankle_r'));

  const created = createPhysicalRigInstance(renderRig, spec, {
    backendId: BUILTIN_PHYSICS_BACKEND_ID,
    fixedDt,
    groundY: 0,
    rootMode: 'dynamic',
  });
  if (!created.ok) {
    return {
      ok: false,
      feedbackEnabled: options.feedbackEnabled,
      stancePlan,
      fixedDt,
      displayFps,
      measurementWindowSec: [pushTimeSec, durationSec],
      overflowRmsM: 0,
      peakOverflowM: 0,
      headAccelRmsMps2: 0,
      peakHeadAccelMps2: 0,
      peakBalanceForceN: 0,
      recoveryTimeSec: null,
      unstable: true,
      instabilityFrame: 0,
      instabilityReason: created.backendError ?? 'failed_init',
      hasNonFinite: false,
      frozenOrTeleported: false,
      frames: [],
    };
  }

  const { instance } = created;
  const world = instance.world;
  const initRoot = world.getBodyState(rootLink.linkId)!;
  const initRootPos: Vec3 = [...initRoot.position] as Vec3;
  const leftFootInitXZ: Vec2XZ = leftFootLink
    ? [world.getBodyState(leftFootLink.linkId)!.position[0], world.getBodyState(leftFootLink.linkId)!.position[2]]
    : [-0.1, 0];
  const rightFootInitXZ: Vec2XZ = rightFootLink
    ? [world.getBodyState(rightFootLink.linkId)!.position[0], world.getBodyState(rightFootLink.linkId)!.position[2]]
    : [0.1, 0];

  // Enable joint posture motors uniformly across OFF and ON runs
  for (const link of spec.links) {
    if (!link.parentLinkId) continue;
    const jid = `joint_${link.linkId}`;
    applyJointMotorCommand(world, {
      jointId: jid,
      enabled: true,
      targetAngleDeg: link.jointKind === 'revolute' ? 0 : ([0, 0, 0] as Vec3),
      stiffness: 65,
      damping: 7.5,
      maxTorqueNm: 50,
    });
  }

  const totalSteps = Math.max(1, Math.round(durationSec / fixedDt));
  const totalDisplayFrames = Math.max(1, Math.round(durationSec * displayFps) + 1);
  const frameByStep = new Map<number, number[]>();
  for (let f = 0; f < totalDisplayFrames; f++) {
    const s = Math.min(totalSteps, Math.round((f / displayFps) / fixedDt));
    const arr = frameByStep.get(s) ?? [];
    arr.push(f);
    frameByStep.set(s, arr);
  }

  const frames: BalanceFrameDiagnostic[] = [];
  let pushApplied = false;
  let prevHeadVel: Vec3 = [0, 0, 0];
  let prevRootPos: Vec3 = [...initRootPos] as Vec3;
  let lastAppliedBalForce: Vec3 = [0, 0, 0];

  let overflowSqSum = 0;
  let headAccelSqSum = 0;
  let metricCount = 0;
  let peakOverflowM = 0;
  let peakHeadAccelMps2 = 0;
  let peakBalanceForceN = 0;
  let unstable = false;
  let instabilityFrame: number | null = null;
  let instabilityReason: string | null = null;
  let hasNonFinite = false;
  let frozenOrTeleported = false;
  let recoveryTimeSec: number | null = null;
  let sawPostPushOverflow = false;

  const computeCurrentCom = (states: Record<string, PhysicsBodyState>): CompositeComResult => {
    const segs: MassSegmentSample[] = spec.links.map((l) => {
      const st = states[l.linkId]!;
      return {
        id: l.linkId,
        position: st.position,
        velocity: st.linearVelocity,
        massKg: l.massKg,
      };
    });
    return computeCompositeCenterOfMass(segs);
  };

  const resolveSupportAtTime = (t: number): {
    planned: BalanceFrameDiagnostic['plannedSupport'];
    actualFeet: Array<'left' | 'right'>;
    polygon: SupportPolygonResult;
  } => {
    const isSingle =
      stancePlan === 'single_left' || (stancePlan === 'double_to_single_left' && t >= singleSwitchSec);
    const planned: BalanceFrameDiagnostic['plannedSupport'] = isSingle ? 'single_left' : 'double_stance';
    const actualFeet: Array<'left' | 'right'> = isSingle ? ['left'] : ['left', 'right'];
    const halfW = 0.045;
    const halfL = 0.095;
    const pts: Vec2XZ[] = [];
    if (actualFeet.includes('left')) pts.push(...buildFootContactPatch(leftFootInitXZ, halfW, halfL));
    if (actualFeet.includes('right')) pts.push(...buildFootContactPatch(rightFootInitXZ, halfW, halfL));
    const polygon = computeSupportPolygonXZ(pts, 'flat_stance');
    return { planned, actualFeet, polygon };
  };

  try {
    for (let step = 0; step <= totalSteps; step++) {
      const t = step * fixedDt;

      if (step > 0) {
        if (!pushApplied && t >= pushTimeSec - 1e-9) {
          world.applyImpulse(rootLink.linkId, pushImpulseNs);
          pushApplied = true;
        }

        const states = world.getAllBodyStates();
        const rState = states[rootLink.linkId]!;
        const comRes = computeCurrentCom(states);
        const { polygon } = resolveSupportAtTime(t);
        const targetXZ = polygon.centroidXZ;

        // 1. Base stance support (identical in OFF and ON!)
        const posErrBase: Vec3 = [
          targetXZ[0] - rState.position[0],
          initRootPos[1] - rState.position[1],
          targetXZ[1] - rState.position[2],
        ];
        const baseForce = clampVec3(
          [
            baseSupport.stiffnessNPerM * posErrBase[0] - baseSupport.dampingNsPerM * rState.linearVelocity[0],
            baseSupport.stiffnessNPerM * posErrBase[1] - baseSupport.dampingNsPerM * rState.linearVelocity[1] + instance.manifest.totalMassKg * 9.81,
            baseSupport.stiffnessNPerM * posErrBase[2] - baseSupport.dampingNsPerM * rState.linearVelocity[2],
          ],
          baseSupport.maxForceN,
        );
        world.applyForce(rootLink.linkId, baseForce);

        const rEuler = quatToEulerXYZ(rState.rotation);
        const baseTorque = clampVec3(
          [
            -baseSupport.uprightStiffnessNmPerRad * rEuler[0] - baseSupport.uprightDampingNmsPerRad * rState.angularVelocity[0],
            -baseSupport.uprightStiffnessNmPerRad * rEuler[1] - baseSupport.uprightDampingNmsPerRad * rState.angularVelocity[1],
            -baseSupport.uprightStiffnessNmPerRad * rEuler[2] - baseSupport.uprightDampingNmsPerRad * rState.angularVelocity[2],
          ],
          baseSupport.maxUprightTorqueNm,
        );
        world.applyTorque(rootLink.linkId, baseTorque);

        // 2. Active CoM / XCoM balance feedback (bounded! Only active when feedbackEnabled === true)
        if (options.feedbackEnabled) {
          const xcomXZ = computeDynamicCapturePointXZ(comRes.com, comRes.comVelocity);
          const errX = targetXZ[0] - xcomXZ[0];
          const errZ = targetXZ[1] - xcomXZ[1];
          const corrForce = clampVec3(
            [
              feedbackGains.kpNPerM * errX - feedbackGains.kdNsPerM * comRes.comVelocity[0],
              0,
              feedbackGains.kpNPerM * errZ - feedbackGains.kdNsPerM * comRes.comVelocity[2],
            ],
            feedbackGains.maxCorrectionForceN,
          );
          world.applyForce(rootLink.linkId, corrForce);
          lastAppliedBalForce = corrForce;
          peakBalanceForceN = Math.max(peakBalanceForceN, Math.hypot(corrForce[0], corrForce[1], corrForce[2]));

          const corrTorque = clampVec3(
            [
              -feedbackGains.maxCorrectionTorqueNm * 0.6 * rEuler[0],
              0,
              -feedbackGains.maxCorrectionTorqueNm * 0.6 * rEuler[2],
            ],
            feedbackGains.maxCorrectionTorqueNm,
          );
          world.applyTorque(rootLink.linkId, corrTorque);
        } else {
          lastAppliedBalForce = [0, 0, 0];
        }

        // Lift right leg hip slightly during single_left stance to reflect planned single-foot shift
        if (
          stancePlan === 'single_left' ||
          (stancePlan === 'double_to_single_left' && t >= singleSwitchSec)
        ) {
          const hipR = spec.links.find((l) => l.jointId === 'hip_r');
          if (hipR) {
            applyJointMotorCommand(world, {
              jointId: `joint_${hipR.linkId}`,
              enabled: true,
              targetAngleDeg: [-22, 0, 0],
              stiffness: 65,
              damping: 7.5,
              maxTorqueNm: 50,
            });
          }
        }

        world.stepFixed();
      }

      const fList = frameByStep.get(step);
      if (!fList) continue;

      const states = world.getAllBodyStates();
      const comRes = computeCurrentCom(states);
      const { planned, actualFeet, polygon } = resolveSupportAtTime(t);
      const xcomXZ = computeDynamicCapturePointXZ(comRes.com, comRes.comVelocity);
      const comOverflowM = computeSupportOverflowDistanceM([comRes.com[0], comRes.com[2]], polygon);
      const xcomOverflowM = computeSupportOverflowDistanceM(xcomXZ, polygon);

      const headState = states[headLink.linkId]!;
      const frameDt = 1 / displayFps;
      const headAccel =
        step === 0
          ? 0
          : Math.hypot(
              (headState.linearVelocity[0] - prevHeadVel[0]) / frameDt,
              (headState.linearVelocity[1] - prevHeadVel[1]) / frameDt,
              (headState.linearVelocity[2] - prevHeadVel[2]) / frameDt,
            );
      prevHeadVel = [...headState.linearVelocity] as Vec3;

      const curRootPos = states[rootLink.linkId]!.position;
      if (step > 0) {
        const stepJump = Math.hypot(
          curRootPos[0] - prevRootPos[0],
          curRootPos[1] - prevRootPos[1],
          curRootPos[2] - prevRootPos[2],
        );
        if (stepJump > 0.35) frozenOrTeleported = true;
      }
      prevRootPos = [...curRootPos] as Vec3;

      if (!Number.isFinite(comOverflowM) || !Number.isFinite(xcomOverflowM) || !Number.isFinite(headAccel)) {
        hasNonFinite = true;
      }

      const frameUnstable = xcomOverflowM > instabilityThresholdM || curRootPos[1] < initRootPos[1] * 0.45;
      const supportState: MotionQaSupportState = frameUnstable ? 'unstable' : 'flat_stance';

      if (t >= pushTimeSec - 1e-6) {
        overflowSqSum += xcomOverflowM * xcomOverflowM;
        headAccelSqSum += headAccel * headAccel;
        metricCount++;
        peakOverflowM = Math.max(peakOverflowM, xcomOverflowM);
        peakHeadAccelMps2 = Math.max(peakHeadAccelMps2, headAccel);
        if (xcomOverflowM > 0.015) sawPostPushOverflow = true;
        if (sawPostPushOverflow && recoveryTimeSec === null && xcomOverflowM <= 0.01 && !frameUnstable) {
          recoveryTimeSec = Math.round((t - pushTimeSec) * 1000) / 1000;
        }
      }

      for (const f of fList) {
        if (frameUnstable && !unstable) {
          unstable = true;
          instabilityFrame = f;
          instabilityReason = `xcom_overflow_exceeded:${xcomOverflowM.toFixed(3)}m>${instabilityThresholdM}m`;
        }
        frames.push({
          frame: f,
          timeSec: Math.round((f / displayFps) * 1e6) / 1e6,
          plannedSupport: planned,
          actualContactFeet: actualFeet,
          supportState,
          staticSupportApplicable: polygon.applicable,
          com: comRes.com,
          comVelocity: comRes.comVelocity,
          dynamicCapturePointXZ: xcomXZ,
          supportCentroidXZ: polygon.centroidXZ,
          comOverflowM: Math.round(comOverflowM * 1e5) / 1e5,
          xcomOverflowM: Math.round(xcomOverflowM * 1e5) / 1e5,
          headAccelerationMps2: Math.round(headAccel * 1e3) / 1e3,
          appliedBalanceForceN: [...lastAppliedBalForce] as Vec3,
          unstable: frameUnstable,
        });
      }
    }

    const overflowRmsM = metricCount > 0 ? Math.sqrt(overflowSqSum / metricCount) : 0;
    const headAccelRmsMps2 = metricCount > 0 ? Math.sqrt(headAccelSqSum / metricCount) : 0;

    return {
      ok: !hasNonFinite,
      feedbackEnabled: options.feedbackEnabled,
      stancePlan,
      fixedDt,
      displayFps,
      measurementWindowSec: [pushTimeSec, durationSec],
      overflowRmsM: Math.round(overflowRmsM * 1e5) / 1e5,
      peakOverflowM: Math.round(peakOverflowM * 1e5) / 1e5,
      headAccelRmsMps2: Math.round(headAccelRmsMps2 * 1e3) / 1e3,
      peakHeadAccelMps2: Math.round(peakHeadAccelMps2 * 1e3) / 1e3,
      peakBalanceForceN: Math.round(peakBalanceForceN * 1e3) / 1e3,
      recoveryTimeSec,
      unstable,
      instabilityFrame,
      instabilityReason,
      hasNonFinite,
      frozenOrTeleported,
      frames,
    };
  } finally {
    instance.dispose();
  }
}

export function runThreeTierBalanceComparison(
  renderRig: CharacterRigDefinition,
): BalanceTierComparison[] {
  const tiers: Array<{ id: string; impulse: Vec3; expectedRecoverable: boolean }> = [
    { id: 'tier1_mild_push', impulse: [14, 0, 0], expectedRecoverable: true },
    { id: 'tier2_moderate_push', impulse: [26, 0, 0], expectedRecoverable: true },
    { id: 'tier3_excessive_push', impulse: [110, 0, 0], expectedRecoverable: false },
  ];

  return tiers.map((tier) => {
    const off = runBalanceFeedbackSimulation(renderRig, {
      feedbackEnabled: false,
      pushTimeSec: 0.25,
      pushImpulseNs: tier.impulse,
      durationSec: 2.0,
    });
    const on = runBalanceFeedbackSimulation(renderRig, {
      feedbackEnabled: true,
      pushTimeSec: 0.25,
      pushImpulseNs: tier.impulse,
      durationSec: 2.0,
    });
    const delta = Math.round((on.overflowRmsM - off.overflowRmsM) * 1e5) / 1e5;
    return {
      tierId: tier.id,
      pushImpulseNs: tier.impulse,
      expectedRecoverable: tier.expectedRecoverable,
      off,
      on,
      overflowRmsDeltaM: delta,
      overflowRmsImproved: on.overflowRmsM < off.overflowRmsM,
      sideEffects: {
        headAccelRmsDeltaMps2: Math.round((on.headAccelRmsMps2 - off.headAccelRmsMps2) * 1e3) / 1e3,
        peakBalanceForceN: on.peakBalanceForceN,
        recoveryTimeDeltaSec:
          on.recoveryTimeSec !== null && off.recoveryTimeSec !== null
            ? Math.round((on.recoveryTimeSec - off.recoveryTimeSec) * 1000) / 1000
            : null,
      },
    };
  });
}
