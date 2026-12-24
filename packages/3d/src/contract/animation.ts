/**
 * Versioned character animation contract, validation, and pure-math staged evaluator
 * for `@chengzhiyi/pi-3d`.
 *
 * Design invariants:
 * - Zero Three.js / DOM dependencies: Node.js headless sampling, spatial inspection,
 *   and browser Stage3DEngine execute identical mathematics.
 * - Canonical internal space: SI meters (`m`), right-handed, `+Y` up, `+Z` forward,
 *   local left `-X` / right `+X`, Euler `'XYZ'` radians.
 * - Strictly non-mutating: validation and evaluation never modify caller documents.
 * - Deterministic & stateless for Stages 0–2: sequential and out-of-order sampling at
 *   the same timestamp produce identical world joint poses (0 mm drift).
 */
import {
  applyWorldDeltaQuatToLocalEuler,
  clamp,
  eulerXYZToQuat,
  QUAT_IDENTITY,
  quatMultiply,
  quatNormalize,
  quatRotateVec3,
  solveTwoBoneIk,
  vec3Add,
  vec3Dist,
  vec3Len,
  vec3Scale,
  type Quat,
} from './rig.ts';
import type { Scene3DDocument, Scene3DObject, Scene3DTrack, TrackEasing, Vec3 } from './types.ts';

export const ANIMATION_CONTRACT_VERSION = 1 as const;
export const SUPPORTED_SCENE_SCHEMA = 'pi3d/v1' as const;

export type AnimationLengthUnit = 'm' | 'cm' | 'mm';

export const VALID_ANIMATION_LENGTH_UNITS: readonly AnimationLengthUnit[] = ['m', 'cm', 'mm'] as const;

export const LENGTH_UNIT_TO_METERS: Record<AnimationLengthUnit, number> = {
  m: 1,
  cm: 0.01,
  mm: 0.001,
};

export interface AnimationSpaceSpec {
  lengthUnit: AnimationLengthUnit;
  upAxis: 'y';
  forwardAxis: '+z';
  handedness: 'right';
  leftAxis?: '-x' | '+x';
}

export interface AnimationTimebaseSpec {
  fps: number;
  /** Optional Draft hint for future fixed-step physics adapters (Hz). */
  simStepHz?: number;
  /** Optional explicit duration override in seconds (defaults to `doc.timeline.duration`). */
  durationSec?: number;
}

export type AnimationRootMotionMode = 'worldRoot' | 'inPlace';

export interface AnimationSourceMeta {
  schemaVersion?: string;
  source?: string;
  revision?: string;
}

export type BipedSemanticSlot =
  | 'pelvis'
  | 'spine'
  | 'chest'
  | 'neck'
  | 'head'
  | 'shoulder_l'
  | 'upper_arm_l'
  | 'elbow_l'
  | 'wrist_l'
  | 'hand_l'
  | 'shoulder_r'
  | 'upper_arm_r'
  | 'elbow_r'
  | 'wrist_r'
  | 'hand_r'
  | 'hip_l'
  | 'knee_l'
  | 'ankle_l'
  | 'foot_l'
  | 'hip_r'
  | 'knee_r'
  | 'ankle_r'
  | 'foot_r';

export interface RigJointAxisSpec {
  primaryAxis?: 'x' | 'y' | 'z';
  eulerOrder?: 'XYZ';
  /** @draft Optional angular limits `[minRad, maxRad]` for downstream Motion QA & joint motors. */
  limitsRad?: {
    x?: [number, number];
    y?: [number, number];
    z?: [number, number];
  };
}

export interface RigJointDefinition {
  id: string;
  parentId: string | null;
  slot?: BipedSemanticSlot | string;
  /** Local rest translation relative to parent in `space.lengthUnit`. */
  restPosition: Vec3;
  /** Local rest Euler `'XYZ'` rotation in radians. */
  restRotation?: Vec3;
  /** Optional `.pi3d` object ID bound to this joint for Stage3DEngine preview & inspection. */
  sceneObjectId?: string;
  axis?: RigJointAxisSpec;
  /** Optional explicit reference bone length in `space.lengthUnit` (defaults to `|restPosition|`). */
  referenceLength?: number;
}

export interface CharacterRigProportions {
  height: number;
  shoulderWidth?: number;
  armLength?: number;
  legLength?: number;
}

export interface CharacterRigDefinition {
  id: string;
  name?: string;
  /** Optional scene object ID anchoring this rig's root world transform. */
  rootObjectId?: string;
  proportions?: CharacterRigProportions;
  joints: RigJointDefinition[];
  /** Explicit symmetric left-to-right joint ID map (e.g. `{ shoulder_l: 'shoulder_r' }`). */
  leftRightMap?: Record<string, string>;
}

export interface ClipJointKeyframe {
  time: number;
  /** Additive local position offset in `space.lengthUnit`. */
  position?: Vec3;
  /** Additive local Euler `'XYZ'` rotation offset in radians. */
  rotation?: Vec3;
  easing?: TrackEasing;
  bezier?: [number, number, number, number];
}

export interface ClipJointChannel {
  jointId: string;
  keyframes: ClipJointKeyframe[];
}

export interface AnimationClipSpec {
  id: string;
  rigId: string;
  name?: string;
  startTime: number;
  endTime: number;
  rootMotionMode?: AnimationRootMotionMode;
  weight?: number;
  channels: ClipJointChannel[];
}

export type ContactIntentKind = 'reach' | 'touch' | 'hold' | 'plant';

export interface ContactIntentChain {
  upperJointId: string;
  lowerJointId: string;
  endJointId: string;
}

export interface ContactIntentSpec {
  id: string;
  rigId: string;
  kind: ContactIntentKind;
  effectorSlot: BipedSemanticSlot | string;
  /** Optional explicit 2-bone IK chain; resolved from semantic slots when omitted. */
  chain?: ContactIntentChain;
  /** Scene object ID providing dynamic world contact target position. */
  targetObjectId?: string;
  /** Static world contact target point in `space.lengthUnit` (used when `targetObjectId` is absent). */
  targetPoint?: Vec3;
  /** Offset added to target position in `space.lengthUnit`. */
  targetOffset?: Vec3;
  /** World-space bend pole hint direction for 2-bone IK. */
  poleHint?: Vec3;
  startTime: number;
  endTime: number;
  blendInSec?: number;
  blendOutSec?: number;
  /** Engagement threshold in meters (default `0.015` = 15 mm). */
  contactToleranceM?: number;
  weight?: number;
}

export interface Scene3DAnimationSpec {
  version: number;
  space: AnimationSpaceSpec;
  timebase: AnimationTimebaseSpec;
  rootMotionMode?: AnimationRootMotionMode;
  source?: AnimationSourceMeta;
  rigs: CharacterRigDefinition[];
  clips?: AnimationClipSpec[];
  contacts?: ContactIntentSpec[];
  /** @draft Reserved read-only extension slots for future physics, QA, mocap, and emotion adapters. */
  draftAdapters?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Draft downstream stage contracts (non-executed in v1; reserved boundaries)
// ---------------------------------------------------------------------------

/** @draft Reserved fixed-step physics adapter contract for Stage 3. */
export interface DraftPhysicsAdapterContract {
  readonly status: 'draft';
  backend: string;
  simStepHz: number;
  gravity: Vec3;
}

/** @draft Reserved batch Motion QA input contract for Stage 4. */
export interface DraftMotionQaInputContract {
  readonly status: 'draft';
  frames: readonly EvaluatedAnimationFrame[];
  boneLengthToleranceRatio?: number;
  contactToleranceM?: number;
}

/** @draft Reserved local mocap clip import contract for Stage 1. */
export interface DraftMocapClipContract {
  readonly status: 'draft';
  format: 'bvh';
  sourceFps: number;
  unit: AnimationLengthUnit;
}

/** @draft Reserved reversible acting/emotion overlay contract. */
export interface DraftEmotionOverlayContract {
  readonly status: 'draft';
  intent: string;
  intensity: number;
  preserveContacts: boolean;
}

// ---------------------------------------------------------------------------
// Diagnostics, capability gaps, and evaluation output types
// ---------------------------------------------------------------------------

export type AnimationDiagnosticCode =
  | 'unknown_version'
  | 'invalid_unit'
  | 'parent_cycle'
  | 'invalid_timebase'
  | 'missing_wrist_bone'
  | 'missing_required_bone'
  | 'missing_target'
  | 'reach_clamped'
  | 'degraded_contact_ik';

export interface AnimationDiagnostic {
  code: AnimationDiagnosticCode;
  severity: 'error' | 'warning' | 'info';
  rigId?: string;
  jointId?: string;
  contactId?: string;
  cyclePath?: string[];
  degradedTo?: string;
  message: string;
}

export interface AnimationCapabilityGap {
  code: 'missing_wrist_bone' | 'missing_required_bone' | 'missing_target';
  rigId: string;
  feature: 'contact_ik';
  contactId: string;
  missingSlot?: string;
  missingJointId?: string;
  degradedTo: 'keyframe_only';
  message: string;
}

export interface AnimationValidationResult {
  ok: boolean;
  errors: AnimationDiagnostic[];
  warnings: AnimationDiagnostic[];
  capabilityGaps: AnimationCapabilityGap[];
  unitScaleToMeters: number;
}

export interface AnimationSampleRequest {
  timeSec?: number;
  frameIndex?: number;
  fps?: number;
  traceStages?: boolean;
}

export interface EvaluatedJointPose {
  id: string;
  parentId: string | null;
  slot?: string;
  sceneObjectId?: string;
  localPositionM: Vec3;
  localRotation: Vec3;
  worldPositionM: Vec3;
  worldQuaternion: Quat;
  referenceLengthM: number;
  evaluatedLengthM: number;
  boneLengthDriftM: number;
}

export interface EvaluatedIkStageTrace {
  contactId: string;
  rigId: string;
  effectorSlot: string;
  active: boolean;
  weight: number;
  degraded: boolean;
  degradedReason?: string;
  targetWorldM?: Vec3;
  endBeforeM?: Vec3;
  endAfterM?: Vec3;
  reachClamped: boolean;
  residualErrorM?: number;
  upperLengthM?: number;
  lowerLengthM?: number;
  maxBoneLengthDriftM: number;
}

export type ContactPhase = 'inactive' | 'approach' | 'contact' | 'release' | 'unreachable' | 'degraded';

export interface EvaluatedContactState {
  contactId: string;
  rigId: string;
  kind: ContactIntentKind;
  effectorSlot: string;
  phase: ContactPhase;
  weight: number;
  engaged: boolean;
  degraded: boolean;
  degradedReason?: string;
  effectorWorldM?: Vec3;
  targetWorldM?: Vec3;
  distanceM?: number;
  toleranceM: number;
  reachClamped: boolean;
}

export interface EvaluatedStageSnapshot {
  stage: 'keyframe' | 'ik' | 'contact';
  joints: Record<string, EvaluatedJointPose>;
  ikTraces?: EvaluatedIkStageTrace[];
  contacts?: EvaluatedContactState[];
}

export interface EvaluatedRigAnimation {
  rigId: string;
  rootMotionMode: AnimationRootMotionMode;
  joints: Record<string, EvaluatedJointPose>;
  maxBoneLengthDriftM: number;
  ikTraces: EvaluatedIkStageTrace[];
  contacts: EvaluatedContactState[];
  stageTraces?: {
    keyframe: EvaluatedStageSnapshot;
    ik: EvaluatedStageSnapshot;
    contact: EvaluatedStageSnapshot;
  };
}

export interface EvaluatedAnimationFrame {
  ok: boolean;
  version: number;
  timeSec: number;
  frameIndex: number;
  fps: number;
  unitScaleToMeters: number;
  rigs: Record<string, EvaluatedRigAnimation>;
  capabilityGaps: AnimationCapabilityGap[];
  errors: AnimationDiagnostic[];
  warnings: AnimationDiagnostic[];
}

// ---------------------------------------------------------------------------
// Internal helpers (zero external deps, strictly non-mutating)
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteVec3(value: unknown): value is Vec3 {
  return (
    Array.isArray(value) &&
    value.length >= 3 &&
    typeof value[0] === 'number' &&
    typeof value[1] === 'number' &&
    typeof value[2] === 'number' &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1]) &&
    Number.isFinite(value[2])
  );
}

function copyVec3(v: Vec3 | undefined, fallback: Vec3 = [0, 0, 0]): Vec3 {
  if (!v) return [...fallback] as Vec3;
  return [v[0], v[1], v[2]];
}

function smoothstep01(u: number): number {
  const x = clamp(u, 0, 1);
  return x * x * (3 - 2 * x);
}

function solveUnitBezier(u: number, x1: number, y1: number, x2: number, y2: number): number {
  const target = clamp(u, 0, 1);
  if (target <= 0) return 0;
  if (target >= 1) return 1;
  if (x1 === y1 && x2 === y2) return target;

  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;

  const sampleX = (s: number) => ((ax * s + bx) * s + cx) * s;
  const sampleDerivX = (s: number) => (3 * ax * s + 2 * bx) * s + cx;
  const sampleY = (s: number) => ((ay * s + by) * s + cy) * s;

  let s = target;
  for (let i = 0; i < 8; i++) {
    const err = sampleX(s) - target;
    if (Math.abs(err) < 1e-7) return sampleY(s);
    const d = sampleDerivX(s);
    if (Math.abs(d) < 1e-7) break;
    s = clamp(s - err / d, 0, 1);
  }
  let lo = 0;
  let hi = 1;
  s = target;
  for (let i = 0; i < 24; i++) {
    const x = sampleX(s);
    if (Math.abs(x - target) < 1e-7) break;
    if (x < target) lo = s;
    else hi = s;
    s = 0.5 * (lo + hi);
  }
  return sampleY(s);
}

function evalClipEasing(
  u: number,
  easing: TrackEasing = 'easeInOut',
  bezier?: [number, number, number, number],
): number {
  const t = clamp(u, 0, 1);
  switch (easing) {
    case 'step':
      return t >= 1 ? 1 : 0;
    case 'linear':
      return t;
    case 'easeIn':
      return t * t * t;
    case 'easeOut':
      return 1 - Math.pow(1 - t, 3);
    case 'bezier': {
      const b = bezier ?? [0.25, 0.1, 0.25, 1];
      return solveUnitBezier(t, b[0], b[1], b[2], b[3]);
    }
    case 'easeInOut':
    default:
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }
}

const SEMANTIC_CHAIN_BY_EFFECTOR: Record<string, [string, string, string]> = {
  wrist_r: ['shoulder_r', 'elbow_r', 'wrist_r'],
  hand_r: ['shoulder_r', 'elbow_r', 'wrist_r'],
  wrist_l: ['shoulder_l', 'elbow_l', 'wrist_l'],
  hand_l: ['shoulder_l', 'elbow_l', 'wrist_l'],
  ankle_r: ['hip_r', 'knee_r', 'ankle_r'],
  foot_r: ['hip_r', 'knee_r', 'ankle_r'],
  ankle_l: ['hip_l', 'knee_l', 'ankle_l'],
  foot_l: ['hip_l', 'knee_l', 'ankle_l'],
};

function findJointBySlotOrId(joints: readonly RigJointDefinition[], key: string): RigJointDefinition | undefined {
  return joints.find((j) => j.id === key || j.slot === key);
}

interface ResolvedChainResult {
  ok: true;
  upper: RigJointDefinition;
  lower: RigJointDefinition;
  end: RigJointDefinition;
}

interface MissingChainResult {
  ok: false;
  missingSlot: string;
  missingJointId: string;
  isWrist: boolean;
}

function resolveContactChain(
  rig: CharacterRigDefinition,
  contact: ContactIntentSpec,
): ResolvedChainResult | MissingChainResult {
  const desired = contact.chain
    ? ([contact.chain.upperJointId, contact.chain.lowerJointId, contact.chain.endJointId] as [string, string, string])
    : SEMANTIC_CHAIN_BY_EFFECTOR[contact.effectorSlot];

  if (!desired) {
    return {
      ok: false,
      missingSlot: contact.effectorSlot,
      missingJointId: contact.effectorSlot,
      isWrist: /wrist/i.test(contact.effectorSlot),
    };
  }

  const [upperKey, lowerKey, endKey] = desired;
  const upper = findJointBySlotOrId(rig.joints, upperKey);
  const lower = findJointBySlotOrId(rig.joints, lowerKey);
  const end = findJointBySlotOrId(rig.joints, endKey);

  if (!end) {
    return {
      ok: false,
      missingSlot: contact.effectorSlot,
      missingJointId: endKey,
      isWrist: /wrist/i.test(endKey) || /wrist|hand/i.test(contact.effectorSlot),
    };
  }
  if (!lower) {
    return {
      ok: false,
      missingSlot: lowerKey,
      missingJointId: lowerKey,
      isWrist: false,
    };
  }
  if (!upper) {
    return {
      ok: false,
      missingSlot: upperKey,
      missingJointId: upperKey,
      isWrist: false,
    };
  }
  return { ok: true, upper, lower, end };
}

function detectHierarchyCycles(
  nodes: ReadonlyArray<{ id: string; parentId?: string | null }>,
): string[][] {
  const parentById = new Map<string, string | null>();
  for (const n of nodes) {
    parentById.set(n.id, n.parentId ?? null);
  }
  const color = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=visited
  const cycles: string[][] = [];
  const reportedKey = new Set<string>();

  for (const n of nodes) {
    if ((color.get(n.id) ?? 0) !== 0) continue;
    const trail: string[] = [];
    const indexById = new Map<string, number>();
    let cur: string | null = n.id;
    while (cur && parentById.has(cur)) {
      const state = color.get(cur) ?? 0;
      if (state === 2) break;
      if (state === 1) {
        const start = indexById.get(cur) ?? 0;
        const cyclePath = [...trail.slice(start), cur];
        const canonical = [...cyclePath.slice(0, -1)].sort().join('|');
        if (!reportedKey.has(canonical)) {
          reportedKey.add(canonical);
          cycles.push(cyclePath);
        }
        break;
      }
      color.set(cur, 1);
      indexById.set(cur, trail.length);
      trail.push(cur);
      cur = parentById.get(cur) ?? null;
    }
    for (const id of trail) {
      color.set(id, 2);
    }
  }
  return cycles;
}

// ---------------------------------------------------------------------------
// Normalization (preserves unknown version & invalid unit for loud assertions)
// ---------------------------------------------------------------------------

export function normalizeAnimationSpec(raw: unknown, warnings?: string[]): Scene3DAnimationSpec | undefined {
  if (!isPlainRecord(raw)) return undefined;

  const version = typeof raw.version === 'number' && Number.isFinite(raw.version) ? raw.version : -1;
  if (version !== ANIMATION_CONTRACT_VERSION) {
    warnings?.push(
      `Animation spec uses unsupported version "${String(raw.version)}"; expected version ${ANIMATION_CONTRACT_VERSION}.`,
    );
  }

  const rawSpace = isPlainRecord(raw.space) ? raw.space : {};
  const rawUnit = typeof rawSpace.lengthUnit === 'string' ? rawSpace.lengthUnit.trim() : '';
  const unitValid = (VALID_ANIMATION_LENGTH_UNITS as readonly string[]).includes(rawUnit);
  if (!unitValid) {
    warnings?.push(
      `Animation spec has invalid lengthUnit "${rawUnit || String(rawSpace.lengthUnit)}"; expected one of m, cm, mm.`,
    );
  }
  const space: AnimationSpaceSpec = {
    // Preserve invalid unit string so validateSceneAnimation() can assert `invalid_unit` even after normalization
    lengthUnit: (rawUnit || 'invalid') as AnimationLengthUnit,
    upAxis: (rawSpace.upAxis === 'y' ? 'y' : (String(rawSpace.upAxis ?? 'y') as 'y')),
    forwardAxis: (rawSpace.forwardAxis === '+z' ? '+z' : (String(rawSpace.forwardAxis ?? '+z') as '+z')),
    handedness: (rawSpace.handedness === 'right' ? 'right' : (String(rawSpace.handedness ?? 'right') as 'right')),
    ...(rawSpace.leftAxis === '-x' || rawSpace.leftAxis === '+x' ? { leftAxis: rawSpace.leftAxis } : { leftAxis: '-x' }),
  };

  const rawTb = isPlainRecord(raw.timebase) ? raw.timebase : {};
  const fps = typeof rawTb.fps === 'number' && Number.isFinite(rawTb.fps) ? rawTb.fps : 25;
  const timebase: AnimationTimebaseSpec = {
    fps,
    ...(typeof rawTb.simStepHz === 'number' && Number.isFinite(rawTb.simStepHz) ? { simStepHz: rawTb.simStepHz } : {}),
    ...(typeof rawTb.durationSec === 'number' && Number.isFinite(rawTb.durationSec)
      ? { durationSec: rawTb.durationSec }
      : {}),
  };

  const rigs: CharacterRigDefinition[] = [];
  if (Array.isArray(raw.rigs)) {
    for (let ri = 0; ri < Math.min(raw.rigs.length, 32); ri++) {
      const r = raw.rigs[ri];
      if (!isPlainRecord(r)) continue;
      const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim().slice(0, 120) : `rig-${ri + 1}`;
      const joints: RigJointDefinition[] = [];
      if (Array.isArray(r.joints)) {
        for (let ji = 0; ji < Math.min(r.joints.length, 256); ji++) {
          const j = r.joints[ji];
          if (!isPlainRecord(j)) continue;
          const jid = typeof j.id === 'string' && j.id.trim() ? j.id.trim().slice(0, 120) : `joint-${ji + 1}`;
          const parentId = typeof j.parentId === 'string' && j.parentId.trim() ? j.parentId.trim().slice(0, 120) : null;
          const restPosition: Vec3 = isFiniteVec3(j.restPosition) ? [j.restPosition[0], j.restPosition[1], j.restPosition[2]] : [0, 0, 0];
          const joint: RigJointDefinition = {
            id: jid,
            parentId,
            restPosition,
            ...(typeof j.slot === 'string' && j.slot.trim() ? { slot: j.slot.trim().slice(0, 64) } : {}),
            ...(isFiniteVec3(j.restRotation)
              ? { restRotation: [j.restRotation[0], j.restRotation[1], j.restRotation[2]] as Vec3 }
              : {}),
            ...(typeof j.sceneObjectId === 'string' && j.sceneObjectId.trim()
              ? { sceneObjectId: j.sceneObjectId.trim().slice(0, 160) }
              : {}),
            ...(typeof j.referenceLength === 'number' && Number.isFinite(j.referenceLength) && j.referenceLength >= 0
              ? { referenceLength: j.referenceLength }
              : {}),
          };
          if (isPlainRecord(j.axis)) {
            const ax: RigJointAxisSpec = {};
            if (j.axis.primaryAxis === 'x' || j.axis.primaryAxis === 'y' || j.axis.primaryAxis === 'z') {
              ax.primaryAxis = j.axis.primaryAxis;
            }
            if (j.axis.eulerOrder === 'XYZ') ax.eulerOrder = 'XYZ';
            if (isPlainRecord(j.axis.limitsRad)) {
              const lim: NonNullable<RigJointAxisSpec['limitsRad']> = {};
              for (const k of ['x', 'y', 'z'] as const) {
                const pair = j.axis.limitsRad[k];
                if (
                  Array.isArray(pair) &&
                  pair.length >= 2 &&
                  typeof pair[0] === 'number' &&
                  typeof pair[1] === 'number' &&
                  Number.isFinite(pair[0]) &&
                  Number.isFinite(pair[1])
                ) {
                  lim[k] = [pair[0], pair[1]];
                }
              }
              if (Object.keys(lim).length > 0) ax.limitsRad = lim;
            }
            if (Object.keys(ax).length > 0) joint.axis = ax;
          }
          joints.push(joint);
        }
      }
      const rigDef: CharacterRigDefinition = {
        id,
        ...(typeof r.name === 'string' && r.name.trim() ? { name: r.name.trim().slice(0, 80) } : {}),
        ...(typeof r.rootObjectId === 'string' && r.rootObjectId.trim()
          ? { rootObjectId: r.rootObjectId.trim().slice(0, 160) }
          : {}),
        joints,
      };
      if (isPlainRecord(r.proportions) && typeof r.proportions.height === 'number' && Number.isFinite(r.proportions.height)) {
        rigDef.proportions = {
          height: r.proportions.height,
          ...(typeof r.proportions.shoulderWidth === 'number' && Number.isFinite(r.proportions.shoulderWidth)
            ? { shoulderWidth: r.proportions.shoulderWidth }
            : {}),
          ...(typeof r.proportions.armLength === 'number' && Number.isFinite(r.proportions.armLength)
            ? { armLength: r.proportions.armLength }
            : {}),
          ...(typeof r.proportions.legLength === 'number' && Number.isFinite(r.proportions.legLength)
            ? { legLength: r.proportions.legLength }
            : {}),
        };
      }
      if (isPlainRecord(r.leftRightMap)) {
        const lr: Record<string, string> = {};
        for (const [lk, rv] of Object.entries(r.leftRightMap).slice(0, 64)) {
          if (typeof rv === 'string' && rv.trim()) lr[lk.trim().slice(0, 120)] = rv.trim().slice(0, 120);
        }
        if (Object.keys(lr).length > 0) rigDef.leftRightMap = lr;
      }
      rigs.push(rigDef);
    }
  }

  const clips: AnimationClipSpec[] = [];
  if (Array.isArray(raw.clips)) {
    for (let ci = 0; ci < Math.min(raw.clips.length, 64); ci++) {
      const c = raw.clips[ci];
      if (!isPlainRecord(c) || typeof c.rigId !== 'string' || !c.rigId.trim()) continue;
      const channels: ClipJointChannel[] = [];
      if (Array.isArray(c.channels)) {
        for (const ch of c.channels.slice(0, 256)) {
          if (!isPlainRecord(ch) || typeof ch.jointId !== 'string' || !ch.jointId.trim() || !Array.isArray(ch.keyframes)) {
            continue;
          }
          const kfs: ClipJointKeyframe[] = [];
          for (const kf of ch.keyframes.slice(0, 1024)) {
            if (!isPlainRecord(kf) || typeof kf.time !== 'number' || !Number.isFinite(kf.time)) continue;
            const entry: ClipJointKeyframe = {
              time: kf.time,
              ...(isFiniteVec3(kf.position) ? { position: [kf.position[0], kf.position[1], kf.position[2]] as Vec3 } : {}),
              ...(isFiniteVec3(kf.rotation) ? { rotation: [kf.rotation[0], kf.rotation[1], kf.rotation[2]] as Vec3 } : {}),
              ...(typeof kf.easing === 'string' ? { easing: kf.easing as TrackEasing } : {}),
              ...(Array.isArray(kf.bezier) && kf.bezier.length >= 4 && kf.bezier.slice(0, 4).every((n) => typeof n === 'number' && Number.isFinite(n))
                ? { bezier: [kf.bezier[0], kf.bezier[1], kf.bezier[2], kf.bezier[3]] as [number, number, number, number] }
                : {}),
            };
            kfs.push(entry);
          }
          if (kfs.length > 0) {
            kfs.sort((a, b) => a.time - b.time);
            channels.push({ jointId: ch.jointId.trim().slice(0, 120), keyframes: kfs });
          }
        }
      }
      clips.push({
        id: typeof c.id === 'string' && c.id.trim() ? c.id.trim().slice(0, 120) : `clip-${ci + 1}`,
        rigId: c.rigId.trim().slice(0, 120),
        ...(typeof c.name === 'string' && c.name.trim() ? { name: c.name.trim().slice(0, 80) } : {}),
        startTime: typeof c.startTime === 'number' && Number.isFinite(c.startTime) ? c.startTime : 0,
        endTime: typeof c.endTime === 'number' && Number.isFinite(c.endTime) ? c.endTime : 3,
        ...(c.rootMotionMode === 'worldRoot' || c.rootMotionMode === 'inPlace'
          ? { rootMotionMode: c.rootMotionMode }
          : {}),
        ...(typeof c.weight === 'number' && Number.isFinite(c.weight) ? { weight: clamp(c.weight, 0, 1) } : {}),
        channels,
      });
    }
  }

  const contacts: ContactIntentSpec[] = [];
  if (Array.isArray(raw.contacts)) {
    const validKinds = new Set<ContactIntentKind>(['reach', 'touch', 'hold', 'plant']);
    for (let i = 0; i < Math.min(raw.contacts.length, 64); i++) {
      const ct = raw.contacts[i];
      if (!isPlainRecord(ct) || typeof ct.rigId !== 'string' || !ct.rigId.trim()) continue;
      const effectorSlot = typeof ct.effectorSlot === 'string' && ct.effectorSlot.trim() ? ct.effectorSlot.trim().slice(0, 64) : '';
      if (!effectorSlot) continue;
      const kind: ContactIntentKind =
        typeof ct.kind === 'string' && validKinds.has(ct.kind as ContactIntentKind)
          ? (ct.kind as ContactIntentKind)
          : 'touch';
      const entry: ContactIntentSpec = {
        id: typeof ct.id === 'string' && ct.id.trim() ? ct.id.trim().slice(0, 120) : `contact-${i + 1}`,
        rigId: ct.rigId.trim().slice(0, 120),
        kind,
        effectorSlot,
        startTime: typeof ct.startTime === 'number' && Number.isFinite(ct.startTime) ? ct.startTime : 0,
        endTime: typeof ct.endTime === 'number' && Number.isFinite(ct.endTime) ? ct.endTime : 1,
        ...(typeof ct.blendInSec === 'number' && Number.isFinite(ct.blendInSec) ? { blendInSec: Math.max(0, ct.blendInSec) } : {}),
        ...(typeof ct.blendOutSec === 'number' && Number.isFinite(ct.blendOutSec) ? { blendOutSec: Math.max(0, ct.blendOutSec) } : {}),
        ...(typeof ct.contactToleranceM === 'number' && Number.isFinite(ct.contactToleranceM)
          ? { contactToleranceM: Math.max(0, ct.contactToleranceM) }
          : {}),
        ...(typeof ct.weight === 'number' && Number.isFinite(ct.weight) ? { weight: clamp(ct.weight, 0, 1) } : {}),
        ...(typeof ct.targetObjectId === 'string' && ct.targetObjectId.trim()
          ? { targetObjectId: ct.targetObjectId.trim().slice(0, 160) }
          : {}),
        ...(isFiniteVec3(ct.targetPoint) ? { targetPoint: [ct.targetPoint[0], ct.targetPoint[1], ct.targetPoint[2]] as Vec3 } : {}),
        ...(isFiniteVec3(ct.targetOffset) ? { targetOffset: [ct.targetOffset[0], ct.targetOffset[1], ct.targetOffset[2]] as Vec3 } : {}),
        ...(isFiniteVec3(ct.poleHint) ? { poleHint: [ct.poleHint[0], ct.poleHint[1], ct.poleHint[2]] as Vec3 } : {}),
      };
      if (
        isPlainRecord(ct.chain) &&
        typeof ct.chain.upperJointId === 'string' &&
        typeof ct.chain.lowerJointId === 'string' &&
        typeof ct.chain.endJointId === 'string'
      ) {
        entry.chain = {
          upperJointId: ct.chain.upperJointId.trim().slice(0, 120),
          lowerJointId: ct.chain.lowerJointId.trim().slice(0, 120),
          endJointId: ct.chain.endJointId.trim().slice(0, 120),
        };
      }
      contacts.push(entry);
    }
  }

  const out: Scene3DAnimationSpec = {
    version,
    space,
    timebase,
    ...(raw.rootMotionMode === 'worldRoot' || raw.rootMotionMode === 'inPlace'
      ? { rootMotionMode: raw.rootMotionMode }
      : {}),
    ...(isPlainRecord(raw.source)
      ? {
          source: {
            ...(typeof raw.source.schemaVersion === 'string' ? { schemaVersion: raw.source.schemaVersion.slice(0, 64) } : {}),
            ...(typeof raw.source.source === 'string' ? { source: raw.source.source.slice(0, 64) } : {}),
            ...(typeof raw.source.revision === 'string' ? { revision: raw.source.revision.slice(0, 64) } : {}),
          },
        }
      : {}),
    rigs,
    ...(clips.length > 0 ? { clips } : {}),
    ...(contacts.length > 0 ? { contacts } : {}),
    ...(isPlainRecord(raw.draftAdapters) ? { draftAdapters: JSON.parse(JSON.stringify(raw.draftAdapters)) } : {}),
  };

  return out;
}

// ---------------------------------------------------------------------------
// Stage 0: Non-mutating validation & capability gap audit
// ---------------------------------------------------------------------------

export function validateSceneAnimation(rawDoc: unknown): AnimationValidationResult {
  const errors: AnimationDiagnostic[] = [];
  const warnings: AnimationDiagnostic[] = [];
  const capabilityGaps: AnimationCapabilityGap[] = [];

  if (!isPlainRecord(rawDoc)) {
    errors.push({
      code: 'unknown_version',
      severity: 'error',
      message: 'Scene document must be a JSON object.',
    });
    return { ok: false, errors, warnings, capabilityGaps, unitScaleToMeters: 1 };
  }

  // 1. Validate top-level scene schema if explicitly provided
  if ('schema' in rawDoc && rawDoc.schema !== undefined && rawDoc.schema !== SUPPORTED_SCENE_SCHEMA) {
    errors.push({
      code: 'unknown_version',
      severity: 'error',
      message: `Unsupported scene schema "${String(rawDoc.schema)}"; supported schema is "${SUPPORTED_SCENE_SCHEMA}".`,
    });
  }

  // Legacy scene without `animation` block: zero-overhead pass-through unless top-level schema is unknown
  const rawAnim = rawDoc.animation;
  if (rawAnim === undefined || rawAnim === null) {
    return { ok: errors.length === 0, errors, warnings, capabilityGaps, unitScaleToMeters: 1 };
  }

  if (!isPlainRecord(rawAnim)) {
    errors.push({
      code: 'unknown_version',
      severity: 'error',
      message: 'Scene `animation` field must be an object with explicit `version`.',
    });
    return { ok: false, errors, warnings, capabilityGaps, unitScaleToMeters: 1 };
  }

  // 2. Validate animation contract version
  if (rawAnim.version !== ANIMATION_CONTRACT_VERSION) {
    errors.push({
      code: 'unknown_version',
      severity: 'error',
      message: `Unsupported animation contract version "${String(rawAnim.version)}"; supported version is ${ANIMATION_CONTRACT_VERSION}.`,
    });
  }

  // 3. Validate space & lengthUnit
  let unitScaleToMeters = 1;
  const rawSpace = isPlainRecord(rawAnim.space) ? rawAnim.space : null;
  const rawUnit = rawSpace && typeof rawSpace.lengthUnit === 'string' ? rawSpace.lengthUnit.trim() : '';
  if (!rawSpace || !(VALID_ANIMATION_LENGTH_UNITS as readonly string[]).includes(rawUnit)) {
    errors.push({
      code: 'invalid_unit',
      severity: 'error',
      message: `Invalid animation lengthUnit "${rawUnit || String(rawSpace?.lengthUnit)}"; expected one of ${VALID_ANIMATION_LENGTH_UNITS.join(', ')}.`,
    });
  } else {
    unitScaleToMeters = LENGTH_UNIT_TO_METERS[rawUnit as AnimationLengthUnit];
  }
  if (rawSpace) {
    if (rawSpace.upAxis !== undefined && rawSpace.upAxis !== 'y') {
      errors.push({
        code: 'invalid_unit',
        severity: 'error',
        message: `Unsupported upAxis "${String(rawSpace.upAxis)}"; canonical pi-3d space requires "y".`,
      });
    }
    if (rawSpace.forwardAxis !== undefined && rawSpace.forwardAxis !== '+z') {
      errors.push({
        code: 'invalid_unit',
        severity: 'error',
        message: `Unsupported forwardAxis "${String(rawSpace.forwardAxis)}"; canonical pi-3d space requires "+z".`,
      });
    }
    if (rawSpace.handedness !== undefined && rawSpace.handedness !== 'right') {
      errors.push({
        code: 'invalid_unit',
        severity: 'error',
        message: `Unsupported handedness "${String(rawSpace.handedness)}"; canonical pi-3d space requires "right".`,
      });
    }
  }

  // 4. Validate timebase
  const rawTb = isPlainRecord(rawAnim.timebase) ? rawAnim.timebase : null;
  const fps = rawTb && typeof rawTb.fps === 'number' && Number.isFinite(rawTb.fps) ? rawTb.fps : NaN;
  if (!Number.isFinite(fps) || fps < 1 || fps > 240) {
    errors.push({
      code: 'invalid_timebase',
      severity: 'error',
      message: `Invalid animation timebase fps "${String(rawTb?.fps)}"; expected finite value in [1, 240].`,
    });
  }

  // 5. Detect parent cycles in scene objects (when animation is enabled)
  if (Array.isArray(rawDoc.objects)) {
    const objNodes = rawDoc.objects
      .filter((o): o is Record<string, unknown> => isPlainRecord(o) && typeof o.id === 'string')
      .map((o) => ({ id: o.id as string, parentId: typeof o.parentId === 'string' ? o.parentId : null }));
    for (const cyclePath of detectHierarchyCycles(objNodes)) {
      errors.push({
        code: 'parent_cycle',
        severity: 'error',
        jointId: cyclePath[0],
        cyclePath,
        message: `Scene object parent cycle detected: ${cyclePath.join(' -> ')}.`,
      });
    }
  }

  // 6. Validate rig hierarchies (cycles) and contact intent required bones (capability gaps / degradation)
  const rigs: CharacterRigDefinition[] = [];
  if (Array.isArray(rawAnim.rigs)) {
    for (const rawRig of rawAnim.rigs) {
      if (!isPlainRecord(rawRig) || typeof rawRig.id !== 'string' || !Array.isArray(rawRig.joints)) continue;
      const joints: RigJointDefinition[] = rawRig.joints
        .filter((j): j is Record<string, unknown> => isPlainRecord(j) && typeof j.id === 'string')
        .map((j) => ({
          id: j.id as string,
          parentId: typeof j.parentId === 'string' ? j.parentId : null,
          slot: typeof j.slot === 'string' ? j.slot : undefined,
          restPosition: isFiniteVec3(j.restPosition) ? [j.restPosition[0], j.restPosition[1], j.restPosition[2]] : [0, 0, 0],
          restRotation: isFiniteVec3(j.restRotation) ? [j.restRotation[0], j.restRotation[1], j.restRotation[2]] : undefined,
          sceneObjectId: typeof j.sceneObjectId === 'string' ? j.sceneObjectId : undefined,
          referenceLength: typeof j.referenceLength === 'number' ? j.referenceLength : undefined,
        }));
      const rig: CharacterRigDefinition = {
        id: rawRig.id,
        rootObjectId: typeof rawRig.rootObjectId === 'string' ? rawRig.rootObjectId : undefined,
        joints,
      };
      rigs.push(rig);

      for (const cyclePath of detectHierarchyCycles(joints)) {
        errors.push({
          code: 'parent_cycle',
          severity: 'error',
          rigId: rig.id,
          jointId: cyclePath[0],
          cyclePath,
          message: `Parent bone cycle detected in rig "${rig.id}": ${cyclePath.join(' -> ')}.`,
        });
      }
    }
  }

  const rigById = new Map(rigs.map((r) => [r.id, r]));
  if (Array.isArray(rawAnim.contacts)) {
    for (const rawCt of rawAnim.contacts) {
      if (!isPlainRecord(rawCt) || typeof rawCt.rigId !== 'string' || typeof rawCt.effectorSlot !== 'string') continue;
      const rig = rigById.get(rawCt.rigId);
      const contactId = typeof rawCt.id === 'string' ? rawCt.id : 'contact';
      if (!rig) {
        const msg = `Contact intent "${contactId}" references unknown rig "${rawCt.rigId}"; degrading to keyframe_only.`;
        capabilityGaps.push({
          code: 'missing_required_bone',
          rigId: rawCt.rigId,
          feature: 'contact_ik',
          contactId,
          missingSlot: rawCt.effectorSlot,
          degradedTo: 'keyframe_only',
          message: msg,
        });
        warnings.push({
          code: 'missing_required_bone',
          severity: 'warning',
          rigId: rawCt.rigId,
          contactId,
          degradedTo: 'keyframe_only',
          message: msg,
        });
        continue;
      }

      const contact: ContactIntentSpec = {
        id: contactId,
        rigId: rawCt.rigId,
        kind: (typeof rawCt.kind === 'string' ? rawCt.kind : 'touch') as ContactIntentKind,
        effectorSlot: rawCt.effectorSlot,
        startTime: typeof rawCt.startTime === 'number' ? rawCt.startTime : 0,
        endTime: typeof rawCt.endTime === 'number' ? rawCt.endTime : 1,
        ...(isPlainRecord(rawCt.chain) &&
        typeof rawCt.chain.upperJointId === 'string' &&
        typeof rawCt.chain.lowerJointId === 'string' &&
        typeof rawCt.chain.endJointId === 'string'
          ? {
              chain: {
                upperJointId: rawCt.chain.upperJointId,
                lowerJointId: rawCt.chain.lowerJointId,
                endJointId: rawCt.chain.endJointId,
              },
            }
          : {}),
      };

      const resolved = resolveContactChain(rig, contact);
      if (!resolved.ok) {
        const code = resolved.isWrist ? 'missing_wrist_bone' : 'missing_required_bone';
        const msg = `Rig "${rig.id}" is missing required bone "${resolved.missingJointId}" (slot "${resolved.missingSlot}") for contact "${contactId}"; degraded to keyframe_only.`;
        capabilityGaps.push({
          code,
          rigId: rig.id,
          feature: 'contact_ik',
          contactId,
          missingSlot: resolved.missingSlot,
          missingJointId: resolved.missingJointId,
          degradedTo: 'keyframe_only',
          message: msg,
        });
        warnings.push({
          code,
          severity: 'warning',
          rigId: rig.id,
          jointId: resolved.missingJointId,
          contactId,
          degradedTo: 'keyframe_only',
          message: msg,
        });
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    capabilityGaps,
    unitScaleToMeters,
  };
}

// ---------------------------------------------------------------------------
// Timebase resolution & clip sampling
// ---------------------------------------------------------------------------

export function resolveSampleTime(
  rawDoc: unknown,
  req: AnimationSampleRequest = {},
): { timeSec: number; frameIndex: number; fps: number } {
  const doc = isPlainRecord(rawDoc) ? rawDoc : {};
  const anim = isPlainRecord(doc.animation) ? doc.animation : null;
  const tb = anim && isPlainRecord(anim.timebase) ? anim.timebase : null;
  const tl = isPlainRecord(doc.timeline) ? doc.timeline : null;

  const rawFps =
    req.fps ??
    (typeof tb?.fps === 'number' && Number.isFinite(tb.fps) ? tb.fps : undefined) ??
    (typeof tl?.fps === 'number' && Number.isFinite(tl.fps) ? tl.fps : 25);
  const fps = clamp(rawFps, 1, 240);

  const rawDuration =
    (typeof tb?.durationSec === 'number' && Number.isFinite(tb.durationSec) ? tb.durationSec : undefined) ??
    (typeof tl?.duration === 'number' && Number.isFinite(tl.duration) ? tl.duration : 6);
  const duration = Math.max(0.01, rawDuration);
  const loop = typeof tl?.loop === 'boolean' ? tl.loop : false;

  const rawTime =
    typeof req.frameIndex === 'number' && Number.isFinite(req.frameIndex)
      ? req.frameIndex / fps
      : typeof req.timeSec === 'number' && Number.isFinite(req.timeSec)
        ? req.timeSec
        : 0;

  const timeSec = loop ? ((rawTime % duration) + duration) % duration : clamp(rawTime, 0, duration);
  const frameIndex =
    typeof req.frameIndex === 'number' && Number.isFinite(req.frameIndex)
      ? Math.round(req.frameIndex)
      : Math.round(timeSec * fps);

  return { timeSec, frameIndex, fps };
}

function sampleClipChannel(
  keyframes: readonly ClipJointKeyframe[],
  localTime: number,
): { position?: Vec3; rotation?: Vec3 } {
  if (keyframes.length === 0) return {};
  const sorted = [...keyframes].sort((a, b) => a.time - b.time);
  const first = sorted[0]!;
  if (sorted.length === 1 || localTime <= first.time) {
    return {
      ...(first.position ? { position: copyVec3(first.position) } : {}),
      ...(first.rotation ? { rotation: copyVec3(first.rotation) } : {}),
    };
  }
  const last = sorted[sorted.length - 1]!;
  if (localTime >= last.time) {
    return {
      ...(last.position ? { position: copyVec3(last.position) } : {}),
      ...(last.rotation ? { rotation: copyVec3(last.rotation) } : {}),
    };
  }

  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (localTime >= a.time && localTime <= b.time) {
      const span = Math.max(1e-6, b.time - a.time);
      const u = (localTime - a.time) / span;
      const easing = a.easing ?? 'easeInOut';
      const alpha = evalClipEasing(u, easing, a.bezier);

      let position: Vec3 | undefined;
      if (a.position || b.position) {
        const pa = a.position ?? [0, 0, 0];
        const pb = b.position ?? [0, 0, 0];
        position = [
          pa[0] + (pb[0] - pa[0]) * alpha,
          pa[1] + (pb[1] - pa[1]) * alpha,
          pa[2] + (pb[2] - pa[2]) * alpha,
        ];
      }
      let rotation: Vec3 | undefined;
      if (a.rotation || b.rotation) {
        const ra = a.rotation ?? [0, 0, 0];
        const rb = b.rotation ?? [0, 0, 0];
        rotation = [
          ra[0] + (rb[0] - ra[0]) * alpha,
          ra[1] + (rb[1] - ra[1]) * alpha,
          ra[2] + (rb[2] - ra[2]) * alpha,
        ];
      }
      return {
        ...(position ? { position } : {}),
        ...(rotation ? { rotation } : {}),
      };
    }
  }
  return {};
}

function sampleStandaloneObjectWorldPosM(
  rawDoc: Record<string, unknown>,
  objectId: string,
  timeSec: number,
  unitScale: number,
): Vec3 | null {
  if (!Array.isArray(rawDoc.objects)) return null;
  const objects = rawDoc.objects.filter(
    (o): o is Scene3DObject => isPlainRecord(o) && typeof o.id === 'string',
  );
  const byId = new Map(objects.map((o) => [o.id, o]));
  if (!byId.has(objectId)) return null;

  // Evaluate any non-muted position/rotation tracks targeting objects in the ancestor chain
  const tracks: Scene3DTrack[] =
    isPlainRecord(rawDoc.timeline) && Array.isArray(rawDoc.timeline.tracks)
      ? (rawDoc.timeline.tracks.filter((t) => isPlainRecord(t)) as unknown as Scene3DTrack[])
      : [];

  const localPos = new Map<string, Vec3>();
  const localRot = new Map<string, Vec3>();
  const localScale = new Map<string, Vec3>();
  for (const o of objects) {
    localPos.set(o.id, isFiniteVec3(o.position) ? copyVec3(o.position) : [0, 0, 0]);
    localRot.set(o.id, isFiniteVec3(o.rotation) ? copyVec3(o.rotation) : [0, 0, 0]);
    localScale.set(o.id, isFiniteVec3(o.scale) ? copyVec3(o.scale) : [1, 1, 1]);
  }

  for (const tr of tracks) {
    if (tr.muted || !Array.isArray(tr.keyframes) || tr.keyframes.length === 0) continue;
    if (!byId.has(tr.targetId)) continue;
    if (tr.property !== 'position' && tr.property !== 'rotation' && tr.property !== 'scale') continue;

    const kfs = [...tr.keyframes].sort((a, b) => a.time - b.time);
    let val: Vec3 | null = null;
    if (kfs.length === 1 || timeSec <= kfs[0]!.time) {
      const firstVal = kfs[0]!.value;
      val = isFiniteVec3(firstVal) ? copyVec3(firstVal) : null;
    } else if (timeSec >= kfs[kfs.length - 1]!.time) {
      const lastVal = kfs[kfs.length - 1]!.value;
      val = isFiniteVec3(lastVal) ? copyVec3(lastVal) : null;
    } else {
      for (let i = 0; i < kfs.length - 1; i++) {
        const a = kfs[i]!;
        const b = kfs[i + 1]!;
        if (timeSec >= a.time && timeSec <= b.time && isFiniteVec3(a.value) && isFiniteVec3(b.value)) {
          const span = Math.max(1e-6, b.time - a.time);
          const alpha = evalClipEasing((timeSec - a.time) / span, a.easing ?? tr.easing ?? 'easeInOut', a.bezier ?? tr.bezier);
          val = [
            a.value[0] + (b.value[0] - a.value[0]) * alpha,
            a.value[1] + (b.value[1] - a.value[1]) * alpha,
            a.value[2] + (b.value[2] - a.value[2]) * alpha,
          ];
          break;
        }
      }
    }
    if (!val) continue;
    if (tr.property === 'position') localPos.set(tr.targetId, val);
    else if (tr.property === 'rotation') localRot.set(tr.targetId, val);
    else if (tr.property === 'scale') localScale.set(tr.targetId, val);
  }

  const resolvePose = (id: string, depth = 0): { pos: Vec3; quat: Quat; scale: Vec3 } => {
    const spec = byId.get(id);
    if (!spec || depth > 64) return { pos: [0, 0, 0], quat: [...QUAT_IDENTITY], scale: [1, 1, 1] };
    const p = localPos.get(id) ?? [0, 0, 0];
    const r = localRot.get(id) ?? [0, 0, 0];
    const s = localScale.get(id) ?? [1, 1, 1];
    const q = eulerXYZToQuat(r);
    if (spec.parentId && byId.has(spec.parentId) && spec.parentId !== id) {
      const parent = resolvePose(spec.parentId, depth + 1);
      const scaled: Vec3 = [p[0] * parent.scale[0], p[1] * parent.scale[1], p[2] * parent.scale[2]];
      return {
        pos: vec3Add(parent.pos, quatRotateVec3(parent.quat, scaled)),
        quat: quatNormalize(quatMultiply(parent.quat, q)),
        scale: [parent.scale[0] * s[0], parent.scale[1] * s[1], parent.scale[2] * s[2]],
      };
    }
    return { pos: p, quat: q, scale: s };
  };

  return vec3Scale(resolvePose(objectId).pos, unitScale);
}

interface JointScratch {
  def: RigJointDefinition;
  localPositionM: Vec3;
  localRotation: Vec3;
  referenceLengthM: number;
}

function computeRigFkPoses(
  joints: readonly JointScratch[],
  rootWorldPosM: Vec3,
  rootWorldQuat: Quat,
): Record<string, EvaluatedJointPose> {
  const byId = new Map(joints.map((j) => [j.def.id, j]));
  const computed = new Map<string, { worldPosM: Vec3; worldQuat: Quat }>();

  const resolve = (id: string, depth = 0): { worldPosM: Vec3; worldQuat: Quat } => {
    const cached = computed.get(id);
    if (cached) return cached;
    const j = byId.get(id);
    if (!j || depth > 128) return { worldPosM: [...rootWorldPosM], worldQuat: [...rootWorldQuat] };

    const localQuat = eulerXYZToQuat(j.localRotation);
    let worldPosM: Vec3;
    let worldQuat: Quat;
    if (j.def.parentId && byId.has(j.def.parentId)) {
      const parent = resolve(j.def.parentId, depth + 1);
      worldPosM = vec3Add(parent.worldPosM, quatRotateVec3(parent.worldQuat, j.localPositionM));
      worldQuat = quatNormalize(quatMultiply(parent.worldQuat, localQuat));
    } else {
      worldPosM = vec3Add(rootWorldPosM, quatRotateVec3(rootWorldQuat, j.localPositionM));
      worldQuat = quatNormalize(quatMultiply(rootWorldQuat, localQuat));
    }
    const res = { worldPosM, worldQuat };
    computed.set(id, res);
    return res;
  };

  const out: Record<string, EvaluatedJointPose> = {};
  for (const j of joints) {
    const pose = resolve(j.def.id);
    const parentPosM =
      j.def.parentId && byId.has(j.def.parentId) ? resolve(j.def.parentId).worldPosM : rootWorldPosM;
    const evaluatedLengthM = j.def.parentId && byId.has(j.def.parentId) ? vec3Dist(pose.worldPosM, parentPosM) : 0;
    const refLenM = j.def.parentId && byId.has(j.def.parentId) ? j.referenceLengthM : 0;
    out[j.def.id] = {
      id: j.def.id,
      parentId: j.def.parentId,
      ...(j.def.slot ? { slot: j.def.slot } : {}),
      ...(j.def.sceneObjectId ? { sceneObjectId: j.def.sceneObjectId } : {}),
      localPositionM: copyVec3(j.localPositionM),
      localRotation: copyVec3(j.localRotation),
      worldPositionM: copyVec3(pose.worldPosM),
      worldQuaternion: [...pose.worldQuat] as Quat,
      referenceLengthM: refLenM,
      evaluatedLengthM,
      boneLengthDriftM: Math.abs(evaluatedLengthM - refLenM),
    };
  }
  return out;
}

function cloneJointPoseMap(src: Record<string, EvaluatedJointPose>): Record<string, EvaluatedJointPose> {
  const out: Record<string, EvaluatedJointPose> = {};
  for (const [k, v] of Object.entries(src)) {
    out[k] = {
      ...v,
      localPositionM: copyVec3(v.localPositionM),
      localRotation: copyVec3(v.localRotation),
      worldPositionM: copyVec3(v.worldPositionM),
      worldQuaternion: [...v.worldQuaternion] as Quat,
    };
  }
  return out;
}

function evaluateContactEnvelope(
  contact: ContactIntentSpec,
  timeSec: number,
): { weight: number; phase: 'inactive' | 'approach' | 'contact' | 'release' } {
  const start = contact.startTime;
  const end = Math.max(start, contact.endTime);
  const maxW = clamp(contact.weight ?? 1, 0, 1);
  if (maxW <= 1e-6 || timeSec < start || timeSec > end) {
    return { weight: 0, phase: 'inactive' };
  }
  const span = Math.max(1e-5, end - start);
  const blendIn = clamp(contact.blendInSec ?? Math.min(0.35, span * 0.25), 0, span * 0.49);
  const blendOut = clamp(contact.blendOutSec ?? Math.min(0.35, span * 0.25), 0, span * 0.49);

  if (blendIn > 1e-5 && timeSec < start + blendIn) {
    return { weight: smoothstep01((timeSec - start) / blendIn) * maxW, phase: 'approach' };
  }
  if (blendOut > 1e-5 && timeSec > end - blendOut) {
    return { weight: smoothstep01((end - timeSec) / blendOut) * maxW, phase: 'release' };
  }
  return { weight: maxW, phase: 'contact' };
}

// ---------------------------------------------------------------------------
// Main Stage 0 -> 1 -> 2 pure evaluator
// ---------------------------------------------------------------------------

/**
 * Deterministically evaluate character rigs, clips, 2-bone IK, and contact intents at a requested
 * timestamp or frame index. Pure & non-mutating: produces identical poses in sequential or shuffled order.
 */
export function evaluateCharacterAnimationAt(
  rawDoc: unknown,
  req: AnimationSampleRequest = {},
  preEvaluatedTargetsM?: Record<string, Vec3>,
): EvaluatedAnimationFrame {
  const validation = validateSceneAnimation(rawDoc);
  const { timeSec, frameIndex, fps } = resolveSampleTime(rawDoc, req);
  const traceStages = req.traceStages !== false;

  const rawRec = isPlainRecord(rawDoc) ? rawDoc : {};
  const rawAnim = isPlainRecord(rawRec.animation) ? rawRec.animation : null;
  const reportedVersion =
    rawAnim && typeof rawAnim.version === 'number' && Number.isFinite(rawAnim.version)
      ? rawAnim.version
      : ANIMATION_CONTRACT_VERSION;

  if (!validation.ok || !rawAnim) {
    return {
      ok: validation.ok,
      version: reportedVersion,
      timeSec,
      frameIndex,
      fps,
      unitScaleToMeters: validation.unitScaleToMeters,
      rigs: {},
      capabilityGaps: validation.capabilityGaps,
      errors: validation.errors,
      warnings: validation.warnings,
    };
  }

  const unitScale = validation.unitScaleToMeters;
  const anim = rawAnim as unknown as Scene3DAnimationSpec;
  const rigsOut: Record<string, EvaluatedRigAnimation> = {};
  const runtimeWarnings = [...validation.warnings];
  const runtimeGaps = [...validation.capabilityGaps];

  for (const rig of anim.rigs ?? []) {
    const rootMotionMode: AnimationRootMotionMode = anim.rootMotionMode ?? 'worldRoot';

    // Resolve optional rig root object world transform (in meters)
    let rootWorldPosM: Vec3 = [0, 0, 0];
    const rootWorldQuat: Quat = [...QUAT_IDENTITY];
    if (rig.rootObjectId) {
      const pre = preEvaluatedTargetsM?.[rig.rootObjectId];
      if (pre) {
        rootWorldPosM = copyVec3(pre);
      } else {
        const sampled = sampleStandaloneObjectWorldPosM(rawRec, rig.rootObjectId, timeSec, unitScale);
        if (sampled) rootWorldPosM = sampled;
      }
    }

    // Initialize scratch joint array from rest pose (normalized to meters)
    const scratch: JointScratch[] = rig.joints.map((def) => {
      const localPositionM = vec3Scale(copyVec3(def.restPosition), unitScale);
      const refLenM =
        typeof def.referenceLength === 'number' && Number.isFinite(def.referenceLength)
          ? def.referenceLength * unitScale
          : vec3Len(localPositionM);
      return {
        def,
        localPositionM,
        localRotation: copyVec3(def.restRotation),
        referenceLengthM: refLenM,
      };
    });
    const scratchById = new Map(scratch.map((s) => [s.def.id, s]));

    // -----------------------------------------------------------------------
    // Stage 1: Base Keyframe / Clip evaluation
    // -----------------------------------------------------------------------
    let effectiveRootMode: AnimationRootMotionMode = rootMotionMode;
    for (const clip of anim.clips ?? []) {
      if (clip.rigId !== rig.id) continue;
      if (timeSec < clip.startTime || timeSec > clip.endTime) continue;
      const w = clamp(clip.weight ?? 1, 0, 1);
      if (w <= 1e-6) continue;
      if (clip.rootMotionMode) effectiveRootMode = clip.rootMotionMode;
      const localClipTime = timeSec - clip.startTime;

      for (const ch of clip.channels ?? []) {
        const target = scratchById.get(ch.jointId);
        if (!target) continue;
        const sampled = sampleClipChannel(ch.keyframes, localClipTime);
        if (sampled.position) {
          const isRoot = target.def.parentId === null;
          const dx = isRoot && effectiveRootMode === 'inPlace' ? 0 : sampled.position[0] * unitScale * w;
          const dy = sampled.position[1] * unitScale * w;
          const dz = isRoot && effectiveRootMode === 'inPlace' ? 0 : sampled.position[2] * unitScale * w;
          target.localPositionM = [
            target.localPositionM[0] + dx,
            target.localPositionM[1] + dy,
            target.localPositionM[2] + dz,
          ];
        }
        if (sampled.rotation) {
          target.localRotation = [
            target.localRotation[0] + sampled.rotation[0] * w,
            target.localRotation[1] + sampled.rotation[1] * w,
            target.localRotation[2] + sampled.rotation[2] * w,
          ];
        }
      }
    }

    const keyframePoses = computeRigFkPoses(scratch, rootWorldPosM, rootWorldQuat);
    const keyframeSnapshot: EvaluatedStageSnapshot | undefined = traceStages
      ? { stage: 'keyframe', joints: cloneJointPoseMap(keyframePoses) }
      : undefined;

    // -----------------------------------------------------------------------
    // Stage 2: Fixed-Bone-Length 2-Bone IK & Contact Intent resolution
    // -----------------------------------------------------------------------
    const ikTraces: EvaluatedIkStageTrace[] = [];
    const contactsOut: EvaluatedContactState[] = [];
    let currentPoses = keyframePoses;

    const rigContacts = (anim.contacts ?? []).filter((c) => c.rigId === rig.id);
    for (const contact of rigContacts) {
      const toleranceM = contact.contactToleranceM ?? 0.015;
      const chainRes = resolveContactChain(rig, contact);

      if (!chainRes.ok) {
        const reason = chainRes.isWrist
          ? `missing_wrist_bone:${chainRes.missingJointId}`
          : `missing_required_bone:${chainRes.missingJointId}`;
        ikTraces.push({
          contactId: contact.id,
          rigId: rig.id,
          effectorSlot: contact.effectorSlot,
          active: false,
          weight: 0,
          degraded: true,
          degradedReason: reason,
          reachClamped: false,
          maxBoneLengthDriftM: 0,
        });
        contactsOut.push({
          contactId: contact.id,
          rigId: rig.id,
          kind: contact.kind,
          effectorSlot: contact.effectorSlot,
          phase: 'degraded',
          weight: 0,
          engaged: false,
          degraded: true,
          degradedReason: reason,
          toleranceM,
          reachClamped: false,
        });
        continue;
      }

      const env = evaluateContactEnvelope(contact, timeSec);
      const { upper, lower, end } = chainRes;

      // Resolve world target position in SI meters
      let targetWorldM: Vec3 | null = null;
      if (contact.targetObjectId) {
        const pre = preEvaluatedTargetsM?.[contact.targetObjectId];
        targetWorldM = pre
          ? copyVec3(pre)
          : sampleStandaloneObjectWorldPosM(rawRec, contact.targetObjectId, timeSec, unitScale);
      } else if (contact.targetPoint) {
        targetWorldM = vec3Scale(contact.targetPoint, unitScale);
      }
      if (targetWorldM && contact.targetOffset) {
        targetWorldM = vec3Add(targetWorldM, vec3Scale(contact.targetOffset, unitScale));
      }

      if (!targetWorldM) {
        const reason = `missing_target:${contact.targetObjectId ?? 'none'}`;
        if (!runtimeGaps.some((g) => g.contactId === contact.id && g.code === 'missing_target')) {
          runtimeGaps.push({
            code: 'missing_target',
            rigId: rig.id,
            feature: 'contact_ik',
            contactId: contact.id,
            degradedTo: 'keyframe_only',
            message: `Contact intent "${contact.id}" could not resolve target; degraded to keyframe_only.`,
          });
          runtimeWarnings.push({
            code: 'missing_target',
            severity: 'warning',
            rigId: rig.id,
            contactId: contact.id,
            degradedTo: 'keyframe_only',
            message: `Contact intent "${contact.id}" could not resolve target; degraded to keyframe_only.`,
          });
        }
        ikTraces.push({
          contactId: contact.id,
          rigId: rig.id,
          effectorSlot: contact.effectorSlot,
          active: false,
          weight: env.weight,
          degraded: true,
          degradedReason: reason,
          reachClamped: false,
          maxBoneLengthDriftM: 0,
        });
        contactsOut.push({
          contactId: contact.id,
          rigId: rig.id,
          kind: contact.kind,
          effectorSlot: contact.effectorSlot,
          phase: 'degraded',
          weight: env.weight,
          engaged: false,
          degraded: true,
          degradedReason: reason,
          toleranceM,
          reachClamped: false,
        });
        continue;
      }

      const upperBefore = currentPoses[upper.id]!;
      const lowerBefore = currentPoses[lower.id]!;
      const endBefore = currentPoses[end.id]!;

      if (env.weight <= 1e-6) {
        const distM = vec3Dist(endBefore.worldPositionM, targetWorldM);
        ikTraces.push({
          contactId: contact.id,
          rigId: rig.id,
          effectorSlot: contact.effectorSlot,
          active: false,
          weight: 0,
          degraded: false,
          targetWorldM: copyVec3(targetWorldM),
          endBeforeM: copyVec3(endBefore.worldPositionM),
          endAfterM: copyVec3(endBefore.worldPositionM),
          reachClamped: false,
          residualErrorM: distM,
          upperLengthM: vec3Dist(upperBefore.worldPositionM, lowerBefore.worldPositionM),
          lowerLengthM: vec3Dist(lowerBefore.worldPositionM, endBefore.worldPositionM),
          maxBoneLengthDriftM: Math.max(lowerBefore.boneLengthDriftM, endBefore.boneLengthDriftM),
        });
        contactsOut.push({
          contactId: contact.id,
          rigId: rig.id,
          kind: contact.kind,
          effectorSlot: contact.effectorSlot,
          phase: 'inactive',
          weight: 0,
          engaged: false,
          degraded: false,
          effectorWorldM: copyVec3(endBefore.worldPositionM),
          targetWorldM: copyVec3(targetWorldM),
          distanceM: distM,
          toleranceM,
          reachClamped: false,
        });
        continue;
      }

      const solved = solveTwoBoneIk({
        upperWorldPos: upperBefore.worldPositionM,
        lowerWorldPos: lowerBefore.worldPositionM,
        endWorldPos: endBefore.worldPositionM,
        targetWorldPos: targetWorldM,
        poleHint: contact.poleHint,
        weight: env.weight,
      });

      const upperScratch = scratchById.get(upper.id)!;
      const lowerScratch = scratchById.get(lower.id)!;

      const upperParentQuat =
        upper.parentId && currentPoses[upper.parentId]
          ? currentPoses[upper.parentId]!.worldQuaternion
          : rootWorldQuat;
      upperScratch.localRotation = applyWorldDeltaQuatToLocalEuler(
        upperParentQuat,
        upperBefore.worldQuaternion,
        solved.upperDeltaWorldQuat,
      );

      // Recompute FK after upper rotation before solving lower local Euler
      const posesAfterUpper = computeRigFkPoses(scratch, rootWorldPosM, rootWorldQuat);
      const lowerAfterUpper = posesAfterUpper[lower.id]!;
      const lowerParentQuat =
        lower.parentId && posesAfterUpper[lower.parentId]
          ? posesAfterUpper[lower.parentId]!.worldQuaternion
          : rootWorldQuat;
      lowerScratch.localRotation = applyWorldDeltaQuatToLocalEuler(
        lowerParentQuat,
        lowerAfterUpper.worldQuaternion,
        solved.lowerDeltaWorldQuat,
      );

      currentPoses = computeRigFkPoses(scratch, rootWorldPosM, rootWorldQuat);
      const upperAfter = currentPoses[upper.id]!;
      const lowerAfter = currentPoses[lower.id]!;
      const endAfter = currentPoses[end.id]!;
      const distM = vec3Dist(endAfter.worldPositionM, targetWorldM);

      const upperLenM = vec3Dist(upperAfter.worldPositionM, lowerAfter.worldPositionM);
      const lowerLenM = vec3Dist(lowerAfter.worldPositionM, endAfter.worldPositionM);
      const limbDriftM = Math.max(lowerAfter.boneLengthDriftM, endAfter.boneLengthDriftM);

      ikTraces.push({
        contactId: contact.id,
        rigId: rig.id,
        effectorSlot: contact.effectorSlot,
        active: true,
        weight: env.weight,
        degraded: false,
        targetWorldM: copyVec3(targetWorldM),
        endBeforeM: copyVec3(endBefore.worldPositionM),
        endAfterM: copyVec3(endAfter.worldPositionM),
        reachClamped: solved.reachClamped,
        residualErrorM: distM,
        upperLengthM: upperLenM,
        lowerLengthM: lowerLenM,
        maxBoneLengthDriftM: limbDriftM,
      });

      let phase: ContactPhase = env.phase;
      if (env.phase === 'contact' && solved.reachClamped && distM > toleranceM) {
        phase = 'unreachable';
      }
      const engaged = phase === 'contact' && distM <= toleranceM;

      contactsOut.push({
        contactId: contact.id,
        rigId: rig.id,
        kind: contact.kind,
        effectorSlot: contact.effectorSlot,
        phase,
        weight: env.weight,
        engaged,
        degraded: false,
        effectorWorldM: copyVec3(endAfter.worldPositionM),
        targetWorldM: copyVec3(targetWorldM),
        distanceM: distM,
        toleranceM,
        reachClamped: solved.reachClamped,
      });
    }

    let maxBoneLengthDriftM = 0;
    for (const j of Object.values(currentPoses)) {
      if (j.boneLengthDriftM > maxBoneLengthDriftM) maxBoneLengthDriftM = j.boneLengthDriftM;
    }

    const ikSnapshot: EvaluatedStageSnapshot | undefined = traceStages
      ? {
          stage: 'ik',
          joints: cloneJointPoseMap(currentPoses),
          ikTraces: ikTraces.map((t) => ({ ...t })),
        }
      : undefined;

    const contactSnapshot: EvaluatedStageSnapshot | undefined = traceStages
      ? {
          stage: 'contact',
          joints: cloneJointPoseMap(currentPoses),
          contacts: contactsOut.map((c) => ({ ...c })),
        }
      : undefined;

    rigsOut[rig.id] = {
      rigId: rig.id,
      rootMotionMode: effectiveRootMode,
      joints: currentPoses,
      maxBoneLengthDriftM,
      ikTraces,
      contacts: contactsOut,
      ...(traceStages && keyframeSnapshot && ikSnapshot && contactSnapshot
        ? {
            stageTraces: {
              keyframe: keyframeSnapshot,
              ik: ikSnapshot,
              contact: contactSnapshot,
            },
          }
        : {}),
    };
  }

  return {
    ok: true,
    version: ANIMATION_CONTRACT_VERSION,
    timeSec,
    frameIndex,
    fps,
    unitScaleToMeters: unitScale,
    rigs: rigsOut,
    capabilityGaps: runtimeGaps,
    errors: [],
    warnings: runtimeWarnings,
  };
}
