// Unit & mocked-HTTP integration tests for native Google Cloud Gemini-TTS & Vertex Gemini-TTS (ADC-only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GOOGLE_CLOUD_TTS_ENDPOINT,
  assertGoogleCloudAdcOnly,
  buildCloudTtsRequestPayload,
  buildVertexTtsRequestPayload,
  getAdcAccessToken,
  googleCloudGeminiTtsProvider,
  googleVertexGeminiTtsProvider,
  pcm16ToWav,
  resetAdcCache,
  resolveGcpProjectId,
} from '../src/server/google-cloud-tts.js';
import {
  createTtsProviderRegistry,
  synthesizeLinesParallel,
  validateWavBuffer,
} from '../src/server/tts-parallel.js';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));

function makeSinePcm16(durationSec = 0.2, sampleRate = 24000, freq = 440, amp = 0.35) {
  const numSamples = Math.round(durationSec * sampleRate);
  const buf = Buffer.alloc(numSamples * 2);
  for (let i = 0; i < numSamples; i++) {
    const s = Math.sin((2 * Math.PI * freq * i) / sampleRate) * amp;
    buf.writeInt16LE(Math.round(s * 32767), i * 2);
  }
  return buf;
}

test('STRICT GUARD: rejects AI Studio URLs, API keys, x-goog-api-key, and never falls back to env API keys', async () => {
  assert.throws(
    () => assertGoogleCloudAdcOnly({ endpoint: 'https://generativelanguage.googleapis.com/v1beta/models/gemini:generateContent' }),
    (e) => e.code === 'ai_studio_forbidden' && e.retryable === false,
  );
  assert.throws(
    () => assertGoogleCloudAdcOnly({ apiKey: 'AIzaSyFakeKey' }),
    (e) => e.code === 'ai_studio_forbidden' && e.retryable === false,
  );
  assert.throws(
    () => assertGoogleCloudAdcOnly({ GEMINI_API_KEY: 'AIzaSyFakeKey' }),
    (e) => e.code === 'ai_studio_forbidden',
  );
  assert.throws(
    () => assertGoogleCloudAdcOnly({ headers: { 'X-Goog-Api-Key': 'secret' } }),
    (e) => e.code === 'ai_studio_forbidden',
  );
  assert.throws(
    () => assertGoogleCloudAdcOnly({}, { providerName: 'ai-studio' }),
    (e) => e.code === 'ai_studio_forbidden',
  );

  // Even when GOOGLE_API_KEY / GEMINI_API_KEY exist in env, failed ADC MUST NOT fall back to them
  resetAdcCache();
  await assert.rejects(
    getAdcAccessToken({
      env: { GOOGLE_API_KEY: 'AIzaShouldBeIgnored', GEMINI_API_KEY: 'AIzaAlsoIgnored' },
      execFileFn: async () => { throw Object.assign(new Error('not logged in'), { stderr: 'ERROR: Reauth required' }); },
    }),
    (e) => e.code === 'adc_auth_failed' && /gcloud auth application-default login/.test(e.message) && /strictly forbidden/i.test(e.message),
  );
});

test('ADC token caching (45 min TTL) and dynamic GCP project resolution without hardcoded values', async () => {
  resetAdcCache();
  let tokenCalls = 0;
  let fakeNow = 1_000_000;
  const execFileFn = async (_bin, args) => {
    if (args[0] === 'auth') {
      tokenCalls++;
      return { stdout: `ya29.mock-token-${tokenCalls}\n` };
    }
    if (args[0] === 'config') {
      return { stdout: 'dynamic-gcloud-proj\n' };
    }
    throw new Error(`unexpected args: ${args.join(' ')}`);
  };

  const t1 = await getAdcAccessToken({ execFileFn, now: () => fakeNow, ttlMs: 45 * 60 * 1000 });
  const t2 = await getAdcAccessToken({ execFileFn, now: () => fakeNow + 10 * 60 * 1000, ttlMs: 45 * 60 * 1000 });
  assert.equal(t1, 'ya29.mock-token-1');
  assert.equal(t2, 'ya29.mock-token-1');
  assert.equal(tokenCalls, 1, 'cached token must be reused within 45 min TTL');

  // After TTL expires, refreshes automatically
  const t3 = await getAdcAccessToken({ execFileFn, now: () => fakeNow + 46 * 60 * 1000, ttlMs: 45 * 60 * 1000 });
  assert.equal(t3, 'ya29.mock-token-2');
  assert.equal(tokenCalls, 2);

  // Project resolution precedence: config.projectId -> GOOGLE_CLOUD_PROJECT -> GCLOUD_PROJECT -> gcloud config
  assert.equal(await resolveGcpProjectId({ config: { projectId: 'cfg-proj' }, env: { GOOGLE_CLOUD_PROJECT: 'env-proj' }, execFileFn }), 'cfg-proj');
  assert.equal(await resolveGcpProjectId({ config: {}, env: { GOOGLE_CLOUD_PROJECT: 'env-proj' }, execFileFn }), 'env-proj');
  assert.equal(await resolveGcpProjectId({ config: {}, env: { GCLOUD_PROJECT: 'gcloud-env-proj' }, execFileFn }), 'gcloud-env-proj');
  assert.equal(await resolveGcpProjectId({ config: {}, env: {}, execFileFn }), 'dynamic-gcloud-proj');
});

test('google-cloud-gemini-tts sends exact Cloud TTS v1 payload with ADC Bearer + x-goog-user-project and decodes WAV', async () => {
  const pcm = makeSinePcm16(0.15, 24000);
  const wav = pcm16ToWav(pcm, 24000, 1);
  let capturedUrl = null;
  let capturedInit = null;

  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedInit = init;
    return {
      ok: true,
      status: 200,
      json: async () => ({ audioContent: wav.toString('base64') }),
    };
  };

  const out = await googleCloudGeminiTtsProvider({
    provider: 'google-cloud-gemini-tts',
    spokenText: '欢迎来到零胶水视频管线',
    stylePrompt: 'Warm, grounded documentary tone',
    voiceId: 'Aoede',
    model: 'gemini-2.5-flash-tts',
    rate: 1.05,
    config: {
      projectId: 'my-test-project',
      getAccessToken: async () => 'ya29.test-adc-token',
      fetch: mockFetch,
    },
  });

  assert.equal(capturedUrl, GOOGLE_CLOUD_TTS_ENDPOINT);
  assert.equal(capturedInit.method, 'POST');
  assert.equal(capturedInit.headers.authorization, 'Bearer ya29.test-adc-token');
  assert.equal(capturedInit.headers['x-goog-user-project'], 'my-test-project');

  const body = JSON.parse(capturedInit.body);
  assert.equal(body.input.text, '欢迎来到零胶水视频管线');
  assert.equal(body.input.prompt, 'Warm, grounded documentary tone');
  assert.equal(body.voice.languageCode, 'cmn-CN');
  assert.equal(body.voice.name, 'Aoede');
  assert.equal(body.voice.modelName, 'gemini-2.5-flash-tts');
  assert.equal(body.audioConfig.audioEncoding, 'LINEAR16');
  assert.equal(body.audioConfig.sampleRateHertz, 24000);
  assert.equal(body.audioConfig.speakingRate, 1.05);

  const check = validateWavBuffer(out);
  assert.equal(check.valid, true);
  assert.equal(out.length, wav.length);
});

test('google-vertex-gemini-tts targets Vertex AI endpoint with ADC and wraps PCM16 inlineData into RIFF/WAV', async () => {
  const rawPcm = makeSinePcm16(0.12, 24000);
  let capturedUrl = null;
  let capturedInit = null;

  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedInit = init;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  inlineData: {
                    mimeType: 'audio/L16;codec=pcm;rate=24000',
                    data: rawPcm.toString('base64'),
                  },
                },
              ],
            },
          },
        ],
      }),
    };
  };

  const out = await googleVertexGeminiTtsProvider({
    provider: 'google-vertex-gemini-tts',
    spokenText: 'Vertex AI native audio test',
    stylePrompt: 'Crisp studio narration',
    voiceId: 'Kore',
    config: {
      projectId: 'vertex-test-proj',
      location: 'us-central1',
      getAccessToken: async () => 'ya29.vertex-adc',
      fetch: mockFetch,
    },
  });

  assert.equal(
    capturedUrl,
    'https://us-central1-aiplatform.googleapis.com/v1/projects/vertex-test-proj/locations/us-central1/publishers/google/models/gemini-2.5-flash-preview-tts:generateContent',
  );
  assert.equal(capturedInit.headers.authorization, 'Bearer ya29.vertex-adc');
  const body = JSON.parse(capturedInit.body);
  assert.deepEqual(body.generationConfig.responseModalities, ['AUDIO']);
  assert.equal(body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore');

  const check = validateWavBuffer(out);
  assert.equal(check.valid, true);
  assert.equal(out.length, 44 + rawPcm.length);
  assert.equal(out.readUInt32LE(24), 24000);
});

test('createTtsProviderRegistry registers both Google Cloud providers and synthesizeLinesParallel selects them cleanly', async (t) => {
  const cacheDir = join(pkgRoot, `.tmp-test-gcp-tts-${process.pid}-${randomBytes(4).toString('hex')}`);
  await mkdir(cacheDir, { recursive: true });
  t.after(async () => {
    await rm(cacheDir, { recursive: true, force: true });
  });

  const reg = createTtsProviderRegistry();
  assert(reg.has('google-cloud-gemini-tts'));
  assert(reg.has('google-vertex-gemini-tts'));
  assert(reg.has('http-json'));

  const wav = pcm16ToWav(makeSinePcm16(0.1, 24000), 24000, 1);
  const res = await synthesizeLinesParallel({
    lines: [{ id: 'g1', text: 'Cloud TTS works via registry' }],
    projectAudio: { tts: { provider: 'google-cloud-gemini-tts', voiceId: 'Charon', languageCode: 'en-US' } },
    cacheDir,
    providerConfig: {
      projectId: 'reg-proj',
      getAccessToken: async () => 'ya29.reg',
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ audioContent: wav.toString('base64') }) }),
    },
  });
  assert.equal(res.cacheMisses, 1);
  assert.equal(res.lines[0].bytes, wav.length);

  // Clean hint when provider is 'default' with no configured provider
  await assert.rejects(
    synthesizeLinesParallel({
      lines: [{ id: 'g2', text: 'Missing provider hint' }],
      cacheDir,
    }),
    (e) => e.code === 'unknown_tts_provider' && /google-cloud-gemini-tts/.test(e.message),
  );

  // Payload builders sanity check
  const p1 = buildCloudTtsRequestPayload({ spokenText: 'Hello world', voiceId: 'Puck' });
  assert.equal(p1.voice.languageCode, 'en-US');
  assert.equal(p1.voice.modelName, 'gemini-2.5-flash-tts');
  const p2 = buildVertexTtsRequestPayload({ spokenText: 'Hello', stylePrompt: 'Calm', voiceName: 'Fenrir' });
  assert.match(p2.contents[0].parts[0].text, /Calm/);
  assert.equal(p2.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Fenrir');
});
