/**
 * Detached & Impact White-Box Effect Bodies (Layer 3 — Indexed 0..6, ZERO hardcoded RGB!)
 * Every body writes strictly to `IndexSurface` (`lv 1..6`, `flowXY`, `light`) and returns
 * standard telemetry `{ impact, energy, headX, headY }`.
 * Wire ANY Palette, Element, or Trait onto them for instant real-time rendering & DSP audio!
 */
import { clamp, easeOutCubic, fbm2, lerp, smoothstep } from "../../core/math.js";
import { FLAGSHIP_BODIES, CELESTIAL_SWORD_BLUEPRINT, heavenlyThunderDragon, celestialSwordArray, dragonFlameCleave, dragonFlameCleavePro, singularityEclipse } from "./flagships.js";

const outExpo = t => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * clamp(t)));
const inCubic = t => Math.pow(clamp(t), 3);

// @section draw_glint | 绘制十字星芒高光辅助函数
function drawGlint(surf, cx, cy, ax, ay) {
  const ix = Math.round(ax), iy = Math.round(ay);
  for (let d = 1; d <= ix; d++) {
    const lv = d < ix * 0.35 ? 6 : (d < ix * 0.72 ? 5 : 3);
    surf.put(cx + d, cy, lv); surf.put(cx - d, cy, lv);
  }
  for (let d = 1; d <= iy; d++) {
    const lv = d < iy * 0.35 ? 6 : (d < iy * 0.72 ? 5 : 3);
    surf.put(cx, cy + d, lv); surf.put(cx, cy - d, lv);
  }
  if (ix >= 1 || iy >= 1) surf.put(cx, cy, 6);
}

// 1. DIMENSIONAL SLASH (离体次元斩击 — 3 rapid arcs + jagged reality rift!)
export const dimensionalSlash = {
  id: "dimensional_slash",
  type: "body",
  archetype: "detached",
  name: "次元斩击",
  description: "三连高速斩弧后引爆空间裂口与缓慢愈合，白模分级可自由接色板与特性",
  durationSec: 1.35,
  defaultPalette: "azure",
  audio: { material: "steel" },
  // @section draw | 次元斩击三连弧与空间裂口绘制
  draw(surf, t) {
    const CX = surf.w * 0.5, CY = surf.h * 0.5;
    const slashes = [
      { s: 0.12, a: 0.055, h: 0.05, d: 0.20, cx: CX - 4, cy: CY + 2, rx: 44, ry: 25, rot: -0.62, a0: -2.15, a1: 0.75, w: 15 },
      { s: 0.24, a: 0.055, h: 0.05, d: 0.20, cx: CX + 4, cy: CY - 2, rx: 44, ry: 24, rot: 0.68, a0: -2.05, a1: 0.85, w: 16 },
      { s: 0.36, a: 0.065, h: 0.06, d: 0.22, cx: CX, cy: CY, rx: 48, ry: 28, rot: -0.26, a0: -2.35, a1: 0.95, w: 19 }
    ];

    // @section draw:slashes | 绘制起手闪光与三连高速斩弧
    if (t > 0.02 && t < 0.15) {
      const u = clamp((t - 0.02) / 0.13);
      drawGlint(surf, CX, CY, 14 * Math.sin(u * Math.PI), 8 * Math.sin(u * Math.PI));
    }

    for (const sl of slashes) {
      const lt = t - sl.s, tot = sl.a + sl.h + sl.d;
      if (lt <= 0 || lt >= tot) continue;
      const headU = outExpo(lt / sl.a);
      const tailU = lt <= sl.a + sl.h ? 0 : smoothstep((lt - sl.a - sl.h) / sl.d);
      if (headU - tailU < 0.02) continue;
      const cr = Math.cos(sl.rot), sr = Math.sin(sl.rot);
      const steps = 64;
      for (let i = 0; i <= steps; i++) {
        const f = i / steps;
        const u = lerp(tailU, headU, f);
        const ang = lerp(sl.a0, sl.a1, u);
        const lx = Math.cos(ang) * sl.rx, ly = Math.sin(ang) * sl.ry;
        const px0 = sl.cx + lx * cr - ly * sr, py0 = sl.cy + lx * sr + ly * cr;
        const dx = px0 - sl.cx, dy = py0 - sl.cy, dl = Math.hypot(dx, dy) || 1;
        const nx = dx / dl, ny = dy / dl;
        const halfW = sl.w * 0.5 * (1 - 0.62 * tailU) * Math.pow(Math.sin(f * Math.PI), 0.65) * (0.65 + 0.5 * f);
        if (halfW < 0.6) continue;
        const samps = Math.max(3, Math.ceil(halfW * 2.2));
        for (let j = 0; j <= samps; j++) {
          const k = (j / samps) * 2 - 1;
          const distOut = (1 - k) * halfW;
          const lv = distOut <= 1.6 && f > 0.2 && tailU < 0.55 ? 6 : (distOut <= halfW * 0.48 ? 5 : (k > -0.15 ? 4 : (k > -0.65 ? 3 : 2)));
          surf.put(px0 + nx * (k * halfW), py0 + ny * (k * halfW), lv, nx, ny);
        }
        if (i % 10 === 0) surf.addLight(px0, py0, halfW + 4, 0.22 * (1 - tailU * 0.7));
      }
    }

    // @section draw:rift | 绘制锯齿空间裂口与愈合收口
    // Spatial Rift Tear (0.56..1.22s)
    if (t >= 0.56 && t < 1.22) {
      const age = t - 0.56;
      const openU = age < 0.07 ? outExpo(age / 0.07) : 1.0;
      const closeU = age < 0.28 ? 0 : smoothstep((age - 0.28) / 0.34);
      const halfLen = lerp(50, 8, closeU) * openU;
      const maxHalfW = lerp(12, 0.6, closeU) * openU;
      const ca = Math.cos(-0.26), sa = Math.sin(-0.26);
      if (maxHalfW >= 0.7) {
        const pad = Math.ceil(halfLen + 8);
        const y0 = Math.max(3, Math.floor(CY - pad)), y1 = Math.min(surf.h - 4, Math.ceil(CY + pad));
        const x0 = Math.max(3, Math.floor(CX - pad)), x1 = Math.min(surf.w - 4, Math.ceil(CX + pad));
        const invHalfLen = 1 / Math.max(1, halfLen);
        const age25 = age * 2.5;
        const { w, level, tint, zone, flowX, flowY, activeTint, activeZone } = surf;
        surf._wroteFlow = true;
        for (let y = y0; y <= y1; y++) {
          const dy = y - CY;
          const dyCa = dy * ca, dySa = dy * sa;
          const row = y * w;
          for (let x = x0; x <= x1; x++) {
            const dx = x - CX;
            const u = dx * ca + dySa;
            const au = u < 0 ? -u : u;
            if (au > halfLen) continue;
            const v = -dx * sa + dyCa;
            const av = v < 0 ? -v : v;
            const uf = au * invHalfLen;
            const baseLw = maxHalfW * Math.pow(1 - uf * uf, 0.78);
            // Upper bound on jag is (1 - 0.48) * 5.8 = 3.016; reject before fbm2
            if (av > baseLw + 5.216) continue;
            const jag = (fbm2(u * 0.16 + 4.2, (v >= 0 ? 1.7 : 9.3) + age25, 9) - 0.48) * 5.8;
            const lw = baseLw + jag > 0 ? baseLw + jag : 0;
            if (av > lw + 2.2) continue;
            const sgn = v >= 0 ? 1 : -1;
            const lv = av < lw * 0.54 && closeU < 0.7 ? 1 : (av < lw * 0.78 ? 6 : (av < lw + 0.8 ? 4 : 2));
            const idx = row + x;
            if (lv > level[idx]) {
              level[idx] = lv;
              tint[idx] = activeTint;
              zone[idx] = activeZone;
              flowX[idx] = -sa * sgn;
              flowY[idx] = ca * sgn;
            }
          }
        }
        surf.addLight(CX, CY, 26 * (1 - closeU * 0.5), 0.7 * (1 - closeU));
      }
      if (age < 0.24) {
        const pop = Math.sin(clamp(age / 0.24) * Math.PI);
        drawGlint(surf, CX, CY, 30 * pop, 20 * pop);
      }
    }

    surf.addDarkRim(3);
    let impact = 0;
    if (t >= 0.56 && t < 0.68) impact = 1 - (t - 0.56) / 0.12;
    else if (t >= 0.36 && t < 0.43) impact = 0.65 * (1 - (t - 0.36) / 0.07);
    const energy = clamp((t >= 0.12 && t < 1.08 ? 0.65 : 0.15) + impact * 0.8);
    return { impact, energy, headX: CX, headY: CY, width: 18, maxWidth: 24, erode: clamp((t - 0.8) / 0.5), length: 90, head: clamp(t / 0.6) };
  }
};

// 2. BLACK HOLE SINGULARITY (离体黑洞奇点 — tilted accretion disk + collapse ring!)
export const blackHole = {
  id: "black_hole",
  type: "body",
  archetype: "detached",
  name: "黑洞奇点",
  description: "倾斜吸积盘旋流 + 引力透镜光环 + 终末奇点坍缩冲击波",
  durationSec: 1.60,
  defaultPalette: "amethyst",
  audio: { material: "gravity" },
  // @section draw | 黑洞奇点吸积盘与坍缩冲击波绘制
  draw(surf, t) {
    const CX = surf.w * 0.5, CY = surf.h * 0.5;
    const TILT = -0.36, COS_T = Math.cos(-TILT), SIN_T = Math.sin(-TILT), SQUASH = 0.29;
    let horizonR = 0, diskScale = 0, diskPower = 0;
    if (t < 0.28) { const u = smoothstep(t / 0.28); horizonR = lerp(2, 10, u); diskScale = lerp(0.35, 0.78, u); diskPower = lerp(0.2, 0.65, u); }
    else if (t < 0.50) { const u = outExpo((t - 0.28) / 0.22); horizonR = lerp(10, 15.5, u); diskScale = lerp(0.78, 1.0, u); diskPower = lerp(0.65, 1.0, u); }
    else if (t < 1.12) { horizonR = 15.5; diskScale = 1.0; diskPower = 1.0; }
    else if (t < 1.24) { const u = inCubic((t - 1.12) / 0.12); horizonR = lerp(16, 0, u); diskScale = lerp(1.05, 0.05, u); diskPower = lerp(1.0, 0.25, u); }

    // @section draw:accretion | 绘制倾斜吸积盘、事件视界与引力透镜
    if (t < 1.24 && horizonR > 0.5) {
      const outerR = 46 * diskScale, innerR = Math.max(horizonR * 1.04, 3.5), lensOuter = horizonR * 1.65 + 2 * diskScale;
      const y0 = Math.max(3, Math.floor(CY - outerR - 3)), y1 = Math.min(surf.h - 4, Math.ceil(CY + outerR + 3));
      const x0 = Math.max(3, Math.floor(CX - outerR - 3)), x1 = Math.min(surf.w - 4, Math.ceil(CX + outerR + 3));
      const invSquash = 1 / SQUASH;
      const outerR2 = outerR * outerR;
      const innerMin = innerR * 0.88, innerMin2 = innerMin * innerMin;
      const horizonR2 = horizonR * horizonR;
      const lensMin = horizonR * 0.96, lensMin2 = lensMin * lensMin;
      const lensOuter2 = lensOuter * lensOuter;
      const hasLens = diskPower > 0.2;
      const dopDen = Math.max(12, outerR * 0.72);
      const diskSpan = Math.max(4, outerR - innerR);
      const lensBase = horizonR * 0.98;
      const lensSpan = Math.max(2, lensOuter - lensBase);
      const t09 = t * 0.9;
      const t18 = 18 * t;
      const { w, level, tint, zone, flowX, flowY, activeTint, activeZone } = surf;
      surf._wroteFlow = true;

      for (let y = y0; y <= y1; y++) {
        const dy = y - CY;
        const dy2 = dy * dy;
        const dySinT = dy * SIN_T, dyCosT = dy * COS_T;
        const row = y * w;
        for (let x = x0; x <= x1; x++) {
          const dx = x - CX;
          const rS2 = dx * dx + dy2;
          const u = dx * COS_T - dySinT;
          const v = dx * SIN_T + dyCosT;
          const vD = v * invSquash;
          const rD2 = u * u + vD * vD;

          const inDisk = rD2 >= innerMin2 && rD2 <= outerR2;
          const inHorizon = rS2 < horizonR2;
          const inLens = hasLens && rS2 >= lensMin2 && rS2 <= lensOuter2;
          if (!inDisk && !inHorizon && !inLens) continue;

          let diskVal = 0;
          if (inDisk) {
            const rD = Math.sqrt(rD2);
            const rn = clamp((rD - innerR) / diskSpan);
            const env = Math.sin(clamp(rn * 1.15) * Math.PI) * Math.pow(1 - rn, 0.55);
            const innerAdd = rD < innerR + 5 ? (1 - (rD - innerR) / 5) * 0.42 * diskPower : 0;
            // Exact upper-bound rejection before atan2/pow/fbm2 (spiral <= 1, 0.7 + 0.5*n <= 1.2)
            if (env * 1.2 * diskPower + innerAdd > 0.15) {
              const th = Math.atan2(vD, u);
              const ph = th + t18 * Math.pow((rD > 8 ? rD : 8) / 14, -1.45);
              const spiral = (Math.sin(ph * 3 + rD * 0.24) * 0.5 + 0.5) * 0.55 + 0.45;
              if (env * spiral * 1.2 * diskPower + innerAdd > 0.15) {
                const n = fbm2(Math.cos(ph) * 1.7 + rD * 0.08, Math.sin(ph) * 1.7 + t09, 5);
                diskVal = env * spiral * (0.7 + 0.5 * n) * diskPower + innerAdd;
              }
            }
          }

          let rS = 0;
          let lv = 0;
          if (v >= 0 && diskVal > 0.16) {
            const doppler = clamp(-u / dopDen, -1, 1);
            const h = clamp(diskVal * 0.95 + doppler * 0.28);
            lv = h > 0.85 ? 6 : (h > 0.65 ? 5 : (h > 0.46 ? 4 : (h > 0.30 ? 3 : 2)));
          } else if (inHorizon) {
            lv = 1;
          } else {
            let lensVal = 0;
            if (inLens) {
              rS = Math.sqrt(rS2) || 1;
              const polar = Math.pow((v < 0 ? -v : v) / rS, 0.75);
              const bt = (rS - lensBase) / lensSpan;
              lensVal = Math.sin(clamp(bt) * Math.PI) * Math.pow(1 - bt, 0.65) * (0.35 + 0.65 * polar) * diskPower;
            }
            const comb = diskVal > lensVal ? diskVal : lensVal;
            if (comb > 0.15) {
              const doppler = clamp(-u / dopDen, -1, 1);
              const h = clamp(comb * 0.92 + doppler * 0.24);
              lv = h > 0.86 ? 6 : (h > 0.66 ? 5 : (h > 0.46 ? 4 : (h > 0.30 ? 3 : 2)));
            }
          }
          if (lv > 0) {
            const idx = row + x;
            if (lv > level[idx]) {
              if (!rS) rS = Math.sqrt(rS2) || 1;
              level[idx] = lv;
              tint[idx] = activeTint;
              zone[idx] = activeZone;
              flowX[idx] = (-dy / rS) * 0.7 - (dx / rS) * 0.7;
              flowY[idx] = (dx / rS) * 0.7 - (dy / rS) * 0.7;
            }
          }
        }
      }
      surf.addLight(CX - 16 * diskScale, CY + 5 * diskScale, 20 * diskScale, 0.65 * diskPower);
    // @section draw:collapse_ring | 绘制终末奇点坍缩爆裂冲击环
    } else if (t >= 1.24 && t < 1.56) {
      const age = t - 1.24, u = age / 0.32;
      const rad = lerp(4, 50, easeOutCubic(u)), halfT = Math.max(0.8, lerp(2.8, 0.7, u));
      const rMin = rad - halfT - 0.5, rMin2 = rMin > 0 ? rMin * rMin : 0;
      const rMax = rad + halfT + 0.5, rMax2 = rMax * rMax;
      const y0 = Math.max(3, Math.floor(CY - rad - 4)), y1 = Math.min(surf.h - 4, Math.ceil(CY + rad + 4));
      const x0 = Math.max(3, Math.floor(CX - rad - 4)), x1 = Math.min(surf.w - 4, Math.ceil(CX + rad + 4));
      const lvRing = u < 0.28 ? 6 : (u < 0.6 ? 5 : 4);
      const u2 = u * 2, thU = (u - 0.32) * 1.25;
      for (let y = y0; y <= y1; y++) {
        const dy = y - CY, dy2 = dy * dy;
        for (let x = x0; x <= x1; x++) {
          const dx = x - CX, d2 = dx * dx + dy2;
          if (d2 < rMin2 || d2 > rMax2) continue;
          const d = Math.hypot(dx, dy) || 1;
          if (Math.abs(d - rad) <= halfT) {
            if (u > 0.32 && fbm2(x * 0.15 + u2, y * 0.15, 7) < thU) continue;
            surf.put(x, y, lvRing, dx / d, dy / d);
          }
        }
      }
      if (age < 0.20) drawGlint(surf, CX, CY, 22 * (1 - age / 0.2), 22 * (1 - age / 0.2));
    }

    const impact = (t >= 1.24 && t < 1.38) ? (1 - (t - 1.24) / 0.14) : 0;
    return { impact, energy: clamp(diskPower * 0.75 + impact), headX: CX, headY: CY, width: 20, maxWidth: 26, erode: clamp((t - 1.2) / 0.35), length: 80, head: clamp(t / 1.24) };
  }
};

// 3. NUCLEAR PLUME (离体核爆蘑菇云 — metaball billowing plume + Mach ring!)
export const nuclearPlume = {
  id: "nuclear_plume",
  type: "body",
  archetype: "detached",
  name: "核爆蘑菇云",
  description: "压缩种子 → 马赫冲击环 → 7 团对流蘑菇云升腾与冷却灰烬消散",
  durationSec: 1.65,
  defaultPalette: "crimson",
  audio: { material: "blast" },
  // @section draw | 核爆蘑菇云压缩种子、马赫环与对流云团绘制
  draw(surf, t) {
    const CX = surf.w * 0.5, GND = surf.h * 0.82;
    // @section draw:seed | 起爆前压缩核心与十字闪光
    if (t >= 0.04 && t < 0.18) {
      const u = (t - 0.04) / 0.14;
      const r = lerp(10, 2.5, inCubic(u));
      surf.disk(CX, GND - 4, r * 1.4, 4); surf.disk(CX, GND - 4, r, 6);
      drawGlint(surf, CX, GND - 4, lerp(4, 18, u), lerp(2, 10, u));
    }
    // @section draw:plume | 绘制地面马赫冲击环与七团对流蘑菇云
    let impact = 0;
    if (t >= 0.18 && t < 1.60) {
      const age = t - 0.18, u = age / 1.42;
      if (age < 0.18) impact = 1 - age / 0.18;
      if (age < 0.48) {
        const ru = age / 0.48, rx = lerp(10, 56, easeOutCubic(ru)), ry = rx * 0.24, th = lerp(4.2, 1.0, ru);
        const thNorm = th / rx;
        const dMin = 1 - thNorm - 1e-6, dMin2 = dMin > 0 ? dMin * dMin : 0;
        const dMax = 1 + thNorm + 1e-6, dMax2 = dMax * dMax;
        const invRx = 1 / rx, invRy = 1 / ry;
        const lvMach = ru < 0.25 ? 6 : (ru < 0.55 ? 5 : 3);
        const ru3 = ru * 3, thRu = (ru - 0.35) * 1.3;
        for (let y = Math.max(3, Math.floor(GND - ry - th)); y <= Math.min(surf.h - 4, Math.ceil(GND + ry + th)); y++) {
          const ny = (y - GND) * invRy, ny2 = ny * ny;
          if (ny2 > dMax2) continue;
          for (let x = Math.max(3, Math.floor(CX - rx - th)); x <= Math.min(surf.w - 4, Math.ceil(CX + rx + th)); x++) {
            const nx = (x - CX) * invRx;
            const d2 = nx * nx + ny2;
            if (d2 < dMin2 || d2 > dMax2) continue;
            const d = Math.hypot(nx, ny);
            if (Math.abs(d - 1) * rx <= th) {
              if (ru > 0.35 && fbm2(x * 0.14 + ru3, y * 0.14, 11) < thRu) continue;
              surf.put(x, y, lvMach, nx, -0.2);
            }
          }
        }
      }
      const riseU = easeOutCubic(clamp(age / 0.65));
      const fadeU = age > 0.96 ? smoothstep((age - 0.96) / 0.46) : 0;
      const cool = smoothstep(clamp((age - 0.42) / 0.95));
      const capY = lerp(GND - 10, 38, riseU);
      const capW = lerp(14, 36, outExpo(clamp(age / 0.42))) * (1 - fadeU * 0.2);
      const stemW = lerp(15, 8.5, riseU) * (1 - fadeU * 0.35);
      // Unrolled 7 metaball lobes for zero allocation & hoisted Y distances
      const lx0 = CX, ly0 = capY - 6, lr0 = capW * 0.54, k0 = lr0 * lr0 * 1.15;
      const lx1 = CX - capW * 0.52, ly1 = capY + 2, lr1 = capW * 0.44, k1 = lr1 * lr1;
      const lx2 = CX + capW * 0.52, ly2 = capY + 2, lr2 = capW * 0.44, k2 = lr2 * lr2;
      const lx3 = CX - capW * 0.26, ly3 = capY - 12, lr3 = capW * 0.45, k3 = lr3 * lr3 * 1.05;
      const lx4 = CX + capW * 0.26, ly4 = capY - 12, lr4 = capW * 0.45, k4 = lr4 * lr4 * 1.05;
      const baseOff = lerp(11, 24, riseU), baseR = 11 * (1 - fadeU * 0.4), k56 = baseR * baseR * 0.85;
      const lx5 = CX - baseOff, ly5 = GND - 3;
      const lx6 = CX + baseOff, ly6 = GND - 3;
      const yMin = Math.max(3, Math.floor(capY - capW * 0.9 - 4)), yMax = Math.min(surf.h - 4, Math.ceil(GND + 6));
      const xMin = Math.max(3, Math.floor(CX - capW - 12)), xMax = Math.min(surf.w - 4, Math.ceil(CX + capW + 12));
      // Exact upper-bound threshold before calling fbm2 (0.7 + 0.56 * n <= 1.26)
      const fadeTerm = fadeU * 0.95;
      const minFVal = (0.72 + fadeTerm) / 1.26;
      const stemSpan = Math.max(1, GND - capY);
      const coreDenX = Math.max(8, capW * 0.75), coreDenY = Math.max(8, capW * 0.45);
      const stemHalf55 = stemW * 0.55;
      const coolTerm = cool * 0.68;
      const t28 = t * 2.8;
      const { w, level, tint, zone, flowX, flowY, activeTint, activeZone } = surf;
      surf._wroteFlow = true;

      for (let y = yMin; y <= yMax; y++) {
        const dy0 = (y - ly0) * (y - ly0) + 18;
        const dy1 = (y - ly1) * (y - ly1) + 18;
        const dy3 = (y - ly3) * (y - ly3) + 18;
        const dy5 = (y - ly5) * (y - ly5) + 18;
        const inStemY = y >= capY && y <= GND;
        const sy = inStemY ? (y - capY) / stemSpan : 0;
        const stemWRow = inStemY ? Math.max(1, stemW * (0.85 + 0.45 * sy * sy)) : 1;
        const aboveCap = y > capY;
        const flowCap = y < capY + 8;
        const nyCore = (y - (capY + 4)) / coreDenY;
        const y011 = y * 0.11 + t28;
        const row = y * w;
        for (let x = xMin; x <= xMax; x++) {
          const dx0 = x - lx0, dx1 = x - lx1, dx2 = x - lx2;
          const dx3 = x - lx3, dx4 = x - lx4, dx5 = x - lx5, dx6 = x - lx6;
          let fVal =
            k0 / (dx0 * dx0 + dy0) +
            k1 / (dx1 * dx1 + dy1) +
            k2 / (dx2 * dx2 + dy1) +
            k3 / (dx3 * dx3 + dy3) +
            k4 / (dx4 * dx4 + dy3) +
            k56 / (dx5 * dx5 + dy5) +
            k56 / (dx6 * dx6 + dy5);
          if (inStemY) {
            const dxS = (dx0 < 0 ? -dx0 : dx0) / stemWRow;
            if (dxS < 1.35) {
              const sv = (1.35 - dxS) * 1.15;
              if (sv > fVal) fVal = sv;
            }
          }
          if (fVal < minFVal) continue;
          const n = fbm2(x * 0.11, y011, 13);
          if (fVal * (0.7 + 0.56 * n) - fadeTerm < 0.72) continue;
          const nearCore = Math.hypot(dx0 / coreDenX, nyCore);
          const stemBoost = aboveCap && (dx0 < 0 ? -dx0 : dx0) < stemHalf55 ? 0.55 : 0;
          const heat = clamp((1.15 - nearCore * 0.65 + stemBoost) * (0.65 + 0.55 * n) - coolTerm);
          const lv = heat > 0.84 ? 6 : (heat > 0.64 ? 5 : (heat > 0.46 ? 4 : (heat > 0.30 ? 3 : (heat > 0.16 ? 2 : 1))));
          const idx = row + x;
          if (lv > level[idx]) {
            level[idx] = lv;
            tint[idx] = activeTint;
            zone[idx] = activeZone;
            flowX[idx] = flowCap ? (x < CX ? -0.8 : 0.8) : 0;
            flowY[idx] = -0.85;
          }
        }
      }
      surf.addLight(CX, capY + 4, 34 * (1 - cool * 0.5), (0.95 - cool * 0.6) * (1 - fadeU));
      if (age < 0.2) drawGlint(surf, CX, GND - 8, 36 * (1 - age / 0.2), 22 * (1 - age / 0.2));
    }
    return { impact, energy: clamp((t >= 0.18 && t < 1.4 ? 0.78 : 0.2) + impact), headX: CX, headY: GND - 10, width: 26, maxWidth: 36, erode: clamp((t - 1.0) / 0.6), length: 100, head: clamp(t / 0.35) };
  }
};

// 4. HIT BURST (通用白模受击爆发 — can be standalone OR chained via On-Hit!)
export const hitBurst = {
  id: "hit_burst",
  type: "body",
  archetype: "impact",
  name: "十字受击爆发",
  description: "高爆发短促受击反馈（0.45s），适合直接连在主体/斩击的命中触发口",
  durationSec: 0.50,
  defaultPalette: "aurum",
  audio: { material: "glass" },
  // @section draw | 十字受击爆发冲击环与放射尖刺绘制
  draw(surf, t) {
    const CX = surf.w * 0.5, CY = surf.h * 0.5;
    const u = clamp(t / 0.46);
    if (t >= 0.46) return { impact: 0, energy: 0, headX: CX, headY: CY, width: 4, maxWidth: 16, erode: 1, length: 24, head: 1 };
    const pop = outExpo(clamp(t / 0.08));
    const fade = smoothstep(clamp((u - 0.32) / 0.68));

    // @section draw:ring | 绘制扩张碎裂冲击环
    // Shattered directional impact star + expanding broken shock ring
    const rad = lerp(4, 34, easeOutCubic(u));
    const th = Math.max(0.7, lerp(3.4, 0.7, u));
    const rMin = rad - th - 0.5, rMin2 = rMin > 0 ? rMin * rMin : 0;
    const rMax = rad + th + 0.5, rMax2 = rMax * rMax;
    const lvRing = u < 0.25 ? 6 : (u < 0.55 ? 5 : 3);
    const u4 = u * 4, thU = (u - 0.18) * 1.45;
    for (let y = Math.max(3, Math.floor(CY - rad - 4)); y <= Math.min(surf.h - 4, Math.ceil(CY + rad + 4)); y++) {
      const dy = y - CY, dy2 = dy * dy;
      for (let x = Math.max(3, Math.floor(CX - rad - 4)); x <= Math.min(surf.w - 4, Math.ceil(CX + rad + 4)); x++) {
        const dx = x - CX, d2 = dx * dx + dy2;
        if (d2 < rMin2 || d2 > rMax2) continue;
        const d = Math.hypot(dx, dy) || 1;
        if (Math.abs(d - rad) <= th) {
          if (u > 0.2 && fbm2(x * 0.2 + u4, y * 0.2, 29) < thU) continue;
          surf.put(x, y, lvRing, dx / d, dy / d);
        }
      }
    }
    // @section draw:spikes | 绘制八向放射受击尖刺与核心闪耀
    // 8 sharp radial impact spikes
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2 + 0.22;
      const r0 = lerp(2, 16, easeOutCubic(u));
      const r1 = r0 + lerp(18, 4, fade) * (k % 2 === 0 ? 1.15 : 0.75);
      surf.line(CX + Math.cos(a) * r0, CY + Math.sin(a) * r0, CX + Math.cos(a) * r1, CY + Math.sin(a) * r1, u < 0.35 ? 6 : 4);
    }
    if (u < 0.45) {
      surf.disk(CX, CY, lerp(9, 1, u / 0.45), 6);
      drawGlint(surf, CX, CY, 30 * pop * (1 - u / 0.45), 18 * pop * (1 - u / 0.45));
    }
    surf.addDarkRim(3);
    surf.addLight(CX, CY, 22 * (1 - fade), 0.85 * (1 - fade));
    const impact = t < 0.14 ? (1 - t / 0.14) : 0;
    return { impact, energy: 1 - fade, headX: CX, headY: CY, width: 16, maxWidth: 20, erode: fade, length: 48, head: pop };
  }
};


export { CELESTIAL_SWORD_BLUEPRINT, heavenlyThunderDragon, celestialSwordArray, dragonFlameCleave, dragonFlameCleavePro, singularityEclipse };
export default [dimensionalSlash, blackHole, nuclearPlume, hitBurst, ...FLAGSHIP_BODIES];
