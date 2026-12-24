// Two-character handshake & light-object handover contact coordinator (#61).
// Reuses hand-contact (#55) and rigid 2-Bone IK across two different-height neutral bipeds.
// Enforces opposing palm normals (not fist-bump!), <= 1 cm steady grip gap, single active prop owner
// or explicit bounded two-hand transition with <= 1 cm handover continuity, and safe exit on failure.

import type { Vec3 } from './types.ts';
import type { CharacterRigDefinition } from './animation.ts';
import { solveTwoBoneIk } from './rig.ts';
import { createNeutralHandRigPair, solveHandContact, type HandSide } from './hand-contact.ts';
import { quatIdentity } from './physics-runtime.ts';

export type PairedInteractionKind = 'handshake' | 'light_handover';
export type PropOwnerState = 'actorA' | 'transition_both' | 'actorB' | 'none';
export type PairedPhase = 'reach' | 'steady_contact' | 'handover_transition' | 'withdraw' | 'aborted' | 'unreachable';

export interface PairedInteractionConfig {
  kind: PairedInteractionKind;
  actorA: {
    rig: CharacterRigDefinition;
    rootPosM: Vec3;
    facingYawRad: number;
    handSide: HandSide;
    locked?: boolean;
  };
  actorB: {
    rig: CharacterRigDefinition;
    rootPosM: Vec3;
    facingYawRad: number;
    handSide: HandSide;
    locked?: boolean;
  };
  fps?: number;
  durationSec?: number;
  /** Optional early abort frame testing safe withdrawal & original owner preservation. */
  abortAtFrame?: number;
}

export interface PairedInteractionFrame {
  frame: number;
  timeSec: number;
  phase: PairedPhase;
  actorAWristM: Vec3;
  actorBWristM: Vec3;
  actorAPalmNormal: Vec3;
  actorBPalmNormal: Vec3;
  palmOpposingDot: number;
  gripGapM: number;
  propOwner: PropOwnerState;
  propPositionM?: Vec3;
  maxBoneDriftM: number;
}

export interface PairedInteractionReport {
  ok: boolean;
  completed: boolean;
  kind: PairedInteractionKind;
  fps: number;
  totalFrames: number;
  failureReason: string | null;
  steadyContactFrames: number;
  worstSteadyPalmOpposingDot: number | null;
  maxSteadyGripGapM: number;
  maxBoneDriftM: number;
  handoverFrame: number | null;
  handoverJumpM: number;
  initialOwner: PropOwnerState;
  finalOwner: PropOwnerState;
  ownershipTransitions: Array<{ frame: number; from: PropOwnerState; to: PropOwnerState }>;
  frames: PairedInteractionFrame[];
}

function dist3(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerp3(a: Vec3, b: Vec3, t: number): Vec3 {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

function smoothstep(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

function armMetrics(rig: CharacterRigDefinition, rootPosM: Vec3, facingYawRad: number, side: HandSide): {
  shoulderWorld: Vec3;
  upperLen: number;
  lowerLen: number;
  maxReach: number;
  restWristWorld: Vec3;
  forwardDir: Vec3;
  sideDir: Vec3;
} {
  const h = rig.proportions?.height ?? 1.4;
  const shHalf = (rig.proportions?.shoulderWidth ?? h * 0.25) * 0.5;
  const bySlot = new Map<string, Vec3>();
  for (const j of rig.joints) if (j.slot) bySlot.set(j.slot, j.restPosition);
  const elb = bySlot.get(side === 'left' ? 'elbow_l' : 'elbow_r');
  const wri = bySlot.get(side === 'left' ? 'wrist_l' : 'wrist_r');
  const upperLen = elb ? Math.hypot(elb[0], elb[1], elb[2]) : h * 0.18;
  const lowerLen = wri ? Math.hypot(wri[0], wri[1], wri[2]) : h * 0.17;

  const fwdX = Math.sin(facingYawRad);
  const fwdZ = Math.cos(facingYawRad);
  // Right axis relative to facingYaw: (cos(yaw), 0, -sin(yaw))
  const rightSign = side === 'right' ? 1 : -1;
  const rightX = Math.cos(facingYawRad) * rightSign;
  const rightZ = -Math.sin(facingYawRad) * rightSign;

  const shoulderWorld: Vec3 = [
    rootPosM[0] + rightX * shHalf,
    rootPosM[1] + h * 0.78,
    rootPosM[2] + rightZ * shHalf,
  ];
  const restWristWorld: Vec3 = [
    shoulderWorld[0] + fwdX * 0.08,
    shoulderWorld[1] - (upperLen + lowerLen) * 0.88,
    shoulderWorld[2] + fwdZ * 0.08,
  ];
  return {
    shoulderWorld,
    upperLen,
    lowerLen,
    maxReach: upperLen + lowerLen,
    restWristWorld,
    forwardDir: [fwdX, 0, fwdZ],
    sideDir: [rightX, 0, rightZ],
  };
}

export function runPairedInteraction(config: PairedInteractionConfig): PairedInteractionReport {
  const fps = Math.max(10, config.fps ?? 25);
  const durationSec = config.durationSec ?? 2.4;
  const totalFrames = Math.max(4, Math.round(durationSec * fps) + 1);
  const initialOwner: PropOwnerState = config.kind === 'light_handover' ? 'actorA' : 'none';

  const armA = armMetrics(config.actorA.rig, config.actorA.rootPosM, config.actorA.facingYawRad, config.actorA.handSide);
  const armB = armMetrics(config.actorB.rig, config.actorB.rootPosM, config.actorB.facingYawRad, config.actorB.handSide);

  // Compute exact reach-weighted rendezvous point inside the intersection of BOTH actors' arm-reach spheres!
  const reachRatio = armA.maxReach / Math.max(0.01, armA.maxReach + armB.maxReach);
  const meetCenter = lerp3(armA.shoulderWorld, armB.shoulderWorld, reachRatio);
  const meetDropped: Vec3 = [meetCenter[0], meetCenter[1] - 0.08, meetCenter[2]];
  const dropFitsBoth =
    dist3(armA.shoulderWorld, meetDropped) <= armA.maxReach * 0.94 &&
    dist3(armB.shoulderWorld, meetDropped) <= armB.maxReach * 0.94;
  const meetRaw: Vec3 = dropFitsBoth ? meetDropped : meetCenter;

  // Check locks and reachability for both actors
  const lockedActor = config.actorA.locked ? 'actorA' : config.actorB.locked ? 'actorB' : null;
  const distA = dist3(armA.shoulderWorld, meetRaw);
  const distB = dist3(armB.shoulderWorld, meetRaw);
  const unreachableActor =
    distA > armA.maxReach * 0.98
      ? `actorA_unreachable:dist=${distA.toFixed(3)}m>reach=${armA.maxReach.toFixed(3)}m`
      : distB > armB.maxReach * 0.98
        ? `actorB_unreachable:dist=${distB.toFixed(3)}m>reach=${armB.maxReach.toFixed(3)}m`
        : null;

  const handsA = createNeutralHandRigPair('compact');
  const handsB = createNeutralHandRigPair('tall');
  const handRigA = config.actorA.handSide === 'left' ? handsA.left : handsA.right;
  const handRigB = config.actorB.handSide === 'left' ? handsB.left : handsB.right;

  // Axis between shoulders determines opposing palm normals (so palms face EACH OTHER, not fist-bumping!)
  const abVec: Vec3 = [
    armB.shoulderWorld[0] - armA.shoulderWorld[0],
    0,
    armB.shoulderWorld[2] - armA.shoulderWorld[2],
  ];
  const abLen = Math.hypot(abVec[0], abVec[2]) || 1;
  const axisFwd: Vec3 = [abVec[0] / abLen, 0, abVec[2] / abLen];
  // Lateral normal perpendicular to line between characters (for vertical-plane handshake palm contact!)
  const lateralNormal: Vec3 = [-axisFwd[2], 0, axisFwd[0]];
  const desiredPalmA: Vec3 =
    config.kind === 'handshake'
      ? lateralNormal // palms press side-to-side (opposing!)
      : axisFwd; // handover: actorA palm faces actorB
  const desiredPalmB: Vec3 = [-desiredPalmA[0], -desiredPalmA[1], -desiredPalmA[2]];

  const reachEndFrame = Math.round(totalFrames * 0.28);
  const steadyEndFrame = Math.round(totalFrames * 0.65);
  const handoverTransitionStart = Math.round(totalFrames * 0.42);
  const handoverFrameIdx = Math.round(totalFrames * 0.50);

  const frames: PairedInteractionFrame[] = [];
  const ownershipTransitions: PairedInteractionReport['ownershipTransitions'] = [];
  let propOwner: PropOwnerState = initialOwner;
  let maxBoneDriftM = 0;
  let maxSteadyGripGapM = 0;
  let worstSteadyPalmOpposingDot: number | null = null;
  let steadyContactFrames = 0;
  let handoverFrame: number | null = null;
  let handoverJumpM = 0;
  let prevPropPos: Vec3 | null = null;

  let failureReason: string | null = lockedActor
    ? `actor_locked:${lockedActor}`
    : unreachableActor;

  for (let f = 0; f < totalFrames; f++) {
    const timeSec = Math.round((f / fps) * 1e6) / 1e6;
    const isAborted = config.abortAtFrame !== undefined && f >= config.abortAtFrame;
    if (isAborted && !failureReason) {
      failureReason = `early_abort_at_frame_${config.abortAtFrame}`;
    }

    let phase: PairedPhase;
    let wReachA = 0;
    let wReachB = 0;

    if (lockedActor || unreachableActor) {
      phase = 'unreachable';
      wReachA = 0;
      wReachB = 0;
    } else if (isAborted) {
      phase = 'aborted';
      const uBack = smoothstep((f - config.abortAtFrame!) / Math.max(1, 8));
      wReachA = 1 - uBack;
      wReachB = 1 - uBack;
    } else if (f < reachEndFrame) {
      phase = 'reach';
      wReachA = smoothstep(f / Math.max(1, reachEndFrame));
      wReachB = smoothstep(f / Math.max(1, reachEndFrame));
    } else if (f <= steadyEndFrame) {
      phase =
        config.kind === 'light_handover' && f >= handoverTransitionStart && f <= handoverFrameIdx
          ? 'handover_transition'
          : 'steady_contact';
      wReachA = 1;
      wReachB = 1;
    } else {
      phase = 'withdraw';
      const uOut = smoothstep((f - steadyEndFrame) / Math.max(1, totalFrames - 1 - steadyEndFrame));
      wReachA = 1 - uOut;
      wReachB = 1 - uOut;
    }

    // Small 4 mm palm-clearance offset along opposing palm normal so palms meet cleanly without interpenetrating
    const meetA: Vec3 = [
      meetRaw[0] - desiredPalmA[0] * 0.002,
      meetRaw[1],
      meetRaw[2] - desiredPalmA[2] * 0.002,
    ];
    const meetB: Vec3 = [
      meetRaw[0] - desiredPalmB[0] * 0.002,
      meetRaw[1],
      meetRaw[2] - desiredPalmB[2] * 0.002,
    ];

    const tgtA = lerp3(armA.restWristWorld, meetA, wReachA);
    const tgtB = lerp3(armB.restWristWorld, meetB, wReachB);

    const solveArm = (arm: typeof armA, tgt: Vec3) => {
      const restElb: Vec3 = [arm.shoulderWorld[0], arm.shoulderWorld[1] - arm.upperLen, arm.shoulderWorld[2]];
      const restWri: Vec3 = [arm.shoulderWorld[0], arm.shoulderWorld[1] - arm.upperLen - arm.lowerLen, arm.shoulderWorld[2]];
      const ik = solveTwoBoneIk({
        upperWorldPos: arm.shoulderWorld,
        lowerWorldPos: restElb,
        endWorldPos: restWri,
        targetWorldPos: tgt,
        poleHint: [arm.sideDir[0] * 0.4 - arm.forwardDir[0] * 0.3, -0.5, arm.sideDir[2] * 0.4 - arm.forwardDir[2] * 0.3],
      });
      maxBoneDriftM = Math.max(
        maxBoneDriftM,
        Math.abs(dist3(arm.shoulderWorld, ik.solvedLowerWorldPos) - arm.upperLen),
        Math.abs(dist3(ik.solvedLowerWorldPos, ik.solvedEndWorldPos) - arm.lowerLen),
      );
      return ik.solvedEndWorldPos;
    };

    const wristA = solveArm(armA, tgtA);
    const wristB = solveArm(armB, tgtB);

    const handMode = phase === 'steady_contact' || phase === 'handover_transition' ? 'side_grip' : 'release';
    const handA = solveHandContact({
      hand: handRigA,
      mode: handMode,
      parentForearmWorldRot: quatIdentity(),
      handle: {
        id: 'pair_meet_a',
        positionM: wristA,
        desiredPalmNormalWorld: desiredPalmA,
        desiredFingerAxisWorld: axisFwd,
        handleRadiusM: 0.015,
      },
      releaseWristWorldPos: wristA,
    });
    const handB = solveHandContact({
      hand: handRigB,
      mode: handMode,
      parentForearmWorldRot: quatIdentity(),
      handle: {
        id: 'pair_meet_b',
        positionM: wristB,
        desiredPalmNormalWorld: desiredPalmB,
        desiredFingerAxisWorld: [-axisFwd[0], 0, -axisFwd[2]],
        handleRadiusM: 0.015,
      },
      releaseWristWorldPos: wristB,
    });

    const opposingDot = Math.round(dot3(handA.actualPalmNormalWorld, handB.actualPalmNormalWorld) * 1e6) / 1e6;
    const gripGapM = Math.round(dist3(wristA, wristB) * 1e6) / 1e6;

    if (phase === 'steady_contact' || phase === 'handover_transition') {
      steadyContactFrames++;
      maxSteadyGripGapM = Math.max(maxSteadyGripGapM, gripGapM);
      worstSteadyPalmOpposingDot =
        worstSteadyPalmOpposingDot === null ? opposingDot : Math.max(worstSteadyPalmOpposingDot, opposingDot);
    }

    // Ownership transfer state machine for light_handover (strict single driver or bounded two-hand transition!)
    let nextOwner: PropOwnerState = propOwner;
    if (config.kind === 'light_handover') {
      if (failureReason) {
        // Safe rollback/retention: keep original owner actorA if aborted BEFORE handover completed!
        if (handoverFrame === null) nextOwner = 'actorA';
      } else if (f === handoverTransitionStart && propOwner === 'actorA') {
        nextOwner = 'transition_both';
      } else if (f === handoverFrameIdx && propOwner === 'transition_both') {
        nextOwner = 'actorB';
        handoverFrame = f;
      }
      if (nextOwner !== propOwner) {
        ownershipTransitions.push({ frame: f, from: propOwner, to: nextOwner });
        propOwner = nextOwner;
      }
    }

    let propPos: Vec3 | undefined;
    if (config.kind === 'light_handover') {
      if (propOwner === 'actorA') propPos = [...wristA] as Vec3;
      else if (propOwner === 'actorB') propPos = [...wristB] as Vec3;
      else propPos = lerp3(wristA, wristB, 0.5);

      if (prevPropPos && f === handoverFrameIdx) {
        handoverJumpM = Math.round(dist3(propPos, prevPropPos) * 1e6) / 1e6;
      }
      prevPropPos = propPos;
    }

    frames.push({
      frame: f,
      timeSec,
      phase,
      actorAWristM: wristA,
      actorBWristM: wristB,
      actorAPalmNormal: handA.actualPalmNormalWorld,
      actorBPalmNormal: handB.actualPalmNormalWorld,
      palmOpposingDot: opposingDot,
      gripGapM,
      propOwner,
      ...(propPos ? { propPositionM: propPos } : {}),
      maxBoneDriftM: Math.round(maxBoneDriftM * 1e6) / 1e6,
    });
  }

  const completed =
    failureReason === null &&
    steadyContactFrames > 0 &&
    maxSteadyGripGapM <= 0.01 &&
    (worstSteadyPalmOpposingDot ?? 0) <= -0.98 &&
    (config.kind !== 'light_handover' || (propOwner === 'actorB' && handoverJumpM <= 0.01));

  return {
    ok: maxBoneDriftM <= 0.001,
    completed,
    kind: config.kind,
    fps,
    totalFrames,
    failureReason,
    steadyContactFrames,
    worstSteadyPalmOpposingDot,
    maxSteadyGripGapM: Math.round(maxSteadyGripGapM * 1e6) / 1e6,
    maxBoneDriftM: Math.round(maxBoneDriftM * 1e6) / 1e6,
    handoverFrame,
    handoverJumpM,
    initialOwner,
    finalOwner: propOwner,
    ownershipTransitions,
    frames,
  };
}
