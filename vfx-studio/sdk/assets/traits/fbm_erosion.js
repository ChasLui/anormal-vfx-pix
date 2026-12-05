/** 边缘侵蚀 — noise bites into the outer band of the shape. */
import { fbm2 } from "../../core/math.js";

let _erodeSrc = new Uint8Array(0);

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
  // @section apply | 对形体外缘像素执行 FBM 噪声侵蚀（包围盒裁剪与零拷贝复用）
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
        const nv = fbm2(x * scale, ys, seed);
        if (nv < th0) level[i] = 0;
        else if (nv < th1) { level[i] = cur > 5 ? cur : 5; tint[i] = activeTint; }
      }
    }
  }
};
