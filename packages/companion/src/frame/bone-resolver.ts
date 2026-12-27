import * as THREE from "three";
import type { AvatarPackManifest } from "../contract/types.ts";

export type AvatarBoneSlot =
  | "spine"
  | "head"
  | "mouth"
  | "leftEye"
  | "rightEye"
  | "leftArm"
  | "rightArm"
  | "leftForearm"
  | "rightForearm"
  | "leftLeg"
  | "rightLeg"
  | "accentLight";

export interface BoneNodeLike {
  readonly name: string;
  readonly children?: readonly BoneNodeLike[];
}

export interface ResolvedBoneMap<T extends BoneNodeLike = THREE.Object3D> {
  spine?: T;
  head?: T;
  mouth?: T;
  leftEye?: T;
  rightEye?: T;
  leftArm?: T;
  rightArm?: T;
  leftForearm?: T;
  rightForearm?: T;
  leftLeg?: T;
  rightLeg?: T;
  accentLight?: T;
}

interface SlotRule {
  /** Preferred exact / normalized aliases (ordered by priority). */
  exact: readonly string[];
  /** Patterns matched against normalized names (separators removed) or raw lowercase names. */
  patterns: readonly RegExp[];
  /** Patterns that disqualify false positives (e.g. upper arm must not grab forearm/hinge/hand). */
  exclude?: readonly RegExp[];
}

const SLOT_RULES: Record<AvatarBoneSlot, SlotRule> = {
  spine: {
    exact: [
      "spine", "Spine", "Spine1", "Spine2", "Chest", "UpperChest", "Torso", "UpperBody",
      "J_Bip_C_Spine", "J_Bip_C_Chest", "mixamorigSpine", "mixamorig:Spine", "mixamorigSpine1", "mixamorig:Spine1",
      "spine.001", "spine_01", "spine.002",
    ],
    patterns: [/(?:^|[._:\-\s])(?:spine\d*|chest|torso|upperbody)(?:$|[._:\-\s])/i, /mixamorig:?spine\d*$/i, /j_bip_c_(?:spine|chest)/i],
    exclude: [/pelvis|hips|neck|head|tail|coat/i],
  },
  head: {
    exact: ["Head", "head", "J_Bip_C_Head", "mixamorigHead", "mixamorig:Head", "head.001", "head_01"],
    patterns: [/(?:^|[._:\-\s])head(?:$|[._:\-\s])/i, /mixamorig:?head$/i, /j_bip_c_head/i],
    exclude: [/headband|headphone|headlight|subhead/i],
  },
  mouth: {
    exact: ["Mouth", "mouth", "Jaw", "jaw", "J_Adj_C_Jaw", "mixamorigJaw", "mixamorig:Jaw"],
    patterns: [/(?:^|[._:\-\s])(?:mouth|jaw)(?:$|[._:\-\s])/i],
  },
  leftEye: {
    exact: ["EyeL", "Eye_L", "Eye.L", "LeftEye", "left.eye", "left_eye", "J_Adj_L_FaceEye", "mixamorigLeftEye", "mixamorig:LeftEye"],
    patterns: [/(?:^|[._:\-\s])(?:left[._\-\s]?eye|eye[._\-\s]?l|l[._\-\s]?eye)(?:$|[._:\-\s])/i, /j_adj_l_faceeye/i, /mixamorig:?lefteye$/i],
    exclude: [/brow|lid|lash|socket|target/i],
  },
  rightEye: {
    exact: ["EyeR", "Eye_R", "Eye.R", "RightEye", "right.eye", "right_eye", "J_Adj_R_FaceEye", "mixamorigRightEye", "mixamorig:RightEye"],
    patterns: [/(?:^|[._:\-\s])(?:right[._\-\s]?eye|eye[._\-\s]?r|r[._\-\s]?eye)(?:$|[._:\-\s])/i, /j_adj_r_faceeye/i, /mixamorig:?righteye$/i],
    exclude: [/brow|lid|lash|socket|target/i],
  },
  leftArm: {
    exact: [
      "ArmL", "Arm_L", "Arm.L", "left.arm", "left_arm", "LeftArm", "LeftUpperArm",
      "upper_arm.L", "upper_arm_l", "UpperArm_L", "J_Bip_L_UpperArm", "mixamorigLeftArm", "mixamorig:LeftArm",
    ],
    patterns: [
      /(?:^|[._:\-\s])(?:left[._\-\s]?(?:upper[._\-\s]?)?arm|upper[._\-\s]?arm[._\-\s]?l|arm[._\-\s]?l)(?:$|[._:\-\s])/i,
      /j_bip_l_upperarm/i,
      /mixamorig:?leftarm$/i,
    ],
    exclude: [/hinge|forearm|lower|elbow|hand|wrist|palm|end|tip|sleeve|finger|shoulder|clavicle/i],
  },
  rightArm: {
    exact: [
      "ArmR", "Arm_R", "Arm.R", "right.arm", "right_arm", "RightArm", "RightUpperArm",
      "upper_arm.R", "upper_arm_r", "UpperArm_R", "J_Bip_R_UpperArm", "mixamorigRightArm", "mixamorig:RightArm",
    ],
    patterns: [
      /(?:^|[._:\-\s])(?:right[._\-\s]?(?:upper[._\-\s]?)?arm|upper[._\-\s]?arm[._\-\s]?r|arm[._\-\s]?r)(?:$|[._:\-\s])/i,
      /j_bip_r_upperarm/i,
      /mixamorig:?rightarm$/i,
    ],
    exclude: [/hinge|forearm|lower|elbow|hand|wrist|palm|end|tip|sleeve|finger|shoulder|clavicle/i],
  },
  leftForearm: {
    exact: [
      "left.arm.hinge", "LeftForeArm", "LeftForearm", "LeftLowerArm", "ForeArmL", "ForearmL",
      "forearm.L", "forearm_l", "lower_arm.L", "LowerArm_L", "J_Bip_L_LowerArm",
      "mixamorigLeftForeArm", "mixamorig:LeftForeArm", "left_forearm", "left.forearm",
    ],
    patterns: [
      /(?:^|[._:\-\s])(?:left[._\-\s]?(?:forearm|lower[._\-\s]?arm|arm[._\-\s]?hinge|elbow)|(?:forearm|lower[._\-\s]?arm)[._\-\s]?l)(?:$|[._:\-\s])/i,
      /j_bip_l_lowerarm/i,
      /mixamorig:?leftforearm$/i,
    ],
    exclude: [/hand|wrist|palm|end|tip|sleeve|finger/i],
  },
  rightForearm: {
    exact: [
      "right.arm.hinge", "RightForeArm", "RightForearm", "RightLowerArm", "ForeArmR", "ForearmR",
      "forearm.R", "forearm_r", "lower_arm.R", "LowerArm_R", "J_Bip_R_LowerArm",
      "mixamorigRightForeArm", "mixamorig:RightForeArm", "right_forearm", "right.forearm",
    ],
    patterns: [
      /(?:^|[._:\-\s])(?:right[._\-\s]?(?:forearm|lower[._\-\s]?arm|arm[._\-\s]?hinge|elbow)|(?:forearm|lower[._\-\s]?arm)[._\-\s]?r)(?:$|[._:\-\s])/i,
      /j_bip_r_lowerarm/i,
      /mixamorig:?rightforearm$/i,
    ],
    exclude: [/hand|wrist|palm|end|tip|sleeve|finger/i],
  },
  leftLeg: {
    exact: [
      "LegL", "Leg_L", "Leg.L", "left.leg", "left_leg", "LeftLeg", "LeftUpLeg", "LeftUpperLeg", "LeftThigh",
      "thigh.L", "thigh_l", "upper_leg.L", "J_Bip_L_UpperLeg", "mixamorigLeftUpLeg", "mixamorig:LeftUpLeg",
    ],
    patterns: [
      /(?:^|[._:\-\s])(?:left[._\-\s]?(?:up(?:per)?[._\-\s]?leg|leg|thigh)|(?:up(?:per)?[._\-\s]?leg|leg|thigh)[._\-\s]?l)(?:$|[._:\-\s])/i,
      /j_bip_l_upperleg/i,
      /mixamorig:?leftupleg$/i,
    ],
    exclude: [/hinge|lower|shin|calf|knee|foot|ankle|toe|end|boot|trouser/i],
  },
  rightLeg: {
    exact: [
      "LegR", "Leg_R", "Leg.R", "right.leg", "right_leg", "RightLeg", "RightUpLeg", "RightUpperLeg", "RightThigh",
      "thigh.R", "thigh_r", "upper_leg.R", "J_Bip_R_UpperLeg", "mixamorigRightUpLeg", "mixamorig:RightUpLeg",
    ],
    patterns: [
      /(?:^|[._:\-\s])(?:right[._\-\s]?(?:up(?:per)?[._\-\s]?leg|leg|thigh)|(?:up(?:per)?[._\-\s]?leg|leg|thigh)[._\-\s]?r)(?:$|[._:\-\s])/i,
      /j_bip_r_upperleg/i,
      /mixamorig:?rightupleg$/i,
    ],
    exclude: [/hinge|lower|shin|calf|knee|foot|ankle|toe|end|boot|trouser/i],
  },
  accentLight: {
    exact: ["AccentLight", "LampBulb", "Bulb", "EmissiveCore", "GlowCore"],
    patterns: [/(?:^|[._:\-\s])(?:accentlight|lampbulb|glowcore|emissive)(?:$|[._:\-\s])/i],
  },
};

function normalizeToken(name: string): string {
  return name.toLowerCase().replace(/[._:\-\s]+/g, "");
}

function collectNodes<T extends BoneNodeLike>(root: T): T[] {
  const out: T[] = [];
  const stack: T[] = [root];
  while (stack.length) {
    const cur = stack.shift()!;
    out.push(cur);
    if (cur.children?.length) {
      for (const child of cur.children) stack.push(child as T);
    }
  }
  return out;
}

/**
 * Resolves a single bone/node slot using manifest override first, then exact,
 * normalized, and regex fuzzy fallbacks across stylized glTF, Mixamo, VRM, and Rigify conventions.
 */
export function findBoneNode<T extends BoneNodeLike>(
  nodes: readonly T[],
  slot: AvatarBoneSlot,
  manifestName?: string,
): T | undefined {
  // 1. Manifest override: exact -> case-insensitive -> normalized exact
  if (manifestName && manifestName.trim()) {
    const wanted = manifestName.trim();
    const wantedLower = wanted.toLowerCase();
    const wantedNorm = normalizeToken(wanted);
    const exact = nodes.find((n) => n.name === wanted);
    if (exact) return exact;
    const ci = nodes.find((n) => n.name.toLowerCase() === wantedLower);
    if (ci) return ci;
    const norm = nodes.find((n) => normalizeToken(n.name) === wantedNorm);
    if (norm) return norm;
  }

  const rule = SLOT_RULES[slot];

  // 2. Exact / case-insensitive match against known canonical names
  for (const cand of rule.exact) {
    const hit = nodes.find((n) => n.name === cand);
    if (hit) return hit;
  }
  const exactLower = new Set(rule.exact.map((c) => c.toLowerCase()));
  for (const node of nodes) {
    if (exactLower.has(node.name.toLowerCase())) return node;
  }

  // 3. Normalized token exact match (respecting exclusions)
  const exactNorm = new Set(rule.exact.map(normalizeToken));
  for (const node of nodes) {
    if (!node.name) continue;
    if (rule.exclude?.some((re) => re.test(node.name))) continue;
    if (exactNorm.has(normalizeToken(node.name))) return node;
  }

  // 4. Pattern match (respecting exclusions)
  for (const pat of rule.patterns) {
    const hit = nodes.find((n) => n.name && !rule.exclude?.some((re) => re.test(n.name)) && pat.test(n.name));
    if (hit) return hit;
  }

  return undefined;
}

export function resolveAvatarBones<T extends BoneNodeLike>(
  root: T,
  bones?: AvatarPackManifest["bones"],
): ResolvedBoneMap<T> {
  const nodes = collectNodes(root);
  const slots: AvatarBoneSlot[] = [
    "spine",
    "head",
    "mouth",
    "leftEye",
    "rightEye",
    "leftArm",
    "rightArm",
    "leftForearm",
    "rightForearm",
    "leftLeg",
    "rightLeg",
    "accentLight",
  ];
  const resolved: ResolvedBoneMap<T> = {};
  for (const slot of slots) {
    const hit = findBoneNode(nodes, slot, bones?.[slot]);
    if (hit) resolved[slot] = hit;
  }
  return resolved;
}

export type ArmRestPoseKind = "a-pose" | "t-pose";

/**
 * Auto-detects whether an avatar's upper arms rest in a horizontal T-pose (common in VRM/Mixamo)
 * vs a downward-angled A-pose so procedural limb deltas look natural across arbitrary rigs.
 */
export function detectArmRestPose(
  leftArm?: THREE.Object3D,
  leftForearm?: THREE.Object3D,
  rightArm?: THREE.Object3D,
  rightForearm?: THREE.Object3D,
): ArmRestPoseKind {
  const measure = (upper?: THREE.Object3D, lower?: THREE.Object3D): THREE.Vector3 | null => {
    if (!upper) return null;
    const child = lower && lower.parent === upper ? lower : upper.children.find((c) => c.position.lengthSq() > 1e-6);
    if (!child) return null;
    const dir = child.position.clone().applyQuaternion(upper.quaternion);
    if (dir.lengthSq() <= 1e-8) return null;
    return dir.normalize();
  };
  const samples = [measure(leftArm, leftForearm), measure(rightArm, rightForearm)].filter(
    (v): v is THREE.Vector3 => v !== null,
  );
  if (!samples.length) return "a-pose";
  const avgAbsX = samples.reduce((acc, v) => acc + Math.abs(v.x), 0) / samples.length;
  const avgAbsY = samples.reduce((acc, v) => acc + Math.abs(v.y), 0) / samples.length;
  return avgAbsX > avgAbsY * 1.15 ? "t-pose" : "a-pose";
}
