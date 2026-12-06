/**
 * .vfx.json file format helpers: create, validate, and legacy migration.
 * Pure Pixel VFX node-graph contract shared by Studio App, server.mjs, and CLI.
 */
import { ELEMENT_IDS, LAYER_NODE_TYPES, PIPELINE_MODES, PIXEL_NODE_TYPES } from "./categories.js";
import { PALETTE_DERIVE_PRESETS } from "./palette-derive.js";
import mcShaders from "../assets/mc-shaders/index.js";
import mcPostFx from "../assets/mc-postfx/index.js";

const BLEND_MODES = new Set(["over", "max", "add", "subtract", "mask"]);
const PALETTE_DERIVE_PRESET_IDS = new Set(Object.keys(PALETTE_DERIVE_PRESETS));

const ANCHOR_TYPES = new Set(["weapon", "caster_to_target", "target", "caster", "ground", "body"]);
const WIRE_SOURCE_PORTS = new Map([
  ["texture", "texture"],
  ["palette", "palette"],
  ["element", "element"],
  ["trait", "trait"],
  ["mc_shader", "shader"]
]);
const WIRE_PORT_TYPES = new Set(WIRE_SOURCE_PORTS.values());
const WIRE_TARGET_TYPES = LAYER_NODE_TYPES;

const STAGE_SCENE_IDS = new Set(["cathedral", "plains", "dungeon", "dark"]);
const STAGE_VIEW_MODES = new Set(["3d", "2d"]);
const STAGE_CAMERA_MODES = new Set(["third", "first", "top", "free"]);
const STAGE_MC_ENVS = new Set(["day_plains", "dusk_ruins", "night_arena", "dark_lab"]);
const STAGE_DEBUG_PASSES = new Set(["final", "mesh_only", "bloom_extract", "depth"]);
const META_SOURCE_IDS = new Set(["user", "template", "text", "agent"]);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const PROJECTILE_SHAPES = new Set(["orb", "arrow", "bolt", "shard"]);
const PROJECTILE_PATHS = new Set(["linear", "arc", "wave", "curve"]);
const PROJECTILE_EASINGS = new Set(["linear", "accel", "easeOut", "easeInOut"]);
const EMITTER_PATTERNS = new Set(["shield", "orbit", "rise", "frost", "heal"]);
const isCubicPointList = value => Array.isArray(value) && value.length === 4 && value.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite));
const isValidWidthSpec = w => !!w && typeof w === "object" && !Array.isArray(w)
  && ["start", "peak", "end", "peakAt"].every(k => w[k] === undefined || Number.isFinite(w[k]));
const isValidRibbonGeometry = geometry => !!geometry && typeof geometry === "object" && !Array.isArray(geometry)
  && isCubicPointList(geometry.center)
  && isValidWidthSpec(geometry.width)
  && (geometry.mode !== "dual" || isCubicPointList(geometry.inner));
export const VFX_FILE_FORMAT = "vfx-file/1";

let _fallbackIdSeq = 0;

// @section rand_id | 生成短随机工程或连线标识符
function randId() {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  }
  _fallbackIdSeq = (_fallbackIdSeq + 1) >>> 0;
  return `${Date.now().toString(36).slice(-4)}${_fallbackIdSeq.toString(36).padStart(4, "0")}`;
}

// @section make_default_motion | 生成默认运动轨迹曲线配置
export function makeDefaultMotion(preset = "arc", enabled = false) {
  if (preset === "projectile") {
    return {
      enabled,
      points: [[18, 66], [46, 36], [82, 36], [108, 64]],
      easing: "linear"
    };
  }
  if (preset === "emitter") {
    return {
      enabled,
      points: [[36, 68], [52, 42], [76, 94], [92, 68]],
      easing: "easeInOut"
    };
  }
  return {
    enabled,
    points: [[28, 86], [48, 42], [80, 42], [100, 74]],
    easing: "easeOut"
  };
}

// @section make_default_ribbon_node | 生成默认条带斩击节点
export function makeDefaultRibbonNode(id = "n_ribbon_1", x = 340, y = 120, name = "条带容器") {
  return {
    id,
    type: "ribbon",
    x,
    y,
    bypass: false,
    data: {
      name,
      seed: 101,
      frameStart: 5,
      frameEnd: 15,
      peakFrame: 10,
      zSplit: { enabled: false, at: 0.42, backFirst: true },
      geometry: {
        mode: "center",
        center: [[108, 108], [104, 24], [24, 16], [16, 86]],
        inner: [[113, 112], [94, 34], [12, 20], [10, 82]],
        width: { start: 0.08, peak: 15, end: 0.12, peakAt: 0.56 },
        bias: 0.25,
        flip: true
      }
    }
  };
}

export const makeDefaultCurveNode = makeDefaultRibbonNode;

// @section make_default_projectile_node | 生成默认弹道飞行节点
export function makeDefaultProjectileNode(id = "n_proj_1", x = 340, y = 120, name = "弹道飞行") {
  return {
    id,
    type: "projectile",
    x,
    y,
    bypass: false,
    data: {
      name,
      shape: "orb",
      path: "arc",
      easing: "linear",
      start: [18, 66],
      end: [108, 64],
      arcHeight: 16,
      waveAmp: 10,
      waveCycles: 2,
      frameStart: 1,
      frameEnd: 15,
      headRadius: 6,
      trailLen: 0.42,
      seed: 203,
      motion: makeDefaultMotion("projectile", false)
    }
  };
}

// @section make_default_beam_node | 生成默认激光射线节点
export function makeDefaultBeamNode(id = "n_beam_1", x = 340, y = 120, name = "激光射线") {
  return {
    id,
    type: "beam",
    x,
    y,
    bypass: false,
    data: {
      name,
      start: [14, 64],
      end: [114, 64],
      width: 14,
      frameStart: 1,
      chargeFrames: 4,
      holdFrames: 8,
      fadeFrames: 5,
      jagged: 0.15,
      pulseFreq: 2.0,
      endFlare: true,
      seed: 307
    }
  };
}

// @section make_default_emitter_node | 生成默认循环状态节点
export function makeDefaultEmitterNode(id = "n_emit_1", x = 340, y = 120, name = "循环状态") {
  return {
    id,
    type: "emitter",
    x,
    y,
    bypass: false,
    data: {
      name,
      pattern: "shield",
      count: 14,
      radius: 26,
      squash: 0.85,
      cycles: 1,
      size: 2.2,
      center: [64, 68],
      seed: 409,
      motion: makeDefaultMotion("emitter", false)
    }
  };
}

// @section make_default_mc_shader_node | 生成默认 MC 3D 着色器节点
export function makeDefaultMcShaderNode(id = "n_shader_1", assetId = "mc_energy_mesh", x = 140, y = 340) {
  const def = mcShaders.find(s => s.id === assetId) || mcShaders[0];
  const params = {};
  if (def?.params) for (const [k, s] of Object.entries(def.params)) params[k] = s.value;
  return {
    id,
    type: "mc_shader",
    x,
    y,
    bypass: false,
    data: { assetId: def.id, params }
  };
}

// @section make_default_mc_postfx_node | 生成默认 MC 3D 后处理节点
export function makeDefaultMcPostFxNode(id = "n_post_1", assetId = "mc_bloom", x = 640, y = 120) {
  const def = mcPostFx.find(p => p.id === assetId) || mcPostFx[0];
  const params = {};
  if (def?.params) for (const [k, s] of Object.entries(def.params)) params[k] = s.value;
  return {
    id,
    type: "mc_postfx",
    x,
    y,
    bypass: false,
    data: { assetId: def.id, params }
  };
}

// @section create_vfx_file | 按预设创建标准 vfx-file/1 工程对象
export function createVfxFile(presetOrOpts = "curve", maybeOpts = {}) {
  const opts = typeof presetOrOpts === "object" && presetOrOpts !== null ? presetOrOpts : maybeOpts;
  const preset = typeof presetOrOpts === "string" ? presetOrOpts : (opts.preset || "curve");
  const now = new Date().toISOString();

  let defaultGraph;
  let defaultAnchor = "weapon";
  let defaultPlayback = "oneshot";
  let defaultPipeline = opts.pipeline || "pixel";

  if (opts.graph) {
    defaultGraph = structuredClone(opts.graph);
  } else if (preset === "blank") {
    defaultGraph = { nodes: [], wires: [] };
  } else if (preset === "mc3d_slash") {
    defaultPipeline = "mc3d";
    defaultAnchor = "weapon";
    defaultGraph = {
      nodes: [
        { id: "n_tex_1", type: "texture", x: 70, y: 60, data: { assetId: "flame_ribbon" } },
        { id: "n_pal_1", type: "palette", x: 70, y: 200, data: { assetId: "elem_fire" } },
        makeDefaultMcShaderNode("n_sh_1", "mc_energy_mesh", 70, 340),
        makeDefaultRibbonNode("n_rib_1", 370, 130, "3D 熔火裂空斩"),
        makeDefaultMcPostFxNode("n_pp_1", "mc_bloom", 690, 60),
        makeDefaultMcPostFxNode("n_pp_2", "mc_depth_light", 690, 250)
      ],
      wires: [
        { id: "w_1", from: "n_tex_1", to: "n_rib_1", port: "texture" },
        { id: "w_2", from: "n_pal_1", to: "n_rib_1", port: "palette" },
        { id: "w_3", from: "n_sh_1", to: "n_rib_1", port: "shader" }
      ]
    };
  } else if (preset === "mc3d_ink") {
    defaultPipeline = "mc3d";
    defaultAnchor = "weapon";
    defaultGraph = {
      nodes: [
        { id: "n_tex_1", type: "texture", x: 70, y: 60, data: { assetId: "ink_brush" } },
        { id: "n_pal_1", type: "palette", x: 70, y: 200, data: { assetId: "ink" } },
        makeDefaultMcShaderNode("n_sh_1", "mc_ink_gold", 70, 340),
        makeDefaultRibbonNode("n_rib_1", 370, 130, "3D 墨刃流金"),
        makeDefaultMcPostFxNode("n_pp_1", "mc_bloom", 690, 80)
      ],
      wires: [
        { id: "w_1", from: "n_tex_1", to: "n_rib_1", port: "texture" },
        { id: "w_2", from: "n_pal_1", to: "n_rib_1", port: "palette" },
        { id: "w_3", from: "n_sh_1", to: "n_rib_1", port: "shader" }
      ]
    };
  } else if (preset === "mc3d_beam") {
    defaultPipeline = "mc3d";
    defaultAnchor = "caster_to_target";
    defaultPlayback = "travel";
    defaultGraph = {
      nodes: [
        { id: "n_pal_1", type: "palette", x: 70, y: 120, data: { assetId: "elem_holy" } },
        makeDefaultMcShaderNode("n_sh_1", "mc_energy_mesh", 70, 270),
        makeDefaultBeamNode("n_beam_1", 370, 110, "3D 圣辉裁决光束"),
        makeDefaultMcPostFxNode("n_pp_1", "mc_bloom", 690, 60),
        makeDefaultMcPostFxNode("n_pp_2", "mc_depth_light", 690, 250)
      ],
      wires: [
        { id: "w_1", from: "n_pal_1", to: "n_beam_1", port: "palette" },
        { id: "w_2", from: "n_sh_1", to: "n_beam_1", port: "shader" }
      ]
    };
  } else if (preset === "projectile") {
    defaultAnchor = "caster_to_target";
    defaultPlayback = "travel";
    defaultGraph = {
      nodes: [
        { id: "n_tex_1", type: "texture", x: 70, y: 70, data: { assetId: "flame_ribbon" } },
        { id: "n_pal_1", type: "palette", x: 70, y: 220, data: { assetId: "crimson" } },
        makeDefaultProjectileNode("n_proj_1", 360, 100, "主弹道")
      ],
      wires: [
        { id: "w_1", from: "n_tex_1", to: "n_proj_1", port: "texture" },
        { id: "w_2", from: "n_pal_1", to: "n_proj_1", port: "palette" }
      ]
    };
  } else if (preset === "beam") {
    defaultAnchor = "caster_to_target";
    defaultPlayback = "travel";
    defaultGraph = {
      nodes: [
        { id: "n_pal_1", type: "palette", x: 70, y: 140, data: { assetId: "aurum" } },
        makeDefaultBeamNode("n_beam_1", 360, 100, "激光射线")
      ],
      wires: [
        { id: "w_1", from: "n_pal_1", to: "n_beam_1", port: "palette" }
      ]
    };
  } else if (preset === "emitter" || preset === "status") {
    defaultAnchor = "body";
    defaultPlayback = "loop";
    defaultGraph = {
      nodes: [
        { id: "n_pal_1", type: "palette", x: 70, y: 140, data: { assetId: "aurum" } },
        makeDefaultEmitterNode("n_emit_1", 360, 100, "循环护盾")
      ],
      wires: [
        { id: "w_1", from: "n_pal_1", to: "n_emit_1", port: "palette" }
      ]
    };
  } else if (preset === "body" || preset === "impact" || preset === "aoe") {
    defaultAnchor = preset === "aoe" ? "ground" : "target";
    const bodyId = preset === "aoe" ? "nuclear_plume" : "hit_burst";
    const palId = preset === "aoe" ? "crimson" : "aurum";
    defaultGraph = {
      nodes: [
        { id: "n_body_1", type: "body", x: 340, y: 120, data: { assetId: bodyId, frameStart: 0, offsetX: 0, offsetY: 0, scale: 1.0 } },
        { id: "n_pal_1", type: "palette", x: 70, y: 140, data: { assetId: palId } }
      ],
      wires: [
        { id: "w_1", from: "n_pal_1", to: "n_body_1", port: "palette" }
      ]
    };
  } else {
    defaultGraph = {
      nodes: [
        { id: "n_tex_1", type: "texture", x: 70, y: 80, data: { assetId: "crescent_blade" } },
        { id: "n_pal_1", type: "palette", x: 70, y: 240, data: { assetId: "azure" } },
        makeDefaultRibbonNode("n_ribbon_1", 360, 100, "主条带容器")
      ],
      wires: [
        { id: "w_1", from: "n_tex_1", to: "n_ribbon_1", port: "texture" },
        { id: "w_2", from: "n_pal_1", to: "n_ribbon_1", port: "palette" }
      ]
    };
  }

  return {
    format: VFX_FILE_FORMAT,
    id: opts.id || randId(),
    name: opts.name || "新建特效",
    category: typeof opts.category === "string" ? opts.category : "",
    subtype: opts.subtype || "",
    elements: Array.isArray(opts.elements) ? [...opts.elements] : ["physical"],
    pipeline: defaultPipeline,
    playback: {
      mode: opts.playback?.mode || defaultPlayback,
      frames: opts.playback?.frames ?? 20,
      fps: opts.playback?.fps ?? 24
    },
    anchor: {
      type: opts.anchor?.type || defaultAnchor,
      offset: opts.anchor?.offset || [0, 0],
      scale: opts.anchor?.scale ?? 1
    },
    graph: defaultGraph,
    stage: {
      scene: opts.stage?.scene || "cathedral",
      target: opts.stage?.target || "dummy",
      zoom: opts.stage?.zoom ?? 2,
      triggerFrame: opts.stage?.triggerFrame ?? 6,
      ...(opts.stage?.viewMode !== undefined ? { viewMode: opts.stage.viewMode } : {}),
      ...(opts.stage?.cameraMode !== undefined ? { cameraMode: opts.stage.cameraMode } : {}),
      ...(opts.stage?.mcEnv !== undefined ? { mcEnv: opts.stage.mcEnv } : {}),
      ...(opts.stage?.debugPass !== undefined ? { debugPass: opts.stage.debugPass } : {})
    },
    meta: {
      source: opts.source || "user",
      prompt: opts.prompt ?? null,
      createdAt: opts.createdAt || now,
      updatedAt: opts.updatedAt || now
    }
  };
}

// @section canonicalize_derive_input | 将色板派生参数中的 satScale 统一规范为 saturation
function canonicalizeDeriveInput(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = { ...raw };
  if (out.saturation === undefined && out.satScale !== undefined) {
    out.saturation = out.satScale;
  }
  delete out.satScale;
  return out;
}

// @section normalize_palette_derive | 过滤并规范化非默认色板派生变换对象
function normalizePaletteDerive(raw) {
  const src = canonicalizeDeriveInput(raw);
  if (!src) return null;
  const out = {};
  if (typeof src.preset === "string" && PALETTE_DERIVE_PRESET_IDS.has(src.preset)) out.preset = src.preset;
  if (Number.isFinite(src.hueShift) && src.hueShift !== 0) out.hueShift = src.hueShift;
  if (Number.isFinite(src.saturation) && src.saturation !== 1) out.saturation = src.saturation;
  if (Number.isFinite(src.temperature) && src.temperature !== 0) out.temperature = src.temperature;
  if (Number.isFinite(src.contrast) && src.contrast !== 1) out.contrast = src.contrast;
  if (Number.isFinite(src.lightShift) && src.lightShift !== 0) out.lightShift = src.lightShift;
  if (src.invert === true) out.invert = true;
  if (src.monotonic === false) out.monotonic = false;
  return Object.keys(out).length > 0 ? out : null;
}

// @section extract_layer_extras | 仅提取非默认可选管线倍增器字段确保向后兼容
function extractOptionalLayerExtras(d, wiredPaletteDerive) {
  const extras = {};
  if (d && typeof d === "object") {
    if (d.transform && typeof d.transform === "object" && !Array.isArray(d.transform)) {
      const tf = {};
      if (d.transform.mirrorX === true) tf.mirrorX = true;
      if (d.transform.mirrorY === true) tf.mirrorY = true;
      if (Number.isFinite(d.transform.radialSymmetry) && Math.round(d.transform.radialSymmetry) > 1) {
        tf.radialSymmetry = Math.max(2, Math.min(16, Math.round(d.transform.radialSymmetry)));
      }
      if (Object.keys(tf).length > 0) extras.transform = tf;
    }
    if (typeof d.blend === "string" && BLEND_MODES.has(d.blend) && d.blend !== "over") {
      extras.blend = d.blend;
    }
    if (Number.isFinite(d.opacity) && d.opacity < 1) {
      extras.opacity = Math.max(0, Math.min(1, d.opacity));
    }
    if (Number.isFinite(d.timeOffset) && d.timeOffset !== 0) {
      extras.timeOffset = Math.max(-240, Math.min(240, d.timeOffset));
    }
    if (Number.isFinite(d.timeScale) && d.timeScale !== 1) {
      extras.timeScale = Math.max(0.1, Math.min(8, d.timeScale));
    }
    if (d.seamlessLoop === true) {
      extras.seamlessLoop = true;
    }
  }
  const canonWired = canonicalizeDeriveInput(wiredPaletteDerive);
  const canonLayer = canonicalizeDeriveInput(d?.paletteTransform);
  const mergedDerive = (canonWired && canonLayer)
    ? { ...canonWired, ...canonLayer }
    : (canonLayer || canonWired);
  const normDerive = normalizePaletteDerive(mergedDerive);
  if (normDerive) extras.paletteTransform = normDerive;
  return extras;
}

// @section adjust_timed_frame_bound | 在存在时间偏移或缩放时校正剪辑总帧数上界
function adjustTimedFrameBound(frameCount, startF, endF, pad, extras) {
  if (extras.timeOffset === undefined && extras.timeScale === undefined) return frameCount;
  const offset = extras.timeOffset || 0;
  const scale = extras.timeScale || 1;
  const span = Math.max(0, endF - startF);
  const effEnd = startF + offset + span / scale + pad;
  return Math.max(frameCount, Math.round(effEnd));
}

// @section validate_palette_derive_obj | 校验色板派生或变换参数对象的字段范围
function validatePaletteDeriveObj(pt, label, errors) {
  if (!pt || typeof pt !== "object" || Array.isArray(pt)) {
    errors.push(`${label} 必须为对象`);
    return;
  }
  if (pt.preset !== undefined && pt.preset !== null) {
    if (typeof pt.preset !== "string" || !PALETTE_DERIVE_PRESET_IDS.has(pt.preset)) {
      errors.push(`${label}.preset 无效: "${pt.preset}"`);
    }
  }
  if (pt.hueShift !== undefined && (!Number.isFinite(pt.hueShift) || pt.hueShift < -360 || pt.hueShift > 360)) {
    errors.push(`${label}.hueShift 必须在 -360..360 之间`);
  }
  if (pt.saturation !== undefined && (!Number.isFinite(pt.saturation) || pt.saturation < 0 || pt.saturation > 4)) {
    errors.push(`${label}.saturation 必须在 0..4 之间`);
  }
  if (pt.satScale !== undefined && (!Number.isFinite(pt.satScale) || pt.satScale < 0 || pt.satScale > 4)) {
    errors.push(`${label}.satScale 必须在 0..4 之间`);
  }
  if (pt.temperature !== undefined && (!Number.isFinite(pt.temperature) || pt.temperature < -1 || pt.temperature > 1)) {
    errors.push(`${label}.temperature 必须在 -1..1 之间`);
  }
  if (pt.contrast !== undefined && (!Number.isFinite(pt.contrast) || pt.contrast < 0.1 || pt.contrast > 4)) {
    errors.push(`${label}.contrast 必须在 0.1..4 之间`);
  }
  if (pt.lightShift !== undefined && (!Number.isFinite(pt.lightShift) || pt.lightShift < -1 || pt.lightShift > 1)) {
    errors.push(`${label}.lightShift 必须在 -1..1 之间`);
  }
  if (pt.invert !== undefined && typeof pt.invert !== "boolean") {
    errors.push(`${label}.invert 必须为布尔值`);
  }
  if (pt.monotonic !== undefined && typeof pt.monotonic !== "boolean") {
    errors.push(`${label}.monotonic 必须为布尔值`);
  }
}

// @section compile_vfx_file | 编译节点图为渲染管线扁平图层工程
/**
 * Compile a vfx-file/1 graph into the flat layer project consumed by pipeline.js.
 * Shared by the Node CLI, agent API, and MCP server.
 */
export function compileVfxFile(fileObj, registry) {
  const graph = fileObj.graph || { nodes: [], wires: [] };
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  const wires = Array.isArray(graph.wires) ? graph.wires : [];
  const byId = new Map(nodes.filter(n => n && typeof n.id === "string").map(n => [n.id, n]));
  const layers = [];
  const rawFps = fileObj.playback?.fps;
  const fps = Number.isFinite(rawFps) && rawFps > 0 ? Math.min(60, Math.round(rawFps)) : 24;
  const rawFrames = fileObj.playback?.frames;
  let frameCount = Number.isFinite(rawFrames) && rawFrames > 0 ? Math.round(rawFrames) : 20;
  const safeNum = (v, fallback) => (Number.isFinite(v) ? v : fallback);

  for (const n of nodes) {
    if (!n || n.bypass) continue;
    if (!LAYER_NODE_TYPES.has(n.type)) continue;
    const incoming = wires.filter(w => w && w.to === n.id);
    const trimId = v => (typeof v === "string" ? v.trim() : "") || null;
    let textureId = (n.type === "ribbon" || n.type === "curve") ? (trimId(n.data?.brushId) || "crescent_blade") : null;
    let paletteId = null, paletteDerive = null, elementId = null, elementPaletteId = null;
    const resolveElPal = eid => {
      const pw = wires.find(x => x && x.to === eid && x.port === "palette");
      const pn = pw ? byId.get(pw.from) : null;
      if (!pn || pn.bypass || pn.type !== "palette") return { id: null, derive: null };
      const derive = (pn.data?.derive && typeof pn.data.derive === "object" && !Array.isArray(pn.data.derive))
        ? pn.data.derive
        : null;
      return { id: trimId(pn.data?.assetId), derive };
    };
    let elementPaletteDerive = null;
    const traits = [];
    for (const w of incoming) {
      const src = byId.get(w.from);
      if (!src || src.bypass) continue;
      if (w.port === "texture" && src.type === "texture") textureId = trimId(src.data?.assetId) || textureId;
      else if (w.port === "palette" && src.type === "palette") {
        paletteId = trimId(src.data?.assetId);
        paletteDerive = (src.data?.derive && typeof src.data.derive === "object" && !Array.isArray(src.data.derive))
          ? src.data.derive
          : null;
      }
      else if (w.port === "element" && src.type === "element") {
        elementId = trimId(src.data?.assetId);
        const ep = resolveElPal(src.id);
        elementPaletteId = ep.id;
        elementPaletteDerive = ep.derive;
      } else if (w.port === "trait" && src.type === "trait") {
        const ew = wires.find(x => x && x.to === src.id && x.port === "element");
        const en = ew ? byId.get(ew.from) : null;
        const validEl = en && !en.bypass && en.type === "element";
        const tp = validEl ? resolveElPal(en.id) : { id: null, derive: null };
        const normTraitDerive = normalizePaletteDerive(tp.derive);
        traits.push({
          instanceId: src.id,
          traitId: trimId(src.data?.assetId),
          elementId: validEl ? trimId(en.data?.assetId) : null,
          paletteId: tp.id,
          ...(normTraitDerive ? { paletteDerive: normTraitDerive } : {}),
          params: { ...(src.data?.params || {}) }
        });
      }
    }
    const extras = extractOptionalLayerExtras(n.data, paletteDerive);
    const normElDerive = normalizePaletteDerive(elementPaletteDerive);
    if (normElDerive) extras.elementPaletteDerive = normElDerive;
    if (n.type === "custom_shape") {
      const d = n.data || {};
      const curves = Array.isArray(d.curves) ? d.curves.filter(c => c && typeof c === "object") : [];
      if (Number.isFinite(d.frameCount) && d.frameCount > 0) {
        frameCount = Math.max(frameCount, Math.round(d.frameCount));
      }
      let minS = Infinity, maxE = -Infinity;
      for (const c of curves) {
        const cS = safeNum(c.frameStart, 0);
        const cE = safeNum(c.frameEnd, 12);
        if (cS < minS) minS = cS;
        if (cE > maxE) maxE = cE;
        frameCount = Math.max(frameCount, Math.round(cE) + 3);
      }
      if (Number.isFinite(minS) && Number.isFinite(maxE)) {
        frameCount = adjustTimedFrameBound(frameCount, minS, maxE, 3, extras);
      }
      layers.push({
        id: n.id, kind: "custom_shape", name: d.name || "自定义形态", hidden: false,
        seed: safeNum(d.seed, 501) || 501, paletteId, elementId, elementPaletteId,
        curves, traits, ...extras
      });
    } else if (n.type === "ribbon" || n.type === "curve") {
      const d = n.data || {};
      const fStart = safeNum(d.frameStart, 5);
      const fEnd = safeNum(d.frameEnd, 15);
      const peakFrame = safeNum(d.peakFrame, 10);
      frameCount = Math.max(frameCount, Math.round(fEnd) + 3);
      frameCount = adjustTimedFrameBound(frameCount, fStart, fEnd, 3, extras);
      layers.push({
        id: n.id, kind: "ribbon", name: d.name || "条带容器", hidden: false,
        seed: safeNum(d.seed, 101) || 101, textureId, paletteId, elementId, elementPaletteId,
        frameStart: fStart, frameEnd: fEnd, peakFrame,
        zSplit: d.zSplit || { enabled: false, at: 0.42, backFirst: true },
        geometry: isValidRibbonGeometry(d.geometry) ? d.geometry : makeDefaultRibbonNode().data.geometry, traits, ...extras
      });
    } else if (n.type === "projectile") {
      const d = n.data || {};
      const fStart = safeNum(d.frameStart, 1);
      const fEnd = safeNum(d.frameEnd, 15);
      frameCount = Math.max(frameCount, Math.round(fEnd) + 4);
      frameCount = adjustTimedFrameBound(frameCount, fStart, fEnd, 4, extras);
      layers.push({
        id: n.id, kind: "projectile", name: d.name || "弹道飞行", hidden: false,
        seed: safeNum(d.seed, 203) || 203, textureId, paletteId, elementId, elementPaletteId,
        projectile: d, motion: d.motion || null, frameStart: fStart, frameEnd: fEnd, traits, ...extras
      });
    } else if (n.type === "beam") {
      const d = n.data || {};
      const fStart = safeNum(d.frameStart, 1);
      const chargeFrames = Math.max(0, safeNum(d.chargeFrames, 4));
      const holdFrames = Math.max(1, safeNum(d.holdFrames, 8));
      const fadeFrames = Math.max(1, safeNum(d.fadeFrames, 5));
      const tot = chargeFrames + holdFrames + fadeFrames;
      frameCount = Math.max(frameCount, Math.round(fStart + tot) + 2);
      frameCount = adjustTimedFrameBound(frameCount, fStart, fStart + tot, 2, extras);
      layers.push({
        id: n.id, kind: "beam", name: d.name || "激光射线", hidden: false,
        seed: safeNum(d.seed, 307) || 307, textureId, paletteId, elementId, elementPaletteId,
        beam: d, frameStart: fStart,
        chargeFrames, holdFrames, fadeFrames,
        traits, ...extras
      });
    } else if (n.type === "emitter") {
      const d = n.data || {};
      layers.push({
        id: n.id, kind: "emitter", name: d.name || "循环状态", hidden: false,
        seed: safeNum(d.seed, 409) || 409, paletteId, elementId, elementPaletteId,
        emitter: d, motion: d.motion || null, traits, ...extras
      });
    } else {
      const bodyId = trimId(n.data?.assetId) || "hit_burst";
      const def = registry?.get("body", bodyId);
      const fStart = safeNum(n.data?.frameStart, 0);
      const durSec = Number.isFinite(def?.durationSec) && def.durationSec > 0 ? def.durationSec : 0.8;
      const bodyFrames = Math.max(12, Math.round(durSec * fps));
      frameCount = Math.max(frameCount, Math.round(fStart) + bodyFrames);
      frameCount = adjustTimedFrameBound(frameCount, fStart, fStart + bodyFrames, 0, extras);
      layers.push({
        id: n.id, kind: "body", name: def?.name || bodyId, hidden: false,
        seed: safeNum(n.data?.seed, 109) || 109, bodyId, paletteId, elementId, elementPaletteId,
        frameStart: fStart, offsetX: safeNum(n.data?.offsetX, 0), offsetY: safeNum(n.data?.offsetY, 0),
        scale: safeNum(n.data?.scale, 1), motion: n.data?.motion || null, traits, ...extras
      });
    }
  }
  const finalFrameCount = Math.max(1, Math.min(240, Math.round(frameCount)));
  const rawMode = fileObj.playback?.mode;
  const playbackMode = (rawMode === "oneshot" || rawMode === "loop" || rawMode === "travel") ? rawMode : "oneshot";
  const playback = { fps, frames: finalFrameCount, mode: playbackMode };
  const anchor = (fileObj.anchor && typeof fileObj.anchor === "object" && !Array.isArray(fileObj.anchor))
    ? {
        type: typeof fileObj.anchor.type === "string" ? fileObj.anchor.type : "weapon",
        offset: Array.isArray(fileObj.anchor.offset) && fileObj.anchor.offset.length === 2
          ? [safeNum(fileObj.anchor.offset[0], 0), safeNum(fileObj.anchor.offset[1], 0)]
          : [0, 0],
        scale: safeNum(fileObj.anchor.scale, 1)
      }
    : undefined;
  return {
    id: fileObj.id,
    name: fileObj.name,
    stage: { width: 128, height: 128 },
    clip: { frameCount: finalFrameCount, fps },
    playback,
    ...(anchor ? { anchor } : {}),
    layers
  };
}

// @section validate_vfx_file | 校验 vfx-file/1 结构、数值范围与连线拓扑
export function validateVfxFile(obj, registry = null) {
  const errors = [];
  const warnings = [];
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { ok: false, errors: ["文件内容必须是 JSON 对象"], warnings };
  }
  if (obj.format !== VFX_FILE_FORMAT) {
    errors.push(`format 必须为 "${VFX_FILE_FORMAT}"，当前为 "${obj.format}"`);
  }
  if (typeof obj.id !== "string" || !obj.id.trim()) {
    errors.push("id 必须为非空字符串");
  }
  if (typeof obj.name !== "string" || !obj.name.trim()) {
    errors.push("name 必须为非空字符串");
  }
  if (obj.category !== undefined && typeof obj.category !== "string") {
    errors.push("category 必须为字符串");
  }
  if (obj.subtype !== undefined && typeof obj.subtype !== "string") {
    errors.push("subtype 必须为字符串");
  }
  if (typeof obj.pipeline !== "string" || !PIPELINE_MODES.includes(obj.pipeline)) {
    errors.push(`仅支持 ${PIPELINE_MODES.join(" / ")} 管线，当前为 "${obj.pipeline}"`);
  }
  if (!Array.isArray(obj.elements)) {
    errors.push("elements 必须为数组");
  } else {
    for (const el of obj.elements) {
      if (!ELEMENT_IDS.includes(el)) errors.push(`未知元素标签: "${el}"`);
    }
  }
  if (!obj.playback || typeof obj.playback !== "object" || Array.isArray(obj.playback)) {
    errors.push("缺少 playback 对象");
  } else {
    if (!["oneshot", "loop", "travel"].includes(obj.playback.mode)) errors.push(`无效 playback.mode: "${obj.playback.mode}"`);
    if (!Number.isInteger(obj.playback.frames) || obj.playback.frames < 1 || obj.playback.frames > 240) errors.push("playback.frames 必须为 1..240 的整数");
    if (!Number.isInteger(obj.playback.fps) || obj.playback.fps < 1 || obj.playback.fps > 60) errors.push("playback.fps 必须为 1..60 的整数");
  }
  if (!obj.anchor || typeof obj.anchor !== "object" || Array.isArray(obj.anchor)) {
    errors.push("缺少 anchor 对象");
  } else {
    if (typeof obj.anchor.type !== "string" || !ANCHOR_TYPES.has(obj.anchor.type)) {
      errors.push(`无效 anchor.type: "${obj.anchor.type}"`);
    }
    if (obj.anchor.offset !== undefined) {
      if (!Array.isArray(obj.anchor.offset) || obj.anchor.offset.length !== 2 || obj.anchor.offset.some(v => !Number.isFinite(v))) {
        errors.push("anchor.offset 必须为两个有限数字");
      }
    }
    if (obj.anchor.scale !== undefined && (!Number.isFinite(obj.anchor.scale) || obj.anchor.scale < 0.1 || obj.anchor.scale > 4)) {
      errors.push("anchor.scale 必须在 0.1..4 之间");
    }
  }
  if (!obj.stage || typeof obj.stage !== "object" || Array.isArray(obj.stage)) {
    errors.push("缺少 stage 对象");
  } else {
    if (obj.stage.scene !== undefined && !STAGE_SCENE_IDS.has(obj.stage.scene)) {
      errors.push(`无效 stage.scene: "${obj.stage.scene}"`);
    }
    if (obj.stage.target !== undefined && typeof obj.stage.target !== "string") {
      errors.push("stage.target 必须为字符串");
    }
    if (obj.stage.zoom !== undefined && (!Number.isFinite(obj.stage.zoom) || obj.stage.zoom < 1 || obj.stage.zoom > 4)) {
      errors.push("stage.zoom 必须在 1..4 之间");
    }
    if (obj.stage.triggerFrame !== undefined && (!Number.isInteger(obj.stage.triggerFrame) || obj.stage.triggerFrame < 0 || obj.stage.triggerFrame > 120)) {
      errors.push("stage.triggerFrame 必须为 0..120 的整数");
    }
    if (obj.stage.viewMode !== undefined && !STAGE_VIEW_MODES.has(obj.stage.viewMode)) {
      errors.push(`无效 stage.viewMode: "${obj.stage.viewMode}"`);
    }
    if (obj.stage.cameraMode !== undefined && !STAGE_CAMERA_MODES.has(obj.stage.cameraMode)) {
      errors.push(`无效 stage.cameraMode: "${obj.stage.cameraMode}"`);
    }
    if (obj.stage.mcEnv !== undefined && !STAGE_MC_ENVS.has(obj.stage.mcEnv)) {
      errors.push(`无效 stage.mcEnv: "${obj.stage.mcEnv}"`);
    }
    if (obj.stage.debugPass !== undefined && !STAGE_DEBUG_PASSES.has(obj.stage.debugPass)) {
      errors.push(`无效 stage.debugPass: "${obj.stage.debugPass}"`);
    }
  }
  if (obj.meta !== undefined) {
    if (!obj.meta || typeof obj.meta !== "object" || Array.isArray(obj.meta)) {
      errors.push("meta 必须为对象");
    } else {
      if (obj.meta.source !== undefined && !META_SOURCE_IDS.has(obj.meta.source)) {
        errors.push(`无效 meta.source: "${obj.meta.source}"`);
      }
      if (obj.meta.prompt !== undefined && obj.meta.prompt !== null && typeof obj.meta.prompt !== "string") {
        errors.push("meta.prompt 必须为字符串或 null");
      }
      if (obj.meta.createdAt !== undefined && typeof obj.meta.createdAt !== "string") {
        errors.push("meta.createdAt 必须为字符串");
      }
      if (obj.meta.updatedAt !== undefined && typeof obj.meta.updatedAt !== "string") {
        errors.push("meta.updatedAt 必须为字符串");
      }
    }
  }
  const customPaletteIds = new Set();
  if (obj.customPalettes !== undefined) {
    if (!Array.isArray(obj.customPalettes)) {
      errors.push("customPalettes 必须为数组");
    } else {
      for (let i = 0; i < obj.customPalettes.length; i++) {
        const cp = obj.customPalettes[i];
        const label = `customPalettes[${i}]`;
        if (!cp || typeof cp !== "object" || Array.isArray(cp)) {
          errors.push(`${label} 必须为对象`);
          continue;
        }
        if (typeof cp.id !== "string" || !cp.id.trim()) {
          errors.push(`${label}.id 必须为非空字符串`);
        } else {
          customPaletteIds.add(cp.id.trim());
        }
        if (cp.name !== undefined && typeof cp.name !== "string") {
          errors.push(`${label}.name 必须为字符串`);
        }
        if (cp.description !== undefined && typeof cp.description !== "string") {
          errors.push(`${label}.description 必须为字符串`);
        }
        const hasColors = cp.colors !== undefined;
        const hasDerive = cp.derive !== undefined;
        if (!hasColors && !hasDerive) {
          errors.push(`${label} 必须包含 7 色 colors 数组或 derive 派生配置`);
        }
        if (hasColors) {
          if (!Array.isArray(cp.colors) || cp.colors.length !== 7 || cp.colors.some(c => typeof c !== "string" || !HEX_COLOR_RE.test(c))) {
            errors.push(`${label}.colors 必须为 7 个 #RRGGBB 色值数组`);
          }
        }
        if (hasDerive) {
          validatePaletteDeriveObj(cp.derive, `${label}.derive`, errors);
        }
      }
    }
  }
  if (!obj.graph || typeof obj.graph !== "object" || !Array.isArray(obj.graph.nodes) || !Array.isArray(obj.graph.wires)) {
    errors.push("graph 必须包含 nodes 和 wires 数组");
  } else {
    const ids = new Set();
    const nodesById = new Map();
    for (const n of obj.graph.nodes) {
      if (!n || typeof n !== "object" || typeof n.id !== "string" || !n.id.trim() || typeof n.type !== "string" || !n.type) {
        errors.push("节点缺少非空字符串 id 或 type");
        continue;
      }
      if (ids.has(n.id)) errors.push(`重复节点 id: "${n.id}"`);
      ids.add(n.id);
      nodesById.set(n.id, n);
      if (!PIXEL_NODE_TYPES.has(n.type)) {
        errors.push(`节点 "${n.id}" 类型 "${n.type}" 不受支持`);
      }
      if (obj.pipeline === "pixel" && n.type === "mc_shader") {
        errors.push(`pixel 管线不支持 mc_shader 节点 "${n.id}"，请将 pipeline 设为 "mc3d"`);
      }
      if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) {
        errors.push(`节点 "${n.id}" 缺少有限数字坐标 x / y`);
      }
      if (!n.data || typeof n.data !== "object" || Array.isArray(n.data)) {
        errors.push(`节点 "${n.id}" 缺少 data 对象`);
      }
      if (n.bypass !== undefined && typeof n.bypass !== "boolean") {
        errors.push(`节点 "${n.id}" 的 bypass 必须为布尔值`);
      }
      if (n.type === "palette" && n.data && typeof n.data === "object" && !Array.isArray(n.data)) {
        if (typeof n.data.assetId !== "string" || !n.data.assetId.trim()) {
          errors.push(`palette 节点 "${n.id}" 的 data.assetId 必须为非空字符串`);
        }
      }
      if (n.type === "ribbon" || n.type === "curve") {
        const geometry = n.data?.geometry;
        if (!isValidRibbonGeometry(geometry)) {
          errors.push(`节点 "${n.id}" 缺少有效的 ribbon geometry.center / width`);
        }
        if (Number.isFinite(n.data?.frameStart) && Number.isFinite(n.data?.frameEnd) && n.data.frameStart > n.data.frameEnd) {
          errors.push(`节点 "${n.id}" 的 frameStart (${n.data.frameStart}) 不能大于 frameEnd (${n.data.frameEnd})`);
        }
      }
      if (n.type === "projectile" && n.data && typeof n.data === "object" && !Array.isArray(n.data)) {
        if (n.data.shape !== undefined && (typeof n.data.shape !== "string" || !PROJECTILE_SHAPES.has(n.data.shape))) {
          errors.push(`projectile 节点 "${n.id}" 的 shape 无效: "${n.data.shape}"`);
        }
        if (n.data.path !== undefined && (typeof n.data.path !== "string" || !PROJECTILE_PATHS.has(n.data.path))) {
          errors.push(`projectile 节点 "${n.id}" 的 path 无效: "${n.data.path}"`);
        }
        if (n.data.easing !== undefined && (typeof n.data.easing !== "string" || !PROJECTILE_EASINGS.has(n.data.easing))) {
          errors.push(`projectile 节点 "${n.id}" 的 easing 无效: "${n.data.easing}"`);
        }
      }
      if (n.type === "emitter" && n.data && typeof n.data === "object" && !Array.isArray(n.data)) {
        if (n.data.pattern !== undefined && (typeof n.data.pattern !== "string" || !EMITTER_PATTERNS.has(n.data.pattern))) {
          errors.push(`emitter 节点 "${n.id}" 的 pattern 无效: "${n.data.pattern}"`);
        }
      }
      if (n.type === "custom_shape" && n.data?.curves !== undefined) {
        if (!Array.isArray(n.data.curves)) {
          errors.push(`节点 "${n.id}" 的 curves 必须为数组`);
        } else if (n.data.curves.some(c => !c || typeof c !== "object" || Array.isArray(c))) {
          errors.push(`节点 "${n.id}" 的 curves 包含非法条目`);
        }
      }
      if (LAYER_NODE_TYPES.has(n.type) && n.data && typeof n.data === "object" && !Array.isArray(n.data)) {
        const d = n.data;
        if (d.transform !== undefined) {
          if (!d.transform || typeof d.transform !== "object" || Array.isArray(d.transform)) {
            errors.push(`节点 "${n.id}" 的 transform 必须为对象`);
          } else {
            if (d.transform.mirrorX !== undefined && typeof d.transform.mirrorX !== "boolean") {
              errors.push(`节点 "${n.id}" 的 transform.mirrorX 必须为布尔值`);
            }
            if (d.transform.mirrorY !== undefined && typeof d.transform.mirrorY !== "boolean") {
              errors.push(`节点 "${n.id}" 的 transform.mirrorY 必须为布尔值`);
            }
            if (d.transform.radialSymmetry !== undefined && (!Number.isInteger(d.transform.radialSymmetry) || d.transform.radialSymmetry < 1 || d.transform.radialSymmetry > 16)) {
              errors.push(`节点 "${n.id}" 的 transform.radialSymmetry 必须为 1..16 的整数`);
            }
          }
        }
        if (d.blend !== undefined && (typeof d.blend !== "string" || !BLEND_MODES.has(d.blend))) {
          errors.push(`节点 "${n.id}" 的 blend 无效: "${d.blend}"`);
        }
        if (d.opacity !== undefined && (!Number.isFinite(d.opacity) || d.opacity < 0 || d.opacity > 1)) {
          errors.push(`节点 "${n.id}" 的 opacity 必须在 0..1 之间`);
        }
        if (d.timeOffset !== undefined && (!Number.isFinite(d.timeOffset) || d.timeOffset < -240 || d.timeOffset > 240)) {
          errors.push(`节点 "${n.id}" 的 timeOffset 必须在 -240..240 之间`);
        }
        if (d.timeScale !== undefined && (!Number.isFinite(d.timeScale) || d.timeScale < 0.1 || d.timeScale > 8)) {
          errors.push(`节点 "${n.id}" 的 timeScale 必须在 0.1..8 之间`);
        }
        if (d.seamlessLoop !== undefined && typeof d.seamlessLoop !== "boolean") {
          errors.push(`节点 "${n.id}" 的 seamlessLoop 必须为布尔值`);
        }
        if (d.paletteTransform !== undefined) {
          validatePaletteDeriveObj(d.paletteTransform, `节点 "${n.id}" 的 paletteTransform`, errors);
        }
      }
      if (n.type === "palette" && n.data?.derive !== undefined) {
        validatePaletteDeriveObj(n.data.derive, `节点 "${n.id}" 的 derive`, errors);
      }
      if (registry && ["texture", "body", "trait", "element", "palette", "mc_shader", "mc_postfx"].includes(n.type)) {
        const aid = typeof n.data?.assetId === "string" ? n.data.assetId.trim() : "";
        const hasAsset = Boolean(registry?.get?.(n.type, aid))
          || (n.type === "palette" && customPaletteIds.has(aid));
        if (!n.data?.custom && n.data?.assetId && !hasAsset) {
          errors.push(`节点 "${n.id}" 引用了不存在的 ${n.type} 资产: "${n.data.assetId}"`);
        }
      }
    }
    const wireIds = new Set();
    const adj = new Map();
    for (const w of obj.graph.wires) {
      if (!w || typeof w.id !== "string" || !w.id.trim() || typeof w.from !== "string" || typeof w.to !== "string" || typeof w.port !== "string" || !w.port) {
        errors.push(`连线 "${w?.id || "?"}" 缺少 id / from / to / port`);
        continue;
      }
      if (wireIds.has(w.id)) errors.push(`重复连线 id: "${w.id}"`);
      wireIds.add(w.id);
      if (!ids.has(w.from) || !ids.has(w.to)) {
        errors.push(`连线 "${w.id}" 引用了不存在的节点 (${w.from} -> ${w.to})`);
        continue;
      }
      if (w.from === w.to) {
        errors.push(`连线 "${w.id}" 不能自环连接到同一节点 "${w.from}"`);
        continue;
      }
      if (obj.pipeline === "pixel" && w.port === "shader") {
        errors.push(`pixel 管线不支持 shader 连线 "${w.id}"，请将 pipeline 设为 "mc3d"`);
      }
      const fromNode = nodesById.get(w.from);
      const toNode = nodesById.get(w.to);
      const expectedPort = fromNode ? WIRE_SOURCE_PORTS.get(fromNode.type) : null;
      if (fromNode && !expectedPort) {
        errors.push(`连线 "${w.id}" 的源节点 "${fromNode.id}" 类型 "${fromNode.type}" 不可作为连线输出`);
      } else if (fromNode && w.port !== expectedPort) {
        errors.push(`连线 "${w.id}" 的端口 "${w.port}" 与源节点类型 "${fromNode.type}" 不匹配`);
      }
      if (toNode) {
        if (WIRE_TARGET_TYPES.has(toNode.type)) {
          if (!WIRE_PORT_TYPES.has(w.port)) {
            errors.push(`连线 "${w.id}" 使用了目标不支持的端口 "${w.port}"`);
          }
        } else if (toNode.type === "element") {
          if (w.port !== "palette") errors.push(`连线 "${w.id}" 目标 element 节点仅接受 palette 端口，当前为 "${w.port}"`);
        } else if (toNode.type === "trait") {
          if (w.port !== "element") errors.push(`连线 "${w.id}" 目标 trait 节点仅接受 element 端口，当前为 "${w.port}"`);
        } else {
          errors.push(`连线 "${w.id}" 的目标节点 "${toNode.id}" 类型 "${toNode.type}" 不接受输入连线`);
        }
      }
      let edges = adj.get(w.from);
      if (!edges) { edges = []; adj.set(w.from, edges); }
      edges.push(w.to);
    }
    // Cycle detection across graph wires (DFS 3-color)
    const color = new Map();
    let hasCycle = false;
    const dfs = u => {
      color.set(u, 1);
      for (const v of adj.get(u) || []) {
        const c = color.get(v) || 0;
        if (c === 1) { hasCycle = true; return; }
        if (c === 0) { dfs(v); if (hasCycle) return; }
      }
      color.set(u, 2);
    };
    for (const id of adj.keys()) {
      if ((color.get(id) || 0) === 0) {
        dfs(id);
        if (hasCycle) {
          errors.push("graph.wires 包含循环依赖");
          break;
        }
      }
    }
  }
  return { ok: errors.length === 0, errors, warnings };
}

// @section migrate_from_vfx_graph | 迁移旧版图工程格式到 vfx-file/1
/**
 * Migrate legacy .vfxgraph.json or localStorage graph project into vfx-file/1 format.
 */
export function migrateFromVfxGraph(oldProj) {
  const rawNodes = structuredClone(oldProj?.nodes || []);
  const rawWires = structuredClone(oldProj?.wires || []);
  const stageNode = rawNodes.find(n => (n.type || n.kind) === "stage");
  const stageIds = new Set(rawNodes.filter(n => (n.type || n.kind) === "stage").map(n => n.id));

  const cleanNodes = rawNodes
    .filter(n => !stageIds.has(n.id))
    .map(n => {
      const type = n.type || n.kind;
      const data = { ...(n.data || {}) };
      if (n.assetId && !data.assetId) data.assetId = n.assetId;
      if (n.params && !data.params) data.params = { ...n.params };
      return { id: n.id, type, x: n.x ?? 100, y: n.y ?? 100, bypass: Boolean(n.bypass), data };
    });

  const cleanWires = rawWires
    .filter(w => !stageIds.has(w.from ?? w.fromNode) && !stageIds.has(w.to ?? w.toNode))
    .map(w => ({
      id: w.id || randId(),
      from: w.from ?? w.fromNode,
      to: w.to ?? w.toNode,
      port: w.port ?? w.toPort ?? w.fromPort
    }));

  const elMap = {
    fire: "fire", ice: "ice", thunder: "lightning", venom: "poison", void: "dark", holy: "holy",
    wind: "wind", water: "water", earth: "earth", blood: "blood", arcane: "arcane"
  };
  const elements = [...new Set(
    cleanNodes
      .filter(n => n.type === "element" && elMap[n.data?.assetId])
      .map(n => elMap[n.data.assetId])
  )];

  return createVfxFile("curve", {
    id: oldProj?.id || randId(),
    name: oldProj?.name || "导入的旧工程",
    elements: elements.length ? elements : ["physical"],
    graph: { nodes: cleanNodes, wires: cleanWires },
    stage: {
      scene: "cathedral",
      target: "dummy",
      zoom: 2,
      triggerFrame: stageNode?.data?.triggerFrame ?? 9
    },
    source: "user"
  });
}
