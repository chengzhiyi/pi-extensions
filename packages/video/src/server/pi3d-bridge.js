// Headless .pi3d scene bundle ingestion & H.264 encoder resolution for @chengzhiyi/pi-video.
// Zero runtime dependencies: emits strictly offline, zero-CDN, zero-eval OpenFilm HTML pages
// backed by stage-engine.js, and resolves macOS h264_videotoolbox / libx264 broadcast encoding flags.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const encoderProbeCache = new Map();

const QUALITY_PRESET_MAP = Object.freeze({
  draft: 'draft',
  studio: 'studio',
  cinema: 'cinema',
  // Legacy quality aliases mapped to canonical @chengzhiyi/pi-3d presets
  standard: 'studio',
  high: 'cinema',
  ultra: 'cinema',
});
const REMOTE_OR_UNSAFE_URL_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

function normalizeQualityPreset(value) {
  if (typeof value === 'string') {
    const key = value.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(QUALITY_PRESET_MAP, key)) {
      return QUALITY_PRESET_MAP[key];
    }
  }
  return 'cinema';
}

function validateOfflineRelativePath(raw, label) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw Object.assign(new Error(`${label} must be a non-empty relative path`), { code: 'invalid_input', status: 400 });
  }
  const value = raw.trim();
  if (/[\u0000-\u001f]/.test(value)) {
    throw Object.assign(new Error(`${label} contains control characters`), { code: 'invalid_input', status: 400 });
  }
  if (REMOTE_OR_UNSAFE_URL_RE.test(value)) {
    throw Object.assign(new Error(`${label} must be a local offline relative path (remote URLs and schemes are forbidden)`), {
      code: 'invalid_input',
      status: 400,
    });
  }
  // Ensure relative ES module specifier starts with ./ or ../ when needed for static import
  return value;
}

function toModuleSpecifier(relPath) {
  if (relPath.startsWith('./') || relPath.startsWith('../') || relPath.startsWith('/')) return relPath;
  return `./${relPath}`;
}

function safeJsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Generates a strictly offline, zero-CDN, zero-eval OpenFilm page HTML string that loads
 * a local `.pi3d` scene via `stage-engine.js`, awaits `engine.waitReady()`, and renders
 * deterministic frames via `engine.renderDeterministicFrame(t, width, height)`.
 */
export function createPi3dOpenFilmPage({
  sceneRelPath,
  stageEngineRelPath,
  durationSec = 10,
  width = 1920,
  height = 1080,
  qualityPreset = 'cinema',
} = {}) {
  const safeScenePath = validateOfflineRelativePath(sceneRelPath, 'sceneRelPath');
  const safeEnginePath = toModuleSpecifier(validateOfflineRelativePath(stageEngineRelPath, 'stageEngineRelPath'));

  const dur = Number(durationSec);
  if (!Number.isFinite(dur) || dur <= 0) {
    throw Object.assign(new Error('durationSec must be a finite positive number'), { code: 'invalid_input', status: 400 });
  }
  const w = Math.max(64, Math.round(Number(width) || 1920));
  const h = Math.max(64, Math.round(Number(height) || 1080));
  const preset = normalizeQualityPreset(qualityPreset);

  const configJson = safeJsonForScript({
    sceneRelPath: safeScenePath,
    durationSec: dur,
    width: w,
    height: h,
    qualityPreset: preset,
  });
  const engineSpecifierJson = safeJsonForScript(safeEnginePath);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${w}, height=${h}, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'self' blob: data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' blob: data:; font-src 'self' data:; object-src 'none'; base-uri 'self';">
<title>pi-3d OpenFilm Scene</title>
<style>
html, body { margin: 0; padding: 0; width: ${w}px; height: ${h}px; overflow: hidden; background: transparent; }
#pi3d-stage { width: ${w}px; height: ${h}px; position: relative; overflow: hidden; }
#pi3d-stage canvas { display: block; width: 100%; height: 100%; }
</style>
</head>
<body>
<div id="pi3d-stage"></div>
<script type="module">
import * as StageModule from ${engineSpecifierJson};

const CONFIG = Object.freeze(${configJson});

const ready = (async () => {
  const container = document.getElementById('pi3d-stage');
  const response = await fetch(CONFIG.sceneRelPath);
  if (!response.ok) {
    throw new Error(\`Failed to load .pi3d scene (\${response.status}): \${CONFIG.sceneRelPath}\`);
  }
  const rawDoc = await response.json();
  const baseUrl = new URL('.', new URL(CONFIG.sceneRelPath, window.location.href)).href;
  const pageOrigin = window.location.origin;

  const readWorkspaceAsset = async (assetPath) => {
    const clean = String(assetPath ?? '').trim();
    if (!clean || clean.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(clean)) {
      throw new Error(\`Forbidden asset URL: \${clean}\`);
    }
    const candidates =
      clean.startsWith('./') || clean.startsWith('../')
        ? [new URL(clean, baseUrl)]
        : [new URL(clean, window.location.href), new URL(clean, baseUrl)];
    const tried = new Set();
    let lastStatus = 404;
    for (const resolved of candidates) {
      if (resolved.origin !== pageOrigin) {
        throw new Error(\`Cross-origin asset blocked: \${clean}\`);
      }
      if (tried.has(resolved.href)) continue;
      tried.add(resolved.href);
      const res = await fetch(resolved.href);
      if (res.ok) return res.arrayBuffer();
      lastStatus = res.status;
    }
    throw new Error(\`Failed to load workspace asset (\${lastStatus}): \${clean}\`);
  };

  const normalizedBase = typeof StageModule.normalizeScene === 'function' ? StageModule.normalizeScene(rawDoc) : rawDoc;
  const sceneDoc = {
    ...normalizedBase,
    render: {
      ...(normalizedBase?.render ?? {}),
      qualityPreset: normalizedBase?.render?.qualityPreset ?? CONFIG.qualityPreset,
    },
  };
  const EngineCtor = StageModule.Stage3DEngine ?? StageModule.StageEngine ?? StageModule.default;

  let engine = null;
  if (typeof StageModule.createHeadlessStageEngine === 'function') {
    engine = await StageModule.createHeadlessStageEngine(container, {
      width: CONFIG.width,
      height: CONFIG.height,
      qualityPreset: CONFIG.qualityPreset,
      scene: sceneDoc,
      baseUrl,
      loadWorkspaceAsset: readWorkspaceAsset,
      loadWorkspaceGlb: readWorkspaceAsset,
    });
  } else if (typeof EngineCtor === 'function') {
    engine = new EngineCtor(container, {
      headless: true,
      autoStartLoop: false,
      width: CONFIG.width,
      height: CONFIG.height,
      qualityPreset: CONFIG.qualityPreset,
      baseUrl,
      loadWorkspaceAsset: readWorkspaceAsset,
      loadWorkspaceGlb: readWorkspaceAsset,
    });
    if (typeof engine.applyDocument === 'function') {
      await engine.applyDocument(sceneDoc, false);
    } else if (typeof engine.setDocument === 'function') {
      await engine.setDocument(sceneDoc);
    } else if (typeof engine.loadScene === 'function') {
      await engine.loadScene(sceneDoc);
    }
  } else {
    throw new Error('stage-engine.js does not export Stage3DEngine, StageEngine, or createHeadlessStageEngine');
  }

  if (typeof engine.waitReady === 'function') {
    await engine.waitReady();
  }
  return engine;
})();

window.film = {
  ready,
  duration: CONFIG.durationSec,
  async frame(t) {
    const engine = await ready;
    const clampedT = Math.max(0, Math.min(CONFIG.durationSec, Number(t) || 0));
    if (typeof engine.renderDeterministicFrame === 'function') {
      return engine.renderDeterministicFrame(clampedT, CONFIG.width, CONFIG.height, {
        qualityPreset: CONFIG.qualityPreset,
      });
    }
    if (typeof engine.setTime === 'function') {
      engine.setTime(clampedT, true);
    }
  },
};
</script>
</body>
</html>
`;
}

/**
 * Probes available H.264 encoders (`h264_videotoolbox`, `libx264`) in the local FFmpeg binary.
 */
export async function probeH264Encoders(ffmpegBin = 'ffmpeg') {
  if (encoderProbeCache.has(ffmpegBin)) return encoderProbeCache.get(ffmpegBin);
  try {
    const { stdout } = await execFileAsync(ffmpegBin, ['-hide_banner', '-encoders'], { maxBuffer: 4 * 1024 * 1024 });
    const detected = {
      h264_videotoolbox: /\bh264_videotoolbox\b/.test(stdout),
      libx264: /\blibx264\b/.test(stdout),
    };
    encoderProbeCache.set(ffmpegBin, detected);
    return detected;
  } catch {
    const fallback = { h264_videotoolbox: false, libx264: true };
    encoderProbeCache.set(ffmpegBin, fallback);
    return fallback;
  }
}

export function resetEncoderProbeCache() {
  encoderProbeCache.clear();
}

/**
 * Pure helper building H.264 FFmpeg output arguments for either `h264_videotoolbox` or `libx264`.
 */
export function buildH264EncoderArgs({
  encoder = 'libx264',
  crf = 18,
  bt709 = true,
  preset = 'medium',
  bitrate,
} = {}) {
  const safeCrf = Math.max(0, Math.min(51, Math.round(Number.isFinite(Number(crf)) ? Number(crf) : 18)));
  const useVt = encoder === 'h264_videotoolbox';
  const args = ['-c:v', useVt ? 'h264_videotoolbox' : 'libx264'];

  if (useVt) {
    if (bitrate !== undefined && bitrate !== null && String(bitrate).trim()) {
      args.push('-b:v', String(bitrate).trim());
    } else {
      // Map CRF (0..51, lower is better) to VideoToolbox quality (1..100, higher is better).
      const qv = Math.max(30, Math.min(90, Math.round(100 - safeCrf * 1.6)));
      args.push('-q:v', String(qv));
    }
  } else {
    args.push('-crf', String(safeCrf), '-preset', String(preset || 'medium'));
    if (bitrate !== undefined && bitrate !== null && String(bitrate).trim()) {
      args.push('-b:v', String(bitrate).trim());
    }
  }

  args.push('-pix_fmt', 'yuv420p');

  if (bt709 !== false) {
    args.push(
      '-colorspace', 'bt709',
      '-color_primaries', 'bt709',
      '-color_trc', 'bt709',
      '-color_range', 'tv',
    );
  }

  args.push('-movflags', '+faststart');
  return args;
}

/**
 * Resolves H.264 FFmpeg encoding arguments: selects `h264_videotoolbox` on macOS when
 * `preferHardware !== false` and supported, automatically falling back to `libx264`
 * (`yuv420p` + `bt709` color tags + `+faststart`).
 */
export async function resolveH264EncoderArgs({
  preferHardware = true,
  crf = 18,
  bt709 = true,
  preset = 'medium',
  bitrate,
  ffmpegBin = 'ffmpeg',
  platform = process.platform,
  availableEncoders,
} = {}) {
  const encoders = availableEncoders ?? (await probeH264Encoders(ffmpegBin));
  const useHardware = preferHardware !== false && platform === 'darwin' && Boolean(encoders?.h264_videotoolbox);
  const encoder = useHardware ? 'h264_videotoolbox' : 'libx264';
  return {
    encoder,
    hardware: useHardware,
    args: buildH264EncoderArgs({ encoder, crf, bt709, preset, bitrate }),
  };
}
