/** 像素抖动 — deterministic Bayer 4x4 ordered dithering across mid-low white-box levels. */
import { BAYER4 } from "../../core/math.js";

export default {
  id: "pixel_dither",
  type: "trait",
  stage: "surface",
  name: "像素抖动",
  description: "使用 4×4 有序抖动矩阵对中低明度层做复古像素阶梯网点化处理",
  params: {
    strength: { label: "抖动强度", min: 0.2, max: 1.0, step: 0.05, value: 0.65 },
    cutoff: { label: "最高阶", min: 2, max: 5, step: 1, value: 4 }
  },
  // @section apply | 在包围盒内对中低层级执行确定性 Bayer 4×4 有序像素抖动
  apply(surf, ctx, p) {
    const b = surf.scanBounds();
    if (b.minX > b.maxX) return;
    const { w, h, level, tint, activeTint } = surf;
    const strength = p.strength;
    const cutoff = Math.min(5, Math.max(2, Math.round(p.cutoff)));
    const phaseX = (ctx.frame || 0) & 3;
    const phaseY = ((ctx.frame || 0) >> 1) & 3;
    const y0 = Math.max(1, b.minY), y1 = Math.min(h - 2, b.maxY);
    const x0 = Math.max(1, b.minX), x1 = Math.min(w - 2, b.maxX);

    // @section apply:bayer_pass | 按像素位置查表对比有序阈值并降阶或镂空
    for (let y = y0; y <= y1; y++) {
      const row = y * w;
      const by = ((y + phaseY) & 3) << 2;
      for (let x = x0; x <= x1; x++) {
        const i = row + x;
        const lv = level[i];
        if (lv === 0 || lv > cutoff) continue;
        const th = BAYER4[by | ((x + phaseX) & 3)];
        const norm = (lv - 0.5) / cutoff;
        const dropBias = (1 - norm) * strength;
        if (lv === 1) {
          if (th < dropBias * 0.85) level[i] = 0;
        } else if (th < dropBias) {
          level[i] = lv - 1;
          if (activeTint) tint[i] = activeTint;
        } else if (lv >= 3 && th > 1 - strength * 0.22) {
          level[i] = lv + 1 <= 5 ? lv + 1 : 5;
          if (activeTint) tint[i] = activeTint;
        }
      }
    }
  }
};
