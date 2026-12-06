/**
 * Unified 3D MC Scene Compiler (Single Source of Truth for WebGL 3D Preview & MC 3D Export).
 * Compiles any `vfx-file/1` graph (both legacy 2D pixel files and mc3d files) into a
 * normalized 3D scene specification with resolved shaders, palettes, traits, and 5-pass post-fx.
 */
import { clamp, hexToRgb } from "../core/math.js";
import { derivePaletteColors, hexListToRgb } from "../core/palette-derive.js";
import { LAYER_NODE_TYPES } from "../core/categories.js";
import { PROJECTILE_DEFAULTS } from "../core/projectile.js";
import { BEAM_DEFAULTS } from "../core/beam.js";
import { EMITTER_DEFAULTS } from "../core/emitter.js";
import { resolveCustomPaletteBatch } from "../assets/registry.js";
import { getCatalogAsset } from "../assets/catalog/index.js";

const ELEMENT_PALETTE_MAP = {
  fire: "elem_fire",
  ice: "elem_ice",
  lightning: "elem_thunder",
  thunder: "elem_thunder",
  venom: "elem_venom",
  poison: "elem_venom",
  void: "elem_void",
  dark: "elem_void",
  holy: "elem_holy",
  wind: "elem_wind",
  water: "elem_water",
  earth: "elem_earth",
  blood: "elem_blood",
  arcane: "elem_arcane",
  physical: "azure"
};

const FALLBACK_SHADER_DEF = {
  id: "mc_energy_mesh",
  name: "能量流光网格",
  shaderKind: "mc_energy_mesh",
  blendMode: "dual_body_glow",
  params: {}
};

// @section safe_num | 提取有限数值并在非有限时返回默认值
function safeNum(v, fallback) {
  return Number.isFinite(v) ? v : fallback;
}

// @section norm_rgb | 将 0..255 RGB 通道归一化到 0..1 区间
function normRgb(rgb255) {
  const c = Array.isArray(rgb255) ? rgb255 : [255, 255, 255];
  return [
    +(clamp(safeNum(c[0], 255) / 255, 0, 1)).toFixed(4),
    +(clamp(safeNum(c[1], 255) / 255, 0, 1)).toFixed(4),
    +(clamp(safeNum(c[2], 255) / 255, 0, 1)).toFixed(4)
  ];
}

// @section canon_derive | 规范化派生参数将 satScale 映射为 saturation
function canonDerive(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = { ...raw };
  if (out.saturation === undefined && out.satScale !== undefined) {
    out.saturation = out.satScale;
  }
  delete out.satScale;
  return out;
}

// @section has_palette_derive | 判断派生变换对象是否包含非默认参数
function hasPaletteDerive(opts) {
  if (!opts || typeof opts !== "object" || Array.isArray(opts)) return false;
  return Boolean(
    opts.preset
    || (Number.isFinite(opts.hueShift) && opts.hueShift !== 0)
    || (Number.isFinite(opts.saturation) && opts.saturation !== 1)
    || (Number.isFinite(opts.satScale) && opts.satScale !== 1)
    || (Number.isFinite(opts.temperature) && opts.temperature !== 0)
    || (Number.isFinite(opts.contrast) && opts.contrast !== 1)
    || (Number.isFinite(opts.lightShift) && opts.lightShift !== 0)
    || opts.invert === true
    || opts.monotonic === false
  );
}

// @section lookup_asset | 优先从传入注册表查找并在缺失时回退至内置目录资产
function lookupAsset(registry, type, id) {
  if (typeof id !== "string") return null;
  const cleanId = id.trim();
  if (!cleanId) return null;
  if (registry && typeof registry.get === "function") {
    return registry.get(type, cleanId) || null;
  }
  return getCatalogAsset(type, cleanId);
}

// @section map_element_palette | 安全按自有键查询元素对应的默认色板标识
function mapElementPalette(key) {
  return typeof key === "string" && Object.hasOwn(ELEMENT_PALETTE_MAP, key) ? ELEMENT_PALETTE_MAP[key] : null;
}

// @section resolve_palette_obj | 解析图层色板（含自定义色板与派生变换）并计算泛光主色
function resolvePaletteObj(paletteId, elementId, fileElements, registry, customPalettes = null, deriveOpts = null) {
  let pid = paletteId;
  if (!pid && elementId) {
    const elemDef = lookupAsset(registry, "element", elementId);
    pid = mapElementPalette(elementId) || mapElementPalette(elemDef?.baseElementId);
  }
  if (!pid && Array.isArray(fileElements) && fileElements.length) {
    pid = mapElementPalette(fileElements[0]);
  }
  const cleanPid = typeof pid === "string" ? pid.trim() : "";
  let pal = (registry && typeof registry.get === "function" && cleanPid)
    ? (registry.get("palette", cleanPid) || null)
    : null;
  if (!pal && cleanPid && customPalettes) {
    let found = null;
    if (customPalettes instanceof Map) {
      found = customPalettes.get(cleanPid) || null;
    } else if (Array.isArray(customPalettes) && customPalettes.length) {
      const batch = resolveCustomPaletteBatch(customPalettes, id => lookupAsset(registry, "palette", id));
      found = batch.find(cp => cp.id === cleanPid) || null;
    }
    if (found) {
      const hexList = Array.isArray(found.colors) && found.colors.length
        ? found.colors
        : (Array.isArray(found.palette) && found.palette.length ? found.palette : []);
      const rgbList = Array.isArray(found.rgb) && found.rgb.length
        ? found.rgb
        : (hexList.length ? hexListToRgb(hexList) : []);
      pal = {
        id: found.id,
        name: found.name || found.id,
        colors: hexList,
        rgb: rgbList,
        derive: found.derive || null
      };
    }
  }
  if (!pal && cleanPid) {
    pal = getCatalogAsset("palette", cleanPid);
  }
  if (!pal) {
    pal = lookupAsset(registry, "palette", "azure")
      || lookupAsset(registry, "palette", "mono");
  }
  const cPal = canonDerive(pal?.derive);
  const cOpts = canonDerive(deriveOpts);
  const mergedDerive = (cPal && cOpts)
    ? { ...cPal, ...cOpts }
    : (cOpts || cPal || null);
  let colorsHex = Array.isArray(pal?.colors) ? pal.colors : (Array.isArray(pal?.palette) ? pal.palette : []);
  let rgb255 = Array.isArray(pal?.rgb) && pal.rgb.length ? pal.rgb : (colorsHex.length ? hexListToRgb(colorsHex) : []);
  if (hasPaletteDerive(mergedDerive)) {
    const baseSrc = colorsHex.length ? colorsHex : rgb255;
    colorsHex = derivePaletteColors(baseSrc, mergedDerive);
    rgb255 = hexListToRgb(colorsHex);
  }
  const rgb = rgb255.map(normRgb);
  while (rgb.length < 7) rgb.push([1, 1, 1]);
  return {
    id: pal?.id || "azure",
    name: pal?.name || "霁蓝",
    colorsHex,
    rgb,
    rimRgb: rgb[1],
    midRgb: rgb[3],
    hotRgb: rgb[4],
    coreRgb: rgb[6],
    // Saturated bloom tint prevents additive white washout (K-01)
    bloomTint: [
      +(clamp(rgb[4][0] * 0.72 + rgb[3][0] * 0.28, 0.08, 1)).toFixed(4),
      +(clamp(rgb[4][1] * 0.72 + rgb[3][1] * 0.28, 0.08, 1)).toFixed(4),
      +(clamp(rgb[4][2] * 0.72 + rgb[3][2] * 0.28, 0.08, 1)).toFixed(4)
    ]
  };
}

// @section resolve_shader_params | 按着色器参数定义合并默认与覆写参数
function resolveShaderParams(def, rawParams = {}) {
  const out = {};
  const src = rawParams && typeof rawParams === "object" ? rawParams : {};
  if (def?.params) {
    for (const [k, spec] of Object.entries(def.params)) {
      const val = src[k];
      if (val === undefined) {
        out[k] = spec.value;
      } else if (spec.type === "range") {
        out[k] = Number.isFinite(val) ? val : spec.value;
      } else {
        out[k] = val;
      }
    }
  }
  return out;
}

// @section infer_default_shader_id | 按图层类型与笔触自动推断默认 MC 着色器
function inferDefaultShaderId(node, textureId, elementId, registry = null) {
  const baseTexId = textureId ? (lookupAsset(registry, "texture", textureId)?.baseTextureId || textureId) : textureId;
  const baseElId = elementId ? (lookupAsset(registry, "element", elementId)?.baseElementId || elementId) : elementId;
  if (baseTexId === "ink_brush") return "mc_ink_gold";
  if (node.type === "emitter") {
    const pat = node.data?.pattern || "orbit";
    if (pat === "shield") return "mc_hex_shield";
    if (pat === "heal") return "mc_magic_sigil";
    return "mc_energy_mesh";
  }
  if (node.type === "body") {
    const rawBid = node.data?.assetId || "hit_burst";
    const bid = lookupAsset(registry, "body", rawBid)?.baseBodyId || rawBid;
    if (bid === "black_hole") return "mc_plasma_volumetric";
    if (!["dimensional_slash", "black_hole", "nuclear_plume", "hit_burst"].includes(bid)) {
      return "mc_pixel_relief";
    }
    return "mc_energy_mesh";
  }
  if (node.type === "custom_shape") {
    const curves = Array.isArray(node.data?.curves) ? node.data.curves.filter(c => c && typeof c === "object") : [];
    const hasEllipse = curves.some(c => c.mode === "ellipse");
    if (hasEllipse && curves.length <= 2) return "mc_magic_sigil";
    return "mc_energy_mesh";
  }
  if (baseElId === "void") return "mc_plasma_volumetric";
  return "mc_energy_mesh";
}

// @section infer_concrete_mesh_mode | 根据图层类型和锚点推导具体 3D 网格形态
function inferConcreteMeshMode(layerKind, layerData, requestedMode, anchorType, registry = null) {
  if (requestedMode && requestedMode !== "auto") return requestedMode;
  if (layerKind === "ribbon" || layerKind === "curve") return "ribbon3d";
  if (layerKind === "beam") return "beam3d";
  if (layerKind === "projectile") return "projectile3d";
  if (layerKind === "emitter") {
    const pat = layerData?.pattern || "orbit";
    if (pat === "shield") return "sphere";
    if (pat === "rise") return "cylinder";
    if (pat === "heal") return "ground_ring";
    return "orbit3d";
  }
  if (layerKind === "body") {
    const rawBid = layerData?.assetId || "hit_burst";
    const bid = lookupAsset(registry, "body", rawBid)?.baseBodyId || rawBid;
    if (bid === "black_hole") return "sphere";
    if (bid === "nuclear_plume") return "dome";
    if (bid === "hit_burst") return "burst3d";
    if (bid === "dimensional_slash") return "ribbon3d";
    return "relief3d";
  }
  if (layerKind === "custom_shape") {
    const curves = Array.isArray(layerData?.curves) ? layerData.curves.filter(c => c && typeof c === "object") : [];
    if (curves.length && curves.every(c => c.mode === "ellipse")) return "ground_ring";
    return anchorType === "ground" ? "ground_ring" : "ribbon3d";
  }
  return "ribbon3d";
}

const POSTFX_STAGE_MAP = {
  mc_bloom: "bloom",
  mc_depth_light: "depthLight",
  mc_depth_outline: "depthOutline",
  mc_env_darken: "envDarken",
  mc_space_warp: "spaceWarp",
  mc_impact_frame: "impactFrame"
};

const STAGE_TO_CFG_KEY = {
  bloom: "bloom",
  lighting: "depthLight",
  outline: "depthOutline",
  exposure: "envDarken",
  warp: "spaceWarp",
  impact: "impactFrame"
};

// @section extract_postfx_config | 从节点图提取 5-Pass MC 后处理管线配置
function extractPostFxConfig(nodes, registry, hasInk) {
  const postNodes = nodes.filter(n => n && !n.bypass && n.type === "mc_postfx");
  const hasExplicitPostFx = postNodes.length > 0;

  // Defaults follow NetEase standard: moderate clean bloom + local depth light when no explicit node is wired
  const cfg = {
    hasExplicitPostFx,
    bloom: { enabled: true, gain: hasInk ? 1.2 : 1.5, threshold: 0.36, spread: 1.25, tintMix: 0.82, softShoulder: 0.72 },
    depthLight: { enabled: true, radiusBlocks: 5.5, intensity: 0.75, scorch: 0.25, groundRing: 0.2, nearFade: 1.8 },
    depthOutline: { enabled: false, strength: 0.8, edgeThreshold: 0.48, waveSpeed: 4.0, rangeBlocks: 18.0, desaturate: 0.45 },
    envDarken: { enabled: false, darken: 0.48, pocketRadius: 3.0, affectSky: 0.75, edgeSoftness: 0.45 },
    spaceWarp: { enabled: false, warpMode: "heat", strength: 0.45, radiusBlocks: 7.0, chromatic: 0.3 },
    impactFrame: { enabled: false, strength: 0.85, threshold: 0.52, radialLines: 0.7 }
  };

  if (hasExplicitPostFx) {
    // When user explicitly places mc_postfx nodes, only enable the stages they added
    cfg.bloom.enabled = false;
    cfg.depthLight.enabled = false;
  }

  for (const pn of postNodes) {
    const id = typeof pn.data?.assetId === "string" ? pn.data.assetId.trim() : "";
    const def = lookupAsset(registry, "mc_postfx", id);
    const stage = (typeof id === "string" && Object.hasOwn(POSTFX_STAGE_MAP, id) ? POSTFX_STAGE_MAP[id] : null)
      || (typeof def?.stage === "string" && Object.hasOwn(STAGE_TO_CFG_KEY, def.stage) ? STAGE_TO_CFG_KEY[def.stage] : null);
    if (!stage) continue;
    const rawParams = pn.data?.params && typeof pn.data.params === "object" ? pn.data.params : {};
    if (def) {
      const p = resolveShaderParams(def, rawParams);
      cfg[stage] = { ...cfg[stage], ...p, enabled: true };
    } else {
      const merged = { ...cfg[stage], enabled: true };
      for (const [k, defaultVal] of Object.entries(cfg[stage])) {
        if (k === "enabled") continue;
        const val = rawParams[k];
        if (val === undefined) continue;
        if (typeof defaultVal === "number") {
          if (Number.isFinite(val)) merged[k] = val;
        } else if (typeof defaultVal === "string") {
          if (typeof val === "string") merged[k] = val;
        } else if (typeof defaultVal === "boolean") {
          if (typeof val === "boolean") merged[k] = val;
        }
      }
      cfg[stage] = merged;
    }
  }
  return cfg;
}

// @section compile_mc3d_scene | 编译 vfx-file/1 节点图为统一 3D 场景规格
export function compileMc3dScene(fileObj, registry, renderRes = null) {
  const graph = fileObj?.graph || { nodes: [], wires: [] };
  const nodes = Array.isArray(graph.nodes) ? graph.nodes.filter(n => n && typeof n === "object") : [];
  const wires = Array.isArray(graph.wires) ? graph.wires.filter(w => w && typeof w === "object") : [];
  const byId = new Map();
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (typeof n.id === "string") byId.set(n.id, n);
  }
  const wiresByTo = new Map();
  for (let i = 0; i < wires.length; i++) {
    const w = wires[i];
    const list = wiresByTo.get(w.to);
    if (list) list.push(w);
    else wiresByTo.set(w.to, [w]);
  }
  const fps = Math.round(clamp(safeNum(fileObj?.playback?.fps, 24), 1, 60));
  const rawFrames = fileObj?.playback?.frames;
  let frameCount = Number.isFinite(rawFrames) && rawFrames > 0 ? Math.round(clamp(rawFrames, 1, 240)) : 20;
  const anchorType = fileObj?.anchor?.type || "weapon";
  const anchorScale = clamp(safeNum(fileObj?.anchor?.scale, 1), 0.25, 4);

  const resolvedCustomMap = (Array.isArray(fileObj?.customPalettes) && fileObj.customPalettes.length)
    ? new Map(resolveCustomPaletteBatch(fileObj.customPalettes, id => lookupAsset(registry, "palette", id)).map(p => [p.id, p]))
    : null;

  const layers = [];
  let maxRadiusBlocks = 3.0;
  let hasInk = false;

  for (const n of nodes) {
    if (n.bypass || !LAYER_NODE_TYPES.has(n.type)) continue;
    const incoming = wiresByTo.get(n.id) || [];
    let textureId = (n.type === "ribbon" || n.type === "curve") ? (n.data?.brushId || "crescent_blade") : null;
    let paletteId = null;
    let paletteDerive = null;
    let elementId = null;
    let shaderNode = null;
    const traits = {};
    const traitList = [];

    const trimId = v => (typeof v === "string" ? v.trim() : "") || null;
    for (const w of incoming) {
      const src = byId.get(w.from);
      if (!src || src.bypass) continue;
      if (w.port === "texture" && src.type === "texture") {
        textureId = trimId(src.data?.assetId) || textureId;
      } else if (w.port === "palette" && src.type === "palette") {
        paletteId = trimId(src.data?.assetId);
        paletteDerive = (src.data?.derive && typeof src.data.derive === "object" && !Array.isArray(src.data.derive))
          ? src.data.derive
          : null;
      } else if (w.port === "element" && src.type === "element") {
        elementId = trimId(src.data?.assetId);
        if (!paletteId) {
          const elemWires = wiresByTo.get(src.id);
          const epw = elemWires ? elemWires.find(x => x.port === "palette") : null;
          const epn = epw ? byId.get(epw.from) : null;
          if (epn && !epn.bypass && epn.type === "palette") {
            paletteId = trimId(epn.data?.assetId);
            if (!paletteDerive && epn.data?.derive && typeof epn.data.derive === "object" && !Array.isArray(epn.data.derive)) {
              paletteDerive = epn.data.derive;
            }
          }
        }
      } else if (w.port === "shader" && src.type === "mc_shader") {
        shaderNode = src;
      } else if (w.port === "trait" && src.type === "trait") {
        const tid = trimId(src.data?.assetId);
        if (tid) {
          traits[tid] = { ...(src.data?.params || {}) };
          traitList.push({ traitId: tid, params: { ...(src.data?.params || {}) } });
        }
      }
    }

    const layerDerive = (n.data?.paletteTransform && typeof n.data.paletteTransform === "object" && !Array.isArray(n.data.paletteTransform))
      ? n.data.paletteTransform
      : null;
    const cPalDerive = canonDerive(paletteDerive);
    const cLayerDerive = canonDerive(layerDerive);
    const effDerive = (cPalDerive && cLayerDerive) ? { ...cPalDerive, ...cLayerDerive } : (cLayerDerive || cPalDerive);
    const palette = resolvePaletteObj(paletteId, elementId, fileObj?.elements, registry, resolvedCustomMap, effDerive);
    const elemDef = elementId ? lookupAsset(registry, "element", elementId) : null;
    const shaderId = trimId(shaderNode?.data?.assetId) || inferDefaultShaderId(n, textureId, elementId, registry);
    const shaderDef = lookupAsset(registry, "mc_shader", shaderId)
      || lookupAsset(registry, "mc_shader", "mc_energy_mesh")
      || FALLBACK_SHADER_DEF;
    const shaderParams = resolveShaderParams(shaderDef, shaderNode?.data?.params || {});
    if (shaderDef.shaderKind === "mc_ink_gold" || shaderDef.id === "mc_ink_gold") hasInk = true;

    shaderParams.scaleBlocks = +(clamp(safeNum(shaderParams.scaleBlocks, 3.2) * anchorScale, 0.5, 16.0)).toFixed(3);
    if (anchorType === "ground" && !shaderNode) {
      shaderParams.elevation = 0.05;
    }

    // @section compile_mc3d_scene:layer_timing | 计算图层时间窗并应用偏移缩放与无缝循环映射
    const d = (n.data && typeof n.data === "object") ? n.data : {};
    const timeOffset = Number.isFinite(d.timeOffset) ? clamp(d.timeOffset, -240, 240) : 0;
    const timeScale = Number.isFinite(d.timeScale) && d.timeScale > 0 ? clamp(d.timeScale, 0.1, 8) : 1;
    const seamlessLoop = d.seamlessLoop === true;
    const hasTimingRemap = timeOffset !== 0 || timeScale !== 1;

    let frameStart = safeNum(d.frameStart, 0);
    let frameEnd = safeNum(d.frameEnd, Math.max(12, frameCount - 1));
    let peakFrame = safeNum(d.peakFrame, Math.round((frameStart + frameEnd) * 0.5));
    let timingPad = 0;
    let expandForTiming = true;

    if (n.type === "ribbon" || n.type === "curve") {
      frameStart = safeNum(d.frameStart, 5);
      frameEnd = safeNum(d.frameEnd, 15);
      peakFrame = safeNum(d.peakFrame, 10);
      timingPad = 3;
      frameCount = Math.max(frameCount, Math.round(frameEnd) + 3);
    } else if (n.type === "projectile") {
      frameStart = safeNum(d.frameStart, PROJECTILE_DEFAULTS.frameStart);
      frameEnd = safeNum(d.frameEnd, PROJECTILE_DEFAULTS.frameEnd);
      peakFrame = frameEnd;
      timingPad = 4;
      frameCount = Math.max(frameCount, Math.round(frameEnd) + 4);
    } else if (n.type === "beam") {
      frameStart = safeNum(d.frameStart, BEAM_DEFAULTS.frameStart);
      const chargeFrames = Math.max(0, safeNum(d.chargeFrames, BEAM_DEFAULTS.chargeFrames));
      const holdFrames = Math.max(1, safeNum(d.holdFrames, BEAM_DEFAULTS.holdFrames));
      const fadeFrames = Math.max(1, safeNum(d.fadeFrames, BEAM_DEFAULTS.fadeFrames));
      const tot = chargeFrames + holdFrames + fadeFrames;
      frameEnd = frameStart + tot;
      peakFrame = frameStart + chargeFrames;
      timingPad = 2;
      frameCount = Math.max(frameCount, Math.round(frameEnd) + 2);
    } else if (n.type === "emitter") {
      frameStart = 0;
      frameEnd = frameCount - 1;
      peakFrame = Math.floor(frameCount * 0.5);
      expandForTiming = false;
    } else if (n.type === "body") {
      const bdef = lookupAsset(registry, "body", d.assetId || "hit_burst");
      const durSec = Number.isFinite(bdef?.durationSec) && bdef.durationSec > 0 ? bdef.durationSec : 0.8;
      const bFrames = Math.max(12, Math.round(durSec * fps));
      frameStart = safeNum(d.frameStart, 0);
      frameEnd = frameStart + bFrames;
      peakFrame = frameStart + Math.round(bFrames * 0.35);
      timingPad = 0;
      frameCount = Math.max(frameCount, Math.round(frameStart) + bFrames);
    } else if (n.type === "custom_shape") {
      const curves = Array.isArray(d.curves) ? d.curves.filter(c => c && typeof c === "object") : [];
      if (Number.isFinite(d.frameCount) && d.frameCount > 0) {
        frameCount = Math.max(frameCount, Math.round(d.frameCount));
      }
      frameStart = curves.length ? Math.min(...curves.map(c => safeNum(c.frameStart, 0))) : 0;
      frameEnd = curves.length ? Math.max(...curves.map(c => safeNum(c.frameEnd, 12))) : Math.max(0, frameCount - 1);
      peakFrame = curves.length ? safeNum(curves[0].peakFrame, Math.round((frameStart + frameEnd) * 0.5)) : Math.round(frameEnd * 0.5);
      timingPad = 3;
      expandForTiming = curves.length > 0;
      for (const c of curves) {
        frameCount = Math.max(frameCount, Math.round(safeNum(c.frameEnd, 12)) + 3);
      }
    }

    if (hasTimingRemap) {
      const rawStart = frameStart;
      const rawEnd = frameEnd;
      const rawPeak = peakFrame;
      const span = Math.max(0, rawEnd - rawStart);
      const peakSpan = Math.max(0, rawPeak - rawStart);
      if (expandForTiming) {
        const effBound = rawStart + timeOffset + span / timeScale + timingPad;
        frameCount = Math.max(frameCount, Math.round(effBound));
      }
      if (n.type !== "emitter") {
        frameStart = Math.max(0, Math.round(rawStart + timeOffset));
        frameEnd = Math.max(frameStart, Math.round(rawStart + timeOffset + span / timeScale));
        peakFrame = Math.max(frameStart, Math.min(frameEnd, Math.round(rawStart + timeOffset + peakSpan / timeScale)));
      } else {
        peakFrame = Math.round(timeOffset + peakSpan / timeScale);
      }
    }

    const meshMode = inferConcreteMeshMode(n.type, d, shaderParams.meshMode, anchorType, registry);
    maxRadiusBlocks = Math.max(maxRadiusBlocks, shaderParams.scaleBlocks * 1.45);

    layers.push({
      id: n.id,
      kind: n.type === "curve" ? "ribbon" : n.type,
      name: d.name || n.type,
      seed: safeNum(d.seed, 101) || 101,
      textureId,
      palette,
      element: elemDef ? {
        id: elemDef.id,
        name: elemDef.name,
        rise: safeNum(elemDef.motion?.rise, 0),
        jitter: safeNum(elemDef.motion?.jitter, 0.5),
        breakup: safeNum(elemDef.motion?.breakup, 0.35),
        hollowCore: Boolean(elemDef.motion?.hollowCore),
        rgb: (elemDef.palette || []).map(x => normRgb(hexToRgb(x)))
      } : null,
      traits,
      traitList,
      mcShader: {
        id: shaderDef.id,
        name: shaderDef.name,
        shaderKind: shaderDef.shaderKind,
        blendMode: shaderDef.blendMode,
        params: shaderParams
      },
      meshMode,
      frameStart,
      frameEnd,
      peakFrame,
      timeOffset,
      timeScale,
      seamlessLoop,
      data: d
    });
  }

  // @section compile_mc3d_scene:finalize_timing | 归一化总帧数上限与循环图层峰值帧
  if (Array.isArray(renderRes?.frames) && renderRes.frames.length > 0) {
    frameCount = Math.max(1, Math.round(renderRes.frames.length));
  } else {
    frameCount = Math.round(clamp(frameCount, 1, 240));
  }
  for (const l of layers) {
    if (l.seamlessLoop) {
      l.frameStart = 0;
      l.frameEnd = Math.max(0, frameCount - 1);
      l.peakFrame = ((Math.round(safeNum(l.peakFrame, 0)) % frameCount) + frameCount) % frameCount;
    } else if (l.kind === "emitter") {
      l.frameStart = 0;
      l.frameEnd = Math.max(0, frameCount - 1);
      if (l.timeOffset !== 0 || l.timeScale !== 1) {
        l.peakFrame = ((Math.round(safeNum(l.peakFrame, 0)) % frameCount) + frameCount) % frameCount;
      } else {
        l.peakFrame = Math.floor(frameCount * 0.5);
      }
    }
  }
  const durationSec = +(frameCount / fps).toFixed(4);
  const postfx = extractPostFxConfig(nodes, registry, hasInk);

  // Pick dominant palette & center/peak times for lighting and post-fx
  const primaryLayer = layers[0] || null;
  const primaryPalette = primaryLayer
    ? primaryLayer.palette
    : resolvePaletteObj(null, null, fileObj?.elements, registry, resolvedCustomMap);
  const peakFrames = [...new Set(layers.map(l => Math.round(clamp(safeNum(l.peakFrame, 0), 0, frameCount - 1))))];
  if (Array.isArray(renderRes?.telemetry)) {
    for (const t of renderRes.telemetry) {
      if ((t?.impact || 0) >= 0.72 && Number.isFinite(t.frame)) {
        peakFrames.push(Math.round(clamp(t.frame, 0, frameCount - 1)));
      }
    }
  }
  const uniquePeakFrames = [...new Set(peakFrames)].sort((a, b) => a - b);
  const peakTimes = uniquePeakFrames.map(f => +((f / fps)).toFixed(4));

  return {
    id: fileObj?.id || "vfx_mc3d",
    name: fileObj?.name || "未命名特效",
    pipeline: fileObj?.pipeline || "pixel",
    anchorType,
    anchorScale,
    fps,
    frameCount,
    durationSec,
    palette: primaryPalette,
    layers,
    postfx,
    peakFrames: uniquePeakFrames,
    peakTimes,
    boundsBlocks: {
      width: Math.ceil(Math.max(6, maxRadiusBlocks * 2.2)),
      height: Math.ceil(Math.max(6, maxRadiusBlocks * 2.0)),
      radius: +maxRadiusBlocks.toFixed(2)
    }
  };
}
