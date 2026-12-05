/**
 * 水墨飞白 — Handcrafted calligraphy dry-brush slash:
 *   - Distinct parallel bristle tracks with crisp negative-space paper gaps
 *   - Heavy dark ink body (lv=1..3) contrasted by razor bright dry-brush rim (lv=5..6)
 */
import { fbm2, hash2 } from "../../core/math.js";
import { standardTimeline } from "../../core/timeline.js";

const INV_2_32 = 1 / 4294967296;
const INV_NORM4 = 1 / 0.9375;

let _ibS = NaN, _ibLife = NaN, _ibSeed = NaN, _ibWarp = 0;
let _ibHasStreak = false;
const _s0 = new Float64Array(19), _s1 = new Float64Array(35);
let _sx2Hx0 = 0, _sx2Hx1 = 0, _sx2Ux = 0, _sx2Hs = 0;
let _sx3Hx0 = 0, _sx3Hx1 = 0, _sx3Ux = 0, _sx3Hs = 0;

// @section fill_col | 按当前弧长预计算单倍频沿法向 X 插值列
function fillCol(out, iyMin, count, x, sd) {
  const ix = Math.floor(x);
  const fx = x - ix;
  const ux = fx * fx * (3 - 2 * fx);
  const hx0 = Math.imul(ix | 0, 374761393);
  const hx1 = (hx0 + 374761393) | 0;
  const hs = Math.imul(sd | 0, 982451653);
  let hy = (Math.imul(iyMin | 0, 668265263) + hs) | 0;
  for (let i = 0; i < count; i++) {
    let h = (hx0 + hy) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    const a = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
    h = (hx1 + hy) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    const b = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
    out[i] = a + (b - a) * ux;
    hy = (hy + 668265263) | 0;
  }
}

// @section sample_x_oct | 基于已提升的 X 晶格参数按需采样单倍频值噪声
function sampleXOct(hx0, hx1, ux, hs, y) {
  const iy = Math.floor(y), fy = y - iy, uy = fy * fy * (3 - 2 * fy);
  const hy0 = (Math.imul(iy | 0, 668265263) + hs) | 0;
  const hy1 = (hy0 + 668265263) | 0;
  let h = (hx0 + hy0) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); const a = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx1 + hy0) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); const b = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx0 + hy1) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); const c = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx1 + hy1) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); const d = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  const ab = a + (b - a) * ux;
  const cd = c + (d - c) * ux;
  return ab + (cd - ab) * uy;
}

// @section classify_ink | 按墨色浓度与法向位置映射白模等级
function classifyInk(ink, v, rel, erode) {
  if (ink < 0.34) return 0;
  if (v > 0.90 && rel > 0.35 && erode < 0.45) return 6;
  if (v > 0.78 && ink > 0.55) return 5;
  if (ink > 0.70) return 3;
  if (ink > 0.52) return 2;
  return 1;
}

export default {
  id: "ink_brush",
  type: "texture",
  name: "水墨飞白",
  description: "浓墨厚涂与干笔飞白留白并存，外刃留锐利亮锋，消散时飞白断丝",
  darkRim: false,
  audio: { material: "air" },
  timeline: (life, revealFrac) => standardTimeline(life, revealFrac, { headPow: 2.3, hold: 0.14, thinOut: 0.32 }),
  // @section sample | 采样水墨笔触飞白纹理（低频列缓存与高频分级短路）
  sample({ s, v, rel, life, erode, seed }) {
    if (s !== _ibS || seed !== _ibSeed) {
      _ibS = s; _ibSeed = seed; _ibLife = life;
      _ibWarp = (fbm2(s * 4.5, 1.3, seed) - 0.5) * 0.18;
      _ibHasStreak = false;
    } else if (life !== _ibLife) {
      _ibLife = life;
      _ibHasStreak = false;
    }

    // @section sample:bristle_ink | 计算笔毫飞白与墨色浓淡分级
    const bristle = Math.sin((v + _ibWarp) * Math.PI * 6.5) * 0.5 + 0.5;
    const baseInk = bristle * 0.52 - erode * 0.62 - (1 - rel) * 0.22;
    // Exact upper bound: streak <= 1 => streak * 0.58 <= 0.58
    if (baseInk + 0.58 < 0.34) return 0;
    if (v < 0.18 && hash2(Math.floor(s * 48), Math.floor(v * 20), seed) < 0.42) return 0;

    if (v >= 0 && v <= 1) {
      if (!_ibHasStreak) {
        const xs = s * 3.2 - life * 1.4;
        const ss = (seed + 5) | 0;
        fillCol(_s0, 0, 19, xs, ss);
        fillCol(_s1, 0, 35, xs * 2.03, (ss + 17) | 0);
        const xs2 = xs * 4.1209, ix2 = Math.floor(xs2), fx2 = xs2 - ix2;
        _sx2Ux = fx2 * fx2 * (3 - 2 * fx2);
        _sx2Hx0 = Math.imul(ix2 | 0, 374761393); _sx2Hx1 = (_sx2Hx0 + 374761393) | 0;
        _sx2Hs = Math.imul((ss + 34) | 0, 982451653);
        const xs3 = xs * 8.365427, ix3 = Math.floor(xs3), fx3 = xs3 - ix3;
        _sx3Ux = fx3 * fx3 * (3 - 2 * fx3);
        _sx3Hx0 = Math.imul(ix3 | 0, 374761393); _sx3Hx1 = (_sx3Hx0 + 374761393) | 0;
        _sx3Hs = Math.imul((ss + 51) | 0, 982451653);
        _ibHasStreak = true;
      }
      const y0 = v * 16.0, iy0 = Math.floor(y0), fy0 = y0 - iy0, uy0 = fy0 * fy0 * (3 - 2 * fy0);
      let sum = 0.5 * (_s0[iy0] + (_s0[iy0 + 1] - _s0[iy0]) * uy0);
      const y1 = y0 * 2.03, iy1 = Math.floor(y1), fy1 = y1 - iy1, uy1 = fy1 * fy1 * (3 - 2 * fy1);
      sum += 0.25 * (_s1[iy1] + (_s1[iy1 + 1] - _s1[iy1]) * uy1);

      const lo2 = classifyInk(baseInk + (sum * INV_NORM4) * 0.58 - 1e-9, v, rel, erode);
      const hi2 = classifyInk(baseInk + ((sum + 0.1875) * INV_NORM4) * 0.58 + 1e-9, v, rel, erode);
      if (lo2 === hi2) return lo2;

      const y2 = y1 * 2.03;
      sum += 0.125 * sampleXOct(_sx2Hx0, _sx2Hx1, _sx2Ux, _sx2Hs, y2);
      const lo3 = classifyInk(baseInk + (sum * INV_NORM4) * 0.58 - 1e-9, v, rel, erode);
      const hi3 = classifyInk(baseInk + ((sum + 0.0625) * INV_NORM4) * 0.58 + 1e-9, v, rel, erode);
      if (lo3 === hi3) return lo3;

      sum += 0.0625 * sampleXOct(_sx3Hx0, _sx3Hx1, _sx3Ux, _sx3Hs, y2 * 2.03);
      return classifyInk(baseInk + (sum * INV_NORM4) * 0.58, v, rel, erode);
    }

    const streak = fbm2(s * 3.2 - life * 1.4, v * 16.0, seed + 5);
    return classifyInk(baseInk + streak * 0.58, v, rel, erode);
  }
};
