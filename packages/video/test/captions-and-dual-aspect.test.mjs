// Unit & guarded-E2E tests for .vtt cue-level overwrite guard and dual-aspect (16:9 + 9:16)
// derivation & Lanczos crop math (P2-2). Runs deterministically with or without system ffmpeg.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  parseVtt,
  serializeVtt,
  parseVttTimestamp,
  formatVttTimestamp,
  computeCueFingerprint,
  patchVttWithGuard,
  patchVttFileWithGuard,
} from '../src/server/captions.js';
import {
  computeVerticalCropGeometry,
  deriveVerticalFilmHtml,
  buildVerticalCropFfmpegArgs,
  resolveVerticalCaptionsConfig,
  wrapCaptionLines,
  runVerticalCrop,
} from '../src/server/dual-aspect.js';

const execFileAsync = promisify(execFile);
const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
const HAS_FFMPEG =
  spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;

async function makeTmpDir(t, prefix) {
  const dir = join(pkgRoot, `.tmp-test-${prefix}-${process.pid}-${randomBytes(4).toString('hex')}`);
  await mkdir(dir, { recursive: true });
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('WebVTT parseVtt / serializeVtt roundtrip preserves notes, cue IDs, timestamps, settings, and multi-line text', () => {
  const sampleVtt = [
    'WEBVTT - Demo Episode',
    'Kind: captions',
    'Language: zh-CN',
    '',
    'NOTE',
    'Header note preserved across roundtrips.',
    '',
    'STYLE',
    '::cue { color: white; }',
    '',
    'cue-1',
    '00:01.250 --> 00:03.500 line:85% align:center',
    'First line of cue one',
    'Second line of cue one',
    '',
    'NOTE inline comment between cues',
    '',
    'cue-2',
    '00:00:04.000 --> 00:00:06.750 position:50% size:80%',
    'Cue two single line',
    '',
  ].join('\n');

  const parsed = parseVtt(sampleVtt);
  assert.equal(parsed.header, 'WEBVTT - Demo Episode');
  assert.deepEqual(parsed.headerMeta, ['Kind: captions', 'Language: zh-CN']);
  assert.equal(parsed.headerNotes.length, 1);
  assert.equal(parsed.cues.length, 2);
  assert.equal(parsed.cues[0].id, 'cue-1');
  assert.equal(parsed.cues[0].start, '00:00:01.250');
  assert.equal(parsed.cues[0].end, '00:00:03.500');
  assert.equal(parsed.cues[0].settings, 'line:85% align:center');
  assert.equal(parsed.cues[0].text, 'First line of cue one\nSecond line of cue one');
  assert.equal(parsed.cues[1].settings, 'position:50% size:80%');

  const serialized = serializeVtt(parsed);
  const reparsed = parseVtt(serialized);
  assert.deepEqual(reparsed.cues, parsed.cues);
  assert.deepEqual(reparsed.headerNotes, parsed.headerNotes);
  assert.match(serialized, /NOTE inline comment between cues/);
  assert.match(serialized, /STYLE\n::cue \{ color: white; \}/);
  assert.equal(formatVttTimestamp(parseVttTimestamp('01:02:03.456')), '01:02:03.456');
});

test('captions guard: human edits to cues #3 and #7 survive Agent patching cue #5 with structured conflict report', () => {
  const initial8Cues = Array.from({ length: 8 }, (_, idx) => ({
    id: `cue-${idx + 1}`,
    start: formatVttTimestamp(idx * 2),
    end: formatVttTimestamp(idx * 2 + 1.8),
    settings: idx === 2 ? 'line:88% align:center' : '',
    text: `Original script line ${idx + 1}`,
  }));

  // 1. Agent generates initial VTT and persists baseline fingerprints
  const init = patchVttWithGuard({
    existingVtt: '',
    state: null,
    incomingCues: initial8Cues,
    headerNotes: ['Generated from script v1'],
  });
  assert.equal(init.addedCueIds.length, 8);
  assert.equal(init.conflicts.length, 0);
  assert.equal(Object.keys(init.nextState.cues).length, 8);

  // 2. Human edits cue #3 (proofread text) and cue #7 (adjusted timing + 2-line break) in Studio
  const humanDoc = parseVtt(init.vtt);
  humanDoc.cues[2].text = 'Human proofread line 3 (kept intact)';
  humanDoc.cues[6].start = '00:00:12.150';
  humanDoc.cues[6].end = '00:00:14.200';
  humanDoc.cues[6].text = 'Human retimed cue 7\nwith manual line break';
  const humanEditedVtt = serializeVtt(humanDoc);

  // 3. Agent syncs script v2: modifies cue #5 AND carries stale original text for cues #3 and #7
  const incomingV2 = initial8Cues.map((c, idx) => (
    idx === 4
      ? { ...c, text: 'Agent updated line 5 cleanly' }
      : idx === 2
        ? { ...c, text: 'Agent stale overwrite attempt on cue 3' }
        : idx === 6
          ? { ...c, text: 'Agent stale overwrite attempt on cue 7' }
          : { ...c }
  ));

  const safePatch = patchVttWithGuard({
    existingVtt: humanEditedVtt,
    state: init.nextState,
    incomingCues: incomingV2,
    mode: 'safe',
  });

  assert.deepEqual(safePatch.humanModifiedCueIds, ['cue-3', 'cue-7']);
  assert.deepEqual(safePatch.appliedCueIds, ['cue-5']);
  assert.deepEqual(safePatch.preservedHumanCueIds, ['cue-3', 'cue-7']);
  assert.equal(safePatch.conflicts.length, 2);

  const c3Conflict = safePatch.conflicts.find((c) => c.cueId === 'cue-3');
  assert.equal(c3Conflict.humanText, 'Human proofread line 3 (kept intact)');
  assert.equal(c3Conflict.proposedText, 'Agent stale overwrite attempt on cue 3');
  assert.equal(c3Conflict.start, '00:00:04.000');
  assert.equal(c3Conflict.end, '00:00:05.800');

  const c7Conflict = safePatch.conflicts.find((c) => c.cueId === 'cue-7');
  assert.equal(c7Conflict.humanText, 'Human retimed cue 7\nwith manual line break');
  assert.equal(c7Conflict.proposedText, 'Agent stale overwrite attempt on cue 7');
  assert.equal(c7Conflict.start, '00:00:12.150');
  assert.equal(c7Conflict.end, '00:00:14.200');
  assert(c7Conflict.changedFields.includes('timing'));
  assert(c7Conflict.changedFields.includes('text'));

  // Verify output VTT content
  const afterDoc = parseVtt(safePatch.vtt);
  assert.equal(afterDoc.cues[2].text, 'Human proofread line 3 (kept intact)');
  assert.equal(afterDoc.cues[2].settings, 'line:88% align:center');
  assert.equal(afterDoc.cues[4].text, 'Agent updated line 5 cleanly');
  assert.equal(afterDoc.cues[6].start, '00:00:12.150');
  assert.equal(afterDoc.cues[6].end, '00:00:14.200');
  assert.equal(afterDoc.cues[6].text, 'Human retimed cue 7\nwith manual line break');

  // 4. Consecutive safe patch MUST STILL protect cues #3 and #7 (baseline fingerprints were not clobbered)
  const secondSafePatch = patchVttWithGuard({
    existingVtt: safePatch.vtt,
    state: safePatch.nextState,
    incomingCues: [
      { id: 'cue-3', text: 'Second attempt to clobber cue 3' },
      { id: 'cue-5', text: 'Agent second revision on cue 5' },
    ],
    mode: 'safe',
  });
  assert.deepEqual(secondSafePatch.humanModifiedCueIds, ['cue-3', 'cue-7']);
  assert.deepEqual(secondSafePatch.appliedCueIds, ['cue-5']);
  assert.equal(secondSafePatch.conflicts.length, 1);
  assert.equal(secondSafePatch.conflicts[0].cueId, 'cue-3');
  const secondDoc = parseVtt(secondSafePatch.vtt);
  assert.equal(secondDoc.cues[2].text, 'Human proofread line 3 (kept intact)');
  assert.equal(secondDoc.cues[4].text, 'Agent second revision on cue 5');

  // 5. Explicit force mode overrides and updates baseline fingerprints
  const forced = patchVttWithGuard({
    existingVtt: secondSafePatch.vtt,
    state: secondSafePatch.nextState,
    incomingCues: [{ id: 'cue-3', text: 'Approved replacement for cue 3' }],
    mode: 'force',
  });
  assert.equal(forced.conflicts.length, 0);
  assert.deepEqual(forced.appliedCueIds, ['cue-3']);
  const forcedDoc = parseVtt(forced.vtt);
  assert.equal(forcedDoc.cues[2].text, 'Approved replacement for cue 3');
  assert.equal(forced.nextState.cues['cue-3'].fingerprint, computeCueFingerprint(forcedDoc.cues[2]));
});

test('captions guard persists .film/captions-state.json atomically and protects bare/untracked .vtt files', async (t) => {
  const dir = await makeTmpDir(t, 'vtt-guard');
  const vttPath = join(dir, 'captions.vtt');
  const statePath = join(dir, '.film/captions-state.json');

  // Pre-existing hand-written bare VTT with NO cue IDs and NO prior state file
  const handWritten = [
    'WEBVTT',
    '',
    '00:00:00.000 --> 00:00:02.000',
    'Hand written opening line',
    '',
    '00:00:02.000 --> 00:00:04.000',
    'Hand written second line',
    '',
  ].join('\n');
  await writeFile(vttPath, handWritten, 'utf8');

  const dry = await patchVttFileWithGuard({
    vttPath,
    statePath,
    vttKey: 'captions.vtt',
    incomingCues: [{ index: 0, text: 'Overwriting untracked line' }],
    mode: 'safe',
    dryRun: true,
  });
  assert.equal(dry.conflicts.length, 1);
  assert.equal(dry.conflicts[0].cueId, 'index:0');
  assert.equal(dry.conflicts[0].humanText, 'Hand written opening line');

  // Real safe write preserves hand-written line untouched
  const res = await patchVttFileWithGuard({
    vttPath,
    statePath,
    vttKey: 'captions.vtt',
    incomingCues: [
      { index: 0, text: 'Attempt overwrite' },
      { start: '00:00:04.000', end: '00:00:06.000', text: 'Newly appended third line' },
    ],
    mode: 'safe',
  });
  assert.equal(res.conflicts.length, 1);
  assert.deepEqual(res.addedCueIds, ['index:2']);

  const diskVtt = await readFile(vttPath, 'utf8');
  const diskDoc = parseVtt(diskVtt);
  assert.equal(diskDoc.cues[0].text, 'Hand written opening line');
  assert.equal(diskDoc.cues[2].text, 'Newly appended third line');

  const persistedState = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(persistedState.version, 1);
  assert(persistedState.files['captions.vtt'].cues['index:2'].fingerprint.length === 64);
});

test('deriveVerticalFilmHtml injects 1080x1920 viewport, 76px mobile captions, and reflow / center-crop-3d framing', () => {
  const sourceFilmHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=1920, height=1080, initial-scale=1">
<title>Demo Film</title>
</head>
<body>
<section locked name="audio">
  <clip src="master.wav" at="0" volume="0dB"></clip>
</section>
<section name="video">
  <clip src="scene-1.html" at="0" overrides="left:10"></clip>
</section>
</body>
</html>
`;

  const styleProfile = {
    visual: {
      typography: { displayFont: 'Inter, Noto Sans SC, sans-serif' },
      verticalCaptions: { fontSizePx: 76, bottomMarginPx: 180, maxCharsPerLine: 14 },
    },
  };

  // Reflow mode (2D motion pack)
  const reflowHtml = deriveVerticalFilmHtml({
    sourceHtml: sourceFilmHtml,
    styleProfile,
    cropMode: 'reflow',
  });
  assert.match(reflowHtml, /<meta name="viewport" content="width=1080, height=1920, initial-scale=1">/);
  assert.match(reflowHtml, /data-aspect="9:16"/);
  assert.match(reflowHtml, /data-crop-mode="reflow"/);
  assert.match(reflowHtml, /font-size:\s*76px;/);
  assert.match(reflowHtml, /bottom:\s*180px;/);
  assert.match(reflowHtml, /max-width:\s*14em;/);
  assert.match(reflowHtml, /<section locked name="audio">/, 'locked track preserved');
  assert.match(reflowHtml, /overrides="left:10"/, 'user overrides preserved');
  assert.doesNotMatch(reflowHtml, /https?:\/\//i);
  assert.doesNotMatch(reflowHtml, /\beval\s*\(|\bnew\s+Function\b/);

  // Idempotent re-derivation (no duplicate injected style blocks)
  const reflowAgain = deriveVerticalFilmHtml({ sourceHtml: reflowHtml, styleProfile, cropMode: 'reflow' });
  assert.equal((reflowAgain.match(/id="pi-video-dual-aspect-style"/g) ?? []).length, 1);

  // 3D center-crop mode with custom verticalCaptions overrides
  const crop3dHtml = deriveVerticalFilmHtml({
    sourceHtml: sourceFilmHtml,
    styleProfile: {
      visual: {
        verticalCaptions: { fontSizePx: 84, bottomMarginPx: 210, maxCharsPerLine: 12 },
      },
    },
    cropMode: 'center-crop-3d',
  });
  assert.match(crop3dHtml, /data-crop-mode="center-crop-3d"/);
  assert.match(crop3dHtml, /data-center-column="608\/1920"/);
  assert.match(crop3dHtml, /--pi-center-column-width:\s*608px;/);
  assert.match(crop3dHtml, /scale\(1\.777778\)/);
  assert.match(crop3dHtml, /font-size:\s*84px;/);
  assert.match(crop3dHtml, /bottom:\s*210px;/);
  assert.match(crop3dHtml, /max-width:\s*12em;/);

  // Caption config & line wrapper utilities
  const cfg = resolveVerticalCaptionsConfig(null);
  assert.equal(cfg.fontSizePx, 76);
  assert.equal(cfg.bottomMarginPx, 180);
  assert.equal(cfg.maxCharsPerLine, 14);
  const wrapped = wrapCaptionLines('Every human caption edit stays safe across agent updates', 14);
  assert(wrapped.length >= 4 && wrapped.every((l) => l.length <= 14));
});

test('buildVerticalCropFfmpegArgs produces exact 608x1080->1080x1920 Lanczos crop + bt709 + faststart', () => {
  const geo1080 = computeVerticalCropGeometry({ sourceWidth: 1920, sourceHeight: 1080, targetWidth: 1080, targetHeight: 1920 });
  assert.equal(geo1080.cropWidth, 608);
  assert.equal(geo1080.cropHeight, 1080);
  assert.equal(geo1080.cropX, 656);
  assert.equal(geo1080.cropY, 0);
  assert.equal(geo1080.columnFraction, '608/1920');

  const explicit = buildVerticalCropFfmpegArgs({
    inputPath: '/ws/out-16x9.mp4',
    outputPath: '/ws/out-9x16.mp4',
    sourceWidth: 1920,
    sourceHeight: 1080,
    width: 1080,
    height: 1920,
    crf: 18,
    bt709: true,
  });
  assert.equal(explicit.filterGraph, 'crop=608:1080:656:0,scale=1080:1920:flags=lanczos,setsar=1');
  assert(explicit.args.includes('-vf'));
  assert(explicit.args.includes('crop=608:1080:656:0,scale=1080:1920:flags=lanczos,setsar=1'));
  assert(explicit.args.includes('-colorspace'));
  assert(explicit.args.includes('bt709'));
  assert(explicit.args.includes('-movflags'));
  assert(explicit.args.includes('+faststart'));
  assert(explicit.args.includes('-pix_fmt'));
  assert(explicit.args.includes('yuv420p'));
  assert(explicit.args.includes('-c:a'));
  assert(explicit.args.includes('copy'));

  // 2K source (2560x1440 -> 810x1440 at x=875)
  const explicit2k = buildVerticalCropFfmpegArgs({
    inputPath: '/ws/2k.mp4',
    outputPath: '/ws/2k-9x16.mp4',
    sourceWidth: 2560,
    sourceHeight: 1440,
    width: 1080,
    height: 1920,
  });
  assert.equal(explicit2k.filterGraph, 'crop=810:1440:875:0,scale=1080:1920:flags=lanczos,setsar=1');

  // Dynamic source (no sourceWidth/sourceHeight)
  const dynamic = buildVerticalCropFfmpegArgs({
    inputPath: '/ws/any-16x9.mp4',
    outputPath: '/ws/any-9x16.mp4',
    width: 1080,
    height: 1920,
  });
  assert.equal(dynamic.crop.dynamic, true);
  assert.equal(dynamic.filterGraph, 'crop=floor((ih*9/16+1)/2)*2:ih:floor((iw-floor((ih*9/16+1)/2)*2)/2):0,scale=1080:1920:flags=lanczos,setsar=1');
});

test('end-to-end runVerticalCrop crops a 16:9 MP4 into exact 9:16 with bt709 tags', { skip: !HAS_FFMPEG ? 'ffmpeg/ffprobe not available' : false }, async (t) => {
  const dir = await makeTmpDir(t, 'e2e-crop');
  const inMp4 = join(dir, 'in-16x9.mp4');
  const outMp4 = join(dir, 'out-9x16.mp4');

  await execFileAsync('ffmpeg', [
    '-hide_banner', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=duration=0.4:size=320x180:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4:sample_rate=48000',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '26',
    '-c:a', 'aac', '-b:a', '128k', '-shortest',
    inMp4,
  ]);

  const res = await runVerticalCrop({
    inputPath: inMp4,
    outputPath: outMp4,
    width: 180,
    height: 320,
    crf: 24,
    bt709: true,
    preferHardware: false,
  });
  assert.equal(res.target.width, 180);
  assert.equal(res.target.height, 320);

  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,width,height,pix_fmt,color_space',
    '-of', 'json',
    outMp4,
  ]);
  const probe = JSON.parse(stdout);
  const vStream = probe.streams.find((s) => s.codec_type === 'video');
  assert.equal(vStream.width, 180);
  assert.equal(vStream.height, 320);
  assert.equal(vStream.pix_fmt, 'yuv420p');
  assert.equal(vStream.color_space, 'bt709');
});
