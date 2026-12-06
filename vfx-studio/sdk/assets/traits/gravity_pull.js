/** 星尘吸入 — inward-spiraling suction micro-streaks converging toward the shape center. */
import { clamp, lerp } from "../../core/math.js";

export default {
  id: "gravity_pull",
  type: "trait",
  stage: "trail",
  name: "星尘吸入",
  description: "由外向内螺旋收敛的蓄力吸入微线，接入元素后附着对应微粒",
  params: {
    count: { label: "数量", min: 8, max: 36, step: 2, value: 20 },
    speed: { label: "流速", min: 0.5, max: 2.2, step: 0.1, value: 1.3 }
  },
  // @section apply | 计算汇聚质心并绘制向内螺旋收敛的吸入流线
  apply(surf, ctx, p) {
    const b = surf.scanBounds();
    if (b.minX > b.maxX) return;
    const cx = surf.count > 0 ? surf.cx : (b.minX + b.maxX) * 0.5;
    const cy = surf.count > 0 ? surf.cy : (b.minY + b.maxY) * 0.5;
    const bw = Math.max(10, b.maxX - b.minX);
    const bh = Math.max(10, b.maxY - b.minY);
    const maxR = clamp(Math.hypot(bw, bh) * 0.65, 18, Math.min(surf.w, surf.h) * 0.45);
    const count = Math.round(p.count);
    const speed = p.speed;
    const frame = ctx.frame || 0;
    const seed = ctx.seed || 7;
    const el = ctx.element;
    const riseBias = el ? el.motion.rise * 0.8 : 0;
    const deco = [];

    // @section apply:spirals | 逐条计算粒子相位并沿对数螺旋向中心绘制拖尾微线
    for (let k = 0; k < count; k++) {
      const h0 = Math.sin(k * 127.1 + seed * 31.7) * 43758.5453;
      const frac0 = h0 - Math.floor(h0);
      const h1 = Math.sin(k * 269.5 + seed * 17.3) * 43758.5453;
      const frac1 = h1 - Math.floor(h1);

      const phase = (frac0 + frame * 0.085 * speed) % 1;
      const rHead = lerp(maxR, 3.5, phase * phase);
      const rTail = Math.min(maxR + 4, rHead + lerp(4, 11, phase));
      const swirl = (1 - phase) * 1.45;
      const baseAng = frac1 * Math.PI * 2;
      const angHead = baseAng + swirl;
      const angTail = baseAng + swirl - 0.32;

      const hx = cx + Math.cos(angHead) * rHead;
      const hy = cy + Math.sin(angHead) * rHead + riseBias * (1 - phase);
      const tx = cx + Math.cos(angTail) * rTail;
      const ty = cy + Math.sin(angTail) * rTail + riseBias * (1 - phase) * 1.3;
      const mx = (hx + tx) * 0.5;
      const my = (hy + ty) * 0.5;

      const steps = 6;
      for (let s = 0; s <= steps; s++) {
        const u = s / steps;
        const px = lerp(tx, hx, u);
        const py = lerp(ty, hy, u);
        const lv = u > 0.78 ? (phase > 0.65 ? 5 : 4) : (u > 0.35 ? 3 : 2);
        surf.putBehind(px, py, lv);
      }
      if (phase > 0.55) {
        surf.putBehind(hx, hy, 6);
        if (k % 4 === 0) surf.addLight(hx, hy, 3.5, 0.24);
      }
      if (el && k % 5 === 0 && phase > 0.35 && phase < 0.85) {
        deco.push([Math.round(mx), Math.round(my)]);
      }
    }
    if (el && deco.length) el.decorate(surf, deco, ctx);
  }
};
