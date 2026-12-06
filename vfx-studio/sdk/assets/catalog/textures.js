import { clamp, fastSin } from "../../core/math.js";
import { standardTimeline } from "../../core/timeline.js";
import { STYLE_VARIANTS_99, VALID_AUDIO_MATERIALS } from "./shared.js";

const TEXTURE_MATERIAL_ALT = Object.freeze({
  steel: ["steel", "arc", "glass", "air"],
  air: ["air", "steel", "flame", "glass"],
  arc: ["arc", "steel", "glass", "blast"],
  flame: ["flame", "blast", "air", "arc"],
  glass: ["glass", "steel", "arc", "air"]
});

// @section texture_variant_meta | 构建单个参数化笔触的轻量元数据
export function buildTextureVariantMeta(base, variantIdx) {
  const st = STYLE_VARIANTS_99[variantIdx];
  const baseMat = base.audio?.material || "steel";
  const altList = TEXTURE_MATERIAL_ALT[baseMat] || VALID_AUDIO_MATERIALS;
  const material = (st.mi % 3 === 0) ? baseMat : altList[(st.gi + st.mi) % altList.length];
  const id = `${base.id}_${st.slug}`;
  return {
    id,
    type: "texture",
    name: `${base.name}·${st.label}`,
    description: `${base.description || base.name}（${st.label}笔触变体）`,
    family: base.id,
    baseId: base.id,
    curated: false,
    tags: ["variant", "texture", base.id, material, st.groupSlug, st.modSlug]
  };
}

// @section materialize_texture_variant | 按需物化单个确定性参数化笔触资产
export function materializeTextureVariant(base, variantIdx, meta) {
  const st = STYLE_VARIANTS_99[variantIdx];
  const baseMat = base.audio?.material || "steel";
  const altList = TEXTURE_MATERIAL_ALT[baseMat] || VALID_AUDIO_MATERIALS;
  const material = (st.mi % 3 === 0) ? baseMat : altList[(st.gi + st.mi) % altList.length];

  const seedOffset = st.seedOffset;
  const headPow = clamp(2.0 + (st.gi % 5) * 0.35 + (st.mi % 3) * 0.15, 1.6, 3.8);
  const hold = clamp(0.06 + (st.mi % 6) * 0.025, 0.05, 0.22);
  const thinOut = clamp(0.28 + ((st.gi + st.mi) % 6) * 0.06, 0.24, 0.64);
  const tailReach = clamp(0.92 + (st.mi % 3) * 0.04, 0.90, 1.0);
  const useCustomTimeline = (variantIdx % 3) !== 0;

  const sFreq = 4.0 + (st.gi % 5) * 2.2;
  const vFreq = 3.0 + (st.mi % 5) * 1.8;
  const sAmp = 0.018 + (st.mi % 4) * 0.012;
  const vAmp = 0.022 + (st.gi % 4) * 0.014;
  const phase = (variantIdx + 1) * 0.6180339;
  const erodeMul = clamp(0.75 + (st.mi % 5) * 0.09, 0.72, 1.15);
  const lvBoost = (variantIdx % 5 === 1) ? 1 : ((variantIdx % 5 === 3) ? -1 : 0);
  const edgeHighlight = (variantIdx % 4 === 2);
  const darkRim = (variantIdx % 7 === 0) ? !Boolean(base.darkRim) : Boolean(base.darkRim);
  const baseTimeline = base.timeline;
  const baseSample = base.sample;

  return {
    id: meta.id,
    type: "texture",
    name: meta.name,
    description: meta.description,
    family: meta.family,
    baseId: meta.baseId,
    baseTextureId: base.id,
    curated: false,
    tags: meta.tags.slice(),
    darkRim,
    audio: { material },
    timeline(life, revealFrac) {
      if (useCustomTimeline) {
        return standardTimeline(life, revealFrac, { headPow, hold, thinOut, tailReach });
      }
      const tl = baseTimeline(life, revealFrac);
      const nextErode = clamp((tl.erode || 0) * erodeMul, 0, 1);
      const nextHead = clamp(tl.head, 0, 1);
      const nextTail = clamp(Math.min(nextHead, tl.tail), 0, nextHead);
      return {
        life: tl.life ?? life,
        reveal: clamp(tl.reveal ?? 0, 0, 1),
        head: nextHead,
        tail: nextTail,
        thin: Math.max(0.15, tl.thin ?? (1 - thinOut * nextErode)),
        erode: nextErode
      };
    },
    sample(ctx) {
      const s = ctx.s;
      const v = ctx.v;
      const life = ctx.life;
      const sW = clamp(s + fastSin(v * vFreq + phase + life * 2.1) * sAmp, 0, 1);
      const vW = clamp(v + fastSin(s * sFreq + phase * 1.3 - life * 1.7) * vAmp, 0, 1);
      const rawLv = baseSample({
        s: sW,
        v: vW,
        rel: ctx.rel,
        cross: ctx.cross,
        life,
        erode: clamp((ctx.erode || 0) * erodeMul, 0, 1),
        reveal: ctx.reveal,
        seed: ((ctx.seed | 0) + seedOffset) | 0
      });
      if (!(rawLv > 0)) return 0;
      let lv = (rawLv | 0) + lvBoost;
      if (edgeHighlight && v > 0.86 && ctx.rel > 0.25 && (ctx.erode || 0) < 0.55) {
        lv = lv < 6 ? lv + 1 : 6;
      }
      return lv < 1 ? 1 : (lv > 6 ? 6 : lv);
    }
  };
}
