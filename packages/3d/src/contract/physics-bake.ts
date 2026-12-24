// Deterministic immutable physics trajectory baker, SHA-256 invalidation boundary,
// backend-free O(1) random-access reader, and crash-safe atomic cache persistence (#59).
// Bridges @chengzhiyi/pi-3d fixed-step physics & physical rigs cleanly into @chengzhiyi/pi-video
// multi-worker headless rendering & #40 incremental render impact planning.

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Vec3 } from './types.ts';
import type { CharacterRigDefinition } from './animation.ts';
import {
  BUILTIN_PHYSICS_BACKEND_ID,
  quatAngleDiffDeg,
  resolvePhysicsBackend,
  type PhysicsBodyState,
  type PhysicsJointTelemetry,
  type PhysicsWorldConfig,
  type PhysicsWorldHandle,
} from './physics-runtime.ts';
import { buildPhysicalRigFromRenderRig, createPhysicalRigInstance, type PhysicalRigSpec } from './physical-rig.ts';
import { sha256Hex } from './motion-assets.ts';

export const PHYSICS_BAKE_SCHEMA = 'pi3d-physics-bake/v1' as const;

export interface PhysicsBakeCheckpoint {
  frame: number;
  timeSec: number;
  simStepCount: number;
  /** True ONLY when complete world body positions, rotations, linear & angular velocities are captured. */
  verifiedRestartable: boolean;
  fullBodyStates?: Record<string, PhysicsBodyState>;
}

export interface PhysicsBakeFrame {
  frame: number;
  timeSec: number;
  simStepCount: number;
  bodies: Record<string, PhysicsBodyState>;
  joints: Record<string, PhysicsJointTelemetry>;
}

export interface PhysicsInvalidationBoundary {
  inputDigest: string;
  backendId: string;
  backendVersion: string;
  fixedDt: number;
  fps: number;
  totalFrames: number;
  affectedBodyIds: string[];
  verifiedCheckpointFrames: number[];
  /** Explicit statement that camera-only edits NEVER invalidate physics trajectory. */
  cameraIndependent: true;
}

export interface BakedPhysicsTrajectory {
  schema: typeof PHYSICS_BAKE_SCHEMA;
  bakeId: string;
  inputDigest: string;
  contentSha256: string;
  backendId: string;
  backendVersion: string;
  fixedDt: number;
  fps: number;
  durationSec: number;
  totalSimSteps: number;
  frames: PhysicsBakeFrame[];
  checkpoints: PhysicsBakeCheckpoint[];
  invalidationBoundary: PhysicsInvalidationBoundary;
  metrics: {
    bakeDurationMs: number;
    artifactSizeBytes: number;
  };
}

export interface PhysicsBakeInputSpec {
  bakeId: string;
  backendId?: string;
  durationSec: number;
  fps?: number;
  /** Purely physics-relevant inputs (camera intentionally excluded from digest!). */
  worldConfig?: PhysicsWorldConfig;
  renderRig?: CharacterRigDefinition;
  physicalRigSpec?: PhysicalRigSpec;
  releaseEvents?: ReadonlyArray<{ bodyId: string; releaseFrame: number }>;
  checkpointIntervalFrames?: number;
  /** Optional non-physics camera metadata to prove camera-only moves never change digest! */
  cameraMetadataIgnoredForPhysics?: { position: Vec3; target: Vec3; fov?: number };
  signal?: AbortSignal;
}

export function computePhysicsBakeInputDigest(input: {
  backendId: string;
  backendVersion: string;
  durationSec: number;
  fps: number;
  worldConfig?: PhysicsWorldConfig;
  physicalRigSpec?: PhysicalRigSpec;
  releaseEvents?: ReadonlyArray<{ bodyId: string; releaseFrame: number }>;
}): string {
  // Strictly hash ONLY physics-affecting parameters (mass, shape, gravity, initial state, releaseFrame, backend version).
  // Camera position/FOV is explicitly excluded so camera-only edits never trigger physics recompute!
  return sha256Hex(
    JSON.stringify({
      backendId: input.backendId,
      backendVersion: input.backendVersion,
      durationSec: input.durationSec,
      fps: input.fps,
      worldConfig: input.worldConfig ?? null,
      physicalRigSpec: input.physicalRigSpec ?? null,
      releaseEvents: input.releaseEvents ?? [],
    }),
  );
}

export function bakePhysicsTrajectory(input: PhysicsBakeInputSpec): {
  ok: boolean;
  trajectory: BakedPhysicsTrajectory | null;
  cancelled: boolean;
  error?: string;
} {
  const t0 = performance.now();
  if (input.signal?.aborted) {
    return { ok: false, trajectory: null, cancelled: true, error: 'Bake cancelled before start.' };
  }

  const fps = Math.max(10, input.fps ?? 25);
  const backendId = input.backendId ?? BUILTIN_PHYSICS_BACKEND_ID;
  const backendRes = resolvePhysicsBackend(backendId);
  if (!backendRes.ok) {
    return { ok: false, trajectory: null, cancelled: false, error: backendRes.error.message };
  }

  let world: PhysicsWorldHandle;
  let fixedDt: number;
  let resolvedRigSpec: PhysicalRigSpec | undefined;
  let rigDisposer: (() => void) | null = null;

  if (input.renderRig) {
    resolvedRigSpec = input.physicalRigSpec ?? buildPhysicalRigFromRenderRig(input.renderRig);
    const created = createPhysicalRigInstance(input.renderRig, resolvedRigSpec, {
      backendId,
      fixedDt: input.worldConfig?.fixedDt ?? 1 / 120,
      gravity: input.worldConfig?.gravity,
      groundY: input.worldConfig?.groundY ?? 0,
      extraBodies: input.worldConfig?.bodies,
    });
    if (!created.ok) {
      return {
        ok: false,
        trajectory: null,
        cancelled: false,
        error: created.backendError ?? created.errors.map((e) => e.message).join('; '),
      };
    }
    world = created.instance.world;
    fixedDt = world.fixedDt;
    rigDisposer = () => created.instance.dispose();
  } else if (input.worldConfig) {
    world = backendRes.adapter.createWorld(input.worldConfig);
    fixedDt = world.fixedDt;
    rigDisposer = () => world.dispose();
  } else {
    return { ok: false, trajectory: null, cancelled: false, error: 'Either worldConfig or renderRig is required.' };
  }

  const inputDigest = computePhysicsBakeInputDigest({
    backendId: world.backendId,
    backendVersion: world.backendVersion,
    durationSec: input.durationSec,
    fps,
    worldConfig: input.worldConfig,
    physicalRigSpec: resolvedRigSpec,
    releaseEvents: input.releaseEvents,
  });

  const totalSimSteps = Math.max(1, Math.round(input.durationSec / fixedDt));
  const totalFrames = Math.max(1, Math.round(input.durationSec * fps) + 1);
  const frameByStep = new Map<number, number[]>();
  for (let f = 0; f < totalFrames; f++) {
    const s = Math.min(totalSimSteps, Math.round((f / fps) / fixedDt));
    const arr = frameByStep.get(s) ?? [];
    arr.push(f);
    frameByStep.set(s, arr);
  }

  const releaseByStep = new Map<number, string[]>();
  for (const rel of input.releaseEvents ?? []) {
    const s = Math.max(0, Math.round((rel.releaseFrame / fps) / fixedDt));
    const arr = releaseByStep.get(s) ?? [];
    arr.push(rel.bodyId);
    releaseByStep.set(s, arr);
  }

  const checkpointEvery = Math.max(0, Math.floor(input.checkpointIntervalFrames ?? 25));
  const frames: PhysicsBakeFrame[] = [];
  const checkpoints: PhysicsBakeCheckpoint[] = [];

  try {
    const capture = (stepIdx: number): void => {
      const fList = frameByStep.get(stepIdx);
      if (!fList) return;
      const bodies = world.getAllBodyStates();
      const joints = world.getAllJointTelemetry();
      for (const f of fList) {
        const timeSec = Math.round((f / fps) * 1e6) / 1e6;
        frames.push({
          frame: f,
          timeSec,
          simStepCount: world.stepCount,
          bodies: structuredClone(bodies),
          joints: structuredClone(joints),
        });
        if (checkpointEvery > 0 && (f === 0 || f % checkpointEvery === 0)) {
          checkpoints.push({
            frame: f,
            timeSec,
            simStepCount: world.stepCount,
            verifiedRestartable: true,
            fullBodyStates: structuredClone(bodies),
          });
        }
      }
    };

    capture(0);
    for (let step = 1; step <= totalSimSteps; step++) {
      if (input.signal?.aborted) {
        return { ok: false, trajectory: null, cancelled: true, error: `Bake cancelled at step ${step}.` };
      }
      const rels = releaseByStep.get(step);
      if (rels) {
        for (const bid of rels) world.setBodyMode(bid, 'dynamic');
      }
      world.stepFixed();
      capture(step);
    }

    const bodyIds = Object.keys(frames[0]?.bodies ?? {});
    const invalidationBoundary: PhysicsInvalidationBoundary = {
      inputDigest,
      backendId: world.backendId,
      backendVersion: world.backendVersion,
      fixedDt,
      fps,
      totalFrames: frames.length,
      affectedBodyIds: bodyIds,
      verifiedCheckpointFrames: checkpoints.filter((c) => c.verifiedRestartable).map((c) => c.frame),
      cameraIndependent: true,
    };

    const payloadBody = JSON.stringify({ frames, checkpoints, invalidationBoundary });
    const contentSha256 = sha256Hex(payloadBody);
    const bakeDurationMs = Math.round((performance.now() - t0) * 1000) / 1000;

    const trajectory: BakedPhysicsTrajectory = {
      schema: PHYSICS_BAKE_SCHEMA,
      bakeId: input.bakeId,
      inputDigest,
      contentSha256,
      backendId: world.backendId,
      backendVersion: world.backendVersion,
      fixedDt,
      fps,
      durationSec: input.durationSec,
      totalSimSteps,
      frames,
      checkpoints,
      invalidationBoundary,
      metrics: {
        bakeDurationMs,
        artifactSizeBytes: Buffer.byteLength(payloadBody, 'utf8'),
      },
    };
    return { ok: true, trajectory, cancelled: false };
  } finally {
    rigDisposer?.();
  }
}

// ---------------------------------------------------------------------------
// Backend-free O(1) Random-Access Reader & Restart Checkpoint Planning
// ---------------------------------------------------------------------------

export function sampleBakedTrajectoryAtFrame(
  bake: BakedPhysicsTrajectory,
  frame: number,
): PhysicsBakeFrame | null {
  if (!bake || bake.frames.length === 0) return null;
  const idx = Math.max(0, Math.min(bake.frames.length - 1, Math.round(frame)));
  return bake.frames[idx] ?? null;
}

export function planPhysicsRestartFromFrame(
  bake: BakedPhysicsTrajectory,
  changedFromFrame: number,
): {
  mode: 'verified_checkpoint' | 'full_recompute_from_start';
  restartFrame: number;
  reason: string;
} {
  const candidates = bake.checkpoints
    .filter((c) => c.verifiedRestartable && c.fullBodyStates && c.frame <= changedFromFrame)
    .sort((a, b) => b.frame - a.frame);

  if (candidates.length > 0 && candidates[0]!.frame > 0) {
    return {
      mode: 'verified_checkpoint',
      restartFrame: candidates[0]!.frame,
      reason: `Verified full-state checkpoint available at frame ${candidates[0]!.frame}.`,
    };
  }
  return {
    mode: 'full_recompute_from_start',
    restartFrame: 0,
    reason: 'No verified full-state checkpoint precedes change boundary; falling back safely to frame 0.',
  };
}

export function compareBakedTrajectories(
  a: BakedPhysicsTrajectory,
  b: BakedPhysicsTrajectory,
): { maxPositionDiffM: number; maxOrientationDiffDeg: number; frameCountMatch: boolean } {
  const frameCountMatch = a.frames.length === b.frames.length;
  const n = Math.min(a.frames.length, b.frames.length);
  let maxPos = 0;
  let maxRot = 0;
  for (let i = 0; i < n; i++) {
    const fa = a.frames[i]!;
    const fb = b.frames[i]!;
    for (const bid of Object.keys(fa.bodies)) {
      const ba = fa.bodies[bid]!;
      const bb = fb.bodies[bid];
      if (!bb) continue;
      maxPos = Math.max(
        maxPos,
        Math.hypot(ba.position[0] - bb.position[0], ba.position[1] - bb.position[1], ba.position[2] - bb.position[2]),
      );
      maxRot = Math.max(maxRot, quatAngleDiffDeg(ba.rotation, bb.rotation));
    }
  }
  return {
    maxPositionDiffM: Math.round(maxPos * 1e6) / 1e6,
    maxOrientationDiffDeg: Math.round(maxRot * 1e4) / 1e4,
    frameCountMatch,
  };
}

// ---------------------------------------------------------------------------
// Crash-Safe Atomic Disk Persistence (atomic tmp + rename, SHA-256 verification)
// ---------------------------------------------------------------------------

export async function saveBakedTrajectoryAtomic(
  filePath: string,
  trajectory: BakedPhysicsTrajectory,
): Promise<{ bytesWritten: number; contentSha256: string }> {
  await mkdir(dirname(filePath), { recursive: true });
  const serialized = JSON.stringify(trajectory);
  const tmpPath = join(
    dirname(filePath),
    `.tmp-${trajectory.bakeId}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`,
  );
  try {
    await writeFile(tmpPath, serialized, 'utf8');
    await rename(tmpPath, filePath);
    return {
      bytesWritten: Buffer.byteLength(serialized, 'utf8'),
      contentSha256: trajectory.contentSha256,
    };
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function loadBakedTrajectoryVerified(filePath: string): Promise<{
  ok: boolean;
  trajectory: BakedPhysicsTrajectory | null;
  error?: string;
}> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    return { ok: false, trajectory: null, error: err instanceof Error ? err.message : String(err) };
  }
  let parsed: BakedPhysicsTrajectory;
  try {
    parsed = JSON.parse(raw) as BakedPhysicsTrajectory;
  } catch {
    return { ok: false, trajectory: null, error: 'Corrupted or truncated JSON in baked trajectory cache.' };
  }
  if (!parsed || parsed.schema !== PHYSICS_BAKE_SCHEMA || !Array.isArray(parsed.frames)) {
    return { ok: false, trajectory: null, error: 'Invalid baked physics trajectory schema.' };
  }
  const recomputed = sha256Hex(
    JSON.stringify({
      frames: parsed.frames,
      checkpoints: parsed.checkpoints,
      invalidationBoundary: parsed.invalidationBoundary,
    }),
  );
  if (recomputed !== parsed.contentSha256) {
    return {
      ok: false,
      trajectory: null,
      error: `Integrity SHA-256 mismatch (expected ${parsed.contentSha256}, computed ${recomputed}).`,
    };
  }
  return { ok: true, trajectory: parsed };
}
