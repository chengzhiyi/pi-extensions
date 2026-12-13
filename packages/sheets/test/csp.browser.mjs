/**
 * Real Chromium browser verification for @chengzhiyi/pi-sheets under the exact
 * pi-webapp HOSTED_FRAME_CSP policy.
 * Verifies:
 *  - Zero CSP violations and zero external network requests
 *  - Univer Sheets canvas renders and evaluates live formulas (=B2*C2, =SUM(D2:D4))
 *  - Hosted v2 MessagePort handshake (initialize, action, flush, dispose)
 *  - Human cell edit locks the edited coordinate
 *  - Agent sheet_patch targeting a locked cell queues a conflict proposal without overwriting
 *  - Clicking "Apply non-conflicting changes" merges safe updates while preserving human edits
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
  "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; img-src 'self' data: blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'";

const resourcesManifest = JSON.parse(await readFile(join(ROOT, 'dist/resources.json'), 'utf8'));
assert.equal(resourcesManifest.version, 1);

const resources = new Map();
for (const entry of resourcesManifest.files) {
  const bytes = await readFile(join(ROOT, entry.path));
  assert.equal(bytes.length, entry.bytes, `Byte size mismatch for ${entry.path}`);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256, `Hash mismatch for ${entry.path}`);
  resources.set(`/${entry.path.slice(2)}`, { ...entry, bytes });
}

// Instantiate the real built Node runtime in-process to handle frame actions and Agent tool calls
const { createRuntime } = await import(new URL('../dist/runtime.js', import.meta.url).href);
const stateStore = new Map();
const workspaceFiles = new Map();
const broker = {
  async call(method, input) {
    if (method === 'state.read') {
      return structuredClone(stateStore.get(input.key) ?? null);
    }
    if (method === 'state.compareAndSwap') {
      const existing = stateStore.get(input.key);
      const currentRev = existing?.revision ?? 0;
      if (input.expectedRevision !== currentRev) {
        throw Object.assign(new Error('CAS conflict'), { status: 409 });
      }
      const next = { revision: currentRev + 1, schema: input.schema, value: structuredClone(input.value) };
      stateStore.set(input.key, next);
      return structuredClone(next);
    }
    if (method === 'workspace.read') {
      const file = workspaceFiles.get(input.path);
      return file ? structuredClone(file) : null;
    }
    if (method === 'workspace.commit') {
      const bytes = input.base64 ? Buffer.from(input.base64, 'base64') : Buffer.from(input.content ?? '', 'utf8');
      const hash = createHash('sha256').update(bytes).digest('hex');
      workspaceFiles.set(input.path, {
        path: input.path,
        base64: input.base64,
        content: input.content,
        hash,
      });
      return { path: input.path, hash };
    }
    throw new Error(`Unexpected broker call: ${method}`);
  },
};

const scope = { cwd: ROOT, workspaceId: 'csp-ws', sessionId: 'csp-session' };
const runtime = await createRuntime({ pluginId: 'sheets', version: '0.1.0', generation: 1, broker });

// Start with an empty session so workspace mount (contentId="workspace") is verified before any workbook exists.
let docId = null;

const served = new Set();
const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/') {
    res.setHeader('Content-Type', 'text/html');
    res.end(
      '<!doctype html><html><body style="margin:0"><iframe id="host-frame" style="width:1280px;height:860px;border:0"></iframe></body></html>',
    );
    return;
  }
  if (url.pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  res.setHeader('Content-Security-Policy', HOSTED_FRAME_CSP);
  const file = resources.get(url.pathname);
  if (!file) {
    console.error(`404 asset request: ${url.pathname}`);
    res.writeHead(404);
    res.end();
    return;
  }
  served.add(url.pathname);
  res.setHeader('Content-Type', file.mime);
  res.end(file.bytes);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
const origin = `http://127.0.0.1:${address.port}`;

async function launchBrowser() {
  try {
    return await chromium.launch({ headless: true });
  } catch (error) {
    if (String(error?.message ?? '').includes("Executable doesn't exist")) {
      return await chromium.launch({ headless: true, channel: 'chrome' });
    }
    throw error;
  }
}

const browser = await launchBrowser();
const cspViolations = [];
const pageErrors = [];
const consoleErrors = [];
const externalRequests = [];

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('request', (req) => {
    const u = req.url();
    if (!u.startsWith(origin) && !u.startsWith('blob:') && !u.startsWith('data:')) {
      externalRequests.push(u);
    }
  });

  await page.exposeFunction('__recordCspViolation', (v) => cspViolations.push(v));
  await page.exposeFunction('__invokeRuntimeAction', async (actionName, input) => {
    return runtime.invoke({
      requestId: `frame-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      generation: 1,
      scope,
      kind: 'action',
      action: actionName,
      input,
    });
  });

  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      globalThis.__recordCspViolation?.({
        directive: e.effectiveDirective || e.violatedDirective,
        blockedURI: e.blockedURI,
        sourceFile: e.sourceFile,
        lineNumber: e.lineNumber,
      });
    });
  });

  await page.goto(origin);
  await page.evaluate(
    ({ originUrl, targetDocId }) => {
      window.__received = [];
      window.__rpcPort = null;
      const iframe = document.getElementById('host-frame');
      iframe.onload = () => {
        const channel = new MessageChannel();
        window.__rpcPort = channel.port1;
        channel.port1.onmessage = async (event) => {
          const msg = event.data;
          window.__received.push(msg);
          if (msg.type !== 'request') return;
          try {
            let value = null;
            if (msg.method === 'action') {
              value = await window.__invokeRuntimeAction(msg.input.action, msg.input.input ?? {});
            } else if (msg.method === 'changed' || msg.method === 'notify') {
              value = null;
            }
            channel.port1.postMessage({ type: 'response', id: msg.id, ok: true, value });
          } catch (error) {
            channel.port1.postMessage({
              type: 'response',
              id: msg.id,
              ok: false,
              error: { code: 'action_error', message: error?.message ?? String(error) },
            });
          }
        };
        channel.port1.start();
        iframe.contentWindow.postMessage(
          { type: 'pi:hosted:connect', protocol: 1, pluginId: 'sheets', generation: 1, mountId: 'csp-mount' },
          originUrl,
          [channel.port2],
        );
      };
      iframe.src = `${originUrl}/dist/frame.html?parentOrigin=${encodeURIComponent(originUrl)}&pluginId=sheets&generation=1&mountId=csp-mount`;
      window.__targetDocId = targetDocId;
    },
    { originUrl: origin, targetDocId: docId },
  );

  await page.waitForFunction(() => !!window.__rpcPort);

  let rpcSeq = 0;
  async function rpc(method, input) {
    const id = `rpc-${++rpcSeq}`;
    await page.evaluate(
      ({ m, i, reqId }) => window.__rpcPort.postMessage({ type: 'request', id: reqId, method: m, input: i }),
      { m: method, i: input, reqId: id },
    );
    await page.waitForFunction((reqId) => window.__received.some((m) => m.type === 'response' && m.id === reqId), id);
    return page.evaluate((reqId) => window.__received.find((m) => m.type === 'response' && m.id === reqId), id);
  }

  const initRes = await rpc('initialize', {
    kind: 'workspace',
    sessionId: 'csp-session',
    contentId: 'workspace',
    locale: 'en',
    theme: 'light',
    visible: true,
  });
  assert.equal(initRes.ok, true, 'initialize RPC for workspace mount must succeed');

  const frame = page.frames().find((f) => f.url().includes('/dist/frame.html'));
  assert.ok(frame, 'Hosted iframe must exist');

  // Empty workspace mount must show the empty overlay without treating contentId="workspace" as a workbook docId
  await frame.waitForFunction(() => !!globalThis.__piSheets?.ready, { timeout: 30_000 });
  await frame.locator('.ps-empty-overlay').waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await frame.locator('.ps-error-bar').count(), 0, 'Empty workspace mount must not render an error bar');
  assert.deepEqual(
    await frame.evaluate(() => globalThis.__piSheets.errors),
    [],
    'Empty workspace mount must record zero errors',
  );

  // Seed an initial formula workbook via Agent tool sheet_create and refresh the workspace
  const created = await runtime.invoke({
    requestId: 'seed-1',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'create_tool',
    input: {
      title: 'Invoice Reconciliation',
      sheets: [
        {
          name: 'Invoices',
          freezeHeaderRow: true,
          rows: [
            ['Item', 'Qty', 'Unit Price', 'Subtotal'],
            ['Server Hosting', 2, 100, '=B2*C2'],
            ['Domain Renewal', 1, 50, '=B3*C3'],
            ['Total', '', '', '=SUM(D2:D3)'],
          ],
        },
      ],
    },
  });
  docId = created.docId;
  await frame.evaluate(() => globalThis.__piSheets.refresh());

  // Wait for Univer canvas to load the seeded workbook and hide the empty overlay
  await frame.waitForFunction(() => !!globalThis.__piSheets?.ready && globalThis.__piSheets.docId !== null, {
    timeout: 30_000,
  });
  await frame.locator('.ps-empty-overlay').waitFor({ state: 'detached', timeout: 10_000 });
  await frame.locator('[data-testid="univer-canvas-host"] canvas').first().waitFor({ timeout: 20_000 });
  // Allow formula calculation cycle to settle
  await new Promise((r) => setTimeout(r, 800));

  const initialTotal = await frame.evaluate(() => globalThis.__piSheets.bridge.getCellValue(0, 3, 3));
  assert.equal(initialTotal, 250, `Expected live Univer formula =SUM(D2:D3) to equal 250, got ${initialTotal}`);

  // Simulate human editing Unit Price C2 from 100 -> 150 in Univer canvas
  await frame.evaluate(() => {
    globalThis.__piSheets.bridge.setCellValue(0, 1, 2, 150);
  });
  await new Promise((r) => setTimeout(r, 800));
  await frame.evaluate(() => globalThis.__piSheets.flush());

  const recalculatedTotal = await frame.evaluate(() => globalThis.__piSheets.bridge.getCellValue(0, 3, 3));
  assert.equal(
    recalculatedTotal,
    350,
    `Expected live Univer formula recalc after human edit (2*150 + 50) = 350, got ${recalculatedTotal}`,
  );

  // Verify Agent sheet_patch touching C2 (human-edited) + appending a new row does NOT overwrite C2
  const patchRes = await runtime.invoke({
    requestId: 'agent-patch-1',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'patch',
    input: {
      docId,
      title: 'Merge February Invoice & Sync Pricing',
      ops: [
        {
          op: 'set_cells',
          sheet: 'Invoices',
          cells: [
            { cell: 'C2', value: 99 }, // Conflicts with human edit (150)!
            { cell: 'A5', value: 'CDN Bandwidth' },
            { cell: 'B5', value: 1 },
            { cell: 'C5', value: 40 },
            { cell: 'D5', formula: '=B5*C5' },
            { cell: 'D4', formula: '=SUM(D2:D3)+D5' },
          ],
        },
      ],
    },
  });
  assert.equal(patchRes.status, 'proposal_pending');
  assert.equal(patchRes.applied, false);
  assert.equal(patchRes.conflicts.length, 1);
  assert.equal(patchRes.conflicts[0].a1, 'C2');

  // Refresh frame and verify Conflict Review Banner appears
  await frame.evaluate(() => globalThis.__piSheets.refresh());
  await frame.getByTestId('conflict-review-banner').waitFor({ timeout: 10_000 });

  // Click "Apply non-conflicting changes"
  await frame.getByTestId('apply-non-conflicting-btn').click();
  await frame.getByTestId('conflict-review-banner').waitFor({ state: 'detached', timeout: 10_000 });
  await new Promise((r) => setTimeout(r, 600));

  // Verify C2 remained 150 (human edit preserved!) while A5/D5 were merged and D4 recalculated to 390
  const postValues = await frame.evaluate(() => ({
    c2: globalThis.__piSheets.bridge.getCellValue(0, 1, 2),
    a5: globalThis.__piSheets.bridge.getCellValue(0, 4, 0),
    d4: globalThis.__piSheets.bridge.getCellValue(0, 3, 3),
  }));
  assert.equal(postValues.c2, 150, 'Human-edited C2 must be preserved as 150');
  assert.equal(postValues.a5, 'CDN Bandwidth', 'Non-conflicting A5 must be applied');
  assert.equal(postValues.d4, 390, 'Recalculated total D4 must equal 390 (300 + 50 + 40)');

  assert.equal((await rpc('dispose')).ok, true);

  assert.deepEqual(externalRequests, [], `External requests forbidden: ${externalRequests.join(', ')}`);
  assert.deepEqual(cspViolations, [], `CSP violations found: ${JSON.stringify(cspViolations)}`);
  assert.deepEqual(pageErrors, [], `Page errors found: ${pageErrors.join('; ')}`);
  assert.deepEqual(consoleErrors, [], `Console errors found: ${consoleErrors.join('; ')}`);

  console.log(
    JSON.stringify(
      {
        ok: true,
        servedResources: served.size,
        initialTotal,
        recalculatedTotal,
        postValues,
        cspViolations: cspViolations.length,
        externalRequests: externalRequests.length,
        pageErrors: pageErrors.length,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  await runtime.dispose();
}
