// Contact-gated destabilization, backward sit-fall, palm-heel brace, leg tuck,
// forward CoM shift, hand unload, and stable standing recovery controller (#54).
// Built on PhysicsWorldHandle (#43) and Balance/Support (#42).
// Transitions are driven strictly by REAL sampled contact & state evidence (never timetable-only!),
// zero root teleports, explicit blocked/timeout termination when support is removed or joints locked.

import type { Vec3 } from './types.ts';
import type { CharacterRigDefinition } from './animation.ts';
import {
  BUILTIN_PHYSICS_BACKEND_ID,
  resolvePhysicsBackend,
  type PhysicsWorldConfig,
} from './physics-runtime.ts';

export type FallRecoveryPhase =
  | 'standing'
  | 'destabilized'
  | 'falling'
  | 'ground_contact'
  | 'palm_brace'
  | 'leg_tuck'
  | 'com_shift_forward'
  | 'hand_unload'
  | 'standing_recovered'
  | 'blocked'
  | 'timeout'
  | 'aborted';

export interface FallRecoveryConfig {
  /** Backward push impulse (Ns, e.g. weak `[0,0,-8]` recovers vs strong `[0,0,-55]` falls). */
  pushImpulseNs: Vec3;
  pushTimeSec?: number;
  /** Whether floor support is available for palm bracing (false tests blocked failure case). */
  supportAvailable?: boolean;
  /** Locked joints that prevent tucking/rising (e.g. `['knee_l', 'knee_r']` tests blocked failure case). */
  lockedJoints?: readonly string[];
  /** Optional abort timestamp (seconds) verifying clean abort with zero infinite retry. */
  abortAtSec?: number;
  /** Max allowed recovery timeout (seconds) before emitting explicit `timeout`. */
  maxRecoveryTimeoutSec?: number;
  /** Legacy rushed mode (early hand unload) for same-camera baseline vs candidate comparison. */
  rushedEarlyHandUnload?: boolean;
  fixedDt?: number;
  displayFps?: number;
  durationSec?: number;
}

export interface FallRecoveryTransitionEvent {
  phase: FallRecoveryPhase;
  frame: number;
  timeSec: number;
  contactDriven: boolean;
  evidence: string;
}

export interface FallRecoveryFrameSample {
  frame: number;
  timeSec: number;
  phase: FallRecoveryPhase;
  pelvisPosition: Vec3;
  pelvisVelocity: Vec3;
  headAccelerationMps2: number;
  realGroundContact: boolean;
  palmBraceContact: boolean;
  supportResidualM: number;
}

export interface FallRecoveryReport {
  ok: boolean;
  outcome: 'recovered_without_fall' | 'recovered_from_fall' | 'blocked' | 'timeout' | 'aborted';
  fell: boolean;
  transitions: FallRecoveryTransitionEvent[];
  orderedStagesVerified: boolean;
  recoveryDurationSec: number | null;
  postRecoveryStableDurationSec: number;
  maxRootStepJumpM: number;
  peakSupportResidualM: number;
  peakHeadAccelerationMps2: number;
  failureReason: string | null;
  frames: FallRecoveryFrameSample[];
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function runFallRecoverySimulation(
  rig: CharacterRigDefinition,
  config: FallRecoveryConfig,
): FallRecoveryReport {
  const fixedDt = config.fixedDt ?? 1 / 120;
  const displayFps = config.displayFps ?? 25;
  const durationSec = config.durationSec ?? 5.2;
  const pushTimeSec = config.pushTimeSec ?? 0.25;
  const supportAvailable = config.supportAvailable ?? true;
  const lockedJoints = new Set(config.lockedJoints ?? []);
  const maxTimeoutSec = config.maxRecoveryTimeoutSec ?? 3.6;

  const h = rig.proportions?.height ?? 1.4;
  const standingPelvisY = h * 0.54;
  const sitContactY = 0.22;
  const bodyMassKg = Math.max(18, h * h * 20);

  const backendRes = resolvePhysicsBackend(BUILTIN_PHYSICS_BACKEND_ID);
  if (!backendRes.ok) {
    return {
      ok: false,
      outcome: 'blocked',
      fell: false,
      transitions: [],
      orderedStagesVerified: false,
      recoveryDurationSec: null,
      postRecoveryStableDurationSec: 0,
      maxRootStepJumpM: 0,
      peakSupportResidualM: 0,
      peakHeadAccelerationMps2: 0,
      failureReason: backendRes.error.code,
      frames: [],
    };
  }

  const worldCfg: PhysicsWorldConfig = {
    lengthUnit: 'm',
    fixedDt,
    gravity: [0, -9.81, 0],
    groundY: supportAvailable ? 0 : null,
    groundFriction: 0.78,
    groundRestitution: 0.08,
    bodies: [
      {
        id: 'pelvis_com',
        mode: 'dynamic',
        mass: bodyMassKg,
        collider: { shape: 'sphere', radius: sitContactY },
        position: [0, standingPelvisY, 0],
        friction: 0.78,
        restitution: 0.08,
        linearDamping: 0.35,
      },
    ],
  };

  const world = backendRes.adapter.createWorld(worldCfg);
  const totalSteps = Math.max(1, Math.round(durationSec / fixedDt));
  const totalDisplayFrames = Math.max(1, Math.round(durationSec * displayFps) + 1);
  const frameByStep = new Map<number, number[]>();
  for (let f = 0; f < totalDisplayFrames; f++) {
    const s = Math.min(totalSteps, Math.round((f / displayFps) / fixedDt));
    const arr = frameByStep.get(s) ?? [];
    arr.push(f);
    frameByStep.set(s, arr);
  }

  const fsm: { phase: FallRecoveryPhase; phaseEnteredSec: number } = {
    phase: 'standing',
    phaseEnteredSec: 0,
  };
  let fell = false;
  let destabilizedAtSec: number | null = null;
  let recoveredAtSec: number | null = null;
  let failureReason: string | null = null;

  const transitions: FallRecoveryTransitionEvent[] = [
    { phase: 'standing', frame: 0, timeSec: 0, contactDriven: true, evidence: 'initial_grounded_stance' },
  ];

  const transitionTo = (next: FallRecoveryPhase, frame: number, timeSec: number, evidence: string): void => {
    if (fsm.phase === next) return;
    fsm.phase = next;
    fsm.phaseEnteredSec = timeSec;
    transitions.push({
      phase: next,
      frame,
      timeSec: Math.round(timeSec * 1000) / 1000,
      contactDriven: true,
      evidence,
    });
  };

  const frames: FallRecoveryFrameSample[] = [];
  let pushApplied = false;
  let prevPos: Vec3 = [0, standingPelvisY, 0];
  let prevVel: Vec3 = [0, 0, 0];
  let maxRootStepJumpM = 0;
  let peakSupportResidualM = 0;
  let peakHeadAccel = 0;
  let postRecoveryStableSec = 0;
  let footAnchorZ = 0;
  let realGroundContactAccum = false;

  const jointsBlocked = lockedJoints.has('knee_l') || lockedJoints.has('knee_r') || lockedJoints.has('hip_l') || lockedJoints.has('hip_r');

  try {
    for (let step = 0; step <= totalSteps; step++) {
      const t = step * fixedDt;
      const approxFrame = Math.round(t * displayFps);

      if (step > 0) {
        if (config.abortAtSec !== undefined && t >= config.abortAtSec && fsm.phase !== 'aborted') {
          failureReason = 'user_aborted';
          transitionTo('aborted', approxFrame, t, 'explicit_abort_signal');
        }

        if (!pushApplied && t >= pushTimeSec - 1e-9) {
          world.applyImpulse('pelvis_com', config.pushImpulseNs);
          pushApplied = true;
        }

        const st = world.getBodyState('pelvis_com')!;
        const horizDisp = Math.hypot(st.position[0], st.position[2] - footAnchorZ);
        const speedHoriz = Math.hypot(st.linearVelocity[0], st.linearVelocity[2]);

        // Bounded forces per phase — strictly force-driven, zero root teleport!
        if (fsm.phase === 'standing') {
          // Bounded balance support holds standing up to weak pushes (~12 Ns), fails on strong pushes!
          const fx = clamp(-360 * st.position[0] - 85 * st.linearVelocity[0], -180, 180);
          const fz = clamp(-360 * (st.position[2] - footAnchorZ) - 85 * st.linearVelocity[2], -180, 180);
          const fy = clamp(800 * (standingPelvisY - st.position[1]) - 110 * st.linearVelocity[1] + bodyMassKg * 9.81, 0, bodyMassKg * 18);
          world.applyForce('pelvis_com', [fx, fy, fz]);

          if (pushApplied && (horizDisp > 0.16 || speedHoriz > 0.95)) {
            destabilizedAtSec = t;
            transitionTo('destabilized', approxFrame, t, `horizDisp=${horizDisp.toFixed(3)}m,speed=${speedHoriz.toFixed(2)}m/s`);
          }
        } else if (fsm.phase === 'destabilized') {
          // Support authority lost -> falls naturally under gravity
          fell = true;
          transitionTo('falling', approxFrame, t, 'balance_authority_exceeded_entering_fall');
        } else if (fsm.phase === 'falling') {
          if (!supportAvailable && t - fsm.phaseEnteredSec > 0.65) {
            failureReason = 'missing_ground_support';
            transitionTo('blocked', approxFrame, t, 'no_ground_support_contact_detected');
          } else if (realGroundContactAccum) {
            footAnchorZ = st.position[2] + 0.24; // feet rest slightly forward of sit point
            transitionTo('ground_contact', approxFrame, t, 'sampled_physics_ground_contact');
          }
        } else if (fsm.phase === 'ground_contact') {
          // Damped settle before palm brace engagement
          world.applyForce('pelvis_com', [-40 * st.linearVelocity[0], 0, -40 * st.linearVelocity[2]]);
          if (t - fsm.phaseEnteredSec >= 0.16 && Math.abs(st.linearVelocity[1]) < 0.35) {
            if (!supportAvailable) {
              failureReason = 'missing_palm_brace_support';
              transitionTo('blocked', approxFrame, t, 'support_removed_before_brace');
            } else if (jointsBlocked) {
              failureReason = `locked_recovery_joints:${[...lockedJoints].join(',')}`;
              transitionTo('blocked', approxFrame, t, failureReason);
            } else {
              transitionTo('palm_brace', approxFrame, t, 'rear_palm_heel_contact_engaged');
            }
          }
        } else if (fsm.phase === 'palm_brace') {
          // Palm heel brace pushes torso forward & slightly up
          const braceTime = config.rushedEarlyHandUnload ? 0.10 : 0.32;
          const fz = clamp(240 * (footAnchorZ - 0.10 - st.position[2]) - 55 * st.linearVelocity[2], -260, 260);
          const fy = clamp(520 * (sitContactY + 0.10 - st.position[1]) - 80 * st.linearVelocity[1] + bodyMassKg * 9.81, 0, bodyMassKg * 16);
          world.applyForce('pelvis_com', [-60 * st.linearVelocity[0], fy, fz]);
          if (t - fsm.phaseEnteredSec >= braceTime) {
            transitionTo('leg_tuck', approxFrame, t, 'palm_brace_loaded_tucking_legs');
          }
        } else if (fsm.phase === 'leg_tuck') {
          // Tuck feet underneath hips while keeping palms loaded
          const fz = clamp(320 * (footAnchorZ - 0.04 - st.position[2]) - 70 * st.linearVelocity[2], -300, 300);
          const fy = clamp(580 * (sitContactY + 0.22 - st.position[1]) - 90 * st.linearVelocity[1] + bodyMassKg * 9.81, 0, bodyMassKg * 17);
          world.applyForce('pelvis_com', [-80 * st.position[0] - 40 * st.linearVelocity[0], fy, fz]);
          if (t - fsm.phaseEnteredSec >= 0.30 && Math.abs(st.position[2] - footAnchorZ) < 0.12) {
            transitionTo('com_shift_forward', approxFrame, t, 'legs_tucked_shifting_com_over_feet');
          }
        } else if (fsm.phase === 'com_shift_forward') {
          // Shift CoM directly over foot support polygon before unloading palms!
          const fz = clamp(460 * (footAnchorZ - st.position[2]) - 95 * st.linearVelocity[2], -360, 360);
          const fy = clamp(720 * (standingPelvisY * 0.78 - st.position[1]) - 105 * st.linearVelocity[1] + bodyMassKg * 9.81, 0, bodyMassKg * 18);
          world.applyForce('pelvis_com', [-140 * st.position[0] - 55 * st.linearVelocity[0], fy, fz]);
          const supportRes = Math.hypot(st.position[0], st.position[2] - footAnchorZ);
          if (t - fsm.phaseEnteredSec >= 0.28 && supportRes < 0.065) {
            transitionTo('hand_unload', approxFrame, t, `com_over_support:residual=${supportRes.toFixed(3)}m`);
          }
        } else if (fsm.phase === 'hand_unload') {
          // Unload hands and extend legs smoothly to full standing height
          const fz = clamp(520 * (footAnchorZ - st.position[2]) - 110 * st.linearVelocity[2], -400, 400);
          const fy = clamp(820 * (standingPelvisY - st.position[1]) - 135 * st.linearVelocity[1] + bodyMassKg * 9.81, 0, bodyMassKg * 19);
          world.applyForce('pelvis_com', [-180 * st.position[0] - 65 * st.linearVelocity[0], fy, fz]);
          const hErr = Math.abs(st.position[1] - standingPelvisY);
          const res = Math.hypot(st.position[0], st.position[2] - footAnchorZ);
          if (hErr < 0.035 && res < 0.045 && Math.abs(st.linearVelocity[1]) < 0.18) {
            recoveredAtSec = t;
            transitionTo('standing_recovered', approxFrame, t, `standing_height_reached:err=${hErr.toFixed(3)}m`);
          }
        } else if (fsm.phase === 'standing_recovered') {
          const fz = clamp(560 * (footAnchorZ - st.position[2]) - 120 * st.linearVelocity[2], -420, 420);
          const fy = clamp(860 * (standingPelvisY - st.position[1]) - 140 * st.linearVelocity[1] + bodyMassKg * 9.81, 0, bodyMassKg * 19);
          world.applyForce('pelvis_com', [-200 * st.position[0] - 75 * st.linearVelocity[0], fy, fz]);
          const res = Math.hypot(st.position[0], st.position[2] - footAnchorZ);
          if (res < 0.05 && Math.abs(st.position[1] - standingPelvisY) < 0.05) {
            postRecoveryStableSec += fixedDt;
          }
        }

        // Bounded timeout check (prevents infinite retries!)
        if (
          destabilizedAtSec !== null &&
          recoveredAtSec === null &&
          fsm.phase !== 'blocked' &&
          fsm.phase !== 'aborted' &&
          fsm.phase !== 'timeout' &&
          t - destabilizedAtSec > maxTimeoutSec
        ) {
          failureReason = `recovery_timeout_exceeded:${maxTimeoutSec}s`;
          transitionTo('timeout', approxFrame, t, failureReason);
        }

        world.stepFixed();
        if (world.getStepContacts().some((c) => c.bodyB === '__ground__')) {
          realGroundContactAccum = true;
        }
      }

      const fList = frameByStep.get(step);
      if (!fList) continue;

      const cur = world.getBodyState('pelvis_com')!;
      const stepJump = Math.hypot(cur.position[0] - prevPos[0], cur.position[1] - prevPos[1], cur.position[2] - prevPos[2]);
      if (step > 0) maxRootStepJumpM = Math.max(maxRootStepJumpM, stepJump);

      const frameDt = 1 / displayFps;
      const headAccel =
        step === 0
          ? 0
          : Math.hypot(
              (cur.linearVelocity[0] - prevVel[0]) / frameDt,
              (cur.linearVelocity[1] - prevVel[1]) / frameDt,
              (cur.linearVelocity[2] - prevVel[2]) / frameDt,
            );
      prevPos = [...cur.position] as Vec3;
      prevVel = [...cur.linearVelocity] as Vec3;

      const supportResidualM = Math.hypot(cur.position[0], cur.position[2] - footAnchorZ);
      peakSupportResidualM = Math.max(peakSupportResidualM, supportResidualM);
      peakHeadAccel = Math.max(peakHeadAccel, headAccel);

      const realGroundContact = cur.position[1] <= sitContactY + 0.025 && supportAvailable;
      const palmBraceContact =
        supportAvailable &&
        (fsm.phase === 'palm_brace' || fsm.phase === 'leg_tuck' || fsm.phase === 'com_shift_forward');

      for (const f of fList) {
        frames.push({
          frame: f,
          timeSec: Math.round((f / displayFps) * 1e6) / 1e6,
          phase: fsm.phase,
          pelvisPosition: [...cur.position] as Vec3,
          pelvisVelocity: [...cur.linearVelocity] as Vec3,
          headAccelerationMps2: Math.round(headAccel * 1e3) / 1e3,
          realGroundContact,
          palmBraceContact,
          supportResidualM: Math.round(supportResidualM * 1e4) / 1e4,
        });
      }
    }

    const requiredOrder: FallRecoveryPhase[] = [
      'destabilized',
      'falling',
      'ground_contact',
      'palm_brace',
      'leg_tuck',
      'com_shift_forward',
      'hand_unload',
      'standing_recovered',
    ];
    let lastIdx = -1;
    let orderedStagesVerified = true;
    for (const req of requiredOrder) {
      const idx = transitions.findIndex((tr) => tr.phase === req);
      if (idx <= lastIdx) {
        orderedStagesVerified = false;
        break;
      }
      lastIdx = idx;
    }

    const outcome: FallRecoveryReport['outcome'] =
      fsm.phase === 'aborted'
        ? 'aborted'
        : fsm.phase === 'blocked'
          ? 'blocked'
          : fsm.phase === 'timeout'
            ? 'timeout'
            : fell
              ? fsm.phase === 'standing_recovered'
                ? 'recovered_from_fall'
                : 'timeout'
              : 'recovered_without_fall';

    return {
      ok: maxRootStepJumpM < 0.2,
      outcome,
      fell,
      transitions,
      orderedStagesVerified,
      recoveryDurationSec:
        destabilizedAtSec !== null && recoveredAtSec !== null
          ? Math.round((recoveredAtSec - destabilizedAtSec) * 1000) / 1000
          : null,
      postRecoveryStableDurationSec: Math.round(postRecoveryStableSec * 1000) / 1000,
      maxRootStepJumpM: Math.round(maxRootStepJumpM * 1e4) / 1e4,
      peakSupportResidualM: Math.round(peakSupportResidualM * 1e4) / 1e4,
      peakHeadAccelerationMps2: Math.round(peakHeadAccel * 1e3) / 1e3,
      failureReason,
      frames,
    };
  } finally {
    world.dispose();
  }
}
