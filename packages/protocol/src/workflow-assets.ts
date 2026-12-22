/**
 * Plugin-agnostic workflow, workspace asset index (`pi-assets/v1`), deterministic job dispatch,
 * cross-plugin `openResource`, and open `PeerAdapterContract` types and validators.
 */

export const WORKSPACE_ASSETS_SCHEMA = "pi-assets/v1" as const;

export const MAX_POSTER_BYTES = 512 * 1024;

export type HostedOpenResourceMode = "auto" | "local" | "remote-proxy" | "source";

export interface HostedReturnBreadcrumb {
  kind: string;
  contentId: string;
  title: string;
  focusNodeId?: string;
}

export interface HostedOpenResourceInput {
  path: string;
  subpath?: string;
  pluginHint?: string;
  /** Override auto-resolution when user explicitly chooses raw source or remote/local mode. */
  openMode?: HostedOpenResourceMode;
  /** Owner peer hint if asset lives remotely. */
  ownerNode?: string;
  /** Breadcrumb metadata so host shows a 1-click "Return to Canvas" bar. */
  returnTo?: HostedReturnBreadcrumb;
}

export interface WorkspaceAssetPoster {
  path: string;
  sha256: string;
  width: number;
  height: number;
  bytes: number;
  mime?: "image/webp" | "image/png";
}

export interface WorkspaceAssetOrigin {
  kind: "local" | "remote";
  ownerNode: string;
  sourceUri: string | null;
}

export interface WorkspaceAssetEntry {
  assetId: string;
  path: string;
  title: string;
  category: string;
  mime: string;
  bytes: number;
  sha256: string;
  proxyPoster?: WorkspaceAssetPoster;
  origin: WorkspaceAssetOrigin;
  updatedAt: number;
}

export interface WorkspaceAssetView extends WorkspaceAssetEntry {
  /** Relative streaming URL under `workspaceAssetBase` (e.g. `.posters/<sha256>.webp`). */
  proxyPosterUrl?: string;
}

export interface WorkspaceAssetSnapshotEntry {
  path: string;
  sha256: string;
}

export interface WorkspaceAssetSnapshot {
  snapshotId: string;
  createdAt: number;
  note: string;
  entries: Record<string, WorkspaceAssetSnapshotEntry>;
}

export interface WorkspaceAssetManifest {
  schema: typeof WORKSPACE_ASSETS_SCHEMA;
  workspaceId: string;
  updatedAt: number;
  assets: WorkspaceAssetEntry[];
  snapshots: WorkspaceAssetSnapshot[];
}

export interface AssetsListInput {
  category?: string;
  query?: string;
}

export interface AssetsListResult {
  schema: typeof WORKSPACE_ASSETS_SCHEMA;
  workspaceId: string;
  updatedAt: number;
  assets: WorkspaceAssetView[];
  snapshots: WorkspaceAssetSnapshot[];
}

export interface AssetsStatInput {
  path?: string;
  assetId?: string;
}

export interface AssetsReportPosterInput {
  path: string;
  sha256: string;
  mime: "image/webp" | "image/png";
  dataBase64?: string;
  blobRef?: string;
  width: number;
  height: number;
}

export interface AssetsSnapshotInput {
  note: string;
  paths?: string[];
}

export interface AssetsRollbackInput {
  snapshotId: string;
  preservePaths?: string[];
}

export interface AssetsRollbackResult {
  snapshotId: string;
  restored: string[];
  skipped: string[];
}

export interface WorkflowJobInputRef {
  path: string;
  sha256: string;
}

export interface WorkflowJobDispatchInput {
  pluginId: string;
  action: string;
  params?: Record<string, unknown>;
  inputs: WorkflowJobInputRef[];
  targetNode?: string;
}

export type WorkflowJobState = "queued" | "running" | "done" | "failed" | "cancelled";

export interface WorkflowJobOutputAsset {
  path: string;
  sha256: string;
  bytes: number;
}

export interface WorkflowJobPosterPush {
  path: string;
  sha256: string;
  mime: "image/webp" | "image/png";
  dataBase64: string;
  width: number;
  height: number;
}

export interface WorkflowJobView {
  jobId: string;
  pluginId: string;
  action: string;
  targetNode: string;
  state: WorkflowJobState;
  progress: string | null;
  startedAt: number;
  endedAt: number | null;
  outputAssets?: WorkflowJobOutputAsset[];
  posters?: WorkflowJobPosterPush[];
  result?: unknown;
  error?: string;
}

export interface PeerAdapterPeer {
  nodeId: string;
  machineId?: string;
  name: string;
  online: boolean;
  local?: boolean;
  os?: string;
  arch?: string;
  tags: string[];
  linkType?: "local" | "direct" | "relay" | "mixed" | "unknown";
  rttMs?: number | null;
}

export interface PeerAdapterBlobFetchInput {
  peerId: string;
  sha256: string;
  hintPath?: string;
  workspaceId?: string;
}

export interface PeerAdapterJobDispatchInput {
  peerId: string;
  workspaceId: string;
  pluginId: string;
  action: string;
  params?: Record<string, unknown>;
  inputManifest: WorkflowJobInputRef[];
}

export interface PeerAdapterRemoteOpenInput {
  peerId: string;
  workspaceId: string;
  path: string;
  pluginHint?: string;
}

export interface PeerAdapterRemoteOpenResult {
  url: string;
  linkType?: string;
  targetMachineName?: string;
}

/**
 * Open, vendor-neutral HTTP+JSON contract implemented by any local peer daemon (e.g. `pi-link`).
 * `pi-webapp` talks exclusively to this contract over loopback and has zero closed-source coupling.
 */
export interface PeerAdapterContract {
  listPeers(): Promise<PeerAdapterPeer[]>;
  fetchBlob(input: PeerAdapterBlobFetchInput): Promise<{ bytes: Uint8Array }>;
  dispatchJob(input: PeerAdapterJobDispatchInput): Promise<WorkflowJobView>;
  jobStatus(peerId: string, jobId: string): Promise<WorkflowJobView>;
  cancelJob(peerId: string, jobId: string): Promise<WorkflowJobView>;
  resolveRemoteOpen(input: PeerAdapterRemoteOpenInput): Promise<PeerAdapterRemoteOpenResult>;
}

const SHA256_RE = /^[a-f0-9]{64}$/;
const ACTION_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const PLUGIN_ID_RE = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]{1,128}$/;
const OPEN_MODES = new Set<HostedOpenResourceMode>(["auto", "local", "remote-proxy", "source"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function isValidSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_RE.test(value);
}

export function isSafeWorkspaceRelPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096 || trimmed.startsWith("/") || trimmed.includes("\\") || /[\x00-\x1f]/.test(trimmed)) {
    return false;
  }
  const parts = trimmed.split("/");
  return parts.every(part => !!part && part !== "." && part !== "..");
}

export function isHostedOpenResourceInput(value: unknown): value is HostedOpenResourceInput {
  if (!isRecord(value)) return false;
  if (!isSafeWorkspaceRelPath(value.path)) return false;
  if (value.subpath !== undefined && (typeof value.subpath !== "string" || value.subpath.length > 256)) return false;
  if (value.pluginHint !== undefined && (typeof value.pluginHint !== "string" || !PLUGIN_ID_RE.test(value.pluginHint))) return false;
  if (value.openMode !== undefined && (typeof value.openMode !== "string" || !OPEN_MODES.has(value.openMode as HostedOpenResourceMode))) return false;
  if (value.ownerNode !== undefined && (typeof value.ownerNode !== "string" || !value.ownerNode.trim() || value.ownerNode.length > 128)) return false;
  if (value.returnTo !== undefined) {
    if (!isRecord(value.returnTo)) return false;
    const rt = value.returnTo;
    if (typeof rt.kind !== "string" || !rt.kind.trim() || rt.kind.length > 160) return false;
    if (typeof rt.contentId !== "string" || !rt.contentId.trim() || rt.contentId.length > 4200) return false;
    if (typeof rt.title !== "string" || !rt.title.trim() || rt.title.length > 160) return false;
    if (rt.focusNodeId !== undefined && (typeof rt.focusNodeId !== "string" || !rt.focusNodeId.trim() || rt.focusNodeId.length > 128)) return false;
  }
  return true;
}

export function isWorkspaceAssetManifest(value: unknown): value is WorkspaceAssetManifest {
  if (!isRecord(value)) return false;
  if (value.schema !== WORKSPACE_ASSETS_SCHEMA) return false;
  if (typeof value.workspaceId !== "string" || !value.workspaceId.trim() || value.workspaceId.length > 256) return false;
  if (typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt)) return false;
  if (!Array.isArray(value.assets) || !Array.isArray(value.snapshots)) return false;
  for (const item of value.assets) {
    if (!isRecord(item)) return false;
    if (typeof item.assetId !== "string" || !item.assetId.trim() || item.assetId.length > 160) return false;
    if (!isSafeWorkspaceRelPath(item.path)) return false;
    if (typeof item.title !== "string" || item.title.length > 256) return false;
    if (typeof item.category !== "string" || !item.category.trim() || item.category.length > 64) return false;
    if (typeof item.mime !== "string" || !item.mime.trim() || item.mime.length > 128) return false;
    if (typeof item.bytes !== "number" || !Number.isSafeInteger(item.bytes) || item.bytes < 0) return false;
    if (!isValidSha256(item.sha256)) return false;
    if (typeof item.updatedAt !== "number" || !Number.isFinite(item.updatedAt)) return false;
    if (!isRecord(item.origin) || (item.origin.kind !== "local" && item.origin.kind !== "remote")
      || typeof item.origin.ownerNode !== "string" || !item.origin.ownerNode.trim()
      || !(item.origin.sourceUri === null || typeof item.origin.sourceUri === "string")) {
      return false;
    }
    if (item.proxyPoster !== undefined) {
      if (!isRecord(item.proxyPoster)) return false;
      const p = item.proxyPoster;
      if (typeof p.path !== "string" || !p.path.trim() || !isValidSha256(p.sha256)
        || typeof p.width !== "number" || p.width <= 0 || typeof p.height !== "number" || p.height <= 0
        || typeof p.bytes !== "number" || p.bytes < 0) {
        return false;
      }
    }
  }
  for (const snap of value.snapshots) {
    if (!isRecord(snap)) return false;
    if (typeof snap.snapshotId !== "string" || !snap.snapshotId.trim() || snap.snapshotId.length > 128) return false;
    if (typeof snap.createdAt !== "number" || !Number.isFinite(snap.createdAt)) return false;
    if (typeof snap.note !== "string" || snap.note.length > 512) return false;
    if (!isRecord(snap.entries)) return false;
    for (const entry of Object.values(snap.entries)) {
      if (!isRecord(entry) || !isSafeWorkspaceRelPath(entry.path) || !isValidSha256(entry.sha256)) return false;
    }
  }
  return true;
}

export function isWorkflowJobDispatchInput(value: unknown): value is WorkflowJobDispatchInput {
  if (!isRecord(value)) return false;
  if (typeof value.pluginId !== "string" || !PLUGIN_ID_RE.test(value.pluginId)) return false;
  if (typeof value.action !== "string" || !ACTION_RE.test(value.action)) return false;
  if (value.params !== undefined && !isRecord(value.params)) return false;
  if (!Array.isArray(value.inputs) || value.inputs.length > 256) return false;
  for (const ref of value.inputs) {
    if (!isRecord(ref) || !isSafeWorkspaceRelPath(ref.path) || !isValidSha256(ref.sha256)) return false;
  }
  if (value.targetNode !== undefined && (typeof value.targetNode !== "string" || !value.targetNode.trim() || value.targetNode.length > 128)) {
    return false;
  }
  return true;
}

/**
 * Best-effort lightweight poster reporter for file-bearing plugins.
 * Never throws or blocks file saving when the host does not support `workspace.assets` or rejects the poster.
 */
export async function reportPosterBestEffort(
  broker: { call(method: string, input?: unknown): Promise<unknown> } | null | undefined,
  input: AssetsReportPosterInput,
): Promise<boolean> {
  if (!broker || !isSafeWorkspaceRelPath(input.path) || !isValidSha256(input.sha256)) return false;
  if (input.mime !== "image/webp" && input.mime !== "image/png") return false;
  if (input.dataBase64 !== undefined) {
    const approxBytes = Math.ceil((input.dataBase64.length * 3) / 4);
    if (approxBytes <= 0 || approxBytes > MAX_POSTER_BYTES) return false;
  } else if (!input.blobRef) {
    return false;
  }
  try {
    await broker.call("assets.reportPoster", input);
    return true;
  } catch {
    return false;
  }
}
