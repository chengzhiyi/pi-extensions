/**
 * Hosted v2 iframe handshake, MessagePort RPC, chunked uploads, and lifecycle hooks for `@chengzhiyi/pi-3d`.
 */
import {
  HOSTED_FRAME_REVISION_CHANGED,
  installHostedFrameErrorReporting,
  isHostedFrameRevisionChanged,
  type HostedFrameHandshake,
  type HostedFrameRevisionChanged,
  type HostedSafeAreaInsets,
  type HostedViewContribution,
  type HostedViewMount,
} from '@chengzhiyi/pi-web-protocol';

export type SafeAreaInsets = HostedSafeAreaInsets;

export type ExtendedHostedViewMount = HostedViewMount;

function sanitizeWorkspaceAssetBase(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed.length > 1024 || /[\x00-\x1f\\]/.test(trimmed)) return undefined;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin === window.location.origin) {
      return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export interface HostState {
  connected: boolean;
  mount: ExtendedHostedViewMount | null;
  dirty: boolean;
  busy: boolean;
  frozen: boolean;
}

export interface FrameLifecycleHooks {
  flush?: () => Promise<void> | void;
  freeze?: () => Promise<void> | void;
  restore?: () => Promise<void> | void;
  dispose?: () => Promise<void> | void;
  onMountChange?: (mount: ExtendedHostedViewMount) => void;
  onRevisionChanged?: (event: HostedFrameRevisionChanged) => Promise<void> | void;
}

function sanitizeSafeAreaInsets(raw: unknown): SafeAreaInsets | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const clampPx = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(400, Math.round(v))) : undefined;
  const top = clampPx(r.top);
  const right = clampPx(r.right);
  const bottom = clampPx(r.bottom);
  const left = clampPx(r.left);
  if (top === undefined && right === undefined && bottom === undefined && left === undefined) return undefined;
  return {
    top: top ?? 0,
    right: right ?? 0,
    bottom: bottom ?? 0,
    left: left ?? 0,
  };
}

const params = new URL(window.location.href).searchParams;
export const isHosted = !!params.get('parentOrigin');

export const hostState: HostState = {
  connected: false,
  mount: null,
  dirty: false,
  busy: false,
  frozen: false,
};

export const lifecycle: FrameLifecycleHooks = {};

const listeners = new Set<() => void>();
export function subscribeHost(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function emitHostChange() {
  for (const fn of listeners) fn();
}

let port: MessagePort | null = null;
let seq = 0;
let disposed = false;
const pending = new Map<
  string,
  {
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }
>();

function plain<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

export function hostCall<T = unknown>(method: string, input?: unknown, raw = false): Promise<T> {
  if (!port) return Promise.reject(new Error('Host MessagePort unavailable'));
  return new Promise<T>((resolve, reject) => {
    const id = `pi3d-${++seq}`;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Host ${method} timed out`));
    }, 65_000);
    pending.set(id, {
      resolve: (v) => resolve(v as T),
      reject,
      timer,
    });
    try {
      port!.postMessage({ type: 'request', id, method, input: raw ? input : plain(input) });
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

const CHUNK_CHARS = 512 * 1024;
const DIRECT_CHARS = 1536 * 1024;

export async function invokeAction<T = unknown>(name: string, input: Record<string, unknown> = {}): Promise<T> {
  const json = JSON.stringify(input);
  if (json.length <= DIRECT_CHARS && new Blob([json]).size <= DIRECT_CHARS) {
    return hostCall<T>('action', { action: name, input });
  }
  const id = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `u-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const total = Math.ceil(json.length / CHUNK_CHARS);
  for (let index = 0; index < total; index += 1) {
    await hostCall('action', {
      action: 'upload',
      input: { id, index, total, data: json.slice(index * CHUNK_CHARS, (index + 1) * CHUNK_CHARS) },
    });
  }
  return hostCall<T>('action', { action: name, input: { $upload: id } });
}

export function notifyHost(message: string, level: 'info' | 'error' = 'info'): Promise<void> {
  if (!isHosted || !port) return Promise.resolve();
  return hostCall<void>('notify', { message: String(message).slice(0, 4000), level }).catch(() => undefined);
}

export function notifyHostToggleComposer(): void {
  if (!isHosted || !port) return;
  void hostCall<void>('toggleComposer', {}).catch(() => undefined);
}

export function notifyHostPointerActivity(): void {
  if (!isHosted || !port) return;
  void hostCall<void>('pointerActivity', {}).catch(() => undefined);
}

export async function downloadBlob(blob: Blob, name: string): Promise<void> {
  if (isHosted && port && hostState.mount?.hostUi?.downloadFile) {
    await hostCall('downloadFile', { blob, name }, true);
    return;
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 15_000);
}

let statusChain: Promise<unknown> = Promise.resolve();
let lastReported = '';

export function setHostFlags(patch: Partial<Pick<HostState, 'dirty' | 'busy'>>): Promise<unknown> {
  if (patch.dirty !== undefined) hostState.dirty = patch.dirty;
  if (patch.busy !== undefined) hostState.busy = patch.busy;
  emitHostChange();
  return reportStatus();
}

export function reportStatus(): Promise<unknown> {
  if (!port) return statusChain;
  statusChain = statusChain
    .then(() => {
      const status = { dirty: hostState.dirty, busy: hostState.busy };
      const text = JSON.stringify(status);
      if (text === lastReported) return undefined;
      return hostCall('changed', status).then(() => {
        lastReported = text;
      });
    })
    .catch(() => undefined);
  return statusChain;
}

export const CONTRIBUTION: HostedViewContribution = {
  entry: {
    label: '3D Stage',
    description: {
      zh: '3D 交互舞台、动效编排与视频导出',
      en: 'Interactive 3D stage, motion & video export',
    },
    kind: 'workspace',
    category: 'design',
  },
  panels: ['workspace', 'editor'],
  artifactTools: ['scene3d_create', 'scene3d_patch'],
  toolViews: [],
  panelAlias: { prefix: 'scene3d:', kind: 'editor', title: '3D Stage' },
};

const VALID_KINDS = new Set(['controller', 'workspace', 'editor', 'tool']);

async function flush(): Promise<{ dirty: false; busy: false }> {
  await lifecycle.flush?.();
  if (hostState.dirty || hostState.busy) {
    throw new Error('3D stage edits are still syncing; try again');
  }
  await reportStatus();
  return { dirty: false, busy: false };
}

async function handleHostRequest(method: string, input: unknown): Promise<unknown> {
  if (disposed) throw new Error('Frame disposed');
  switch (method) {
    case 'describe':
      return CONTRIBUTION;
    case 'initialize': {
      if (hostState.mount) throw new Error('Already initialized');
      const m = input as ExtendedHostedViewMount;
      if (!m || !VALID_KINDS.has(m.kind) || typeof m.sessionId !== 'string') {
        throw new Error('Invalid mount payload');
      }
      const safeAreaInsets = sanitizeSafeAreaInsets(m.safeAreaInsets);
      const workspaceAssetBase = sanitizeWorkspaceAssetBase(m.workspaceAssetBase);
      const nextMount: ExtendedHostedViewMount = {
        ...m,
        locale: m.locale === 'zh' ? 'zh' : 'en',
        theme: m.theme === 'dark' ? 'dark' : 'light',
        ...(safeAreaInsets ? { safeAreaInsets } : {}),
        ...(workspaceAssetBase ? { workspaceAssetBase } : {}),
      };
      hostState.mount = nextMount;
      hostState.connected = true;
      emitHostChange();
      lifecycle.onMountChange?.(nextMount);
      await reportStatus();
      return CONTRIBUTION;
    }
    case 'update': {
      if (!hostState.mount) throw new Error('Not initialized');
      const patch = (input ?? {}) as Partial<ExtendedHostedViewMount>;
      if (patch.sessionId && patch.sessionId !== hostState.mount.sessionId) {
        throw new Error('Session cannot change');
      }
      const safeAreaInsets = sanitizeSafeAreaInsets(patch.safeAreaInsets);
      const workspaceAssetBase = sanitizeWorkspaceAssetBase(patch.workspaceAssetBase);
      const nextMount: ExtendedHostedViewMount = {
        ...hostState.mount,
        ...(patch.theme ? { theme: patch.theme } : {}),
        ...(patch.locale ? { locale: patch.locale } : {}),
        ...(typeof patch.visible === 'boolean' ? { visible: patch.visible } : {}),
        ...(typeof patch.contentId === 'string' ? { contentId: patch.contentId } : {}),
        ...(typeof patch.filePath === 'string' ? { filePath: patch.filePath } : {}),
        ...(typeof patch.title === 'string' ? { title: patch.title } : {}),
        ...(safeAreaInsets ? { safeAreaInsets } : {}),
        ...(workspaceAssetBase ? { workspaceAssetBase } : {}),
      };
      hostState.mount = nextMount;
      emitHostChange();
      lifecycle.onMountChange?.(nextMount);
      return null;
    }
    case 'flush':
      return flush();
    case HOSTED_FRAME_REVISION_CHANGED: {
      if (!hostState.mount) throw new Error('Not initialized');
      if (isHostedFrameRevisionChanged(input)) {
        if (input.forceReload) {
          await lifecycle.onRevisionChanged?.(input);
        }
      } else {
        const raw = (input ?? {}) as Record<string, unknown>;
        if (raw.forceReload !== false) {
          await lifecycle.onRevisionChanged?.({
            entityId: typeof raw.entityId === 'string' ? raw.entityId : '',
            revId: typeof raw.revId === 'string' ? raw.revId : '',
            seq: typeof raw.seq === 'number' && Number.isSafeInteger(raw.seq) && raw.seq >= 1 ? raw.seq : 1,
            actor:
              raw.actor === 'agent' || raw.actor === 'human' || raw.actor === 'import' || raw.actor === 'revert'
                ? raw.actor
                : 'revert',
            summary: typeof raw.summary === 'string' ? raw.summary : '',
            forceReload: true,
          });
        }
      }
      return { reloaded: true };
    }
    case 'freeze':
      await flush();
      hostState.frozen = true;
      emitHostChange();
      await lifecycle.freeze?.();
      return { mount: hostState.mount, undoClearedOnReopen: false };
    case 'restore': {
      const snap = (input ?? {}) as { mount?: HostedViewMount };
      if (!hostState.mount || (snap.mount?.sessionId && snap.mount.sessionId !== hostState.mount.sessionId)) {
        throw new Error('Snapshot scope mismatch');
      }
      hostState.frozen = false;
      emitHostChange();
      await lifecycle.restore?.();
      return { undoClearedOnReopen: false };
    }
    case 'dispose':
      await flush().catch(() => undefined);
      await lifecycle.dispose?.();
      cleanup(false);
      return null;
    default:
      throw new Error(`Unknown host frame method: ${method}`);
  }
}

let stopErrorReporting: (() => void) | null = null;

function disconnect() {
  stopErrorReporting?.();
  stopErrorReporting = null;
  port?.close();
  port = null;
  for (const item of pending.values()) {
    clearTimeout(item.timer);
    item.reject(new Error('Frame disposed'));
  }
  pending.clear();
}

function cleanup(closePort = true) {
  disposed = true;
  window.removeEventListener('message', onHandshake);
  window.removeEventListener('pagehide', onPageHide);
  if (closePort) disconnect();
}

function onPageHide() {
  if (!disposed) cleanup(true);
}

function onHandshake(event: MessageEvent) {
  const data = event.data as HostedFrameHandshake | null;
  if (
    event.source !== window.parent ||
    event.origin !== params.get('parentOrigin') ||
    !data ||
    data.type !== 'pi:hosted:connect' ||
    data.protocol !== 1 ||
    data.pluginId !== params.get('pluginId') ||
    String(data.generation) !== params.get('generation') ||
    data.mountId !== params.get('mountId') ||
    event.ports.length !== 1
  ) {
    return;
  }
  window.removeEventListener('message', onHandshake);
  const nextPort = event.ports[0]!;
  port = nextPort;
  nextPort.onmessage = async ({ data: msg }) => {
    if (!msg || typeof msg.id !== 'string') return;
    if (msg.type === 'response') {
      const waiter = pending.get(msg.id);
      if (!waiter) return;
      pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.ok) waiter.resolve(msg.value);
      else waiter.reject(new Error(msg.error?.message || 'Host RPC failed'));
    } else if (msg.type === 'request' && typeof msg.method === 'string') {
      try {
        const value = await handleHostRequest(msg.method, msg.input);
        nextPort.postMessage({ type: 'response', id: msg.id, ok: true, value });
        if (msg.method === 'dispose') disconnect();
      } catch (error) {
        nextPort.postMessage({
          type: 'response',
          id: msg.id,
          ok: false,
          error: { code: 'frame_error', message: error instanceof Error ? error.message : String(error) },
        });
      }
    }
  };
  nextPort.start();
  stopErrorReporting?.();
  stopErrorReporting = installHostedFrameErrorReporting((report) => hostCall('reportError', report));
}

if (isHosted) {
  window.addEventListener('message', onHandshake);
  window.addEventListener('pagehide', onPageHide, { once: true });
}
