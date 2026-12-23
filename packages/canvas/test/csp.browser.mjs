/**
 * Real Chromium browser verification for `@chengzhiyi/pi-canvas` under the exact
 * pi-webapp `HOSTED_FRAME_CSP` policy.
 * Verifies:
 *  - Controlled `dist/resources.json` SHA-256 & byte integrity
 *  - Zero CSP violations, zero console/page errors, zero external network requests
 *  - Hosted v2 MessagePort handshake (headless controller isolation + workspace mount)
 *  - Neutral blank initial canvas + Rename + Open `.canvas` via `workspace.list`
 *  - Four-Gate Storyboard Studio: Gate 1 budget warning (>150 lines), per-card Pass/Revise + note persistence,
 *    9:16 safe-zone overlay geometry, Send Revise Notes to Agent, Gate 3 Animatic playback, Gate 4 structured handoff
 *  - `safeAreaInsets` bottom lift, `canvas:` panelAlias stripping, `Mod+J` -> `toggleComposer`, click -> `pointerActivity`
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HOSTED_FRAME_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'";

const resourcesManifest = JSON.parse(await readFile(join(ROOT, 'dist/resources.json'), 'utf8'));
assert.equal(resourcesManifest.version, 1);

const resources = new Map();
for (const entry of resourcesManifest.files) {
  const bytes = await readFile(join(ROOT, entry.path));
  assert.equal(bytes.length, entry.bytes, `Byte size mismatch for ${entry.path}`);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256, `Hash mismatch for ${entry.path}`);
  resources.set(`/${entry.path.slice(2)}`, { ...entry, bytes });
}

const { createRuntime } = await import(new URL('../dist/runtime.js', import.meta.url).href);

const states = new Map();
const workspaceFiles = new Map();
const seedCanvasDoc = JSON.stringify(
  {
    nodes: [
      { id: 'loaded-1', type: 'text', x: 80, y: 80, width: 260, height: 140, text: '### Loaded Board\nOpened from workspace.' },
    ],
    edges: [],
    'x-pi': { version: 1, title: 'Saved Workspace Board', template: 'blank' },
  },
  null,
  2,
);
workspaceFiles.set('canvases/saved-board.canvas', {
  text: seedCanvasDoc,
  hash: createHash('sha256').update(Buffer.from(seedCanvasDoc, 'utf8')).digest('hex'),
});

// 1x1 valid transparent PNG for testing image media card (workspaceAssetBase & read_asset fallback)
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const TINY_PNG_BUF = Buffer.from(TINY_PNG_BASE64, 'base64');
workspaceFiles.set('canvases/shot1.png', {
  base64: TINY_PNG_BASE64,
  hash: createHash('sha256').update(TINY_PNG_BUF).digest('hex'),
});
workspaceFiles.set('canvases/fallback.png', {
  base64: TINY_PNG_BASE64,
  hash: createHash('sha256').update(TINY_PNG_BUF).digest('hex'),
});

const broker = {
  async call(method, input) {
    if (method === 'state.read') {
      const rec = states.get(input.key);
      return rec ? structuredClone(rec) : null;
    }
    if (method === 'state.compareAndSwap') {
      const cur = states.get(input.key);
      if ((cur?.revision ?? 0) !== input.expectedRevision) {
        throw Object.assign(new Error('revision_conflict'), { status: 409 });
      }
      const next = { revision: input.expectedRevision + 1, schema: input.schema, value: structuredClone(input.value) };
      states.set(input.key, next);
      return structuredClone(next);
    }
    if (method === 'workspace.read') {
      const item = workspaceFiles.get(input.path);
      if (!item) return null;
      return item.base64 !== undefined
        ? { base64: item.base64, bytes: Buffer.from(item.base64, 'base64').length, hash: item.hash }
        : { text: item.text ?? '', hash: item.hash };
    }
    if (method === 'workspace.commit') {
      const buf =
        typeof input.base64 === 'string'
          ? Buffer.from(input.base64, 'base64')
          : Buffer.from(String(input.text ?? ''), 'utf8');
      const hash = createHash('sha256').update(buf).digest('hex');
      workspaceFiles.set(
        input.path,
        typeof input.base64 === 'string' ? { base64: input.base64, hash } : { text: String(input.text ?? ''), hash },
      );
      return { hash };
    }
    if (method === 'workspace.list') {
      const entries = [];
      for (const path of workspaceFiles.keys()) {
        entries.push({ path, name: path.split('/').pop(), kind: 'file' });
      }
      return { entries, truncated: false };
    }
    throw new Error(`Unexpected broker call: ${method}`);
  },
};

const scope = { cwd: ROOT, workspaceId: 'csp-canvas-ws', sessionId: 'csp-canvas-session' };
const runtime = await createRuntime({ pluginId: '@chengzhiyi/pi-canvas', version: '0.1.0', generation: 1, broker });

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/') {
    res.setHeader('Content-Type', 'text/html');
    res.end(
      '<!doctype html><html><body style="margin:0"><iframe id="ctrl-frame" style="width:0;height:0;border:0"></iframe><iframe id="host-frame" style="width:1360px;height:860px;border:0"></iframe></body></html>',
    );
    return;
  }
  if (url.pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (url.pathname.startsWith('/workspace-assets/')) {
    const rel = decodeURIComponent(url.pathname.slice('/workspace-assets/'.length));
    const item = workspaceFiles.get(rel);
    if (!item || !item.base64) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(Buffer.from(item.base64, 'base64'));
    return;
  }
  res.setHeader('Content-Security-Policy', HOSTED_FRAME_CSP);
  const file = resources.get(url.pathname);
  if (!file) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.setHeader('Content-Type', file.mime);
  res.end(file.bytes);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const origin = `http://127.0.0.1:${port}`;

async function launchBrowser() {
  try {
    return await chromium.launch({
      headless: true,
      ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
        ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
        : {}),
    });
  } catch (error) {
    if (!process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH && String(error?.message ?? '').includes("Executable doesn't exist")) {
      return await chromium.launch({ headless: true, channel: 'chrome' });
    }
    throw error;
  }
}

const browser = await launchBrowser();
const cspViolations = [];
const pageErrors = [];
const externalRequests = [];
const composerDrafts = [];
const hostEvents = { toggleComposer: 0, pointerActivity: 0 };
let activeCanvasId = null;

try {
  const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
  const page = await context.newPage();

  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      if (/Content Security Policy/i.test(text)) cspViolations.push(text);
      else pageErrors.push(`console.error: ${text}`);
    }
  });
  page.on('request', (req) => {
    const reqUrl = req.url();
    if (!reqUrl.startsWith(origin) && !reqUrl.startsWith('data:') && !reqUrl.startsWith('blob:')) {
      externalRequests.push(reqUrl);
    }
  });

  await page.exposeFunction('__hostInvokeAction', async (action, input) => {
    const res = await runtime.invoke({
      requestId: `canvas-${Date.now()}-${Math.random()}`,
      generation: 1,
      scope,
      kind: 'action',
      action,
      input: input ?? {},
    });
    if (res?.canvas?.id) activeCanvasId = res.canvas.id;
    return res;
  });

  await page.exposeFunction('__hostFillComposer', async (text) => {
    composerDrafts.push(text);
  });

  await page.exposeFunction('__hostEvent', async (name) => {
    if (name === 'toggleComposer') hostEvents.toggleComposer += 1;
    if (name === 'pointerActivity') hostEvents.pointerActivity += 1;
  });

  await page.goto(origin);

  await page.evaluate(async (baseOrigin) => {
    window.__mountCanvasFrame = async (iframeId, mountPayload, mountId) => {
      const iframe = document.getElementById(iframeId);
      iframe.src = `${baseOrigin}/dist/frame.html?parentOrigin=${encodeURIComponent(baseOrigin)}&pluginId=%40chengzhiyi%2Fpi-canvas&generation=1&mountId=${mountId}`;
      await new Promise((resolve) => iframe.addEventListener('load', resolve, { once: true }));

      // Track Blob URL lifecycle inside the iframe to verify zero URL.createObjectURL leaks
      const win = iframe.contentWindow;
      win.__blobTracker = { created: [], revoked: [] };
      const origCreate = win.URL.createObjectURL.bind(win.URL);
      const origRevoke = win.URL.revokeObjectURL.bind(win.URL);
      win.URL.createObjectURL = (obj) => {
        const u = origCreate(obj);
        win.__blobTracker.created.push(u);
        return u;
      };
      win.URL.revokeObjectURL = (u) => {
        win.__blobTracker.revoked.push(u);
        return origRevoke(u);
      };

      const channel = new MessageChannel();
      const pending = new Map();
      let seq = 0;

      const rpc = (method, input) =>
        new Promise((resolve, reject) => {
          const id = `host-${mountId}-${++seq}`;
          pending.set(id, { resolve, reject });
          channel.port1.postMessage({ type: 'request', id, method, input });
        });

      channel.port1.onmessage = async ({ data }) => {
        if (data?.type === 'response') {
          const waiter = pending.get(data.id);
          if (!waiter) return;
          pending.delete(data.id);
          if (data.ok) waiter.resolve(data.value);
          else waiter.reject(new Error(data.error?.message ?? 'RPC failed'));
          return;
        }
        if (data?.type !== 'request') return;
        try {
          let value = null;
          if (data.method === 'action') {
            value = await window.__hostInvokeAction(data.input.action, data.input.input);
          } else if (data.method === 'fillComposer' || data.method === 'sendMessage') {
            await window.__hostFillComposer(data.input.text);
          } else if (data.method === 'toggleComposer' || data.method === 'pointerActivity') {
            await window.__hostEvent(data.method);
          }
          channel.port1.postMessage({ type: 'response', id: data.id, ok: true, value });
        } catch (err) {
          channel.port1.postMessage({
            type: 'response',
            id: data.id,
            ok: false,
            error: { code: 'host_error', message: err.message },
          });
        }
      };
      channel.port1.start();

      iframe.contentWindow.postMessage(
        { type: 'pi:hosted:connect', protocol: 1, pluginId: '@chengzhiyi/pi-canvas', generation: 1, mountId },
        baseOrigin,
        [channel.port2],
      );

      const contrib = await rpc('initialize', mountPayload);
      if (!contrib?.panelAlias?.prefix) throw new Error('Missing contribution');
      return rpc;
    };

    window.__ctrlRpc = await window.__mountCanvasFrame(
      'ctrl-frame',
      { kind: 'controller', sessionId: 'csp-canvas-session', locale: 'en', theme: 'light' },
      'm-ctrl',
    );
    window.__frameRpc = await window.__mountCanvasFrame(
      'host-frame',
      {
        kind: 'workspace',
        sessionId: 'csp-canvas-session',
        locale: 'en',
        theme: 'light',
        visible: true,
        safeAreaInsets: { bottom: 84 },
        workspaceAssetBase: `${baseOrigin}/workspace-assets/`,
      },
      'm-ws',
    );
  }, origin);

  // 1. Controller stays empty, workspace opens as a clean neutral blank canvas
  assert.equal(await page.frameLocator('#ctrl-frame').locator('[data-testid="canvas-shell"]').count(), 0);
  const frame = page.frameLocator('#host-frame');
  await frame.getByTestId('canvas-empty-hint').waitFor({ state: 'visible' });
  const initialTitle = await frame.getByTestId('canvas-select').locator('option').first().textContent();
  assert.equal(initialTitle, 'Untitled Canvas');

  // Verify safeAreaInsets propagated to --pc-safe-bottom
  const safeBottom = await page.evaluate(() => {
    const iframe = document.getElementById('host-frame');
    return iframe?.contentDocument?.documentElement?.style.getPropertyValue('--pc-safe-bottom');
  });
  assert.equal(safeBottom, '84px');

  // 2. Load Four-Gate Storyboard Studio template via left studio rail template popover
  await frame.getByTestId('new-canvas-menu-btn').click();
  await frame.getByTestId('new-tpl-storyboard').click();
  await frame.getByTestId('four-gate-bar').waitFor({ state: 'visible' });
  const storyboardCanvasId = activeCanvasId;
  assert.ok(storyboardCanvasId, 'Expected storyboard canvasId');

  // Verify initial Gate 1 budget is NOT exceeded
  assert.equal(await frame.getByTestId('gate1-budget').getAttribute('data-over-budget'), 'false');

  // 3. Verify 9:16 safe-zone overlay toggle & central geometry (x in [34.17%, 65.83%])
  await frame.getByTestId('safe-zone-btn-sb-shot-1').click();
  await frame.getByTestId('safe-zone-overlay-sb-shot-1').waitFor({ state: 'visible' });
  const safeZoneGeom = await frame.getByTestId('safe-zone-overlay-sb-shot-1').evaluate((el) => {
    const outer = el.getBoundingClientRect();
    const core = el.querySelector('.pc-safe-zone-core').getBoundingClientRect();
    return {
      leftRatio: (core.left - outer.left) / outer.width,
      rightRatio: (core.right - outer.left) / outer.width,
    };
  });
  assert.ok(Math.abs(safeZoneGeom.leftRatio - 0.3417) < 0.02, `Unexpected 9:16 left ratio: ${safeZoneGeom.leftRatio}`);
  assert.ok(Math.abs(safeZoneGeom.rightRatio - 0.6583) < 0.02, `Unexpected 9:16 right ratio: ${safeZoneGeom.rightRatio}`);

  // 4. Mark sb-shot-1 Pass and sb-shot-2 Revise with inline revision note -> persist to .canvas
  await frame.getByTestId('gate-pass-sb-shot-1').click();
  await frame.getByTestId('gate-revise-sb-shot-2').click();
  await frame.getByTestId('gate-note-input-sb-shot-2').fill('Keep focal subject inside 9:16 safe zone');
  await frame.getByTestId('gate-note-input-sb-shot-2').blur();

  // Wait for Gate 2 counts & Send Revise Notes button
  await frame.getByTestId('send-revise-notes-btn').waitFor({ state: 'visible' });
  const gate2Text = await frame.getByTestId('gate2-counts').textContent();
  assert.match(gate2Text ?? '', /1✓/);
  assert.match(gate2Text ?? '', /1✎/);

  // Save .canvas and verify gateReview persisted to disk JSON Canvas
  await frame.getByTestId('save-canvas-btn').click();
  await page.waitForTimeout(300);
  const savedCanvasEntry = [...workspaceFiles.entries()].find(([k]) => k.endsWith('.canvas') && k !== 'canvases/saved-board.canvas');
  assert.ok(savedCanvasEntry, 'Expected storyboard .canvas file saved to workspace');
  const savedDoc = JSON.parse(savedCanvasEntry[1].text);
  const savedShot1 = savedDoc.nodes.find((n) => n.id === 'sb-shot-1');
  const savedShot2 = savedDoc.nodes.find((n) => n.id === 'sb-shot-2');
  assert.equal(savedShot1['x-pi'].gateReview.status, 'pass');
  assert.equal(savedShot2['x-pi'].gateReview.status, 'revise');
  assert.equal(savedShot2['x-pi'].gateReview.note, 'Keep focal subject inside 9:16 safe zone');

  // 5. Click "Send Revise Notes to Agent" -> verify structured composer draft with nodeId, note, and upstream IDs
  await frame.getByTestId('send-revise-notes-btn').click();
  for (let i = 0; i < 20 && composerDrafts.length < 1; i += 1) await page.waitForTimeout(50);
  assert.match(composerDrafts[0], /sb-shot-2/);
  assert.match(composerDrafts[0], /Keep focal subject inside 9:16 safe zone/);
  assert.match(composerDrafts[0], /sb-script/);
  assert.match(composerDrafts[0], /sb-character/);

  // 6. Trigger Gate 1 budget warning (>150 lines) + add a file image card (testing workspaceAssetBase)
  const overBudgetScript = Array.from({ length: 160 }, (_, i) => `Beat line ${i + 1}`).join('\n');
  await runtime.invoke({
    requestId: 'agent-budget-and-img',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'patch',
    input: {
      canvasId: storyboardCanvasId,
      note: 'Expand script & attach rendered frame',
      upsertNodes: [
        { id: 'sb-script', type: 'text', text: overBudgetScript, 'x-pi': { locked: false, gate: 1, role: 'script' } },
        {
          id: 'shot-img-1',
          type: 'file',
          file: 'canvases/shot1.png',
          x: 465,
          y: 360,
          width: 240,
          height: 180,
          'x-pi': { title: 'Shot 1 Still', role: 'shot', gate: 2, gateReview: { status: 'pass', durationSec: 2, caption: 'Rendered PNG frame' } },
        },
        {
          id: 'shot-img-fallback',
          type: 'file',
          file: 'canvases/fallback.png',
          x: 745,
          y: 360,
          width: 240,
          height: 180,
          'x-pi': { title: 'Fallback Still', role: 'shot', gate: 2, gateReview: { status: 'pending', durationSec: 2 } },
        },
      ],
    },
  });
  // Since sb-script was locked in template, unlock via human action or patch directly to verify over-budget indicator:
  const curDraftRes = await runtime.invoke({
    requestId: 'get-for-budget',
    generation: 1,
    scope,
    kind: 'action',
    action: 'get',
    input: { canvasId: storyboardCanvasId },
  });
  const mutatedDoc = structuredClone(curDraftRes.canvas.document);
  const scriptNode = mutatedDoc.nodes.find((n) => n.id === 'sb-script');
  scriptNode.text = overBudgetScript;
  await runtime.invoke({
    requestId: 'sync-over-budget',
    generation: 1,
    scope,
    kind: 'action',
    action: 'sync',
    input: { canvasId: storyboardCanvasId, document: mutatedDoc },
  });

  // Trigger host update with `canvas:` panelAlias prefix -> verifies alias stripping AND reloads over-budget script + image cards
  await page.evaluate((id) => window.__frameRpc('update', { kind: 'editor', contentId: `canvas:${id}` }), storyboardCanvasId);
  await frame.locator('[data-testid="gate1-budget"][data-over-budget="true"]').waitFor({ state: 'visible', timeout: 6000 });
  await frame.locator('[data-node-id="shot-img-1"] img.pc-media-img').waitFor({ state: 'visible', timeout: 6000 });
  const shot1Src = await frame.locator('[data-node-id="shot-img-1"] img.pc-media-img').getAttribute('src');
  assert.ok(shot1Src?.startsWith(`${origin}/workspace-assets/`), `Expected workspaceAssetBase streaming URL, got ${shot1Src}`);

  // Simulate older host without workspaceAssetBase -> verifies seamless fallback to read_asset Blob URLs
  await page.evaluate(() => window.__frameRpc('update', { workspaceAssetBase: '' }));
  await page.waitForFunction(
    () => {
      const iframe = document.getElementById('host-frame');
      const img = iframe?.contentDocument?.querySelector('[data-node-id="shot-img-fallback"] img.pc-media-img');
      return !!img?.getAttribute('src')?.startsWith('blob:');
    },
    null,
    { timeout: 6000 },
  );

  // 7. Gate 3 Animatic Overlay Player: open, step across shots in order, toggle play/pause, close
  await frame.getByTestId('open-animatic-btn').click();
  await frame.getByTestId('animatic-overlay').waitFor({ state: 'visible' });
  const firstCounter = await frame.getByTestId('animatic-counter').textContent();
  assert.match(firstCounter ?? '', /^1 \//);
  const caption1 = await frame.getByTestId('animatic-caption').textContent();
  assert.ok((caption1 ?? '').length > 5);
  await frame.getByTestId('animatic-next-btn').click();
  const secondCounter = await frame.getByTestId('animatic-counter').textContent();
  assert.match(secondCounter ?? '', /^2 \//);
  await frame.getByTestId('animatic-play-btn').click();
  await page.waitForTimeout(150);
  await frame.getByTestId('animatic-play-btn').click();
  await frame.getByTestId('animatic-close-btn').click();
  await frame.getByTestId('animatic-overlay').waitFor({ state: 'hidden' });

  // 8. Gate 4 Structured Video Handoff
  await frame.getByTestId('gate4-handoff-btn').click();
  for (let i = 0; i < 20 && composerDrafts.length < 2; i += 1) await page.waitForTimeout(50);
  assert.match(composerDrafts[1], /```json/);
  assert.match(composerDrafts[1], /canvases\/shot1\.png/);

  // 9. Rename Canvas & Open `.canvas` via top-left document pill overflow menu
  await frame.getByTestId('doc-more-btn').click();
  await frame.getByTestId('rename-canvas-btn').click();
  await frame.getByTestId('rename-canvas-input').fill('Director Cut v1');
  await frame.getByTestId('confirm-rename-canvas-btn').click();
  await frame.getByTestId('rename-canvas-modal').waitFor({ state: 'hidden' });

  await frame.getByTestId('doc-more-btn').click();
  await frame.getByTestId('open-canvas-btn').click();
  await frame.getByTestId('open-canvas-modal').waitFor({ state: 'visible' });
  await frame.locator('[data-testid="ws-canvas-file-item"][data-path="canvases/saved-board.canvas"]').click();
  await frame.getByTestId('open-canvas-modal').waitFor({ state: 'hidden' });
  await frame.locator('[data-node-id="loaded-1"]').waitFor({ state: 'visible', timeout: 5000 });
  await page.waitForTimeout(300);

  // Verify left floating studio rail does not occlude the opened card
  const railBox = await frame.locator('.pc-studio-rail').boundingBox();
  const cardBox = await frame.locator('[data-node-id="loaded-1"]').boundingBox();
  assert.ok(railBox && cardBox, 'Expected visible studio rail and loaded card');
  assert.ok(
    cardBox.x >= railBox.x + railBox.width,
    `Opened card (${cardBox.x}) must not be occluded by left studio rail (right=${railBox.x + railBox.width})`,
  );

  // Verify every created Blob URL was cleanly revoked on card unmount (zero memory leaks!)
  const blobStats = await page.evaluate(() => {
    const tracker = document.getElementById('host-frame')?.contentWindow?.__blobTracker;
    return {
      created: tracker?.created?.length ?? 0,
      revoked: tracker?.revoked?.length ?? 0,
      unrevoked: (tracker?.created ?? []).filter((u) => !(tracker?.revoked ?? []).includes(u)),
    };
  });
  assert.ok(blobStats.created >= 1, 'Expected at least 1 Blob URL created via read_asset fallback');
  assert.deepEqual(blobStats.unrevoked, [], `Leaked Blob URLs: ${blobStats.unrevoked.join(', ')}`);

  // 10. Forward Mod+J -> toggleComposer and canvas clicks -> pointerActivity
  await frame.getByTestId('canvas-shell').click({ position: { x: 20, y: 20 } });
  await frame.getByTestId('canvas-select').press('Control+j');
  for (let i = 0; i < 20 && (hostEvents.toggleComposer === 0 || hostEvents.pointerActivity === 0); i += 1) {
    await page.waitForTimeout(50);
  }
  assert.ok(hostEvents.toggleComposer >= 1, 'Expected Mod+J to forward toggleComposer');
  assert.ok(hostEvents.pointerActivity >= 1, 'Expected clicks to forward pointerActivity');

  // 11. Flush & dispose cleanly
  const flushed = await page.evaluate(() => window.__frameRpc('flush'));
  assert.deepEqual(flushed, { dirty: false, busy: false });
  await page.evaluate(() => window.__frameRpc('dispose'));
  await page.evaluate(() => window.__ctrlRpc('dispose'));

  assert.deepEqual(cspViolations, [], `CSP violations: ${cspViolations.join('; ')}`);
  assert.deepEqual(externalRequests, [], `External network requests: ${externalRequests.join(', ')}`);
  assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join('; ')}`);

  console.log('CSP browser E2E passed for @chengzhiyi/pi-canvas: zero CSP violations, zero external requests, Four-Gate Storyboard Studio verified.');
} finally {
  await browser.close();
  await runtime.dispose?.();
  server.close();
}
