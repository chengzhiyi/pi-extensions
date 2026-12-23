/**
 * Strict Hosted Frame CSP + Real Browser Verification for `@chengzhiyi/pi-3d`.
 * Serves `dist/` with pi-webapp's exact `HOSTED_FRAME_CSP`, performs the Hosted v2 MessagePort
 * handshake, verifies WebGL rendering, camera lock, Agent conflict banner, HD PNG export,
 * controller mount isolation, and ZERO external network requests or CSP violations.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { createRuntime } from '../dist/runtime.js';

const HOSTED_FRAME_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; img-src 'self' data: blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'";

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};

const DIST_DIR = resolve('dist');

let state = null;
const files = new Map();
const runtime = await createRuntime({
  pluginId: '@chengzhiyi/pi-3d',
  version: '0.1.0',
  generation: 1,
  broker: {
    async call(method, input) {
      if (method === 'state.read') return state ? structuredClone(state) : null;
      if (method === 'state.compareAndSwap') {
        state = { revision: input.expectedRevision + 1, schema: input.schema, value: structuredClone(input.value) };
        return structuredClone(state);
      }
      if (method === 'workspace.read') {
        const e = files.get(input.path);
        if (!e) return null;
        return e.base64 !== undefined
          ? { base64: e.base64, bytes: Buffer.from(e.base64, 'base64').length, hash: e.hash }
          : { text: e.text, hash: e.hash };
      }
      if (method === 'workspace.commit') {
        const buf = input.base64 !== undefined ? Buffer.from(input.base64, 'base64') : Buffer.from(input.text, 'utf8');
        const hash = createHash('sha256').update(buf).digest('hex');
        files.set(input.path, input.base64 !== undefined ? { base64: input.base64, hash } : { text: input.text, hash });
        return { hash };
      }
      if (method === 'workspace.list') {
        return {
          entries: [...files.entries()].map(([path, v]) => ({
            path,
            size: v.base64 !== undefined ? Buffer.from(v.base64, 'base64').length : Buffer.byteLength(v.text ?? '', 'utf8'),
          })),
        };
      }
      throw new Error(`Unexpected broker call: ${method}`);
    },
  },
});

const streamedAssetHits = [];
const expectedMissingAssetPaths = new Set(['scenes/missing-asset.glb']);

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (url.pathname === '/host.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body style="margin:0;width:100vw;height:100vh;overflow:hidden">
      <iframe id="stage" style="width:100%;height:100%;border:0"></iframe>
      <iframe id="ctrl" style="width:0;height:0;border:0"></iframe>
      <script>
        window.__downloads = [];
        window.__hostEvents = [];
        window.__decodePngPixel = async (blob, normX, normY) => {
          const url = URL.createObjectURL(blob);
          try {
            const img = await new Promise((resolve, reject) => {
              const el = new Image();
              el.onload = () => resolve(el);
              el.onerror = reject;
              el.src = url;
            });
            const c = document.createElement('canvas');
            c.width = img.width;
            c.height = img.height;
            const ctx = c.getContext('2d');
            ctx.drawImage(img, 0, 0);
            const px = Math.min(img.width - 1, Math.max(0, Math.floor(img.width * normX)));
            const py = Math.min(img.height - 1, Math.max(0, Math.floor(img.height * normY)));
            return Array.from(ctx.getImageData(px, py, 1, 1).data);
          } finally {
            URL.revokeObjectURL(url);
          }
        };
        window.__mountFrame = async (iframeId, kind, mountId, extraMount = {}) => {
          const iframe = document.getElementById(iframeId);
          const origin = location.origin;
          const channel = new MessageChannel();
          const pending = new Map();
          let seq = 0;
          channel.port1.onmessage = async ({ data }) => {
            if (data.type === 'response') {
              const p = pending.get(data.id);
              if (p) { pending.delete(data.id); data.ok ? p.resolve(data.value) : p.reject(new Error(data.error?.message)); }
              return;
            }
            if (data.type === 'request') {
              try {
                let value = null;
                if (data.method === 'action') {
                  const r = await fetch('/api/action', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(data.input) });
                  const j = await r.json();
                  if (!j.ok) throw new Error(j.error || 'Action failed');
                  value = j.value;
                } else if (data.method === 'downloadFile') {
                  window.__downloads.push({ name: data.input.name, size: data.input.blob.size, type: data.input.blob.type, blob: data.input.blob });
                } else if (data.method === 'toggleComposer' || data.method === 'pointerActivity') {
                  window.__hostEvents.push(data.method);
                }
                channel.port1.postMessage({ type: 'response', id: data.id, ok: true, value });
              } catch (err) {
                channel.port1.postMessage({ type: 'response', id: data.id, ok: false, error: { code: 'err', message: err.message } });
              }
            }
          };
          channel.port1.start();
          const call = (method, input) => new Promise((resolve, reject) => {
            const id = 'h-' + (++seq);
            pending.set(id, { resolve, reject });
            channel.port1.postMessage({ type: 'request', id, method, input });
          });
          await new Promise((resolve) => {
            iframe.onload = resolve;
            iframe.src = '/dist/frame.html?parentOrigin=' + encodeURIComponent(origin) + '&pluginId=' + encodeURIComponent('@chengzhiyi/pi-3d') + '&generation=1&mountId=' + mountId;
          });
          iframe.contentWindow.postMessage({ type: 'pi:hosted:connect', protocol: 1, pluginId: '@chengzhiyi/pi-3d', generation: 1, mountId }, origin, [channel.port2]);
          await call('initialize', {
            kind,
            sessionId: 'sess-csp',
            locale: 'zh',
            theme: 'dark',
            contentId: kind === 'workspace' ? 'workspace-panel-ignored' : undefined,
            hostUi: { downloadFile: true },
            safeAreaInsets: { bottom: 48 },
            workspaceAssetBase: '/workspace-assets',
            ...extraMount,
          });
        };
      </script>
    </body></html>`);
    return;
  }

  if (url.pathname === '/engine-test.html') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': HOSTED_FRAME_CSP,
    });
    res.end('<!doctype html><html><head><meta charset="utf-8"><title>Engine Test</title></head><body style="margin:0;width:640px;height:360px;overflow:hidden"><div id="stage" style="width:640px;height:360px"></div><script type="module" src="/engine-test.js"></script></body></html>');
    return;
  }

  if (url.pathname === '/engine-test.js') {
    res.writeHead(200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Content-Security-Policy': HOSTED_FRAME_CSP,
    });
    res.end(`
      import { Stage3DEngine, normalizeScene } from '/dist/stage-engine.js';
      const el = document.getElementById('stage');
      const engine = new Stage3DEngine(el, { autoStartLoop: false });
      const whiteDoc = normalizeScene({
        background: '#ffffff',
        environment: { preset: 'minimal', toneMapping: 'none', grid: false, floor: { enabled: false, color: '#ffffff', roughness: 0.7, y: 0 }, fog: null },
        camera: { position: [0, 2, 6], target: [0, 0, 0], fov: 45 },
        objects: [
          { id: 'wire', type: 'tube', geometry: { path: [[-0.5, 0, 0], [0, 0.2, 0], [0.5, 0, 0]], radius: 0.001 }, position: [0, -5, 0] },
        ],
      });
      engine.applyDocument(whiteDoc, false);
      await engine.waitReady();
      engine.renderDeterministicFrame(0, 640, 360, { hideGrid: true });
      const canvas = el.querySelector('canvas');
      const tmp = document.createElement('canvas');
      tmp.width = 640;
      tmp.height = 360;
      const ctx = tmp.getContext('2d');
      ctx.drawImage(canvas, 0, 0);
      const whiteCorner = Array.from(ctx.getImageData(8, 8, 1, 1).data);

      const cinemaDoc = normalizeScene({
        background: '#0b1120',
        environment: { preset: 'sunset', toneMapping: 'agx', grid: false, floor: { enabled: true, color: '#1e293b', roughness: 0.6, y: 0 }, fog: null },
        render: {
          qualityPreset: 'cinema',
          supersample: 1.5,
          ao: { enabled: true, intensity: 0.5, radius: 0.6 },
          dof: { enabled: true, focusTargetId: 'hero', aperture: 0.025 },
          bloom: { enabled: true, threshold: 0.8, strength: 0.35, radius: 0.5 },
          grade: { vignette: 0.2, exposure: 1.05 },
        },
        camera: { position: [0, 2.2, 6.2], target: [0, 1, 0], fov: 42 },
        objects: [
          { id: 'hero', type: 'roundedBox', geometry: { width: 1.4, height: 1.4, depth: 1.4, radius: 0.14 }, position: [0, 0.7, 0], material: { color: '#38bdf8', metalness: 0.4, roughness: 0.2, emissive: '#0ea5e9', emissiveIntensity: 1.2 } },
          { id: 'glass', type: 'plane', geometry: { width: 1.6, height: 1.6 }, position: [0.3, 0.9, 1.4], material: { color: '#ffffff', opacity: 0.35 } },
        ],
      });
      engine.applyDocument(cinemaDoc, false);
      await engine.waitReady();
      engine.renderDeterministicFrame(0.5, 640, 360, { hideGrid: true });
      ctx.clearRect(0, 0, 640, 360);
      ctx.drawImage(canvas, 0, 0);
      const cinemaCenter = Array.from(ctx.getImageData(320, 180, 1, 1).data);
      engine.dispose();
      window.__engineResult = { whiteCorner, cinemaCenter };
    `);
    return;
  }

  if (url.pathname === '/api/action' && req.method === 'POST') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    try {
      const value = await runtime.invoke({
        requestId: `csp-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        generation: 1,
        scope: { cwd: '/tmp/ws', workspaceId: 'ws-csp', sessionId: 'sess-csp' },
        kind: 'action',
        action: body.action,
        input: body.input ?? {},
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, value }));
    } catch (err) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    }
    return;
  }

  if (url.pathname.startsWith('/workspace-assets/')) {
    const relPath = decodeURIComponent(url.pathname.slice('/workspace-assets/'.length));
    const entry = files.get(relPath);
    if (!entry) {
      res.writeHead(404);
      res.end('Asset not found');
      return;
    }
    streamedAssetHits.push(relPath);
    const buf = entry.base64 !== undefined ? Buffer.from(entry.base64, 'base64') : Buffer.from(entry.text ?? '', 'utf8');
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(buf);
    return;
  }

  if (url.pathname.startsWith('/dist/')) {
    const filePath = join(DIST_DIR, url.pathname.slice('/dist/'.length));
    try {
      const bytes = await readFile(filePath);
      res.writeHead(200, {
        'Content-Type': MIME[extname(filePath)] || 'application/octet-stream',
        'Content-Security-Policy': HOSTED_FRAME_CSP,
      });
      res.end(bytes);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

const launchArgs = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
let browser;
try {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {}),
    args: launchArgs,
  });
} catch (err) {
  if (!process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH && /Executable doesn't exist/i.test(String(err))) {
    browser = await chromium.launch({
      headless: true,
      channel: 'chrome',
      args: launchArgs,
    });
  } else {
    throw err;
  }
}

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  const externalRequests = [];
  const pageErrors = [];
  const consoleErrors = [];

  page.on('request', (req) => {
    const u = req.url();
    if (!u.startsWith(baseUrl) && !u.startsWith('data:') && !u.startsWith('blob:')) {
      externalRequests.push(u);
    }
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const txt = msg.text();
      // Ignore the single expected HTTP 404 console line emitted by Chromium when deliberately testing missing-asset.glb streaming
      const locUrl = msg.location()?.url ?? '';
      if (txt.includes('404 (Not Found)') && [...expectedMissingAssetPaths].some((p) => locUrl.includes(p))) {
        return;
      }
      consoleErrors.push(txt);
    }
  });

  await page.goto(`${baseUrl}/host.html`);

  // 1. Verify controller mount creates NO canvas
  await page.evaluate(() => window.__mountFrame('ctrl', 'controller', 'm-ctrl'));
  const ctrlCanvasCount = await page.frameLocator('#ctrl').locator('canvas').count();
  assert.equal(ctrlCanvasCount, 0, 'Headless controller mount must not create a WebGL canvas');

  // 2. Verify workspace panel mount opens as a clean BLANK 3D stage (0 objects, collapsed side panels)
  await page.evaluate(() => window.__mountFrame('stage', 'workspace', 'm-stage'));
  const stage = page.frameLocator('#stage');
  await stage.locator('canvas').waitFor({ state: 'visible', timeout: 10_000 });
  const canvasBox = await stage.locator('canvas').boundingBox();
  assert.ok(canvasBox && canvasBox.width > 900 && canvasBox.height > 600, '3D viewport canvas should fill full workspace');
  await stage.locator('.pi3d-root[data-object-count="0"]').waitFor({ state: 'attached', timeout: 5_000 });
  assert.equal(await stage.locator('.pi3d-empty-hint').count(), 0, 'Blank canvas should not show bottom onboarding card');
  assert.equal(await stage.locator('.pi3d-outliner').count(), 0, 'Outliner should be collapsed by default on blank stage');
  assert.equal(await stage.locator('.pi3d-inspector').count(), 0, 'Inspector should be collapsed by default on blank stage');

  // 2a. Verify safeAreaInsets CSS variable, host pointerActivity & Ctrl/Meta+J toggleComposer RPCs
  const safeBottomVar = await stage.locator('.pi3d-root').evaluate((el) => getComputedStyle(el).getPropertyValue('--pi3d-safe-bottom').trim());
  assert.equal(safeBottomVar, '48px', 'Host safeAreaInsets.bottom must propagate to --pi3d-safe-bottom');
  await stage.locator('canvas').click({ position: { x: 200, y: 200 } });
  await stage.locator('canvas').press('Control+j');
  await page.waitForFunction(() => window.__hostEvents.includes('pointerActivity') && window.__hostEvents.includes('toggleComposer'), undefined, { timeout: 5_000 });

  // 2a-2. Verify sculpted & narrative/screen primitives are exposed in the grouped Add menu
  await stage.locator('[data-action="open-add-menu"]').click();
  for (const primType of ['roundedBox', 'extrude', 'lathe', 'tube', 'photoPlate', 'displaySurface', 'macWindow', 'macFolder', 'mascot']) {
    await stage.locator(`[data-add-type="${primType}"]`).waitFor({ state: 'visible', timeout: 5_000 });
  }
  await stage.locator('[data-add-type="roundedBox"]').click();
  await stage.locator('.pi3d-root[data-object-count="1"]').waitFor({ state: 'attached', timeout: 5_000 });

  // 2b. Import a local 3D `.obj` model via file input -> auto-converted to `.glb` and saved to workspace `scenes/`
  const cubeObj = [
    'v -1 0 -1',
    'v  1 0 -1',
    'v  1 2 -1',
    'v -1 2 -1',
    'v -1 0  1',
    'v  1 0  1',
    'v  1 2  1',
    'v -1 2  1',
    'f 1 2 3 4',
    'f 5 6 7 8',
    'f 1 2 6 5',
    'f 2 3 7 6',
    'f 3 4 8 7',
    'f 4 1 5 8',
  ].join('\n');
  await stage.locator('input.pi3d-hidden-input').setInputFiles({
    name: 'studio-cube.obj',
    mimeType: 'text/plain',
    buffer: Buffer.from(cubeObj, 'utf8'),
  });
  await stage.locator('.pi3d-root[data-object-count="2"]').waitFor({ state: 'attached', timeout: 10_000 });
  await stage.locator('.pi3d-inspector').waitFor({ state: 'visible', timeout: 5_000 });
  assert.ok([...files.keys()].some((k) => k.endsWith('.glb')), 'Imported 3D model should be committed as .glb in scenes/');

  // 3. Click "锁定机位" and wait for camera lock sync to commit on backend
  const revBeforeLock = Number(await stage.locator('.pi3d-root').getAttribute('data-revision'));
  await stage.locator('[data-action="toggle-camera-lock"]').click();
  await stage.locator('.pi3d-root[data-camera-locked="true"]').waitFor({ state: 'attached', timeout: 5_000 });
  await stage.locator('.pi3d-btn-locked').first().waitFor({ state: 'visible', timeout: 5_000 });
  for (let i = 0; i < 40; i++) {
    const revNow = Number(await stage.locator('.pi3d-root').getAttribute('data-revision'));
    if (revNow > revBeforeLock) break;
    await page.waitForTimeout(100);
  }

  // 4. Simulate Agent calling `scene3d_patch` on locked camera + adding interactive door -> conflict banner & interact dock appear
  await runtime.invoke({
    requestId: 'agent-patch-1',
    generation: 1,
    scope: { cwd: '/tmp/ws', workspaceId: 'ws-csp', sessionId: 'sess-csp' },
    kind: 'tool',
    action: 'patch',
    input: {
      note: 'Agent 尝试移动主相机并添加可开关车门',
      updateCamera: { position: [9, 9, 9] },
      upsertObjects: [{ id: 'agent-door', name: '左前车门', type: 'box', position: [-2.2, 1, 1] }],
      upsertInteractions: [
        {
          id: 'open-door-fl',
          label: '左前车门',
          triggerId: 'agent-door',
          duration: 0.25,
          actions: [{ targetId: 'agent-door', rotationDelta: [0, -1.1, 0] }],
        },
      ],
    },
  });
  await stage.locator('.pi3d-candidate-banner').waitFor({ state: 'visible', timeout: 8_000 });
  await stage.getByRole('button', { name: '保留手调' }).click();
  await stage.locator('.pi3d-candidate-banner').waitFor({ state: 'hidden', timeout: 5_000 });

  // 4b. Verify interactive trigger dock & Interact mode toggle work seamlessly
  await stage.locator('[data-interact-dock="true"]').waitFor({ state: 'visible', timeout: 5_000 });
  const doorChip = stage.locator('[data-interaction-id="open-door-fl"]');
  assert.equal(await doorChip.getAttribute('data-active'), 'false');
  await doorChip.click();
  await stage.locator('[data-interaction-id="open-door-fl"][data-active="true"]').waitFor({ state: 'attached', timeout: 5_000 });
  await stage.locator('[data-action="toggle-interact-mode"]').click();
  await page.waitForTimeout(350);
  await stage.locator('[data-action="toggle-interact-mode"]').click();

  // 4c. Verify DOM-only Safe-Zone HUD toggle (off -> 16:9 -> 9:16 -> 3:4) has pointer-events: none
  //     and verify toneMapping='none' with #FFFFFF background stays pure (255,255,255) in exported PNG even while HUD is ON!
  const szBtn = stage.locator('[data-action="toggle-safe-zone"]');
  assert.equal(await szBtn.getAttribute('data-safe-zone'), 'off');
  await szBtn.click();
  assert.equal(await szBtn.getAttribute('data-safe-zone'), '16:9');
  const hudPe = await stage.locator('[data-safe-zone-overlay="16:9"]').evaluate((el) => getComputedStyle(el).pointerEvents);
  assert.equal(hudPe, 'none', 'Safe-zone HUD must be non-interactive DOM (pointer-events: none)');
  await szBtn.click();
  assert.equal(await szBtn.getAttribute('data-safe-zone'), '9:16');
  await szBtn.click();
  assert.equal(await szBtn.getAttribute('data-safe-zone'), '3:4');

  // 4d. Verify Multi-Camera Switcher (save view as named camera + switch), Stratified Dope Sheet (timecode, ±1f step, Beats, Lock Cam @ T, Mute), and Asset Browser UI!
  await stage.locator('[data-action="open-camera-menu"]').click();
  await stage.locator('[data-camera-menu="true"]').waitFor({ state: 'visible', timeout: 5_000 });
  await stage.locator('[data-action="camera-name-input"]').fill('closeup');
  await stage.locator('[data-action="save-camera-preset"]').click();
  await stage.locator('[data-camera-option="closeup"]').waitFor({ state: 'visible', timeout: 5_000 });
  await stage.locator('[data-camera-option="closeup"]').click();
  assert.equal(await stage.locator('[data-action="open-camera-menu"]').getAttribute('data-active-camera'), 'closeup');

  // Expand Stratified Dope Sheet Timeline
  await stage.locator('[data-action="expand-timeline"]').click();
  await stage.locator('[data-dope-sheet="true"]').waitFor({ state: 'visible', timeout: 5_000 });
  const initialTc = await stage.locator('[data-timecode="true"]').innerText();
  assert.match(initialTc, /^\d{2}:\d{2}:\d{2}:\d{2}$/, `Expected HH:MM:SS:FF timecode, got ${initialTc}`);

  // Jump to frame 0, then step +1f -> frame input must become 1, timecode ends with :01!
  await stage.locator('[data-action="frame-number-input"]').fill('0');
  await stage.locator('[data-action="step-next-frame"]').click();
  assert.equal(await stage.locator('[data-action="frame-number-input"]').inputValue(), '1');
  assert.match(await stage.locator('[data-timecode="true"]').innerText(), /:01$/);
  await stage.locator('[data-action="step-prev-frame"]').click();
  assert.equal(await stage.locator('[data-action="frame-number-input"]').inputValue(), '0');

  // Add a Beat marker & Lock Camera @ T -> verify beat chip and grouped `__camera__` track rows appear!
  await stage.locator('[data-action="add-beat"]').click();
  await stage.locator('[data-beat-strip="true"] [data-beat-id]').first().waitFor({ state: 'visible', timeout: 5_000 });
  await stage.locator('[data-action="lock-camera-beat"]').click();
  await stage.locator('[data-track-group="__camera__"]').waitFor({ state: 'visible', timeout: 5_000 });
  const muteCamBtn = stage.locator('[data-track-mute="cam-pos"]');
  await muteCamBtn.waitFor({ state: 'visible', timeout: 5_000 });
  await muteCamBtn.click();
  await stage.locator('[data-action="collapse-timeline"]').click();
  await stage.locator('[data-dope-sheet="true"]').waitFor({ state: 'hidden', timeout: 5_000 });

  // Copy the imported GLB bytes under `characters/streamed-actor.glb` so Asset Browser insertion genuinely streams over `/workspace-assets/` (cache-cold)!
  const importedGlbEntry = [...files.entries()].find(([k]) => k.endsWith('.glb'));
  assert.ok(importedGlbEntry, 'Expected an imported GLB in workspace');
  files.set('characters/streamed-actor.glb', { ...importedGlbEntry[1] });

  // Open Workspace Asset Browser drawer, filter/locate `characters/streamed-actor.glb`, and one-click Insert to verify streaming `/workspace-assets/` fetch!
  await stage.locator('[data-action="toggle-assets-drawer"]').click();
  await stage.locator('[data-assets-panel="true"]').waitFor({ state: 'visible', timeout: 5_000 });
  const glbApplyBtn = stage.locator('[data-asset-apply="characters/streamed-actor.glb"]');
  await glbApplyBtn.waitFor({ state: 'visible', timeout: 5_000 });
  await glbApplyBtn.click();
  await stage.locator('[data-action="toggle-assets-drawer"]').click();
  // Verify the inserted GLB streamed over `/workspace-assets/` with HTTP 200 (zero Base64 JSON bloat)
  for (let i = 0; i < 40 && !streamedAssetHits.includes('characters/streamed-actor.glb'); i++) {
    await page.waitForTimeout(100);
  }
  assert.ok(
    streamedAssetHits.includes('characters/streamed-actor.glb'),
    `Existing workspace GLB should stream via workspaceAssetBase URL, hits=${JSON.stringify(streamedAssetHits)}`,
  );

  // Switch scene to #FFFFFF + toneMapping='none' + fog=null while 3:4 safe-zone HUD is active -> exported PNG corner must be pure (255,255,255) (no ACES grey shift and no HUD border!)
  await runtime.invoke({
    requestId: 'agent-patch-white',
    generation: 1,
    scope: { cwd: '/tmp/ws', workspaceId: 'ws-csp', sessionId: 'sess-csp' },
    kind: 'tool',
    action: 'patch',
    input: {
      background: '#ffffff',
      updateEnvironment: { preset: 'minimal', toneMapping: 'none', fog: null, floor: { enabled: false } },
    },
  });
  await page.waitForTimeout(2100);

  // 5. Open Export menu & click "导出高清 PNG" -> verify PNG download, pure white background, no safe-zone HUD baked in, AND workspace `.png` commit!
  await stage.locator('[data-action="open-export-menu"]').click();
  await stage.locator('[data-action="export-png"]').click();
  await page.waitForFunction(() => window.__downloads.length >= 1, undefined, { timeout: 15_000 });
  await stage.locator('.pi3d-export-overlay').waitFor({ state: 'hidden', timeout: 15_000 });
  const pngCheck = await page.evaluate(async () => {
    const d = window.__downloads[0];
    const corner = await window.__decodePngPixel(d.blob, 0.01, 0.01);
    return { type: d.type, size: d.size, corner };
  });
  assert.equal(pngCheck.type, 'image/png');
  assert.ok(pngCheck.size > 5_000, `Expected non-empty HD PNG, got ${pngCheck.size} bytes`);
  assert.deepEqual(pngCheck.corner, [255, 255, 255, 255], `toneMapping:'none' + #FFFFFF must export true white (255,255,255) without HUD overlay, got ${pngCheck.corner}`);
  assert.ok([...files.keys()].some((k) => k.endsWith('.png')), 'HD PNG should also be committed to workspace scenes/');

  // Turn Safe-Zone HUD back off
  await szBtn.click();
  assert.equal(await szBtn.getAttribute('data-safe-zone'), 'off');

  // 5b. Switch to `cinema` quality preset (AO + DoF + Bloom + Vignette) + add missing GLB -> verify cinema renders cleanly AND missing GLB shows explicit red error banner!
  await runtime.invoke({
    requestId: 'agent-patch-cinema-and-missing-glb',
    generation: 1,
    scope: { cwd: '/tmp/ws', workspaceId: 'ws-csp', sessionId: 'sess-csp' },
    kind: 'tool',
    action: 'patch',
    input: {
      background: '#0b1120',
      updateEnvironment: { preset: 'sunset', toneMapping: 'agx' },
      updateRender: {
        qualityPreset: 'cinema',
        ao: { enabled: true, intensity: 0.45, radius: 0.5 },
        dof: { enabled: true, focusDistance: 6, aperture: 0.02 },
        bloom: { enabled: true, threshold: 0.85, strength: 0.35, radius: 0.5 },
        grade: { vignette: 0.2 },
      },
      upsertObjects: [
        { id: 'missing-glb-node', name: 'Missing Asset', type: 'glb', geometry: { assetPath: 'scenes/missing-asset.glb' }, position: [0, 0, 0] },
      ],
    },
  });
  await stage.locator('[data-asset-error-banner="true"]').waitFor({ state: 'visible', timeout: 10_000 });
  const errBannerText = await stage.locator('[data-asset-error-banner="true"]').innerText();
  assert.match(errBannerText, /scenes\/missing-asset\.glb/, 'Asset error banner must name the failed GLB path');

  // Remove the missing GLB so video export runs cleanly
  await runtime.invoke({
    requestId: 'agent-patch-tl',
    generation: 1,
    scope: { cwd: '/tmp/ws', workspaceId: 'ws-csp', sessionId: 'sess-csp' },
    kind: 'tool',
    action: 'patch',
    input: {
      removeObjectIds: ['missing-glb-node'],
      setTimeline: { duration: 0.5, fps: 12, loop: true },
    },
  });
  await page.waitForTimeout(2100);
  await stage.locator('[data-action="open-export-menu"]').click();
  await stage.locator('[data-action="export-video"]').click();
  await page.waitForFunction(() => window.__downloads.length >= 2, undefined, { timeout: 30_000 });
  await stage.locator('.pi3d-export-overlay').waitFor({ state: 'hidden', timeout: 30_000 });
  const downloads = await page.evaluate(() => window.__downloads.map((d) => ({ name: d.name, size: d.size, type: d.type })));
  assert.ok(['video/mp4', 'video/webm'].includes(downloads[1].type), `Unexpected video mime: ${downloads[1].type}`);
  assert.ok(downloads[1].size > 1_000, `Expected non-empty video clip, got ${downloads[1].size} bytes`);
  assert.ok([...files.keys()].some((k) => k.endsWith('.mp4') || k.endsWith('.webm')), 'Video clip should be committed to workspace scenes/');

  const handoff = await runtime.invoke({
    requestId: 'agent-handoff-1',
    generation: 1,
    scope: { cwd: '/tmp/ws', workspaceId: 'ws-csp', sessionId: 'sess-csp' },
    kind: 'tool',
    action: 'video_handoff',
    input: { filmFolder: 'videos/browser-test' },
  });
  assert.equal(handoff.details.ready, true);
  assert.equal(handoff.details.headlessReady, true);
  assert.match(handoff.details.filmHtml, /<video src="assets\//);
  assert.match(handoff.details.filmSceneHtml, /stage-engine\.js/);

  // Close main stage page before launching direct `.glb` file-tab & standalone stage-engine.js checks so SwiftShader has full headroom
  await page.close();

  // 6b. Direct `.glb` file-tab mount verification under strict HOSTED_FRAME_CSP (clicking a `.glb` in file tree)
  const glbPage = await context.newPage();
  glbPage.on('request', (req) => {
    const u = req.url();
    if (!u.startsWith(baseUrl) && !u.startsWith('data:') && !u.startsWith('blob:')) {
      externalRequests.push(u);
    }
  });
  glbPage.on('pageerror', (err) => pageErrors.push(`glbPage: ${err.message}`));
  glbPage.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(`glbPage: ${msg.text()}`);
  });
  const glbHitsBefore = streamedAssetHits.filter((p) => p === 'characters/streamed-actor.glb').length;
  await glbPage.goto(`${baseUrl}/host.html`);
  await glbPage.evaluate(() =>
    window.__mountFrame('stage', 'editor', 'mount-glb-file-1', {
      contentId: 'file:characters/streamed-actor.glb',
      filePath: 'characters/streamed-actor.glb',
      title: 'streamed-actor.glb',
    }),
  );
  const glbStage = glbPage.frameLocator('#stage');
  await glbStage.locator('.pi3d-root[data-object-count="1"]').waitFor({ state: 'visible', timeout: 15_000 });
  const glbTitle = (await glbStage.locator('.pi3d-title-trigger').innerText()).trim();
  assert.equal(glbTitle, 'streamed-actor', `GLB preview tab should display model stem title, got "${glbTitle}"`);
  for (let i = 0; i < 40 && streamedAssetHits.filter((p) => p === 'characters/streamed-actor.glb').length <= glbHitsBefore; i++) {
    await glbPage.waitForTimeout(100);
  }
  assert.ok(
    streamedAssetHits.filter((p) => p === 'characters/streamed-actor.glb').length > glbHitsBefore,
    'Opening a `.glb` file tab should stream the `.glb` asset cleanly into Stage3DEngine',
  );
  assert.equal(await glbStage.locator('[data-asset-error-banner="true"]').count(), 0, 'GLB preview must load with zero asset errors');
  await glbPage.close();

  // 7. Standalone offline `dist/stage-engine.js` verification under strict HOSTED_FRAME_CSP!
  const enginePage = await context.newPage();
  enginePage.on('request', (req) => {
    const u = req.url();
    if (!u.startsWith(baseUrl) && !u.startsWith('data:') && !u.startsWith('blob:')) {
      externalRequests.push(u);
    }
  });
  enginePage.on('pageerror', (err) => pageErrors.push(`enginePage: ${err.message}`));
  enginePage.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(`enginePage: ${msg.text()}`);
  });
  await enginePage.goto(`${baseUrl}/engine-test.html`);
  await enginePage.waitForFunction(() => Boolean(window.__engineResult), undefined, { timeout: 15_000 });
  const engineRes = await enginePage.evaluate(() => window.__engineResult);
  assert.deepEqual(engineRes.whiteCorner, [255, 255, 255, 255], `Standalone stage-engine.js toneMapping:'none' must stay (255,255,255), got ${engineRes.whiteCorner}`);
  assert.equal(engineRes.cinemaCenter[3], 255, 'Standalone stage-engine.js cinema render must produce opaque frame');
  assert.ok(engineRes.cinemaCenter[0] + engineRes.cinemaCenter[1] + engineRes.cinemaCenter[2] > 40, 'Cinema frame center must render visible shaded hero geometry');
  await enginePage.close();

  assert.deepEqual(externalRequests, [], `External network requests forbidden by CSP: ${externalRequests.join(', ')}`);
  assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join('; ')}`);
  assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join('; ')}`);

  console.log(`CSP browser test passed (HD PNG: ${downloads[0].size} bytes, Video ${downloads[1].type}: ${downloads[1].size} bytes, standalone stage-engine.js verified, 0 external requests, 0 CSP/console errors)`);
} finally {
  await browser.close();
  await runtime.dispose();
  server.close();
}
