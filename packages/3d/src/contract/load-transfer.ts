// Bidirectional load transfer (two-handed lift, hold, short loaded carry, set-down, controlled release & overload failure).
// Built on PhysicsWorldHandle (#43), Locomotion V2 (#52), rigid 2-Bone IK, and Motion QA (#38).
// Explicitly logs driveMode ('bidirectional_force' vs 'unidirectional_kinematic') so scripts never double-drive physics.

import type { Vec3 } from './types.ts';
import type { CharacterRigDefinition } from './animation.ts';
import {
  BUILTIN_PHYSICS_BACKEND_ID,
  resolvePhysicsBackend,
  type PhysicsWorldConfig,
} from './physics-runtime.ts';
import { solveTwoBoneIk } from './rig.ts';
import { evaluateLocomotionV2, type LocomotionV2Plan } from './locomotion-v2.ts';

export type LoadDriveMode = 'bidirectional_force' | 'unidirectional_kinematic';
export type LoadPhase = 'approach' | 'try_lift' | 'hold' | 'carry' | 'release' | 'failed_overload' | 'failed_unreachable';

export interface LoadTransferConfig {
  boxMassKg: number;
  boxHalfExtents?: Vec3;
  boxInitialPos?: Vec3;
  maxLiftForceN: number;
  liftTargetHeightM?: number;
  /** Enable bidirectional reaction force back into character posture & crouch (false = control without load feedback). */
  loadFeedbackEnabled: boolean;
  /** Release frame index (box detaches & falls under physics inheriting exact velocity). */
  releaseFrame?: number;
  /** Optional short horizontal carry velocity during hold (m/s). */
  carryVelocityX?: number;
  fixedDt?: number;
  displayFps?: number;
  durationSec?: number;
}

export interface LoadTransferFrameSample {
  frame: number;
  timeSec: number;
  phase: LoadPhase;
  driveMode: LoadDriveMode;
  graspConstraintActive: boolean;
  boxPosition: Vec3;
  boxVelocity: Vec3;
  appliedLiftForceN: number;
  characterReactionForceN: number;
  torsoForwardLeanRad: number;
  pelvisCrouchDropM: number;
  leftGripGapM: number;
  rightGripGapM: number;
  maxArmBoneDriftM: number;
  boxOnGround: boolean;
}

export interface LoadTransferResult {
  ok: boolean;
  boxMassKg: number;
  boxWeightN: number;
  maxLiftForceN: number;
  loadFeedbackEnabled: boolean;
  driveMode: LoadDriveMode;
  liftedOff: boolean;
  liftoffTimeSec: number | null;
  peakBoxY: number;
  peakEffortForceN: number;
  peakCharacterReactionForceN: number;
  peakTorsoLeanRad: number;
  peakPelvisCrouchM: number;
  maxHoldGripGapM: number;
  maxArmBoneDriftM: number;
  boxTeleported: boolean;
  releaseInheritedVxMps: number | null;
  landedAfterRelease: boolean;
  failureReason: string | null;
  frames: LoadTransferFrameSample[];
}

export interface LoadedWalkComparison {
  light: {
    massKg: number;
    meanStrideM: number;
    peakForwardLeanRad: number;
    liftoffTimeSec: number | null;
    maxGripGapM: number;
  };
  heavy: {
    massKg: number;
    meanStrideM: number;
    peakForwardLeanRad: number;
    liftoffTimeSec: number | null;
    maxGripGapM: number;
  };
  strideDeltaM: number;
  forwardLeanDeltaRad: number;
  liftoffDelaySec: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function dist3(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function extractArmSpec(rig: CharacterRigDefinition): {
  shoulderY: number;
  shoulderHalfW: number;
  upperLen: number;
  lowerLen: number;
} {
  const bySlot = new Map<string, Vec3>();
  for (const j of rig.joints) if (j.slot) bySlot.set(j.slot, j.restPosition);
  const h = rig.proportions?.height ?? 1.5;
  const elbow = bySlot.get('elbow_r');
  const wrist = bySlot.get('wrist_r');
  const upperLen = elbow ? Math.hypot(elbow[0], elbow[1], elbow[2]) : h * 0.18;
  const lowerLen = wrist ? Math.hypot(wrist[0], wrist[1], wrist[2]) : h * 0.17;
  const shoulderHalfW = (rig.proportions?.shoulderWidth ?? h * 0.25) * 0.5;
  return {
    shoulderY: h * 0.78,
    shoulderHalfW,
    upperLen,
    lowerLen,
  };
}

export function runLoadTransferSimulation(
  rig: CharacterRigDefinition,
  config: LoadTransferConfig,
): LoadTransferResult {
  const fixedDt = config.fixedDt ?? 1 / 120;
  const displayFps = config.displayFps ?? 25;
  const durationSec = config.durationSec ?? 2.6;
  const g = 9.81;
  const boxHalf: Vec3 = config.boxHalfExtents ?? [0.16, 0.14, 0.14];
  const boxInitPos: Vec3 = config.boxInitialPos ?? [0, boxHalf[1], 0.30];
  const releaseFrame = config.releaseFrame ?? 48; // t = 1.92s
  const carryVx = config.carryVelocityX ?? 0.45;
  const driveMode: LoadDriveMode = config.loadFeedbackEnabled
    ? 'bidirectional_force'
    : 'unidirectional_kinematic';

  const arm = extractArmSpec(rig);
  const maxReach = arm.upperLen + arm.lowerLen;
  const liftTargetY = config.liftTargetHeightM ?? Math.max(0.58, arm.shoulderY - maxReach * 0.52);
  const boxWeightN = config.boxMassKg * g;

  const backendRes = resolvePhysicsBackend(BUILTIN_PHYSICS_BACKEND_ID);
  if (!backendRes.ok) {
    return {
      ok: false,
      boxMassKg: config.boxMassKg,
      boxWeightN,
      maxLiftForceN: config.maxLiftForceN,
      loadFeedbackEnabled: config.loadFeedbackEnabled,
      driveMode,
      liftedOff: false,
      liftoffTimeSec: null,
      peakBoxY: boxInitPos[1],
      peakEffortForceN: 0,
      peakCharacterReactionForceN: 0,
      peakTorsoLeanRad: 0,
      peakPelvisCrouchM: 0,
      maxHoldGripGapM: 0,
      maxArmBoneDriftM: 0,
      boxTeleported: false,
      releaseInheritedVxMps: null,
      landedAfterRelease: false,
      failureReason: backendRes.error.code,
      frames: [],
    };
  }

  // Check reachability from crouched lift stance (standing shoulder lowers during crouch to pick up floor loads)
  const crouchedShoulderY = Math.max(boxInitPos[1] + 0.12, arm.shoulderY - 0.65);
  const approxShoulder: Vec3 = [arm.shoulderHalfW, crouchedShoulderY, 0.08];
  const approxHandle: Vec3 = [boxInitPos[0] + boxHalf[0], boxInitPos[1], boxInitPos[2]];
  const initialReachDist = dist3(approxShoulder, approxHandle);
  const unreachable = initialReachDist > maxReach * 1.05;

  const worldCfg: PhysicsWorldConfig = {
    lengthUnit: 'm',
    fixedDt,
    gravity: [0, -g, 0],
    groundY: 0,
    groundFriction: 0.7,
    groundRestitution: 0.15,
    bodies: [
      {
        id: 'load_box',
        mode: 'dynamic',
        mass: Math.max(0.05, config.boxMassKg),
        collider: { shape: 'box', halfExtents: boxHalf },
        position: boxInitPos,
        friction: 0.7,
        restitution: 0.15,
        linearDamping: 0.25,
      },
    ],
  };

  const world = backendRes.adapter.createWorld(worldCfg);
  const totalSteps = Math.max(1, Math.round(durationSec / fixedDt));
  const totalDisplayFrames = Math.max(1, Math.round(durationSec * displayFps) + 1);
  const frameByStep = new Map<number, number[]>();
  for (let f = 0; f < totalDisplayFrames; f++) {
    const s = Math.min(totalSteps, Math.round((f / displayFps) / fixedDt));
    const arr = frameByStep.get(s) ?? [];
    arr.push(f);
    frameByStep.set(s, arr);
  }

  const tryLiftStartSec = 0.2;
  const carryStartSec = 1.25;
  const releaseTimeSec = releaseFrame / displayFps;

  const frames: LoadTransferFrameSample[] = [];
  let liftedOff = false;
  let liftoffTimeSec: number | null = null;
  let peakBoxY = boxInitPos[1];
  let peakEffortForceN = 0;
  let peakCharacterReactionForceN = 0;
  let peakTorsoLeanRad = 0;
  let peakPelvisCrouchM = 0;
  let maxHoldGripGapM = 0;
  let maxArmBoneDriftM = 0;
  let boxTeleported = false;
  let releaseInheritedVxMps: number | null = null;
  let landedAfterRelease = false;
  let failureReason: string | null = unreachable ? 'target_unreachable' : null;

  let prevBoxPos: Vec3 = [...boxInitPos] as Vec3;
  let lastAppliedLiftForce = 0;
  let lastCharReaction = 0;
  let graspActive = false;
  let released = false;

  try {
    for (let step = 0; step <= totalSteps; step++) {
      const t = step * fixedDt;

      if (step > 0) {
        const boxState = world.getBodyState('load_box')!;
        if (unreachable) {
          graspActive = false;
          lastAppliedLiftForce = 0;
          lastCharReaction = 0;
        } else if (t >= releaseTimeSec) {
          // Release cleanly: detach grasp constraint, zero lift force, dynamic body inherits exact velocity!
          if (!released) {
            released = true;
            releaseInheritedVxMps = Math.round(boxState.linearVelocity[0] * 1e4) / 1e4;
          }
          graspActive = false;
          lastAppliedLiftForce = 0;
          lastCharReaction = 0;
        } else if (t >= tryLiftStartSec) {
          graspActive = true;
          // Ramp available muscular force smoothly over 0.35s so heavy boxes take measurably longer to overcome mg!
          const ramp = clamp((t - tryLiftStartSec) / 0.35, 0, 1);
          const availForce = config.maxLiftForceN * ramp;

          const yErr = liftTargetY - boxState.position[1];
          const vy = boxState.linearVelocity[1];
          // Desired vertical control force (spring-damper + gravity compensation) strictly capped by availForce!
          const desiredUpForce = Math.max(0, 620 * yErr - 85 * vy + boxWeightN);
          const appliedUp = Math.min(availForce, desiredUpForce);

          // Horizontal carry force only after box has lifted and reached carry phase
          let appliedFx = 0;
          if (liftedOff && t >= carryStartSec) {
            const targetVx = carryVx;
            const fxDesired = 120 * (targetVx - boxState.linearVelocity[0]);
            appliedFx = clamp(fxDesired, -config.maxLiftForceN * 0.4, config.maxLiftForceN * 0.4);
          } else {
            appliedFx = clamp(-60 * boxState.linearVelocity[0], -80, 80);
          }

          world.applyForce('load_box', [appliedFx, appliedUp, -60 * (boxState.position[2] - boxInitPos[2])]);
          lastAppliedLiftForce = Math.hypot(appliedFx, appliedUp);
          // Newton's 3rd law reaction back into the character's arms & torso
          lastCharReaction = config.loadFeedbackEnabled ? lastAppliedLiftForce : 0;
          peakEffortForceN = Math.max(peakEffortForceN, lastAppliedLiftForce);
          peakCharacterReactionForceN = Math.max(peakCharacterReactionForceN, lastCharReaction);
        }

        world.stepFixed();

        const postBox = world.getBodyState('load_box')!;
        const stepJump = dist3(postBox.position, prevBoxPos);
        if (stepJump > 0.2) boxTeleported = true;
        prevBoxPos = [...postBox.position] as Vec3;

        peakBoxY = Math.max(peakBoxY, postBox.position[1]);
        if (!liftedOff && postBox.position[1] > boxHalf[1] + 0.03) {
          liftedOff = true;
          liftoffTimeSec = Math.round(t * 1000) / 1000;
        }
        if (released && postBox.position[1] <= boxHalf[1] + 0.015) {
          landedAfterRelease = true;
        }
      }

      const fList = frameByStep.get(step);
      if (!fList) continue;

      const boxSt = world.getBodyState('load_box')!;
      const boxOnGround = boxSt.position[1] <= boxHalf[1] + 0.01;
      const overloadFailed = !unreachable && t > tryLiftStartSec + 0.6 && !liftedOff && boxWeightN > config.maxLiftForceN;
      if (overloadFailed && !failureReason) {
        failureReason = `overload_exceeds_force_cap:weight_${boxWeightN.toFixed(1)}N>max_${config.maxLiftForceN.toFixed(1)}N`;
      }

      // Bidirectional body posture response driven by actual reaction force (zero when loadFeedbackEnabled === false!)
      const loadRatio = config.loadFeedbackEnabled
        ? clamp(lastCharReaction / Math.max(1, config.maxLiftForceN), 0, 1.2)
        : 0;
      const torsoForwardLeanRad = config.loadFeedbackEnabled ? 0.08 + 0.28 * loadRatio : 0.06;
      const shoulderZ = Math.sin(torsoForwardLeanRad) * 0.22;
      const horizToHandle = Math.hypot(
        boxSt.position[2] - shoulderZ,
        Math.max(0, boxHalf[0] - arm.shoulderHalfW),
      );
      const maxVertReach = Math.sqrt(Math.max(0.04, (maxReach * 0.94) ** 2 - horizToHandle ** 2));
      const minCrouchForReach = graspActive ? Math.max(0, arm.shoulderY - (boxSt.position[1] + maxVertReach)) : 0;
      const pelvisCrouchDropM = config.loadFeedbackEnabled
        ? minCrouchForReach + 0.04 * loadRatio
        : minCrouchForReach;

      peakTorsoLeanRad = Math.max(peakTorsoLeanRad, torsoForwardLeanRad);
      peakPelvisCrouchM = Math.max(peakPelvisCrouchM, pelvisCrouchDropM);

      // Character tracks carried box horizontally and squats to keep shoulders inside natural reach envelope
      const charX = liftedOff ? boxSt.position[0] : 0;
      const shoulderY = Math.max(boxSt.position[1] + 0.08, arm.shoulderY - pelvisCrouchDropM);

      const solveArmGrip = (side: 'left' | 'right'): number => {
        const sign = side === 'left' ? -1 : 1;
        const shPos: Vec3 = [charX + sign * arm.shoulderHalfW, shoulderY, shoulderZ];
        const restElb: Vec3 = [shPos[0], shPos[1] - arm.upperLen, shPos[2]];
        const restWri: Vec3 = [shPos[0], shPos[1] - arm.upperLen - arm.lowerLen, shPos[2]];
        const handleTarget: Vec3 = [
          boxSt.position[0] + sign * boxHalf[0],
          boxSt.position[1],
          boxSt.position[2],
        ];
        if (!graspActive) return 0;
        const ik = solveTwoBoneIk({
          upperWorldPos: shPos,
          lowerWorldPos: restElb,
          endWorldPos: restWri,
          targetWorldPos: handleTarget,
          poleHint: [sign * 0.2, -0.3, -0.8],
        });
        const upperErr = Math.abs(dist3(shPos, ik.solvedLowerWorldPos) - arm.upperLen);
        const lowerErr = Math.abs(dist3(ik.solvedLowerWorldPos, ik.solvedEndWorldPos) - arm.lowerLen);
        maxArmBoneDriftM = Math.max(maxArmBoneDriftM, upperErr, lowerErr);
        return dist3(ik.solvedEndWorldPos, handleTarget);
      };

      const leftGripGapM = solveArmGrip('left');
      const rightGripGapM = solveArmGrip('right');

      const phase: LoadPhase = unreachable
        ? 'failed_unreachable'
        : released
          ? 'release'
          : overloadFailed
            ? 'failed_overload'
            : liftedOff
              ? t >= carryStartSec
                ? 'carry'
                : 'hold'
              : t >= tryLiftStartSec
                ? 'try_lift'
                : 'approach';

      if (phase === 'hold' || phase === 'carry') {
        maxHoldGripGapM = Math.max(maxHoldGripGapM, leftGripGapM, rightGripGapM);
      }

      for (const f of fList) {
        frames.push({
          frame: f,
          timeSec: Math.round((f / displayFps) * 1e6) / 1e6,
          phase,
          driveMode,
          graspConstraintActive: graspActive,
          boxPosition: [...boxSt.position] as Vec3,
          boxVelocity: [...boxSt.linearVelocity] as Vec3,
          appliedLiftForceN: Math.round(lastAppliedLiftForce * 1e3) / 1e3,
          characterReactionForceN: Math.round(lastCharReaction * 1e3) / 1e3,
          torsoForwardLeanRad: Math.round(torsoForwardLeanRad * 1e4) / 1e4,
          pelvisCrouchDropM: Math.round(pelvisCrouchDropM * 1e4) / 1e4,
          leftGripGapM: Math.round(leftGripGapM * 1e6) / 1e6,
          rightGripGapM: Math.round(rightGripGapM * 1e6) / 1e6,
          maxArmBoneDriftM: Math.round(maxArmBoneDriftM * 1e6) / 1e6,
          boxOnGround,
        });
      }
    }

    return {
      ok: !boxTeleported && maxArmBoneDriftM <= 0.001,
      boxMassKg: config.boxMassKg,
      boxWeightN: Math.round(boxWeightN * 1e3) / 1e3,
      maxLiftForceN: config.maxLiftForceN,
      loadFeedbackEnabled: config.loadFeedbackEnabled,
      driveMode,
      liftedOff,
      liftoffTimeSec,
      peakBoxY: Math.round(peakBoxY * 1e4) / 1e4,
      peakEffortForceN: Math.round(peakEffortForceN * 1e3) / 1e3,
      peakCharacterReactionForceN: Math.round(peakCharacterReactionForceN * 1e3) / 1e3,
      peakTorsoLeanRad: Math.round(peakTorsoLeanRad * 1e4) / 1e4,
      peakPelvisCrouchM: Math.round(peakPelvisCrouchM * 1e4) / 1e4,
      maxHoldGripGapM: Math.round(maxHoldGripGapM * 1e6) / 1e6,
      maxArmBoneDriftM: Math.round(maxArmBoneDriftM * 1e6) / 1e6,
      boxTeleported,
      releaseInheritedVxMps,
      landedAfterRelease,
      failureReason,
      frames,
    };
  } finally {
    world.dispose();
  }
}

export function runLoadedWalkComparison(
  rig: CharacterRigDefinition,
  options: { lightMassKg?: number; heavyMassKg?: number; maxLiftForceN?: number } = {},
): LoadedWalkComparison {
  const lightMassKg = options.lightMassKg ?? 3.5;
  const heavyMassKg = options.heavyMassKg ?? 14.0;
  const maxLiftForceN = options.maxLiftForceN ?? 200;

  const lightLift = runLoadTransferSimulation(rig, {
    boxMassKg: lightMassKg,
    maxLiftForceN,
    loadFeedbackEnabled: true,
  });
  const heavyLift = runLoadTransferSimulation(rig, {
    boxMassKg: heavyMassKg,
    maxLiftForceN,
    loadFeedbackEnabled: true,
  });

  // Heavy load reduces comfortable walking speed & stride via load factor
  const makeCarryWalk = (massKg: number): LocomotionV2Plan => {
    const speedFactor = clamp(1 - (massKg * 9.81) / (maxLiftForceN * 2.2), 0.52, 0.96);
    return {
      id: `carry_walk_${massKg}kg`,
      fps: 25,
      balanceFeedbackEnabled: true,
      segments: [
        { phase: 'start', durationSec: 0.5, targetSpeedMps: 1.1 * speedFactor, targetYawRad: 0 },
        { phase: 'walk', durationSec: 2.0, targetSpeedMps: 1.2 * speedFactor, targetYawRad: 0 },
        { phase: 'hard_stop', durationSec: 0.6, targetSpeedMps: 0, targetYawRad: 0 },
      ],
    };
  };

  const lightWalk = evaluateLocomotionV2(rig, makeCarryWalk(lightMassKg));
  const heavyWalk = evaluateLocomotionV2(rig, makeCarryWalk(heavyMassKg));

  const meanStride = (fpsList: typeof lightWalk.footprints): number =>
    fpsList.reduce((acc, f) => acc + f.strideLengthM, 0) / Math.max(1, fpsList.length);

  const lStride = Math.round(meanStride(lightWalk.footprints) * 1e4) / 1e4;
  const hStride = Math.round(meanStride(heavyWalk.footprints) * 1e4) / 1e4;

  return {
    light: {
      massKg: lightMassKg,
      meanStrideM: lStride,
      peakForwardLeanRad: lightLift.peakTorsoLeanRad,
      liftoffTimeSec: lightLift.liftoffTimeSec,
      maxGripGapM: lightLift.maxHoldGripGapM,
    },
    heavy: {
      massKg: heavyMassKg,
      meanStrideM: hStride,
      peakForwardLeanRad: heavyLift.peakTorsoLeanRad,
      liftoffTimeSec: heavyLift.liftoffTimeSec,
      maxGripGapM: heavyLift.maxHoldGripGapM,
    },
    strideDeltaM: Math.round((hStride - lStride) * 1e4) / 1e4,
    forwardLeanDeltaRad: Math.round((heavyLift.peakTorsoLeanRad - lightLift.peakTorsoLeanRad) * 1e4) / 1e4,
    liftoffDelaySec:
      lightLift.liftoffTimeSec !== null && heavyLift.liftoffTimeSec !== null
        ? Math.round((heavyLift.liftoffTimeSec - lightLift.liftoffTimeSec) * 1000) / 1000
        : 0,
  };
}
