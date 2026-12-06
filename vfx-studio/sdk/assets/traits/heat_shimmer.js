/** 热浪折射 — convective FBM wave horizontal refraction across active pixel rows. */
import { fbm2 } from "../../core/math.js";

const INV_NORM2 = (1 / 4294967296) / 0.75;
const SD_STEP = Math.imul(17, 982451653);

let _hsLv = new Uint8Array(0);
let _hsTn = new Uint8Array(0);
let _hsZn = new Uint8Array(0);

export default {
  id: "heat_shimmer",
  type: "trait",
  stage: "deform",
  name: "热浪折射",
  description: "基于上升对流噪波对特效逐行执行微幅水平像素折射扭曲",
  params: {
    amp: { label: "振幅", min: 1, max: 5, step: 0.5, value: 2.5 },
    freq: { label: "频率", min: 0.08, max: 0.30, step: 0.02, value: 0.16 }
  },
  // @section apply | 拷贝活跃行像素并按行内活跃区间与预计算纵坐标八度执行水平折射
  apply(surf, ctx, p) {
    const b = surf.scanBounds();
    if (b.minX > b.maxX) return;
    const { w, h, level, tint, zone } = surf;
    const n = w * h;
    if (_hsLv.length < n) {
      _hsLv = new Uint8Array(n);
      _hsTn = new Uint8Array(n);
      _hsZn = new Uint8Array(n);
    }
    const y0 = Math.max(1, b.minY), y1 = Math.min(h - 2, b.maxY);
    const copyStart = y0 * w;
    const copyEnd = (y1 + 1) * w;
    _hsLv.set(level.subarray(copyStart, copyEnd), copyStart);
    _hsTn.set(tint.subarray(copyStart, copyEnd), copyStart);
    _hsZn.set(zone.subarray(copyStart, copyEnd), copyStart);

    // @section apply:refract_rows | 计算上升热浪相位并对活跃行范围逐像素水平重采样
    const frame = ctx.frame || 0;
    const seed = (ctx.seed || 11) + 53;
    const hs0 = Math.imul(seed + 19, 982451653);
    const hs1 = (hs0 + SD_STEP) | 0;
    const riseRate = ctx.element ? Math.max(0.3, Math.abs(ctx.element.motion.rise) * 0.55) : 0.45;
    const amp = p.amp * (0.85 + (ctx.impact || 0) * 0.45);
    const amp07 = amp * 0.7;
    const freq = p.freq;
    const xFreq = freq * 0.75;
    const pad = Math.ceil(amp) + 1;
    const x0 = Math.max(1, b.minX - pad);
    const x1 = Math.min(w - 2, b.maxX + pad);
    const wm2 = w - 2;
    const bMinX = b.minX, bMaxX = b.maxX;

    for (let y = y0; y <= y1; y++) {
      const row = y * w;
      let rMin = bMaxX + 1, rMax = bMinX - 1;
      for (let x = bMinX; x <= bMaxX; x++) {
        if (_hsLv[row + x] > 0) { rMin = x; break; }
      }
      if (rMin > bMaxX) continue;
      for (let x = bMaxX; x >= rMin; x--) {
        if (_hsLv[row + x] > 0) { rMax = x; break; }
      }

      const ny = y * freq + frame * riseRate;
      const rowWave = (fbm2(frame * 0.14, ny, seed, 2) - 0.5) * 2.0 * amp;
      const minDx = Math.floor(rowWave - amp * 0.35) - 1;
      const maxDx = Math.ceil(rowWave + amp * 0.35) + 1;
      const ax0 = Math.max(x0, rMin + minDx);
      const ax1 = Math.min(x1, rMax + maxDx);

      // Clear any original pixels in [rMin, rMax] that fall outside shifted destination range [ax0, ax1]
      if (rMin < ax0) level.fill(0, row + rMin, row + Math.min(ax0, rMax + 1));
      if (rMax > ax1) level.fill(0, row + Math.max(ax1 + 1, rMin), row + rMax + 1);

      // Precompute 2-octave Y terms once per active row
      const iy0 = Math.floor(ny), fy0 = ny - iy0, uy0 = fy0 * fy0 * (3 - 2 * fy0);
      const hy00 = (Math.imul(iy0, 668265263) + hs0) | 0, hy01 = (hy00 + 668265263) | 0;
      const ny1 = ny * 2.03;
      const iy1 = Math.floor(ny1), fy1 = ny1 - iy1, uy1 = fy1 * fy1 * (3 - 2 * fy1);
      const hy10 = (Math.imul(iy1, 668265263) + hs1) | 0, hy11 = (hy10 + 668265263) | 0;

      for (let x = ax0; x <= ax1; x++) {
        const rx = x * xFreq;
        let ix = Math.floor(rx), fx = rx - ix, ux = fx * fx * (3 - 2 * fx);
        let hx0 = Math.imul(ix, 374761393), hx1 = (hx0 + 374761393) | 0;
        let h0 = Math.imul(((hx0 + hy00) | 0) ^ (((hx0 + hy00) | 0) >>> 13), 1274126177);
        let h1 = Math.imul(((hx1 + hy00) | 0) ^ (((hx1 + hy00) | 0) >>> 13), 1274126177);
        let h2 = Math.imul(((hx0 + hy01) | 0) ^ (((hx0 + hy01) | 0) >>> 13), 1274126177);
        let h3 = Math.imul(((hx1 + hy01) | 0) ^ (((hx1 + hy01) | 0) >>> 13), 1274126177);
        let a = (h0 ^ (h0 >>> 16)) >>> 0, bb = (h1 ^ (h1 >>> 16)) >>> 0;
        let c = (h2 ^ (h2 >>> 16)) >>> 0, d = (h3 ^ (h3 >>> 16)) >>> 0;
        let ab = a + (bb - a) * ux, cd = c + (d - c) * ux;
        let sum = 0.5 * (ab + (cd - ab) * uy0);

        const rx1 = rx * 2.03;
        ix = Math.floor(rx1); fx = rx1 - ix; ux = fx * fx * (3 - 2 * fx);
        hx0 = Math.imul(ix, 374761393); hx1 = (hx0 + 374761393) | 0;
        h0 = Math.imul(((hx0 + hy10) | 0) ^ (((hx0 + hy10) | 0) >>> 13), 1274126177);
        h1 = Math.imul(((hx1 + hy10) | 0) ^ (((hx1 + hy10) | 0) >>> 13), 1274126177);
        h2 = Math.imul(((hx0 + hy11) | 0) ^ (((hx0 + hy11) | 0) >>> 13), 1274126177);
        h3 = Math.imul(((hx1 + hy11) | 0) ^ (((hx1 + hy11) | 0) >>> 13), 1274126177);
        a = (h0 ^ (h0 >>> 16)) >>> 0; bb = (h1 ^ (h1 >>> 16)) >>> 0;
        c = (h2 ^ (h2 >>> 16)) >>> 0; d = (h3 ^ (h3 >>> 16)) >>> 0;
        ab = a + (bb - a) * ux; cd = c + (d - c) * ux;
        sum += 0.25 * (ab + (cd - ab) * uy1);

        const local = (sum * INV_NORM2 - 0.5) * amp07;
        const dx = Math.round(rowWave + local);
        const sx = x - dx;
        const i = row + x;
        if (sx < 1 || sx > wm2) {
          level[i] = 0;
          continue;
        }
        const si = row + sx;
        level[i] = _hsLv[si];
        tint[i] = _hsTn[si];
        zone[i] = _hsZn[si];
      }
    }
  }
};
