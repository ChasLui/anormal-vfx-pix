/**
 * 水墨飞白 — Handcrafted calligraphy dry-brush slash:
 *   - Distinct parallel bristle tracks with crisp negative-space paper gaps
 *   - Heavy dark ink body (lv=1..3) contrasted by razor bright dry-brush rim (lv=5..6)
 */
import { fbm2, hash2 } from "../../core/math.js";
import { standardTimeline } from "../../core/timeline.js";

let _ibS = NaN, _ibSeed = NaN, _ibWarp = 0;

export default {
  id: "ink_brush",
  type: "texture",
  name: "水墨飞白",
  description: "浓墨厚涂与干笔飞白留白并存，外刃留锐利亮锋，消散时飞白断丝",
  darkRim: false,
  audio: { material: "air" },
  timeline: (life, revealFrac) => standardTimeline(life, revealFrac, { headPow: 2.3, hold: 0.14, thinOut: 0.32 }),
  // @section sample | 采样水墨笔触飞白纹理（复用沿弧扭曲缓存与上界剪枝）
  sample({ s, v, rel, life, erode, seed }) {
    // 6 distinct calligraphy bristle ridges along v, warped gently along s (cached per s)
    let warp;
    if (s === _ibS && seed === _ibSeed) {
      warp = _ibWarp;
    } else {
      warp = (fbm2(s * 4.5, 1.3, seed) - 0.5) * 0.18;
      _ibS = s; _ibSeed = seed; _ibWarp = warp;
    }
    const bristle = Math.sin((v + warp) * Math.PI * 6.5) * 0.5 + 0.5;
    const baseInk = bristle * 0.52 - erode * 0.62 - (1 - rel) * 0.22;
    // Exact upper bound: streak <= 1 => streak * 0.58 <= 0.58
    if (baseInk + 0.58 < 0.34) return 0;
    if (v < 0.18 && hash2(Math.floor(s * 48), Math.floor(v * 20), seed) < 0.42) return 0;

    const streak = fbm2(s * 3.2 - life * 1.4, v * 16.0, seed + 5);
    const ink = baseInk + streak * 0.58;

    if (ink < 0.34) return 0;

    if (v > 0.90 && rel > 0.35 && erode < 0.45) return 6;
    if (v > 0.78 && ink > 0.55) return 5;
    if (ink > 0.70) return 3;
    if (ink > 0.52) return 2;
    return 1;
  }
};
