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

export function parseFfmpegQaStderr(stderr, videoDurationSec = null, audioDurationSec = null) {
  const text = String(stderr ?? '');
  const blackIntervals = [];
  const freezeIntervals = [];
  const silenceIntervals = [];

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

  // Parse silencedetect intervals (including unclosed silence reaching EOF)
  let pendingSilenceStart = null;
  const silenceRe = /silence_(start|end):\s*([+-]?\d+(?:\.\d+)?)(?:\s*\|\s*silence_duration:\s*([+-]?\d+(?:\.\d+)?))?/g;
  for (const m of text.matchAll(silenceRe)) {
    const kind = m[1];
    const value = Number(m[2]);
    if (!Number.isFinite(value)) continue;
    if (kind === 'start') {
      pendingSilenceStart = value;
    } else if (kind === 'end') {
      const dur = m[3] !== undefined && Number.isFinite(Number(m[3]))
        ? Number(m[3])
        : (pendingSilenceStart !== null ? Math.max(0, value - pendingSilenceStart) : 0);
      const startSec = pendingSilenceStart ?? Math.max(0, value - dur);
      silenceIntervals.push({
        startSec: round3(startSec),
        endSec: round3(value),
        durationSec: round3(dur),
      });
      pendingSilenceStart = null;
    }
  }
  const effectiveAudioDur = audioDurationSec ?? videoDurationSec;
  if (pendingSilenceStart !== null && effectiveAudioDur != null && effectiveAudioDur >= pendingSilenceStart) {
    silenceIntervals.push({
      startSec: round3(pendingSilenceStart),
      endSec: round3(effectiveAudioDur),
      durationSec: round3(Math.max(0, effectiveAudioDur - pendingSilenceStart)),
    });
  }

  // Parse volumedetect max_volume / mean_volume
  let maxVolumeDb = null;
  let meanVolumeDb = null;
  const maxVolMatch = text.match(/max_volume:\s*([+-]?\d+(?:\.\d+)?)\s*dB/i);
  if (maxVolMatch) maxVolumeDb = round3(Number(maxVolMatch[1]));
  const meanVolMatch = text.match(/mean_volume:\s*([+-]?\d+(?:\.\d+)?)\s*dB/i);
  if (meanVolMatch) meanVolumeDb = round3(Number(meanVolMatch[1]));

  const silenceDurationSec = round3(silenceIntervals.reduce((acc, s) => acc + (Number(s.durationSec) || 0), 0));
  const silenceRatio = effectiveAudioDur != null && effectiveAudioDur > 0
    ? round3(Math.min(1, silenceDurationSec / effectiveAudioDur))
    : null;

  // Decoded frame count from FFmpeg final status line
  let decodedFrames = null;
  const frameMatches = [...text.matchAll(/\bframe=\s*(\d+)\b/g)];
  if (frameMatches.length) {
    decodedFrames = Number(frameMatches.at(-1)[1]);
  }

  const peakDb = maxVolumeDb !== null ? maxVolumeDb : truePeakDBTP;
  const clippingDetected = peakDb !== null && peakDb >= -0.3;

  return {
    blackIntervals,
    freezeIntervals,
    silenceIntervals,
    loudness: {
      integratedLUFS,
      lraLU,
      truePeakDBTP,
    },
    audioStats: {
      maxVolumeDb,
      meanVolumeDb,
      silenceDurationSec,
      silenceRatio,
      clippingDetected,
    },
    decodedFrames,
  };
}

/**
 * Pure RGB24 subtitle-band pixel visibility analyzer.
 * Measures luminance contrast spread and bright/high-contrast glyph pixels inside the subtitle band.
 */
export function analyzeSubtitleRegionRgb24(rgbBuffer, width, height, options = {}) {
  const buf = Buffer.isBuffer(rgbBuffer) ? rgbBuffer : Buffer.from(rgbBuffer);
  const w = Math.max(1, Math.round(Number(width) || 1));
  const h = Math.max(1, Math.round(Number(height) || 1));
  const expectedPixels = Math.min(w * h, Math.floor(buf.length / 3));
  if (expectedPixels <= 0) {
    return {
      visible: false,
      pixelCount: 0,
      minLuma: 0,
      maxLuma: 0,
      meanLuma: 0,
      lumaStdDev: 0,
      contrastDelta: 0,
      brightPixelRatio: 0,
      highContrastPixelRatio: 0,
    };
  }

  const brightThreshold = Number.isFinite(Number(options.brightThreshold)) ? Number(options.brightThreshold) : 185;
  const minContrastDelta = Number.isFinite(Number(options.minContrastDelta)) ? Number(options.minContrastDelta) : 60;
  const minBrightPixelRatio = Number.isFinite(Number(options.minBrightPixelRatio)) ? Number(options.minBrightPixelRatio) : 0.002;

  let minLuma = 255;
  let maxLuma = 0;
  let sum = 0;
  let brightCount = 0;
  const lumas = new Float32Array(expectedPixels);

  for (let i = 0; i < expectedPixels; i++) {
    const o = i * 3;
    const y = 0.2126 * buf[o] + 0.7152 * buf[o + 1] + 0.0722 * buf[o + 2];
    lumas[i] = y;
    if (y < minLuma) minLuma = y;
    if (y > maxLuma) maxLuma = y;
    sum += y;
    if (y >= brightThreshold) brightCount++;
  }

  const meanLuma = sum / expectedPixels;
  let varSum = 0;
  let highContrastCount = 0;
  for (let i = 0; i < expectedPixels; i++) {
    const diff = lumas[i] - meanLuma;
    varSum += diff * diff;
    if (Math.abs(diff) >= 45) highContrastCount++;
  }
  const lumaStdDev = Math.sqrt(varSum / expectedPixels);
  const contrastDelta = maxLuma - minLuma;
  const brightPixelRatio = brightCount / expectedPixels;
  const highContrastPixelRatio = highContrastCount / expectedPixels;

  const visible =
    contrastDelta >= minContrastDelta &&
    (brightPixelRatio >= minBrightPixelRatio || highContrastPixelRatio >= minBrightPixelRatio);

  return {
    visible,
    pixelCount: expectedPixels,
    minLuma: round3(minLuma),
    maxLuma: round3(maxLuma),
    meanLuma: round3(meanLuma),
    lumaStdDev: round3(lumaStdDev),
    contrastDelta: round3(contrastDelta),
    brightPixelRatio: Math.round(brightPixelRatio * 100000) / 100000,
    highContrastPixelRatio: Math.round(highContrastPixelRatio * 100000) / 100000,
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

  if (exp.allowAudioClipping === false || Number.isFinite(Number(exp.maxClipPeakDBFS))) {
    const clipLimit = Number.isFinite(Number(exp.maxClipPeakDBFS)) ? Number(exp.maxClipPeakDBFS) : -0.3;
    const actualPeak = scan.audioStats?.maxVolumeDb ?? scan.loudness?.truePeakDBTP ?? null;
    const pass = actualPeak === null ? exp.requireAudio !== true : actualPeak < clipLimit;
    checks.push({
      name: 'audio_clipping',
      pass,
      actual: actualPeak,
      expected: `< ${clipLimit} dBFS`,
      message: actualPeak === null
        ? (pass ? 'No audio stream (clipping check not applicable)' : 'Missing audio stream')
        : pass
          ? `Audio peak ${actualPeak} dBFS is below clipping threshold (${clipLimit} dBFS)`
          : `Audio clipping detected: peak ${actualPeak} dBFS >= ${clipLimit} dBFS`,
    });
  }

  if (Number.isFinite(Number(exp.maxSilenceRatio))) {
    const maxRatio = Math.max(0, Math.min(1, Number(exp.maxSilenceRatio)));
    const actualRatio = scan.audioStats?.silenceRatio ?? null;
    const pass = actualRatio === null ? exp.requireAudio !== true : actualRatio <= maxRatio;
    checks.push({
      name: 'audio_silence_ratio',
      pass,
      actual: actualRatio,
      expected: `<= ${maxRatio}`,
      message: actualRatio === null
        ? (pass ? 'No audio stream (silence ratio not applicable)' : 'Missing audio stream')
        : pass
          ? `Audio silence ratio ${actualRatio} <= ${maxRatio}`
          : `Audio silence ratio ${actualRatio} exceeds limit ${maxRatio}`,
    });
  }

  if (Number.isFinite(Number(exp.frameCount))) {
    const targetFrames = Math.round(Number(exp.frameCount));
    const tol = Number.isFinite(Number(exp.frameCountTolerance)) ? Math.max(0, Math.round(Number(exp.frameCountTolerance))) : 0;
    const actualFrames = metrics.decodedFrames ?? metrics.video?.nbFrames ?? null;
    const pass = actualFrames !== null && Math.abs(actualFrames - targetFrames) <= tol;
    checks.push({
      name: 'frame_count',
      pass,
      actual: actualFrames,
      expected: tol > 0 ? `${targetFrames} +/- ${tol}` : targetFrames,
      message: pass
        ? `Frame count ${actualFrames} matches expected ${targetFrames}`
        : `Frame count ${actualFrames} outside expected ${targetFrames}${tol > 0 ? ` +/- ${tol}` : ''}`,
    });
  }

  if (exp.requireMonotonicPts === true || Number.isFinite(Number(exp.maxPtsJitterSec))) {
    const pts = metrics.ptsCheck ?? null;
    const maxJitter = Number.isFinite(Number(exp.maxPtsJitterSec)) ? Math.max(0, Number(exp.maxPtsJitterSec)) : 0.005;
    const pass = Boolean(pts && pts.monotonic && (pts.maxJitterSec === null || pts.maxJitterSec <= maxJitter));
    checks.push({
      name: 'pts_intervals',
      pass,
      actual: pts
        ? { count: pts.frameCount, monotonic: pts.monotonic, nonMonotonicCount: pts.nonMonotonicCount, maxJitterSec: pts.maxJitterSec }
        : null,
      expected: { monotonic: true, maxPtsJitterSec: maxJitter },
      message: !pts
        ? 'Frame PTS timestamps were not probed'
        : pass
          ? `All ${pts.frameCount} frame PTS timestamps are strictly monotonic (max jitter ${pts.maxJitterSec ?? 0}s <= ${maxJitter}s)`
          : `PTS interval check failed (nonMonotonic=${pts.nonMonotonicCount}, maxJitter=${pts.maxJitterSec}s > ${maxJitter}s)`,
    });
  }

  if (exp.requireBt709 === true) {
    const cs = metrics.video?.colorSpace ?? null;
    const cp = metrics.video?.colorPrimaries ?? null;
    const ct = metrics.video?.colorTransfer ?? null;
    const pass = cs === 'bt709' && cp === 'bt709' && ct === 'bt709';
    checks.push({
      name: 'bt709',
      pass,
      actual: { colorSpace: cs, colorPrimaries: cp, colorTransfer: ct },
      expected: { colorSpace: 'bt709', colorPrimaries: 'bt709', colorTransfer: 'bt709' },
      message: pass
        ? 'Color tags match broadcast bt709 (space/primaries/transfer)'
        : `Color tags do not match bt709 (space=${cs}, primaries=${cp}, transfer=${ct})`,
    });
  }

  if (Array.isArray(scan.subtitleChecks) && scan.subtitleChecks.length > 0) {
    const failedTs = scan.subtitleChecks.filter((s) => !s.visible).map((s) => s.timestampSec);
    const pass = failedTs.length === 0;
    checks.push({
      name: 'subtitle_visibility',
      pass,
      actual: { checked: scan.subtitleChecks.length, visible: scan.subtitleChecks.length - failedTs.length, failedTimestamps: failedTs },
      expected: `all ${scan.subtitleChecks.length} timestamp(s) visibly rendered`,
      message: pass
        ? `Subtitles visibly rendered at all ${scan.subtitleChecks.length} checked timestamp(s)`
        : `Subtitles not visibly detected at timestamp(s): ${failedTs.join(', ')}s`,
    });
  }

  return {
    pass: checks.every((c) => c.pass),
    checks,
  };
}

export function analyzeFramePtsIntervals(timestamps, expectedFps = null) {
  const valid = [];
  for (const raw of timestamps ?? []) {
    const n = Number(raw);
    if (Number.isFinite(n)) valid.push(n);
  }
  let nonMonotonicCount = 0;
  let maxJitterSec = 0;
  const expectedDelta = Number.isFinite(Number(expectedFps)) && Number(expectedFps) > 0 ? 1 / Number(expectedFps) : null;

  for (let i = 1; i < valid.length; i++) {
    const delta = valid[i] - valid[i - 1];
    if (delta <= 0) {
      nonMonotonicCount++;
    }
    if (expectedDelta !== null) {
      const jitter = Math.abs(delta - expectedDelta);
      if (jitter > maxJitterSec) maxJitterSec = jitter;
    }
  }

  return {
    frameCount: valid.length,
    monotonic: valid.length > 0 && nonMonotonicCount === 0,
    nonMonotonicCount,
    maxJitterSec: expectedDelta !== null && valid.length > 1 ? Math.round(maxJitterSec * 1_000_000) / 1_000_000 : null,
  };
}

async function probeFramePts(filePath, ffprobeBin, expectedFps = null) {
  const { stdout } = await execFileAsync(ffprobeBin, [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'frame=best_effort_timestamp_time,pkt_dts_time',
    '-of', 'json',
    filePath,
  ], { maxBuffer: 32 * 1024 * 1024 });
  const parsed = JSON.parse(stdout || '{}');
  const frames = Array.isArray(parsed.frames) ? parsed.frames : [];
  const timestamps = frames.map((f) => f.best_effort_timestamp_time ?? f.pkt_dts_time);
  return analyzeFramePtsIntervals(timestamps, expectedFps);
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

async function runSubtitleVisibilityChecks({ videoPath, videoWidth, videoHeight, subtitleCheck, ffmpegBin }) {
  const timestamps = Array.isArray(subtitleCheck?.timestamps)
    ? subtitleCheck.timestamps.map((t) => Number(t)).filter((t) => Number.isFinite(t) && t >= 0)
    : [];
  if (timestamps.length === 0 || !videoWidth || !videoHeight) return [];

  const region = subtitleCheck?.region ?? {};
  const xStart = Math.max(0, Math.min(0.95, Number(region.xStartRatio ?? 0.1)));
  const xEnd = Math.max(xStart + 0.05, Math.min(1, Number(region.xEndRatio ?? 0.9)));
  const yStart = Math.max(0, Math.min(0.95, Number(region.yStartRatio ?? 0.76)));
  const yEnd = Math.max(yStart + 0.05, Math.min(1, Number(region.yEndRatio ?? 0.98)));

  const cropX = Math.floor(videoWidth * xStart);
  const cropY = Math.floor(videoHeight * yStart);
  const cropW = Math.max(2, Math.floor(videoWidth * (xEnd - xStart)));
  const cropH = Math.max(2, Math.floor(videoHeight * (yEnd - yStart)));

  const results = [];
  for (const ts of timestamps) {
    const { stdout } = await execFileAsync(ffmpegBin, [
      '-hide_banner',
      '-v', 'error',
      '-ss', String(ts),
      '-i', videoPath,
      '-frames:v', '1',
      '-vf', `crop=${cropW}:${cropH}:${cropX}:${cropY}`,
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      'pipe:1',
    ], { encoding: 'buffer', maxBuffer: cropW * cropH * 4 + 65536 });

    const stats = analyzeSubtitleRegionRgb24(stdout, cropW, cropH, subtitleCheck);
    results.push({
      timestampSec: round3(ts),
      crop: { x: cropX, y: cropY, width: cropW, height: cropH },
      ...stats,
    });
  }
  return results;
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
  const silenceNoiseDb = Number.isFinite(Number(options?.silenceDetectNoiseDb)) ? Number(options.silenceDetectNoiseDb) : -45;
  const silenceDuration = Number.isFinite(Number(options?.silenceDetectDurationSec)) ? Number(options.silenceDetectDurationSec) : 0.35;

  const scanArgs = ['-hide_banner', '-xerror', '-i', videoPath];
  if (metrics.audio) {
    scanArgs.push('-af', `ebur128=peak=true,silencedetect=n=${silenceNoiseDb}dB:d=${silenceDuration},volumedetect`);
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

  const scan = parseFfmpegQaStderr(
    scanStderr,
    metrics.video?.durationSec ?? metrics.durationSec,
    metrics.audio?.durationSec ?? metrics.durationSec,
  );
  if (metrics.video && metrics.video.nbFrames === null && scan.decodedFrames !== null) {
    metrics.video.nbFrames = scan.decodedFrames;
  }

  const subtitleChecks = options?.subtitleCheck && metrics.video
    ? await runSubtitleVisibilityChecks({
        videoPath,
        videoWidth: metrics.video.width,
        videoHeight: metrics.video.height,
        subtitleCheck: options.subtitleCheck,
        ffmpegBin,
      })
    : [];
  scan.subtitleChecks = subtitleChecks;

  const shouldProbePts = Boolean(
    metrics.video &&
    (options?.expected?.requireMonotonicPts === true ||
      Number.isFinite(Number(options?.expected?.maxPtsJitterSec)) ||
      Number.isFinite(Number(options?.expected?.frameCount))),
  );
  const ptsCheck = shouldProbePts
    ? await probeFramePts(videoPath, ffprobeBin, options?.expected?.fps ?? metrics.video?.fps ?? null).catch(() => null)
    : null;

  const enrichedMetrics = {
    ...metrics,
    decodedFrames: scan.decodedFrames,
    loudness: scan.loudness,
    audioStats: scan.audioStats,
    ...(ptsCheck ? { ptsCheck } : {}),
    ...(subtitleChecks.length ? { subtitleChecks } : {}),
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
    silenceIntervals: scan.silenceIntervals,
    subtitleChecks,
    images,
  };
}
