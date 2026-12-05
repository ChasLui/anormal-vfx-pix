/**
 * NetEase Minecraft Python 2.7 Native ModSDK Client Runtime Generators.
 * Strictly Python 2.7 ASCII-safe, zero QuModLibs/Nekans dependency, zero exception swallowing.
 * Enforces:
 *   - Lazy AddPostProcess + PostPassResultToOtherPass(name, 0, name, 4, 3) return guard
 *   - Reference-counted post-process leases (overlapping casts never kill active effects early)
 *   - Explicit 4-slot SetEntityExtraUniforms initialization with VFX_TAG = 7.0 (R16)
 *   - Never writes EXTRA_VECTOR4 (engine texel size)
 *   - Full cleanup on DimensionChangeFinishClientEvent, UnLoadClientAddonScriptsBefore, Destroy()
 */

// @section sanitize_py_ident | 清洗 Python 标识名防止语法注入
function sanitizePyIdent(raw, fallback = "pixvfx") {
  const s = String(raw ?? "")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!s) return fallback;
  return /^[0-9]/.test(s) ? `_${s}` : s;
}

// @section py_str | 生成 ASCII 安全的 Python 字符串字面量
function pyStr(val) {
  return JSON.stringify(String(val ?? "")).replace(/[^\x20-\x7e]/g, ch => {
    const hex = ch.codePointAt(0).toString(16).padStart(4, "0");
    return `\\u${hex}`;
  });
}

// @section py_num | 生成有限 Python 浮点数字面量
function pyNum(val, digits = 4, fallback = 0) {
  const n = Number(val);
  return (Number.isFinite(n) ? n : fallback).toFixed(digits);
}

// @section generate_init_py | 生成包初始化脚本 __init__.py
export function generateInitPy() {
  return `# -*- coding: utf-8 -*-
from __future__ import division
`;
}

// @section generate_mod_main_py | 生成 ModSDK 客户端入口 modMain.py
export function generateModMainPy(ns, pkgName) {
  const safeNs = sanitizePyIdent(ns, "pixvfx");
  const safePkg = sanitizePyIdent(pkgName, `${safeNs}_vfx`);
  const clsName = `${safePkg}Mod`;
  return `# -*- coding: utf-8 -*-
from __future__ import division
from mod.common.mod import Mod
import mod.client.extraClientApi as clientApi


@Mod.Binding(name=${pyStr(safePkg)}, version="1.0.0")
class ${clsName}(object):
    def __init__(self):
        pass

    @Mod.InitClient()
    def init_client(self):
        clientApi.RegisterSystem(
            ${pyStr(safeNs)},
            "VfxClientSystem",
            ${pyStr(`${safePkg}.vfx_client_system.VfxClientSystem`)}
        )

    @Mod.DestroyClient()
    def destroy_client(self):
        pass
`;
}

// @section generate_camera_view_py | 生成相机坐标系变换脚本 camera_view.py
export function generateCameraViewPy() {
  return `# -*- coding: utf-8 -*-
from __future__ import division
import math


def _normalize3(x, y, z):
    length = math.sqrt(x * x + y * y + z * z)
    if length < 1e-6:
        return (0.0, 0.0, 1.0)
    return (x / length, y / length, z / length)


def _cross3(a, b):
    return (
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    )


def _dot3(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


class CameraView(object):
    """Computes camera-space anchor & world basis vectors for depth post-process shaders."""

    def __init__(self, pos, forward):
        self.pos = (float(pos[0]), float(pos[1]), float(pos[2]))
        self.forward = _normalize3(float(forward[0]), float(forward[1]), float(forward[2]))
        world_up = (0.0, 1.0, 0.0)
        if abs(self.forward[1]) > 0.99:
            world_up = (0.0, 0.0, 1.0)
        self.right = _normalize3(*_cross3(self.forward, world_up))
        self.up = _normalize3(*_cross3(self.right, self.forward))

    @classmethod
    def from_client(cls, client_api, level_id):
        comp_factory = client_api.GetEngineCompFactory()
        cam_comp = comp_factory.CreateCamera(level_id)
        if not cam_comp:
            return None
        pos = cam_comp.GetPosition()
        fwd = cam_comp.GetForward()
        if not pos or not fwd:
            return None
        return cls(pos, fwd)

    def to_view(self, world_pos):
        dx = float(world_pos[0]) - self.pos[0]
        dy = float(world_pos[1]) - self.pos[1]
        dz = float(world_pos[2]) - self.pos[2]
        delta = (dx, dy, dz)
        return (
            _dot3(delta, self.right),
            _dot3(delta, self.up),
            -_dot3(delta, self.forward),
        )

    def world_up_in_view(self):
        return (self.right[1], self.up[1], -self.forward[1])

    def world_east_in_view(self):
        return (self.right[0], self.up[0], -self.forward[0])

    def yaw_pitch_rad(self):
        fx, fy, fz = self.forward
        pitch = math.asin(max(-1.0, min(1.0, fy)))
        yaw = math.atan2(fx, fz)
        return (yaw, pitch)
`;
}

// @section generate_post_lease_py | 生成引用计数后处理租约管理器 post_lease.py
export function generatePostLeasePy() {
  return `# -*- coding: utf-8 -*-
from __future__ import division


class PostProcessLeaseManager(object):
    """
    Reference-counted NetEase post-process lease controller.
    - Lazily registers 5-pass post-process chain on first acquire
    - Verifies PostPassResultToOtherPass(name, 0, name, 4, 3) return value
    - Never writes EXTRA_VECTOR4 (engine texel size)
    - Keeps post-process active across overlapping casts until last lease releases
    """

    def __init__(self, client_api, level_id):
        self._api = client_api
        self._level_id = level_id
        self._comp = client_api.GetEngineCompFactory().CreatePostProcess(level_id)
        self._registered = {}
        self._bridge_ok = {}
        self._leases = {}

    def _ensure_registered(self, post_name, pass_materials):
        if post_name in self._registered:
            return bool(self._registered[post_name] and self._bridge_ok.get(post_name, False))
        if not self._comp:
            self._registered[post_name] = False
            self._bridge_ok[post_name] = False
            return False
        ok = self._comp.AddPostProcess(post_name, pass_materials)
        if not ok:
            self._registered[post_name] = False
            self._bridge_ok[post_name] = False
            return False
        bridge = self._comp.PostPassResultToOtherPass(post_name, 0, post_name, 4, 3)
        self._registered[post_name] = True
        self._bridge_ok[post_name] = bool(bridge)
        self._comp.SetEnableByName(post_name, False)
        return bool(bridge)

    def acquire(self, post_name, pass_materials, lease_id):
        if not self._ensure_registered(post_name, pass_materials):
            return False
        active = self._leases.get(post_name)
        if active is None:
            active = set()
            self._leases[post_name] = active
        was_empty = len(active) == 0
        active.add(lease_id)
        if was_empty:
            self._comp.SetEnableByName(post_name, True)
        return True

    def update_params(self, post_name, vec1, vec2, vec3):
        if not self._bridge_ok.get(post_name, False):
            return False
        active = self._leases.get(post_name)
        if not active:
            return False
        # Strictly write EXTRA_VECTOR1..3 only; EXTRA_VECTOR4 is engine-owned texel size
        self._comp.SetParameter(post_name, "EXTRA_VECTOR1", vec1)
        self._comp.SetParameter(post_name, "EXTRA_VECTOR2", vec2)
        self._comp.SetParameter(post_name, "EXTRA_VECTOR3", vec3)
        return True

    def release(self, post_name, lease_id):
        active = self._leases.get(post_name)
        if not active or lease_id not in active:
            return
        active.discard(lease_id)
        if len(active) == 0 and self._comp:
            self._comp.SetEnableByName(post_name, False)

    def release_all(self):
        for post_name in list(self._leases.keys()):
            self._leases[post_name].clear()
            if self._registered.get(post_name, False) and self._comp:
                self._comp.SetEnableByName(post_name, False)

    def reset_state(self):
        self.release_all()
        self._registered.clear()
        self._bridge_ok.clear()
        self._leases.clear()
`;
}

// @section generate_effect_profiles_py | 生成特效运行时配置字典 effect_profiles.py
export function generateEffectProfilesPy(entries = []) {
  const lines = [
    "# -*- coding: utf-8 -*-",
    "from __future__ import division",
    "",
    "VFX_TAG = 7.0",
    "",
    "EFFECT_PROFILES = {"
  ];
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || typeof e !== "object") continue;
    const peaks = (Array.isArray(e.peakTimes) ? e.peakTimes : []).map(x => pyNum(x, 4, 0)).join(", ");
    const mats = (Array.isArray(e.postPassMaterials) ? e.postPassMaterials : []).map(m => pyStr(m)).join(", ");
    lines.push(`    ${pyStr(e.slug)}: {`);
    lines.push(`        "entity_type": ${pyStr(e.entityId)},`);
    lines.push(`        "post_name": ${pyStr(e.postName)},`);
    lines.push(`        "post_materials": [${mats}],`);
    lines.push(`        "has_postfx": ${e.hasPostFx ? "True" : "False"},`);
    lines.push(`        "sound_name": ${pyStr(e.soundName)},`);
    lines.push(`        "duration_sec": ${pyNum(e.durationSec, 4, 1.0)},`);
    lines.push(`        "scale_blocks": ${pyNum(e.scaleBlocks, 4, 3.2)},`);
    lines.push(`        "shader_mode_id": ${pyNum(e.shaderModeId, 1, 0)},`);
    lines.push(`        "mesh_mode_id": ${pyNum(e.meshModeId, 1, 0)},`);
    lines.push(`        "glow_weight": ${pyNum(e.glowWeight, 4, 0.85)},`);
    lines.push(`        "elevation": ${pyNum(e.elevation, 4, 1.0)},`);
    lines.push(`        "peak_times": [${peaks}],`);
    lines.push("    },");
  }
  lines.push("}");
  lines.push("");
  return lines.join("\n");
}

// @section generate_vfx_client_system_py | 生成客户端特效调度系统 vfx_client_system.py
export function generateVfxClientSystemPy(ns, pkgName) {
  const safeNs = sanitizePyIdent(ns, "pixvfx");
  const safePkg = sanitizePyIdent(pkgName, `${safeNs}_vfx`);
  return `# -*- coding: utf-8 -*-
from __future__ import division
import math
import mod.client.extraClientApi as clientApi
from ${safePkg}.camera_view import CameraView
from ${safePkg}.post_lease import PostProcessLeaseManager
from ${safePkg}.effect_profiles import EFFECT_PROFILES, VFX_TAG

ClientSystem = clientApi.GetClientSystemCls()


def _basis_from_yaw_pitch(yaw_rad, pitch_rad):
    cp = math.cos(pitch_rad)
    fwd = (cp * math.sin(yaw_rad), math.sin(pitch_rad), cp * math.cos(yaw_rad))
    rx = fwd[2]
    rz = -fwd[0]
    rlen = math.sqrt(rx * rx + rz * rz)
    if rlen < 1e-5:
        rgt = (1.0, 0.0, 0.0)
    else:
        rgt = (rx / rlen, 0.0, rz / rlen)
    return fwd, rgt


def _calc_power(age_norm):
    if age_norm <= 0.0 or age_norm >= 1.0:
        return 0.0
    fade_in = min(1.0, age_norm / 0.14)
    fade_out = min(1.0, (1.0 - age_norm) / 0.28)
    return max(0.0, min(1.0, fade_in * fade_out))


def _calc_peak_pulse(elapsed, peak_times):
    best = 0.0
    for pt in peak_times:
        d = abs(elapsed - pt)
        if d < 0.08:
            val = 1.0 - (d / 0.08)
            if val > best:
                best = val
    return best


class VfxClientSystem(ClientSystem):
    def __init__(self, namespace, system_name):
        ClientSystem.__init__(self, namespace, system_name)
        self._level_id = clientApi.GetLevelId()
        self._comp_factory = clientApi.GetEngineCompFactory()
        self._post_mgr = PostProcessLeaseManager(clientApi, self._level_id)
        self._instances = {}
        self._next_id = 1
        self._tick_dt = 1.0 / 30.0

        eng_ns = clientApi.GetEngineNamespace()
        eng_sys = clientApi.GetEngineSystemName()
        self.ListenForEvent(eng_ns, eng_sys, "OnScriptTickClient", self, self._on_tick)
        self.ListenForEvent(eng_ns, eng_sys, "DimensionChangeFinishClientEvent", self, self._on_dimension_change)
        self.ListenForEvent(eng_ns, eng_sys, "UnLoadClientAddonScriptsBefore", self, self._on_unload)

    def _write_entity_uniforms(self, entity_id, age_norm, power, scale_blocks, elapsed, fwd, rgt, shader_mode_id, glow_weight, cam_yaw, cam_pitch, mesh_mode_id):
        render_comp = self._comp_factory.CreateActorRender(entity_id)
        if not render_comp:
            return False
        # Explicitly initialize/update all 4 EXTRA_ACTOR_UNIFORM slots (R16: default is 1,1,1,1)
        u1 = (float(age_norm), float(power), float(scale_blocks), float(elapsed))
        u2 = (float(fwd[0]), float(fwd[1]), float(fwd[2]), float(shader_mode_id))
        u3 = (float(rgt[0]), float(rgt[1]), float(rgt[2]), float(glow_weight))
        u4 = (float(cam_yaw), float(cam_pitch), float(VFX_TAG), float(mesh_mode_id))
        render_comp.SetEntityExtraUniforms(1, u1)
        render_comp.SetEntityExtraUniforms(2, u2)
        render_comp.SetEntityExtraUniforms(3, u3)
        render_comp.SetEntityExtraUniforms(4, u4)
        return True

    def PlayEffect(self, slug, pos, yaw_rad=0.0, pitch_rad=0.0, scale_mult=1.0):
        profile = EFFECT_PROFILES.get(slug)
        if not profile:
            return None
        origin = (float(pos[0]), float(pos[1]), float(pos[2]))
        rot = (math.degrees(pitch_rad), math.degrees(yaw_rad))
        entity_id = self.CreateClientEntityByTypeStr(profile["entity_type"], origin, rot)
        if not entity_id:
            return None

        inst_id = self._next_id
        self._next_id += 1
        fwd, rgt = _basis_from_yaw_pitch(yaw_rad, pitch_rad)
        scale_blocks = profile["scale_blocks"] * float(scale_mult)

        cam = CameraView.from_client(clientApi, self._level_id)
        cam_yaw, cam_pitch = cam.yaw_pitch_rad() if cam else (0.0, 0.0)

        # Immediately write all 4 uniform slots on spawn before first render frame (R16)
        self._write_entity_uniforms(
            entity_id,
            0.0,
            0.01,
            scale_blocks,
            0.0,
            fwd,
            rgt,
            profile["shader_mode_id"],
            profile["glow_weight"],
            cam_yaw,
            cam_pitch,
            profile["mesh_mode_id"],
        )

        lease_acquired = False
        if profile["has_postfx"]:
            lease_acquired = self._post_mgr.acquire(
                profile["post_name"],
                profile["post_materials"],
                inst_id,
            )

        if profile["sound_name"]:
            audio_comp = self._comp_factory.CreateCustomAudio(self._level_id)
            if audio_comp:
                audio_comp.PlayCustomMusic(profile["sound_name"], origin, 1.0, 1.0, False, None)

        self._instances[inst_id] = {
            "id": inst_id,
            "slug": slug,
            "profile": profile,
            "entity_id": entity_id,
            "origin": origin,
            "fwd": fwd,
            "rgt": rgt,
            "scale_blocks": scale_blocks,
            "elapsed": 0.0,
            "lease_acquired": lease_acquired,
        }
        return inst_id

    def StopEffect(self, inst_id):
        inst = self._instances.pop(inst_id, None)
        if not inst:
            return False
        if inst["entity_id"]:
            self.DestroyClientEntity(inst["entity_id"])
        if inst["lease_acquired"]:
            self._post_mgr.release(inst["profile"]["post_name"], inst_id)
        return True

    def ClearAll(self):
        for inst_id in list(self._instances.keys()):
            self.StopEffect(inst_id)
        self._post_mgr.release_all()

    def _on_tick(self, _args=None):
        if not self._instances:
            return
        cam = CameraView.from_client(clientApi, self._level_id)
        cam_yaw, cam_pitch = cam.yaw_pitch_rad() if cam else (0.0, 0.0)
        finished = []
        post_agg = {}

        for inst_id, inst in list(self._instances.items()):
            prof = inst["profile"]
            inst["elapsed"] += self._tick_dt
            dur = max(0.05, prof["duration_sec"])
            age_norm = inst["elapsed"] / dur
            if age_norm >= 1.0:
                finished.append(inst_id)
                continue

            power = _calc_power(age_norm)
            self._write_entity_uniforms(
                inst["entity_id"],
                age_norm,
                power,
                inst["scale_blocks"],
                inst["elapsed"],
                inst["fwd"],
                inst["rgt"],
                prof["shader_mode_id"],
                prof["glow_weight"],
                cam_yaw,
                cam_pitch,
                prof["mesh_mode_id"],
            )

            if inst["lease_acquired"] and cam is not None:
                pname = prof["post_name"]
                peak_pulse = _calc_peak_pulse(inst["elapsed"], prof["peak_times"])
                prev = post_agg.get(pname)
                if prev is None or power > prev["power"]:
                    post_agg[pname] = {
                        "origin": inst["origin"],
                        "elevation": prof["elevation"],
                        "elapsed": inst["elapsed"],
                        "power": power,
                        "peak_pulse": peak_pulse,
                    }

        if cam is not None:
            world_up_v = cam.world_up_in_view()
            world_east_v = cam.world_east_in_view()
            for pname, data in post_agg.items():
                anchor_world = (
                    data["origin"][0],
                    data["origin"][1] + data["elevation"],
                    data["origin"][2],
                )
                anchor_cam = cam.to_view(anchor_world)
                vec1 = (anchor_cam[0], anchor_cam[1], anchor_cam[2], float(data["elapsed"]))
                vec2 = (world_up_v[0], world_up_v[1], world_up_v[2], float(data["power"]))
                vec3 = (world_east_v[0], world_east_v[1], world_east_v[2], float(data["peak_pulse"]))
                self._post_mgr.update_params(pname, vec1, vec2, vec3)

        for inst_id in finished:
            self.StopEffect(inst_id)

    def _on_dimension_change(self, _args=None):
        self.ClearAll()
        self._post_mgr.reset_state()

    def _on_unload(self, _args=None):
        self.ClearAll()
        self._post_mgr.reset_state()

    def Destroy(self):
        self.ClearAll()
        self._post_mgr.reset_state()
        self.UnListenAllEvents()
`;
}
