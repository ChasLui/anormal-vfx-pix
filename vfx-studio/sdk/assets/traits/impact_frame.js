/** 冲击帧 — on the peak frame the shape snaps to two levels, with focus spikes around the blade head. */
export default {
  id: "impact_frame",
  type: "trait",
  stage: "overlay",
  name: "冲击帧",
  description: "峰值帧将形体压成高反差两级，并在刀头周围放射集中线",
  params: {
    threshold: { label: "触发", min: 0.15, max: 0.85, step: 0.05, value: 0.45 },
    invert: { label: "反相", min: 0, max: 1, step: 1, value: 1 }
  },
  // @section apply | 命中峰值帧高反差双级压平与放射集中线
  apply(surf, ctx, p) {
    if (ctx.impact < 1 - p.threshold) return;
    const flip = p.invert > 0.5 && ctx.impact < 0.95;
    const { level } = surf;
    // @section apply:binarize | 仅在有效包围盒内将前景白模压平为高反差两级
    const b = surf.scanBounds();
    if (b.minX <= b.maxX) {
      const w = surf.w;
      const hiLv = flip ? 1 : 6;
      const loLv = flip ? 6 : 1;
      for (let y = b.minY; y <= b.maxY; y++) {
        const row = y * w;
        for (let x = b.minX; x <= b.maxX; x++) {
          const v = level[row + x];
          if (v) level[row + x] = v >= 4 ? hiLv : loLv;
        }
      }
    }
    // @section apply:spikes | 围绕冲击中心绘制十四道放射集中线
    const rng = ctx.rng;
    const cx = ctx.tele.headX, cy = ctx.tele.headY;
    for (let k = 0; k < 14; k++) {
      const a = (k / 14) * Math.PI * 2 + rng() * 0.2;
      const r0 = 6 + rng() * 4;
      const r1 = r0 + 5 + rng() * 8;
      surf.line(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0, cx + Math.cos(a) * r1, cy + Math.sin(a) * r1, k % 2 ? 6 : 2);
    }
  }
};
