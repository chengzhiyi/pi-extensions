/**
 * Curated style-neutral CC0 open-source asset & 4K PBR material pack registry for `@chengzhiyi/pi-3d`.
 *
 * - 100% style-neutral: zero project/episode/character-specific names or private paths.
 * - Heavy assets (MPFB2 base mesh extension, Blender Studio CC0 base meshes, 2K/4K PBR maps)
 *   are downloaded on demand to `~/.pi-3d/packs/` (or `PI3D_PACKS_DIR`) and NEVER bundled in npm.
 */

export type AssetPackSource = 'polyhaven' | 'ambientcg' | 'mpfb' | 'blender-studio';

export type AssetPackKind = 'pbr-material' | 'character-engine' | 'base-meshes' | 'studio-rig';

export interface CuratedPackEntry {
  /** Canonical pack reference, e.g. `polyhaven:knitted_fleece` or `mpfb:v2.0.18`. */
  id: string;
  source: AssetPackSource;
  assetId: string;
  kind: AssetPackKind;
  label: string;
  license: 'CC0' | 'CC-BY-4.0' | 'GPL-3.0-or-later';
  tags: readonly string[];
  defaultResolution: string;
  supportedResolutions: readonly string[];
  /** Optional direct pinned archive or `.blend` URL (used for `mpfb` and `blender-studio`). */
  archiveUrl?: string;
  /** Optional primary `.blend` filename/relative path inside the pack cache directory. */
  entryBlend?: string;
  /** Optional expected SHA-256 hex digest for integrity verification. */
  sha256?: string;
  /** Recommended material hints when applying this PBR pack in `.pi3d`. */
  recommendedMaterial?: {
    roughness?: number;
    sheen?: number;
    displacementScale?: number;
    uvRepeat?: [number, number];
  };
}

export const CURATED_CC0_PACKS: readonly CuratedPackEntry[] = [
  {
    id: 'mpfb:v2.0.18',
    source: 'mpfb',
    assetId: 'mpfb-v2.0.18',
    kind: 'character-engine',
    label: 'MPFB2 Parametric Quad-Topology Character Engine (MakeHuman CC0 Base)',
    license: 'GPL-3.0-or-later',
    tags: ['character', 'parametric', 'quad-topology', 'rig', 'facs', 'human'],
    defaultResolution: 'v2.0.18',
    supportedResolutions: ['v2.0.18'],
    archiveUrl:
      'https://extensions.blender.org/download/sha256:c075b3e9b94b8e5556a5f03f4653602d02ea306de08126e8f55ed6dee28a2dad/add-on-mpfb-v2.0.18.zip',
    sha256: 'c075b3e9b94b8e5556a5f03f4653602d02ea306de08126e8f55ed6dee28a2dad',
  },
  {
    id: 'blender-studio:human-base-meshes',
    source: 'blender-studio',
    assetId: 'human-base-meshes-bundle-v1.0.0',
    kind: 'base-meshes',
    label: 'Blender Studio CC0 Human Base Meshes Bundle (Realistic & Stylized)',
    license: 'CC0',
    tags: ['character', 'stylized', 'sculpt', 'quad-topology', 'cc0'],
    defaultResolution: 'v1.0.0',
    supportedResolutions: ['v1.0.0'],
    archiveUrl: 'https://download.blender.org/demo/bundles/bundles-3.6/human-base-meshes-bundle-v1.0.0.zip',
    entryBlend: 'human_base_meshes_bundle.blend',
  },
  {
    id: 'blender-studio:snow-v5',
    source: 'blender-studio',
    assetId: 'snow-v5',
    kind: 'studio-rig',
    label: 'Blender Studio Snow Character Rig (Stylized Adult CloudRig + 4K Textures)',
    license: 'CC-BY-4.0',
    tags: ['character', 'studio-rig', 'stylized', 'adult', 'cloudrig', 'cc-by'],
    defaultResolution: 'v4.3',
    supportedResolutions: ['v4.3'],
    archiveUrl: 'https://studio.blender.org/download-source/files/f0/18/f018ab9b9af1b33ce5ce1ae13fa7582b-6.zip',
    entryBlend: 'Snow v4.3/snow_v4.3.blend',
  },
  {
    id: 'blender-studio:rain-v4',
    source: 'blender-studio',
    assetId: 'rain-v4',
    kind: 'studio-rig',
    label: 'Blender Studio Rain Character Rig (Stylized Adult CloudRig)',
    license: 'CC-BY-4.0',
    tags: ['character', 'studio-rig', 'stylized', 'adult', 'cloudrig', 'cc-by'],
    defaultResolution: 'v4.0',
    supportedResolutions: ['v4.0'],
    archiveUrl: 'https://studio.blender.org/download-source/files/ec/a3/eca33a5611bd4ac174e6e03c4e5f4c7d-4.blend',
    entryBlend: 'rain_v4.blend',
  },
  {
    id: 'blender-studio:ellie-v1',
    source: 'blender-studio',
    assetId: 'ellie-v1',
    kind: 'studio-rig',
    label: 'Blender Studio Ellie Character Rig (Stylized Youth CloudRig)',
    license: 'CC-BY-4.0',
    tags: ['character', 'studio-rig', 'stylized', 'youth', 'cloudrig', 'cc-by'],
    defaultResolution: 'v1.0',
    supportedResolutions: ['v1.0'],
    archiveUrl: 'https://studio.blender.org/download-source/files/01/01a02cb0fed8e700b38bdaf7b4ef75df/01a02cb0fed8e700b38bdaf7b4ef75df.blend',
    entryBlend: 'ellie_v1.blend',
  },
  {
    id: 'polyhaven:knitted_fleece',
    source: 'polyhaven',
    assetId: 'knitted_fleece',
    kind: 'pbr-material',
    label: 'Knitted Wool Fleece (Displacement + Normal + Roughness)',
    license: 'CC0',
    tags: ['knit', 'wool', 'sweater', 'fabric', 'garment', 'displacement'],
    defaultResolution: '4k',
    supportedResolutions: ['1k', '2k', '4k'],
    recommendedMaterial: {
      roughness: 0.9,
      sheen: 0.88,
      displacementScale: 0.0065,
      uvRepeat: [8, 8],
    },
  },
  {
    id: 'polyhaven:wool_boucle',
    source: 'polyhaven',
    assetId: 'wool_boucle',
    kind: 'pbr-material',
    label: 'Woven Wool Boucle Fabric',
    license: 'CC0',
    tags: ['wool', 'boucle', 'fabric', 'garment', 'upholstery'],
    defaultResolution: '2k',
    supportedResolutions: ['1k', '2k', '4k'],
    recommendedMaterial: {
      roughness: 0.88,
      sheen: 0.82,
      displacementScale: 0.005,
      uvRepeat: [8, 8],
    },
  },
  {
    id: 'polyhaven:american_walnut_veneer',
    source: 'polyhaven',
    assetId: 'american_walnut_veneer',
    kind: 'pbr-material',
    label: 'American Walnut Wood Veneer',
    license: 'CC0',
    tags: ['wood', 'walnut', 'furniture', 'desk', 'timber'],
    defaultResolution: '2k',
    supportedResolutions: ['1k', '2k', '4k'],
    recommendedMaterial: {
      roughness: 0.42,
      sheen: 0.0,
      displacementScale: 0.0015,
      uvRepeat: [2, 2],
    },
  },
  {
    id: 'polyhaven:rough_linen',
    source: 'polyhaven',
    assetId: 'rough_linen',
    kind: 'pbr-material',
    label: 'Natural Rough Woven Linen',
    license: 'CC0',
    tags: ['linen', 'fabric', 'curtain', 'lampshade', 'woven'],
    defaultResolution: '2k',
    supportedResolutions: ['1k', '2k', '4k'],
    recommendedMaterial: {
      roughness: 0.86,
      sheen: 0.55,
      displacementScale: 0.002,
      uvRepeat: [6, 6],
    },
  },
  {
    id: 'ambientcg:Fabric087',
    source: 'ambientcg',
    assetId: 'Fabric087',
    kind: 'pbr-material',
    label: 'Woven Checkered / Plaid Cotton Fabric',
    license: 'CC0',
    tags: ['plaid', 'checkered', 'cotton', 'fabric', 'dress', 'garment'],
    defaultResolution: '2K-JPG',
    supportedResolutions: ['1K-JPG', '2K-JPG', '4K-JPG'],
    recommendedMaterial: {
      roughness: 0.85,
      sheen: 0.48,
      displacementScale: 0.0015,
      uvRepeat: [8, 8],
    },
  },
  {
    id: 'ambientcg:Fabric031',
    source: 'ambientcg',
    assetId: 'Fabric031',
    kind: 'pbr-material',
    label: 'Coarse Woven Wool Textile',
    license: 'CC0',
    tags: ['wool', 'coarse', 'weave', 'fabric', 'garment'],
    defaultResolution: '2K-JPG',
    supportedResolutions: ['1K-JPG', '2K-JPG', '4K-JPG'],
    recommendedMaterial: {
      roughness: 0.9,
      sheen: 0.78,
      displacementScale: 0.0045,
      uvRepeat: [8, 8],
    },
  },
  {
    id: 'ambientcg:Carpet016',
    source: 'ambientcg',
    assetId: 'Carpet016',
    kind: 'pbr-material',
    label: 'Braided / Woven Soft Wool Rug',
    license: 'CC0',
    tags: ['carpet', 'rug', 'wool', 'floor', 'braided'],
    defaultResolution: '2K-JPG',
    supportedResolutions: ['1K-JPG', '2K-JPG', '4K-JPG'],
    recommendedMaterial: {
      roughness: 0.94,
      sheen: 0.72,
      displacementScale: 0.009,
      uvRepeat: [4, 4],
    },
  },
];

export interface ParsedPackRef {
  source: AssetPackSource;
  assetId: string;
  resolution: string;
  canonicalId: string;
}

const SAFE_SEGMENT = /^[A-Za-z0-9._-]{1,80}$/;

/**
 * Parse a pack reference like `polyhaven:knitted_fleece@4k`, `ambientcg:Fabric087`, or `mpfb:v2.0.18`.
 * Strictly rejects traversal characters, slashes, or unknown sources.
 */
export function parsePackRef(ref: string, resolutionOverride?: string): ParsedPackRef {
  const trimmed = ref.trim();
  const match = /^([a-z-]+):([A-Za-z0-9._-]+)(?:@([A-Za-z0-9._-]+))?$/.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid pack reference "${ref}": expected "<source>:<assetId>[@<resolution>]"`);
  }
  const rawSource = match[1]!;
  const rawAssetId = match[2]!;
  const rawRes = resolutionOverride?.trim() || match[3] || '';

  if (
    rawSource !== 'polyhaven' &&
    rawSource !== 'ambientcg' &&
    rawSource !== 'mpfb' &&
    rawSource !== 'blender-studio'
  ) {
    throw new Error(`Unsupported pack source "${rawSource}"`);
  }
  if (!SAFE_SEGMENT.test(rawAssetId) || rawAssetId.includes('..')) {
    throw new Error(`Unsafe pack assetId "${rawAssetId}"`);
  }

  const curated = CURATED_CC0_PACKS.find(
    (p) => p.id === `${rawSource}:${rawAssetId}` || (p.source === rawSource && p.assetId === rawAssetId),
  );
  const resolution =
    rawRes ||
    curated?.defaultResolution ||
    (rawSource === 'ambientcg' ? '2K-JPG' : rawSource === 'polyhaven' ? '2k' : 'default');

  if (!SAFE_SEGMENT.test(resolution) || resolution.includes('..')) {
    throw new Error(`Unsafe pack resolution "${resolution}"`);
  }

  return {
    source: rawSource,
    assetId: curated?.assetId ?? rawAssetId,
    resolution,
    canonicalId: `${rawSource}:${curated?.assetId ?? rawAssetId}@${resolution}`,
  };
}

export function findCuratedPack(source: AssetPackSource, assetId: string): CuratedPackEntry | undefined {
  return CURATED_CC0_PACKS.find(
    (p) => p.source === source && (p.assetId === assetId || p.id === `${source}:${assetId}`),
  );
}
