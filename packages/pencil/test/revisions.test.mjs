// Unit & packaged-runtime tests for @chengzhiyi/pi-pencil unified `revisions` capability.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, cp, rm, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HOSTED_REVISION_RESTORE_ACTION } from '@chengzhiyi/pi-web-protocol';

const sha = (b) => createHash('sha256').update(b).digest('hex');

const SCREEN_A = [
  {
    op: 'create',
    ref: '$screen',
    parent: '$page',
    type: 'FRAME',
    props: {
      name: 'Login',
      width: 390,
      height: 844,
      fill: '#FFFFFF',
      layout: { mode: 'VERTICAL', gap: 16, padding: { top: 48, right: 24, bottom: 24, left: 24 } },
    },
  },
  {
    op: 'create',
    ref: '$title',
    parent: '$screen',
    type: 'TEXT',
    props: {
      name: 'Heading',
      text: { content: 'Welcome', font: { style: 'Bold', size: 24 }, color: '#111827' },
    },
  },
];

const SCREEN_B = [
  {
    op: 'create',
    ref: '$screen',
    parent: '$page',
    type: 'FRAME',
    props: {
      name: 'Settings',
      width: 390,
      height: 844,
      fill: '#F9FAFB',
    },
  },
];

function fakeRevisionsBroker(cwd) {
  const state = new Map();
  const revisions = new Map(); // `${scope}:${entityId}` -> Array<snapshot>
  const keyOf = (input) => `${input.scope ?? 'session'}:${input.key}`;

  const broker = {
    revisions,
    async call(method, input = {}) {
      if (method === 'state.read') {
        const rec = state.get(keyOf(input));
        return rec ? structuredClone(rec) : null;
      }
      if (method === 'state.compareAndSwap') {
        const k = keyOf(input);
        const prev = state.get(k);
        if ((prev?.revision ?? 0) !== input.expectedRevision) {
          throw Object.assign(new Error('revision_conflict'), { code: 'revision_conflict' });
        }
        const next = { revision: input.expectedRevision + 1, schema: input.schema ?? 1, value: structuredClone(input.value) };
        state.set(k, next);
        return structuredClone(next);
      }
      if (method === 'revisions.record') {
        const scope = input.scope ?? 'workspace';
        const streamKey = `${scope}:${input.entityId}`;
        const list = revisions.get(streamKey) ?? [];
        const payload = input.payload;
        const digest = sha(typeof payload?.data === 'string' ? payload.data : JSON.stringify(payload));
        const head = list.at(-1);
        if (head && head.sha256 === digest && input.actor !== 'revert') {
          return { meta: structuredClone(head), deduplicated: true };
        }
        // Coalesce consecutive human checkpoints with the same coalesceKey
        if (
          head &&
          input.actor === 'human' &&
          head.actor === 'human' &&
          input.coalesceKey &&
          head.coalesceKey === input.coalesceKey
        ) {
          const updated = {
            ...head,
            title: input.title ?? head.title,
            summary: input.summary,
            sourceAction: input.sourceAction,
            pluginRev: input.pluginRev,
            sha256: digest,
            bytes: typeof payload?.data === 'string' ? Buffer.byteLength(payload.data, 'utf8') : JSON.stringify(payload).length,
            payload: structuredClone(payload),
          };
          list[list.length - 1] = updated;
          return { meta: structuredClone(updated), deduplicated: false, coalesced: true };
        }
        const seq = list.length + 1;
        const entry = {
          revId: `rev_${seq}`,
          seq,
          entityId: input.entityId,
          scope,
          title: input.title,
          actor: input.actor,
          summary: input.summary,
          sourceAction: input.sourceAction,
          pluginRev: input.pluginRev,
          revertedFromRevId: input.revertedFromRevId,
          coalesceKey: input.coalesceKey,
          format: payload.format,
          encoding: payload.encoding,
          sha256: digest,
          bytes: typeof payload?.data === 'string' ? Buffer.byteLength(payload.data, 'utf8') : JSON.stringify(payload).length,
          createdAt: Date.now(),
          payload: structuredClone(payload),
        };
        list.push(entry);
        revisions.set(streamKey, list);
        return { meta: structuredClone(entry), deduplicated: false };
      }
      if (method === 'revisions.get') {
        const scope = input.scope ?? 'workspace';
        const list = revisions.get(`${scope}:${input.entityId}`) ?? [];
        const found = list.find((item) => item.revId === input.revId);
        return found ? structuredClone(found) : null;
      }
      if (!String(input.path).endsWith('.fig') || String(input.path).includes('..')) {
        throw Object.assign(new Error('invalid_path'), { code: 'invalid_path' });
      }
      const file = join(cwd, input.path);
      if (method === 'workspace.read') {
        try {
          const b = await readFile(file);
          return { base64: b.toString('base64'), bytes: b.length, hash: sha(b) };
        } catch {
          return null;
        }
      }
      if (method === 'workspace.commit') {
        let before = null;
        try {
          before = sha(await readFile(file));
        } catch {}
        if (before !== input.expectedHash) {
          throw Object.assign(new Error('file_conflict'), { code: 'file_conflict' });
        }
        const bytes = Buffer.from(input.base64, 'base64');
        await mkdir(join(file, '..'), { recursive: true });
        await writeFile(file, bytes);
        return { hash: sha(bytes) };
      }
      throw new Error(`Unexpected broker method: ${method}`);
    },
  };
  return broker;
}

const packageDir = fileURLToPath(new URL('..', import.meta.url));
if (!existsSync(join(packageDir, 'dist/resources.json'))) {
  execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: packageDir, stdio: 'inherit' });
}

test('pi-pencil unified revisions: AI edit -> human edit -> arbitrary historical restore -> sibling isolation & diskSync', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pencil-rev-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkgRoot = join(dir, 'package');
  const cwd = join(dir, 'workspace');
  await mkdir(cwd, { recursive: true });
  await cp(new URL('../package.json', import.meta.url), join(pkgRoot, 'package.json'));
  await cp(new URL('../dist/', import.meta.url), join(pkgRoot, 'dist'), { recursive: true });

  const { createRuntime } = await import(join(pkgRoot, 'dist/runtime.js'));
  const broker = fakeRevisionsBroker(cwd);
  const rt = await createRuntime({ pluginId: '@chengzhiyi/pi-pencil', version: '0.0.12', generation: 1, broker });
  t.after(() => rt.dispose());

  let n = 0;
  const call = (kind, action, input = {}) =>
    rt.invoke({
      requestId: `rev-r${++n}`,
      generation: 1,
      scope: { cwd, workspaceId: 'ws-1', sessionId: 'sess-1' },
      kind,
      action,
      input,
    });

  // 1. Create two sibling designs A & B via AI tool
  const appliedA1 = JSON.parse((await call('tool', 'apply', { title: 'Login v1', ops: SCREEN_A })).content[0].text);
  const docA = appliedA1.docId;
  const appliedB1 = JSON.parse((await call('tool', 'apply', { title: 'Settings v1', ops: SCREEN_B })).content[0].text);
  const docB = appliedB1.docId;

  const revsAInitial = broker.revisions.get(`workspace:${docA}`) ?? [];
  const revsBInitial = broker.revisions.get(`workspace:${docB}`) ?? [];
  assert.equal(revsAInitial.length, 1);
  assert.equal(revsBInitial.length, 1);
  assert.equal(revsAInitial[0].format, 'pencil/fig/v1');
  assert.equal(revsAInitial[0].encoding, 'base64');
  assert.equal(revsAInitial[0].actor, 'agent');

  // Capture v1 .fig snapshot for simulating a later human sync
  const figA1 = (await call('action', 'get', { docId: docA })).fig;

  // 2. AI edit on Design A (rename screen Login -> Sign in)
  const screenA = (await call('tool', 'inspect', { docId: docA, depth: 2 })).nodes.find((x) => x.untrusted?.name === 'Login');
  await call('tool', 'apply', {
    docId: docA,
    title: 'Rename screen to Sign in',
    baseRev: 1,
    ops: [{ op: 'update', id: screenA.id, props: { name: 'Sign in' } }],
  });
  const revsAfterAi = broker.revisions.get(`workspace:${docA}`) ?? [];
  assert.equal(revsAfterAi.length, 2, 'baseline deduped, AI edit recorded as v2');
  assert.equal(revsAfterAi[1].actor, 'agent');
  assert.equal(revsAfterAi[1].summary, 'Rename screen to Sign in');

  // 3. Human edit on Design A via sync (different .fig bytes — e.g. reverting back to figA1 via human edit, then a second rapid sync coalesces)
  // First create a distinct .fig by running another AI edit? Better: create a third temporary design or reuse docB's .fig?
  // Using docB's fig bytes as a valid distinct human-edited .fig snapshot for Design A!
  const figHuman1 = (await call('action', 'get', { docId: docB })).fig;
  await call('action', 'sync', { docId: docA, baseRev: 2, fig: figHuman1 });
  const revsAfterHuman1 = broker.revisions.get(`workspace:${docA}`) ?? [];
  assert.equal(revsAfterHuman1.length, 3);
  assert.equal(revsAfterHuman1[2].actor, 'human');
  assert.equal(revsAfterHuman1[2].coalesceKey, `human:sync:${docA}`);

  // Rapid second human sync coalesces onto v3
  await call('action', 'sync', { docId: docA, baseRev: 3, fig: figA1 });
  const revsAfterHuman2 = broker.revisions.get(`workspace:${docA}`) ?? [];
  assert.equal(revsAfterHuman2.length, 3, 'rapid human syncs coalesce with coalesceKey');
  // One more sync back to figHuman1 so Design A currently differs from v1 (Login) and v2 (Sign in)
  await call('action', 'sync', { docId: docA, baseRev: 4, fig: figHuman1 });

  // Legacy single-step revert must still refuse after human edits
  await assert.rejects(call('action', 'revert', { docId: docA }), (e) => e.reason === 'not_revertible');

  // Tool invocation of revision_restore MUST be rejected
  await assert.rejects(
    call('tool', HOSTED_REVISION_RESTORE_ACTION, { entityId: docA, targetRevId: revsAfterAi[1].revId }),
    (e) => e.status === 403 && e.reason === 'human_only',
  );

  // 4. Arbitrary historical restore: restore Design A to v2 ("Sign in") even though human edited afterwards!
  const restoreToV2 = await call('action', HOSTED_REVISION_RESTORE_ACTION, {
    entityId: `pencil:${docA}`, // verify panelAlias prefix stripping too
    targetRevId: revsAfterAi[1].revId,
  });
  assert.equal(restoreToV2.entityId, docA);
  assert.equal(restoreToV2.restoredToRevId, revsAfterAi[1].revId);
  assert.equal(restoreToV2.restoredToSeq, 2);
  assert.equal(restoreToV2.newSeq, 4);
  assert.equal(restoreToV2.diskSync, 'none');

  const inspectA2 = await call('tool', 'inspect', { docId: docA, depth: 2 });
  assert.ok(inspectA2.nodes.some((x) => x.untrusted?.name === 'Sign in'), 'Design A restored to v2 Sign in');

  // Restore all the way back to v1 ("Login")
  const restoreToV1 = await call('action', HOSTED_REVISION_RESTORE_ACTION, {
    entityId: docA,
    targetRevId: revsAfterAi[0].revId,
  });
  assert.equal(restoreToV1.restoredToSeq, 1);
  assert.equal(restoreToV1.newSeq, 5);
  const inspectA1 = await call('tool', 'inspect', { docId: docA, depth: 2 });
  assert.ok(inspectA1.nodes.some((x) => x.untrusted?.name === 'Login'), 'Design A restored all the way back to v1 Login');
  assert.ok(!inspectA1.nodes.some((x) => x.untrusted?.name === 'Sign in'));

  // Forward-restore to v3 (human edit) works too
  const revsBeforeForward = broker.revisions.get(`workspace:${docA}`) ?? [];
  assert.equal(revsBeforeForward.at(-1).actor, 'revert');
  assert.equal(revsBeforeForward.at(-1).revertedFromRevId, revsAfterAi[0].revId);

  // Verify sibling Design B is completely untouched
  const gotB = await call('action', 'get', { docId: docB });
  assert.equal(gotB.rev, 1);
  assert.equal((broker.revisions.get(`workspace:${docB}`) ?? []).length, 1);
  const inspectB = await call('tool', 'inspect', { docId: docB, depth: 2 });
  assert.ok(inspectB.nodes.some((x) => x.untrusted?.name === 'Settings'), 'Sibling Design B is isolated and untouched');

  // 5. Workspace `.fig` file binding + diskSync ("synced" and "dirty")
  await call('action', 'save', { docId: docA, path: 'designs/a.fig' });
  await call('action', 'save', { docId: docB, path: 'designs/b.fig' });
  const diskBHashBefore = sha(await readFile(join(cwd, 'designs/b.fig')));

  const fileRevsA1 = broker.revisions.get('workspace:file:designs/a.fig') ?? [];
  assert.equal(fileRevsA1.length, 1, 'saving binds file:designs/a.fig revision stream');

  // AI edit on saved Design A updates BOTH docA and file:designs/a.fig streams
  const currentA = await call('tool', 'inspect', { docId: docA, depth: 2 });
  const loginFrame = currentA.nodes.find((x) => x.untrusted?.name === 'Login');
  await call('tool', 'apply', {
    docId: docA,
    title: 'Rename to Auth',
    baseRev: currentA.rev,
    ops: [{ op: 'update', id: loginFrame.id, props: { name: 'Auth' } }],
  });
  await call('action', 'save', { docId: docA });
  const fileRevsA2 = broker.revisions.get('workspace:file:designs/a.fig') ?? [];
  assert.equal(fileRevsA2.length, 2);
  assert.equal(fileRevsA2[1].actor, 'agent');

  // Restore via file:designs/a.fig when disk matches diskHash -> diskSync: "synced"
  const fileRestoreSynced = await call('action', HOSTED_REVISION_RESTORE_ACTION, {
    entityId: 'file:designs/a.fig',
    targetRevId: fileRevsA2[0].revId,
  });
  assert.equal(fileRestoreSynced.entityId, 'file:designs/a.fig');
  assert.equal(fileRestoreSynced.diskSync, 'synced');
  assert.equal(fileRestoreSynced.newSeq, 3);

  const restoredDiskBytes = await readFile(join(cwd, 'designs/a.fig'));
  const gotAAfterDiskSync = await call('action', 'get', { docId: docA });
  assert.equal(sha(restoredDiskBytes), sha(Buffer.from(gotAAfterDiskSync.fig, 'base64')), 'workspace .fig file synced to restored bytes');
  assert.equal(gotAAfterDiskSync.savedRev, gotAAfterDiskSync.rev);
  assert.equal(sha(await readFile(join(cwd, 'designs/b.fig'))), diskBHashBefore, 'sibling designs/b.fig untouched');

  // External disk edit -> restore marks diskSync: "dirty" and does not overwrite external bytes
  await writeFile(join(cwd, 'designs/a.fig'), 'external-modification');
  const fileRestoreDirty = await call('action', HOSTED_REVISION_RESTORE_ACTION, {
    entityId: 'file:designs/a.fig',
    targetRevId: fileRevsA2[1].revId,
  });
  assert.equal(fileRestoreDirty.diskSync, 'dirty');
  assert.equal(await readFile(join(cwd, 'designs/a.fig'), 'utf8'), 'external-modification', 'external disk edit preserved');

  // Error cases: unknown revId & incompatible format
  await assert.rejects(
    call('action', HOSTED_REVISION_RESTORE_ACTION, { entityId: docA, targetRevId: 'rev_999' }),
    (e) => e.status === 404 && e.reason === 'rev_not_found',
  );
  broker.revisions.get(`workspace:${docA}`).push({
    revId: 'rev_bad',
    seq: 99,
    entityId: docA,
    scope: 'workspace',
    actor: 'human',
    summary: 'bad',
    format: 'other/v1',
    encoding: 'json',
    sha256: '0'.repeat(64),
    bytes: 2,
    createdAt: Date.now(),
    payload: { format: 'other/v1', encoding: 'json', data: {} },
  });
  await assert.rejects(
    call('action', HOSTED_REVISION_RESTORE_ACTION, { entityId: docA, targetRevId: 'rev_bad' }),
    (e) => e.status === 409 && e.reason === 'incompatible_snapshot',
  );
});
