/**
 * Elements (Layer 1): 7-step hue-shifted ramp + continuous physical motion parameters +
 * crisp pixel micro-physics `decorate()` + immutable audioKit ID.
 */
import { fbm2 } from "../../core/math.js";
import { wasmFireMantle } from "../../core/wasm-pixel.js";

const INV_2_32 = 1 / 4294967296;
const pick = (pts, rng) => pts[(rng() * pts.length) | 0];

// Precomputed conservative minimum align threshold per edgeDist d = 0..10 for fire early rejection
const FIRE_MIN_ALIGN = new Float64Array(11);
const FIRE_MIN_ALIGN_SQ = new Float64Array(11);
for (let d = 0; d <= 10; d++) {
  const ma = ((d / 1.9664728) - 1.5) / 5.2 - 0.3 - 1e-6;
  FIRE_MIN_ALIGN[d] = ma;
  FIRE_MIN_ALIGN_SQ[d] = ma * ma;
}

// Reusable scratch grids & 1D separable warp tables for fire.decorate (zero per-frame alloc)
let _fGrid = new Float64Array(32768);
let _fxIdx0 = new Int32Array(256), _fxIdx1 = new Int32Array(256), _fxIdx2 = new Int32Array(256), _fxIdx3 = new Int32Array(256);
let _fxUx0 = new Float64Array(256), _fxUx1 = new Float64Array(256), _fxUx2 = new Float64Array(256), _fxUx3 = new Float64Array(256);
let _fr0 = new Float64Array(64), _fr1 = new Float64Array(128), _fr2 = new Float64Array(64), _fr3 = new Float64Array(128);

// @section fill_fire_grid | 预计算二维晶格哈希值表以消除内层重复哈希
function fillFireGrid(buf, off, ix0, wG, iy0, hG, sd) {
  const hs = Math.imul(sd | 0, 982451653);
  let p = off;
  for (let dy = 0; dy < hG; dy++) {
    const hy = (Math.imul((iy0 + dy) | 0, 668265263) + hs) | 0;
    let hx = Math.imul(ix0 | 0, 374761393);
    for (let dx = 0; dx < wG; dx++) {
      let h = (hx + hy) | 0;
      h = Math.imul(h ^ (h >>> 13), 1274126177);
      buf[p++] = ((h ^ (h >>> 16)) >>> 0) * INV_2_32;
      hx = (hx + 374761393) | 0;
    }
  }
}

export const fire = {
  id: "fire", type: "element", name: "火", audioKit: "fire",
  description: "像素流火 · 顺势平流翻涌的连绵焰浪、负空间火洞与剥离火片",
  palette: ["#1c0710", "#59131e", "#a8241d", "#e3561e", "#ff9524", "#ffe15e", "#fffbe0"],
  motion: { rise: -1.4, jitter: 2.2, breakup: 0.65, hollowCore: false },
  // @section decorate | 计算平流方向并雕刻流火焰浪与剥离火花
  decorate(surf, pts, ctx) {
    if (!pts.length) return;
    const { w, h, edgeDist, level } = surf;
    const f = ctx.frame || 0;
    const seed = ctx.seed || 7;

    // @section decorate:flow | 统计轮廓流场均值确定顺势平流方向
    let avgFx = 0, avgFy = 0;
    if (surf._wroteFlow || surf._fMaxY >= surf._fMinY) {
      const flowX = surf.flowX, flowY = surf.flowY;
      const wm1 = w - 1, hm1 = h - 1;
      for (let i = 0, len = pts.length; i < len; i++) {
        const pt = pts[i];
        const xi = Math.round(pt[0]), yi = Math.round(pt[1]);
        if (xi >= 1 && yi >= 1 && xi < wm1 && yi < hm1) {
          const idx = yi * w + xi;
          avgFx += flowX[idx]; avgFy += flowY[idx];
        }
      }
    }
    const fl = Math.hypot(avgFx, avgFy);
    // Flame streams opposite to weapon velocity + upward heat buoyancy
    let streamX = fl > 0.2 ? -(avgFx / fl) * 0.85 : 0;
    let streamY = fl > 0.2 ? -(avgFy / fl) * 0.85 - 0.55 : -1.0;
    const sl = Math.hypot(streamX, streamY) || 1;
    streamX /= sl; streamY /= sl;

    // @section decorate:flame_mantle | 预计算晶格噪声表并雕刻平流焰浪
    const tShiftX = -streamX * f * 0.52;
    const tShiftY = -streamY * f * 0.52;
    const maxBand = 10;
    if (surf._wroteEdgeDist && !wasmFireMantle(surf, streamX, streamY, f, seed)) {
      const b = surf.scanBounds();
      if (b.minX <= b.maxX) {
        const y0 = Math.max(1, b.minY - maxBand, surf._edY0);
        const y1 = Math.min(h - 2, b.maxY + maxBand, surf._edY1);
        const x0 = Math.max(1, b.minX - maxBand), x1 = Math.min(w - 2, b.maxX + maxBand);
        if (y0 <= y1 && x0 <= x1) {
          if (w > _fxIdx0.length) {
            _fxIdx0 = new Int32Array(w); _fxIdx1 = new Int32Array(w); _fxIdx2 = new Int32Array(w); _fxIdx3 = new Int32Array(w);
            _fxUx0 = new Float64Array(w); _fxUx1 = new Float64Array(w); _fxUx2 = new Float64Array(w); _fxUx3 = new Float64Array(w);
          }
          const cx = surf.cx, cy = surf.cy;
          const tShiftX07 = tShiftX * 0.7, tShiftY07 = tShiftY * 0.7;
          const activeTint = surf.activeTint, activeZone = surf.activeZone;
          const tint = surf.tint, zone = surf.zone;
          const s13 = seed + 13, s29 = seed + 29, s3 = seed + 3, s47 = seed + 47;
          const detailYOff = -f * 0.25;

          const wxMin0 = Math.floor(x0 * 0.08 + tShiftX07), gw0 = Math.floor(x1 * 0.08 + tShiftX07) - wxMin0 + 2;
          const wyMin0 = Math.floor(y0 * 0.08 + tShiftY07), gh0 = Math.floor(y1 * 0.08 + tShiftY07) - wyMin0 + 2;
          const wxMin1 = Math.floor((x0 * 0.08 + tShiftX07) * 2.03), gw1 = Math.floor((x1 * 0.08 + tShiftX07) * 2.03) - wxMin1 + 2;
          const wyMin1 = Math.floor((y0 * 0.08 + tShiftY07) * 2.03), gh1 = Math.floor((y1 * 0.08 + tShiftY07) * 2.03) - wyMin1 + 2;
          const wyxMin0 = Math.floor(x0 * 0.08 + tShiftX07 + 19), gw2 = Math.floor(x1 * 0.08 + tShiftX07 + 19) - wyxMin0 + 2;
          const wyxMin1 = Math.floor((x0 * 0.08 + tShiftX07 + 19) * 2.03), gw3 = Math.floor((x1 * 0.08 + tShiftX07 + 19) * 2.03) - wyxMin1 + 2;

          // Broad & detail lattice bounds (warpX, warpY strictly within [-3.25, +3.25])
          const bsx0 = (x0 - 3.3) * 0.095 + tShiftX, bsx1 = (x1 + 3.3) * 0.095 + tShiftX;
          const bsy0 = (y0 - 3.3) * 0.095 + tShiftY, bsy1 = (y1 + 3.3) * 0.095 + tShiftY;
          const bxMin0 = Math.floor(bsx0), bgw0 = Math.floor(bsx1) - bxMin0 + 2;
          const byMin0 = Math.floor(bsy0), bgh0 = Math.floor(bsy1) - byMin0 + 2;
          const bxMin1 = Math.floor(bsx0 * 2.03), bgw1 = Math.floor(bsx1 * 2.03) - bxMin1 + 2;
          const byMin1 = Math.floor(bsy0 * 2.03), bgh1 = Math.floor(bsy1 * 2.03) - byMin1 + 2;
          const bxMin2 = Math.floor((bsx0 * 2.03) * 2.03), bgw2 = Math.floor((bsx1 * 2.03) * 2.03) - bxMin2 + 2;
          const byMin2 = Math.floor((bsy0 * 2.03) * 2.03), bgh2 = Math.floor((bsy1 * 2.03) * 2.03) - byMin2 + 2;

          const ddx0 = bsx0 * 2.2 + 7, ddx1 = bsx1 * 2.2 + 7;
          const ddy0 = bsy0 * 2.2 + detailYOff, ddy1 = bsy1 * 2.2 + detailYOff;
          const dxMin0 = Math.floor(ddx0), dgw0 = Math.floor(ddx1) - dxMin0 + 2;
          const dyMin0 = Math.floor(ddy0), dgh0 = Math.floor(ddy1) - dyMin0 + 2;

          let off = 0;
          const o0 = off; off += gw0 * gh0;
          const o1 = off; off += gw1 * gh1;
          const o2 = off; off += gw2 * gh0;
          const o3 = off; off += gw3 * gh1;
          const ob0 = off; off += bgw0 * bgh0;
          const ob1 = off; off += bgw1 * bgh1;
          const ob2 = off; off += bgw2 * bgh2;
          const od0 = off; off += dgw0 * dgh0;
          if (_fGrid.length < off) _fGrid = new Float64Array(off);
          if (_fr0.length < gw0) _fr0 = new Float64Array(gw0);
          if (_fr1.length < gw1) _fr1 = new Float64Array(gw1);
          if (_fr2.length < gw2) _fr2 = new Float64Array(gw2);
          if (_fr3.length < gw3) _fr3 = new Float64Array(gw3);

          const g = _fGrid;
          fillFireGrid(g, o0, wxMin0, gw0, wyMin0, gh0, s13);
          fillFireGrid(g, o1, wxMin1, gw1, wyMin1, gh1, (s13 + 17) | 0);
          fillFireGrid(g, o2, wyxMin0, gw2, wyMin0, gh0, s29);
          fillFireGrid(g, o3, wyxMin1, gw3, wyMin1, gh1, (s29 + 17) | 0);
          fillFireGrid(g, ob0, bxMin0, bgw0, byMin0, bgh0, s3);
          fillFireGrid(g, ob1, bxMin1, bgw1, byMin1, bgh1, (s3 + 17) | 0);
          fillFireGrid(g, ob2, bxMin2, bgw2, byMin2, bgh2, (s3 + 34) | 0);
          fillFireGrid(g, od0, dxMin0, dgw0, dyMin0, dgh0, s47);
          const hs47_1 = Math.imul((s47 + 17) | 0, 982451653);

          const xIdx0 = _fxIdx0, xIdx1 = _fxIdx1, xIdx2 = _fxIdx2, xIdx3 = _fxIdx3;
          const xUx0 = _fxUx0, xUx1 = _fxUx1, xUx2 = _fxUx2, xUx3 = _fxUx3;
          for (let x = x0; x <= x1; x++) {
            const x08 = x * 0.08 + tShiftX07;
            let ix = Math.floor(x08), fx = x08 - ix;
            xIdx0[x] = ix - wxMin0; xUx0[x] = fx * fx * (3 - 2 * fx);
            const x08_1 = x08 * 2.03;
            ix = Math.floor(x08_1); fx = x08_1 - ix;
            xIdx1[x] = ix - wxMin1; xUx1[x] = fx * fx * (3 - 2 * fx);
            const x08p = x08 + 19;
            ix = Math.floor(x08p); fx = x08p - ix;
            xIdx2[x] = ix - wyxMin0; xUx2[x] = fx * fx * (3 - 2 * fx);
            const x08p_1 = x08p * 2.03;
            ix = Math.floor(x08p_1); fx = x08p_1 - ix;
            xIdx3[x] = ix - wyxMin1; xUx3[x] = fx * fx * (3 - 2 * fx);
          }

          const r0 = _fr0, r1 = _fr1, r2 = _fr2, r3 = _fr3;
          for (let y = y0; y <= y1; y++) {
            const row = y * w;
            let rx0 = -1, rx1 = -1;
            for (let x = x0; x <= x1; x++) {
              const d = edgeDist[row + x];
              if (((d - 1) >>> 0) < maxBand && level[row + x] === 0) {
                if (rx0 < 0) rx0 = x;
                rx1 = x;
              }
            }
            if (rx0 < 0) continue;

            const ry = y - cy, ry2 = ry * ry, ryS = ry * streamY;
            const y08 = y * 0.08 + tShiftY07;
            const iy0 = Math.floor(y08), fy0 = y08 - iy0, uy0 = fy0 * fy0 * (3 - 2 * fy0);
            const y08_1 = y08 * 2.03;
            const iy1 = Math.floor(y08_1), fy1 = y08_1 - iy1, uy1 = fy1 * fy1 * (3 - 2 * fy1);
            const g0a = o0 + (iy0 - wyMin0) * gw0, g0b = g0a + gw0;
            for (let k = 0; k < gw0; k++) r0[k] = g[g0a + k] + (g[g0b + k] - g[g0a + k]) * uy0;
            const g1a = o1 + (iy1 - wyMin1) * gw1, g1b = g1a + gw1;
            for (let k = 0; k < gw1; k++) r1[k] = g[g1a + k] + (g[g1b + k] - g[g1a + k]) * uy1;
            const g2a = o2 + (iy0 - wyMin0) * gw2, g2b = g2a + gw2;
            for (let k = 0; k < gw2; k++) r2[k] = g[g2a + k] + (g[g2b + k] - g[g2a + k]) * uy0;
            const g3a = o3 + (iy1 - wyMin1) * gw3, g3b = g3a + gw3;
            for (let k = 0; k < gw3; k++) r3[k] = g[g3a + k] + (g[g3b + k] - g[g3a + k]) * uy1;

            for (let x = rx0; x <= rx1; x++) {
              const i = row + x;
              const d = edgeDist[i];
              if (((d - 1) >>> 0) >= maxBand || level[i] > 0) continue;

              const rx = x - cx, r2p = rx * rx + ry2;
              const dot = rx * streamX + ryS;
              if (d >= 3) {
                const ma = FIRE_MIN_ALIGN[d];
                if (ma >= 0) {
                  if (dot <= 0 || dot * dot <= FIRE_MIN_ALIGN_SQ[d] * r2p) continue;
                } else if (dot < 0 && dot * dot >= FIRE_MIN_ALIGN_SQ[d] * r2p) {
                  continue;
                }
              }

              const rl = Math.sqrt(r2p) || 1;
              const align = dot / rl;
              const baseReach = 1.5 + (align + 0.3 > 0 ? (align + 0.3) * 5.2 : 0);
              if (d >= 3) {
                const maxReach = baseReach * 1.73105;
                if (1 - d / (maxReach > 1.2 ? maxReach : 1.2) + 0.216 <= 0.08) continue;
              }

              const k0 = xIdx0[x], k1 = xIdx1[x], k2 = xIdx2[x], k3 = xIdx3[x];
              const w0 = r0[k0] + (r0[k0 + 1] - r0[k0]) * xUx0[x];
              const w1 = r1[k1] + (r1[k1 + 1] - r1[k1]) * xUx1[x];
              const warpX = ((0.5 * w0 + 0.25 * w1) / 0.75 - 0.5) * 6.5;
              const w2 = r2[k2] + (r2[k2 + 1] - r2[k2]) * xUx2[x];
              const w3 = r3[k3] + (r3[k3 + 1] - r3[k3]) * xUx3[x];
              const warpY = ((0.5 * w2 + 0.25 * w3) / 0.75 - 0.5) * 6.5;

              const sx = (x + warpX) * 0.095 + tShiftX;
              const sy = (y + warpY) * 0.095 + tShiftY;

              let ix = Math.floor(sx), iy = Math.floor(sy), fx = sx - ix, fy = sy - iy;
              let ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
              let p = ob0 + (iy - byMin0) * bgw0 + (ix - bxMin0);
              let ab = g[p] + (g[p + 1] - g[p]) * ux, cd = g[p + bgw0] + (g[p + bgw0 + 1] - g[p + bgw0]) * ux;
              let bSum = 0.5 * (ab + (cd - ab) * uy);

              const sx1 = sx * 2.03, sy1 = sy * 2.03;
              ix = Math.floor(sx1); iy = Math.floor(sy1); fx = sx1 - ix; fy = sy1 - iy;
              ux = fx * fx * (3 - 2 * fx); uy = fy * fy * (3 - 2 * fy);
              p = ob1 + (iy - byMin1) * bgw1 + (ix - bxMin1);
              ab = g[p] + (g[p + 1] - g[p]) * ux; cd = g[p + bgw1] + (g[p + bgw1 + 1] - g[p + bgw1]) * ux;
              bSum += 0.25 * (ab + (cd - ab) * uy);

              const sx2 = sx1 * 2.03, sy2 = sy1 * 2.03;
              ix = Math.floor(sx2); iy = Math.floor(sy2); fx = sx2 - ix; fy = sy2 - iy;
              ux = fx * fx * (3 - 2 * fx); uy = fy * fy * (3 - 2 * fy);
              p = ob2 + (iy - byMin2) * bgw2 + (ix - bxMin2);
              ab = g[p] + (g[p + 1] - g[p]) * ux; cd = g[p + bgw2] + (g[p + bgw2 + 1] - g[p + bgw2]) * ux;
              const nBroad = (bSum + 0.125 * (ab + (cd - ab) * uy)) / 0.875;

              const crest = nBroad > 0.34 ? (nBroad - 0.34) * 1.55 : 0;
              const reach = baseReach * (0.35 + crest * 1.35);
              const baseHeat = 1 - d / (reach > 1.2 ? reach : 1.2);
              if (baseHeat + 0.216 <= 0.08) continue;

              const dsx = sx * 2.2 + 7, dsy = sy * 2.2 + detailYOff;
              ix = Math.floor(dsx); iy = Math.floor(dsy); fx = dsx - ix; fy = dsy - iy;
              ux = fx * fx * (3 - 2 * fx); uy = fy * fy * (3 - 2 * fy);
              p = od0 + (iy - dyMin0) * dgw0 + (ix - dxMin0);
              ab = g[p] + (g[p + 1] - g[p]) * ux; cd = g[p + dgw0] + (g[p + dgw0 + 1] - g[p + dgw0]) * ux;
              const dSum0 = 0.5 * (ab + (cd - ab) * uy);

              const hLo = baseHeat + (dSum0 / 0.75 - 0.52) * 0.45;
              const hHi = baseHeat + ((dSum0 + 0.25) / 0.75 - 0.52) * 0.45;
              let lv;
              if (hHi <= 0.08 - 1e-9) {
                continue;
              } else if (d <= 2 && hLo > 0.72 + 1e-9) {
                lv = 5;
              } else if (hLo > 0.50 + 1e-9 && (d > 2 || hHi <= 0.72 - 1e-9)) {
                lv = 4;
              } else if (hLo > 0.30 + 1e-9 && hHi <= 0.50 - 1e-9) {
                lv = 3;
              } else if (hLo > 0.16 + 1e-9 && hHi <= 0.30 - 1e-9) {
                lv = 2;
              } else if (hLo > 0.08 + 1e-9 && hHi <= 0.16 - 1e-9) {
                lv = 1;
              } else {
                const dsx1 = dsx * 2.03, dsy1 = dsy * 2.03;
                ix = Math.floor(dsx1); iy = Math.floor(dsy1); fx = dsx1 - ix; fy = dsy1 - iy;
                ux = fx * fx * (3 - 2 * fx); uy = fy * fy * (3 - 2 * fy);
                const hx0 = Math.imul(ix | 0, 374761393), hx1 = (hx0 + 374761393) | 0;
                const hy0 = (Math.imul(iy | 0, 668265263) + hs47_1) | 0, hy1 = (hy0 + 668265263) | 0;
                let h0 = (hx0 + hy0) | 0; h0 = Math.imul(h0 ^ (h0 >>> 13), 1274126177); const a1 = ((h0 ^ (h0 >>> 16)) >>> 0) * INV_2_32;
                h0 = (hx1 + hy0) | 0; h0 = Math.imul(h0 ^ (h0 >>> 13), 1274126177); const b1 = ((h0 ^ (h0 >>> 16)) >>> 0) * INV_2_32;
                h0 = (hx0 + hy1) | 0; h0 = Math.imul(h0 ^ (h0 >>> 13), 1274126177); const c1 = ((h0 ^ (h0 >>> 16)) >>> 0) * INV_2_32;
                h0 = (hx1 + hy1) | 0; h0 = Math.imul(h0 ^ (h0 >>> 13), 1274126177); const d1 = ((h0 ^ (h0 >>> 16)) >>> 0) * INV_2_32;
                ab = a1 + (b1 - a1) * ux; cd = c1 + (d1 - c1) * ux;
                const heat = baseHeat + ((dSum0 + 0.25 * (ab + (cd - ab) * uy)) / 0.75 - 0.52) * 0.45;
                if (heat <= 0.08) continue;
                if (heat > 0.72 && d <= 2) lv = 5;
                else if (heat > 0.50) lv = 4;
                else if (heat > 0.30) lv = 3;
                else if (heat > 0.16) lv = 2;
                else lv = 1;
              }

              level[i] = lv;
              tint[i] = activeTint;
              zone[i] = activeZone;
            }
          }
        }
      }
    }

    // @section decorate:sparks | 生成顺势下游剥离火片与高热火星
    const sparkCount = Math.min(12, Math.max(4, Math.ceil(pts.length * 0.06)));
    for (let k = 0; k < sparkCount; k++) {
      const [bx, by] = pick(pts, ctx.rng);
      const dist = 6 + ctx.rng() * 12;
      const jitter = (fbm2(bx * 0.15, by * 0.15 + f * 0.4, seed + 83, 2) - 0.5) * 8;
      const ex = bx + streamX * dist - streamY * jitter;
      const ey = by + streamY * dist + streamX * jitter;
      const hot = dist < 12;
      surf.put(ex, ey, hot ? 6 : 5, streamX, streamY);
      if (k % 2 === 0) {
        surf.putBehind(ex - streamX, ey - streamY, hot ? 4 : 3);
        surf.putBehind(ex - streamX * 2, ey - streamY * 2, 2);
      }
      if (hot && k % 3 === 0) surf.addLight(ex, ey, 4.5, 0.28);
    }
  }
};

export const ice = {
  id: "ice", type: "element", name: "冰", audioKit: "ice",
  description: "寒霜色阶 · 凝滞冻结 · 尖锐菱形冰晶棱刺与四芒寒芒",
  palette: ["#061126", "#102b59", "#1a5596", "#2c93d4", "#68e1ff", "#ccf9ff", "#ffffff"],
  motion: { rise: 0, jitter: 0, breakup: 0.18, hollowCore: false },
  // @section decorate | 沿轮廓生成向外生长菱形冰晶棱刺与星芒
  decorate(surf, pts, ctx) {
    if (!pts.length) return;
    const f = ctx.frame || 0;
    const n = Math.min(14, Math.max(5, Math.ceil(pts.length * 0.10)));
    const cx = surf.cx, cy = surf.cy;
    for (let k = 0; k < n; k++) {
      const [x, y] = pick(pts, ctx.rng);
      // Outward crystal growth vector biased away from center
      const rx = x - cx, ry = y - cy;
      const rl = Math.sqrt(rx * rx + ry * ry) || 1;
      const ang = Math.atan2(ry / rl, rx / rl) + (ctx.rng() - 0.5) * 1.1;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const nx = -sa, ny = ca;
      const len = 4 + ((ctx.rng() * 5) | 0);
      const wid = 1.2 + ctx.rng() * 1.1;
      const tipX = x + ca * len, tipY = y + sa * len;
      const midX = x + ca * (len * 0.38), midY = y + sa * (len * 0.38);
      const halfLen = len * 0.55;
      const halfLen2 = halfLen * halfLen;

      // Crisp 4-point faceted crystal shard polygon
      surf.poly([
        [x - ca * 1.2, y - sa * 1.2],
        [midX + nx * wid, midY + ny * wid],
        [tipX, tipY],
        [midX - nx * wid, midY - ny * wid]
      ], (px, py) => {
        const ddx = px - tipX, ddy = py - tipY;
        const dTip2 = ddx * ddx + ddy * ddy;
        return dTip2 < 4.84 ? 6 : (dTip2 < halfLen2 ? 5 : 3);
      }, ca, sa);

      // Sharp 4-point frost glint on alternating crystals
      if ((k + f) % 3 === 0) {
        const gx = x + ca * (len + 2), gy = y + sa * (len + 2);
        surf.glint(gx, gy, 3, 3);
        surf.addLight(gx, gy, 4.5, 0.32);
      }
    }
  }
};

export const thunder = {
  id: "thunder", type: "element", name: "雷", audioKit: "thunder",
  description: "高压雷紫色阶 · 锯齿瞬闪 · 分叉击穿电弧与电离星火",
  palette: ["#11072e", "#2b1670", "#4d32cc", "#4c7cf5", "#7be8ff", "#e2fcff", "#fffff0"],
  motion: { rise: 0, jitter: 2.6, breakup: 0.30, hollowCore: false },
  // @section decorate | 沿轮廓生成分叉锯齿击穿电弧与电离光晕
  decorate(surf, pts, ctx) {
    if (!pts.length) return;
    const n = Math.min(11, Math.max(4, Math.ceil(pts.length * 0.085)));
    const cx = surf.cx, cy = surf.cy;
    for (let k = 0; k < n; k++) {
      const [x, y] = pick(pts, ctx.rng);
      const rx = x - cx, ry = y - cy;
      const rl = Math.sqrt(rx * rx + ry * ry) || 1;
      const dx = rx / rl, dy = ry / rl;
      const reach = 5 + ctx.rng() * 8;
      const m1x = x + dx * reach * 0.45 + (ctx.rng() - 0.5) * 7;
      const m1y = y + dy * reach * 0.45 + (ctx.rng() - 0.5) * 7;
      const ex = x + dx * reach + (ctx.rng() - 0.5) * 8;
      const ey = y + dy * reach + (ctx.rng() - 0.5) * 8;

      // Ionized outer glow pixels behind crisp white-hot core
      surf.putBehind(m1x + 1, m1y, 3);
      surf.putBehind(m1x - 1, m1y, 3);
      surf.line(x, y, m1x, m1y, 5);
      surf.line(m1x, m1y, ex, ey, 6);
      surf.put(m1x, m1y, 6);

      // Secondary dielectric twig fork
      if (k % 2 === 0) {
        const fx = m1x + (ctx.rng() - 0.5) * 9;
        const fy = m1y + (ctx.rng() - 0.5) * 9;
        surf.line(m1x, m1y, fx, fy, 4);
        surf.put(fx, fy, 6);
        surf.addLight(m1x, m1y, 5.5, 0.42);
      }
    }
  }
};

export const venom = {
  id: "venom", type: "element", name: "毒", audioKit: "venom",
  description: "酸腐毒绿色阶 · 重力粘稠下滴 · 腐蚀气泡与暗边毒珠",
  palette: ["#130a21", "#1d3823", "#2d6e28", "#5bb828", "#a8ee36", "#e4ff82", "#fbffe0"],
  motion: { rise: 1.5, jitter: 0.9, breakup: 0.52, hollowCore: false },
  // @section decorate | 沿轮廓生成粘稠下滴毒珠与悬浮腐蚀气泡
  decorate(surf, pts, ctx) {
    if (!pts.length) return;
    const n = Math.min(14, Math.ceil(pts.length * 0.10));
    for (let k = 0; k < n; k++) {
      const [x, y] = pick(pts, ctx.rng);
      const drop = 3 + ((ctx.rng() * 8) | 0);
      surf.line(x, y, x, y + drop - 2, 2);
      surf.disk(x, y + drop, 1.4, 4, 0, 1);
      surf.put(x, y + drop - 1, 6);
      surf.putBehind(x, y + drop + 2, 1);
      if (k % 3 === 0) {
        // Acidic hollow bubble floating slightly off-edge
        const bx = x + Math.round((ctx.rng() - 0.5) * 8);
        const by = y - 2 - ((ctx.rng() * 5) | 0);
        surf.disk(bx, by, 1.8, 3);
        surf.put(bx, by, 1);
        surf.put(bx - 1, by - 1, 6);
      }
    }
  }
};

export const voidElement = {
  id: "void", type: "element", name: "虚空", audioKit: "void",
  description: "深渊暗紫色阶 · 黑曜空洞暗核 · 空间碎裂折射片与引力丝",
  palette: ["#05010d", "#1d073b", "#4f127a", "#9924a8", "#e64292", "#ff99cc", "#fff0fa"],
  motion: { rise: -0.25, jitter: 0.5, breakup: 0.36, hollowCore: true },
  // @section decorate | 沿轮廓生成黑曜空洞虚空碎片与空间微裂隙
  decorate(surf, pts, ctx) {
    if (!pts.length) return;
    const n = Math.min(14, Math.max(5, Math.ceil(pts.length * 0.10)));
    const cx = surf.cx, cy = surf.cy;
    for (let k = 0; k < n; k++) {
      const [x, y] = pick(pts, ctx.rng);
      const rx = x - cx, ry = y - cy;
      const rl = Math.sqrt(rx * rx + ry * ry) || 1;
      const dist = 3 + ctx.rng() * 9;
      const sx = x + (rx / rl) * dist + (ctx.rng() - 0.5) * 4;
      const sy = y + (ry / rl) * dist + (ctx.rng() - 0.5) * 4;

      // Obsidian void core shard with razor-hot magenta refraction rim
      if (k % 2 === 0) {
        surf.disk(sx, sy, 2.2, 5);
        const ci = surf.index(Math.round(sx), Math.round(sy));
        if (ci >= 0) { surf.level[ci] = 1; surf.tint[ci] = surf.activeTint; }
        surf.put(sx + 1, sy - 1, 6);
        surf.addLight(sx, sy, 4.5, 0.34);
      } else {
        // Space-tear micro-slit
        const tx = -ry / rl, ty = rx / rl;
        surf.line(sx - tx * 3, sy - ty * 3, sx + tx * 3, sy + ty * 3, 5);
        surf.put(sx, sy, 1);
        surf.put(sx + tx * 3, sy + ty * 3, 6);
      }
    }
  }
};

export const holy = {
  id: "holy", type: "element", name: "圣辉", audioKit: "holy",
  description: "帝王圣金色阶 · 轻盈上升神辉 · 十字星芒微粒与圣光尘埃",
  palette: ["#1c1205", "#4a300c", "#8f5f16", "#d49a24", "#ffd24d", "#fff0a6", "#ffffff"],
  motion: { rise: -0.85, jitter: 0.2, breakup: 0.24, hollowCore: false },
  // @section decorate | 沿轮廓生成升腾圣光金尘与高十字神辉星芒
  decorate(surf, pts, ctx) {
    if (!pts.length) return;
    const f = ctx.frame || 0;
    const n = Math.min(14, Math.max(5, Math.ceil(pts.length * 0.09)));
    for (let k = 0; k < n; k++) {
      const [x, y0] = pick(pts, ctx.rng);
      const lift = 3 + ((ctx.rng() * 9) | 0);
      const y = y0 - lift;
      const gx = x + Math.round(Math.sin(f * 0.4 + k) * 2);
      if (k % 3 === 0) {
        // Tall sacred 4-point cross star
        surf.glint(gx, y, 3, 5);
        surf.addLight(gx, y, 5.5, 0.42);
      } else {
        // Ascending gold-dust mote with trailing whisper
        surf.put(gx, y, 6);
        surf.putBehind(gx, y + 1, 4);
        surf.putBehind(gx, y + 2, 2);
        if (k % 2 === 0) surf.addLight(gx, y, 3.5, 0.24);
      }
    }
  }
};

export const wind = {
  id: "wind", type: "element", name: "风", audioKit: "wind",
  description: "青岚色阶 · 疾风侧掠 · 顺流气旋弧丝与轻盈风刃微屑",
  palette: ["#061412", "#10332d", "#1c5e52", "#2fa189", "#69dfb9", "#c4fae5", "#f5fffb"],
  motion: { rise: -0.6, jitter: 1.8, breakup: 0.48, hollowCore: false },
  // @section decorate | 沿轮廓生成顺流气旋弧丝与疾风刃屑
  decorate(surf, pts, ctx) {
    if (!pts.length) return;
    const f = ctx.frame || 0;
    const seed = ctx.seed || 17;
    const cx = surf.cx, cy = surf.cy;
    const n = Math.min(13, Math.max(5, Math.ceil(pts.length * 0.09)));

    // @section decorate:gust_arcs | 绘制切向卷曲风丝与叶刃微粒
    for (let k = 0; k < n; k++) {
      const [x, y] = pick(pts, ctx.rng);
      const rx = x - cx, ry = y - cy;
      const rl = Math.sqrt(rx * rx + ry * ry) || 1;
      const tx = -ry / rl, ty = rx / rl;
      const ox = rx / rl, oy = ry / rl;
      const reach = 5 + ctx.rng() * 8;
      const curl = (fbm2(x * 0.14 + f * 0.35, y * 0.14, seed + 41, 2) - 0.5) * 6;
      const p0 = [x + ox * 1.5, y + oy * 1.5];
      const p1 = [x + tx * (reach * 0.55) + ox * (2.5 + curl * 0.4), y + ty * (reach * 0.55) + oy * (2.5 + curl * 0.4)];
      const p2 = [x + tx * reach + ox * (4.5 + curl), y + ty * reach + oy * (4.5 + curl)];
      surf.quadRibbon(p0, p1, p2, 0.7, 1.3, 0.45, 2, 4, 5, tx, ty);
      surf.put(p2[0], p2[1], 6, tx, ty);
      if (k % 3 === 0) {
        const bx = p1[0] + ox * 2, by = p1[1] + oy * 2;
        surf.putBehind(bx, by, 3);
        surf.addLight(p1[0], p1[1], 4.2, 0.25);
      }
    }
  }
};

export const water = {
  id: "water", type: "element", name: "水", audioKit: "water",
  description: "沧澜色阶 · 流体垂坠 · 飞溅水花浪沫与高光水珠",
  palette: ["#040c1c", "#0c224a", "#144482", "#1d75bd", "#4cb8f0", "#a8e6ff", "#f2fcff"],
  motion: { rise: 0.85, jitter: 1.1, breakup: 0.42, hollowCore: false },
  // @section decorate | 沿轮廓生成飞溅浪花弧链与高光水珠
  decorate(surf, pts, ctx) {
    if (!pts.length) return;
    const f = ctx.frame || 0;
    const cx = surf.cx, cy = surf.cy;
    const n = Math.min(14, Math.max(5, Math.ceil(pts.length * 0.10)));

    // @section decorate:splash_drops | 绘制外抛浪花水弧与带反光点的水珠
    for (let k = 0; k < n; k++) {
      const [x, y] = pick(pts, ctx.rng);
      const rx = x - cx, ry = y - cy;
      const rl = Math.sqrt(rx * rx + ry * ry) || 1;
      const ox = rx / rl, oy = ry / rl;
      const dist = 3.5 + ctx.rng() * 8.5;
      const dropY = 1.5 + ctx.rng() * 3.5;
      const dx = x + ox * dist + (ctx.rng() - 0.5) * 3;
      const dy = y + oy * dist + dropY;
      if (k % 2 === 0) {
        const mx = (x + dx) * 0.5 + ox * 1.5;
        const my = (y + dy) * 0.5 - 1.8;
        surf.quadRibbon([x, y], [mx, my], [dx, dy], 1.2, 0.9, 0.5, 2, 4, 5, ox, oy + 0.4);
        surf.disk(dx, dy, 1.4, 4, ox, 0.8);
        surf.put(dx - 0.6, dy - 0.6, 6);
        surf.putBehind(dx, dy + 1.6, 1);
      } else {
        const rad = 1.3 + ctx.rng() * 0.9;
        surf.disk(dx, dy, rad, 3, ox, 0.9);
        surf.put(dx - 0.5, dy - 0.5, 5);
        if ((k + f) % 3 === 0) {
          surf.put(dx - 1, dy - 1, 6);
          surf.addLight(dx, dy, 3.8, 0.24);
        }
        surf.putBehind(dx + 1, dy + 1, 1);
      }
    }
  }
};

export const earth = {
  id: "earth", type: "element", name: "土", audioKit: "earth",
  description: "玄岩色阶 · 沉重碎落 · 棱角玄岩碎块与飞扬砂砾",
  palette: ["#140d07", "#362212", "#613d1e", "#946232", "#c9924c", "#edd08e", "#fff7de"],
  motion: { rise: 1.9, jitter: 0.45, breakup: 0.26, hollowCore: false },
  // @section decorate | 沿轮廓生成多面棱角碎岩块与砂尘颗粒
  decorate(surf, pts, ctx) {
    if (!pts.length) return;
    const cx = surf.cx, cy = surf.cy;
    const n = Math.min(13, Math.max(5, Math.ceil(pts.length * 0.09)));

    // @section decorate:rock_shards | 绘制受光切面多边形岩块与碎砾
    for (let k = 0; k < n; k++) {
      const [x, y] = pick(pts, ctx.rng);
      const rx = x - cx, ry = y - cy;
      const rl = Math.sqrt(rx * rx + ry * ry) || 1;
      const ox = rx / rl, oy = ry / rl;
      const dist = 3 + ctx.rng() * 9;
      const bx = x + ox * dist + (ctx.rng() - 0.5) * 4;
      const by = y + oy * dist + 1.5 + ctx.rng() * 3.5;
      const r = 1.8 + ctx.rng() * 1.9;
      const ang = ctx.rng() * Math.PI * 2;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const poly = [
        [bx + ca * r, by + sa * r],
        [bx - sa * r * 0.85, by + ca * r * 0.85],
        [bx - ca * r * 0.9, by - sa * r * 0.7],
        [bx + sa * r * 0.75, by - ca * r * 0.95]
      ];
      surf.poly(poly, (px, py) => {
        const lit = (px - bx) * -0.5 + (py - by) * -0.86;
        if (lit > r * 0.35) return 5;
        if (lit > -r * 0.15) return 3;
        return 1;
      }, ox, oy + 0.7);
      if (k % 3 === 0) {
        surf.put(bx - 0.8, by - 0.8, 6);
        surf.putBehind(bx + ox * 2.4, by + 2.2, 2);
      }
    }
  }
};

export const blood = {
  id: "blood", type: "element", name: "血", audioKit: "blood",
  description: "猩红色阶 · 粘稠甩溅 · 暗凝血丝鞭痕与湿亮血滴",
  palette: ["#120308", "#380714", "#6e0f20", "#a81d2c", "#e03e46", "#ff8c85", "#ffe8e5"],
  motion: { rise: 1.35, jitter: 0.95, breakup: 0.56, hollowCore: true },
  // @section decorate | 沿轮廓生成暗核血丝甩溅与高光血珠
  decorate(surf, pts, ctx) {
    if (!pts.length) return;
    const cx = surf.cx, cy = surf.cy;
    const n = Math.min(14, Math.max(5, Math.ceil(pts.length * 0.10)));

    // @section decorate:blood_splatter | 绘制粘稠血丝与湿亮血滴
    for (let k = 0; k < n; k++) {
      const [x, y] = pick(pts, ctx.rng);
      const rx = x - cx, ry = y - cy;
      const rl = Math.sqrt(rx * rx + ry * ry) || 1;
      const ox = rx / rl, oy = ry / rl;
      const reach = 4 + ctx.rng() * 9;
      const ex = x + ox * reach + (ctx.rng() - 0.5) * 4;
      const ey = y + oy * reach + 2 + ctx.rng() * 4;
      if (k % 2 === 0) {
        const mx = (x + ex) * 0.5 + (ctx.rng() - 0.5) * 3;
        const my = (y + ey) * 0.5 - 1.2;
        surf.quadRibbon([x, y], [mx, my], [ex, ey], 1.4, 0.95, 0.45, 1, 3, 5, ox, oy + 0.5);
        surf.disk(ex, ey, 1.5, 4, ox, 0.8);
        surf.put(ex - 0.5, ey - 0.5, 6);
        surf.putBehind(ex, ey + 1.8, 1);
      } else {
        surf.disk(ex, ey, 1.7, 3, ox, 0.85);
        const ci = surf.index(Math.round(ex), Math.round(ey));
        if (ci >= 0) { surf.level[ci] = 1; surf.tint[ci] = surf.activeTint; }
        surf.put(ex + 1, ey - 1, 5);
        if (k % 3 === 0) surf.addLight(ex, ey, 3.8, 0.26);
      }
    }
  }
};

export const arcane = {
  id: "arcane", type: "element", name: "奥术", audioKit: "arcane",
  description: "奥术星辉色阶 · 悬浮律动 · 几何像素符文与星芒连线",
  palette: ["#0d051a", "#260f47", "#4f1c85", "#8a36c7", "#cf66f2", "#f2b8ff", "#fdf2ff"],
  motion: { rise: -0.55, jitter: 0.75, breakup: 0.34, hollowCore: false },
  // @section decorate | 沿轮廓生成几何像素符文节点与星辉十字芒
  decorate(surf, pts, ctx) {
    if (!pts.length) return;
    const f = ctx.frame || 0;
    const cx = surf.cx, cy = surf.cy;
    const n = Math.min(13, Math.max(5, Math.ceil(pts.length * 0.09)));

    // @section decorate:rune_glyphs | 绘制微型菱形符文框与星辉微粒
    for (let k = 0; k < n; k++) {
      const [x, y] = pick(pts, ctx.rng);
      const rx = x - cx, ry = y - cy;
      const rl = Math.sqrt(rx * rx + ry * ry) || 1;
      const dist = 4 + ctx.rng() * 9;
      const gx = Math.round(x + (rx / rl) * dist + Math.sin(f * 0.45 + k) * 1.5);
      const gy = Math.round(y + (ry / rl) * dist - 1.5 + Math.cos(f * 0.35 + k) * 1.5);
      if (k % 3 === 0) {
        // 5px diamond arcane sigil glyph
        surf.put(gx, gy - 2, 5);
        surf.put(gx + 2, gy, 5);
        surf.put(gx, gy + 2, 5);
        surf.put(gx - 2, gy, 5);
        surf.put(gx + 1, gy - 1, 3);
        surf.put(gx + 1, gy + 1, 3);
        surf.put(gx - 1, gy + 1, 3);
        surf.put(gx - 1, gy - 1, 3);
        surf.put(gx, gy, 6);
        surf.addLight(gx, gy, 5.2, 0.38);
      } else if (k % 3 === 1) {
        surf.glint(gx, gy, 2, 3);
        surf.putBehind(gx, gy + 3, 2);
        surf.addLight(gx, gy, 4.0, 0.28);
      } else {
        surf.line(gx - 2, gy, gx + 2, gy, 4);
        surf.put(gx, gy - 1, 5);
        surf.put(gx, gy + 1, 3);
        surf.put(gx, gy, 6);
      }
    }
  }
};

export default [fire, ice, thunder, venom, voidElement, holy, wind, water, earth, blood, arcane];
