/** 符文环轨 — perspective elliptical rune orbit with front/back zone occlusion around centroid. */
import { clamp } from "../../core/math.js";

// @section draw_rune_node | 在指定像素坐标绘制带前后深度层的微型像素符文节点
function drawRuneNode(surf, gx, gy, variant, z) {
  const cx = Math.round(gx), cy = Math.round(gy);
  const bright = z === 0 ? 6 : 5;
  const mid = z === 0 ? 4 : 3;
  const rim = 1;
  surf.putBehind(cx, cy + 3, rim, z);
  surf.putBehind(cx, cy - 3, rim, z);
  if (variant === 0) {
    // Diamond sigil
    surf.put(cx, cy - 2, mid, 0, 0, -1, z);
    surf.put(cx + 2, cy, mid, 0, 0, -1, z);
    surf.put(cx, cy + 2, mid, 0, 0, -1, z);
    surf.put(cx - 2, cy, mid, 0, 0, -1, z);
    surf.put(cx + 1, cy - 1, mid, 0, 0, -1, z);
    surf.put(cx - 1, cy + 1, mid, 0, 0, -1, z);
    surf.put(cx, cy, bright, 0, 0, -1, z);
  } else if (variant === 1) {
    // Pillar cross rune
    surf.line(cx, cy - 2, cx, cy + 2, mid, z);
    surf.line(cx - 2, cy, cx + 2, cy, mid, z);
    surf.put(cx + 1, cy - 2, 3, 0, 0, -1, z);
    surf.put(cx - 1, cy + 2, 3, 0, 0, -1, z);
    surf.put(cx, cy, bright, 0, 0, -1, z);
  } else {
    // Twin chevron rune
    surf.put(cx - 2, cy - 1, mid, 0, 0, -1, z);
    surf.put(cx - 1, cy - 2, mid, 0, 0, -1, z);
    surf.put(cx + 1, cy - 2, mid, 0, 0, -1, z);
    surf.put(cx + 2, cy - 1, mid, 0, 0, -1, z);
    surf.put(cx - 1, cy + 1, 3, 0, 0, -1, z);
    surf.put(cx + 1, cy + 1, 3, 0, 0, -1, z);
    surf.put(cx, cy + 2, mid, 0, 0, -1, z);
    surf.put(cx, cy, bright, 0, 0, -1, z);
  }
}

export default {
  id: "runic_orbit",
  type: "trait",
  stage: "overlay",
  name: "符文环轨",
  description: "围绕特效质心在透视扁椭圆轨道旋转的像素符文节点，自动区分前后遮挡层",
  params: {
    count: { label: "符文数", min: 3, max: 8, step: 1, value: 5 },
    radius: { label: "半径", min: 16, max: 42, step: 2, value: 28 },
    tilt: { label: "扁率", min: 0.25, max: 0.75, step: 0.05, value: 0.42 }
  },
  // @section apply | 绘制透视扁椭圆虚线轨并按前后深度层分布旋转符文节点
  apply(surf, ctx, p) {
    const b = surf.scanBounds();
    const cx = surf.count > 0 ? surf.cx : (b.minX <= b.maxX ? (b.minX + b.maxX) * 0.5 : surf.w * 0.5);
    const cy = surf.count > 0 ? surf.cy : (b.minX <= b.maxX ? (b.minY + b.maxY) * 0.5 : surf.h * 0.5);
    const rx = clamp(p.radius, 12, surf.w * 0.44);
    const ry = rx * clamp(p.tilt, 0.2, 0.8);
    const frame = ctx.frame || 0;
    const baseRot = frame * 0.24 + (ctx.seed || 3) * 0.17;
    const count = Math.round(p.count);
    const el = ctx.element;
    const deco = [];

    // @section apply:orbit_track | 绘制分段虚线椭圆轨道并按前后半周分配 zone
    const segs = 48;
    for (let s = 0; s < segs; s++) {
      if ((s & 3) === 3) continue;
      const a = baseRot + (s / segs) * Math.PI * 2;
      const sa = Math.sin(a);
      const z = sa < 0 ? 1 : 0;
      const ox = cx + Math.cos(a) * rx;
      const oy = cy + sa * ry;
      const lv = z === 0 ? ((s & 1) === 0 ? 3 : 2) : 2;
      surf.putBehind(ox, oy, lv, z);
    }

    // @section apply:rune_nodes | 沿轨道等距放置旋转像素符文节点与微光
    for (let k = 0; k < count; k++) {
      const a = baseRot + (k / count) * Math.PI * 2;
      const sa = Math.sin(a);
      const z = sa < 0 ? 1 : 0;
      const gx = cx + Math.cos(a) * rx;
      const gy = cy + sa * ry;
      drawRuneNode(surf, gx, gy, k % 3, z);
      surf.addLight(gx, gy, z === 0 ? 5.2 : 3.6, z === 0 ? 0.34 : 0.18);
      if (el && z === 0) deco.push([Math.round(gx), Math.round(gy)]);
    }
    if (el && deco.length) el.decorate(surf, deco, ctx);
  }
};
