// End-to-end FFmpeg/FFprobe tests for runAudioMix, runVideoQa (valid, black, frozen, contact sheet, compare),
// createPi3dOpenFilmPage CSP compliance, and resolveH264EncoderArgs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildTwoPassLoudnormFilter, parseLoudnormJson, probeRubberband, runAudioMix } from '../src/server/audio-mixer.js';
import { analyzeFramePtsIntervals, analyzeSubtitleRegionRgb24, evaluateQaChecks, parseFfmpegQaStderr, parseFfprobeOutput, runVideoQa } from '../src/server/qa.js';
import { createPi3dOpenFilmPage, resolveH264EncoderArgs } from '../src/server/pi3d-bridge.js';

const execFileAsync = promisify(execFile);
const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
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

test('QA parser & threshold evaluator work deterministically without requiring ffmpeg binary', () => {
  const probe = parseFfprobeOutput({
    format: { format_name: 'mov,mp4', duration: '15.000', bit_rate: '8600000', size: '16000000' },
    streams: [
      { codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width: 1920, height: 1080, avg_frame_rate: '24/1', nb_frames: '360', duration: '15.000', color_space: 'bt709' },
      { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, duration: '15.012' },
    ],
  });
  assert.equal(probe.video.width, 1920);
  assert.equal(probe.video.fps, 24);
  assert.equal(probe.avDriftSec, 0.012);

  const cleanScan = parseFfmpegQaStderr('Summary:\n  Integrated loudness:\n    I:         -14.2 LUFS\n    LRA:         6.5 LU\n  True peak:\n    Peak:       -1.2 dBFS\n');
  assert.equal(cleanScan.blackIntervals.length, 0);
  assert.equal(cleanScan.freezeIntervals.length, 0);
  assert.equal(cleanScan.loudness.integratedLUFS, -14.2);
  assert.equal(cleanScan.loudness.truePeakDBTP, -1.2);
  const okEval = evaluateQaChecks(
    { ...probe, loudness: cleanScan.loudness },
    cleanScan,
    { width: 1920, height: 1080, fps: 24, durationSec: 15, targetLUFS: -14, lufsTolerance: 0.8, maxTruePeakDBTP: -1.0, maxAvDriftSec: 0.03 },
    { decodeOk: true },
  );
  assert.equal(okEval.pass, true);

  const badScan = parseFfmpegQaStderr(
    '[blackdetect] black_start:0 black_end:0.3 black_duration:0.3\n' +
    '[freezedetect] lavfi.freezedetect.freeze_start: 1.0\n' +
    'Summary:\n  Integrated loudness:\n    I:         -24.0 LUFS\n  True peak:\n    Peak:       +0.5 dBFS\n',
  );
  assert.equal(badScan.blackIntervals.length, 1);
  assert.equal(badScan.freezeIntervals.length, 1);
  const badEval = evaluateQaChecks(
    { ...probe, loudness: badScan.loudness },
    badScan,
    { targetLUFS: -14, lufsTolerance: 1.0, maxTruePeakDBTP: -1.0 },
    { decodeOk: true },
  );
  assert.equal(badEval.pass, false);
  assert.equal(badEval.checks.find((c) => c.name === 'black_frames').pass, false);
  assert.equal(badEval.checks.find((c) => c.name === 'freeze_frames').pass, false);
});

test('end-to-end runAudioMix: wordless foley + ambience timed ducking + BGM sidechain ducking + loudnorm', { skip: !HAS_FFMPEG ? 'ffmpeg/ffprobe not available' : false }, async (t) => {
  const dir = await makeTmpDir(t, 'e2e-mix');
  const bgmPath = join(dir, 'bgm.wav');
  const ambPath = join(dir, 'rain.wav');
  const sfx1Path = join(dir, 'chime.wav');
  const sfx2Path = join(dir, 'swell.wav');
  const mixedPath = join(dir, 'master.wav');

  // Synthesize tiny deterministic WAV sources via FFmpeg lavfi
  await Promise.all([
    execFileAsync('ffmpeg', ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'sine=f=220:d=1.2:r=48000', '-ac', '2', bgmPath]),
    execFileAsync('ffmpeg', ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'anoisesrc=d=1.2:c=pink:r=48000:a=0.15', '-ac', '2', ambPath]),
    execFileAsync('ffmpeg', ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'sine=f=880:d=0.25:r=48000', '-ac', '2', sfx1Path]),
    execFileAsync('ffmpeg', ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'sine=f=440:d=0.4:r=48000', '-ac', '2', sfx2Path]),
  ]);

  const mixed = await runAudioMix({
    outputPath: mixedPath,
    durationSec: 1.2,
    projectAudio: {
      preset: 'ambient-cinema',
      tts: { enabled: false },
      bgm: { enabled: true, gainDb: -14, outroFadeOutSec: 0.3 },
      ambience: { enabled: true, gainDb: -18 },
      ambienceDucking: {
        enabled: true,
        windows: [{ startSec: 0.4, endSec: 0.9, duckDb: -12, fadeSec: 0.1 }],
      },
    },
    bgmPath,
    ambiencePath: ambPath,
    sfxEvents: [
      { atSec: 0.1, assetPath: sfx1Path, gainDb: -3, pan: -0.5 },
      { atSec: 0.45, assetPath: sfx2Path, gainDb: 0, pan: 0.5 },
    ],
  });

  assert.equal(mixed.buses.voice, false);
  assert.equal(mixed.buses.sfx, true);
  assert.equal(mixed.buses.ambience, true);
  assert.equal(mixed.buses.bgm, true);
  assert.equal(mixed.buses.bgmSidechainSource, 'sfx');
  assert.equal(mixed.buses.ambienceDuckingMode, 'envelope');
  assert.equal(mixed.probe.codec, 'pcm_s16le');
  assert.equal(mixed.probe.sampleRate, 48000);
  assert.equal(mixed.probe.channels, 2);
  assert(mixed.probe.durationSec >= 1.1 && mixed.probe.durationSec <= 1.35, `unexpected duration ${mixed.probe.durationSec}`);

  // Also test voice concat + pause + tempo stretch + postChain
  const voiceOut = join(dir, 'voice-master.wav');
  const rb = await probeRubberband();
  assert.equal(typeof rb, 'boolean');
  const voiceMix = await runAudioMix({
    outputPath: voiceOut,
    projectAudio: { preset: 'social-cinematic', tts: { pauseBetweenClausesMs: 120 } },
    voiceSegments: [
      { path: sfx1Path, tempo: 1.1 },
      { path: sfx2Path, tempo: 1.0 },
    ],
    bgmPath,
  });
  assert.equal(voiceMix.buses.voice, true);
  assert.equal(voiceMix.buses.bgmSidechainSource, 'voice');
  assert.equal(voiceMix.probe.channels, 2);
  assert(voiceMix.probe.durationSec > 0.5);
});

test('end-to-end runVideoQa: passes valid MP4, fails black & frozen MP4s, generates contact sheet & comparison PNGs', { skip: !HAS_FFMPEG ? 'ffmpeg/ffprobe not available' : false }, async (t) => {
  const dir = await makeTmpDir(t, 'e2e-qa');
  const validMp4 = join(dir, 'valid.mp4');
  const variantMp4 = join(dir, 'variant.mp4');
  const blackMp4 = join(dir, 'black.mp4');
  const frozenMp4 = join(dir, 'frozen.mp4');

  await Promise.all([
    // Valid 1s animated test pattern + -16 LUFS loudnorm audio
    execFileAsync('ffmpeg', [
      '-hide_banner', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=duration=1:size=320x180:rate=24',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1:sample_rate=48000',
      '-af', 'loudnorm=I=-16:TP=-1.5:LRA=6',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '24',
      '-c:a', 'aac', '-ar', '48000', '-b:a', '128k', '-shortest',
      validMp4,
    ]),
    // Second animated MP4 for side-by-side comparison
    execFileAsync('ffmpeg', [
      '-hide_banner', '-y',
      '-f', 'lavfi', '-i', 'smptebars=duration=1:size=320x180:rate=24',
      '-f', 'lavfi', '-i', 'sine=frequency=660:duration=1:sample_rate=48000',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '24',
      '-c:a', 'aac', '-b:a', '128k', '-shortest',
      variantMp4,
    ]),
    // Deliberately black MP4 (0.3s black followed by 0.7s animated)
    execFileAsync('ffmpeg', [
      '-hide_banner', '-y',
      '-f', 'lavfi', '-i', 'color=c=black:s=320x180:d=0.3:r=24',
      '-f', 'lavfi', '-i', 'testsrc2=duration=0.7:size=320x180:rate=24',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1:sample_rate=48000',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
      '-map', '[v]', '-map', '2:a',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '24',
      '-c:a', 'aac', '-b:a', '128k', '-shortest',
      blackMp4,
    ]),
    // Deliberately frozen MP4 (1.0s solid blue frame)
    execFileAsync('ffmpeg', [
      '-hide_banner', '-y',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=1.0:r=24',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1:sample_rate=48000',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '24',
      '-c:a', 'aac', '-b:a', '128k', '-shortest',
      frozenMp4,
    ]),
  ]);

  // 1. Valid MP4 passes + produces both contact sheet and side-by-side comparison PNGs
  const qaPass = await runVideoQa({
    videoPath: validMp4,
    compareWithPath: variantMp4,
    contactSheetFps: 2,
    cacheDir: join(dir, 'qa-cache'),
    expected: {
      width: 320,
      height: 180,
      fps: 24,
      durationSec: 1.0,
      targetLUFS: -16.0,
      lufsTolerance: 4.0,
      maxTruePeakDBTP: -0.5,
      maxAvDriftSec: 0.25,
    },
  });

  assert.equal(qaPass.pass, true, `expected valid MP4 to pass, checks=${JSON.stringify(qaPass.checks)}`);
  assert.equal(qaPass.blackIntervals.length, 0);
  assert.equal(qaPass.freezeIntervals.length, 0);
  assert.equal(qaPass.metrics.video.width, 320);
  assert.equal(qaPass.metrics.video.height, 180);
  assert.equal(qaPass.metrics.audio.sampleRate, 48000);
  assert.equal(typeof qaPass.metrics.loudness.integratedLUFS, 'number');
  assert.equal(typeof qaPass.metrics.loudness.truePeakDBTP, 'number');
  assert.equal(qaPass.images.length, 2);

  for (const img of qaPass.images) {
    assert.equal(img.mimeType, 'image/png');
    const decoded = Buffer.from(img.data, 'base64');
    assert(decoded.length > 100, `expected non-empty PNG for ${img.label}`);
    assert.deepEqual(decoded.subarray(0, 8), PNG_MAGIC, `${img.label} must be a valid PNG`);
  }
  assert.deepEqual(qaPass.images.map((i) => i.label), ['contact-sheet', 'compare']);

  // 2. Black-frame MP4 fails black_frames check
  const qaBlack = await runVideoQa({ videoPath: blackMp4 });
  assert.equal(qaBlack.pass, false);
  assert(qaBlack.blackIntervals.length >= 1, 'expected at least 1 black interval');
  assert.equal(qaBlack.checks.find((c) => c.name === 'black_frames').pass, false);

  // 3. Frozen MP4 fails freeze_frames check (even when freeze runs to EOF)
  const qaFrozen = await runVideoQa({ videoPath: frozenMp4 });
  assert.equal(qaFrozen.pass, false);
  assert(qaFrozen.freezeIntervals.length >= 1, 'expected at least 1 freeze interval');
  assert.equal(qaFrozen.checks.find((c) => c.name === 'freeze_frames').pass, false);
});

test('createPi3dOpenFilmPage emits strictly offline, zero-CDN, zero-eval HTML exposing window.film', () => {
  const html = createPi3dOpenFilmPage({
    sceneRelPath: '../scenes/hero.pi3d',
    stageEngineRelPath: './vendor/stage-engine.js',
    durationSec: 8.5,
    width: 1920,
    height: 1080,
    qualityPreset: 'ultra',
  });

  // Strict offline / CSP compliance: zero external URLs, zero eval/Function
  assert.doesNotMatch(html, /https?:\/\//i);
  assert.doesNotMatch(html, /\/\/cdn/i);
  assert.doesNotMatch(html, /\beval\s*\(/);
  assert.doesNotMatch(html, /\bnew\s+Function\b/);
  assert.doesNotMatch(html, /unsafe-eval/i);
  assert.match(html, /Content-Security-Policy/);

  // OpenFilm + stage-engine contract (canonical Stage3DEngine + applyDocument + preset normalization)
  assert.match(html, /import \* as StageModule from "\.\/vendor\/stage-engine\.js"/);
  assert.match(html, /StageModule\.Stage3DEngine/);
  assert.match(html, /engine\.applyDocument/);
  assert.match(html, /loadWorkspaceAsset/);
  assert.match(html, /window\.film\s*=/);
  assert.match(html, /waitReady/);
  assert.match(html, /renderDeterministicFrame/);
  assert.match(html, /"sceneRelPath":"\.\.\/scenes\/hero\.pi3d"/);
  assert.match(html, /"durationSec":8\.5/);
  assert.match(html, /"qualityPreset":"cinema"/);

  // Verify the emitted module script parses with zero JS syntax/regex errors
  const scriptMatch = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'OpenFilm page must contain <script type="module">');
  const withoutImport = scriptMatch[1].replace(/^\s*import\s+\*\s+as\s+StageModule\s+from\s+[^;]+;\s*/m, 'const StageModule = {};\n');
  assert.doesNotThrow(() => new Function(withoutImport), 'Emitted module script must be syntactically valid JS');

  const studioHtml = createPi3dOpenFilmPage({
    sceneRelPath: './hero.pi3d',
    stageEngineRelPath: './stage-engine.js',
    qualityPreset: 'studio',
  });
  assert.match(studioHtml, /"qualityPreset":"studio"/);

  const draftHtml = createPi3dOpenFilmPage({
    sceneRelPath: './hero.pi3d',
    stageEngineRelPath: './stage-engine.js',
    qualityPreset: 'draft',
  });
  assert.match(draftHtml, /"qualityPreset":"draft"/);

  // Reject remote CDN paths
  assert.throws(
    () => createPi3dOpenFilmPage({ sceneRelPath: 'https://cdn.example.com/a.pi3d', stageEngineRelPath: './stage-engine.js' }),
    /local offline relative path/,
  );
  assert.throws(
    () => createPi3dOpenFilmPage({ sceneRelPath: './a.pi3d', stageEngineRelPath: '//cdn.example.com/stage-engine.js' }),
    /local offline relative path/,
  );
});

test('resolveH264EncoderArgs selects h264_videotoolbox on macOS when available and falls back to libx264 cleanly', async () => {
  const macHw = await resolveH264EncoderArgs({
    preferHardware: true,
    crf: 18,
    bt709: true,
    platform: 'darwin',
    availableEncoders: { h264_videotoolbox: true, libx264: true },
  });
  assert.equal(macHw.encoder, 'h264_videotoolbox');
  assert.equal(macHw.hardware, true);
  assert(macHw.args.includes('h264_videotoolbox'));
  assert(macHw.args.includes('yuv420p'));
  assert(macHw.args.includes('bt709'));
  assert(macHw.args.includes('+faststart'));

  const linuxFallback = await resolveH264EncoderArgs({
    preferHardware: true,
    crf: 20,
    bt709: true,
    platform: 'linux',
    availableEncoders: { h264_videotoolbox: true, libx264: true },
  });
  assert.equal(linuxFallback.encoder, 'libx264');
  assert.equal(linuxFallback.hardware, false);
  assert(linuxFallback.args.includes('libx264'));
  assert(linuxFallback.args.includes('20'));
  assert(linuxFallback.args.includes('yuv420p'));
  assert(linuxFallback.args.includes('bt709'));
  assert(linuxFallback.args.includes('+faststart'));

  const macNoVtFallback = await resolveH264EncoderArgs({
    preferHardware: true,
    crf: 18,
    bt709: false,
    platform: 'darwin',
    availableEncoders: { h264_videotoolbox: false, libx264: true },
  });
  assert.equal(macNoVtFallback.encoder, 'libx264');
  assert.equal(macNoVtFallback.hardware, false);
  assert(!macNoVtFallback.args.includes('bt709'));
  assert(macNoVtFallback.args.includes('+faststart'));
});

test('two-pass loudnorm parser, filter builder, and end-to-end LUFS ± 0.5 & true-peak accuracy', { skip: !HAS_FFMPEG ? 'ffmpeg/ffprobe not available' : false }, async (t) => {
  const sampleJson = parseLoudnormJson('info\n{\n  "input_i": "-21.4",\n  "input_tp": "-3.2",\n  "input_lra": "4.5",\n  "input_thresh": "-31.5",\n  "target_offset": "0.1"\n}\n');
  assert.equal(sampleJson.input_i, -21.4);
  const f2 = buildTwoPassLoudnormFilter({ targetLUFS: -14, truePeakDBTP: -1, targetLRA: 7, measured: sampleJson });
  assert.match(f2, /measured_I=-21\.4/);
  assert.match(f2, /linear=true/);

  const dir = await makeTmpDir(t, 'e2e-twopass');
  const voicePath = join(dir, 'voice.wav');
  const bgmPath = join(dir, 'bgm.wav');
  const outPath = join(dir, 'master-twopass.wav');

  await Promise.all([
    execFileAsync('ffmpeg', ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'sine=f=300:d=3.5:r=48000', '-af', 'volume=-18dB', '-ac', '2', voicePath]),
    execFileAsync('ffmpeg', ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'sine=f=180:d=3.5:r=48000', '-af', 'volume=-20dB', '-ac', '2', bgmPath]),
  ]);

  const mixed = await runAudioMix({
    outputPath: outPath,
    durationSec: 3.5,
    twoPassLoudnorm: true,
    projectAudio: {
      preset: 'social-cinematic', // targetLUFS: -14.0, truePeakDBTP: -1.0
      bgm: { enabled: true, gainDb: -16, outroFadeOutSec: 0.4 },
    },
    voiceSegments: [{ path: voicePath }],
    bgmPath,
  });

  assert.equal(mixed.loudness.twoPass, true);
  assert(
    Math.abs(mixed.loudness.integratedLUFS - -14.0) <= 0.5,
    `expected integratedLUFS within -14.0 ± 0.5, got ${mixed.loudness.integratedLUFS}`,
  );
  assert(
    mixed.loudness.truePeakDBTP <= -1.0,
    `expected truePeakDBTP <= -1.0, got ${mixed.loudness.truePeakDBTP}`,
  );
});

test('QA checks: audio clipping, silence ratio, exact frameCount, bt709, and subtitle pixel visibility analyzer', () => {
  const probe = parseFfprobeOutput({
    format: { format_name: 'mov,mp4', duration: '2.000' },
    streams: [
      {
        codec_type: 'video',
        codec_name: 'h264',
        pix_fmt: 'yuv420p',
        width: 1920,
        height: 1080,
        avg_frame_rate: '30/1',
        nb_frames: '60',
        duration: '2.000',
        color_space: 'bt709',
        color_primaries: 'bt709',
        color_transfer: 'bt709',
      },
      { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, duration: '2.000' },
    ],
  });

  const scan = parseFfmpegQaStderr(
    'frame=   60 fps=0.0\n' +
    '[silencedetect] silence_start: 0.0\n' +
    '[silencedetect] silence_end: 1.5 | silence_duration: 1.5\n' +
    '[Parsed_volumedetect] max_volume: -0.1 dB\n' +
    'Summary:\n  Integrated loudness:\n    I: -14.0 LUFS\n  True peak:\n    Peak: -0.1 dBFS\n',
    2.0,
    2.0,
  );
  assert.equal(scan.audioStats.clippingDetected, true);
  assert.equal(scan.audioStats.silenceRatio, 0.75);

  const evalRes = evaluateQaChecks(
    { ...probe, decodedFrames: 60, loudness: scan.loudness, audioStats: scan.audioStats },
    scan,
    {
      frameCount: 60,
      requireBt709: true,
      allowAudioClipping: false,
      maxSilenceRatio: 0.5,
    },
    true,
  );
  assert.equal(evalRes.checks.find((c) => c.name === 'frame_count').pass, true);
  assert.equal(evalRes.checks.find((c) => c.name === 'bt709').pass, true);
  assert.equal(evalRes.checks.find((c) => c.name === 'audio_clipping').pass, false);
  assert.equal(evalRes.checks.find((c) => c.name === 'audio_silence_ratio').pass, false);

  // Pure RGB24 subtitle visibility check: solid dark frame = invisible; white glyph pixels on dark bg = visible
  const darkBuf = Buffer.alloc(40 * 20 * 3, 18);
  const darkStats = analyzeSubtitleRegionRgb24(darkBuf, 40, 20);
  assert.equal(darkStats.visible, false);

  const withGlyph = Buffer.from(darkBuf);
  for (let i = 0; i < 40; i++) {
    withGlyph[i * 3] = 250;
    withGlyph[i * 3 + 1] = 250;
    withGlyph[i * 3 + 2] = 250;
  }
  const glyphStats = analyzeSubtitleRegionRgb24(withGlyph, 40, 20);
  assert.equal(glyphStats.visible, true);
});

test('T07: PTS monotonicity analyzer & real A/V flash-pulse sync (<=30ms pass vs 80ms shifted negative counterexample)', async (t) => {
  const goodPts = analyzeFramePtsIntervals([0, 1 / 24, 2 / 24, 3 / 24], 24);
  assert.equal(goodPts.monotonic, true);
  assert.equal(goodPts.nonMonotonicCount, 0);
  assert.ok((goodPts.maxJitterSec ?? 1) < 0.001);

  const dupPts = analyzeFramePtsIntervals([0, 1 / 24, 1 / 24, 3 / 24], 24);
  assert.equal(dupPts.monotonic, false);
  assert.equal(dupPts.nonMonotonicCount, 1);

  if (!HAS_FFMPEG) return;
  const dir = await makeTmpDir(t, 't07-sync');

  const fps = 24;
  const sampleRate = 48000;
  const totalSamples = sampleRate * 2;
  const buildSyncWav = (offsetSec) => {
    const dataSize = totalSamples * 2 * 2;
    const buf = Buffer.alloc(44 + dataSize);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + dataSize, 4);
    buf.write('WAVE', 8);
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(2, 22);
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * 4, 28);
    buf.writeUInt16LE(4, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(dataSize, 40);
    for (const tEvent of [0.5 + offsetSec, 1.5 + offsetSec]) {
      const startS = Math.max(0, Math.round(tEvent * sampleRate));
      const endS = Math.min(totalSamples, startS + Math.round(0.04 * sampleRate));
      for (let s = startS; s < endS; s++) {
        const val = Math.round(Math.sin((2 * Math.PI * 1000 * s) / sampleRate) * 24000);
        const off = 44 + s * 4;
        buf.writeInt16LE(val, off);
        buf.writeInt16LE(val, off + 2);
      }
    }
    return buf;
  };

  const syncedWav = join(dir, 'synced.wav');
  const shiftedWav = join(dir, 'shifted80ms.wav');
  await writeFile(syncedWav, buildSyncWav(0));
  await writeFile(shiftedWav, buildSyncWav(0.08));

  const encodeSyncSample = async (wavPath, outPath) => {
    await execFileAsync('ffmpeg', [
      '-hide_banner', '-y',
      '-f', 'lavfi', '-i', `color=c=black:s=160x96:r=${fps}:d=2`,
      '-i', wavPath,
      '-vf', `drawbox=x=0:y=0:w=160:h=96:color=white:t=fill:enable='eq(n,12)+eq(n,36)',scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv`,
      '-c:v', 'libx264', '-crf', '14', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv',
      '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
      '-t', '2', outPath,
    ]);
  };

  const syncedMp4 = join(dir, 'synced.mp4');
  const shiftedMp4 = join(dir, 'shifted.mp4');
  await encodeSyncSample(syncedWav, syncedMp4);
  await encodeSyncSample(shiftedWav, shiftedMp4);

  const measureEventSync = async (mp4Path) => {
    const { stdout: vRaw } = await execFileAsync(
      'ffmpeg',
      ['-hide_banner', '-v', 'error', '-i', mp4Path, '-vf', 'scale=16:16', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 },
    );
    const flashTimes = [];
    for (let f = 0; f < 48; f++) {
      const off = f * 256;
      if (off + 256 > vRaw.length) break;
      let sum = 0;
      for (let i = 0; i < 256; i++) sum += vRaw[off + i];
      if (sum / 256 > 180) flashTimes.push(f / fps);
    }

    const { stdout: aRaw } = await execFileAsync(
      'ffmpeg',
      ['-hide_banner', '-v', 'error', '-i', mp4Path, '-f', 's16le', '-ac', '1', '-ar', '48000', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 },
    );
    const burstTimes = [];
    let inBurst = false;
    for (let s = 0; s * 2 < aRaw.length; s++) {
      const amp = Math.abs(aRaw.readInt16LE(s * 2));
      if (!inBurst && amp > 8000) {
        burstTimes.push(s / 48000);
        inBurst = true;
      } else if (inBurst && amp < 1000 && s > Math.round((burstTimes.at(-1) + 0.06) * 48000)) {
        inBurst = false;
      }
    }
    assert.equal(flashTimes.length, 2);
    assert.equal(burstTimes.length, 2);
    return flashTimes.map((vt, i) => Math.abs(vt - burstTimes[i]));
  };

  const syncedDrifts = await measureEventSync(syncedMp4);
  assert.ok(syncedDrifts.every((d) => d <= 0.03), `Expected synced event drifts <= 0.03s, got ${syncedDrifts}`);

  const shiftedDrifts = await measureEventSync(shiftedMp4);
  assert.ok(shiftedDrifts.every((d) => d > 0.05), `Expected 80ms shifted counterexample to exceed 30ms threshold, got ${shiftedDrifts}`);

  const qa = await runVideoQa({
    videoPath: syncedMp4,
    expected: {
      fps: 24,
      frameCount: 48,
      frameCountTolerance: 0,
      durationSec: 2,
      requireBt709: true,
      requireAudio: true,
      maxAvDriftSec: 0.03,
      requireMonotonicPts: true,
      allowBlackFrames: true,
      allowFreezeFrames: true,
    },
  });
  assert.equal(qa.pass, true, JSON.stringify(qa.checks.filter((c) => !c.pass)));
});
