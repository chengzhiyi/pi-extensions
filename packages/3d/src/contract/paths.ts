/**
 * Pure POSIX workspace & relative-to-scene asset path helpers for `@chengzhiyi/pi-3d`.
 * Zero Node-only imports so Node runtime and browser Stage3DEngine share identical path resolution.
 */

export type WorkspaceAssetCategory =
  | 'scenes'
  | 'characters'
  | 'environments'
  | 'props'
  | 'materials'
  | 'motions'
  | 'expressions'
  | 'cameras'
  | 'audio'
  | 'other';

export interface WorkspaceAssetEntry {
  path: string;
  name: string;
  ext: string;
  category: WorkspaceAssetCategory;
  size?: number;
}

export function dirnamePosix(filePath: string | null | undefined): string {
  if (typeof filePath !== 'string') return '';
  const trimmed = filePath.trim().replace(/^\/+/, '');
  const idx = trimmed.lastIndexOf('/');
  return idx <= 0 ? '' : trimmed.slice(0, idx);
}

/**
 * Resolve a relative path against `baseDir` (both POSIX, relative to workspace root).
 * Fails closed (`null`) if the path contains schemes, backslashes, control chars,
 * leading `/`, empty segments, or traverses above the workspace root.
 */
export function resolveRelativeInsideWorkspace(rawPath: string, baseDir = ''): string | null {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (
    !trimmed ||
    trimmed.length > 4096 ||
    /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ||
    trimmed.startsWith('/') ||
    /[\\\x00-\x1f:]/.test(trimmed)
  ) {
    return null;
  }

  const stack: string[] = [];
  if (baseDir) {
    for (const seg of baseDir.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') return null;
      stack.push(seg);
    }
  }

  const parts = trimmed.split('/');
  for (const part of parts) {
    if (!part) return null;
    if (part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(part);
  }

  if (stack.length === 0) return null;
  return stack.join('/');
}

/**
 * Return ordered workspace-root-relative candidate paths for an asset reference inside a `.pi3d` scene.
 * - First resolves relative to the opened `.pi3d` file's parent directory (strictly inside workspace root).
 * - For non-dot-prefixed paths (e.g. `scenes/albedo.png` or `hero.glb`), also includes workspace-root
 *   fallback so legacy workspace-root paths and moved scene folders both work seamlessly.
 */
export function resolveSceneAssetCandidates(
  assetRef: string,
  sceneWorkspacePath?: string | null,
): string[] {
  if (typeof assetRef !== 'string') return [];
  const trimmed = assetRef.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('local://')) return [];

  const baseDir = dirnamePosix(sceneWorkspacePath);
  const candidates: string[] = [];
  const add = (p: string | null) => {
    if (p && !candidates.includes(p)) candidates.push(p);
  };

  if (trimmed.startsWith('./') || trimmed.startsWith('../')) {
    add(resolveRelativeInsideWorkspace(trimmed, baseDir));
    return candidates;
  }

  if (baseDir) {
    const firstSeg = trimmed.split('/')[0];
    const baseFirstSeg = baseDir.split('/')[0];
    if (trimmed.includes('/') && firstSeg === baseFirstSeg) {
      // Legacy workspace-root path (e.g. `scenes/model.glb` inside `scenes/shot.pi3d`): check root first to avoid spurious `scenes/scenes/...` 404
      add(resolveRelativeInsideWorkspace(trimmed, ''));
      add(resolveRelativeInsideWorkspace(trimmed, baseDir));
      return candidates;
    }
    add(resolveRelativeInsideWorkspace(trimmed, baseDir));
  }
  add(resolveRelativeInsideWorkspace(trimmed, ''));
  return candidates;
}

export function isSafeSceneAssetRef(
  raw: unknown,
  allowedExts: Set<string>,
  sceneWorkspacePath?: string | null,
): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return false;
  const candidates = resolveSceneAssetCandidates(trimmed, sceneWorkspacePath);
  if (candidates.length === 0) return false;
  const lower = trimmed.toLowerCase();
  return [...allowedExts].some((ext) => lower.endsWith(ext));
}

export function encodeWorkspaceAssetUrl(base: string, workspaceRelPath: string): string {
  const cleanBase = base.replace(/\/+$/, '');
  const encoded = workspaceRelPath
    .replace(/^\/+/, '')
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `${cleanBase}/${encoded}`;
}

export function sanitizeWorkspaceDir(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  return resolveRelativeInsideWorkspace(trimmed, '');
}

export function classifyWorkspaceAssetCategory(relPath: string): WorkspaceAssetCategory {
  const lower = relPath.toLowerCase();
  const segments = lower.split('/');
  const hasDir = (names: string[]) => segments.slice(0, -1).some((s) => names.includes(s));

  if (lower.endsWith('.pi3d')) return 'scenes';
  if (/\.(mp3|wav|ogg|m4a)$/.test(lower) || hasDir(['audio', 'sound', 'sounds', 'sfx', 'vo', 'voice'])) {
    return 'audio';
  }
  if (hasDir(['characters', 'character', 'actors', 'avatars', 'rigs'])) return 'characters';
  if (hasDir(['environments', 'environment', 'env', 'envs', 'stages', 'sets', 'hdri', 'ibl'])) return 'environments';
  if (hasDir(['motions', 'motion', 'animations', 'anim', 'clips'])) return 'motions';
  if (hasDir(['expressions', 'expression', 'poses', 'pose', 'presets'])) return 'expressions';
  if (hasDir(['cameras', 'camera', 'cams'])) return 'cameras';
  if (hasDir(['materials', 'material', 'textures', 'texture', 'tex', 'maps'])) return 'materials';
  if (hasDir(['props', 'prop', 'models', 'assets'])) return 'props';

  if (lower.endsWith('.hdr')) return 'environments';
  if (/\.(png|jpe?g|webp)$/.test(lower)) return 'materials';
  if (/\.(glb|gltf|obj|stl)$/.test(lower)) return 'props';
  if (hasDir(['scenes', 'scene'])) return 'scenes';
  return 'other';
}
