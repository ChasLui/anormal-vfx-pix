/** 色散裂边 — white-box chromatic dispersion ghosting (cool shadow left, hot highlight right). */
let _csLv = new Uint8Array(0);
let _csTn = new Uint8Array(0);
let _csZn = new Uint8Array(0);

export default {
  id: "chromatic_split",
  type: "trait",
  stage: "overlay",
  name: "色散裂边",
  description: "在白模轮廓左右生成冷暗重影与炽亮偏移棱边，命中峰值加剧色散",
  params: {
    offset: { label: "偏移", min: 1, max: 5, step: 1, value: 2 },
    intensity: { label: "强度", min: 0.3, max: 1.5, step: 0.1, value: 1.0 }
  },
  // @section apply | 在白模轮廓左右两侧叠加冷影与暖亮偏移重影
  apply(surf, ctx, p) {
    const b = surf.scanBounds();
    if (b.minX > b.maxX) return;
    const { w, h, level, tint, zone, activeTint } = surf;
    const n = w * h;
    if (_csLv.length < n) {
      _csLv = new Uint8Array(n);
      _csTn = new Uint8Array(n);
      _csZn = new Uint8Array(n);
    }
    const boost = 1 + (ctx.impact || 0) * 0.65;
    const dx = Math.max(1, Math.round(p.offset * boost));
    const dy = (ctx.impact || 0) > 0.5 ? 1 : 0;
    const copyMinY = Math.max(0, b.minY - dy);
    const copyMaxY = Math.min(h - 1, b.maxY + dy);
    const copyStart = copyMinY * w;
    const copyEnd = (copyMaxY + 1) * w;
    _csLv.set(level.subarray(copyStart, copyEnd), copyStart);
    _csTn.set(tint.subarray(copyStart, copyEnd), copyStart);
    _csZn.set(zone.subarray(copyStart, copyEnd), copyStart);

    // @section apply:ghost_shift | 沿水平轴生成左暗影与右亮刃色散偏移
    const strong = p.intensity >= 0.85;
    const wm2 = w - 2, hm2 = h - 2;
    const y0 = Math.max(1, b.minY), y1 = Math.min(hm2, b.maxY);
    const x0 = Math.max(1, b.minX), x1 = Math.min(wm2, b.maxX);

    for (let y = y0; y <= y1; y++) {
      const row = y * w;
      const yR = y - dy >= 1 ? y - dy : y;
      const yL = y + dy <= hm2 ? y + dy : y;
      const rowR = yR * w;
      const rowL = yL * w;
      for (let x = x0; x <= x1; x++) {
        const sv = _csLv[row + x];
        if (sv < 2) continue;
        const sz = _csZn[row + x];

        // Left cool shadow split (lv 2..3) drawn into empty or darker pixels
        const lx = x - dx;
        if (lx >= 1 && lx <= wm2) {
          const li = rowL + lx;
          if (level[li] === 0) {
            level[li] = sv >= 5 && strong ? 3 : 2;
            tint[li] = activeTint || _csTn[row + x];
            zone[li] = sz;
          }
        }

        // Right warm bright split (lv 5..6) on outer highlight flank
        const rx = x + dx;
        if (rx >= 1 && rx <= wm2) {
          const ri = rowR + rx;
          if (_csLv[ri] < 4) {
            const hiLv = sv >= 5 && strong ? 6 : 5;
            if (hiLv > level[ri]) {
              level[ri] = hiLv;
              tint[ri] = activeTint || _csTn[row + x];
              zone[ri] = sz;
            }
          }
        }
      }
    }
  }
};
