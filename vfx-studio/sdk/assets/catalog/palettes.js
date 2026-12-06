import { derivePaletteColors } from "../../core/palette-derive.js";
import { STYLE_VARIANTS_99, ensureMonotonicRamp } from "./shared.js";

// @section palette_variant_meta | 构建单个谐波派生色板的轻量元数据
export function buildPaletteVariantMeta(base, variantIdx) {
  const st = STYLE_VARIANTS_99[variantIdx];
  const id = `${base.id}_${st.slug}`;
  return {
    id,
    type: "palette",
    name: `${base.name}·${st.label}`,
    description: `${base.description || base.name}（${st.label}谐波色阶派生）`,
    family: base.id,
    baseId: base.id,
    curated: false,
    tags: ["variant", "palette", base.id, st.groupSlug, st.modSlug]
  };
}

// @section materialize_palette_variant | 按需物化单个亮度单调七阶色板资产
export function materializePaletteVariant(base, variantIdx, meta) {
  const st = STYLE_VARIANTS_99[variantIdx];
  const derived = derivePaletteColors(base.colors, {
    hueShift: st.hueShift,
    saturation: st.saturation,
    temperature: st.temperature,
    contrast: st.contrast,
    lightShift: st.lightShift,
    invert: false,
    monotonic: true
  });
  const colors = ensureMonotonicRamp(derived);
  return {
    id: meta.id,
    type: "palette",
    name: meta.name,
    description: meta.description,
    family: meta.family,
    baseId: meta.baseId,
    curated: false,
    tags: meta.tags.slice(),
    colors
  };
}
