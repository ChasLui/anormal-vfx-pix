/**
 * Extended White-Box Effect Bodies (5 Bodies — Indexed 0..6, ZERO hardcoded RGB!)
 *   - meteor_strike   (detached / blast)
 *   - ice_shatter     (impact / glass)
 *   - magic_circle    (detached / arc)
 *   - tornado_vortex  (detached / air)
 *   - holy_pillar     (detached / blast)
 */
import { clamp, easeOutCubic, fbm2, hash2, lerp, smoothstep } from "../../core/math.js";

const outExpo = t => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * clamp(t)));

// @section helper_crystal_shard | 绘制带明暗切面的四顶点像素棱晶碎片
function drawFacetShard(surf, cx, cy, ang, len, wid, lvLit, lvDark, lvTip, fx = 0, fy = 0, zone = 0) {
  const ca = Math.cos(ang), sa = Math.sin(ang);
  const nx = -sa, ny = ca;
  const tipX = cx + ca * len, tipY = cy + sa * len;
  const tailX = cx - ca * (len * 0.45), tailY = cy - sa * (len * 0.45);
  const midX = cx + ca * (len * 0.15), midY = cy + sa * (len * 0.15);
  surf.poly([
    [tailX, tailY],
    [midX + nx * wid, midY + ny * wid],
    [tipX, tipY],
    [midX - nx * wid, midY - ny * wid]
  ], (px, py) => {
    const dt = Math.hypot(px - tipX, py - tipY);
    if (dt < Math.max(1.8, len * 0.16)) return lvTip;
    const side = (px - midX) * nx + (py - midY) * ny;
    return side >= 0 ? lvLit : lvDark;
  }, fx, fy, zone);
}

// @section helper_rune_stamp | 在法阵节点位置绘制小型几何像素符文
function drawMiniRune(surf, x, y, idx, lvCore, lvBody, zone = 0) {
  const cx = Math.round(x), cy = Math.round(y);
  surf.put(cx, cy, lvCore, 0, -0.5, -1, zone);
  if (idx % 2 === 0) {
    surf.put(cx - 2, cy, lvBody, 0, -0.5, -1, zone);
    surf.put(cx + 2, cy, lvBody, 0, -0.5, -1, zone);
    surf.put(cx, cy - 2, lvBody, 0, -0.5, -1, zone);
    surf.put(cx, cy + 2, lvBody, 0, -0.5, -1, zone);
  } else {
    surf.line(cx - 2, cy - 1, cx + 2, cy - 1, lvBody, zone);
    surf.line(cx, cy - 2, cx, cy + 2, lvBody, zone);
  }
}

// =========================================================================
// 1. METEOR STRIKE (陨星坠击) — Diagonal meteor dive + crater blast + boulders
// =========================================================================
export const meteorStrike = {
  id: "meteor_strike",
  type: "body",
  archetype: "detached",
  name: "陨星坠击",
  description: "高空拖尾陨石斜劈砸地，触发熔岩冲击波、翻涌火云与飞溅灼石",
  durationSec: 1.25,
  defaultPalette: "solar_flare",
  audio: { material: "blast" },
  // @section draw | 陨星坠击三段式渲染：锁定坠落、撞击爆裂与余烬消散
  draw(surf, t) {
    const CX = surf.w * 0.5, CY = surf.h * 0.5;
    const GND = Math.min(surf.h - 24, CY + 24);
    if (t < 0 || t >= 1.22) {
      return { impact: 0, energy: 0, headX: CX, headY: GND, width: 6, maxWidth: 42, erode: 1, length: 80, head: 1 };
    }

    const impactT = 0.34;
    let impact = 0;
    let energy = 0;
    let headX = CX, headY = GND;

    // @section draw:descent | 陨石高空斜坠与地面预警环（0.00-0.36s）
    if (t < impactT + 0.04) {
      const u = clamp(t / impactT);
      const easeIn = u * u;
      const sx = CX + 34, sy = 14;
      const mx = lerp(sx, CX, easeIn);
      const my = lerp(sy, GND - 3, easeIn);
      headX = mx; headY = my;
      energy = 0.35 + u * 0.55;

      // Ground target lock ring shrinking toward impact point
      const lockR = lerp(34, 10, easeOutCubic(u));
      surf.ring(CX, GND, lockR, lockR * 0.36, 1.8, 5, 3, 2, null, 1);

      // Blazing comet tail behind meteor
      const tailLen = lerp(10, 32, u);
      const dx = sx - CX, dy = sy - (GND - 3);
      const dl = Math.hypot(dx, dy) || 1;
      const ux = dx / dl, uy = dy / dl;
      const tEndX = clamp(mx + ux * tailLen, 8, surf.w - 8);
      const tEndY = clamp(my + uy * tailLen, 8, surf.h - 8);
      const midX = (mx + tEndX) * 0.5 + Math.sin(t * 40) * 2.5;
      const midY = (my + tEndY) * 0.5 - 2.0;
      surf.quadRibbon([tEndX, tEndY], [midX, midY], [mx, my], 1.5, 6.5, 9.5, 2, 4, 6, -ux, -uy);

      // Meteor rocky core with bright leading plasma shell
      surf.disk(mx, my, 8.2, 4, -ux, -uy);
      surf.disk(mx - ux * 2.2, my - uy * 2.2, 5.4, 6, -ux, -uy);
      surf.disk(mx + ux * 2.5, my + uy * 2.5, 4.2, 2, -ux, -uy);
      surf.addLight(mx, my, 18, 0.72);
    }

    // @section draw:blast_dome | 命中爆发冲击环、翻涌火云穹顶与飞溅熔石（0.34-1.22s）
    if (t >= impactT) {
      const age = t - impactT;
      const u = clamp(age / (1.22 - impactT));
      const pop = outExpo(clamp(age / 0.14));
      const fade = smoothstep(clamp((u - 0.42) / 0.58));
      impact = age < 0.18 ? Math.pow(1 - age / 0.18, 1.3) : 0;
      energy = clamp((1 - fade) * 0.85 + impact * 0.4);
      headX = CX; headY = GND - 6;

      // Ground shockwave twin ellipses
      if (u < 0.72) {
        const ru = u / 0.72;
        const rx = lerp(10, 48, easeOutCubic(ru));
        const ry = rx * 0.34;
        const wRing = Math.max(1.0, lerp(5.2, 1.1, ru));
        surf.ring(CX, GND, rx, ry, wRing, ru < 0.35 ? 6 : 5, 4, 2, (a) => Math.sin(a * 6 + age * 12) * 1.4, 0);
        if (ru > 0.10 && ru < 0.62) {
          const rx2 = rx * 0.68;
          surf.ring(CX, GND, rx2, rx2 * 0.34, 2.2, 5, 3, 1, null, 1);
        }
      }

      // FBM-sculpted fireball dome rising from crater (row-hoisted 3-octave Y + upper-bound cull + direct write)
      const domeR = lerp(12, 34, pop) * (1 - fade * 0.25);
      const domeY = GND - lerp(6, 20, easeOutCubic(u));
      const y0 = Math.max(6, Math.floor(domeY - domeR - 3));
      const y1 = Math.min(Math.floor(GND + 4), Math.ceil(domeY + domeR));
      const x0 = Math.max(6, Math.floor(CX - domeR - 3));
      const x1 = Math.min(surf.w - 7, Math.ceil(CX + domeR + 3));
      const invR = 1 / Math.max(1, domeR);
      const maxDist = Math.min(1.18, 1.2672 - fade * 1.15);
      const maxDistSq = maxDist > 0 ? maxDist * maxDist : -1;
      if (maxDistSq > 0) {
        const { w: sw, level: sLv, tint: sTn, zone: sZn, flowX: sFx, flowY: sFy, activeTint: sAt, activeZone: sAz } = surf;
        const invNorm3 = (1 / 4294967296) / 0.875;
        const sdStep = Math.imul(17, 982451653);
        const hs0 = Math.imul(71, 982451653), hs1 = (hs0 + sdStep) | 0, hs2 = (hs1 + sdStep) | 0;
        const heatScale = 1 - u * 0.42;
        const fadeCut = fade * 1.15;
        let fMinY = surf.h, fMaxY = -1;
        for (let y = y0; y <= y1; y++) {
          const dy = (y - domeY) * invR;
          const dyS = dy * 1.12;
          const dyS2 = dyS * dyS;
          if (dyS2 > maxDistSq) continue;
          const ny = y * 0.11 + age * 3.8;
          const iy0 = Math.floor(ny), fy0 = ny - iy0, uy0 = fy0 * fy0 * (3 - 2 * fy0);
          const hy00 = (Math.imul(iy0, 668265263) + hs0) | 0, hy01 = (hy00 + 668265263) | 0;
          const ny1 = ny * 2.03, iy1 = Math.floor(ny1), fy1 = ny1 - iy1, uy1 = fy1 * fy1 * (3 - 2 * fy1);
          const hy10 = (Math.imul(iy1, 668265263) + hs1) | 0, hy11 = (hy10 + 668265263) | 0;
          const ny2 = ny * 4.1209, iy2 = Math.floor(ny2), fy2 = ny2 - iy2, uy2 = fy2 * fy2 * (3 - 2 * fy2);
          const hy20 = (Math.imul(iy2, 668265263) + hs2) | 0, hy21 = (hy20 + 668265263) | 0;
          const rowOff = y * sw;
          const flowDy = dy - 0.6;
          for (let x = x0; x <= x1; x++) {
            const dx = (x - CX) * invR;
            const dSq = dx * dx + dyS2;
            if (dSq > maxDistSq) continue;
            const dist = Math.sqrt(dSq);
            const rx = x * 0.11;
            let ix = Math.floor(rx), fx = rx - ix, ux = fx * fx * (3 - 2 * fx);
            let hx0 = Math.imul(ix, 374761393), hx1 = (hx0 + 374761393) | 0;
            let h0 = Math.imul(((hx0 + hy00) | 0) ^ (((hx0 + hy00) | 0) >>> 13), 1274126177);
            let h1 = Math.imul(((hx1 + hy00) | 0) ^ (((hx1 + hy00) | 0) >>> 13), 1274126177);
            let h2 = Math.imul(((hx0 + hy01) | 0) ^ (((hx0 + hy01) | 0) >>> 13), 1274126177);
            let h3 = Math.imul(((hx1 + hy01) | 0) ^ (((hx1 + hy01) | 0) >>> 13), 1274126177);
            let a = (h0 ^ (h0 >>> 16)) >>> 0, b = (h1 ^ (h1 >>> 16)) >>> 0;
            let c = (h2 ^ (h2 >>> 16)) >>> 0, d = (h3 ^ (h3 >>> 16)) >>> 0;
            let ab = a + (b - a) * ux, cd = c + (d - c) * ux;
            let sum = 0.5 * (ab + (cd - ab) * uy0);

            let rxs = rx * 2.03;
            ix = Math.floor(rxs); fx = rxs - ix; ux = fx * fx * (3 - 2 * fx);
            hx0 = Math.imul(ix, 374761393); hx1 = (hx0 + 374761393) | 0;
            h0 = Math.imul(((hx0 + hy10) | 0) ^ (((hx0 + hy10) | 0) >>> 13), 1274126177);
            h1 = Math.imul(((hx1 + hy10) | 0) ^ (((hx1 + hy10) | 0) >>> 13), 1274126177);
            h2 = Math.imul(((hx0 + hy11) | 0) ^ (((hx0 + hy11) | 0) >>> 13), 1274126177);
            h3 = Math.imul(((hx1 + hy11) | 0) ^ (((hx1 + hy11) | 0) >>> 13), 1274126177);
            a = (h0 ^ (h0 >>> 16)) >>> 0; b = (h1 ^ (h1 >>> 16)) >>> 0;
            c = (h2 ^ (h2 >>> 16)) >>> 0; d = (h3 ^ (h3 >>> 16)) >>> 0;
            ab = a + (b - a) * ux; cd = c + (d - c) * ux;
            sum += 0.25 * (ab + (cd - ab) * uy1);

            rxs = rx * 4.1209;
            ix = Math.floor(rxs); fx = rxs - ix; ux = fx * fx * (3 - 2 * fx);
            hx0 = Math.imul(ix, 374761393); hx1 = (hx0 + 374761393) | 0;
            h0 = Math.imul(((hx0 + hy20) | 0) ^ (((hx0 + hy20) | 0) >>> 13), 1274126177);
            h1 = Math.imul(((hx1 + hy20) | 0) ^ (((hx1 + hy20) | 0) >>> 13), 1274126177);
            h2 = Math.imul(((hx0 + hy21) | 0) ^ (((hx0 + hy21) | 0) >>> 13), 1274126177);
            h3 = Math.imul(((hx1 + hy21) | 0) ^ (((hx1 + hy21) | 0) >>> 13), 1274126177);
            a = (h0 ^ (h0 >>> 16)) >>> 0; b = (h1 ^ (h1 >>> 16)) >>> 0;
            c = (h2 ^ (h2 >>> 16)) >>> 0; d = (h3 ^ (h3 >>> 16)) >>> 0;
            ab = a + (b - a) * ux; cd = c + (d - c) * ux;
            const n = (sum + 0.125 * (ab + (cd - ab) * uy2)) * invNorm3;

            const billow = 1.0 - dist + (n - 0.44) * 0.62 - fadeCut;
            if (billow < 0.08) continue;
            const heat = billow * heatScale;
            const lv = heat > 0.72 ? 6 : (heat > 0.52 ? 5 : (heat > 0.36 ? 4 : (heat > 0.22 ? 3 : (heat > 0.13 ? 2 : 1))));
            const idx = rowOff + x;
            if (lv > sLv[idx]) {
              sLv[idx] = lv;
              sTn[idx] = sAt;
              sZn[idx] = sAz;
              sFx[idx] = dx;
              sFy[idx] = flowDy;
              if (y < fMinY) fMinY = y;
              if (y > fMaxY) fMaxY = y;
            }
          }
        }
        if (fMinY < surf._fMinY) surf._fMinY = fMinY;
        if (fMaxY > surf._fMaxY) surf._fMaxY = fMaxY;
      }

      // 10 ballistic lava boulders & ember streaks arcing out of crater
      for (let k = 0; k < 10; k++) {
        const h1 = hash2(k, 11, 71);
        const h2 = hash2(k, 23, 71);
        const side = k % 2 === 0 ? 1 : -1;
        const vx = side * lerp(14, 42, h1);
        const vy = -lerp(28, 56, h2);
        const bt = age * 1.15;
        const bx = CX + vx * bt;
        const by = GND - 4 + vy * bt + 44 * bt * bt;
        if (bx < 6 || bx > surf.w - 6 || by < 6 || by > GND + 6) continue;
        if (u > 0.82 && h1 < (u - 0.82) * 5.5) continue;
        const bRad = lerp(2.8, 1.1, u) * (0.75 + h2 * 0.5);
        surf.disk(bx, by, bRad, u < 0.45 ? 5 : 3, vx * 0.02, vy * 0.02);
        surf.put(bx, by - 0.6, u < 0.35 ? 6 : 4);
        surf.line(bx, by, bx - vx * 0.055, by - (vy + 88 * bt) * 0.055, u < 0.4 ? 4 : 2);
      }

      // Impact flash cross-glint & radial light
      if (age < 0.22) {
        const gf = 1 - age / 0.22;
        surf.glint(CX, GND - 6, 30 * gf, 20 * gf);
      }
      surf.addLight(CX, domeY + 4, 28 * (1 - fade * 0.5), 0.92 * (1 - fade));
    }

    surf.addDarkRim(3);
    return { impact, energy, headX, headY, width: 24, maxWidth: 42, erode: clamp((t - 0.72) / 0.5), length: 84, head: clamp(t / impactT) };
  }
};

// =========================================================================
// 2. ICE SHATTER (寒晶碎裂) — Flash-freeze crystal star + explosive facet shatter
// =========================================================================
export const iceShatter = {
  id: "ice_shatter",
  type: "body",
  archetype: "impact",
  name: "寒晶碎裂",
  description: "瞬凝多面体冰晶星核随脆裂冲击炸散成旋转菱形寒晶碎片",
  durationSec: 0.72,
  defaultPalette: "elem_ice",
  audio: { material: "glass" },
  // @section draw | 寒晶瞬凝星核与炸裂棱晶碎片绘制
  draw(surf, t) {
    const CX = surf.w * 0.5, CY = surf.h * 0.5;
    if (t < 0 || t >= 0.70) {
      return { impact: 0, energy: 0, headX: CX, headY: CY, width: 4, maxWidth: 26, erode: 1, length: 48, head: 1 };
    }

    const shatterT = 0.14;
    const uAll = clamp(t / 0.70);
    let impact = 0;
    let energy = 0;

    // @section draw:freeze_core | 瞬凝六芒冰晶星核（0.00-0.18s）
    if (t < shatterT + 0.05) {
      const u = clamp(t / shatterT);
      const snap = outExpo(u);
      energy = 0.45 + 0.55 * snap;
      const coreR = lerp(4, 15, snap);
      for (let k = 0; k < 6; k++) {
        const ang = (k / 6) * Math.PI * 2 - Math.PI * 0.5;
        const len = lerp(6, 22, snap) * (k % 2 === 0 ? 1.1 : 0.82);
        const wid = lerp(2.2, 4.4, snap);
        drawFacetShard(surf, CX + Math.cos(ang) * 4, CY + Math.sin(ang) * 4, ang, len, wid, 5, 3, 6, Math.cos(ang), Math.sin(ang));
      }
      surf.disk(CX, CY, coreR * 0.55, 5);
      surf.disk(CX, CY, coreR * 0.30, 6);
      surf.addLight(CX, CY, 20 * snap, 0.75 * snap);
    }

    // @section draw:shatter_burst | 冰晶爆裂冲击环与 14 枚旋转切面碎片（0.14-0.70s）
    if (t >= shatterT) {
      const age = t - shatterT;
      const u = clamp(age / (0.70 - shatterT));
      const easeU = easeOutCubic(u);
      const fade = smoothstep(clamp((u - 0.42) / 0.58));
      impact = age < 0.14 ? Math.pow(1 - age / 0.14, 1.2) : 0;
      energy = clamp((1 - fade) * 0.9 + impact * 0.3);

      // Crisp hexagonal-wobbled frost shock ring
      if (u < 0.65) {
        const ru = u / 0.65;
        const rad = lerp(8, 38, easeOutCubic(ru));
        const th = Math.max(0.9, lerp(3.8, 0.9, ru));
        surf.ring(CX, CY, rad, rad, th, ru < 0.32 ? 6 : 5, 4, 2, (a) => Math.cos(a * 6) * 2.2);
      }

      // 14 spinning faceted crystal shards bursting radially
      for (let k = 0; k < 14; k++) {
        const h0 = hash2(k, 3, 91);
        const h1 = hash2(k, 17, 91);
        if (fade > 0.15 && h0 < fade * 0.95) continue;
        const baseAng = (k / 14) * Math.PI * 2 + (h0 - 0.5) * 0.35;
        const ca = Math.cos(baseAng), sa = Math.sin(baseAng);
        const dist = lerp(5, lerp(28, 46, h1), easeU);
        const sx = CX + ca * dist;
        const sy = CY + sa * dist + u * u * 7;
        const spin = baseAng + (k % 2 === 0 ? 1 : -1) * u * 2.4;
        const len = lerp(11.5, 4.0, u) * (0.75 + h1 * 0.5);
        const wid = lerp(3.4, 1.4, u) * (0.7 + h0 * 0.5);
        drawFacetShard(surf, sx, sy, spin, len, wid, u < 0.55 ? 5 : 4, 2, u < 0.42 ? 6 : 5, ca, sa);
        if (k % 3 === 0 && u < 0.72) {
          surf.glint(sx, sy, 2, 2);
        }
      }

      // Central flash-star on shatter frame
      if (age < 0.16) {
        const gf = 1 - age / 0.16;
        surf.glint(CX, CY, 26 * gf, 26 * gf);
      }
      surf.addLight(CX, CY, 24 * (1 - fade), 0.85 * (1 - fade));
    }

    surf.addDarkRim(3);
    return { impact, energy, headX: CX, headY: CY, width: 18, maxWidth: 32, erode: clamp((uAll - 0.5) * 2), length: 54, head: clamp(t / shatterT) };
  }
};

// =========================================================================
// 3. MAGIC CIRCLE (奥术法阵) — Perspective hexagram sigil + rune pillars + crystal
// =========================================================================
export const magicCircle = {
  id: "magic_circle",
  type: "body",
  archetype: "detached",
  name: "奥术法阵",
  description: "透视双环六芒星召唤法阵、前后分层符文光柱与悬浮奥术晶核",
  durationSec: 1.35,
  defaultPalette: "elem_arcane",
  audio: { material: "arc" },
  // @section draw | 透视奥术法阵展开、光柱共鸣与符文消散绘制
  draw(surf, t) {
    const CX = surf.w * 0.5, CY = surf.h * 0.5;
    const BASE_Y = CY + 18;
    if (t < 0 || t >= 1.32) {
      return { impact: 0, energy: 0, headX: CX, headY: BASE_Y - 12, width: 8, maxWidth: 44, erode: 1, length: 90, head: 1 };
    }

    const openU = clamp(t / 0.30);
    const openEase = outExpo(openU);
    const fadeU = smoothstep(clamp((t - 0.94) / 0.38));
    const scale = lerp(0.18, 1.0, openEase) * (1 - fadeU * 0.15);
    const rx = 44 * scale;
    const ry = 19 * scale;
    const rot = t * 1.35;
    const surge1 = Math.exp(-Math.pow((t - 0.34) / 0.08, 2));
    const surge2 = Math.exp(-Math.pow((t - 0.72) / 0.10, 2)) * 0.72;
    const impact = clamp(surge1 + surge2);
    const energy = clamp((1 - fadeU) * (0.45 + 0.55 * openEase) + impact * 0.3);

    // @section draw:concentric_rings | 绘制双层透视外环与内环法阵基座
    const ringLvCore = impact > 0.65 ? 6 : 5;
    if (fadeU < 0.85) {
      surf.ring(CX, BASE_Y, rx, ry, lerp(2.8, 1.4, fadeU), ringLvCore, 4, 2, (a) => {
        if (fadeU > 0.15 && fbm2(Math.cos(a) * 3 + t * 2, Math.sin(a) * 3, 103, 2) < fadeU * 0.85) return -999;
        return 0;
      }, 0);
      surf.ring(CX, BASE_Y, rx * 0.74, ry * 0.74, 1.8, 4, 3, 2, null, 1);
    }

    // @section draw:hexagram | 绘制反向旋转双等边三角形六芒星骨架
    const drawTri = (offsetAng, lvEdge, z) => {
      const pts = [];
      for (let k = 0; k < 3; k++) {
        const a = offsetAng + (k / 3) * Math.PI * 2;
        pts.push([CX + Math.cos(a) * rx * 0.88, BASE_Y + Math.sin(a) * ry * 0.88]);
      }
      for (let k = 0; k < 3; k++) {
        const p0 = pts[k], p1 = pts[(k + 1) % 3];
        surf.line(p0[0], p0[1], p1[0], p1[1], lvEdge, z);
      }
    };
    if (fadeU < 0.78) {
      drawTri(rot, impact > 0.65 ? 6 : 4, 0);
      drawTri(-rot + Math.PI / 3, 4, 1);
    }

    // @section draw:pillars_and_runes | 绘制八向符文节点与前后分层上升光柱
    const pillarH = lerp(6, 46, smoothstep(clamp((t - 0.18) / 0.28))) * (1 - fadeU);
    for (let k = 0; k < 8; k++) {
      const a = rot * 0.85 + (k / 8) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      const px = CX + ca * rx * 0.86;
      const py = BASE_Y + sa * ry * 0.86;
      const z = sa < 0 ? 1 : 0;
      const runeY = py - lerp(4, 14, openEase) - Math.sin(t * 6 + k) * 2.5;
      if (fadeU < 0.75 || k % 2 === 0) {
        drawMiniRune(surf, px, runeY, k, z === 0 ? 6 : 5, 4, z);
      }
      if (pillarH > 6 && k % 2 === 0) {
        const topY = Math.max(8, py - pillarH * (0.75 + 0.25 * Math.sin(t * 7 + k)));
        surf.line(px, py, px, topY, z === 0 ? 5 : 3, z);
        surf.putBehind(px - 1, (py + topY) * 0.5, 2, z);
        surf.putBehind(px + 1, (py + topY) * 0.5, 2, z);
      }
    }

    // @section draw:crystal_core | 绘制法阵中央悬浮脉冲奥术八面体晶核
    const coreY = BASE_Y - lerp(12, 26, openEase) + Math.sin(t * 5.2) * 2.4;
    const cSz = lerp(3, 9.5, openEase) * (1 - fadeU * 0.85);
    if (cSz > 1.2) {
      surf.poly([
        [CX, coreY - cSz * 1.45],
        [CX + cSz * 0.85, coreY],
        [CX, coreY + cSz * 1.45],
        [CX - cSz * 0.85, coreY]
      ], (px, py) => {
        const d = Math.hypot(px - CX, (py - coreY) * 0.72);
        if (d < cSz * 0.36) return 6;
        return px <= CX ? 5 : 3;
      }, 0, -0.7, 0);
      if (impact > 0.25) {
        surf.glint(CX, coreY, 22 * impact, 14 * impact);
      }
      surf.addLight(CX, coreY, 22 * (1 - fadeU), (0.68 + impact * 0.35) * (1 - fadeU));
    }

    surf.addDarkRim(3);
    return { impact, energy, headX: CX, headY: coreY, width: 22, maxWidth: 44, erode: fadeU, length: 92, head: openEase };
  }
};

// =========================================================================
// 4. TORNADO VORTEX (龙卷风暴) — Stacked funnel rings + helical wind ribbons
// =========================================================================
export const tornadoVortex = {
  id: "tornado_vortex",
  type: "body",
  archetype: "detached",
  name: "龙卷风暴",
  description: "由地面拔起的锥形气旋漏斗、前后盘旋螺旋风带与卷扬风刃碎屑",
  durationSec: 1.30,
  defaultPalette: "elem_wind",
  audio: { material: "air" },
  // @section draw | 龙卷气旋漏斗层叠盘旋与外抛风刃绘制
  draw(surf, t) {
    const CX = surf.w * 0.5, CY = surf.h * 0.5;
    const BASE_Y = Math.min(surf.h - 14, CY + 36);
    const TOP_Y = Math.max(12, CY - 38);
    if (t < 0 || t >= 1.28) {
      return { impact: 0, energy: 0, headX: CX, headY: CY, width: 8, maxWidth: 34, erode: 1, length: 82, head: 1 };
    }

    const buildU = clamp(t / 0.28);
    const buildEase = outExpo(buildU);
    const fadeU = smoothstep(clamp((t - 0.92) / 0.36));
    const funnelH = lerp(12, BASE_Y - TOP_Y, buildEase);
    const impact = Math.exp(-Math.pow((t - 0.30) / 0.11, 2));
    const energy = clamp((1 - fadeU) * (0.4 + 0.55 * buildEase) + impact * 0.3);

    // @section draw:funnel_bands | 自下而上绘制摆动锥形漏斗环带与气流速度场
    const bands = 14;
    for (let b = 0; b < bands; b++) {
      const hFrac = b / (bands - 1);
      const y = BASE_Y - hFrac * funnelH;
      const sway = Math.sin(t * 7.5 + hFrac * 4.2) * (2.5 + hFrac * 5.0);
      const bx = CX + sway;
      const radius = lerp(8.5, 31.0, Math.pow(hFrac, 1.25)) * (1 + fadeU * 0.25);
      const ry = Math.max(2.6, radius * 0.30);
      const spin = t * (9.5 - hFrac * 3.0) + b * 0.9;
      const segs = 32;
      for (let s = 0; s < segs; s++) {
        const a = spin + (s / segs) * Math.PI * 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        const n = fbm2(ca * 2.2 + b * 0.6, t * 4.5 + sa * 2.2, 137, 2);
        if (fadeU > 0.10 && n < fadeU * 0.95) continue;
        if (n < 0.24) continue;
        const z = sa < 0 ? 1 : 0;
        const px = bx + ca * radius;
        const py = y + sa * ry;
        const tx = -sa, ty = ca * 0.3 - 0.35;
        const brightFront = z === 0 && n > 0.58;
        const lv = brightFront ? (hFrac > 0.35 && n > 0.72 ? 6 : 5) : (z === 0 ? 4 : (n > 0.5 ? 3 : 2));
        surf.put(px, py, lv, tx, ty, -1, z);
        if (z === 0 && (s & 1) === 0) surf.put(px, py - 1, Math.max(2, lv - 1), tx, ty, -1, z);
      }
    }

    // @section draw:helical_ribbons | 绘制 4 条缠绕漏斗上升的螺旋主风带
    for (let r = 0; r < 4; r++) {
      const basePhase = t * 8.2 + (r / 4) * Math.PI * 2;
      const h0 = ((t * 1.4 + r * 0.25) % 0.72);
      const h1 = Math.min(0.98, h0 + 0.30);
      const hm = (h0 + h1) * 0.5;
      const ptAt = (hf, dAng) => {
        const y = BASE_Y - hf * funnelH;
        const sway = Math.sin(t * 7.5 + hf * 4.2) * (2.5 + hf * 5.0);
        const rad = lerp(9.5, 33.5, Math.pow(hf, 1.25));
        const ang = basePhase + dAng;
        return {
          p: [CX + sway + Math.cos(ang) * rad, y + Math.sin(ang) * rad * 0.30],
          z: Math.sin(ang) < 0 ? 1 : 0
        };
      };
      const a0 = ptAt(h0, 0);
      const am = ptAt(hm, 1.15);
      const a1 = ptAt(h1, 2.3);
      if (fadeU < 0.78) {
        surf.quadRibbon(a0.p, am.p, a1.p, 0.8, 2.4 * (1 - fadeU * 0.6), 0.7, 2, 4, am.z === 0 ? 6 : 4, 0, -0.8, am.z);
      }
    }

    // @section draw:ground_swirl | 绘制底部地面卷尘冲击环与外围高速风刃碎屑
    if (fadeU < 0.80) {
      const grx = lerp(12, 28, buildEase) * (1 + Math.sin(t * 12) * 0.08);
      surf.ring(CX, BASE_Y, grx, grx * 0.32, 2.2, 5, 3, 2, (a) => Math.sin(a * 5 - t * 14) * 1.5, 0);
    }
    for (let k = 0; k < 8; k++) {
      const h0 = hash2(k, 7, 137);
      if (fadeU > 0.2 && h0 < fadeU) continue;
      const hf = ((h0 + t * 0.85) % 1);
      const y = BASE_Y - hf * funnelH;
      const ang = t * 9.0 + k * 2.1;
      const rad = lerp(13, 38, hf);
      const dx = CX + Math.cos(ang) * rad;
      const dy = y + Math.sin(ang) * rad * 0.32;
      const z = Math.sin(ang) < 0 ? 1 : 0;
      surf.line(dx, dy, dx - Math.sin(ang) * 4.5, dy + Math.cos(ang) * 1.6 - 1.5, z === 0 ? 5 : 3, z);
      if (z === 0 && k % 2 === 0) surf.put(dx, dy, 6, 0, -1, -1, 0);
    }

    surf.addLight(CX, BASE_Y - funnelH * 0.55, 24 * (1 - fadeU), 0.65 * (1 - fadeU));
    surf.addDarkRim(3);
    return { impact, energy, headX: CX, headY: BASE_Y - funnelH * 0.5, width: 22, maxWidth: 34, erode: fadeU, length: 78, head: buildEase };
  }
};

// =========================================================================
// 5. HOLY PILLAR (圣裁天柱) — Descending divine beam + sanctuary rings + feathers
// =========================================================================
export const holyPillar = {
  id: "holy_pillar",
  type: "body",
  archetype: "detached",
  name: "圣裁天柱",
  description: "天界圣环锁定后降下炽白圣光巨柱，伴随多层升腾光环与神辉羽芒",
  durationSec: 1.30,
  defaultPalette: "elem_holy",
  audio: { material: "blast" },
  // @section draw | 圣裁天柱三段渲染：圣环锁定、天柱轰落与神辉升华
  draw(surf, t) {
    const CX = surf.w * 0.5, CY = surf.h * 0.5;
    const GND = Math.min(surf.h - 18, CY + 30);
    const TOP_Y = 6;
    if (t < 0 || t >= 1.28) {
      return { impact: 0, energy: 0, headX: CX, headY: GND - 12, width: 6, maxWidth: 36, erode: 1, length: 96, head: 1 };
    }

    const strikeT = 0.28;
    let impact = 0;
    let energy = 0;

    // @section draw:charge_lock | 天空圣环与地面法阵锁定细光束（0.00-0.30s）
    if (t < strikeT + 0.03) {
      const u = clamp(t / strikeT);
      const easeU = easeOutCubic(u);
      energy = 0.25 + u * 0.45;
      const gR = lerp(34, 16, easeU);
      surf.ring(CX, GND, gR, gR * 0.34, 2.0, 5, 4, 2, null, 0);
      surf.ring(CX, TOP_Y + 14, lerp(8, 22, easeU), lerp(3, 7, easeU), 1.8, 6, 4, 2, null, 0);
      const beamW = lerp(1.2, 3.2, u);
      for (let y = TOP_Y; y <= GND; y++) {
        for (let dx = -Math.ceil(beamW); dx <= Math.ceil(beamW); dx++) {
          const ad = Math.abs(dx);
          const lv = ad <= 0.6 ? 6 : (ad <= beamW * 0.65 ? 5 : 3);
          surf.put(CX + dx, y, lv, 0, 1);
        }
      }
      surf.addLight(CX, GND - 4, 14 * u, 0.55 * u);
    }

    // @section draw:divine_column | 圣光巨柱轰落、凹槽流光与升腾圣环（0.28-1.28s）
    if (t >= strikeT) {
      const age = t - strikeT;
      const u = clamp(age / (1.28 - strikeT));
      const pop = outExpo(clamp(age / 0.10));
      const fade = smoothstep(clamp((u - 0.54) / 0.46));
      impact = age < 0.20 ? Math.pow(1 - age / 0.20, 1.35) : 0;
      energy = clamp((1 - fade) * 0.88 + impact * 0.35);

      const halfW = lerp(4, 17.5, pop) * (1 - fade * 0.72);
      const maxColDist = Math.min(1.15, 1.1576 - fade * 0.92);
      if (halfW > 0.8 && maxColDist > 0) {
        const xMin = Math.max(6, Math.floor(CX - halfW - 3));
        const xMax = Math.min(surf.w - 7, Math.ceil(CX + halfW + 3));
        const invHW = 1 / Math.max(1, halfW);
        const { w: sw, level: sLv, tint: sTn, zone: sZn, flowX: sFx, flowY: sFy, activeTint: sAt, activeZone: sAz } = surf;
        const invNorm2 = (1 / 4294967296) / 0.75;
        const sdStep = Math.imul(17, 982451653);
        const hs0 = Math.imul(193, 982451653), hs1 = (hs0 + sdStep) | 0;
        const invSpanY = 1 / Math.max(1, GND - TOP_Y);
        const fadeCut = fade * 0.92;
        const allowLv6 = fade < 0.55;
        let fMinY = surf.h, fMaxY = -1;
        for (let y = TOP_Y; y <= GND; y++) {
          const yNorm = (y - TOP_Y) * invSpanY;
          const flareBot = 1 + Math.pow(yNorm, 3.5) * 0.35;
          const localHW = halfW * flareBot;
          const invLocal = 1 / Math.max(1, localHW);
          const ny = y * 0.065 - age * 7.5;
          const iy0 = Math.floor(ny), fy0 = ny - iy0, uy0 = fy0 * fy0 * (3 - 2 * fy0);
          const hy00 = (Math.imul(iy0, 668265263) + hs0) | 0, hy01 = (hy00 + 668265263) | 0;
          const ny1 = ny * 2.03, iy1 = Math.floor(ny1), fy1 = ny1 - iy1, uy1 = fy1 * fy1 * (3 - 2 * fy1);
          const hy10 = (Math.imul(iy1, 668265263) + hs1) | 0, hy11 = (hy10 + 668265263) | 0;
          const rowOff = y * sw;
          for (let x = xMin; x <= xMax; x++) {
            const dxC = x - CX;
            const dist = (dxC < 0 ? -dxC : dxC) * invLocal;
            if (dist > maxColDist) continue;
            const rx = dxC * 0.26;
            let ix = Math.floor(rx), fx = rx - ix, ux = fx * fx * (3 - 2 * fx);
            let hx0 = Math.imul(ix, 374761393), hx1 = (hx0 + 374761393) | 0;
            let h0 = Math.imul(((hx0 + hy00) | 0) ^ (((hx0 + hy00) | 0) >>> 13), 1274126177);
            let h1 = Math.imul(((hx1 + hy00) | 0) ^ (((hx1 + hy00) | 0) >>> 13), 1274126177);
            let h2 = Math.imul(((hx0 + hy01) | 0) ^ (((hx0 + hy01) | 0) >>> 13), 1274126177);
            let h3 = Math.imul(((hx1 + hy01) | 0) ^ (((hx1 + hy01) | 0) >>> 13), 1274126177);
            let a = (h0 ^ (h0 >>> 16)) >>> 0, b = (h1 ^ (h1 >>> 16)) >>> 0;
            let c = (h2 ^ (h2 >>> 16)) >>> 0, d = (h3 ^ (h3 >>> 16)) >>> 0;
            let ab = a + (b - a) * ux, cd = c + (d - c) * ux;
            let sum = 0.5 * (ab + (cd - ab) * uy0);

            const rx1 = rx * 2.03;
            ix = Math.floor(rx1); fx = rx1 - ix; ux = fx * fx * (3 - 2 * fx);
            hx0 = Math.imul(ix, 374761393); hx1 = (hx0 + 374761393) | 0;
            h0 = Math.imul(((hx0 + hy10) | 0) ^ (((hx0 + hy10) | 0) >>> 13), 1274126177);
            h1 = Math.imul(((hx1 + hy10) | 0) ^ (((hx1 + hy10) | 0) >>> 13), 1274126177);
            h2 = Math.imul(((hx0 + hy11) | 0) ^ (((hx0 + hy11) | 0) >>> 13), 1274126177);
            h3 = Math.imul(((hx1 + hy11) | 0) ^ (((hx1 + hy11) | 0) >>> 13), 1274126177);
            a = (h0 ^ (h0 >>> 16)) >>> 0; b = (h1 ^ (h1 >>> 16)) >>> 0;
            c = (h2 ^ (h2 >>> 16)) >>> 0; d = (h3 ^ (h3 >>> 16)) >>> 0;
            ab = a + (b - a) * ux; cd = c + (d - c) * ux;
            const flute = (sum + 0.25 * (ab + (cd - ab) * uy1)) * invNorm2;

            const val = 1.0 - dist + (flute - 0.46) * 0.44 - fadeCut;
            if (val < 0.08) continue;
            const lv = (dist < 0.17 && val > 0.68 && allowLv6) ? 6
              : (val > 0.58 ? 5 : (val > 0.38 ? 4 : (val > 0.22 ? 3 : (val > 0.13 ? 2 : 1))));
            const idx = rowOff + x;
            if (lv > sLv[idx]) {
              sLv[idx] = lv;
              sTn[idx] = sAt;
              sZn[idx] = sAz;
              sFx[idx] = dxC * invHW * 0.2;
              sFy[idx] = -0.95;
              if (y < fMinY) fMinY = y;
              if (y > fMaxY) fMaxY = y;
            }
          }
        }
        if (fMinY < surf._fMinY) surf._fMinY = fMinY;
        if (fMaxY > surf._fMaxY) surf._fMaxY = fMaxY;
      }

      // Ground golden shockwave & sanctuary halo
      if (u < 0.78) {
        const ru = u / 0.78;
        const rx = lerp(14, 46, easeOutCubic(ru));
        surf.ring(CX, GND, rx, rx * 0.32, Math.max(1.0, lerp(4.5, 1.0, ru)), ru < 0.35 ? 6 : 5, 4, 2, null, 0);
      }

      // 3 ascending halo rings wrapping around the divine column
      for (let r = 0; r < 3; r++) {
        const rp = (age * 1.15 + r * 0.33) % 1;
        if (fade > 0.75) continue;
        const ryPos = lerp(GND - 4, TOP_Y + 12, rp);
        const rRad = lerp(22, 16, rp) * (1 - fade * 0.4);
        const rY = rRad * 0.30;
        const segs = 36;
        for (let s = 0; s < segs; s++) {
          const a = (s / segs) * Math.PI * 2;
          const sa = Math.sin(a);
          const z = sa < 0 ? 1 : 0;
          const px = CX + Math.cos(a) * rRad;
          const py = ryPos + sa * rY;
          surf.put(px, py, z === 0 ? 6 : 4, 0, -1, -1, z);
          surf.putBehind(px, py + 1, 2, z);
        }
      }

      // Ascending sacred cross-motes around pillar
      for (let k = 0; k < 10; k++) {
        const h0 = hash2(k, 5, 193);
        const h1 = hash2(k, 19, 193);
        if (fade > 0.25 && h0 < fade) continue;
        const side = k % 2 === 0 ? 1 : -1;
        const px = CX + side * lerp(14, 38, h0) + Math.sin(age * 5 + k) * 2;
        const py = GND - ((age * 58 + h1 * 72) % (GND - TOP_Y));
        if (k % 3 === 0) {
          surf.glint(px, py, 2, 4);
        } else {
          surf.put(px, py, 6, 0, -1);
          surf.putBehind(px, py + 1, 4);
          surf.putBehind(px, py + 2, 2);
        }
      }

      if (age < 0.24) {
        const gf = 1 - age / 0.24;
        surf.glint(CX, GND - 4, 34 * gf, 18 * gf);
      }
      surf.addLight(CX, CY, 30 * (1 - fade * 0.5), 0.90 * (1 - fade));
    }

    surf.addDarkRim(3);
    return { impact, energy, headX: CX, headY: GND - 8, width: 24, maxWidth: 36, erode: clamp((t - 0.80) / 0.48), length: 96, head: clamp(t / strikeT) };
  }
};

export const EXTRA_BODIES = [meteorStrike, iceShatter, magicCircle, tornadoVortex, holyPillar];
