/**
 * 残影 — High-craft pixel afterimage:
 *   - Uses Bayer 4x4 + FBM organic wispy dissolution (NEVER solid floating color bricks!)
 *   - Element continuous physics (`rise / jitter / breakup / hollowCore`) sculpts ghosts:
 *     Fire ghosts curl upward into wispy flame tongues + glowing embers;
 *     Ice ghosts freeze with sharp crystalline needles;
 *     Void ghosts invert to dark obsidian core with bright magenta rim!
 */
import { BAYER4, fbm2 } from "../../core/math.js";

const INV_2_32 = 1 / 4294967296;
const INV_NORM4 = 1 / 0.9375;

// Reusable per-frame jitter noise cache (same fbm2 across all ghosts in one frame)
let _jitBuf = new Float64Array(0);
let _jitStamp = new Uint32Array(0);
let _jitGen = 0;

// @section heat_level | 按残影冷却热阶映射白模等级
function heatToLv(heat) {
  return heat > 0.72 ? 5 : (heat > 0.48 ? 4 : (heat > 0.28 ? 3 : (heat > 0.14 ? 2 : 1)));
}

// @section ghost_level | 逐层短路计算残影密度与白模等级（0 表示剔除）
function evalGhostLv(x, y, seed, baseDen, breakupTerm, bayerTh, heatMul, hollow) {
  let sd = seed | 0;
  let sx = x, sy = y;

  let ix = Math.floor(sx), iy = Math.floor(sy), fx = sx - ix, fy = sy - iy;
  let ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
  let hx0 = Math.imul(ix | 0, 374761393), hx1 = (hx0 + 374761393) | 0;
  let hy0 = (Math.imul(iy | 0, 668265263) + Math.imul(sd, 982451653)) | 0, hy1 = (hy0 + 668265263) | 0;
  let h = (hx0 + hy0) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); let a = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx1 + hy0) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); let b = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx0 + hy1) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); let c = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx1 + hy1) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); let d = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  let ab = a + (b - a) * ux, cd = c + (d - c) * ux;
  let sum = 0.5 * (ab + (cd - ab) * uy);

  let dLo = baseDen * (0.55 + 0.72 * (sum * INV_NORM4)) - breakupTerm;
  let dHi = baseDen * (0.55 + 0.72 * ((sum + 0.4375) * INV_NORM4)) - breakupTerm;
  if (dHi < bayerTh - 1e-9) return 0;
  if (dLo >= bayerTh + 1e-9) {
    if (hollow) return 1;
    const lvLo = heatToLv(dLo * heatMul - 1e-9), lvHi = heatToLv(dHi * heatMul + 1e-9);
    if (lvLo === lvHi) return lvLo;
  }

  sx *= 2.03; sy *= 2.03; sd = (sd + 17) | 0;
  ix = Math.floor(sx); iy = Math.floor(sy); fx = sx - ix; fy = sy - iy;
  ux = fx * fx * (3 - 2 * fx); uy = fy * fy * (3 - 2 * fy);
  hx0 = Math.imul(ix | 0, 374761393); hx1 = (hx0 + 374761393) | 0;
  hy0 = (Math.imul(iy | 0, 668265263) + Math.imul(sd, 982451653)) | 0; hy1 = (hy0 + 668265263) | 0;
  h = (hx0 + hy0) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); a = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx1 + hy0) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); b = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx0 + hy1) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); c = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx1 + hy1) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); d = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  ab = a + (b - a) * ux; cd = c + (d - c) * ux;
  sum += 0.25 * (ab + (cd - ab) * uy);

  dLo = baseDen * (0.55 + 0.72 * (sum * INV_NORM4)) - breakupTerm;
  dHi = baseDen * (0.55 + 0.72 * ((sum + 0.1875) * INV_NORM4)) - breakupTerm;
  if (dHi < bayerTh - 1e-9) return 0;
  if (dLo >= bayerTh + 1e-9) {
    if (hollow) return 1;
    const lvLo = heatToLv(dLo * heatMul - 1e-9), lvHi = heatToLv(dHi * heatMul + 1e-9);
    if (lvLo === lvHi) return lvLo;
  }

  sx *= 2.03; sy *= 2.03; sd = (sd + 17) | 0;
  ix = Math.floor(sx); iy = Math.floor(sy); fx = sx - ix; fy = sy - iy;
  ux = fx * fx * (3 - 2 * fx); uy = fy * fy * (3 - 2 * fy);
  hx0 = Math.imul(ix | 0, 374761393); hx1 = (hx0 + 374761393) | 0;
  hy0 = (Math.imul(iy | 0, 668265263) + Math.imul(sd, 982451653)) | 0; hy1 = (hy0 + 668265263) | 0;
  h = (hx0 + hy0) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); a = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx1 + hy0) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); b = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx0 + hy1) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); c = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx1 + hy1) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); d = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  ab = a + (b - a) * ux; cd = c + (d - c) * ux;
  sum += 0.125 * (ab + (cd - ab) * uy);

  dLo = baseDen * (0.55 + 0.72 * (sum * INV_NORM4)) - breakupTerm;
  dHi = baseDen * (0.55 + 0.72 * ((sum + 0.0625) * INV_NORM4)) - breakupTerm;
  if (dHi < bayerTh - 1e-9) return 0;
  if (dLo >= bayerTh + 1e-9) {
    if (hollow) return 1;
    const lvLo = heatToLv(dLo * heatMul - 1e-9), lvHi = heatToLv(dHi * heatMul + 1e-9);
    if (lvLo === lvHi) return lvLo;
  }

  sx *= 2.03; sy *= 2.03; sd = (sd + 17) | 0;
  ix = Math.floor(sx); iy = Math.floor(sy); fx = sx - ix; fy = sy - iy;
  ux = fx * fx * (3 - 2 * fx); uy = fy * fy * (3 - 2 * fy);
  hx0 = Math.imul(ix | 0, 374761393); hx1 = (hx0 + 374761393) | 0;
  hy0 = (Math.imul(iy | 0, 668265263) + Math.imul(sd, 982451653)) | 0; hy1 = (hy0 + 668265263) | 0;
  h = (hx0 + hy0) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); a = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx1 + hy0) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); b = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx0 + hy1) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); c = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx1 + hy1) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); d = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  ab = a + (b - a) * ux; cd = c + (d - c) * ux;
  const n = (sum + 0.0625 * (ab + (cd - ab) * uy)) * INV_NORM4;
  const density = baseDen * (0.55 + 0.72 * n) - breakupTerm;
  if (density < bayerTh) return 0;
  return hollow ? 1 : heatToLv(density * heatMul);
}

export default {
  id: "afterimage",
  type: "trait",
  stage: "trail",
  name: "残影",
  description: "历史帧以有机噪波与抖动逐层消散，接入元素后化为焰尾、冰痕、毒雾或暗影",
  params: {
    ghosts: { label: "层数", min: 2, max: 6, step: 1, value: 4 },
    decay: { label: "留存", min: 0.35, max: 0.92, step: 0.05, value: 0.72 }
  },
  // @section apply | 渲染历史帧残影并按有效行域与抖动缓存剪枝
  apply(surf, ctx, p) {
    const st = ctx.state;
    st.hist = st.hist || [];
    const current = surf.snapshot();
    const el = ctx.element;
    const rise = el ? el.motion.rise : 0;
    const jitter = el ? el.motion.jitter : 0.4;
    const breakup = el ? el.motion.breakup : 0.35;
    const hollow = el ? Boolean(el.motion.hollowCore) : false;
    const { w, h, level, tint, zone, activeTint } = surf;
    const deco = [];
    const L = st.hist.length;

    if (L > 0) {
      const nPix = w * h;
      if (jitter > 0) {
        if (_jitBuf.length < nPix) {
          _jitBuf = new Float64Array(nPix);
          _jitStamp = new Uint32Array(nPix);
          _jitGen = 0;
        }
        _jitGen = (_jitGen + 1) >>> 0;
        if (_jitGen === 0) { _jitStamp.fill(0); _jitGen = 1; }
      }
      const jitGen = _jitGen;
      const frame = ctx.frame;
      const jitYOff = frame * 0.65;
      const nYOff = frame * (rise < 0 ? 0.55 : -0.4);
      const decay = p.decay;
      const wm3 = w - 3, hm3 = h - 3;

      for (let g = 0; g < L; g++) {
        const snap = st.hist[g];
        const snapLv = snap.level;
        const snapZn = snap.zone;
        const age = L - g; // 1 = newest ghost, L = oldest ghost
        const frac = 1 - age / (L + 1.2); // 0..1 (newer = hotter)
        const dy = Math.round(rise * age * 1.4);
        const jitScale = jitter * age * 1.2;
        const maxShift = jitter > 0 ? Math.ceil(0.5 * jitScale) : 0;
        const baseDen = frac * decay;
        const breakupTerm = breakup * (1 - frac) * 0.62;
        const maxPossibleDen = baseDen * 1.27 - breakupTerm;
        const seedG = 19 + g * 7;

        const sMinY = snap.minY !== undefined ? snap.minY : 2;
        const sMaxY = snap.maxY !== undefined ? snap.maxY : hm3;
        if (sMaxY < sMinY) continue;
        const yStart = Math.max(2, sMinY + dy);
        const yEnd = Math.min(hm3, sMaxY + dy);
        const rowMinX = snap.rowMinX;
        const rowMaxX = snap.rowMaxX;

        for (let y = yStart; y <= yEnd; y++) {
          const sy = y - dy;
          if (sy < 2 || sy > hm3) continue;
          let xStart = 2, xEnd = wm3;
          if (rowMinX) {
            const rMin = rowMinX[sy], rMax = rowMaxX[sy];
            if (rMax < rMin) continue;
            xStart = Math.max(2, rMin - maxShift);
            xEnd = Math.min(wm3, rMax + maxShift);
          }
          const row = y * w, sRow = sy * w;
          const bayerRow = (y & 3) << 2;
          const y016 = y * 0.16 + jitYOff;
          const y020 = y * 0.20 + nYOff;

          for (let x = xStart; x <= xEnd; x++) {
            const i = row + x;
            if (level[i] > 0) continue; // Never overwrite crisp live body!

            let sx = x;
            if (jitter > 0) {
              let jn;
              if (_jitStamp[i] === jitGen) {
                jn = _jitBuf[i];
              } else {
                jn = fbm2(x * 0.16, y016, 7) - 0.5;
                _jitBuf[i] = jn;
                _jitStamp[i] = jitGen;
              }
              sx = x + Math.round(jn * jitScale);
              if (sx < 2) sx = 2; else if (sx > wm3) sx = wm3;
            }
            const si = sRow + sx;
            const lv0 = snapLv[si];
            if (lv0 < 2) continue; // Skip dark outline pixels so ghosts don't bloat!

            const bayerTh = BAYER4[bayerRow | (x & 3)] * 0.78;
            if (maxPossibleDen < bayerTh) continue;

            // Organic wispy FBM + Bayer 4x4 breakup (progressive octave short-circuit!)
            let lv;
            if (hollow && baseDen * 0.55 - breakupTerm >= bayerTh) {
              const isRim = snapLv[si - 1] < 2 || snapLv[si + 1] < 2 || snapLv[si - w] < 2 || snapLv[si + w] < 2;
              lv = isRim ? (frac > 0.5 ? 5 : 4) : 1;
            } else {
              lv = evalGhostLv(x * 0.20, y020, seedG, baseDen, breakupTerm, bayerTh, (lv0 / 6) * 1.45, hollow);
              if (lv === 0) continue;
              if (hollow) {
                const isRim = snapLv[si - 1] < 2 || snapLv[si + 1] < 2 || snapLv[si - w] < 2 || snapLv[si + w] < 2;
                lv = isRim ? (frac > 0.5 ? 5 : 4) : 1;
              }
            }

            level[i] = lv;
            tint[i] = activeTint;
            zone[i] = snapZn[si];
            if (el && lv >= 4 && ((x * 11 + y * 5 + g) % 19 === 0)) deco.push([x, y]);
          }
        }
      }
    }

    if (el && deco.length) el.decorate(surf, deco, ctx);
    st.hist.push(current);
    while (st.hist.length > Math.round(p.ghosts)) st.hist.shift();
  }
};
