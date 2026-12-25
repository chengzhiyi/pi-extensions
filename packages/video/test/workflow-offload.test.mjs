// Strict TDD tests for @chengzhiyi/pi-video workflow.jobs capability,
// structured async progress/heartbeat/cancellation, peers/render_offload panel actions,
// and conditional single-machine-invisible Render Node selector UI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRuntime, createScene3dJobManager } from '../src/server/runtime.js';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));

function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

function makeBroker(handlers = {}) {
  const calls = [];
  return {
    calls,
    call: async (method, input) => {
      calls.push([method, input]);
      const h = handlers[method];
      if (!h) throw Object.assign(new Error(`unexpected ${method}`), { code: 'test' });
      return h(input, calls);
    },
  };
}

async function makeTmpDir(t, prefix) {
  const dir = join(pkgRoot, `.tmp-test-${prefix}-${process.pid}-${randomBytes(4).toString('hex')}`);
  await mkdir(dir, { recursive: true });
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('manifest: package.json declares workflow.jobs in piWebapp.capabilities with zero runtime dependencies', async () => {
  const manifest = JSON.parse(await readFile(join(pkgRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.dependencies, undefined);
  assert(Array.isArray(manifest.piWebapp?.capabilities));
  assert(manifest.piWebapp.capabilities.includes('workflow.jobs'), 'must declare workflow.jobs capability');
  for (const existing of [
    'panels',
    'jobs',
    'workspace.assets',
    'browser.frames',
    'browser.media',
    'tool.images',
    'selection.references',
  ]) {
    assert(manifest.piWebapp.capabilities.includes(existing), `must preserve existing capability ${existing}`);
  }
});

test('openfilm render & job: _workflowJob returns asyncJobId immediately and job parses progressPercent/stageLabel/heartbeatAt', async () => {
  let pollStep = 0;
  const b = makeBroker({
    'jobs.start': (i) => ({
      jobId: 'r_openfilm_1',
      command: i.command,
      state: 'running',
      folder: i.folder,
      output: '',
      progress: i.waitMs === 0 ? null : '30/330 frames · about 40 s left',
      elapsedMs: 120,
    }),
    'jobs.status': () => {
      pollStep += 1;
      if (pollStep === 1) {
        return {
          jobId: 'r_openfilm_1',
          command: 'render',
          state: 'running',
          folder: 'videos/launch',
          output: '',
          progress: '45/120 frames · about 12 s left',
          elapsedMs: 1500,
        };
      }
      if (pollStep === 2) {
        return {
          jobId: 'r_openfilm_1',
          command: 'render',
          state: 'done',
          folder: 'videos/launch',
          output: '→ videos/launch/launch.mp4',
          progress: null,
          elapsedMs: 4200,
          files: ['videos/launch/launch.mp4'],
        };
      }
      return {
        jobId: 'r_openfilm_1',
        command: 'render',
        state: 'failed',
        folder: 'videos/launch',
        output: 'ffmpeg error',
        progress: null,
        elapsedMs: 5000,
      };
    },
  });

  const rt = createRuntime({ broker: b });
  const scope = { cwd: '/ws', sessionId: 's-wf-1', workspaceId: 'w1' };
  const invoke = (action, input) => rt.invoke({ requestId: 'req', generation: 1, scope, kind: 'tool', action, input });

  const beforeStart = Date.now();
  const wfStarted = await invoke('render', { folder: 'videos/launch', fps: 30, _workflowJob: true });
  assert.equal(wfStarted.jobId, 'r_openfilm_1');
  assert.equal(wfStarted.asyncJobId, 'r_openfilm_1');
  assert.equal(wfStarted.state, 'running');
  assert.equal(wfStarted.stageLabel, 'starting');
  assert.equal(wfStarted.progressPercent, null);
  assert.equal(typeof wfStarted.heartbeatAt, 'number');
  assert(wfStarted.heartbeatAt >= beforeStart);

  // Normal render (without _workflowJob) keeps backward-compatible view without asyncJobId, enriched with progress fields
  const normalStarted = await invoke('render', { folder: 'videos/launch', fps: 30 });
  assert.equal(normalStarted.asyncJobId, undefined);
  assert.equal(normalStarted.progressPercent, 9);
  assert.equal(normalStarted.stageLabel, 'rendering');
  assert.equal(typeof normalStarted.heartbeatAt, 'number');

  // Polling job parses "45/120 frames" -> 38% and updates heartbeatAt
  const runningView = await invoke('job', { jobId: 'r_openfilm_1' });
  assert.equal(runningView.progressPercent, 38);
  assert.equal(runningView.stageLabel, 'rendering');
  assert.equal(typeof runningView.heartbeatAt, 'number');
  assert(runningView.heartbeatAt >= beforeStart);

  // Completed job reports 100% and stageLabel 'done'
  const doneView = await invoke('job', { jobId: 'r_openfilm_1' });
  assert.equal(doneView.state, 'done');
  assert.equal(doneView.progressPercent, 100);
  assert.equal(doneView.stageLabel, 'done');
  assert.deepEqual(doneView.files, ['videos/launch/launch.mp4']);

  // Failed job reports stageLabel 'failed'
  const failedView = await invoke('job', { jobId: 'r_openfilm_1' });
  assert.equal(failedView.state, 'failed');
  assert.equal(failedView.stageLabel, 'failed');
});

test('render_scene3d with _workflowJob reports asyncJobId, stageLabel (starting/rendering/encoding/done), progressPercent, heartbeatAt & supports cancel_job', async (t) => {
  const ws = await makeTmpDir(t, 'wf-s3d');
  const mgr = createScene3dJobManager();

  // Controllable render pipeline for deterministic stage assertions
  let releaseRenderStep;
  let releaseEncodeStep;
  const renderStepPromise = new Promise((r) => { releaseRenderStep = r; });
  const encodeStepPromise = new Promise((r) => { releaseEncodeStep = r; });
  t.after(() => {
    releaseRenderStep?.();
    releaseEncodeStep?.();
  });
  let onProgressSeen;

  const rt = createRuntime(
    { broker: makeBroker({}) },
    {
      scene3dJobs: mgr,
      renderScene3d: async ({ signal, onProgress }) => {
        await renderStepPromise;
        if (signal?.aborted) throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
        onProgress?.({
          phase: 'rendering',
          completedFrames: 10,
          totalFrames: 20,
          cacheHits: 2,
          cacheMisses: 8,
          currentShotId: 'shot1',
          progress: '10/20 frames (2 cached)',
        });
        onProgressSeen?.();
        await encodeStepPromise;
        if (signal?.aborted) throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
        onProgress?.({
          phase: 'encoding',
          completedFrames: 20,
          totalFrames: 20,
          cacheHits: 2,
          cacheMisses: 18,
          progress: 'Encoding 20 frames to MP4',
        });
        await new Promise((r) => setTimeout(r, 25));
        if (signal?.aborted) throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
        return {
          mode: 'render',
          outputPath: 'videos/ep1/exports/scene.mp4',
          totalFrames: 20,
          cacheHits: 2,
          cacheMisses: 18,
          encoder: 'libx264',
          hardware: false,
          gpuBackend: 'override',
          files: ['videos/ep1/exports/scene.mp4'],
        };
      },
    },
  );

  const scope = { cwd: ws, sessionId: 's-wf-s3d', workspaceId: 'w1' };
  const invoke = (action, input) => rt.invoke({ requestId: 'req', generation: 1, scope, kind: 'tool', action, input });

  const started = await Promise.race([
    invoke('render_scene3d', {
      folder: 'videos/ep1',
      scenePath: 'hero.pi3d',
      _workflowJob: true,
    }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('render_scene3d with _workflowJob must return immediately without blocking')), 500)),
  ]);
  // Direct async job object (NOT wrapped in $hosted tool-result) for WorkflowJobService
  assert.equal(started.$hosted, undefined);
  assert.match(started.jobId, /^s3d_/);
  assert.equal(started.asyncJobId, started.jobId);
  assert.equal(started.state, 'running');
  assert.equal(started.stageLabel, 'starting');
  assert.equal(started.progressPercent, 0);
  assert.equal(typeof started.heartbeatAt, 'number');

  // Advance into rendering stage
  const renderingNotified = new Promise((r) => { onProgressSeen = r; });
  releaseRenderStep();
  await renderingNotified;
  const rendering = await invoke('job', { jobId: started.jobId });
  assert.equal(rendering.state, 'running');
  assert.equal(rendering.stageLabel, 'rendering');
  assert.equal(rendering.progressPercent, 50);
  assert(rendering.heartbeatAt >= started.heartbeatAt);

  // Advance into encoding stage -> progressPercent must be 95 when frames done
  releaseEncodeStep();
  // Yield briefly so encoding onProgress fires before completion
  await new Promise((r) => setTimeout(r, 5));
  const encoding = await invoke('job', { jobId: started.jobId });
  assert.equal(encoding.stageLabel, 'encoding');
  assert.equal(encoding.progressPercent, 95);
  assert(encoding.heartbeatAt >= rendering.heartbeatAt);

  // Wait for completion
  const done = await invoke('job', { jobId: started.jobId, waitMs: 5000 });
  assert.equal(done.state, 'done');
  assert.equal(done.stageLabel, 'done');
  assert.equal(done.progressPercent, 100);
  assert.equal(done.outputPath, 'videos/ep1/exports/scene.mp4');
  assert.deepEqual(done.files, ['videos/ep1/exports/scene.mp4']);
  assert(done.heartbeatAt >= encoding.heartbeatAt);

  // Normal background tool call preserves $hosted tool-result AND exposes asyncJobId
  const mgr2 = createScene3dJobManager();
  let aborted = false;
  const rt2 = createRuntime(
    { broker: makeBroker({}) },
    {
      scene3dJobs: mgr2,
      renderScene3d: async ({ signal, onProgress }) => {
        for (let i = 1; i <= 50; i++) {
          if (signal?.aborted) {
            aborted = true;
            throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
          }
          onProgress?.({ phase: 'rendering', completedFrames: i, totalFrames: 50, progress: `${i}/50 frames` });
          await new Promise((r) => setTimeout(r, 15));
        }
        return { mode: 'render', outputPath: 'videos/ep1/out.mp4', totalFrames: 50, files: ['videos/ep1/out.mp4'] };
      },
    },
  );
  const bg = await rt2.invoke({
    requestId: 'r2',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'render_scene3d',
    input: { folder: 'videos/ep1', scenePath: 'hero.pi3d', background: true },
  });
  assert.equal(bg.$hosted, 'tool-result');
  assert.equal(bg.details.asyncJobId, bg.details.jobId);
  assert.equal(bg.details.stageLabel, 'rendering');
  assert.equal(bg.details.progressPercent, 2);
  assert.equal(typeof bg.details.heartbeatAt, 'number');

  await new Promise((r) => setTimeout(r, 30));
  const cancelled = await rt2.invoke({
    requestId: 'r3',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'cancel_job',
    input: { jobId: bg.details.jobId, folder: 'videos/ep1' },
  });
  assert.equal(cancelled.details.state, 'cancelled');
  assert.equal(aborted, true);
  const afterCancel = await rt2.invoke({
    requestId: 'r4',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'job',
    input: { jobId: bg.details.jobId, folder: 'videos/ep1' },
  });
  assert.equal(afterCancel.state, 'cancelled');
  assert.equal(afterCancel.stageLabel, 'cancelled');
  assert.equal(typeof afterCancel.heartbeatAt, 'number');
});

test('peers panel action returns peer list and gracefully degrades to { peers: [] } when denied or unavailable', async () => {
  const samplePeers = [
    { nodeId: 'local', name: 'MacBook', online: true, local: true, tags: ['darwin', 'arm64', 'local'], rttMs: 0 },
    { nodeId: 'peer-gpu-1', name: 'Studio GPU', online: true, local: false, tags: ['gpu', 'linux'], rttMs: 12 },
  ];
  const scope = { cwd: '/ws', sessionId: 's-peers', workspaceId: 'w1' };
  const callPeers = (rt) => rt.invoke({ requestId: 'r', generation: 1, scope, kind: 'action', action: 'peers', input: {} });

  const rtOk = createRuntime({ broker: makeBroker({ 'peers.list': () => ({ peers: samplePeers }) }) });
  assert.deepEqual(await callPeers(rtOk), { peers: samplePeers });

  const rtDenied = createRuntime({
    broker: makeBroker({
      'peers.list': () => {
        throw Object.assign(new Error('Plugin did not declare workflow.jobs'), { code: 'capability_denied', status: 403 });
      },
    }),
  });
  assert.deepEqual(await callPeers(rtDenied), { peers: [] });

  const rtOlderHost = createRuntime({
    broker: makeBroker({
      'peers.list': () => {
        throw Object.assign(new Error('Unknown method peers.list'), { code: 'unsupported', status: 404 });
      },
    }),
  });
  assert.deepEqual(await callPeers(rtOlderHost), { peers: [] });
});

test('render_offload collects bounded sha256 inputs (skipping dot-dirs/node_modules/exports/symlinks), rejects traversal & symlink folders, integrates with jobs & cancel', async (t) => {
  const outer = await makeTmpDir(t, 'wf-offload-outer');
  const ws = join(outer, 'workspace');
  const secretFile = join(outer, 'secret.txt');
  const outsideDir = join(outer, 'outside-dir');
  const filmDir = join(ws, 'videos/ep1');

  await mkdir(join(filmDir, 'scenes'), { recursive: true });
  await mkdir(join(filmDir, 'assets'), { recursive: true });
  await mkdir(join(filmDir, '.git'), { recursive: true });
  await mkdir(join(filmDir, '.film/cache'), { recursive: true });
  await mkdir(join(filmDir, 'node_modules/pkg'), { recursive: true });
  await mkdir(join(filmDir, 'exports'), { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const filmHtml = '<!doctype html><html><body><section></section></body></html>\n';
  const sceneHtml = 'window.film = { duration: 3, frame(t) {} };\n';
  const assetBytes = 'FAKE_ASSET_PAYLOAD';
  await writeFile(join(filmDir, 'film.html'), filmHtml);
  await writeFile(join(filmDir, 'scenes/s1.html'), sceneHtml);
  await writeFile(join(filmDir, 'assets/logo.txt'), assetBytes);
  await writeFile(join(filmDir, '.git/HEAD'), 'ref: refs/heads/main\n');
  await writeFile(join(filmDir, '.film/cache/temp.mp4'), 'cached');
  await writeFile(join(filmDir, 'node_modules/pkg/index.js'), 'export default 1;\n');
  await writeFile(join(filmDir, 'exports/old.mp4'), 'old-export');
  await writeFile(secretFile, 'TOP_SECRET');
  await symlink(secretFile, join(filmDir, 'escape-symlink.txt'));
  await symlink(outsideDir, join(ws, 'videos/symlink-folder'));

  let wfStatusPoll = 0;
  const b = makeBroker({
    'jobs.dispatch': (i) => ({
      jobId: i.action === 'render_scene3d' ? 'wfjob_scene3d_2' : 'wfjob_openfilm_1',
      pluginId: i.pluginId,
      action: i.action,
      targetNode: i.targetNode,
      state: 'running',
      progress: 'Starting',
      progressPercent: 0,
      stageLabel: 'starting',
      startedAt: Date.now(),
      endedAt: null,
    }),
    'jobs.status': (i) => {
      if (i.jobId === 'wfjob_scene3d_2') {
        throw Object.assign(new Error('No such workflow job'), { code: 'not_found', status: 404 });
      }
      wfStatusPoll += 1;
      if (wfStatusPoll === 1) {
        return {
          jobId: 'wfjob_openfilm_1',
          pluginId: '@chengzhiyi/pi-video',
          action: 'render',
          targetNode: 'peer-gpu-1',
          state: 'running',
          progress: '54/120 frames',
          progressPercent: 45,
          stageLabel: 'rendering',
          startedAt: Date.now() - 1000,
          endedAt: null,
        };
      }
      return {
        jobId: 'wfjob_openfilm_1',
        pluginId: '@chengzhiyi/pi-video',
        action: 'render',
        targetNode: 'peer-gpu-1',
        state: 'done',
        progress: 'Done',
        progressPercent: 100,
        stageLabel: 'done',
        startedAt: Date.now() - 5000,
        endedAt: Date.now(),
        outputAssets: [{ path: 'videos/ep1/ep1.mp4', sha256: 'a'.repeat(64), bytes: 4096 }],
        materialization: {
          'videos/ep1/ep1.mp4': {
            state: 'materialized',
            localPath: 'videos/ep1/ep1-remote-openfilm.mp4',
            sha256: 'a'.repeat(64),
            bytes: 4096,
            conflictRenamed: true,
          },
        },
      };
    },
    'jobs.list': () => ({
      jobs: [{ jobId: 'local_r1', command: 'render', state: 'running', folder: 'videos/local', output: '', progress: '1/10 frames' }],
    }),
    'jobs.cancel': (i) => ({ jobId: i.jobId, state: 'cancelled' }),
  });

  const rt = createRuntime({ broker: b });
  const scope = { cwd: ws, sessionId: 's-offload', workspaceId: 'w1' };
  const frame = (action, input = {}) => rt.invoke({ requestId: 'r', generation: 1, scope, kind: 'action', action, input });

  // Reject path traversal and symlink folders strictly
  await assert.rejects(frame('render_offload', { folder: '../outside-dir', targetNode: 'peer-gpu-1' }), /stay inside the workspace/);
  await assert.rejects(frame('render_offload', { folder: 'videos/symlink-folder', targetNode: 'peer-gpu-1' }), /symlink/i);

  // Dispatch OpenFilm offload
  const dispatched = await frame('render_offload', {
    folder: 'videos/ep1',
    targetNode: 'peer-gpu-1',
    fps: 30,
    range: '0-5',
  });
  assert.equal(dispatched.jobId, 'wfjob_openfilm_1');

  const dispatchCall = b.calls.find(([m]) => m === 'jobs.dispatch');
  assert(dispatchCall, 'must call broker jobs.dispatch');
  const [, payload] = dispatchCall;
  assert.equal(payload.pluginId, '@chengzhiyi/pi-video');
  assert.equal(payload.action, 'render');
  assert.equal(payload.targetNode, 'peer-gpu-1');
  assert.deepEqual(payload.params, { folder: 'videos/ep1', fps: 30, range: '0-5' });
  assert.deepEqual(payload.inputs, [
    { path: 'videos/ep1/assets/logo.txt', sha256: sha256Text(assetBytes) },
    { path: 'videos/ep1/film.html', sha256: sha256Text(filmHtml) },
    { path: 'videos/ep1/scenes/s1.html', sha256: sha256Text(sceneHtml) },
  ]);

  // Dispatch scene3d offload (which will return 404 on poll to verify pruning)
  const dispatched3d = await frame('render_offload', {
    folder: 'videos/ep1',
    targetNode: 'peer-gpu-1',
    kind: 'scene3d',
    scenePath: 'scenes/s1.html',
    width: 1280,
    height: 720,
    outputPath: 'exports/out.mp4',
  });
  assert.equal(dispatched3d.jobId, 'wfjob_scene3d_2');
  const secondDispatch = b.calls.filter(([m]) => m === 'jobs.dispatch')[1][1];
  assert.equal(secondDispatch.action, 'render_scene3d');
  assert.equal(secondDispatch.params.width, 1280);
  assert.equal(secondDispatch.params.outputPath, 'exports/out.mp4');

  // First jobs poll: wfjob_scene3d_2 pruned on 404; wfjob_openfilm_1 prepended with progressPercent + targetNode
  const jobs1 = await frame('jobs');
  assert.equal(jobs1.jobs.length, 2);
  assert.equal(jobs1.jobs[0].jobId, 'wfjob_openfilm_1');
  assert.equal(jobs1.jobs[0].kind, 'workflow');
  assert.equal(jobs1.jobs[0].command, 'render');
  assert.equal(jobs1.jobs[0].folder, 'videos/ep1');
  assert.equal(jobs1.jobs[0].targetNode, 'peer-gpu-1');
  assert.equal(jobs1.jobs[0].progressPercent, 45);
  assert.equal(jobs1.jobs[0].stageLabel, 'rendering');
  assert.equal(jobs1.jobs[1].jobId, 'local_r1');

  // Second jobs poll: pruned wfjob_scene3d_2 is NOT polled again; wfjob_openfilm_1 exposes materialized localPath in files
  const statusCallsBefore = b.calls.filter(([m, i]) => m === 'jobs.status' && i.jobId === 'wfjob_scene3d_2').length;
  const jobs2 = await frame('jobs');
  const statusCallsAfter = b.calls.filter(([m, i]) => m === 'jobs.status' && i.jobId === 'wfjob_scene3d_2').length;
  assert.equal(statusCallsAfter, statusCallsBefore, '404 workflow job must be pruned and not polled again');
  assert.equal(jobs2.jobs[0].state, 'done');
  assert.deepEqual(jobs2.jobs[0].files, ['videos/ep1/ep1-remote-openfilm.mp4']);
  assert.equal(jobs2.jobs[0].materialization['videos/ep1/ep1.mp4'].conflictRenamed, true);

  // Cancel forwards wfjob_* directly to broker jobs.cancel
  const cancelRes = await frame('cancel', { jobId: 'wfjob_openfilm_1' });
  assert.deepEqual(cancelRes, { jobId: 'wfjob_openfilm_1', state: 'cancelled' });
  assert.deepEqual(b.calls.at(-1), ['jobs.cancel', { jobId: 'wfjob_openfilm_1' }]);
});

test('render_offload enforces 256-file upper bound cleanly', async (t) => {
  const ws = await makeTmpDir(t, 'wf-offload-cap');
  const manyDir = join(ws, 'videos/many');
  await mkdir(manyDir, { recursive: true });
  await Promise.all(
    Array.from({ length: 262 }, (_, i) => writeFile(join(manyDir, `f-${String(i).padStart(3, '0')}.txt`), `n=${i}`)),
  );

  const b = makeBroker({
    'jobs.dispatch': (i) => ({ jobId: 'wfjob_cap', action: i.action, targetNode: i.targetNode, state: 'queued', progress: null }),
  });
  const rt = createRuntime({ broker: b });
  await rt.invoke({
    requestId: 'r-cap',
    generation: 1,
    scope: { cwd: ws, sessionId: 's-cap', workspaceId: 'w1' },
    kind: 'action',
    action: 'render_offload',
    input: { folder: 'videos/many', targetNode: 'peer-1' },
  });
  const payload = b.calls.find(([m]) => m === 'jobs.dispatch')[1];
  assert.equal(payload.inputs.length, 256);
});

test('frontend UI: #render-bar is hidden by default and strictly invisible on single-machine hosts; visible with online remote peers and renders progress/node/materialized path', async () => {
  const [html, js, css] = await Promise.all([
    readFile(join(pkgRoot, 'src/client/frame.html'), 'utf8'),
    readFile(join(pkgRoot, 'src/client/frame.js'), 'utf8'),
    readFile(join(pkgRoot, 'src/client/frame.css'), 'utf8'),
  ]);

  // HTML structure assertions
  assert.match(html, /id="render-bar"[^>]*\bhidden\b/);
  assert.match(html, /<label[^>]*for="render-node"/);
  assert.match(html, /<select[^>]*id="render-node"/);
  assert.match(html, /<button[^>]*id="render-export"[^>]*class="primary"/);

  // JS wiring assertions
  assert.match(js, /action\('peers'/);
  assert.match(js, /action\('render_offload'/);
  assert.match(js, /remotePeers/);
  assert.match(js, /progressPercent/);
  assert.match(js, /targetNode/);

  // CSS adheres to existing theme variables
  assert.match(css, /\.render-bar\b/);
  assert.match(css, /var\(--line\)/);
  assert.match(css, /var\(--card\)/);
  assert.match(css, /var\(--accent\)/);
});

test('frontend UI DOM behavior: single-machine hides #render-bar completely; multi-machine shows selector, dispatches render_offload, renders progress/badge/cancel', async (t) => {
  let JSDOM;
  try {
    ({ JSDOM } = await import('jsdom'));
  } catch {
    t.skip('jsdom not installed in standalone package checkout');
    return;
  }

  const [html, js] = await Promise.all([
    readFile(join(pkgRoot, 'src/client/frame.html'), 'utf8'),
    readFile(join(pkgRoot, 'src/client/frame.js'), 'utf8'),
  ]);

  async function mountFrame({ peers, films, jobs = [], onAction }) {
    const dom = new JSDOM(html.replace(/<script\b[^>]*><\/script>/i, ''), {
      url: 'http://127.0.0.1:4100/hosted-plugins/video/frame.html?parentOrigin=http://127.0.0.1:4100&pluginId=@chengzhiyi/pi-video&generation=1&mountId=m1',
      runScripts: 'outside-only',
      pretendToBeVisual: true,
    });
    const { window } = dom;
    window.CSS = { supports: () => true };
    if (!window.crypto?.randomUUID) {
      window.crypto = { randomUUID: () => '12345678-1234-4123-8123-123456789abc' };
    }

    // Minimal MessagePort pair for hosted-v2 handshake
    const createPortPair = () => {
      const makePort = () => ({ onmessage: null, start() {}, close() {}, _peer: null, postMessage(data) { queueMicrotask(() => this._peer?.onmessage?.({ data })); } });
      const a = makePort();
      const b = makePort();
      a._peer = b;
      b._peer = a;
      return [a, b];
    };
    const [hostPort, framePort] = createPortPair();

    const actionCalls = [];
    hostPort.onmessage = async ({ data }) => {
      if (data?.type !== 'request') return;
      try {
        if (data.method === 'action') {
          const { action, input } = data.input;
          actionCalls.push([action, input]);
          let value;
          if (onAction && (value = await onAction(action, input)) !== undefined) {
            // handled
          } else if (action === 'setup') value = { state: 'ready', missing: [] };
          else if (action === 'films') value = { films, current: null };
          else if (action === 'peers') value = { peers };
          else if (action === 'jobs') value = { jobs };
          else if (action === 'studio') value = { open: true, folder: input.folder, url: 'http://127.0.0.1:24000/open?key=k&to=%2Fp1', origin: 'http://127.0.0.1:24000' };
          else if (action === 'cancel') value = { jobId: input.jobId, state: 'cancelled' };
          else value = {};
          hostPort.postMessage({ type: 'response', id: data.id, ok: true, value: { value } });
          return;
        }
        hostPort.postMessage({ type: 'response', id: data.id, ok: true, value: null });
      } catch (err) {
        hostPort.postMessage({
          type: 'response',
          id: data.id,
          ok: false,
          error: {
            message: String(err?.message ?? err),
            ...(err?.code ? { code: err.code } : {}),
            ...(err?.status ? { status: err.status } : {}),
          },
        });
      }
    };

    window.eval(js);

    // Perform handshake + initialize
    const msgEv = new window.MessageEvent('message', {
      data: { type: 'pi:hosted:connect', protocol: 1, pluginId: '@chengzhiyi/pi-video', generation: 1, mountId: 'm1' },
      origin: 'http://127.0.0.1:4100',
      source: window.parent,
      ports: [framePort],
    });
    window.dispatchEvent(msgEv);

    await new Promise((resolveInit) => {
      const prevHandler = hostPort.onmessage;
      hostPort.onmessage = (ev) => {
        if (ev.data?.type === 'response' && ev.data.id === 'init-1') {
          hostPort.onmessage = prevHandler;
          resolveInit();
          return;
        }
        return prevHandler(ev);
      };
      hostPort.postMessage({ type: 'request', id: 'init-1', method: 'initialize', input: { kind: 'workspace', sessionId: 's-dom', locale: 'en', theme: 'light' } });
    });

    await new Promise((r) => setTimeout(r, 40));
    t.after(() => {
      hostPort.postMessage({ type: 'request', id: 'disp-1', method: 'dispose', input: {} });
      dom.window.close();
    });
    return { dom, window, actionCalls };
  }

  // 1. Single-machine host: only local peer -> #render-bar MUST remain strictly hidden!
  const single = await mountFrame({
    peers: [{ nodeId: 'local', name: 'This Mac', online: true, local: true, tags: ['darwin', 'local'], rttMs: 0 }],
    films: [{ folder: 'videos/demo', name: 'demo', modifiedMs: Date.now(), durationS: 10, width: 1920, height: 1080, clips: 1 }],
  });
  assert.equal(single.window.document.getElementById('render-bar').hidden, true, '#render-bar must stay hidden on single-machine host');

  // 1b. Multi-machine host on empty home (0 films): #render-bar MUST stay hidden!
  const emptyMulti = await mountFrame({
    peers: [
      { nodeId: 'local', name: 'This Mac', online: true, local: true, tags: ['darwin', 'local'], rttMs: 0 },
      { nodeId: 'peer-gpu-1', name: 'Workstation', online: true, local: false, tags: ['gpu', 'linux'], rttMs: 14 },
    ],
    films: [],
  });
  assert.equal(emptyMulti.window.document.getElementById('render-bar').hidden, true, '#render-bar must stay hidden on empty home');

  // 2. Multi-machine host: online remote GPU peer -> #render-bar visible, lists local + remote peer, dispatches render_offload, renders jobs
  const dispatched = [];
  const cancelledIds = [];
  let failNextOffload = false;
  const multiJobs = [
    {
      jobId: 'wfjob_dom_1',
      kind: 'workflow',
      command: 'render',
      state: 'running',
      folder: 'videos/demo',
      targetNode: 'peer-gpu-1',
      progress: '54/120 frames',
      progressPercent: 45,
      stageLabel: 'rendering',
      files: [],
    },
    {
      jobId: 'wfjob_dom_2',
      kind: 'workflow',
      command: 'render',
      state: 'queued',
      folder: 'videos/demo',
      targetNode: 'peer-gpu-1',
      progress: null,
      progressPercent: null,
      stageLabel: 'starting',
      files: [],
    },
    {
      jobId: 'wfjob_dom_3',
      kind: 'workflow',
      command: 'render',
      state: 'done',
      folder: 'videos/demo',
      targetNode: 'peer-gpu-1',
      progress: 'Done',
      progressPercent: 100,
      stageLabel: 'done',
      files: ['videos/demo/out-remote-abc123.mp4'],
    },
  ];
  const multi = await mountFrame({
    peers: [
      { nodeId: 'local', name: 'This Mac', online: true, local: true, tags: ['darwin', 'local'], rttMs: 0 },
      { nodeId: 'peer-gpu-1', name: 'Workstation', online: true, local: false, tags: ['gpu', 'linux'], rttMs: 14 },
      { nodeId: 'peer-offline', name: 'Offline Box', online: false, local: false, tags: ['gpu'], rttMs: null },
    ],
    films: [{ folder: 'videos/demo', name: 'demo', modifiedMs: Date.now(), durationS: 10, width: 1920, height: 1080, clips: 1 }],
    jobs: multiJobs,
    onAction: async (name, input) => {
      if (name === 'render_offload') {
        if (failNextOffload) throw new Error('peer busy');
        dispatched.push({ folder: input.folder, targetNode: input.targetNode });
        return { jobId: 'wfjob_dom_new', state: 'running', targetNode: input.targetNode };
      }
      if (name === 'cancel') {
        cancelledIds.push(input.jobId);
        return { jobId: input.jobId, state: 'cancelled' };
      }
      return undefined;
    },
  });

  const doc = multi.window.document;
  const bar = doc.getElementById('render-bar');
  const select = doc.getElementById('render-node');
  const exportBtn = doc.getElementById('render-export');
  const errorEl = doc.getElementById('render-error');
  const jobsEl = doc.getElementById('jobs');

  assert.equal(bar.hidden, false, '#render-bar must be visible when online remote peers exist and films exist');
  assert.equal(select.options.length, 2, 'must list local + online remote peers only (excluding offline peer)');
  assert.equal(select.options[0].value, 'local');
  assert.equal(select.options[1].value, 'peer-gpu-1');
  assert.match(select.options[1].textContent, /Workstation/);
  assert.match(select.options[1].textContent, /GPU/);
  assert.match(select.options[1].textContent, /14ms/);

  // Select remote peer and click Export
  select.value = 'peer-gpu-1';
  select.dispatchEvent(new multi.window.Event('change'));
  exportBtn.click();
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(dispatched, [{ folder: 'videos/demo', targetNode: 'peer-gpu-1' }]);
  assert.equal(exportBtn.disabled, false);

  // Failed Export shows inline error cleanly and re-enables button
  failNextOffload = true;
  exportBtn.click();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(errorEl.hidden, false);
  assert.match(errorEl.textContent, /peer busy/);
  assert.equal(exportBtn.disabled, false);

  // Verify #jobs shows progressPercent (45%), targetNode badge, materialized output path, and Cancel buttons for BOTH running & queued jobs
  assert.equal(jobsEl.hidden, false);
  assert.match(jobsEl.textContent, /45%/);
  assert.match(jobsEl.textContent, /Workstation/);
  assert.match(jobsEl.textContent, /videos\/demo\/out-remote-abc123\.mp4/);
  const cancelBtns = jobsEl.querySelectorAll('button');
  assert.equal(cancelBtns.length, 2, 'queued and running jobs must both render Cancel buttons');
  cancelBtns[1].click();
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(cancelledIds, ['wfjob_dom_2']);

  // 3. Host rejecting action('peers') with action_denied (403) stops repeated peer polling
  let deniedPeerCalls = 0;
  const deniedHost = await mountFrame({
    peers: [],
    films: [{ folder: 'videos/demo', name: 'demo', modifiedMs: Date.now(), durationS: 10, width: 1920, height: 1080, clips: 1 }],
    onAction: async (name) => {
      if (name === 'peers') {
        deniedPeerCalls += 1;
        throw Object.assign(new Error('Action peers denied by policy'), { code: 'action_denied', status: 403 });
      }
      return undefined;
    },
  });
  assert.equal(deniedHost.window.document.getElementById('render-bar').hidden, true);
  assert.equal(deniedPeerCalls, 1, 'initial peers probe should happen once');
  // Opening a film in Studio triggers openFilm() -> pollPeers() + scheduleStudioPeersPoll(),
  // which must NOT re-call action('peers') once action_denied was observed.
  deniedHost.window.document.querySelector('.film[data-folder="videos/demo"]').click();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(deniedHost.window.__video.phase(), 'studio');
  assert.equal(deniedPeerCalls, 1, 'must stop polling peers after action_denied / 403');
});

test('jobs action dedupes underlying local broker and scene3d jobs represented by local wfjob_* or matching asyncJobId', async (t) => {
  const ws = await makeTmpDir(t, 'wf-dedupe');
  await mkdir(join(ws, 'videos/ep1'), { recursive: true });
  await writeFile(join(ws, 'videos/ep1/film.html'), '<!doctype html><html></html>\n');

  const mgr = createScene3dJobManager();
  let releaseScene3d;
  const scene3dGate = new Promise((r) => { releaseScene3d = r; });
  t.after(() => releaseScene3d?.());

  // Start an underlying local scene3d job that a workflow job wraps via result.asyncJobId
  const startedS3d = mgr.startJob({
    cwd: ws,
    folder: 'videos/ep1',
    renderFn: async () => {
      await scene3dGate;
      return { mode: 'render', outputPath: 'videos/ep1/out.mp4', totalFrames: 1, files: ['videos/ep1/out.mp4'] };
    },
  });

  const b = makeBroker({
    'jobs.dispatch': (i) => ({
      jobId: i.action === 'render_scene3d' ? 'wfjob_local_s3d' : 'wfjob_local_openfilm',
      pluginId: i.pluginId,
      action: i.action,
      targetNode: i.targetNode,
      state: 'running',
      progress: 'Starting',
      progressPercent: 0,
      stageLabel: 'starting',
    }),
    'jobs.status': (i) => {
      if (i.jobId === 'wfjob_local_s3d') {
        return {
          jobId: 'wfjob_local_s3d',
          pluginId: '@chengzhiyi/pi-video',
          action: 'render_scene3d',
          targetNode: 'local',
          state: 'running',
          progress: '1/10 frames',
          progressPercent: 10,
          stageLabel: 'rendering',
          result: { asyncJobId: startedS3d.jobId },
        };
      }
      return {
        jobId: 'wfjob_local_openfilm',
        pluginId: '@chengzhiyi/pi-video',
        action: 'render',
        targetNode: 'local',
        state: 'running',
        progress: '10/100 frames',
        progressPercent: 10,
        stageLabel: 'rendering',
      };
    },
    'jobs.list': () => ({
      jobs: [
        { jobId: 'r_dup', command: 'render', state: 'running', folder: 'videos/ep1', output: '', progress: '10/100 frames' },
        { jobId: 'r_other', command: 'render', state: 'running', folder: 'videos/other', output: '', progress: '2/10 frames' },
      ],
    }),
  });

  const rt = createRuntime({ broker: b }, { scene3dJobs: mgr });
  const scope = { cwd: ws, sessionId: 's-dedupe', workspaceId: 'w1' };
  const frame = (action, input = {}) => rt.invoke({ requestId: 'r', generation: 1, scope, kind: 'action', action, input });

  await frame('render_offload', { folder: 'videos/ep1', targetNode: 'local' });
  await frame('render_offload', { folder: 'videos/ep1', targetNode: 'local', kind: 'scene3d' });

  const { jobs } = await frame('jobs');
  const ids = jobs.map((j) => j.jobId);
  assert(ids.includes('wfjob_local_openfilm'), 'local openfilm wfjob must be shown');
  assert(ids.includes('wfjob_local_s3d'), 'local scene3d wfjob must be shown');
  assert(ids.includes('r_other'), 'unrelated local render on another folder must stay visible');
  assert(!ids.includes('r_dup'), 'duplicate underlying local openfilm job for same folder+command must be deduped');
  assert(!ids.includes(startedS3d.jobId), 'duplicate underlying scene3d job matching result.asyncJobId must be deduped');

  // Ensure background job finishes & flushes its persisted snapshot BEFORE makeTmpDir's t.after removes ws
  releaseScene3d();
  await mgr.getJob(startedS3d.jobId, { cwd: ws, folder: 'videos/ep1', waitMs: 2000 });
});

test('openfilm jobView does not fabricate heartbeatAt on unchanged polls when host omits heartbeatAt, advances on progress/output change, and passes finite host heartbeatAt verbatim', async () => {
  let snapshot = {
    jobId: 'r_stall_1',
    command: 'render',
    state: 'running',
    folder: 'videos/stall',
    progress: '10/100 frames',
    output: '',
    elapsedMs: 1000,
  };
  const b = makeBroker({
    'jobs.status': () => ({ ...snapshot }),
  });
  const rt = createRuntime({ broker: b });
  const scope = { cwd: '/ws', sessionId: 's-hb', workspaceId: 'w1' };
  const poll = () => rt.invoke({ requestId: 'r', generation: 1, scope, kind: 'tool', action: 'job', input: { jobId: snapshot.jobId } });

  // 1. First poll observes initial signature and records heartbeatAt
  const p1 = await poll();
  assert.equal(typeof p1.heartbeatAt, 'number');

  // 2. Unchanged snapshot after delay MUST return the exact same heartbeatAt (so stall detection works!)
  await new Promise((r) => setTimeout(r, 25));
  const p2 = await poll();
  assert.equal(p2.heartbeatAt, p1.heartbeatAt, 'unchanged running job without host heartbeatAt must keep stable heartbeatAt');

  // 3. Progress change MUST advance heartbeatAt
  await new Promise((r) => setTimeout(r, 15));
  snapshot = { ...snapshot, progress: '25/100 frames', elapsedMs: 2000 };
  const p3 = await poll();
  assert(p3.heartbeatAt > p2.heartbeatAt, `expected heartbeatAt to advance on progress change (${p3.heartbeatAt} > ${p2.heartbeatAt})`);

  // 4. Output change (even if progress string stays same) MUST advance heartbeatAt
  await new Promise((r) => setTimeout(r, 15));
  snapshot = { ...snapshot, output: 'rendering chunk 2\n', elapsedMs: 3000 };
  const p4 = await poll();
  assert(p4.heartbeatAt > p3.heartbeatAt, `expected heartbeatAt to advance on output change (${p4.heartbeatAt} > ${p3.heartbeatAt})`);

  // 5. Another unchanged poll after output change keeps p4.heartbeatAt stable
  await new Promise((r) => setTimeout(r, 20));
  const p5 = await poll();
  assert.equal(p5.heartbeatAt, p4.heartbeatAt, 'heartbeatAt must remain stable while state/progress/output are unchanged');

  // 6. Explicit finite host heartbeatAt is passed through verbatim
  const hostTs = 1_700_000_123_456;
  snapshot = { ...snapshot, heartbeatAt: hostTs };
  const p6 = await poll();
  assert.equal(p6.heartbeatAt, hostTs, 'finite host heartbeatAt must be passed through verbatim');

  // 7. Terminal state cleans up tracked entry cleanly
  snapshot = { jobId: 'r_stall_1', command: 'render', state: 'done', folder: 'videos/stall', progress: null, output: 'done', elapsedMs: 4000, files: ['videos/stall/out.mp4'] };
  const p7 = await poll();
  assert.equal(p7.state, 'done');
  assert.equal(p7.progressPercent, 100);
  assert.equal(typeof p7.heartbeatAt, 'number');
});
