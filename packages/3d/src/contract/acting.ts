/**
 * Style-neutral character rigging, acting cue-sheet compilation, procedural habits,
 * stateless world-anchored bipedal locomotion, two-bone limb IK, and keyframe reduction
 * for `@chengzhiyi/pi-3d`.
 *
 * Zero Three.js / DOM dependencies so Node.js QA tests and browser Stage3DEngine run identical math.
 */
import {
  clamp,
  evaluateAutoBlink,
  hashSeed,
  solveTwoBoneIk,
  vec3Add,
  vec3Dist,
  vec3Lerp,
  vec3Sub,
  wrapAngle,
  type SolveTwoBoneIkInput,
  type SolveTwoBoneIkResult,
} from './rig.ts';
import type { Scene3DKeyframe, Vec3 } from './types.ts';

export interface CharacterProportions {
  height?: number;
  hipHeight?: number;
  legLength?: number;
  armLength?: number;
  headRadius?: number;
  stanceWidth?: number;
}

export interface SecondaryMotionTarget {
  /** Node or sub-part key (e.g. `"ear_l"`, `"tail"`, `"cape"`, or `"char::Ear_L"`). */
  targetId: string;
  axis?: 'x' | 'y' | 'z' | 'all';
  stiffness?: number;
  damping?: number;
  amplitude?: number;
  delaySec?: number;
}

export interface CharacterProfile {
  id: string;
  /** Target scene object ID (e.g. a `mascot`, `group`, or `glb` node). */
  objectId: string;
  name?: string;
  repertoireId?: string;
  proportions?: CharacterProportions;
  /** Logical part -> target node mapping (e.g. `{ head: "hero::Head", armL: "hero::Arm_L" }`). */
  channels?: Record<string, string>;
  secondaryTargets?: SecondaryMotionTarget[];
  blinkTarget?: string;
  lipSyncTarget?: string;
  gazeTarget?: string;
}

export interface ActingPoseOffset {
  position?: Vec3;
  rotation?: Vec3;
  scale?: Vec3;
}

export interface ActingEmotionPreset {
  id: string;
  label?: string;
  morphs?: Record<string, number>;
  poseOffsets?: Record<string, ActingPoseOffset>;
  eyeOpen?: number;
  mouthOpen?: number;
  earTilt?: number;
  headTilt?: Vec3;
}

export interface ActingGesturePreset {
  id: string;
  label?: string;
  duration?: number;
  targetOffsets: Record<string, ActingPoseOffset>;
  impactOvershoot?: number;
  followThroughDelay?: number;
}

export type ActingHabitKind = 'breathe' | 'autoBlink' | 'idleSway' | 'earTwitch' | 'tailWag' | 'gazeShift';

export interface ActingHabitSpec {
  id: string;
  kind: ActingHabitKind;
  targetId?: string;
  speed?: number;
  amplitude?: number;
  interval?: number;
  seed?: number;
  enabled?: boolean;
}

export interface ActingRepertoire {
  id?: string;
  emotions: Record<string, ActingEmotionPreset>;
  gestures: Record<string, ActingGesturePreset>;
  habits?: ActingHabitSpec[];
}

export interface ActingCue {
  id: string;
  /** Character profile ID or scene object ID. */
  actorId: string;
  startTime: number;
  duration: number;
  emotion?: string;
  gesture?: string;
  intensity?: number;
  attackSec?: number;
  releaseSec?: number;
  followThroughDelay?: number;
  overshoot?: number;
  lookAtTargetId?: string;
  lookAtPoint?: Vec3;
  /** Optional text used to synthesize a deterministic syllable lip-sync envelope. */
  lipSyncText?: string;
  /** Optional explicit `[timeOffsetSec, mouthOpen01]` envelope keyframes. */
  lipSyncEnvelope?: Array<[number, number]>;
}

export type BipedalLocomotionMode = 'idle' | 'walk' | 'run' | 'jump' | 'turn' | 'sit' | 'sleep';

export interface BipedalRouteWaypoint {
  time: number;
  position: Vec3;
  facingYaw?: number;
  mode?: BipedalLocomotionMode;
  jumpHeight?: number;
}

export interface BipedalLocomotionRoute {
  id: string;
  /** Character profile ID or scene object ID. */
  actorId: string;
  groundY?: number;
  stepLength?: number;
  stepHeight?: number;
  hipHeight?: number;
  stanceWidth?: number;
  waypoints: BipedalRouteWaypoint[];
}

export interface Scene3DActingConfig {
  repertoires?: Record<string, ActingRepertoire>;
  cueSheet?: ActingCue[];
  locomotionRoutes?: BipedalLocomotionRoute[];
}

export interface CompiledActingChannel {
  target: string;
  property: 'position' | 'rotation' | 'scale' | 'morph' | 'scalar';
  startTime: number;
  duration: number;
  attackSec: number;
  releaseSec: number;
  followThroughDelay: number;
  overshoot: number;
  intensity: number;
  value: Vec3 | number;
  cueId: string;
  actorId: string;
}

export interface CompiledActingPlan {
  channels: CompiledActingChannel[];
  cues: ActingCue[];
  repertoire: ActingRepertoire;
}

export interface EvaluatedActingActorState {
  actorId: string;
  objectId: string;
  emotion: string;
  eyeOpen: number;
  mouthOpen: number;
  blink: number;
  earTilt: number;
  headTilt: Vec3;
  lipSync: number;
  gazeTargetId?: string;
  gazePoint?: Vec3;
  partOffsets: Record<string, { position: Vec3; rotation: Vec3; scale: Vec3 }>;
  morphWeights: Record<string, number>;
  locomotion?: EvaluatedLocomotionState;
}

export interface EvaluatedLocomotionState {
  mode: BipedalLocomotionMode;
  rootPosition: Vec3;
  rootRotation: Vec3;
  hipBob: number;
  torsoLean: number;
  speed: number;
  phase: number;
  leftFootWorld: Vec3;
  rightFootWorld: Vec3;
  leftFootPlanted: boolean;
  rightFootPlanted: boolean;
  leftLegRotation: Vec3;
  rightLegRotation: Vec3;
  leftArmRotation: Vec3;
  rightArmRotation: Vec3;
}

export const DEFAULT_ACTING_REPERTOIRE: ActingRepertoire = {
  id: 'default',
  emotions: {
    neutral: {
      id: 'neutral',
      label: 'Neutral',
      eyeOpen: 1,
      mouthOpen: 0.06,
      earTilt: 0,
      headTilt: [0, 0, 0],
    },
    happy: {
      id: 'happy',
      label: 'Happy',
      eyeOpen: 0.85,
      mouthOpen: 0.55,
      earTilt: 0.22,
      headTilt: [-0.05, 0, 0.08],
      morphs: { smile: 0.9, mouthSmile: 0.9 },
      poseOffsets: {
        body: { position: [0, 0.04, 0], scale: [1.03, 1.04, 1.03] },
      },
    },
    curious: {
      id: 'curious',
      label: 'Curious',
      eyeOpen: 1.15,
      mouthOpen: 0.18,
      earTilt: 0.3,
      headTilt: [-0.08, 0.12, 0.22],
      morphs: { browInnerUp: 0.65 },
    },
    focused: {
      id: 'focused',
      label: 'Focused',
      eyeOpen: 0.78,
      mouthOpen: 0.04,
      earTilt: -0.1,
      headTilt: [0.1, 0, 0],
      morphs: { browDown: 0.45 },
      poseOffsets: {
        body: { rotation: [0.08, 0, 0] },
      },
    },
    surprised: {
      id: 'surprised',
      label: 'Surprised',
      eyeOpen: 1.35,
      mouthOpen: 0.82,
      earTilt: 0.42,
      headTilt: [-0.12, 0, 0],
      morphs: { jawOpen: 0.8, eyeWide: 0.9 },
      poseOffsets: {
        body: { position: [0, 0.08, 0], scale: [0.95, 1.08, 0.95] },
      },
    },
    sleepy: {
      id: 'sleepy',
      label: 'Sleepy',
      eyeOpen: 0.25,
      mouthOpen: 0.14,
      earTilt: -0.45,
      headTilt: [0.22, 0, -0.1],
      morphs: { eyeBlinkLeft: 0.7, eyeBlinkRight: 0.7 },
    },
    proud: {
      id: 'proud',
      label: 'Proud',
      eyeOpen: 0.9,
      mouthOpen: 0.4,
      earTilt: 0.28,
      headTilt: [-0.14, 0, 0.04],
      morphs: { smile: 0.75 },
      poseOffsets: {
        body: { position: [0, 0.03, 0], rotation: [-0.06, 0, 0] },
      },
    },
    concerned: {
      id: 'concerned',
      label: 'Concerned',
      eyeOpen: 0.92,
      mouthOpen: 0.12,
      earTilt: -0.32,
      headTilt: [0.08, 0, -0.14],
      morphs: { browInnerUp: 0.7, frown: 0.6 },
    },
  },
  gestures: {
    wave: {
      id: 'wave',
      label: 'Wave',
      duration: 1.2,
      impactOvershoot: 0.18,
      followThroughDelay: 0.08,
      targetOffsets: {
        arm_r: { rotation: [0, 0, -2.1] },
        head: { rotation: [0, 0, 0.12] },
        ear_r: { rotation: [0, 0, 0.2] },
      },
    },
    nod: {
      id: 'nod',
      label: 'Nod',
      duration: 0.75,
      impactOvershoot: 0.22,
      followThroughDelay: 0.06,
      targetOffsets: {
        head: { rotation: [0.34, 0, 0] },
        ear_l: { rotation: [0.22, 0, 0] },
        ear_r: { rotation: [0.22, 0, 0] },
      },
    },
    shakeHead: {
      id: 'shakeHead',
      label: 'Shake Head',
      duration: 0.9,
      impactOvershoot: 0.3,
      followThroughDelay: 0.07,
      targetOffsets: {
        head: { rotation: [0, 0.42, 0] },
      },
    },
    point: {
      id: 'point',
      label: 'Point',
      duration: 1.1,
      impactOvershoot: 0.12,
      followThroughDelay: 0.08,
      targetOffsets: {
        arm_r: { rotation: [-1.25, 0, -0.35] },
        body: { rotation: [0, -0.18, 0] },
      },
    },
    jumpJoy: {
      id: 'jumpJoy',
      label: 'Jump Joy',
      duration: 0.85,
      impactOvershoot: 0.25,
      followThroughDelay: 0.1,
      targetOffsets: {
        body: { position: [0, 0.38, 0], scale: [0.94, 1.09, 0.94] },
        arm_l: { rotation: [0, 0, 2.2] },
        arm_r: { rotation: [0, 0, -2.2] },
      },
    },
    shrug: {
      id: 'shrug',
      label: 'Shrug',
      duration: 1.0,
      impactOvershoot: 0.14,
      followThroughDelay: 0.08,
      targetOffsets: {
        arm_l: { rotation: [-0.4, 0, 0.85] },
        arm_r: { rotation: [-0.4, 0, -0.85] },
        head: { rotation: [0.06, 0, 0.18] },
      },
    },
    think: {
      id: 'think',
      label: 'Think',
      duration: 1.4,
      impactOvershoot: 0.08,
      followThroughDelay: 0.09,
      targetOffsets: {
        arm_r: { rotation: [-1.1, -0.45, -0.6] },
        head: { rotation: [0.12, -0.14, 0.15] },
      },
    },
  },
  habits: [
    { id: 'default-breathe', kind: 'breathe', speed: 0.95, amplitude: 0.028 },
    { id: 'default-blink', kind: 'autoBlink', interval: 3.3, speed: 1, amplitude: 1 },
  ],
};

function smoothstep01(u: number): number {
  const x = clamp(u, 0, 1);
  return x * x * (3 - 2 * x);
}

/**
 * Deterministic C1-continuous trapezoid envelope with smoothstep attack and release.
 */
export function trapezoidSmoothstepEnvelope(
  t: number,
  startTime: number,
  duration: number,
  attackSec?: number,
  releaseSec?: number,
): number {
  const dur = Math.max(1e-4, duration);
  const localT = t - startTime;
  if (localT <= 0 || localT >= dur) return 0;

  const att = clamp(attackSec ?? Math.min(0.22, dur * 0.25), 0, dur * 0.5);
  const rel = clamp(releaseSec ?? Math.min(0.26, dur * 0.28), 0, dur - att);

  if (att > 1e-5 && localT < att) {
    return smoothstep01(localT / att);
  }
  if (rel > 1e-5 && localT > dur - rel) {
    return smoothstep01((dur - localT) / rel);
  }
  return 1;
}

/**
 * Damped sinusoidal overshoot / impact settling oscillation for lively secondary bounce.
 */
export function dampedImpactOscillation(
  dt: number,
  frequencyHz = 3.2,
  damping = 6.5,
  amplitude = 0.2,
): number {
  if (dt <= 0 || amplitude <= 0) return 0;
  return Math.sin(dt * frequencyHz * Math.PI * 2) * Math.exp(-damping * dt) * amplitude;
}

/**
 * Evaluate lip-sync openness in `[0, 1]` from explicit envelope keyframes or deterministic text syllables.
 */
export function evaluateLipSyncEnvelope(
  t: number,
  startTime: number,
  duration: number,
  options: {
    envelope?: ReadonlyArray<[number, number]>;
    text?: string;
    seed?: number;
  } = {},
): number {
  const localT = t - startTime;
  if (localT < 0 || localT > duration || duration <= 1e-4) return 0;

  if (options.envelope && options.envelope.length > 0) {
    const pts = options.envelope;
    if (localT <= pts[0]![0]) return clamp(pts[0]![1], 0, 1);
    const last = pts[pts.length - 1]!;
    if (localT >= last[0]) return clamp(last[1], 0, 1);
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      if (localT >= a[0] && localT <= b[0]) {
        const span = Math.max(1e-5, b[0] - a[0]);
        const alpha = smoothstep01((localT - a[0]) / span);
        return clamp(a[1] + (b[1] - a[1]) * alpha, 0, 1);
      }
    }
    return 0;
  }

  const text = (options.text ?? '').trim();
  if (!text) return 0;
  const units = Array.from(text).filter((ch) => !/\s/.test(ch));
  if (units.length === 0) return 0;

  const env = trapezoidSmoothstepEnvelope(t, startTime, duration, Math.min(0.08, duration * 0.1), Math.min(0.1, duration * 0.12));
  const syllableCount = Math.max(1, Math.min(units.length, Math.round(duration * 5.2)));
  const pos = (localT / duration) * syllableCount;
  const idx = Math.min(units.length - 1, Math.floor((pos / syllableCount) * units.length));
  const ch = units[idx]!;
  if (/[,.!?;:，。！？；：、]/.test(ch)) return 0.05 * env;
  const frac = pos - Math.floor(pos);
  const pulse = Math.sin(frac * Math.PI);
  const charEnergy = 0.55 + ((hashSeed(`${options.seed ?? 1}:${ch}:${idx}`) % 45) / 100);
  return clamp(pulse * charEnergy * env, 0, 1);
}

const SECONDARY_PART_RE = /^(ear|tail|antenna|cape|cloth|hair|ribbon|scarf)/i;

/**
 * Compile an acting repertoire + cue sheet into deterministic channels with trapezoid envelopes,
 * delayed follow-through on secondary parts, and damped impact oscillation.
 */
export function compileActingCueSheet(
  repertoire: ActingRepertoire,
  cueSheet: readonly ActingCue[],
): CompiledActingPlan {
  const mergedRepertoire: ActingRepertoire = {
    id: repertoire.id ?? 'custom',
    emotions: { ...DEFAULT_ACTING_REPERTOIRE.emotions, ...repertoire.emotions },
    gestures: { ...DEFAULT_ACTING_REPERTOIRE.gestures, ...repertoire.gestures },
    habits: repertoire.habits ?? DEFAULT_ACTING_REPERTOIRE.habits,
  };

  const channels: CompiledActingChannel[] = [];
  const sortedCues = [...cueSheet].sort((a, b) => a.startTime - b.startTime);

  for (const cue of sortedCues) {
    const dur = Math.max(0.05, cue.duration);
    const intensity = clamp(cue.intensity ?? 1, 0, 2);
    const att = clamp(cue.attackSec ?? Math.min(0.22, dur * 0.25), 0, dur * 0.5);
    const rel = clamp(cue.releaseSec ?? Math.min(0.26, dur * 0.28), 0, dur - att);

    if (cue.emotion) {
      const em = mergedRepertoire.emotions[cue.emotion];
      if (em) {
        if (em.eyeOpen !== undefined) {
          channels.push({
            target: 'eyeOpen',
            property: 'scalar',
            startTime: cue.startTime,
            duration: dur,
            attackSec: att,
            releaseSec: rel,
            followThroughDelay: 0,
            overshoot: 0,
            intensity,
            value: em.eyeOpen,
            cueId: cue.id,
            actorId: cue.actorId,
          });
        }
        if (em.mouthOpen !== undefined) {
          channels.push({
            target: 'mouthOpen',
            property: 'scalar',
            startTime: cue.startTime,
            duration: dur,
            attackSec: att,
            releaseSec: rel,
            followThroughDelay: 0,
            overshoot: 0,
            intensity,
            value: em.mouthOpen,
            cueId: cue.id,
            actorId: cue.actorId,
          });
        }
        if (em.earTilt !== undefined) {
          channels.push({
            target: 'earTilt',
            property: 'scalar',
            startTime: cue.startTime,
            duration: dur,
            attackSec: att,
            releaseSec: rel,
            followThroughDelay: cue.followThroughDelay ?? 0.06,
            overshoot: cue.overshoot ?? 0.14,
            intensity,
            value: em.earTilt,
            cueId: cue.id,
            actorId: cue.actorId,
          });
        }
        if (em.headTilt) {
          channels.push({
            target: 'head',
            property: 'rotation',
            startTime: cue.startTime,
            duration: dur,
            attackSec: att,
            releaseSec: rel,
            followThroughDelay: 0,
            overshoot: cue.overshoot ?? 0.08,
            intensity,
            value: [...em.headTilt] as Vec3,
            cueId: cue.id,
            actorId: cue.actorId,
          });
        }
        if (em.morphs) {
          for (const [mKey, mVal] of Object.entries(em.morphs)) {
            channels.push({
              target: mKey,
              property: 'morph',
              startTime: cue.startTime,
              duration: dur,
              attackSec: att,
              releaseSec: rel,
              followThroughDelay: 0,
              overshoot: 0,
              intensity,
              value: mVal,
              cueId: cue.id,
              actorId: cue.actorId,
            });
          }
        }
        if (em.poseOffsets) {
          for (const [part, offset] of Object.entries(em.poseOffsets)) {
            const delay = SECONDARY_PART_RE.test(part) ? (cue.followThroughDelay ?? 0.08) : 0;
            if (offset.position) {
              channels.push({
                target: part,
                property: 'position',
                startTime: cue.startTime,
                duration: dur,
                attackSec: att,
                releaseSec: rel,
                followThroughDelay: delay,
                overshoot: cue.overshoot ?? 0.08,
                intensity,
                value: [...offset.position] as Vec3,
                cueId: cue.id,
                actorId: cue.actorId,
              });
            }
            if (offset.rotation) {
              channels.push({
                target: part,
                property: 'rotation',
                startTime: cue.startTime,
                duration: dur,
                attackSec: att,
                releaseSec: rel,
                followThroughDelay: delay,
                overshoot: cue.overshoot ?? 0.1,
                intensity,
                value: [...offset.rotation] as Vec3,
                cueId: cue.id,
                actorId: cue.actorId,
              });
            }
            if (offset.scale) {
              channels.push({
                target: part,
                property: 'scale',
                startTime: cue.startTime,
                duration: dur,
                attackSec: att,
                releaseSec: rel,
                followThroughDelay: delay,
                overshoot: 0,
                intensity,
                value: [...offset.scale] as Vec3,
                cueId: cue.id,
                actorId: cue.actorId,
              });
            }
          }
        }
      }
    }

    if (cue.gesture) {
      const gest = mergedRepertoire.gestures[cue.gesture];
      if (gest) {
        const baseDelay = cue.followThroughDelay ?? gest.followThroughDelay ?? 0.07;
        const baseOvershoot = cue.overshoot ?? gest.impactOvershoot ?? 0.16;
        for (const [part, offset] of Object.entries(gest.targetOffsets)) {
          const delay = SECONDARY_PART_RE.test(part) ? baseDelay : 0;
          if (offset.position) {
            channels.push({
              target: part,
              property: 'position',
              startTime: cue.startTime,
              duration: dur,
              attackSec: att,
              releaseSec: rel,
              followThroughDelay: delay,
              overshoot: baseOvershoot,
              intensity,
              value: [...offset.position] as Vec3,
              cueId: cue.id,
              actorId: cue.actorId,
            });
          }
          if (offset.rotation) {
            channels.push({
              target: part,
              property: 'rotation',
              startTime: cue.startTime,
              duration: dur,
              attackSec: att,
              releaseSec: rel,
              followThroughDelay: delay,
              overshoot: baseOvershoot,
              intensity,
              value: [...offset.rotation] as Vec3,
              cueId: cue.id,
              actorId: cue.actorId,
            });
          }
          if (offset.scale) {
            channels.push({
              target: part,
              property: 'scale',
              startTime: cue.startTime,
              duration: dur,
              attackSec: att,
              releaseSec: rel,
              followThroughDelay: delay,
              overshoot: 0,
              intensity,
              value: [...offset.scale] as Vec3,
              cueId: cue.id,
              actorId: cue.actorId,
            });
          }
        }
      }
    }
  }

  return {
    channels,
    cues: sortedCues,
    repertoire: mergedRepertoire,
  };
}

function ensurePartOffset(
  map: Record<string, { position: Vec3; rotation: Vec3; scale: Vec3 }>,
  part: string,
): { position: Vec3; rotation: Vec3; scale: Vec3 } {
  let entry = map[part];
  if (!entry) {
    entry = { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };
    map[part] = entry;
  }
  return entry;
}

/**
 * Evaluate a compiled acting cue plan at timestamp `t` for a specific actor.
 */
export function evaluateCompiledActingAt(
  plan: CompiledActingPlan,
  actorId: string,
  t: number,
  objectId = actorId,
): EvaluatedActingActorState {
  const partOffsets: Record<string, { position: Vec3; rotation: Vec3; scale: Vec3 }> = {};
  const morphWeights: Record<string, number> = {};

  let eyeOpen = 1;
  let eyeWeightSum = 0;
  let eyeAccum = 0;
  let mouthOpen = 0.06;
  let mouthWeightSum = 0;
  let mouthAccum = 0;
  let earTilt = 0;
  let activeEmotion = 'neutral';
  let activeEmotionWeight = 0;
  let lipSync = 0;
  let gazeTargetId: string | undefined;
  let gazePoint: Vec3 | undefined;

  for (const cue of plan.cues) {
    if (cue.actorId !== actorId) continue;
    const env = trapezoidSmoothstepEnvelope(t, cue.startTime, cue.duration, cue.attackSec, cue.releaseSec);
    if (env > 1e-4) {
      if (cue.emotion && env >= activeEmotionWeight) {
        activeEmotion = cue.emotion;
        activeEmotionWeight = env;
      }
      if (cue.lookAtTargetId) gazeTargetId = cue.lookAtTargetId;
      if (cue.lookAtPoint) gazePoint = [...cue.lookAtPoint] as Vec3;
    }
    if (cue.lipSyncEnvelope || cue.lipSyncText) {
      const ls = evaluateLipSyncEnvelope(t, cue.startTime, cue.duration, {
        envelope: cue.lipSyncEnvelope,
        text: cue.lipSyncText,
        seed: hashSeed(`${actorId}:${cue.id}`),
      });
      if (ls > lipSync) lipSync = ls;
    }
  }

  for (const ch of plan.channels) {
    if (ch.actorId !== actorId) continue;
    const shiftedStart = ch.startTime + ch.followThroughDelay;
    const env = trapezoidSmoothstepEnvelope(t, shiftedStart, ch.duration, ch.attackSec, ch.releaseSec);
    if (env <= 1e-5) continue;

    // Add damped impact oscillation after attack settles
    const oscDt = t - (shiftedStart + ch.attackSec);
    const osc = ch.overshoot > 0 && oscDt > 0 ? dampedImpactOscillation(oscDt, 3.4, 7.0, ch.overshoot) : 0;
    const weight = env * ch.intensity * (1 + osc);

    if (ch.property === 'scalar' && typeof ch.value === 'number') {
      if (ch.target === 'eyeOpen') {
        eyeWeightSum += env;
        eyeAccum += ch.value * env;
      } else if (ch.target === 'mouthOpen') {
        mouthWeightSum += env;
        mouthAccum += ch.value * env;
      } else if (ch.target === 'earTilt') {
        earTilt += ch.value * weight;
      }
      continue;
    }

    if (ch.property === 'morph' && typeof ch.value === 'number') {
      morphWeights[ch.target] = clamp((morphWeights[ch.target] ?? 0) + ch.value * weight, 0, 1);
      continue;
    }

    if (Array.isArray(ch.value)) {
      const p = ensurePartOffset(partOffsets, ch.target);
      if (ch.property === 'position') {
        p.position[0] += ch.value[0] * weight;
        p.position[1] += ch.value[1] * weight;
        p.position[2] += ch.value[2] * weight;
      } else if (ch.property === 'rotation') {
        p.rotation[0] += ch.value[0] * weight;
        p.rotation[1] += ch.value[1] * weight;
        p.rotation[2] += ch.value[2] * weight;
      } else if (ch.property === 'scale') {
        const w = clamp(env * ch.intensity, 0, 1);
        p.scale[0] *= 1 + (ch.value[0] - 1) * w;
        p.scale[1] *= 1 + (ch.value[1] - 1) * w;
        p.scale[2] *= 1 + (ch.value[2] - 1) * w;
      }
    }
  }

  if (eyeWeightSum > 1e-5) {
    const norm = eyeWeightSum > 1 ? 1 / eyeWeightSum : 1;
    const rem = 1 - Math.min(1, eyeWeightSum);
    eyeOpen = clamp(eyeOpen * rem + eyeAccum * norm, 0.05, 1.5);
  }
  if (mouthWeightSum > 1e-5) {
    const norm = mouthWeightSum > 1 ? 1 / mouthWeightSum : 1;
    const rem = 1 - Math.min(1, mouthWeightSum);
    mouthOpen = clamp(mouthOpen * rem + mouthAccum * norm, 0, 1);
  }

  // Apply continuous procedural habits (resting breath, auto-blink, idle sway, ear twitch, tail wag)
  let blink = 0;
  for (const habit of plan.repertoire.habits ?? []) {
    if (habit.enabled === false) continue;
    const speed = habit.speed ?? 1;
    const seed = habit.seed ?? hashSeed(`${actorId}:${habit.id}`);
    if (habit.kind === 'autoBlink') {
      const b = evaluateAutoBlink(t, {
        seed,
        interval: habit.interval ?? 3.3,
        speed,
        amplitude: habit.amplitude ?? 1,
      });
      if (b > blink) blink = b;
    } else if (habit.kind === 'breathe') {
      const amp = habit.amplitude ?? 0.025;
      const s = Math.sin(t * speed * Math.PI * 0.55);
      const body = ensurePartOffset(partOffsets, habit.targetId ?? 'body');
      body.scale[0] *= 1 + s * amp * 0.4;
      body.scale[1] *= 1 + s * amp;
      body.scale[2] *= 1 + s * amp * 0.5;
      body.position[1] += Math.max(0, s) * amp * 0.14;
    } else if (habit.kind === 'idleSway') {
      const amp = habit.amplitude ?? 0.05;
      const body = ensurePartOffset(partOffsets, habit.targetId ?? 'body');
      body.rotation[2] += Math.sin(t * speed * 1.3 + (seed % 7)) * amp;
      body.rotation[1] += Math.cos(t * speed * 0.8 + (seed % 11)) * amp * 0.5;
    } else if (habit.kind === 'earTwitch') {
      const amp = habit.amplitude ?? 0.18;
      const pulse = evaluateAutoBlink(t, { seed, interval: habit.interval ?? 4.6, blinkDuration: 0.22, speed });
      earTilt += pulse * amp;
    } else if (habit.kind === 'tailWag') {
      const amp = habit.amplitude ?? 0.32;
      const tail = ensurePartOffset(partOffsets, habit.targetId ?? 'tail');
      tail.rotation[1] += Math.sin(t * speed * 6.0) * amp;
    } else if (habit.kind === 'gazeShift') {
      const amp = habit.amplitude ?? 0.12;
      const head = ensurePartOffset(partOffsets, habit.targetId ?? 'head');
      head.rotation[1] += Math.sin(t * speed * 0.7 + (seed % 5)) * amp;
    }
  }

  mouthOpen = clamp(Math.max(mouthOpen, lipSync), 0, 1);
  if (lipSync > 1e-4) {
    morphWeights.jawOpen = clamp(Math.max(morphWeights.jawOpen ?? 0, lipSync), 0, 1);
  }
  if (blink > 1e-4) {
    morphWeights.eyeBlinkLeft = clamp(Math.max(morphWeights.eyeBlinkLeft ?? 0, blink), 0, 1);
    morphWeights.eyeBlinkRight = clamp(Math.max(morphWeights.eyeBlinkRight ?? 0, blink), 0, 1);
  }

  const headPart = partOffsets.head;
  const headTilt: Vec3 = headPart ? [...headPart.rotation] as Vec3 : [0, 0, 0];

  return {
    actorId,
    objectId,
    emotion: activeEmotion,
    eyeOpen: clamp(eyeOpen * (1 - blink * 0.92), 0.04, 1.5),
    mouthOpen,
    blink,
    earTilt,
    headTilt,
    lipSync,
    ...(gazeTargetId ? { gazeTargetId } : {}),
    ...(gazePoint ? { gazePoint } : {}),
    partOffsets,
    morphWeights,
  };
}

/**
 * Stateless world-anchored bipedal locomotion evaluator (`idle | walk | run | jump | turn | sit | sleep`).
 *
 * World-anchored foot planting guarantees zero foot sliding during stance phase:
 * each discrete step index `k` computes deterministic world-space anchor points along the
 * route trajectory, pinning the stance foot in world space while the swing foot follows
 * a smooth parabolic arc to the next world anchor.
 */
export function evaluateBipedalLocomotion(
  route: BipedalLocomotionRoute,
  t: number,
): EvaluatedLocomotionState {
  const waypoints = [...route.waypoints].sort((a, b) => a.time - b.time);
  const groundY = route.groundY ?? 0;
  const stepLength = Math.max(0.12, route.stepLength ?? 0.42);
  const stepHeight = Math.max(0.02, route.stepHeight ?? 0.12);
  const stanceWidth = Math.max(0.06, route.stanceWidth ?? 0.24);
  const halfStance = stanceWidth * 0.5;

  if (waypoints.length === 0) {
    return {
      mode: 'idle',
      rootPosition: [0, groundY, 0],
      rootRotation: [0, 0, 0],
      hipBob: 0,
      torsoLean: 0,
      speed: 0,
      phase: 0,
      leftFootWorld: [-halfStance, groundY, 0],
      rightFootWorld: [halfStance, groundY, 0],
      leftFootPlanted: true,
      rightFootPlanted: true,
      leftLegRotation: [0, 0, 0],
      rightLegRotation: [0, 0, 0],
      leftArmRotation: [0, 0, 0],
      rightArmRotation: [0, 0, 0],
    };
  }

  // Precompute cumulative horizontal arc lengths along waypoints so foot planting is strictly world-anchored
  const cumDist: number[] = [0];
  for (let i = 1; i < waypoints.length; i++) {
    const prev = waypoints[i - 1]!.position;
    const curr = waypoints[i]!.position;
    const segLen = Math.hypot(curr[0] - prev[0], curr[2] - prev[2]);
    cumDist.push(cumDist[i - 1]! + segLen);
  }
  const totalDist = cumDist[cumDist.length - 1]!;

  const samplePathAtDistance = (dist: number): { pos: Vec3; yaw: number } => {
    const clampedD = clamp(dist, 0, totalDist);
    if (waypoints.length === 1 || totalDist <= 1e-6) {
      const wp = waypoints[0]!;
      return { pos: [wp.position[0], groundY, wp.position[2]], yaw: wp.facingYaw ?? 0 };
    }
    for (let i = 0; i < waypoints.length - 1; i++) {
      const d0 = cumDist[i]!;
      const d1 = cumDist[i + 1]!;
      if (clampedD <= d1 || i === waypoints.length - 2) {
        const span = Math.max(1e-6, d1 - d0);
        const u = clamp((clampedD - d0) / span, 0, 1);
        const a = waypoints[i]!;
        const b = waypoints[i + 1]!;
        const dx = b.position[0] - a.position[0];
        const dz = b.position[2] - a.position[2];
        const yaw = Math.hypot(dx, dz) > 1e-5 ? Math.atan2(dx, dz) : (b.facingYaw ?? a.facingYaw ?? 0);
        return {
          pos: [
            a.position[0] + dx * u,
            groundY,
            a.position[2] + dz * u,
          ],
          yaw,
        };
      }
    }
    const last = waypoints[waypoints.length - 1]!;
    return { pos: [last.position[0], groundY, last.position[2]], yaw: last.facingYaw ?? 0 };
  };

  // Locate active time segment
  let segIdx = 0;
  let u = 0;
  if (t <= waypoints[0]!.time) {
    segIdx = 0;
    u = 0;
  } else if (t >= waypoints[waypoints.length - 1]!.time) {
    segIdx = Math.max(0, waypoints.length - 2);
    u = waypoints.length > 1 ? 1 : 0;
  } else {
    for (let i = 0; i < waypoints.length - 1; i++) {
      if (t >= waypoints[i]!.time && t <= waypoints[i + 1]!.time) {
        segIdx = i;
        const span = Math.max(1e-5, waypoints[i + 1]!.time - waypoints[i]!.time);
        u = clamp((t - waypoints[i]!.time) / span, 0, 1);
        break;
      }
    }
  }

  const wpA = waypoints[segIdx]!;
  const wpB = waypoints[Math.min(waypoints.length - 1, segIdx + 1)]!;
  const dtSeg = Math.max(1e-5, wpB.time - wpA.time);
  const segHorizDist = Math.hypot(wpB.position[0] - wpA.position[0], wpB.position[2] - wpA.position[2]);
  const speed = segIdx < waypoints.length - 1 && t > wpA.time && t < wpB.time ? segHorizDist / dtSeg : 0;

  let mode: BipedalLocomotionMode = wpA.mode ?? (speed > 1.8 ? 'run' : speed > 0.04 ? 'walk' : 'idle');
  if (t >= waypoints[waypoints.length - 1]!.time && wpB.mode) {
    mode = wpB.mode;
  }

  const rawPos = vec3Lerp(wpA.position, wpB.position, u);
  let yaw = wpA.facingYaw ?? 0;
  if (segHorizDist > 1e-4) {
    const travelYaw = Math.atan2(wpB.position[0] - wpA.position[0], wpB.position[2] - wpA.position[2]);
    if (wpA.facingYaw !== undefined && wpB.facingYaw !== undefined && mode === 'turn') {
      yaw = wpA.facingYaw + wrapAngle(wpB.facingYaw - wpA.facingYaw) * smoothstep01(u);
    } else {
      yaw = travelYaw;
    }
  } else if (wpA.facingYaw !== undefined && wpB.facingYaw !== undefined) {
    yaw = wpA.facingYaw + wrapAngle(wpB.facingYaw - wpA.facingYaw) * smoothstep01(u);
  } else if (wpB.facingYaw !== undefined) {
    yaw = wpB.facingYaw;
  }

  const rightVec = (aYaw: number): Vec3 => [Math.cos(aYaw), 0, -Math.sin(aYaw)];
  const rVec = rightVec(yaw);

  if (mode === 'jump') {
    const jumpH = wpA.jumpHeight ?? 0.65;
    const arcY = 4 * jumpH * u * (1 - u);
    const rootPos: Vec3 = [rawPos[0], Math.max(groundY, rawPos[1]) + arcY, rawPos[2]];
    const airborne = u > 0.05 && u < 0.95;
    const footY = rootPos[1] - (airborne ? 0.04 : 0);
    return {
      mode: 'jump',
      rootPosition: rootPos,
      rootRotation: [airborne ? -0.14 * Math.sin(u * Math.PI) : 0, yaw, 0],
      hipBob: arcY,
      torsoLean: airborne ? 0.14 : 0,
      speed,
      phase: u,
      leftFootWorld: [rootPos[0] - rVec[0] * halfStance, Math.max(groundY, footY), rootPos[2] - rVec[2] * halfStance],
      rightFootWorld: [rootPos[0] + rVec[0] * halfStance, Math.max(groundY, footY), rootPos[2] + rVec[2] * halfStance],
      leftFootPlanted: !airborne,
      rightFootPlanted: !airborne,
      leftLegRotation: [airborne ? 0.45 * Math.sin(u * Math.PI) : 0, 0, 0],
      rightLegRotation: [airborne ? -0.35 * Math.sin(u * Math.PI) : 0, 0, 0],
      leftArmRotation: [0, 0, airborne ? 1.4 * Math.sin(u * Math.PI) : 0],
      rightArmRotation: [0, 0, airborne ? -1.4 * Math.sin(u * Math.PI) : 0],
    };
  }

  if (mode === 'sit') {
    const sitDrop = (route.hipHeight ?? 0.35) * 0.45;
    const rootPos: Vec3 = [rawPos[0], Math.max(groundY, rawPos[1]) - sitDrop, rawPos[2]];
    return {
      mode: 'sit',
      rootPosition: rootPos,
      rootRotation: [-0.08, yaw, 0],
      hipBob: -sitDrop,
      torsoLean: -0.08,
      speed: 0,
      phase: 0,
      leftFootWorld: [rawPos[0] - rVec[0] * halfStance, groundY, rawPos[2] - rVec[2] * halfStance],
      rightFootWorld: [rawPos[0] + rVec[0] * halfStance, groundY, rawPos[2] + rVec[2] * halfStance],
      leftFootPlanted: true,
      rightFootPlanted: true,
      leftLegRotation: [-1.35, 0, 0],
      rightLegRotation: [-1.35, 0, 0],
      leftArmRotation: [-0.25, 0, 0.12],
      rightArmRotation: [-0.25, 0, -0.12],
    };
  }

  if (mode === 'sleep') {
    const rootPos: Vec3 = [rawPos[0], groundY + 0.16, rawPos[2]];
    return {
      mode: 'sleep',
      rootPosition: rootPos,
      rootRotation: [-Math.PI * 0.46, yaw, 0.12],
      hipBob: 0,
      torsoLean: 0,
      speed: 0,
      phase: 0,
      leftFootWorld: [rawPos[0] - rVec[0] * halfStance, groundY, rawPos[2] - rVec[2] * halfStance],
      rightFootWorld: [rawPos[0] + rVec[0] * halfStance, groundY, rawPos[2] + rVec[2] * halfStance],
      leftFootPlanted: true,
      rightFootPlanted: true,
      leftLegRotation: [0.1, 0, 0.08],
      rightLegRotation: [0.1, 0, -0.08],
      leftArmRotation: [-0.4, 0, 0.25],
      rightArmRotation: [-0.4, 0, -0.25],
    };
  }

  if (mode === 'idle' || mode === 'turn' || speed <= 1e-4) {
    const rootPos: Vec3 = [rawPos[0], Math.max(groundY, rawPos[1]), rawPos[2]];
    return {
      mode,
      rootPosition: rootPos,
      rootRotation: [0, yaw, 0],
      hipBob: 0,
      torsoLean: 0,
      speed: 0,
      phase: 0,
      leftFootWorld: [rootPos[0] - rVec[0] * halfStance, groundY, rootPos[2] - rVec[2] * halfStance],
      rightFootWorld: [rootPos[0] + rVec[0] * halfStance, groundY, rootPos[2] + rVec[2] * halfStance],
      leftFootPlanted: true,
      rightFootPlanted: true,
      leftLegRotation: [0, 0, 0],
      rightLegRotation: [0, 0, 0],
      leftArmRotation: [0, 0, 0],
      rightArmRotation: [0, 0, 0],
    };
  }

  // World-anchored walking / running cycle keyed strictly by traveled arc distance
  const curDist = cumDist[segIdx]! + segHorizDist * u;
  const effStepLen = mode === 'run' ? stepLength * 1.45 : stepLength;
  const effStepH = mode === 'run' ? stepHeight * 1.55 : stepHeight;
  const stepFloat = curDist / effStepLen;
  const stepIndex = Math.floor(stepFloat);
  const stepFrac = stepFloat - stepIndex; // 0..1 within current half-stride

  // Even stepIndex: left foot is planted at anchor(stepIndex), right foot swings from anchor(stepIndex - 1) -> anchor(stepIndex + 1)
  // Odd stepIndex: right foot is planted at anchor(stepIndex), left foot swings from anchor(stepIndex - 1) -> anchor(stepIndex + 1)
  const footAnchor = (idx: number, sideSign: -1 | 1): Vec3 => {
    const sample = samplePathAtDistance(idx * effStepLen);
    const rv = rightVec(sample.yaw);
    return [
      sample.pos[0] + rv[0] * halfStance * sideSign,
      groundY,
      sample.pos[2] + rv[2] * halfStance * sideSign,
    ];
  };

  const leftPlanted = stepIndex % 2 === 0;
  const swingU = smoothstep01(stepFrac);
  const liftY = Math.sin(stepFrac * Math.PI) * effStepH;

  let leftFootWorld: Vec3;
  let rightFootWorld: Vec3;
  if (leftPlanted) {
    leftFootWorld = footAnchor(stepIndex, -1);
    const rFrom = footAnchor(Math.max(0, stepIndex - 1), 1);
    const rTo = footAnchor(stepIndex + 1, 1);
    const rBase = vec3Lerp(rFrom, rTo, swingU);
    rightFootWorld = [rBase[0], groundY + liftY, rBase[2]];
  } else {
    rightFootWorld = footAnchor(stepIndex, 1);
    const lFrom = footAnchor(Math.max(0, stepIndex - 1), -1);
    const lTo = footAnchor(stepIndex + 1, -1);
    const lBase = vec3Lerp(lFrom, lTo, swingU);
    leftFootWorld = [lBase[0], groundY + liftY, lBase[2]];
  }

  const cyclePhase = (stepFloat % 2) / 2; // 0..1 full two-step stride
  const strideAngle = cyclePhase * Math.PI * 2;
  const legAmp = mode === 'run' ? 0.78 : 0.48;
  const armAmp = mode === 'run' ? 0.72 : 0.36;
  const hipBob = Math.abs(Math.sin(stepFrac * Math.PI)) * (mode === 'run' ? 0.08 : 0.042);
  const torsoLean = mode === 'run' ? 0.2 : 0.07;

  return {
    mode,
    rootPosition: [rawPos[0], Math.max(groundY, rawPos[1]) + hipBob, rawPos[2]],
    rootRotation: [torsoLean, yaw, Math.sin(strideAngle) * (mode === 'run' ? 0.06 : 0.03)],
    hipBob,
    torsoLean,
    speed,
    phase: cyclePhase,
    leftFootWorld,
    rightFootWorld,
    leftFootPlanted: leftPlanted,
    rightFootPlanted: !leftPlanted,
    leftLegRotation: [Math.sin(strideAngle) * legAmp, 0, 0],
    rightLegRotation: [-Math.sin(strideAngle) * legAmp, 0, 0],
    leftArmRotation: [-Math.sin(strideAngle) * armAmp, 0, 0.06],
    rightArmRotation: [Math.sin(strideAngle) * armAmp, 0, -0.06],
  };
}

export type SolveTwoBoneLimbInput = SolveTwoBoneIkInput;
export type SolveTwoBoneLimbResult = SolveTwoBoneIkResult;

/**
 * Ergonomic two-bone limb IK solver delegating to the analytic law-of-cosines solver in `rig.ts`.
 */
export function solveTwoBoneLimb(input: SolveTwoBoneLimbInput): SolveTwoBoneLimbResult {
  return solveTwoBoneIk(input);
}

function keyframeDistance(a: Scene3DKeyframe['value'], b: Scene3DKeyframe['value']): number {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b);
  if (Array.isArray(a) && Array.isArray(b)) return vec3Dist(a, b);
  return a === b ? 0 : Infinity;
}

function lerpKeyframeValue(
  a: Scene3DKeyframe['value'],
  b: Scene3DKeyframe['value'],
  u: number,
): Scene3DKeyframe['value'] {
  if (typeof a === 'number' && typeof b === 'number') return a + (b - a) * u;
  if (Array.isArray(a) && Array.isArray(b)) return vec3Lerp(a, b, u);
  return u < 1 ? a : b;
}

/**
 * Ramer-Douglas-Peucker keyframe decimation for scalar and `Vec3` tracks.
 * Preserves endpoints and guarantees every omitted sample deviates by at most `tolerance`.
 */
export function reduceKeyframes(
  keyframes: readonly Scene3DKeyframe[],
  tolerance = 0.005,
): Scene3DKeyframe[] {
  if (keyframes.length <= 2) return keyframes.map((k) => ({ ...k }));
  const sorted = [...keyframes].sort((a, b) => a.time - b.time);
  const tol = Math.max(0, tolerance);

  const keep = new Uint8Array(sorted.length);
  keep[0] = 1;
  keep[sorted.length - 1] = 1;

  const recurse = (startIdx: number, endIdx: number) => {
    if (endIdx <= startIdx + 1) return;
    const first = sorted[startIdx]!;
    const last = sorted[endIdx]!;
    const span = Math.max(1e-6, last.time - first.time);

    let maxErr = -1;
    let maxIdx = -1;
    for (let i = startIdx + 1; i < endIdx; i++) {
      const cur = sorted[i]!;
      if (cur.easing === 'step' || first.easing === 'step') {
        maxErr = Infinity;
        maxIdx = i;
        break;
      }
      const u = (cur.time - first.time) / span;
      const interp = lerpKeyframeValue(first.value, last.value, u);
      const err = keyframeDistance(cur.value, interp);
      if (err > maxErr) {
        maxErr = err;
        maxIdx = i;
      }
    }

    if (maxErr > tol && maxIdx > startIdx && maxIdx < endIdx) {
      keep[maxIdx] = 1;
      recurse(startIdx, maxIdx);
      recurse(maxIdx, endIdx);
    }
  };

  recurse(0, sorted.length - 1);

  const out: Scene3DKeyframe[] = [];
  for (let i = 0; i < sorted.length; i++) {
    if (keep[i]) out.push({ ...sorted[i]! });
  }
  return out;
}

/**
 * Helper to resolve a target character profile + acting repertoire + cue/locomotion evaluation
 * for a full `.pi3d` acting block at timestamp `t`.
 */
export function evaluateSceneActingAt(
  characters: readonly CharacterProfile[] | undefined,
  acting: Scene3DActingConfig | undefined,
  t: number,
): Record<string, EvaluatedActingActorState> {
  const results: Record<string, EvaluatedActingActorState> = {};
  if ((!characters || characters.length === 0) && (!acting || (!acting.cueSheet?.length && !acting.locomotionRoutes?.length))) {
    return results;
  }

  const profileById = new Map<string, CharacterProfile>();
  for (const ch of characters ?? []) {
    profileById.set(ch.id, ch);
    profileById.set(ch.objectId, ch);
  }

  const actorIds = new Set<string>();
  for (const ch of characters ?? []) actorIds.add(ch.id);
  for (const cue of acting?.cueSheet ?? []) actorIds.add(cue.actorId);
  for (const route of acting?.locomotionRoutes ?? []) actorIds.add(route.actorId);

  const repertoires = acting?.repertoires ?? {};
  const cueSheet = acting?.cueSheet ?? [];

  for (const actorId of actorIds) {
    const profile = profileById.get(actorId);
    const objectId = profile?.objectId ?? actorId;
    const rep =
      (profile?.repertoireId && repertoires[profile.repertoireId]) ||
      repertoires[actorId] ||
      repertoires.default ||
      DEFAULT_ACTING_REPERTOIRE;

    const actorCues = cueSheet.filter((c) => c.actorId === actorId || c.actorId === objectId);
    const plan = compileActingCueSheet(rep, actorCues);
    const state = evaluateCompiledActingAt(plan, actorId, t, objectId);

    const route = (acting?.locomotionRoutes ?? []).find((r) => r.actorId === actorId || r.actorId === objectId);
    if (route && route.waypoints.length > 0) {
      state.locomotion = evaluateBipedalLocomotion(route, t);
    }

    results[objectId] = state;
  }

  return results;
}

export function normalizeCharacterProfile(raw: unknown, index: number): CharacterProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim().slice(0, 120) : `char-${index + 1}`;
  const objectId = typeof obj.objectId === 'string' && obj.objectId.trim() ? obj.objectId.trim().slice(0, 120) : id;
  const out: CharacterProfile = { id, objectId };
  if (typeof obj.name === 'string' && obj.name.trim()) out.name = obj.name.trim().slice(0, 80);
  if (typeof obj.repertoireId === 'string' && obj.repertoireId.trim()) out.repertoireId = obj.repertoireId.trim().slice(0, 80);
  if (obj.proportions && typeof obj.proportions === 'object' && !Array.isArray(obj.proportions)) {
    const p = obj.proportions as Record<string, unknown>;
    const props: CharacterProportions = {};
    for (const k of ['height', 'hipHeight', 'legLength', 'armLength', 'headRadius', 'stanceWidth'] as const) {
      if (typeof p[k] === 'number' && Number.isFinite(p[k])) props[k] = clamp(p[k] as number, 0.01, 100);
    }
    if (Object.keys(props).length > 0) out.proportions = props;
  }
  if (obj.channels && typeof obj.channels === 'object' && !Array.isArray(obj.channels)) {
    const ch: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj.channels as Record<string, unknown>).slice(0, 64)) {
      if (typeof v === 'string' && v.trim()) ch[k.trim().slice(0, 64)] = v.trim().slice(0, 160);
    }
    if (Object.keys(ch).length > 0) out.channels = ch;
  }
  if (Array.isArray(obj.secondaryTargets)) {
    const sec: SecondaryMotionTarget[] = [];
    for (const item of obj.secondaryTargets.slice(0, 32)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const s = item as Record<string, unknown>;
      if (typeof s.targetId !== 'string' || !s.targetId.trim()) continue;
      sec.push({
        targetId: s.targetId.trim().slice(0, 160),
        ...(s.axis === 'x' || s.axis === 'y' || s.axis === 'z' || s.axis === 'all' ? { axis: s.axis } : {}),
        ...(typeof s.stiffness === 'number' && Number.isFinite(s.stiffness) ? { stiffness: clamp(s.stiffness, 1, 1000) } : {}),
        ...(typeof s.damping === 'number' && Number.isFinite(s.damping) ? { damping: clamp(s.damping, 0.1, 200) } : {}),
        ...(typeof s.amplitude === 'number' && Number.isFinite(s.amplitude) ? { amplitude: clamp(s.amplitude, 0, 5) } : {}),
        ...(typeof s.delaySec === 'number' && Number.isFinite(s.delaySec) ? { delaySec: clamp(s.delaySec, 0, 2) } : {}),
      });
    }
    if (sec.length > 0) out.secondaryTargets = sec;
  }
  if (typeof obj.blinkTarget === 'string' && obj.blinkTarget.trim()) out.blinkTarget = obj.blinkTarget.trim().slice(0, 160);
  if (typeof obj.lipSyncTarget === 'string' && obj.lipSyncTarget.trim()) out.lipSyncTarget = obj.lipSyncTarget.trim().slice(0, 160);
  if (typeof obj.gazeTarget === 'string' && obj.gazeTarget.trim()) out.gazeTarget = obj.gazeTarget.trim().slice(0, 160);
  return out;
}

function normVec3Opt(raw: unknown): Vec3 | undefined {
  if (!Array.isArray(raw) || raw.length < 3) return undefined;
  const a = Number(raw[0]);
  const b = Number(raw[1]);
  const c = Number(raw[2]);
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)) return undefined;
  return [clamp(a, -10_000, 10_000), clamp(b, -10_000, 10_000), clamp(c, -10_000, 10_000)];
}

export function normalizeActingConfig(raw: unknown): Scene3DActingConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: Scene3DActingConfig = {};

  if (obj.repertoires && typeof obj.repertoires === 'object' && !Array.isArray(obj.repertoires)) {
    const reps: Record<string, ActingRepertoire> = {};
    for (const [k, v] of Object.entries(obj.repertoires as Record<string, unknown>).slice(0, 16)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const rv = v as Record<string, unknown>;
      const emotions: Record<string, ActingEmotionPreset> = {};
      if (rv.emotions && typeof rv.emotions === 'object' && !Array.isArray(rv.emotions)) {
        for (const [ek, ev] of Object.entries(rv.emotions as Record<string, unknown>).slice(0, 32)) {
          if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
          const e = ev as Record<string, unknown>;
          const preset: ActingEmotionPreset = {
            id: typeof e.id === 'string' && e.id.trim() ? e.id.trim().slice(0, 64) : ek.trim().slice(0, 64),
          };
          if (typeof e.label === 'string' && e.label.trim()) preset.label = e.label.trim().slice(0, 80);
          if (typeof e.eyeOpen === 'number' && Number.isFinite(e.eyeOpen)) preset.eyeOpen = clamp(e.eyeOpen, 0, 2);
          if (typeof e.mouthOpen === 'number' && Number.isFinite(e.mouthOpen)) preset.mouthOpen = clamp(e.mouthOpen, 0, 1);
          if (typeof e.earTilt === 'number' && Number.isFinite(e.earTilt)) preset.earTilt = clamp(e.earTilt, -2, 2);
          const ht = normVec3Opt(e.headTilt);
          if (ht) preset.headTilt = ht;
          if (e.morphs && typeof e.morphs === 'object' && !Array.isArray(e.morphs)) {
            const m: Record<string, number> = {};
            for (const [mk, mv] of Object.entries(e.morphs as Record<string, unknown>).slice(0, 32)) {
              if (typeof mv === 'number' && Number.isFinite(mv)) m[mk.trim().slice(0, 120)] = clamp(mv, 0, 1);
            }
            if (Object.keys(m).length > 0) preset.morphs = m;
          }
          if (e.poseOffsets && typeof e.poseOffsets === 'object' && !Array.isArray(e.poseOffsets)) {
            const po: Record<string, ActingPoseOffset> = {};
            for (const [pk, pv] of Object.entries(e.poseOffsets as Record<string, unknown>).slice(0, 32)) {
              if (!pv || typeof pv !== 'object' || Array.isArray(pv)) continue;
              const pvo = pv as Record<string, unknown>;
              const entry: ActingPoseOffset = {};
              const pos = normVec3Opt(pvo.position);
              const rot = normVec3Opt(pvo.rotation);
              const scl = normVec3Opt(pvo.scale);
              if (pos) entry.position = pos;
              if (rot) entry.rotation = rot;
              if (scl) entry.scale = scl;
              if (Object.keys(entry).length > 0) po[pk.trim().slice(0, 80)] = entry;
            }
            if (Object.keys(po).length > 0) preset.poseOffsets = po;
          }
          emotions[ek.trim().slice(0, 64)] = preset;
        }
      }
      const gestures: Record<string, ActingGesturePreset> = {};
      if (rv.gestures && typeof rv.gestures === 'object' && !Array.isArray(rv.gestures)) {
        for (const [gk, gv] of Object.entries(rv.gestures as Record<string, unknown>).slice(0, 32)) {
          if (!gv || typeof gv !== 'object' || Array.isArray(gv)) continue;
          const g = gv as Record<string, unknown>;
          const targetOffsets: Record<string, ActingPoseOffset> = {};
          if (g.targetOffsets && typeof g.targetOffsets === 'object' && !Array.isArray(g.targetOffsets)) {
            for (const [pk, pv] of Object.entries(g.targetOffsets as Record<string, unknown>).slice(0, 32)) {
              if (!pv || typeof pv !== 'object' || Array.isArray(pv)) continue;
              const pvo = pv as Record<string, unknown>;
              const entry: ActingPoseOffset = {};
              const pos = normVec3Opt(pvo.position);
              const rot = normVec3Opt(pvo.rotation);
              const scl = normVec3Opt(pvo.scale);
              if (pos) entry.position = pos;
              if (rot) entry.rotation = rot;
              if (scl) entry.scale = scl;
              if (Object.keys(entry).length > 0) targetOffsets[pk.trim().slice(0, 80)] = entry;
            }
          }
          gestures[gk.trim().slice(0, 64)] = {
            id: typeof g.id === 'string' && g.id.trim() ? g.id.trim().slice(0, 64) : gk.trim().slice(0, 64),
            ...(typeof g.label === 'string' && g.label.trim() ? { label: g.label.trim().slice(0, 80) } : {}),
            ...(typeof g.duration === 'number' && Number.isFinite(g.duration) ? { duration: clamp(g.duration, 0.05, 60) } : {}),
            ...(typeof g.impactOvershoot === 'number' && Number.isFinite(g.impactOvershoot)
              ? { impactOvershoot: clamp(g.impactOvershoot, 0, 1) }
              : {}),
            ...(typeof g.followThroughDelay === 'number' && Number.isFinite(g.followThroughDelay)
              ? { followThroughDelay: clamp(g.followThroughDelay, 0, 2) }
              : {}),
            targetOffsets,
          };
        }
      }
      const habits: ActingHabitSpec[] = [];
      if (Array.isArray(rv.habits)) {
        const validKinds = new Set<ActingHabitKind>(['breathe', 'autoBlink', 'idleSway', 'earTwitch', 'tailWag', 'gazeShift']);
        for (let i = 0; i < Math.min(rv.habits.length, 32); i++) {
          const h = rv.habits[i];
          if (!h || typeof h !== 'object' || Array.isArray(h)) continue;
          const ho = h as Record<string, unknown>;
          if (typeof ho.kind !== 'string' || !validKinds.has(ho.kind as ActingHabitKind)) continue;
          habits.push({
            id: typeof ho.id === 'string' && ho.id.trim() ? ho.id.trim().slice(0, 80) : `habit-${i + 1}`,
            kind: ho.kind as ActingHabitKind,
            ...(typeof ho.targetId === 'string' && ho.targetId.trim() ? { targetId: ho.targetId.trim().slice(0, 160) } : {}),
            ...(typeof ho.speed === 'number' && Number.isFinite(ho.speed) ? { speed: clamp(ho.speed, 0.05, 20) } : {}),
            ...(typeof ho.amplitude === 'number' && Number.isFinite(ho.amplitude) ? { amplitude: clamp(ho.amplitude, 0, 5) } : {}),
            ...(typeof ho.interval === 'number' && Number.isFinite(ho.interval) ? { interval: clamp(ho.interval, 0.2, 60) } : {}),
            ...(typeof ho.seed === 'number' && Number.isFinite(ho.seed) ? { seed: Math.round(ho.seed) } : {}),
            ...(typeof ho.enabled === 'boolean' ? { enabled: ho.enabled } : {}),
          });
        }
      }
      reps[k.trim().slice(0, 64)] = { id: k.trim().slice(0, 64), emotions, gestures, ...(habits.length > 0 ? { habits } : {}) };
    }
    if (Object.keys(reps).length > 0) out.repertoires = reps;
  }

  if (Array.isArray(obj.cueSheet)) {
    const cues: ActingCue[] = [];
    for (let i = 0; i < Math.min(obj.cueSheet.length, 256); i++) {
      const item = obj.cueSheet[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const c = item as Record<string, unknown>;
      if (typeof c.actorId !== 'string' || !c.actorId.trim()) continue;
      if (typeof c.startTime !== 'number' || !Number.isFinite(c.startTime)) continue;
      const cue: ActingCue = {
        id: typeof c.id === 'string' && c.id.trim() ? c.id.trim().slice(0, 120) : `cue-${i + 1}`,
        actorId: c.actorId.trim().slice(0, 120),
        startTime: clamp(c.startTime, 0, 600),
        duration: typeof c.duration === 'number' && Number.isFinite(c.duration) ? clamp(c.duration, 0.05, 600) : 1,
      };
      if (typeof c.emotion === 'string' && c.emotion.trim()) cue.emotion = c.emotion.trim().slice(0, 64);
      if (typeof c.gesture === 'string' && c.gesture.trim()) cue.gesture = c.gesture.trim().slice(0, 64);
      if (typeof c.intensity === 'number' && Number.isFinite(c.intensity)) cue.intensity = clamp(c.intensity, 0, 2);
      if (typeof c.attackSec === 'number' && Number.isFinite(c.attackSec)) cue.attackSec = clamp(c.attackSec, 0, 30);
      if (typeof c.releaseSec === 'number' && Number.isFinite(c.releaseSec)) cue.releaseSec = clamp(c.releaseSec, 0, 30);
      if (typeof c.followThroughDelay === 'number' && Number.isFinite(c.followThroughDelay)) {
        cue.followThroughDelay = clamp(c.followThroughDelay, 0, 2);
      }
      if (typeof c.overshoot === 'number' && Number.isFinite(c.overshoot)) cue.overshoot = clamp(c.overshoot, 0, 1);
      if (typeof c.lookAtTargetId === 'string' && c.lookAtTargetId.trim()) cue.lookAtTargetId = c.lookAtTargetId.trim().slice(0, 160);
      const lp = normVec3Opt(c.lookAtPoint);
      if (lp) cue.lookAtPoint = lp;
      if (typeof c.lipSyncText === 'string' && c.lipSyncText.trim()) cue.lipSyncText = c.lipSyncText.trim().slice(0, 600);
      if (Array.isArray(c.lipSyncEnvelope)) {
        const envPts: Array<[number, number]> = [];
        for (const pt of c.lipSyncEnvelope.slice(0, 256)) {
          if (Array.isArray(pt) && pt.length >= 2 && typeof pt[0] === 'number' && typeof pt[1] === 'number') {
            envPts.push([clamp(pt[0], 0, 600), clamp(pt[1], 0, 1)]);
          }
        }
        if (envPts.length > 0) {
          envPts.sort((a, b) => a[0] - b[0]);
          cue.lipSyncEnvelope = envPts;
        }
      }
      cues.push(cue);
    }
    if (cues.length > 0) out.cueSheet = cues;
  }

  if (Array.isArray(obj.locomotionRoutes)) {
    const validModes = new Set<BipedalLocomotionMode>(['idle', 'walk', 'run', 'jump', 'turn', 'sit', 'sleep']);
    const routes: BipedalLocomotionRoute[] = [];
    for (let i = 0; i < Math.min(obj.locomotionRoutes.length, 32); i++) {
      const item = obj.locomotionRoutes[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const r = item as Record<string, unknown>;
      if (typeof r.actorId !== 'string' || !r.actorId.trim() || !Array.isArray(r.waypoints)) continue;
      const waypoints: BipedalRouteWaypoint[] = [];
      for (const wp of r.waypoints.slice(0, 128)) {
        if (!wp || typeof wp !== 'object' || Array.isArray(wp)) continue;
        const w = wp as Record<string, unknown>;
        const pos = normVec3Opt(w.position);
        if (!pos || typeof w.time !== 'number' || !Number.isFinite(w.time)) continue;
        waypoints.push({
          time: clamp(w.time, 0, 600),
          position: pos,
          ...(typeof w.facingYaw === 'number' && Number.isFinite(w.facingYaw) ? { facingYaw: w.facingYaw } : {}),
          ...(typeof w.mode === 'string' && validModes.has(w.mode as BipedalLocomotionMode)
            ? { mode: w.mode as BipedalLocomotionMode }
            : {}),
          ...(typeof w.jumpHeight === 'number' && Number.isFinite(w.jumpHeight) ? { jumpHeight: clamp(w.jumpHeight, 0.05, 10) } : {}),
        });
      }
      if (waypoints.length === 0) continue;
      waypoints.sort((a, b) => a.time - b.time);
      routes.push({
        id: typeof r.id === 'string' && r.id.trim() ? r.id.trim().slice(0, 120) : `route-${i + 1}`,
        actorId: r.actorId.trim().slice(0, 120),
        ...(typeof r.groundY === 'number' && Number.isFinite(r.groundY) ? { groundY: clamp(r.groundY, -100, 100) } : {}),
        ...(typeof r.stepLength === 'number' && Number.isFinite(r.stepLength) ? { stepLength: clamp(r.stepLength, 0.1, 5) } : {}),
        ...(typeof r.stepHeight === 'number' && Number.isFinite(r.stepHeight) ? { stepHeight: clamp(r.stepHeight, 0.01, 2) } : {}),
        ...(typeof r.hipHeight === 'number' && Number.isFinite(r.hipHeight) ? { hipHeight: clamp(r.hipHeight, 0.05, 5) } : {}),
        ...(typeof r.stanceWidth === 'number' && Number.isFinite(r.stanceWidth) ? { stanceWidth: clamp(r.stanceWidth, 0.04, 3) } : {}),
        waypoints,
      });
    }
    if (routes.length > 0) out.locomotionRoutes = routes;
  }

  return Object.keys(out).length > 0 ? out : undefined;
}
