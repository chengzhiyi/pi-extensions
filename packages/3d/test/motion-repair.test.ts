import assert from 'node:assert/strict';
import test from 'node:test';
import { generateBoundedMotionRepairCandidate } from '../src/contract/motion-repair.ts';
import { createNeutralMotionQaHoldFixture } from '../src/contract/motion-qa.ts';

test('repairs 115-frame 4.7 cm grasp offset and 5 cm foot slip within <= 2 rounds under identical thresholds without mutating original or adding anomalies', () => {
  const origFrames = createNeutralMotionQaHoldFixture({
    frameCount: 115,
    gripOffsetM: 0.047,
    footSlipM: 0.05,
  });
  const origSnapshot = JSON.stringify(origFrames);

  const candidate = generateBoundedMotionRepairCandidate({
    sourceVersion: 'v1-hold-115',
    expectedCurrentVersion: 'v1-hold-115',
    frames: origFrames,
    fps: 25,
    thresholds: { boneLengthRatio: 0.01, footSlipM: 0.01, graspOffsetM: 0.01 },
    allowedFrameRange: [0, 114],
    maxRounds: 2,
  });

  // Original input strictly untouched
  assert.equal(JSON.stringify(origFrames), origSnapshot);
  assert.equal(candidate.ok, true);
  assert.equal(candidate.stopReason, 'converged');
  assert.ok(candidate.roundsExecuted >= 1 && candidate.roundsExecuted <= 2);
  assert.equal(candidate.comparison.thresholdsMatch, true);
  assert.equal(candidate.comparison.coverageMatch, true);
  assert.equal(candidate.beforeQa.passed, false);
  assert.equal(candidate.afterQa.passed, true);
  assert.equal(candidate.afterQa.coverage.bone_length.anomalyCount, 0, 'must not introduce bone stretch');
  assert.ok((candidate.afterQa.coverage.grasp_offset.maxMeasuredValue ?? 1) <= 0.01);
  assert.ok((candidate.afterQa.coverage.foot_slip.maxMeasuredValue ?? 1) <= 0.01);

  // Reject keeps original unchanged
  const rejected = candidate.reject(origFrames);
  assert.equal(JSON.stringify(rejected), origSnapshot);

  // Accept refuses stale store version; succeeds on matching version and undo restores exact original
  const staleAccept = candidate.accept('v2-edited-elsewhere', origFrames);
  assert.equal(staleAccept.ok, false);
  if (!staleAccept.ok) assert.equal(staleAccept.code, 'stale_version');

  const okAccept = candidate.accept('v1-hold-115', origFrames);
  assert.equal(okAccept.ok, true);
  if (okAccept.ok) {
    assert.equal(JSON.stringify(okAccept.undo()), origSnapshot);
  }
});

test('preserves locked tracks and out-of-range frames; stops cleanly on unreachable, stale version, and cancellation', () => {
  const frames = createNeutralMotionQaHoldFixture({
    frameCount: 50,
    gripOffsetM: 0.047,
    footSlipM: 0.05,
  });

  // Lock foot_l and restrict edits to frames [10, 29]
  const partial = generateBoundedMotionRepairCandidate({
    sourceVersion: 'v1',
    expectedCurrentVersion: 'v1',
    frames,
    fps: 25,
    thresholds: { boneLengthRatio: 0.01, footSlipM: 0.01, graspOffsetM: 0.01 },
    allowedFrameRange: [10, 29],
    lockedJointIds: ['foot_l'],
  });
  // Out-of-range frames (0..9 and 30..49) stay byte-identical
  assert.equal(JSON.stringify(partial.candidateFrames.slice(0, 10)), JSON.stringify(frames.slice(0, 10)));
  assert.equal(JSON.stringify(partial.candidateFrames.slice(30)), JSON.stringify(frames.slice(30)));
  // Locked foot_l has zero diffs
  assert.equal(partial.diffs.some((d) => d.jointId === 'foot_l'), false);

  // Unreachable target (2.5m away) -> stops with unreachable and NEVER stretches bones
  const farFrames = createNeutralMotionQaHoldFixture({ frameCount: 20, gripOffsetM: 2.5 });
  const unreach = generateBoundedMotionRepairCandidate({
    sourceVersion: 'v1',
    expectedCurrentVersion: 'v1',
    frames: farFrames,
    fps: 25,
    thresholds: { boneLengthRatio: 0.01, graspOffsetM: 0.01 },
    allowedFrameRange: [0, 19],
  });
  assert.equal(unreach.stopReason, 'unreachable');
  assert.ok(unreach.unreachableDetails.length > 0);
  assert.equal(unreach.afterQa.coverage.bone_length.anomalyCount, 0);

  // Stale version stops immediately
  const stale = generateBoundedMotionRepairCandidate({
    sourceVersion: 'v1',
    expectedCurrentVersion: 'v2',
    frames,
    fps: 25,
    thresholds: {},
    allowedFrameRange: [0, 49],
  });
  assert.equal(stale.stopReason, 'stale_version');

  // Early cancellation via AbortController
  const ac = new AbortController();
  ac.abort();
  const cancelled = generateBoundedMotionRepairCandidate({
    sourceVersion: 'v1',
    expectedCurrentVersion: 'v1',
    frames,
    fps: 25,
    thresholds: {},
    allowedFrameRange: [0, 49],
    signal: ac.signal,
  });
  assert.equal(cancelled.stopReason, 'cancelled');
});
