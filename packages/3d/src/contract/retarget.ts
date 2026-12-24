// Semantic biped retargeter with bind-pose alignment, root scaling, manual override table,
// rigid 2-Bone IK contact preservation, and direct Motion QA (#38) verification (#57).
// Never mutates or stretches source/target bone lengths.

import type { Vec3 } from './types.ts';
import type {
  AnimationClipSpec,
  CharacterRigDefinition,
  ClipJointChannel,
  ContactIntentSpec,
  RigJointDefinition,
} from './animation.ts';
import { solveTwoBoneIk } from './rig.ts';
import {
  analyzeMotionQaTrajectory,
  type MotionQaFootContactSample,
  type MotionQaGraspSample,
  type MotionQaJointSample,
  type MotionQaReport,
  type MotionQaTrajectoryFrame,
} from './motion-qa.ts';

export interface SemanticBoneMappingEntry {
  sourceJointId: string;
  targetJointId: string | null;
  semanticSlot: string | null;
  confidence: 'exact_slot' | 'manual_override' | 'inferred_name' | 'ambiguous' | 'unmapped';
  reason?: string;
}

export interface RetargetContactWindow {
  id: string;
  kind: 'foot_flat' | 'hand_hold';
  side: 'left' | 'right';
  startFrame: number;
  endFrame: number;
  /** World-space target anchor in target space (optional for foot_flat where ground anchor is locked). */
  targetWorldPosM?: Vec3;
  groundY?: number;
}

export interface RetargetSourceClipInput {
  id: string;
  rig: CharacterRigDefinition;
  clip: AnimationClipSpec;
  fps: number;
  /** Optional contact windows authored/detected on source clip (`undefined` => contact checks marked unverified). */
  contactWindows?: readonly RetargetContactWindow[];
  /** Optional world-space sampled source frames (used for walk/hold retargeting). */
  sampledFrames?: ReadonlyArray<{
    frame: number;
    timeSec: number;
    pelvisPosM: Vec3;
    leftFootPosM?: Vec3;
    rightFootPosM?: Vec3;
    leftWristPosM?: Vec3;
    rightWristPosM?: Vec3;
    jointRotationsRad?: Record<string, Vec3>;
  }>;
}

export interface RetargetOptions {
  /** Manual override map `{ sourceJointId: targetJointId }` resolving ambiguities or custom bone names. */
  manualMappingOverrides?: Record<string, string>;
  /** Root translation strategy (`scale_by_leg_ratio` preserves stride proportion across height differences). */
  rootScaleMode?: 'scale_by_leg_ratio' | 'copy_raw' | 'in_place';
  /** Optional target handle/prop world positions overriding source contact positions. */
  targetContactOverrides?: Record<string, Vec3>;
  groundY?: number;
}

export interface RetargetResidualIssue {
  code: 'left_right_ambiguous' | 'missing_critical_joint' | 'target_unreachable';
  jointOrContactId: string;
  residualM?: number;
  message: string;
}

export interface RetargetResult {
  ok: boolean;
  sourceDigest: string;
  sourceRigId: string;
  targetRigId: string;
  durationSec: number;
  fps: number;
  legScaleRatio: number;
  armScaleRatio: number;
  mappingTable: SemanticBoneMappingEntry[];
  ambiguousMappings: RetargetResidualIssue[];
  missingCriticalJoints: RetargetResidualIssue[];
  unreachableContacts: RetargetResidualIssue[];
  contactsVerified: boolean;
  maxBoneLengthDriftM: number;
  maxFootFlatDriftM: number;
  maxFootFlatDriftLegRatio: number;
  maxHoldGripErrorM: number;
  targetClip: AnimationClipSpec;
  targetContacts: ContactIntentSpec[];
  motionQa: MotionQaReport;
  beforeAfterOverlay: Array<{
    frame: number;
    timeSec: number;
    sourcePelvisM: Vec3;
    targetPelvisM: Vec3;
    targetLeftFootM?: Vec3;
    targetRightFootM?: Vec3;
    targetLeftWristM?: Vec3;
    targetRightWristM?: Vec3;
  }>;
  /** Deterministic undo helper restoring a caller-provided target scene snapshot cleanly. */
  createUndoSnapshot<T>(sceneBefore: T): { undo: () => T };
}

const CRITICAL_BIPED_SLOTS = ['pelvis', 'hip_l', 'knee_l', 'foot_l', 'hip_r', 'knee_r', 'foot_r'] as const;

function fnv1a(str: string): string {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function dist3(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function rigBoneMetrics(rig: CharacterRigDefinition): {
  pelvisY: number;
  hipHalfW: number;
  thighLen: number;
  shinLen: number;
  legLen: number;
  shoulderY: number;
  shoulderHalfW: number;
  upperArmLen: number;
  forearmLen: number;
  armLen: number;
} {
  const bySlot = new Map<string, RigJointDefinition>();
  for (const j of rig.joints) if (j.slot) bySlot.set(j.slot, j);

  const lenOf = (slot: string, fallback: number): number => {
    const j = bySlot.get(slot);
    if (!j) return fallback;
    if (typeof j.referenceLength === 'number' && j.referenceLength > 0) return j.referenceLength;
    const l = Math.hypot(j.restPosition[0], j.restPosition[1], j.restPosition[2]);
    return l > 1e-4 ? l : fallback;
  };

  const h = rig.proportions?.height ?? 1.5;
  const thighLen = lenOf('knee_l', (rig.proportions?.legLength ?? h * 0.48) * 0.52);
  const shinLen = lenOf('ankle_l', (rig.proportions?.legLength ?? h * 0.48) * 0.48);
  const legLen = thighLen + shinLen;
  const hipL = bySlot.get('hip_l');
  const hipHalfW = hipL ? Math.max(0.05, Math.abs(hipL.restPosition[0])) : h * 0.075;

  const upperArmLen = lenOf('elbow_r', (rig.proportions?.armLength ?? h * 0.36) * 0.52);
  const forearmLen = lenOf('wrist_r', (rig.proportions?.armLength ?? h * 0.36) * 0.48);
  const armLen = upperArmLen + forearmLen;
  const shR = bySlot.get('shoulder_r');
  const shoulderHalfW = shR ? Math.max(0.08, Math.abs(shR.restPosition[0])) : (rig.proportions?.shoulderWidth ?? h * 0.25) * 0.5;

  return {
    pelvisY: legLen * 0.96,
    hipHalfW,
    thighLen,
    shinLen,
    legLen,
    shoulderY: h * 0.78,
    shoulderHalfW,
    upperArmLen,
    forearmLen,
    armLen,
  };
}

export function buildSemanticBoneMapping(
  sourceRig: CharacterRigDefinition,
  targetRig: CharacterRigDefinition,
  manualOverrides: Record<string, string> = {},
): {
  mappingTable: SemanticBoneMappingEntry[];
  ambiguous: RetargetResidualIssue[];
  missingCritical: RetargetResidualIssue[];
} {
  const targetBySlot = new Map<string, RigJointDefinition>();
  const targetById = new Map<string, RigJointDefinition>();
  for (const tj of targetRig.joints) {
    targetById.set(tj.id, tj);
    if (tj.slot) targetBySlot.set(tj.slot, tj);
  }

  const mappingTable: SemanticBoneMappingEntry[] = [];
  const ambiguous: RetargetResidualIssue[] = [];
  const mappedTargetSlots = new Set<string>();

  for (const sj of sourceRig.joints) {
    const manualTargetId = manualOverrides[sj.id];
    if (manualTargetId) {
      const tj = targetById.get(manualTargetId);
      if (tj) {
        mappingTable.push({
          sourceJointId: sj.id,
          targetJointId: tj.id,
          semanticSlot: tj.slot ?? sj.slot ?? null,
          confidence: 'manual_override',
        });
        if (tj.slot) mappedTargetSlots.add(tj.slot);
        continue;
      }
    }

    if (sj.slot && targetBySlot.has(sj.slot)) {
      const tj = targetBySlot.get(sj.slot)!;
      mappingTable.push({
        sourceJointId: sj.id,
        targetJointId: tj.id,
        semanticSlot: sj.slot,
        confidence: 'exact_slot',
      });
      mappedTargetSlots.add(sj.slot);
      continue;
    }

    // Check for ambiguous L/R limb names (e.g., "Arm_1", "Hand_A", "Leg_01" without left/right indicator)
    const lower = sj.id.toLowerCase();
    const isPairedLimb = /(arm|hand|wrist|elbow|shoulder|leg|hip|knee|ankle|foot)/.test(lower);
    const hasSideToken = /(left|right|_l$|_r$|\.l$|\.r$|^l_|^r_)/.test(lower);
    if (isPairedLimb && !hasSideToken) {
      mappingTable.push({
        sourceJointId: sj.id,
        targetJointId: null,
        semanticSlot: null,
        confidence: 'ambiguous',
        reason: `Left/right side cannot be inferred safely from joint name "${sj.id}". Provide manualMappingOverrides.`,
      });
      ambiguous.push({
        code: 'left_right_ambiguous',
        jointOrContactId: sj.id,
        message: `Ambiguous left/right joint name "${sj.id}" requires explicit manual override.`,
      });
      continue;
    }

    // Fallback exact id match
    if (targetById.has(sj.id)) {
      const tj = targetById.get(sj.id)!;
      mappingTable.push({
        sourceJointId: sj.id,
        targetJointId: tj.id,
        semanticSlot: tj.slot ?? null,
        confidence: 'inferred_name',
      });
      if (tj.slot) mappedTargetSlots.add(tj.slot);
    } else {
      mappingTable.push({
        sourceJointId: sj.id,
        targetJointId: null,
        semanticSlot: sj.slot ?? null,
        confidence: 'unmapped',
        reason: `No target joint matches source "${sj.id}".`,
      });
    }
  }

  const missingCritical: RetargetResidualIssue[] = [];
  const criticalGroups: ReadonlyArray<{ id: string; aliases: readonly string[] }> = [
    { id: 'pelvis', aliases: ['pelvis'] },
    { id: 'hip_l', aliases: ['hip_l'] },
    { id: 'knee_l', aliases: ['knee_l'] },
    { id: 'foot_l', aliases: ['foot_l', 'ankle_l'] },
    { id: 'hip_r', aliases: ['hip_r'] },
    { id: 'knee_r', aliases: ['knee_r'] },
    { id: 'foot_r', aliases: ['foot_r', 'ankle_r'] },
  ];
  for (const grp of criticalGroups) {
    if (!grp.aliases.some((a) => targetBySlot.has(a))) {
      missingCritical.push({
        code: 'missing_critical_joint',
        jointOrContactId: grp.id,
        message: `Target rig "${targetRig.id}" is missing critical biped joint slot "${grp.id}".`,
      });
    }
  }

  return { mappingTable, ambiguous, missingCritical };
}

export function retargetMotionClip(
  source: RetargetSourceClipInput,
  targetRig: CharacterRigDefinition,
  options: RetargetOptions = {},
): RetargetResult {
  // Compute source content checksum BEFORE anything runs (strictly immutable)
  const sourceDigest = fnv1a(JSON.stringify({ rig: source.rig, clip: source.clip, frames: source.sampledFrames ?? [] }));
  const fps = Math.max(10, source.fps || 25);
  const durationSec = Math.max(0, source.clip.endTime - source.clip.startTime);
  const groundY = options.groundY ?? 0;

  const srcM = rigBoneMetrics(source.rig);
  const tgtM = rigBoneMetrics(targetRig);
  const legScaleRatio = tgtM.legLen / Math.max(0.1, srcM.legLen);
  const armScaleRatio = tgtM.armLen / Math.max(0.1, srcM.armLen);

  const { mappingTable, ambiguous, missingCritical } = buildSemanticBoneMapping(
    source.rig,
    targetRig,
    options.manualMappingOverrides,
  );

  const srcToTgtId = new Map<string, string>();
  for (const m of mappingTable) {
    if (m.targetJointId) srcToTgtId.set(m.sourceJointId, m.targetJointId);
  }

  // Remap rotational channels preserving duration & bone lengths (zero scale distortion!)
  const targetChannels: ClipJointChannel[] = [];
  for (const ch of source.clip.channels) {
    const mappedId = srcToTgtId.get(ch.jointId);
    if (!mappedId) continue;
    const isRoot = targetRig.joints.find((j) => j.id === mappedId)?.parentId === null;
    targetChannels.push({
      jointId: mappedId,
      keyframes: ch.keyframes.map((kf) => ({
        ...kf,
        ...(kf.position && isRoot
          ? {
              position:
                options.rootScaleMode === 'in_place'
                  ? ([0, kf.position[1] * legScaleRatio, 0] as Vec3)
                  : options.rootScaleMode === 'copy_raw'
                    ? ([...kf.position] as Vec3)
                    : ([
                        kf.position[0] * legScaleRatio,
                        kf.position[1] * legScaleRatio,
                        kf.position[2] * legScaleRatio,
                      ] as Vec3),
            }
          : {}),
      })),
    });
  }

  const targetClip: AnimationClipSpec = {
    id: `${source.clip.id}_retargeted_${targetRig.id}`,
    rigId: targetRig.id,
    name: `${source.clip.name ?? source.clip.id} -> ${targetRig.id}`,
    startTime: source.clip.startTime,
    endTime: source.clip.endTime,
    rootMotionMode: options.rootScaleMode === 'in_place' ? 'inPlace' : (source.clip.rootMotionMode ?? 'worldRoot'),
    channels: targetChannels,
  };

  const contactWindows = source.contactWindows ?? [];
  const contactsVerified = contactWindows.length > 0;
  const unreachableContacts: RetargetResidualIssue[] = [];
  const targetContacts: ContactIntentSpec[] = [];

  for (const cw of contactWindows) {
    if (cw.kind === 'hand_hold') {
      const overridePos = options.targetContactOverrides?.[cw.id] ?? cw.targetWorldPosM;
      targetContacts.push({
        id: `${cw.id}_${targetRig.id}`,
        rigId: targetRig.id,
        kind: 'hold',
        effectorSlot: cw.side === 'left' ? 'wrist_l' : 'wrist_r',
        ...(overridePos ? { targetPoint: overridePos } : {}),
        startTime: cw.startFrame / fps,
        endTime: cw.endFrame / fps,
        contactToleranceM: 0.01,
      });
    }
  }

  // Evaluate sampled frames with rigid 2-Bone IK contact preservation & Motion QA!
  const sampled = source.sampledFrames ?? [];
  const qaFrames: MotionQaTrajectoryFrame[] = [];
  const beforeAfterOverlay: RetargetResult['beforeAfterOverlay'] = [];

  let maxBoneLengthDriftM = 0;
  let maxHoldGripErrorM = 0;
  const lockedFootAnchors = new Map<string, Vec3>();
  const unreachableSeen = new Set<string>();

  for (const sf of sampled) {
    const srcPelvis = sf.pelvisPosM;
    const tgtPelvis: Vec3 =
      options.rootScaleMode === 'in_place'
        ? [0, tgtM.pelvisY, 0]
        : options.rootScaleMode === 'copy_raw'
          ? [srcPelvis[0], tgtM.pelvisY + (srcPelvis[1] - srcM.pelvisY), srcPelvis[2]]
          : [
              srcPelvis[0] * legScaleRatio,
              tgtM.pelvisY + (srcPelvis[1] - srcM.pelvisY) * legScaleRatio,
              srcPelvis[2] * legScaleRatio,
            ];

    const hipL: Vec3 = [tgtPelvis[0] - tgtM.hipHalfW, tgtPelvis[1], tgtPelvis[2]];
    const hipR: Vec3 = [tgtPelvis[0] + tgtM.hipHalfW, tgtPelvis[1], tgtPelvis[2]];
    const shL: Vec3 = [tgtPelvis[0] - tgtM.shoulderHalfW, tgtM.shoulderY + (tgtPelvis[1] - tgtM.pelvisY), tgtPelvis[2]];
    const shR: Vec3 = [tgtPelvis[0] + tgtM.shoulderHalfW, tgtM.shoulderY + (tgtPelvis[1] - tgtM.pelvisY), tgtPelvis[2]];

    // Clamp pelvis Y slightly if needed so stance feet are strictly reachable without bone stretch
    const activeFootWinL = contactWindows.find(
      (c) => c.kind === 'foot_flat' && c.side === 'left' && sf.frame >= c.startFrame && sf.frame <= c.endFrame,
    );
    const activeFootWinR = contactWindows.find(
      (c) => c.kind === 'foot_flat' && c.side === 'right' && sf.frame >= c.startFrame && sf.frame <= c.endFrame,
    );

    const resolveFootTarget = (
      side: 'left' | 'right',
      srcFoot: Vec3 | undefined,
      win: RetargetContactWindow | undefined,
    ): Vec3 => {
      const sign = side === 'left' ? -1 : 1;
      const baseFoot: Vec3 = srcFoot
        ? [
            tgtPelvis[0] + sign * tgtM.hipHalfW + (srcFoot[0] - (srcPelvis[0] + sign * srcM.hipHalfW)) * legScaleRatio,
            Math.max(groundY, srcFoot[1] * legScaleRatio),
            tgtPelvis[2] + (srcFoot[2] - srcPelvis[2]) * legScaleRatio,
          ]
        : [tgtPelvis[0] + sign * tgtM.hipHalfW, groundY, tgtPelvis[2]];

      if (win) {
        const key = `${win.id}:${side}`;
        let anchor = lockedFootAnchors.get(key);
        if (!anchor) {
          anchor = [baseFoot[0], win.groundY ?? groundY, baseFoot[2]];
          lockedFootAnchors.set(key, anchor);
        }
        return anchor;
      }
      return baseFoot;
    };

    const footTargetL = resolveFootTarget('left', sf.leftFootPosM, activeFootWinL);
    const footTargetR = resolveFootTarget('right', sf.rightFootPosM, activeFootWinR);

    // Lower pelvis height slightly whenever a planted foot would otherwise exceed rigid leg reach!
    const maxLegReach = (tgtM.thighLen + tgtM.shinLen) * 0.992;
    for (const [hipBase, footTgt, isPlanted] of [
      [hipL, footTargetL, Boolean(activeFootWinL)],
      [hipR, footTargetR, Boolean(activeFootWinR)],
    ] as const) {
      if (!isPlanted) continue;
      const horiz = Math.hypot(footTgt[0] - hipBase[0], footTgt[2] - hipBase[2]);
      if (horiz < maxLegReach) {
        const maxDy = Math.sqrt(Math.max(0.01, maxLegReach * maxLegReach - horiz * horiz));
        tgtPelvis[1] = Math.min(tgtPelvis[1], footTgt[1] + maxDy);
      }
    }
    hipL[1] = tgtPelvis[1];
    hipR[1] = tgtPelvis[1];
    shL[1] = tgtM.shoulderY + (tgtPelvis[1] - tgtM.pelvisY);
    shR[1] = tgtM.shoulderY + (tgtPelvis[1] - tgtM.pelvisY);

    // Rigid 2-Bone IK for both legs (strictly preserves target thighLen & shinLen!)
    const solveRigidLeg = (hip: Vec3, target: Vec3) => {
      const ik = solveTwoBoneIk({
        upperWorldPos: hip,
        lowerWorldPos: [hip[0], hip[1] - tgtM.thighLen, hip[2]],
        endWorldPos: [hip[0], hip[1] - tgtM.thighLen - tgtM.shinLen, hip[2]],
        targetWorldPos: target,
        poleHint: [0, 0.1, 1],
      });
      maxBoneLengthDriftM = Math.max(
        maxBoneLengthDriftM,
        Math.abs(dist3(hip, ik.solvedLowerWorldPos) - tgtM.thighLen),
        Math.abs(dist3(ik.solvedLowerWorldPos, ik.solvedEndWorldPos) - tgtM.shinLen),
      );
      return ik;
    };

    const legL = solveRigidLeg(hipL, footTargetL);
    const legR = solveRigidLeg(hipR, footTargetR);

    // Rigid 2-Bone IK for both arms during hand_hold contact windows
    const solveRigidArm = (side: 'left' | 'right', sh: Vec3, srcWrist: Vec3 | undefined) => {
      const win = contactWindows.find(
        (c) => c.kind === 'hand_hold' && c.side === side && sf.frame >= c.startFrame && sf.frame <= c.endFrame,
      );
      const sign = side === 'left' ? -1 : 1;
      let target: Vec3;
      if (win) {
        const override = options.targetContactOverrides?.[win.id];
        if (override) {
          target = override;
        } else if (win.targetWorldPosM) {
          target = win.targetWorldPosM;
        } else {
          target = [sh[0], sh[1] - tgtM.upperArmLen * 0.5, sh[2] + tgtM.forearmLen * 0.9];
        }
      } else if (srcWrist) {
        target = [
          sh[0] + (srcWrist[0] - (srcPelvis[0] + sign * srcM.shoulderHalfW)) * armScaleRatio,
          sh[1] + (srcWrist[1] - srcM.shoulderY) * armScaleRatio,
          sh[2] + (srcWrist[2] - srcPelvis[2]) * armScaleRatio,
        ];
      } else {
        target = [sh[0], sh[1] - tgtM.upperArmLen - tgtM.forearmLen * 0.85, sh[2] + 0.05];
      }

      const ik = solveTwoBoneIk({
        upperWorldPos: sh,
        lowerWorldPos: [sh[0], sh[1] - tgtM.upperArmLen, sh[2]],
        endWorldPos: [sh[0], sh[1] - tgtM.upperArmLen - tgtM.forearmLen, sh[2]],
        targetWorldPos: target,
        poleHint: [sign * 0.3, -0.3, -0.8],
      });
      maxBoneLengthDriftM = Math.max(
        maxBoneLengthDriftM,
        Math.abs(dist3(sh, ik.solvedLowerWorldPos) - tgtM.upperArmLen),
        Math.abs(dist3(ik.solvedLowerWorldPos, ik.solvedEndWorldPos) - tgtM.forearmLen),
      );
      const errM = dist3(ik.solvedEndWorldPos, target);
      if (win) {
        maxHoldGripErrorM = Math.max(maxHoldGripErrorM, errM);
        if (errM > 0.01 && !unreachableSeen.has(win.id)) {
          unreachableSeen.add(win.id);
          unreachableContacts.push({
            code: 'target_unreachable',
            jointOrContactId: win.id,
            residualM: Math.round(errM * 1e5) / 1e5,
            message: `Contact "${win.id}" (${side}) is unreachable for "${targetRig.id}" without bone stretch (residual ${(errM * 100).toFixed(2)} cm).`,
          });
        }
      }
      return { ik, target, win };
    };

    const armL = solveRigidArm('left', shL, sf.leftWristPosM);
    const armR = solveRigidArm('right', shR, sf.rightWristPosM);

    const qaJoints: MotionQaJointSample[] = [
      { jointId: 'pelvis', parentId: null, slot: 'pelvis', worldPosition: tgtPelvis },
      { jointId: 'hip_l', parentId: 'pelvis', slot: 'hip_l', worldPosition: hipL, referenceLengthM: tgtM.hipHalfW },
      { jointId: 'knee_l', parentId: 'hip_l', slot: 'knee_l', worldPosition: legL.solvedLowerWorldPos, referenceLengthM: tgtM.thighLen },
      { jointId: 'foot_l', parentId: 'knee_l', slot: 'foot_l', worldPosition: legL.solvedEndWorldPos, referenceLengthM: tgtM.shinLen },
      { jointId: 'hip_r', parentId: 'pelvis', slot: 'hip_r', worldPosition: hipR, referenceLengthM: tgtM.hipHalfW },
      { jointId: 'knee_r', parentId: 'hip_r', slot: 'knee_r', worldPosition: legR.solvedLowerWorldPos, referenceLengthM: tgtM.thighLen },
      { jointId: 'foot_r', parentId: 'knee_r', slot: 'foot_r', worldPosition: legR.solvedEndWorldPos, referenceLengthM: tgtM.shinLen },
      { jointId: 'shoulder_l', parentId: 'pelvis', slot: 'shoulder_l', worldPosition: shL, referenceLengthM: dist3(shL, tgtPelvis) },
      { jointId: 'elbow_l', parentId: 'shoulder_l', slot: 'elbow_l', worldPosition: armL.ik.solvedLowerWorldPos, referenceLengthM: tgtM.upperArmLen },
      { jointId: 'wrist_l', parentId: 'elbow_l', slot: 'wrist_l', worldPosition: armL.ik.solvedEndWorldPos, referenceLengthM: tgtM.forearmLen },
      { jointId: 'shoulder_r', parentId: 'pelvis', slot: 'shoulder_r', worldPosition: shR, referenceLengthM: dist3(shR, tgtPelvis) },
      { jointId: 'elbow_r', parentId: 'shoulder_r', slot: 'elbow_r', worldPosition: armR.ik.solvedLowerWorldPos, referenceLengthM: tgtM.upperArmLen },
      { jointId: 'wrist_r', parentId: 'elbow_r', slot: 'wrist_r', worldPosition: armR.ik.solvedEndWorldPos, referenceLengthM: tgtM.forearmLen },
    ];

    const qaFeet: MotionQaFootContactSample[] = [
      {
        side: 'left',
        jointId: 'foot_l',
        worldPosition: legL.solvedEndWorldPos,
        supportState: activeFootWinL ? 'flat_stance' : contactsVerified ? 'airborne_run' : 'unknown',
        groundY,
        evidenceSource: 'proxy_geometry',
        hasMeasuredForce: false,
      },
      {
        side: 'right',
        jointId: 'foot_r',
        worldPosition: legR.solvedEndWorldPos,
        supportState: activeFootWinR ? 'flat_stance' : contactsVerified ? 'airborne_run' : 'unknown',
        groundY,
        evidenceSource: 'proxy_geometry',
        hasMeasuredForce: false,
      },
    ];

    const qaGrasps: MotionQaGraspSample[] = [];
    if (armL.win) {
      qaGrasps.push({
        side: 'left',
        jointId: 'wrist_l',
        phase: 'hold',
        wristWorldPosition: armL.ik.solvedEndWorldPos,
        targetWorldPosition: armL.target,
        evidenceSource: 'authored_target',
        hasMeasuredForce: false,
      });
    }
    if (armR.win) {
      qaGrasps.push({
        side: 'right',
        jointId: 'wrist_r',
        phase: 'hold',
        wristWorldPosition: armR.ik.solvedEndWorldPos,
        targetWorldPosition: armR.target,
        evidenceSource: 'authored_target',
        hasMeasuredForce: false,
      });
    }

    qaFrames.push({
      frame: sf.frame,
      timeSec: sf.timeSec,
      rigs: [{ rigId: targetRig.id, joints: qaJoints, feet: qaFeet, grasps: qaGrasps }],
    });

    beforeAfterOverlay.push({
      frame: sf.frame,
      timeSec: sf.timeSec,
      sourcePelvisM: [...srcPelvis] as Vec3,
      targetPelvisM: tgtPelvis,
      targetLeftFootM: legL.solvedEndWorldPos,
      targetRightFootM: legR.solvedEndWorldPos,
      targetLeftWristM: armL.ik.solvedEndWorldPos,
      targetRightWristM: armR.ik.solvedEndWorldPos,
    });
  }

  const motionQa = analyzeMotionQaTrajectory(qaFrames, {
    fps,
    thresholds: {
      boneLengthRatio: 0.01,
      footSlipM: Math.max(0.005, tgtM.legLen * 0.01),
      graspOffsetM: 0.01,
    },
  });

  const maxFootFlatDriftM = motionQa.coverage.foot_slip.maxMeasuredValue ?? 0;

  return {
    ok:
      ambiguous.length === 0 &&
      missingCritical.length === 0 &&
      unreachableContacts.length === 0 &&
      maxBoneLengthDriftM <= 0.001,
    sourceDigest,
    sourceRigId: source.rig.id,
    targetRigId: targetRig.id,
    durationSec: Math.round(durationSec * 1e6) / 1e6,
    fps,
    legScaleRatio: Math.round(legScaleRatio * 1e4) / 1e4,
    armScaleRatio: Math.round(armScaleRatio * 1e4) / 1e4,
    mappingTable,
    ambiguousMappings: ambiguous,
    missingCriticalJoints: missingCritical,
    unreachableContacts,
    contactsVerified,
    maxBoneLengthDriftM: Math.round(maxBoneLengthDriftM * 1e6) / 1e6,
    maxFootFlatDriftM: Math.round(maxFootFlatDriftM * 1e6) / 1e6,
    maxFootFlatDriftLegRatio: Math.round((maxFootFlatDriftM / Math.max(0.1, tgtM.legLen)) * 1e6) / 1e6,
    maxHoldGripErrorM: Math.round(maxHoldGripErrorM * 1e6) / 1e6,
    targetClip,
    targetContacts,
    motionQa,
    beforeAfterOverlay,
    createUndoSnapshot<T>(sceneBefore: T) {
      const frozen = structuredClone(sceneBefore);
      return {
        undo: () => structuredClone(frozen),
      };
    },
  };
}
