/**
 * Hosted v2 iframe handshake, MessagePort RPC, chunked uploads, and lifecycle hooks for @chengzhiyi/pi-docs.
 */
import type {
  HostedFrameHandshake,
  HostedSafeAreaInsets,
  HostedViewContribution,
  HostedViewMount,
} from '@chengzhiyi/pi-web-protocol';

export type SafeAreaInsets = HostedSafeAreaInsets;
export type ExtendedDocsMount = HostedViewMount & {
  /** Optional workspace-relative file path when opened directly via host fileHandlers. */
  filePath?: string;
};

const HOSTED_FILE_CONTENT_PREFIX = 'file:';

function normalizeHostedFilePath(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\\/g, '/');
  if (!trimmed || trimmed.length > 4096 || trimmed.startsWith('/') || /[\x00-\x1f]/.test(trimmed)) return null;
  const parts = trimmed.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return null;
  return parts.join('/');
}

/** Forward-compatible parser for `file:<relative-path>` contentIds emitted by host fileHandlers. */
export function parseHostedFileContentId(contentId: string | undefined): string | null {
  if (typeof contentId !== 'string' || !contentId.startsWith(HOSTED_FILE_CONTENT_PREFIX)) return null;
  return normalizeHostedFilePath(contentId.slice(HOSTED_FILE_CONTENT_PREFIX.length));
}

export interface HostState {
  connected: boolean;
  mount: ExtendedDocsMount | null;
  dirty: boolean;
  busy: boolean;
  frozen: boolean;
}

export interface FrameLifecycleHooks {
  flush?: () => Promise<void> | void;
  freeze?: () => Promise<void> | void;
  restore?: () => Promise<void> | void;
  dispose?: () => Promise<void> | void;
  onMountChange?: (mount: ExtendedDocsMount) => void;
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

let resolveMount: (m: HostedViewMount) => void;
export const mountedPromise = new Promise<HostedViewMount>((resolve) => {
  resolveMount = resolve;
});

function plain<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

export function hostCall<T = unknown>(method: string, input?: unknown, raw = false): Promise<T> {
  if (!port) return Promise.reject(new Error('Host MessagePort unavailable'));
  return new Promise<T>((resolve, reject) => {
    const id = `docs-${++seq}`;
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
  const id = crypto.randomUUID();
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
  return hostCall<void>('fillComposer', { text });
}

export function openHostPanel(kind: 'workspace' | 'editor', contentId: string, title: string): Promise<void> {
  if (!isHosted || !port) return Promise.resolve();
  return hostCall<void>('openPanel', { kind, contentId, title });
}

export function toggleHostComposer(): Promise<void> {
  if (!isHosted || !port) return Promise.resolve();
  return hostCall<void>('toggleComposer', {}).catch(() => undefined);
}

export function reportHostPointerActivity(): Promise<void> {
  if (!isHosted || !port) return Promise.resolve();
  return hostCall<void>('pointerActivity', {}).catch(() => undefined);
}

export function reportHostContext(context: { detail?: string; reference?: string } | null): Promise<void> {
  if (!isHosted || !port) return Promise.resolve();
  return hostCall<void>('reportContext', context).catch(() => undefined);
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

const CONTRIBUTION: HostedViewContribution & {
  fileHandlers?: Array<{ extensions: string[]; mode: 'default' | 'option'; panelKind?: string }>;
} = {
  entry: {
    label: 'Docs',
    description: {
      zh: '纯净协作文档、划词 AI 改写与红绿修订',
      en: 'Focused collaborative docs, AI rewrites & red/green suggestions',
    },
    kind: 'workspace',
    category: 'workspace',
  },
  panels: ['workspace', 'editor'],
  artifactTools: ['doc_create', 'doc_patch', 'doc_save'],
  toolViews: [],
  panelAlias: { prefix: 'doc:', kind: 'editor', title: 'Docs' },
  fileHandlers: [
    { extensions: ['.pidoc'], mode: 'default', panelKind: 'editor' },
    { extensions: ['.md', '.markdown'], mode: 'option', panelKind: 'editor' },
  ],
};

const VALID_KINDS = new Set(['controller', 'workspace', 'editor', 'tool']);

async function flush(): Promise<{ dirty: false; busy: false }> {
  await lifecycle.flush?.();
  if (hostState.dirty || hostState.busy) {
    throw new Error('Document edits are still syncing; try again');
  }
  await reportStatus();
  return { dirty: false, busy: false };
}

function setOptionalCssVar(root: HTMLElement, name: string, value: unknown) {
  if (typeof value === 'string' && value.trim()) {
    root.style.setProperty(name, value.trim());
  } else {
    root.style.removeProperty(name);
  }
}

function applyThemeAttributes(mount: ExtendedDocsMount) {
  const root = document.documentElement;
  root.dataset.theme = mount.theme === 'dark' ? 'dark' : 'light';
  root.lang = mount.locale === 'en' ? 'en' : 'zh-CN';
  const insets = mount.safeAreaInsets;
  const px = (n: unknown) => `${typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0}px`;
  root.style.setProperty('--pi-safe-top', px(insets?.top));
  root.style.setProperty('--pi-safe-right', px(insets?.right));
  root.style.setProperty('--pi-safe-bottom', px(insets?.bottom));
  root.style.setProperty('--pi-safe-left', px(insets?.left));

  const palette = mount.palette;
  setOptionalCssVar(root, '--bg', palette?.background);
  setOptionalCssVar(root, '--bg-subtle', palette?.surface);
  setOptionalCssVar(root, '--bg-elevated', palette?.background);
  setOptionalCssVar(root, '--bg-hover', palette?.hover);
  setOptionalCssVar(root, '--border', palette?.border);
  setOptionalCssVar(root, '--text', palette?.text);
  setOptionalCssVar(root, '--text-secondary', palette?.muted);
  setOptionalCssVar(root, '--accent', palette?.accent);
  setOptionalCssVar(root, '--accent-text', palette?.accentText);
  setOptionalCssVar(root, '--red', palette?.danger);
}

async function handleHostRequest(method: string, input: unknown): Promise<unknown> {
  if (disposed) throw new Error('Frame disposed');
  switch (method) {
    case 'describe':
      return CONTRIBUTION;
    case 'initialize': {
      if (hostState.mount) throw new Error('Already initialized');
      const m = input as Partial<ExtendedDocsMount> | null;
      if (!m || !m.kind || !VALID_KINDS.has(m.kind) || typeof m.sessionId !== 'string') {
        throw new Error('Invalid mount payload');
      }
      hostState.mount = plain(m as ExtendedDocsMount);
      applyThemeAttributes(hostState.mount);
      resolveMount(hostState.mount);
      lifecycle.onMountChange?.(hostState.mount);
      emitHostChange();
      await reportStatus();
      return CONTRIBUTION;
    }
    case 'update': {
      if (!hostState.mount) throw new Error('Not initialized');
      const patch = (input ?? {}) as Partial<ExtendedDocsMount>;
      if (patch.sessionId && patch.sessionId !== hostState.mount.sessionId) {
        throw new Error('Session cannot change');
      }
      hostState.mount = { ...hostState.mount, ...plain(patch) };
      applyThemeAttributes(hostState.mount);
      lifecycle.onMountChange?.(hostState.mount);
      emitHostChange();
      return null;
    }
    case 'flush':
      return flush();
    case 'freeze': {
      await flush();
      hostState.frozen = true;
      await lifecycle.freeze?.();
      if (hostState.dirty || hostState.busy) {
        hostState.frozen = false;
        await lifecycle.restore?.();
        throw new Error('Document changed while freezing');
      }
      emitHostChange();
      return { mount: plain(hostState.mount), undoClearedOnReopen: false };
    }
    case 'restore': {
      const snap = input as { mount?: { sessionId?: string } } | null;
      if (!hostState.mount || snap?.mount?.sessionId !== hostState.mount.sessionId) {
        throw new Error('Snapshot scope mismatch');
      }
      hostState.frozen = false;
      await lifecycle.restore?.();
      emitHostChange();
      return { undoClearedOnReopen: false };
    }
    case 'dispose': {
      await flush();
      disposed = true;
      await lifecycle.dispose?.();
      setTimeout(() => port?.close(), 0);
      return null;
    }
    default:
      throw new Error(`Unknown host RPC method: ${method}`);
  }
}

export function connectHost(): void {
  if (!isHosted) return;
  const expectedOrigin = params.get('parentOrigin');
  const expectedPluginId = params.get('pluginId');
  const expectedGeneration = params.get('generation');
  const expectedMountId = params.get('mountId');

  const onMessage = (event: MessageEvent) => {
    const data = event.data as Partial<HostedFrameHandshake> | null;
    if (
      event.source !== window.parent ||
      event.origin !== expectedOrigin ||
      data?.type !== 'pi:hosted:connect' ||
      data.protocol !== 1 ||
      data.pluginId !== expectedPluginId ||
      String(data.generation) !== expectedGeneration ||
      data.mountId !== expectedMountId ||
      event.ports.length !== 1
    ) {
      return;
    }
    window.removeEventListener('message', onMessage);
    port = event.ports[0];
    port.onmessage = async ({ data: msg }) => {
      if (msg?.type === 'response') {
        const waiter = pending.get(msg.id);
        if (!waiter) return;
        pending.delete(msg.id);
        clearTimeout(waiter.timer);
        if (msg.ok) waiter.resolve(msg.value);
        else waiter.reject(Object.assign(new Error(msg.error?.message ?? 'Host call failed'), msg.error ?? {}));
        return;
      }
      if (msg?.type !== 'request') return;
      try {
        const value = await handleHostRequest(msg.method, msg.input);
        port!.postMessage({ type: 'response', id: msg.id, ok: true, value: plain(value) });
      } catch (error) {
        port!.postMessage({
          type: 'response',
          id: msg.id,
          ok: false,
          error: { code: 'frame_error', message: error instanceof Error ? error.message : String(error) },
        });
      }
    };
    port.start();
    hostState.connected = true;
    emitHostChange();
  };

  window.addEventListener('message', onMessage);
}
