/**
 * Style-neutral parametric character forging specification, canonical `pi3d-biped-v1` bone mapping,
 * and ARKit/FACS core shape key contract for `@chengzhiyi/pi-3d`.
 *
 * - 100% style-neutral: zero hardcoded show, episode, or character names.
 * - Seamlessly aligns forged `.glb` characters with `pi-3d` `acting`, `retarget`, and `hand-contact`.
 */
import type { BipedSemanticSlot } from '../contract/animation.ts';
import type { Scene3DHairGroomSpec, Scene3DMaterialFuzz, Scene3DMaterialWeave } from '../contract/types.ts';

export type CharacterArchetype = 'handcrafted' | 'mpfb' | 'stylized-base' | 'studio-rig' | 'custom-mesh';

export type HandcraftedStylePreset = 'needle-felt' | 'matte-clay' | 'designer-vinyl';

export type HandcraftedCollarStyle = 'ribbed-mock' | 'scalloped-peter-pan' | 'crew' | 'none';

export type CatchlightShape = 'softbox' | 'round';

export interface HandcraftedHairAccentSpec {
  enabled: boolean;
  color: string;
  stitchColor: string;
  side: 'left' | 'right';
}

export interface HandcraftedExpressionRestSpec {
  eyeOpen: number;
  smile: number;
  tender: number;
  browAsymmetry: number;
  lookX: number;
  lookY: number;
  wetness: number;
}

export interface HandcraftedCharacterOptions {
  /** Zero-uncanny-valley tactile craft preset: needle-felted stop-motion, matte sculpted clay, or satin designer vinyl. */
  craftStyle: HandcraftedStylePreset;
  /** Garment collar silhouette (`ribbed-mock`, `scalloped-peter-pan`, `crew`, or `none`). */
  collarStyle: HandcraftedCollarStyle;
  /** Subtle handmade surface imperfection (`0..1`: felt needle-poke mottling or clay finger-grain). */
  surfaceImperfection: number;
  /** Enable translucent spun-gold backlit wool halo on hair/garment silhouettes in Cycles. */
  translucentHalo: boolean;
  /** Primary eye cornea catchlight geometry (`softbox` cinema reflection or `round`). */
  catchlightShape: CatchlightShape;
  /** Attach subtle short wool micro-fuzz onto eyebrows in Cycles (`needle-felt` default `true`). */
  browFuzz: boolean;
  /** Sculpt gentle inward mouth-corner dimples onto the head mesh so lips seat organically. */
  mouthDimples: boolean;
  /** Optional generic stitched felt hairclip/pin accent. */
  hairAccent?: HandcraftedHairAccentSpec;
  /** Resting micro-expression bias (layered underneath animated ARKit Shape Keys). */
  expressionRest: HandcraftedExpressionRestSpec;
}

export type CharacterAgePreset = 'toddler' | 'child' | 'teen' | 'young-adult' | 'adult' | 'senior';

export type CharacterGenderPreset = 'feminine' | 'masculine' | 'neutral';

export type GarmentKind = 'sweater' | 'cardigan' | 'dress' | 'trousers' | 'collar';

export type AccessoryKind = 'round-glasses';

export interface CharacterGarmentSpec {
  id?: string;
  kind: GarmentKind;
  baseColor: string;
  darkColor?: string;
  /** Optional CC0 PBR pack reference, e.g. `polyhaven:knitted_fleece@4k` or `ambientcg:Fabric087@2K-JPG`. */
  materialPackRef?: string;
  /** Optional procedural 3D textile weave (`v-stitch-knit`, `ribbed-knit`, `tartan-plaid`). */
  weave?: Scene3DMaterialWeave;
  chunkyRibs?: boolean;
  ribScale?: number;
  uvScale?: number;
  displacementScale?: number;
  sheen?: number;
  fuzz?: Scene3DMaterialFuzz;
}

export interface CharacterRigGradeSpec {
  /** Non-destructive HSV hue shift around 0.5 neutral (`0..1`). */
  skinHue?: number;
  /** Non-destructive HSV saturation multiplier (`0..2`). */
  skinSat?: number;
  /** Non-destructive HSV value/brightness multiplier (`0.2..2.5`). */
  skinVal?: number;
  /** Optional hex color override for brows/hair grading. */
  hairColor?: string;
  /** Optional hex color override for iris grading. */
  irisColor?: string;
}

export interface CharacterAccessorySpec {
  kind: AccessoryKind;
  color?: string;
  metallic?: number;
  roughness?: number;
}

export interface CharacterForgeSpec {
  /** Base mesh engine: built-in zero-uncanny-valley handcrafted stop-motion/vinyl forge, MPFB2 CC0 parametric human, Blender Studio CC0 stylized base, Blender Studio CC-BY production rig, or external sculpted custom mesh. */
  archetype: CharacterArchetype;
  /** Handcrafted stop-motion / clay / vinyl craft options (active when `archetype === 'handcrafted'`). */
  handcrafted?: HandcraftedCharacterOptions;
  /** Curated Blender Studio rig pack reference when `archetype === 'studio-rig'` (e.g. `blender-studio:snow-v5`, `blender-studio:rain-v4`, `blender-studio:ellie-v1`). */
  studioRigPackRef?: string;
  /** Workspace-relative `.glb`/`.blend` path when `archetype === 'custom-mesh'`. */
  customBasePath?: string;
  /** Optional workspace-relative bespoke sculpted head `.glb`/`.blend` path composited with pi-3d garments, hair, and Cycles lighting. */
  customHeadPath?: string;
  /** Optional non-destructive HSV/color re-grading applied to studio-rig or custom-mesh materials. */
  grade?: CharacterRigGradeSpec;
  /** Normalized age in `[0, 1]` (0.08 toddler, 0.18 child, 0.35 teen, 0.46 young-adult, 0.60 adult, 0.85 senior). */
  age: number;
  /** Normalized gender presentation in `[0, 1]` (0 feminine, 0.5 neutral, 1 masculine). */
  gender: number;
  ethnicity: {
    eastAsian: number;
    caucasian: number;
    african: number;
  };
  /** Target standing height in SI meters (`0.40..2.30`). */
  heightMeters: number;
  /** Target head-to-body ratio (`2.5..8.5`, e.g. `3.0` for stylized Q-child, `6.5` for stylized adult). */
  headToBodyRatio: number;
  /** Overall stylization blend `[0, 1]` (`0` = realistic proportions, `1` = Pixar/stop-motion stylized). */
  stylization: number;
  bodyBuild: {
    weight: number;
    muscle: number;
    proportions: number;
  };
  facialFeatures: {
    eyeScale: number;
    cheekFullness: number;
    noseSoftness: number;
    smileRest: number;
    browThickness: number;
  };
  skin: {
    baseColor: string;
    blushColor: string;
    blushStrength: number;
    lipColor: string;
    subsurface: number;
    subsurfaceScale: number;
  };
  eyes: {
    irisOuterColor: string;
    irisInnerColor: string;
    glossyCornea: boolean;
  };
  hair: Required<
    Pick<
      Scene3DHairGroomSpec,
      'enabled' | 'style' | 'melanin' | 'melaninRedness' | 'roughness' | 'coat' | 'strandCount' | 'clump' | 'frizz' | 'noise' | 'radius' | 'seed'
    >
  > & { targetSubNode: string };
  garments: CharacterGarmentSpec[];
  accessories: CharacterAccessorySpec[];
  /** Relax arm drop angle in degrees from A-pose (`0..55`, default `0` for clean T/A bind pose in rigged `.glb`). */
  relaxedArmDropDeg: number;
  /** Canonical skeleton naming standard exported into `.glb`. */
  rigStandard: 'pi3d-biped-v1';
  /** Canonical blendshape preset exported onto the character mesh. */
  shapeKeyPreset: 'arkit-core' | 'facs-basic';
}

/**
 * Canonical mapping from MPFB2 `game_engine` skeleton bone names to `pi-3d`'s `BipedSemanticSlot`
 * (`src/contract/animation.ts`), enabling 100% `exact_slot` retargeting and 2-bone IK hand-contact.
 */
export const GAME_ENGINE_TO_PI3D_BONE_MAP: Readonly<Record<string, BipedSemanticSlot | string>> = {
  Root: 'root',
  pelvis: 'pelvis',
  spine_01: 'spine',
  spine_02: 'spine_mid',
  spine_03: 'chest',
  neck_01: 'neck',
  head: 'head',
  clavicle_l: 'shoulder_l',
  upperarm_l: 'upper_arm_l',
  lowerarm_l: 'elbow_l',
  hand_l: 'hand_l',
  clavicle_r: 'shoulder_r',
  upperarm_r: 'upper_arm_r',
  lowerarm_r: 'elbow_r',
  hand_r: 'hand_r',
  thigh_l: 'hip_l',
  calf_l: 'knee_l',
  foot_l: 'foot_l',
  ball_l: 'toe_l',
  thigh_r: 'hip_r',
  calf_r: 'knee_r',
  foot_r: 'foot_r',
  ball_r: 'toe_r',
};

/**
 * Core ARKit-compatible facial blendshapes exported onto forged character meshes so
 * `scene3d` `acting`, `autoBlink`, and `lipSync` work out of the box.
 */
export const ARKIT_CORE_SHAPE_KEYS: readonly string[] = [
  'eyeBlinkLeft',
  'eyeBlinkRight',
  'browInnerUp',
  'browDownLeft',
  'browDownRight',
  'browOuterUpLeft',
  'browOuterUpRight',
  'jawOpen',
  'mouthSmileLeft',
  'mouthSmileRight',
  'mouthFrownLeft',
  'mouthFrownRight',
  'mouthPucker',
  'mouthFunnel',
  'cheekSquintLeft',
  'cheekSquintRight',
] as const;

const AGE_PRESETS: Record<CharacterAgePreset, number> = {
  toddler: 0.14,
  child: 0.22,
  teen: 0.36,
  'young-adult': 0.45,
  adult: 0.58,
  senior: 0.84,
};

const GENDER_PRESETS: Record<CharacterGenderPreset, number> = {
  feminine: 0.05,
  neutral: 0.5,
  masculine: 0.92,
};

function clampNum(v: unknown, lo: number, hi: number, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback;
}

function safeHex(v: unknown, fallback: string): string {
  if (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim())) {
    return v.trim();
  }
  return fallback;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Validate and deterministically normalize raw tool input into a complete `CharacterForgeSpec`.
 */
export function normalizeCharacterForgeSpec(raw: unknown): CharacterForgeSpec {
  const src = isRecord(raw) ? raw : {};

  const hasCraftHint =
    typeof src.craftStyle === 'string' ||
    isRecord(src.handcrafted);

  const archetype: CharacterArchetype =
    src.archetype === 'handcrafted' ||
    src.archetype === 'stylized-base' ||
    src.archetype === 'studio-rig' ||
    src.archetype === 'custom-mesh' ||
    src.archetype === 'mpfb'
      ? src.archetype
      : hasCraftHint
        ? 'handcrafted'
        : 'mpfb';

  const age =
    typeof src.age === 'string' && src.age in AGE_PRESETS
      ? AGE_PRESETS[src.age as CharacterAgePreset]
      : clampNum(src.age, 0.05, 1.0, 0.45);

  const gender =
    typeof src.gender === 'string' && src.gender in GENDER_PRESETS
      ? GENDER_PRESETS[src.gender as CharacterGenderPreset]
      : clampNum(src.gender, 0.0, 1.0, 0.5);

  const rawEth = isRecord(src.ethnicity) ? src.ethnicity : {};
  let ea = clampNum(rawEth.eastAsian, 0, 1, 0.34);
  let ca = clampNum(rawEth.caucasian, 0, 1, 0.33);
  let af = clampNum(rawEth.african, 0, 1, 0.33);
  const ethSum = ea + ca + af;
  if (ethSum <= 1e-6) {
    ea = 0.34;
    ca = 0.33;
    af = 0.33;
  } else {
    ea /= ethSum;
    ca /= ethSum;
    af /= ethSum;
  }

  const defaultHeight = age < 0.2 ? 0.88 : age < 0.32 ? 1.25 : 1.72;
  const heightMeters = clampNum(src.heightMeters, 0.4, 2.3, defaultHeight);
  const defaultRatio = age < 0.2 ? 3.2 : 6.8;
  const headToBodyRatio = clampNum(src.headToBodyRatio, 2.5, 8.5, defaultRatio);
  const stylization = clampNum(src.stylization, 0, 1, 0.55);

  const rawBuild = isRecord(src.bodyBuild) ? src.bodyBuild : {};
  const rawFace = isRecord(src.facialFeatures) ? src.facialFeatures : {};
  const rawSkin = isRecord(src.skin) ? src.skin : {};
  const rawEyes = isRecord(src.eyes) ? src.eyes : {};
  const rawHair = isRecord(src.hair) ? src.hair : {};

  const rawCraft = isRecord(src.handcrafted) ? src.handcrafted : {};
  const rawStyleToken = typeof rawCraft.craftStyle === 'string' ? rawCraft.craftStyle : src.craftStyle;
  const craftStyle: HandcraftedStylePreset =
    rawStyleToken === 'matte-clay' || rawStyleToken === 'designer-vinyl' ? rawStyleToken : 'needle-felt';

  const defaultHairStyle =
    archetype === 'handcrafted'
      ? craftStyle === 'designer-vinyl'
        ? 'none'
        : age < 0.25
          ? 'feathered-bob'
          : 'tousled-layered'
      : gender < 0.45
        ? 'bob-bangs'
        : 'short-layered';

  const hairStyle =
    rawHair.style === 'bob-bangs' ||
    rawHair.style === 'short-layered' ||
    rawHair.style === 'long-straight' ||
    rawHair.style === 'ponytail' ||
    rawHair.style === 'curly-short' ||
    rawHair.style === 'tousled-layered' ||
    rawHair.style === 'feathered-bob' ||
    rawHair.style === 'none' ||
    rawHair.style === 'custom'
      ? rawHair.style
      : defaultHairStyle;

  const rawCollar = rawCraft.collarStyle ?? src.collarStyle;
  const collarStyle: HandcraftedCollarStyle =
    rawCollar === 'ribbed-mock' ||
    rawCollar === 'scalloped-peter-pan' ||
    rawCollar === 'crew' ||
    rawCollar === 'none'
      ? rawCollar
      : craftStyle === 'designer-vinyl'
        ? 'crew'
        : age < 0.25
          ? 'scalloped-peter-pan'
          : 'ribbed-mock';

  const rawAccent = isRecord(rawCraft.hairAccent)
    ? rawCraft.hairAccent
    : isRecord(src.hairAccent)
      ? src.hairAccent
      : undefined;
  const hairAccent: HandcraftedHairAccentSpec | undefined = rawAccent
    ? {
        enabled: rawAccent.enabled !== false,
        color: safeHex(rawAccent.color, '#D24034'),
        stitchColor: safeHex(rawAccent.stitchColor, '#FAF0DE'),
        side: rawAccent.side === 'left' ? 'left' : 'right',
      }
    : undefined;

  const rawExpr = isRecord(rawCraft.expressionRest)
    ? rawCraft.expressionRest
    : isRecord(src.expressionRest)
      ? src.expressionRest
      : {};
  const handcrafted: HandcraftedCharacterOptions | undefined =
    archetype === 'handcrafted'
      ? {
          craftStyle,
          collarStyle,
          surfaceImperfection: clampNum(
            rawCraft.surfaceImperfection ?? src.surfaceImperfection,
            0,
            1,
            craftStyle === 'designer-vinyl' ? 0.12 : 0.65,
          ),
          translucentHalo:
            typeof (rawCraft.translucentHalo ?? src.translucentHalo) === 'boolean'
              ? Boolean(rawCraft.translucentHalo ?? src.translucentHalo)
              : craftStyle === 'needle-felt',
          catchlightShape:
            (rawCraft.catchlightShape ?? src.catchlightShape) === 'round' ? 'round' : 'softbox',
          browFuzz:
            typeof (rawCraft.browFuzz ?? src.browFuzz) === 'boolean'
              ? Boolean(rawCraft.browFuzz ?? src.browFuzz)
              : craftStyle === 'needle-felt',
          mouthDimples:
            typeof (rawCraft.mouthDimples ?? src.mouthDimples) === 'boolean'
              ? Boolean(rawCraft.mouthDimples ?? src.mouthDimples)
              : craftStyle !== 'designer-vinyl',
          ...(hairAccent ? { hairAccent } : {}),
          expressionRest: {
            eyeOpen: clampNum(rawExpr.eyeOpen, 0.1, 1.05, age < 0.25 ? 0.96 : 0.84),
            smile: clampNum(rawExpr.smile, -0.5, 1.0, age < 0.25 ? 0.45 : 0.30),
            tender: clampNum(rawExpr.tender, 0, 1.0, age < 0.25 ? 0.0 : 0.28),
            browAsymmetry: clampNum(rawExpr.browAsymmetry, -1, 1, age < 0.25 ? 0.0 : 0.25),
            lookX: clampNum(rawExpr.lookX, -1, 1, 0.0),
            lookY: clampNum(rawExpr.lookY, -1, 1, 0.0),
            wetness: clampNum(rawExpr.wetness, 0, 1, age < 0.25 ? 0.0 : 0.38),
          },
        }
      : undefined;

  const rawGarments = Array.isArray(src.garments) ? src.garments : [];
  const garments: CharacterGarmentSpec[] = [];
  for (const item of rawGarments.slice(0, 8)) {
    if (!isRecord(item)) continue;
    const kind = item.kind;
    if (kind !== 'sweater' && kind !== 'cardigan' && kind !== 'dress' && kind !== 'trousers' && kind !== 'collar') {
      continue;
    }
    const rawFuzz = isRecord(item.fuzz) ? item.fuzz : undefined;
    const rawWeave = isRecord(item.weave) ? item.weave : undefined;
    const weavePattern =
      rawWeave &&
      (rawWeave.pattern === 'v-stitch-knit' ||
        rawWeave.pattern === 'ribbed-knit' ||
        rawWeave.pattern === 'tartan-plaid')
        ? rawWeave.pattern
        : undefined;
    garments.push({
      ...(typeof item.id === 'string' && item.id.trim() ? { id: item.id.trim().slice(0, 48) } : {}),
      kind,
      baseColor: safeHex(item.baseColor, '#345078'),
      ...(item.darkColor ? { darkColor: safeHex(item.darkColor, '#152236') } : {}),
      ...(typeof item.materialPackRef === 'string' && item.materialPackRef.trim()
        ? { materialPackRef: item.materialPackRef.trim() }
        : {}),
      ...(weavePattern && rawWeave
        ? {
            weave: {
              pattern: weavePattern,
              ...(rawWeave.heatherColor ? { heatherColor: safeHex(rawWeave.heatherColor, '#6a7f9c') } : {}),
              ...(rawWeave.accentColor ? { accentColor: safeHex(rawWeave.accentColor, '#1a1210') } : {}),
              ...(rawWeave.tertiaryColor ? { tertiaryColor: safeHex(rawWeave.tertiaryColor, '#7a2b2b') } : {}),
              uStitches: clampNum(rawWeave.uStitches, 4, 200, weavePattern === 'ribbed-knit' ? 46 : 52),
              vCourses: clampNum(rawWeave.vCourses, 4, 200, weavePattern === 'ribbed-knit' ? 48 : 84),
              displacementScale: clampNum(rawWeave.displacementScale, 0, 0.05, weavePattern === 'tartan-plaid' ? 0.001 : 0.0046),
              projection: rawWeave.projection === 'cylindrical' ? 'cylindrical' : 'uv',
            },
          }
        : {}),
      chunkyRibs: item.chunkyRibs !== false && (kind === 'sweater' || kind === 'cardigan' || kind === 'collar'),
      ribScale: clampNum(item.ribScale, 4, 120, kind === 'cardigan' ? 40 : 28),
      uvScale: clampNum(item.uvScale, 1, 64, 10),
      displacementScale: clampNum(item.displacementScale, 0, 0.05, kind === 'dress' ? 0.0015 : 0.006),
      sheen: clampNum(item.sheen, 0, 1, kind === 'dress' ? 0.45 : 0.88),
      ...(rawFuzz
        ? {
            fuzz: {
              enabled: rawFuzz.enabled !== false,
              density: Math.round(clampNum(rawFuzz.density, 500, 30000, 10000)),
              length: clampNum(rawFuzz.length, 0.001, 0.04, 0.0048),
              thickness: clampNum(rawFuzz.thickness, 0.00005, 0.005, 0.00014),
              roughness: clampNum(rawFuzz.roughness, 0, 1, 0.35),
              ...(rawFuzz.color ? { color: safeHex(rawFuzz.color, '#d8e0ec') } : {}),
              seed: Math.round(clampNum(rawFuzz.seed, 0, 999999, 17)),
            },
          }
        : {}),
    });
  }

  const rawAcc = Array.isArray(src.accessories) ? src.accessories : [];
  const accessories: CharacterAccessorySpec[] = [];
  for (const item of rawAcc.slice(0, 6)) {
    if (!isRecord(item) || item.kind !== 'round-glasses') continue;
    accessories.push({
      kind: 'round-glasses',
      color: safeHex(item.color, '#8D7A62'),
      metallic: clampNum(item.metallic, 0, 1, 0.92),
      roughness: clampNum(item.roughness, 0.02, 1, 0.28),
    });
  }

  const studioRigPackRef =
    archetype === 'studio-rig' && typeof src.studioRigPackRef === 'string' && /^blender-studio:[A-Za-z0-9._-]+(?:@[A-Za-z0-9._-]+)?$/.test(src.studioRigPackRef.trim())
      ? src.studioRigPackRef.trim()
      : archetype === 'studio-rig'
        ? 'blender-studio:snow-v5'
        : undefined;

  const customBasePath =
    archetype === 'custom-mesh' && typeof src.customBasePath === 'string' && src.customBasePath.trim()
      ? src.customBasePath.trim()
      : undefined;

  const customHeadPath =
    typeof src.customHeadPath === 'string' && src.customHeadPath.trim() ? src.customHeadPath.trim() : undefined;

  const rawGrade = isRecord(src.grade) ? src.grade : undefined;
  const grade: CharacterRigGradeSpec | undefined = rawGrade
    ? {
        ...(typeof rawGrade.skinHue === 'number' ? { skinHue: clampNum(rawGrade.skinHue, 0, 1, 0.5) } : {}),
        ...(typeof rawGrade.skinSat === 'number' ? { skinSat: clampNum(rawGrade.skinSat, 0, 2, 1.0) } : {}),
        ...(typeof rawGrade.skinVal === 'number' ? { skinVal: clampNum(rawGrade.skinVal, 0.2, 2.5, 1.0) } : {}),
        ...(typeof rawGrade.hairColor === 'string' ? { hairColor: safeHex(rawGrade.hairColor, '#1a1412') } : {}),
        ...(typeof rawGrade.irisColor === 'string' ? { irisColor: safeHex(rawGrade.irisColor, '#2e160a') } : {}),
      }
    : undefined;

  return {
    archetype,
    ...(handcrafted ? { handcrafted } : {}),
    ...(studioRigPackRef ? { studioRigPackRef } : {}),
    ...(customBasePath ? { customBasePath } : {}),
    ...(customHeadPath ? { customHeadPath } : {}),
    ...(grade && Object.keys(grade).length > 0 ? { grade } : {}),
    age,
    gender,
    ethnicity: {
      eastAsian: Number(ea.toFixed(4)),
      caucasian: Number(ca.toFixed(4)),
      african: Number(af.toFixed(4)),
    },
    heightMeters,
    headToBodyRatio,
    stylization,
    bodyBuild: {
      weight: clampNum(rawBuild.weight, 0, 1, 0.48),
      muscle: clampNum(rawBuild.muscle, 0, 1, age < 0.2 ? 0.26 : 0.48),
      proportions: clampNum(rawBuild.proportions, 0, 1, age < 0.2 ? 0.38 : 0.55),
    },
    facialFeatures: {
      eyeScale: clampNum(rawFace.eyeScale, 0, 1, age < 0.2 ? 0.8 : 0.4),
      cheekFullness: clampNum(rawFace.cheekFullness, 0, 1, age < 0.2 ? 0.28 : 0.12),
      noseSoftness: clampNum(rawFace.noseSoftness, 0, 1, age < 0.2 ? 0.35 : 0.2),
      smileRest: clampNum(rawFace.smileRest, 0, 1, 0.32),
      browThickness: clampNum(rawFace.browThickness, 0, 1, gender > 0.5 ? 0.65 : 0.35),
    },
    skin: {
      baseColor: safeHex(rawSkin.baseColor, age < 0.2 ? '#DDA888' : '#C99272'),
      blushColor: safeHex(rawSkin.blushColor, '#D46E5A'),
      blushStrength: clampNum(rawSkin.blushStrength, 0, 1, age < 0.2 ? 0.42 : 0.18),
      lipColor: safeHex(rawSkin.lipColor, '#B45D54'),
      subsurface: clampNum(rawSkin.subsurface, 0, 1, 0.44),
      subsurfaceScale: clampNum(rawSkin.subsurfaceScale, 0.001, 0.08, age < 0.2 ? 0.014 : 0.011),
    },
    eyes: {
      irisOuterColor: safeHex(rawEyes.irisOuterColor, '#1E0C05'),
      irisInnerColor: safeHex(rawEyes.irisInnerColor, '#602C12'),
      glossyCornea: rawEyes.glossyCornea !== false,
    },
    hair: {
      enabled: rawHair.enabled !== false,
      style: hairStyle,
      melanin: clampNum(rawHair.melanin, 0, 1, 0.96),
      melaninRedness: clampNum(rawHair.melaninRedness, 0, 1, 0.14),
      roughness: clampNum(rawHair.roughness, 0.05, 1, 0.24),
      coat: clampNum(rawHair.coat, 0, 1, 0.36),
      strandCount: Math.round(clampNum(rawHair.strandCount, 500, 40000, 14000)),
      clump: clampNum(rawHair.clump, 0, 1, hairStyle === 'short-layered' ? 0.9 : 0.82),
      frizz: clampNum(rawHair.frizz, 0, 0.02, hairStyle === 'short-layered' ? 0.0005 : 0.001),
      noise: clampNum(rawHair.noise, 0, 0.02, hairStyle === 'short-layered' ? 0.001 : 0.0018),
      radius: clampNum(rawHair.radius, 0.0001, 0.005, hairStyle === 'short-layered' ? 0.00078 : 0.00062),
      seed: Math.round(clampNum(rawHair.seed, 0, 999999, 42)),
      targetSubNode:
        typeof rawHair.targetSubNode === 'string' && rawHair.targetSubNode.trim()
          ? rawHair.targetSubNode.trim()
          : 'head',
    },
    garments,
    accessories,
    relaxedArmDropDeg: clampNum(src.relaxedArmDropDeg, 0, 55, 0),
    rigStandard: 'pi3d-biped-v1',
    shapeKeyPreset: src.shapeKeyPreset === 'facs-basic' ? 'facs-basic' : 'arkit-core',
  };
}
