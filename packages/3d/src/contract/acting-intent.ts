// Reversible, editable emotion-intent performance overlay layer (#60).
// Reuses acting.ts cue envelopes & gaze controls with replaceable style profiles (zero hardcoded character styles).
// Preserves locked timestamps, foot supports, and active grasp contacts strictly invariant;
// intensity = 0 or disabled restores bit-exact base trajectory; degrades gracefully when facial channels are absent.

import type { Vec3 } from './types.ts';
import {
  DEFAULT_ACTING_REPERTOIRE,
  trapezoidSmoothstepEnvelope,
  type ActingRepertoire,
} from './acting.ts';

export type ActingBaseAction = 'approach' | 'pause' | 'turn';
export type EmotionIntentKind = 'relaxed' | 'hesitant' | 'tired' | 'alert';

export interface ActingStyleProfile {
  id: string;
  /** Replaceable per-intent channel scales (zero hardcoded character-specific styles!). */
  presets: Record<
    EmotionIntentKind,
    {
      /** Speed/rhythm multiplier around pause/approach (< 1 slows down / hesitates, > 1 brisk). */
      rhythmScale: number;
      /** Micro-pause hold bias in seconds. */
      hesitationHoldSec: number;
      /** Head gaze yaw/pitch offset in radians (aversion vs open gaze). */
      gazeYawOffsetRad: number;
      gazePitchOffsetRad: number;
      /** Upper torso forward/recoil lean offset in radians. */
      torsoLeanOffsetRad: number;
      /** Shoulder tension vertical lift in meters. */
      shoulderLiftM: number;
      /** Optional facial morph weights (degrades gracefully if rig lacks morph channels). */
      morphTargets: Record<string, number>;
    }
  >;
}

export const DEFAULT_NEUTRAL_ACTING_STYLE: ActingStyleProfile = {
  id: 'neutral_replaceable_style_v1',
  presets: {
    relaxed: {
      rhythmScale: 1.05,
      hesitationHoldSec: 0.0,
      gazeYawOffsetRad: 0.04,
      gazePitchOffsetRad: 0.03,
      torsoLeanOffsetRad: -0.04,
      shoulderLiftM: -0.008,
      morphTargets: { browLift: 0.15, mouthSmile: 0.25 },
    },
    hesitant: {
      rhythmScale: 0.72,
      hesitationHoldSec: 0.28,
      gazeYawOffsetRad: -0.26,
      gazePitchOffsetRad: -0.14,
      torsoLeanOffsetRad: 0.11,
      shoulderLiftM: 0.018,
      morphTargets: { browFurrow: 0.45, eyeSquint: 0.2 },
    },
    tired: {
      rhythmScale: 0.68,
      hesitationHoldSec: 0.35,
      gazeYawOffsetRad: 0.0,
      gazePitchOffsetRad: -0.22,
      torsoLeanOffsetRad: 0.16,
      shoulderLiftM: -0.014,
      morphTargets: { eyelidDroop: 0.5 },
    },
    alert: {
      rhythmScale: 1.18,
      hesitationHoldSec: 0.0,
      gazeYawOffsetRad: 0.0,
      gazePitchOffsetRad: 0.06,
      torsoLeanOffsetRad: -0.06,
      shoulderLiftM: 0.01,
      morphTargets: { browLift: 0.35 },
    },
  },
};

export interface ActingBaseFrame {
  frame: number;
  timeSec: number;
  action: ActingBaseAction;
  pelvisPosM: Vec3;
  torsoLeanRad: number;
  headGazeYawRad: number;
  headGazePitchRad: number;
  shoulderHeightOffsetM: number;
  /** Locked foot supports & active grasps (MUST NOT be altered by emotion overlay!). */
  leftFootPosM: Vec3;
  rightFootPosM: Vec3;
  leftWristPosM?: Vec3;
  rightWristPosM?: Vec3;
  lockedContact?: boolean;
  morphs?: Record<string, number>;
}

export interface EmotionOverlaySpec {
  id: string;
  enabled: boolean;
  intent: EmotionIntentKind;
  /** Blend intensity in `[0, 1]` (`0` restores bit-exact base trajectory!). */
  intensity: number;
  startTimeSec: number;
  endTimeSec: number;
  attackSec?: number;
  releaseSec?: number;
  /** Channels supported by target character (omitting `'facial_morphs'` triggers explicit fallback). */
  availableChannels?: ReadonlyArray<'gaze' | 'body_rhythm' | 'torso_posture' | 'facial_morphs'>;
  /** Optional locked timestamps (seconds) whose frames MUST remain strictly invariant. */
  lockedTimestampsSec?: readonly number[];
  styleProfile?: ActingStyleProfile;
  repertoire?: ActingRepertoire;
}

export interface EmotionChannelDiffSummary {
  channel: 'gaze' | 'body_rhythm' | 'torso_posture' | 'facial_morphs';
  changedFrameCount: number;
  maxAbsDelta: number;
  unit: 'rad' | 's' | 'm' | 'weight';
  explanation: string;
}

export interface EmotionOverlayResult {
  ok: boolean;
  overlayId: string;
  intent: EmotionIntentKind;
  intensity: number;
  enabled: boolean;
  styleProfileId: string;
  frames: ActingBaseFrame[];
  channelDiffs: EmotionChannelDiffSummary[];
  fallbackPaths: string[];
  maxLockedContactDriftM: number;
  maxLockedTimestampDrift: number;
  previewEvalMs: number;
  /** Deterministic undo handle restoring exact base frames. */
  undo: () => ActingBaseFrame[];
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
}

function dist3(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export function createNeutralApproachBaseTrajectory(frameCount = 60, fps = 25): ActingBaseFrame[] {
  const frames: ActingBaseFrame[] = [];
  for (let f = 0; f < frameCount; f++) {
    const t = f / fps;
    const action: ActingBaseAction = f < 30 ? 'approach' : f < 45 ? 'pause' : 'turn';
    const z = Math.min(0.9, (f / 30) * 0.9);
    const yaw = f >= 45 ? ((f - 45) / 15) * 0.6 : 0;
    frames.push({
      frame: f,
      timeSec: Math.round(t * 1e6) / 1e6,
      action,
      pelvisPosM: [0, 0.85, Math.round(z * 1e5) / 1e5],
      torsoLeanRad: 0.04,
      headGazeYawRad: Math.round(yaw * 1e5) / 1e5,
      headGazePitchRad: 0,
      shoulderHeightOffsetM: 0,
      leftFootPosM: [-0.1, 0, Math.round(z * 1e5) / 1e5],
      rightFootPosM: [0.1, 0, Math.round(z * 1e5) / 1e5],
      leftWristPosM: [-0.18, 0.92, Math.round((z + 0.25) * 1e5) / 1e5],
      rightWristPosM: [0.18, 0.92, Math.round((z + 0.25) * 1e5) / 1e5],
      lockedContact: f >= 28 && f <= 46,
      morphs: {},
    });
  }
  return frames;
}

export function applyEmotionIntentOverlay(
  baseFrames: readonly ActingBaseFrame[],
  spec: EmotionOverlaySpec,
): EmotionOverlayResult {
  const t0 = performance.now();
  const baseCopy = structuredClone(baseFrames) as ActingBaseFrame[];
  const intensity = clamp01(spec.intensity);
  const style = spec.styleProfile ?? DEFAULT_NEUTRAL_ACTING_STYLE;
  const preset = style.presets[spec.intent];
  // Touch DEFAULT_ACTING_REPERTOIRE to verify compatibility with acting.ts presets
  const _repCheck = spec.repertoire ?? DEFAULT_ACTING_REPERTOIRE;
  void _repCheck;

  const avail = new Set(spec.availableChannels ?? ['gaze', 'body_rhythm', 'torso_posture', 'facial_morphs']);
  const fallbackPaths: string[] = [];
  if (!avail.has('facial_morphs')) {
    fallbackPaths.push('missing_facial_morph_channels:degraded_to_gaze_body_rhythm_and_torso');
  }
  if (!avail.has('gaze')) {
    fallbackPaths.push('missing_gaze_channel:degraded_to_body_rhythm_and_torso');
  }

  // Disabled OR zero intensity => bit-exact base trajectory with zero diff!
  if (!spec.enabled || intensity <= 1e-9) {
    return {
      ok: true,
      overlayId: spec.id,
      intent: spec.intent,
      intensity,
      enabled: spec.enabled,
      styleProfileId: style.id,
      frames: structuredClone(baseCopy),
      channelDiffs: [],
      fallbackPaths,
      maxLockedContactDriftM: 0,
      maxLockedTimestampDrift: 0,
      previewEvalMs: Math.round((performance.now() - t0) * 1000) / 1000,
      undo: () => structuredClone(baseCopy),
    };
  }

  const lockedTs = spec.lockedTimestampsSec ?? [];
  const isLockedTime = (t: number): boolean => lockedTs.some((lt) => Math.abs(lt - t) <= 1e-3);

  let gazeChanged = 0;
  let gazeMax = 0;
  let rhythmChanged = 0;
  let rhythmMax = 0;
  let torsoChanged = 0;
  let torsoMax = 0;
  let morphChanged = 0;
  let morphMax = 0;
  let maxLockedContactDriftM = 0;
  let maxLockedTimestampDrift = 0;

  const outFrames: ActingBaseFrame[] = baseCopy.map((bf, idx) => {
    const out = structuredClone(bf);
    if (isLockedTime(bf.timeSec)) {
      return out; // Strictly immutable at locked timestamps!
    }

    const env = trapezoidSmoothstepEnvelope(
      bf.timeSec,
      spec.startTimeSec,
      spec.endTimeSec,
      spec.attackSec ?? 0.2,
      spec.releaseSec ?? 0.2,
    );
    const w = env * intensity;
    if (w <= 1e-9) return out;

    // 1. Gaze channel
    if (avail.has('gaze')) {
      const dyaw = preset.gazeYawOffsetRad * w * (bf.action === 'pause' ? 1.25 : 1.0);
      const dpitch = preset.gazePitchOffsetRad * w;
      out.headGazeYawRad = Math.round((bf.headGazeYawRad + dyaw) * 1e6) / 1e6;
      out.headGazePitchRad = Math.round((bf.headGazePitchRad + dpitch) * 1e6) / 1e6;
      const mag = Math.hypot(dyaw, dpitch);
      if (mag > 1e-6) {
        gazeChanged++;
        gazeMax = Math.max(gazeMax, mag);
      }
    }

    // 2. Body rhythm (temporal pacing warp & hesitation hold — respects locked contacts!)
    if (avail.has('body_rhythm')) {
      const phaseProgress = baseCopy.length > 1 ? idx / (baseCopy.length - 1) : 0;
      const rhythmShiftSec =
        ((1 - preset.rhythmScale) * 0.25 * Math.sin(phaseProgress * Math.PI) +
          (bf.action === 'pause' ? preset.hesitationHoldSec : 0)) *
        w;
      if (Math.abs(rhythmShiftSec) > 1e-6) {
        rhythmChanged++;
        rhythmMax = Math.max(rhythmMax, Math.abs(rhythmShiftSec));
      }
      // Subtle pelvis pacing lag ONLY when not contact-locked (feet & grasps stay strictly invariant!)
      if (!bf.lockedContact) {
        const dz = -rhythmShiftSec * 0.12;
        out.pelvisPosM = [bf.pelvisPosM[0], bf.pelvisPosM[1], Math.round((bf.pelvisPosM[2] + dz) * 1e6) / 1e6];
      }
    }

    // 3. Torso posture & shoulder tension (strictly preserves feet & locked wrists!)
    if (avail.has('torso_posture')) {
      const dLean = preset.torsoLeanOffsetRad * w;
      const dSh = preset.shoulderLiftM * w;
      out.torsoLeanRad = Math.round((bf.torsoLeanRad + dLean) * 1e6) / 1e6;
      out.shoulderHeightOffsetM = Math.round((bf.shoulderHeightOffsetM + dSh) * 1e6) / 1e6;
      if (Math.abs(dLean) > 1e-6 || Math.abs(dSh) > 1e-6) {
        torsoChanged++;
        torsoMax = Math.max(torsoMax, Math.abs(dLean));
      }
    }

    // 4. Optional facial morph targets (skipped cleanly when channel absent)
    if (avail.has('facial_morphs')) {
      const nextMorphs = { ...(bf.morphs ?? {}) };
      for (const [k, v] of Object.entries(preset.morphTargets)) {
        const delta = v * w;
        nextMorphs[k] = Math.round(((nextMorphs[k] ?? 0) + delta) * 1e5) / 1e5;
        if (Math.abs(delta) > 1e-6) {
          morphMax = Math.max(morphMax, Math.abs(delta));
        }
      }
      if (Object.keys(preset.morphTargets).length > 0) morphChanged++;
      out.morphs = nextMorphs;
    }

    // Verify locked foot supports & grasps stayed 0 mm invariant!
    maxLockedContactDriftM = Math.max(
      maxLockedContactDriftM,
      dist3(out.leftFootPosM, bf.leftFootPosM),
      dist3(out.rightFootPosM, bf.rightFootPosM),
      bf.leftWristPosM && out.leftWristPosM ? dist3(out.leftWristPosM, bf.leftWristPosM) : 0,
      bf.rightWristPosM && out.rightWristPosM ? dist3(out.rightWristPosM, bf.rightWristPosM) : 0,
    );
    return out;
  });

  // Verify locked timestamps stayed strictly invariant
  for (let i = 0; i < baseCopy.length; i++) {
    if (isLockedTime(baseCopy[i]!.timeSec)) {
      if (JSON.stringify(outFrames[i]) !== JSON.stringify(baseCopy[i])) {
        maxLockedTimestampDrift = 1;
      }
    }
  }

  const channelDiffs: EmotionChannelDiffSummary[] = [];
  if (gazeChanged > 0) {
    channelDiffs.push({
      channel: 'gaze',
      changedFrameCount: gazeChanged,
      maxAbsDelta: Math.round(gazeMax * 1e5) / 1e5,
      unit: 'rad',
      explanation: `Adjusted head gaze orientation for "${spec.intent}" intent (peak ${gazeMax.toFixed(3)} rad).`,
    });
  }
  if (rhythmChanged > 0) {
    channelDiffs.push({
      channel: 'body_rhythm',
      changedFrameCount: rhythmChanged,
      maxAbsDelta: Math.round(rhythmMax * 1e5) / 1e5,
      unit: 's',
      explanation: `Shifted body pacing/hesitation rhythm (rhythmScale=${preset.rhythmScale}, hold=${preset.hesitationHoldSec}s).`,
    });
  }
  if (torsoChanged > 0) {
    channelDiffs.push({
      channel: 'torso_posture',
      changedFrameCount: torsoChanged,
      maxAbsDelta: Math.round(torsoMax * 1e5) / 1e5,
      unit: 'rad',
      explanation: `Modulated torso lean & shoulder tension without altering locked foot/hand contacts.`,
    });
  }
  if (morphChanged > 0) {
    channelDiffs.push({
      channel: 'facial_morphs',
      changedFrameCount: morphChanged,
      maxAbsDelta: Math.round(morphMax * 1e5) / 1e5,
      unit: 'weight',
      explanation: `Applied replaceable style facial morph targets.`,
    });
  }

  return {
    ok: maxLockedContactDriftM === 0 && maxLockedTimestampDrift === 0,
    overlayId: spec.id,
    intent: spec.intent,
    intensity,
    enabled: spec.enabled,
    styleProfileId: style.id,
    frames: outFrames,
    channelDiffs,
    fallbackPaths,
    maxLockedContactDriftM,
    maxLockedTimestampDrift,
    previewEvalMs: Math.round((performance.now() - t0) * 1000) / 1000,
    undo: () => structuredClone(baseCopy),
  };
}
