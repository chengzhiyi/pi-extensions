// Zero-dependency `pi-frame-sequence/v1` manifest & frame index verifier for @chengzhiyi/pi-video.
// Strictly validates workspace confinement using lstat + realpath (rejecting symlinks, escapes,
// remote URLs, scripts, missing/duplicate frames, dimension mismatches, and corrupted PNGs).

import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const FRAME_SEQUENCE_SCHEMA = 'pi-frame-sequence/v1';
export const FRAME_SEQUENCE_INDEX_SCHEMA = 'pi-frame-sequence-index/v1';

const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const VALID_SHOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ALLOWED_FORMATS = new Set(['png-rgb8', 'png-rgba8']);
const ALLOWED_COLOR_SPACES = new Set(['srgb', 'bt709']);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const MAX_MANIFEST_JSON_BYTES = 4 * 1024 * 1024;

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function fail(message, code = 'invalid_frame_manifest', status = 400) {
  return Object.assign(new Error(message), { code, status });
}

export function validateSafeRelativeArtifactPath(value, label, extPattern) {
  if (typeof value !== 'string') {
    throw fail(`Invalid ${label}: must be a relative path string`);
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('-') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    /[\x00-\x1f:]/.test(trimmed)
  ) {
    throw fail(`Invalid ${label}: unsafe characters, URL scheme, or absolute path`, 'invalid_path', 403);
  }
  const segments = trimmed.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) {
    throw fail(`Invalid ${label}: path traversal or empty segment is forbidden`, 'invalid_path', 403);
  }
  if (extPattern && !extPattern.test(trimmed)) {
    throw fail(`Invalid ${label}: unsupported file extension`, 'invalid_path', 403);
  }
  return trimmed;
}

/**
 * Resolve a relative path under `baseDirAbs` while verifying:
 * 1. Every traversed path component is NOT a symlink (via lstat).
 * 2. The resolved realpath stays strictly inside both `baseDirAbs` and `workspaceRootReal`.
 * 3. The target is a regular file with nlink === 1 (no hardlink escape).
 */
export async function resolveNoSymlinkFile(workspaceRootAbs, baseDirAbs, relPath, label, extPattern) {
  const safeRel = validateSafeRelativeArtifactPath(relPath, label, extPattern);
  const rootReal = await realpath(workspaceRootAbs);
  const baseReal = await realpath(baseDirAbs);

  const relBase = relative(rootReal, baseReal);
  if (relBase === '..' || relBase.startsWith(`..${sep}`) || isAbsolute(relBase)) {
    throw fail(`${label} base directory escapes workspace root`, 'path_escape', 403);
  }

  const segments = safeRel.split('/');
  let cursor = baseReal;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]);
    let info;
    try {
      info = await lstat(cursor);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        throw fail(`${label} not found: ${safeRel}`, 'not_found', 404);
      }
      throw err;
    }
    if (info.isSymbolicLink()) {
      throw fail(`${label} rejected: symbolic link detected at "${segments.slice(0, i + 1).join('/')}"`, 'symlink_denied', 403);
    }
    if (i < segments.length - 1) {
      if (!info.isDirectory()) {
        throw fail(`${label} rejected: non-directory parent component`, 'invalid_path', 403);
      }
    } else if (!info.isFile() || info.nlink !== 1) {
      throw fail(`${label} rejected: target must be a regular unlinked file`, 'invalid_path', 403);
    }
  }

  const targetReal = await realpath(cursor);
  const relToRoot = relative(rootReal, targetReal);
  if (!relToRoot || relToRoot === '..' || relToRoot.startsWith(`..${sep}`) || isAbsolute(relToRoot)) {
    throw fail(`${label} escapes workspace root`, 'path_escape', 403);
  }
  const relToBase = relative(baseReal, targetReal);
  if (!relToBase || relToBase === '..' || relToBase.startsWith(`..${sep}`) || isAbsolute(relToBase)) {
    throw fail(`${label} escapes manifest directory`, 'path_escape', 403);
  }

  return {
    absolute: targetReal,
    relativeToWorkspace: relToRoot.split(sep).join('/'),
    relativeToBase: relToBase.split(sep).join('/'),
  };
}

export function validateFrameSequenceManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Manifest must be a JSON object' };
  }
  if (raw.schema !== FRAME_SEQUENCE_SCHEMA) {
    return { ok: false, error: `Unsupported manifest schema: expected "${FRAME_SEQUENCE_SCHEMA}"` };
  }
  if (typeof raw.shotId !== 'string' || !VALID_SHOT_ID_RE.test(raw.shotId)) {
    return { ok: false, error: 'Invalid shotId' };
  }
  if (raw.state !== 'complete') {
    return { ok: false, error: `Manifest state must be "complete" (got "${String(raw.state)}")` };
  }
  if (!Number.isSafeInteger(raw.fps) || raw.fps < 1 || raw.fps > 120) {
    return { ok: false, error: `Invalid fps: ${String(raw.fps)}` };
  }
  if (!Number.isSafeInteger(raw.firstFrame) || raw.firstFrame < 0) {
    return { ok: false, error: `Invalid firstFrame: ${String(raw.firstFrame)}` };
  }
  if (!Number.isSafeInteger(raw.endExclusive) || raw.endExclusive <= raw.firstFrame) {
    return { ok: false, error: `Invalid endExclusive: ${String(raw.endExclusive)}` };
  }
  if (!Number.isSafeInteger(raw.width) || raw.width < 16 || raw.width > 7680) {
    return { ok: false, error: `Invalid width: ${String(raw.width)}` };
  }
  if (!Number.isSafeInteger(raw.height) || raw.height < 16 || raw.height > 4320) {
    return { ok: false, error: `Invalid height: ${String(raw.height)}` };
  }
  if (typeof raw.format !== 'string' || !ALLOWED_FORMATS.has(raw.format)) {
    return { ok: false, error: `Unsupported format: ${String(raw.format)}` };
  }
  if (typeof raw.colorSpace !== 'string' || !ALLOWED_COLOR_SPACES.has(raw.colorSpace)) {
    return { ok: false, error: `Unsupported colorSpace: ${String(raw.colorSpace)}` };
  }
  if (typeof raw.viewTransform !== 'string' || !raw.viewTransform.trim() || raw.viewTransform.length > 64) {
    return { ok: false, error: 'Invalid viewTransform' };
  }
  if (typeof raw.renderKey !== 'string' || !HEX_SHA256_RE.test(raw.renderKey)) {
    return { ok: false, error: 'Invalid renderKey: expected 64-char lowercase hex sha256' };
  }
  let framesIndex;
  try {
    framesIndex = validateSafeRelativeArtifactPath(raw.framesIndex, 'framesIndex', /\.json$/i);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  if (typeof raw.indexSha256 !== 'string' || !HEX_SHA256_RE.test(raw.indexSha256)) {
    return { ok: false, error: 'Invalid indexSha256: expected 64-char lowercase hex sha256' };
  }

  let indexPages;
  if (raw.indexPages !== undefined) {
    if (!Array.isArray(raw.indexPages) || raw.indexPages.length === 0) {
      return { ok: false, error: 'indexPages must be a non-empty array when provided' };
    }
    indexPages = [];
    let expectedNext = raw.firstFrame;
    for (let i = 0; i < raw.indexPages.length; i++) {
      const p = raw.indexPages[i];
      if (!p || typeof p !== 'object' || Array.isArray(p)) {
        return { ok: false, error: `indexPages[${i}] must be an object` };
      }
      if (!Number.isSafeInteger(p.firstFrame) || !Number.isSafeInteger(p.endExclusive) || p.endExclusive <= p.firstFrame) {
        return { ok: false, error: `indexPages[${i}] has invalid frame range` };
      }
      if (p.firstFrame !== expectedNext) {
        return { ok: false, error: `indexPages[${i}] expected firstFrame=${expectedNext}, got ${p.firstFrame}` };
      }
      let pagePath;
      try {
        pagePath = validateSafeRelativeArtifactPath(p.path, `indexPages[${i}].path`, /\.json$/i);
      } catch (err) {
        return { ok: false, error: err.message };
      }
      if (typeof p.sha256 !== 'string' || !HEX_SHA256_RE.test(p.sha256)) {
        return { ok: false, error: `indexPages[${i}].sha256 is invalid` };
      }
      expectedNext = p.endExclusive;
      indexPages.push({ firstFrame: p.firstFrame, endExclusive: p.endExclusive, path: pagePath, sha256: p.sha256 });
    }
    if (expectedNext !== raw.endExclusive) {
      return { ok: false, error: `indexPages ends at ${expectedNext}, expected ${raw.endExclusive}` };
    }
  }

  return {
    ok: true,
    manifest: {
      schema: FRAME_SEQUENCE_SCHEMA,
      shotId: raw.shotId,
      state: 'complete',
      fps: raw.fps,
      firstFrame: raw.firstFrame,
      endExclusive: raw.endExclusive,
      width: raw.width,
      height: raw.height,
      format: raw.format,
      colorSpace: raw.colorSpace,
      viewTransform: raw.viewTransform.trim(),
      renderKey: raw.renderKey,
      framesIndex,
      indexSha256: raw.indexSha256,
      ...(indexPages ? { indexPages } : {}),
    },
  };
}

export function validateFrameSequenceIndex(raw, expectedRange) {
  const entriesRaw = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray(raw.frames)
      ? raw.frames
      : null;
  if (!entriesRaw) {
    return { ok: false, error: 'Frame index must be an array or an object with a frames array' };
  }
  const expectedCount = expectedRange.endExclusive - expectedRange.firstFrame;
  const seen = new Set();
  const frames = [];

  for (let i = 0; i < entriesRaw.length; i++) {
    const item = entriesRaw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `Frame index entry ${i} must be an object` };
    }
    const frame = item.frame;
    if (!Number.isSafeInteger(frame)) {
      return { ok: false, error: `Frame index entry ${i} has non-integer frame number` };
    }
    if (frame < expectedRange.firstFrame || frame >= expectedRange.endExclusive) {
      return {
        ok: false,
        error: `Frame ${frame} outside expected range [${expectedRange.firstFrame}, ${expectedRange.endExclusive})`,
      };
    }
    if (seen.has(frame)) {
      return { ok: false, error: `Duplicate frame number ${frame} in frame index` };
    }
    seen.add(frame);

    let framePath;
    try {
      framePath = validateSafeRelativeArtifactPath(item.path, `frame ${frame} path`, /\.png$/i);
    } catch (err) {
      return { ok: false, error: err.message };
    }
    if (!Number.isSafeInteger(item.bytes) || item.bytes < 64) {
      return { ok: false, error: `Frame ${frame} has invalid byte size (${String(item.bytes)})` };
    }
    if (typeof item.sha256 !== 'string' || !HEX_SHA256_RE.test(item.sha256)) {
      return { ok: false, error: `Frame ${frame} has invalid sha256` };
    }
    frames.push({ frame, path: framePath, bytes: item.bytes, sha256: item.sha256 });
  }

  frames.sort((a, b) => a.frame - b.frame);
  if (frames.length !== expectedCount) {
    for (let f = expectedRange.firstFrame; f < expectedRange.endExclusive; f++) {
      if (!seen.has(f)) {
        return {
          ok: false,
          error: `Missing frame ${f} in range [${expectedRange.firstFrame}, ${expectedRange.endExclusive})`,
        };
      }
    }
    return { ok: false, error: `Frame count mismatch: expected ${expectedCount}, got ${frames.length}` };
  }

  return { ok: true, frames };
}

export function verifyPngBufferDimensions(buf, expectedWidth, expectedHeight) {
  if (!Buffer.isBuffer(buf) || buf.length < 64) {
    return { ok: false, error: 'PNG file too small or empty' };
  }
  if (!buf.subarray(0, 8).equals(PNG_MAGIC) || buf.subarray(12, 16).toString('ascii') !== 'IHDR') {
    return { ok: false, error: 'Invalid PNG magic or IHDR header' };
  }
  if (!buf.subarray(buf.length - PNG_IEND.length).equals(PNG_IEND)) {
    return { ok: false, error: 'Truncated or corrupted PNG (missing IEND trailer)' };
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width !== expectedWidth || height !== expectedHeight) {
    return { ok: false, error: `PNG dimensions ${width}x${height} != manifest ${expectedWidth}x${expectedHeight}` };
  }
  return { ok: true, width, height };
}

/**
 * Load and fully verify a `pi-frame-sequence/v1` manifest, its index (or paginated pages),
 * and every referenced PNG frame strictly inside `cwdAbs` without following symlinks.
 */
export async function loadVerifiedFrameSequenceManifest({
  cwdAbs,
  baseDirAbs,
  manifestPath,
  expectedManifestSha256 = null,
  requireOpaque = true,
}) {
  const cwdReal = await realpath(cwdAbs);
  const effectiveBase = baseDirAbs ? resolve(baseDirAbs) : cwdReal;

  // Try baseDirAbs first, then workspace root fallback (strictly no symlinks in either)
  let resolvedManifest;
  try {
    resolvedManifest = await resolveNoSymlinkFile(cwdReal, effectiveBase, manifestPath, 'framesManifestPath', /\.json$/i);
  } catch (err) {
    if (err?.code === 'not_found' && effectiveBase !== cwdReal) {
      resolvedManifest = await resolveNoSymlinkFile(cwdReal, cwdReal, manifestPath, 'framesManifestPath', /\.json$/i);
    } else {
      throw err;
    }
  }

  const manifestBuf = await readFile(resolvedManifest.absolute);
  if (manifestBuf.length > MAX_MANIFEST_JSON_BYTES) {
    throw fail(`Manifest "${manifestPath}" exceeds 4 MiB limit`, 'file_too_large', 413);
  }
  const actualManifestSha = sha256Hex(manifestBuf);
  if (expectedManifestSha256 && actualManifestSha !== String(expectedManifestSha256).toLowerCase()) {
    throw fail(
      `Manifest sha256 mismatch for "${manifestPath}": expected ${expectedManifestSha256}, got ${actualManifestSha}`,
      'manifest_digest_mismatch',
      400,
    );
  }

  let parsedManifest;
  try {
    parsedManifest = JSON.parse(manifestBuf.toString('utf8'));
  } catch (err) {
    throw fail(`Invalid JSON in manifest "${manifestPath}": ${err.message}`);
  }

  const validatedManifest = validateFrameSequenceManifest(parsedManifest);
  if (!validatedManifest.ok) {
    throw fail(`Invalid frame manifest "${manifestPath}": ${validatedManifest.error}`);
  }
  const manifest = validatedManifest.manifest;

  if (requireOpaque && manifest.format !== 'png-rgb8') {
    throw fail(
      `Shot "${manifest.shotId}" uses unsupported format "${manifest.format}": P0 requires opaque "png-rgb8"`,
      'unsupported_frame_format',
      400,
    );
  }

  const manifestDir = dirname(resolvedManifest.absolute);

  // Read & verify framesIndex digest
  const resolvedIndex = await resolveNoSymlinkFile(cwdReal, manifestDir, manifest.framesIndex, 'framesIndex', /\.json$/i);
  const indexBuf = await readFile(resolvedIndex.absolute);
  if (indexBuf.length > MAX_MANIFEST_JSON_BYTES) {
    throw fail(`framesIndex "${manifest.framesIndex}" exceeds 4 MiB limit`, 'file_too_large', 413);
  }
  const actualIndexSha = sha256Hex(indexBuf);
  if (actualIndexSha !== manifest.indexSha256) {
    throw fail(
      `framesIndex sha256 mismatch for "${manifest.shotId}": expected ${manifest.indexSha256}, got ${actualIndexSha}`,
      'index_digest_mismatch',
      400,
    );
  }

  let rawFramesEntries = [];
  if (Array.isArray(manifest.indexPages) && manifest.indexPages.length > 0) {
    for (let i = 0; i < manifest.indexPages.length; i++) {
      const pageRef = manifest.indexPages[i];
      const resolvedPage = await resolveNoSymlinkFile(cwdReal, manifestDir, pageRef.path, `indexPages[${i}]`, /\.json$/i);
      const pageBuf = await readFile(resolvedPage.absolute);
      if (pageBuf.length > MAX_MANIFEST_JSON_BYTES) {
        throw fail(`indexPages[${i}] "${pageRef.path}" exceeds 4 MiB limit`, 'file_too_large', 413);
      }
      const pageSha = sha256Hex(pageBuf);
      if (pageSha !== pageRef.sha256) {
        throw fail(
          `indexPages[${i}] sha256 mismatch (${pageRef.firstFrame}..${pageRef.endExclusive}): expected ${pageRef.sha256}, got ${pageSha}`,
          'index_page_digest_mismatch',
          400,
        );
      }
      let pageDoc;
      try {
        pageDoc = JSON.parse(pageBuf.toString('utf8'));
      } catch (err) {
        throw fail(`Invalid JSON in indexPages[${i}]: ${err.message}`);
      }
      const pageVal = validateFrameSequenceIndex(pageDoc, {
        firstFrame: pageRef.firstFrame,
        endExclusive: pageRef.endExclusive,
      });
      if (!pageVal.ok) {
        throw fail(`Invalid indexPages[${i}]: ${pageVal.error}`);
      }
      rawFramesEntries.push(...pageVal.frames);
    }
  } else {
    let indexDoc;
    try {
      indexDoc = JSON.parse(indexBuf.toString('utf8'));
    } catch (err) {
      throw fail(`Invalid JSON in framesIndex "${manifest.framesIndex}": ${err.message}`);
    }
    const indexVal = validateFrameSequenceIndex(indexDoc, {
      firstFrame: manifest.firstFrame,
      endExclusive: manifest.endExclusive,
    });
    if (!indexVal.ok) {
      throw fail(`Invalid framesIndex for "${manifest.shotId}": ${indexVal.error}`);
    }
    rawFramesEntries = indexVal.frames;
  }

  // Final contiguity check across full manifest range
  const fullCheck = validateFrameSequenceIndex(rawFramesEntries, {
    firstFrame: manifest.firstFrame,
    endExclusive: manifest.endExclusive,
  });
  if (!fullCheck.ok) {
    throw fail(`Frame index verification failed for "${manifest.shotId}": ${fullCheck.error}`);
  }

  // Verify EVERY referenced PNG file on disk (no symlinks, exact bytes, PNG header/dimensions/IEND, exact sha256)
  const verifiedFrames = [];
  for (const entry of fullCheck.frames) {
    const resolvedFrame = await resolveNoSymlinkFile(
      cwdReal,
      manifestDir,
      entry.path,
      `shot "${manifest.shotId}" frame ${entry.frame}`,
      /\.png$/i,
    );
    const buf = await readFile(resolvedFrame.absolute);
    if (buf.length !== entry.bytes) {
      throw fail(
        `Frame ${entry.frame} ("${entry.path}") byte size mismatch: expected ${entry.bytes}, got ${buf.length}`,
        'frame_bytes_mismatch',
        400,
      );
    }
    const dimCheck = verifyPngBufferDimensions(buf, manifest.width, manifest.height);
    if (!dimCheck.ok) {
      throw fail(`Frame ${entry.frame} ("${entry.path}") PNG check failed: ${dimCheck.error}`, 'invalid_png_frame', 400);
    }
    const actualSha = sha256Hex(buf);
    if (actualSha !== entry.sha256) {
      throw fail(
        `Frame ${entry.frame} ("${entry.path}") sha256 mismatch: expected ${entry.sha256}, got ${actualSha}`,
        'frame_digest_mismatch',
        400,
      );
    }
    verifiedFrames.push({
      frame: entry.frame,
      framePath: resolvedFrame.absolute,
      relPath: resolvedFrame.relativeToWorkspace,
      bytes: entry.bytes,
      sha256: entry.sha256,
    });
  }

  return {
    manifest,
    manifestAbs: resolvedManifest.absolute,
    manifestRel: resolvedManifest.relativeToWorkspace,
    manifestSha256: actualManifestSha,
    frames: verifiedFrames,
  };
}
