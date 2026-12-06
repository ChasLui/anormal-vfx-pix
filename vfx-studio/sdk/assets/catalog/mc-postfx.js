import { STYLE_VARIANTS_99, clampStep } from "./shared.js";

// @section mc_postfx_variant_meta | 构建单个参数化 MC 3D 后处理节点的轻量元数据
export function buildMcPostFxVariantMeta(base, variantIdx) {
  const st = STYLE_VARIANTS_99[variantIdx];
  const id = `${base.id}_${st.slug}`;
  return {
    id,
    type: "mc_postfx",
    name: `${base.name}·${st.label}`,
    description: `${base.description || base.name}（${st.label}后处理预设）`,
    family: base.id,
    baseId: base.id,
    curated: false,
    tags: ["variant", "mc_postfx", "3d", base.stage || "bloom", base.id, st.groupSlug, st.modSlug]
  };
}

// @section materialize_mc_postfx_variant | 按需物化单个参数化 MC 3D 后处理资产
export function materializeMcPostFxVariant(base, variantIdx, meta) {
  const st = STYLE_VARIANTS_99[variantIdx];
  const params = {};
  const entries = Object.entries(base.params || {});

  for (let i = 0; i < entries.length; i++) {
    const [k, spec] = entries[i];
    if (spec.type === "select" && Array.isArray(spec.options) && spec.options.length > 0) {
      const chosen = spec.options[(variantIdx + st.gi + i) % spec.options.length];
      params[k] = {
        ...spec,
        options: spec.options.map(o => ({ ...o })),
        value: chosen.value
      };
    } else if (spec.type === "range") {
      const min = Number.isFinite(spec.min) ? spec.min : 0;
      const max = Number.isFinite(spec.max) ? spec.max : 1;
      const step = Number.isFinite(spec.step) && spec.step > 0 ? spec.step : 0.05;
      const span = Math.max(0, max - min);
      const u = ((st.gi * 17 + st.mi * 7 + i * 31 + variantIdx * 3) % 97) / 96;
      const raw = min + span * (0.12 + u * 0.76);
      const value = clampStep(raw, min, max, step);
      params[k] = { ...spec, value };
    } else {
      params[k] = { ...spec };
    }
  }

  return {
    id: meta.id,
    type: "mc_postfx",
    name: meta.name,
    tag: base.tag || "PostFX",
    stage: base.stage,
    description: meta.description,
    family: meta.family,
    baseId: meta.baseId,
    basePostFxId: base.id,
    curated: false,
    tags: meta.tags.slice(),
    params
  };
}
