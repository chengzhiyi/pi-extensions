// Native Google Cloud Gemini-TTS & Vertex AI Gemini-TTS providers (ADC-only) for @chengzhiyi/pi-video.
// Zero runtime dependencies: uses local Google Cloud Application Default Credentials (ADC) via
// `gcloud auth application-default print-access-token` with 45-minute in-memory caching, resolves
// quota project dynamically (never hardcoded), and strictly forbids AI Studio endpoints or API keys.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const GOOGLE_CLOUD_TTS_ENDPOINT = 'https://texttospeech.googleapis.com/v1/text:synthesize';
export const DEFAULT_CLOUD_TTS_MODEL = 'gemini-2.5-flash-tts';
export const DEFAULT_VERTEX_TTS_MODEL = 'gemini-2.5-flash-preview-tts';
export const DEFAULT_VERTEX_LOCATION = 'us-central1';
export const DEFAULT_SAMPLE_RATE_HZ = 24000;
export const DEFAULT_TOKEN_TTL_MS = 45 * 60 * 1000;

const AI_STUDIO_HOST_RE = /generativelanguage\.googleapis\.com/i;
const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const JP_KANA_RE = /[\u3040-\u30ff]/;
const KR_HANGUL_RE = /[\uac00-\ud7af]/;

const tokenCache = new Map();
const projectCache = new Map();

function createNonRetryableError(message, code, statusCode = 400) {
  return Object.assign(new Error(message), {
    code,
    statusCode,
    status: statusCode,
    retryable: false,
  });
}

/**
 * Strictly rejects any AI Studio (`generativelanguage.googleapis.com`) URL or API-key auth config.
 * Only Google Cloud ADC (`google-cloud-gemini-tts` or `google-vertex-gemini-tts`) is permitted.
 */
export function assertGoogleCloudAdcOnly(config = {}, { endpoint, providerName } = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const urlsToCheck = [endpoint, cfg.endpoint, cfg.baseUrl, cfg.url].filter((u) => typeof u === 'string' && u.trim());
  for (const url of urlsToCheck) {
    if (AI_STUDIO_HOST_RE.test(url)) {
      throw createNonRetryableError(
        `AI Studio endpoint (${url}) is forbidden. Only Google Cloud ADC providers ("google-cloud-gemini-tts" or "google-vertex-gemini-tts") are permitted; run "gcloud auth application-default login".`,
        'ai_studio_forbidden',
        400,
      );
    }
  }

  if (typeof providerName === 'string' && /^(?:ai-studio|gemini-api-key|generativelanguage)$/i.test(providerName.trim())) {
    throw createNonRetryableError(
      `TTS provider "${providerName}" is forbidden. Use Google Cloud ADC ("google-cloud-gemini-tts" or "google-vertex-gemini-tts") instead of AI Studio API keys.`,
      'ai_studio_forbidden',
      400,
    );
  }

  const forbiddenKeyProps = ['apiKey', 'googleApiKey', 'geminiApiKey', 'GOOGLE_API_KEY', 'GEMINI_API_KEY'];
  for (const prop of forbiddenKeyProps) {
    if (typeof cfg[prop] === 'string' && cfg[prop].trim()) {
      throw createNonRetryableError(
        `API key authentication ("${prop}") is forbidden. Only Google Cloud ADC ("google-cloud-gemini-tts" or "google-vertex-gemini-tts") is permitted; remove the API key and authenticate with "gcloud auth application-default login".`,
        'ai_studio_forbidden',
        400,
      );
    }
  }

  if (cfg.useAiStudio === true || (typeof cfg.authMode === 'string' && /api[-_]?key|ai[-_]?studio/i.test(cfg.authMode))) {
    throw createNonRetryableError(
      'AI Studio / API-key auth mode is forbidden. Only Google Cloud ADC ("google-cloud-gemini-tts" or "google-vertex-gemini-tts") is permitted.',
      'ai_studio_forbidden',
      400,
    );
  }

  if (cfg.headers && typeof cfg.headers === 'object') {
    for (const [k, v] of Object.entries(cfg.headers)) {
      if (k.toLowerCase() === 'x-goog-api-key' && String(v ?? '').trim()) {
        throw createNonRetryableError(
          'Header "x-goog-api-key" is forbidden. Only Google Cloud ADC OAuth2 Bearer tokens ("google-cloud-gemini-tts" or "google-vertex-gemini-tts") are permitted.',
          'ai_studio_forbidden',
          400,
        );
      }
    }
  }
}

/**
 * Wraps raw signed 16-bit little-endian PCM samples into a valid RIFF/WAVE buffer.
 * If the input is already a valid RIFF/WAVE buffer, returns it unchanged.
 */
export function pcm16ToWav(pcmInput, sampleRate = DEFAULT_SAMPLE_RATE_HZ, channels = 1) {
  const pcm = Buffer.isBuffer(pcmInput)
    ? pcmInput
    : pcmInput instanceof Uint8Array
      ? Buffer.from(pcmInput.buffer, pcmInput.byteOffset, pcmInput.byteLength)
      : Buffer.from(pcmInput);

  if (
    pcm.length >= 44 &&
    pcm.subarray(0, 4).toString('ascii') === 'RIFF' &&
    pcm.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return pcm;
  }

  const sr = Math.max(8000, Math.round(Number(sampleRate) || DEFAULT_SAMPLE_RATE_HZ));
  const ch = Math.max(1, Math.min(2, Math.round(Number(channels) || 1)));
  const bitsPerSample = 16;
  const blockAlign = ch * (bitsPerSample / 8);
  const byteRate = sr * blockAlign;
  // Ensure even PCM payload length for 16-bit alignment
  const dataLen = pcm.length - (pcm.length % blockAlign);

  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataLen, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  header.writeUInt16LE(ch, 22);
  header.writeUInt32LE(sr, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataLen, 40);

  return Buffer.concat([header, dataLen === pcm.length ? pcm : pcm.subarray(0, dataLen)]);
}

export function inferLanguageCode(text, fallback = 'en-US') {
  const s = String(text ?? '');
  if (JP_KANA_RE.test(s)) return 'ja-JP';
  if (KR_HANGUL_RE.test(s)) return 'ko-KR';
  if (CJK_CHAR_RE.test(s)) return 'cmn-CN';
  return fallback;
}

export function resetAdcCache() {
  tokenCache.clear();
  projectCache.clear();
}

/**
 * Obtains a short-lived Google Cloud OAuth2 access token from local ADC (`gcloud auth application-default print-access-token`),
 * cached in memory for 45 minutes by default. Supports injectable `getAccessToken` / `execFile` for deterministic testing.
 */
export async function getAdcAccessToken({
  config = {},
  env = process.env,
  gcloudBin = 'gcloud',
  ttlMs = DEFAULT_TOKEN_TTL_MS,
  now = Date.now,
  execFileFn = execFileAsync,
  forceRefresh = false,
} = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  assertGoogleCloudAdcOnly(cfg);

  if (typeof cfg.getAccessToken === 'function') {
    const custom = await cfg.getAccessToken();
    const token = typeof custom === 'string' ? custom.trim() : '';
    if (!token) {
      throw createNonRetryableError('Custom getAccessToken returned an empty token', 'adc_auth_failed', 401);
    }
    return token;
  }

  const cacheKey = `${gcloudBin}|${cfg.adcCacheKey ?? 'default'}`;
  const currentMs = now();
  if (!forceRefresh) {
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAt > currentMs && cached.token) {
      return cached.token;
    }
  }

  try {
    const { stdout } = await execFileFn(
      cfg.gcloudBin ?? gcloudBin,
      ['auth', 'application-default', 'print-access-token'],
      { env, timeout: 15_000, maxBuffer: 1024 * 1024 },
    );
    const token = String(stdout ?? '').trim().split(/\r?\n/)[0]?.trim() ?? '';
    if (!token) {
      throw new Error('gcloud returned an empty access token');
    }
    tokenCache.set(cacheKey, { token, expiresAt: currentMs + Math.max(1000, Number(ttlMs) || DEFAULT_TOKEN_TTL_MS) });
    return token;
  } catch (error) {
    const hasAiStudioEnv = Boolean(env?.GOOGLE_API_KEY || env?.GEMINI_API_KEY);
    const extraNote = hasAiStudioEnv
      ? ' Note: GOOGLE_API_KEY / GEMINI_API_KEY environment variables are ignored because AI Studio API-key fallback is strictly forbidden.'
      : '';
    const detail = typeof error?.stderr === 'string' && error.stderr.trim()
      ? error.stderr.trim().slice(0, 240)
      : String(error?.message ?? error);
    throw createNonRetryableError(
      `Failed to obtain Google Cloud ADC access token via "gcloud auth application-default print-access-token" (${detail}). Run "gcloud auth application-default login" to authenticate.${extraNote}`,
      'adc_auth_failed',
      401,
    );
  }
}

/**
 * Resolves the GCP quota/billing project dynamically without any hardcoded project IDs:
 * providerConfig.projectId -> GOOGLE_CLOUD_PROJECT -> GCLOUD_PROJECT -> `gcloud config get-value project`.
 */
export async function resolveGcpProjectId({
  config = {},
  env = process.env,
  gcloudBin = 'gcloud',
  execFileFn = execFileAsync,
  required = false,
} = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const explicit = [cfg.projectId, env?.GOOGLE_CLOUD_PROJECT, env?.GCLOUD_PROJECT]
    .find((v) => typeof v === 'string' && v.trim() && v.trim() !== '(unset)');
  if (explicit) return explicit.trim();

  if (typeof cfg.getProjectId === 'function') {
    const dynamic = await cfg.getProjectId();
    if (typeof dynamic === 'string' && dynamic.trim() && dynamic.trim() !== '(unset)') {
      return dynamic.trim();
    }
  }

  const bin = cfg.gcloudBin ?? gcloudBin;
  if (projectCache.has(bin)) {
    const cached = projectCache.get(bin);
    if (cached) return cached;
  } else {
    try {
      const { stdout } = await execFileFn(
        bin,
        ['config', 'get-value', 'project'],
        { env, timeout: 10_000, maxBuffer: 256 * 1024 },
      );
      const val = String(stdout ?? '').trim().split(/\r?\n/)[0]?.trim() ?? '';
      const resolved = val && val !== '(unset)' ? val : null;
      projectCache.set(bin, resolved);
      if (resolved) return resolved;
    } catch {
      projectCache.set(bin, null);
    }
  }

  if (required) {
    throw createNonRetryableError(
      'Google Cloud project ID is required. Set providerConfig.projectId, GOOGLE_CLOUD_PROJECT, or run "gcloud config set project <PROJECT_ID>".',
      'missing_gcp_project',
      400,
    );
  }
  return null;
}

function normalizeLanguageCodeForCloudTts(rawLang, spokenText) {
  const lang = typeof rawLang === 'string' && rawLang.trim() ? rawLang.trim() : '';
  if (!lang) return inferLanguageCode(spokenText, 'en-US');
  // Google Cloud TTS accepts cmn-CN / zh-CN; preserve user's explicit code
  return lang;
}

export function buildCloudTtsRequestPayload(req = {}) {
  const cfg = req.config && typeof req.config === 'object' ? req.config : {};
  const spokenText = String(req.spokenText ?? req.text ?? '');
  const stylePrompt = String(req.stylePrompt ?? cfg.stylePrompt ?? '').trim();
  const modelName = String(req.model || cfg.modelName || cfg.model || DEFAULT_CLOUD_TTS_MODEL).trim();
  const rawVoice = String(req.voiceName ?? req.voiceId ?? cfg.voiceName ?? cfg.voiceId ?? '').trim();
  const voiceName = rawVoice && rawVoice !== 'default' ? rawVoice : 'Aoede';
  const languageCode = normalizeLanguageCodeForCloudTts(req.languageCode ?? cfg.languageCode, spokenText);
  const sampleRateHertz = Math.max(8000, Math.round(Number(cfg.sampleRateHertz ?? req.sampleRateHertz ?? DEFAULT_SAMPLE_RATE_HZ)));
  const speakingRate = Number(req.rate ?? cfg.speakingRate ?? 1.0);

  const input = { text: spokenText };
  if (stylePrompt) input.prompt = stylePrompt;

  const audioConfig = {
    audioEncoding: 'LINEAR16',
    sampleRateHertz,
  };
  if (Number.isFinite(speakingRate) && speakingRate > 0) {
    audioConfig.speakingRate = Math.max(0.25, Math.min(2.0, speakingRate));
  }

  return {
    input,
    voice: {
      languageCode,
      name: voiceName,
      modelName,
    },
    audioConfig,
  };
}

export function buildVertexTtsRequestPayload(req = {}) {
  const cfg = req.config && typeof req.config === 'object' ? req.config : {};
  const spokenText = String(req.spokenText ?? req.text ?? '');
  const stylePrompt = String(req.stylePrompt ?? cfg.stylePrompt ?? '').trim();
  const rawVoice = String(req.voiceName ?? req.voiceId ?? cfg.voiceName ?? cfg.voiceId ?? '').trim();
  const voiceName = rawVoice && rawVoice !== 'default' ? rawVoice : 'Kore';

  const combinedText = stylePrompt ? `${stylePrompt}\n\n${spokenText}` : spokenText;

  return {
    contents: [
      {
        role: 'user',
        parts: [{ text: combinedText }],
      },
    ],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName,
          },
        },
      },
    },
  };
}

function parseSampleRateFromMime(mimeType, fallback = DEFAULT_SAMPLE_RATE_HZ) {
  const m = String(mimeType ?? '').match(/rate=(\d+)/i);
  if (m) {
    const parsed = Number(m[1]);
    if (Number.isFinite(parsed) && parsed >= 8000) return parsed;
  }
  return fallback;
}

async function fetchWithTimeout(fetchFn, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(Object.assign(new Error(`Google Cloud TTS request timed out after ${timeoutMs}ms`), { name: 'TimeoutError', code: 'ETIMEDOUT' })),
    timeoutMs,
  );
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Google Cloud Text-to-Speech Gemini-TTS provider (ADC-only).
 * POST https://texttospeech.googleapis.com/v1/text:synthesize
 */
export async function googleCloudGeminiTtsProvider(req) {
  const cfg = req?.config && typeof req.config === 'object' ? req.config : {};
  const endpoint = typeof cfg.endpoint === 'string' && cfg.endpoint.trim() ? cfg.endpoint.trim() : GOOGLE_CLOUD_TTS_ENDPOINT;
  assertGoogleCloudAdcOnly(cfg, { endpoint, providerName: req?.provider });

  const env = cfg.env ?? process.env;
  const fetchFn = typeof cfg.fetch === 'function' ? cfg.fetch : globalThis.fetch;
  const timeoutMs = Number.isFinite(Number(cfg.timeoutMs)) ? Math.max(1000, Number(cfg.timeoutMs)) : 45_000;

  const accessToken = await getAdcAccessToken({
    config: cfg,
    env,
    execFileFn: cfg.execFile ?? execFileAsync,
  });
  const projectId = await resolveGcpProjectId({
    config: cfg,
    env,
    execFileFn: cfg.execFile ?? execFileAsync,
    required: false,
  });

  const payload = buildCloudTtsRequestPayload(req);
  const headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${accessToken}`,
    ...(projectId ? { 'x-goog-user-project': projectId } : {}),
    ...(cfg.headers && typeof cfg.headers === 'object' ? cfg.headers : {}),
  };

  const res = await fetchWithTimeout(fetchFn, endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  }, timeoutMs);

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw Object.assign(
      new Error(`Google Cloud Gemini-TTS HTTP ${res.status}: ${body.slice(0, 300)}`),
      { statusCode: res.status, code: 'google_cloud_tts_http_error' },
    );
  }

  const data = await res.json();
  if (!data || typeof data.audioContent !== 'string' || !data.audioContent.trim()) {
    throw createNonRetryableError('Google Cloud Gemini-TTS response missing base64 audioContent', 'invalid_tts_response', 502);
  }

  const rawBytes = Buffer.from(data.audioContent, 'base64');
  return pcm16ToWav(rawBytes, payload.audioConfig.sampleRateHertz, 1);
}

/**
 * Google Vertex AI Gemini-TTS provider (ADC-only).
 * POST https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}/publishers/google/models/{model}:generateContent
 */
export async function googleVertexGeminiTtsProvider(req) {
  const cfg = req?.config && typeof req.config === 'object' ? req.config : {};
  const env = cfg.env ?? process.env;
  const location = String(cfg.location ?? env?.GOOGLE_CLOUD_LOCATION ?? DEFAULT_VERTEX_LOCATION).trim() || DEFAULT_VERTEX_LOCATION;
  const model = String(req?.model || cfg.vertexModel || cfg.model || DEFAULT_VERTEX_TTS_MODEL).trim();

  assertGoogleCloudAdcOnly(cfg, { endpoint: cfg.endpoint, providerName: req?.provider });

  const projectId = await resolveGcpProjectId({
    config: cfg,
    env,
    execFileFn: cfg.execFile ?? execFileAsync,
    required: true,
  });

  const endpoint = typeof cfg.endpoint === 'string' && cfg.endpoint.trim()
    ? cfg.endpoint.trim()
    : `https://${encodeURIComponent(location)}-aiplatform.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;

  assertGoogleCloudAdcOnly(cfg, { endpoint, providerName: req?.provider });

  const fetchFn = typeof cfg.fetch === 'function' ? cfg.fetch : globalThis.fetch;
  const timeoutMs = Number.isFinite(Number(cfg.timeoutMs)) ? Math.max(1000, Number(cfg.timeoutMs)) : 45_000;
  const accessToken = await getAdcAccessToken({
    config: cfg,
    env,
    execFileFn: cfg.execFile ?? execFileAsync,
  });

  const payload = buildVertexTtsRequestPayload(req);
  const headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${accessToken}`,
    'x-goog-user-project': projectId,
    ...(cfg.headers && typeof cfg.headers === 'object' ? cfg.headers : {}),
  };

  const res = await fetchWithTimeout(fetchFn, endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  }, timeoutMs);

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw Object.assign(
      new Error(`Google Vertex Gemini-TTS HTTP ${res.status}: ${body.slice(0, 300)}`),
      { statusCode: res.status, code: 'google_vertex_tts_http_error' },
    );
  }

  const data = await res.json();
  const parts = data?.candidates?.[0]?.content?.parts;
  const audioPart = Array.isArray(parts)
    ? parts.find((p) => p?.inlineData?.data && (!p.inlineData.mimeType || /^audio\//i.test(p.inlineData.mimeType)))
    : null;

  if (!audioPart?.inlineData?.data) {
    throw createNonRetryableError('Google Vertex Gemini-TTS response missing inlineData audio payload', 'invalid_tts_response', 502);
  }

  const rawBytes = Buffer.from(audioPart.inlineData.data, 'base64');
  const sampleRate = parseSampleRateFromMime(audioPart.inlineData.mimeType, Number(cfg.sampleRateHertz ?? DEFAULT_SAMPLE_RATE_HZ));
  return pcm16ToWav(rawBytes, sampleRate, 1);
}

export function createGoogleCloudGeminiTtsProvider(defaults = {}) {
  return (req) => googleCloudGeminiTtsProvider({
    ...req,
    config: { ...defaults, ...(req?.config ?? {}) },
  });
}

export function createGoogleVertexGeminiTtsProvider(defaults = {}) {
  return (req) => googleVertexGeminiTtsProvider({
    ...req,
    config: { ...defaults, ...(req?.config ?? {}) },
  });
}
