// Unit & end-to-end tests for zero-glue pi-3d -> pi-video multi-worker headless renderer,
// asset server confinement, stage-engine auto-discovery, per-shot SHA-256 incremental caching,
// GPU fallback, background job persistence/cancellation, and runtime tool integration.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { get as httpGet } from 'node:http';
import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  buildScene3dEncodeArgs,
  createScene3dJobManager,
  launchChromiumWithGpuFallback,
  renderScene3d,
  resolveStageEnginePath,
  startSceneAssetServer,
} from '../src/server/scene3d-renderer.js';
import { runVideoQa } from '../src/server/qa.js';
import { createRuntime } from '../src/server/runtime.js';

const execFileAsync = promisify(execFile);
const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
const HAS_FFMPEG =
  spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;

async function makeTmpDir(t, prefix) {
  const dir = join(pkgRoot, `.tmp-test-${prefix}-${process.pid}-${randomBytes(4).toString('hex')}`);
  await mkdir(dir, { recursive: true });
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function makeColoredPng(ffmpegDir, color, width = 320, height = 180) {
  const outPath = join(ffmpegDir, `swatch-${color}-${randomBytes(3).toString('hex')}.png`);
  await execFileAsync('ffmpeg', [
    '-hide_banner', '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=${width}x${height}:d=0.1`,
    '-frames:v', '1',
    outPath,
  ]);
  return readFile(outPath);
}

// Valid 68-byte PNG (>= 64B) for tests when ffmpeg is unavailable
const FALLBACK_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

test('resolveStageEnginePath auto-discovers newest hosted @chengzhiyi/pi-3d without hardcoding any version', async (t) => {
  const fakeHome = await makeTmpDir(t, 'fake-home');
  const fakeWs = await makeTmpDir(t, 'fake-ws');
  const hostedRoot = join(fakeHome, '.pi/agent/pi-web/hosted/packages');
  const oldDir = join(hostedRoot, 'versions/hash1/0.1.1-aaa/dist');
  const newDir = join(hostedRoot, 'versions/hash1/0.1.9-bbb/dist');
  await mkdir(oldDir, { recursive: true });
  await mkdir(newDir, { recursive: true });
  await writeFile(join(oldDir, 'stage-engine.js'), 'export const v = 1;\n');
  await writeFile(join(newDir, 'stage-engine.js'), 'export const v = 2;\n');
  await writeFile(
    join(hostedRoot, 'installed.json'),
    JSON.stringify({
      schema: 1,
      versions: {
        '@chengzhiyi/pi-3d': [
          { version: '0.1.1', directory: 'hash1/0.1.1-aaa', installedAt: '2026-01-01T00:00:00.000Z' },
          { version: '0.1.9', directory: 'hash1/0.1.9-bbb', installedAt: '2026-06-01T00:00:00.000Z' },
        ],
      },
    }),
  );

  const resolved = await resolveStageEnginePath({
    cwd: fakeWs,
    homeDir: fakeHome,
    env: {},
    packageRoot: join(fakeWs, 'isolated-pkg'),
  });
  assert.equal(resolved, join(newDir, 'stage-engine.js'));

  // Explicit stageEnginePath takes highest priority
  const explicit = await resolveStageEnginePath({
    stageEnginePath: join(oldDir, 'stage-engine.js'),
    cwd: fakeWs,
    homeDir: fakeHome,
    env: {},
  });
  assert.equal(explicit, join(oldDir, 'stage-engine.js'));
});

test('startSceneAssetServer serves strict offline harness + workspace assets and blocks path & symlink escapes', async (t) => {
  const outer = await makeTmpDir(t, 'srv-outer');
  const ws = join(outer, 'workspace');
  const secretFile = join(outer, 'secret.txt');
  const engineFile = join(outer, 'engine', 'stage-engine.js');
  await mkdir(join(ws, 'scenes'), { recursive: true });
  await mkdir(join(outer, 'engine'), { recursive: true });
  await writeFile(secretFile, 'TOP_SECRET');
  await writeFile(engineFile, 'export class Stage3DEngine {}\n');
  await writeFile(join(ws, 'scenes/hero.pi3d'), '{"version":1}');
  await symlink(secretFile, join(ws, 'scenes/escape.txt'));

  const srv = await startSceneAssetServer({ cwd: ws, stageEnginePath: engineFile });
  t.after(async () => {
    await srv.close();
  });

  // 1. Harness HTML is offline, zero-CDN, zero-eval
  const hRes = await fetch(srv.harnessUrl);
  assert.equal(hRes.status, 200);
  const html = await hRes.text();
  assert.match(html, /Content-Security-Policy/);
  assert.doesNotMatch(html, /https?:\/\//i);
  assert.doesNotMatch(html, /\beval\s*\(/);
  assert.match(html, /window\.__piScene3d/);

  // 2. Engine module served
  const eRes = await fetch(`${srv.origin}/__engine/stage-engine.js`);
  assert.equal(eRes.status, 200);
  assert.match(await eRes.text(), /Stage3DEngine/);

  // 3. Valid workspace file served
  const sRes = await fetch(`${srv.origin}/__ws/scenes/hero.pi3d`);
  assert.equal(sRes.status, 200);
  assert.equal(await sRes.text(), '{"version":1}');

  // 4. Encoded traversal (sent raw over HTTP) & symlink escapes blocked with 403
  const travStatus = await new Promise((resolveStatus, rejectStatus) => {
    httpGet({ host: '127.0.0.1', port: srv.port, path: '/__ws/%2e%2e/secret.txt' }, (res) => {
      res.resume();
      resolveStatus(res.statusCode);
    }).on('error', rejectStatus);
  });
  assert.equal(travStatus, 403);
  const symRes = await fetch(`${srv.origin}/__ws/scenes/escape.txt`);
  assert.equal(symRes.status, 403);
});

test('launchChromiumWithGpuFallback tries Metal GPU on darwin then falls back cleanly to SwiftShader', async () => {
  const triedArgs = [];
  const fakeChromium = {
    launch: async (opts) => {
      triedArgs.push(opts.args);
      if (opts.args.includes('--use-angle=metal')) {
        throw new Error('Metal GPU unavailable in headless CI');
      }
      return { close: async () => {} };
    },
  };

  const launched = await launchChromiumWithGpuFallback(fakeChromium, { platform: 'darwin' });
  assert.equal(launched.backend, 'swiftshader');
  assert.equal(triedArgs.length, 2);
  assert(triedArgs[0].includes('--use-angle=metal'));
  assert(triedArgs[1].includes('--use-angle=swiftshader'));
});

test('renderScene3d: multi-shot .pivideo.json, multi-worker parallel render, incremental per-shot cache, subtitle burn-in, audio muxing & bt709 MP4', async (t) => {
  const ws = await makeTmpDir(t, 's3d-e2e');
  const scenesDir = join(ws, 'videos/ep1/scenes');
  const engineDir = join(ws, 'vendor');
  await mkdir(scenesDir, { recursive: true });
  await mkdir(engineDir, { recursive: true });

  const stageEnginePath = join(engineDir, 'stage-engine.js');
  await writeFile(stageEnginePath, 'export class Stage3DEngine {}\n');

  const scene1Path = join(scenesDir, 'shot1.pi3d');
  const scene2Path = join(scenesDir, 'shot2.pi3d');
  await writeFile(scene1Path, JSON.stringify({ version: 1, name: 'Shot 1', timeline: { duration: 0.5 } }));
  await writeFile(scene2Path, JSON.stringify({ version: 1, name: 'Shot 2', timeline: { duration: 0.5 } }));

  const manifestPath = join(ws, 'videos/ep1/film.pivideo.json');
  const assPath = join(ws, 'videos/ep1/captions.ass');
  const audioPath = join(ws, 'videos/ep1/audio.wav');

  await writeFile(
    assPath,
    [
      '[Script Info]',
      'ScriptType: v4.00+',
      'PlayResX: 320',
      'PlayResY: 180',
      '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      'Style: Default,Arial,24,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,1,0,0,0,100,100,0,0,1,2,0,2,10,10,12,1',
      '',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,HELLO SUBTITLE CHECK',
      '',
    ].join('\n'),
  );

  if (HAS_FFMPEG) {
    await execFileAsync('ffmpeg', [
      '-hide_banner', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.0:sample_rate=48000',
      '-ac', '2',
      audioPath,
    ]);
  }

  await writeFile(
    manifestPath,
    JSON.stringify({
      width: 320,
      height: 180,
      fps: 10,
      qualityPreset: 'studio',
      supersample: 1,
      ...(HAS_FFMPEG ? { audioPath: 'audio.wav', subtitlesPath: 'captions.ass' } : {}),
      outputPath: 'out/final.mp4',
      shots: [
        { shotId: 's1', scenePath: 'scenes/shot1.pi3d', startSec: 0, endSec: 0.5, cameraId: 'cam-a' },
        { shotId: 's2', scenePath: 'scenes/shot2.pi3d', startSec: 0, endSec: 0.5, cameraId: 'cam-b' },
      ],
    }),
  );

  // Pre-build distinct colored PNGs per frame so rendered video has motion (no freeze frames)
  const swatchColors = ['0x1a2a44', '0x2b3e5c', '0x3a4d6b', '0x4b5e7a', '0x5c6f89'];
  const pngs = HAS_FFMPEG
    ? await Promise.all(swatchColors.map((c) => makeColoredPng(ws, c, 320, 180)))
    : [FALLBACK_PNG];

  let activeWorkers = 0;
  let peakWorkers = 0;
  const renderedShots = [];

  const renderFrameOverride = async ({ shot, frameIndex }) => {
    activeWorkers++;
    peakWorkers = Math.max(peakWorkers, activeWorkers);
    renderedShots.push(`${shot.shotId}#${frameIndex}`);
    await new Promise((r) => setTimeout(r, 8));
    activeWorkers--;
    return pngs[frameIndex % pngs.length];
  };

  // 1. Preview mode returns base64 PNGs
  const preview = await renderScene3d({
    cwd: ws,
    folder: 'videos/ep1',
    manifestPath: 'film.pivideo.json',
    stageEnginePath,
    mode: 'preview',
    times: [0.1, 0.3],
    workers: 2,
    renderFrameOverride,
  });
  assert.equal(preview.mode, 'preview');
  assert.equal(preview.previews.length, 4); // 2 shots x 2 times
  assert(preview.previews[0].data.length > 50);

  if (!HAS_FFMPEG) return;

  // 2. Full render mode: 2 shots x 5 frames = 10 frames rendered in parallel -> MP4
  renderedShots.length = 0;
  peakWorkers = 0;
  const firstRender = await renderScene3d({
    cwd: ws,
    folder: 'videos/ep1',
    manifestPath: 'film.pivideo.json',
    stageEnginePath,
    mode: 'render',
    workers: 3,
    preferHardware: false, // deterministic libx264 in test
    renderFrameOverride,
  });
  assert.equal(firstRender.totalFrames, 10);
  assert.equal(firstRender.cacheHits, 0);
  assert.equal(firstRender.cacheMisses, 10);
  assert(peakWorkers >= 2 && peakWorkers <= 3, `expected bounded parallel workers 2..3, got ${peakWorkers}`);
  assert.equal(firstRender.outputPath, 'videos/ep1/out/final.mp4');

  // Verify no leftover .part files in cache
  const s1CacheDir = join(ws, 'videos/ep1/.film/cache/renders/shots', firstRender.shots[0].cacheKey);
  const s1Files = await readdir(s1CacheDir);
  assert.equal(s1Files.some((f) => f.endsWith('.part')), false);

  // Verify MP4 via runVideoQa (bt709, exact frame count, fps, AV sync, and burned-in subtitle visibility!)
  const qa = await runVideoQa({
    videoPath: join(ws, firstRender.outputPath),
    expected: {
      width: 320,
      height: 180,
      fps: 10,
      frameCount: 10,
      requireBt709: true,
      maxAvDriftSec: 0.15,
    },
    subtitleCheck: {
      timestamps: [0.25, 0.75],
    },
  });
  assert.equal(qa.pass, true, `rendered MP4 failed QA: ${JSON.stringify(qa.checks)}`);
  assert.equal(qa.subtitleChecks.length, 2);
  assert.equal(qa.subtitleChecks.every((s) => s.visible), true, 'burned-in ASS subtitles must be visibly detected');

  // 3. Re-run with NO changes -> 10/10 cache hits (0 rendered frames!)
  renderedShots.length = 0;
  const cachedRun = await renderScene3d({
    cwd: ws,
    folder: 'videos/ep1',
    manifestPath: 'film.pivideo.json',
    stageEnginePath,
    mode: 'render',
    workers: 3,
    preferHardware: false,
    renderFrameOverride,
  });
  assert.equal(cachedRun.cacheHits, 10);
  assert.equal(cachedRun.cacheMisses, 0);
  assert.equal(renderedShots.length, 0);

  // 4. Modify ONLY shot 2 -> shot 1 gets 5/5 cache hits, ONLY shot 2's 5 frames re-render!
  await writeFile(scene2Path, JSON.stringify({ version: 1, name: 'Shot 2 Updated', timeline: { duration: 0.5 } }));
  renderedShots.length = 0;
  const incrementalRun = await renderScene3d({
    cwd: ws,
    folder: 'videos/ep1',
    manifestPath: 'film.pivideo.json',
    stageEnginePath,
    mode: 'render',
    workers: 3,
    preferHardware: false,
    renderFrameOverride,
  });
  assert.equal(incrementalRun.cacheHits, 5);
  assert.equal(incrementalRun.cacheMisses, 5);
  assert(renderedShots.every((tag) => tag.startsWith('s2#')), `only shot 2 should re-render, got ${JSON.stringify(renderedShots)}`);
});

test('background scene3d job manager persists .film/jobs/<jobId>.json and supports video_cancel cleanly', async (t) => {
  const ws = await makeTmpDir(t, 's3d-jobs');
  const mgr = createScene3dJobManager();
  const rt = createRuntime(
    { broker: { call: async (m, i) => ({ jobId: i?.jobId ?? 'openfilm-1', state: m === 'jobs.cancel' ? 'cancelled' : 'done', output: '' }) } },
    {
      scene3dJobs: mgr,
      renderScene3d: async ({ signal, onProgress }) => {
        for (let i = 1; i <= 20; i++) {
          if (signal?.aborted) throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
          onProgress?.({ completedFrames: i, totalFrames: 20, progress: `${i}/20 frames` });
          await new Promise((r) => setTimeout(r, 15));
        }
        return { mode: 'render', outputPath: 'videos/a/out.mp4', totalFrames: 20, cacheHits: 0, cacheMisses: 20, files: ['videos/a/out.mp4'] };
      },
    },
  );

  const wsInvoke = (action, input) => rt.invoke({
    requestId: 'r-s3d',
    generation: 1,
    scope: { cwd: ws, sessionId: 's-s3d', workspaceId: 'w' },
    kind: 'tool',
    action,
    input,
  });

  // Start background job
  const started = await wsInvoke('render_scene3d', {
    folder: 'videos/a',
    scenePath: 'hero.pi3d',
    background: true,
  });
  assert.equal(started.$hosted, 'tool-result');
  const jobId = started.details.jobId;
  assert.match(jobId, /^s3d_/);
  assert.equal(started.details.state, 'running');

  // Wait briefly then cancel via video_cancel
  await new Promise((r) => setTimeout(r, 35));
  const cancelled = await wsInvoke('cancel_job', { jobId, folder: 'videos/a' });
  assert.equal(cancelled.details.state, 'cancelled');
  assert.equal(cancelled.details.kind, 'scene3d');

  // Verify persisted job JSON exists on disk with state=cancelled
  const persisted = JSON.parse(await readFile(join(ws, 'videos/a/.film/jobs', `${jobId}.json`), 'utf8'));
  assert.equal(persisted.state, 'cancelled');

  // video_job returns the cancelled scene3d job cleanly
  const polled = await wsInvoke('job', { jobId });
  assert.equal(polled.state, 'cancelled');

  // Path traversal rejected on video_render_scene3d
  await assert.rejects(
    wsInvoke('render_scene3d', { scenePath: '../../etc/passwd' }),
    /stay inside the workspace/,
  );

  // Pure encode args builder includes bt709, yuv420p, +faststart, subtitle burn-in, and audio sync
  const enc = await buildScene3dEncodeArgs({
    concatListPath: '/tmp/frames.ffconcat',
    outputPath: '/tmp/out.mp4',
    fps: 30,
    totalDurationSec: 5.0,
    audioPath: '/tmp/audio.wav',
    subtitlesPath: '/tmp/subs.vtt',
    preferHardware: true,
    platform: 'darwin',
    availableEncoders: { h264_videotoolbox: true, libx264: true },
  });
  assert.equal(enc.encoder, 'h264_videotoolbox');
  assert(enc.args.includes('bt709'));
  assert(enc.args.includes('+faststart'));
  assert(enc.args.some((a) => a.includes("subtitles='/tmp/subs.vtt'")));
  assert(enc.args.includes('-t'));
});

test('T05/T06/T08: framesManifestPath single-pass BT.709 encode without Chromium, strict validation, symlink rejection & TRC color accuracy', async () => {
  if (!HAS_FFMPEG) return;
  const cwd = join(pkgRoot, `.tmp-test-fm-${process.pid}-${randomBytes(4).toString('hex')}`);
  const shotDir = join(cwd, 'scenes', 'renders', 'study-01');
  const outDir = join(cwd, 'videos', 'study');
  await mkdir(shotDir, { recursive: true });
  await mkdir(outDir, { recursive: true });

  const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

  try {
    // Generate 12 deterministic 160x96 sRGB PNGs with a 2x2 color patch chart (dark gray #262626, mid gray #808080, saturated red, saturated blue)
    const width = 160;
    const height = 96;
    const fps = 24;
    const frameEntries = [];
    for (let f = 0; f < 12; f++) {
      const name = `frame_${String(f + 1).padStart(4, '0')}.png`;
      const abs = join(shotDir, name);
      // Draw a 4-quadrant sRGB test chart: top-left dark gray (38,38,38 ~ sRGB 0.15), top-right mid gray (128,128,128),
      // bottom-left saturated red (220,30,30), bottom-right saturated blue (30,60,220)
      await execFileAsync('ffmpeg', [
        '-hide_banner', '-y',
        '-f', 'lavfi', '-i', `color=c=0x262626:s=${width / 2}x${height / 2}:d=0.04`,
        '-f', 'lavfi', '-i', `color=c=0x808080:s=${width / 2}x${height / 2}:d=0.04`,
        '-f', 'lavfi', '-i', `color=c=0xDC1E1E:s=${width / 2}x${height / 2}:d=0.04`,
        '-f', 'lavfi', '-i', `color=c=0x1E3CDC:s=${width / 2}x${height / 2}:d=0.04`,
        '-filter_complex', '[0:v][1:v]hstack=inputs=2[top];[2:v][3:v]hstack=inputs=2[bot];[top][bot]vstack=inputs=2,format=rgb24[out]',
        '-map', '[out]', '-frames:v', '1', abs,
      ]);
      const buf = await readFile(abs);
      frameEntries.push({ frame: f, path: name, bytes: buf.length, sha256: sha256(buf) });
    }

    // Add a stray unrelated PNG in the same directory — consumer MUST ignore it (T05)
    await writeFile(join(shotDir, 'frame_9999.png'), await readFile(join(shotDir, 'frame_0001.png')));

    const framesIndexDoc = { schema: 'pi-frame-sequence-index/v1', firstFrame: 0, endExclusive: 12, frames: frameEntries };
    const framesIndexText = `${JSON.stringify(framesIndexDoc, null, 2)}\n`;
    await writeFile(join(shotDir, 'frames.json'), framesIndexText, 'utf8');
    const indexSha = sha256(Buffer.from(framesIndexText, 'utf8'));

    const manifestDoc = {
      schema: 'pi-frame-sequence/v1',
      shotId: 'study-01',
      state: 'complete',
      fps,
      firstFrame: 0,
      endExclusive: 12,
      width,
      height,
      format: 'png-rgb8',
      colorSpace: 'srgb',
      viewTransform: 'AgX',
      renderKey: 'a'.repeat(64),
      framesIndex: 'frames.json',
      indexSha256: indexSha,
    };
    const manifestText = `${JSON.stringify(manifestDoc, null, 2)}\n`;
    await writeFile(join(shotDir, 'manifest.json'), manifestText, 'utf8');
    const manifestSha = sha256(Buffer.from(manifestText, 'utf8'));

    // Generate 0.5s 48kHz stereo WAV audio
    const audioAbs = join(outDir, 'audio.wav');
    await execFileAsync('ffmpeg', [
      '-hide_banner', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=0.5',
      '-ac', '2', audioAbs,
    ]);

    // T05: Single-pass encode with NO stageEnginePath and NO Chromium!
    const rendered = await renderScene3d({
      cwd,
      framesManifestPath: 'scenes/renders/study-01/manifest.json',
      expectedManifestSha256: manifestSha,
      audioPath: 'videos/study/audio.wav',
      outputPath: 'videos/study/out.mp4',
      stageEnginePath: '/nonexistent/must-never-be-resolved/stage-engine.js',
      preferHardware: false, // deterministic libx264 for exact T06 pixel comparison
      crf: 12,
    });

    assert.equal(rendered.gpuBackend, 'frames-manifest');
    assert.equal(rendered.totalFrames, 12);
    assert.equal(rendered.fps, 24);
    assert.equal(rendered.width, width);
    assert.equal(rendered.height, height);

    // T06 + PTS monotonicity via video_qa
    const outMp4 = join(cwd, rendered.outputPath);
    const qa = await runVideoQa({
      videoPath: outMp4,
      expected: {
        width,
        height,
        fps: 24,
        frameCount: 12,
        frameCountTolerance: 0,
        durationSec: 0.5,
        requireBt709: true,
        requireAudio: true,
        maxAvDriftSec: 0.03,
        requireMonotonicPts: true,
        maxPtsJitterSec: 0.005,
        allowFreezeFrames: true, // identical color chart frames
      },
    });
    assert.equal(qa.pass, true, `QA failed: ${JSON.stringify(qa.checks.filter((c) => !c.pass))}`);
    assert.equal(qa.checks.find((c) => c.name === 'pts_intervals')?.pass, true);

    // T06 pixel verification: compare decoded Y/Cb/Cr interior quadrants against independent zscale BT.709 limited reference
    const decodeRawYuv420p = async (inputArgs) => {
      const { stdout } = await execFileAsync(
        'ffmpeg',
        ['-hide_banner', '-v', 'error', ...inputArgs, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', 'pipe:1'],
        { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 },
      );
      return stdout;
    };
    const actualYuv = await decodeRawYuv420p(['-i', outMp4]);
    const refYuv = await decodeRawYuv420p([
      '-i', join(shotDir, 'frame_0001.png'),
      '-vf', 'zscale=pin=bt709:tin=iec61966-2-1:min=gbr:rin=full:p=bt709:t=bt709:m=bt709:r=limited,format=yuv420p',
    ]);
    // Negative counterexample: legacy scale + setparams WITHOUT sRGB -> BT.709 TRC conversion
    const badTagOnlyYuv = await decodeRawYuv420p([
      '-i', join(shotDir, 'frame_0001.png'),
      '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
    ]);

    const meanPlaneBlock = (buf, planeOffset, stride, x0, y0, x1, y1) => {
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          sum += buf[planeOffset + y * stride + x];
          count++;
        }
      }
      return sum / count;
    };
    const ySize = width * height;
    const uvSize = (width / 2) * (height / 2);
    // 4 quadrants avoiding 8px border around edges and quadrant seams
    const quads = [
      [8, 8, width / 2 - 8, height / 2 - 8],
      [width / 2 + 8, 8, width - 8, height / 2 - 8],
      [8, height / 2 + 8, width / 2 - 8, height - 8],
      [width / 2 + 8, height / 2 + 8, width - 8, height - 8],
    ];
    for (const [x0, y0, x1, y1] of quads) {
      const dy = Math.abs(meanPlaneBlock(actualYuv, 0, width, x0, y0, x1, y1) - meanPlaneBlock(refYuv, 0, width, x0, y0, x1, y1));
      const dcb = Math.abs(
        meanPlaneBlock(actualYuv, ySize, width / 2, x0 >> 1, y0 >> 1, x1 >> 1, y1 >> 1) -
        meanPlaneBlock(refYuv, ySize, width / 2, x0 >> 1, y0 >> 1, x1 >> 1, y1 >> 1),
      );
      const dcr = Math.abs(
        meanPlaneBlock(actualYuv, ySize + uvSize, width / 2, x0 >> 1, y0 >> 1, x1 >> 1, y1 >> 1) -
        meanPlaneBlock(refYuv, ySize + uvSize, width / 2, x0 >> 1, y0 >> 1, x1 >> 1, y1 >> 1),
      );
      assert.ok(dy <= 3 && dcb <= 3 && dcr <= 3, `Color error exceeded 3 code values: dY=${dy.toFixed(2)}, dCb=${dcb.toFixed(2)}, dCr=${dcr.toFixed(2)}`);
    }
    // Counterexample: dark gray quadrant (top-left, sRGB ~0.15) MUST differ by > 3 Y code values when TRC conversion is skipped
    const badDarkYDiff = Math.abs(
      meanPlaneBlock(badTagOnlyYuv, 0, width, 8, 8, width / 2 - 8, height / 2 - 8) -
      meanPlaneBlock(refYuv, 0, width, 8, 8, width / 2 - 8, height / 2 - 8),
    );
    assert.ok(badDarkYDiff > 3, `Expected tag-only dark-gray Y error > 3 code values, got ${badDarkYDiff.toFixed(2)}`);

    // T05 negative cases: bad digest, missing frame, duplicate frame, mismatched width, symlink escape (T08)
    await assert.rejects(
      renderScene3d({
        cwd,
        framesManifestPath: 'scenes/renders/study-01/manifest.json',
        expectedManifestSha256: '0'.repeat(64),
        outputPath: 'videos/study/bad-sha.mp4',
      }),
      /sha256 mismatch/,
    );

    // Tamper frame 5 bytes -> rejected with frame number
    const badIdx = { ...framesIndexDoc, frames: frameEntries.map((e, i) => (i === 5 ? { ...e, sha256: 'f'.repeat(64) } : e)) };
    const badIdxText = `${JSON.stringify(badIdx, null, 2)}\n`;
    await writeFile(join(shotDir, 'frames-bad.json'), badIdxText, 'utf8');
    await writeFile(
      join(shotDir, 'manifest-bad.json'),
      JSON.stringify({ ...manifestDoc, framesIndex: 'frames-bad.json', indexSha256: sha256(Buffer.from(badIdxText, 'utf8')) }),
      'utf8',
    );
    await assert.rejects(
      renderScene3d({ cwd, framesManifestPath: 'scenes/renders/study-01/manifest-bad.json', outputPath: 'videos/study/bad.mp4' }),
      /Frame 5.*sha256 mismatch/,
    );

    // T08: symlinked PNG frame MUST be rejected
    await symlink(join(shotDir, 'frame_0001.png'), join(shotDir, 'frame_sym.png'));
    const symIdx = { ...framesIndexDoc, frames: frameEntries.map((e, i) => (i === 0 ? { ...e, path: 'frame_sym.png' } : e)) };
    const symIdxText = `${JSON.stringify(symIdx, null, 2)}\n`;
    await writeFile(join(shotDir, 'frames-sym.json'), symIdxText, 'utf8');
    await writeFile(
      join(shotDir, 'manifest-sym.json'),
      JSON.stringify({ ...manifestDoc, framesIndex: 'frames-sym.json', indexSha256: sha256(Buffer.from(symIdxText, 'utf8')) }),
      'utf8',
    );
    await assert.rejects(
      renderScene3d({ cwd, framesManifestPath: 'scenes/renders/study-01/manifest-sym.json', outputPath: 'videos/study/sym.mp4' }),
      /symbolic link/i,
    );

    // T05: dimension mismatch across shots rejected with shotId & field name
    await assert.rejects(
      renderScene3d({
        cwd,
        width: 320,
        height: 180,
        framesManifestPath: 'scenes/renders/study-01/manifest.json',
        outputPath: 'videos/study/mismatch.mp4',
      }),
      /width mismatch/,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
});
