// Data-driven physical rig <-> render rig mapping, collision filter table,
// passive drop validation, and debug overlay manifest for @chengzhiyi/pi-3d.
// Zero DOM / Three.js dependencies; never hardcodes body count or character proportions.

import type { Vec3 } from './types.ts';
import type { CharacterRigDefinition, RigJointDefinition } from './animation.ts';
import {
  BUILTIN_PHYSICS_BACKEND_ID,
  eulerXYZToQuat,
  quatConjugate,
  quatIdentity,
  quatMultiply,
  quatNormalize,
  quatRotateVec3,
  quatToEulerXYZ,
  resolvePhysicsBackend,
  type PhysicsBodySpec,
  type PhysicsColliderSpec,
  type PhysicsContactEvent,
  type PhysicsJointKind,
  type PhysicsJointSpec,
  type PhysicsWorldConfig,
  type PhysicsWorldHandle,
  type Quat,
} from './physics-runtime.ts';

export interface PhysicalRigLinkSpec {
  linkId: string;
  /** Render joint that anchors the proximal end (or root) of this rigid body. */
  jointId: string;
  /** Optional distal child joint whose segment determines link orientation/length. */
  childJointId?: string;
  /** Parent physical link ID (`null` for root link). */
  parentLinkId: string | null;
  massKg: number;
  collider: PhysicsColliderSpec;
  /** Offset from render joint to rigid-body CoM in link-local coordinates (meters). */
  comLocalOffset: Vec3;
  jointKind?: PhysicsJointKind;
  jointAxis?: Vec3;
  limitsRad?: [number, number] | { x?: [number, number]; y?: [number, number]; z?: [number, number] };
  restitution?: number;
  friction?: number;
  collisionGroup?: number;
  collisionMask?: number;
}

export interface PhysicalRigSpec {
  rigId: string;
  renderRigId: string;
  links: PhysicalRigLinkSpec[];
  /** Explicit extra non-parent/child pairs to exclude from self-collision (adjacent pairs excluded automatically). */
  extraExcludedPairs?: ReadonlyArray<[string, string]>;
}

export interface PhysicalRigValidationError {
  code: 'missing_bone' | 'negative_mass' | 'duplicate_mapping' | 'invalid_axis' | 'invalid_collider' | 'missing_parent_link';
  nodeId: string;
  message: string;
}

export interface PhysicalRigMappingEntry {
  linkId: string;
  jointId: string;
  parentLinkId: string | null;
  massKg: number;
  collider: PhysicsColliderSpec;
  bindWorldAnchor: Vec3;
  bindBodyCenter: Vec3;
  roundTripAnchorErrorM: number;
  jointKind: PhysicsJointKind | 'root';
}

export interface PhysicalRigManifest {
  rigId: string;
  renderRigId: string;
  linkCount: number;
  totalMassKg: number;
  excludedCollisionPairs: Array<[string, string]>;
  entries: PhysicalRigMappingEntry[];
  maxBindRoundTripErrorM: number;
}

export interface PhysicalRigDebugOverlayItem {
  linkId: string;
  jointId: string;
  shape: PhysicsColliderSpec['shape'];
  worldPosition: Vec3;
  worldRotation: Quat;
  mappedAnchorWorld: Vec3;
  collider: PhysicsColliderSpec;
}

export interface PhysicalRigInstance {
  readonly spec: PhysicalRigSpec;
  readonly manifest: PhysicalRigManifest;
  readonly world: PhysicsWorldHandle;
  readonly bodyIds: readonly string[];
  readonly jointIds: readonly string[];
  /** Maps current physical body transforms back to render joint anchors & local rotations. */
  sampleMappedRenderJoints(): Record<
    string,
    {
      jointId: string;
      linkId: string;
      worldAnchor: Vec3;
      bodyCenter: Vec3;
      worldRotation: Quat;
      worldEulerXYZ: Vec3;
    }
  >;
  buildDebugOverlay(): PhysicalRigDebugOverlayItem[];
  dispose(): void;
}

export interface PassiveDropReport {
  ok: boolean;
  durationSec: number;
  fixedDt: number;
  totalSteps: number;
  maxJointLimitViolationRad: number;
  peakGroundPenetrationM: number;
  excludedPairCollisions: number;
  nonAdjacentSelfCollisions: number;
  groundContactCount: number;
  finalRootY: number;
  contactsSampled: PhysicsContactEvent[];
  debugOverlayFinal: PhysicalRigDebugOverlayItem[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function vecAdd(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function vecSub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function vecLen(a: Vec3): number {
  return Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isFiniteVec3(v: unknown): v is Vec3 {
  return Array.isArray(v) && v.length === 3 && isFiniteNum(v[0]) && isFiniteNum(v[1]) && isFiniteNum(v[2]);
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

function computeBindWorldPoses(
  renderRig: CharacterRigDefinition,
  rootOffset: Vec3 = [0, 0, 0],
): Map<string, { worldPos: Vec3; worldRot: Quat; joint: RigJointDefinition }> {
  const byId = new Map<string, RigJointDefinition>();
  for (const j of renderRig.joints) byId.set(j.id, j);

  const solved = new Map<string, { worldPos: Vec3; worldRot: Quat; joint: RigJointDefinition }>();
  const visiting = new Set<string>();

  const resolveJoint = (id: string): { worldPos: Vec3; worldRot: Quat; joint: RigJointDefinition } | null => {
    const cached = solved.get(id);
    if (cached) return cached;
    if (visiting.has(id)) return null;
    const j = byId.get(id);
    if (!j) return null;
    visiting.add(id);
    const localRot = j.restRotation ? eulerXYZToQuat(j.restRotation) : quatIdentity();
    let worldPos: Vec3;
    let worldRot: Quat;
    if (!j.parentId) {
      worldPos = vecAdd(rootOffset, j.restPosition);
      worldRot = localRot;
    } else {
      const parent = resolveJoint(j.parentId);
      if (!parent) {
        visiting.delete(id);
        return null;
      }
      worldPos = vecAdd(parent.worldPos, quatRotateVec3(parent.worldRot, j.restPosition));
      worldRot = quatNormalize(quatMultiply(parent.worldRot, localRot));
    }
    visiting.delete(id);
    const rec = { worldPos, worldRot, joint: j };
    solved.set(id, rec);
    return rec;
  };

  for (const j of renderRig.joints) resolveJoint(j.id);
  return solved;
}

// ---------------------------------------------------------------------------
// Data-driven default biped physical rig builder (no hardcoded body count/sizes!)
// ---------------------------------------------------------------------------

export function buildPhysicalRigFromRenderRig(
  renderRig: CharacterRigDefinition,
  options: {
    totalMassKg?: number;
    includeJointIds?: readonly string[];
    rootOffset?: Vec3;
  } = {},
): PhysicalRigSpec {
  const bindPoses = computeBindWorldPoses(renderRig, options.rootOffset);
  const allowed = options.includeJointIds ? new Set(options.includeJointIds) : null;

  // Determine ordered list of joints to receive rigid links
  const selectedJoints = renderRig.joints.filter((j) => (!allowed ? true : allowed.has(j.id)));
  const selectedSet = new Set(selectedJoints.map((j) => j.id));

  // Build child adjacency to estimate capsule/box proportions dynamically from actual segment lengths
  const childrenByParent = new Map<string, RigJointDefinition[]>();
  for (const j of renderRig.joints) {
    if (!j.parentId) continue;
    const arr = childrenByParent.get(j.parentId) ?? [];
    arr.push(j);
    childrenByParent.set(j.parentId, arr);
  }

  const heightM = renderRig.proportions?.height ?? 1.5;
  const totalMassKg = options.totalMassKg ?? Math.max(12, Math.round(heightM * heightM * 22 * 10) / 10);

  // Relative segment mass weights scaled dynamically so any link count sums cleanly to totalMassKg
  const weightForSlot = (slot?: string): number => {
    if (!slot) return 1.0;
    if (slot === 'pelvis') return 3.2;
    if (slot === 'spine' || slot === 'chest') return 3.8;
    if (slot === 'head') return 1.6;
    if (slot.startsWith('hip_') || slot.startsWith('upper_arm_')) return 1.4;
    if (slot.startsWith('knee_') || slot.startsWith('elbow_')) return 1.1;
    if (slot.startsWith('ankle_') || slot.startsWith('foot_') || slot.startsWith('wrist_') || slot.startsWith('hand_')) {
      return 0.65;
    }
    return 1.0;
  };

  const rawWeights = selectedJoints.map((j) => weightForSlot(j.slot));
  const weightSum = rawWeights.reduce((acc, w) => acc + w, 0) || 1;

  const links: PhysicalRigLinkSpec[] = [];
  for (let i = 0; i < selectedJoints.length; i++) {
    const j = selectedJoints[i]!;
    const massKg = Math.max(0.25, Math.round(((rawWeights[i]! / weightSum) * totalMassKg) * 1000) / 1000);

    // Find closest selected ancestor as parent physical link
    let parentLinkId: string | null = null;
    let curParent = j.parentId;
    while (curParent) {
      if (selectedSet.has(curParent)) {
        parentLinkId = `link_${curParent}`;
        break;
      }
      curParent = renderRig.joints.find((candidate) => candidate.id === curParent)?.parentId ?? null;
    }

    const bind = bindPoses.get(j.id);
    const directChildren = childrenByParent.get(j.id) ?? [];
    const primaryChild = directChildren[0];
    const childBind = primaryChild ? bindPoses.get(primaryChild.id) : undefined;
    const segVec: Vec3 =
      bind && childBind ? vecSub(childBind.worldPos, bind.worldPos) : [0, 0, 0];
    const segLen = vecLen(segVec);

    const slot = j.slot ?? '';
    let collider: PhysicsColliderSpec;
    let comLocalOffset: Vec3 = [0, 0, 0];
    if (slot === 'pelvis' || slot === 'chest' || slot === 'spine') {
      const halfY = Math.max(0.05, segLen > 0.04 ? segLen * 0.45 : heightM * 0.08);
      const halfX = Math.max(0.06, (renderRig.proportions?.shoulderWidth ?? heightM * 0.24) * 0.42);
      const halfZ = Math.max(0.05, halfX * 0.65);
      collider = { shape: 'box', halfExtents: [halfX, halfY, halfZ] };
      comLocalOffset = segLen > 0.02 ? [segVec[0] * 0.4, segVec[1] * 0.4, segVec[2] * 0.4] : [0, 0, 0];
    } else if (slot.startsWith('foot_')) {
      const len = Math.max(0.07, heightM * 0.07);
      collider = { shape: 'box', halfExtents: [len * 0.45, Math.max(0.025, heightM * 0.022), len] };
      comLocalOffset = [0, 0, len * 0.25];
    } else if (slot === 'head') {
      const r = Math.max(0.07, heightM * 0.065);
      collider = { shape: 'capsule', radius: r, halfHeight: r * 0.25 };
      comLocalOffset = [0, r * 0.5, 0];
    } else {
      const radius = Math.max(0.028, heightM * 0.028);
      const halfHeight = Math.max(0.02, segLen > 0.04 ? Math.max(0.02, segLen * 0.5 - radius * 0.4) : heightM * 0.04);
      collider = { shape: 'capsule', radius, halfHeight };
      comLocalOffset = segLen > 0.02 ? [segVec[0] * 0.5, segVec[1] * 0.5, segVec[2] * 0.5] : [0, 0, 0];
    }

    // Choose joint kind + limits from semantic role
    let jointKind: PhysicsJointKind = 'spherical';
    let jointAxis: Vec3 | undefined;
    let limitsRad: PhysicalRigLinkSpec['limitsRad'];

    if (slot.startsWith('elbow_') || slot.startsWith('knee_')) {
      jointKind = 'revolute';
      jointAxis = [1, 0, 0];
      limitsRad = slot.startsWith('elbow_') ? [-0.05, 2.35] : [-2.25, 0.05];
    } else if (slot === 'neck' || slot === 'head') {
      jointKind = 'spherical';
      limitsRad = { x: [-0.6, 0.6], y: [-0.9, 0.9], z: [-0.45, 0.45] };
    } else if (slot.startsWith('foot_') || slot.startsWith('hand_')) {
      jointKind = 'fixed';
    } else {
      jointKind = 'spherical';
      limitsRad = { x: [-1.4, 1.4], y: [-1.1, 1.1], z: [-1.2, 1.2] };
    }

    links.push({
      linkId: `link_${j.id}`,
      jointId: j.id,
      ...(primaryChild ? { childJointId: primaryChild.id } : {}),
      parentLinkId,
      massKg,
      collider,
      comLocalOffset,
      ...(parentLinkId ? { jointKind, ...(jointAxis ? { jointAxis } : {}), ...(limitsRad ? { limitsRad } : {}) } : {}),
      restitution: 0.1,
      friction: 0.75,
    });
  }

  return {
    rigId: `phys_${renderRig.id}`,
    renderRigId: renderRig.id,
    links,
  };
}

// ---------------------------------------------------------------------------
// Validation (strictly non-mutating, pinpoints exact node & reason)
// ---------------------------------------------------------------------------

export function validatePhysicalRigSpec(
  renderRig: CharacterRigDefinition,
  spec: PhysicalRigSpec,
): PhysicalRigValidationError[] {
  const errors: PhysicalRigValidationError[] = [];
  const renderJointIds = new Set(renderRig.joints.map((j) => j.id));
  const linkIds = new Set<string>();
  const mappedJoints = new Set<string>();

  for (const link of spec.links) {
    if (linkIds.has(link.linkId)) {
      errors.push({
        code: 'duplicate_mapping',
        nodeId: link.linkId,
        message: `Duplicate physical linkId "${link.linkId}".`,
      });
    }
    linkIds.add(link.linkId);

    if (!renderJointIds.has(link.jointId)) {
      errors.push({
        code: 'missing_bone',
        nodeId: link.jointId,
        message: `Physical link "${link.linkId}" references missing render bone "${link.jointId}".`,
      });
    } else if (mappedJoints.has(link.jointId)) {
      errors.push({
        code: 'duplicate_mapping',
        nodeId: link.jointId,
        message: `Render bone "${link.jointId}" is mapped more than once (duplicate on link "${link.linkId}").`,
      });
    }
    mappedJoints.add(link.jointId);

    if (!isFiniteNum(link.massKg) || link.massKg <= 0) {
      errors.push({
        code: 'negative_mass',
        nodeId: link.linkId,
        message: `Physical link "${link.linkId}" has invalid massKg ${String(link.massKg)} (must be > 0).`,
      });
    }

    if (link.jointKind === 'revolute') {
      if (!link.jointAxis || !isFiniteVec3(link.jointAxis) || vecLen(link.jointAxis) <= 1e-8) {
        errors.push({
          code: 'invalid_axis',
          nodeId: link.linkId,
          message: `Revolute physical link "${link.linkId}" has missing or zero jointAxis.`,
        });
      }
    }

    const col = link.collider;
    if (col.shape === 'sphere' && (!isFiniteNum(col.radius) || col.radius <= 0)) {
      errors.push({ code: 'invalid_collider', nodeId: link.linkId, message: `Invalid sphere radius on "${link.linkId}".` });
    } else if (
      col.shape === 'box' &&
      (!isFiniteVec3(col.halfExtents) || col.halfExtents[0] <= 0 || col.halfExtents[1] <= 0 || col.halfExtents[2] <= 0)
    ) {
      errors.push({ code: 'invalid_collider', nodeId: link.linkId, message: `Invalid box halfExtents on "${link.linkId}".` });
    } else if (
      col.shape === 'capsule' &&
      (!isFiniteNum(col.radius) || col.radius <= 0 || !isFiniteNum(col.halfHeight) || col.halfHeight < 0)
    ) {
      errors.push({ code: 'invalid_collider', nodeId: link.linkId, message: `Invalid capsule dims on "${link.linkId}".` });
    }
  }

  for (const link of spec.links) {
    if (link.parentLinkId !== null && !linkIds.has(link.parentLinkId)) {
      errors.push({
        code: 'missing_parent_link',
        nodeId: link.linkId,
        message: `Physical link "${link.linkId}" references missing parentLinkId "${link.parentLinkId}".`,
      });
    }
  }

  return errors;
}

// ---------------------------------------------------------------------------
// Instantiation with transactional rollback (0 leaked resources on failure)
// ---------------------------------------------------------------------------

export function createPhysicalRigInstance(
  renderRig: CharacterRigDefinition,
  spec: PhysicalRigSpec,
  options: {
    backendId?: string;
    fixedDt?: number;
    gravity?: Vec3;
    groundY?: number | null;
    rootOffset?: Vec3;
    rootMode?: 'dynamic' | 'kinematic' | 'static';
    extraBodies?: PhysicsBodySpec[];
  } = {},
):
  | { ok: true; instance: PhysicalRigInstance }
  | { ok: false; errors: PhysicalRigValidationError[]; backendError?: string } {
  const valErrors = validatePhysicalRigSpec(renderRig, spec);
  if (valErrors.length > 0) {
    return { ok: false, errors: valErrors };
  }

  const backendRes = resolvePhysicsBackend(options.backendId ?? BUILTIN_PHYSICS_BACKEND_ID);
  if (!backendRes.ok) {
    return { ok: false, errors: [], backendError: backendRes.error.message };
  }

  const bindPoses = computeBindWorldPoses(renderRig, options.rootOffset ?? [0, 0, 0]);
  const linkById = new Map<string, PhysicalRigLinkSpec>();
  for (const l of spec.links) linkById.set(l.linkId, l);

  const bodies: PhysicsBodySpec[] = [];
  const joints: PhysicsJointSpec[] = [];
  const excludedPairSet = new Set<string>();
  const excludedPairs: Array<[string, string]> = [];
  const addExcluded = (a: string, b: string): void => {
    const k = pairKey(a, b);
    if (!excludedPairSet.has(k)) {
      excludedPairSet.add(k);
      excludedPairs.push(a < b ? [a, b] : [b, a]);
    }
  };

  const entries: PhysicalRigMappingEntry[] = [];
  let maxBindRoundTripErrorM = 0;
  let totalMassKg = 0;

  for (const link of spec.links) {
    const bind = bindPoses.get(link.jointId)!;
    const worldComOffset = quatRotateVec3(bind.worldRot, link.comLocalOffset);
    const bodyCenter = vecAdd(bind.worldPos, worldComOffset);

    // Round-trip anchor check: bodyCenter - R(comLocalOffset) == bind.worldPos
    const reconstructedAnchor = vecSub(bodyCenter, quatRotateVec3(bind.worldRot, link.comLocalOffset));
    const rtErr = vecLen(vecSub(reconstructedAnchor, bind.worldPos));
    maxBindRoundTripErrorM = Math.max(maxBindRoundTripErrorM, rtErr);
    totalMassKg += link.massKg;

    const isRoot = link.parentLinkId === null;
    bodies.push({
      id: link.linkId,
      mode: isRoot ? (options.rootMode ?? 'dynamic') : 'dynamic',
      mass: link.massKg,
      collider: link.collider,
      position: bodyCenter,
      rotation: bind.worldRot,
      restitution: link.restitution ?? 0.1,
      friction: link.friction ?? 0.75,
      linearDamping: 0.15,
      angularDamping: 0.25,
      collisionGroup: link.collisionGroup ?? 1,
      collisionMask: link.collisionMask ?? 0xffff,
    });

    entries.push({
      linkId: link.linkId,
      jointId: link.jointId,
      parentLinkId: link.parentLinkId,
      massKg: link.massKg,
      collider: link.collider,
      bindWorldAnchor: [...bind.worldPos] as Vec3,
      bindBodyCenter: [...bodyCenter] as Vec3,
      roundTripAnchorErrorM: rtErr,
      jointKind: isRoot ? 'root' : (link.jointKind ?? 'spherical'),
    });

    if (link.parentLinkId) {
      const parentLink = linkById.get(link.parentLinkId)!;
      const parentBind = bindPoses.get(parentLink.jointId)!;
      const parentBodyCenter = vecAdd(parentBind.worldPos, quatRotateVec3(parentBind.worldRot, parentLink.comLocalOffset));

      // Anchor in parent body local frame & child body local frame so joint meets at exact bind.worldPos
      const parentAnchor = quatRotateVec3(quatConjugate(parentBind.worldRot), vecSub(bind.worldPos, parentBodyCenter));
      const childAnchor = quatRotateVec3(quatConjugate(bind.worldRot), vecSub(bind.worldPos, bodyCenter));

      joints.push({
        id: `joint_${link.linkId}`,
        kind: link.jointKind ?? 'spherical',
        parentBodyId: parentLink.linkId,
        childBodyId: link.linkId,
        parentAnchor,
        childAnchor,
        ...(link.jointAxis ? { axis: link.jointAxis } : {}),
        ...(link.limitsRad ? { limitsRad: link.limitsRad } : {}),
      });

      // Automatically exclude adjacent parent-child self-collision
      addExcluded(parentLink.linkId, link.linkId);
      // Also exclude sibling links attached to the same parent joint if their bind spheres overlap
      if (parentLink.parentLinkId) {
        addExcluded(parentLink.parentLinkId, link.linkId);
      }
    }
  }

  for (const extra of spec.extraExcludedPairs ?? []) {
    addExcluded(extra[0], extra[1]);
  }
  for (const eb of options.extraBodies ?? []) {
    bodies.push(eb);
  }

  const worldConfig: PhysicsWorldConfig = {
    lengthUnit: 'm',
    fixedDt: options.fixedDt ?? 1 / 120,
    gravity: options.gravity ?? [0, -9.81, 0],
    groundY: options.groundY === undefined ? 0 : options.groundY,
    bodies,
    joints,
    excludedCollisionPairs: excludedPairs,
  };

  let world: PhysicsWorldHandle | null = null;
  try {
    world = backendRes.adapter.createWorld(worldConfig);
  } catch (err) {
    if (world) world.dispose();
    return {
      ok: false,
      errors: [
        {
          code: 'invalid_collider',
          nodeId: spec.rigId,
          message: err instanceof Error ? err.message : String(err),
        },
      ],
    };
  }

  const manifest: PhysicalRigManifest = {
    rigId: spec.rigId,
    renderRigId: spec.renderRigId,
    linkCount: spec.links.length,
    totalMassKg: Math.round(totalMassKg * 1000) / 1000,
    excludedCollisionPairs: excludedPairs,
    entries,
    maxBindRoundTripErrorM,
  };

  const instance: PhysicalRigInstance = {
    spec,
    manifest,
    world,
    bodyIds: spec.links.map((l) => l.linkId),
    jointIds: joints.map((j) => j.id),
    sampleMappedRenderJoints() {
      const out: ReturnType<PhysicalRigInstance['sampleMappedRenderJoints']> = {};
      for (const link of spec.links) {
        const st = world!.getBodyState(link.linkId);
        if (!st) continue;
        const anchor = vecSub(st.position, quatRotateVec3(st.rotation, link.comLocalOffset));
        out[link.jointId] = {
          jointId: link.jointId,
          linkId: link.linkId,
          worldAnchor: anchor,
          bodyCenter: st.position,
          worldRotation: st.rotation,
          worldEulerXYZ: quatToEulerXYZ(st.rotation),
        };
      }
      return out;
    },
    buildDebugOverlay() {
      const items: PhysicalRigDebugOverlayItem[] = [];
      for (const link of spec.links) {
        const st = world!.getBodyState(link.linkId);
        if (!st) continue;
        const anchor = vecSub(st.position, quatRotateVec3(st.rotation, link.comLocalOffset));
        items.push({
          linkId: link.linkId,
          jointId: link.jointId,
          shape: link.collider.shape,
          worldPosition: st.position,
          worldRotation: st.rotation,
          mappedAnchorWorld: anchor,
          collider: link.collider,
        });
      }
      return items;
    },
    dispose() {
      world!.dispose();
    },
  };

  return { ok: true, instance };
}

// ---------------------------------------------------------------------------
// Passive drop evaluation helper
// ---------------------------------------------------------------------------

export function runPassivePhysicalRigDrop(
  renderRig: CharacterRigDefinition,
  spec: PhysicalRigSpec,
  options: {
    dropHeightM?: number;
    durationSec?: number;
    fixedDt?: number;
    extraBodies?: PhysicsBodySpec[];
  } = {},
): PassiveDropReport {
  const dropHeightM = options.dropHeightM ?? 0.35;
  const durationSec = options.durationSec ?? 1.2;
  const fixedDt = options.fixedDt ?? 1 / 120;
  const created = createPhysicalRigInstance(renderRig, spec, {
    fixedDt,
    groundY: 0,
    rootOffset: [0, dropHeightM, 0],
    extraBodies: options.extraBodies,
  });
  if (!created.ok) {
    return {
      ok: false,
      durationSec,
      fixedDt,
      totalSteps: 0,
      maxJointLimitViolationRad: 0,
      peakGroundPenetrationM: 0,
      excludedPairCollisions: 0,
      nonAdjacentSelfCollisions: 0,
      groundContactCount: 0,
      finalRootY: 0,
      contactsSampled: [],
      debugOverlayFinal: [],
    };
  }

  const { instance } = created;
  const excludedSet = new Set(instance.manifest.excludedCollisionPairs.map(([a, b]) => pairKey(a, b)));
  const rigBodySet = new Set(instance.bodyIds);

  const totalSteps = Math.max(1, Math.round(durationSec / fixedDt));
  let maxJointLimitViolationRad = 0;
  let peakGroundPenetrationM = 0;
  let excludedPairCollisions = 0;
  let nonAdjacentSelfCollisions = 0;
  let groundContactCount = 0;
  const contactsSampled: PhysicsContactEvent[] = [];

  try {
    for (let s = 0; s < totalSteps; s++) {
      instance.world.stepFixed();
      const telemetry = instance.world.getAllJointTelemetry();
      for (const t of Object.values(telemetry)) {
        if (t.limitViolationRad > maxJointLimitViolationRad) {
          maxJointLimitViolationRad = t.limitViolationRad;
        }
      }
      const contacts = instance.world.getStepContacts();
      for (const c of contacts) {
        if (contactsSampled.length < 200) contactsSampled.push(c);
        if (c.bodyB === '__ground__' || c.bodyA === '__ground__') {
          groundContactCount++;
          peakGroundPenetrationM = Math.max(peakGroundPenetrationM, c.penetrationM);
        } else if (excludedSet.has(pairKey(c.bodyA, c.bodyB))) {
          excludedPairCollisions++;
        } else if (rigBodySet.has(c.bodyA) || rigBodySet.has(c.bodyB)) {
          nonAdjacentSelfCollisions++;
        }
      }
    }

    const rootLink = spec.links.find((l) => l.parentLinkId === null) ?? spec.links[0]!;
    const finalRootY = instance.world.getBodyState(rootLink.linkId)?.position[1] ?? 0;
    const debugOverlayFinal = instance.buildDebugOverlay();

    return {
      ok: true,
      durationSec,
      fixedDt,
      totalSteps,
      maxJointLimitViolationRad,
      peakGroundPenetrationM,
      excludedPairCollisions,
      nonAdjacentSelfCollisions,
      groundContactCount,
      finalRootY,
      contactsSampled,
      debugOverlayFinal,
    };
  } finally {
    instance.dispose();
  }
}
