import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as THREE from 'three';
import { buildWorldInspectionReport } from '../src/contract/inspect.ts';
import { evaluateSceneAt } from '../src/contract/timeline.ts';
import { normalizeSceneWithDiagnostics } from '../src/contract/types.ts';
import {
  displayLocalToScreenPixel,
  displayLocalToWorld,
  evaluateDisplaySurfaceStateAt,
  screenPixelToDisplayLocal,
  worldToScreenPixel,
} from '../src/frame/display-surface.ts';
import { readJailedWorkspaceAsset } from '../src/runtime/headless-render-bridge.ts';

test('displaySurface, macWindow, macFolder, mascot, and legacy cubit alias normalize cleanly without warnings', () => {
  const res = normalizeSceneWithDiagnostics({
    title: 'Narrative Primitives',
    objects: [
      {
        id: 'screen-1',
        type: 'displaySurface',
        geometry: { width: 3.2, height: 1.8, depth: 0.08 },
        displaySurface: {
          resolution: [1280, 720],
          timeOfDay: 21.5,
          menuTitle: 'Studio',
          windows: [
            {
              id: 'w1',
              kind: 'terminal',
              title: 'Shell',
              x: 100,
              y: 80,
              width: 520,
              height: 300,
              lines: ['npm test', 'All checks passed!'],
              typingCharsPerSec: 20,
            },
          ],
        },
        position: [0, 1.5, 0],
      },
      { id: 'win-1', type: 'macWindow', geometry: { windowKind: 'mail', title: 'Inbox', progress: 0.6 }, position: [2, 1.2, 0] },
      { id: 'folder-1', type: 'macFolder', geometry: { label: 'Assets', openAmount: 0.4, badgeCount: 3 }, position: [-2, 0.7, 0] },
      { id: 'actor-legacy', type: 'cubit', geometry: { expression: 'happy' }, displaySpace: { screenId: 'screen-1', mode: 'inside', pixelPos: [640, 420] }, position: [0, 0, 0] },
    ],
  });

  assert.equal(res.warnings.length, 0, `Expected 0 warnings, got: ${res.warnings.join('; ')}`);
  assert.equal(res.doc.objects[0]!.type, 'displaySurface');
  assert.equal(res.doc.objects[1]!.type, 'macWindow');
  assert.equal(res.doc.objects[2]!.type, 'macFolder');
  assert.equal(res.doc.objects[3]!.type, 'mascot');
  assert.equal(res.doc.objects[3]!.displaySpace?.screenId, 'screen-1');
  assert.equal(res.doc.objects[3]!.displaySpace?.mode, 'inside');
});

test('displaySurface coordinate conversion helpers round-trip cleanly across rotated/translated screens', () => {
  const res: [number, number] = [1280, 720];
  const worldSize: [number, number] = [3.2, 1.8];

  const local = screenPixelToDisplayLocal(320, 180, res, worldSize, -0.15);
  assert.ok(Math.abs(local[0] - -0.8) < 1e-6);
  assert.ok(Math.abs(local[1] - 0.45) < 1e-6);
  assert.ok(Math.abs(local[2] - -0.15) < 1e-6);

  const [px, py] = displayLocalToScreenPixel(local, res, worldSize);
  assert.ok(Math.abs(px - 320) < 1e-6);
  assert.ok(Math.abs(py - 180) < 1e-6);

  const screenMat = new THREE.Matrix4().compose(
    new THREE.Vector3(1.5, 2.0, -1.0),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(0.1, -0.4, 0.05)),
    new THREE.Vector3(1, 1, 1),
  );
  const worldPt = displayLocalToWorld(local, screenMat);
  const back = worldToScreenPixel(worldPt, screenMat, res, worldSize);
  assert.ok(Math.abs(back.px - 320) < 1e-4);
  assert.ok(Math.abs(back.py - 180) < 1e-4);
  assert.ok(Math.abs(back.zDepth - -0.15) < 1e-4);
  assert.equal(back.insideBounds, true);
});

test('evaluateDisplaySurfaceStateAt deterministically evaluates clock, typewriter, cursor ripple, dock bounce, and notifications', () => {
  const spec = {
    resolution: [1280, 720] as [number, number],
    timeOfDay: 22.0,
    startClockMinutes: 600,
    clockSpeed: 2,
    dockItems: [{ id: 'app1', label: 'Mail', active: true, bounceAt: 1.0 }],
    windows: [
      {
        id: 'w1',
        kind: 'notes' as const,
        title: 'Notes',
        x: 100,
        y: 100,
        width: 400,
        height: 240,
        openTime: 0.5,
        lines: ['First line', 'Second line'],
        typingCharsPerSec: 10,
        typingStartTime: 0.5,
        selectedLine: 1,
        deletedLines: [0],
        moveWaypoints: [
          { time: 1, x: 100, y: 100 },
          { time: 3, x: 300, y: 160 },
        ],
      },
    ],
    cursor: {
      x: 100,
      y: 100,
      visible: true,
      waypoints: [
        { time: 0, x: 100, y: 100 },
        { time: 1, x: 500, y: 300, click: true },
      ],
    },
    notifications: [{ id: 'n1', title: 'Saved', body: 'All changes synced', time: 1.0, duration: 2.0 }],
  };

  const s0 = evaluateDisplaySurfaceStateAt(spec, 0.0);
  assert.equal(s0.clockText, '10:00');
  assert.equal(s0.nightFactor, 1);
  assert.equal(s0.windows.length, 0); // not open yet
  assert.equal(s0.notifications.length, 0);

  const s11 = evaluateDisplaySurfaceStateAt(spec, 1.1);
  assert.equal(s11.clockText, '10:02');
  assert.equal(s11.windows.length, 1);
  assert.equal(s11.windows[0]!.totalCharsRevealed, 6); // 0.6s * 10 chars/s
  assert.equal(s11.cursor.clicking, true);
  assert.ok(s11.cursor.clickRipple > 0);
  assert.ok(s11.dockItems[0]!.bouncePx > 0);
  assert.equal(s11.notifications.length, 1);

  const s2 = evaluateDisplaySurfaceStateAt(spec, 2.0);
  assert.ok(s2.windows[0]!.x > 190 && s2.windows[0]!.x < 210);

  // Track-driven crossProgress, displayTimeOfDay, typingProgress in evaluateSceneAt
  const { doc } = normalizeSceneWithDiagnostics({
    objects: [
      { id: 'scr', type: 'displaySurface', displaySurface: spec, position: [0, 1.5, 0] },
      { id: 'm1', type: 'mascot', displaySpace: { screenId: 'scr', mode: 'crossing', crossProgress: 0 }, position: [0, 0, 0] },
    ],
    timeline: {
      duration: 4,
      fps: 30,
      loop: false,
      tracks: [
        { id: 't-cross', targetId: 'm1', property: 'crossProgress', easing: 'linear', keyframes: [{ time: 0, value: 0 }, { time: 2, value: 1 }] },
        { id: 't-tod', targetId: 'scr', property: 'displayTimeOfDay', easing: 'linear', keyframes: [{ time: 0, value: 8 }, { time: 2, value: 20 }] },
        { id: 't-type', targetId: 'scr::w1', property: 'typingProgress', easing: 'linear', keyframes: [{ time: 0, value: 0 }, { time: 2, value: 1 }] },
      ],
    },
  });
  const ev = evaluateSceneAt(doc, 1.0);
  assert.ok(Math.abs(ev.crossProgress.m1! - 0.5) < 1e-4);
  assert.ok(Math.abs(ev.displayTimeOfDay.scr! - 14) < 1e-4);
  assert.ok(Math.abs(ev.typingProgress['scr::w1']! - 0.5) < 1e-4);
});

test('enhanced scene3d_inspect_world detects screen visibility, over-zoom, subtitle overlap, escaped/occluded in-screen actors, hand miss, and foot slip', () => {
  const { doc } = normalizeSceneWithDiagnostics({
    title: 'Spatial QA',
    camera: { position: [0, 1.0, 2.1], target: [0, 1.0, 0], fov: 45 }, // very close -> over-zoomed & clipped
    environment: { preset: 'studio', floor: { enabled: true, y: 0 } },
    cameraRules: {
      keepScreenVisible: ['screen-main'],
      stayInsideScreen: [
        { actorId: 'escaped-actor', screenId: 'screen-main' },
        { actorId: 'occluded-actor', screenId: 'screen-main' },
      ],
      minScreenMargin: 0.05,
      minSubtitleMargin: 0.14,
      maxScreenWidthFraction: 0.88,
    },
    objects: [
      {
        id: 'screen-main',
        type: 'displaySurface',
        geometry: { width: 3.4, height: 1.9, depth: 0.08 },
        position: [0, 0.95, 0],
        displaySurface: {
          resolution: [1280, 720],
          windows: [
            { id: 'fg-win', kind: 'chat', title: 'Foreground', x: 500, y: 300, width: 300, height: 220, zIndex: 25, open: true },
          ],
        },
      },
      {
        id: 'escaped-actor',
        type: 'mascot',
        position: [0, 0, 0],
        displaySpace: { screenId: 'screen-main', mode: 'inside', pixelPos: [1400, 360], layerZ: 10 },
      },
      {
        id: 'occluded-actor',
        type: 'mascot',
        position: [0, 0, 0],
        displaySpace: { screenId: 'screen-main', mode: 'inside', pixelPos: [620, 400], layerZ: 10 },
      },
      { id: 'left-hand', type: 'sphere', geometry: { radius: 0.1 }, position: [0, 1.5, 0] },
      { id: 'btn-target', type: 'box', geometry: { width: 0.2, height: 0.2, depth: 0.2 }, position: [0.8, 1.5, 0] },
      { id: 'left-foot', type: 'box', geometry: { width: 0.2, height: 0.2, depth: 0.2 }, position: [0, 0.1, 0] },
    ],
    timeline: {
      duration: 2,
      fps: 30,
      loop: false,
      tracks: [
        // Foot stays planted at y=0.1 (bottom=0) while sliding along X -> must trigger foot_slipping!
        {
          id: 'slip-track',
          targetId: 'left-foot',
          property: 'position',
          easing: 'linear',
          keyframes: [
            { time: 0, value: [0, 0.1, 0] },
            { time: 1, value: [0.4, 0.1, 0] },
          ],
        },
      ],
    },
  });

  const report = buildWorldInspectionReport(doc, {
    times: [0, 1],
    contactPairs: [
      { source: 'left-hand', target: 'btn-target' },
      { source: 'left-foot', target: '__floor__' },
    ],
  });

  const codes = new Set(report.issues.map((i) => i.code));
  assert.ok(codes.has('screen_not_fully_visible'), `Expected screen_not_fully_visible, got ${[...codes]}`);
  assert.ok(codes.has('camera_over_zoomed'), `Expected camera_over_zoomed, got ${[...codes]}`);
  assert.ok(codes.has('subtitle_zone_intrusion'), `Expected subtitle_zone_intrusion, got ${[...codes]}`);
  assert.ok(codes.has('actor_escaped_screen'), `Expected actor_escaped_screen, got ${[...codes]}`);
  assert.ok(codes.has('actor_occluded_by_window'), `Expected actor_occluded_by_window, got ${[...codes]}`);
  assert.ok(codes.has('hand_target_miss'), `Expected hand_target_miss, got ${[...codes]}`);
  assert.ok(codes.has('foot_slipping'), `Expected foot_slipping, got ${[...codes]}`);
});

test('readJailedWorkspaceAsset enforces strict path jail and rejects traversal and escaping symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi3d-jail-'));
  const outside = await mkdtemp(join(tmpdir(), 'pi3d-outside-'));
  try {
    await mkdir(join(root, 'scenes'), { recursive: true });
    await writeFile(join(root, 'scenes', 'tex.png'), Buffer.from('PNG_OK'));
    await writeFile(join(outside, 'secret.png'), Buffer.from('SECRET'));
    await symlink(join(outside, 'secret.png'), join(root, 'scenes', 'escape.png'));

    const ok = await readJailedWorkspaceAsset(root, 'scenes/tex.png');
    assert.equal(ok?.toString('utf8'), 'PNG_OK');

    assert.equal(await readJailedWorkspaceAsset(root, '../secret.png'), null);
    assert.equal(await readJailedWorkspaceAsset(root, '/etc/passwd'), null);
    assert.equal(await readJailedWorkspaceAsset(root, 'scenes/escape.png'), null);
    assert.equal(await readJailedWorkspaceAsset(root, 'scenes/script.sh'), null);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
