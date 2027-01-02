/**
 * Unified `revisions` capability adapter for `@chengzhiyi/pi-3d`.
 * - Stores ONLY lightweight `.pi3d` scene JSON (`stage3d/scene/v1`); NEVER inlines heavy `.glb`/texture/audio/video bytes.
 * - Optionally attaches known external workspace asset refs (`externalRefs`) when sha256/bytes are already known.
 * - Isolates every scene by `entityId` (`sceneId` in `"session"` scope + `file:<path>` in `"workspace"` scope when bound).
 * - Restores ONLY the targeted scene inside the multi-scene checkpoint without touching sibling scenes.
 */
import { createHash } from 'node:crypto';
import {
  HOSTED_REVISION_RESTORE_ACTION,
  hostedFileContentId,
  isHostedRevisionRestoreInput,
  isRevisionExternalRef,
  normalizeRevisionEntityId,
  recordAiEditRevisions,
  recordRevisionBestEffort,
  REVISION_LIMITS,
  type HostedBroker,
  type HostedRevisionRestoreResult,
  type RevisionExternalRef,
  type RevisionPayload,
  type RevisionScope,
} from '@chengzhiyi/pi-web-protocol';
import {
  isRecord,
  normalizeSceneWithDiagnostics,
  Scene3DError,
  type Scene3DRecord,
} from '../contract/types.ts';
import type { SceneWorkspaceIO } from './files.ts';
import type { StoreCheckpoint } from './store.ts';

export const STAGE3D_REVISION_FORMAT = 'stage3d/scene/v1' as const;

export function sanitizeExternalRefs(refs?: readonly RevisionExternalRef[]): RevisionExternalRef[] | undefined {
  if (!Array.isArray(refs) || refs.length === 0) return undefined;
  const seen = new Set<string>();
  const out: RevisionExternalRef[] = [];
  for (const ref of refs) {
    if (!isRevisionExternalRef(ref)) continue;
    if (seen.has(ref.path)) continue;
    seen.add(ref.path);
    out.push({ path: ref.path, sha256: ref.sha256, bytes: ref.bytes });
    if (out.length >= REVISION_LIMITS.maxExternalRefs) break;
  }
  return out.length > 0 ? out : undefined;
}

export function buildSceneRevisionPayload(
  record: Pick<Scene3DRecord, 'title' | 'scene'>,
  externalRefs?: readonly RevisionExternalRef[],
): RevisionPayload {
  const validRefs = sanitizeExternalRefs(externalRefs);
  return {
    format: STAGE3D_REVISION_FORMAT,
    encoding: 'json',
    data: {
      title: record.title,
      scene: record.scene,
    },
    ...(validRefs ? { externalRefs: validRefs } : {}),
  };
}

export function entityTargetsForScene(
  record: Pick<Scene3DRecord, 'sceneId' | 'workspacePath'>,
): Array<{ entityId: string; scope: RevisionScope }> {
  const targets: Array<{ entityId: string; scope: RevisionScope }> = [
    { entityId: record.sceneId, scope: 'session' },
  ];
  if (record.workspacePath) {
    try {
      targets.push({ entityId: hostedFileContentId(record.workspacePath), scope: 'workspace' });
    } catch {
      /* ignore non-normalizable path */
    }
  }
  return targets;
}

export function hasSceneContentChanged(
  before: Pick<Scene3DRecord, 'title' | 'scene'>,
  after: Pick<Scene3DRecord, 'title' | 'scene'>,
): boolean {
  return before.title !== after.title || JSON.stringify(before.scene) !== JSON.stringify(after.scene);
}

function extractVerifiedBundleRefs(rawAssets: unknown): RevisionExternalRef[] | undefined {
  if (!Array.isArray(rawAssets)) return undefined;
  const refs: RevisionExternalRef[] = [];
  for (const item of rawAssets) {
    if (!isRecord(item)) continue;
    const path = typeof item.resolvedPath === 'string' ? item.resolvedPath : '';
    const sha256 = typeof item.sha256 === 'string' ? item.sha256 : '';
    const bytes = typeof item.bytes === 'number' ? item.bytes : -1;
    if (path && sha256 && Number.isSafeInteger(bytes) && bytes >= 0) {
      refs.push({ path, sha256, bytes });
    }
  }
  return sanitizeExternalRefs(refs);
}

function extractSceneIdFromResult(kind: 'tool' | 'action', action: string, result: unknown): string | null {
  if (!isRecord(result)) return null;
  if (kind === 'tool') {
    const details = isRecord(result.details) ? result.details : null;
    return details && typeof details.sceneId === 'string' ? details.sceneId : null;
  }
  if (action === 'import_glb' || action === 'import_bundle') {
    const rec = isRecord(result.record) ? result.record : null;
    return rec && typeof rec.sceneId === 'string' ? rec.sceneId : null;
  }
  return typeof result.sceneId === 'string' ? result.sceneId : null;
}

function summarizePatch(afterRecord: Scene3DRecord, input: Record<string, unknown>, result: unknown): string {
  const details = isRecord(result) && isRecord(result.details) ? result.details : null;
  const applied = Array.isArray(details?.appliedSummary)
    ? details.appliedSummary.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  if (applied.length > 0) {
    return `Patched "${afterRecord.title}" (${applied.join('; ')})`;
  }
  const note = typeof input.note === 'string' ? input.note.trim() : '';
  if (note) {
    return `Patched "${afterRecord.title}": ${note}`;
  }
  return `Patched "${afterRecord.title}"`;
}

export async function recordSceneRevisionAfterInvocation(params: {
  broker: HostedBroker;
  kind: 'tool' | 'action';
  action: string;
  input: Record<string, unknown>;
  result: unknown;
  before: StoreCheckpoint;
  after: StoreCheckpoint;
}): Promise<void> {
  const { broker, kind, action, input, result, before, after } = params;
  const sceneId = extractSceneIdFromResult(kind, action, result);
  if (!sceneId) return;

  const afterRecord = after.scenes.find((s) => s.sceneId === sceneId);
  if (!afterRecord) return;
  const beforeRecord = before.scenes.find((s) => s.sceneId === sceneId);
  const targets = entityTargetsForScene(afterRecord);

  if (kind === 'tool') {
    if (action === 'create') {
      const count = afterRecord.scene.objects.length;
      const summary = `Created "${afterRecord.title}" (${count} object${count === 1 ? '' : 's'})`;
      const afterPayload = buildSceneRevisionPayload(afterRecord);
      for (const target of targets) {
        await recordAiEditRevisions(broker, {
          entityId: target.entityId,
          scope: target.scope,
          title: afterRecord.title,
          sourceAction: 'scene3d_create',
          summary,
          beforePayload: null,
          afterPayload,
          afterPluginRev: afterRecord.revision,
        });
      }
      return;
    }

    if (action === 'patch') {
      if (beforeRecord && !hasSceneContentChanged(beforeRecord, afterRecord)) return;
      const summary = summarizePatch(afterRecord, input, result);
      const beforePayload = beforeRecord ? buildSceneRevisionPayload(beforeRecord) : null;
      const afterPayload = buildSceneRevisionPayload(afterRecord);
      for (const target of targets) {
        await recordAiEditRevisions(broker, {
          entityId: target.entityId,
          scope: target.scope,
          title: afterRecord.title,
          sourceAction: 'scene3d_patch',
          summary,
          beforePayload,
          beforePluginRev: beforeRecord?.revision,
          beforeTitle: beforeRecord?.title,
          afterPayload,
          afterPluginRev: afterRecord.revision,
        });
      }
      return;
    }

    if (action === 'save') {
      const afterPayload = buildSceneRevisionPayload(afterRecord);
      const summary = afterRecord.workspacePath ? `Saved ${afterRecord.workspacePath}` : 'Saved 3D stage';
      for (const target of targets) {
        await recordRevisionBestEffort(broker, {
          entityId: target.entityId,
          scope: target.scope,
          title: afterRecord.title,
          actor: 'agent',
          summary,
          sourceAction: 'scene3d_save',
          pluginRev: afterRecord.revision,
          payload: afterPayload,
        });
      }
      return;
    }

    if (action === 'read') {
      if (typeof input.path !== 'string' || !input.path.trim()) return;
      if (beforeRecord && beforeRecord.revision === afterRecord.revision) return;
      const afterPayload = buildSceneRevisionPayload(afterRecord);
      const summary = afterRecord.workspacePath ? `Opened ${afterRecord.workspacePath}` : `Opened "${afterRecord.title}"`;
      for (const target of targets) {
        await recordRevisionBestEffort(broker, {
          entityId: target.entityId,
          scope: target.scope,
          title: afterRecord.title,
          actor: 'import',
          summary,
          sourceAction: 'scene3d_read',
          pluginRev: afterRecord.revision,
          payload: afterPayload,
        });
      }
      return;
    }

    if (action === 'bundle' && input.mode === 'import') {
      const details = isRecord(result) && isRecord(result.details) ? result.details : null;
      const externalRefs = extractVerifiedBundleRefs(details?.verifiedAssets);
      const afterPayload = buildSceneRevisionPayload(afterRecord, externalRefs);
      for (const target of targets) {
        await recordRevisionBestEffort(broker, {
          entityId: target.entityId,
          scope: target.scope,
          title: afterRecord.title,
          actor: 'import',
          summary: `Imported 3D bundle "${afterRecord.title}"`,
          sourceAction: 'scene3d_bundle',
          pluginRev: afterRecord.revision,
          payload: afterPayload,
        });
      }
    }
    return;
  }

  // UI / host actions (`kind === 'action'`)
  if (action === 'new') {
    const afterPayload = buildSceneRevisionPayload(afterRecord);
    for (const target of targets) {
      await recordRevisionBestEffort(broker, {
        entityId: target.entityId,
        scope: target.scope,
        title: afterRecord.title,
        actor: 'human',
        summary: `Created "${afterRecord.title}"`,
        sourceAction: 'new',
        pluginRev: afterRecord.revision,
        payload: afterPayload,
      });
    }
    return;
  }

  if (action === 'sync') {
    if (beforeRecord && !hasSceneContentChanged(beforeRecord, afterRecord)) return;
    const afterPayload = buildSceneRevisionPayload(afterRecord);
    for (const target of targets) {
      await recordRevisionBestEffort(broker, {
        entityId: target.entityId,
        scope: target.scope,
        title: afterRecord.title,
        actor: 'human',
        summary: 'Manual 3D stage edit',
        sourceAction: 'sync',
        pluginRev: afterRecord.revision,
        coalesceKey: `human:sync:${target.entityId}`,
        payload: afterPayload,
      });
    }
    return;
  }

  if (action === 'resolve_candidate') {
    if (input.mode !== 'accept' || !beforeRecord || !hasSceneContentChanged(beforeRecord, afterRecord)) return;
    const note = beforeRecord.pendingCandidate?.note?.trim();
    const summary = note ? `Accepted AI proposal: ${note}` : `Accepted AI proposal for "${afterRecord.title}"`;
    const beforePayload = buildSceneRevisionPayload(beforeRecord);
    const afterPayload = buildSceneRevisionPayload(afterRecord);
    for (const target of targets) {
      await recordAiEditRevisions(broker, {
        entityId: target.entityId,
        scope: target.scope,
        title: afterRecord.title,
        sourceAction: 'resolve_candidate',
        summary,
        beforePayload,
        beforePluginRev: beforeRecord.revision,
        beforeTitle: beforeRecord.title,
        afterPayload,
        afterPluginRev: afterRecord.revision,
      });
    }
    return;
  }

  if (action === 'open_file') {
    if (beforeRecord && beforeRecord.revision === afterRecord.revision) return;
    const afterPayload = buildSceneRevisionPayload(afterRecord);
    const summary = afterRecord.workspacePath
      ? `Opened ${afterRecord.workspacePath}`
      : afterRecord.sourceModelPath
        ? `Opened ${afterRecord.sourceModelPath}`
        : `Opened "${afterRecord.title}"`;
    for (const target of targets) {
      await recordRevisionBestEffort(broker, {
        entityId: target.entityId,
        scope: target.scope,
        title: afterRecord.title,
        actor: 'import',
        summary,
        sourceAction: 'open_file',
        pluginRev: afterRecord.revision,
        payload: afterPayload,
      });
    }
    return;
  }

  if (action === 'save_file') {
    const afterPayload = buildSceneRevisionPayload(afterRecord);
    const summary = afterRecord.workspacePath ? `Saved ${afterRecord.workspacePath}` : 'Saved 3D stage';
    for (const target of targets) {
      await recordRevisionBestEffort(broker, {
        entityId: target.entityId,
        scope: target.scope,
        title: afterRecord.title,
        actor: 'human',
        summary,
        sourceAction: 'save_file',
        pluginRev: afterRecord.revision,
        payload: afterPayload,
      });
    }
    return;
  }

  if (action === 'import_glb') {
    let externalRefs: RevisionExternalRef[] | undefined;
    if (
      typeof input.base64 === 'string' &&
      isRecord(result) &&
      typeof result.path === 'string' &&
      typeof result.bytes === 'number' &&
      Number.isSafeInteger(result.bytes) &&
      result.bytes >= 0
    ) {
      const sha256 = createHash('sha256').update(Buffer.from(input.base64, 'base64')).digest('hex');
      externalRefs = sanitizeExternalRefs([{ path: result.path, sha256, bytes: result.bytes }]);
    }
    const afterPayload = buildSceneRevisionPayload(afterRecord, externalRefs);
    const summary =
      isRecord(result) && typeof result.path === 'string'
        ? `Imported 3D model ${result.path}`
        : `Imported 3D model into "${afterRecord.title}"`;
    for (const target of targets) {
      await recordRevisionBestEffort(broker, {
        entityId: target.entityId,
        scope: target.scope,
        title: afterRecord.title,
        actor: 'import',
        summary,
        sourceAction: 'import_glb',
        pluginRev: afterRecord.revision,
        payload: afterPayload,
      });
    }
    return;
  }

  if (action === 'import_bundle') {
    const externalRefs = isRecord(result) ? extractVerifiedBundleRefs(result.verifiedAssets) : undefined;
    const afterPayload = buildSceneRevisionPayload(afterRecord, externalRefs);
    for (const target of targets) {
      await recordRevisionBestEffort(broker, {
        entityId: target.entityId,
        scope: target.scope,
        title: afterRecord.title,
        actor: 'import',
        summary: `Imported 3D bundle "${afterRecord.title}"`,
        sourceAction: 'import_bundle',
        pluginRev: afterRecord.revision,
        payload: afterPayload,
      });
    }
  }
}

export async function restoreSceneRevision(
  broker: HostedBroker,
  io: SceneWorkspaceIO,
  scenes: Scene3DRecord[],
  rawInput: unknown,
  guard: () => void,
): Promise<{ scene: Scene3DRecord; result: HostedRevisionRestoreResult }> {
  if (!isHostedRevisionRestoreInput(rawInput)) {
    throw new Scene3DError('无效的版本恢复请求', 400, 'invalid_input');
  }
  const entityId = normalizeRevisionEntityId(rawInput.entityId, 'scene3d:');
  if (!entityId) {
    throw new Scene3DError('无效的 3D 舞台实体标识', 400, 'invalid_input');
  }

  const target = entityId.startsWith('file:')
    ? scenes.find((s) => s.workspacePath === entityId.slice('file:'.length))
    : scenes.find((s) => s.sceneId === entityId);
  if (!target) {
    throw new Scene3DError('找不到对应的 3D 舞台，无法恢复版本', 404, 'scene_unavailable');
  }

  const preferredScope: RevisionScope = rawInput.scope ?? (entityId.startsWith('file:') ? 'workspace' : 'session');
  let snapshot = await broker.call('revisions.get', {
    entityId,
    scope: preferredScope,
    revId: rawInput.targetRevId,
  });
  if (!snapshot && !rawInput.scope) {
    const altScope: RevisionScope = preferredScope === 'workspace' ? 'session' : 'workspace';
    snapshot = await broker.call('revisions.get', {
      entityId,
      scope: altScope,
      revId: rawInput.targetRevId,
    });
  }
  if (!snapshot) {
    throw new Scene3DError(`未找到历史版本 ${rawInput.targetRevId}`, 404, 'rev_not_found');
  }
  if (snapshot.payload.format !== STAGE3D_REVISION_FORMAT || snapshot.payload.encoding !== 'json') {
    throw new Scene3DError(`不兼容的快照格式: ${snapshot.payload.format}`, 409, 'incompatible_snapshot');
  }
  const rawData = snapshot.payload.data as { title?: unknown; scene?: unknown } | null;
  if (!rawData || typeof rawData !== 'object' || !isRecord(rawData.scene)) {
    throw new Scene3DError('快照数据损坏', 409, 'invalid_snapshot');
  }

  const norm = normalizeSceneWithDiagnostics(rawData.scene, { basePath: target.workspacePath });
  const restoredTitle =
    typeof rawData.title === 'string' && rawData.title.trim()
      ? rawData.title.trim()
      : norm.doc.title || target.title;
  norm.doc.title = restoredTitle;

  // Mutate ONLY the targeted scene record; sibling scenes in `scenes` stay untouched.
  target.scene = norm.doc;
  target.title = restoredTitle;
  target.pendingCandidate = null;
  target.revision += 1;
  target.updatedAt = new Date().toISOString();
  if (norm.warnings.length > 0) {
    target.warnings = norm.warnings;
  } else {
    delete target.warnings;
  }

  let diskSync: 'synced' | 'dirty' | 'none' = 'none';
  if (target.workspacePath) {
    try {
      const currentDisk = await io.readSceneIfExists(target.workspacePath).catch(() => null);
      if (currentDisk && target.fileHash && currentDisk.hash === target.fileHash) {
        const saved = await io.saveScene(target.workspacePath, target.scene, target.fileHash, guard);
        target.fileHash = saved.hash;
        diskSync = 'synced';
      } else {
        diskSync = 'dirty';
      }
    } catch {
      diskSync = 'dirty';
    }
  }

  const nextPayload = buildSceneRevisionPayload(target, snapshot.payload.externalRefs);
  const summary = `Reverted to v${snapshot.seq}`;
  const recorded = await broker.call('revisions.record', {
    entityId,
    scope: snapshot.scope,
    title: target.title,
    actor: 'revert',
    summary,
    sourceAction: HOSTED_REVISION_RESTORE_ACTION,
    pluginRev: target.revision,
    revertedFromRevId: snapshot.revId,
    payload: nextPayload,
  });

  const aliasEntityIds: string[] = [];
  // Keep secondary alias (sceneId <-> file:<workspacePath>) in sync when bound.
  for (const alias of entityTargetsForScene(target)) {
    if (alias.entityId === entityId && alias.scope === snapshot.scope) continue;
    if (alias.entityId !== entityId && !aliasEntityIds.includes(alias.entityId)) {
      aliasEntityIds.push(alias.entityId);
    }
    await recordRevisionBestEffort(broker, {
      entityId: alias.entityId,
      scope: alias.scope,
      title: target.title,
      actor: 'revert',
      summary,
      sourceAction: HOSTED_REVISION_RESTORE_ACTION,
      pluginRev: target.revision,
      revertedFromRevId: snapshot.revId,
      payload: nextPayload,
    });
  }

  return {
    scene: target,
    result: {
      entityId,
      ...(aliasEntityIds.length > 0 ? { aliasEntityIds } : {}),
      restoredToRevId: snapshot.revId,
      restoredToSeq: snapshot.seq,
      newRevId: recorded.meta.revId,
      newSeq: recorded.meta.seq,
      pluginRev: target.revision,
      title: target.title,
      diskSync,
    },
  };
}
