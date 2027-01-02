import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  planCumulativeFrameRanges,
  validateFrameSequenceIndex,
  validateFrameSequenceManifest,
} from '@chengzhiyi/pi-web-protocol';
import {
  computeProjectedScreenFraction,
  createMulberry32,
  evaluatePartitionVisibility,
  expandInstanceGroup,
  selectLodTierIndex,
} from '../src/contract/instancing.ts';
import {
  bakeSingleSimulation,
  computeSimulationCacheKey,
  resolveSceneSimulations,
} from '../src/contract/simulation.ts';
import { normalizeScene } from '../src/contract/types.ts';
import { analyzeBlendExportCompatibility } from '../src/render/export-blend-report.ts';
import {
  BlenderHostedBackend,
  buildBlenderRenderPayload,
  buildSequenceSampleTimes,
  createDefaultRenderBackendRegistry,
  parseBridgeExportReport,
  type HostJobViewResponse,
  type HostToolchainStatusResponse,
} from '../src/render/backend.ts';
import {
  buildStaticScenePayload,
  computeSequenceRenderKey,
  evaluateBlenderFrameAt,
  expandChunkFrames,
  iterateSequenceChunks,
  MAX_CHUNK_JSON_BYTES,
  planSequenceChunks,
} from '../src/render/sequence-chunker.ts';
import { SequenceJobOrchestrator } from '../src/render/sequence-orchestrator.ts';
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
          files.set(p, String(body.text ?? body.content ?? ''));
          return { path: p, hash: `h-${files.size}` };
        }
        case 'workspace.read': {
          const p = String(body.path);
          if (!files.has(p)) return null;
          const text = files.get(p)!;
          return { path: p, text, content: text, hash: 'h-1' };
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

test('T01/T02: delta chunker stays strictly <= 4 MiB for 128-object scene (96 & 2220 frames), expands 1:1, handles 7201 frames, and fails fast on oversize inputs', () => {
  const presetPath = fileURLToPath(new URL('../dist/presets/palm-light-scene.json', import.meta.url));
  const palmScene = normalizeScene(JSON.parse(readFileSync(presetPath, 'utf8')));
  assert.ok(palmScene.objects.length >= 100, `Expected complex built-in scene, got ${palmScene.objects.length} objects`);

  const staticBuilt = buildStaticScenePayload(palmScene, 'scenes/palm.pi3d');
  assert.ok(staticBuilt.bytes < MAX_CHUNK_JSON_BYTES, `Static scene bytes=${staticBuilt.bytes}`);

  const renderKey = computeSequenceRenderKey({
    scene: palmScene,
    shotId: 'palm-01',
    fps: 24,
    sourceStartSec: 0,
    width: 1920,
    height: 1080,
    engine: 'cycles',
    samples: 32,
    denoise: true,
    device: 'auto',
    transparent: false,
  });

  // 96 frames (previously 7.45 MiB > 4 MiB!) fits cleanly within 4 MiB per chunk via delta compression
  const chunks96 = [...iterateSequenceChunks({
    scene: palmScene,
    frameRange: { firstFrame: 0, endExclusive: 96 },
    fps: 24,
    renderKey,
    staticSceneSha256: staticBuilt.sha256,
  })];
  assert.ok(chunks96.length >= 1);
  let covered96 = 0;
  for (const item of chunks96) {
    assert.ok(item.bytes <= MAX_CHUNK_JSON_BYTES, `Chunk ${item.chunk.chunkIndex} exceeded 4 MiB: ${item.bytes}`);
    covered96 += item.chunk.endExclusive - item.chunk.firstFrame;
  }
  assert.equal(covered96, 96);

  // Verify delta expansion matches direct evaluateBlenderFrameAt 1:1 on sampled frames
  const expanded = expandChunkFrames(chunks96[0]!.chunk);
  for (const idx of [0, 1, Math.floor(expanded.length / 2), expanded.length - 1]) {
    const expected = evaluateBlenderFrameAt(palmScene, Number(((chunks96[0]!.chunk.firstFrame + idx) / 24).toFixed(6)));
    assert.deepEqual(expanded[idx], expected, `Expanded frame ${idx} diverged from direct evaluator`);
  }

  // T02: 2220 frames (92.5s @ 24fps) & 7201 frames (>7200 single-invocation cap) split cleanly with zero truncation
  const simpleScene = normalizeScene({
    title: 'Long Seq',
    objects: [{ id: 'cube', type: 'box', position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }],
    timeline: {
      duration: 310,
      fps: 24,
      loop: false,
      tracks: [
        {
          id: 'move',
          targetId: 'cube',
          property: 'position',
          easing: 'linear',
          keyframes: [
            { time: 0, value: [0, 0, 0] },
            { time: 300, value: [30, 0, 0] },
          ],
        },
      ],
      ambientMotions: [],
    },
  });
  const simpleStatic = buildStaticScenePayload(simpleScene, 'scenes/long.pi3d');
  const plan2220 = planSequenceChunks({
    scene: simpleScene,
    frameRange: { firstFrame: 0, endExclusive: 2220 },
    fps: 24,
    renderKey,
    staticSceneSha256: simpleStatic.sha256,
  });
  assert.equal(plan2220.reduce((s, c) => s + c.frameCount, 0), 2220);
  assert.ok(plan2220.every((c) => c.estimatedBytes <= MAX_CHUNK_JSON_BYTES));

  const plan7201 = planSequenceChunks({
    scene: simpleScene,
    frameRange: { firstFrame: 0, endExclusive: 7201 },
    fps: 24,
    renderKey,
    staticSceneSha256: simpleStatic.sha256,
  });
  assert.ok(plan7201.length >= 2, '7201 frames must split across >= 2 chunks');
  assert.equal(plan7201.at(-1)?.endExclusive, 7201, '7201 frames must not be truncated');

  // T02: split 8s (192 frames) at frames 63 and 127 -> contiguous, zero overlap/drop
  const splitRanges = planCumulativeFrameRanges([0, 63 / 24, 127 / 24, 8], 24);
  assert.deepEqual(splitRanges, [
    { firstFrame: 0, endExclusive: 63 },
    { firstFrame: 63, endExclusive: 127 },
    { firstFrame: 127, endExclusive: 192 },
  ]);

  // T01: oversize single frame fails fast BEFORE Blender starts
  assert.throws(
    () =>
      planSequenceChunks({
        scene: palmScene,
        frameRange: { firstFrame: 0, endExclusive: 4 },
        fps: 24,
        renderKey,
        staticSceneSha256: staticBuilt.sha256,
        maxChunkBytes: 512, // force single-frame > limit
      }),
    /exceeds 4 MiB|too_large/i,
  );
});

test('T03/T04: parent sequence orchestrator runs multi-chunk jobs, validates renderKey invalidation, supports cancel, restart recovery, and budget pause', async () => {
  const doc = normalizeScene({
    title: 'Study Shot',
    objects: [{ id: 'desk', type: 'box', position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }],
  });

  // T03: renderKey reacts to asset byte digest changes even when path/length stay identical
  const rk1 = computeSequenceRenderKey({
    scene: doc,
    assetDigests: { 'assets/wood.png': '1'.repeat(64) },
    shotId: 'study-01',
    fps: 24,
    sourceStartSec: 0,
    width: 1920,
    height: 1080,
    engine: 'cycles',
    samples: 32,
    denoise: true,
    device: 'auto',
    transparent: false,
  });
  const rk2 = computeSequenceRenderKey({
    scene: doc,
    assetDigests: { 'assets/wood.png': '2'.repeat(64) },
    shotId: 'study-01',
    fps: 24,
    sourceStartSec: 0,
    width: 1920,
    height: 1080,
    engine: 'cycles',
    samples: 32,
    denoise: true,
    device: 'auto',
    transparent: false,
  });
  assert.notEqual(rk1, rk2, 'Changed texture bytes must invalidate renderKey');

  // 1. Multi-chunk happy path -> publishes frames.json + complete manifest.json
  const startedChunks: Array<Record<string, unknown>> = [];
  const { broker, files } = createMockBroker({
    toolchainStatus: { toolchain: 'blender', state: 'ready', version: '5.3.1', missing: [] },
    onJobStart: (input) => {
      const args = (input.args ?? {}) as Record<string, unknown>;
      startedChunks.push(args);
      const first = Number(args.firstFrame);
      const end = Number(args.endExclusive);
      const lines: string[] = [];
      for (let f = first; f < end; f++) {
        lines.push(
          `PI3D_FRAME_VERIFIED ${JSON.stringify({
            frame: f,
            path: `frame_${String(f + 1).padStart(4, '0')}.png`,
            bytes: 4096,
            sha256: 'b'.repeat(64),
          })}`,
        );
      }
      lines.push(
        `PI3D_STATS ${JSON.stringify({ loadSec: 0.4, framesRendered: end - first, framesResumed: 0, medianFrameSec: 0.2, p95FrameSec: 0.3, peakRssBytes: 256 * 1024 * 1024, freeDiskBytes: 20 * 1024 * 1024 * 1024 })}`,
      );
      return {
        jobId: `host-chunk-${startedChunks.length}`,
        command: 'render_sequence',
        state: 'done',
        exitCode: 0,
        progress: '100%',
        elapsedMs: 100,
        output: lines.join('\n'),
        files: [],
      };
    },
  });
  const io = createWorkspaceIO(broker);
  const backend = new BlenderHostedBackend('cycles', { broker, io });

  // Mutual exclusion: frameRange + startTime must fail
  await assert.rejects(
    backend.startSequenceJob({
      scene: doc,
      width: 640,
      height: 360,
      fps: 24,
      frameRange: { firstFrame: 0, endExclusive: 6 },
      startTime: 0,
      outputDir: 'scenes/renders/study-01',
      outputMode: 'frames',
    }),
    /Cannot specify both frameRange/,
  );

  const doneView = await backend.startSequenceJob({
    scene: doc,
    width: 640,
    height: 360,
    fps: 24,
    frameRange: { firstFrame: 0, endExclusive: 6 },
    outputMode: 'frames',
    shotId: 'study-01',
    outputDir: 'scenes/renders/study-01',
    maxFramesPerChunk: 3, // force 2 chunks: [0,3) and [3,6)
    waitMs: 5000,
  });

  assert.equal(doneView.state, 'done');
  assert.equal(startedChunks.length, 2);
  assert.equal(startedChunks[0]?.firstFrame, 0);
  assert.equal(startedChunks[0]?.endExclusive, 3);
  assert.equal(startedChunks[1]?.firstFrame, 3);
  assert.equal(startedChunks[1]?.endExclusive, 6);
  assert.equal(startedChunks[0]?.outputMode, 'frames');
  assert.equal(doneView.framesManifestPath, 'scenes/renders/study-01/manifest.json');
  assert.ok(doneView.manifestSha256 && /^[0-9a-f]{64}$/.test(doneView.manifestSha256));

  const manifestRaw = JSON.parse(files.get('scenes/renders/study-01/manifest.json')!);
  const validatedM = validateFrameSequenceManifest(manifestRaw);
  assert.equal(validatedM.ok, true);
  const framesRaw = JSON.parse(files.get('scenes/renders/study-01/frames.json')!);
  const validatedI = validateFrameSequenceIndex(framesRaw, { firstFrame: 0, endExclusive: 6 });
  assert.equal(validatedI.ok, true);

  // 2. T04: Cancel during chunk 2 stops further dispatch, cancels child, and never publishes complete manifest
  let chunkCall = 0;
  const cancelledIds: string[] = [];
  const cancelMock = createMockBroker({
    toolchainStatus: { toolchain: 'blender', state: 'ready', version: '5.3.1', missing: [] },
    onJobStart: (input) => {
      chunkCall++;
      const args = (input.args ?? {}) as Record<string, unknown>;
      const first = Number(args.firstFrame);
      const end = Number(args.endExclusive);
      if (chunkCall === 1) {
        const lines = Array.from({ length: end - first }, (_, i) =>
          `PI3D_FRAME_VERIFIED ${JSON.stringify({ frame: first + i, path: `frame_${String(first + i + 1).padStart(4, '0')}.png`, bytes: 2048, sha256: 'c'.repeat(64) })}`,
        );
        return { jobId: 'child-1', command: 'render_sequence', state: 'done', exitCode: 0, progress: '100%', elapsedMs: 50, output: lines.join('\n') };
      }
      return { jobId: `child-${chunkCall}`, command: 'render_sequence', state: 'running', exitCode: null, progress: '10%', elapsedMs: 10, output: '' };
    },
    onJobCancel: (id) => {
      cancelledIds.push(id);
      return { jobId: id, command: 'render_sequence', state: 'cancelled', exitCode: null, progress: null, elapsedMs: 20, output: '' };
    },
  });
  const cancelBackend = new BlenderHostedBackend('cycles', {
    broker: cancelMock.broker,
    io: createWorkspaceIO(cancelMock.broker),
  });
  const runningView = await cancelBackend.startSequenceJob({
    scene: doc,
    width: 640,
    height: 360,
    fps: 24,
    frameRange: { firstFrame: 0, endExclusive: 9 },
    outputMode: 'frames',
    outputDir: 'scenes/renders/cancel-test',
    maxFramesPerChunk: 3, // 3 chunks
    waitMs: 500,
  });
  assert.equal(runningView.state, 'running');
  assert.equal(runningView.framesManifestPath, undefined);
  const cancelledView = await cancelBackend.cancelJob(runningView.jobId);
  assert.equal(cancelledView.state, 'cancelled');
  assert.deepEqual(cancelledIds, ['child-2']);
  assert.equal(chunkCall, 2, 'Chunk 3 must never be dispatched after cancel');
  assert.equal(cancelMock.files.has('scenes/renders/cancel-test/manifest.json'), false);

  // 3. T04: Restart recovery (fresh orchestrator reads persisted state from broker & resumes chunk 2)
  let restartPhase = 0;
  const restartMock = createMockBroker({
    toolchainStatus: { toolchain: 'blender', state: 'ready', version: '5.3.1', missing: [] },
    onJobStart: (input) => {
      restartPhase++;
      const args = (input.args ?? {}) as Record<string, unknown>;
      const first = Number(args.firstFrame);
      const end = Number(args.endExclusive);
      if (restartPhase === 2) {
        return { jobId: 'lost-after-restart', command: 'render_sequence', state: 'running', exitCode: null, progress: '20%', elapsedMs: 10, output: '' };
      }
      const lines = Array.from({ length: end - first }, (_, i) =>
        `PI3D_FRAME_VERIFIED ${JSON.stringify({ frame: first + i, path: `frame_${String(first + i + 1).padStart(4, '0')}.png`, bytes: 2048, sha256: 'd'.repeat(64) })}`,
      );
      return { jobId: `restart-child-${restartPhase}`, command: 'render_sequence', state: 'done', exitCode: 0, progress: '100%', elapsedMs: 50, output: lines.join('\n') };
    },
    onJobStatus: () => {
      throw new Error('job_not_found after restart');
    },
  });
  const restartIo = createWorkspaceIO(restartMock.broker);
  const orchA = new SequenceJobOrchestrator({ broker: restartMock.broker, io: restartIo });
  const initial = await orchA.start({
    backend: 'blender-cycles',
    engine: 'cycles',
    scene: doc,
    shotId: 'restart-01',
    frameRange: { firstFrame: 0, endExclusive: 6 },
    fps: 24,
    width: 640,
    height: 360,
    outputDir: 'scenes/renders/restart-01',
    samples: 16,
    denoise: true,
    device: 'cpu',
    transparent: false,
    resume: false,
    maxFramesPerChunk: 3,
    waitMs: 500,
  });
  assert.equal(initial.state, 'running');
  // Simulate full process restart: brand new orchestrator instance with empty in-memory maps
  const orchB = new SequenceJobOrchestrator({ broker: restartMock.broker, io: restartIo });
  const recovered = await orchB.getStatus(initial.jobId, 5000);
  assert.equal(recovered.state, 'done');
  assert.equal(recovered.framesManifestPath, 'scenes/renders/restart-01/manifest.json');

  // 4. T04: Insufficient disk budget pauses parent job before publishing manifest
  const budgetMock = createMockBroker({
    toolchainStatus: { toolchain: 'blender', state: 'ready', version: '5.3.1', missing: [] },
    onJobStart: (input) => {
      const args = (input.args ?? {}) as Record<string, unknown>;
      const first = Number(args.firstFrame);
      const end = Number(args.endExclusive);
      const lines = [
        ...Array.from({ length: end - first }, (_, i) =>
          `PI3D_FRAME_VERIFIED ${JSON.stringify({ frame: first + i, path: `frame_${String(first + i + 1).padStart(4, '0')}.png`, bytes: 2048, sha256: 'e'.repeat(64) })}`,
        ),
        `PI3D_STATS ${JSON.stringify({ loadSec: 0.2, framesRendered: end - first, framesResumed: 0, medianFrameSec: 0.1, p95FrameSec: 0.1, peakRssBytes: 100_000_000, freeDiskBytes: 1024 })}`,
      ];
      return { jobId: 'budget-child-1', command: 'render_sequence', state: 'done', exitCode: 0, progress: '100%', elapsedMs: 50, output: lines.join('\n') };
    },
  });
  const budgetBackend = new BlenderHostedBackend('cycles', {
    broker: budgetMock.broker,
    io: createWorkspaceIO(budgetMock.broker),
  });
  const pausedView = await budgetBackend.startSequenceJob({
    scene: doc,
    width: 640,
    height: 360,
    fps: 24,
    frameRange: { firstFrame: 0, endExclusive: 6 },
    outputMode: 'frames',
    outputDir: 'scenes/renders/budget-01',
    maxFramesPerChunk: 3,
    budget: { minFreeDiskBytes: 100 * 1024 * 1024 },
    waitMs: 5000,
  });
  assert.equal(pausedView.parentState, 'paused_budget');
  assert.equal(pausedView.framesManifestPath, undefined);
  assert.equal(budgetMock.files.has('scenes/renders/budget-01/manifest.json'), false);
});

test('T09: export_blend animation baking uses delta chunks <= 4 MiB, protects overwrite by default, and reports unsupported features honestly', async () => {
  const doc = normalizeScene({
    title: 'Study Bake Shot',
    render: {
      backend: 'blender-cycles',
      dof: { enabled: true, focusDistance: 2.8, fstop: 2.8 },
      stopMotion: { enabled: true, stepFrames: 2 },
    },
    camera: { position: [0, 1.5, 4.5], target: [0, 0.9, 0], fov: 38 },
    objects: [
      { id: 'desk', type: 'box', position: [0, 0.4, 0], geometry: { width: 2.4, height: 0.8, depth: 1.2 } },
      { id: 'brush', type: 'cylinder', position: [0.2, 0.85, 0.1], geometry: { radiusTop: 0.015, radiusBottom: 0.02, height: 0.3 } },
      { id: 'screen-proxy', type: 'displaySurface', position: [-0.8, 1.1, -0.3] },
    ],
    constraints: [{ id: 'look-brush', type: 'lookAt', sourceId: 'desk', targetId: 'brush' }],
    interactions: [{ id: 'click-lamp', label: 'Toggle', triggerId: 'desk', actions: [{ targetId: 'desk', visible: false }] }],
    timeline: {
      duration: 8,
      fps: 24,
      tracks: [
        {
          id: 'cam-pos',
          targetId: '__camera__',
          property: 'cameraPosition',
          easing: 'easeInOut',
          keyframes: [
            { time: 0, value: [0, 1.5, 4.5] },
            { time: 8, value: [0.1, 1.25, 2.1] },
          ],
        },
        {
          id: 'cam-focus',
          targetId: '__camera__',
          property: 'cameraFocusDistance',
          easing: 'easeInOut',
          keyframes: [
            { time: 0, value: 4.8 },
            { time: 8, value: 1.95 },
          ],
        },
      ],
    },
  });

  // Compatibility analyzer must NEVER claim completeExport=true when displaySurface/constraints/interactions/stopMotion exist
  const report = analyzeBlendExportCompatibility(doc, {
    bakedAnimation: true,
    fps: 24,
    firstFrame: 0,
    endExclusive: 192,
  });
  assert.equal(report.bakedAnimation, true);
  assert.equal(report.bakedFrames, 192);
  assert.equal(report.completeExport, false);
  assert.ok(report.bakedChannels.includes('camera.dof.focus_distance'));
  assert.ok(report.bakedConstraints.some((c) => c.id === 'look-brush' && c.kind === 'lookAt'));
  assert.ok(report.unsupportedItems.some((u) => u.category === 'object' && u.id === 'screen-proxy'));
  assert.ok(report.unsupportedItems.some((u) => u.category === 'interaction' && u.id === 'click-lamp'));
  assert.ok(report.unsupportedItems.some((u) => u.category === 'render' && u.id === 'render.stopMotion'));

  // Dispatches static scene + delta chunk (strictly <= 4 MiB) + overwrite=false + reportOutput
  const mock = createMockBroker({
    toolchainStatus: { toolchain: 'blender', state: 'ready', version: '5.3.1', missing: [] },
    onJobStart: (input) => {
      const args = (input.args ?? {}) as Record<string, unknown>;
      return {
        jobId: 'bake-job-1',
        command: String(input.command),
        state: 'done',
        exitCode: 0,
        progress: 'export_blend saved (100%)',
        elapsedMs: 120,
        output: 'PI3D_OUTPUT_FILE scenes/study-bake.blend',
        files: [String(args.output), ...(args.reportOutput ? [String(args.reportOutput)] : [])],
      };
    },
  });
  const backend = new BlenderHostedBackend('cycles', {
    broker: mock.broker,
    io: createWorkspaceIO(mock.broker),
  });
  const view = await backend.startExportBlendJob({
    scene: doc,
    time: 0,
    outputPath: 'scenes/study-bake.blend',
    bakeAnimation: true,
    fps: 24,
    frameRange: { firstFrame: 0, endExclusive: 192 },
    width: 1920,
    height: 1080,
    packResources: true,
  });
  assert.equal(view.state, 'done');
  assert.equal(view.exportReport?.completeExport, false);
  assert.equal(view.exportReport?.bakedFrames, 192);

  const startCall = mock.calls.find((c) => c.method === 'jobs.start');
  assert.ok(startCall);
  const startArgs = ((startCall!.input as Record<string, unknown>).args ?? {}) as Record<string, unknown>;
  assert.equal(startArgs.bakeAnimation, true);
  assert.equal(startArgs.overwrite, false);
  assert.equal(startArgs.firstFrame, 0);
  assert.equal(startArgs.endExclusive, 192);
  assert.equal(startArgs.fps, 24);
  assert.equal(startArgs.reportOutput, 'scenes/study-bake.blend.report.json');
  assert.ok(typeof startArgs.chunk === 'string' && startArgs.chunk.includes('_pi3d_render_chunk_bake_'));
  const chunkJson = mock.files.get(String(startArgs.chunk));
  assert.ok(chunkJson && Buffer.byteLength(chunkJson, 'utf8') < MAX_CHUNK_JSON_BYTES);
});

test('T10: deterministic instancing (5 prototypes x 1000 instances), partition culling, and LOD hysteresis', () => {
  const protos = Array.from({ length: 5 }, (_, i) => ({
    id: `courtyard-proto-${i + 1}`,
    type: (i % 2 === 0 ? 'cylinder' : 'box') as 'cylinder' | 'box',
    geometry: i % 2 === 0 ? { radiusTop: 0.08, radiusBottom: 0.1, height: 2.2, segments: 24 } : { width: 0.35, height: 0.08, depth: 0.45 },
    material: { color: '#4d7c52', roughness: 0.6 },
    weight: 1,
    boundingRadius: 1.1,
    lods: [
      { minScreenFraction: 0.12, hysteresis: 0.02, geometry: { radiusTop: 0.08, radiusBottom: 0.1, height: 2.2, segments: 24 } },
      { minScreenFraction: 0.04, hysteresis: 0.015, geometry: { radiusTop: 0.08, radiusBottom: 0.1, height: 2.2, segments: 8 } },
      { minScreenFraction: 0.0, geometry: { radiusTop: 0.08, radiusBottom: 0.1, height: 2.2, segments: 4 } },
    ],
  }));

  const scene = normalizeScene({
    title: 'Courtyard Instancing',
    partitions: [
      { id: 'near-court', bounds: { min: [-12, 0, -12], max: [12, 6, 12] }, maxDistance: 25 },
      { id: 'far-hill', bounds: { min: [80, 0, 80], max: [120, 12, 120] }, maxDistance: 30 },
    ],
    instanceGroups: [
      {
        id: 'bamboo-1000',
        partitionId: 'near-court',
        prototypes: protos,
        scatter: {
          mode: 'poisson',
          count: 1000,
          seed: 20270102,
          bounds: { min: [-10, 0, -10], max: [10, 0, 10] },
          alignY: 0,
          rotationRange: { min: [-0.05, 0, -0.05], max: [0.05, Math.PI * 2, 0.05] },
          scaleRange: [0.85, 1.25],
        },
      },
    ],
    assetManifest: [
      { assetPath: 'assets/bamboo-stalk.glb', scale: 1.0, source: 'original', license: 'CC0', sha256: 'a'.repeat(64) },
    ],
  });

  assert.equal(scene.instanceGroups?.length, 1);
  assert.equal(scene.partitions?.length, 2);
  assert.equal(scene.assetManifest?.length, 1);

  // Determinism: identical seed produces bit-for-bit identical 1000-instance transform table
  const runA = expandInstanceGroup(scene.instanceGroups![0]!);
  const runB = expandInstanceGroup(scene.instanceGroups![0]!);
  assert.equal(runA.length, 1000);
  assert.deepEqual(runA, runB);
  const usedProtos = new Set(runA.map((r) => r.prototypeIndex));
  assert.equal(usedProtos.size, 5, 'all 5 prototypes must be represented across 1000 instances');

  // Verify Mulberry32 deterministic sequence
  const rng1 = createMulberry32(20270102);
  const rng2 = createMulberry32(20270102);
  for (let i = 0; i < 32; i++) assert.equal(rng1(), rng2());

  // Partition culling: camera at [0, 2, 18] sees near-court, culls far-hill
  const vis = evaluatePartitionVisibility(scene.partitions, [0, 2, 18]);
  assert.deepEqual(vis.activePartitionIds, ['near-court']);
  assert.deepEqual(vis.culledPartitionIds, ['far-hill']);

  // Partition boundary parity: maxDistance=0 is interior-only (active inside AABB, culled outside), negative sanitizes to unset
  const edgePartsScene = normalizeScene({
    partitions: [
      { id: 'interior-only', bounds: { min: [-2, -2, -2], max: [2, 2, 2] }, maxDistance: 0 },
      { id: 'neg-sanitized', bounds: { min: [50, 0, 50], max: [52, 2, 52] }, maxDistance: -5 },
    ],
  });
  assert.equal(edgePartsScene.partitions?.[0]?.maxDistance, 0);
  assert.equal(edgePartsScene.partitions?.[1]?.maxDistance, undefined);
  const visOutside = evaluatePartitionVisibility(edgePartsScene.partitions, [0, 0, 5]);
  assert.deepEqual(visOutside.activePartitionIds, ['neg-sanitized']);
  assert.deepEqual(visOutside.culledPartitionIds, ['interior-only']);
  const visInside = evaluatePartitionVisibility(edgePartsScene.partitions, [0, 0, 0]);
  assert.deepEqual(visInside.activePartitionIds, ['interior-only', 'neg-sanitized']);
  assert.deepEqual(visInside.culledPartitionIds, []);

  // LOD hysteresis prevents rapid oscillation across 0.12 boundary
  const lods = protos[0]!.lods!;
  const nearFrac = computeProjectedScreenFraction([0, 0, 0], 1.1, [0, 0, 10], 45);
  assert.equal(selectLodTierIndex(lods, nearFrac, null), 0);
  // Just below 0.12 (0.11) stays at LOD 0 because previous=0 and hysteresis=0.02 (downgrade threshold = 0.10)
  assert.equal(selectLodTierIndex(lods, 0.11, 0), 0);
  // Drops to LOD 1 once below 0.10
  assert.equal(selectLodTierIndex(lods, 0.095, 0), 1);
  // Moving back to 0.13 stays at LOD 1 because previous=1 (upgrade threshold = 0.14)
  assert.equal(selectLodTierIndex(lods, 0.13, 1), 1);
  // Upgrades back to LOD 0 once >= 0.14
  assert.equal(selectLodTierIndex(lods, 0.145, 1), 0);
});

test('T11: continuous simulation caches isolate camera changes, selectively invalidate on wind speed change, and match across chunks', async () => {
  const makeScene = (windSpeed: number, camZ: number) =>
    normalizeScene({
      title: 'Bamboo Wind & Fountain',
      camera: { position: [0, 2.2, camZ], target: [0, 1.0, 0], fov: 42 },
      objects: [
        { id: 'pond', type: 'plane', position: [0, 0, 0], geometry: { width: 8, height: 8 } },
        { id: 'hero-stalk', type: 'cylinder', position: [-1.5, 1.2, 0], geometry: { radiusTop: 0.05, radiusBottom: 0.07, height: 2.4 } },
      ],
      instanceGroups: [
        {
          id: 'bamboo-grove',
          prototypes: [{ id: 'stalk', type: 'cylinder', geometry: { radiusTop: 0.04, radiusBottom: 0.06, height: 2.4 } }],
          scatter: { mode: 'grid', count: 16, seed: 77, grid: { cols: 4, rows: 4, spacingX: 0.8, spacingZ: 0.8 } },
        },
      ],
      simulations: [
        {
          id: 'bamboo-wind',
          kind: 'wind',
          targetIds: ['hero-stalk', 'bamboo-grove'],
          direction: [1, 0, 0.2],
          speed: windSpeed,
          gustStrength: 0.5,
          seed: 501,
        },
        {
          id: 'court-fountain',
          kind: 'fountain',
          origin: [1.2, 0.6, 0],
          velocity: [0, 4.5, 0],
          emitRate: 48,
          maxParticles: 64,
          waterLevel: 0,
          seed: 601,
        },
        {
          id: 'pond-ripples',
          kind: 'water',
          targetId: 'pond',
          waterLevel: 0,
          waveAmplitude: 0.04,
          waveFrequency: 1.5,
          windSpeed: 1.8,
          windDirection: [1, 0, 0],
          seed: 701,
        },
      ],
      timeline: { duration: 4, fps: 24, tracks: [] },
    });

  const sceneBase = makeScene(4.0, 6.0);
  const sceneCamMoved = makeScene(4.0, 9.5);
  const sceneWindFaster = makeScene(9.0, 6.0);

  // 1. Pure SHA-256 implementation matches node:crypto format (64 lowercase hex)
  const keyBase = computeSimulationCacheKey(sceneBase.simulations![0]!, sceneBase, 24, 96);
  assert.match(keyBase, /^[0-9a-f]{64}$/);
  assert.equal(keyBase.length, createHash('sha256').update('x').digest('hex').length);

  // 2. Camera move MUST NOT change ANY simulation cache key -> 100% cache hit
  const bakedBase = resolveSceneSimulations(sceneBase, 24, 96);
  assert.equal(bakedBase.perSimulation['bamboo-wind']?.status, 'recomputed');
  assert.equal(bakedBase.perSimulation['court-fountain']?.status, 'recomputed');
  assert.equal(bakedBase.perSimulation['pond-ripples']?.status, 'recomputed');

  const resolvedCamMoved = resolveSceneSimulations(sceneCamMoved, 24, 96, bakedBase.doc.simulations);
  assert.equal(resolvedCamMoved.perSimulation['bamboo-wind']?.status, 'hit');
  assert.equal(resolvedCamMoved.perSimulation['court-fountain']?.status, 'hit');
  assert.equal(resolvedCamMoved.perSimulation['pond-ripples']?.status, 'hit');
  assert.equal(resolvedCamMoved.combinedDigest, bakedBase.combinedDigest);

  // 3. Changing bamboo wind speed invalidates ONLY bamboo-wind; fountain & pond-ripples remain 100% cache hit
  const resolvedWindFaster = resolveSceneSimulations(sceneWindFaster, 24, 96, bakedBase.doc.simulations);
  assert.equal(resolvedWindFaster.perSimulation['bamboo-wind']?.status, 'recomputed');
  assert.equal(resolvedWindFaster.perSimulation['court-fountain']?.status, 'hit');
  assert.equal(resolvedWindFaster.perSimulation['pond-ripples']?.status, 'hit');
  assert.notEqual(resolvedWindFaster.combinedDigest, bakedBase.combinedDigest);

  // 4. Determinism & continuity: full 96-frame bake has non-zero continuous motion and identical frame digests on re-bake
  const rebakeWind = bakeSingleSimulation(sceneBase.simulations![0]!, sceneBase, 24, 96);
  assert.equal(rebakeWind.frames.length, 96);
  assert.deepEqual(
    rebakeWind.frames.map((f) => f.stateDigest),
    bakedBase.doc.simulations['bamboo-wind']!.frames.map((f) => f.stateDigest),
  );
  // Check frame 31 -> 32 boundary continuity (no sudden reset to 0)
  const b31 = rebakeWind.frames[31]!.windBodies!['hero-stalk']!.bendRotation;
  const b32 = rebakeWind.frames[32]!.windBodies!['hero-stalk']!.bendRotation;
  assert.ok(Math.abs(b32[2] - b31[2]) < 0.08, `Expected smooth bend delta across frame 31->32, got ${b31[2]} -> ${b32[2]}`);

  // 5. Orchestrator automatically bakes/caches simulations and passes simCache to every chunk
  const simMock = createMockBroker({
    toolchainStatus: { toolchain: 'blender', state: 'ready', version: '5.3.1', missing: [] },
    onJobStart: (input) => {
      const args = (input.args ?? {}) as Record<string, unknown>;
      assert.ok(typeof args.simCache === 'string' && args.simCache.startsWith('scenes/_sim_cache/combined_'));
      const first = Number(args.firstFrame);
      const end = Number(args.endExclusive);
      const lines = Array.from({ length: end - first }, (_, i) =>
        `PI3D_FRAME_VERIFIED ${JSON.stringify({ frame: first + i, path: `frame_${String(first + i + 1).padStart(4, '0')}.png`, bytes: 1024, sha256: 'c'.repeat(64) })}`,
      );
      return { jobId: `sim-chunk-${first}`, command: 'render_sequence', state: 'done', exitCode: 0, progress: '100%', elapsedMs: 10, output: lines.join('\n') };
    },
  });
  const simBackend = new BlenderHostedBackend('cycles', {
    broker: simMock.broker,
    io: createWorkspaceIO(simMock.broker),
  });
  const seqRun = await simBackend.startSequenceJob({
    scene: sceneBase,
    width: 640,
    height: 360,
    fps: 24,
    frameRange: { firstFrame: 0, endExclusive: 96 },
    outputMode: 'frames',
    outputDir: 'scenes/renders/sim-test',
    maxFramesPerChunk: 32,
    waitMs: 5000,
  });
  assert.equal(seqRun.state, 'done');
  assert.equal(seqRun.chunks?.length, 3);
  const seqCalls = simMock.calls.filter((c) => c.method === 'jobs.start');
  assert.equal(seqCalls.length, 3);
  const simCachesPassed = new Set(seqCalls.map((c) => ((c.input as Record<string, unknown>).args as Record<string, unknown>).simCache));
  assert.equal(simCachesPassed.size, 1, 'all 3 chunks must sample the exact same pre-baked continuous simulation cache');
});

test('P1 hardening: multi-chunk export_blend, runtime PI3D_EXPORT_REPORT parsing, frame simCache, unbaked sim/LOD reporting, and seed=0 determinism', async () => {
  // 1. export-blend-report audits fountain simulations, dynamic instanceGroups LOD, and snapshot clipTracks
  const complexScene = normalizeScene({
    title: 'P1 Hardening Audit',
    objects: [
      { id: 'hero', type: 'glb', position: [0, 0, 0], geometry: { assetPath: 'assets/hero.glb' }, glbAnimation: { clip: 'Wave', enabled: true } },
    ],
    instanceGroups: [
      {
        id: 'bamboo',
        partitionId: 'court',
        prototypes: [{ id: 'p1', type: 'cylinder', geometry: { radius: 0.05, height: 2 }, material: { color: '#4d7c0f', map: 'textures/bark.png' }, lods: [{ minScreenFraction: 0.1 }, { minScreenFraction: 0 }] }],
        scatter: { mode: 'poisson', count: 10, seed: 0, bounds: { min: [-2, 0, -2], max: [2, 0, 2] } },
      },
    ],
    simulations: [
      { id: 'fountain-1', kind: 'fountain', origin: [0, 0.5, 0], velocity: [0, 3, 0], seed: 1 },
      { id: 'wind-1', kind: 'wind', targetIds: ['bamboo'], direction: [1, 0, 0], speed: 5, seed: 2 },
    ],
    timeline: {
      duration: 2,
      fps: 24,
      tracks: [],
      clipTracks: [{ id: 'ct-wave', objectId: 'hero', clip: 'Wave', startTime: 0, duration: 2 }],
    },
  });

  const repBaked = analyzeBlendExportCompatibility(complexScene, { bakedAnimation: true, fps: 24, firstFrame: 0, endExclusive: 48 });
  assert.equal(repBaked.completeExport, false);
  assert.ok(repBaked.unsupportedItems.some((u) => u.category === 'simulation' && u.id === 'fountain-1'));
  assert.ok(repBaked.unsupportedItems.some((u) => u.category === 'simulation' && u.id === 'wind-1'));
  assert.ok(repBaked.unsupportedItems.some((u) => u.category === 'object' && u.id === 'bamboo'));

  const repSnap = analyzeBlendExportCompatibility(complexScene, { bakedAnimation: false, fps: 24, firstFrame: 0, endExclusive: 1 });
  assert.equal(repSnap.completeExport, false);
  assert.ok(repSnap.unsupportedItems.some((u) => u.category === 'track' && u.id === 'ct-wave'));
  assert.ok(repSnap.unsupportedItems.some((u) => u.category === 'track' && u.id === 'hero.glbAnimation'));

  // 2. seed=0 determinism (must NOT alias seed=42)
  const grp0 = complexScene.instanceGroups![0]!;
  const grp42 = { ...grp0, scatter: { ...grp0.scatter!, seed: 42 } };
  const exp0 = expandInstanceGroup(grp0);
  const exp42 = expandInstanceGroup(grp42);
  assert.notDeepEqual(exp0[0]?.position, exp42[0]?.position);

  // 3. Multi-chunk export_blend covers ALL frames without silent truncation & merges runtime PI3D_EXPORT_REPORT
  const multiScene = normalizeScene({
    title: 'Multi-Chunk Export',
    objects: Array.from({ length: 12 }, (_, i) => ({
      id: `o${i}`,
      type: 'box',
      position: [i, 0, 0],
      material: { color: '#ffffff', map: 'textures/missing.png' },
    })),
    timeline: {
      duration: 2,
      fps: 24,
      tracks: Array.from({ length: 12 }, (_, i) => ({
        id: `tr${i}`,
        targetId: `o${i}`,
        property: 'position',
        keyframes: [
          { time: 0, value: [i, 0, 0] },
          { time: 2, value: [i, 4, 0] },
        ],
      })),
    },
  });
  const runtimeReportJson = JSON.stringify({
    schema: 'pi3d-blend-export-report/v1',
    bakedAnimation: true,
    fps: 24,
    firstFrame: 0,
    endExclusive: 48,
    bakedFrames: 48,
    bakedChannels: ['objects.location'],
    bakedConstraints: [],
    unsupportedItems: [],
    missingAssets: ['textures/missing.png'],
    packedImages: 0,
    completeExport: false,
  });
  assert.equal(parseBridgeExportReport(`PI3D_EXPORT_REPORT ${runtimeReportJson}`)?.completeExport, false);

  const mock = createMockBroker({
    toolchainStatus: { toolchain: 'blender', state: 'ready', version: '5.3.1', missing: [] },
    onJobStart: (input) => {
      const cmd = String(input.command);
      return {
        jobId: `job-${cmd}`,
        command: cmd,
        state: 'done',
        exitCode: 0,
        progress: '100%',
        elapsedMs: 10,
        output: cmd === 'export_blend' ? `PI3D_EXPORT_REPORT ${runtimeReportJson}\nPI3D_OUTPUT_FILE scenes/multi.blend\n` : '',
        files: cmd === 'export_blend' ? ['scenes/multi.blend'] : [],
      };
    },
    onJobStatus: (jobId) => ({
      jobId,
      command: 'export_blend',
      state: 'done',
      exitCode: 0,
      progress: '100%',
      elapsedMs: 20,
      output: `PI3D_EXPORT_REPORT ${runtimeReportJson}\n`,
    }),
  });
  const backend = new BlenderHostedBackend('cycles', { broker: mock.broker, io: createWorkspaceIO(mock.broker) });
  const expView = await backend.startExportBlendJob({
    scene: multiScene,
    time: 0,
    outputPath: 'scenes/multi.blend',
    bakeAnimation: true,
    fps: 24,
    frameRange: { firstFrame: 0, endExclusive: 48 },
    maxChunkBytes: 18_000,
    waitMs: 5000,
  });
  const expCallArgs = (mock.calls.find((c) => c.method === 'jobs.start')?.input as Record<string, unknown>).args as Record<string, unknown>;
  const chunks = expCallArgs.chunks as string[];
  assert.ok(Array.isArray(chunks) && chunks.length >= 2, `Expected >=2 chunks, got ${JSON.stringify(chunks)}`);
  let covered = 0;
  for (const cp of chunks) {
    const cdoc = JSON.parse(mock.files.get(cp)!) as { firstFrame: number; endExclusive: number };
    covered += cdoc.endExclusive - cdoc.firstFrame;
  }
  assert.equal(covered, 48, 'All 48 frames must be covered across multi-chunk export_blend');
  assert.equal(expView.exportReport?.completeExport, false);
  assert.deepEqual(expView.exportReport?.missingAssets, ['textures/missing.png']);

  const polledView = await backend.getJobStatus('job-export_blend', 0);
  assert.equal(polledView.exportReport?.completeExport, false);
  assert.deepEqual(polledView.exportReport?.missingAssets, ['textures/missing.png']);

  // 4. startFrameJob resolves and passes simCache when scene has simulations
  mock.calls.length = 0;
  await backend.startFrameJob({ scene: complexScene, width: 320, height: 180, times: [0.5] });
  const frameArgs = (mock.calls.find((c) => c.method === 'jobs.start')?.input as Record<string, unknown>).args as Record<string, unknown>;
  assert.ok(typeof frameArgs.simCache === 'string' && frameArgs.simCache.startsWith('scenes/_sim_cache/combined_'));
});
