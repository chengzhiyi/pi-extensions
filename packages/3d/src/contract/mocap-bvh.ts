// Zero-network local BVH mocap parser, validator, unit/up-axis converter, and scene clip importer (#56).
// Preserves source skeleton hierarchy, arbitrary Euler rotation orders (ZXY, XYZ, YXZ, etc.),
// source timebase, and root motion (worldRoot vs inPlace). Never mutates source BVH input.

import type { Vec3 } from './types.ts';
import type {
  AnimationClipSpec,
  AnimationRootMotionMode,
  CharacterRigDefinition,
  ClipJointChannel,
  ClipJointKeyframe,
  RigJointDefinition,
  Scene3DAnimationSpec,
} from './animation.ts';
import { ANIMATION_CONTRACT_VERSION } from './animation.ts';
import {
  eulerXYZToQuat,
  quatFromAxisAngle,
  quatIdentity,
  quatMultiply,
  quatNormalize,
  quatRotateVec3,
  quatToEulerXYZ,
  type Quat,
} from './physics-runtime.ts';

export type BvhLengthUnit = 'm' | 'cm' | 'in';
export type BvhUpAxis = 'Y' | 'Z';
export type BvhChannelName =
  | 'Xposition'
  | 'Yposition'
  | 'Zposition'
  | 'Xrotation'
  | 'Yrotation'
  | 'Zrotation';

export interface BvhJointNode {
  id: string;
  name: string;
  parentId: string | null;
  offsetRaw: Vec3;
  channels: BvhChannelName[];
  channelStartIndex: number;
  endSiteOffsetRaw?: Vec3;
}

export interface BvhImportOptions {
  /** Source length unit (`'auto'` triggers explicit clarification prompt instead of guessing). */
  unit?: BvhLengthUnit | 'auto';
  /** Source up axis (`'auto'` triggers explicit clarification prompt instead of guessing). */
  upAxis?: BvhUpAxis | 'auto';
  rootMotionMode?: AnimationRootMotionMode;
  rigId?: string;
  clipId?: string;
  maxFrames?: number;
  maxJoints?: number;
  signal?: AbortSignal;
}

export type BvhErrorCode =
  | 'invalid_syntax'
  | 'truncated_motion'
  | 'parent_cycle'
  | 'duplicate_joint'
  | 'frame_limit_exceeded'
  | 'joint_limit_exceeded'
  | 'non_finite_value'
  | 'aborted';

export interface BvhImportError {
  code: BvhErrorCode;
  message: string;
  line?: number;
}

export interface BvhClarificationPrompt {
  field: 'unit' | 'upAxis';
  options: string[];
  reason: string;
}

export interface BvhWorldPoseFrame {
  frame: number;
  timeSec: number;
  joints: Record<string, { worldPositionM: Vec3; worldRotation: Quat }>;
}

export interface BvhImportResult {
  ok: boolean;
  needsClarification: boolean;
  clarifications: BvhClarificationPrompt[];
  errors: BvhImportError[];
  sourceDigest: string;
  metadata: {
    sourceFps: number;
    frameTimeSec: number;
    frameCount: number;
    durationSec: number;
    jointCount: number;
    rotationOrder: string;
    unit: BvhLengthUnit;
    upAxis: BvhUpAxis;
    rootMotionMode: AnimationRootMotionMode;
    importDurationMs: number;
    heapDeltaMb: number;
  } | null;
  rig: CharacterRigDefinition | null;
  clip: AnimationClipSpec | null;
  animationSpec: Scene3DAnimationSpec | null;
  rootTrajectoryM: Vec3[];
  worldFrames: BvhWorldPoseFrame[];
}

const DEG2RAD = Math.PI / 180;
const BVH_UNIT_TO_METERS: Record<BvhLengthUnit, number> = {
  m: 1,
  cm: 0.01,
  in: 0.0254,
};

function fnv1aDigest(text: string): string {
  let h1 = 2166136261 >>> 0;
  let h2 = 33554467 >>> 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 16777619) >>> 0;
    h2 ^= c + (i & 255);
    h2 = Math.imul(h2, 2246822519) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function convertSpaceVec3(raw: Vec3, scaleM: number, upAxis: BvhUpAxis): Vec3 {
  const x = raw[0] * scaleM;
  const y = raw[1] * scaleM;
  const z = raw[2] * scaleM;
  // Convert Z-up right-handed -> Y-up right-handed via -90 deg rotation around X: (x, y, z) -> (x, z, -y)
  if (upAxis === 'Z') {
    return [x, z, -y];
  }
  return [x, y, z];
}

function buildRotationFromChannels(
  channels: readonly BvhChannelName[],
  values: readonly number[],
  upAxis: BvhUpAxis,
): { positionRaw: Vec3; hasPos: boolean; rotationQuat: Quat } {
  let px = 0;
  let py = 0;
  let pz = 0;
  let hasPos = false;
  let q: Quat = quatIdentity();

  for (let i = 0; i < channels.length; i++) {
    const ch = channels[i]!;
    const v = values[i]!;
    if (ch === 'Xposition') {
      px = v;
      hasPos = true;
    } else if (ch === 'Yposition') {
      py = v;
      hasPos = true;
    } else if (ch === 'Zposition') {
      pz = v;
      hasPos = true;
    } else if (ch === 'Xrotation') {
      q = quatMultiply(q, quatFromAxisAngle([1, 0, 0], v * DEG2RAD));
    } else if (ch === 'Yrotation') {
      q = quatMultiply(q, quatFromAxisAngle([0, 1, 0], v * DEG2RAD));
    } else if (ch === 'Zrotation') {
      q = quatMultiply(q, quatFromAxisAngle([0, 0, 1], v * DEG2RAD));
    }
  }

  q = quatNormalize(q);
  if (upAxis === 'Z') {
    // Conjugate rotation into Y-up basis: R_y = C * R_z * C^-1 where C = Rx(-90 deg)
    const c = quatFromAxisAngle([1, 0, 0], -Math.PI / 2);
    const cInv = quatFromAxisAngle([1, 0, 0], Math.PI / 2);
    q = quatNormalize(quatMultiply(quatMultiply(c, q), cInv));
  }
  return { positionRaw: [px, py, pz], hasPos, rotationQuat: q };
}

function inferSemanticSlot(name: string): string | undefined {
  const n = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (n.includes('hips') || n.includes('pelvis') || n === 'root') return 'pelvis';
  if (n === 'spine' || n === 'spine1') return 'spine';
  if (n === 'chest' || n === 'spine2' || n === 'upperchest') return 'chest';
  if (n === 'neck') return 'neck';
  if (n === 'head') return 'head';
  const isL = n.includes('left') || n.endsWith('l') || n.startsWith('l');
  const isR = n.includes('right') || n.endsWith('r') || n.startsWith('r');
  if (isL && !isR) {
    if (n.includes('shoulder') || n.includes('upperarm') || n.includes('arm')) return 'shoulder_l';
    if (n.includes('forearm') || n.includes('elbow') || n.includes('lowerarm')) return 'elbow_l';
    if (n.includes('hand') || n.includes('wrist')) return 'wrist_l';
    if (n.includes('thigh') || n.includes('upleg') || n.includes('hip')) return 'hip_l';
    if (n.includes('shin') || n.includes('leg') || n.includes('knee')) return 'knee_l';
    if (n.includes('foot') || n.includes('ankle')) return 'foot_l';
  }
  if (isR && !isL) {
    if (n.includes('shoulder') || n.includes('upperarm') || n.includes('arm')) return 'shoulder_r';
    if (n.includes('forearm') || n.includes('elbow') || n.includes('lowerarm')) return 'elbow_r';
    if (n.includes('hand') || n.includes('wrist')) return 'wrist_r';
    if (n.includes('thigh') || n.includes('upleg') || n.includes('hip')) return 'hip_r';
    if (n.includes('shin') || n.includes('leg') || n.includes('knee')) return 'knee_r';
    if (n.includes('foot') || n.includes('ankle')) return 'foot_r';
  }
  return undefined;
}

export function importBvhMocap(bvhText: string, options: BvhImportOptions = {}): BvhImportResult {
  const t0 = performance.now();
  const heapStart =
    typeof process !== 'undefined' && typeof process.memoryUsage === 'function'
      ? process.memoryUsage().heapUsed / (1024 * 1024)
      : 0;
  const sourceDigest = fnv1aDigest(bvhText);

  const fail = (
    errors: BvhImportError[],
    clarifications: BvhClarificationPrompt[] = [],
  ): BvhImportResult => ({
    ok: false,
    needsClarification: clarifications.length > 0,
    clarifications,
    errors,
    sourceDigest,
    metadata: null,
    rig: null,
    clip: null,
    animationSpec: null,
    rootTrajectoryM: [],
    worldFrames: [],
  });

  if (options.signal?.aborted) {
    return fail([{ code: 'aborted', message: 'BVH import cancelled before parsing.' }]);
  }

  // Require explicit unit & upAxis when set to 'auto' and not declared inside BVH header comments
  const clarifications: BvhClarificationPrompt[] = [];
  const headerUnitMatch = bvhText.match(/^\s*#\s*UNIT:\s*(m|cm|in)\b/im);
  const headerUpMatch = bvhText.match(/^\s*#\s*UP_AXIS:\s*(Y|Z)\b/im);

  let resolvedUnit: BvhLengthUnit | null = null;
  if (options.unit === 'auto') {
    if (headerUnitMatch) resolvedUnit = headerUnitMatch[1]!.toLowerCase() as BvhLengthUnit;
    else {
      clarifications.push({
        field: 'unit',
        options: ['m', 'cm', 'in'],
        reason: 'BVH format does not encode physical units; specify source length unit explicitly.',
      });
    }
  } else {
    resolvedUnit = options.unit ?? 'm';
  }

  let resolvedUpAxis: BvhUpAxis | null = null;
  if (options.upAxis === 'auto') {
    if (headerUpMatch) resolvedUpAxis = headerUpMatch[1]!.toUpperCase() as BvhUpAxis;
    else {
      clarifications.push({
        field: 'upAxis',
        options: ['Y', 'Z'],
        reason: 'BVH format does not encode world up-axis; specify Y-up or Z-up explicitly.',
      });
    }
  } else {
    resolvedUpAxis = options.upAxis ?? 'Y';
  }

  if (clarifications.length > 0 || !resolvedUnit || !resolvedUpAxis) {
    return fail([], clarifications);
  }

  const maxFrames = options.maxFrames ?? 36000;
  const maxJoints = options.maxJoints ?? 256;
  const rootMotionMode: AnimationRootMotionMode = options.rootMotionMode ?? 'worldRoot';

  const lines = bvhText.split(/\r?\n/);
  let lineIdx = 0;

  const nextTokenLine = (): { text: string; lineNo: number } | null => {
    while (lineIdx < lines.length) {
      const raw = lines[lineIdx++]!.trim();
      if (!raw || raw.startsWith('#')) continue;
      return { text: raw, lineNo: lineIdx };
    }
    return null;
  };

  const first = nextTokenLine();
  if (!first || first.text.toUpperCase() !== 'HIERARCHY') {
    return fail([{ code: 'invalid_syntax', line: first?.lineNo ?? 1, message: 'BVH must start with HIERARCHY section.' }]);
  }

  const nodes: BvhJointNode[] = [];
  const nodeByName = new Map<string, BvhJointNode>();
  const stack: Array<{ node: BvhJointNode | null; isEndSite: boolean }> = [];
  let totalChannelCount = 0;
  let inMotion = false;
  let declaredFrames = -1;
  let frameTimeSec = -1;
  const rawFrameRows: number[][] = [];

  const validChannels = new Set<BvhChannelName>([
    'Xposition',
    'Yposition',
    'Zposition',
    'Xrotation',
    'Yrotation',
    'Zrotation',
  ]);

  let currentLine = nextTokenLine();
  while (currentLine) {
    if (options.signal?.aborted) {
      return fail([{ code: 'aborted', message: 'BVH import cancelled during parsing.' }]);
    }
    const { text, lineNo } = currentLine;

    if (!inMotion) {
      if (text.toUpperCase() === 'MOTION') {
        if (stack.length !== 0) {
          return fail([{ code: 'invalid_syntax', line: lineNo, message: 'Unclosed brace in HIERARCHY before MOTION.' }]);
        }
        inMotion = true;
        currentLine = nextTokenLine();
        continue;
      }

      const parts = text.split(/\s+/);
      const kw = parts[0]!.toUpperCase();

      if (kw === 'ROOT' || kw === 'JOINT') {
        const name = parts.slice(1).join('_');
        if (!name) {
          return fail([{ code: 'invalid_syntax', line: lineNo, message: `${kw} missing joint name.` }]);
        }
        if (nodeByName.has(name)) {
          return fail([{ code: 'parent_cycle', line: lineNo, message: `Duplicate or cyclic joint name "${name}" in BVH hierarchy.` }]);
        }
        if (nodes.length >= maxJoints) {
          return fail([{ code: 'joint_limit_exceeded', line: lineNo, message: `BVH exceeds maxJoints (${maxJoints}).` }]);
        }
        const parentTop = stack.length > 0 ? stack[stack.length - 1]!.node : null;
        if (kw === 'JOINT' && !parentTop) {
          return fail([{ code: 'invalid_syntax', line: lineNo, message: `JOINT "${name}" found outside ROOT hierarchy.` }]);
        }
        const node: BvhJointNode = {
          id: name,
          name,
          parentId: parentTop ? parentTop.id : null,
          offsetRaw: [0, 0, 0],
          channels: [],
          channelStartIndex: totalChannelCount,
        };
        nodes.push(node);
        nodeByName.set(name, node);

        const openBrace = nextTokenLine();
        if (!openBrace || openBrace.text !== '{') {
          return fail([{ code: 'invalid_syntax', line: openBrace?.lineNo ?? lineNo, message: `Expected "{" after ${kw} ${name}.` }]);
        }
        stack.push({ node, isEndSite: false });
      } else if (kw === 'END' && parts[1]?.toUpperCase() === 'SITE') {
        const openBrace = nextTokenLine();
        if (!openBrace || openBrace.text !== '{') {
          return fail([{ code: 'invalid_syntax', line: openBrace?.lineNo ?? lineNo, message: 'Expected "{" after End Site.' }]);
        }
        const parentTop = stack.length > 0 ? stack[stack.length - 1]!.node : null;
        stack.push({ node: parentTop, isEndSite: true });
      } else if (kw === 'OFFSET') {
        if (parts.length < 4 || stack.length === 0) {
          return fail([{ code: 'invalid_syntax', line: lineNo, message: 'Malformed OFFSET line.' }]);
        }
        const ox = Number(parts[1]);
        const oy = Number(parts[2]);
        const oz = Number(parts[3]);
        if (!Number.isFinite(ox) || !Number.isFinite(oy) || !Number.isFinite(oz)) {
          return fail([{ code: 'non_finite_value', line: lineNo, message: 'Non-finite OFFSET coordinates.' }]);
        }
        const top = stack[stack.length - 1]!;
        if (top.isEndSite) {
          if (top.node) top.node.endSiteOffsetRaw = [ox, oy, oz];
        } else if (top.node) {
          top.node.offsetRaw = [ox, oy, oz];
        }
      } else if (kw === 'CHANNELS') {
        const top = stack[stack.length - 1];
        if (!top || top.isEndSite || !top.node) {
          return fail([{ code: 'invalid_syntax', line: lineNo, message: 'CHANNELS outside joint block.' }]);
        }
        const count = Number(parts[1]);
        if (!Number.isInteger(count) || count < 0 || parts.length !== count + 2) {
          return fail([{ code: 'invalid_syntax', line: lineNo, message: 'CHANNELS count mismatch.' }]);
        }
        const chList: BvhChannelName[] = [];
        for (let i = 0; i < count; i++) {
          const ch = parts[i + 2] as BvhChannelName;
          if (!validChannels.has(ch)) {
            return fail([{ code: 'invalid_syntax', line: lineNo, message: `Unknown BVH channel "${String(ch)}".` }]);
          }
          chList.push(ch);
        }
        top.node.channels = chList;
        top.node.channelStartIndex = totalChannelCount;
        totalChannelCount += count;
      } else if (text === '}') {
        if (stack.length === 0) {
          return fail([{ code: 'invalid_syntax', line: lineNo, message: 'Unexpected closing brace "}".' }]);
        }
        stack.pop();
      } else {
        return fail([{ code: 'invalid_syntax', line: lineNo, message: `Unexpected token in HIERARCHY: "${text}".` }]);
      }
    } else {
      if (declaredFrames < 0 && /^Frames\s*:/i.test(text)) {
        const val = Number(text.split(':')[1]?.trim());
        if (!Number.isInteger(val) || val < 0) {
          return fail([{ code: 'invalid_syntax', line: lineNo, message: 'Invalid Frames count in MOTION.' }]);
        }
        if (val > maxFrames) {
          return fail([{ code: 'frame_limit_exceeded', line: lineNo, message: `BVH frame count ${val} exceeds maxFrames (${maxFrames}).` }]);
        }
        declaredFrames = val;
      } else if (frameTimeSec < 0 && /^Frame\s+Time\s*:/i.test(text)) {
        const val = Number(text.split(':')[1]?.trim());
        if (!Number.isFinite(val) || val <= 0) {
          return fail([{ code: 'non_finite_value', line: lineNo, message: 'Invalid Frame Time in MOTION.' }]);
        }
        frameTimeSec = val;
      } else {
        const nums = text.split(/\s+/).map(Number);
        if (nums.length !== totalChannelCount) {
          return fail([{ code: 'truncated_motion', line: lineNo, message: `Frame row has ${nums.length} values, expected ${totalChannelCount}.` }]);
        }
        for (const n of nums) {
          if (!Number.isFinite(n)) {
            return fail([{ code: 'non_finite_value', line: lineNo, message: 'Non-finite channel sample in MOTION.' }]);
          }
        }
        rawFrameRows.push(nums);
      }
    }

    currentLine = nextTokenLine();
  }

  if (!inMotion || nodes.length === 0 || declaredFrames < 0 || frameTimeSec <= 0) {
    return fail([{ code: 'truncated_motion', message: 'BVH missing MOTION header, Frames, or Frame Time.' }]);
  }
  if (rawFrameRows.length !== declaredFrames) {
    return fail([
      {
        code: 'truncated_motion',
        message: `BVH declared ${declaredFrames} frames but contained ${rawFrameRows.length} rows.`,
      },
    ]);
  }

  const scaleM = BVH_UNIT_TO_METERS[resolvedUnit];
  const sourceFps = Math.round((1 / frameTimeSec) * 1000) / 1000;
  const durationSec = declaredFrames > 1 ? (declaredFrames - 1) * frameTimeSec : 0;

  const firstRotCh = nodes[0]!.channels.filter((c) => c.endsWith('rotation'));
  const rotationOrder = firstRotCh.map((c) => c[0]).join('') || 'XYZ';

  const rigId = options.rigId ?? 'rig_bvh_source';
  const clipId = options.clipId ?? 'clip_bvh_import';

  const rigJoints: RigJointDefinition[] = nodes.map((n) => {
    const restPos = convertSpaceVec3(n.offsetRaw, scaleM, resolvedUpAxis!);
    const refLen = n.parentId ? Math.hypot(restPos[0], restPos[1], restPos[2]) : undefined;
    const slot = inferSemanticSlot(n.name);
    return {
      id: n.id,
      parentId: n.parentId,
      ...(slot ? { slot } : {}),
      restPosition: restPos,
      ...(refLen !== undefined && refLen > 1e-6 ? { referenceLength: refLen } : {}),
    };
  });

  const channelMap = new Map<string, ClipJointKeyframe[]>();
  for (const n of nodes) channelMap.set(n.id, []);

  const rootTrajectoryM: Vec3[] = [];
  const worldFrames: BvhWorldPoseFrame[] = [];
  let frame0RootPosM: Vec3 | null = null;

  for (let f = 0; f < rawFrameRows.length; f++) {
    const row = rawFrameRows[f]!;
    const timeSec = f * frameTimeSec;
    const solvedWorld = new Map<string, { worldPositionM: Vec3; worldRotation: Quat }>();

    for (const n of nodes) {
      const slice = row.slice(n.channelStartIndex, n.channelStartIndex + n.channels.length);
      const { positionRaw, hasPos, rotationQuat } = buildRotationFromChannels(n.channels, slice, resolvedUpAxis);
      const restM = convertSpaceVec3(n.offsetRaw, scaleM, resolvedUpAxis);

      let localPosOffsetM: Vec3 = [0, 0, 0];
      if (hasPos) {
        const posM = convertSpaceVec3(positionRaw, scaleM, resolvedUpAxis);
        if (n.parentId === null) {
          rootTrajectoryM.push(posM);
          if (!frame0RootPosM) frame0RootPosM = [...posM] as Vec3;
          if (rootMotionMode === 'inPlace') {
            localPosOffsetM = [
              frame0RootPosM[0] - restM[0],
              posM[1] - restM[1],
              frame0RootPosM[2] - restM[2],
            ];
          } else {
            localPosOffsetM = [posM[0] - restM[0], posM[1] - restM[1], posM[2] - restM[2]];
          }
        } else {
          localPosOffsetM = [posM[0] - restM[0], posM[1] - restM[1], posM[2] - restM[2]];
        }
      } else if (n.parentId === null) {
        rootTrajectoryM.push(restM);
      }

      const localPosM: Vec3 = [
        restM[0] + localPosOffsetM[0],
        restM[1] + localPosOffsetM[1],
        restM[2] + localPosOffsetM[2],
      ];
      const eulerXYZ = quatToEulerXYZ(rotationQuat);
      // Reconstruct quaternion from Euler XYZ so clip channel & world pose match identically
      const qFromEuler = eulerXYZToQuat(eulerXYZ);

      let worldPosM: Vec3;
      let worldRot: Quat;
      if (!n.parentId) {
        worldPosM = localPosM;
        worldRot = qFromEuler;
      } else {
        const p = solvedWorld.get(n.parentId)!;
        const rotLocal = quatRotateVec3(p.worldRotation, localPosM);
        worldPosM = [
          p.worldPositionM[0] + rotLocal[0],
          p.worldPositionM[1] + rotLocal[1],
          p.worldPositionM[2] + rotLocal[2],
        ];
        worldRot = quatNormalize(quatMultiply(p.worldRotation, qFromEuler));
      }
      solvedWorld.set(n.id, { worldPositionM: worldPosM, worldRotation: worldRot });

      channelMap.get(n.id)!.push({
        time: Math.round(timeSec * 1e6) / 1e6,
        ...(hasPos ? { position: localPosOffsetM } : {}),
        rotation: eulerXYZ,
      });
    }

    const jointsObj: Record<string, { worldPositionM: Vec3; worldRotation: Quat }> = {};
    for (const [id, v] of solvedWorld) jointsObj[id] = v;
    worldFrames.push({ frame: f, timeSec: Math.round(timeSec * 1e6) / 1e6, joints: jointsObj });
  }

  const channels: ClipJointChannel[] = [];
  for (const [jointId, keyframes] of channelMap) {
    channels.push({ jointId, keyframes });
  }

  const rig: CharacterRigDefinition = {
    id: rigId,
    name: `BVH Source (${rotationOrder}, ${sourceFps}fps)`,
    joints: rigJoints,
  };

  const clip: AnimationClipSpec = {
    id: clipId,
    rigId,
    name: `Imported BVH (${declaredFrames}f @ ${sourceFps}fps)`,
    startTime: 0,
    endTime: Math.round(durationSec * 1e6) / 1e6,
    rootMotionMode,
    channels,
  };

  const animationSpec: Scene3DAnimationSpec = {
    version: ANIMATION_CONTRACT_VERSION,
    space: { lengthUnit: 'm', upAxis: 'y', forwardAxis: '+z', handedness: 'right' },
    timebase: { fps: sourceFps, durationSec: Math.round(durationSec * 1e6) / 1e6 },
    rootMotionMode,
    source: { schemaVersion: 'bvh', source: `local-bvh:${resolvedUnit}:${resolvedUpAxis}`, revision: sourceDigest },
    rigs: [rig],
    clips: [clip],
  };

  const heapEnd =
    typeof process !== 'undefined' && typeof process.memoryUsage === 'function'
      ? process.memoryUsage().heapUsed / (1024 * 1024)
      : 0;

  return {
    ok: true,
    needsClarification: false,
    clarifications: [],
    errors: [],
    sourceDigest,
    metadata: {
      sourceFps,
      frameTimeSec,
      frameCount: declaredFrames,
      durationSec: Math.round(durationSec * 1e6) / 1e6,
      jointCount: nodes.length,
      rotationOrder,
      unit: resolvedUnit,
      upAxis: resolvedUpAxis,
      rootMotionMode,
      importDurationMs: Math.round((performance.now() - t0) * 1000) / 1000,
      heapDeltaMb: Math.round((heapEnd - heapStart) * 100) / 100,
    },
    rig,
    clip,
    animationSpec,
    rootTrajectoryM,
    worldFrames,
  };
}

// ---------------------------------------------------------------------------
// Synthetic BVH fixture generator (deterministic, license-free, for testing)
// ---------------------------------------------------------------------------

export function generateSyntheticBvhFixture(options: {
  rotationOrder: 'ZXY' | 'XYZ' | 'YXZ';
  fps: number;
  frameCount: number;
  unit?: BvhLengthUnit;
  upAxis?: BvhUpAxis;
  includeHeaderMeta?: boolean;
}): {
  bvhText: string;
  expectedRootEndM: Vec3;
  expectedWristMidAnglesDeg: Vec3;
} {
  const unit = options.unit ?? 'm';
  const upAxis = options.upAxis ?? 'Y';
  const invScale = 1 / BVH_UNIT_TO_METERS[unit];
  const frameTime = 1 / options.fps;
  const rotCh = options.rotationOrder.split('').map((a) => `${a}rotation`);

  const toRaw = (mVec: Vec3): Vec3 => {
    const uVec: Vec3 = upAxis === 'Z' ? [mVec[0], -mVec[2], mVec[1]] : mVec;
    return [uVec[0] * invScale, uVec[1] * invScale, uVec[2] * invScale];
  };
  const fmt = (v: Vec3): string => v.map((n) => n.toFixed(5)).join(' ');

  const lines: string[] = [];
  if (options.includeHeaderMeta) {
    lines.push(`# UNIT: ${unit}`);
    lines.push(`# UP_AXIS: ${upAxis}`);
  }
  lines.push(
    'HIERARCHY',
    'ROOT Hips',
    '{',
    `  OFFSET ${fmt(toRaw([0, 0.9, 0]))}`,
    `  CHANNELS 6 Xposition Yposition Zposition ${rotCh.join(' ')}`,
    '  JOINT Spine',
    '  {',
    `    OFFSET ${fmt(toRaw([0, 0.35, 0]))}`,
    `    CHANNELS 3 ${rotCh.join(' ')}`,
    '    JOINT RightShoulder',
    '    {',
    `      OFFSET ${fmt(toRaw([0.18, 0.12, 0]))}`,
    `      CHANNELS 3 ${rotCh.join(' ')}`,
    '      JOINT RightElbow',
    '      {',
    `        OFFSET ${fmt(toRaw([0, -0.28, 0]))}`,
    `        CHANNELS 3 ${rotCh.join(' ')}`,
    '        JOINT RightWrist',
    '        {',
    `          OFFSET ${fmt(toRaw([0, -0.26, 0]))}`,
    `          CHANNELS 3 ${rotCh.join(' ')}`,
    '          End Site',
    '          {',
    `            OFFSET ${fmt(toRaw([0, -0.08, 0]))}`,
    '          }',
    '        }',
    '      }',
    '    }',
    '  }',
    '}',
    'MOTION',
    `Frames: ${options.frameCount}`,
    `Frame Time: ${frameTime.toFixed(12)}`,
  );

  let expectedRootEndM: Vec3 = [0, 0.9, 0];
  let expectedWristMidAnglesDeg: Vec3 = [0, 0, 0];
  const midIdx = Math.floor(options.frameCount / 2);

  for (let f = 0; f < options.frameCount; f++) {
    const u = options.frameCount > 1 ? f / (options.frameCount - 1) : 0;
    const rootM: Vec3 = [0, 0.9 + 0.03 * Math.sin(u * Math.PI * 2), u * 1.2];
    if (f === options.frameCount - 1) expectedRootEndM = rootM;
    const rootRaw = toRaw(rootM);

    const elbowPitch = 20 + 40 * Math.sin(u * Math.PI);
    const rotTuple = (degX: number, degY: number, degZ: number): number[] =>
      options.rotationOrder.split('').map((a) => (a === 'X' ? degX : a === 'Y' ? degY : degZ));

    if (f === midIdx) expectedWristMidAnglesDeg = [elbowPitch, 0, 0];

    const row = [
      ...rootRaw,
      ...rotTuple(0, 0, 0), // Hips
      ...rotTuple(5 * u, 0, 0), // Spine
      ...rotTuple(15 * u, 0, 0), // RightShoulder
      ...rotTuple(elbowPitch, 0, 0), // RightElbow
      ...rotTuple(0, 0, 0), // RightWrist
    ];
    lines.push(row.map((n) => n.toFixed(5)).join(' '));
  }

  return {
    bvhText: lines.join('\n') + '\n',
    expectedRootEndM,
    expectedWristMidAnglesDeg,
  };
}
