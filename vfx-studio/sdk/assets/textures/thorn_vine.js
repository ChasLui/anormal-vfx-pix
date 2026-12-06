/**
 * 荆棘藤刺 — Braided helical thorny vine ribbon with sharp outward spines and faceted highlights.
 */
import { fbm2, hash2 } from "../../core/math.js";
import { standardTimeline } from "../../core/timeline.js";

// Single-element deterministic arc-slice cache (s-invariants reused across all v steps)
let _cS = NaN, _cLife = NaN, _cSeed = NaN;
let _cLocal = 0, _cSegHash = 0, _cC1 = 0, _cC2 = 0, _cCosGe0 = true;
let _cHasThorn = false, _cDistA = 0, _cThornH = 0, _cInvThornH = 0;

export default {
  id: "thorn_vine",
  type: "texture",
  name: "荆棘藤刺",
  description: "双股绞合荆棘藤蔓与外探尖锐硬刺，明暗脊线分明，消散时逐段脆断",
  darkRim: true,
  audio: { material: "glass" },
  timeline: (life, revealFrac) => standardTimeline(life, revealFrac, { headPow: 2.7, hold: 0.12, thinOut: 0.30 }),
  // @section sample | 采样双股绞合藤身与周期性尖锐外刺（复用沿弧截面不变量）
  sample({ s, v, rel, life, erode, seed }) {
    // @section sample:segment_erode | 按藤段哈希实现逐段脆裂脱落并缓存沿弧三角量
    if (s !== _cS || life !== _cLife || seed !== _cSeed) {
      _cS = s; _cLife = life; _cSeed = seed;
      const segPos = s * 16;
      const seg = Math.floor(segPos);
      _cLocal = segPos - seg;
      _cSegHash = hash2(seg, 19, seed);
      const phase = s * 19.0 - life * 2.2 + fbm2(s * 4.0, 0.5, seed, 2) * 0.9;
      const sinP = Math.sin(phase) * 0.16;
      _cC1 = 0.44 + sinP;
      _cC2 = 0.56 - sinP;
      _cCosGe0 = Math.cos(phase) >= 0;
      _cHasThorn = _cSegHash > 0.34;
      if (_cHasThorn) {
        const apex = 0.35 + _cSegHash * 0.35;
        _cDistA = Math.abs(_cLocal - apex);
        _cThornH = 0.30 + _cSegHash * 0.20;
        _cInvThornH = 1 / _cThornH;
      }
    }
    if (_cSegHash < erode * 1.18 - rel * 0.25) return 0;

    // @section sample:braid_strands | 计算双股正弦绞合藤蔓与外侧硬刺几何
    const c1 = _cC1, c2 = _cC2;
    const d1 = v > c1 ? v - c1 : c1 - v;
    const d2 = v > c2 ? v - c2 : c2 - v;
    const vineHalf = 0.14 + (1 - rel) * 0.03;

    if (_cHasThorn && v >= 0.54 && v <= 0.54 + _cThornH) {
      const prog = (v - 0.54) / _cThornH;
      if (_cDistA <= (1 - prog) * 0.22) {
        if ((prog > 0.68 || _cDistA < 0.045) && erode < 0.55) return 6;
        return _cLocal >= 0.5 ? 5 : 3;
      }
    }

    // @section sample:level_map | 分配藤身亮脊、绞合暗缝与锐利刺尖高光
    const minD = d1 < d2 ? d1 : d2;
    if (minD > vineHalf) return 0;
    const isTopStrand = _cCosGe0 ? (d1 <= d2) : (d2 < d1);
    const norm = minD / vineHalf;
    if (norm > 0.78) return 1;
    if (isTopStrand) {
      if (norm < 0.24 && (rel > 0.45 || v > 0.55) && erode < 0.55) return 6;
      return norm < 0.48 ? 5 : 4;
    }
    return norm < 0.42 ? 3 : 2;
  }
};
