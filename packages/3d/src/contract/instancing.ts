/**
 * Deterministic instancing, spatial partitioning, screen-space LOD, and asset manifest contracts
 * for `@chengzhiyi/pi-3d` (P1 / T10).
 *
 * Uses an exact 32-bit unsigned PRNG (`mulberry32`) mirrored 1:1 in `blender-bridge.py` so
 * Three.js WebGL2 previews and offline Blender Cycles/EEVEE renders share identical instance
 * transforms, partition culling, and LOD transitions for any given seed.
 */
import { dirnamePosix, resolveRelativeInsideWorkspace } from './paths.ts';
import type {
  Scene3DGeometryParams,
  Scene3DMaterial,
  Scene3DObjectType,
  Vec3,
} from './types.ts';

export type ScatterMode = 'grid' | 'poisson' | 'ring' | 'line';

export interface Scene3DLodTier {
  /** Minimum projected screen-height fraction `[0, 1]` required for this LOD tier (highest detail first). */
  minScreenFraction: number;
  /** Optional hysteresis half-band (default `0.015`) preventing rapid popping across the boundary. */
  hysteresis?: number;
  /** Optional primitive type override for this LOD tier. */
  type?: Scene3DObjectType;
  /** Optional simplified geometry params (e.g. lower `segments`, box/cylinder proxy) for this tier. */
  geometry?: Scene3DGeometryParams;
  /** Optional material override for this tier. */
  material?: Scene3DMaterial;
}

export interface Scene3DInstancePrototype {
  id: string;
  type: Scene3DObjectType;
  geometry?: Scene3DGeometryParams;
  material?: Scene3DMaterial;
  /** Relative selection weight when scattering multiple prototypes (default `1`). */
  weight?: number;
  /** Bounding sphere radius in local units used for screen-space LOD projection (default `0.75`). */
  boundingRadius?: number;
  /** Optional LOD tiers ordered from highest to lowest detail. */
  lods?: Scene3DLodTier[];
}

export interface Scene3DInstanceTransform {
  position: Vec3;
  rotation?: Vec3;
  scale?: Vec3;
  prototypeIndex?: number;
  seed?: number;
}

export interface Scene3DScatterSpec {
  mode: ScatterMode;
  count: number;
  seed: number;
  bounds?: { min: Vec3; max: Vec3 };
  grid?: { cols: number; rows: number; spacingX: number; spacingZ: number; origin?: Vec3 };
  ring?: { center: Vec3; innerRadius: number; outerRadius: number };
  line?: { start: Vec3; end: Vec3 };
  minSpacing?: number;
  jitterPosition?: Vec3;
  rotationRange?: { min: Vec3; max: Vec3 };
  scaleRange?: [number, number];
  alignY?: number;
}

export interface Scene3DInstanceGroup {
  id: string;
  name?: string;
  partitionId?: string;
  prototypes: Scene3DInstancePrototype[];
  scatter?: Scene3DScatterSpec;
  instances?: Scene3DInstanceTransform[];
  /** Default hysteresis half-band for LOD transitions (default `0.015`). */
  lodHysteresis?: number;
  visible?: boolean;
}

export interface Scene3DPartition {
  id: string;
  name?: string;
  bounds: { min: Vec3; max: Vec3 };
  /** Maximum camera distance (world units) from partition AABB before culling; omit for always active. */
  maxDistance?: number;
  enabled?: boolean;
}

export interface Scene3DAssetManifestEntry {
  assetPath: string;
  scale?: number;
  source?: string;
  license?: string;
  sha256?: string;
  notes?: string;
}

export interface ExpandedInstanceRecord {
  index: number;
  prototypeIndex: number;
  prototypeId: string;
  position: Vec3;
  rotation: Vec3;
  scale: Vec3;
  seed: number;
}

export interface PartitionVisibilityReport {
  activePartitionIds: string[];
  culledPartitionIds: string[];
  distances: Record<string, number>;
}

const VALID_OBJECT_TYPES = new Set<string>([
  'box', 'roundedBox', 'sphere', 'cylinder', 'cone', 'torus', 'torusKnot',
  'plane', 'capsule', 'ring', 'icosahedron', 'extrude', 'lathe', 'tube',
  'badge', 'photoPlate', 'displaySurface', 'macWindow', 'macFolder', 'mascot',
  'glb', 'group',
]);

const VALID_SCATTER_MODES = new Set<ScatterMode>(['grid', 'poisson', 'ring', 'line']);

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function clampNum(v: unknown, fallback: number, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, v));
}

function normVec3(v: unknown, fallback: Vec3): Vec3 {
  if (!Array.isArray(v) || v.length < 3) return [...fallback] as Vec3;
  return [
    typeof v[0] === 'number' && Number.isFinite(v[0]) ? v[0] : fallback[0],
    typeof v[1] === 'number' && Number.isFinite(v[1]) ? v[1] : fallback[1],
    typeof v[2] === 'number' && Number.isFinite(v[2]) ? v[2] : fallback[2],
  ];
}

function normId(raw: unknown, fallback: string): string {
  const s = typeof raw === 'string' ? raw.trim().replace(/[^a-zA-Z0-9._-]+/g, '-') : '';
  return s ? s.slice(0, 64) : fallback;
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/**
 * Exact 32-bit unsigned Mulberry32 PRNG.
 * Mirrored identically in `blender-bridge.py` (`Mulberry32`) so TS and Python produce identical tables.
 */
export function createMulberry32(seed: number): () => number {
  let a = (Math.trunc(seed) >>> 0);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), (1 | a) >>> 0) >>> 0;
    t = (t + Math.imul(t ^ (t >>> 7), (61 | t) >>> 0)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function normalizeLodTier(raw: unknown): Scene3DLodTier | null {
  if (!isRec(raw)) return null;
  const minScreenFraction = clampNum(raw.minScreenFraction, 0, 0, 1);
  const hysteresis =
    typeof raw.hysteresis === 'number' && Number.isFinite(raw.hysteresis)
      ? clampNum(raw.hysteresis, 0.015, 0, 0.25)
      : undefined;
  const type =
    typeof raw.type === 'string' && VALID_OBJECT_TYPES.has(raw.type)
      ? (raw.type as Scene3DObjectType)
      : undefined;
  return {
    minScreenFraction,
    ...(hysteresis !== undefined ? { hysteresis } : {}),
    ...(type ? { type } : {}),
    ...(isRec(raw.geometry) ? { geometry: raw.geometry as Scene3DGeometryParams } : {}),
    ...(isRec(raw.material) ? { material: raw.material as Scene3DMaterial } : {}),
  };
}

export function normalizeInstancePrototype(raw: unknown, index: number): Scene3DInstancePrototype | null {
  if (!isRec(raw)) return null;
  const type =
    typeof raw.type === 'string' && VALID_OBJECT_TYPES.has(raw.type)
      ? (raw.type as Scene3DObjectType)
      : 'box';
  const lods = Array.isArray(raw.lods)
    ? raw.lods
        .map((tier) => normalizeLodTier(tier))
        .filter((t): t is Scene3DLodTier => t !== null)
        .sort((a, b) => b.minScreenFraction - a.minScreenFraction)
    : undefined;
  return {
    id: normId(raw.id, `proto-${index + 1}`),
    type,
    ...(isRec(raw.geometry) ? { geometry: raw.geometry as Scene3DGeometryParams } : {}),
    ...(isRec(raw.material) ? { material: raw.material as Scene3DMaterial } : {}),
    weight: clampNum(raw.weight, 1, 0.01, 1000),
    boundingRadius: clampNum(raw.boundingRadius, 0.75, 0.01, 500),
    ...(lods && lods.length > 0 ? { lods } : {}),
  };
}

export function normalizeScatterSpec(raw: unknown): Scene3DScatterSpec | undefined {
  if (!isRec(raw)) return undefined;
  const mode = typeof raw.mode === 'string' && VALID_SCATTER_MODES.has(raw.mode as ScatterMode)
    ? (raw.mode as ScatterMode)
    : 'grid';
  const count = Math.round(clampNum(raw.count, 16, 1, 50_000));
  const seed = Math.trunc(clampNum(raw.seed, 42, -2_147_483_648, 2_147_483_647));
  const out: Scene3DScatterSpec = { mode, count, seed };
  if (isRec(raw.bounds)) {
    out.bounds = {
      min: normVec3(raw.bounds.min, [-10, 0, -10]),
      max: normVec3(raw.bounds.max, [10, 0, 10]),
    };
  }
  if (isRec(raw.grid)) {
    out.grid = {
      cols: Math.round(clampNum(raw.grid.cols, Math.ceil(Math.sqrt(count)), 1, 1000)),
      rows: Math.round(clampNum(raw.grid.rows, Math.ceil(count / Math.max(1, Math.ceil(Math.sqrt(count)))), 1, 1000)),
      spacingX: clampNum(raw.grid.spacingX, 1.5, 0.01, 500),
      spacingZ: clampNum(raw.grid.spacingZ, 1.5, 0.01, 500),
      ...(raw.grid.origin !== undefined ? { origin: normVec3(raw.grid.origin, [0, 0, 0]) } : {}),
    };
  }
  if (isRec(raw.ring)) {
    const inner = clampNum(raw.ring.innerRadius, 2, 0, 10_000);
    const outer = clampNum(raw.ring.outerRadius, Math.max(inner + 1, 8), inner, 10_000);
    out.ring = {
      center: normVec3(raw.ring.center, [0, 0, 0]),
      innerRadius: inner,
      outerRadius: outer,
    };
  }
  if (isRec(raw.line)) {
    out.line = {
      start: normVec3(raw.line.start, [-5, 0, 0]),
      end: normVec3(raw.line.end, [5, 0, 0]),
    };
  }
  if (typeof raw.minSpacing === 'number' && Number.isFinite(raw.minSpacing) && raw.minSpacing > 0) {
    out.minSpacing = clampNum(raw.minSpacing, 0.2, 0.01, 500);
  }
  if (raw.jitterPosition !== undefined) {
    out.jitterPosition = normVec3(raw.jitterPosition, [0, 0, 0]);
  }
  if (isRec(raw.rotationRange)) {
    out.rotationRange = {
      min: normVec3(raw.rotationRange.min, [0, 0, 0]),
      max: normVec3(raw.rotationRange.max, [0, Math.PI * 2, 0]),
    };
  }
  if (Array.isArray(raw.scaleRange) && raw.scaleRange.length >= 2) {
    const lo = clampNum(raw.scaleRange[0], 0.85, 0.01, 100);
    const hi = clampNum(raw.scaleRange[1], Math.max(lo, 1.15), lo, 100);
    out.scaleRange = [lo, hi];
  }
  if (typeof raw.alignY === 'number' && Number.isFinite(raw.alignY)) {
    out.alignY = raw.alignY;
  }
  return out;
}

export function normalizeInstanceGroup(raw: unknown, index: number): Scene3DInstanceGroup | null {
  if (!isRec(raw)) return null;
  const rawProtos = Array.isArray(raw.prototypes) ? raw.prototypes : [];
  const prototypes = rawProtos
    .slice(0, 64)
    .map((p, i) => normalizeInstancePrototype(p, i))
    .filter((p): p is Scene3DInstancePrototype => p !== null);
  if (prototypes.length === 0) return null;

  const scatter = normalizeScatterSpec(raw.scatter);
  const instances: Scene3DInstanceTransform[] = [];
  if (Array.isArray(raw.instances)) {
    for (const item of raw.instances.slice(0, 50_000)) {
      if (!isRec(item)) continue;
      instances.push({
        position: normVec3(item.position, [0, 0, 0]),
        ...(item.rotation !== undefined ? { rotation: normVec3(item.rotation, [0, 0, 0]) } : {}),
        ...(item.scale !== undefined ? { scale: normVec3(item.scale, [1, 1, 1]) } : {}),
        ...(typeof item.prototypeIndex === 'number' && Number.isInteger(item.prototypeIndex)
          ? { prototypeIndex: Math.max(0, Math.min(prototypes.length - 1, item.prototypeIndex)) }
          : {}),
        ...(typeof item.seed === 'number' && Number.isFinite(item.seed) ? { seed: Math.trunc(item.seed) } : {}),
      });
    }
  }
  if (!scatter && instances.length === 0) return null;

  return {
    id: normId(raw.id, `inst-group-${index + 1}`),
    ...(typeof raw.name === 'string' && raw.name.trim() ? { name: raw.name.trim().slice(0, 80) } : {}),
    ...(typeof raw.partitionId === 'string' && raw.partitionId.trim() ? { partitionId: normId(raw.partitionId, '') } : {}),
    prototypes,
    ...(scatter ? { scatter } : {}),
    ...(instances.length > 0 ? { instances } : {}),
    lodHysteresis: clampNum(raw.lodHysteresis, 0.015, 0, 0.25),
    visible: raw.visible !== false,
  };
}

export function normalizePartition(raw: unknown, index: number): Scene3DPartition | null {
  if (!isRec(raw) || !isRec(raw.bounds)) return null;
  const rawMin = normVec3(raw.bounds.min, [-10, -5, -10]);
  const rawMax = normVec3(raw.bounds.max, [10, 15, 10]);
  const min: Vec3 = [
    Math.min(rawMin[0], rawMax[0]),
    Math.min(rawMin[1], rawMax[1]),
    Math.min(rawMin[2], rawMax[2]),
  ];
  const max: Vec3 = [
    Math.max(rawMin[0], rawMax[0]),
    Math.max(rawMin[1], rawMax[1]),
    Math.max(rawMin[2], rawMax[2]),
  ];
  return {
    id: normId(raw.id, `partition-${index + 1}`),
    ...(typeof raw.name === 'string' && raw.name.trim() ? { name: raw.name.trim().slice(0, 80) } : {}),
    bounds: { min, max },
    ...(typeof raw.maxDistance === 'number' && Number.isFinite(raw.maxDistance) && raw.maxDistance >= 0
      ? { maxDistance: raw.maxDistance }
      : {}),
    enabled: raw.enabled !== false,
  };
}

export function normalizeAssetManifestEntry(raw: unknown, basePath?: string | null): Scene3DAssetManifestEntry | null {
  if (!isRec(raw) || typeof raw.assetPath !== 'string') return null;
  const assetPath = raw.assetPath.trim();
  if (!assetPath || !resolveRelativeInsideWorkspace(assetPath, dirnamePosix(basePath))) return null;
  const sha256 =
    typeof raw.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(raw.sha256.trim())
      ? raw.sha256.trim().toLowerCase()
      : undefined;
  return {
    assetPath,
    ...(typeof raw.scale === 'number' && Number.isFinite(raw.scale) && raw.scale > 0 ? { scale: raw.scale } : {}),
    ...(typeof raw.source === 'string' && raw.source.trim() ? { source: raw.source.trim().slice(0, 200) } : {}),
    ...(typeof raw.license === 'string' && raw.license.trim() ? { license: raw.license.trim().slice(0, 120) } : {}),
    ...(sha256 ? { sha256 } : {}),
    ...(typeof raw.notes === 'string' && raw.notes.trim() ? { notes: raw.notes.trim().slice(0, 300) } : {}),
  };
}

function pickWeightedPrototypeIndex(prototypes: readonly Scene3DInstancePrototype[], u: number): number {
  if (prototypes.length <= 1) return 0;
  let total = 0;
  for (const p of prototypes) total += Math.max(0.01, p.weight ?? 1);
  let acc = 0;
  const target = u * total;
  for (let i = 0; i < prototypes.length; i++) {
    acc += Math.max(0.01, prototypes[i]!.weight ?? 1);
    if (target <= acc) return i;
  }
  return prototypes.length - 1;
}

/**
 * Deterministically expands an `Scene3DInstanceGroup` into explicit world transforms.
 * Produces identical output in TypeScript and Python (`blender-bridge.py`) for identical seeds.
 */
export function expandInstanceGroup(group: Scene3DInstanceGroup): ExpandedInstanceRecord[] {
  const out: ExpandedInstanceRecord[] = [];
  const protos = group.prototypes;
  if (protos.length === 0) return out;

  if (group.scatter) {
    const sc = group.scatter;
    const rng = createMulberry32(sc.seed);
    const rotMin = sc.rotationRange?.min ?? [0, 0, 0];
    const rotMax = sc.rotationRange?.max ?? [0, 0, 0];
    const scaleLo = sc.scaleRange ? sc.scaleRange[0] : 1;
    const scaleHi = sc.scaleRange ? sc.scaleRange[1] : 1;
    const jitter = sc.jitterPosition ?? [0, 0, 0];

    const acceptedXZ: Array<[number, number]> = [];
    const minSpacingSq = sc.minSpacing ? sc.minSpacing * sc.minSpacing : 0;

    for (let i = 0; i < sc.count; i++) {
      let x = 0;
      let y = sc.alignY ?? 0;
      let z = 0;

      if (sc.mode === 'grid') {
        const cols = Math.max(1, sc.grid?.cols ?? Math.ceil(Math.sqrt(sc.count)));
        const rows = Math.max(1, sc.grid?.rows ?? Math.ceil(sc.count / cols));
        const sx = sc.grid?.spacingX ?? 1.5;
        const sz = sc.grid?.spacingZ ?? 1.5;
        const origin = sc.grid?.origin ?? [
          -((cols - 1) * sx) * 0.5,
          sc.alignY ?? 0,
          -((rows - 1) * sz) * 0.5,
        ];
        const col = i % cols;
        const row = Math.floor(i / cols);
        x = origin[0] + col * sx + (rng() * 2 - 1) * jitter[0];
        y = (sc.alignY ?? origin[1]) + (rng() * 2 - 1) * jitter[1];
        z = origin[2] + row * sz + (rng() * 2 - 1) * jitter[2];
      } else if (sc.mode === 'ring') {
        const center = sc.ring?.center ?? [0, 0, 0];
        const rIn = sc.ring?.innerRadius ?? 2;
        const rOut = sc.ring?.outerRadius ?? 8;
        const angle = rng() * Math.PI * 2;
        const radius = Math.sqrt(rIn * rIn + rng() * (rOut * rOut - rIn * rIn));
        x = center[0] + Math.cos(angle) * radius + (rng() * 2 - 1) * jitter[0];
        y = (sc.alignY ?? center[1]) + (rng() * 2 - 1) * jitter[1];
        z = center[2] + Math.sin(angle) * radius + (rng() * 2 - 1) * jitter[2];
      } else if (sc.mode === 'line') {
        const start = sc.line?.start ?? [-5, 0, 0];
        const end = sc.line?.end ?? [5, 0, 0];
        const t = sc.count > 1 ? i / (sc.count - 1) : 0.5;
        x = start[0] + (end[0] - start[0]) * t + (rng() * 2 - 1) * jitter[0];
        y = (sc.alignY ?? (start[1] + (end[1] - start[1]) * t)) + (rng() * 2 - 1) * jitter[1];
        z = start[2] + (end[2] - start[2]) * t + (rng() * 2 - 1) * jitter[2];
      } else {
        // poisson / bounded scatter with deterministic dart-throwing fallback
        const bMin = sc.bounds?.min ?? [-10, 0, -10];
        const bMax = sc.bounds?.max ?? [10, 0, 10];
        let placed = false;
        const maxAttempts = minSpacingSq > 0 ? 16 : 1;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          const cx = bMin[0] + rng() * (bMax[0] - bMin[0]);
          const cy = sc.alignY !== undefined ? sc.alignY : bMin[1] + rng() * (bMax[1] - bMin[1]);
          const cz = bMin[2] + rng() * (bMax[2] - bMin[2]);
          if (minSpacingSq <= 0) {
            x = cx;
            y = cy;
            z = cz;
            placed = true;
            break;
          }
          let tooClose = false;
          for (let k = 0; k < acceptedXZ.length; k++) {
            const dx = cx - acceptedXZ[k]![0];
            const dz = cz - acceptedXZ[k]![1];
            if (dx * dx + dz * dz < minSpacingSq) {
              tooClose = true;
              break;
            }
          }
          if (!tooClose || attempt === maxAttempts - 1) {
            x = cx;
            y = cy;
            z = cz;
            placed = true;
            break;
          }
        }
        if (placed && minSpacingSq > 0) acceptedXZ.push([x, z]);
      }

      const rx = rotMin[0] + rng() * (rotMax[0] - rotMin[0]);
      const ry = rotMin[1] + rng() * (rotMax[1] - rotMin[1]);
      const rz = rotMin[2] + rng() * (rotMax[2] - rotMin[2]);
      const s = scaleLo + rng() * (scaleHi - scaleLo);
      const protoIdx = pickWeightedPrototypeIndex(protos, rng());
      const instSeed = Math.floor(rng() * 0x7fffffff);

      out.push({
        index: out.length,
        prototypeIndex: protoIdx,
        prototypeId: protos[protoIdx]!.id,
        position: [round6(x), round6(y), round6(z)],
        rotation: [round6(rx), round6(ry), round6(rz)],
        scale: [round6(s), round6(s), round6(s)],
        seed: instSeed,
      });
    }
  }

  if (group.instances && group.instances.length > 0) {
    for (const item of group.instances) {
      const protoIdx = Math.max(0, Math.min(protos.length - 1, item.prototypeIndex ?? 0));
      const rot = item.rotation ?? [0, 0, 0];
      const scl = item.scale ?? [1, 1, 1];
      out.push({
        index: out.length,
        prototypeIndex: protoIdx,
        prototypeId: protos[protoIdx]!.id,
        position: [round6(item.position[0]), round6(item.position[1]), round6(item.position[2])],
        rotation: [round6(rot[0]), round6(rot[1]), round6(rot[2])],
        scale: [round6(scl[0]), round6(scl[1]), round6(scl[2])],
        seed: item.seed ?? out.length,
      });
    }
  }

  return out;
}

/**
 * Euclidean distance from a point to an axis-aligned bounding box (0 when inside).
 */
export function pointToAabbDistance(point: Vec3, min: Vec3, max: Vec3): number {
  const dx = Math.max(min[0] - point[0], 0, point[0] - max[0]);
  const dy = Math.max(min[1] - point[1], 0, point[1] - max[1]);
  const dz = Math.max(min[2] - point[2], 0, point[2] - max[2]);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/**
 * Determines which spatial partitions are active vs culled for a camera position.
 */
export function evaluatePartitionVisibility(
  partitions: readonly Scene3DPartition[] | undefined,
  cameraPosition: Vec3,
): PartitionVisibilityReport {
  const activePartitionIds: string[] = [];
  const culledPartitionIds: string[] = [];
  const distances: Record<string, number> = {};
  for (const part of partitions ?? []) {
    const dist = round6(pointToAabbDistance(cameraPosition, part.bounds.min, part.bounds.max));
    distances[part.id] = dist;
    if (part.enabled === false) {
      culledPartitionIds.push(part.id);
      continue;
    }
    if (typeof part.maxDistance === 'number' && Number.isFinite(part.maxDistance) && part.maxDistance >= 0 && dist > part.maxDistance) {
      culledPartitionIds.push(part.id);
    } else {
      activePartitionIds.push(part.id);
    }
  }
  return { activePartitionIds, culledPartitionIds, distances };
}

/**
 * Computes approximate projected vertical screen fraction `[0..∞)` of a bounding sphere.
 */
export function computeProjectedScreenFraction(
  worldPosition: Vec3,
  boundingRadius: number,
  cameraPosition: Vec3,
  fovDeg: number,
): number {
  const dx = worldPosition[0] - cameraPosition[0];
  const dy = worldPosition[1] - cameraPosition[1];
  const dz = worldPosition[2] - cameraPosition[2];
  const dist = Math.max(1e-4, Math.sqrt(dx * dx + dy * dy + dz * dz));
  const halfFovRad = (clampNum(fovDeg, 45, 5, 160) * Math.PI) / 360;
  const tanHalf = Math.max(1e-4, Math.tan(halfFovRad));
  return boundingRadius / (dist * tanHalf);
}

/**
 * Selects an LOD tier index (`0` = highest detail, `lods.length - 1` = lowest detail)
 * with optional hysteresis around `minScreenFraction` to prevent flickering at boundaries.
 */
export function selectLodTierIndex(
  lods: readonly Scene3DLodTier[] | undefined,
  screenFraction: number,
  previousTierIndex: number | null = null,
  defaultHysteresis = 0.015,
): number {
  if (!lods || lods.length === 0) return 0;
  const sorted = lods; // already sorted descending by minScreenFraction
  let selected = sorted.length - 1;
  for (let i = 0; i < sorted.length; i++) {
    const tier = sorted[i]!;
    const hyst = tier.hysteresis ?? defaultHysteresis;
    let threshold = tier.minScreenFraction;
    if (previousTierIndex !== null) {
      if (previousTierIndex <= i) {
        // Currently at this detail level or higher: require dropping below (threshold - hyst) to downgrade
        threshold = Math.max(0, threshold - hyst);
      } else {
        // Currently at a coarser level: require rising above (threshold + hyst) to upgrade
        threshold = Math.min(1, threshold + hyst);
      }
    }
    if (screenFraction >= threshold) {
      selected = i;
      break;
    }
  }
  return selected;
}
