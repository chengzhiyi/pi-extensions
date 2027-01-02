/**
 * Shared frame-sequence exchange contract (`pi-frame-sequence/v1`) and deterministic
 * zero-based half-open frame range `[firstFrame, endExclusive)` planning helpers
 * shared between `@chengzhiyi/pi-3d` and `@chengzhiyi/pi-video`.
 */

export const FRAME_SEQUENCE_SCHEMA = "pi-frame-sequence/v1" as const;
export const FRAME_SEQUENCE_INDEX_SCHEMA = "pi-frame-sequence-index/v1" as const;

export type FrameSequenceFormat = "png-rgb8" | "png-rgba8";
export type FrameSequenceColorSpace = "srgb" | "bt709";

export interface FrameRange {
  firstFrame: number;
  endExclusive: number;
}

export interface FrameSequenceIndexEntry {
  frame: number;
  path: string;
  bytes: number;
  sha256: string;
}

export interface FrameSequenceIndexPageRef {
  firstFrame: number;
  endExclusive: number;
  path: string;
  sha256: string;
}

export interface FrameSequenceIndexDocument {
  schema: typeof FRAME_SEQUENCE_INDEX_SCHEMA;
  firstFrame: number;
  endExclusive: number;
  frames: FrameSequenceIndexEntry[];
}

export interface FrameSequenceManifest {
  schema: typeof FRAME_SEQUENCE_SCHEMA;
  shotId: string;
  state: "complete";
  fps: number;
  firstFrame: number;
  endExclusive: number;
  width: number;
  height: number;
  format: FrameSequenceFormat;
  colorSpace: FrameSequenceColorSpace;
  viewTransform: string;
  renderKey: string;
  framesIndex: string;
  indexSha256: string;
  indexPages?: FrameSequenceIndexPageRef[];
  producer?: Record<string, unknown>;
}

const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const ALLOWED_FORMATS = new Set<string>(["png-rgb8", "png-rgba8"]);
const ALLOWED_COLOR_SPACES = new Set<string>(["srgb", "bt709"]);
const VALID_SHOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === "string" && HEX_SHA256_RE.test(value);
}

export function validateIntegerFps(fps: unknown): number {
  if (typeof fps !== "number" || !Number.isFinite(fps) || !Number.isSafeInteger(fps) || fps < 1 || fps > 120) {
    throw new Error(`Invalid fps (${String(fps)}): must be an integer between 1 and 120`);
  }
  return fps;
}

export function validateFrameRange(range: unknown): FrameRange {
  if (!range || typeof range !== "object" || Array.isArray(range)) {
    throw new Error("frameRange must be an object with { firstFrame, endExclusive }");
  }
  const rec = range as Record<string, unknown>;
  const firstFrame = rec.firstFrame;
  const endExclusive = rec.endExclusive;
  if (typeof firstFrame !== "number" || !Number.isSafeInteger(firstFrame) || firstFrame < 0) {
    throw new Error(`Invalid firstFrame (${String(firstFrame)}): must be a non-negative integer`);
  }
  if (typeof endExclusive !== "number" || !Number.isSafeInteger(endExclusive) || endExclusive <= firstFrame) {
    throw new Error(`Invalid endExclusive (${String(endExclusive)}): must be an integer > firstFrame (${firstFrame})`);
  }
  return { firstFrame, endExclusive };
}

/**
 * Convert cumulative clip boundaries in seconds into contiguous integer half-open frame ranges
 * `[firstFrame, endExclusive)` via `Math.round(t * fps)`, avoiding accumulated rounding drift
 * and duplicate boundary frames.
 */
export function planCumulativeFrameRanges(boundariesSec: readonly number[], fps: number): FrameRange[] {
  const safeFps = validateIntegerFps(fps);
  if (!Array.isArray(boundariesSec) || boundariesSec.length < 2) {
    throw new Error("boundariesSec must contain at least 2 timestamps [start, end]");
  }
  const frameBounds: number[] = [];
  for (let i = 0; i < boundariesSec.length; i++) {
    const t = boundariesSec[i];
    if (typeof t !== "number" || !Number.isFinite(t) || t < 0) {
      throw new Error(`Invalid boundary timestamp at index ${i}: ${String(t)}`);
    }
    if (i > 0 && t <= boundariesSec[i - 1]!) {
      throw new Error(`Non-increasing boundary timestamp at index ${i}: ${t} <= ${boundariesSec[i - 1]}`);
    }
    const f = Math.round(t * safeFps);
    if (i > 0 && f <= frameBounds[i - 1]!) {
      throw new Error(`Empty frame interval at segment ${i - 1}: [${frameBounds[i - 1]}, ${f})`);
    }
    frameBounds.push(f);
  }
  const ranges: FrameRange[] = [];
  for (let i = 0; i < frameBounds.length - 1; i++) {
    ranges.push({ firstFrame: frameBounds[i]!, endExclusive: frameBounds[i + 1]! });
  }
  return ranges;
}

/**
 * Compute exact deterministic source timestamp `sourceStartSec + localFrameIndex / fps`
 * without accumulating floating-point step error.
 */
export function computeSourceTimeForFrame(sourceStartSec: number, localFrameIndex: number, fps: number): number {
  const safeFps = validateIntegerFps(fps);
  if (!Number.isFinite(sourceStartSec) || sourceStartSec < 0) {
    throw new Error(`Invalid sourceStartSec: ${String(sourceStartSec)}`);
  }
  if (!Number.isSafeInteger(localFrameIndex) || localFrameIndex < 0) {
    throw new Error(`Invalid localFrameIndex: ${String(localFrameIndex)}`);
  }
  return Number((sourceStartSec + localFrameIndex / safeFps).toFixed(6));
}

export function validateSafeRelativeArtifactPath(value: unknown, label: string, extPattern?: RegExp): string {
  if (typeof value !== "string") {
    throw new Error(`Invalid ${label}: must be a relative path string`);
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("-") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    /[\x00-\x1f:]/.test(trimmed)
  ) {
    throw new Error(`Invalid ${label}: unsafe characters, URL scheme, or absolute path`);
  }
  const segments = trimmed.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new Error(`Invalid ${label}: path traversal or empty segment is forbidden`);
  }
  if (extPattern && !extPattern.test(trimmed)) {
    throw new Error(`Invalid ${label}: unsupported file extension`);
  }
  return trimmed;
}

export function validateFrameSequenceManifest(
  raw: unknown,
): { ok: true; manifest: FrameSequenceManifest } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Manifest must be a JSON object" };
  }
  const m = raw as Record<string, unknown>;
  if (m.schema !== FRAME_SEQUENCE_SCHEMA) {
    return { ok: false, error: `Unsupported manifest schema: expected "${FRAME_SEQUENCE_SCHEMA}"` };
  }
  if (typeof m.shotId !== "string" || !VALID_SHOT_ID_RE.test(m.shotId)) {
    return { ok: false, error: "Invalid shotId" };
  }
  if (m.state !== "complete") {
    return { ok: false, error: `Manifest state must be "complete" (got "${String(m.state)}")` };
  }
  let fps: number;
  let range: FrameRange;
  try {
    fps = validateIntegerFps(m.fps);
    range = validateFrameRange({ firstFrame: m.firstFrame, endExclusive: m.endExclusive });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (typeof m.width !== "number" || !Number.isSafeInteger(m.width) || m.width < 16 || m.width > 7680) {
    return { ok: false, error: `Invalid width: ${String(m.width)}` };
  }
  if (typeof m.height !== "number" || !Number.isSafeInteger(m.height) || m.height < 16 || m.height > 4320) {
    return { ok: false, error: `Invalid height: ${String(m.height)}` };
  }
  if (typeof m.format !== "string" || !ALLOWED_FORMATS.has(m.format)) {
    return { ok: false, error: `Unsupported frame format: ${String(m.format)}` };
  }
  if (typeof m.colorSpace !== "string" || !ALLOWED_COLOR_SPACES.has(m.colorSpace)) {
    return { ok: false, error: `Unsupported colorSpace: ${String(m.colorSpace)}` };
  }
  if (typeof m.viewTransform !== "string" || !m.viewTransform.trim() || m.viewTransform.length > 64) {
    return { ok: false, error: "Invalid viewTransform" };
  }
  if (!isValidSha256Hex(m.renderKey)) {
    return { ok: false, error: "Invalid renderKey: expected 64-char lowercase hex sha256" };
  }
  let framesIndex: string;
  try {
    framesIndex = validateSafeRelativeArtifactPath(m.framesIndex, "framesIndex", /\.json$/i);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!isValidSha256Hex(m.indexSha256)) {
    return { ok: false, error: "Invalid indexSha256: expected 64-char lowercase hex sha256" };
  }

  let indexPages: FrameSequenceIndexPageRef[] | undefined;
  if (m.indexPages !== undefined) {
    if (!Array.isArray(m.indexPages) || m.indexPages.length === 0) {
      return { ok: false, error: "indexPages must be a non-empty array when provided" };
    }
    indexPages = [];
    let expectedNext = range.firstFrame;
    for (let i = 0; i < m.indexPages.length; i++) {
      const p = m.indexPages[i] as Record<string, unknown>;
      if (!p || typeof p !== "object" || Array.isArray(p)) {
        return { ok: false, error: `indexPages[${i}] must be an object` };
      }
      let pageRange: FrameRange;
      let pagePath: string;
      try {
        pageRange = validateFrameRange({ firstFrame: p.firstFrame, endExclusive: p.endExclusive });
        pagePath = validateSafeRelativeArtifactPath(p.path, `indexPages[${i}].path`, /\.json$/i);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (pageRange.firstFrame !== expectedNext) {
        return {
          ok: false,
          error: `indexPages[${i}] frame gap/overlap: expected firstFrame=${expectedNext}, got ${pageRange.firstFrame}`,
        };
      }
      if (!isValidSha256Hex(p.sha256)) {
        return { ok: false, error: `indexPages[${i}].sha256 is invalid` };
      }
      expectedNext = pageRange.endExclusive;
      indexPages.push({ ...pageRange, path: pagePath, sha256: p.sha256 });
    }
    if (expectedNext !== range.endExclusive) {
      return {
        ok: false,
        error: `indexPages ends at frame ${expectedNext}, expected ${range.endExclusive}`,
      };
    }
  }

  const manifest: FrameSequenceManifest = {
    schema: FRAME_SEQUENCE_SCHEMA,
    shotId: m.shotId,
    state: "complete",
    fps,
    firstFrame: range.firstFrame,
    endExclusive: range.endExclusive,
    width: m.width,
    height: m.height,
    format: m.format as FrameSequenceFormat,
    colorSpace: m.colorSpace as FrameSequenceColorSpace,
    viewTransform: m.viewTransform.trim(),
    renderKey: m.renderKey,
    framesIndex,
    indexSha256: m.indexSha256,
    ...(indexPages ? { indexPages } : {}),
    ...(m.producer && typeof m.producer === "object" && !Array.isArray(m.producer)
      ? { producer: m.producer as Record<string, unknown> }
      : {}),
  };
  return { ok: true, manifest };
}

export function validateFrameSequenceIndex(
  raw: unknown,
  expectedRange: FrameRange,
): { ok: true; frames: FrameSequenceIndexEntry[] } | { ok: false; error: string } {
  const entriesRaw = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).frames)
      ? ((raw as Record<string, unknown>).frames as unknown[])
      : null;
  if (!entriesRaw) {
    return { ok: false, error: "Frame index must be an array or an object with a frames array" };
  }
  const expectedCount = expectedRange.endExclusive - expectedRange.firstFrame;
  const seen = new Set<number>();
  const frames: FrameSequenceIndexEntry[] = [];

  for (let i = 0; i < entriesRaw.length; i++) {
    const item = entriesRaw[i] as Record<string, unknown>;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: `Frame index entry ${i} must be an object` };
    }
    const frame = item.frame;
    if (typeof frame !== "number" || !Number.isSafeInteger(frame)) {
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

    let framePath: string;
    try {
      framePath = validateSafeRelativeArtifactPath(item.path, `frame ${frame} path`, /\.png$/i);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    const bytes = item.bytes;
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 64) {
      return { ok: false, error: `Frame ${frame} has invalid byte size (${String(bytes)})` };
    }
    if (!isValidSha256Hex(item.sha256)) {
      return { ok: false, error: `Frame ${frame} has invalid sha256` };
    }
    frames.push({ frame, path: framePath, bytes, sha256: item.sha256 });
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
