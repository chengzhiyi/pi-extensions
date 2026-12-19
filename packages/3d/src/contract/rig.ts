/**
 * Pure deterministic rigging, constraint, secondary-motion, procedural micro-motion,
 * and timeline event math for `@chengzhiyi/pi-3d`.
 * Zero Three.js / DOM dependencies so Node tests and browser Stage3DEngine run identical math.
 */
import type {
  Scene3DConstraint,
  Scene3DDocument,
  Scene3DLookAtConstraint,
  Scene3DObject,
  Scene3DSpringConstraint,
  Scene3DTwoBoneIkConstraint,
  Vec3,
} from './types.ts';

export type Quat = [number, number, number, number]; // [x, y, z, w]

export const QUAT_IDENTITY: Quat = [0, 0, 0, 1];

export interface WorldPose {
  position: Vec3;
  quaternion: Quat;
  scale: Vec3;
}

export interface LocalTransformLike {
  position: Vec3;
  rotation: Vec3;
  scale: Vec3;
}

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function wrapAngle(rad: number): number {
  let a = ((rad + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
  if (a < -Math.PI) a += Math.PI * 2;
  return a;
}

export function vec3Add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function vec3Sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function vec3Scale(v: Vec3, s: number): Vec3 {
  return [v[0] * s, v[1] * s, v[2] * s];
}

export function vec3Dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function vec3Cross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

export function vec3Len(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2]);
}

export function vec3Dist(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export function vec3Normalize(v: Vec3, fallback: Vec3 = [0, 0, 1]): Vec3 {
  const len = vec3Len(v);
  if (len < 1e-8) return [...fallback] as Vec3;
  return [v[0] / len, v[1] / len, v[2] / len];
}

export function vec3Lerp(a: Vec3, b: Vec3, t: number): Vec3 {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

export function quatNormalize(q: Quat): Quat {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (len < 1e-10) return [0, 0, 0, 1];
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

export function quatConjugate(q: Quat): Quat {
  return [-q[0], -q[1], -q[2], q[3]];
}

export function quatMultiply(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    ax * bw + aw * bx + ay * bz - az * by,
    ay * bw + aw * by + az * bx - ax * bz,
    az * bw + aw * bz + ax * by - ay * bx,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

export function quatRotateVec3(q: Quat, v: Vec3): Vec3 {
  const [qx, qy, qz, qw] = q;
  const [vx, vy, vz] = v;
  const ix = qw * vx + qy * vz - qz * vy;
  const iy = qw * vy + qz * vx - qx * vz;
  const iz = qw * vz + qx * vy - qy * vx;
  const iw = -qx * vx - qy * vy - qz * vz;
  return [
    ix * qw + iw * -qx + iy * -qz - iz * -qy,
    iy * qw + iw * -qy + iz * -qx - ix * -qz,
    iz * qw + iw * -qz + ix * -qy - iy * -qx,
  ];
}

export function quatFromAxisAngle(axis: Vec3, angleRad: number): Quat {
  const n = vec3Normalize(axis, [0, 1, 0]);
  const half = angleRad * 0.5;
  const s = Math.sin(half);
  return [n[0] * s, n[1] * s, n[2] * s, Math.cos(half)];
}

export function quatFromUnitVectors(from: Vec3, to: Vec3): Quat {
  const f = vec3Normalize(from, [0, 0, 1]);
  const t = vec3Normalize(to, [0, 0, 1]);
  let r = vec3Dot(f, t) + 1;
  if (r < 1e-6) {
    // 180-degree flip: pick an arbitrary orthogonal axis
    const ortho: Vec3 = Math.abs(f[0]) > Math.abs(f[2]) ? [-f[1], f[0], 0] : [0, -f[2], f[1]];
    return quatNormalize([ortho[0], ortho[1], ortho[2], 0]);
  }
  const c = vec3Cross(f, t);
  return quatNormalize([c[0], c[1], c[2], r]);
}

export function quatSlerp(a: Quat, b: Quat, t: number): Quat {
  const u = clamp(t, 0, 1);
  if (u <= 0) return [...a] as Quat;
  if (u >= 1) return [...b] as Quat;
  let [bx, by, bz, bw] = b;
  let dot = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (dot < 0) {
    dot = -dot;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  if (dot > 0.9995) {
    return quatNormalize([
      a[0] + (bx - a[0]) * u,
      a[1] + (by - a[1]) * u,
      a[2] + (bz - a[2]) * u,
      a[3] + (bw - a[3]) * u,
    ]);
  }
  const theta = Math.acos(clamp(dot, -1, 1));
  const sinTheta = Math.sin(theta);
  const wA = Math.sin((1 - u) * theta) / sinTheta;
  const wB = Math.sin(u * theta) / sinTheta;
  return quatNormalize([
    a[0] * wA + bx * wB,
    a[1] * wA + by * wB,
    a[2] * wA + bz * wB,
    a[3] * wA + bw * wB,
  ]);
}

/** Match Three.js Quaternion.setFromEuler(Euler(x, y, z, 'XYZ')). */
export function eulerXYZToQuat(e: Vec3): Quat {
  const c1 = Math.cos(e[0] * 0.5);
  const c2 = Math.cos(e[1] * 0.5);
  const c3 = Math.cos(e[2] * 0.5);
  const s1 = Math.sin(e[0] * 0.5);
  const s2 = Math.sin(e[1] * 0.5);
  const s3 = Math.sin(e[2] * 0.5);
  return [
    s1 * c2 * c3 + c1 * s2 * s3,
    c1 * s2 * c3 - s1 * c2 * s3,
    c1 * c2 * s3 + s1 * s2 * c3,
    c1 * c2 * c3 - s1 * s2 * s3,
  ];
}

/** Match Three.js Euler.setFromQuaternion(q, 'XYZ'). */
export function quatToEulerXYZ(q: Quat): Vec3 {
  const [x, y, z, w] = quatNormalize(q);
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;

  const m11 = 1 - (yy + zz);
  const m12 = xy - wz;
  const m13 = xz + wy;
  const m22 = 1 - (xx + zz);
  const m23 = yz - wx;
  const m32 = yz + wx;
  const m33 = 1 - (xx + yy);

  const ry = Math.asin(clamp(m13, -1, 1));
  let rx: number;
  let rz: number;
  if (Math.abs(m13) < 0.9999999) {
    rx = Math.atan2(-m23, m33);
    rz = Math.atan2(-m12, m11);
  } else {
    rx = Math.atan2(m32, m22);
    rz = 0;
  }
  return [rx, ry, rz];
}

export function applyWorldDeltaQuatToLocalEuler(
  parentWorldQuat: Quat,
  nodeWorldQuat: Quat,
  deltaWorldQuat: Quat,
): Vec3 {
  const nextWorld = quatNormalize(quatMultiply(deltaWorldQuat, nodeWorldQuat));
  const nextLocal = quatNormalize(quatMultiply(quatConjugate(parentWorldQuat), nextWorld));
  return quatToEulerXYZ(nextLocal);
}

export function computeWorldPoses(
  objects: readonly Scene3DObject[],
  transforms: Record<string, LocalTransformLike>,
): Map<string, WorldPose> {
  const byId = new Map<string, Scene3DObject>();
  for (const o of objects) byId.set(o.id, o);

  const poses = new Map<string, WorldPose>();
  const visiting = new Set<string>();

  const resolve = (id: string): WorldPose => {
    const cached = poses.get(id);
    if (cached) return cached;
    const spec = byId.get(id);
    if (!spec || visiting.has(id)) {
      return { position: [0, 0, 0], quaternion: [...QUAT_IDENTITY], scale: [1, 1, 1] };
    }
    visiting.add(id);
    const local = transforms[id] ?? { position: spec.position, rotation: spec.rotation, scale: spec.scale };
    const localQuat = eulerXYZToQuat(local.rotation);
    let worldPos: Vec3 = [...local.position] as Vec3;
    let worldQuat: Quat = localQuat;
    let worldScale: Vec3 = [...local.scale] as Vec3;

    if (spec.parentId && byId.has(spec.parentId) && spec.parentId !== id) {
      const parent = resolve(spec.parentId);
      const scaledLocal: Vec3 = [
        local.position[0] * parent.scale[0],
        local.position[1] * parent.scale[1],
        local.position[2] * parent.scale[2],
      ];
      worldPos = vec3Add(parent.position, quatRotateVec3(parent.quaternion, scaledLocal));
      worldQuat = quatNormalize(quatMultiply(parent.quaternion, localQuat));
      worldScale = [
        parent.scale[0] * local.scale[0],
        parent.scale[1] * local.scale[1],
        parent.scale[2] * local.scale[2],
      ];
    }

    visiting.delete(id);
    const pose: WorldPose = { position: worldPos, quaternion: worldQuat, scale: worldScale };
    poses.set(id, pose);
    return pose;
  };

  for (const o of objects) resolve(o.id);
  return poses;
}

export function computeConstraintWeight(
  weight: number | undefined,
  activeRange: [number, number] | undefined,
  time: number,
  enabled?: boolean,
): number {
  if (enabled === false) return 0;
  const w = clamp(weight ?? 1, 0, 1);
  if (w <= 0) return 0;
  if (activeRange) {
    const start = Math.min(activeRange[0], activeRange[1]);
    const end = Math.max(activeRange[0], activeRange[1]);
    if (time < start || time > end) return 0;
  }
  return w;
}

export interface SolveLookAtInput {
  sourceWorldPos: Vec3;
  targetWorldPos: Vec3;
  parentWorldQuat?: Quat;
  restLocalEuler: Vec3;
  weight?: number;
  maxYawDeg?: number;
  maxPitchDeg?: number;
}

/**
 * Compute clamped local XYZ Euler rotation orienting a node (+Z forward, +Y up)
 * toward `targetWorldPos` inside its parent's coordinate frame.
 */
export function solveLookAtEuler(input: SolveLookAtInput): Vec3 {
  const w = clamp(input.weight ?? 1, 0, 1);
  if (w <= 1e-6) return [...input.restLocalEuler] as Vec3;

  const dWorld = vec3Sub(input.targetWorldPos, input.sourceWorldPos);
  if (vec3Len(dWorld) < 1e-6) return [...input.restLocalEuler] as Vec3;

  const parentQuat = input.parentWorldQuat ?? QUAT_IDENTITY;
  const dLocal = vec3Normalize(quatRotateVec3(quatConjugate(parentQuat), dWorld));

  const desiredYaw = Math.atan2(dLocal[0], dLocal[2]);
  const horiz = Math.hypot(dLocal[0], dLocal[2]);
  const desiredPitch = -Math.atan2(dLocal[1], horiz);

  const maxYaw = ((input.maxYawDeg ?? 180) * Math.PI) / 180;
  const maxPitch = ((input.maxPitchDeg ?? 89) * Math.PI) / 180;

  const clampedYaw = input.restLocalEuler[1] + clamp(wrapAngle(desiredYaw - input.restLocalEuler[1]), -maxYaw, maxYaw);
  const clampedPitch = input.restLocalEuler[0] + clamp(wrapAngle(desiredPitch - input.restLocalEuler[0]), -maxPitch, maxPitch);

  const yawQuat = quatFromAxisAngle([0, 1, 0], clampedYaw);
  const pitchQuat = quatFromAxisAngle([1, 0, 0], clampedPitch);
  const rollQuat = quatFromAxisAngle([0, 0, 1], input.restLocalEuler[2]);
  const targetQuat = quatNormalize(quatMultiply(quatMultiply(yawQuat, pitchQuat), rollQuat));

  const restQuat = eulerXYZToQuat(input.restLocalEuler);
  const blended = quatSlerp(restQuat, targetQuat, w);
  return quatToEulerXYZ(blended);
}

export interface SolveTwoBoneIkInput {
  upperWorldPos: Vec3;
  lowerWorldPos: Vec3;
  endWorldPos: Vec3;
  targetWorldPos: Vec3;
  poleHint?: Vec3;
  weight?: number;
}

export interface SolveTwoBoneIkResult {
  upperDeltaWorldQuat: Quat;
  lowerDeltaWorldQuat: Quat;
  solvedLowerWorldPos: Vec3;
  solvedEndWorldPos: Vec3;
  reachClamped: boolean;
}

/**
 * Analytic law-of-cosines 2-Bone IK solver.
 * Returns world-space delta quaternions for `upper` and `lower` joints so `end`
 * pins cleanly onto `targetWorldPos` without floating or sliding.
 */
export function solveTwoBoneIk(input: SolveTwoBoneIkInput): SolveTwoBoneIkResult {
  const A = input.upperWorldPos;
  const B = input.lowerWorldPos;
  const C = input.endWorldPos;
  const T = input.targetWorldPos;
  const w = clamp(input.weight ?? 1, 0, 1);

  const ab = vec3Sub(B, A);
  const bc = vec3Sub(C, B);
  const L1 = vec3Len(ab);
  const L2 = vec3Len(bc);

  if (w <= 1e-6 || L1 < 1e-5 || L2 < 1e-5) {
    return {
      upperDeltaWorldQuat: [...QUAT_IDENTITY],
      lowerDeltaWorldQuat: [...QUAT_IDENTITY],
      solvedLowerWorldPos: [...B] as Vec3,
      solvedEndWorldPos: [...C] as Vec3,
      reachClamped: false,
    };
  }

  const at = vec3Sub(T, A);
  const rawDist = vec3Len(at);
  const minReach = Math.abs(L1 - L2) + 1e-4;
  const maxReach = L1 + L2 - 1e-4;
  const dist = clamp(rawDist, minReach, maxReach);
  const reachClamped = rawDist > maxReach || rawDist < minReach;

  const dirAT = rawDist > 1e-6 ? vec3Scale(at, 1 / rawDist) : vec3Normalize(ab, [0, -1, 0]);
  const cosAngleA = clamp((L1 * L1 + dist * dist - L2 * L2) / (2 * L1 * dist), -1, 1);
  const angleA = Math.acos(cosAngleA);

  // Determine bend direction orthogonal to AT using poleHint (or current limb plane fallback)
  let rawPole: Vec3;
  if (input.poleHint && vec3Len(input.poleHint) > 1e-6) {
    // Support poleHint as either a world direction vector or a point hint relative to A
    rawPole = vec3Normalize(input.poleHint);
  } else {
    // Derive current elbow offset perpendicular to AC
    const ac = vec3Sub(C, A);
    const acDir = vec3Normalize(ac, dirAT);
    const proj = vec3Sub(ab, vec3Scale(acDir, vec3Dot(ab, acDir)));
    rawPole = vec3Len(proj) > 1e-4 ? vec3Normalize(proj) : [0, 0, 1];
  }

  let poleProj = vec3Sub(rawPole, vec3Scale(dirAT, vec3Dot(rawPole, dirAT)));
  if (vec3Len(poleProj) < 1e-5) {
    const fallbackAxis: Vec3 = Math.abs(dirAT[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    poleProj = vec3Sub(fallbackAxis, vec3Scale(dirAT, vec3Dot(fallbackAxis, dirAT)));
  }
  const bendDir = vec3Normalize(poleProj);

  const bGoal = vec3Add(
    vec3Add(A, vec3Scale(dirAT, L1 * Math.cos(angleA))),
    vec3Scale(bendDir, L1 * Math.sin(angleA)),
  );
  const cGoal = vec3Add(A, vec3Scale(dirAT, dist));

  const curUpperDir = vec3Normalize(ab);
  const desUpperDir = vec3Normalize(vec3Sub(bGoal, A));
  const fullUpperDelta = quatFromUnitVectors(curUpperDir, desUpperDir);
  const upperDeltaWorldQuat = quatSlerp(QUAT_IDENTITY, fullUpperDelta, w);

  const bAfter = vec3Add(A, quatRotateVec3(upperDeltaWorldQuat, ab));
  const bcAfterUpper = quatRotateVec3(upperDeltaWorldQuat, bc);
  const curLowerDir = vec3Normalize(bcAfterUpper);
  const desLowerDir = vec3Normalize(vec3Sub(cGoal, bAfter));
  const fullLowerDelta = quatFromUnitVectors(curLowerDir, desLowerDir);
  const lowerDeltaWorldQuat = quatSlerp(QUAT_IDENTITY, fullLowerDelta, w);

  const solvedEndWorldPos = vec3Add(bAfter, quatRotateVec3(lowerDeltaWorldQuat, bcAfterUpper));

  return {
    upperDeltaWorldQuat,
    lowerDeltaWorldQuat,
    solvedLowerWorldPos: bAfter,
    solvedEndWorldPos,
    reachClamped,
  };
}

export const SPRING_FIXED_HZ = 60;
const SPRING_SUBSTEPS = 4;

export interface SpringSampleInput {
  position: Vec3;
  rotation?: Vec3;
}

export interface SpringConfig {
  axis?: 'x' | 'y' | 'z' | 'all';
  stiffness?: number;
  damping?: number;
  amplitude?: number;
  maxAngleRad?: number;
}

/**
 * Deterministic 60 Hz damped harmonic spring integrator evaluated from `t = 0`.
 * Guarantees bit-for-bit identical results regardless of frame evaluation order or worker count.
 */
export function simulateDeterministicSpring(
  driveSamplesAt60Hz: readonly SpringSampleInput[],
  config: SpringConfig,
): Vec3[] {
  const count = driveSamplesAt60Hz.length;
  if (count === 0) return [];

  const dtTick = 1 / SPRING_FIXED_HZ;
  const subDt = dtTick / SPRING_SUBSTEPS;
  const stiffness = clamp(config.stiffness ?? 60, 1, 1000);
  const damping = clamp(config.damping ?? 8, 0.1, 200);
  const amplitude = clamp(config.amplitude ?? 0.35, 0, 5);
  const maxAngle = clamp(config.maxAngleRad ?? 0.65, 0.01, Math.PI);
  const axis = config.axis ?? 'all';

  const out: Vec3[] = new Array<Vec3>(count);
  let tx = 0;
  let ty = 0;
  let tz = 0;
  let vx = 0;
  let vy = 0;
  let vz = 0;

  for (let i = 0; i < count; i++) {
    // Second-order acceleration of parent motion excites reactive spring lag
    let driveX = 0;
    let driveY = 0;
    let driveZ = 0;

    if (i >= 2) {
      const p0 = driveSamplesAt60Hz[i - 2]!.position;
      const p1 = driveSamplesAt60Hz[i - 1]!.position;
      const p2 = driveSamplesAt60Hz[i]!.position;
      const invDt2 = SPRING_FIXED_HZ * SPRING_FIXED_HZ;
      const ax = clamp((p2[0] - 2 * p1[0] + p0[0]) * invDt2, -200, 200);
      const ay = clamp((p2[1] - 2 * p1[1] + p0[1]) * invDt2, -200, 200);
      const az = clamp((p2[2] - 2 * p1[2] + p0[2]) * invDt2, -200, 200);

      const r0 = driveSamplesAt60Hz[i - 2]!.rotation ?? [0, 0, 0];
      const r1 = driveSamplesAt60Hz[i - 1]!.rotation ?? [0, 0, 0];
      const r2 = driveSamplesAt60Hz[i]!.rotation ?? [0, 0, 0];
      const arx = clamp((r2[0] - 2 * r1[0] + r0[0]) * invDt2, -200, 200);
      const ary = clamp((r2[1] - 2 * r1[1] + r0[1]) * invDt2, -200, 200);
      const arz = clamp((r2[2] - 2 * r1[2] + r0[2]) * invDt2, -200, 200);

      // Forward (+Z) acceleration lags backward around X; lateral (+X) acceleration swings around Z;
      // vertical (+Y) acceleration pitches around X; parent rotation induces angular lag.
      driveX = (az - ay * 0.5 - arx * 2.0) * amplitude;
      driveY = (-ary * 2.0) * amplitude;
      driveZ = (-ax - arz * 2.0) * amplitude;
    }

    for (let s = 0; s < SPRING_SUBSTEPS; s++) {
      const fx = -stiffness * tx - damping * vx + driveX;
      const fy = -stiffness * ty - damping * vy + driveY;
      const fz = -stiffness * tz - damping * vz + driveZ;
      vx += fx * subDt;
      vy += fy * subDt;
      vz += fz * subDt;
      tx += vx * subDt;
      ty += vy * subDt;
      tz += vz * subDt;

      if (tx > maxAngle) { tx = maxAngle; if (vx > 0) vx = 0; }
      else if (tx < -maxAngle) { tx = -maxAngle; if (vx < 0) vx = 0; }

      if (ty > maxAngle) { ty = maxAngle; if (vy > 0) vy = 0; }
      else if (ty < -maxAngle) { ty = -maxAngle; if (vy < 0) vy = 0; }

      if (tz > maxAngle) { tz = maxAngle; if (vz > 0) vz = 0; }
      else if (tz < -maxAngle) { tz = -maxAngle; if (vz < 0) vz = 0; }
    }

    out[i] = [
      axis === 'all' || axis === 'x' ? tx : 0,
      axis === 'all' || axis === 'y' ? ty : 0,
      axis === 'all' || axis === 'z' ? tz : 0,
    ];
  }

  return out;
}

export function sampleSpringTrajectory(samplesAt60Hz: readonly Vec3[], timeSeconds: number): Vec3 {
  if (samplesAt60Hz.length === 0) return [0, 0, 0];
  const f = clamp(timeSeconds * SPRING_FIXED_HZ, 0, samplesAt60Hz.length - 1);
  const i0 = Math.floor(f);
  const i1 = Math.min(samplesAt60Hz.length - 1, i0 + 1);
  const alpha = f - i0;
  return vec3Lerp(samplesAt60Hz[i0]!, samplesAt60Hz[i1]!, alpha);
}

/** Per-document cache for deterministic 60 Hz spring trajectories (fast scrubbing, zero stale state). */
const springCache = new WeakMap<Scene3DDocument, Map<string, Vec3[]>>();

export function getOrComputeSpringTrajectory(
  doc: Scene3DDocument,
  constraint: Scene3DSpringConstraint,
  sampleDriveAtTime: (timeSeconds: number) => SpringSampleInput,
): Vec3[] {
  let docMap = springCache.get(doc);
  if (!docMap) {
    docMap = new Map();
    springCache.set(doc, docMap);
  }
  const existing = docMap.get(constraint.id);
  if (existing) return existing;

  const duration = Math.max(0.5, doc.timeline.duration || 6);
  const count = Math.ceil(duration * SPRING_FIXED_HZ) + 1;
  const driveSamples: SpringSampleInput[] = new Array<SpringSampleInput>(count);
  for (let i = 0; i < count; i++) {
    driveSamples[i] = sampleDriveAtTime(i / SPRING_FIXED_HZ);
  }
  const trajectory = simulateDeterministicSpring(driveSamples, constraint);
  docMap.set(constraint.id, trajectory);
  return trajectory;
}

/** Deterministic hash -> seed for procedural micro-motions. */
export function hashSeed(text: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministic seeded auto-blink curve in `[0, 1]`.
 * Produces natural irregular blink intervals with snappy close (~35%) and smooth open (~65%).
 */
export function evaluateAutoBlink(
  timeSeconds: number,
  options: { seed?: number; interval?: number; blinkDuration?: number; speed?: number; amplitude?: number } = {},
): number {
  const t = Math.max(0, timeSeconds);
  const speed = Math.max(0.2, Math.abs(options.speed ?? 1));
  const avgInterval = clamp((options.interval ?? 3.4) / speed, 0.4, 30);
  const blinkDur = clamp(options.blinkDuration ?? 0.16, 0.04, 1.5);
  const amp = clamp(options.amplitude ?? 1, 0, 1);
  const rng = mulberry32(options.seed ?? 1337);

  // Advance deterministic blink timestamps until past `t + blinkDur`
  let cursor = avgInterval * (0.35 + rng() * 0.55);
  let maxVal = 0;
  for (let i = 0; i < 400 && cursor <= t + blinkDur; i++) {
    const dt = t - cursor;
    if (dt >= 0 && dt <= blinkDur) {
      const u = dt / blinkDur;
      // Snappy eye close (0..0.35) + smooth open (0.35..1.0)
      const curve = u < 0.35
        ? Math.sin((u / 0.35) * (Math.PI / 2))
        : Math.cos(((u - 0.35) / 0.65) * (Math.PI / 2));
      if (curve > maxVal) maxVal = curve;
    }
    cursor += avgInterval * (0.65 + rng() * 0.75);
  }
  return clamp(maxVal * amp, 0, 1);
}

/**
 * Evaluate envelope `[0, 1]` for a timeline event action.
 * - When `releaseSec` and `holdSec` are both omitted/0, acts as a latched state flip (stays `1` after `attackSec`).
 * - When `releaseSec > 0` (or `holdSec > 0`), ramps up during `attackSec`, holds for `holdSec`, and decays during `releaseSec`.
 */
export function evaluateEventEnvelope(
  time: number,
  eventTime: number,
  attackSec = 0,
  holdSec?: number,
  releaseSec?: number,
): number {
  const dt = time - eventTime;
  if (dt < 0) return 0;

  const att = Math.max(0, attackSec);
  const isPulse = (releaseSec !== undefined && releaseSec > 0) || (holdSec !== undefined && holdSec > 0);

  if (att > 0 && dt < att) {
    return clamp(dt / att, 0, 1);
  }
  if (!isPulse) {
    return 1;
  }

  const hold = Math.max(0, holdSec ?? 0);
  const rel = Math.max(0, releaseSec ?? 0);
  if (dt <= att + hold) return 1;
  if (rel <= 0) return 0;
  const relDt = dt - att - hold;
  if (relDt >= rel) return 0;
  return clamp(1 - relDt / rel, 0, 1);
}

/**
 * Apply pure scene-object constraints (`spring`, `lookAt`, `twoBoneIk`) directly onto evaluated
 * scene object transforms (for Node QA/unit tests and non-GLB primitive rigs).
 */
export function solveSceneObjectConstraints(
  doc: Scene3DDocument,
  time: number,
  transforms: Record<string, LocalTransformLike>,
  sampleObjectBaseAtTime: (objectId: string, t: number) => SpringSampleInput,
): void {
  const constraints = doc.constraints;
  if (!constraints || constraints.length === 0) return;

  const specById = new Map<string, Scene3DObject>();
  for (const o of doc.objects) specById.set(o.id, o);

  // 1. Deterministic 60 Hz Spring Secondary Motion
  for (const c of constraints) {
    if (c.type !== 'spring' || c.enabled === false) continue;
    if (c.targetId.includes('::')) continue; // GLB sub-node/bone springs are solved in Stage3DEngine
    const targetSpec = specById.get(c.targetId);
    const targetTr = transforms[c.targetId];
    if (!targetSpec || !targetTr) continue;
    const driveId = targetSpec.parentId && specById.has(targetSpec.parentId) ? targetSpec.parentId : c.targetId;
    const traj = getOrComputeSpringTrajectory(doc, c, (t) => sampleObjectBaseAtTime(driveId, t));
    const offset = sampleSpringTrajectory(traj, time);
    targetTr.rotation = [
      targetTr.rotation[0] + offset[0],
      targetTr.rotation[1] + offset[1],
      targetTr.rotation[2] + offset[2],
    ];
  }

  // 2. LookAt Constraints
  for (const c of constraints) {
    if (c.type !== 'lookAt') continue;
    if (c.sourceId.includes('::') || (c.targetId && c.targetId.includes('::'))) continue;
    const w = computeConstraintWeight(c.weight, c.activeRange, time, c.enabled);
    if (w <= 0) continue;
    const srcSpec = specById.get(c.sourceId);
    const srcTr = transforms[c.sourceId];
    if (!srcSpec || !srcTr) continue;
    const poses = computeWorldPoses(doc.objects, transforms);
    const srcPose = poses.get(c.sourceId);
    if (!srcPose) continue;
    let targetWorldPos: Vec3 | null = null;
    if (c.targetId) {
      targetWorldPos = poses.get(c.targetId)?.position ?? null;
    }
    if (!targetWorldPos && c.targetPoint) {
      targetWorldPos = c.targetPoint;
    }
    if (!targetWorldPos) continue;
    const parentQuat = srcSpec.parentId ? poses.get(srcSpec.parentId)?.quaternion ?? QUAT_IDENTITY : QUAT_IDENTITY;
    srcTr.rotation = solveLookAtEuler({
      sourceWorldPos: srcPose.position,
      targetWorldPos,
      parentWorldQuat: parentQuat,
      restLocalEuler: srcTr.rotation,
      weight: w,
      maxYawDeg: c.maxYawDeg,
      maxPitchDeg: c.maxPitchDeg,
    });
  }

  // 3. 2-Bone Analytic IK + Contact Pin Constraints
  for (const c of constraints) {
    if (c.type !== 'twoBoneIk') continue;
    if (
      c.upperId.includes('::') ||
      c.lowerId.includes('::') ||
      c.endId.includes('::') ||
      c.targetId.includes('::')
    ) {
      continue;
    }
    const w = computeConstraintWeight(c.weight, c.activeRange, time, c.enabled);
    if (w <= 0) continue;
    const upperSpec = specById.get(c.upperId);
    const lowerSpec = specById.get(c.lowerId);
    const upperTr = transforms[c.upperId];
    const lowerTr = transforms[c.lowerId];
    if (!upperSpec || !lowerSpec || !upperTr || !lowerTr) continue;

    const poses = computeWorldPoses(doc.objects, transforms);
    const upperPose = poses.get(c.upperId);
    const lowerPose = poses.get(c.lowerId);
    const endPose = poses.get(c.endId);
    const targetPose = poses.get(c.targetId);
    if (!upperPose || !lowerPose || !endPose || !targetPose) continue;

    const targetWorldPos = c.targetOffset ? vec3Add(targetPose.position, c.targetOffset) : targetPose.position;
    const solved = solveTwoBoneIk({
      upperWorldPos: upperPose.position,
      lowerWorldPos: lowerPose.position,
      endWorldPos: endPose.position,
      targetWorldPos,
      poleHint: c.poleHint,
      weight: w,
    });

    const upperParentQuat = upperSpec.parentId ? poses.get(upperSpec.parentId)?.quaternion ?? QUAT_IDENTITY : QUAT_IDENTITY;
    upperTr.rotation = applyWorldDeltaQuatToLocalEuler(upperParentQuat, upperPose.quaternion, solved.upperDeltaWorldQuat);

    // Recompute world poses after upper rotation so lower applies cleanly in updated parent space
    const posesAfterUpper = computeWorldPoses(doc.objects, transforms);
    const lowerPoseAfter = posesAfterUpper.get(c.lowerId);
    const lowerParentQuat = lowerSpec.parentId ? posesAfterUpper.get(lowerSpec.parentId)?.quaternion ?? QUAT_IDENTITY : QUAT_IDENTITY;
    if (lowerPoseAfter) {
      lowerTr.rotation = applyWorldDeltaQuatToLocalEuler(lowerParentQuat, lowerPoseAfter.quaternion, solved.lowerDeltaWorldQuat);
    }
  }
}

export type {
  Scene3DConstraint,
  Scene3DLookAtConstraint,
  Scene3DSpringConstraint,
  Scene3DTwoBoneIkConstraint,
};
