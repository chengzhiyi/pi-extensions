#!/usr/bin/env python3
"""
Deterministic, style-neutral Blender (>= 4.2) offline rendering bridge for `.pi3d` scenes.

- Runs strictly headless (`--background --factory-startup --disable-autoexec`).
- Aligns Three.js / glTF 2.0 right-handed Y-up coordinates into Blender Z-up via exact basis
  conjugation B = Rx(+90 deg), matching vertical FOV cameras, physical DoF, lights, HDRI,
  primitives, imported `.glb` assets, animations, sub-node transforms, and shape keys (morphs).
- Supports AgX / Khronos PBR Neutral / Standard color management, Principled BSDF PBR,
  Subsurface Scattering (SSS), Sheen, and generic procedural fine surface fuzz (hair strands).
- Auto-configures Apple Metal / OptiX / CUDA / HIP / oneAPI / CPU + OpenImageDenoise (Cycles)
  and Blender 4.2-5.x EEVEE compatibility.
- Strictly jails every referenced workspace asset inside the working directory.
"""

import argparse
import base64
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import bmesh
import bpy
from mathutils import Euler, Matrix, Vector


# Basis conversion: Three.js / glTF Y-up -> Blender Z-up
# (x, y, z)_three -> (x, -z, y)_blender; det(B) = +1 (preserves winding order)
BASIS_T2B = Matrix.Rotation(math.radians(90.0), 4, 'X')
BASIS_B2T = BASIS_T2B.inverted()


def log_progress(text: str) -> None:
    print(f"PI3D_PROGRESS {text}", flush=True)


def parse_cli_args() -> argparse.Namespace:
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []

    p = argparse.ArgumentParser(description="pi-3d headless Blender bridge")
    p.add_argument("--mode", choices=["frame", "sequence", "export_blend"], required=True)
    p.add_argument("--scene", required=True)
    p.add_argument("--output", default="")
    p.add_argument("--output-dir", default="")
    p.add_argument("--mp4-output", default="")
    p.add_argument("--engine", choices=["cycles", "eevee"], default="cycles")
    p.add_argument("--width", type=int, default=1280)
    p.add_argument("--height", type=int, default=720)
    p.add_argument("--time", type=float, default=0.0)
    p.add_argument("--fps", type=int, default=24)
    p.add_argument("--start-time", type=float, default=0.0)
    p.add_argument("--end-time", type=float, default=4.0)
    p.add_argument("--samples", type=int, default=32)
    p.add_argument("--denoise", default="1")
    p.add_argument("--device", choices=["auto", "metal", "cuda", "optix", "hip", "cpu"], default="auto")
    p.add_argument("--resume", default="0")
    p.add_argument("--transparent", default="0")
    p.add_argument("--safe-zone", default="0")
    p.add_argument("--pack-resources", default="1")
    p.add_argument("--cleanup-scene", default="0")
    p.add_argument("--scene-base-dir", default="")
    return p.parse_args(argv)


def clamp(v: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, float(v)))


def srgb_to_linear_channel(c: float) -> float:
    c = clamp(c, 0.0, 1.0)
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def hex_to_linear_rgba(hex_str: str | None, fallback: str = "#808080", alpha: float = 1.0) -> tuple[float, float, float, float]:
    raw = (hex_str or fallback).strip()
    if not raw.startswith("#"):
        raw = fallback
    h = raw.lstrip("#")
    if len(h) == 3:
        h = "".join(ch * 2 for ch in h)
    if len(h) != 6:
        h = fallback.lstrip("#")
    try:
        r = int(h[0:2], 16) / 255.0
        g = int(h[2:4], 16) / 255.0
        b = int(h[4:6], 16) / 255.0
    except ValueError:
        r, g, b = 0.5, 0.5, 0.5
    return (
        srgb_to_linear_channel(r),
        srgb_to_linear_channel(g),
        srgb_to_linear_channel(b),
        clamp(alpha, 0.0, 1.0),
    )


def resolve_jailed_path(workspace_root: Path, ref: str, scene_base_dir: Path | None = None) -> Path | None:
    if not isinstance(ref, str):
        return None
    cleaned = ref.strip()
    if not cleaned or cleaned.startswith("data:") or cleaned.startswith("builtin:"):
        return None
    if "\0" in cleaned or "\\" in cleaned:
        return None
    ws_real = workspace_root.resolve()
    candidates = []
    if cleaned.startswith("./") or cleaned.startswith("../"):
        if scene_base_dir is not None:
            candidates.append((scene_base_dir / cleaned).resolve())
        candidates.append((ws_real / cleaned).resolve())
    else:
        candidates.append((ws_real / cleaned.lstrip("/")).resolve())
        if scene_base_dir is not None:
            candidates.append((scene_base_dir / cleaned.lstrip("/")).resolve())

    for cand in candidates:
        try:
            cand.relative_to(ws_real)
        except ValueError:
            continue
        if cand.is_file():
            return cand
    return None


def resolve_jailed_output(workspace_root: Path, rel_path: str) -> Path:
    ws_real = workspace_root.resolve()
    if not rel_path or "\0" in rel_path or "\\" in rel_path or rel_path.startswith("/") or ".." in Path(rel_path).parts:
        raise ValueError(f"Unsafe output path: {rel_path}")
    target = (ws_real / rel_path).resolve()
    target.relative_to(ws_real)
    return target


def three_trs_to_blender_matrix(pos, rot, scale) -> Matrix:
    px, py, pz = float(pos[0]), float(pos[1]), float(pos[2])
    rx, ry, rz = float(rot[0]), float(rot[1]), float(rot[2])
    sx, sy, sz = float(scale[0]), float(scale[1]), float(scale[2])
    # Three.js default Euler order is XYZ
    m_t = Matrix.Translation(Vector((px, py, pz)))
    m_r = Euler((rx, ry, rz), 'XYZ').to_matrix().to_4x4()
    m_s = Matrix.Diagonal(Vector((sx, sy, sz, 1.0)))
    m_three = m_t @ m_r @ m_s
    return BASIS_T2B @ m_three @ BASIS_B2T


def three_vec_to_blender(v) -> Vector:
    return Vector((float(v[0]), -float(v[2]), float(v[1])))


def set_bsdf_input(bsdf, names: list[str], value) -> None:
    for name in names:
        sock = bsdf.inputs.get(name)
        if sock is not None:
            try:
                sock.default_value = value
                return
            except Exception:
                continue


def get_bsdf_input(bsdf, names: list[str]):
    for name in names:
        sock = bsdf.inputs.get(name)
        if sock is not None:
            return sock
    return None


def load_image_from_ref(ref: str, workspace_root: Path, scene_base_dir: Path | None, temp_dir: Path, non_color: bool = False):
    if not isinstance(ref, str) or not ref.strip():
        return None
    if ref.startswith("data:image/"):
        try:
            header, b64 = ref.split(",", 1)
            ext = ".png"
            if "jpeg" in header or "jpg" in header:
                ext = ".jpg"
            elif "webp" in header:
                ext = ".webp"
            raw = base64.b64decode(b64)
            tmp_file = temp_dir / f"tex_{abs(hash(ref)) % 10000000}{ext}"
            tmp_file.write_bytes(raw)
            img = bpy.data.images.load(str(tmp_file), check_existing=True)
            if non_color:
                img.colorspace_settings.name = 'Non-Color'
            return img
        except Exception:
            return None

    path = resolve_jailed_path(workspace_root, ref, scene_base_dir)
    if path is None:
        return None
    try:
        img = bpy.data.images.load(str(path), check_existing=True)
        if non_color:
            img.colorspace_settings.name = 'Non-Color'
        return img
    except Exception:
        return None


def build_pbr_material(
    name: str,
    mat_spec: dict | None,
    workspace_root: Path,
    scene_base_dir: Path | None,
    temp_dir: Path,
    unlit: bool = False,
    image_src: str | None = None,
) -> bpy.types.Material:
    mat = bpy.data.materials.new(name=name)
    if bpy.app.version < (5, 0, 0):
        mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()

    out_node = nt.nodes.new("ShaderNodeOutputMaterial")
    out_node.location = (500, 0)

    spec = mat_spec or {}
    color_rgba = hex_to_linear_rgba(spec.get("color"), "#8b92a5", 1.0)
    opacity = clamp(spec.get("opacity", 1.0), 0.0, 1.0)

    if unlit:
        em = nt.nodes.new("ShaderNodeEmission")
        em.name = "Pi3DUnlitEmission"
        em.location = (180, 0)
        em.inputs["Color"].default_value = color_rgba
        em.inputs["Strength"].default_value = 1.0
        transp = nt.nodes.new("ShaderNodeBsdfTransparent")
        transp.location = (180, -160)
        mix = nt.nodes.new("ShaderNodeMixShader")
        mix.name = "Pi3DOpacityMix"
        mix.location = (360, 0)
        mix.inputs["Fac"].default_value = opacity
        nt.links.new(transp.outputs["BSDF"], mix.inputs[1])
        nt.links.new(em.outputs["Emission"], mix.inputs[2])
        nt.links.new(mix.outputs["Shader"], out_node.inputs["Surface"])
        src = image_src or spec.get("map")
        if src:
            img = load_image_from_ref(src, workspace_root, scene_base_dir, temp_dir, non_color=False)
            if img is not None:
                tex = nt.nodes.new("ShaderNodeTexImage")
                tex.location = (-160, 0)
                tex.image = img
                nt.links.new(tex.outputs["Color"], em.inputs["Color"])
                if opacity < 0.999 or img.depth == 32:
                    math_mul = nt.nodes.new("ShaderNodeMath")
                    math_mul.name = "Pi3DOpacityMul"
                    math_mul.operation = 'MULTIPLY'
                    math_mul.inputs[1].default_value = opacity
                    nt.links.new(tex.outputs["Alpha"], math_mul.inputs[0])
                    nt.links.new(math_mul.outputs["Value"], mix.inputs["Fac"])
        return mat

    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.location = (180, 0)
    nt.links.new(bsdf.outputs["BSDF"], out_node.inputs["Surface"])

    set_bsdf_input(bsdf, ["Base Color"], color_rgba)
    set_bsdf_input(bsdf, ["Metallic"], clamp(spec.get("metalness", 0.2), 0.0, 1.0))
    set_bsdf_input(bsdf, ["Roughness"], clamp(spec.get("roughness", 0.35), 0.02, 1.0))
    set_bsdf_input(bsdf, ["Alpha"], opacity)

    # Clearcoat
    clearcoat = clamp(spec.get("clearcoat", 0.0), 0.0, 1.0)
    if clearcoat > 0.0:
        set_bsdf_input(bsdf, ["Coat Weight", "Clearcoat"], clearcoat)
        set_bsdf_input(bsdf, ["Coat Roughness", "Clearcoat Roughness"], clamp(spec.get("clearcoatRoughness", 0.1), 0.0, 1.0))

    # Emissive
    emissive_int = clamp(spec.get("emissiveIntensity", 0.0), 0.0, 20.0)
    if spec.get("emissive") and emissive_int > 0.0:
        set_bsdf_input(bsdf, ["Emission Color", "Emission"], hex_to_linear_rgba(spec.get("emissive"), "#000000", 1.0))
        set_bsdf_input(bsdf, ["Emission Strength"], emissive_int)

    # Sheen (felt, cloth, plush grazing micro-highlight)
    sheen = clamp(spec.get("sheen", 0.0), 0.0, 1.0)
    if sheen > 0.0:
        set_bsdf_input(bsdf, ["Sheen Weight", "Sheen"], sheen)
        set_bsdf_input(bsdf, ["Sheen Roughness"], clamp(spec.get("sheenRoughness", 0.65), 0.0, 1.0))
        if spec.get("sheenColor"):
            set_bsdf_input(bsdf, ["Sheen Tint"], hex_to_linear_rgba(spec.get("sheenColor"), "#ffffff", 1.0))

    # Subsurface Scattering (skin, wax, wool, felt, organic props)
    subsurface = clamp(spec.get("subsurface", 0.0), 0.0, 1.0)
    if subsurface > 0.0:
        if hasattr(bsdf, "subsurface_method"):
            try:
                bsdf.subsurface_method = 'RANDOM_WALK'
            except Exception:
                pass
        set_bsdf_input(bsdf, ["Subsurface Weight", "Subsurface"], subsurface)
        set_bsdf_input(bsdf, ["Subsurface Scale"], clamp(spec.get("subsurfaceScale", 0.05), 0.0, 5.0))
        sss_rad = spec.get("subsurfaceRadius")
        if isinstance(sss_rad, (list, tuple)) and len(sss_rad) >= 3:
            set_bsdf_input(
                bsdf,
                ["Subsurface Radius"],
                (clamp(sss_rad[0], 0.0, 10.0), clamp(sss_rad[1], 0.0, 10.0), clamp(sss_rad[2], 0.0, 10.0)),
            )

    # Transmission / Glass
    transmission = clamp(spec.get("transmission", 0.0), 0.0, 1.0)
    if transmission > 0.0:
        set_bsdf_input(bsdf, ["Transmission Weight", "Transmission"], transmission)
    if spec.get("ior") is not None:
        set_bsdf_input(bsdf, ["IOR"], clamp(spec.get("ior", 1.5), 1.0, 2.333))

    # Optional UV mapping node
    uv_repeat = spec.get("uvRepeat")
    uv_offset = spec.get("uvOffset")
    mapping_out = None
    if uv_repeat or uv_offset:
        tc = nt.nodes.new("ShaderNodeTexCoord")
        tc.location = (-680, 0)
        mp = nt.nodes.new("ShaderNodeMapping")
        mp.location = (-480, 0)
        if isinstance(uv_repeat, (list, tuple)) and len(uv_repeat) >= 2:
            mp.inputs["Scale"].default_value = (float(uv_repeat[0]), float(uv_repeat[1]), 1.0)
        if isinstance(uv_offset, (list, tuple)) and len(uv_offset) >= 2:
            mp.inputs["Location"].default_value = (float(uv_offset[0]), float(uv_offset[1]), 0.0)
        nt.links.new(tc.outputs["UV"], mp.inputs["Vector"])
        mapping_out = mp.outputs["Vector"]

    def attach_tex(ref_key: str, target_names: list[str], non_color: bool = False, y_pos: int = 0, is_normal: bool = False):
        src = spec.get(ref_key)
        if not src:
            return
        img = load_image_from_ref(src, workspace_root, scene_base_dir, temp_dir, non_color=non_color)
        if img is None:
            return
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.location = (-260, y_pos)
        tex.image = img
        if mapping_out is not None:
            nt.links.new(mapping_out, tex.inputs["Vector"])
        sock = get_bsdf_input(bsdf, target_names)
        if sock is None:
            return
        if is_normal:
            nrm = nt.nodes.new("ShaderNodeNormalMap")
            nrm.location = (-20, y_pos)
            nt.links.new(tex.outputs["Color"], nrm.inputs["Color"])
            nt.links.new(nrm.outputs["Normal"], sock)
        else:
            nt.links.new(tex.outputs["Color"], sock)

    attach_tex("map", ["Base Color"], non_color=False, y_pos=260)
    attach_tex("roughnessMap", ["Roughness"], non_color=True, y_pos=20)
    attach_tex("metalnessMap", ["Metallic"], non_color=True, y_pos=-200)
    attach_tex("normalMap", ["Normal"], non_color=True, y_pos=-420, is_normal=True)
    attach_tex("emissiveMap", ["Emission Color", "Emission"], non_color=False, y_pos=-640)

    return mat


def attach_procedural_fuzz(obj: bpy.types.Object, fuzz_spec: dict, base_mat: bpy.types.Material | None) -> None:
    """Attach a deterministic fine-fiber hair particle system for wool/felt/velvet/plush surfaces."""
    if obj.type != 'MESH' or not isinstance(fuzz_spec, dict) or not fuzz_spec.get("enabled"):
        return
    try:
        density = int(clamp(fuzz_spec.get("density", 4000), 100, 40000))
        length = clamp(fuzz_spec.get("length", 0.025), 0.001, 0.5)
        thickness = clamp(fuzz_spec.get("thickness", 0.002), 0.0002, 0.05)
        roughness = clamp(fuzz_spec.get("roughness", 0.35), 0.0, 1.0)
        clump = clamp(fuzz_spec.get("clump", 0.15), -1.0, 1.0)
        seed = int(clamp(fuzz_spec.get("seed", 1), 0, 999999))

        mod = obj.modifiers.new(name="Pi3DFuzz", type='PARTICLE_SYSTEM')
        ps = mod.particle_system
        ps.seed = seed
        settings = ps.settings
        settings.type = 'HAIR'
        settings.use_advanced_hair = True
        parent_count = max(120, min(2500, density // 6))
        child_mult = max(1, min(20, density // parent_count))
        settings.count = parent_count
        settings.hair_length = length
        settings.hair_step = 4
        settings.root_radius = thickness
        settings.tip_radius = thickness * 0.25
        settings.radius_scale = 1.0
        settings.render_type = 'PATH'
        settings.child_type = 'INTERPOLATED'
        settings.rendered_child_count = child_mult
        settings.child_nbr = min(child_mult, 4)
        settings.roughness_1 = roughness * 0.02
        settings.roughness_2 = roughness * 0.025
        settings.roughness_endpoint = roughness * 0.03
        settings.clump_factor = clump

        if fuzz_spec.get("color"):
            fuzz_mat = bpy.data.materials.new(name=f"{obj.name}_FuzzMat")
            if bpy.app.version < (5, 0, 0):
                fuzz_mat.use_nodes = True
            bsdf = fuzz_mat.node_tree.nodes.get("Principled BSDF")
            if bsdf is not None:
                set_bsdf_input(bsdf, ["Base Color"], hex_to_linear_rgba(fuzz_spec.get("color"), "#ffffff", 1.0))
                set_bsdf_input(bsdf, ["Roughness"], 0.82)
                set_bsdf_input(bsdf, ["Sheen Weight", "Sheen"], 0.85)
                set_bsdf_input(bsdf, ["Sheen Roughness"], 0.55)
            obj.data.materials.append(fuzz_mat)
            settings.material = len(obj.data.materials)
        elif base_mat is not None and len(obj.data.materials) > 0:
            settings.material = 1
    except Exception:
        # Never fail a render because of optional hair particle compatibility differences
        pass


def transform_mesh_three_to_blender(mesh: bpy.types.Mesh) -> None:
    """Convert newly created primitive vertices defined in Three.js Y-up space to Blender Z-up space."""
    mesh.transform(BASIS_T2B)
    mesh.update()


def create_primitive_mesh(obj_id: str, obj_type: str, geom: dict) -> bpy.types.Mesh:
    mesh = bpy.data.meshes.new(name=f"{obj_id}_mesh")
    bm = bmesh.new()

    if obj_type in ("box", "roundedBox", "badge", "macWindow", "macFolder"):
        w = float(geom.get("width", 1.0))
        h = float(geom.get("height", 1.0 if obj_type != "badge" else 0.6))
        d = float(geom.get("depth", 1.0 if obj_type in ("box", "roundedBox") else 0.06))
        bmesh.ops.create_cube(bm, size=1.0, matrix=Matrix.Diagonal((w, h, d, 1.0)))
        if obj_type == "roundedBox":
            rad = clamp(geom.get("radius", min(w, h, d) * 0.12), 0.002, min(w, h, d) * 0.45)
            segs = int(clamp(geom.get("segments", 4), 1, 12))
            bmesh.ops.bevel(
                bm,
                geom=bm.edges[:] + bm.verts[:],
                offset=rad,
                offset_type='OFFSET',
                segments=segs,
                profile=0.5,
                affect='EDGES',
                clamp_overlap=True,
            )
            bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    elif obj_type == "sphere":
        r = float(geom.get("radius", 0.5))
        segs = int(clamp(geom.get("segments", 32), 8, 96))
        bmesh.ops.create_uvsphere(bm, u_segments=segs, v_segments=max(6, segs // 2), radius=r)
        # create_uvsphere aligns poles along Z; rotate so poles align along Three.js Y before B transform
        bmesh.ops.rotate(bm, verts=bm.verts[:], matrix=Matrix.Rotation(math.radians(-90.0), 3, 'X'))
    elif obj_type == "icosahedron":
        r = float(geom.get("radius", 0.5))
        bmesh.ops.create_icosphere(bm, subdivisions=2, radius=r)
    elif obj_type == "cylinder":
        rt = float(geom.get("radiusTop", geom.get("radius", 0.5)))
        rb = float(geom.get("radiusBottom", geom.get("radius", 0.5)))
        h = float(geom.get("height", 1.0))
        segs = int(clamp(geom.get("segments", 32), 6, 96))
        bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=segs, radius1=rb, radius2=rt, depth=h)
        bmesh.ops.rotate(bm, verts=bm.verts[:], matrix=Matrix.Rotation(math.radians(-90.0), 3, 'X'))
    elif obj_type == "cone":
        r = float(geom.get("radius", 0.5))
        h = float(geom.get("height", 1.0))
        segs = int(clamp(geom.get("segments", 32), 6, 96))
        bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=segs, radius1=r, radius2=0.0, depth=h)
        bmesh.ops.rotate(bm, verts=bm.verts[:], matrix=Matrix.Rotation(math.radians(-90.0), 3, 'X'))
    elif obj_type == "capsule":
        r = float(geom.get("radius", 0.35))
        length = float(geom.get("length", 0.6))
        segs = int(clamp(geom.get("segments", 24), 8, 64))
        half_len = length * 0.5
        # Build cylinder body + top/bottom hemisphere caps cleanly via UV sphere split
        bmesh.ops.create_uvsphere(bm, u_segments=segs, v_segments=max(8, segs // 2), radius=r)
        for v in bm.verts:
            if v.co.z >= 0:
                v.co.z += half_len
            else:
                v.co.z -= half_len
        bmesh.ops.rotate(bm, verts=bm.verts[:], matrix=Matrix.Rotation(math.radians(-90.0), 3, 'X'))
    elif obj_type in ("plane", "photoPlate", "displaySurface"):
        w = float(geom.get("width", 1.0))
        h = float(geom.get("height", 1.0))
        hw, hh = w * 0.5, h * 0.5
        v0 = bm.verts.new((-hw, -hh, 0.0))
        v1 = bm.verts.new((hw, -hh, 0.0))
        v2 = bm.verts.new((hw, hh, 0.0))
        v3 = bm.verts.new((-hw, hh, 0.0))
        face = bm.faces.new((v0, v1, v2, v3))
        uv_layer = bm.loops.layers.uv.verify()
        uvs = [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)]
        for loop, uv in zip(face.loops, uvs):
            loop[uv_layer].uv = uv
    elif obj_type == "ring":
        ir = float(geom.get("innerRadius", 0.35))
        orr = float(geom.get("outerRadius", 0.6))
        segs = int(clamp(geom.get("segments", 32), 8, 96))
        inner_v = []
        outer_v = []
        for i in range(segs):
            a = 2.0 * math.pi * i / segs
            ca, sa = math.cos(a), math.sin(a)
            inner_v.append(bm.verts.new((ca * ir, sa * ir, 0.0)))
            outer_v.append(bm.verts.new((ca * orr, sa * orr, 0.0)))
        for i in range(segs):
            j = (i + 1) % segs
            bm.faces.new((inner_v[i], outer_v[i], outer_v[j], inner_v[j]))
    elif obj_type == "torus":
        major = float(geom.get("radius", 0.5))
        minor = float(geom.get("tube", 0.16))
        u_segs = int(clamp(geom.get("segments", 32), 8, 96))
        v_segs = max(8, u_segs // 2)
        rings = []
        for i in range(u_segs):
            u = 2.0 * math.pi * i / u_segs
            cu, su = math.cos(u), math.sin(u)
            ring = []
            for j in range(v_segs):
                v = 2.0 * math.pi * j / v_segs
                cv, sv = math.cos(v), math.sin(v)
                x = (major + minor * cv) * cu
                y = (major + minor * cv) * su
                z = minor * sv
                ring.append(bm.verts.new((x, y, z)))
            rings.append(ring)
        for i in range(u_segs):
            inext = (i + 1) % u_segs
            for j in range(v_segs):
                jnext = (j + 1) % v_segs
                bm.faces.new((rings[i][j], rings[inext][j], rings[inext][jnext], rings[i][jnext]))
    elif obj_type == "lathe":
        pts = geom.get("points") or [[0.0, -0.5], [0.45, -0.2], [0.35, 0.3], [0.0, 0.5]]
        segs = int(clamp(geom.get("segments", 32), 6, 96))
        phi_start = float(geom.get("phiStart", 0.0))
        phi_len = float(geom.get("phiLength", 2.0 * math.pi))
        closed = abs(phi_len - 2.0 * math.pi) < 1e-3
        cols = []
        steps = segs if closed else segs + 1
        for i in range(steps):
            a = phi_start + (phi_len * i / segs)
            sa, ca = math.sin(a), math.cos(a)
            col = [bm.verts.new((float(p[0]) * sa, float(p[1]), float(p[0]) * ca)) for p in pts]
            cols.append(col)
        for i in range(segs):
            inext = (i + 1) % len(cols)
            for j in range(len(pts) - 1):
                try:
                    bm.faces.new((cols[i][j], cols[inext][j], cols[inext][j + 1], cols[i][j + 1]))
                except ValueError:
                    pass
    elif obj_type == "extrude":
        pts = geom.get("points") or [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]]
        depth = float(geom.get("depth", 0.4))
        verts = [bm.verts.new((float(p[0]), float(p[1]), -depth * 0.5)) for p in pts]
        if len(verts) >= 3:
            face = bm.faces.new(verts)
            ret = bmesh.ops.extrude_face_region(bm, geom=[face])
            ext_verts = [g for g in ret["geom"] if isinstance(g, bmesh.types.BMVert)]
            bmesh.ops.translate(bm, verts=ext_verts, vec=Vector((0.0, 0.0, depth)))
            bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    elif obj_type == "tube":
        path = geom.get("path") or [[-0.6, 0.0, 0.0], [0.0, 0.4, 0.0], [0.6, 0.0, 0.0]]
        rad = float(geom.get("radius", 0.08))
        ring_segs = 12
        rings = []
        for idx, pt in enumerate(path):
            p = Vector((float(pt[0]), float(pt[1]), float(pt[2])))
            if idx < len(path) - 1:
                nxt = Vector((float(path[idx + 1][0]), float(path[idx + 1][1]), float(path[idx + 1][2])))
                tangent = (nxt - p).normalized()
            else:
                prv = Vector((float(path[idx - 1][0]), float(path[idx - 1][1]), float(path[idx - 1][2])))
                tangent = (p - prv).normalized()
            if tangent.length < 1e-6:
                tangent = Vector((0.0, 1.0, 0.0))
            ref = Vector((0.0, 1.0, 0.0)) if abs(tangent.y) < 0.9 else Vector((1.0, 0.0, 0.0))
            n1 = tangent.cross(ref).normalized()
            n2 = tangent.cross(n1).normalized()
            ring = []
            for s in range(ring_segs):
                a = 2.0 * math.pi * s / ring_segs
                pos = p + (n1 * math.cos(a) + n2 * math.sin(a)) * rad
                ring.append(bm.verts.new(pos))
            rings.append(ring)
        for i in range(len(rings) - 1):
            for s in range(ring_segs):
                sn = (s + 1) % ring_segs
                bm.faces.new((rings[i][s], rings[i + 1][s], rings[i + 1][sn], rings[i][sn]))
    else:
        # Generic sculpted fallback (e.g. mascot / unknown primitive)
        bmesh.ops.create_uvsphere(bm, u_segments=24, v_segments=16, radius=0.45)

    bm.to_mesh(mesh)
    bm.free()

    # Smooth shading on curved primitives
    if obj_type in ("sphere", "cylinder", "cone", "capsule", "torus", "lathe", "tube", "roundedBox", "mascot"):
        mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))

    transform_mesh_three_to_blender(mesh)
    return mesh


def setup_world(scene_doc: dict, workspace_root: Path, scene_base_dir: Path | None, transparent: bool) -> None:
    scene = bpy.context.scene
    scene.render.film_transparent = transparent

    env = scene_doc.get("environment") or {}
    preset = env.get("preset", "studio")
    env_intensity = clamp(env.get("envIntensity", 0.9), 0.0, 5.0)
    bg = scene_doc.get("background", "#0e1116")

    world = bpy.data.worlds.new("Pi3DWorld")
    scene.world = world
    if bpy.app.version < (5, 0, 0):
        world.use_nodes = True
    nt = world.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputWorld")
    out.location = (520, 0)

    # Separate lighting background from camera-visible background so background color matches Three.js
    lp = nt.nodes.new("ShaderNodeLightPath")
    lp.location = (0, 220)
    mix = nt.nodes.new("ShaderNodeMixShader")
    mix.location = (320, 0)

    cam_bg = nt.nodes.new("ShaderNodeBackground")
    cam_bg.location = (100, -120)
    bg_hex = "#0e1116" if bg in ("auto", "transparent") else bg
    cam_bg.inputs["Color"].default_value = hex_to_linear_rgba(bg_hex, "#0e1116", 1.0)
    cam_bg.inputs["Strength"].default_value = 1.0

    light_bg = nt.nodes.new("ShaderNodeBackground")
    light_bg.location = (100, 80)

    hdr_path_ref = env.get("hdrPath")
    hdr_file = resolve_jailed_path(workspace_root, hdr_path_ref, scene_base_dir) if hdr_path_ref else None
    if hdr_file is not None:
        try:
            env_tex = nt.nodes.new("ShaderNodeTexEnvironment")
            env_tex.location = (-220, 80)
            env_tex.image = bpy.data.images.load(str(hdr_file), check_existing=True)
            nt.links.new(env_tex.outputs["Color"], light_bg.inputs["Color"])
            light_bg.inputs["Strength"].default_value = env_intensity
        except Exception:
            hdr_file = None

    if hdr_file is None:
        preset_colors = {
            "studio": ("#b8c6db", "#2d3748", 0.55),
            "sunset": ("#ff9a5a", "#2b1d3d", 0.65),
            "night": ("#1e2948", "#070b14", 0.25),
            "minimal": ("#eef2f6", "#cfd8e3", 0.70),
            "dawn": ("#ffd6a5", "#354f7a", 0.60),
        }
        top_hex, bot_hex, mult = preset_colors.get(preset, preset_colors["studio"])
        tc = nt.nodes.new("ShaderNodeTexCoord")
        tc.location = (-560, 80)
        sep = nt.nodes.new("ShaderNodeSeparateXYZ")
        sep.location = (-380, 80)
        ramp = nt.nodes.new("ShaderNodeValToRGB")
        ramp.location = (-160, 80)
        ramp.color_ramp.elements[0].position = 0.0
        ramp.color_ramp.elements[0].color = hex_to_linear_rgba(bot_hex, "#1a202c", 1.0)
        ramp.color_ramp.elements[1].position = 0.65
        ramp.color_ramp.elements[1].color = hex_to_linear_rgba(top_hex, "#cbd5e1", 1.0)
        map_z = nt.nodes.new("ShaderNodeMapRange")
        map_z.location = (-270, 80)
        map_z.inputs["From Min"].default_value = -0.35
        map_z.inputs["From Max"].default_value = 0.85
        nt.links.new(tc.outputs["Generated"], sep.inputs["Vector"])
        nt.links.new(sep.outputs["Z"], map_z.inputs["Value"])
        nt.links.new(map_z.outputs["Result"], ramp.inputs["Fac"])
        nt.links.new(ramp.outputs["Color"], light_bg.inputs["Color"])
        light_bg.inputs["Strength"].default_value = env_intensity * mult

    nt.links.new(lp.outputs["Is Camera Ray"], mix.inputs["Fac"])
    nt.links.new(light_bg.outputs["Background"], mix.inputs[1])
    nt.links.new(cam_bg.outputs["Background"], mix.inputs[2])
    nt.links.new(mix.outputs["Shader"], out.inputs["Surface"])

    # Floor plane when enabled
    floor = env.get("floor") or {}
    if floor.get("enabled"):
        floor_y = float(floor.get("y", 0.0))
        floor_mesh = create_primitive_mesh("__pi3d_floor__", "plane", {"width": 80.0, "height": 80.0})
        floor_obj = bpy.data.objects.new("__pi3d_floor__", floor_mesh)
        bpy.context.collection.objects.link(floor_obj)
        floor_obj.matrix_basis = three_trs_to_blender_matrix([0.0, floor_y, 0.0], [-math.pi * 0.5, 0.0, 0.0], [1.0, 1.0, 1.0])
        f_mat = build_pbr_material(
            "__pi3d_floor_mat__",
            {
                "color": floor.get("color", "#1f2430"),
                "roughness": clamp(floor.get("roughness", 0.85), 0.05, 1.0),
                "metalness": 0.0,
            },
            workspace_root,
            scene_base_dir,
            Path(tempfile.gettempdir()),
        )
        floor_obj.data.materials.append(f_mat)


def setup_lights(scene_doc: dict) -> dict[str, tuple[bpy.types.Object, str, float]]:
    light_map: dict[str, tuple[bpy.types.Object, str, float]] = {}
    ambient_boost = 0.0
    for idx, spec in enumerate(scene_doc.get("lights") or []):
        lid = str(spec.get("id") or f"light_{idx}")
        ltype = str(spec.get("type") or "directional")
        color = hex_to_linear_rgba(spec.get("color"), "#ffffff", 1.0)[:3]
        intensity = float(spec.get("intensity", 1.0))

        if ltype in ("ambient", "hemisphere"):
            ambient_boost += intensity * 0.35
            # Add a broad soft top fill area light for hemisphere/ambient warmth
            ldata = bpy.data.lights.new(name=lid, type='AREA')
            ldata.color = color
            ldata.energy = max(0.0, intensity * 45.0)
            ldata.size = 16.0
            lobj = bpy.data.objects.new(name=lid, object_data=ldata)
            bpy.context.collection.objects.link(lobj)
            lobj.location = Vector((0.0, 0.0, 10.0))
            light_map[lid] = (lobj, ltype, 45.0)
            continue

        pos = spec.get("position") or [4.0, 6.0, 4.0]
        target = spec.get("target") or [0.0, 0.0, 0.0]
        pos_b = three_vec_to_blender(pos)
        tgt_b = three_vec_to_blender(target)
        direction = tgt_b - pos_b
        if direction.length < 1e-5:
            direction = Vector((0.0, 0.0, -1.0))

        if ltype == "directional":
            ldata = bpy.data.lights.new(name=lid, type='SUN')
            ldata.color = color
            # Calibrate Three.js DirectionalLight intensity to Blender SUN W/m^2
            scale = 2.4
            ldata.energy = max(0.0, intensity * scale)
            ldata.angle = math.radians(2.2)
            lobj = bpy.data.objects.new(name=lid, object_data=ldata)
            bpy.context.collection.objects.link(lobj)
            lobj.location = pos_b
            lobj.rotation_mode = 'QUATERNION'
            lobj.rotation_quaternion = direction.to_track_quat('-Z', 'Y')
            light_map[lid] = (lobj, ltype, scale)
        elif ltype == "point":
            ldata = bpy.data.lights.new(name=lid, type='POINT')
            ldata.color = color
            scale = 65.0
            ldata.energy = max(0.0, intensity * scale)
            ldata.shadow_soft_size = 0.25
            lobj = bpy.data.objects.new(name=lid, object_data=ldata)
            bpy.context.collection.objects.link(lobj)
            lobj.location = pos_b
            light_map[lid] = (lobj, ltype, scale)
        elif ltype == "spot":
            ldata = bpy.data.lights.new(name=lid, type='SPOT')
            ldata.color = color
            scale = 90.0
            ldata.energy = max(0.0, intensity * scale)
            ldata.spot_size = math.pi / 2.5
            ldata.spot_blend = 0.35
            ldata.shadow_soft_size = 0.25
            lobj = bpy.data.objects.new(name=lid, object_data=ldata)
            bpy.context.collection.objects.link(lobj)
            lobj.location = pos_b
            lobj.rotation_mode = 'QUATERNION'
            lobj.rotation_quaternion = direction.to_track_quat('-Z', 'Y')
            light_map[lid] = (lobj, ltype, scale)

    return light_map


def build_camera_world_matrix(pos, target, roll_rad: float = 0.0) -> Matrix:
    """Construct exact Three.js PerspectiveCamera world matrix mapped into Blender world coordinates."""
    eye = Vector((float(pos[0]), float(pos[1]), float(pos[2])))
    tgt = Vector((float(target[0]), float(target[1]), float(target[2])))
    forward = tgt - eye
    if forward.length < 1e-6:
        forward = Vector((0.0, 0.0, -1.0))
    else:
        forward.normalize()
    z_axis = -forward
    world_up = Vector((0.0, 1.0, 0.0))
    if abs(z_axis.dot(world_up)) > 0.999:
        world_up = Vector((0.0, 0.0, -1.0))
    x_axis = world_up.cross(z_axis).normalized()
    y_axis = z_axis.cross(x_axis).normalized()

    m_three = Matrix((
        (x_axis.x, y_axis.x, z_axis.x, eye.x),
        (x_axis.y, y_axis.y, z_axis.y, eye.y),
        (x_axis.z, y_axis.z, z_axis.z, eye.z),
        (0.0, 0.0, 0.0, 1.0),
    ))
    if abs(roll_rad) > 1e-6:
        m_three = m_three @ Matrix.Rotation(roll_rad, 4, 'Z')
    # Blender camera natively looks along local -Z with local +Y up: B @ M_three
    return BASIS_T2B @ m_three


def setup_camera(scene_doc: dict) -> bpy.types.Object:
    cam_data = bpy.data.cameras.new(name="Pi3DCamera")
    cam_data.sensor_fit = 'VERTICAL'
    cam_data.sensor_height = 24.0
    cam_data.clip_start = 0.05
    cam_data.clip_end = 500.0
    cam_obj = bpy.data.objects.new(name="Pi3DCamera", object_data=cam_data)
    bpy.context.collection.objects.link(cam_obj)
    bpy.context.scene.camera = cam_obj
    return cam_obj


def apply_camera_state(cam_obj: bpy.types.Object, cam_state: dict, scene_doc: dict, obj_map: dict[str, bpy.types.Object]) -> None:
    pos = cam_state.get("position") or [0.0, 2.5, 6.0]
    target = cam_state.get("target") or [0.0, 0.0, 0.0]
    fov_deg = clamp(cam_state.get("fov", 42.0), 8.0, 140.0)
    roll = float(cam_state.get("roll", 0.0) or 0.0)

    cam_obj.data.sensor_fit = 'VERTICAL'
    cam_obj.data.angle = math.radians(fov_deg)
    cam_obj.matrix_world = build_camera_world_matrix(pos, target, roll)

    dof_cfg = (scene_doc.get("render") or {}).get("dof") or {}
    if dof_cfg.get("enabled"):
        cam_obj.data.dof.use_dof = True
        focus_dist = cam_state.get("focusDistance")
        if focus_dist is None:
            focus_dist = dof_cfg.get("focusDistance")
        if focus_dist is None and dof_cfg.get("focusTargetId"):
            tgt_obj = obj_map.get(str(dof_cfg["focusTargetId"]))
            if tgt_obj is not None:
                focus_dist = (tgt_obj.matrix_world.translation - cam_obj.matrix_world.translation).length
        if focus_dist is None:
            focus_dist = (three_vec_to_blender(target) - three_vec_to_blender(pos)).length
        cam_obj.data.dof.focus_distance = max(0.05, float(focus_dist))
        aperture = cam_state.get("aperture")
        if aperture is None:
            aperture = dof_cfg.get("aperture", 0.02)
        fstop = clamp(0.056 / max(float(aperture), 0.002), 0.95, 16.0)
        cam_obj.data.dof.aperture_fstop = fstop
    else:
        cam_obj.data.dof.use_dof = False


def try_set_enum(obj, attr: str, candidates: list[str]) -> str | None:
    for val in candidates:
        try:
            setattr(obj, attr, val)
            return val
        except (TypeError, ValueError):
            continue
    return None


def configure_render_engine(args: argparse.Namespace, scene_doc: dict) -> None:
    scene = bpy.context.scene
    scene.render.resolution_x = int(clamp(args.width, 160, 3840))
    scene.render.resolution_y = int(clamp(args.height, 120, 2160))
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGBA' if args.transparent == "1" else 'RGB'
    scene.render.image_settings.color_depth = '8'
    scene.render.use_file_extension = True

    # Color management: AgX / ACES / Khronos PBR Neutral / Standard (try_set_enum avoids dynamic OCIO enum_items quirks)
    tm = ((scene_doc.get("environment") or {}).get("toneMapping") or "aces").lower()
    if tm == "none":
        vt = try_set_enum(scene.view_settings, "view_transform", ["Standard"])
    elif tm == "neutral":
        vt = try_set_enum(scene.view_settings, "view_transform", ["Khronos PBR Neutral", "AgX", "Standard"])
    else:
        vt = try_set_enum(scene.view_settings, "view_transform", ["AgX", "ACES 2.0", "ACES 1.3", "Filmic", "Standard"])

    if vt == "AgX":
        try_set_enum(scene.view_settings, "look", ["AgX - Medium High Contrast", "AgX - Base Contrast", "None"])

    grade = (scene_doc.get("render") or {}).get("grade") or {}
    exposure_mult = clamp(grade.get("exposure", 1.0), 0.1, 4.0)
    scene.view_settings.exposure = math.log2(exposure_mult)

    samples = int(clamp(args.samples, 1, 512))
    denoise = args.denoise != "0"

    if args.engine == "cycles":
        scene.render.engine = 'CYCLES'
        scene.cycles.samples = samples
        scene.cycles.use_adaptive_sampling = True
        scene.cycles.adaptive_threshold = 0.02
        scene.cycles.max_bounces = 8
        scene.cycles.diffuse_bounces = 4
        scene.cycles.glossy_bounces = 4
        scene.cycles.transmission_bounces = 6
        scene.cycles.transparent_max_bounces = 8
        scene.cycles.use_denoising = denoise
        if denoise:
            try:
                scene.cycles.denoiser = 'OPENIMAGEDENOISE'
                scene.cycles.denoising_input_passes = 'RGB_ALBEDO_NORMAL'
            except Exception:
                pass

        # Configure GPU acceleration (Apple Metal / OptiX / CUDA / HIP / oneAPI) with CPU fallback
        chosen_device = "CPU"
        if args.device != "cpu":
            try:
                prefs = bpy.context.preferences.addons['cycles'].preferences
                order = (
                    [args.device.upper()]
                    if args.device != "auto"
                    else ["METAL", "OPTIX", "CUDA", "HIP", "ONEAPI"]
                )
                for backend_type in order:
                    try:
                        prefs.compute_device_type = backend_type
                        prefs.get_devices()
                        gpu_devices = [d for d in prefs.devices if d.type == backend_type]
                        if gpu_devices:
                            for d in prefs.devices:
                                d.use = d.type == backend_type
                            scene.cycles.device = 'GPU'
                            chosen_device = backend_type
                            break
                    except Exception:
                        continue
            except Exception:
                pass
        if chosen_device == "CPU":
            scene.cycles.device = 'CPU'
        log_progress(f"engine=cycles device={chosen_device} samples={samples} denoise={int(denoise)}")
    else:
        chosen_eevee = try_set_enum(scene.render, "engine", ["BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"]) or "BLENDER_EEVEE"
        if hasattr(scene, "eevee"):
            try:
                scene.eevee.taa_render_samples = samples
            except Exception:
                pass
            if hasattr(scene.eevee, "use_raytracing"):
                try:
                    scene.eevee.use_raytracing = True
                except Exception:
                    pass
        log_progress(f"engine={chosen_eevee} samples={samples}")


def strip_blender_dup_suffix(name: str) -> str:
    return re.sub(r"\.\d{3}$", "", name)


def build_scene_objects(
    scene_doc: dict,
    workspace_root: Path,
    scene_base_dir: Path | None,
    temp_dir: Path,
):
    obj_map: dict[str, bpy.types.Object] = {}
    glb_children_map: dict[str, list[bpy.types.Object]] = {}
    glb_subnode_rest: dict[str, tuple[Vector, Euler, Vector]] = {}
    glb_actions_map: dict[str, list[bpy.types.Action]] = {}
    glb_action_targets: dict[str, dict[str, list[tuple[bpy.types.Object, object | None]]]] = {}

    # Pass 1: create all objects
    for spec in scene_doc.get("objects") or []:
        oid = str(spec.get("id"))
        otype = str(spec.get("type") or "box")
        geom = spec.get("geometry") or {}
        mat_spec = spec.get("material")

        if otype == "group":
            bobj = bpy.data.objects.new(name=oid, object_data=None)
            bobj.empty_display_type = 'PLAIN_AXES'
            bpy.context.collection.objects.link(bobj)
            obj_map[oid] = bobj
        elif otype == "glb":
            anchor = bpy.data.objects.new(name=oid, object_data=None)
            anchor.empty_display_type = 'PLAIN_AXES'
            bpy.context.collection.objects.link(anchor)
            obj_map[oid] = anchor

            asset_ref = geom.get("assetPath")
            glb_path = resolve_jailed_path(workspace_root, asset_ref, scene_base_dir) if asset_ref else None
            if glb_path is not None:
                before_objs = set(bpy.data.objects)
                before_actions = set(bpy.data.actions)
                bpy.ops.import_scene.gltf(filepath=str(glb_path))
                imported = [o for o in bpy.data.objects if o not in before_objs]
                imported_actions = [a for a in bpy.data.actions if a not in before_actions]
                glb_children_map[oid] = imported
                glb_actions_map[oid] = imported_actions
                targets_by_action: dict[str, list[tuple[bpy.types.Object, object | None]]] = {}
                for imp in imported:
                    ad = imp.animation_data
                    if ad is not None:
                        if ad.action is not None:
                            slot = getattr(ad, "action_slot", None)
                            targets_by_action.setdefault(ad.action.name, []).append((imp, slot))
                        for track in list(ad.nla_tracks):
                            for strip in list(track.strips):
                                if strip.action is not None:
                                    slot = getattr(strip, "action_slot", None)
                                    targets_by_action.setdefault(strip.action.name, []).append((imp, slot))
                glb_action_targets[oid] = targets_by_action
                for imp in imported:
                    if imp.parent is None:
                        imp.parent = anchor
                    rest_euler = (
                        imp.rotation_quaternion.to_euler('XYZ')
                        if imp.rotation_mode == 'QUATERNION'
                        else imp.rotation_euler.copy()
                    )
                    rest_tuple = (
                        imp.location.copy(),
                        rest_euler,
                        imp.scale.copy(),
                    )
                    glb_subnode_rest[f"{oid}::{imp.name}"] = rest_tuple
                    base_imp_name = strip_blender_dup_suffix(imp.name)
                    if base_imp_name != imp.name:
                        glb_subnode_rest.setdefault(f"{oid}::{base_imp_name}", rest_tuple)
                    # Optional material overrides (e.g. fuzz/subsurface/sheen) on imported GLB meshes
                    if imp.type == 'MESH' and isinstance(mat_spec, dict):
                        if isinstance(mat_spec.get("fuzz"), dict) and mat_spec["fuzz"].get("enabled"):
                            base_m = imp.data.materials[0] if len(imp.data.materials) > 0 else None
                            attach_procedural_fuzz(imp, mat_spec["fuzz"], base_m)
                        if any(k in mat_spec for k in ("subsurface", "sheen", "sheenColor", "sheenRoughness")):
                            for slot in imp.material_slots:
                                if slot.material and slot.material.node_tree:
                                    bsdf = next((n for n in slot.material.node_tree.nodes if n.type == 'BSDF_PRINCIPLED'), None)
                                    if bsdf is not None:
                                        if "subsurface" in mat_spec:
                                            set_bsdf_input(bsdf, ["Subsurface Weight", "Subsurface"], clamp(mat_spec["subsurface"], 0.0, 1.0))
                                            if "subsurfaceScale" in mat_spec:
                                                set_bsdf_input(bsdf, ["Subsurface Scale"], clamp(mat_spec["subsurfaceScale"], 0.0, 5.0))
                                            if isinstance(mat_spec.get("subsurfaceRadius"), (list, tuple)) and len(mat_spec["subsurfaceRadius"]) >= 3:
                                                r = mat_spec["subsurfaceRadius"]
                                                set_bsdf_input(bsdf, ["Subsurface Radius"], (float(r[0]), float(r[1]), float(r[2])))
                                        if "sheen" in mat_spec:
                                            set_bsdf_input(bsdf, ["Sheen Weight", "Sheen"], clamp(mat_spec["sheen"], 0.0, 1.0))
                                        if "sheenRoughness" in mat_spec:
                                            set_bsdf_input(bsdf, ["Sheen Roughness"], clamp(mat_spec["sheenRoughness"], 0.0, 1.0))
                                        if mat_spec.get("sheenColor"):
                                            set_bsdf_input(bsdf, ["Sheen Tint"], hex_to_linear_rgba(mat_spec["sheenColor"], "#ffffff", 1.0))
        else:
            mesh = create_primitive_mesh(oid, otype, geom)
            bobj = bpy.data.objects.new(name=oid, object_data=mesh)
            bpy.context.collection.objects.link(bobj)
            is_unlit = otype == "photoPlate" and geom.get("unlit", True) is not False
            img_src = geom.get("imageSrc") if otype == "photoPlate" else None
            mat = build_pbr_material(
                f"{oid}_mat",
                mat_spec,
                workspace_root,
                scene_base_dir,
                temp_dir,
                unlit=is_unlit,
                image_src=img_src,
            )
            bobj.data.materials.append(mat)
            if isinstance(mat_spec, dict) and isinstance(mat_spec.get("fuzz"), dict) and mat_spec["fuzz"].get("enabled"):
                attach_procedural_fuzz(bobj, mat_spec["fuzz"], mat)
            obj_map[oid] = bobj

    # Pass 2: wire parent-child relationships & initial static transforms
    for spec in scene_doc.get("objects") or []:
        oid = str(spec.get("id"))
        bobj = obj_map.get(oid)
        if bobj is None:
            continue
        pid = spec.get("parentId")
        if pid and pid in obj_map:
            bobj.parent = obj_map[pid]
        bobj.matrix_basis = three_trs_to_blender_matrix(
            spec.get("position") or [0.0, 0.0, 0.0],
            spec.get("rotation") or [0.0, 0.0, 0.0],
            spec.get("scale") or [1.0, 1.0, 1.0],
        )
        visible = spec.get("visible", True) is not False
        bobj.hide_render = not visible
        bobj.hide_viewport = not visible

    return obj_map, glb_children_map, glb_subnode_rest, glb_actions_map, glb_action_targets


def apply_material_opacity(mat: bpy.types.Material | None, opacity: float) -> None:
    if mat is None or not getattr(mat, "node_tree", None):
        return
    alpha = clamp(opacity, 0.0, 1.0)
    nt = mat.node_tree
    mul_node = nt.nodes.get("Pi3DOpacityMul")
    if mul_node is not None and len(mul_node.inputs) > 1:
        mul_node.inputs[1].default_value = alpha
        return
    mix_node = nt.nodes.get("Pi3DOpacityMix")
    if mix_node is not None:
        mix_node.inputs["Fac"].default_value = alpha
        return
    for node in nt.nodes:
        if node.type == 'BSDF_PRINCIPLED':
            set_bsdf_input(node, ["Alpha"], alpha)


def apply_object_opacity(bobj: bpy.types.Object, opacity: float, glb_children: list[bpy.types.Object] | None = None) -> None:
    alpha = clamp(opacity, 0.0, 1.0)
    if bobj.type == 'MESH' and bobj.data and getattr(bobj.data, "materials", None):
        for mat in bobj.data.materials:
            apply_material_opacity(mat, alpha)
    if glb_children:
        for child in glb_children:
            if child.type == 'MESH' and child.data and getattr(child.data, "materials", None):
                for mat in child.data.materials:
                    apply_material_opacity(mat, alpha)


def resolve_glb_action(actions: list[bpy.types.Action], clip_name: str) -> bpy.types.Action | None:
    if not actions:
        return None
    if clip_name == "*":
        return actions[0]
    for action in actions:
        if action.name == clip_name:
            return action
    for action in actions:
        if strip_blender_dup_suffix(action.name) == clip_name:
            return action
    return None


def configure_glb_nla_clips(
    glb_clips: list[dict],
    fps: float,
    glb_children_map: dict[str, list[bpy.types.Object]],
    glb_actions_map: dict[str, list[bpy.types.Action]],
    glb_action_targets: dict[str, dict[str, list[tuple[bpy.types.Object, object | None]]]],
) -> None:
    if not glb_clips:
        return

    # Group clips by GLB object ID so multiple GLBs evaluate at independent times without clobbering each other
    clips_by_oid: dict[str, list[dict]] = {}
    for entry in glb_clips:
        oid = str(entry.get("objectId") or "")
        if oid:
            clips_by_oid.setdefault(oid, []).append(entry)

    scene = bpy.context.scene
    safe_fps = max(1.0, float(fps))
    scene.render.fps = max(1, int(round(safe_fps)))

    for oid, entries in clips_by_oid.items():
        children = glb_children_map.get(oid) or []
        own_actions = glb_actions_map.get(oid) or []
        targets_map = glb_action_targets.get(oid) or {}
        if not children or not own_actions:
            continue

        # Clear existing active action and NLA tracks on this GLB's objects before pushing deterministic frame strips
        for imp in children:
            if imp.animation_data is not None:
                imp.animation_data.action = None
                imp.animation_data.use_nla = True
                for track in list(imp.animation_data.nla_tracks):
                    imp.animation_data.nla_tracks.remove(track)

        for idx, entry in enumerate(entries):
            clip_name = str(entry.get("clip") or "*")
            clip_time = float(entry.get("clipTime", 0.0))
            weight = clamp(entry.get("weight", 1.0), 0.0, 1.0)
            loop = entry.get("loop", True) is not False
            if weight <= 1e-4:
                continue

            action = resolve_glb_action(own_actions, clip_name)
            if action is None:
                continue

            a_start, a_end = action.frame_range
            a_span = max(0.0, float(a_end) - float(a_start))
            raw_offset = max(0.0, clip_time) * safe_fps
            if loop and a_span > 1e-6:
                eval_frame = float(a_start) + (raw_offset % a_span)
            elif a_span > 1e-6:
                eval_frame = clamp(float(a_start) + raw_offset, float(a_start), float(a_end))
            else:
                eval_frame = float(a_start)

            # Prefer the exact object(s) & action_slot(s) wired by the glTF importer for this action
            recorded_targets = targets_map.get(action.name)
            if recorded_targets:
                target_pairs = recorded_targets
            else:
                target_pairs = [(imp, None) for imp in children if imp.type in ('ARMATURE', 'MESH', 'EMPTY')]

            seen_objs = set()
            for imp, recorded_slot in target_pairs:
                if imp in seen_objs:
                    continue
                seen_objs.add(imp)
                if imp.animation_data is None:
                    imp.animation_data_create()
                ad = imp.animation_data
                ad.use_nla = True
                track = ad.nla_tracks.new()
                track.name = f"Pi3DClip_{idx}_{clip_name}"
                try:
                    strip = track.strips.new(name=f"Strip_{idx}", start=1, action=action)
                except Exception:
                    continue
                if hasattr(strip, "action_slot"):
                    chosen_slot = recorded_slot
                    if chosen_slot is None:
                        suitable = list(getattr(strip, "action_suitable_slots", []) or [])
                        if suitable:
                            chosen_slot = suitable[0]
                        else:
                            slots = list(getattr(action, "slots", []) or [])
                            if slots:
                                chosen_slot = slots[0]
                    if chosen_slot is not None:
                        try:
                            strip.action_slot = chosen_slot
                        except Exception:
                            pass
                strip.use_animated_time = False
                strip.action_frame_start = eval_frame
                strip.action_frame_end = eval_frame + 1.0
                strip.frame_start = 1.0
                strip.frame_end = 2.0
                strip.extrapolation = 'HOLD'
                strip.blend_type = 'REPLACE'
                if weight >= 0.999:
                    strip.use_animated_influence = False
                    strip.influence = 1.0
                else:
                    strip.use_animated_influence = True
                    strip.influence = weight
                    try:
                        strip.keyframe_insert(data_path="influence", frame=1)
                    except Exception:
                        pass

    # Single unified frame evaluation across all GLBs
    scene.frame_set(1)


def apply_evaluated_frame(
    eval_entry: dict,
    scene_doc: dict,
    cam_obj: bpy.types.Object,
    obj_map: dict[str, bpy.types.Object],
    glb_children_map: dict[str, list[bpy.types.Object]],
    glb_subnode_rest: dict[str, tuple[Vector, Euler, Vector]],
    glb_actions_map: dict[str, list[bpy.types.Action]],
    glb_action_targets: dict[str, dict[str, list[tuple[bpy.types.Object, object | None]]]],
    light_map: dict[str, tuple[bpy.types.Object, str, float]],
) -> None:
    frame = eval_entry.get("frame") or {}
    fps = float((scene_doc.get("timeline") or {}).get("fps") or 24.0)

    # 1. Object transforms, visibility, and dynamic opacity
    vis_overrides = frame.get("visibilityOverrides") or {}
    for oid, tf in (frame.get("objects") or {}).items():
        bobj = obj_map.get(oid)
        if bobj is None:
            continue
        bobj.matrix_basis = three_trs_to_blender_matrix(
            tf.get("position") or [0.0, 0.0, 0.0],
            tf.get("rotation") or [0.0, 0.0, 0.0],
            tf.get("scale") or [1.0, 1.0, 1.0],
        )
        if "opacity" in tf and tf["opacity"] is not None:
            apply_object_opacity(bobj, float(tf["opacity"]), glb_children_map.get(oid))
        if oid in vis_overrides:
            vis = bool(vis_overrides[oid])
            bobj.hide_render = not vis
            bobj.hide_viewport = not vis

    # 2. GLB embedded animation clips (isolated per-GLB via NLA strips so multi-GLB times/weights never collide)
    configure_glb_nla_clips(
        eval_entry.get("glbClips") or [],
        fps,
        glb_children_map,
        glb_actions_map,
        glb_action_targets,
    )

    # 3. GLB sub-node transform offsets
    for key, tf in (frame.get("subNodes") or {}).items():
        if "::" not in key:
            continue
        oid, sub_name = key.split("::", 1)
        for imp in glb_children_map.get(oid, []):
            if imp.name != sub_name and strip_blender_dup_suffix(imp.name) != sub_name:
                continue
            rest = glb_subnode_rest.get(f"{oid}::{imp.name}") or glb_subnode_rest.get(key)
            if rest is not None:
                pos_off = three_vec_to_blender(tf.get("position") or [0.0, 0.0, 0.0])
                rot = tf.get("rotation") or [0.0, 0.0, 0.0]
                scl = tf.get("scale") or [1.0, 1.0, 1.0]
                imp.location = rest[0] + pos_off
                imp.rotation_mode = 'XYZ'
                imp.rotation_euler = Euler((rest[1].x + rot[0], rest[1].y - rot[2], rest[1].z + rot[1]), 'XYZ')
                imp.scale = Vector((rest[2].x * scl[0], rest[2].y * scl[2], rest[2].z * scl[1]))

    # 4. Morph target / shape key weights
    morphs = frame.get("morphWeights") or {}
    if morphs:
        for key, weight in morphs.items():
            if "::" not in key:
                continue
            oid, rest_key = key.split("::", 1)
            mesh_filter, morph_name = (rest_key.split("#", 1) if "#" in rest_key else (None, rest_key))
            w_val = clamp(float(weight), 0.0, 1.0)
            for imp in glb_children_map.get(oid, []):
                if imp.type != 'MESH' or not imp.data.shape_keys:
                    continue
                if (
                    mesh_filter
                    and imp.name != mesh_filter
                    and strip_blender_dup_suffix(imp.name) != mesh_filter
                    and imp.data.name != mesh_filter
                    and strip_blender_dup_suffix(imp.data.name) != mesh_filter
                ):
                    continue
                kb = imp.data.shape_keys.key_blocks.get(morph_name)
                if kb is not None:
                    kb.value = w_val

    # 5. Dynamic light intensity overrides
    for lid, intensity in (frame.get("lightIntensities") or {}).items():
        if lid in light_map:
            lobj, _, scale = light_map[lid]
            lobj.data.energy = max(0.0, float(intensity) * scale)

    # 6. Camera pose + DoF (after object transforms are updated so focusTargetId is exact)
    bpy.context.view_layer.update()
    cam_state = frame.get("camera") or scene_doc.get("camera") or {}
    apply_camera_state(cam_obj, cam_state, scene_doc, obj_map)


def fallback_evaluated_entry(scene_doc: dict, t: float) -> dict:
    """Fallback evaluator when blender-bridge.py is called directly on a raw `.pi3d` file."""
    objects_state = {}
    for obj in scene_doc.get("objects") or []:
        objects_state[str(obj.get("id"))] = {
            "position": obj.get("position") or [0.0, 0.0, 0.0],
            "rotation": obj.get("rotation") or [0.0, 0.0, 0.0],
            "scale": obj.get("scale") or [1.0, 1.0, 1.0],
            "opacity": (obj.get("material") or {}).get("opacity", 1.0),
        }
    return {
        "time": t,
        "frame": {
            "time": t,
            "camera": scene_doc.get("camera") or {"position": [0, 2.5, 6], "target": [0, 0, 0], "fov": 42},
            "objects": objects_state,
            "subNodes": {},
            "morphWeights": {},
            "visibilityOverrides": {},
            "lightIntensities": {},
        },
        "glbClips": [],
    }


def main() -> int:
    args = parse_cli_args()
    workspace_root = Path.cwd().resolve()
    scene_path = resolve_jailed_path(workspace_root, args.scene)
    if scene_path is None:
        print(f"Scene file not found inside workspace: {args.scene}", file=sys.stderr, flush=True)
        return 2

    raw_data = json.loads(scene_path.read_text(encoding="utf-8"))
    if isinstance(raw_data, dict) and raw_data.get("schema") == "pi3d-blender-render/v1":
        scene_doc = raw_data["scene"]
        evaluated_frames = raw_data.get("evaluatedFrames") or []
    else:
        scene_doc = raw_data
        evaluated_frames = []

    scene_base_dir = (
        (workspace_root / args.scene_base_dir).resolve()
        if args.scene_base_dir
        else scene_path.parent.resolve()
    )
    try:
        scene_base_dir.relative_to(workspace_root)
    except ValueError:
        scene_base_dir = workspace_root

    # Reset factory scene cleanly
    bpy.ops.wm.read_factory_settings(use_empty=True)
    temp_dir = Path(tempfile.mkdtemp(prefix="pi3d-blender-"))

    try:
        configure_render_engine(args, scene_doc)
        setup_world(scene_doc, workspace_root, scene_base_dir, transparent=(args.transparent == "1"))
        light_map = setup_lights(scene_doc)
        cam_obj = setup_camera(scene_doc)
        obj_map, glb_children_map, glb_subnode_rest, glb_actions_map, glb_action_targets = build_scene_objects(
            scene_doc, workspace_root, scene_base_dir, temp_dir
        )

        if args.mode == "export_blend":
            out_path = resolve_jailed_output(workspace_root, args.output)
            if out_path.suffix.lower() != ".blend":
                raise ValueError(f"export_blend requires a .blend output path: {args.output}")
            out_path.parent.mkdir(parents=True, exist_ok=True)
            entry = evaluated_frames[0] if evaluated_frames else fallback_evaluated_entry(scene_doc, args.time)
            apply_evaluated_frame(
                entry,
                scene_doc,
                cam_obj,
                obj_map,
                glb_children_map,
                glb_subnode_rest,
                glb_actions_map,
                glb_action_targets,
                light_map,
            )
            log_progress("export_blend packing (50%)")
            if args.pack_resources != "0":
                try:
                    bpy.ops.file.pack_all()
                except Exception:
                    pass
            bpy.ops.wm.save_as_mainfile(filepath=str(out_path))
            rel_out = out_path.relative_to(workspace_root).as_posix()
            log_progress("export_blend saved (100%)")
            print(f"PI3D_OUTPUT_FILE {rel_out}", flush=True)
            return 0

        if args.mode == "frame":
            out_path = resolve_jailed_output(workspace_root, args.output)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            entry = evaluated_frames[0] if evaluated_frames else fallback_evaluated_entry(scene_doc, args.time)
            apply_evaluated_frame(
                entry,
                scene_doc,
                cam_obj,
                obj_map,
                glb_children_map,
                glb_subnode_rest,
                glb_actions_map,
                glb_action_targets,
                light_map,
            )
            bpy.context.scene.render.filepath = str(out_path)
            log_progress("frame 1/1 (10%)")
            bpy.ops.render.render(write_still=True)
            rel_out = out_path.relative_to(workspace_root).as_posix()
            log_progress("frame 1/1 (100%)")
            print(f"PI3D_OUTPUT_IMAGE {rel_out}", flush=True)
            print(f"PI3D_OUTPUT_FILE {rel_out}", flush=True)
            return 0

        # Sequence mode
        out_dir = resolve_jailed_output(workspace_root, args.output_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        fps = max(1, min(120, int(args.fps)))
        if evaluated_frames:
            frames_to_render = evaluated_frames
        else:
            count = max(1, int(math.floor((args.end_time - args.start_time) * fps + 1e-6)) + 1)
            frames_to_render = [
                fallback_evaluated_entry(scene_doc, args.start_time + i / fps)
                for i in range(min(count, 7200))
            ]

        total = len(frames_to_render)
        rendered_paths: list[Path] = []
        resume = args.resume == "1"

        for idx, entry in enumerate(frames_to_render):
            frame_file = out_dir / f"frame_{idx + 1:04d}.png"
            if resume and frame_file.is_file() and frame_file.stat().st_size > 0:
                rendered_paths.append(frame_file)
                pct = int(round(((idx + 1) / total) * 100))
                log_progress(f"frame {idx + 1}/{total} ({pct}%) [resumed]")
                continue
            apply_evaluated_frame(
                entry,
                scene_doc,
                cam_obj,
                obj_map,
                glb_children_map,
                glb_subnode_rest,
                glb_actions_map,
                glb_action_targets,
                light_map,
            )
            bpy.context.scene.render.filepath = str(frame_file)
            bpy.ops.render.render(write_still=True)
            rendered_paths.append(frame_file)
            pct = int(round(((idx + 1) / total) * 100))
            log_progress(f"frame {idx + 1}/{total} ({pct}%)")

        if rendered_paths:
            # Emit representative preview frames (first & last) for bounded UI/Agent preview
            first_rel = rendered_paths[0].relative_to(workspace_root).as_posix()
            print(f"PI3D_OUTPUT_IMAGE {first_rel}", flush=True)
            if len(rendered_paths) > 1:
                last_rel = rendered_paths[-1].relative_to(workspace_root).as_posix()
                print(f"PI3D_OUTPUT_IMAGE {last_rel}", flush=True)

        # Optional MP4 muxing via system ffmpeg (no shell, argv list only)
        if args.mp4_output:
            mp4_path = resolve_jailed_output(workspace_root, args.mp4_output)
            mp4_path.parent.mkdir(parents=True, exist_ok=True)
            ffmpeg_bin = shutil.which("ffmpeg")
            if ffmpeg_bin:
                cmd = [
                    ffmpeg_bin,
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-y",
                    "-framerate",
                    str(fps),
                    "-i",
                    str(out_dir / "frame_%04d.png"),
                    "-c:v",
                    "libx264",
                    "-pix_fmt",
                    "yuv420p",
                    "-crf",
                    "18",
                    "-movflags",
                    "+faststart",
                    str(mp4_path),
                ]
                proc = subprocess.run(cmd, capture_output=True, text=True)
                if proc.returncode != 0:
                    print(f"ffmpeg mux failed: {proc.stderr}", file=sys.stderr, flush=True)
                    return 3
                rel_mp4 = mp4_path.relative_to(workspace_root).as_posix()
                print(f"PI3D_OUTPUT_FILE {rel_mp4}", flush=True)
            else:
                print("ffmpeg not found on PATH; PNG sequence preserved without MP4 mux.", file=sys.stderr, flush=True)

        return 0
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)
        if (
            args.cleanup_scene == "1"
            and scene_path.name.startswith("_pi3d_render_job_")
            and scene_path.suffix == ".json"
        ):
            try:
                scene_path.relative_to(workspace_root)
                scene_path.unlink(missing_ok=True)
            except Exception:
                pass


if __name__ == "__main__":
    raise SystemExit(main())
