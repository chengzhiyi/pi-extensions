/**
 * Style-neutral synthetic biped rig fixtures and negative/degradation test fixtures
 * for validating `@chengzhiyi/pi-3d`'s versioned character animation architecture.
 * Zero external assets, zero character-specific IP, 100% pure JSON-serializable `.pi3d` scenes.
 */
import {
  ANIMATION_CONTRACT_VERSION,
  LENGTH_UNIT_TO_METERS,
  type AnimationLengthUnit,
  type CharacterRigDefinition,
  type ContactIntentSpec,
  type RigJointDefinition,
  type Scene3DAnimationSpec,
} from './animation.ts';
import { normalizeScene, type Scene3DDocument, type Scene3DObject, type Vec3 } from './types.ts';

export type NeutralBipedProportionId = 'compact' | 'tall';

export interface NeutralBipedProportionSpec {
  id: NeutralBipedProportionId;
  label: string;
  heightM: number;
  footSoleH: number;
  shinL: number;
  thighL: number;
  torsoH: number;
  shoulderOffsetY: number;
  neckH: number;
  headRadius: number;
  shoulderHalfW: number;
  hipHalfW: number;
  upperArmL: number;
  forearmL: number;
  torsoRadius: number;
  limbRadius: number;
  accentColor: string;
  bodyColor: string;
}

export const NEUTRAL_BIPED_PROPORTIONS: Record<NeutralBipedProportionId, NeutralBipedProportionSpec> = {
  compact: {
    id: 'compact',
    label: 'Neutral Biped Compact (1.12m)',
    heightM: 1.12,
    footSoleH: 0.04,
    shinL: 0.24,
    thighL: 0.24,
    torsoH: 0.26,
    shoulderOffsetY: 0.06,
    neckH: 0.16,
    headRadius: 0.12,
    shoulderHalfW: 0.16,
    hipHalfW: 0.09,
    upperArmL: 0.21,
    forearmL: 0.20,
    torsoRadius: 0.11,
    limbRadius: 0.036,
    bodyColor: '#38bdf8',
    accentColor: '#0ea5e9',
  },
  tall: {
    id: 'tall',
    label: 'Neutral Biped Tall (1.72m)',
    heightM: 1.72,
    footSoleH: 0.05,
    shinL: 0.42,
    thighL: 0.43,
    torsoH: 0.42,
    shoulderOffsetY: 0.06,
    neckH: 0.22,
    headRadius: 0.12,
    shoulderHalfW: 0.22,
    hipHalfW: 0.11,
    upperArmL: 0.33,
    forearmL: 0.31,
    torsoRadius: 0.14,
    limbRadius: 0.042,
    bodyColor: '#818cf8',
    accentColor: '#6366f1',
  },
};

export interface CreateNeutralBipedContactSceneOptions {
  proportion?: NeutralBipedProportionId;
  lengthUnit?: AnimationLengthUnit;
  /** When `false`, omits Stage 2 IK+contact intent so callers can compare keyframe-only ("before") vs IK+contact ("after"). */
  includeContactIk?: boolean;
  /** When `true`, removes `wrist_r` to exercise missing-wrist degradation. */
  omitWristBone?: boolean;
  title?: string;
}

function scaleVec3(v: Vec3, s: number): Vec3 {
  return [v[0] * s, v[1] * s, v[2] * s];
}

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function rVec3(v: Vec3): Vec3 {
  return [round6(v[0]), round6(v[1]), round6(v[2])];
}

/**
 * Create a self-contained, renderable `.pi3d` v1 scene containing one articulated neutral biped
 * (`compact` or `tall`) and a shared tabletop reach-and-touch contact clip (3.0 s @ 25 fps).
 */
export function createNeutralBipedContactScene(
  options: CreateNeutralBipedContactSceneOptions = {},
): Scene3DDocument {
  const propId: NeutralBipedProportionId = options.proportion ?? 'compact';
  const unit: AnimationLengthUnit = options.lengthUnit ?? 'm';
  const includeContactIk = options.includeContactIk !== false;
  const omitWristBone = Boolean(options.omitWristBone);

  const p = NEUTRAL_BIPED_PROPORTIONS[propId];
  const unitScale = LENGTH_UNIT_TO_METERS[unit];
  const inv = 1 / unitScale; // meters -> scene unit
  const rigId = `rig_${propId}`;
  const objPrefix = `${rigId}__`;

  const pelvisY = p.footSoleH + p.shinL + p.thighL;

  const jointsM: Array<{
    id: string;
    parentId: string | null;
    slot: string;
    restPositionM: Vec3;
  }> = [
    { id: 'pelvis', parentId: null, slot: 'pelvis', restPositionM: [0, pelvisY, 0] },
    { id: 'chest', parentId: 'pelvis', slot: 'chest', restPositionM: [0, p.torsoH, 0] },
    { id: 'head', parentId: 'chest', slot: 'head', restPositionM: [0, p.neckH, 0] },
    { id: 'shoulder_l', parentId: 'chest', slot: 'shoulder_l', restPositionM: [-p.shoulderHalfW, p.shoulderOffsetY, 0] },
    { id: 'elbow_l', parentId: 'shoulder_l', slot: 'elbow_l', restPositionM: [0, -p.upperArmL, 0] },
    { id: 'wrist_l', parentId: 'elbow_l', slot: 'wrist_l', restPositionM: [0, -p.forearmL, 0] },
    { id: 'shoulder_r', parentId: 'chest', slot: 'shoulder_r', restPositionM: [p.shoulderHalfW, p.shoulderOffsetY, 0] },
    { id: 'elbow_r', parentId: 'shoulder_r', slot: 'elbow_r', restPositionM: [0, -p.upperArmL, 0] },
    ...(!omitWristBone
      ? [{ id: 'wrist_r', parentId: 'elbow_r', slot: 'wrist_r', restPositionM: [0, -p.forearmL, 0] as Vec3 }]
      : []),
    { id: 'hip_l', parentId: 'pelvis', slot: 'hip_l', restPositionM: [-p.hipHalfW, 0, 0] },
    { id: 'knee_l', parentId: 'hip_l', slot: 'knee_l', restPositionM: [0, -p.thighL, 0] },
    { id: 'ankle_l', parentId: 'knee_l', slot: 'ankle_l', restPositionM: [0, -p.shinL, 0] },
    { id: 'hip_r', parentId: 'pelvis', slot: 'hip_r', restPositionM: [p.hipHalfW, 0, 0] },
    { id: 'knee_r', parentId: 'hip_r', slot: 'knee_r', restPositionM: [0, -p.thighL, 0] },
    { id: 'ankle_r', parentId: 'knee_r', slot: 'ankle_r', restPositionM: [0, -p.shinL, 0] },
  ];

  const rigJoints: RigJointDefinition[] = jointsM.map((j) => ({
    id: j.id,
    parentId: j.parentId,
    slot: j.slot,
    restPosition: rVec3(scaleVec3(j.restPositionM, inv)),
    restRotation: [0, 0, 0],
    sceneObjectId: `${objPrefix}${j.id}`,
    axis: { eulerOrder: 'XYZ' },
  }));

  const rigDef: CharacterRigDefinition = {
    id: rigId,
    name: p.label,
    rootObjectId: `${objPrefix}root`,
    proportions: {
      height: round6(p.heightM * inv),
      shoulderWidth: round6(p.shoulderHalfW * 2 * inv),
      armLength: round6((p.upperArmL + p.forearmL) * inv),
      legLength: round6((p.thighL + p.shinL) * inv),
    },
    joints: rigJoints,
    leftRightMap: {
      shoulder_l: 'shoulder_r',
      elbow_l: 'elbow_r',
      ...(!omitWristBone ? { wrist_l: 'wrist_r' } : {}),
      hip_l: 'hip_r',
      knee_l: 'knee_r',
      ankle_l: 'ankle_r',
    },
  };

  // Build renderable Three.js scene objects bound 1:1 to every joint
  const objects: Array<Partial<Scene3DObject> & { id: string; type: Scene3DObject['type'] }> = [
    {
      id: `${objPrefix}root`,
      name: p.label,
      type: 'group',
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
    },
  ];

  for (const j of jointsM) {
    const objId = `${objPrefix}${j.id}`;
    const parentObjId = j.parentId ? `${objPrefix}${j.parentId}` : `${objPrefix}root`;
    objects.push({
      id: objId,
      name: j.id,
      type: 'group',
      parentId: parentObjId,
      position: rVec3(scaleVec3(j.restPositionM, inv)),
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
    });
  }

  // Visual limb & torso primitives attached rigidly under their owning joint groups
  const jointColor = '#e2e8f0';
  const limbMat = { color: p.bodyColor, metalness: 0.15, roughness: 0.38 };
  const jointMat = { color: jointColor, metalness: 0.25, roughness: 0.3 };
  const wristMat = {
    color: '#fbbf24',
    emissive: '#f59e0b',
    emissiveIntensity: 0.45,
    metalness: 0.2,
    roughness: 0.25,
  };

  const addVisual = (
    id: string,
    parentJoint: string,
    type: Scene3DObject['type'],
    posM: Vec3,
    geometry: Scene3DObject['geometry'],
    material = limbMat,
  ) => {
    objects.push({
      id: `${objPrefix}vis_${id}`,
      name: id,
      type,
      parentId: `${objPrefix}${parentJoint}`,
      position: rVec3(scaleVec3(posM, inv)),
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      geometry,
      material,
    });
  };

  // Pelvis & torso
  addVisual(
    'pelvis_mesh',
    'pelvis',
    'roundedBox',
    [0, 0, 0],
    {
      width: round6(p.hipHalfW * 2.2 * inv),
      height: round6(0.11 * inv),
      depth: round6(p.torsoRadius * 1.45 * inv),
      radius: round6(0.03 * inv),
    },
    { color: p.accentColor, metalness: 0.18, roughness: 0.36 },
  );
  addVisual(
    'torso_mesh',
    'pelvis',
    'roundedBox',
    [0, p.torsoH * 0.56, 0],
    {
      width: round6(p.shoulderHalfW * 1.85 * inv),
      height: round6(p.torsoH * 0.92 * inv),
      depth: round6(p.torsoRadius * 1.55 * inv),
      radius: round6(0.04 * inv),
    },
    limbMat,
  );
  addVisual(
    'neck_mesh',
    'chest',
    'cylinder',
    [0, p.neckH * 0.45, 0],
    {
      radiusTop: round6(p.limbRadius * 1.05 * inv),
      radiusBottom: round6(p.limbRadius * 1.15 * inv),
      height: round6(p.neckH * 0.85 * inv),
      segments: 16,
    },
    jointMat,
  );
  addVisual(
    'head_mesh',
    'head',
    'sphere',
    [0, p.headRadius * 0.2, 0],
    { radius: round6(p.headRadius * inv) },
    jointMat,
  );
  addVisual(
    'visor_mesh',
    'head',
    'roundedBox',
    [0, p.headRadius * 0.22, p.headRadius * 0.78],
    {
      width: round6(p.headRadius * 1.15 * inv),
      height: round6(p.headRadius * 0.42 * inv),
      depth: round6(p.headRadius * 0.35 * inv),
      radius: round6(0.015 * inv),
    },
    { color: '#0f172a', metalness: 0.4, roughness: 0.2 },
  );

  // Arms & legs (capsules centered halfway down each bone)
  const addSegment = (id: string, parentJoint: string, lenM: number, radiusM: number, mat = limbMat) => {
    const capLen = Math.max(0.01, lenM - radiusM * 1.6);
    addVisual(
      id,
      parentJoint,
      'capsule',
      [0, -lenM * 0.5, 0],
      { radius: round6(radiusM * inv), length: round6(capLen * inv) },
      mat,
    );
  };

  addVisual('shoulder_l_joint', 'shoulder_l', 'sphere', [0, 0, 0], { radius: round6(p.limbRadius * 1.12 * inv) }, jointMat);
  addSegment('upper_arm_l', 'shoulder_l', p.upperArmL, p.limbRadius);
  addVisual('elbow_l_joint', 'elbow_l', 'sphere', [0, 0, 0], { radius: round6(p.limbRadius * 1.02 * inv) }, jointMat);
  addSegment('forearm_l', 'elbow_l', p.forearmL, p.limbRadius * 0.88);
  addVisual('wrist_l_marker', 'wrist_l', 'sphere', [0, 0, 0], { radius: round6(p.limbRadius * 0.95 * inv) }, jointMat);

  addVisual('shoulder_r_joint', 'shoulder_r', 'sphere', [0, 0, 0], { radius: round6(p.limbRadius * 1.12 * inv) }, jointMat);
  addSegment('upper_arm_r', 'shoulder_r', p.upperArmL, p.limbRadius);
  addVisual('elbow_r_joint', 'elbow_r', 'sphere', [0, 0, 0], { radius: round6(p.limbRadius * 1.05 * inv) }, jointMat);
  addSegment('forearm_r', 'elbow_r', p.forearmL, p.limbRadius * 0.88);
  if (!omitWristBone) {
    addVisual('wrist_r_marker', 'wrist_r', 'sphere', [0, 0, 0], { radius: round6(p.limbRadius * 0.95 * inv) }, wristMat);
  }

  addSegment('thigh_l', 'hip_l', p.thighL, p.limbRadius * 1.25);
  addSegment('shin_l', 'knee_l', p.shinL, p.limbRadius * 1.05);
  addVisual(
    'foot_l_mesh',
    'ankle_l',
    'roundedBox',
    [0, -p.footSoleH * 0.5, 0.035],
    {
      width: round6(p.limbRadius * 2.4 * inv),
      height: round6(p.footSoleH * inv),
      depth: round6(0.15 * inv),
      radius: round6(0.012 * inv),
    },
    { color: '#334155', metalness: 0.15, roughness: 0.55 },
  );

  addSegment('thigh_r', 'hip_r', p.thighL, p.limbRadius * 1.25);
  addSegment('shin_r', 'knee_r', p.shinL, p.limbRadius * 1.05);
  addVisual(
    'foot_r_mesh',
    'ankle_r',
    'roundedBox',
    [0, -p.footSoleH * 0.5, 0.035],
    {
      width: round6(p.limbRadius * 2.4 * inv),
      height: round6(p.footSoleH * inv),
      depth: round6(0.15 * inv),
      radius: round6(0.012 * inv),
    },
    { color: '#334155', metalness: 0.15, roughness: 0.55 },
  );

  // Shared reachable tabletop target object & slender stand (identical world coords across both proportions)
  const targetStartM: Vec3 = [0.22, 0.92, 0.30];
  const targetMidM: Vec3 = [0.27, 0.96, 0.32];
  const pedestalHeightM = 0.86;
  objects.push(
    {
      id: 'target-pedestal-base',
      name: 'Target Stand Base',
      type: 'cylinder',
      position: rVec3(scaleVec3([0.24, 0.012, 0.31], inv)),
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      geometry: {
        radiusTop: round6(0.11 * inv),
        radiusBottom: round6(0.12 * inv),
        height: round6(0.024 * inv),
        segments: 24,
      },
      material: { color: '#334155', metalness: 0.4, roughness: 0.45 },
    },
    {
      id: 'target-pedestal',
      name: 'Target Stand Pole',
      type: 'cylinder',
      position: rVec3(scaleVec3([0.24, pedestalHeightM * 0.5, 0.31], inv)),
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      geometry: {
        radiusTop: round6(0.018 * inv),
        radiusBottom: round6(0.024 * inv),
        height: round6(pedestalHeightM * inv),
        segments: 20,
      },
      material: { color: '#475569', metalness: 0.45, roughness: 0.4 },
    },
    {
      id: 'contact-target',
      name: 'Contact Target',
      type: 'sphere',
      position: rVec3(scaleVec3(targetStartM, inv)),
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      geometry: { radius: round6(0.048 * inv), segments: 24 },
      material: {
        color: '#22d3ee',
        emissive: '#06b6d4',
        emissiveIntensity: 0.55,
        opacity: 0.65,
        metalness: 0.15,
        roughness: 0.2,
      },
    },
  );

  // Shared 3.0s @ 25fps reach-and-touch clip
  const contacts: ContactIntentSpec[] = includeContactIk
    ? [
        {
          id: 'touch-target-r',
          rigId,
          kind: 'touch',
          effectorSlot: 'wrist_r',
          targetObjectId: 'contact-target',
          poleHint: [0.35, -0.25, -0.9],
          startTime: 0.6,
          endTime: 2.6,
          blendInSec: 0.55,
          blendOutSec: 0.45,
          contactToleranceM: 0.015,
          weight: 1,
        },
      ]
    : [];

  const animation: Scene3DAnimationSpec = {
    version: ANIMATION_CONTRACT_VERSION,
    space: {
      lengthUnit: unit,
      upAxis: 'y',
      forwardAxis: '+z',
      handedness: 'right',
      leftAxis: '-x',
    },
    timebase: {
      fps: 25,
      simStepHz: 200,
      durationSec: 3.0,
    },
    rootMotionMode: 'worldRoot',
    source: {
      schemaVersion: 'pi3d/v1',
      source: 'synthetic',
      revision: 'v1-baseline',
    },
    rigs: [rigDef],
    clips: [
      {
        id: 'reach-touch-clip',
        rigId,
        name: 'Neutral Reach & Touch',
        startTime: 0,
        endTime: 3.0,
        rootMotionMode: 'worldRoot',
        weight: 1,
        channels: [
          {
            jointId: 'pelvis',
            keyframes: [
              { time: 0.0, position: [0, 0, 0], easing: 'easeInOut' },
              { time: 0.8, position: rVec3(scaleVec3([0, -0.015, 0.01], inv)), easing: 'easeInOut' },
              { time: 2.2, position: rVec3(scaleVec3([0, -0.015, 0.01], inv)), easing: 'easeInOut' },
              { time: 3.0, position: [0, 0, 0] },
            ],
          },
          {
            jointId: 'chest',
            keyframes: [
              { time: 0.0, rotation: [0, 0, 0], easing: 'easeInOut' },
              { time: 0.7, rotation: [0.08, -0.1, 0], easing: 'easeInOut' },
              { time: 2.2, rotation: [0.08, -0.1, 0], easing: 'easeInOut' },
              { time: 3.0, rotation: [0, 0, 0] },
            ],
          },
          {
            jointId: 'head',
            keyframes: [
              { time: 0.0, rotation: [0, 0, 0], easing: 'easeInOut' },
              { time: 0.6, rotation: [0.06, -0.14, 0], easing: 'easeInOut' },
              { time: 2.3, rotation: [0.06, -0.14, 0], easing: 'easeInOut' },
              { time: 3.0, rotation: [0, 0, 0] },
            ],
          },
          {
            jointId: 'shoulder_r',
            keyframes: [
              { time: 0.0, rotation: [0, 0, 0], easing: 'easeInOut' },
              { time: 0.8, rotation: [-0.55, 0, 0.14], easing: 'easeInOut' },
              { time: 2.2, rotation: [-0.55, 0, 0.14], easing: 'easeInOut' },
              { time: 3.0, rotation: [0, 0, 0] },
            ],
          },
          {
            jointId: 'elbow_r',
            keyframes: [
              { time: 0.0, rotation: [0, 0, 0], easing: 'easeInOut' },
              { time: 0.8, rotation: [-0.45, 0, 0], easing: 'easeInOut' },
              { time: 2.2, rotation: [-0.45, 0, 0], easing: 'easeInOut' },
              { time: 3.0, rotation: [0, 0, 0] },
            ],
          },
          {
            jointId: 'shoulder_l',
            keyframes: [
              { time: 0.0, rotation: [0, 0, 0], easing: 'easeInOut' },
              { time: 0.9, rotation: [0.14, 0, -0.06], easing: 'easeInOut' },
              { time: 2.2, rotation: [0.14, 0, -0.06], easing: 'easeInOut' },
              { time: 3.0, rotation: [0, 0, 0] },
            ],
          },
        ],
      },
    ],
    ...(contacts.length > 0 ? { contacts } : {}),
  };

  return normalizeScene({
    schema: 'pi3d/v1',
    title: options.title ?? `${p.label} — Reach & Touch`,
    background: '#0f172a',
    environment: {
      preset: 'studio',
      envIntensity: 0.95,
      toneMapping: 'aces',
      grid: true,
      floor: { enabled: true, color: '#1e293b', roughness: 0.72, y: 0 },
      fog: null,
    },
    // Fixed 3/4 side-front-right camera so compact & tall proportions show full body, feet, reaching arm, and target cleanly with zero pedestal occlusion
    camera: {
      position: rVec3(scaleVec3([2.45, 1.18, 0.72], inv)),
      target: rVec3(scaleVec3([0.12, 0.86, 0.14], inv)),
      fov: 42,
      locked: false,
    },
    lights: [
      { id: 'amb', type: 'ambient', color: '#cbd5e1', intensity: 0.6 },
      { id: 'key', type: 'directional', color: '#ffffff', intensity: 2.1, position: rVec3(scaleVec3([4, 7, 5], inv)), castShadow: true },
      { id: 'rim', type: 'point', color: '#38bdf8', intensity: 1.2, position: rVec3(scaleVec3([-3, 3.5, -3], inv)), castShadow: false },
    ],
    objects,
    animation,
    timeline: {
      duration: 3.0,
      fps: 25,
      loop: false,
      tracks: [
        {
          id: 'target-shift',
          targetId: 'contact-target',
          property: 'position',
          easing: 'easeInOut',
          keyframes: [
            { time: 0.0, value: rVec3(scaleVec3(targetStartM, inv)) },
            { time: 1.2, value: rVec3(scaleVec3(targetStartM, inv)) },
            { time: 1.7, value: rVec3(scaleVec3(targetMidM, inv)) },
            { time: 2.2, value: rVec3(scaleVec3(targetStartM, inv)) },
            { time: 3.0, value: rVec3(scaleVec3(targetStartM, inv)) },
          ],
        },
      ],
      ambientMotions: [],
    },
  });
}

export type InvalidAnimationFixtureKind =
  | 'missing-wrist'
  | 'invalid-unit'
  | 'parent-cycle'
  | 'unknown-version';

/**
 * Create a raw JSON fixture exercising one of the four mandatory error / degradation cases
 * without mutating any shared template.
 */
export function createInvalidAnimationFixture(kind: InvalidAnimationFixtureKind): Record<string, unknown> {
  if (kind === 'missing-wrist') {
    return JSON.parse(
      JSON.stringify(createNeutralBipedContactScene({ proportion: 'compact', omitWristBone: true })),
    ) as Record<string, unknown>;
  }

  const base = JSON.parse(
    JSON.stringify(createNeutralBipedContactScene({ proportion: 'compact' })),
  ) as Record<string, unknown>;
  const anim = base.animation as Record<string, unknown>;

  if (kind === 'invalid-unit') {
    (anim.space as Record<string, unknown>).lengthUnit = 'inch';
    return base;
  }

  if (kind === 'parent-cycle') {
    const rigs = anim.rigs as Array<{ joints: Array<{ id: string; parentId: string | null }> }>;
    const joints = rigs[0]!.joints;
    const pelvis = joints.find((j) => j.id === 'pelvis')!;
    pelvis.parentId = 'chest'; // creates pelvis -> chest -> pelvis cycle
    return base;
  }

  // unknown-version: bump both top-level schema & animation.version
  base.schema = 'pi3d/v99';
  anim.version = 99;
  return base;
}
