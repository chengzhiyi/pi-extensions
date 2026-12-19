// Parameterized FFmpeg multi-track audio mixer for @chengzhiyi/pi-video.
// Zero runtime dependencies: pure deterministic filter graph builder (`buildAudioMixArgs`)
// plus FFmpeg/FFprobe execution & verification (`runAudioMix`).

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { promisify } from 'node:util';
import { mergeAudioProfile } from './audio-profile.js';

const execFileAsync = promisify(execFile);
const rubberbandCache = new Map();

const round2 = (n) => Math.round(n * 100) / 100;
const round4 = (n) => Math.round(n * 10000) / 10000;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const dbToLinear = (db) => 10 ** (db / 20);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Probes whether the local FFmpeg build includes the `rubberband` pitch-preserving time-stretch filter.
 */
export async function probeRubberband(ffmpegBin = 'ffmpeg') {
  if (rubberbandCache.has(ffmpegBin)) return rubberbandCache.get(ffmpegBin);
  try {
    const { stdout } = await execFileAsync(ffmpegBin, ['-hide_banner', '-filters'], { maxBuffer: 4 * 1024 * 1024 });
    const supported = /^\s*[T.S]{1,3}C?\s+rubberband\b/m.test(stdout) || /\brubberband\b/.test(stdout);
    rubberbandCache.set(ffmpegBin, supported);
    return supported;
  } catch {
    rubberbandCache.set(ffmpegBin, false);
    return false;
  }
}

export function resetRubberbandCache() {
  rubberbandCache.clear();
}

/**
 * Builds a pitch-preserving time-stretch filter using `rubberband` when available,
 * or lossless chained `atempo` stages (each strictly within [0.5, 2.0]) as automatic fallback.
 */
export function buildTempoFilter(tempo, hasRubberband = false) {
  const rate = Number(tempo);
  if (!Number.isFinite(rate) || rate <= 0) return '';
  if (Math.abs(rate - 1.0) < 1e-4) return '';
  const safeRate = clamp(rate, 0.1, 10.0);
  if (hasRubberband) {
    return `rubberband=tempo=${round4(safeRate)}`;
  }
  const stages = [];
  let rem = safeRate;
  while (rem > 2.0) {
    stages.push('atempo=2');
    rem /= 2.0;
  }
  while (rem < 0.5) {
    stages.push('atempo=0.5');
    rem /= 0.5;
  }
  if (Math.abs(rem - 1.0) >= 1e-4 || stages.length === 0) {
    stages.push(`atempo=${round4(rem)}`);
  }
  return stages.join(',');
}

/**
 * Builds an FFmpeg `volume=eval=frame:volume='...'` expression for timed ambience ducking windows
 * (e.g. ducking a background rain bed while a foreground soundscape plays).
 */
export function buildAmbienceDuckingExpr(windows, defaultDuckDb = -12, defaultFadeSec = 0.25) {
  if (!Array.isArray(windows) || windows.length === 0) return '';
  const terms = [];
  for (const w of windows) {
    const s = Math.max(0, Number(w.startSec));
    const e = Number(w.endSec);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) continue;
    const duckDb = Number.isFinite(Number(w.duckDb)) ? Number(w.duckDb) : defaultDuckDb;
    const g = round4(clamp(dbToLinear(duckDb), 0.001, 1.0));
    const drop = round4(1 - g);
    const fadeReq = Number.isFinite(Number(w.fadeSec)) ? Math.max(0, Number(w.fadeSec)) : defaultFadeSec;
    const f = round4(Math.min(fadeReq, (e - s) / 2));
    const sStr = round4(s);
    const eStr = round4(e);
    if (f <= 1e-4) {
      terms.push(`if(between(t,${sStr},${eStr}),${g},1)`);
    } else {
      const sf = round4(s + f);
      const ef = round4(e - f);
      terms.push(
        `if(between(t,${sStr},${sf}),1-${drop}*(t-${sStr})/${f},if(between(t,${sf},${ef}),${g},if(between(t,${ef},${eStr}),${g}+${drop}*(t-${ef})/${f},1)))`,
      );
    }
  }
  if (terms.length === 0) return '';
  return terms.length === 1 ? terms[0] : terms.map((t) => `(${t})`).join('*');
}

function buildPanFilter(panValue) {
  const p = Number(panValue);
  if (!Number.isFinite(p) || Math.abs(p) < 1e-4) return '';
  const clamped = clamp(p, -1, 1);
  if (clamped < 0) {
    const a = round4(-clamped);
    const r = round4(1 - a);
    return `pan=stereo|c0=1*c0+${a}*c1|c1=${r}*c1`;
  }
  const a = round4(clamped);
  const l = round4(1 - a);
  return `pan=stereo|c0=${l}*c0|c1=${a}*c0+1*c1`;
}

function mergePostChain(baseChain, voiceChain, segChain) {
  const merged = {
    highpassHz: baseChain?.highpassHz ?? 80,
    warmthEq: { ...(baseChain?.warmthEq ?? {}) },
    compressor: { ...(baseChain?.compressor ?? {}) },
    reverb: { ...(baseChain?.reverb ?? {}) },
  };
  for (const layer of [voiceChain, segChain]) {
    if (!isPlainObject(layer)) continue;
    if (layer.highpassHz !== undefined) merged.highpassHz = layer.highpassHz;
    if (isPlainObject(layer.warmthEq)) Object.assign(merged.warmthEq, layer.warmthEq);
    if (isPlainObject(layer.compressor)) Object.assign(merged.compressor, layer.compressor);
    if (isPlainObject(layer.reverb)) Object.assign(merged.reverb, layer.reverb);
  }
  return merged;
}

function buildVoicePostChainFilters(postChain) {
  const filters = [];
  const hp = Number(postChain?.highpassHz);
  if (Number.isFinite(hp) && hp > 0) {
    filters.push(`highpass=f=${round2(hp)}`);
  }
  const eq = postChain?.warmthEq;
  if (eq && eq.enabled !== false && Number.isFinite(Number(eq.gainDb)) && Math.abs(Number(eq.gainDb)) >= 1e-3) {
    const freq = Number.isFinite(Number(eq.freqHz)) ? Number(eq.freqHz) : 240;
    const q = Number.isFinite(Number(eq.q)) ? Math.max(0.1, Number(eq.q)) : 1.1;
    filters.push(`equalizer=f=${round2(freq)}:t=q:w=${round2(q)}:g=${round2(Number(eq.gainDb))}`);
  }
  const comp = postChain?.compressor;
  if (comp && comp.enabled !== false) {
    const thresholdDb = Number.isFinite(Number(comp.thresholdDb)) ? Number(comp.thresholdDb) : -18;
    const threshold = round4(clamp(dbToLinear(thresholdDb), 0.001, 1.0));
    const ratio = round2(clamp(Number.isFinite(Number(comp.ratio)) ? Number(comp.ratio) : 3.0, 1, 20));
    const attack = round2(clamp(Number.isFinite(Number(comp.attackMs)) ? Number(comp.attackMs) : 8, 0.01, 2000));
    const release = round2(clamp(Number.isFinite(Number(comp.releaseMs)) ? Number(comp.releaseMs) : 120, 0.01, 9000));
    const makeupDb = Number.isFinite(Number(comp.makeupDb)) ? Number(comp.makeupDb) : 0;
    const makeup = round4(clamp(dbToLinear(makeupDb), 1.0, 64.0));
    filters.push(`acompressor=threshold=${threshold}:ratio=${ratio}:attack=${attack}:release=${release}:makeup=${makeup}`);
  }
  const rev = postChain?.reverb;
  if (rev && rev.enabled === true) {
    const inGain = round2(clamp(Number(rev.inGain ?? 0.8), 0.01, 1.0));
    const outGain = round2(clamp(Number(rev.outGain ?? 0.88), 0.01, 1.0));
    const delays = Array.isArray(rev.delaysMs) && rev.delaysMs.length ? rev.delaysMs : [40, 80];
    const decays = Array.isArray(rev.decays) && rev.decays.length ? rev.decays : delays.map((_, idx) => round2(Math.max(0.1, 0.25 - idx * 0.1)));
    const count = Math.min(delays.length, decays.length);
    const delayStr = delays.slice(0, count).map((d) => Math.max(1, Math.round(Number(d) || 40))).join('|');
    const decayStr = decays.slice(0, count).map((d) => round2(clamp(Number(d) || 0.2, 0.01, 0.99))).join('|');
    filters.push(`aecho=${inGain}:${outGain}:${delayStr}:${decayStr}`);
  }
  return filters;
}

function outputCodecArgs(outputPath) {
  const ext = extname(String(outputPath || '.wav')).toLowerCase();
  switch (ext) {
    case '.m4a':
    case '.aac':
    case '.mp4':
      return ['-c:a', 'aac', '-b:a', '192k'];
    case '.mp3':
      return ['-c:a', 'libmp3lame', '-b:a', '192k'];
    case '.flac':
      return ['-c:a', 'flac'];
    case '.ogg':
    case '.opus':
      return ['-c:a', 'libopus', '-b:a', '160k'];
    case '.wav':
    default:
      return ['-c:a', 'pcm_s16le'];
  }
}

export function parseLoudnormJson(stderr) {
  const text = String(stderr ?? '');
  const idx = text.lastIndexOf('{');
  if (idx === -1) return null;
  const end = text.indexOf('}', idx);
  if (end === -1) return null;
  try {
    const raw = JSON.parse(text.slice(idx, end + 1));
    const toNum = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const input_i = toNum(raw.input_i);
    const input_tp = toNum(raw.input_tp);
    const input_lra = toNum(raw.input_lra);
    const input_thresh = toNum(raw.input_thresh);
    const target_offset = toNum(raw.target_offset);
    if (input_i === null || input_i <= -70 || input_tp === null || input_lra === null || input_thresh === null || target_offset === null) {
      return null;
    }
    return {
      input_i,
      input_tp,
      input_lra,
      input_thresh,
      target_offset,
      output_i: toNum(raw.output_i),
      output_tp: toNum(raw.output_tp),
      output_lra: toNum(raw.output_lra),
      output_thresh: toNum(raw.output_thresh),
    };
  } catch {
    return null;
  }
}

export function buildTwoPassLoudnormFilter({
  targetLUFS = -14.0,
  truePeakDBTP = -1.0,
  targetLRA = 7.0,
  measured = null,
  measureOnly = false,
} = {}) {
  const I = round2(clamp(Number(targetLUFS ?? -14.0), -70, -5));
  const TP = round2(clamp(Number(truePeakDBTP ?? -1.0), -9, 0));
  const LRA = round2(clamp(Number(targetLRA ?? 7.0), 1, 50));
  if (measureOnly) {
    return `loudnorm=I=${I}:TP=${TP}:LRA=${LRA}:print_format=json`;
  }
  if (
    measured &&
    Number.isFinite(measured.input_i) &&
    measured.input_i > -70 &&
    Number.isFinite(measured.input_tp) &&
    Number.isFinite(measured.input_lra) &&
    Number.isFinite(measured.input_thresh) &&
    Number.isFinite(measured.target_offset)
  ) {
    return (
      `loudnorm=I=${I}:TP=${TP}:LRA=${LRA}` +
      `:measured_I=${round2(measured.input_i)}` +
      `:measured_TP=${round2(measured.input_tp)}` +
      `:measured_LRA=${round2(measured.input_lra)}` +
      `:measured_thresh=${round2(measured.input_thresh)}` +
      `:offset=${round2(measured.target_offset)}` +
      `:linear=true:print_format=summary`
    );
  }
  return `loudnorm=I=${I}:TP=${TP}:LRA=${LRA}`;
}

function parseEbur128Summary(stderr) {
  const text = String(stderr ?? '');
  let integratedLUFS = null;
  let truePeakDBTP = null;
  let lraLU = null;
  const summaryIdx = text.lastIndexOf('Summary:');
  if (summaryIdx !== -1) {
    const summary = text.slice(summaryIdx);
    const iMatch = summary.match(/Integrated loudness:\s*I:\s*([+-]?\d+(?:\.\d+)?)\s*LUFS/i);
    if (iMatch) integratedLUFS = round2(Number(iMatch[1]));
    const lraMatch = summary.match(/Loudness range:\s*LRA:\s*([+-]?\d+(?:\.\d+)?)\s*LU/i);
    if (lraMatch) lraLU = round2(Number(lraMatch[1]));
    const tpMatch = summary.match(/True peak:\s*Peak:\s*([+-]?\d+(?:\.\d+)?)\s*dBFS/i);
    if (tpMatch) truePeakDBTP = round2(Number(tpMatch[1]));
  }
  return { integratedLUFS, truePeakDBTP, lraLU };
}

/**
 * Pure deterministic builder for FFmpeg multi-track audio mixing arguments and `-filter_complex` graph.
 * Unit-testable without invoking ffmpeg.
 */
export function buildAudioMixArgs(spec) {
  if (!spec || typeof spec !== 'object') {
    throw Object.assign(new Error('Audio mix specification is required'), { code: 'invalid_input', status: 400 });
  }
  const outputPath = typeof spec.outputPath === 'string' && spec.outputPath.trim() ? spec.outputPath.trim() : null;
  if (!outputPath) {
    throw Object.assign(new Error('outputPath is required for audio mix'), { code: 'invalid_input', status: 400 });
  }

  const profile = mergeAudioProfile(spec.projectAudio ?? spec.audioProfile, spec.episodeAudio);
  const sampleRate = Math.max(8000, Math.round(Number(spec.sampleRate ?? profile.loudness.sampleRate ?? 48000)));
  const channels = Number(spec.channels ?? profile.loudness.channels ?? 2) === 1 ? 1 : 2;
  const channelLayout = channels === 1 ? 'mono' : 'stereo';
  const hasRubberband = Boolean(spec.hasRubberband);
  const durationSec = Number.isFinite(Number(spec.durationSec)) && Number(spec.durationSec) > 0 ? Number(spec.durationSec) : null;

  const voiceSegments = profile.tts.enabled !== false && Array.isArray(spec.voiceSegments)
    ? spec.voiceSegments.filter((seg) => seg && typeof seg.path === 'string' && seg.path.trim().length > 0)
    : [];

  const rawSfxEvents = profile.sfx.enabled !== false
    ? (Array.isArray(spec.sfxEvents) ? spec.sfxEvents : profile.sfx.events)
    : [];
  const sfxEvents = rawSfxEvents.filter((ev) => ev && typeof ev.assetPath === 'string' && ev.assetPath.trim().length > 0);

  const bgmPath = profile.bgm.enabled !== false && typeof spec.bgmPath === 'string' && spec.bgmPath.trim()
    ? spec.bgmPath.trim()
    : null;

  const resolvedAmbiencePath = typeof spec.ambiencePath === 'string' && spec.ambiencePath.trim()
    ? spec.ambiencePath.trim()
    : (typeof profile.ambience?.assetPath === 'string' && profile.ambience.assetPath.trim() ? profile.ambience.assetPath.trim() : null);
  const ambienceEnabled = Boolean(resolvedAmbiencePath) && (spec.ambiencePath ? profile.ambience?.enabled !== false : profile.ambience?.enabled === true);
  const ambiencePath = ambienceEnabled ? resolvedAmbiencePath : null;

  if (voiceSegments.length === 0 && sfxEvents.length === 0 && !bgmPath && !ambiencePath) {
    throw Object.assign(new Error('At least one enabled audio source (voiceSegments, bgmPath, sfxEvents, or ambiencePath) is required'), {
      code: 'no_audio_inputs',
      status: 400,
    });
  }

  const inputArgs = [];
  const inputs = [];
  const graph = [];
  const norm = `aresample=${sampleRate},aformat=sample_fmts=fltp:channel_layouts=${channelLayout}`;

  const addInput = (filePath, { loop = false } = {}) => {
    const idx = inputs.length;
    if (loop && durationSec !== null) {
      inputArgs.push('-stream_loop', '-1');
    }
    inputArgs.push('-i', filePath);
    inputs.push({ index: idx, path: filePath, loop: Boolean(loop && durationSec !== null) });
    return idx;
  };

  let usedRubberband = false;
  let hasVoiceBus = false;
  let hasSfxBus = false;

  // 1. Voice bus (concatenated with pauseBetweenClausesMs, per-voice postChain, rubberband/atempo)
  if (voiceSegments.length > 0) {
    hasVoiceBus = true;
    const segLabels = [];
    for (let i = 0; i < voiceSegments.length; i++) {
      const seg = voiceSegments[i];
      const idx = addInput(seg.path.trim());
      const voiceCfg = seg.voiceKey && isPlainObject(profile.tts.voices?.[seg.voiceKey]) ? profile.tts.voices[seg.voiceKey] : null;
      const chain = [norm];

      const tempo = seg.tempo ?? seg.rate ?? 1.0;
      const tempoFilter = buildTempoFilter(tempo, hasRubberband);
      if (tempoFilter) {
        if (tempoFilter.startsWith('rubberband=')) usedRubberband = true;
        chain.push(tempoFilter);
      }

      const postChain = mergePostChain(profile.tts.postChain, voiceCfg?.postChain, seg.postChain);
      chain.push(...buildVoicePostChainFilters(postChain));

      if (seg.gainDb !== undefined && Number.isFinite(Number(seg.gainDb)) && Math.abs(Number(seg.gainDb)) >= 1e-3) {
        chain.push(`volume=${round2(Number(seg.gainDb))}dB`);
      }

      if (i < voiceSegments.length - 1) {
        const pauseMs = Number.isFinite(Number(seg.pauseAfterMs))
          ? Math.max(0, Number(seg.pauseAfterMs))
          : Math.max(0, Number(profile.tts.pauseBetweenClausesMs ?? 0));
        if (pauseMs > 0) {
          chain.push(`apad=pad_dur=${round4(pauseMs / 1000)}`);
        }
      }

      const label = `vseg_${i}`;
      graph.push(`[${idx}:a]${chain.join(',')}[${label}]`);
      segLabels.push(`[${label}]`);
    }

    if (segLabels.length === 1) {
      graph.push(`${segLabels[0]}anull[voice_raw]`);
    } else {
      graph.push(`${segLabels.join('')}concat=n=${segLabels.length}:v=0:a=1[voice_raw]`);
    }
  }

  // 2. SFX events bus (adelay in ms + volume + stereo pan)
  if (sfxEvents.length > 0) {
    hasSfxBus = true;
    const sfxLabels = [];
    for (let i = 0; i < sfxEvents.length; i++) {
      const ev = sfxEvents[i];
      const idx = addInput(ev.assetPath.trim());
      const chain = [norm];
      const gainDb = Number.isFinite(Number(ev.gainDb)) ? Number(ev.gainDb) : Number(profile.sfx.defaultGainDb ?? -6);
      if (Number.isFinite(gainDb) && Math.abs(gainDb) >= 1e-3) {
        chain.push(`volume=${round2(gainDb)}dB`);
      }
      if (channels === 2 && ev.pan !== undefined) {
        const panFilter = buildPanFilter(ev.pan);
        if (panFilter) chain.push(panFilter);
      }
      const delayMs = Math.max(0, Math.round((Number(ev.atSec) || 0) * 1000));
      if (delayMs > 0) {
        chain.push(channels === 2 ? `adelay=${delayMs}|${delayMs}` : `adelay=${delayMs}`);
      }
      const label = `sfx_${i}`;
      graph.push(`[${idx}:a]${chain.join(',')}[${label}]`);
      sfxLabels.push(`[${label}]`);
    }

    if (sfxLabels.length === 1) {
      graph.push(`${sfxLabels[0]}anull[sfx_raw]`);
    } else {
      graph.push(`${sfxLabels.join('')}amix=inputs=${sfxLabels.length}:duration=longest:normalize=0[sfx_raw]`);
    }
  }

  // Determine sidechain ducking consumers so we emit exact `asplit` fanout without unconnected pads.
  const ambDuck = profile.ambienceDucking ?? {};
  const ambHasTimedWindows = Boolean(ambiencePath && ambDuck.enabled && Array.isArray(ambDuck.windows) && ambDuck.windows.length > 0);
  const ambUsesSidechain = Boolean(
    ambiencePath &&
    ambDuck.enabled &&
    !ambHasTimedWindows &&
    (hasVoiceBus || hasSfxBus),
  );

  // Sidechain driver for BGM: voice bus when TTS enabled & present, else primary SFX bus, else ambience bus (if not itself sidechained).
  const bgmDuckingWanted = Boolean(bgmPath && profile.bgm.ducking?.enabled !== false);
  const bgmScSource = bgmDuckingWanted
    ? (hasVoiceBus ? 'voice' : hasSfxBus ? 'sfx' : (ambiencePath && !ambUsesSidechain ? 'ambience' : null))
    : null;
  const ambScSource = ambUsesSidechain ? (hasVoiceBus ? 'voice' : hasSfxBus ? 'sfx' : null) : null;

  // Split foreground buses if referenced by sidechain consumers.
  const busOutLabels = { voice: null, sfx: null, ambience: null, bgm: null };
  let bgmScLabel = null;
  let ambScLabel = null;

  if (hasVoiceBus) {
    const scTargets = [];
    if (bgmScSource === 'voice') scTargets.push('voice_sc_bgm');
    if (ambScSource === 'voice') scTargets.push('voice_sc_amb');
    if (scTargets.length === 0) {
      busOutLabels.voice = 'voice_raw';
    } else {
      const outs = ['voice_mix', ...scTargets];
      graph.push(`[voice_raw]asplit=${outs.length}${outs.map((o) => `[${o}]`).join('')}`);
      busOutLabels.voice = 'voice_mix';
      if (bgmScSource === 'voice') bgmScLabel = 'voice_sc_bgm';
      if (ambScSource === 'voice') ambScLabel = 'voice_sc_amb';
    }
  }

  if (hasSfxBus) {
    const scTargets = [];
    if (bgmScSource === 'sfx') scTargets.push('sfx_sc_bgm');
    if (ambScSource === 'sfx') scTargets.push('sfx_sc_amb');
    if (scTargets.length === 0) {
      busOutLabels.sfx = 'sfx_raw';
    } else {
      const outs = ['sfx_mix', ...scTargets];
      graph.push(`[sfx_raw]asplit=${outs.length}${outs.map((o) => `[${o}]`).join('')}`);
      busOutLabels.sfx = 'sfx_mix';
      if (bgmScSource === 'sfx') bgmScLabel = 'sfx_sc_bgm';
      if (ambScSource === 'sfx') ambScLabel = 'sfx_sc_amb';
    }
  }

  // 3. Secondary ambience bed (optional timed ducking envelope or sidechain ducking)
  if (ambiencePath) {
    const idx = addInput(ambiencePath, { loop: spec.loopAmbience !== false });
    const chain = [norm];
    if (durationSec !== null) {
      chain.push(`atrim=0:${round4(durationSec)}`, 'asetpts=PTS-STARTPTS');
    }
    const ambGainDb = Number(profile.ambience?.gainDb ?? -18);
    if (Number.isFinite(ambGainDb) && Math.abs(ambGainDb) >= 1e-3) {
      chain.push(`volume=${round2(ambGainDb)}dB`);
    }
    if (ambHasTimedWindows) {
      const expr = buildAmbienceDuckingExpr(
        ambDuck.windows,
        Number.isFinite(Number(ambDuck.duckDb)) ? Number(ambDuck.duckDb) : -12,
        Number.isFinite(Number(ambDuck.fadeSec)) ? Number(ambDuck.fadeSec) : 0.25,
      );
      if (expr) {
        chain.push(`volume=eval=frame:volume='${expr}'`);
      }
    }
    graph.push(`[${idx}:a]${chain.join(',')}[amb_pre]`);

    let ambFinal = 'amb_pre';
    if (ambUsesSidechain && ambScLabel) {
      const padExpr = durationSec !== null ? `apad=whole_dur=${round4(durationSec)}` : 'apad';
      graph.push(`[${ambScLabel}]${padExpr}[amb_sc_pad]`);
      const thresh = round4(clamp(Number(ambDuck.threshold ?? 0.04), 0.001, 1.0));
      const ratio = round2(clamp(Number(ambDuck.ratio ?? 3.0), 1, 20));
      const attack = round2(clamp(Number(ambDuck.attackMs ?? 60), 0.01, 2000));
      const release = round2(clamp(Number(ambDuck.releaseMs ?? 450), 0.01, 9000));
      const levelSc = round2(clamp(Number(ambDuck.levelSc ?? 1.0), 0.015625, 64));
      graph.push(`[amb_pre][amb_sc_pad]sidechaincompress=threshold=${thresh}:ratio=${ratio}:attack=${attack}:release=${release}:level_sc=${levelSc}[amb_ducked]`);
      ambFinal = 'amb_ducked';
    }

    if (bgmScSource === 'ambience') {
      graph.push(`[${ambFinal}]asplit=2[amb_mix][amb_sc_bgm]`);
      busOutLabels.ambience = 'amb_mix';
      bgmScLabel = 'amb_sc_bgm';
    } else {
      busOutLabels.ambience = ambFinal;
    }
  }

  // 4. BGM bus (vocalNotch EQ + sidechaincompress ducking + fade-in / outroFadeOutSec)
  if (bgmPath) {
    const idx = addInput(bgmPath, { loop: spec.loopBgm !== false });
    const preChain = [norm];
    if (durationSec !== null) {
      preChain.push(`atrim=0:${round4(durationSec)}`, 'asetpts=PTS-STARTPTS');
    }
    const bgmGainDb = Number(profile.bgm.gainDb ?? -14);
    if (Number.isFinite(bgmGainDb) && Math.abs(bgmGainDb) >= 1e-3) {
      preChain.push(`volume=${round2(bgmGainDb)}dB`);
    }
    const notch = profile.bgm.vocalNotch;
    if (notch && notch.enabled !== false && Number.isFinite(Number(notch.gainDb)) && Math.abs(Number(notch.gainDb)) >= 1e-3) {
      const freq = Number.isFinite(Number(notch.freqHz)) ? Number(notch.freqHz) : 1800;
      const q = Number.isFinite(Number(notch.q)) ? Math.max(0.1, Number(notch.q)) : 1.4;
      preChain.push(`equalizer=f=${round2(freq)}:t=q:w=${round2(q)}:g=${round2(Number(notch.gainDb))}`);
    }
    graph.push(`[${idx}:a]${preChain.join(',')}[bgm_pre]`);

    let bgmStage = 'bgm_pre';
    if (bgmScLabel) {
      const duck = profile.bgm.ducking ?? {};
      const padExpr = durationSec !== null ? `apad=whole_dur=${round4(durationSec)}` : 'apad';
      graph.push(`[${bgmScLabel}]${padExpr}[bgm_sc_pad]`);
      const thresh = round4(clamp(Number(duck.threshold ?? 0.03), 0.001, 1.0));
      const ratio = round2(clamp(Number(duck.ratio ?? 4.5), 1, 20));
      const attack = round2(clamp(Number(duck.attackMs ?? 25), 0.01, 2000));
      const release = round2(clamp(Number(duck.releaseMs ?? 280), 0.01, 9000));
      const levelSc = round2(clamp(Number(duck.levelSc ?? 1.0), 0.015625, 64));
      graph.push(`[bgm_pre][bgm_sc_pad]sidechaincompress=threshold=${thresh}:ratio=${ratio}:attack=${attack}:release=${release}:level_sc=${levelSc}[bgm_ducked]`);
      bgmStage = 'bgm_ducked';
    }

    const postFades = [];
    const fadeInSec = Number(profile.bgm.fadeInSec ?? 0);
    if (Number.isFinite(fadeInSec) && fadeInSec > 0) {
      const d = durationSec !== null ? Math.min(fadeInSec, durationSec) : fadeInSec;
      postFades.push(`afade=t=in:st=0:d=${round4(d)}`);
    }
    const outroFadeOutSec = Number(profile.bgm.outroFadeOutSec ?? 0);
    if (Number.isFinite(outroFadeOutSec) && outroFadeOutSec > 0 && durationSec !== null) {
      const d = Math.min(outroFadeOutSec, durationSec);
      const st = Math.max(0, durationSec - d);
      postFades.push(`afade=t=out:st=${round4(st)}:d=${round4(d)}`);
    }

    if (postFades.length > 0) {
      graph.push(`[${bgmStage}]${postFades.join(',')}[bgm_bus]`);
      busOutLabels.bgm = 'bgm_bus';
    } else {
      busOutLabels.bgm = bgmStage;
    }
  }

  // 5. Master bus mix + final EBU R128 loudnorm
  const activeBuses = [busOutLabels.voice, busOutLabels.bgm, busOutLabels.sfx, busOutLabels.ambience].filter(Boolean);
  let masterPre = activeBuses[0];
  if (activeBuses.length > 1) {
    graph.push(`${activeBuses.map((b) => `[${b}]`).join('')}amix=inputs=${activeBuses.length}:duration=longest:normalize=0[master_mix]`);
    masterPre = 'master_mix';
  }

  const targetLUFS = round2(clamp(Number(profile.loudness.targetLUFS ?? -14.0), -70, -5));
  const truePeakDBTP = round2(clamp(Number(profile.loudness.truePeakDBTP ?? -1.0), -9, 0));
  const targetLRA = round2(clamp(Number(profile.loudness.targetLRA ?? 7.0), 1, 50));
  const measureOnly = spec.loudnormPass === 'measure';
  const loudnormMeasured = spec.loudnormMeasured ?? null;
  const finalFilters = [];
  if (durationSec !== null) {
    finalFilters.push(`atrim=0:${round4(durationSec)}`, 'asetpts=PTS-STARTPTS');
  }
  finalFilters.push(buildTwoPassLoudnormFilter({
    targetLUFS,
    truePeakDBTP,
    targetLRA,
    measured: loudnormMeasured,
    measureOnly,
  }));
  if (!measureOnly && loudnormMeasured) {
    const tpLinear = round4(clamp(dbToLinear(truePeakDBTP - 0.1), 0.1, 0.999));
    finalFilters.push(`alimiter=limit=${tpLinear}:attack=5:release=50:level=disabled`);
  }
  graph.push(`[${masterPre}]${finalFilters.join(',')}[out]`);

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
    String(sampleRate),
    '-ac',
    String(channels),
    ...(measureOnly ? ['-f', 'null', '-'] : [...outputCodecArgs(outputPath), outputPath]),
  ];

  return {
    args,
    filterComplex,
    inputs,
    profile,
    usedRubberband,
    buses: {
      voice: Boolean(busOutLabels.voice),
      bgm: Boolean(busOutLabels.bgm),
      sfx: Boolean(busOutLabels.sfx),
      ambience: Boolean(busOutLabels.ambience),
      bgmSidechainSource: bgmScSource,
      ambienceDuckingMode: ambHasTimedWindows ? 'envelope' : ambUsesSidechain ? 'sidechain' : 'none',
    },
  };
}

async function probeAudioFile(filePath, ffprobeBin = 'ffprobe') {
  const { stdout } = await execFileAsync(ffprobeBin, [
    '-v', 'error',
    '-show_entries', 'format=duration,size,bit_rate:stream=codec_type,codec_name,sample_rate,channels,duration',
    '-of', 'json',
    filePath,
  ], { maxBuffer: 4 * 1024 * 1024 });
  const parsed = JSON.parse(stdout || '{}');
  const audioStream = (parsed.streams ?? []).find((s) => s.codec_type === 'audio') ?? null;
  const dur = Number(audioStream?.duration ?? parsed.format?.duration);
  return {
    durationSec: Number.isFinite(dur) ? dur : null,
    sizeBytes: Number(parsed.format?.size) || 0,
    codec: audioStream?.codec_name ?? null,
    sampleRate: Number(audioStream?.sample_rate) || null,
    channels: Number(audioStream?.channels) || null,
  };
}

async function inferDurationSec(spec, profile, ffprobeBin) {
  let maxDur = 0;
  if (profile.tts.enabled !== false && Array.isArray(spec.voiceSegments) && spec.voiceSegments.length > 0) {
    let voiceSum = 0;
    for (let i = 0; i < spec.voiceSegments.length; i++) {
      const seg = spec.voiceSegments[i];
      if (!seg?.path) continue;
      const info = await probeAudioFile(seg.path, ffprobeBin).catch(() => null);
      const tempo = Number(seg.tempo ?? seg.rate ?? 1.0) || 1.0;
      if (info?.durationSec) voiceSum += info.durationSec / tempo;
      if (i < spec.voiceSegments.length - 1) {
        const pauseMs = Number.isFinite(Number(seg.pauseAfterMs))
          ? Math.max(0, Number(seg.pauseAfterMs))
          : Math.max(0, Number(profile.tts.pauseBetweenClausesMs ?? 0));
        voiceSum += pauseMs / 1000;
      }
    }
    maxDur = Math.max(maxDur, voiceSum);
  }

  const sfxEvents = profile.sfx.enabled !== false
    ? (Array.isArray(spec.sfxEvents) ? spec.sfxEvents : profile.sfx.events)
    : [];
  for (const ev of sfxEvents) {
    if (!ev?.assetPath) continue;
    const info = await probeAudioFile(ev.assetPath, ffprobeBin).catch(() => null);
    const end = (Number(ev.atSec) || 0) + (info?.durationSec ?? 0);
    maxDur = Math.max(maxDur, end);
  }

  if (maxDur === 0 && spec.bgmPath) {
    const info = await probeAudioFile(spec.bgmPath, ffprobeBin).catch(() => null);
    if (info?.durationSec) maxDur = Math.max(maxDur, info.durationSec);
  }
  if (maxDur === 0 && (spec.ambiencePath || profile.ambience?.assetPath)) {
    const info = await probeAudioFile(spec.ambiencePath ?? profile.ambience.assetPath, ffprobeBin).catch(() => null);
    if (info?.durationSec) maxDur = Math.max(maxDur, info.durationSec);
  }
  return maxDur > 0 ? round4(maxDur) : null;
}

async function measureAudioLoudness(filePath, ffmpegBin = 'ffmpeg') {
  try {
    const { stderr } = await execFileAsync(ffmpegBin, [
      '-hide_banner',
      '-i', filePath,
      '-af', 'ebur128=peak=true',
      '-f', 'null', '-',
    ], { maxBuffer: 8 * 1024 * 1024 });
    return parseEbur128Summary(stderr);
  } catch {
    return { integratedLUFS: null, truePeakDBTP: null, lraLU: null };
  }
}

/**
 * Executes FFmpeg audio mixing (with accurate two-pass EBU R128 loudnorm + iterative gain/true-peak calibration)
 * and verifies the output audio stream via FFprobe.
 */
export async function runAudioMix(spec) {
  const ffmpegBin = spec?.ffmpegBin ?? 'ffmpeg';
  const ffprobeBin = spec?.ffprobeBin ?? 'ffprobe';
  const profile = mergeAudioProfile(spec?.projectAudio ?? spec?.audioProfile, spec?.episodeAudio);
  const hasRubberband = typeof spec?.hasRubberband === 'boolean'
    ? spec.hasRubberband
    : await probeRubberband(ffmpegBin);
  const useTwoPass = spec?.twoPassLoudnorm !== false && spec?.loudnormMode !== 'single-pass';

  let durationSec = spec?.durationSec;
  if (!(Number.isFinite(Number(durationSec)) && Number(durationSec) > 0)) {
    durationSec = await inferDurationSec(spec, profile, ffprobeBin);
  }

  let measured = null;
  if (useTwoPass) {
    const pass1 = buildAudioMixArgs({ ...spec, hasRubberband, durationSec, loudnormPass: 'measure' });
    try {
      const { stderr } = await execFileAsync(ffmpegBin, pass1.args, { maxBuffer: 16 * 1024 * 1024 });
      measured = parseLoudnormJson(stderr);
    } catch {
      measured = null;
    }
  }

  const built = buildAudioMixArgs({
    ...spec,
    hasRubberband,
    durationSec,
    ...(measured ? { loudnormMeasured: measured } : {}),
  });
  await mkdir(dirname(spec.outputPath), { recursive: true });

  try {
    await execFileAsync(ffmpegBin, built.args, { maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    const stderr = typeof error?.stderr === 'string' ? error.stderr.slice(-1500) : String(error?.message ?? error);
    throw Object.assign(new Error(`FFmpeg audio mix failed: ${stderr}`), {
      code: 'ffmpeg_mix_failed',
      status: 500,
      args: built.args,
      stderr,
    });
  }

  const targetLUFS = round2(clamp(Number(built.profile.loudness.targetLUFS ?? -14.0), -70, -5));
  const truePeakDBTP = round2(clamp(Number(built.profile.loudness.truePeakDBTP ?? -1.0), -9, 0));
  const sampleRate = Math.max(8000, Math.round(Number(spec?.sampleRate ?? built.profile.loudness.sampleRate ?? 48000)));
  const channels = Number(spec?.channels ?? built.profile.loudness.channels ?? 2) === 1 ? 1 : 2;

  let loudness = await measureAudioLoudness(spec.outputPath, ffmpegBin);
  let calibrated = false;

  // Iterative gain + true-peak calibration if short clips drift beyond ±0.5 LUFS or exceed truePeakDBTP
  if (useTwoPass && loudness.integratedLUFS !== null && loudness.integratedLUFS > -65) {
    const tpLimit = round4(clamp(dbToLinear(truePeakDBTP - 0.15), 0.1, 0.995));
    for (let iter = 0; iter < 2; iter++) {
      const lufsDiff = targetLUFS - loudness.integratedLUFS;
      const tpExceeds = loudness.truePeakDBTP !== null && loudness.truePeakDBTP > truePeakDBTP;
      if (Math.abs(lufsDiff) <= 0.45 && !tpExceeds) break;
      const gainDb = round2(clamp(lufsDiff, -18, 18));
      const tmpOut = `${spec.outputPath}.${process.pid}.${randomBytes(4).toString('hex')}.cal${extname(spec.outputPath) || '.wav'}`;
      try {
        await execFileAsync(ffmpegBin, [
          '-hide_banner',
          '-y',
          '-i', spec.outputPath,
          '-af', `volume=${gainDb}dB,alimiter=limit=${tpLimit}:attack=5:release=50:level=disabled`,
          '-ar', String(sampleRate),
          '-ac', String(channels),
          ...outputCodecArgs(spec.outputPath),
          tmpOut,
        ], { maxBuffer: 16 * 1024 * 1024 });
        await rename(tmpOut, spec.outputPath);
        calibrated = true;
        loudness = await measureAudioLoudness(spec.outputPath, ffmpegBin);
      } catch {
        await rm(tmpOut, { force: true }).catch(() => {});
        break;
      }
    }
  }

  const probe = await probeAudioFile(spec.outputPath, ffprobeBin);
  if (!probe.codec || !(probe.durationSec > 0)) {
    throw Object.assign(new Error(`Audio mix produced invalid output: ${spec.outputPath}`), {
      code: 'invalid_mix_output',
      status: 500,
    });
  }

  return {
    outputPath: spec.outputPath,
    probe,
    loudness: {
      ...loudness,
      twoPass: Boolean(measured),
      calibrated,
    },
    args: built.args,
    filterComplex: built.filterComplex,
    usedRubberband: built.usedRubberband,
    buses: built.buses,
    profile: built.profile,
  };
}
