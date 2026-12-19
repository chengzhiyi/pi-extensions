import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeWorldPoses,
  evaluateAutoBlink,
  evaluateEventEnvelope,
  simulateDeterministicSpring,
  solveLookAtEuler,
  solveTwoBoneIk,
  vec3Dist,
} from '../src/contract/rig.ts';
import { evaluateSceneAt } from '../src/contract/timeline.ts';
import { normalizeScene } from '../src/contract/types.ts';

test('lookAt constraint orients toward target with angular yaw/pitch clamps and activeRange gating', () => {
  // Looking straight right (+X) from origin -> yaw = +PI/2
  const unclamped = solveLookAtEuler({
    sourceWorldPos: [0, 0, 0],
    targetWorldPos: [5, 0, 0],
    restLocalEuler: [0, 0, 0],
    weight: 1,
  });
  assert.ok(Math.abs(unclamped[1] - Math.PI / 2) < 1e-4, `Expected yaw ~PI/2, got ${unclamped[1]}`);

  // Clamped to 45 deg yaw -> yaw = PI/4
  const clamped = solveLookAtEuler({
    sourceWorldPos: [0, 0, 0],
    targetWorldPos: [5, 0, 0],
    restLocalEuler: [0, 0, 0],
    weight: 1,
    maxYawDeg: 45,
  });
  assert.ok(Math.abs(clamped[1] - Math.PI / 4) < 1e-4, `Expected clamped yaw ~PI/4, got ${clamped[1]}`);

  // Scene-level evaluation with activeRange [1, 3]
  const doc = normalizeScene({
    objects: [
      { id: 'head', type: 'sphere', position: [0, 1.6, 0], rotation: [0, 0, 0] },
      { id: 'target', type: 'box', position: [4, 1.6, 0], rotation: [0, 0, 0] },
    ],
    constraints: [
      {
        id: 'head-look',
        type: 'lookAt',
        sourceId: 'head',
        targetId: 'target',
        maxYawDeg: 60,
        activeRange: [1, 3],
      },
    ],
    timeline: { duration: 4, fps: 30, loop: false, tracks: [], ambientMotions: [] },
  });

  const beforeRange = evaluateSceneAt(doc, 0.5);
  assert.equal(beforeRange.objects.head!.rotation[1], 0);

  const inRange = evaluateSceneAt(doc, 2.0);
  assert.ok(Math.abs(inRange.objects.head!.rotation[1] - Math.PI / 3) < 1e-3);

  const afterRange = evaluateSceneAt(doc, 3.5);
  assert.equal(afterRange.objects.head!.rotation[1], 0);
});

test('twoBoneIk analytic solver pins limb end to moving target/floor height without floating or sliding', () => {
  // Direct math verification
  const solved = solveTwoBoneIk({
    upperWorldPos: [0, 2, 0],
    lowerWorldPos: [0, 1, 0],
    endWorldPos: [0, 0, 0],
    targetWorldPos: [0.8, 0.9, 0.4],
    poleHint: [0, 0, 1],
    weight: 1,
  });
  assert.equal(solved.reachClamped, false);
  assert.ok(
    vec3Dist(solved.solvedEndWorldPos, [0.8, 0.9, 0.4]) < 1e-4,
    `End effector must reach target cleanly, got [${solved.solvedEndWorldPos.join(',')}]`,
  );

  // Full hierarchy scene test: arm chain upper -> lower -> hand pinned to animated prop!
  const makeRigDoc = (propY: number) =>
    normalizeScene({
      objects: [
        { id: 'upper', type: 'group', position: [0, 2, 0], rotation: [0, 0, 0] },
        { id: 'lower', type: 'group', parentId: 'upper', position: [0, -1, 0], rotation: [0, 0, 0] },
        { id: 'hand', type: 'sphere', parentId: 'lower', position: [0, -1, 0], rotation: [0, 0, 0] },
        { id: 'prop', type: 'box', position: [0.9, propY, 0.25], rotation: [0, 0, 0] },
      ],
      constraints: [
        {
          id: 'arm-pin',
          type: 'twoBoneIk',
          upperId: 'upper',
          lowerId: 'lower',
          endId: 'hand',
          targetId: 'prop',
          targetOffset: [0, 0.1, 0],
          poleHint: [0, 0, -1],
          weight: 1,
        },
      ],
    });

  for (const propY of [0.5, 1.1, 1.6]) {
    const doc = makeRigDoc(propY);
    const frame = evaluateSceneAt(doc, 0);
    const poses = computeWorldPoses(doc.objects, frame.objects);
    const handWorld = poses.get('hand')!.position;
    const expectedTarget: [number, number, number] = [0.9, propY + 0.1, 0.25];
    const err = vec3Dist(handWorld, expectedTarget);
    assert.ok(err < 1e-3, `Hand must stay pinned when propY=${propY}; world=${handWorld}, target=${expectedTarget}, err=${err}`);
  }
});

test('deterministic 60Hz spring secondary motion produces bit-for-bit identical output in arbitrary frame order', () => {
  // Standalone spring physics check
  const samples = Array.from({ length: 181 }, (_, i) => {
    const t = i / 60;
    return { position: [Math.sin(t * 4) * 1.2, 0, 0] as [number, number, number] };
  });
  const trajA = simulateDeterministicSpring(samples, { axis: 'z', stiffness: 70, damping: 6, amplitude: 0.4, maxAngleRad: 0.5 });
  const trajB = simulateDeterministicSpring(samples, { axis: 'z', stiffness: 70, damping: 6, amplitude: 0.4, maxAngleRad: 0.5 });
  assert.deepEqual(trajA, trajB);
  assert.ok(trajA.some((v) => Math.abs(v[2]) > 0.02), 'Lateral X acceleration must excite Z spring swing');
  assert.ok(trajA.every((v) => v[0] === 0 && v[1] === 0 && Math.abs(v[2]) <= 0.5 + 1e-9), 'Axis filter & maxAngleRad clamp must hold');

  // Full scene multi-worker / random-order determinism check
  const rawScene = {
    objects: [
      { id: 'body', type: 'group', position: [0, 1, 0] },
      { id: 'hair', type: 'capsule', parentId: 'body', position: [0, 0.5, -0.2] },
    ],
    constraints: [
      { id: 'hair-spring', type: 'spring', targetId: 'hair', axis: 'all', stiffness: 65, damping: 7, amplitude: 0.45, maxAngleRad: 0.6 },
    ],
    timeline: {
      duration: 3,
      fps: 24,
      loop: false,
      tracks: [
        {
          id: 'body-move',
          targetId: 'body',
          property: 'position',
          easing: 'easeInOut',
          keyframes: [
            { time: 0, value: [0, 1, 0] },
            { time: 1, value: [2.5, 1.3, 0] },
            { time: 2, value: [0, 1, 0] },
          ],
        },
      ],
    },
  };

  const doc1 = normalizeScene(rawScene);
  const doc2 = normalizeScene(rawScene);

  // Worker 1 evaluates backwards: t=2.25, t=0.75, t=1.5
  const f1_225 = evaluateSceneAt(doc1, 2.25).objects.hair!.rotation;
  const f1_075 = evaluateSceneAt(doc1, 0.75).objects.hair!.rotation;
  const f1_150 = evaluateSceneAt(doc1, 1.5).objects.hair!.rotation;

  // Worker 2 evaluates forward on a fresh document instance: t=0.75, t=1.5, t=2.25
  const f2_075 = evaluateSceneAt(doc2, 0.75).objects.hair!.rotation;
  const f2_150 = evaluateSceneAt(doc2, 1.5).objects.hair!.rotation;
  const f2_225 = evaluateSceneAt(doc2, 2.25).objects.hair!.rotation;

  assert.deepEqual(f1_075, f2_075);
  assert.deepEqual(f1_150, f2_150);
  assert.deepEqual(f1_225, f2_225);
  assert.ok(Math.abs(f1_075[2]) > 0.005 || Math.abs(f1_150[2]) > 0.005, 'Spring rotation must be visibly active');
});

test('breathe and autoBlink micro-motions run deterministically and autoBlink yields to manual morph tracks', () => {
  // Find a timestamp where seeded autoBlink fires
  let blinkPeakTime = -1;
  for (let t = 0; t <= 8; t += 0.02) {
    const v = evaluateAutoBlink(t, { seed: 42, interval: 2.0, blinkDuration: 0.2 });
    if (v > 0.7) {
      blinkPeakTime = t;
      break;
    }
  }
  assert.ok(blinkPeakTime > 0, 'Seeded autoBlink should fire within 8 seconds');
  assert.equal(
    evaluateAutoBlink(blinkPeakTime, { seed: 42, interval: 2.0, blinkDuration: 0.2 }),
    evaluateAutoBlink(blinkPeakTime, { seed: 42, interval: 2.0, blinkDuration: 0.2 }),
  );

  // Scene with breathe + autoBlink (no manual blink override)
  const docAuto = normalizeScene({
    objects: [
      { id: 'chest', type: 'box', position: [0, 1, 0] },
      { id: 'char', type: 'glb', geometry: { assetPath: 'scenes/char.glb' }, position: [0, 0, 0] },
    ],
    timeline: {
      duration: 10,
      fps: 24,
      loop: false,
      tracks: [],
      ambientMotions: [
        { id: 'm-breathe', targetId: 'chest', kind: 'breathe', speed: 1, amplitude: 0.05 },
        { id: 'm-blink', targetId: 'char', kind: 'autoBlink', seed: 42, interval: 2.0, blinkDuration: 0.2, morphName: 'Head#eyeBlink' },
      ],
    },
  });

  const autoFrame = evaluateSceneAt(docAuto, blinkPeakTime);
  assert.ok((autoFrame.morphWeights['char::Head#eyeBlink'] ?? 0) > 0.7);
  const breatheFrame = evaluateSceneAt(docAuto, 1.0);
  assert.ok(breatheFrame.objects.chest!.scale[1] > 1.01, 'breathe should gently expand chest scale Y');

  // Now add a manual morphWeight track covering blinkPeakTime -> autoBlink MUST yield!
  const docManual = normalizeScene({
    ...docAuto,
    timeline: {
      ...docAuto.timeline,
      tracks: [
        {
          id: 'manual-blink',
          targetId: 'char::Head#eyeBlink',
          property: 'morphWeight',
          easing: 'linear',
          keyframes: [
            { time: Math.max(0, blinkPeakTime - 0.5), value: 0.1 },
            { time: blinkPeakTime + 0.5, value: 0.1 },
          ],
        },
      ],
    },
  });

  const manualFrame = evaluateSceneAt(docManual, blinkPeakTime);
  assert.ok(
    Math.abs((manualFrame.morphWeights['char::Head#eyeBlink'] ?? 0) - 0.1) < 1e-6,
    'autoBlink must yield cleanly when a manual morphWeight track is active',
  );
});

test('timeline events driver couples multiple prop impulses/flips to one event timestamp', () => {
  assert.equal(evaluateEventEnvelope(0.5, 1.0, 0.1, 0.2, 0.3), 0);
  assert.ok(Math.abs(evaluateEventEnvelope(1.05, 1.0, 0.1, 0.2, 0.3) - 0.5) < 1e-6);
  assert.equal(evaluateEventEnvelope(1.2, 1.0, 0.1, 0.2, 0.3), 1);
  assert.ok(Math.abs(evaluateEventEnvelope(1.45, 1.0, 0.1, 0.2, 0.3) - 0.5) < 1e-6);
  assert.equal(evaluateEventEnvelope(1.7, 1.0, 0.1, 0.2, 0.3), 0);
  // Latched state flip (no hold/release)
  assert.equal(evaluateEventEnvelope(5.0, 1.0, 0), 1);

  const makeEventScene = (impactTime: number) =>
    normalizeScene({
      lights: [{ id: 'lamp-light', type: 'point', color: '#ffcc88', intensity: 0.4, position: [0, 2, 0] }],
      objects: [
        { id: 'cup', type: 'cylinder', position: [0, 1, 0] },
        { id: 'spark', type: 'sphere', position: [0, 1.2, 0], visible: true },
        { id: 'bulb', type: 'sphere', position: [0, 2, 0], material: { color: '#fff3d6', emissive: '#ffaa44', emissiveIntensity: 0.2 } },
      ],
      timeline: {
        duration: 6,
        fps: 24,
        loop: false,
        events: [
          {
            id: 'ev-impact',
            time: impactTime,
            label: 'Table Slam',
            actions: [
              { targetId: 'cup', property: 'position', delta: [0, 0.4, 0], attackSec: 0.05, holdSec: 0.1, releaseSec: 0.2 },
              { targetId: 'spark', property: 'visible', value: false },
              { targetId: 'bulb', property: 'emissiveIntensity', value: 2.6, attackSec: 0.1 },
              { targetId: 'lamp-light', property: 'intensity', value: 2.2, attackSec: 0.1 },
            ],
          },
        ],
      },
    });

  // With event at t=1.0: at t=1.1 cup jumps +0.4, spark hides, bulb glows 2.6, lamp-light boosts to 2.2; at t=2.1 cup is back at rest
  const s1 = makeEventScene(1.0);
  const f1 = evaluateSceneAt(s1, 1.1);
  assert.ok(Math.abs(f1.objects.cup!.position[1] - 1.4) < 1e-5);
  assert.equal(f1.visibilityOverrides.spark, false);
  assert.ok(Math.abs((f1.emissiveIntensities.bulb ?? 0) - 2.6) < 1e-5);
  assert.ok(Math.abs((f1.lightIntensities['lamp-light'] ?? 0) - 2.2) < 1e-5);
  assert.ok(Math.abs(evaluateSceneAt(s1, 2.1).objects.cup!.position[1] - 1.0) < 1e-5);

  // Move single event timestamp from 1.0 -> 2.0: ALL coupled prop/light/emissive actions shift automatically!
  const s2 = makeEventScene(2.0);
  const f2Early = evaluateSceneAt(s2, 1.1);
  assert.ok(Math.abs(f2Early.objects.cup!.position[1] - 1.0) < 1e-5);
  assert.equal(f2Early.visibilityOverrides.spark, undefined);
  assert.equal(f2Early.emissiveIntensities.bulb, undefined);
  assert.equal(f2Early.lightIntensities['lamp-light'], undefined);
  const f2Late = evaluateSceneAt(s2, 2.1);
  assert.ok(Math.abs(f2Late.objects.cup!.position[1] - 1.4) < 1e-5);
  assert.equal(f2Late.visibilityOverrides.spark, false);
  assert.ok(Math.abs((f2Late.emissiveIntensities.bulb ?? 0) - 2.6) < 1e-5);
  assert.ok(Math.abs((f2Late.lightIntensities['lamp-light'] ?? 0) - 2.2) < 1e-5);
});
