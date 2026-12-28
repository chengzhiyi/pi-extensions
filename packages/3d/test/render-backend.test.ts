import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeScene } from '../src/contract/types.ts';
import {
  BlenderHostedBackend,
  buildBlenderRenderPayload,
  buildSequenceSampleTimes,
  createDefaultRenderBackendRegistry,
  type HostJobViewResponse,
  type HostToolchainStatusResponse,
} from '../src/render/backend.ts';
import { createRuntime } from '../src/runtime/index.ts';
import { createWorkspaceIO } from '../src/runtime/files.ts';
import { Scene3DStore } from '../src/runtime/store.ts';

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

function createMockBroker(options: {
  toolchainStatus: HostToolchainStatusResponse;
  onJobStart?: (input: Record<string, unknown>) => HostJobViewResponse;
  onJobStatus?: (jobId: string) => HostJobViewResponse;
  onJobCancel?: (jobId: string) => HostJobViewResponse;
}) {
  const files = new Map<string, string>();
  const state = new Map<string, { revision: number; value: unknown; schema: number }>();
  const calls: Array<{ method: string; input: unknown }> = [];

  const broker = {
    async call(method: string, input?: unknown): Promise<unknown> {
      calls.push({ method, input });
      const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
      switch (method) {
        case 'state.read': {
          const rec = state.get(String(body.key ?? 'checkpoint'));
          return rec ?? null;
        }
        case 'state.compareAndSwap': {
          const key = String(body.key ?? 'checkpoint');
          const cur = state.get(key);
          const rev = (cur?.revision ?? 0) + 1;
          state.set(key, { revision: rev, value: body.value, schema: Number(body.schema ?? 1) });
          return { revision: rev };
        }
        case 'workspace.commit': {
          const p = String(body.path);
          files.set(p, String(body.content ?? ''));
          return { path: p, hash: `h-${files.size}` };
        }
        case 'workspace.read': {
          const p = String(body.path);
          if (!files.has(p)) throw new Error(`Missing file: ${p}`);
          return { path: p, content: files.get(p), hash: 'h-1' };
        }
        case 'toolchain.status':
          return options.toolchainStatus;
        case 'jobs.start':
          if (!options.onJobStart) throw new Error('Unexpected jobs.start');
          return options.onJobStart(body);
        case 'jobs.status':
          if (!options.onJobStatus) throw new Error('Unexpected jobs.status');
          return options.onJobStatus(String(body.jobId));
        case 'jobs.cancel':
          if (!options.onJobCancel) throw new Error('Unexpected jobs.cancel');
          return options.onJobCancel(String(body.jobId));
        default:
          throw new Error(`Unsupported mock broker method: ${method}`);
      }
    },
  };

  return { broker, files, calls };
}

test('material & render normalization preserves generic subsurface, fuzz, and offline backend fields', () => {
  const doc = normalizeScene({
    title: 'Cinematic Material Test',
    render: {
      backend: 'blender-cycles',
      qualityPreset: 'cinema',
      samples: 64,
      denoise: true,
      device: 'metal',
      dof: { enabled: true, focusDistance: 4.2, aperture: 0.03 },
    },
    objects: [
      {
        id: 'plush_sphere',
        type: 'sphere',
        position: [0, 0.5, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        material: {
          color: '#e6c4a8',
          roughness: 0.85,
          metalness: 0.0,
          sheen: 0.8,
          sheenRoughness: 0.5,
          sheenColor: '#fff5eb',
          subsurface: 0.45,
          subsurfaceRadius: [1.0, 0.35, 0.2],
          subsurfaceScale: 0.08,
          fuzz: {
            enabled: true,
            density: 6000,
            length: 0.03,
            thickness: 0.002,
            roughness: 0.4,
            clump: 0.2,
            color: '#f5dec9',
            seed: 42,
          },
        },
      },
    ],
  });

  assert.equal(doc.render?.backend, 'blender-cycles');
  assert.equal(doc.render?.samples, 64);
  assert.equal(doc.render?.denoise, true);
  assert.equal(doc.render?.device, 'metal');

  const mat = doc.objects[0]?.material;
  assert.equal(mat?.subsurface, 0.45);
  assert.deepEqual(mat?.subsurfaceRadius, [1.0, 0.35, 0.2]);
  assert.equal(mat?.subsurfaceScale, 0.08);
  assert.equal(mat?.sheen, 0.8);
  assert.equal(mat?.fuzz?.enabled, true);
  assert.equal(mat?.fuzz?.density, 6000);
  assert.equal(mat?.fuzz?.seed, 42);
});

test('buildBlenderRenderPayload deterministically evaluates keyframes and sequence timestamps', () => {
  const doc = normalizeScene({
    title: 'Motion Test',
    objects: [
      { id: 'box1', type: 'box', position: [0, 0.5, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
    ],
    timeline: {
      duration: 2,
      fps: 24,
      loop: false,
      tracks: [
        {
          id: 't1',
          targetId: 'box1',
          property: 'position',
          easing: 'linear',
          keyframes: [
            { time: 0, value: [0, 0.5, 0] },
            { time: 2, value: [4, 0.5, 0] },
          ],
        },
      ],
      ambientMotions: [],
    },
  });

  const times = buildSequenceSampleTimes(0, 1, 4);
  assert.deepEqual(times, [0, 0.25, 0.5, 0.75, 1]);

  const payload = buildBlenderRenderPayload(doc, [0, 1, 2], 'scenes/motion.pi3d');
  assert.equal(payload.schema, 'pi3d-blender-render/v1');
  assert.equal(payload.evaluatedFrames.length, 3);
  assert.deepEqual(payload.evaluatedFrames[0]?.frame.objects.box1?.position, [0, 0.5, 0]);
  assert.deepEqual(payload.evaluatedFrames[1]?.frame.objects.box1?.position, [2, 0.5, 0]);
  assert.deepEqual(payload.evaluatedFrames[2]?.frame.objects.box1?.position, [4, 0.5, 0]);
});

test('missing local Blender degrades gracefully: status reports install guide and scene3d_look falls back to three-webgl2', async () => {
  const mock = createMockBroker({
    toolchainStatus: {
      toolchain: 'blender',
      state: 'missing',
      missing: ['blender'],
      version: null,
      help: 'macOS: brew install --cask blender',
      error: null,
    },
  });

  let threeCalled = 0;
  const fakeThreeBridge = {
    async renderFrames() {
      threeCalled += 1;
      return [{ time: 0, data: PNG_BASE64, mimeType: 'image/png' as const, width: 640, height: 360 }];
    },
  };

  const io = createWorkspaceIO(mock.broker as never);
  const registry = createDefaultRenderBackendRegistry({
    threeBridge: fakeThreeBridge,
    blender: { broker: mock.broker as never, io },
  });
  const store = new Scene3DStore(io, fakeThreeBridge, registry);

  await store.invokeTool('create', { title: 'Fallback Demo' }, () => {});

  const statusRes = (await store.invokeTool('render_offline', { mode: 'status' }, () => {})) as {
    text: string;
    details: { backends: Array<{ id: string; available: boolean; help?: string | null }> };
  };
  assert.equal(statusRes.details.backends.find((b) => b.id === 'three-webgl2')?.available, true);
  assert.equal(statusRes.details.backends.find((b) => b.id === 'blender-cycles')?.available, false);
  assert.match(statusRes.details.backends.find((b) => b.id === 'blender-cycles')?.help ?? '', /brew install --cask blender/);

  const lookRes = (await store.invokeTool(
    'look',
    { backend: 'blender-cycles', width: 640, height: 360, times: [0] },
    () => {},
  )) as {
    content: Array<{ type: string; text?: string }>;
    details: { renderSpec: { backend: string; requestedBackend: string; backendNotice: string | null } };
  };
  assert.equal(threeCalled, 1);
  assert.equal(lookRes.details.renderSpec.backend, 'three-webgl2');
  assert.equal(lookRes.details.renderSpec.requestedBackend, 'blender-cycles');
  assert.match(lookRes.details.renderSpec.backendNotice ?? '', /fell back to built-in three-webgl2/);
});

test('available Blender backend dispatches frame, sequence, job_status, and cancel via host jobs broker', async () => {
  const startedArgs: Array<Record<string, unknown>> = [];
  const mock = createMockBroker({
    toolchainStatus: {
      toolchain: 'blender',
      state: 'ready',
      missing: [],
      version: '5.3.1',
      error: null,
    },
    onJobStart(input) {
      startedArgs.push(input);
      const command = String(input.command);
      if (command === 'render_frame') {
        return {
          jobId: 'job-frame-1',
          command,
          state: 'done',
          exitCode: 0,
          progress: 'frame 1/1 (100%)',
          elapsedMs: 1200,
          output: 'PI3D_OUTPUT_IMAGE scenes/shot.png',
          images: [{ path: 'scenes/shot.png', mimeType: 'image/png', data: PNG_BASE64 }],
          files: ['scenes/shot.png'],
        };
      }
      return {
        jobId: 'job-seq-1',
        command,
        state: 'running',
        exitCode: null,
        progress: 'frame 2/24 (8%)',
        elapsedMs: 500,
        output: 'PI3D_PROGRESS frame 2/24 (8%)',
      };
    },
    onJobStatus(jobId) {
      return {
        jobId,
        command: 'render_sequence',
        state: 'done',
        exitCode: 0,
        progress: 'frame 24/24 (100%)',
        elapsedMs: 8500,
        output: 'PI3D_OUTPUT_FILE scenes/out.mp4',
        files: ['scenes/out.mp4'],
      };
    },
    onJobCancel(jobId) {
      return {
        jobId,
        command: 'render_sequence',
        state: 'cancelled',
        exitCode: null,
        progress: 'frame 2/24 (8%)',
        elapsedMs: 900,
        output: '',
      };
    },
  });

  const runtime = createRuntime(
    {
      pluginId: '@chengzhiyi/pi-3d',
      version: '0.1.14',
      generation: 1,
      broker: mock.broker as never,
    },
    { renderBridge: null },
  );

  const scope = { sessionId: 's1', workspaceId: 'w1', cwd: '/tmp/ws' };
  const tools = runtime.describe().tools;
  assert.ok(tools.some((t) => t.name === 'scene3d_render'));

  await runtime.invoke({
    requestId: 'r1',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'create',
    input: { title: 'Offline Studio' },
  });

  const frameRes = (await runtime.invoke({
    requestId: 'r2',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'render_offline',
    input: { mode: 'frame', backend: 'blender-cycles', outputPath: 'scenes/shot.png', width: 1280, height: 720, samples: 48 },
  })) as { content: Array<{ type: string }>; details: { state: string; files: string[] } };
  assert.equal(frameRes.details.state, 'done');
  assert.deepEqual(frameRes.details.files, ['scenes/shot.png']);
  assert.equal(frameRes.content.filter((c) => c.type === 'image').length, 1);

  const seqRes = (await runtime.invoke({
    requestId: 'r3',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'render_offline',
    input: { mode: 'sequence', backend: 'blender-eevee', startTime: 0, endTime: 1, fps: 24, mp4Output: 'scenes/out.mp4' },
  })) as { details: { jobId: string; state: string; progress: string } };
  assert.equal(seqRes.details.jobId, 'job-seq-1');
  assert.equal(seqRes.details.state, 'running');
  assert.equal(seqRes.details.progress, 'frame 2/24 (8%)');

  const pollRes = (await runtime.invoke({
    requestId: 'r4',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'render_offline',
    input: { mode: 'job_status', backend: 'blender-eevee', jobId: 'job-seq-1' },
  })) as { details: { state: string; files: string[] } };
  assert.equal(pollRes.details.state, 'done');
  assert.deepEqual(pollRes.details.files, ['scenes/out.mp4']);

  const cancelRes = (await runtime.invoke({
    requestId: 'r5',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'render_offline',
    input: { mode: 'cancel', backend: 'blender-eevee', jobId: 'job-seq-1' },
  })) as { details: { state: string } };
  assert.equal(cancelRes.details.state, 'cancelled');

  // Verify job args never pass arbitrary python expressions or script paths
  assert.equal(startedArgs.length, 2);
  const frameArgs = startedArgs[0]?.args as Record<string, unknown>;
  assert.equal(frameArgs.engine, 'cycles');
  assert.equal(frameArgs.samples, 48);
  assert.equal(frameArgs.pythonExpr, undefined);
  assert.equal(frameArgs.script, undefined);
  assert.ok(String(frameArgs.scene).endsWith('.json'));

  const eeveeBackend = new BlenderHostedBackend('eevee', { broker: mock.broker as never, io: createWorkspaceIO(mock.broker as never) });
  assert.equal((await eeveeBackend.detect()).available, true);
});

test('export_blend dispatches host export_blend command via scene3d_render tool and render_export_blend action and records .blend export', async () => {
  const startedArgs: Array<Record<string, unknown>> = [];
  const mock = createMockBroker({
    toolchainStatus: {
      toolchain: 'blender',
      state: 'ready',
      missing: [],
      version: '5.3.1',
      error: null,
    },
    onJobStart(input) {
      startedArgs.push(input);
      const command = String(input.command);
      const args = (input.args ?? {}) as Record<string, unknown>;
      return {
        jobId: `job-${startedArgs.length}`,
        command,
        state: 'done',
        exitCode: 0,
        progress: 'blend exported (100%)',
        elapsedMs: 650,
        output: `PI3D_OUTPUT_FILE ${String(args.output)}`,
        files: [String(args.output)],
      };
    },
  });

  const runtime = createRuntime(
    {
      pluginId: '@chengzhiyi/pi-3d',
      version: '0.1.16',
      generation: 1,
      broker: mock.broker as never,
    },
    { renderBridge: null },
  );

  const scope = { sessionId: 's1', workspaceId: 'w1', cwd: '/tmp/ws' };
  const created = (await runtime.invoke({
    requestId: 'b1',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'create',
    input: { title: 'Blend Handoff Studio' },
  })) as { details: { sceneId: string } };

  // 1. Agent tool mode: 'export_blend'
  const toolRes = (await runtime.invoke({
    requestId: 'b2',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'render_offline',
    input: {
      mode: 'export_blend',
      time: 1.25,
      packResources: true,
      outputPath: 'scenes/handoff.blend',
    },
  })) as { details: { command: string; state: string; files: string[] } };
  assert.equal(toolRes.details.command, 'export_blend');
  assert.equal(toolRes.details.state, 'done');
  assert.deepEqual(toolRes.details.files, ['scenes/handoff.blend']);

  // 2. UI action: 'render_export_blend' with default .blend path & packResources=false
  const actionRes = (await runtime.invoke({
    requestId: 'b3',
    generation: 1,
    scope,
    kind: 'action',
    action: 'render_export_blend',
    input: {
      sceneId: created.details.sceneId,
      time: 0.5,
      packResources: false,
    },
  })) as {
    job: { command: string; state: string; files?: string[] };
    record: { exports: Array<{ kind: string; path: string }> };
  };
  assert.equal(actionRes.job.command, 'export_blend');
  assert.equal(actionRes.job.state, 'done');
  assert.ok(actionRes.job.files?.[0]?.endsWith('.blend'));
  assert.ok(
    actionRes.record.exports.some((e) => e.kind === 'blend' && e.path === 'scenes/handoff.blend'),
    'exported .blend should be recorded in scene exports',
  );
  assert.equal(startedArgs.length, 2);
  assert.equal((startedArgs[0]?.args as Record<string, unknown>).packResources, true);
  assert.equal((startedArgs[1]?.args as Record<string, unknown>).packResources, false);
});

test('buildBlenderRenderPayload captures dynamic per-frame opacity and multi-GLB independent clip states', () => {
  const doc = normalizeScene({
    title: 'Multi-GLB + Opacity Parity',
    objects: [
      {
        id: 'fade_box',
        type: 'box',
        position: [0, 0.5, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        material: { color: '#ff8844', opacity: 1 },
      },
      {
        id: 'hero_a',
        type: 'glb',
        position: [-1, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        geometry: { assetPath: 'scenes/a.glb' },
        glbMeta: { animations: [{ name: 'Idle', duration: 2 }], subNodes: [] },
        glbAnimation: { clip: 'Idle', speed: 1, startOffset: 0, loop: true, enabled: true },
      },
      {
        id: 'hero_b',
        type: 'glb',
        position: [1, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        geometry: { assetPath: 'scenes/b.glb' },
        glbMeta: { animations: [{ name: 'Idle', duration: 2 }], subNodes: [] },
        glbAnimation: { clip: 'Idle', speed: 1, startOffset: 1.0, loop: true, enabled: true },
      },
    ],
    timeline: {
      duration: 2,
      fps: 24,
      loop: false,
      tracks: [
        {
          id: 'fade',
          targetId: 'fade_box',
          property: 'opacity',
          easing: 'linear',
          keyframes: [
            { time: 0, value: 1 },
            { time: 2, value: 0.2 },
          ],
        },
      ],
      ambientMotions: [],
    },
  });

  const payload = buildBlenderRenderPayload(doc, [0, 1], 'scenes/multi.pi3d');
  assert.equal(payload.evaluatedFrames[0]?.frame.objects.fade_box?.opacity, 1);
  assert.ok(Math.abs((payload.evaluatedFrames[1]?.frame.objects.fade_box?.opacity ?? 0) - 0.6) < 1e-6);
  const frame1Clips = payload.evaluatedFrames[1]?.glbClips ?? [];
  assert.equal(frame1Clips.length, 2);
  assert.equal(frame1Clips.find((c) => c.objectId === 'hero_a')?.clipTime, 1);
  assert.equal(frame1Clips.find((c) => c.objectId === 'hero_b')?.clipTime, 0);
});
