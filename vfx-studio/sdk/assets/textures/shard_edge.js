/**
 * 晶刃破片 — Sharp directional faceted crystal shards with lit bevels vs dark back-facets.
 */
import { fbm2, hash2 } from "../../core/math.js";
import { standardTimeline } from "../../core/timeline.js";

let _seS = NaN, _seSeed = NaN, _sePos = 0, _seSeg = 0, _seLocal = 0, _seH = 0;

export default {
  id: "shard_edge",
  type: "texture",
  name: "晶刃破片",
  description: "硬切面棱晶锯齿带，明暗双切面立体反光，消散时整块碎晶崩落",
  darkRim: true,
  audio: { material: "glass" },
  timeline: (life, revealFrac) => standardTimeline(life, revealFrac, { headPow: 2.9, hold: 0.12, thinOut: 0.22 }),
  // @section sample | 采样晶刃锯齿切面（沿弧段缓存复用）
  sample({ s, v, rel, erode, seed }) {
    let local, h;
    if (s === _seS && seed === _seSeed) {
      local = _seLocal;
      h = _seH;
    } else {
      const pos = s * 15 + fbm2(s * 3.5, 0.5, seed) * 1.6;
      const seg = Math.floor(pos);
      local = pos - seg;
      h = hash2(seg, 7, seed);
      _seS = s; _seSeed = seed; _sePos = pos; _seSeg = seg; _seLocal = local; _seH = h;
    }
    if (h < erode * 1.15 - rel * 0.18) return 0;

    // Asymmetric jagged crystal tooth pointing outward toward v = 1
    const apex = 0.35 + h * 0.35;
    const slope = local < apex ? local / apex : (1 - local) / Math.max(0.01, 1 - apex);
    const toothDepth = 0.28 + slope * (0.52 + h * 0.24);
    const distFromOuter = 1 - v;
    if (distFromOuter > toothDepth) return 0;

    // Directional 3D pixel facet shading: leading face bright (5/6), back face cool dark (2/3)
    const leadingFace = local >= apex;
    if (distFromOuter < 0.08 || Math.abs(local - apex) < 0.06) return 6;
    if (distFromOuter > toothDepth - 0.12) return 1; // crisp dark crystal base
    return leadingFace ? (distFromOuter < 0.35 ? 5 : 4) : (distFromOuter < 0.32 ? 3 : 2);
  }
};
