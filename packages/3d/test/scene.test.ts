import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildWorldInspectionReport,
  collectReferencedWorkspaceAssets,
  diffSceneDocuments,
  scanTransparentDepthWriteHazards,
} from '../src/contract/inspect.ts';
import { applyScenePatch, setCameraLock, setObjectLock } from '../src/contract/merge.ts';
import { classifyWorkspaceAssetCategory, resolveSceneAssetCandidates } from '../src/contract/paths.ts';
import {
  applyEasing,
  evaluateClipTracksAt,
  evaluateGlbClipTime,
  evaluateSceneAt,
  solveCubicBezier,
} from '../src/contract/timeline.ts';
import { createStarterScene, normalizeScene, normalizeSceneWithDiagnostics } from '../src/contract/types.ts';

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

test('tube radius accepts 0.001, toneMapping & hdrPath normalize safely, and PBR material maps reject external URLs', () => {
  const scene = normalizeScene({
    background: '#ffffff',
    environment: {
      preset: 'minimal',
      toneMapping: 'none',
      hdrPath: 'scenes/studio.hdr',
    },
    lights: [
      { id: 'sun', type: 'directional', color: '#ffffff', intensity: 2, position: [4, 8, 4], shadowExtent: 28, shadowBias: -0.0004 },
      { id: 'spot-1', type: 'spot', color: '#fef08a', intensity: 3, position: [0, 6, 4], target: [0, 1, 0] },
    ],
    objects: [
      {
        id: 'thin-wire',
        type: 'tube',
        geometry: {
          path: [[-1, 0, 0], [0, 0.2, 0], [1, 0, 0]],
          radius: 0.001,
        },
        material: {
          color: '#ffffff',
          map: 'scenes/albedo.png',
          normalMap: 'data:image/png;base64,iVBORw0KGgo=',
          roughnessMap: 'https://evil.example.com/blocked.png',
          aoMap: '../escape.png',
          uvRepeat: [2, 3],
          uvOffset: [0.1, -0.2],
          sheen: 0.6,
          sheenRoughness: 0.4,
          sheenColor: '#f8fafc',
          transmission: 0.75,
          ior: 1.45,
          thickness: 0.3,
          envMapIntensity: 1.4,
          opacity: 0.5,
          alphaTest: 0.1,
          renderOrder: 5,
          blending: 'additive',
        },
      },
    ],
  });

  assert.equal(scene.environment.toneMapping, 'none');
  assert.equal(scene.environment.hdrPath, 'scenes/studio.hdr');
  assert.equal(scene.lights[0]!.shadowExtent, 28);
  assert.equal(scene.lights[0]!.shadowBias, -0.0004);
  assert.deepEqual(scene.lights[1]!.target, [0, 1, 0]);

  const wire = scene.objects[0]!;
  assert.equal(wire.geometry?.radius, 0.001);
  assert.equal(wire.material?.map, 'scenes/albedo.png');
  assert.equal(wire.material?.normalMap, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(wire.material?.roughnessMap, undefined, 'External HTTP URLs must be rejected under strict offline CSP');
  assert.equal(wire.material?.aoMap, undefined, 'Path traversal textures must be rejected');
  assert.deepEqual(wire.material?.uvRepeat, [2, 3]);
  assert.deepEqual(wire.material?.uvOffset, [0.1, -0.2]);
  assert.equal(wire.material?.sheen, 0.6);
  assert.equal(wire.material?.transmission, 0.75);
  assert.equal(wire.material?.ior, 1.45);
  assert.equal(wire.material?.thickness, 0.3);
  assert.equal(wire.material?.envMapIntensity, 1.4);
  assert.equal(wire.material?.depthWrite, undefined, 'Transparent depthWrite remains unset so engine defaults to false');
  assert.equal(wire.material?.alphaTest, 0.1);
  assert.equal(wire.material?.renderOrder, 5);
  assert.equal(wire.material?.blending, 'additive');

  // Default toneMapping stays 'aces' for backward compatibility
  const defaultScene = normalizeScene({});
  assert.equal(defaultScene.environment.toneMapping, 'aces');
});

test('render settings, cameraFocusDistance & cameraAperture tracks, and negative GLB speed evaluate deterministically', () => {
  const base = normalizeScene({
    render: {
      qualityPreset: 'cinema',
      supersample: 1.5,
      dof: { enabled: true, focusDistance: 4, aperture: 0.01 },
      ao: { enabled: true, intensity: 0.5, radius: 0.6 },
      bloom: { enabled: true, threshold: 0.9, strength: 0.4, radius: 0.5 },
      grade: { vignette: 0.2, exposure: 1.1 },
    },
    timeline: {
      duration: 4,
      fps: 30,
      loop: true,
      tracks: [
        {
          id: 'rack-focus',
          targetId: '__camera__',
          property: 'cameraFocusDistance',
          easing: 'linear',
          keyframes: [
            { time: 0, value: 4 },
            { time: 2, value: 12 },
          ],
        },
        {
          id: 'rack-aperture',
          targetId: '__camera__',
          property: 'cameraAperture',
          easing: 'linear',
          keyframes: [
            { time: 0, value: 0.01 },
            { time: 2, value: 0.05 },
          ],
        },
      ],
    },
  });

  assert.equal(base.render?.qualityPreset, 'cinema');
  assert.equal(base.render?.supersample, 1.5);
  const mid = evaluateSceneAt(base, 1);
  assert.equal(mid.camera.focusDistance, 8);
  assert.ok(Math.abs((mid.camera.aperture ?? 0) - 0.03) < 1e-6);

  // Patching updateRender deep-merges nested post-FX settings
  const patched = applyScenePatch(base, {
    updateRender: {
      supersample: 2,
      bloom: { strength: 0.65 },
    },
  });
  assert.equal(patched.appliedScene.render?.supersample, 2);
  assert.equal(patched.appliedScene.render?.bloom?.enabled, true);
  assert.equal(patched.appliedScene.render?.bloom?.strength, 0.65);

  // Negative GLB playback speed wraps cleanly modulo clip.duration (loop) and reverses cleanly (non-loop)
  assert.equal(evaluateGlbClipTime(0, 2, -1, 0, true), 0);
  assert.equal(evaluateGlbClipTime(0.25, 2, -1, 0, true), 1.75);
  assert.equal(evaluateGlbClipTime(1.5, 2, -1, 0, true), 0.5);
  assert.equal(evaluateGlbClipTime(2.25, 2, -1, 0, true), 1.75);
  assert.equal(evaluateGlbClipTime(0.5, 2, -1, 0, false), 1.5);
  assert.equal(evaluateGlbClipTime(3.0, 2, -1, 0, false), 0);
});

test('normalizeSceneWithDiagnostics surfaces loud truncation warnings for objects, lights, tracks, and interactions', () => {
  const manyObjects = Array.from({ length: 305 }, (_, i) => ({ id: `o-${i}`, type: 'box', position: [0, 0, 0] }));
  const manyLights = Array.from({ length: 35 }, (_, i) => ({ id: `l-${i}`, type: 'point', intensity: 1 }));
  const manyTracks = Array.from({ length: 204 }, (_, i) => ({
    id: `t-${i}`,
    targetId: 'o-0',
    property: 'position',
    keyframes: [{ time: 0, value: [0, 0, 0] }],
  }));
  const manyInteractions = Array.from({ length: 67 }, (_, i) => ({
    id: `it-${i}`,
    label: `Act ${i}`,
    triggerId: 'o-0',
    actions: [{ targetId: 'o-0', rotationDelta: [0, 0.5, 0] }],
  }));

  const res = normalizeSceneWithDiagnostics({
    objects: manyObjects,
    lights: manyLights,
    timeline: { duration: 4, tracks: manyTracks },
    interactions: manyInteractions,
  });

  assert.equal(res.doc.objects.length, 300);
  assert.equal(res.doc.lights.length, 32);
  assert.equal(res.doc.timeline.tracks.length, 200);
  assert.equal(res.doc.interactions.length, 64);
  assert.equal(res.diagnostics.truncatedObjects, 5);
  assert.equal(res.diagnostics.truncatedLights, 3);
  assert.equal(res.diagnostics.truncatedTracks, 4);
  assert.equal(res.diagnostics.truncatedInteractions, 3);
  assert.equal(res.warnings.length, 4);
  assert.match(res.warnings[0]!, /32 lights|300 objects/);
});

test('buildWorldInspectionReport computes hierarchy AABBs, contact gaps, 16:9 & 9:16 safe-zone framing, and depthWrite hazards', () => {
  const scene = normalizeScene({
    camera: { position: [0, 1.5, 8], target: [0, 1, 0], fov: 45 },
    environment: { floor: { enabled: true, y: 0, color: '#111827', roughness: 0.7 }, hdrPath: 'scenes/env.hdr' },
    objects: [
      { id: 'rig', type: 'group', position: [0, 0, 0] },
      { id: 'grounded-box', type: 'box', parentId: 'rig', geometry: { width: 1, height: 2, depth: 1 }, position: [0, 1, 0] },
      { id: 'floating-orb', type: 'sphere', geometry: { radius: 0.4 }, position: [0, 3.0, 0] },
      { id: 'edge-prop', type: 'box', geometry: { width: 1, height: 1, depth: 1 }, position: [4.2, 1, 0] },
      { id: 'glass-hazard', type: 'plane', position: [0, 1, 2], material: { color: '#ffffff', opacity: 0.35, depthWrite: true, map: 'scenes/glass.png' } },
    ],
    instanceGroups: [
      {
        id: 'glass-leaves',
        prototypes: [
          { id: 'bad-leaf', type: 'box', material: { color: '#38bdf8', opacity: 0.5, depthWrite: true } },
          { id: 'safe-leaf', type: 'box', material: { color: '#38bdf8', opacity: 0.5 } },
        ],
        instances: [{ position: [0, 1, 0], prototypeIndex: 0 }, { position: [1, 1, 0], prototypeIndex: 1 }],
      },
    ],
  });

  const assets = collectReferencedWorkspaceAssets(scene);
  assert.ok(assets.some((a) => a.kind === 'hdr' && a.path === 'scenes/env.hdr'));
  assert.ok(assets.some((a) => a.kind === 'texture' && a.path === 'scenes/glass.png'));

  const hazards = scanTransparentDepthWriteHazards(scene);
  assert.equal(hazards.length, 2);
  assert.deepEqual(
    hazards.map((h) => h.id),
    ['glass-hazard', 'glass-leaves::bad-leaf'],
  );

  const report = buildWorldInspectionReport(scene, {
    times: [0],
    contactPairs: [
      { source: 'grounded-box', target: '__floor__' },
      { source: 'floating-orb', target: 'grounded-box' },
      { source: 'rig', target: '__floor__' },
    ],
    safeZoneNodes: ['grounded-box', 'edge-prop'],
  });

  const frame = report.frames[0]!;
  assert.equal(frame.objects['grounded-box']!.aabb.lowestY, 0);
  assert.equal(frame.objects.rig!.aabb.lowestY, 0);

  const cGround = frame.contacts.find((c) => c.source === 'grounded-box')!;
  assert.equal(cGround.status, 'contact');
  assert.equal(cGround.verticalGap, 0);

  const cFloat = frame.contacts.find((c) => c.source === 'floating-orb')!;
  assert.equal(cFloat.status, 'floating');
  assert.ok((cFloat.verticalGap ?? 0) > 0.55);

  const szCenter = frame.safeZone.nodes.find((n) => n.id === 'grounded-box')!;
  assert.equal(szCenter.inFrame16x9, true);
  assert.equal(szCenter.inSafeZone9x16, true);

  const szEdge = frame.safeZone.nodes.find((n) => n.id === 'edge-prop')!;
  assert.equal(szEdge.inSafeZone9x16, false, 'Far-right prop at x=4.2 must be flagged outside central 9:16 column');
  assert.ok(frame.safeZone.clippedIn9x16.includes('edge-prop'));

  const modified = applyScenePatch(scene, {
    upsertObjects: [{ id: 'floating-orb', position: [0, 2.4, 0] }],
    updateCamera: { fov: 50 },
  }).appliedScene;
  const diff = diffSceneDocuments(modified, scene);
  assert.deepEqual(diff.changedObjectIds, ['floating-orb']);
  assert.equal(diff.cameraChanged, true);
});

test('normalizeSceneWithDiagnostics preserves photoPlate, collects imageSrc assets, and warns on unknown object types', () => {
  const sampleDataUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const res = normalizeSceneWithDiagnostics({
    objects: [
      {
        id: 'screen-plate',
        type: 'photoPlate',
        position: [0, 1.5, 0],
        geometry: { width: 4, height: 2.25, imageSrc: sampleDataUri, unlit: true },
        material: { opacity: 0.95 },
      },
      {
        id: 'backdrop-plate',
        type: 'photoPlate',
        position: [0, 2, -4],
        geometry: { width: 8, height: 4.5, imageSrc: 'scenes/backdrop.png', unlit: false },
      },
      {
        id: 'bad-plate',
        type: 'photoPlate',
        position: [0, 1, -2],
        geometry: { width: 2, height: 1, imageSrc: 'https://example.com/remote.png' },
      },
      {
        id: 'unknown-node',
        type: 'hologramWidget',
        position: [1, 0, 0],
      },
    ],
  });

  const screen = res.doc.objects.find((o) => o.id === 'screen-plate')!;
  assert.equal(screen.type, 'photoPlate');
  assert.equal(screen.geometry?.imageSrc, sampleDataUri);
  assert.equal(screen.geometry?.unlit, true);
  assert.equal(screen.material?.color, '#ffffff');

  const backdrop = res.doc.objects.find((o) => o.id === 'backdrop-plate')!;
  assert.equal(backdrop.type, 'photoPlate');
  assert.equal(backdrop.geometry?.imageSrc, 'scenes/backdrop.png');
  assert.equal(backdrop.geometry?.unlit, false);

  const badPlate = res.doc.objects.find((o) => o.id === 'bad-plate')!;
  assert.equal(badPlate.geometry?.imageSrc, undefined);

  const unknown = res.doc.objects.find((o) => o.id === 'unknown-node')!;
  assert.equal(unknown.type, 'box');

  assert.ok(res.warnings.some((w) => w.includes('unknown-node') && w.includes('hologramWidget')));
  assert.ok(res.warnings.some((w) => w.includes('bad-plate') && w.includes('imageSrc')));

  const assets = collectReferencedWorkspaceAssets(res.doc);
  assert.ok(assets.some((a) => a.kind === 'texture' && a.path === 'scenes/backdrop.png' && a.usedBy === 'backdrop-plate.geometry.imageSrc'));
  assert.ok(!assets.some((a) => a.path.startsWith('data:')));
});

test('MorphTargets, Bone tracks, and reusable Pose/Expression presets evaluate & patch cleanly', () => {
  const base = normalizeScene({
    title: 'Character Stage',
    presets: {
      smile: {
        label: 'Warm Smile',
        kind: 'expression',
        targets: {
          'actor::Head': { rotation: [0, 0.2, 0], morphs: { 'HeadMesh#smile': 0.9 } },
        },
      },
      surprised: {
        label: 'Surprised',
        kind: 'expression',
        targets: {
          'actor::Head': { rotation: [-0.1, 0, 0], morphs: { 'HeadMesh#smile': 0, 'HeadMesh#jawOpen': 0.8 } },
        },
      },
    },
    objects: [
      {
        id: 'actor',
        type: 'glb',
        geometry: { assetPath: './actor.glb' },
        position: [0, 0, 0],
        morphOverrides: { 'HeadMesh#blink': 0.1 },
        glbMeta: {
          animations: [{ name: 'Idle', duration: 2 }, { name: 'Wave', duration: 1.5 }],
          subNodes: [
            { name: 'Head', parentName: 'Spine', isMesh: false, isBone: true },
            { name: 'HeadMesh', parentName: null, isMesh: true },
          ],
          morphTargets: [{ meshName: 'HeadMesh', names: ['smile', 'blink', 'jawOpen'] }],
        },
      },
    ],
    timeline: {
      duration: 4,
      fps: 24,
      loop: false,
      tracks: [
        {
          id: 'expr-preset',
          targetId: 'actor',
          property: 'preset',
          easing: 'linear',
          keyframes: [
            { time: 0, value: 'smile' },
            { time: 2, value: 'surprised' },
          ],
        },
        {
          id: 'bone-arm',
          targetId: 'actor::UpperArm_R',
          property: 'rotation',
          easing: 'linear',
          keyframes: [
            { time: 0, value: [0, 0, 0] },
            { time: 2, value: [0, 0, 1.2] },
          ],
        },
        {
          id: 'brow-morph',
          targetId: 'actor::HeadMesh#blink',
          property: 'morphWeight',
          easing: 'linear',
          keyframes: [
            { time: 0, value: 0 },
            { time: 2, value: 1 },
          ],
        },
      ],
    },
  });

  assert.equal(base.objects[0]!.glbMeta?.subNodes[0]?.isBone, true);
  assert.deepEqual(base.objects[0]!.glbMeta?.morphTargets?.[0]?.names, ['smile', 'blink', 'jawOpen']);

  const t0 = evaluateSceneAt(base, 0);
  assert.ok(Math.abs((t0.morphWeights['actor::HeadMesh#smile'] ?? 0) - 0.9) < 1e-5);
  assert.ok(Math.abs((t0.morphWeights['actor::HeadMesh#blink'] ?? 0) - 0) < 1e-5);

  // At t=1 (midpoint between smile and surprised): blended preset + Bone track + MorphWeight track
  const t1 = evaluateSceneAt(base, 1);
  assert.ok(Math.abs((t1.morphWeights['actor::HeadMesh#smile'] ?? 0) - 0.45) < 1e-4);
  assert.ok(Math.abs((t1.morphWeights['actor::HeadMesh#jawOpen'] ?? 0) - 0.4) < 1e-4);
  assert.ok(Math.abs((t1.morphWeights['actor::HeadMesh#blink'] ?? 0) - 0.5) < 1e-5);
  assert.ok(Math.abs(t1.subNodes['actor::UpperArm_R']!.rotation[2] - 0.6) < 1e-5);
});

test('multi-clip clipTracks crossfade envelopes evaluate deterministically in arbitrary order', () => {
  const clipTracks = [
    { id: 'c-idle', objectId: 'hero', clip: 'Idle', startTime: 0, duration: 3, fadeIn: 0, fadeOut: 1, weight: 1, speed: 1, loop: true },
    { id: 'c-wave', objectId: 'hero', clip: 'Wave', startTime: 2, duration: 2, fadeIn: 1, fadeOut: 0.5, weight: 0.8, speed: 1, loop: true },
  ];
  const durations = { Idle: 2, Wave: 1.5 };

  // At t=2.5 (middle of crossfade): Idle fading out (0.5), Wave fading in (0.5 * 0.8 = 0.4)
  const mid1 = evaluateClipTracksAt(clipTracks, 'hero', 2.5, durations);
  const start = evaluateClipTracksAt(clipTracks, 'hero', 0.5, durations);
  const mid2 = evaluateClipTracksAt(clipTracks, 'hero', 2.5, durations);

  assert.deepEqual(mid1, mid2, 'Multi-clip evaluation must be 100% order-independent');
  assert.equal(start.length, 1);
  assert.equal(start[0]!.clip, 'Idle');
  assert.equal(start[0]!.weight, 1);

  assert.equal(mid1.length, 2);
  assert.ok(Math.abs(mid1[0]!.weight - 0.5) < 1e-6);
  assert.ok(Math.abs(mid1[1]!.weight - 0.4) < 1e-6);
  assert.ok(Math.abs(mid1[0]!.clipTime - 0.5) < 1e-6);
  assert.ok(Math.abs(mid1[1]!.clipTime - 0.5) < 1e-6);
});

test('multi-camera switching, Catmull-Rom camera splines, cameraRoll, per-keyframe step/bezier easing, and track mute', () => {
  // Cubic bezier endpoints & monotone check
  assert.equal(solveCubicBezier(0, 0.25, 0.1, 0.25, 1), 0);
  assert.equal(solveCubicBezier(1, 0.25, 0.1, 0.25, 1), 1);
  const easeMid = applyEasing(0.5, 'bezier', [0.25, 0.1, 0.25, 1]);
  assert.ok(easeMid > 0.7 && easeMid < 0.9, `Standard ease bezier at u=0.5 should be ~0.8, got ${easeMid}`);
  assert.equal(applyEasing(0.99, 'step'), 0);
  assert.equal(applyEasing(1.0, 'step'), 1);

  // Multi-camera hard cut (`step`) + smooth transition + cameraRoll
  const camDoc = normalizeScene({
    camera: { position: [0, 2, 8], target: [0, 1, 0], fov: 45 },
    cameras: {
      closeup: { position: [0, 1.6, 2.5], target: [0, 1.5, 0], fov: 32 },
      wide: { position: [8, 5, 10], target: [0, 0.5, 0], fov: 55 },
    },
    timeline: {
      duration: 6,
      fps: 24,
      loop: false,
      tracks: [
        {
          id: 'cam-cut',
          targetId: '__camera__',
          property: 'activeCamera',
          easing: 'step',
          keyframes: [
            { time: 0, value: '__main__', easing: 'step' },
            { time: 2, value: 'closeup', easing: 'linear' },
            { time: 4, value: 'wide' },
          ],
        },
        {
          id: 'cam-roll',
          targetId: '__camera__',
          property: 'cameraRoll',
          easing: 'linear',
          keyframes: [
            { time: 0, value: 0 },
            { time: 2, value: 0.4 },
          ],
        },
      ],
    },
  });

  // t=1.5 is before hard cut at 2.0 -> still exactly __main__
  const beforeCut = evaluateSceneAt(camDoc, 1.5);
  assert.equal(beforeCut.camera.activeCameraId, '__main__');
  assert.deepEqual(beforeCut.camera.position, [0, 2, 8]);
  assert.ok(Math.abs((beforeCut.camera.roll ?? 0) - 0.3) < 1e-5);

  // t=2.0 snaps immediately to closeup
  const atCut = evaluateSceneAt(camDoc, 2.0);
  assert.equal(atCut.camera.activeCameraId, 'closeup');
  assert.deepEqual(atCut.camera.position, [0, 1.6, 2.5]);
  assert.equal(atCut.camera.fov, 32);

  // t=3.0 smoothly blends halfway from closeup -> wide (per-keyframe easing='linear' on t=2 keyframe!)
  const midBlend = evaluateSceneAt(camDoc, 3.0);
  assert.deepEqual(midBlend.camera.position, [4, 3.3, 6.25]);
  assert.equal(midBlend.camera.fov, 43.5);

  // Catmull-Rom curved dolly differs from straight linear midpoint on bent 3-point curve
  const splineDoc = normalizeScene({
    timeline: {
      duration: 4,
      fps: 24,
      loop: false,
      cameraPathMode: 'catmullRom',
      tracks: [
        {
          id: 'cam-spline',
          targetId: '__camera__',
          property: 'cameraPosition',
          easing: 'linear',
          keyframes: [
            { time: 0, value: [0, 0, 0] },
            { time: 1, value: [0, 0, 4] },
            { time: 2, value: [4, 0, 4] },
            { time: 3, value: [4, 0, 0] },
          ],
        },
      ],
    },
  });
  const splineMid = evaluateSceneAt(splineDoc, 1.5).camera.position;
  assert.ok(splineMid[2] > 4.2, `Catmull-Rom spline should bow smoothly outward (z > 4.2), got z=${splineMid[2]}`);

  // Track mute suppresses evaluation cleanly
  const mutedDoc = normalizeScene({
    ...splineDoc,
    timeline: {
      ...splineDoc.timeline,
      tracks: splineDoc.timeline.tracks.map((tr) => ({ ...tr, muted: true })),
    },
  });
  assert.deepEqual(evaluateSceneAt(mutedDoc, 1.5).camera.position, mutedDoc.camera.position);
});

test('relative-to-scene .pi3d path resolution stays strictly inside workspace and survives directory moves', () => {
  const shotPath = 'episodes/ep01/scenes/shot01.pi3d';
  assert.deepEqual(resolveSceneAssetCandidates('../characters/hero.glb', shotPath), ['episodes/ep01/characters/hero.glb']);
  assert.deepEqual(resolveSceneAssetCandidates('./textures/skin.png', shotPath), ['episodes/ep01/scenes/textures/skin.png']);
  assert.deepEqual(resolveSceneAssetCandidates('prop.glb', shotPath), ['episodes/ep01/scenes/prop.glb', 'prop.glb']);
  // Strict workspace root boundary enforcement
  assert.deepEqual(resolveSceneAssetCandidates('../../../../etc/passwd.png', shotPath), []);
  assert.deepEqual(resolveSceneAssetCandidates('../escape.png', null), []);

  // Moving scene folder anywhere in workspace automatically resolves relative links with zero rewrites!
  const movedPath = 'archive/season2/ep01/scenes/shot01.pi3d';
  assert.deepEqual(resolveSceneAssetCandidates('../characters/hero.glb', movedPath), ['archive/season2/ep01/characters/hero.glb']);

  // normalizeScene with basePath accepts valid in-workspace ../ texture, hdr, and audioRef while rejecting escapes
  const nestedDoc = normalizeScene(
    {
      environment: { hdrPath: '../lighting/studio.hdr' },
      objects: [
        {
          id: 'wall',
          type: 'plane',
          material: {
            map: './textures/paint.png',
            normalMap: '../shared/normal.png',
            aoMap: '../../../../escape.png',
          },
        },
      ],
      timeline: {
        audioRef: { path: '../audio/narration.mp3', offsetSec: 0.5, volume: 0.8 },
      },
    },
    { basePath: shotPath },
  );
  assert.equal(nestedDoc.environment.hdrPath, '../lighting/studio.hdr');
  assert.equal(nestedDoc.objects[0]!.material?.map, './textures/paint.png');
  assert.equal(nestedDoc.objects[0]!.material?.normalMap, '../shared/normal.png');
  assert.equal(nestedDoc.objects[0]!.material?.aoMap, undefined);
  assert.equal(nestedDoc.timeline.audioRef?.path, '../audio/narration.mp3');

  const refs = collectReferencedWorkspaceAssets(nestedDoc);
  assert.ok(refs.some((r) => r.kind === 'audio' && r.path === '../audio/narration.mp3'));
  assert.equal(classifyWorkspaceAssetCategory('episodes/ep01/characters/hero.glb'), 'characters');
  assert.equal(classifyWorkspaceAssetCategory('episodes/ep01/audio/vo.mp3'), 'audio');
  assert.equal(classifyWorkspaceAssetCategory('scenes/shot01.pi3d'), 'scenes');
});

test('bundled Light in the Palm and EV Showroom presets load cleanly with offline GLB assets', async () => {
  const { loadBundledPresetScene, readBundledGlbAsset } = await import('../src/runtime/presets.ts');
  const palm = await loadBundledPresetScene('palm-light');
  assert.equal(palm.schema, 'pi3d/v1');
  assert.ok(palm.objects.length >= 100);
  assert.ok(palm.timeline.tracks.length >= 50);
  const glbObjs = palm.objects.filter((o) => o.type === 'glb');
  assert.equal(glbObjs.length, 4);
  for (const obj of glbObjs) {
    const assetPath = obj.geometry?.assetPath;
    assert.ok(assetPath?.startsWith('builtin:palm-light/'));
    const bin = await readBundledGlbAsset(assetPath!);
    assert.ok(bin.bytes > 10_000, `Expected binary GLB payload for ${assetPath}`);
  }

  const ev = await loadBundledPresetScene('ev-showroom');
  assert.equal(ev.schema, 'pi3d/v1');
  assert.ok(ev.objects.length >= 6);
  const evGlbs = ev.objects.filter((o) => o.type === 'glb');
  assert.equal(evGlbs.length, 1);
  assert.equal(evGlbs[0]?.geometry?.assetPath, 'builtin:ev-showroom/supercar.glb');
  const evBin = await readBundledGlbAsset(evGlbs[0]!.geometry!.assetPath!);
  assert.ok(evBin.bytes > 500_000, `Expected binary GLB payload for supercar.glb, got ${evBin.bytes}`);
  assert.ok(ev.interactions.length >= 3);
});
