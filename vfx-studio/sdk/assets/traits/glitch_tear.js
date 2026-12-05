/** 故障撕裂 — horizontal slice displacement restricted to rows that contain effect pixels. */
export default {
  id: "glitch_tear",
  type: "trait",
  stage: "deform",
  name: "故障撕裂",
  description: "仅对含特效像素的行做水平切片错位，命中帧加剧",
  params: {
    shift: { label: "错位", min: 2, max: 14, step: 1, value: 7 },
    chaos: { label: "频率", min: 0.2, max: 1, step: 0.05, value: 0.65 }
  },
  // @section apply | 对含像素扫描行执行随机水平切片错位
  apply(surf, ctx, p) {
    const { w, h } = surf;
    const rng = ctx.rng;
    const power = Math.min(1, p.chaos * (0.45 + ctx.impact * 0.9));
    const lv = surf.level.slice(), tn = surf.tint.slice(), zn = surf.zone.slice();
    // @section apply:bands | 按随机条带高度偏移像素并叠加高亮噪点
    let y = 1;
    while (y < h - 1) {
      const bandH = 1 + ((rng() * 4) | 0);
      if (rng() < power * 0.5) {
        const dx = Math.round((rng() - 0.5) * 2 * p.shift * 0.6 * (1 + ctx.impact));
        for (let yy = y; yy < Math.min(h - 1, y + bandH); yy++) {
          const row = yy * w;
          let has = false;
          for (let x = 1; x < w - 1; x++) if (lv[row + x]) { has = true; break; }
          if (!has) continue;
          for (let x = 1; x < w - 1; x++) {
            const i = row + x;
            const sx = x - dx;
            if (sx < 1 || sx >= w - 1) { surf.level[i] = 0; continue; }
            const si = row + sx;
            surf.level[i] = lv[si] && rng() < 0.08 ? Math.min(6, lv[si] + 1) : lv[si];
            surf.tint[i] = tn[si];
            surf.zone[i] = zn[si];
          }
        }
      }
      y += bandH;
    }
  }
};
