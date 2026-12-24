// Deterministic shot/frame dependency analyzer, incremental render planner,
// crash-safe atomic frame cache, and #59 baked physics trajectory reader for @chengzhiyi/pi-video.
// Zero runtime dependencies. Guarantees lossless parity against clean full renders and
// conservative range expansion whenever shared assets, transitions, or stateful boundaries apply.

import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const INCREMENTAL_RENDER_SCHEMA = 'pi-video-incremental-render/v1';
export const PHYSICS_BAKE_SCHEMA = 'pi3d-physics-bake/v1';

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

async function writeAtomic(targetPath, data) {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, data);
    await rename(tmp, targetPath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Backend-free verified reader for `@chengzhiyi/pi-3d` baked physics trajectories (`#59` bridge).
 * Verifies schema and content SHA-256 so multi-worker `pi-video` renderers never read torn/corrupt bakes.
 */
export async function readBakedPhysicsTrajectoryForVideo(filePath) {
  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    return { ok: false, trajectory: null, error: err instanceof Error ? err.message : String(err) };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, trajectory: null, error: 'Corrupted JSON in baked physics trajectory.' };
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
      error: `Baked trajectory SHA-256 mismatch (expected ${parsed.contentSha256}, got ${recomputed}).`,
    };
  }
  return { ok: true, trajectory: parsed };
}

/**
 * Computes deterministic frame-level dependency key for a shot/frame combining:
 * shot local track digest, referenced shared asset digests, transition overlap digests,
 * and optional physics simulation boundary digest.
 */
export function computeFrameDependencyKey({
  shot,
  frame,
  sharedAssets = {},
  transitions = [],
  simulationBoundary = null,
}) {
  const assetDigests = {};
  for (const assetId of [...(shot.sharedAssetIds ?? [])].sort()) {
    assetDigests[assetId] = sharedAssets[assetId] ?? '__missing__';
  }
  const overlappingTransitions = transitions
    .filter((tr) => frame >= tr.startFrame && frame < tr.endFrame)
    .map((tr) => ({ id: tr.id, kind: tr.kind, digest: tr.digest ?? 'default', shots: tr.shotIds }));

  return sha256Hex(
    JSON.stringify({
      shotId: shot.id,
      frame,
      trackDigest: shot.trackDigest,
      sharedProps: [...(shot.sharedPropIds ?? [])].sort(),
      assetDigests,
      overlappingTransitions,
      simDigest: shot.usesPhysics ? (simulationBoundary?.inputDigest ?? '__unbaked_stateful__') : null,
    }),
  );
}

/**
 * Builds an explainable shot/frame incremental render plan.
 * Conservatively expands ranges across shared textures, cross-shot fade transitions,
 * stateful physics boundaries without verified checkpoints, and missing/corrupt cache frames.
 * Separately counts `simulationRecomputedFrames` and `visualRedrawnFrames`.
 */
export async function buildIncrementalRenderPlan({
  project,
  cacheDir,
  previousManifest = null,
  simulationBoundary = null,
}) {
  const fps = Math.max(1, Number(project.fps) || 25);
  const totalFrames = Math.max(1, Math.round(Number(project.durationSec) * fps));
  const shots = Array.isArray(project.shots) ? project.shots : [];
  const sharedAssets = project.sharedAssets ?? {};
  const transitions = Array.isArray(project.transitions) ? project.transitions : [];
  const prevShotsById = new Map((previousManifest?.shots ?? []).map((s) => [s.id, s]));
  const prevAssets = previousManifest?.sharedAssets ?? {};

  // 1. Detect changed shared assets & changed shared props
  const changedSharedAssets = new Set();
  for (const [k, v] of Object.entries(sharedAssets)) {
    if (prevAssets[k] !== v) changedSharedAssets.add(k);
  }
  for (const k of Object.keys(prevAssets)) {
    if (!(k in sharedAssets)) changedSharedAssets.add(k);
  }

  // 2. Analyze shot-level invalidations & conservative expansion reasons
  const expandedReasonsByShot = new Map();
  const addReason = (shotId, reason) => {
    const set = expandedReasonsByShot.get(shotId) ?? new Set();
    set.add(reason);
    expandedReasonsByShot.set(shotId, set);
  };

  const dirtyShotIds = new Set();
  const dirtySharedProps = new Set();

  for (const shot of shots) {
    const prev = prevShotsById.get(shot.id);
    if (!prev) {
      dirtyShotIds.add(shot.id);
      addReason(shot.id, 'new_or_uncached_shot');
      continue;
    }
    if (prev.trackDigest !== shot.trackDigest) {
      dirtyShotIds.add(shot.id);
      addReason(shot.id, `track_modified:${shot.id}`);
      for (const propId of shot.sharedPropIds ?? []) dirtySharedProps.add(propId);
    }
    for (const assetId of shot.sharedAssetIds ?? []) {
      if (changedSharedAssets.has(assetId)) {
        dirtyShotIds.add(shot.id);
        addReason(shot.id, `shared_texture_changed:${assetId}`);
      }
    }
    if (shot.statefulUnverified) {
      dirtyShotIds.add(shot.id);
      addReason(shot.id, 'unverified_stateful_dependency_conservative_fallback');
    }
  }

  // Propagate downstream shared props & overlapping transitions conservatively
  if (dirtySharedProps.size > 0) {
    let earliestDirtyFrame = Number.POSITIVE_INFINITY;
    for (const s of shots) {
      if (dirtyShotIds.has(s.id)) earliestDirtyFrame = Math.min(earliestDirtyFrame, s.startFrame);
    }
    for (const s of shots) {
      if (s.startFrame >= earliestDirtyFrame && (s.sharedPropIds ?? []).some((p) => dirtySharedProps.has(p))) {
        dirtyShotIds.add(s.id);
        addReason(s.id, `downstream_shared_prop_propagated:${s.sharedPropIds.filter((p) => dirtySharedProps.has(p)).join(',')}`);
      }
    }
  }

  for (const tr of transitions) {
    const touchesDirty = (tr.shotIds ?? []).some((sid) => dirtyShotIds.has(sid));
    if (touchesDirty) {
      for (const sid of tr.shotIds ?? []) {
        dirtyShotIds.add(sid);
        addReason(sid, `cross_shot_transition_expanded:${tr.id}:${tr.kind}`);
      }
    }
  }

  // 3. Evaluate physics simulation recompute boundary separately from visual redraws!
  let simulationRecomputedFrames = 0;
  let simulationRestartMode = 'not_required';
  let simulationRestartFrame = null;
  const simulationExpansionReasons = [];

  const simChanged =
    Boolean(simulationBoundary) &&
    previousManifest?.simulationInputDigest !== simulationBoundary.inputDigest;
  const physicsShots = shots.filter((s) => s.usesPhysics);

  if (physicsShots.length > 0 && (simChanged || physicsShots.some((s) => dirtyShotIds.has(s.id)))) {
    const earliestPhysDirty = Math.min(
      ...physicsShots.filter((s) => dirtyShotIds.has(s.id) || simChanged).map((s) => s.startFrame),
    );
    const verifiedCkpts = (simulationBoundary?.verifiedCheckpointFrames ?? [])
      .filter((f) => Number.isInteger(f) && f <= earliestPhysDirty)
      .sort((a, b) => b - a);

    if (!simChanged && verifiedCkpts.length > 0 && verifiedCkpts[0] > 0) {
      simulationRestartMode = 'verified_checkpoint';
      simulationRestartFrame = verifiedCkpts[0];
      simulationRecomputedFrames = totalFrames - simulationRestartFrame;
      simulationExpansionReasons.push(
        `physics_restarted_from_verified_checkpoint:${simulationRestartFrame}`,
      );
    } else {
      simulationRestartMode = 'full_recompute_from_start';
      simulationRestartFrame = 0;
      simulationRecomputedFrames = totalFrames;
      simulationExpansionReasons.push(
        simChanged
          ? 'physics_input_digest_changed_full_sim_recompute'
          : 'no_verified_checkpoint_before_change_conservative_full_sim_recompute',
      );
    }
    for (const s of physicsShots) {
      if (s.endFrame > (simulationRestartFrame ?? 0)) {
        dirtyShotIds.add(s.id);
        addReason(s.id, `physics_boundary_affected_from_frame_${simulationRestartFrame}`);
      }
    }
  }

  // 4. Inspect per-frame cache integrity on disk (detect missing or corrupted frames!)
  const frameEntries = [];
  const shotSummaries = [];
  let visualRedrawnFrames = 0;
  let reusedFrames = 0;

  for (const shot of shots) {
    let shotRendered = 0;
    let shotReused = 0;
    const shotReasons = new Set(expandedReasonsByShot.get(shot.id) ?? []);

    for (let f = shot.startFrame; f < shot.endFrame; f++) {
      const depKey = computeFrameDependencyKey({
        shot,
        frame: f,
        sharedAssets,
        transitions,
        simulationBoundary,
      });
      const cacheFile = join(cacheDir, 'frames', `f-${String(f).padStart(6, '0')}-${depKey.slice(0, 16)}.json`);
      let cacheHit = false;
      let frameReason = 'cache_hit';

      if (!dirtyShotIds.has(shot.id)) {
        try {
          const raw = await readFile(cacheFile, 'utf8');
          const parsed = JSON.parse(raw);
          if (
            parsed &&
            parsed.depKey === depKey &&
            typeof parsed.payloadBase64 === 'string' &&
            sha256Hex(Buffer.from(parsed.payloadBase64, 'base64')) === parsed.payloadSha256
          ) {
            cacheHit = true;
          } else {
            frameReason = 'cache_corrupted_or_key_mismatch';
            shotReasons.add(frameReason);
          }
        } catch {
          frameReason = 'cache_missing_or_unreadable';
          shotReasons.add(frameReason);
        }
      } else {
        frameReason = [...shotReasons][0] ?? 'input_changed';
      }

      if (cacheHit) {
        reusedFrames++;
        shotReused++;
      } else {
        visualRedrawnFrames++;
        shotRendered++;
      }

      frameEntries.push({
        frame: f,
        shotId: shot.id,
        depKey,
        cacheFile,
        action: cacheHit ? 'reuse' : 'render',
        reason: frameReason,
      });
    }

    shotSummaries.push({
      shotId: shot.id,
      startFrame: shot.startFrame,
      endFrame: shot.endFrame,
      renderedFrames: shotRendered,
      reusedFrames: shotReused,
      reasons: [...shotReasons],
    });
  }

  return {
    schema: INCREMENTAL_RENDER_SCHEMA,
    fps,
    totalFrames,
    visualRedrawnFrames,
    reusedFrames,
    cacheHitRate: totalFrames > 0 ? Math.round((reusedFrames / totalFrames) * 10000) / 10000 : 0,
    simulationRecomputedFrames,
    simulationRestartMode,
    simulationRestartFrame,
    simulationExpansionReasons,
    shotSummaries,
    frameEntries,
  };
}

/**
 * Executes an incremental render plan with atomic per-frame cache writes, crash-safe output swap,
 * cancellation safety (never corrupts previous output on cancel/error), and full A/V alignment metadata.
 */
export async function executeIncrementalRender({
  project,
  cacheDir,
  outputManifestPath,
  renderFrameBuffer,
  simulationBoundary = null,
  signal = null,
}) {
  const t0 = performance.now();
  const prevManifestPath = join(cacheDir, 'render-state.json');
  let previousManifest = null;
  try {
    previousManifest = JSON.parse(await readFile(prevManifestPath, 'utf8'));
  } catch {
    previousManifest = null;
  }

  const plan = await buildIncrementalRenderPlan({
    project,
    cacheDir,
    previousManifest,
    simulationBoundary,
  });

  const renderedFrameIndices = [];
  const reusedFrameIndices = [];
  const frameHashes = new Array(plan.totalFrames);
  const frameBuffers = new Array(plan.totalFrames);

  for (const entry of plan.frameEntries) {
    if (signal?.aborted) {
      return {
        ok: false,
        cancelled: true,
        plan,
        renderedFrames: renderedFrameIndices.length,
        reusedFrames: reusedFrameIndices.length,
        elapsedMs: Math.round((performance.now() - t0) * 1000) / 1000,
        error: `Incremental render cancelled at frame ${entry.frame}; previous output preserved.`,
      };
    }

    if (entry.action === 'reuse') {
      const parsed = JSON.parse(await readFile(entry.cacheFile, 'utf8'));
      const buf = Buffer.from(parsed.payloadBase64, 'base64');
      frameBuffers[entry.frame] = buf;
      frameHashes[entry.frame] = parsed.payloadSha256;
      reusedFrameIndices.push(entry.frame);
    } else {
      const buf = await renderFrameBuffer({
        frame: entry.frame,
        timeSec: entry.frame / plan.fps,
        shotId: entry.shotId,
        project,
      });
      const payloadSha256 = sha256Hex(buf);
      await writeAtomic(
        entry.cacheFile,
        JSON.stringify({
          frame: entry.frame,
          shotId: entry.shotId,
          depKey: entry.depKey,
          payloadSha256,
          payloadBase64: buf.toString('base64'),
        }),
      );
      frameBuffers[entry.frame] = buf;
      frameHashes[entry.frame] = payloadSha256;
      renderedFrameIndices.push(entry.frame);
    }
  }

  // Atomic commit of composed output + state manifest ONLY after all frames succeeded
  const compositeSha256 = sha256Hex(frameHashes.join(':'));
  const outputArtifact = {
    schema: INCREMENTAL_RENDER_SCHEMA,
    fps: plan.fps,
    durationSec: project.durationSec,
    totalFrames: plan.totalFrames,
    audioStartSec: project.audio?.startSec ?? 0,
    audioEndSec: project.audio?.endSec ?? project.durationSec,
    compositeSha256,
    frameHashes,
    playable: true,
  };
  await writeAtomic(outputManifestPath, JSON.stringify(outputArtifact, null, 2));

  const nextState = {
    schema: INCREMENTAL_RENDER_SCHEMA,
    shots: project.shots.map((s) => ({
      id: s.id,
      startFrame: s.startFrame,
      endFrame: s.endFrame,
      trackDigest: s.trackDigest,
      sharedAssetIds: s.sharedAssetIds ?? [],
      sharedPropIds: s.sharedPropIds ?? [],
    })),
    sharedAssets: project.sharedAssets ?? {},
    simulationInputDigest: simulationBoundary?.inputDigest ?? null,
    updatedAt: new Date().toISOString(),
  };
  await writeAtomic(prevManifestPath, JSON.stringify(nextState, null, 2));

  const elapsedMs = Math.round((performance.now() - t0) * 1000) / 1000;
  return {
    ok: true,
    cancelled: false,
    plan,
    renderedFrames: renderedFrameIndices.length,
    reusedFrames: reusedFrameIndices.length,
    simulationRecomputedFrames: plan.simulationRecomputedFrames,
    visualRedrawnFrames: plan.visualRedrawnFrames,
    cacheHitRate: plan.cacheHitRate,
    compositeSha256,
    frameHashes,
    frameBuffers,
    outputArtifact,
    elapsedMs,
  };
}
