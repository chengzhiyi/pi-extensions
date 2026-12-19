// Deterministic unit tests for Style-Token driven 2D motion component pack (P1-3).
// Runs with zero external tools or network access.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import {
  SAFE_ZONE_9X16,
  normalizeStyleProfile,
  isBoundsInsideSafeZone,
  DualAspectStage,
  WindowFrame,
  CodeTestFlip,
  MetricPulseCard,
  NoteCard,
  PoeticOverlay,
  MOTION_COMPONENTS,
  evaluateMotionScene,
  renderMotionSceneSvg,
  renderMotionSceneHtml,
  mountMotionScene,
  resolveMotionComponentsPath,
} from '../src/server/motion-pack.js';
import * as clientPack from '../src/client/motion-components.js';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));

const FULL_STYLE_PROFILE_TEMPLATE = {
  project: { name: 'sample-video', format: 'mixed', stylePresetName: 'paper-studio-v1' },
  visual: {
    canvasMode: 'dual',
    lightCanvas: {
      background: '#FAF7F2',
      surface: '#FFFFFF',
      inkPrimary: '#1C1917',
      inkSecondary: '#57534E',
      border: '#E7E5E4',
    },
    darkStage: {
      background: '#090D16',
      surface: '#111827',
      inkPrimary: '#F8FAFC',
      inkSecondary: '#94A3B8',
      border: '#1E293B',
    },
    accentColors: {
      primary: '#0284C7',
      secondary: '#059669',
      warning: '#D97706',
      danger: '#DC2626',
      maxPerFrame: 2,
    },
    typography: {
      displayFont: 'IBM Plex Sans, Noto Sans SC, sans-serif',
      bodyFont: 'IBM Plex Sans, Noto Sans SC, sans-serif',
      monoFont: 'JetBrains Mono, monospace',
      maxLayersPerFrame: 3,
      maxBodyLinesPerCard: 4,
      minWhitespaceRatio: 0.58,
    },
    motionPhysics: {
      defaultEasing: 'cubicOut',
      cutSnapMs: 110,
      cameraDamping: 0.16,
    },
    safeZones: {
      landscape16x9: {
        width: 1920,
        height: 1080,
        scale2k: { width: 2560, height: 1440 },
        marginX: 120,
        marginY: 80,
      },
      portrait9x16CenterColumn: {
        baseCanvasWidth: 1920,
        baseCanvasHeight: 1080,
        x: [656, 1264],
        heroY: [140, 880],
        subtitleY: [900, 1080],
      },
    },
    verticalCaptions: {
      fontSizePx: 80,
      bottomMarginPx: 196,
      maxCharsPerLine: 13,
    },
  },
};

test('normalizeStyleProfile handles full style-profile.json and compact objects cleanly', () => {
  const fromFull = normalizeStyleProfile(FULL_STYLE_PROFILE_TEMPLATE);
  assert.equal(fromFull.canvasMode, 'dual');
  assert.equal(fromFull.lightCanvas.background, '#FAF7F2');
  assert.equal(fromFull.darkStage.background, '#090D16');
  assert.equal(fromFull.accentColors.primary, '#0284C7');
  assert.equal(fromFull.typography.displayFont, 'IBM Plex Sans, Noto Sans SC, sans-serif');
  assert.equal(fromFull.motionPhysics.defaultEasing, 'cubicOut');
  assert.deepEqual(fromFull.safeZone.portrait9x16.x, [656, 1264]);
  assert.deepEqual(fromFull.safeZone.portrait9x16.heroY, [140, 880]);
  assert.equal(fromFull.verticalCaptions.fontSizePx, 80);
  assert.equal(fromFull.verticalCaptions.bottomMarginPx, 196);
  assert.equal(fromFull.verticalCaptions.maxCharsPerLine, 13);

  const fromCompact = normalizeStyleProfile({
    canvasMode: 'dark',
    palette: {
      bg: '#070B14',
      card: '#101828',
      text: '#F1F5F9',
      muted: '#94A3B8',
      border: '#334155',
      accent: '#38BDF8',
      success: '#22C55E',
      danger: '#F43F5E',
    },
    typography: {
      display: 'Space Grotesk, sans-serif',
      mono: 'Fira Code, monospace',
    },
    safeZone: { x: [656, 1264], y: [140, 880] },
    motionPhysics: { defaultEasing: 'spring', cutSnapMs: 90 },
  });
  assert.equal(fromCompact.canvasMode, 'dark');
  assert.equal(fromCompact.palette.background, '#070B14');
  assert.equal(fromCompact.palette.surface, '#101828');
  assert.equal(fromCompact.palette.primary, '#38BDF8');
  assert.equal(fromCompact.typography.displayFont, 'Space Grotesk, sans-serif');
  assert.equal(fromCompact.typography.monoFont, 'Fira Code, monospace');
  assert.equal(fromCompact.motionPhysics.defaultEasing, 'spring');
  assert.deepEqual(fromCompact.safeZone.portrait9x16.x, [656, 1264]);
});

test('skin swap: identical scene data switches visual tokens completely between light and dark profiles', () => {
  const lightProfile = {
    canvasMode: 'light',
    palette: { background: '#FFFDF8', surface: '#FFFFFF', inkPrimary: '#1E293B', border: '#E2E8F0', primary: '#D97706' },
  };
  const darkProfile = {
    canvasMode: 'dark',
    palette: { background: '#050816', surface: '#0F172A', inkPrimary: '#F8FAFC', border: '#1E293B', primary: '#38BDF8' },
  };
  const components = [
    { type: 'NoteCard', eyebrow: 'Principle', title: 'Token Driven', lines: ['Same layout.', 'Different skin.'] },
  ];

  const lightEval = evaluateMotionScene({ styleProfile: lightProfile, aspect: '16:9', durationSec: 5, t: 1.5, components });
  const darkEval = evaluateMotionScene({ styleProfile: darkProfile, aspect: '16:9', durationSec: 5, t: 1.5, components });

  assert.match(lightEval.svg, /#FFFDF8/);
  assert.match(lightEval.svg, /#D97706/);
  assert.match(darkEval.svg, /#050816/);
  assert.match(darkEval.svg, /#38BDF8/);
  assert.notEqual(lightEval.svg, darkEval.svg);
  assert.deepEqual(lightEval.heroBounds, darkEval.heroBounds, 'skin swap keeps geometry deterministic and identical');
});

test('all 6 components are strictly deterministic across repeated non-monotonic frame(t) calls', () => {
  assert.deepEqual(Object.keys(MOTION_COMPONENTS).sort(), [
    'CodeTestFlip',
    'DualAspectStage',
    'MetricPulseCard',
    'NoteCard',
    'PoeticOverlay',
    'WindowFrame',
  ]);

  const instances = [
    DualAspectStage({
      styleProfile: FULL_STYLE_PROFILE_TEMPLATE,
      aspect: '16:9',
      showSafeZoneGuide: true,
      children: [{ type: 'MetricPulseCard', label: 'Throughput', fromValue: 10, toValue: 95, unit: '%' }],
    }),
    WindowFrame({
      styleProfile: FULL_STYLE_PROFILE_TEMPLATE,
      title: 'runner.sh',
      subtitle: 'node --test',
      lines: ['$ pnpm test', 'ok 1 - deterministic', 'ok 2 - offline'],
      highlightLineIndex: 1,
    }),
    CodeTestFlip({
      styleProfile: FULL_STYLE_PROFILE_TEMPLATE,
      title: 'Guard Suite',
      flipAt: 2.0,
      flipDuration: 0.4,
      beforeLines: ['FAIL cue-3 overwritten'],
      afterLines: ['PASS cue-3 human edit preserved'],
    }),
    MetricPulseCard({
      styleProfile: FULL_STYLE_PROFILE_TEMPLATE,
      label: 'Cache Hit Rate',
      fromValue: 0,
      toValue: 98.5,
      decimals: 1,
      unit: '%',
      countStartSec: 0.2,
      countDurationSec: 1.2,
      pulseAt: 1.5,
      pulseDurationSec: 0.6,
    }),
    NoteCard({
      styleProfile: FULL_STYLE_PROFILE_TEMPLATE,
      eyebrow: 'Rule 01',
      title: 'Minimal Redraw',
      lines: ['Line 1', 'Line 2', 'Line 3', 'Line 4', 'Line 5 overflow', 'Line 6 overflow'],
      footer: 'Safe Zone Verified',
    }),
    PoeticOverlay({
      styleProfile: FULL_STYLE_PROFILE_TEMPLATE,
      technicalText: 'sha256(cue) !== baseline',
      translationText: 'Never overwrite what a human carefully refined.',
      startSec: 0.5,
      durationSec: 4.5,
      switchAt: 2.5,
      suppressSubtitles: true,
    }),
  ];

  const timestamps = [0, 0.35, 1.5, 2.0, 2.2, 3.1, 4.9];
  for (const comp of instances) {
    const firstPass = timestamps.map((t) => comp.frame(t));
    // Re-evaluate in reverse order to confirm zero hidden mutable state or frame drift
    const reversePass = [...timestamps].reverse().map((t) => comp.frame(t)).reverse();
    assert.deepEqual(firstPass, reversePass, `${comp.type} must be 100% deterministic across non-monotonic seeks`);
  }
});

test('component semantics: layers, flip transition, pulse beat, <=4 card lines, poetic subtitle suppression', () => {
  const wf = WindowFrame({ title: 'shell', lines: ['line 1', 'line 2'], canvasMode: 'light' });
  const wfSnap = wf.frame(1.2);
  assert(wfSnap.layerCount <= 3);
  assert.equal(wfSnap.state.canvasMode, 'light');

  const flip = CodeTestFlip({ flipAt: 2.0, flipDuration: 0.4 });
  assert.equal(flip.frame(1.0).state.phase, 'before');
  assert.equal(flip.frame(1.0).state.flipped, false);
  assert.equal(flip.frame(2.2).state.phase, 'flipping');
  assert.equal(flip.frame(2.6).state.phase, 'after');
  assert.equal(flip.frame(2.6).state.flipped, true);

  const metric = MetricPulseCard({
    fromValue: 0,
    toValue: 100,
    countStartSec: 0,
    countDurationSec: 1.0,
    pulseAt: 1.2,
    pulseDurationSec: 0.6,
  });
  assert.equal(metric.frame(0).state.currentValue, 0);
  assert.equal(metric.frame(1.0).state.currentValue, 100);
  assert.equal(metric.frame(1.0).state.pulseIntensity, 0);
  assert(metric.frame(1.5).state.pulseIntensity > 0.95, 'pulse peaks at midpoint');
  assert.equal(metric.frame(2.0).state.pulseIntensity, 0);

  const card = NoteCard({
    title: 'Editorial',
    lines: ['1', '2', '3', '4', '5', '6'],
  });
  const cardSnap = card.frame(1.0);
  assert.equal(cardSnap.state.bodyLineCount, 4);
  assert.equal(cardSnap.state.truncatedLinesCount, 2);

  const poetic = PoeticOverlay({
    technicalText: 'ffmpeg -xerror',
    translationText: 'Every frame earns its place.',
    startSec: 0.5,
    durationSec: 4.0,
    fadeInSec: 0.5,
    fadeOutSec: 0.5,
    switchAt: 2.0,
    suppressSubtitles: true,
  });
  assert.equal(poetic.frame(0.1).state.opacity, 0);
  assert.equal(poetic.frame(0.1).state.suppressSubtitles, false);
  assert.equal(poetic.frame(1.2).state.activeStage, 'technical');
  assert.equal(poetic.frame(1.2).state.suppressSubtitles, true);
  assert.equal(poetic.frame(2.6).state.activeStage, 'translation');
  assert.equal(poetic.frame(2.6).state.suppressSubtitles, true);
  assert.equal(poetic.frame(4.8).state.opacity, 0);
  assert.equal(poetic.frame(4.8).state.suppressSubtitles, false);
});

test('primary hero geometry stays strictly inside [656, 1264] x [140, 880] on 1920x1080 and reflows on 9:16', () => {
  const safe16x9 = { xMin: 656, xMax: 1264, yMin: 140, yMax: 880 };
  const components = [
    // Include intentionally out-of-bounds hints to verify clamping into safe zone!
    { type: 'WindowFrame', title: 'Wide Attempt', x: 100, y: 20, width: 1500, height: 950, lines: ['echo ok'] },
    { type: 'CodeTestFlip', title: 'Flip', x: 1400, y: 900, width: 700, height: 500 },
    { type: 'MetricPulseCard', label: 'FPS', toValue: 60 },
    { type: 'NoteCard', title: 'Card', lines: ['Inside safe column'] },
    { type: 'PoeticOverlay', text: 'Quiet moment' },
  ];

  for (const t of [0, 0.25, 1.5, 2.2, 4.0]) {
    const ev16 = evaluateMotionScene({
      styleProfile: FULL_STYLE_PROFILE_TEMPLATE,
      aspect: '16:9',
      durationSec: 6,
      t,
      components,
    });
    assert.equal(ev16.viewport.width, 1920);
    assert.equal(ev16.viewport.height, 1080);
    assert.equal(ev16.allHeroInsideSafeZone, true);
    for (const item of ev16.items) {
      assert.equal(
        isBoundsInsideSafeZone(item.bounds, safe16x9),
        true,
        `${item.type} at t=${t} escaped safe zone: ${JSON.stringify(item.bounds)}`,
      );
      assert(item.bounds.x >= SAFE_ZONE_9X16.x[0]);
      assert(item.bounds.x + item.bounds.width <= SAFE_ZONE_9X16.x[1]);
      assert(item.bounds.y >= SAFE_ZONE_9X16.heroY[0]);
      assert(item.bounds.y + item.bounds.height <= SAFE_ZONE_9X16.heroY[1]);
    }
  }

  // Responsive 9:16 reflow
  const ev9 = evaluateMotionScene({
    styleProfile: FULL_STYLE_PROFILE_TEMPLATE,
    aspect: '9:16',
    durationSec: 6,
    t: 1.5,
    components: [{ type: 'NoteCard', title: 'Portrait', lines: ['Reflowed cleanly'] }],
    showSafeZoneGuide: true,
  });
  assert.equal(ev9.viewport.width, 1080);
  assert.equal(ev9.viewport.height, 1920);
  assert.equal(ev9.allHeroInsideSafeZone, true);
  assert.match(ev9.svg, /data-pi-safe-zone-guide="true"/);
});

test('renderMotionSceneHtml enforces strict offline CSP (zero remote URLs, zero eval/Function, zero CSS animations)', async () => {
  const html = renderMotionSceneHtml({
    styleProfile: FULL_STYLE_PROFILE_TEMPLATE,
    aspect: '16:9',
    durationSec: 8,
    t: 1.5,
    showSafeZoneGuide: true,
    components: [
      { type: 'WindowFrame', title: 'Local Build', lines: ['pnpm build', 'done in 120ms'] },
      { type: 'MetricPulseCard', label: 'Latency', toValue: 120, unit: 'ms' },
    ],
  });

  assert.match(html, /<!doctype html>/i);
  assert.match(html, /<meta name="viewport" content="width=1920, height=1080, initial-scale=1">/);
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /window\.film = mountMotionScene/);
  assert.match(html, /data-safe-zone="656,140,1264,880"/);
  assert.doesNotMatch(html, /https?:\/\//i, 'must contain zero http/https URLs');
  assert.doesNotMatch(html, /\beval\s*\(|\bnew\s+Function\b/, 'must contain zero eval / new Function');
  assert.doesNotMatch(html, /@keyframes|animation\s*:|transition\s*:|requestAnimationFrame/, 'must contain zero non-deterministic animation APIs');

  // Remote module specifier must be rejected
  assert.throws(
    () => renderMotionSceneHtml({
      styleProfile: FULL_STYLE_PROFILE_TEMPLATE,
      motionComponentsRelPath: 'https://cdn.example.com/motion-components.js',
    }),
    /remote URLs are forbidden/i,
  );

  // Server bridge resolves the exact client module cleanly and client exports match
  const clientPath = resolveMotionComponentsPath();
  assert.equal(clientPath, join(pkgRoot, 'src/client/motion-components.js'));
  const clientSource = await readFile(clientPath, 'utf8');
  assert.doesNotMatch(clientSource, /https?:\/\//i);
  assert.doesNotMatch(clientSource, /\beval\s*\(|\bnew\s+Function\b/);
  assert.equal(typeof clientPack.mountMotionScene, 'function');

  // Verify mountMotionScene works against a minimal DOM-like container
  const attrs = new Map();
  const fakeContainer = {
    innerHTML: '',
    setAttribute(k, v) { attrs.set(k, v); },
  };
  const film = mountMotionScene(fakeContainer, {
    styleProfile: FULL_STYLE_PROFILE_TEMPLATE,
    aspect: '16:9',
    durationSec: 5,
    components: [{ type: 'PoeticOverlay', text: 'Quiet truth', startSec: 0, durationSec: 5, suppressSubtitles: true }],
  });
  assert.equal(film.duration, 5);
  film.frame(2.0);
  assert.match(fakeContainer.innerHTML, /<svg/);
  assert.equal(attrs.get('data-suppress-subtitles'), 'true');
  assert.equal(
    renderMotionSceneSvg({ styleProfile: FULL_STYLE_PROFILE_TEMPLATE, aspect: '16:9', durationSec: 5, t: 2.0, components: [{ type: 'PoeticOverlay', text: 'Quiet truth', startSec: 0, durationSec: 5, suppressSubtitles: true }] }),
    fakeContainer.innerHTML,
  );
});
