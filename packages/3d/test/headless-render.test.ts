import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import type { HostedBroker } from '@chengzhiyi/pi-web-protocol';
import { createRuntime } from '../src/runtime/index.ts';

const __testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__testDir, '..');
if (!existsSync(resolve(pkgRoot, 'dist/stage-engine.js'))) {
  execFileSync(process.execPath, [resolve(pkgRoot, 'scripts/build.mjs')], { cwd: pkgRoot, stdio: 'inherit' });
}

function createFakeBroker() {
  let state: { revision: number; schema: number; value: unknown } | null = null;
  const files = new Map<string, { text?: string; base64?: string; hash: string }>();

  const broker: HostedBroker = {
    async call(method: string, rawInput: unknown): Promise<any> {
      const input = (rawInput ?? {}) as Record<string, any>;
      if (method === 'state.read') return state ? structuredClone(state) : null;
      if (method === 'state.compareAndSwap') {
        state = {
          revision: input.expectedRevision + 1,
          schema: input.schema,
          value: structuredClone(input.value),
        };
        return structuredClone(state);
      }
      if (method === 'workspace.read') {
        const entry = files.get(input.path);
        if (!entry) return null;
        return entry.base64 !== undefined
          ? { base64: entry.base64, bytes: Buffer.from(entry.base64, 'base64').length, hash: entry.hash }
          : { text: entry.text, hash: entry.hash };
      }
      if (method === 'workspace.commit') {
        const buf = input.base64 !== undefined ? Buffer.from(input.base64, 'base64') : Buffer.from(input.text, 'utf8');
        const hash = createHash('sha256').update(buf).digest('hex');
        files.set(
          input.path,
          input.base64 !== undefined ? { base64: input.base64, hash } : { text: input.text, hash },
        );
        return { hash };
      }
      throw new Error(`Unexpected broker call: ${method}`);
    },
  };
  return { broker, files };
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function assertValidPng(base64: string, minWidth: number, minHeight: number): { width: number; height: number; bytes: number } {
  const buf = Buffer.from(base64, 'base64');
  assert.ok(buf.length > 500, `Expected non-trivial PNG, got ${buf.length} bytes`);
  assert.deepEqual(buf.subarray(0, 8), PNG_MAGIC, 'Buffer must start with valid PNG magic header');
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  assert.ok(width >= minWidth, `Expected PNG width >= ${minWidth}, got ${width}`);
  assert.ok(height >= minHeight, `Expected PNG height >= ${minHeight}, got ${height}`);
  return { width, height, bytes: buf.length };
}

test('default production headless renderBridge renders displaySurface + mascot scene to real PNG, contact sheet, and visual diff', async () => {
  const { broker, files } = createFakeBroker();
  // Wire createRuntime WITHOUT a mock renderBridge -> exercises the real default Playwright headless bridge!
  const runtime = createRuntime(
    { pluginId: '@chengzhiyi/pi-3d', version: '0.1.0', generation: 1, broker },
    { headlessRenderOptions: { preferSwiftShader: true } },
  );

  const SCOPE = { cwd: process.cwd(), workspaceId: 'ws-headless', sessionId: 'sess-headless' };

  try {
    const created = (await runtime.invoke({
      requestId: 'hr-1',
      generation: 1,
      scope: SCOPE,
      kind: 'tool',
      action: 'create',
      input: {
        title: 'In-Screen Companion Stage',
        scene: {
          background: '#0b1120',
          environment: { preset: 'studio', toneMapping: 'aces', grid: false, floor: { enabled: true, color: '#111827', roughness: 0.7, y: 0 }, fog: null },
          render: {
            qualityPreset: 'studio',
            grade: { vignette: 0.12, subtitleScrim: 0.35, dither: true },
          },
          camera: { position: [0, 1.5, 5.2], target: [0, 1.35, 0], fov: 40 },
          cameraRules: {
            keepScreenVisible: ['main-screen'],
            stayInsideScreen: [{ actorId: 'in-screen-mascot', screenId: 'main-screen' }],
            minScreenMargin: 0.03,
            minSubtitleMargin: 0.1,
            maxScreenWidthFraction: 0.92,
          },
          objects: [
            {
              id: 'main-screen',
              name: 'Workspace Display',
              type: 'displaySurface',
              geometry: { width: 3.2, height: 1.8, depth: 0.08 },
              position: [0, 1.4, 0],
              displaySurface: {
                resolution: [640, 360],
                timeOfDay: 21.0,
                wallpaperStyle: 'dusk',
                showMenuBar: true,
                menuTitle: 'Studio',
                showDock: true,
                cameraMode: 'orthographic',
                windows: [
                  {
                    id: 'editor-win',
                    kind: 'terminal',
                    title: 'Build Output',
                    x: 40,
                    y: 48,
                    width: 280,
                    height: 170,
                    zIndex: 2,
                    lines: ['$ build --verify', 'All tests green.'],
                    typingCharsPerSec: 30,
                  },
                ],
                cursor: {
                  x: 120,
                  y: 120,
                  visible: true,
                  waypoints: [
                    { time: 0, x: 120, y: 120 },
                    { time: 1.5, x: 420, y: 190, click: true },
                  ],
                },
              },
            },
            {
              id: 'in-screen-mascot',
              name: 'Screen Companion',
              type: 'mascot',
              geometry: { mascotStyle: 'rounded', bodyColor: '#38bdf8', accentColor: '#a855f7', expression: 'happy' },
              position: [0, 0, 0],
              displaySpace: { screenId: 'main-screen', mode: 'crossing', crossProgress: 0, pixelPos: [460, 250], layerZ: 10 },
            },
            {
              id: 'side-folder',
              name: 'Project Folder',
              type: 'macFolder',
              geometry: { label: 'Scenes', openAmount: 0.35, badgeCount: 2 },
              position: [-2.1, 0.55, 0.4],
            },
            {
              id: 'float-win',
              name: 'Status Card',
              type: 'macWindow',
              geometry: { windowKind: 'notes', title: 'Live Notes', lines: ['Zero external CDNs'], progress: 0.75, width: 1.4, height: 0.9 },
              position: [2.1, 1.3, 0.3],
            },
          ],
          characters: [{ id: 'companion', objectId: 'in-screen-mascot' }],
          acting: {
            cueSheet: [
              { id: 'wave-1', actorId: 'companion', startTime: 0, duration: 2, emotion: 'happy', gesture: 'wave' },
            ],
          },
          timeline: {
            duration: 3,
            fps: 30,
            loop: false,
            tracks: [
              {
                id: 'cross-track',
                targetId: 'in-screen-mascot',
                property: 'crossProgress',
                easing: 'easeInOut',
                keyframes: [
                  { time: 0, value: 0 },
                  { time: 1.5, value: 0.5 },
                  { time: 3, value: 1 },
                ],
              },
            ],
          },
        },
      },
    })) as { details: { sceneId: string } };

    const sceneId = created.details.sceneId;

    // 1. Render single deterministic frame at t=0 (mascot inside screen)
    const lookSingle = (await runtime.invoke({
      requestId: 'hr-2',
      generation: 1,
      scope: SCOPE,
      kind: 'tool',
      action: 'look',
      input: {
        sceneId,
        times: [0],
        width: 480,
        height: 270,
        showSafeZone: true,
      },
    })) as {
      $hosted: string;
      content: Array<{ type: string; data?: string; mimeType?: string }>;
      details: { renderedFrameCount: number };
    };

    assert.equal(lookSingle.$hosted, 'tool-result');
    assert.equal(lookSingle.details.renderedFrameCount, 1);
    const singleImg = lookSingle.content.find((c) => c.type === 'image');
    assert.ok(singleImg?.data && singleImg.mimeType === 'image/png');
    const info0 = assertValidPng(singleImg.data, 480, 270);
    assert.equal(info0.width, 480);
    assert.equal(info0.height, 270);

    // Save frame t=0 into workspace so we can test before/after visual diff PNG!
    const beforeBuf = Buffer.from(singleImg.data, 'base64');
    files.set('scenes/before.png', {
      base64: singleImg.data,
      hash: createHash('sha256').update(beforeBuf).digest('hex'),
    });

    // 2. Render multi-timestamp contact sheet (`grid: true`) + visual diff against `scenes/before.png`!
    const lookGridDiff = (await runtime.invoke({
      requestId: 'hr-3',
      generation: 1,
      scope: SCOPE,
      kind: 'tool',
      action: 'look',
      input: {
        sceneId,
        times: [0, 1.5, 3],
        width: 320,
        height: 180,
        grid: true,
        compareWithPath: 'scenes/before.png',
      },
    })) as {
      content: Array<{ type: string; data?: string; mimeType?: string }>;
      details: { renderedFrameCount: number; compareImagePath: string | null };
    };

    // Expect contact-sheet PNG + visual-diff PNG + original compare image block
    assert.equal(lookGridDiff.details.renderedFrameCount, 2);
    assert.equal(lookGridDiff.details.compareImagePath, 'scenes/before.png');
    const images = lookGridDiff.content.filter((c) => c.type === 'image');
    assert.equal(images.length, 3);
    const sheetInfo = assertValidPng(images[0]!.data!, 600, 180);
    const diffInfo = assertValidPng(images[1]!.data!, 900, 180);
    assert.ok(sheetInfo.bytes > 2_000, `Expected rich contact sheet PNG, got ${sheetInfo.bytes} bytes`);
    assert.ok(diffInfo.bytes > 2_000, `Expected rich visual diff PNG, got ${diffInfo.bytes} bytes`);
  } finally {
    await runtime.dispose();
  }
});
