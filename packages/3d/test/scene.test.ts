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
