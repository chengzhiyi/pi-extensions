import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { isHostedPluginManifest, type HostedBroker, type HostedInvocation } from '@chengzhiyi/pi-web-protocol';
import { stripDocAliasPrefix } from '../src/contract/tools.ts';
import { buildWorkspaceFileTree } from '../src/model/workspace-tree.ts';
import { createRuntime } from '../src/runtime/index.ts';

function makeHarness(options: {
  workspaceList?: (input: Record<string, unknown>) => Promise<{ entries: unknown[]; truncated: boolean }> | { entries: unknown[]; truncated: boolean };
  workspaceReadOverride?: (path: string) => Promise<unknown> | unknown;
} = {}) {
  const stateStore = new Map<string, { revision: number; schema: number; value: unknown }>();
  const workspaceFiles = new Map<string, { path: string; text: string; hash: string }>();

  const broker: HostedBroker = {
    async call(method: string, input: unknown) {
      const arg = (input ?? {}) as Record<string, unknown>;
      if (method === 'state.read') {
        const rec = stateStore.get(String(arg.key));
        return rec ? structuredClone(rec) : null;
      }
      if (method === 'state.compareAndSwap') {
        const key = String(arg.key);
        const existing = stateStore.get(key);
        const curRev = existing?.revision ?? 0;
        if (arg.expectedRevision !== curRev) {
          throw Object.assign(new Error('CAS conflict'), { status: 409 });
        }
        const next = { revision: curRev + 1, schema: Number(arg.schema), value: structuredClone(arg.value) };
        stateStore.set(key, next);
        return structuredClone(next);
      }
      if (method === 'workspace.read') {
        if (options.workspaceReadOverride) {
          return await options.workspaceReadOverride(String(arg.path));
        }
        const file = workspaceFiles.get(String(arg.path));
        return file ? { content: file.text, text: file.text, hash: file.hash } : null;
      }
      if (method === 'workspace.commit') {
        const path = String(arg.path);
        const text = String(arg.text ?? '');
        const existing = workspaceFiles.get(path);
        if (!('expectedHash' in arg) || arg.expectedHash === undefined) {
          throw Object.assign(new Error('expectedHash is required'), { status: 400, reason: 'invalid_input' });
        }
        if (arg.expectedHash === null) {
          if (existing) {
            throw Object.assign(new Error('File already exists on disk'), { status: 409, reason: 'file_conflict' });
          }
        } else if (!existing || existing.hash !== arg.expectedHash) {
          throw Object.assign(new Error('External disk edit conflict'), { status: 409, reason: 'file_conflict' });
        }
        const hash = createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
        workspaceFiles.set(path, { path, text, hash });
        return { path, hash };
      }
      if (method === 'workspace.list') {
        if (options.workspaceList) {
          return await options.workspaceList(arg);
        }
        throw Object.assign(new Error('method_denied: workspace.list is not allowed'), {
          code: 'method_denied',
          status: 403,
        });
      }
      throw new Error(`Unexpected broker call: ${method}`);
    },
  } as HostedBroker;

  const runtime = createRuntime({ pluginId: '@chengzhiyi/pi-docs', version: '0.1.0', generation: 1, broker });
  let reqSeq = 0;
  const invoke = async (kind: 'tool' | 'action', action: string, input: Record<string, unknown> = {}) => {
    const req: HostedInvocation = {
      requestId: `req-${++reqSeq}`,
      generation: 1,
      scope: { cwd: '/tmp/ws', workspaceId: 'ws-1', sessionId: 'sess-1' },
      kind,
      action,
      input,
    };
    return (await runtime).invoke(req) as Promise<Record<string, unknown>>;
  };

  return { runtime, invoke, workspaceFiles, stateStore };
}

test('full collaborative workflow: create -> outline/section read -> comment -> agent patch suggestion -> accept -> save -> revert', async () => {
  const { runtime, invoke, workspaceFiles } = makeHarness();
  const rt = await runtime;
  assert.equal((await rt.describe()).tools.length, 6);
  assert.deepEqual(await rt.health(), { ok: true, schema: 1 });

  // 1. Agent creates a doc
  const created = await invoke('tool', 'create_tool', {
    title: 'API Design RFC',
    markdown: '## Goals\n\nKeep latency low.\n\n## Security\n\nUse strict CSP.',
  });
  const docId = String(created.docId);
  assert.ok(docId);
  assert.equal(created.link, `doc:${docId}`);

  // 2. Agent reads outline only & section slice
  const outlineView = await invoke('tool', 'read', { docId, outlineOnly: true });
  assert.equal('markdown' in outlineView, false);
  assert.equal((outlineView.outline as unknown[]).length, 2);

  const sectionView = await invoke('tool', 'read', { docId, sectionId: 'sec-2-security' });
  assert.match(String((sectionView.section as { markdown: string }).markdown), /strict CSP/);

  // 3. Human edits via sync
  const synced = await invoke('action', 'sync', {
    docId,
    markdown: '## Goals\n\nKeep p99 latency under 50ms.\n\n## Security\n\nUse strict CSP.',
  });
  assert.equal((synced.doc as { rev: number }).rev, 2);

  // 4. Human adds an inline comment
  const commented = await invoke('action', 'add_comment', {
    docId,
    anchor: { quote: 'Use strict CSP.' },
    text: 'Please mention zero runtime style tags as well.',
  });
  const commentId = (commented.comment as { id: string }).id;
  assert.ok(commentId.startsWith('cmt-'));

  // 5. Agent proposes a patch via doc_patch(mode: 'suggest') — MUST queue a suggestion, NOT overwrite markdown!
  const patched = await invoke('tool', 'patch', {
    docId,
    mode: 'suggest',
    baseRev: 2,
    summary: 'Clarify CSP details per comment',
    ops: [
      {
        op: 'replace',
        target: 'Use strict CSP.',
        content: 'Use strict CSP with zero runtime `<style>` tags.',
        reason: 'Addressed inline review comment',
        commentId,
      },
    ],
  });
  assert.equal(patched.status, 'suggestions_queued');
  assert.equal(patched.applied, false);
  const suggestionId = (patched.suggestionIds as string[])[0]!;

  // Verify markdown was NOT silently modified
  const beforeAccept = await invoke('action', 'get', { docId });
  assert.equal((beforeAccept.doc as { markdown: string }).markdown, '## Goals\n\nKeep p99 latency under 50ms.\n\n## Security\n\nUse strict CSP.');

  // 6. Agent replies to the inline comment
  const replyRes = await invoke('tool', 'comment_reply', {
    docId,
    commentId,
    text: 'Proposed a suggestion expanding the CSP section.',
    resolve: true,
  });
  assert.equal(replyRes.status, 'resolved');

  // 7. Human accepts the suggestion -> markdown updates and rev increments
  const accepted = await invoke('action', 'resolve_suggestion', {
    docId,
    suggestionId,
    decision: 'accept',
  });
  assert.equal(accepted.appliedCount, 1);
  const acceptedDoc = accepted.doc as { rev: number; markdown: string };
  assert.equal(acceptedDoc.rev, 3);
  assert.match(acceptedDoc.markdown, /zero runtime `<style>` tags/);

  // 8. Save to workspace .md file
  const saved = await invoke('action', 'save', { docId, path: 'docs/api-rfc.md' });
  assert.equal((saved.saved as { path: string }).path, 'docs/api-rfc.md');
  assert.ok(workspaceFiles.has('docs/api-rfc.md'));
  assert.match(workspaceFiles.get('docs/api-rfc.md')!.text, /zero runtime `<style>` tags/);

  // 9. Revert back to rev 2
  const reverted = await invoke('action', 'revert', { docId });
  const revertedDoc = reverted.doc as { rev: number; markdown: string };
  assert.equal(revertedDoc.rev, 4);
  assert.equal(revertedDoc.markdown, '## Goals\n\nKeep p99 latency under 50ms.\n\n## Security\n\nUse strict CSP.');

  // 10. Human-only actions are strictly rejected for agent tools
  await assert.rejects(
    () => invoke('tool', 'resolve_suggestion', { docId, decision: 'accept_all' }),
    (err: unknown) => (err as { status?: number; reason?: string }).status === 403 && (err as { reason?: string }).reason === 'human_only',
  );
});

test('open workspace .md file imports cleanly and tracks diskHash', async () => {
  const { invoke, workspaceFiles } = makeHarness();
  const initial = '# Project Plan\n\n## Phase 1\n\nShip docs plugin.\n';
  workspaceFiles.set('docs/plan.md', {
    path: 'docs/plan.md',
    text: initial,
    hash: createHash('sha256').update(Buffer.from(initial, 'utf8')).digest('hex'),
  });

  const opened = await invoke('action', 'open', { path: 'docs/plan.md' });
  const doc = opened.doc as { docId: string; title: string; path: string; savedRev: number };
  assert.equal(doc.title, 'Project Plan');
  assert.equal(doc.path, 'docs/plan.md');
  assert.equal(doc.savedRev, 1);
});

test('list_workspace_files returns filtered doc entries when workspace.list is supported', async () => {
  let receivedInput: Record<string, unknown> | null = null;
  const { invoke } = makeHarness({
    workspaceList: (arg) => {
      receivedInput = arg;
      return {
        entries: [
          { path: 'README.md', name: 'README.md', kind: 'file', bytes: 120 },
          { path: 'docs', name: 'docs', kind: 'dir' },
          { path: 'docs/architecture.md', name: 'architecture.md', kind: 'file', bytes: 420 },
          { path: 'notes/draft.pidoc', name: 'draft.pidoc', kind: 'file', bytes: 88 },
          { path: '.env', name: '.env', kind: 'file', bytes: 32 },
          { path: 'assets/logo.png', name: 'logo.png', kind: 'file', bytes: 2048 },
        ],
        truncated: true,
      };
    },
  });

  const res = await invoke('action', 'list_workspace_files', { maxDepth: 9, maxEntries: 999 });
  assert.deepEqual(receivedInput, { maxDepth: 4, maxEntries: 500 });
  assert.equal(res.supported, true);
  assert.equal(res.truncated, true);
  const entries = res.entries as Array<{ path: string; kind: string }>;
  assert.deepEqual(
    entries.map((e) => e.path),
    ['README.md', 'docs', 'docs/architecture.md', 'notes/draft.pidoc'],
  );

  // Verify tree grouping & instant search filtering
  const tree = buildWorkspaceFileTree(entries as Array<{ path: string; name: string; kind: 'file' | 'dir' }>);
  assert.deepEqual(
    tree.map((n) => `${n.kind}:${n.path}`),
    ['dir:docs', 'dir:notes', 'file:README.md'],
  );
  const filtered = buildWorkspaceFileTree(entries as Array<{ path: string; name: string; kind: 'file' | 'dir' }>, 'arch');
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]!.path, 'docs');
  assert.equal(filtered[0]!.children[0]!.path, 'docs/architecture.md');
});

test('list_workspace_files degrades gracefully on method_denied from older hosts', async () => {
  const { invoke } = makeHarness();
  const res = await invoke('action', 'list_workspace_files', { maxDepth: 4, maxEntries: 500 });
  assert.deepEqual(res, {
    supported: false,
    entries: [],
    truncated: false,
  });
});

test('stripDocAliasPrefix strips leading doc: alias and runtime accepts aliased docId safely', async () => {
  assert.equal(stripDocAliasPrefix('doc:abc12345'), 'abc12345');
  assert.equal(stripDocAliasPrefix('abc12345'), 'abc12345');
  assert.equal(stripDocAliasPrefix('  doc:spec-01  '), 'spec-01');

  const { invoke } = makeHarness();
  const created = await invoke('tool', 'create_tool', {
    title: 'Alias Test',
    markdown: '# Alias Test\n\nBody.',
  });
  const docId = String(created.docId);

  const fetched = await invoke('action', 'get', { docId: `doc:${docId}` });
  assert.equal((fetched.doc as { docId: string }).docId, docId);

  await assert.rejects(
    () => invoke('action', 'get', { docId: 'other:prefix' }),
    (err: unknown) => (err as { status?: number; reason?: string }).status === 400 && (err as { reason?: string }).reason === 'invalid_input',
  );

  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(isHostedPluginManifest(pkg.piWebapp), true);
});

test('production_links action reads workspace production.json and computes incremental impact', async () => {
  const { invoke, workspaceFiles } = makeHarness();
  const manifestJson = JSON.stringify({
    schema: 'pi-production/v1',
    scenes: [{ sceneId: 'scene-1', title: 'Intro', scene3dPath: 'scenes/intro.pi3d', cameraIds: ['cam-a'] }],
    shots: [{ shotId: 'shot-01', sceneId: 'scene-1', canvasNodeId: 'card-1', startSec: 0, endSec: 3, lineIds: ['L01'], lockedByHuman: false, revision: 1 }],
    lines: [{ lineId: 'L01', characterId: 'narrator', shotId: 'shot-01', text: 'Original line', audioId: 'aud-1', lockedByHuman: false }],
    audio: [{ audioId: 'aud-1', lineId: 'L01', path: 'audio/L01.mp3', sha256: 'abc', durationSec: 2.5 }],
  });
  workspaceFiles.set('production.json', {
    path: 'production.json',
    text: manifestJson,
    hash: createHash('sha256').update(manifestJson).digest('hex'),
  });

  const created = await invoke('tool', 'create_tool', {
    title: 'Script',
    markdown: '---\npiProduction: production.json\n---\n\n[line:L01] Revised line #shot-01',
  });
  const docId = String(created.docId);

  const readRes = await invoke('tool', 'read', { docId });
  assert.equal((readRes.productionLinks as { hasLinks: boolean }).hasLinks, true);

  const impactRes = await invoke('action', 'production_links', { docId });
  assert.equal(impactRes.manifestLoaded, true);
  assert.deepEqual(impactRes.changedLineIds, ['L01']);
  assert.deepEqual((impactRes.impact as { affectedShotIds: string[] }).affectedShotIds, ['shot-01']);
  assert.deepEqual((impactRes.impact as { affectedAudioIds: string[] }).affectedAudioIds, ['aud-1']);
});

test('delete removes document from plugin list without deleting bound workspace .md and is human-only', async () => {
  const { invoke, workspaceFiles } = makeHarness();
  const created = await invoke('action', 'create', { title: 'Keep Disk File', markdown: '# Keep Disk File\n\nBody.' });
  const docId = String((created.doc as { docId: string }).docId);
  await invoke('action', 'save', { docId, path: 'docs/keep.md' });
  assert.ok(workspaceFiles.has('docs/keep.md'));

  // Agent tool cannot delete
  await assert.rejects(
    () => invoke('tool', 'delete', { docId }),
    (err: unknown) => (err as { status?: number; reason?: string }).status === 403 && (err as { reason?: string }).reason === 'human_only',
  );

  // Human delete removes from index & state, preserves disk file
  const deleted = await invoke('action', 'delete', { docId });
  assert.equal(deleted.deleted, true);
  assert.equal((deleted.docs as unknown[]).length, 0);
  assert.ok(workspaceFiles.has('docs/keep.md'));

  await assert.rejects(
    () => invoke('action', 'get', { docId }),
    (err: unknown) => (err as { status?: number }).status === 404,
  );
});

test('external disk conflict supports reload_disk (with history backup) and read-then-CAS force overwrite (human-only)', async () => {
  const { invoke, workspaceFiles } = makeHarness();
  const created = await invoke('action', 'create', { title: 'Spec', markdown: '# Spec\n\nInitial text.' });
  const docId = String((created.doc as { docId: string }).docId);
  await invoke('action', 'save', { docId, path: 'docs/spec.md' });

  // Local edit in pi-docs
  await invoke('action', 'sync', { docId, markdown: '# Spec\n\nLocal edit in Docs.' });

  // Simulate external edit on disk
  const extText = '# Spec\n\nExternal edit from IDE.\n';
  workspaceFiles.set('docs/spec.md', {
    path: 'docs/spec.md',
    text: extText,
    hash: createHash('sha256').update(Buffer.from(extText, 'utf8')).digest('hex'),
  });

  // Normal save fails with 409
  await assert.rejects(
    () => invoke('action', 'save', { docId }),
    (err: unknown) => (err as { status?: number }).status === 409,
  );

  // Agent save_tool cannot force-overwrite external disk edits
  await assert.rejects(
    () => invoke('tool', 'save_tool', { docId, force: true }),
    (err: unknown) => (err as { status?: number }).status === 409,
  );

  // Human force overwrite succeeds via read-then-CAS
  const forced = await invoke('action', 'save', { docId, force: true });
  assert.equal((forced.saved as { path: string }).path, 'docs/spec.md');
  assert.match(workspaceFiles.get('docs/spec.md')!.text, /Local edit in Docs/);

  // Simulate a second external edit and verify reload_disk backs up local draft in history
  await invoke('action', 'sync', { docId, markdown: '# Spec\n\nUnsaved local draft.' });
  const extText2 = '# Spec\n\nSecond external edit.\n';
  workspaceFiles.set('docs/spec.md', {
    path: 'docs/spec.md',
    text: extText2,
    hash: createHash('sha256').update(Buffer.from(extText2, 'utf8')).digest('hex'),
  });

  const reloaded = await invoke('action', 'reload_disk', { docId });
  const reloadedDoc = reloaded.doc as { markdown: string; history: Array<{ markdown: string; kind: string }> };
  assert.match(reloadedDoc.markdown, /Second external edit/);
  assert.ok(reloadedDoc.history.some((h) => h.markdown.includes('Unsaved local draft')));
});

test('accepting a suggestion linked to a commentId automatically resolves that open comment', async () => {
  const { invoke } = makeHarness();
  const created = await invoke('action', 'create', { title: 'Review', markdown: 'Old wording here.' });
  const docId = String((created.doc as { docId: string }).docId);

  const commented = await invoke('action', 'add_comment', {
    docId,
    anchor: { quote: 'Old wording here.' },
    text: 'Make it sharper.',
  });
  const commentId = (commented.comment as { id: string }).id;

  const patched = await invoke('tool', 'patch', {
    docId,
    mode: 'suggest',
    ops: [{ op: 'replace', target: 'Old wording here.', content: 'Sharp new wording.', commentId }],
  });
  const suggestionId = (patched.suggestionIds as string[])[0]!;

  const accepted = await invoke('action', 'resolve_suggestion', { docId, suggestionId, decision: 'accept' });
  const doc = accepted.doc as { comments: Array<{ id: string; status: string }> };
  assert.equal(doc.comments.find((c) => c.id === commentId)?.status, 'resolved');
});

test('isBlankDraft flags untouched empty drafts and stale blanks older than 15 minutes are garbage-collected', async () => {
  const { invoke, stateStore } = makeHarness();
  const blank = await invoke('action', 'create', { title: '无标题文档', markdown: '' });
  const blankId = String((blank.doc as { docId: string }).docId);

  const nonBlank = await invoke('action', 'create', { title: 'Real Doc', markdown: 'Content.' });
  const nonBlankId = String((nonBlank.doc as { docId: string }).docId);

  const listed1 = await invoke('action', 'list');
  const docs1 = listed1.docs as Array<{ docId: string; isBlankDraft?: boolean }>;
  assert.equal(docs1.find((d) => d.docId === blankId)?.isBlankDraft, true);
  assert.equal(docs1.find((d) => d.docId === nonBlankId)?.isBlankDraft, false);

  // Backdate the untouched blank stub by 20 minutes
  const blankState = stateStore.get(`doc.${blankId}`)!;
  (blankState.value as { updatedAt: number }).updatedAt = Date.now() - 20 * 60_000;

  const listed2 = await invoke('action', 'list');
  const docs2 = listed2.docs as Array<{ docId: string }>;
  assert.equal(docs2.some((d) => d.docId === blankId), false);
  assert.equal(docs2.some((d) => d.docId === nonBlankId), true);
});

test('save({ force: true }) rethrows non-404 workspace.read errors instead of masking them as 409', async () => {
  let failRead = false;
  const { invoke, workspaceFiles } = makeHarness({
    workspaceReadOverride: (path) => {
      if (failRead) {
        throw Object.assign(new Error('Permission denied reading file'), { status: 403, reason: 'forbidden' });
      }
      const file = workspaceFiles.get(path);
      return file ? { content: file.text, text: file.text, hash: file.hash } : null;
    },
  });
  const created = await invoke('action', 'create', { title: 'Protected', markdown: '# Protected\n\nBody.' });
  const docId = String((created.doc as { docId: string }).docId);
  await invoke('action', 'save', { docId, path: 'docs/protected.md' });

  failRead = true;
  await assert.rejects(
    () => invoke('action', 'save', { docId, force: true }),
    (err: unknown) => (err as { status?: number }).status === 403,
  );
});

test('openFromWorkspace ignores # comments inside fenced code blocks and refreshes title when leading H1 changes', async () => {
  const { invoke, workspaceFiles } = makeHarness();
  const h1LessWithCode = '## Setup\n\n```bash\n# install deps\npnpm install\n```\n';
  workspaceFiles.set('docs/setup.md', {
    path: 'docs/setup.md',
    text: h1LessWithCode,
    hash: createHash('sha256').update(Buffer.from(h1LessWithCode, 'utf8')).digest('hex'),
  });
  const opened = await invoke('action', 'open', { path: 'docs/setup.md' });
  assert.equal((opened.doc as { title: string }).title, 'setup');

  // Now update disk file with a leading H1 and re-open
  const updatedWithH1 = '# Real Setup Guide\n\n## Setup\n\nUpdated.\n';
  workspaceFiles.set('docs/setup.md', {
    path: 'docs/setup.md',
    text: updatedWithH1,
    hash: createHash('sha256').update(Buffer.from(updatedWithH1, 'utf8')).digest('hex'),
  });
  const reopened = await invoke('action', 'open', { path: 'docs/setup.md' });
  assert.equal((reopened.doc as { title: string }).title, 'Real Setup Guide');
});

test('unified revisions: direct doc_patch applies live, records host revisions, restores cleanly with disk sync, and isolates sibling docs', async () => {
  const revisions = new Map<string, Array<Record<string, unknown>>>();
  const stateStore = new Map<string, { revision: number; schema: number; value: unknown }>();
  const workspaceFiles = new Map<string, { path: string; text: string; hash: string }>();

  const broker = {
    async call(method: string, input?: unknown) {
      const arg = (input ?? {}) as Record<string, unknown>;
      if (method === 'state.read') {
        const rec = stateStore.get(String(arg.key));
        return rec ? structuredClone(rec) : null;
      }
      if (method === 'state.compareAndSwap') {
        const key = String(arg.key);
        const cur = stateStore.get(key);
        const expected = Number(arg.expectedRevision);
        if ((cur?.revision ?? 0) !== expected) throw Object.assign(new Error('CAS conflict'), { status: 409 });
        const next = { revision: expected + 1, schema: Number(arg.schema ?? 1), value: structuredClone(arg.value) };
        stateStore.set(key, next);
        return structuredClone(next);
      }
      if (method === 'workspace.read') {
        const file = workspaceFiles.get(String(arg.path));
        return file ? { content: file.text, text: file.text, hash: file.hash } : null;
      }
      if (method === 'workspace.commit') {
        const path = String(arg.path);
        const text = String(arg.text);
        const hash = createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
        workspaceFiles.set(path, { path, text, hash });
        return { hash };
      }
      if (method === 'revisions.record') {
        const key = `${String(arg.scope ?? 'workspace')}:${String(arg.entityId)}`;
        const list = revisions.get(key) ?? [];
        const payloadJson = JSON.stringify(arg.payload);
        const digest = createHash('sha256').update(payloadJson).digest('hex');
        const head = list[list.length - 1];
        if (head && head.sha256 === digest && arg.actor !== 'revert') {
          return { meta: structuredClone(head), deduplicated: true };
        }
        const seq = list.length + 1;
        const meta = {
          revId: `rev_${seq}`,
          seq,
          entityId: arg.entityId,
          scope: arg.scope ?? 'workspace',
          title: arg.title,
          actor: arg.actor,
          summary: arg.summary,
          format: (arg.payload as { format: string }).format,
          encoding: (arg.payload as { encoding: string }).encoding,
          sha256: digest,
          bytes: payloadJson.length,
          createdAt: Date.now(),
          payload: structuredClone(arg.payload),
        };
        list.push(meta);
        revisions.set(key, list);
        return { meta: structuredClone(meta), deduplicated: false };
      }
      if (method === 'revisions.get') {
        const key = `${String(arg.scope ?? 'workspace')}:${String(arg.entityId)}`;
        const list = revisions.get(key) ?? [];
        const found = list.find((item) => item.revId === arg.revId);
        return found ? structuredClone(found) : null;
      }
      throw Object.assign(new Error(`Unsupported: ${method}`), { code: 'method_denied' });
    },
  } as HostedBroker;

  const runtime = await createRuntime({ pluginId: '@chengzhiyi/pi-docs', version: '0.1.2', generation: 1, broker });
  let reqSeq = 0;
  const invoke = (kind: 'tool' | 'action', action: string, input: Record<string, unknown> = {}) =>
    runtime.invoke({
      requestId: `rev-req-${++reqSeq}`,
      generation: 1,
      scope: { cwd: '/tmp/ws', workspaceId: 'ws-1', sessionId: 'sess-1' },
      kind,
      action,
      input,
    }) as Promise<Record<string, unknown>>;

  const docA = await invoke('action', 'create', { title: 'Spec A', markdown: '# Spec A\n\nOriginal A.' });
  const docIdA = String((docA.doc as { docId: string }).docId);
  const docB = await invoke('action', 'create', { title: 'Spec B', markdown: '# Spec B\n\nOriginal B.' });
  const docIdB = String((docB.doc as { docId: string }).docId);

  // Bind Doc A to disk
  await invoke('action', 'save', { docId: docIdA, path: 'docs/spec-a.md' });

  // Direct AI patch (default mode) applies immediately without requiring Accept
  const patched = await invoke('tool', 'patch', {
    docId: docIdA,
    summary: 'Expand Spec A',
    ops: [{ op: 'replace', target: 'Original A.', content: 'AI Updated A.' }],
  });
  assert.equal(patched.status, 'applied');
  assert.equal(patched.applied, true);

  const afterPatch = await invoke('action', 'get', { docId: docIdA });
  assert.match(String((afterPatch.doc as { markdown: string }).markdown), /AI Updated A\./);

  const listA = revisions.get(`workspace:${docIdA}`) ?? [];
  assert.ok(listA.length >= 2);
  const preAiRev = listA[listA.length - 2]!;
  assert.equal(listA[listA.length - 1]!.actor, 'agent');

  // Restore Doc A to pre-AI revision via standard revision_restore action
  const restored = await invoke('action', 'revision_restore', {
    entityId: docIdA,
    targetRevId: String(preAiRev.revId),
  });
  assert.equal(restored.restoredToRevId, preAiRev.revId);
  assert.equal(restored.diskSync, 'synced');

  // Verify Doc A reverted cleanly (both state and disk) AND Doc B remained untouched
  const docAAfter = await invoke('action', 'get', { docId: docIdA });
  assert.match(String((docAAfter.doc as { markdown: string }).markdown), /Original A\./);
  assert.match(workspaceFiles.get('docs/spec-a.md')!.text, /Original A\./);

  const docBAfter = await invoke('action', 'get', { docId: docIdB });
  assert.match(String((docBAfter.doc as { markdown: string }).markdown), /Original B\./);
});
