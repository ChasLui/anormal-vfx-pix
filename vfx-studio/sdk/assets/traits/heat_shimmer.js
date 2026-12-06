/** 热浪折射 — convective FBM wave horizontal refraction across active pixel rows. */
import { fbm2 } from "../../core/math.js";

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
  // @section apply | 拷贝活跃行像素并按 FBM 对流波纹执行逐行水平折射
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
    const riseRate = ctx.element ? Math.max(0.3, Math.abs(ctx.element.motion.rise) * 0.55) : 0.45;
    const amp = p.amp * (0.85 + (ctx.impact || 0) * 0.45);
    const freq = p.freq;
    const pad = Math.ceil(amp) + 1;
    const x0 = Math.max(1, b.minX - pad);
    const x1 = Math.min(w - 2, b.maxX + pad);
    const wm2 = w - 2;

    for (let y = y0; y <= y1; y++) {
      const row = y * w;
      const ny = y * freq + frame * riseRate;
      const rowWave = (fbm2(frame * 0.14, ny, seed, 2) - 0.5) * 2.0 * amp;
      for (let x = x0; x <= x1; x++) {
        const local = (fbm2(x * freq * 0.75, ny, seed + 19, 2) - 0.5) * amp * 0.7;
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
