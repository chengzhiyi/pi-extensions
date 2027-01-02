/**
 * Hosted v2 backend runtime for @chengzhiyi/pi-sheets.
 * Manages Univer workbooks in workspace state via broker CAS, imports/exports local
 * .xlsx / .csv / .pisheet files via workspace broker calls, and enforces human-edit
 * cell protection so Agent patches never silently overwrite human modifications.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  HOSTED_REVISION_RESTORE_ACTION,
  isHostedRevisionRestoreInput,
  normalizeRevisionEntityId,
  type CreateHostedRuntime,
  type HostedInvocation,
  type HostedRevisionRestoreResult,
  type HostedRuntime,
  type HostedRuntimeContext,
  type HostedStateRecord,
  type RevisionActor,
} from '@chengzhiyi/pi-web-protocol';
import { DOC_ID_RE, sheetTools, validatePatchOps, validateSheetSeeds } from '../contract/tools.ts';
import type {
  HumanLockMap,
  PatchProposal,
  SheetPatchOp,
  SheetWorkbookData,
  WorkbookRecord,
  WorkbookSummary,
} from '../contract/types.ts';
import { cellLockKey, coordToA1, parseA1 } from '../workbook/a1.ts';
import { csvStringToCell, parseCsv, worksheetToCsv } from '../workbook/csv.ts';
import { recalculateWorkbook } from '../workbook/formula.ts';
import {
  analyzePatch,
  applyPatchOps,
  cellSummary,
  createWorkbookData,
  findWorksheet,
  normalizeWorkbookData,
  readWorksheetView,
  recordHumanEdits,
} from '../workbook/model.ts';
import { exportXlsxBuffer, importXlsxBuffer } from '../workbook/xlsx.ts';
import {
  SHEETS_REVISION_FORMAT,
  buildSheetRevisionPayload,
  recordSheetAiEditRevisions,
  recordSheetRevision,
  sheetRevisionEntityIds,
} from './revisions.ts';

export const SHEET_SCHEMA = 1;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_PROPOSALS = 20;
const MAX_UPLOAD_CHARS = Math.ceil(32 * 1024 * 1024 * 1.4) + 64 * 1024;
const MAX_UPLOAD_CHUNKS = 64;
const MAX_UPLOADS = 4;
const UPLOAD_TTL_MS = 5 * 60_000;

const HUMAN_ONLY = new Set([
  'create',
  'open',
  'import_file',
  'sync',
  'resolve_proposal',
  'unlock_cells',
  'lock_cells',
  'revert',
  HOSTED_REVISION_RESTORE_ACTION,
  'rename',
  'save',
  'export_bytes',
  'upload',
]);

class SheetRuntimeError extends Error {
  status: number;
  reason?: string;
  details?: Record<string, unknown>;

  constructor(message: string, status = 400, reason?: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'SheetRuntimeError';
    this.status = status;
    this.reason = reason;
    this.details = details;
  }
}

function fail(message: string, status = 400, reason?: string, details?: Record<string, unknown>): never {
  throw new SheetRuntimeError(message, status, reason, details);
}

const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');
const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
const fromBase64 = (b64: string): Uint8Array => new Uint8Array(Buffer.from(b64, 'base64'));

function titleFromPath(path: string): string {
  const base = path.split('/').pop() ?? path;
  return base.replace(/\.[^.]+$/, '').trim().slice(0, 120) || 'Untitled Workbook';
}

function sanitizeFileStem(title: string, fallback: string): string {
  const cleaned = title
    .replace(/[^\w\u4e00-\u9fff-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return cleaned || fallback;
}

function validateDocId(raw: unknown): string {
  if (typeof raw !== 'string' || !DOC_ID_RE.test(raw)) {
    fail('Invalid docId', 400, 'invalid_input');
  }
  return raw;
}

function normalizeWorkspacePath(raw: unknown): string {
  if (typeof raw !== 'string') fail('Workspace path must be a string', 400, 'invalid_input');
  const cleaned = raw.trim().replaceAll('\\', '/').replace(/^\.?\/+/, '');
  if (!cleaned || cleaned.includes('..') || /[\x00-\x1f]/.test(cleaned)) {
    fail(`Invalid workspace path: ${raw}`, 400, 'invalid_path');
  }
  return cleaned;
}

function detectFormat(path?: string, explicitFormat?: unknown): 'xlsx' | 'csv' | 'pisheet' {
  if (explicitFormat === 'xlsx' || explicitFormat === 'csv' || explicitFormat === 'pisheet') {
    return explicitFormat;
  }
  const lower = (path ?? '').toLowerCase();
  if (lower.endsWith('.xlsx')) return 'xlsx';
  if (lower.endsWith('.csv')) return 'csv';
  if (lower.endsWith('.pisheet')) return 'pisheet';
  return 'pisheet';
}

function ensureExtension(path: string, format: 'xlsx' | 'csv' | 'pisheet'): string {
  const ext = `.${format}`;
  if (path.toLowerCase().endsWith(ext)) return path;
  return `${path.replace(/\.[^/.]+$/, '')}${ext}`;
}

export function migrateRecord(raw: unknown): WorkbookRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Partial<WorkbookRecord>;
  const schema = Number.isInteger(v.schema) ? v.schema! : 1;
  if (schema > SHEET_SCHEMA) {
    fail(
      `Workbook ${v.docId ?? ''} was saved by a newer @chengzhiyi/pi-sheets (schema ${schema}); update the plugin to open it`,
      409,
      'schema_newer',
    );
  }
  const docId = typeof v.docId === 'string' ? v.docId : randomUUID().slice(0, 8);
  const title = typeof v.title === 'string' && v.title.trim() ? v.title.trim() : 'Untitled Workbook';
  return {
    schema: SHEET_SCHEMA,
    docId,
    title,
    rev: Number.isInteger(v.rev) ? v.rev! : 1,
    workbook: normalizeWorkbookData(v.workbook, title),
    humanEditedCells: v.humanEditedCells && typeof v.humanEditedCells === 'object' ? v.humanEditedCells : {},
    proposals: Array.isArray(v.proposals) ? v.proposals : [],
    batches: Array.isArray(v.batches) ? v.batches : [],
    path: typeof v.path === 'string' ? v.path : null,
    diskHash: typeof v.diskHash === 'string' ? v.diskHash : null,
    savedRev: typeof v.savedRev === 'number' ? v.savedRev : null,
  };
}

function summarizeRecord(rec: WorkbookRecord): WorkbookSummary {
  return {
    docId: rec.docId,
    title: rec.title,
    rev: rec.rev,
    sheetNames: rec.workbook.sheetOrder.map((id) => rec.workbook.sheets[id]?.name ?? id),
    humanEditedCount: Object.keys(rec.humanEditedCells).length,
    pendingProposals: rec.proposals.filter((p) => p.status === 'pending').length,
    path: rec.path,
    saved: rec.savedRev === rec.rev && rec.path !== null,
  };
}

function serializePiSheet(record: WorkbookRecord): string {
  return `${JSON.stringify(
    {
      format: 'pi-sheet',
      version: 1,
      title: record.title,
      workbook: record.workbook,
      humanEditedCells: record.humanEditedCells,
    },
    null,
    2,
  )}\n`;
}

function parsePiSheet(text: string, fallbackTitle: string): {
  title: string;
  workbook: SheetWorkbookData;
  humanEditedCells: HumanLockMap;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail('Invalid .pisheet JSON file', 400, 'invalid_file');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail('Invalid .pisheet content', 400, 'invalid_file');
  }
  const obj = parsed as Record<string, unknown>;
  const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : fallbackTitle;
  const wbSource = obj.workbook ?? obj;
  const workbook = normalizeWorkbookData(wbSource, title);
  const humanEditedCells =
    obj.humanEditedCells && typeof obj.humanEditedCells === 'object' && !Array.isArray(obj.humanEditedCells)
      ? (obj.humanEditedCells as HumanLockMap)
      : {};
  return { title, workbook, humanEditedCells };
}

function csvToRows(csvText: string) {
  return parseCsv(csvText).map((row) => row.map((cell) => csvStringToCell(cell)));
}

function rowsToSeed(name: string, rows: ReturnType<typeof csvToRows>) {
  return {
    name,
    rows: rows.map((r) =>
      r.map((c) => {
        if (!c) return null;
        if (c.f) return { formula: c.f };
        if (c.t === 3) return c.v === 1 || c.v === true;
        return c.v ?? null;
      }),
    ),
    freezeHeaderRow: rows.length > 1,
  };
}

interface UploadEntry {
  owner: string;
  total: number;
  chunks: Array<string | undefined>;
  chars: number;
  at: number;
}

export const createRuntime: CreateHostedRuntime = (ctx: HostedRuntimeContext): HostedRuntime => {
  let disposed = false;
  let queue: Promise<unknown> = Promise.resolve();
  const uploads = new Map<string, UploadEntry>();
  const broker = ctx.broker;
  const wsScope = { scope: 'workspace' };

  function receiveChunk(input: Record<string, unknown>, sessionId: string) {
    const now = Date.now();
    for (const [k, u] of uploads) {
      if (now - u.at > UPLOAD_TTL_MS) uploads.delete(k);
    }
    const { id: uploadId, index, total, data } = input;
    if (
      typeof uploadId !== 'string' ||
      !/^[\w-]{8,64}$/.test(uploadId) ||
      typeof total !== 'number' ||
      !Number.isInteger(total) ||
      total < 1 ||
      total > MAX_UPLOAD_CHUNKS ||
      typeof index !== 'number' ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= total ||
      typeof data !== 'string'
    ) {
      fail('Invalid upload chunk', 400, 'invalid_input');
    }
    let entry = uploads.get(uploadId);
    if (!entry) {
      if (uploads.size >= MAX_UPLOADS) fail('Too many uploads in progress', 429, 'busy');
      entry = { owner: sessionId, total, chunks: Array(total).fill(undefined), chars: 0, at: now };
      uploads.set(uploadId, entry);
    }
    if (entry.owner !== sessionId || entry.total !== total) fail('Upload mismatch', 409, 'invalid_input');
    const prevLen = entry.chunks[index]?.length ?? 0;
    entry.chars += data.length - prevLen;
    if (entry.chars > MAX_UPLOAD_CHARS) {
      uploads.delete(uploadId);
      fail('Upload exceeds size limit', 413, 'too_large');
    }
    entry.chunks[index] = data;
    entry.at = now;
    return { received: entry.chunks.filter((c) => c !== undefined).length, total };
  }

  function resolveUploaded(input: Record<string, unknown>, sessionId: string): Record<string, unknown> {
    if (typeof input.$upload !== 'string') return input;
    const entry = uploads.get(input.$upload);
    uploads.delete(input.$upload);
    if (!entry || entry.owner !== sessionId) fail('Upload expired or unknown', 410, 'upload_missing');
    if (entry.chunks.some((c) => c === undefined)) fail('Upload incomplete', 400, 'upload_missing');
    let parsed: unknown;
    try {
      parsed = JSON.parse(entry.chunks.join(''));
    } catch {
      fail('Uploaded payload is not valid JSON', 400, 'invalid_input');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      fail('Invalid uploaded input', 400, 'invalid_input');
    }
    return parsed as Record<string, unknown>;
  }

  async function readState(key: string): Promise<{ revision: number; value: unknown }> {
    const rec = (await broker.call('state.read', { key, ...wsScope })) as HostedStateRecord | null;
    return rec ? { revision: rec.revision, value: rec.value } : { revision: 0, value: null };
  }

  async function writeState(key: string, expectedRevision: number, value: unknown): Promise<HostedStateRecord> {
    return (await broker.call('state.compareAndSwap', {
      key,
      expectedRevision,
      schema: SHEET_SCHEMA,
      value,
      ...wsScope,
    })) as HostedStateRecord;
  }

  async function readIndex(): Promise<{ revision: number; docs: string[] }> {
    const rec = await readState('index');
    const docs = Array.isArray((rec.value as { docs?: unknown })?.docs)
      ? ((rec.value as { docs: string[] }).docs.filter((d) => typeof d === 'string'))
      : [];
    return { revision: rec.revision, docs };
  }

  async function loadRecord(docIdRaw: unknown): Promise<{ revision: number; record: WorkbookRecord }> {
    const docId = validateDocId(docIdRaw);
    const state = await readState(`sheet.${docId}`);
    const record = migrateRecord(state.value);
    if (!record) fail(`Workbook ${docId} not found`, 404, 'workbook_unavailable');
    return { revision: state.revision, record };
  }

  async function createAndStoreRecord(
    title: string,
    workbook: SheetWorkbookData,
    opts: {
      humanEditedCells?: HumanLockMap;
      path?: string | null;
      diskHash?: string | null;
      savedRev?: number | null;
      batchKind?: 'agent' | 'human' | 'import';
      batchTitle?: string;
      revisionActor?: RevisionActor;
      sourceAction?: string;
    } = {},
  ): Promise<WorkbookRecord> {
    const docId = randomUUID().slice(0, 8);
    const canonicalWorkbook = normalizeWorkbookData(recalculateWorkbook(workbook), title);
    canonicalWorkbook.id = docId;
    canonicalWorkbook.name = title;
    const now = new Date().toISOString();
    const summary = opts.batchTitle ?? `Created ${title}`;
    const record: WorkbookRecord = {
      schema: SHEET_SCHEMA,
      docId,
      title,
      rev: 1,
      workbook: canonicalWorkbook,
      humanEditedCells: opts.humanEditedCells ?? {},
      proposals: [],
      batches: [
        {
          kind: opts.batchKind ?? 'agent',
          title: summary,
          appliedRev: 1,
          at: now,
        },
      ],
      path: opts.path ?? null,
      diskHash: opts.diskHash ?? null,
      savedRev: opts.savedRev ?? null,
    };
    await writeState(`sheet.${docId}`, 0, record);
    const idx = await readIndex();
    if (!idx.docs.includes(docId)) {
      await writeState('index', idx.revision, { docs: [...idx.docs, docId] });
    }
    const initialActor: RevisionActor = opts.revisionActor ?? opts.batchKind ?? 'agent';
    await recordSheetRevision(broker, record, {
      actor: initialActor,
      summary,
      sourceAction: opts.sourceAction ?? (initialActor === 'import' ? 'import' : 'create'),
    });
    return record;
  }

  async function commitWorkbookMutation(
    stateRevision: number,
    record: WorkbookRecord,
    nextWorkbook: SheetWorkbookData,
    batch: { kind: 'agent' | 'human' | 'revert' | 'import'; title: string },
  ): Promise<WorkbookRecord> {
    const before = structuredClone(record.workbook);
    const canonicalWorkbook = normalizeWorkbookData(recalculateWorkbook(nextWorkbook), record.title);
    canonicalWorkbook.id = record.docId;
    canonicalWorkbook.name = record.title;
    record.workbook = canonicalWorkbook;
    record.rev += 1;
    record.batches = [
      ...record.batches,
      {
        kind: batch.kind,
        title: batch.title,
        appliedRev: record.rev,
        at: new Date().toISOString(),
        before,
      },
    ].slice(-10);
    await writeState(`sheet.${record.docId}`, stateRevision, record);
    return record;
  }

  async function exportToWorkspace(
    stateRevision: number,
    record: WorkbookRecord,
    rawPath: unknown,
    rawFormat: unknown,
    sheetRef?: string,
    poster?: { mime?: 'image/webp' | 'image/png'; dataBase64?: string; width?: number; height?: number },
  ) {
    const format = detectFormat(typeof rawPath === 'string' ? rawPath : undefined, rawFormat);
    const defaultPath = `sheets/${sanitizeFileStem(record.title, record.docId)}.${format}`;
    const targetPath = ensureExtension(
      typeof rawPath === 'string' && rawPath.trim() ? normalizeWorkspacePath(rawPath) : defaultPath,
      format,
    );
    const expectedHash = targetPath === record.path ? record.diskHash : null;

    if (format === 'xlsx') {
      const bytes = await exportXlsxBuffer(record.workbook);
      if (bytes.length > MAX_FILE_BYTES) fail('Exported XLSX exceeds 64 MiB limit', 413, 'too_large');
      const b64 = toBase64(bytes);
      const saved = (await broker.call('workspace.commit', {
        path: targetPath,
        base64: b64,
        expectedHash,
      })) as { hash: string };
      if (saved?.hash && saved.hash !== sha256(bytes)) fail('Saved XLSX hash mismatch', 500, 'hash_mismatch');
      record.path = targetPath;
      record.diskHash = saved?.hash ?? sha256(bytes);
      record.savedRev = record.rev;
      await writeState(`sheet.${record.docId}`, stateRevision, record);
      return {
        docId: record.docId,
        format,
        path: targetPath,
        bytes: bytes.length,
        hash: record.diskHash,
        rev: record.rev,
      };
    }

    if (format === 'csv') {
      const sheet = findWorksheet(record.workbook, sheetRef ?? '') ?? fail('Worksheet not found', 404, 'unknown_sheet');
      const text = worksheetToCsv(sheet);
      const bytes = Buffer.from(text, 'utf8');
      if (bytes.length > MAX_FILE_BYTES) fail('Exported CSV exceeds 64 MiB limit', 413, 'too_large');
      const saved = (await broker.call('workspace.commit', {
        path: targetPath,
        text,
        expectedHash,
      })) as { hash: string };
      record.path = targetPath;
      record.diskHash = saved?.hash ?? sha256(bytes);
      record.savedRev = record.rev;
      await writeState(`sheet.${record.docId}`, stateRevision, record);
      return {
        docId: record.docId,
        format,
        sheet: sheet.name,
        path: targetPath,
        bytes: bytes.length,
        hash: record.diskHash,
        rev: record.rev,
      };
    }

    // .pisheet JSON snapshot (preserves workbook + humanEditedCells lock map)
    const text = serializePiSheet(record);
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length > MAX_FILE_BYTES) fail('Exported .pisheet exceeds 64 MiB limit', 413, 'too_large');
    const saved = (await broker.call('workspace.commit', {
      path: targetPath,
      text,
      expectedHash,
    })) as { hash: string };
    record.path = targetPath;
    record.diskHash = saved?.hash ?? sha256(bytes);
    record.savedRev = record.rev;
    await writeState(`sheet.${record.docId}`, stateRevision, record);
    if (poster?.dataBase64 && (poster.mime === 'image/webp' || poster.mime === 'image/png')) {
      await broker.call('assets.reportPoster', {
        path: targetPath,
        sha256: record.diskHash,
        mime: poster.mime,
        dataBase64: poster.dataBase64,
        width: poster.width ?? 640,
        height: poster.height ?? 360,
      }).catch(() => {});
    }
    return {
      docId: record.docId,
      format,
      path: targetPath,
      bytes: bytes.length,
      hash: record.diskHash,
      rev: record.rev,
    };
  }

  async function importFromWorkspaceOrRaw(
    input: Record<string, unknown>,
    batchKind: 'agent' | 'import' | 'human',
    sourceAction?: string,
  ) {
    const hasPath = typeof input.path === 'string' && input.path.trim().length > 0;
    const hasCsvText = typeof input.csvText === 'string';
    if (!hasPath && !hasCsvText) {
      fail('Either path or csvText is required', 400, 'invalid_input');
    }

    let importedWorkbook: SheetWorkbookData;
    let importedLocks: HumanLockMap = {};
    let sourcePath: string | null = null;
    let sourceHash: string | null = null;
    let defaultTitle = 'Imported Workbook';
    let defaultSheetName = 'Imported';

    if (hasPath) {
      sourcePath = normalizeWorkspacePath(input.path);
      const lower = sourcePath.toLowerCase();
      defaultTitle = titleFromPath(sourcePath);
      defaultSheetName = defaultTitle.slice(0, 31) || 'Sheet1';

      if (lower.endsWith('.xlsx')) {
        const file = (await broker.call('workspace.read', {
          path: sourcePath,
          encoding: 'base64',
        })) as { base64?: string; hash?: string } | null;
        if (!file || typeof file.base64 !== 'string') {
          fail(`${sourcePath} not found in workspace`, 404, 'file_not_found');
        }
        sourceHash = file.hash ?? null;
        importedWorkbook = await importXlsxBuffer(fromBase64(file.base64), defaultTitle);
      } else if (lower.endsWith('.csv')) {
        const file = (await broker.call('workspace.read', {
          path: sourcePath,
          encoding: 'utf-8',
        })) as { content?: string; text?: string; hash?: string } | null;
        const text = file?.content ?? file?.text;
        if (!file || typeof text !== 'string') {
          fail(`${sourcePath} not found in workspace`, 404, 'file_not_found');
        }
        sourceHash = file.hash ?? null;
        const rows = csvToRows(text);
        importedWorkbook = createWorkbookData(defaultTitle, [
          rowsToSeed(typeof input.sheetName === 'string' && input.sheetName.trim() ? input.sheetName.trim() : defaultSheetName, rows),
        ]);
      } else if (lower.endsWith('.pisheet')) {
        const file = (await broker.call('workspace.read', {
          path: sourcePath,
          encoding: 'utf-8',
        })) as { content?: string; text?: string; hash?: string } | null;
        const text = file?.content ?? file?.text;
        if (!file || typeof text !== 'string') {
          fail(`${sourcePath} not found in workspace`, 404, 'file_not_found');
        }
        sourceHash = file.hash ?? null;
        const parsed = parsePiSheet(text, defaultTitle);
        defaultTitle = parsed.title;
        importedWorkbook = parsed.workbook;
        importedLocks = parsed.humanEditedCells;
      } else {
        fail('Supported file extensions are .csv, .xlsx, and .pisheet', 400, 'unsupported_format');
      }
    } else {
      const csvText = input.csvText as string;
      const rows = csvToRows(csvText);
      defaultTitle = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : 'CSV Import';
      defaultSheetName =
        typeof input.sheetName === 'string' && input.sheetName.trim() ? input.sheetName.trim() : 'Sheet1';
      importedWorkbook = createWorkbookData(defaultTitle, [rowsToSeed(defaultSheetName, rows)]);
    }

    // If docId is provided, merge into existing workbook without overwriting human-edited cells
    if (input.docId !== undefined) {
      const { revision, record } = await loadRecord(input.docId);
      const mode = input.mode === 'append_rows' ? 'append_rows' : 'new_sheet';
      const ops: SheetPatchOp[] = [];

      if (mode === 'append_rows') {
        const firstImported = importedWorkbook.sheets[importedWorkbook.sheetOrder[0]];
        const targetSheetName =
          typeof input.sheetName === 'string' && input.sheetName.trim()
            ? input.sheetName.trim()
            : record.workbook.sheets[record.workbook.sheetOrder[0]]?.name ?? 'Sheet1';
        const rawRows: Array<Array<string | number | boolean | null>> = [];
        const rowKeys = Object.keys(firstImported?.cellData ?? {})
          .map((k) => Number.parseInt(k, 10))
          .filter((n) => Number.isInteger(n))
          .sort((a, b) => a - b);
        const startIndex = input.skipHeader && rowKeys.length > 0 ? 1 : 0;
        for (let i = startIndex; i < rowKeys.length; i += 1) {
          const rObj = firstImported.cellData[String(rowKeys[i])] ?? {};
          const maxC = Math.max(
            -1,
            ...Object.keys(rObj)
              .map((k) => Number.parseInt(k, 10))
              .filter((n) => Number.isInteger(n)),
          );
          const rowOut: Array<string | number | boolean | null> = [];
          for (let c = 0; c <= maxC; c += 1) {
            const cell = rObj[String(c)];
            if (cell?.f) rowOut.push(cell.f);
            else rowOut.push(cellSummary(cell).value);
          }
          rawRows.push(rowOut);
        }
        if (rawRows.length > 0) {
          ops.push({ op: 'append_rows', sheet: targetSheetName, rows: rawRows });
        }
      } else {
        for (const sheetId of importedWorkbook.sheetOrder) {
          const ws = importedWorkbook.sheets[sheetId];
          if (!ws) continue;
          const targetName =
            importedWorkbook.sheetOrder.length === 1 &&
            typeof input.sheetName === 'string' &&
            input.sheetName.trim()
              ? input.sheetName.trim()
              : ws.name;
          const rowKeys = Object.keys(ws.cellData ?? {})
            .map((k) => Number.parseInt(k, 10))
            .filter((n) => Number.isInteger(n))
            .sort((a, b) => a - b);
          const maxRow = rowKeys.length ? rowKeys[rowKeys.length - 1] : -1;
          const rows: Array<Array<string | number | boolean | null>> = [];
          for (let r = 0; r <= maxRow; r += 1) {
            const rObj = ws.cellData[String(r)] ?? {};
            const maxC = Math.max(
              -1,
              ...Object.keys(rObj)
                .map((k) => Number.parseInt(k, 10))
                .filter((n) => Number.isInteger(n)),
            );
            const rowOut: Array<string | number | boolean | null> = [];
            for (let c = 0; c <= maxC; c += 1) {
              const cell = rObj[String(c)];
              if (cell?.f) rowOut.push(cell.f);
              else rowOut.push(cellSummary(cell).value);
            }
            rows.push(rowOut);
          }
          ops.push({ op: 'add_sheet', name: targetName, rows, freezeHeaderRow: !!ws.freeze });
        }
      }

      if (ops.length === 0) {
        return { docId: record.docId, rev: record.rev, status: 'no_changes', sheets: summarizeRecord(record).sheetNames };
      }

      const analysis = analyzePatch(record.workbook, ops, record.humanEditedCells);
      if (analysis.conflicts.length > 0) {
        const proposal: PatchProposal = {
          id: randomUUID().slice(0, 8),
          title: `Import ${sourcePath ?? 'CSV'}`,
          createdAt: new Date().toISOString(),
          baseRev: record.rev,
          status: 'pending',
          ops,
          safeOps: analysis.safeOps,
          conflicts: analysis.conflicts,
          nonConflictingPreview: analysis.nonConflictingPreview.slice(0, 200),
        };
        record.proposals = [...record.proposals, proposal].slice(-MAX_PROPOSALS);
        await writeState(`sheet.${record.docId}`, revision, record);
        return {
          docId: record.docId,
          rev: record.rev,
          status: 'proposal_pending',
          applied: false,
          proposalId: proposal.id,
          conflicts: proposal.conflicts,
          nonConflictingChanges: analysis.nonConflictingPreview.length,
          message:
            'Import touches human-edited cells; silent overwrite was blocked and a review proposal was created.',
        };
      }

      const before = {
        title: record.title,
        workbook: structuredClone(record.workbook),
        humanEditedCells: structuredClone(record.humanEditedCells),
        rev: record.rev,
      };
      const importSummary = `Imported ${sourcePath ?? 'CSV data'}`;
      const nextWb = applyPatchOps(record.workbook, ops);
      await commitWorkbookMutation(revision, record, nextWb, {
        kind: batchKind,
        title: importSummary,
      });
      if (batchKind === 'agent') {
        await recordSheetAiEditRevisions(broker, before, record, {
          sourceAction: sourceAction ?? 'sheet_import_csv',
          summary: importSummary,
        });
      } else {
        await recordSheetRevision(broker, record, {
          actor: batchKind === 'human' ? 'human' : 'import',
          summary: importSummary,
          sourceAction: sourceAction ?? 'import',
        });
      }
      return {
        docId: record.docId,
        rev: record.rev,
        status: 'applied',
        applied: true,
        sheetNames: summarizeRecord(record).sheetNames,
      };
    }

    // Create a brand new workbook record
    const title =
      typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 120) : defaultTitle;
    const batchTitle =
      sourceAction === 'open' && sourcePath ? `Opened ${sourcePath}` : `Imported ${sourcePath ?? title}`;
    const created = await createAndStoreRecord(title, importedWorkbook, {
      humanEditedCells: importedLocks,
      path: sourcePath,
      diskHash: sourceHash,
      savedRev: sourcePath ? 1 : null,
      batchKind,
      batchTitle,
      revisionActor: batchKind === 'agent' ? 'agent' : 'import',
      sourceAction: sourceAction ?? (batchKind === 'agent' ? 'sheet_import_csv' : 'import'),
    });
    return {
      docId: created.docId,
      rev: created.rev,
      title: created.title,
      path: created.path,
      sheetNames: summarizeRecord(created).sheetNames,
      humanEditedCount: Object.keys(created.humanEditedCells).length,
    };
  }

  async function handleTool(action: string, input: Record<string, unknown>) {
    switch (action) {
      case 'read': {
        if (input.docId === undefined) {
          const idx = await readIndex();
          const workbooks: WorkbookSummary[] = [];
          for (const docId of idx.docs.slice(0, 50)) {
            const raw = (await readState(`sheet.${docId}`)).value;
            const rec = migrateRecord(raw);
            if (rec) workbooks.push(summarizeRecord(rec));
          }
          return { workbooks };
        }
        const { record } = await loadRecord(input.docId);
        const maxRows = typeof input.maxRows === 'number' ? input.maxRows : 200;
        const range = typeof input.range === 'string' && input.range.trim() ? input.range.trim() : undefined;
        const targetSheets =
          typeof input.sheet === 'string' && input.sheet.trim()
            ? [findWorksheet(record.workbook, input.sheet) ?? fail(`Unknown sheet: ${input.sheet}`, 404, 'unknown_sheet')]
            : record.workbook.sheetOrder.map((id) => record.workbook.sheets[id]).filter(Boolean);

        return {
          docId: record.docId,
          title: record.title,
          rev: record.rev,
          path: record.path,
          saved: record.savedRev === record.rev && record.path !== null,
          humanEditedCells: Object.values(record.humanEditedCells),
          pendingProposals: record.proposals
            .filter((p) => p.status === 'pending')
            .map((p) => ({
              id: p.id,
              title: p.title,
              createdAt: p.createdAt,
              conflictCount: p.conflicts.length,
              nonConflictingCount: p.nonConflictingPreview.length,
            })),
          sheets: targetSheets.map((ws) =>
            readWorksheetView(ws, record.humanEditedCells, { range, maxRows }),
          ),
        };
      }

      case 'create_tool': {
        const title =
          typeof input.title === 'string' && input.title.trim() && input.title.trim().length <= 120
            ? input.title.trim()
            : fail('title is required (1-120 chars)', 400, 'invalid_input');
        const seeds = validateSheetSeeds(input.sheets);
        const wb = createWorkbookData(title, seeds);
        if (input.viewMode === 'app' || input.viewMode === 'grid') {
          wb.custom = { ...(wb.custom ?? {}), viewMode: input.viewMode };
        }
        const record = await createAndStoreRecord(title, wb, {
          batchKind: 'agent',
          batchTitle: `Created ${title}`,
          revisionActor: 'agent',
          sourceAction: 'sheet_create',
        });
        let exported: Record<string, unknown> | undefined;
        if (typeof input.savePath === 'string' && input.savePath.trim()) {
          const loaded = await loadRecord(record.docId);
          exported = await exportToWorkspace(loaded.revision, loaded.record, input.savePath, undefined);
          const refreshed = await loadRecord(record.docId);
          await recordSheetRevision(broker, refreshed.record, {
            actor: 'agent',
            summary: `Saved ${String(exported.path ?? input.savePath)}`,
            sourceAction: 'sheet_create',
          });
        }
        return {
          docId: record.docId,
          title: record.title,
          rev: record.rev,
          sheetNames: summarizeRecord(record).sheetNames,
          ...(exported ? { saved: exported } : {}),
        };
      }

      case 'import_csv': {
        return importFromWorkspaceOrRaw(input, 'agent', 'sheet_import_csv');
      }

      case 'patch': {
        const { revision, record } = await loadRecord(input.docId);
        const title =
          typeof input.title === 'string' && input.title.trim() && input.title.trim().length <= 120
            ? input.title.trim()
            : fail('title is required (1-120 chars)', 400, 'invalid_input');
        if (input.baseRev !== undefined && input.baseRev !== record.rev) {
          fail(
            `Workbook is at rev ${record.rev}; call sheet_read again before patching`,
            409,
            'stale_base',
          );
        }
        const ops = validatePatchOps(input.ops);
        const analysis = analyzePatch(record.workbook, ops, record.humanEditedCells);

        // Core invariant: NEVER silently overwrite human-edited cells.
        if (analysis.conflicts.length > 0) {
          const proposal: PatchProposal = {
            id: randomUUID().slice(0, 8),
            title,
            createdAt: new Date().toISOString(),
            baseRev: record.rev,
            status: 'pending',
            ops,
            safeOps: analysis.safeOps,
            conflicts: analysis.conflicts,
            nonConflictingPreview: analysis.nonConflictingPreview.slice(0, 200),
          };
          record.proposals = [...record.proposals, proposal].slice(-MAX_PROPOSALS);
          await writeState(`sheet.${record.docId}`, revision, record);
          return {
            docId: record.docId,
            rev: record.rev,
            status: 'proposal_pending',
            applied: false,
            proposalId: proposal.id,
            title: proposal.title,
            conflicts: proposal.conflicts,
            nonConflictingChanges: analysis.nonConflictingPreview.length,
            nonConflictingPreview: proposal.nonConflictingPreview.slice(0, 50),
            message: `${proposal.conflicts.length} cell(s) were edited by the user and were NOT overwritten. A reviewable diff proposal (${proposal.id}) has been queued in the Sheets panel so the user can apply only non-conflicting changes or keep the original sheet.`,
          };
        }

        const before = {
          title: record.title,
          workbook: structuredClone(record.workbook),
          humanEditedCells: structuredClone(record.humanEditedCells),
          rev: record.rev,
        };
        const nextWb = applyPatchOps(record.workbook, ops);
        await commitWorkbookMutation(revision, record, nextWb, { kind: 'agent', title });
        await recordSheetAiEditRevisions(broker, before, record, {
          sourceAction: 'sheet_patch',
          summary: title,
        });
        return {
          docId: record.docId,
          rev: record.rev,
          status: 'applied',
          applied: true,
          changedCells: analysis.nonConflictingPreview.length,
          sheetNames: summarizeRecord(record).sheetNames,
          message: 'Patch applied cleanly with zero conflicts against human-edited cells.',
        };
      }

      case 'export_tool': {
        const { revision, record } = await loadRecord(input.docId);
        const exported = await exportToWorkspace(
          revision,
          record,
          input.path,
          input.format,
          typeof input.sheet === 'string' ? input.sheet : undefined,
        );
        const refreshed = await loadRecord(record.docId);
        await recordSheetRevision(broker, refreshed.record, {
          actor: 'agent',
          summary: `Exported ${exported.path}`,
          sourceAction: 'sheet_export',
        });
        return exported;
      }

      default:
        fail(`Unknown tool action: ${action}`, 400, 'unknown_action');
    }
  }

  async function handleAction(name: string, input: Record<string, unknown>) {
    switch (name) {
      case 'list': {
        const idx = await readIndex();
        const out: WorkbookSummary[] = [];
        for (const docId of idx.docs) {
          const raw = (await readState(`sheet.${docId}`)).value;
          const rec = migrateRecord(raw);
          if (rec) out.push(summarizeRecord(rec));
        }
        return out;
      }

      case 'get': {
        const { record } = await loadRecord(input.docId);
        const pendingProposals = record.proposals.filter((p) => p.status === 'pending');
        if (input.sinceRev !== undefined && input.sinceRev === record.rev && input.sinceProposals === pendingProposals.length) {
          return {
            docId: record.docId,
            rev: record.rev,
            unchanged: true,
            pendingProposalsCount: pendingProposals.length,
          };
        }
        const recentAgentChanges = record.batches
          .filter((b) => b.kind === 'agent')
          .reverse()
          .map((b) => ({
            rev: b.appliedRev,
            title: b.title,
            at: b.at,
            reverted: !!b.reverted,
            undoable: !b.reverted && b === record.batches.at(-1) && b.appliedRev === record.rev,
          }));
        return {
          docId: record.docId,
          title: record.title,
          rev: record.rev,
          path: record.path,
          savedRev: record.savedRev,
          workbook: record.workbook,
          humanEditedCells: record.humanEditedCells,
          proposals: record.proposals.map(({ ops: _ops, safeOps: _safeOps, ...summary }) => summary),
          changes: recentAgentChanges,
        };
      }

      case 'create': {
        const title =
          input.title === undefined
            ? 'Untitled Workbook'
            : typeof input.title === 'string' && input.title.trim() && input.title.trim().length <= 120
              ? input.title.trim()
              : fail('Invalid title', 400, 'invalid_input');
        const wb = input.workbook
          ? normalizeWorkbookData(input.workbook, title)
          : createWorkbookData(title, validateSheetSeeds(input.sheets));
        if (input.viewMode === 'app' || input.viewMode === 'grid') {
          wb.custom = { ...(wb.custom ?? {}), viewMode: input.viewMode };
        }
        const created = await createAndStoreRecord(title, wb, {
          batchKind: 'human',
          batchTitle: `Created ${title}`,
          revisionActor: 'human',
          sourceAction: 'create',
        });
        return { docId: created.docId, rev: created.rev, title: created.title };
      }

      case 'open': {
        const path = normalizeWorkspacePath(input.path);
        const idx = await readIndex();
        for (const docId of idx.docs) {
          const raw = (await readState(`sheet.${docId}`)).value;
          const rec = migrateRecord(raw);
          if (rec?.path === path) {
            await recordSheetRevision(broker, rec, {
              actor: 'import',
              summary: `Opened ${path}`,
              sourceAction: 'open',
            });
            return { docId: rec.docId, rev: rec.rev, title: rec.title, reused: true };
          }
        }
        return importFromWorkspaceOrRaw({ path }, 'import', 'open');
      }

      case 'import_file': {
        const fileName =
          typeof input.name === 'string' && input.name.trim()
            ? input.name.trim()
            : fail('File name required', 400, 'invalid_input');
        const lower = fileName.toLowerCase();
        const title = titleFromPath(fileName);
        if (lower.endsWith('.xlsx')) {
          if (typeof input.base64 !== 'string' || !input.base64) fail('base64 data required', 400, 'invalid_input');
          const wb = await importXlsxBuffer(fromBase64(input.base64), title);
          const created = await createAndStoreRecord(title, wb, {
            batchKind: 'import',
            batchTitle: `Imported ${fileName}`,
            revisionActor: 'import',
            sourceAction: 'import_file',
          });
          return { docId: created.docId, rev: created.rev, title: created.title };
        }
        if (lower.endsWith('.csv')) {
          const text =
            typeof input.text === 'string'
              ? input.text
              : typeof input.base64 === 'string'
                ? Buffer.from(input.base64, 'base64').toString('utf8')
                : fail('CSV text or base64 required', 400, 'invalid_input');
          const wb = createWorkbookData(title, [rowsToSeed(title.slice(0, 31) || 'Sheet1', csvToRows(text))]);
          const created = await createAndStoreRecord(title, wb, {
            batchKind: 'import',
            batchTitle: `Imported ${fileName}`,
            revisionActor: 'import',
            sourceAction: 'import_file',
          });
          return { docId: created.docId, rev: created.rev, title: created.title };
        }
        if (lower.endsWith('.pisheet') || lower.endsWith('.json')) {
          const text =
            typeof input.text === 'string'
              ? input.text
              : typeof input.base64 === 'string'
                ? Buffer.from(input.base64, 'base64').toString('utf8')
                : fail('File content required', 400, 'invalid_input');
          const parsed = parsePiSheet(text, title);
          const created = await createAndStoreRecord(parsed.title, parsed.workbook, {
            humanEditedCells: parsed.humanEditedCells,
            batchKind: 'import',
            batchTitle: `Imported ${fileName}`,
            revisionActor: 'import',
            sourceAction: 'import_file',
          });
          return { docId: created.docId, rev: created.rev, title: created.title };
        }
        fail('Supported upload formats are .xlsx, .csv, and .pisheet', 400, 'unsupported_format');
      }

      case 'sync': {
        const { revision, record } = await loadRecord(input.docId);
        if (input.baseRev !== record.rev) {
          fail(`Workbook is at rev ${record.rev}; reload before syncing`, 409, 'stale_base');
        }
        if (!input.workbook || typeof input.workbook !== 'object') {
          fail('workbook snapshot is required', 400, 'invalid_input');
        }
        const nextWb = normalizeWorkbookData(input.workbook, record.title);
        if (!nextWb.custom?.viewMode && record.workbook.custom?.viewMode) {
          nextWb.custom = { ...(nextWb.custom ?? {}), viewMode: record.workbook.custom.viewMode };
        }
        for (const sid of nextWb.sheetOrder) {
          const prevSheet = record.workbook.sheets[sid];
          const nextSheet = nextWb.sheets[sid];
          if (!prevSheet || !nextSheet) continue;
          if (!nextSheet.custom?.piSystem && prevSheet.custom?.piSystem) {
            nextSheet.custom = { ...(nextSheet.custom ?? {}), piSystem: structuredClone(prevSheet.custom.piSystem) };
          }
          if (!nextSheet.rowHeader && prevSheet.rowHeader) nextSheet.rowHeader = structuredClone(prevSheet.rowHeader);
          if (!nextSheet.columnHeader && prevSheet.columnHeader) nextSheet.columnHeader = structuredClone(prevSheet.columnHeader);
        }
        const explicitTargets = Array.isArray(input.editedCells)
          ? (input.editedCells as Array<{ sheetId?: unknown; row?: unknown; col?: unknown }>)
              .filter(
                (t): t is { sheetId: string; row: number; col: number } =>
                  typeof t?.sheetId === 'string' &&
                  typeof t?.row === 'number' &&
                  typeof t?.col === 'number',
              )
          : [];

        const { locks, newlyLocked } = recordHumanEdits(
          record.workbook,
          nextWb,
          record.humanEditedCells,
          explicitTargets,
        );
        record.humanEditedCells = locks;
        const editSummary = newlyLocked.length ? `Edited ${newlyLocked.length} cell(s)` : 'Human edit';
        await commitWorkbookMutation(revision, record, nextWb, {
          kind: 'human',
          title: editSummary,
        });
        await recordSheetRevision(broker, record, {
          actor: 'human',
          summary: editSummary,
          sourceAction: 'sync',
          coalesceKey: 'human:sync',
        });
        return {
          docId: record.docId,
          rev: record.rev,
          newlyLocked,
          humanEditedCells: record.humanEditedCells,
        };
      }

      case 'lock_cells': {
        const { revision, record } = await loadRecord(input.docId);
        const sheet = findWorksheet(record.workbook, typeof input.sheet === 'string' ? input.sheet : '')
          ?? fail('Worksheet not found', 404, 'unknown_sheet');
        const cells = Array.isArray(input.cells) ? input.cells : [];
        if (cells.length === 0) fail('cells array is required', 400, 'invalid_input');
        const now = new Date().toISOString();
        for (const ref of cells) {
          if (typeof ref !== 'string') continue;
          const { row, col } = parseA1(ref);
          const key = cellLockKey(sheet.id, row, col);
          const summary = cellSummary(sheet.cellData?.[String(row)]?.[String(col)]);
          record.humanEditedCells[key] = {
            sheetId: sheet.id,
            sheetName: sheet.name,
            row,
            col,
            a1: coordToA1(row, col),
            editedAt: now,
            value: summary.value,
            formula: summary.formula,
          };
        }
        await writeState(`sheet.${record.docId}`, revision, record);
        return { docId: record.docId, rev: record.rev, humanEditedCells: record.humanEditedCells };
      }

      case 'unlock_cells': {
        const { revision, record } = await loadRecord(input.docId);
        if (input.all === true) {
          record.humanEditedCells = {};
        } else {
          const keys = Array.isArray(input.keys) ? input.keys : [];
          for (const key of keys) {
            if (typeof key === 'string') delete record.humanEditedCells[key];
          }
        }
        await writeState(`sheet.${record.docId}`, revision, record);
        return { docId: record.docId, rev: record.rev, humanEditedCells: record.humanEditedCells };
      }

      case 'resolve_proposal': {
        const { revision, record } = await loadRecord(input.docId);
        const proposalId = typeof input.proposalId === 'string' ? input.proposalId : '';
        const proposal = record.proposals.find((p) => p.id === proposalId);
        if (!proposal) fail(`Unknown proposal: ${proposalId}`, 404, 'unknown_proposal');
        if (proposal.status !== 'pending') fail(`Proposal is already ${proposal.status}`, 409, 'proposal_decided');

        const mode = input.mode;
        if (mode === 'reject') {
          proposal.status = 'rejected';
          proposal.resolvedAt = new Date().toISOString();
          await writeState(`sheet.${record.docId}`, revision, record);
          return { docId: record.docId, rev: record.rev, status: 'rejected', proposalId };
        }

        if (mode === 'non_conflicting') {
          // Re-analyze against current humanEditedCells in case the user edited even more cells while reviewing
          const fresh = analyzePatch(record.workbook, proposal.ops, record.humanEditedCells);
          proposal.status = 'applied_non_conflicting';
          proposal.resolvedAt = new Date().toISOString();
          if (fresh.safeOps.length === 0) {
            await writeState(`sheet.${record.docId}`, revision, record);
            return {
              docId: record.docId,
              rev: record.rev,
              status: 'applied_non_conflicting',
              appliedCells: 0,
              preservedConflicts: fresh.conflicts.length,
              proposalId,
            };
          }
          const before = {
            title: record.title,
            workbook: structuredClone(record.workbook),
            humanEditedCells: structuredClone(record.humanEditedCells),
            rev: record.rev,
          };
          const summary = `${proposal.title} (non-conflicting only)`;
          const nextWb = applyPatchOps(record.workbook, fresh.safeOps);
          await commitWorkbookMutation(revision, record, nextWb, {
            kind: 'agent',
            title: summary,
          });
          await recordSheetAiEditRevisions(broker, before, record, {
            sourceAction: 'resolve_proposal',
            summary,
          });
          return {
            docId: record.docId,
            rev: record.rev,
            status: 'applied_non_conflicting',
            appliedCells: fresh.nonConflictingPreview.length,
            preservedConflicts: fresh.conflicts.length,
            proposalId,
          };
        }

        if (mode === 'accept_all') {
          const before = {
            title: record.title,
            workbook: structuredClone(record.workbook),
            humanEditedCells: structuredClone(record.humanEditedCells),
            rev: record.rev,
          };
          const summary = `${proposal.title} (approved with overrides)`;
          const nextWb = applyPatchOps(record.workbook, proposal.ops);
          // Human explicitly approved overriding conflicting cells; clear those specific locks so they reflect accepted agent values
          for (const c of proposal.conflicts) {
            delete record.humanEditedCells[c.key];
          }
          proposal.status = 'applied_all';
          proposal.resolvedAt = new Date().toISOString();
          await commitWorkbookMutation(revision, record, nextWb, {
            kind: 'agent',
            title: summary,
          });
          await recordSheetAiEditRevisions(broker, before, record, {
            sourceAction: 'resolve_proposal',
            summary,
          });
          return { docId: record.docId, rev: record.rev, status: 'applied_all', proposalId };
        }

        fail('mode must be "non_conflicting", "accept_all", or "reject"', 400, 'invalid_input');
      }

      case 'revert': {
        const { revision, record } = await loadRecord(input.docId);
        const last = record.batches.at(-1);
        if (!last || last.kind !== 'agent' || last.appliedRev !== record.rev || last.reverted || !last.before) {
          fail('Only the newest un-edited agent batch can be undone', 409, 'not_revertible');
        }
        last.reverted = true;
        const revertSummary = `Reverted: ${last.title}`;
        await commitWorkbookMutation(revision, record, last.before, {
          kind: 'revert',
          title: revertSummary,
        });
        await recordSheetRevision(broker, record, {
          actor: 'revert',
          summary: revertSummary,
          sourceAction: 'revert',
        });
        return { docId: record.docId, rev: record.rev, reverted: last.title };
      }

      case HOSTED_REVISION_RESTORE_ACTION: {
        if (!isHostedRevisionRestoreInput(input)) {
          fail('Invalid revision restore request', 400, 'invalid_input');
        }
        const entityId = normalizeRevisionEntityId(input.entityId, 'sheet:');
        if (!entityId) fail('Invalid workbook entityId', 400, 'invalid_input');

        let loaded: { revision: number; record: WorkbookRecord } | null = null;
        if (entityId.startsWith('file:')) {
          const targetPath = entityId.slice('file:'.length);
          const idx = await readIndex();
          for (const id of idx.docs) {
            const st = await readState(`sheet.${id}`);
            const rec = migrateRecord(st.value);
            if (rec && rec.path === targetPath) {
              loaded = { revision: st.revision, record: rec };
              break;
            }
          }
        } else {
          loaded = await loadRecord(entityId);
        }
        if (!loaded) fail(`Workbook entity "${entityId}" not found`, 404, 'workbook_unavailable');

        const { revision, record } = loaded;
        const snapshot = await broker.call('revisions.get', {
          entityId,
          scope: input.scope ?? 'workspace',
          revId: input.targetRevId,
        });
        if (!snapshot) fail(`Revision ${input.targetRevId} not found`, 404, 'rev_not_found');
        if (snapshot.payload.format !== SHEETS_REVISION_FORMAT || snapshot.payload.encoding !== 'json') {
          fail(`Incompatible snapshot format: ${snapshot.payload.format}`, 409, 'incompatible_snapshot');
        }
        const data = snapshot.payload.data as {
          title?: unknown;
          workbook?: unknown;
          humanEditedCells?: unknown;
        } | null;
        if (!data || typeof data !== 'object' || !data.workbook || typeof data.workbook !== 'object') {
          fail('Corrupt workbook snapshot payload', 409, 'invalid_snapshot');
        }

        const nextTitle =
          typeof data.title === 'string' && data.title.trim()
            ? data.title.trim().slice(0, 120)
            : record.title;
        const nextWorkbook = normalizeWorkbookData(data.workbook, nextTitle);
        nextWorkbook.id = record.docId;
        nextWorkbook.name = nextTitle;
        record.title = nextTitle;
        // Discard stale pending proposals anchored to pre-restore cells
        record.proposals = record.proposals.filter((p) => p.status !== 'pending');
        if (
          data.humanEditedCells &&
          typeof data.humanEditedCells === 'object' &&
          !Array.isArray(data.humanEditedCells)
        ) {
          record.humanEditedCells = structuredClone(data.humanEditedCells as HumanLockMap);
        }
        const revertSummary = `Reverted to v${snapshot.seq}`;
        await commitWorkbookMutation(revision, record, nextWorkbook, {
          kind: 'revert',
          title: revertSummary,
        });

        let diskSync: 'synced' | 'dirty' | 'none' = 'none';
        if (record.path) {
          try {
            const isBinary = record.path.toLowerCase().endsWith('.xlsx');
            let liveHash: string | null = null;
            if (isBinary) {
              const diskFile = (await broker.call('workspace.read', {
                path: record.path,
                encoding: 'base64',
              })) as { base64?: string; hash?: string } | null;
              liveHash =
                diskFile && typeof diskFile.base64 === 'string'
                  ? (diskFile.hash ?? sha256(fromBase64(diskFile.base64)))
                  : null;
            } else {
              const diskFile = (await broker.call('workspace.read', {
                path: record.path,
                encoding: 'utf-8',
              })) as { content?: string; text?: string; hash?: string } | null;
              const diskText = diskFile?.content ?? diskFile?.text;
              liveHash =
                diskFile && typeof diskText === 'string'
                  ? (diskFile.hash ?? sha256(Buffer.from(diskText, 'utf8')))
                  : null;
            }
            if (liveHash && record.diskHash && liveHash === record.diskHash) {
              const refreshed = await loadRecord(record.docId);
              await exportToWorkspace(refreshed.revision, refreshed.record, record.path, undefined);
              diskSync = 'synced';
            } else {
              diskSync = 'dirty';
            }
          } catch {
            diskSync = 'dirty';
          }
        }

        const latestPayload = buildSheetRevisionPayload(record);
        const recorded = await broker.call('revisions.record', {
          entityId,
          scope: snapshot.scope,
          title: record.title,
          actor: 'revert',
          summary: revertSummary,
          sourceAction: HOSTED_REVISION_RESTORE_ACTION,
          pluginRev: record.rev,
          revertedFromRevId: snapshot.revId,
          payload: latestPayload,
        });

        const aliasEntityIds: string[] = [];
        for (const altId of sheetRevisionEntityIds(record)) {
          if (altId === entityId) continue;
          aliasEntityIds.push(altId);
          await broker.call('revisions.record', {
            entityId: altId,
            scope: 'workspace',
            title: record.title,
            actor: 'revert',
            summary: revertSummary,
            sourceAction: HOSTED_REVISION_RESTORE_ACTION,
            pluginRev: record.rev,
            revertedFromRevId: snapshot.revId,
            payload: latestPayload,
          }).catch(() => undefined);
        }

        const restoreResult: HostedRevisionRestoreResult = {
          entityId,
          ...(aliasEntityIds.length > 0 ? { aliasEntityIds } : {}),
          restoredToRevId: snapshot.revId,
          restoredToSeq: snapshot.seq,
          newRevId: recorded.meta.revId,
          newSeq: recorded.meta.seq,
          pluginRev: record.rev,
          title: record.title,
          diskSync,
        };
        return restoreResult;
      }

      case 'rename': {
        const { revision, record } = await loadRecord(input.docId);
        const title =
          typeof input.title === 'string' && input.title.trim() && input.title.trim().length <= 120
            ? input.title.trim()
            : fail('Invalid title', 400, 'invalid_input');
        const changed = title !== record.title;
        record.title = title;
        record.workbook.name = title;
        await writeState(`sheet.${record.docId}`, revision, record);
        if (changed) {
          await recordSheetRevision(broker, record, {
            actor: 'human',
            summary: `Renamed to ${title}`,
            sourceAction: 'rename',
          });
        }
        return { docId: record.docId, rev: record.rev, title };
      }

      case 'save': {
        const { revision, record } = await loadRecord(input.docId);
        const saved = await exportToWorkspace(
          revision,
          record,
          input.path ?? record.path,
          input.format,
          typeof input.sheet === 'string' ? input.sheet : undefined,
        );
        const refreshed = await loadRecord(record.docId);
        await recordSheetRevision(broker, refreshed.record, {
          actor: 'human',
          summary: `Saved ${saved.path}`,
          sourceAction: 'save',
        });
        return saved;
      }

      case 'export_bytes': {
        const { record } = await loadRecord(input.docId);
        const format = detectFormat(undefined, input.format);
        const stem = sanitizeFileStem(record.title, record.docId);
        if (format === 'xlsx') {
          const bytes = await exportXlsxBuffer(record.workbook);
          return {
            name: `${stem}.xlsx`,
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            base64: toBase64(bytes),
            bytes: bytes.length,
          };
        }
        if (format === 'csv') {
          const sheet =
            findWorksheet(record.workbook, typeof input.sheet === 'string' ? input.sheet : '') ??
            fail('Worksheet not found', 404, 'unknown_sheet');
          const text = worksheetToCsv(sheet);
          const bytes = Buffer.from(text, 'utf8');
          return {
            name: `${stem}.csv`,
            mimeType: 'text/csv',
            base64: toBase64(bytes),
            bytes: bytes.length,
          };
        }
        const text = serializePiSheet(record);
        const bytes = Buffer.from(text, 'utf8');
        return {
          name: `${stem}.pisheet`,
          mimeType: 'application/json',
          base64: toBase64(bytes),
          bytes: bytes.length,
        };
      }

      default:
        fail(`Unknown action: ${name}`, 400, 'unknown_action');
    }
  }

  return {
    describe: () => ({ tools: sheetTools() }),
    health: () => ({ ok: !disposed, schema: SHEET_SCHEMA }),
    invoke(request: HostedInvocation) {
      const run = queue.catch(() => undefined).then(async () => {
        if (disposed) fail('Plugin disposed', 409, 'disposed');
        if (request.generation !== ctx.generation || !request.scope?.sessionId) {
          fail('Stale generation or invalid scope', 409, 'stale_generation');
        }
        if (!request.input || typeof request.input !== 'object' || Array.isArray(request.input)) {
          fail('Invalid input', 400, 'invalid_input');
        }
        const rawInput = request.input as Record<string, unknown>;
        if (request.kind === 'tool' && HUMAN_ONLY.has(request.action)) {
          fail('This action is reserved for the human user', 403, 'human_only');
        }
        if (request.kind === 'action' && request.action === 'upload') {
          return receiveChunk(rawInput, request.scope.sessionId);
        }
        const resolvedInput =
          request.kind === 'action' ? resolveUploaded(rawInput, request.scope.sessionId) : rawInput;
        return request.kind === 'tool'
          ? handleTool(request.action, resolvedInput)
          : handleAction(request.action, resolvedInput);
      });
      queue = run;
      return run;
    },
    async dispose() {
      disposed = true;
      uploads.clear();
      await queue.catch(() => undefined);
    },
  };
};
