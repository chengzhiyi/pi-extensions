import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { collectReferencedWorkspaceAssets } from '../src/contract/inspect.ts';
import { scene3dTools } from '../src/contract/tools.ts';
import { normalizeScene } from '../src/contract/types.ts';
import {
  ARKIT_CORE_SHAPE_KEYS,
  GAME_ENGINE_TO_PI3D_BONE_MAP,
  normalizeCharacterForgeSpec,
} from '../src/forge/character-spec.ts';
import {
  discoverPbrMapsInDir,
  inspectCachedPack,
  listCuratedPackStatuses,
  resolveJailedCachePath,
  syncAssetPack,
} from '../src/packs/cache.ts';
import { CURATED_CC0_PACKS, parsePackRef } from '../src/packs/registry.ts';
import { createDefaultRenderBackendRegistry } from '../src/render/backend.ts';
import { createWorkspaceIO } from '../src/runtime/files.ts';
import { Scene3DStore } from '../src/runtime/store.ts';

test('parsePackRef validates canonical CC0 pack references and rejects traversal/unknown sources', () => {
  assert.deepEqual(parsePackRef('polyhaven:knitted_fleece@4k'), {
    source: 'polyhaven',
    assetId: 'knitted_fleece',
    resolution: '4k',
    canonicalId: 'polyhaven:knitted_fleece@4k',
  });
  assert.equal(parsePackRef('ambientcg:Fabric087').resolution, '2K-JPG');
  assert.equal(parsePackRef('mpfb:v2.0.18').assetId, 'mpfb-v2.0.18');
  assert.equal(parsePackRef('blender-studio:human-base-meshes').assetId, 'human-base-meshes-bundle-v1.0.0');

  for (const bad of [
    '',
    'unknown:foo',
    'polyhaven:../escape',
    'polyhaven:a/b',
    'ambientcg:Fabric087@../bad',
    'polyhaven:bad\\path',
  ]) {
    assert.throws(() => parsePackRef(bad), `Expected rejection for "${bad}"`);
  }

  // Ensure curated catalog remains 100% style-neutral
  for (const entry of CURATED_CC0_PACKS) {
    assert.ok(entry.id && entry.license);
    assert.doesNotMatch(entry.label, /写给三岁|dengdou|dad-laika|daughter-laika/i);
  }
});

test('resolveJailedCachePath blocks traversal, backslashes, NUL bytes, and symlink escapes', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pi3d-pack-jail-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cacheRoot = join(root, 'packs');
  const outside = join(root, 'outside');
  await mkdir(cacheRoot, { recursive: true });
  await mkdir(outside, { recursive: true });
  await symlink(outside, join(cacheRoot, 'escape-link'));

  const okPath = await resolveJailedCachePath(cacheRoot, 'pbr', 'polyhaven', 'knitted_fleece', '4k');
  assert.ok(okPath.startsWith(cacheRoot));

  for (const bad of [['..', 'outside'], ['pbr', '../outside'], ['/etc/passwd'], ['a\\b'], ['a\0b'], ['escape-link', 'file.jpg']]) {
    await assert.rejects(() => resolveJailedCachePath(cacheRoot, ...bad), JSON.stringify(bad));
  }
});

test('syncAssetPack supports Poly Haven MD5 verification, mismatch rejection, and offline-first cache reuse', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pi3d-pack-sync-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fakeColor = Buffer.from('fake-color-4k-bytes');
  const fakeDisp = Buffer.from('fake-disp-4k-bytes');
  const md5Of = (buf: Buffer) => createHash('md5').update(buf).digest('hex');

  let fetchCount = 0;
  const fakeFetch: typeof fetch = async (input) => {
    fetchCount += 1;
    const url = String(input);
    if (url.includes('api.polyhaven.com/files/test_knit')) {
      return new Response(
        JSON.stringify({
          Diffuse: { '2k': { jpg: { url: 'https://example.test/color.jpg', md5: md5Of(fakeColor) } } },
          Displacement: { '2k': { jpg: { url: 'https://example.test/disp.jpg', md5: md5Of(fakeDisp) } } },
        }),
        { status: 200 },
      );
    }
    if (url === 'https://example.test/color.jpg') return new Response(fakeColor, { status: 200 });
    if (url === 'https://example.test/disp.jpg') return new Response(fakeDisp, { status: 200 });
    return new Response('not found', { status: 404 });
  };

  // Offline miss rejects cleanly
  await assert.rejects(
    () => syncAssetPack('polyhaven:test_knit@2k', { packsRoot: root, offlineOnly: true }),
    /not cached locally/i,
  );

  // Online sync downloads & verifies MD5
  const synced = await syncAssetPack('polyhaven:test_knit@2k', { packsRoot: root, fetchImpl: fakeFetch });
  assert.equal(synced.cached, true);
  assert.ok(synced.maps.color?.endsWith('test_knit_color_2k.jpg'));
  assert.ok(synced.maps.displacement?.endsWith('test_knit_displacement_2k.jpg'));
  const callsAfterSync = fetchCount;
  assert.equal(callsAfterSync, 3);

  // Subsequent sync is 100% offline cache hit (ZERO network calls!)
  const cachedHit = await syncAssetPack('polyhaven:test_knit@2k', {
    packsRoot: root,
    offlineOnly: true,
    fetchImpl: async () => {
      throw new Error('Network should not be called on cache hit');
    },
  });
  assert.equal(cachedHit.cached, true);
  assert.equal(fetchCount, callsAfterSync);

  // Corrupted MD5 fails integrity check
  const badFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('api.polyhaven.com/files/bad_md5')) {
      return new Response(
        JSON.stringify({
          Diffuse: { '2k': { jpg: { url: 'https://example.test/bad.jpg', md5: '0'.repeat(32) } } },
        }),
        { status: 200 },
      );
    }
    return new Response(Buffer.from('corrupt'), { status: 200 });
  };
  await assert.rejects(
    () => syncAssetPack('polyhaven:bad_md5@2k', { packsRoot: root, fetchImpl: badFetch }),
    /Integrity mismatch/i,
  );

  const statuses = await listCuratedPackStatuses(root);
  assert.ok(statuses.length >= 8);
});

test('normalizeCharacterForgeSpec produces style-neutral spec with canonical rig & ARKit blendshape contracts', () => {
  const childSpec = normalizeCharacterForgeSpec({
    archetype: 'mpfb',
    age: 'toddler',
    gender: 'feminine',
    ethnicity: { eastAsian: 1, caucasian: 0, african: 0 },
    heightMeters: 0.85,
    headToBodyRatio: 3.0,
    stylization: 0.85,
    hair: { style: 'bob-bangs', strandCount: 16000 },
    garments: [
      { kind: 'dress', baseColor: '#9B7462', materialPackRef: 'ambientcg:Fabric087@2K-JPG' },
      {
        kind: 'cardigan',
        baseColor: '#F0D8AC',
        materialPackRef: 'polyhaven:knitted_fleece@4k',
        fuzz: { enabled: true, density: 12000, length: 0.0045 },
      },
    ],
  });
  assert.equal(childSpec.archetype, 'mpfb');
  assert.equal(childSpec.heightMeters, 0.85);
  assert.equal(childSpec.headToBodyRatio, 3.0);
  assert.equal(childSpec.ethnicity.eastAsian, 1);
  assert.equal(childSpec.hair.style, 'bob-bangs');
  assert.equal(childSpec.garments.length, 2);
  assert.equal(childSpec.rigStandard, 'pi3d-biped-v1');
  assert.equal(GAME_ENGINE_TO_PI3D_BONE_MAP.pelvis, 'pelvis');
  assert.equal(GAME_ENGINE_TO_PI3D_BONE_MAP.upperarm_l, 'upper_arm_l');
  assert.equal(GAME_ENGINE_TO_PI3D_BONE_MAP.head, 'head');
  assert.ok(ARKIT_CORE_SHAPE_KEYS.includes('eyeBlinkLeft'));
  assert.ok(ARKIT_CORE_SHAPE_KEYS.includes('jawOpen'));
  assert.ok(ARKIT_CORE_SHAPE_KEYS.includes('mouthSmileLeft'));
});

test('scene schema normalizes displacementMap, Hair-Curve fuzz, and hairGroom and tracks them in asset inspector', () => {
  const doc = normalizeScene({
    schema: 'pi3d/v1',
    title: 'Hair & Displacement QA',
    objects: [
      {
        id: 'hero-char',
        type: 'glb',
        geometry: { assetPath: 'assets/characters/hero.glb' },
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        material: {
          color: '#e5c99a',
          displacementMap: 'assets/materials/knit/disp.jpg',
          displacementScale: 0.007,
          displacementMidlevel: 0.5,
          subdivisionLevel: 3,
          materialPackRef: 'polyhaven:knitted_fleece@4k',
          fuzz: { enabled: true, engine: 'hair-curves', density: 12000, length: 0.005, thickness: 0.00014, frizz: 0.0022 },
        },
        hairGroom: {
          enabled: true,
          style: 'bob-bangs',
          melanin: 0.96,
          strandCount: 15000,
          clump: 0.82,
          groomPath: 'assets/characters/hero.groom.json',
        },
      },
    ],
  });

  const obj = doc.objects[0]!;
  assert.equal(obj.material?.displacementMap, 'assets/materials/knit/disp.jpg');
  assert.equal(obj.material?.displacementScale, 0.007);
  assert.equal(obj.material?.subdivisionLevel, 3);
  assert.equal(obj.material?.materialPackRef, 'polyhaven:knitted_fleece@4k');
  assert.equal(obj.material?.fuzz?.engine, 'hair-curves');
  assert.equal(obj.material?.fuzz?.frizz, 0.0022);
  assert.equal(obj.hairGroom?.style, 'bob-bangs');
  assert.equal(obj.hairGroom?.groomPath, 'assets/characters/hero.groom.json');

  const refs = collectReferencedWorkspaceAssets(doc);
  assert.ok(refs.some((r) => r.path === 'assets/materials/knit/disp.jpg'));
  assert.ok(refs.some((r) => r.path === 'assets/characters/hero.groom.json'));
});

test('Scene3DStore exposes scene3d_material_pack and scene3d_character_forge tools and broker calls cleanly', async (t) => {
  const names = scene3dTools().map((tool) => tool.name);
  assert.ok(names.includes('scene3d_material_pack'));
  assert.ok(names.includes('scene3d_character_forge'));

  const packRoot = await realpath(await mkdtemp(join(tmpdir(), 'pi3d-store-packs-')));
  t.after(() => rm(packRoot, { recursive: true, force: true }));
  const prevEnv = process.env.PI3D_PACKS_DIR;
  process.env.PI3D_PACKS_DIR = packRoot;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.PI3D_PACKS_DIR;
    else process.env.PI3D_PACKS_DIR = prevEnv;
  });

  // Seed one cached pack offline
  const pbrDir = join(packRoot, 'pbr', 'polyhaven', 'knitted_fleece', '4k');
  await mkdir(pbrDir, { recursive: true });
  await writeFile(join(pbrDir, 'knitted_fleece_color_4k.jpg'), Buffer.from('jpg-color'));
  await writeFile(join(pbrDir, 'knitted_fleece_displacement_4k.jpg'), Buffer.from('jpg-disp'));
  await writeFile(
    join(pbrDir, 'pack.json'),
    JSON.stringify({
      source: 'polyhaven',
      assetId: 'knitted_fleece',
      resolution: '4k',
      license: 'CC0',
      maps: {
        color: { file: 'knitted_fleece_color_4k.jpg' },
        displacement: { file: 'knitted_fleece_displacement_4k.jpg' },
      },
    }),
  );

  const savedFiles = new Map<string, string>();
  const brokerCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const broker = {
    async call(method: string, params: Record<string, unknown>) {
      brokerCalls.push({ method, params });
      if (method === 'workspace.read') {
        const p = String(params.path);
        const content = savedFiles.get(p);
        if (content === undefined) return null;
        return { path: p, content, base64: content, hash: 'h1', bytes: content.length };
      }
      if (method === 'workspace.commit' || method === 'workspace.write') {
        const p = String(params.path);
        const body = String(params.base64 ?? params.content ?? '');
        savedFiles.set(p, body);
        return { path: p, hash: 'h2', bytes: body.length };
      }
      if (method === 'toolchain.status') {
        return { toolchain: 'blender', state: 'ready', version: '5.3.1', missing: [] };
      }
      if (method === 'jobs.start' && params.command === 'forge_character') {
        const args = params.args as Record<string, string>;
        return {
          jobId: 'forge-job-1',
          command: 'forge_character',
          state: 'done',
          exitCode: 0,
          progress: 'character forge complete (100%)',
          elapsedMs: 1200,
          output: `PI3D_OUTPUT_FILE ${args.output}\nPI3D_OUTPUT_FILE ${args.groomOutput}\n`,
          files: [args.output, args.groomOutput],
        };
      }
      throw new Error(`Unexpected broker call: ${method}`);
    },
  };

  const io = createWorkspaceIO(broker as never);
  const backends = createDefaultRenderBackendRegistry({ blender: { broker: broker as never, io } });
  const store = new Scene3DStore(io, undefined, backends);

  // 1. material_pack sync offline + copy to workspace
  const packRes = (await store.invokeTool(
    'material_pack',
    {
      mode: 'sync',
      packRef: 'polyhaven:knitted_fleece@4k',
      offlineOnly: true,
      copyToWorkspaceDir: 'assets/materials/knit-wool',
    },
    () => {},
  )) as { text: string; details: Record<string, unknown> };
  assert.match(packRes.text, /Synced CC0 pack polyhaven:knitted_fleece@4k/);
  assert.ok(savedFiles.has('assets/materials/knit-wool/knitted_fleece_color_4k.jpg'));
  assert.ok(savedFiles.has('assets/materials/knit-wool/knitted_fleece_displacement_4k.jpg'));
  const matSnippet = packRes.details.materialSnippet as Record<string, unknown>;
  assert.equal(matSnippet.displacementMap, 'assets/materials/knit-wool/knitted_fleece_displacement_4k.jpg');

  // 2. character_forge status + forge
  const statusRes = (await store.invokeTool('character_forge', { mode: 'status' }, () => {})) as {
    text: string;
    details: Record<string, unknown>;
  };
  assert.match(statusRes.text, /Blender .*ready/);
  assert.equal(statusRes.details.rigStandard, 'pi3d-biped-v1');

  const forgeRes = (await store.invokeTool(
    'character_forge',
    {
      mode: 'forge',
      outputPath: 'assets/characters/stylized-hero.glb',
      spec: {
        archetype: 'mpfb',
        age: 'young-adult',
        gender: 'masculine',
        heightMeters: 1.75,
        headToBodyRatio: 6.5,
        hair: { style: 'short-layered', strandCount: 12000 },
      },
    },
    () => {},
  )) as { details: Record<string, unknown> };

  assert.equal(forgeRes.details.state, 'done');
  assert.equal(forgeRes.details.outputPath, 'assets/characters/stylized-hero.glb');
  assert.equal(forgeRes.details.groomOutputPath, 'assets/characters/stylized-hero.groom.json');
  const snippet = forgeRes.details.sceneObjectSnippet as Record<string, unknown>;
  assert.equal(snippet.type, 'glb');
  assert.equal((snippet.hairGroom as Record<string, unknown>).groomPath, 'assets/characters/stylized-hero.groom.json');
  const startCall = brokerCalls.find((c) => c.method === 'jobs.start' && c.params.command === 'forge_character');
  assert.ok(startCall, 'Expected host jobs.start(forge_character) invocation');
});

test('studio-rig packs (direct .blend sync), ambientCG filename discovery, procedural weave & customHeadPath contracts', async (t) => {
  // 1. Curated registry includes Blender Studio CC-BY production rigs
  for (const rigRef of ['blender-studio:snow-v5', 'blender-studio:rain-v4', 'blender-studio:ellie-v1']) {
    const parsed = parsePackRef(rigRef);
    assert.equal(parsed.source, 'blender-studio');
  }

  const root = await realpath(await mkdtemp(join(tmpdir(), 'pi3d-route3-packs-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 2. Direct `.blend` studio-rig download without unzip + entryBlend manifest
  const fakeBlend = Buffer.from('BLENDER-v503-fake-rig-payload');
  const syncedRig = await syncAssetPack('blender-studio:ellie-v1', {
    packsRoot: root,
    fetchImpl: async () => new Response(fakeBlend, { status: 200 }),
  });
  assert.equal(syncedRig.cached, true);
  assert.equal(syncedRig.license, 'CC-BY-4.0');
  assert.ok(syncedRig.entryBlend?.endsWith('ellie_v1.blend'));

  // 3. ambientCG native filenames (*_Color.jpg / *_NormalGL.jpg / *_Roughness.jpg / *_Displacement.jpg) discovered without pack.json
  const acgDir = join(root, 'pbr', 'ambientcg', 'Carpet016', '2K-JPG');
  await mkdir(acgDir, { recursive: true });
  await writeFile(join(acgDir, 'Carpet016_2K-JPG_Color.jpg'), Buffer.from('col'));
  await writeFile(join(acgDir, 'Carpet016_2K-JPG_NormalGL.jpg'), Buffer.from('nrm'));
  await writeFile(join(acgDir, 'Carpet016_2K-JPG_Roughness.jpg'), Buffer.from('rgh'));
  await writeFile(join(acgDir, 'Carpet016_2K-JPG_Displacement.jpg'), Buffer.from('dsp'));
  const discovered = await discoverPbrMapsInDir(acgDir);
  assert.ok(discovered.color?.endsWith('Carpet016_2K-JPG_Color.jpg'));
  assert.ok(discovered.normal?.endsWith('Carpet016_2K-JPG_NormalGL.jpg'));
  assert.ok(discovered.roughness?.endsWith('Carpet016_2K-JPG_Roughness.jpg'));
  assert.ok(discovered.displacement?.endsWith('Carpet016_2K-JPG_Displacement.jpg'));
  const acgStatus = await inspectCachedPack('ambientcg:Carpet016@2K-JPG', { packsRoot: root });
  assert.equal(acgStatus.cached, true);
  assert.ok(acgStatus.maps.color);

  // 4. Scene material `weave` normalization (`v-stitch-knit`, `ribbed-knit`, `tartan-plaid`)
  const sceneDoc = normalizeScene({
    schema: 'pi3d/v1',
    title: 'Procedural Weave Test',
    objects: [
      {
        id: 'knit-swatch',
        type: 'sphere',
        position: [0, 0.5, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        material: {
          color: '#1b2c4e',
          weave: {
            pattern: 'v-stitch-knit',
            heatherColor: '#486694',
            uStitches: 56,
            vCourses: 96,
            displacementScale: 0.0046,
            projection: 'cylindrical',
          },
        },
      },
      {
        id: 'plaid-swatch',
        type: 'plane',
        position: [1.5, 0.5, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        material: {
          color: '#5a3a2e',
          weave: {
            pattern: 'tartan-plaid',
            heatherColor: '#d2c2b2',
            accentColor: '#1f1614',
            tertiaryColor: '#8c2f2f',
          },
        },
      },
    ],
  });
  assert.equal(sceneDoc.objects[0]?.material?.weave?.pattern, 'v-stitch-knit');
  assert.equal(sceneDoc.objects[0]?.material?.weave?.projection, 'cylindrical');
  assert.equal(sceneDoc.objects[1]?.material?.weave?.pattern, 'tartan-plaid');

  // 5. CharacterForgeSpec `studio-rig`, `customHeadPath`, `grade`, and garment `weave`
  const rigSpec = normalizeCharacterForgeSpec({
    archetype: 'studio-rig',
    studioRigPackRef: 'blender-studio:snow-v5',
    customHeadPath: 'assets/characters/custom-head.glb',
    grade: { skinHue: 0.502, skinSat: 0.72, skinVal: 1.28, hairColor: '#14100e' },
    garments: [
      {
        id: 'HeroSweater',
        kind: 'sweater',
        baseColor: '#1b2c4e',
        weave: { pattern: 'v-stitch-knit', heatherColor: '#486694', projection: 'cylindrical' },
      },
    ],
  });
  assert.equal(rigSpec.archetype, 'studio-rig');
  assert.equal(rigSpec.studioRigPackRef, 'blender-studio:snow-v5');
  assert.equal(rigSpec.customHeadPath, 'assets/characters/custom-head.glb');
  assert.equal(rigSpec.grade?.skinVal, 1.28);
  assert.equal(rigSpec.garments[0]?.weave?.pattern, 'v-stitch-knit');

  // 6. Verify Blender Python scripts stay locale-safe, Metal-AO-safe, and 100% style-neutral
  const bridgePy = await readFile(new URL('../src/render/blender-bridge.py', import.meta.url), 'utf8');
  const forgePy = await readFile(new URL('../src/render/blender-forge.py', import.meta.url), 'utf8');
  assert.match(bridgePy, /def strip_metal_unsafe_ao_nodes/);
  assert.match(bridgePy, /def apply_procedural_weave/);
  assert.match(bridgePy, /def constrain_hair_to_head_envelope/);
  assert.match(bridgePy, /media_type\s*=\s*['"]IMAGE['"]/);
  assert.match(forgePy, /def strip_metal_unsafe_ao_nodes/);
  assert.match(forgePy, /def resolve_studio_blend/);
  assert.match(forgePy, /def build_round_glasses/);
  for (const py of [bridgePy, forgePy]) {
    assert.doesNotMatch(py, /\.nodes\.get\(["']Principled BSDF["']\)/, 'Must use locale-safe find_bsdf() instead of English node name');
    assert.doesNotMatch(py, /写给三岁|dad-laika|daughter-laika|cinema-studio|pi-ops/i);
  }
});

test('handcrafted stop-motion/clay/vinyl forge spec, cinema lightingPreset, DOF fstop/blades, and stopMotion cadence', async () => {
  // 1. Auto-selects `handcrafted` when `craftStyle` is supplied without explicit archetype
  const feltSpec = normalizeCharacterForgeSpec({
    craftStyle: 'needle-felt',
    age: 'toddler',
    heightMeters: 0.82,
    headToBodyRatio: 2.8,
    handcrafted: {
      collarStyle: 'scalloped-peter-pan',
      surfaceImperfection: 0.72,
      translucentHalo: true,
      catchlightShape: 'softbox',
      browFuzz: true,
      mouthDimples: true,
      hairAccent: { enabled: true, color: '#D24034', stitchColor: '#FAF0DE', side: 'right' },
      expressionRest: { eyeOpen: 0.96, smile: 0.45, tender: 0.0, wetness: 0.0 },
    },
  });
  assert.equal(feltSpec.archetype, 'handcrafted');
  assert.equal(feltSpec.handcrafted?.craftStyle, 'needle-felt');
  assert.equal(feltSpec.handcrafted?.collarStyle, 'scalloped-peter-pan');
  assert.equal(feltSpec.handcrafted?.catchlightShape, 'softbox');
  assert.equal(feltSpec.handcrafted?.translucentHalo, true);
  assert.equal(feltSpec.handcrafted?.browFuzz, true);
  assert.equal(feltSpec.handcrafted?.mouthDimples, true);
  assert.equal(feltSpec.handcrafted?.hairAccent?.enabled, true);
  assert.equal(feltSpec.hair.style, 'feathered-bob');

  // 2. Designer-vinyl preset defaults to hairless smooth mascot idiom
  const vinylSpec = normalizeCharacterForgeSpec({
    archetype: 'handcrafted',
    craftStyle: 'designer-vinyl',
    heightMeters: 0.65,
    headToBodyRatio: 2.2,
  });
  assert.equal(vinylSpec.archetype, 'handcrafted');
  assert.equal(vinylSpec.handcrafted?.craftStyle, 'designer-vinyl');
  assert.equal(vinylSpec.hair.style, 'none');
  assert.equal(vinylSpec.handcrafted?.translucentHalo, false);
  assert.equal(vinylSpec.handcrafted?.mouthDimples, false);

  // 3. Matte-clay preset defaults cleanly
  const claySpec = normalizeCharacterForgeSpec({
    archetype: 'handcrafted',
    craftStyle: 'matte-clay',
    age: 'adult',
  });
  assert.equal(claySpec.handcrafted?.craftStyle, 'matte-clay');
  assert.equal(claySpec.hair.style, 'tousled-layered');
  assert.equal(claySpec.handcrafted?.collarStyle, 'ribbed-mock');

  // 4. Scene render settings normalize cinema lightingPreset, DOF fstop/blades, stopMotion cadence, and handcrafted hair styles
  const sceneDoc = normalizeScene({
    schema: 'pi3d/v1',
    title: 'Handcrafted Cinema Render Contract',
    render: {
      backend: 'blender-cycles',
      lightingPreset: 'stopmotion-warm-cool',
      dof: { enabled: true, fstop: 2.4, blades: 7, focusDistance: 2.1 },
      bloom: { enabled: true, threshold: 1.35, strength: 0.22, radius: 0.55 },
      stopMotion: { enabled: true, stepFrames: 2, subtleBoil: 0.18, seed: 42 },
    },
    objects: [
      {
        id: 'hero-felt',
        type: 'glb',
        geometry: { assetPath: 'assets/characters/hero.glb' },
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        hairGroom: { enabled: true, style: 'feathered-bob', groomPath: 'assets/characters/hero.groom.json' },
      },
    ],
  });
  assert.equal(sceneDoc.render?.lightingPreset, 'stopmotion-warm-cool');
  assert.equal(sceneDoc.render?.dof?.fstop, 2.4);
  assert.equal(sceneDoc.render?.dof?.blades, 7);
  assert.equal(sceneDoc.render?.stopMotion?.enabled, true);
  assert.equal(sceneDoc.render?.stopMotion?.stepFrames, 2);
  assert.equal(sceneDoc.render?.stopMotion?.subtleBoil, 0.18);
  assert.equal(sceneDoc.objects[0]?.hairGroom?.style, 'feathered-bob');

  // 5. Verify Blender scripts expose handcrafted forge & cinema presets cleanly (zero episode/character leakage)
  const bridgePy = await readFile(new URL('../src/render/blender-bridge.py', import.meta.url), 'utf8');
  const forgePy = await readFile(new URL('../src/render/blender-forge.py', import.meta.url), 'utf8');
  assert.match(forgePy, /def forge_handcrafted_character/);
  assert.match(forgePy, /def _hc_create_biped_armature/);
  assert.match(bridgePy, /def apply_handcrafted_cycles_upgrades/);
  assert.match(bridgePy, /def setup_cinema_lighting_preset/);
  assert.match(bridgePy, /def setup_compositor_postfx/);
  assert.match(bridgePy, /def apply_stop_motion_boil/);
  for (const py of [bridgePy, forgePy]) {
    assert.doesNotMatch(py, /dengdou|灯豆|写给三岁|dad-laika|daughter-laika|cinema-studio|pi-ops/i);
  }
});
