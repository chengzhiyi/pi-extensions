// Declarative performance sequence planner & deterministic validator.
// Composes versioned motion assets, reversible emotion overlays, and paired contact
// into 4 ordered checkable beats (approach -> notice -> hesitate -> handover) constrained strictly to
// declared local assets (no invented capabilities, no external model service, no host modifications).

import type { CharacterRigDefinition } from './animation.ts';
import type { LocalMotionAssetLibrary } from './motion-assets.ts';
import {
  applyEmotionIntentOverlay,
  createNeutralApproachBaseTrajectory,
  type EmotionIntentKind,
} from './acting-intent.ts';
import { runPairedInteraction } from './paired-contact.ts';

export type SequenceBeatKind = 'approach' | 'notice' | 'hesitate' | 'handover';

export interface SequenceBeatSpec {
  beatId: string;
  kind: SequenceBeatKind;
  actorIds: string[];
  startSec: number;
  endSec: number;
  /** Must resolve to a declared asset in LocalMotionAssetLibrary (when required by beat). */
  assetId: string;
  pinnedAssetVersion?: string;
  emotionIntent?: { intent: EmotionIntentKind; intensity: number };
  contactIntent?: {
    kind: 'foot_stance' | 'gaze_lock' | 'hand_hold' | 'light_handover';
    effectorSlot: string;
    exclusive?: boolean;
  };
  locked?: boolean;
}

export interface SequenceCameraTrack {
  id: string;
  locked: boolean;
  shotCues: Array<{ timeSec: number; cameraId: string }>;
}

export interface SequencePlanInput {
  planId: string;
  totalDurationSec: number;
  fps?: number;
  camera: SequenceCameraTrack;
  beats: SequenceBeatSpec[];
}

export type SequenceConflictCode =
  | 'missing_asset'
  | 'insufficient_duration'
  | 'beat_order_invalid'
  | 'contact_conflict'
  | 'locked_beat_violation'
  | 'locked_camera_violation';

export interface SequencePlanConflict {
  code: SequenceConflictCode;
  beatId?: string;
  message: string;
}

export interface CompiledSequenceBeat {
  beatId: string;
  kind: SequenceBeatKind;
  actorIds: string[];
  startSec: number;
  endSec: number;
  startFrame: number;
  endFrame: number;
  assetId: string;
  resolvedVersion: string;
  resolvedSha256: string;
  emotionIntent: { intent: EmotionIntentKind; intensity: number } | null;
  contactIntent: SequenceBeatSpec['contactIntent'] | null;
  locked: boolean;
}

export interface SequencePreviewBeatEvent {
  beatId: string;
  kind: SequenceBeatKind;
  startFrame: number;
  endFrame: number;
  summary: string;
  previewFramesCount: number;
  /** Anonymous visual-only beat cue suitable for blind-review packets (zero script/intent leak!). */
  anonymousVisualBeat: string;
}

export interface EvaluatedSequencePlan {
  ok: boolean;
  planId: string;
  fps: number;
  totalDurationSec: number;
  conflicts: SequencePlanConflict[];
  beats: CompiledSequenceBeat[];
  camera: SequenceCameraTrack;
  previewEvents: SequencePreviewBeatEvent[];
  blindReviewPacket: {
    schema: 'story-blind-review-packet/v1';
    packetId: string;
    shots: Array<{ shotId: string; durationSec: number; visualFact: string }>;
    humanRecallStatus: 'pending_human_blind_review';
  };
  evalDurationMs: number;
}

export interface SequenceProjectStore {
  version: number;
  mainPlan: SequencePlanInput;
}

export interface SequenceCandidateHandle {
  candidatePlan: SequencePlanInput;
  evaluation: EvaluatedSequencePlan;
  /** Confirm candidate into store (only allowed when evaluation.ok === true!), returning undo handle. */
  confirm(store: SequenceProjectStore):
    | { ok: true; newVersion: number; undo: () => void }
    | { ok: false; conflicts: SequencePlanConflict[]; message: string };
  /** Discard candidate; guarantees main store remains completely untouched. */
  reject(): void;
}

const CANONICAL_BEAT_ORDER: Record<SequenceBeatKind, number> = {
  approach: 0,
  notice: 1,
  hesitate: 2,
  handover: 3,
};

const MIN_BEAT_DURATION_SEC: Record<SequenceBeatKind, number> = {
  approach: 0.5,
  notice: 0.3,
  hesitate: 0.25,
  handover: 0.6,
};

export function createDefaultFourBeatPlan(options: {
  actorAId?: string;
  actorBId?: string;
  totalDurationSec?: number;
} = {}): SequencePlanInput {
  const a = options.actorAId ?? 'actor_compact';
  const b = options.actorBId ?? 'actor_tall';
  return {
    planId: 'seq_approach_notice_hesitate_handover',
    totalDurationSec: options.totalDurationSec ?? 4.8,
    fps: 25,
    camera: {
      id: 'cam_main_34',
      locked: true,
      shotCues: [
        { timeSec: 0, cameraId: 'cam_wide' },
        { timeSec: 2.2, cameraId: 'cam_two_shot' },
      ],
    },
    beats: [
      {
        beatId: 'beat_1_approach',
        kind: 'approach',
        actorIds: [a],
        startSec: 0.0,
        endSec: 1.4,
        assetId: 'walk_neutral',
        emotionIntent: { intent: 'relaxed', intensity: 0.6 },
        contactIntent: { kind: 'foot_stance', effectorSlot: 'foot_l' },
        locked: true,
      },
      {
        beatId: 'beat_2_notice',
        kind: 'notice',
        actorIds: [a, b],
        startSec: 1.4,
        endSec: 2.1,
        assetId: 'walk_neutral',
        emotionIntent: { intent: 'alert', intensity: 0.8 },
        contactIntent: { kind: 'gaze_lock', effectorSlot: 'head' },
        locked: false,
      },
      {
        beatId: 'beat_3_hesitate',
        kind: 'hesitate',
        actorIds: [a],
        startSec: 2.1,
        endSec: 2.9,
        assetId: 'hold_neutral',
        emotionIntent: { intent: 'hesitant', intensity: 0.85 },
        contactIntent: { kind: 'hand_hold', effectorSlot: 'wrist_r', exclusive: true },
        locked: false,
      },
      {
        beatId: 'beat_4_handover',
        kind: 'handover',
        actorIds: [a, b],
        startSec: 2.9,
        endSec: 4.6,
        assetId: 'hold_neutral',
        emotionIntent: { intent: 'relaxed', intensity: 0.5 },
        contactIntent: { kind: 'light_handover', effectorSlot: 'wrist_r', exclusive: true },
        locked: true,
      },
    ],
  };
}

export function evaluateSequencePlan(
  plan: SequencePlanInput,
  library: LocalMotionAssetLibrary,
  rigs?: { actorA?: CharacterRigDefinition; actorB?: CharacterRigDefinition },
): EvaluatedSequencePlan {
  const t0 = performance.now();
  const fps = Math.max(10, plan.fps ?? 25);
  const conflicts: SequencePlanConflict[] = [];
  const catalog = library.listCatalog();
  const catalogById = new Map(catalog.map((c) => [c.assetId, c]));

  const compiledBeats: CompiledSequenceBeat[] = [];
  const previewEvents: SequencePreviewBeatEvent[] = [];

  // 1. Validate beat ordering, minimum duration, total duration budget, and declared assets
  let prevRank = -1;
  for (let i = 0; i < plan.beats.length; i++) {
    const b = plan.beats[i]!;
    const dur = b.endSec - b.startSec;
    const minDur = MIN_BEAT_DURATION_SEC[b.kind] ?? 0.2;
    if (dur < minDur - 1e-6) {
      conflicts.push({
        code: 'insufficient_duration',
        beatId: b.beatId,
        message: `Beat "${b.beatId}" (${b.kind}) duration ${dur.toFixed(2)}s is shorter than minimum ${minDur.toFixed(2)}s.`,
      });
    }
    if (b.endSec > plan.totalDurationSec + 1e-6 || b.startSec < -1e-6) {
      conflicts.push({
        code: 'insufficient_duration',
        beatId: b.beatId,
        message: `Beat "${b.beatId}" [${b.startSec}, ${b.endSec}] exceeds plan totalDurationSec (${plan.totalDurationSec}s).`,
      });
    }
    const rank = CANONICAL_BEAT_ORDER[b.kind];
    if (rank < prevRank) {
      conflicts.push({
        code: 'beat_order_invalid',
        beatId: b.beatId,
        message: `Beat "${b.beatId}" (${b.kind}) appears out of narrative order.`,
      });
    }
    prevRank = Math.max(prevRank, rank);

    const cat = catalogById.get(b.assetId);
    if (!cat || cat.missingDependencies.length > 0) {
      conflicts.push({
        code: 'missing_asset',
        beatId: b.beatId,
        message: `Declared asset "${b.assetId}" required by beat "${b.beatId}" is missing or has missing dependencies.`,
      });
    }

    const startFrame = Math.round(b.startSec * fps);
    const endFrame = Math.round(b.endSec * fps);
    compiledBeats.push({
      beatId: b.beatId,
      kind: b.kind,
      actorIds: [...b.actorIds],
      startSec: b.startSec,
      endSec: b.endSec,
      startFrame,
      endFrame,
      assetId: b.assetId,
      resolvedVersion: b.pinnedAssetVersion ?? cat?.latestVersion ?? 'missing',
      resolvedSha256: cat?.latestSha256 ?? 'missing',
      emotionIntent: b.emotionIntent ? { ...b.emotionIntent } : null,
      contactIntent: b.contactIntent ? { ...b.contactIntent } : null,
      locked: Boolean(b.locked),
    });

    // Generate lightweight deterministic preview telemetry reusing acting-intent and paired-contact modules.
    let previewFramesCount = Math.max(1, endFrame - startFrame);
    if (b.emotionIntent) {
      const base = createNeutralApproachBaseTrajectory(previewFramesCount, fps);
      const ov = applyEmotionIntentOverlay(base, {
        id: `ov_${b.beatId}`,
        enabled: true,
        intent: b.emotionIntent.intent,
        intensity: b.emotionIntent.intensity,
        startTimeSec: 0,
        endTimeSec: Math.max(0.2, dur),
      });
      previewFramesCount = ov.frames.length;
    }
    if (b.kind === 'handover' && rigs?.actorA && rigs?.actorB) {
      const pair = runPairedInteraction({
        kind: 'light_handover',
        actorA: { rig: rigs.actorA, rootPosM: [0, 0, 0], facingYawRad: 0, handSide: 'right' },
        actorB: { rig: rigs.actorB, rootPosM: [0, 0, 0.72], facingYawRad: Math.PI, handSide: 'right' },
        fps,
        durationSec: Math.max(0.6, dur),
      });
      previewFramesCount = pair.totalFrames;
    }

    const anonymousCueByKind: Record<SequenceBeatKind, string> = {
      approach: 'Figure A walks along flat floor toward Figure B.',
      notice: 'Figure A turns head toward Figure B and slows down.',
      hesitate: 'Figure A pauses briefly with gaze lowered while holding prop.',
      handover: 'Figure A extends prop forward; Figure B receives it and both withdraw.',
    };

    previewEvents.push({
      beatId: b.beatId,
      kind: b.kind,
      startFrame,
      endFrame,
      summary: `${b.kind} [${b.startSec.toFixed(2)}s..${b.endSec.toFixed(2)}s] asset=${b.assetId}@${cat?.latestVersion ?? 'missing'}`,
      previewFramesCount,
      anonymousVisualBeat: anonymousCueByKind[b.kind],
    });
  }

  // 2. Check mutually exclusive overlapping contact intents on the same actor + effector!
  for (let i = 0; i < plan.beats.length; i++) {
    for (let k = i + 1; k < plan.beats.length; k++) {
      const a = plan.beats[i]!;
      const b = plan.beats[k]!;
      const overlap = a.startSec < b.endSec - 1e-6 && b.startSec < a.endSec - 1e-6;
      if (!overlap) continue;
      if (a.contactIntent?.exclusive && b.contactIntent?.exclusive) {
        const sharedActor = a.actorIds.some((id) => b.actorIds.includes(id));
        if (sharedActor && a.contactIntent.effectorSlot === b.contactIntent.effectorSlot) {
          conflicts.push({
            code: 'contact_conflict',
            beatId: b.beatId,
            message: `Exclusive contact conflict on "${a.contactIntent.effectorSlot}" between "${a.beatId}" and "${b.beatId}".`,
          });
        }
      }
    }
  }

  return {
    ok: conflicts.length === 0,
    planId: plan.planId,
    fps,
    totalDurationSec: plan.totalDurationSec,
    conflicts,
    beats: compiledBeats,
    camera: structuredClone(plan.camera),
    previewEvents,
    blindReviewPacket: {
      schema: 'story-blind-review-packet/v1',
      packetId: `BLIND_${plan.planId}`,
      shots: previewEvents.map((ev, idx) => ({
        shotId: `S${String(idx + 1).padStart(2, '0')}`,
        durationSec: Math.round(((ev.endFrame - ev.startFrame) / fps) * 1000) / 1000,
        visualFact: ev.anonymousVisualBeat,
      })),
      humanRecallStatus: 'pending_human_blind_review',
    },
    evalDurationMs: Math.round((performance.now() - t0) * 1000) / 1000,
  };
}

/**
 * Creates a non-mutating candidate plan replacing a single beat (e.g. swapping a hesitation pause),
 * protecting locked beats and locked camera tracks. Never writes into `store` until `confirm()`.
 */
export function createBeatReplacementCandidate(params: {
  basePlan: SequencePlanInput;
  targetBeatId: string;
  patch: Partial<Omit<SequenceBeatSpec, 'beatId'>>;
  cameraPatch?: Partial<SequenceCameraTrack>;
  library: LocalMotionAssetLibrary;
  rigs?: { actorA?: CharacterRigDefinition; actorB?: CharacterRigDefinition };
}): SequenceCandidateHandle {
  const candidate = structuredClone(params.basePlan);
  const extraConflicts: SequencePlanConflict[] = [];

  const target = candidate.beats.find((b) => b.beatId === params.targetBeatId);
  if (!target) {
    extraConflicts.push({
      code: 'missing_asset',
      beatId: params.targetBeatId,
      message: `Target beat "${params.targetBeatId}" not found.`,
    });
  } else if (target.locked) {
    extraConflicts.push({
      code: 'locked_beat_violation',
      beatId: target.beatId,
      message: `Beat "${target.beatId}" is locked and cannot be modified.`,
    });
  } else {
    Object.assign(target, structuredClone(params.patch));
  }

  if (params.cameraPatch && candidate.camera.locked) {
    extraConflicts.push({
      code: 'locked_camera_violation',
      message: `Camera track "${candidate.camera.id}" is locked and cannot be modified.`,
    });
  } else if (params.cameraPatch) {
    Object.assign(candidate.camera, structuredClone(params.cameraPatch));
  }

  const evalRes = evaluateSequencePlan(candidate, params.library, params.rigs);
  if (extraConflicts.length > 0) {
    evalRes.conflicts = [...extraConflicts, ...evalRes.conflicts];
    evalRes.ok = false;
  }

  return {
    candidatePlan: candidate,
    evaluation: evalRes,
    confirm(store) {
      if (!evalRes.ok) {
        return {
          ok: false,
          conflicts: evalRes.conflicts,
          message: 'Cannot confirm sequence candidate while conflicts remain.',
        };
      }
      const prevPlan = structuredClone(store.mainPlan);
      const prevVer = store.version;
      store.mainPlan = structuredClone(candidate);
      store.version += 1;
      return {
        ok: true,
        newVersion: store.version,
        undo() {
          store.mainPlan = structuredClone(prevPlan);
          store.version = prevVer;
        },
      };
    },
    reject() {
      // Explicit no-op: main store was never mutated!
    },
  };
}
