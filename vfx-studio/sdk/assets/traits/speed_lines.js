/** 动势速度线 — radial manga-style speed streaks focused around the shape centroid. */
import { clamp } from "../../core/math.js";

export default {
  id: "speed_lines",
  type: "trait",
  stage: "overlay",
  name: "动势速度线",
  description: "围绕特效质心放射的漫画感锐利速度线，命中峰值时大幅加密并拉长",
  params: {
    density: { label: "密度", min: 10, max: 36, step: 2, value: 22 },
    reach: { label: "长度", min: 6, max: 20, step: 1, value: 14 }
  },
  // @section apply | 定位有效质心并绘制放射状漫画速度线
  apply(surf, ctx, p) {
    const b = surf.scanBounds();
    if (b.minX > b.maxX) return;
    const cx = surf.count > 0 ? surf.cx : (b.minX + b.maxX) * 0.5;
    const cy = surf.count > 0 ? surf.cy : (b.minY + b.maxY) * 0.5;
    const bw = Math.max(8, b.maxX - b.minX);
    const bh = Math.max(8, b.maxY - b.minY);
    const baseR = clamp(Math.hypot(bw, bh) * 0.32, 10, 34);
    const imp = ctx.impact || 0;
    const rng = ctx.rng;
    const el = ctx.element;
    const count = Math.round(p.density * (0.55 + imp * 0.85));
    const maxReach = p.reach * (0.75 + imp * 0.55);
    const deco = [];

    // @section apply:rays | 按角度步进与微扰绘制锥形辐射速度线与暗边衬托
    for (let k = 0; k < count; k++) {
      const ang = (k / Math.max(1, count)) * Math.PI * 2 + (rng() - 0.5) * 0.28 + (ctx.frame || 0) * 0.09;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const r0 = baseR * (0.55 + rng() * 0.55);
      const len = maxReach * (0.45 + rng() * 0.75);
      const r1 = Math.min(Math.min(surf.w, surf.h) * 0.46, r0 + len);
      if (r1 <= r0 + 2) continue;
      const major = k % 3 === 0;
      const x0 = cx + ca * r0, y0 = cy + sa * r0;
      const xm = cx + ca * (r0 + (r1 - r0) * 0.45), ym = cy + sa * (r0 + (r1 - r0) * 0.45);
      const x1 = cx + ca * r1, y1 = cy + sa * r1;

      surf.line(x0, y0, xm, ym, major ? (imp > 0.4 ? 6 : 5) : 4);
      surf.line(xm, ym, x1, y1, major ? 4 : 2);
      if (major) {
        surf.putBehind(x0 - sa, y0 + ca, 1);
        surf.putBehind(xm - sa, ym + ca, 1);
        if (el && k % 6 === 0) deco.push([Math.round(xm), Math.round(ym)]);
      }
    }
    if (el && deco.length) el.decorate(surf, deco, ctx);
  }
};
