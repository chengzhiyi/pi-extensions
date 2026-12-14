import assert from 'node:assert/strict';
import test from 'node:test';
import { applyScenePatch, setCameraLock, setObjectLock } from '../src/contract/merge.ts';
import { evaluateSceneAt } from '../src/contract/timeline.ts';
import { createStarterScene, normalizeScene } from '../src/contract/types.ts';

test('createStarterScene defaults to a clean blank stage with 0 objects and theme-synced auto background', () => {
  const blank = createStarterScene();
  assert.equal(blank.schema, 'pi3d/v1');
  assert.equal(blank.background, 'auto');
  assert.equal(blank.objects.length, 0);
  assert.equal(blank.environment.grid, true);
  assert.ok(blank.lights.length >= 2);
});

test('normalizeScene creates valid defaults and deduplicates object IDs', () => {
  const scene = normalizeScene({
    title: 'Test Stage',
    objects: [
      { id: 'cube', type: 'box', position: [1, 2, 3] },
      { id: 'cube', type: 'sphere', position: [4, 5, 6] },
    ],
  });
  assert.equal(scene.schema, 'pi3d/v1');
  assert.equal(scene.objects.length, 2);
  assert.equal(scene.objects[0]!.id, 'cube');
  assert.equal(scene.objects[1]!.id, 'cube-2');
  assert.ok(scene.lights.length >= 1);
});

test('evaluateSceneAt deterministically interpolates tracks and respects camera lock', () => {
  const base = normalizeScene({
    camera: { position: [0, 2, 6], target: [0, 0, 0], fov: 45, locked: false },
    objects: [{ id: 'hero', type: 'box', position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }],
    timeline: {
      duration: 4,
      fps: 30,
      loop: true,
      tracks: [
        {
          id: 'move-hero',
          targetId: 'hero',
          property: 'position',
          easing: 'linear',
          keyframes: [
            { time: 0, value: [0, 0, 0] },
            { time: 2, value: [4, 2, 0] },
          ],
        },
        {
          id: 'cam-move',
          targetId: '__camera__',
          property: 'cameraPosition',
          easing: 'linear',
          keyframes: [
            { time: 0, value: [0, 2, 6] },
            { time: 2, value: [6, 4, 6] },
          ],
        },
      ],
      ambientMotions: [{ id: 'spin-hero', targetId: 'hero', kind: 'spin', speed: 2, axis: 'y' }],
    },
  });

  const mid = evaluateSceneAt(base, 1);
  assert.deepEqual(mid.objects.hero!.position, [2, 1, 0]);
  assert.equal(mid.objects.hero!.rotation[1], 2);
  assert.deepEqual(mid.camera.position, [3, 3, 6]);

  // Locking camera freezes camera track evaluation to the human-chosen camera pose
  const lockedCam = setCameraLock(base, true);
  const midLocked = evaluateSceneAt(lockedCam, 1);
  assert.deepEqual(midLocked.camera.position, [0, 2, 6]);
});

test('applyScenePatch protects human-locked camera and objects while applying non-conflicting changes', () => {
  let scene = createStarterScene('hero-stage');
  scene = setCameraLock(scene, true);
  scene = setObjectLock(scene, 'hero-sculpture', true);
  const origCamPos = [...scene.camera.position];
  const origHeroPos = [...scene.objects.find((o) => o.id === 'hero-sculpture')!.position];

  const outcome = applyScenePatch(scene, {
    updateCamera: { position: [12, 12, 12], fov: 60 },
    upsertObjects: [
      { id: 'hero-sculpture', position: [9, 9, 9] },
      { id: 'new-accent', name: 'New Sphere', type: 'sphere', position: [-2, 1, 1] },
    ],
    removeObjectIds: ['hero-sculpture'],
  });

  // Non-conflicting object WAS added
  assert.ok(outcome.appliedScene.objects.some((o) => o.id === 'new-accent'));
  // Locked camera and hero-sculpture were NOT overwritten or removed
  assert.deepEqual(outcome.appliedScene.camera.position, origCamPos);
  const keptHero = outcome.appliedScene.objects.find((o) => o.id === 'hero-sculpture');
  assert.ok(keptHero);
  assert.deepEqual(keptHero.position, origHeroPos);

  // Conflicts reported clearly and proposedScene contains the agent's full proposal
  assert.ok(outcome.conflicts.some((c) => c.kind === 'camera' && c.reason === 'locked'));
  assert.ok(outcome.conflicts.some((c) => c.kind === 'object' && c.targetId === 'hero-sculpture'));
  assert.deepEqual(outcome.proposedScene.camera.position, [12, 12, 12]);
});

test('GLB sub-node keyframes, ambient motions, subNodeOverrides, and interactive triggers evaluate & patch cleanly', () => {
  const base = normalizeScene({
    title: 'Interactive Car',
    objects: [
      {
        id: 'car',
        type: 'glb',
        geometry: { assetPath: 'scenes/car.glb' },
        position: [0, 0, 0],
        glbAnimation: { clip: 'Idle', speed: 1.5, loop: true, enabled: true },
        subNodeOverrides: {
          Door_FL: { rotation: [0, 0.2, 0] },
        },
        glbMeta: {
          animations: [{ name: 'Idle', duration: 2 }],
          subNodes: [{ name: 'Door_FL', parentName: null, isMesh: true }, { name: 'Wheel_FL', parentName: null, isMesh: true }],
        },
      },
    ],
    timeline: {
      duration: 4,
      fps: 30,
      loop: true,
      tracks: [
        {
          id: 'open-door',
          targetId: 'car::Door_FL',
          property: 'rotation',
          easing: 'linear',
          keyframes: [
            { time: 0, value: [0, 0, 0] },
            { time: 2, value: [0, -1.2, 0] },
          ],
        },
      ],
      ambientMotions: [
        { id: 'spin-wheel', targetId: 'car::Wheel_FL', kind: 'spin', speed: 3, axis: 'x' },
      ],
    },
    interactions: [
      {
        id: 'toggle-door-fl',
        label: '左前车门',
        triggerId: 'car::Door_FL',
        duration: 0.6,
        actions: [{ targetId: 'car::Door_FL', rotationDelta: [0, -1.1, 0] }],
      },
    ],
  });

  assert.equal(base.objects[0]!.glbAnimation?.clip, 'Idle');
  assert.equal(base.objects[0]!.glbMeta?.subNodes.length, 2);
  assert.equal(base.interactions.length, 1);

  const mid = evaluateSceneAt(base, 1);
  assert.deepEqual(mid.subNodes['car::Door_FL']!.rotation, [0, -0.6, 0]);
  assert.equal(mid.subNodes['car::Wheel_FL']!.rotation[0], 3);

  // Patching subNodeOverrides merges keys and supports upsertInteractions / removeInteractionIds
  const patched = applyScenePatch(base, {
    upsertObjects: [
      {
        id: 'car',
        glbAnimation: { clip: 'Drive', speed: 2 },
        subNodeOverrides: {
          Hood: { rotation: [-0.8, 0, 0] },
        },
      },
    ],
    upsertInteractions: [
      {
        id: 'toggle-hood',
        label: '引擎盖',
        triggerId: 'car::Hood',
        actions: [{ targetId: 'car::Hood', rotationDelta: [-0.8, 0, 0] }],
      },
    ],
    removeInteractionIds: ['toggle-door-fl'],
  });

  const car = patched.appliedScene.objects[0]!;
  assert.equal(car.glbAnimation?.clip, 'Drive');
  assert.equal(car.glbAnimation?.speed, 2);
  assert.deepEqual(car.subNodeOverrides?.Door_FL?.rotation, [0, 0.2, 0]);
  assert.deepEqual(car.subNodeOverrides?.Hood?.rotation, [-0.8, 0, 0]);
  assert.deepEqual(
    patched.appliedScene.interactions.map((it) => it.id),
    ['toggle-hood'],
  );
});

test('sculpted roundedBox, extrude, lathe, tube geometries and clearcoat normalize cleanly', () => {
  const scene = normalizeScene({
    title: 'Sculpted GT',
    objects: [
      {
        id: 'chassis',
        type: 'extrude',
        position: [0, 0.3, 0],
        geometry: {
          points: [
            [-1.8, 0],
            [1.9, 0],
            [1.6, 0.45],
            [0.3, 0.95],
            [-1.3, 0.85],
          ],
          holes: [
            [
              [-1.1, 0],
              [-0.7, 0.35],
              [-0.3, 0],
            ],
          ],
          depth: 1.5,
          bevelSize: 0.05,
          bevelThickness: 0.05,
          bevelSegments: 4,
          smoothCurve: true,
        },
        material: { color: '#dc2626', metalness: 0.85, roughness: 0.16, clearcoat: 1, clearcoatRoughness: 0.06 },
      },
      {
        id: 'nose-cone',
        type: 'lathe',
        position: [0, 0.4, 2],
        geometry: {
          points: [
            [0.01, -0.4],
            [0.4, -0.1],
            [0.25, 0.4],
          ],
          segments: 48,
        },
      },
      {
        id: 'lightbar',
        type: 'tube',
        position: [0, 0.45, -1.9],
        geometry: {
          path: [
            [-0.7, 0, 0],
            [0, 0.04, -0.05],
            [0.7, 0, 0],
          ],
          radius: 0.025,
          closed: false,
        },
      },
      {
        id: 'wing',
        type: 'roundedBox',
        position: [0, 0.9, -1.7],
        geometry: { width: 1.6, height: 0.06, depth: 0.3, radius: 0.025, segments: 4 },
      },
    ],
  });

  assert.equal(scene.objects[0]!.type, 'extrude');
  assert.equal(scene.objects[0]!.geometry?.smoothCurve, true);
  assert.equal(scene.objects[0]!.geometry?.holes?.length, 1);
  assert.equal(scene.objects[0]!.material?.clearcoat, 1);
  assert.equal(scene.objects[1]!.type, 'lathe');
  assert.equal(scene.objects[2]!.type, 'tube');
  assert.equal(scene.objects[3]!.type, 'roundedBox');
});
