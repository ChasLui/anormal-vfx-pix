/**
 * 月牙斩刃 — High-craft anime pixel slash:
 *   - Jagged razor white-hot leading edge (lv=6 strictly budgeted to ~12%)
 *   - Velocity-grooved solid midtone body (lv=3..5) with dark trailing shadow trough (lv=1..2)
 *   - Aggressive organic FBM bite-outs on trailing edge & eroding tail (zero flat rainbow!)
 */
import { fbm2 } from "../../core/math.js";
import { standardTimeline } from "../../core/timeline.js";

const INV_2_32 = 1 / 4294967296;
const INV_NORM4 = 1 / 0.9375;

let _cbS = NaN, _cbLife = NaN, _cbSeed = NaN;
let _cbHasTooth = false, _cbTooth = 0;
let _cbHasTrail = false, _cbHasBite = false, _cbHasGroove = false;

// Trail: v*4.5 in [0..4.5] (oct0..2 col); Bite: v*6.5 - life*4.0 (oct0..1 col); Groove: v*14.0 (oct0..1 col)
// Higher octaves use X-hoisted on-demand evaluation with exact progressive threshold short-circuiting!
const _t0 = new Float64Array(7), _t1 = new Float64Array(12), _t2 = new Float64Array(21);
let _tx3Hx0 = 0, _tx3Hx1 = 0, _tx3Ux = 0, _tx3Hs = 0;

const _b0 = new Float64Array(10), _b1 = new Float64Array(18);
let _bOff0 = 0, _bOff1 = 0;
let _bx2Hx0 = 0, _bx2Hx1 = 0, _bx2Ux = 0, _bx2Hs = 0;
let _bx3Hx0 = 0, _bx3Hx1 = 0, _bx3Ux = 0, _bx3Hs = 0;

const _g0 = new Float64Array(17), _g1 = new Float64Array(31);
let _gx2Hx0 = 0, _gx2Hx1 = 0, _gx2Ux = 0, _gx2Hs = 0;
let _gx3Hx0 = 0, _gx3Hx1 = 0, _gx3Ux = 0, _gx3Hs = 0;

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

export default {
  id: "crescent_blade",
  type: "texture",
  name: "月牙斩刃",
  description: "锐利锯齿白刃前沿 + 流速刻槽体块 + 暗影收边与尾部噪声撕裂",
  darkRim: true,
  audio: { material: "steel" },
  timeline: (life, revealFrac) => standardTimeline(life, revealFrac, { headPow: 2.8, hold: 0.08, thinOut: 0.52 }),
  // @section sample | 采样月牙斩刃刀锋与流槽白模等级
  sample({ s, v, rel, life, erode, seed }) {
    if (s !== _cbS || life !== _cbLife || (seed !== _cbSeed && !(seed !== seed && _cbSeed !== _cbSeed))) {
      _cbS = s; _cbLife = life; _cbSeed = seed;
      _cbHasTooth = false; _cbHasTrail = false; _cbHasBite = false; _cbHasGroove = false;
    }
    const inUnitV = v >= 0 && v <= 1;

    // @section sample:trail_erode | 尾部有机撕裂与消散啃蚀裁剪
    const trailCut = 0.24 + (1 - rel) * 0.28 + erode * 0.42;
    if (v < trailCut) {
      const th = 0.64 - v * 1.4;
      if (th > 0) {
        if (inUnitV) {
          if (!_cbHasTrail) {
            const xt = s * 18 - life * 3.2;
            const st = seed | 0;
            fillCol(_t0, 0, 7, xt, st);
            fillCol(_t1, 0, 12, xt * 2.03, (st + 17) | 0);
            fillCol(_t2, 0, 21, xt * 4.1209, (st + 34) | 0);
            const xt3 = xt * 8.365427, ix3 = Math.floor(xt3), fx3 = xt3 - ix3;
            _tx3Ux = fx3 * fx3 * (3 - 2 * fx3);
            _tx3Hx0 = Math.imul(ix3 | 0, 374761393);
            _tx3Hx1 = (_tx3Hx0 + 374761393) | 0;
            _tx3Hs = Math.imul((st + 51) | 0, 982451653);
            _cbHasTrail = true;
          }
          const y0 = v * 4.5, iy0 = Math.floor(y0), fy0 = y0 - iy0, uy0 = fy0 * fy0 * (3 - 2 * fy0);
          let sum = 0.5 * (_t0[iy0] + (_t0[iy0 + 1] - _t0[iy0]) * uy0);
          const y1 = y0 * 2.03, iy1 = Math.floor(y1), fy1 = y1 - iy1, uy1 = fy1 * fy1 * (3 - 2 * fy1);
          sum += 0.25 * (_t1[iy1] + (_t1[iy1 + 1] - _t1[iy1]) * uy1);
          const y2 = y1 * 2.03, iy2 = Math.floor(y2), fy2 = y2 - iy2, uy2 = fy2 * fy2 * (3 - 2 * fy2);
          sum += 0.125 * (_t2[iy2] + (_t2[iy2 + 1] - _t2[iy2]) * uy2);
          const th9375 = th * 0.9375;
          if (sum + 0.0625 < th9375 - 1e-9) return 0;
          if (sum < th9375 + 1e-9) {
            sum += 0.0625 * sampleXOct(_tx3Hx0, _tx3Hx1, _tx3Ux, _tx3Hs, y2 * 2.03);
            if (sum * INV_NORM4 < th) return 0;
          }
        } else if (fbm2(s * 18 - life * 3.2, v * 4.5, seed) < th) {
          return 0;
        }
      }
    }

    if (erode > 0.04) {
      const by = v * 6.5 - life * 4.0;
      const bTh = erode * 0.78 + (1 - rel) * erode * 0.35;
      if (inUnitV) {
        if (!_cbHasBite) {
          const xb = s * 14 + 4.1;
          const sb = (seed + 13) | 0;
          const yMin = -life * 4.0;
          _bOff0 = Math.floor(yMin);
          _bOff1 = Math.floor(yMin * 2.03);
          fillCol(_b0, _bOff0, 10, xb, sb);
          fillCol(_b1, _bOff1, 18, xb * 2.03, (sb + 17) | 0);
          const xb2 = xb * 4.1209, ix2 = Math.floor(xb2), fx2 = xb2 - ix2;
          _bx2Ux = fx2 * fx2 * (3 - 2 * fx2);
          _bx2Hx0 = Math.imul(ix2 | 0, 374761393); _bx2Hx1 = (_bx2Hx0 + 374761393) | 0;
          _bx2Hs = Math.imul((sb + 34) | 0, 982451653);
          const xb3 = xb * 8.365427, ix3 = Math.floor(xb3), fx3 = xb3 - ix3;
          _bx3Ux = fx3 * fx3 * (3 - 2 * fx3);
          _bx3Hx0 = Math.imul(ix3 | 0, 374761393); _bx3Hx1 = (_bx3Hx0 + 374761393) | 0;
          _bx3Hs = Math.imul((sb + 51) | 0, 982451653);
          _cbHasBite = true;
        }
        const iy0 = Math.floor(by), fy0 = by - iy0, uy0 = fy0 * fy0 * (3 - 2 * fy0), k0 = iy0 - _bOff0;
        let sum = 0.5 * (_b0[k0] + (_b0[k0 + 1] - _b0[k0]) * uy0);
        const y1 = by * 2.03, iy1 = Math.floor(y1), fy1 = y1 - iy1, uy1 = fy1 * fy1 * (3 - 2 * fy1), k1 = iy1 - _bOff1;
        sum += 0.25 * (_b1[k1] + (_b1[k1 + 1] - _b1[k1]) * uy1);
        const th9375 = bTh * 0.9375;
        if (sum + 0.1875 < th9375 - 1e-9) return 0;
        if (sum < th9375 + 1e-9) {
          const y2 = y1 * 2.03;
          sum += 0.125 * sampleXOct(_bx2Hx0, _bx2Hx1, _bx2Ux, _bx2Hs, y2);
          if (sum + 0.0625 < th9375 - 1e-9) return 0;
          if (sum < th9375 + 1e-9) {
            sum += 0.0625 * sampleXOct(_bx3Hx0, _bx3Hx1, _bx3Ux, _bx3Hs, y2 * 2.03);
            if (sum * INV_NORM4 < bTh) return 0;
          }
        }
      } else if (fbm2(s * 14 + 4.1, by, seed + 13) < bTh) {
        return 0;
      }
    }

    // @section sample:blade_grooves | 锯齿前沿与中段流速刻槽分级
    if (!_cbHasTooth) {
      _cbTooth = (fbm2(s * 28, life * 4.0, seed + 3) - 0.5) * 0.14;
      _cbHasTooth = true;
    }
    const ve = v + _cbTooth;

    if (ve > 0.90 && rel > 0.22 && erode < 0.52) return 6;
    if (ve > 0.74 || (rel > 0.93 && v > 0.45 && erode < 0.45)) return 5;
    if (ve > 0.24) {
      const hiBand = ve > 0.48;
      const gTh = hiBand ? 0.56 : 0.52;
      const hiLv = hiBand ? 4 : 3;
      const loLv = hiBand ? 3 : 2;
      if (inUnitV) {
        if (!_cbHasGroove) {
          const xg = s * 5.5 - life * 2.0;
          const sg = (seed + 7) | 0;
          fillCol(_g0, 0, 17, xg, sg);
          fillCol(_g1, 0, 31, xg * 2.03, (sg + 17) | 0);
          const xg2 = xg * 4.1209, ix2 = Math.floor(xg2), fx2 = xg2 - ix2;
          _gx2Ux = fx2 * fx2 * (3 - 2 * fx2);
          _gx2Hx0 = Math.imul(ix2 | 0, 374761393); _gx2Hx1 = (_gx2Hx0 + 374761393) | 0;
          _gx2Hs = Math.imul((sg + 34) | 0, 982451653);
          const xg3 = xg * 8.365427, ix3 = Math.floor(xg3), fx3 = xg3 - ix3;
          _gx3Ux = fx3 * fx3 * (3 - 2 * fx3);
          _gx3Hx0 = Math.imul(ix3 | 0, 374761393); _gx3Hx1 = (_gx3Hx0 + 374761393) | 0;
          _gx3Hs = Math.imul((sg + 51) | 0, 982451653);
          _cbHasGroove = true;
        }
        const y0 = v * 14.0, iy0 = Math.floor(y0), fy0 = y0 - iy0, uy0 = fy0 * fy0 * (3 - 2 * fy0);
        let sum = 0.5 * (_g0[iy0] + (_g0[iy0 + 1] - _g0[iy0]) * uy0);
        const y1 = y0 * 2.03, iy1 = Math.floor(y1), fy1 = y1 - iy1, uy1 = fy1 * fy1 * (3 - 2 * fy1);
        sum += 0.25 * (_g1[iy1] + (_g1[iy1 + 1] - _g1[iy1]) * uy1);
        const th9375 = gTh * 0.9375;
        if (sum > th9375 + 1e-9) return hiLv;
        if (sum + 0.1875 <= th9375 - 1e-9) return loLv;
        const y2 = y1 * 2.03;
        sum += 0.125 * sampleXOct(_gx2Hx0, _gx2Hx1, _gx2Ux, _gx2Hs, y2);
        if (sum > th9375 + 1e-9) return hiLv;
        if (sum + 0.0625 <= th9375 - 1e-9) return loLv;
        sum += 0.0625 * sampleXOct(_gx3Hx0, _gx3Hx1, _gx3Ux, _gx3Hs, y2 * 2.03);
        return sum * INV_NORM4 > gTh ? hiLv : loLv;
      }
      return fbm2(s * 5.5 - life * 2.0, v * 14.0, seed + 7) > gTh ? hiLv : loLv;
    }
    return 1;
  }
};
