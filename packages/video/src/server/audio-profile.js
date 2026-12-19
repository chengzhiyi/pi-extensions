// Parameterized audio profile engine for @chengzhiyi/pi-video.
// Zero runtime dependencies; supports 3-tier profile merging (project/style-profile -> episode -> line),
// named broadcast loudness presets, wordless foley/ambient workflows (tts.enabled: false),
// timestamped SFX events, multi-layer ambience ducking, and non-mutating spoken text pronunciation mapping.

export const LOUDNESS_PRESETS = Object.freeze({
  'social-cinematic': Object.freeze({ targetLUFS: -14.0, truePeakDBTP: -1.0, targetLRA: 7.0 }),
  'calm-screencast': Object.freeze({ targetLUFS: -16.0, truePeakDBTP: -1.5, targetLRA: 6.0 }),
  'ambient-cinema': Object.freeze({ targetLUFS: -22.0, truePeakDBTP: -2.0, targetLRA: 9.0 }),
});

export const DEFAULT_AUDIO_PROFILE = Object.freeze({
  preset: 'social-cinematic',
  loudness: Object.freeze({
    targetLUFS: -14.0,
    truePeakDBTP: -1.0,
    targetLRA: 7.0,
    sampleRate: 48000,
    channels: 2,
  }),
  tts: Object.freeze({
    enabled: true,
    provider: 'default',
    model: '',
    voiceId: 'default',
    languageCode: '',
    rate: 1.0,
    pitch: 0,
    stylePrompt: '',
    pauseBetweenClausesMs: 180,
    pronunciationMap: Object.freeze({}),
    postChain: Object.freeze({
      highpassHz: 80,
      warmthEq: Object.freeze({
        enabled: true,
        freqHz: 240,
        q: 1.1,
        gainDb: 1.5,
      }),
      compressor: Object.freeze({
        enabled: true,
        thresholdDb: -18,
        ratio: 3.0,
        attackMs: 8,
        releaseMs: 120,
        makeupDb: 2.0,
      }),
      reverb: Object.freeze({
        enabled: false,
        inGain: 0.8,
        outGain: 0.88,
        delaysMs: Object.freeze([40, 80]),
        decays: Object.freeze([0.25, 0.15]),
      }),
    }),
    voices: Object.freeze({}),
  }),
  bgm: Object.freeze({
    enabled: true,
    gainDb: -14,
    vocalNotch: Object.freeze({
      enabled: true,
      freqHz: 1800,
      q: 1.4,
      gainDb: -4.5,
    }),
    ducking: Object.freeze({
      enabled: true,
      threshold: 0.03,
      ratio: 4.5,
      attackMs: 25,
      releaseMs: 280,
      levelSc: 1.0,
    }),
    fadeInSec: 0.5,
    outroFadeOutSec: 2.0,
  }),
  sfx: Object.freeze({
    enabled: true,
    defaultGainDb: -6,
    events: Object.freeze([]),
  }),
  ambience: Object.freeze({
    enabled: false,
    gainDb: -18,
    assetPath: null,
  }),
  ambienceDucking: Object.freeze({
    enabled: false,
    mode: 'envelope',
    duckDb: -12,
    fadeSec: 0.25,
    windows: Object.freeze([]),
    threshold: 0.04,
    ratio: 3.0,
    attackMs: 60,
    releaseMs: 450,
    levelSc: 1.0,
  }),
});

const AUDIO_ROOT_KEYS = new Set([
  'preset',
  'loudnessPreset',
  'loudness',
  'targetLUFS',
  'truePeakDBTP',
  'targetLRA',
  'tts',
  'bgm',
  'sfx',
  'ambience',
  'ambienceDucking',
]);

const LINE_TTS_SHORTHAND_KEYS = new Set([
  'enabled',
  'provider',
  'model',
  'voiceId',
  'voiceName',
  'languageCode',
  'rate',
  'pitch',
  'stylePrompt',
  'pauseBetweenClausesMs',
  'pronunciationMap',
  'postChain',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = cloneValue(v);
    return out;
  }
  return value;
}

function deepMergeInto(target, source) {
  if (!isPlainObject(source)) return target;
  for (const [key, val] of Object.entries(source)) {
    if (val === undefined) continue;
    if (Array.isArray(val)) {
      target[key] = cloneValue(val);
    } else if (isPlainObject(val)) {
      if (!isPlainObject(target[key])) target[key] = {};
      deepMergeInto(target[key], val);
    } else {
      target[key] = val;
    }
  }
  return target;
}

/**
 * Extracts an audio profile object from either a full `style-profile.json`
 * (reading `#/audio`) or a direct `audioProfile` object.
 */
export function extractAudioConfig(input) {
  if (!isPlainObject(input)) return {};
  if (isPlainObject(input.audio)) {
    const keys = Object.keys(input);
    const hasDirectAudioKeys = keys.some((k) => AUDIO_ROOT_KEYS.has(k));
    if (!hasDirectAudioKeys) return input.audio;
    // Full style-profile.json object with sibling sections (e.g. visual, typography, schemaVersion).
    if ('visual' in input || 'typography' in input || 'schemaVersion' in input || 'styleId' in input) {
      return input.audio;
    }
  }
  return input;
}

function normalizePostChainAliases(chain) {
  if (!isPlainObject(chain)) return;
  if (typeof chain.warmthGainDb === 'number' && Number.isFinite(chain.warmthGainDb)) {
    if (!isPlainObject(chain.warmthEq)) chain.warmthEq = {};
    if (chain.warmthEq.gainDb === undefined) chain.warmthEq.gainDb = chain.warmthGainDb;
    if (chain.warmthEq.enabled === undefined) chain.warmthEq.enabled = chain.warmthGainDb !== 0;
    delete chain.warmthGainDb;
  }
  if (typeof chain.compRatio === 'number' && Number.isFinite(chain.compRatio)) {
    if (!isPlainObject(chain.compressor)) chain.compressor = {};
    if (chain.compressor.ratio === undefined) chain.compressor.ratio = chain.compRatio;
    if (chain.compressor.enabled === undefined) chain.compressor.enabled = chain.compRatio > 1;
    delete chain.compRatio;
  }
  if (typeof chain.reverbWet === 'number' && Number.isFinite(chain.reverbWet)) {
    if (!isPlainObject(chain.reverb)) chain.reverb = {};
    const wet = Math.max(0, Math.min(1, chain.reverbWet));
    if (chain.reverb.enabled === undefined) chain.reverb.enabled = wet > 0;
    if (chain.reverb.outGain === undefined && wet > 0) {
      chain.reverb.outGain = Number((0.7 + wet * 0.25).toFixed(3));
    }
    delete chain.reverbWet;
  }
}

function normalizeRateValue(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const pct = raw.trim().match(/^([+-]?\d+(?:\.\d+)?)%$/);
    if (pct) {
      const delta = Number(pct[1]) / 100;
      if (Number.isFinite(delta)) return Math.max(0.25, Math.min(4.0, Number((1 + delta).toFixed(4))));
    }
  }
  return undefined;
}

function normalizeTier(rawTier, isLineTier = false) {
  const extracted = extractAudioConfig(rawTier);
  if (!isPlainObject(extracted) || Object.keys(extracted).length === 0) return null;

  const tier = cloneValue(extracted);

  // Support `loudnessPreset` and `loudness.activePreset` aliases for `preset`.
  if (typeof tier.loudnessPreset === 'string' && !tier.preset) {
    tier.preset = tier.loudnessPreset;
  }
  delete tier.loudnessPreset;
  if (isPlainObject(tier.loudness) && typeof tier.loudness.activePreset === 'string') {
    if (!tier.preset) tier.preset = tier.loudness.activePreset;
    // Allow custom presets map inside `loudness.presets[activePreset]` when not overriding explicit numbers
    const customPreset = isPlainObject(tier.loudness.presets)
      ? tier.loudness.presets[tier.loudness.activePreset]
      : null;
    if (isPlainObject(customPreset)) {
      for (const k of ['targetLUFS', 'truePeakDBTP', 'targetLRA']) {
        if (tier.loudness[k] === undefined && typeof customPreset[k] === 'number' && Number.isFinite(customPreset[k])) {
          tier.loudness[k] = customPreset[k];
        }
      }
    }
    delete tier.loudness.activePreset;
    delete tier.loudness.presets;
  }

  // Fold flat loudness shorthands into `loudness` when provided.
  for (const k of ['targetLUFS', 'truePeakDBTP', 'targetLRA']) {
    if (typeof tier[k] === 'number' && Number.isFinite(tier[k])) {
      if (!isPlainObject(tier.loudness)) tier.loudness = {};
      if (tier.loudness[k] === undefined) tier.loudness[k] = tier[k];
      delete tier[k];
    }
  }

  // Normalize line-level TTS shorthands into `tts` when passed directly on the 3rd tier.
  if (isLineTier) {
    for (const k of LINE_TTS_SHORTHAND_KEYS) {
      if (tier[k] !== undefined) {
        if (!isPlainObject(tier.tts)) tier.tts = {};
        if (k === 'pronunciationMap' || k === 'postChain') {
          if (!isPlainObject(tier.tts[k])) tier.tts[k] = {};
          deepMergeInto(tier.tts[k], tier[k]);
        } else if (tier.tts[k] === undefined) {
          tier.tts[k] = tier[k];
        }
        delete tier[k];
      }
    }
  }

  // Normalize style-profile.json aliases for bgm, sfx, and tts postChain/voices.
  if (isPlainObject(tier.bgm)) {
    if (typeof tier.bgm.baseVolumeDb === 'number' && Number.isFinite(tier.bgm.baseVolumeDb)) {
      if (tier.bgm.gainDb === undefined) tier.bgm.gainDb = tier.bgm.baseVolumeDb;
      delete tier.bgm.baseVolumeDb;
    }
  }
  if (isPlainObject(tier.sfx)) {
    if (typeof tier.sfx.busGainDb === 'number' && Number.isFinite(tier.sfx.busGainDb)) {
      if (tier.sfx.defaultGainDb === undefined) tier.sfx.defaultGainDb = tier.sfx.busGainDb;
      delete tier.sfx.busGainDb;
    }
  }
  if (isPlainObject(tier.tts)) {
    if (typeof tier.tts.voiceName === 'string' && tier.tts.voiceName.trim()) {
      if (!tier.tts.voiceId || tier.tts.voiceId === 'default') tier.tts.voiceId = tier.tts.voiceName.trim();
      delete tier.tts.voiceName;
    }
    const parsedRate = normalizeRateValue(tier.tts.rate);
    if (parsedRate !== undefined) tier.tts.rate = parsedRate;
    normalizePostChainAliases(tier.tts.postChain);
    if (isPlainObject(tier.tts.voices)) {
      for (const voiceEntry of Object.values(tier.tts.voices)) {
        if (!isPlainObject(voiceEntry)) continue;
        if (typeof voiceEntry.voiceName === 'string' && voiceEntry.voiceName.trim()) {
          if (!voiceEntry.voiceId || voiceEntry.voiceId === 'default') voiceEntry.voiceId = voiceEntry.voiceName.trim();
          delete voiceEntry.voiceName;
        }
        const vRate = normalizeRateValue(voiceEntry.rate);
        if (vRate !== undefined) voiceEntry.rate = vRate;
        normalizePostChainAliases(voiceEntry.postChain);
      }
    }
  }

  // Support `regions` alias on `ambienceDucking` (normalized to `windows`).
  if (isPlainObject(tier.ambienceDucking) && Array.isArray(tier.ambienceDucking.regions) && !Array.isArray(tier.ambienceDucking.windows)) {
    tier.ambienceDucking.windows = tier.ambienceDucking.regions;
  }
  // Support shorthand array of windows directly on `ambienceDucking`.
  if (Array.isArray(tier.ambienceDucking)) {
    tier.ambienceDucking = { enabled: tier.ambienceDucking.length > 0, mode: 'envelope', windows: tier.ambienceDucking };
  }

  return tier;
}

function applyTier(acc, rawTier, isLineTier = false) {
  const tier = normalizeTier(rawTier, isLineTier);
  if (!tier) return acc;

  // Apply named loudness preset BEFORE explicit loudness overrides in the same tier.
  if (typeof tier.preset === 'string' && Object.prototype.hasOwnProperty.call(LOUDNESS_PRESETS, tier.preset)) {
    const presetValues = LOUDNESS_PRESETS[tier.preset];
    acc.preset = tier.preset;
    acc.loudness.targetLUFS = presetValues.targetLUFS;
    acc.loudness.truePeakDBTP = presetValues.truePeakDBTP;
    acc.loudness.targetLRA = presetValues.targetLRA;
  }

  deepMergeInto(acc, tier);
  return acc;
}

/**
 * Performs a clean 3-tier non-mutating deep merge:
 * DEFAULT_AUDIO_PROFILE -> projectAudio (or style-profile.json#/audio) -> episodeAudio -> lineOverrides.
 */
export function mergeAudioProfile(projectAudio, episodeAudio, lineOverrides) {
  const merged = cloneValue(DEFAULT_AUDIO_PROFILE);
  applyTier(merged, projectAudio, false);
  applyTier(merged, episodeAudio, false);
  applyTier(merged, lineOverrides, true);

  // Normalize SFX events array into clean descriptors.
  if (!Array.isArray(merged.sfx.events)) {
    merged.sfx.events = [];
  } else {
    merged.sfx.events = merged.sfx.events
      .filter((ev) => isPlainObject(ev) && typeof ev.assetPath === 'string' && ev.assetPath.trim().length > 0)
      .map((ev) => ({
        atSec: Number.isFinite(Number(ev.atSec)) ? Math.max(0, Number(ev.atSec)) : 0,
        assetPath: ev.assetPath.trim(),
        ...(ev.gainDb !== undefined && Number.isFinite(Number(ev.gainDb)) ? { gainDb: Number(ev.gainDb) } : {}),
        ...(ev.pan !== undefined && Number.isFinite(Number(ev.pan)) ? { pan: Math.max(-1, Math.min(1, Number(ev.pan))) } : {}),
      }));
  }

  // Normalize ambienceDucking windows.
  if (!Array.isArray(merged.ambienceDucking.windows)) {
    merged.ambienceDucking.windows = [];
  } else {
    merged.ambienceDucking.windows = merged.ambienceDucking.windows
      .filter((w) => isPlainObject(w) && Number.isFinite(Number(w.startSec)) && Number.isFinite(Number(w.endSec)) && Number(w.endSec) > Number(w.startSec))
      .map((w) => ({
        startSec: Math.max(0, Number(w.startSec)),
        endSec: Number(w.endSec),
        ...(w.duckDb !== undefined && Number.isFinite(Number(w.duckDb)) ? { duckDb: Number(w.duckDb) } : {}),
        ...(w.fadeSec !== undefined && Number.isFinite(Number(w.fadeSec)) ? { fadeSec: Math.max(0, Number(w.fadeSec)) } : {}),
      }));
  }

  return merged;
}

/**
 * Resolves effective TTS configuration for a single dialogue line by layering
 * `profile.tts`, `profile.tts.voices[voiceKey]`, and line-level overrides without mutating inputs.
 */
export function resolveLineTtsProfile(baseProfile, line = {}) {
  const voiceKey = typeof line.voiceKey === 'string' && line.voiceKey.trim() ? line.voiceKey.trim() : 'default';
  const voiceEntry = isPlainObject(baseProfile?.tts?.voices?.[voiceKey]) ? baseProfile.tts.voices[voiceKey] : null;
  const lineOverride = isPlainObject(line.overrides) ? { ...line.overrides } : {};
  for (const k of LINE_TTS_SHORTHAND_KEYS) {
    if (line[k] !== undefined) lineOverride[k] = line[k];
  }
  const withVoice = voiceEntry ? mergeAudioProfile(baseProfile, { tts: voiceEntry }, lineOverride) : mergeAudioProfile(baseProfile, null, lineOverride);
  return { voiceKey, profile: withVoice };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectPronunciationEntries(pronunciationMap) {
  const entries = [];
  if (!pronunciationMap) return entries;
  if (pronunciationMap instanceof Map) {
    for (const [k, v] of pronunciationMap.entries()) {
      if (typeof k === 'string' && k.length > 0 && typeof v === 'string') entries.push([k, v]);
    }
  } else if (Array.isArray(pronunciationMap)) {
    for (const item of pronunciationMap) {
      if (Array.isArray(item) && typeof item[0] === 'string' && item[0].length > 0 && typeof item[1] === 'string') {
        entries.push([item[0], item[1]]);
      } else if (isPlainObject(item)) {
        const key = item.term ?? item.from ?? item.match;
        const val = item.spoken ?? item.to ?? item.replace;
        if (typeof key === 'string' && key.length > 0 && typeof val === 'string') entries.push([key, val]);
      }
    }
  } else if (isPlainObject(pronunciationMap)) {
    for (const [k, v] of Object.entries(pronunciationMap)) {
      if (k.length > 0 && typeof v === 'string') entries.push([k, v]);
    }
  }
  return entries;
}

/**
 * Applies pronunciation replacements ONLY to synthesis input text, returning a new string
 * without mutating any display/caption text or input structures.
 * Longest keys match first in a single pass, with ASCII word-edge guards so short ASCII tokens
 * (e.g. "pi") never corrupt enclosing identifiers (e.g. "pipeline"), while CJK & symbols ("C++", ".pi3d") match cleanly.
 */
export function toSpokenText(text, pronunciationMap) {
  const source = typeof text === 'string' ? text : String(text ?? '');
  if (!source) return '';
  const entries = collectPronunciationEntries(pronunciationMap);
  if (entries.length === 0) return source;

  const lookup = new Map();
  for (const [k, v] of entries) lookup.set(k, v);

  const sortedKeys = [...lookup.keys()].sort((a, b) => b.length - a.length);
  const pattern = sortedKeys
    .map((key) => {
      const escaped = escapeRegExp(key);
      const prefix = /^[A-Za-z0-9_]/.test(key) ? '(?<![A-Za-z0-9_])' : '';
      const suffix = /[A-Za-z0-9_]$/.test(key) ? '(?![A-Za-z0-9_])' : '';
      return `${prefix}${escaped}${suffix}`;
    })
    .join('|');

  const regex = new RegExp(pattern, 'g');
  return source.replace(regex, (matched) => lookup.get(matched) ?? matched);
}
