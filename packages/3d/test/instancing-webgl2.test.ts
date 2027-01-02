import assert from 'node:assert/strict';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build as esbuild } from 'esbuild';
import { chromium, type Browser } from '@playwright/test';

const __testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__testDir, '..');
const stageEngineBundle = resolve(pkgRoot, 'dist/stage-engine.js');

function collectSourceMtimeMax(dir: string): number {
  if (!existsSync(dir)) return 0;
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, collectSourceMtimeMax(full));
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      newest = Math.max(newest, statSync(full).mtimeMs);
    }
  }
  return newest;
}

async function loadFreshStageEngineBundle(): Promise<Uint8Array> {
  let isFresh = existsSync(stageEngineBundle);
  if (isFresh) {
    const bundleMtime = statSync(stageEngineBundle).mtimeMs;
    const newestSrc = Math.max(
      collectSourceMtimeMax(resolve(pkgRoot, 'src/frame')),
      collectSourceMtimeMax(resolve(pkgRoot, 'src/contract')),
    );
    isFresh = newestSrc <= bundleMtime;
  }
  if (isFresh) {
    return await readFile(stageEngineBundle);
  }
  // Build in-memory when running standalone without clobbering `dist/` concurrently with parallel tests.
  const built = await esbuild({
    entryPoints: [resolve(pkgRoot, 'src/frame/engine-entry.ts')],
    bundle: true,
    write: false,
    conditions: ['production'],
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    minify: true,
  });
  assert.ok(built.outputFiles && built.outputFiles.length > 0, 'esbuild must emit stage-engine bundle');
  return built.outputFiles[0]!.contents;
}

async function launchWebgl2Chromium(): Promise<Browser> {
  const launchArgs = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
  try {
    return await chromium.launch({
      headless: true,
      ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
        ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
        : {}),
      args: launchArgs,
    });
  } catch (err) {
    if (!process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH && /Executable doesn't exist/i.test(String(err))) {
      return await chromium.launch({
        headless: true,
        channel: 'chrome',
        args: launchArgs,
      });
    }
    throw err;
  }
}

async function startHarnessServer() {
  const bundleBytes = await loadFreshStageEngineBundle();
  const harnessHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>pi-3d WebGL2 Instancing QA</title>
  <style>
    html, body { margin: 0; padding: 0; width: 480px; height: 320px; overflow: hidden; background: #000; }
    #stage { width: 480px; height: 320px; }
  </style>
</head>
<body>
  <div id="stage"></div>
  <script type="module">
    import { Stage3DEngine, normalizeScene } from '/dist/stage-engine.js';

    window.__pi3d = {
      Stage3DEngine,
      normalizeScene,
      sampleCanvas(canvas, rect) {
        const w = canvas.width;
        const h = canvas.height;
        const tmp = document.createElement('canvas');
        tmp.width = w;
        tmp.height = h;
        const ctx = tmp.getContext('2d');
        ctx.drawImage(canvas, 0, 0);
        const x0 = rect ? Math.max(0, Math.floor(rect.x * w)) : 0;
        const y0 = rect ? Math.max(0, Math.floor(rect.y * h)) : 0;
        const rw = rect ? Math.max(1, Math.min(w - x0, Math.floor(rect.w * w))) : w;
        const rh = rect ? Math.max(1, Math.min(h - y0, Math.floor(rect.h * h))) : h;
        const data = ctx.getImageData(x0, y0, rw, rh).data;
        let nonBlack = 0;
        let greenOrBlueDominant = 0;
        let redDominant = 0;
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        const total = rw * rh;
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          sumR += r;
          sumG += g;
          sumB += b;
          if (r > 12 || g > 12 || b > 12) nonBlack++;
          if ((g > 70 && g > r + 25) || (b > 70 && b > r + 25)) greenOrBlueDominant++;
          if (r > 70 && r > g + 25 && r > b + 25) redDominant++;
        }
        return {
          width: w,
          height: h,
          total,
          nonBlack,
          greenOrBlueDominant,
          redDominant,
          meanR: sumR / total,
          meanG: sumG / total,
          meanB: sumB / total,
        };
      },
      samplePixel(canvas, normX, normY) {
        const w = canvas.width;
        const h = canvas.height;
        const tmp = document.createElement('canvas');
        tmp.width = w;
        tmp.height = h;
        const ctx = tmp.getContext('2d');
        ctx.drawImage(canvas, 0, 0);
        const px = Math.min(w - 1, Math.max(0, Math.floor(normX * w)));
        const py = Math.min(h - 1, Math.max(0, Math.floor(normY * h)));
        const d = ctx.getImageData(px, py, 1, 1).data;
        return { r: d[0], g: d[1], b: d[2], a: d[3] };
      },
    };
    window.__pi3dReady = true;
  </script>
</body>
</html>`;

  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname === '/harness.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(harnessHtml);
      return;
    }
    if (url.pathname === '/dist/stage-engine.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(bundleBytes);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

test('headless Chromium WebGL2: Stage3DEngine renders THREE.InstancedMesh, updates partition culling on timeline & interactive OrbitControls, and enforces transparent depthWrite', async () => {
  const srv = await startHarnessServer();
  const browser = await launchWebgl2Chromium();

  try {
    const context = await browser.newContext({ viewport: { width: 480, height: 320 } });
    const page = await context.newPage();

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.goto(`${srv.baseUrl}/harness.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean((window as unknown as { __pi3dReady?: boolean }).__pi3dReady));

    // 1. Deterministic timeline camera partition culling + off-origin InstancedMesh rendering
    const timelineResult = await page.evaluate(async () => {
      const { Stage3DEngine, normalizeScene, sampleCanvas } = (window as any).__pi3d;
      const stage = document.getElementById('stage')!;
      stage.innerHTML = '';
      const engine = new Stage3DEngine(stage, { autoStartLoop: false });

      const canvas = stage.querySelector('canvas')!;
      const gl2 = canvas.getContext('webgl2');
      const webgl2Info = {
        isWebGL2: typeof WebGL2RenderingContext !== 'undefined' && gl2 instanceof WebGL2RenderingContext,
        version: gl2 ? String(gl2.getParameter(gl2.VERSION)) : '',
      };

      const doc = normalizeScene({
        background: '#000000',
        environment: {
          preset: 'minimal',
          toneMapping: 'none',
          grid: false,
          floor: { enabled: false, color: '#000000', roughness: 1, y: 0 },
          fog: null,
        },
        camera: { position: [0, 1.8, 6.5], target: [0, 0.5, 0], fov: 45 },
        cameras: {
          'far-cam': { position: [21, 1.8, 6.5], target: [21, 0.5, 0], fov: 45 },
        },
        partitions: [
          { id: 'near-court', bounds: { min: [-3, -1, -3], max: [3, 2, 3] }, maxDistance: 10 },
          { id: 'far-hill', bounds: { min: [18, -1, -3], max: [24, 2, 3] }, maxDistance: 8 },
        ],
        instanceGroups: [
          {
            id: 'near-pillars',
            partitionId: 'near-court',
            prototypes: [
              {
                id: 'emerald-box',
                type: 'box',
                geometry: { width: 0.75, height: 1.4, depth: 0.75 },
                material: { color: '#10b981', emissive: '#10b981', emissiveIntensity: 0.9, roughness: 0.5 },
              },
              {
                id: 'cobalt-cyl',
                type: 'cylinder',
                geometry: { radiusTop: 0.35, radiusBottom: 0.35, height: 1.4 },
                material: { color: '#3b82f6', emissive: '#3b82f6', emissiveIntensity: 0.9, roughness: 0.5 },
              },
            ],
            scatter: {
              mode: 'grid',
              count: 16,
              seed: 7,
              grid: { cols: 4, rows: 4, spacingX: 1.3, spacingZ: 1.3, origin: [-1.95, 0.5, -1.95] },
            },
          },
          {
            id: 'far-pillars',
            partitionId: 'far-hill',
            prototypes: [
              {
                id: 'crimson-box',
                type: 'box',
                geometry: { width: 0.85, height: 1.6, depth: 0.85 },
                material: { color: '#ef4444', emissive: '#ef4444', emissiveIntensity: 0.95, roughness: 0.5 },
              },
            ],
            scatter: {
              mode: 'grid',
              count: 9,
              seed: 11,
              grid: { cols: 3, rows: 3, spacingX: 1.5, spacingZ: 1.5, origin: [19.5, 0.5, -1.5] },
            },
          },
          {
            id: 'hidden-group',
            partitionId: 'near-court',
            visible: false,
            prototypes: [
              {
                id: 'hidden-box',
                type: 'box',
                geometry: { width: 3, height: 3, depth: 3 },
                material: { color: '#facc15', emissive: '#facc15', emissiveIntensity: 1.0 },
              },
            ],
            instances: [{ position: [0, 0.5, 0] }],
          },
        ],
        timeline: {
          duration: 3,
          fps: 24,
          loop: false,
          tracks: [
            {
              id: 'cam-pos',
              targetId: '__camera__',
              property: 'cameraPosition',
              easing: 'step',
              keyframes: [
                { time: 0, value: [0, 1.8, 6.5] },
                { time: 1, value: [21, 1.8, 6.5] },
                { time: 2, value: [0, 2.0, 22] },
              ],
            },
            {
              id: 'cam-target',
              targetId: '__camera__',
              property: 'cameraTarget',
              easing: 'step',
              keyframes: [
                { time: 0, value: [0, 0.5, 0] },
                { time: 1, value: [21, 0.5, 0] },
                { time: 2, value: [0, 0.5, 0] },
              ],
            },
          ],
        },
      });

      engine.applyDocument(doc, false);
      await engine.waitReady();

      engine.renderDeterministicFrame(0, 480, 320, { hideGrid: true });
      const statsT0 = engine.getInstanceGroupStats();
      const pixelsT0 = sampleCanvas(canvas);

      engine.renderDeterministicFrame(1, 480, 320, { hideGrid: true });
      const statsT1 = engine.getInstanceGroupStats();
      const pixelsT1 = sampleCanvas(canvas);

      engine.renderDeterministicFrame(2, 480, 320, { hideGrid: true });
      const statsT2 = engine.getInstanceGroupStats();
      const pixelsT2 = sampleCanvas(canvas);

      // Programmatic camera preset switch (`setActivePreviewCamera`) must also refresh partition visibility
      engine.setActivePreviewCamera('far-cam', false);
      const statsFarCam = engine.getInstanceGroupStats();
      const pixelsFarCam = sampleCanvas(canvas);

      engine.dispose();
      return { webgl2Info, statsT0, pixelsT0, statsT1, pixelsT1, statsT2, pixelsT2, statsFarCam, pixelsFarCam };
    });

    assert.equal(timelineResult.webgl2Info.isWebGL2, true, `Expected real WebGL2 context, got ${JSON.stringify(timelineResult.webgl2Info)}`);
    assert.match(timelineResult.webgl2Info.version, /WebGL 2\.0/i);

    const nearT0 = timelineResult.statsT0.filter((s: any) => s.groupId === 'near-pillars');
    const farT0 = timelineResult.statsT0.filter((s: any) => s.groupId === 'far-pillars');
    const hiddenT0 = timelineResult.statsT0.filter((s: any) => s.groupId === 'hidden-group');
    assert.equal(nearT0.length, 2, 'near-pillars should mount 2 shared THREE.InstancedMesh entries');
    assert.equal(
      nearT0.reduce((sum: number, s: any) => sum + s.instanceCount, 0),
      16,
      'near-pillars should preserve all 16 scattered instances',
    );
    assert.ok(nearT0.every((s: any) => s.isInstancedMesh && s.visible && !s.transparent && s.depthWrite));
    assert.equal(farT0.length, 1);
    assert.equal(farT0[0].instanceCount, 9);
    assert.equal(farT0[0].isInstancedMesh, true);
    assert.equal(farT0[0].visible, false, 'far-hill must be culled at t=0');
    assert.equal(hiddenT0[0].visible, false, 'explicitly hidden group must stay hidden even in active partition');
    assert.ok(
      timelineResult.pixelsT0.greenOrBlueDominant > 2_000,
      `Expected rendered green/blue near instances at t=0, got ${timelineResult.pixelsT0.greenOrBlueDominant}`,
    );

    const nearT1 = timelineResult.statsT1.filter((s: any) => s.groupId === 'near-pillars');
    const farT1 = timelineResult.statsT1.filter((s: any) => s.groupId === 'far-pillars');
    assert.ok(nearT1.every((s: any) => s.visible === false), 'near-court must be culled at t=1');
    assert.equal(farT1[0].visible, true, 'far-hill must become visible at t=1');
    assert.ok(
      timelineResult.pixelsT1.redDominant > 2_000,
      `Expected rendered red far-hill instances at t=1 (proving dynamic activation + off-origin bounding sphere), got ${timelineResult.pixelsT1.redDominant}`,
    );

    assert.ok(
      timelineResult.statsT2.every((s: any) => s.visible === false),
      'all partitioned groups must be culled when camera is beyond maxDistance at t=2',
    );
    assert.equal(
      timelineResult.pixelsT2.nonBlack,
      0,
      `Expected empty black WebGL2 framebuffer when all partitions are culled at t=2, got ${timelineResult.pixelsT2.nonBlack} non-black pixels`,
    );

    const nearFarCam = timelineResult.statsFarCam.filter((s: any) => s.groupId === 'near-pillars');
    const farFarCam = timelineResult.statsFarCam.filter((s: any) => s.groupId === 'far-pillars');
    assert.ok(nearFarCam.every((s: any) => s.visible === false), 'near-court must stay culled on far-cam switch');
    assert.equal(farFarCam[0].visible, true, 'far-hill must activate immediately on setActivePreviewCamera("far-cam")');
    assert.ok(
      timelineResult.pixelsFarCam.redDominant > 2_000,
      `Expected red far-hill instances rendered after setActivePreviewCamera, got ${timelineResult.pixelsFarCam.redDominant}`,
    );

    // 2. Interactive OrbitControls camera changes (paused timeline, live RAF loop + mouse wheel/drag)
    await page.evaluate(async () => {
      const { Stage3DEngine, normalizeScene } = (window as any).__pi3d;
      const stage = document.getElementById('stage')!;
      stage.innerHTML = '';
      const engine = new Stage3DEngine(stage, { autoStartLoop: true });
      engine.setPlaying(false);

      const doc = normalizeScene({
        background: '#000000',
        environment: {
          preset: 'minimal',
          toneMapping: 'none',
          grid: false,
          floor: { enabled: false, color: '#000000', roughness: 1, y: 0 },
          fog: null,
        },
        camera: { position: [0, 1.2, 5.2], target: [0, 0.5, 0], fov: 45 },
        partitions: [
          { id: 'near-court', bounds: { min: [-2, -1, -2], max: [2, 2, 2] }, maxDistance: 7.0 },
        ],
        instanceGroups: [
          {
            id: 'orbit-pillars',
            partitionId: 'near-court',
            prototypes: [
              {
                id: 'emerald-pillar',
                type: 'box',
                geometry: { width: 1.0, height: 1.6, depth: 1.0 },
                material: { color: '#22c55e', emissive: '#22c55e', emissiveIntensity: 0.95 },
              },
            ],
            scatter: {
              mode: 'grid',
              count: 9,
              seed: 3,
              grid: { cols: 3, rows: 3, spacingX: 1.2, spacingZ: 1.2, origin: [-1.2, 0.5, -1.2] },
            },
          },
        ],
      });

      engine.applyDocument(doc, false);
      await engine.waitReady();
      // Wait two animation frames for the live loop to settle
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      (window as any).__orbitEngine = engine;
    });

    const readOrbitState = () =>
      page.evaluate(() => {
        const engine = (window as any).__orbitEngine;
        const canvas = document.querySelector('#stage canvas')!;
        return {
          pose: engine.getCameraPose(),
          stats: engine.getInstanceGroupStats(),
          pixels: (window as any).__pi3d.sampleCanvas(canvas),
        };
      });

    const orbitInitial = await readOrbitState();
    assert.equal(orbitInitial.stats[0].visible, true, 'orbit-pillars must start visible');
    assert.ok(orbitInitial.pixels.greenOrBlueDominant > 2_000, 'orbit-pillars must render green pixels initially');

    // Interactive mouse drag orbit inside active partition: camera azimuth moves and stays visible
    await page.mouse.move(240, 160);
    await page.mouse.down();
    await page.mouse.move(310, 150, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(180);
    const orbitDragged = await readOrbitState();
    assert.ok(
      Math.abs(orbitDragged.pose.position[0] - orbitInitial.pose.position[0]) > 0.2,
      `Expected interactive OrbitControls drag to move camera X, got ${JSON.stringify(orbitDragged.pose.position)}`,
    );
    assert.equal(orbitDragged.stats[0].visible, true, 'orbit-pillars should remain visible within maxDistance after drag');

    // Interactive mouse wheel zoom-out past maxDistance (7.0 from AABB [-2..2] => distance > ~10.5 from origin)
    await page.mouse.move(240, 160);
    for (let step = 0; step < 18; step++) {
      await page.mouse.wheel(0, 600);
      await page.waitForTimeout(25);
      const cur = await readOrbitState();
      const radial = Math.hypot(cur.pose.position[0], cur.pose.position[1], cur.pose.position[2]);
      if (radial > 13 && cur.stats[0].visible === false) break;
    }
    await page.waitForTimeout(150);
    const orbitZoomedOut = await readOrbitState();
    const outDist = Math.hypot(...orbitZoomedOut.pose.position);
    assert.ok(outDist > 10.5, `Expected OrbitControls wheel zoom-out to move camera beyond partition threshold, got radial=${outDist.toFixed(2)}`);
    assert.equal(
      orbitZoomedOut.stats[0].visible,
      false,
      'Interactive OrbitControls zoom-out must dynamically cull partition while timeline is paused',
    );
    assert.equal(
      orbitZoomedOut.pixels.nonBlack,
      0,
      `Expected WebGL2 canvas to clear culled InstancedMesh after OrbitControls zoom-out, got ${orbitZoomedOut.pixels.nonBlack} non-black pixels`,
    );

    // Interactive mouse wheel zoom-in back inside maxDistance
    for (let step = 0; step < 24; step++) {
      await page.mouse.wheel(0, -600);
      await page.waitForTimeout(25);
      const cur = await readOrbitState();
      if (cur.stats[0].visible === true && cur.pixels.greenOrBlueDominant > 1_000) break;
    }
    await page.waitForTimeout(150);
    const orbitZoomedIn = await readOrbitState();
    assert.equal(
      orbitZoomedIn.stats[0].visible,
      true,
      'Interactive OrbitControls zoom-in must dynamically restore partition visibility',
    );
    assert.ok(
      orbitZoomedIn.pixels.greenOrBlueDominant > 1_000,
      `Expected green InstancedMesh pixels to reappear after OrbitControls zoom-in, got ${orbitZoomedIn.pixels.greenOrBlueDominant}`,
    );

    await page.evaluate(() => {
      (window as any).__orbitEngine?.dispose();
      delete (window as any).__orbitEngine;
    });

    // 3. Transparent InstancedMesh material depthWrite defaults, explicit overrides, and WebGL2 depth-buffer rasterization
    const depthWriteResult = await page.evaluate(async () => {
      const { Stage3DEngine, normalizeScene, samplePixel } = (window as any).__pi3d;
      const stage = document.getElementById('stage')!;
      stage.innerHTML = '';
      const engine = new Stage3DEngine(stage, { autoStartLoop: false });
      const canvas = stage.querySelector('canvas')!;

      const doc = normalizeScene({
        background: '#000000',
        environment: {
          preset: 'minimal',
          toneMapping: 'none',
          grid: false,
          floor: { enabled: false, color: '#000000', roughness: 1, y: 0 },
          fog: null,
        },
        camera: { position: [0, 0, 6], target: [0, 0, 0], fov: 45 },
        objects: [
          {
            id: 'backdrop-red',
            type: 'box',
            geometry: { width: 8, height: 5, depth: 0.2 },
            position: [0, 0, -2.5],
            material: { color: '#7f1d1d', emissive: '#7f1d1d', emissiveIntensity: 0.6 },
          },
        ],
        instanceGroups: [
          {
            id: 'transparent-default-depthwrite',
            prototypes: [
              {
                id: 'glass-left',
                type: 'box',
                geometry: { width: 1.8, height: 2.2, depth: 0.08 },
                material: {
                  color: '#0ea5e9',
                  emissive: '#0284c7',
                  emissiveIntensity: 0.7,
                  opacity: 0.4,
                },
              },
            ],
            instances: [{ position: [-1.15, 0, 1.0] }],
          },
          {
            id: 'transparent-explicit-depthwrite-true',
            prototypes: [
              {
                id: 'glass-right',
                type: 'box',
                geometry: { width: 1.8, height: 2.2, depth: 0.08 },
                material: {
                  color: '#0ea5e9',
                  emissive: '#0284c7',
                  emissiveIntensity: 0.7,
                  opacity: 0.4,
                  depthWrite: true,
                  renderOrder: 0,
                },
              },
            ],
            instances: [{ position: [1.15, 0, 1.0] }],
          },
          {
            id: 'behind-yellow-probe',
            prototypes: [
              {
                id: 'yellow-pane',
                type: 'box',
                geometry: { width: 5.0, height: 1.4, depth: 0.08 },
                material: {
                  color: '#facc15',
                  emissive: '#facc15',
                  emissiveIntensity: 1.0,
                  opacity: 0.9,
                  renderOrder: 2,
                },
              },
            ],
            instances: [{ position: [0, 0, 0.0] }],
          },
          {
            id: 'opaque-default-and-override',
            prototypes: [
              {
                id: 'opaque-default',
                type: 'box',
                geometry: { width: 0.2, height: 0.2, depth: 0.2 },
                material: { color: '#ffffff' },
              },
              {
                id: 'opaque-depthwrite-false',
                type: 'box',
                geometry: { width: 0.2, height: 0.2, depth: 0.2 },
                material: { color: '#ffffff', depthWrite: false },
              },
            ],
            instances: [
              { position: [-4, 3, -1], prototypeIndex: 0 },
              { position: [4, 3, -1], prototypeIndex: 1 },
            ],
          },
        ],
      });

      engine.applyDocument(doc, false);
      await engine.waitReady();
      engine.renderDeterministicFrame(0, 480, 320, { hideGrid: true });

      const stats = engine.getInstanceGroupStats();
      const leftPx = samplePixel(canvas, 0.30, 0.50);
      const rightPx = samplePixel(canvas, 0.70, 0.50);
      engine.dispose();
      return { stats, leftPx, rightPx };
    });

    const byKey = new Map<string, any>(
      depthWriteResult.stats.map((s: any) => [`${s.groupId}:${s.prototypeId}`, s]),
    );
    const transDefault = byKey.get('transparent-default-depthwrite:glass-left');
    const transForced = byKey.get('transparent-explicit-depthwrite-true:glass-right');
    const behindProbe = byKey.get('behind-yellow-probe:yellow-pane');
    const opaqueDefault = byKey.get('opaque-default-and-override:opaque-default');
    const opaqueNoDepth = byKey.get('opaque-default-and-override:opaque-depthwrite-false');

    assert.equal(transDefault.transparent, true);
    assert.equal(transDefault.depthWrite, false, 'transparent InstancedMesh must default depthWrite=false');
    assert.equal(transDefault.renderOrder, 1, 'transparent InstancedMesh must default renderOrder=1');

    assert.equal(transForced.transparent, true);
    assert.equal(transForced.depthWrite, true, 'explicit depthWrite=true override must be honored');
    assert.equal(transForced.renderOrder, 0, 'explicit renderOrder=0 override must be honored');

    assert.equal(behindProbe.transparent, true);
    assert.equal(behindProbe.depthWrite, false);
    assert.equal(behindProbe.renderOrder, 2);

    assert.equal(opaqueDefault.transparent, false);
    assert.equal(opaqueDefault.depthWrite, true, 'opaque InstancedMesh must default depthWrite=true');
    assert.equal(opaqueDefault.renderOrder, 0);

    assert.equal(opaqueNoDepth.transparent, false);
    assert.equal(opaqueNoDepth.depthWrite, false, 'explicit depthWrite=false on opaque InstancedMesh must be honored');

    // WebGL2 depth-buffer rasterization proof:
    // Left pane (depthWrite=false) lets the renderOrder=2 yellow pane behind it pass the depth test,
    // while right pane (depthWrite=true) writes depth at z=1.0 and depth-occludes the z=0.0 yellow pane!
    assert.ok(
      depthWriteResult.leftPx.g > 140 && depthWriteResult.leftPx.r > 140,
      `Expected behind yellow pane to pass depth test behind depthWrite=false left InstancedMesh, got ${JSON.stringify(depthWriteResult.leftPx)}`,
    );
    assert.ok(
      depthWriteResult.leftPx.g - depthWriteResult.rightPx.g > 60 &&
        depthWriteResult.leftPx.r - depthWriteResult.rightPx.r > 60,
      `Expected depthWrite=true right InstancedMesh to depth-occlude behind yellow pane vs depthWrite=false left pane: left=${JSON.stringify(depthWriteResult.leftPx)} right=${JSON.stringify(depthWriteResult.rightPx)}`,
    );

    // 4. Cinema post-processing (AO + DoF + Bloom) with opaque, alpha-transparent, and physical transmission InstancedMesh
    const cinemaResult = await page.evaluate(async () => {
      const { Stage3DEngine, normalizeScene, samplePixel } = (window as any).__pi3d;
      const stage = document.getElementById('stage')!;

      // 4a. Physical transmission glass + transparent + opaque InstancedMesh under cinema post-processing
      stage.innerHTML = '';
      const engine = new Stage3DEngine(stage, { autoStartLoop: false });
      const canvas = stage.querySelector('canvas')!;
      const doc = normalizeScene({
        background: '#050505',
        environment: { preset: 'studio', toneMapping: 'aces', grid: false, floor: { enabled: false }, fog: null },
        render: {
          qualityPreset: 'cinema',
          ao: { enabled: true, intensity: 0.6, radius: 0.6 },
          dof: { enabled: true, focusDistance: 6.0, aperture: 0.04 },
          bloom: { enabled: true, threshold: 0.8, strength: 0.3, radius: 0.4 },
        },
        camera: { position: [0, 0, 6], target: [0, 0, 0], fov: 45 },
        lights: [{ id: 'key', type: 'directional', position: [3, 5, 6], intensity: 2.0, color: '#ffffff' }],
        objects: [
          {
            id: 'bg-yellow',
            type: 'box',
            geometry: { width: 10, height: 6, depth: 0.2 },
            position: [0, 0, -2],
            material: { color: '#facc15', emissive: '#facc15', emissiveIntensity: 0.9 },
          },
        ],
        instanceGroups: [
          {
            id: 'cinema-opaque',
            prototypes: [
              {
                id: 'p-op',
                type: 'box',
                geometry: { width: 1.0, height: 1.8, depth: 1.0 },
                material: { color: '#10b981', emissive: '#10b981', emissiveIntensity: 0.4 },
              },
            ],
            instances: [{ position: [-2.0, 0, 0] }],
          },
          {
            id: 'cinema-alpha',
            prototypes: [
              {
                id: 'p-tr',
                type: 'box',
                geometry: { width: 1.2, height: 1.8, depth: 0.1 },
                material: { color: '#3b82f6', emissive: '#3b82f6', emissiveIntensity: 0.5, opacity: 0.35 },
              },
            ],
            instances: [{ position: [0, 0, 0.5] }],
          },
          {
            id: 'cinema-transmission',
            prototypes: [
              {
                id: 'p-glass',
                type: 'box',
                geometry: { width: 1.2, height: 1.8, depth: 0.2 },
                material: { color: '#ffffff', transmission: 0.9, ior: 1.5, thickness: 0.5, roughness: 0.05 },
              },
            ],
            instances: [{ position: [2.0, 0, 0.5] }],
          },
        ],
      });
      engine.applyDocument(doc, false);
      await engine.waitReady();
      engine.renderDeterministicFrame(0, 480, 320, { hideGrid: true });
      const stats = engine.getInstanceGroupStats();
      const pxOpaque = samplePixel(canvas, 0.22, 0.5);
      const pxTrans = samplePixel(canvas, 0.5, 0.5);
      const pxTransmission = samplePixel(canvas, 0.78, 0.5);
      const pxBg = samplePixel(canvas, 0.5, 0.15);
      const gl = canvas.getContext('webgl2');
      const glErr = gl ? gl.getError() : -1;
      engine.dispose();

      // 4b. Cinema depth-pack pass (`DEPTH_PACK_VERT`) transforms off-origin InstancedMesh instances for DoF focus
      stage.innerHTML = '';
      const dofEngine = new Stage3DEngine(stage, { autoStartLoop: false });
      const dofCanvas = stage.querySelector('canvas')!;
      const makeDofDoc = (focusDistance: number, dofEnabled: boolean) =>
        normalizeScene({
          background: '#000000',
          environment: { preset: 'minimal', toneMapping: 'none', grid: false, floor: { enabled: false }, fog: null },
          render: {
            qualityPreset: 'cinema',
            ao: { enabled: false },
            bloom: { enabled: false },
            dof: { enabled: dofEnabled, focusDistance, aperture: 0.12 },
          },
          camera: { position: [0, 0, 6], target: [0, 0, 0], fov: 45 },
          instanceGroups: [
            {
              id: 'dof-off-origin',
              prototypes: [
                {
                  id: 'bar',
                  type: 'box',
                  geometry: { width: 0.8, height: 2.0, depth: 0.2 },
                  material: { color: '#ffffff', emissive: '#ffffff', emissiveIntensity: 1.0 },
                },
              ],
              instances: [
                { position: [-1.5, 0, 0] },
                { position: [1.5, 0, -6] },
              ],
            },
          ],
        });
      const edgeContrast = (c: HTMLCanvasElement, x0: number, x1: number) => {
        const tmp = document.createElement('canvas');
        tmp.width = c.width;
        tmp.height = c.height;
        const ctx = tmp.getContext('2d')!;
        ctx.drawImage(c, 0, 0);
        const y = Math.floor(c.height * 0.5);
        const row = ctx.getImageData(0, y, c.width, 1).data;
        let maxGrad = 0;
        let prev: number | null = null;
        for (let x = Math.floor(x0 * c.width); x < Math.floor(x1 * c.width); x++) {
          const r = row[x * 4]!;
          if (prev !== null) maxGrad = Math.max(maxGrad, Math.abs(r - prev));
          prev = r;
        }
        return maxGrad;
      };
      dofEngine.applyDocument(makeDofDoc(6, true), false);
      await dofEngine.waitReady();
      dofEngine.renderDeterministicFrame(0, 480, 320, { hideGrid: true });
      const focusNear = { near: edgeContrast(dofCanvas, 0.05, 0.45), far: edgeContrast(dofCanvas, 0.55, 0.95) };
      dofEngine.applyDocument(makeDofDoc(12, true), false);
      dofEngine.renderDeterministicFrame(0, 480, 320, { hideGrid: true });
      const focusFar = { near: edgeContrast(dofCanvas, 0.05, 0.45), far: edgeContrast(dofCanvas, 0.55, 0.95) };
      dofEngine.dispose();

      return { stats, pxOpaque, pxTrans, pxTransmission, pxBg, glErr, focusNear, focusFar };
    });

    assert.equal(cinemaResult.glErr, 0, `Expected GL_NO_ERROR in cinema post-processing pass, got ${cinemaResult.glErr}`);
    const glassStat = cinemaResult.stats.find((s: any) => s.groupId === 'cinema-transmission');
    assert.ok(glassStat && glassStat.transparent === true && glassStat.depthWrite === false);
    assert.ok(
      cinemaResult.pxTransmission.r > 150 && cinemaResult.pxTransmission.g > 140,
      `Expected physical transmission InstancedMesh to transmit yellow backdrop (not render opaque), got ${JSON.stringify(cinemaResult.pxTransmission)} vs bg=${JSON.stringify(cinemaResult.pxBg)}`,
    );
    assert.ok(
      cinemaResult.focusNear.near > cinemaResult.focusNear.far + 20,
      `Expected cinema DoF focusDistance=6 to keep near InstancedMesh sharper than far: ${JSON.stringify(cinemaResult.focusNear)}`,
    );
    assert.ok(
      cinemaResult.focusFar.far > cinemaResult.focusFar.near + 20,
      `Expected cinema DoF focusDistance=12 to keep far InstancedMesh sharper than near: ${JSON.stringify(cinemaResult.focusFar)}`,
    );

    // 5. Animated cameraTransition, focusObject, setCameraView, and partition boundary edge cases
    const edgeResult = await page.evaluate(async () => {
      const { Stage3DEngine, normalizeScene } = (window as any).__pi3d;
      const stage = document.getElementById('stage')!;
      stage.innerHTML = '';
      const engine = new Stage3DEngine(stage, { autoStartLoop: true });
      engine.setPlaying(false);

      // 5a. Empty instanceGroups & partitions should mount cleanly with zero stats
      engine.applyDocument(
        normalizeScene({
          background: '#000000',
          environment: { preset: 'minimal', toneMapping: 'none', grid: false, floor: { enabled: false }, fog: null },
          instanceGroups: [],
          partitions: [],
        }),
        false,
      );
      await engine.waitReady();
      const emptyStats = engine.getInstanceGroupStats();

      // 5b. Partition boundaries: enabled=false, maxDistance=0 (interior-only), negative maxDistance, focusObject & animated camera switch
      const doc = normalizeScene({
        background: '#000000',
        environment: { preset: 'minimal', toneMapping: 'none', grid: false, floor: { enabled: false }, fog: null },
        camera: { position: [0, 1.5, 6], target: [0, 0.5, 0], fov: 45 },
        cameras: {
          'far-cam': { position: [25, 1.5, 6], target: [25, 0.5, 0], fov: 45 },
          'inside-zero': { position: [0, 0.5, 0], target: [0, 0.5, -1], fov: 45 },
        },
        objects: [
          {
            id: 'far-marker',
            type: 'box',
            geometry: { width: 0.6, height: 0.6, depth: 0.6 },
            position: [25, 0.5, 0],
            material: { color: '#ffffff' },
          },
        ],
        partitions: [
          { id: 'near', bounds: { min: [-2, -1, -2], max: [2, 2, 2] }, maxDistance: 8 },
          { id: 'far', bounds: { min: [23, -1, -2], max: [27, 2, 2] }, maxDistance: 8 },
          { id: 'disabled-part', bounds: { min: [-5, -5, -5], max: [5, 5, 5] }, maxDistance: 100, enabled: false },
          { id: 'interior-zero', bounds: { min: [-1, -1, -1], max: [1, 2, 1] }, maxDistance: 0 },
          { id: 'neg-maxdist', bounds: { min: [80, 0, 80], max: [82, 2, 82] }, maxDistance: -5 },
        ],
        instanceGroups: [
          { id: 'g-near', partitionId: 'near', prototypes: [{ id: 'b', type: 'box', material: { color: '#22c55e' } }], instances: [{ position: [0, 0.5, 0] }] },
          { id: 'g-far', partitionId: 'far', prototypes: [{ id: 'r', type: 'box', material: { color: '#ef4444' } }], instances: [{ position: [25, 0.5, 0] }] },
          { id: 'g-disabled', partitionId: 'disabled-part', prototypes: [{ id: 'y', type: 'box', material: { color: '#eab308' } }], instances: [{ position: [0, 0.5, 1] }] },
          { id: 'g-interior', partitionId: 'interior-zero', prototypes: [{ id: 'c', type: 'box', material: { color: '#06b6d4' } }], instances: [{ position: [0, 0.5, -0.5] }] },
          { id: 'g-neg', partitionId: 'neg-maxdist', prototypes: [{ id: 'm', type: 'box', material: { color: '#a855f7' } }], instances: [{ position: [81, 1, 81] }] },
        ],
      });
      engine.applyDocument(doc, false);
      await engine.waitReady();
      const visMap = () =>
        Object.fromEntries(engine.getInstanceGroupStats().map((s: any) => [s.groupId, s.visible]));

      const initial = visMap();

      // Switch inside maxDistance=0 AABB -> g-interior must activate
      engine.setActivePreviewCamera('inside-zero', false);
      const insideZero = visMap();

      // Animated transition to far-cam (poll until camera reaches x > 20, up to 2.5s under SwiftShader)
      engine.setActivePreviewCamera('far-cam', true);
      const deadline = performance.now() + 2500;
      while (performance.now() < deadline) {
        await new Promise((r) => requestAnimationFrame(r));
        if (engine.getCameraPose().position[0] > 23) break;
      }
      const afterAnimFar = visMap();

      // setCameraView('reset') jumps back near origin
      engine.setCameraView('reset');
      const afterReset = visMap();

      // focusObject('far-marker') jumps camera to frame far-marker in far partition
      engine.focusObject('far-marker', { commit: false });
      const afterFocusFar = visMap();

      engine.dispose();
      return { emptyStats, initial, insideZero, afterAnimFar, afterReset, afterFocusFar };
    });

    assert.deepEqual(edgeResult.emptyStats, [], 'empty instanceGroups/partitions should produce 0 mounted stats');
    assert.equal(edgeResult.initial['g-near'], true);
    assert.equal(edgeResult.initial['g-far'], false);
    assert.equal(edgeResult.initial['g-disabled'], false, 'enabled:false partition must stay culled');
    assert.equal(edgeResult.initial['g-interior'], false, 'maxDistance:0 partition must be culled when camera is outside AABB');
    assert.equal(edgeResult.initial['g-neg'], true, 'negative maxDistance must sanitize to unset/always-active');

    assert.equal(edgeResult.insideZero['g-interior'], true, 'maxDistance:0 partition must activate when camera is inside AABB');
    assert.equal(edgeResult.afterAnimFar['g-near'], false, 'animated cameraTransition must cull departed partition');
    assert.equal(edgeResult.afterAnimFar['g-far'], true, 'animated cameraTransition must activate destination partition');
    assert.equal(edgeResult.afterReset['g-near'], true, 'setCameraView("reset") must restore near partition');
    assert.equal(edgeResult.afterReset['g-far'], false, 'setCameraView("reset") must cull far partition');
    assert.equal(edgeResult.afterFocusFar['g-near'], false, 'focusObject("far-marker") must cull near partition');
    assert.equal(edgeResult.afterFocusFar['g-far'], true, 'focusObject("far-marker") must activate far partition');

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);
  } finally {
    await browser.close();
    await srv.close();
  }
});
