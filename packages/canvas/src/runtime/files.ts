/**
 * Broker-backed workspace file helpers for `.canvas` (JSON Canvas 1.0) and multimodal assets
 * (`.md`, `.png`, `.jpg`, `.webp`, `.svg`, `.mp4`, `.webm`, `.mp3`, `.wav`).
 */
import type { HostedBroker } from '@chengzhiyi/pi-web-protocol';
import {
  CanvasError,
  classifyFileMediaKind,
  MAX_CANVAS_BYTES,
  normalizeCanvas,
  toJsonCanvasString,
  type CanvasDocument,
  type MediaKind,
} from '../contract/types.ts';

interface AssetRule {
  binary: boolean;
  maxBytes: number;
  mime: string;
}

const ASSET_RULES: Record<string, AssetRule> = {
  '.md': { binary: false, maxBytes: 4 * 1024 * 1024, mime: 'text/markdown' },
  '.markdown': { binary: false, maxBytes: 4 * 1024 * 1024, mime: 'text/markdown' },
  '.pidoc': { binary: false, maxBytes: 4 * 1024 * 1024, mime: 'application/json' },
  '.excalidraw': { binary: false, maxBytes: 4 * 1024 * 1024, mime: 'application/json' },
  '.pisheet': { binary: false, maxBytes: 4 * 1024 * 1024, mime: 'application/json' },
  '.csv': { binary: false, maxBytes: 4 * 1024 * 1024, mime: 'text/csv' },
  '.svg': { binary: false, maxBytes: 4 * 1024 * 1024, mime: 'image/svg+xml' },
  '.pi3d': { binary: false, maxBytes: 4 * 1024 * 1024, mime: 'application/json' },
  '.json': { binary: false, maxBytes: 4 * 1024 * 1024, mime: 'application/json' },
  '.png': { binary: true, maxBytes: 32 * 1024 * 1024, mime: 'image/png' },
  '.jpg': { binary: true, maxBytes: 32 * 1024 * 1024, mime: 'image/jpeg' },
  '.jpeg': { binary: true, maxBytes: 32 * 1024 * 1024, mime: 'image/jpeg' },
  '.webp': { binary: true, maxBytes: 32 * 1024 * 1024, mime: 'image/webp' },
  '.mp4': { binary: true, maxBytes: 64 * 1024 * 1024, mime: 'video/mp4' },
  '.webm': { binary: true, maxBytes: 64 * 1024 * 1024, mime: 'video/webm' },
  '.mp3': { binary: true, maxBytes: 32 * 1024 * 1024, mime: 'audio/mpeg' },
  '.wav': { binary: true, maxBytes: 64 * 1024 * 1024, mime: 'audio/wav' },
};

function extOf(path: string): string {
  const idx = path.lastIndexOf('.');
  return idx >= 0 ? path.slice(idx).toLowerCase() : '';
}

export function assertRelativePath(value: unknown, allowedExts: Set<string>): string {
  if (typeof value !== 'string') throw new CanvasError('需要工作区相对路径', 400, 'invalid_path');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096 || /[\\\x00-\x1f:]/.test(trimmed) || trimmed.startsWith('/')) {
    throw new CanvasError('路径包含非法字符或为绝对路径', 400, 'invalid_path');
  }
  const parts = trimmed.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new CanvasError('路径不能包含空段、. 或 ..', 400, 'invalid_path');
  }
  const ext = extOf(trimmed);
  if (!allowedExts.has(ext)) {
    throw new CanvasError(`文件扩展名必须为 ${[...allowedExts].join(' / ')}`, 400, 'invalid_path');
  }
  return trimmed;
}

export function defaultCanvasPath(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `canvases/${slug || 'untitled'}.canvas`;
}

export function defaultImportedAssetPath(fileName: string): string {
  const rawExt = extOf(fileName);
  const ext = rawExt === '.jpeg' ? '.jpg' : rawExt;
  if (!ASSET_RULES[ext]) {
    throw new CanvasError(`不支持的文件类型：${rawExt || '(无扩展名)'}`, 400, 'invalid_path');
  }
  const base = fileName.slice(0, Math.max(0, fileName.length - rawExt.length));
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  return `canvases/${slug || 'asset'}-${stamp}${ext}`;
}

export interface ReadAssetResult {
  path: string;
  mime: string;
  mediaKind: MediaKind;
  binary: boolean;
  text?: string;
  base64?: string;
  bytes: number;
  hash: string;
}

export interface WorkspaceCanvasEntry {
  path: string;
  name: string;
  kind: 'file' | 'dir';
  bytes?: number;
  mtimeMs?: number;
}

export interface WorkspaceCanvasListResult {
  supported: boolean;
  entries: WorkspaceCanvasEntry[];
  truncated: boolean;
}

export interface CanvasWorkspaceIO {
  readCanvas(path: unknown): Promise<{ document: CanvasDocument; hash: string; path: string }>;
  saveCanvas(path: unknown, doc: CanvasDocument, expectedHash: string | null, guard: () => void): Promise<{ hash: string; path: string }>;
  listCanvases(options?: { prefix?: string; maxDepth?: number; maxEntries?: number }): Promise<WorkspaceCanvasListResult>;
  readAsset(path: unknown): Promise<ReadAssetResult>;
  saveAsset(
    path: unknown,
    payload: { text?: string; base64?: string },
    expectedHash: string | null,
    guard: () => void,
  ): Promise<{ path: string; hash: string; bytes: number; mime: string; mediaKind: MediaKind }>;
}

interface WorkspaceListBroker {
  call(
    method: 'workspace.list',
    input?: { prefix?: string; maxDepth?: number; maxEntries?: number },
  ): Promise<{ entries?: unknown[]; truncated?: boolean }>;
}

function isWorkspaceListUnsupported(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; reason?: unknown; message?: unknown };
  const haystack = `${String(e.code ?? '')} ${String(e.reason ?? '')} ${String(e.message ?? '')}`;
  return /method_denied|method_not_allowed|unknown_method|unsupported|not_implemented|unexpected broker/i.test(haystack);
}

const ALLOWED_ASSET_EXTS = new Set(Object.keys(ASSET_RULES));

export function createWorkspaceIO(broker: HostedBroker): CanvasWorkspaceIO {
  return {
    async readCanvas(rawPath) {
      const path = assertRelativePath(rawPath, new Set(['.canvas']));
      const result = (await broker.call('workspace.read', { path, maxBytes: MAX_CANVAS_BYTES })) as {
        text: string;
        hash: string;
      } | null;
      if (!result) throw new CanvasError(`画布文件不存在：${path}`, 404, 'not_found');
      let parsed: unknown;
      try {
        parsed = JSON.parse(result.text);
      } catch {
        throw new CanvasError(`画布文件不是有效 JSON：${path}`, 400, 'invalid_canvas');
      }
      return { document: normalizeCanvas(parsed), hash: result.hash, path };
    },

    async saveCanvas(rawPath, doc, expectedHash, guard) {
      const path = assertRelativePath(rawPath, new Set(['.canvas']));
      const text = toJsonCanvasString(doc);
      if (Buffer.byteLength(text, 'utf8') > MAX_CANVAS_BYTES) {
        throw new CanvasError('画布文件超过 8 MiB 上限', 413, 'too_large');
      }
      guard();
      const result = (await broker.call('workspace.commit', {
        path,
        text,
        expectedHash,
      })) as { hash: string };
      return { hash: result.hash, path };
    },

    async listCanvases(options = {}) {
      const maxDepth =
        typeof options.maxDepth === 'number' && Number.isFinite(options.maxDepth)
          ? Math.min(4, Math.max(1, Math.trunc(options.maxDepth)))
          : 4;
      const maxEntries =
        typeof options.maxEntries === 'number' && Number.isFinite(options.maxEntries)
          ? Math.min(500, Math.max(1, Math.trunc(options.maxEntries)))
          : 500;
      const prefix =
        typeof options.prefix === 'string' && options.prefix.trim()
          ? options.prefix.trim().replaceAll('\\', '/').replace(/^\.?\/+/, '')
          : undefined;
      if (prefix && (prefix.includes('..') || /[\x00-\x1f:]/.test(prefix))) {
        throw new CanvasError('Invalid prefix path', 400, 'invalid_path');
      }
      try {
        const res = await (broker as unknown as WorkspaceListBroker).call('workspace.list', {
          ...(prefix ? { prefix } : {}),
          maxDepth,
          maxEntries,
        });
        const rawEntries = Array.isArray(res?.entries) ? res.entries : [];
        const entries: WorkspaceCanvasEntry[] = [];
        for (const item of rawEntries) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          const rec = item as Record<string, unknown>;
          const path = typeof rec.path === 'string' ? rec.path.trim().replaceAll('\\', '/').replace(/^\.?\/+/, '') : '';
          const kind = rec.kind === 'dir' ? 'dir' : rec.kind === 'file' || rec.kind === undefined ? 'file' : null;
          if (!path || !kind || path.includes('..')) continue;
          if (kind === 'file' && !path.toLowerCase().endsWith('.canvas')) continue;
          const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : path.split('/').pop() || path;
          const bytes =
            typeof rec.bytes === 'number' && Number.isFinite(rec.bytes)
              ? rec.bytes
              : typeof rec.size === 'number' && Number.isFinite(rec.size)
                ? rec.size
                : undefined;
          entries.push({
            path,
            name,
            kind,
            ...(bytes !== undefined ? { bytes } : {}),
            ...(typeof rec.mtimeMs === 'number' && Number.isFinite(rec.mtimeMs) ? { mtimeMs: rec.mtimeMs } : {}),
          });
        }
        return { supported: true, entries, truncated: Boolean(res?.truncated) };
      } catch (err) {
        if (isWorkspaceListUnsupported(err)) {
          return { supported: false, entries: [], truncated: false };
        }
        throw err;
      }
    },

    async readAsset(rawPath) {
      const path = assertRelativePath(rawPath, ALLOWED_ASSET_EXTS);
      const ext = extOf(path);
      const rule = ASSET_RULES[ext]!;
      const result = (await broker.call('workspace.read', {
        path,
        encoding: rule.binary ? 'base64' : 'utf-8',
        maxBytes: rule.maxBytes,
      })) as { text?: string; base64?: string; bytes?: number; hash: string } | null;
      if (!result) throw new CanvasError(`资产文件不存在：${path}`, 404, 'not_found');
      const bytes = rule.binary
        ? (result.bytes ?? (result.base64 ? Buffer.from(result.base64, 'base64').length : 0))
        : Buffer.byteLength(result.text ?? '', 'utf8');
      return {
        path,
        mime: rule.mime,
        mediaKind: classifyFileMediaKind(path),
        binary: rule.binary,
        ...(rule.binary ? { base64: result.base64 ?? '' } : { text: result.text ?? '' }),
        bytes,
        hash: result.hash,
      };
    },

    async saveAsset(rawPath, payload, expectedHash, guard) {
      const path = assertRelativePath(rawPath, ALLOWED_ASSET_EXTS);
      const ext = extOf(path);
      const rule = ASSET_RULES[ext]!;
      let bytes = 0;
      if (rule.binary) {
        if (typeof payload.base64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(payload.base64)) {
          throw new CanvasError('无效的二进制 base64 内容', 400, 'invalid_input');
        }
        bytes = Buffer.from(payload.base64, 'base64').length;
      } else {
        if (typeof payload.text !== 'string') {
          throw new CanvasError('无效的文本文件内容', 400, 'invalid_input');
        }
        bytes = Buffer.byteLength(payload.text, 'utf8');
      }
      if (bytes <= 0 || bytes > rule.maxBytes) {
        throw new CanvasError(`资产文件大小超出限制（${bytes} bytes）`, 413, 'too_large');
      }
      guard();
      const result = (await broker.call('workspace.commit', {
        path,
        ...(rule.binary ? { base64: payload.base64 } : { text: payload.text }),
        expectedHash,
      })) as { hash: string };
      return {
        path,
        hash: result.hash,
        bytes,
        mime: rule.mime,
        mediaKind: classifyFileMediaKind(path),
      };
    },
  };
}
