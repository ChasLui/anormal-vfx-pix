/**
 * Unified Multi-Layer VFX Pipeline (V6.3 — Performance Optimized)
 * - Hoists Bézier ribbon construction outside the frame loop
 * - Reuses scratch IndexSurface for body spatial transforms (zero per-frame alloc)
 * - Lazy BFS distance-field computation (skips unnecessary computeFields passes)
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

const NEEDS_FIELDS_TRAITS = new Set(["edge_crackle", "fbm_erosion"]);
const STATEFUL_TRAITS = new Set(["afterimage"]);

export function resolveLayerPalette(layer, registry) {
  if (layer.paletteId) {
    const p = registry.get("palette", layer.paletteId);
    if (p) return p.rgb;
  }
  return registry.get("palette", WHITE_BOX_PALETTE).rgb;
}

export function layerLife(layer, frame) {
  const n = Math.max(1, layer.frameEnd - layer.frameStart + 1);
  const i = frame - layer.frameStart;
  return {
    life: (i + 0.55) / n,
    revealFrac: clamp((layer.peakFrame - layer.frameStart + 0.55) / n, 0.08, 0.95)
  };
}

export function sortedTraitSlots(layer, registry) {
  return (layer.traits || [])
    .map(slot => ({ slot, def: registry.get("trait", slot.traitId) }))
    .filter(x => x.def)
    .sort((a, b) => TRAIT_STAGES.indexOf(a.def.stage) - TRAIT_STAGES.indexOf(b.def.stage));
}

export function traitParams(def, slot) {
  const out = {};
  for (const [k, spec] of Object.entries(def.params)) out[k] = slot.params?.[k] ?? spec.value;
  return out;
}

function blendOver(dst, src) {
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

function prepareLayer(layer, registry) {
  const basePal = resolveLayerPalette(layer, registry);
  const baseElement = layer.elementId ? registry.get("element", layer.elementId) : null;
  const baseElementPal = layer.elementPaletteId ? (registry.get("palette", layer.elementPaletteId)?.rgb || null) : null;
  const traits = sortedTraitSlots(layer, registry).map(({ slot, def }) => ({
    slot,
    def,
    params: traitParams(def, slot),
    bound: slot.elementId ? registry.get("element", slot.elementId) : null,
    boundPal: slot.paletteId ? (registry.get("palette", slot.paletteId)?.rgb || null) : null,
    needsFields: NEEDS_FIELDS_TRAITS.has(def.id)
  }));
  const kind = layer.kind || "ribbon";
  const isBody = kind === "body";
  const isRibbon = kind === "ribbon" || kind === "curve";
  const body = isBody ? registry.get("body", layer.bodyId) : null;
  const tex = isRibbon
    ? (registry.get("texture", layer.textureId) || registry.get("texture", DEFAULT_TEXTURE))
    : ((kind === "projectile" || kind === "beam") && layer.textureId ? registry.get("texture", layer.textureId) : null);
  const ribbon = isRibbon ? buildRibbon(layer.geometry) : null;
  const motionObj = layer.motion || layer.projectile?.motion || layer.emitter?.motion || null;
  const motionCurve = (motionObj && motionObj.points?.length === 4 && (motionObj.enabled || layer.projectile?.path === "curve"))
    ? new ArcCurve(motionObj.points)
    : null;
  const hasStateful = traits.some(t => STATEFUL_TRAITS.has(t.def.id));
  return { layer, kind, isBody, isRibbon, body, tex, ribbon, motionObj, motionCurve, basePal, baseElement, baseElementPal, traits, hasStateful };
}

function applyMotionEasing(u, easing) {
  const t = clamp(u, 0, 1);
  if (easing === "accel") return t * t;
  if (easing === "easeOut") return easeOutCubic(t);
  if (easing === "easeInOut") return easeInOutCubic(t);
  return t;
}

function renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, outFront, outBack, registry) {
  const { layer, kind, isBody, body, tex, ribbon, motionObj, motionCurve, basePal, baseElement, baseElementPal, traits } = prep;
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
        for (let y = 1; y < H - 1; y++) {
          const sy = Math.round((y - cy - oy) * inv + cy);
          if (sy < 1 || sy >= H - 1) continue;
          const sRow = sy * W, dRow = y * W;
          for (let x = 1; x < W - 1; x++) {
            const sx = Math.round((x - cx - ox) * inv + cx);
            if (sx < 1 || sx >= W - 1) continue;
            const si = sRow + sx;
            const lv = tmpSurf.level[si];
            if (lv > 0) surf.put(x, y, lv, tmpSurf.flowX[si], tmpSurf.flowY[si], -1, tmpSurf.zone[si]);
            if (tmpSurf.light[si] > 0.05) surf.light[dRow + x] += tmpSurf.light[si];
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

  if (baseElement) {
    surf.computeFields(10);
    fieldsDirty = false;
    let elTint = 0;
    if (baseElementPal) { elTint = palettes.length; palettes.push(baseElementPal); }
    surf.activeTint = elTint;
    baseElement.decorate(surf, surf.edgePoints, { ...ctxBase, rng: mulberry32((layer.seed || 7) * 31 + f * 977) });
    fieldsDirty = true;
  }

  for (const t of traits) {
    if (t.needsFields && fieldsDirty) {
      surf.computeFields(10);
      fieldsDirty = false;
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
  }

  composeSurface(surf, palettes, outFront, outBack, 0.85);
  return { layerId: layer.id, frame: f, impact, ...tele };
}

function layerCacheKey(layer, W, H, N, fps, registry) {
  const pal = resolveLayerPalette(layer, registry);
  return `${W}x${H}@${N}/${fps}|${JSON.stringify(layer)}|${pal[3]?.join(",") || ""}|${registry?.cacheKey || ""}`;
}

/**
 * Full-clip deterministic render. Pass an optional `layerCache` Map to reuse
 * unchanged sibling layers across edits (LRU bounded to 48 entries).
 */
export function renderClip(project, registry, layerCache = null) {
  const { width: W, height: H } = project.stage;
  const N = project.clip.frameCount;
  const fps = project.clip.fps || 24;
  const layers = project.layers.filter(l => !l.hidden);

  const surf = new IndexSurface(W, H);
  const tmpSurf = new IndexSurface(W, H);
  const frames = Array.from({ length: N }, () => ({
    front: new Uint8ClampedArray(W * H * 4),
    back: new Uint8ClampedArray(W * H * 4)
  }));
  const telemetry = [];

  for (const layer of layers) {
    const key = layerCache ? layerCacheKey(layer, W, H, N, fps, registry) : null;
    let cached = key ? layerCache.get(key) : null;

    if (!cached) {
      const prep = prepareLayer(layer, registry);
      const layerStates = {};
      const lFrames = new Array(N);
      const lTele = [];
      for (let f = 0; f < N; f++) {
        const lf = new Uint8ClampedArray(W * H * 4);
        const lb = new Uint8ClampedArray(W * H * 4);
        const t = renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, lf, lb, registry);
        if (t) {
          lFrames[f] = { front: lf, back: lb };
          lTele.push(t);
        } else {
          lFrames[f] = null;
        }
      }
      cached = { frames: lFrames, telemetry: lTele };
      if (layerCache && key) {
        layerCache.set(key, cached);
        if (layerCache.size > 48) {
          const oldest = layerCache.keys().next().value;
          layerCache.delete(oldest);
        }
      }
    } else if (layerCache && key) {
      // Touch LRU
      layerCache.delete(key);
      layerCache.set(key, cached);
    }

    for (let f = 0; f < N; f++) {
      const cf = cached.frames[f];
      if (!cf) continue;
      blendOver(frames[f].front, cf.front);
      blendOver(frames[f].back, cf.back);
    }
    for (const t of cached.telemetry) telemetry.push(t);
  }

  return { width: W, height: H, frameCount: N, fps, frames, telemetry };
}

/**
 * Ultra-fast single-frame preview for interactive curve/target/slider dragging.
 * Only renders `targetFrame` (plus up to 3 warm-up frames for stateful trail traits).
 */
export function renderClipFrame(project, registry, targetFrame) {
  const { width: W, height: H } = project.stage;
  const N = project.clip.frameCount;
  const fTarget = clamp(targetFrame, 0, N - 1);
  const layers = project.layers.filter(l => !l.hidden);
  const surf = new IndexSurface(W, H);
  const tmpSurf = new IndexSurface(W, H);
  const front = new Uint8ClampedArray(W * H * 4);
  const back = new Uint8ClampedArray(W * H * 4);

  for (const layer of layers) {
    const prep = prepareLayer(layer, registry);
    const layerStates = {};
    if (prep.hasStateful) {
      const startF = Math.max(layer.frameStart || 0, fTarget - 3);
      for (let f = startF; f < fTarget; f++) {
        const dummyF = new Uint8ClampedArray(W * H * 4);
        const dummyB = new Uint8ClampedArray(W * H * 4);
        renderPreparedLayerFrame(prep, f, project, surf, tmpSurf, layerStates, dummyF, dummyB, registry);
      }
    }
    const lf = new Uint8ClampedArray(W * H * 4);
    const lb = new Uint8ClampedArray(W * H * 4);
    if (renderPreparedLayerFrame(prep, fTarget, project, surf, tmpSurf, layerStates, lf, lb, registry)) {
      blendOver(front, lf);
      blendOver(back, lb);
    }
  }

  return { front, back };
}
