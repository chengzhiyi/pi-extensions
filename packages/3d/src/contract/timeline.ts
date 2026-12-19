/**
 * Pure deterministic timeline evaluator for `.pi3d` scenes.
 * Identical results for live Three.js playback and frame-by-frame video rendering.
 */
import type {
  Scene3DDocument,
  Scene3DKeyframe,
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
  focusDistance?: number;
  aperture?: number;
}

export interface EvaluatedSceneFrame {
  time: number;
  camera: EvaluatedCameraState;
  objects: Record<string, EvaluatedObjectTransform>;
  /** Evaluated local offsets for GLB sub-nodes, keyed by `"<objectId>::<subNodeName>"`. */
  subNodes: Record<string, EvaluatedObjectTransform>;
}

export function applyEasing(u: number, easing: TrackEasing = 'easeInOut'): number {
  const t = Math.max(0, Math.min(1, u));
  switch (easing) {
    case 'linear':
      return t;
    case 'easeIn':
      return t * t * t;
    case 'easeOut':
      return 1 - Math.pow(1 - t, 3);
    case 'easeInOut':
    default:
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }
}

function sampleKeyframes(keyframes: Scene3DKeyframe[], time: number, easing: TrackEasing = 'easeInOut'): Vec3 | number {
  if (keyframes.length === 1 || time <= keyframes[0]!.time) {
    const v = keyframes[0]!.value;
    return Array.isArray(v) ? ([...v] as Vec3) : v;
  }
  const last = keyframes[keyframes.length - 1]!;
  if (time >= last.time) {
    return Array.isArray(last.value) ? ([...last.value] as Vec3) : last.value;
  }

  for (let i = 0; i < keyframes.length - 1; i++) {
    const a = keyframes[i]!;
    const b = keyframes[i + 1]!;
    if (time >= a.time && time <= b.time) {
      const span = Math.max(1e-6, b.time - a.time);
      const alpha = applyEasing((time - a.time) / span, easing);
      if (Array.isArray(a.value) && Array.isArray(b.value)) {
        return [
          a.value[0] + (b.value[0] - a.value[0]) * alpha,
          a.value[1] + (b.value[1] - a.value[1]) * alpha,
          a.value[2] + (b.value[2] - a.value[2]) * alpha,
        ];
      }
      const av = typeof a.value === 'number' ? a.value : 0;
      const bv = typeof b.value === 'number' ? b.value : 0;
      return av + (bv - av) * alpha;
    }
  }
  return Array.isArray(last.value) ? ([...last.value] as Vec3) : last.value;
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

export function evaluateSceneAt(scene: Scene3DDocument, rawTime: number): EvaluatedSceneFrame {
  const duration = Math.max(0.5, scene.timeline.duration || 6);
  const time = scene.timeline.loop
    ? ((rawTime % duration) + duration) % duration
    : Math.max(0, Math.min(duration, rawTime));

  const camera: EvaluatedCameraState = {
    position: [...scene.camera.position],
    target: [...scene.camera.target],
    fov: scene.camera.fov,
    ...(scene.render?.dof?.focusDistance !== undefined ? { focusDistance: scene.render.dof.focusDistance } : {}),
    ...(scene.render?.dof?.aperture !== undefined ? { aperture: scene.render.dof.aperture } : {}),
  };

  const objects: Record<string, EvaluatedObjectTransform> = {};
  const subNodes: Record<string, EvaluatedObjectTransform> = {};
  for (const obj of scene.objects) {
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

  // Apply keyframe tracks (respecting camera lock: if human locked camera, camera tracks yield to human camera)
  for (const track of scene.timeline.tracks) {
    if (track.keyframes.length === 0) continue;
    const sampled = sampleKeyframes(track.keyframes, time, track.easing);
    if (track.targetId === '__camera__') {
      if (scene.camera.locked || scene.humanEdits.cameraLocked) continue;
      if (track.property === 'cameraPosition' && Array.isArray(sampled)) camera.position = sampled;
      else if (track.property === 'cameraTarget' && Array.isArray(sampled)) camera.target = sampled;
      else if (track.property === 'cameraFov' && typeof sampled === 'number') camera.fov = sampled;
      else if (track.property === 'cameraFocusDistance' && typeof sampled === 'number') camera.focusDistance = sampled;
      else if (track.property === 'cameraAperture' && typeof sampled === 'number') camera.aperture = sampled;
      continue;
    }
    const target = objects[track.targetId] ?? ensureSubNodeTarget(track.targetId);
    if (!target) continue;
    if (track.property === 'position' && Array.isArray(sampled)) target.position = sampled;
    else if (track.property === 'rotation' && Array.isArray(sampled)) target.rotation = sampled;
    else if (track.property === 'scale' && Array.isArray(sampled)) target.scale = sampled;
    else if (track.property === 'opacity' && typeof sampled === 'number') target.opacity = Math.max(0, Math.min(1, sampled));
  }

  // Apply declarative ambient motions (sinusoidal / steady spin)
  for (const motion of scene.timeline.ambientMotions) {
    const target = objects[motion.targetId] ?? ensureSubNodeTarget(motion.targetId);
    if (!target) continue;
    const speed = motion.speed ?? 1;
    const amp = motion.amplitude ?? (motion.kind === 'pulse' ? 0.08 : 0.25);
    const axisIdx = motion.axis === 'x' ? 0 : motion.axis === 'z' ? 2 : 1;

    if (motion.kind === 'float') {
      target.position[axisIdx] += Math.sin(time * speed * Math.PI * 2 / duration * 2) * amp;
    } else if (motion.kind === 'spin') {
      target.rotation[axisIdx] += time * speed;
    } else if (motion.kind === 'orbit') {
      const angle = time * speed;
      const radius = Math.hypot(target.position[0], target.position[2]) || Math.max(1, amp);
      const baseAngle = Math.atan2(target.position[2], target.position[0]);
      target.position[0] = Math.cos(baseAngle + angle) * radius;
      target.position[2] = Math.sin(baseAngle + angle) * radius;
    } else if (motion.kind === 'pulse') {
      const factor = 1 + Math.sin(time * speed * Math.PI * 2 / duration * 2) * amp;
      target.scale = [target.scale[0] * factor, target.scale[1] * factor, target.scale[2] * factor];
    }
  }

  return { time, camera, objects, subNodes };
}
