/** Hosted v2 plugins run outside the host's JS realm. Only data crosses this API. */
export const HOSTED_API_VERSION = 2 as const;
export const HOSTED_RUNTIME_PROTOCOL = 1 as const;
export type HostedJson = null | boolean | number | string | HostedJson[] | { [key: string]: HostedJson };
export interface HostedResource { path: string; sha256: string; bytes: number; mime: string }
export interface HostedResourceManifest { version: 1; files: HostedResource[] }
export interface HostedPluginManifest {
  apiVersion: 2;
  hostRange: string;
  runtimeProtocol: 1;
  backend: { entry: string };
  frontend: { document: string; controller: string };
  resourcesManifest: string;
  dataSchemaVersion: number;
  supportedDataSchemas: number[];
  capabilities: string[];
  /** Browser permissions the frame asks for. The host grants each only when its reviewed policy and a capability agree. */
  browser?: HostedBrowserPermissions;
  /** Per-invocation timeout the plugin asks for (the host's reviewed policy decides). */
  runtime?: { invokeTimeoutMs?: number };
}
export interface HostedBrowserPermissions {
  /** `'wasm-unsafe-eval'` for this plugin's frames (capability `browser.wasm`). */
  wasm?: boolean;
  /** Host-run services this plugin's frames may embed, by name (capability `browser.frames`). The host adds the exact
   *  loopback origin of each to the frame's `frame-src`; the plugin never names an origin. */
  frames?: string[];
}
/** Capability strings a hosted package may declare. Unknown strings stay valid (hosts ignore what they do not offer). */
export const HOSTED_CAPABILITIES = Object.freeze({
  wasm: "browser.wasm",
  frames: "browser.frames",
  jobs: "jobs",
  toolImages: "tool.images",
  binaryFiles: "workspace.binary",
} as const);
export interface HostedToolDescriptor {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  action: string;
  readonly?: boolean;
}
export interface HostedScope { cwd: string; workspaceId: string; sessionId: string }
export interface HostedInvocation {
  requestId: string;
  generation: number;
  scope: HostedScope;
  kind: "tool" | "action";
  action: string;
  input: unknown;
}
export interface HostedStateRecord { revision: number; schema: number; value: unknown }
/** Calls are scoped by the host to the authenticated invocation; never trust caller-supplied cwd. */
export interface HostedBroker {
  call(method: "state.read" | "state.compareAndSwap" | "workspace.read" | "workspace.commit" | "legacy.read", input: unknown): Promise<unknown>;
  call(method: "jobs.start", input: HostedJobStart): Promise<HostedJobView>;
  call(method: "jobs.status", input: { jobId: string; waitMs?: number }): Promise<HostedJobView>;
  call(method: "jobs.cancel", input: { jobId: string }): Promise<HostedJobView>;
  call(method: "jobs.list", input?: Record<string, never>): Promise<{ jobs: HostedJobView[] }>;
  call(method: "toolchain.status", input?: Record<string, never>): Promise<HostedToolchainStatus>;
  call(method: "toolchain.prepare", input?: Record<string, never>): Promise<HostedToolchainStatus>;
  call(method: "services.ensure", input: { service: string; folder?: string }): Promise<HostedServiceView>;
  call(method: "services.status", input: { service: string }): Promise<{ running: boolean; origin: string | null }>;
}
/** Capability `jobs`: run a command of the host's reviewed toolchain for this plugin, in a folder of the invocation's
 *  workspace. The plugin names the command and gives typed `args`; the host builds the arguments. */
export interface HostedJobStart {
  command: string;
  args?: Record<string, unknown>;
  /** Workspace-relative folder (made if missing); default the workspace root. */
  folder?: string;
  /** Wait up to this long (≤ 25 s) for the job to end before answering. */
  waitMs?: number;
}
export type HostedJobState = "running" | "done" | "failed" | "cancelled" | "timed_out";
export interface HostedJobView {
  jobId: string;
  command: string;
  state: HostedJobState;
  exitCode: number | null;
  /** Combined output, the last 64 KiB; service keys are redacted by the host. */
  output: string;
  progress: string | null;
  elapsedMs: number;
  /** Workspace-relative folder the job ran in. */
  folder?: string;
  images?: { path: string; mimeType: string; data: string }[];
  files?: string[];
}
export interface HostedToolchainStatus {
  toolchain: string;
  /** `missing`: not installed yet; `installing`: downloading (see `progress`); `ready`; `error`: see `error`. */
  state: "missing" | "installing" | "ready" | "error";
  progress?: { receivedBytes: number; totalBytes: number | null; package: string } | null;
  /** System programs the toolchain needs that were not found (e.g. ffmpeg). */
  missing?: string[];
  error?: { code: string; message: string } | null;
}
export interface HostedServiceView {
  /** Loopback origin of the running service. */
  origin: string;
  /** Address a frame opens; it may carry a key, so it is for the frame only. */
  url: string;
  folder: string;
  output: string;
}
export interface HostedRuntimeContext {
  pluginId: string;
  version: string;
  generation: number;
  broker: HostedBroker;
}
export interface HostedRuntime {
  describe(): { tools: HostedToolDescriptor[] } | Promise<{ tools: HostedToolDescriptor[] }>;
  health(): unknown | Promise<unknown>;
  invoke(request: HostedInvocation): unknown | Promise<unknown>;
  dispose?(): void | Promise<void>;
}
export type CreateHostedRuntime = (context: HostedRuntimeContext) => HostedRuntime | Promise<HostedRuntime>;
/** New frames must handshake against origin, source, mountId and generation before accepting a MessagePort. */
export interface HostedFrameHandshake {
  type: "pi:hosted:connect";
  protocol: 1;
  pluginId: string;
  generation: number;
  mountId: string;
}
export interface HostedRpcRequest { type: "request"; id: string; method: string; input?: unknown }
export interface HostedRpcResponse { type: "response"; id: string; ok: boolean; value?: unknown; error?: { code: string; message: string; status?: number; reason?: string } }
export type HostedRpcMessage = HostedRpcRequest | HostedRpcResponse;
export interface HostedViewMount {
  kind: "controller" | "workspace" | "editor" | "tool";
  sessionId: string;
  locale: "zh" | "en";
  theme: "light" | "dark";
  contentId?: string;
  visible?: boolean;
  title?: string;
  /** Optional data-only host UI services. Frames must retain their legacy UI when absent. */
  hostUi?: { toolCard?: true; autoResize?: true; notifications?: true };
}
/** UI messages use the same mount/generation-bound private MessagePort as actions. */
export type HostedUiRequest =
  | { method: "toolPresentation"; input: { title: string } }
  | { method: "resize"; input: { height: number } }
  | { method: "notify"; input: { message: string; level: "info" | "error" } };
export interface HostedViewContribution {
  entry: { label: string; description: { zh: string; en: string }; kind: string };
  panels: string[];
  artifactTools: string[];
  toolViews: string[];
  panelAlias: { prefix: string; kind: string; title: string };
}
export function hostedAssetPath(value: unknown): value is string {
  return typeof value === "string" && /^\.\/dist\/[A-Za-z0-9_./-]+$/.test(value)
    && value.length <= 512 && !value.slice(2).split("/").some(part => !part || part === "." || part === "..");
}
export function isHostedPluginManifest(value: unknown): value is HostedPluginManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Partial<HostedPluginManifest>;
  return v.apiVersion === 2 && v.runtimeProtocol === 1 && typeof v.hostRange === "string" && v.hostRange.length > 0
    && !!v.backend && hostedAssetPath(v.backend.entry) && /\.m?js$/.test(v.backend.entry)
    && !!v.frontend && hostedAssetPath(v.frontend.document) && /\.html$/.test(v.frontend.document)
    && hostedAssetPath(v.frontend.controller) && /\.html$/.test(v.frontend.controller)
    && hostedAssetPath(v.resourcesManifest) && /\.json$/.test(v.resourcesManifest)
    && Number.isSafeInteger(v.dataSchemaVersion) && v.dataSchemaVersion! > 0
    && Array.isArray(v.supportedDataSchemas) && v.supportedDataSchemas.length > 0 && v.supportedDataSchemas.length <= 32
    && v.supportedDataSchemas.every(n => Number.isSafeInteger(n) && n > 0) && v.supportedDataSchemas.includes(v.dataSchemaVersion!)
    && Array.isArray(v.capabilities) && v.capabilities.length <= 64 && v.capabilities.every(s => typeof s === "string" && /^[a-z][a-z0-9.-]{0,79}$/.test(s))
    && (v.browser === undefined || hostedBrowserPermissions(v.browser))
    && (v.runtime === undefined || !!v.runtime && typeof v.runtime === "object" && !Array.isArray(v.runtime)
      && (v.runtime.invokeTimeoutMs === undefined || Number.isSafeInteger(v.runtime.invokeTimeoutMs) && v.runtime.invokeTimeoutMs > 0));
}
function hostedBrowserPermissions(value: unknown): value is HostedBrowserPermissions {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const b = value as HostedBrowserPermissions;
  return (b.wasm === undefined || typeof b.wasm === "boolean")
    && (b.frames === undefined || Array.isArray(b.frames) && b.frames.length <= 8 && b.frames.every(f => typeof f === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(f)) && new Set(b.frames).size === b.frames.length);
}
/** A runtime's rich tool result (host capability `tool.images`): text and image blocks the agent sees. */
export interface HostedToolResult {
  $hosted: "tool-result";
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: "image/png" | "image/jpeg" | "image/webp" })[];
  details?: unknown;
}
export function isHostedToolResult(value: unknown): value is HostedToolResult {
  const v = value as Partial<HostedToolResult> | null;
  return !!v && typeof v === "object" && v.$hosted === "tool-result" && Array.isArray(v.content)
    && v.content.every(c => !!c && (c.type === "text" && typeof c.text === "string" || c.type === "image" && typeof c.data === "string" && ["image/png", "image/jpeg", "image/webp"].includes(c.mimeType)));
}
