/**
 * Unified Multi-Layer VFX Pipeline (UKL-Optimized)
 * - Hoists Bézier ribbon construction and layer palettes outside the frame loop
 * - Reuses pooled scratch IndexSurfaces (zero per-clip alloc)
 * - Lazy distance-field & field-mask computation (skips unneeded chamfer/edgePoints/hotPoints)
 * - Direct-blend multi-layer compositing (`composeSurfaceOver`, zero scratch RGBA buffers)
 * - Exact stateful warmup shortcuts for `renderClipFrame()` and `renderClipFrames()`
 * - Optional per-layer LRU frame cache (changing Layer A skips re-baking Layer B/C)
 */
import { IndexSurface } from "./index-surface.js";
import { ArcCurve } from "./bezier.js";
import { buildRibbon, edgesAt, rasterizeRibbon } from "./ribbon.js";
import { evalProjectilePoint, PROJECTILE_DEFAULTS, renderProjectileFrame } from "./projectile.js";
import { BEAM_DEFAULTS, renderBeamFrame } from "./beam.js";
import { renderEmitterFrame } from "./emitter.js";
import { isCustomShapeFrameActive, renderCustomShapeFrame } from "./custom-shape.js";
import { blendRgba, composeSurface, composeSurfaceOver } from "./compositor.js";
import { derivePaletteColors, hexListToRgb } from "./palette-derive.js";
import { clamp, easeOutCubic, easeInOutCubic, mulberry32 } from "./math.js";

export const TRAIT_STAGES = ["trail", "surface", "deform", "overlay"];
export const DEFAULT_TEXTURE = "crescent_blade";
export const WHITE_BOX_PALETTE = "mono";

const NEEDS_FIELDS_TRAITS = new Set([
  "edge_crackle", "fbm_erosion", "cross_flare",
  "speed_lines", "gravity_pull", "runic_orbit"
]);
const STATEFUL_TRAITS = new Set(["afterimage", "shock_rings"]);
const NO_DIST_ELEMENTS = new Set([
  "ice", "thunder", "venom", "void", "holy",
  "wind", "water", "earth", "blood", "arcane"
]);
const READS_GEOM_TRAITS = new Set(["edge_crackle", "cross_flare", "shock_rings"]);
const FALLBACK_MONO_RGB = [[13, 15, 20], [42, 47, 58], [74, 82, 98], [115, 125, 144], [163, 172, 189], [212, 217, 227], [255, 255, 255]];
const isCubicPoints = pts => Array.isArray(pts) && pts.length === 4 && pts.every(p => Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]));

// Reusable pooled surfaces keyed by `${W}x${H}` with re-entrancy guard
const _surfPool = new Map();
let _poolInUse = false;

// Reusable scratch RGBA buffers for custom blend modes / opacity with re-entrancy guard
const _blendScratchPool = new Map();
let _blendScratchInUse = false;

// Browser-safe optional parallel render hooks (registered by Node worker backend)
let _parallelClipRenderer = null;
let _parallelFramesRenderer = null;

// @section set_parallel_clip_renderer | 注册或清除全片同步并行渲染钩子
export function setParallelClipRenderer(fn) {
  _parallelClipRenderer = typeof fn === "function" ? fn : null;
}

// @section set_parallel_frames_renderer | 注册或清除稀疏帧子集并行渲染钩子
export function setParallelFramesRenderer(fn) {
  _parallelFramesRenderer = typeof fn === "function" ? fn : null;
}

// @section acquire_surfaces | 获取或创建复用的索引画布对
function acquireSurfaces(W, H) {
  if (_poolInUse) return { surf: new IndexSurface(W, H), tmpSurf: new IndexSurface(W, H), pooled: false };
  _poolInUse = true;
  const key = `${W}x${H}`;
  let pair = _surfPool.get(key);
  if (!pair) {
    pair = { surf: new IndexSurface(W, H), tmpSurf: new IndexSurface(W, H), pooled: true };
    if (_surfPool.size > 4) _surfPool.clear();
    _surfPool.set(key, pair);
  }
  return pair;
}

// @section release_surfaces | 释放画布池占用标记
function releaseSurfaces(pair) {
  if (pair.pooled) _poolInUse = false;
}

// @section acquire_blend_scratch | 获取可重入保护的自定义融合临时 RGBA 缓冲
function acquireBlendScratch(byteLen, needBack) {
  if (_blendScratchInUse) {
    return {
      front: new Uint8ClampedArray(byteLen),
      back: needBack ? new Uint8ClampedArray(byteLen) : null,
      pooled: false
    };
  }
  _blendScratchInUse = true;
  let entry = _blendScratchPool.get(byteLen);
  if (!entry) {
    entry = {
      front: new Uint8ClampedArray(byteLen),
      back: new Uint8ClampedArray(byteLen),
      pooled: true
    };
    if (_blendScratchPool.size > 4) _blendScratchPool.clear();
    _blendScratchPool.set(byteLen, entry);
  }
  entry.front.fill(0);
  if (needBack) entry.back.fill(0);
  return entry;
}

// @section release_blend_scratch | 释放自定义融合临时 RGBA 缓冲占用标记
function releaseBlendScratch(entry) {
  if (entry.pooled) _blendScratchInUse = false;
}

// @section apply_palette_derive | 按非默认派生参数一次性转换七阶 RGB 色板
function applyPaletteDerive(baseRgb, deriveOpts) {
  if (!deriveOpts || typeof deriveOpts !== "object" || Array.isArray(deriveOpts)) return baseRgb;
  const hasChange = Boolean(
    deriveOpts.preset
    || (Number.isFinite(deriveOpts.hueShift) && deriveOpts.hueShift !== 0)
    || (Number.isFinite(deriveOpts.saturation) && deriveOpts.saturation !== 1)
    || (Number.isFinite(deriveOpts.satScale) && deriveOpts.satScale !== 1)
    || (Number.isFinite(deriveOpts.temperature) && deriveOpts.temperature !== 0)
    || (Number.isFinite(deriveOpts.contrast) && deriveOpts.contrast !== 1)
    || (Number.isFinite(deriveOpts.lightShift) && deriveOpts.lightShift !== 0)
    || deriveOpts.invert === true
    || deriveOpts.monotonic === false
  );
  if (!hasChange) return baseRgb;
  return hexListToRgb(derivePaletteColors(baseRgb, deriveOpts));
}

// @section resolve_layer_palette | 解析图层生效色板并按需应用派生变换
export function resolveLayerPalette(layer, registry) {
  const p = layer.paletteId ? registry.get("palette", layer.paletteId) : null;
  const baseRgb = p?.rgb || registry.get("palette", WHITE_BOX_PALETTE)?.rgb || FALLBACK_MONO_RGB;
  const canon = raw => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const out = { ...raw };
    if (out.saturation === undefined && out.satScale !== undefined) out.saturation = out.satScale;
    delete out.satScale;
    return out;
  };
  const cPal = canon(p?.derive);
  const cLayer = canon(layer.paletteTransform);
  const mergedDerive = (cPal && cLayer) ? { ...cPal, ...cLayer } : (cLayer || cPal || null);
  return applyPaletteDerive(baseRgb, mergedDerive);
}

// @section layer_life | 计算曲线图层当前帧生命进度
export function layerLife(layer, frame) {
  const n = Math.max(1, layer.frameEnd - layer.frameStart + 1);
  const i = frame - layer.frameStart;
  return {
    life: (i + 0.55) / n,
    revealFrac: clamp((layer.peakFrame - layer.frameStart + 0.55) / n, 0.08, 0.95)
  };
}

// @section sorted_trait_slots | 按管线阶段排序特性槽位
export function sortedTraitSlots(layer, registry) {
  return (layer.traits || [])
    .map(slot => ({ slot, def: registry.get("trait", slot.traitId) }))
    .filter(x => x.def)
    .sort((a, b) => TRAIT_STAGES.indexOf(a.def.stage) - TRAIT_STAGES.indexOf(b.def.stage));
}

// @section trait_params | 合并特性默认参数与实例覆盖参数
export function traitParams(def, slot) {
  const out = {};
  for (const [k, spec] of Object.entries(def?.params || {})) out[k] = slot?.params?.[k] ?? spec?.value;
  return out;
}

// @section composite_surface_to_output | 按图层融合模式与不透明度将白模合成到输出缓冲
function compositeSurfaceToOutput(surf, palettes, outFront, outBack, blendOverMode, blend, opacity) {
  if (blend === "over" && opacity >= 1) {
    return blendOverMode
      ? composeSurfaceOver(surf, palettes, outFront, outBack, 0.85)
      : composeSurface(surf, palettes, outFront, outBack, 0.85);
  }
  const scratch = acquireBlendScratch(outFront.length, Boolean(outBack));
  try {
    const wroteBack = composeSurface(surf, palettes, scratch.front, outBack ? scratch.back : null, 0.85);
    blendRgba(outFront, scratch.front, blend, opacity);
    if (outBack && (wroteBack || blend === "mask")) {
      blendRgba(outBack, scratch.back, blend, opacity);
    }
    return wroteBack;
  } finally {
    releaseBlendScratch(scratch);
  }
}

// @section normalize_layer_transform | 提取规范化的图层空间对称变换配置
function normalizeLayerTransform(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const mirrorX = raw.mirrorX === true;
  const mirrorY = raw.mirrorY === true;
  const rawFolds = Number.isFinite(raw.radialSymmetry) ? Math.round(raw.radialSymmetry) : 1;
  const radialSymmetry = rawFolds > 1 ? Math.min(16, rawFolds) : 1;
  if (!mirrorX && !mirrorY && radialSymmetry <= 1) return null;
  return { mirrorX, mirrorY, radialSymmetry };
}

// @section prepare_layer | 预解析图层资产、色板槽、曲线几何与场依赖标记
export function prepareLayer(layer, registry) {
  const basePal = resolveLayerPalette(layer, registry);
  const baseElement = layer.elementId ? registry.get("element", layer.elementId) : null;
  const rawBaseElPal = layer.elementPaletteId ? registry.get("palette", layer.elementPaletteId) : null;
  const baseElementPal = rawBaseElPal?.rgb
    ? applyPaletteDerive(rawBaseElPal.rgb, layer.elementPaletteDerive || rawBaseElPal.derive)
    : null;
  const palettes = [basePal];
  let baseElTint = 0;
  if (baseElement && baseElementPal) {
    baseElTint = palettes.length;
    palettes.push(baseElementPal);
  }
  const sorted = sortedTraitSlots(layer, registry);
  const anyTraitNeedsDistElem = sorted.some(({ slot }) => {
    const el = slot.elementId ? registry.get("element", slot.elementId) : baseElement;
    const baseElId = el ? (el.baseElementId || el.id) : null;
    return Boolean(el && (!NO_DIST_ELEMENTS.has(baseElId) || el.aiGenerated));
  });
  const baseElId = baseElement ? (baseElement.baseElementId || baseElement.id) : null;
  const baseNeedsDist = Boolean(
    baseElement && (!NO_DIST_ELEMENTS.has(baseElId) || baseElement.aiGenerated || anyTraitNeedsDistElem)
  );
  const baseFieldsMask = baseElement ? (baseElement.aiGenerated ? 3 : 1) : 3;

  const traits = sorted.map(({ slot, def }, idx) => {
    const bound = slot.elementId ? registry.get("element", slot.elementId) : null;
    const effElem = bound || baseElement;
    const effElemBaseId = effElem ? (effElem.baseElementId || effElem.id) : null;
    const rawBoundPal = slot.paletteId ? registry.get("palette", slot.paletteId) : null;
    const boundPal = rawBoundPal?.rgb
      ? applyPaletteDerive(rawBoundPal.rgb, slot.paletteDerive || rawBoundPal.derive)
      : null;
    let tintSlot = 0;
    if (boundPal) {
      tintSlot = palettes.length;
      palettes.push(boundPal);
    }
    const baseId = def.baseTraitId || def.id;
    const isFbmErosion = baseId === "fbm_erosion" && !def.aiGenerated;
    const isCrossFlare = baseId === "cross_flare" && !def.aiGenerated;
    let needsFields = NEEDS_FIELDS_TRAITS.has(baseId) || Boolean(def.needsFields) || Boolean(def.aiGenerated);
    let needsDist = def.needsDist === false ? false : true;
    let fieldsMask = 3;
    if (isFbmErosion) {
      // fbm_erosion does not read surf.edgeDist/edgePoints/hotPoints itself;
      // only preserve computeFields if a later trait could read them without refreshing
      let laterReads = false;
      let laterMask = 0;
      for (let j = idx + 1; j < sorted.length; j++) {
        const nid = sorted[j].def.baseTraitId || sorted[j].def.id;
        if (NEEDS_FIELDS_TRAITS.has(nid) || sorted[j].def.needsFields || sorted[j].def.aiGenerated) break;
        if (READS_GEOM_TRAITS.has(nid)) {
          laterReads = true;
          if (nid === "cross_flare") laterMask |= 2;
          else if (nid === "edge_crackle") laterMask |= 1;
        }
      }
      needsFields = laterReads;
      needsDist = false;
      fieldsMask = laterMask;
    } else if (isCrossFlare) {
      // cross_flare only reads surf.hotPoints; skip chamfer distance transform & edgePoints
      needsFields = true;
      needsDist = false;
      fieldsMask = 2;
    } else if (baseId === "edge_crackle" && !def.aiGenerated) {
      needsDist = Boolean(effElem && (!NO_DIST_ELEMENTS.has(effElemBaseId) || effElem.aiGenerated));
      fieldsMask = 1;
    }
    return {
      slot,
      def,
      params: traitParams(def, slot),
      bound,
      boundPal,
      tintSlot,
      needsFields,
      needsDist,
      fieldsMask
    };
  });

  const kind = layer.kind || "ribbon";
  const isBody = kind === "body";
  const isRibbon = kind === "ribbon" || kind === "curve";
  const body = isBody ? registry.get("body", layer.bodyId) : null;
  const tex = isRibbon
    ? (registry.get("texture", layer.textureId) || registry.get("texture", DEFAULT_TEXTURE))
    : ((kind === "projectile" || kind === "beam") && layer.textureId ? registry.get("texture", layer.textureId) : null);
  const ribbon = isRibbon ? buildRibbon(layer.geometry) : null;
  const motionObj = layer.motion || layer.projectile?.motion || layer.emitter?.motion || null;
  const motionCurve = (motionObj && isCubicPoints(motionObj.points) && (motionObj.enabled || layer.projectile?.path === "curve"))
    ? new ArcCurve(motionObj.points)
    : null;

  let hasAiTrait = false;
  let hasCustomStateful = false;
  let hasAfterimage = false;
  let hasShockRings = false;
  let warmupFrames = 0;
  let afterimageIdx = -1;
  let lastShockRingsIdx = -1;
  for (let i = 0; i < traits.length; i++) {
    const t = traits[i];
    const baseId = t.def.baseTraitId || t.def.id;
    if (t.def.aiGenerated) hasAiTrait = true;
    if (t.def.stateful === true && baseId !== "afterimage" && baseId !== "shock_rings") {
      hasCustomStateful = true;
    }
    if (baseId === "afterimage") {
      hasAfterimage = true;
      afterimageIdx = i;
      warmupFrames += Math.max(1, Math.round(t.params.ghosts ?? 4));
    }
    if (baseId === "shock_rings") {
      hasShockRings = true;
      lastShockRingsIdx = i;
    }
  }
  let shockRingsNeedsFields = Boolean(baseElement);
  if (!shockRingsNeedsFields && lastShockRingsIdx > 0) {
    for (let i = 0; i < lastShockRingsIdx; i++) {
      if (traits[i].needsFields) { shockRingsNeedsFields = true; break; }
    }
  }
  const warmupFromStart = hasShockRings || hasAiTrait || hasCustomStateful;
  const hasStateful = warmupFromStart || warmupFrames > 0 || traits.some(t => STATEFUL_TRAITS.has(t.def.baseTraitId || t.def.id) || t.def.stateful === true);
  const shockRingsOnlyWarmup = !hasAiTrait && !hasCustomStateful && !hasAfterimage && hasShockRings;
  const afterimageOnlyWarmup = !hasAiTrait && !hasCustomStateful && !hasShockRings && hasAfterimage;

  const transform = normalizeLayerTransform(layer.transform);
  const blend = (layer.blend === "max" || layer.blend === "add" || layer.blend === "subtract" || layer.blend === "mask")
    ? layer.blend
    : "over";
  const opacity = Number.isFinite(layer.opacity) ? clamp(layer.opacity, 0, 1) : 1;
  const timeOffset = Number.isFinite(layer.timeOffset) ? clamp(layer.timeOffset, -240, 240) : 0;
  const timeScale = Number.isFinite(layer.timeScale) && layer.timeScale > 0 ? clamp(layer.timeScale, 0.1, 8) : 1;
  const seamlessLoop = layer.seamlessLoop === true;
  const hasTimingRemap = timeOffset !== 0 || timeScale !== 1 || seamlessLoop;

  return {
    layer, kind, isBody, isRibbon, body, tex, ribbon, motionObj, motionCurve,
    basePal, palettes, baseElTint, baseElement, baseElementPal, baseNeedsDist, baseFieldsMask,
    traits, hasStateful, warmupFromStart, warmupFrames,
    shockRingsOnlyWarmup, shockRingsNeedsFields, afterimageOnlyWarmup, afterimageIdx,
    transform, blend, opacity, timeOffset, timeScale, seamlessLoop, hasTimingRemap
  };
}

// @section apply_motion_easing | 计算运动曲线缓动进度
function applyMotionEasing(u, easing) {
  const t = clamp(u, 0, 1);
  if (easing === "accel") return t * t;
  if (easing === "easeOut") return easeOutCubic(t);
  if (easing === "easeInOut") return easeInOutCubic(t);
  return t;
}

// @section get_raw_layer_start | 获取图层未偏移前的原始起始帧号
function getRawLayerStart(prep) {
  const layer = prep?.layer || prep;
  const kind = prep?.kind || layer?.kind || "ribbon";
  if (kind === "custom_shape") {
    const curves = layer.curves || layer.customShape?.curves || [];
    let minS = Infinity;
    for (let i = 0; i < curves.length; i++) {
      const c = curves[i];
      if (!c || typeof c !== "object") continue;
      const fs = Number.isFinite(c.frameStart) ? Math.floor(c.frameStart) : 0;
      if (fs < minS) minS = fs;
    }
    return Number.isFinite(minS) ? Math.max(0, minS) : 0;
  }
  if (kind === "emitter") return 0;
  if (kind === "projectile") {
    const pSrc = layer.projectile || layer;
    const fs = pSrc.frameStart;
    return Math.max(0, Number.isFinite(fs) ? Math.floor(fs) : PROJECTILE_DEFAULTS.frameStart);
  }
  if (kind === "beam") {
    const bSrc = layer.beam || layer;
    const fs = bSrc.frameStart;
    return Math.max(0, Number.isFinite(fs) ? Math.floor(fs) : BEAM_DEFAULTS.frameStart);
  }
  return Math.max(0, Number.isFinite(layer.frameStart) ? Math.floor(layer.frameStart) : 0);
}

// @section remap_layer_frame | 计算时间偏移、速率缩放与无缝循环双相映射帧
export function remapLayerFrame(prep, f, frameCount = 20) {
  const layer = prep?.layer || prep;
  const hasTiming = prep?.hasTimingRemap !== undefined
    ? prep.hasTimingRemap
    : Boolean(
      (Number.isFinite(layer?.timeOffset) && layer.timeOffset !== 0)
      || (Number.isFinite(layer?.timeScale) && layer.timeScale !== 1)
      || layer?.seamlessLoop === true
    );
  if (!hasTiming) {
    return { frame: f, secondaryFrame: null, wrapped: false };
  }
  const timeOffset = prep?.timeOffset !== undefined
    ? prep.timeOffset
    : (Number.isFinite(layer?.timeOffset) ? clamp(layer.timeOffset, -240, 240) : 0);
  const timeScale = prep?.timeScale !== undefined
    ? prep.timeScale
    : (Number.isFinite(layer?.timeScale) && layer.timeScale > 0 ? clamp(layer.timeScale, 0.1, 8) : 1);
  const seamlessLoop = prep?.seamlessLoop !== undefined ? prep.seamlessLoop : (layer?.seamlessLoop === true);
  const baseStart = getRawLayerStart(prep);
  const mapped = baseStart + (f - (baseStart + timeOffset)) * timeScale;
  if (!seamlessLoop) {
    return { frame: mapped, secondaryFrame: null, wrapped: false };
  }
  const N = Math.max(1, Number.isFinite(frameCount) ? Math.round(frameCount) : 20);
  const fA = ((mapped % N) + N) % N;
  const kind = prep?.kind || layer?.kind || "ribbon";
  if (kind === "emitter" || N < 4) {
    return { frame: fA, secondaryFrame: null, wrapped: true };
  }
  const fB = (fA + N * 0.5) % N;
  return { frame: fA, secondaryFrame: fB, wrapped: true };
}

// @section compute_layer_start | 计算图层的起始活跃帧号（含时间映射修正）
export function computeLayerStart(prep, frameCount) {
  if (prep.seamlessLoop) return 0;
  const rawStart = getRawLayerStart(prep);
  if (prep.timeOffset) {
    return Math.max(0, Math.floor(rawStart + prep.timeOffset));
  }
  return rawStart;
}

// @section is_raw_layer_frame_active | 纯算术判断局部帧号下非主体图层是否活跃
function isRawLayerFrameActive(prep, fLocal, registry) {
  const { layer, kind, tex } = prep;
  if (kind === "custom_shape") {
    return isCustomShapeFrameActive(layer, registry, fLocal);
  }
  if (kind === "projectile") {
    const pSrc = layer.projectile || layer;
    const fS = pSrc.frameStart ?? PROJECTILE_DEFAULTS.frameStart;
    const fE = Math.max(fS + 1, pSrc.frameEnd ?? PROJECTILE_DEFAULTS.frameEnd);
    return fLocal >= fS && fLocal <= fE;
  }
  if (kind === "beam") {
    const bSrc = layer.beam || layer;
    const fS = bSrc.frameStart ?? BEAM_DEFAULTS.frameStart;
    const cF = Math.max(0, bSrc.chargeFrames ?? BEAM_DEFAULTS.chargeFrames);
    const hF = Math.max(1, bSrc.holdFrames ?? BEAM_DEFAULTS.holdFrames);
    const fdF = Math.max(1, bSrc.fadeFrames ?? BEAM_DEFAULTS.fadeFrames);
    const localF = fLocal - fS;
    return localF >= 0 && localF < cF + hF + fdF;
  }
  if (kind === "emitter") return true;
  if (fLocal < layer.frameStart || fLocal > layer.frameEnd) return false;
  const ll = layerLife(layer, fLocal);
  const tl = tex.timeline(ll.life, ll.revealFrac);
  return tl.head - tl.tail >= 0.004;
}

// @section is_layer_frame_active | 纯算术判断非主体图层在指定剪辑帧是否活跃
function isLayerFrameActive(prep, f, registry, frameCount) {
  const map = remapLayerFrame(prep, f, frameCount);
  if (isRawLayerFrameActive(prep, map.frame, registry)) return true;
  if (map.secondaryFrame !== null && isRawLayerFrameActive(prep, map.secondaryFrame, registry)) return true;
  return false;
}

// @section compute_warmup_start | 计算单帧渲染所需的精确热身起始帧
export function computeWarmupStart(prep, fTarget, registry, frameCount) {
  const layerStart = computeLayerStart(prep, frameCount);
  if (prep.warmupFromStart) return layerStart;
  if (prep.afterimageOnlyWarmup) {
    if (prep.isBody) return layerStart;
    if (prep.kind === "emitter") return Math.max(0, fTarget - prep.warmupFrames);
    let activeNeeded = prep.warmupFrames;
    for (let f = fTarget - 1; f >= layerStart; f--) {
      if (isLayerFrameActive(prep, f, registry, frameCount)) {
        activeNeeded--;
        if (activeNeeded <= 0) return f;
      }
    }
    return layerStart;
  }
  return Math.max(layerStart, fTarget - Math.max(3, prep.warmupFrames));
}

// @section save_loop_snapshot | 暂存双相无缝循环首相位像素与辅助通道
function saveLoopSnapshot(surf) {
  const n = surf.w * surf.h;
  if (!surf._loopLevel || surf._loopLevel.length !== n) {
    surf._loopLevel = new Uint8Array(n);
    surf._loopTint = new Uint8Array(n);
    surf._loopZone = new Uint8Array(n);
    surf._loopFlowX = new Float32Array(n);
    surf._loopFlowY = new Float32Array(n);
    surf._loopLight = new Float32Array(n);
    surf._loopLightTint = new Uint8Array(n);
  }
  surf._loopLevel.set(surf.level);
  surf._loopTint.set(surf.tint);
  surf._loopZone.set(surf.zone);
  const fMinY = surf._fMinY, fMaxY = surf._fMaxY;
  if (fMaxY >= fMinY) {
    const s = fMinY * surf.w, e = (fMaxY + 1) * surf.w;
    surf._loopFlowX.set(surf.flowX.subarray(s, e), s);
    surf._loopFlowY.set(surf.flowY.subarray(s, e), s);
  }
  const lMinY = surf._lMinY, lMaxY = surf._lMaxY;
  if (lMaxY >= lMinY) {
    const s = lMinY * surf.w, e = (lMaxY + 1) * surf.w;
    surf._loopLight.set(surf.light.subarray(s, e), s);
    surf._loopLightTint.set(surf.lightTint.subarray(s, e), s);
  }
  return { fMinY, fMaxY, lMinY, lMaxY };
}

// @section restore_or_merge_loop_snapshot | 恢复或叠加双相循环首相位像素与光晕场
function restoreOrMergeLoopSnapshot(surf, snapMeta, mergeMode) {
  const { w, h, level, tint, zone, flowX, flowY, light, lightTint } = surf;
  const sLevel = surf._loopLevel;
  const sTint = surf._loopTint;
  const sZone = surf._loopZone;
  const sFlowX = surf._loopFlowX;
  const sFlowY = surf._loopFlowY;
  const sLight = surf._loopLight;
  const sLightTint = surf._loopLightTint;
  const hasF = snapMeta.fMaxY >= snapMeta.fMinY;
  const hasL = snapMeta.lMaxY >= snapMeta.lMinY;

  if (!mergeMode) {
    level.set(sLevel);
    tint.set(sTint);
    zone.set(sZone);
    if (hasF) {
      const s = snapMeta.fMinY * w, e = (snapMeta.fMaxY + 1) * w;
      flowX.set(sFlowX.subarray(s, e), s);
      flowY.set(sFlowY.subarray(s, e), s);
      surf._fMinY = snapMeta.fMinY;
      surf._fMaxY = snapMeta.fMaxY;
    }
    if (hasL) {
      const s = snapMeta.lMinY * w, e = (snapMeta.lMaxY + 1) * w;
      light.set(sLight.subarray(s, e), s);
      lightTint.set(sLightTint.subarray(s, e), s);
      surf._lMinY = snapMeta.lMinY;
      surf._lMaxY = snapMeta.lMaxY;
    }
    return;
  }

  for (let y = 0; y < h; y++) {
    const row = y * w;
    const rowHasF = hasF && y >= snapMeta.fMinY && y <= snapMeta.fMaxY;
    const rowHasL = hasL && y >= snapMeta.lMinY && y <= snapMeta.lMaxY;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      const slv = sLevel[i];
      if (slv > level[i]) {
        level[i] = slv;
        tint[i] = sTint[i];
        zone[i] = sZone[i];
        if (rowHasF) {
          const fx = sFlowX[i], fy = sFlowY[i];
          if (fx || fy) {
            flowX[i] = fx;
            flowY[i] = fy;
            if (y < surf._fMinY) surf._fMinY = y;
            if (y > surf._fMaxY) surf._fMaxY = y;
          }
        }
      }
      if (rowHasL) {
        const sli = sLight[i];
        if (sli > 0) {
          const curL = light[i];
          if (sli > curL * 0.5) lightTint[i] = sLightTint[i];
          light[i] = curL + sli;
          if (y < surf._lMinY) surf._lMinY = y;
          if (y > surf._lMaxY) surf._lMaxY = y;
        }
      }
    }
  }
}

// @section render_base_shape_single | 按局部帧号渲染单相位图层基础形体
function renderBaseShapeSingle(prep, f, project, surf, tmpSurf, registry) {
  const { layer, kind, isBody, body, tex, ribbon, motionObj, motionCurve } = prep;
  const { width: W, height: H } = project.stage;
  const fps = project.clip.fps || 24;
  let tele = null;
  let impact = 0;
  let life = 0;

  if (kind === "custom_shape") {
    const curves = layer.curves || layer.customShape?.curves || [];
    if (!curves.length) return null;
    surf.clear();
    tele = renderCustomShapeFrame(surf, layer, registry, f);
    if (!tele) return null;
    life = clamp(f / Math.max(1, project.clip.frameCount - 1));
    impact = tele.impact || 0;
  } else if (kind === "projectile") {
    const pSrc = layer.projectile || layer;
    const fS = pSrc.frameStart ?? 1;
    const fE = Math.max(fS + 1, pSrc.frameEnd ?? 15);
    if (f < fS || f > fE) return null;
    surf.clear();
    tele = renderProjectileFrame(surf, layer, tex, f, motionCurve);
    if (!tele) return null;
    life = clamp((f - fS) / Math.max(1, fE - fS));
    impact = tele.impact || 0;
  } else if (kind === "beam") {
    const bSrc = layer.beam || layer;
    const fS = bSrc.frameStart ?? 1;
    const cF = Math.max(0, bSrc.chargeFrames ?? 4);
    const hF = Math.max(1, bSrc.holdFrames ?? 8);
    const fdF = Math.max(1, bSrc.fadeFrames ?? 5);
    const fBeam = Number.isInteger(f) ? f : Math.floor(f);
    const localF = fBeam - fS;
    if (localF < 0 || localF >= cF + hF + fdF) return null;
    surf.clear();
    tele = renderBeamFrame(surf, layer, tex, fBeam);
    if (!tele) return null;
    const tot = Math.max(1, cF + hF + fdF);
    life = clamp((fBeam - fS) / tot);
    impact = tele.impact || 0;
  } else if (kind === "emitter") {
    surf.clear();
    tele = renderEmitterFrame(surf, layer, f, project.clip.frameCount, motionCurve);
    if (!tele) return null;
    const span = Math.max(1, project.clip.frameCount);
    life = (((f % span) + span) % span) / span;
    impact = tele.impact || 0;
  } else if (isBody) {
    if (!body) return null;
    const localT = (f - (layer.frameStart || 0)) / fps;
    if (localT < 0 || localT > body.durationSec) return null;
    life = clamp(localT / Math.max(0.01, body.durationSec));
    let ox = layer.offsetX || 0;
    let oy = layer.offsetY || 0;
    if (motionCurve && motionObj?.enabled) {
      const mu = applyMotionEasing(life, motionObj.easing);
      const mp = motionCurve.at(mu);
      ox += mp.x - W * 0.5;
      oy += mp.y - H * 0.5;
    }
    const sc = clamp(layer.scale ?? 1, 0.25, 2.5);
    surf.clear();
    if (ox === 0 && oy === 0 && Math.abs(sc - 1) < 0.01) {
      tele = body.draw(surf, localT) || null;
    } else {
      tmpSurf.clear();
      tele = body.draw(tmpSurf, localT) || null;
      if (tele) {
        const cx = W * 0.5, cy = H * 0.5;
        const inv = 1 / sc;
        const tLevel = tmpSurf.level, tFlowX = tmpSurf.flowX, tFlowY = tmpSurf.flowY, tZone = tmpSurf.zone, tLight = tmpSurf.light, tLightTint = tmpSurf.lightTint;
        const dLevel = surf.level, dTint = surf.tint, dZone = surf.zone, dFlowX = surf.flowX, dFlowY = surf.flowY, dLight = surf.light, dLightTint = surf.lightTint;
        const activeTint = surf.activeTint;
        const tb = tmpSurf.scanBounds();
        const hasLv = tb.minX <= tb.maxX;
        const hasLt = tmpSurf._lMaxY >= tmpSurf._lMinY;
        if (hasLv || hasLt) {
          let syMin = hasLv ? tb.minY : H;
          let syMax = hasLv ? tb.maxY : -1;
          if (hasLt) {
            if (tmpSurf._lMinY < syMin) syMin = tmpSurf._lMinY;
            if (tmpSurf._lMaxY > syMax) syMax = tmpSurf._lMaxY;
          }
          const dy0 = Math.max(1, Math.floor((syMin - cy) * sc + cy + oy) - 1);
          const dy1 = Math.min(H - 2, Math.ceil((syMax - cy) * sc + cy + oy) + 1);
          const rx0 = hasLt ? 1 : Math.max(1, Math.floor((tb.minX - cx) * sc + cx + ox) - 1);
          const rx1 = hasLt ? (W - 2) : Math.min(W - 2, Math.ceil((tb.maxX - cx) * sc + cx + ox) + 1);
          let fMinY = H, fMaxY = -1;
          let lMinY = H, lMaxY = -1;
          for (let y = dy0; y <= dy1; y++) {
            const sy = Math.round((y - cy - oy) * inv + cy);
            if (sy < 1 || sy >= H - 1) continue;
            const rowHasLv = hasLv && sy >= tb.minY && sy <= tb.maxY;
            const rowHasLt = hasLt && sy >= tmpSurf._lMinY && sy <= tmpSurf._lMaxY;
            if (!rowHasLv && !rowHasLt) continue;
            const sRow = sy * W, dRow = y * W;
            const xStart = rowHasLt ? 1 : rx0;
            const xEnd = rowHasLt ? (W - 2) : rx1;
            for (let x = xStart; x <= xEnd; x++) {
              const sx = Math.round((x - cx - ox) * inv + cx);
              if (sx < 1 || sx >= W - 1) continue;
              const si = sRow + sx;
              const lv = rowHasLv ? tLevel[si] : 0;
              const di = dRow + x;
              if (lv > 0) {
                const ilv = lv > 6 ? 6 : lv;
                if (ilv > dLevel[di]) {
                  dLevel[di] = ilv;
                  dTint[di] = activeTint;
                  dZone[di] = tZone[si];
                  const fx = tFlowX[si], fy = tFlowY[si];
                  if (fx || fy) {
                    dFlowX[di] = fx;
                    dFlowY[di] = fy;
                    if (y < fMinY) fMinY = y;
                    if (y > fMaxY) fMaxY = y;
                  }
                }
              }
              if (rowHasLt && tLight[si] > 0.05) {
                if (tLight[si] > dLight[di] * 0.5) dLightTint[di] = tLightTint[si];
                dLight[di] += tLight[si];
                if (y < lMinY) lMinY = y;
                if (y > lMaxY) lMaxY = y;
              }
            }
          }
          if (fMinY < surf._fMinY) surf._fMinY = fMinY;
          if (fMaxY > surf._fMaxY) surf._fMaxY = fMaxY;
          if (lMinY < surf._lMinY) surf._lMinY = lMinY;
          if (lMaxY > surf._lMaxY) surf._lMaxY = lMaxY;
        }
        const hx = Number.isFinite(tele.headX) ? tele.headX : cx;
        const hy = Number.isFinite(tele.headY) ? tele.headY : cy;
        tele = {
          ...tele,
          headX: clamp((hx - cx) * sc + cx + ox, 0, W),
          headY: clamp((hy - cy) * sc + cy + oy, 0, H)
        };
      }
    }
    if (!tele) return null;
    impact = tele.impact || 0;
  } else {
    if (f < layer.frameStart || f > layer.frameEnd) return null;
    const ll = layerLife(layer, f);
    life = ll.life;
    const tl = tex.timeline(life, ll.revealFrac);
    if (tl.head - tl.tail < 0.004) return null;
    surf.clear();
    tele = rasterizeRibbon(surf, ribbon, tex, tl, { seed: layer.seed, zSplit: layer.zSplit });
    if (!tele) return null;
    if (prep.timeScale === 1 && Number.isInteger(f)) {
      impact = f === layer.peakFrame ? 1 : (f === layer.peakFrame + 1 ? 0.65 : 0);
    } else {
      const eps = Math.max(0.5, prep.timeScale * 0.5);
      impact = Math.abs(f - layer.peakFrame) < eps ? 1 : (Math.abs(f - (layer.peakFrame + 1)) < eps ? 0.65 : 0);
    }
  }
  return { tele, impact, life };
}

// @section render_base_shape | 渲染图层基础形体到画布（支持时间映射与无缝循环双相叠加）
export function renderBaseShape(prep, f, project, surf, tmpSurf, registry) {
  const map = remapLayerFrame(prep, f, project.clip.frameCount);
  if (map.secondaryFrame === null) {
    return renderBaseShapeSingle(prep, map.frame, project, surf, tmpSurf, registry);
  }
  const resA = renderBaseShapeSingle(prep, map.frame, project, surf, tmpSurf, registry);
  if (!resA) {
    return renderBaseShapeSingle(prep, map.secondaryFrame, project, surf, tmpSurf, registry);
  }
  const snapMeta = saveLoopSnapshot(surf);
  const resB = renderBaseShapeSingle(prep, map.secondaryFrame, project, surf, tmpSurf, registry);
  if (!resB) {
    restoreOrMergeLoopSnapshot(surf, snapMeta, false);
    return resA;
  }
  restoreOrMergeLoopSnapshot(surf, snapMeta, true);
  return {
    tele: resB.impact > resA.impact ? resB.tele : resA.tele,
    impact: Math.max(resA.impact, resB.impact),
    life: resA.life
  };
}

// @section advance_shock_rings_state | 推进冲击波纹状态机（热身期免像素光栅化）
export function advanceShockRingsState(traits, layerStates, impact, headX, headY, surf) {
  for (let ti = 0; ti < traits.length; ti++) {
    const t = traits[ti];
    if ((t.def.baseTraitId || t.def.id) !== "shock_rings") continue;
    const st = layerStates[t.slot.instanceId] || (layerStates[t.slot.instanceId] = {});
    if (!st.rings) { st.rings = []; st.prevImp = 0; }
    if (impact >= 0.7 && st.prevImp < 0.7) {
      const cx = headX ?? surf.cx;
      const cy = headY ?? surf.cy;
      const cnt = Math.round(t.params.rings);
      for (let k = 0; k < cnt; k++) {
        st.rings.push({ age: -k * 2, maxAge: 8 + k * 2, x: cx, y: cy, maxR: (26 - k * 5) * t.params.power });
      }
    }
    st.prevImp = impact;
    const next = [];
    for (let ri = 0; ri < st.rings.length; ri++) {
      const rg = st.rings[ri];
      rg.age++;
      if (rg.age <= rg.maxAge) next.push(rg);
    }
    st.rings = next;
  }
}

// @section eval_shock_rings_phase | 计算单局部帧冲击波纹触发强度与中心坐标
function evalShockRingsPhase(prep, fLocal, project, surf) {
  const { layer, kind, isBody, body, tex, ribbon, motionObj, motionCurve } = prep;
  const { width: W, height: H } = project.stage;
  const fps = project.clip.fps || 24;
  let impact = 0;
  let headX = null, headY = null;

  if (kind === "beam") {
    const bSrc = layer.beam || layer;
    const fS = bSrc.frameStart ?? BEAM_DEFAULTS.frameStart;
    const cF = Math.max(0, bSrc.chargeFrames ?? BEAM_DEFAULTS.chargeFrames);
    const hF = Math.max(1, bSrc.holdFrames ?? BEAM_DEFAULTS.holdFrames);
    const fdF = Math.max(1, bSrc.fadeFrames ?? BEAM_DEFAULTS.fadeFrames);
    const fBeam = Number.isInteger(fLocal) ? fLocal : Math.floor(fLocal);
    const localF = fBeam - fS;
    if (localF < 0 || localF >= cF + hF + fdF) return null;
    if (localF >= cF && localF < cF + hF) {
      impact = localF === cF ? 1.0 : 0.35;
    }
    const endPt = bSrc.end || BEAM_DEFAULTS.end;
    headX = endPt[0];
    headY = endPt[1];
  } else if (kind === "projectile") {
    const pSrc = layer.projectile || layer;
    const fS = pSrc.frameStart ?? PROJECTILE_DEFAULTS.frameStart;
    const fE = Math.max(fS + 1, pSrc.frameEnd ?? PROJECTILE_DEFAULTS.frameEnd);
    if (fLocal < fS || fLocal > fE) return null;
    impact = fLocal === fE ? 1 : (fLocal === fE - 1 ? 0.45 : 0);
    if (impact >= 0.7) {
      const cfg = { ...PROJECTILE_DEFAULTS, ...pSrc };
      const useCurve = (cfg.path === "curve" || cfg.motion?.enabled) && isCubicPoints(cfg.motion?.points);
      const arc = useCurve ? (motionCurve || new ArcCurve(cfg.motion.points)) : null;
      const rawU = clamp((fLocal - fS) / Math.max(1, fE - fS), 0, 1);
      const uHead = applyMotionEasing(rawU, useCurve ? (cfg.motion?.easing || cfg.easing) : cfg.easing);
      const pt = evalProjectilePoint(cfg, uHead, arc);
      headX = pt[0];
      headY = pt[1];
    }
  } else if (kind === "emitter") {
    impact = 0;
  } else if (isBody) {
    if (!body) return null;
    const localT = (fLocal - (layer.frameStart || 0)) / fps;
    if (localT < 0 || localT > body.durationSec) return null;
    surf.clear();
    const tele = body.draw(surf, localT) || null;
    if (!tele) return null;
    impact = tele.impact || 0;
    headX = tele.headX;
    headY = tele.headY;
    if (impact >= 0.7) {
      let ox = layer.offsetX || 0;
      let oy = layer.offsetY || 0;
      if (motionCurve && motionObj?.enabled) {
        const life = clamp(localT / Math.max(0.01, body.durationSec));
        const mp = motionCurve.at(applyMotionEasing(life, motionObj.easing));
        ox += mp.x - W * 0.5;
        oy += mp.y - H * 0.5;
      }
      const sc = clamp(layer.scale ?? 1, 0.25, 2.5);
      if (ox !== 0 || oy !== 0 || Math.abs(sc - 1) >= 0.01) {
        const cx = W * 0.5, cy = H * 0.5;
        headX = clamp((headX - cx) * sc + cx + ox, 0, W);
        headY = clamp((headY - cy) * sc + cy + oy, 0, H);
      } else if ((headX == null || headY == null) && prep.shockRingsNeedsFields) {
        return { needsFull: true };
      }
    }
  } else {
    if (fLocal < layer.frameStart || fLocal > layer.frameEnd) return null;
    const ll = layerLife(layer, fLocal);
    const tl = tex.timeline(ll.life, ll.revealFrac);
    if (tl.head - tl.tail < 0.004) return null;
    if (prep.timeScale === 1 && Number.isInteger(fLocal)) {
      impact = fLocal === layer.peakFrame ? 1 : (fLocal === layer.peakFrame + 1 ? 0.65 : 0);
    } else {
      const eps = Math.max(0.5, prep.timeScale * 0.5);
      impact = Math.abs(fLocal - layer.peakFrame) < eps ? 1 : (Math.abs(fLocal - (layer.peakFrame + 1)) < eps ? 0.65 : 0);
    }
    if (impact >= 0.7) {
      const h = edgesAt(ribbon, clamp(tl.head), tl.thin);
      headX = h.ox;
      headY = h.oy;
    }
  }
  return { impact, headX, headY, needsFull: false };
}

// @section resolve_decor_frame | 为无缝循环图层计算首尾对称的装饰帧号与随机种子相位
function resolveDecorFrame(prep, f, frameCount) {
  if (!prep.seamlessLoop) return f;
  const N = Math.max(1, Number.isFinite(frameCount) ? Math.round(frameCount) : 20);
  const loopF = ((Math.floor(f) % N) + N) % N;
  const mirrored = Math.min(loopF, N - 1 - loopF);
  return mirrored >> 1;
}

// @section warmup_layer_frame | 有状态特性精确热身捷径（跳过无关像素与合成）
export function warmupLayerFrame(prep, f, project, surf, tmpSurf, layerStates, registry) {
  const { layer, kind, baseElement, baseNeedsDist, baseFieldsMask, baseElTint, traits } = prep;

  // @section warmup_layer_frame:shock_rings | 仅推进冲击波状态机与触发点坐标
  if (prep.shockRingsOnlyWarmup && kind !== "custom_shape") {
    const map = remapLayerFrame(prep, f, project.clip.frameCount);
    const pA = evalShockRingsPhase(prep, map.frame, project, surf);
    if (pA?.needsFull) {
      renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, null, null, registry, false);
      return;
    }
    let best = pA;
    if (map.secondaryFrame !== null) {
      const pB = evalShockRingsPhase(prep, map.secondaryFrame, project, surf);
      if (pB?.needsFull) {
        renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, null, null, registry, false);
        return;
      }
      if (!best || (pB && pB.impact > best.impact)) best = pB;
    }
    if (!best) return;
    advanceShockRingsState(traits, layerStates, best.impact, best.headX, best.headY, surf);
    return;
  }

  // @section warmup_layer_frame:afterimage | 仅采集残影历史快照并跳过残影与后续特性绘制
  if (prep.afterimageOnlyWarmup) {
    const base = renderBaseShape(prep, f, project, surf, tmpSurf, registry);
    if (!base) return;
    const { tele, impact, life } = base;
    const seed = layer.seed || 101;
    const stage = project.stage;
    const decoF = resolveDecorFrame(prep, f, project.clip.frameCount);
    let fieldsDirty = true;
    let distValid = false;

    if (baseElement) {
      surf.computeFields(10, baseNeedsDist, baseFieldsMask);
      fieldsDirty = false;
      distValid = baseNeedsDist;
      surf.activeTint = baseElTint;
      baseElement.decorate(surf, surf.edgePoints, {
        frame: decoF, life, impact, seed, tele, stage,
        rng: mulberry32((layer.seed || 7) * 31 + decoF * 977)
      });
      fieldsDirty = true;
      distValid = false;
    }

    const stopIdx = prep.afterimageIdx;
    for (let ti = 0; ti <= stopIdx; ti++) {
      const t = traits[ti];
      if (ti === stopIdx && (t.def.baseTraitId || t.def.id) === "afterimage") {
        const st = layerStates[t.slot.instanceId] || (layerStates[t.slot.instanceId] = {});
        if (!st.hist) st.hist = [];
        st.hist.push(surf.snapshot());
        const maxG = Math.round(t.params.ghosts);
        while (st.hist.length > maxG) st.hist.shift();
        continue;
      }
      if (t.needsFields && (fieldsDirty || (t.needsDist && !distValid))) {
        surf.computeFields(10, t.needsDist, t.fieldsMask);
        fieldsDirty = false;
        distValid = t.needsDist;
      }
      surf.activeTint = t.tintSlot;
      surf.activeZone = 0;
      t.def.apply(surf, {
        frame: decoF, life, impact, seed, tele, stage,
        element: t.bound || baseElement,
        state: layerStates[t.slot.instanceId] || (layerStates[t.slot.instanceId] = {}),
        rng: mulberry32((layer.seed || 7) * 131 + decoF * 7919 + t.tintSlot * 17)
      }, t.params);
      fieldsDirty = true;
      distValid = false;
    }
    return;
  }

  // Fallback full warmup (e.g. combined stateful traits or AI traits)
  renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, null, null, registry, false);
}

// @section render_prepared_layer_prefix | 渲染预解析图层基础形体与前序特性阶段
export function renderPreparedLayerPrefix(prep, f, project, surf, tmpSurf, layerStates, registry, stopTraitIdx) {
  const { layer, baseElTint, baseElement, baseNeedsDist, baseFieldsMask, traits } = prep;
  const base = renderBaseShape(prep, f, project, surf, tmpSurf, registry);
  if (!base) return null;
  const { tele, impact, life } = base;
  const seed = layer.seed || 101;
  const stage = project.stage;
  const decoF = resolveDecorFrame(prep, f, project.clip.frameCount);
  let fieldsDirty = true;
  let distValid = false;

  if (baseElement) {
    surf.computeFields(10, baseNeedsDist, baseFieldsMask);
    fieldsDirty = false;
    distValid = baseNeedsDist;
    surf.activeTint = baseElTint;
    baseElement.decorate(surf, surf.edgePoints, {
      frame: decoF, life, impact, seed, tele, stage,
      rng: mulberry32((layer.seed || 7) * 31 + decoF * 977)
    });
    fieldsDirty = true;
    distValid = false;
  }

  for (let ti = 0; ti < stopTraitIdx; ti++) {
    const t = traits[ti];
    if (t.needsFields && (fieldsDirty || (t.needsDist && !distValid))) {
      surf.computeFields(10, t.needsDist, t.fieldsMask);
      fieldsDirty = false;
      distValid = t.needsDist;
    }
    const element = t.bound || baseElement;
    const tintSlot = t.tintSlot;
    surf.activeTint = tintSlot;
    surf.activeZone = 0;
    t.def.apply(surf, {
      frame: decoF, life, impact, seed, tele, stage,
      element,
      state: layerStates[t.slot.instanceId] || (layerStates[t.slot.instanceId] = {}),
      rng: mulberry32((layer.seed || 7) * 131 + decoF * 7919 + tintSlot * 17)
    }, t.params);
    fieldsDirty = true;
    distValid = false;
  }

  return { tele, impact, life, fieldsDirty, distValid };
}

// @section render_prepared_layer_suffix | 续接执行后序特性阶段并按需合成帧缓冲
export function renderPreparedLayerSuffix(prep, f, project, surf, prefixRes, layerStates, outFront, outBack, blendOverMode, startTraitIdx) {
  const { layer, palettes, baseElement, traits } = prep;
  const { tele, impact, life } = prefixRes;
  let { fieldsDirty, distValid } = prefixRes;
  const seed = layer.seed || 101;
  const stage = project.stage;
  const decoF = resolveDecorFrame(prep, f, project.clip.frameCount);

  for (let ti = startTraitIdx; ti < traits.length; ti++) {
    const t = traits[ti];
    if (t.needsFields && (fieldsDirty || (t.needsDist && !distValid))) {
      surf.computeFields(10, t.needsDist, t.fieldsMask);
      fieldsDirty = false;
      distValid = t.needsDist;
    }
    const element = t.bound || baseElement;
    const tintSlot = t.tintSlot;
    surf.activeTint = tintSlot;
    surf.activeZone = 0;
    t.def.apply(surf, {
      frame: decoF, life, impact, seed, tele, stage,
      element,
      state: layerStates[t.slot.instanceId] || (layerStates[t.slot.instanceId] = {}),
      rng: mulberry32((layer.seed || 7) * 131 + decoF * 7919 + tintSlot * 17)
    }, t.params);
    fieldsDirty = true;
    distValid = false;
  }

  if (prep.transform) {
    surf.applySymmetry(prep.transform);
  }

  let wroteBack = false;
  if (outFront) {
    wroteBack = compositeSurfaceToOutput(surf, palettes, outFront, outBack, blendOverMode, prep.blend, prep.opacity);
  }
  return { tele: { layerId: layer.id, frame: f, impact, ...tele }, wroteBack };
}

// @section render_prepared_layer_frame | 渲染预解析图层的单帧并按需合成
export function renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, outFront, outBack, registry, blendOverMode = false, rawLayerMode = false) {
  const { layer, palettes, baseElTint, baseElement, baseNeedsDist, baseFieldsMask, traits } = prep;
  const base = renderBaseShape(prep, f, project, surf, tmpSurf, registry);
  if (!base) return null;
  const { tele, impact, life } = base;
  const seed = layer.seed || 101;
  const stage = project.stage;
  const decoF = resolveDecorFrame(prep, f, project.clip.frameCount);
  let fieldsDirty = true;
  let distValid = false;

  if (baseElement) {
    surf.computeFields(10, baseNeedsDist, baseFieldsMask);
    fieldsDirty = false;
    distValid = baseNeedsDist;
    surf.activeTint = baseElTint;
    baseElement.decorate(surf, surf.edgePoints, {
      frame: decoF, life, impact, seed, tele, stage,
      rng: mulberry32((layer.seed || 7) * 31 + decoF * 977)
    });
    fieldsDirty = true;
    distValid = false;
  }

  for (let ti = 0; ti < traits.length; ti++) {
    const t = traits[ti];
    if (t.needsFields && (fieldsDirty || (t.needsDist && !distValid))) {
      surf.computeFields(10, t.needsDist, t.fieldsMask);
      fieldsDirty = false;
      distValid = t.needsDist;
    }
    const element = t.bound || baseElement;
    const tintSlot = t.tintSlot;
    surf.activeTint = tintSlot;
    surf.activeZone = 0;
    t.def.apply(surf, {
      frame: decoF, life, impact, seed, tele, stage,
      element,
      state: layerStates[t.slot.instanceId] || (layerStates[t.slot.instanceId] = {}),
      rng: mulberry32((layer.seed || 7) * 131 + decoF * 7919 + tintSlot * 17)
    }, t.params);
    fieldsDirty = true;
    distValid = false;
  }

  if (prep.transform) {
    surf.applySymmetry(prep.transform);
  }

  let wroteBack = false;
  if (outFront) {
    wroteBack = rawLayerMode
      ? composeSurface(surf, palettes, outFront, outBack, 0.85)
      : compositeSurfaceToOutput(surf, palettes, outFront, outBack, blendOverMode, prep.blend, prep.opacity);
  }
  return { tele: { layerId: layer.id, frame: f, impact, ...tele }, wroteBack };
}

// @section layer_cache_key | 生成图层帧缓存键
function layerCacheKey(layer, W, H, N, fps, registry) {
  const pal = resolveLayerPalette(layer, registry);
  const palSig = pal.map(c => c.join(",")).join(";");
  const elPal = layer.elementPaletteId ? registry.get("palette", layer.elementPaletteId)?.rgb : null;
  const elSig = elPal ? elPal.map(c => c.join(",")).join(";") : "";
  const trSig = (layer.traits || [])
    .map(t => (t?.paletteId ? (registry.get("palette", t.paletteId)?.rgb?.map(c => c.join(",")).join(";") || "") : ""))
    .join("|");
  return `${W}x${H}@${N}/${fps}|${JSON.stringify(layer)}|${palSig}|${elSig}|${trSig}|${registry?.cacheKey || ""}`;
}

// @section validate_render_dims | 校验舞台尺寸与帧数合法性
export function validateRenderDims(project) {
  const W = project?.stage?.width;
  const H = project?.stage?.height;
  const N = project?.clip?.frameCount;
  if (!Number.isInteger(W) || !Number.isInteger(H) || W <= 0 || H <= 0) {
    throw new RangeError(`Invalid stage dimensions: ${W}x${H}`);
  }
  if (!Number.isInteger(N) || N <= 0) {
    throw new RangeError(`Invalid clip frameCount: ${N}`);
  }
  return { W, H, N };
}

// @section render_clip | 全片确定性多图层渲染（单层直写、多层零中间缓冲直混与 LRU 缓存）
/**
 * Full-clip deterministic render. Pass an optional `layerCache` Map to reuse
 * unchanged sibling layers across edits (LRU bounded to 48 entries).
 */
export function renderClip(project, registry, layerCache = null) {
  const { W, H, N } = validateRenderDims(project);
  const rawFps = project.clip.fps;
  const fps = Number.isFinite(rawFps) && rawFps > 0 ? rawFps : 24;
  const layers = (project.layers || []).filter(l => !l.hidden);

  if (!layerCache && _parallelClipRenderer && layers.length > 0 && N >= 2) {
    const parRes = _parallelClipRenderer(project, registry, layers, W, H, N, fps);
    if (parRes) return parRes;
  }

  const pair = acquireSurfaces(W, H);
  const { surf, tmpSurf } = pair;
  const bufBytes = W * H * 4;
  const frames = new Array(N);
  for (let f = 0; f < N; f++) {
    frames[f] = {
      front: new Uint8ClampedArray(bufBytes),
      back: new Uint8ClampedArray(bufBytes)
    };
  }
  const telemetry = [];

  try {
    // Fast path: uncached layers composite directly onto output frames (zero scratch RGBA alloc / blendOver)
    if (!layerCache) {
      for (let li = 0; li < layers.length; li++) {
        const prep = prepareLayer(layers[li], registry);
        const layerStates = {};
        const blendOverMode = li > 0;
        for (let f = 0; f < N; f++) {
          const res = renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, frames[f].front, frames[f].back, registry, blendOverMode);
          if (res) telemetry.push(res.tele);
        }
      }
      return { width: W, height: H, frameCount: N, fps, frames, telemetry };
    }

    for (let li = 0; li < layers.length; li++) {
      const layer = layers[li];
      const key = layerCacheKey(layer, W, H, N, fps, registry);
      let cached = layerCache.get(key);

      if (!cached) {
        const prep = prepareLayer(layer, registry);
        const layerStates = {};
        const lFrames = new Array(N);
        const lTele = [];
        for (let f = 0; f < N; f++) {
          const lf = new Uint8ClampedArray(bufBytes);
          const lb = new Uint8ClampedArray(bufBytes);
          const res = renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, lf, lb, registry, false, true);
          if (res) {
            lFrames[f] = { front: lf, back: res.wroteBack ? lb : null };
            lTele.push(res.tele);
          } else {
            lFrames[f] = null;
          }
        }
        cached = { frames: lFrames, telemetry: lTele };
        layerCache.set(key, cached);
        if (layerCache.size > 48) {
          const oldest = layerCache.keys().next().value;
          layerCache.delete(oldest);
        }
      } else {
        // Touch LRU
        layerCache.delete(key);
        layerCache.set(key, cached);
      }

      const lBlend = (layer.blend === "max" || layer.blend === "add" || layer.blend === "subtract" || layer.blend === "mask")
        ? layer.blend
        : "over";
      const lOpacity = Number.isFinite(layer.opacity) ? clamp(layer.opacity, 0, 1) : 1;
      for (let f = 0; f < N; f++) {
        const cf = cached.frames[f];
        if (!cf) continue;
        blendRgba(frames[f].front, cf.front, lBlend, lOpacity);
        if (cf.back) {
          blendRgba(frames[f].back, cf.back, lBlend, lOpacity);
        } else if (lBlend === "mask") {
          frames[f].back.fill(0);
        }
      }
      for (let i = 0; i < cached.telemetry.length; i++) telemetry.push(cached.telemetry[i]);
    }
  } finally {
    releaseSurfaces(pair);
  }

  return { width: W, height: H, frameCount: N, fps, frames, telemetry };
}

// @section render_clip_frame | 交互式单帧快速预览渲染（含精确状态热身与零缓冲直混）
/**
 * Ultra-fast single-frame preview for interactive curve/target/slider dragging.
 * Only renders `targetFrame` (plus minimal exact warm-up for stateful traits).
 */
export function renderClipFrame(project, registry, targetFrame) {
  const { W, H, N } = validateRenderDims(project);
  const fTarget = clamp(Math.floor(Number.isFinite(targetFrame) ? targetFrame : 0), 0, N - 1);
  const layers = (project.layers || []).filter(l => !l.hidden);
  const pair = acquireSurfaces(W, H);
  const { surf, tmpSurf } = pair;
  const bufBytes = W * H * 4;
  const front = new Uint8ClampedArray(bufBytes);
  const back = new Uint8ClampedArray(bufBytes);

  try {
    for (let li = 0; li < layers.length; li++) {
      const prep = prepareLayer(layers[li], registry);
      const layerStates = {};
      if (prep.hasStateful) {
        const startF = computeWarmupStart(prep, fTarget, registry, N);
        for (let f = startF; f < fTarget; f++) {
          warmupLayerFrame(prep, f, project, surf, tmpSurf, layerStates, registry);
        }
      }
      renderPreparedLayerFrame(prep, fTarget, project, surf, tmpSurf, layerStates, front, back, registry, li > 0);
    }
  } finally {
    releaseSurfaces(pair);
  }

  return { front, back };
}

// @section render_clip_frames | 稀疏帧子集确定性快速渲染（UKL 捷径，增量热身零重复准备）
/**
 * UKL shortcut: render only the requested `frameIndices` subset with single layer
 * preparation and minimal monotonic stateful warmup across sorted unique target frames.
 */
export function renderClipFrames(project, registry, frameIndices) {
  const { W, H, N } = validateRenderDims(project);
  const rawFps = project.clip.fps;
  const fps = Number.isFinite(rawFps) && rawFps > 0 ? rawFps : 24;
  const rawList = Array.isArray(frameIndices) ? frameIndices : [];
  const normalized = rawList.map(idx => clamp(Math.floor(Number.isFinite(idx) ? idx : 0), 0, N - 1));
  const uniqueSorted = [...new Set(normalized)].sort((a, b) => a - b);
  const layers = (project.layers || []).filter(l => !l.hidden);

  if (_parallelFramesRenderer && layers.length > 0 && uniqueSorted.length >= 2) {
    const parRes = _parallelFramesRenderer(project, registry, layers, W, H, N, fps, normalized, uniqueSorted);
    if (parRes) return parRes;
  }

  const pair = acquireSurfaces(W, H);
  const { surf, tmpSurf } = pair;
  const bufBytes = W * H * 4;
  const byFrame = new Map();
  for (let i = 0; i < uniqueSorted.length; i++) {
    byFrame.set(uniqueSorted[i], {
      front: new Uint8ClampedArray(bufBytes),
      back: new Uint8ClampedArray(bufBytes)
    });
  }
  const telemetry = [];

  try {
    for (let li = 0; li < layers.length; li++) {
      const prep = prepareLayer(layers[li], registry);
      const blendOverMode = li > 0;
      if (!prep.hasStateful) {
        const layerStates = {};
        for (let i = 0; i < uniqueSorted.length; i++) {
          const f = uniqueSorted[i];
          const slot = byFrame.get(f);
          const res = renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, slot.front, slot.back, registry, blendOverMode);
          if (res) telemetry.push(res.tele);
        }
      } else {
        let layerStates = {};
        let lastFrame = -1;
        for (let i = 0; i < uniqueSorted.length; i++) {
          const fTarget = uniqueSorted[i];
          const neededStart = computeWarmupStart(prep, fTarget, registry, N);
          let fCursor;
          if (lastFrame < 0 || neededStart > lastFrame + 1) {
            layerStates = {};
            fCursor = neededStart;
          } else {
            fCursor = lastFrame + 1;
          }
          for (let f = fCursor; f < fTarget; f++) {
            warmupLayerFrame(prep, f, project, surf, tmpSurf, layerStates, registry);
          }
          const slot = byFrame.get(fTarget);
          const res = renderPreparedLayerFrame(prep, fTarget, project, surf, tmpSurf, layerStates, slot.front, slot.back, registry, blendOverMode);
          if (res) telemetry.push(res.tele);
          lastFrame = fTarget;
        }
      }
    }
  } finally {
    releaseSurfaces(pair);
  }

  const used = new Set();
  const frames = normalized.map(f => {
    const slot = byFrame.get(f);
    if (!used.has(f)) {
      used.add(f);
      return slot;
    }
    return { front: slot.front.slice(), back: slot.back.slice() };
  });
  return { width: W, height: H, frameCount: N, fps, frameIndices: normalized, frames, telemetry };
}
