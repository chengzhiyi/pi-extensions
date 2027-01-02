/** Hosted v2 plugins run outside the host's JS realm. Only data crosses this API. */
export const HOSTED_API_VERSION = 2 as const;
export const HOSTED_RUNTIME_PROTOCOL = 1 as const;
/** Standard npm keyword used for decentralized plugin discovery (paralleling Pi's `pi-package`). */
export const HOSTED_DISCOVERY_KEYWORD = "pi-webapp-plugin" as const;
/** Official npm package scope verified automatically during discovery. */
export const HOSTED_OFFICIAL_SCOPE = "@chengzhiyi/" as const;
export type HostedJson = null | boolean | number | string | HostedJson[] | { [key: string]: HostedJson };
export interface HostedResource { path: string; sha256: string; bytes: number; mime: string }
export interface HostedResourceManifest { version: 1; files: HostedResource[] }

/** Plugin-owned display metadata and static SVG artwork inside `dist/`, verified by `resourcesManifest`. */
export interface HostedPluginDisplay {
  name: string;
  description: { zh: string; en: string };
  /** Package-relative `.svg` asset under `./dist/`. Rendered by the host without running plugin scripts. */
  icon?: string;
  /** `"mask"` tints a monochrome SVG with the host's theme `currentColor`; `"image"` renders full-color artwork. */
  iconMode?: "image" | "mask";
  /** Package-relative `.svg` decorative launcher artwork under `./dist/`. */
  artwork?: string;
}

export interface HostedWorkspaceFileRule {
  /** Lowercase extension including the dot, e.g. `.fig`. */
  extension: string;
  binary: boolean;
  maxBytes: number;
  createDirectory?: string;
}

export interface HostedDownloadPermissions {
  /** Lowercase extensions without leading dot, e.g. `["png", "svg", "json"]`. */
  extensions: string[];
  maxBytes?: number;
}

export interface HostedRecoveryDeclaration {
  /** localStorage prefix (without sessionId), e.g. `pi-diagram:`. */
  draftPrefix?: string;
  /** Exported backup file extension including the dot, e.g. `.excalidraw`. */
  draftExtension?: string;
}

export type HostedPrerequisiteHelp =
  | string
  | {
      darwin?: string;
      linux?: string;
      win32?: string;
    };

export interface HostedPrerequisiteBinary {
  /** Executable name searched on PATH (no path separators), e.g. `ffmpeg` or `blender`. */
  name: string;
  /** When true, missing binary is reported as a warning instead of a hard failure. */
  optional?: boolean;
  /** Short human-readable explanation of the capability that uses this binary. */
  reason?: string;
  /** Platform-specific or generic installation guidance surfaced by host `doctor` checks. */
  help?: HostedPrerequisiteHelp;
}

export interface HostedPrerequisitesDeclaration {
  binaries?: HostedPrerequisiteBinary[];
}

export type HostedFrontendDeclaration =
  | { mode?: "iframe"; document: string; controller: string }
  | { mode: "declarative" };

export interface HostedPluginManifest {
  apiVersion: 2;
  hostRange: string;
  runtimeProtocol: 1;
  backend: { entry: string };
  frontend: HostedFrontendDeclaration;
  resourcesManifest: string;
  dataSchemaVersion: number;
  supportedDataSchemas: number[];
  capabilities: string[];
  /** Self-declared display metadata and static SVG assets. */
  display?: HostedPluginDisplay;
  /** Self-declared workbench contribution (used by external/dev plugins or as the package's declared UI surface). */
  contribution?: HostedViewContribution;
  /** Browser permissions the frame asks for. The host grants each only when its reviewed policy and a capability agree. */
  browser?: HostedBrowserPermissions;
  /** Workspace file rules declared by the plugin. */
  workspace?: { files: HostedWorkspaceFileRule[] };
  /** Host-relayed file download extensions declared by the plugin. */
  downloads?: HostedDownloadPermissions;
  /** Optional local recovery draft metadata. */
  recovery?: HostedRecoveryDeclaration;
  /** Optional external system prerequisites inspected generically by host diagnostics (`doctor`). */
  prerequisites?: HostedPrerequisitesDeclaration;
  /** Per-invocation timeout the plugin asks for (the host's reviewed policy decides). */
  runtime?: { invokeTimeoutMs?: number };
}
export interface HostedBrowserPermissions {
  /** `'wasm-unsafe-eval'` for this plugin's frames (capability `browser.wasm`). */
  wasm?: boolean;
  /** Media playback (`blob:` / `data:` / host-served media) for this plugin's frames (capability `browser.media`). */
  media?: boolean;
  /** Host-run services this plugin's frames may embed, by name (capability `browser.frames`). The host adds the exact
   *  loopback origin of each to the frame's `frame-src`; the plugin never names an origin. */
  frames?: string[];
  /** Optional browser feature permissions delegated to plugin iframes. */
  allow?: ("microphone" | "clipboard-read" | "clipboard-write" | "fullscreen")[];
}
/** Capability strings a hosted package may declare. Unknown strings stay valid (hosts ignore what they do not offer). */
export const HOSTED_CAPABILITIES = Object.freeze({
  state: "state",
  workspace: "workspace",
  panels: "panels",
  messages: "messages",
  secrets: "secrets",
  network: "network",
  scheduler: "scheduler",
  sessions: "sessions",
  wasm: "browser.wasm",
  media: "browser.media",
  frames: "browser.frames",
  downloads: "browser.downloads",
  declarativeUi: "ui.declarative",
  overlay: "ui.overlay",
  sessionEvents: "session.events",
  voice: "voice.broker",
  jobs: "jobs",
  toolImages: "tool.images",
  binaryFiles: "workspace.binary",
  workspaceAssets: "workspace.assets",
  workflowJobs: "workflow.jobs",
  revisions: "revisions",
} as const);
export type HostedToolTier = "core" | "extended";
export interface HostedToolDescriptor {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  action: string;
  readonly?: boolean;
  /** Progressive exposure tier: "core" activates when a view opens; "extended" stays deferred until searched. Defaults to "core". */
  tier?: HostedToolTier;
  /** Concise one-line summary (<= 100 chars) for compact plugin directories and generated skills. */
  summary?: string;
  /** Optional discovery keywords (English and/or localized) for host search and routing. */
  keywords?: string[];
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
export type HostedStateScope = "session" | "workspace";
export interface HostedStateReadInput {
  key: string;
  scope?: HostedStateScope;
}
export interface HostedStateCompareAndSwapInput {
  key: string;
  expectedRevision: number;
  schema?: number;
  value: unknown;
  scope?: HostedStateScope;
}
export interface HostedWorkspaceListInput {
  prefix?: string;
  maxDepth?: number;
  maxEntries?: number;
}
export interface HostedWorkspaceListEntry {
  path: string;
  size: number;
  mtimeMs: number;
  extension: string;
}
export interface HostedWorkspaceListResult {
  entries: HostedWorkspaceListEntry[];
  truncated: boolean;
}
/** Calls are scoped by the host to the authenticated invocation; never trust caller-supplied cwd. */
export interface HostedBroker {
  call(method: "state.read", input: HostedStateReadInput): Promise<HostedStateRecord | null>;
  call(method: "state.compareAndSwap", input: HostedStateCompareAndSwapInput): Promise<HostedStateRecord>;
  call(method: "workspace.list", input?: HostedWorkspaceListInput): Promise<HostedWorkspaceListResult>;
  call(method: "state.read" | "state.compareAndSwap" | "workspace.read" | "workspace.commit" | "legacy.read", input: unknown): Promise<unknown>;
  call(method: "jobs.start", input: HostedJobStart): Promise<HostedJobView>;
  call(method: "jobs.status", input: { jobId: string; waitMs?: number }): Promise<HostedJobView>;
  call(method: "jobs.cancel", input: { jobId: string }): Promise<HostedJobView>;
  call(method: "jobs.list", input?: Record<string, never>): Promise<{ jobs: HostedJobView[] }>;
  call(method: "toolchain.status", input?: Record<string, never>): Promise<HostedToolchainStatus>;
  call(method: "toolchain.prepare", input?: Record<string, never>): Promise<HostedToolchainStatus>;
  call(method: "services.ensure", input: { service: string; folder?: string }): Promise<HostedServiceView>;
  call(method: "services.status", input: { service: string }): Promise<{ running: boolean; origin: string | null }>;
  call(method: "assets.list", input?: import("./workflow-assets.js").AssetsListInput): Promise<import("./workflow-assets.js").AssetsListResult>;
  call(method: "assets.stat", input: import("./workflow-assets.js").AssetsStatInput): Promise<import("./workflow-assets.js").WorkspaceAssetView | null>;
  call(method: "assets.reportPoster", input: import("./workflow-assets.js").AssetsReportPosterInput): Promise<import("./workflow-assets.js").WorkspaceAssetPoster>;
  call(method: "assets.snapshot", input: import("./workflow-assets.js").AssetsSnapshotInput): Promise<import("./workflow-assets.js").WorkspaceAssetSnapshot>;
  call(method: "assets.rollback", input: import("./workflow-assets.js").AssetsRollbackInput): Promise<import("./workflow-assets.js").AssetsRollbackResult>;
  call(method: "jobs.dispatch", input: import("./workflow-assets.js").WorkflowJobDispatchInput): Promise<import("./workflow-assets.js").WorkflowJobView>;
  call(method: "peers.list", input?: Record<string, never>): Promise<{ peers: import("./workflow-assets.js").PeerAdapterPeer[] }>;
  call(method: "voice.capabilities", input?: Record<string, never>): Promise<import("./voice.js").HostedVoiceCapabilitiesResult>;
  call(method: "voice.mintRealtimeSession", input?: import("./voice.js").HostedVoiceRealtimeInput): Promise<import("./voice.js").HostedVoiceRealtimeResult>;
  call(method: "voice.synthesize", input: import("./voice.js").HostedVoiceSynthesizeInput): Promise<import("./voice.js").HostedVoiceSynthesizeResult>;
  call(method: "voice.transcribe", input: import("./voice.js").HostedVoiceTranscribeInput): Promise<import("./voice.js").HostedVoiceTranscribeResult>;
  call(method: "session.activity", input?: import("./voice.js").HostedSessionActivityQuery): Promise<import("./voice.js").HostedSessionActivityResult>;
  call(method: "revisions.record", input: import("./revisions.js").RevisionRecordInput): Promise<import("./revisions.js").RevisionRecordResult>;
  call(method: "revisions.list", input: import("./revisions.js").RevisionListInput): Promise<import("./revisions.js").RevisionListResult>;
  call(method: "revisions.get", input: import("./revisions.js").RevisionGetInput): Promise<import("./revisions.js").RevisionSnapshot | null>;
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
export interface HostedSafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}
export interface HostedPalette {
  background: string;
  surface: string;
  text: string;
  muted: string;
  border: string;
  hover: string;
  accent: string;
  accentText: string;
  danger: string;
}
export interface HostedViewMount {
  kind: "controller" | "workspace" | "editor" | "tool" | "overlay";
  sessionId: string;
  locale: "zh" | "en";
  theme: "light" | "dark";
  contentId?: string;
  /** Optional workspace-relative path when this view is opened directly for a workspace file. */
  filePath?: string;
  /** Optional node ID to focus/scroll to when returning to an orchestration view. */
  focusNodeId?: string;
  visible?: boolean;
  title?: string;
  /** Optional host-reserved chrome safe-area insets (px) so frames avoid overlapping host controls. */
  safeAreaInsets?: HostedSafeAreaInsets;
  /** Optional host theme color palette synchronized alongside `theme`. */
  palette?: HostedPalette;
  /** Optional capability-qualified same-origin base URL for streaming reviewed read-only workspace assets. */
  workspaceAssetBase?: string;
  /** Optional data-only host UI services. Frames must retain their legacy UI when absent. */
  hostUi?: { toolCard?: true; autoResize?: true; notifications?: true; downloadFile?: true };
}
/** Structured runtime error forwarded from a sandboxed plugin iframe to host telemetry. */
export interface HostedFrameErrorReport {
  name?: string;
  message: string;
  stack?: string;
  stage?: string;
  code?: string;
  level?: "error" | "warning";
}
export interface HostedErrorEventTarget {
  addEventListener(type: string, listener: (event: unknown) => void, options?: boolean | { capture?: boolean }): void;
  removeEventListener(type: string, listener: (event: unknown) => void, options?: boolean | { capture?: boolean }): void;
}
/** UI messages use the same mount/generation-bound private MessagePort as actions. */
export type HostedUiRequest =
  | { method: "toolPresentation"; input: { title: string } }
  | { method: "resize"; input: { height: number } }
  | { method: "notify"; input: { message: string; level: "info" | "error" } }
  | { method: "reportError"; input: HostedFrameErrorReport }
  | { method: "downloadFile"; input: { blob: Blob; name: string } }
  | { method: "toggleComposer" }
  | { method: "pointerActivity"; input?: { kind: "down" | "drag" | "up" } }
  | { method: "sendMessage"; input: { text: string } }
  | { method: "fillComposer"; input: { text: string } }
  | { method: "reportContext"; input: { detail?: string; reference?: string; entityId?: string } | null }
  | { method: "openPanel"; input: { kind: string; contentId: string; title?: string } }
  | { method: "openResource"; input: import("./workflow-assets.js").HostedOpenResourceInput };
export type HostedEntryCategory = "workspace" | "design";
export type HostedFileHandlerMode = "default" | "option";
export interface HostedFileHandler {
  /** Lowercase extensions including leading dot, e.g. `[".excalidraw"]`. */
  extensions: string[];
  /** `"default"` opens automatically when clicked; `"option"` is offered in Open With without hijacking text preview. */
  mode: HostedFileHandlerMode;
  /** Panel kind declared in `contribution.panels`; defaults to `panelAlias.kind`. */
  panelKind?: string;
}
export const HOSTED_FILE_CONTENT_PREFIX = "file:" as const;
export function hostedFileContentId(relativePath: string): string {
  const normalized = normalizeHostedFilePath(relativePath);
  if (!normalized) throw new Error(`Invalid hosted workspace file path: ${relativePath}`);
  return `${HOSTED_FILE_CONTENT_PREFIX}${normalized}`;
}
export function parseHostedFileContentId(contentId: string | undefined): string | null {
  if (typeof contentId !== "string" || !contentId.startsWith(HOSTED_FILE_CONTENT_PREFIX)) return null;
  return normalizeHostedFilePath(contentId.slice(HOSTED_FILE_CONTENT_PREFIX.length));
}
function normalizeHostedFilePath(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.length > 4096 || trimmed.startsWith("/") || /[\x00-\x1f]/.test(trimmed)) return null;
  const parts = trimmed.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) return null;
  return parts.join("/");
}
export interface HostedViewContribution {
  entry: {
    label: string;
    description: { zh: string; en: string };
    kind: string;
    category?: HostedEntryCategory;
    requiresWorkspace?: boolean;
    multiple?: boolean;
    /** When true, omit this plugin from the workbench '+' tab launcher (e.g. ambient overlay-only plugins). */
    hidden?: boolean;
  };
  panels: string[];
  artifactTools: string[];
  toolViews: string[];
  panelAlias: { prefix: string; kind: string; title: string };
  /** Optional file extensions this plugin can open interactively from the workspace file tree. */
  fileHandlers?: HostedFileHandler[];
}
export function isDeclarativeFrontend(frontend: HostedFrontendDeclaration | undefined): frontend is { mode: "declarative" } {
  return !!frontend && frontend.mode === "declarative";
}
export function hostedAssetPath(value: unknown): value is string {
  return typeof value === "string" && /^\.\/dist\/[A-Za-z0-9_./-]+$/.test(value)
    && value.length <= 512 && !value.slice(2).split("/").some(part => !part || part === "." || part === "..");
}
function isLocalizedText(value: unknown, max = 500): value is { zh: string; en: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v.zh === "string" && v.zh.trim().length > 0 && v.zh.length <= max
    && typeof v.en === "string" && v.en.trim().length > 0 && v.en.length <= max;
}
function isHostedFrontend(value: unknown): value is HostedFrontendDeclaration {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.mode === "declarative") return v.document === undefined && v.controller === undefined;
  return (v.mode === undefined || v.mode === "iframe")
    && hostedAssetPath(v.document) && /\.html$/.test(v.document)
    && hostedAssetPath(v.controller) && /\.html$/.test(v.controller);
}
export function isHostedPluginDisplay(value: unknown): value is HostedPluginDisplay {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v.name === "string" && v.name.trim().length > 0 && v.name.length <= 120
    && isLocalizedText(v.description, 500)
    && (v.icon === undefined || (hostedAssetPath(v.icon) && /\.svg$/.test(v.icon)))
    && (v.iconMode === undefined || v.iconMode === "image" || v.iconMode === "mask")
    && (v.artwork === undefined || (hostedAssetPath(v.artwork) && /\.svg$/.test(v.artwork)));
}
export function isHostedFileHandler(value: unknown, panels?: readonly string[]): value is HostedFileHandler {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const EXT = /^\.[a-z0-9]{1,16}$/;
  const ACTION = /^[a-z][a-z0-9_-]{0,63}$/;
  if (!Array.isArray(v.extensions) || v.extensions.length < 1 || v.extensions.length > 16) return false;
  if (!v.extensions.every(ext => typeof ext === "string" && EXT.test(ext)) || new Set(v.extensions).size !== v.extensions.length) return false;
  if (v.mode !== "default" && v.mode !== "option") return false;
  if (v.panelKind !== undefined) {
    if (typeof v.panelKind !== "string" || !ACTION.test(v.panelKind)) return false;
    if (panels && !panels.includes(v.panelKind)) return false;
  }
  return true;
}
export function isHostedViewContribution(value: unknown): value is HostedViewContribution {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const entry = v.entry as Record<string, unknown> | undefined;
  const alias = v.panelAlias as Record<string, unknown> | undefined;
  const ACTION = /^[a-z][a-z0-9_-]{0,63}$/;
  const TOOL = /^[a-z][a-z0-9_]{0,63}$/;
  const strArr = (a: unknown, re: RegExp, max: number) => Array.isArray(a) && a.length <= max && a.every(s => typeof s === "string" && re.test(s)) && new Set(a).size === a.length;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  if (typeof entry.label !== "string" || !entry.label.trim() || entry.label.length > 64) return false;
  if (!isLocalizedText(entry.description, 120)) return false;
  if (typeof entry.kind !== "string" || !ACTION.test(entry.kind)) return false;
  if (entry.category !== undefined && entry.category !== "workspace" && entry.category !== "design") return false;
  if (entry.requiresWorkspace !== undefined && typeof entry.requiresWorkspace !== "boolean") return false;
  if (entry.multiple !== undefined && typeof entry.multiple !== "boolean") return false;
  if (entry.hidden !== undefined && typeof entry.hidden !== "boolean") return false;
  if (!strArr(v.panels, ACTION, 16) || !strArr(v.artifactTools, TOOL, 128) || !strArr(v.toolViews, TOOL, 128)) return false;
  if (!alias || typeof alias !== "object" || Array.isArray(alias)) return false;
  if (!(typeof alias.prefix === "string" && /^[a-z][a-z0-9-]{0,30}:$/.test(alias.prefix)
    && typeof alias.kind === "string" && ACTION.test(alias.kind)
    && typeof alias.title === "string" && alias.title.trim().length > 0 && alias.title.length <= 64)) return false;
  if (v.fileHandlers !== undefined) {
    if (!Array.isArray(v.fileHandlers) || v.fileHandlers.length < 1 || v.fileHandlers.length > 16) return false;
    const panels = v.panels as string[];
    const seen = new Set<string>();
    for (const item of v.fileHandlers) {
      if (!isHostedFileHandler(item, panels)) return false;
      for (const ext of item.extensions) {
        if (seen.has(ext)) return false;
        seen.add(ext);
      }
    }
  }
  return true;
}
function isHostedWorkspace(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const files = (value as { files?: unknown }).files;
  if (!Array.isArray(files) || files.length < 1 || files.length > 16) return false;
  return files.every(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const r = item as Record<string, unknown>;
    return typeof r.extension === "string" && /^\.[a-z0-9]{1,16}$/.test(r.extension)
      && typeof r.binary === "boolean"
      && Number.isSafeInteger(r.maxBytes) && (r.maxBytes as number) > 0 && (r.maxBytes as number) <= 64 * 1024 * 1024
      && (r.createDirectory === undefined || (typeof r.createDirectory === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(r.createDirectory)));
  });
}
function isHostedDownloads(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Array.isArray(v.extensions) && v.extensions.length >= 1 && v.extensions.length <= 32
    && v.extensions.every(ext => typeof ext === "string" && /^[a-z0-9]{1,16}$/.test(ext))
    && new Set(v.extensions).size === v.extensions.length
    && (v.maxBytes === undefined || (Number.isSafeInteger(v.maxBytes) && (v.maxBytes as number) > 0 && (v.maxBytes as number) <= 64 * 1024 * 1024));
}
function isHostedRecovery(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (v.draftPrefix === undefined || (typeof v.draftPrefix === "string" && /^[a-z][a-z0-9._:-]{1,63}$/.test(v.draftPrefix)))
    && (v.draftExtension === undefined || (typeof v.draftExtension === "string" && /^\.[a-z0-9]{1,16}$/.test(v.draftExtension)));
}
function isHostedPrerequisiteHelp(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0 && value.length <= 240;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const h = value as Record<string, unknown>;
  const keys = Object.keys(h);
  if (keys.length === 0 || keys.some(k => k !== "darwin" && k !== "linux" && k !== "win32")) return false;
  return keys.every(k => typeof h[k] === "string" && (h[k] as string).trim().length > 0 && (h[k] as string).length <= 240);
}
export function isHostedPrerequisites(value: unknown): value is HostedPrerequisitesDeclaration {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.binaries === undefined) return true;
  if (!Array.isArray(v.binaries) || v.binaries.length > 16) return false;
  const seen = new Set<string>();
  for (const item of v.binaries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const b = item as Record<string, unknown>;
    if (typeof b.name !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(b.name) || b.name === "." || b.name === "..") return false;
    if (seen.has(b.name)) return false;
    seen.add(b.name);
    if (b.optional !== undefined && typeof b.optional !== "boolean") return false;
    if (b.reason !== undefined && (typeof b.reason !== "string" || !b.reason.trim() || b.reason.length > 200)) return false;
    if (b.help !== undefined && !isHostedPrerequisiteHelp(b.help)) return false;
  }
  return true;
}
export function isHostedPluginManifest(value: unknown): value is HostedPluginManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Partial<HostedPluginManifest>;
  return v.apiVersion === 2 && v.runtimeProtocol === 1 && typeof v.hostRange === "string" && v.hostRange.length > 0
    && !!v.backend && hostedAssetPath(v.backend.entry) && /\.m?js$/.test(v.backend.entry)
    && isHostedFrontend(v.frontend)
    && hostedAssetPath(v.resourcesManifest) && /\.json$/.test(v.resourcesManifest)
    && Number.isSafeInteger(v.dataSchemaVersion) && v.dataSchemaVersion! > 0
    && Array.isArray(v.supportedDataSchemas) && v.supportedDataSchemas.length > 0 && v.supportedDataSchemas.length <= 32
    && v.supportedDataSchemas.every(n => Number.isSafeInteger(n) && n > 0) && v.supportedDataSchemas.includes(v.dataSchemaVersion!)
    && Array.isArray(v.capabilities) && v.capabilities.length <= 64 && v.capabilities.every(s => typeof s === "string" && /^[a-z][a-z0-9.-]{0,79}$/.test(s))
    && (v.display === undefined || isHostedPluginDisplay(v.display))
    && (v.contribution === undefined || isHostedViewContribution(v.contribution))
    && (v.browser === undefined || hostedBrowserPermissions(v.browser))
    && (v.workspace === undefined || isHostedWorkspace(v.workspace))
    && (v.downloads === undefined || isHostedDownloads(v.downloads))
    && (v.recovery === undefined || isHostedRecovery(v.recovery))
    && (v.prerequisites === undefined || isHostedPrerequisites(v.prerequisites))
    && (v.runtime === undefined || !!v.runtime && typeof v.runtime === "object" && !Array.isArray(v.runtime)
      && (v.runtime.invokeTimeoutMs === undefined || Number.isSafeInteger(v.runtime.invokeTimeoutMs) && v.runtime.invokeTimeoutMs > 0));
}
function hostedBrowserPermissions(value: unknown): value is HostedBrowserPermissions {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const b = value as HostedBrowserPermissions;
  const ALLOW = new Set(["microphone", "clipboard-read", "clipboard-write", "fullscreen"]);
  return (b.wasm === undefined || typeof b.wasm === "boolean")
    && (b.media === undefined || typeof b.media === "boolean")
    && (b.frames === undefined || Array.isArray(b.frames) && b.frames.length <= 8 && b.frames.every(f => typeof f === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(f)) && new Set(b.frames).size === b.frames.length)
    && (b.allow === undefined || Array.isArray(b.allow) && b.allow.length <= 8 && b.allow.every(f => typeof f === "string" && ALLOW.has(f)) && new Set(b.allow).size === b.allow.length);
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

const RESIZE_OBSERVER_NOISE_RE = /^ResizeObserver loop (?:limit exceeded|completed with undelivered notifications)/i;

export function isHostedFrameErrorReport(value: unknown): value is HostedFrameErrorReport {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.message !== "string" || !v.message.trim() || v.message.length > 1024) return false;
  if (v.name !== undefined && (typeof v.name !== "string" || v.name.length > 120)) return false;
  if (v.stack !== undefined && (typeof v.stack !== "string" || v.stack.length > 8000)) return false;
  if (v.stage !== undefined && (typeof v.stage !== "string" || v.stage.length > 80)) return false;
  if (v.code !== undefined && (typeof v.code !== "string" || v.code.length > 80)) return false;
  if (v.level !== undefined && v.level !== "error" && v.level !== "warning") return false;
  return true;
}

export function serializeHostedFrameError(cause: unknown, stage = "hosted_frame"): HostedFrameErrorReport | null {
  const err = cause instanceof Error ? cause : null;
  const record = !err && cause && typeof cause === "object" ? (cause as Record<string, unknown>) : null;
  const rawName = err?.name ?? (typeof record?.name === "string" ? record.name : "Error");
  const rawMessage = err?.message
    ?? (typeof record?.message === "string" ? record.message : typeof cause === "string" ? cause : "Non-Error exception");
  const message = String(rawMessage || rawName || "Error").trim().slice(0, 400);
  if (!message || RESIZE_OBSERVER_NOISE_RE.test(message)) return null;
  const name = String(rawName || "Error").trim().slice(0, 100) || "Error";
  const stack = typeof err?.stack === "string"
    ? err.stack.slice(0, 4000)
    : typeof record?.stack === "string"
      ? record.stack.slice(0, 4000)
      : undefined;
  const rawCode = (err as { code?: unknown } | null)?.code ?? record?.code;
  const code = typeof rawCode === "string" && /^[\w.-]{1,64}$/.test(rawCode) ? rawCode : undefined;
  const cleanStage = String(stage || "hosted_frame").trim().slice(0, 80) || "hosted_frame";
  return {
    name,
    message,
    ...(stack ? { stack } : {}),
    stage: cleanStage,
    ...(code ? { code } : {}),
    level: "error",
  };
}

/**
 * Capture unhandled JS errors, resource load failures, and promise rejections inside a
 * sandboxed hosted plugin iframe and forward bounded, deduplicated reports over MessagePort.
 */
export function installHostedFrameErrorReporting(
  send: (report: HostedFrameErrorReport) => unknown,
  options?: { target?: HostedErrorEventTarget; now?: () => number; maxPerWindow?: number; windowMs?: number },
): () => void {
  const target = options?.target ?? (typeof globalThis !== "undefined" && "addEventListener" in globalThis
    ? (globalThis as unknown as HostedErrorEventTarget)
    : null);
  if (!target) return () => {};
  const now = options?.now ?? (() => Date.now());
  const windowMs = Math.max(1000, options?.windowMs ?? 60_000);
  const maxPerWindow = Math.max(1, options?.maxPerWindow ?? 10);
  let windowStart = -1;
  let sentCount = 0;
  const recentKeys = new Map<string, number>();

  const emit = (report: HostedFrameErrorReport | null) => {
    if (!report) return;
    const t = now();
    if (windowStart < 0 || t - windowStart >= windowMs) {
      windowStart = t;
      sentCount = 0;
      recentKeys.clear();
    }
    if (sentCount >= maxPerWindow) return;
    const key = `${report.stage ?? ""}|${report.name ?? ""}|${report.message.slice(0, 120)}`;
    const prev = recentKeys.get(key);
    if (prev !== undefined && t - prev < windowMs) return;
    recentKeys.set(key, t);
    sentCount += 1;
    try {
      const result = send(report);
      if (result && typeof (result as Promise<unknown>).catch === "function") {
        void (result as Promise<unknown>).catch(() => {});
      }
    } catch {
      /* Telemetry forwarding must never throw back into the plugin frame. */
    }
  };

  const onError = (event: unknown) => {
    if (!event || typeof event !== "object") return;
    const e = event as { error?: unknown; message?: unknown; filename?: unknown; lineno?: unknown; colno?: unknown; target?: unknown };
    if (e.error !== undefined || typeof e.message === "string") {
      const cause = e.error instanceof Error
        ? e.error
        : Object.assign(new Error(typeof e.message === "string" && e.message.trim() ? e.message : "Script error"), {
            stack: typeof e.filename === "string" && e.filename
              ? `Error: ${typeof e.message === "string" ? e.message : "Script error"}\n    at ${e.filename}:${Number(e.lineno || 0)}:${Number(e.colno || 0)}`
              : undefined,
          });
      emit(serializeHostedFrameError(cause, "hosted_frame_error"));
      return;
    }
    const tag = typeof (e.target as { tagName?: unknown } | undefined)?.tagName === "string"
      ? String((e.target as { tagName: string }).tagName).toUpperCase()
      : "";
    if (tag === "SCRIPT" || tag === "LINK") {
      emit({
        name: "ResourceLoadError",
        message: `Hosted plugin ${tag.toLowerCase()} resource failed to load`,
        stage: "hosted_frame_resource",
        code: "resource_load_failed",
        level: "error",
      });
    }
  };

  const onRejection = (event: unknown) => {
    const reason = event && typeof event === "object" && "reason" in event
      ? (event as { reason?: unknown }).reason
      : undefined;
    emit(serializeHostedFrameError(reason, "hosted_frame_rejection"));
  };

  target.addEventListener("error", onError, true);
  target.addEventListener("unhandledrejection", onRejection);
  return () => {
    target.removeEventListener("error", onError, true);
    target.removeEventListener("unhandledrejection", onRejection);
  };
}

export * from "./production-links.js";
export * from "./workflow-assets.js";
export * from "./voice.js";
export * from "./revisions.js";
