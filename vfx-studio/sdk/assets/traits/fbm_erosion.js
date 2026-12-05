/** 边缘侵蚀 — noise bites into the outer band of the shape. */
const INV_2_32 = 1 / 4294967296;
const INV_NORM4 = 1 / 0.9375;

let _erodeSrc = new Uint8Array(0);

// @section erode_classify | 逐层短路判定侵蚀噪声区间（0=抹除 1=高亮 2=保留）
function erodeClassify(x, y, seed, th0, th1) {
  const t0 = th0 * 0.9375, t1 = th1 * 0.9375;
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
  if (sum >= t1 + 1e-9) return 2;
  if (sum + 0.4375 < t0 - 1e-9) return 0;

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
  if (sum >= t1 + 1e-9) return 2;
  if (sum + 0.1875 < t0 - 1e-9) return 0;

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
  if (sum >= t1 + 1e-9) return 2;
  if (sum + 0.0625 < t0 - 1e-9) return 0;
  if (sum >= t0 + 1e-9 && sum + 0.0625 < t1 - 1e-9) return 1;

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
  const nv = (sum + 0.0625 * (ab + (cd - ab) * uy)) * INV_NORM4;
  return nv < th0 ? 0 : (nv < th1 ? 1 : 2);
}

export default {
  id: "fbm_erosion",
  type: "trait",
  stage: "surface",
  name: "边缘侵蚀",
  description: "噪声啃蚀形体外缘，留下有机缺口与高亮断面",
  params: {
    bite: { label: "强度", min: 0.2, max: 0.85, step: 0.05, value: 0.5 },
    scale: { label: "尺度", min: 0.08, max: 0.24, step: 0.01, value: 0.15 }
  },
  // @section apply | 对形体外缘像素执行 FBM 噪声侵蚀（包围盒裁剪与逐层短路）
  apply(surf, ctx, p) {
    const { w, h, level, tint, activeTint } = surf;
    const b = surf.scanBounds();
    if (b.minX > b.maxX) return;
    const n = w * h;
    if (_erodeSrc.length < n) _erodeSrc = new Uint8Array(n);
    const y0 = Math.max(2, b.minY), y1 = Math.min(h - 3, b.maxY);
    const x0 = Math.max(2, b.minX), x1 = Math.min(w - 3, b.maxX);
    const copyY0 = Math.max(0, y0 - 2), copyY1 = Math.min(h - 1, y1 + 2);
    const src = _erodeSrc;
    src.set(level.subarray(copyY0 * w, (copyY1 + 1) * w), copyY0 * w);

    const drift = ctx.element ? -ctx.element.motion.rise * 0.8 : 0.5;
    const yOff = ctx.frame * drift;
    const scale = p.scale;
    const seed = ctx.seed;
    const th0 = p.bite * 0.8;
    const th1 = th0 + 0.1;
    const w2 = w << 1;

    for (let y = y0; y <= y1; y++) {
      const row = y * w;
      const ys = y * scale + yOff;
      for (let x = x0; x <= x1; x++) {
        const i = row + x;
        const cur = src[i];
        if (!cur) continue;
        if (src[i - 2] && src[i + 2] && src[i - w2] && src[i + w2]) continue;
        const cls = erodeClassify(x * scale, ys, seed, th0, th1);
        if (cls === 0) level[i] = 0;
        else if (cls === 1) { level[i] = cur > 5 ? cur : 5; tint[i] = activeTint; }
      }
    }
  }
};
