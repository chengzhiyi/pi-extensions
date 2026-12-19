// pi-video runtime against a fake host broker: tool routing, what reaches the model, install waits, frame actions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createRuntime, TOOLS, RULES } from '../src/server/runtime.js';

const execFileAsync = promisify(execFile);
const pkgRoot = fileURLToPath(new URL('..', import.meta.url));

const scope = { cwd: '/ws', sessionId: 's1', workspaceId: 'w' };
const sheet = 'iVBORw0KGgo=';
function broker(handlers) {
  const calls = [];
  return { calls, call: async (method, input) => { calls.push([method, input]); const h = handlers[method]; if (!h) throw Object.assign(new Error(`unexpected ${method}`), { code: 'test' }); return h(input, calls); } };
}
const tool = (rt, action, input = {}) => rt.invoke({ requestId: 'r', generation: 1, scope, kind: 'tool', action, input });
const frame = (rt, action, input = {}) => rt.invoke({ requestId: 'r', generation: 1, scope, kind: 'action', action, input });
const textOf = (r) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const ensured = { origin: 'http://127.0.0.1:23456', url: 'http://127.0.0.1:23456/open?key=abc&to=%2Fprojects%2Fp1', folder: 'videos/a',
  output: 'project  /ws/videos/a\nStudio   http://127.0.0.1:23456/open?key=[redacted]&to=%2Fprojects%2Fp1\n         open this address in your built-in browser now, or give it to the person' };

test('tools: reviewed shape (names, actions, readonly), flat schemas', () => {
  assert.deepEqual(TOOLS.map((t) => [t.name, t.action, t.readonly]), [
    ['video_open', 'open', false],
    ['video_look', 'look', true],
    ['video_render', 'render', false],
    ['video_job', 'job', true],
    ['video_manual', 'manual', true],
    ['video_qa', 'qa', true],
    ['video_tts_sync', 'tts_sync', false],
    ['video_audio_mix', 'audio_mix', false],
    ['video_captions_patch', 'captions_patch', false],
    ['video_dual_aspect', 'dual_aspect', false],
    ['video_render_scene3d', 'render_scene3d', false],
    ['video_cancel', 'cancel_job', false],
    ['video_voice_direct', 'voice_direct', false],
  ]);
  for (const t of TOOLS) { assert.equal(t.parameters.type, 'object'); assert.equal(t.parameters.additionalProperties, false); assert.doesNotMatch(JSON.stringify(t.parameters), /\$ref/); }
  assert.match(TOOLS[0].description, /overrides/); assert.match(RULES, /\.vtt/); assert.match(RULES, /locked/);
});

test('open → look: no address or key reaches the model; look defaults to the opened film and returns the sheet', async () => {
  const b = broker({
    'services.ensure': () => ensured,
    'jobs.start': (i) => ({ jobId: 'j1', command: i.command, state: 'done', exitCode: 0, folder: i.folder, output: '✎ title  changed in Studio: #t text\n✓ 12 frames drawn twice', progress: null, elapsedMs: 900, images: [{ path: 'videos/a/.film/cache/look/0-2s.png', mimeType: 'image/png', data: sheet }] }),
  });
  const rt = createRuntime({ broker: b });
  const opened = await tool(rt, 'open', { folder: 'videos/a' });
  assert.match(textOf(opened), /Opened videos\/a in Studio/);
  assert.doesNotMatch(textOf(opened), /127\.0\.0\.1|key=|open this address/);
  const look = await tool(rt, 'look', { at: '1-2' });
  assert.deepEqual(b.calls.at(-1), ['jobs.start', { command: 'look', folder: 'videos/a', args: { at: '1-2' }, waitMs: 25000 }]);
  assert.match(textOf(look), /✎ title/);
  assert.deepEqual(look.content.find((c) => c.type === 'image'), { type: 'image', data: sheet, mimeType: 'image/png' });
  await assert.rejects(tool(createRuntime({ broker: b }), 'look', {}), /Give the film folder/);
});

test('look keeps polling a long job inside its budget; a job still running comes back with its id', async () => {
  let polls = 0;
  const b = broker({ 'jobs.start': () => ({ jobId: 'j2', state: 'running', output: '', progress: null }), 'jobs.status': () => { polls++; return polls < 2 ? { jobId: 'j2', state: 'running', output: '' } : { jobId: 'j2', state: 'failed', exitCode: 1, folder: 'f', output: 'film.html:3 unknown attribute' }; } });
  const r = await tool(createRuntime({ broker: b }), 'look', { folder: 'f' });
  assert.match(textOf(r), /openfilm look failed \(exit 1\)[\s\S]*unknown attribute/);
});

test('first use: a tool waits briefly through the install, then says how far it got', async () => {
  const notReady = () => { throw Object.assign(new Error('installing'), { code: 'toolchain_not_ready' }); };
  const b = broker({ 'services.ensure': notReady, 'toolchain.status': () => ({ state: 'installing', progress: { package: 'openfilm@0.3.2', receivedBytes: 20 * 1048576, totalBytes: 38 * 1048576 } }) });
  const rt = createRuntime({ broker: b }, { installWaitMs: 30, pollMs: 10 });
  await assert.rejects(tool(rt, 'open', { folder: 'v' }), (e) => e.code === 'toolchain_not_ready' && /20 MB of 38 MB/.test(e.message) && /Video panel/.test(e.message));
  // It became ready while waiting: the call goes through.
  let n = 0;
  const b2 = broker({ 'services.ensure': () => (n++ < 2 ? notReady() : ensured) });
  assert.match(textOf(await tool(createRuntime({ broker: b2 }, { installWaitMs: 1000, pollMs: 5 }), 'open', { folder: 'videos/a' })), /Opened/);
});

test('render and job: background job views without the key; manual passes a skill', async () => {
  const b = broker({
    'jobs.start': (i) => ({ jobId: 'r1', command: i.command, state: 'running', folder: 'videos/a', output: '', progress: '30/330 frames · about 40 s left', elapsedMs: 2000 }),
    'jobs.status': () => ({ jobId: 'r1', command: 'render', state: 'done', folder: 'videos/a', output: 'Studio   http://127.0.0.1:1/open?key=[redacted]\n→ videos/a/a.mp4', progress: null, elapsedMs: 9000, files: ['videos/a/a.mp4'] }),
  });
  const rt = createRuntime({ broker: b });
  const started = await tool(rt, 'render', { folder: 'videos/a', fps: 30 });
  assert.equal(started.state, 'running'); assert.equal(started.output, undefined); assert.match(started.progress, /frames/);
  const done = await tool(rt, 'job', { jobId: 'r1', waitMs: 25000 });
  assert.deepEqual(done.files, ['videos/a/a.mp4']); assert.doesNotMatch(done.output, /Studio\s+http/);
  const b2 = broker({ 'jobs.start': (i) => ({ jobId: 'm', state: 'done', output: `skill ${i.args.skill}` }) });
  assert.equal(textOf(await tool(createRuntime({ broker: b2 }), 'manual', { skill: 'edit' })), 'skill edit');
});

test('frame actions: setup, studio (keyed URL for the frame only), jobs, cancel, unknown', async () => {
  const b = broker({ 'toolchain.status': () => ({ state: 'missing', missing: [] }), 'toolchain.prepare': () => ({ state: 'installing' }), 'services.ensure': () => ensured,
    'jobs.list': () => ({ jobs: [{ jobId: 'r1', command: 'render', state: 'running', folder: 'videos/a', output: '', progress: '1/2 frames' }, { jobId: 'l', command: 'look', state: 'done', output: '' }] }),
    'jobs.cancel': (i) => ({ jobId: i.jobId, state: 'cancelled' }) });
  const rt = createRuntime({ broker: b });
  assert.equal((await frame(rt, 'setup')).state, 'missing');
  assert.equal((await frame(rt, 'setup', { start: true })).state, 'installing');
  assert.deepEqual(await frame(rt, 'studio'), { open: false }, 'no film yet: no Studio call');
  assert.equal(b.calls.filter(([m]) => m === 'services.ensure').length, 0);
  const s = await frame(rt, 'studio', { folder: 'videos/a' });
  assert.equal(s.url, ensured.url, 'the frame gets the keyed address');
  assert.deepEqual((await frame(rt, 'jobs')).jobs.map((j) => j.jobId), ['r1'], 'render jobs only');
  assert.equal((await frame(rt, 'cancel', { jobId: 'r1' })).state, 'cancelled');
  await assert.rejects(frame(rt, 'nope'), (e) => e.code === 'unknown_action');
  const installing = createRuntime({ broker: broker({ 'services.ensure': () => { throw Object.assign(new Error('x'), { code: 'toolchain_not_ready' }); } }) });
  assert.deepEqual(await frame(installing, 'studio', { folder: 'v' }), { open: false, installing: true });
});

test('home: films in the workspace (empty while installing) and a new film made by hand under videos/', async () => {
  const films = [{ folder: 'videos/launch', name: 'launch', modifiedMs: 1, durationS: 11, width: 1920, height: 1080, poster: 'data:image/jpeg;base64,/9j/' }];
  const b = broker({ 'projects.list': () => ({ projects: films }), 'services.ensure': (i) => ({ ...ensured, folder: i.folder }) });
  const rt = createRuntime({ broker: b });
  assert.deepEqual(await frame(rt, 'films'), { films, current: null });
  const made = await frame(rt, 'create', { name: '  ../产品 发布:1/2 ' });
  assert.equal(b.calls.at(-1)[1].folder, 'videos/产品 发布 1 2', 'one folder level under videos/, no separators or leading dots');
  assert.equal(made.open, true);
  assert.equal((await frame(rt, 'films')).current, 'videos/产品 发布 1 2', 'the session now works on the new film');
  await assert.rejects(frame(rt, 'create', { name: '  ' }), /name/);
  const installing = createRuntime({ broker: broker({ 'projects.list': () => { throw Object.assign(new Error('x'), { code: 'toolchain_not_ready' }); } }) });
  assert.deepEqual(await frame(installing, 'films'), { films: [], current: null });
});

test('new tools: video_tts_sync, video_audio_mix, and video_qa through runtime.invoke with workspace path guard', async (t) => {
  const ws = join(pkgRoot, `.tmp-test-rt-${process.pid}-${randomBytes(4).toString('hex')}`);
  await mkdir(join(ws, 'videos/demo'), { recursive: true });
  t.after(async () => {
    await rm(ws, { recursive: true, force: true });
  });

  const makeWav = (bytes = 128) => {
    const b = Buffer.alloc(44 + bytes);
    b.write('RIFF', 0, 'ascii');
    b.writeUInt32LE(36 + bytes, 4);
    b.write('WAVE', 8, 'ascii');
    b.write('fmt ', 12, 'ascii');
    b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20);
    b.writeUInt16LE(1, 22);
    b.writeUInt32LE(48000, 24);
    b.writeUInt32LE(96000, 28);
    b.writeUInt16LE(2, 32);
    b.writeUInt16LE(16, 34);
    b.write('data', 36, 'ascii');
    b.writeUInt32LE(bytes, 40);
    return b;
  };

const HAS_FFMPEG =
  spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  const rt = createRuntime({ broker: broker({}) }, {
    ttsSynthesizeLine: async () => makeWav(4800),
    ...(!HAS_FFMPEG
      ? {
          runAudioMix: async (spec) => ({
            outputPath: spec.outputPath,
            probe: { durationSec: 0.6, codec: 'pcm_s16le', sampleRate: 48000, channels: 2 },
            usedRubberband: false,
            buses: { voice: true, sfx: false, ambience: false, bgm: false },
            profile: { loudness: { targetLUFS: -14, truePeakDBTP: -1, targetLRA: 7 } },
          }),
          runVideoQa: async () => ({
            pass: true,
            checks: [{ name: 'decode', pass: true, message: 'ok' }],
            metrics: {
              durationSec: 0.6,
              avDriftSec: 0.005,
              video: { codec: 'h264', width: 320, height: 180, fps: 24, nbFrames: 14 },
              audio: { codec: 'aac', sampleRate: 48000, channels: 2 },
              loudness: { integratedLUFS: -16, truePeakDBTP: -1.5 },
            },
            blackIntervals: [],
            freezeIntervals: [],
            images: [{ label: 'contact-sheet', mimeType: 'image/png', data: TINY_PNG_B64, bytes: 68 }],
          }),
        }
      : {}),
  });
  const wsInvoke = (action, input) => rt.invoke({
    requestId: 'r-new',
    generation: 1,
    scope: { cwd: ws, sessionId: 's-new', workspaceId: 'w' },
    kind: 'tool',
    action,
    input,
  });

  // 1. video_tts_sync
  const ttsRes = await wsInvoke('tts_sync', {
    folder: 'videos/demo',
    pronunciationMap: { 'pi-video': 'pie video' },
    lines: [
      { id: 'l1', text: 'Welcome to pi-video' },
      { id: 'l2', text: 'Second line' },
    ],
  });
  assert.equal(ttsRes.$hosted, 'tool-result');
  assert.equal(ttsRes.details.cacheMisses, 2);
  assert.equal(ttsRes.details.lines[0].text, 'Welcome to pi-video');
  assert.equal(ttsRes.details.lines[0].spokenText, 'Welcome to pie video');
  assert.match(ttsRes.details.lines[0].audioPath, /^videos\/demo\/\.film\/cache\/tts\/l1_default_/);

  // Path traversal must be rejected
  await assert.rejects(wsInvoke('qa', { videoPath: '../../etc/passwd' }), /stay inside the workspace/);

  // 2. video_audio_mix (dryRun & real run)
  const dry = await wsInvoke('audio_mix', {
    folder: 'videos/demo',
    outputPath: 'master.wav',
    voiceSegments: [{ path: ttsRes.details.lines[0].audioPath }],
    dryRun: true,
  });
  assert.equal(dry.$hosted, 'tool-result');
  assert.equal(dry.details.dryRun, true);
  assert.match(dry.details.filterComplex, /loudnorm=/);

  const realMix = await wsInvoke('audio_mix', {
    folder: 'videos/demo',
    outputPath: 'master.wav',
    voiceSegments: [{ path: ttsRes.details.lines[0].audioPath }],
  });
  assert.equal(realMix.details.dryRun, false);
  assert.equal(realMix.details.outputPath, 'videos/demo/master.wav');
  assert.equal(realMix.details.probe.channels, 2);

  // 3. video_qa returning hosted tool-result with PNG contact sheet image
  const sampleMp4 = join(ws, 'videos/demo/sample.mp4');
  if (HAS_FFMPEG) {
    await execFileAsync('ffmpeg', [
      '-hide_banner', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=duration=0.6:size=320x180:rate=24',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.6:sample_rate=48000',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '26',
      '-c:a', 'aac', '-b:a', '128k', '-shortest',
      sampleMp4,
    ]);
  }
  const qaRes = await wsInvoke('qa', {
    folder: 'videos/demo',
    videoPath: 'sample.mp4',
    contactSheetFps: 2,
    expected: { width: 320, height: 180, fps: 24 },
  });
  assert.equal(qaRes.$hosted, 'tool-result');
  assert.equal(qaRes.details.pass, true);
  assert.equal(qaRes.content.some((c) => c.type === 'image' && c.mimeType === 'image/png'), true);
});

test('frame client: safeAreaInsets lifts footer#jobs and Mod+J forwards shortcut to host', async () => {
  const [frameJs, frameCss] = await Promise.all([
    readFile(join(pkgRoot, 'src/client/frame.js'), 'utf8'),
    readFile(join(pkgRoot, 'src/client/frame.css'), 'utf8'),
  ]);
  assert.match(frameJs, /safeAreaInsets/);
  assert.match(frameJs, /--safe-/);
  assert.match(frameJs, /KeyJ/);
  assert.match(frameJs, /hostCall\('toggleComposer'/);
  assert.match(frameJs, /hostCall\('pointerActivity'/);
  assert.match(frameCss, /margin-bottom:\s*var\(--safe-bottom/);
});

test('new tools: video_captions_patch & video_dual_aspect through runtime.invoke with workspace path guard', async (t) => {
  const ws = join(pkgRoot, `.tmp-test-rt2-${process.pid}-${randomBytes(4).toString('hex')}`);
  await mkdir(join(ws, 'videos/demo'), { recursive: true });
  t.after(async () => {
    await rm(ws, { recursive: true, force: true });
  });

  const cropCalls = [];
  const rt = createRuntime({ broker: broker({}) }, {
    runVerticalCrop: async (spec) => {
      cropCalls.push(spec);
      return {
        outputPath: spec.outputPath,
        encoder: 'libx264',
        hardware: false,
        filterGraph: 'crop=608:1080:656:0,scale=1080:1920:flags=lanczos,setsar=1',
        args: ['-i', spec.inputPath, '-vf', 'crop=608:1080:656:0,scale=1080:1920:flags=lanczos,setsar=1', spec.outputPath],
        crop: { dynamic: false, width: 608, height: 1080, x: 656, y: 0 },
        target: { width: spec.width ?? 1080, height: spec.height ?? 1920 },
        bt709: spec.bt709 !== false,
      };
    },
  });

  const wsInvoke = (action, input) => rt.invoke({
    requestId: 'r-p2',
    generation: 1,
    scope: { cwd: ws, sessionId: 's-p2', workspaceId: 'w' },
    kind: 'tool',
    action,
    input,
  });

  // 1. video_captions_patch: create baseline, simulate human edits, patch safely
  const initCap = await wsInvoke('captions_patch', {
    folder: 'videos/demo',
    vttPath: 'captions.vtt',
    incomingCues: [
      { id: 'c1', start: '00:00:00.000', end: '00:00:02.000', text: 'Line 1' },
      { id: 'c2', start: '00:00:02.000', end: '00:00:04.000', text: 'Line 2' },
      { id: 'c3', start: '00:00:04.000', end: '00:00:06.000', text: 'Line 3' },
    ],
  });
  assert.equal(initCap.$hosted, 'tool-result');
  assert.equal(initCap.details.cueCount, 3);
  assert.equal(initCap.details.statePath, 'videos/demo/.film/captions-state.json');

  // Human edits c1 directly on disk
  const vttFile = join(ws, 'videos/demo/captions.vtt');
  const rawVtt = await readFile(vttFile, 'utf8');
  await writeFile(vttFile, rawVtt.replace('Line 1', 'Human proofread line 1'), 'utf8');

  const safePatch = await wsInvoke('captions_patch', {
    folder: 'videos/demo',
    vttPath: 'captions.vtt',
    incomingCues: [
      { id: 'c1', text: 'Agent overwrite attempt' },
      { id: 'c2', text: 'Agent updated line 2' },
    ],
  });
  assert.deepEqual(safePatch.details.humanModifiedCueIds, ['c1']);
  assert.deepEqual(safePatch.details.appliedCueIds, ['c2']);
  assert.equal(safePatch.details.conflicts.length, 1);
  assert.equal(safePatch.details.conflicts[0].humanText, 'Human proofread line 1');

  const finalVtt = await readFile(vttFile, 'utf8');
  assert.match(finalVtt, /Human proofread line 1/);
  assert.match(finalVtt, /Agent updated line 2/);

  // Path traversal MUST be rejected on captions_patch
  await assert.rejects(
    wsInvoke('captions_patch', { vttPath: '../../etc/passwd', incomingCues: [] }),
    /stay inside the workspace/,
  );
  await assert.rejects(
    wsInvoke('captions_patch', { folder: 'videos/demo', vttPath: 'captions.vtt', statePath: '../../../tmp/evil.json', incomingCues: [] }),
    /stay inside the workspace/,
  );

  // 2. video_dual_aspect: derive 9:16 HTML from film.html + style-profile.json + video crop dryRun/run
  await writeFile(
    join(ws, 'videos/demo/style-profile.json'),
    JSON.stringify({
      visual: {
        verticalCaptions: { fontSizePx: 82, bottomMarginPx: 190, maxCharsPerLine: 13 },
      },
    }),
    'utf8',
  );
  await writeFile(
    join(ws, 'videos/demo/film.html'),
    '<!doctype html><html><head><meta name="viewport" content="width=1920, height=1080, initial-scale=1"></head><body><section locked></section></body></html>\n',
    'utf8',
  );

  const dryDual = await wsInvoke('dual_aspect', {
    folder: 'videos/demo',
    sourceHtmlPath: 'film.html',
    styleProfilePath: 'style-profile.json',
    cropMode: 'center-crop-3d',
    inputVideoPath: 'render-16x9.mp4',
    sourceWidth: 1920,
    sourceHeight: 1080,
    dryRun: true,
  });
  assert.equal(dryDual.$hosted, 'tool-result');
  assert.equal(dryDual.details.dryRun, true);
  assert.equal(dryDual.details.html.written, false);
  assert.equal(dryDual.details.html.verticalCaptions.fontSizePx, 82);
  assert.equal(dryDual.details.video.written, false);
  assert.equal(dryDual.details.video.filterGraph, 'crop=608:1080:656:0,scale=1080:1920:flags=lanczos,setsar=1');

  const realDual = await wsInvoke('dual_aspect', {
    folder: 'videos/demo',
    sourceHtmlPath: 'film.html',
    outputHtmlPath: 'film-9x16.html',
    styleProfilePath: 'style-profile.json',
    cropMode: 'reflow',
    inputVideoPath: 'render-16x9.mp4',
    outputVideoPath: 'render-9x16.mp4',
    sourceWidth: 1920,
    sourceHeight: 1080,
  });
  assert.equal(realDual.details.html.written, true);
  assert.equal(realDual.details.video.written, true);
  assert.equal(cropCalls.length, 1);

  const derivedDiskHtml = await readFile(join(ws, 'videos/demo/film-9x16.html'), 'utf8');
  assert.match(derivedDiskHtml, /width=1080, height=1920/);
  assert.match(derivedDiskHtml, /font-size:\s*82px;/);
  assert.match(derivedDiskHtml, /<section locked>/);

  // Path traversal MUST be rejected on dual_aspect
  await assert.rejects(
    wsInvoke('dual_aspect', { sourceHtmlPath: '../../etc/hosts' }),
    /stay inside the workspace/,
  );
  await assert.rejects(
    wsInvoke('dual_aspect', { folder: 'videos/demo', sourceHtmlPath: 'film.html', outputHtmlPath: '../../../tmp/pwn.html' }),
    /stay inside the workspace/,
  );
  await assert.rejects(
    wsInvoke('dual_aspect', { inputVideoPath: '/etc/passwd', dryRun: true }),
    /stay inside the workspace/,
  );
});
