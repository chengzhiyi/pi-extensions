import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyEmotionIntentOverlay,
  createNeutralApproachBaseTrajectory,
  DEFAULT_NEUTRAL_ACTING_STYLE,
  type ActingStyleProfile,
} from '../src/contract/acting-intent.ts';

test('generates distinct relaxed and hesitant overlays with >= 2 explainable channel diffs while intensity=0 and disable restore bit-exact base', () => {
  const base = createNeutralApproachBaseTrajectory(60, 25);
  const baseJson = JSON.stringify(base);

  const zero = applyEmotionIntentOverlay(base, {
    id: 'ov_zero',
    enabled: true,
    intent: 'hesitant',
    intensity: 0,
    startTimeSec: 0,
    endTimeSec: 2.4,
  });
  assert.equal(JSON.stringify(zero.frames), baseJson, 'intensity=0 must restore bit-exact base trajectory');

  const disabled = applyEmotionIntentOverlay(base, {
    id: 'ov_off',
    enabled: false,
    intent: 'hesitant',
    intensity: 1,
    startTimeSec: 0,
    endTimeSec: 2.4,
  });
  assert.equal(JSON.stringify(disabled.frames), baseJson, 'disabled overlay must restore bit-exact base trajectory');

  const relaxed = applyEmotionIntentOverlay(base, {
    id: 'ov_relaxed',
    enabled: true,
    intent: 'relaxed',
    intensity: 0.9,
    startTimeSec: 0,
    endTimeSec: 2.4,
    lockedTimestampsSec: [1.2],
  });
  const hesitant = applyEmotionIntentOverlay(base, {
    id: 'ov_hesitant',
    enabled: true,
    intent: 'hesitant',
    intensity: 0.9,
    startTimeSec: 0,
    endTimeSec: 2.4,
    lockedTimestampsSec: [1.2],
  });

  assert.equal(relaxed.ok && hesitant.ok, true);
  assert.ok(relaxed.channelDiffs.length >= 2);
  assert.ok(hesitant.channelDiffs.length >= 2);
  assert.ok(hesitant.channelDiffs.some((d) => d.channel === 'gaze'));
  assert.ok(hesitant.channelDiffs.some((d) => d.channel === 'body_rhythm'));
  assert.notEqual(relaxed.frames[35]!.headGazeYawRad, hesitant.frames[35]!.headGazeYawRad);
  assert.equal(hesitant.maxLockedContactDriftM, 0, 'feet & grasp contacts must never be overwritten');
  assert.equal(hesitant.maxLockedTimestampDrift, 0, 'locked timestamp 1.2s must remain exact');
  assert.equal(JSON.stringify(hesitant.undo()), baseJson);
});

test('degrades explicitly when facial channels missing and supports replaceable style profiles', () => {
  const base = createNeutralApproachBaseTrajectory(40, 25);
  const customStyle: ActingStyleProfile = structuredClone(DEFAULT_NEUTRAL_ACTING_STYLE);
  customStyle.id = 'custom_stylized_v2';
  customStyle.presets.hesitant.gazeYawOffsetRad = -0.45;

  const noFace = applyEmotionIntentOverlay(base, {
    id: 'ov_no_face',
    enabled: true,
    intent: 'hesitant',
    intensity: 1,
    startTimeSec: 0,
    endTimeSec: 1.6,
    availableChannels: ['gaze', 'body_rhythm', 'torso_posture'],
    styleProfile: customStyle,
  });

  assert.equal(noFace.ok, true);
  assert.equal(noFace.styleProfileId, 'custom_stylized_v2');
  assert.ok(noFace.fallbackPaths.some((p) => p.includes('missing_facial_morph_channels')));
  assert.equal(noFace.channelDiffs.some((d) => d.channel === 'facial_morphs'), false);
});
