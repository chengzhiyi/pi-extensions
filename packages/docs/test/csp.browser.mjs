/**
 * Real Chromium browser verification for @chengzhiyi/pi-docs under the exact
 * pi-webapp HOSTED_FRAME_CSP policy and strict `expectedHash` broker contract.
 * Verifies:
 *  - Zero CSP violations, zero console errors, and zero external network requests
 *  - Mode 1 (`workspace` tab): Docs Home renders cleanly without side rails, opens editor tab via `openPanel`
 *  - Mode 2 (`editor` tab): Both drawers closed by default, host `palette` applied, live `reportContext` emitted
 *  - P0 Regression: Typing `/` opens BlockNote slash menu and stays open past 1200ms without refresh or `\/` escape
 *  - Callout block renders natively (`[data-callout="note"]`) and leading `# H1` is unified with title (no duplicate H1)
 *  - Selection toolbar -> AI preset chips -> Inline comment -> single-comment AI dispatch -> red/green `doc_patch`
 *  - Accept suggestion updates doc, auto-resolves linked comment, and auto-closes Review Drawer when empty
 *  - Bound workspace `.md` file auto-saves on edit, detects external disk conflict, and recovers via read-then-CAS overwrite
 *  - Mod+J forwards `toggleComposer`, clicks forward `pointerActivity`, clean `flush` & `dispose`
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
const seedSpec = '---\nauthor: pi\n---\n\n# Workspace Spec\n\n## Overview\n\nOpened directly from Workspace Files tree.\n';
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

// Strict broker mirroring pi-webapp's `state-broker.ts` expectedHash enforcement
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
      const existing = workspaceFiles.get(input.path);
      if (!('expectedHash' in input) || input.expectedHash === undefined) {
        throw Object.assign(new Error('expectedHash is required'), { status: 400, reason: 'invalid_input' });
      }
      if (input.expectedHash === null) {
        if (existing) {
          throw Object.assign(new Error('File already exists on disk'), { status: 409, reason: 'file_conflict' });
        }
      } else if (!existing || existing.hash !== input.expectedHash) {
        throw Object.assign(new Error('External disk edit conflict'), { status: 409, reason: 'file_conflict' });
      }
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
const openedPanels = [];
const reportedContexts = [];
const hostEvents = { toggleComposer: 0, pointerActivity: 0 };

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
    return runtime.invoke({
      requestId: `frame-${Date.now()}-${Math.random()}`,
      generation: 1,
      scope,
      kind: 'action',
      action,
      input,
    });
  });

  await page.exposeFunction('__hostSendMessage', async (text) => {
    sentMessages.push(text);
  });
  await page.exposeFunction('__hostOpenPanel', async (payload) => {
    openedPanels.push(payload);
  });
  await page.exposeFunction('__hostReportContext', async (ctx) => {
    reportedContexts.push(ctx);
  });
  await page.exposeFunction('__hostEvent', async (name) => {
    if (name === 'toggleComposer') hostEvents.toggleComposer += 1;
    if (name === 'pointerActivity') hostEvents.pointerActivity += 1;
  });

  await page.goto(origin);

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
        } else if (data.method === 'openPanel') {
          await window.__hostOpenPanel(data.input);
        } else if (data.method === 'reportContext') {
          await window.__hostReportContext(data.input);
        } else if (data.method === 'toggleComposer' || data.method === 'pointerActivity') {
          await window.__hostEvent(data.method);
        } else if (data.method === 'changed' || data.method === 'notify') {
          value = null;
        }
        channel.port1.postMessage({ type: 'response', id: data.id, ok: true, value });
      } catch (err) {
        channel.port1.postMessage({
          type: 'response',
          id: data.id,
          ok: false,
          error: { code: 'host_error', message: err.message, status: err.status, reason: err.reason },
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
      palette: {
        background: '#ffffff',
        surface: '#f6f7f9',
        text: '#111827',
        muted: '#6b7280',
        border: '#e5e7eb',
        hover: '#f3f4f6',
        accent: '#1f6feb',
        accentText: '#ffffff',
        danger: '#dc2626',
      },
      hostUi: { notifications: true, downloadFile: true },
    });
    if (!contrib?.panelAlias?.prefix) throw new Error('Missing contribution');
  }, origin);

  const frame = page.frameLocator('#host-frame');

  // 1. Mode 1 (`workspace`): Docs Home renders cleanly without sidebars, palette & safe-area applied
  await frame.getByTestId('docs-welcome').waitFor({ state: 'visible' });
  await frame.getByTestId('workspace-files-section').waitFor({ state: 'visible' });
  assert.equal(await frame.getByTestId('left-drawer').count(), 0, 'Workspace home must not show left drawer');
  assert.equal(await frame.getByTestId('review-drawer').count(), 0, 'Workspace home must not show review drawer');

  const cssVars = await page.evaluate(() => {
    const root = document.getElementById('host-frame')?.contentDocument?.documentElement;
    return {
      safeBottom: root?.style.getPropertyValue('--pi-safe-bottom'),
      accent: root?.style.getPropertyValue('--accent'),
    };
  });
  assert.equal(cssVars.safeBottom, '72px');
  assert.equal(cssVars.accent, '#1f6feb');

  // Clicking RFC template opens an editor tab via openPanel while keeping Docs Home on Home
  await frame.getByTestId('tpl-rfc').click();
  for (let i = 0; i < 40 && openedPanels.length === 0; i += 1) {
    await page.waitForTimeout(50);
  }
  assert.equal(openedPanels.length, 1);
  assert.equal(openedPanels[0].kind, 'editor');
  const activeDocId = openedPanels[0].contentId;
  assert.ok(activeDocId, 'Expected docId from openPanel');
  assert.equal(await frame.getByTestId('docs-welcome').isVisible(), true, 'Docs Home must remain on Home');

  // 2. Mode 2 (`editor` tab): Mount editor with `doc:<id>`, verify default-closed drawers, unified H1, Callout, and reportContext
  await page.evaluate((id) => window.__rpcToFrame('update', { kind: 'editor', contentId: `doc:${id}` }), activeDocId);
  await frame.getByTestId('docs-editor').waitFor({ state: 'visible' });
  assert.equal(await frame.getByTestId('left-drawer').count(), 0, 'Editor left drawer must be closed by default');
  assert.equal(await frame.getByTestId('review-drawer').count(), 0, 'Editor review drawer must be closed by default');

  // Verify BlockNote 0.58 actual theme variable is overridden on .bn-root
  const bnBg = await page.evaluate(() => {
    const d = document.getElementById('host-frame')?.contentDocument;
    const root = d?.querySelector('.pi-bn-host .bn-root');
    return root ? getComputedStyle(root).getPropertyValue('--bn-background-color-editor').trim() : '';
  });
  assert.equal(bnBg, '#ffffff', 'BlockNote 0.58 .bn-root must inherit host palette --bn-background-color-editor');

  // Verify Callout block rendered natively and no duplicate H1 inside body
  await frame.locator('[data-callout="note"]').first().waitFor({ state: 'visible' });
  const h1CountInBody = await frame.locator('.bn-editor h1').count();
  assert.equal(h1CountInBody, 0, 'Leading H1 must be unified with title input, not duplicated in body');

  // Verify Critical #1 fix: editing body and toggling host locale (`zh` -> `en` -> `zh`) preserves unsaved edits & Callout roundtrip
  const calloutContent = frame.locator('[data-callout="note"] .pi-callout-content').first();
  await calloutContent.click();
  await page.keyboard.type('LOCALESAFEEDIT ');
  await page.evaluate(() => window.__rpcToFrame('update', { locale: 'en' }));
  await frame.locator('[data-callout="note"]').first().waitFor({ state: 'visible' });
  await page.waitForFunction(
    () => {
      const iframe = document.getElementById('host-frame');
      return iframe?.contentDocument?.querySelector('[data-testid="docs-editor"]')?.textContent?.includes('LOCALESAFEEDIT');
    },
    null,
    { timeout: 4000 },
  );
  await page.evaluate(() => window.__rpcToFrame('update', { locale: 'zh' }));
  await frame.locator('[data-callout="note"]').first().waitFor({ state: 'visible' });
  await page.evaluate(() => window.__rpcToFrame('flush'));
  const afterCalloutEdit = await runtime.invoke({
    requestId: 'read-callout-check',
    generation: 1,
    scope,
    kind: 'action',
    action: 'get',
    input: { docId: activeDocId },
  });
  assert.match(afterCalloutEdit.doc.markdown, /> \[!NOTE\]\n> .*LOCALESAFEEDIT/, 'Callout edit must roundtrip cleanly to > [!NOTE]');

  // Verify floating margin outline rendered
  await frame.getByTestId('floating-outline').waitFor({ state: 'visible' });

  // Verify live reportContext emitted for π orb
  for (let i = 0; i < 30 && !reportedContexts.some((c) => c?.reference?.includes(activeDocId)); i += 1) {
    await page.waitForTimeout(50);
  }
  assert.ok(
    reportedContexts.some((c) => c?.reference?.includes(activeDocId)),
    'Expected reportContext to report active docId to host π orb',
  );

  // 3. P0 Regression Test: Typing `/` opens slash menu and stays alive past 1200ms sync debounce!
  const lastBlock = frame.locator('.bn-editor [data-content-type="checkListItem"]').last();
  await lastBlock.click();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('/');
  await frame.locator('.bn-suggestion-menu').waitFor({ state: 'visible', timeout: 4000 });
  await page.waitForTimeout(1250);
  assert.equal(
    await frame.locator('.bn-suggestion-menu').isVisible(),
    true,
    'Slash menu MUST remain open after > 1.2s (no self-echo replaceBlocks reset)',
  );
  await page.keyboard.press('Escape');
  await page.keyboard.press('Backspace');

  // 4. Select text -> AI preset chips + Inline Comment -> single-comment AI dispatch
  await frame.locator('.bn-editor p').first().click();
  await frame.locator('.bn-editor p').first().evaluate((p) => {
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
  await frame.locator('.bn-editor p').first().dispatchEvent('mouseup');

  await frame.getByTestId('bubble-ai-btn').waitFor({ state: 'visible' });
  // Verify selection reportContext reaches host π orb
  for (let i = 0; i < 20 && !reportedContexts.some((c) => c?.reference?.includes('Selected passage:')); i += 1) {
    await page.waitForTimeout(50);
  }
  assert.ok(
    reportedContexts.some((c) => c?.reference?.includes('Selected passage:')),
    'Expected reportContext to report selected passage to host π orb',
  );
  await frame.getByTestId('bubble-ai-btn').click();
  await frame.getByTestId('ai-preset-tighten').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');

  await frame.getByTestId('bubble-comment-btn').click();
  await frame.getByTestId('comment-composer-input').fill('请把目标写得更量化一些');
  await frame.getByTestId('submit-comment-btn').click();

  await frame.locator('.pi-comment-mark').first().waitFor({ state: 'visible' });
  await frame.getByTestId('review-drawer').waitFor({ state: 'visible' });

  // Single-comment dispatch button
  const commentCard = frame.locator('[data-testid^="comment-card-"]').first();
  const commentTestId = await commentCard.getAttribute('data-testid');
  const commentId = commentTestId.replace('comment-card-', '');
  await frame.getByTestId(`dispatch-comment-${commentId}`).click();
  for (let i = 0; i < 40 && sentMessages.length === 0; i += 1) {
    await page.waitForTimeout(50);
  }
  assert.equal(sentMessages.length, 1);
  assert.match(sentMessages[0], new RegExp(commentId));
  assert.match(sentMessages[0], /请把目标写得更量化一些/);

  // 5. Agent calls doc_patch linked with commentId -> auto-switches to Suggestions, Accept resolves linked comment & auto-closes drawer!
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
          commentId,
        },
      ],
    },
  });
  const sugId = patchRes.suggestionIds[0];

  await frame.getByTestId(`suggestion-card-${sugId}`).waitFor({ state: 'visible', timeout: 8000 });
  await frame.locator('.pi-sug-del').first().waitFor({ state: 'visible' });
  await frame.locator('.pi-sug-ins').first().waitFor({ state: 'visible' });

  await frame.getByTestId(`accept-sug-${sugId}`).click();
  await page.waitForFunction(
    () => {
      const iframe = document.getElementById('host-frame');
      return iframe?.contentDocument?.querySelector('[data-testid="docs-editor"]')?.textContent?.includes('首屏加载 < 300ms');
    },
    null,
    { timeout: 5000 },
  );
  // Linked comment auto-resolved & Review Drawer auto-closed when no open items remain
  await frame.getByTestId('review-drawer').waitFor({ state: 'detached', timeout: 4000 });

  // 6. Open bound workspace `.md` file -> unified title, silent auto-save, external conflict detection & read-then-CAS overwrite
  const openedSpec = await runtime.invoke({
    requestId: 'open-spec',
    generation: 1,
    scope,
    kind: 'action',
    action: 'open',
    input: { path: 'docs/workspace-spec.md' },
  });
  const specDocId = openedSpec.doc.docId;
  await page.evaluate((id) => window.__rpcToFrame('update', { kind: 'editor', contentId: `doc:${id}` }), specDocId);
  await page.waitForFunction(
    () => {
      const iframe = document.getElementById('host-frame');
      return iframe?.contentDocument?.querySelector('[data-testid="docs-editor"]')?.textContent?.includes('Opened directly from Workspace Files tree');
    },
    null,
    { timeout: 5000 },
  );
  assert.equal(await frame.getByTestId('doc-title-input').inputValue(), 'Workspace Spec');
  assert.equal(await frame.locator('.bn-editor h1').count(), 0, 'Bound .md leading H1 must not duplicate in body');

  // Edit title -> verify frontmatter preserved & leading H1 updated on disk via Cmd+S
  await frame.getByTestId('doc-title-input').fill('Workspace Spec V2');
  await frame.getByTestId('doc-title-input').press('Control+s');
  for (let i = 0; i < 40 && !workspaceFiles.get('docs/workspace-spec.md').text.includes('# Workspace Spec V2'); i += 1) {
    await page.waitForTimeout(50);
  }
  const savedSpecText = workspaceFiles.get('docs/workspace-spec.md').text;
  assert.match(savedSpecText, /^---\nauthor: pi\n---/);
  assert.match(savedSpecText, /# Workspace Spec V2/);

  // Simulate external edit on disk -> save triggers conflict bar -> force overwrite succeeds via read-then-CAS
  const externalEdit = '---\nauthor: pi\n---\n\n# External Change\n\nEdited in external editor.\n';
  workspaceFiles.set('docs/workspace-spec.md', {
    path: 'docs/workspace-spec.md',
    text: externalEdit,
    hash: createHash('sha256').update(Buffer.from(externalEdit, 'utf8')).digest('hex'),
  });
  await frame.getByTestId('doc-title-input').fill('Workspace Spec V3');
  await frame.getByTestId('doc-title-input').press('Control+s');
  await frame.getByTestId('disk-conflict-bar').waitFor({ state: 'visible', timeout: 5000 });
  await frame.getByTestId('conflict-overwrite-btn').click();
  await frame.getByTestId('disk-conflict-bar').waitFor({ state: 'detached', timeout: 5000 });
  assert.match(workspaceFiles.get('docs/workspace-spec.md').text, /# Workspace Spec V3/);

  // 7. Deleting active doc from overflow menu renders removed state; clicking New Doc opens host tab without dual-loading into stale tab
  const panelsBeforeDeleteNew = openedPanels.length;
  await frame.getByTestId('more-menu-btn').click();
  await frame.getByTestId('menu-delete-doc').click();
  await frame.getByTestId('doc-removed-state').waitFor({ state: 'visible', timeout: 4000 });
  await frame.locator('[data-testid="doc-removed-state"] button').click();
  for (let i = 0; i < 30 && openedPanels.length === panelsBeforeDeleteNew; i += 1) {
    await page.waitForTimeout(50);
  }
  assert.equal(openedPanels.length, panelsBeforeDeleteNew + 1, 'New Doc from removed state must open a new host tab');
  assert.equal(
    await frame.getByTestId('doc-removed-state').isVisible(),
    true,
    'Stale removed editor tab must stay on removed state instead of dual-loading the new doc',
  );

  // 8. Mod+J forwards toggleComposer and click forwards pointerActivity
  await frame.getByTestId('doc-removed-state').click();
  await page.keyboard.press('Control+j');
  for (let i = 0; i < 20 && (hostEvents.toggleComposer === 0 || hostEvents.pointerActivity === 0); i += 1) {
    await page.waitForTimeout(50);
  }
  assert.ok(hostEvents.toggleComposer >= 1, 'Expected Mod+J to forward toggleComposer');
  assert.ok(hostEvents.pointerActivity >= 1, 'Expected clicks to forward pointerActivity');

  // 9. Flush & dispose cleanly
  const flushed = await page.evaluate(() => window.__rpcToFrame('flush'));
  assert.deepEqual(flushed, { dirty: false, busy: false });
  await page.evaluate(() => window.__rpcToFrame('dispose'));

  assert.deepEqual(cspViolations, [], `CSP violations: ${cspViolations.join('; ')}`);
  assert.deepEqual(externalRequests, [], `External network requests: ${externalRequests.join(', ')}`);
  assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join('; ')}`);

  console.log('CSP browser E2E passed: zero CSP violations, zero external requests, full native pi-webapp Docs loop verified.');
} finally {
  await browser.close();
  server.close();
}
