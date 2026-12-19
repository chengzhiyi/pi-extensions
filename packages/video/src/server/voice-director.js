// Multi-character Voice Director workflow for @chengzhiyi/pi-video.
// Zero runtime dependencies: character voice casting, multi-take generation with raw take preservation,
// automated PCM16 speech anomaly detection, SHA-256 take locking (selected.json), single-line pickup
// regeneration, per-line manual edits (trim/fade/gap), FFmpeg speech DSP conditioning, master narration
// assembly, timing.json, and synchronized .vtt / .srt / .ass captions.

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { toSpokenText } from './audio-profile.js';
import { formatVttTimestamp, serializeVtt } from './captions.js';
import { assertGoogleCloudAdcOnly } from './google-cloud-tts.js';
import {
  DEFAULT_TTS_WORKERS,
  MAX_TTS_WORKERS,
  MIN_TTS_WORKERS,
  createTtsProviderRegistry,
  getTtsProvider,
  isTransientTtsError,
  validateWavBuffer,
} from './tts-parallel.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_VOICE_DIR = '.film/voice';
export const DEFAULT_CLIPPING_THRESHOLD_DB = -0.3;
export const DEFAULT_LOW_RMS_THRESHOLD_DB = -32.0;
export const DEFAULT_SILENCE_FRAME_DB = -45.0;
export const DEFAULT_MAX_SILENCE_RATIO = 0.55;
export const DEFAULT_MAX_TRAILING_SILENCE_SEC = 1.5;

const round3 = (n) => Math.round(n * 1000) / 1000;
const round4 = (n) => Math.round(n * 10000) / 10000;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

function sanitizeSegment(raw, fallback) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 48);
  return cleaned || fallback;
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function writeAtomicBuffer(targetPath, data) {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(5).toString('hex')}.part`;
  try {
    await writeFile(tmpPath, data);
    await rename(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function writeAtomicJson(targetPath, obj) {
  const payload = `${JSON.stringify(obj, null, 2)}\n`;
  await writeAtomicBuffer(targetPath, Buffer.from(payload, 'utf8'));
}

async function readFileIfExists(filePath) {
  try {
    return await readFile(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Parses a RIFF/WAVE buffer (supporting arbitrary chunks before `data`) and returns
 * format metadata plus mono-mixed normalized float samples [-1, 1].
 */
export function parseWavPcm(input) {
  const check = validateWavBuffer(input);
  if (!check.valid) {
    throw Object.assign(new Error(check.reason), { code: 'invalid_wav', status: 422 });
  }
  const buf = check.buffer;
  let audioFormat = 1;
  let channels = 1;
  let sampleRate = 24000;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    const bodyEnd = Math.min(buf.length, bodyStart + chunkSize);

    if (chunkId === 'fmt ' && bodyEnd - bodyStart >= 16) {
      audioFormat = buf.readUInt16LE(bodyStart);
      channels = Math.max(1, buf.readUInt16LE(bodyStart + 2));
      sampleRate = Math.max(1, buf.readUInt32LE(bodyStart + 4));
      bitsPerSample = buf.readUInt16LE(bodyStart + 14);
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataSize = Math.max(0, bodyEnd - bodyStart);
      break;
    }

    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (dataOffset === -1) {
    throw Object.assign(new Error('WAV buffer is missing a data chunk'), { code: 'invalid_wav', status: 422 });
  }

  const bytesPerSample = Math.max(1, Math.floor(bitsPerSample / 8));
  const frameBytes = bytesPerSample * channels;
  const numFrames = frameBytes > 0 ? Math.floor(dataSize / frameBytes) : 0;
  const durationSec = sampleRate > 0 ? numFrames / sampleRate : 0;

  const mono = new Float32Array(numFrames);
  for (let i = 0; i < numFrames; i++) {
    let sum = 0;
    const framePos = dataOffset + i * frameBytes;
    for (let ch = 0; ch < channels; ch++) {
      const pos = framePos + ch * bytesPerSample;
      let sample = 0;
      if (audioFormat === 3 && bitsPerSample === 32) {
        sample = buf.readFloatLE(pos);
      } else if (bitsPerSample === 16) {
        sample = buf.readInt16LE(pos) / 32768;
      } else if (bitsPerSample === 24) {
        const b0 = buf[pos];
        const b1 = buf[pos + 1];
        const b2 = buf[pos + 2];
        let val = b0 | (b1 << 8) | (b2 << 16);
        if (val & 0x800000) val |= ~0xffffff;
        sample = val / 8388608;
      } else if (bitsPerSample === 8) {
        sample = (buf[pos] - 128) / 128;
      } else if (bitsPerSample === 32) {
        sample = buf.readInt32LE(pos) / 2147483648;
      }
      sum += sample;
    }
    mono[i] = sum / channels;
  }

  return {
    audioFormat,
    channels,
    sampleRate,
    bitsPerSample,
    numFrames,
    durationSec,
    mono,
  };
}

/**
 * Counts CJK ideographs and Latin/numeric words in text to estimate natural speech duration bounds.
 */
export function countSpeechUnits(text) {
  const s = String(text ?? '').trim();
  const cjkMatches = s.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g) ?? [];
  const latinMatches = s.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g) ?? [];
  return {
    cjkChars: cjkMatches.length,
    wordCount: latinMatches.length,
    totalUnits: cjkMatches.length + latinMatches.length,
  };
}

/**
 * Pure automated speech anomaly analyzer over a WAV buffer + source dialogue text:
 * - peak clipping (>= -0.3 dBFS)
 * - low RMS (< -32 dBFS)
 * - excessive silence ratio / trailing silence
 * - duration vs CJK/word length ratio (flags likely truncated/skipped words or repeated/prompt-leak rambling)
 */
export function analyzeWavAudio(wavBuffer, text = '', options = {}) {
  const parsed = parseWavPcm(wavBuffer);
  const { mono, sampleRate, channels, bitsPerSample, durationSec, numFrames } = parsed;
  const speakingRate = clamp(Number(options.speakingRate ?? options.rate ?? 1.0) || 1.0, 0.25, 2.5);
  const clippingDb = Number.isFinite(Number(options.clippingThresholdDb)) ? Number(options.clippingThresholdDb) : DEFAULT_CLIPPING_THRESHOLD_DB;
  const lowRmsDb = Number.isFinite(Number(options.lowRmsThresholdDb)) ? Number(options.lowRmsThresholdDb) : DEFAULT_LOW_RMS_THRESHOLD_DB;
  const silenceFrameDb = Number.isFinite(Number(options.silenceFrameDb)) ? Number(options.silenceFrameDb) : DEFAULT_SILENCE_FRAME_DB;
  const maxSilenceRatio = Number.isFinite(Number(options.maxSilenceRatio)) ? Number(options.maxSilenceRatio) : DEFAULT_MAX_SILENCE_RATIO;
  const maxTrailingSilenceSec = Number.isFinite(Number(options.maxTrailingSilenceSec)) ? Number(options.maxTrailingSilenceSec) : DEFAULT_MAX_TRAILING_SILENCE_SEC;

  let peak = 0;
  let sumSq = 0;
  for (let i = 0; i < numFrames; i++) {
    const v = Math.abs(mono[i]);
    if (v > peak) peak = v;
    sumSq += mono[i] * mono[i];
  }
  const rms = numFrames > 0 ? Math.sqrt(sumSq / numFrames) : 0;
  const peakDb = peak > 0 ? round3(20 * Math.log10(peak)) : -120;
  const rmsDb = rms > 0 ? round3(20 * Math.log10(rms)) : -120;

  // Frame-level silence analysis (20 ms windows)
  const frameLen = Math.max(1, Math.round(sampleRate * 0.02));
  const frameCount = Math.max(1, Math.ceil(numFrames / frameLen));
  const silenceLinear = 10 ** (silenceFrameDb / 20);
  let silentFrames = 0;
  let firstActiveFrame = -1;
  let lastActiveFrame = -1;

  for (let f = 0; f < frameCount; f++) {
    const start = f * frameLen;
    const end = Math.min(numFrames, start + frameLen);
    let fSq = 0;
    for (let i = start; i < end; i++) fSq += mono[i] * mono[i];
    const fRms = end > start ? Math.sqrt(fSq / (end - start)) : 0;
    if (fRms < silenceLinear) {
      silentFrames++;
    } else {
      if (firstActiveFrame === -1) firstActiveFrame = f;
      lastActiveFrame = f;
    }
  }

  const silenceRatio = round4(silentFrames / frameCount);
  const leadingSilenceSec = firstActiveFrame === -1 ? round3(durationSec) : round3((firstActiveFrame * frameLen) / sampleRate);
  const trailingSilenceSec = lastActiveFrame === -1
    ? round3(durationSec)
    : round3(Math.max(0, durationSec - ((lastActiveFrame + 1) * frameLen) / sampleRate));
  const activeDurationSec = round3(Math.max(0, durationSec - leadingSilenceSec - trailingSilenceSec));

  const units = countSpeechUnits(text);
  // Typical speech rates: CJK ~3.2..5.5 chars/sec (fast up to 8, slow down to 1.6); English ~2.0..3.6 words/sec (fast up to 6, slow down to 0.9)
  const minExpectedSec = units.totalUnits > 0
    ? round3(Math.max(0.2, (units.cjkChars / 11.0 + units.wordCount / 7.5) / speakingRate))
    : 0;
  const maxExpectedSec = units.totalUnits > 0
    ? round3(Math.max(1.8, ((units.cjkChars / 1.4 + units.wordCount / 0.8) + 1.5) / speakingRate))
    : null;

  const anomalies = [];

  if (durationSec <= 0.05 || firstActiveFrame === -1) {
    anomalies.push({
      code: 'silent_audio',
      severity: 'error',
      message: `Audio appears completely silent or empty (${round3(durationSec)}s, RMS ${rmsDb} dBFS)`,
      value: rmsDb,
      threshold: silenceFrameDb,
    });
  } else {
    if (peakDb >= clippingDb) {
      anomalies.push({
        code: 'clipping',
        severity: 'warning',
        message: `Peak level ${peakDb} dBFS >= ${clippingDb} dBFS clipping threshold`,
        value: peakDb,
        threshold: clippingDb,
      });
    }
    if (rmsDb < lowRmsDb) {
      anomalies.push({
        code: 'low_rms',
        severity: 'warning',
        message: `Average RMS ${rmsDb} dBFS is below ${lowRmsDb} dBFS`,
        value: rmsDb,
        threshold: lowRmsDb,
      });
    }
    if (silenceRatio > maxSilenceRatio || trailingSilenceSec > maxTrailingSilenceSec) {
      anomalies.push({
        code: 'excessive_silence',
        severity: 'warning',
        message: `Excessive silence (ratio=${silenceRatio}, trailing=${trailingSilenceSec}s)`,
        value: { silenceRatio, trailingSilenceSec },
        threshold: { maxSilenceRatio, maxTrailingSilenceSec },
      });
    }
    if (units.totalUnits >= 4) {
      if (activeDurationSec < minExpectedSec) {
        anomalies.push({
          code: 'likely_truncated',
          severity: 'error',
          message: `Active speech (${activeDurationSec}s) is far shorter than expected minimum (${minExpectedSec}s) for ${units.cjkChars} CJK chars / ${units.wordCount} words — likely missing words or skipped sentence`,
          value: activeDurationSec,
          threshold: minExpectedSec,
        });
      }
      if (maxExpectedSec !== null && activeDurationSec > maxExpectedSec) {
        anomalies.push({
          code: 'likely_rambling',
          severity: 'warning',
          message: `Active speech (${activeDurationSec}s) exceeds expected maximum (${maxExpectedSec}s) for ${units.cjkChars} CJK chars / ${units.wordCount} words — likely repeated sentence or prompt leak`,
          value: activeDurationSec,
          threshold: maxExpectedSec,
        });
      }
    }
  }

  let qualityScore = 100;
  for (const a of anomalies) {
    qualityScore -= a.severity === 'error' ? 40 : 18;
  }
  // Small bonus for centered healthy RMS around -18 dBFS and low trailing silence
  qualityScore -= Math.min(10, Math.abs(rmsDb - -18) * 0.4);
  qualityScore = Math.max(0, Math.round(qualityScore * 10) / 10);

  return {
    sampleRate,
    channels,
    bitsPerSample,
    durationSec: round3(durationSec),
    activeDurationSec,
    peakDb,
    rmsDb,
    silenceRatio,
    leadingSilenceSec,
    trailingSilenceSec,
    cjkChars: units.cjkChars,
    wordCount: units.wordCount,
    expectedDurationRangeSec: units.totalUnits > 0 ? [minExpectedSec, maxExpectedSec] : null,
    anomalies,
    qualityScore,
  };
}

/**
 * Formats non-negative seconds into SubRip (.srt) timestamp `HH:MM:SS,mmm`.
 */
export function formatSrtTimestamp(seconds) {
  return formatVttTimestamp(seconds).replace('.', ',');
}

/**
 * Formats non-negative seconds into Advanced SubStation Alpha (.ass) timestamp `H:MM:SS.cc`.
 */
export function formatAssTimestamp(seconds) {
  const n = Math.max(0, Number(seconds) || 0);
  const totalCs = Math.round(n * 100);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hours = Math.floor(totalMin / 60);
  return `${hours}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

export function serializeSrt(cues) {
  const blocks = [];
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    blocks.push(`${i + 1}\n${formatSrtTimestamp(c.startSec)} --> ${formatSrtTimestamp(c.endSec)}\n${String(c.text ?? '')}`);
  }
  return `${blocks.join('\n\n')}\n`;
}

export function serializeAss(cues, {
  title = 'Narration',
  playResX = 1920,
  playResY = 1080,
  fontName = 'PingFang SC',
  fontSize = 54,
  marginV = 72,
} = {}) {
  const header = [
    '[Script Info]',
    `Title: ${String(title).replace(/[\r\n]+/g, ' ')}`,
    'ScriptType: v4.00+',
    `PlayResX: ${playResX}`,
    `PlayResY: ${playResY}`,
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${fontName},${fontSize},&H00FFFFFF,&H000000FF,&H00121212,&H80000000,0,0,0,0,100,100,0,0,1,2.5,1,2,80,80,${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  for (const c of cues) {
    const start = formatAssTimestamp(c.startSec);
    const end = formatAssTimestamp(c.endSec);
    const speaker = String(c.character ?? '').replace(/[,\r\n]+/g, ' ');
    const text = String(c.text ?? '').replace(/\r?\n/g, '\\N');
    header.push(`Dialogue: 0,${start},${end},Default,${speaker},0,0,0,,${text}`);
  }
  return `${header.join('\n')}\n`;
}

export function buildSpeechDspFilterChain(dsp = {}) {
  if (dsp === false || dsp?.enabled === false) return [];
  const filters = [];
  const highpassHz = Number.isFinite(Number(dsp?.highpassHz)) ? Number(dsp.highpassHz) : 80;
  if (highpassHz > 0) filters.push(`highpass=f=${highpassHz}`);

  const warmthGainDb = Number.isFinite(Number(dsp?.warmthGainDb)) ? Number(dsp.warmthGainDb) : 1.5;
  if (Math.abs(warmthGainDb) >= 0.05) {
    const warmthFreq = Number.isFinite(Number(dsp?.warmthFreqHz)) ? Number(dsp.warmthFreqHz) : 240;
    filters.push(`equalizer=f=${warmthFreq}:t=q:w=1.1:g=${warmthGainDb}`);
  }

  const deEssGainDb = Number.isFinite(Number(dsp?.deEssGainDb)) ? Number(dsp.deEssGainDb) : -3.0;
  if (Math.abs(deEssGainDb) >= 0.05) {
    const deEssFreq = Number.isFinite(Number(dsp?.deEssFreqHz)) ? Number(dsp.deEssFreqHz) : 6500;
    filters.push(`equalizer=f=${deEssFreq}:t=q:w=2.0:g=${deEssGainDb}`);
  }

  if (dsp?.limiter !== false) {
    const limitDb = Number.isFinite(Number(dsp?.limiterDb)) ? clamp(Number(dsp.limiterDb), -6, -0.1) : -1.0;
    const limitLinear = round4(10 ** (limitDb / 20));
    filters.push(`acompressor=threshold=0.1259:ratio=2.5:attack=8:release=120:makeup=1.2589`);
    filters.push(`alimiter=limit=${limitLinear}:attack=5:release=50:level=disabled`);
  }
  return filters;
}

/**
 * Pure builder for FFmpeg master narration assembly arguments (trim, fades, speech DSP, gap padding, concat).
 */
export function buildVoiceAssemblyArgs({
  entries,
  outputPath,
  sampleRate = 48000,
  channels = 2,
  dsp = {},
}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw Object.assign(new Error('At least one voice entry is required for assembly'), { code: 'invalid_input', status: 400 });
  }
  const sr = Math.max(8000, Math.round(Number(sampleRate) || 48000));
  const ch = Number(channels) === 1 ? 1 : 2;
  const layout = ch === 1 ? 'mono' : 'stereo';
  const norm = `aresample=${sr},aformat=sample_fmts=fltp:channel_layouts=${layout}`;
  const dspChain = buildSpeechDspFilterChain(dsp);

  const inputArgs = [];
  const graph = [];
  const segLabels = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    inputArgs.push('-i', entry.takePath);
    const chain = [norm];

    const trimStart = Math.max(0, Number(entry.edits?.trimStartSec) || 0);
    const trimEnd = Math.max(0, Number(entry.edits?.trimEndSec) || 0);
    const effectiveDur = Math.max(0.02, entry.rawDurationSec - trimStart - trimEnd);

    if (trimStart > 0 || trimEnd > 0) {
      chain.push(`atrim=start=${round4(trimStart)}:end=${round4(trimStart + effectiveDur)}`, 'asetpts=PTS-STARTPTS');
    }

    const fadeIn = Math.min(effectiveDur / 2, Math.max(0, Number(entry.edits?.fadeInSec) || 0));
    if (fadeIn > 0.001) {
      chain.push(`afade=t=in:st=0:d=${round4(fadeIn)}`);
    }
    const fadeOut = Math.min(effectiveDur / 2, Math.max(0, Number(entry.edits?.fadeOutSec) || 0));
    if (fadeOut > 0.001) {
      const fadeOutStart = Math.max(0, effectiveDur - fadeOut);
      chain.push(`afade=t=out:st=${round4(fadeOutStart)}:d=${round4(fadeOut)}`);
    }

    const gapAfter = Math.max(0, Number(entry.edits?.gapAfterSec) || 0);
    if (gapAfter > 0.0005 && i < entries.length - 1) {
      chain.push(`apad=pad_dur=${round4(gapAfter)}`);
    }

    const label = `vline_${i}`;
    graph.push(`[${i}:a]${chain.join(',')}[${label}]`);
    segLabels.push(`[${label}]`);
  }

  const concatLabel = segLabels.length === 1 ? segLabels[0] : '[voice_concat]';
  if (segLabels.length > 1) {
    graph.push(`${segLabels.join('')}concat=n=${segLabels.length}:v=0:a=1[voice_concat]`);
  }

  if (dspChain.length > 0) {
    graph.push(`${concatLabel}${dspChain.join(',')}[out]`);
  } else {
    graph.push(`${concatLabel}anull[out]`);
  }

  const filterComplex = graph.join(';');
  const args = [
    '-hide_banner',
    '-y',
    ...inputArgs,
    '-filter_complex',
    filterComplex,
    '-map',
    '[out]',
    '-ar',
    String(sr),
    '-ac',
    String(ch),
    '-c:a',
    'pcm_s16le',
    outputPath,
  ];

  return { args, filterComplex };
}

function resolveCharacterProfile(characters, line, defaults = {}) {
  const charKey = typeof line.character === 'string' && line.character.trim()
    ? line.character.trim()
    : (typeof line.voiceKey === 'string' && line.voiceKey.trim() ? line.voiceKey.trim() : 'default');
  const cast = characters && typeof characters === 'object' && characters[charKey] && typeof characters[charKey] === 'object'
    ? characters[charKey]
    : {};

  const provider = String(line.provider ?? cast.provider ?? defaults.provider ?? 'google-cloud-gemini-tts').trim();
  const model = String(line.modelName ?? line.model ?? cast.modelName ?? cast.model ?? defaults.modelName ?? defaults.model ?? '').trim();
  const voiceName = String(line.voiceName ?? line.voiceId ?? cast.voiceName ?? cast.voiceId ?? defaults.voiceName ?? 'Aoede').trim();
  const languageCode = String(line.languageCode ?? cast.languageCode ?? defaults.languageCode ?? '').trim();
  const personaPrompt = String(cast.personaPrompt ?? cast.stylePrompt ?? defaults.personaPrompt ?? '').trim();
  const linePrompt = String(line.stylePrompt ?? line.direction ?? '').trim();
  const stylePrompt = [personaPrompt, linePrompt].filter(Boolean).join('\n');
  const speakingRate = Number(line.speakingRate ?? line.rate ?? cast.speakingRate ?? cast.rate ?? defaults.speakingRate ?? 1.0);
  const pitch = Number(line.pitch ?? cast.pitch ?? defaults.pitch ?? 0);

  return {
    character: charKey,
    provider,
    model,
    voiceName,
    languageCode,
    stylePrompt,
    speakingRate: Number.isFinite(speakingRate) && speakingRate > 0 ? speakingRate : 1.0,
    pitch: Number.isFinite(pitch) ? pitch : 0,
  };
}

function resolveSynthesisAdapter(providerName, synthesizeLine, providers, providerConfig) {
  assertGoogleCloudAdcOnly(providerConfig, { providerName });
  if (typeof synthesizeLine === 'function') return synthesizeLine;
  if (providers && typeof providers.get === 'function') {
    const found = providers.get(providerName);
    if (typeof found === 'function') return found;
  } else if (providers && typeof providers === 'object' && typeof providers[providerName] === 'function') {
    return providers[providerName];
  }
  const builtIn = getTtsProvider(providerName);
  if (typeof builtIn === 'function') return builtIn;
  const fallbackReg = createTtsProviderRegistry();
  const regFound = fallbackReg.get(providerName);
  if (typeof regFound === 'function') return regFound;
  throw Object.assign(
    new Error(`Unknown TTS provider "${providerName}" in voice director. Available built-in providers: ${fallbackReg.list().join(', ')}.`),
    { code: 'unknown_tts_provider', statusCode: 400, retryable: false },
  );
}

async function runWithRetries(fn, { maxRetries = 3, baseDelayMs = 250, maxDelayMs = 6000, sleepFn, randomFn }) {
  let attempts = 0;
  for (;;) {
    attempts++;
    try {
      return { value: await fn(), attempts };
    } catch (error) {
      if (attempts <= maxRetries && isTransientTtsError(error)) {
        const exp = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempts - 1)));
        const jitter = 0.5 + clamp(Number(randomFn()), 0, 1) * 0.5;
        await sleepFn(Math.round(exp * jitter));
        continue;
      }
      throw error;
    }
  }
}

async function loadSelectedManifest(selectedPath) {
  const raw = await readFileIfExists(selectedPath);
  if (!raw) return { version: 1, updatedAt: null, lines: {} };
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    if (parsed && typeof parsed === 'object' && parsed.lines && typeof parsed.lines === 'object') {
      return parsed;
    }
  } catch {
    // Corrupt manifest falls back cleanly to empty state
  }
  return { version: 1, updatedAt: null, lines: {} };
}

async function verifyLockedTake(record, voiceDir) {
  if (!record || !record.locked || typeof record.takePath !== 'string' || !record.sha256) return null;
  const absPath = resolve(voiceDir, record.takePath);
  const bytes = await readFileIfExists(absPath);
  if (!bytes) return null;
  const check = validateWavBuffer(bytes);
  if (!check.valid) return null;
  const digest = sha256Buffer(check.buffer);
  if (digest !== record.sha256) return null;
  return { absPath, buffer: check.buffer, sha256: digest };
}

/**
 * Orchestrates the full Voice Director workflow:
 * 1. Multi-character casting & multi-take generation (1..5 takes per line) into `.film/voice/takes/`.
 * 2. Automated speech anomaly detection per take.
 * 3. Take selection, SHA-256 locking in `.film/voice/selected.json`, and lock-protected pickup regeneration.
 * 4. Optional FFmpeg master assembly (`narration.wav`) with per-line trim/fade/gap + speech DSP conditioning,
 *    plus synchronized `timing.json`, `.vtt`, `.srt`, and `.ass` caption files.
 */
export async function runVoiceDirector(options) {
  const lines = Array.isArray(options?.lines) ? options.lines : [];
  if (lines.length === 0) {
    throw Object.assign(new Error('Voice director requires a non-empty lines array'), { code: 'invalid_input', status: 400 });
  }

  const cwd = resolve(options?.cwd ?? process.cwd());
  const voiceDir = resolve(cwd, options?.voiceDir ?? DEFAULT_VOICE_DIR);
  const takesDir = join(voiceDir, 'takes');
  const selectedPath = join(voiceDir, 'selected.json');
  const takesPerLine = clamp(Math.floor(Number(options?.takesPerLine ?? 1) || 1), 1, 5);
  const workers = clamp(Math.floor(Number(options?.workers ?? DEFAULT_TTS_WORKERS) || DEFAULT_TTS_WORKERS), MIN_TTS_WORKERS, MAX_TTS_WORKERS);
  const maxRetries = Math.max(0, Math.floor(Number(options?.maxRetries ?? 3)));
  const defaultGapAfterSec = Math.max(0, Number(options?.defaultGapAfterSec ?? 0.22));
  const fps = Math.max(1, Math.min(120, Number(options?.fps ?? 30) || 30));
  const assemble = options?.assemble !== false;
  const forcePickup = Boolean(options?.forcePickup);
  const pickupSet = Array.isArray(options?.pickupLineIds) && options.pickupLineIds.length > 0
    ? new Set(options.pickupLineIds.map((id) => String(id)))
    : null;
  const selections = options?.selections && typeof options.selections === 'object' ? options.selections : {};
  const characters = options?.characters && typeof options.characters === 'object' ? options.characters : {};
  const pronunciationMap = options?.pronunciationMap;
  const providerConfig = options?.providerConfig ?? {};
  const sleepFn = typeof options?.sleep === 'function' ? options.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
  const randomFn = typeof options?.random === 'function' ? options.random : Math.random;
  const ffmpegBin = options?.ffmpegBin ?? 'ffmpeg';

  assertGoogleCloudAdcOnly(providerConfig);

  await mkdir(takesDir, { recursive: true });
  const manifest = await loadSelectedManifest(selectedPath);

  // Build per-line execution plan respecting SHA-256 locks and pickupLineIds.
  const lineStates = [];
  const synthTasks = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? {};
    const lineId = String(line.id ?? `line-${String(i + 1).padStart(3, '0')}`);
    const displayText = typeof line.text === 'string' ? line.text : String(line.text ?? '');
    const spokenText = toSpokenText(displayText, pronunciationMap);
    const cast = resolveCharacterProfile(characters, line, options?.defaults);
    const existingRecord = manifest.lines[lineId] ?? null;
    const explicitSel = selections[lineId] && typeof selections[lineId] === 'object' ? selections[lineId] : null;

    const existingEdits = existingRecord?.edits ?? {};
    const edits = {
      trimStartSec: Math.max(0, Number(explicitSel?.trimStartSec ?? line.trimStartSec ?? existingEdits.trimStartSec ?? 0) || 0),
      trimEndSec: Math.max(0, Number(explicitSel?.trimEndSec ?? line.trimEndSec ?? existingEdits.trimEndSec ?? 0) || 0),
      fadeInSec: Math.max(0, Number(explicitSel?.fadeInSec ?? line.fadeInSec ?? existingEdits.fadeInSec ?? 0.01) || 0),
      fadeOutSec: Math.max(0, Number(explicitSel?.fadeOutSec ?? line.fadeOutSec ?? existingEdits.fadeOutSec ?? 0.02) || 0),
      gapAfterSec: Math.max(0, Number(explicitSel?.gapAfterSec ?? line.gapAfterSec ?? existingEdits.gapAfterSec ?? defaultGapAfterSec) || 0),
    };

    const verifiedLock = await verifyLockedTake(existingRecord, voiceDir);
    const isExplicitUnlock = explicitSel?.lock === false || line.lock === false;
    const isPickupTarget = pickupSet ? pickupSet.has(lineId) : false;
    const lockBlocksRegen = Boolean(verifiedLock) && !isExplicitUnlock && !(forcePickup && (!pickupSet || isPickupTarget));

    const state = {
      index: i,
      lineId,
      displayText,
      spokenText,
      cast,
      edits,
      existingRecord,
      explicitSel,
      verifiedLock,
      locked: Boolean(verifiedLock) && !isExplicitUnlock,
      lockSkippedRegen: false,
      reusedExisting: false,
      takes: Array.isArray(existingRecord?.takes) ? [...existingRecord.takes] : [],
      selectedTake: null,
      selectedAbsPath: null,
      selectedRelToVoice: null,
      selectedSha256: null,
      analysis: null,
    };

    // Case A: Locked take protected from overwrite
    if (lockBlocksRegen) {
      state.lockSkippedRegen = Boolean(isPickupTarget || !pickupSet);
      state.reusedExisting = true;
      state.selectedAbsPath = verifiedLock.absPath;
      state.selectedRelToVoice = existingRecord.takePath;
      state.selectedSha256 = verifiedLock.sha256;
      state.selectedTake = existingRecord.selectedTake ?? 1;
      state.analysis = analyzeWavAudio(verifiedLock.buffer, displayText, { speakingRate: cast.speakingRate });
      lineStates.push(state);
      continue;
    }

    // Case B: pickupLineIds is specified and this line is NOT in pickupLineIds -> reuse existing selected take if valid
    if (pickupSet && !isPickupTarget && existingRecord?.takePath) {
      const existingAbs = resolve(voiceDir, existingRecord.takePath);
      const existingBytes = await readFileIfExists(existingAbs);
      if (existingBytes && validateWavBuffer(existingBytes).valid) {
        state.reusedExisting = true;
        state.selectedAbsPath = existingAbs;
        state.selectedRelToVoice = existingRecord.takePath;
        state.selectedSha256 = sha256Buffer(existingBytes);
        state.selectedTake = existingRecord.selectedTake ?? 1;
        state.analysis = analyzeWavAudio(existingBytes, displayText, { speakingRate: cast.speakingRate });
        if (explicitSel?.lock === true || line.lock === true) state.locked = true;
        lineStates.push(state);
        continue;
      }
    }

    // Case C: Explicit take selection pointing to an existing take (no synthesis needed unless pickup requested)
    if (!isPickupTarget && explicitSel && (explicitSel.takeIndex !== undefined || explicitSel.takePath)) {
      let chosenMeta = null;
      if (typeof explicitSel.takePath === 'string' && explicitSel.takePath.trim()) {
        const candidateAbs = resolve(voiceDir, explicitSel.takePath.trim());
        const relCheck = relative(voiceDir, candidateAbs);
        if (!relCheck.startsWith('..') && !relCheck.startsWith(sep)) {
          const buf = await readFileIfExists(candidateAbs);
          if (buf && validateWavBuffer(buf).valid) {
            chosenMeta = { absPath: candidateAbs, relPath: relCheck.split(sep).join('/'), buffer: buf, takeIndex: explicitSel.takeIndex ?? 1 };
          }
        }
      } else if (Number.isInteger(explicitSel.takeIndex)) {
        const match = state.takes.find((t) => t.takeIndex === explicitSel.takeIndex);
        if (match?.takePath) {
          const candidateAbs = resolve(voiceDir, match.takePath);
          const buf = await readFileIfExists(candidateAbs);
          if (buf && validateWavBuffer(buf).valid) {
            chosenMeta = { absPath: candidateAbs, relPath: match.takePath, buffer: buf, takeIndex: match.takeIndex };
          }
        }
      }
      if (chosenMeta) {
        state.reusedExisting = true;
        state.selectedAbsPath = chosenMeta.absPath;
        state.selectedRelToVoice = chosenMeta.relPath;
        state.selectedSha256 = sha256Buffer(chosenMeta.buffer);
        state.selectedTake = chosenMeta.takeIndex;
        state.analysis = analyzeWavAudio(chosenMeta.buffer, displayText, { speakingRate: cast.speakingRate });
        if (explicitSel.lock === true || line.lock === true) state.locked = true;
        if (explicitSel.lock === false) state.locked = false;
        lineStates.push(state);
        continue;
      }
    }

    // Case D: Generate `takesPerLine` new takes (preserving all raw takes on disk)
    const startTakeNumber = state.takes.reduce((m, t) => Math.max(m, Number(t.takeIndex) || 0), 0);
    for (let k = 1; k <= takesPerLine; k++) {
      const takeIndex = startTakeNumber + k;
      synthTasks.push({ state, takeIndex, takeBatchIdx: k });
    }
    lineStates.push(state);
  }

  // Execute bounded concurrent synthesis for all pending take tasks
  let generatedTakes = 0;
  if (synthTasks.length > 0) {
    let cursor = 0;
    let firstError = null;
    const poolSize = Math.min(workers, synthTasks.length);

    const runWorker = async () => {
      for (;;) {
        if (firstError) return;
        const idx = cursor++;
        if (idx >= synthTasks.length) return;
        const task = synthTasks[idx];
        const { state, takeIndex, takeBatchIdx } = task;
        try {
          const adapter = resolveSynthesisAdapter(state.cast.provider, options?.synthesizeLine, options?.providers, providerConfig);
          const { value: rawOutput, attempts } = await runWithRetries(
            () => adapter({
              lineId: state.lineId,
              voiceKey: state.cast.character,
              character: state.cast.character,
              text: state.displayText,
              spokenText: state.spokenText,
              provider: state.cast.provider,
              model: state.cast.model,
              voiceId: state.cast.voiceName,
              voiceName: state.cast.voiceName,
              languageCode: state.cast.languageCode,
              rate: state.cast.speakingRate,
              pitch: state.cast.pitch,
              stylePrompt: state.cast.stylePrompt,
              takeIndex,
              config: providerConfig,
            }),
            {
              maxRetries,
              baseDelayMs: Number(options?.baseDelayMs ?? 250),
              maxDelayMs: Number(options?.maxDelayMs ?? 6000),
              sleepFn,
              randomFn,
            },
          );

          const rawAudio = rawOutput && typeof rawOutput === 'object' && !Buffer.isBuffer(rawOutput) && !(rawOutput instanceof Uint8Array) && !(rawOutput instanceof ArrayBuffer)
            ? rawOutput.audio
            : rawOutput;
          const check = validateWavBuffer(rawAudio);
          if (!check.valid) {
            throw Object.assign(new Error(check.reason), { code: 'invalid_wav', statusCode: 422, retryable: false });
          }

          const digest = sha256Buffer(check.buffer);
          const safeLine = sanitizeSegment(state.lineId, 'line');
          const safeChar = sanitizeSegment(state.cast.character, 'voice');
          const fileName = `${safeLine}_${safeChar}_take${takeIndex}_${digest.slice(0, 8)}.wav`;
          const absPath = join(takesDir, fileName);
          await writeAtomicBuffer(absPath, check.buffer);

          const analysis = analyzeWavAudio(check.buffer, state.displayText, { speakingRate: state.cast.speakingRate });
          const takeMeta = {
            takeIndex,
            batchIndex: takeBatchIdx,
            takePath: relative(voiceDir, absPath).split(sep).join('/'),
            absPath,
            sha256: digest,
            bytes: check.bytes,
            attempts,
            createdAt: new Date().toISOString(),
            durationSec: analysis.durationSec,
            activeDurationSec: analysis.activeDurationSec,
            peakDb: analysis.peakDb,
            rmsDb: analysis.rmsDb,
            silenceRatio: analysis.silenceRatio,
            anomalies: analysis.anomalies,
            qualityScore: analysis.qualityScore,
          };
          state.takes.push(takeMeta);
          generatedTakes++;
        } catch (error) {
          if (!firstError) {
            firstError = Object.assign(error instanceof Error ? error : new Error(String(error)), {
              lineId: state.lineId,
              takeIndex,
            });
          }
          return;
        }
      }
    };

    await Promise.all(Array.from({ length: poolSize }, () => runWorker()));
    if (firstError) throw firstError;
  }

  // Select best take (or explicitly requested take) per line & update manifest
  const nextManifestLines = { ...manifest.lines };
  for (const state of lineStates) {
    state.takes.sort((a, b) => (a.takeIndex ?? 0) - (b.takeIndex ?? 0));

    if (!state.selectedAbsPath) {
      const requestedTakeIdx = state.explicitSel?.takeIndex ?? state.existingRecord?.selectedTake;
      let chosen = null;
      if (state.explicitSel?.takeIndex !== undefined) {
        chosen = state.takes.find((t) => t.takeIndex === state.explicitSel.takeIndex) ?? null;
      }
      if (!chosen) {
        // Pick highest qualityScore among newly generated (or all) takes; tie-break by newest takeIndex
        const sortedByQuality = [...state.takes].sort((a, b) => {
          const diff = (b.qualityScore ?? 0) - (a.qualityScore ?? 0);
          if (Math.abs(diff) > 0.01) return diff;
          return (b.takeIndex ?? 0) - (a.takeIndex ?? 0);
        });
        chosen = sortedByQuality[0] ?? null;
      }
      if (!chosen) {
        throw Object.assign(new Error(`No valid audio take available for line "${state.lineId}"`), { code: 'missing_take', status: 500 });
      }
      state.selectedTake = chosen.takeIndex;
      state.selectedRelToVoice = chosen.takePath;
      state.selectedAbsPath = chosen.absPath ?? resolve(voiceDir, chosen.takePath);
      state.selectedSha256 = chosen.sha256;
      const wavBuf = await readFile(state.selectedAbsPath);
      state.analysis = analyzeWavAudio(wavBuf, state.displayText, { speakingRate: state.cast.speakingRate });

      if (state.explicitSel?.lock === true || options?.lockSelected === true) {
        state.locked = true;
      } else if (state.explicitSel?.lock === false) {
        state.locked = false;
      } else if (requestedTakeIdx === undefined) {
        state.locked = Boolean(options?.autoLock);
      }
    }

    nextManifestLines[state.lineId] = {
      lineId: state.lineId,
      character: state.cast.character,
      text: state.displayText,
      spokenText: state.spokenText,
      selectedTake: state.selectedTake,
      takePath: state.selectedRelToVoice,
      sha256: state.selectedSha256,
      locked: state.locked,
      durationSec: state.analysis.durationSec,
      edits: state.edits,
      anomalies: state.analysis.anomalies,
      takes: state.takes.map(({ absPath: _omit, ...rest }) => rest),
      updatedAt: new Date().toISOString(),
    };
  }

  const nextManifest = {
    version: 1,
    updatedAt: new Date().toISOString(),
    lines: nextManifestLines,
  };
  await writeAtomicJson(selectedPath, nextManifest);

  // Build exact timeline (`timing.json`) and captions (`.vtt`, `.srt`, `.ass`)
  let cursorSec = 0;
  const timelineEntries = [];
  for (let i = 0; i < lineStates.length; i++) {
    const state = lineStates[i];
    const rawDur = state.analysis.durationSec;
    const effectiveDur = round4(Math.max(0.02, rawDur - state.edits.trimStartSec - state.edits.trimEndSec));
    const startSec = round4(cursorSec);
    const endSec = round4(cursorSec + effectiveDur);
    const gapAfterSec = i < lineStates.length - 1 ? state.edits.gapAfterSec : 0;

    timelineEntries.push({
      lineId: state.lineId,
      character: state.cast.character,
      text: state.displayText,
      spokenText: state.spokenText,
      startSec,
      endSec,
      durationSec: effectiveDur,
      rawDurationSec: rawDur,
      startFrame: Math.round(startSec * fps),
      endFrame: Math.round(endSec * fps),
      gapAfterSec,
      selectedTake: state.selectedTake,
      takePath: state.selectedAbsPath,
      takeRelPath: relative(cwd, state.selectedAbsPath).split(sep).join('/'),
      sha256: state.selectedSha256,
      locked: state.locked,
      lockSkippedRegen: state.lockSkippedRegen,
      reusedExisting: state.reusedExisting,
      edits: state.edits,
      analysis: state.analysis,
      anomalies: state.analysis.anomalies,
      takesCount: state.takes.length,
    });

    cursorSec = round4(endSec + gapAfterSec);
  }

  const totalDurationSec = round4(cursorSec);
  const totalFrames = Math.ceil(totalDurationSec * fps);

  // Write timing.json & synchronized captions (.vtt, .srt, .ass)
  const timingPath = resolve(cwd, options?.timingPath ?? join(voiceDir, 'timing.json'));
  const vttPath = resolve(cwd, options?.vttPath ?? join(voiceDir, 'captions.vtt'));
  const srtPath = resolve(cwd, options?.srtPath ?? join(voiceDir, 'captions.srt'));
  const assPath = resolve(cwd, options?.assPath ?? join(voiceDir, 'captions.ass'));
  const outputWavPath = resolve(cwd, options?.outputPath ?? join(voiceDir, 'narration.wav'));

  const timingDoc = {
    version: 1,
    fps,
    totalDurationSec,
    totalFrames,
    narrationPath: assemble ? relative(cwd, outputWavPath).split(sep).join('/') : null,
    captions: {
      vtt: relative(cwd, vttPath).split(sep).join('/'),
      srt: relative(cwd, srtPath).split(sep).join('/'),
      ass: relative(cwd, assPath).split(sep).join('/'),
    },
    lines: timelineEntries.map(({ takePath: _abs, ...rest }) => rest),
  };
  await writeAtomicJson(timingPath, timingDoc);

  const vttCues = timelineEntries.map((entry, idx) => ({
    id: entry.lineId,
    index: idx,
    cueId: entry.lineId,
    start: formatVttTimestamp(entry.startSec),
    end: formatVttTimestamp(entry.endSec),
    settings: '',
    text: entry.text,
  }));
  const vttText = serializeVtt({ header: 'WEBVTT', cues: vttCues });
  const srtText = serializeSrt(timelineEntries);
  const assText = serializeAss(timelineEntries, options?.assStyle);

  await Promise.all([
    writeAtomicBuffer(vttPath, Buffer.from(vttText, 'utf8')),
    writeAtomicBuffer(srtPath, Buffer.from(srtText, 'utf8')),
    writeAtomicBuffer(assPath, Buffer.from(assText, 'utf8')),
  ]);

  let assembled = null;
  if (assemble) {
    await mkdir(dirname(outputWavPath), { recursive: true });
    const tmpOut = `${outputWavPath}.${process.pid}.${randomBytes(4).toString('hex')}.part.wav`;
    const built = buildVoiceAssemblyArgs({
      entries: timelineEntries,
      outputPath: tmpOut,
      sampleRate: options?.sampleRate ?? 48000,
      channels: options?.channels ?? 2,
      dsp: options?.dsp,
    });
    try {
      await execFileAsync(ffmpegBin, built.args, { maxBuffer: 16 * 1024 * 1024 });
      const info = await stat(tmpOut);
      if (info.size < 44) throw new Error('Assembled narration WAV is too small');
      await rename(tmpOut, outputWavPath);
      assembled = {
        outputPath: relative(cwd, outputWavPath).split(sep).join('/'),
        absolutePath: outputWavPath,
        bytes: info.size,
        filterComplex: built.filterComplex,
      };
    } catch (error) {
      await rm(tmpOut, { force: true }).catch(() => {});
      const stderr = typeof error?.stderr === 'string' ? error.stderr.slice(-1000) : String(error?.message ?? error);
      throw Object.assign(new Error(`Voice director FFmpeg assembly failed: ${stderr}`), {
        code: 'voice_assembly_failed',
        status: 500,
      });
    }
  }

  const flaggedLines = timelineEntries.filter((e) => e.anomalies.length > 0);
  const lockedCount = timelineEntries.filter((e) => e.locked).length;

  return {
    voiceDir: relative(cwd, voiceDir).split(sep).join('/'),
    selectedManifestPath: relative(cwd, selectedPath).split(sep).join('/'),
    timingPath: relative(cwd, timingPath).split(sep).join('/'),
    captions: timingDoc.captions,
    narration: assembled,
    fps,
    totalDurationSec,
    totalFrames,
    generatedTakes,
    lockedCount,
    flaggedCount: flaggedLines.length,
    lines: timingDoc.lines,
  };
}
