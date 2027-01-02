/**
 * Deterministic natural scene simulation & content-addressed cache layer for `@chengzhiyi/pi-3d` (P1 / T11).
 *
 * Separates declarative simulation parameters (wind foliage, fountain droplets, water surface ripples)
 * from continuous time-stepped baked caches (`pi3d-sim-cache/v1`).
 *
 * Key invariants:
 * - Each simulation's cache key hashes ONLY its parameters, referenced colliders, fps, frame count,
 *   and solver version — explicitly excluding camera, lights, and unrelated simulations so camera
 *   changes reuse 100% of physics caches and editing wind speed invalidates ONLY affected caches.
 * - Continuous fixed-substep integration from frame `0` to `endExclusive - 1` guarantees identical
 *   per-frame state digests across full runs, chunked runs, and interrupted/resumed runs with zero
 *   chunk-boundary resets or flicker.
 */
import { createMulberry32, expandInstanceGroup } from './instancing.ts';
import type { Scene3DDocument, Scene3DMaterial, Vec3 } from './types.ts';

export const SIM_CACHE_SCHEMA = 'pi3d-sim-cache/v1' as const;
export const SIM_SOLVER_VERSION = '2027-01-02-p1-v1';

export type SimulationKind = 'wind' | 'fountain' | 'water';

export interface Scene3DWindSimulation {
  id: string;
  kind: 'wind';
  /** Target object IDs and/or instanceGroup IDs swayed by this wind field. */
  targetIds: string[];
  direction: Vec3;
  speed: number;
  gustStrength?: number;
  gustFrequency?: number;
  stiffness?: number;
  damping?: number;
  turbulence?: number;
  seed: number;
  colliderIds?: string[];
}

export interface Scene3DFountainSimulation {
  id: string;
  kind: 'fountain';
  origin: Vec3;
  velocity: Vec3;
  spread?: number;
  emitRate?: number;
  maxParticles?: number;
  gravity?: number;
  waterLevel?: number;
  /** Optional ID of a wind simulation whose wind field advects fountain droplets. */
  windSimulationId?: string;
  windSpeed?: number;
  windDirection?: Vec3;
  dropletRadius?: number;
  material?: Scene3DMaterial;
  seed: number;
  colliderIds?: string[];
}

export interface Scene3DWaterSurfaceSimulation {
  id: string;
  kind: 'water';
  targetId: string;
  waterLevel: number;
  waveAmplitude: number;
  waveFrequency: number;
  windSpeed: number;
  windDirection: Vec3;
  seed: number;
  colliderIds?: string[];
}

export type Scene3DSimulationSpec =
  | Scene3DWindSimulation
  | Scene3DFountainSimulation
  | Scene3DWaterSurfaceSimulation;

export interface WindFrameBodyState {
  id: string;
  /** Euler bend delta `[rx, ry, rz]` in radians (Three.js right-handed Y-up). */
  bendRotation: Vec3;
  /** World-space tip sway displacement `[dx, dy, dz]`. */
  swayOffset: Vec3;
}

export interface FountainDropletState {
  p: Vec3;
  r: number;
}

export interface WaterFrameState {
  phase: number;
  rippleAmplitude: number;
  direction: Vec3;
  waterLevel: number;
}

export interface BakedSimulationFrame {
  frame: number;
  time: number;
  stateDigest: string;
  windBodies?: Record<string, WindFrameBodyState>;
  /** Compact per-instance bend angles `[rx, rz]` keyed by instanceGroup ID. */
  windInstances?: Record<string, Array<[number, number]>>;
  fountainDroplets?: FountainDropletState[];
  water?: WaterFrameState;
}

export interface BakedSimulationEntry {
  id: string;
  kind: SimulationKind;
  cacheKey: string;
  cacheDigest: string;
  fps: number;
  frameCount: number;
  frames: BakedSimulationFrame[];
}

export interface BakedSimulationCacheDocument {
  schema: typeof SIM_CACHE_SCHEMA;
  solverVersion: string;
  fps: number;
  frameCount: number;
  combinedDigest: string;
  simulations: Record<string, BakedSimulationEntry>;
}

export interface SimulationCacheResolution {
  doc: BakedSimulationCacheDocument;
  perSimulation: Record<string, { cacheKey: string; cacheDigest: string; status: 'hit' | 'recomputed' }>;
  combinedDigest: string;
}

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

function normDir(v: Vec3): Vec3 {
  const len = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
  if (len < 1e-6) return [1, 0, 0];
  return [round5(v[0] / len), round5(v[1] / len), round5(v[2] / len)];
}

function normId(raw: unknown, fallback: string): string {
  const s = typeof raw === 'string' ? raw.trim().replace(/[^a-zA-Z0-9._-]+/g, '-') : '';
  return s ? s.slice(0, 64) : fallback;
}

function normIdList(raw: unknown, max = 128): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw.slice(0, max)) {
    if (typeof item === 'string' && item.trim()) out.push(item.trim().slice(0, 64));
  }
  return Array.from(new Set(out));
}

function round5(n: number): number {
  return Math.round(n * 1e5) / 1e5;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((x) => stableStringify(x)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec)
    .sort()
    .filter((k) => rec[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`)
    .join(',')}}`;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Pure browser+Node standard FIPS 180-4 SHA-256 hex digest (zero node:crypto dependency). */
function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3);
      const s1 = ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('');
}

export function normalizeSimulation(raw: unknown, index: number): Scene3DSimulationSpec | null {
  if (!isRec(raw)) return null;
  const kind = raw.kind;
  const id = normId(raw.id, `sim-${index + 1}`);
  const seed = Math.trunc(clampNum(raw.seed, 101 + index, -2_147_483_648, 2_147_483_647));
  const colliderIds = normIdList(raw.colliderIds, 64);

  if (kind === 'wind') {
    const targetIds = normIdList(raw.targetIds, 256);
    if (targetIds.length === 0) return null;
    return {
      id,
      kind: 'wind',
      targetIds,
      direction: normDir(normVec3(raw.direction, [1, 0, 0.25])),
      speed: clampNum(raw.speed, 3.5, 0, 60),
      gustStrength: clampNum(raw.gustStrength, 0.45, 0, 2),
      gustFrequency: clampNum(raw.gustFrequency, 0.65, 0.05, 10),
      stiffness: clampNum(raw.stiffness, 14, 1, 200),
      damping: clampNum(raw.damping, 2.4, 0.1, 40),
      turbulence: clampNum(raw.turbulence, 0.35, 0, 2),
      seed,
      ...(colliderIds.length > 0 ? { colliderIds } : {}),
    };
  }

  if (kind === 'fountain') {
    return {
      id,
      kind: 'fountain',
      origin: normVec3(raw.origin, [0, 0.8, 0]),
      velocity: normVec3(raw.velocity, [0, 4.8, 0]),
      spread: clampNum(raw.spread, 0.22, 0.01, 1.4),
      emitRate: clampNum(raw.emitRate, 60, 1, 400),
      maxParticles: Math.round(clampNum(raw.maxParticles, 96, 4, 512)),
      gravity: clampNum(raw.gravity, -9.81, -40, -0.1),
      waterLevel: clampNum(raw.waterLevel, 0, -50, 50),
      ...(typeof raw.windSimulationId === 'string' && raw.windSimulationId.trim()
        ? { windSimulationId: normId(raw.windSimulationId, '') }
        : {}),
      ...(typeof raw.windSpeed === 'number' && Number.isFinite(raw.windSpeed)
        ? { windSpeed: clampNum(raw.windSpeed, 0, 0, 60) }
        : {}),
      ...(raw.windDirection !== undefined ? { windDirection: normDir(normVec3(raw.windDirection, [1, 0, 0])) } : {}),
      dropletRadius: clampNum(raw.dropletRadius, 0.045, 0.005, 0.5),
      ...(isRec(raw.material) ? { material: raw.material as Scene3DMaterial } : {}),
      seed,
      ...(colliderIds.length > 0 ? { colliderIds } : {}),
    };
  }

  if (kind === 'water') {
    const targetId = typeof raw.targetId === 'string' && raw.targetId.trim() ? raw.targetId.trim().slice(0, 64) : '';
    if (!targetId) return null;
    return {
      id,
      kind: 'water',
      targetId,
      waterLevel: clampNum(raw.waterLevel, 0, -50, 50),
      waveAmplitude: clampNum(raw.waveAmplitude, 0.04, 0, 2),
      waveFrequency: clampNum(raw.waveFrequency, 1.4, 0.05, 20),
      windSpeed: clampNum(raw.windSpeed, 2.0, 0, 60),
      windDirection: normDir(normVec3(raw.windDirection, [1, 0, 0.3])),
      seed,
      ...(colliderIds.length > 0 ? { colliderIds } : {}),
    };
  }

  return null;
}

/**
 * Computes a strict content-addressed cache key for ONE simulation.
 * Explicitly EXCLUDES camera, lights, render samples, and unrelated simulations so:
 * - Camera changes hit 100% cache
 * - Changing wind speed invalidates ONLY simulations depending on that wind
 */
export function computeSimulationCacheKey(
  sim: Scene3DSimulationSpec,
  scene: Scene3DDocument,
  fps: number,
  frameCount: number,
): string {
  const colliders = (sim.colliderIds ?? []).map((cid) => {
    const obj = scene.objects.find((o) => o.id === cid);
    return obj
      ? { id: obj.id, type: obj.type, position: obj.position, rotation: obj.rotation, scale: obj.scale, geometry: obj.geometry }
      : { id: cid, missing: true };
  });

  // Include coupled wind simulation parameters ONLY if a fountain explicitly references windSimulationId
  let coupledWind: Scene3DWindSimulation | null = null;
  if (sim.kind === 'fountain' && sim.windSimulationId) {
    const found = (scene.simulations ?? []).find(
      (s): s is Scene3DWindSimulation => s.id === sim.windSimulationId && s.kind === 'wind',
    );
    if (found) coupledWind = found;
  }

  // Include target object/instanceGroup initial spatial topology for wind
  const windTargets =
    sim.kind === 'wind'
      ? sim.targetIds.map((tid) => {
          const obj = scene.objects.find((o) => o.id === tid);
          if (obj) return { kind: 'object', id: obj.id, position: obj.position, scale: obj.scale };
          const grp = (scene.instanceGroups ?? []).find((g) => g.id === tid);
          if (grp) return { kind: 'instanceGroup', id: grp.id, scatter: grp.scatter, instanceCount: grp.instances?.length ?? 0 };
          return { kind: 'missing', id: tid };
        })
      : undefined;

  return sha256Hex(
    stableStringify({
      solverVersion: SIM_SOLVER_VERSION,
      fps: Math.round(fps),
      frameCount: Math.max(1, Math.round(frameCount)),
      sim,
      colliders,
      coupledWind,
      windTargets,
    }),
  );
}

function bakeWindSimulation(
  sim: Scene3DWindSimulation,
  scene: Scene3DDocument,
  fps: number,
  frameCount: number,
  cacheKey: string,
): BakedSimulationEntry {
  const substeps = 4;
  const dt = 1 / (fps * substeps);
  const stiffness = sim.stiffness ?? 14;
  const damping = sim.damping ?? 2.4;
  const gustStrength = sim.gustStrength ?? 0.45;
  const gustFreq = sim.gustFrequency ?? 0.65;
  const turb = sim.turbulence ?? 0.35;
  const dir = normDir(sim.direction);

  // Build deterministic oscillator state for each target object and each instance in targeted instanceGroups
  interface OscState {
    phaseOffset: number;
    freqScale: number;
    posX: number;
    posZ: number;
    angleX: number;
    angleZ: number;
    velX: number;
    velZ: number;
  }

  const rng = createMulberry32(sim.seed);
  const bodyOsc = new Map<string, OscState>();
  const groupOsc = new Map<string, OscState[]>();

  for (const tid of sim.targetIds) {
    const obj = scene.objects.find((o) => o.id === tid);
    if (obj) {
      bodyOsc.set(tid, {
        phaseOffset: rng() * Math.PI * 2,
        freqScale: 0.85 + rng() * 0.3,
        posX: obj.position[0],
        posZ: obj.position[2],
        angleX: 0,
        angleZ: 0,
        velX: 0,
        velZ: 0,
      });
      continue;
    }
    const grp = (scene.instanceGroups ?? []).find((g) => g.id === tid);
    if (grp) {
      const expanded = expandInstanceGroup(grp);
      const list: OscState[] = expanded.map((inst) => ({
        phaseOffset: rng() * Math.PI * 2,
        freqScale: 0.82 + rng() * 0.36,
        posX: inst.position[0],
        posZ: inst.position[2],
        angleX: 0,
        angleZ: 0,
        velX: 0,
        velZ: 0,
      }));
      groupOsc.set(tid, list);
    }
  }

  const stepOsc = (st: OscState, t: number) => {
    const spatialPhase = st.posX * 0.37 + st.posZ * 0.29 + st.phaseOffset;
    const gust =
      1 +
      gustStrength * Math.sin(2 * Math.PI * gustFreq * t + spatialPhase * 0.5) +
      turb * 0.5 * Math.sin(2 * Math.PI * gustFreq * 2.13 * st.freqScale * t + spatialPhase * 1.7);
    const forceMag = Math.max(0, sim.speed) * 0.045 * Math.max(0, gust);
    // Wind pushing along +X bends around Z axis (-dir[0]); pushing along +Z bends around X axis (+dir[2])
    const targetAx = dir[2] * forceMag;
    const targetAz = -dir[0] * forceMag;

    const accX = stiffness * (targetAx - st.angleX) - damping * st.velX;
    const accZ = stiffness * (targetAz - st.angleZ) - damping * st.velZ;
    st.velX += accX * dt;
    st.velZ += accZ * dt;
    st.angleX += st.velX * dt;
    st.angleZ += st.velZ * dt;
  };

  // Warm-up 0.5s before frame 0 so frame 0 starts in natural steady wind rather than static snap
  const warmupSteps = Math.round(0.5 * fps * substeps);
  for (let w = -warmupSteps; w < 0; w++) {
    const tw = w * dt;
    for (const st of bodyOsc.values()) stepOsc(st, tw);
    for (const list of groupOsc.values()) {
      for (const st of list) stepOsc(st, tw);
    }
  }

  const frames: BakedSimulationFrame[] = [];
  for (let f = 0; f < frameCount; f++) {
    if (f > 0) {
      for (let s = 0; s < substeps; s++) {
        const ts = (f - 1) / fps + (s + 1) * dt;
        for (const st of bodyOsc.values()) stepOsc(st, ts);
        for (const list of groupOsc.values()) {
          for (const st of list) stepOsc(st, ts);
        }
      }
    }
    const windBodies: Record<string, WindFrameBodyState> = {};
    for (const [id, st] of bodyOsc.entries()) {
      windBodies[id] = {
        id,
        bendRotation: [round5(st.angleX), 0, round5(st.angleZ)],
        swayOffset: [round5(-st.angleZ * 0.35), 0, round5(st.angleX * 0.35)],
      };
    }
    const windInstances: Record<string, Array<[number, number]>> = {};
    for (const [gid, list] of groupOsc.entries()) {
      windInstances[gid] = list.map((st) => [round5(st.angleX), round5(st.angleZ)]);
    }
    const statePayload = {
      ...(Object.keys(windBodies).length > 0 ? { windBodies } : {}),
      ...(Object.keys(windInstances).length > 0 ? { windInstances } : {}),
    };
    const stateDigest = sha256Hex(stableStringify({ id: sim.id, frame: f, statePayload }));
    frames.push({
      frame: f,
      time: round5(f / fps),
      stateDigest,
      ...statePayload,
    });
  }

  const cacheDigest = sha256Hex(stableStringify({ cacheKey, digests: frames.map((fr) => fr.stateDigest) }));
  return { id: sim.id, kind: 'wind', cacheKey, cacheDigest, fps, frameCount, frames };
}

function bakeFountainSimulation(
  sim: Scene3DFountainSimulation,
  scene: Scene3DDocument,
  fps: number,
  frameCount: number,
  cacheKey: string,
): BakedSimulationEntry {
  const substeps = 4;
  const dt = 1 / (fps * substeps);
  const maxParticles = sim.maxParticles ?? 96;
  const emitRate = sim.emitRate ?? 60;
  const spread = sim.spread ?? 0.22;
  const gravity = sim.gravity ?? -9.81;
  const waterLevel = sim.waterLevel ?? 0;
  const baseRadius = sim.dropletRadius ?? 0.045;
  const rng = createMulberry32(sim.seed);

  let windSpeed = sim.windSpeed ?? 0;
  let windDir: Vec3 = sim.windDirection ? normDir(sim.windDirection) : [1, 0, 0];
  if (sim.windSimulationId) {
    const linked = (scene.simulations ?? []).find(
      (s): s is Scene3DWindSimulation => s.id === sim.windSimulationId && s.kind === 'wind',
    );
    if (linked) {
      windSpeed = linked.speed;
      windDir = normDir(linked.direction);
    }
  }

  interface Particle {
    px: number;
    py: number;
    pz: number;
    vx: number;
    vy: number;
    vz: number;
    age: number;
    life: number;
    radius: number;
    active: boolean;
  }

  const pool: Particle[] = [];
  let emitAccum = 0;

  const spawnParticle = () => {
    const theta = rng() * Math.PI * 2;
    const cone = Math.sqrt(rng()) * spread;
    const speedJitter = 0.88 + rng() * 0.24;
    const vx = sim.velocity[0] * speedJitter + Math.cos(theta) * Math.sin(cone) * Math.max(1, Math.abs(sim.velocity[1]));
    const vy = sim.velocity[1] * speedJitter * Math.cos(cone);
    const vz = sim.velocity[2] * speedJitter + Math.sin(theta) * Math.sin(cone) * Math.max(1, Math.abs(sim.velocity[1]));
    const p: Particle = {
      px: sim.origin[0] + (rng() - 0.5) * 0.04,
      py: sim.origin[1],
      pz: sim.origin[2] + (rng() - 0.5) * 0.04,
      vx,
      vy,
      vz,
      age: 0,
      life: 1.4 + rng() * 0.6,
      radius: baseRadius * (0.75 + rng() * 0.5),
      active: true,
    };
    if (pool.length < maxParticles) {
      pool.push(p);
    } else {
      // Reuse oldest/inactive slot deterministically
      let targetIdx = 0;
      let bestScore = -1;
      for (let i = 0; i < pool.length; i++) {
        const score = pool[i]!.active ? pool[i]!.age : 1e9 - i;
        if (score > bestScore) {
          bestScore = score;
          targetIdx = i;
        }
      }
      pool[targetIdx] = p;
    }
  };

  const stepPhysics = () => {
    emitAccum += emitRate * dt;
    while (emitAccum >= 1) {
      emitAccum -= 1;
      spawnParticle();
    }
    const drag = 0.35;
    for (const p of pool) {
      if (!p.active) continue;
      p.age += dt;
      if (p.age >= p.life) {
        p.active = false;
        continue;
      }
      // Semi-implicit Euler with gravity + wind advection drag
      const relVx = windDir[0] * windSpeed - p.vx;
      const relVz = windDir[2] * windSpeed - p.vz;
      p.vx += relVx * drag * dt;
      p.vy += gravity * dt;
      p.vz += relVz * drag * dt;
      p.px += p.vx * dt;
      p.py += p.vy * dt;
      p.pz += p.vz * dt;
      // Basin surface splash bounce
      if (p.py < waterLevel) {
        p.py = waterLevel;
        if (Math.abs(p.vy) > 0.6) {
          p.vy = -p.vy * 0.25;
          p.vx *= 0.6;
          p.vz *= 0.6;
        } else {
          p.active = false;
        }
      }
    }
  };

  // Pre-roll 1.0s so frame 0 already has a developed continuous fountain arc
  const preRollSteps = Math.round(1.0 * fps * substeps);
  for (let w = 0; w < preRollSteps; w++) stepPhysics();

  const frames: BakedSimulationFrame[] = [];
  for (let f = 0; f < frameCount; f++) {
    if (f > 0) {
      for (let s = 0; s < substeps; s++) stepPhysics();
    }
    const droplets: FountainDropletState[] = [];
    for (const p of pool) {
      if (!p.active) continue;
      droplets.push({
        p: [round5(p.px), round5(p.py), round5(p.pz)],
        r: round5(p.radius * Math.max(0.35, 1 - (p.age / p.life) * 0.4)),
      });
    }
    const stateDigest = sha256Hex(stableStringify({ id: sim.id, frame: f, droplets }));
    frames.push({
      frame: f,
      time: round5(f / fps),
      stateDigest,
      fountainDroplets: droplets,
    });
  }

  const cacheDigest = sha256Hex(stableStringify({ cacheKey, digests: frames.map((fr) => fr.stateDigest) }));
  return { id: sim.id, kind: 'fountain', cacheKey, cacheDigest, fps, frameCount, frames };
}

function bakeWaterSimulation(
  sim: Scene3DWaterSurfaceSimulation,
  fps: number,
  frameCount: number,
  cacheKey: string,
): BakedSimulationEntry {
  const dir = normDir(sim.windDirection);
  const frames: BakedSimulationFrame[] = [];
  const phaseSpeed = Math.max(0.2, sim.windSpeed * 0.6 + sim.waveFrequency * 1.1);
  for (let f = 0; f < frameCount; f++) {
    const t = f / fps;
    const water: WaterFrameState = {
      phase: round5(t * phaseSpeed + (sim.seed % 100) * 0.01),
      rippleAmplitude: round5(sim.waveAmplitude * (1 + 0.12 * Math.sin(t * sim.waveFrequency * Math.PI * 2))),
      direction: dir,
      waterLevel: round5(sim.waterLevel),
    };
    const stateDigest = sha256Hex(stableStringify({ id: sim.id, frame: f, water }));
    frames.push({
      frame: f,
      time: round5(t),
      stateDigest,
      water,
    });
  }
  const cacheDigest = sha256Hex(stableStringify({ cacheKey, digests: frames.map((fr) => fr.stateDigest) }));
  return { id: sim.id, kind: 'water', cacheKey, cacheDigest, fps, frameCount, frames };
}

/**
 * Bakes a single simulation continuously from frame `0` to `frameCount - 1`.
 */
export function bakeSingleSimulation(
  sim: Scene3DSimulationSpec,
  scene: Scene3DDocument,
  fps: number,
  frameCount: number,
): BakedSimulationEntry {
  const safeFps = Math.max(1, Math.min(120, Math.round(fps)));
  const safeCount = Math.max(1, Math.round(frameCount));
  const cacheKey = computeSimulationCacheKey(sim, scene, safeFps, safeCount);
  if (sim.kind === 'wind') return bakeWindSimulation(sim, scene, safeFps, safeCount, cacheKey);
  if (sim.kind === 'fountain') return bakeFountainSimulation(sim, scene, safeFps, safeCount, cacheKey);
  return bakeWaterSimulation(sim, safeFps, safeCount, cacheKey);
}

/**
 * Resolves all simulations in a scene against an optional existing per-simulation cache store.
 * Reuses cached entries whose `cacheKey` matches; recomputes ONLY simulations whose parameters/colliders changed.
 */
export function resolveSceneSimulations(
  scene: Scene3DDocument,
  fps: number,
  frameCount: number,
  existingCache?: Record<string, BakedSimulationEntry> | null,
): SimulationCacheResolution {
  const safeFps = Math.max(1, Math.min(120, Math.round(fps)));
  const safeCount = Math.max(1, Math.round(frameCount));
  const simulations: Record<string, BakedSimulationEntry> = {};
  const perSimulation: Record<string, { cacheKey: string; cacheDigest: string; status: 'hit' | 'recomputed' }> = {};

  for (const sim of scene.simulations ?? []) {
    const key = computeSimulationCacheKey(sim, scene, safeFps, safeCount);
    const cached = existingCache?.[sim.id];
    if (
      cached &&
      cached.cacheKey === key &&
      cached.fps === safeFps &&
      cached.frameCount === safeCount &&
      Array.isArray(cached.frames) &&
      cached.frames.length === safeCount
    ) {
      simulations[sim.id] = cached;
      perSimulation[sim.id] = { cacheKey: key, cacheDigest: cached.cacheDigest, status: 'hit' };
    } else {
      const baked = bakeSingleSimulation(sim, scene, safeFps, safeCount);
      simulations[sim.id] = baked;
      perSimulation[sim.id] = { cacheKey: baked.cacheKey, cacheDigest: baked.cacheDigest, status: 'recomputed' };
    }
  }

  const combinedDigest = sha256Hex(
    stableStringify(
      Object.keys(simulations)
        .sort()
        .map((id) => ({ id, cacheDigest: simulations[id]!.cacheDigest })),
    ),
  );

  return {
    doc: {
      schema: SIM_CACHE_SCHEMA,
      solverVersion: SIM_SOLVER_VERSION,
      fps: safeFps,
      frameCount: safeCount,
      combinedDigest,
      simulations,
    },
    perSimulation,
    combinedDigest,
  };
}
