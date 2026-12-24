// Read-only per-frame Motion QA analyzer for @chengzhiyi/pi-3d.
// Zero DOM / Three.js dependencies. Never mutates input scenes or trajectories.
// Distinguishes measured contact, authored target, proxy geometry, and estimated CoM;
// never labels surface proximity as real load or pressure.

import type { Vec3 } from './types.ts';
import type {
  CharacterRigDefinition,
  EvaluatedAnimationFrame,
  EvaluatedRigAnimation,
  RigJointDefinition,
  Scene3DAnimationSpec,
} from './animation.ts';
import {
  LENGTH_UNIT_TO_METERS,
  evaluateCharacterAnimationAt,
  validateSceneAnimation,
} from './animation.ts';
import type { Scene3DDocument } from './types.ts';
import { evaluateSceneAt } from './timeline.ts';

export const MOTION_QA_SCHEMA_VERSION = 1 as const;

export type MotionQaEvidenceSource =
  | 'measured_contact'
  | 'authored_target'
  | 'proxy_geometry'
  | 'estimated_com';

export type MotionQaSupportState =
  | 'flat_stance'
  | 'toe_roll'
  | 'airborne_run'
  | 'unstable'
  | 'intentional_unreachable'
  | 'unknown';

export type MotionQaGraspPhase =
  | 'inactive'
  | 'approach'
  | 'hold'
  | 'release'
  | 'intentional_unreachable'
  | 'unknown';

export type MotionQaAnomalyKind =
  | 'bone_length_drift'
  | 'joint_limit_exceeded'
  | 'foot_slip'
  | 'ground_penetration'
  | 'grasp_offset'
  | 'palm_orientation_reversed'
  | 'fingertip_gap'
  | 'custom_balance';

export type MotionQaCheckCategory =
  | 'bone_length'
  | 'joint_limits'
  | 'foot_slip'
  | 'ground_penetration'
  | 'grasp_offset'
  | 'palm_orientation'
  | 'fingertip_contact'
  | 'dynamic_balance';

export type MotionQaSide = 'left' | 'right' | 'center';

export interface MotionQaThresholds {
  /** Allowed fractional bone length drift (default `0.01` = 1%). */
  boneLengthRatio: number;
  /** Allowed flat-stance foot horizontal slip in meters (default `0.01` = 1 cm). */
  footSlipM: number;
  /** Allowed ground penetration depth in meters (default `0.01` = 1 cm). */
  groundPenetrationM: number;
  /** Allowed active hold/contact grasp offset in meters (default `0.01` = 1 cm). */
  graspOffsetM: number;
  /** Minimum palm-to-target normal dot product during hold/contact (default `0.85`). */
  palmNormalMinDot: number;
  /** Allowed fingertip surface gap in meters when finger pads are sampled (default `0.002` = 2 mm). */
  fingertipGapM: number;
  /** Extra joint limit margin in radians (default `0`). */
  jointLimitMarginRad: number;
}

export const DEFAULT_MOTION_QA_THRESHOLDS: Readonly<MotionQaThresholds> = Object.freeze({
  boneLengthRatio: 0.01,
  footSlipM: 0.01,
  groundPenetrationM: 0.01,
  graspOffsetM: 0.01,
  palmNormalMinDot: 0.85,
  fingertipGapM: 0.002,
  jointLimitMarginRad: 0,
});

export interface MotionQaJointSample {
  jointId: string;
  parentId: string | null;
  slot?: string;
  /** World-space joint position in meters. */
  worldPosition: Vec3;
  /** Local Euler XYZ rotation in radians (optional). */
  localRotationRad?: Vec3;
  /** Reference bone length from parent in meters (omitted or <=0 => unchecked). */
  referenceLengthM?: number;
  /** Optional local angular limits per axis in radians. */
  limitsRad?: {
    x?: [number, number];
    y?: [number, number];
    z?: [number, number];
  };
}

export interface MotionQaFootContactSample {
  side: 'left' | 'right';
  jointId: string;
  worldPosition: Vec3;
  toePosition?: Vec3;
  supportState: MotionQaSupportState;
  groundY?: number;
  evidenceSource: MotionQaEvidenceSource;
  /** Proximity/distance never implies real load/pressure unless explicitly measured. */
  hasMeasuredForce?: boolean;
}

export interface MotionQaGraspSample {
  side: 'left' | 'right';
  jointId: string;
  phase: MotionQaGraspPhase;
  wristWorldPosition: Vec3;
  targetWorldPosition?: Vec3;
  /** Unit palm outward normal in world space (optional; omitted => palm check marked unchecked). */
  palmNormal?: Vec3;
  /** Expected target outward/opposing palm normal in world space. */
  targetPalmNormal?: Vec3;
  /** Optional fingertip surface distances in meters (`undefined` => fingertip check marked unchecked). */
  fingertipGapsM?: ReadonlyArray<{
    fingerId: string;
    gapM: number;
    penetrationM?: number;
  }>;
  evidenceSource: MotionQaEvidenceSource;
  hasMeasuredForce?: boolean;
}

export interface MotionQaBalanceSample {
  estimatedCom?: Vec3;
  supportCenter?: Vec3;
  overflowDistanceM?: number;
  maxAllowedOverflowM?: number;
  supportState: MotionQaSupportState;
  evidenceSource: MotionQaEvidenceSource;
}

export interface MotionQaRigFrameInput {
  rigId: string;
  joints: readonly MotionQaJointSample[];
  feet?: readonly MotionQaFootContactSample[];
  grasps?: readonly MotionQaGraspSample[];
  balance?: MotionQaBalanceSample;
}

export interface MotionQaTrajectoryFrame {
  frame: number;
  timeSec: number;
  rigs: readonly MotionQaRigFrameInput[];
}

export interface MotionQaAnomalyInterval {
  id: string;
  kind: MotionQaAnomalyKind;
  category: MotionQaCheckCategory;
  rigId: string;
  jointId: string;
  side?: MotionQaSide;
  startFrame: number;
  endFrame: number;
  firstAnomalyFrame: number;
  peakFrame: number;
  peakTimeSec: number;
  peakValue: number;
  unit: '%' | 'm' | 'rad' | 'dot';
  threshold: number;
  evidenceSource: MotionQaEvidenceSource;
  impliesRealPressure: boolean;
  message: string;
}

export interface MotionQaCategoryCoverage {
  category: MotionQaCheckCategory;
  status: 'checked' | 'partial' | 'unchecked';
  checkedFrames: number;
  uncheckedFrames: number;
  totalFrames: number;
  uncheckedReasons: string[];
  anomalyCount: number;
  maxMeasuredValue: number | null;
  unit: '%' | 'm' | 'rad' | 'dot';
  threshold: number;
}

export interface MotionQaFrameOverlayMarker {
  kind: MotionQaAnomalyKind;
  rigId: string;
  jointId: string;
  side?: MotionQaSide;
  worldPosition?: Vec3;
  value: number;
  unit: '%' | 'm' | 'rad' | 'dot';
  evidenceSource: MotionQaEvidenceSource;
  impliesRealPressure: boolean;
}

export interface MotionQaFrameOverlay {
  frame: number;
  timeSec: number;
  supportStates: Record<string, Record<string, MotionQaSupportState>>;
  estimatedComByRig: Record<string, { position: Vec3; evidenceSource: MotionQaEvidenceSource }>;
  markers: MotionQaFrameOverlayMarker[];
}

export interface MotionQaReport {
  schemaVersion: typeof MOTION_QA_SCHEMA_VERSION;
  readOnly: true;
  fps: number;
  evaluatedFrames: number;
  sampleCount: number;
  batchDurationMs: number;
  thresholds: MotionQaThresholds;
  passed: boolean;
  firstAnomalyFrame: number | null;
  peakAnomalyFrame: number | null;
  anomalies: MotionQaAnomalyInterval[];
  coverage: Record<MotionQaCheckCategory, MotionQaCategoryCoverage>;
  evidenceSourcesUsed: MotionQaEvidenceSource[];
  overlays: MotionQaFrameOverlay[];
}

export interface MotionQaComparison {
  thresholdsMatch: boolean;
  coverageMatch: boolean;
  beforePassed: boolean;
  afterPassed: boolean;
  beforeAnomalyCount: number;
  afterAnomalyCount: number;
  categoryDeltas: Record<
    MotionQaCheckCategory,
    {
      beforeMax: number | null;
      afterMax: number | null;
      delta: number | null;
      unit: '%' | 'm' | 'rad' | 'dot';
      beforeAnomalies: number;
      afterAnomalies: number;
    }
  >;
}

// ---------------------------------------------------------------------------
// Pure vector helpers
// ---------------------------------------------------------------------------

function dist3(a: Vec3, b: Vec3): number {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = a[2] - b[2];
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function distXZ(a: Vec3, b: Vec3): number {
  const dx = a[0] - b[0];
  const dz = a[2] - b[2];
  return Math.sqrt(dx * dx + dz * dz);
}

function normalizeVec3(v: Vec3): Vec3 | null {
  const len = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
  if (!Number.isFinite(len) || len <= 1e-8) return null;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function isFiniteVec3(v: unknown): v is Vec3 {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    typeof v[0] === 'number' &&
    Number.isFinite(v[0]) &&
    typeof v[1] === 'number' &&
    Number.isFinite(v[1]) &&
    typeof v[2] === 'number' &&
    Number.isFinite(v[2])
  );
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

// ---------------------------------------------------------------------------
// Internal interval accumulator
// ---------------------------------------------------------------------------

interface FrameHit {
  frame: number;
  timeSec: number;
  value: number;
  /** Severity score where higher is worse (handles palm dot where lower dot is worse). */
  severity: number;
  worldPosition?: Vec3;
  evidenceSource: MotionQaEvidenceSource;
  impliesRealPressure: boolean;
  message: string;
}

interface HitBucket {
  kind: MotionQaAnomalyKind;
  category: MotionQaCheckCategory;
  rigId: string;
  jointId: string;
  side?: MotionQaSide;
  unit: '%' | 'm' | 'rad' | 'dot';
  threshold: number;
  hits: FrameHit[];
}

function collapseBucketToIntervals(bucket: HitBucket, idStart: number): MotionQaAnomalyInterval[] {
  if (bucket.hits.length === 0) return [];
  const sorted = [...bucket.hits].sort((a, b) => a.frame - b.frame);
  const intervals: MotionQaAnomalyInterval[] = [];
  let runStart = 0;
  let nextId = idStart;

  const flush = (startIdx: number, endIdx: number): void => {
    const first = sorted[startIdx]!;
    const last = sorted[endIdx]!;
    let peak = first;
    for (let i = startIdx + 1; i <= endIdx; i++) {
      if (sorted[i]!.severity > peak.severity) {
        peak = sorted[i]!;
      }
    }
    intervals.push({
      id: `mqa_${nextId++}`,
      kind: bucket.kind,
      category: bucket.category,
      rigId: bucket.rigId,
      jointId: bucket.jointId,
      ...(bucket.side ? { side: bucket.side } : {}),
      startFrame: first.frame,
      endFrame: last.frame,
      firstAnomalyFrame: first.frame,
      peakFrame: peak.frame,
      peakTimeSec: round6(peak.timeSec),
      peakValue: round6(peak.value),
      unit: bucket.unit,
      threshold: bucket.threshold,
      evidenceSource: peak.evidenceSource,
      impliesRealPressure: peak.impliesRealPressure,
      message: peak.message,
    });
  };

  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.frame > sorted[i - 1]!.frame + 1) {
      flush(runStart, i - 1);
      runStart = i;
    }
  }
  flush(runStart, sorted.length - 1);
  return intervals;
}

// ---------------------------------------------------------------------------
// Core read-only trajectory analyzer
// ---------------------------------------------------------------------------

export function analyzeMotionQaTrajectory(
  frames: readonly MotionQaTrajectoryFrame[],
  options: {
    fps?: number;
    thresholds?: Partial<MotionQaThresholds>;
  } = {},
): MotionQaReport {
  const t0 = performance.now();
  const fps = typeof options.fps === 'number' && Number.isFinite(options.fps) && options.fps > 0 ? options.fps : 25;
  const thresholds: MotionQaThresholds = {
    boneLengthRatio: options.thresholds?.boneLengthRatio ?? DEFAULT_MOTION_QA_THRESHOLDS.boneLengthRatio,
    footSlipM: options.thresholds?.footSlipM ?? DEFAULT_MOTION_QA_THRESHOLDS.footSlipM,
    groundPenetrationM: options.thresholds?.groundPenetrationM ?? DEFAULT_MOTION_QA_THRESHOLDS.groundPenetrationM,
    graspOffsetM: options.thresholds?.graspOffsetM ?? DEFAULT_MOTION_QA_THRESHOLDS.graspOffsetM,
    palmNormalMinDot: options.thresholds?.palmNormalMinDot ?? DEFAULT_MOTION_QA_THRESHOLDS.palmNormalMinDot,
    fingertipGapM: options.thresholds?.fingertipGapM ?? DEFAULT_MOTION_QA_THRESHOLDS.fingertipGapM,
    jointLimitMarginRad: options.thresholds?.jointLimitMarginRad ?? DEFAULT_MOTION_QA_THRESHOLDS.jointLimitMarginRad,
  };

  const orderedFrames = [...frames].sort((a, b) => a.frame - b.frame);
  const totalFrames = orderedFrames.length;

  const categories: MotionQaCheckCategory[] = [
    'bone_length',
    'joint_limits',
    'foot_slip',
    'ground_penetration',
    'grasp_offset',
    'palm_orientation',
    'fingertip_contact',
    'dynamic_balance',
  ];

  const categoryUnit: Record<MotionQaCheckCategory, '%' | 'm' | 'rad' | 'dot'> = {
    bone_length: '%',
    joint_limits: 'rad',
    foot_slip: 'm',
    ground_penetration: 'm',
    grasp_offset: 'm',
    palm_orientation: 'dot',
    fingertip_contact: 'm',
    dynamic_balance: 'm',
  };

  const categoryThreshold: Record<MotionQaCheckCategory, number> = {
    bone_length: round6(thresholds.boneLengthRatio * 100),
    joint_limits: thresholds.jointLimitMarginRad,
    foot_slip: thresholds.footSlipM,
    ground_penetration: thresholds.groundPenetrationM,
    grasp_offset: thresholds.graspOffsetM,
    palm_orientation: thresholds.palmNormalMinDot,
    fingertip_contact: thresholds.fingertipGapM,
    dynamic_balance: 0,
  };

  const checkedFrameSets: Record<MotionQaCheckCategory, Set<number>> = {
    bone_length: new Set(),
    joint_limits: new Set(),
    foot_slip: new Set(),
    ground_penetration: new Set(),
    grasp_offset: new Set(),
    palm_orientation: new Set(),
    fingertip_contact: new Set(),
    dynamic_balance: new Set(),
  };

  const uncheckedReasons: Record<MotionQaCheckCategory, Set<string>> = {
    bone_length: new Set(),
    joint_limits: new Set(),
    foot_slip: new Set(),
    ground_penetration: new Set(),
    grasp_offset: new Set(),
    palm_orientation: new Set(),
    fingertip_contact: new Set(),
    dynamic_balance: new Set(),
  };

  const maxMeasured: Record<MotionQaCheckCategory, number | null> = {
    bone_length: null,
    joint_limits: null,
    foot_slip: null,
    ground_penetration: null,
    grasp_offset: null,
    palm_orientation: null,
    fingertip_contact: null,
    dynamic_balance: null,
  };

  const updateMax = (cat: MotionQaCheckCategory, val: number): void => {
    if (!Number.isFinite(val)) return;
    if (cat === 'palm_orientation') {
      // Lower dot is worse; track worst (minimum) dot in maxMeasured for convergence comparison.
      if (maxMeasured[cat] === null || val < maxMeasured[cat]!) {
        maxMeasured[cat] = round6(val);
      }
      return;
    }
    if (maxMeasured[cat] === null || val > maxMeasured[cat]!) {
      maxMeasured[cat] = round6(val);
    }
  };

  const buckets = new Map<string, HitBucket>();
  const evidenceSourcesSet = new Set<MotionQaEvidenceSource>();
  const overlays: MotionQaFrameOverlay[] = [];

  // Track flat-stance foot anchors across consecutive flat_stance frames per rig+foot.
  const footStanceAnchor = new Map<string, { anchorPos: Vec3; lastFrame: number; lastState: MotionQaSupportState }>();
  let sampleCount = 0;

  const recordHit = (
    bucketKey: string,
    meta: Omit<HitBucket, 'hits'>,
    hit: FrameHit,
    frameMarkers: MotionQaFrameOverlayMarker[],
  ): void => {
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = { ...meta, hits: [] };
      buckets.set(bucketKey, bucket);
    }
    bucket.hits.push(hit);
    evidenceSourcesSet.add(hit.evidenceSource);
    frameMarkers.push({
      kind: meta.kind,
      rigId: meta.rigId,
      jointId: meta.jointId,
      ...(meta.side ? { side: meta.side } : {}),
      ...(hit.worldPosition ? { worldPosition: [...hit.worldPosition] as Vec3 } : {}),
      value: round6(hit.value),
      unit: meta.unit,
      evidenceSource: hit.evidenceSource,
      impliesRealPressure: hit.impliesRealPressure,
    });
  };

  for (const frameData of orderedFrames) {
    const frameMarkers: MotionQaFrameOverlayMarker[] = [];
    const supportStates: Record<string, Record<string, MotionQaSupportState>> = {};
    const estimatedComByRig: Record<string, { position: Vec3; evidenceSource: MotionQaEvidenceSource }> = {};

    for (const rig of frameData.rigs) {
      const jointById = new Map<string, MotionQaJointSample>();
      for (const j of rig.joints) {
        jointById.set(j.jointId, j);
        sampleCount++;
      }

      // 1. Bone length & 2. Joint limits
      let frameHadRefBone = false;
      let frameHadJointLimit = false;
      for (const j of rig.joints) {
        if (j.parentId) {
          const parent = jointById.get(j.parentId);
          if (
            parent &&
            typeof j.referenceLengthM === 'number' &&
            Number.isFinite(j.referenceLengthM) &&
            j.referenceLengthM > 1e-6 &&
            isFiniteVec3(j.worldPosition) &&
            isFiniteVec3(parent.worldPosition)
          ) {
            frameHadRefBone = true;
            const actualLen = dist3(j.worldPosition, parent.worldPosition);
            const ratio = Math.abs(actualLen - j.referenceLengthM) / j.referenceLengthM;
            const pct = ratio * 100;
            updateMax('bone_length', pct);
            if (ratio > thresholds.boneLengthRatio + 1e-9) {
              recordHit(
                `bone_length:${rig.rigId}:${j.jointId}`,
                {
                  kind: 'bone_length_drift',
                  category: 'bone_length',
                  rigId: rig.rigId,
                  jointId: j.jointId,
                  unit: '%',
                  threshold: round6(thresholds.boneLengthRatio * 100),
                },
                {
                  frame: frameData.frame,
                  timeSec: frameData.timeSec,
                  value: pct,
                  severity: pct,
                  worldPosition: j.worldPosition,
                  evidenceSource: 'proxy_geometry',
                  impliesRealPressure: false,
                  message: `Rig "${rig.rigId}" joint "${j.jointId}" bone length drifted ${pct.toFixed(2)}% (actual ${actualLen.toFixed(4)}m vs ref ${j.referenceLengthM.toFixed(4)}m, limit ${(thresholds.boneLengthRatio * 100).toFixed(2)}%)`,
                },
                frameMarkers,
              );
            }
          } else if (parent && (j.referenceLengthM === undefined || j.referenceLengthM <= 0)) {
            uncheckedReasons.bone_length.add(`missing_reference_bone_length:${rig.rigId}:${j.jointId}`);
          }
        }

        if (j.limitsRad && j.localRotationRad && isFiniteVec3(j.localRotationRad)) {
          const axes: Array<['x' | 'y' | 'z', number]> = [
            ['x', 0],
            ['y', 1],
            ['z', 2],
          ];
          for (const [axisName, idx] of axes) {
            const lim = j.limitsRad[axisName];
            if (!lim) continue;
            frameHadJointLimit = true;
            const angle = j.localRotationRad[idx]!;
            const low = lim[0] - thresholds.jointLimitMarginRad;
            const high = lim[1] + thresholds.jointLimitMarginRad;
            let violation = 0;
            if (angle < low) violation = low - angle;
            else if (angle > high) violation = angle - high;
            updateMax('joint_limits', violation);
            if (violation > 1e-9) {
              recordHit(
                `joint_limit:${rig.rigId}:${j.jointId}:${axisName}`,
                {
                  kind: 'joint_limit_exceeded',
                  category: 'joint_limits',
                  rigId: rig.rigId,
                  jointId: j.jointId,
                  unit: 'rad',
                  threshold: thresholds.jointLimitMarginRad,
                },
                {
                  frame: frameData.frame,
                  timeSec: frameData.timeSec,
                  value: violation,
                  severity: violation,
                  worldPosition: j.worldPosition,
                  evidenceSource: 'proxy_geometry',
                  impliesRealPressure: false,
                  message: `Rig "${rig.rigId}" joint "${j.jointId}" axis ${axisName} exceeded limit by ${violation.toFixed(4)} rad (angle ${angle.toFixed(4)} rad outside [${lim[0].toFixed(3)}, ${lim[1].toFixed(3)}])`,
                },
                frameMarkers,
              );
            }
          }
        }
      }
      if (frameHadRefBone) {
        checkedFrameSets.bone_length.add(frameData.frame);
      } else {
        uncheckedReasons.bone_length.add(`no_reference_bone_lengths:${rig.rigId}`);
      }
      if (frameHadJointLimit) {
        checkedFrameSets.joint_limits.add(frameData.frame);
      } else {
        uncheckedReasons.joint_limits.add(`missing_joint_limits:${rig.rigId}`);
      }

      // 3. Foot support, slip & 4. Ground penetration
      const rigSupportMap: Record<string, MotionQaSupportState> = {};
      if (rig.feet && rig.feet.length > 0) {
        let checkedSlip = false;
        let checkedPen = false;
        for (const foot of rig.feet) {
          rigSupportMap[foot.jointId] = foot.supportState;
          evidenceSourcesSet.add(foot.evidenceSource);
          const key = `${rig.rigId}:${foot.jointId}`;
          const prev = footStanceAnchor.get(key);

          // Ground penetration check (whenever groundY is supplied and finite)
          if (typeof foot.groundY === 'number' && Number.isFinite(foot.groundY) && isFiniteVec3(foot.worldPosition)) {
            checkedPen = true;
            const pen = Math.max(0, foot.groundY - foot.worldPosition[1]);
            updateMax('ground_penetration', pen);
            if (pen > thresholds.groundPenetrationM + 1e-9) {
              recordHit(
                `ground_pen:${rig.rigId}:${foot.jointId}`,
                {
                  kind: 'ground_penetration',
                  category: 'ground_penetration',
                  rigId: rig.rigId,
                  jointId: foot.jointId,
                  side: foot.side,
                  unit: 'm',
                  threshold: thresholds.groundPenetrationM,
                },
                {
                  frame: frameData.frame,
                  timeSec: frameData.timeSec,
                  value: pen,
                  severity: pen,
                  worldPosition: foot.worldPosition,
                  evidenceSource: foot.evidenceSource,
                  impliesRealPressure: Boolean(foot.hasMeasuredForce),
                  message: `Rig "${rig.rigId}" ${foot.side} foot "${foot.jointId}" penetrated ground by ${(pen * 100).toFixed(2)} cm (limit ${(thresholds.groundPenetrationM * 100).toFixed(2)} cm)`,
                },
                frameMarkers,
              );
            }
          } else {
            uncheckedReasons.ground_penetration.add(`missing_ground_plane:${rig.rigId}:${foot.jointId}`);
          }

          // Foot slip check — strictly gated by supportState!
          if (foot.supportState === 'flat_stance' && isFiniteVec3(foot.worldPosition)) {
            checkedSlip = true;
            if (prev && prev.lastState === 'flat_stance' && frameData.frame === prev.lastFrame + 1) {
              const slip = distXZ(foot.worldPosition, prev.anchorPos);
              updateMax('foot_slip', slip);
              if (slip > thresholds.footSlipM + 1e-9) {
                recordHit(
                  `foot_slip:${rig.rigId}:${foot.jointId}`,
                  {
                    kind: 'foot_slip',
                    category: 'foot_slip',
                    rigId: rig.rigId,
                    jointId: foot.jointId,
                    side: foot.side,
                    unit: 'm',
                    threshold: thresholds.footSlipM,
                  },
                  {
                    frame: frameData.frame,
                    timeSec: frameData.timeSec,
                    value: slip,
                    severity: slip,
                    worldPosition: foot.worldPosition,
                    evidenceSource: foot.evidenceSource,
                    impliesRealPressure: Boolean(foot.hasMeasuredForce),
                    message: `Rig "${rig.rigId}" ${foot.side} foot "${foot.jointId}" slipped ${(slip * 100).toFixed(2)} cm during flat_stance (limit ${(thresholds.footSlipM * 100).toFixed(2)} cm)`,
                  },
                  frameMarkers,
                );
              }
              footStanceAnchor.set(key, {
                anchorPos: prev.anchorPos,
                lastFrame: frameData.frame,
                lastState: 'flat_stance',
              });
            } else {
              footStanceAnchor.set(key, {
                anchorPos: [...foot.worldPosition] as Vec3,
                lastFrame: frameData.frame,
                lastState: 'flat_stance',
              });
              updateMax('foot_slip', 0);
            }
          } else if (foot.supportState === 'toe_roll') {
            // Toe roll checks toe pivot when provided; does NOT treat heel-lift as flat-stance slip.
            const pivot = isFiniteVec3(foot.toePosition) ? foot.toePosition : null;
            if (pivot) {
              checkedSlip = true;
              if (prev && prev.lastState === 'toe_roll' && frameData.frame === prev.lastFrame + 1) {
                const toeSlip = distXZ(pivot, prev.anchorPos);
                updateMax('foot_slip', toeSlip);
                if (toeSlip > thresholds.footSlipM + 1e-9) {
                  recordHit(
                    `foot_slip:${rig.rigId}:${foot.jointId}`,
                    {
                      kind: 'foot_slip',
                      category: 'foot_slip',
                      rigId: rig.rigId,
                      jointId: foot.jointId,
                      side: foot.side,
                      unit: 'm',
                      threshold: thresholds.footSlipM,
                    },
                    {
                      frame: frameData.frame,
                      timeSec: frameData.timeSec,
                      value: toeSlip,
                      severity: toeSlip,
                      worldPosition: pivot,
                      evidenceSource: foot.evidenceSource,
                      impliesRealPressure: Boolean(foot.hasMeasuredForce),
                      message: `Rig "${rig.rigId}" ${foot.side} toe pivot "${foot.jointId}" slipped ${(toeSlip * 100).toFixed(2)} cm during toe_roll`,
                    },
                    frameMarkers,
                  );
                }
                footStanceAnchor.set(key, {
                  anchorPos: prev.anchorPos,
                  lastFrame: frameData.frame,
                  lastState: 'toe_roll',
                });
              } else {
                footStanceAnchor.set(key, {
                  anchorPos: [...pivot] as Vec3,
                  lastFrame: frameData.frame,
                  lastState: 'toe_roll',
                });
                updateMax('foot_slip', 0);
              }
            } else {
              footStanceAnchor.delete(key);
              uncheckedReasons.foot_slip.add(`missing_toe_pivot_for_toe_roll:${rig.rigId}:${foot.jointId}`);
            }
          } else if (foot.supportState === 'airborne_run' || foot.supportState === 'unstable') {
            // Explicitly exempt from stance slip errors; reset stance anchor cleanly.
            footStanceAnchor.delete(key);
            checkedSlip = true;
          } else {
            footStanceAnchor.delete(key);
            uncheckedReasons.foot_slip.add(`missing_contact_phase:${rig.rigId}:${foot.jointId}`);
          }
        }
        if (checkedSlip) checkedFrameSets.foot_slip.add(frameData.frame);
        if (checkedPen) checkedFrameSets.ground_penetration.add(frameData.frame);
      } else {
        uncheckedReasons.foot_slip.add(`missing_foot_contact_samples:${rig.rigId}`);
        uncheckedReasons.ground_penetration.add(`missing_foot_contact_samples:${rig.rigId}`);
      }
      supportStates[rig.rigId] = rigSupportMap;

      // 5. Grasp offset, 6. Palm orientation & 7. Fingertip sampling
      if (rig.grasps && rig.grasps.length > 0) {
        let checkedGrasp = false;
        let checkedPalm = false;
        let checkedFinger = false;

        for (const grasp of rig.grasps) {
          evidenceSourcesSet.add(grasp.evidenceSource);
          if (grasp.phase === 'unknown') {
            uncheckedReasons.grasp_offset.add(`missing_grasp_phase:${rig.rigId}:${grasp.jointId}`);
            uncheckedReasons.palm_orientation.add(`missing_grasp_phase:${rig.rigId}:${grasp.jointId}`);
            uncheckedReasons.fingertip_contact.add(`missing_grasp_phase:${rig.rigId}:${grasp.jointId}`);
            continue;
          }

          // Active release, intentional unreachable, inactive, or approach NEVER trigger grasp contact errors!
          if (
            grasp.phase === 'release' ||
            grasp.phase === 'intentional_unreachable' ||
            grasp.phase === 'inactive' ||
            grasp.phase === 'approach'
          ) {
            checkedGrasp = true;
            if (grasp.palmNormal && grasp.targetPalmNormal) checkedPalm = true;
            if (grasp.fingertipGapsM && grasp.fingertipGapsM.length > 0) checkedFinger = true;
            continue;
          }

          // Active 'hold' phase
          if (isFiniteVec3(grasp.wristWorldPosition) && isFiniteVec3(grasp.targetWorldPosition)) {
            checkedGrasp = true;
            const offsetM = dist3(grasp.wristWorldPosition, grasp.targetWorldPosition);
            updateMax('grasp_offset', offsetM);
            if (offsetM > thresholds.graspOffsetM + 1e-9) {
              recordHit(
                `grasp_offset:${rig.rigId}:${grasp.side}:${grasp.jointId}`,
                {
                  kind: 'grasp_offset',
                  category: 'grasp_offset',
                  rigId: rig.rigId,
                  jointId: grasp.jointId,
                  side: grasp.side,
                  unit: 'm',
                  threshold: thresholds.graspOffsetM,
                },
                {
                  frame: frameData.frame,
                  timeSec: frameData.timeSec,
                  value: offsetM,
                  severity: offsetM,
                  worldPosition: grasp.wristWorldPosition,
                  evidenceSource: grasp.evidenceSource,
                  impliesRealPressure: Boolean(grasp.hasMeasuredForce),
                  message: `Rig "${rig.rigId}" ${grasp.side} grasp "${grasp.jointId}" offset ${(offsetM * 100).toFixed(2)} cm (limit ${(thresholds.graspOffsetM * 100).toFixed(2)} cm)`,
                },
                frameMarkers,
              );
            }
          } else {
            uncheckedReasons.grasp_offset.add(`missing_grasp_target:${rig.rigId}:${grasp.side}`);
          }

          // Palm normal orientation (independent of wrist offset — catches backward grip at 0mm wrist error!)
          const nActual = isFiniteVec3(grasp.palmNormal) ? normalizeVec3(grasp.palmNormal) : null;
          const nTarget = isFiniteVec3(grasp.targetPalmNormal) ? normalizeVec3(grasp.targetPalmNormal) : null;
          if (nActual && nTarget) {
            checkedPalm = true;
            const d = dot3(nActual, nTarget);
            updateMax('palm_orientation', d);
            if (d < thresholds.palmNormalMinDot - 1e-9) {
              const reversedLabel = d < 0 ? 'reversed palm grip' : 'misaligned palm orientation';
              recordHit(
                `palm_orientation:${rig.rigId}:${grasp.side}:${grasp.jointId}`,
                {
                  kind: 'palm_orientation_reversed',
                  category: 'palm_orientation',
                  rigId: rig.rigId,
                  jointId: grasp.jointId,
                  side: grasp.side,
                  unit: 'dot',
                  threshold: thresholds.palmNormalMinDot,
                },
                {
                  frame: frameData.frame,
                  timeSec: frameData.timeSec,
                  value: d,
                  severity: 1 - d,
                  worldPosition: grasp.wristWorldPosition,
                  evidenceSource: grasp.evidenceSource,
                  impliesRealPressure: false,
                  message: `Rig "${rig.rigId}" ${grasp.side} hand "${grasp.jointId}" ${reversedLabel} (palm dot ${d.toFixed(4)} < ${thresholds.palmNormalMinDot.toFixed(2)})`,
                },
                frameMarkers,
              );
            }
          } else {
            uncheckedReasons.palm_orientation.add(`missing_palm_normals:${rig.rigId}:${grasp.side}`);
          }

          // Fingertip surface gap sampling (proximity NEVER labeled as real pressure!)
          if (grasp.fingertipGapsM && grasp.fingertipGapsM.length > 0) {
            checkedFinger = true;
            for (const ft of grasp.fingertipGapsM) {
              const gap = Math.abs(ft.gapM);
              updateMax('fingertip_contact', gap);
              if (gap > thresholds.fingertipGapM + 1e-9) {
                recordHit(
                  `fingertip_gap:${rig.rigId}:${grasp.side}:${ft.fingerId}`,
                  {
                    kind: 'fingertip_gap',
                    category: 'fingertip_contact',
                    rigId: rig.rigId,
                    jointId: ft.fingerId,
                    side: grasp.side,
                    unit: 'm',
                    threshold: thresholds.fingertipGapM,
                  },
                  {
                    frame: frameData.frame,
                    timeSec: frameData.timeSec,
                    value: gap,
                    severity: gap,
                    worldPosition: grasp.wristWorldPosition,
                    evidenceSource: grasp.evidenceSource,
                    impliesRealPressure: false,
                    message: `Rig "${rig.rigId}" ${grasp.side} fingertip "${ft.fingerId}" surface gap ${(gap * 1000).toFixed(2)} mm exceeds ${(thresholds.fingertipGapM * 1000).toFixed(2)} mm (geometric distance, not measured pressure)`,
                  },
                  frameMarkers,
                );
              }
            }
          } else {
            uncheckedReasons.fingertip_contact.add(`missing_finger_bones_or_samples:${rig.rigId}:${grasp.side}`);
          }
        }

        if (checkedGrasp) checkedFrameSets.grasp_offset.add(frameData.frame);
        if (checkedPalm) checkedFrameSets.palm_orientation.add(frameData.frame);
        if (checkedFinger) checkedFrameSets.fingertip_contact.add(frameData.frame);
      } else {
        uncheckedReasons.grasp_offset.add(`missing_grasp_samples:${rig.rigId}`);
        uncheckedReasons.palm_orientation.add(`missing_grasp_samples:${rig.rigId}`);
        uncheckedReasons.fingertip_contact.add(`missing_finger_bones_or_samples:${rig.rigId}`);
      }

      // 8. Extensible dynamic balance slot
      if (rig.balance) {
        if (isFiniteVec3(rig.balance.estimatedCom)) {
          estimatedComByRig[rig.rigId] = {
            position: [...rig.balance.estimatedCom] as Vec3,
            evidenceSource: rig.balance.evidenceSource,
          };
          evidenceSourcesSet.add(rig.balance.evidenceSource);
        }
        if (
          rig.balance.supportState !== 'airborne_run' &&
          typeof rig.balance.overflowDistanceM === 'number' &&
          Number.isFinite(rig.balance.overflowDistanceM)
        ) {
          checkedFrameSets.dynamic_balance.add(frameData.frame);
          const allowed = rig.balance.maxAllowedOverflowM ?? 0;
          updateMax('dynamic_balance', rig.balance.overflowDistanceM);
          if (rig.balance.overflowDistanceM > allowed + 1e-9) {
            recordHit(
              `balance:${rig.rigId}`,
              {
                kind: 'custom_balance',
                category: 'dynamic_balance',
                rigId: rig.rigId,
                jointId: 'center_of_mass',
                side: 'center',
                unit: 'm',
                threshold: allowed,
              },
              {
                frame: frameData.frame,
                timeSec: frameData.timeSec,
                value: rig.balance.overflowDistanceM,
                severity: rig.balance.overflowDistanceM,
                worldPosition: rig.balance.estimatedCom,
                evidenceSource: rig.balance.evidenceSource,
                impliesRealPressure: false,
                message: `Rig "${rig.rigId}" balance margin overflow ${(rig.balance.overflowDistanceM * 100).toFixed(2)} cm`,
              },
              frameMarkers,
            );
          }
        } else if (rig.balance.supportState === 'airborne_run') {
          checkedFrameSets.dynamic_balance.add(frameData.frame);
        }
      } else {
        uncheckedReasons.dynamic_balance.add(`no_balance_telemetry:${rig.rigId}`);
      }
    }

    overlays.push({
      frame: frameData.frame,
      timeSec: round6(frameData.timeSec),
      supportStates,
      estimatedComByRig,
      markers: frameMarkers,
    });
  }

  const anomalies: MotionQaAnomalyInterval[] = [];
  let nextId = 1;
  for (const bucket of buckets.values()) {
    const collapsed = collapseBucketToIntervals(bucket, nextId);
    nextId += collapsed.length;
    anomalies.push(...collapsed);
  }
  anomalies.sort((a, b) => a.firstAnomalyFrame - b.firstAnomalyFrame || a.id.localeCompare(b.id));

  const coverage = {} as Record<MotionQaCheckCategory, MotionQaCategoryCoverage>;
  for (const cat of categories) {
    const checkedFrames = checkedFrameSets[cat].size;
    const uncheckedFrames = Math.max(0, totalFrames - checkedFrames);
    const status: MotionQaCategoryCoverage['status'] =
      checkedFrames === 0 ? 'unchecked' : uncheckedFrames === 0 ? 'checked' : 'partial';
    const anomalyCount = anomalies.filter((a) => a.category === cat).length;
    coverage[cat] = {
      category: cat,
      status,
      checkedFrames,
      uncheckedFrames,
      totalFrames,
      uncheckedReasons: [...uncheckedReasons[cat]].sort(),
      anomalyCount,
      maxMeasuredValue: maxMeasured[cat],
      unit: categoryUnit[cat],
      threshold: categoryThreshold[cat],
    };
  }

  const firstAnomalyFrame = anomalies.length > 0 ? anomalies[0]!.firstAnomalyFrame : null;
  let peakAnomalyFrame: number | null = null;
  if (anomalies.length > 0) {
    // Pick anomaly with largest normalized exceedance ratio.
    let bestScore = -1;
    for (const a of anomalies) {
      const denom = Math.max(Math.abs(a.threshold), 1e-6);
      const score = a.unit === 'dot' ? (a.threshold - a.peakValue) / denom : a.peakValue / denom;
      if (score > bestScore) {
        bestScore = score;
        peakAnomalyFrame = a.peakFrame;
      }
    }
  }

  const batchDurationMs = round6(performance.now() - t0);

  return {
    schemaVersion: MOTION_QA_SCHEMA_VERSION,
    readOnly: true,
    fps,
    evaluatedFrames: totalFrames,
    sampleCount,
    batchDurationMs,
    thresholds,
    passed: anomalies.length === 0,
    firstAnomalyFrame,
    peakAnomalyFrame,
    anomalies,
    coverage,
    evidenceSourcesUsed: [...evidenceSourcesSet].sort(),
    overlays,
  };
}

// ---------------------------------------------------------------------------
// Scene3DDocument bridge (samples animation frames into read-only Motion QA)
// ---------------------------------------------------------------------------

export function evaluateSceneMotionQa(
  scene: Scene3DDocument,
  options: {
    startFrame?: number;
    endFrame?: number;
    fps?: number;
    thresholds?: Partial<MotionQaThresholds>;
    groundY?: number;
  } = {},
): MotionQaReport {
  const animSpec: Scene3DAnimationSpec | undefined = scene.animation;
  const fps = options.fps ?? animSpec?.timebase.fps ?? scene.timeline?.fps ?? 25;
  const duration = scene.timeline?.duration ?? 3;
  const startFrame = Math.max(0, Math.floor(options.startFrame ?? 0));
  const endFrame = Math.max(startFrame, Math.floor(options.endFrame ?? Math.floor(duration * fps) - 1));

  if (!animSpec) {
    return analyzeMotionQaTrajectory([], { fps, thresholds: options.thresholds });
  }

  const validation = validateSceneAnimation(scene);
  if (!validation.ok) {
    return analyzeMotionQaTrajectory([], { fps, thresholds: options.thresholds });
  }

  const unitScale = LENGTH_UNIT_TO_METERS[animSpec.space.lengthUnit] ?? 1;
  const rigDefById = new Map<string, CharacterRigDefinition>();
  for (const r of animSpec.rigs) rigDefById.set(r.id, r);

  const trajectory: MotionQaTrajectoryFrame[] = [];

  for (let f = startFrame; f <= endFrame; f++) {
    const timeSec = f / fps;
    const sceneFrame = evaluateSceneAt(scene, timeSec);
    const evaluatedAnim: EvaluatedAnimationFrame | undefined =
      sceneFrame.animation ??
      evaluateCharacterAnimationAt(scene, { timeSec, frameIndex: f });

    const rigInputs: MotionQaRigFrameInput[] = [];
    for (const [rigId, rigEval] of Object.entries(evaluatedAnim.rigs) as Array<[string, EvaluatedRigAnimation]>) {
      const rigDef = rigDefById.get(rigId);
      const jointDefById = new Map<string, RigJointDefinition>();
      if (rigDef) {
        for (const jd of rigDef.joints) jointDefById.set(jd.id, jd);
      }

      const joints: MotionQaJointSample[] = [];
      const feet: MotionQaFootContactSample[] = [];
      const grasps: MotionQaGraspSample[] = [];

      for (const [jointId, pose] of Object.entries(rigEval.joints)) {
        const jd = jointDefById.get(jointId);
        let refLenM: number | undefined;
        if (jd && jd.parentId) {
          if (typeof jd.referenceLength === 'number' && jd.referenceLength > 0) {
            refLenM = jd.referenceLength * unitScale;
          } else {
            const rp = jd.restPosition;
            const len = Math.sqrt(rp[0] * rp[0] + rp[1] * rp[1] + rp[2] * rp[2]) * unitScale;
            if (len > 1e-6) refLenM = len;
          }
        }
        joints.push({
          jointId,
          parentId: jd?.parentId ?? pose.parentId,
          slot: jd?.slot ?? pose.slot,
          worldPosition: [...pose.worldPositionM] as Vec3,
          localRotationRad: [...pose.localRotation] as Vec3,
          ...(refLenM !== undefined ? { referenceLengthM: refLenM } : {}),
          ...(jd?.axis?.limitsRad ? { limitsRad: jd.axis.limitsRad } : {}),
        });

        const slot = jd?.slot ?? pose.slot;
        if (slot === 'foot_l' || slot === 'foot_r' || slot === 'ankle_l' || slot === 'ankle_r') {
          const side: 'left' | 'right' = slot.endsWith('_l') ? 'left' : 'right';
          if (slot.startsWith('foot_')) {
            const groundY = options.groundY ?? 0;
            const supportState: MotionQaSupportState =
              pose.worldPositionM[1] <= groundY + 0.03 ? 'flat_stance' : 'airborne_run';
            feet.push({
              side,
              jointId,
              worldPosition: [...pose.worldPositionM] as Vec3,
              supportState,
              groundY,
              evidenceSource: 'proxy_geometry',
              hasMeasuredForce: false,
            });
          }
        }
      }

      for (const c of rigEval.contacts) {
        const side: 'left' | 'right' = c.effectorSlot.endsWith('_l') ? 'left' : 'right';
        const phase: MotionQaGraspPhase =
          c.phase === 'contact'
            ? 'hold'
            : c.phase === 'release'
              ? 'release'
              : c.phase === 'unreachable'
                ? 'intentional_unreachable'
                : c.phase === 'approach'
                  ? 'approach'
                  : 'inactive';
        const matchedJoint = Object.values(rigEval.joints).find(
          (j) => j.slot === c.effectorSlot || j.id === c.effectorSlot,
        );
        const wristPos = c.effectorWorldM ?? matchedJoint?.worldPositionM;
        if (wristPos) {
          grasps.push({
            side,
            jointId: matchedJoint?.id ?? c.effectorSlot,
            phase,
            wristWorldPosition: [...wristPos] as Vec3,
            ...(c.targetWorldM ? { targetWorldPosition: [...c.targetWorldM] as Vec3 } : {}),
            evidenceSource: 'authored_target',
            hasMeasuredForce: false,
          });
        }
      }

      rigInputs.push({ rigId, joints, feet, grasps });
    }

    trajectory.push({ frame: f, timeSec, rigs: rigInputs });
  }

  return analyzeMotionQaTrajectory(trajectory, { fps, thresholds: options.thresholds });
}

// ---------------------------------------------------------------------------
// Jump helpers & Before/After convergence comparator
// ---------------------------------------------------------------------------

export function locateFirstAnomaly(report: MotionQaReport): MotionQaAnomalyInterval | null {
  return report.anomalies.length > 0 ? report.anomalies[0]! : null;
}

export function locatePeakAnomaly(
  report: MotionQaReport,
  category?: MotionQaCheckCategory,
): MotionQaAnomalyInterval | null {
  const list = category ? report.anomalies.filter((a) => a.category === category) : report.anomalies;
  if (list.length === 0) return null;
  let best = list[0]!;
  for (let i = 1; i < list.length; i++) {
    const cur = list[i]!;
    const curScore = cur.unit === 'dot' ? cur.threshold - cur.peakValue : cur.peakValue;
    const bestScore = best.unit === 'dot' ? best.threshold - best.peakValue : best.peakValue;
    if (curScore > bestScore) best = cur;
  }
  return best;
}

export function compareMotionQaReports(before: MotionQaReport, after: MotionQaReport): MotionQaComparison {
  const thresholdsMatch = JSON.stringify(before.thresholds) === JSON.stringify(after.thresholds);
  const categories = Object.keys(before.coverage) as MotionQaCheckCategory[];
  let coverageMatch = before.evaluatedFrames === after.evaluatedFrames;

  const categoryDeltas = {} as MotionQaComparison['categoryDeltas'];
  for (const cat of categories) {
    const bCov = before.coverage[cat];
    const aCov = after.coverage[cat];
    if (bCov.checkedFrames !== aCov.checkedFrames || bCov.totalFrames !== aCov.totalFrames) {
      coverageMatch = false;
    }
    const delta =
      bCov.maxMeasuredValue !== null && aCov.maxMeasuredValue !== null
        ? round6(aCov.maxMeasuredValue - bCov.maxMeasuredValue)
        : null;
    categoryDeltas[cat] = {
      beforeMax: bCov.maxMeasuredValue,
      afterMax: aCov.maxMeasuredValue,
      delta,
      unit: bCov.unit,
      beforeAnomalies: bCov.anomalyCount,
      afterAnomalies: aCov.anomalyCount,
    };
  }

  return {
    thresholdsMatch,
    coverageMatch,
    beforePassed: before.passed,
    afterPassed: after.passed,
    beforeAnomalyCount: before.anomalies.length,
    afterAnomalyCount: after.anomalies.length,
    categoryDeltas,
  };
}

// ---------------------------------------------------------------------------
// Neutral synthetic Motion QA fixtures (for reproducible baselines & downstream tests)
// ---------------------------------------------------------------------------

export interface MotionQaHoldFixtureOptions {
  frameCount?: number;
  fps?: number;
  gripOffsetM?: number;
  boneStretchRatio?: number;
  footSlipM?: number;
  groundPenetrationM?: number;
  reverseRightPalm?: boolean;
  includeFingerSamples?: boolean;
  includePalmNormals?: boolean;
  includeJointLimits?: boolean;
  exceedElbowLimit?: boolean;
  omitReferenceBoneLength?: boolean;
  rigId?: string;
}

export function createNeutralMotionQaHoldFixture(
  options: MotionQaHoldFixtureOptions = {},
): MotionQaTrajectoryFrame[] {
  const frameCount = options.frameCount ?? 115;
  const fps = options.fps ?? 25;
  const rigId = options.rigId ?? 'rig_neutral';
  const upperArmLen = 0.28;
  const forearmLen = 0.26;
  const gripOffsetM = options.gripOffsetM ?? 0;
  const boneStretchRatio = options.boneStretchRatio ?? 0;
  const footSlipM = options.footSlipM ?? 0;
  const groundPenetrationM = options.groundPenetrationM ?? 0;
  const includePalmNormals = options.includePalmNormals ?? true;
  const includeFingerSamples = options.includeFingerSamples ?? true;
  const includeJointLimits = options.includeJointLimits ?? true;

  const frames: MotionQaTrajectoryFrame[] = [];
  for (let f = 0; f < frameCount; f++) {
    const timeSec = f / fps;
    const tNorm = frameCount > 1 ? f / (frameCount - 1) : 0;
    const anomalyWindow = f >= 10 && f <= 29;
    const activeStretch = anomalyWindow ? boneStretchRatio : 0;
    const activePen = anomalyWindow ? groundPenetrationM : 0;
    const activeSlip = f >= 15 && f <= 34 ? (footSlipM * (f - 14)) / 20 : 0;
    const activeGripOffset = gripOffsetM;

    const shoulderR: Vec3 = [0.18, 1.15, 0];
    const elbowR: Vec3 = [0.18, 1.15 - upperArmLen, 0];
    const wristR: Vec3 = [
      0.18,
      1.15 - upperArmLen,
      forearmLen * (1 + activeStretch),
    ];
    const elbowAngleX = options.exceedElbowLimit && anomalyWindow ? 2.65 : 1.1;

    const joints: MotionQaJointSample[] = [
      {
        jointId: 'pelvis',
        parentId: null,
        slot: 'pelvis',
        worldPosition: [0, 0.85, 0],
        localRotationRad: [0, 0, 0],
      },
      {
        jointId: 'shoulder_r',
        parentId: 'pelvis',
        slot: 'shoulder_r',
        worldPosition: shoulderR,
        localRotationRad: [0, 0, 0],
        ...(options.omitReferenceBoneLength ? {} : { referenceLengthM: dist3(shoulderR, [0, 0.85, 0]) }),
      },
      {
        jointId: 'elbow_r',
        parentId: 'shoulder_r',
        slot: 'elbow_r',
        worldPosition: elbowR,
        localRotationRad: [elbowAngleX, 0, 0],
        ...(options.omitReferenceBoneLength ? {} : { referenceLengthM: upperArmLen }),
        ...(includeJointLimits ? { limitsRad: { x: [0, 2.35] } } : {}),
      },
      {
        jointId: 'wrist_r',
        parentId: 'elbow_r',
        slot: 'wrist_r',
        worldPosition: wristR,
        localRotationRad: [0, 0, 0],
        ...(options.omitReferenceBoneLength ? {} : { referenceLengthM: forearmLen }),
      },
    ];

    const targetBoxHandleR: Vec3 = [wristR[0] + activeGripOffset, wristR[1], wristR[2]];
    const feet: MotionQaFootContactSample[] = [
      {
        side: 'left',
        jointId: 'foot_l',
        worldPosition: [-0.1 + activeSlip, -activePen, 0],
        toePosition: [-0.1 + activeSlip, -activePen, 0.12],
        supportState: 'flat_stance',
        groundY: 0,
        evidenceSource: 'measured_contact',
        hasMeasuredForce: false,
      },
      {
        side: 'right',
        jointId: 'foot_r',
        worldPosition: [0.1, 0, 0],
        toePosition: [0.1, 0, 0.12],
        supportState: 'flat_stance',
        groundY: 0,
        evidenceSource: 'measured_contact',
        hasMeasuredForce: false,
      },
    ];

    const grasps: MotionQaGraspSample[] = [
      {
        side: 'left',
        jointId: 'wrist_l',
        phase: 'hold',
        wristWorldPosition: [-0.18, elbowR[1], forearmLen],
        targetWorldPosition: [-0.18, elbowR[1], forearmLen],
        ...(includePalmNormals ? { palmNormal: [1, 0, 0] as Vec3, targetPalmNormal: [1, 0, 0] as Vec3 } : {}),
        ...(includeFingerSamples
          ? {
              fingertipGapsM: [
                { fingerId: 'index_l', gapM: 0.0008 + tNorm * 0.0002 },
                { fingerId: 'thumb_l', gapM: 0.0007 },
              ],
            }
          : {}),
        evidenceSource: 'proxy_geometry',
        hasMeasuredForce: false,
      },
      {
        side: 'right',
        jointId: 'wrist_r',
        phase: 'hold',
        wristWorldPosition: wristR,
        targetWorldPosition: targetBoxHandleR,
        ...(includePalmNormals
          ? {
              palmNormal: (options.reverseRightPalm && anomalyWindow ? [1, 0, 0] : [-1, 0, 0]) as Vec3,
              targetPalmNormal: [-1, 0, 0] as Vec3,
            }
          : {}),
        ...(includeFingerSamples
          ? {
              fingertipGapsM: [
                { fingerId: 'index_r', gapM: 0.0009 },
                { fingerId: 'thumb_r', gapM: 0.0006 },
              ],
            }
          : {}),
        evidenceSource: 'proxy_geometry',
        hasMeasuredForce: false,
      },
    ];

    frames.push({
      frame: f,
      timeSec,
      rigs: [{ rigId, joints, feet, grasps }],
    });
  }
  return frames;
}
