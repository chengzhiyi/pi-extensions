import type { CompanionEmotion } from "../contract/types.ts";

export interface EulerDelta {
  x: number;
  y: number;
  z: number;
}

export interface ProceduralPoseTarget {
  spine: EulerDelta;
  head: EulerDelta;
  leftArm: EulerDelta;
  rightArm: EulerDelta;
  leftForearm: EulerDelta;
  rightForearm: EulerDelta;
  leftLeg: EulerDelta;
  rightLeg: EulerDelta;
  /** Vertical body bob offset in normalized avatar units. */
  rootYOffset: number;
  /** Subtle horizontal sway offset in normalized avatar units. */
  rootXOffset: number;
  /** Target eye closure [0..1] (0 = open, 1 = fully closed). */
  eyeClose: number;
  /** Weight [0..1] for pointer/ambient gaze tracking on the head. */
  gazeScale: number;
  /** Exponential interpolation speed (higher = snappier transition, e.g. barge-in listening). */
  blendSpeed: number;
}

export interface PoseInput {
  emotion: CompanionEmotion;
  /** Continuous clock in seconds. */
  t: number;
  /** Seconds elapsed since entering the current emotion. */
  stateElapsed: number;
  /** Smoothed audio lip-sync RMS [0..1]. */
  lipRms: number;
  /** Current drag lean angle in radians (from horizontal drag velocity). */
  dragTilt: number;
}

const ZERO: EulerDelta = { x: 0, y: 0, z: 0 };

function e(x = 0, y = 0, z = 0): EulerDelta {
  return { x, y, z };
}

/**
 * Character-space procedural pose library (universal across any GLB/VRM with standard humanoid slots).
 *
 * Sign conventions in parent/character space (+X character left, +Y up, +Z forward toward camera):
 * - Spine / Head (+Y up): +x leans/nods forward, -x leans/looks back; +y turns left; +z tilts toward character right.
 * - Hanging limbs (-Y down): -x swings limb FORWARD/UP; for Left limb +z abducts OUTWARD/UP; for Right limb -z abducts OUTWARD/UP.
 */
export function evaluateProceduralPose(input: PoseInput): ProceduralPoseTarget {
  const { emotion, t, lipRms, dragTilt } = input;
  const lip = Math.max(0, Math.min(1, lipRms));

  switch (emotion) {
    case "listening": {
      const attentive = Math.sin(t * 2.4) * 0.025;
      return {
        spine: e(0.11 + attentive * 0.4, 0, -0.045),
        head: e(-0.07 + attentive, 0, -0.15),
        // Crisp settled posture so any previous working/speaking gesture drops immediately
        leftArm: e(-0.18, 0, -0.08),
        rightArm: e(-0.18, 0, 0.08),
        leftForearm: e(-0.24, -0.08, 0),
        rightForearm: e(-0.24, 0.08, 0),
        leftLeg: ZERO,
        rightLeg: ZERO,
        rootYOffset: Math.sin(t * 2.4) * 0.012,
        rootXOffset: 0,
        eyeClose: 0,
        gazeScale: 1,
        blendSpeed: 18,
      };
    }

    case "thinking": {
      const ponder = Math.sin(t * 1.9);
      const tap = Math.sin(t * 3.1) * 0.055;
      return {
        spine: e(-0.05 + ponder * 0.015, -0.10, 0.05),
        head: e(-0.15 + ponder * 0.025, -0.16, 0.17),
        // Right hand raised high to chin/cheek; left arm relaxed slightly out
        rightArm: e(-1.14, 0.28, 0.24),
        rightForearm: e(-1.12 + tap, 0.28, 0),
        leftArm: e(-0.14, 0, 0.14 + ponder * 0.02),
        leftForearm: e(-0.34, -0.14, 0),
        leftLeg: ZERO,
        rightLeg: ZERO,
        rootYOffset: Math.sin(t * 1.7) * 0.011,
        rootXOffset: 0,
        eyeClose: 0,
        gazeScale: 0.45,
        blendSpeed: 9.5,
      };
    }

    case "working_typing": {
      // Bursty typing cadence: fast alternating forearm taps with brief micro-pauses
      const cadence = 0.65 + 0.35 * Math.sin(t * 2.7);
      const tapL = Math.sin(t * 15.5) * 0.25 * cadence;
      const tapR = Math.sin(t * 15.5 + Math.PI) * 0.25 * cadence;
      const glanceDown = 0.18 + Math.sin(t * 1.9) * 0.095;
      const scanX = Math.sin(t * 2.6) * 0.085;
      return {
        spine: e(0.18 + Math.sin(t * 5.2) * 0.02, Math.sin(t * 2.1) * 0.035, 0),
        head: e(glanceDown, scanX, Math.sin(t * 1.3) * 0.035),
        leftArm: e(-0.82 + tapL * 0.22, -0.16, -0.14),
        rightArm: e(-0.82 + tapR * 0.22, 0.16, 0.14),
        leftForearm: e(-0.68 + tapL, -0.18, 0),
        rightForearm: e(-0.68 + tapR, 0.18, 0),
        leftLeg: ZERO,
        rightLeg: ZERO,
        rootYOffset: Math.sin(t * 5.2) * 0.016,
        rootXOffset: 0,
        eyeClose: 0,
        gazeScale: 0.35,
        blendSpeed: 14,
      };
    }

    case "working_crafting": {
      // Expressive chest-height conducting / sculpting sweeps
      const a = t * 2.9;
      const waveL = Math.sin(a);
      const waveR = Math.cos(a);
      return {
        spine: e(0.06 + Math.sin(a * 0.5) * 0.028, Math.sin(a * 0.7) * 0.13, Math.cos(a * 0.7) * 0.055),
        head: e(0.02 + waveL * 0.06, Math.sin(a * 0.7) * 0.15, -Math.cos(a * 0.7) * 0.06),
        leftArm: e(-1.04 + waveL * 0.30, -0.14 + waveR * 0.14, 0.44 + waveR * 0.28),
        rightArm: e(-1.04 + waveR * 0.30, 0.14 - waveL * 0.14, -0.44 - waveL * 0.28),
        leftForearm: e(-0.66 + Math.sin(a + 0.9) * 0.28, -0.28 + waveR * 0.16, 0),
        rightForearm: e(-0.66 + Math.cos(a + 0.9) * 0.28, 0.28 - waveL * 0.16, 0),
        leftLeg: ZERO,
        rightLeg: ZERO,
        rootYOffset: Math.sin(a) * 0.02,
        rootXOffset: Math.sin(a * 0.7) * 0.015,
        eyeClose: 0,
        gazeScale: 0.5,
        blendSpeed: 11,
      };
    }

    case "working_reading": {
      // Smooth left-to-right reading scan with natural line-return
      const linePhase = (t * 0.48) % 1;
      const scan = linePhase < 0.82
        ? (linePhase / 0.82) * 2 - 1
        : 1 - ((linePhase - 0.82) / 0.18) * 2;
      const subtleBob = Math.sin(t * 1.8) * 0.01;
      return {
        spine: e(0.12 + subtleBob, 0, 0),
        head: e(0.30 + Math.sin(t * 1.4) * 0.02, -scan * 0.24, scan * 0.04),
        leftArm: e(-0.56, -0.14, -0.18),
        rightArm: e(-0.56, 0.14, 0.18),
        leftForearm: e(-0.72 + Math.sin(t * 1.6) * 0.03, -0.28, 0),
        rightForearm: e(-0.72 + Math.cos(t * 1.6) * 0.03, 0.28, 0),
        leftLeg: ZERO,
        rightLeg: ZERO,
        rootYOffset: subtleBob,
        rootXOffset: 0,
        eyeClose: 0,
        gazeScale: 0.22,
        blendSpeed: 9,
      };
    }

    case "working": {
      const pulse = Math.sin(t * 6.4);
      return {
        spine: e(0.10, Math.sin(t * 2.2) * 0.04, 0),
        head: e(0.08 + Math.sin(t * 3.2) * 0.04, Math.sin(t * 2.2) * 0.08, 0),
        leftArm: e(-0.56 + pulse * 0.12, 0, 0.06),
        rightArm: e(-0.56 - pulse * 0.12, 0, -0.06),
        leftForearm: e(-0.48 + pulse * 0.16, -0.12, 0),
        rightForearm: e(-0.48 - pulse * 0.16, 0.12, 0),
        leftLeg: ZERO,
        rightLeg: ZERO,
        rootYOffset: Math.sin(t * 4.8) * 0.016,
        rootXOffset: 0,
        eyeClose: 0,
        gazeScale: 0.55,
        blendSpeed: 12,
      };
    }

    case "speaking": {
      // Voice-energy driven asymmetric open conversational gestures
      const energy = 0.28 + Math.min(1, lip * 2.4) * 0.72;
      const gL = Math.sin(t * 4.1) * 0.24 * energy;
      const gR = Math.cos(t * 3.3) * 0.18 * energy;
      const nod = Math.sin(t * 6.4) * (0.035 + lip * 0.12);
      return {
        spine: e(0.05 + Math.sin(t * 3.2) * 0.025 * energy, Math.sin(t * 1.6) * 0.08, Math.cos(t * 1.8) * 0.035),
        head: e(nod, Math.sin(t * 1.9) * 0.07, Math.sin(t * 2.3) * 0.065),
        leftArm: e(-0.56 - energy * 0.34 + gL, -0.10, 0.30 + energy * 0.34 + gL * 0.5),
        rightArm: e(-0.34 - energy * 0.20 + gR, 0.08, -0.16 - energy * 0.18 - gR * 0.4),
        leftForearm: e(-0.52 - energy * 0.22 + Math.sin(t * 5.0) * 0.18 * energy, 0.20 * energy, 0),
        rightForearm: e(-0.38 - energy * 0.14 + Math.cos(t * 4.4) * 0.14 * energy, -0.14 * energy, 0),
        leftLeg: ZERO,
        rightLeg: ZERO,
        rootYOffset: Math.sin(t * 2.6) * (0.012 + energy * 0.014),
        rootXOffset: 0,
        eyeClose: 0,
        gazeScale: 0.9,
        blendSpeed: 13,
      };
    }

    case "confused":
    case "error": {
      // Lean back slightly + classic high-elbow palms-up shrug silhouette
      const shrugPulse = Math.sin(t * 3.4) * 0.08;
      const errShake = emotion === "error" ? Math.sin(t * 10.5) * 0.085 : 0;
      return {
        spine: e(-0.14, 0, 0.055),
        head: e(-0.08, errShake, 0.22),
        leftArm: e(-0.46, 0, 0.80 + shrugPulse),
        rightArm: e(-0.46, 0, -0.80 - shrugPulse),
        leftForearm: e(-0.92 - shrugPulse, 0.36, 0.46),
        rightForearm: e(-0.92 - shrugPulse, -0.36, -0.46),
        leftLeg: ZERO,
        rightLeg: ZERO,
        rootYOffset: Math.sin(t * 2.2) * 0.012,
        rootXOffset: 0,
        eyeClose: 0,
        gazeScale: 0.85,
        blendSpeed: 12,
      };
    }

    case "happy":
    case "wake": {
      const cheer = Math.sin(t * 7.2);
      const cheerAlt = Math.sin(t * 7.2 + 0.6);
      return {
        spine: e(-0.10 + Math.abs(cheer) * 0.045, Math.sin(t * 3.6) * 0.07, cheer * 0.05),
        head: e(-0.11 + cheer * 0.045, 0, cheer * 0.09),
        // High celebratory overhead V-cheer arms with lively wave
        leftArm: e(-0.24, 0, 2.12 + cheer * 0.22),
        rightArm: e(-0.24, 0, -2.12 - cheer * 0.22),
        leftForearm: e(-0.14, 0, 0.16 + cheerAlt * 0.24),
        rightForearm: e(-0.14, 0, -0.16 - cheerAlt * 0.24),
        leftLeg: e(cheer * 0.12, 0, 0.08),
        rightLeg: e(-cheer * 0.12, 0, -0.08),
        rootYOffset: 0.07 + Math.abs(Math.sin(t * 4.4)) * 0.065,
        rootXOffset: 0,
        eyeClose: 0,
        gazeScale: 0.9,
        blendSpeed: 15,
      };
    }

    case "dragged": {
      // Airborne balance arms + dangling kicking legs lagging behind horizontal dragTilt
      const flail = Math.sin(t * 7.8);
      const kick = Math.sin(t * 8.4);
      const lag = Math.max(-0.35, Math.min(0.35, dragTilt * 1.4));
      return {
        spine: e(0.06, 0, -dragTilt * 0.35),
        head: e(-0.08, 0, dragTilt * 0.45 + flail * 0.04),
        leftArm: e(-0.20, 0, 0.86 + flail * 0.16),
        rightArm: e(-0.20, 0, -0.86 + flail * 0.16),
        leftForearm: e(-0.26, 0, flail * 0.12),
        rightForearm: e(-0.26, 0, -flail * 0.12),
        leftLeg: e(-0.16 + kick * 0.26, 0, 0.10 + lag),
        rightLeg: e(-0.16 - kick * 0.26, 0, -0.10 + lag),
        rootYOffset: 0.045 + Math.sin(t * 5.2) * 0.015,
        rootXOffset: 0,
        eyeClose: 0,
        gazeScale: 0.5,
        blendSpeed: 16,
      };
    }

    case "sleep": {
      const breath = Math.sin(t * 1.05);
      return {
        spine: e(0.15 + breath * 0.022, 0, 0.03),
        head: e(0.34 + breath * 0.03, 0, 0.11),
        leftArm: e(0.08, 0, -0.14),
        rightArm: e(0.08, 0, 0.14),
        leftForearm: e(0.24, 0, 0),
        rightForearm: e(0.24, 0, 0),
        leftLeg: ZERO,
        rightLeg: ZERO,
        rootYOffset: breath * 0.006,
        rootXOffset: 0,
        eyeClose: 0.94,
        gazeScale: 0,
        blendSpeed: 5,
      };
    }

    case "idle":
    default: {
      const breath = Math.sin(t * 1.9);
      const sway = Math.sin(t * 0.85);
      return {
        spine: e(breath * 0.018, sway * 0.025, sway * 0.015),
        head: e(Math.cos(t * 0.65) * 0.02, 0, Math.cos(t * 0.9) * 0.035),
        leftArm: e(Math.sin(t * 1.45) * 0.035, 0, 0.02 + breath * 0.018),
        rightArm: e(-Math.sin(t * 1.45) * 0.035, 0, -0.02 - breath * 0.018),
        leftForearm: e(-0.04 + Math.sin(t * 1.45 + 0.5) * 0.025, 0, 0),
        rightForearm: e(-0.04 - Math.sin(t * 1.45 + 0.5) * 0.025, 0, 0),
        leftLeg: ZERO,
        rightLeg: ZERO,
        rootYOffset: breath * 0.014,
        rootXOffset: 0,
        eyeClose: 0,
        gazeScale: 1,
        blendSpeed: 7,
      };
    }
  }
}
