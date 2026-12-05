/**
 * 冲击波纹 — Expanding FBM-broken shock rings + radial velocity sparks triggered on impact peaks.
 */
import { fbm2, lerp } from "../../core/math.js";

export default {
  id: "shock_rings",
  type: "trait",
  stage: "overlay",
  name: "冲击波纹",
  description: "在峰值命中帧引爆双层碎裂冲击环与放射流光，接入元素可染成元素波纹",
  params: {
    power: { label: "尺度", min: 0.6, max: 1.8, step: 0.1, value: 1.2 },
    rings: { label: "环数", min: 1, max: 3, step: 1, value: 2 }
  },
  // @section apply | 峰值命中触发多层碎裂扩张冲击波与流光刺
  apply(surf, ctx, p) {
    const st = ctx.state;
    // @section apply:spawn | 检测命中上升沿并压入延迟冲击环队列
    if (!st.rings) { st.rings = []; st.prevImp = 0; }
    if (ctx.impact >= 0.7 && st.prevImp < 0.7) {
      const cx = ctx.tele?.headX ?? surf.cx;
      const cy = ctx.tele?.headY ?? surf.cy;
      const cnt = Math.round(p.rings);
      for (let k = 0; k < cnt; k++) {
        st.rings.push({ age: -k * 2, maxAge: 8 + k * 2, x: cx, y: cy, maxR: (26 - k * 5) * p.power });
      }
    }
    st.prevImp = ctx.impact;

    // @section apply:render_rings | 逐环推进扩张半径、噪声碎裂与放射流光
    const next = [];
    const { w, h } = surf;
    for (const rg of st.rings) {
      rg.age++;
      if (rg.age > rg.maxAge) continue;
      next.push(rg);
      if (rg.age < 0) continue;
      const u = rg.age / rg.maxAge;
      const rad = lerp(4, rg.maxR, 1 - Math.pow(1 - u, 3));
      const thick = Math.max(0.85, lerp(3.2, 0.75, u));
      const x0 = Math.max(2, Math.floor(rg.x - rad - 4)), x1 = Math.min(w - 3, Math.ceil(rg.x + rad + 4));
      const y0 = Math.max(2, Math.floor(rg.y - rad - 4)), y1 = Math.min(h - 3, Math.ceil(rg.y + rad + 4));
      const rMin = rad - thick - 0.5, rMin2 = rMin > 0 ? rMin * rMin : 0;
      const rMax = rad + thick + 0.5, rMax2 = rMax * rMax;
      const u32 = u * 3.2, thU = (u - 0.22) * 1.28;
      const deco = [];
      for (let y = y0; y <= y1; y++) {
        const dy = y - rg.y, dy2 = dy * dy;
        for (let x = x0; x <= x1; x++) {
          const dx = x - rg.x, d2 = dx * dx + dy2;
          if (d2 < rMin2 || d2 > rMax2) continue;
          const d = Math.hypot(dx, dy);
          const diff = d - rad;
          if (Math.abs(diff) <= thick) {
            if (u > 0.22 && fbm2(x * 0.17 + u32, y * 0.17, ctx.seed) < thU) continue;
            // Leading outer edge burns hottest (lv 6), inner trailing wake cools smoothly (lv 3..2)
            const isLip = diff > 0 && diff < thick * 0.55;
            const lv = isLip && u < 0.45 ? 6 : (u < 0.3 ? 5 : (u < 0.65 ? 4 : 2));
            surf.put(x, y, lv, dx / Math.max(1, d), dy / Math.max(1, d));
            if (ctx.element && ((x + y) % 13 === 0)) deco.push([x, y]);
          }
        }
      }
      // Radial burst speed-streaks shooting off the expanding wave on early frames
      if (u < 0.55) {
        const sparkN = 8;
        for (let s = 0; s < sparkN; s++) {
          const ang = (s / sparkN) * Math.PI * 2 + (ctx.seed % 11) * 0.37;
          const ca = Math.cos(ang), sa = Math.sin(ang);
          const r0 = rad * 0.88, r1 = rad + lerp(7, 2, u);
          surf.line(rg.x + ca * r0, rg.y + sa * r0, rg.x + ca * r1, rg.y + sa * r1, u < 0.25 ? 6 : 4);
        }
      }
      if (ctx.element && deco.length) ctx.element.decorate(surf, deco, ctx);
      surf.addLight(rg.x, rg.y, rad * 0.62 + 4, 0.52 * (1 - u));
    }
    st.rings = next;
  }
};
