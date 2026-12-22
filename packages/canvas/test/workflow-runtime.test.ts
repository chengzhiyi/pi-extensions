import assert from 'node:assert/strict';
import test from 'node:test';
import type { HostedBroker, HostedRuntimeContext } from '@chengzhiyi/pi-web-protocol';
import { createRuntime } from '../src/runtime/index.ts';

const HASH_V1 = '1'.repeat(64);
const HASH_V2 = '2'.repeat(64);
const HASH_OUT = '9'.repeat(64);

function makeStubBroker(options: {
  assetsRef: { current: Array<{ assetId: string; path: string; sha256: string; bytes: number; category: string; mime: string; title: string; origin: { kind: 'local'; ownerNode: 'local'; sourceUri: null }; updatedAt: number }> };
}) {
  let state: { revision: number; schema: number; value: unknown } | null = null;
  const dispatched: unknown[] = [];
  let jobState: 'running' | 'done' = 'running';

  const broker = {
    async call(method: string, input?: Record<string, unknown>) {
      if (method === 'state.read') return state;
      if (method === 'state.compareAndSwap') {
        state = { revision: (state?.revision ?? 0) + 1, schema: 1, value: input?.value };
        return state;
      }
      if (method === 'assets.list') {
        return { schema: 'pi-assets/v1', workspaceId: 'ws-1', updatedAt: Date.now(), assets: options.assetsRef.current, snapshots: [] };
      }
      if (method === 'assets.snapshot') {
        return { snapshotId: 'snap_test1', createdAt: Date.now(), note: String(input?.note ?? ''), entries: {} };
      }
      if (method === 'assets.rollback') {
        return { snapshotId: String(input?.snapshotId ?? ''), restored: ['episodes/ep01/01-beat.md'], skipped: [] };
      }
      if (method === 'peers.list') {
        return { peers: [{ nodeId: 'local', name: 'Laptop', online: true, local: true, tags: ['local'] }, { nodeId: 'peer-mini', name: 'Mac mini', online: true, tags: ['gpu'] }] };
      }
      if (method === 'jobs.dispatch') {
        dispatched.push(input);
        return { jobId: 'wfjob_123', pluginId: input?.pluginId, action: input?.action, targetNode: input?.targetNode ?? 'local', state: 'running', progress: '10%', startedAt: Date.now(), endedAt: null };
      }
      if (method === 'jobs.status') {
        return {
          jobId: input?.jobId,
          pluginId: '@chengzhiyi/pi-video',
          action: 'video_render_scene3d',
          targetNode: 'local',
          state: jobState,
          progress: jobState === 'done' ? 'Done' : '50%',
          startedAt: Date.now(),
          endedAt: jobState === 'done' ? Date.now() : null,
          ...(jobState === 'done' ? { outputAssets: [{ path: 'renders/ep01/scene-main.mp4', sha256: HASH_OUT, bytes: 2048 }] } : {}),
        };
      }
      if (method === 'jobs.cancel') {
        return { jobId: input?.jobId, pluginId: '@chengzhiyi/pi-video', action: 'video_render_scene3d', targetNode: 'local', state: 'cancelled', progress: 'Cancelled', startedAt: Date.now(), endedAt: Date.now() };
      }
      throw new Error(`Unexpected broker call: ${method}`);
    },
  } as unknown as HostedBroker;

  return { broker, dispatched, setJobDone: () => { jobState = 'done'; } };
}

test('pi-canvas runtime supports assets_list, assets_sync_stale, snapshots, peers, and workflow_dispatch_job lifecycle', async () => {
  const assetsRef = {
    current: [
      { assetId: 'a-script', path: 'episodes/ep01/01-beat.md', sha256: HASH_V1, bytes: 100, category: 'document', mime: 'text/markdown', title: '01-beat.md', origin: { kind: 'local' as const, ownerNode: 'local' as const, sourceUri: null }, updatedAt: 1 },
      { assetId: 'a-render', path: 'renders/ep01/scene-main.mp4', sha256: HASH_V1, bytes: 1000, category: 'video', mime: 'video/mp4', title: 'scene-main.mp4', origin: { kind: 'local' as const, ownerNode: 'local' as const, sourceUri: null }, updatedAt: 1 },
    ],
  };
  const { broker, dispatched, setJobDone } = makeStubBroker({ assetsRef });
  const ctx: HostedRuntimeContext = { pluginId: '@chengzhiyi/pi-canvas', version: '0.1.0', generation: 1, broker };
  const rt = await createRuntime(ctx);
  const scope = { cwd: '/tmp/ws', workspaceId: 'ws-1', sessionId: 's-1' };
  const callAction = (action: string, input: Record<string, unknown> = {}) =>
    rt.invoke({ requestId: `req-${Math.random()}`, generation: 1, scope, kind: 'action', action, input }) as Promise<Record<string, unknown>>;

  // Create story-excalidraw-3d-video workflow canvas
  const created = await callAction('new', { template: 'story-excalidraw-3d-video', title: 'EP01 Flow' });
  const canvasId = (created.canvas as { id: string }).id;

  // 1. Baseline sync initializes digests
  const sync1 = await callAction('assets_sync_stale', { canvasId });
  assert.deepEqual(sync1.staleNodeIds, []);

  // 2. Upstream script hash changes -> downstream storyboard/3d/video nodes marked stale!
  assetsRef.current[0]!.sha256 = HASH_V2;
  const sync2 = await callAction('assets_sync_stale', { canvasId });
  assert.ok((sync2.staleNodeIds as string[]).includes('node-storyboard'));

  // 3. List peers returns local + remote peer
  const peersRes = await callAction('workflow_list_peers', {});
  assert.equal((peersRes.peers as unknown[]).length, 2);

  // 4. Dispatch deterministic job on node-render-video
  const dispatchRes = await callAction('workflow_dispatch_job', { canvasId, nodeId: 'node-render-video', targetNode: 'peer-mini' });
  assert.equal((dispatchRes.job as { jobId: string }).jobId, 'wfjob_123');
  assert.equal(dispatched.length, 1);
  assert.equal((dispatched[0] as { targetNode: string }).targetNode, 'peer-mini');

  // 5. Poll job until done -> clears stale/running back to idle
  setJobDone();
  const statusRes = await callAction('workflow_job_status', { canvasId, nodeId: 'node-render-video', jobId: 'wfjob_123' });
  assert.equal((statusRes.job as { state: string }).state, 'done');
  const updatedRender = ((statusRes.canvas as { document: { nodes: Array<{ id: string; 'x-pi'?: { runState?: string; observedSha256?: string } }> } }).document.nodes).find(n => n.id === 'node-render-video');
  assert.equal(updatedRender?.['x-pi']?.runState, 'idle');
  assert.equal(updatedRender?.['x-pi']?.observedSha256, HASH_OUT);

  // 6. Snapshot & rollback proxy cleanly
  const snap = await callAction('assets_snapshot', { note: 'v1' });
  assert.equal((snap.snapshot as { snapshotId: string }).snapshotId, 'snap_test1');
  const rb = await callAction('assets_rollback', { snapshotId: 'snap_test1' });
  assert.deepEqual((rb.result as { restored: string[] }).restored, ['episodes/ep01/01-beat.md']);
});
