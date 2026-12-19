import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compileActingCueSheet,
  dampedImpactOscillation,
  DEFAULT_ACTING_REPERTOIRE,
  evaluateBipedalLocomotion,
  evaluateCompiledActingAt,
  evaluateLipSyncEnvelope,
  reduceKeyframes,
  solveTwoBoneLimb,
  trapezoidSmoothstepEnvelope,
  type BipedalLocomotionRoute,
} from '../src/contract/acting.ts';
import { applyScenePatch } from '../src/contract/merge.ts';
import { vec3Dist } from '../src/contract/rig.ts';
import { evaluateSceneAt } from '../src/contract/timeline.ts';
import { normalizeScene } from '../src/contract/types.ts';

test('trapezoidSmoothstepEnvelope and dampedImpactOscillation behave deterministically', () => {
  assert.equal(trapezoidSmoothstepEnvelope(0, 1, 2), 0);
  assert.equal(trapezoidSmoothstepEnvelope(3.1, 1, 2), 0);
  assert.equal(trapezoidSmoothstepEnvelope(2.0, 1, 2, 0.25, 0.25), 1);
  const midAttack = trapezoidSmoothstepEnvelope(1.125, 1, 2, 0.25, 0.25);
  assert.ok(midAttack > 0.45 && midAttack < 0.55, `Expected smoothstep midpoint ~0.5, got ${midAttack}`);

  assert.equal(dampedImpactOscillation(0, 3, 6, 0.2), 0);
  const earlyOsc = Math.abs(dampedImpactOscillation(0.08, 3, 6, 0.2));
  const lateOsc = Math.abs(dampedImpactOscillation(1.2, 3, 6, 0.2));
  assert.ok(earlyOsc > 0.05 && lateOsc < earlyOsc * 0.1, 'Impact oscillation must decay exponentially');
});

test('compileActingCueSheet evaluates emotions, gestures, delayed follow-through, habits, and lip-sync', () => {
  const plan = compileActingCueSheet(DEFAULT_ACTING_REPERTOIRE, [
    {
      id: 'cue-wave',
      actorId: 'hero',
      startTime: 1.0,
      duration: 2.0,
      emotion: 'happy',
      gesture: 'wave',
      attackSec: 0.2,
      releaseSec: 0.2,
      followThroughDelay: 0.12,
      overshoot: 0.2,
      lipSyncText: 'Hello world, welcome to the 3D stage!',
      lookAtPoint: [1, 1.5, 3],
    },
  ]);

  assert.ok(plan.channels.length > 0);
  const before = evaluateCompiledActingAt(plan, 'hero', 0.2);
  assert.equal(before.emotion, 'neutral');
  assert.equal(before.lipSync, 0);

  // At t=1.10s: primary arm_r has already started raising, secondary ear_r is still delayed by 0.12s!
  const early = evaluateCompiledActingAt(plan, 'hero', 1.1);
  const armEarly = Math.abs(early.partOffsets.arm_r?.rotation[2] ?? 0);
  const earEarly = Math.abs(early.partOffsets.ear_r?.rotation[2] ?? 0);
  assert.ok(armEarly > 0.3, `Primary arm should be moving at t=1.1s, got ${armEarly}`);
  assert.equal(earEarly, 0, 'Secondary ear_r should honor followThroughDelay at t=1.1s');

  // At t=1.6s: full hold with smile morph, wave gesture, ear follow-through, gaze, and active lip-sync
  const mid = evaluateCompiledActingAt(plan, 'hero', 1.6);
  assert.equal(mid.emotion, 'happy');
  assert.ok((mid.morphWeights.smile ?? 0) > 0.7);
  assert.ok(Math.abs(mid.partOffsets.arm_r?.rotation[2] ?? 0) > 1.5);
  assert.ok(Math.abs(mid.partOffsets.ear_r?.rotation[2] ?? 0) > 0.1);
  assert.deepEqual(mid.gazePoint, [1, 1.5, 3]);

  // Explicit lip-sync envelope evaluation
  const explicitOpen = evaluateLipSyncEnvelope(1.5, 1.0, 2.0, {
    envelope: [
      [0, 0],
      [0.5, 0.9],
      [1.0, 0.1],
    ],
  });
  assert.ok(Math.abs(explicitOpen - 0.9) < 1e-4);
});

test('evaluateBipedalLocomotion plants stance foot strictly in world space without sliding and supports all modes', () => {
  const route: BipedalLocomotionRoute = {
    id: 'walk-route',
    actorId: 'hero',
    groundY: 0,
    stepLength: 0.5,
    stepHeight: 0.14,
    stanceWidth: 0.26,
    waypoints: [
      { time: 0, position: [0, 0, 0], mode: 'walk' },
      { time: 2, position: [0, 0, 2], mode: 'jump', jumpHeight: 0.7 },
      { time: 3, position: [0, 0, 2.6], mode: 'sit' },
      { time: 4, position: [0, 0, 2.6], mode: 'sleep' },
    ],
  };

  // Sample two points inside the exact same stance half-stride (stepIndex === 0, z in [0.05, 0.35])
  const s1 = evaluateBipedalLocomotion(route, 0.1);
  const s2 = evaluateBipedalLocomotion(route, 0.35);
  assert.equal(s1.mode, 'walk');
  assert.equal(s1.leftFootPlanted, true);
  assert.equal(s2.leftFootPlanted, true);
  assert.equal(s1.leftFootWorld[1], 0);
  assert.equal(s2.leftFootWorld[1], 0);
  // World-anchored planted foot MUST NOT slide horizontally!
  const slide = vec3Dist(s1.leftFootWorld, s2.leftFootWorld);
  assert.ok(slide < 1e-6, `Planted foot must stay locked in world space, slid by ${slide}`);
  // Swing foot rises above ground mid-stride
  assert.ok(s2.rightFootWorld[1] > 0.04, `Swing foot should lift off ground, y=${s2.rightFootWorld[1]}`);

  // Jump midpoint is airborne above ground
  const jumpMid = evaluateBipedalLocomotion(route, 2.5);
  assert.equal(jumpMid.mode, 'jump');
  assert.ok(jumpMid.rootPosition[1] > 0.5);
  assert.equal(jumpMid.leftFootPlanted, false);

  // Sit & Sleep modes
  const sit = evaluateBipedalLocomotion(route, 3.2);
  assert.equal(sit.mode, 'sit');
  assert.ok(sit.leftLegRotation[0] < -1.0);

  const sleep = evaluateBipedalLocomotion(route, 4.0);
  assert.equal(sleep.mode, 'sleep');
  assert.ok(sleep.rootRotation[0] < -1.2);
});

test('solveTwoBoneLimb and reduceKeyframes work accurately and preserve fidelity', () => {
  const solved = solveTwoBoneLimb({
    upperWorldPos: [0, 2, 0],
    lowerWorldPos: [0, 1, 0],
    endWorldPos: [0, 0, 0],
    targetWorldPos: [0, 0.8, 0.8],
    poleHint: [0, 0, 1],
    weight: 1,
  });
  assert.ok(vec3Dist(solved.solvedEndWorldPos, [0, 0.8, 0.8]) < 1e-3);

  // Dense linear ramp of 21 keyframes should reduce to just 2 endpoints
  const linearKfs = Array.from({ length: 21 }, (_, i) => ({
    time: i * 0.1,
    value: [i * 0.1, i * 0.2, 0] as [number, number, number],
  }));
  const reducedLinear = reduceKeyframes(linearKfs, 0.001);
  assert.equal(reducedLinear.length, 2);
  assert.equal(reducedLinear[0]!.time, 0);
  assert.equal(reducedLinear[1]!.time, 2);

  // Curve with a sharp peak preserves the peak within tolerance
  const peakKfs = [
    { time: 0, value: 0 },
    { time: 0.5, value: 0.5 },
    { time: 1.0, value: 1.0 },
    { time: 1.5, value: 0.5 },
    { time: 2.0, value: 0 },
  ];
  const reducedPeak = reduceKeyframes(peakKfs, 0.01);
  assert.equal(reducedPeak.length, 3);
  assert.equal(reducedPeak[1]!.time, 1.0);
});

test('declarative scene.characters and scene.acting evaluate automatically in evaluateSceneAt and patch cleanly', () => {
  const base = normalizeScene({
    title: 'Acting Stage',
    objects: [{ id: 'hero', type: 'mascot', position: [0, 0, 0] }],
    characters: [{ id: 'hero-char', objectId: 'hero', name: 'Companion' }],
    acting: {
      cueSheet: [
        { id: 'c1', actorId: 'hero-char', startTime: 0, duration: 2, emotion: 'surprised', gesture: 'wave' },
      ],
      locomotionRoutes: [
        {
          id: 'r1',
          actorId: 'hero-char',
          groundY: 0,
          waypoints: [
            { time: 0, position: [0, 0, 0], mode: 'walk' },
            { time: 2, position: [2, 0, 0], mode: 'walk' },
          ],
        },
      ],
    },
    timeline: { duration: 4, fps: 30, loop: false },
  });

  const frame = evaluateSceneAt(base, 1.0);
  assert.ok(frame.acting.hero);
  assert.equal(frame.acting.hero.emotion, 'surprised');
  assert.ok(frame.objects.hero!.position[0] > 0.9 && frame.objects.hero!.position[0] < 1.1);
  assert.ok(Math.abs(frame.subNodes['hero::arm_r']?.rotation[2] ?? 0) > 1.2);

  const patched = applyScenePatch(base, {
    updateCameraRules: { keepScreenVisible: ['screen-1'], minScreenMargin: 0.05 },
    upsertCharacters: [{ id: 'hero-char', objectId: 'hero', name: 'Updated Companion' }],
  });
  assert.equal(patched.appliedScene.cameraRules?.minScreenMargin, 0.05);
  assert.equal(patched.appliedScene.characters?.[0]?.name, 'Updated Companion');
});
