// Tests for concurrent SHA-256 hash-cached TTS orchestrator.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildTtsCacheFilename,
  computeTtsCacheKey,
  createTtsProviderRegistry,
  isTransientTtsError,
  synthesizeLinesParallel,
  validateWavBuffer,
} from '../src/server/tts-parallel.js';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));

/** Builds a valid minimal 16-bit PCM mono RIFF/WAV buffer (>= 44 bytes). */
function makeValidWav(payloadBytes = 160, tagByte = 0x11) {
  const buf = Buffer.alloc(44 + payloadBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + payloadBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(24000, 24); // sample rate
  buf.writeUInt32LE(48000, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(payloadBytes, 40);
  buf.fill(tagByte, 44);
  return buf;
}

async function makeWorktreeTmpDir(t, prefix) {
  const dir = join(pkgRoot, `.tmp-test-${prefix}-${process.pid}-${randomBytes(4).toString('hex')}`);
  await mkdir(dir, { recursive: true });
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('bounded concurrency (workers <= N) and exact input order preservation', async (t) => {
  const cacheDir = await makeWorktreeTmpDir(t, 'tts-order');
  const lines = Array.from({ length: 12 }, (_, i) => ({
    id: `line-${String(i).padStart(2, '0')}`,
    voiceKey: i % 2 === 0 ? 'host' : 'guest',
    text: `Sentence number ${i}`,
  }));

  let active = 0;
  let peakConcurrency = 0;
  const completedOrder = [];

  const res = await synthesizeLinesParallel({
    lines,
    cacheDir,
    workers: 3,
    synthesizeLine: async (req) => {
      active++;
      peakConcurrency = Math.max(peakConcurrency, active);
      // Reverse completion timing so later indices finish faster
      const idx = Number(req.lineId.split('-')[1]);
      await new Promise((r) => setTimeout(r, (12 - idx) * 4));
      completedOrder.push(req.lineId);
      active--;
      return makeValidWav(64 + idx * 2, idx + 1);
    },
  });

  assert.equal(peakConcurrency, 3, 'concurrency must stay bounded by workers=3');
  assert.equal(res.cacheHits, 0);
  assert.equal(res.cacheMisses, 12);
  assert.equal(res.skipped, 0);
  // Output order strictly matches input order despite out-of-order completion
  assert.deepEqual(res.lines.map((l) => l.id), lines.map((l) => l.id));
  assert.notDeepEqual(completedOrder, lines.map((l) => l.id), 'tasks should have completed out of order');

  // Verify cache filenames follow {lineId}_{voiceKey}_{hash16}.wav and no leftover .tmp files
  const files = await readdir(cacheDir);
  assert.equal(files.length, 12);
  assert.equal(files.some((f) => f.endsWith('.tmp')), false);
  for (const item of res.lines) {
    const expectedName = buildTtsCacheFilename({ lineId: item.id, voiceKey: item.voiceKey, hash: item.hash });
    assert(files.includes(expectedName), `expected ${expectedName} in cacheDir`);
  }
});

test('28/30 cache hits when only 2 of 30 lines change; pronunciation map never mutates input text', async (t) => {
  const cacheDir = await makeWorktreeTmpDir(t, 'tts-cache');
  const lines = Array.from({ length: 30 }, (_, i) => ({
    id: `seg-${String(i + 1).padStart(2, '0')}`,
    voiceKey: 'narrator',
    text: `Line ${i + 1} uses pi-webapp`,
  }));

  let calls = 0;
  const synthesizeLine = async (req) => {
    calls++;
    assert.match(req.spokenText, /pie web app/);
    return makeValidWav(120);
  };

  const first = await synthesizeLinesParallel({
    lines,
    cacheDir,
    workers: 5,
    pronunciationMap: { 'pi-webapp': 'pie web app' },
    synthesizeLine,
  });
  assert.equal(first.cacheHits, 0);
  assert.equal(first.cacheMisses, 30);
  assert.equal(calls, 30);
  // Input display text was never mutated
  assert.equal(lines[0].text, 'Line 1 uses pi-webapp');
  assert.equal(first.lines[0].text, 'Line 1 uses pi-webapp');
  assert.equal(first.lines[0].spokenText, 'Line 1 uses pie web app');

  // Modify 2 out of 30 lines (one text edit, one rate override)
  const updated = lines.map((l, idx) => {
    if (idx === 4) return { ...l, text: 'Line 5 updated for pi-webapp' };
    if (idx === 19) return { ...l, rate: 1.15 };
    return { ...l };
  });

  calls = 0;
  const second = await synthesizeLinesParallel({
    lines: updated,
    cacheDir,
    workers: 5,
    pronunciationMap: { 'pi-webapp': 'pie web app' },
    synthesizeLine,
  });

  assert.equal(second.cacheHits, 28);
  assert.equal(second.cacheMisses, 2);
  assert.equal(calls, 2);
  assert.equal(second.lines[4].cached, false);
  assert.equal(second.lines[19].cached, false);
  assert.equal(second.lines[0].cached, true);
  assert.equal(second.lines[29].cached, true);
});

test('atomic write rejects < 44 B / invalid WAV corruption and leaves no corrupt file or .tmp artifact', async (t) => {
  const cacheDir = await makeWorktreeTmpDir(t, 'tts-corrupt');
  assert.equal(validateWavBuffer(Buffer.alloc(43)).valid, false);
  assert.equal(validateWavBuffer(Buffer.from('{"error":"bad"}'.padEnd(64, ' '))).valid, false);
  assert.equal(validateWavBuffer(makeValidWav(0)).valid, true);

  // Reject < 44 byte output from provider
  await assert.rejects(
    synthesizeLinesParallel({
      lines: [{ id: 'bad1', text: 'Too small' }],
      cacheDir,
      baseDelayMs: 1,
      synthesizeLine: async () => Buffer.from('RIFF1234WAVE'),
    }),
    (err) => err.code === 'invalid_wav' && /< 44 bytes/.test(err.message),
  );
  assert.deepEqual(await readdir(cacheDir), [], 'no corrupt wav or .tmp file left behind');

  // Corrupted pre-existing cache file (< 44 B) is detected and replaced cleanly on next run
  const hash = computeTtsCacheKey({
    provider: 'default',
    model: '',
    voiceId: 'default',
    rate: 1.0,
    pitch: 0,
    stylePrompt: '',
    spokenText: 'Recover me',
  });
  const badCachePath = join(cacheDir, buildTtsCacheFilename({ lineId: 'rec1', voiceKey: 'default', hash }));
  await writeFile(badCachePath, Buffer.from('corrupt'));

  const recovered = await synthesizeLinesParallel({
    lines: [{ id: 'rec1', text: 'Recover me' }],
    cacheDir,
    synthesizeLine: async () => makeValidWav(80),
  });
  assert.equal(recovered.cacheHits, 0);
  assert.equal(recovered.cacheMisses, 1);
  assert.equal(recovered.lines[0].bytes, 124);
});

test('jittered exponential backoff retries ONLY transient errors (429/503/timeout) and never retries 400', async (t) => {
  const cacheDir = await makeWorktreeTmpDir(t, 'tts-retry');
  assert.equal(isTransientTtsError({ statusCode: 429 }), true);
  assert.equal(isTransientTtsError({ statusCode: 503 }), true);
  assert.equal(isTransientTtsError({ statusCode: 408 }), true);
  assert.equal(isTransientTtsError({ code: 'ETIMEDOUT' }), true);
  assert.equal(isTransientTtsError({ statusCode: 400 }), false);
  assert.equal(isTransientTtsError({ statusCode: 401 }), false);
  assert.equal(isTransientTtsError({ statusCode: 404 }), false);

  const delays = [];
  let attemptCount = 0;
  const okAfterRetries = await synthesizeLinesParallel({
    lines: [{ id: 'r1', text: 'Retry transient' }],
    cacheDir,
    maxRetries: 3,
    baseDelayMs: 10,
    random: () => 0.5,
    sleep: async (ms) => { delays.push(ms); },
    synthesizeLine: async () => {
      attemptCount++;
      if (attemptCount === 1) throw Object.assign(new Error('rate limited'), { statusCode: 429 });
      if (attemptCount === 2) throw Object.assign(new Error('unavailable'), { statusCode: 503 });
      return makeValidWav(64);
    },
  });
  assert.equal(attemptCount, 3);
  assert.equal(okAfterRetries.lines[0].attempts, 3);
  assert.equal(delays.length, 2);
  assert(delays[1] > delays[0], `expected exponential backoff delays, got ${JSON.stringify(delays)}`);

  // 400 must fail immediately on first attempt with zero retries
  let badReqAttempts = 0;
  await assert.rejects(
    synthesizeLinesParallel({
      lines: [{ id: 'r2', text: 'Bad request' }],
      cacheDir,
      maxRetries: 3,
      baseDelayMs: 1,
      synthesizeLine: async () => {
        badReqAttempts++;
        throw Object.assign(new Error('bad request'), { statusCode: 400 });
      },
    }),
    /bad request/,
  );
  assert.equal(badReqAttempts, 1, '400 must not be retried');
});

test('pluggable provider registry and tts.enabled: false skip cleanly', async (t) => {
  const cacheDir = await makeWorktreeTmpDir(t, 'tts-reg');
  const registry = createTtsProviderRegistry();
  let calledWith = null;
  registry.register('local-mock', async (req) => {
    calledWith = req;
    return { audio: makeValidWav(100), durationSec: 0.5 };
  });

  const synced = await synthesizeLinesParallel({
    lines: [{ id: 'p1', text: 'Hello provider' }],
    projectAudio: { tts: { provider: 'local-mock', model: 'v1', voiceId: 'warm-1' } },
    providers: registry,
    cacheDir,
  });
  assert.equal(calledWith.provider, 'local-mock');
  assert.equal(calledWith.model, 'v1');
  assert.equal(calledWith.voiceId, 'warm-1');
  assert.equal(synced.lines[0].durationSec, 0.5);

  const disabled = await synthesizeLinesParallel({
    lines: [{ id: 's1', text: 'Wordless film' }, { id: 's2', text: 'No voice' }],
    projectAudio: { tts: { enabled: false } },
    cacheDir,
    synthesizeLine: async () => { throw new Error('must not be called when tts.enabled is false'); },
  });
  assert.equal(disabled.skipped, 2);
  assert.equal(disabled.cacheHits, 0);
  assert.equal(disabled.cacheMisses, 0);
  assert.equal(disabled.lines[0].audioPath, null);
  assert.equal(disabled.lines[0].reason, 'tts_disabled');
});
