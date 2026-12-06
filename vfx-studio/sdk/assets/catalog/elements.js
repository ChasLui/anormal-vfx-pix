import { clamp, mulberry32 } from "../../core/math.js";
import { derivePaletteColors } from "../../core/palette-derive.js";
import { STYLE_VARIANTS_99, ensureMonotonicRamp } from "./shared.js";

// @section element_variant_meta | 构建单个参数化元素微物理的轻量元数据
export function buildElementVariantMeta(base, variantIdx) {
  const st = STYLE_VARIANTS_99[variantIdx];
  const id = `${base.id}_${st.slug}`;
  return {
    id,
    type: "element",
    name: `${base.name}·${st.label}`,
    description: `${base.description || base.name}（${st.label}微物理变体）`,
    family: base.id,
    baseId: base.id,
    curated: false,
    tags: [
      "variant", "element", "粒子",
      ...(base.name ? [`${base.name}粒子`] : []),
      base.id, base.audioKit || base.id, st.groupSlug, st.modSlug
    ]
  };
}

// @section materialize_element_variant | 按需物化单个确定性参数化元素资产
export function materializeElementVariant(base, variantIdx, meta) {
  const st = STYLE_VARIANTS_99[variantIdx];
  const derivedPal = derivePaletteColors(base.palette, {
    hueShift: st.hueShift * 0.65,
    saturation: st.saturation,
    temperature: st.temperature,
    contrast: st.contrast,
    lightShift: st.lightShift,
    invert: false,
    monotonic: true
  });
  const palette = ensureMonotonicRamp(derivedPal);

  const bm = base.motion || { rise: 0, jitter: 0.5, breakup: 0.35, hollowCore: false };
  const riseDelta = ((st.mi - 5) * 0.14) + ((st.gi % 3 - 1) * 0.18);
  const jitterMul = clamp(0.65 + (st.freq - 0.65) * 0.55, 0.55, 1.55);
  const breakupDelta = ((st.gi - 4) * 0.03) + ((st.mi % 4 - 1.5) * 0.025);
  const hollowCore = (variantIdx % 11 === 5) ? !Boolean(bm.hollowCore) : Boolean(bm.hollowCore);

  const motion = {
    rise: Number(clamp(bm.rise + riseDelta, -2.6, 2.6).toFixed(3)),
    jitter: Number(clamp(bm.jitter * jitterMul + (st.mi % 3) * 0.08, 0, 3.6).toFixed(3)),
    breakup: Number(clamp(bm.breakup + breakupDelta, 0.10, 0.85).toFixed(3)),
    hollowCore
  };

  const seedOffset = st.seedOffset;
  const accentStyle = variantIdx % 5;
  const accentCount = 3 + (st.mi % 4);
  const baseDecorate = base.decorate;

  return {
    id: meta.id,
    type: "element",
    name: meta.name,
    audioKit: base.audioKit || base.id,
    description: meta.description,
    family: meta.family,
    baseId: meta.baseId,
    baseElementId: base.id,
    curated: false,
    tags: meta.tags.slice(),
    palette,
    motion,
    decorate(surf, pts, ctx) {
      if (!pts || !pts.length) return;
      const nextSeed = ((ctx?.seed | 0) + seedOffset) | 0;
      const frame = ctx?.frame | 0;
      const vCtx = {
        ...ctx,
        seed: nextSeed,
        rng: mulberry32(((Math.imul(nextSeed, 31) + Math.imul(frame, 977) + seedOffset * 13) >>> 0))
      };

      baseDecorate(surf, pts, vCtx);

      const mRng = mulberry32(((Math.imul(nextSeed, 193) + Math.imul(frame, 1301) + accentStyle * 47) >>> 0));
      const cx = surf.cx;
      const cy = surf.cy;
      const count = Math.min(accentCount, pts.length);
      for (let k = 0; k < count; k++) {
        const pt = pts[(mRng() * pts.length) | 0];
        const px = pt[0];
        const py = pt[1];
        const rx = px - cx;
        const ry = py - cy;
        const rl = Math.sqrt(rx * rx + ry * ry) || 1;
        const ox = rx / rl;
        const oy = ry / rl;
        const dist = 2.5 + mRng() * 6.5;
        const ex = px + ox * dist;
        const ey = py + oy * dist + motion.rise * 1.4;

        if (accentStyle === 0) {
          surf.put(ex, ey, 6, ox, oy);
          surf.putBehind(ex - ox, ey - oy, 4);
        } else if (accentStyle === 1) {
          surf.glint(ex, ey, 2, 2);
        } else if (accentStyle === 2) {
          surf.line(px + ox * 1.2, py + oy * 1.2, ex, ey, 5);
          surf.put(ex, ey, 6);
        } else if (accentStyle === 3) {
          surf.disk(ex, ey, 1.3, hollowCore ? 2 : 4, ox, oy);
          surf.put(ex, ey, hollowCore ? 1 : 6);
        } else {
          surf.put(ex, ey - 1, 5, ox, oy);
          surf.put(ex + 1, ey, 4);
          surf.put(ex - 1, ey, 4);
          surf.put(ex, ey + 1, 3);
          surf.put(ex, ey, 6);
        }
        if (k === 0) surf.addLight(ex, ey, 3.8, 0.24);
      }
    }
  };
}
