/**
 * 荆棘藤刺 — Braided helical thorny vine ribbon with sharp outward spines and faceted highlights.
 */
import { fbm2, hash2 } from "../../core/math.js";
import { standardTimeline } from "../../core/timeline.js";

export default {
  id: "thorn_vine",
  type: "texture",
  name: "荆棘藤刺",
  description: "双股绞合荆棘藤蔓与外探尖锐硬刺，明暗脊线分明，消散时逐段脆断",
  darkRim: true,
  audio: { material: "glass" },
  timeline: (life, revealFrac) => standardTimeline(life, revealFrac, { headPow: 2.7, hold: 0.12, thinOut: 0.30 }),
  // @section sample | 采样双股绞合藤身与周期性尖锐外刺
  sample({ s, v, rel, life, erode, seed }) {
    // @section sample:segment_erode | 按藤段哈希实现逐段脆裂脱落
    const segPos = s * 16;
    const seg = Math.floor(segPos);
    const local = segPos - seg;
    const segHash = hash2(seg, 19, seed);
    if (segHash < erode * 1.18 - rel * 0.25) return 0;

    // @section sample:braid_strands | 计算双股正弦绞合藤蔓与外侧硬刺几何
    const phase = s * 19.0 - life * 2.2 + fbm2(s * 4.0, 0.5, seed, 2) * 0.9;
    const c1 = 0.44 + Math.sin(phase) * 0.16;
    const c2 = 0.56 - Math.sin(phase) * 0.16;
    const d1 = Math.abs(v - c1);
    const d2 = Math.abs(v - c2);
    const vineHalf = 0.14 + (1 - rel) * 0.03;

    // Sharp thorn jutting outward toward v = 1 on alternating segments
    let onThorn = false;
    let thornTip = false;
    if (segHash > 0.34) {
      const apex = 0.35 + segHash * 0.35;
      const distA = Math.abs(local - apex);
      const thornH = 0.30 + segHash * 0.20;
      const baseV = 0.54;
      if (v >= baseV && v <= baseV + thornH) {
        const prog = (v - baseV) / thornH;
        const halfW = (1 - prog) * 0.22;
        if (distA <= halfW) {
          onThorn = true;
          thornTip = prog > 0.68 || distA < 0.045;
        }
      }
    }

    // @section sample:level_map | 分配藤身亮脊、绞合暗缝与锐利刺尖高光
    if (onThorn) {
      if (thornTip && erode < 0.55) return 6;
      return local >= 0.5 ? 5 : 3;
    }
    const minD = d1 < d2 ? d1 : d2;
    if (minD > vineHalf) return 0;
    const isTopStrand = (Math.cos(phase) >= 0) ? (d1 <= d2) : (d2 < d1);
    const norm = minD / vineHalf;
    if (norm > 0.78) return 1;
    if (isTopStrand) {
      if (norm < 0.24 && (rel > 0.45 || v > 0.55) && erode < 0.55) return 6;
      return norm < 0.48 ? 5 : 4;
    }
    return norm < 0.42 ? 3 : 2;
  }
};
