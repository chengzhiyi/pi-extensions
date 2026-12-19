/**
 * Style-neutral 3D narrative primitives (`macWindow`, `macFolder`, `mascot`) for `@chengzhiyi/pi-3d`.
 * Zero hardcoded brand logos, OS trademarks, or story-specific character logic.
 */
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import type { EvaluatedActingActorState } from '../contract/acting.ts';
import { clamp } from '../contract/rig.ts';
import type { EvaluatedObjectTransform } from '../contract/timeline.ts';
import type { Scene3DObject, Vec3 } from '../contract/types.ts';
import { paintDesktopWindow, type EvaluatedDisplayWindow } from './display-surface.ts';

export interface MascotRigParts {
  body: THREE.Group;
  head: THREE.Group;
  eyeL: THREE.Mesh;
  eyeR: THREE.Mesh;
  mouth: THREE.Mesh;
  earL: THREE.Group;
  earR: THREE.Group;
  armL: THREE.Group;
  armR: THREE.Group;
  legL: THREE.Group;
  legR: THREE.Group;
  antenna: THREE.Group;
  rest: Record<string, { position: Vec3; rotation: Vec3; scale: Vec3 }>;
}

function recordRest(parts: Record<string, THREE.Object3D>): Record<string, { position: Vec3; rotation: Vec3; scale: Vec3 }> {
  const out: Record<string, { position: Vec3; rotation: Vec3; scale: Vec3 }> = {};
  for (const [k, obj] of Object.entries(parts)) {
    out[k] = {
      position: [obj.position.x, obj.position.y, obj.position.z],
      rotation: [obj.rotation.x, obj.rotation.y, obj.rotation.z],
      scale: [obj.scale.x, obj.scale.y, obj.scale.z],
    };
  }
  return out;
}

/**
 * Create a style-neutral 3D floating desktop window panel (`macWindow`).
 */
export function createMacWindowNode(spec: Scene3DObject): THREE.Group {
  const g = spec.geometry ?? {};
  const m = spec.material ?? {};
  const width = g.width ?? 2.4;
  const height = g.height ?? 1.5;
  const depth = g.depth ?? 0.06;
  const opacity = m.opacity ?? 1;
  const isTransparent = opacity < 1;
  const depthWrite = typeof m.depthWrite === 'boolean' ? m.depthWrite : !isTransparent;

  const group = new THREE.Group();
  group.position.set(...spec.position);
  group.rotation.set(...spec.rotation);
  group.scale.set(...spec.scale);

  // Rounded chassis body
  const chassisGeo = new RoundedBoxGeometry(width, height, depth, 4, Math.min(0.06, depth * 0.45));
  const chassisMat = new THREE.MeshPhysicalMaterial({
    color: g.headerColor || m.color || '#1e293b',
    metalness: m.metalness ?? 0.25,
    roughness: m.roughness ?? 0.3,
    clearcoat: m.clearcoat ?? 0.35,
    transparent: isTransparent,
    opacity,
    depthWrite,
  });
  const chassis = new THREE.Mesh(chassisGeo, chassisMat);
  chassis.castShadow = spec.castShadow ?? true;
  chassis.receiveShadow = spec.receiveShadow ?? true;
  group.add(chassis);

  // High-DPI Canvas2D window UI face
  const canvas = document.createElement('canvas');
  canvas.width = 960;
  canvas.height = Math.max(240, Math.round((960 * height) / Math.max(0.2, width)));
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const winState: EvaluatedDisplayWindow = {
      id: spec.id,
      kind: g.windowKind ?? 'notes',
      title: g.title || g.text || spec.name || 'Workspace Window',
      x: 10,
      y: 10,
      width: canvas.width - 20,
      height: canvas.height - 20,
      zIndex: 0,
      openProgress: 1,
      opacity: 1,
      scale: 1,
      accentColor: g.accentColor || '#38bdf8',
      bgColor: g.bgColor || '#0f172a',
      headerColor: g.headerColor || '#1e293b',
      textColor: g.textColor || '#f8fafc',
      visibleLines:
        g.lines && g.lines.length > 0
          ? g.lines
          : [g.subtitle || g.subtext || 'Ready for collaborative editing.', 'Status: Active · Local-first'],
      totalCharsRevealed: 9999,
      selectedLine: -1,
      deletedLines: new Set(),
      ...(g.progress !== undefined ? { progress: g.progress } : {}),
      toggles: [],
      buttons: [],
    };
    paintDesktopWindow(ctx, winState, g.showControls !== false);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  tex.needsUpdate = true;

  const faceGeo = new THREE.PlaneGeometry(width * 0.985, height * 0.985);
  const faceMat = new THREE.MeshBasicMaterial({
    map: tex,
    transparent: true,
    opacity,
    depthWrite: false,
    toneMapped: false,
  });
  const face = new THREE.Mesh(faceGeo, faceMat);
  face.position.z = depth * 0.5 + 0.002;
  group.add(face);

  return group;
}

/**
 * Create a style-neutral sculpted 3D folder (`macFolder`) with hinged front flap,
 * inner document sheets, and optional label / count badge.
 */
export function createMacFolderNode(spec: Scene3DObject): THREE.Group {
  const g = spec.geometry ?? {};
  const m = spec.material ?? {};
  const width = g.width ?? 1.1;
  const height = g.height ?? 0.82;
  const depth = g.depth ?? 0.14;
  const baseColor = m.color || g.accentColor || '#38bdf8';
  const tabColor = g.tabColor || baseColor;
  const openAmount = clamp(g.openAmount ?? 0.18, 0, 1);

  const group = new THREE.Group();
  group.position.set(...spec.position);
  group.rotation.set(...spec.rotation);
  group.scale.set(...spec.scale);

  const backMat = new THREE.MeshPhysicalMaterial({
    color: tabColor,
    metalness: m.metalness ?? 0.12,
    roughness: m.roughness ?? 0.36,
    clearcoat: 0.2,
  });
  const frontMat = new THREE.MeshPhysicalMaterial({
    color: baseColor,
    metalness: m.metalness ?? 0.1,
    roughness: m.roughness ?? 0.32,
    clearcoat: 0.28,
  });

  // Back plate
  const backPlate = new THREE.Mesh(
    new RoundedBoxGeometry(width, height * 0.88, depth * 0.28, 3, 0.025),
    backMat,
  );
  backPlate.position.set(0, -height * 0.06, -depth * 0.32);
  backPlate.castShadow = spec.castShadow ?? true;
  backPlate.receiveShadow = spec.receiveShadow ?? true;
  group.add(backPlate);

  // Upper-left tab
  const tabW = width * 0.4;
  const tabH = height * 0.18;
  const tab = new THREE.Mesh(
    new RoundedBoxGeometry(tabW, tabH, depth * 0.28, 3, 0.025),
    backMat,
  );
  tab.position.set(-width * 0.5 + tabW * 0.5 + 0.03, height * 0.42, -depth * 0.32);
  tab.castShadow = spec.castShadow ?? true;
  group.add(tab);

  // Inner document paper sheets
  const paperMat = new THREE.MeshStandardMaterial({ color: '#f8fafc', roughness: 0.82, metalness: 0 });
  for (let i = 0; i < 2; i++) {
    const sheet = new THREE.Mesh(
      new THREE.BoxGeometry(width * 0.86, height * 0.74, 0.014),
      paperMat,
    );
    sheet.position.set((i - 0.5) * 0.03, -height * 0.02 + i * 0.025, -depth * 0.1 + i * 0.035);
    sheet.rotation.z = (i - 0.5) * 0.04;
    group.add(sheet);
  }

  // Front hinged flap pivoting along the bottom edge
  const flapPivot = new THREE.Group();
  flapPivot.name = 'flap';
  flapPivot.position.set(0, -height * 0.5, depth * 0.12);
  flapPivot.rotation.x = openAmount * 0.55;
  const flapMesh = new THREE.Mesh(
    new RoundedBoxGeometry(width, height * 0.78, depth * 0.32, 3, 0.03),
    frontMat,
  );
  flapMesh.position.set(0, height * 0.39, 0);
  flapMesh.castShadow = spec.castShadow ?? true;
  flapMesh.receiveShadow = spec.receiveShadow ?? true;
  flapPivot.add(flapMesh);

  // Optional label / count badge painted on the front flap
  if (g.label || (g.badgeCount !== undefined && g.badgeCount > 0)) {
    const lc = document.createElement('canvas');
    lc.width = 512;
    lc.height = 256;
    const lctx = lc.getContext('2d');
    if (lctx) {
      lctx.clearRect(0, 0, 512, 256);
      if (g.label) {
        lctx.fillStyle = 'rgba(15, 23, 42, 0.86)';
        lctx.font = '700 44px system-ui, -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif';
        lctx.textAlign = 'center';
        lctx.textBaseline = 'middle';
        lctx.fillText(g.label.slice(0, 18), 256, 150, 440);
      }
      if (g.badgeCount !== undefined && g.badgeCount > 0) {
        lctx.fillStyle = '#ef4444';
        lctx.beginPath();
        lctx.arc(430, 58, 34, 0, Math.PI * 2);
        lctx.fill();
        lctx.fillStyle = '#ffffff';
        lctx.font = '700 32px system-ui, -apple-system, sans-serif';
        lctx.textAlign = 'center';
        lctx.textBaseline = 'middle';
        lctx.fillText(String(Math.min(999, g.badgeCount)), 430, 60);
      }
    }
    const ltex = new THREE.CanvasTexture(lc);
    ltex.colorSpace = THREE.SRGBColorSpace;
    const labelPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(width * 0.9, height * 0.56),
      new THREE.MeshBasicMaterial({ map: ltex, transparent: true, depthWrite: false, toneMapped: false }),
    );
    labelPlane.position.set(0, height * 0.42, depth * 0.17);
    flapPivot.add(labelPlane);
  }

  group.add(flapPivot);
  return group;
}

/**
 * Create a style-neutral articulated procedural 3D character rig (`mascot`).
 * Grounded so feet rest cleanly at local `y = 0`.
 */
export function createMascotNode(spec: Scene3DObject): THREE.Group {
  const g = spec.geometry ?? {};
  const m = spec.material ?? {};
  const style = g.mascotStyle ?? 'rounded';
  const bodyColor = g.bodyColor || m.color || '#38bdf8';
  const faceColor = g.faceColor || '#0f172a';
  const accentColor = g.accentColor || '#a855f7';
  const limbColor = g.limbColor || '#1e293b';
  const headScale = clamp(g.headScale ?? 1, 0.4, 2);

  const root = new THREE.Group();
  root.position.set(...spec.position);
  root.rotation.set(...spec.rotation);
  root.scale.set(...spec.scale);

  const bodyMat = new THREE.MeshPhysicalMaterial({
    color: bodyColor,
    metalness: m.metalness ?? 0.12,
    roughness: m.roughness ?? 0.34,
    clearcoat: m.clearcoat ?? 0.35,
  });
  const limbMat = new THREE.MeshStandardMaterial({
    color: limbColor,
    metalness: 0.18,
    roughness: 0.45,
  });
  const faceMat = new THREE.MeshStandardMaterial({
    color: faceColor,
    metalness: 0.25,
    roughness: 0.2,
  });
  const eyeMat = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    emissive: '#e0f2fe',
    emissiveIntensity: 0.7,
    roughness: 0.15,
  });
  const mouthMat = new THREE.MeshStandardMaterial({
    color: '#f8fafc',
    emissive: accentColor,
    emissiveIntensity: 0.35,
    roughness: 0.25,
  });
  const accentMat = new THREE.MeshStandardMaterial({
    color: accentColor,
    emissive: accentColor,
    emissiveIntensity: g.antennaGlow ?? 0.65,
    roughness: 0.25,
  });

  // Body pivot (feet sit at y=0, legs are 0.26 tall)
  const body = new THREE.Group();
  body.name = 'body';
  body.position.set(0, 0.26, 0);
  root.add(body);

  const torsoGeo =
    style === 'cube'
      ? new THREE.BoxGeometry(0.46, 0.44, 0.38)
      : style === 'capsule'
        ? new THREE.CapsuleGeometry(0.22, 0.24, 10, 20)
        : new RoundedBoxGeometry(0.46, 0.44, 0.38, 4, 0.1);
  const torsoMesh = new THREE.Mesh(torsoGeo, bodyMat);
  torsoMesh.position.set(0, 0.22, 0);
  torsoMesh.castShadow = spec.castShadow ?? true;
  torsoMesh.receiveShadow = spec.receiveShadow ?? true;
  body.add(torsoMesh);

  // Subtle chest emblem dot
  const chestDot = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.02, 20), accentMat);
  chestDot.rotation.x = Math.PI / 2;
  chestDot.position.set(0, 0.24, 0.195);
  body.add(chestDot);

  // Head pivot
  const head = new THREE.Group();
  head.name = 'head';
  head.position.set(0, 0.46, 0);
  head.scale.setScalar(headScale);
  body.add(head);

  const headGeo =
    style === 'cube'
      ? new THREE.BoxGeometry(0.52, 0.42, 0.44)
      : style === 'capsule'
        ? new THREE.SphereGeometry(0.26, 24, 20)
        : new RoundedBoxGeometry(0.52, 0.42, 0.44, 4, 0.11);
  const headMesh = new THREE.Mesh(headGeo, bodyMat);
  headMesh.position.set(0, 0.21, 0);
  headMesh.castShadow = spec.castShadow ?? true;
  headMesh.receiveShadow = spec.receiveShadow ?? true;
  head.add(headMesh);

  // Visor face plate
  const visor = new THREE.Mesh(new RoundedBoxGeometry(0.4, 0.24, 0.04, 3, 0.04), faceMat);
  visor.position.set(0, 0.21, 0.215);
  head.add(visor);

  // Eyes
  const eyeGeo = new THREE.CapsuleGeometry(0.032, 0.036, 8, 12);
  const eyeL = new THREE.Mesh(eyeGeo, eyeMat);
  eyeL.name = 'eye_l';
  eyeL.position.set(-0.095, 0.23, 0.24);
  head.add(eyeL);

  const eyeR = new THREE.Mesh(eyeGeo, eyeMat);
  eyeR.name = 'eye_r';
  eyeR.position.set(0.095, 0.23, 0.24);
  head.add(eyeR);

  // Mouth
  const mouth = new THREE.Mesh(new RoundedBoxGeometry(0.11, 0.032, 0.02, 2, 0.01), mouthMat);
  mouth.name = 'mouth';
  mouth.position.set(0, 0.145, 0.24);
  head.add(mouth);

  // Articulated ears / side accents
  const earL = new THREE.Group();
  earL.name = 'ear_l';
  earL.position.set(-0.26, 0.27, 0);
  const earMeshL = new THREE.Mesh(CapsuleOrRoundedEar(), accentMat);
  earMeshL.position.set(-0.04, 0.06, 0);
  earMeshL.rotation.z = 0.25;
  earL.add(earMeshL);
  head.add(earL);

  const earR = new THREE.Group();
  earR.name = 'ear_r';
  earR.position.set(0.26, 0.27, 0);
  const earMeshR = new THREE.Mesh(CapsuleOrRoundedEar(), accentMat);
  earMeshR.position.set(0.04, 0.06, 0);
  earMeshR.rotation.z = -0.25;
  earR.add(earMeshR);
  head.add(earR);

  // Optional top antenna
  const antenna = new THREE.Group();
  antenna.name = 'antenna';
  antenna.position.set(0, 0.42, 0);
  const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.015, 0.12, 10), limbMat);
  stem.position.set(0, 0.06, 0);
  const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.036, 14, 12), accentMat);
  bulb.position.set(0, 0.13, 0);
  antenna.add(stem, bulb);
  head.add(antenna);

  // Shoulder-pivoted arms
  const armL = new THREE.Group();
  armL.name = 'arm_l';
  armL.position.set(-0.27, 0.36, 0);
  const armMeshL = new THREE.Mesh(new THREE.CapsuleGeometry(0.055, 0.18, 8, 12), limbMat);
  armMeshL.position.set(0, -0.12, 0);
  armMeshL.castShadow = spec.castShadow ?? true;
  armL.add(armMeshL);
  body.add(armL);

  const armR = new THREE.Group();
  armR.name = 'arm_r';
  armR.position.set(0.27, 0.36, 0);
  const armMeshR = new THREE.Mesh(new THREE.CapsuleGeometry(0.055, 0.18, 8, 12), limbMat);
  armMeshR.position.set(0, -0.12, 0);
  armMeshR.castShadow = spec.castShadow ?? true;
  armR.add(armMeshR);
  body.add(armR);

  // Hip-pivoted legs (bottom of foot rests strictly at y = 0)
  const legL = new THREE.Group();
  legL.name = 'leg_l';
  legL.position.set(-0.12, 0.26, 0);
  const legMeshL = new THREE.Mesh(new THREE.CapsuleGeometry(0.06, 0.14, 8, 12), limbMat);
  legMeshL.position.set(0, -0.13, 0);
  legMeshL.castShadow = spec.castShadow ?? true;
  legL.add(legMeshL);
  root.add(legL);

  const legR = new THREE.Group();
  legR.name = 'leg_r';
  legR.position.set(0.12, 0.26, 0);
  const legMeshR = new THREE.Mesh(new THREE.CapsuleGeometry(0.06, 0.14, 8, 12), limbMat);
  legMeshR.position.set(0, -0.13, 0);
  legMeshR.castShadow = spec.castShadow ?? true;
  legR.add(legMeshR);
  root.add(legR);

  const rig: MascotRigParts = {
    body,
    head,
    eyeL,
    eyeR,
    mouth,
    earL,
    earR,
    armL,
    armR,
    legL,
    legR,
    antenna,
    rest: recordRest({
      body,
      head,
      eye_l: eyeL,
      eye_r: eyeR,
      mouth,
      ear_l: earL,
      ear_r: earR,
      arm_l: armL,
      arm_r: armR,
      leg_l: legL,
      leg_r: legR,
      antenna,
    }),
  };
  root.userData.mascotRig = rig;
  applyMascotActingState(root, spec, undefined, {});
  return root;
}

function CapsuleOrRoundedEar(): THREE.BufferGeometry {
  return new THREE.CapsuleGeometry(0.042, 0.09, 8, 12);
}

/**
 * Deterministically apply expression, acting cues, procedural habits, locomotion limbs,
 * and explicit `<objectId>::<part>` sub-node tracks to a `mascot` rig at every frame.
 */
export function applyMascotActingState(
  root: THREE.Object3D,
  spec: Scene3DObject,
  acting: EvaluatedActingActorState | undefined,
  subNodes: Record<string, EvaluatedObjectTransform>,
) {
  const rig = root.userData.mascotRig as MascotRigParts | undefined;
  if (!rig) return;

  const partMap: Record<string, THREE.Object3D> = {
    body: rig.body,
    head: rig.head,
    eye_l: rig.eyeL,
    eye_r: rig.eyeR,
    mouth: rig.mouth,
    ear_l: rig.earL,
    ear_r: rig.earR,
    arm_l: rig.armL,
    arm_r: rig.armR,
    leg_l: rig.legL,
    leg_r: rig.legR,
    antenna: rig.antenna,
  };

  // 1. Reset every part to its exact rest pose
  for (const [key, obj] of Object.entries(partMap)) {
    const r = rig.rest[key];
    if (!r) continue;
    obj.position.set(...r.position);
    obj.rotation.set(...r.rotation);
    obj.scale.set(...r.scale);
  }

  // 2. Apply static expression defaults from `spec.geometry`
  const g = spec.geometry ?? {};
  let eyeOpen = g.eyeOpen ?? 1;
  let mouthOpen = g.mouthOpen ?? 0.08;
  let earTilt = g.earTilt ?? 0;

  if (!acting && g.expression && g.expression !== 'neutral') {
    if (g.expression === 'happy') {
      eyeOpen *= 0.85;
      mouthOpen = Math.max(mouthOpen, 0.55);
      earTilt += 0.22;
    } else if (g.expression === 'curious') {
      eyeOpen *= 1.12;
      earTilt += 0.28;
      rig.head.rotation.z += 0.18;
    } else if (g.expression === 'focused') {
      eyeOpen *= 0.78;
      earTilt -= 0.1;
      rig.head.rotation.x += 0.08;
    } else if (g.expression === 'surprised') {
      eyeOpen *= 1.3;
      mouthOpen = Math.max(mouthOpen, 0.8);
      earTilt += 0.35;
    } else if (g.expression === 'sleepy') {
      eyeOpen *= 0.24;
      earTilt -= 0.4;
      rig.head.rotation.x += 0.2;
    } else if (g.expression === 'proud') {
      mouthOpen = Math.max(mouthOpen, 0.42);
      earTilt += 0.25;
      rig.head.rotation.x -= 0.12;
    } else if (g.expression === 'concerned') {
      earTilt -= 0.3;
      rig.head.rotation.z -= 0.14;
    }
  }

  // 3. Apply evaluated acting cues, habits, lip-sync, and bipedal locomotion limbs
  if (acting) {
    eyeOpen = acting.eyeOpen;
    mouthOpen = acting.mouthOpen;
    earTilt += acting.earTilt;

    if (acting.locomotion) {
      const loc = acting.locomotion;
      rig.legL.rotation.x += loc.leftLegRotation[0];
      rig.legL.rotation.y += loc.leftLegRotation[1];
      rig.legL.rotation.z += loc.leftLegRotation[2];
      rig.legR.rotation.x += loc.rightLegRotation[0];
      rig.legR.rotation.y += loc.rightLegRotation[1];
      rig.legR.rotation.z += loc.rightLegRotation[2];
      rig.armL.rotation.x += loc.leftArmRotation[0];
      rig.armL.rotation.y += loc.leftArmRotation[1];
      rig.armL.rotation.z += loc.leftArmRotation[2];
      rig.armR.rotation.x += loc.rightArmRotation[0];
      rig.armR.rotation.y += loc.rightArmRotation[1];
      rig.armR.rotation.z += loc.rightArmRotation[2];
    }
  }

  // 4. Apply `<objectId>::<part>` sub-node offsets (from acting channels & timeline tracks)
  for (const [partKey, obj] of Object.entries(partMap)) {
    const ev = subNodes[`${spec.id}::${partKey}`];
    if (!ev) continue;
    obj.position.x += ev.position[0];
    obj.position.y += ev.position[1];
    obj.position.z += ev.position[2];
    obj.rotation.x += ev.rotation[0];
    obj.rotation.y += ev.rotation[1];
    obj.rotation.z += ev.rotation[2];
    obj.scale.x *= ev.scale[0];
    obj.scale.y *= ev.scale[1];
    obj.scale.z *= ev.scale[2];
  }

  // 5. Final eye/mouth/ear sculptural scaling
  const eyeScaleY = clamp(eyeOpen, 0.05, 1.5);
  rig.eyeL.scale.y *= eyeScaleY;
  rig.eyeR.scale.y *= eyeScaleY;
  rig.mouth.scale.y *= 0.6 + clamp(mouthOpen, 0, 1) * 2.6;
  rig.mouth.scale.x *= 0.85 + clamp(mouthOpen, 0, 1) * 0.45;
  rig.earL.rotation.z += earTilt;
  rig.earR.rotation.z -= earTilt;
}
