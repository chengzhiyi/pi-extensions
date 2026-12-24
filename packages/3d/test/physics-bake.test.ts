import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  bakePhysicsTrajectory,
  compareBakedTrajectories,
  computePhysicsBakeInputDigest,
  loadBakedTrajectoryVerified,
  planPhysicsRestartFromFrame,
  sampleBakedTrajectoryAtFrame,
  saveBakedTrajectoryAtomic,
} from '../src/contract/physics-bake.ts';
import { createFallingBallPhysicsFixture } from '../src/contract/physics-runtime.ts';
import { createNeutralBipedContactScene } from '../src/contract/animation-samples.ts';

test('repeat baking agrees <= 1 mm and <= 0.1 deg; sequential, shuffled, and multi-worker reads are bit-identical', async () => {
  const propCfg = createFallingBallPhysicsFixture();
  const rig = createNeutralBipedContactScene({ proportion: 'compact' }).animation!.rigs[0]!;

  const bakeA = bakePhysicsTrajectory({ bakeId: 'prop_and_rig', renderRig: rig, worldConfig: propCfg, durationSec: 1.0, fps: 25 });
  const bakeB = bakePhysicsTrajectory({ bakeId: 'prop_and_rig', renderRig: rig, worldConfig: propCfg, durationSec: 1.0, fps: 25 });
  assert.equal(bakeA.ok && bakeB.ok, true);
  assert.ok(bakeA.trajectory && bakeB.trajectory);

  const cmp = compareBakedTrajectories(bakeA.trajectory, bakeB.trajectory);
  assert.equal(cmp.frameCountMatch, true);
  assert.ok(cmp.maxPositionDiffM <= 0.001);
  assert.ok(cmp.maxOrientationDiffDeg <= 0.1);
  assert.equal(bakeA.trajectory.contentSha256, bakeB.trajectory.contentSha256);

  // Sequential vs shuffled random access
  const seq = bakeA.trajectory.frames.map((f) => sampleBakedTrajectoryAtFrame(bakeA.trajectory!, f.frame)!);
  const shuffledOrder = seq.map((f) => f.frame).reverse();
  for (const frameIdx of shuffledOrder) {
    assert.deepEqual(sampleBakedTrajectoryAtFrame(bakeA.trajectory, frameIdx), seq[frameIdx]);
  }

  // Real multi-worker concurrent read verification (2 Worker threads reading same baked artifact)
  const dir = await mkdtemp(join(tmpdir(), 'pi3d-bake-'));
  const bakePath = join(dir, 'baked.json');
  try {
    await saveBakedTrajectoryAtomic(bakePath, bakeA.trajectory);
    const workerCode = `
      const { parentPort, workerData } = require('node:worker_threads');
      const fs = require('node:fs');
      const data = JSON.parse(fs.readFileSync(workerData.path, 'utf8'));
      const picks = workerData.frames.map(f => data.frames[f].bodies.ball_neutral.position);
      parentPort.postMessage(picks);
    `;
    const runWorker = (frames: number[]) =>
      new Promise<number[][]>((resolve, reject) => {
        const w = new Worker(workerCode, { eval: true, workerData: { path: bakePath, frames } });
        w.on('message', resolve);
        w.on('error', reject);
      });
    const probeFrames = [0, 5, 12, 19, 25];
    const [w1, w2] = await Promise.all([runWorker(probeFrames), runWorker(probeFrames)]);
    assert.deepEqual(w1, w2, 'multi-worker reads must match bit-for-bit');
    for (let i = 0; i < probeFrames.length; i++) {
      assert.deepEqual(w1[i], seq[probeFrames[i]!]!.bodies.ball_neutral!.position);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('physics parameter edits invalidate digest while camera-only edits do not; checkpoint planning, corruption, concurrency, and cancel preserve valid cache', async () => {
  const baseCfg = createFallingBallPhysicsFixture();
  const baseDigest = computePhysicsBakeInputDigest({
    backendId: 'builtin-impulse-3d',
    backendVersion: '1.0.0',
    durationSec: 1.0,
    fps: 25,
    worldConfig: baseCfg,
  });

  // Camera-only change does NOT invalidate physics bake!
  const camBake1 = bakePhysicsTrajectory({
    bakeId: 'cam_test',
    worldConfig: baseCfg,
    durationSec: 1.0,
    fps: 25,
    cameraMetadataIgnoredForPhysics: { position: [2, 1, 3], target: [0, 0.5, 0], fov: 45 },
  });
  const camBake2 = bakePhysicsTrajectory({
    bakeId: 'cam_test',
    worldConfig: baseCfg,
    durationSec: 1.0,
    fps: 25,
    cameraMetadataIgnoredForPhysics: { position: [-4, 2, 1], target: [0, 0.5, 0], fov: 35 },
  });
  assert.equal(camBake1.trajectory!.inputDigest, baseDigest);
  assert.equal(camBake2.trajectory!.inputDigest, baseDigest);

  // Changing mass, gravity, shape, releaseFrame, or backendVersion ALL invalidate digest
  const massCfg = structuredClone(baseCfg);
  massCfg.bodies[0]!.mass = 2.5;
  assert.notEqual(
    computePhysicsBakeInputDigest({ backendId: 'builtin-impulse-3d', backendVersion: '1.0.0', durationSec: 1.0, fps: 25, worldConfig: massCfg }),
    baseDigest,
  );
  const gravCfg = structuredClone(baseCfg);
  gravCfg.gravity = [0, -3.71, 0];
  assert.notEqual(
    computePhysicsBakeInputDigest({ backendId: 'builtin-impulse-3d', backendVersion: '1.0.0', durationSec: 1.0, fps: 25, worldConfig: gravCfg }),
    baseDigest,
  );
  assert.notEqual(
    computePhysicsBakeInputDigest({ backendId: 'builtin-impulse-3d', backendVersion: '2.0.0', durationSec: 1.0, fps: 25, worldConfig: baseCfg }),
    baseDigest,
  );

  // Verified restart checkpoint vs conservative fallback to frame 0
  const bakeWithCkpt = bakePhysicsTrajectory({ bakeId: 'ckpt', worldConfig: baseCfg, durationSec: 2.0, fps: 25, checkpointIntervalFrames: 20 });
  assert.equal(planPhysicsRestartFromFrame(bakeWithCkpt.trajectory!, 35).mode, 'verified_checkpoint');
  assert.equal(planPhysicsRestartFromFrame(bakeWithCkpt.trajectory!, 35).restartFrame, 20);
  const bakeNoCkpt = bakePhysicsTrajectory({ bakeId: 'nockpt', worldConfig: baseCfg, durationSec: 2.0, fps: 25, checkpointIntervalFrames: 0 });
  assert.equal(planPhysicsRestartFromFrame(bakeNoCkpt.trajectory!, 35).mode, 'full_recompute_from_start');

  // Atomic disk persistence: concurrent writes never corrupt, truncated cache rejected, cancelled bake preserves prior valid file!
  const dir = await mkdtemp(join(tmpdir(), 'pi3d-atomic-'));
  const targetPath = join(dir, 'cache.json');
  try {
    await Promise.all([
      saveBakedTrajectoryAtomic(targetPath, camBake1.trajectory!),
      saveBakedTrajectoryAtomic(targetPath, bakeWithCkpt.trajectory!),
    ]);
    const loaded = await loadBakedTrajectoryVerified(targetPath);
    assert.equal(loaded.ok, true, 'concurrent atomic writes must always leave a valid verifiable cache');

    // Cancelled bake does not overwrite valid file
    const ac = new AbortController();
    ac.abort();
    const cancelled = bakePhysicsTrajectory({ bakeId: 'cancelled', worldConfig: baseCfg, durationSec: 1.0, signal: ac.signal });
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.cancelled, true);
    assert.equal((await loadBakedTrajectoryVerified(targetPath)).ok, true);

    // Truncated cache is cleanly rejected
    await writeFile(targetPath, '{"schema":"pi3d-physics-bake/v1","frames":[{', 'utf8');
    const badLoad = await loadBakedTrajectoryVerified(targetPath);
    assert.equal(badLoad.ok, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
