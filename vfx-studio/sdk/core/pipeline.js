/**
 * Unified Multi-Layer VFX Pipeline (V6.3 — Performance Optimized)
 * - Hoists Bézier ribbon construction outside the frame loop
 * - Reuses pooled scratch IndexSurfaces (zero per-clip alloc)
 * - Lazy BFS distance-field computation (skips unnecessary computeFields / chamfer passes)
 * - Single-layer direct compositing & Uint32 fast alpha blending
 * - Optional per-layer LRU frame cache (changing Layer A skips re-baking Layer B/C)
 * - Fast single-frame preview `renderClipFrame()` for 60fps interactive dragging
 */
import { IndexSurface } from "./index-surface.js";
import { ArcCurve } from "./bezier.js";
import { buildRibbon, rasterizeRibbon } from "./ribbon.js";
import { renderProjectileFrame } from "./projectile.js";
import { renderBeamFrame } from "./beam.js";
import { renderEmitterFrame } from "./emitter.js";
import { renderCustomShapeFrame } from "./custom-shape.js";
import { composeSurface } from "./compositor.js";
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

// @section prepare_layer | 预解析图层资产、曲线几何与场依赖标记
function prepareLayer(layer, registry) {
  const basePal = resolveLayerPalette(layer, registry);
  const baseElement = layer.elementId ? registry.get("element", layer.elementId) : null;
  const baseElementPal = layer.elementPaletteId ? (registry.get("palette", layer.elementPaletteId)?.rgb || null) : null;
  const sorted = sortedTraitSlots(layer, registry);
  const anyTraitNeedsDistElem = sorted.some(({ slot }) => {
    const el = slot.elementId ? registry.get("element", slot.elementId) : baseElement;
    return Boolean(el && (!NO_DIST_ELEMENTS.has(el.id) || el.aiGenerated));
  });
  const baseNeedsDist = Boolean(
    baseElement && (!NO_DIST_ELEMENTS.has(baseElement.id) || baseElement.aiGenerated || anyTraitNeedsDistElem)
  );
  const traits = sorted.map(({ slot, def }, idx) => {
    const bound = slot.elementId ? registry.get("element", slot.elementId) : null;
    const effElem = bound || baseElement;
    const isFbmErosion = def.id === "fbm_erosion" && !def.aiGenerated;
    const isCrossFlare = def.id === "cross_flare" && !def.aiGenerated;
    let needsFields = NEEDS_FIELDS_TRAITS.has(def.id) || Boolean(def.aiGenerated);
    let needsDist = true;
    if (isFbmErosion) {
      // fbm_erosion does not read surf.edgeDist/edgePoints/hotPoints itself;
      // only preserve computeFields if a later trait could read them without refreshing
      let laterReads = false;
      for (let j = idx + 1; j < sorted.length; j++) {
        const nid = sorted[j].def.id;
        if (NEEDS_FIELDS_TRAITS.has(nid) || sorted[j].def.aiGenerated) break;
        if (READS_GEOM_TRAITS.has(nid)) { laterReads = true; break; }
      }
      needsFields = laterReads;
      needsDist = false;
    } else if (isCrossFlare) {
      // cross_flare only reads surf.hotPoints; skip chamfer distance transform
      needsFields = true;
      needsDist = false;
    } else if (def.id === "edge_crackle" && !def.aiGenerated) {
      needsDist = Boolean(effElem && (!NO_DIST_ELEMENTS.has(effElem.id) || effElem.aiGenerated));
    }
    return {
      slot,
      def,
      params: traitParams(def, slot),
      bound,
      boundPal: slot.paletteId ? (registry.get("palette", slot.paletteId)?.rgb || null) : null,
      needsFields,
      needsDist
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
  const warmupFromStart = traits.some(t => t.def.id === "shock_rings" || Boolean(t.def.aiGenerated));
  let warmupFrames = 0;
  for (const t of traits) {
    if (t.def.id === "afterimage") {
      warmupFrames = Math.max(warmupFrames, Math.max(1, Math.round(t.params.ghosts ?? 4)));
    }
  }
  const hasStateful = warmupFromStart || warmupFrames > 0 || traits.some(t => STATEFUL_TRAITS.has(t.def.id));
  return { layer, kind, isBody, isRibbon, body, tex, ribbon, motionObj, motionCurve, basePal, baseElement, baseElementPal, baseNeedsDist, traits, hasStateful, warmupFromStart, warmupFrames };
}

// @section apply_motion_easing | 计算运动曲线缓动进度
function applyMotionEasing(u, easing) {
  const t = clamp(u, 0, 1);
  if (easing === "accel") return t * t;
  if (easing === "easeOut") return easeOutCubic(t);
  if (easing === "easeInOut") return easeInOutCubic(t);
  return t;
}

// @section render_prepared_layer_frame | 渲染预解析图层的单帧并按需合成
function renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, outFront, outBack, registry) {
  const { layer, kind, isBody, body, tex, ribbon, motionObj, motionCurve, basePal, baseElement, baseElementPal, baseNeedsDist, traits } = prep;
  const { width: W, height: H } = project.stage;
  const fps = project.clip.fps || 24;
  let tele = null;
  let impact = 0;
  let life = 0;

  surf.clear();
  if (kind === "custom_shape") {
    tele = renderCustomShapeFrame(surf, layer, registry, f);
    if (!tele) return null;
    life = clamp(f / Math.max(1, project.clip.frameCount - 1));
    impact = tele.impact || 0;
  } else if (kind === "projectile") {
    tele = renderProjectileFrame(surf, layer, tex, f, motionCurve);
    if (!tele) return null;
    const fS = layer.frameStart ?? 1;
    const fE = Math.max(fS + 1, layer.frameEnd ?? 15);
    life = clamp((f - fS) / Math.max(1, fE - fS));
    impact = tele.impact || 0;
  } else if (kind === "beam") {
    tele = renderBeamFrame(surf, layer, tex, f);
    if (!tele) return null;
    const fS = layer.frameStart ?? 1;
    const tot = Math.max(4, (layer.chargeFrames ?? 4) + (layer.holdFrames ?? 8) + (layer.fadeFrames ?? 5));
    life = clamp((f - fS) / tot);
    impact = tele.impact || 0;
  } else if (kind === "emitter") {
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
    if (ox === 0 && oy === 0 && Math.abs(sc - 1) < 0.01) {
      tele = body.draw(surf, localT) || null;
    } else {
      tmpSurf.clear();
      tele = body.draw(tmpSurf, localT) || null;
      if (tele) {
        const cx = W * 0.5, cy = H * 0.5;
        const inv = 1 / sc;
        const tLevel = tmpSurf.level, tFlowX = tmpSurf.flowX, tFlowY = tmpSurf.flowY, tZone = tmpSurf.zone, tLight = tmpSurf.light, tLightTint = tmpSurf.lightTint;
        const dLight = surf.light, dLightTint = surf.lightTint;
        for (let y = 1; y < H - 1; y++) {
          const sy = Math.round((y - cy - oy) * inv + cy);
          if (sy < 1 || sy >= H - 1) continue;
          const sRow = sy * W, dRow = y * W;
          for (let x = 1; x < W - 1; x++) {
            const sx = Math.round((x - cx - ox) * inv + cx);
            if (sx < 1 || sx >= W - 1) continue;
            const si = sRow + sx;
            const lv = tLevel[si];
            if (lv > 0) surf.put(x, y, lv, tFlowX[si], tFlowY[si], -1, tZone[si]);
            if (tLight[si] > 0.05) {
              const di = dRow + x;
              if (tLight[si] > dLight[di] * 0.5) dLightTint[di] = tLightTint[si];
              dLight[di] += tLight[si];
              if (y < surf._lMinY) surf._lMinY = y;
              if (y > surf._lMaxY) surf._lMaxY = y;
            }
          }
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
    tele = rasterizeRibbon(surf, ribbon, tex, tl, { seed: layer.seed, zSplit: layer.zSplit });
    if (!tele) return null;
    impact = f === layer.peakFrame ? 1 : (f === layer.peakFrame + 1 ? 0.65 : 0);
  }

  const palettes = [basePal];
  const ctxBase = { frame: f, life, impact, seed: layer.seed || 101, tele, stage: project.stage };
  let fieldsDirty = true;
  let distValid = false;

  if (baseElement) {
    surf.computeFields(10, baseNeedsDist);
    fieldsDirty = false;
    distValid = baseNeedsDist;
    let elTint = 0;
    if (baseElementPal) { elTint = palettes.length; palettes.push(baseElementPal); }
    surf.activeTint = elTint;
    baseElement.decorate(surf, surf.edgePoints, { ...ctxBase, rng: mulberry32((layer.seed || 7) * 31 + f * 977) });
    fieldsDirty = true;
    distValid = false;
  }

  for (let ti = 0; ti < traits.length; ti++) {
    const t = traits[ti];
    if (t.needsFields && (fieldsDirty || (t.needsDist && !distValid))) {
      surf.computeFields(10, t.needsDist);
      fieldsDirty = false;
      distValid = t.needsDist;
    }
    const element = t.bound || baseElement;
    let tintSlot = 0;
    if (t.boundPal) { tintSlot = palettes.length; palettes.push(t.boundPal); }
    surf.activeTint = tintSlot;
    surf.activeZone = 0;
    t.def.apply(surf, {
      ...ctxBase,
      element,
      state: layerStates[t.slot.instanceId] || (layerStates[t.slot.instanceId] = {}),
      rng: mulberry32((layer.seed || 7) * 131 + f * 7919 + tintSlot * 17)
    }, t.params);
    fieldsDirty = true;
    distValid = false;
  }

  let wroteBack = false;
  if (outFront) {
    wroteBack = composeSurface(surf, palettes, outFront, outBack, 0.85);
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
function validateRenderDims(project) {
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

// @section render_clip | 全片确定性多图层渲染（支持单层直写与 LRU 缓存）
/**
 * Full-clip deterministic render. Pass an optional `layerCache` Map to reuse
 * unchanged sibling layers across edits (LRU bounded to 48 entries).
 */
export function renderClip(project, registry, layerCache = null) {
  const { W, H, N } = validateRenderDims(project);
  const rawFps = project.clip.fps;
  const fps = Number.isFinite(rawFps) && rawFps > 0 ? rawFps : 24;
  const layers = (project.layers || []).filter(l => !l.hidden);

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
    // Fast path: single uncached layer renders directly into output frames (zero intermediate alloc / blendOver)
    if (layers.length === 1 && !layerCache) {
      const prep = prepareLayer(layers[0], registry);
      const layerStates = {};
      for (let f = 0; f < N; f++) {
        const res = renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, frames[f].front, frames[f].back, registry);
        if (res) telemetry.push(res.tele);
      }
      return { width: W, height: H, frameCount: N, fps, frames, telemetry };
    }

    // Scratch buffers for uncached multi-layer path
    let scratchF = null, scratchB = null;
    if (!layerCache && layers.length > 1) {
      scratchF = new Uint8ClampedArray(bufBytes);
      scratchB = new Uint8ClampedArray(bufBytes);
    }

    for (let li = 0; li < layers.length; li++) {
      const layer = layers[li];
      const key = layerCache ? layerCacheKey(layer, W, H, N, fps, registry) : null;
      let cached = key ? layerCache.get(key) : null;

      if (!layerCache) {
        const prep = prepareLayer(layer, registry);
        const layerStates = {};
        if (li === 0) {
          // First layer writes directly into output frames
          for (let f = 0; f < N; f++) {
            const res = renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, frames[f].front, frames[f].back, registry);
            if (res) telemetry.push(res.tele);
          }
        } else {
          for (let f = 0; f < N; f++) {
            scratchF.fill(0);
            scratchB.fill(0);
            const res = renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, scratchF, scratchB, registry);
            if (!res) continue;
            blendOver(frames[f].front, scratchF);
            if (res.wroteBack) blendOver(frames[f].back, scratchB);
            telemetry.push(res.tele);
          }
        }
        continue;
      }

      if (!cached) {
        const prep = prepareLayer(layer, registry);
        const layerStates = {};
        const lFrames = new Array(N);
        const lTele = [];
        for (let f = 0; f < N; f++) {
          const lf = new Uint8ClampedArray(bufBytes);
          const lb = new Uint8ClampedArray(bufBytes);
          const res = renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, lf, lb, registry);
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

// @section render_clip_frame | 交互式单帧快速预览渲染
/**
 * Ultra-fast single-frame preview for interactive curve/target/slider dragging.
 * Only renders `targetFrame` (plus warm-up frames for stateful traits such as afterimage / shock_rings).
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
    let lf = null, lb = null;
    if (layers.length > 1) {
      lf = new Uint8ClampedArray(bufBytes);
      lb = new Uint8ClampedArray(bufBytes);
    }
    for (let li = 0; li < layers.length; li++) {
      const layer = layers[li];
      const prep = prepareLayer(layer, registry);
      const layerStates = {};
      if (prep.hasStateful) {
        let layerStart = 0;
        if (prep.kind === "custom_shape") {
          const curves = layer.curves || layer.customShape?.curves || [];
          const starts = curves.filter(c => c && Number.isFinite(c.frameStart)).map(c => c.frameStart);
          layerStart = starts.length ? Math.max(0, Math.min(...starts)) : 0;
        } else if (prep.kind !== "emitter") {
          layerStart = Math.max(0, Number.isFinite(layer.frameStart) ? Math.floor(layer.frameStart) : 0);
        }
        const startF = prep.warmupFromStart
          ? layerStart
          : Math.max(layerStart, fTarget - Math.max(3, prep.warmupFrames));
        for (let f = startF; f < fTarget; f++) {
          // Warmup frames only update trait state; skip RGBA compositing
          renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, null, null, registry);
        }
      }
      if (li === 0) {
        renderPreparedLayerFrame(prep, fTarget, project, surf, tmpSurf, layerStates, front, back, registry);
      } else {
        lf.fill(0);
        lb.fill(0);
        const res = renderPreparedLayerFrame(prep, fTarget, project, surf, tmpSurf, layerStates, lf, lb, registry);
        if (res) {
          blendOver(front, lf);
          if (res.wroteBack) blendOver(back, lb);
        }
      }
    }
  } finally {
    releaseSurfaces(pair);
  }

  return { front, back };
}
