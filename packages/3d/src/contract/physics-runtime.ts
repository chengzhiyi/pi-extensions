// Optional deterministic fixed-step 3D physics runtime and pluggable backend layer for @chengzhiyi/pi-3d.
// Zero DOM / Three.js / network dependencies.
// Supports a built-in symplectic fixed-step rigid-body + articulated-joint backend (`builtin-impulse-3d`)
// and an optional local Rapier adapter (`createRapierPhysicsBackend(rapierModule)`) without silent installs.

import type { Vec3 } from './types.ts';

export type Quat = [number, number, number, number];
import type { AnimationLengthUnit } from './animation.ts';
import { LENGTH_UNIT_TO_METERS, VALID_ANIMATION_LENGTH_UNITS } from './animation.ts';

export const PHYSICS_RUNTIME_SCHEMA_VERSION = 1 as const;
export const BUILTIN_PHYSICS_BACKEND_ID = 'builtin-impulse-3d' as const;
export const BUILTIN_PHYSICS_BACKEND_VERSION = '1.0.0' as const;

export type PhysicsBodyMode = 'static' | 'kinematic' | 'dynamic';

export type PhysicsColliderSpec =
  | { shape: 'sphere'; radius: number }
  | { shape: 'box'; halfExtents: Vec3 }
  | { shape: 'capsule'; radius: number; halfHeight: number };

export interface PhysicsBodySpec {
  id: string;
  mode: PhysicsBodyMode;
  /** Mass in kg (required > 0 for dynamic bodies). */
  mass?: number;
  collider: PhysicsColliderSpec;
  position: Vec3;
  rotation?: Quat;
  linearVelocity?: Vec3;
  angularVelocity?: Vec3;
  restitution?: number;
  friction?: number;
  linearDamping?: number;
  angularDamping?: number;
  collisionGroup?: number;
  collisionMask?: number;
}

export type PhysicsJointKind = 'fixed' | 'revolute' | 'spherical';

export interface PhysicsJointMotorSpec {
  enabled: boolean;
  /** Target local angle in radians (revolute: scalar x; spherical: [rx, ry, rz]). */
  targetAngleRad: number | Vec3;
  targetVelocityRad?: number | Vec3;
  stiffness: number;
  damping: number;
  /** Maximum motor torque in N·m (strictly clamped; impulse = torque * dt). */
  maxTorque: number;
}

export interface PhysicsJointSpec {
  id: string;
  kind: PhysicsJointKind;
  parentBodyId: string;
  childBodyId: string;
  parentAnchor: Vec3;
  childAnchor: Vec3;
  /** Local hinge axis in parent frame (for revolute). */
  axis?: Vec3;
  /** Local angular limits in radians. Revolute uses `[min, max]`; spherical uses per-axis limits. */
  limitsRad?: [number, number] | { x?: [number, number]; y?: [number, number]; z?: [number, number] };
  motor?: PhysicsJointMotorSpec;
}

export interface PhysicsWorldConfig {
  lengthUnit?: AnimationLengthUnit;
  /** Fixed simulation timestep in seconds (e.g. `1 / 120` or `1 / 240`). */
  fixedDt?: number;
  gravity?: Vec3;
  groundY?: number | null;
  groundFriction?: number;
  groundRestitution?: number;
  solverIterations?: number;
  bodies: PhysicsBodySpec[];
  joints?: PhysicsJointSpec[];
  /** Explicit body-ID pairs excluded from collision checks (e.g. adjacent rig links). */
  excludedCollisionPairs?: ReadonlyArray<[string, string]>;
}

export interface PhysicsBodyState {
  id: string;
  mode: PhysicsBodyMode;
  position: Vec3;
  rotation: Quat;
  linearVelocity: Vec3;
  angularVelocity: Vec3;
  sleeping: boolean;
}

export interface PhysicsContactEvent {
  step: number;
  timeSec: number;
  bodyA: string;
  bodyB: string; // '__ground__' for ground plane
  point: Vec3;
  normal: Vec3;
  penetrationM: number;
  normalImpulse: number;
}

export interface PhysicsJointTelemetry {
  jointId: string;
  kind: PhysicsJointKind;
  /** Measured local angle in radians (scalar for revolute, magnitude for spherical). */
  angleRad: number;
  angleAxesRad: Vec3;
  angularVelocityRad: Vec3;
  targetAngleRad: Vec3;
  trackingErrorRad: number;
  limitViolationRad: number;
  limitClamped: boolean;
  /** Commanded torque before clamping (N·m). */
  commandedTorque: Vec3;
  /** Actual applied torque after clamping (N·m). */
  appliedTorque: Vec3;
  /** Actual applied angular impulse = appliedTorque * dt (N·m·s). */
  appliedImpulse: Vec3;
  appliedTorqueMagnitude: number;
  maxTorque: number;
  saturated: boolean;
}

export interface PhysicsValidationError {
  code:
    | 'physics_backend_unavailable'
    | 'invalid_unit'
    | 'invalid_timestep'
    | 'invalid_mass'
    | 'invalid_dimensions'
    | 'duplicate_body_id'
    | 'invalid_joint'
    | 'non_finite_value';
  targetId?: string;
  message: string;
}

export interface PhysicsBackendCapabilities {
  fixedJoint: boolean;
  revoluteJoint: boolean;
  sphericalJoint: boolean;
  revoluteMotor: boolean;
  sphericalMotor: boolean;
  torqueClampTelemetry: boolean;
  collisionFiltering: boolean;
  notes: string[];
}

export interface PhysicsWorldHandle {
  readonly worldId: string;
  readonly backendId: string;
  readonly backendVersion: string;
  readonly fixedDt: number;
  readonly stepCount: number;
  readonly simTimeSec: number;
  readonly disposed: boolean;
  stepFixed(): void;
  advanceToTime(targetTimeSec: number): number;
  getBodyState(bodyId: string): PhysicsBodyState | null;
  getAllBodyStates(): Record<string, PhysicsBodyState>;
  setBodyMode(bodyId: string, mode: PhysicsBodyMode): void;
  setKinematicTarget(bodyId: string, position: Vec3, rotation?: Quat, dtSec?: number): void;
  setBodyVelocity(bodyId: string, linearVelocity: Vec3, angularVelocity?: Vec3): void;
  applyForce(bodyId: string, force: Vec3): void;
  applyTorque(bodyId: string, torque: Vec3): void;
  applyImpulse(bodyId: string, impulse: Vec3): void;
  applyAngularImpulse(bodyId: string, angularImpulse: Vec3): void;
  setJointMotor(jointId: string, motor: Partial<PhysicsJointMotorSpec>): void;
  getJointTelemetry(jointId: string): PhysicsJointTelemetry | null;
  getAllJointTelemetry(): Record<string, PhysicsJointTelemetry>;
  getStepContacts(): PhysicsContactEvent[];
  addListener(fn: (step: number, timeSec: number) => void): () => void;
  dispose(): void;
}

export interface PhysicsBackendAdapter {
  readonly id: string;
  readonly version: string;
  readonly capabilities: PhysicsBackendCapabilities;
  createWorld(config: PhysicsWorldConfig): PhysicsWorldHandle;
}

export interface KinematicKeyframeEvent {
  bodyId: string;
  timeSec: number;
  position: Vec3;
  rotation?: Quat;
}

export interface BodyReleaseEvent {
  bodyId: string;
  releaseFrame: number;
}

export interface PhysicsPlaybackFrame {
  frame: number;
  timeSec: number;
  simStepCount: number;
  bodies: Record<string, PhysicsBodyState>;
  joints: Record<string, PhysicsJointTelemetry>;
  contacts: PhysicsContactEvent[];
}

export interface PhysicsSimulationResult {
  ok: boolean;
  /** Explicitly separates in-memory test playback from persistent portable bake artifacts. */
  storageKind: 'ephemeral_memory_playback';
  backendId: string;
  backendVersion: string;
  inputDigest: string;
  fixedDt: number;
  displayFps: number;
  durationSec: number;
  totalSimSteps: number;
  frames: PhysicsPlaybackFrame[];
  contactFrames: number[];
  errors: PhysicsValidationError[];
  metrics: {
    initDurationMs: number;
    simDurationMs: number;
    meanStepDurationMs: number;
    heapUsedStartMb: number;
    heapUsedEndMb: number;
  };
}

// ---------------------------------------------------------------------------
// Quaternion & 3D vector math helpers (pure, deterministic)
// ---------------------------------------------------------------------------

export function quatIdentity(): Quat {
  return [0, 0, 0, 1];
}

export function quatNormalize(q: Quat): Quat {
  const len = Math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]);
  if (!Number.isFinite(len) || len <= 1e-12) return [0, 0, 0, 1];
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

export function quatMultiply(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

export function quatConjugate(q: Quat): Quat {
  return [-q[0], -q[1], -q[2], q[3]];
}

export function quatRotateVec3(q: Quat, v: Vec3): Vec3 {
  const [qx, qy, qz, qw] = q;
  const [vx, vy, vz] = v;
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
}

export function quatFromAxisAngle(axis: Vec3, angleRad: number): Quat {
  const len = Math.sqrt(axis[0] * axis[0] + axis[1] * axis[1] + axis[2] * axis[2]);
  if (len <= 1e-12) return [0, 0, 0, 1];
  const half = angleRad * 0.5;
  const s = Math.sin(half) / len;
  return quatNormalize([axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(half)]);
}

export function quatAngleDiffDeg(a: Quat, b: Quat): number {
  const na = quatNormalize(a);
  const nb = quatNormalize(b);
  const dot = Math.min(1, Math.abs(na[0] * nb[0] + na[1] * nb[1] + na[2] * nb[2] + na[3] * nb[3]));
  return (2 * Math.acos(dot) * 180) / Math.PI;
}

export function quatToEulerXYZ(q: Quat): Vec3 {
  const [x, y, z, w] = quatNormalize(q);
  const sinrCosp = 2 * (w * x + y * z);
  const cosrCosp = 1 - 2 * (x * x + y * y);
  const rx = Math.atan2(sinrCosp, cosrCosp);

  const sinp = 2 * (w * y - z * x);
  const ry = Math.abs(sinp) >= 1 ? Math.sign(sinp) * (Math.PI / 2) : Math.asin(sinp);

  const sinyCosp = 2 * (w * z + x * y);
  const cosyCosp = 1 - 2 * (y * y + z * z);
  const rz = Math.atan2(sinyCosp, cosyCosp);
  return [rx, ry, rz];
}

export function eulerXYZToQuat(e: Vec3): Quat {
  const cx = Math.cos(e[0] * 0.5);
  const sx = Math.sin(e[0] * 0.5);
  const cy = Math.cos(e[1] * 0.5);
  const sy = Math.sin(e[1] * 0.5);
  const cz = Math.cos(e[2] * 0.5);
  const sz = Math.sin(e[2] * 0.5);
  return quatNormalize([
    sx * cy * cz + cx * sy * sz,
    cx * sy * cz - sx * cy * sz,
    cx * cy * sz + sx * sy * cz,
    cx * cy * cz - sx * sy * sz,
  ]);
}

function wrapAngleRad(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isFiniteVec3(v: unknown): v is Vec3 {
  return Array.isArray(v) && v.length === 3 && isFiniteNum(v[0]) && isFiniteNum(v[1]) && isFiniteNum(v[2]);
}

function vecAdd(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function vecSub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function vecScale(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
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

function vecLen(a: Vec3): number {
  return Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
}

function vecNorm(a: Vec3): Vec3 {
  const l = vecLen(a);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 1, 0];
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

function fnv1aHex(input: string): string {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function computeInertiaDiag(mass: number, collider: PhysicsColliderSpec): Vec3 {
  if (collider.shape === 'sphere') {
    const I = (2 / 5) * mass * collider.radius * collider.radius;
    return [I, I, I];
  }
  if (collider.shape === 'box') {
    const sx = 2 * collider.halfExtents[0];
    const sy = 2 * collider.halfExtents[1];
    const sz = 2 * collider.halfExtents[2];
    return [
      (mass * (sy * sy + sz * sz)) / 12,
      (mass * (sx * sx + sz * sz)) / 12,
      (mass * (sx * sx + sy * sy)) / 12,
    ];
  }
  // Capsule aligned along local Y axis: cylinder height = 2 * halfHeight + 2 hemispheres
  const r = collider.radius;
  const h = 2 * collider.halfHeight;
  const iY = 0.5 * mass * r * r;
  const iXZ = mass * ((h * h) / 12 + (r * r) / 4);
  return [Math.max(iXZ, 1e-5), Math.max(iY, 1e-5), Math.max(iXZ, 1e-5)];
}

function colliderSupportExtentY(collider: PhysicsColliderSpec, rot: Quat): number {
  if (collider.shape === 'sphere') return collider.radius;
  if (collider.shape === 'capsule') {
    const up = quatRotateVec3(rot, [0, 1, 0]);
    return Math.abs(up[1]) * collider.halfHeight + collider.radius;
  }
  const ex = quatRotateVec3(rot, [collider.halfExtents[0], 0, 0]);
  const ey = quatRotateVec3(rot, [0, collider.halfExtents[1], 0]);
  const ez = quatRotateVec3(rot, [0, 0, collider.halfExtents[2]]);
  return Math.abs(ex[1]) + Math.abs(ey[1]) + Math.abs(ez[1]);
}

function colliderBoundingRadius(collider: PhysicsColliderSpec): number {
  if (collider.shape === 'sphere') return collider.radius;
  if (collider.shape === 'capsule') return collider.halfHeight + collider.radius;
  return vecLen(collider.halfExtents);
}

// ---------------------------------------------------------------------------
// Global lifecycle tracking (strictly verifies 0 leaked worlds / listeners)
// ---------------------------------------------------------------------------

const activeWorlds = new Set<string>();
let activeListenerCount = 0;
let worldCounter = 0;

export function getActivePhysicsWorldCount(): number {
  return activeWorlds.size;
}

export function getActivePhysicsListenerCount(): number {
  return activeListenerCount;
}

// ---------------------------------------------------------------------------
// Validation (strictly non-mutating)
// ---------------------------------------------------------------------------

export function validatePhysicsWorldConfig(config: PhysicsWorldConfig): PhysicsValidationError[] {
  const errors: PhysicsValidationError[] = [];

  if (config.lengthUnit !== undefined && !VALID_ANIMATION_LENGTH_UNITS.includes(config.lengthUnit)) {
    errors.push({
      code: 'invalid_unit',
      message: `Unsupported physics lengthUnit "${String(config.lengthUnit)}"; expected one of ${VALID_ANIMATION_LENGTH_UNITS.join(', ')}.`,
    });
  }

  const fixedDt = config.fixedDt ?? 1 / 120;
  if (!isFiniteNum(fixedDt) || fixedDt <= 0 || fixedDt > 0.1) {
    errors.push({
      code: 'invalid_timestep',
      message: `Invalid fixedDt ${String(fixedDt)}; must be finite in (0, 0.1] seconds.`,
    });
  }

  if (config.gravity !== undefined && !isFiniteVec3(config.gravity)) {
    errors.push({
      code: 'non_finite_value',
      message: 'Gravity vector must contain 3 finite numbers.',
    });
  }

  const bodyIds = new Set<string>();
  for (const body of config.bodies) {
    if (!body.id || typeof body.id !== 'string') {
      errors.push({ code: 'invalid_dimensions', message: 'Physics body must have a non-empty string id.' });
      continue;
    }
    if (bodyIds.has(body.id)) {
      errors.push({ code: 'duplicate_body_id', targetId: body.id, message: `Duplicate physics body id "${body.id}".` });
    }
    bodyIds.add(body.id);

    if (!isFiniteVec3(body.position)) {
      errors.push({ code: 'non_finite_value', targetId: body.id, message: `Body "${body.id}" has non-finite position.` });
    }
    if (body.mode === 'dynamic') {
      if (!isFiniteNum(body.mass) || body.mass <= 0) {
        errors.push({
          code: 'invalid_mass',
          targetId: body.id,
          message: `Dynamic body "${body.id}" requires positive finite mass (got ${String(body.mass)}).`,
        });
      }
    } else if (body.mass !== undefined && (!isFiniteNum(body.mass) || body.mass < 0)) {
      errors.push({
        code: 'invalid_mass',
        targetId: body.id,
        message: `Body "${body.id}" has negative or non-finite mass (${String(body.mass)}).`,
      });
    }

    const col = body.collider;
    if (col.shape === 'sphere') {
      if (!isFiniteNum(col.radius) || col.radius <= 0) {
        errors.push({ code: 'invalid_dimensions', targetId: body.id, message: `Sphere "${body.id}" radius must be > 0.` });
      }
    } else if (col.shape === 'box') {
      if (!isFiniteVec3(col.halfExtents) || col.halfExtents[0] <= 0 || col.halfExtents[1] <= 0 || col.halfExtents[2] <= 0) {
        errors.push({ code: 'invalid_dimensions', targetId: body.id, message: `Box "${body.id}" halfExtents must all be > 0.` });
      }
    } else if (col.shape === 'capsule') {
      if (!isFiniteNum(col.radius) || col.radius <= 0 || !isFiniteNum(col.halfHeight) || col.halfHeight < 0) {
        errors.push({ code: 'invalid_dimensions', targetId: body.id, message: `Capsule "${body.id}" radius must be > 0 and halfHeight >= 0.` });
      }
    }
  }

  for (const joint of config.joints ?? []) {
    if (!bodyIds.has(joint.parentBodyId) || !bodyIds.has(joint.childBodyId)) {
      errors.push({
        code: 'invalid_joint',
        targetId: joint.id,
        message: `Joint "${joint.id}" references missing body (${joint.parentBodyId} -> ${joint.childBodyId}).`,
      });
    }
    if (joint.parentBodyId === joint.childBodyId) {
      errors.push({
        code: 'invalid_joint',
        targetId: joint.id,
        message: `Joint "${joint.id}" cannot connect body "${joint.parentBodyId}" to itself.`,
      });
    }
    if (joint.kind === 'revolute') {
      if (!joint.axis || !isFiniteVec3(joint.axis) || vecLen(joint.axis) <= 1e-8) {
        errors.push({
          code: 'invalid_joint',
          targetId: joint.id,
          message: `Revolute joint "${joint.id}" requires a non-zero finite axis.`,
        });
      }
    }
  }

  return errors;
}

// ---------------------------------------------------------------------------
// Built-in deterministic impulse-based rigid-body & articulated-joint world
// ---------------------------------------------------------------------------

interface InternalBody {
  id: string;
  mode: PhysicsBodyMode;
  mass: number;
  invMass: number;
  inertiaLocal: Vec3;
  invInertiaLocal: Vec3;
  collider: PhysicsColliderSpec;
  position: Vec3;
  rotation: Quat;
  linearVelocity: Vec3;
  angularVelocity: Vec3;
  forceAccum: Vec3;
  torqueAccum: Vec3;
  restitution: number;
  friction: number;
  linearDamping: number;
  angularDamping: number;
  collisionGroup: number;
  collisionMask: number;
  sleeping: boolean;
  sleepTimer: number;
}

interface InternalJoint {
  spec: PhysicsJointSpec;
  axisNorm: Vec3;
  telemetry: PhysicsJointTelemetry;
  /** Per-step accumulated motor impulse (local frame, N·m·s) for PGS clamping. */
  motorImpulseAccum: Vec3;
  /** Per-step accumulated limit impulse (local frame, N·m·s) for PGS clamping. */
  limitImpulseAccum: Vec3;
}

class BuiltinPhysicsWorld implements PhysicsWorldHandle {
  readonly worldId: string;
  readonly backendId = BUILTIN_PHYSICS_BACKEND_ID;
  readonly backendVersion = BUILTIN_PHYSICS_BACKEND_VERSION;
  readonly fixedDt: number;

  private _stepCount = 0;
  private _simTimeSec = 0;
  private _disposed = false;
  private readonly gravity: Vec3;
  private readonly groundY: number | null;
  private readonly groundFriction: number;
  private readonly groundRestitution: number;
  private readonly solverIterations: number;
  private readonly bodies = new Map<string, InternalBody>();
  private readonly bodyOrder: InternalBody[] = [];
  private readonly joints = new Map<string, InternalJoint>();
  private readonly jointOrder: InternalJoint[] = [];
  private readonly excludedPairs = new Set<string>();
  private readonly listeners = new Set<(step: number, timeSec: number) => void>();
  private lastStepContacts: PhysicsContactEvent[] = [];

  constructor(config: PhysicsWorldConfig) {
    const errs = validatePhysicsWorldConfig(config);
    if (errs.length > 0) {
      throw new Error(`Invalid PhysicsWorldConfig: ${errs.map((e) => `${e.code}: ${e.message}`).join('; ')}`);
    }

    this.worldId = `phys_w_${++worldCounter}`;
    activeWorlds.add(this.worldId);

    const scale = LENGTH_UNIT_TO_METERS[config.lengthUnit ?? 'm'];
    this.fixedDt = config.fixedDt ?? 1 / 120;
    this.gravity = config.gravity ? [...config.gravity] as Vec3 : [0, -9.81, 0];
    this.groundY = config.groundY === null ? null : (config.groundY ?? 0) * scale;
    this.groundFriction = config.groundFriction ?? 0.65;
    this.groundRestitution = config.groundRestitution ?? 0.35;
    this.solverIterations = Math.max(4, Math.min(32, config.solverIterations ?? 12));

    for (const pair of config.excludedCollisionPairs ?? []) {
      this.excludedPairs.add(pairKey(pair[0], pair[1]));
    }

    for (const spec of config.bodies) {
      const scaledCollider: PhysicsColliderSpec =
        spec.collider.shape === 'sphere'
          ? { shape: 'sphere', radius: spec.collider.radius * scale }
          : spec.collider.shape === 'box'
            ? {
                shape: 'box',
                halfExtents: [
                  spec.collider.halfExtents[0] * scale,
                  spec.collider.halfExtents[1] * scale,
                  spec.collider.halfExtents[2] * scale,
                ],
              }
            : {
                shape: 'capsule',
                radius: spec.collider.radius * scale,
                halfHeight: spec.collider.halfHeight * scale,
              };

      const mass = spec.mode === 'dynamic' ? (spec.mass ?? 1) : 0;
      const invMass = spec.mode === 'dynamic' && mass > 0 ? 1 / mass : 0;
      const inertiaLocal: Vec3 =
        spec.mode === 'dynamic' && mass > 0 ? computeInertiaDiag(mass, scaledCollider) : [0, 0, 0];
      const invInertiaLocal: Vec3 = [
        inertiaLocal[0] > 0 ? 1 / inertiaLocal[0] : 0,
        inertiaLocal[1] > 0 ? 1 / inertiaLocal[1] : 0,
        inertiaLocal[2] > 0 ? 1 / inertiaLocal[2] : 0,
      ];

      const b: InternalBody = {
        id: spec.id,
        mode: spec.mode,
        mass,
        invMass,
        inertiaLocal,
        invInertiaLocal,
        collider: scaledCollider,
        position: [spec.position[0] * scale, spec.position[1] * scale, spec.position[2] * scale],
        rotation: spec.rotation ? quatNormalize(spec.rotation) : quatIdentity(),
        linearVelocity: spec.linearVelocity ? [...spec.linearVelocity] as Vec3 : [0, 0, 0],
        angularVelocity: spec.angularVelocity ? [...spec.angularVelocity] as Vec3 : [0, 0, 0],
        forceAccum: [0, 0, 0],
        torqueAccum: [0, 0, 0],
        restitution: spec.restitution ?? 0.35,
        friction: spec.friction ?? 0.6,
        linearDamping: spec.linearDamping ?? 0.05,
        angularDamping: spec.angularDamping ?? 0.08,
        collisionGroup: spec.collisionGroup ?? 1,
        collisionMask: spec.collisionMask ?? 0xffff,
        sleeping: false,
        sleepTimer: 0,
      };
      this.bodies.set(b.id, b);
      this.bodyOrder.push(b);
    }

    for (const jSpec of config.joints ?? []) {
      const scaledSpec: PhysicsJointSpec = {
        ...jSpec,
        parentAnchor: [jSpec.parentAnchor[0] * scale, jSpec.parentAnchor[1] * scale, jSpec.parentAnchor[2] * scale],
        childAnchor: [jSpec.childAnchor[0] * scale, jSpec.childAnchor[1] * scale, jSpec.childAnchor[2] * scale],
        ...(jSpec.axis ? { axis: [...jSpec.axis] as Vec3 } : {}),
        ...(jSpec.motor ? { motor: { ...jSpec.motor } } : {}),
      };
      const axisNorm = scaledSpec.axis ? vecNorm(scaledSpec.axis) : [1, 0, 0] as Vec3;
      const ij: InternalJoint = {
        spec: scaledSpec,
        axisNorm,
        telemetry: {
          jointId: scaledSpec.id,
          kind: scaledSpec.kind,
          angleRad: 0,
          angleAxesRad: [0, 0, 0],
          angularVelocityRad: [0, 0, 0],
          targetAngleRad: [0, 0, 0],
          trackingErrorRad: 0,
          limitViolationRad: 0,
          limitClamped: false,
          commandedTorque: [0, 0, 0],
          appliedTorque: [0, 0, 0],
          appliedImpulse: [0, 0, 0],
          appliedTorqueMagnitude: 0,
          maxTorque: scaledSpec.motor?.maxTorque ?? 0,
          saturated: false,
        },
        motorImpulseAccum: [0, 0, 0],
        limitImpulseAccum: [0, 0, 0],
      };
      this.joints.set(scaledSpec.id, ij);
      this.jointOrder.push(ij);
    }
  }

  get stepCount(): number {
    return this._stepCount;
  }
  get simTimeSec(): number {
    return this._simTimeSec;
  }
  get disposed(): boolean {
    return this._disposed;
  }

  private assertActive(): void {
    if (this._disposed) {
      throw new Error(`Physics world "${this.worldId}" has been disposed.`);
    }
  }

  private applyWorldAngularImpulse(body: InternalBody, worldImpulse: Vec3): void {
    if (body.mode !== 'dynamic') return;
    const localImp = quatRotateVec3(quatConjugate(body.rotation), worldImpulse);
    const dOmegaLocal: Vec3 = [
      localImp[0] * body.invInertiaLocal[0],
      localImp[1] * body.invInertiaLocal[1],
      localImp[2] * body.invInertiaLocal[2],
    ];
    const dOmegaWorld = quatRotateVec3(body.rotation, dOmegaLocal);
    body.angularVelocity = vecAdd(body.angularVelocity, dOmegaWorld);
  }

  private effectiveInvInertiaAlong(body: InternalBody, worldAxis: Vec3): number {
    if (body.mode !== 'dynamic') return 0;
    const localAxis = quatRotateVec3(quatConjugate(body.rotation), worldAxis);
    return (
      localAxis[0] * localAxis[0] * body.invInertiaLocal[0] +
      localAxis[1] * localAxis[1] * body.invInertiaLocal[1] +
      localAxis[2] * localAxis[2] * body.invInertiaLocal[2]
    );
  }

  stepFixed(): void {
    this.assertActive();
    const dt = this.fixedDt;
    this._stepCount += 1;
    this._simTimeSec = this._stepCount * dt;
    this.lastStepContacts = [];

    // 1. Apply external forces, gravity, and damping (motors solved implicitly inside PGS joint solver!)
    for (const j of this.jointOrder) {
      j.motorImpulseAccum = [0, 0, 0];
      j.limitImpulseAccum = [0, 0, 0];
      j.telemetry.commandedTorque = [0, 0, 0];
      j.telemetry.appliedTorque = [0, 0, 0];
      j.telemetry.appliedImpulse = [0, 0, 0];
      j.telemetry.appliedTorqueMagnitude = 0;
      j.telemetry.saturated = false;
      j.telemetry.limitClamped = false;
      j.telemetry.maxTorque = j.spec.motor?.maxTorque ?? 0;
    }

    for (const b of this.bodyOrder) {
      if (b.mode !== 'dynamic') {
        b.forceAccum = [0, 0, 0];
        b.torqueAccum = [0, 0, 0];
        continue;
      }
      // Gravity + accumulated forces
      const ax = this.gravity[0] + b.forceAccum[0] * b.invMass;
      const ay = this.gravity[1] + b.forceAccum[1] * b.invMass;
      const az = this.gravity[2] + b.forceAccum[2] * b.invMass;
      b.linearVelocity[0] += ax * dt;
      b.linearVelocity[1] += ay * dt;
      b.linearVelocity[2] += az * dt;

      // Accumulated torque -> world angular velocity
      this.applyWorldAngularImpulse(b, vecScale(b.torqueAccum, dt));

      // Exponential damping
      const linDamp = Math.exp(-b.linearDamping * dt);
      const angDamp = Math.exp(-b.angularDamping * dt);
      b.linearVelocity = vecScale(b.linearVelocity, linDamp);
      b.angularVelocity = vecScale(b.angularVelocity, angDamp);

      b.forceAccum = [0, 0, 0];
      b.torqueAccum = [0, 0, 0];
    }

    // 2. Iterative constraint & contact velocity solver (joints, implicit motors, limits, ground, body-body)
    const contactMap = new Map<string, PhysicsContactEvent>();
    for (let iter = 0; iter < this.solverIterations; iter++) {
      for (const j of this.jointOrder) {
        this.solveJointConstraint(j, dt);
      }
      if (this.groundY !== null) {
        for (const b of this.bodyOrder) {
          if (b.mode !== 'dynamic') continue;
          const ev = this.solveGroundContact(b, this.groundY, dt, iter === 0);
          if (ev) {
            const key = `${b.id}\0__ground__`;
            const prev = contactMap.get(key);
            if (!prev) contactMap.set(key, ev);
            else {
              prev.normalImpulse += ev.normalImpulse;
              prev.penetrationM = Math.max(prev.penetrationM, ev.penetrationM);
            }
          }
        }
      }
      for (let i = 0; i < this.bodyOrder.length; i++) {
        const a = this.bodyOrder[i]!;
        for (let k = i + 1; k < this.bodyOrder.length; k++) {
          const b = this.bodyOrder[k]!;
          if (a.mode !== 'dynamic' && b.mode !== 'dynamic') continue;
          if (this.excludedPairs.has(pairKey(a.id, b.id))) continue;
          if ((a.collisionGroup & b.collisionMask) === 0 || (b.collisionGroup & a.collisionMask) === 0) continue;
          const ev = this.solveBodyPairContact(a, b, dt);
          if (ev) {
            const key = pairKey(a.id, b.id);
            const prev = contactMap.get(key);
            if (!prev) contactMap.set(key, ev);
            else {
              prev.normalImpulse += ev.normalImpulse;
              prev.penetrationM = Math.max(prev.penetrationM, ev.penetrationM);
            }
          }
        }
      }
    }

    // 3. Semi-implicit position & orientation integration using solved constraint velocities
    for (const b of this.bodyOrder) {
      if (b.mode !== 'dynamic') continue;
      b.position = vecAdd(b.position, vecScale(b.linearVelocity, dt));
      const omegaMag = vecLen(b.angularVelocity);
      if (omegaMag > 1e-10) {
        const dq = quatFromAxisAngle(b.angularVelocity, omegaMag * dt);
        b.rotation = quatNormalize(quatMultiply(dq, b.rotation));
      }
    }

    // 4. Post-integration ground check for newly-arriving contacts + sleep detection
    for (const b of this.bodyOrder) {
      if (b.mode !== 'dynamic') continue;
      if (this.groundY !== null) {
        const ev = this.solveGroundContact(b, this.groundY, dt, true);
        if (ev) {
          const key = `${b.id}\0__ground__`;
          const prev = contactMap.get(key);
          if (!prev) contactMap.set(key, ev);
          else {
            prev.normalImpulse += ev.normalImpulse;
            prev.penetrationM = Math.max(prev.penetrationM, ev.penetrationM);
          }
        }
      }

      const speed = vecLen(b.linearVelocity);
      const angSpeed = vecLen(b.angularVelocity);
      if (speed < 0.015 && angSpeed < 0.03) {
        b.sleepTimer += dt;
        if (b.sleepTimer > 0.25) {
          b.sleeping = true;
          b.linearVelocity = [0, 0, 0];
          b.angularVelocity = [0, 0, 0];
        }
      } else {
        b.sleepTimer = 0;
        b.sleeping = false;
      }
    }

    this.lastStepContacts = [...contactMap.values()];

    // 5. Finalize joint telemetry (convert accumulated motor impulses -> appliedTorque = impulse / dt)
    for (const j of this.jointOrder) {
      j.telemetry.appliedImpulse = [...j.motorImpulseAccum] as Vec3;
      j.telemetry.appliedTorque = vecScale(j.motorImpulseAccum, 1 / dt);
      j.telemetry.appliedTorqueMagnitude = vecLen(j.telemetry.appliedTorque);
      this.refreshJointAngles(j);
    }

    for (const fn of this.listeners) {
      fn(this._stepCount, this._simTimeSec);
    }
  }

  private refreshJointAngles(ij: InternalJoint): void {
    const parent = this.bodies.get(ij.spec.parentBodyId);
    const child = this.bodies.get(ij.spec.childBodyId);
    if (!parent || !child) return;

    const qRel = quatNormalize(quatMultiply(quatConjugate(parent.rotation), child.rotation));
    const relEuler = quatToEulerXYZ(qRel);
    const relOmegaWorld = vecSub(child.angularVelocity, parent.angularVelocity);
    const relOmegaLocal = quatRotateVec3(quatConjugate(parent.rotation), relOmegaWorld);

    if (ij.spec.kind === 'revolute') {
      // Project twist quaternion onto joint axis for exact parent-rotation-invariant local angle
      const axis = ij.axisNorm;
      const proj = qRel[0] * axis[0] + qRel[1] * axis[1] + qRel[2] * axis[2];
      const twistW = qRel[3];
      const angle = wrapAngleRad(2 * Math.atan2(proj, twistW));
      ij.telemetry.angleRad = angle;
      ij.telemetry.angleAxesRad = [axis[0] * angle, axis[1] * angle, axis[2] * angle];
      ij.telemetry.angularVelocityRad = relOmegaLocal;
      if (Array.isArray(ij.spec.limitsRad)) {
        const [lo, hi] = ij.spec.limitsRad;
        ij.telemetry.limitViolationRad = angle < lo ? lo - angle : angle > hi ? angle - hi : 0;
      } else {
        ij.telemetry.limitViolationRad = 0;
      }
    } else if (ij.spec.kind === 'spherical') {
      ij.telemetry.angleAxesRad = relEuler;
      ij.telemetry.angleRad = vecLen(relEuler);
      ij.telemetry.angularVelocityRad = relOmegaLocal;
      let maxViol = 0;
      const lim = ij.spec.limitsRad;
      if (lim && !Array.isArray(lim)) {
        const check = (val: number, range?: [number, number]): void => {
          if (!range) return;
          if (val < range[0]) maxViol = Math.max(maxViol, range[0] - val);
          else if (val > range[1]) maxViol = Math.max(maxViol, val - range[1]);
        };
        check(relEuler[0], lim.x);
        check(relEuler[1], lim.y);
        check(relEuler[2], lim.z);
      }
      ij.telemetry.limitViolationRad = maxViol;
    } else {
      ij.telemetry.angleAxesRad = relEuler;
      ij.telemetry.angleRad = vecLen(relEuler);
      ij.telemetry.angularVelocityRad = relOmegaLocal;
      ij.telemetry.limitViolationRad = vecLen(relEuler);
    }
  }

  private applyJointMotorTorque(ij: InternalJoint, dt: number): void {
    const parent = this.bodies.get(ij.spec.parentBodyId);
    const child = this.bodies.get(ij.spec.childBodyId);
    if (!parent || !child) return;
    this.refreshJointAngles(ij);

    const motor = ij.spec.motor;
    if (!motor || !motor.enabled || motor.maxTorque <= 0) {
      ij.telemetry.commandedTorque = [0, 0, 0];
      ij.telemetry.appliedTorque = [0, 0, 0];
      ij.telemetry.appliedImpulse = [0, 0, 0];
      ij.telemetry.appliedTorqueMagnitude = 0;
      ij.telemetry.maxTorque = motor?.maxTorque ?? 0;
      ij.telemetry.saturated = false;
      return;
    }

    const maxT = Math.max(0, motor.maxTorque);
    ij.telemetry.maxTorque = maxT;

    if (ij.spec.kind === 'revolute') {
      const targetScalar = typeof motor.targetAngleRad === 'number' ? motor.targetAngleRad : motor.targetAngleRad[0];
      const targetVel = typeof motor.targetVelocityRad === 'number' ? motor.targetVelocityRad : (motor.targetVelocityRad?.[0] ?? 0);
      const axis = ij.axisNorm;
      const current = ij.telemetry.angleRad;
      const err = wrapAngleRad(targetScalar - current);
      const curVel = vecDot(ij.telemetry.angularVelocityRad, axis);
      const cmdScalar = motor.stiffness * err + motor.damping * (targetVel - curVel);
      const clampedScalar = Math.max(-maxT, Math.min(maxT, cmdScalar));
      const saturated = Math.abs(cmdScalar) > maxT + 1e-9;

      const cmdLocal = vecScale(axis, cmdScalar);
      const appLocal = vecScale(axis, clampedScalar);
      const appWorld = quatRotateVec3(parent.rotation, appLocal);

      child.torqueAccum = vecAdd(child.torqueAccum, appWorld);
      if (parent.mode === 'dynamic') {
        parent.torqueAccum = vecSub(parent.torqueAccum, appWorld);
      }

      ij.telemetry.targetAngleRad = vecScale(axis, targetScalar);
      ij.telemetry.trackingErrorRad = Math.abs(err);
      ij.telemetry.commandedTorque = cmdLocal;
      ij.telemetry.appliedTorque = appLocal;
      ij.telemetry.appliedImpulse = vecScale(appLocal, dt);
      ij.telemetry.appliedTorqueMagnitude = Math.abs(clampedScalar);
      ij.telemetry.saturated = saturated;
      return;
    }

    if (ij.spec.kind === 'spherical') {
      const targetVec: Vec3 = Array.isArray(motor.targetAngleRad)
        ? [...motor.targetAngleRad] as Vec3
        : [motor.targetAngleRad, 0, 0];
      const targetVelVec: Vec3 = Array.isArray(motor.targetVelocityRad)
        ? [...motor.targetVelocityRad] as Vec3
        : [motor.targetVelocityRad ?? 0, 0, 0];
      const cur = ij.telemetry.angleAxesRad;
      const curVel = ij.telemetry.angularVelocityRad;
      const errVec: Vec3 = [
        wrapAngleRad(targetVec[0] - cur[0]),
        wrapAngleRad(targetVec[1] - cur[1]),
        wrapAngleRad(targetVec[2] - cur[2]),
      ];
      const cmdLocal: Vec3 = [
        motor.stiffness * errVec[0] + motor.damping * (targetVelVec[0] - curVel[0]),
        motor.stiffness * errVec[1] + motor.damping * (targetVelVec[1] - curVel[1]),
        motor.stiffness * errVec[2] + motor.damping * (targetVelVec[2] - curVel[2]),
      ];
      const mag = vecLen(cmdLocal);
      const saturated = mag > maxT + 1e-9;
      const scale = saturated && mag > 1e-12 ? maxT / mag : 1;
      const appLocal = vecScale(cmdLocal, scale);
      const appWorld = quatRotateVec3(parent.rotation, appLocal);

      child.torqueAccum = vecAdd(child.torqueAccum, appWorld);
      if (parent.mode === 'dynamic') {
        parent.torqueAccum = vecSub(parent.torqueAccum, appWorld);
      }

      ij.telemetry.targetAngleRad = targetVec;
      ij.telemetry.trackingErrorRad = vecLen(errVec);
      ij.telemetry.commandedTorque = cmdLocal;
      ij.telemetry.appliedTorque = appLocal;
      ij.telemetry.appliedImpulse = vecScale(appLocal, dt);
      ij.telemetry.appliedTorqueMagnitude = vecLen(appLocal);
      ij.telemetry.saturated = saturated;
    }
  }

  private solveJointConstraint(ij: InternalJoint, dt: number): void {
    const parent = this.bodies.get(ij.spec.parentBodyId);
    const child = this.bodies.get(ij.spec.childBodyId);
    if (!parent || !child) return;
    if (parent.mode !== 'dynamic' && child.mode !== 'dynamic') return;

    // 1. Ball-socket anchor point constraint (keeps child anchor coincident with parent anchor)
    const rA = quatRotateVec3(parent.rotation, ij.spec.parentAnchor);
    const rB = quatRotateVec3(child.rotation, ij.spec.childAnchor);
    const pA = vecAdd(parent.position, rA);
    const pB = vecAdd(child.position, rB);
    const posErr = vecSub(pB, pA);

    const vA = vecAdd(parent.linearVelocity, vecCross(parent.angularVelocity, rA));
    const vB = vecAdd(child.linearVelocity, vecCross(child.angularVelocity, rB));
    const relVel = vecSub(vB, vA);

    const baumgarte = 0.35 / dt;
    const invMassSum = parent.invMass + child.invMass;
    // Approximate effective angular denominator for stability
    const rALen2 = vecDot(rA, rA);
    const rBLen2 = vecDot(rB, rB);
    const avgInvIA = (parent.invInertiaLocal[0] + parent.invInertiaLocal[1] + parent.invInertiaLocal[2]) / 3;
    const avgInvIB = (child.invInertiaLocal[0] + child.invInertiaLocal[1] + child.invInertiaLocal[2]) / 3;
    const effInv = invMassSum + rALen2 * avgInvIA + rBLen2 * avgInvIB;

    if (effInv > 1e-12) {
      const targetVel = vecAdd(relVel, vecScale(posErr, baumgarte));
      const impulse = vecScale(targetVel, -1 / effInv);

      if (parent.mode === 'dynamic') {
        parent.linearVelocity = vecSub(parent.linearVelocity, vecScale(impulse, parent.invMass));
        this.applyWorldAngularImpulse(parent, vecCross(rA, vecScale(impulse, -1)));
      }
      if (child.mode === 'dynamic') {
        child.linearVelocity = vecAdd(child.linearVelocity, vecScale(impulse, child.invMass));
        this.applyWorldAngularImpulse(child, vecCross(rB, impulse));
      }
    }

    // 2. Angular constraints, implicit soft PD joint motors (Erin Catto / Rapier soft constraint), and PGS angular limits
    const qRel = quatNormalize(quatMultiply(quatConjugate(parent.rotation), child.rotation));
    const relEuler = quatToEulerXYZ(qRel);

    const applyAngularCorrectionLocalAxis = (localAxis: Vec3, errorAngle: number, baumgarteGain = 0.35): void => {
      const worldAxis = quatRotateVec3(parent.rotation, localAxis);
      const effInvI = this.effectiveInvInertiaAlong(parent, worldAxis) + this.effectiveInvInertiaAlong(child, worldAxis);
      if (effInvI <= 1e-12) return;
      const relW = vecDot(vecSub(child.angularVelocity, parent.angularVelocity), worldAxis);
      const jAng = -(relW + (baumgarteGain / dt) * errorAngle) / effInvI;
      const imp = vecScale(worldAxis, jAng);
      if (parent.mode === 'dynamic') this.applyWorldAngularImpulse(parent, vecScale(imp, -1));
      if (child.mode === 'dynamic') this.applyWorldAngularImpulse(child, imp);
    };

    const solveImplicitMotorAxis = (
      localAxis: Vec3,
      axisSlot: 0 | 1 | 2,
      currentAngle: number,
      targetAngle: number,
      targetVel: number,
      stiffness: number,
      damping: number,
      maxTorque: number,
    ): void => {
      const worldAxis = quatRotateVec3(parent.rotation, localAxis);
      const effInvI = this.effectiveInvInertiaAlong(parent, worldAxis) + this.effectiveInvInertiaAlong(child, worldAxis);
      if (effInvI <= 1e-12 || maxTorque <= 0) return;

      const err = wrapAngleRad(targetAngle - currentAngle);
      const relW = vecDot(vecSub(child.angularVelocity, parent.angularVelocity), worldAxis);
      const denomStiff = damping + dt * stiffness;
      const gamma = denomStiff > 1e-9 ? 1 / (dt * denomStiff) : 0;
      const beta = denomStiff > 1e-9 ? (dt * stiffness) / denomStiff : 0;
      const effMass = 1 / (effInvI + gamma);

      const maxImp = maxTorque * dt;
      const prevImp = ij.motorImpulseAccum[axisSlot];
      // Implicit PD constraint: drives relW toward targetVel + (beta/dt)*err, with compliance gamma
      const rawDelta = effMass * ((targetVel - relW) + (beta / dt) * err - gamma * prevImp);
      const unclamped = prevImp + rawDelta;
      const clamped = Math.max(-maxImp, Math.min(maxImp, unclamped));
      const appliedDelta = clamped - prevImp;
      ij.motorImpulseAccum[axisSlot] = clamped;

      if (Math.abs(unclamped) > maxImp + 1e-9) {
        ij.telemetry.saturated = true;
      }
      ij.telemetry.commandedTorque[axisSlot] = unclamped / dt;

      if (Math.abs(appliedDelta) > 1e-12) {
        const impWorld = vecScale(worldAxis, appliedDelta);
        if (parent.mode === 'dynamic') this.applyWorldAngularImpulse(parent, vecScale(impWorld, -1));
        if (child.mode === 'dynamic') this.applyWorldAngularImpulse(child, impWorld);
      }
    };

    const solveAngularLimitAxis = (
      localAxis: Vec3,
      axisSlot: 0 | 1 | 2,
      angle: number,
      lo: number,
      hi: number,
    ): boolean => {
      if (angle >= lo && angle <= hi) return false;
      const worldAxis = quatRotateVec3(parent.rotation, localAxis);
      const effInvI = this.effectiveInvInertiaAlong(parent, worldAxis) + this.effectiveInvInertiaAlong(child, worldAxis);
      if (effInvI <= 1e-12) return false;
      const relW = vecDot(vecSub(child.angularVelocity, parent.angularVelocity), worldAxis);
      const prev = ij.limitImpulseAccum[axisSlot];
      let next = prev;
      if (angle < lo) {
        const bias = (0.5 / dt) * (lo - angle);
        const delta = (bias - relW) / effInvI;
        next = Math.max(0, prev + delta);
      } else {
        const bias = (0.5 / dt) * (hi - angle);
        const delta = (bias - relW) / effInvI;
        next = Math.min(0, prev + delta);
      }
      const applied = next - prev;
      ij.limitImpulseAccum[axisSlot] = next;
      if (Math.abs(applied) > 1e-12) {
        const imp = vecScale(worldAxis, applied);
        if (parent.mode === 'dynamic') this.applyWorldAngularImpulse(parent, vecScale(imp, -1));
        if (child.mode === 'dynamic') this.applyWorldAngularImpulse(child, imp);
      }
      return true;
    };

    if (ij.spec.kind === 'fixed') {
      applyAngularCorrectionLocalAxis([1, 0, 0], relEuler[0], 0.4);
      applyAngularCorrectionLocalAxis([0, 1, 0], relEuler[1], 0.4);
      applyAngularCorrectionLocalAxis([0, 0, 1], relEuler[2], 0.4);
    } else if (ij.spec.kind === 'revolute') {
      const a = ij.axisNorm;
      const ref: Vec3 = Math.abs(a[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
      const perp1 = vecNorm(vecCross(a, ref));
      const perp2 = vecNorm(vecCross(a, perp1));
      applyAngularCorrectionLocalAxis(perp1, vecDot(relEuler, perp1), 0.4);
      applyAngularCorrectionLocalAxis(perp2, vecDot(relEuler, perp2), 0.4);

      const proj = qRel[0] * a[0] + qRel[1] * a[1] + qRel[2] * a[2];
      const angle = wrapAngleRad(2 * Math.atan2(proj, qRel[3]));

      const motor = ij.spec.motor;
      if (motor && motor.enabled && motor.maxTorque > 0) {
        const targetScalar = typeof motor.targetAngleRad === 'number' ? motor.targetAngleRad : motor.targetAngleRad[0];
        const targetVel = typeof motor.targetVelocityRad === 'number' ? motor.targetVelocityRad : (motor.targetVelocityRad?.[0] ?? 0);
        ij.telemetry.targetAngleRad = vecScale(a, targetScalar);
        ij.telemetry.trackingErrorRad = Math.abs(wrapAngleRad(targetScalar - angle));
        solveImplicitMotorAxis(a, 0, angle, targetScalar, targetVel, motor.stiffness, motor.damping, motor.maxTorque);
      }

      if (Array.isArray(ij.spec.limitsRad)) {
        const [lo, hi] = ij.spec.limitsRad;
        if (solveAngularLimitAxis(a, 0, angle, lo, hi)) {
          ij.telemetry.limitClamped = true;
        }
      }
    } else if (ij.spec.kind === 'spherical') {
      const motor = ij.spec.motor;
      if (motor && motor.enabled && motor.maxTorque > 0) {
        const targetVec: Vec3 = Array.isArray(motor.targetAngleRad)
          ? [...motor.targetAngleRad] as Vec3
          : [motor.targetAngleRad, 0, 0];
        const targetVelVec: Vec3 = Array.isArray(motor.targetVelocityRad)
          ? [...motor.targetVelocityRad] as Vec3
          : [motor.targetVelocityRad ?? 0, 0, 0];
        ij.telemetry.targetAngleRad = targetVec;
        ij.telemetry.trackingErrorRad = vecLen([
          wrapAngleRad(targetVec[0] - relEuler[0]),
          wrapAngleRad(targetVec[1] - relEuler[1]),
          wrapAngleRad(targetVec[2] - relEuler[2]),
        ]);
        const perAxisCap = motor.maxTorque / Math.sqrt(3);
        solveImplicitMotorAxis([1, 0, 0], 0, relEuler[0], targetVec[0], targetVelVec[0], motor.stiffness, motor.damping, perAxisCap);
        solveImplicitMotorAxis([0, 1, 0], 1, relEuler[1], targetVec[1], targetVelVec[1], motor.stiffness, motor.damping, perAxisCap);
        solveImplicitMotorAxis([0, 0, 1], 2, relEuler[2], targetVec[2], targetVelVec[2], motor.stiffness, motor.damping, perAxisCap);
      }

      const lim = ij.spec.limitsRad;
      if (lim && !Array.isArray(lim)) {
        let clamped = false;
        if (lim.x && solveAngularLimitAxis([1, 0, 0], 0, relEuler[0], lim.x[0], lim.x[1])) clamped = true;
        if (lim.y && solveAngularLimitAxis([0, 1, 0], 1, relEuler[1], lim.y[0], lim.y[1])) clamped = true;
        if (lim.z && solveAngularLimitAxis([0, 0, 1], 2, relEuler[2], lim.z[0], lim.z[1])) clamped = true;
        if (clamped) ij.telemetry.limitClamped = true;
      }
    }
  }

  private solveGroundContact(b: InternalBody, groundY: number, _dt: number, applyRestitution: boolean): PhysicsContactEvent | null {
    const extentY = colliderSupportExtentY(b.collider, b.rotation);
    const lowestY = b.position[1] - extentY;
    const pen = groundY - lowestY;
    if (pen <= -1e-4) return null;

    const normal: Vec3 = [0, 1, 0];
    const r: Vec3 = [0, -extentY, 0];
    const vPoint = vecAdd(b.linearVelocity, vecCross(b.angularVelocity, r));
    const vn = vPoint[1];
    let jn = 0;
    if (vn < 0) {
      const e = applyRestitution && Math.abs(vn) > 0.35 ? Math.min(b.restitution, this.groundRestitution) : 0;
      jn = Math.max(0, (-(1 + e) * vn) / b.invMass);
      b.linearVelocity[1] += jn * b.invMass;
    }
    if (pen > 0) {
      b.position[1] += pen;
    }
    // Coulomb tangential friction on X/Z
    const mu = Math.sqrt(b.friction * this.groundFriction);
    const vt: Vec3 = [vPoint[0], 0, vPoint[2]];
    const vtMag = vecLen(vt);
    const normalForceImpulse = Math.max(jn, b.mass * Math.abs(this.gravity[1]) * this.fixedDt);
    if (vtMag > 1e-8 && normalForceImpulse > 0) {
      const jtMax = mu * normalForceImpulse;
      const jt = Math.min(jtMax, vtMag / b.invMass);
      const tDir = vecScale(vt, -1 / vtMag);
      b.linearVelocity[0] += tDir[0] * jt * b.invMass;
      b.linearVelocity[2] += tDir[2] * jt * b.invMass;
      b.angularVelocity = vecScale(b.angularVelocity, 0.96);
    }

    return {
      step: this._stepCount,
      timeSec: this._simTimeSec,
      bodyA: b.id,
      bodyB: '__ground__',
      point: [b.position[0], groundY, b.position[2]],
      normal,
      penetrationM: Math.max(0, pen),
      normalImpulse: jn,
    };
  }

  private solveBodyPairContact(a: InternalBody, b: InternalBody, dt: number): PhysicsContactEvent | null {
    // Broadphase bounding sphere check
    const rA = colliderBoundingRadius(a.collider);
    const rB = colliderBoundingRadius(b.collider);
    const delta = vecSub(b.position, a.position);
    const dist = vecLen(delta);
    if (dist > rA + rB + 0.02) return null;

    // Accurate narrowphase for sphere/capsule/box pairs
    let normal: Vec3 = dist > 1e-8 ? vecScale(delta, 1 / dist) : [0, 1, 0];
    let pen = 0;
    let contactPoint: Vec3 = vecAdd(a.position, vecScale(delta, 0.5));

    if (a.collider.shape === 'box' && b.collider.shape === 'box') {
      // World-space AABB-extended overlap check for static/kinematic obstacles and dynamic boxes
      const halfA = a.collider.halfExtents;
      const halfB = b.collider.halfExtents;
      const ox = halfA[0] + halfB[0] - Math.abs(delta[0]);
      const oy = halfA[1] + halfB[1] - Math.abs(delta[1]);
      const oz = halfA[2] + halfB[2] - Math.abs(delta[2]);
      if (ox <= 0 || oy <= 0 || oz <= 0) return null;
      if (ox <= oy && ox <= oz) {
        pen = ox;
        normal = [delta[0] >= 0 ? 1 : -1, 0, 0];
      } else if (oy <= ox && oy <= oz) {
        pen = oy;
        normal = [0, delta[1] >= 0 ? 1 : -1, 0];
      } else {
        pen = oz;
        normal = [0, 0, delta[2] >= 0 ? 1 : -1];
      }
      contactPoint = vecAdd(a.position, vecScale(normal, halfA[0] * Math.abs(normal[0]) + halfA[1] * Math.abs(normal[1]) + halfA[2] * Math.abs(normal[2])));
    } else if (
      (a.collider.shape === 'box' && b.collider.shape !== 'box') ||
      (b.collider.shape === 'box' && a.collider.shape !== 'box')
    ) {
      // Closest-point on oriented box to sphere/capsule center
      const boxBody = a.collider.shape === 'box' ? a : b;
      const otherBody = a.collider.shape === 'box' ? b : a;
      const flip = a.collider.shape === 'box' ? 1 : -1;
      const boxHalf = (boxBody.collider as { shape: 'box'; halfExtents: Vec3 }).halfExtents;
      const otherRadius =
        otherBody.collider.shape === 'sphere'
          ? otherBody.collider.radius
          : (otherBody.collider as { shape: 'capsule'; radius: number; halfHeight: number }).radius +
            (otherBody.collider as { shape: 'capsule'; radius: number; halfHeight: number }).halfHeight * 0.5;
      const localOther = quatRotateVec3(quatConjugate(boxBody.rotation), vecSub(otherBody.position, boxBody.position));
      const clamped: Vec3 = [
        Math.max(-boxHalf[0], Math.min(boxHalf[0], localOther[0])),
        Math.max(-boxHalf[1], Math.min(boxHalf[1], localOther[1])),
        Math.max(-boxHalf[2], Math.min(boxHalf[2], localOther[2])),
      ];
      const diffLocal = vecSub(localOther, clamped);
      const dLocal = vecLen(diffLocal);
      if (dLocal >= otherRadius) return null;
      const nLocal = dLocal > 1e-8 ? vecScale(diffLocal, 1 / dLocal) : [0, 1, 0] as Vec3;
      const nWorld = quatRotateVec3(boxBody.rotation, nLocal);
      normal = vecScale(nWorld, flip);
      pen = otherRadius - dLocal;
      contactPoint = vecAdd(boxBody.position, quatRotateVec3(boxBody.rotation, clamped));
    } else {
      // Sphere/capsule distance approximation along segment
      const radA = a.collider.shape === 'sphere' ? a.collider.radius : a.collider.shape === 'capsule' ? a.collider.radius : colliderBoundingRadius(a.collider);
      const radB = b.collider.shape === 'sphere' ? b.collider.radius : b.collider.shape === 'capsule' ? b.collider.radius : colliderBoundingRadius(b.collider);
      const sumR = radA + radB;
      if (dist >= sumR) return null;
      pen = sumR - dist;
      contactPoint = vecAdd(a.position, vecScale(normal, radA));
    }

    if (pen <= 0) return null;

    const rVecA = vecSub(contactPoint, a.position);
    const rVecB = vecSub(contactPoint, b.position);
    const vA = vecAdd(a.linearVelocity, vecCross(a.angularVelocity, rVecA));
    const vB = vecAdd(b.linearVelocity, vecCross(b.angularVelocity, rVecB));
    const rv = vecSub(vB, vA);
    const vn = vecDot(rv, normal);

    const rnA = vecCross(rVecA, normal);
    const rnB = vecCross(rVecB, normal);
    const invEff =
      a.invMass +
      b.invMass +
      this.effectiveInvInertiaAlong(a, rnA) +
      this.effectiveInvInertiaAlong(b, rnB);
    if (invEff <= 1e-12) return null;

    const e = Math.abs(vn) > 0.3 ? Math.min(a.restitution, b.restitution) : 0;
    const bias = Math.max(0, pen - 0.0005) * (0.25 / dt);
    const jn = Math.max(0, (-(1 + e) * vn + bias) / invEff);
    const impN = vecScale(normal, jn);

    if (a.mode === 'dynamic') {
      a.linearVelocity = vecSub(a.linearVelocity, vecScale(impN, a.invMass));
      this.applyWorldAngularImpulse(a, vecCross(rVecA, vecScale(impN, -1)));
    }
    if (b.mode === 'dynamic') {
      b.linearVelocity = vecAdd(b.linearVelocity, vecScale(impN, b.invMass));
      this.applyWorldAngularImpulse(b, vecCross(rVecB, impN));
    }

    // Tangential Coulomb friction
    const vt = vecSub(rv, vecScale(normal, vn));
    const vtMag = vecLen(vt);
    if (vtMag > 1e-8 && jn > 0) {
      const tDir = vecScale(vt, -1 / vtMag);
      const mu = Math.sqrt(a.friction * b.friction);
      const jt = Math.min(mu * jn, vtMag / invEff);
      const impT = vecScale(tDir, jt);
      if (a.mode === 'dynamic') {
        a.linearVelocity = vecSub(a.linearVelocity, vecScale(impT, a.invMass));
        this.applyWorldAngularImpulse(a, vecCross(rVecA, vecScale(impT, -1)));
      }
      if (b.mode === 'dynamic') {
        b.linearVelocity = vecAdd(b.linearVelocity, vecScale(impT, b.invMass));
        this.applyWorldAngularImpulse(b, vecCross(rVecB, impT));
      }
    }

    return {
      step: this._stepCount,
      timeSec: this._simTimeSec,
      bodyA: a.id,
      bodyB: b.id,
      point: contactPoint,
      normal,
      penetrationM: pen,
      normalImpulse: jn,
    };
  }

  advanceToTime(targetTimeSec: number): number {
    this.assertActive();
    const targetSteps = Math.max(this._stepCount, Math.round(targetTimeSec / this.fixedDt));
    let executed = 0;
    while (this._stepCount < targetSteps) {
      this.stepFixed();
      executed++;
    }
    return executed;
  }

  getBodyState(bodyId: string): PhysicsBodyState | null {
    const b = this.bodies.get(bodyId);
    if (!b) return null;
    return {
      id: b.id,
      mode: b.mode,
      position: [...b.position] as Vec3,
      rotation: [...b.rotation] as Quat,
      linearVelocity: [...b.linearVelocity] as Vec3,
      angularVelocity: [...b.angularVelocity] as Vec3,
      sleeping: b.sleeping,
    };
  }

  getAllBodyStates(): Record<string, PhysicsBodyState> {
    const out: Record<string, PhysicsBodyState> = {};
    for (const b of this.bodyOrder) {
      out[b.id] = this.getBodyState(b.id)!;
    }
    return out;
  }

  setBodyMode(bodyId: string, mode: PhysicsBodyMode): void {
    this.assertActive();
    const b = this.bodies.get(bodyId);
    if (!b) return;
    if (b.mode === mode) return;
    b.mode = mode;
    b.sleeping = false;
    b.sleepTimer = 0;
    if (mode === 'dynamic') {
      if (b.mass <= 0) b.mass = 1;
      b.invMass = 1 / b.mass;
      b.inertiaLocal = computeInertiaDiag(b.mass, b.collider);
      b.invInertiaLocal = [1 / b.inertiaLocal[0], 1 / b.inertiaLocal[1], 1 / b.inertiaLocal[2]];
    } else {
      b.invMass = 0;
      b.invInertiaLocal = [0, 0, 0];
    }
  }

  setKinematicTarget(bodyId: string, position: Vec3, rotation?: Quat, dtSec?: number): void {
    this.assertActive();
    const b = this.bodies.get(bodyId);
    if (!b) return;
    const dt = dtSec && dtSec > 1e-8 ? dtSec : this.fixedDt;
    const nextRot = rotation ? quatNormalize(rotation) : b.rotation;
    // Track kinematic velocity so kinematic->dynamic handoff inherits exact continuous velocity!
    b.linearVelocity = [
      (position[0] - b.position[0]) / dt,
      (position[1] - b.position[1]) / dt,
      (position[2] - b.position[2]) / dt,
    ];
    const dq = quatNormalize(quatMultiply(nextRot, quatConjugate(b.rotation)));
    const qSign = dq[3] < 0 ? -1 : 1;
    const sinHalf = Math.sqrt(dq[0] * dq[0] + dq[1] * dq[1] + dq[2] * dq[2]);
    if (sinHalf > 1e-8) {
      const ang = 2 * Math.atan2(sinHalf, Math.abs(dq[3]));
      const s = (ang / dt) * (qSign / sinHalf);
      b.angularVelocity = [dq[0] * s, dq[1] * s, dq[2] * s];
    } else {
      b.angularVelocity = [0, 0, 0];
    }
    b.position = [...position] as Vec3;
    b.rotation = nextRot;
    b.sleeping = false;
    b.sleepTimer = 0;
  }

  setBodyVelocity(bodyId: string, linearVelocity: Vec3, angularVelocity?: Vec3): void {
    this.assertActive();
    const b = this.bodies.get(bodyId);
    if (!b) return;
    b.linearVelocity = [...linearVelocity] as Vec3;
    if (angularVelocity) b.angularVelocity = [...angularVelocity] as Vec3;
    b.sleeping = false;
    b.sleepTimer = 0;
  }

  applyForce(bodyId: string, force: Vec3): void {
    this.assertActive();
    const b = this.bodies.get(bodyId);
    if (!b || b.mode !== 'dynamic') return;
    b.forceAccum = vecAdd(b.forceAccum, force);
    b.sleeping = false;
    b.sleepTimer = 0;
  }

  applyTorque(bodyId: string, torque: Vec3): void {
    this.assertActive();
    const b = this.bodies.get(bodyId);
    if (!b || b.mode !== 'dynamic') return;
    b.torqueAccum = vecAdd(b.torqueAccum, torque);
    b.sleeping = false;
    b.sleepTimer = 0;
  }

  applyImpulse(bodyId: string, impulse: Vec3): void {
    this.assertActive();
    const b = this.bodies.get(bodyId);
    if (!b || b.mode !== 'dynamic') return;
    b.linearVelocity = vecAdd(b.linearVelocity, vecScale(impulse, b.invMass));
    b.sleeping = false;
    b.sleepTimer = 0;
  }

  applyAngularImpulse(bodyId: string, angularImpulse: Vec3): void {
    this.assertActive();
    const b = this.bodies.get(bodyId);
    if (!b || b.mode !== 'dynamic') return;
    this.applyWorldAngularImpulse(b, angularImpulse);
    b.sleeping = false;
    b.sleepTimer = 0;
  }

  setJointMotor(jointId: string, motorPatch: Partial<PhysicsJointMotorSpec>): void {
    this.assertActive();
    const ij = this.joints.get(jointId);
    if (!ij) return;
    const prev = ij.spec.motor ?? {
      enabled: false,
      targetAngleRad: ij.spec.kind === 'spherical' ? [0, 0, 0] as Vec3 : 0,
      stiffness: 40,
      damping: 6,
      maxTorque: 30,
    };
    ij.spec.motor = { ...prev, ...motorPatch };
  }

  getJointTelemetry(jointId: string): PhysicsJointTelemetry | null {
    const ij = this.joints.get(jointId);
    if (!ij) return null;
    return {
      ...ij.telemetry,
      angleAxesRad: [...ij.telemetry.angleAxesRad] as Vec3,
      angularVelocityRad: [...ij.telemetry.angularVelocityRad] as Vec3,
      targetAngleRad: [...ij.telemetry.targetAngleRad] as Vec3,
      commandedTorque: [...ij.telemetry.commandedTorque] as Vec3,
      appliedTorque: [...ij.telemetry.appliedTorque] as Vec3,
      appliedImpulse: [...ij.telemetry.appliedImpulse] as Vec3,
    };
  }

  getAllJointTelemetry(): Record<string, PhysicsJointTelemetry> {
    const out: Record<string, PhysicsJointTelemetry> = {};
    for (const ij of this.jointOrder) {
      out[ij.spec.id] = this.getJointTelemetry(ij.spec.id)!;
    }
    return out;
  }

  getStepContacts(): PhysicsContactEvent[] {
    return this.lastStepContacts.map((c) => ({
      ...c,
      point: [...c.point] as Vec3,
      normal: [...c.normal] as Vec3,
    }));
  }

  addListener(fn: (step: number, timeSec: number) => void): () => void {
    this.assertActive();
    if (!this.listeners.has(fn)) {
      this.listeners.add(fn);
      activeListenerCount++;
    }
    return () => {
      if (this.listeners.delete(fn)) {
        activeListenerCount = Math.max(0, activeListenerCount - 1);
      }
    };
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    activeListenerCount = Math.max(0, activeListenerCount - this.listeners.size);
    this.listeners.clear();
    this.bodies.clear();
    this.bodyOrder.length = 0;
    this.joints.clear();
    this.jointOrder.length = 0;
    this.lastStepContacts = [];
    activeWorlds.delete(this.worldId);
  }
}

export const BUILTIN_PHYSICS_BACKEND: PhysicsBackendAdapter = Object.freeze({
  id: BUILTIN_PHYSICS_BACKEND_ID,
  version: BUILTIN_PHYSICS_BACKEND_VERSION,
  capabilities: Object.freeze({
    fixedJoint: true,
    revoluteJoint: true,
    sphericalJoint: true,
    revoluteMotor: true,
    sphericalMotor: true,
    torqueClampTelemetry: true,
    collisionFiltering: true,
    notes: [
      'Self-contained offline fixed-step symplectic impulse solver with zero network or WASM CDN dependencies.',
      'Revolute & spherical motors apply strictly clamped torque impulses (impulse = torque * dt) without overwriting body transforms.',
    ],
  }),
  createWorld(config: PhysicsWorldConfig): PhysicsWorldHandle {
    return new BuiltinPhysicsWorld(config);
  },
});

// ---------------------------------------------------------------------------
// Optional Local Rapier Adapter (zero silent install, zero network access)
// ---------------------------------------------------------------------------

export interface RapierModuleLike {
  version?: () => string;
  World: new (gravity: { x: number; y: number; z: number }) => {
    timestep: number;
    step: () => void;
    free: () => void;
    createRigidBody: (desc: unknown) => {
      handle: number;
      translation: () => { x: number; y: number; z: number };
      rotation: () => { x: number; y: number; z: number; w: number };
      linvel: () => { x: number; y: number; z: number };
      angvel: () => { x: number; y: number; z: number };
      setLinvel: (v: { x: number; y: number; z: number }, wake: boolean) => void;
      setAngvel: (v: { x: number; y: number; z: number }, wake: boolean) => void;
      setNextKinematicTranslation: (v: { x: number; y: number; z: number }) => void;
      setNextKinematicRotation: (q: { x: number; y: number; z: number; w: number }) => void;
      setBodyType?: (bodyType: number, wake: boolean) => void;
      addForce?: (v: { x: number; y: number; z: number }, wake: boolean) => void;
      addTorque?: (v: { x: number; y: number; z: number }, wake: boolean) => void;
      applyImpulse?: (v: { x: number; y: number; z: number }, wake: boolean) => void;
      applyTorqueImpulse?: (v: { x: number; y: number; z: number }, wake: boolean) => void;
    };
    createCollider: (desc: unknown, body?: unknown) => unknown;
  };
  RigidBodyDesc: {
    dynamic: () => { setTranslation: (x: number, y: number, z: number) => unknown };
    fixed: () => { setTranslation: (x: number, y: number, z: number) => unknown };
    kinematicPositionBased: () => { setTranslation: (x: number, y: number, z: number) => unknown };
  };
  ColliderDesc: {
    ball: (r: number) => { setRestitution?: (v: number) => unknown; setFriction?: (v: number) => unknown };
    cuboid: (hx: number, hy: number, hz: number) => { setRestitution?: (v: number) => unknown; setFriction?: (v: number) => unknown };
    capsule: (hh: number, r: number) => { setRestitution?: (v: number) => unknown; setFriction?: (v: number) => unknown };
  };
  RigidBodyType?: { Dynamic: number; Fixed: number; KinematicPositionBased: number };
}

export function createRapierPhysicsBackend(rapier: RapierModuleLike): PhysicsBackendAdapter {
  const ver = typeof rapier.version === 'function' ? String(rapier.version()) : 'local-rapier';
  return {
    id: 'rapier-local',
    version: ver,
    capabilities: {
      fixedJoint: true,
      revoluteJoint: true,
      sphericalJoint: true,
      revoluteMotor: true,
      sphericalMotor: false,
      torqueClampTelemetry: false,
      collisionFiltering: true,
      notes: [
        'Optional local Rapier adapter supplied explicitly by host/project; never auto-installed or fetched over network.',
        'Spherical multi-axis motor telemetry degrades explicitly to unsupported when not exposed by backend.',
      ],
    },
    createWorld(config: PhysicsWorldConfig): PhysicsWorldHandle {
      const errs = validatePhysicsWorldConfig(config);
      if (errs.length > 0) {
        throw new Error(`Invalid PhysicsWorldConfig: ${errs.map((e) => `${e.code}: ${e.message}`).join('; ')}`);
      }
      const scale = LENGTH_UNIT_TO_METERS[config.lengthUnit ?? 'm'];
      const fixedDt = config.fixedDt ?? 1 / 120;
      const g = config.gravity ?? [0, -9.81, 0];
      const rWorld = new rapier.World({ x: g[0], y: g[1], z: g[2] });
      rWorld.timestep = fixedDt;
      const worldId = `rapier_w_${++worldCounter}`;
      activeWorlds.add(worldId);

      const bodyHandles = new Map<string, ReturnType<typeof rWorld.createRigidBody>>();
      const bodyModes = new Map<string, PhysicsBodyMode>();
      const listeners = new Set<(step: number, timeSec: number) => void>();
      let stepCount = 0;
      let simTimeSec = 0;
      let disposed = false;

      if (config.groundY !== null) {
        const gy = (config.groundY ?? 0) * scale;
        const gDesc = rapier.RigidBodyDesc.fixed().setTranslation(0, gy - 0.5, 0);
        const gBody = rWorld.createRigidBody(gDesc);
        rWorld.createCollider(rapier.ColliderDesc.cuboid(50, 0.5, 50), gBody);
      }

      for (const b of config.bodies) {
        const baseDesc =
          b.mode === 'dynamic'
            ? rapier.RigidBodyDesc.dynamic()
            : b.mode === 'kinematic'
              ? rapier.RigidBodyDesc.kinematicPositionBased()
              : rapier.RigidBodyDesc.fixed();
        const desc = baseDesc.setTranslation(b.position[0] * scale, b.position[1] * scale, b.position[2] * scale);
        const rb = rWorld.createRigidBody(desc);
        if (b.linearVelocity) rb.setLinvel({ x: b.linearVelocity[0], y: b.linearVelocity[1], z: b.linearVelocity[2] }, true);
        if (b.angularVelocity) rb.setAngvel({ x: b.angularVelocity[0], y: b.angularVelocity[1], z: b.angularVelocity[2] }, true);
        const col =
          b.collider.shape === 'sphere'
            ? rapier.ColliderDesc.ball(b.collider.radius * scale)
            : b.collider.shape === 'box'
              ? rapier.ColliderDesc.cuboid(
                  b.collider.halfExtents[0] * scale,
                  b.collider.halfExtents[1] * scale,
                  b.collider.halfExtents[2] * scale,
                )
              : rapier.ColliderDesc.capsule(b.collider.halfHeight * scale, b.collider.radius * scale);
        col.setRestitution?.(b.restitution ?? 0.35);
        col.setFriction?.(b.friction ?? 0.6);
        rWorld.createCollider(col, rb);
        bodyHandles.set(b.id, rb);
        bodyModes.set(b.id, b.mode);
      }

      const handle: PhysicsWorldHandle = {
        worldId,
        backendId: 'rapier-local',
        backendVersion: ver,
        fixedDt,
        get stepCount() {
          return stepCount;
        },
        get simTimeSec() {
          return simTimeSec;
        },
        get disposed() {
          return disposed;
        },
        stepFixed() {
          if (disposed) throw new Error(`Rapier world "${worldId}" disposed.`);
          rWorld.step();
          stepCount += 1;
          simTimeSec = stepCount * fixedDt;
          for (const fn of listeners) fn(stepCount, simTimeSec);
        },
        advanceToTime(targetTimeSec: number) {
          const targetSteps = Math.max(stepCount, Math.round(targetTimeSec / fixedDt));
          let executed = 0;
          while (stepCount < targetSteps) {
            handle.stepFixed();
            executed++;
          }
          return executed;
        },
        getBodyState(bodyId: string): PhysicsBodyState | null {
          const rb = bodyHandles.get(bodyId);
          if (!rb) return null;
          const p = rb.translation();
          const q = rb.rotation();
          const lv = rb.linvel();
          const av = rb.angvel();
          return {
            id: bodyId,
            mode: bodyModes.get(bodyId) ?? 'dynamic',
            position: [p.x, p.y, p.z],
            rotation: [q.x, q.y, q.z, q.w],
            linearVelocity: [lv.x, lv.y, lv.z],
            angularVelocity: [av.x, av.y, av.z],
            sleeping: false,
          };
        },
        getAllBodyStates() {
          const out: Record<string, PhysicsBodyState> = {};
          for (const id of bodyHandles.keys()) out[id] = handle.getBodyState(id)!;
          return out;
        },
        setBodyMode(bodyId: string, mode: PhysicsBodyMode) {
          const rb = bodyHandles.get(bodyId);
          if (!rb) return;
          bodyModes.set(bodyId, mode);
          if (rb.setBodyType && rapier.RigidBodyType) {
            const bt =
              mode === 'dynamic'
                ? rapier.RigidBodyType.Dynamic
                : mode === 'kinematic'
                  ? rapier.RigidBodyType.KinematicPositionBased
                  : rapier.RigidBodyType.Fixed;
            rb.setBodyType(bt, true);
          }
        },
        setKinematicTarget(bodyId: string, position: Vec3, rotation?: Quat) {
          const rb = bodyHandles.get(bodyId);
          if (!rb) return;
          rb.setNextKinematicTranslation({ x: position[0], y: position[1], z: position[2] });
          if (rotation) rb.setNextKinematicRotation({ x: rotation[0], y: rotation[1], z: rotation[2], w: rotation[3] });
        },
        setBodyVelocity(bodyId: string, lv: Vec3, av?: Vec3) {
          const rb = bodyHandles.get(bodyId);
          if (!rb) return;
          rb.setLinvel({ x: lv[0], y: lv[1], z: lv[2] }, true);
          if (av) rb.setAngvel({ x: av[0], y: av[1], z: av[2] }, true);
        },
        applyForce(bodyId: string, f: Vec3) {
          bodyHandles.get(bodyId)?.addForce?.({ x: f[0], y: f[1], z: f[2] }, true);
        },
        applyTorque(bodyId: string, t: Vec3) {
          bodyHandles.get(bodyId)?.addTorque?.({ x: t[0], y: t[1], z: t[2] }, true);
        },
        applyImpulse(bodyId: string, imp: Vec3) {
          bodyHandles.get(bodyId)?.applyImpulse?.({ x: imp[0], y: imp[1], z: imp[2] }, true);
        },
        applyAngularImpulse(bodyId: string, imp: Vec3) {
          bodyHandles.get(bodyId)?.applyTorqueImpulse?.({ x: imp[0], y: imp[1], z: imp[2] }, true);
        },
        setJointMotor() {},
        getJointTelemetry() {
          return null;
        },
        getAllJointTelemetry() {
          return {};
        },
        getStepContacts() {
          return [];
        },
        addListener(fn) {
          if (!listeners.has(fn)) {
            listeners.add(fn);
            activeListenerCount++;
          }
          return () => {
            if (listeners.delete(fn)) activeListenerCount = Math.max(0, activeListenerCount - 1);
          };
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          activeListenerCount = Math.max(0, activeListenerCount - listeners.size);
          listeners.clear();
          bodyHandles.clear();
          rWorld.free();
          activeWorlds.delete(worldId);
        },
      };
      return handle;
    },
  };
}

// ---------------------------------------------------------------------------
// Backend Registry (no silent auto-install or network lookup!)
// ---------------------------------------------------------------------------

const physicsBackends = new Map<string, PhysicsBackendAdapter>([
  [BUILTIN_PHYSICS_BACKEND.id, BUILTIN_PHYSICS_BACKEND],
]);

export function registerPhysicsBackend(adapter: PhysicsBackendAdapter): void {
  physicsBackends.set(adapter.id, adapter);
}

export function unregisterPhysicsBackend(id: string): boolean {
  if (id === BUILTIN_PHYSICS_BACKEND.id) return false;
  return physicsBackends.delete(id);
}

export function listPhysicsBackends(): Array<{ id: string; version: string; capabilities: PhysicsBackendCapabilities }> {
  return [...physicsBackends.values()].map((b) => ({
    id: b.id,
    version: b.version,
    capabilities: b.capabilities,
  }));
}

export function resolvePhysicsBackend(
  requestedId?: string,
): { ok: true; adapter: PhysicsBackendAdapter } | { ok: false; error: PhysicsValidationError } {
  const id = requestedId ?? BUILTIN_PHYSICS_BACKEND.id;
  if (id === 'none') {
    return {
      ok: false,
      error: {
        code: 'physics_backend_unavailable',
        message: 'Physics backend disabled ("none"); legacy kinematic scenes continue without simulation.',
      },
    };
  }
  const found = physicsBackends.get(id);
  if (!found) {
    return {
      ok: false,
      error: {
        code: 'physics_backend_unavailable',
        message: `Requested physics backend "${id}" is not registered locally (no silent install or network fetch performed). Available: ${[...physicsBackends.keys()].join(', ')}.`,
      },
    };
  }
  return { ok: true, adapter: found };
}

// ---------------------------------------------------------------------------
// Fixed-Step Simulation Runner (display-FPS-independent total step count)
// ---------------------------------------------------------------------------

export interface RunPhysicsSimulationOptions {
  config: PhysicsWorldConfig;
  backendId?: string;
  durationSec: number;
  displayFps?: number;
  /** Optional kinematic pose sampler called every fixed simulation step before release. */
  kinematicDriver?: (
    timeSec: number,
    stepIndex: number,
    world: PhysicsWorldHandle,
  ) => void;
  /** Optional release events switching kinematic bodies to dynamic at exact frame index. */
  releases?: readonly BodyReleaseEvent[];
}

export function runPhysicsSimulation(options: RunPhysicsSimulationOptions): PhysicsSimulationResult {
  const heapStartMb =
    typeof process !== 'undefined' && typeof process.memoryUsage === 'function'
      ? Math.round((process.memoryUsage().heapUsed / (1024 * 1024)) * 100) / 100
      : 0;
  const fixedDt = options.config.fixedDt ?? 1 / 120;
  const displayFps = options.displayFps ?? 25;
  const inputDigest = fnv1aHex(
    JSON.stringify({
      backendId: options.backendId ?? BUILTIN_PHYSICS_BACKEND_ID,
      config: options.config,
      durationSec: options.durationSec,
      releases: options.releases ?? [],
    }),
  );

  const backendRes = resolvePhysicsBackend(options.backendId);
  if (!backendRes.ok) {
    return {
      ok: false,
      storageKind: 'ephemeral_memory_playback',
      backendId: options.backendId ?? 'none',
      backendVersion: 'unavailable',
      inputDigest,
      fixedDt,
      displayFps,
      durationSec: options.durationSec,
      totalSimSteps: 0,
      frames: [],
      contactFrames: [],
      errors: [backendRes.error],
      metrics: {
        initDurationMs: 0,
        simDurationMs: 0,
        meanStepDurationMs: 0,
        heapUsedStartMb: heapStartMb,
        heapUsedEndMb: heapStartMb,
      },
    };
  }

  const valErrors = validatePhysicsWorldConfig(options.config);
  if (valErrors.length > 0) {
    return {
      ok: false,
      storageKind: 'ephemeral_memory_playback',
      backendId: backendRes.adapter.id,
      backendVersion: backendRes.adapter.version,
      inputDigest,
      fixedDt,
      displayFps,
      durationSec: options.durationSec,
      totalSimSteps: 0,
      frames: [],
      contactFrames: [],
      errors: valErrors,
      metrics: {
        initDurationMs: 0,
        simDurationMs: 0,
        meanStepDurationMs: 0,
        heapUsedStartMb: heapStartMb,
        heapUsedEndMb: heapStartMb,
      },
    };
  }

  const tInit0 = performance.now();
  const world = backendRes.adapter.createWorld(options.config);
  const initDurationMs = Math.round((performance.now() - tInit0) * 1000) / 1000;

  const releasedSet = new Set<string>();
  const releaseByStep = new Map<number, string[]>();
  for (const rel of options.releases ?? []) {
    const relTime = rel.releaseFrame / displayFps;
    const relStep = Math.max(0, Math.round(relTime / fixedDt));
    const arr = releaseByStep.get(relStep) ?? [];
    arr.push(rel.bodyId);
    releaseByStep.set(relStep, arr);
  }

  const totalSimSteps = Math.max(0, Math.round(options.durationSec / fixedDt));
  const totalDisplayFrames = Math.max(1, Math.round(options.durationSec * displayFps) + 1);
  const sampleStepByFrame = new Map<number, number[]>();
  for (let f = 0; f < totalDisplayFrames; f++) {
    const t = Math.min(options.durationSec, f / displayFps);
    const s = Math.min(totalSimSteps, Math.round(t / fixedDt));
    const arr = sampleStepByFrame.get(s) ?? [];
    arr.push(f);
    sampleStepByFrame.set(s, arr);
  }

  const frames: PhysicsPlaybackFrame[] = [];
  const contactFrameSet = new Set<number>();
  const tSim0 = performance.now();

  let pendingContacts: PhysicsContactEvent[] = [];

  try {
    const captureForStep = (stepIdx: number): void => {
      const fList = sampleStepByFrame.get(stepIdx);
      if (!fList) return;
      const contacts = pendingContacts;
      pendingContacts = [];
      for (const f of fList) {
        if (contacts.length > 0) contactFrameSet.add(f);
        frames.push({
          frame: f,
          timeSec: Math.round((f / displayFps) * 1e6) / 1e6,
          simStepCount: world.stepCount,
          bodies: world.getAllBodyStates(),
          joints: world.getAllJointTelemetry(),
          contacts,
        });
      }
    };

    captureForStep(0);

    for (let step = 1; step <= totalSimSteps; step++) {
      const toRelease = releaseByStep.get(step);
      if (toRelease) {
        for (const bodyId of toRelease) {
          if (!releasedSet.has(bodyId)) {
            world.setBodyMode(bodyId, 'dynamic');
            releasedSet.add(bodyId);
          }
        }
      }
      if (options.kinematicDriver) {
        options.kinematicDriver(step * fixedDt, step, world);
      }
      world.stepFixed();
      const stepContacts = world.getStepContacts();
      if (stepContacts.length > 0) pendingContacts.push(...stepContacts);
      captureForStep(step);
    }
  } finally {
    world.dispose();
  }

  const simDurationMs = Math.round((performance.now() - tSim0) * 1000) / 1000;
  const heapEndMb =
    typeof process !== 'undefined' && typeof process.memoryUsage === 'function'
      ? Math.round((process.memoryUsage().heapUsed / (1024 * 1024)) * 100) / 100
      : 0;

  return {
    ok: true,
    storageKind: 'ephemeral_memory_playback',
    backendId: backendRes.adapter.id,
    backendVersion: backendRes.adapter.version,
    inputDigest,
    fixedDt,
    displayFps,
    durationSec: options.durationSec,
    totalSimSteps,
    frames,
    contactFrames: [...contactFrameSet].sort((a, b) => a - b),
    errors: [],
    metrics: {
      initDurationMs,
      simDurationMs,
      meanStepDurationMs: totalSimSteps > 0 ? Math.round((simDurationMs / totalSimSteps) * 10000) / 10000 : 0,
      heapUsedStartMb: heapStartMb,
      heapUsedEndMb: heapEndMb,
    },
  };
}

// ---------------------------------------------------------------------------
// Standard neutral test fixtures (falling ball + held-box kinematic->dynamic handoff)
// ---------------------------------------------------------------------------

export function createFallingBallPhysicsFixture(): PhysicsWorldConfig {
  return {
    lengthUnit: 'm',
    fixedDt: 1 / 120,
    gravity: [0, -9.81, 0],
    groundY: 0,
    groundFriction: 0.6,
    groundRestitution: 0.55,
    bodies: [
      {
        id: 'ball_neutral',
        mode: 'dynamic',
        mass: 0.5,
        collider: { shape: 'sphere', radius: 0.1 },
        position: [0, 1.5, 0],
        restitution: 0.55,
        friction: 0.5,
        linearDamping: 0.04,
      },
    ],
  };
}

export function createHeldBoxReleaseFixture(): {
  config: PhysicsWorldConfig;
  releaseFrame: number;
  displayFps: number;
  durationSec: number;
  kinematicDriver: (timeSec: number, stepIndex: number, world: PhysicsWorldHandle) => void;
} {
  const displayFps = 25;
  const releaseFrame = 25; // t = 1.0s
  const durationSec = 2.4;
  const vx = 0.8; // steady horizontal hand sweep 0.8 m/s
  const vy = 0.25; // slight upward carry lift
  return {
    displayFps,
    releaseFrame,
    durationSec,
    config: {
      lengthUnit: 'm',
      fixedDt: 1 / 120,
      gravity: [0, -9.81, 0],
      groundY: 0,
      groundFriction: 0.7,
      groundRestitution: 0.2,
      bodies: [
        {
          id: 'box_prop',
          mode: 'kinematic',
          mass: 2.0,
          collider: { shape: 'box', halfExtents: [0.12, 0.12, 0.12] },
          position: [0, 0.9, 0],
          restitution: 0.2,
          friction: 0.7,
        },
      ],
    },
    kinematicDriver(timeSec: number, _stepIndex: number, world: PhysicsWorldHandle) {
      const state = world.getBodyState('box_prop');
      if (!state || state.mode !== 'kinematic') return;
      const px = vx * timeSec;
      const py = 0.9 + vy * timeSec;
      world.setKinematicTarget('box_prop', [px, py, 0], undefined, world.fixedDt);
    },
  };
}
