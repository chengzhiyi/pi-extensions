// Local-angle Joint Motor controller, torque/impulse saturation telemetry,
// single-axis & two-link arm verification harnesses, and backend DOF capability table for @chengzhiyi/pi-3d.
// Purely torque/impulse-driven through PhysicsWorldHandle — NEVER overwrites dynamic body transforms.

import type { Vec3 } from './types.ts';
import {
  BUILTIN_PHYSICS_BACKEND_ID,
  eulerXYZToQuat,
  quatIdentity,
  quatRotateVec3,
  resolvePhysicsBackend,
  type PhysicsBackendCapabilities,
  type PhysicsBodySpec,
  type PhysicsJointSpec,
  type PhysicsJointTelemetry,
  type PhysicsWorldConfig,
  type PhysicsWorldHandle,
  type Quat,
} from './physics-runtime.ts';

export interface JointMotorCommand {
  jointId: string;
  enabled: boolean;
  /** Target local angle in degrees (revolute) or `[x, y, z]` degrees (spherical). */
  targetAngleDeg: number | Vec3;
  stiffness: number;
  damping: number;
  maxTorqueNm: number;
}

export interface JointMotorSamplePoint {
  step: number;
  timeSec: number;
  angleDeg: number;
  targetAngleDeg: number;
  errorDeg: number;
  appliedTorqueNm: number;
  appliedImpulseNms: number;
  maxTorqueNm: number;
  saturated: boolean;
  limitClamped: boolean;
}

export interface JointMotorStepResponseResult {
  ok: boolean;
  backendId: string;
  backendVersion: string;
  fixedDt: number;
  durationSec: number;
  jointId: string;
  finalAngleDeg: number;
  finalErrorDeg: number;
  overshootDeg: number;
  peakTorqueNm: number;
  peakImpulseNms: number;
  maxTorqueLimitNm: number;
  everSaturated: boolean;
  everLimitClamped: boolean;
  hasNonFinite: boolean;
  samples: JointMotorSamplePoint[];
  degradedAxes: string[];
}

export interface JointMotorCapabilityRow {
  backendId: string;
  backendVersion: string;
  jointKind: 'fixed' | 'revolute' | 'spherical';
  supported: boolean;
  motorSupported: boolean;
  torqueClampTelemetry: boolean;
  degradationPolicy: string;
}

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

export function getJointMotorCapabilityTable(backendId = BUILTIN_PHYSICS_BACKEND_ID): JointMotorCapabilityRow[] {
  const res = resolvePhysicsBackend(backendId);
  if (!res.ok) {
    return [
      {
        backendId,
        backendVersion: 'unavailable',
        jointKind: 'revolute',
        supported: false,
        motorSupported: false,
        torqueClampTelemetry: false,
        degradationPolicy: 'Backend unavailable; explicit error returned without silent install.',
      },
    ];
  }
  const caps: PhysicsBackendCapabilities = res.adapter.capabilities;
  return [
    {
      backendId: res.adapter.id,
      backendVersion: res.adapter.version,
      jointKind: 'fixed',
      supported: caps.fixedJoint,
      motorSupported: false,
      torqueClampTelemetry: false,
      degradationPolicy: 'Fixed joint has 0 rotational DOF; motor commands ignored with explicit note.',
    },
    {
      backendId: res.adapter.id,
      backendVersion: res.adapter.version,
      jointKind: 'revolute',
      supported: caps.revoluteJoint,
      motorSupported: caps.revoluteMotor,
      torqueClampTelemetry: caps.torqueClampTelemetry,
      degradationPolicy: caps.revoluteMotor
        ? '1-DOF local hinge motor with torque clamping (impulse = torque * dt).'
        : 'Degrade to passive hinge when backend lacks revolute motor.',
    },
    {
      backendId: res.adapter.id,
      backendVersion: res.adapter.version,
      jointKind: 'spherical',
      supported: caps.sphericalJoint,
      motorSupported: caps.sphericalMotor,
      torqueClampTelemetry: caps.torqueClampTelemetry,
      degradationPolicy: caps.sphericalMotor
        ? '3-DOF local spherical PD motor with norm-clamped torque.'
        : 'Unsupported spherical motor axes explicitly degrade to passive limited ball-socket.',
    },
  ];
}

export function applyJointMotorCommand(
  world: PhysicsWorldHandle,
  cmd: JointMotorCommand,
): { applied: boolean; degradedAxes: string[] } {
  const backendRes = resolvePhysicsBackend(world.backendId);
  const caps = backendRes.ok ? backendRes.adapter.capabilities : null;
  const tel = world.getJointTelemetry(cmd.jointId);
  const degradedAxes: string[] = [];

  if (!tel) {
    degradedAxes.push(`missing_joint:${cmd.jointId}`);
    return { applied: false, degradedAxes };
  }

  if (tel.kind === 'fixed') {
    degradedAxes.push(`fixed_joint_no_dof:${cmd.jointId}`);
    return { applied: false, degradedAxes };
  }

  if (tel.kind === 'spherical' && caps && !caps.sphericalMotor) {
    degradedAxes.push(`unsupported_spherical_motor:${cmd.jointId}`);
    return { applied: false, degradedAxes };
  }

  const targetRad: number | Vec3 = Array.isArray(cmd.targetAngleDeg)
    ? [cmd.targetAngleDeg[0] * DEG2RAD, cmd.targetAngleDeg[1] * DEG2RAD, cmd.targetAngleDeg[2] * DEG2RAD]
    : cmd.targetAngleDeg * DEG2RAD;

  world.setJointMotor(cmd.jointId, {
    enabled: cmd.enabled,
    targetAngleRad: targetRad,
    stiffness: cmd.stiffness,
    damping: cmd.damping,
    maxTorque: cmd.maxTorqueNm,
  });

  return { applied: true, degradedAxes };
}

// ---------------------------------------------------------------------------
// Single-axis elbow step response, obstacle block & recovery, gravity swing
// ---------------------------------------------------------------------------

export interface SingleAxisElbowTestOptions {
  backendId?: string;
  fixedDt?: number;
  durationSec?: number;
  /** Parent upper-arm orientation Euler XYZ in degrees to test parent-rotation invariance. */
  parentRotationDeg?: Vec3;
  targetAngleDeg?: number;
  motorEnabled?: boolean;
  stiffness?: number;
  damping?: number;
  maxTorqueNm?: number;
  limitsDeg?: [number, number];
  /** Optional blocking obstacle placed along the forearm swing arc. */
  obstacle?: {
    position: Vec3;
    halfExtents: Vec3;
    /** Optional time (seconds) when obstacle is moved clear so arm can recover. */
    removeAtSec?: number;
  };
  gravity?: Vec3;
}

export function runSingleAxisElbowMotorTest(
  options: SingleAxisElbowTestOptions = {},
): JointMotorStepResponseResult {
  const backendId = options.backendId ?? BUILTIN_PHYSICS_BACKEND_ID;
  const fixedDt = options.fixedDt ?? 1 / 120;
  const durationSec = options.durationSec ?? 1.2;
  const targetAngleDeg = options.targetAngleDeg ?? 45;
  const motorEnabled = options.motorEnabled ?? true;
  const stiffness = options.stiffness ?? 18;
  const damping = options.damping ?? 2.8;
  const maxTorqueNm = options.maxTorqueNm ?? 15;
  const limitsDeg = options.limitsDeg ?? [-10, 125];
  const parentEulerRad: Vec3 = options.parentRotationDeg
    ? [
        options.parentRotationDeg[0] * DEG2RAD,
        options.parentRotationDeg[1] * DEG2RAD,
        options.parentRotationDeg[2] * DEG2RAD,
      ]
    : [0, 0, 0];
  const parentRot: Quat = eulerXYZToQuat(parentEulerRad);

  const upperLen = 0.30;
  const forearmLen = 0.28;
  const shoulderPos: Vec3 = [0, 1.4, 0];
  const upperCenter = [
    shoulderPos[0] + quatRotateVec3(parentRot, [0, -upperLen * 0.5, 0])[0],
    shoulderPos[1] + quatRotateVec3(parentRot, [0, -upperLen * 0.5, 0])[1],
    shoulderPos[2] + quatRotateVec3(parentRot, [0, -upperLen * 0.5, 0])[2],
  ] as Vec3;
  const elbowWorld = [
    shoulderPos[0] + quatRotateVec3(parentRot, [0, -upperLen, 0])[0],
    shoulderPos[1] + quatRotateVec3(parentRot, [0, -upperLen, 0])[1],
    shoulderPos[2] + quatRotateVec3(parentRot, [0, -upperLen, 0])[2],
  ] as Vec3;
  const forearmCenter = [
    elbowWorld[0] + quatRotateVec3(parentRot, [0, -forearmLen * 0.5, 0])[0],
    elbowWorld[1] + quatRotateVec3(parentRot, [0, -forearmLen * 0.5, 0])[1],
    elbowWorld[2] + quatRotateVec3(parentRot, [0, -forearmLen * 0.5, 0])[2],
  ] as Vec3;

  const bodies: PhysicsBodySpec[] = [
    {
      id: 'upper_arm',
      mode: 'static',
      collider: { shape: 'capsule', radius: 0.035, halfHeight: upperLen * 0.45 },
      position: upperCenter,
      rotation: parentRot,
    },
    {
      id: 'forearm',
      mode: 'dynamic',
      mass: 1.2,
      collider: { shape: 'capsule', radius: 0.03, halfHeight: forearmLen * 0.45 },
      position: forearmCenter,
      rotation: parentRot,
      linearDamping: 0.02,
      angularDamping: 0.05,
    },
  ];

  if (options.obstacle) {
    bodies.push({
      id: 'obstacle_block',
      mode: 'kinematic',
      collider: { shape: 'box', halfExtents: options.obstacle.halfExtents },
      position: options.obstacle.position,
      rotation: quatIdentity(),
    });
  }

  const joints: PhysicsJointSpec[] = [
    {
      id: 'elbow_hinge',
      kind: 'revolute',
      parentBodyId: 'upper_arm',
      childBodyId: 'forearm',
      parentAnchor: [0, -upperLen * 0.5, 0],
      childAnchor: [0, forearmLen * 0.5, 0],
      axis: [1, 0, 0],
      limitsRad: [limitsDeg[0] * DEG2RAD, limitsDeg[1] * DEG2RAD],
    },
  ];

  const cfg: PhysicsWorldConfig = {
    lengthUnit: 'm',
    fixedDt,
    gravity: options.gravity ?? [0, -9.81, 0],
    groundY: 0,
    solverIterations: 16,
    bodies,
    joints,
    excludedCollisionPairs: [['upper_arm', 'forearm']],
  };

  const backendRes = resolvePhysicsBackend(backendId);
  if (!backendRes.ok) {
    return {
      ok: false,
      backendId,
      backendVersion: 'unavailable',
      fixedDt,
      durationSec,
      jointId: 'elbow_hinge',
      finalAngleDeg: 0,
      finalErrorDeg: Math.abs(targetAngleDeg),
      overshootDeg: 0,
      peakTorqueNm: 0,
      peakImpulseNms: 0,
      maxTorqueLimitNm: maxTorqueNm,
      everSaturated: false,
      everLimitClamped: false,
      hasNonFinite: false,
      samples: [],
      degradedAxes: [backendRes.error.code],
    };
  }

  const world = backendRes.adapter.createWorld(cfg);
  const { degradedAxes } = applyJointMotorCommand(world, {
    jointId: 'elbow_hinge',
    enabled: motorEnabled,
    targetAngleDeg,
    stiffness,
    damping,
    maxTorqueNm,
  });

  const totalSteps = Math.max(1, Math.round(durationSec / fixedDt));
  const samples: JointMotorSamplePoint[] = [];
  let overshootDeg = 0;
  let peakTorqueNm = 0;
  let peakImpulseNms = 0;
  let everSaturated = false;
  let everLimitClamped = false;
  let hasNonFinite = false;
  let obstacleCleared = false;

  try {
    for (let s = 1; s <= totalSteps; s++) {
      const t = s * fixedDt;
      if (
        options.obstacle?.removeAtSec !== undefined &&
        !obstacleCleared &&
        t >= options.obstacle.removeAtSec
      ) {
        world.setKinematicTarget('obstacle_block', [5, 5, 5], undefined, fixedDt);
        obstacleCleared = true;
      }

      world.stepFixed();
      const tel: PhysicsJointTelemetry | null = world.getJointTelemetry('elbow_hinge');
      if (!tel) continue;

      const angleDeg = tel.angleRad * RAD2DEG;
      const errDeg = Math.abs(targetAngleDeg - angleDeg);
      const torqueNm = tel.appliedTorqueMagnitude;
      const impNms = Math.hypot(tel.appliedImpulse[0], tel.appliedImpulse[1], tel.appliedImpulse[2]);

      if (
        !Number.isFinite(angleDeg) ||
        !Number.isFinite(torqueNm) ||
        !Number.isFinite(impNms)
      ) {
        hasNonFinite = true;
      }

      if (targetAngleDeg > 0 && angleDeg > targetAngleDeg) {
        overshootDeg = Math.max(overshootDeg, angleDeg - targetAngleDeg);
      } else if (targetAngleDeg < 0 && angleDeg < targetAngleDeg) {
        overshootDeg = Math.max(overshootDeg, targetAngleDeg - angleDeg);
      }
      peakTorqueNm = Math.max(peakTorqueNm, torqueNm);
      peakImpulseNms = Math.max(peakImpulseNms, impNms);
      if (tel.saturated) everSaturated = true;
      if (tel.limitClamped) everLimitClamped = true;

      samples.push({
        step: s,
        timeSec: Math.round(t * 1e6) / 1e6,
        angleDeg: Math.round(angleDeg * 1e4) / 1e4,
        targetAngleDeg,
        errorDeg: Math.round(errDeg * 1e4) / 1e4,
        appliedTorqueNm: Math.round(torqueNm * 1e4) / 1e4,
        appliedImpulseNms: Math.round(impNms * 1e6) / 1e6,
        maxTorqueNm,
        saturated: tel.saturated,
        limitClamped: tel.limitClamped,
      });
    }

    const last = samples[samples.length - 1];
    return {
      ok: !hasNonFinite,
      backendId: backendRes.adapter.id,
      backendVersion: backendRes.adapter.version,
      fixedDt,
      durationSec,
      jointId: 'elbow_hinge',
      finalAngleDeg: last?.angleDeg ?? 0,
      finalErrorDeg: last?.errorDeg ?? Math.abs(targetAngleDeg),
      overshootDeg: Math.round(overshootDeg * 1e4) / 1e4,
      peakTorqueNm: Math.round(peakTorqueNm * 1e4) / 1e4,
      peakImpulseNms: Math.round(peakImpulseNms * 1e6) / 1e6,
      maxTorqueLimitNm: maxTorqueNm,
      everSaturated,
      everLimitClamped,
      hasNonFinite,
      samples,
      degradedAxes,
    };
  } finally {
    world.dispose();
  }
}

// ---------------------------------------------------------------------------
// Two-link arm chain test (shoulder + elbow simultaneous local motors)
// ---------------------------------------------------------------------------

export interface TwoLinkArmMotorResult {
  ok: boolean;
  fixedDt: number;
  shoulderFinalDeg: number;
  shoulderErrorDeg: number;
  elbowFinalDeg: number;
  elbowErrorDeg: number;
  shoulderPeakTorqueNm: number;
  elbowPeakTorqueNm: number;
  hasNonFinite: boolean;
}

export function runTwoLinkArmMotorChainTest(options: {
  shoulderTargetDeg?: number;
  elbowTargetDeg?: number;
  fixedDt?: number;
  durationSec?: number;
  maxTorqueNm?: number;
} = {}): TwoLinkArmMotorResult {
  const fixedDt = options.fixedDt ?? 1 / 120;
  const durationSec = options.durationSec ?? 1.4;
  const shoulderTargetDeg = options.shoulderTargetDeg ?? 35;
  const elbowTargetDeg = options.elbowTargetDeg ?? 45;
  const maxTorqueNm = options.maxTorqueNm ?? 28;
  const upperLen = 0.28;
  const lowerLen = 0.26;

  const backendRes = resolvePhysicsBackend(BUILTIN_PHYSICS_BACKEND_ID);
  if (!backendRes.ok) {
    return {
      ok: false,
      fixedDt,
      shoulderFinalDeg: 0,
      shoulderErrorDeg: Math.abs(shoulderTargetDeg),
      elbowFinalDeg: 0,
      elbowErrorDeg: Math.abs(elbowTargetDeg),
      shoulderPeakTorqueNm: 0,
      elbowPeakTorqueNm: 0,
      hasNonFinite: false,
    };
  }

  const cfg: PhysicsWorldConfig = {
    lengthUnit: 'm',
    fixedDt,
    gravity: [0, -9.81, 0],
    groundY: 0,
    solverIterations: 18,
    bodies: [
      { id: 'torso', mode: 'static', collider: { shape: 'box', halfExtents: [0.16, 0.22, 0.1] }, position: [0, 1.3, 0] },
      { id: 'upper_arm', mode: 'dynamic', mass: 1.5, collider: { shape: 'capsule', radius: 0.035, halfHeight: upperLen * 0.45 }, position: [0.2, 1.4 - upperLen * 0.5, 0], angularDamping: 0.08 },
      { id: 'forearm', mode: 'dynamic', mass: 1.0, collider: { shape: 'capsule', radius: 0.03, halfHeight: lowerLen * 0.45 }, position: [0.2, 1.4 - upperLen - lowerLen * 0.5, 0], angularDamping: 0.08 },
    ],
    joints: [
      {
        id: 'shoulder_j',
        kind: 'revolute',
        parentBodyId: 'torso',
        childBodyId: 'upper_arm',
        parentAnchor: [0.2, 0.1, 0],
        childAnchor: [0, upperLen * 0.5, 0],
        axis: [1, 0, 0],
        limitsRad: [-0.5, 2.2],
      },
      {
        id: 'elbow_j',
        kind: 'revolute',
        parentBodyId: 'upper_arm',
        childBodyId: 'forearm',
        parentAnchor: [0, -upperLen * 0.5, 0],
        childAnchor: [0, lowerLen * 0.5, 0],
        axis: [1, 0, 0],
        limitsRad: [-0.1, 2.3],
      },
    ],
    excludedCollisionPairs: [
      ['torso', 'upper_arm'],
      ['upper_arm', 'forearm'],
      ['torso', 'forearm'],
    ],
  };

  const world = backendRes.adapter.createWorld(cfg);
  applyJointMotorCommand(world, {
    jointId: 'shoulder_j',
    enabled: true,
    targetAngleDeg: shoulderTargetDeg,
    stiffness: 95,
    damping: 8.5,
    maxTorqueNm,
  });
  applyJointMotorCommand(world, {
    jointId: 'elbow_j',
    enabled: true,
    targetAngleDeg: elbowTargetDeg,
    stiffness: 55,
    damping: 5.0,
    maxTorqueNm,
  });

  const totalSteps = Math.max(1, Math.round(durationSec / fixedDt));
  let sPeak = 0;
  let ePeak = 0;
  let hasNonFinite = false;

  try {
    for (let i = 0; i < totalSteps; i++) {
      world.stepFixed();
      const st = world.getJointTelemetry('shoulder_j')!;
      const et = world.getJointTelemetry('elbow_j')!;
      sPeak = Math.max(sPeak, st.appliedTorqueMagnitude);
      ePeak = Math.max(ePeak, et.appliedTorqueMagnitude);
      if (!Number.isFinite(st.angleRad) || !Number.isFinite(et.angleRad)) hasNonFinite = true;
    }
    const sf = world.getJointTelemetry('shoulder_j')!.angleRad * RAD2DEG;
    const ef = world.getJointTelemetry('elbow_j')!.angleRad * RAD2DEG;
    return {
      ok: !hasNonFinite,
      fixedDt,
      shoulderFinalDeg: Math.round(sf * 1e3) / 1e3,
      shoulderErrorDeg: Math.round(Math.abs(shoulderTargetDeg - sf) * 1e3) / 1e3,
      elbowFinalDeg: Math.round(ef * 1e3) / 1e3,
      elbowErrorDeg: Math.round(Math.abs(elbowTargetDeg - ef) * 1e3) / 1e3,
      shoulderPeakTorqueNm: Math.round(sPeak * 1e4) / 1e4,
      elbowPeakTorqueNm: Math.round(ePeak * 1e4) / 1e4,
      hasNonFinite,
    };
  } finally {
    world.dispose();
  }
}
