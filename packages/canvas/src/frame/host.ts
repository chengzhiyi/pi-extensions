/**
 * Hosted v2 iframe handshake, MessagePort RPC, chunked uploads, composer/context bridges,
 * and lifecycle hooks for `@chengzhiyi/pi-canvas`.
 */
import {
  installHostedFrameErrorReporting,
  type HostedFrameHandshake,
  type HostedOpenResourceInput,
  type HostedPalette,
  type HostedSafeAreaInsets,
  type HostedViewContribution,
  type HostedViewMount,
} from '@chengzhiyi/pi-web-protocol';

export type HostPalette = HostedPalette;
export type SafeAreaInsets = HostedSafeAreaInsets;
export type ExtendedMount = HostedViewMount;

export interface HostState {
  connected: boolean;
  mount: ExtendedMount | null;
  dirty: boolean;
  busy: boolean;
  frozen: boolean;
}

export interface FrameLifecycleHooks {
  flush?: () => Promise<void> | void;
  freeze?: () => Promise<void> | void;
  restore?: () => Promise<void> | void;
  dispose?: () => Promise<void> | void;
  onMountChange?: (mount: ExtendedMount) => void;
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
    const id = `picanvas-${++seq}`;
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

export function sendHostMessage(text: string): Promise<void> {
  if (!isHosted || !port) return Promise.resolve();
  return hostCall<void>('sendMessage', { text });
}

export function fillHostComposer(text: string): Promise<void> {
  if (!isHosted || !port) return Promise.resolve();
  return hostCall<void>('fillComposer', { text: text.slice(0, 8000) }).catch(() => sendHostMessage(text));
}

export function reportHostContext(context: { detail?: string; reference?: string } | null): Promise<void> {
  if (!isHosted || !port) return Promise.resolve();
  return hostCall<void>('reportContext', context).catch(() => undefined);
}

export function openHostPanel(kind: 'workspace' | 'editor', contentId: string, title?: string): Promise<void> {
  if (!isHosted || !port) return Promise.resolve();
  return hostCall<void>('openPanel', { kind, contentId, ...(title ? { title } : {}) });
}

export function openHostResource(input: HostedOpenResourceInput): Promise<{ opened?: boolean }> {
  if (!isHosted || !port) return Promise.resolve({ opened: false });
  return hostCall<{ opened?: boolean }>('openResource', input);
}

export function toggleHostComposer(): Promise<void> {
  if (!isHosted || !port) return Promise.resolve();
  return hostCall<void>('toggleComposer', {}).catch(() => undefined);
}

export function reportHostPointerActivity(): Promise<void> {
  if (!isHosted || !port) return Promise.resolve();
  return hostCall<void>('pointerActivity', {}).catch(() => undefined);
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

export function applyThemeTokens(mount: ExtendedMount | null) {
  const root = document.documentElement;
  const dark = mount?.theme === 'dark';
  root.dataset.theme = dark ? 'dark' : 'light';
  const insets = mount?.safeAreaInsets;
  const px = (n: unknown) => `${typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0}px`;
  root.style.setProperty('--pc-safe-top', px(insets?.top));
  root.style.setProperty('--pc-safe-right', px(insets?.right));
  root.style.setProperty('--pc-safe-bottom', px(insets?.bottom));
  root.style.setProperty('--pc-safe-left', px(insets?.left));
  // Preserve studio canvas contrast & crisp interactive accent (avoid host flat #fff bg / pure #111 black selection borders)
  const p = mount?.palette;
  if (!p) return;
  if (p.surface) root.style.setProperty('--pc-surface', p.surface);
  if (p.text) root.style.setProperty('--pc-text', p.text);
  if (p.muted) root.style.setProperty('--pc-muted', p.muted);
  if (p.danger) root.style.setProperty('--pc-danger', p.danger);
}

export const CONTRIBUTION: HostedViewContribution = {
  entry: {
    label: 'Canvas',
    description: {
      zh: '无限画布、知识整理与多模态分镜编排',
      en: 'Infinite canvas for spatial thinking and multimodal storyboards',
    },
    kind: 'workspace',
    category: 'design',
  },
  panels: ['workspace', 'editor'],
  artifactTools: ['canvas_create', 'canvas_patch', 'canvas_layout'],
  toolViews: [],
  panelAlias: { prefix: 'canvas:', kind: 'editor', title: 'Canvas' },
};

const VALID_KINDS = new Set(['controller', 'workspace', 'editor', 'tool']);

async function flush(): Promise<{ dirty: false; busy: false }> {
  await lifecycle.flush?.();
  if (hostState.dirty || hostState.busy) {
    throw new Error('Canvas edits are still syncing; try again');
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
      const m = input as ExtendedMount;
      if (!m || !VALID_KINDS.has(m.kind) || typeof m.sessionId !== 'string') {
        throw new Error('Invalid mount payload');
      }
      hostState.mount = {
        ...m,
        locale: m.locale === 'zh' ? 'zh' : 'en',
        theme: m.theme === 'dark' ? 'dark' : 'light',
      };
      hostState.connected = true;
      applyThemeTokens(hostState.mount);
      emitHostChange();
      lifecycle.onMountChange?.(hostState.mount);
      await reportStatus();
      return CONTRIBUTION;
    }
    case 'update': {
      if (!hostState.mount) throw new Error('Not initialized');
      const patch = (input ?? {}) as Partial<ExtendedMount>;
      if (patch.sessionId && patch.sessionId !== hostState.mount.sessionId) {
        throw new Error('Session cannot change');
      }
      hostState.mount = {
        ...hostState.mount,
        ...(patch.kind && VALID_KINDS.has(patch.kind) ? { kind: patch.kind } : {}),
        ...(patch.theme ? { theme: patch.theme } : {}),
        ...(patch.locale ? { locale: patch.locale } : {}),
        ...(patch.palette ? { palette: patch.palette } : {}),
        ...(patch.safeAreaInsets !== undefined ? { safeAreaInsets: patch.safeAreaInsets } : {}),
        ...(typeof patch.workspaceAssetBase === 'string' ? { workspaceAssetBase: patch.workspaceAssetBase } : {}),
        ...(typeof patch.visible === 'boolean' ? { visible: patch.visible } : {}),
        ...(typeof patch.contentId === 'string' ? { contentId: patch.contentId } : {}),
        ...(typeof patch.focusNodeId === 'string' ? { focusNodeId: patch.focusNodeId } : {}),
      };
      applyThemeTokens(hostState.mount);
      emitHostChange();
      lifecycle.onMountChange?.(hostState.mount);
      return null;
    }
    case 'flush':
      return flush();
    case 'freeze':
      await flush();
      hostState.frozen = true;
      emitHostChange();
      await lifecycle.freeze?.();
      return { mount: hostState.mount, undoClearedOnReopen: false };
    case 'restore': {
      const snap = (input ?? {}) as { mount?: ExtendedMount };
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
