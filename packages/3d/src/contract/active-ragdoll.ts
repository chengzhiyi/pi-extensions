// Active ragdoll controller built on PhysicalRigInstance (#49) + Joint Motors (#50) + Motion QA (#38).
// Supports passive, active, and partial per-joint weighted driving with separated root support,
// continuous mode transitions, lateral push response, and honest dual trajectory outputs
// (raw dynamic body states + mapped render poses; never masks instability with animation overwrites).

import type { Vec3 } from './types.ts';
import type { CharacterRigDefinition } from './animation.ts';
import {
  buildPhysicalRigFromRenderRig,
  createPhysicalRigInstance,
  type PhysicalRigSpec,
} from './physical-rig.ts';
import {
  BUILTIN_PHYSICS_BACKEND_ID,
  quatAngleDiffDeg,
  quatToEulerXYZ,
  type PhysicsBodyState,
  type PhysicsContactEvent,
  type PhysicsJointTelemetry,
  type Quat,
} from './physics-runtime.ts';
import { applyJointMotorCommand } from './joint-motors.ts';
import { analyzeMotionQaTrajectory, type MotionQaJointSample, type MotionQaReport, type MotionQaTrajectoryFrame } from './motion-qa.ts';

export type ActiveRagdollMode = 'passive' | 'active' | 'partial';

export interface ActiveRagdollModeSwitch {
  timeSec: number;
  mode: ActiveRagdollMode;
  jointWeights?: Record<string, number>;
}

export interface ActiveRagdollImpulseEvent {
  timeSec: number;
  bodyId?: string;
  impulseNs: Vec3;
}

export interface ActiveRagdollConfig {
  mode: ActiveRagdollMode;
  /** Target local Euler angles in degrees keyed by render jointId or physical jointId (`joint_link_<id>`). */
  targetAnglesDeg: Record<string, number | Vec3>;
  /** Per-joint tracking weight in [0, 1] (used in `partial` mode; defaults to 1 in `active`, 0 in `passive`). */
  jointWeights?: Record<string, number>;
  /** Base joint stiffness (N·m/rad) scaled by weight. */
  baseStiffness?: number;
  /** Base joint damping (N·m·s/rad) scaled by weight. */
  baseDamping?: number;
  /** Maximum joint torque cap (N·m) scaled by weight. */
  baseMaxTorqueNm?: number;
  /** Bounded root support force/torque spring (separated from local joint tracking!). */
  rootSupport?: {
    enabled: boolean;
    stiffnessNPerM: number;
    dampingNsPerM: number;
    maxForceN: number;
    uprightStiffnessNmPerRad: number;
    uprightDampingNmsPerRad: number;
    maxUprightTorqueNm: number;
  };
  /** Thresholds for explicit instability reporting (never masked or teleported!). */
  instabilityThreshold?: {
    maxRootDriftM?: number;
    maxRootTiltDeg?: number;
    minRootY?: number;
  };
  modeSwitches?: readonly ActiveRagdollModeSwitch[];
  impulses?: readonly ActiveRagdollImpulseEvent[];
  fixedDt?: number;
  displayFps?: number;
  durationSec?: number;
  backendId?: string;
}

export interface ActiveRagdollFrameSample {
  frame: number;
  timeSec: number;
  simStepCount: number;
  activeMode: ActiveRagdollMode;
  effectiveWeights: Record<string, number>;
  /** Raw unmasked dynamic body states directly from physics world. */
  rawDynamicBodies: Record<string, PhysicsBodyState>;
  /** Mapped render joint anchors derived strictly from physical bodies (never overwritten). */
  mappedRenderJoints: Record<string, { worldAnchor: Vec3; worldRotation: Quat; worldEulerXYZ: Vec3 }>;
  jointTelemetry: Record<string, PhysicsJointTelemetry>;
  contacts: PhysicsContactEvent[];
  rootPosition: Vec3;
  rootLinearVelocity: Vec3;
  rootDisplacementFromStartM: number;
  rootTiltDeg: number;
  meanJointErrorDeg: number;
  unstable: boolean;
}

export interface ActiveRagdollTransitionLog {
  timeSec: number;
  step: number;
  fromMode: ActiveRagdollMode;
  toMode: ActiveRagdollMode;
  maxPositionJumpM: number;
  maxVelocityJumpMps: number;
}

export interface ActiveRagdollSimulationReport {
  ok: boolean;
  mode: ActiveRagdollMode;
  backendId: string;
  fixedDt: number;
  displayFps: number;
  totalSimSteps: number;
  exportedJointWeights: Record<string, number>;
  trackingAngleRmsDeg: number;
  peakJointErrorDeg: number;
  peakRootDisplacementM: number;
  peakRootTiltDeg: number;
  unstable: boolean;
  instabilityFrame: number | null;
  instabilityReason: string | null;
  recoveryTimeSec: number | null;
  hasNonFinite: boolean;
  maxTransitionPositionJumpM: number;
  transitionLogs: ActiveRagdollTransitionLog[];
  frames: ActiveRagdollFrameSample[];
  motionQa: MotionQaReport;
}

const RAD2DEG = 180 / Math.PI;

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
}

function vecDist(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function clampVec3Mag(v: Vec3, maxMag: number): Vec3 {
  const m = Math.hypot(v[0], v[1], v[2]);
  if (m <= maxMag || m <= 1e-12) return v;
  const s = maxMag / m;
  return [v[0] * s, v[1] * s, v[2] * s];
}

export function resolveEffectiveJointWeights(
  spec: PhysicalRigSpec,
  mode: ActiveRagdollMode,
  overrides?: Record<string, number>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const link of spec.links) {
    if (!link.parentLinkId) continue;
    const jointId = `joint_${link.linkId}`;
    if (mode === 'passive') {
      out[jointId] = 0;
    } else if (mode === 'active') {
      out[jointId] = 1;
    } else {
      const explicit = overrides?.[jointId] ?? overrides?.[link.jointId] ?? overrides?.[link.linkId];
      out[jointId] = explicit !== undefined ? clamp01(explicit) : 1;
    }
  }
  return out;
}

export function runActiveRagdollSimulation(
  renderRig: CharacterRigDefinition,
  config: ActiveRagdollConfig,
  physicalSpec?: PhysicalRigSpec,
): ActiveRagdollSimulationReport {
  const fixedDt = config.fixedDt ?? 1 / 120;
  const displayFps = config.displayFps ?? 25;
  const durationSec = config.durationSec ?? 1.6;
  const backendId = config.backendId ?? BUILTIN_PHYSICS_BACKEND_ID;
  const baseStiffness = config.baseStiffness ?? 55;
  const baseDamping = config.baseDamping ?? 6.5;
  const baseMaxTorque = config.baseMaxTorqueNm ?? 45;

  const spec = physicalSpec ?? buildPhysicalRigFromRenderRig(renderRig);
  const rootLink = spec.links.find((l) => l.parentLinkId === null) ?? spec.links[0]!;
  const created = createPhysicalRigInstance(renderRig, spec, {
    backendId,
    fixedDt,
    groundY: 0,
    rootMode: 'dynamic',
  });

  if (!created.ok) {
    return {
      ok: false,
      mode: config.mode,
      backendId,
      fixedDt,
      displayFps,
      totalSimSteps: 0,
      exportedJointWeights: {},
      trackingAngleRmsDeg: 0,
      peakJointErrorDeg: 0,
      peakRootDisplacementM: 0,
      peakRootTiltDeg: 0,
      unstable: true,
      instabilityFrame: 0,
      instabilityReason: created.backendError ?? created.errors.map((e) => e.message).join('; '),
      recoveryTimeSec: null,
      hasNonFinite: false,
      maxTransitionPositionJumpM: 0,
      transitionLogs: [],
      frames: [],
      motionQa: analyzeMotionQaTrajectory([], { fps: displayFps }),
    };
  }

  const { instance } = created;
  const world = instance.world;
  const initialRootState = world.getBodyState(rootLink.linkId)!;
  const initialRootPos: Vec3 = [...initialRootState.position] as Vec3;
  const initialRootRot: Quat = [...initialRootState.rotation] as Quat;

  let currentMode: ActiveRagdollMode = config.mode;
  let currentWeights = resolveEffectiveJointWeights(spec, currentMode, config.jointWeights);
  const initialExportedWeights = { ...currentWeights };

  const applyAllMotors = (weights: Record<string, number>): void => {
    for (const link of spec.links) {
      if (!link.parentLinkId) continue;
      const jointId = `joint_${link.linkId}`;
      const w = weights[jointId] ?? 0;
      const target =
        config.targetAnglesDeg[jointId] ??
        config.targetAnglesDeg[link.jointId] ??
        (link.jointKind === 'revolute' ? 0 : ([0, 0, 0] as Vec3));
      applyJointMotorCommand(world, {
        jointId,
        enabled: w > 1e-4,
        targetAngleDeg: target,
        stiffness: baseStiffness * w,
        damping: baseDamping * Math.sqrt(Math.max(w, 0.01)),
        maxTorqueNm: baseMaxTorque * w,
      });
    }
  };

  applyAllMotors(currentWeights);

  const switchesSorted = [...(config.modeSwitches ?? [])].sort((a, b) => a.timeSec - b.timeSec);
  const impulsesSorted = [...(config.impulses ?? [])].sort((a, b) => a.timeSec - b.timeSec);
  let nextSwitchIdx = 0;
  let nextImpulseIdx = 0;

  const totalSimSteps = Math.max(1, Math.round(durationSec / fixedDt));
  const totalDisplayFrames = Math.max(1, Math.round(durationSec * displayFps) + 1);
  const frameByStep = new Map<number, number[]>();
  for (let f = 0; f < totalDisplayFrames; f++) {
    const s = Math.min(totalSimSteps, Math.round((f / displayFps) / fixedDt));
    const arr = frameByStep.get(s) ?? [];
    arr.push(f);
    frameByStep.set(s, arr);
  }

  const maxRootDriftM = config.instabilityThreshold?.maxRootDriftM ?? 0.35;
  const maxRootTiltDeg = config.instabilityThreshold?.maxRootTiltDeg ?? 35;
  const minRootY = config.instabilityThreshold?.minRootY ?? Math.max(0.25, initialRootPos[1] * 0.48);

  const frames: ActiveRagdollFrameSample[] = [];
  const transitionLogs: ActiveRagdollTransitionLog[] = [];
  const qaTrajectory: MotionQaTrajectoryFrame[] = [];

  let errSqSum = 0;
  let errCount = 0;
  let peakJointErrorDeg = 0;
  let peakRootDisplacementM = 0;
  let peakRootTiltDeg = 0;
  let unstable = false;
  let instabilityFrame: number | null = null;
  let instabilityReason: string | null = null;
  let hasNonFinite = false;
  let maxTransitionPositionJumpM = 0;
  let pendingContacts: PhysicsContactEvent[] = [];

  const firstImpulseTimeSec = impulsesSorted.length > 0 ? impulsesSorted[0]!.timeSec : null;
  let prePushRootXZ: [number, number] | null = null;
  let peakLateralAfterPush = 0;
  let recoveryTimeSec: number | null = null;

  const sampleFrame = (stepIdx: number): void => {
    const fList = frameByStep.get(stepIdx);
    if (!fList) return;
    const rawDynamicBodies = world.getAllBodyStates();
    const mapped = instance.sampleMappedRenderJoints();
    const jointTelemetry = world.getAllJointTelemetry();
    const contacts = pendingContacts;
    pendingContacts = [];

    const rootState = rawDynamicBodies[rootLink.linkId]!;
    const rootDisp = vecDist(rootState.position, initialRootPos);
    const rootTilt = quatAngleDiffDeg(rootState.rotation, initialRootRot);

    let stepErrSum = 0;
    let stepErrN = 0;
    for (const [jid, tel] of Object.entries(jointTelemetry)) {
      if (tel.kind === 'fixed') continue;
      // Compare actual angle against commanded target even in passive mode!
      const link = spec.links.find((l) => `joint_${l.linkId}` === jid);
      const targetSpec =
        config.targetAnglesDeg[jid] ??
        (link ? config.targetAnglesDeg[link.jointId] : undefined);
      let errDeg = 0;
      if (tel.kind === 'revolute') {
        const tgt = typeof targetSpec === 'number' ? targetSpec : (Array.isArray(targetSpec) ? targetSpec[0] : 0);
        errDeg = Math.abs(tgt - tel.angleRad * RAD2DEG);
      } else {
        const tgtVec: Vec3 = Array.isArray(targetSpec) ? targetSpec : [typeof targetSpec === 'number' ? targetSpec : 0, 0, 0];
        errDeg = Math.hypot(
          tgtVec[0] - tel.angleAxesRad[0] * RAD2DEG,
          tgtVec[1] - tel.angleAxesRad[1] * RAD2DEG,
          tgtVec[2] - tel.angleAxesRad[2] * RAD2DEG,
        );
      }
      if (!Number.isFinite(errDeg)) hasNonFinite = true;
      stepErrSum += errDeg;
      stepErrN++;
      errSqSum += errDeg * errDeg;
      errCount++;
      peakJointErrorDeg = Math.max(peakJointErrorDeg, errDeg);
    }

    const meanJointErrorDeg = stepErrN > 0 ? stepErrSum / stepErrN : 0;
    if (!Number.isFinite(rootDisp) || !Number.isFinite(rootTilt)) hasNonFinite = true;
    peakRootDisplacementM = Math.max(peakRootDisplacementM, rootDisp);
    peakRootTiltDeg = Math.max(peakRootTiltDeg, rootTilt);

    let frameUnstable = false;
    let frameReason: string | null = null;
    if (rootDisp > maxRootDriftM) {
      frameUnstable = true;
      frameReason = `root_drift_exceeded:${rootDisp.toFixed(3)}m>${maxRootDriftM}m`;
    } else if (rootTilt > maxRootTiltDeg) {
      frameUnstable = true;
      frameReason = `root_tilt_exceeded:${rootTilt.toFixed(1)}deg>${maxRootTiltDeg}deg`;
    } else if (rootState.position[1] < minRootY) {
      frameUnstable = true;
      frameReason = `root_collapsed:${rootState.position[1].toFixed(3)}m<${minRootY.toFixed(3)}m`;
    }

    const timeSec = Math.round((stepIdx * fixedDt) * 1e6) / 1e6;
    if (firstImpulseTimeSec !== null) {
      if (timeSec <= firstImpulseTimeSec + 1e-6) {
        prePushRootXZ = [rootState.position[0], rootState.position[2]];
      } else if (prePushRootXZ) {
        const latDisp = Math.hypot(rootState.position[0] - prePushRootXZ[0], rootState.position[2] - prePushRootXZ[1]);
        peakLateralAfterPush = Math.max(peakLateralAfterPush, latDisp);
        if (
          recoveryTimeSec === null &&
          peakLateralAfterPush > 0.008 &&
          latDisp < peakLateralAfterPush * 0.45 &&
          !frameUnstable
        ) {
          recoveryTimeSec = Math.round((timeSec - firstImpulseTimeSec) * 1000) / 1000;
        }
      }
    }

    for (const f of fList) {
      if (frameUnstable && !unstable) {
        unstable = true;
        instabilityFrame = f;
        instabilityReason = frameReason;
      }
      const mappedSimple: ActiveRagdollFrameSample['mappedRenderJoints'] = {};
      const qaJoints: MotionQaJointSample[] = [];
      for (const link of spec.links) {
        const m = mapped[link.jointId];
        if (!m) continue;
        mappedSimple[link.jointId] = {
          worldAnchor: m.worldAnchor,
          worldRotation: m.worldRotation,
          worldEulerXYZ: m.worldEulerXYZ,
        };
        const rJoint = renderRig.joints.find((j) => j.id === link.jointId);
        qaJoints.push({
          jointId: link.jointId,
          parentId: rJoint?.parentId ?? null,
          slot: rJoint?.slot,
          worldPosition: m.worldAnchor,
          localRotationRad: m.worldEulerXYZ,
          ...(rJoint?.referenceLength ? { referenceLengthM: rJoint.referenceLength } : {}),
        });
      }
      qaTrajectory.push({
        frame: f,
        timeSec: Math.round((f / displayFps) * 1e6) / 1e6,
        rigs: [{ rigId: renderRig.id, joints: qaJoints }],
      });
      frames.push({
        frame: f,
        timeSec: Math.round((f / displayFps) * 1e6) / 1e6,
        simStepCount: world.stepCount,
        activeMode: currentMode,
        effectiveWeights: { ...currentWeights },
        rawDynamicBodies,
        mappedRenderJoints: mappedSimple,
        jointTelemetry,
        contacts,
        rootPosition: [...rootState.position] as Vec3,
        rootLinearVelocity: [...rootState.linearVelocity] as Vec3,
        rootDisplacementFromStartM: Math.round(rootDisp * 1e5) / 1e5,
        rootTiltDeg: Math.round(rootTilt * 1e3) / 1e3,
        meanJointErrorDeg: Math.round(meanJointErrorDeg * 1e3) / 1e3,
        unstable: frameUnstable,
      });
    }
  };

  try {
    sampleFrame(0);

    for (let step = 1; step <= totalSimSteps; step++) {
      const t = step * fixedDt;

      // Apply scheduled mode switches with continuity measurement (zero transform reset!)
      while (nextSwitchIdx < switchesSorted.length && t >= switchesSorted[nextSwitchIdx]!.timeSec - 1e-9) {
        const sw = switchesSorted[nextSwitchIdx++]!;
        const preStates = world.getAllBodyStates();
        const prevMode = currentMode;
        currentMode = sw.mode;
        currentWeights = resolveEffectiveJointWeights(spec, currentMode, sw.jointWeights ?? config.jointWeights);
        applyAllMotors(currentWeights);
        const postStates = world.getAllBodyStates();
        let maxPosJump = 0;
        let maxVelJump = 0;
        for (const id of Object.keys(preStates)) {
          maxPosJump = Math.max(maxPosJump, vecDist(preStates[id]!.position, postStates[id]!.position));
          maxVelJump = Math.max(maxVelJump, vecDist(preStates[id]!.linearVelocity, postStates[id]!.linearVelocity));
        }
        maxTransitionPositionJumpM = Math.max(maxTransitionPositionJumpM, maxPosJump);
        transitionLogs.push({
          timeSec: Math.round(t * 1e6) / 1e6,
          step,
          fromMode: prevMode,
          toMode: currentMode,
          maxPositionJumpM: maxPosJump,
          maxVelocityJumpMps: maxVelJump,
        });
      }

      // Apply scheduled external impulses
      while (nextImpulseIdx < impulsesSorted.length && t >= impulsesSorted[nextImpulseIdx]!.timeSec - 1e-9) {
        const imp = impulsesSorted[nextImpulseIdx++]!;
        world.applyImpulse(imp.bodyId ?? rootLink.linkId, imp.impulseNs);
      }

      // Bounded root support force/torque (strictly force-limited; never teleports root!)
      const sup = config.rootSupport;
      if (sup?.enabled && currentMode !== 'passive') {
        const rState = world.getBodyState(rootLink.linkId)!;
        const posErr: Vec3 = [
          initialRootPos[0] - rState.position[0],
          initialRootPos[1] - rState.position[1],
          initialRootPos[2] - rState.position[2],
        ];
        const rawForce: Vec3 = [
          sup.stiffnessNPerM * posErr[0] - sup.dampingNsPerM * rState.linearVelocity[0],
          sup.stiffnessNPerM * posErr[1] - sup.dampingNsPerM * rState.linearVelocity[1] + instance.manifest.totalMassKg * 9.81,
          sup.stiffnessNPerM * posErr[2] - sup.dampingNsPerM * rState.linearVelocity[2],
        ];
        world.applyForce(rootLink.linkId, clampVec3Mag(rawForce, sup.maxForceN));

        const euler = quatToEulerXYZ(rState.rotation);
        const rawTorque: Vec3 = [
          -sup.uprightStiffnessNmPerRad * euler[0] - sup.uprightDampingNmsPerRad * rState.angularVelocity[0],
          -sup.uprightStiffnessNmPerRad * euler[1] - sup.uprightDampingNmsPerRad * rState.angularVelocity[1],
          -sup.uprightStiffnessNmPerRad * euler[2] - sup.uprightDampingNmsPerRad * rState.angularVelocity[2],
        ];
        world.applyTorque(rootLink.linkId, clampVec3Mag(rawTorque, sup.maxUprightTorqueNm));
      }

      world.stepFixed();
      const sc = world.getStepContacts();
      if (sc.length > 0) pendingContacts.push(...sc);
      sampleFrame(step);
    }

    const motionQa = analyzeMotionQaTrajectory(qaTrajectory, { fps: displayFps });
    const trackingAngleRmsDeg = errCount > 0 ? Math.sqrt(errSqSum / errCount) : 0;

    return {
      ok: !hasNonFinite,
      mode: config.mode,
      backendId: world.backendId,
      fixedDt,
      displayFps,
      totalSimSteps: world.stepCount,
      exportedJointWeights: initialExportedWeights,
      trackingAngleRmsDeg: Math.round(trackingAngleRmsDeg * 1e3) / 1e3,
      peakJointErrorDeg: Math.round(peakJointErrorDeg * 1e3) / 1e3,
      peakRootDisplacementM: Math.round(peakRootDisplacementM * 1e5) / 1e5,
      peakRootTiltDeg: Math.round(peakRootTiltDeg * 1e3) / 1e3,
      unstable,
      instabilityFrame,
      instabilityReason,
      recoveryTimeSec,
      hasNonFinite,
      maxTransitionPositionJumpM,
      transitionLogs,
      frames,
      motionQa,
    };
  } finally {
    instance.dispose();
  }
}
