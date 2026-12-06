/**
 * Clip Audio Engine (V6.4 — AAA Physical Sound Design Edition)
 * Visual telemetry is the single source of timing for BOTH curve & body layers:
 *   - Curve layers drive continuous motion via blade-head advance (`head`, `length`, `erode`)
 *   - Body layers drive continuous motion via `energy` & multi-hit `impact` peaks
 *   - 7 distinct physical materials (steel / air / arc / flame / glass / gravity / blast),
 *     each with bespoke pink/brown air body, modal resonance, and material-authentic transients
 *   - Subtle stereo early-reflection space + 180Hz sub-bass protection + master peak limiter
 */
import {
  SR, POW072_LUT, POW082_LUT,
  addChestKick, addSubCannon, addTransientCrack,
  buildWavePeaks, clamp, createStereo, crossoverSplit, duckRegion,
  fastSinSmall, fastTanh, fbm1, finalizeEnvelope, getScratchF32, lerp,
  lutPowFromSqrt, masterLimit, masterLimitPass2, mulberry32
} from "./dsp_core.js";
import { addElementImpactHits, addEnvelopeFollowedBed, envelopeActiveRange, getElementKit } from "./element_kits.js";
import { TRAIT_AUDIO_FX } from "./trait_fx.js";
import "../assets/registry.js";
import { getCatalogMeta } from "../assets/catalog/index.js";
import { traitParams } from "../core/pipeline.js";
import {
  HAS_WASM_AUDIO,
  pinWasmArena,
  unpinWasmArena,
  wasmAddModalRing,
  wasmEarlySpaceAndDcBlock,
  wasmEarlySpaceAndMasterLimit,
  wasmMixDrySubBoostAndLimit,
  wasmMixSubCoreBusAndLimit,
  wasmSynthLayerDry,
  wasmVecAddScaledStereo,
  wasmVecMix2Stereo
} from "./wasm-audio.js";

const TWO_PI = Math.PI * 2;
const INV_2_32 = 1 / 4294967296;
const PI_OVER_SR = Math.PI / SR;
const ATK_BLOCK_32 = Math.pow(1 - 0.018, 32);
const REL_BLOCK_32 = Math.pow(1 - 0.0008, 32);

const _peaksCache = new WeakMap();
const _activeRangeCache = new WeakMap();
const _SILENT_SAFE_TRAITS = new Set([
  "afterimage", "fbm_erosion", "shock_rings", "edge_crackle",
  "glitch_tear", "impact_frame", "power_outline", "light_bend",
  "chromatic_split", "speed_lines", "pixel_dither", "heat_shimmer",
  "runic_orbit"
]);
const _NO_MID_TRAITS = new Set([
  "edge_crackle", "shock_rings", "gravity_pull", "speed_lines",
  "cross_flare", "runic_orbit"
]);
const _RANGE_AWARE_TRAITS = new Set([
  "afterimage", "light_bend", "edge_crackle", "shock_rings",
  "gravity_pull", "fbm_erosion", "speed_lines", "cross_flare",
  "pixel_dither", "heat_shimmer", "runic_orbit"
]);
let _dryInUse = false;
let _composeInUse = false;
let _customAudioInUse = false;

// Precomputed 3200Hz Q=0.7 lowpass coefficients for early-reflection space
const _esW0 = (TWO_PI * 3200) / SR;
const _esCosw = Math.cos(_esW0);
const _esAlpha = Math.sin(_esW0) / (2 * 0.7);
const _esInvA0 = 1 / (1 + _esAlpha);
const _esB0 = ((1 - _esCosw) * 0.5) * _esInvA0;
const _esB1 = (1 - _esCosw) * _esInvA0;
const _esB2 = _esB0;
const _esA1 = (-2 * _esCosw) * _esInvA0;
const _esA2 = (1 - _esAlpha) * _esInvA0;
const _esTL0 = Math.floor(0.011 * SR);
const _esTL1 = Math.floor(0.023 * SR);
const _esTL2 = Math.floor(0.037 * SR);
const _esTR0 = Math.floor(0.015 * SR);
const _esTR1 = Math.floor(0.029 * SR);
const _esTR2 = Math.floor(0.043 * SR);

export const MATERIALS = {
  steel: {
    name: "钢刃", fLo: 420, fHi: 2800, f2Lo: 1500, f2Hi: 5200, q: 2.8, gain: 0.68,
    noiseMix: "pink", ringHz: 1180, ratios: [1, 2.38, 3.89, 5.42], impactStyle: "steel"
  },
  air: {
    name: "气浪水墨", fLo: 170, fHi: 1120, f2Lo: 420, f2Hi: 1650, q: 1.15, gain: 0.72,
    noiseMix: "warm", impactStyle: "air"
  },
  arc: {
    name: "高压电弧", fLo: 1100, fHi: 5400, f2Lo: 2600, f2Hi: 7400, q: 3.1, gain: 0.56,
    noiseMix: "pink", buzz: true, impactStyle: "arc"
  },
  flame: {
    name: "炽焰热浪", fLo: 140, fHi: 980, f2Lo: 520, f2Hi: 1900, q: 1.05, gain: 0.74,
    noiseMix: "brown", roar: true, embers: true, impactStyle: "flame"
  },
  glass: {
    name: "晶刃碎裂", fLo: 1600, fHi: 5800, f2Lo: 3200, f2Hi: 8200, q: 3.6, gain: 0.52,
    noiseMix: "pink", ringHz: 2420, ratios: [1, 1.57, 2.29, 3.41, 4.78], ticks: true, impactStyle: "glass"
  },
  gravity: {
    name: "引力奇点", fLo: 95, fHi: 540, f2Lo: 260, f2Hi: 920, q: 2.2, gain: 0.78,
    noiseMix: "brown", subPulse: true, impactStyle: "gravity"
  },
  blast: {
    name: "核爆冲击", fLo: 80, fHi: 680, f2Lo: 300, f2Hi: 1400, q: 0.95, gain: 0.80,
    noiseMix: "brown", roar: true, impactStyle: "blast"
  }
};

// @section add_modal_ring | 单遍融合多模态金属与晶体阻尼复振荡器
/** Modal physical resonator for authentic metallic / crystalline rings */
function addModalRing(L, R, t0, hz, ratios, dur, gain, pan, decayBase = 7.5) {
  const s0 = Math.floor(t0 * SR), len = Math.floor(dur * SR);
  const i0 = s0 < 0 ? -s0 : 0;
  const i1 = s0 + len > L.length ? L.length - s0 : len;
  if (i0 >= i1) return;
  if (HAS_WASM_AUDIO && (i1 - i0) >= 64 && wasmAddModalRing(L, R, L.length, s0, len, hz, ratios, gain, pan, decayBase, SR)) return;
  const panAng = ((pan + 1) * Math.PI) * 0.25;
  const gL = gain * Math.cos(panAng) * 1.41;
  const gR = gain * Math.sin(panAng) * 1.41;
  const nModes = ratios.length;
  const inv35 = 1 / 35;
  const atkEnd = i1 < 35 ? i1 : 35;
  const bodyStart = atkEnd > i0 ? atkEnd : i0;

  const reArr = new Float64Array(nModes);
  const imArr = new Float64Array(nModes);
  const drArr = new Float64Array(nModes);
  const diArr = new Float64Array(nModes);
  for (let k = 0; k < nModes; k++) {
    const amp = 1 / (1 + k * 1.15);
    const dec = decayBase * (1 + k * 0.55);
    const wStep = (TWO_PI * hz * ratios[k]) / SR;
    const dStep = Math.exp(-dec / SR);
    drArr[k] = Math.cos(wStep) * dStep;
    diArr[k] = Math.sin(wStep) * dStep;
    const initEnv = (i0 > 0 ? Math.exp((-dec * i0) / SR) : 1) * amp;
    reArr[k] = Math.cos(wStep * i0) * initEnv;
    imArr[k] = Math.sin(wStep * i0) * initEnv;
  }

  if (nModes === 4) {
    let r0 = reArr[0], m0 = imArr[0], dr0 = drArr[0], di0 = diArr[0];
    let r1 = reArr[1], m1 = imArr[1], dr1 = drArr[1], di1 = diArr[1];
    let r2 = reArr[2], m2 = imArr[2], dr2 = drArr[2], di2 = diArr[2];
    let r3 = reArr[3], m3 = imArr[3], dr3 = drArr[3], di3 = diArr[3];
    for (let i = i0; i < atkEnd; i++) {
      const sum = (m0 + m1 + m2 + m3) * (i * inv35);
      const idx = s0 + i;
      L[idx] += sum * gL; R[idx] += sum * gR;
      let nr = r0 * dr0 - m0 * di0; m0 = r0 * di0 + m0 * dr0; r0 = nr;
      nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
      nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
      nr = r3 * dr3 - m3 * di3; m3 = r3 * di3 + m3 * dr3; r3 = nr;
    }
    for (let i = bodyStart; i < i1; i++) {
      const sum = m0 + m1 + m2 + m3;
      const idx = s0 + i;
      L[idx] += sum * gL; R[idx] += sum * gR;
      let nr = r0 * dr0 - m0 * di0; m0 = r0 * di0 + m0 * dr0; r0 = nr;
      nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
      nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
      nr = r3 * dr3 - m3 * di3; m3 = r3 * di3 + m3 * dr3; r3 = nr;
    }
    return;
  }

  if (nModes === 5) {
    let r0 = reArr[0], m0 = imArr[0], dr0 = drArr[0], di0 = diArr[0];
    let r1 = reArr[1], m1 = imArr[1], dr1 = drArr[1], di1 = diArr[1];
    let r2 = reArr[2], m2 = imArr[2], dr2 = drArr[2], di2 = diArr[2];
    let r3 = reArr[3], m3 = imArr[3], dr3 = drArr[3], di3 = diArr[3];
    let r4 = reArr[4], m4 = imArr[4], dr4 = drArr[4], di4 = diArr[4];
    for (let i = i0; i < atkEnd; i++) {
      const sum = (m0 + m1 + m2 + m3 + m4) * (i * inv35);
      const idx = s0 + i;
      L[idx] += sum * gL; R[idx] += sum * gR;
      let nr = r0 * dr0 - m0 * di0; m0 = r0 * di0 + m0 * dr0; r0 = nr;
      nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
      nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
      nr = r3 * dr3 - m3 * di3; m3 = r3 * di3 + m3 * dr3; r3 = nr;
      nr = r4 * dr4 - m4 * di4; m4 = r4 * di4 + m4 * dr4; r4 = nr;
    }
    for (let i = bodyStart; i < i1; i++) {
      const sum = m0 + m1 + m2 + m3 + m4;
      const idx = s0 + i;
      L[idx] += sum * gL; R[idx] += sum * gR;
      let nr = r0 * dr0 - m0 * di0; m0 = r0 * di0 + m0 * dr0; r0 = nr;
      nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
      nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
      nr = r3 * dr3 - m3 * di3; m3 = r3 * di3 + m3 * dr3; r3 = nr;
      nr = r4 * dr4 - m4 * di4; m4 = r4 * di4 + m4 * dr4; r4 = nr;
    }
    return;
  }

  if (nModes === 3) {
    let r0 = reArr[0], m0 = imArr[0], dr0 = drArr[0], di0 = diArr[0];
    let r1 = reArr[1], m1 = imArr[1], dr1 = drArr[1], di1 = diArr[1];
    let r2 = reArr[2], m2 = imArr[2], dr2 = drArr[2], di2 = diArr[2];
    for (let i = i0; i < atkEnd; i++) {
      const sum = (m0 + m1 + m2) * (i * inv35);
      const idx = s0 + i;
      L[idx] += sum * gL; R[idx] += sum * gR;
      let nr = r0 * dr0 - m0 * di0; m0 = r0 * di0 + m0 * dr0; r0 = nr;
      nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
      nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
    }
    for (let i = bodyStart; i < i1; i++) {
      const sum = m0 + m1 + m2;
      const idx = s0 + i;
      L[idx] += sum * gL; R[idx] += sum * gR;
      let nr = r0 * dr0 - m0 * di0; m0 = r0 * di0 + m0 * dr0; r0 = nr;
      nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
      nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
    }
    return;
  }

  for (let i = i0; i < i1; i++) {
    let sum = 0;
    for (let k = 0; k < nModes; k++) {
      const r = reArr[k], m = imArr[k];
      sum += m;
      reArr[k] = r * drArr[k] - m * diArr[k];
      imArr[k] = r * diArr[k] + m * drArr[k];
    }
    if (i < 35) sum *= i * inv35;
    const idx = s0 + i;
    L[idx] += sum * gL; R[idx] += sum * gR;
  }
}

// @section add_arc_snap | 高压电弧击穿瞬态合成（几何衰减与精确随机）
/** Short dielectric whip-zap for high-voltage arc impacts */
function addArcSnap(L, R, t0, strength, seed, pan) {
  const rng = mulberry32(seed);
  const panAng = ((pan + 1) * Math.PI) * 0.25;
  const gL = Math.cos(panAng) * 1.41;
  const gR = Math.sin(panAng) * 1.41;
  const s0 = Math.floor(t0 * SR), len = Math.floor(0.028 * SR);
  const hzMul = Math.pow(0.14, 1 / len);
  const envMul = Math.exp(-6.5 / len);
  const twoPiOverSr = TWO_PI / SR;
  let hz = 5800, envDecay = 1, ph = 0;
  for (let i = 0; i < len; i++) {
    const idx = s0 + i;
    ph += twoPiOverSr * hz;
    hz *= hzMul;
    const env = (i < 12 ? i / 12 : 1) * envDecay;
    envDecay *= envMul;
    if (idx < 0 || idx >= L.length) { rng(); continue; }
    const v = (fastTanh(Math.sin(ph) * 2.5) * 0.65 + (rng() * 2 - 1) * 0.35) * env * 0.62 * strength;
    L[idx] += v * gL;
    R[idx] += v * gR;
  }
  for (let c = 0; c < 3; c++) {
    const ct = t0 + 0.025 + c * 0.048 + rng() * 0.022;
    const cs = Math.floor(ct * SR), cl = Math.floor(0.016 * SR);
    const cpan = clamp(pan + (rng() - 0.5) * 0.7, -0.9, 0.9);
    const cAng = ((cpan + 1) * Math.PI) * 0.25;
    const cgL = Math.cos(cAng) * 1.41 * 0.34 * strength * (1 - c * 0.22);
    const cgR = Math.sin(cAng) * 1.41 * 0.34 * strength * (1 - c * 0.22);
    const cEnvMul = Math.exp(-7.5 / cl);
    let cEnv = 1;
    for (let i = 0; i < cl; i++) {
      const idx = cs + i;
      const w = rng() * 2 - 1;
      if (idx >= 0 && idx < L.length) {
        const v = w * cEnv;
        L[idx] += v * cgL;
        R[idx] += v * cgR;
      }
      cEnv *= cEnvMul;
    }
  }
}

// @section fire_material_impact | 按物理材质分发命中瞬态并返回写入尾界
/** Material-specific impact synthesizer (ZERO generic kick-on-everything!) */
function fireMaterialImpact(L, R, mat, tp, strength, seed, pan, durSec) {
  const rng = mulberry32(seed);
  const style = mat.impactStyle || "steel";
  let tailSec = 0.25;
  if (style === "steel") {
    addTransientCrack(L, R, tp, 0.016, 0.52 * strength, seed + 11, pan * 0.6);
    addChestKick(L, R, tp, 310, 68, 0.11, 0.56 * strength, 1.8, pan * 0.35);
    addModalRing(L, R, tp + 0.002, mat.ringHz * lerp(0.95, 1.06, rng()), mat.ratios, 0.38, 0.18 * strength, pan, 8.5);
    tailSec = 0.39;
  } else if (style === "air") {
    addChestKick(L, R, tp, 195, 58, 0.15, 0.44 * strength, 1.1, pan * 0.4);
    tailSec = 0.16;
  } else if (style === "arc") {
    addArcSnap(L, R, tp, strength, seed + 31, pan);
    tailSec = 0.17;
  } else if (style === "flame") {
    addChestKick(L, R, tp, 210, 48, 0.24, 0.62 * strength, 1.6, pan * 0.3);
    addSubCannon(L, R, tp + 0.008, 76, 36, 0.34, 0.42 * strength);
    tailSec = 0.36;
  } else if (style === "glass") {
    addTransientCrack(L, R, tp, 0.012, 0.48 * strength, seed + 17, pan * 0.7);
    addChestKick(L, R, tp, 420, 115, 0.07, 0.32 * strength, 1.3, pan * 0.3);
    for (let k = 0; k < 4; k++) {
      const fz = mat.ringHz * lerp(0.75, 1.65, rng());
      const sp = clamp(pan + (rng() - 0.5) * 0.85, -0.9, 0.9);
      addModalRing(L, R, tp + k * 0.014, fz, mat.ratios, 0.26, 0.12 * strength, sp, 11.5);
    }
    tailSec = 0.31;
  } else if (style === "gravity") {
    duckRegion(L, R, Math.max(0, tp - 0.024), tp, 0.12, SR);
    addSubCannon(L, R, tp, 92, 26, 0.62, 0.82 * strength);
    addModalRing(L, R, tp + 0.006, 155, [1, 1.49, 2.02], 0.55, 0.16 * strength, pan * 0.4, 4.8);
    tailSec = 0.63;
  } else if (style === "blast") {
    duckRegion(L, R, Math.max(0, tp - 0.028), tp, 0.08, SR);
    addTransientCrack(L, R, tp, 0.026, 0.68 * strength, seed + 41, pan * 0.35);
    addChestKick(L, R, tp, 340, 44, 0.28, 0.84 * strength, 2.2, pan * 0.2);
    const subDur = Math.min(0.78, Math.max(0.35, durSec - tp));
    addSubCannon(L, R, tp + 0.004, 68, 24, subDur, 0.78 * strength);
    tailSec = subDur + 0.01;
  }
  return Math.min(L.length, Math.ceil((tp + tailSec) * SR));
}

// @section early_space_and_dc_block | 无环缓冲单遍融合早期反射空间、直流阻断与峰值扫描
/** Fused branchless stereo early-reflection space + DC blocker + peak scan (src -> dst over [s0, s1)) */
function earlySpaceAndDcBlock(srcL, srcR, dstL, dstR, wetGain = 0.11, start = 0, end = -1) {
  const n = srcL.length;
  const s0 = start > 0 ? (start < n ? start : n) : 0;
  const s1 = end >= 0 && end < n ? end : n;
  if (s0 >= s1) return 0;

  if (HAS_WASM_AUDIO && (s1 - s0) >= 64) {
    const wp = wasmEarlySpaceAndDcBlock(
      srcL, srcR, dstL, dstR, s0, s1, wetGain,
      _esTL0, _esTL1, _esTL2, _esTR0, _esTR1, _esTR2,
      _esB0, _esB1, _esB2, _esA1, _esA2
    );
    if (wp >= 0) return wp;
  }

  const tL0 = _esTL0, tL1 = _esTL1, tL2 = _esTL2;
  const tR0 = _esTR0, tR1 = _esTR1, tR2 = _esTR2;
  const b0 = _esB0, b1 = _esB1, b2 = _esB2, a1 = _esA1, a2 = _esA2;
  let zL1 = 0, zL2 = 0, zR1 = 0, zR2 = 0;
  let xL1 = 0, yL1 = 0, xR1 = 0, yR1 = 0;
  let peak = 0;

  const preEnd = s0 + tR2 < s1 ? s0 + tR2 : s1;
  for (let i = s0; i < preEnd; i++) {
    const rel = i - s0;
    const inL = srcL[i], inR = srcR[i];

    let sL = 0, sR = 0;
    if (rel >= tL0) {
      sL = srcR[i - tL0] * 0.52;
      if (rel >= tL1) {
        sL += srcR[i - tL1] * 0.34;
        if (rel >= tL2) sL += srcR[i - tL2] * 0.20;
      }
    }
    if (rel >= tR0) {
      sR = srcL[i - tR0] * 0.52;
      if (rel >= tR1) {
        sR += srcL[i - tR1] * 0.34;
      }
    }

    const yL = b0 * sL + zL1;
    zL1 = b1 * sL - a1 * yL + zL2;
    zL2 = b2 * sL - a2 * yL;
    let wL = inL + yL * wetGain;
    if (wL * 0 !== 0) { wL = 0; if (yL * 0 !== 0) { zL1 = 0; zL2 = 0; } }
    const dL = wL - xL1 + 0.996 * yL1; xL1 = wL; yL1 = dL;
    dstL[i] = dL;

    const yR = b0 * sR + zR1;
    zR1 = b1 * sR - a1 * yR + zR2;
    zR2 = b2 * sR - a2 * yR;
    let wR = inR + yR * wetGain;
    if (wR * 0 !== 0) { wR = 0; if (yR * 0 !== 0) { zR1 = 0; zR2 = 0; } }
    const dR = wR - xR1 + 0.996 * yR1; xR1 = wR; yR1 = dR;
    dstR[i] = dR;

    const al = dL < 0 ? -dL : dL;
    const ar = dR < 0 ? -dR : dR;
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
  }

  for (let i = preEnd; i < s1; i++) {
    const inL = srcL[i], inR = srcR[i];
    const sL = srcR[i - tL0] * 0.52 + srcR[i - tL1] * 0.34 + srcR[i - tL2] * 0.20;
    const yL = b0 * sL + zL1;
    zL1 = b1 * sL - a1 * yL + zL2;
    zL2 = b2 * sL - a2 * yL;
    let wL = inL + yL * wetGain;
    if (wL * 0 !== 0) { wL = 0; if (yL * 0 !== 0) { zL1 = 0; zL2 = 0; } }
    const dL = wL - xL1 + 0.996 * yL1; xL1 = wL; yL1 = dL;
    dstL[i] = dL;

    const sR = srcL[i - tR0] * 0.52 + srcL[i - tR1] * 0.34 + srcL[i - tR2] * 0.20;
    const yR = b0 * sR + zR1;
    zR1 = b1 * sR - a1 * yR + zR2;
    zR2 = b2 * sR - a2 * yR;
    let wR = inR + yR * wetGain;
    if (wR * 0 !== 0) { wR = 0; if (yR * 0 !== 0) { zR1 = 0; zR2 = 0; } }
    const dR = wR - xR1 + 0.996 * yR1; xR1 = wR; yR1 = dR;
    dstR[i] = dR;

    const al = dL < 0 ? -dL : dL;
    const ar = dR < 0 ? -dR : dR;
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
  }
  return peak;
}

// Shared compact state for layer noise synthesis helpers (avoids giant OSR function frame!)
// [0..6]=pb0..pb6, [7]=lp1, [8]=bp1, [9]=lp2, [10]=bp2, [11]=brown, [12]=subPh, [13]=buzzPh
const _synState = new Float64Array(14);

// @section synth_block_steel | 钢刃类纯粉红噪双状态变量滤波 32 样本微内核
function synthBlockSteel(bL, bR, i0, i1, rngA, fc1, fc2, invQ1, invQ2, gL, gR, dgL, dgR) {
  let pb0 = _synState[0], pb1 = _synState[1], pb2 = _synState[2], pb3 = _synState[3];
  let pb4 = _synState[4], pb5 = _synState[5], pb6 = _synState[6];
  let lp1 = _synState[7], bp1 = _synState[8], lp2 = _synState[9], bp2 = _synState[10];
  for (let i = i0; i < i1; i++) {
    rngA = (rngA + 0x6d2b79f5) | 0;
    let rt = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
    rt = (rt + Math.imul(rt ^ (rt >>> 7), 61 | rt)) ^ rt;
    const w = ((rt ^ (rt >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
    pb0 = 0.99886 * pb0 + w * 0.0555179;
    pb1 = 0.99332 * pb1 + w * 0.0750759;
    pb2 = 0.96900 * pb2 + w * 0.1538520;
    pb3 = 0.86650 * pb3 + w * 0.3104856;
    pb4 = 0.55000 * pb4 + w * 0.5329522;
    pb5 = -0.7616 * pb5 - w * 0.0168980;
    const pk = (pb0 + pb1 + pb2 + pb3 + pb4 + pb5 + pb6 + w * 0.5362) * 0.11;
    pb6 = w * 0.115926;
    bp1 += fc1 * (pk * 1.15 - lp1 - bp1 * invQ1);
    lp1 += fc1 * bp1;
    bp2 += fc2 * (pk - lp2 - bp2 * invQ2);
    lp2 += fc2 * bp2;
    const sig = bp1 * 1.35 + bp2 * 0.52;
    bL[i] += sig * gL;
    bR[i] += sig * gR;
    gL += dgL; gR += dgR;
  }
  _synState[0] = pb0; _synState[1] = pb1; _synState[2] = pb2; _synState[3] = pb3;
  _synState[4] = pb4; _synState[5] = pb5; _synState[6] = pb6;
  _synState[7] = lp1; _synState[8] = bp1; _synState[9] = lp2; _synState[10] = bp2;
  return rngA;
}

// @section synth_block_warm | 气浪与棕噪混合双状态变量滤波 32 样本微内核
function synthBlockWarm(bL, bR, i0, i1, rngA, fc1, fc2, invQ1, invQ2, gL, gR, dgL, dgR, brW, pkW) {
  let pb0 = _synState[0], pb1 = _synState[1], pb2 = _synState[2], pb3 = _synState[3];
  let pb4 = _synState[4], pb5 = _synState[5], pb6 = _synState[6];
  let lp1 = _synState[7], bp1 = _synState[8], lp2 = _synState[9], bp2 = _synState[10], brown = _synState[11];
  for (let i = i0; i < i1; i++) {
    rngA = (rngA + 0x6d2b79f5) | 0;
    let rt = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
    rt = (rt + Math.imul(rt ^ (rt >>> 7), 61 | rt)) ^ rt;
    const w = ((rt ^ (rt >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
    pb0 = 0.99886 * pb0 + w * 0.0555179;
    pb1 = 0.99332 * pb1 + w * 0.0750759;
    pb2 = 0.96900 * pb2 + w * 0.1538520;
    pb3 = 0.86650 * pb3 + w * 0.3104856;
    pb4 = 0.55000 * pb4 + w * 0.5329522;
    pb5 = -0.7616 * pb5 - w * 0.0168980;
    const pk = (pb0 + pb1 + pb2 + pb3 + pb4 + pb5 + pb6 + w * 0.5362) * 0.11;
    pb6 = w * 0.115926;
    brown = brown * 0.965 + pk * 0.24;
    bp1 += fc1 * (brown * brW + pk * pkW - lp1 - bp1 * invQ1);
    lp1 += fc1 * bp1;
    bp2 += fc2 * (pk - lp2 - bp2 * invQ2);
    lp2 += fc2 * bp2;
    const sig = bp1 * 1.35 + bp2 * 0.52;
    bL[i] += sig * gL;
    bR[i] += sig * gR;
    gL += dgL; gR += dgR;
  }
  _synState[0] = pb0; _synState[1] = pb1; _synState[2] = pb2; _synState[3] = pb3;
  _synState[4] = pb4; _synState[5] = pb5; _synState[6] = pb6;
  _synState[7] = lp1; _synState[8] = bp1; _synState[9] = lp2; _synState[10] = bp2; _synState[11] = brown;
  return rngA;
}

// @section synth_block_roar | 炽焰与核爆轰鸣加火星爆裂 32 样本微内核
function synthBlockRoar(bL, bR, i0, i1, rngA, fc1, fc2, invQ1, invQ2, gL, gR, dgL, dgR, roarGain, hasEmbers, embThresh) {
  let pb0 = _synState[0], pb1 = _synState[1], pb2 = _synState[2], pb3 = _synState[3];
  let pb4 = _synState[4], pb5 = _synState[5], pb6 = _synState[6];
  let lp1 = _synState[7], bp1 = _synState[8], lp2 = _synState[9], bp2 = _synState[10], brown = _synState[11];
  for (let i = i0; i < i1; i++) {
    rngA = (rngA + 0x6d2b79f5) | 0;
    let rt = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
    rt = (rt + Math.imul(rt ^ (rt >>> 7), 61 | rt)) ^ rt;
    const w = ((rt ^ (rt >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
    pb0 = 0.99886 * pb0 + w * 0.0555179;
    pb1 = 0.99332 * pb1 + w * 0.0750759;
    pb2 = 0.96900 * pb2 + w * 0.1538520;
    pb3 = 0.86650 * pb3 + w * 0.3104856;
    pb4 = 0.55000 * pb4 + w * 0.5329522;
    pb5 = -0.7616 * pb5 - w * 0.0168980;
    const pk = (pb0 + pb1 + pb2 + pb3 + pb4 + pb5 + pb6 + w * 0.5362) * 0.11;
    pb6 = w * 0.115926;
    brown = brown * 0.965 + pk * 0.24;
    bp1 += fc1 * (brown * 2.4 + pk * 0.35 - lp1 - bp1 * invQ1);
    lp1 += fc1 * bp1;
    bp2 += fc2 * (pk - lp2 - bp2 * invQ2);
    lp2 += fc2 * bp2;
    let sig = bp1 * 1.35 + bp2 * 0.52 + brown * roarGain;
    if (hasEmbers) {
      rngA = (rngA + 0x6d2b79f5) | 0;
      let rt2 = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
      rt2 = (rt2 + Math.imul(rt2 ^ (rt2 >>> 7), 61 | rt2)) ^ rt2;
      if (((rt2 ^ (rt2 >>> 14)) >>> 0) * INV_2_32 < embThresh) {
        rngA = (rngA + 0x6d2b79f5) | 0;
        let rt3 = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
        rt3 = (rt3 + Math.imul(rt3 ^ (rt3 >>> 7), 61 | rt3)) ^ rt3;
        sig += (((rt3 ^ (rt3 >>> 14)) >>> 0) * INV_2_32 * 2 - 1) * 1.25;
      }
    }
    bL[i] += sig * gL;
    bR[i] += sig * gR;
    gL += dgL; gR += dgR;
  }
  _synState[0] = pb0; _synState[1] = pb1; _synState[2] = pb2; _synState[3] = pb3;
  _synState[4] = pb4; _synState[5] = pb5; _synState[6] = pb6;
  _synState[7] = lp1; _synState[8] = bp1; _synState[9] = lp2; _synState[10] = bp2; _synState[11] = brown;
  return rngA;
}

// @section synth_block_subpulse | 引力奇点低频脉冲相量 32 样本微内核
function synthBlockSubPulse(bL, bR, i0, i1, rngA, fc1, fc2, invQ1, invQ2, gL, gR, dgL, dgR, energy) {
  let pb0 = _synState[0], pb1 = _synState[1], pb2 = _synState[2], pb3 = _synState[3];
  let pb4 = _synState[4], pb5 = _synState[5], pb6 = _synState[6];
  let lp1 = _synState[7], bp1 = _synState[8], lp2 = _synState[9], bp2 = _synState[10], brown = _synState[11];
  const subPh = _synState[12];
  const w1 = (TWO_PI / SR) * (48 + energy * 14);
  const w2 = w1 * 1.07;
  const c1D = Math.cos(w1), s1D = Math.sin(w1);
  const c2D = Math.cos(w2), s2D = Math.sin(w2);
  let c1 = Math.cos(subPh), s1 = Math.sin(subPh);
  let c2 = Math.cos(subPh * 1.07), s2 = Math.sin(subPh * 1.07);
  _synState[12] = subPh + w1 * (i1 - i0);
  const e55 = 0.55 * energy, e35 = 0.35 * energy;
  for (let i = i0; i < i1; i++) {
    const ns1 = s1 * c1D + c1 * s1D; c1 = c1 * c1D - s1 * s1D; s1 = ns1;
    const ns2 = s2 * c2D + c2 * s2D; c2 = c2 * c2D - s2 * s2D; s2 = ns2;
    rngA = (rngA + 0x6d2b79f5) | 0;
    let rt = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
    rt = (rt + Math.imul(rt ^ (rt >>> 7), 61 | rt)) ^ rt;
    const w = ((rt ^ (rt >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
    pb0 = 0.99886 * pb0 + w * 0.0555179;
    pb1 = 0.99332 * pb1 + w * 0.0750759;
    pb2 = 0.96900 * pb2 + w * 0.1538520;
    pb3 = 0.86650 * pb3 + w * 0.3104856;
    pb4 = 0.55000 * pb4 + w * 0.5329522;
    pb5 = -0.7616 * pb5 - w * 0.0168980;
    const pk = (pb0 + pb1 + pb2 + pb3 + pb4 + pb5 + pb6 + w * 0.5362) * 0.11;
    pb6 = w * 0.115926;
    brown = brown * 0.965 + pk * 0.24;
    bp1 += fc1 * (brown * 2.4 + pk * 0.35 - lp1 - bp1 * invQ1);
    lp1 += fc1 * bp1;
    bp2 += fc2 * (pk - lp2 - bp2 * invQ2);
    lp2 += fc2 * bp2;
    const sig = bp1 * 1.35 + bp2 * 0.52 + s1 * e55 + s2 * e35;
    bL[i] += sig * gL;
    bR[i] += sig * gR;
    gL += dgL; gR += dgR;
  }
  _synState[0] = pb0; _synState[1] = pb1; _synState[2] = pb2; _synState[3] = pb3;
  _synState[4] = pb4; _synState[5] = pb5; _synState[6] = pb6;
  _synState[7] = lp1; _synState[8] = bp1; _synState[9] = lp2; _synState[10] = bp2; _synState[11] = brown;
  return rngA;
}

// @section synth_block_ticks | 晶刃碎裂高频晶芒脉冲 32 样本微内核
function synthBlockTicks(bL, bR, i0, i1, rngA, fc1, fc2, invQ1, invQ2, gL, gR, dgL, dgR, tickThresh) {
  let pb0 = _synState[0], pb1 = _synState[1], pb2 = _synState[2], pb3 = _synState[3];
  let pb4 = _synState[4], pb5 = _synState[5], pb6 = _synState[6];
  let lp1 = _synState[7], bp1 = _synState[8], lp2 = _synState[9], bp2 = _synState[10];
  const invSr = 1 / SR;
  for (let i = i0; i < i1; i++) {
    rngA = (rngA + 0x6d2b79f5) | 0;
    let rt = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
    rt = (rt + Math.imul(rt ^ (rt >>> 7), 61 | rt)) ^ rt;
    const w = ((rt ^ (rt >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
    pb0 = 0.99886 * pb0 + w * 0.0555179;
    pb1 = 0.99332 * pb1 + w * 0.0750759;
    pb2 = 0.96900 * pb2 + w * 0.1538520;
    pb3 = 0.86650 * pb3 + w * 0.3104856;
    pb4 = 0.55000 * pb4 + w * 0.5329522;
    pb5 = -0.7616 * pb5 - w * 0.0168980;
    const pk = (pb0 + pb1 + pb2 + pb3 + pb4 + pb5 + pb6 + w * 0.5362) * 0.11;
    pb6 = w * 0.115926;
    bp1 += fc1 * (pk * 1.15 - lp1 - bp1 * invQ1);
    lp1 += fc1 * bp1;
    bp2 += fc2 * (pk - lp2 - bp2 * invQ2);
    lp2 += fc2 * bp2;
    let sig = bp1 * 1.35 + bp2 * 0.52;
    rngA = (rngA + 0x6d2b79f5) | 0;
    let rt2 = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
    rt2 = (rt2 + Math.imul(rt2 ^ (rt2 >>> 7), 61 | rt2)) ^ rt2;
    if (((rt2 ^ (rt2 >>> 14)) >>> 0) * INV_2_32 < tickThresh) {
      rngA = (rngA + 0x6d2b79f5) | 0;
      let rt3 = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
      rt3 = (rt3 + Math.imul(rt3 ^ (rt3 >>> 7), 61 | rt3)) ^ rt3;
      sig += Math.sin(TWO_PI * (3400 + ((rt3 ^ (rt3 >>> 14)) >>> 0) * INV_2_32 * 2200) * (i * invSr)) * 0.65;
    }
    bL[i] += sig * gL;
    bR[i] += sig * gR;
    gL += dgL; gR += dgR;
  }
  _synState[0] = pb0; _synState[1] = pb1; _synState[2] = pb2; _synState[3] = pb3;
  _synState[4] = pb4; _synState[5] = pb5; _synState[6] = pb6;
  _synState[7] = lp1; _synState[8] = bp1; _synState[9] = lp2; _synState[10] = bp2;
  return rngA;
}

// @section synth_block_general | 通用多特征物理材质（含电弧蜂鸣）32 样本微内核
function synthBlockGeneral(bL, bR, i0, i1, rngA, fc1, fc2, invQ1, invQ2, gL, gR, dgL, dgR, mixType, hasRoar, roarGain, hasSubPulse, hasBuzz, energy) {
  let pb0 = _synState[0], pb1 = _synState[1], pb2 = _synState[2], pb3 = _synState[3];
  let pb4 = _synState[4], pb5 = _synState[5], pb6 = _synState[6];
  let lp1 = _synState[7], bp1 = _synState[8], lp2 = _synState[9], bp2 = _synState[10], brown = _synState[11];
  let subPh = _synState[12];
  const buzzPh = _synState[13];
  const twoPiOverSr = TWO_PI / SR;
  const wSub = hasSubPulse ? twoPiOverSr * (48 + energy * 14) : 0;
  const wBuzz = hasBuzz ? twoPiOverSr * (120 + energy * 65) : 0;
  const cBD = Math.cos(wBuzz), sBD = Math.sin(wBuzz);
  let cB = Math.cos(buzzPh), sB = Math.sin(buzzPh);
  _synState[13] = buzzPh + wBuzz * (i1 - i0);
  for (let i = i0; i < i1; i++) {
    rngA = (rngA + 0x6d2b79f5) | 0;
    let rt = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
    rt = (rt + Math.imul(rt ^ (rt >>> 7), 61 | rt)) ^ rt;
    const w = ((rt ^ (rt >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
    pb0 = 0.99886 * pb0 + w * 0.0555179;
    pb1 = 0.99332 * pb1 + w * 0.0750759;
    pb2 = 0.96900 * pb2 + w * 0.1538520;
    pb3 = 0.86650 * pb3 + w * 0.3104856;
    pb4 = 0.55000 * pb4 + w * 0.5329522;
    pb5 = -0.7616 * pb5 - w * 0.0168980;
    const pk = (pb0 + pb1 + pb2 + pb3 + pb4 + pb5 + pb6 + w * 0.5362) * 0.11;
    pb6 = w * 0.115926;
    brown = brown * 0.965 + pk * 0.24;
    const srcN = mixType === 2 ? (brown * 2.4 + pk * 0.35)
      : (mixType === 1 ? (brown * 1.45 + pk * 0.72) : pk * 1.15);
    bp1 += fc1 * (srcN - lp1 - bp1 * invQ1);
    lp1 += fc1 * bp1;
    bp2 += fc2 * (pk - lp2 - bp2 * invQ2);
    lp2 += fc2 * bp2;
    let sig = bp1 * 1.35 + bp2 * 0.52;
    if (hasRoar) sig += brown * roarGain;
    if (hasSubPulse) {
      subPh += wSub;
      sig += (Math.sin(subPh) * 0.55 + Math.sin(subPh * 1.07) * 0.35) * energy;
    }
    if (hasBuzz) {
      const nsB = sB * cBD + cB * sBD; cB = cB * cBD - sB * sBD; sB = nsB;
      sig = sig * 0.8 + fastTanh(sB * 2.2) * 0.09 * energy;
      rngA = (rngA + 0x6d2b79f5) | 0;
      let rt2 = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
      rt2 = (rt2 + Math.imul(rt2 ^ (rt2 >>> 7), 61 | rt2)) ^ rt2;
      if (((rt2 ^ (rt2 >>> 14)) >>> 0) * INV_2_32 < 0.0007 * energy) {
        rngA = (rngA + 0x6d2b79f5) | 0;
        let rt3 = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
        rt3 = (rt3 + Math.imul(rt3 ^ (rt3 >>> 7), 61 | rt3)) ^ rt3;
        sig += (((rt3 ^ (rt3 >>> 14)) >>> 0) * INV_2_32 * 2 - 1) * 1.35;
      }
    }
    bL[i] += sig * gL;
    bR[i] += sig * gR;
    gL += dgL; gR += dgR;
  }
  _synState[0] = pb0; _synState[1] = pb1; _synState[2] = pb2; _synState[3] = pb3;
  _synState[4] = pb4; _synState[5] = pb5; _synState[6] = pb6;
  _synState[7] = lp1; _synState[8] = bp1; _synState[9] = lp2; _synState[10] = bp2;
  _synState[11] = brown; _synState[12] = subPh;
  return rngA;
}

// @section material_id_for_element | 按元素标识映射默认物理声学材质
function materialIdForElement(elementId, fallback) {
  switch (elementId) {
    case "fire": return "flame";
    case "ice":
    case "holy":
    case "arcane": return "glass";
    case "thunder": return "arc";
    case "wind":
    case "water":
    case "venom": return "air";
    case "earth":
    case "void":
    case "blood": return "gravity";
    default: return fallback;
  }
}

// @section resolve_audio_lookups | 安全解析物理材质、特性音频处理器与参数化元素声学包
function getMaterial(key, fallback = MATERIALS.steel) {
  return typeof key === "string" && Object.hasOwn(MATERIALS, key) ? MATERIALS[key] : fallback;
}

function resolveTraitAudioKey(id) {
  const clean = typeof id === "string" ? id.trim() : "";
  if (!clean) return null;
  if (Object.hasOwn(TRAIT_AUDIO_FX, clean)) return clean;
  const baseId = getCatalogMeta("trait", clean)?.baseId;
  if (typeof baseId === "string" && Object.hasOwn(TRAIT_AUDIO_FX, baseId)) return baseId;
  return null;
}

function getTraitAudioFx(id) {
  const key = resolveTraitAudioKey(id);
  return key ? TRAIT_AUDIO_FX[key] : null;
}

function resolveElementKit(id) {
  const clean = typeof id === "string" ? id.trim() : "";
  if (!clean) return null;
  const direct = getElementKit(clean);
  if (direct) return direct;
  const baseId = getCatalogMeta("element", clean)?.baseId;
  return typeof baseId === "string" ? getElementKit(baseId) : null;
}

// @section resolve_layer_material | 按图层类型与绑定资产或元素解析物理材质
function resolveLayerMaterial(layer, registry) {
  const kind = layer.kind || "ribbon";
  if (kind === "body") {
    const body = registry.get("body", layer.bodyId);
    return getMaterial(body?.audio?.material, MATERIALS.steel);
  }
  const tex = layer.textureId ? registry.get("texture", layer.textureId) : null;
  if (typeof tex?.audio?.material === "string" && Object.hasOwn(MATERIALS, tex.audio.material)) {
    return MATERIALS[tex.audio.material];
  }
  if (kind === "ribbon" || kind === "curve") {
    return MATERIALS.steel;
  }
  if (kind === "beam") {
    return MATERIALS.arc;
  }
  if (kind === "emitter" || kind === "projectile") {
    const elBase = layer.elementId ? (registry.get("element", layer.elementId)?.baseElementId || layer.elementId) : null;
    return getMaterial(materialIdForElement(elBase, "air"), MATERIALS.air);
  }
  if (kind === "custom_shape") {
    const elBase = layer.elementId ? (registry.get("element", layer.elementId)?.baseElementId || layer.elementId) : null;
    return getMaterial(materialIdForElement(elBase, "steel"), MATERIALS.steel);
  }
  return MATERIALS.steel;
}

// @section build_dry_stem | 基于视觉遥测合成主体干声轨道（单态微内核调度避免去优化）
export function buildDryStem(render, project, registry) {
  const fps = Number.isFinite(render.fps) && render.fps > 0 ? render.fps : 24;
  const frameCount = Number.isFinite(render.frameCount) && render.frameCount > 0 ? render.frameCount : 1;
  const renderWidth = Number.isFinite(render.width) && render.width > 0 ? render.width : 128;
  const clipDur = frameCount / fps;
  const durationSec = clipDur + 0.55;
  const b = createStereo(durationSec);
  const outL = b.L, outR = b.R;
  const dryReentrant = _dryInUse;
  if (!dryReentrant) _dryInUse = true;
  let pinned = false;
  try {
  pinned = !dryReentrant && pinWasmArena(b.len);
  const bL = dryReentrant ? new Float32Array(b.len) : getScratchF32(20, b.len, true);
  const bR = dryReentrant ? new Float32Array(b.len) : getScratchF32(21, b.len, true);
  const impacts = [];

  const byLayer = new Map();
  for (let i = 0; i < render.telemetry.length; i++) {
    const t = render.telemetry[i];
    let arr = byLayer.get(t.layerId);
    if (!arr) { arr = []; byLayer.set(t.layerId, arr); }
    arr.push(t);
  }

  const invSr = 1 / SR;
  const twoPiOverSr = TWO_PI / SR;
  let dry0 = b.len, dry1 = 0;

  for (const [layerId, list] of byLayer) {
    const layer = project.layers.find(l => l.id === layerId);
    if (!layer || !list.length) continue;
    const kind = layer.kind || "ribbon";
    const isBody = kind === "body";
    const isRibbon = kind === "ribbon" || kind === "curve";
    const mat = resolveLayerMaterial(layer, registry);
    list.sort((a, c) => a.frame - c.frame);

    const nPts = list.length;
    const ptsT = new Float64Array(nPts);
    const ptsAdv = new Float64Array(nPts);
    const ptsPan = new Float64Array(nPts);
    const ptsErode = new Float64Array(nPts);
    const usesHeadAdvance = !isBody && (isRibbon || list.some(t => Number.isFinite(t.head)));
    let maxAdv = usesHeadAdvance ? 8 : 1;
    let layerAnyEnergy = false;
    for (let i = 0; i < nPts; i++) {
      const t = list[i];
      let rawEnergy;
      if (isBody) {
        rawEnergy = clamp(t.energy ?? (0.35 + (t.impact || 0) * 0.65), 0, 1);
      } else if (isRibbon || Number.isFinite(t.head)) {
        const prevHead = i ? (list[i - 1].head ?? 0) : 0;
        rawEnergy = Math.max(0, (t.head ?? 0) - prevHead) * (t.length || 45);
        if (rawEnergy > maxAdv) maxAdv = rawEnergy;
      } else if (Number.isFinite(t.energy)) {
        const normE = clamp(t.energy, 0, 1);
        rawEnergy = usesHeadAdvance ? normE * 8 : normE;
      } else {
        const area = t.area ?? 0.5;
        if (area > 0) {
          const normE = clamp((t.speed ?? 0.4) * (0.45 + 0.55 * area) + (t.impact || 0) * 0.4, 0, 1);
          rawEnergy = usesHeadAdvance ? normE * 8 : normE;
        } else {
          rawEnergy = 0;
        }
      }
      if (rawEnergy > 0) layerAnyEnergy = true;
      ptsT[i] = t.frame / fps;
      ptsAdv[i] = rawEnergy;
      ptsPan[i] = clamp(((t.headX ?? renderWidth * 0.5) / renderWidth) * 2 - 1, -0.88, 0.88);
      ptsErode[i] = t.erode || 0;
    }

    if (layerAnyEnergy) {
      const invMaxAdv = 1 / maxAdv;
      const startT = Math.max(0, ptsT[0] - 0.03);
      const endT = Math.min(durationSec, ptsT[nPts - 1] + 1 / fps + 0.24);
      const s0 = Math.min(b.len, Math.max(0, Math.floor(startT * SR)));
      const s1 = Math.min(b.len, Math.max(s0, Math.floor(endT * SR)));
      const t0Pts = ptsT[0];

      // Exact inline mulberry32 + Paul Kellet pink noise state (reset in compact _synState)
      let rngA = ((layer.seed || 7) * 13 + 5) >>> 0;
      _synState.fill(0);
      let env = 0;

      const invQ1 = 1 / mat.q;
      const invQ2 = 1 / Math.max(1.2, mat.q * 1.15);
      const fLo = mat.fLo, fSpan = mat.fHi - mat.fLo;
      const f2Lo = mat.f2Lo, f2Span = mat.f2Hi - mat.f2Lo;
      const matGain141 = mat.gain * 1.41;
      const mixType = mat.noiseMix === "brown" ? 2 : (mat.noiseMix === "warm" ? 1 : 0);
      const hasRoar = Boolean(mat.roar);
      const hasSubPulse = Boolean(mat.subPulse);
      const hasBuzz = Boolean(mat.buzz);
      const hasEmbers = Boolean(mat.embers);
      const hasTicks = Boolean(mat.ticks);
      const hasExtra = hasRoar || hasSubPulse || hasBuzz || hasEmbers || hasTicks;
      const matFlags = (hasRoar ? 1 : 0) | (hasSubPulse ? 2 : 0) | (hasBuzz ? 4 : 0) | (hasEmbers ? 8 : 0) | (hasTicks ? 16 : 0);
      const wRange = HAS_WASM_AUDIO && (s1 - s0) >= 64
        ? wasmSynthLayerDry(
            bL, bR, s0, s1,
            ptsT, ptsAdv, ptsPan, ptsErode, nPts,
            fps, invMaxAdv, t0Pts, rngA,
            fLo, fSpan, f2Lo, f2Span, invQ1, invQ2, matGain141, mixType, matFlags
          )
        : null;
      if (wRange) {
        if (wRange[0] < wRange[1]) {
          if (wRange[0] < dry0) dry0 = wRange[0];
          if (wRange[1] > dry1) dry1 = wRange[1];
        }
      } else {
      const rngPerSample = (hasEmbers || hasTicks || hasBuzz) ? 2 : 1;
      const lastIdx = nPts - 1;
      const fc1Lo = clamp(2 * fastSinSmall(PI_OVER_SR * fLo), 0.008, 1.15);
      const fc2Lo = clamp(2 * fastSinSmall(PI_OVER_SR * f2Lo), 0.012, 1.25);

      let i = s0;
      while (i < s1) {
        const blkEnd = i + 32 < s1 ? i + 32 : s1;
        const cnt = blkEnd - i;
        const tMid = (i + (cnt >> 1)) * invSr;
        const fpos = (tMid - t0Pts) * fps;
        const k = Math.floor(fpos);
        const ka = k < 0 ? 0 : (k > lastIdx ? lastIdx : k);
        const kc = k + 1 < 0 ? 0 : (k + 1 > lastIdx ? lastIdx : k + 1);
        const fr = fpos - k;
        const frC = fr < 0 ? 0 : (fr > 1 ? 1 : fr);

        let energy = 0, target = 0, fc1 = fc1Lo, fc2 = fc2Lo;
        if (fpos >= -0.4 && fpos <= nPts) {
          const rawE = (ptsAdv[ka] + (ptsAdv[kc] - ptsAdv[ka]) * frC) * invMaxAdv;
          energy = rawE < 0 ? 0 : (rawE > 1 ? 1 : rawE);
          if (energy > 0) {
            const se = Math.sqrt(energy);
            const erode = ptsErode[ka] + (ptsErode[kc] - ptsErode[ka]) * frC;
            target = lutPowFromSqrt(POW072_LUT, se) * (1 - 0.55 * erode);
            const f1 = fLo + fSpan * lutPowFromSqrt(POW082_LUT, se);
            const f2 = f2Lo + f2Span * (se * Math.sqrt(se));
            fc1 = clamp(2 * fastSinSmall(PI_OVER_SR * f1), 0.008, 1.15);
            fc2 = clamp(2 * fastSinSmall(PI_OVER_SR * f2), 0.012, 1.25);
          }
        }

        const isAtk = target > env;
        const decayFactor = cnt === 32
          ? (isAtk ? ATK_BLOCK_32 : REL_BLOCK_32)
          : Math.pow(isAtk ? 0.982 : 0.9992, cnt);
        const envNext = target + (env - target) * decayFactor;

        if (target === 0 && env < 1e-5) {
          rngA = (rngA + Math.imul(0x6d2b79f5, cnt * rngPerSample)) | 0;
          env = envNext;
          i = blkEnd;
          continue;
        }

        if (i < dry0) dry0 = i;
        if (blkEnd > dry1) dry1 = blkEnd;

        const pan = ptsPan[ka] + (ptsPan[kc] - ptsPan[ka]) * frC;
        const ang = ((pan + 1) * Math.PI) * 0.25;
        const pL = Math.cos(ang) * matGain141;
        const pR = Math.sin(ang) * matGain141;
        const gL = env * pL, gR = env * pR;
        const invCnt = 1 / cnt;
        const dgL = (envNext * pL - gL) * invCnt;
        const dgR = (envNext * pR - gR) * invCnt;
        env = envNext;

        if (!hasExtra) {
          rngA = mixType === 0
            ? synthBlockSteel(bL, bR, i, blkEnd, rngA, fc1, fc2, invQ1, invQ2, gL, gR, dgL, dgR)
            : synthBlockWarm(bL, bR, i, blkEnd, rngA, fc1, fc2, invQ1, invQ2, gL, gR, dgL, dgR, mixType === 2 ? 2.4 : 1.45, mixType === 2 ? 0.35 : 0.72);
        } else if (hasRoar && !hasSubPulse && !hasBuzz && !hasTicks) {
          const roarGain = 2.2 * (0.6 + 0.4 * fbm1(tMid * 6.5));
          rngA = synthBlockRoar(bL, bR, i, blkEnd, rngA, fc1, fc2, invQ1, invQ2, gL, gR, dgL, dgR, roarGain, hasEmbers, hasEmbers ? 0.0005 * energy : 0);
        } else if (hasSubPulse && !hasRoar && !hasBuzz && !hasEmbers && !hasTicks) {
          rngA = synthBlockSubPulse(bL, bR, i, blkEnd, rngA, fc1, fc2, invQ1, invQ2, gL, gR, dgL, dgR, energy);
        } else if (hasTicks && !hasRoar && !hasSubPulse && !hasBuzz && !hasEmbers) {
          rngA = synthBlockTicks(bL, bR, i, blkEnd, rngA, fc1, fc2, invQ1, invQ2, gL, gR, dgL, dgR, 0.0006 * energy);
        } else {
          const roarGain = hasRoar ? 2.2 * (0.6 + 0.4 * fbm1(tMid * 6.5)) : 0;
          rngA = synthBlockGeneral(bL, bR, i, blkEnd, rngA, fc1, fc2, invQ1, invQ2, gL, gR, dgL, dgR, mixType, hasRoar, roarGain, hasSubPulse, hasBuzz, energy);
        }
        i = blkEnd;
      }
      }
    }

    // Fire ALL distinct impact peaks (debounced 110ms) with material-authentic synthesis!
    let lastImpactT = -1;
    for (let pi = 0; pi < nPts; pi++) {
      const pt = list[pi];
      if ((pt.impact || 0) < 0.72) continue;
      const tp = (pt.frame + 0.12) / fps;
      if (tp - lastImpactT < 0.11) continue;
      lastImpactT = tp;
      const peakW = layer.geometry?.width?.peak || pt.maxWidth || 16;
      const strength = clamp((0.52 + peakW / 42) * clamp(pt.impact, 0.7, 1.0), 0.45, 1.0);
      const pan = clamp(((pt.headX ?? renderWidth * 0.5) / renderWidth) * 2 - 1, -0.82, 0.82);
      const impStart = Math.max(0, Math.floor(tp * SR));
      const impEnd = fireMaterialImpact(bL, bR, mat, tp, strength, (layer.seed || 7) + pt.frame * 29, pan, durationSec);
      if (impStart < dry0) dry0 = impStart;
      if (impEnd > dry1) dry1 = impEnd;
      impacts.push({ t: tp, strength });
    }
  }

  const peakSec = impacts.length ? impacts.reduce((m, x) => (x.strength > m.strength ? x : m)).t : clipDur * 0.5;

  // UKL Dead-Work Elimination: silent dry clips skip early-space, DC block, limiter & envelope scan completely!
  if (dry0 >= dry1) {
    const envFrames = Math.max(1, Math.ceil(b.len / 441));
    _peaksCache.set(outL, new Float32Array(160));
    _activeRangeCache.set(outL, [0, 0]);
    return { ...b, impacts, peakSec, env: finalizeEnvelope(new Float32Array(envFrames), envFrames, 1e-6, 441, SR) };
  }

  const dryEnd = Math.min(b.len, dry1 + 3000);
  if (HAS_WASM_AUDIO && (dryEnd - dry0) >= 64) {
    const envFrames = Math.max(1, Math.ceil(b.len / 441));
    const fused = wasmEarlySpaceAndMasterLimit(
      bL, bR, outL, outR, b.len, dry0, dryEnd, 0.11,
      _esTL0, _esTL1, _esTL2, _esTR0, _esTR1, _esTR2,
      _esB0, _esB1, _esB2, _esA1, _esA2,
      0.92, 441, envFrames, 160
    );
    if (fused) {
      if (fused.peaks) _peaksCache.set(outL, fused.peaks);
      _activeRangeCache.set(outL, [dry0, dryEnd]);
      return { ...b, impacts, peakSec, env: finalizeEnvelope(fused.envArr, envFrames, fused.envPeak, 441, SR) };
    }
  }
  const peak = earlySpaceAndDcBlock(bL, bR, outL, outR, 0.11, dry0, dryEnd);
  const stats = masterLimitPass2(outL, outR, b.len, peak, 0.92, {
    start: dry0, end: dryEnd, wantEnv: true, envHop: 441, sr: SR, peaksBars: 160
  });
  if (stats.peaks) _peaksCache.set(outL, stats.peaks);
  _activeRangeCache.set(outL, [dry0, dryEnd]);
  return { ...b, impacts, peakSec, env: stats.env };
  } finally {
    if (pinned) unpinWasmArena();
    if (!dryReentrant) _dryInUse = false;
  }
}

const _LP180_B = Math.exp((-TWO_PI * 180) / SR);
const _LP180_A = 1 - _LP180_B;

// @section mix_dry_subboost_dc_ch | 单声道融合 180Hz 低频增强、总线混音与直流阻断微内核
function mixDrySubBoostDcCh(src, bus, dst, wet0, wet1, comp, hasBus) {
  const bLp = _LP180_B, aLp = _LP180_A;
  let peak = 0, s1 = 0, s2 = 0, x1 = 0, y1 = 0;
  if (hasBus) {
    for (let i = wet0; i < wet1; i++) {
      const dv = src[i];
      s1 = aLp * dv + bLp * s1;
      s2 = aLp * s1 + bLp * s2;
      const x = dv * 0.92 + s2 * 0.10 + bus[i] * comp;
      const dc = x - x1 + 0.996 * y1; x1 = x; y1 = dc;
      dst[i] = dc;
      const a = dc < 0 ? -dc : dc;
      if (a > peak) peak = a;
    }
  } else {
    for (let i = wet0; i < wet1; i++) {
      const dv = src[i];
      s1 = aLp * dv + bLp * s1;
      s2 = aLp * s1 + bLp * s2;
      const x = dv * 0.92 + s2 * 0.10;
      const dc = x - x1 + 0.996 * y1; x1 = x; y1 = dc;
      dst[i] = dc;
      const a = dc < 0 ? -dc : dc;
      if (a > peak) peak = a;
    }
  }
  if (!(y1 <= 1e38 && y1 >= -1e38) || !(peak <= 1e38)) {
    s1 = 0; s2 = 0; x1 = 0; y1 = 0; peak = 0;
    for (let i = wet0; i < wet1; i++) {
      let dv = src[i];
      if (!(dv <= 1e38 && dv >= -1e38)) dv = 0;
      s1 = aLp * dv + bLp * s1;
      s2 = aLp * s1 + bLp * s2;
      let x = dv * 0.92 + s2 * 0.10 + (hasBus ? bus[i] * comp : 0);
      if (!(x <= 1e38 && x >= -1e38)) x = 0;
      const dc = x - x1 + 0.996 * y1; x1 = x; y1 = dc;
      dst[i] = dc;
      const a = dc < 0 ? -dc : dc;
      if (a > peak) peak = a;
    }
  }
  return peak;
}

// @section mix_sub_core_bus_dc_ch | 单声道分频三路混音与直流阻断微内核
function mixSubCoreBusDcCh(sub, core, bus, dst, wet0, wet1, comp, hasBus) {
  let peak = 0, x1 = 0, y1 = 0;
  if (hasBus) {
    for (let i = wet0; i < wet1; i++) {
      const x = sub[i] * 1.02 + core[i] * 0.92 + bus[i] * comp;
      const d = x - x1 + 0.996 * y1; x1 = x; y1 = d;
      dst[i] = d;
      const a = d < 0 ? -d : d;
      if (a > peak) peak = a;
    }
  } else {
    for (let i = wet0; i < wet1; i++) {
      const x = sub[i] * 1.02 + core[i] * 0.92;
      const d = x - x1 + 0.996 * y1; x1 = x; y1 = d;
      dst[i] = d;
      const a = d < 0 ? -d : d;
      if (a > peak) peak = a;
    }
  }
  if (!(y1 <= 1e38 && y1 >= -1e38) || !(peak <= 1e38)) {
    x1 = 0; y1 = 0; peak = 0;
    for (let i = wet0; i < wet1; i++) {
      let x = sub[i] * 1.02 + core[i] * 0.92 + (hasBus ? bus[i] * comp : 0);
      if (!(x <= 1e38 && x >= -1e38)) x = 0;
      const d = x - x1 + 0.996 * y1; x1 = x; y1 = d;
      dst[i] = d;
      const a = d < 0 ? -d : d;
      if (a > peak) peak = a;
    }
  }
  return peak;
}

// @section compose_audio | 分频保护下零分配与活动窗口裁剪的元素及特性总线组合
export function composeAudio(dry, wired, elementIds) {
  const n = Number.isFinite(dry?.len) && dry.len >= 0
    ? dry.len
    : Math.min(dry?.L?.length || 0, dry?.R?.length || 0);
  if (!wired.length && !elementIds.length) {
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    const srcL = dry.L;
    const srcR = dry.R;
    let scrubbed = false;
    for (let i = 0; i < n; i++) {
      let vl = srcL[i];
      if (!Number.isFinite(vl)) { vl = 0; scrubbed = true; }
      else if (vl < -1) { vl = -1; scrubbed = true; }
      else if (vl > 1) { vl = 1; scrubbed = true; }
      let vr = srcR[i];
      if (!Number.isFinite(vr)) { vr = 0; scrubbed = true; }
      else if (vr < -1) { vr = -1; scrubbed = true; }
      else if (vr > 1) { vr = 1; scrubbed = true; }
      L[i] = vl;
      R[i] = vr;
    }
    const cachedDryPeaks = !scrubbed ? _peaksCache.get(dry.L) : null;
    if (cachedDryPeaks) _peaksCache.set(L, new Float32Array(cachedDryPeaks));
    return { L, R };
  }

  const cachedRange = _activeRangeCache.get(dry.L);
  const d0 = cachedRange ? cachedRange[0] : 0;
  const d1 = cachedRange ? cachedRange[1] : n;

  // UKL Dead-Work Elimination: completely silent dry clips with only known non-generator traits produce exact silence
  if (d0 >= d1 && (!dry.impacts || dry.impacts.length === 0) && !envelopeActiveRange(dry.env, n)) {
    let allSafeSilent = true;
    for (let i = 0; i < wired.length; i++) {
      const tid = resolveTraitAudioKey(wired[i].audioTraitId || wired[i].traitId);
      if (tid && !_SILENT_SAFE_TRAITS.has(tid)) { allSafeSilent = false; break; }
    }
    if (allSafeSilent) {
      const L = new Float32Array(n), R = new Float32Array(n);
      _peaksCache.set(L, new Float32Array(160));
      return { L, R };
    }
  }

  const reentrant = _composeInUse;
  if (!reentrant) _composeInUse = true;
  let pinned = false;
  const alloc = (slot, zero = false) => (reentrant ? new Float32Array(n) : getScratchF32(slot, n, zero));
  try {
    pinned = !reentrant && pinWasmArena(n);
    let hasInsert = false, needsMid = elementIds.length > 0;
    for (let i = 0; i < wired.length; i++) {
      const tid = resolveTraitAudioKey(wired[i].audioTraitId || wired[i].traitId);
      const fx = tid ? TRAIT_AUDIO_FX[tid] : null;
      if (!fx) continue;
      if (fx.kind === "insert") { hasInsert = true; needsMid = true; }
      else if (!_NO_MID_TRAITS.has(tid)) needsMid = true;
    }

    let sub0 = d0;
    let sub1 = d0 < d1 ? Math.min(n, d1 + 1024) : d0;
    // UKL Deep Shortcut: when no element/insert/mid-reading trait is wired, skip crossoverSplit entirely
    // and fuse the 180Hz sub-boost (dry*0.92 + sub*0.10) directly into final mix!
    const skipCrossover = !needsMid;
    const subL = alloc(0);
    const subR = alloc(1);
    const midL = skipCrossover ? dry.L : alloc(2);
    const midR = skipCrossover ? dry.R : alloc(3);
    if (!skipCrossover && sub0 < sub1) {
      crossoverSplit(dry.L, dry.R, 180, SR, { lowL: subL, lowR: subR, highL: midL, highR: midR }, sub0, sub1);
    }

    let core0 = sub0, core1 = sub1;
    let coreL, coreR;
    if (elementIds.length && sub0 < sub1) {
      coreL = alloc(4); coreR = alloc(5);
      const blend = clamp(0.42 / Math.sqrt(elementIds.length), 0.20, 0.44);
      const oneMinusBlend = 1 - blend;
      if (elementIds.length === 1) {
        const kit = resolveElementKit(elementIds[0]);
        if (kit) {
          let e0 = sub0, e1 = sub1;
          if (kit.id === "holy") {
            if (sub0 > 0) { midL.fill(0, 0, sub0); midR.fill(0, 0, sub0); }
            if (sub1 < n) { midL.fill(0, sub1, n); midR.fill(0, sub1, n); }
            e0 = 0; e1 = n;
          } else {
            e1 = kit.id === "void"
              ? Math.min(n, Math.ceil(sub1 / 0.78) + 512)
              : Math.min(n, sub1 + (kit.id === "ice" ? Math.ceil(0.35 * SR) : (kit.id === "venom" ? 1024 : 512)));
            if (e1 > sub1) { midL.fill(0, sub1, e1); midR.fill(0, sub1, e1); }
          }
          // Fused blend directly into coreL/coreR (zero tL/tR scratch, zero second pass!)
          kit.colorAudio(midL, midR, 0.82, coreL, coreR, e0, e1, blend);
          core0 = e0; core1 = e1;
        } else {
          coreL.set(midL.subarray(sub0, sub1), sub0);
          coreR.set(midR.subarray(sub0, sub1), sub0);
        }
      } else {
        if (sub0 > 0) { midL.fill(0, 0, sub0); midR.fill(0, 0, sub0); }
        if (sub1 < n) { midL.fill(0, sub1, n); midR.fill(0, sub1, n); }
        const tL = alloc(6, true), tR = alloc(7, true);
        const cTmpL = alloc(14), cTmpR = alloc(15);
        const w = 1 / elementIds.length;
        for (const id of elementIds) {
          const kit = resolveElementKit(id);
          if (!kit) continue;
          const c = kit.colorAudio(midL, midR, 0.82, cTmpL, cTmpR, 0, n);
          const cL = c.L, cR = c.R;
          if (!(HAS_WASM_AUDIO && n >= 256 && wasmVecAddScaledStereo(tL, tR, cL, cR, 0, n, w))) {
            for (let i = 0; i < n; i++) { tL[i] += cL[i] * w; tR[i] += cR[i] * w; }
          }
        }
        if (!(HAS_WASM_AUDIO && n >= 256 && wasmVecMix2Stereo(coreL, coreR, midL, midR, tL, tR, 0, n, oneMinusBlend, blend))) {
          for (let i = 0; i < n; i++) {
            coreL[i] = midL[i] * oneMinusBlend + tL[i] * blend;
            coreR[i] = midR[i] * oneMinusBlend + tR[i] * blend;
          }
        }
        core0 = 0; core1 = n;
      }
    } else if (hasInsert) {
      coreL = alloc(4); coreR = alloc(5);
      if (sub0 < sub1) {
        coreL.set(midL.subarray(sub0, sub1), sub0);
        coreR.set(midR.subarray(sub0, sub1), sub0);
      }
    } else {
      coreL = midL; coreR = midR;
    }

    // Traits that read full core/mid outside [core0, core1] need clean zero margins
    const ensureFullCoreAndSub = () => {
      if (core0 > 0) { coreL.fill(0, 0, core0); coreR.fill(0, 0, core0); }
      if (core1 < n) { coreL.fill(0, core1, n); coreR.fill(0, core1, n); }
      if (sub0 > 0) {
        subL.fill(0, 0, sub0); subR.fill(0, 0, sub0);
        if (!skipCrossover) { midL.fill(0, 0, sub0); midR.fill(0, 0, sub0); }
      }
      if (sub1 < n) {
        subL.fill(0, sub1, n); subR.fill(0, sub1, n);
        if (!skipCrossover) { midL.fill(0, sub1, n); midR.fill(0, sub1, n); }
      }
      core0 = 0; core1 = n;
      sub0 = 0; sub1 = n;
    };

    const meta = { env: dry.env, impacts: dry.impacts, peakSec: dry.peakSec, durationSec: dry.durationSec, seed: 9173 };
    let busL = null, busR = null;
    let bus0 = n, bus1 = 0;
    let busGainMul = 1;
    let sends = 0;
    const singleSendNoElem = !elementIds.length && wired.length === 1 && getTraitAudioFx(wired[0].audioTraitId || wired[0].traitId)?.kind === "send";

    if (!singleSendNoElem) {
      busL = alloc(8, true);
      busR = alloc(9, true);
    }

    for (let idx = 0; idx < wired.length; idx++) {
      const wt = wired[idx];
      const tid = resolveTraitAudioKey(wt.audioTraitId || wt.traitId);
      const fx = tid ? TRAIT_AUDIO_FX[tid] : null;
      if (!fx) continue;
      if (tid === "power_outline") {
        if (!skipCrossover) {
          if (sub0 > 0) { midL.fill(0, 0, sub0); midR.fill(0, 0, sub0); }
          if (sub1 < n) { midL.fill(0, sub1, n); midR.fill(0, sub1, n); }
        }
      } else if (!_RANGE_AWARE_TRAITS.has(tid)) {
        ensureFullCoreAndSub();
      }
      const ctx = {
        midL, midR, coreL, coreR, subL, subR,
        meta: { ...meta, seed: meta.seed + idx * 131 },
        elemKit: wt.elementId ? resolveElementKit(wt.elementId) : null,
        params: wt.params || {},
        alloc,
        act0: fx.kind === "insert" ? core0 : sub0,
        act1: fx.kind === "insert" ? core1 : sub1,
        expandCore(a0, a1) {
          if (a0 >= a1) return;
          if (core0 >= core1) { core0 = a0; core1 = a1; }
          else {
            if (a0 < core0) core0 = a0;
            if (a1 > core1) core1 = a1;
          }
        }
      };
      if (fx.kind === "insert") { fx.apply(ctx); continue; }
      const out = fx.apply(ctx);
      if (!out || !out.L || !out.R) continue;
      sends++;
      const g = out.gain ?? 0.55;
      const oL = out.L, oR = out.R;
      const lim = Math.min(n, oL.length, oR.length);
      const o0 = out.a0 != null && out.a0 > 0 ? out.a0 : 0;
      const o1 = out.a1 != null && out.a1 < lim ? out.a1 : lim;
      if (singleSendNoElem && lim >= n) {
        // UKL Zero-Copy Shortcut: alias single send output directly as bus!
        busL = oL; busR = oR; busGainMul = g;
        bus0 = o0; bus1 = o1;
      } else if (o0 < o1) {
        if (!busL) { busL = alloc(8, true); busR = alloc(9, true); }
        if (o0 < bus0) bus0 = o0;
        if (o1 > bus1) bus1 = o1;
        if (!(HAS_WASM_AUDIO && (o1 - o0) >= 256 && wasmVecAddScaledStereo(busL, busR, oL, oR, o0, o1, g))) {
          for (let i = o0; i < o1; i++) { busL[i] += oL[i] * g; busR[i] += oR[i] * g; }
        }
      }
    }

    if (elementIds.length) {
      const invSq = 1 / Math.sqrt(elementIds.length);
      const bed = 0.20 * invSq, hit = 0.34 * invSq;
      for (let idx = 0; idx < elementIds.length; idx++) {
        const kit = resolveElementKit(elementIds[idx]);
        if (!kit) continue;
        addEnvelopeFollowedBed(busL, busR, kit, dry.env, bed, idx * 0.37);
        addElementImpactHits(busL, busR, kit, dry.impacts, hit, meta.seed + 777 + idx * 53);
      }
      if (d0 < d1) {
        if (d0 < bus0) bus0 = d0;
        if (d1 > bus1) bus1 = d1;
      }
      const envRange = envelopeActiveRange(dry.env, n);
      if (envRange) {
        if (envRange[0] < bus0) bus0 = envRange[0];
        if (envRange[1] > bus1) bus1 = envRange[1];
      }
      for (let i = 0; i < dry.impacts.length; i++) {
        const hs0 = Math.max(0, Math.floor(dry.impacts[i].t * SR));
        const hs1 = Math.min(n, Math.ceil((dry.impacts[i].t + 0.42) * SR));
        if (hs0 < bus0) bus0 = hs0;
        if (hs1 > bus1) bus1 = hs1;
      }
    }

    const comp = (1 / Math.sqrt(Math.max(1, sends * 0.72 + elementIds.length * 0.25))) * busGainMul;
    if (busL && bus0 < bus1) {
      for (let i = 0; i < dry.impacts.length; i++) {
        const im = dry.impacts[i];
        if (im.strength >= 0.7) duckRegion(busL, busR, im.t, Math.min(dry.durationSec, im.t + 0.032), 0.34, SR);
      }
    }

    // Compute exact union active window [wet0, wet1) and clean any unwritten margins on sub/core
    let wet0 = n, wet1 = 0;
    if (sub0 < sub1) { if (sub0 < wet0) wet0 = sub0; if (sub1 > wet1) wet1 = sub1; }
    if (core0 < core1) { if (core0 < wet0) wet0 = core0; if (core1 > wet1) wet1 = core1; }
    if (bus0 < bus1) { if (bus0 < wet0) wet0 = bus0; if (bus1 > wet1) wet1 = bus1; }
    const slab = new Float32Array(n * 2);
    const L = slab.subarray(0, n), R = slab.subarray(n);
    if (wet0 >= wet1) {
      _peaksCache.set(L, new Float32Array(160));
      return { L, R };
    }
    wet1 = Math.min(n, wet1 + 2500);
    if (busL && singleSendNoElem) {
      if (bus0 > wet0) { busL.fill(0, wet0, Math.min(bus0, wet1)); busR.fill(0, wet0, Math.min(bus0, wet1)); }
      if (bus1 < wet1) { busL.fill(0, Math.max(bus1, wet0), wet1); busR.fill(0, Math.max(bus1, wet0), wet1); }
    }

    const hasBus = busL !== null && bus0 < bus1;
    let peak;
    if (skipCrossover) {
      if (HAS_WASM_AUDIO && (wet1 - wet0) >= 64) {
        const wPeaks = wasmMixDrySubBoostAndLimit(dry.L, dry.R, busL, busR, L, R, n, wet0, wet1, comp, hasBus, _LP180_A, _LP180_B, 0.92, 160);
        if (wPeaks) {
          _peaksCache.set(L, wPeaks);
          return { L, R };
        }
      }
      const pL = mixDrySubBoostDcCh(dry.L, busL, L, wet0, wet1, comp, hasBus);
      const pR = mixDrySubBoostDcCh(dry.R, busR, R, wet0, wet1, comp, hasBus);
      peak = pR > pL ? pR : pL;
    } else {
      if (sub0 > wet0) { subL.fill(0, wet0, Math.min(sub0, wet1)); subR.fill(0, wet0, Math.min(sub0, wet1)); }
      if (sub1 < wet1) { subL.fill(0, Math.max(sub1, wet0), wet1); subR.fill(0, Math.max(sub1, wet0), wet1); }
      if (coreL !== midL || core0 !== sub0 || core1 !== sub1) {
        if (core0 > wet0) { coreL.fill(0, wet0, Math.min(core0, wet1)); coreR.fill(0, wet0, Math.min(core0, wet1)); }
        if (core1 < wet1) { coreL.fill(0, Math.max(core1, wet0), wet1); coreR.fill(0, Math.max(core1, wet0), wet1); }
      } else {
        if (sub0 > wet0) { midL.fill(0, wet0, Math.min(sub0, wet1)); midR.fill(0, wet0, Math.min(sub0, wet1)); }
        if (sub1 < wet1) { midL.fill(0, Math.max(sub1, wet0), wet1); midR.fill(0, Math.max(sub1, wet0), wet1); }
      }
      if (HAS_WASM_AUDIO && (wet1 - wet0) >= 64) {
        const wPeaks = wasmMixSubCoreBusAndLimit(subL, subR, coreL, coreR, busL, busR, L, R, n, wet0, wet1, comp, hasBus, 0.92, 160);
        if (wPeaks) {
          _peaksCache.set(L, wPeaks);
          return { L, R };
        }
      }
      const pL = mixSubCoreBusDcCh(subL, coreL, busL, L, wet0, wet1, comp, hasBus);
      const pR = mixSubCoreBusDcCh(subR, coreR, busR, R, wet0, wet1, comp, hasBus);
      peak = pR > pL ? pR : pL;
    }

    const stats = masterLimitPass2(L, R, n, peak, 0.92, { start: wet0, end: wet1, peaksBars: 160 });
    if (stats.peaks) _peaksCache.set(L, stats.peaks);
    return { L, R };
  } finally {
    if (pinned) unpinWasmArena();
    if (!reentrant) _composeInUse = false;
  }
}

// @section bake_clip_audio | 烘焙全片干湿立体声轨道与自定义音效钩子
export function bakeClipAudio(render, project, registry) {
  const t0 = performance.now();
  const dry = buildDryStem(render, project, registry);
  const wired = [];
  const elementIds = new Set();
  const customAudioHooks = [];
  const kitOf = id => registry.get("element", id)?.audioKit || id;

  for (const layer of project.layers) {
    if (layer.hidden) continue;
    if (layer.kind === "body" && layer.bodyId) {
      const bdef = registry.get("body", layer.bodyId);
      if (typeof bdef?.audioFx === "function") customAudioHooks.push({ fn: bdef.audioFx, params: {}, seedOffset: 17 });
    }
    if (layer.kind !== "body" && layer.textureId) {
      const tdef = registry.get("texture", layer.textureId);
      if (typeof tdef?.audioFx === "function") customAudioHooks.push({ fn: tdef.audioFx, params: {}, seedOffset: 29 });
    }
    if (layer.elementId) {
      const edef = registry.get("element", layer.elementId);
      if (typeof edef?.audioFx === "function") customAudioHooks.push({ fn: edef.audioFx, params: {}, seedOffset: 43 });
      elementIds.add(kitOf(layer.elementId));
    }
    for (const slot of layer.traits || []) {
      const def = registry.get("trait", slot.traitId);
      if (!def) continue;
      const elId = slot.elementId || layer.elementId || null;
      if (slot.elementId) elementIds.add(kitOf(slot.elementId));
      const p = traitParams(def, slot);
      const audioTraitId = def.audioTraitId || def.baseTraitId || slot.traitId;
      if (typeof def.audioFx === "function" && !getTraitAudioFx(audioTraitId)) {
        customAudioHooks.push({ fn: def.audioFx, params: p, seedOffset: 67 });
      }
      wired.push({ instanceId: `${layer.id}:${slot.instanceId}`, traitId: slot.traitId, audioTraitId, elementId: elId ? kitOf(elId) : null, params: p });
    }
  }

  const wet = composeAudio(dry, wired, [...elementIds]);
  let wetPeaks = _peaksCache.get(wet.L) || null;

  // Mix any AI-generated bespoke `audioFx(L, R, ctx)` hooks safely with NaN guard & limiter
  if (customAudioHooks.length) {
    const n = dry.len;
    const reentrant = _customAudioInUse;
    if (!reentrant) _customAudioInUse = true;
    let pinned = false;
    const allocHook = slot => (reentrant ? new Float32Array(n) : getScratchF32(slot, n, true));
    try {
      pinned = !reentrant && pinWasmArena(n);
      const busL = allocHook(10), busR = allocHook(11);
      let activeHooks = 0;
      for (let idx = 0; idx < customAudioHooks.length; idx++) {
        const h = customAudioHooks[idx];
        const cL = allocHook(12), cR = allocHook(13);
        const seed = 9173 + idx * 197 + h.seedOffset;
        try {
          h.fn(cL, cR, {
            sr: SR,
            durationSec: dry.durationSec,
            impacts: dry.impacts,
            peakSec: dry.peakSec,
            env: dry.env,
            seed,
            rng: mulberry32(seed),
            params: h.params || {}
          });
          let peak = 0;
          for (let i = 0; i < n; i++) {
            let vl = cL[i];
            vl = (vl * 0 === 0) ? (vl < -2 ? -2 : (vl > 2 ? 2 : vl)) : 0;
            let vr = cR[i];
            vr = (vr * 0 === 0) ? (vr < -2 ? -2 : (vr > 2 ? 2 : vr)) : 0;
            cL[i] = vl; cR[i] = vr;
            const al = vl < 0 ? -vl : vl;
            const ar = vr < 0 ? -vr : vr;
            const a = al > ar ? al : ar;
            if (a > peak) peak = a;
          }
          if (peak > 1e-4) {
            masterLimit(cL, cR, 0.85);
            for (let i = 0; i < n; i++) { busL[i] += cL[i]; busR[i] += cR[i]; }
            activeHooks++;
          }
        } catch {}
      }
      if (activeHooks > 0) {
        const g = 0.65 / Math.sqrt(activeHooks);
        const wL = wet.L, wR = wet.R;
        let xL1 = 0, yL1 = 0, xR1 = 0, yR1 = 0, peak = 0;
        for (let i = 0; i < n; i++) {
          let xL = wL[i] * 0.72 + busL[i] * g;
          if (xL * 0 !== 0) xL = 0;
          const dL = xL - xL1 + 0.996 * yL1; xL1 = xL; yL1 = dL;
          wL[i] = dL;
          let xR = wR[i] * 0.72 + busR[i] * g;
          if (xR * 0 !== 0) xR = 0;
          const dR = xR - xR1 + 0.996 * yR1; xR1 = xR; yR1 = dR;
          wR[i] = dR;
          const al = dL < 0 ? -dL : dL;
          const ar = dR < 0 ? -dR : dR;
          const a = al > ar ? al : ar;
          if (a > peak) peak = a;
        }
        wetPeaks = masterLimitPass2(wL, wR, n, peak, 0.92, { peaksBars: 160 }).peaks;
      }
    } finally {
      if (pinned) unpinWasmArena();
      if (!reentrant) _customAudioInUse = false;
    }
  }

  return {
    durationSec: dry.durationSec,
    impacts: dry.impacts,
    dryL: dry.L, dryR: dry.R,
    wetL: wet.L, wetR: wet.R,
    dryPeaks: _peaksCache.get(dry.L) || buildWavePeaks(dry.L, dry.R, 160),
    wetPeaks: wetPeaks || buildWavePeaks(wet.L, wet.R, 160),
    bakeMs: performance.now() - t0
  };
}
