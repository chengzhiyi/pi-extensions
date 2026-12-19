/**
 * Broker-backed workspace file helpers for `.pi3d` (UTF-8 JSON) and binary assets
 * (`.glb`, `.png`, `.mp4`, `.webm`). All path checks fail closed before broker IPC.
 */
import type { HostedBroker } from '@chengzhiyi/pi-web-protocol';
import {
  MAX_SCENE_BYTES,
  normalizeScene,
  normalizeSceneWithDiagnostics,
  Scene3DError,
  type NormalizeSceneDiagnostics,
  type Scene3DDocument,
} from '../contract/types.ts';

const ALLOWED_BINARY_EXTS = new Set(['.glb', '.png', '.mp4', '.webm']);
const ALLOWED_ASSET_EXTS = new Set(['.glb', '.png', '.jpg', '.jpeg', '.webp', '.hdr', '.mp4', '.webm']);
const MAX_BINARY_BYTES = 64 * 1024 * 1024;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

function assetMimeFromPath(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.glb')) return 'model/gltf-binary';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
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

export function defaultScenePath(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `scenes/${slug || 'stage-3d'}.pi3d`;
}

export function defaultExportPath(title: string, ext: 'png' | 'mp4' | 'webm' | 'glb'): string {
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

export interface SceneWorkspaceIO {
  readScene(path: unknown): Promise<{
    scene: Scene3DDocument;
    warnings: string[];
    diagnostics: NormalizeSceneDiagnostics;
    hash: string;
    path: string;
  }>;
  saveScene(path: unknown, scene: Scene3DDocument, expectedHash: string | null, guard: () => void): Promise<{ hash: string; path: string }>;
  readBinary(path: unknown): Promise<{ base64: string; bytes: number; hash: string; path: string }>;
  readAsset(path: unknown): Promise<{ base64: string; bytes: number; hash: string; path: string; mime: string }>;
  assetExists(path: unknown): Promise<boolean>;
  saveBinary(path: unknown, base64: string, expectedHash: string | null, guard: () => void): Promise<{ hash: string; bytes: number; path: string }>;
}

export function createWorkspaceIO(broker: HostedBroker): SceneWorkspaceIO {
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
      const norm = normalizeSceneWithDiagnostics(parsed);
      return {
        scene: norm.doc,
        warnings: norm.warnings,
        diagnostics: norm.diagnostics,
        hash: result.hash,
        path,
      };
    },

    async saveScene(rawPath, scene, expectedHash, guard) {
      const path = assertRelativePath(rawPath, new Set(['.pi3d']));
      const normalized = normalizeScene(scene);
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
      return { hash: result.hash, path };
    },

    async readBinary(rawPath) {
      const path = assertRelativePath(rawPath, ALLOWED_BINARY_EXTS);
      const maxBytes = path.toLowerCase().endsWith('.png') ? MAX_IMAGE_BYTES : MAX_BINARY_BYTES;
      const result = (await broker.call('workspace.read', {
        path,
        encoding: 'base64',
        maxBytes,
      })) as { base64: string; bytes: number; hash: string } | null;
      if (!result) throw new Scene3DError(`资产文件不存在：${path}`, 404, 'not_found');
      return { base64: result.base64, bytes: result.bytes, hash: result.hash, path };
    },

    async readAsset(rawPath) {
      const path = assertRelativePath(rawPath, ALLOWED_ASSET_EXTS);
      const lower = path.toLowerCase();
      const isImage = lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.webp');
      const maxBytes = isImage ? MAX_IMAGE_BYTES : MAX_BINARY_BYTES;
      const result = (await broker.call('workspace.read', {
        path,
        encoding: 'base64',
        maxBytes,
      })) as { base64: string; bytes: number; hash: string } | null;
      if (!result) throw new Scene3DError(`资产文件不存在：${path}`, 404, 'not_found');
      return {
        base64: result.base64,
        bytes: result.bytes,
        hash: result.hash,
        path,
        mime: assetMimeFromPath(path),
      };
    },

    async assetExists(rawPath) {
      try {
        const path = assertRelativePath(rawPath, ALLOWED_ASSET_EXTS);
        const result = await broker.call('workspace.read', {
          path,
          encoding: 'base64',
          maxBytes: MAX_BINARY_BYTES,
        });
        return result !== null && result !== undefined;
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
      const limit = path.toLowerCase().endsWith('.png') ? MAX_IMAGE_BYTES : MAX_BINARY_BYTES;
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
  };
}
