import {
  hostedFileContentId,
  recordAiEditRevisions,
  recordRevisionBestEffort,
  type HostedBroker,
  type RevisionActor,
  type RevisionPayload,
  type RevisionRecordResult,
} from '@chengzhiyi/pi-web-protocol';
import type { WorkbookRecord } from '../contract/types.ts';

export const SHEETS_REVISION_FORMAT = 'sheets/workbook/v1' as const;

export function buildSheetRevisionPayload(
  record: Pick<WorkbookRecord, 'title' | 'workbook' | 'humanEditedCells'>,
): RevisionPayload {
  return {
    format: SHEETS_REVISION_FORMAT,
    encoding: 'json',
    data: {
      title: record.title,
      workbook: structuredClone(record.workbook),
      humanEditedCells: structuredClone(record.humanEditedCells),
    },
  };
}

export function sheetRevisionEntityIds(record: Pick<WorkbookRecord, 'docId' | 'path'>): string[] {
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

export async function recordSheetRevision(
  broker: HostedBroker,
  record: WorkbookRecord,
  opts: {
    actor: RevisionActor;
    summary: string;
    sourceAction?: string;
    coalesceKey?: string;
    revertedFromRevId?: string;
  },
): Promise<RevisionRecordResult | null> {
  const payload = buildSheetRevisionPayload(record);
  let primary: RevisionRecordResult | null = null;
  for (const entityId of sheetRevisionEntityIds(record)) {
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

export async function recordSheetAiEditRevisions(
  broker: HostedBroker,
  before: Pick<WorkbookRecord, 'title' | 'workbook' | 'humanEditedCells' | 'rev'>,
  after: WorkbookRecord,
  opts: { sourceAction: string; summary: string },
): Promise<RevisionRecordResult | null> {
  const beforePayload = buildSheetRevisionPayload(before);
  const afterPayload = buildSheetRevisionPayload(after);
  let primary: RevisionRecordResult | null = null;
  for (const entityId of sheetRevisionEntityIds(after)) {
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
