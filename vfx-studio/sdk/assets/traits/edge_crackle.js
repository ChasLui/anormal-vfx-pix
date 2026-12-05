/** 轮廓电弧 — branching 3-segment dielectric arcs jumping along silhouette boundaries. */
export default {
  id: "edge_crackle",
  type: "trait",
  stage: "surface",
  name: "轮廓电弧",
  description: "沿形体边界跳跃的分叉高压电弧，接入元素后替换为对应微粒",
  params: {
    bolts: { label: "数量", min: 2, max: 12, step: 1, value: 6 },
    reach: { label: "跨度", min: 6, max: 22, step: 1, value: 14 }
  },
  // @section apply | 沿轮廓边界生成三段分叉电弧与元素微粒
  apply(surf, ctx, p) {
    const pts = surf.edgePoints;
    if (pts.length < 6) return;
    const rng = ctx.rng;
    const el = ctx.element;
    const bias = el ? el.motion.rise * 2.5 : 0;
    const n = Math.min(Math.round(p.bolts), Math.floor(pts.length / 4));
    const reach = p.reach * 0.72;
    // @section apply:bolts | 匹配边界起止点并绘制三段锯齿电弧
    for (let b = 0; b < n; b++) {
      const a = pts[(rng() * pts.length) | 0];
      let best = null, bestDiff = Infinity;
      for (let k = 0; k < 14; k++) {
        const c = pts[(rng() * pts.length) | 0];
        const cdx = c[0] - a[0], cdy = c[1] - a[1];
        const d2 = cdx * cdx + cdy * cdy;
        if (d2 >= 16) {
          const d = Math.sqrt(d2);
          const diff = d >= reach ? d - reach : reach - d;
          if (diff < bestDiff) { bestDiff = diff; best = c; }
        }
      }
      if (!best) continue;
      // 3-segment jagged lightning path
      const m1x = a[0] + (best[0] - a[0]) * 0.35 + (rng() - 0.5) * reach * 0.75;
      const m1y = a[1] + (best[1] - a[1]) * 0.35 + (rng() - 0.5) * reach * 0.75 + bias * 0.6;
      const m2x = a[0] + (best[0] - a[0]) * 0.68 + (rng() - 0.5) * reach * 0.75;
      const m2y = a[1] + (best[1] - a[1]) * 0.68 + (rng() - 0.5) * reach * 0.75 + bias;

      surf.putBehind(m1x + 1, m1y, 3);
      surf.putBehind(m2x - 1, m2y, 3);
      surf.line(a[0], a[1], m1x, m1y, 5);
      surf.line(m1x, m1y, m2x, m2y, 6);
      surf.line(m2x, m2y, best[0], best[1], 5);
      surf.put(m1x, m1y, 6);
      surf.put(m2x, m2y, 6);
      surf.addLight((m1x + m2x) * 0.5, (m1y + m2y) * 0.5, 5.2, 0.42);

      // Branching micro-fork twig
      if (b % 2 === 0) {
        const fx = m2x + (rng() - 0.5) * 10;
        const fy = m2y + (rng() - 0.5) * 10 + bias * 0.5;
        surf.line(m2x, m2y, fx, fy, 4);
        surf.put(fx, fy, 6);
      }
      if (el) el.decorate(surf, [[Math.round(m1x), Math.round(m1y)]], ctx);
    }
  }
};
