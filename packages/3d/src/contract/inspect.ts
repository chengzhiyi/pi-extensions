/**
 * Pure deterministic world-space inspector & spatial QA evaluator for `.pi3d` scenes.
 * Runs identically in Node.js (hosted runtime) and browser without requiring WebGL or Three.js.
 */
import { evaluateSceneAt } from './timeline.ts';
import type {
  NormalizeSceneDiagnostics,
  Scene3DDocument,
  Scene3DObject,
  Vec3,
} from './types.ts';

export interface WorldAABB {
  min: Vec3;
  max: Vec3;
  size: Vec3;
  center: Vec3;
  lowestY: number;
  approximate: boolean;
}

export interface InspectedWorldObject {
  id: string;
  name?: string;
  type: Scene3DObject['type'];
  parentId: string | null;
  visible: boolean;
  worldPosition: Vec3;
  aabb: WorldAABB;
}

export interface ContactPairInput {
  source: string;
  target: string;
}

export interface ContactPairResult {
  source: string;
  target: string;
  found: boolean;
  sourceLowestY?: number;
  targetTopY?: number;
  verticalGap?: number;
  aabbGap3D?: number;
  overlapping?: boolean;
  status: 'contact' | 'floating' | 'penetrating' | 'missing';
}

export interface SafeZoneNodeResult {
  id: string;
  found: boolean;
  behindCamera: boolean;
  inFrame16x9: boolean;
  clipped16x9: boolean;
  inSafeZone9x16: boolean;
  clipped9x16: boolean;
  screenBounds1920x1080: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  } | null;
}

export interface ReferencedWorkspaceAsset {
  path: string;
  kind: 'glb' | 'texture' | 'hdr' | 'audio';
  usedBy: string;
}

export interface TransparentDepthWriteHazard {
  id: string;
  name?: string;
  opacity: number;
  depthWrite: true;
  recommendation: string;
}

export interface InspectedFrameSnapshot {
  time: number;
  camera: {
    position: Vec3;
    target: Vec3;
    fov: number;
    roll?: number;
    activeCameraId?: string;
    focusDistance?: number;
    aperture?: number;
  };
  objects: Record<string, InspectedWorldObject>;
  contacts: ContactPairResult[];
  safeZone: {
    nodes: SafeZoneNodeResult[];
    outOfFrame16x9: string[];
    clippedIn9x16: string[];
  };
}

export interface WorldInspectionReport {
  truncatedObjects: number;
  truncatedLights: number;
  truncatedTracks: number;
  truncatedAmbientMotions: number;
  truncatedInteractions: number;
  warnings: string[];
  referencedAssets: ReferencedWorkspaceAsset[];
  missingAssets: ReferencedWorkspaceAsset[];
  transparentDepthWriteHazards: TransparentDepthWriteHazard[];
  frames: InspectedFrameSnapshot[];
}

export interface SceneDiffSummary {
  addedObjectIds: string[];
  removedObjectIds: string[];
  changedObjectIds: string[];
  cameraChanged: boolean;
  environmentChanged: boolean;
  renderChanged: boolean;
  lightCountDelta: number;
  objectCountDelta: number;
}

const SAFE_9X16_MIN_X = 656;
const SAFE_9X16_MAX_X = 1264;
const FRAME_WIDTH = 1920;
const FRAME_HEIGHT = 1080;

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function roundVec3(v: Vec3): Vec3 {
  return [round4(v[0]), round4(v[1]), round4(v[2])];
}

// Column-major 4x4 matrix matching Three.js Matrix4
type Mat4 = [
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
];

function mat4Identity(): Mat4 {
  return [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ];
}

function mat4Multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16).fill(0) as Mat4;
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[0 * 4 + row]! * b[col * 4 + 0]! +
        a[1 * 4 + row]! * b[col * 4 + 1]! +
        a[2 * 4 + row]! * b[col * 4 + 2]! +
        a[3 * 4 + row]! * b[col * 4 + 3]!;
    }
  }
  return out;
}

/** Compose T * Rx(rx) * Ry(ry) * Rz(rz) * S (exact match with Three.js Euler 'XYZ'). */
function mat4Compose(pos: Vec3, rot: Vec3, scale: Vec3): Mat4 {
  const cx = Math.cos(rot[0]);
  const sx = Math.sin(rot[0]);
  const cy = Math.cos(rot[1]);
  const sy = Math.sin(rot[1]);
  const cz = Math.cos(rot[2]);
  const sz = Math.sin(rot[2]);

  const r00 = cy * cz;
  const r01 = -cy * sz;
  const r02 = sy;

  const r10 = sx * sy * cz + cx * sz;
  const r11 = -sx * sy * sz + cx * cz;
  const r12 = -sx * cy;

  const r20 = -cx * sy * cz + sx * sz;
  const r21 = cx * sy * sz + sx * cz;
  const r22 = cx * cy;

  const [scaleX, scaleY, scaleZ] = scale;
  const [px, py, pz] = pos;

  return [
    r00 * scaleX, r10 * scaleX, r20 * scaleX, 0,
    r01 * scaleY, r11 * scaleY, r21 * scaleY, 0,
    r02 * scaleZ, r12 * scaleZ, r22 * scaleZ, 0,
    px, py, pz, 1,
  ];
}

function transformPoint(m: Mat4, p: Vec3): Vec3 {
  const [x, y, z] = p;
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

function localAabbForObject(spec: Scene3DObject): { min: Vec3; max: Vec3; approximate: boolean } {
  const g = spec.geometry ?? {};
  switch (spec.type) {
    case 'box':
    case 'roundedBox': {
      const hx = (g.width ?? 1) * 0.5;
      const hy = (g.height ?? 1) * 0.5;
      const hz = (g.depth ?? 1) * 0.5;
      return { min: [-hx, -hy, -hz], max: [hx, hy, hz], approximate: false };
    }
    case 'sphere':
    case 'icosahedron': {
      const r = g.radius ?? 0.5;
      return { min: [-r, -r, -r], max: [r, r, r], approximate: false };
    }
    case 'cylinder': {
      const r = Math.max(g.radiusTop ?? g.radius ?? 0.5, g.radiusBottom ?? g.radius ?? 0.5);
      const hy = (g.height ?? 1) * 0.5;
      return { min: [-r, -hy, -r], max: [r, hy, r], approximate: false };
    }
    case 'cone': {
      const r = g.radius ?? 0.5;
      const hy = (g.height ?? 1) * 0.5;
      return { min: [-r, -hy, -r], max: [r, hy, r], approximate: false };
    }
    case 'torus': {
      const r = (g.radius ?? 0.5) + (g.tube ?? 0.16);
      const t = g.tube ?? 0.16;
      return { min: [-r, -r, -t], max: [r, r, t], approximate: false };
    }
    case 'torusKnot': {
      const r = (g.radius ?? 0.5) * 1.5 + (g.tube ?? 0.16);
      return { min: [-r, -r, -r], max: [r, r, r], approximate: true };
    }
    case 'plane':
    case 'photoPlate': {
      const hx = (g.width ?? 1) * 0.5;
      const hy = (g.height ?? 1) * 0.5;
      return { min: [-hx, -hy, 0], max: [hx, hy, 0], approximate: false };
    }
    case 'capsule': {
      const r = g.radius ?? 0.3;
      const hy = (g.length ?? 0.4) * 0.5 + r;
      return { min: [-r, -hy, -r], max: [r, hy, r], approximate: false };
    }
    case 'ring': {
      const r = g.outerRadius ?? 0.5;
      return { min: [-r, -r, 0], max: [r, r, 0], approximate: false };
    }
    case 'extrude': {
      const pts = g.points && g.points.length >= 3 ? g.points : [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]];
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const p of pts) {
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[1] > maxY) maxY = p[1];
      }
      const bevel = g.bevelSize ?? 0;
      const bevelT = g.bevelThickness ?? bevel;
      const hz = (g.depth ?? 0.5) * 0.5 + bevelT;
      return { min: [minX - bevel, minY - bevel, -hz], max: [maxX + bevel, maxY + bevel, hz], approximate: Boolean(g.smoothCurve) };
    }
    case 'lathe': {
      const pts = g.points && g.points.length >= 2 ? g.points : [[0.01, -0.5], [0.5, 0], [0.01, 0.5]];
      let maxR = 0;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const p of pts) {
        maxR = Math.max(maxR, Math.abs(p[0]));
        if (p[1] < minY) minY = p[1];
        if (p[1] > maxY) maxY = p[1];
      }
      return { min: [-maxR, minY, -maxR], max: [maxR, maxY, maxR], approximate: false };
    }
    case 'tube': {
      const path = g.path && g.path.length >= 2 ? g.path : [[-0.5, 0, 0], [0, 0.25, 0], [0.5, 0, 0]];
      const r = g.radius ?? 0.03;
      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      for (const p of path) {
        if (p[0] < minX) minX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[2] < minZ) minZ = p[2];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] > maxY) maxY = p[1];
        if (p[2] > maxZ) maxZ = p[2];
      }
      return {
        min: [minX - r, minY - r, minZ - r],
        max: [maxX + r, maxY + r, maxZ + r],
        approximate: true,
      };
    }
    case 'badge': {
      const hx = (g.width ?? 3.2) * 0.5;
      const hy = (g.height ?? 1.6) * 0.5;
      const hz = (g.depth ?? 0.08) * 0.5;
      return { min: [-hx, -hy, -hz], max: [hx, hy, hz], approximate: false };
    }
    case 'glb':
      return { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5], approximate: true };
    case 'group':
    default:
      return { min: [0, 0, 0], max: [0, 0, 0], approximate: false };
  }
}

function makeWorldAabb(min: Vec3, max: Vec3, approximate: boolean): WorldAABB {
  const size: Vec3 = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const center: Vec3 = [(min[0] + max[0]) * 0.5, (min[1] + max[1]) * 0.5, (min[2] + max[2]) * 0.5];
  return {
    min: roundVec3(min),
    max: roundVec3(max),
    size: roundVec3(size),
    center: roundVec3(center),
    lowestY: round4(min[1]),
    approximate,
  };
}

function transformAabb(m: Mat4, localMin: Vec3, localMax: Vec3, approximate: boolean): WorldAABB {
  const xs = [localMin[0], localMax[0]];
  const ys = [localMin[1], localMax[1]];
  const zs = [localMin[2], localMax[2]];
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        const w = transformPoint(m, [x, y, z]);
        if (w[0] < min[0]) min[0] = w[0];
        if (w[1] < min[1]) min[1] = w[1];
        if (w[2] < min[2]) min[2] = w[2];
        if (w[0] > max[0]) max[0] = w[0];
        if (w[1] > max[1]) max[1] = w[1];
        if (w[2] > max[2]) max[2] = w[2];
      }
    }
  }
  return makeWorldAabb(min, max, approximate);
}

function computeAabbGap3D(a: WorldAABB, b: WorldAABB): number {
  const dx = Math.max(0, a.min[0] - b.max[0], b.min[0] - a.max[0]);
  const dy = Math.max(0, a.min[1] - b.max[1], b.min[1] - a.max[1]);
  const dz = Math.max(0, a.min[2] - b.max[2], b.min[2] - a.max[2]);
  return Math.hypot(dx, dy, dz);
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function normalize3(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-8) return [0, 0, 1];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function projectWorldAabb(
  aabb: WorldAABB,
  camPos: Vec3,
  camTarget: Vec3,
  fovDeg: number,
  id: string,
): SafeZoneNodeResult {
  const zAxis = normalize3([camPos[0] - camTarget[0], camPos[1] - camTarget[1], camPos[2] - camTarget[2]]);
  let up: Vec3 = [0, 1, 0];
  if (Math.abs(dot3(zAxis, up)) > 0.999) up = [0, 0, -1];
  const xAxis = normalize3(cross3(up, zAxis));
  const yAxis = cross3(zAxis, xAxis);

  const aspect = FRAME_WIDTH / FRAME_HEIGHT;
  const f = 1 / Math.tan((fovDeg * Math.PI) / 360);

  const xs = [aabb.min[0], aabb.max[0]];
  const ys = [aabb.min[1], aabb.max[1]];
  const zs = [aabb.min[2], aabb.max[2]];

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let visibleCorners = 0;
  let behindCorners = 0;

  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        const dx: Vec3 = [x - camPos[0], y - camPos[1], z - camPos[2]];
        const vx = dot3(xAxis, dx);
        const vy = dot3(yAxis, dx);
        const vz = dot3(zAxis, dx);
        const depth = -vz;
        if (depth <= 0.12) {
          behindCorners += 1;
          continue;
        }
        visibleCorners += 1;
        const ndcX = (vx * f) / (aspect * depth);
        const ndcY = (vy * f) / depth;
        const px = (ndcX * 0.5 + 0.5) * FRAME_WIDTH;
        const py = (0.5 - ndcY * 0.5) * FRAME_HEIGHT;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
    }
  }

  if (visibleCorners === 0) {
    return {
      id,
      found: true,
      behindCamera: true,
      inFrame16x9: false,
      clipped16x9: true,
      inSafeZone9x16: false,
      clipped9x16: true,
      screenBounds1920x1080: null,
    };
  }

  const bounds = {
    minX: round4(minX),
    maxX: round4(maxX),
    minY: round4(minY),
    maxY: round4(maxY),
  };

  const fullyInside16x9 =
    behindCorners === 0 &&
    bounds.minX >= 0 &&
    bounds.maxX <= FRAME_WIDTH &&
    bounds.minY >= 0 &&
    bounds.maxY <= FRAME_HEIGHT;
  const intersects16x9 =
    bounds.maxX >= 0 &&
    bounds.minX <= FRAME_WIDTH &&
    bounds.maxY >= 0 &&
    bounds.minY <= FRAME_HEIGHT;
  const fullyInside9x16 =
    behindCorners === 0 &&
    bounds.minX >= SAFE_9X16_MIN_X &&
    bounds.maxX <= SAFE_9X16_MAX_X &&
    bounds.minY >= 0 &&
    bounds.maxY <= FRAME_HEIGHT;

  return {
    id,
    found: true,
    behindCamera: behindCorners === 8,
    inFrame16x9: intersects16x9,
    clipped16x9: !fullyInside16x9,
    inSafeZone9x16: fullyInside9x16,
    clipped9x16: !fullyInside9x16,
    screenBounds1920x1080: bounds,
  };
}

export function collectReferencedWorkspaceAssets(doc: Scene3DDocument): ReferencedWorkspaceAsset[] {
  const results: ReferencedWorkspaceAsset[] = [];
  const seen = new Set<string>();
  const add = (path: string | null | undefined, kind: 'glb' | 'texture' | 'hdr' | 'audio', usedBy: string) => {
    if (!path || path.startsWith('data:') || path.startsWith('local://')) return;
    const key = `${kind}:${path}:${usedBy}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ path, kind, usedBy });
  };

  if (doc.environment.hdrPath) {
    add(doc.environment.hdrPath, 'hdr', 'environment.hdrPath');
  }
  if (doc.timeline.audioRef?.path) {
    add(doc.timeline.audioRef.path, 'audio', 'timeline.audioRef');
  }

  for (const obj of doc.objects) {
    if (obj.type === 'glb' && obj.geometry?.assetPath) {
      add(obj.geometry.assetPath, 'glb', obj.id);
    }
    if (obj.type === 'photoPlate' && obj.geometry?.imageSrc) {
      add(obj.geometry.imageSrc, 'texture', `${obj.id}.geometry.imageSrc`);
    }
    const m = obj.material;
    if (m) {
      for (const slot of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap'] as const) {
        if (m[slot]) add(m[slot], 'texture', `${obj.id}.material.${slot}`);
      }
    }
  }
  return results;
}

export function scanTransparentDepthWriteHazards(doc: Scene3DDocument): TransparentDepthWriteHazard[] {
  const hazards: TransparentDepthWriteHazard[] = [];
  for (const obj of doc.objects) {
    const opacity = obj.material?.opacity ?? 1;
    const isTransparent = opacity < 1 || (obj.material?.transmission ?? 0) > 0;
    if (isTransparent && obj.material?.depthWrite === true) {
      hazards.push({
        id: obj.id,
        ...(obj.name ? { name: obj.name } : {}),
        opacity,
        depthWrite: true,
        recommendation: 'Remove `depthWrite: true` (or set `depthWrite: false`) on transparent materials to prevent depth-cutout artifacts.',
      });
    }
  }
  return hazards;
}

export function inspectWorldFrame(
  doc: Scene3DDocument,
  time: number,
  contactPairs: ContactPairInput[] = [],
  safeZoneNodes?: string[],
): InspectedFrameSnapshot {
  const evaluated = evaluateSceneAt(doc, time);
  const specById = new Map<string, Scene3DObject>();
  for (const o of doc.objects) specById.set(o.id, o);

  // Build world matrices with parent->child resolution and cycle protection
  const worldMatrices = new Map<string, Mat4>();
  const worldVisible = new Map<string, boolean>();
  const visiting = new Set<string>();

  const resolveWorldMatrix = (id: string): { matrix: Mat4; visible: boolean } => {
    const cached = worldMatrices.get(id);
    if (cached) return { matrix: cached, visible: worldVisible.get(id) ?? true };
    const spec = specById.get(id);
    if (!spec || visiting.has(id)) {
      return { matrix: mat4Identity(), visible: true };
    }
    visiting.add(id);
    const tr = evaluated.objects[id] ?? {
      position: spec.position,
      rotation: spec.rotation,
      scale: spec.scale,
      opacity: spec.material?.opacity ?? 1,
    };
    const localMat = mat4Compose(tr.position, tr.rotation, tr.scale);
    let worldMat = localMat;
    let vis = spec.visible !== false;
    if (spec.parentId && specById.has(spec.parentId) && spec.parentId !== id) {
      const parent = resolveWorldMatrix(spec.parentId);
      worldMat = mat4Multiply(parent.matrix, localMat);
      vis = vis && parent.visible;
    }
    visiting.delete(id);
    worldMatrices.set(id, worldMat);
    worldVisible.set(id, vis);
    return { matrix: worldMat, visible: vis };
  };

  for (const o of doc.objects) {
    resolveWorldMatrix(o.id);
  }

  // Build children adjacency for group AABB union
  const childrenMap = new Map<string, string[]>();
  for (const o of doc.objects) {
    if (o.parentId && specById.has(o.parentId) && o.parentId !== o.id) {
      const list = childrenMap.get(o.parentId) ?? [];
      list.push(o.id);
      childrenMap.set(o.parentId, list);
    }
  }

  const aabbById = new Map<string, WorldAABB>();
  const computingAabb = new Set<string>();

  const resolveAabb = (id: string): WorldAABB => {
    const cached = aabbById.get(id);
    if (cached) return cached;
    const spec = specById.get(id)!;
    const m = worldMatrices.get(id) ?? mat4Identity();
    if (spec.type !== 'group' || computingAabb.has(id)) {
      const local = localAabbForObject(spec);
      const box = transformAabb(m, local.min, local.max, local.approximate);
      aabbById.set(id, box);
      return box;
    }
    computingAabb.add(id);
    const kids = childrenMap.get(id) ?? [];
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];
    let hasChildBox = false;
    let approx = false;
    for (const kidId of kids) {
      if (worldVisible.get(kidId) === false) continue;
      const kb = resolveAabb(kidId);
      hasChildBox = true;
      approx = approx || kb.approximate;
      for (let k = 0; k < 3; k++) {
        if (kb.min[k]! < min[k]!) min[k] = kb.min[k]!;
        if (kb.max[k]! > max[k]!) max[k] = kb.max[k]!;
      }
    }
    computingAabb.delete(id);
    const box = hasChildBox
      ? makeWorldAabb(min, max, approx)
      : makeWorldAabb([m[12], m[13], m[14]], [m[12], m[13], m[14]], false);
    aabbById.set(id, box);
    return box;
  };

  const objects: Record<string, InspectedWorldObject> = {};
  for (const o of doc.objects) {
    const m = worldMatrices.get(o.id) ?? mat4Identity();
    const aabb = resolveAabb(o.id);
    objects[o.id] = {
      id: o.id,
      ...(o.name ? { name: o.name } : {}),
      type: o.type,
      parentId: o.parentId ?? null,
      visible: worldVisible.get(o.id) ?? true,
      worldPosition: roundVec3([m[12], m[13], m[14]]),
      aabb,
    };
  }

  // Evaluate pairwise contact gaps
  const contacts: ContactPairResult[] = [];
  for (const pair of contactPairs) {
    const src = objects[pair.source];
    if (!src) {
      contacts.push({ source: pair.source, target: pair.target, found: false, status: 'missing' });
      continue;
    }
    if (pair.target === '__floor__') {
      const floorY = doc.environment.floor.y;
      const verticalGap = round4(src.aabb.min[1] - floorY);
      const status =
        Math.abs(verticalGap) <= 0.02 ? 'contact' : verticalGap > 0.02 ? 'floating' : 'penetrating';
      contacts.push({
        source: pair.source,
        target: '__floor__',
        found: true,
        sourceLowestY: src.aabb.lowestY,
        targetTopY: round4(floorY),
        verticalGap,
        aabbGap3D: round4(Math.max(0, verticalGap)),
        overlapping: verticalGap <= 0,
        status,
      });
      continue;
    }
    const tgt = objects[pair.target];
    if (!tgt) {
      contacts.push({ source: pair.source, target: pair.target, found: false, status: 'missing' });
      continue;
    }
    const verticalGap = round4(src.aabb.min[1] - tgt.aabb.max[1]);
    const aabbGap3D = round4(computeAabbGap3D(src.aabb, tgt.aabb));
    const overlapping = aabbGap3D <= 1e-6;
    const horizOverlap =
      src.aabb.min[0] <= tgt.aabb.max[0] + 0.02 &&
      src.aabb.max[0] >= tgt.aabb.min[0] - 0.02 &&
      src.aabb.min[2] <= tgt.aabb.max[2] + 0.02 &&
      src.aabb.max[2] >= tgt.aabb.min[2] - 0.02;
    const status =
      Math.abs(verticalGap) <= 0.02 && horizOverlap
        ? 'contact'
        : overlapping && verticalGap < -0.02
          ? 'penetrating'
          : aabbGap3D <= 0.02
            ? 'contact'
            : 'floating';
    contacts.push({
      source: pair.source,
      target: pair.target,
      found: true,
      sourceLowestY: src.aabb.lowestY,
      targetTopY: round4(tgt.aabb.max[1]),
      verticalGap,
      aabbGap3D,
      overlapping,
      status,
    });
  }

  // Evaluate 16:9 and 9:16 safe-zone framing
  const targetNodeIds =
    Array.isArray(safeZoneNodes) && safeZoneNodes.length > 0
      ? safeZoneNodes
      : doc.objects
          .filter((o) => (worldVisible.get(o.id) ?? true) && o.type !== 'group')
          .slice(0, 40)
          .map((o) => o.id);

  const safeZoneResults: SafeZoneNodeResult[] = [];
  const outOfFrame16x9: string[] = [];
  const clippedIn9x16: string[] = [];

  for (const nodeId of targetNodeIds) {
    const obj = objects[nodeId];
    if (!obj) {
      safeZoneResults.push({
        id: nodeId,
        found: false,
        behindCamera: false,
        inFrame16x9: false,
        clipped16x9: true,
        inSafeZone9x16: false,
        clipped9x16: true,
        screenBounds1920x1080: null,
      });
      continue;
    }
    const res = projectWorldAabb(obj.aabb, evaluated.camera.position, evaluated.camera.target, evaluated.camera.fov, nodeId);
    safeZoneResults.push(res);
    if (!res.inFrame16x9 || res.clipped16x9) outOfFrame16x9.push(nodeId);
    if (res.clipped9x16) clippedIn9x16.push(nodeId);
  }

  return {
    time: round4(evaluated.time),
    camera: {
      position: roundVec3(evaluated.camera.position),
      target: roundVec3(evaluated.camera.target),
      fov: round4(evaluated.camera.fov),
      ...(evaluated.camera.roll ? { roll: round4(evaluated.camera.roll) } : {}),
      ...(evaluated.camera.activeCameraId && evaluated.camera.activeCameraId !== '__main__'
        ? { activeCameraId: evaluated.camera.activeCameraId }
        : {}),
      ...(evaluated.camera.focusDistance !== undefined ? { focusDistance: round4(evaluated.camera.focusDistance) } : {}),
      ...(evaluated.camera.aperture !== undefined ? { aperture: round4(evaluated.camera.aperture) } : {}),
    },
    objects,
    contacts,
    safeZone: {
      nodes: safeZoneResults,
      outOfFrame16x9,
      clippedIn9x16,
    },
  };
}

export function buildWorldInspectionReport(
  doc: Scene3DDocument,
  options: {
    times?: number[];
    contactPairs?: ContactPairInput[];
    safeZoneNodes?: string[];
    diagnostics?: Partial<NormalizeSceneDiagnostics>;
    warnings?: string[];
    missingAssets?: ReferencedWorkspaceAsset[];
  } = {},
): WorldInspectionReport {
  const times = Array.isArray(options.times) && options.times.length > 0
    ? options.times.slice(0, 16).filter((t) => typeof t === 'number' && Number.isFinite(t))
    : [0];
  const evalTimes = times.length > 0 ? times : [0];
  const referencedAssets = collectReferencedWorkspaceAssets(doc);
  const hazards = scanTransparentDepthWriteHazards(doc);
  const frames = evalTimes.map((t) =>
    inspectWorldFrame(doc, t, options.contactPairs ?? [], options.safeZoneNodes),
  );
  return {
    truncatedObjects: options.diagnostics?.truncatedObjects ?? 0,
    truncatedLights: options.diagnostics?.truncatedLights ?? 0,
    truncatedTracks: options.diagnostics?.truncatedTracks ?? 0,
    truncatedAmbientMotions: options.diagnostics?.truncatedAmbientMotions ?? 0,
    truncatedInteractions: options.diagnostics?.truncatedInteractions ?? 0,
    warnings: options.warnings ?? [],
    referencedAssets,
    missingAssets: options.missingAssets ?? [],
    transparentDepthWriteHazards: hazards,
    frames,
  };
}

export function diffSceneDocuments(current: Scene3DDocument, baseline: Scene3DDocument): SceneDiffSummary {
  const baseMap = new Map(baseline.objects.map((o) => [o.id, o]));
  const curMap = new Map(current.objects.map((o) => [o.id, o]));
  const addedObjectIds: string[] = [];
  const removedObjectIds: string[] = [];
  const changedObjectIds: string[] = [];

  for (const [id, obj] of curMap) {
    const prev = baseMap.get(id);
    if (!prev) addedObjectIds.push(id);
    else if (JSON.stringify(prev) !== JSON.stringify(obj)) changedObjectIds.push(id);
  }
  for (const id of baseMap.keys()) {
    if (!curMap.has(id)) removedObjectIds.push(id);
  }

  return {
    addedObjectIds,
    removedObjectIds,
    changedObjectIds,
    cameraChanged: JSON.stringify(current.camera) !== JSON.stringify(baseline.camera),
    environmentChanged: JSON.stringify(current.environment) !== JSON.stringify(baseline.environment),
    renderChanged: JSON.stringify(current.render ?? null) !== JSON.stringify(baseline.render ?? null),
    lightCountDelta: current.lights.length - baseline.lights.length,
    objectCountDelta: current.objects.length - baseline.objects.length,
  };
}
