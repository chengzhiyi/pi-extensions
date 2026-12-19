// Tests for parameterized audioProfile engine and FFmpeg audio filter graph builder.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_AUDIO_PROFILE,
  LOUDNESS_PRESETS,
  extractAudioConfig,
  mergeAudioProfile,
  resolveLineTtsProfile,
  toSpokenText,
} from '../src/server/audio-profile.js';
import {
  buildAmbienceDuckingExpr,
  buildAudioMixArgs,
  buildTempoFilter,
} from '../src/server/audio-mixer.js';

test('LOUDNESS_PRESETS define broadcast targets for social-cinematic, calm-screencast, ambient-cinema', () => {
  assert.deepEqual(LOUDNESS_PRESETS['social-cinematic'], { targetLUFS: -14.0, truePeakDBTP: -1.0, targetLRA: 7.0 });
  assert.deepEqual(LOUDNESS_PRESETS['calm-screencast'], { targetLUFS: -16.0, truePeakDBTP: -1.5, targetLRA: 6.0 });
  assert.deepEqual(LOUDNESS_PRESETS['ambient-cinema'], { targetLUFS: -22.0, truePeakDBTP: -2.0, targetLRA: 9.0 });
});

test('mergeAudioProfile: 3-tier deep merge without mutating inputs, plus style-profile.json#/audio extraction', () => {
  const styleProfileDoc = {
    schemaVersion: 1,
    visual: { palette: ['#111', '#eee'] },
    audio: {
      preset: 'calm-screencast',
      tts: {
        provider: 'local-tts',
        voiceId: 'narrator-a',
        pauseBetweenClausesMs: 220,
        pronunciationMap: { 'pi-webapp': 'pie web app', FFmpeg: 'F F mpeg' },
      },
      bgm: { gainDb: -16, outroFadeOutSec: 3.0 },
    },
  };
  const episodeAudio = {
    preset: 'ambient-cinema',
    loudness: { targetLUFS: -20.5 },
    tts: {
      rate: 0.95,
      pronunciationMap: { '.pi3d': 'dot pie 3 D' },
    },
    sfx: {
      events: [{ atSec: 1.5, assetPath: 'sfx/chime.wav', gainDb: -4, pan: -0.5 }],
    },
    ambienceDucking: {
      enabled: true,
      duckDb: -10,
      windows: [{ startSec: 2.0, endSec: 5.0, duckDb: -14, fadeSec: 0.3 }],
    },
  };
  const lineOverrides = {
    voiceId: 'narrator-b',
    rate: 1.15,
    pitch: -2,
    stylePrompt: 'gentle whisper',
  };

  const snapshotStyle = JSON.stringify(styleProfileDoc);
  const snapshotEpisode = JSON.stringify(episodeAudio);
  const snapshotLine = JSON.stringify(lineOverrides);

  const merged = mergeAudioProfile(styleProfileDoc, episodeAudio, lineOverrides);

  // Inputs untouched
  assert.equal(JSON.stringify(styleProfileDoc), snapshotStyle);
  assert.equal(JSON.stringify(episodeAudio), snapshotEpisode);
  assert.equal(JSON.stringify(lineOverrides), snapshotLine);

  // Preset applied from episode tier, overridden by explicit episode loudness.targetLUFS
  assert.equal(merged.preset, 'ambient-cinema');
  assert.equal(merged.loudness.targetLUFS, -20.5);
  assert.equal(merged.loudness.truePeakDBTP, -2.0);
  assert.equal(merged.loudness.targetLRA, 9.0);

  // 3-tier TTS merge
  assert.equal(merged.tts.provider, 'local-tts');
  assert.equal(merged.tts.voiceId, 'narrator-b');
  assert.equal(merged.tts.rate, 1.15);
  assert.equal(merged.tts.pitch, -2);
  assert.equal(merged.tts.stylePrompt, 'gentle whisper');
  assert.equal(merged.tts.pauseBetweenClausesMs, 220);
  assert.deepEqual(merged.tts.pronunciationMap, {
    'pi-webapp': 'pie web app',
    FFmpeg: 'F F mpeg',
    '.pi3d': 'dot pie 3 D',
  });

  // BGM, SFX, ambienceDucking preserved across tiers
  assert.equal(merged.bgm.gainDb, -16);
  assert.equal(merged.bgm.outroFadeOutSec, 3.0);
  assert.deepEqual(merged.sfx.events, [{ atSec: 1.5, assetPath: 'sfx/chime.wav', gainDb: -4, pan: -0.5 }]);
  assert.equal(merged.ambienceDucking.enabled, true);
  assert.equal(merged.ambienceDucking.windows.length, 1);

  // Direct extractAudioConfig on plain audio object vs full style-profile.json
  assert.equal(extractAudioConfig(styleProfileDoc), styleProfileDoc.audio);
  assert.equal(extractAudioConfig(episodeAudio), episodeAudio);
  assert.equal(DEFAULT_AUDIO_PROFILE.preset, 'social-cinematic');
});

test('toSpokenText applies pronunciation replacements without mutating display/caption text', () => {
  const caption = {
    id: 'l1',
    text: '在 pi-webapp 中用 pi 和 pipeline 跑 FFmpeg 与 C++，检查行长和 .pi3d 场景。',
  };
  const map = {
    pi: 'pie',
    'pi-webapp': 'pie web app',
    FFmpeg: 'F F mpeg',
    'C++': 'C plus plus',
    '.pi3d': 'dot pie 3 D',
    行长: '航长',
  };

  const spoken = toSpokenText(caption.text, map);

  // Display caption is strictly unchanged
  assert.equal(caption.text, '在 pi-webapp 中用 pi 和 pipeline 跑 FFmpeg 与 C++，检查行长和 .pi3d 场景。');
  // Longest keys match first, ASCII word boundaries protect "pipeline", symbols & CJK match cleanly
  assert.equal(spoken, '在 pie web app 中用 pie 和 pipeline 跑 F F mpeg 与 C plus plus，检查航长和 dot pie 3 D 场景。');
  // Empty map returns exact input
  assert.equal(toSpokenText(caption.text, {}), caption.text);
  assert.equal(toSpokenText(caption.text, null), caption.text);
});

test('buildTempoFilter uses rubberband when available and lossless chained atempo fallback otherwise', () => {
  assert.equal(buildTempoFilter(1.0, true), '');
  assert.equal(buildTempoFilter(1.0, false), '');

  assert.equal(buildTempoFilter(1.25, true), 'rubberband=tempo=1.25');
  assert.equal(buildTempoFilter(1.25, false), 'atempo=1.25');

  // Extreme speedup (> 2.0) chains atempo stages in [0.5, 2.0]
  assert.equal(buildTempoFilter(3.0, false), 'atempo=2,atempo=1.5');
  // Extreme slowdown (< 0.5) chains atempo stages in [0.5, 2.0]
  assert.equal(buildTempoFilter(0.25, false), 'atempo=0.5,atempo=0.5');
  assert.equal(buildTempoFilter(0.4, false), 'atempo=0.5,atempo=0.8');

  // Verify buildAudioMixArgs reflects rubberband vs atempo fallback
  const withRb = buildAudioMixArgs({
    outputPath: 'out.wav',
    voiceSegments: [
      { path: 'a.wav', tempo: 1.3 },
      { path: 'b.wav', tempo: 1.0 },
    ],
    hasRubberband: true,
  });
  assert.equal(withRb.usedRubberband, true);
  assert.match(withRb.filterComplex, /rubberband=tempo=1\.3/);
  assert.doesNotMatch(withRb.filterComplex, /atempo=/);
  assert.match(withRb.filterComplex, /apad=pad_dur=0\.18/);
  assert.match(withRb.filterComplex, /concat=n=2:v=0:a=1/);

  const fallback = buildAudioMixArgs({
    outputPath: 'out.wav',
    voiceSegments: [{ path: 'a.wav', tempo: 2.5 }],
    hasRubberband: false,
  });
  assert.equal(fallback.usedRubberband, false);
  assert.match(fallback.filterComplex, /atempo=2,atempo=1\.25/);
  assert.doesNotMatch(fallback.filterComplex, /rubberband=/);
});

test('tts.enabled: false foley-only ambient workflow builds clean SFX + ambience ducking + BGM + loudnorm graph', () => {
  const built = buildAudioMixArgs({
    outputPath: 'silent-film.wav',
    durationSec: 12,
    projectAudio: {
      preset: 'ambient-cinema',
      tts: { enabled: false },
      bgm: { enabled: true, gainDb: -16, vocalNotch: { enabled: true, freqHz: 1800, q: 1.4, gainDb: -3 }, outroFadeOutSec: 2.5 },
      sfx: {
        enabled: true,
        events: [
          { atSec: 0.5, assetPath: 'sfx/footstep.wav', gainDb: -3, pan: -0.6 },
          { atSec: 3.25, assetPath: 'sfx/ocean-swell.wav', gainDb: 0, pan: 0.4 },
        ],
      },
      ambience: { enabled: true, gainDb: -18, assetPath: 'amb/rain.wav' },
      ambienceDucking: {
        enabled: true,
        windows: [{ startSec: 3.0, endSec: 7.5, duckDb: -12, fadeSec: 0.4 }],
      },
    },
    // Even if voiceSegments were passed, tts.enabled: false must ignore them.
    voiceSegments: [{ path: 'ignored-voice.wav' }],
    bgmPath: 'bgm/pad.wav',
  });

  assert.equal(built.buses.voice, false);
  assert.equal(built.buses.sfx, true);
  assert.equal(built.buses.ambience, true);
  assert.equal(built.buses.bgm, true);
  assert.equal(built.buses.bgmSidechainSource, 'sfx');
  assert.equal(built.buses.ambienceDuckingMode, 'envelope');
  assert.doesNotMatch(built.filterComplex, /ignored-voice/);
  assert.match(built.filterComplex, /adelay=500\|500/);
  assert.match(built.filterComplex, /adelay=3250\|3250/);
  assert.match(built.filterComplex, /pan=stereo/);
  assert.match(built.filterComplex, /volume=eval=frame:volume=/);
  assert.match(built.filterComplex, /sidechaincompress=/);
  assert.match(built.filterComplex, /afade=t=out:st=9\.5:d=2\.5/);
  assert.match(built.filterComplex, /loudnorm=I=-22:TP=-2:LRA=9/);

  // Verify standalone ducking expression builder
  const expr = buildAmbienceDuckingExpr([{ startSec: 1, endSec: 3, duckDb: -6, fadeSec: 0.25 }]);
  assert.match(expr, /between\(t,1,1\.25\)/);
  assert.match(expr, /between\(t,1\.25,2\.75\)/);
  assert.match(expr, /between\(t,2\.75,3\)/);
});

test('mergeAudioProfile accepts workspace style-profile.json aliases (activePreset, baseVolumeDb, busGainDb, postChain shorthands)', () => {
  const workspaceStyleProfile = {
    project: { name: 'demo-workspace' },
    visual: { canvasMode: 'dual' },
    audio: {
      loudness: {
        activePreset: 'ambient-cinema',
        presets: {
          'ambient-cinema': { targetLUFS: -22.0, truePeakDBTP: -2.0, targetLRA: 9.0 },
        },
      },
      tts: {
        enabled: true,
        voices: {
          narrator: {
            voiceId: 'voice-a',
            rate: '-8%',
            postChain: {
              highpassHz: 95,
              warmthGainDb: 2.0,
              compRatio: 4.0,
              reverbWet: 0.2,
            },
          },
        },
      },
      bgm: {
        enabled: true,
        baseVolumeDb: -17.5,
      },
      sfx: {
        busGainDb: -11.0,
      },
    },
  };

  const merged = mergeAudioProfile(workspaceStyleProfile);
  assert.equal(merged.preset, 'ambient-cinema');
  assert.equal(merged.loudness.targetLUFS, -22.0);
  assert.equal(merged.loudness.truePeakDBTP, -2.0);
  assert.equal(merged.bgm.gainDb, -17.5);
  assert.equal(merged.sfx.defaultGainDb, -11.0);

  const line = resolveLineTtsProfile(merged, { voiceKey: 'narrator' });
  assert.equal(line.profile.tts.voiceId, 'voice-a');
  assert.equal(line.profile.tts.rate, 0.92);
  assert.equal(line.profile.tts.postChain.highpassHz, 95);
  assert.equal(line.profile.tts.postChain.warmthEq.enabled, true);
  assert.equal(line.profile.tts.postChain.warmthEq.gainDb, 2.0);
  assert.equal(line.profile.tts.postChain.compressor.enabled, true);
  assert.equal(line.profile.tts.postChain.compressor.ratio, 4.0);
  assert.equal(line.profile.tts.postChain.reverb.enabled, true);
});
