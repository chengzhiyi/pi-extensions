import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createBeatReplacementCandidate,
  createDefaultFourBeatPlan,
  evaluateSequencePlan,
  type SequenceProjectStore,
} from '../src/contract/sequence-plan.ts';
import { LocalMotionAssetLibrary } from '../src/contract/motion-assets.ts';
import { createNeutralBipedContactScene } from '../src/contract/animation-samples.ts';

function buildFixtureLibrary(): LocalMotionAssetLibrary {
  const lib = new LocalMotionAssetLibrary();
  const compact = createNeutralBipedContactScene({ proportion: 'compact', includeContactIk: true });
  const rig = compact.animation!.rigs[0]!;
  const clip = compact.animation!.clips![0]!;
  lib.saveAssetVersion({
    assetId: 'walk_neutral',
    name: 'Neutral Walk',
    kind: 'walk',
    version: '1.0.0',
    source: { id: 'w1', rig, clip, fps: 25 },
    verificationStatus: 'verified',
  });
  lib.saveAssetVersion({
    assetId: 'hold_neutral',
    name: 'Neutral Hold',
    kind: 'hold',
    version: '1.0.0',
    source: { id: 'h1', rig, clip, fps: 25 },
    verificationStatus: 'verified',
  });
  return lib;
}

test('generates deterministic 4-beat plan (approach -> notice -> hesitate -> handover) with asset versions, preview events, and blind-review packet', () => {
  const lib = buildFixtureLibrary();
  const compactRig = createNeutralBipedContactScene({ proportion: 'compact' }).animation!.rigs[0]!;
  const tallRig = createNeutralBipedContactScene({ proportion: 'tall' }).animation!.rigs[0]!;
  const plan = createDefaultFourBeatPlan();

  const eval1 = evaluateSequencePlan(plan, lib, { actorA: compactRig, actorB: tallRig });
  const eval2 = evaluateSequencePlan(plan, lib, { actorA: compactRig, actorB: tallRig });

  assert.equal(eval1.ok, true);
  assert.equal(eval1.beats.length, 4);
  assert.deepEqual(
    eval1.beats.map((b) => b.kind),
    ['approach', 'notice', 'hesitate', 'handover'],
  );
  assert.equal(eval1.beats[0]!.resolvedVersion, '1.0.0');
  assert.equal(eval1.previewEvents.length, 4);
  assert.deepEqual(eval1.previewEvents, eval2.previewEvents, 'repeated evaluation must be deterministic');
  assert.equal(eval1.blindReviewPacket.shots.length, 4);
  assert.equal(eval1.blindReviewPacket.humanRecallStatus, 'pending_human_blind_review');
});

test('local pause swap preserves locked beats/camera; rejects missing assets, short duration, and contact conflicts; confirm & undo work without implicit main writes', () => {
  const lib = buildFixtureLibrary();
  const basePlan = createDefaultFourBeatPlan();
  const store: SequenceProjectStore = { version: 1, mainPlan: structuredClone(basePlan) };
  const mainSnapshot = JSON.stringify(store.mainPlan);

  // 1. Replace unlocked hesitate pause beat without disturbing locked beats or locked camera
  const cand = createBeatReplacementCandidate({
    basePlan: store.mainPlan,
    targetBeatId: 'beat_3_hesitate',
    patch: { startSec: 2.1, endSec: 2.85, emotionIntent: { intent: 'hesitant', intensity: 0.95 } },
    library: lib,
  });
  assert.equal(cand.evaluation.ok, true);
  // Main store is STILL untouched before confirm!
  assert.equal(JSON.stringify(store.mainPlan), mainSnapshot);

  // Confirm updates store, undo restores bit-exact original
  const conf = cand.confirm(store);
  assert.equal(conf.ok, true);
  if (conf.ok) {
    assert.equal(store.version, 2);
    assert.equal(store.mainPlan.beats[2]!.emotionIntent?.intensity, 0.95);
    assert.deepEqual(store.mainPlan.beats[0], basePlan.beats[0], 'locked beat 1 untouched');
    assert.deepEqual(store.mainPlan.beats[3], basePlan.beats[3], 'locked beat 4 untouched');
    assert.deepEqual(store.mainPlan.camera, basePlan.camera, 'locked camera untouched');
    conf.undo();
    assert.equal(store.version, 1);
    assert.equal(JSON.stringify(store.mainPlan), mainSnapshot);
  }

  // 2. Trying to edit locked beat or locked camera fails explicitly
  const lockedAttempt = createBeatReplacementCandidate({
    basePlan: store.mainPlan,
    targetBeatId: 'beat_1_approach',
    patch: { endSec: 1.0 },
    cameraPatch: { id: 'cam_hack' },
    library: lib,
  });
  assert.equal(lockedAttempt.evaluation.ok, false);
  const lockCodes = lockedAttempt.evaluation.conflicts.map((c) => c.code);
  assert.ok(lockCodes.includes('locked_beat_violation'));
  assert.ok(lockCodes.includes('locked_camera_violation'));

  // 3. Missing asset, insufficient duration, and mutually exclusive contact overlap all flagged honestly!
  const conflictPlan = createDefaultFourBeatPlan({ totalDurationSec: 3.0 });
  conflictPlan.beats[2]!.assetId = 'nonexistent_asset_xyz';
  conflictPlan.beats[2]!.endSec = 3.2; // overlaps beat_4_handover [2.9, 4.6] on exclusive wrist_r AND exceeds 3.0s!
  const badEval = evaluateSequencePlan(conflictPlan, lib);
  assert.equal(badEval.ok, false);
  const badCodes = new Set(badEval.conflicts.map((c) => c.code));
  assert.ok(badCodes.has('missing_asset'));
  assert.ok(badCodes.has('insufficient_duration'));
  assert.ok(badCodes.has('contact_conflict'));
});
