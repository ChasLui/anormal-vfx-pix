/**
 * Detached & Impact White-Box Effect Bodies (Layer 3 — Indexed 0..6, ZERO hardcoded RGB!)
 * Every body writes strictly to `IndexSurface` (`lv 1..6`, `flowXY`, `light`) and returns
 * standard telemetry `{ impact, energy, headX, headY }`.
 * Wire ANY Palette, Element, or Trait onto them for instant real-time rendering & DSP audio!
 */
import { clamp, easeOutCubic, fbm2, lerp, smoothstep } from "../../core/math.js";
import {
  wasmBlackHoleAccretion,
  wasmDimensionalRift,
  wasmFbmRing,
  wasmNuclearMachRing,
  wasmNuclearPlumeBody
} from "../../core/wasm-pixel.js";
import { FLAGSHIP_BODIES, CELESTIAL_SWORD_BLUEPRINT, heavenlyThunderDragon, celestialSwordArray, dragonFlameCleave, dragonFlameCleavePro, singularityEclipse } from "./flagships.js";
import { EXTRA_BODIES, meteorStrike, iceShatter, magicCircle, tornadoVortex, holyPillar } from "./extra.js";

const outExpo = t => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * clamp(t)));
const inCubic = t => Math.pow(clamp(t), 3);

const INV_2_32 = 1 / 4294967296;
const BH_TILT = -0.36;
const BH_COS_T = Math.cos(-BH_TILT);
const BH_SIN_T = Math.sin(-BH_TILT);
const BH_SQUASH = 0.29;
const BH_INV_SQUASH = 1 / BH_SQUASH;
const BH_INV_Q2 = BH_INV_SQUASH * BH_INV_SQUASH;
const BH_ELL_A = BH_COS_T * BH_COS_T + BH_SIN_T * BH_SIN_T * BH_INV_Q2;
const BH_ELL_B2 = BH_COS_T * BH_SIN_T * (BH_INV_Q2 - 1);
const BH_INV_A = 1 / BH_ELL_A;

// Cached time-invariant polar geometry table for black_hole keyed by (w, h)
// Eliminates per-pixel atan2, sqrt, pow(rD,-1.45), pow(|v|/rS,0.75), flow divisions, and steady-state env/lens!
let _bhW = 0, _bhH = 0;
let _bhRS = null, _bhRD = null, _bhU = null, _bhV = null, _bhTh = null, _bhRPow = null, _bhPolar = null;
let _bhCosRd = null, _bhSinRd = null;
let _bhFlowX = null, _bhFlowY = null;
let _bhSteadyEnv = null, _bhSteadyInner = null, _bhSteadyLens = null, _bhSteadyDop = null;
let _bhGeomObj = null;
let _bhGrid = new Float64Array(2048);
const _BH_HS3 = Math.imul((5 + 51) | 0, 982451653);

// @section ensure_bh_geom | 预计算黑洞奇点时间无关极坐标与稳态包络场
function ensureBhGeom(w, h) {
  if (_bhW === w && _bhH === h) return;
  _bhW = w; _bhH = h;
  const n = w * h;
  _bhRS = new Float64Array(n);
  _bhRD = new Float64Array(n);
  _bhU = new Float64Array(n);
  _bhV = new Float64Array(n);
  _bhTh = new Float64Array(n);
  _bhRPow = new Float64Array(n);
  _bhPolar = new Float64Array(n);
  _bhCosRd = new Float64Array(n);
  _bhSinRd = new Float64Array(n);
  _bhFlowX = new Float32Array(n);
  _bhFlowY = new Float32Array(n);
  _bhSteadyEnv = new Float64Array(n);
  _bhSteadyInner = new Float64Array(n);
  _bhSteadyLens = new Float64Array(n);
  _bhSteadyDop = new Float64Array(n);

  const CX = w * 0.5, CY = h * 0.5;
  const maxOuterR = 46 * 1.05 + 1;
  const maxOuterR2 = maxOuterR * maxOuterR;
  const maxSphereR = 16 * 1.65 + 2 * 1.05 + 1;
  const maxSphereR2 = maxSphereR * maxSphereR;
  // Steady-state constants (0.50 <= t < 1.12: horizonR=15.5, diskScale=1.0, diskPower=1.0)
  const stOuterR = 46, stInnerR = 15.5 * 1.04, stInnerMin = stInnerR * 0.88;
  const stDiskSpan = Math.max(4, stOuterR - stInnerR);
  const stLensBase = 15.5 * 0.98, stLensOuter = 15.5 * 1.65 + 2, stLensSpan = Math.max(2, stLensOuter - stLensBase);
  const stDopDen = Math.max(12, stOuterR * 0.72);

  for (let y = 0; y < h; y++) {
    const dy = y - CY, dy2 = dy * dy;
    const dySinT = dy * BH_SIN_T, dyCosT = dy * BH_COS_T;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const dx = x - CX;
      const rS2 = dx * dx + dy2;
      const u = dx * BH_COS_T - dySinT;
      const v = dx * BH_SIN_T + dyCosT;
      const vD = v * BH_INV_SQUASH;
      const rD2 = u * u + vD * vD;
      const i = row + x;
      _bhU[i] = u;
      _bhV[i] = v;
      if (rD2 > maxOuterR2 && rS2 > maxSphereR2) {
        _bhRS[i] = 1e9;
        _bhRD[i] = 1e9;
        continue;
      }
      const rS = Math.sqrt(rS2);
      const rSafe = rS || 1;
      const rD = Math.sqrt(rD2);
      _bhRS[i] = rS;
      _bhRD[i] = rD;
      _bhTh[i] = Math.atan2(vD, u);
      _bhRPow[i] = Math.pow((rD > 8 ? rD : 8) / 14, -1.45);
      _bhPolar[i] = Math.pow((v < 0 ? -v : v) / rSafe, 0.75);
      _bhCosRd[i] = Math.cos(rD * 0.24);
      _bhSinRd[i] = Math.sin(rD * 0.24);
      _bhFlowX[i] = (-dy / rSafe) * 0.7 - (dx / rSafe) * 0.7;
      _bhFlowY[i] = (dx / rSafe) * 0.7 - (dy / rSafe) * 0.7;
      _bhSteadyDop[i] = clamp(-u / stDopDen, -1, 1);

      if (rD >= stInnerMin && rD <= stOuterR) {
        const rn = clamp((rD - stInnerR) / stDiskSpan);
        _bhSteadyEnv[i] = rn >= 1 ? 0 : Math.sin(clamp(rn * 1.15) * Math.PI) * Math.pow(1 - rn, 0.55);
        _bhSteadyInner[i] = rD < stInnerR + 5 ? (1 - (rD - stInnerR) / 5) * 0.42 : 0;
      }
      if (rS > stLensBase && rS < stLensOuter) {
        const bt = (rS - stLensBase) / stLensSpan;
        _bhSteadyLens[i] = Math.sin(clamp(bt) * Math.PI) * Math.pow(1 - bt, 0.65) * (0.35 + 0.65 * _bhPolar[i]);
      }
    }
  }
  _bhGeomObj = {
    rS: _bhRS, rD: _bhRD, u: _bhU, v: _bhV, th: _bhTh, rPow: _bhRPow, polar: _bhPolar,
    cosRd: _bhCosRd, sinRd: _bhSinRd, flowX: _bhFlowX, flowY: _bhFlowY,
    stEnv: _bhSteadyEnv, stInner: _bhSteadyInner, stLens: _bhSteadyLens, stDop: _bhSteadyDop
  };
}

// Precomputed 8 radial spike unit vectors for hit_burst
const HIT_SPIKE_COS = new Float64Array(8);
const HIT_SPIKE_SIN = new Float64Array(8);
for (let k = 0; k < 8; k++) {
  const a = (k / 8) * Math.PI * 2 + 0.22;
  HIT_SPIKE_COS[k] = Math.cos(a);
  HIT_SPIKE_SIN[k] = Math.sin(a);
}

// Reusable scratch buffers for nuclear_plume separable 3-octave FBM grid (zero per-frame alloc)
let _npGrid = new Float64Array(8192);
let _npXIdx0 = new Int32Array(256), _npXIdx1 = new Int32Array(256), _npXIdx2 = new Int32Array(256);
let _npXUx0 = new Float64Array(256), _npXUx1 = new Float64Array(256), _npXUx2 = new Float64Array(256);
let _npR0 = new Float64Array(64), _npR1 = new Float64Array(128), _npR2 = new Float64Array(256);
const _NP_HS3 = Math.imul((13 + 51) | 0, 982451653);

// @section fill_body_grid | 预计算二维晶格哈希表供核爆云团快速查表
function fillBodyGrid(buf, off, ix0, wG, iy0, hG, sd) {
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
      const { w: sw, h: sh, level, tint, zone, flowX, flowY, activeTint, activeZone } = surf;
      const wm1 = sw - 1, hm1 = sh - 1;
      surf._wroteFlow = true;
      const steps = 64;
      for (let i = 0; i <= steps; i++) {
        const f = i / steps;
        const u = lerp(tailU, headU, f);
        const ang = lerp(sl.a0, sl.a1, u);
        const lx = Math.cos(ang) * sl.rx, ly = Math.sin(ang) * sl.ry;
        const px0 = sl.cx + lx * cr - ly * sr, py0 = sl.cy + lx * sr + ly * cr;
        const dx = px0 - sl.cx, dy = py0 - sl.cy, dl = Math.sqrt(dx * dx + dy * dy) || 1;
        const nx = dx / dl, ny = dy / dl;
        const halfW = sl.w * 0.5 * (1 - 0.62 * tailU) * Math.pow(Math.sin(f * Math.PI), 0.65) * (0.65 + 0.5 * f);
        if (halfW < 0.6) continue;
        const samps = Math.max(3, Math.ceil(halfW * 2.2));
        const invSamps = 1 / samps;
        const canHot = f > 0.2 && tailU < 0.55;
        const hw48 = halfW * 0.48;
        for (let j = 0; j <= samps; j++) {
          const k = (j * invSamps) * 2 - 1;
          const distOut = (1 - k) * halfW;
          const lv = distOut <= 1.6 && canHot ? 6 : (distOut <= hw48 ? 5 : (k > -0.15 ? 4 : (k > -0.65 ? 3 : 2)));
          const xi = Math.round(px0 + nx * (k * halfW));
          const yi = Math.round(py0 + ny * (k * halfW));
          if (xi >= 1 && yi >= 1 && xi < wm1 && yi < hm1) {
            const idx = yi * sw + xi;
            if (lv > level[idx]) {
              level[idx] = lv;
              tint[idx] = activeTint;
              zone[idx] = activeZone;
              flowX[idx] = nx;
              flowY[idx] = ny;
            }
          }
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
        if (!wasmDimensionalRift(surf, CX, CY, halfLen, maxHalfW, closeU, ca, sa, age * 2.5)) {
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
    let horizonR = 0, diskScale = 0, diskPower = 0;
    if (t < 0.28) { const u = smoothstep(t / 0.28); horizonR = lerp(2, 10, u); diskScale = lerp(0.35, 0.78, u); diskPower = lerp(0.2, 0.65, u); }
    else if (t < 0.50) { const u = outExpo((t - 0.28) / 0.22); horizonR = lerp(10, 15.5, u); diskScale = lerp(0.78, 1.0, u); diskPower = lerp(0.65, 1.0, u); }
    else if (t < 1.12) { horizonR = 15.5; diskScale = 1.0; diskPower = 1.0; }
    else if (t < 1.24) { const u = inCubic((t - 1.12) / 0.12); horizonR = lerp(16, 0, u); diskScale = lerp(1.05, 0.05, u); diskPower = lerp(1.0, 0.25, u); }

    // @section draw:accretion | 绘制倾斜吸积盘、事件视界与引力透镜
    if (t < 1.24 && horizonR > 0.5) {
      const { w, h, level, tint, zone, flowX, flowY, activeTint, activeZone } = surf;
      ensureBhGeom(w, h);
      if (!wasmBlackHoleAccretion(surf, t, horizonR, diskScale, diskPower, BH_ELL_A, BH_ELL_B2, BH_INV_A, BH_SQUASH, BH_INV_Q2, _bhGeomObj)) {
      const isSteady = horizonR === 15.5 && diskScale === 1.0 && diskPower === 1.0;
      const outerR = 46 * diskScale, innerR = Math.max(horizonR * 1.04, 3.5), lensOuter = horizonR * 1.65 + 2 * diskScale;
      const outerR2 = outerR * outerR;
      const innerMin = innerR * 0.88;
      const hasLens = diskPower > 0.2;
      const lensBase = horizonR * 0.98;
      const sphereR = hasLens ? Math.max(horizonR, lensOuter) : horizonR;
      const sphereR2 = sphereR * sphereR;
      const maxDiskY = Math.sqrt(BH_ELL_A * outerR2 * BH_SQUASH * BH_SQUASH);
      const maxYExtent = Math.max(maxDiskY, sphereR) + 1;
      const y0 = Math.max(3, Math.floor(CY - maxYExtent)), y1 = Math.min(h - 4, Math.ceil(CY + maxYExtent));
      const xMinClamp = Math.max(3, Math.floor(CX - outerR - 3)), xMaxClamp = Math.min(w - 4, Math.ceil(CX + outerR + 3));
      const invDopDen = 1 / Math.max(12, outerR * 0.72);
      const invDiskSpan = 1 / Math.max(4, outerR - innerR);
      const invLensSpan = 1 / Math.max(2, lensOuter - lensBase);
      const t09 = t * 0.9;
      const t18 = 18 * t;
      const aOuterR2 = BH_ELL_A * outerR2;

      // Precompute compact 3-octave FBM lattice hash grids over the tiny disk domain [-1.7..5.6] x [-1.7+t09..1.7+t09]
      const fxMin = -1.75, fxMax = 1.75 + outerR * 0.08 + 0.1;
      const fyMin = -1.75 + t09, fyMax = 1.75 + t09;
      const gx0 = Math.floor(fxMin), gw0 = Math.floor(fxMax) - gx0 + 2;
      const gy0 = Math.floor(fyMin), gh0 = Math.floor(fyMax) - gy0 + 2;
      const gx1 = Math.floor(fxMin * 2.03), gw1 = Math.floor(fxMax * 2.03) - gx1 + 2;
      const gy1 = Math.floor(fyMin * 2.03), gh1 = Math.floor(fyMax * 2.03) - gy1 + 2;
      const gx2 = Math.floor((fxMin * 2.03) * 2.03), gw2 = Math.floor((fxMax * 2.03) * 2.03) - gx2 + 2;
      const gy2 = Math.floor((fyMin * 2.03) * 2.03), gh2 = Math.floor((fyMax * 2.03) * 2.03) - gy2 + 2;
      const o0 = 0, o1 = gw0 * gh0, o2 = o1 + gw1 * gh1, totG = o2 + gw2 * gh2;
      if (_bhGrid.length < totG) _bhGrid = new Float64Array(totG);
      const g = _bhGrid;
      fillBodyGrid(g, o0, gx0, gw0, gy0, gh0, 5);
      fillBodyGrid(g, o1, gx1, gw1, gy1, gh1, 22);
      fillBodyGrid(g, o2, gx2, gw2, gy2, gh2, 39);

      const gRS = _bhRS, gRD = _bhRD, gU = _bhU, gV = _bhV, gTh = _bhTh, gRPow = _bhRPow, gPolar = _bhPolar;
      const gCosRd = _bhCosRd, gSinRd = _bhSinRd;
      const gFlowX = _bhFlowX, gFlowY = _bhFlowY;
      const stEnv = _bhSteadyEnv, stInner = _bhSteadyInner, stLens = _bhSteadyLens, stDop = _bhSteadyDop;
      const invNorm4 = 1 / 0.9375;
      surf._wroteFlow = true;

      for (let y = y0; y <= y1; y++) {
        const dy = y - CY;
        const dy2 = dy * dy;
        const discD = aOuterR2 - BH_INV_Q2 * dy2;
        const discS = sphereR2 - dy2;
        if (discD < 0 && discS < 0) continue;

        let rx0 = xMaxClamp + 1, rx1 = xMinClamp - 1;
        if (discD >= 0) {
          const halfW = Math.sqrt(discD) * BH_INV_A;
          const midX = CX - BH_ELL_B2 * dy * BH_INV_A;
          const dl = Math.floor(midX - halfW) - 1;
          const dr = Math.ceil(midX + halfW) + 1;
          if (dl < rx0) rx0 = dl;
          if (dr > rx1) rx1 = dr;
        }
        if (discS >= 0) {
          const halfS = Math.sqrt(discS);
          const sl = Math.floor(CX - halfS) - 1;
          const sr = Math.ceil(CX + halfS) + 1;
          if (sl < rx0) rx0 = sl;
          if (sr > rx1) rx1 = sr;
        }
        if (rx0 < xMinClamp) rx0 = xMinClamp;
        if (rx1 > xMaxClamp) rx1 = xMaxClamp;
        if (rx0 > rx1) continue;

        const row = y * w;
        for (let x = rx0; x <= rx1; x++) {
          const idx = row + x;
          const rS = gRS[idx];
          const v = gV[idx];
          const inHorizon = rS < horizonR;

          // Back half of event horizon completely occludes disk & lens: emit lv=1 immediately!
          if (inHorizon && v < 0) {
            if (1 > level[idx]) {
              level[idx] = 1;
              tint[idx] = activeTint;
              zone[idx] = activeZone;
              flowX[idx] = gFlowX[idx];
              flowY[idx] = gFlowY[idx];
            }
            continue;
          }

          const rD = gRD[idx];
          const inDisk = rD >= innerMin && rD <= outerR;
          const inLens = hasLens && !inHorizon && rS > lensBase && rS < lensOuter;
          if (!inDisk && !inHorizon && !inLens) continue;

          let lensVal = 0;
          let minDiskThresh = v >= 0 && inHorizon ? 0.16 : 0.15;

          if (v < 0 && inLens) {
            if (isSteady) {
              lensVal = stLens[idx];
            } else {
              const bt = (rS - lensBase) * invLensSpan;
              if (bt > 0 && bt < 1) {
                lensVal = Math.sin(bt * Math.PI) * Math.pow(1 - bt, 0.65) * (0.35 + 0.65 * gPolar[idx]) * diskPower;
              }
            }
            if (lensVal > minDiskThresh) minDiskThresh = lensVal;
          }

          let diskVal = 0;
          let lv = 0;
          if (inDisk) {
            let envPower, innerAdd;
            if (isSteady) {
              envPower = stEnv[idx];
              innerAdd = stInner[idx];
            } else {
              const rn = clamp((rD - innerR) * invDiskSpan);
              const env = rn >= 1 ? 0 : Math.sin(clamp(rn * 1.15) * Math.PI) * Math.pow(1 - rn, 0.55);
              innerAdd = rD < innerR + 5 ? (1 - (rD - innerR) * 0.2) * 0.42 * diskPower : 0;
              envPower = env * diskPower;
            }
            if (envPower * 1.2 + innerAdd > minDiskThresh) {
              const ph = gTh[idx] + t18 * gRPow[idx];
              const cp = Math.cos(ph), sp = Math.sin(ph);
              const sin3 = (3 - 4 * sp * sp) * sp;
              const cos3 = (4 * cp * cp - 3) * cp;
              const spiral = ((sin3 * gCosRd[idx] + cos3 * gSinRd[idx]) * 0.5 + 0.5) * 0.55 + 0.45;
              const es = envPower * spiral;
              if (es * 1.2 + innerAdd > minDiskThresh) {
                const fx = cp * 1.7 + rD * 0.08;
                const fy = sp * 1.7 + t09;

                // Octaves 0..2 from precomputed 710-float lattice grid
                let ix = Math.floor(fx), iy = Math.floor(fy), dfx = fx - ix, dfy = fy - iy;
                let ux = dfx * dfx * (3 - 2 * dfx), uy = dfy * dfy * (3 - 2 * dfy);
                let p = o0 + (iy - gy0) * gw0 + (ix - gx0);
                let ab = g[p] + (g[p + 1] - g[p]) * ux, cd = g[p + gw0] + (g[p + gw0 + 1] - g[p + gw0]) * ux;
                let sum3 = 0.5 * (ab + (cd - ab) * uy);

                const fx1 = fx * 2.03, fy1 = fy * 2.03;
                ix = Math.floor(fx1); iy = Math.floor(fy1); dfx = fx1 - ix; dfy = fy1 - iy;
                ux = dfx * dfx * (3 - 2 * dfx); uy = dfy * dfy * (3 - 2 * dfy);
                p = o1 + (iy - gy1) * gw1 + (ix - gx1);
                ab = g[p] + (g[p + 1] - g[p]) * ux; cd = g[p + gw1] + (g[p + gw1 + 1] - g[p + gw1]) * ux;
                sum3 += 0.25 * (ab + (cd - ab) * uy);

                const fx2 = fx1 * 2.03, fy2 = fy1 * 2.03;
                ix = Math.floor(fx2); iy = Math.floor(fy2); dfx = fx2 - ix; dfy = fy2 - iy;
                ux = dfx * dfx * (3 - 2 * dfx); uy = dfy * dfy * (3 - 2 * dfy);
                p = o2 + (iy - gy2) * gw2 + (ix - gx2);
                ab = g[p] + (g[p + 1] - g[p]) * ux; cd = g[p + gw2] + (g[p + gw2 + 1] - g[p + gw2]) * ux;
                sum3 += 0.125 * (ab + (cd - ab) * uy);

                // Progressive octave 3 short-circuit: exact bucket determination when oct3 cannot cross a boundary
                const dvLo = es * (0.7 + 0.5 * (sum3 * invNorm4)) + innerAdd;
                const dvHi = es * (0.7 + 0.5 * ((sum3 + 0.0625) * invNorm4)) + innerAdd;
                let resolved = false;
                if (dvHi <= minDiskThresh - 1e-9) {
                  diskVal = dvLo;
                  resolved = true;
                } else if (v >= 0 && dvLo > 0.16 + 1e-9) {
                  const doppler = isSteady ? stDop[idx] : clamp(-gU[idx] * invDopDen, -1, 1);
                  const dopT = doppler * 0.28;
                  const hLo = clamp(dvLo * 0.95 + dopT);
                  const hHi = clamp(dvHi * 0.95 + dopT);
                  const lvLo = hLo > 0.85 + 1e-9 ? 6 : (hLo > 0.65 + 1e-9 ? 5 : (hLo > 0.46 + 1e-9 ? 4 : (hLo > 0.30 + 1e-9 ? 3 : 2)));
                  const lvHi = hHi > 0.85 - 1e-9 ? 6 : (hHi > 0.65 - 1e-9 ? 5 : (hHi > 0.46 - 1e-9 ? 4 : (hHi > 0.30 - 1e-9 ? 3 : 2)));
                  if (lvLo === lvHi) { lv = lvLo; resolved = true; }
                } else if (v < 0 && dvLo > minDiskThresh + 1e-9) {
                  const doppler = isSteady ? stDop[idx] : clamp(-gU[idx] * invDopDen, -1, 1);
                  const dopT = doppler * 0.24;
                  const hLo = clamp(dvLo * 0.92 + dopT);
                  const hHi = clamp(dvHi * 0.92 + dopT);
                  const lvLo = hLo > 0.86 + 1e-9 ? 6 : (hLo > 0.66 + 1e-9 ? 5 : (hLo > 0.46 + 1e-9 ? 4 : (hLo > 0.30 + 1e-9 ? 3 : 2)));
                  const lvHi = hHi > 0.86 - 1e-9 ? 6 : (hHi > 0.66 - 1e-9 ? 5 : (hHi > 0.46 - 1e-9 ? 4 : (hHi > 0.30 - 1e-9 ? 3 : 2)));
                  if (lvLo === lvHi) { lv = lvLo; resolved = true; }
                }

                if (!resolved) {
                  const fx3 = fx2 * 2.03, fy3 = fy2 * 2.03;
                  ix = Math.floor(fx3); iy = Math.floor(fy3); dfx = fx3 - ix; dfy = fy3 - iy;
                  ux = dfx * dfx * (3 - 2 * dfx); uy = dfy * dfy * (3 - 2 * dfy);
                  const hx0 = Math.imul(ix | 0, 374761393), hx1 = (hx0 + 374761393) | 0;
                  const hy0 = (Math.imul(iy | 0, 668265263) + _BH_HS3) | 0, hy1 = (hy0 + 668265263) | 0;
                  let h0 = (hx0 + hy0) | 0; h0 = Math.imul(h0 ^ (h0 >>> 13), 1274126177); const a3 = ((h0 ^ (h0 >>> 16)) >>> 0) * INV_2_32;
                  h0 = (hx1 + hy0) | 0; h0 = Math.imul(h0 ^ (h0 >>> 13), 1274126177); const b3 = ((h0 ^ (h0 >>> 16)) >>> 0) * INV_2_32;
                  h0 = (hx0 + hy1) | 0; h0 = Math.imul(h0 ^ (h0 >>> 13), 1274126177); const c3 = ((h0 ^ (h0 >>> 16)) >>> 0) * INV_2_32;
                  h0 = (hx1 + hy1) | 0; h0 = Math.imul(h0 ^ (h0 >>> 13), 1274126177); const d3 = ((h0 ^ (h0 >>> 16)) >>> 0) * INV_2_32;
                  ab = a3 + (b3 - a3) * ux; cd = c3 + (d3 - c3) * ux;
                  const n = (sum3 + 0.0625 * (ab + (cd - ab) * uy)) * invNorm4;
                  diskVal = es * (0.7 + 0.5 * n) + innerAdd;
                }
              }
            }
          }

          if (lv === 0) {
            if (v >= 0 && diskVal > 0.16) {
              const doppler = isSteady ? stDop[idx] : clamp(-gU[idx] * invDopDen, -1, 1);
              const h = clamp(diskVal * 0.95 + doppler * 0.28);
              lv = h > 0.85 ? 6 : (h > 0.65 ? 5 : (h > 0.46 ? 4 : (h > 0.30 ? 3 : 2)));
            } else if (inHorizon) {
              lv = 1;
            } else {
              if (v >= 0 && inLens) {
                if (isSteady) {
                  lensVal = stLens[idx];
                } else {
                  const bt = (rS - lensBase) * invLensSpan;
                  if (bt > 0 && bt < 1) {
                    lensVal = Math.sin(bt * Math.PI) * Math.pow(1 - bt, 0.65) * (0.35 + 0.65 * gPolar[idx]) * diskPower;
                  }
                }
              }
              const comb = diskVal > lensVal ? diskVal : lensVal;
              if (comb > 0.15) {
                const doppler = isSteady ? stDop[idx] : clamp(-gU[idx] * invDopDen, -1, 1);
                const h = clamp(comb * 0.92 + doppler * 0.24);
                lv = h > 0.86 ? 6 : (h > 0.66 ? 5 : (h > 0.46 ? 4 : (h > 0.30 ? 3 : 2)));
              }
            }
          }
          if (lv > 0 && lv > level[idx]) {
            level[idx] = lv;
            tint[idx] = activeTint;
            zone[idx] = activeZone;
            flowX[idx] = gFlowX[idx];
            flowY[idx] = gFlowY[idx];
          }
        }
      }
      }
      surf.addLight(CX - 16 * diskScale, CY + 5 * diskScale, 20 * diskScale, 0.65 * diskPower);
    // @section draw:collapse_ring | 绘制终末奇点坍缩爆裂冲击环
    } else if (t >= 1.24 && t < 1.56) {
      const age = t - 1.24, u = age / 0.32;
      const rad = lerp(4, 50, easeOutCubic(u)), halfT = Math.max(0.8, lerp(2.8, 0.7, u));
      const lvRing = u < 0.28 ? 6 : (u < 0.6 ? 5 : 4);
      const u2 = u * 2, thU = (u - 0.32) * 1.25;
      const needFbm = u > 0.32;
      if (!wasmFbmRing(surf, CX, CY, rad, halfT, lvRing, 0.15, u2, thU, 7, needFbm)) {
      const rMin = rad - halfT - 0.5, rMin2 = rMin > 0 ? rMin * rMin : 0;
      const rMax = rad + halfT + 0.5, rMax2 = rMax * rMax;
      const y0 = Math.max(3, Math.floor(CY - rMax)), y1 = Math.min(surf.h - 4, Math.ceil(CY + rMax));
      const xMinClamp = Math.max(3, Math.floor(CX - rMax)), xMaxClamp = Math.min(surf.w - 4, Math.ceil(CX + rMax));
      const { w, level, tint, zone, flowX, flowY, activeTint, activeZone } = surf;
      surf._wroteFlow = true;
      for (let y = y0; y <= y1; y++) {
        const dy = y - CY, dy2 = dy * dy;
        const outRem = rMax2 - dy2;
        if (outRem < 0) continue;
        const outSpan = Math.sqrt(outRem);
        const rx0 = Math.max(xMinClamp, Math.floor(CX - outSpan));
        const rx1 = Math.min(xMaxClamp, Math.ceil(CX + outSpan));
        const inRem = rMin2 - dy2;
        const hasHole = inRem > 0;
        const inSpan = hasHole ? Math.sqrt(inRem) : 0;
        const holeL = hasHole ? Math.ceil(CX - inSpan) : rx1 + 1;
        const holeR = hasHole ? Math.floor(CX + inSpan) : rx0 - 1;
        const row = y * w;
        const y015 = y * 0.15;
        for (let x = rx0; x <= rx1; x++) {
          if (x > holeL && x < holeR) { x = holeR - 1; continue; }
          const dx = x - CX, d2 = dx * dx + dy2;
          if (d2 < rMin2 || d2 > rMax2) continue;
          const d = Math.sqrt(d2) || 1;
          if (Math.abs(d - rad) <= halfT) {
            if (needFbm && fbm2(x * 0.15 + u2, y015, 7) < thU) continue;
            const idx = row + x;
            if (lvRing > level[idx]) {
              level[idx] = lvRing;
              tint[idx] = activeTint;
              zone[idx] = activeZone;
              flowX[idx] = dx / d;
              flowY[idx] = dy / d;
            }
          }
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
      const age = t - 0.18;
      if (age < 0.18) impact = 1 - age / 0.18;
      const { w, level, tint, zone, flowX, flowY, activeTint, activeZone } = surf;
      if (age < 0.48) {
        const ru = age / 0.48, rx = lerp(10, 56, easeOutCubic(ru)), ry = rx * 0.24, th = lerp(4.2, 1.0, ru);
        const lvMach = ru < 0.25 ? 6 : (ru < 0.55 ? 5 : 3);
        const ru3 = ru * 3, thRu = (ru - 0.35) * 1.3;
        const needFbm = ru > 0.35;
        if (!wasmNuclearMachRing(surf, CX, GND, rx, ry, th, lvMach, ru3, thRu, needFbm)) {
        const thNorm = th / rx;
        const dMin = 1 - thNorm - 1e-6, dMin2 = dMin > 0 ? dMin * dMin : 0;
        const dMax = 1 + thNorm + 1e-6, dMax2 = dMax * dMax;
        const invRx = 1 / rx, invRy = 1 / ry;
        const y0 = Math.max(3, Math.floor(GND - ry - th)), y1 = Math.min(surf.h - 4, Math.ceil(GND + ry + th));
        const xMinClamp = Math.max(3, Math.floor(CX - rx - th)), xMaxClamp = Math.min(w - 4, Math.ceil(CX + rx + th));
        surf._wroteFlow = true;
        for (let y = y0; y <= y1; y++) {
          const ny = (y - GND) * invRy, ny2 = ny * ny;
          if (ny2 > dMax2) continue;
          const outSpan = Math.sqrt(dMax2 - ny2) * rx;
          const rx0 = Math.max(xMinClamp, Math.floor(CX - outSpan));
          const rx1 = Math.min(xMaxClamp, Math.ceil(CX + outSpan));
          const inRem = dMin2 - ny2;
          const hasHole = inRem > 0;
          const inSpan = hasHole ? Math.sqrt(inRem) * rx : 0;
          const holeL = hasHole ? Math.ceil(CX - inSpan) : rx1 + 1;
          const holeR = hasHole ? Math.floor(CX + inSpan) : rx0 - 1;
          const row = y * w;
          const y014 = y * 0.14;
          for (let x = rx0; x <= rx1; x++) {
            if (x > holeL && x < holeR) { x = holeR - 1; continue; }
            const nx = (x - CX) * invRx;
            const d2 = nx * nx + ny2;
            if (d2 < dMin2 || d2 > dMax2) continue;
            const d = Math.sqrt(d2);
            if (Math.abs(d - 1) * rx <= th) {
              if (needFbm && fbm2(x * 0.14 + ru3, y014, 11) < thRu) continue;
              const idx = row + x;
              if (lvMach > level[idx]) {
                level[idx] = lvMach;
                tint[idx] = activeTint;
                zone[idx] = activeZone;
                flowX[idx] = nx;
                flowY[idx] = -0.2;
              }
            }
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
      if (!wasmNuclearPlumeBody(surf, CX, GND, t, riseU, fadeU, cool, capY, capW, stemW)) {
      // Unrolled 7 metaball lobes (symmetric pairs around CX)
      const lx0 = CX, ly0 = capY - 6, lr0 = capW * 0.54, k0 = lr0 * lr0 * 1.15;
      const off1 = capW * 0.52, ly1 = capY + 2, lr1 = capW * 0.44, k1 = lr1 * lr1;
      const off3 = capW * 0.26, ly3 = capY - 12, lr3 = capW * 0.45, k3 = lr3 * lr3 * 1.05;
      const baseOff = lerp(11, 24, riseU), baseR = 11 * (1 - fadeU * 0.4), k56 = baseR * baseR * 0.85;
      const ly5 = GND - 3;
      const lx1 = CX - off1, lx2 = CX + off1;
      const lx3 = CX - off3, lx4 = CX + off3;
      const lx5 = CX - baseOff, lx6 = CX + baseOff;
      const yMin = Math.max(3, Math.floor(capY - capW * 0.9 - 4)), yMax = Math.min(surf.h - 4, Math.ceil(GND + 6));
      const xMin = Math.max(3, Math.floor(CX - capW - 12)), xMax = Math.min(w - 4, Math.ceil(CX + capW + 12));
      const fadeTerm = fadeU * 0.95;
      const minFVal = (0.72 + fadeTerm) / 1.26;
      const stemSpan = Math.max(1, GND - capY);
      const invCoreDenX = 1 / Math.max(8, capW * 0.75), coreDenY = Math.max(8, capW * 0.45);
      const stemHalf55 = stemW * 0.55;
      const coolTerm = cool * 0.68;
      const t28 = t * 2.8;
      surf._wroteFlow = true;

      // Precompute 3-octave separable lattice hash tables for fbm2(x*0.11, y*0.11 + t28, 13)
      if (w > _npXIdx0.length) {
        _npXIdx0 = new Int32Array(w); _npXIdx1 = new Int32Array(w); _npXIdx2 = new Int32Array(w);
        _npXUx0 = new Float64Array(w); _npXUx1 = new Float64Array(w); _npXUx2 = new Float64Array(w);
      }
      const x011Min = xMin * 0.11, x011Max = xMax * 0.11;
      const y011Min = yMin * 0.11 + t28, y011Max = yMax * 0.11 + t28;
      const gx0 = Math.floor(x011Min), gw0 = Math.floor(x011Max) - gx0 + 2;
      const gy0 = Math.floor(y011Min), gh0 = Math.floor(y011Max) - gy0 + 2;
      const gx1 = Math.floor(x011Min * 2.03), gw1 = Math.floor(x011Max * 2.03) - gx1 + 2;
      const gy1 = Math.floor(y011Min * 2.03), gh1 = Math.floor(y011Max * 2.03) - gy1 + 2;
      const gx2 = Math.floor((x011Min * 2.03) * 2.03), gw2 = Math.floor((x011Max * 2.03) * 2.03) - gx2 + 2;
      const gy2 = Math.floor((y011Min * 2.03) * 2.03), gh2 = Math.floor((y011Max * 2.03) * 2.03) - gy2 + 2;
      const o0 = 0, o1 = gw0 * gh0, o2 = o1 + gw1 * gh1, totG = o2 + gw2 * gh2;
      if (_npGrid.length < totG) _npGrid = new Float64Array(totG);
      if (_npR0.length < gw0) _npR0 = new Float64Array(gw0);
      if (_npR1.length < gw1) _npR1 = new Float64Array(gw1);
      if (_npR2.length < gw2) _npR2 = new Float64Array(gw2);
      const g = _npGrid;
      fillBodyGrid(g, o0, gx0, gw0, gy0, gh0, 13);
      fillBodyGrid(g, o1, gx1, gw1, gy1, gh1, 30);
      fillBodyGrid(g, o2, gx2, gw2, gy2, gh2, 47);

      const xIdx0 = _npXIdx0, xIdx1 = _npXIdx1, xIdx2 = _npXIdx2;
      const xUx0 = _npXUx0, xUx1 = _npXUx1, xUx2 = _npXUx2;
      for (let x = xMin; x <= xMax; x++) {
        const s0 = x * 0.11;
        let ix = Math.floor(s0), fx = s0 - ix;
        xIdx0[x] = ix - gx0; xUx0[x] = fx * fx * (3 - 2 * fx);
        const s1 = s0 * 2.03;
        ix = Math.floor(s1); fx = s1 - ix;
        xIdx1[x] = ix - gx1; xUx1[x] = fx * fx * (3 - 2 * fx);
        const s2 = s1 * 2.03;
        ix = Math.floor(s2); fx = s2 - ix;
        xIdx2[x] = ix - gx2; xUx2[x] = fx * fx * (3 - 2 * fx);
      }

      const r0 = _npR0, r1 = _npR1, r2 = _npR2;
      const invNorm4 = 1 / 0.9375;
      const maxLobeOff = Math.max(off1, off3, baseOff);
      const isSym = CX === (CX | 0) && xMin <= CX && xMax >= CX;
      const cxInt = CX | 0;
      const maxD = isSym ? Math.max(cxInt - xMin, xMax - cxInt) : 0;

      for (let y = yMin; y <= yMax; y++) {
        const dy0 = (y - ly0) * (y - ly0) + 18;
        const dy1 = (y - ly1) * (y - ly1) + 18;
        const dy3 = (y - ly3) * (y - ly3) + 18;
        const dy5 = (y - ly5) * (y - ly5) + 18;
        const inStemY = y >= capY && y <= GND;
        // Exact row-level upper bound on metaball field before collapsing noise rows
        const maxRowF = k0 / dy0 + (2 * k1) / dy1 + (2 * k3) / dy3 + (2 * k56) / dy5;
        if (!inStemY && maxRowF < minFVal) continue;

        const sy = inStemY ? (y - capY) / stemSpan : 0;
        const invStemWRow = inStemY ? 1 / Math.max(1, stemW * (0.85 + 0.45 * sy * sy)) : 0;
        const aboveCap = y > capY;
        const flowCap = y < capY + 8;
        const nyCore = (y - (capY + 4)) / coreDenY;
        const nyCore2 = nyCore * nyCore;
        const y011 = y * 0.11 + t28;
        const row = y * w;

        // Collapse vertical interpolation for octaves 0, 1, 2 once per active row
        let iy = Math.floor(y011), fy = y011 - iy, uy = fy * fy * (3 - 2 * fy);
        let ga = o0 + (iy - gy0) * gw0, gb = ga + gw0;
        for (let k = 0; k < gw0; k++) r0[k] = g[ga + k] + (g[gb + k] - g[ga + k]) * uy;

        const y1 = y011 * 2.03;
        iy = Math.floor(y1); fy = y1 - iy; uy = fy * fy * (3 - 2 * fy);
        ga = o1 + (iy - gy1) * gw1; gb = ga + gw1;
        for (let k = 0; k < gw1; k++) r1[k] = g[ga + k] + (g[gb + k] - g[ga + k]) * uy;

        const y2 = y1 * 2.03;
        iy = Math.floor(y2); fy = y2 - iy; uy = fy * fy * (3 - 2 * fy);
        ga = o2 + (iy - gy2) * gw2; gb = ga + gw2;
        for (let k = 0; k < gw2; k++) r2[k] = g[ga + k] + (g[gb + k] - g[ga + k]) * uy;

        const y3 = y2 * 2.03;
        const iy3 = Math.floor(y3), fy3 = y3 - iy3, uy3 = fy3 * fy3 * (3 - 2 * fy3);
        const hy0_3 = (Math.imul(iy3 | 0, 668265263) + _NP_HS3) | 0;
        const hy1_3 = (hy0_3 + 668265263) | 0;

        if (isSym) {
          // Symmetric center-outward pairing: compute 7 metaball divisions + nearCore ONCE for both CX-d and CX+d!
          for (let d = 0; d <= maxD; d++) {
            const dm1 = d - off1, dp1 = d + off1;
            const dm3 = d - off3, dp3 = d + off3;
            const dm5 = d - baseOff, dp5 = d + baseOff;
            let fVal =
              k0 / (d * d + dy0) +
              (k1 / (dm1 * dm1 + dy1) + k1 / (dp1 * dp1 + dy1)) +
              (k3 / (dm3 * dm3 + dy3) + k3 / (dp3 * dp3 + dy3)) +
              (k56 / (dm5 * dm5 + dy5) + k56 / (dp5 * dp5 + dy5));
            let inStem = false;
            if (inStemY) {
              const dxS = d * invStemWRow;
              if (dxS < 1.35) {
                inStem = true;
                const sv = (1.35 - dxS) * 1.15;
                if (sv > fVal) fVal = sv;
              }
            }
            if (fVal < minFVal) {
              if (d > maxLobeOff && !inStem) break; // strictly decreasing past outermost lobe center!
              continue;
            }
            const nxCore = d * invCoreDenX;
            const nearCore = Math.sqrt(nxCore * nxCore + nyCore2);
            const stemBoost = aboveCap && d < stemHalf55 ? 0.55 : 0;
            const baseHeatMul = 1.15 - nearCore * 0.65 + stemBoost;

            // Evaluate xR = CX + d, then xL = CX - d (when d > 0)
            for (let side = 0; side < (d === 0 ? 1 : 2); side++) {
              const x = side === 0 ? cxInt + d : cxInt - d;
              if (x < xMin || x > xMax) continue;

              const k0i = xIdx0[x], k1i = xIdx1[x], k2i = xIdx2[x];
              const sum3 =
                0.5 * (r0[k0i] + (r0[k0i + 1] - r0[k0i]) * xUx0[x]) +
                0.25 * (r1[k1i] + (r1[k1i + 1] - r1[k1i]) * xUx1[x]) +
                0.125 * (r2[k2i] + (r2[k2i + 1] - r2[k2i]) * xUx2[x]);

              const nLo = sum3 * invNorm4;
              const nHi = (sum3 + 0.0625) * invNorm4;
              if (fVal * (0.7 + 0.56 * nHi) - fadeTerm < 0.72 - 1e-9) continue;

              let lv = 0;
              if (fVal * (0.7 + 0.56 * nLo) - fadeTerm >= 0.72 + 1e-9) {
                const hLo = clamp(baseHeatMul * (0.65 + 0.55 * nLo) - coolTerm);
                const hHi = clamp(baseHeatMul * (0.65 + 0.55 * nHi) - coolTerm);
                const lvLo = hLo > 0.84 + 1e-9 ? 6 : (hLo > 0.64 + 1e-9 ? 5 : (hLo > 0.46 + 1e-9 ? 4 : (hLo > 0.30 + 1e-9 ? 3 : (hLo > 0.16 + 1e-9 ? 2 : 1))));
                const lvHi = hHi > 0.84 - 1e-9 ? 6 : (hHi > 0.64 - 1e-9 ? 5 : (hHi > 0.46 - 1e-9 ? 4 : (hHi > 0.30 - 1e-9 ? 3 : (hHi > 0.16 - 1e-9 ? 2 : 1))));
                if (lvLo === lvHi) lv = lvLo;
              }
              if (lv === 0) {
                const x3 = x * 0.11 * 8.365427;
                const ix3 = Math.floor(x3), fx3 = x3 - ix3, ux3 = fx3 * fx3 * (3 - 2 * fx3);
                const hx0 = Math.imul(ix3 | 0, 374761393), hx1 = (hx0 + 374761393) | 0;
                let h0 = (hx0 + hy0_3) | 0; h0 = Math.imul(h0 ^ (h0 >>> 13), 1274126177); const a3 = ((h0 ^ (h0 >>> 16)) >>> 0) * INV_2_32;
                h0 = (hx1 + hy0_3) | 0; h0 = Math.imul(h0 ^ (h0 >>> 13), 1274126177); const b3 = ((h0 ^ (h0 >>> 16)) >>> 0) * INV_2_32;
                h0 = (hx0 + hy1_3) | 0; h0 = Math.imul(h0 ^ (h0 >>> 13), 1274126177); const c3 = ((h0 ^ (h0 >>> 16)) >>> 0) * INV_2_32;
                h0 = (hx1 + hy1_3) | 0; h0 = Math.imul(h0 ^ (h0 >>> 13), 1274126177); const d3 = ((h0 ^ (h0 >>> 16)) >>> 0) * INV_2_32;
                const ab3 = a3 + (b3 - a3) * ux3, cd3 = c3 + (d3 - c3) * ux3;
                const n = (sum3 + 0.0625 * (ab3 + (cd3 - ab3) * uy3)) * invNorm4;
                if (fVal * (0.7 + 0.56 * n) - fadeTerm < 0.72) continue;
                const heat = clamp(baseHeatMul * (0.65 + 0.55 * n) - coolTerm);
                lv = heat > 0.84 ? 6 : (heat > 0.64 ? 5 : (heat > 0.46 ? 4 : (heat > 0.30 ? 3 : (heat > 0.16 ? 2 : 1))));
              }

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
        } else {
          for (let x = xMin; x <= xMax; x++) {
            const dx0 = x - lx0, dx1 = x - lx1, dx2 = x - lx2;
            const dx3 = x - lx3, dx4 = x - lx4, dx5 = x - lx5, dx6 = x - lx6;
            let fVal =
              k0 / (dx0 * dx0 + dy0) +
              k1 / (dx1 * dx1 + dy1) +
              k1 / (dx2 * dx2 + dy1) +
              k3 / (dx3 * dx3 + dy3) +
              k3 / (dx4 * dx4 + dy3) +
              k56 / (dx5 * dx5 + dy5) +
              k56 / (dx6 * dx6 + dy5);
            const adx0 = dx0 < 0 ? -dx0 : dx0;
            if (inStemY) {
              const dxS = adx0 * invStemWRow;
              if (dxS < 1.35) {
                const sv = (1.35 - dxS) * 1.15;
                if (sv > fVal) fVal = sv;
              }
            }
            if (fVal < minFVal) continue;

            const k0i = xIdx0[x], k1i = xIdx1[x], k2i = xIdx2[x];
            const sum3 =
              0.5 * (r0[k0i] + (r0[k0i + 1] - r0[k0i]) * xUx0[x]) +
              0.25 * (r1[k1i] + (r1[k1i + 1] - r1[k1i]) * xUx1[x]) +
              0.125 * (r2[k2i] + (r2[k2i + 1] - r2[k2i]) * xUx2[x]);

            const nLo = sum3 * invNorm4;
            const nHi = (sum3 + 0.0625) * invNorm4;
            if (fVal * (0.7 + 0.56 * nHi) - fadeTerm < 0.72 - 1e-9) continue;

            const nxCore = dx0 * invCoreDenX;
            const nearCore = Math.sqrt(nxCore * nxCore + nyCore2);
            const stemBoost = aboveCap && adx0 < stemHalf55 ? 0.55 : 0;
            const baseHeatMul = 1.15 - nearCore * 0.65 + stemBoost;

            let lv = 0;
            if (fVal * (0.7 + 0.56 * nLo) - fadeTerm >= 0.72 + 1e-9) {
              const hLo = clamp(baseHeatMul * (0.65 + 0.55 * nLo) - coolTerm);
              const hHi = clamp(baseHeatMul * (0.65 + 0.55 * nHi) - coolTerm);
              const lvLo = hLo > 0.84 + 1e-9 ? 6 : (hLo > 0.64 + 1e-9 ? 5 : (hLo > 0.46 + 1e-9 ? 4 : (hLo > 0.30 + 1e-9 ? 3 : (hLo > 0.16 + 1e-9 ? 2 : 1))));
              const lvHi = hHi > 0.84 - 1e-9 ? 6 : (hHi > 0.64 - 1e-9 ? 5 : (hHi > 0.46 - 1e-9 ? 4 : (hHi > 0.30 - 1e-9 ? 3 : (hHi > 0.16 - 1e-9 ? 2 : 1))));
              if (lvLo === lvHi) lv = lvLo;
            }
            if (lv === 0) {
              const x3 = x * 0.11 * 8.365427;
              const ix3 = Math.floor(x3), fx3 = x3 - ix3, ux3 = fx3 * fx3 * (3 - 2 * fx3);
              const hx0 = Math.imul(ix3 | 0, 374761393), hx1 = (hx0 + 374761393) | 0;
              let h0 = (hx0 + hy0_3) | 0; h0 = Math.imul(h0 ^ (h0 >>> 13), 1274126177); const a3 = ((h0 ^ (h0 >>> 16)) >>> 0) * INV_2_32;
              h0 = (hx1 + hy0_3) | 0; h0 = Math.imul(h0 ^ (h0 >>> 13), 1274126177); const b3 = ((h0 ^ (h0 >>> 16)) >>> 0) * INV_2_32;
              h0 = (hx0 + hy1_3) | 0; h0 = Math.imul(h0 ^ (h0 >>> 13), 1274126177); const c3 = ((h0 ^ (h0 >>> 16)) >>> 0) * INV_2_32;
              h0 = (hx1 + hy1_3) | 0; h0 = Math.imul(h0 ^ (h0 >>> 13), 1274126177); const d3 = ((h0 ^ (h0 >>> 16)) >>> 0) * INV_2_32;
              const ab3 = a3 + (b3 - a3) * ux3, cd3 = c3 + (d3 - c3) * ux3;
              const n = (sum3 + 0.0625 * (ab3 + (cd3 - ab3) * uy3)) * invNorm4;
              if (fVal * (0.7 + 0.56 * n) - fadeTerm < 0.72) continue;
              const heat = clamp(baseHeatMul * (0.65 + 0.55 * n) - coolTerm);
              lv = heat > 0.84 ? 6 : (heat > 0.64 ? 5 : (heat > 0.46 ? 4 : (heat > 0.30 ? 3 : (heat > 0.16 ? 2 : 1))));
            }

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
    const easeU = easeOutCubic(u);

    // @section draw:ring | 绘制扩张碎裂冲击环（圆环跨度裁剪与直写）
    const rad = lerp(4, 34, easeU);
    const th = Math.max(0.7, lerp(3.4, 0.7, u));
    const lvRing = u < 0.25 ? 6 : (u < 0.55 ? 5 : 3);
    const u4 = u * 4, thU = (u - 0.18) * 1.45;
    const needFbm = u > 0.2;
    if (!wasmFbmRing(surf, CX, CY, rad, th, lvRing, 0.2, u4, thU, 29, needFbm)) {
    const rMin = rad - th - 0.5, rMin2 = rMin > 0 ? rMin * rMin : 0;
    const rMax = rad + th + 0.5, rMax2 = rMax * rMax;
    const y0 = Math.max(3, Math.floor(CY - rMax)), y1 = Math.min(surf.h - 4, Math.ceil(CY + rMax));
    const xMinClamp = Math.max(3, Math.floor(CX - rMax)), xMaxClamp = Math.min(surf.w - 4, Math.ceil(CX + rMax));
    const { w, level, tint, zone, flowX, flowY, activeTint, activeZone } = surf;
    surf._wroteFlow = true;
    for (let y = y0; y <= y1; y++) {
      const dy = y - CY, dy2 = dy * dy;
      const outRem = rMax2 - dy2;
      if (outRem < 0) continue;
      const outSpan = Math.sqrt(outRem);
      const rx0 = Math.max(xMinClamp, Math.floor(CX - outSpan));
      const rx1 = Math.min(xMaxClamp, Math.ceil(CX + outSpan));
      const inRem = rMin2 - dy2;
      const hasHole = inRem > 0;
      const inSpan = hasHole ? Math.sqrt(inRem) : 0;
      const holeL = hasHole ? Math.ceil(CX - inSpan) : rx1 + 1;
      const holeR = hasHole ? Math.floor(CX + inSpan) : rx0 - 1;
      const row = y * w;
      const y02 = y * 0.2;
      for (let x = rx0; x <= rx1; x++) {
        if (x > holeL && x < holeR) { x = holeR - 1; continue; }
        const dx = x - CX, d2 = dx * dx + dy2;
        if (d2 < rMin2 || d2 > rMax2) continue;
        const d = Math.sqrt(d2) || 1;
        if (Math.abs(d - rad) <= th) {
          if (needFbm && fbm2(x * 0.2 + u4, y02, 29) < thU) continue;
          const idx = row + x;
          if (lvRing > level[idx]) {
            level[idx] = lvRing;
            tint[idx] = activeTint;
            zone[idx] = activeZone;
            flowX[idx] = dx / d;
            flowY[idx] = dy / d;
          }
        }
      }
    }
    }
    // @section draw:spikes | 绘制八向放射受击尖刺与核心闪耀
    const r0 = lerp(2, 16, easeU);
    const spikeSpan = lerp(18, 4, fade);
    const spikeLv = u < 0.35 ? 6 : 4;
    for (let k = 0; k < 8; k++) {
      const ca = HIT_SPIKE_COS[k], sa = HIT_SPIKE_SIN[k];
      const r1 = r0 + spikeSpan * (k % 2 === 0 ? 1.15 : 0.75);
      surf.line(CX + ca * r0, CY + sa * r0, CX + ca * r1, CY + sa * r1, spikeLv);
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


export { CELESTIAL_SWORD_BLUEPRINT, heavenlyThunderDragon, celestialSwordArray, dragonFlameCleave, dragonFlameCleavePro, singularityEclipse, meteorStrike, iceShatter, magicCircle, tornadoVortex, holyPillar };
export default [dimensionalSlash, blackHole, nuclearPlume, hitBurst, ...FLAGSHIP_BODIES, ...EXTRA_BODIES];
