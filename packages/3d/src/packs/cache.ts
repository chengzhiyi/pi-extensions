/**
 * Local on-demand CC0 asset & 4K PBR material pack cache (`~/.pi-3d/packs/`).
 *
 * Security & offline invariants:
 * - Strict canonical-path containment inside `packsRoot` (rejects `..`, NUL, backslashes, symlink escape).
 * - Offline-first: returns cached manifests & verified map paths with ZERO network requests when present.
 * - Integrity verification via SHA-256 / MD5 when metadata provides checksums.
 * - Pure Node 22 built-ins (`node:fs`, `node:crypto`, `fetch`, `unzip` fallback) — zero npm runtime deps.
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rename, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  CURATED_CC0_PACKS,
  findCuratedPack,
  parsePackRef,
  type AssetPackSource,
  type CuratedPackEntry,
  type ParsedPackRef,
} from './registry.ts';

const execFileAsync = promisify(execFile);

export type PbrMapSlot = 'color' | 'normal' | 'roughness' | 'displacement' | 'ao';

export interface CachedPbrMapEntry {
  file: string;
  md5?: string;
  sha256?: string;
  url?: string;
}

export interface CachedPackManifest {
  source: AssetPackSource;
  assetId: string;
  resolution: string;
  license: string;
  cachedAt?: string;
  maps?: Partial<Record<PbrMapSlot, CachedPbrMapEntry | string>>;
  extensionRoot?: string;
  entryBlend?: string;
  files?: string[];
}

export interface PackStatusResult {
  ref: string;
  source: AssetPackSource;
  assetId: string;
  resolution: string;
  cached: boolean;
  cacheDir: string;
  license: string;
  maps: Partial<Record<PbrMapSlot, string>>;
  entryBlend?: string;
  missingFiles: string[];
}

export interface PackSyncOptions {
  packsRoot?: string;
  fetchImpl?: typeof fetch;
  /** Skip network download and throw if not already cached locally. */
  offlineOnly?: boolean;
}

export function resolvePacksRoot(override?: string): string {
  const raw = override?.trim() || process.env.PI3D_PACKS_DIR?.trim() || join(homedir(), '.pi-3d', 'packs');
  return resolve(raw);
}

/**
 * Strictly jail a relative path inside `root`, rejecting traversal, backslashes, NUL bytes,
 * and symlink escape outside the real root directory.
 */
export async function resolveJailedCachePath(root: string, ...segments: string[]): Promise<string> {
  const normalizedRoot = resolve(root);
  await mkdir(normalizedRoot, { recursive: true });
  const realRoot = await realpath(normalizedRoot);

  for (const seg of segments) {
    if (!seg || seg.includes('\0') || seg.includes('\\') || seg.startsWith('/')) {
      throw new Error(`Unsafe cache path segment: "${seg}"`);
    }
    if (seg.split('/').some((p) => p === '..' || p === '.' || p === '')) {
      throw new Error(`Path traversal rejected in cache segment: "${seg}"`);
    }
  }

  const candidate = resolve(realRoot, ...segments);
  const rel = relative(realRoot, candidate);
  if (rel.startsWith('..') || rel === '' || rel.includes(`..${sep}`)) {
    throw new Error(`Cache path escapes root: "${candidate}"`);
  }

  // Verify existing parent / target does not escape via symlink
  let probe = candidate;
  while (probe !== realRoot) {
    try {
      const rp = await realpath(probe);
      if (rp !== realRoot && !rp.startsWith(realRoot + sep)) {
        throw new Error(`Symlink escape detected in cache path: "${candidate}"`);
      }
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        const parent = dirname(probe);
        if (parent === probe) break;
        probe = parent;
        continue;
      }
      throw err;
    }
  }

  return candidate;
}

export function packSubdirSegments(parsed: ParsedPackRef): string[] {
  if (parsed.source === 'mpfb') {
    return ['mpfb', 'extension', 'mpfb'];
  }
  if (parsed.source === 'blender-studio') {
    return ['blender-studio', parsed.assetId];
  }
  return ['pbr', parsed.source, parsed.assetId, parsed.resolution];
}

async function fileExistsNonEmpty(filePath: string): Promise<boolean> {
  try {
    const st = await stat(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

async function findFirstBlendInDir(dir: string, depth = 0): Promise<string | undefined> {
  if (depth > 3) return undefined;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of sorted) {
    if (ent.isFile() && ent.name.toLowerCase().endsWith('.blend')) {
      const full = join(dir, ent.name);
      if (await fileExistsNonEmpty(full)) return full;
    }
  }
  for (const ent of sorted) {
    if (ent.isDirectory() && !ent.name.startsWith('.') && ent.name !== '__MACOSX') {
      const nested = await findFirstBlendInDir(join(dir, ent.name), depth + 1);
      if (nested) return nested;
    }
  }
  return undefined;
}

/**
 * Scan a PBR pack cache directory and recognize both normalized filenames (`color.jpg`, `normal.jpg`)
 * and ambientCG / Poly Haven native naming (`*_Color.jpg`, `*_NormalGL.jpg`, `*_Roughness.jpg`, `*_Displacement.jpg`).
 */
export async function discoverPbrMapsInDir(cacheDir: string): Promise<Partial<Record<PbrMapSlot, string>>> {
  const maps: Partial<Record<PbrMapSlot, string>> = {};
  let entries: string[];
  try {
    entries = (await readdir(cacheDir)).sort();
  } catch {
    return maps;
  }
  const isImage = (name: string) => /\.(jpe?g|png|webp|exr|tif?f)$/i.test(name);
  for (const name of entries) {
    if (!isImage(name)) continue;
    const full = join(cacheDir, name);
    if (!(await fileExistsNonEmpty(full))) continue;
    const low = name.toLowerCase();
    if (!maps.color && (low.includes('_color.') || low.includes('_diffuse.') || /^color\./.test(low) || low.includes('_diff_'))) {
      maps.color = full;
    } else if (
      !maps.normal &&
      (low.includes('_normalgl.') || low.includes('_nor_gl') || low.includes('_normal.') || /^normal\./.test(low))
    ) {
      maps.normal = full;
    } else if (!maps.roughness && (low.includes('_roughness.') || low.includes('_rough') || /^roughness\./.test(low))) {
      maps.roughness = full;
    } else if (
      !maps.displacement &&
      (low.includes('_displacement.') || low.includes('_disp') || low.includes('_height.') || /^displacement\./.test(low))
    ) {
      maps.displacement = full;
    } else if (!maps.ao && (low.includes('_ambientocclusion.') || low.includes('_ao.') || low.includes('_ao_'))) {
      maps.ao = full;
    }
  }
  return maps;
}

export async function inspectCachedPack(
  ref: string,
  options: { packsRoot?: string; resolution?: string } = {},
): Promise<PackStatusResult> {
  const parsed = parsePackRef(ref, options.resolution);
  const root = resolvePacksRoot(options.packsRoot);
  const cacheDir = await resolveJailedCachePath(root, ...packSubdirSegments(parsed));
  const curated = findCuratedPack(parsed.source, parsed.assetId);
  const license = curated?.license ?? 'CC0';

  if (parsed.source === 'mpfb') {
    const initPy = join(cacheDir, '__init__.py');
    const ok = await fileExistsNonEmpty(initPy);
    return {
      ref: parsed.canonicalId,
      source: parsed.source,
      assetId: parsed.assetId,
      resolution: parsed.resolution,
      cached: ok,
      cacheDir,
      license,
      maps: {},
      missingFiles: ok ? [] : ['__init__.py'],
    };
  }

  if (parsed.source === 'blender-studio') {
    let entryBlend: string | undefined;
    const marker = join(cacheDir, 'pack.json');
    if (await fileExistsNonEmpty(marker)) {
      try {
        const manifest = JSON.parse(await readFile(marker, 'utf8')) as CachedPackManifest;
        if (manifest.entryBlend && !manifest.entryBlend.includes('..') && !manifest.entryBlend.startsWith('/')) {
          const cand = join(cacheDir, manifest.entryBlend);
          if (await fileExistsNonEmpty(cand)) entryBlend = cand;
        }
      } catch {
        // Fall through to directory discovery
      }
    }
    if (!entryBlend && curated?.entryBlend) {
      const direct = join(cacheDir, curated.entryBlend);
      if (await fileExistsNonEmpty(direct)) {
        entryBlend = direct;
      } else {
        // Also check flat legacy layout `<packsRoot>/blender-studio/<entryBlend>` for direct `.blend` files
        const flat = await resolveJailedCachePath(root, 'blender-studio', curated.entryBlend).catch(() => '');
        if (flat && (await fileExistsNonEmpty(flat))) {
          entryBlend = flat;
        }
      }
    }
    if (!entryBlend) {
      entryBlend = await findFirstBlendInDir(cacheDir);
    }
    const ok = Boolean(entryBlend);
    return {
      ref: parsed.canonicalId,
      source: parsed.source,
      assetId: parsed.assetId,
      resolution: parsed.resolution,
      cached: ok,
      cacheDir,
      license,
      maps: {},
      ...(entryBlend ? { entryBlend } : {}),
      missingFiles: ok ? [] : [curated?.entryBlend ?? 'pack.json'],
    };
  }

  const manifestPath = join(cacheDir, 'pack.json');
  const maps: Partial<Record<PbrMapSlot, string>> = {};
  const missingFiles: string[] = [];

  if (!(await fileExistsNonEmpty(manifestPath))) {
    const discovered = await discoverPbrMapsInDir(cacheDir);
    const hasDiscovered = Object.keys(discovered).length > 0;
    return {
      ref: parsed.canonicalId,
      source: parsed.source,
      assetId: parsed.assetId,
      resolution: parsed.resolution,
      cached: hasDiscovered,
      cacheDir,
      license,
      maps: discovered,
      missingFiles: hasDiscovered ? [] : ['pack.json'],
    };
  }

  try {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as CachedPackManifest;
    const rawMaps = manifest.maps ?? {};
    for (const slot of ['color', 'normal', 'roughness', 'displacement', 'ao'] as const) {
      const entry = rawMaps[slot];
      if (!entry) continue;
      const fname = typeof entry === 'string' ? entry : entry.file;
      if (!fname || fname.includes('/') || fname.includes('\\') || fname.includes('..')) {
        missingFiles.push(slot);
        continue;
      }
      const full = join(cacheDir, fname);
      if (await fileExistsNonEmpty(full)) {
        maps[slot] = full;
      } else {
        missingFiles.push(fname);
      }
    }
    if (Object.keys(maps).length === 0) {
      const discovered = await discoverPbrMapsInDir(cacheDir);
      Object.assign(maps, discovered);
    }
    const cached = Object.keys(maps).length > 0 && missingFiles.length === 0;
    return {
      ref: parsed.canonicalId,
      source: parsed.source,
      assetId: parsed.assetId,
      resolution: parsed.resolution,
      cached,
      cacheDir,
      license: manifest.license || license,
      maps,
      missingFiles,
    };
  } catch {
    return {
      ref: parsed.canonicalId,
      source: parsed.source,
      assetId: parsed.assetId,
      resolution: parsed.resolution,
      cached: false,
      cacheDir,
      license,
      maps: {},
      missingFiles: ['pack.json'],
    };
  }
}

export async function listCuratedPackStatuses(packsRoot?: string): Promise<Array<CuratedPackEntry & { cached: boolean; cacheDir: string }>> {
  const results: Array<CuratedPackEntry & { cached: boolean; cacheDir: string }> = [];
  for (const entry of CURATED_CC0_PACKS) {
    const st = await inspectCachedPack(entry.id, { packsRoot, resolution: entry.defaultResolution });
    results.push({ ...entry, cached: st.cached, cacheDir: st.cacheDir });
  }
  return results;
}

async function downloadFileVerified(
  url: string,
  destPath: string,
  fetchImpl: typeof fetch,
  expectedHash?: { algorithm: 'sha256' | 'md5'; hex: string },
): Promise<void> {
  await mkdir(dirname(destPath), { recursive: true });
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': 'pi-3d-pack-cache/1.0' },
  });
  if (!res.ok) {
    throw new Error(`Pack download failed (${res.status} ${res.statusText}): ${url}`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length === 0) {
    throw new Error(`Pack download returned empty body: ${url}`);
  }
  if (expectedHash?.hex) {
    const actual = createHash(expectedHash.algorithm).update(bytes).digest('hex').toLowerCase();
    if (actual !== expectedHash.hex.toLowerCase()) {
      throw new Error(
        `Integrity mismatch (${expectedHash.algorithm}) for ${url}: expected ${expectedHash.hex}, got ${actual}`,
      );
    }
  }
  const tmpPath = `${destPath}.part-${Date.now()}`;
  await writeFile(tmpPath, bytes);
  await rename(tmpPath, destPath);
}

/**
 * Sync a CC0 PBR or base-mesh pack on demand into `~/.pi-3d/packs/`.
 * Offline-first: returns immediately without network calls if already cached and verified.
 */
export async function syncAssetPack(
  ref: string,
  options: PackSyncOptions & { resolution?: string } = {},
): Promise<PackStatusResult> {
  const existing = await inspectCachedPack(ref, {
    packsRoot: options.packsRoot,
    resolution: options.resolution,
  });
  if (existing.cached) {
    return existing;
  }
  if (options.offlineOnly) {
    throw new Error(`Pack "${existing.ref}" is not cached locally and offlineOnly=true`);
  }

  const parsed = parsePackRef(ref, options.resolution);
  const root = resolvePacksRoot(options.packsRoot);
  const fetchImpl = options.fetchImpl ?? fetch;
  const cacheDir = existing.cacheDir;
  await mkdir(cacheDir, { recursive: true });

  if (parsed.source === 'polyhaven') {
    const metaRes = await fetchImpl(`https://api.polyhaven.com/files/${encodeURIComponent(parsed.assetId)}`, {
      headers: { 'User-Agent': 'pi-3d-pack-cache/1.0' },
    });
    if (!metaRes.ok) {
      throw new Error(`Poly Haven metadata lookup failed (${metaRes.status}) for "${parsed.assetId}"`);
    }
    const meta = (await metaRes.json()) as Record<string, Record<string, Record<string, { url: string; md5?: string }>>>;
    const manifest: CachedPackManifest = {
      source: 'polyhaven',
      assetId: parsed.assetId,
      resolution: parsed.resolution,
      license: 'CC0',
      cachedAt: new Date().toISOString(),
      maps: {},
    };
    const slotMap: Array<[string, PbrMapSlot]> = [
      ['Diffuse', 'color'],
      ['nor_gl', 'normal'],
      ['Rough', 'roughness'],
      ['Displacement', 'displacement'],
      ['AO', 'ao'],
    ];
    for (const [apiKey, slot] of slotMap) {
      const byRes = meta[apiKey]?.[parsed.resolution];
      if (!byRes) continue;
      const fmt = byRes.jpg ? 'jpg' : byRes.png ? 'png' : Object.keys(byRes)[0];
      if (!fmt || !byRes[fmt]?.url) continue;
      const info = byRes[fmt]!;
      const fname = `${parsed.assetId}_${slot}_${parsed.resolution}.${fmt}`;
      const dest = await resolveJailedCachePath(root, ...packSubdirSegments(parsed), fname);
      await downloadFileVerified(
        info.url,
        dest,
        fetchImpl,
        info.md5 ? { algorithm: 'md5', hex: info.md5 } : undefined,
      );
      manifest.maps![slot] = { file: fname, md5: info.md5, url: info.url };
    }
    if (Object.keys(manifest.maps ?? {}).length === 0) {
      throw new Error(`Poly Haven asset "${parsed.assetId}" has no maps for resolution "${parsed.resolution}"`);
    }
    await writeFile(join(cacheDir, 'pack.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    return inspectCachedPack(ref, { packsRoot: root, resolution: parsed.resolution });
  }

  if (parsed.source === 'ambientcg') {
    const zipName = `${parsed.assetId}_${parsed.resolution}.zip`;
    const zipPath = await resolveJailedCachePath(root, 'downloads', zipName);
    if (!(await fileExistsNonEmpty(zipPath))) {
      await downloadFileVerified(
        `https://ambientcg.com/get?file=${encodeURIComponent(zipName)}`,
        zipPath,
        fetchImpl,
      );
    }
    await execFileAsync('unzip', ['-q', '-o', zipPath, '-d', cacheDir]);
    const entries = await readdir(cacheDir);
    const maps: Partial<Record<PbrMapSlot, string>> = {};
    for (const name of entries.sort()) {
      const low = name.toLowerCase();
      if (low.includes('_color.')) maps.color = name;
      else if (low.includes('_normalgl.')) maps.normal = name;
      else if (low.includes('_roughness.')) maps.roughness = name;
      else if (low.includes('_displacement.')) maps.displacement = name;
      else if (low.includes('_ambientocclusion.')) maps.ao = name;
    }
    const manifest: CachedPackManifest = {
      source: 'ambientcg',
      assetId: parsed.assetId,
      resolution: parsed.resolution,
      license: 'CC0',
      cachedAt: new Date().toISOString(),
      maps,
    };
    await writeFile(join(cacheDir, 'pack.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    return inspectCachedPack(ref, { packsRoot: root, resolution: parsed.resolution });
  }

  // Archive or direct `.blend` packs (`mpfb`, `blender-studio`)
  const curated = findCuratedPack(parsed.source, parsed.assetId);
  if (!curated?.archiveUrl) {
    throw new Error(`No archive URL registered for pack "${parsed.canonicalId}"`);
  }

  const isDirectBlend = curated.archiveUrl.toLowerCase().endsWith('.blend');
  if (parsed.source === 'blender-studio' && isDirectBlend) {
    const blendName = curated.entryBlend || `${parsed.assetId}.blend`;
    const destBlend = await resolveJailedCachePath(root, ...packSubdirSegments(parsed), blendName);
    if (!(await fileExistsNonEmpty(destBlend))) {
      await downloadFileVerified(
        curated.archiveUrl,
        destBlend,
        fetchImpl,
        curated.sha256 ? { algorithm: 'sha256', hex: curated.sha256 } : undefined,
      );
    }
    const manifest: CachedPackManifest = {
      source: parsed.source,
      assetId: parsed.assetId,
      resolution: parsed.resolution,
      license: curated.license,
      cachedAt: new Date().toISOString(),
      entryBlend: blendName,
      files: [blendName],
    };
    await writeFile(join(cacheDir, 'pack.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    return inspectCachedPack(ref, { packsRoot: root, resolution: parsed.resolution });
  }

  const zipName = `${parsed.assetId}.zip`;
  const zipPath = await resolveJailedCachePath(root, 'downloads', zipName);
  if (!(await fileExistsNonEmpty(zipPath))) {
    await downloadFileVerified(
      curated.archiveUrl,
      zipPath,
      fetchImpl,
      curated.sha256 ? { algorithm: 'sha256', hex: curated.sha256 } : undefined,
    );
  }
  await execFileAsync('unzip', ['-q', '-o', zipPath, '-d', cacheDir]);
  if (parsed.source === 'mpfb') {
    // Expose MPFB as a clean isolated Blender 4.2+/5.x extension repository (`BLENDER_USER_EXTENSIONS`)
    const extRepo = await resolveJailedCachePath(root, 'mpfb', 'blender_extensions', 'user_default');
    await mkdir(extRepo, { recursive: true });
    const linkTarget = join(extRepo, 'mpfb');
    try {
      await symlink(cacheDir, linkTarget);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  } else {
    const files = await readdir(cacheDir);
    const foundBlendAbs = await findFirstBlendInDir(cacheDir);
    const relBlend = foundBlendAbs ? relative(cacheDir, foundBlendAbs).split(sep).join('/') : curated.entryBlend;
    const manifest: CachedPackManifest = {
      source: parsed.source,
      assetId: parsed.assetId,
      resolution: parsed.resolution,
      license: curated.license,
      cachedAt: new Date().toISOString(),
      ...(relBlend ? { entryBlend: relBlend } : {}),
      files,
    };
    await writeFile(join(cacheDir, 'pack.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }
  return inspectCachedPack(ref, { packsRoot: root, resolution: parsed.resolution });
}
