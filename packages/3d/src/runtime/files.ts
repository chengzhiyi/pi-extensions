/**
 * Broker-backed workspace file helpers for `.pi3d` (UTF-8 JSON), `.json` manifests,
 * and binary assets (`.glb`, textures, `.hdr`, `.mp4`, `.webm`, reference audio).
 * Supports relative-to-scene `.pi3d` resolution (strictly inside workspace root) with
 * workspace-root fallback. All path checks fail closed before broker IPC.
 */
import { reportPosterBestEffort, type HostedBroker } from '@chengzhiyi/pi-web-protocol';
import {
  classifyWorkspaceAssetCategory,
  resolveSceneAssetCandidates,
  type WorkspaceAssetEntry,
} from '../contract/paths.ts';
import {
  isRecord,
  MAX_SCENE_BYTES,
  normalizeScene,
  normalizeSceneWithDiagnostics,
  Scene3DError,
  type NormalizeSceneDiagnostics,
  type Scene3DDocument,
} from '../contract/types.ts';

const ALLOWED_BINARY_EXTS = new Set([
  '.glb',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.hdr',
  '.mp4',
  '.webm',
  '.mp3',
  '.wav',
  '.ogg',
  '.m4a',
  '.blend',
]);
const ALLOWED_ASSET_EXTS = ALLOWED_BINARY_EXTS;
const MAX_BINARY_BYTES = 64 * 1024 * 1024;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_JSON_BYTES = 4 * 1024 * 1024;

function assetMimeFromPath(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.hdr')) return 'image/vnd.radiance';
  if (lower.endsWith('.glb')) return 'model/gltf-binary';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  if (lower.endsWith('.m4a')) return 'audio/mp4';
  if (lower.endsWith('.blend')) return 'application/x-blender';
  if (lower.endsWith('.json')) return 'application/json';
  return 'application/octet-stream';
}

export function assertRelativePath(value: unknown, allowedExts: Set<string>): string {
  if (typeof value !== 'string') throw new Scene3DError('需要工作区相对路径', 400, 'invalid_path');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096 || /[\\\x00-\x1f:]/.test(trimmed) || trimmed.startsWith('/')) {
    throw new Scene3DError('路径包含非法字符或为绝对路径', 400, 'invalid_path');
  }
  const parts = trimmed.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Scene3DError('路径不能包含空段、. 或 ..', 400, 'invalid_path');
  }
  const lower = trimmed.toLowerCase();
  const matched = [...allowedExts].some((ext) => lower.endsWith(ext));
  if (!matched) {
    throw new Scene3DError(`文件扩展名必须为 ${[...allowedExts].join(' / ')}`, 400, 'invalid_path');
  }
  return trimmed;
}

export function resolveAssetCandidatesOrThrow(
  rawPath: unknown,
  allowedExts: Set<string>,
  scenePath?: string | null,
): string[] {
  if (typeof rawPath !== 'string') throw new Scene3DError('需要工作区相对路径', 400, 'invalid_path');
  const trimmed = rawPath.trim();
  const candidates = resolveSceneAssetCandidates(trimmed, scenePath);
  if (candidates.length === 0) {
    throw new Scene3DError('路径包含非法字符、绝对路径或越界逃逸工作区', 400, 'invalid_path');
  }
  const lower = trimmed.toLowerCase();
  const matched = [...allowedExts].some((ext) => lower.endsWith(ext));
  if (!matched) {
    throw new Scene3DError(`文件扩展名必须为 ${[...allowedExts].join(' / ')}`, 400, 'invalid_path');
  }
  return candidates;
}

export function defaultScenePath(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `scenes/${slug || 'stage-3d'}.pi3d`;
}

export function defaultExportPath(title: string, ext: 'png' | 'mp4' | 'webm' | 'glb' | 'blend'): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  return `scenes/${slug || 'stage-3d'}-${stamp}.${ext}`;
}

export function defaultImportedModelPath(fileName: string): string {
  const base = fileName.replace(/\.[^.]+$/, '');
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  return `scenes/${slug || 'model'}-${stamp}.glb`;
}

export interface ListWorkspaceAssetsResult {
  supported: boolean;
  entries: WorkspaceAssetEntry[];
}

export interface ScenePosterInput {
  mime: 'image/webp' | 'image/png';
  dataBase64: string;
  width: number;
  height: number;
}

export interface SceneWorkspaceIO {
  readScene(path: unknown): Promise<{
    scene: Scene3DDocument;
    warnings: string[];
    diagnostics: NormalizeSceneDiagnostics;
    hash: string;
    path: string;
  }>;
  saveScene(path: unknown, scene: Scene3DDocument, expectedHash: string | null, guard: () => void, poster?: ScenePosterInput): Promise<{ hash: string; path: string }>;
  readBinary(path: unknown, scenePath?: string | null): Promise<{ base64: string; bytes: number; hash: string; path: string }>;
  readAsset(path: unknown, scenePath?: string | null): Promise<{ base64: string; bytes: number; hash: string; path: string; mime: string }>;
  assetExists(path: unknown, scenePath?: string | null): Promise<boolean>;
  saveBinary(path: unknown, base64: string, expectedHash: string | null, guard: () => void): Promise<{ hash: string; bytes: number; path: string }>;
  readJson(path: unknown): Promise<{ data: unknown; hash: string; path: string }>;
  readJsonIfExists(path: unknown): Promise<{ data: unknown; hash: string; path: string } | null>;
  saveJson(path: unknown, data: unknown, expectedHash: string | null, guard: () => void): Promise<{ hash: string; path: string }>;
  readBinaryIfExists(path: unknown): Promise<{ base64: string; bytes: number; hash: string; path: string } | null>;
  readSceneIfExists(path: unknown): Promise<{ hash: string; path: string } | null>;
  listAssets(): Promise<ListWorkspaceAssetsResult>;
}

const BROWSABLE_EXTS = new Set([
  '.pi3d',
  '.glb',
  '.gltf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.hdr',
  '.mp3',
  '.wav',
  '.ogg',
  '.m4a',
  '.json',
]);

function normalizeListedEntry(raw: unknown): WorkspaceAssetEntry | null {
  let relPath = '';
  let size: number | undefined;
  let isDir = false;

  if (typeof raw === 'string') {
    relPath = raw.trim().replace(/^\/+/, '');
  } else if (isRecord(raw)) {
    const p = typeof raw.path === 'string' ? raw.path : typeof raw.relPath === 'string' ? raw.relPath : '';
    relPath = p.trim().replace(/^\/+/, '');
    if (raw.isDirectory === true || raw.kind === 'dir' || raw.type === 'directory') isDir = true;
    if (typeof raw.size === 'number' && Number.isFinite(raw.size)) size = raw.size;
    else if (typeof raw.bytes === 'number' && Number.isFinite(raw.bytes)) size = raw.bytes;
  }

  if (isDir || !relPath || relPath.startsWith('.') || relPath.includes('..') || /[\\\x00-\x1f:]/.test(relPath)) {
    return null;
  }
  const lower = relPath.toLowerCase();
  const dotIdx = lower.lastIndexOf('.');
  const ext = dotIdx >= 0 ? lower.slice(dotIdx) : '';
  if (!BROWSABLE_EXTS.has(ext)) return null;

  const name = relPath.split('/').pop() || relPath;
  return {
    path: relPath,
    name,
    ext,
    category: classifyWorkspaceAssetCategory(relPath),
    ...(size !== undefined ? { size } : {}),
  };
}

export function createWorkspaceIO(broker: HostedBroker): SceneWorkspaceIO {
  const callBroker = broker.call.bind(broker) as (method: string, input?: unknown) => Promise<unknown>;

  return {
    async readScene(rawPath) {
      const path = assertRelativePath(rawPath, new Set(['.pi3d']));
      const result = (await broker.call('workspace.read', { path, maxBytes: MAX_SCENE_BYTES })) as {
        text: string;
        hash: string;
      } | null;
      if (!result) throw new Scene3DError(`场景文件不存在：${path}`, 404, 'not_found');
      let parsed: unknown;
      try {
        parsed = JSON.parse(result.text);
      } catch {
        throw new Scene3DError(`场景文件不是有效 JSON：${path}`, 400, 'invalid_scene');
      }
      const norm = normalizeSceneWithDiagnostics(parsed, { basePath: path });
      const rawTitle = isRecord(parsed) && typeof parsed.title === 'string' ? parsed.title.trim() : '';
      if (!rawTitle) {
        const stem = (path.split('/').pop() ?? '').replace(/\.pi3d$/i, '').trim();
        if (stem) norm.doc.title = stem;
      }
      return {
        scene: norm.doc,
        warnings: norm.warnings,
        diagnostics: norm.diagnostics,
        hash: result.hash,
        path,
      };
    },

    async readSceneIfExists(rawPath) {
      const path = assertRelativePath(rawPath, new Set(['.pi3d']));
      const result = (await broker.call('workspace.read', { path, maxBytes: MAX_SCENE_BYTES })) as {
        text: string;
        hash: string;
      } | null;
      if (!result) return null;
      return { hash: result.hash, path };
    },

    async saveScene(rawPath, scene, expectedHash, guard, poster) {
      const path = assertRelativePath(rawPath, new Set(['.pi3d']));
      const normalized = normalizeScene(scene, { basePath: path });
      const text = `${JSON.stringify(normalized, null, 2)}\n`;
      if (Buffer.byteLength(text, 'utf8') > MAX_SCENE_BYTES) {
        throw new Scene3DError('场景文件超过 4 MiB 上限', 413, 'too_large');
      }
      guard();
      const result = (await broker.call('workspace.commit', {
        path,
        text,
        expectedHash,
      })) as { hash: string };
      if (poster && typeof poster.dataBase64 === 'string') {
        await reportPosterBestEffort(broker, { path, sha256: result.hash, ...poster });
      }
      return { hash: result.hash, path };
    },

    async readBinary(rawPath, scenePath) {
      const candidates = resolveAssetCandidatesOrThrow(rawPath, ALLOWED_BINARY_EXTS, scenePath);
      for (const path of candidates) {
        const lower = path.toLowerCase();
        const isImage = lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.webp');
        const maxBytes = isImage ? MAX_IMAGE_BYTES : MAX_BINARY_BYTES;
        const result = (await broker.call('workspace.read', {
          path,
          encoding: 'base64',
          maxBytes,
        })) as { base64: string; bytes: number; hash: string } | null;
        if (result) {
          return { base64: result.base64, bytes: result.bytes, hash: result.hash, path };
        }
      }
      throw new Scene3DError(`资产文件不存在：${candidates[0]}`, 404, 'not_found');
    },

    async readBinaryIfExists(rawPath) {
      const path = assertRelativePath(rawPath, ALLOWED_BINARY_EXTS);
      const lower = path.toLowerCase();
      const isImage = lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.webp');
      const maxBytes = isImage ? MAX_IMAGE_BYTES : MAX_BINARY_BYTES;
      const result = (await broker.call('workspace.read', {
        path,
        encoding: 'base64',
        maxBytes,
      })) as { base64: string; bytes: number; hash: string } | null;
      if (!result) return null;
      return { base64: result.base64, bytes: result.bytes, hash: result.hash, path };
    },

    async readAsset(rawPath, scenePath) {
      const candidates = resolveAssetCandidatesOrThrow(rawPath, ALLOWED_ASSET_EXTS, scenePath);
      for (const path of candidates) {
        const lower = path.toLowerCase();
        const isImage = lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.webp');
        const maxBytes = isImage ? MAX_IMAGE_BYTES : MAX_BINARY_BYTES;
        const result = (await broker.call('workspace.read', {
          path,
          encoding: 'base64',
          maxBytes,
        })) as { base64: string; bytes: number; hash: string } | null;
        if (result) {
          return {
            base64: result.base64,
            bytes: result.bytes,
            hash: result.hash,
            path,
            mime: assetMimeFromPath(path),
          };
        }
      }
      throw new Scene3DError(`资产文件不存在：${candidates[0]}`, 404, 'not_found');
    },

    async assetExists(rawPath, scenePath) {
      try {
        const candidates = resolveAssetCandidatesOrThrow(rawPath, ALLOWED_ASSET_EXTS, scenePath);
        for (const path of candidates) {
          const result = await broker.call('workspace.read', {
            path,
            encoding: 'base64',
            maxBytes: MAX_BINARY_BYTES,
          });
          if (result !== null && result !== undefined) return true;
        }
        return false;
      } catch {
        return false;
      }
    },

    async saveBinary(rawPath, base64, expectedHash, guard) {
      const path = assertRelativePath(rawPath, ALLOWED_BINARY_EXTS);
      if (typeof base64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
        throw new Scene3DError('无效的 base64 导出内容', 400, 'invalid_input');
      }
      const bytes = Buffer.from(base64, 'base64').length;
      const lower = path.toLowerCase();
      const isImage = lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.webp');
      const limit = isImage ? MAX_IMAGE_BYTES : MAX_BINARY_BYTES;
      if (bytes === 0 || bytes > limit) {
        throw new Scene3DError(`导出文件大小超出限制（${bytes} bytes）`, 413, 'too_large');
      }
      guard();
      const result = (await broker.call('workspace.commit', {
        path,
        base64,
        expectedHash,
      })) as { hash: string };
      return { hash: result.hash, bytes, path };
    },

    async readJson(rawPath) {
      const path = assertRelativePath(rawPath, new Set(['.json']));
      const result = (await broker.call('workspace.read', { path, maxBytes: MAX_JSON_BYTES })) as {
        text: string;
        hash: string;
      } | null;
      if (!result) throw new Scene3DError(`JSON 文件不存在：${path}`, 404, 'not_found');
      let data: unknown;
      try {
        data = JSON.parse(result.text);
      } catch {
        throw new Scene3DError(`JSON 文件解析失败：${path}`, 400, 'invalid_json');
      }
      return { data, hash: result.hash, path };
    },

    async readJsonIfExists(rawPath) {
      const path = assertRelativePath(rawPath, new Set(['.json']));
      const result = (await broker.call('workspace.read', { path, maxBytes: MAX_JSON_BYTES })) as {
        text: string;
        hash: string;
      } | null;
      if (!result) return null;
      try {
        return { data: JSON.parse(result.text), hash: result.hash, path };
      } catch {
        return { data: null, hash: result.hash, path };
      }
    },

    async saveJson(rawPath, data, expectedHash, guard) {
      const path = assertRelativePath(rawPath, new Set(['.json']));
      const text = `${JSON.stringify(data, null, 2)}\n`;
      if (Buffer.byteLength(text, 'utf8') > MAX_JSON_BYTES) {
        throw new Scene3DError('JSON 文件超过 4 MiB 上限', 413, 'too_large');
      }
      guard();
      const result = (await broker.call('workspace.commit', {
        path,
        text,
        expectedHash,
      })) as { hash: string };
      return { hash: result.hash, path };
    },

    async listAssets() {
      try {
        const res = await callBroker('workspace.list', { maxDepth: 4, maxEntries: 500 });
        const rawList = Array.isArray(res)
          ? res
          : isRecord(res) && Array.isArray(res.entries)
            ? res.entries
            : isRecord(res) && Array.isArray(res.files)
              ? res.files
              : [];
        const seen = new Set<string>();
        const entries: WorkspaceAssetEntry[] = [];
        for (const item of rawList) {
          const entry = normalizeListedEntry(item);
          if (!entry || seen.has(entry.path)) continue;
          seen.add(entry.path);
          entries.push(entry);
        }
        entries.sort((a, b) => a.path.localeCompare(b.path));
        return { supported: true, entries };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = isRecord(err) && typeof err.code === 'string' ? err.code : '';
        if (
          code === 'method_denied' ||
          /method_denied|unsupported|not supported|unknown method|unexpected broker call/i.test(msg)
        ) {
          return { supported: false, entries: [] };
        }
        throw err;
      }
    },
  };
}
