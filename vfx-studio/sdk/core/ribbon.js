/**
 * High-Craft Asymmetric Ribbon Geometry + Organic Pixel Rasterizer.
 *   s : arc-length along path (0 = start -> 1 = end)
 *   v : cross-section (0 = trailing inner edge -> 1 = leading sharp cutting edge)
 * Adds razor-sharp tip tapering + subtle organic FBM width modulation so slashes
 * never look like flat mechanical compass arcs.
 */
import { ArcCurve } from "./bezier.js";
import { clamp, fbm2, lerp } from "./math.js";
import { wasmRasterizeRibbon } from "./wasm-pixel.js";
import crescentBladeTex from "../assets/textures/crescent_blade.js";
import flameRibbonTex from "../assets/textures/flame_ribbon.js";
import inkBrushTex from "../assets/textures/ink_brush.js";
import arcLightningTex from "../assets/textures/arc_lightning.js";
import shardEdgeTex from "../assets/textures/shard_edge.js";

const BUILTIN_TEX_ID = new Map([
  [crescentBladeTex.sample, 1],
  [flameRibbonTex.sample, 2],
  [inkBrushTex.sample, 3],
  [arcLightningTex.sample, 4],
  [shardEdgeTex.sample, 5]
]);

// @section envelope | 计算刀光沿弧长宽度包络曲线
export function envelope(s, w) {
  const peakAt = clamp(w.peakAt ?? 0.56, 0.08, 0.92);
  const start = clamp(w.start ?? 0.06), end = clamp(w.end ?? 0.12);
  if (s <= peakAt) {
    const u = s / peakAt;
    return lerp(start, 1, Math.pow(Math.sin((u * Math.PI) * 0.5), 0.78));
  }
  const u = (s - peakAt) / (1 - peakAt);
  return lerp(1, end, Math.pow(u, 1.45));
}

// @section build_ribbon | 构建内外弧长曲线几何体
export function buildRibbon(geom) {
  return {
    geom,
    outer: new ArcCurve(geom.center),
    inner: geom.mode === "dual" && Array.isArray(geom.inner) && geom.inner.length === 4 ? new ArcCurve(geom.inner) : null
  };
}

// @section edges_at_into | 零分配计算指定弧长处的内外边缘点
function edgesAtInto(rb, s, thin, out, tmpOuter = null, tmpInner = null) {
  const g = rb.geom;
  const o = rb.outer.atInto(s, tmpOuter || { x: 0, y: 0, tx: 0, ty: 0 });
  const k = envelope(s, g.width) * thin;
  if (rb.inner) {
    const i = rb.inner.atInto(s, tmpInner || { x: 0, y: 0, tx: 0, ty: 0 });
    out.ox = o.x; out.oy = o.y;
    out.ix = lerp(o.x, i.x, k); out.iy = lerp(o.y, i.y, k);
    out.tx = o.tx; out.ty = o.ty; out.cx = o.x; out.cy = o.y;
    return out;
  }
  const sign = g.flip ? -1 : 1;
  const nx = -o.ty * sign, ny = o.tx * sign;
  const W = (g.width.peak ?? 12) * k;
  const b = clamp(g.bias ?? 0.25);
  out.ox = o.x + nx * W * b; out.oy = o.y + ny * W * b;
  out.ix = o.x - nx * W * (1 - b); out.iy = o.y - ny * W * (1 - b);
  out.tx = o.tx; out.ty = o.ty; out.cx = o.x; out.cy = o.y;
  return out;
}

// @section edges_at | 返回指定弧长处的内外边缘对象
export function edgesAt(rb, s, thin = 1) {
  return edgesAtInto(rb, s, thin, { ox: 0, oy: 0, ix: 0, iy: 0, tx: 0, ty: 0, cx: 0, cy: 0 });
}

// @section ribbon_outline | 采样条带内外轮廓点集
export function ribbonOutline(rb, steps = 48) {
  const outer = [], inner = [];
  const edge = { ox: 0, oy: 0, ix: 0, iy: 0, tx: 0, ty: 0, cx: 0, cy: 0 };
  const tmpOuter = { x: 0, y: 0, tx: 0, ty: 0 };
  const tmpInner = { x: 0, y: 0, tx: 0, ty: 0 };
  for (let i = 0; i <= steps; i++) {
    const e = edgesAtInto(rb, i / steps, 1, edge, tmpOuter, tmpInner);
    outer.push([e.ox, e.oy]);
    inner.push([e.ix, e.iy]);
  }
  return { outer, inner };
}

// @section rasterize_ribbon | 光栅化刀光条带并内联写入白模与光晕
export function rasterizeRibbon(surf, rb, texture, tl, opts = {}) {
  const span = tl.head - tl.tail;
  if (span < 0.004) return null;
  const len = rb.outer.length;
  const ds = 1 / Math.max(24, len * 3.0);
  const seed = opts.seed ?? 1;
  const seed5 = seed + 5;
  const z = opts.zSplit;
  const zEnabled = Boolean(z && z.enabled);
  const zBackFirst = zEnabled ? Boolean(z.backFirst) : false;
  const zAt = zEnabled ? z.at : 0;
  const tail = tl.tail, head = tl.head, headEnd = head + 1e-6;
  const thin = tl.thin;
  const life = tl.life;
  const erode = tl.erode;
  const reveal = tl.reveal;
  const life25 = life * 2.5;
  const tmpOuter = { x: 0, y: 0, tx: 0, ty: 0 };
  const tmpInner = { x: 0, y: 0, tx: 0, ty: 0 };
  const edge = { ox: 0, oy: 0, ix: 0, iy: 0, tx: 0, ty: 0, cx: 0, cy: 0 };
  let maxCross = 0;

  // @section rasterize_ribbon:wasm_fused | 内置纹理融合光栅化快路径与回退
  const builtinTexId = texture && typeof texture.sample === "function" ? (BUILTIN_TEX_ID.get(texture.sample) || 0) : 0;
  const wasmMaxCross = builtinTexId > 0
    ? wasmRasterizeRibbon(surf, rb, builtinTexId, tl, seed, zEnabled, zBackFirst, zAt)
    : null;

  if (wasmMaxCross !== null) {
    maxCross = wasmMaxCross;
  } else {
    const { w, h, level, tint, zone: zoneArr, flowX, flowY, ucoord, activeTint } = surf;
    const wm1 = w - 1, hm1 = h - 1;
    let fMinY = h, fMaxY = -1;
    let uMinY = h, uMaxY = -1;
    const sampleCtx = { s: 0, v: 0, rel: 0, cross: 0, life, erode, reveal, seed };
    const sampleFn = texture.sample;

    for (let s = tail; s <= headEnd; s += ds) {
      const rel = clamp((s - tail) / span);
      // Razor-sharp dynamic whip taper at live tail (rel -> 0) and leading tip (rel -> 1)
      const tipTaper = Math.pow(Math.sin(Math.min(1, rel * 1.02) * Math.PI), 0.42);
      const tailPinch = rel < 0.22 ? lerp(0.15, 1.0, rel / 0.22) : 1.0;
      const headSharp = rel > 0.88 ? lerp(1.0, 0.22, (rel - 0.88) / 0.12) : 1.0;
      const wob = 0.86 + 0.28 * fbm2(s * 12, life25, seed5);
      const localThin = thin * clamp(tipTaper * 0.45 + tailPinch * headSharp * 0.65, 0.08, 1.15) * wob;

      const e = edgesAtInto(rb, s, localThin, edge, tmpOuter, tmpInner);
      const ix0 = e.ix, iy0 = e.iy;
      const dx = e.ox - ix0, dy = e.oy - iy0;
      const cross = Math.sqrt(dx * dx + dy * dy);
      if (cross < 0.4) continue;
      if (cross > maxCross) maxCross = cross;
      const vs = Math.max(3, Math.ceil(cross * 2.4));
      const back = zEnabled && (zBackFirst ? s < zAt : s > zAt);
      const zone = back ? 1 : 0;
      const etx = e.tx, ety = e.ty;
      const hasFlow = Boolean(etx || ety);
      const hasU = s >= 0;
      sampleCtx.s = s;
      sampleCtx.rel = rel;
      sampleCtx.cross = cross;

      for (let k = 0; k <= vs; k++) {
        const v = k / vs;
        sampleCtx.v = v;
        let lv = sampleFn(sampleCtx);
        if (!(lv > 0)) continue;
        if (back) lv = lv > 1 ? lv - 1 : 1;
        const xi = Math.round(ix0 + dx * v);
        const yi = Math.round(iy0 + dy * v);
        if (xi < 1 || yi < 1 || xi >= wm1 || yi >= hm1) continue;
        const idx = yi * w + xi;
        let ilv = lv | 0;
        if (ilv > 6) ilv = 6;
        if (ilv > level[idx]) {
          level[idx] = ilv;
          tint[idx] = activeTint;
          zoneArr[idx] = zone;
          if (hasFlow) {
            flowX[idx] = etx;
            flowY[idx] = ety;
            if (yi < fMinY) fMinY = yi;
            if (yi > fMaxY) fMaxY = yi;
          }
          if (hasU) {
            ucoord[idx] = s;
            if (yi < uMinY) uMinY = yi;
            if (yi > uMaxY) uMaxY = yi;
          }
        }
      }
    }
    if (fMinY < surf._fMinY) surf._fMinY = fMinY;
    if (fMaxY > surf._fMaxY) surf._fMaxY = fMaxY;
    if (uMinY < surf._uMinY) surf._uMinY = uMinY;
    if (uMaxY > surf._uMaxY) surf._uMaxY = uMaxY;
  }

  // Crisp dark silhouette anchor framing the slash against any game background
  if (texture.darkRim !== false) surf.addDarkRim(3);

  // Budgeted localized glow strictly near the hot cutting front (never washes out whole arc!)
  const glowPower = (1 - erode * 0.85) * 0.55;
  if (glowPower > 0.06) {
    const h0 = edgesAtInto(rb, clamp(head), thin, edge, tmpOuter, tmpInner);
    surf.addLight(h0.ox, h0.oy, 9, 0.62 * glowPower);
    const h1 = edgesAtInto(rb, clamp(lerp(tail, head, 0.72)), thin, edge, tmpOuter, tmpInner);
    surf.addLight((h1.ox + h1.ix) * 0.5, (h1.oy + h1.iy) * 0.5, 11, 0.42 * glowPower);
  }

  const he = edgesAtInto(rb, clamp(head), thin, edge, tmpOuter, tmpInner);
  const hdx = he.ox - he.ix, hdy = he.oy - he.iy;
  return {
    headX: he.ox, headY: he.oy,
    head, tail,
    width: Math.sqrt(hdx * hdx + hdy * hdy),
    maxWidth: maxCross,
    erode: tl.erode,
    length: len
  };
}
