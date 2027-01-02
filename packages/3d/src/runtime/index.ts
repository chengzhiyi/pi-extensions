/**
 * Hosted v2 runtime entrypoint for `@chengzhiyi/pi-3d`.
 * Runs inside pi-webapp's isolated plugin worker; communicates exclusively via broker & JSON IPC.
 */
import {
  HOSTED_REVISION_RESTORE_ACTION,
  type HostedRuntime,
  type HostedRuntimeContext,
  type HostedStateRecord,
} from '@chengzhiyi/pi-web-protocol';
import { scene3dTools } from '../contract/tools.ts';
import { isRecord, Scene3DError } from '../contract/types.ts';
import { createWorkspaceIO } from './files.ts';
import {
  createHeadlessRenderBridge,
  type HeadlessRenderBridge,
  type HeadlessRenderBridgeOptions,
} from './headless-render-bridge.ts';
import { createDefaultRenderBackendRegistry, type RenderBackendRegistry } from '../render/backend.ts';
import { recordSceneRevisionAfterInvocation, restoreSceneRevision } from './revisions.ts';
import { normalizeCheckpoint, Scene3DStore, type Scene3DRenderBridge, type StoreCheckpoint } from './store.ts';

export { createHeadlessRenderBridge, type HeadlessRenderBridge, type HeadlessRenderBridgeOptions };

export interface Scene3DRuntimeOptions {
  /** Custom renderBridge; pass `null` to disable headless rendering, or omit to use the default Playwright headless bridge. */
  renderBridge?: Scene3DRenderBridge | null;
  headlessRenderOptions?: HeadlessRenderBridgeOptions;
  /** Optional custom render backend registry (defaults to Three.js WebGL2 + host-brokered Blender Cycles/EEVEE). */
  backendRegistry?: RenderBackendRegistry;
}

const STATE_KEY = 'checkpoint';
const MAX_UPLOAD_CHUNKS = 256;
const MAX_UPLOAD_CHARS = 96 * 1024 * 1024;

interface PendingUpload {
  total: number;
  parts: (string | undefined)[];
  received: number;
  chars: number;
}

export const createRuntime = (
  ctx: HostedRuntimeContext,
  options: Scene3DRuntimeOptions = {},
): HostedRuntime => {
  let disposed = false;
  let queue: Promise<unknown> = Promise.resolve();
  const uploads = new Map<string, PendingUpload>();
  const ownedHeadlessBridge: HeadlessRenderBridge | null =
    options.renderBridge === undefined ? createHeadlessRenderBridge(options.headlessRenderOptions) : null;
  const effectiveRenderBridge: Scene3DRenderBridge | undefined =
    options.renderBridge === null ? undefined : options.renderBridge ?? ownedHeadlessBridge ?? undefined;

  const guard = () => {
    if (disposed) throw new Scene3DError('Plugin disposed', 409, 'disposed');
  };

  function handleUploadChunk(input: Record<string, unknown>): { ok: true; received: number; total: number } {
    const id = typeof input.id === 'string' && /^[\w-]{1,120}$/.test(input.id) ? input.id : null;
    const index = typeof input.index === 'number' && Number.isSafeInteger(input.index) ? input.index : -1;
    const total = typeof input.total === 'number' && Number.isSafeInteger(input.total) ? input.total : -1;
    const data = typeof input.data === 'string' ? input.data : null;
    if (!id || index < 0 || total < 1 || total > MAX_UPLOAD_CHUNKS || index >= total || data === null) {
      throw new Scene3DError('Invalid upload chunk', 400, 'invalid_upload');
    }
    let entry = uploads.get(id);
    if (!entry) {
      if (uploads.size >= 8) uploads.clear();
      entry = { total, parts: new Array<string | undefined>(total), received: 0, chars: 0 };
      uploads.set(id, entry);
    }
    if (entry.total !== total) throw new Scene3DError('Upload total mismatch', 400, 'invalid_upload');
    if (entry.parts[index] === undefined) {
      entry.chars += data.length;
      if (entry.chars > MAX_UPLOAD_CHARS) {
        uploads.delete(id);
        throw new Scene3DError('Upload payload too large', 413, 'too_large');
      }
      entry.parts[index] = data;
      entry.received += 1;
    }
    return { ok: true, received: entry.received, total: entry.total };
  }

  function resolveUploadedInput(raw: Record<string, unknown>): Record<string, unknown> {
    if (typeof raw.$upload !== 'string') return raw;
    const entry = uploads.get(raw.$upload);
    uploads.delete(raw.$upload);
    if (!entry || entry.received !== entry.total) {
      throw new Scene3DError('Incomplete chunked upload', 400, 'invalid_upload');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(entry.parts.join(''));
    } catch {
      throw new Scene3DError('Corrupted chunked upload JSON', 400, 'invalid_upload');
    }
    if (!isRecord(parsed)) throw new Scene3DError('Uploaded payload must be an object', 400, 'invalid_input');
    return parsed;
  }

  return {
    describe: () => ({ tools: scene3dTools() }),
    health: () => ({ ok: !disposed, schema: 1 }),
    invoke(request) {
      const run = queue.catch(() => undefined).then(async () => {
        guard();
        if (request.generation !== ctx.generation || !request.scope.sessionId || !request.scope.workspaceId) {
          throw new Scene3DError('Stale generation or invalid scope', 409, 'stale_generation');
        }
        if (!isRecord(request.input)) {
          throw new Scene3DError('Invalid invocation input', 400, 'invalid_input');
        }

        if (request.kind === 'tool' && request.action === HOSTED_REVISION_RESTORE_ACTION) {
          throw new Scene3DError('revision_restore cannot be invoked as an agent tool', 403, 'forbidden');
        }

        if (request.kind === 'action' && request.action === 'upload') {
          return handleUploadChunk(request.input);
        }

        const resolvedInput = resolveUploadedInput(request.input);
        const io = createWorkspaceIO(ctx.broker);
        const backendRegistry =
          options.backendRegistry ??
          createDefaultRenderBackendRegistry({
            threeBridge: effectiveRenderBridge,
            blender: { broker: ctx.broker, io, guard },
          });
        const store = new Scene3DStore(io, effectiveRenderBridge, backendRegistry);

        if (request.kind === 'tool' && request.action === 'guide') {
          return store.invokeTool('guide', resolvedInput, guard, { cwd: request.scope.cwd });
        }

        const state = (await ctx.broker.call('state.read', { key: STATE_KEY })) as HostedStateRecord | null;
        if (state && (state.schema !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 1)) {
          throw new Scene3DError('Unsupported state schema or invalid revision', 409, 'invalid_storage');
        }
        const before = state ? normalizeCheckpoint(state.value) : { focusedId: null, scenes: [] };
        if (request.kind === 'action' && request.action === HOSTED_REVISION_RESTORE_ACTION) {
          const nextState = JSON.parse(JSON.stringify(before)) as StoreCheckpoint;
          const { result: restoreResult } = await restoreSceneRevision(
            ctx.broker,
            io,
            nextState.scenes,
            resolvedInput,
            guard,
          );
          guard();
          if (JSON.stringify(nextState) !== JSON.stringify(before)) {
            await ctx.broker.call('state.compareAndSwap', {
              key: STATE_KEY,
              expectedRevision: state?.revision ?? 0,
              schema: 1,
              value: nextState,
            });
          }
          return restoreResult;
        }

        store.restore(JSON.parse(JSON.stringify(before)));

        const result =
          request.kind === 'tool'
            ? await store.invokeTool(request.action, resolvedInput, guard, { cwd: request.scope.cwd })
            : request.kind === 'action'
              ? await store.invokeAction(request.action, resolvedInput, guard)
              : (() => {
                  throw new Scene3DError('Unknown invocation kind', 400, 'invalid_input');
                })();

        guard();
        const after = store.checkpoint();
        if (JSON.stringify(after) !== JSON.stringify(before)) {
          await ctx.broker.call('state.compareAndSwap', {
            key: STATE_KEY,
            expectedRevision: state?.revision ?? 0,
            schema: 1,
            value: after,
          });
        }
        if (request.kind === 'tool' || request.kind === 'action') {
          await recordSceneRevisionAfterInvocation({
            broker: ctx.broker,
            kind: request.kind,
            action: request.action,
            input: resolvedInput,
            result,
            before,
            after,
          });
        }
        return result;
      });
      queue = run;
      return run;
    },
    async dispose() {
      disposed = true;
      uploads.clear();
      await queue.catch(() => undefined);
      if (ownedHeadlessBridge) {
        await ownedHeadlessBridge.dispose().catch(() => undefined);
      }
    },
  };
};
