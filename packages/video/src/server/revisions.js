// Unified Canvas Revision & AI-Edit Undo adapter (`revisions` capability) for @chengzhiyi/pi-video.
// Zero runtime dependencies: mirrors the @chengzhiyi/pi-web-protocol `revisions` contract directly.
// Critical guarantee: heavy binary media (.mp4/.wav/.png/.glb/etc.) is NEVER inlined into snapshots;
// snapshots store ONLY lightweight project timeline JSON / text artifacts (`video/project/v1`) plus
// optional SHA-256 + byte-length `externalRefs` for referenced media files on disk.

import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const HOSTED_REVISION_CAPABILITY = 'revisions';
export const HOSTED_REVISION_RESTORE_ACTION = 'revision_restore';
export const HOSTED_FRAME_REVISION_CHANGED = 'revisionChanged';
export const VIDEO_REVISION_FORMAT = 'video/project/v1';
export const VIDEO_PANEL_ALIAS_PREFIX = 'video:';

export const REVISION_LIMITS = Object.freeze({
  maxEntityIdLength: 512,
  maxSummaryLength: 160,
  maxTitleLength: 120,
  maxFormatLength: 64,
  maxCoalesceKeyLength: 128,
  maxReasonLength: 500,
  maxJsonPayloadBytes: 16 * 1024 * 1024,
  maxBinaryPayloadBytes: 32 * 1024 * 1024,
  maxExternalRefs: 256,
  defaultRetentionCount: 50,
  defaultListLimit: 30,
  maxListLimit: 100,
  defaultCoalesceWindowMs: 30_000,
});

const ACTORS = new Set(['agent', 'human', 'import', 'revert']);
const SCOPES = new Set(['workspace', 'session']);
const SHA256_RE = /^[a-f0-9]{64}$/i;
const REV_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;

const BINARY_MEDIA_EXTS = new Set([
  '.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v', '.ts', '.mts',
  '.wav', '.mp3', '.m4a', '.aac', '.ogg', '.opus', '.flac', '.pcm',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tiff', '.avif',
  '.glb', '.bin', '.hdr', '.exr', '.wasm', '.woff', '.woff2', '.ttf', '.otf',
  '.zip', '.tar', '.gz',
]);

const LIGHTWEIGHT_TEXT_EXTS = new Set([
  '.json', '.pi3d', '.html', '.htm', '.vtt', '.srt', '.ass', '.css', '.js', '.txt', '.md',
]);

const PROJECT_JSON_EXTS = new Set(['.json', '.pi3d']);
const INLINE_BINARY_DATA_URI_RE = /^data:(?:video|audio|application\/octet-stream)\/[^;]+;base64,/i;
const MAX_EXTERNAL_REF_HASH_BYTES = 512 * 1024 * 1024;
const MAX_LIGHTWEIGHT_FILE_BYTES = 4 * 1024 * 1024;

function fail(message, code = 'invalid_input', status = 400) {
  throw Object.assign(new Error(message), { code, status });
}

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function isValidSha256(value) {
  return typeof value === 'string' && SHA256_RE.test(value);
}

export function isSafeWorkspaceRelPath(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096 || trimmed.startsWith('/') || trimmed.includes('\\') || /[\x00-\x1f]/.test(trimmed)) {
    return false;
  }
  const parts = trimmed.split('/');
  return parts.every((part) => !!part && part !== '.' && part !== '..');
}

export function isRevisionActor(value) {
  return typeof value === 'string' && ACTORS.has(value);
}

export function isRevisionScope(value) {
  return typeof value === 'string' && SCOPES.has(value);
}

export function normalizeRevisionEntityId(raw, panelAliasPrefix = VIDEO_PANEL_ALIAS_PREFIX) {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  if (!cleaned || cleaned.length > REVISION_LIMITS.maxEntityIdLength || /[\x00-\x1f\x7f]/.test(cleaned)) {
    return null;
  }
  const prefix = typeof panelAliasPrefix === 'string' ? panelAliasPrefix.trim() : '';
  if (prefix && cleaned.startsWith(prefix) && cleaned.length > prefix.length) {
    cleaned = cleaned.slice(prefix.length).trim();
  }
  if (!cleaned) return null;
  if (cleaned.startsWith('file:')) {
    const rel = cleaned.slice('file:'.length).trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!isSafeWorkspaceRelPath(rel)) return null;
    const normalized = `file:${rel}`;
    return normalized.length <= REVISION_LIMITS.maxEntityIdLength ? normalized : null;
  }
  if (cleaned === '.' || cleaned === '..' || cleaned.includes('..') || cleaned.includes('\\')) {
    return null;
  }
  return cleaned;
}

export function isRevisionExternalRef(value) {
  if (!isRecord(value)) return false;
  return (
    isSafeWorkspaceRelPath(value.path) &&
    isValidSha256(value.sha256) &&
    typeof value.bytes === 'number' &&
    Number.isSafeInteger(value.bytes) &&
    value.bytes >= 0
  );
}

export function isHostedRevisionRestoreInput(value) {
  if (!isRecord(value)) return false;
  if (!normalizeRevisionEntityId(value.entityId, VIDEO_PANEL_ALIAS_PREFIX)) return false;
  if (value.scope !== undefined && !isRevisionScope(value.scope)) return false;
  if (typeof value.targetRevId !== 'string' || !REV_ID_RE.test(value.targetRevId)) return false;
  if (value.targetSeq !== undefined && (typeof value.targetSeq !== 'number' || !Number.isSafeInteger(value.targetSeq) || value.targetSeq < 1)) {
    return false;
  }
  if (value.reason !== undefined && (typeof value.reason !== 'string' || value.reason.length > REVISION_LIMITS.maxReasonLength)) {
    return false;
  }
  return true;
}

export function isRevisionsUnsupportedError(error) {
  if (!error || typeof error !== 'object') return false;
  const text = `${String(error.code ?? '')} ${String(error.reason ?? '')} ${String(error.message ?? '')}`;
  return /method_denied|capability_denied|unknown_method|unsupported|not_implemented|unexpected broker|payload_too_large/i.test(text);
}

export function isBinaryMediaPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const ext = extname(filePath.trim().split(/[?#]/)[0]).toLowerCase();
  return BINARY_MEDIA_EXTS.has(ext);
}

export function isAllowedLightweightTextPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const ext = extname(filePath.trim().split(/[?#]/)[0]).toLowerCase();
  return LIGHTWEIGHT_TEXT_EXTS.has(ext) && !BINARY_MEDIA_EXTS.has(ext);
}

export function isProjectJsonPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const ext = extname(filePath.trim().split(/[?#]/)[0]).toLowerCase();
  return PROJECT_JSON_EXTS.has(ext);
}

export function normalizeRelPath(raw) {
  return String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

export function videoFileEntityId(relPath) {
  const cleaned = normalizeRelPath(relPath);
  if (!isSafeWorkspaceRelPath(cleaned)) return null;
  return normalizeRevisionEntityId(`file:${cleaned}`, VIDEO_PANEL_ALIAS_PREFIX);
}

export function videoFolderEntityId(folder) {
  const cleaned = normalizeRelPath(folder);
  if (!cleaned || cleaned === '.' || !isSafeWorkspaceRelPath(cleaned)) return null;
  return normalizeRevisionEntityId(cleaned, VIDEO_PANEL_ALIAS_PREFIX);
}

export function videoProjectEntityId(projectPathOrFolder) {
  if (typeof projectPathOrFolder !== 'string' || !projectPathOrFolder.trim()) return null;
  const raw = projectPathOrFolder.trim();
  if (raw.startsWith('file:') || raw.startsWith(VIDEO_PANEL_ALIAS_PREFIX)) {
    return normalizeRevisionEntityId(raw, VIDEO_PANEL_ALIAS_PREFIX);
  }
  const cleaned = normalizeRelPath(raw);
  if (!isSafeWorkspaceRelPath(cleaned)) return null;
  if (isAllowedLightweightTextPath(cleaned)) {
    return videoFileEntityId(cleaned);
  }
  return videoFolderEntityId(cleaned);
}

/**
 * Best-effort revision recorder matching @chengzhiyi/pi-web-protocol `recordRevisionBestEffort`.
 * Never throws on older hosts or payload limits so primary save/edit flows remain unaffected.
 */
export async function recordRevisionBestEffort(broker, input) {
  if (!broker || typeof broker.call !== 'function') return null;
  const entityId = normalizeRevisionEntityId(input?.entityId, VIDEO_PANEL_ALIAS_PREFIX);
  if (!entityId) return null;
  const summary = String(input?.summary ?? '').trim().slice(0, REVISION_LIMITS.maxSummaryLength);
  if (!summary) return null;
  const normalized = {
    ...input,
    entityId,
    summary,
    ...(input.title !== undefined ? { title: String(input.title).trim().slice(0, REVISION_LIMITS.maxTitleLength) } : {}),
  };
  try {
    return await broker.call('revisions.record', normalized);
  } catch (error) {
    if (isRevisionsUnsupportedError(error)) return null;
    return null;
  }
}

/**
 * Records a pre-AI baseline (auto-deduplicated by host SHA-256) followed by the AI-authored revision
 * so 1-click "Undo AI edit" always has an exact pre-edit target.
 */
export async function recordAiEditRevisions(broker, params) {
  if (!broker || typeof broker.call !== 'function') return { baseline: null, applied: null };
  let baseline = null;
  if (params?.beforePayload) {
    baseline = await recordRevisionBestEffort(broker, {
      entityId: params.entityId,
      scope: params.scope ?? 'workspace',
      title: params.beforeTitle ?? params.title,
      actor: 'human',
      summary: 'State before AI edit',
      ...(params.beforePluginRev !== undefined ? { pluginRev: params.beforePluginRev } : {}),
      payload: params.beforePayload,
    });
  }
  const applied = await recordRevisionBestEffort(broker, {
    entityId: params.entityId,
    scope: params.scope ?? 'workspace',
    title: params.title,
    actor: 'agent',
    summary: params.summary,
    ...(params.sourceAction ? { sourceAction: params.sourceAction } : {}),
    ...(params.afterPluginRev !== undefined ? { pluginRev: params.afterPluginRev } : {}),
    payload: params.afterPayload,
  });
  return { baseline, applied };
}

/**
 * Deeply sanitizes project data so binary buffers and inline base64 audio/video payloads are NEVER
 * stored inside a revision snapshot, while collecting referenced media file paths for `externalRefs`.
 */
export function sanitizeProjectDataForRevision(value, collectMediaPaths = null, depth = 0) {
  if (depth > 32) return null;
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return Number.isNaN(value) ? null : value;
  }
  if (typeof value === 'string') {
    if (INLINE_BINARY_DATA_URI_RE.test(value)) {
      return '[omitted-binary-media]';
    }
    const cleanCandidate = value.trim().split(/[?#]/)[0];
    if (
      collectMediaPaths &&
      cleanCandidate.length > 0 &&
      cleanCandidate.length <= 1024 &&
      !/^[a-z]+:\/\//i.test(cleanCandidate) &&
      !cleanCandidate.startsWith('data:') &&
      isBinaryMediaPath(cleanCandidate)
    ) {
      collectMediaPaths.add(cleanCandidate);
    }
    return value;
  }
  if (Buffer.isBuffer(value) || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return undefined;
  }
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      const sanitized = sanitizeProjectDataForRevision(item, collectMediaPaths, depth + 1);
      if (sanitized !== undefined) out.push(sanitized);
    }
    return out;
  }
  if (isRecord(value)) {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      const sanitized = sanitizeProjectDataForRevision(val, collectMediaPaths, depth + 1);
      if (sanitized !== undefined) out[key] = sanitized;
    }
    return out;
  }
  return undefined;
}

function sha256FileStream(filePath) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

async function resolveConfinedWorkspaceFile(cwd, relOrAbs, { baseDir } = {}) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  if (typeof relOrAbs !== 'string' || !relOrAbs.trim()) return null;
  if (/[\x00-\x1f]/.test(relOrAbs)) return null;
  const cwdAbs = resolve(cwd);
  let cwdReal;
  try {
    cwdReal = await realpath(cwdAbs);
  } catch {
    return null;
  }
  const candidates = [];
  if (isAbsolute(relOrAbs)) {
    candidates.push(resolve(relOrAbs));
  } else {
    if (baseDir) candidates.push(resolve(baseDir, relOrAbs.trim()));
    candidates.push(resolve(cwdAbs, relOrAbs.trim()));
  }
  for (const candidate of candidates) {
    const rel = relative(cwdAbs, candidate);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
    const relPosix = rel.split(sep).join('/');
    if (!isSafeWorkspaceRelPath(relPosix)) continue;
    try {
      const st = await lstat(candidate);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const fileReal = await realpath(candidate);
      const realRel = relative(cwdReal, fileReal);
      if (realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) continue;
      return { absolute: candidate, relative: relPosix, size: st.size };
    } catch {
      // Try next candidate
    }
  }
  return null;
}

/**
 * Resolves referenced workspace media files into lightweight protocol `externalRefs` (`{ path, sha256, bytes }`)
 * without ever reading binary media into snapshot JSON.
 */
export async function collectMediaExternalRefs(cwd, candidatePaths, { baseDir, maxRefs = REVISION_LIMITS.maxExternalRefs } = {}) {
  if (!cwd || !candidatePaths) return [];
  const cap = Math.max(0, Math.min(REVISION_LIMITS.maxExternalRefs, Number(maxRefs) || REVISION_LIMITS.maxExternalRefs));
  const byPath = new Map();
  const list = Array.isArray(candidatePaths) ? candidatePaths : [...candidatePaths];

  for (const raw of list) {
    if (byPath.size >= cap) break;
    if (typeof raw !== 'string' || !raw.trim()) continue;
    if (!isBinaryMediaPath(raw)) continue;
    const resolved = await resolveConfinedWorkspaceFile(cwd, raw, { baseDir });
    if (!resolved || byPath.has(resolved.relative)) continue;
    if (resolved.size > MAX_EXTERNAL_REF_HASH_BYTES) continue;
    try {
      const sha256 = await sha256FileStream(resolved.absolute);
      const ref = { path: resolved.relative, sha256, bytes: resolved.size };
      if (isRevisionExternalRef(ref)) {
        byPath.set(resolved.relative, ref);
      }
    } catch {
      // Best-effort: skip unreadable files
    }
  }

  return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Builds a lightweight `video/project/v1` RevisionPayload.
 * Binary media files (.mp4/.wav/etc.) are strictly excluded from `data` and referenced only via `externalRefs`.
 */
export async function buildVideoProjectRevisionPayload({
  project,
  projectPath,
  folder,
  title,
  files,
  extraMediaPaths = [],
  existingExternalRefs,
  cwd,
  baseDir,
} = {}) {
  const mediaPaths = new Set();
  for (const p of extraMediaPaths ?? []) {
    if (typeof p === 'string' && p.trim()) mediaPaths.add(p.trim());
  }

  const normalizedFolder = folder ? normalizeRelPath(folder) : undefined;
  const normalizedProjectPath = projectPath ? normalizeRelPath(projectPath) : undefined;
  const effectiveBaseDir = baseDir
    ?? (cwd && normalizedProjectPath ? dirname(resolve(cwd, normalizedProjectPath))
      : cwd && normalizedFolder && normalizedFolder !== '.' ? resolve(cwd, normalizedFolder)
        : cwd ? resolve(cwd) : undefined);

  let cleanFiles;
  if (isRecord(files)) {
    cleanFiles = {};
    for (const [rawPath, content] of Object.entries(files)) {
      const rel = normalizeRelPath(rawPath);
      if (!isSafeWorkspaceRelPath(rel)) continue;
      if (isBinaryMediaPath(rel)) {
        mediaPaths.add(rel);
        continue;
      }
      if (!isAllowedLightweightTextPath(rel)) continue;
      if (content === null) {
        cleanFiles[rel] = null;
      } else if (typeof content === 'string') {
        if (Buffer.byteLength(content, 'utf8') > MAX_LIGHTWEIGHT_FILE_BYTES) continue;
        cleanFiles[rel] = content;
      }
    }
  }

  let data;
  if (project !== undefined && project !== null) {
    const sanitizedProject = sanitizeProjectDataForRevision(project, mediaPaths);
    data = {
      kind: 'project-json',
      ...(normalizedProjectPath ? { path: normalizedProjectPath } : {}),
      ...(normalizedFolder && normalizedFolder !== '.' ? { folder: normalizedFolder } : {}),
      ...(title ? { title: String(title).trim().slice(0, REVISION_LIMITS.maxTitleLength) } : {}),
      project: sanitizedProject,
      ...(cleanFiles && Object.keys(cleanFiles).length > 0 ? { files: cleanFiles } : {}),
    };
  } else if (cleanFiles) {
    data = {
      kind: 'project-files',
      ...(normalizedFolder && normalizedFolder !== '.' ? { folder: normalizedFolder } : {}),
      ...(title ? { title: String(title).trim().slice(0, REVISION_LIMITS.maxTitleLength) } : {}),
      files: cleanFiles,
    };
  } else {
    fail('Revision payload requires a lightweight project object or text files map', 'invalid_snapshot', 400);
  }

  let externalRefs = [];
  if (cwd && mediaPaths.size > 0) {
    externalRefs = await collectMediaExternalRefs(cwd, mediaPaths, { baseDir: effectiveBaseDir });
  }
  if (externalRefs.length === 0 && Array.isArray(existingExternalRefs)) {
    externalRefs = existingExternalRefs.filter(isRevisionExternalRef).slice(0, REVISION_LIMITS.maxExternalRefs);
  }

  return {
    format: VIDEO_REVISION_FORMAT,
    encoding: 'json',
    data,
    ...(externalRefs.length > 0 ? { externalRefs } : {}),
  };
}

export async function recordVideoProjectRevision(broker, opts) {
  const primaryId = normalizeRevisionEntityId(opts.entityId, VIDEO_PANEL_ALIAS_PREFIX);
  if (!primaryId) return null;
  const targets = [primaryId];
  for (const rawAlias of opts.aliasEntityIds ?? []) {
    const alias = normalizeRevisionEntityId(rawAlias, VIDEO_PANEL_ALIAS_PREFIX);
    if (alias && !targets.includes(alias)) targets.push(alias);
  }
  let primary = null;
  for (const entityId of targets) {
    const res = await recordRevisionBestEffort(broker, {
      entityId,
      scope: opts.scope ?? 'workspace',
      ...(opts.title ? { title: opts.title } : {}),
      actor: opts.actor,
      summary: opts.summary,
      ...(opts.sourceAction ? { sourceAction: opts.sourceAction } : {}),
      ...(opts.pluginRev !== undefined ? { pluginRev: opts.pluginRev } : {}),
      ...(opts.coalesceKey ? { coalesceKey: `${opts.coalesceKey}:${entityId}` } : {}),
      ...(opts.revertedFromRevId ? { revertedFromRevId: opts.revertedFromRevId } : {}),
      payload: opts.payload,
    });
    if (entityId === primaryId) primary = res;
  }
  return primary;
}

export async function recordVideoProjectAiEdit(broker, opts) {
  const primaryId = normalizeRevisionEntityId(opts.entityId, VIDEO_PANEL_ALIAS_PREFIX);
  if (!primaryId) return { baseline: null, applied: null };
  const targets = [primaryId];
  for (const rawAlias of opts.aliasEntityIds ?? []) {
    const alias = normalizeRevisionEntityId(rawAlias, VIDEO_PANEL_ALIAS_PREFIX);
    if (alias && !targets.includes(alias)) targets.push(alias);
  }
  let primaryResult = { baseline: null, applied: null };
  for (const entityId of targets) {
    const res = await recordAiEditRevisions(broker, {
      entityId,
      scope: opts.scope ?? 'workspace',
      title: opts.title,
      beforeTitle: opts.beforeTitle ?? opts.title,
      sourceAction: opts.sourceAction,
      summary: opts.summary,
      beforePayload: opts.beforePayload ?? null,
      beforePluginRev: opts.beforePluginRev,
      afterPayload: opts.afterPayload,
      afterPluginRev: opts.afterPluginRev,
    });
    if (entityId === primaryId) primaryResult = res;
  }
  return primaryResult;
}

async function assertSafeWriteTarget(cwd, relPath, { requireJson = false } = {}) {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    fail('Workspace cwd is unavailable', 'invalid_scope', 400);
  }
  const normalized = normalizeRelPath(relPath);
  if (!isSafeWorkspaceRelPath(normalized)) {
    fail(`Unsafe workspace target path: ${String(relPath)}`, 'invalid_snapshot', 409);
  }
  if (isBinaryMediaPath(normalized)) {
    fail(`Refusing to overwrite binary media file during revision restore: ${normalized}`, 'invalid_snapshot', 409);
  }
  if (requireJson && !isProjectJsonPath(normalized)) {
    fail(`Project snapshot target must be a .json or .pi3d file: ${normalized}`, 'invalid_snapshot', 409);
  }
  if (!requireJson && !isAllowedLightweightTextPath(normalized)) {
    fail(`Unsupported file type for revision restore: ${normalized}`, 'invalid_snapshot', 409);
  }

  const cwdAbs = resolve(cwd);
  let cwdReal;
  try {
    cwdReal = await realpath(cwdAbs);
  } catch (error) {
    fail(`Workspace cwd is inaccessible: ${error?.message ?? error}`, 'invalid_scope', 400);
  }

  const absTarget = resolve(cwdAbs, normalized);
  const relCheck = relative(cwdAbs, absTarget);
  if (relCheck === '..' || relCheck.startsWith(`..${sep}`) || isAbsolute(relCheck)) {
    fail('Restore target must stay inside workspace', 'invalid_snapshot', 409);
  }

  // Ensure no existing path component or target is a symlink escaping cwd
  const segments = normalized.split('/');
  let cursor = cwdAbs;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    try {
      const st = await lstat(cursor);
      if (st.isSymbolicLink()) {
        fail('Restore target must not be or traverse a symlink', 'invalid_snapshot', 409);
      }
    } catch (error) {
      if (error?.code === 'ENOENT') break;
      throw error;
    }
  }

  // Verify closest existing ancestor resolves inside cwdReal
  let ancestor = dirname(absTarget);
  while (ancestor !== cwdAbs && ancestor.startsWith(cwdAbs)) {
    try {
      const ancReal = await realpath(ancestor);
      const ancRel = relative(cwdReal, ancReal);
      if (ancRel === '..' || ancRel.startsWith(`..${sep}`) || isAbsolute(ancRel)) {
        fail('Restore target escapes workspace', 'invalid_snapshot', 409);
      }
      break;
    } catch {
      ancestor = dirname(ancestor);
    }
  }

  return { absolute: absTarget, relative: normalized };
}

export async function writeFileAtomic(targetPath, content) {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = join(dirname(targetPath), `.tmp-rev-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    await writeFile(tmpPath, content, 'utf8');
    await rename(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function readOptionalTextFile(filePath) {
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_LIGHTWEIGHT_FILE_BYTES) return null;
    return await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

export async function readOptionalJsonFile(filePath) {
  const raw = await readOptionalTextFile(filePath);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function inferTitle(data, fallbackPath, snapshotTitle) {
  if (typeof data?.title === 'string' && data.title.trim()) return data.title.trim().slice(0, REVISION_LIMITS.maxTitleLength);
  if (typeof data?.project?.title === 'string' && data.project.title.trim()) return data.project.title.trim().slice(0, REVISION_LIMITS.maxTitleLength);
  if (typeof snapshotTitle === 'string' && snapshotTitle.trim()) return snapshotTitle.trim().slice(0, REVISION_LIMITS.maxTitleLength);
  if (typeof data?.folder === 'string' && data.folder.trim()) return basename(data.folder.trim()).slice(0, REVISION_LIMITS.maxTitleLength);
  if (typeof fallbackPath === 'string' && fallbackPath.trim()) return basename(fallbackPath.trim()).slice(0, REVISION_LIMITS.maxTitleLength);
  return undefined;
}

function inferPluginRev(data, snapshotPluginRev) {
  const version = data?.project?.version ?? data?.version;
  if (typeof version === 'number' && Number.isSafeInteger(version) && version >= 0) return version;
  if (typeof snapshotPluginRev === 'number' && Number.isSafeInteger(snapshotPluginRev) && snapshotPluginRev >= 0) return snapshotPluginRev;
  return undefined;
}

/**
 * Standard `HOSTED_REVISION_RESTORE_ACTION` ("revision_restore") handler for `@chengzhiyi/pi-video`.
 * Fetches the target snapshot via `revisions.get`, writes the restored lightweight project JSON / text
 * files cleanly to the workspace (preserving all binary media files untouched), appends a new forward
 * `"revert"` revision via `revisions.record`, and returns `HostedRevisionRestoreResult`.
 */
export async function restoreVideoProjectRevision(broker, cwd, rawInput) {
  if (!isHostedRevisionRestoreInput(rawInput)) {
    fail('Invalid revision restore request', 'invalid_input', 400);
  }
  const entityId = normalizeRevisionEntityId(rawInput.entityId, VIDEO_PANEL_ALIAS_PREFIX);
  if (!entityId) fail('Invalid video project entityId', 'invalid_input', 400);

  const scope = rawInput.scope ?? 'workspace';
  const snapshot = await broker.call('revisions.get', {
    entityId,
    scope,
    revId: rawInput.targetRevId,
  });
  if (!snapshot) {
    fail(`Revision ${rawInput.targetRevId} not found`, 'rev_not_found', 404);
  }
  if (snapshot.payload?.format !== VIDEO_REVISION_FORMAT || snapshot.payload?.encoding !== 'json') {
    fail(`Incompatible snapshot format: ${String(snapshot.payload?.format)}`, 'incompatible_snapshot', 409);
  }
  const data = snapshot.payload?.data;
  if (!isRecord(data)) {
    fail('Corrupt video project snapshot payload', 'invalid_snapshot', 409);
  }

  let restoredProject = null;
  let restoredProjectPath = null;
  let restoredFiles = null;
  const folder = typeof data.folder === 'string' && data.folder.trim() ? normalizeRelPath(data.folder) : undefined;

  if (data.kind === 'project-json' || isRecord(data.project)) {
    if (!isRecord(data.project)) {
      fail('Corrupt project-json snapshot payload: missing project object', 'invalid_snapshot', 409);
    }
    const rawTarget = data.path ?? data.projectPath ?? (entityId.startsWith('file:') ? entityId.slice('file:'.length) : null);
    if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
      fail('Snapshot does not specify a workspace project JSON path', 'invalid_snapshot', 409);
    }
    const target = await assertSafeWriteTarget(cwd, rawTarget, { requireJson: true });
    const sanitizedProject = sanitizeProjectDataForRevision(data.project);
    await writeFileAtomic(target.absolute, `${JSON.stringify(sanitizedProject, null, 2)}\n`);
    restoredProject = sanitizedProject;
    restoredProjectPath = target.relative;

    if (isRecord(data.files)) {
      restoredFiles = {};
      for (const [relPath, content] of Object.entries(data.files)) {
        const fileTarget = await assertSafeWriteTarget(cwd, relPath, { requireJson: false });
        if (content === null) {
          await rm(fileTarget.absolute, { force: true });
          restoredFiles[fileTarget.relative] = null;
        } else if (typeof content === 'string') {
          await writeFileAtomic(fileTarget.absolute, content);
          restoredFiles[fileTarget.relative] = content;
        }
      }
    }
  } else if (data.kind === 'project-files' && isRecord(data.files)) {
    const entries = Object.entries(data.files);
    if (entries.length === 0) {
      fail('Empty project-files snapshot payload', 'invalid_snapshot', 409);
    }
    restoredFiles = {};
    for (const [relPath, content] of entries) {
      const fileTarget = await assertSafeWriteTarget(cwd, relPath, { requireJson: false });
      if (content === null) {
        await rm(fileTarget.absolute, { force: true });
        restoredFiles[fileTarget.relative] = null;
      } else if (typeof content === 'string') {
        await writeFileAtomic(fileTarget.absolute, content);
        restoredFiles[fileTarget.relative] = content;
      } else {
        fail(`Invalid file content in snapshot for ${relPath}`, 'invalid_snapshot', 409);
      }
    }
  } else if (entityId.startsWith('file:') && isProjectJsonPath(entityId.slice('file:'.length))) {
    // Direct raw project JSON object in `data`
    const rawTarget = entityId.slice('file:'.length);
    const target = await assertSafeWriteTarget(cwd, rawTarget, { requireJson: true });
    const sanitizedProject = sanitizeProjectDataForRevision(data);
    await writeFileAtomic(target.absolute, `${JSON.stringify(sanitizedProject, null, 2)}\n`);
    restoredProject = sanitizedProject;
    restoredProjectPath = target.relative;
  } else {
    fail('Unsupported or corrupt video project snapshot structure', 'invalid_snapshot', 409);
  }

  const title = inferTitle(data, restoredProjectPath ?? entityId, snapshot.title);
  const pluginRev = inferPluginRev(data, snapshot.pluginRev);

  const revertPayload = await buildVideoProjectRevisionPayload({
    ...(restoredProject ? { project: restoredProject, projectPath: restoredProjectPath } : {}),
    ...(restoredFiles ? { files: restoredFiles } : {}),
    ...(folder ? { folder } : {}),
    ...(title ? { title } : {}),
    existingExternalRefs: snapshot.payload?.externalRefs,
    cwd,
  });

  const summary = `Reverted to v${snapshot.seq}`;
  const recorded = await broker.call('revisions.record', {
    entityId,
    scope: snapshot.scope ?? scope,
    ...(title ? { title } : {}),
    actor: 'revert',
    summary,
    sourceAction: HOSTED_REVISION_RESTORE_ACTION,
    ...(pluginRev !== undefined ? { pluginRev } : {}),
    revertedFromRevId: snapshot.revId,
    payload: revertPayload,
  });

  // Keep secondary entity alias in sync best-effort (e.g. file:<projectPath> <-> <folder>)
  const aliasCandidates = [];
  if (restoredProjectPath) {
    const fileId = videoFileEntityId(restoredProjectPath);
    if (fileId && fileId !== entityId) aliasCandidates.push(fileId);
  }
  if (folder) {
    const folderId = videoFolderEntityId(folder);
    if (folderId && folderId !== entityId) aliasCandidates.push(folderId);
  }
  for (const aliasId of aliasCandidates) {
    await recordRevisionBestEffort(broker, {
      entityId: aliasId,
      scope: snapshot.scope ?? scope,
      ...(title ? { title } : {}),
      actor: 'revert',
      summary,
      sourceAction: HOSTED_REVISION_RESTORE_ACTION,
      ...(pluginRev !== undefined ? { pluginRev } : {}),
      revertedFromRevId: snapshot.revId,
      payload: revertPayload,
    });
  }

  return {
    entityId,
    ...(aliasCandidates.length > 0 ? { aliasEntityIds: aliasCandidates } : {}),
    restoredToRevId: snapshot.revId,
    restoredToSeq: snapshot.seq,
    newRevId: recorded.meta.revId,
    newSeq: recorded.meta.seq,
    ...(pluginRev !== undefined ? { pluginRev } : {}),
    ...(title ? { title } : {}),
    diskSync: 'synced',
  };
}
