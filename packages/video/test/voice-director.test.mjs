// Tests for Voice Director workflow: multi-character casting, multi-take generation,
// raw take preservation, automated speech anomaly detection, SHA-256 locking, pickup regeneration,
// per-line trim/fade/gap + speech DSP assembly, timing.json, and synchronized .vtt/.srt/.ass captions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pcm16ToWav } from '../src/server/google-cloud-tts.js';
import {
  analyzeWavAudio,
  runVoiceDirector,
} from '../src/server/voice-director.js';
import { createRuntime } from '../src/server/runtime.js';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
const HAS_FFMPEG =
  spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;

function makeToneWav({ durationSec = 1.0, sampleRate = 24000, freq = 330, amp = 0.25, leadSilenceSec = 0, trailSilenceSec = 0 } = {}) {
  const leadN = Math.round(leadSilenceSec * sampleRate);
  const activeN = Math.round(durationSec * sampleRate);
  const trailN = Math.round(trailSilenceSec * sampleRate);
  const total = leadN + activeN + trailN;
  const pcm = Buffer.alloc(total * 2);
  for (let i = 0; i < activeN; i++) {
    const val = Math.max(-1, Math.min(1, Math.sin((2 * Math.PI * freq * i) / sampleRate) * amp));
    pcm.writeInt16LE(Math.round(val * 32767), (leadN + i) * 2);
  }
  return pcm16ToWav(pcm, sampleRate, 1);
}

async function makeTmpWs(t, prefix) {
  const dir = join(pkgRoot, `.tmp-test-${prefix}-${process.pid}-${randomBytes(4).toString('hex')}`);
  await mkdir(dir, { recursive: true });
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('analyzeWavAudio detects clipping, low RMS, excessive silence, truncation, and rambling', () => {
  const clean = analyzeWavAudio(makeToneWav({ durationSec: 2.0, amp: 0.2 }), '这是一段测试旁白用来检测语速是否正常');
  assert.equal(clean.anomalies.length, 0, `unexpected anomalies: ${JSON.stringify(clean.anomalies)}`);
  assert(clean.qualityScore >= 85);

  const clipped = analyzeWavAudio(makeToneWav({ durationSec: 1.5, amp: 1.0 }), 'Hello world testing voice clipping detection');
  assert(clipped.anomalies.some((a) => a.code === 'clipping'), 'must flag peak clipping >= -0.3 dBFS');

  const quiet = analyzeWavAudio(makeToneWav({ durationSec: 1.5, amp: 0.02 }), 'Hello world testing low rms detection');
  assert(quiet.anomalies.some((a) => a.code === 'low_rms'), `must flag low RMS, got ${JSON.stringify(quiet.anomalies)}`);

  const silent = analyzeWavAudio(makeToneWav({ durationSec: 1.0, amp: 0.0005 }), 'Silent track');
  assert(silent.anomalies.some((a) => a.code === 'silent_audio'), 'must flag silent audio');

  const silentTail = analyzeWavAudio(makeToneWav({ durationSec: 0.5, amp: 0.2, trailSilenceSec: 2.0 }), 'Short line');
  assert(silentTail.anomalies.some((a) => a.code === 'excessive_silence'), 'must flag excessive silence');

  const truncated = analyzeWavAudio(
    makeToneWav({ durationSec: 0.25, amp: 0.2 }),
    '这是一段很长很长并且包含很多字数的旁白内容用来模拟漏字或者整句跳过的情况',
  );
  assert(truncated.anomalies.some((a) => a.code === 'likely_truncated'), 'must flag likely missing words');

  const rambling = analyzeWavAudio(makeToneWav({ durationSec: 8.5, amp: 0.2 }), '你好世界测试');
  assert(rambling.anomalies.some((a) => a.code === 'likely_rambling'), 'must flag likely repeated/prompt-leak rambling');
});

test('runVoiceDirector: multi-character multi-take casting, SHA-256 locking, pickup regeneration, and full assembly + captions', async (t) => {
  const ws = await makeTmpWs(t, 'vd');
  const synthLog = [];

  const synthesizeLine = async (req) => {
    synthLog.push({ lineId: req.lineId, character: req.character, voiceName: req.voiceName, takeIndex: req.takeIndex });
    // For l1: take 1 clips badly, take 2 is clean -> auto-selector must pick take 2!
    if (req.lineId === 'l1' && req.takeIndex === 1) {
      return makeToneWav({ durationSec: 1.2, amp: 1.0, freq: 300 });
    }
    if (req.lineId === 'l1') {
      return makeToneWav({ durationSec: 1.2, amp: 0.22, freq: 320 + req.takeIndex * 20 });
    }
    return makeToneWav({ durationSec: 0.9, amp: 0.2, freq: 440 + req.takeIndex * 15 });
  };

  const characters = {
    narrator: { voiceName: 'Aoede', languageCode: 'cmn-CN', personaPrompt: 'Warm narrator', speakingRate: 1.0 },
    guest: { voiceName: 'Kore', languageCode: 'en-US', personaPrompt: 'Crisp engineer', speakingRate: 1.05 },
  };
  const lines = [
    { id: 'l1', character: 'narrator', text: '欢迎来到三维视频工坊', gapAfterSec: 0.25 },
    { id: 'l2', character: 'guest', text: 'Zero glue pipeline works', gapAfterSec: 0.2 },
  ];

  // Pass 1: generate 2 takes per line, assemble narration + timing.json + captions
  const pass1 = await runVoiceDirector({
    cwd: ws,
    voiceDir: 'videos/ep1/.film/voice',
    characters,
    lines,
    takesPerLine: 2,
    workers: 2,
    fps: 30,
    assemble: HAS_FFMPEG,
    synthesizeLine,
  });

  assert.equal(pass1.generatedTakes, 4);
  assert.equal(pass1.lines.length, 2);
  // Raw takes preserved on disk (4 WAV files)
  const takeFiles = await readdir(join(ws, 'videos/ep1/.film/voice/takes'));
  assert.equal(takeFiles.filter((f) => f.endsWith('.wav')).length, 4);
  // l1 should auto-select take 2 (clean) over take 1 (clipped)
  assert.equal(pass1.lines[0].selectedTake, 2);
  assert.equal(pass1.lines[0].anomalies.length, 0);
  // Timing & captions generated
  const timingRaw = JSON.parse(await readFile(join(ws, pass1.timingPath), 'utf8'));
  assert.equal(timingRaw.lines.length, 2);
  assert.equal(timingRaw.lines[0].startSec, 0);
  assert(timingRaw.lines[1].startSec > timingRaw.lines[0].endSec);
  const vtt = await readFile(join(ws, pass1.captions.vtt), 'utf8');
  const srt = await readFile(join(ws, pass1.captions.srt), 'utf8');
  const ass = await readFile(join(ws, pass1.captions.ass), 'utf8');
  assert.match(vtt, /^WEBVTT/);
  assert.match(vtt, /欢迎来到三维视频工坊/);
  assert.match(srt, /00:00:00,000 -->/);
  assert.match(ass, /Dialogue: 0,0:00:00\.00,/);
  if (HAS_FFMPEG) {
    assert(pass1.narration && pass1.narration.bytes > 1000, 'assembled narration.wav must be non-empty');
  }

  // Pass 2: Lock l1 with SHA-256 + apply manual trim/fade/gap edits, then run pickup on l2 ONLY
  const l1ShaBefore = pass1.lines[0].sha256;
  const l2ShaBefore = pass1.lines[1].sha256;
  synthLog.length = 0;

  const pass2 = await runVoiceDirector({
    cwd: ws,
    voiceDir: 'videos/ep1/.film/voice',
    characters,
    lines,
    takesPerLine: 1,
    pickupLineIds: ['l2'],
    selections: {
      l1: { takeIndex: 2, lock: true, trimStartSec: 0.05, trimEndSec: 0.05, fadeInSec: 0.02, fadeOutSec: 0.03, gapAfterSec: 0.4 },
    },
    assemble: HAS_FFMPEG,
    synthesizeLine,
  });

  // Only l2 was regenerated; l1 stayed locked & untouched!
  assert.deepEqual(synthLog.map((x) => x.lineId), ['l2']);
  assert.equal(pass2.lines[0].locked, true);
  assert.equal(pass2.lines[0].sha256, l1ShaBefore);
  assert.equal(pass2.lines[0].edits.trimStartSec, 0.05);
  assert.equal(pass2.lines[0].edits.gapAfterSec, 0.4);
  assert.notEqual(pass2.lines[1].sha256, l2ShaBefore);
  assert.equal(pass2.lines[1].selectedTake, 3); // preserved take 1 & 2, generated take 3

  // Pass 3: Attempting to regenerate locked l1 WITHOUT forcePickup must NOT overwrite it
  synthLog.length = 0;
  const pass3 = await runVoiceDirector({
    cwd: ws,
    voiceDir: 'videos/ep1/.film/voice',
    characters,
    lines,
    pickupLineIds: ['l1'],
    forcePickup: false,
    assemble: false,
    synthesizeLine,
  });
  assert.equal(synthLog.length, 0, 'locked line must never be overwritten without forcePickup');
  assert.equal(pass3.lines[0].sha256, l1ShaBefore);
  assert.equal(pass3.lines[0].lockSkippedRegen, true);

  // Pass 4: forcePickup: true explicitly regenerates locked l1
  const pass4 = await runVoiceDirector({
    cwd: ws,
    voiceDir: 'videos/ep1/.film/voice',
    characters,
    lines,
    pickupLineIds: ['l1'],
    forcePickup: true,
    assemble: false,
    synthesizeLine,
  });
  assert.deepEqual(synthLog.map((x) => x.lineId), ['l1']);
  assert.notEqual(pass4.lines[0].sha256, l1ShaBefore);
});

test('video_voice_direct tool through runtime.invoke enforces workspace path guard', async (t) => {
  const ws = await makeTmpWs(t, 'vd-rt');
  const rt = createRuntime(
    { broker: { call: async () => ({}) } },
    { ttsSynthesizeLine: async () => makeToneWav({ durationSec: 0.6, amp: 0.2 }) },
  );
  const invoke = (input) => rt.invoke({
    requestId: 'r-vd',
    generation: 1,
    scope: { cwd: ws, sessionId: 's-vd', workspaceId: 'w' },
    kind: 'tool',
    action: 'voice_direct',
    input,
  });

  const res = await invoke({
    folder: 'videos/demo',
    characters: { host: { voiceName: 'Aoede', languageCode: 'en-US' } },
    lines: [{ id: 'a1', character: 'host', text: 'Hello runtime voice director' }],
    assemble: false,
  });
  assert.equal(res.$hosted, 'tool-result');
  assert.equal(res.details.lines.length, 1);
  assert.match(res.details.timingPath, /^videos\/demo\/\.film\/voice\/timing\.json$/);

  await assert.rejects(
    invoke({ voiceDir: '../../etc/evil', lines: [{ id: 'x', text: 'nope' }] }),
    /stay inside the workspace/,
  );
});
