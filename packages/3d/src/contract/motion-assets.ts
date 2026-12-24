// Cross-project portable versioned motion assets built directly on semantic retargeting (#57).
// Guarantees strictly relative paths (zero machine absolute paths), SHA-256 content addressing,
// disconnected-project portability, instance isolation, explicit version upgrade & bit-exact rollback.

import type { Vec3 } from './types.ts';
import type { CharacterRigDefinition } from './animation.ts';
import {
  retargetMotionClip,
  type RetargetOptions,
  type RetargetResult,
  type RetargetSourceClipInput,
} from './retarget.ts';

export const MOTION_ASSET_SCHEMA = 'pi3d-motion-asset/v1' as const;

export type MotionAssetVerificationStatus = 'verified' | 'unverified';

export interface MotionAssetVersionEntry {
  version: string;
  createdAtIso: string;
  sha256: string;
  /** Strictly workspace-relative path to the version payload JSON (never absolute!). */
  relativePayloadPath: string;
  verificationStatus: MotionAssetVerificationStatus;
  tags: string[];
  notes?: string;
}

export interface MotionAssetManifest {
  schema: typeof MOTION_ASSET_SCHEMA;
  assetId: string;
  name: string;
  kind: 'walk' | 'hold' | 'gesture' | 'custom';
  latestVersion: string;
  versions: MotionAssetVersionEntry[];
  /** Strictly relative dependency list (e.g. `["payloads/v1.json"]`). */
  dependencies: Array<{ relativePath: string; sha256: string }>;
}

export interface MotionAssetCatalogItem {
  assetId: string;
  name: string;
  kind: MotionAssetManifest['kind'];
  latestVersion: string;
  latestSha256: string;
  verificationStatus: MotionAssetVerificationStatus;
  sourceChangedForInstance?: boolean;
  missingDependencies: string[];
}

export interface MotionAssetInstance {
  instanceId: string;
  assetId: string;
  pinnedVersion: string;
  pinnedSha256: string;
  targetRigId: string;
  speedScale: number;
  targetContactOverrides: Record<string, Vec3>;
  manualMappingOverrides: Record<string, string>;
  retargetResult: RetargetResult;
  /** Rollback history preserving prior pinned version + exact retarget result snapshot. */
  history: Array<{
    pinnedVersion: string;
    pinnedSha256: string;
    retargetResult: RetargetResult;
  }>;
}

/** Portable in-memory / filesystem-serializable workspace asset package (strictly relative paths). */
export interface PortableMotionAssetArchive {
  schema: typeof MOTION_ASSET_SCHEMA;
  manifestPath: string;
  files: Record<string, string>;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256Hex(content: string): string {
  const bytes = new TextEncoder().encode(content);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('');
}

export function isStrictlyRelativeSafePath(relPath: string): boolean {
  if (!relPath || typeof relPath !== 'string') return false;
  if (relPath.startsWith('/') || relPath.startsWith('\\')) return false;
  if (/^[a-zA-Z]:[\\/]/.test(relPath)) return false; // Windows drive
  const parts = relPath.replace(/\\/g, '/').split('/');
  if (parts.some((p) => p === '..' || p === '' || p === '.')) return false;
  return true;
}

function assertNoAbsolutePathsInJson(jsonStr: string): void {
  if (/(\/Users\/|\/home\/|\/var\/|\/tmp\/|[A-Za-z]:\\\\)/.test(jsonStr)) {
    throw new Error('Portable motion asset manifest must not contain machine absolute paths.');
  }
}

export class LocalMotionAssetLibrary {
  private readonly manifests = new Map<string, MotionAssetManifest>();
  private readonly files = new Map<string, string>();
  private readonly instances = new Map<string, MotionAssetInstance>();

  /** Save a new version of a motion clip into the local portable library (strictly relative paths). */
  saveAssetVersion(params: {
    assetId: string;
    name: string;
    kind: MotionAssetManifest['kind'];
    version: string;
    source: RetargetSourceClipInput;
    verificationStatus: MotionAssetVerificationStatus;
    tags?: string[];
    notes?: string;
  }): MotionAssetManifest {
    const payloadRelPath = `motion-assets/${params.assetId}/versions/${params.version}.json`;
    if (!isStrictlyRelativeSafePath(payloadRelPath)) {
      throw new Error(`Invalid relative payload path: ${payloadRelPath}`);
    }
    const payloadJson = JSON.stringify(structuredClone(params.source));
    assertNoAbsolutePathsInJson(payloadJson);
    const digest = sha256Hex(payloadJson);
    this.files.set(payloadRelPath, payloadJson);

    const existing = this.manifests.get(params.assetId);
    const entry: MotionAssetVersionEntry = {
      version: params.version,
      createdAtIso: '2026-12-25T00:00:00Z',
      sha256: digest,
      relativePayloadPath: payloadRelPath,
      verificationStatus: params.verificationStatus,
      tags: [...(params.tags ?? [])],
      ...(params.notes ? { notes: params.notes } : {}),
    };

    const nextManifest: MotionAssetManifest = existing
      ? {
          ...existing,
          name: params.name,
          latestVersion: params.version,
          versions: [...existing.versions.filter((v) => v.version !== params.version), entry],
          dependencies: [
            ...existing.dependencies.filter((d) => d.relativePath !== payloadRelPath),
            { relativePath: payloadRelPath, sha256: digest },
          ],
        }
      : {
          schema: MOTION_ASSET_SCHEMA,
          assetId: params.assetId,
          name: params.name,
          kind: params.kind,
          latestVersion: params.version,
          versions: [entry],
          dependencies: [{ relativePath: payloadRelPath, sha256: digest }],
        };

    const manifestPath = `motion-assets/${params.assetId}/manifest.json`;
    const manifestJson = JSON.stringify(nextManifest, null, 2);
    assertNoAbsolutePathsInJson(manifestJson);
    this.manifests.set(params.assetId, nextManifest);
    this.files.set(manifestPath, manifestJson);
    return structuredClone(nextManifest);
  }

  /** Export a self-contained portable archive with strictly relative paths & SHA-256 verification. */
  exportPortableArchive(assetId: string): PortableMotionAssetArchive {
    const manifest = this.manifests.get(assetId);
    if (!manifest) throw new Error(`Unknown motion asset "${assetId}".`);
    const manifestPath = `motion-assets/${assetId}/manifest.json`;
    const outFiles: Record<string, string> = {};
    outFiles[manifestPath] = JSON.stringify(manifest, null, 2);
    for (const dep of manifest.dependencies) {
      if (!isStrictlyRelativeSafePath(dep.relativePath)) {
        throw new Error(`Unsafe dependency path "${dep.relativePath}".`);
      }
      const content = this.files.get(dep.relativePath);
      if (content === undefined) {
        throw new Error(`Missing dependency file "${dep.relativePath}" while exporting "${assetId}".`);
      }
      outFiles[dep.relativePath] = content;
    }
    assertNoAbsolutePathsInJson(JSON.stringify(outFiles));
    return { schema: MOTION_ASSET_SCHEMA, manifestPath, files: outFiles };
  }

  /** Import a portable archive into a disconnected project library, verifying relative paths & SHA-256. */
  importPortableArchive(archive: PortableMotionAssetArchive): {
    ok: boolean;
    assetId?: string;
    missingDependencies: string[];
    errors: string[];
  } {
    const errors: string[] = [];
    const missingDependencies: string[] = [];
    if (!isStrictlyRelativeSafePath(archive.manifestPath)) {
      return { ok: false, missingDependencies, errors: [`Unsafe manifest path "${archive.manifestPath}".`] };
    }
    const rawManifest = archive.files[archive.manifestPath];
    if (!rawManifest) {
      return { ok: false, missingDependencies: [archive.manifestPath], errors: ['Missing manifest file.'] };
    }
    const manifest = JSON.parse(rawManifest) as MotionAssetManifest;
    if (manifest.schema !== MOTION_ASSET_SCHEMA) {
      return { ok: false, missingDependencies, errors: [`Unsupported schema "${String(manifest.schema)}".`] };
    }
    for (const dep of manifest.dependencies) {
      if (!isStrictlyRelativeSafePath(dep.relativePath)) {
        errors.push(`Unsafe non-relative dependency path "${dep.relativePath}".`);
        continue;
      }
      const content = archive.files[dep.relativePath];
      if (content === undefined) {
        missingDependencies.push(dep.relativePath);
        continue;
      }
      const actualHash = sha256Hex(content);
      if (actualHash !== dep.sha256) {
        errors.push(`SHA-256 mismatch for "${dep.relativePath}".`);
      }
    }
    if (errors.length > 0 || missingDependencies.length > 0) {
      return { ok: false, assetId: manifest.assetId, missingDependencies, errors };
    }

    this.manifests.set(manifest.assetId, structuredClone(manifest));
    for (const [k, v] of Object.entries(archive.files)) {
      this.files.set(k, v);
    }
    return { ok: true, assetId: manifest.assetId, missingDependencies: [], errors: [] };
  }

  /** Simulate deleting a backing dependency file (for missing-dependency locator testing). */
  removeBackingFile(relativePath: string): boolean {
    return this.files.delete(relativePath);
  }

  /** Search & inspect catalog showing verified/unverified, sourceChanged, and missing dependencies. */
  listCatalog(options: { query?: string; checkInstanceId?: string } = {}): MotionAssetCatalogItem[] {
    const q = (options.query ?? '').trim().toLowerCase();
    const refInst = options.checkInstanceId ? this.instances.get(options.checkInstanceId) : undefined;
    const out: MotionAssetCatalogItem[] = [];

    for (const m of this.manifests.values()) {
      const latest = m.versions.find((v) => v.version === m.latestVersion) ?? m.versions[m.versions.length - 1]!;
      if (
        q &&
        !m.name.toLowerCase().includes(q) &&
        !m.assetId.toLowerCase().includes(q) &&
        !latest.tags.some((t) => t.toLowerCase().includes(q))
      ) {
        continue;
      }
      const missingDeps: string[] = [];
      for (const dep of m.dependencies) {
        if (!this.files.has(dep.relativePath)) missingDeps.push(dep.relativePath);
      }
      const sourceChangedForInstance =
        refInst && refInst.assetId === m.assetId
          ? refInst.pinnedVersion !== m.latestVersion || refInst.pinnedSha256 !== latest.sha256
          : undefined;

      out.push({
        assetId: m.assetId,
        name: m.name,
        kind: m.kind,
        latestVersion: m.latestVersion,
        latestSha256: latest.sha256,
        verificationStatus: latest.verificationStatus,
        ...(sourceChangedForInstance !== undefined ? { sourceChangedForInstance } : {}),
        missingDependencies: missingDeps,
      });
    }
    return out;
  }

  private loadVersionPayload(assetId: string, version: string): {
    ok: true;
    entry: MotionAssetVersionEntry;
    source: RetargetSourceClipInput;
  } | { ok: false; missingPath?: string; error: string } {
    const m = this.manifests.get(assetId);
    if (!m) return { ok: false, error: `Asset "${assetId}" not found.` };
    const entry = m.versions.find((v) => v.version === version);
    if (!entry) return { ok: false, error: `Version "${version}" not found on asset "${assetId}".` };
    const raw = this.files.get(entry.relativePayloadPath);
    if (raw === undefined) {
      return {
        ok: false,
        missingPath: entry.relativePayloadPath,
        error: `Missing dependency payload "${entry.relativePayloadPath}".`,
      };
    }
    return { ok: true, entry, source: JSON.parse(raw) as RetargetSourceClipInput };
  }

  /** Instantiate an asset onto a target rig by delegating directly to #57 `retargetMotionClip`. */
  instantiateAsset(params: {
    instanceId: string;
    assetId: string;
    version?: string;
    targetRig: CharacterRigDefinition;
    speedScale?: number;
    targetContactOverrides?: Record<string, Vec3>;
    manualMappingOverrides?: Record<string, string>;
  }): {
    ok: boolean;
    instance?: MotionAssetInstance;
    retarget?: RetargetResult;
    missingDependencyPath?: string;
    error?: string;
  } {
    const m = this.manifests.get(params.assetId);
    if (!m) return { ok: false, error: `Asset "${params.assetId}" not found.` };
    const targetVersion = params.version ?? m.latestVersion;
    const loaded = this.loadVersionPayload(params.assetId, targetVersion);
    if (!loaded.ok) {
      return { ok: false, missingDependencyPath: loaded.missingPath, error: loaded.error };
    }

    const speedScale = params.speedScale && params.speedScale > 0 ? params.speedScale : 1.0;
    const scaledSource = applySpeedScaleToSource(loaded.source, speedScale);
    const retargetOpts: RetargetOptions = {
      manualMappingOverrides: params.manualMappingOverrides,
      targetContactOverrides: params.targetContactOverrides,
    };
    const retarget = retargetMotionClip(scaledSource, params.targetRig, retargetOpts);

    if (!retarget.ok) {
      // Do NOT fake pass or mutate/stretch bones; return residuals so caller can remap or cancel!
      return {
        ok: false,
        retarget,
        error: 'Retargeting reported missing joints, ambiguities, or unreachable contacts; remap or cancel.',
      };
    }

    const inst: MotionAssetInstance = {
      instanceId: params.instanceId,
      assetId: params.assetId,
      pinnedVersion: loaded.entry.version,
      pinnedSha256: loaded.entry.sha256,
      targetRigId: params.targetRig.id,
      speedScale,
      targetContactOverrides: structuredClone(params.targetContactOverrides ?? {}),
      manualMappingOverrides: { ...(params.manualMappingOverrides ?? {}) },
      retargetResult: retarget,
      history: [],
    };
    this.instances.set(inst.instanceId, inst);
    return { ok: true, instance: inst, retarget };
  }

  getInstance(instanceId: string): MotionAssetInstance | null {
    return this.instances.get(instanceId) ?? null;
  }

  /** Modify ONE instance's speed or prop overrides without touching source asset or sibling instances. */
  updateInstanceParams(params: {
    instanceId: string;
    targetRig: CharacterRigDefinition;
    speedScale?: number;
    targetContactOverrides?: Record<string, Vec3>;
  }): { ok: boolean; instance?: MotionAssetInstance; error?: string } {
    const inst = this.instances.get(params.instanceId);
    if (!inst) return { ok: false, error: `Instance "${params.instanceId}" not found.` };
    const loaded = this.loadVersionPayload(inst.assetId, inst.pinnedVersion);
    if (!loaded.ok) return { ok: false, error: loaded.error };

    const nextSpeed = params.speedScale && params.speedScale > 0 ? params.speedScale : inst.speedScale;
    const nextOverrides = params.targetContactOverrides
      ? structuredClone(params.targetContactOverrides)
      : structuredClone(inst.targetContactOverrides);
    const scaled = applySpeedScaleToSource(loaded.source, nextSpeed);
    const retarget = retargetMotionClip(scaled, params.targetRig, {
      manualMappingOverrides: inst.manualMappingOverrides,
      targetContactOverrides: nextOverrides,
    });
    if (!retarget.ok) return { ok: false, error: 'Updated instance parameters failed retarget checks.' };

    inst.speedScale = nextSpeed;
    inst.targetContactOverrides = nextOverrides;
    inst.retargetResult = retarget;
    return { ok: true, instance: inst };
  }

  /** Explicitly upgrade a pinned instance to a newer asset version while storing rollback snapshot. */
  upgradeInstanceVersion(params: {
    instanceId: string;
    targetVersion: string;
    targetRig: CharacterRigDefinition;
  }): { ok: boolean; instance?: MotionAssetInstance; error?: string } {
    const inst = this.instances.get(params.instanceId);
    if (!inst) return { ok: false, error: `Instance "${params.instanceId}" not found.` };
    const loaded = this.loadVersionPayload(inst.assetId, params.targetVersion);
    if (!loaded.ok) return { ok: false, error: loaded.error };

    const scaled = applySpeedScaleToSource(loaded.source, inst.speedScale);
    const retarget = retargetMotionClip(scaled, params.targetRig, {
      manualMappingOverrides: inst.manualMappingOverrides,
      targetContactOverrides: inst.targetContactOverrides,
    });
    if (!retarget.ok) return { ok: false, error: 'Target version retarget failed; instance kept on prior version.' };

    inst.history.push({
      pinnedVersion: inst.pinnedVersion,
      pinnedSha256: inst.pinnedSha256,
      retargetResult: inst.retargetResult,
    });
    inst.pinnedVersion = loaded.entry.version;
    inst.pinnedSha256 = loaded.entry.sha256;
    inst.retargetResult = retarget;
    return { ok: true, instance: inst };
  }

  /** Roll back an upgraded instance to its exact pre-upgrade pinned version and sampling result. */
  rollbackInstanceVersion(instanceId: string): { ok: boolean; instance?: MotionAssetInstance; error?: string } {
    const inst = this.instances.get(instanceId);
    if (!inst) return { ok: false, error: `Instance "${instanceId}" not found.` };
    const prev = inst.history.pop();
    if (!prev) return { ok: false, error: `Instance "${instanceId}" has no version history to roll back.` };
    inst.pinnedVersion = prev.pinnedVersion;
    inst.pinnedSha256 = prev.pinnedSha256;
    inst.retargetResult = prev.retargetResult;
    return { ok: true, instance: inst };
  }
}

function applySpeedScaleToSource(source: RetargetSourceClipInput, speedScale: number): RetargetSourceClipInput {
  if (Math.abs(speedScale - 1) < 1e-6) return structuredClone(source);
  const copy = structuredClone(source);
  const inv = 1 / speedScale;
  copy.clip.endTime = copy.clip.startTime + (copy.clip.endTime - copy.clip.startTime) * inv;
  for (const ch of copy.clip.channels) {
    for (const kf of ch.keyframes) {
      kf.time = kf.time * inv;
    }
  }
  if (copy.sampledFrames) {
    copy.sampledFrames = copy.sampledFrames.map((f) => ({
      ...f,
      timeSec: Math.round(f.timeSec * inv * 1e6) / 1e6,
    }));
  }
  return copy;
}
