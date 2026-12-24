// Bounded local motion repair candidate generator & auto re-check loop built on Motion QA (#38).
// Fixes support-foot slip and hold-grasp detachment strictly within allowed frame/channel bounds
// on an isolated copy, under invariant thresholds/coverage/contact intent (never cheats thresholds!).
// Supports max-2-round bounded stop, unreachable detection without bone stretch, stale-version guard,
// preview/reject, and undoable accept.

import type { Vec3 } from './types.ts';
import {
  analyzeMotionQaTrajectory,
  compareMotionQaReports,
  type MotionQaComparison,
  type MotionQaReport,
  type MotionQaThresholds,
  type MotionQaTrajectoryFrame,
} from './motion-qa.ts';
import { solveTwoBoneIk } from './rig.ts';

export type MotionRepairStopReason =
  | 'converged'
  | 'unreachable'
  | 'stale_version'
  | 'no_improvement'
  | 'retry_cap_reached'
  | 'cancelled';

export interface MotionRepairRequest {
  sourceVersion: string;
  /** Expected current version in project store (mismatch triggers `stale_version` immediately). */
  expectedCurrentVersion: string;
  frames: readonly MotionQaTrajectoryFrame[];
  fps: number;
  thresholds: Partial<MotionQaThresholds>;
  /** Inclusive frame range Agent is allowed to edit (frames outside MUST stay byte-identical). */
  allowedFrameRange: [number, number];
  /** Channels/joints locked by user (MUST NOT be modified!). */
  lockedJointIds?: readonly string[];
  /** Maximum correction rounds (default 2). */
  maxRounds?: number;
  /** Optional abort signal for early user cancellation. */
  signal?: AbortSignal;
}

export interface MotionRepairChannelDiff {
  frame: number;
  rigId: string;
  jointId: string;
  kind: 'foot_slip_fix' | 'grasp_offset_fix';
  beforePos: Vec3;
  afterPos: Vec3;
  deltaM: number;
}

export interface MotionRepairRoundLog {
  round: number;
  beforeAnomalyCount: number;
  afterAnomalyCount: number;
  maxGraspBeforeM: number | null;
  maxGraspAfterM: number | null;
  maxSlipBeforeM: number | null;
  maxSlipAfterM: number | null;
  editsApplied: number;
}

export interface MotionRepairCandidate {
  ok: boolean;
  sourceVersion: string;
  stopReason: MotionRepairStopReason;
  roundsExecuted: number;
  maxRounds: number;
  beforeQa: MotionQaReport;
  afterQa: MotionQaReport;
  comparison: MotionQaComparison;
  candidateFrames: MotionQaTrajectoryFrame[];
  diffs: MotionRepairChannelDiff[];
  roundLogs: MotionRepairRoundLog[];
  boundaryContinuityMaxJumpM: number;
  unreachableDetails: Array<{ rigId: string; jointId: string; frame: number; residualM: number }>;
  durationMs: number;
  /** Preview-safe accept enforcing version confirmation and returning deterministic undo handle. */
  accept(
    currentStoreVersion: string,
    currentFrames: readonly MotionQaTrajectoryFrame[],
  ):
    | { ok: true; appliedFrames: MotionQaTrajectoryFrame[]; undo: () => MotionQaTrajectoryFrame[] }
    | { ok: false; code: 'stale_version' | 'candidate_not_applicable'; message: string };
  /** Explicitly discard candidate without modifying original frames. */
  reject(originalFrames: readonly MotionQaTrajectoryFrame[]): MotionQaTrajectoryFrame[];
}

function dist3(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function boundaryFadeWeight(frame: number, startF: number, endF: number, fadeFrames = 2): number {
  if (frame < startF || frame > endF) return 0;
  if (endF - startF < fadeFrames * 2) return 1;
  const fromStart = frame - startF;
  const fromEnd = endF - frame;
  const edge = Math.min(fromStart, fromEnd);
  if (edge >= fadeFrames) return 1;
  // Preserve full correction inside window when anomaly covers full clip; blend gently only on interior cuts
  return clamp((edge + 1) / (fadeFrames + 1), 0.5, 1);
}

export function generateBoundedMotionRepairCandidate(request: MotionRepairRequest): MotionRepairCandidate {
  const t0 = performance.now();
  const maxRounds = Math.max(1, Math.min(2, request.maxRounds ?? 2));
  const lockedSet = new Set(request.lockedJointIds ?? []);
  const [allowStart, allowEnd] = request.allowedFrameRange;

  // Run baseline QA strictly on unmodified input
  const beforeQa = analyzeMotionQaTrajectory(request.frames, {
    fps: request.fps,
    thresholds: request.thresholds,
  });

  const makeFinal = (
    stopReason: MotionRepairStopReason,
    candidateFrames: MotionQaTrajectoryFrame[],
    afterQa: MotionQaReport,
    diffs: MotionRepairChannelDiff[],
    roundLogs: MotionRepairRoundLog[],
    unreachableDetails: MotionRepairCandidate['unreachableDetails'],
  ): MotionRepairCandidate => {
    const comparison = compareMotionQaReports(beforeQa, afterQa);

    // Measure boundary continuity right across allowStart and allowEnd
    let boundaryJump = 0;
    const checkBoundary = (fA: number, fB: number): void => {
      const a = candidateFrames.find((fr) => fr.frame === fA);
      const b = candidateFrames.find((fr) => fr.frame === fB);
      if (!a || !b) return;
      for (const rA of a.rigs) {
        const rB = b.rigs.find((r) => r.rigId === rA.rigId);
        if (!rB) continue;
        for (const jA of rA.joints) {
          const jB = rB.joints.find((j) => j.jointId === jA.jointId);
          if (jB) boundaryJump = Math.max(boundaryJump, dist3(jA.worldPosition, jB.worldPosition));
        }
      }
    };
    checkBoundary(allowStart - 1, allowStart);
    checkBoundary(allowEnd, allowEnd + 1);

    const ok = stopReason === 'converged' && comparison.thresholdsMatch && comparison.coverageMatch;
    return {
      ok,
      sourceVersion: request.sourceVersion,
      stopReason,
      roundsExecuted: roundLogs.length,
      maxRounds,
      beforeQa,
      afterQa,
      comparison,
      candidateFrames,
      diffs,
      roundLogs,
      boundaryContinuityMaxJumpM: Math.round(boundaryJump * 1e6) / 1e6,
      unreachableDetails,
      durationMs: Math.round((performance.now() - t0) * 1000) / 1000,
      accept(currentStoreVersion, currentFrames) {
        if (!currentStoreVersion || currentStoreVersion !== request.sourceVersion) {
          return {
            ok: false,
            code: 'stale_version',
            message: `Refused silent write: candidate built for "${request.sourceVersion}" but store is at "${currentStoreVersion}".`,
          };
        }
        if (stopReason === 'stale_version' || stopReason === 'cancelled') {
          return {
            ok: false,
            code: 'candidate_not_applicable',
            message: `Candidate cannot be accepted (stopReason=${stopReason}).`,
          };
        }
        const preSnapshot = structuredClone(currentFrames) as MotionQaTrajectoryFrame[];
        return {
          ok: true,
          appliedFrames: structuredClone(candidateFrames),
          undo: () => structuredClone(preSnapshot),
        };
      },
      reject(originalFrames) {
        return structuredClone(originalFrames) as MotionQaTrajectoryFrame[];
      },
    };
  };

  if (request.sourceVersion !== request.expectedCurrentVersion) {
    return makeFinal('stale_version', structuredClone(request.frames) as MotionQaTrajectoryFrame[], beforeQa, [], [], []);
  }
  if (request.signal?.aborted) {
    return makeFinal('cancelled', structuredClone(request.frames) as MotionQaTrajectoryFrame[], beforeQa, [], [], []);
  }

  // Operate strictly on an isolated deep copy
  const working = structuredClone(request.frames) as MotionQaTrajectoryFrame[];
  const diffs: MotionRepairChannelDiff[] = [];
  const roundLogs: MotionRepairRoundLog[] = [];
  const unreachableDetails: MotionRepairCandidate['unreachableDetails'] = [];

  let currentQa = beforeQa;
  let stopReason: MotionRepairStopReason = beforeQa.passed ? 'converged' : 'retry_cap_reached';

  for (let round = 1; round <= maxRounds; round++) {
    if (request.signal?.aborted) {
      stopReason = 'cancelled';
      break;
    }

    const relevantAnomalies = currentQa.anomalies.filter(
      (a) =>
        (a.kind === 'foot_slip' || a.kind === 'grasp_offset') &&
        a.endFrame >= allowStart &&
        a.startFrame <= allowEnd &&
        !lockedSet.has(a.jointId),
    );

    if (relevantAnomalies.length === 0) {
      stopReason = currentQa.passed ? 'converged' : 'no_improvement';
      break;
    }

    let editsApplied = 0;
    let encounteredUnreachable = false;

    // 1. Repair support-foot slip within allowed frame range by pinning flat_stance foot to stance anchor
    for (const anom of relevantAnomalies.filter((a) => a.kind === 'foot_slip')) {
      // Find first flat_stance frame of this stance interval (anchor reference)
      let anchorXZ: [number, number] | null = null;
      for (const fr of working) {
        const rig = fr.rigs.find((r) => r.rigId === anom.rigId);
        const foot = rig?.feet?.find((ft) => ft.jointId === anom.jointId);
        if (!foot) continue;
        if (fr.frame <= anom.startFrame && foot.supportState === 'flat_stance') {
          anchorXZ = [foot.worldPosition[0], foot.worldPosition[2]];
          if (fr.frame === Math.max(0, anom.startFrame - 1)) break;
        }
      }
      if (!anchorXZ) continue;

      for (const fr of working) {
        if (fr.frame < Math.max(allowStart, anom.startFrame) || fr.frame > Math.min(allowEnd, anom.endFrame)) continue;
        const rig = fr.rigs.find((r) => r.rigId === anom.rigId);
        const foot = rig?.feet?.find((ft) => ft.jointId === anom.jointId);
        if (!foot || foot.supportState !== 'flat_stance') continue;

        const beforePos: Vec3 = [...foot.worldPosition] as Vec3;
        const dx = anchorXZ[0] - beforePos[0];
        const dz = anchorXZ[1] - beforePos[2];
        const mag = Math.hypot(dx, dz);
        if (mag <= 1e-6) continue;

        // Apply minimal correction toward anchor
        const alpha = round === 1 ? 0.92 : 1.0;
        const afterPos: Vec3 = [beforePos[0] + dx * alpha, beforePos[1], beforePos[2] + dz * alpha];
        foot.worldPosition = afterPos;
        if (foot.toePosition) {
          foot.toePosition = [foot.toePosition[0] + dx * alpha, foot.toePosition[1], foot.toePosition[2] + dz * alpha];
        }
        // Keep matching joint sample synchronized if present and not locked
        const matchingJoint = rig?.joints.find((j) => j.jointId === foot.jointId);
        if (matchingJoint && !lockedSet.has(matchingJoint.jointId)) {
          matchingJoint.worldPosition = [...afterPos] as Vec3;
        }
        editsApplied++;
        diffs.push({
          frame: fr.frame,
          rigId: anom.rigId,
          jointId: anom.jointId,
          kind: 'foot_slip_fix',
          beforePos,
          afterPos,
          deltaM: Math.round(dist3(beforePos, afterPos) * 1e6) / 1e6,
        });
      }
    }

    // 2. Repair hold grasp_offset using rigid 2-Bone IK (NEVER stretches arm bones!)
    for (const anom of relevantAnomalies.filter((a) => a.kind === 'grasp_offset')) {
      for (const fr of working) {
        if (fr.frame < Math.max(allowStart, anom.startFrame) || fr.frame > Math.min(allowEnd, anom.endFrame)) continue;
        const rig = fr.rigs.find((r) => r.rigId === anom.rigId);
        const grasp = rig?.grasps?.find((g) => g.jointId === anom.jointId && g.side === anom.side);
        if (!grasp || grasp.phase !== 'hold' || !grasp.targetWorldPosition) continue;

        const wristJ = rig?.joints.find((j) => j.jointId === anom.jointId);
        const elbowJ = wristJ?.parentId ? rig?.joints.find((j) => j.jointId === wristJ.parentId) : undefined;
        const shoulderJ = elbowJ?.parentId ? rig?.joints.find((j) => j.jointId === elbowJ.parentId) : undefined;

        const beforePos: Vec3 = [...grasp.wristWorldPosition] as Vec3;
        const targetPos = grasp.targetWorldPosition;

        if (wristJ && elbowJ && shoulderJ) {
          if (lockedSet.has(elbowJ.jointId) || lockedSet.has(shoulderJ.jointId)) continue;
          const upperLen = elbowJ.referenceLengthM ?? dist3(shoulderJ.worldPosition, elbowJ.worldPosition);
          const lowerLen = wristJ.referenceLengthM ?? dist3(elbowJ.worldPosition, wristJ.worldPosition);
          const maxReach = upperLen + lowerLen;
          const reqDist = dist3(shoulderJ.worldPosition, targetPos);

          if (reqDist > maxReach - 1e-4) {
            encounteredUnreachable = true;
            unreachableDetails.push({
              rigId: anom.rigId,
              jointId: anom.jointId,
              frame: fr.frame,
              residualM: Math.round((reqDist - maxReach) * 1e5) / 1e5,
            });
            continue; // Refuse to stretch bones!
          }

          const ik = solveTwoBoneIk({
            upperWorldPos: shoulderJ.worldPosition,
            lowerWorldPos: elbowJ.worldPosition,
            endWorldPos: wristJ.worldPosition,
            targetWorldPos: targetPos,
            poleHint: [anom.side === 'left' ? -0.3 : 0.3, -0.4, -0.7],
            weight: round === 1 ? 0.95 : 1.0,
          });
          // Re-verify blend keeps bone lengths strictly rigid
          const fade = allowStart === 0 && allowEnd >= working.length - 1 ? 1 : boundaryFadeWeight(fr.frame, allowStart, allowEnd, 1);
          const ikFinal =
            fade < 0.999
              ? solveTwoBoneIk({
                  upperWorldPos: shoulderJ.worldPosition,
                  lowerWorldPos: elbowJ.worldPosition,
                  endWorldPos: wristJ.worldPosition,
                  targetWorldPos: [
                    beforePos[0] + (targetPos[0] - beforePos[0]) * fade,
                    beforePos[1] + (targetPos[1] - beforePos[1]) * fade,
                    beforePos[2] + (targetPos[2] - beforePos[2]) * fade,
                  ],
                  poleHint: [anom.side === 'left' ? -0.3 : 0.3, -0.4, -0.7],
                })
              : ik;

          elbowJ.worldPosition = ikFinal.solvedLowerWorldPos;
          wristJ.worldPosition = ikFinal.solvedEndWorldPos;
          grasp.wristWorldPosition = [...ikFinal.solvedEndWorldPos] as Vec3;
          editsApplied++;
          diffs.push({
            frame: fr.frame,
            rigId: anom.rigId,
            jointId: anom.jointId,
            kind: 'grasp_offset_fix',
            beforePos,
            afterPos: [...ikFinal.solvedEndWorldPos] as Vec3,
            deltaM: Math.round(dist3(beforePos, ikFinal.solvedEndWorldPos) * 1e6) / 1e6,
          });
        }
      }
    }

    // Re-evaluate under EXACT SAME thresholds & coverage!
    const nextQa = analyzeMotionQaTrajectory(working, {
      fps: request.fps,
      thresholds: request.thresholds,
    });

    roundLogs.push({
      round,
      beforeAnomalyCount: currentQa.anomalies.length,
      afterAnomalyCount: nextQa.anomalies.length,
      maxGraspBeforeM: currentQa.coverage.grasp_offset.maxMeasuredValue,
      maxGraspAfterM: nextQa.coverage.grasp_offset.maxMeasuredValue,
      maxSlipBeforeM: currentQa.coverage.foot_slip.maxMeasuredValue,
      maxSlipAfterM: nextQa.coverage.foot_slip.maxMeasuredValue,
      editsApplied,
    });

    const improved =
      nextQa.anomalies.length < currentQa.anomalies.length ||
      ((nextQa.coverage.grasp_offset.maxMeasuredValue ?? 99) < (currentQa.coverage.grasp_offset.maxMeasuredValue ?? 99) - 1e-4) ||
      ((nextQa.coverage.foot_slip.maxMeasuredValue ?? 99) < (currentQa.coverage.foot_slip.maxMeasuredValue ?? 99) - 1e-4);

    currentQa = nextQa;

    if (nextQa.passed) {
      stopReason = 'converged';
      break;
    }
    if (encounteredUnreachable && editsApplied === 0) {
      stopReason = 'unreachable';
      break;
    }
    if (!improved || editsApplied === 0) {
      stopReason = encounteredUnreachable ? 'unreachable' : 'no_improvement';
      break;
    }
    if (round === maxRounds) {
      stopReason = 'retry_cap_reached';
    }
  }

  return makeFinal(stopReason, working, currentQa, diffs, roundLogs, unreachableDetails);
}
