// Zero-glue @chengzhiyi/pi-3d -> @chengzhiyi/pi-video multi-worker headless renderer.
// Zero runtime dependencies: auto-discovers stage-engine.js & Playwright Chromium, serves .pi3d scenes
// and workspace assets over an ephemeral 127.0.0.1:0 HTTP server strictly confined to scope.cwd,
// renders frames in parallel (1..8 workers, Metal GPU -> SwiftShader fallback) with SHA-256 per-shot
// and per-frame atomic caching + crash-safe resume, background job persistence & cancellation,
// hardware H.264 encoding (h264_videotoolbox -> libx264), subtitle burn-in, and exact A/V muxing.

import { spawn, execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { cpus, homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { loadVerifiedFrameSequenceManifest } from './frame-sequence.js';
import { resolveH264EncoderArgs } from './pi3d-bridge.js';

const execFileAsync = promisify(execFile);
const colorFilterCache = new Map();

export async function probeColorSpaceFilter(ffmpegBin = 'ffmpeg') {
  if (colorFilterCache.has(ffmpegBin)) return colorFilterCache.get(ffmpegBin);
  try {
    const { stdout } = await execFileAsync(ffmpegBin, ['-hide_banner', '-filters'], { maxBuffer: 4 * 1024 * 1024 });
    const hasZscale = /(?:^|\s)zscale\s/.test(stdout);
    const hasColorspace = /(?:^|\s)colorspace\s/.test(stdout);
    const chosen = hasZscale ? 'zscale' : hasColorspace ? 'colorspace' : 'none';
    colorFilterCache.set(ffmpegBin, chosen);
    return chosen;
  } catch {
    return 'none';
  }
}

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const DEFAULT_RENDER_CACHE_DIR = '.film/cache/renders';
export const DEFAULT_JOBS_DIR = '.film/jobs';
export const MIN_RENDER_WORKERS = 1;
export const MAX_RENDER_WORKERS = 8;

const MIME_TYPES = Object.freeze({
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.pi3d': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.hdr': 'application/octet-stream',
  '.exr': 'application/octet-stream',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
});

const QUALITY_PRESETS = Object.freeze({
  draft: 'draft',
  studio: 'studio',
  cinema: 'cinema',
  standard: 'studio',
  high: 'cinema',
  ultra: 'cinema',
});

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const round4 = (n) => Math.round(n * 10000) / 10000;

function normalizeQualityPreset(raw) {
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(QUALITY_PRESETS, key)) return QUALITY_PRESETS[key];
  }
  return 'cinema';
}

function normalizeSupersample(raw) {
  const n = Number(raw);
  if (n === 2) return 2;
  if (n === 1.5) return 1.5;
  return 1;
}

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

async function fileExists(filePath) {
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

async function writeAtomicBuffer(targetPath, buffer) {
  await mkdir(dirname(targetPath), { recursive: true });
  const partPath = `${targetPath}.${process.pid}.${randomBytes(5).toString('hex')}.part`;
  try {
    await writeFile(partPath, buffer);
    await rename(partPath, targetPath);
  } catch (error) {
    await rm(partPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function writeAtomicText(targetPath, text) {
  await writeAtomicBuffer(targetPath, Buffer.from(text, 'utf8'));
}

export function isValidPngBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 64 && buf.subarray(0, 8).equals(PNG_MAGIC);
}

async function isValidCachedPng(filePath) {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size < 64) return false;
    const head = Buffer.alloc(8);
    const data = await readFile(filePath);
    if (data.length < 64) return false;
    data.copy(head, 0, 0, 8);
    return head.equals(PNG_MAGIC);
  } catch {
    return false;
  }
}

function assertInsideRoot(rootAbs, candidateAbs, label = 'path') {
  const rel = relative(rootAbs, candidateAbs);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw Object.assign(new Error(`${label} must stay inside workspace root`), { code: 'path_escape', status: 403 });
  }
  return rel ? rel.split(sep).join('/') : '.';
}

/**
 * Auto-discovers `@chengzhiyi/pi-3d`'s `dist/stage-engine.js` without hardcoding any version or user path.
 * Search order:
 *   1. explicit `stageEnginePath` option
 *   2. `PI_3D_STAGE_ENGINE_PATH` env var
 *   3. Node package resolution (`@chengzhiyi/pi-3d/dist/stage-engine.js` or `node_modules`)
 *   4. `~/.pi/agent/pi-web/hosted/packages` (`dev-sources.json`, `installed.json`, or version scan)
 *   5. Sibling monorepo workspace fallback (`../3d/dist/stage-engine.js`)
 */
export async function resolveStageEnginePath({
  stageEnginePath,
  cwd = process.cwd(),
  homeDir = homedir(),
  env = process.env,
  packageRoot = PACKAGE_ROOT,
} = {}) {
  const candidates = [];

  if (typeof stageEnginePath === 'string' && stageEnginePath.trim()) {
    const abs = isAbsolute(stageEnginePath.trim()) ? resolve(stageEnginePath.trim()) : resolve(cwd, stageEnginePath.trim());
    if (await fileExists(abs)) return abs;
    throw Object.assign(new Error(`Explicit stageEnginePath does not exist: ${abs}`), {
      code: 'stage_engine_not_found',
      status: 404,
    });
  }

  if (typeof env?.PI_3D_STAGE_ENGINE_PATH === 'string' && env.PI_3D_STAGE_ENGINE_PATH.trim()) {
    candidates.push(resolve(env.PI_3D_STAGE_ENGINE_PATH.trim()));
  }

  // Node module resolution from cwd & package root
  for (const base of [join(resolve(cwd), 'package.json'), join(resolve(packageRoot), 'package.json')]) {
    try {
      const req = createRequire(base);
      try {
        candidates.push(req.resolve('@chengzhiyi/pi-3d/dist/stage-engine.js'));
      } catch {
        const pkgJson = req.resolve('@chengzhiyi/pi-3d/package.json');
        candidates.push(join(dirname(pkgJson), 'dist', 'stage-engine.js'));
      }
    } catch {
      // Not resolvable from this base
    }
  }

  // Sibling workspace fallbacks (monorepo / local dev worktree layout — preferred over potentially stale global installs)
  candidates.push(
    resolve(packageRoot, '../3d/dist/stage-engine.js'),
    resolve(packageRoot, '../../3d/dist/stage-engine.js'),
    resolve(cwd, 'packages/3d/dist/stage-engine.js'),
    resolve(cwd, '../pi-extensions/packages/3d/dist/stage-engine.js'),
    resolve(cwd, 'node_modules/@chengzhiyi/pi-3d/dist/stage-engine.js'),
  );

  // Hosted pi-webapp packages directory (~/.pi/agent/pi-web/hosted/packages)
  const hostedRoot = join(homeDir, '.pi', 'agent', 'pi-web', 'hosted', 'packages');
  try {
    const devRaw = await readFile(join(hostedRoot, 'dev-sources.json'), 'utf8');
    const devParsed = JSON.parse(devRaw);
    const devEntries = Array.isArray(devParsed)
      ? devParsed
      : (devParsed?.sources && typeof devParsed.sources === 'object' ? Object.values(devParsed.sources) : Object.values(devParsed ?? {}));
    for (const entry of devEntries) {
      const dir = typeof entry === 'string' ? entry : (entry?.path ?? entry?.dir ?? entry?.root);
      if (typeof dir === 'string' && dir.trim()) {
        const p = join(dir.trim(), 'dist', 'stage-engine.js');
        candidates.push(p);
      }
    }
  } catch {
    // Optional dev-sources.json
  }

  try {
    const installedRaw = await readFile(join(hostedRoot, 'installed.json'), 'utf8');
    const installed = JSON.parse(installedRaw);
    const pi3dVersions = installed?.versions?.['@chengzhiyi/pi-3d'];
    if (Array.isArray(pi3dVersions)) {
      const sorted = [...pi3dVersions].sort((a, b) => {
        const ta = Date.parse(a?.installedAt ?? '') || 0;
        const tb = Date.parse(b?.installedAt ?? '') || 0;
        if (tb !== ta) return tb - ta;
        return String(b?.version ?? '').localeCompare(String(a?.version ?? ''), undefined, { numeric: true });
      });
      for (const entry of sorted) {
        if (typeof entry?.directory === 'string' && entry.directory.trim()) {
          candidates.push(join(hostedRoot, 'versions', entry.directory.trim(), 'dist', 'stage-engine.js'));
        }
      }
    }
  } catch {
    // Optional installed.json
  }

  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (await fileExists(candidate)) return candidate;
  }

  // Fallback scan of ~/.pi/agent/pi-web/hosted/packages/versions/*/*/dist/stage-engine.js
  try {
    const versionsDir = join(hostedRoot, 'versions');
    const buckets = await readdir(versionsDir, { withFileTypes: true });
    const discovered = [];
    for (const bucket of buckets) {
      if (!bucket.isDirectory()) continue;
      const subs = await readdir(join(versionsDir, bucket.name), { withFileTypes: true }).catch(() => []);
      for (const sub of subs) {
        if (!sub.isDirectory()) continue;
        const engineFile = join(versionsDir, bucket.name, sub.name, 'dist', 'stage-engine.js');
        if (await fileExists(engineFile)) {
          const info = await stat(engineFile);
          discovered.push({ path: engineFile, mtimeMs: info.mtimeMs });
        }
      }
    }
    discovered.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (discovered.length > 0) return discovered[0].path;
  } catch {
    // Hosted versions dir not present
  }

  throw Object.assign(
    new Error(
      'Could not locate @chengzhiyi/pi-3d dist/stage-engine.js. Build @chengzhiyi/pi-3d, install it in pi-webapp, or pass stageEnginePath / PI_3D_STAGE_ENGINE_PATH.',
    ),
    { code: 'stage_engine_not_found', status: 404 },
  );
}

/**
 * Resolves a Playwright Chromium launcher dynamically without adding runtime dependencies to @chengzhiyi/pi-video.
 */
export async function resolvePlaywrightChromium({
  chromium,
  playwrightModule,
  cwd = process.cwd(),
  homeDir = homedir(),
  packageRoot = PACKAGE_ROOT,
} = {}) {
  if (chromium && typeof chromium.launch === 'function') return chromium;
  if (playwrightModule?.chromium && typeof playwrightModule.chromium.launch === 'function') return playwrightModule.chromium;

  // 1. Direct ESM imports
  for (const modName of ['playwright', 'playwright-core', '@playwright/test']) {
    try {
      const mod = await import(modName);
      if (mod?.chromium?.launch) return mod.chromium;
      if (mod?.default?.chromium?.launch) return mod.default.chromium;
    } catch {
      // Not installed directly
    }
  }

  // 2. Require from cwd, package root, and sibling packages/3d
  const bases = [
    join(resolve(cwd), 'package.json'),
    join(resolve(packageRoot), 'package.json'),
    resolve(packageRoot, '../3d/package.json'),
    resolve(packageRoot, '../../package.json'),
  ];
  for (const base of bases) {
    try {
      const req = createRequire(base);
      for (const modName of ['playwright', 'playwright-core', '@playwright/test']) {
        try {
          const resolvedPath = req.resolve(modName);
          const mod = await import(pathToFileURL(resolvedPath).href);
          if (mod?.chromium?.launch) return mod.chromium;
          if (mod?.default?.chromium?.launch) return mod.default.chromium;
        } catch {
          // Try next
        }
      }
    } catch {
      // Base unreadable
    }
  }

  // 3. Hosted OpenFilm toolchain playwright-core (~/.pi/agent/pi-web/hosted/toolchains/openfilm/*/node_modules/playwright-core)
  try {
    const tcRoot = join(homeDir, '.pi', 'agent', 'pi-web', 'hosted', 'toolchains', 'openfilm');
    const entries = await readdir(tcRoot, { withFileTypes: true });
    const found = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'home' || entry.name.startsWith('.')) continue;
      const pwEntry = join(tcRoot, entry.name, 'node_modules', 'playwright-core', 'index.js');
      if (await fileExists(pwEntry)) {
        const info = await stat(pwEntry);
        found.push({ path: pwEntry, mtimeMs: info.mtimeMs });
      }
    }
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of found) {
      try {
        const mod = await import(pathToFileURL(item.path).href);
        if (mod?.chromium?.launch) return mod.chromium;
        if (mod?.default?.chromium?.launch) return mod.default.chromium;
      } catch {
        // Continue
      }
    }
  } catch {
    // OpenFilm toolchain not installed
  }

  throw Object.assign(
    new Error(
      'Playwright Chromium is not available. Install playwright / playwright-core (or prepare OpenFilm toolchain in pi-webapp) to render .pi3d scenes.',
    ),
    { code: 'playwright_not_found', status: 500 },
  );
}

const SYSTEM_CHROME_CANDIDATES_BY_PLATFORM = Object.freeze({
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  ],
  win32: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ],
  linux: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'],
});

/**
 * Launches Chromium preferring hardware Metal GPU on macOS with automatic SwiftShader fallback,
 * falling back to system Chrome/Chromium when Playwright's bundled binary is absent.
 */
export async function launchChromiumWithGpuFallback(chromium, {
  platform = process.platform,
  softwareGl = false,
  executablePath,
  env = process.env,
} = {}) {
  const attempts = [];
  if (!softwareGl && platform === 'darwin') {
    attempts.push({
      backend: 'metal',
      args: [
        '--use-gl=angle',
        '--use-angle=metal',
        '--ignore-gpu-blocklist',
        '--enable-webgl',
        '--enable-unsafe-swiftshader',
        '--no-sandbox',
      ],
    });
  }
  attempts.push({
    backend: 'swiftshader',
    args: [
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--disable-gpu-sandbox',
      '--no-sandbox',
    ],
  });

  const explicitExec = (typeof executablePath === 'string' && executablePath.trim())
    || (typeof env?.PI_VIDEO_CHROME_EXECUTABLE === 'string' && env.PI_VIDEO_CHROME_EXECUTABLE.trim())
    || (typeof env?.CHROME_PATH === 'string' && env.CHROME_PATH.trim())
    || null;

  const systemCandidates = SYSTEM_CHROME_CANDIDATES_BY_PLATFORM[platform] ?? SYSTEM_CHROME_CANDIDATES_BY_PLATFORM.linux;
  const existingSystemBins = [];
  if (!explicitExec) {
    for (const bin of systemCandidates) {
      if (await fileExists(bin)) existingSystemBins.push(bin);
    }
  }

  let lastError = null;
  const isMissingBinaryError = (err) => /executable doesn't exist|enoent|playwright install|cannot find/i.test(String(err?.message ?? err ?? ''));

  for (const attempt of attempts) {
    // 1. Default Playwright binary (or explicit override)
    try {
      const browser = await chromium.launch({
        headless: true,
        ...(explicitExec ? { executablePath: explicitExec } : {}),
        args: attempt.args,
      });
      return { browser, backend: attempt.backend };
    } catch (error) {
      lastError = error;
      if (explicitExec || !isMissingBinaryError(error)) continue;
    }

    // 2. System Chrome channel (when Playwright's bundled browser binary is absent)
    try {
      const browser = await chromium.launch({
        headless: true,
        channel: 'chrome',
        args: attempt.args,
      });
      return { browser, backend: attempt.backend };
    } catch (error) {
      lastError = error;
    }

    // 3. Known system Chrome / Chromium binary paths
    for (const bin of existingSystemBins) {
      try {
        const browser = await chromium.launch({
          headless: true,
          executablePath: bin,
          args: attempt.args,
        });
        return { browser, backend: attempt.backend };
      } catch (error) {
        lastError = error;
      }
    }
  }
  throw Object.assign(
    new Error(`Failed to launch headless Chromium (${lastError?.message ?? lastError})`),
    { code: 'browser_launch_failed', status: 500 },
  );
}

function buildRenderHarnessHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'self' blob: data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' blob: data:; font-src 'self' data:; object-src 'none'; base-uri 'self';">
<title>pi-video Scene3D Headless Renderer</title>
<style>
html, body { margin: 0; padding: 0; overflow: hidden; background: transparent; }
#pi3d-stage { position: relative; overflow: hidden; width: 100vw; height: 100vh; }
#pi3d-stage canvas { display: block; width: 100%; height: 100%; }
</style>
</head>
<body>
<div id="pi3d-stage"></div>
<script type="module">
import * as StageModule from "/__engine/stage-engine.js";

let activeEngine = null;
let activeSceneKey = null;

function resolveWorkspaceUrl(assetPath, sceneUrl) {
  const clean = String(assetPath ?? '').trim();
  if (!clean || clean.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(clean)) {
    throw new Error('Forbidden remote asset URL: ' + clean);
  }
  const origin = window.location.origin;
  const sceneBase = new URL('.', new URL(sceneUrl, origin)).href;
  const wsBase = new URL('/__ws/', origin).href;
  const candidates =
    clean.startsWith('./') || clean.startsWith('../')
      ? [new URL(clean, sceneBase)]
      : [new URL(clean.replace(/^\\/+/, ''), wsBase), new URL(clean, sceneBase)];
  return candidates.filter((u) => u.origin === origin && u.pathname.startsWith('/__ws/'));
}

function applyCameraOverride(sceneDoc, cameraId) {
  if (!cameraId || !sceneDoc || typeof sceneDoc !== 'object') return sceneDoc;
  const next = { ...sceneDoc, activeCameraId: cameraId };
  const cams = Array.isArray(sceneDoc.cameras) ? sceneDoc.cameras : [];
  const matched = cams.find((c) => c && (c.id === cameraId || c.name === cameraId));
  if (matched) {
    next.camera = {
      ...(sceneDoc.camera ?? {}),
      ...(matched.position ? { position: matched.position } : {}),
      ...(matched.target ? { target: matched.target } : {}),
      ...(matched.fov ? { fov: matched.fov } : {}),
    };
  }
  return next;
}

window.__piScene3d = {
  async loadShot(cfg) {
    const container = document.getElementById('pi3d-stage');
    container.style.width = cfg.width + 'px';
    container.style.height = cfg.height + 'px';
    const key = JSON.stringify([cfg.sceneUrl, cfg.cameraId || '', cfg.width, cfg.height, cfg.qualityPreset, cfg.supersample]);
    if (activeEngine && activeSceneKey === key) {
      return { reused: true };
    }
    if (activeEngine && typeof activeEngine.dispose === 'function') {
      try { activeEngine.dispose(); } catch {}
    }
    container.innerHTML = '';
    activeEngine = null;
    activeSceneKey = null;

    const res = await fetch(cfg.sceneUrl);
    if (!res.ok) throw new Error('Failed to fetch scene (' + res.status + '): ' + cfg.sceneUrl);
    const rawDoc = await res.json();
    const normalized = typeof StageModule.normalizeScene === 'function' ? StageModule.normalizeScene(rawDoc) : rawDoc;
    const withCam = applyCameraOverride(normalized, cfg.cameraId);
    const sceneDoc = {
      ...withCam,
      render: {
        ...(withCam?.render ?? {}),
        qualityPreset: cfg.qualityPreset ?? withCam?.render?.qualityPreset ?? 'cinema',
        supersample: cfg.supersample ?? withCam?.render?.supersample ?? 1,
      },
    };

    const readWorkspaceAsset = async (assetPath) => {
      const urls = resolveWorkspaceUrl(assetPath, cfg.sceneUrl);
      let lastStatus = 404;
      for (const u of urls) {
        const r = await fetch(u.href);
        if (r.ok) return r.arrayBuffer();
        lastStatus = r.status;
      }
      throw new Error('Failed to load workspace asset (' + lastStatus + '): ' + assetPath);
    };

    const EngineCtor = StageModule.Stage3DEngine ?? StageModule.StageEngine ?? StageModule.default;
    let engine = null;
    if (typeof StageModule.createHeadlessStageEngine === 'function') {
      engine = await StageModule.createHeadlessStageEngine(container, {
        width: cfg.width,
        height: cfg.height,
        qualityPreset: cfg.qualityPreset,
        scene: sceneDoc,
        workspaceAssetBase: '/__ws',
        sceneWorkspacePath: cfg.sceneRelPath,
        loadWorkspaceAsset: readWorkspaceAsset,
        loadWorkspaceGlb: readWorkspaceAsset,
        autoStartLoop: false,
      });
    } else if (typeof EngineCtor === 'function') {
      engine = new EngineCtor(container, {
        autoStartLoop: false,
        workspaceAssetBase: '/__ws',
        sceneWorkspacePath: cfg.sceneRelPath,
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
      if (cfg.cameraId && typeof engine.setActiveCamera === 'function') {
        engine.setActiveCamera(cfg.cameraId);
      }
    } else {
      throw new Error('stage-engine.js does not export Stage3DEngine');
    }

    if (typeof engine.waitReady === 'function') {
      await engine.waitReady();
    }
    activeEngine = engine;
    activeSceneKey = key;
    return { reused: false };
  },

  async renderFrame(cfg) {
    if (!activeEngine) throw new Error('No active shot loaded');
    const t = Math.max(0, Number(cfg.timeSec) || 0);
    let dataUrl = null;
    if (typeof activeEngine.renderDeterministicFrame === 'function') {
      const ret = activeEngine.renderDeterministicFrame(t, cfg.width, cfg.height, {
        hideGrid: true,
        qualityPreset: cfg.qualityPreset,
        supersample: cfg.supersample,
      });
      if (typeof ret === 'string' && ret.startsWith('data:image/png;base64,')) {
        dataUrl = ret;
      }
    } else if (typeof activeEngine.setTime === 'function') {
      activeEngine.setTime(t, true);
    }
    if (!dataUrl) {
      const canvas = document.querySelector('#pi3d-stage canvas');
      if (canvas && typeof canvas.toDataURL === 'function' && canvas.width === cfg.width && canvas.height === cfg.height) {
        try {
          const url = canvas.toDataURL('image/png');
          if (typeof url === 'string' && url.startsWith('data:image/png;base64,')) {
            dataUrl = url;
          }
        } catch {}
      }
    }
    return {
      ok: true,
      timeSec: t,
      ...(dataUrl ? { pngBase64: dataUrl.slice('data:image/png;base64,'.length) } : {}),
    };
  },
};
</script>
</body>
</html>
`;
}

/**
 * Starts an ephemeral 127.0.0.1:0 HTTP server strictly confined to `cwd` (for `/__ws/*`)
 * and `dirname(stageEnginePath)` (for `/__engine/*`).
 */
export async function startSceneAssetServer({ cwd, stageEnginePath }) {
  const realCwd = await realpath(resolve(cwd));
  const engineFileAbs = await realpath(resolve(stageEnginePath));
  const engineDir = dirname(engineFileAbs);
  const harnessHtml = buildRenderHarnessHtml();

  async function serveConfinedFile(res, allowedRoot, relSegments) {
    if (relSegments.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes('\0'))) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Forbidden path');
      return;
    }
    const target = resolve(allowedRoot, ...relSegments);
    const relCheck = relative(allowedRoot, target);
    if (relCheck === '..' || relCheck.startsWith(`..${sep}`) || isAbsolute(relCheck)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    let resolvedTarget;
    try {
      resolvedTarget = await realpath(target);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const realRel = relative(allowedRoot, resolvedTarget);
    if (realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Symlink escape forbidden');
      return;
    }
    const info = await stat(resolvedTarget).catch(() => null);
    if (!info || !info.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = extname(resolvedTarget).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME_TYPES[ext] ?? 'application/octet-stream',
      'content-length': String(info.size),
      'cache-control': 'no-store',
    });
    createReadStream(resolvedTarget).pipe(res);
  }

  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Method not allowed');
        return;
      }
      const rawReqUrl = String(req.url || '/');
      if (/(?:^|[\\/])\.\.(?:[\\/]|$)|%2e%2e|%252e%252e|\0|%00/i.test(rawReqUrl)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden path');
        return;
      }
      const parsedUrl = new URL(rawReqUrl, 'http://127.0.0.1');
      const rawPath = parsedUrl.pathname;

      if (rawPath === '/__harness/render.html') {
        const body = Buffer.from(harnessHtml, 'utf8');
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(body.length),
          'cache-control': 'no-store',
        });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }

      if (rawPath === '/__engine/stage-engine.js') {
        const info = await stat(engineFileAbs);
        res.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'content-length': String(info.size),
          'cache-control': 'no-store',
        });
        if (req.method === 'HEAD') res.end();
        else createReadStream(engineFileAbs).pipe(res);
        return;
      }

      if (rawPath.startsWith('/__engine/')) {
        const decoded = decodeURIComponent(rawPath.slice('/__engine/'.length));
        await serveConfinedFile(res, engineDir, decoded.split('/').filter(Boolean));
        return;
      }

      if (rawPath.startsWith('/__ws/')) {
        const decoded = decodeURIComponent(rawPath.slice('/__ws/'.length));
        await serveConfinedFile(res, realCwd, decoded.split('/').filter(Boolean));
        return;
      }

      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(String(error?.message ?? error));
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const origin = `http://127.0.0.1:${port}`;

  return {
    origin,
    port,
    harnessUrl: `${origin}/__harness/render.html`,
    close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
  };
}

function collectReferencedAssetPaths(node, acc = new Set()) {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const item of node) collectReferencedAssetPaths(item, acc);
    return acc;
  }
  const ASSET_KEY_RE = /(?:url|path|src|file|glb|hdr|texture|map)$/i;
  for (const [k, v] of Object.entries(node)) {
    if (typeof v === 'string' && v.trim() && ASSET_KEY_RE.test(k)) {
      const s = v.trim();
      if (!/^[a-z][a-z0-9+.-]*:/i.test(s) && !s.startsWith('//') && /\.[a-z0-9]{2,5}$/i.test(s)) {
        acc.add(s);
      }
    } else if (v && typeof v === 'object') {
      collectReferencedAssetPaths(v, acc);
    }
  }
  return acc;
}

async function computeAssetFingerprints(sceneDoc, sceneAbsPath, cwdAbs) {
  const refs = [...collectReferencedAssetPaths(sceneDoc)].sort();
  const fingerprints = [];
  const sceneDir = dirname(sceneAbsPath);
  for (const ref of refs) {
    const candidates = ref.startsWith('./') || ref.startsWith('../')
      ? [resolve(sceneDir, ref)]
      : [resolve(cwdAbs, ref), resolve(sceneDir, ref)];
    for (const c of candidates) {
      const rel = relative(cwdAbs, c);
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
      const info = await stat(c).catch(() => null);
      if (info && info.isFile()) {
        fingerprints.push(`${ref}:${info.size}:${Math.trunc(info.mtimeMs)}`);
        break;
      }
    }
  }
  return fingerprints;
}

/**
 * Computes a deterministic content-addressed cache key for a single shot.
 * Changing 1 shot's .pi3d, assets, camera, time range, or render settings only invalidates that shot!
 */
export async function computeShotCacheKey({
  shot,
  sceneRawText,
  sceneDoc,
  sceneAbsPath,
  cwdAbs,
  engineFingerprint,
  width,
  height,
  fps,
}) {
  const assetFingerprints = await computeAssetFingerprints(sceneDoc, sceneAbsPath, cwdAbs);
  const payload = JSON.stringify({
    v: 1,
    sceneHash: sha256Hex(sceneRawText),
    assetFingerprints,
    engineFingerprint,
    startSec: round4(shot.startSec),
    endSec: round4(shot.endSec),
    cameraId: shot.cameraId ?? null,
    width,
    height,
    fps,
    qualityPreset: shot.qualityPreset,
    supersample: shot.supersample,
  });
  return sha256Hex(payload).slice(0, 24);
}

/**
 * Loads and normalizes either a single `.pi3d` scene or a `.pivideo.json` multi-shot manifest.
 */
export async function loadRenderTimeline({
  cwd,
  folder,
  scenePath,
  framesManifestPath,
  expectedManifestSha256,
  manifestPath,
  shots: inlineShots,
  shotIds,
  width,
  height,
  fps,
  qualityPreset,
  supersample,
  audioPath,
  subtitlesPath,
  outputPath,
  startSec,
  endSec,
  cameraId,
}) {
  const cwdAbs = resolve(cwd);
  const baseDir = folder ? resolve(cwdAbs, folder) : cwdAbs;
  assertInsideRoot(cwdAbs, baseDir, 'folder');

  const resolveRel = (raw, label, base = baseDir) => {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw Object.assign(new Error(`${label} must be a non-empty path`), { code: 'invalid_input', status: 400 });
    }
    const candidate = isAbsolute(raw.trim()) ? resolve(raw.trim()) : resolve(base, raw.trim());
    const rel = assertInsideRoot(cwdAbs, candidate, label);
    return { absolute: candidate, relative: rel };
  };

  const hasTopFramesManifest = typeof framesManifestPath === 'string' && framesManifestPath.trim().length > 0;
  if (
    hasTopFramesManifest &&
    ((typeof scenePath === 'string' && scenePath.trim()) ||
      (typeof manifestPath === 'string' && manifestPath.trim()) ||
      (Array.isArray(inlineShots) && inlineShots.length > 0))
  ) {
    throw Object.assign(
      new Error('framesManifestPath is mutually exclusive with scenePath, manifestPath, and shots'),
      { code: 'invalid_input', status: 400 },
    );
  }

  let manifestDoc = null;
  let manifestBaseDir = baseDir;
  const effectiveManifestRaw = manifestPath ?? (typeof scenePath === 'string' && /\.pivideo\.json$/i.test(scenePath.trim()) ? scenePath : null);

  if (effectiveManifestRaw) {
    const mRes = resolveRel(effectiveManifestRaw, 'manifestPath');
    const raw = await readFile(mRes.absolute, 'utf8');
    manifestDoc = JSON.parse(raw);
    manifestBaseDir = dirname(mRes.absolute);
  }

  const explicitWidth = width ?? manifestDoc?.width;
  const explicitHeight = height ?? manifestDoc?.height;
  const explicitFps = fps ?? manifestDoc?.fps;
  let outWidth = explicitWidth !== undefined ? Math.max(64, Math.round(Number(explicitWidth) / 2) * 2) : null;
  let outHeight = explicitHeight !== undefined ? Math.max(64, Math.round(Number(explicitHeight) / 2) * 2) : null;
  let outFps = explicitFps !== undefined ? clamp(Number(explicitFps) || 30, 1, 120) : null;
  const defaultQuality = normalizeQualityPreset(qualityPreset ?? manifestDoc?.qualityPreset ?? 'cinema');
  const defaultSupersample = normalizeSupersample(supersample ?? manifestDoc?.supersample ?? 1);

  const rawShots = hasTopFramesManifest
    ? [{ shotId: 'shot-01', framesManifestPath: framesManifestPath.trim(), expectedManifestSha256 }]
    : Array.isArray(inlineShots) && inlineShots.length > 0
      ? inlineShots
      : Array.isArray(manifestDoc?.shots) && manifestDoc.shots.length > 0
        ? manifestDoc.shots
        : (typeof scenePath === 'string' && scenePath.trim() && !effectiveManifestRaw
            ? [{ shotId: 'shot-01', scenePath, startSec, endSec, cameraId }]
            : null);

  if (!rawShots || rawShots.length === 0) {
    throw Object.assign(
      new Error('Provide a .pi3d scenePath, a framesManifestPath, a .pivideo.json manifestPath, or a non-empty shots array'),
      { code: 'invalid_input', status: 400 },
    );
  }

  const shotFilter = Array.isArray(shotIds) && shotIds.length > 0 ? new Set(shotIds.map(String)) : null;
  const normalizedShots = [];

  for (let i = 0; i < rawShots.length; i++) {
    const raw = rawShots[i] ?? {};
    const shotId = String(raw.shotId ?? raw.id ?? `shot-${String(i + 1).padStart(2, '0')}`);
    if (shotFilter && !shotFilter.has(shotId)) continue;

    const hasShotFramesManifest = typeof raw.framesManifestPath === 'string' && raw.framesManifestPath.trim().length > 0;
    const hasShotScenePath = typeof raw.scenePath === 'string' && raw.scenePath.trim().length > 0;
    if (hasShotFramesManifest && hasShotScenePath) {
      throw Object.assign(
        new Error(`Shot "${shotId}" cannot specify both scenePath and framesManifestPath`),
        { code: 'invalid_input', status: 400 },
      );
    }

    if (hasShotFramesManifest) {
      const verified = await loadVerifiedFrameSequenceManifest({
        cwdAbs,
        baseDirAbs: manifestDoc ? manifestBaseDir : baseDir,
        manifestPath: raw.framesManifestPath.trim(),
        expectedManifestSha256: raw.expectedManifestSha256 ?? raw.manifestSha256 ?? null,
        requireOpaque: true,
      });
      const m = verified.manifest;
      if (outWidth === null) outWidth = m.width;
      if (outHeight === null) outHeight = m.height;
      if (outFps === null) outFps = m.fps;

      if (m.width !== outWidth) {
        throw Object.assign(
          new Error(`Shot "${shotId}" width mismatch: manifest has width=${m.width}, timeline requires width=${outWidth}`),
          { code: 'timeline_mismatch', status: 400 },
        );
      }
      if (m.height !== outHeight) {
        throw Object.assign(
          new Error(`Shot "${shotId}" height mismatch: manifest has height=${m.height}, timeline requires height=${outHeight}`),
          { code: 'timeline_mismatch', status: 400 },
        );
      }
      if (m.fps !== outFps) {
        throw Object.assign(
          new Error(`Shot "${shotId}" fps mismatch: manifest has fps=${m.fps}, timeline requires fps=${outFps}`),
          { code: 'timeline_mismatch', status: 400 },
        );
      }

      const frameCount = m.endExclusive - m.firstFrame;
      const durationSec = round4(frameCount / m.fps);
      normalizedShots.push({
        kind: 'framesManifest',
        shotId: raw.shotId ? shotId : m.shotId || shotId,
        framesManifestAbsPath: verified.manifestAbs,
        framesManifestRelPath: verified.manifestRel,
        manifestSha256: verified.manifestSha256,
        renderKey: m.renderKey,
        colorSpace: m.colorSpace,
        viewTransform: m.viewTransform,
        firstFrame: m.firstFrame,
        endExclusive: m.endExclusive,
        startSec: 0,
        endSec: durationSec,
        durationSec,
        frameCount,
        verifiedFrames: verified.frames,
      });
      continue;
    }

    // Standard Three.js `.pi3d` shot
    if (outWidth === null) outWidth = 1920;
    if (outHeight === null) outHeight = 1080;
    if (outFps === null) outFps = 30;

    let sceneRes;
    try {
      sceneRes = resolveRel(raw.scenePath, `shots[${i}].scenePath`, manifestDoc ? manifestBaseDir : baseDir);
      if (!(await fileExists(sceneRes.absolute))) {
        const alt = resolveRel(raw.scenePath, `shots[${i}].scenePath`, cwdAbs);
        if (await fileExists(alt.absolute)) sceneRes = alt;
      }
    } catch (error) {
      throw error;
    }

    const sceneRawText = await readFile(sceneRes.absolute, 'utf8');
    const sceneDoc = JSON.parse(sceneRawText);
    const sceneDuration = Number(sceneDoc?.timeline?.duration ?? sceneDoc?.duration ?? 5);
    const sStart = Math.max(0, Number.isFinite(Number(raw.startSec)) ? Number(raw.startSec) : 0);
    const sEnd = Number.isFinite(Number(raw.endSec))
      ? Number(raw.endSec)
      : Math.max(sStart + 1 / outFps, Number.isFinite(sceneDuration) && sceneDuration > sStart ? sceneDuration : sStart + 5);

    if (sEnd <= sStart) {
      throw Object.assign(new Error(`Shot "${shotId}" endSec (${sEnd}) must exceed startSec (${sStart})`), {
        code: 'invalid_input',
        status: 400,
      });
    }

    const durationSec = round4(sEnd - sStart);
    const frameCount = Math.max(1, Math.round(durationSec * outFps));

    normalizedShots.push({
      kind: 'scene3d',
      shotId,
      sceneAbsPath: sceneRes.absolute,
      sceneRelPath: sceneRes.relative,
      sceneRawText,
      sceneDoc,
      startSec: round4(sStart),
      endSec: round4(sEnd),
      durationSec,
      frameCount,
      cameraId: typeof raw.cameraId === 'string' && raw.cameraId.trim() ? raw.cameraId.trim() : null,
      qualityPreset: normalizeQualityPreset(raw.qualityPreset ?? defaultQuality),
      supersample: normalizeSupersample(raw.supersample ?? defaultSupersample),
    });
  }

  if (outWidth === null) outWidth = 1920;
  if (outHeight === null) outHeight = 1080;
  if (outFps === null) outFps = 30;

  if (normalizedShots.length === 0) {
    throw Object.assign(new Error('No shots matched the requested shotIds filter'), { code: 'invalid_input', status: 400 });
  }

  const resolveOptionalMedia = async (val, manifestVal, label) => {
    const raw = val ?? manifestVal;
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const primaryBase = val !== undefined ? baseDir : manifestBaseDir;
    const primary = resolveRel(raw, label, primaryBase);
    if (await fileExists(primary.absolute)) return primary;
    const alt = resolveRel(raw, label, cwdAbs);
    return alt;
  };

  const resolvedAudio = await resolveOptionalMedia(audioPath, manifestDoc?.audioPath, 'audioPath');
  const resolvedSubs = await resolveOptionalMedia(subtitlesPath, manifestDoc?.subtitlesPath, 'subtitlesPath');

  const rawOut = outputPath ?? manifestDoc?.outputPath ?? (folder ? join(folder, 'render.mp4') : 'render.mp4');
  const resolvedOutput = resolveRel(rawOut, 'outputPath', outputPath !== undefined ? baseDir : manifestBaseDir);

  return {
    cwdAbs,
    baseDir,
    width: outWidth,
    height: outHeight,
    fps: outFps,
    qualityPreset: defaultQuality,
    supersample: defaultSupersample,
    shots: normalizedShots,
    audio: resolvedAudio,
    subtitles: resolvedSubs,
    output: resolvedOutput,
    totalFrames: normalizedShots.reduce((s, sh) => s + sh.frameCount, 0),
    totalDurationSec: round4(normalizedShots.reduce((s, sh) => s + sh.durationSec, 0)),
  };
}

function escapeFfmpegFilterPath(filePath) {
  return String(filePath)
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

function escapeFfconcatPath(filePath) {
  return String(filePath).replace(/'/g, "'\\''");
}

/**
 * Pure builder for FFmpeg concat-demuxer MP4 encoding arguments with hardware H.264,
 * bt709 color tags, optional subtitle burn-in (.ass/.vtt/.srt), and audio muxing.
 */
export async function buildScene3dEncodeArgs({
  concatListPath,
  outputPath,
  fps = 30,
  totalDurationSec,
  audioPath = null,
  subtitlesPath = null,
  crf = 18,
  preset = 'medium',
  bitrate,
  preferHardware = true,
  ffmpegBin = 'ffmpeg',
  availableEncoders,
  platform = process.platform,
  sourceColorSpace = 'srgb',
  strictColorConversion = false,
  colorFilter,
}) {
  const enc = await resolveH264EncoderArgs({
    preferHardware,
    crf,
    bt709: true,
    preset,
    bitrate,
    ffmpegBin,
    platform,
    availableEncoders,
  });

  const resolvedColorFilter = colorFilter ?? (await probeColorSpaceFilter(ffmpegBin));
  const args = [
    '-hide_banner',
    '-y',
    '-f', 'concat',
    '-safe', '0',
    '-i', concatListPath,
  ];

  if (audioPath) {
    args.push('-i', audioPath);
  }

  const vfFilters = [`fps=${fps}`];
  if (subtitlesPath) {
    const escaped = escapeFfmpegFilterPath(subtitlesPath);
    if (/\.ass$/i.test(subtitlesPath)) {
      vfFilters.push(`ass='${escaped}'`);
    } else {
      vfFilters.push(`subtitles='${escaped}'`);
    }
  }

  if (sourceColorSpace === 'srgb') {
    if (resolvedColorFilter === 'zscale') {
      // Exact sRGB (IEC 61966-2-1) -> BT.709 transfer function + matrix + full->limited range conversion
      vfFilters.push('zscale=pin=bt709:tin=iec61966-2-1:min=gbr:rin=full:p=bt709:t=bt709:m=bt709:r=limited');
    } else if (resolvedColorFilter === 'colorspace') {
      vfFilters.push('colorspace=all=bt709:iall=bt709:itrc=srgb:irange=pc:range=tv');
    } else if (strictColorConversion) {
      throw Object.assign(
        new Error('FFmpeg lacks both zscale (libzimg) and colorspace filters required for exact sRGB -> BT.709 limited TRC conversion'),
        { code: 'missing_color_filter', status: 500 },
      );
    } else {
      vfFilters.push('scale=out_color_matrix=bt709:out_range=tv');
    }
  } else {
    vfFilters.push('scale=out_color_matrix=bt709:out_range=tv');
  }

  vfFilters.push(
    'format=yuv420p',
    'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
  );

  args.push('-vf', vfFilters.join(','));
  args.push('-map', '0:v:0');
  if (audioPath) {
    args.push('-map', '1:a:0');
  }

  args.push(...enc.args);

  if (audioPath) {
    args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2');
    if (Number.isFinite(Number(totalDurationSec)) && Number(totalDurationSec) > 0) {
      args.push('-t', String(round4(Number(totalDurationSec))));
    } else {
      args.push('-shortest');
    }
  }

  args.push(outputPath);

  return {
    args,
    encoder: enc.encoder,
    hardware: enc.hardware,
    colorFilter: resolvedColorFilter,
  };
}

function runSpawnWithAbort(bin, args, { signal } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    if (signal?.aborted) {
      rejectRun(Object.assign(new Error('Render job cancelled'), { code: 'cancelled', status: 499 }));
      return;
    }
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 32768) stderr = stderr.slice(-16384);
    });
    const onAbort = () => {
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1500).unref();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      rejectRun(err);
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        rejectRun(Object.assign(new Error('Render job cancelled'), { code: 'cancelled', status: 499 }));
        return;
      }
      if (code === 0) {
        resolveRun({ stderr });
      } else {
        rejectRun(Object.assign(new Error(`FFmpeg exited with code ${code}: ${stderr.slice(-1200)}`), {
          code: 'ffmpeg_encode_failed',
          status: 500,
          stderr,
        }));
      }
    });
  });
}

function checkAborted(signal) {
  if (signal?.aborted) {
    throw Object.assign(new Error('Render job cancelled'), { code: 'cancelled', status: 499 });
  }
}

/**
 * Executes a zero-glue `.pi3d` or `.pivideo.json` render (`mode: 'preview' | 'render'`).
 * Supports multi-worker Playwright rendering (1..8 workers), per-shot/per-frame content-hash caching,
 * crash-safe atomic resume, cancellation via AbortSignal, and hardware H.264 MP4 output.
 */
export async function renderScene3d(options) {
  const mode = options?.mode === 'preview' ? 'preview' : 'render';
  const resume = options?.resume !== false;
  const signal = options?.signal ?? null;
  const onProgress = typeof options?.onProgress === 'function' ? options.onProgress : null;
  const ffmpegBin = options?.ffmpegBin ?? 'ffmpeg';

  checkAborted(signal);

  const timeline = await loadRenderTimeline(options);
  const { cwdAbs, baseDir, width, height, fps, shots } = timeline;

  const cacheDirRel = options?.cacheDir ?? (options?.folder ? join(options.folder, DEFAULT_RENDER_CACHE_DIR) : DEFAULT_RENDER_CACHE_DIR);
  const cacheRootAbs = resolve(cwdAbs, cacheDirRel);
  assertInsideRoot(cwdAbs, cacheRootAbs, 'cacheDir');

  // Dispatch BEFORE resolving Three.js stage-engine or launching Chromium:
  // projects composed solely of verified `framesManifestPath` shots never require a browser.
  const hasScene3dShots = shots.some((s) => s.kind !== 'framesManifest');
  const hasFramesManifestShots = shots.some((s) => s.kind === 'framesManifest');
  let stageEnginePath = null;
  let engineFingerprint = 'frames-manifest';
  if (hasScene3dShots) {
    stageEnginePath = await resolveStageEnginePath({
      stageEnginePath: options?.stageEnginePath,
      cwd: cwdAbs,
      homeDir: options?.homeDir,
      env: options?.env,
    });
    const engineStat = await stat(stageEnginePath);
    engineFingerprint = `${engineStat.size}:${Math.trunc(engineStat.mtimeMs)}`;
  }

  // Compute content-addressed cache keys / verified frame lists for every shot
  const shotPlans = [];
  for (const shot of shots) {
    if (shot.kind === 'framesManifest') {
      const frames = [];
      if (mode === 'preview') {
        const requestedTimes = Array.isArray(options?.times) && options.times.length > 0
          ? options.times.map((t) => clamp(Number(t) || 0, 0, Math.max(0, shot.durationSec - 1 / fps)))
          : [round4(shot.durationSec * 0.5)];
        for (let idx = 0; idx < requestedTimes.length; idx++) {
          const fIdx = clamp(Math.round(requestedTimes[idx] * fps), 0, shot.verifiedFrames.length - 1);
          const item = shot.verifiedFrames[fIdx];
          frames.push({ shotId: shot.shotId, frameIndex: fIdx, timeSec: round4(fIdx / fps), framePath: item.framePath, preVerified: true });
        }
      } else {
        for (let idx = 0; idx < shot.verifiedFrames.length; idx++) {
          const item = shot.verifiedFrames[idx];
          frames.push({ shotId: shot.shotId, frameIndex: idx, timeSec: round4(idx / fps), framePath: item.framePath, preVerified: true });
        }
      }
      shotPlans.push({
        shot,
        cacheKey: shot.renderKey,
        shotCacheDir: null,
        frames,
      });
      continue;
    }

    const cacheKey = await computeShotCacheKey({
      shot,
      sceneRawText: shot.sceneRawText,
      sceneDoc: shot.sceneDoc,
      sceneAbsPath: shot.sceneAbsPath,
      cwdAbs,
      engineFingerprint,
      width,
      height,
      fps,
    });
    const shotCacheDir = join(cacheRootAbs, 'shots', cacheKey);
    await mkdir(shotCacheDir, { recursive: true });

    const frames = [];
    if (mode === 'preview') {
      const requestedTimes = Array.isArray(options?.times) && options.times.length > 0
        ? options.times.map((t) => clamp(Number(t) || 0, shot.startSec, shot.endSec))
        : [round4(shot.startSec + shot.durationSec * 0.5)];
      for (let idx = 0; idx < requestedTimes.length; idx++) {
        const timeSec = round4(requestedTimes[idx]);
        const tHash = sha256Hex(`${timeSec}`).slice(0, 8);
        const framePath = join(shotCacheDir, `preview_${String(idx).padStart(3, '0')}_${tHash}.png`);
        frames.push({ shotId: shot.shotId, frameIndex: idx, timeSec, framePath });
      }
    } else {
      for (let f = 0; f < shot.frameCount; f++) {
        const timeSec = round4(Math.min(shot.endSec, shot.startSec + f / fps));
        const framePath = join(shotCacheDir, `frame_${String(f).padStart(6, '0')}.png`);
        frames.push({ shotId: shot.shotId, frameIndex: f, timeSec, framePath });
      }
    }

    shotPlans.push({
      shot,
      cacheKey,
      shotCacheDir,
      frames,
    });
  }

  // Partition into cache hits vs frames requiring rendering
  const allFrames = [];
  const pendingFrames = [];
  let cacheHits = 0;

  for (const plan of shotPlans) {
    for (const frame of plan.frames) {
      checkAborted(signal);
      allFrames.push({ ...frame, plan });
      if (frame.preVerified) {
        cacheHits++;
      } else if (resume && (await isValidCachedPng(frame.framePath))) {
        cacheHits++;
      } else {
        pendingFrames.push({ ...frame, plan });
      }
    }
  }

  const totalFrames = allFrames.length;
  let completedFrames = cacheHits;
  let cacheMisses = 0;
  let gpuBackend = !hasScene3dShots ? 'frames-manifest' : 'cached';

  onProgress?.({
    phase: pendingFrames.length > 0 ? 'rendering' : 'encoding',
    completedFrames,
    totalFrames,
    cacheHits,
    cacheMisses,
    progress: `${completedFrames}/${totalFrames} frames (${cacheHits} cached)`,
  });

  if (pendingFrames.length > 0) {
    const defaultWorkers = clamp(Math.min(4, cpus().length || 2), MIN_RENDER_WORKERS, MAX_RENDER_WORKERS);
    const workers = clamp(Math.floor(Number(options?.workers ?? defaultWorkers) || defaultWorkers), MIN_RENDER_WORKERS, MAX_RENDER_WORKERS);

    const server = await startSceneAssetServer({ cwd: cwdAbs, stageEnginePath });
    let browser = null;
    try {
      if (typeof options?.renderFrameOverride === 'function') {
        // Test/headless fast-path without launching Chromium when caller supplies a custom renderer
        gpuBackend = 'override';
        let cursor = 0;
        let firstError = null;
        const poolSize = Math.min(workers, pendingFrames.length);
        const runWorker = async () => {
          for (;;) {
            if (firstError || signal?.aborted) return;
            const i = cursor++;
            if (i >= pendingFrames.length) return;
            const task = pendingFrames[i];
            try {
              const pngBuf = await options.renderFrameOverride({
                shot: task.plan.shot,
                timeSec: task.timeSec,
                frameIndex: task.frameIndex,
                width,
                height,
                harnessUrl: server.harnessUrl,
                origin: server.origin,
                sceneUrl: `${server.origin}/__ws/${task.plan.shot.sceneRelPath}`,
              });
              if (!isValidPngBuffer(pngBuf)) {
                throw Object.assign(new Error(`Rendered frame ${task.frameIndex} is not a valid PNG`), { code: 'invalid_frame_png', status: 500 });
              }
              await writeAtomicBuffer(task.framePath, pngBuf);
              cacheMisses++;
              completedFrames++;
              onProgress?.({
                phase: 'rendering',
                completedFrames,
                totalFrames,
                cacheHits,
                cacheMisses,
                currentShotId: task.shotId,
                progress: `${completedFrames}/${totalFrames} frames (${cacheHits} cached)`,
              });
            } catch (error) {
              if (!firstError) firstError = error;
              return;
            }
          }
        };
        await Promise.all(Array.from({ length: poolSize }, () => runWorker()));
        checkAborted(signal);
        if (firstError) throw firstError;
      } else {
        const chromium = await resolvePlaywrightChromium({
          chromium: options?.chromium,
          playwrightModule: options?.playwrightModule,
          cwd: cwdAbs,
          homeDir: options?.homeDir,
        });
        const launched = await launchChromiumWithGpuFallback(chromium, {
          softwareGl: Boolean(options?.softwareGl),
          executablePath: options?.executablePath,
        });
        browser = launched.browser;
        gpuBackend = launched.backend;

        // Group pending frames by shot so each worker minimizes scene reloads
        const poolSize = Math.min(workers, pendingFrames.length);
        let cursor = 0;
        let firstError = null;

        const runBrowserWorker = async () => {
          const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
          const page = await context.newPage();
          try {
            await page.goto(server.harnessUrl, { waitUntil: 'load', timeout: 30_000 });
            for (;;) {
              if (firstError || signal?.aborted) return;
              const i = cursor++;
              if (i >= pendingFrames.length) return;
              const task = pendingFrames[i];
              const shot = task.plan.shot;
              try {
                const sceneUrl = `/__ws/${shot.sceneRelPath.split('/').map(encodeURIComponent).join('/')}`;
                await page.evaluate(
                  (cfg) => window.__piScene3d.loadShot(cfg),
                  {
                    sceneUrl,
                    sceneRelPath: shot.sceneRelPath,
                    cameraId: shot.cameraId,
                    width,
                    height,
                    qualityPreset: shot.qualityPreset,
                    supersample: shot.supersample,
                  },
                );
                checkAborted(signal);
                const frameRes = await page.evaluate(
                  (cfg) => window.__piScene3d.renderFrame(cfg),
                  {
                    timeSec: task.timeSec,
                    width,
                    height,
                    qualityPreset: shot.qualityPreset,
                    supersample: shot.supersample,
                  },
                );
                const pngBuf = typeof frameRes?.pngBase64 === 'string' && frameRes.pngBase64.length > 64
                  ? Buffer.from(frameRes.pngBase64, 'base64')
                  : await page.screenshot({ type: 'png', clip: { x: 0, y: 0, width, height }, animations: 'disabled', timeout: 60_000 });
                if (!isValidPngBuffer(pngBuf)) {
                  throw Object.assign(new Error(`Captured invalid PNG at shot ${shot.shotId} frame ${task.frameIndex}`), {
                    code: 'invalid_frame_png',
                    status: 500,
                  });
                }
                await writeAtomicBuffer(task.framePath, pngBuf);
                cacheMisses++;
                completedFrames++;
                onProgress?.({
                  phase: 'rendering',
                  completedFrames,
                  totalFrames,
                  cacheHits,
                  cacheMisses,
                  currentShotId: task.shotId,
                  progress: `${completedFrames}/${totalFrames} frames (${cacheHits} cached)`,
                });
              } catch (error) {
                if (!firstError) firstError = error;
                return;
              }
            }
          } finally {
            await page.close().catch(() => {});
            await context.close().catch(() => {});
          }
        };

        await Promise.all(Array.from({ length: poolSize }, () => runBrowserWorker()));
        checkAborted(signal);
        if (firstError) throw firstError;
      }
    } finally {
      if (browser) await browser.close().catch(() => {});
      await server.close().catch(() => {});
    }
  }

  // Preview mode: return rendered PNGs (with base64 payloads for tool.images inspection)
  if (mode === 'preview') {
    const previews = [];
    for (const item of allFrames) {
      const buf = await readFile(item.framePath);
      previews.push({
        shotId: item.shotId,
        timeSec: item.timeSec,
        path: relative(cwdAbs, item.framePath).split(sep).join('/'),
        mimeType: 'image/png',
        bytes: buf.length,
        data: buf.toString('base64'),
      });
    }
    return {
      mode: 'preview',
      width,
      height,
      fps,
      gpuBackend,
      totalFrames,
      cacheHits,
      cacheMisses,
      shots: shotPlans.map((p) => ({
        shotId: p.shot.shotId,
        scenePath: p.shot.sceneRelPath,
        cacheKey: p.cacheKey,
        frameCount: p.frames.length,
      })),
      previews,
    };
  }

  // Render mode: write ffconcat demuxer manifest & encode MP4 atomically
  checkAborted(signal);
  onProgress?.({
    phase: 'encoding',
    completedFrames,
    totalFrames,
    cacheHits,
    cacheMisses,
    progress: `Encoding ${totalFrames} frames to MP4`,
  });

  const runHash = sha256Hex(
    JSON.stringify([
      shotPlans.map((p) => p.cacheKey),
      width,
      height,
      fps,
      timeline.audio?.relative ?? null,
      timeline.subtitles?.relative ?? null,
    ]),
  ).slice(0, 16);
  const runDir = join(cacheRootAbs, 'runs', runHash);
  await mkdir(runDir, { recursive: true });

  const frameDur = (1 / fps).toFixed(9);
  const concatLines = ['ffconcat version 1.0'];
  for (const item of allFrames) {
    concatLines.push(`file '${escapeFfconcatPath(item.framePath)}'`);
    concatLines.push(`duration ${frameDur}`);
  }
  if (allFrames.length > 0) {
    // Repeat final frame per FFmpeg concat demuxer spec so final duration is honored
    concatLines.push(`file '${escapeFfconcatPath(allFrames.at(-1).framePath)}'`);
  }
  const concatListPath = join(runDir, 'frames.ffconcat');
  await writeAtomicText(concatListPath, `${concatLines.join('\n')}\n`);

  const outputAbs = timeline.output.absolute;
  await mkdir(dirname(outputAbs), { recursive: true });
  const partOutAbs = `${outputAbs}.${process.pid}.${randomBytes(4).toString('hex')}.part.mp4`;

  const encodePlan = await buildScene3dEncodeArgs({
    concatListPath,
    outputPath: partOutAbs,
    fps,
    totalDurationSec: timeline.totalDurationSec,
    audioPath: timeline.audio?.absolute ?? null,
    subtitlesPath: timeline.subtitles?.absolute ?? null,
    crf: options?.crf ?? 18,
    preset: options?.preset ?? 'medium',
    bitrate: options?.bitrate,
    preferHardware: options?.preferHardware !== false,
    ffmpegBin,
    availableEncoders: options?.availableEncoders,
    sourceColorSpace: shots.find((s) => s.colorSpace)?.colorSpace ?? 'srgb',
    strictColorConversion: hasFramesManifestShots,
    colorFilter: options?.colorFilter,
  });

  try {
    await runSpawnWithAbort(ffmpegBin, encodePlan.args, { signal });
    const outStat = await stat(partOutAbs);
    if (outStat.size < 256) {
      throw Object.assign(new Error(`Encoded MP4 is unexpectedly small (${outStat.size} bytes)`), {
        code: 'invalid_mp4_output',
        status: 500,
      });
    }
    await rename(partOutAbs, outputAbs);
  } catch (error) {
    await rm(partOutAbs, { force: true }).catch(() => {});
    throw error;
  }

  return {
    mode: 'render',
    outputPath: timeline.output.relative,
    width,
    height,
    fps,
    durationSec: timeline.totalDurationSec,
    totalFrames,
    cacheHits,
    cacheMisses,
    gpuBackend,
    encoder: encodePlan.encoder,
    hardware: encodePlan.hardware,
    colorFilter: encodePlan.colorFilter,
    audioPath: timeline.audio?.relative ?? null,
    subtitlesPath: timeline.subtitles?.relative ?? null,
    shots: shotPlans.map((p) => ({
      shotId: p.shot.shotId,
      kind: p.shot.kind ?? 'scene3d',
      ...(p.shot.sceneRelPath ? { scenePath: p.shot.sceneRelPath } : {}),
      ...(p.shot.framesManifestRelPath ? { framesManifestPath: p.shot.framesManifestRelPath } : {}),
      cacheKey: p.cacheKey,
      startSec: p.shot.startSec,
      endSec: p.shot.endSec,
      frameCount: p.frames.length,
    })),
    files: [timeline.output.relative],
  };
}

/**
 * In-memory + persisted (.film/jobs/<jobId>.json) background render job manager with progress & cancellation.
 */
export function createScene3dJobManager() {
  const jobs = new Map();
  const TERMINAL_STATES = new Set(['done', 'completed', 'cancelled', 'failed']);

  function jobFilePath(cwd, folder, jobId) {
    const cwdAbs = resolve(cwd);
    const jobsDir = folder ? resolve(cwdAbs, folder, DEFAULT_JOBS_DIR) : resolve(cwdAbs, DEFAULT_JOBS_DIR);
    assertInsideRoot(cwdAbs, jobsDir, 'jobsDir');
    return join(jobsDir, `${jobId}.json`);
  }

  function persistSnapshot(entry, { isProgress = false } = {}) {
    if (!entry.persistPath) return Promise.resolve();
    const run = (entry.persistQueue ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        if (isProgress && (entry.persistedTerminal || TERMINAL_STATES.has(entry.state))) {
          return;
        }
        const view = toView(entry);
        if (entry.persistedTerminal && !TERMINAL_STATES.has(view.state)) {
          return;
        }
        await writeAtomicText(entry.persistPath, `${JSON.stringify(view, null, 2)}\n`).catch(() => {});
        if (TERMINAL_STATES.has(view.state)) {
          entry.persistedTerminal = true;
        }
      });
    entry.persistQueue = run;
    return run;
  }

  function resolveScene3dStage(p, entry) {
    const raw = p?.stageLabel ?? p?.phase;
    if (raw === 'encoding' || (typeof p?.progress === 'string' && /\bencoding\b/i.test(p.progress))) {
      return 'encoding';
    }
    if (raw === 'rendering' || entry.totalFrames > 0 || entry.completedFrames > 0) {
      return 'rendering';
    }
    if (raw === 'starting') return 'starting';
    return entry.stageLabel || 'starting';
  }

  function computeScene3dProgressPercent(stageLabel, completedFrames, totalFrames, explicitPercent) {
    if (stageLabel === 'done') return 100;
    if (typeof explicitPercent === 'number' && Number.isFinite(explicitPercent)) {
      return clamp(Math.round(explicitPercent), 0, 100);
    }
    if (stageLabel === 'encoding') {
      if (totalFrames <= 0 || completedFrames >= totalFrames) return 95;
      return clamp(Math.round((completedFrames / totalFrames) * 100), 0, 95);
    }
    if (totalFrames > 0) {
      return clamp(Math.round((completedFrames / totalFrames) * 100), 0, 95);
    }
    return 0;
  }

  function toView(entry) {
    const elapsedMs = entry.finishedAt
      ? entry.finishedAt - entry.startedAt
      : Math.max(0, Date.now() - entry.startedAt);
    return {
      jobId: entry.jobId,
      kind: 'scene3d',
      command: 'render_scene3d',
      state: entry.state,
      folder: entry.folder ?? null,
      progress: entry.progress ?? null,
      progressPercent: entry.progressPercent ?? 0,
      stageLabel: entry.stageLabel ?? 'starting',
      heartbeatAt: entry.heartbeatAt ?? entry.startedAt,
      completedFrames: entry.completedFrames ?? 0,
      totalFrames: entry.totalFrames ?? 0,
      cacheHits: entry.cacheHits ?? 0,
      cacheMisses: entry.cacheMisses ?? 0,
      currentShotId: entry.currentShotId ?? null,
      elapsedMs,
      files: entry.files ?? [],
      outputPath: entry.outputPath ?? null,
      encoder: entry.encoder ?? null,
      hardware: entry.hardware ?? null,
      gpuBackend: entry.gpuBackend ?? null,
      output: entry.output ?? '',
      error: entry.error ?? null,
    };
  }

  function notifyWaiters(entry) {
    const list = entry.waiters.splice(0, entry.waiters.length);
    for (const fn of list) fn();
  }

  function startJob(options) {
    const jobId = `s3d_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
    const controller = new AbortController();
    const persistPath = options?.cwd ? jobFilePath(options.cwd, options.folder, jobId) : null;
    const now = Date.now();
    const entry = {
      jobId,
      folder: options?.folder ?? null,
      persistPath,
      controller,
      state: 'running',
      startedAt: now,
      finishedAt: null,
      heartbeatAt: now,
      stageLabel: 'starting',
      progressPercent: 0,
      progress: 'Starting scene3d render...',
      completedFrames: 0,
      totalFrames: 0,
      cacheHits: 0,
      cacheMisses: 0,
      currentShotId: null,
      files: [],
      outputPath: null,
      encoder: null,
      hardware: null,
      gpuBackend: null,
      output: '',
      error: null,
      result: null,
      waiters: [],
      persistQueue: Promise.resolve(),
      persistedTerminal: false,
    };
    jobs.set(jobId, entry);
    void persistSnapshot(entry, { isProgress: true });

    const runner = typeof options?.renderFn === 'function' ? options.renderFn : renderScene3d;
    entry.promise = (async () => {
      try {
        const res = await runner({
          ...options,
          signal: controller.signal,
          onProgress: (p) => {
            if (entry.state !== 'running') return;
            entry.progress = p.progress ?? entry.progress;
            entry.completedFrames = p.completedFrames ?? entry.completedFrames;
            entry.totalFrames = p.totalFrames ?? entry.totalFrames;
            entry.cacheHits = p.cacheHits ?? entry.cacheHits;
            entry.cacheMisses = p.cacheMisses ?? entry.cacheMisses;
            entry.currentShotId = p.currentShotId ?? entry.currentShotId;
            entry.stageLabel = resolveScene3dStage(p, entry);
            entry.progressPercent = computeScene3dProgressPercent(
              entry.stageLabel,
              entry.completedFrames,
              entry.totalFrames,
              p.progressPercent,
            );
            entry.heartbeatAt = Date.now();
            void persistSnapshot(entry, { isProgress: true });
          },
        });
        if (controller.signal.aborted || entry.state === 'cancelled') {
          entry.state = 'cancelled';
          entry.stageLabel = 'cancelled';
          entry.progress = null;
          entry.output = 'Render job cancelled';
        } else {
          entry.state = 'done';
          entry.stageLabel = 'done';
          entry.progressPercent = 100;
          entry.result = res;
          entry.files = res.files ?? (res.outputPath ? [res.outputPath] : []);
          entry.outputPath = res.outputPath ?? null;
          entry.encoder = res.encoder ?? null;
          entry.hardware = res.hardware ?? null;
          entry.gpuBackend = res.gpuBackend ?? null;
          entry.completedFrames = res.totalFrames ?? entry.completedFrames;
          entry.totalFrames = res.totalFrames ?? entry.totalFrames;
          entry.cacheHits = res.cacheHits ?? entry.cacheHits;
          entry.cacheMisses = res.cacheMisses ?? entry.cacheMisses;
          entry.progress = null;
          entry.output = res.outputPath
            ? `Rendered ${res.outputPath} (${res.totalFrames} frames, ${res.cacheHits} cached, ${res.encoder})`
            : `Previewed ${res.totalFrames} frame(s)`;
        }
      } catch (error) {
        if (controller.signal.aborted || entry.state === 'cancelled' || error?.code === 'cancelled') {
          entry.state = 'cancelled';
          entry.stageLabel = 'cancelled';
          entry.progress = null;
          entry.output = 'Render job cancelled';
        } else {
          entry.state = 'failed';
          entry.stageLabel = 'failed';
          entry.progress = null;
          entry.error = String(error?.message ?? error);
          entry.output = entry.error;
        }
      } finally {
        const endedAt = Date.now();
        if (!entry.finishedAt) entry.finishedAt = endedAt;
        entry.heartbeatAt = endedAt;
        await persistSnapshot(entry);
        notifyWaiters(entry);
      }
    })();

    return toView(entry);
  }

  async function findPersistedJob(jobId, cwd, folder) {
    if (!cwd || !/^s3d_[A-Za-z0-9_-]+$/.test(String(jobId ?? ''))) return null;
    const candidates = [jobFilePath(cwd, folder, jobId)];
    if (folder) candidates.push(jobFilePath(cwd, null, jobId));
    for (const p of candidates) {
      try {
        const raw = await readFile(p, 'utf8');
        return { path: p, data: JSON.parse(raw) };
      } catch {
        // Try next
      }
    }
    return null;
  }

  async function getJob(jobId, { cwd, folder, waitMs = 0 } = {}) {
    const entry = jobs.get(jobId);
    if (entry) {
      const wait = clamp(Number(waitMs) || 0, 0, 25_000);
      if (entry.state === 'running' && wait > 0) {
        await new Promise((resolveWait) => {
          const timer = setTimeout(() => {
            const idx = entry.waiters.indexOf(onDone);
            if (idx !== -1) entry.waiters.splice(idx, 1);
            resolveWait();
          }, wait);
          const onDone = () => {
            clearTimeout(timer);
            resolveWait();
          };
          entry.waiters.push(onDone);
        });
      }
      return toView(entry);
    }
    const persisted = await findPersistedJob(jobId, cwd, folder);
    return persisted ? persisted.data : null;
  }

  async function cancelJob(jobId, { cwd, folder } = {}) {
    const entry = jobs.get(jobId);
    if (entry) {
      if (entry.state === 'running') {
        const now = Date.now();
        entry.state = 'cancelled';
        entry.stageLabel = 'cancelled';
        entry.progress = null;
        entry.output = 'Render job cancelled';
        entry.finishedAt = now;
        entry.heartbeatAt = now;
        entry.controller.abort();
        await persistSnapshot(entry);
        notifyWaiters(entry);
      }
      if (entry.promise) {
        await Promise.race([entry.promise.catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
      }
      await (entry.persistQueue ?? Promise.resolve()).catch(() => {});
      return toView(entry);
    }
    const persisted = await findPersistedJob(jobId, cwd, folder);
    if (persisted) {
      const next = {
        ...persisted.data,
        state: 'cancelled',
        stageLabel: 'cancelled',
        progress: null,
        heartbeatAt: Date.now(),
        output: 'Render job cancelled',
      };
      await writeAtomicText(persisted.path, `${JSON.stringify(next, null, 2)}\n`).catch(() => {});
      return next;
    }
    return null;
  }

  function listJobs() {
    return [...jobs.values()].map(toView);
  }

  function hasJob(jobId) {
    return jobs.has(jobId) || /^s3d_[A-Za-z0-9_-]+$/.test(String(jobId ?? ''));
  }

  return {
    startJob,
    getJob,
    cancelJob,
    listJobs,
    hasJob,
  };
}
