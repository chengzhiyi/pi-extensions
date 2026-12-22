/**
 * Lazy-loaded bundled starter presets and GLB binary assets for `@chengzhiyi/pi-3d`.
 * Stored as controlled JSON resources under `dist/presets/` so startup stays fast and 100% offline.
 */
import { readFile } from 'node:fs/promises';
import { normalizeScene, Scene3DError, type Scene3DDocument, type StarterPresetId } from '../contract/types.ts';

export type BundledPresetId = 'palm-light' | 'ev-showroom';

export const BUNDLED_PRESET_IDS: readonly BundledPresetId[] = ['palm-light', 'ev-showroom'];

export function isBundledPresetId(value: string): value is BundledPresetId {
  return value === 'palm-light' || value === 'ev-showroom';
}

export function isStarterPresetId(value: string): value is StarterPresetId {
  return (
    value === 'blank' ||
    value === 'palm-light' ||
    value === 'ev-showroom' ||
    value === 'hero-stage' ||
    value === 'arch-layers' ||
    value === 'kinetic-showcase'
  );
}

const sceneCache = new Map<BundledPresetId, Scene3DDocument>();
const glbCache = new Map<string, { path: string; base64: string; bytes: number }>();

async function readPresetJson(relativePath: string): Promise<string> {
  const candidates = [
    new URL(`./presets/${relativePath}`, import.meta.url),
    new URL(`../assets/presets/${relativePath}`, import.meta.url),
    new URL(`../../src/assets/presets/${relativePath}`, import.meta.url),
  ];
  let lastErr: unknown = null;
  for (const url of candidates) {
    try {
      return await readFile(url, 'utf8');
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Scene3DError(
    `找不到内置示例资源：${relativePath} (${lastErr instanceof Error ? lastErr.message : String(lastErr)})`,
    404,
    'preset_not_found',
  );
}

export async function loadBundledPresetScene(preset: BundledPresetId, title?: string): Promise<Scene3DDocument> {
  let base = sceneCache.get(preset);
  if (!base) {
    const raw = await readPresetJson(`${preset}-scene.json`);
    base = normalizeScene(JSON.parse(raw));
    sceneCache.set(preset, base);
  }
  const cloned = structuredClone(base);
  if (title && title.trim()) {
    cloned.title = title.trim();
  }
  return cloned;
}

export async function readBundledGlbAsset(
  assetPath: string,
): Promise<{ path: string; base64: string; bytes: number }> {
  const match = /^builtin:(palm-light|ev-showroom)\/([\w.-]+\.glb)$/.exec(assetPath);
  if (!match) {
    throw new Scene3DError(`不支持的内置 3D 资源路径：${assetPath}`, 404, 'asset_not_found');
  }
  const [, presetDir, fileName] = match;
  const cached = glbCache.get(assetPath);
  if (cached) return cached;
  const raw = await readPresetJson(`${presetDir}/${fileName}.json`);
  const parsed = JSON.parse(raw) as { base64?: unknown; parts?: unknown };
  let base64 = typeof parsed.base64 === 'string' ? parsed.base64 : '';
  if (!base64 && Array.isArray(parsed.parts) && parsed.parts.length > 0) {
    const chunks: string[] = [];
    for (const partName of parsed.parts) {
      if (typeof partName !== 'string' || !/^[\w.-]+\.json$/.test(partName)) {
        throw new Scene3DError(`内置 3D 模型分片名无效：${assetPath}`, 500, 'asset_invalid');
      }
      const partRaw = await readPresetJson(`${presetDir}/${partName}`);
      const partParsed = JSON.parse(partRaw) as { part?: unknown };
      if (typeof partParsed.part !== 'string') {
        throw new Scene3DError(`内置 3D 模型分片无效：${partName}`, 500, 'asset_invalid');
      }
      chunks.push(partParsed.part);
    }
    base64 = chunks.join('');
  }
  if (!base64) {
    throw new Scene3DError(`内置 3D 模型数据无效：${assetPath}`, 500, 'asset_invalid');
  }
  const entry = {
    path: assetPath,
    base64,
    bytes: Buffer.byteLength(base64, 'base64'),
  };
  glbCache.set(assetPath, entry);
  return entry;
}
