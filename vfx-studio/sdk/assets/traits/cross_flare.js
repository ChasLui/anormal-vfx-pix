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
  // @section apply | 从高亮核心发射宽幅横向耀斑与十字星芒（直接写入类型化缓冲）
  apply(surf, ctx, p) {
    const pts = surf.hotPoints;
    if (!pts.length) return;
    const count = Math.min(Math.round(p.count), pts.length);
    const len = Math.round(p.flareLen * 0.35 * (0.7 + ctx.impact * 0.6));
    const step = Math.max(1, Math.floor(pts.length / count));
    const { w, h, level, tint, zone, activeTint, activeZone } = surf;
    const wm1 = w - 1, hm1 = h - 1;
    // @section apply:flares | 逐点绘制横纵主轴耀斑与对角菱芒
    for (let k = 0; k < count; k++) {
      const pt = pts[(k * step + ctx.frame * 3) % pts.length];
      const cx = Math.round(pt[0]), cy = Math.round(pt[1]);
      const L = k === 0 ? len : Math.round(len * 0.62);
      const invL = 1 / Math.max(1, L);
      const inY = cy >= 1 && cy < hm1;
      const row = cy * w;
      const inYm1 = cy - 1 >= 1 && cy - 1 < hm1;
      const inYp1 = cy + 1 >= 1 && cy + 1 < hm1;
      // Wide anamorphic horizontal flare with soft outer shoulder
      for (let d = 1; d <= L; d++) {
        const f = d * invL;
        const lv = f < 0.30 ? 6 : (f < 0.62 ? 5 : (f < 0.85 ? 4 : 2));
        const xr = cx + d, xl = cx - d;
        if (inY) {
          if (xr >= 1 && xr < wm1) {
            const idx = row + xr;
            if (lv > level[idx]) { level[idx] = lv; tint[idx] = activeTint; zone[idx] = activeZone; }
          }
          if (xl >= 1 && xl < wm1) {
            const idx = row + xl;
            if (lv > level[idx]) { level[idx] = lv; tint[idx] = activeTint; zone[idx] = activeZone; }
          }
        }
        if (k === 0 && f < 0.24) {
          if (inYm1) {
            const rUp = row - w;
            if (xr >= 1 && xr < wm1 && level[rUp + xr] === 0) { level[rUp + xr] = 3; tint[rUp + xr] = activeTint; zone[rUp + xr] = activeZone; }
            if (xl >= 1 && xl < wm1 && level[rUp + xl] === 0) { level[rUp + xl] = 3; tint[rUp + xl] = activeTint; zone[rUp + xl] = activeZone; }
          }
          if (inYp1) {
            const rDn = row + w;
            if (xr >= 1 && xr < wm1 && level[rDn + xr] === 0) { level[rDn + xr] = 3; tint[rDn + xr] = activeTint; zone[rDn + xr] = activeZone; }
            if (xl >= 1 && xl < wm1 && level[rDn + xl] === 0) { level[rDn + xl] = 3; tint[rDn + xl] = activeTint; zone[rDn + xl] = activeZone; }
          }
        }
      }
      const V = Math.round(L * 0.48);
      const invV = 1 / Math.max(1, V);
      if (cx >= 1 && cx < wm1) {
        for (let d = 1; d <= V; d++) {
          const f = d * invV;
          const lv = f < 0.35 ? 6 : (f < 0.72 ? 5 : 3);
          const yd = cy + d, yu = cy - d;
          if (yd >= 1 && yd < hm1) {
            const idx = yd * w + cx;
            if (lv > level[idx]) { level[idx] = lv; tint[idx] = activeTint; zone[idx] = activeZone; }
          }
          if (yu >= 1 && yu < hm1) {
            const idx = yu * w + cx;
            if (lv > level[idx]) { level[idx] = lv; tint[idx] = activeTint; zone[idx] = activeZone; }
          }
        }
      }
      // Subtle diagonal diamond glints on primary flare
      if (k === 0) {
        const D = Math.max(2, Math.round(L * 0.22));
        const halfD = D * 0.5;
        for (let d = 1; d <= D; d++) {
          const lv = d <= halfD ? 5 : 3;
          const xr = cx + d, xl = cx - d, yd = cy + d, yu = cy - d;
          if (yd >= 1 && yd < hm1) {
            const rD = yd * w;
            if (xr >= 1 && xr < wm1 && lv > level[rD + xr]) { level[rD + xr] = lv; tint[rD + xr] = activeTint; zone[rD + xr] = activeZone; }
            if (xl >= 1 && xl < wm1 && lv > level[rD + xl]) { level[rD + xl] = lv; tint[rD + xl] = activeTint; zone[rD + xl] = activeZone; }
          }
          if (yu >= 1 && yu < hm1) {
            const rU = yu * w;
            if (xr >= 1 && xr < wm1 && lv > level[rU + xr]) { level[rU + xr] = lv; tint[rU + xr] = activeTint; zone[rU + xr] = activeZone; }
            if (xl >= 1 && xl < wm1 && lv > level[rU + xl]) { level[rU + xl] = lv; tint[rU + xl] = activeTint; zone[rU + xl] = activeZone; }
          }
        }
      }
      if (inY && cx >= 1 && cx < wm1) {
        const idx = row + cx;
        if (6 > level[idx]) { level[idx] = 6; tint[idx] = activeTint; zone[idx] = activeZone; }
      }
      surf.addLight(cx, cy, L * 0.58, 0.56);
    }
  }
};
