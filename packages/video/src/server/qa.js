// Broadcast-grade automated video QA engine for @chengzhiyi/pi-video.
// Zero runtime dependencies: FFprobe stream inspection, FFmpeg -xerror decode & ebur128/blackdetect/freezedetect scan,
// threshold evaluation, continuity contact sheet PNG generation, and side-by-side comparison PNG compositing.

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const round3 = (n) => Math.round(n * 1000) / 1000;

export function parseFraction(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const s = raw.trim();
  const slash = s.indexOf('/');
  if (slash !== -1) {
    const num = Number(s.slice(0, slash));
    const den = Number(s.slice(slash + 1));
    if (Number.isFinite(num) && Number.isFinite(den) && den !== 0) return round3(num / den);
    return null;
  }
  const n = Number(s);
  return Number.isFinite(n) ? round3(n) : null;
}

export function parseFfprobeOutput(rawJson) {
  const data = typeof rawJson === 'string' ? JSON.parse(rawJson || '{}') : (rawJson ?? {});
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const format = data.format ?? {};
  const videoStream = streams.find((s) => s.codec_type === 'video') ?? null;
  const audioStream = streams.find((s) => s.codec_type === 'audio') ?? null;

  const formatDuration = Number.isFinite(Number(format.duration)) ? Number(format.duration) : null;
  const videoDuration = videoStream && Number.isFinite(Number(videoStream.duration))
    ? Number(videoStream.duration)
    : formatDuration;
  const audioDuration = audioStream && Number.isFinite(Number(audioStream.duration))
    ? Number(audioStream.duration)
    : (audioStream ? formatDuration : null);

  const fps = videoStream
    ? (parseFraction(videoStream.avg_frame_rate) || parseFraction(videoStream.r_frame_rate) || null)
    : null;
  const rawNbFrames = videoStream ? Number(videoStream.nb_frames) : NaN;
  const nbFrames = Number.isFinite(rawNbFrames) && rawNbFrames > 0
    ? rawNbFrames
    : (videoDuration != null && fps != null ? Math.round(videoDuration * fps) : null);

  const avDriftSec = videoDuration != null && audioDuration != null
    ? round3(Math.abs(videoDuration - audioDuration))
    : null;

  return {
    formatName: typeof format.format_name === 'string' ? format.format_name : null,
    durationSec: formatDuration != null ? round3(formatDuration) : (videoDuration != null ? round3(videoDuration) : null),
    bitRate: Number.isFinite(Number(format.bit_rate)) ? Number(format.bit_rate) : null,
    sizeBytes: Number.isFinite(Number(format.size)) ? Number(format.size) : null,
    video: videoStream
      ? {
          codec: videoStream.codec_name ?? null,
          pixFmt: videoStream.pix_fmt ?? null,
          width: Number(videoStream.width) || 0,
          height: Number(videoStream.height) || 0,
          fps,
          nbFrames,
          durationSec: videoDuration != null ? round3(videoDuration) : null,
          colorSpace: videoStream.color_space ?? null,
          colorTransfer: videoStream.color_transfer ?? null,
          colorPrimaries: videoStream.color_primaries ?? null,
        }
      : null,
    audio: audioStream
      ? {
          codec: audioStream.codec_name ?? null,
          sampleRate: Number(audioStream.sample_rate) || 0,
          channels: Number(audioStream.channels) || 0,
          channelLayout: audioStream.channel_layout ?? null,
          durationSec: audioDuration != null ? round3(audioDuration) : null,
          bitRate: Number.isFinite(Number(audioStream.bit_rate)) ? Number(audioStream.bit_rate) : null,
        }
      : null,
    avDriftSec,
  };
}

export function parseFfmpegQaStderr(stderr, videoDurationSec = null) {
  const text = String(stderr ?? '');
  const blackIntervals = [];
  const freezeIntervals = [];

  // Parse blackdetect intervals
  const blackRe = /black_start:([+-]?\d+(?:\.\d+)?)\s+black_end:([+-]?\d+(?:\.\d+)?)\s+black_duration:([+-]?\d+(?:\.\d+)?)/g;
  for (const m of text.matchAll(blackRe)) {
    blackIntervals.push({
      startSec: round3(Number(m[1])),
      endSec: round3(Number(m[2])),
      durationSec: round3(Number(m[3])),
    });
  }

  // Parse freezedetect intervals (including unclosed freeze reaching EOF)
  let pendingFreezeStart = null;
  let pendingFreezeDuration = null;
  const freezeLineRe = /lavfi\.freezedetect\.(freeze_start|freeze_duration|freeze_end):\s*([+-]?\d+(?:\.\d+)?)/g;
  for (const m of text.matchAll(freezeLineRe)) {
    const kind = m[1];
    const value = Number(m[2]);
    if (!Number.isFinite(value)) continue;
    if (kind === 'freeze_start') {
      if (pendingFreezeStart !== null) {
        const endSec = value;
        freezeIntervals.push({
          startSec: round3(pendingFreezeStart),
          endSec: round3(endSec),
          durationSec: round3(pendingFreezeDuration ?? Math.max(0, endSec - pendingFreezeStart)),
        });
      }
      pendingFreezeStart = value;
      pendingFreezeDuration = null;
    } else if (kind === 'freeze_duration') {
      pendingFreezeDuration = value;
    } else if (kind === 'freeze_end') {
      const startSec = pendingFreezeStart ?? Math.max(0, value - (pendingFreezeDuration ?? 0));
      const durationSec = pendingFreezeDuration ?? Math.max(0, value - startSec);
      freezeIntervals.push({
        startSec: round3(startSec),
        endSec: round3(value),
        durationSec: round3(durationSec),
      });
      pendingFreezeStart = null;
      pendingFreezeDuration = null;
    }
  }
  if (pendingFreezeStart !== null) {
    const endSec = videoDurationSec != null && videoDurationSec >= pendingFreezeStart
      ? videoDurationSec
      : (pendingFreezeDuration != null ? pendingFreezeStart + pendingFreezeDuration : pendingFreezeStart);
    const durationSec = pendingFreezeDuration ?? Math.max(0, endSec - pendingFreezeStart);
    freezeIntervals.push({
      startSec: round3(pendingFreezeStart),
      endSec: round3(endSec),
      durationSec: round3(durationSec),
    });
  }

  // Parse EBU R128 loudness Summary block first, falling back to last progress line if absent.
  let integratedLUFS = null;
  let lraLU = null;
  let truePeakDBTP = null;
  const summaryIdx = text.lastIndexOf('Summary:');
  if (summaryIdx !== -1) {
    const summary = text.slice(summaryIdx);
    const iMatch = summary.match(/Integrated loudness:\s*I:\s*([+-]?\d+(?:\.\d+)?)\s*LUFS/i);
    if (iMatch) integratedLUFS = round3(Number(iMatch[1]));
    const lraMatch = summary.match(/Loudness range:\s*LRA:\s*([+-]?\d+(?:\.\d+)?)\s*LU/i);
    if (lraMatch) lraLU = round3(Number(lraMatch[1]));
    const tpMatch = summary.match(/True peak:\s*Peak:\s*([+-]?\d+(?:\.\d+)?)\s*dBFS/i);
    if (tpMatch) truePeakDBTP = round3(Number(tpMatch[1]));
  }
  if (integratedLUFS === null) {
    const progressI = [...text.matchAll(/\bI:\s*([+-]?\d+(?:\.\d+)?)\s*LUFS/g)];
    if (progressI.length) integratedLUFS = round3(Number(progressI.at(-1)[1]));
  }
  if (truePeakDBTP === null) {
    const progressTp = [...text.matchAll(/\bTPK:\s*([+-]?\d+(?:\.\d+)?)\s*dBFS/g)];
    if (progressTp.length) truePeakDBTP = round3(Number(progressTp.at(-1)[1]));
  }

  // Decoded frame count from FFmpeg final status line
  let decodedFrames = null;
  const frameMatches = [...text.matchAll(/\bframe=\s*(\d+)\b/g)];
  if (frameMatches.length) {
    decodedFrames = Number(frameMatches.at(-1)[1]);
  }

  return {
    blackIntervals,
    freezeIntervals,
    loudness: {
      integratedLUFS,
      lraLU,
      truePeakDBTP,
    },
    decodedFrames,
  };
}

export function evaluateQaChecks(metrics, scan, expected = {}, decodeOk = true, decodeError = null) {
  const checks = [];
  const exp = expected && typeof expected === 'object' ? expected : {};

  checks.push({
    name: 'decode',
    pass: Boolean(decodeOk),
    actual: decodeOk ? 'ok' : (decodeError || 'failed'),
    expected: 'ok',
    message: decodeOk ? 'Decoded cleanly with -xerror' : `Decode failed: ${decodeError || 'unknown error'}`,
  });

  const hasVideo = Boolean(metrics.video && metrics.video.width > 0 && metrics.video.height > 0);
  checks.push({
    name: 'video_stream',
    pass: hasVideo,
    actual: hasVideo ? `${metrics.video.codec} ${metrics.video.width}x${metrics.video.height}` : null,
    expected: 'valid video stream',
    message: hasVideo ? `Video stream ${metrics.video.codec} ${metrics.video.width}x${metrics.video.height}` : 'Missing valid video stream',
  });

  const maxBlackIntervals = exp.allowBlackFrames === true ? Infinity : (Number.isFinite(Number(exp.maxBlackIntervals)) ? Number(exp.maxBlackIntervals) : 0);
  checks.push({
    name: 'black_frames',
    pass: scan.blackIntervals.length <= maxBlackIntervals,
    actual: scan.blackIntervals.length,
    expected: maxBlackIntervals === Infinity ? 'allowed' : `<= ${maxBlackIntervals}`,
    message: scan.blackIntervals.length === 0
      ? 'No black frame intervals detected'
      : `Detected ${scan.blackIntervals.length} black interval(s)`,
  });

  const maxFreezeIntervals = exp.allowFreezeFrames === true ? Infinity : (Number.isFinite(Number(exp.maxFreezeIntervals)) ? Number(exp.maxFreezeIntervals) : 0);
  checks.push({
    name: 'freeze_frames',
    pass: scan.freezeIntervals.length <= maxFreezeIntervals,
    actual: scan.freezeIntervals.length,
    expected: maxFreezeIntervals === Infinity ? 'allowed' : `<= ${maxFreezeIntervals}`,
    message: scan.freezeIntervals.length === 0
      ? 'No frozen frame intervals detected'
      : `Detected ${scan.freezeIntervals.length} freeze interval(s)`,
  });

  if (metrics.avDriftSec !== null || exp.maxAvDriftSec !== undefined) {
    const maxAvDriftSec = Number.isFinite(Number(exp.maxAvDriftSec)) ? Number(exp.maxAvDriftSec) : 0.25;
    const pass = metrics.avDriftSec === null ? exp.requireAudio !== true : metrics.avDriftSec <= maxAvDriftSec;
    checks.push({
      name: 'av_drift',
      pass,
      actual: metrics.avDriftSec,
      expected: `<= ${maxAvDriftSec}s`,
      message: metrics.avDriftSec === null
        ? (pass ? 'No audio stream (AV drift not applicable)' : 'Missing audio stream')
        : `AV duration drift ${metrics.avDriftSec}s (limit ${maxAvDriftSec}s)`,
    });
  }

  if (Number.isFinite(Number(exp.width))) {
    const target = Number(exp.width);
    const actual = metrics.video?.width ?? null;
    checks.push({
      name: 'width',
      pass: actual === target,
      actual,
      expected: target,
      message: actual === target ? `Width ${actual}px matches` : `Width ${actual}px != expected ${target}px`,
    });
  }

  if (Number.isFinite(Number(exp.height))) {
    const target = Number(exp.height);
    const actual = metrics.video?.height ?? null;
    checks.push({
      name: 'height',
      pass: actual === target,
      actual,
      expected: target,
      message: actual === target ? `Height ${actual}px matches` : `Height ${actual}px != expected ${target}px`,
    });
  }

  if (Number.isFinite(Number(exp.fps))) {
    const target = Number(exp.fps);
    const tol = Number.isFinite(Number(exp.fpsTolerance)) ? Math.max(0, Number(exp.fpsTolerance)) : 0.1;
    const actual = metrics.video?.fps ?? null;
    const pass = actual !== null && Math.abs(actual - target) <= tol;
    checks.push({
      name: 'fps',
      pass,
      actual,
      expected: `${target} +/- ${tol}`,
      message: pass ? `FPS ${actual} within tolerance` : `FPS ${actual} outside ${target} +/- ${tol}`,
    });
  }

  if (Number.isFinite(Number(exp.durationSec))) {
    const target = Number(exp.durationSec);
    const tol = Number.isFinite(Number(exp.durationToleranceSec)) ? Math.max(0, Number(exp.durationToleranceSec)) : 0.25;
    const actual = metrics.durationSec;
    const pass = actual !== null && Math.abs(actual - target) <= tol;
    checks.push({
      name: 'duration',
      pass,
      actual,
      expected: `${target}s +/- ${tol}s`,
      message: pass ? `Duration ${actual}s within tolerance` : `Duration ${actual}s outside ${target}s +/- ${tol}s`,
    });
  }

  if (Number.isFinite(Number(exp.targetLUFS))) {
    const target = Number(exp.targetLUFS);
    const tol = Number.isFinite(Number(exp.lufsTolerance)) ? Math.max(0, Number(exp.lufsTolerance)) : 1.5;
    const actual = scan.loudness.integratedLUFS;
    const pass = actual !== null && Math.abs(actual - target) <= tol;
    checks.push({
      name: 'loudness_lufs',
      pass,
      actual,
      expected: `${target} LUFS +/- ${tol}`,
      message: actual === null
        ? 'Could not measure integrated loudness (missing audio stream?)'
        : pass
          ? `Integrated loudness ${actual} LUFS within ${target} +/- ${tol}`
          : `Integrated loudness ${actual} LUFS outside ${target} +/- ${tol}`,
    });
  }

  if (Number.isFinite(Number(exp.maxTruePeakDBTP))) {
    const limit = Number(exp.maxTruePeakDBTP);
    const actual = scan.loudness.truePeakDBTP;
    const pass = actual !== null && actual <= limit;
    checks.push({
      name: 'true_peak_dbtp',
      pass,
      actual,
      expected: `<= ${limit} dBTP`,
      message: actual === null
        ? 'Could not measure true peak (missing audio stream?)'
        : pass
          ? `True peak ${actual} dBTP <= ${limit} dBTP`
          : `True peak ${actual} dBTP exceeds limit ${limit} dBTP`,
    });
  }

  return {
    pass: checks.every((c) => c.pass),
    checks,
  };
}

async function probeMedia(filePath, ffprobeBin) {
  const { stdout } = await execFileAsync(ffprobeBin, [
    '-v', 'error',
    '-show_format',
    '-show_streams',
    '-of', 'json',
    filePath,
  ], { maxBuffer: 8 * 1024 * 1024 });
  return parseFfprobeOutput(stdout);
}

async function renderContactSheet({
  videoPath,
  durationSec,
  fps,
  outPath,
  ffmpegBin,
  maxFrames = 36,
  cols = 4,
  tileWidth = 320,
}) {
  const safeFps = Math.max(0.1, Math.min(10, Number(fps)));
  const estFrames = Math.max(1, Math.min(maxFrames, Math.ceil(Math.max(0.2, durationSec || 1) * safeFps)));
  const gridCols = Math.min(estFrames, Math.max(1, Math.round(cols)));
  const gridRows = Math.max(1, Math.ceil(estFrames / gridCols));
  const safeWidth = Math.max(64, Math.round(tileWidth / 2) * 2);

  await execFileAsync(ffmpegBin, [
    '-hide_banner',
    '-y',
    '-i', videoPath,
    '-vf', `fps=${safeFps},scale=${safeWidth}:-2:flags=lanczos,tile=${gridCols}x${gridRows}:padding=4:margin=4:color=0x161616`,
    '-frames:v', '1',
    outPath,
  ], { maxBuffer: 16 * 1024 * 1024 });

  const bytes = await readFile(outPath);
  return {
    label: 'contact-sheet',
    path: outPath,
    mimeType: 'image/png',
    data: bytes.toString('base64'),
    bytes: bytes.length,
    grid: { cols: gridCols, rows: gridRows, fps: safeFps },
  };
}

async function renderComparisonSheet({
  videoPath,
  compareWithPath,
  durationA,
  durationB,
  outPath,
  ffmpegBin,
  sampleCount = 3,
  timestamps,
  tileWidth = 480,
  tileHeight = 270,
}) {
  const minDur = Math.max(0.05, Math.min(durationA || 1, durationB || 1));
  let points;
  if (Array.isArray(timestamps) && timestamps.length > 0) {
    points = timestamps
      .map((t) => Number(t))
      .filter((t) => Number.isFinite(t) && t >= 0)
      .map((t) => round3(Math.min(t, Math.max(0, minDur - 0.04))));
  } else {
    const count = Math.max(1, Math.min(6, Math.round(sampleCount)));
    points = count === 1
      ? [round3(minDur * 0.5)]
      : Array.from({ length: count }, (_, idx) => {
          const ratio = 0.15 + (0.7 * idx) / (count - 1);
          return round3(Math.min(minDur * ratio, Math.max(0, minDur - 0.04)));
        });
  }
  if (points.length === 0) points = [0];

  const w = Math.max(64, Math.round(tileWidth / 2) * 2);
  const h = Math.max(64, Math.round(tileHeight / 2) * 2);
  const inputArgs = [];
  const graph = [];
  const rowLabels = [];

  for (let i = 0; i < points.length; i++) {
    const ts = String(points[i]);
    const idxA = i * 2;
    const idxB = i * 2 + 1;
    inputArgs.push('-ss', ts, '-i', videoPath, '-ss', ts, '-i', compareWithPath);
    const scalePad = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=0x111111,setsar=1`;
    graph.push(`[${idxA}:v]${scalePad}[a${i}]`);
    graph.push(`[${idxB}:v]${scalePad}[b${i}]`);
    graph.push(`[a${i}][b${i}]hstack=inputs=2[row${i}]`);
    rowLabels.push(`[row${i}]`);
  }

  if (rowLabels.length === 1) {
    graph.push(`${rowLabels[0]}null[out]`);
  } else {
    graph.push(`${rowLabels.join('')}vstack=inputs=${rowLabels.length}[out]`);
  }

  await execFileAsync(ffmpegBin, [
    '-hide_banner',
    '-y',
    ...inputArgs,
    '-filter_complex', graph.join(';'),
    '-map', '[out]',
    '-frames:v', '1',
    outPath,
  ], { maxBuffer: 16 * 1024 * 1024 });

  const bytes = await readFile(outPath);
  return {
    label: 'compare',
    path: outPath,
    mimeType: 'image/png',
    data: bytes.toString('base64'),
    bytes: bytes.length,
    timestamps: points,
  };
}

/**
 * Runs broadcast-grade automated video QA against a media file.
 */
export async function runVideoQa(options) {
  const videoPath = typeof options?.videoPath === 'string' && options.videoPath.trim() ? options.videoPath.trim() : null;
  if (!videoPath) {
    throw Object.assign(new Error('videoPath is required for video QA'), { code: 'invalid_input', status: 400 });
  }
  const ffmpegBin = options?.ffmpegBin ?? 'ffmpeg';
  const ffprobeBin = options?.ffprobeBin ?? 'ffprobe';

  const metrics = await probeMedia(videoPath, ffprobeBin);

  const blackDuration = Number.isFinite(Number(options?.blackDetectDurationSec)) ? Number(options.blackDetectDurationSec) : 0.03;
  const blackPixTh = Number.isFinite(Number(options?.blackDetectPixTh)) ? Number(options.blackDetectPixTh) : 0.1;
  const freezeNoiseDb = Number.isFinite(Number(options?.freezeDetectNoiseDb)) ? Number(options.freezeDetectNoiseDb) : -55;
  const freezeDuration = Number.isFinite(Number(options?.freezeDetectDurationSec)) ? Number(options.freezeDetectDurationSec) : 0.5;

  const scanArgs = ['-hide_banner', '-xerror', '-i', videoPath];
  if (metrics.audio) {
    scanArgs.push('-af', 'ebur128=peak=true');
  }
  if (metrics.video) {
    scanArgs.push('-vf', `blackdetect=d=${blackDuration}:pix_th=${blackPixTh},freezedetect=n=${freezeNoiseDb}dB:d=${freezeDuration}`);
  }
  scanArgs.push('-f', 'null', '-');

  let decodeOk = true;
  let decodeError = null;
  let scanStderr = '';
  try {
    const res = await execFileAsync(ffmpegBin, scanArgs, { maxBuffer: 16 * 1024 * 1024 });
    scanStderr = res.stderr || '';
  } catch (error) {
    decodeOk = false;
    scanStderr = typeof error?.stderr === 'string' ? error.stderr : '';
    decodeError = (scanStderr.split('\n').filter(Boolean).slice(-3).join(' | ') || String(error?.message ?? error)).slice(0, 400);
  }

  const scan = parseFfmpegQaStderr(scanStderr, metrics.video?.durationSec ?? metrics.durationSec);
  if (metrics.video && metrics.video.nbFrames === null && scan.decodedFrames !== null) {
    metrics.video.nbFrames = scan.decodedFrames;
  }
  const enrichedMetrics = {
    ...metrics,
    decodedFrames: scan.decodedFrames,
    loudness: scan.loudness,
  };

  const { pass, checks } = evaluateQaChecks(enrichedMetrics, scan, options?.expected, decodeOk, decodeError);

  const images = [];
  const needsImages = Boolean(
    (Number.isFinite(Number(options?.contactSheetFps)) && Number(options.contactSheetFps) > 0 && metrics.video) ||
    (typeof options?.compareWithPath === 'string' && options.compareWithPath.trim() && metrics.video),
  );

  let tempDir = null;
  try {
    let artifactDir = null;
    if (needsImages) {
      if (typeof options?.cacheDir === 'string' && options.cacheDir.trim()) {
        artifactDir = options.cacheDir.trim();
        await mkdir(artifactDir, { recursive: true });
      } else {
        tempDir = await mkdtemp(join(tmpdir(), 'pi-video-qa-'));
        artifactDir = tempDir;
      }
    }

    const stem = basename(videoPath).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/\.[^.]+$/, '') || 'video';

    if (artifactDir && Number.isFinite(Number(options?.contactSheetFps)) && Number(options.contactSheetFps) > 0 && metrics.video) {
      const sheetPath = join(artifactDir, `${stem}-contact-sheet.png`);
      const sheet = await renderContactSheet({
        videoPath,
        durationSec: metrics.video.durationSec ?? metrics.durationSec ?? 1,
        fps: Number(options.contactSheetFps),
        outPath: sheetPath,
        ffmpegBin,
        maxFrames: options?.contactSheetMaxFrames ?? 36,
        cols: options?.contactSheetCols ?? 4,
        tileWidth: options?.contactSheetTileWidth ?? 320,
      });
      images.push(sheet);
    }

    if (artifactDir && typeof options?.compareWithPath === 'string' && options.compareWithPath.trim() && metrics.video) {
      const compareMetrics = await probeMedia(options.compareWithPath.trim(), ffprobeBin);
      const comparePath = join(artifactDir, `${stem}-compare.png`);
      const comparison = await renderComparisonSheet({
        videoPath,
        compareWithPath: options.compareWithPath.trim(),
        durationA: metrics.video.durationSec ?? metrics.durationSec ?? 1,
        durationB: compareMetrics.video?.durationSec ?? compareMetrics.durationSec ?? 1,
        outPath: comparePath,
        ffmpegBin,
        sampleCount: options?.compareSamples ?? 3,
        timestamps: options?.compareTimestamps,
        tileWidth: options?.compareTileWidth ?? 480,
        tileHeight: options?.compareTileHeight ?? 270,
      });
      images.push(comparison);
    }
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    pass,
    checks,
    metrics: enrichedMetrics,
    blackIntervals: scan.blackIntervals,
    freezeIntervals: scan.freezeIntervals,
    images,
  };
}
