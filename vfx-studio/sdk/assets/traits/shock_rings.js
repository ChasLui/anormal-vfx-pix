/**
 * 冲击波纹 — Expanding FBM-broken shock rings + radial velocity sparks triggered on impact peaks.
 */
import { lerp } from "../../core/math.js";

const INV_2_32 = 1 / 4294967296;
const INV_NORM4 = 1 / 0.9375;

// @section fbm4_below | 逐层短路判定四倍频 FBM 是否低于阈值
function fbm4Below(x, y, seed, th) {
  const th9375 = th * 0.9375;
  let sd = seed | 0;
  let sum = 0;

  let sx = x, sy = y;
  let ix = Math.floor(sx), iy = Math.floor(sy), fx = sx - ix, fy = sy - iy;
  let ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
  let hx0 = Math.imul(ix | 0, 374761393), hx1 = (hx0 + 374761393) | 0;
  let hy0 = (Math.imul(iy | 0, 668265263) + Math.imul(sd, 982451653)) | 0, hy1 = (hy0 + 668265263) | 0;
  let h = (hx0 + hy0) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); let a = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx1 + hy0) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); let b = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx0 + hy1) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); let c = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx1 + hy1) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); let d = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  let ab = a + (b - a) * ux, cd = c + (d - c) * ux;
  sum = 0.5 * (ab + (cd - ab) * uy);
  if (sum >= th9375 + 1e-9) return false;
  if (sum + 0.4375 < th9375 - 1e-9) return true;

  sx *= 2.03; sy *= 2.03; sd = (sd + 17) | 0;
  ix = Math.floor(sx); iy = Math.floor(sy); fx = sx - ix; fy = sy - iy;
  ux = fx * fx * (3 - 2 * fx); uy = fy * fy * (3 - 2 * fy);
  hx0 = Math.imul(ix | 0, 374761393); hx1 = (hx0 + 374761393) | 0;
  hy0 = (Math.imul(iy | 0, 668265263) + Math.imul(sd, 982451653)) | 0; hy1 = (hy0 + 668265263) | 0;
  h = (hx0 + hy0) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); a = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx1 + hy0) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); b = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx0 + hy1) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); c = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx1 + hy1) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); d = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  ab = a + (b - a) * ux; cd = c + (d - c) * ux;
  sum += 0.25 * (ab + (cd - ab) * uy);
  if (sum >= th9375 + 1e-9) return false;
  if (sum + 0.1875 < th9375 - 1e-9) return true;

  sx *= 2.03; sy *= 2.03; sd = (sd + 17) | 0;
  ix = Math.floor(sx); iy = Math.floor(sy); fx = sx - ix; fy = sy - iy;
  ux = fx * fx * (3 - 2 * fx); uy = fy * fy * (3 - 2 * fy);
  hx0 = Math.imul(ix | 0, 374761393); hx1 = (hx0 + 374761393) | 0;
  hy0 = (Math.imul(iy | 0, 668265263) + Math.imul(sd, 982451653)) | 0; hy1 = (hy0 + 668265263) | 0;
  h = (hx0 + hy0) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); a = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx1 + hy0) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); b = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx0 + hy1) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); c = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx1 + hy1) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); d = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  ab = a + (b - a) * ux; cd = c + (d - c) * ux;
  sum += 0.125 * (ab + (cd - ab) * uy);
  if (sum >= th9375 + 1e-9) return false;
  if (sum + 0.0625 < th9375 - 1e-9) return true;

  sx *= 2.03; sy *= 2.03; sd = (sd + 17) | 0;
  ix = Math.floor(sx); iy = Math.floor(sy); fx = sx - ix; fy = sy - iy;
  ux = fx * fx * (3 - 2 * fx); uy = fy * fy * (3 - 2 * fy);
  hx0 = Math.imul(ix | 0, 374761393); hx1 = (hx0 + 374761393) | 0;
  hy0 = (Math.imul(iy | 0, 668265263) + Math.imul(sd, 982451653)) | 0; hy1 = (hy0 + 668265263) | 0;
  h = (hx0 + hy0) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); a = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx1 + hy0) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); b = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx0 + hy1) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); c = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  h = (hx1 + hy1) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); d = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
  ab = a + (b - a) * ux; cd = c + (d - c) * ux;
  sum += 0.0625 * (ab + (cd - ab) * uy);
  return sum * INV_NORM4 < th;
}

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

    // @section apply:render_rings | 逐环推进扩张半径、圆环跨度裁剪、直写与放射流光
    const next = [];
    const { w, h, level, tint, zone, flowX, flowY } = surf;
    const hasEl = Boolean(ctx.element);
    const seed = ctx.seed;
    const sparkPhase = (seed % 11) * 0.37;
    for (const rg of st.rings) {
      rg.age++;
      if (rg.age > rg.maxAge) continue;
      next.push(rg);
      if (rg.age < 0) continue;
      const u = rg.age / rg.maxAge;
      const rad = lerp(4, rg.maxR, 1 - Math.pow(1 - u, 3));
      const thick = Math.max(0.85, lerp(3.2, 0.75, u));
      const rMin = rad - thick - 0.5, rMin2 = rMin > 0 ? rMin * rMin : 0;
      const rMax = rad + thick + 0.5, rMax2 = rMax * rMax;
      const xMinClamp = Math.max(2, Math.floor(rg.x - rMax)), xMaxClamp = Math.min(w - 3, Math.ceil(rg.x + rMax));
      const y0 = Math.max(2, Math.floor(rg.y - rMax)), y1 = Math.min(h - 3, Math.ceil(rg.y + rMax));
      const u32 = u * 3.2, thU = (u - 0.22) * 1.28;
      const needFbm = u > 0.22;
      const canLip = u < 0.45;
      const lipMax = thick * 0.55;
      const baseLv = u < 0.3 ? 5 : (u < 0.65 ? 4 : 2);
      const activeTint = surf.activeTint, activeZone = surf.activeZone;
      const rgx = rg.x, rgy = rg.y;
      const deco = [];
      let wroteFlow = false;

      for (let y = y0; y <= y1; y++) {
        const dy = y - rgy, dy2 = dy * dy;
        const outRem = rMax2 - dy2;
        if (outRem < 0) continue;
        const outSpan = Math.sqrt(outRem);
        const rx0 = Math.max(xMinClamp, Math.floor(rgx - outSpan));
        const rx1 = Math.min(xMaxClamp, Math.ceil(rgx + outSpan));
        const inRem = rMin2 - dy2;
        const hasHole = inRem > 0;
        const inSpan = hasHole ? Math.sqrt(inRem) : 0;
        const holeL = hasHole ? Math.ceil(rgx - inSpan) : rx1 + 1;
        const holeR = hasHole ? Math.floor(rgx + inSpan) : rx0 - 1;
        const row = y * w;
        const y017 = y * 0.17;
        for (let x = rx0; x <= rx1; x++) {
          if (x > holeL && x < holeR) { x = holeR - 1; continue; }
          const dx = x - rgx, d2 = dx * dx + dy2;
          if (d2 < rMin2 || d2 > rMax2) continue;
          const d = Math.sqrt(d2);
          const diff = d - rad;
          if (diff < 0 ? -diff <= thick : diff <= thick) {
            if (needFbm && fbm4Below(x * 0.17 + u32, y017, seed, thU)) continue;
            // Leading outer edge burns hottest (lv 6), inner trailing wake cools smoothly (lv 3..2)
            const lv = canLip && diff > 0 && diff < lipMax ? 6 : baseLv;
            const idx = row + x;
            if (lv > level[idx]) {
              const invD = d > 1 ? 1 / d : 1;
              level[idx] = lv;
              tint[idx] = activeTint;
              zone[idx] = activeZone;
              const fx = dx * invD, fy = dy * invD;
              if (fx || fy) {
                flowX[idx] = fx;
                flowY[idx] = fy;
                wroteFlow = true;
              }
            }
            if (hasEl && ((x + y) % 13 === 0)) deco.push([x, y]);
          }
        }
      }
      if (wroteFlow) surf._wroteFlow = true;
      // Radial burst speed-streaks shooting off the expanding wave on early frames
      if (u < 0.55) {
        const sparkN = 8;
        const r0 = rad * 0.88, r1 = rad + lerp(7, 2, u);
        const sLv = u < 0.25 ? 6 : 4;
        for (let s = 0; s < sparkN; s++) {
          const ang = (s / sparkN) * Math.PI * 2 + sparkPhase;
          const ca = Math.cos(ang), sa = Math.sin(ang);
          surf.line(rgx + ca * r0, rgy + sa * r0, rgx + ca * r1, rgy + sa * r1, sLv);
        }
      }
      if (hasEl && deco.length) ctx.element.decorate(surf, deco, ctx);
      surf.addLight(rgx, rgy, rad * 0.62 + 4, 0.52 * (1 - u));
    }
    st.rings = next;
  }
};
