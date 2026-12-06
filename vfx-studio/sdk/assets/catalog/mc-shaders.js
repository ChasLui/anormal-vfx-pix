import { STYLE_VARIANTS_99, clampStep } from "./shared.js";

// @section mc_shader_variant_meta | 构建单个参数化 MC 3D 着色器的轻量元数据
export function buildMcShaderVariantMeta(base, variantIdx) {
  const st = STYLE_VARIANTS_99[variantIdx];
  const id = `${base.id}_${st.slug}`;
  return {
    id,
    type: "mc_shader",
    name: `${base.name}·${st.label}`,
    description: `${base.description || base.name}（${st.label} 3D 着色预设）`,
    family: base.id,
    baseId: base.id,
    curated: false,
    tags: ["variant", "mc_shader", "3d", base.shaderKind || base.id, base.blendMode || "additive", base.id, st.groupSlug, st.modSlug]
  };
}

// @section materialize_mc_shader_variant | 按需物化单个参数化 MC 3D 着色器资产
export function materializeMcShaderVariant(base, variantIdx, meta) {
  const st = STYLE_VARIANTS_99[variantIdx];
  const params = {};
  const entries = Object.entries(base.params || {});

  for (let i = 0; i < entries.length; i++) {
    const [k, spec] = entries[i];
    if (spec.type === "select" && Array.isArray(spec.options) && spec.options.length > 0) {
      const optIdx = (st.mi === 0)
        ? spec.options.findIndex(o => o.value === spec.value)
        : (variantIdx + st.gi * 3 + i) % spec.options.length;
      const chosen = spec.options[optIdx >= 0 ? optIdx : 0];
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
      const u = ((st.gi * 13 + st.mi * 9 + i * 29 + variantIdx * 5) % 97) / 96;
      const raw = min + span * (0.10 + u * 0.80);
      const value = clampStep(raw, min, max, step);
      params[k] = { ...spec, value };
    } else {
      params[k] = { ...spec };
    }
  }

  return {
    id: meta.id,
    type: "mc_shader",
    name: meta.name,
    tag: base.tag || "3D",
    shaderKind: base.shaderKind,
    blendMode: base.blendMode,
    description: meta.description,
    family: meta.family,
    baseId: meta.baseId,
    baseShaderId: base.id,
    curated: false,
    tags: meta.tags.slice(),
    params
  };
}
