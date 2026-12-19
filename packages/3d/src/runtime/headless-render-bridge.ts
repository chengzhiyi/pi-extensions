/**
 * Production headless `Scene3DRenderBridge` for `@chengzhiyi/pi-3d`.
 *
 * - Resolves `dist/stage-engine.js` relative to this package (zero external CDN requests).
 * - Spins up an ephemeral `127.0.0.1:0` HTTP server serving `stage-engine.js`, scene JSON,
 *   and workspace assets strictly path-jailed inside `cwd` (plus optional broker IO fallback).
 * - Launches Playwright Chromium gracefully (`playwright` / `playwright-core` / `@playwright/test`,
 *   with `--enable-gpu --use-angle=metal` fallback to SwiftShader & system Chrome discovery).
 * - Awaits `engine.waitReady()`, renders deterministic frames at `times[]`, optionally stitches
 *   a multi-timestamp contact sheet PNG (`grid: true`) or before/after visual diff PNG
 *   (`compareImage`), and returns real PNG buffers to `scene3d_look`.
 */
import { access, readFile, realpath } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Scene3DLookRenderedFrame, Scene3DLookRenderRequest, Scene3DRenderBridge } from './store.ts';

interface PlaywrightBrowserLike {
  newContext(options?: Record<string, unknown>): Promise<PlaywrightContextLike>;
  close(): Promise<void>;
  isConnected?: () => boolean;
}

interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>;
  close(): Promise<void>;
}

interface PlaywrightPageLike {
  goto(url: string, options?: Record<string, unknown>): Promise<unknown>;
  waitForFunction(fn: () => unknown, arg?: unknown, options?: Record<string, unknown>): Promise<unknown>;
  evaluate<T, A = unknown>(fn: (arg: A) => T | Promise<T>, arg?: A): Promise<T>;
  close(): Promise<void>;
  on(event: string, listener: (...args: unknown[]) => void): void;
}

interface PlaywrightChromiumLike {
  launch(options?: Record<string, unknown>): Promise<PlaywrightBrowserLike>;
}

export interface HeadlessRenderBridgeOptions {
  /** Override path to `dist/stage-engine.js`. */
  stageEnginePath?: string;
  /** Override Chromium executable path. */
  executablePath?: string;
  /** Prefer SwiftShader software WebGL directly (useful in CI/headless sandboxes). */
  preferSwiftShader?: boolean;
  /** Timeout per render invocation in milliseconds (default `30000`). */
  timeoutMs?: number;
}

export interface HeadlessRenderBridge extends Scene3DRenderBridge {
  dispose(): Promise<void>;
}

const ALLOWED_STATIC_ASSET_EXTS = new Set([
  '.glb',
  '.gltf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.hdr',
  '.mp3',
  '.wav',
  '.ogg',
  '.m4a',
  '.json',
]);

const MIME_BY_EXT: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.hdr': 'application/octet-stream',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
};

const SYSTEM_CHROME_CANDIDATES: string[] =
  process.platform === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      ]
    : process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        ]
      : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export async function resolveStageEngineBundlePath(override?: string): Promise<string | null> {
  if (override && (await fileExists(override))) return resolve(override);
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, 'stage-engine.js'),
    resolve(here, '../dist/stage-engine.js'),
    resolve(here, '../../dist/stage-engine.js'),
  ];
  for (const c of candidates) {
    if (await fileExists(c)) return c;
  }
  return null;
}

/**
 * Strictly jail a workspace-relative asset request inside `cwd`.
 * Prevents `..`, null bytes, absolute paths, disallowed extensions, and symlink escape.
 */
export async function readJailedWorkspaceAsset(cwd: string, rawRelPath: string): Promise<Buffer | null> {
  const rel = rawRelPath.trim().replace(/^\/+/, '');
  if (!rel || rel.includes('\0') || rel.includes('\\') || rel.includes(':')) return null;
  const parts = rel.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return null;
  const ext = extname(rel).toLowerCase();
  if (!ALLOWED_STATIC_ASSET_EXTS.has(ext)) return null;

  let rootReal: string;
  try {
    rootReal = await realpath(resolve(cwd));
  } catch {
    return null;
  }

  const candidate = resolve(rootReal, rel);
  if (candidate !== rootReal && !candidate.startsWith(rootReal + sep)) return null;

  let fileReal: string;
  try {
    fileReal = await realpath(candidate);
  } catch {
    return null;
  }
  if (!fileReal.startsWith(rootReal + sep)) return null;

  try {
    return await readFile(fileReal);
  } catch {
    return null;
  }
}

async function discoverPlaywrightChromium(cwd?: string | null): Promise<PlaywrightChromiumLike | null> {
  const pkgNames = ['playwright', 'playwright-core', '@playwright/test'];

  // 1. Try native ESM dynamic import (non-literal variable so esbuild keeps it external)
  for (const name of pkgNames) {
    try {
      const mod = (await import(name)) as { chromium?: PlaywrightChromiumLike; default?: { chromium?: PlaywrightChromiumLike } };
      const ch = mod.chromium ?? mod.default?.chromium;
      if (ch && typeof ch.launch === 'function') return ch;
    } catch {
      // Try next candidate
    }
  }

  // 2. Try resolving relative to package dir and workspace cwd via createRequire
  const roots = [fileURLToPath(import.meta.url)];
  if (cwd) roots.push(resolve(cwd, 'package.json'));

  for (const base of roots) {
    try {
      const req = createRequire(base);
      for (const name of pkgNames) {
        try {
          const mod = req(name) as { chromium?: PlaywrightChromiumLike; default?: { chromium?: PlaywrightChromiumLike } };
          const ch = mod.chromium ?? mod.default?.chromium;
          if (ch && typeof ch.launch === 'function') return ch;
        } catch {
          // Continue searching
        }
      }
    } catch {
      // Ignore invalid base
    }
  }

  return null;
}

async function launchChromiumWithFallback(
  chromium: PlaywrightChromiumLike,
  options: HeadlessRenderBridgeOptions,
): Promise<PlaywrightBrowserLike> {
  const envExec = options.executablePath ?? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const forceSwift = Boolean(options.preferSwiftShader || process.env.PI3D_FORCE_SWIFTSHADER === '1');

  const gpuArgs =
    process.platform === 'darwin'
      ? ['--enable-gpu', '--use-angle=metal', '--ignore-gpu-blocklist']
      : ['--enable-gpu', '--ignore-gpu-blocklist'];
  const swiftArgs = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];

  const argProfiles = forceSwift ? [swiftArgs] : [gpuArgs, swiftArgs];

  let lastErr: unknown = null;

  for (const args of argProfiles) {
    // Attempt 1: default Playwright executable or explicit override
    try {
      return await chromium.launch({
        headless: true,
        ...(envExec ? { executablePath: envExec } : {}),
        args,
      });
    } catch (err) {
      lastErr = err;
    }

    // Attempt 2: system Chrome channel
    if (!envExec) {
      try {
        return await chromium.launch({
          headless: true,
          channel: 'chrome',
          args,
        });
      } catch (err) {
        lastErr = err;
      }

      // Attempt 3: known system browser binaries
      for (const bin of SYSTEM_CHROME_CANDIDATES) {
        if (!(await fileExists(bin))) continue;
        try {
          return await chromium.launch({
            headless: true,
            executablePath: bin,
            args,
          });
        } catch (err) {
          lastErr = err;
        }
      }
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || 'Failed to launch headless Chromium'));
}

const RENDER_HARNESS_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>pi-3d Headless Renderer</title>
  <style>html,body,#stage{margin:0;padding:0;overflow:hidden;background:#000;}</style>
</head>
<body>
  <div id="stage"></div>
  <script type="module">
    import { Stage3DEngine, normalizeScene } from '/stage-engine.js';

    function drawSafeZoneOverlay(ctx, w, h) {
      ctx.save();
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.8)';
      ctx.lineWidth = Math.max(1.5, w / 480);
      ctx.setLineDash([8, 6]);
      // 16:9 action safe (3% margin)
      const mx = w * 0.03;
      const my = h * 0.03;
      ctx.strokeRect(mx, my, w - mx * 2, h - my * 2);
      // 9:16 vertical crop safe zone (x in [656, 1264] / 1920)
      const x0 = w * (656 / 1920);
      const x1 = w * (1264 / 1920);
      ctx.strokeStyle = 'rgba(250, 204, 21, 0.85)';
      ctx.strokeRect(x0, 0, x1 - x0, h);
      // Bottom 14% subtitle safe line
      const subY = h * (1 - 0.14);
      ctx.strokeStyle = 'rgba(244, 63, 94, 0.8)';
      ctx.beginPath();
      ctx.moveTo(0, subY);
      ctx.lineTo(w, subY);
      ctx.stroke();
      ctx.restore();
    }

    function loadDataUrlImage(dataUrl) {
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('Failed to decode comparison image'));
        img.src = dataUrl;
      });
    }

    async function buildContactSheet(frames, w, h) {
      const cols = frames.length <= 2 ? frames.length : frames.length <= 4 ? 2 : 3;
      const rows = Math.ceil(frames.length / cols);
      const tileW = Math.min(480, w);
      const tileH = Math.max(120, Math.round((tileW * h) / w));
      const pad = 10;
      const labelH = 24;
      const sheet = document.createElement('canvas');
      sheet.width = cols * tileW + (cols + 1) * pad;
      sheet.height = rows * (tileH + labelH) + (rows + 1) * pad;
      const ctx = sheet.getContext('2d');
      ctx.fillStyle = '#0b1120';
      ctx.fillRect(0, 0, sheet.width, sheet.height);

      for (let i = 0; i < frames.length; i++) {
        const col = i % cols;
        const row = Math.floor(i / cols);
        const x = pad + col * (tileW + pad);
        const y = pad + row * (tileH + labelH + pad);
        const img = await loadDataUrlImage('data:image/png;base64,' + frames[i].data);
        ctx.drawImage(img, x, y, tileW, tileH);
        ctx.fillStyle = '#1e293b';
        ctx.fillRect(x, y + tileH, tileW, labelH);
        ctx.fillStyle = '#e2e8f0';
        ctx.font = '600 13px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textBaseline = 'middle';
        ctx.fillText('t = ' + Number(frames[i].time).toFixed(2) + 's', x + 10, y + tileH + labelH * 0.5);
      }

      const dataUrl = sheet.toDataURL('image/png');
      return {
        data: dataUrl.slice('data:image/png;base64,'.length),
        width: sheet.width,
        height: sheet.height,
      };
    }

    async function buildVisualDiff(afterBase64, beforeDataUrl, w, h) {
      const beforeImg = await loadDataUrlImage(beforeDataUrl);
      const afterImg = await loadDataUrlImage('data:image/png;base64,' + afterBase64);
      const tileW = Math.min(480, w);
      const tileH = Math.max(120, Math.round((tileW * h) / w));

      const cBefore = document.createElement('canvas');
      cBefore.width = tileW;
      cBefore.height = tileH;
      const ctxB = cBefore.getContext('2d');
      ctxB.drawImage(beforeImg, 0, 0, tileW, tileH);

      const cAfter = document.createElement('canvas');
      cAfter.width = tileW;
      cAfter.height = tileH;
      const ctxA = cAfter.getContext('2d');
      ctxA.drawImage(afterImg, 0, 0, tileW, tileH);

      const bData = ctxB.getImageData(0, 0, tileW, tileH).data;
      const aData = ctxA.getImageData(0, 0, tileW, tileH).data;
      const cDiff = document.createElement('canvas');
      cDiff.width = tileW;
      cDiff.height = tileH;
      const ctxD = cDiff.getContext('2d');
      const dImg = ctxD.createImageData(tileW, tileH);
      let sumDelta = 0;
      const pxCount = tileW * tileH;
      for (let i = 0; i < bData.length; i += 4) {
        const dr = Math.abs(aData[i] - bData[i]);
        const dg = Math.abs(aData[i + 1] - bData[i + 1]);
        const db = Math.abs(aData[i + 2] - bData[i + 2]);
        const mag = (dr + dg + db) / 3;
        sumDelta += mag;
        dImg.data[i] = Math.min(255, Math.round(mag * 4));
        dImg.data[i + 1] = Math.min(255, Math.round(mag * 1.4));
        dImg.data[i + 2] = Math.min(255, Math.round(40 + mag * 2));
        dImg.data[i + 3] = 255;
      }
      ctxD.putImageData(dImg, 0, 0);

      const pad = 8;
      const labelH = 22;
      const out = document.createElement('canvas');
      out.width = tileW * 3 + pad * 4;
      out.height = tileH + labelH + pad * 2;
      const octx = out.getContext('2d');
      octx.fillStyle = '#0b1120';
      octx.fillRect(0, 0, out.width, out.height);
      octx.drawImage(cBefore, pad, pad);
      octx.drawImage(cAfter, pad * 2 + tileW, pad);
      octx.drawImage(cDiff, pad * 3 + tileW * 2, pad);
      octx.fillStyle = '#e2e8f0';
      octx.font = '600 12px ui-monospace, SFMono-Regular, Menlo, monospace';
      octx.textBaseline = 'middle';
      const score = Number((sumDelta / Math.max(1, pxCount * 255)).toFixed(4));
      octx.fillText('BEFORE', pad + 6, pad + tileH + labelH * 0.5);
      octx.fillText('AFTER', pad * 2 + tileW + 6, pad + tileH + labelH * 0.5);
      octx.fillText('DIFF (mean=' + (score * 100).toFixed(2) + '%)', pad * 3 + tileW * 2 + 6, pad + tileH + labelH * 0.5);

      const dataUrl = out.toDataURL('image/png');
      return {
        data: dataUrl.slice('data:image/png;base64,'.length),
        width: out.width,
        height: out.height,
        diffScore: score,
      };
    }

    window.__pi3dRender = async (req) => {
      const container = document.getElementById('stage');
      container.style.width = req.width + 'px';
      container.style.height = req.height + 'px';

      const sceneRes = await fetch('/scene.json');
      if (!sceneRes.ok) throw new Error('Failed to load scene JSON');
      const rawScene = await sceneRes.json();
      const doc = normalizeScene(rawScene, { basePath: req.workspacePath ?? null });

      const engine = new Stage3DEngine(container, {
        autoStartLoop: false,
        workspaceAssetBase: '/workspace-assets',
        sceneWorkspacePath: req.workspacePath ?? null,
      });

      try {
        engine.applyDocument(doc, false);
        await engine.waitReady();

        const canvas = container.querySelector('canvas');
        const outCanvas = document.createElement('canvas');
        outCanvas.width = req.width;
        outCanvas.height = req.height;
        const outCtx = outCanvas.getContext('2d');

        const frames = [];
        for (const t of req.times) {
          engine.renderDeterministicFrame(t, req.width, req.height, {
            hideGrid: true,
            qualityPreset: req.qualityPreset,
          });
          outCtx.clearRect(0, 0, req.width, req.height);
          outCtx.drawImage(canvas, 0, 0, req.width, req.height);
          if (req.showSafeZone) {
            drawSafeZoneOverlay(outCtx, req.width, req.height);
          }
          const dataUrl = outCanvas.toDataURL('image/png');
          frames.push({
            time: t,
            data: dataUrl.slice('data:image/png;base64,'.length),
            mimeType: 'image/png',
            width: req.width,
            height: req.height,
            kind: 'frame',
          });
        }

        const results = [];
        if (req.grid && frames.length > 1) {
          const sheet = await buildContactSheet(frames, req.width, req.height);
          results.push({
            time: frames[0].time,
            data: sheet.data,
            mimeType: 'image/png',
            width: sheet.width,
            height: sheet.height,
            kind: 'contact-sheet',
            label: 'contact-sheet',
          });
        } else {
          results.push(...frames);
        }

        if (req.compareImage && frames.length > 0) {
          const beforeUrl = 'data:' + req.compareImage.mimeType + ';base64,' + req.compareImage.data;
          const diff = await buildVisualDiff(frames[0].data, beforeUrl, req.width, req.height);
          results.push({
            time: frames[0].time,
            data: diff.data,
            mimeType: 'image/png',
            width: diff.width,
            height: diff.height,
            kind: 'diff',
            label: 'visual-diff',
            diffScore: diff.diffScore,
          });
        }

        return {
          frames: results,
          failedAssets: engine.getFailedAssets(),
        };
      } finally {
        engine.dispose();
      }
    };

    window.__pi3dHarnessReady = true;
  </script>
</body>
</html>
`;

/**
 * Create a production headless Playwright `Scene3DRenderBridge`.
 * Launches Chromium lazily on first `renderFrames()` call and cleans up cleanly on `dispose()`.
 */
export function createHeadlessRenderBridge(options: HeadlessRenderBridgeOptions = {}): HeadlessRenderBridge {
  let browser: PlaywrightBrowserLike | null = null;
  let browserLaunchPromise: Promise<PlaywrightBrowserLike | null> | null = null;
  let disposed = false;

  async function ensureBrowser(cwd?: string | null): Promise<PlaywrightBrowserLike | null> {
    if (disposed) return null;
    if (browser && (!browser.isConnected || browser.isConnected())) return browser;
    if (browserLaunchPromise) return browserLaunchPromise;

    browserLaunchPromise = (async () => {
      const chromium = await discoverPlaywrightChromium(cwd);
      if (!chromium) return null;
      try {
        const b = await launchChromiumWithFallback(chromium, options);
        if (disposed) {
          await b.close().catch(() => undefined);
          return null;
        }
        browser = b;
        return b;
      } catch {
        return null;
      } finally {
        browserLaunchPromise = null;
      }
    })();

    return browserLaunchPromise;
  }

  return {
    async renderFrames(req: Scene3DLookRenderRequest): Promise<Scene3DLookRenderedFrame[]> {
      if (disposed) return [];
      const enginePath = await resolveStageEngineBundlePath(options.stageEnginePath);
      if (!enginePath) return [];

      const activeBrowser = await ensureBrowser(req.cwd);
      if (!activeBrowser) return [];

      const stageEngineBytes = await readFile(enginePath);
      const sceneJsonBytes = Buffer.from(JSON.stringify(req.scene), 'utf8');
      const timeoutMs = Math.max(5_000, options.timeoutMs ?? 30_000);

      let server: Server | null = null;
      let context: PlaywrightContextLike | null = null;

      try {
        server = createServer(async (httpReq, httpRes) => {
          const url = new URL(httpReq.url || '/', 'http://127.0.0.1');
          if (url.pathname === '/render.html') {
            httpRes.writeHead(200, { 'Content-Type': MIME_BY_EXT['.html'] });
            httpRes.end(RENDER_HARNESS_HTML);
            return;
          }
          if (url.pathname === '/stage-engine.js') {
            httpRes.writeHead(200, { 'Content-Type': MIME_BY_EXT['.js'] });
            httpRes.end(stageEngineBytes);
            return;
          }
          if (url.pathname === '/scene.json') {
            httpRes.writeHead(200, { 'Content-Type': MIME_BY_EXT['.json'] });
            httpRes.end(sceneJsonBytes);
            return;
          }
          if (url.pathname.startsWith('/workspace-assets/')) {
            const relPath = decodeURIComponent(url.pathname.slice('/workspace-assets/'.length));
            let bytes: Buffer | null = null;
            if (req.readWorkspaceAsset) {
              try {
                bytes = await req.readWorkspaceAsset(relPath, req.workspacePath ?? null);
              } catch {
                bytes = null;
              }
            }
            if (!bytes && req.cwd) {
              bytes = await readJailedWorkspaceAsset(req.cwd, relPath);
            }
            if (!bytes) {
              httpRes.writeHead(404);
              httpRes.end('Asset not found');
              return;
            }
            const mime = MIME_BY_EXT[extname(relPath).toLowerCase()] ?? 'application/octet-stream';
            httpRes.writeHead(200, { 'Content-Type': mime });
            httpRes.end(bytes);
            return;
          }
          httpRes.writeHead(404);
          httpRes.end('Not found');
        });

        await new Promise<void>((resolveListen, rejectListen) => {
          server!.once('error', rejectListen);
          server!.listen(0, '127.0.0.1', () => resolveListen());
        });

        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          throw new Error('Failed to bind ephemeral loopback server');
        }
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        context = await activeBrowser.newContext({
          viewport: { width: Math.max(320, req.width), height: Math.max(240, req.height) },
          deviceScaleFactor: 1,
        });
        const page = await context.newPage();
        await page.goto(`${baseUrl}/render.html`, { waitUntil: 'load', timeout: timeoutMs });
        await page.waitForFunction(() => Boolean((window as unknown as { __pi3dHarnessReady?: boolean }).__pi3dHarnessReady), undefined, {
          timeout: timeoutMs,
        });

        const renderPayload = {
          times: req.times,
          width: req.width,
          height: req.height,
          qualityPreset: req.qualityPreset,
          showSafeZone: Boolean(req.showSafeZone),
          grid: Boolean(req.grid),
          workspacePath: req.workspacePath ?? null,
          compareImage: req.compareImage ?? null,
        };

        const result = await page.evaluate<{ frames: Scene3DLookRenderedFrame[] }, typeof renderPayload>(
          async (payload) => {
            const runner = (window as unknown as { __pi3dRender: (p: typeof payload) => Promise<{ frames: Scene3DLookRenderedFrame[] }> }).__pi3dRender;
            return runner(payload);
          },
          renderPayload,
        );

        await page.close();
        return Array.isArray(result?.frames) ? result.frames : [];
      } finally {
        if (context) await context.close().catch(() => undefined);
        if (server) {
          await new Promise<void>((res) => server!.close(() => res()));
        }
      }
    },

    async dispose(): Promise<void> {
      disposed = true;
      const b = browser;
      browser = null;
      if (b) {
        await b.close().catch(() => undefined);
      }
    },
  };
}
