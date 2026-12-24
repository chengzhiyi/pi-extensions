// Balance-aware flat-ground bipedal locomotion (start, walk, jog, turn, hard-stop)
// with heel-to-toe roll, zero bone stretch (rigid 2-Bone IK), <= 1% leg-length flat-stance drift,
// and direct integration with Motion QA (#38) and Support/Balance (#42).

import type { Vec3 } from './types.ts';
import type { CharacterRigDefinition } from './animation.ts';
import { solveTwoBoneIk } from './rig.ts';
import { evaluateBipedalLocomotion, type BipedalLocomotionRoute } from './acting.ts';
import {
  analyzeMotionQaTrajectory,
  type MotionQaFootContactSample,
  type MotionQaJointSample,
  type MotionQaReport,
  type MotionQaSupportState,
  type MotionQaTrajectoryFrame,
} from './motion-qa.ts';
import { computeDynamicCapturePointXZ } from './body-balance.ts';

export type LocomotionPhaseKind = 'start' | 'walk' | 'jog' | 'turn' | 'hard_stop' | 'idle';

export interface LocomotionSegmentSpec {
  phase: LocomotionPhaseKind;
  durationSec: number;
  targetSpeedMps: number;
  /** Target yaw heading in radians (turn segments smoothly slew heading). */
  targetYawRad: number;
}

export interface LocomotionV2Plan {
  id: string;
  fps: number;
  groundY?: number;
  segments: LocomotionSegmentSpec[];
  /** Enable support/XCoM balance feedback lean & stride compensation (false = legacy baseline). */
  balanceFeedbackEnabled?: boolean;
}

export interface FootprintEvent {
  stepIndex: number;
  side: 'left' | 'right';
  phase: LocomotionPhaseKind;
  plantFrame: number;
  toeOffFrame: number;
  positionXZ: [number, number];
  yawRad: number;
  strideLengthM: number;
}

export interface LocomotionV2FrameSample {
  frame: number;
  timeSec: number;
  phase: LocomotionPhaseKind;
  speedMps: number;
  accelerationMps2: number;
  pelvisPosition: Vec3;
  pelvisYawRad: number;
  torsoForwardLeanRad: number;
  leftFootState: MotionQaSupportState;
  rightFootState: MotionQaSupportState;
  leftFootPos: Vec3;
  leftToePos: Vec3;
  rightFootPos: Vec3;
  rightToePos: Vec3;
  leftKneePos: Vec3;
  rightKneePos: Vec3;
  airborneFrame: boolean;
  maxLegBoneDriftM: number;
  xcomXZ: [number, number];
}

export interface LocomotionV2EvaluationResult {
  ok: boolean;
  rigId: string;
  legLengthM: number;
  fps: number;
  totalFrames: number;
  balanceFeedbackEnabled: boolean;
  hasWalkSupportFrames: boolean;
  airborneFrameCount: number;
  decelerationFrameCount: number;
  maxFlatStanceDriftM: number;
  maxFlatStanceDriftLegRatio: number;
  maxLegBoneDriftM: number;
  footprints: FootprintEvent[];
  frames: LocomotionV2FrameSample[];
  motionQa: MotionQaReport;
  evalDurationMs: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep(t: number): number {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
}

function dist3(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function extractLegDimensions(rig: CharacterRigDefinition): {
  pelvisHeightM: number;
  thighLenM: number;
  shinLenM: number;
  hipHalfWidthM: number;
  footLengthM: number;
} {
  const bySlot = new Map<string, Vec3>();
  for (const j of rig.joints) {
    if (j.slot) bySlot.set(j.slot, j.restPosition);
  }
  const kneeL = bySlot.get('knee_l');
  const ankleL = bySlot.get('ankle_l');
  const hipL = bySlot.get('hip_l');
  const thighLenM = kneeL ? Math.hypot(kneeL[0], kneeL[1], kneeL[2]) : (rig.proportions?.legLength ?? 0.72) * 0.52;
  const shinLenM = ankleL ? Math.hypot(ankleL[0], ankleL[1], ankleL[2]) : (rig.proportions?.legLength ?? 0.72) * 0.48;
  const hipHalfWidthM = hipL ? Math.max(0.06, Math.abs(hipL[0])) : (rig.proportions?.height ?? 1.5) * 0.075;
  const legLen = thighLenM + shinLenM;
  return {
    pelvisHeightM: legLen * 0.96,
    thighLenM,
    shinLenM,
    hipHalfWidthM,
    footLengthM: Math.max(0.11, legLen * 0.24),
  };
}

export function createStandardLocomotionRoutePlan(options: {
  speedScale?: number;
  balanceFeedbackEnabled?: boolean;
  fps?: number;
} = {}): LocomotionV2Plan {
  const s = options.speedScale ?? 1.0;
  return {
    id: `loco_route_s${s}`,
    fps: options.fps ?? 25,
    groundY: 0,
    balanceFeedbackEnabled: options.balanceFeedbackEnabled ?? true,
    segments: [
      { phase: 'start', durationSec: 0.6, targetSpeedMps: 1.15 * s, targetYawRad: 0 },
      { phase: 'walk', durationSec: 1.6, targetSpeedMps: 1.25 * s, targetYawRad: 0 },
      { phase: 'jog', durationSec: 1.6, targetSpeedMps: 2.65 * s, targetYawRad: 0 },
      { phase: 'turn', durationSec: 1.0, targetSpeedMps: 1.35 * s, targetYawRad: Math.PI * 0.35 },
      { phase: 'hard_stop', durationSec: 0.9, targetSpeedMps: 0.0, targetYawRad: Math.PI * 0.35 },
    ],
  };
}

export function evaluateLocomotionV2(
  rig: CharacterRigDefinition,
  plan: LocomotionV2Plan,
): LocomotionV2EvaluationResult {
  const t0 = performance.now();
  const fps = Math.max(10, plan.fps || 25);
  const dt = 1 / fps;
  const groundY = plan.groundY ?? 0;
  const feedbackOn = plan.balanceFeedbackEnabled ?? true;

  const dims = extractLegDimensions(rig);
  const legLengthM = dims.thighLenM + dims.shinLenM;
  const totalDurationSec = plan.segments.reduce((acc, s) => acc + Math.max(0, s.durationSec), 0);
  const totalFrames = Math.max(2, Math.round(totalDurationSec * fps) + 1);

  // Also sample legacy acting.ts baseline route at t=0 for continuity compatibility
  const legacyRouteProbe: BipedalLocomotionRoute = {
    id: `${plan.id}_probe`,
    actorId: rig.id,
    waypoints: [
      { time: 0, position: [0, groundY, 0], mode: 'walk' },
      { time: Math.max(0.5, totalDurationSec), position: [0, groundY, 1.0], mode: 'walk' },
    ],
  };
  evaluateBipedalLocomotion(legacyRouteProbe, 0);

  // 1. Pre-integrate smooth, speed-responsive root motion & phase timeline deterministically
  interface RootSample {
    frame: number;
    timeSec: number;
    phase: LocomotionPhaseKind;
    posXZ: [number, number];
    velXZ: [number, number];
    speed: number;
    accel: number;
    yaw: number;
    distanceTraveled: number;
  }

  const rootTimeline: RootSample[] = [];
  let px = 0;
  let pz = 0;
  let speed = 0;
  let yaw = plan.segments[0]?.targetYawRad ?? 0;
  let distAcc = 0;

  const resolveSegment = (t: number): { seg: LocomotionSegmentSpec; localT: number } => {
    let acc = 0;
    for (const seg of plan.segments) {
      if (t <= acc + seg.durationSec + 1e-9 || seg === plan.segments[plan.segments.length - 1]) {
        const localT = seg.durationSec > 1e-6 ? clamp((t - acc) / seg.durationSec, 0, 1) : 1;
        return { seg, localT };
      }
      acc += seg.durationSec;
    }
    return { seg: { phase: 'idle', durationSec: 1, targetSpeedMps: 0, targetYawRad: 0 }, localT: 1 };
  };

  let decelerationFrameCount = 0;
  for (let f = 0; f < totalFrames; f++) {
    const timeSec = f * dt;
    const { seg } = resolveSegment(timeSec);
    const maxAccel = seg.phase === 'hard_stop' ? 4.2 : seg.phase === 'jog' ? 3.2 : 2.4;
    const dv = clamp(seg.targetSpeedMps - speed, -maxAccel * dt, maxAccel * dt);
    const prevSpeed = speed;
    speed = Math.max(0, speed + dv);
    const accel = (speed - prevSpeed) / dt;
    if (seg.phase === 'hard_stop' && accel < -0.1) decelerationFrameCount++;

    const yawDiff = seg.targetYawRad - yaw;
    const maxYawRate = 1.6;
    yaw += clamp(yawDiff, -maxYawRate * dt, maxYawRate * dt);

    const vx = Math.sin(yaw) * speed;
    const vz = Math.cos(yaw) * speed;
    if (f > 0) {
      px += vx * dt;
      pz += vz * dt;
      distAcc += speed * dt;
    }
    rootTimeline.push({
      frame: f,
      timeSec,
      phase: seg.phase,
      posXZ: [px, pz],
      velXZ: [vx, vz],
      speed,
      accel,
      yaw,
      distanceTraveled: distAcc,
    });
  }

  // 2. Generate deterministic speed-responsive stride/footprint schedule with heel-to-toe roll & jog flight
  // Stride length scales with sqrt(speed * legLengthM) so faster speeds produce genuinely longer strides & faster cadence!
  const footprints: FootprintEvent[] = [];
  interface FootScheduleItem {
    side: 'left' | 'right';
    plantFrame: number;
    rollStartFrame: number;
    toeOffFrame: number;
    posXZ: [number, number];
    yaw: number;
    phase: LocomotionPhaseKind;
  }
  const footSchedule: { left: FootScheduleItem[]; right: FootScheduleItem[] } = { left: [], right: [] };

  const footLateralOffset = (side: 'left' | 'right', yawRad: number): [number, number] => {
    const sign = side === 'left' ? -1 : 1;
    const rx = Math.cos(yawRad) * dims.hipHalfWidthM * sign;
    const rz = -Math.sin(yawRad) * dims.hipHalfWidthM * sign;
    return [rx, rz];
  };

  // Start planted at frame 0 for both feet
  const initL = footLateralOffset('left', rootTimeline[0]!.yaw);
  const initR = footLateralOffset('right', rootTimeline[0]!.yaw);
  footSchedule.left.push({
    side: 'left',
    plantFrame: 0,
    rollStartFrame: 4,
    toeOffFrame: 7,
    posXZ: [initL[0], initL[1]],
    yaw: rootTimeline[0]!.yaw,
    phase: 'start',
  });
  footSchedule.right.push({
    side: 'right',
    plantFrame: 0,
    rollStartFrame: 9,
    toeOffFrame: 12,
    posXZ: [initR[0], initR[1]],
    yaw: rootTimeline[0]!.yaw,
    phase: 'start',
  });

  let nextSide: 'left' | 'right' = 'left';
  let cursorFrame = 7;
  let stepCounter = 0;

  while (cursorFrame < totalFrames - 1) {
    const r = rootTimeline[cursorFrame]!;
    if (r.speed < 0.08 && r.phase === 'hard_stop') {
      // Plant final stopping stance cleanly under current pelvis
      for (const sSide of ['left', 'right'] as const) {
        const off = footLateralOffset(sSide, r.yaw);
        const lastList = footSchedule[sSide];
        const prevItem = lastList[lastList.length - 1]!;
        if (prevItem.toeOffFrame < totalFrames - 1) {
          const plantF = Math.min(totalFrames - 1, cursorFrame + (sSide === nextSide ? 0 : 3));
          const pos: [number, number] = [r.posXZ[0] + off[0], r.posXZ[1] + off[1]];
          lastList.push({
            side: sSide,
            plantFrame: plantF,
            rollStartFrame: totalFrames,
            toeOffFrame: totalFrames,
            posXZ: pos,
            yaw: r.yaw,
            phase: 'hard_stop',
          });
          footprints.push({
            stepIndex: ++stepCounter,
            side: sSide,
            phase: 'hard_stop',
            plantFrame: plantF,
            toeOffFrame: totalFrames - 1,
            positionXZ: pos,
            yawRad: r.yaw,
            strideLengthM: Math.hypot(pos[0] - prevItem.posXZ[0], pos[1] - prevItem.posXZ[1]),
          });
        }
      }
      break;
    }

    const isJog = r.phase === 'jog' || r.speed > 1.95;
    // Speed-responsive step duration & stance ratio:
    // Walk has duty factor ~0.62 (overlapping double stance); Jog has duty factor ~0.36 (true airborne flight frames!)
    const stepPeriodSec = clamp(0.52 / Math.max(0.5, Math.sqrt(Math.max(0.3, r.speed) / Math.max(0.4, legLengthM))), 0.24, 0.54);
    const stepFrames = Math.max(5, Math.round(stepPeriodSec * fps));
    const dutyFactor = isJog ? 0.36 : 0.64;
    const stanceFrames = Math.max(3, Math.round(stepFrames * 2 * dutyFactor));
    const flatFrames = Math.max(2, Math.round(stanceFrames * 0.65));

    const plantF = Math.min(totalFrames - 1, cursorFrame + (isJog ? Math.max(2, Math.round(stepFrames * 0.28)) : 1));
    const rollStartF = Math.min(totalFrames - 1, plantF + flatFrames);
    const toeOffF = Math.min(totalFrames - 1, plantF + stanceFrames);

    // Place footprint at mid-stance root position + XCoM lead compensation when balanceFeedbackEnabled
    const midF = Math.min(totalFrames - 1, Math.round((plantF + rollStartF) * 0.5));
    const midRoot = rootTimeline[midF]!;
    const off = footLateralOffset(nextSide, midRoot.yaw);
    const xcomLead = feedbackOn ? 0.04 * clamp(midRoot.accel, -3, 3) : 0;
    const pos: [number, number] = [
      midRoot.posXZ[0] + off[0] + Math.sin(midRoot.yaw) * xcomLead,
      midRoot.posXZ[1] + off[1] + Math.cos(midRoot.yaw) * xcomLead,
    ];

    const list = footSchedule[nextSide];
    const prevItem = list[list.length - 1]!;
    // Ensure non-overlapping toeOff for same foot
    if (prevItem.toeOffFrame >= plantF) {
      prevItem.toeOffFrame = Math.max(prevItem.plantFrame + 1, plantF - 2);
      prevItem.rollStartFrame = Math.min(prevItem.rollStartFrame, prevItem.toeOffFrame);
    }

    list.push({
      side: nextSide,
      plantFrame: plantF,
      rollStartFrame: rollStartF,
      toeOffFrame: toeOffF,
      posXZ: pos,
      yaw: midRoot.yaw,
      phase: midRoot.phase,
    });

    footprints.push({
      stepIndex: ++stepCounter,
      side: nextSide,
      phase: midRoot.phase,
      plantFrame: plantF,
      toeOffFrame: toeOffF,
      positionXZ: pos,
      yawRad: midRoot.yaw,
      strideLengthM: Math.round(Math.hypot(pos[0] - prevItem.posXZ[0], pos[1] - prevItem.posXZ[1]) * 1e4) / 1e4,
    });

    cursorFrame += stepFrames;
    nextSide = nextSide === 'left' ? 'right' : 'left';
  }

  // 3. Evaluate exact foot state, heel-to-toe roll, rigid 2-Bone IK legs & Motion QA every frame
  const evalFootAtFrame = (
    side: 'left' | 'right',
    f: number,
  ): { pos: Vec3; toePos: Vec3; state: MotionQaSupportState } => {
    const list = footSchedule[side];
    for (let i = 0; i < list.length; i++) {
      const item = list[i]!;
      const toeDirX = Math.sin(item.yaw) * dims.footLengthM * 0.65;
      const toeDirZ = Math.cos(item.yaw) * dims.footLengthM * 0.65;

      if (f >= item.plantFrame && f <= item.toeOffFrame) {
        if (f <= item.rollStartFrame) {
          // Strictly planted flat_stance -> 0 mm horizontal drift!
          const pos: Vec3 = [item.posXZ[0], groundY, item.posXZ[1]];
          const toePos: Vec3 = [item.posXZ[0] + toeDirX, groundY, item.posXZ[1] + toeDirZ];
          return { pos, toePos, state: 'flat_stance' };
        }
        // Heel-to-toe roll: toe pivot stays strictly pinned on ground while heel lifts!
        const rollSpan = Math.max(1, item.toeOffFrame - item.rollStartFrame);
        const u = smoothstep((f - item.rollStartFrame) / rollSpan);
        const toePos: Vec3 = [item.posXZ[0] + toeDirX, groundY, item.posXZ[1] + toeDirZ];
        const heelLiftY = u * dims.footLengthM * 0.42;
        const pos: Vec3 = [
          lerp(item.posXZ[0], toePos[0] - toeDirX * 0.72, u),
          groundY + heelLiftY,
          lerp(item.posXZ[1], toePos[2] - toeDirZ * 0.72, u),
        ];
        return { pos, toePos, state: 'toe_roll' };
      }

      const next = list[i + 1];
      if (next && f > item.toeOffFrame && f < next.plantFrame) {
        const swingSpan = Math.max(1, next.plantFrame - item.toeOffFrame);
        const u = clamp((f - item.toeOffFrame) / swingSpan, 0, 1);
        const su = smoothstep(u);
        const isJog = item.phase === 'jog' || next.phase === 'jog';
        const swingPeakY = isJog ? legLengthM * 0.22 : legLengthM * 0.12;
        const y = groundY + Math.sin(u * Math.PI) * swingPeakY;
        const x = lerp(item.posXZ[0], next.posXZ[0], su);
        const z = lerp(item.posXZ[1], next.posXZ[1], su);
        const yawMid = lerp(item.yaw, next.yaw, su);
        const pos: Vec3 = [x, y, z];
        const toePos: Vec3 = [
          x + Math.sin(yawMid) * dims.footLengthM * 0.65,
          y,
          z + Math.cos(yawMid) * dims.footLengthM * 0.65,
        ];
        return { pos, toePos, state: 'airborne_run' };
      }
    }

    const last = list[list.length - 1]!;
    const pos: Vec3 = [last.posXZ[0], groundY, last.posXZ[1]];
    return {
      pos,
      toePos: [
        last.posXZ[0] + Math.sin(last.yaw) * dims.footLengthM * 0.65,
        groundY,
        last.posXZ[1] + Math.cos(last.yaw) * dims.footLengthM * 0.65,
      ],
      state: 'flat_stance',
    };
  };

  const frames: LocomotionV2FrameSample[] = [];
  const qaTrajectory: MotionQaTrajectoryFrame[] = [];
  let hasWalkSupportFrames = false;
  let airborneFrameCount = 0;
  let maxLegBoneDriftM = 0;

  for (let f = 0; f < totalFrames; f++) {
    const r = rootTimeline[f]!;
    const leftF = evalFootAtFrame('left', f);
    const rightF = evalFootAtFrame('right', f);
    const airborneFrame = leftF.state === 'airborne_run' && rightF.state === 'airborne_run';
    if (airborneFrame) airborneFrameCount++;
    if (r.phase === 'walk' && (leftF.state === 'flat_stance' || rightF.state === 'flat_stance')) {
      hasWalkSupportFrames = true;
    }

    // Pelvis vertical oscillation + balance-feedback lean
    const bounce = airborneFrame
      ? 0.035 * legLengthM
      : r.speed > 0.1
        ? -0.025 * legLengthM * Math.abs(Math.sin(r.timeSec * (r.phase === 'jog' ? 10 : 6.5)))
        : 0;
    const maxReach = (dims.thighLenM + dims.shinLenM) * 0.992;

    // Clamp pelvis Y so planted feet NEVER force over-extension of leg IK!
    let pelvisY = groundY + dims.pelvisHeightM + bounce;
    const hipLOff = footLateralOffset('left', r.yaw);
    const hipROff = footLateralOffset('right', r.yaw);
    const hipBaseL: Vec3 = [r.posXZ[0] + hipLOff[0], pelvisY, r.posXZ[1] + hipLOff[1]];
    const hipBaseR: Vec3 = [r.posXZ[0] + hipROff[0], pelvisY, r.posXZ[1] + hipROff[1]];

    for (const [hipB, footP] of [
      [hipBaseL, leftF.pos],
      [hipBaseR, rightF.pos],
    ] as const) {
      const horiz = Math.hypot(footP[0] - hipB[0], footP[2] - hipB[2]);
      if (horiz < maxReach) {
        const maxAllowedDy = Math.sqrt(Math.max(0.01, maxReach * maxReach - horiz * horiz));
        pelvisY = Math.min(pelvisY, footP[1] + maxAllowedDy);
      }
    }

    const pelvisPosition: Vec3 = [r.posXZ[0], pelvisY, r.posXZ[1]];
    const hipL: Vec3 = [r.posXZ[0] + hipLOff[0], pelvisY, r.posXZ[1] + hipLOff[1]];
    const hipR: Vec3 = [r.posXZ[0] + hipROff[0], pelvisY, r.posXZ[1] + hipROff[1]];

    // Forward pole hint for knees (+forward along current yaw)
    const poleDir: Vec3 = [Math.sin(r.yaw), 0.1, Math.cos(r.yaw)];

    const solveLeg = (hip: Vec3, foot: Vec3): { knee: Vec3; ankle: Vec3 } => {
      const restKnee: Vec3 = [hip[0], hip[1] - dims.thighLenM, hip[2]];
      const restAnkle: Vec3 = [hip[0], hip[1] - dims.thighLenM - dims.shinLenM, hip[2]];
      const ik = solveTwoBoneIk({
        upperWorldPos: hip,
        lowerWorldPos: restKnee,
        endWorldPos: restAnkle,
        targetWorldPos: foot,
        poleHint: poleDir,
      });
      const upperErr = Math.abs(dist3(hip, ik.solvedLowerWorldPos) - dims.thighLenM);
      const lowerErr = Math.abs(dist3(ik.solvedLowerWorldPos, ik.solvedEndWorldPos) - dims.shinLenM);
      maxLegBoneDriftM = Math.max(maxLegBoneDriftM, upperErr, lowerErr);
      return { knee: ik.solvedLowerWorldPos, ankle: ik.solvedEndWorldPos };
    };

    const legL = solveLeg(hipL, leftF.pos);
    const legR = solveLeg(hipR, rightF.pos);

    const torsoForwardLeanRad = feedbackOn
      ? clamp(r.speed * 0.065 + r.accel * 0.045, -0.22, 0.28)
      : clamp(r.speed * 0.02, 0, 0.08);
    const xcomXZ = computeDynamicCapturePointXZ(pelvisPosition, [r.velXZ[0], 0, r.velXZ[1]]);

    const qaJoints: MotionQaJointSample[] = [
      { jointId: 'pelvis', parentId: null, slot: 'pelvis', worldPosition: pelvisPosition },
      { jointId: 'hip_l', parentId: 'pelvis', slot: 'hip_l', worldPosition: hipL, referenceLengthM: dims.hipHalfWidthM },
      { jointId: 'knee_l', parentId: 'hip_l', slot: 'knee_l', worldPosition: legL.knee, referenceLengthM: dims.thighLenM },
      { jointId: 'foot_l', parentId: 'knee_l', slot: 'foot_l', worldPosition: legL.ankle, referenceLengthM: dims.shinLenM },
      { jointId: 'hip_r', parentId: 'pelvis', slot: 'hip_r', worldPosition: hipR, referenceLengthM: dims.hipHalfWidthM },
      { jointId: 'knee_r', parentId: 'hip_r', slot: 'knee_r', worldPosition: legR.knee, referenceLengthM: dims.thighLenM },
      { jointId: 'foot_r', parentId: 'knee_r', slot: 'foot_r', worldPosition: legR.ankle, referenceLengthM: dims.shinLenM },
    ];
    const qaFeet: MotionQaFootContactSample[] = [
      {
        side: 'left',
        jointId: 'foot_l',
        worldPosition: legL.ankle,
        toePosition: leftF.toePos,
        supportState: leftF.state,
        groundY,
        evidenceSource: 'measured_contact',
        hasMeasuredForce: false,
      },
      {
        side: 'right',
        jointId: 'foot_r',
        worldPosition: legR.ankle,
        toePosition: rightF.toePos,
        supportState: rightF.state,
        groundY,
        evidenceSource: 'measured_contact',
        hasMeasuredForce: false,
      },
    ];
    qaTrajectory.push({
      frame: f,
      timeSec: Math.round(r.timeSec * 1e6) / 1e6,
      rigs: [{ rigId: rig.id, joints: qaJoints, feet: qaFeet }],
    });

    frames.push({
      frame: f,
      timeSec: Math.round(r.timeSec * 1e6) / 1e6,
      phase: r.phase,
      speedMps: Math.round(r.speed * 1e4) / 1e4,
      accelerationMps2: Math.round(r.accel * 1e4) / 1e4,
      pelvisPosition,
      pelvisYawRad: Math.round(r.yaw * 1e5) / 1e5,
      torsoForwardLeanRad: Math.round(torsoForwardLeanRad * 1e5) / 1e5,
      leftFootState: leftF.state,
      rightFootState: rightF.state,
      leftFootPos: legL.ankle,
      leftToePos: leftF.toePos,
      rightFootPos: legR.ankle,
      rightToePos: rightF.toePos,
      leftKneePos: legL.knee,
      rightKneePos: legR.knee,
      airborneFrame,
      maxLegBoneDriftM,
      xcomXZ,
    });
  }

  const footSlipLimit = Math.max(0.005, legLengthM * 0.01);
  const motionQa = analyzeMotionQaTrajectory(qaTrajectory, {
    fps,
    thresholds: { boneLengthRatio: 0.01, footSlipM: footSlipLimit, groundPenetrationM: 0.01 },
  });
  const maxFlatStanceDriftM = motionQa.coverage.foot_slip.maxMeasuredValue ?? 0;

  return {
    ok: motionQa.coverage.bone_length.anomalyCount === 0 && maxFlatStanceDriftM <= legLengthM * 0.01 + 1e-6,
    rigId: rig.id,
    legLengthM: Math.round(legLengthM * 1e4) / 1e4,
    fps,
    totalFrames,
    balanceFeedbackEnabled: feedbackOn,
    hasWalkSupportFrames,
    airborneFrameCount,
    decelerationFrameCount,
    maxFlatStanceDriftM: Math.round(maxFlatStanceDriftM * 1e6) / 1e6,
    maxFlatStanceDriftLegRatio: Math.round((maxFlatStanceDriftM / Math.max(0.1, legLengthM)) * 1e6) / 1e6,
    maxLegBoneDriftM: Math.round(maxLegBoneDriftM * 1e6) / 1e6,
    footprints,
    frames,
    motionQa,
    evalDurationMs: Math.round((performance.now() - t0) * 1000) / 1000,
  };
}
