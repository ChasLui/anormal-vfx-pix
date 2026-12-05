/** 故障撕裂 — horizontal slice displacement restricted to rows that contain effect pixels. */
let _gtLv = new Uint8Array(0);
let _gtTn = new Uint8Array(0);
let _gtZn = new Uint8Array(0);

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
    const { w, h, level, tint, zone } = surf;
    const rng = ctx.rng;
    const power = Math.min(1, p.chaos * (0.45 + ctx.impact * 0.9));
    const pHalf = power * 0.5;
    const wm1 = w - 1;
    const b = surf.scanBounds();
    const scanX0 = b.minX > 1 ? b.minX : 1;
    const scanX1 = b.maxX < wm1 - 1 ? b.maxX : wm1 - 1;
    if (b.minX > b.maxX || scanX0 > scanX1) {
      let y = 1;
      while (y < h - 1) {
        const bandH = 1 + ((rng() * 4) | 0);
        if (rng() < pHalf) rng();
        y += bandH;
      }
      return;
    }
    const n = w * h;
    if (_gtLv.length < n) {
      _gtLv = new Uint8Array(n);
      _gtTn = new Uint8Array(n);
      _gtZn = new Uint8Array(n);
    }
    const copyStart = b.minY * w, copyEnd = (b.maxY + 1) * w;
    _gtLv.set(level.subarray(copyStart, copyEnd), copyStart);
    _gtTn.set(tint.subarray(copyStart, copyEnd), copyStart);
    _gtZn.set(zone.subarray(copyStart, copyEnd), copyStart);

    const lv = _gtLv, tn = _gtTn, zn = _gtZn;
    const minY = b.minY, maxY = b.maxY;
    // @section apply:bands | 按随机条带高度偏移像素并叠加高亮噪点
    let y = 1;
    while (y < h - 1) {
      const bandH = 1 + ((rng() * 4) | 0);
      if (rng() < pHalf) {
        const dx = Math.round((rng() - 0.5) * 2 * p.shift * 0.6 * (1 + ctx.impact));
        const yEnd = Math.min(h - 1, y + bandH);
        if (yEnd > minY && y <= maxY) {
          for (let yy = Math.max(y, minY); yy < Math.min(yEnd, maxY + 1); yy++) {
            const row = yy * w;
            let has = false;
            for (let x = scanX0; x <= scanX1; x++) if (lv[row + x]) { has = true; break; }
            if (!has) continue;
            for (let x = 1; x < wm1; x++) {
              const i = row + x;
              const sx = x - dx;
              if (sx < 1 || sx >= wm1) { level[i] = 0; continue; }
              const si = row + sx;
              const sv = lv[si];
              level[i] = sv && rng() < 0.08 ? (sv < 6 ? sv + 1 : 6) : sv;
              tint[i] = tn[si];
              zone[i] = zn[si];
            }
          }
        }
      }
      y += bandH;
    }
  }
};
