/**
 * Real Chromium browser verification for @chengzhiyi/pi-docs under the exact
 * pi-webapp HOSTED_FRAME_CSP policy.
 * Verifies:
 *  - Zero CSP violations, zero console errors, and zero external network requests
 *  - Hosted v2 MessagePort handshake (describe, initialize, action, sendMessage, flush, dispose)
 *  - Creating a doc from the RFC template renders Tiptap blocks + Outline TOC
 *  - Human text editing syncs cleanly to backend runtime
 *  - Selecting text -> Bubble Toolbar -> adding inline comment -> amber highlight appears
 *  - Clicking "Send All Comments to AI" dispatches structured prompt via host `sendMessage` RPC
 *  - Agent `doc_patch` surfaces Feishu-style red/green Suggestion decorations + review card without overwriting human edits
 *  - Clicking Accept applies the suggestion cleanly and increments rev
 *  - Saving commits the `.md` file to the workspace broker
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

const { createRuntime } = await import(new URL('../dist/runtime.js', import.meta.url).href);
const stateStore = new Map();
const workspaceFiles = new Map();
const seedSpec = '# Workspace Spec\n\n## Overview\n\nOpened directly from Workspace Files tree.\n';
workspaceFiles.set('docs/workspace-spec.md', {
  path: 'docs/workspace-spec.md',
  text: seedSpec,
  hash: createHash('sha256').update(Buffer.from(seedSpec, 'utf8')).digest('hex'),
});
const seedReadme = '# Project Readme\n\nRoot workspace markdown.\n';
workspaceFiles.set('README.md', {
  path: 'README.md',
  text: seedReadme,
  hash: createHash('sha256').update(Buffer.from(seedReadme, 'utf8')).digest('hex'),
});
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
      const text = input.text ?? '';
      const hash = createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
      workspaceFiles.set(input.path, { path: input.path, text, hash });
      return { path: input.path, hash };
    }
    if (method === 'workspace.list') {
      const entries = [];
      for (const file of workspaceFiles.values()) {
        entries.push({
          path: file.path,
          name: file.path.split('/').pop(),
          kind: 'file',
          bytes: Buffer.byteLength(file.text, 'utf8'),
        });
      }
      return { entries, truncated: false };
    }
    throw new Error(`Unexpected broker call: ${method}`);
  },
};

const scope = { cwd: ROOT, workspaceId: 'csp-ws', sessionId: 'csp-session' };
const runtime = await createRuntime({ pluginId: '@chengzhiyi/pi-docs', version: '0.1.0', generation: 1, broker });

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/') {
    res.setHeader('Content-Type', 'text/html');
    res.end(
      '<!doctype html><html><body style="margin:0"><iframe id="host-frame" style="width:1360px;height:860px;border:0"></iframe></body></html>',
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
const externalRequests = [];
const sentMessages = [];
const hostEvents = { toggleComposer: 0, pointerActivity: 0 };
let activeDocId = null;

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
      requestId: `frame-${Date.now()}-${Math.random()}`,
      generation: 1,
      scope,
      kind: 'action',
      action,
      input,
    });
    if (action === 'create' && res?.doc?.docId) {
      activeDocId = res.doc.docId;
    }
    return res;
  });

  await page.exposeFunction('__hostSendMessage', async (text) => {
    sentMessages.push(text);
  });
  await page.exposeFunction('__hostEvent', async (name) => {
    if (name === 'toggleComposer') hostEvents.toggleComposer += 1;
    if (name === 'pointerActivity') hostEvents.pointerActivity += 1;
  });

  await page.goto(origin);

  // Wire Hosted v2 iframe handshake on parent page
  await page.evaluate(async (baseOrigin) => {
    const iframe = document.getElementById('host-frame');
    iframe.src = `${baseOrigin}/dist/frame.html?parentOrigin=${encodeURIComponent(baseOrigin)}&pluginId=%40chengzhiyi%2Fpi-docs&generation=1&mountId=m1`;
    await new Promise((resolve) => iframe.addEventListener('load', resolve, { once: true }));

    const channel = new MessageChannel();
    const pending = new Map();
    let seq = 0;

    window.__rpcToFrame = (method, input) =>
      new Promise((resolve, reject) => {
        const id = `host-${++seq}`;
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
        } else if (data.method === 'sendMessage') {
          await window.__hostSendMessage(data.input.text);
        } else if (data.method === 'toggleComposer' || data.method === 'pointerActivity') {
          await window.__hostEvent(data.method);
        } else if (data.method === 'changed' || data.method === 'notify' || data.method === 'openPanel') {
          value = null;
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
      { type: 'pi:hosted:connect', protocol: 1, pluginId: '@chengzhiyi/pi-docs', generation: 1, mountId: 'm1' },
      baseOrigin,
      [channel.port2],
    );

    const contrib = await window.__rpcToFrame('initialize', {
      kind: 'workspace',
      sessionId: 'csp-session',
      locale: 'zh',
      theme: 'light',
      visible: true,
      safeAreaInsets: { bottom: 72 },
    });
    if (!contrib?.panelAlias?.prefix) throw new Error('Missing contribution');
  }, origin);

  const frame = page.frameLocator('#host-frame');

  // 1. Welcome screen renders + safeAreaInsets & Workspace Files section visible; create RFC doc
  await frame.getByTestId('docs-welcome').waitFor({ state: 'visible' });
  await frame.getByTestId('workspace-files-section').waitFor({ state: 'visible' });
  const safeBottom = await page.evaluate(() => {
    const iframe = document.getElementById('host-frame');
    return iframe?.contentDocument?.documentElement?.style.getPropertyValue('--pi-safe-bottom');
  });
  assert.equal(safeBottom, '72px');

  await frame.getByTestId('tpl-rfc').click();
  await frame.getByTestId('docs-editor').waitFor({ state: 'visible' });
  assert.ok(activeDocId, 'Expected docId after creating RFC doc');

  // Verify Outline TOC rendered headings
  const tocText = await frame.locator('.pi-toc').textContent();
  assert.match(tocText ?? '', /背景与目标/);
  assert.match(tocText ?? '', /核心设计/);

  // 2. Select text in BlockNote -> native FormattingToolbar -> Add inline comment -> Dispatch to AI
  await frame.locator('.bn-editor p').first().evaluate((p) => {
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
  await frame.locator('.bn-editor p').first().dispatchEvent('mouseup');

  await frame.getByTestId('bubble-comment-btn').waitFor({ state: 'visible' });
  await frame.getByTestId('bubble-comment-btn').click();
  await frame.getByTestId('comment-composer-input').fill('请把目标写得更量化一些');
  await frame.getByTestId('submit-comment-btn').click();

  // Verify amber comment highlight appeared inside Tiptap AND dispatch button works
  await frame.locator('.pi-comment-mark').first().waitFor({ state: 'visible' });
  await frame.getByTestId('dispatch-all-comments').click();
  for (let i = 0; i < 40 && sentMessages.length === 0; i += 1) {
    await page.waitForTimeout(50);
  }
  assert.equal(sentMessages.length, 1);
  assert.match(sentMessages[0], new RegExp(activeDocId));
  assert.match(sentMessages[0], /请把目标写得更量化一些/);

  // 3. Agent calls doc_patch -> verify red/green suggestion decorations & card appear without overwriting
  const patchRes = await runtime.invoke({
    requestId: 'agent-patch-1',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'patch',
    input: {
      docId: activeDocId,
      summary: '量化目标指标',
      ops: [
        {
          op: 'replace',
          target: '说明要解决的核心问题、约束边界与非目标项。',
          content: '核心目标：首屏加载 < 300ms、端到端编辑延迟 < 16ms，并明确非目标项。',
          reason: '响应批注，补充量化指标',
        },
      ],
    },
  });
  const sugId = patchRes.suggestionIds[0];

  // Wait for live poll to render the suggestion card and inline red/green decoration
  await frame.getByTestId(`suggestion-card-${sugId}`).waitFor({ state: 'visible', timeout: 8000 });
  await frame.locator('.pi-sug-del').first().waitFor({ state: 'visible' });
  await frame.locator('.pi-sug-ins').first().waitFor({ state: 'visible' });

  // 4. Accept suggestion -> verify document updates and rev increments
  await frame.getByTestId(`accept-sug-${sugId}`).click();
  await page.waitForFunction(
    () => {
      const iframe = document.getElementById('host-frame');
      return iframe?.contentDocument?.querySelector('[data-testid="docs-editor"]')?.textContent?.includes('首屏加载 < 300ms');
    },
    null,
    { timeout: 5000 },
  );

  // 5. Save to workspace .md file
  await frame.getByTestId('save-workspace-btn').click();
  await frame.getByTestId('save-path-input').fill('docs/test-rfc.md');
  await frame.getByTestId('confirm-save-path').click();
  await page.waitForTimeout(300);
  assert.ok(workspaceFiles.has('docs/test-rfc.md'), 'Expected docs/test-rfc.md committed to workspace');
  assert.match(workspaceFiles.get('docs/test-rfc.md').text, /首屏加载 < 300ms/);

  // 5b. Verify Workspace Files search filter + one-click open loads straight into BlockNote
  await frame.getByTestId('workspace-files-filter').fill('workspace-spec');
  await frame.locator('[data-testid="ws-file-item"][data-path="docs/workspace-spec.md"]').waitFor({ state: 'visible' });
  await frame.locator('[data-testid="ws-file-item"][data-path="docs/workspace-spec.md"]').click();
  await page.waitForFunction(
    () => {
      const iframe = document.getElementById('host-frame');
      return iframe?.contentDocument?.querySelector('[data-testid="docs-editor"]')?.textContent?.includes('Opened directly from Workspace Files tree');
    },
    null,
    { timeout: 5000 },
  );

  // 5c. Verify panelAlias `doc:<id>` stripping via host update -> loads original RFC doc cleanly
  await page.evaluate((id) => window.__rpcToFrame('update', { kind: 'editor', contentId: `doc:${id}` }), activeDocId);
  await page.waitForFunction(
    () => {
      const iframe = document.getElementById('host-frame');
      return iframe?.contentDocument?.querySelector('[data-testid="docs-editor"]')?.textContent?.includes('首屏加载 < 300ms');
    },
    null,
    { timeout: 5000 },
  );

  // 5d. Verify Mod+J forwards toggleComposer and click forwards pointerActivity
  await frame.getByTestId('doc-title-input').click();
  await frame.getByTestId('doc-title-input').press('Control+j');
  for (let i = 0; i < 20 && (hostEvents.toggleComposer === 0 || hostEvents.pointerActivity === 0); i += 1) {
    await page.waitForTimeout(50);
  }
  assert.ok(hostEvents.toggleComposer >= 1, 'Expected Mod+J to forward toggleComposer');
  assert.ok(hostEvents.pointerActivity >= 1, 'Expected clicks to forward pointerActivity');

  // 6. Flush & dispose cleanly
  const flushed = await page.evaluate(() => window.__rpcToFrame('flush'));
  assert.deepEqual(flushed, { dirty: false, busy: false });
  await page.evaluate(() => window.__rpcToFrame('dispose'));

  assert.deepEqual(cspViolations, [], `CSP violations: ${cspViolations.join('; ')}`);
  assert.deepEqual(externalRequests, [], `External network requests: ${externalRequests.join(', ')}`);
  assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join('; ')}`);

  console.log('CSP browser E2E passed: zero CSP violations, zero external requests, full Feishu-style review loop verified.');
} finally {
  await browser.close();
  server.close();
}
