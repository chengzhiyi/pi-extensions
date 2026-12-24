/**
 * Pure deterministic timeline evaluator for `.pi3d` scenes.
 * Identical results for live Three.js playback and frame-by-frame video rendering.
 * Supports per-keyframe easing (including `step` and exact cubic `bezier`),
 * Catmull-Rom camera splines, multi-camera cuts/blends, camera roll, morph weights,
 * reusable pose/expression presets, multi-clip GLB mixer blending, procedural micro-motions
 * (`breathe`, `autoBlink`), timeline event drivers, and deterministic constraints.
 */
import {
  evaluateSceneActingAt,
  type EvaluatedActingActorState,
} from './acting.ts';
import {
  evaluateCharacterAnimationAt,
  LENGTH_UNIT_TO_METERS,
  type EvaluatedAnimationFrame,
} from './animation.ts';
import {
  clamp,
  computeWorldPoses,
  evaluateAutoBlink,
  evaluateEventEnvelope,
  hashSeed,
  solveSceneObjectConstraints,
  vec3Scale,
  type SpringSampleInput,
} from './rig.ts';
import type {
  Scene3DCamera,
  Scene3DClipTrack,
  Scene3DDocument,
  Scene3DKeyframe,
  Scene3DKeyframeValue,
  Scene3DTrack,
  TrackEasing,
  Vec3,
} from './types.ts';

export interface EvaluatedObjectTransform {
  position: Vec3;
  rotation: Vec3;
  scale: Vec3;
  opacity: number;
}

export interface EvaluatedCameraState {
  position: Vec3;
  target: Vec3;
  fov: number;
  roll?: number;
  activeCameraId?: string;
  focusDistance?: number;
  aperture?: number;
}

export interface EvaluatedClipWeight {
  id: string;
  clip: string;
  weight: number;
  clipTime: number;
  loop: boolean;
}

export interface EvaluatedSceneFrame {
  time: number;
  camera: EvaluatedCameraState;
  objects: Record<string, EvaluatedObjectTransform>;
  /** Evaluated local offsets for GLB sub-nodes & bones, keyed by `"<objectId>::<subNodeName>"`. */
  subNodes: Record<string, EvaluatedObjectTransform>;
  /** Evaluated morph target weights `[0, 1]`, keyed by `"<objectId>::<meshName>#<morphName>"` or `"<objectId>::<morphName>"`. */
  morphWeights: Record<string, number>;
  /** Active preset weights evaluated at `time`. */
  activePresets: Record<string, number>;
  /** Event-driven visibility overrides keyed by targetId (`objectId` or `objectId::subNode`). */
  visibilityOverrides: Record<string, boolean>;
  /** Event-driven material emissiveIntensity overrides keyed by objectId. */
  emissiveIntensities: Record<string, number>;
  /** Event-driven light intensity overrides keyed by lightId. */
  lightIntensities: Record<string, number>;
  /** Evaluated displaySpace boundary crossing progress (`0..1`) keyed by actor objectId. */
  crossProgress: Record<string, number>;
  /** Evaluated displaySurface virtual hour of day (`0..24`) keyed by screen objectId. */
  displayTimeOfDay: Record<string, number>;
  /** Evaluated typewriter progress (`0..1`) keyed by `"<screenId>"` or `"<screenId>::<windowId>"`. */
  typingProgress: Record<string, number>;
  /** Evaluated declarative character acting & bipedal locomotion states keyed by objectId. */
  acting: Record<string, EvaluatedActingActorState>;
  /** Evaluated versioned character animation pipeline frame (present only when `scene.animation` is configured). */
  animation?: EvaluatedAnimationFrame;
}

/**
 * Solve 1D cubic Bezier curve `B_x(s) = u` for parameter `s in [0, 1]` and return `B_y(s)`.
 * Uses Newton-Raphson with guaranteed bisection fallback for monotonic CSS/animation curves.
 */
export function solveCubicBezier(u: number, x1: number, y1: number, x2: number, y2: number): number {
  const target = clamp(u, 0, 1);
  if (target <= 0) return 0;
  if (target >= 1) return 1;
  if (x1 === y1 && x2 === y2) return target;

  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;

  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;

  const sampleX = (s: number) => ((ax * s + bx) * s + cx) * s;
  const sampleDerivX = (s: number) => (3 * ax * s + 2 * bx) * s + cx;
  const sampleY = (s: number) => ((ay * s + by) * s + cy) * s;

  // Newton-Raphson iterations
  let s = target;
  for (let i = 0; i < 8; i++) {
    const err = sampleX(s) - target;
    if (Math.abs(err) < 1e-7) return sampleY(s);
    const d = sampleDerivX(s);
    if (Math.abs(d) < 1e-7) break;
    s = clamp(s - err / d, 0, 1);
  }

  // Bisection fallback for steep/flat tangents
  let lo = 0;
  let hi = 1;
  s = target;
  for (let i = 0; i < 24; i++) {
    const x = sampleX(s);
    if (Math.abs(x - target) < 1e-7) break;
    if (x < target) lo = s;
    else hi = s;
    s = 0.5 * (lo + hi);
  }
  return sampleY(s);
}

export function applyEasing(
  u: number,
  easing: TrackEasing = 'easeInOut',
  bezier?: [number, number, number, number],
): number {
  const t = clamp(u, 0, 1);
  switch (easing) {
    case 'step':
      return t >= 1 ? 1 : 0;
    case 'linear':
      return t;
    case 'easeIn':
      return t * t * t;
    case 'easeOut':
      return 1 - Math.pow(1 - t, 3);
    case 'bezier': {
      const b = bezier ?? [0.25, 0.1, 0.25, 1];
      return solveCubicBezier(t, b[0], b[1], b[2], b[3]);
    }
    case 'easeInOut':
    default:
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }
}

function catmullRom1D(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

export function sampleCatmullRomVec3(p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3, t: number): Vec3 {
  return [
    catmullRom1D(p0[0], p1[0], p2[0], p3[0], t),
    catmullRom1D(p0[1], p1[1], p2[1], p3[1], t),
    catmullRom1D(p0[2], p1[2], p2[2], p3[2], t),
  ];
}

function cloneKeyframeValue(v: Scene3DKeyframeValue): Scene3DKeyframeValue {
  if (Array.isArray(v)) return [...v] as Vec3;
  if (v && typeof v === 'object') return { ...v };
  return v;
}

interface SampledSegment {
  a: Scene3DKeyframe;
  b: Scene3DKeyframe;
  easing: TrackEasing;
  alpha: number;
  index: number;
}

function findSegment(track: Scene3DTrack, time: number): SampledSegment | null {
  const kfs = track.keyframes;
  if (kfs.length < 2) return null;
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i]!;
    const b = kfs[i + 1]!;
    if (time >= a.time && time <= b.time) {
      const span = Math.max(1e-6, b.time - a.time);
      const u = (time - a.time) / span;
      const segEasing = a.easing ?? track.easing ?? 'easeInOut';
      const segBezier = a.bezier ?? track.bezier;
      const alpha = applyEasing(u, segEasing, segBezier);
      return { a, b, easing: segEasing, alpha, index: i };
    }
  }
  return null;
}

function sampleKeyframes(
  track: Scene3DTrack,
  time: number,
  useCatmullRom = false,
): Scene3DKeyframeValue {
  const keyframes = track.keyframes;
  if (keyframes.length === 1 || time <= keyframes[0]!.time) {
    return cloneKeyframeValue(keyframes[0]!.value);
  }
  const last = keyframes[keyframes.length - 1]!;
  if (time >= last.time) {
    return cloneKeyframeValue(last.value);
  }

  const seg = findSegment(track, time);
  if (!seg) return cloneKeyframeValue(last.value);
  const { a, b, easing, alpha, index } = seg;

  if (easing === 'step') {
    return cloneKeyframeValue(time >= b.time ? b.value : a.value);
  }

  if (Array.isArray(a.value) && Array.isArray(b.value)) {
    if (useCatmullRom && keyframes.length >= 3) {
      const p0 = keyframes[Math.max(0, index - 1)]!.value;
      const p3 = keyframes[Math.min(keyframes.length - 1, index + 2)]!.value;
      if (Array.isArray(p0) && Array.isArray(p3)) {
        return sampleCatmullRomVec3(p0, a.value, b.value, p3, alpha);
      }
    }
    return [
      a.value[0] + (b.value[0] - a.value[0]) * alpha,
      a.value[1] + (b.value[1] - a.value[1]) * alpha,
      a.value[2] + (b.value[2] - a.value[2]) * alpha,
    ];
  }

  if (typeof a.value === 'number' && typeof b.value === 'number') {
    return a.value + (b.value - a.value) * alpha;
  }

  return cloneKeyframeValue(alpha >= 1 ? b.value : a.value);
}

/**
 * Deterministically map timeline seconds to an embedded GLB AnimationClip timestamp.
 * Handles negative playback `speed` cleanly by wrapping modulo `clipDuration` (when looping)
 * or counting backward from `clipDuration` down to `0` (when non-looping).
 */
export function evaluateGlbClipTime(
  timeSeconds: number,
  clipDuration: number,
  speed = 1,
  startOffset = 0,
  loop = true,
): number {
  if (!(clipDuration > 0)) return 0;
  const raw = (timeSeconds + startOffset) * speed;
  if (loop) {
    const wrapped = ((raw % clipDuration) + clipDuration) % clipDuration;
    return wrapped === 0 ? 0 : wrapped;
  }
  if (speed < 0) {
    const rev = clipDuration + raw;
    const clamped = Math.max(0, Math.min(clipDuration, rev));
    return clamped === 0 ? 0 : clamped;
  }
  const clamped = Math.max(0, Math.min(clipDuration, raw));
  return clamped === 0 ? 0 : clamped;
}

/**
 * Deterministically evaluate active multi-clip GLB tracks and envelope weights (`fadeIn`/`fadeOut`)
 * for a given object at `timeSeconds`.
 */
export function evaluateClipTracksAt(
  clipTracks: readonly Scene3DClipTrack[] | undefined,
  objectId: string,
  timeSeconds: number,
  clipDurations: Record<string, number> = {},
): EvaluatedClipWeight[] {
  if (!clipTracks || clipTracks.length === 0) return [];
  const active: EvaluatedClipWeight[] = [];

  for (const ct of clipTracks) {
    if (ct.muted || ct.objectId !== objectId) continue;
    const localT = timeSeconds - ct.startTime;
    if (localT < 0) continue;

    const speed = ct.speed ?? 1;
    const loop = ct.loop !== false;
    const clipDur = Math.max(1e-4, clipDurations[ct.clip] ?? ct.duration ?? 1);
    const naturalDur = loop ? Infinity : clipDur / Math.max(0.01, Math.abs(speed));
    const endT = ct.duration !== undefined ? ct.duration : naturalDur;

    if (localT > endT + 1e-6) continue;

    const fadeIn = Math.max(0, ct.fadeIn ?? 0);
    const fadeOut = Math.max(0, ct.fadeOut ?? 0);
    let envIn = 1;
    if (fadeIn > 0 && localT < fadeIn) {
      envIn = clamp(localT / fadeIn, 0, 1);
    }
    let envOut = 1;
    if (Number.isFinite(endT) && fadeOut > 0 && localT > endT - fadeOut) {
      envOut = clamp((endT - localT) / fadeOut, 0, 1);
    }

    const weight = clamp((ct.weight ?? 1) * envIn * envOut, 0, 1);
    if (weight <= 1e-5) continue;

    const clipTime = evaluateGlbClipTime(localT, clipDur, speed, 0, loop);
    active.push({ id: ct.id, clip: ct.clip, weight, clipTime, loop });
  }

  return active;
}

function resolveNamedCamera(scene: Scene3DDocument, cameraId: string): Scene3DCamera {
  if (cameraId === '__main__' || cameraId === 'main') return scene.camera;
  return scene.cameras[cameraId] ?? scene.camera;
}

function toPresetWeightMap(val: Scene3DKeyframeValue): Record<string, number> {
  if (typeof val === 'string') return { [val]: 1 };
  if (val && typeof val === 'object' && !Array.isArray(val)) return { ...val };
  return {};
}

function evaluatePresetWeights(track: Scene3DTrack, time: number): Record<string, number> {
  const kfs = track.keyframes;
  if (kfs.length === 0) return {};
  if (kfs.length === 1 || time <= kfs[0]!.time) {
    return toPresetWeightMap(kfs[0]!.value);
  }
  const last = kfs[kfs.length - 1]!;
  if (time >= last.time) {
    return toPresetWeightMap(last.value);
  }
  const seg = findSegment(track, time);
  if (!seg) return toPresetWeightMap(last.value);
  const mapA = toPresetWeightMap(seg.a.value);
  if (seg.easing === 'step') {
    return time >= seg.b.time ? toPresetWeightMap(seg.b.value) : mapA;
  }
  const mapB = toPresetWeightMap(seg.b.value);
  const out: Record<string, number> = {};
  const keys = new Set([...Object.keys(mapA), ...Object.keys(mapB)]);
  for (const k of keys) {
    const wa = mapA[k] ?? 0;
    const wb = mapB[k] ?? 0;
    const w = wa + (wb - wa) * seg.alpha;
    if (w > 1e-5) out[k] = clamp(w, 0, 1);
  }
  return out;
}

function normalizeMorphTargetKey(objectId: string, morphKey: string): string {
  if (morphKey.includes('::')) return morphKey;
  return `${objectId}::${morphKey}`;
}

function hasManualBlinkOverrideAt(
  scene: Scene3DDocument,
  targetId: string,
  morphName: string | undefined,
  time: number,
): boolean {
  const targetMorphKey = morphName
    ? normalizeMorphTargetKey(targetId.split('::')[0]!, morphName)
    : targetId.includes('#')
      ? targetId
      : null;

  for (const track of scene.timeline.tracks) {
    if (track.muted || track.keyframes.length === 0) continue;
    const firstT = track.keyframes[0]!.time;
    const lastT = track.keyframes[track.keyframes.length - 1]!.time;
    if (time < firstT - 1e-6 || time > lastT + 1e-6) continue;

    if (track.property === 'morphWeight') {
      if (targetMorphKey && (track.targetId === targetMorphKey || track.targetId.endsWith(`#${morphName}`))) {
        return true;
      }
      if (track.targetId.startsWith(`${targetId.split('::')[0]}::`) && /blink/i.test(track.targetId)) {
        return true;
      }
    }
    if (track.property === 'scale' && track.targetId === targetId) {
      return true;
    }
  }
  return false;
}

function evaluateSceneCore(
  scene: Scene3DDocument,
  rawTime: number,
  skipConstraints: boolean,
): EvaluatedSceneFrame {
  const duration = Math.max(0.5, scene.timeline.duration || 6);
  const time = scene.timeline.loop
    ? ((rawTime % duration) + duration) % duration
    : Math.max(0, Math.min(duration, rawTime));

  const camera: EvaluatedCameraState = {
    position: [...scene.camera.position],
    target: [...scene.camera.target],
    fov: scene.camera.fov,
    roll: 0,
    activeCameraId: '__main__',
    ...(scene.render?.dof?.focusDistance !== undefined ? { focusDistance: scene.render.dof.focusDistance } : {}),
    ...(scene.render?.dof?.aperture !== undefined ? { aperture: scene.render.dof.aperture } : {}),
  };

  const objects: Record<string, EvaluatedObjectTransform> = {};
  const subNodes: Record<string, EvaluatedObjectTransform> = {};
  const morphWeights: Record<string, number> = {};
  const activePresets: Record<string, number> = {};
  const visibilityOverrides: Record<string, boolean> = {};
  const emissiveIntensities: Record<string, number> = {};
  const lightIntensities: Record<string, number> = {};
  const crossProgress: Record<string, number> = {};
  const displayTimeOfDay: Record<string, number> = {};
  const typingProgress: Record<string, number> = {};
  const objSpecById = new Map<string, (typeof scene.objects)[number]>();
  const lightSpecById = new Map<string, (typeof scene.lights)[number]>();
  for (const light of scene.lights) lightSpecById.set(light.id, light);

  for (const obj of scene.objects) {
    objSpecById.set(obj.id, obj);
    if (obj.displaySpace) {
      crossProgress[obj.id] =
        obj.displaySpace.crossProgress !== undefined
          ? clamp(obj.displaySpace.crossProgress, 0, 1)
          : obj.displaySpace.mode === 'outside'
            ? 1
            : 0;
    }
    if (obj.displaySurface?.timeOfDay !== undefined) {
      displayTimeOfDay[obj.id] = obj.displaySurface.timeOfDay;
    }
    objects[obj.id] = {
      position: [...obj.position],
      rotation: [...obj.rotation],
      scale: [...obj.scale],
      opacity: obj.material?.opacity ?? 1,
    };
    if (obj.subNodeOverrides) {
      for (const [subName, ov] of Object.entries(obj.subNodeOverrides)) {
        subNodes[`${obj.id}::${subName}`] = {
          position: ov.position ? [...ov.position] : [0, 0, 0],
          rotation: ov.rotation ? [...ov.rotation] : [0, 0, 0],
          scale: ov.scale ? [...ov.scale] : [1, 1, 1],
          opacity: 1,
        };
      }
    }
    if (obj.morphOverrides) {
      for (const [morphKey, weight] of Object.entries(obj.morphOverrides)) {
        morphWeights[normalizeMorphTargetKey(obj.id, morphKey)] = clamp(weight, 0, 1);
      }
    }
  }

  const ensureSubNodeTarget = (targetId: string): EvaluatedObjectTransform | null => {
    const sep = targetId.indexOf('::');
    if (sep <= 0) return null;
    const objId = targetId.slice(0, sep);
    if (!objects[objId]) return null;
    if (!subNodes[targetId]) {
      subNodes[targetId] = {
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        opacity: 1,
      };
    }
    return subNodes[targetId]!;
  };

  const applyPresetWeightMap = (weightMap: Record<string, number>) => {
    const entries: Array<{ name: string; preset: NonNullable<Scene3DDocument['presets']>[string]; weight: number }> = [];
    for (const [name, rawW] of Object.entries(weightMap)) {
      const preset = scene.presets?.[name];
      const w = clamp(rawW, 0, 1);
      if (preset && w > 1e-5) {
        entries.push({ name, preset, weight: w });
        activePresets[name] = clamp((activePresets[name] ?? 0) + w, 0, 1);
      }
    }
    if (entries.length === 0) return;

    // 1. Camera weighted blend (if any preset defines camera & camera is unlocked)
    if (!scene.camera.locked && !scene.humanEdits.cameraLocked) {
      let camW = 0;
      let px = 0, py = 0, pz = 0;
      let tx = 0, ty = 0, tz = 0;
      let fovSum = 0;
      for (const { preset, weight } of entries) {
        if (!preset.camera) continue;
        camW += weight;
        px += preset.camera.position[0] * weight;
        py += preset.camera.position[1] * weight;
        pz += preset.camera.position[2] * weight;
        tx += preset.camera.target[0] * weight;
        ty += preset.camera.target[1] * weight;
        tz += preset.camera.target[2] * weight;
        fovSum += preset.camera.fov * weight;
      }
      if (camW > 1e-5) {
        const norm = camW > 1 ? 1 / camW : 1;
        const effW = Math.min(1, camW);
        const rem = 1 - effW;
        camera.position = [
          camera.position[0] * rem + px * norm,
          camera.position[1] * rem + py * norm,
          camera.position[2] * rem + pz * norm,
        ];
        camera.target = [
          camera.target[0] * rem + tx * norm,
          camera.target[1] * rem + ty * norm,
          camera.target[2] * rem + tz * norm,
        ];
        camera.fov = camera.fov * rem + fovSum * norm;
      }
    }

    // 2. Collect union of all target keys & morph keys for commutative weighted blending
    const targetKeys = new Set<string>();
    const morphAcc = new Map<string, { wSum: number; vSum: number }>();

    for (const { preset, weight } of entries) {
      for (const [targetKey, pt] of Object.entries(preset.targets)) {
        targetKeys.add(targetKey);
        if (pt.morphs) {
          const rootObjId = targetKey.split('::')[0]!;
          for (const [mKey, mVal] of Object.entries(pt.morphs)) {
            const fullKey = normalizeMorphTargetKey(rootObjId, mKey);
            const acc = morphAcc.get(fullKey) ?? { wSum: 0, vSum: 0 };
            acc.wSum += weight;
            acc.vSum += mVal * weight;
            morphAcc.set(fullKey, acc);
          }
        }
      }
    }

    for (const targetKey of targetKeys) {
      const target = objects[targetKey] ?? ensureSubNodeTarget(targetKey);
      if (!target) continue;
      const isSub = targetKey.includes('::');
      let posW = 0, posX = 0, posY = 0, posZ = 0;
      let rotW = 0, rotX = 0, rotY = 0, rotZ = 0;
      let sclW = 0, sclX = 0, sclY = 0, sclZ = 0;

      for (const { preset, weight } of entries) {
        const pt = preset.targets[targetKey];
        if (!pt) continue;
        if (pt.position) {
          posW += weight;
          posX += pt.position[0] * weight;
          posY += pt.position[1] * weight;
          posZ += pt.position[2] * weight;
        }
        if (pt.rotation) {
          rotW += weight;
          rotX += pt.rotation[0] * weight;
          rotY += pt.rotation[1] * weight;
          rotZ += pt.rotation[2] * weight;
        }
        if (pt.scale) {
          sclW += weight;
          sclX += pt.scale[0] * weight;
          sclY += pt.scale[1] * weight;
          sclZ += pt.scale[2] * weight;
        }
      }

      if (posW > 1e-5) {
        const norm = posW > 1 ? 1 / posW : 1;
        const rem = 1 - Math.min(1, posW);
        target.position = isSub
          ? [target.position[0] + posX * norm, target.position[1] + posY * norm, target.position[2] + posZ * norm]
          : [
              target.position[0] * rem + posX * norm,
              target.position[1] * rem + posY * norm,
              target.position[2] * rem + posZ * norm,
            ];
      }
      if (rotW > 1e-5) {
        const norm = rotW > 1 ? 1 / rotW : 1;
        const rem = 1 - Math.min(1, rotW);
        target.rotation = isSub
          ? [target.rotation[0] + rotX * norm, target.rotation[1] + rotY * norm, target.rotation[2] + rotZ * norm]
          : [
              target.rotation[0] * rem + rotX * norm,
              target.rotation[1] * rem + rotY * norm,
              target.rotation[2] * rem + rotZ * norm,
            ];
      }
      if (sclW > 1e-5) {
        const norm = sclW > 1 ? 1 / sclW : 1;
        const rem = 1 - Math.min(1, sclW);
        target.scale = [
          target.scale[0] * rem + sclX * norm,
          target.scale[1] * rem + sclY * norm,
          target.scale[2] * rem + sclZ * norm,
        ];
      }
    }

    for (const [fullKey, acc] of morphAcc) {
      const base = morphWeights[fullKey] ?? 0;
      const norm = acc.wSum > 1 ? 1 / acc.wSum : 1;
      const rem = 1 - Math.min(1, acc.wSum);
      morphWeights[fullKey] = clamp(base * rem + acc.vSum * norm, 0, 1);
    }
  };

  // Pass 1: Evaluate `activeCamera` tracks first so cameraPosition/Target/Fov tracks can refine on top
  const cameraLocked = Boolean(scene.camera.locked || scene.humanEdits.cameraLocked);
  if (!cameraLocked) {
    for (const track of scene.timeline.tracks) {
      if (track.muted || track.property !== 'activeCamera' || track.keyframes.length === 0) continue;
      const kfs = track.keyframes;
      if (kfs.length === 1 || time <= kfs[0]!.time) {
        const camId = String(kfs[0]!.value);
        const cam = resolveNamedCamera(scene, camId);
        camera.position = [...cam.position];
        camera.target = [...cam.target];
        camera.fov = cam.fov;
        camera.activeCameraId = camId;
      } else if (time >= kfs[kfs.length - 1]!.time) {
        const camId = String(kfs[kfs.length - 1]!.value);
        const cam = resolveNamedCamera(scene, camId);
        camera.position = [...cam.position];
        camera.target = [...cam.target];
        camera.fov = cam.fov;
        camera.activeCameraId = camId;
      } else {
        const seg = findSegment(track, time);
        if (seg) {
          const idA = String(seg.a.value);
          const idB = String(seg.b.value);
          const camA = resolveNamedCamera(scene, idA);
          if (seg.easing === 'step') {
            const chosenId = time >= seg.b.time ? idB : idA;
            const chosen = resolveNamedCamera(scene, chosenId);
            camera.position = [...chosen.position];
            camera.target = [...chosen.target];
            camera.fov = chosen.fov;
            camera.activeCameraId = chosenId;
          } else {
            const camB = resolveNamedCamera(scene, idB);
            const alpha = seg.alpha;
            camera.position = [
              camA.position[0] + (camB.position[0] - camA.position[0]) * alpha,
              camA.position[1] + (camB.position[1] - camA.position[1]) * alpha,
              camA.position[2] + (camB.position[2] - camA.position[2]) * alpha,
            ];
            camera.target = [
              camA.target[0] + (camB.target[0] - camA.target[0]) * alpha,
              camA.target[1] + (camB.target[1] - camA.target[1]) * alpha,
              camA.target[2] + (camB.target[2] - camA.target[2]) * alpha,
            ];
            camera.fov = camA.fov + (camB.fov - camA.fov) * alpha;
            camera.activeCameraId = alpha < 0.5 ? idA : idB;
          }
        }
      }
    }
  }

  // Pass 2: Evaluate `preset` tracks before explicit per-node tracks so keyframe tracks override presets cleanly
  for (const track of scene.timeline.tracks) {
    if (track.muted || track.property !== 'preset' || track.keyframes.length === 0) continue;
    const weights = evaluatePresetWeights(track, time);
    applyPresetWeightMap(weights);
  }

  // Pass 3: Apply keyframe tracks (respecting track mute & camera lock)
  for (const track of scene.timeline.tracks) {
    if (track.muted || track.keyframes.length === 0) continue;
    if (track.property === 'activeCamera' || track.property === 'preset') continue;

    const useSpline =
      (track.property === 'cameraPosition' || track.property === 'cameraTarget') &&
      (track.cameraPathMode === 'catmullRom' ||
        (track.cameraPathMode === undefined && scene.timeline.cameraPathMode === 'catmullRom'));
    const sampled = sampleKeyframes(track, time, useSpline);

    if (track.targetId === '__camera__') {
      if (cameraLocked) continue;
      if (track.property === 'cameraPosition' && Array.isArray(sampled)) camera.position = sampled;
      else if (track.property === 'cameraTarget' && Array.isArray(sampled)) camera.target = sampled;
      else if (track.property === 'cameraFov' && typeof sampled === 'number') camera.fov = sampled;
      else if (track.property === 'cameraRoll' && typeof sampled === 'number') camera.roll = sampled;
      else if (track.property === 'cameraFocusDistance' && typeof sampled === 'number') camera.focusDistance = sampled;
      else if (track.property === 'cameraAperture' && typeof sampled === 'number') camera.aperture = sampled;
      continue;
    }

    if (track.property === 'morphWeight' && typeof sampled === 'number') {
      morphWeights[track.targetId] = clamp(sampled, 0, 1);
      continue;
    }
    if (track.property === 'crossProgress' && typeof sampled === 'number') {
      crossProgress[track.targetId] = clamp(sampled, 0, 1);
      continue;
    }
    if (track.property === 'displayTimeOfDay' && typeof sampled === 'number') {
      displayTimeOfDay[track.targetId] = ((sampled % 24) + 24) % 24;
      continue;
    }
    if (track.property === 'typingProgress' && typeof sampled === 'number') {
      typingProgress[track.targetId] = clamp(sampled, 0, 1);
      continue;
    }

    const target = objects[track.targetId] ?? ensureSubNodeTarget(track.targetId);
    if (!target) continue;
    if (track.property === 'position' && Array.isArray(sampled)) target.position = sampled;
    else if (track.property === 'rotation' && Array.isArray(sampled)) target.rotation = sampled;
    else if (track.property === 'scale' && Array.isArray(sampled)) target.scale = sampled;
    else if (track.property === 'opacity' && typeof sampled === 'number') target.opacity = clamp(sampled, 0, 1);
  }

  // Pass 4: Apply declarative ambient motions & procedural micro-motions (`breathe`, `autoBlink`)
  for (const motion of scene.timeline.ambientMotions) {
    const speed = motion.speed ?? 1;
    const amp = motion.amplitude ?? (motion.kind === 'pulse' ? 0.08 : motion.kind === 'breathe' ? 0.03 : motion.kind === 'autoBlink' ? 1 : 0.25);
    const axisIdx = motion.axis === 'x' ? 0 : motion.axis === 'z' ? 2 : 1;

    if (motion.kind === 'autoBlink') {
      if (hasManualBlinkOverrideAt(scene, motion.targetId, motion.morphName, time)) {
        continue;
      }
      const blink = evaluateAutoBlink(time, {
        seed: motion.seed ?? hashSeed(`${motion.id}:${motion.targetId}`),
        interval: motion.interval,
        blinkDuration: motion.blinkDuration,
        speed,
        amplitude: amp,
      });
      if (blink > 1e-4) {
        if (motion.morphName || motion.targetId.includes('#')) {
          const morphKey = motion.morphName
            ? normalizeMorphTargetKey(motion.targetId.split('::')[0]!, motion.morphName)
            : motion.targetId;
          morphWeights[morphKey] = clamp(Math.max(morphWeights[morphKey] ?? 0, blink), 0, 1);
        } else {
          const target = objects[motion.targetId] ?? ensureSubNodeTarget(motion.targetId);
          if (target) {
            target.scale = [target.scale[0], target.scale[1] * Math.max(0.08, 1 - blink * 0.92), target.scale[2]];
          }
        }
      }
      continue;
    }

    const target = objects[motion.targetId] ?? ensureSubNodeTarget(motion.targetId);
    if (!target) continue;

    if (motion.kind === 'float') {
      target.position[axisIdx] += Math.sin((time * speed * Math.PI * 2) / duration * 2) * amp;
    } else if (motion.kind === 'spin') {
      target.rotation[axisIdx] += time * speed;
    } else if (motion.kind === 'orbit') {
      const angle = time * speed;
      const radius = Math.hypot(target.position[0], target.position[2]) || Math.max(1, amp);
      const baseAngle = Math.atan2(target.position[2], target.position[0]);
      target.position[0] = Math.cos(baseAngle + angle) * radius;
      target.position[2] = Math.sin(baseAngle + angle) * radius;
    } else if (motion.kind === 'pulse') {
      const factor = 1 + Math.sin((time * speed * Math.PI * 2) / duration * 2) * amp;
      target.scale = [target.scale[0] * factor, target.scale[1] * factor, target.scale[2] * factor];
    } else if (motion.kind === 'breathe') {
      const s = Math.sin(time * speed * Math.PI * 0.5);
      target.scale = [
        target.scale[0] * (1 + s * amp * 0.4),
        target.scale[1] * (1 + s * amp),
        target.scale[2] * (1 + s * amp * 0.6),
      ];
      target.rotation[0] += s * amp * 0.35;
      target.position[1] += Math.max(0, s) * amp * 0.15;
    }
  }

  // Pass 5: Apply Timeline Events / Drivers (single event timestamp shifts all coupled impulses/state flips)
  if (scene.timeline.events && scene.timeline.events.length > 0) {
    for (const ev of scene.timeline.events) {
      for (const act of ev.actions) {
        const env = evaluateEventEnvelope(time, ev.time, act.attackSec ?? 0, act.holdSec, act.releaseSec);
        if (env <= 1e-5) continue;

        if (act.property === 'preset' && typeof act.value === 'string') {
          applyPresetWeightMap({ [act.value]: env });
          continue;
        }
        if (act.property === 'activeCamera' && typeof act.value === 'string' && !cameraLocked && env >= 0.5) {
          const cam = resolveNamedCamera(scene, act.value);
          camera.position = [...cam.position];
          camera.target = [...cam.target];
          camera.fov = cam.fov;
          camera.activeCameraId = act.value;
          continue;
        }
        if (act.property === 'visible' && typeof act.value === 'boolean') {
          if (env >= 0.5) visibilityOverrides[act.targetId] = act.value;
          continue;
        }
        if (act.property === 'morphWeight') {
          const prev = morphWeights[act.targetId] ?? 0;
          if (typeof act.delta === 'number') {
            morphWeights[act.targetId] = clamp(prev + act.delta * env, 0, 1);
          } else if (typeof act.value === 'number') {
            morphWeights[act.targetId] = clamp(prev + (act.value - prev) * env, 0, 1);
          }
          continue;
        }
        if (act.property === 'emissiveIntensity') {
          const objSpec = objSpecById.get(act.targetId);
          if (!objSpec) continue;
          const prev = emissiveIntensities[act.targetId] ?? objSpec.material?.emissiveIntensity ?? 0;
          if (typeof act.delta === 'number') {
            emissiveIntensities[act.targetId] = clamp(prev + act.delta * env, 0, 10);
          } else if (typeof act.value === 'number') {
            emissiveIntensities[act.targetId] = clamp(prev + (act.value - prev) * env, 0, 10);
          }
          continue;
        }
        if (act.property === 'intensity') {
          const lightSpec = lightSpecById.get(act.targetId);
          if (!lightSpec) continue;
          const prev = lightIntensities[act.targetId] ?? lightSpec.intensity;
          if (typeof act.delta === 'number') {
            lightIntensities[act.targetId] = clamp(prev + act.delta * env, 0, 20);
          } else if (typeof act.value === 'number') {
            lightIntensities[act.targetId] = clamp(prev + (act.value - prev) * env, 0, 20);
          }
          continue;
        }
        if (act.property === 'crossProgress') {
          const prev = crossProgress[act.targetId] ?? 0;
          if (typeof act.delta === 'number') {
            crossProgress[act.targetId] = clamp(prev + act.delta * env, 0, 1);
          } else if (typeof act.value === 'number') {
            crossProgress[act.targetId] = clamp(prev + (act.value - prev) * env, 0, 1);
          }
          continue;
        }
        if (act.property === 'displayTimeOfDay') {
          const prev = displayTimeOfDay[act.targetId] ?? 12;
          if (typeof act.delta === 'number') {
            displayTimeOfDay[act.targetId] = ((prev + act.delta * env) % 24 + 24) % 24;
          } else if (typeof act.value === 'number') {
            displayTimeOfDay[act.targetId] = ((prev + (act.value - prev) * env) % 24 + 24) % 24;
          }
          continue;
        }
        if (act.property === 'typingProgress') {
          const prev = typingProgress[act.targetId] ?? 0;
          if (typeof act.delta === 'number') {
            typingProgress[act.targetId] = clamp(prev + act.delta * env, 0, 1);
          } else if (typeof act.value === 'number') {
            typingProgress[act.targetId] = clamp(prev + (act.value - prev) * env, 0, 1);
          }
          continue;
        }

        const target = objects[act.targetId] ?? ensureSubNodeTarget(act.targetId);
        if (!target) continue;

        if (act.property === 'position') {
          if (Array.isArray(act.delta)) {
            target.position = [
              target.position[0] + act.delta[0] * env,
              target.position[1] + act.delta[1] * env,
              target.position[2] + act.delta[2] * env,
            ];
          } else if (Array.isArray(act.value)) {
            target.position = [
              target.position[0] + (act.value[0] - target.position[0]) * env,
              target.position[1] + (act.value[1] - target.position[1]) * env,
              target.position[2] + (act.value[2] - target.position[2]) * env,
            ];
          }
        } else if (act.property === 'rotation') {
          if (Array.isArray(act.delta)) {
            target.rotation = [
              target.rotation[0] + act.delta[0] * env,
              target.rotation[1] + act.delta[1] * env,
              target.rotation[2] + act.delta[2] * env,
            ];
          } else if (Array.isArray(act.value)) {
            target.rotation = [
              target.rotation[0] + (act.value[0] - target.rotation[0]) * env,
              target.rotation[1] + (act.value[1] - target.rotation[1]) * env,
              target.rotation[2] + (act.value[2] - target.rotation[2]) * env,
            ];
          }
        } else if (act.property === 'scale') {
          if (Array.isArray(act.delta)) {
            target.scale = [
              target.scale[0] + act.delta[0] * env,
              target.scale[1] + act.delta[1] * env,
              target.scale[2] + act.delta[2] * env,
            ];
          } else if (Array.isArray(act.value)) {
            target.scale = [
              target.scale[0] + (act.value[0] - target.scale[0]) * env,
              target.scale[1] + (act.value[1] - target.scale[1]) * env,
              target.scale[2] + (act.value[2] - target.scale[2]) * env,
            ];
          }
        } else if (act.property === 'opacity') {
          if (typeof act.delta === 'number') {
            target.opacity = clamp(target.opacity + act.delta * env, 0, 1);
          } else if (typeof act.value === 'number') {
            target.opacity = clamp(target.opacity + (act.value - target.opacity) * env, 0, 1);
          }
        }
      }
    }
  }

  // Pass 5b: Evaluate declarative character acting & bipedal locomotion (`scene.characters` / `scene.acting`)
  const acting = evaluateSceneActingAt(scene.characters, scene.acting, time);
  const profileByObjId = new Map<string, NonNullable<Scene3DDocument['characters']>[number]>();
  for (const ch of scene.characters ?? []) {
    profileByObjId.set(ch.objectId, ch);
  }
  for (const [objId, actorState] of Object.entries(acting)) {
    const objTr = objects[objId];
    if (objTr && actorState.locomotion) {
      objTr.position = [...actorState.locomotion.rootPosition] as Vec3;
      objTr.rotation = [...actorState.locomotion.rootRotation] as Vec3;
    }
    const profile = profileByObjId.get(objId);
    for (const [partKey, offset] of Object.entries(actorState.partOffsets)) {
      const mapped = profile?.channels?.[partKey] ?? `${objId}::${partKey}`;
      const subTarget = ensureSubNodeTarget(mapped);
      if (subTarget) {
        subTarget.position = [
          subTarget.position[0] + offset.position[0],
          subTarget.position[1] + offset.position[1],
          subTarget.position[2] + offset.position[2],
        ];
        subTarget.rotation = [
          subTarget.rotation[0] + offset.rotation[0],
          subTarget.rotation[1] + offset.rotation[1],
          subTarget.rotation[2] + offset.rotation[2],
        ];
        subTarget.scale = [
          subTarget.scale[0] * offset.scale[0],
          subTarget.scale[1] * offset.scale[1],
          subTarget.scale[2] * offset.scale[2],
        ];
      }
    }
    for (const [morphKey, weight] of Object.entries(actorState.morphWeights)) {
      const fullKey = normalizeMorphTargetKey(objId, morphKey);
      morphWeights[fullKey] = clamp(Math.max(morphWeights[fullKey] ?? 0, weight), 0, 1);
    }
  }

  // Pass 5c: Evaluate versioned character animation pipeline (`scene.animation`, Stages 0 -> 1 -> 2)
  let animationFrame: EvaluatedAnimationFrame | undefined;
  if (!skipConstraints && scene.animation) {
    const unitScale = LENGTH_UNIT_TO_METERS[scene.animation.space?.lengthUnit] ?? 1;
    const prePoses = computeWorldPoses(scene.objects, objects);
    const preTargetsM: Record<string, Vec3> = {};
    for (const [objId, pose] of prePoses) {
      preTargetsM[objId] = vec3Scale(pose.position, unitScale);
    }
    animationFrame = evaluateCharacterAnimationAt(
      scene,
      {
        timeSec: time,
        fps: scene.animation.timebase?.fps ?? scene.timeline.fps,
        traceStages: false,
      },
      preTargetsM,
    );
    if (animationFrame.ok && animationFrame.unitScaleToMeters > 0) {
      const invScale = 1 / animationFrame.unitScaleToMeters;
      for (const rigEval of Object.values(animationFrame.rigs)) {
        for (const joint of Object.values(rigEval.joints)) {
          if (!joint.sceneObjectId) continue;
          const tr = objects[joint.sceneObjectId];
          if (!tr) continue;
          tr.position = vec3Scale(joint.localPositionM, invScale);
          tr.rotation = [joint.localRotation[0], joint.localRotation[1], joint.localRotation[2]];
        }
      }
    }
  }

  // Pass 6: Solve deterministic scene-object constraints (`spring`, `lookAt`, `twoBoneIk`)
  if (!skipConstraints && scene.constraints && scene.constraints.length > 0) {
    const sampleDrive = (objectId: string, t: number): SpringSampleInput => {
      const f = evaluateSceneCore(scene, t, true);
      const tr = f.objects[objectId];
      return tr ? { position: tr.position, rotation: tr.rotation } : { position: [0, 0, 0], rotation: [0, 0, 0] };
    };
    solveSceneObjectConstraints(scene, time, objects, sampleDrive);
  }

  return {
    time,
    camera,
    objects,
    subNodes,
    morphWeights,
    activePresets,
    visibilityOverrides,
    emissiveIntensities,
    lightIntensities,
    crossProgress,
    displayTimeOfDay,
    typingProgress,
    acting,
    ...(animationFrame ? { animation: animationFrame } : {}),
  };
}

export function evaluateSceneBaseAt(scene: Scene3DDocument, rawTime: number): EvaluatedSceneFrame {
  return evaluateSceneCore(scene, rawTime, true);
}

export function evaluateSceneAt(scene: Scene3DDocument, rawTime: number): EvaluatedSceneFrame {
  return evaluateSceneCore(scene, rawTime, false);
}
