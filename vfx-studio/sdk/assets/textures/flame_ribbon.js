/**
 * 炽焰火舌 — Swirling convective flame tongues with dark soot pockets, curling licks, and hot inner core.
 */
import { fbm2 } from "../../core/math.js";
import { standardTimeline } from "../../core/timeline.js";

const INV_2_32 = 1 / 4294967296;
const INV_NORM4 = 1 / 0.9375;

// Per-s 1D column caches for warp (v*4.5), n ((v+warp)*5.0), curl (v*7.5)
// Each entry stores exact X-interpolated ab = a + (b - a) * ux, guaranteeing bit-exact fbm2 parity
let _frS = NaN, _frLife = NaN, _frSeed = NaN;
let _frHasWarp = false, _frHasN = false, _frHasCurl = false;

const _w0 = new Float64Array(7), _w1 = new Float64Array(12), _w2 = new Float64Array(21), _w3 = new Float64Array(40);
const _n0 = new Float64Array(9), _n1 = new Float64Array(17), _n2 = new Float64Array(31), _n3 = new Float64Array(61);
const _c0 = new Float64Array(10), _c1 = new Float64Array(18), _c2 = new Float64Array(34);
let _cx3Hx0 = 0, _cx3Hx1 = 0, _cx3Ux = 0, _cx3Hs = 0;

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

// @section sample_x_oct | 基于提升 X 参数按需采样单倍频噪声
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

// @section sample_col4 | 从预计算四倍频列执行 Y 向平滑插值
function sampleCol4(c0, o0, c1, o1, c2, o2, c3, o3, y) {
  let iy = Math.floor(y), fy = y - iy, uy = fy * fy * (3 - 2 * fy);
  let k = iy - o0;
  let sum = 0.5 * (c0[k] + (c0[k + 1] - c0[k]) * uy);

  const y1 = y * 2.03;
  iy = Math.floor(y1); fy = y1 - iy; uy = fy * fy * (3 - 2 * fy);
  k = iy - o1;
  sum += 0.25 * (c1[k] + (c1[k + 1] - c1[k]) * uy);

  const y2 = y1 * 2.03;
  iy = Math.floor(y2); fy = y2 - iy; uy = fy * fy * (3 - 2 * fy);
  k = iy - o2;
  sum += 0.125 * (c2[k] + (c2[k + 1] - c2[k]) * uy);

  const y3 = y2 * 2.03;
  iy = Math.floor(y3); fy = y3 - iy; uy = fy * fy * (3 - 2 * fy);
  k = iy - o3;
  sum += 0.0625 * (c3[k] + (c3[k + 1] - c3[k]) * uy);
  return sum * INV_NORM4;
}

// @section sample_col3 | 从预计算三倍频列执行 Y 向平滑插值
function sampleCol3(c0, o0, c1, o1, c2, o2, y) {
  let iy = Math.floor(y), fy = y - iy, uy = fy * fy * (3 - 2 * fy);
  let k = iy - o0;
  let sum = 0.5 * (c0[k] + (c0[k + 1] - c0[k]) * uy);

  const y1 = y * 2.03;
  iy = Math.floor(y1); fy = y1 - iy; uy = fy * fy * (3 - 2 * fy);
  k = iy - o1;
  sum += 0.25 * (c1[k] + (c1[k + 1] - c1[k]) * uy);

  const y2 = y1 * 2.03;
  iy = Math.floor(y2); fy = y2 - iy; uy = fy * fy * (3 - 2 * fy);
  k = iy - o2;
  return sum + 0.125 * (c2[k] + (c2[k + 1] - c2[k]) * uy);
}

// @section classify_flame | 按火焰热阶阈值映射白模等级
function classifyFlame(heat, rel) {
  if (heat < 0.18) return 0;
  if (heat > 0.88 && rel > 0.25) return 6;
  if (heat > 0.68) return 5;
  if (heat > 0.50) return 4;
  if (heat > 0.36) return 3;
  if (heat > 0.25) return 2;
  return 1;
}

export default {
  id: "flame_ribbon",
  type: "texture",
  name: "炽焰火舌",
  description: "翻涌对流焰舌与卷曲暗烟涡洞，前沿白热核心，消散时冷却断焰",
  darkRim: true,
  audio: { material: "flame" },
  timeline: (life, revealFrac) => standardTimeline(life, revealFrac, { headPow: 2.2, hold: 0.12, thinOut: 0.42 }),
  // @section sample | 采样对流焰舌热阶并执行沿弧列缓存
  sample({ s, v, rel, life, erode, seed }) {
    // @section sample:core_reject | 中心热核上界快速剔除
    const core = 1 - Math.abs(v - 0.68) * 1.85;
    const baseTail = core - erode * 0.72 - (1 - rel) * 0.18;
    // Exact upper bound: (n - 0.46) * 1.05 <= 0.567, (curl - 0.5) * 0.35 <= 0.175
    if (baseTail + 0.742 < 0.18) return 0;

    if (s !== _frS || life !== _frLife || (seed !== _frSeed && !(seed !== seed && _frSeed !== _frSeed))) {
      _frS = s; _frLife = life; _frSeed = seed;
      _frHasWarp = false; _frHasN = false; _frHasCurl = false;
    }

    // @section sample:warp_broad | 惰性填充四倍频列计算对流与主焰
    const inUnitV = v >= 0 && v <= 1;
    let warp;
    if (inUnitV) {
      if (!_frHasWarp) {
        const xw = s * 8 - life * 5.2;
        const sw = seed | 0;
        fillCol(_w0, 0, 7, xw, sw);
        fillCol(_w1, 0, 12, xw * 2.03, (sw + 17) | 0);
        fillCol(_w2, 0, 21, xw * 4.1209, (sw + 34) | 0);
        fillCol(_w3, 0, 40, xw * 8.365427, (sw + 51) | 0);
        _frHasWarp = true;
      }
      warp = (sampleCol4(_w0, 0, _w1, 0, _w2, 0, _w3, 0, v * 4.5) - 0.5) * 0.36;
    } else {
      warp = (fbm2(s * 8 - life * 5.2, v * 4.5, seed) - 0.5) * 0.36;
    }

    let n;
    const ny = (v + warp) * 5.0;
    if (ny >= -1 && ny < 6) {
      if (!_frHasN) {
        const xn = s * 11 - life * 6.5;
        const sn = (seed + 11) | 0;
        fillCol(_n0, -1, 9, xn, sn);
        fillCol(_n1, -3, 17, xn * 2.03, (sn + 17) | 0);
        fillCol(_n2, -5, 31, xn * 4.1209, (sn + 34) | 0);
        fillCol(_n3, -9, 61, xn * 8.365427, (sn + 51) | 0);
        _frHasN = true;
      }
      n = sampleCol4(_n0, -1, _n1, -3, _n2, -5, _n3, -9, ny);
    } else {
      n = fbm2(s * 11 - life * 6.5, ny, seed + 11);
    }

    const midHeat = baseTail + (n - 0.46) * 1.05;
    if (midHeat + 0.175 < 0.18) return 0;
    if (midHeat - 0.175 > 0.88 && rel > 0.25) return 6;
    if (midHeat - 0.175 > 0.68 && rel <= 0.25) return 5;

    // @section sample:curl_level | 惰性填充卷曲细节列并分级输出白模热阶
    if (inUnitV) {
      if (!_frHasCurl) {
        const xc = s * 22 - life * 8.0;
        const sc = (seed + 29) | 0;
        fillCol(_c0, 0, 10, xc, sc);
        fillCol(_c1, 0, 18, xc * 2.03, (sc + 17) | 0);
        fillCol(_c2, 0, 34, xc * 4.1209, (sc + 34) | 0);
        const xc3 = xc * 8.365427, ix3 = Math.floor(xc3), fx3 = xc3 - ix3;
        _cx3Ux = fx3 * fx3 * (3 - 2 * fx3);
        _cx3Hx0 = Math.imul(ix3 | 0, 374761393); _cx3Hx1 = (_cx3Hx0 + 374761393) | 0;
        _cx3Hs = Math.imul((sc + 51) | 0, 982451653);
        _frHasCurl = true;
      }
      const cy = v * 7.5;
      const cSum3 = sampleCol3(_c0, 0, _c1, 0, _c2, 0, cy);
      const lvLo = classifyFlame(midHeat + (cSum3 * INV_NORM4 - 0.5) * 0.35 - 1e-9, rel);
      const lvHi = classifyFlame(midHeat + ((cSum3 + 0.0625) * INV_NORM4 - 0.5) * 0.35 + 1e-9, rel);
      if (lvLo === lvHi) return lvLo;
      const curl = (cSum3 + 0.0625 * sampleXOct(_cx3Hx0, _cx3Hx1, _cx3Ux, _cx3Hs, cy * 8.365427)) * INV_NORM4;
      return classifyFlame(midHeat + (curl - 0.5) * 0.35, rel);
    }

    const curl = fbm2(s * 22 - life * 8.0, v * 7.5, seed + 29);
    return classifyFlame(midHeat + (curl - 0.5) * 0.35, rel);
  }
};
