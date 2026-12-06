import { clamp, mulberry32 } from "../../core/math.js";
import { STYLE_VARIANTS_99, clampStep } from "./shared.js";

const STATEFUL_BASE_TRAITS = new Set(["afterimage", "shock_rings"]);
const NEEDS_FIELDS_BASE_TRAITS = new Set([
  "edge_crackle", "fbm_erosion", "cross_flare",
  "speed_lines", "gravity_pull", "runic_orbit"
]);
const NO_DIST_BASE_TRAITS = new Set(["fbm_erosion", "cross_flare"]);

// @section trait_variant_meta | 构建单个参数化修饰特性的轻量元数据
export function buildTraitVariantMeta(base, variantIdx) {
  const st = STYLE_VARIANTS_99[variantIdx];
  const id = `${base.id}_${st.slug}`;
  return {
    id,
    type: "trait",
    name: `${base.name}·${st.label}`,
    description: `${base.description || base.name}（${st.label}特性调校）`,
    family: base.id,
    baseId: base.id,
    curated: false,
    tags: ["variant", "trait", base.stage || "overlay", base.id, st.groupSlug, st.modSlug]
  };
}

// @section calibrate_trait_params | 为特性变体在严格参数边界内生成确定性默认参数表
function calibrateTraitParams(baseParams, st, variantIdx) {
  const out = {};
  const entries = Object.entries(baseParams || {});
  for (let i = 0; i < entries.length; i++) {
    const [k, spec] = entries[i];
    const min = Number.isFinite(spec.min) ? spec.min : 0;
    const max = Number.isFinite(spec.max) ? spec.max : 1;
    const step = Number.isFinite(spec.step) && spec.step > 0 ? spec.step : 0.05;
    const span = Math.max(0, max - min);
    const u = ((st.gi * 11 + st.mi * 7 + i * 37 + variantIdx * 3) % 97) / 96;
    const target = min + span * (0.12 + u * 0.76);
    const value = clampStep(target, min, max, step);
    out[k] = { ...spec, value };
  }
  return out;
}

// @section materialize_trait_variant | 按需物化单个确定性参数化修饰特性资产
export function materializeTraitVariant(base, variantIdx, meta) {
  const st = STYLE_VARIANTS_99[variantIdx];
  const params = calibrateTraitParams(base.params, st, variantIdx);
  const defaultValues = {};
  for (const [k, spec] of Object.entries(params)) {
    defaultValues[k] = spec.value;
  }

  const stateful = STATEFUL_BASE_TRAITS.has(base.id) || base.stateful === true;
  const needsFields = NEEDS_FIELDS_BASE_TRAITS.has(base.id) || base.needsFields === true;
  const needsDist = needsFields && !NO_DIST_BASE_TRAITS.has(base.id);
  const seedOffset = st.seedOffset;
  const accentMode = (variantIdx % 4 === 0 && !stateful) ? ((variantIdx >> 2) % 3) + 1 : 0;
  const baseApply = base.apply;

  return {
    id: meta.id,
    type: "trait",
    stage: base.stage,
    name: meta.name,
    description: meta.description,
    family: meta.family,
    baseId: meta.baseId,
    baseTraitId: base.id,
    audioTraitId: base.id,
    curated: false,
    tags: meta.tags.slice(),
    stateful,
    needsFields,
    needsDist,
    params,
    apply(surf, ctx, p) {
      const effParams = {};
      for (const [k, spec] of Object.entries(params)) {
        const raw = p && p[k] !== undefined && Number.isFinite(p[k]) ? p[k] : defaultValues[k];
        effParams[k] = clamp(raw, spec.min, spec.max);
      }

      const nextSeed = ((ctx?.seed | 0) + seedOffset) | 0;
      const frame = ctx?.frame | 0;
      const vCtx = {
        ...ctx,
        seed: nextSeed,
        rng: mulberry32(((Math.imul(nextSeed, 131) + Math.imul(frame, 7919) + seedOffset * 17) >>> 0))
      };

      baseApply(surf, vCtx, effParams);

      if (accentMode > 0) {
        const b = surf.scanBounds();
        if (b.minX <= b.maxX) {
          const aRng = mulberry32(((Math.imul(nextSeed, 257) + Math.imul(frame, 1009) + accentMode * 91) >>> 0));
          const cx = (b.minX + b.maxX) * 0.5;
          const cy = (b.minY + b.maxY) * 0.5;
          if (accentMode === 1) {
            const gx = cx + (aRng() - 0.5) * Math.max(4, (b.maxX - b.minX) * 0.45);
            const gy = cy + (aRng() - 0.5) * Math.max(4, (b.maxY - b.minY) * 0.45);
            surf.glint(gx, gy, 2 + ((aRng() * 3) | 0), 2 + ((aRng() * 2) | 0));
          } else if (accentMode === 2) {
            for (let k = 0; k < 3; k++) {
              const px = b.minX + aRng() * Math.max(1, b.maxX - b.minX);
              const py = b.minY + aRng() * Math.max(1, b.maxY - b.minY);
              surf.put(px, py, k === 0 ? 6 : 5);
            }
          } else if (accentMode === 3) {
            surf.addLight(cx, cy, Math.max(4, (b.maxX - b.minX) * 0.28), 0.22);
          }
        }
      }
    }
  };
}
