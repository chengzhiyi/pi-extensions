// Dual-aspect (16:9 + 9:16) coordinated rendering & mobile caption derivation for @chengzhiyi/pi-video.
// Zero runtime dependencies: derives 1080x1920 companion OpenFilm HTML (reflow or 3D center-crop)
// and builds exact Lanczos central-column FFmpeg crop graphs (608x1080 -> 1080x1920) with bt709 + faststart.

import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { buildH264EncoderArgs, resolveH264EncoderArgs } from './pi3d-bridge.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_VERTICAL_CAPTIONS = Object.freeze({
  fontSizePx: 76,
  bottomMarginPx: 180,
  maxCharsPerLine: 14,
  lineHeight: 1.25,
  fontFamily: 'Inter, Noto Sans SC, system-ui, sans-serif',
  textColor: '#FFFFFF',
  strokeColor: 'rgba(15, 23, 42, 0.9)',
  backgroundColor: 'rgba(11, 17, 32, 0.62)',
});

function fail(message, code = 'invalid_input', status = 400) {
  throw Object.assign(new Error(message), { code, status });
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function asFiniteNumber(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function gcd(a, b) {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function evenFloor(n) {
  return Math.max(2, Math.floor(n / 2) * 2);
}

function evenRound(n) {
  return Math.max(2, Math.round(n / 2) * 2);
}

function safeJsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeCssString(value) {
  return String(value ?? '').replace(/[<>]/g, '');
}

/**
 * Extracts configurable mobile vertical caption settings from `style-profile.json#/visual/verticalCaptions`
 * (or compact `styleProfile.verticalCaptions`) layered with explicit overrides.
 */
export function resolveVerticalCaptionsConfig(styleProfile, overrides) {
  const visual = isPlainObject(styleProfile?.visual) ? styleProfile.visual : styleProfile;
  const rawProfile = isPlainObject(visual?.verticalCaptions) ? visual.verticalCaptions : {};
  const rawTypo = isPlainObject(visual?.typography) ? visual.typography : {};
  const rawOverrides = isPlainObject(overrides) ? overrides : {};

  const fontSizePx = Math.max(
    24,
    Math.min(180, Math.round(asFiniteNumber(rawOverrides.fontSizePx ?? rawProfile.fontSizePx, DEFAULT_VERTICAL_CAPTIONS.fontSizePx))),
  );
  const bottomMarginPx = Math.max(
    16,
    Math.min(640, Math.round(asFiniteNumber(rawOverrides.bottomMarginPx ?? rawProfile.bottomMarginPx, DEFAULT_VERTICAL_CAPTIONS.bottomMarginPx))),
  );
  const maxCharsPerLine = Math.max(
    6,
    Math.min(40, Math.round(asFiniteNumber(rawOverrides.maxCharsPerLine ?? rawProfile.maxCharsPerLine, DEFAULT_VERTICAL_CAPTIONS.maxCharsPerLine))),
  );
  const lineHeight = Math.max(
    1.0,
    Math.min(2.0, Number(asFiniteNumber(rawOverrides.lineHeight ?? rawProfile.lineHeight, DEFAULT_VERTICAL_CAPTIONS.lineHeight).toFixed(2))),
  );
  const fontFamily = typeof (rawOverrides.fontFamily ?? rawProfile.fontFamily ?? rawTypo.displayFont ?? rawTypo.bodyFont) === 'string' &&
    String(rawOverrides.fontFamily ?? rawProfile.fontFamily ?? rawTypo.displayFont ?? rawTypo.bodyFont).trim().length > 0
    ? String(rawOverrides.fontFamily ?? rawProfile.fontFamily ?? rawTypo.displayFont ?? rawTypo.bodyFont).trim()
    : DEFAULT_VERTICAL_CAPTIONS.fontFamily;

  return {
    fontSizePx,
    bottomMarginPx,
    maxCharsPerLine,
    lineHeight,
    fontFamily,
    textColor: String(rawOverrides.textColor ?? rawProfile.textColor ?? DEFAULT_VERTICAL_CAPTIONS.textColor),
    strokeColor: String(rawOverrides.strokeColor ?? rawProfile.strokeColor ?? DEFAULT_VERTICAL_CAPTIONS.strokeColor),
    backgroundColor: String(rawOverrides.backgroundColor ?? rawProfile.backgroundColor ?? DEFAULT_VERTICAL_CAPTIONS.backgroundColor),
  };
}

/**
 * Wraps caption text cleanly for narrow portrait mobile screens respecting `maxCharsPerLine`.
 */
export function wrapCaptionLines(text, maxCharsPerLine = DEFAULT_VERTICAL_CAPTIONS.maxCharsPerLine) {
  const limit = Math.max(6, Math.round(asFiniteNumber(maxCharsPerLine, DEFAULT_VERTICAL_CAPTIONS.maxCharsPerLine)));
  const source = String(text ?? '').trim();
  if (!source) return [];
  const lines = [];
  for (const para of source.split(/\r?\n/)) {
    let rest = para.trim();
    while (rest.length > limit) {
      let cut = rest.lastIndexOf(' ', limit);
      if (cut < Math.floor(limit * 0.5)) cut = limit;
      lines.push(rest.slice(0, cut).trimEnd());
      rest = rest.slice(cut).trimStart();
    }
    if (rest.length > 0) lines.push(rest);
  }
  return lines;
}

/**
 * Computes exact central-column crop geometry from a `16:9` source (e.g. `1920x1080` -> `608x1080` at `x=656`)
 * to a `9:16` vertical target (e.g. `1080x1920`).
 */
export function computeVerticalCropGeometry({
  sourceWidth = 1920,
  sourceHeight = 1080,
  targetWidth = 1080,
  targetHeight = 1920,
} = {}) {
  const sw = evenFloor(asFiniteNumber(sourceWidth, 1920));
  const sh = evenFloor(asFiniteNumber(sourceHeight, 1080));
  const tw = evenRound(asFiniteNumber(targetWidth, 1080));
  const th = evenRound(asFiniteNumber(targetHeight, 1920));

  const idealCropWidth = sh * (tw / th);
  const cropWidth = Math.min(sw, evenRound(idealCropWidth));
  const cropHeight = sh;
  const cropX = Math.max(0, Math.floor((sw - cropWidth) / 2));
  const cropY = 0;

  return {
    sourceWidth: sw,
    sourceHeight: sh,
    targetWidth: tw,
    targetHeight: th,
    cropWidth,
    cropHeight,
    cropX,
    cropY,
    columnRatio: Number((cropWidth / sw).toFixed(6)),
    columnFraction: `${cropWidth}/${sw}`,
    scaleFactor: Number((th / sh).toFixed(6)),
  };
}

/**
 * Derives a `1080x1920` (`9:16`) companion OpenFilm HTML from a `1920x1080` safe-zone `film.html`.
 * - Preserves all existing `<section locked>`, `overrides`, tracks, and clips untouched.
 * - Injects responsive `1080x1920` viewport metadata, central-column framing (`608/1920` for
 *   `center-crop-3d` or full-width portrait reflow for `reflow`), and configurable mobile vertical
 *   caption CSS (`fontSizePx`, `bottomMarginPx`, `maxCharsPerLine` from `style-profile.json`).
 */
export function deriveVerticalFilmHtml({
  sourceHtml,
  styleProfile,
  cropMode = 'reflow',
  width = 1080,
  height = 1920,
  sourceWidth = 1920,
  sourceHeight = 1080,
  verticalCaptions,
} = {}) {
  if (typeof sourceHtml !== 'string' || !sourceHtml.trim()) {
    fail('sourceHtml must be a non-empty HTML string');
  }
  if (cropMode !== 'reflow' && cropMode !== 'center-crop-3d') {
    fail(`Unsupported cropMode "${cropMode}" (expected "reflow" or "center-crop-3d")`);
  }

  const targetWidth = evenRound(asFiniteNumber(width, 1080));
  const targetHeight = evenRound(asFiniteNumber(height, 1920));
  const captions = resolveVerticalCaptionsConfig(styleProfile, verticalCaptions);
  const geo = computeVerticalCropGeometry({
    sourceWidth,
    sourceHeight,
    targetWidth,
    targetHeight,
  });

  const framingCss = cropMode === 'center-crop-3d'
    ? `/* 3D center-crop framing: central ${geo.columnFraction} column (${geo.cropWidth}x${geo.cropHeight} -> ${targetWidth}x${targetHeight}) */
body > iframe,
body > video,
body > canvas,
[data-aspect-layer="3d"],
[data-crop="center-3d"],
.pi-3d-stage {
  position: absolute;
  top: 0;
  left: 50%;
  width: ${geo.sourceWidth}px;
  height: ${geo.sourceHeight}px;
  transform: translateX(-50%) scale(${geo.scaleFactor});
  transform-origin: top center;
}`
    : `/* 2D motion-pack portrait reflow: full-width ${targetWidth}x${targetHeight} */
body > iframe,
[data-pi-motion-stage],
#motion-stage,
.pi-motion-stage {
  width: ${targetWidth}px;
  height: ${targetHeight}px;
}`;

  const styleBlock = `<style id="pi-video-dual-aspect-style">
:root {
  --pi-stage-width: ${targetWidth}px;
  --pi-stage-height: ${targetHeight}px;
  --pi-aspect-mode: 9-16;
  --pi-crop-mode: ${cropMode};
  --pi-center-column-width: ${geo.cropWidth}px;
  --pi-center-column-ratio: ${geo.columnRatio};
  --pi-center-crop-scale: ${geo.scaleFactor};
  --pi-caption-font-size: ${captions.fontSizePx}px;
  --pi-caption-bottom-margin: ${captions.bottomMarginPx}px;
  --pi-caption-max-chars: ${captions.maxCharsPerLine};
}
html, body {
  margin: 0;
  padding: 0;
  width: ${targetWidth}px;
  height: ${targetHeight}px;
  overflow: hidden;
}
${framingCss}
::cue,
.caption,
.captions,
[data-captions],
.pi-vertical-caption {
  font-family: ${escapeCssString(captions.fontFamily)};
  font-size: ${captions.fontSizePx}px;
  line-height: ${captions.lineHeight};
  font-weight: 700;
  color: ${escapeCssString(captions.textColor)};
  background-color: ${escapeCssString(captions.backgroundColor)};
  text-shadow: 0 3px 10px ${escapeCssString(captions.strokeColor)};
  max-width: ${captions.maxCharsPerLine}em;
  text-align: center;
  bottom: ${captions.bottomMarginPx}px;
  padding: 8px 18px;
  border-radius: 12px;
}
</style>`;

  const aspectMetaTag = `<meta name="pi-video-aspect" content="9:16" data-crop-mode="${cropMode}" data-center-column="${geo.columnFraction}">`;
  const viewportMetaTag = `<meta name="viewport" content="width=${targetWidth}, height=${targetHeight}, initial-scale=1">`;
  const runtimeMetaJson = safeJsonForScript({
    aspect: '9:16',
    cropMode,
    width: targetWidth,
    height: targetHeight,
    centerColumn: {
      width: geo.cropWidth,
      height: geo.cropHeight,
      x: geo.cropX,
      ratio: geo.columnRatio,
      fraction: geo.columnFraction,
      scaleFactor: geo.scaleFactor,
    },
    verticalCaptions: {
      fontSizePx: captions.fontSizePx,
      bottomMarginPx: captions.bottomMarginPx,
      maxCharsPerLine: captions.maxCharsPerLine,
    },
  });
  const metaScriptTag = `<script id="pi-video-dual-aspect-meta">window.__PI_VIDEO_ASPECT__ = Object.freeze(${runtimeMetaJson});</script>`;

  // Clean any prior injected dual-aspect tags for idempotency.
  let html = sourceHtml
    .replace(/<meta\s+[^>]*name=["']pi-video-aspect["'][^>]*>\s*/gi, '')
    .replace(/<style\s+id=["']pi-video-dual-aspect-style["'][^>]*>[\s\S]*?<\/style>\s*/gi, '')
    .replace(/<script\s+id=["']pi-video-dual-aspect-meta["'][^>]*>[\s\S]*?<\/script>\s*/gi, '');

  // Ensure <html> carries data-aspect="9:16" and data-crop-mode.
  if (/<html\b[^>]*>/i.test(html)) {
    html = html.replace(/<html\b([^>]*)>/i, (_match, attrs) => {
      const cleaned = attrs
        .replace(/\s+data-aspect=["'][^"']*["']/gi, '')
        .replace(/\s+data-crop-mode=["'][^"']*["']/gi, '');
      return `<html${cleaned} data-aspect="9:16" data-crop-mode="${cropMode}">`;
    });
  }

  // Replace existing viewport meta tag or inject inside <head>.
  const hasViewportMeta = /<meta\s+[^>]*name=["']viewport["'][^>]*>/i.test(html);
  if (hasViewportMeta) {
    html = html.replace(/<meta\s+[^>]*name=["']viewport["'][^>]*>/i, viewportMetaTag);
  }

  const headInject = `${hasViewportMeta ? '' : `${viewportMetaTag}\n`}${aspectMetaTag}\n${styleBlock}\n${metaScriptTag}\n`;

  if (/<\/head>/i.test(html)) {
    html = html.replace(/<\/head>/i, `${headInject}</head>`);
  } else if (/<head\b[^>]*>/i.test(html)) {
    html = html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${headInject}`);
  } else {
    html = `<!doctype html>\n<html lang="en" data-aspect="9:16" data-crop-mode="${cropMode}">\n<head>\n<meta charset="utf-8">\n${headInject}</head>\n<body>\n${html}\n</body>\n</html>\n`;
  }

  return html;
}

/**
 * Builds exact FFmpeg arguments cropping the central `9:16` column (`608x1080` at `x=656` for `1920x1080`,
 * or dynamic exact `ih*9/16` center column for any `16:9` resolution) and Lanczos-upscaling to `1080x1920`
 * with `bt709` color tags and `+faststart` — avoiding double-rendering 3D scenes.
 */
export function buildVerticalCropFfmpegArgs({
  inputPath,
  outputPath,
  width = 1080,
  height = 1920,
  sourceWidth,
  sourceHeight,
  crf = 18,
  bt709 = true,
  encoder = 'libx264',
  preset = 'medium',
  bitrate,
  audioCodec = 'copy',
  audioBitrate = '192k',
} = {}) {
  if (typeof inputPath !== 'string' || !inputPath.trim()) {
    fail('inputPath must be a non-empty file path');
  }
  if (typeof outputPath !== 'string' || !outputPath.trim()) {
    fail('outputPath must be a non-empty file path');
  }

  const targetWidth = evenRound(asFiniteNumber(width, 1080));
  const targetHeight = evenRound(asFiniteNumber(height, 1920));
  const hasExplicitSource =
    Number.isFinite(Number(sourceWidth)) && Number(sourceWidth) > 0 &&
    Number.isFinite(Number(sourceHeight)) && Number(sourceHeight) > 0;

  let cropFilter;
  let crop;

  if (hasExplicitSource) {
    const geo = computeVerticalCropGeometry({
      sourceWidth: Number(sourceWidth),
      sourceHeight: Number(sourceHeight),
      targetWidth,
      targetHeight,
    });
    cropFilter = `crop=${geo.cropWidth}:${geo.cropHeight}:${geo.cropX}:${geo.cropY}`;
    crop = {
      dynamic: false,
      width: geo.cropWidth,
      height: geo.cropHeight,
      x: geo.cropX,
      y: geo.cropY,
      columnFraction: geo.columnFraction,
    };
  } else {
    const div = gcd(targetWidth, targetHeight);
    const arNum = targetWidth / div;
    const arDen = targetHeight / div;
    const widthExpr = `floor((ih*${arNum}/${arDen}+1)/2)*2`;
    const xExpr = `floor((iw-${widthExpr})/2)`;
    cropFilter = `crop=${widthExpr}:ih:${xExpr}:0`;
    crop = {
      dynamic: true,
      aspectRatio: `${arNum}:${arDen}`,
      widthExpr,
      heightExpr: 'ih',
      xExpr,
      yExpr: '0',
      example1080p: computeVerticalCropGeometry({ sourceWidth: 1920, sourceHeight: 1080, targetWidth, targetHeight }),
    };
  }

  const filterGraph = `${cropFilter},scale=${targetWidth}:${targetHeight}:flags=lanczos,setsar=1`;
  const videoArgs = buildH264EncoderArgs({ encoder, crf, bt709, preset, bitrate });
  const audioArgs = audioCodec === 'none'
    ? ['-an']
    : audioCodec === 'aac'
      ? ['-c:a', 'aac', '-b:a', String(audioBitrate || '192k')]
      : ['-c:a', 'copy'];

  const args = [
    '-hide_banner',
    '-y',
    '-i', inputPath,
    '-vf', filterGraph,
    ...videoArgs,
    ...audioArgs,
    outputPath,
  ];

  return {
    args,
    filterGraph,
    crop,
    target: { width: targetWidth, height: targetHeight },
    encoder: encoder === 'h264_videotoolbox' ? 'h264_videotoolbox' : 'libx264',
    bt709: bt709 !== false,
  };
}

/**
 * Executes FFmpeg central-column vertical crop from an existing `16:9` render into a `9:16` MP4.
 */
export async function runVerticalCrop({
  inputPath,
  outputPath,
  width = 1080,
  height = 1920,
  sourceWidth,
  sourceHeight,
  crf = 18,
  bt709 = true,
  preferHardware = true,
  preset = 'medium',
  bitrate,
  audioCodec = 'copy',
  audioBitrate = '192k',
  ffmpegBin = 'ffmpeg',
  availableEncoders,
} = {}) {
  const resolvedEncoder = await resolveH264EncoderArgs({
    preferHardware,
    crf,
    bt709,
    preset,
    bitrate,
    ffmpegBin,
    availableEncoders,
  });

  const built = buildVerticalCropFfmpegArgs({
    inputPath,
    outputPath,
    width,
    height,
    sourceWidth,
    sourceHeight,
    crf,
    bt709,
    encoder: resolvedEncoder.encoder,
    preset,
    bitrate,
    audioCodec,
    audioBitrate,
  });

  await mkdir(dirname(outputPath), { recursive: true });
  await execFileAsync(ffmpegBin, built.args, { maxBuffer: 8 * 1024 * 1024 });

  return {
    outputPath,
    encoder: resolvedEncoder.encoder,
    hardware: resolvedEncoder.hardware,
    filterGraph: built.filterGraph,
    args: built.args,
    crop: built.crop,
    target: built.target,
    bt709: built.bt709,
  };
}
