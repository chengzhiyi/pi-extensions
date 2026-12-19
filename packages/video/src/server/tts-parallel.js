// Concurrent hash-cached TTS orchestrator for @chengzhiyi/pi-video.
// Zero runtime dependencies: bounded worker pool (1..8, default 5), deterministic SHA-256 cache keys,
// atomic write + RIFF/WAV (>= 44 B) validation, jittered exponential backoff on transient failures only,
// and pluggable provider registry.

import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { mergeAudioProfile, resolveLineTtsProfile, toSpokenText } from './audio-profile.js';
import {
  assertGoogleCloudAdcOnly,
  googleCloudGeminiTtsProvider,
  googleVertexGeminiTtsProvider,
} from './google-cloud-tts.js';

export const DEFAULT_TTS_WORKERS = 5;
export const MIN_TTS_WORKERS = 1;
export const MAX_TTS_WORKERS = 8;
export const DEFAULT_TTS_CACHE_DIR = '.film/cache/tts';
export const TRANSIENT_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504]);

const TRANSIENT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ABORT_ERR',
]);

function sanitizeSegment(raw, fallback) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 48);
  return cleaned || fallback;
}

/**
 * Deterministic SHA-256 content hash over synthesis parameters.
 */
export function computeTtsCacheKey({ provider, model, voiceId, languageCode, rate, pitch, stylePrompt, spokenText }) {
  const fields = [
    String(provider ?? 'default'),
    String(model ?? ''),
    String(voiceId ?? 'default'),
    Number.isFinite(Number(rate)) ? Number(rate) : 1.0,
    Number.isFinite(Number(pitch)) ? Number(pitch) : 0,
    String(stylePrompt ?? ''),
    String(spokenText ?? ''),
  ];
  if (typeof languageCode === 'string' && languageCode.trim()) {
    fields.push(`lang:${languageCode.trim()}`);
  }
  const payload = JSON.stringify(fields);
  return createHash('sha256').update(payload).digest('hex');
}

export function buildTtsCacheFilename({ lineId, voiceKey, hash }) {
  const safeLine = sanitizeSegment(lineId, 'line');
  const safeVoice = sanitizeSegment(voiceKey, 'default');
  const hash16 = String(hash ?? '').slice(0, 16);
  return `${safeLine}_${safeVoice}_${hash16}.wav`;
}

/**
 * Validates that a buffer is a well-formed RIFF/WAVE payload of at least 44 bytes.
 */
export function validateWavBuffer(input) {
  const buf = Buffer.isBuffer(input)
    ? input
    : input instanceof Uint8Array
      ? Buffer.from(input.buffer, input.byteOffset, input.byteLength)
      : input instanceof ArrayBuffer
        ? Buffer.from(input)
        : null;
  if (!buf) return { valid: false, reason: 'TTS output is not binary audio data', bytes: 0 };
  if (buf.length < 44) return { valid: false, reason: `WAV payload too small (${buf.length} < 44 bytes)`, bytes: buf.length };
  const riff = buf.subarray(0, 4).toString('ascii');
  const wave = buf.subarray(8, 12).toString('ascii');
  if (riff !== 'RIFF' || wave !== 'WAVE') {
    return { valid: false, reason: `Invalid WAV header (got ${JSON.stringify(riff)}/${JSON.stringify(wave)})`, bytes: buf.length };
  }
  return { valid: true, bytes: buf.length, buffer: buf };
}

/**
 * Returns true ONLY for transient recoverable errors: HTTP 408/429/500/502/503/504 or network timeouts.
 * Never retries 4xx client errors (400/401/403/404/422) or WAV corruption errors.
 */
export function isTransientTtsError(error) {
  if (!error || typeof error !== 'object') return false;
  if (
    error.retryable === false ||
    error.code === 'invalid_wav' ||
    error.code === 'unknown_tts_provider' ||
    error.code === 'ai_studio_forbidden' ||
    error.code === 'adc_auth_failed'
  ) {
    return false;
  }
  const statusCode = error.statusCode ?? error.status ?? error.response?.status;
  if (typeof statusCode === 'number' && Number.isFinite(statusCode)) {
    return TRANSIENT_STATUS_CODES.has(statusCode);
  }
  if (typeof error.code === 'string' && TRANSIENT_ERROR_CODES.has(error.code)) return true;
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return true;
  const message = typeof error.message === 'string' ? error.message : '';
  return /\b(timeout|timed out|econnreset|socket hang up|network error)\b/i.test(message);
}

/**
 * Generic HTTP JSON -> WAV provider using Node's built-in fetch (zero external deps).
 */
async function httpJsonTtsProvider(req) {
  const cfg = req.config ?? {};
  const endpoint = cfg.endpoint;
  if (typeof endpoint !== 'string' || !endpoint) {
    throw Object.assign(new Error('http-json TTS provider requires providerConfig.endpoint'), {
      code: 'invalid_provider_config',
      statusCode: 400,
    });
  }
  assertGoogleCloudAdcOnly(cfg, { endpoint, providerName: req.provider });
  const timeoutMs = Number.isFinite(Number(cfg.timeoutMs)) ? Math.max(1000, Number(cfg.timeoutMs)) : 30_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(Object.assign(new Error('TTS request timed out'), { name: 'TimeoutError', code: 'ETIMEDOUT' })), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cfg.headers ?? {}) },
      body: JSON.stringify({
        model: req.model,
        voiceId: req.voiceId,
        rate: req.rate,
        pitch: req.pitch,
        stylePrompt: req.stylePrompt,
        text: req.spokenText,
        format: 'wav',
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw Object.assign(new Error(`TTS HTTP ${res.status}: ${body.slice(0, 200)}`), { statusCode: res.status });
    }
    return Buffer.from(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

export function createTtsProviderRegistry(initial = {}) {
  const providers = new Map();
  providers.set('http-json', httpJsonTtsProvider);
  providers.set('google-cloud-gemini-tts', googleCloudGeminiTtsProvider);
  providers.set('google-vertex-gemini-tts', googleVertexGeminiTtsProvider);
  for (const [name, fn] of Object.entries(initial)) {
    if (typeof fn === 'function') providers.set(name, fn);
  }
  return {
    register(name, adapter) {
      if (typeof name !== 'string' || !name.trim()) throw new Error('Provider name must be a non-empty string');
      if (typeof adapter !== 'function') throw new Error(`Provider "${name}" adapter must be a function`);
      providers.set(name.trim(), adapter);
    },
    get(name) {
      return providers.get(name) ?? null;
    },
    has(name) {
      return providers.has(name);
    },
    list() {
      return [...providers.keys()].sort();
    },
  };
}

const defaultRegistry = createTtsProviderRegistry();

export function registerTtsProvider(name, adapter) {
  defaultRegistry.register(name, adapter);
}

export function getTtsProvider(name) {
  return defaultRegistry.get(name);
}

export function listTtsProviders() {
  return defaultRegistry.list();
}

async function readValidCachedWav(filePath) {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size < 44) return null;
    const data = await readFile(filePath);
    const check = validateWavBuffer(data);
    return check.valid ? { bytes: check.bytes } : null;
  } catch {
    return null;
  }
}

async function writeWavAtomically(targetPath, rawAudio) {
  const check = validateWavBuffer(rawAudio);
  if (!check.valid) {
    throw Object.assign(new Error(check.reason), { code: 'invalid_wav', statusCode: 422, retryable: false });
  }
  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmpPath, check.buffer);
    const info = await stat(tmpPath);
    if (info.size < 44) {
      throw Object.assign(new Error(`Written WAV file too small (${info.size} bytes)`), { code: 'invalid_wav', retryable: false });
    }
    await rename(tmpPath, targetPath);
    return check.bytes;
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

function resolveAdapter(providerName, synthesizeLine, providers, providerConfig) {
  assertGoogleCloudAdcOnly(providerConfig, { providerName });
  if (typeof synthesizeLine === 'function') return synthesizeLine;

  const effectiveName =
    providerName === 'default' &&
    typeof (providerConfig?.provider ?? providerConfig?.defaultProvider) === 'string' &&
    (providerConfig.provider ?? providerConfig.defaultProvider).trim() &&
    (providerConfig.provider ?? providerConfig.defaultProvider).trim() !== 'default'
      ? (providerConfig.provider ?? providerConfig.defaultProvider).trim()
      : providerName;

  assertGoogleCloudAdcOnly(providerConfig, { providerName: effectiveName });

  if (providers && typeof providers.get === 'function') {
    const found = providers.get(effectiveName);
    if (typeof found === 'function') return found;
  } else if (providers && typeof providers === 'object' && typeof providers[effectiveName] === 'function') {
    return providers[effectiveName];
  }
  const globalFound = defaultRegistry.get(effectiveName);
  if (typeof globalFound === 'function') return globalFound;

  const available = [
    ...(providers && typeof providers.list === 'function' ? providers.list() : []),
    ...defaultRegistry.list(),
  ];
  const uniqueAvailable = [...new Set(available)].sort();
  const hint = effectiveName === 'default'
    ? `No default TTS provider configured. Set audioProfile.tts.provider (or providerConfig.provider) to one of: ${uniqueAvailable.join(', ')}.`
    : `Unknown TTS provider "${effectiveName}". Available built-in providers: ${uniqueAvailable.join(', ')}. Register a custom provider or pass synthesizeLine.`;
  throw Object.assign(new Error(hint), {
    code: 'unknown_tts_provider',
    statusCode: 400,
    retryable: false,
  });
}

/**
 * Synthesizes dialogue lines concurrently with deterministic SHA-256 content-hash caching,
 * atomic validated WAV writes, bounded concurrency (1..8), exact input order preservation,
 * and jittered exponential backoff retries on transient failures only.
 */
export async function synthesizeLinesParallel(options) {
  const lines = Array.isArray(options?.lines) ? options.lines : [];
  const baseProfile = mergeAudioProfile(options?.projectAudio ?? options?.audioProfile, options?.episodeAudio);
  const extraPronunciation = options?.pronunciationMap;
  const cacheDir = resolve(options?.cwd ?? process.cwd(), options?.cacheDir ?? DEFAULT_TTS_CACHE_DIR);
  const workers = Math.max(MIN_TTS_WORKERS, Math.min(MAX_TTS_WORKERS, Math.floor(Number(options?.workers ?? DEFAULT_TTS_WORKERS) || DEFAULT_TTS_WORKERS)));
  const maxRetries = Math.max(0, Math.floor(Number(options?.maxRetries ?? 3)));
  const baseDelayMs = Math.max(0, Number(options?.baseDelayMs ?? 250));
  const maxDelayMs = Math.max(baseDelayMs, Number(options?.maxDelayMs ?? 8000));
  const sleepFn = typeof options?.sleep === 'function' ? options.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
  const randomFn = typeof options?.random === 'function' ? options.random : Math.random;

  if (baseProfile.tts.enabled === false) {
    return {
      lines: lines.map((line, index) => ({
        index,
        id: String(line?.id ?? `line-${index}`),
        voiceKey: typeof line?.voiceKey === 'string' && line.voiceKey.trim() ? line.voiceKey.trim() : 'default',
        text: typeof line?.text === 'string' ? line.text : '',
        spokenText: '',
        hash: null,
        hash16: null,
        audioPath: null,
        bytes: 0,
        cached: false,
        skipped: true,
        reason: 'tts_disabled',
        attempts: 0,
      })),
      cacheHits: 0,
      cacheMisses: 0,
      skipped: lines.length,
      cacheDir,
    };
  }

  const results = new Array(lines.length);
  const tasks = [];
  let cacheHits = 0;
  let cacheMisses = 0;
  let skipped = 0;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? {};
    const lineId = String(line.id ?? `line-${index}`);
    const displayText = typeof line.text === 'string' ? line.text : String(line.text ?? '');
    const { voiceKey, profile: lineProfile } = resolveLineTtsProfile(baseProfile, line);

    const combinedMap = extraPronunciation
      ? { ...(lineProfile.tts.pronunciationMap ?? {}), ...extraPronunciation }
      : (lineProfile.tts.pronunciationMap ?? {});
    const spokenText = toSpokenText(displayText, combinedMap);

    if (lineProfile.tts.enabled === false || line.enabled === false || !spokenText.trim()) {
      skipped++;
      results[index] = {
        index,
        id: lineId,
        voiceKey,
        text: displayText,
        spokenText,
        hash: null,
        hash16: null,
        audioPath: null,
        bytes: 0,
        cached: false,
        skipped: true,
        reason: lineProfile.tts.enabled === false || line.enabled === false ? 'line_disabled' : 'empty_text',
        attempts: 0,
      };
      continue;
    }

    const synthParams = {
      provider: lineProfile.tts.provider,
      model: lineProfile.tts.model,
      voiceId: lineProfile.tts.voiceId,
      languageCode: lineProfile.tts.languageCode || '',
      rate: lineProfile.tts.rate,
      pitch: lineProfile.tts.pitch,
      stylePrompt: lineProfile.tts.stylePrompt,
      spokenText,
    };
    const hash = computeTtsCacheKey(synthParams);
    const filename = buildTtsCacheFilename({ lineId, voiceKey, hash });
    const audioPath = join(cacheDir, filename);

    tasks.push({
      index,
      lineId,
      voiceKey,
      displayText,
      synthParams,
      hash,
      hash16: hash.slice(0, 16),
      audioPath,
    });
  }

  if (tasks.length === 0) {
    return { lines: results, cacheHits, cacheMisses, skipped, cacheDir };
  }

  await mkdir(cacheDir, { recursive: true });

  let cursor = 0;
  let firstError = null;

  async function processTask(task) {
    const existing = await readValidCachedWav(task.audioPath);
    if (existing) {
      cacheHits++;
      results[task.index] = {
        index: task.index,
        id: task.lineId,
        voiceKey: task.voiceKey,
        text: task.displayText,
        spokenText: task.synthParams.spokenText,
        hash: task.hash,
        hash16: task.hash16,
        audioPath: task.audioPath,
        bytes: existing.bytes,
        cached: true,
        skipped: false,
        attempts: 0,
      };
      return;
    }

    const adapter = resolveAdapter(task.synthParams.provider, options?.synthesizeLine, options?.providers, options?.providerConfig);
    let attempts = 0;
    let output;
    for (;;) {
      attempts++;
      try {
        output = await adapter({
          lineId: task.lineId,
          voiceKey: task.voiceKey,
          text: task.displayText,
          ...task.synthParams,
          config: options?.providerConfig,
        });
        break;
      } catch (error) {
        if (attempts <= maxRetries && isTransientTtsError(error)) {
          const exp = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempts - 1)));
          const jitter = 0.5 + Math.max(0, Math.min(1, Number(randomFn()))) * 0.5;
          await sleepFn(Math.round(exp * jitter));
          continue;
        }
        throw Object.assign(
          error instanceof Error ? error : new Error(String(error)),
          { lineId: task.lineId, attempts },
        );
      }
    }

    const rawAudio = output && typeof output === 'object' && !Buffer.isBuffer(output) && !(output instanceof Uint8Array) && !(output instanceof ArrayBuffer)
      ? output.audio
      : output;
    const durationSec = output && typeof output === 'object' && typeof output.durationSec === 'number' ? output.durationSec : undefined;
    const bytes = await writeWavAtomically(task.audioPath, rawAudio);
    cacheMisses++;
    results[task.index] = {
      index: task.index,
      id: task.lineId,
      voiceKey: task.voiceKey,
      text: task.displayText,
      spokenText: task.synthParams.spokenText,
      hash: task.hash,
      hash16: task.hash16,
      audioPath: task.audioPath,
      bytes,
      cached: false,
      skipped: false,
      attempts,
      ...(durationSec !== undefined ? { durationSec } : {}),
    };
  }

  const poolSize = Math.min(workers, tasks.length);
  const workerLoops = Array.from({ length: poolSize }, async () => {
    for (;;) {
      if (firstError) return;
      const i = cursor++;
      if (i >= tasks.length) return;
      try {
        await processTask(tasks[i]);
      } catch (error) {
        if (!firstError) firstError = error;
        return;
      }
    }
  });

  await Promise.all(workerLoops);
  if (firstError) throw firstError;

  return { lines: results, cacheHits, cacheMisses, skipped, cacheDir };
}
