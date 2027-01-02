import {
  hostedFileContentId,
  recordAiEditRevisions,
  recordRevisionBestEffort,
  type HostedBroker,
  type RevisionActor,
  type RevisionPayload,
  type RevisionRecordResult,
} from '@chengzhiyi/pi-web-protocol';
import type { DocRecord } from '../contract/types.ts';

export const DOCS_REVISION_FORMAT = 'docs/markdown/v1' as const;

export function buildDocRevisionPayload(record: Pick<DocRecord, 'title' | 'markdown'>): RevisionPayload {
  return {
    format: DOCS_REVISION_FORMAT,
    encoding: 'json',
    data: {
      title: record.title,
      markdown: record.markdown,
    },
  };
}

export function docRevisionEntityIds(record: Pick<DocRecord, 'docId' | 'path'>): string[] {
  const ids = [record.docId];
  if (record.path) {
    try {
      const fileId = hostedFileContentId(record.path);
      if (!ids.includes(fileId)) ids.push(fileId);
    } catch {
      /* ignore non-normalizable path */
    }
  }
  return ids;
}

export async function recordDocRevision(
  broker: HostedBroker,
  record: DocRecord,
  opts: {
    actor: RevisionActor;
    summary: string;
    sourceAction?: string;
    coalesceKey?: string;
    revertedFromRevId?: string;
  },
): Promise<RevisionRecordResult | null> {
  const payload = buildDocRevisionPayload(record);
  let primary: RevisionRecordResult | null = null;
  for (const entityId of docRevisionEntityIds(record)) {
    const res = await recordRevisionBestEffort(broker, {
      entityId,
      scope: 'workspace',
      title: record.title,
      actor: opts.actor,
      summary: opts.summary,
      ...(opts.sourceAction ? { sourceAction: opts.sourceAction } : {}),
      pluginRev: record.rev,
      ...(opts.coalesceKey ? { coalesceKey: `${opts.coalesceKey}:${entityId}` } : {}),
      ...(opts.revertedFromRevId ? { revertedFromRevId: opts.revertedFromRevId } : {}),
      payload,
    });
    if (entityId === record.docId) primary = res;
  }
  return primary;
}

export async function recordDocAiEditRevisions(
  broker: HostedBroker,
  before: Pick<DocRecord, 'title' | 'markdown' | 'rev'>,
  after: DocRecord,
  opts: { sourceAction: string; summary: string },
): Promise<RevisionRecordResult | null> {
  const beforePayload = buildDocRevisionPayload(before);
  const afterPayload = buildDocRevisionPayload(after);
  let primary: RevisionRecordResult | null = null;
  for (const entityId of docRevisionEntityIds(after)) {
    const res = await recordAiEditRevisions(broker, {
      entityId,
      scope: 'workspace',
      title: after.title,
      sourceAction: opts.sourceAction,
      summary: opts.summary,
      beforePayload,
      beforePluginRev: before.rev,
      beforeTitle: before.title,
      afterPayload,
      afterPluginRev: after.rev,
    });
    if (entityId === after.docId) primary = res.applied;
  }
  return primary;
}
