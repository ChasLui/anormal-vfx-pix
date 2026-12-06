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
import { composeSurface, composeSurfaceOver } from "./compositor.js";
import { clamp, easeOutCubic, easeInOutCubic, mulberry32 } from "./math.js";

export const TRAIT_STAGES = ["trail", "surface", "deform", "overlay"];
export const DEFAULT_TEXTURE = "crescent_blade";
export const WHITE_BOX_PALETTE = "mono";

const NEEDS_FIELDS_TRAITS = new Set(["edge_crackle", "fbm_erosion", "cross_flare"]);
const STATEFUL_TRAITS = new Set(["afterimage", "shock_rings"]);
const NO_DIST_ELEMENTS = new Set(["ice", "thunder", "venom", "void", "holy"]);
const READS_GEOM_TRAITS = new Set(["edge_crackle", "cross_flare", "shock_rings"]);
const IS_LE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const FALLBACK_MONO_RGB = [[13, 15, 20], [42, 47, 58], [74, 82, 98], [115, 125, 144], [163, 172, 189], [212, 217, 227], [255, 255, 255]];
const isCubicPoints = pts => Array.isArray(pts) && pts.length === 4 && pts.every(p => Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]));

// Reusable pooled surfaces keyed by `${W}x${H}` with re-entrancy guard
const _surfPool = new Map();
let _poolInUse = false;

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

// @section resolve_layer_palette | 解析图层生效色板
export function resolveLayerPalette(layer, registry) {
  if (layer.paletteId) {
    const p = registry.get("palette", layer.paletteId);
    if (p?.rgb) return p.rgb;
  }
  return registry.get("palette", WHITE_BOX_PALETTE)?.rgb || FALLBACK_MONO_RGB;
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
  for (const [k, spec] of Object.entries(def.params)) out[k] = slot.params?.[k] ?? spec.value;
  return out;
}

// @section blend_over | Alpha 预乘覆盖混合（32 位快速透明跳过）
function blendOver(dst, src) {
  if (IS_LE && (dst.byteOffset & 3) === 0 && (src.byteOffset & 3) === 0) {
    const d32 = new Uint32Array(dst.buffer, dst.byteOffset, dst.byteLength >> 2);
    const s32 = new Uint32Array(src.buffer, src.byteOffset, src.byteLength >> 2);
    const n = d32.length;
    for (let p = 0; p < n; p++) {
      const sv = s32[p];
      if (sv === 0) continue;
      const sa = sv >>> 24;
      if (sa === 0) continue;
      if (sa === 255 || (d32[p] >>> 24) === 0) {
        d32[p] = sv;
        continue;
      }
      const i = p << 2;
      const a = sa * (1 / 255);
      const da = dst[i + 3] * (1 / 255);
      const da1a = da * (1 - a);
      const oa = a + da1a;
      const inv = 1 / oa;
      dst[i] = (src[i] * a + dst[i] * da1a) * inv;
      dst[i + 1] = (src[i + 1] * a + dst[i + 1] * da1a) * inv;
      dst[i + 2] = (src[i + 2] * a + dst[i + 2] * da1a) * inv;
      dst[i + 3] = oa * 255;
    }
    return;
  }
  for (let i = 0; i < dst.length; i += 4) {
    const sa = src[i + 3];
    if (sa === 0) continue;
    if (sa === 255 || dst[i + 3] === 0) {
      dst[i] = src[i];
      dst[i + 1] = src[i + 1];
      dst[i + 2] = src[i + 2];
      dst[i + 3] = sa;
      continue;
    }
    const a = sa / 255;
    const da = dst[i + 3] / 255;
    const oa = a + da * (1 - a);
    const inv = 1 / oa;
    dst[i] = (src[i] * a + dst[i] * da * (1 - a)) * inv;
    dst[i + 1] = (src[i + 1] * a + dst[i + 1] * da * (1 - a)) * inv;
    dst[i + 2] = (src[i + 2] * a + dst[i + 2] * da * (1 - a)) * inv;
    dst[i + 3] = oa * 255;
  }
}

// @section prepare_layer | 预解析图层资产、色板槽、曲线几何与场依赖标记
export function prepareLayer(layer, registry) {
  const basePal = resolveLayerPalette(layer, registry);
  const baseElement = layer.elementId ? registry.get("element", layer.elementId) : null;
  const baseElementPal = layer.elementPaletteId ? (registry.get("palette", layer.elementPaletteId)?.rgb || null) : null;
  const palettes = [basePal];
  let baseElTint = 0;
  if (baseElement && baseElementPal) {
    baseElTint = palettes.length;
    palettes.push(baseElementPal);
  }
  const sorted = sortedTraitSlots(layer, registry);
  const anyTraitNeedsDistElem = sorted.some(({ slot }) => {
    const el = slot.elementId ? registry.get("element", slot.elementId) : baseElement;
    return Boolean(el && (!NO_DIST_ELEMENTS.has(el.id) || el.aiGenerated));
  });
  const baseNeedsDist = Boolean(
    baseElement && (!NO_DIST_ELEMENTS.has(baseElement.id) || baseElement.aiGenerated || anyTraitNeedsDistElem)
  );
  const baseFieldsMask = baseElement ? (baseElement.aiGenerated ? 3 : 1) : 3;

  const traits = sorted.map(({ slot, def }, idx) => {
    const bound = slot.elementId ? registry.get("element", slot.elementId) : null;
    const effElem = bound || baseElement;
    const boundPal = slot.paletteId ? (registry.get("palette", slot.paletteId)?.rgb || null) : null;
    let tintSlot = 0;
    if (boundPal) {
      tintSlot = palettes.length;
      palettes.push(boundPal);
    }
    const isFbmErosion = def.id === "fbm_erosion" && !def.aiGenerated;
    const isCrossFlare = def.id === "cross_flare" && !def.aiGenerated;
    let needsFields = NEEDS_FIELDS_TRAITS.has(def.id) || Boolean(def.aiGenerated);
    let needsDist = true;
    let fieldsMask = 3;
    if (isFbmErosion) {
      // fbm_erosion does not read surf.edgeDist/edgePoints/hotPoints itself;
      // only preserve computeFields if a later trait could read them without refreshing
      let laterReads = false;
      let laterMask = 0;
      for (let j = idx + 1; j < sorted.length; j++) {
        const nid = sorted[j].def.id;
        if (NEEDS_FIELDS_TRAITS.has(nid) || sorted[j].def.aiGenerated) break;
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
    } else if (def.id === "edge_crackle" && !def.aiGenerated) {
      needsDist = Boolean(effElem && (!NO_DIST_ELEMENTS.has(effElem.id) || effElem.aiGenerated));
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
  let hasAfterimage = false;
  let hasShockRings = false;
  let warmupFrames = 0;
  let afterimageIdx = -1;
  let lastShockRingsIdx = -1;
  for (let i = 0; i < traits.length; i++) {
    const t = traits[i];
    if (t.def.aiGenerated) hasAiTrait = true;
    if (t.def.id === "afterimage") {
      hasAfterimage = true;
      afterimageIdx = i;
      warmupFrames += Math.max(1, Math.round(t.params.ghosts ?? 4));
    }
    if (t.def.id === "shock_rings") {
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
  const warmupFromStart = hasShockRings || hasAiTrait;
  const hasStateful = warmupFromStart || warmupFrames > 0 || traits.some(t => STATEFUL_TRAITS.has(t.def.id));
  const shockRingsOnlyWarmup = !hasAiTrait && !hasAfterimage && hasShockRings;
  const afterimageOnlyWarmup = !hasAiTrait && !hasShockRings && hasAfterimage;

  return {
    layer, kind, isBody, isRibbon, body, tex, ribbon, motionObj, motionCurve,
    basePal, palettes, baseElTint, baseElement, baseElementPal, baseNeedsDist, baseFieldsMask,
    traits, hasStateful, warmupFromStart, warmupFrames,
    shockRingsOnlyWarmup, shockRingsNeedsFields, afterimageOnlyWarmup, afterimageIdx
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

// @section compute_layer_start | 计算图层的起始活跃帧号
export function computeLayerStart(prep) {
  const { layer, kind } = prep;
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

// @section is_layer_frame_active | 纯算术判断非主体图层在指定帧是否活跃
function isLayerFrameActive(prep, f, registry) {
  const { layer, kind, tex } = prep;
  if (kind === "custom_shape") {
    return isCustomShapeFrameActive(layer, registry, f);
  }
  if (kind === "projectile") {
    const pSrc = layer.projectile || layer;
    const fS = pSrc.frameStart ?? PROJECTILE_DEFAULTS.frameStart;
    const fE = Math.max(fS + 1, pSrc.frameEnd ?? PROJECTILE_DEFAULTS.frameEnd);
    return f >= fS && f <= fE;
  }
  if (kind === "beam") {
    const bSrc = layer.beam || layer;
    const fS = bSrc.frameStart ?? BEAM_DEFAULTS.frameStart;
    const cF = Math.max(0, bSrc.chargeFrames ?? BEAM_DEFAULTS.chargeFrames);
    const hF = Math.max(1, bSrc.holdFrames ?? BEAM_DEFAULTS.holdFrames);
    const fdF = Math.max(1, bSrc.fadeFrames ?? BEAM_DEFAULTS.fadeFrames);
    const localF = f - fS;
    return localF >= 0 && localF < cF + hF + fdF;
  }
  if (kind === "emitter") return true;
  if (f < layer.frameStart || f > layer.frameEnd) return false;
  const ll = layerLife(layer, f);
  const tl = tex.timeline(ll.life, ll.revealFrac);
  return tl.head - tl.tail >= 0.004;
}

// @section compute_warmup_start | 计算单帧渲染所需的精确热身起始帧
export function computeWarmupStart(prep, fTarget, registry) {
  const layerStart = computeLayerStart(prep);
  if (prep.warmupFromStart) return layerStart;
  if (prep.afterimageOnlyWarmup) {
    if (prep.isBody) return layerStart;
    if (prep.kind === "emitter") return Math.max(0, fTarget - prep.warmupFrames);
    let activeNeeded = prep.warmupFrames;
    for (let f = fTarget - 1; f >= layerStart; f--) {
      if (isLayerFrameActive(prep, f, registry)) {
        activeNeeded--;
        if (activeNeeded <= 0) return f;
      }
    }
    return layerStart;
  }
  return Math.max(layerStart, fTarget - Math.max(3, prep.warmupFrames));
}

// @section render_base_shape | 渲染图层基础形体到画布并返回遥测与生命进度
export function renderBaseShape(prep, f, project, surf, tmpSurf, registry) {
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
    const localF = f - fS;
    if (localF < 0 || localF >= cF + hF + fdF) return null;
    surf.clear();
    tele = renderBeamFrame(surf, layer, tex, f);
    if (!tele) return null;
    const tot = Math.max(4, (layer.chargeFrames ?? 4) + (layer.holdFrames ?? 8) + (layer.fadeFrames ?? 5));
    life = clamp((f - fS) / tot);
    impact = tele.impact || 0;
  } else if (kind === "emitter") {
    surf.clear();
    tele = renderEmitterFrame(surf, layer, f, project.clip.frameCount, motionCurve);
    if (!tele) return null;
    life = ((f % Math.max(1, project.clip.frameCount)) / Math.max(1, project.clip.frameCount));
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
        tele = {
          ...tele,
          headX: clamp((tele.headX - cx) * sc + cx + ox, 0, W),
          headY: clamp((tele.headY - cy) * sc + cy + oy, 0, H)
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
    impact = f === layer.peakFrame ? 1 : (f === layer.peakFrame + 1 ? 0.65 : 0);
  }
  return { tele, impact, life };
}

// @section advance_shock_rings_state | 推进冲击波纹状态机（热身期免像素光栅化）
export function advanceShockRingsState(traits, layerStates, impact, headX, headY, surf) {
  for (let ti = 0; ti < traits.length; ti++) {
    const t = traits[ti];
    if (t.def.id !== "shock_rings") continue;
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

// @section warmup_layer_frame | 有状态特性精确热身捷径（跳过无关像素与合成）
export function warmupLayerFrame(prep, f, project, surf, tmpSurf, layerStates, registry) {
  const { layer, kind, isBody, body, tex, ribbon, motionObj, motionCurve, baseElement, baseNeedsDist, baseFieldsMask, baseElTint, traits } = prep;

  // @section warmup_layer_frame:shock_rings | 仅推进冲击波状态机与触发点坐标
  if (prep.shockRingsOnlyWarmup && kind !== "custom_shape") {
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
      const localF = f - fS;
      if (localF < 0 || localF >= cF + hF + fdF) return;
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
      if (f < fS || f > fE) return;
      impact = f === fE ? 1 : (f === fE - 1 ? 0.45 : 0);
      if (impact >= 0.7) {
        const cfg = { ...PROJECTILE_DEFAULTS, ...pSrc };
        const useCurve = (cfg.path === "curve" || cfg.motion?.enabled) && isCubicPoints(cfg.motion?.points);
        const arc = useCurve ? (motionCurve || new ArcCurve(cfg.motion.points)) : null;
        const rawU = clamp((f - fS) / Math.max(1, fE - fS), 0, 1);
        const uHead = applyMotionEasing(rawU, useCurve ? (cfg.motion?.easing || cfg.easing) : cfg.easing);
        const pt = evalProjectilePoint(cfg, uHead, arc);
        headX = pt[0];
        headY = pt[1];
      }
    } else if (kind === "emitter") {
      impact = 0;
    } else if (isBody) {
      if (!body) return;
      const localT = (f - (layer.frameStart || 0)) / fps;
      if (localT < 0 || localT > body.durationSec) return;
      surf.clear();
      const tele = body.draw(surf, localT) || null;
      if (!tele) return;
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
          renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, null, null, registry, false);
          return;
        }
      }
    } else {
      // ribbon
      if (f < layer.frameStart || f > layer.frameEnd) return;
      const ll = layerLife(layer, f);
      const tl = tex.timeline(ll.life, ll.revealFrac);
      if (tl.head - tl.tail < 0.004) return;
      impact = f === layer.peakFrame ? 1 : (f === layer.peakFrame + 1 ? 0.65 : 0);
      if (impact >= 0.7) {
        const h = edgesAt(ribbon, clamp(tl.head), tl.thin);
        headX = h.ox;
        headY = h.oy;
      }
    }
    advanceShockRingsState(traits, layerStates, impact, headX, headY, surf);
    return;
  }

  // @section warmup_layer_frame:afterimage | 仅采集残影历史快照并跳过残影与后续特性绘制
  if (prep.afterimageOnlyWarmup) {
    const base = renderBaseShape(prep, f, project, surf, tmpSurf, registry);
    if (!base) return;
    const { tele, impact, life } = base;
    const seed = layer.seed || 101;
    const stage = project.stage;
    let fieldsDirty = true;
    let distValid = false;

    if (baseElement) {
      surf.computeFields(10, baseNeedsDist, baseFieldsMask);
      fieldsDirty = false;
      distValid = baseNeedsDist;
      surf.activeTint = baseElTint;
      baseElement.decorate(surf, surf.edgePoints, {
        frame: f, life, impact, seed, tele, stage,
        rng: mulberry32((layer.seed || 7) * 31 + f * 977)
      });
      fieldsDirty = true;
      distValid = false;
    }

    const stopIdx = prep.afterimageIdx;
    for (let ti = 0; ti <= stopIdx; ti++) {
      const t = traits[ti];
      if (ti === stopIdx && t.def.id === "afterimage") {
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
        frame: f, life, impact, seed, tele, stage,
        element: t.bound || baseElement,
        state: layerStates[t.slot.instanceId] || (layerStates[t.slot.instanceId] = {}),
        rng: mulberry32((layer.seed || 7) * 131 + f * 7919 + t.tintSlot * 17)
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
  let fieldsDirty = true;
  let distValid = false;

  if (baseElement) {
    surf.computeFields(10, baseNeedsDist, baseFieldsMask);
    fieldsDirty = false;
    distValid = baseNeedsDist;
    surf.activeTint = baseElTint;
    baseElement.decorate(surf, surf.edgePoints, {
      frame: f, life, impact, seed, tele, stage,
      rng: mulberry32((layer.seed || 7) * 31 + f * 977)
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
      frame: f, life, impact, seed, tele, stage,
      element,
      state: layerStates[t.slot.instanceId] || (layerStates[t.slot.instanceId] = {}),
      rng: mulberry32((layer.seed || 7) * 131 + f * 7919 + tintSlot * 17)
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
      frame: f, life, impact, seed, tele, stage,
      element,
      state: layerStates[t.slot.instanceId] || (layerStates[t.slot.instanceId] = {}),
      rng: mulberry32((layer.seed || 7) * 131 + f * 7919 + tintSlot * 17)
    }, t.params);
    fieldsDirty = true;
    distValid = false;
  }

  let wroteBack = false;
  if (outFront) {
    wroteBack = blendOverMode
      ? composeSurfaceOver(surf, palettes, outFront, outBack, 0.85)
      : composeSurface(surf, palettes, outFront, outBack, 0.85);
  }
  return { tele: { layerId: layer.id, frame: f, impact, ...tele }, wroteBack };
}

// @section render_prepared_layer_frame | 渲染预解析图层的单帧并按需合成
export function renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, outFront, outBack, registry, blendOverMode = false) {
  const { layer, palettes, baseElTint, baseElement, baseNeedsDist, baseFieldsMask, traits } = prep;
  const base = renderBaseShape(prep, f, project, surf, tmpSurf, registry);
  if (!base) return null;
  const { tele, impact, life } = base;
  const seed = layer.seed || 101;
  const stage = project.stage;
  let fieldsDirty = true;
  let distValid = false;

  if (baseElement) {
    surf.computeFields(10, baseNeedsDist, baseFieldsMask);
    fieldsDirty = false;
    distValid = baseNeedsDist;
    surf.activeTint = baseElTint;
    baseElement.decorate(surf, surf.edgePoints, {
      frame: f, life, impact, seed, tele, stage,
      rng: mulberry32((layer.seed || 7) * 31 + f * 977)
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
      frame: f, life, impact, seed, tele, stage,
      element,
      state: layerStates[t.slot.instanceId] || (layerStates[t.slot.instanceId] = {}),
      rng: mulberry32((layer.seed || 7) * 131 + f * 7919 + tintSlot * 17)
    }, t.params);
    fieldsDirty = true;
    distValid = false;
  }

  let wroteBack = false;
  if (outFront) {
    wroteBack = blendOverMode
      ? composeSurfaceOver(surf, palettes, outFront, outBack, 0.85)
      : composeSurface(surf, palettes, outFront, outBack, 0.85);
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
          const res = renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, lf, lb, registry, false);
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

      for (let f = 0; f < N; f++) {
        const cf = cached.frames[f];
        if (!cf) continue;
        blendOver(frames[f].front, cf.front);
        if (cf.back) blendOver(frames[f].back, cf.back);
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
        const startF = computeWarmupStart(prep, fTarget, registry);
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
          const neededStart = computeWarmupStart(prep, fTarget, registry);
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
