import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildIncrementalRenderPlan,
  executeIncrementalRender,
  readBakedPhysicsTrajectoryForVideo,
} from '../src/server/incremental-render.js';
import { createHash } from 'node:crypto';

function make45sProject({
  shot2Digest = 'v1',
  sharedTexDigest = 'tex_v1',
  transitions = [],
  usesPhysics = false,
  sharedProps = false,
} = {}) {
  // 45 s @ 25 fps = 1,125 frames; Shot 2 covers exact [19.4, 27.4)s = frames [485, 685) = 200 frames!
  return {
    fps: 25,
    durationSec: 45,
    audio: { startSec: 0, endSec: 45 },
    sharedAssets: { wood_albedo: sharedTexDigest, sky_hdr: 'hdr_v1' },
    transitions,
    shots: [
      { id: 'shot_1', startFrame: 0, endFrame: 485, trackDigest: 's1_v1', sharedAssetIds: ['wood_albedo'], sharedPropIds: sharedProps ? ['crate'] : [], usesPhysics },
      { id: 'shot_2', startFrame: 485, endFrame: 685, trackDigest: shot2Digest, sharedAssetIds: ['wood_albedo'], sharedPropIds: sharedProps ? ['crate'] : [], usesPhysics },
      { id: 'shot_3', startFrame: 685, endFrame: 1125, trackDigest: 's3_v1', sharedAssetIds: ['sky_hdr'], sharedPropIds: sharedProps ? ['crate'] : [], usesPhysics },
    ],
  };
}

function deterministicMockLosslessFrame({ frame, shotId, project }) {
  const shot = project.shots.find((s) => s.id === shotId);
  const assets = (shot.sharedAssetIds ?? []).map((id) => `${id}=${project.sharedAssets[id]}`).join(',');
  return Buffer.from(`LOSSLESS_RGB24|f=${frame}|shot=${shotId}|track=${shot.trackDigest}|${assets}`, 'utf8');
}

test('45s 25fps warm cache editing [19.4, 27.4) renders exactly 200 frames, reuses 925 frames, and matches clean full render bit-for-bit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pivideo-inc-'));
  try {
    const cacheInc = join(dir, 'cache-inc');
    const outInc = join(dir, 'out-inc.json');

    // 1. Warm full cache on v1 (1,125 frames)
    const projV1 = make45sProject({ shot2Digest: 's2_v1' });
    const warm = await executeIncrementalRender({
      project: projV1,
      cacheDir: cacheInc,
      outputManifestPath: outInc,
      renderFrameBuffer: deterministicMockLosslessFrame,
    });
    assert.equal(warm.ok, true);
    assert.equal(warm.renderedFrames, 1125);
    assert.equal(warm.reusedFrames, 0);

    // 2. Edit ONLY [19.4, 27.4) (shot_2, independent) -> renders 200, reuses 925!
    const projV2 = make45sProject({ shot2Digest: 's2_v2' });
    const inc = await executeIncrementalRender({
      project: projV2,
      cacheDir: cacheInc,
      outputManifestPath: outInc,
      renderFrameBuffer: deterministicMockLosslessFrame,
    });
    assert.equal(inc.ok, true);
    assert.equal(inc.renderedFrames, 200, `expected 200 rendered frames, got ${inc.renderedFrames}`);
    assert.equal(inc.reusedFrames, 925, `expected 925 reused frames, got ${inc.reusedFrames}`);
    assert.equal(inc.plan.shotSummaries.find((s) => s.shotId === 'shot_1')?.renderedFrames, 0);
    assert.equal(inc.plan.shotSummaries.find((s) => s.shotId === 'shot_3')?.renderedFrames, 0);

    // 3. Compare lossless frame-by-frame against a clean full render of projV2
    const cleanFull = await executeIncrementalRender({
      project: projV2,
      cacheDir: join(dir, 'cache-clean'),
      outputManifestPath: join(dir, 'out-clean.json'),
      renderFrameBuffer: deterministicMockLosslessFrame,
    });
    assert.equal(cleanFull.ok, true);
    assert.equal(cleanFull.renderedFrames, 1125);
    assert.equal(inc.compositeSha256, cleanFull.compositeSha256, 'incremental output must match clean full render bit-for-bit');
    assert.deepEqual(inc.frameHashes, cleanFull.frameHashes);
    assert.equal(inc.outputArtifact.totalFrames, cleanFull.outputArtifact.totalFrames);
    assert.equal(inc.outputArtifact.audioEndSec, cleanFull.outputArtifact.audioEndSec);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('shared texture invalidates all referencing shots; transitions, cancel, cache corruption, and physics checkpoints behave safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pivideo-inc-edge-'));
  try {
    const cacheDir = join(dir, 'cache');
    const outPath = join(dir, 'out.json');
    const baseProj = make45sProject({ shot2Digest: 's2_v1', sharedTexDigest: 'tex_v1' });
    await executeIncrementalRender({
      project: baseProj,
      cacheDir,
      outputManifestPath: outPath,
      renderFrameBuffer: deterministicMockLosslessFrame,
    });

    // 1. Shared texture change invalidates BOTH shot_1 (485f) and shot_2 (200f), keeps shot_3 (440f) reused!
    const texProj = make45sProject({ shot2Digest: 's2_v1', sharedTexDigest: 'tex_v2' });
    const texPlan = await buildIncrementalRenderPlan({
      project: texProj,
      cacheDir,
      previousManifest: JSON.parse(await readFile(join(cacheDir, 'render-state.json'), 'utf8')),
    });
    assert.equal(texPlan.visualRedrawnFrames, 685);
    assert.equal(texPlan.reusedFrames, 440);
    assert.ok(texPlan.shotSummaries[0].reasons.some((r) => r.includes('shared_texture_changed:wood_albedo')));

    // 2. Fade transition across shot_2 -> shot_3 expands recompute to shot_3 and explains why!
    const transProj = make45sProject({
      shot2Digest: 's2_v2',
      transitions: [{ id: 'fade_2_3', kind: 'crossfade', startFrame: 675, endFrame: 695, shotIds: ['shot_2', 'shot_3'] }],
    });
    const transPlan = await buildIncrementalRenderPlan({
      project: transProj,
      cacheDir,
      previousManifest: JSON.parse(await readFile(join(cacheDir, 'render-state.json'), 'utf8')),
    });
    assert.equal(transPlan.shotSummaries.find((s) => s.shotId === 'shot_3')?.renderedFrames, 440);
    assert.ok(transPlan.shotSummaries.find((s) => s.shotId === 'shot_3')?.reasons.some((r) => r.includes('cross_shot_transition_expanded')));

    // 3. Cancel mid-run preserves previous playable output!
    const prevOutRaw = await readFile(outPath, 'utf8');
    const ac = new AbortController();
    let count = 0;
    const cancelled = await executeIncrementalRender({
      project: make45sProject({ shot2Digest: 's2_v3' }),
      cacheDir,
      outputManifestPath: outPath,
      signal: ac.signal,
      renderFrameBuffer: (ctx) => {
        count++;
        if (count >= 5) ac.abort();
        return deterministicMockLosslessFrame(ctx);
      },
    });
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.cancelled, true);
    assert.equal(await readFile(outPath, 'utf8'), prevOutRaw, 'previous playable output must remain intact on cancel');

    // 4. Simulated cache corruption on frame 10 is detected and recomputed cleanly on retry!
    const warmPlan = await buildIncrementalRenderPlan({
      project: baseProj,
      cacheDir,
      previousManifest: JSON.parse(await readFile(join(cacheDir, 'render-state.json'), 'utf8')),
    });
    const frame10CachePath = warmPlan.frameEntries[10].cacheFile;
    await writeFile(frame10CachePath, '{"depKey":"bad","payloadBase64":"corrupt"}', 'utf8');
    const retry = await executeIncrementalRender({
      project: baseProj,
      cacheDir,
      outputManifestPath: outPath,
      renderFrameBuffer: deterministicMockLosslessFrame,
    });
    assert.equal(retry.ok, true);
    assert.equal(retry.renderedFrames, 1, 'corrupted frame must be detected and recomputed');
    assert.equal(retry.reusedFrames, 1124);

    // 5. Simulation boundary: verified checkpoint vs conservative fallback logs sim vs visual counts separately
    const physProj = make45sProject({ shot2Digest: 's2_v2', usesPhysics: true });
    const prevState = JSON.parse(await readFile(join(cacheDir, 'render-state.json'), 'utf8'));
    prevState.simulationInputDigest = 'sim_digest_v1';

    const withCkpt = await buildIncrementalRenderPlan({
      project: physProj,
      cacheDir,
      previousManifest: prevState,
      simulationBoundary: { inputDigest: 'sim_digest_v1', verifiedCheckpointFrames: [0, 450, 700] },
    });
    assert.equal(withCkpt.simulationRestartMode, 'verified_checkpoint');
    assert.equal(withCkpt.simulationRestartFrame, 450);
    assert.equal(withCkpt.simulationRecomputedFrames, 1125 - 450);

    const noCkpt = await buildIncrementalRenderPlan({
      project: physProj,
      cacheDir,
      previousManifest: prevState,
      simulationBoundary: { inputDigest: 'sim_digest_v1', verifiedCheckpointFrames: [] },
    });
    assert.equal(noCkpt.simulationRestartMode, 'full_recompute_from_start');
    assert.equal(noCkpt.simulationRecomputedFrames, 1125);

    // 6. Verify #59 baked physics trajectory reader in pi-video
    const frames = [{ frame: 0, timeSec: 0, simStepCount: 0, bodies: {}, joints: {} }];
    const checkpoints = [];
    const invalidationBoundary = { inputDigest: 'abc', cameraIndependent: true };
    const contentSha256 = createHash('sha256')
      .update(JSON.stringify({ frames, checkpoints, invalidationBoundary }))
      .digest('hex');
    const bakePath = join(dir, 'baked-phys.json');
    await writeFile(
      bakePath,
      JSON.stringify({ schema: 'pi3d-physics-bake/v1', bakeId: 'b1', inputDigest: 'abc', contentSha256, frames, checkpoints, invalidationBoundary }),
      'utf8',
    );
    const readOk = await readBakedPhysicsTrajectoryForVideo(bakePath);
    assert.equal(readOk.ok, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
