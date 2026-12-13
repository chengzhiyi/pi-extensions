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
      throw new Error(`Unexpected broker call: ${method}`);
    },
  },
});

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.pathname === '/host.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body style="margin:0;width:100vw;height:100vh;overflow:hidden">
      <iframe id="stage" style="width:100%;height:100%;border:0"></iframe>
      <iframe id="ctrl" style="width:0;height:0;border:0"></iframe>
      <script>
        window.__downloads = [];
        window.__mountFrame = async (iframeId, kind, mountId) => {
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
                  if (!r.ok) throw new Error(j.error || 'Action failed');
                  value = j.value;
                } else if (data.method === 'downloadFile') {
                  window.__downloads.push({ name: data.input.name, size: data.input.blob.size, type: data.input.blob.type });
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
          await call('initialize', { kind, sessionId: 'sess-csp', locale: 'zh', theme: 'dark', contentId: kind === 'workspace' ? 'workspace-panel-ignored' : undefined, hostUi: { downloadFile: true } });
        };
      </script>
    </body></html>`);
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
      res.end(JSON.stringify({ value }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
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

const browser = await chromium.launch({
  headless: true,
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});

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
    if (msg.type() === 'error') consoleErrors.push(msg.text());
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
  await stage.locator('.pi3d-root[data-object-count="1"]').waitFor({ state: 'attached', timeout: 10_000 });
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

  // 5. Open Export menu & click "导出高清 PNG" -> verify PNG download AND workspace `.png` commit!
  await stage.locator('[data-action="open-export-menu"]').click();
  await stage.locator('[data-action="export-png"]').click();
  await page.waitForFunction(() => window.__downloads.length >= 1, undefined, { timeout: 15_000 });
  await stage.locator('.pi3d-export-overlay').waitFor({ state: 'hidden', timeout: 15_000 });
  const downloadsAfterPng = await page.evaluate(() => window.__downloads);
  assert.equal(downloadsAfterPng[0].type, 'image/png');
  assert.ok(downloadsAfterPng[0].size > 5_000, `Expected non-empty HD PNG, got ${downloadsAfterPng[0].size} bytes`);
  assert.ok([...files.keys()].some((k) => k.endsWith('.png')), 'HD PNG should also be committed to workspace scenes/');

  // 6. Shorten timeline to 0.5s @ 12fps and click "导出视频 (pi-video)" -> verify real video clip + `scene3d_video_handoff`
  await runtime.invoke({
    requestId: 'agent-patch-tl',
    generation: 1,
    scope: { cwd: '/tmp/ws', workspaceId: 'ws-csp', sessionId: 'sess-csp' },
    kind: 'tool',
    action: 'patch',
    input: { setTimeline: { duration: 0.5, fps: 12, loop: true } },
  });
  await page.waitForTimeout(2100);
  await stage.locator('[data-action="open-export-menu"]').click();
  await stage.locator('[data-action="export-video"]').click();
  await page.waitForFunction(() => window.__downloads.length >= 2, undefined, { timeout: 30_000 });
  await stage.locator('.pi3d-export-overlay').waitFor({ state: 'hidden', timeout: 30_000 });
  const downloads = await page.evaluate(() => window.__downloads);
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
  assert.match(handoff.details.filmHtml, /<video src="assets\//);

  assert.deepEqual(externalRequests, [], `External network requests forbidden by CSP: ${externalRequests.join(', ')}`);
  assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join('; ')}`);
  assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join('; ')}`);

  console.log(`CSP browser test passed (HD PNG: ${downloads[0].size} bytes, Video ${downloads[1].type}: ${downloads[1].size} bytes, 0 external requests, 0 CSP/console errors)`);
} finally {
  await browser.close();
  await runtime.dispose();
  server.close();
}
