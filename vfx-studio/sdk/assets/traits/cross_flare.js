/** 星芒 — anamorphic cross flares emitted from hot-core pixels. */
export default {
  id: "cross_flare",
  type: "trait",
  stage: "overlay",
  name: "星芒",
  description: "从最亮核心像素发射横向耀斑与十字星芒",
  params: {
    flareLen: { label: "长度", min: 12, max: 52, step: 2, value: 32 },
    count: { label: "个数", min: 1, max: 6, step: 1, value: 3 }
  },
  // @section apply | 从高亮核心发射宽幅横向耀斑与十字星芒
  apply(surf, ctx, p) {
    const pts = surf.hotPoints;
    if (!pts.length) return;
    const count = Math.min(Math.round(p.count), pts.length);
    const len = Math.round(p.flareLen * 0.35 * (0.7 + ctx.impact * 0.6));
    const step = Math.max(1, Math.floor(pts.length / count));
    // @section apply:flares | 逐点绘制横纵主轴耀斑与对角菱芒
    for (let k = 0; k < count; k++) {
      const [cx, cy] = pts[(k * step + ctx.frame * 3) % pts.length];
      const L = k === 0 ? len : Math.round(len * 0.62);
      // Wide anamorphic horizontal flare with soft outer shoulder
      for (let d = 1; d <= L; d++) {
        const f = d / Math.max(1, L);
        const lv = f < 0.30 ? 6 : (f < 0.62 ? 5 : (f < 0.85 ? 4 : 2));
        surf.put(cx + d, cy, lv);
        surf.put(cx - d, cy, lv);
        if (k === 0 && f < 0.24) {
          surf.putBehind(cx + d, cy - 1, 3);
          surf.putBehind(cx + d, cy + 1, 3);
          surf.putBehind(cx - d, cy - 1, 3);
          surf.putBehind(cx - d, cy + 1, 3);
        }
      }
      const V = Math.round(L * 0.48);
      for (let d = 1; d <= V; d++) {
        const f = d / Math.max(1, V);
        const lv = f < 0.35 ? 6 : (f < 0.72 ? 5 : 3);
        surf.put(cx, cy + d, lv);
        surf.put(cx, cy - d, lv);
      }
      // Subtle diagonal diamond glints on primary flare
      if (k === 0) {
        const D = Math.max(2, Math.round(L * 0.22));
        for (let d = 1; d <= D; d++) {
          const lv = d <= D * 0.5 ? 5 : 3;
          surf.put(cx + d, cy + d, lv); surf.put(cx - d, cy - d, lv);
          surf.put(cx + d, cy - d, lv); surf.put(cx - d, cy + d, lv);
        }
      }
      surf.put(cx, cy, 6);
      surf.addLight(cx, cy, L * 0.58, 0.56);
    }
  }
};
