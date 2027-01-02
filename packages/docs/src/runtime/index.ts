/**
 * Hosted v2 backend runtime for @chengzhiyi/pi-docs.
 * Manages collaborative Markdown documents in workspace state via broker CAS,
 * reads/commits workspace .md/.markdown/.pidoc files with SHA-256 protection,
 * and enforces Feishu-style reviewable red/green suggestions so Agent patches
 * never silently overwrite human edits.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  HOSTED_REVISION_RESTORE_ACTION,
  isHostedRevisionRestoreInput,
  normalizeProductionManifest,
  normalizeRevisionEntityId,
  type CreateHostedRuntime,
  type HostedInvocation,
  type HostedRevisionRestoreResult,
  type HostedRuntime,
  type HostedRuntimeContext,
  type HostedStateRecord,
  type ProductionManifest,
} from '@chengzhiyi/pi-web-protocol';
import { DOC_ID_RE, docTools, stripDocAliasPrefix, validatePatchOps } from '../contract/tools.ts';
import type {
  DocComment,
  DocRecord,
  DocRevisionSnapshot,
  DocSuggestion,
  DocSummary,
  TextAnchor,
  WorkspaceFileEntry,
  WorkspaceFilesResult,
} from '../contract/types.ts';
import { computeDocStats, extractDocumentParts, normalizeMarkdown, parseOutline, parseSections } from '../model/markdown.ts';
import { PatchAnchorError, applySuggestionToMarkdown, buildSuggestionsFromOps } from '../model/patch.ts';
import { evaluateDocProductionImpact, parseDocProductionLinks } from '../model/production-links.ts';
import {
  DOCS_REVISION_FORMAT,
  buildDocRevisionPayload,
  docRevisionEntityIds,
  recordDocAiEditRevisions,
  recordDocRevision,
} from './revisions.ts';

export const DOC_SCHEMA = 1;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_HISTORY = 30;
const MAX_SUGGESTIONS = 80;
const MAX_COMMENTS = 200;
const MAX_UPLOAD_CHARS = 18 * 1024 * 1024;
const MAX_UPLOAD_CHUNKS = 40;
const MAX_UPLOADS = 4;
const UPLOAD_TTL_MS = 5 * 60_000;
const STALE_BLANK_TTL_MS = 15 * 60_000;
const DEFAULT_UNTITLED_TITLES = new Set(['Untitled Document', '无标题文档']);

const HUMAN_ONLY = new Set([
  'create',
  'open',
  'sync',
  'rename',
  'save',
  'delete',
  'reload_disk',
  'add_comment',
  'reply_comment',
  'resolve_comment',
  'delete_comment',
  'resolve_suggestion',
  'revert',
  HOSTED_REVISION_RESTORE_ACTION,
  'upload',
]);

class DocRuntimeError extends Error {
  status: number;
  reason?: string;
  details?: Record<string, unknown>;

  constructor(message: string, status = 400, reason?: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'DocRuntimeError';
    this.status = status;
    this.reason = reason;
    this.details = details;
  }
}

function fail(message: string, status = 400, reason?: string, details?: Record<string, unknown>): never {
  throw new DocRuntimeError(message, status, reason, details);
}

const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

function titleFromPath(path: string): string {
  const base = path.split('/').pop() ?? path;
  return base.replace(/\.[^.]+$/, '').trim().slice(0, 120) || 'Untitled Document';
}

function sanitizeFileStem(title: string, fallback: string): string {
  const cleaned = title
    .replace(/[^\w\u4e00-\u9fff-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return cleaned || fallback;
}

function validateDocId(raw: unknown): string {
  if (typeof raw !== 'string') {
    fail('Invalid docId', 400, 'invalid_input');
  }
  const normalized = stripDocAliasPrefix(raw);
  if (!DOC_ID_RE.test(normalized)) {
    fail('Invalid docId', 400, 'invalid_input');
  }
  return normalized;
}

const DOC_FILE_EXT_RE = /\.(md|markdown|pidoc)$/i;

function isWorkspaceListUnsupported(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; reason?: unknown; message?: unknown };
  const haystack = `${String(e.code ?? '')} ${String(e.reason ?? '')} ${String(e.message ?? '')}`;
  return /method_denied|method_not_allowed|unknown_method|unsupported|not_implemented|unexpected broker/i.test(haystack);
}

interface WorkspaceListBroker {
  call(
    method: 'workspace.list',
    input?: { prefix?: string; maxDepth?: number; maxEntries?: number },
  ): Promise<{
    entries?: unknown[];
    truncated?: boolean;
  }>;
}

function normalizeWorkspacePath(raw: unknown): string {
  if (typeof raw !== 'string') fail('Workspace path must be a string', 400, 'invalid_input');
  const cleaned = raw.trim().replaceAll('\\', '/').replace(/^\.?\/+/, '');
  if (!cleaned || cleaned.includes('..') || /[\x00-\x1f]/.test(cleaned)) {
    fail(`Invalid workspace path: ${raw}`, 400, 'invalid_path');
  }
  return cleaned;
}

function ensureDocExtension(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.pidoc')) return path;
  return `${path.replace(/\.[^/.]+$/, '')}.md`;
}

export function migrateRecord(raw: unknown): DocRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Partial<DocRecord>;
  const schema = Number.isInteger(v.schema) ? v.schema! : 1;
  if (schema > DOC_SCHEMA) {
    fail(
      `Document ${v.docId ?? ''} was saved by a newer @chengzhiyi/pi-docs (schema ${schema}); update the plugin to open it`,
      409,
      'schema_newer',
    );
  }
  const docId = typeof v.docId === 'string' ? v.docId : randomUUID().slice(0, 8);
  const title = typeof v.title === 'string' && v.title.trim() ? v.title.trim() : 'Untitled Document';
  const markdown = typeof v.markdown === 'string' ? normalizeMarkdown(v.markdown) : '';
  const rev = Number.isInteger(v.rev) && v.rev! > 0 ? v.rev! : 1;
  return {
    schema: DOC_SCHEMA,
    docId,
    title,
    rev,
    markdown,
    comments: Array.isArray(v.comments) ? v.comments : [],
    suggestions: Array.isArray(v.suggestions) ? v.suggestions : [],
    history: Array.isArray(v.history) ? v.history : [],
    path: typeof v.path === 'string' ? v.path : null,
    diskHash: typeof v.diskHash === 'string' ? v.diskHash : null,
    savedRev: typeof v.savedRev === 'number' ? v.savedRev : null,
    updatedAt: typeof v.updatedAt === 'number' ? v.updatedAt : Date.now(),
  };
}

function isUntouchedBlank(rec: DocRecord): boolean {
  return (
    DEFAULT_UNTITLED_TITLES.has(rec.title) &&
    rec.markdown.trim() === '' &&
    rec.path === null &&
    rec.comments.length === 0 &&
    rec.suggestions.length === 0
  );
}

function summarizeRecord(rec: DocRecord): DocSummary {
  const openCommentCount = rec.comments.filter((c) => c.status === 'open').length;
  const pendingSuggestionCount = rec.suggestions.filter((s) => s.status === 'pending').length;
  return {
    docId: rec.docId,
    title: rec.title,
    rev: rec.rev,
    path: rec.path,
    savedRev: rec.savedRev,
    unsaved: rec.savedRev === null || rec.savedRev !== rec.rev,
    openCommentCount,
    pendingSuggestionCount,
    isBlankDraft: isUntouchedBlank(rec),
    stats: computeDocStats(rec.markdown),
    updatedAt: rec.updatedAt,
  };
}

function payloadForUi(rec: DocRecord) {
  return {
    doc: rec,
    outline: parseOutline(rec.markdown),
    stats: computeDocStats(rec.markdown),
  };
}

function serializePiDoc(rec: DocRecord): string {
  return `${JSON.stringify(
    {
      format: 'pi-doc',
      version: 1,
      title: rec.title,
      markdown: rec.markdown,
      comments: rec.comments,
      suggestions: rec.suggestions.filter((s) => s.status === 'pending'),
    },
    null,
    2,
  )}\n`;
}

function parsePiDoc(text: string, fallbackTitle: string): { title: string; markdown: string; comments: DocComment[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail('Invalid .pidoc JSON file', 400, 'invalid_file');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail('Invalid .pidoc content', 400, 'invalid_file');
  }
  const obj = parsed as Record<string, unknown>;
  const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : fallbackTitle;
  const markdown = typeof obj.markdown === 'string' ? normalizeMarkdown(obj.markdown) : '';
  const comments = Array.isArray(obj.comments) ? (obj.comments as DocComment[]) : [];
  return { title, markdown, comments };
}

function parseAnchorInput(raw: unknown): TextAnchor {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('anchor must be an object', 400, 'invalid_input');
  }
  const a = raw as Record<string, unknown>;
  const quote = typeof a.quote === 'string' ? a.quote.trim() : '';
  if (!quote || quote.length > 2000) {
    fail('anchor.quote must be a non-empty string (<= 2000 chars)', 400, 'invalid_input');
  }
  return {
    quote,
    ...(typeof a.before === 'string' && a.before ? { before: a.before.slice(0, 120) } : {}),
    ...(typeof a.after === 'string' && a.after ? { after: a.after.slice(0, 120) } : {}),
    ...(typeof a.sectionId === 'string' && a.sectionId ? { sectionId: a.sectionId.slice(0, 80) } : {}),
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
    for (const [key, item] of uploads) {
      if (now - item.at > UPLOAD_TTL_MS) uploads.delete(key);
    }
    const id = typeof input.id === 'string' && input.id.length <= 80 ? input.id : fail('Invalid upload id');
    const index = Number(input.index);
    const total = Number(input.total);
    const data = typeof input.data === 'string' ? input.data : fail('Upload chunk data must be a string');
    if (!Number.isInteger(total) || total < 1 || total > MAX_UPLOAD_CHUNKS) fail('Invalid upload chunk total');
    if (!Number.isInteger(index) || index < 0 || index >= total) fail('Invalid upload chunk index');

    let entry = uploads.get(id);
    if (!entry) {
      if (uploads.size >= MAX_UPLOADS) fail('Too many concurrent uploads', 429, 'upload_limit');
      entry = { owner: sessionId, total, chunks: new Array<string | undefined>(total), chars: 0, at: now };
      uploads.set(id, entry);
    }
    if (entry.owner !== sessionId || entry.total !== total) fail('Upload scope mismatch', 403, 'upload_mismatch');
    const prevLen = entry.chunks[index]?.length ?? 0;
    const nextChars = entry.chars - prevLen + data.length;
    if (nextChars > MAX_UPLOAD_CHARS) fail('Upload exceeds size limit', 413, 'too_large');
    entry.chunks[index] = data;
    entry.chars = nextChars;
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
      schema: DOC_SCHEMA,
      value,
      ...wsScope,
    })) as HostedStateRecord;
  }

  async function readIndex(): Promise<{ revision: number; docs: string[] }> {
    const rec = await readState('index');
    const docs = Array.isArray((rec.value as { docs?: unknown })?.docs)
      ? (rec.value as { docs: string[] }).docs.filter((d) => typeof d === 'string')
      : [];
    return { revision: rec.revision, docs };
  }

  async function addToIndex(docId: string): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const idx = await readIndex();
      if (idx.docs.includes(docId)) return;
      try {
        await writeState('index', idx.revision, { docs: [docId, ...idx.docs] });
        return;
      } catch (err) {
        if ((err as { status?: number })?.status !== 409 || attempt === 3) throw err;
      }
    }
  }

  async function removeFromIndex(docIds: Set<string>): Promise<void> {
    if (docIds.size === 0) return;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const idx = await readIndex();
      const next = idx.docs.filter((id) => !docIds.has(id));
      if (next.length === idx.docs.length) return;
      try {
        await writeState('index', idx.revision, { docs: next });
        return;
      } catch (err) {
        if ((err as { status?: number })?.status !== 409 || attempt === 3) throw err;
      }
    }
  }

  async function pruneStaleBlanks(excludeDocId?: string): Promise<void> {
    const idx = await readIndex();
    const now = Date.now();
    const expired = new Set<string>();
    for (const id of idx.docs) {
      if (id === excludeDocId) continue;
      const state = await readState(`doc.${id}`);
      const rec = migrateRecord(state.value);
      if (!rec) {
        expired.add(id);
        continue;
      }
      if (isUntouchedBlank(rec) && now - rec.updatedAt > STALE_BLANK_TTL_MS) {
        expired.add(id);
        await writeState(`doc.${id}`, state.revision, null).catch(() => undefined);
      }
    }
    if (expired.size > 0) {
      await removeFromIndex(expired);
    }
  }

  async function loadRecord(docIdRaw: unknown): Promise<{ revision: number; record: DocRecord }> {
    const docId = validateDocId(docIdRaw);
    const state = await readState(`doc.${docId}`);
    const record = migrateRecord(state.value);
    if (!record) fail(`Document ${docId} not found`, 404, 'doc_unavailable');
    return { revision: state.revision, record };
  }

  function pushSnapshot(rec: DocRecord, kind: DocRevisionSnapshot['kind'], summary: string): void {
    const snap: DocRevisionSnapshot = {
      rev: rec.rev,
      kind,
      summary: summary.slice(0, 140),
      markdown: rec.markdown,
      timestamp: Date.now(),
    };
    rec.history = [...rec.history.filter((h) => h.rev !== rec.rev), snap].slice(-MAX_HISTORY);
  }

  async function createAndStoreRecord(
    title: string,
    markdown: string,
    opts: {
      comments?: DocComment[];
      path?: string | null;
      diskHash?: string | null;
      savedRev?: number | null;
      kind?: DocRevisionSnapshot['kind'];
      summary?: string;
    } = {},
  ): Promise<DocRecord> {
    const docId = randomUUID().slice(0, 8);
    const normalized = normalizeMarkdown(markdown);
    const now = Date.now();
    const record: DocRecord = {
      schema: DOC_SCHEMA,
      docId,
      title: title.trim().slice(0, 120) || 'Untitled Document',
      rev: 1,
      markdown: normalized,
      comments: opts.comments ?? [],
      suggestions: [],
      history: [
        {
          rev: 1,
          kind: opts.kind ?? 'create',
          summary: opts.summary ?? `Created ${title}`,
          markdown: normalized,
          timestamp: now,
        },
      ],
      path: opts.path ?? null,
      diskHash: opts.diskHash ?? null,
      savedRev: opts.savedRev ?? null,
      updatedAt: now,
    };
    await writeState(`doc.${docId}`, 0, record);
    await addToIndex(docId);
    const initialActor = opts.kind === 'import' ? 'import' : opts.summary?.startsWith('Agent ') ? 'agent' : 'human';
    await recordDocRevision(broker, record, {
      actor: initialActor,
      summary: opts.summary ?? `Created ${record.title}`,
      sourceAction: opts.kind === 'import' ? 'open' : 'create',
    });
    return record;
  }

  async function saveToWorkspace(
    stateRevision: number,
    record: DocRecord,
    requestedPath?: string,
    opts: {
      force?: boolean;
      poster?: { mime?: 'image/webp' | 'image/png'; dataBase64?: string; width?: number; height?: number };
    } = {},
  ): Promise<{ docId: string; path: string; bytes: number; hash: string; rev: number }> {
    const rawPath = requestedPath?.trim()
      ? normalizeWorkspacePath(requestedPath)
      : record.path ?? `docs/${sanitizeFileStem(record.title, record.docId)}.md`;
    const targetPath = ensureDocExtension(rawPath);
    let expectedHash: string | null = targetPath === record.path ? record.diskHash : null;
    if (opts.force === true) {
      try {
        const diskFile = (await broker.call('workspace.read', {
          path: targetPath,
          encoding: 'utf-8',
        })) as { content?: string; text?: string; hash?: string } | null;
        const diskText = diskFile?.content ?? diskFile?.text;
        expectedHash =
          diskFile && typeof diskText === 'string'
            ? (diskFile.hash ?? sha256(Buffer.from(diskText, 'utf8')))
            : null;
      } catch (err) {
        const e = err as { status?: unknown; code?: unknown; reason?: unknown; message?: unknown } | null;
        const isNotFound =
          e?.status === 404 ||
          e?.code === 'ENOENT' ||
          e?.reason === 'file_not_found' ||
          /enoent|not.?found/i.test(String(e?.message ?? ''));
        if (isNotFound) {
          expectedHash = null;
        } else {
          throw err;
        }
      }
    }

    const text = targetPath.toLowerCase().endsWith('.pidoc')
      ? serializePiDoc(record)
      : `${normalizeMarkdown(record.markdown)}\n`;
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length > MAX_FILE_BYTES) fail('Document exceeds 16 MiB workspace file limit', 413, 'too_large');

    const saved = (await broker.call('workspace.commit', {
      path: targetPath,
      text,
      expectedHash,
    })) as { hash?: string };

    const computedHash = sha256(bytes);
    if (saved?.hash && saved.hash !== computedHash) {
      fail('Saved file SHA-256 hash mismatch', 500, 'hash_mismatch');
    }

    record.path = targetPath;
    record.diskHash = saved?.hash ?? computedHash;
    record.savedRev = record.rev;
    record.updatedAt = Date.now();
    await writeState(`doc.${record.docId}`, stateRevision, record);
    const poster = opts.poster;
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
      path: targetPath,
      bytes: bytes.length,
      hash: record.diskHash,
      rev: record.rev,
    };
  }

  async function openFromWorkspace(pathRaw: unknown): Promise<DocRecord> {
    const targetPath = ensureDocExtension(normalizeWorkspacePath(pathRaw));
    const file = (await broker.call('workspace.read', {
      path: targetPath,
      encoding: 'utf-8',
    })) as { content?: string; text?: string; hash?: string } | null;

    const text = file?.content ?? file?.text;
    if (!file || typeof text !== 'string') {
      fail(`${targetPath} not found in workspace`, 404, 'file_not_found');
    }
    const diskHash = file.hash ?? sha256(Buffer.from(text, 'utf8'));

    // If a doc bound to this path already exists, refresh it if unchanged or return existing
    const idx = await readIndex();
    for (const id of idx.docs) {
      const state = await readState(`doc.${id}`);
      const existing = migrateRecord(state.value);
      if (existing && existing.path === targetPath) {
        if (existing.diskHash !== diskHash) {
          const parsed = targetPath.toLowerCase().endsWith('.pidoc')
            ? parsePiDoc(text, titleFromPath(targetPath))
            : (() => {
                const normalizedMd = normalizeMarkdown(text);
                const h1 = extractDocumentParts(normalizedMd).leadingH1;
                return {
                  title: h1 || existing.title,
                  markdown: normalizedMd,
                  comments: existing.comments,
                };
              })();
          existing.markdown = parsed.markdown;
          existing.title = parsed.title;
          existing.rev += 1;
          existing.diskHash = diskHash;
          existing.savedRev = existing.rev;
          existing.updatedAt = Date.now();
          pushSnapshot(existing, 'import', `Reloaded from ${targetPath}`);
          await writeState(`doc.${existing.docId}`, state.revision, existing);
        }
        return existing;
      }
    }

    const fallbackTitle = titleFromPath(targetPath);
    if (targetPath.toLowerCase().endsWith('.pidoc')) {
      const parsed = parsePiDoc(text, fallbackTitle);
      return createAndStoreRecord(parsed.title, parsed.markdown, {
        comments: parsed.comments,
        path: targetPath,
        diskHash,
        savedRev: 1,
        kind: 'import',
        summary: `Opened ${targetPath}`,
      });
    }

    const normalized = normalizeMarkdown(text);
    const firstH1 = extractDocumentParts(normalized).leadingH1;
    return createAndStoreRecord(firstH1 || fallbackTitle, normalized, {
      path: targetPath,
      diskHash,
      savedRev: 1,
      kind: 'import',
      summary: `Opened ${targetPath}`,
    });
  }

  async function handle(request: HostedInvocation): Promise<unknown> {
    if (disposed) fail('Runtime disposed', 503, 'disposed');
    if (request.kind === 'tool' && HUMAN_ONLY.has(request.action)) {
      fail(`Action "${request.action}" is human-only and cannot be called by an agent tool`, 403, 'human_only');
    }

    const rawInput =
      request.input && typeof request.input === 'object' && !Array.isArray(request.input)
        ? (request.input as Record<string, unknown>)
        : {};
    const input = request.action === 'upload' ? rawInput : resolveUploaded(rawInput, request.scope.sessionId);

    switch (request.action) {
      case 'guide': {
        return {
          workflow: [
            '1. Call doc_read() without docId to list existing documents, or doc_read({ docId, outlineOnly: true }) to inspect headings, open comments, and pending suggestions.',
            '2. For long docs, call doc_read({ docId, sectionId }) to load only the section you need.',
            '3. Call doc_create({ title, markdown }) to draft a new document and surface a clickable doc:<id> card.',
            '4. Call doc_patch({ docId, baseRev, summary, ops }) to propose targeted edits (replace / insert_after / insert_before / delete / append). Edits appear in the Feishu-style editor as red/green Suggestions so the user can Accept or Reject without losing manual edits.',
            '5. When addressing inline user comments, link ops with commentId and call doc_comment_reply({ docId, commentId, text }) to explain your change.',
            '6. Call doc_save({ docId, path }) to commit the Markdown to a workspace .md file.',
          ],
          markdownTips: [
            'Use GFM tables, task lists (- [ ] / - [x]), fenced code blocks, and Callouts (> [!NOTE], > [!TIP], > [!WARNING], > [!IMPORTANT]).',
            'Always copy exact target substrings from doc_read when building doc_patch anchors; add before/after or sectionId if a phrase appears multiple times.',
          ],
        };
      }

      case 'list': {
        await pruneStaleBlanks();
        const idx = await readIndex();
        const docs: DocSummary[] = [];
        for (const id of idx.docs) {
          const state = await readState(`doc.${id}`);
          const rec = migrateRecord(state.value);
          if (rec) docs.push(summarizeRecord(rec));
        }
        return { docs };
      }

      case 'list_workspace_files': {
        const prefix =
          typeof input.prefix === 'string' && input.prefix.trim()
            ? normalizeWorkspacePath(input.prefix)
            : undefined;
        const maxDepth =
          typeof input.maxDepth === 'number' && Number.isFinite(input.maxDepth)
            ? Math.min(4, Math.max(1, Math.trunc(input.maxDepth)))
            : 4;
        const maxEntries =
          typeof input.maxEntries === 'number' && Number.isFinite(input.maxEntries)
            ? Math.min(500, Math.max(1, Math.trunc(input.maxEntries)))
            : 500;
        try {
          const rawRes = await (broker as unknown as WorkspaceListBroker).call('workspace.list', {
            ...(prefix ? { prefix } : {}),
            maxDepth,
            maxEntries,
          });
          const rawEntries = Array.isArray(rawRes?.entries) ? rawRes.entries : [];
          const entries: WorkspaceFileEntry[] = [];
          for (const item of rawEntries) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
            const rec = item as Record<string, unknown>;
            const path = typeof rec.path === 'string' ? rec.path.trim().replaceAll('\\', '/').replace(/^\.?\/+/, '') : '';
            const kind = rec.kind === 'dir' ? 'dir' : rec.kind === 'file' || rec.kind === undefined ? 'file' : null;
            if (!path || !kind || path.includes('..')) continue;
            if (kind === 'file' && !DOC_FILE_EXT_RE.test(path)) continue;
            const name =
              typeof rec.name === 'string' && rec.name.trim()
                ? rec.name.trim()
                : path.split('/').pop() || path;
            const bytes =
              typeof rec.bytes === 'number' && Number.isFinite(rec.bytes)
                ? rec.bytes
                : typeof rec.size === 'number' && Number.isFinite(rec.size)
                  ? rec.size
                  : undefined;
            entries.push({
              path,
              name,
              kind,
              ...(bytes !== undefined ? { bytes } : {}),
              ...(typeof rec.mtimeMs === 'number' && Number.isFinite(rec.mtimeMs) ? { mtimeMs: rec.mtimeMs } : {}),
            });
          }
          const result: WorkspaceFilesResult = {
            supported: true,
            entries,
            truncated: Boolean(rawRes?.truncated),
          };
          return result;
        } catch (err) {
          if (isWorkspaceListUnsupported(err)) {
            const fallback: WorkspaceFilesResult = {
              supported: false,
              entries: [],
              truncated: false,
            };
            return fallback;
          }
          throw err;
        }
      }

      case 'get': {
        const { record } = await loadRecord(input.docId);
        return payloadForUi(record);
      }

      case 'read': {
        if (input.docId === undefined || input.docId === '') {
          const idx = await readIndex();
          const docs: DocSummary[] = [];
          for (const id of idx.docs) {
            const state = await readState(`doc.${id}`);
            const rec = migrateRecord(state.value);
            if (rec) docs.push(summarizeRecord(rec));
          }
          return { docs };
        }
        const { record } = await loadRecord(input.docId);
        const outline = parseOutline(record.markdown);
        const stats = computeDocStats(record.markdown);
        const openComments = record.comments.filter((c) => c.status === 'open');
        const pendingSuggestions = record.suggestions.filter((s) => s.status === 'pending');
        const productionLinks = parseDocProductionLinks(record.markdown);

        if (input.outlineOnly === true) {
          return {
            docId: record.docId,
            title: record.title,
            rev: record.rev,
            path: record.path,
            outline,
            stats,
            openComments,
            pendingSuggestions,
            ...(productionLinks.hasLinks ? { productionLinks } : {}),
          };
        }

        if (typeof input.sectionId === 'string' && input.sectionId.trim()) {
          const sections = parseSections(record.markdown);
          const sec = sections.find((s) => s.id === input.sectionId);
          if (!sec) {
            fail(
              `Section "${input.sectionId}" not found. Available sections: ${outline.map((o) => o.id).join(', ') || '(none)'}`,
              404,
              'section_not_found',
            );
          }
          return {
            docId: record.docId,
            title: record.title,
            rev: record.rev,
            path: record.path,
            section: sec,
            outline,
            stats,
            openComments,
            pendingSuggestions,
            ...(productionLinks.hasLinks ? { productionLinks } : {}),
          };
        }

        return {
          docId: record.docId,
          title: record.title,
          rev: record.rev,
          path: record.path,
          markdown: record.markdown,
          outline,
          stats,
          openComments,
          pendingSuggestions,
          ...(productionLinks.hasLinks ? { productionLinks } : {}),
        };
      }

      case 'create':
      case 'create_tool': {
        await pruneStaleBlanks();
        const hasPath = typeof input.path === 'string' && input.path.trim().length > 0;
        const hasMarkdown = typeof input.markdown === 'string';

        if (hasPath && !hasMarkdown) {
          const opened = await openFromWorkspace(input.path);
          return request.action === 'create'
            ? payloadForUi(opened)
            : {
                docId: opened.docId,
                title: opened.title,
                rev: opened.rev,
                path: opened.path,
                outline: parseOutline(opened.markdown),
                stats: computeDocStats(opened.markdown),
                link: `doc:${opened.docId}`,
              };
        }

        const title =
          typeof input.title === 'string' && input.title.trim()
            ? input.title.trim().slice(0, 120)
            : hasPath
              ? titleFromPath(String(input.path))
              : 'Untitled Document';
        const markdown = hasMarkdown ? String(input.markdown) : '';

        const created = await createAndStoreRecord(title, markdown, {
          path: hasPath ? ensureDocExtension(normalizeWorkspacePath(input.path)) : null,
          kind: 'create',
          summary: request.kind === 'tool' ? `Agent created "${title}"` : `Created "${title}"`,
        });

        let saved: { path: string; hash: string; bytes: number } | undefined;
        if (input.saveToWorkspace === true) {
          const loaded = await loadRecord(created.docId);
          saved = await saveToWorkspace(loaded.revision, loaded.record, hasPath ? String(input.path) : undefined);
        }

        if (request.action === 'create') {
          const refreshed = await loadRecord(created.docId);
          return payloadForUi(refreshed.record);
        }

        return {
          docId: created.docId,
          title: created.title,
          rev: created.rev,
          path: saved?.path ?? created.path,
          outline: parseOutline(created.markdown),
          stats: computeDocStats(created.markdown),
          link: `doc:${created.docId}`,
          ...(saved ? { saved } : {}),
        };
      }

      case 'open': {
        const opened = await openFromWorkspace(input.path);
        return payloadForUi(opened);
      }

      case 'sync': {
        const { revision, record } = await loadRecord(input.docId);
        if (typeof input.markdown !== 'string') fail('markdown must be a string', 400, 'invalid_input');
        const nextMd = normalizeMarkdown(input.markdown);
        const nextTitle =
          typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 120) : record.title;

        const changed = nextMd !== record.markdown || nextTitle !== record.title;
        if (changed) {
          record.title = nextTitle;
          record.markdown = nextMd;
          record.rev += 1;
          record.updatedAt = Date.now();
          pushSnapshot(record, 'human', 'Manual edit');
          await writeState(`doc.${record.docId}`, revision, record);
          await recordDocRevision(broker, record, {
            actor: 'human',
            summary: 'Manual edit',
            sourceAction: 'sync',
            coalesceKey: 'human:sync',
          });
        }
        return payloadForUi(record);
      }

      case 'rename': {
        const { revision, record } = await loadRecord(input.docId);
        const title =
          typeof input.title === 'string' && input.title.trim()
            ? input.title.trim().slice(0, 120)
            : fail('title is required', 400, 'invalid_input');
        if (title !== record.title) {
          record.title = title;
          record.rev += 1;
          record.updatedAt = Date.now();
          await writeState(`doc.${record.docId}`, revision, record);
        }
        return payloadForUi(record);
      }

      case 'save':
      case 'save_tool': {
        const { revision, record } = await loadRecord(input.docId);
        const requestedPath = typeof input.path === 'string' && input.path.trim() ? input.path.trim() : undefined;
        const allowForce = request.action === 'save' && request.kind === 'action' && input.force === true;
        const poster =
          input.poster && typeof input.poster === 'object'
            ? (input.poster as { mime?: 'image/webp' | 'image/png'; dataBase64?: string; width?: number; height?: number })
            : undefined;
        const result = await saveToWorkspace(revision, record, requestedPath, { force: allowForce, poster });
        const refreshed = await loadRecord(record.docId);
        await recordDocRevision(broker, refreshed.record, {
          actor: request.kind === 'tool' ? 'agent' : 'human',
          summary: `Saved ${result.path}`,
          sourceAction: request.action,
        });
        if (request.action === 'save') {
          return { ...payloadForUi(refreshed.record), saved: result };
        }
        return { ...result, link: `doc:${record.docId}` };
      }

      case 'delete': {
        const docId = validateDocId(input.docId);
        const state = await readState(`doc.${docId}`);
        const existing = migrateRecord(state.value);
        if (!existing) fail(`Document ${docId} not found`, 404, 'doc_unavailable');
        await writeState(`doc.${docId}`, state.revision, null);
        await removeFromIndex(new Set([docId]));
        const idx = await readIndex();
        const docs: DocSummary[] = [];
        for (const id of idx.docs) {
          const s = await readState(`doc.${id}`);
          const rec = migrateRecord(s.value);
          if (rec) docs.push(summarizeRecord(rec));
        }
        return { deleted: true, docId, docs };
      }

      case 'reload_disk': {
        const { revision, record } = await loadRecord(input.docId);
        if (!record.path) fail('Document is not bound to a workspace file', 400, 'no_path');
        const targetPath = record.path;
        const file = (await broker.call('workspace.read', {
          path: targetPath,
          encoding: 'utf-8',
        })) as { content?: string; text?: string; hash?: string } | null;
        const text = file?.content ?? file?.text;
        if (!file || typeof text !== 'string') {
          fail(`${targetPath} not found in workspace`, 404, 'file_not_found');
        }
        const diskHash = file.hash ?? sha256(Buffer.from(text, 'utf8'));
        const lastSnap = record.history[record.history.length - 1];
        if (!lastSnap || lastSnap.markdown !== record.markdown) {
          pushSnapshot(record, 'human', 'Backup before reloading from disk');
        }
        if (targetPath.toLowerCase().endsWith('.pidoc')) {
          const parsed = parsePiDoc(text, titleFromPath(targetPath));
          record.title = parsed.title;
          record.markdown = parsed.markdown;
          record.comments = parsed.comments;
        } else {
          const normalized = normalizeMarkdown(text);
          const firstH1 = extractDocumentParts(normalized).leadingH1;
          record.markdown = normalized;
          if (firstH1) record.title = firstH1;
        }
        record.rev += 1;
        record.diskHash = diskHash;
        record.savedRev = record.rev;
        record.updatedAt = Date.now();
        pushSnapshot(record, 'import', `Reloaded from ${targetPath}`);
        await writeState(`doc.${record.docId}`, revision, record);
        await recordDocRevision(broker, record, {
          actor: 'import',
          summary: `Reloaded from ${targetPath}`,
          sourceAction: 'reload_disk',
        });
        return payloadForUi(record);
      }

      case 'patch': {
        const { revision, record } = await loadRecord(input.docId);
        const ops = validatePatchOps(input.ops);
        const mode = input.mode === 'suggest' ? 'suggest' : 'direct';
        const summary = typeof input.summary === 'string' && input.summary.trim() ? input.summary.trim().slice(0, 160) : undefined;

        let created: DocSuggestion[];
        try {
          created = buildSuggestionsFromOps(record.markdown, record.rev, ops, summary);
        } catch (err) {
          if (err instanceof PatchAnchorError) {
            fail(err.message, 409, err.reason, { opIndex: err.opIndex, currentRev: record.rev });
          }
          throw err;
        }

        if (mode === 'suggest') {
          record.suggestions = [...record.suggestions, ...created].slice(-MAX_SUGGESTIONS);
          record.updatedAt = Date.now();
          await writeState(`doc.${record.docId}`, revision, record);

          return {
            docId: record.docId,
            title: record.title,
            rev: record.rev,
            status: 'suggestions_queued',
            applied: false,
            count: created.length,
            suggestionIds: created.map((s) => s.id),
            suggestions: created.map((s) => ({
              id: s.id,
              op: s.op,
              reason: s.reason,
              commentId: s.commentId,
              originalPreview: s.originalText.slice(0, 120),
              proposedPreview: s.proposedText.slice(0, 120),
            })),
            link: `doc:${record.docId}`,
            message: `Queued ${created.length} reviewable red/green suggestion(s) in Docs without overwriting manual edits. The user can inspect and Accept or Reject each change in the document.`,
          };
        }

        // Default direct mode: apply edits immediately and record pre-AI + AI revisions in unified history.
        const beforeSnapshot = { title: record.title, markdown: record.markdown, rev: record.rev };
        let currentMd = record.markdown;
        let appliedCount = 0;
        const now = Date.now();
        for (const s of created) {
          const res = applySuggestionToMarkdown(currentMd, s);
          if (!res.ok) {
            fail(res.message, 409, res.reason, { currentRev: record.rev });
          }
          currentMd = res.markdown;
          appliedCount += 1;
          if (s.commentId) {
            const linked = record.comments.find((c) => c.id === s.commentId);
            if (linked && linked.status === 'open') {
              linked.status = 'resolved';
              linked.updatedAt = now;
            }
          }
        }

        const revSummary = summary || (appliedCount === 1 ? created[0]?.reason || 'AI edited document' : `AI applied ${appliedCount} edits`);
        record.markdown = currentMd;
        record.rev += 1;
        record.updatedAt = now;
        pushSnapshot(record, 'agent_accept', revSummary);
        await writeState(`doc.${record.docId}`, revision, record);
        await recordDocAiEditRevisions(broker, beforeSnapshot, record, {
          sourceAction: 'doc_patch',
          summary: revSummary,
        });

        return {
          docId: record.docId,
          title: record.title,
          rev: record.rev,
          status: 'applied',
          applied: true,
          count: appliedCount,
          summary: revSummary,
          link: `doc:${record.docId}`,
          message: `Applied ${appliedCount} edit(s) directly to "${record.title}" (rev ${record.rev}). Recorded in version history for one-click undo.`,
        };
      }

      case 'resolve_suggestion': {
        const { revision, record } = await loadRecord(input.docId);
        const decision = input.decision;
        if (decision !== 'accept' && decision !== 'reject' && decision !== 'accept_all' && decision !== 'reject_all') {
          fail('decision must be accept, reject, accept_all, or reject_all', 400, 'invalid_input');
        }

        const now = Date.now();
        let targets: DocSuggestion[];
        if (decision === 'accept_all' || decision === 'reject_all') {
          targets = record.suggestions.filter((s) => s.status === 'pending');
        } else {
          const sid = typeof input.suggestionId === 'string' ? input.suggestionId : fail('suggestionId is required');
          const found = record.suggestions.find((s) => s.id === sid && s.status === 'pending');
          if (!found) fail(`Pending suggestion ${sid} not found`, 404, 'suggestion_not_found');
          targets = [found];
        }

        if (decision === 'reject' || decision === 'reject_all') {
          for (const s of targets) {
            s.status = 'rejected';
            s.resolvedAt = now;
          }
          record.updatedAt = now;
          await writeState(`doc.${record.docId}`, revision, record);
          return { ...payloadForUi(record), rejectedCount: targets.length };
        }

        let currentMd = record.markdown;
        let appliedCount = 0;
        const failed: Array<{ id: string; reason: string; message: string }> = [];

        for (const s of targets) {
          const res = applySuggestionToMarkdown(currentMd, s);
          if (res.ok) {
            currentMd = res.markdown;
            s.status = 'accepted';
            s.resolvedAt = now;
            if (s.commentId) {
              const linked = record.comments.find((c) => c.id === s.commentId);
              if (linked && linked.status === 'open') {
                linked.status = 'resolved';
                linked.updatedAt = now;
              }
            }
            appliedCount += 1;
          } else {
            failed.push({ id: s.id, reason: res.reason, message: res.message });
          }
        }

        if (appliedCount > 0) {
          const beforeAccept = { title: record.title, markdown: record.markdown, rev: record.rev };
          const acceptSummary =
            appliedCount === 1
              ? `Accepted suggestion: ${targets[0]?.reason ?? targets[0]?.op ?? 'edit'}`
              : `Accepted ${appliedCount} AI suggestions`;
          record.markdown = currentMd;
          record.rev += 1;
          record.updatedAt = now;
          pushSnapshot(record, 'agent_accept', acceptSummary);
          await writeState(`doc.${record.docId}`, revision, record);
          await recordDocAiEditRevisions(broker, beforeAccept, record, {
            sourceAction: 'resolve_suggestion',
            summary: acceptSummary,
          });
        } else if (failed.length > 0 && decision === 'accept') {
          fail(failed[0]!.message, 409, failed[0]!.reason);
        }

        return { ...payloadForUi(record), appliedCount, failed };
      }

      case 'add_comment': {
        const { revision, record } = await loadRecord(input.docId);
        const anchor = parseAnchorInput(input.anchor);
        const text =
          typeof input.text === 'string' && input.text.trim()
            ? input.text.trim().slice(0, 4000)
            : fail('Comment text is required', 400, 'invalid_input');
        const now = Date.now();
        const comment: DocComment = {
          id: `cmt-${randomUUID().slice(0, 8)}`,
          anchor,
          author: 'human',
          text,
          status: 'open',
          createdAt: now,
          updatedAt: now,
          replies: [],
        };
        record.comments = [...record.comments, comment].slice(-MAX_COMMENTS);
        record.updatedAt = now;
        await writeState(`doc.${record.docId}`, revision, record);
        return { ...payloadForUi(record), comment };
      }

      case 'reply_comment':
      case 'comment_reply': {
        const { revision, record } = await loadRecord(input.docId);
        const cid = typeof input.commentId === 'string' ? input.commentId : fail('commentId is required');
        const comment = record.comments.find((c) => c.id === cid);
        if (!comment) fail(`Comment ${cid} not found`, 404, 'comment_not_found');
        const text =
          typeof input.text === 'string' && input.text.trim()
            ? input.text.trim().slice(0, 4000)
            : fail('Reply text is required', 400, 'invalid_input');
        const now = Date.now();
        const author = request.kind === 'tool' ? 'agent' : 'human';
        comment.replies.push({
          id: `rep-${randomUUID().slice(0, 8)}`,
          author,
          text,
          createdAt: now,
        });
        comment.updatedAt = now;
        if (input.resolve === true) {
          comment.status = 'resolved';
        }
        record.updatedAt = now;
        await writeState(`doc.${record.docId}`, revision, record);
        return request.kind === 'tool'
          ? { docId: record.docId, commentId: comment.id, status: comment.status, repliesCount: comment.replies.length }
          : { ...payloadForUi(record), comment };
      }

      case 'resolve_comment': {
        const { revision, record } = await loadRecord(input.docId);
        const cid = typeof input.commentId === 'string' ? input.commentId : fail('commentId is required');
        const comment = record.comments.find((c) => c.id === cid);
        if (!comment) fail(`Comment ${cid} not found`, 404, 'comment_not_found');
        const nextStatus = input.status === 'open' || input.status === 'resolved'
          ? input.status
          : comment.status === 'open'
            ? 'resolved'
            : 'open';
        comment.status = nextStatus;
        comment.updatedAt = Date.now();
        record.updatedAt = comment.updatedAt;
        await writeState(`doc.${record.docId}`, revision, record);
        return { ...payloadForUi(record), comment };
      }

      case 'delete_comment': {
        const { revision, record } = await loadRecord(input.docId);
        const cid = typeof input.commentId === 'string' ? input.commentId : fail('commentId is required');
        const before = record.comments.length;
        record.comments = record.comments.filter((c) => c.id !== cid);
        if (record.comments.length === before) fail(`Comment ${cid} not found`, 404, 'comment_not_found');
        record.updatedAt = Date.now();
        await writeState(`doc.${record.docId}`, revision, record);
        return payloadForUi(record);
      }

      case 'revert': {
        const { revision, record } = await loadRecord(input.docId);
        if (record.history.length < 2) {
          fail('No earlier revision snapshot available to revert', 400, 'no_history');
        }
        const targetRev = typeof input.targetRev === 'number' ? input.targetRev : undefined;
        const target =
          targetRev !== undefined
            ? record.history.find((h) => h.rev === targetRev)
            : record.history[record.history.length - 2];
        if (!target) fail(`Revision ${targetRev} not found in history`, 404, 'rev_not_found');

        record.markdown = target.markdown;
        record.rev += 1;
        record.updatedAt = Date.now();
        pushSnapshot(record, 'revert', `Reverted to rev ${target.rev}`);
        await writeState(`doc.${record.docId}`, revision, record);
        await recordDocRevision(broker, record, {
          actor: 'revert',
          summary: `Reverted to rev ${target.rev}`,
          sourceAction: 'revert',
        });
        return payloadForUi(record);
      }

      case HOSTED_REVISION_RESTORE_ACTION: {
        if (!isHostedRevisionRestoreInput(input)) {
          fail('Invalid revision restore request', 400, 'invalid_input');
        }
        const entityId = normalizeRevisionEntityId(input.entityId, 'doc:');
        if (!entityId) fail('Invalid document entityId', 400, 'invalid_input');

        let loaded: { revision: number; record: DocRecord } | null = null;
        if (entityId.startsWith('file:')) {
          const targetPath = entityId.slice('file:'.length);
          const idx = await readIndex();
          for (const id of idx.docs) {
            const st = await readState(`doc.${id}`);
            const rec = migrateRecord(st.value);
            if (rec && rec.path === targetPath) {
              loaded = { revision: st.revision, record: rec };
              break;
            }
          }
        } else {
          loaded = await loadRecord(entityId);
        }
        if (!loaded) fail(`Document entity "${entityId}" not found`, 404, 'doc_unavailable');

        const { revision, record } = loaded;
        const snapshot = await broker.call('revisions.get', {
          entityId,
          scope: input.scope ?? 'workspace',
          revId: input.targetRevId,
        });
        if (!snapshot) fail(`Revision ${input.targetRevId} not found`, 404, 'rev_not_found');
        if (snapshot.payload.format !== DOCS_REVISION_FORMAT || snapshot.payload.encoding !== 'json') {
          fail(`Incompatible snapshot format: ${snapshot.payload.format}`, 409, 'incompatible_snapshot');
        }
        const data = snapshot.payload.data as { title?: unknown; markdown?: unknown } | null;
        if (!data || typeof data !== 'object' || typeof data.markdown !== 'string') {
          fail('Corrupt document snapshot payload', 409, 'invalid_snapshot');
        }

        const now = Date.now();
        record.markdown = normalizeMarkdown(data.markdown);
        if (typeof data.title === 'string' && data.title.trim()) {
          record.title = data.title.trim().slice(0, 120);
        }
        // Discard stale pending suggestions anchored to pre-restore markdown
        record.suggestions = record.suggestions.filter((s) => s.status !== 'pending');
        record.rev += 1;
        record.updatedAt = now;
        const revertSummary = `Reverted to v${snapshot.seq}`;
        pushSnapshot(record, 'revert', revertSummary);
        await writeState(`doc.${record.docId}`, revision, record);

        let diskSync: 'synced' | 'dirty' | 'none' = 'none';
        if (record.path) {
          try {
            const diskFile = (await broker.call('workspace.read', {
              path: record.path,
              encoding: 'utf-8',
            })) as { content?: string; text?: string; hash?: string } | null;
            const diskText = diskFile?.content ?? diskFile?.text;
            const liveHash =
              diskFile && typeof diskText === 'string'
                ? (diskFile.hash ?? sha256(Buffer.from(diskText, 'utf8')))
                : null;
            if (liveHash && record.diskHash && liveHash === record.diskHash) {
              const refreshed = await loadRecord(record.docId);
              await saveToWorkspace(refreshed.revision, refreshed.record, record.path);
              diskSync = 'synced';
            } else {
              diskSync = 'dirty';
            }
          } catch {
            diskSync = 'dirty';
          }
        }

        const latestPayload = buildDocRevisionPayload(record);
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
        for (const altId of docRevisionEntityIds(record)) {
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

      case 'production_links': {
        const markdown =
          typeof input.markdown === 'string'
            ? normalizeMarkdown(input.markdown)
            : (await loadRecord(input.docId)).record.markdown;
        const parsed = parseDocProductionLinks(markdown);
        const candidatePath =
          typeof input.manifestPath === 'string' && input.manifestPath.trim()
            ? normalizeWorkspacePath(input.manifestPath)
            : parsed.manifestPath ?? 'production.json';
        let manifest: ProductionManifest | null = null;
        if (candidatePath.toLowerCase().endsWith('.json')) {
          try {
            const file = (await broker.call('workspace.read', {
              path: candidatePath,
              encoding: 'utf-8',
            })) as { content?: string; text?: string } | null;
            const rawText = file?.content ?? file?.text;
            if (typeof rawText === 'string' && rawText.trim()) {
              manifest = normalizeProductionManifest(JSON.parse(rawText));
            }
          } catch {
            // Manifest file is optional; ignore missing or unreadable files
          }
        }
        const summary = evaluateDocProductionImpact(markdown, manifest);
        return {
          ...summary,
          manifestPath: manifest ? candidatePath : parsed.manifestPath,
          manifestLoaded: Boolean(manifest),
        };
      }

      case 'upload':
        return receiveChunk(input, request.scope.sessionId);

      default:
        fail(`Unknown action: ${request.action}`, 400, 'unknown_action');
    }
  }

  return {
    describe() {
      return { tools: docTools() };
    },
    health() {
      return { ok: !disposed, schema: DOC_SCHEMA };
    },
    invoke(request: HostedInvocation) {
      const next = queue.then(() => handle(request));
      queue = next.catch(() => undefined);
      return next;
    },
    dispose() {
      disposed = true;
      uploads.clear();
    },
  };
};
