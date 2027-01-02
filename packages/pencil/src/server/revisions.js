// Unified revision adapter for @chengzhiyi/pi-pencil (`revisions` capability).
// Stores lossless native `.fig` binary snapshots (base64, format "pencil/fig/v1") isolated per
// design (`docId` and `file:<path>` when bound to a workspace `.fig` file) and handles arbitrary
// historical restore via `HOSTED_REVISION_RESTORE_ACTION`.
import { createHash } from 'node:crypto';
import {
  HOSTED_REVISION_RESTORE_ACTION,
  hostedFileContentId,
  isHostedRevisionRestoreInput,
  normalizeRevisionEntityId,
  recordAiEditRevisions,
  recordRevisionBestEffort,
} from '@chengzhiyi/pi-web-protocol';
import { readFig } from '../adapter/engine.js';

export const PENCIL_REVISION_FORMAT = 'pencil/fig/v1';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const unb64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));
const normalizeRelPath = (p) => (typeof p === 'string' ? p.trim().replaceAll('\\', '/').replace(/^\.?\/+/, '') : '');

export function buildPencilRevisionPayload(figBase64) {
  if (typeof figBase64 !== 'string' || !figBase64.length) return null;
  return {
    format: PENCIL_REVISION_FORMAT,
    encoding: 'base64',
    data: figBase64,
  };
}

export function pencilRevisionEntityIds(design) {
  const ids = [design.docId];
  const rel = normalizeRelPath(design.path);
  if (rel) {
    try {
      const fileId = hostedFileContentId(rel);
      if (!ids.includes(fileId)) ids.push(fileId);
    } catch {
      /* ignore non-normalizable path */
    }
  }
  return ids;
}

export async function recordPencilRevision(broker, design, opts) {
  const payload = buildPencilRevisionPayload(design?.fig);
  if (!payload) return null;
  let primary = null;
  for (const entityId of pencilRevisionEntityIds(design)) {
    const res = await recordRevisionBestEffort(broker, {
      entityId,
      scope: 'workspace',
      title: design.title,
      actor: opts.actor,
      summary: opts.summary,
      ...(opts.sourceAction ? { sourceAction: opts.sourceAction } : {}),
      pluginRev: design.rev,
      ...(opts.coalesceKey ? { coalesceKey: `${opts.coalesceKey}:${entityId}` } : {}),
      ...(opts.revertedFromRevId ? { revertedFromRevId: opts.revertedFromRevId } : {}),
      payload,
    });
    if (entityId === design.docId) primary = res;
  }
  return primary;
}

export async function recordPencilAiEditRevisions(broker, before, after, opts) {
  const afterPayload = buildPencilRevisionPayload(after?.fig);
  if (!afterPayload) return null;
  const beforePayload = before?.fig ? buildPencilRevisionPayload(before.fig) : null;
  let primary = null;
  for (const entityId of pencilRevisionEntityIds(after)) {
    const res = await recordAiEditRevisions(broker, {
      entityId,
      scope: 'workspace',
      title: after.title,
      sourceAction: opts.sourceAction,
      summary: opts.summary,
      beforePayload,
      beforePluginRev: before?.rev,
      beforeTitle: before?.title,
      afterPayload,
      afterPluginRev: after.rev,
    });
    if (entityId === after.docId) primary = res.applied;
  }
  return primary;
}

export async function restorePencilRevision({
  broker,
  rawInput,
  loadDesign,
  findDesignByPath,
  writeDesign,
  fail,
}) {
  if (!isHostedRevisionRestoreInput(rawInput)) {
    fail('Invalid revision restore request', 400, 'invalid_input');
  }
  const entityId = normalizeRevisionEntityId(rawInput.entityId, 'pencil:');
  if (!entityId) fail('Invalid design entityId', 400, 'invalid_input');

  const loaded = entityId.startsWith('file:')
    ? await findDesignByPath(entityId.slice('file:'.length))
    : await loadDesign(entityId);
  if (!loaded) fail(`Design entity "${entityId}" not found`, 404, 'design_unavailable');

  const { rec, design } = loaded;
  const preferredScope = rawInput.scope ?? 'workspace';
  let snapshot = await broker.call('revisions.get', {
    entityId,
    scope: preferredScope,
    revId: rawInput.targetRevId,
  });
  if (!snapshot && !rawInput.scope) {
    const altScope = preferredScope === 'workspace' ? 'session' : 'workspace';
    snapshot = await broker.call('revisions.get', {
      entityId,
      scope: altScope,
      revId: rawInput.targetRevId,
    });
  }
  if (!snapshot) fail(`Revision ${rawInput.targetRevId} not found`, 404, 'rev_not_found');
  if (snapshot.payload?.format !== PENCIL_REVISION_FORMAT || snapshot.payload?.encoding !== 'base64') {
    fail(`Incompatible snapshot format: ${snapshot.payload?.format}`, 409, 'incompatible_snapshot');
  }
  const figBase64 = snapshot.payload.data;
  if (typeof figBase64 !== 'string' || !figBase64.length) {
    fail('Corrupt design snapshot payload', 409, 'invalid_snapshot');
  }
  try {
    await readFig(unb64(figBase64));
  } catch (err) {
    fail(`Corrupt .fig snapshot payload: ${err?.message ?? err}`, 409, 'invalid_snapshot');
  }

  const before = design.fig;
  design.fig = figBase64;
  if (typeof snapshot.title === 'string' && snapshot.title.trim()) {
    design.title = snapshot.title.trim().slice(0, 120);
  }
  design.rev += 1;
  const revertSummary = `Reverted to v${snapshot.seq}`;
  design.batches = [
    ...(design.batches ?? []),
    { kind: 'revert', title: `v${snapshot.seq}`, appliedRev: design.rev, before },
  ].slice(-10);
  const updatedRec = await writeDesign(design.docId, rec, design);

  let diskSync = 'none';
  if (design.path) {
    try {
      const currentDisk = await broker.call('workspace.read', { path: design.path, encoding: 'base64' }).catch(() => null);
      if (currentDisk && design.diskHash && currentDisk.hash === design.diskHash) {
        const bytes = unb64(design.fig);
        const saved = await broker.call('workspace.commit', {
          path: design.path,
          base64: design.fig,
          expectedHash: design.diskHash,
        });
        if (saved.hash !== sha(bytes)) fail('Saved hash mismatch', 500);
        design.diskHash = saved.hash;
        design.savedRev = design.rev;
        await writeDesign(design.docId, updatedRec, design);
        diskSync = 'synced';
      } else {
        diskSync = 'dirty';
      }
    } catch {
      diskSync = 'dirty';
    }
  }

  const nextPayload = buildPencilRevisionPayload(design.fig);
  const recordedScope = snapshot.scope ?? preferredScope;
  const recorded = await broker.call('revisions.record', {
    entityId,
    scope: recordedScope,
    title: design.title,
    actor: 'revert',
    summary: revertSummary,
    sourceAction: HOSTED_REVISION_RESTORE_ACTION,
    pluginRev: design.rev,
    revertedFromRevId: snapshot.revId,
    payload: nextPayload,
  });

  const aliasEntityIds = [];
  // Keep secondary alias (`docId` <-> `file:<path>`) in sync if both exist.
  for (const altId of pencilRevisionEntityIds(design)) {
    if (altId === entityId && recordedScope === 'workspace') continue;
    if (altId !== entityId && !aliasEntityIds.includes(altId)) {
      aliasEntityIds.push(altId);
    }
    await recordRevisionBestEffort(broker, {
      entityId: altId,
      scope: 'workspace',
      title: design.title,
      actor: 'revert',
      summary: revertSummary,
      sourceAction: HOSTED_REVISION_RESTORE_ACTION,
      pluginRev: design.rev,
      revertedFromRevId: snapshot.revId,
      payload: nextPayload,
    });
  }

  return {
    entityId,
    ...(aliasEntityIds.length > 0 ? { aliasEntityIds } : {}),
    restoredToRevId: snapshot.revId,
    restoredToSeq: snapshot.seq,
    newRevId: recorded.meta.revId,
    newSeq: recorded.meta.seq,
    pluginRev: design.rev,
    title: design.title,
    diskSync,
  };
}
