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
  SR, POW072_LUT, POW082_LUT, addChestKick, addSubCannon, addTransientCrack,
  buildWavePeaks, clamp, createStereo, crossoverSplit, duckRegion, extractEnvelope,
  fastSin, fastSinSmall, fastTanh, fbm1, getScratchF32, lerp, lutPowFromSqrt, masterLimit, mulberry32
} from "./dsp_core.js";
import { addElementImpactHits, addEnvelopeFollowedBed, getElementKit } from "./element_kits.js";
import { TRAIT_AUDIO_FX } from "./trait_fx.js";
import { traitParams } from "../core/pipeline.js";

const TWO_PI = Math.PI * 2;
const INV_2_32 = 1 / 4294967296;
const PI_OVER_SR = Math.PI / SR;

// Reusable 4096-sample ring buffers for single-pass early reflection space (16KB, L1 resident)
const _esRingL = new Float32Array(4096);
const _esRingR = new Float32Array(4096);
let _composeInUse = false;
let _customAudioInUse = false;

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

// @section add_modal_ring | 模态金属与晶体谐振器（阻尼复振荡器零三角调用）
/** Modal physical resonator for authentic metallic / crystalline rings */
function addModalRing(L, R, t0, hz, ratios, dur, gain, pan, decayBase = 7.5) {
  const s0 = Math.floor(t0 * SR), len = Math.floor(dur * SR);
  const i0 = s0 < 0 ? -s0 : 0;
  const i1 = s0 + len > L.length ? L.length - s0 : len;
  if (i0 >= i1) return;
  const panAng = ((pan + 1) * Math.PI) * 0.25;
  const gL = gain * Math.cos(panAng) * 1.41;
  const gR = gain * Math.sin(panAng) * 1.41;
  const nModes = ratios.length;
  const inv35 = 1 / 35;

  // Per-partial damped oscillator recurrence: zero Math.sin / Math.exp inside sample loop
  for (let k = 0; k < nModes; k++) {
    const amp = 1 / (1 + k * 1.15);
    const dec = decayBase * (1 + k * 0.55);
    const wStep = (TWO_PI * hz * ratios[k]) / SR;
    const dStep = Math.exp(-dec / SR);
    const dr = Math.cos(wStep) * dStep;
    const di = Math.sin(wStep) * dStep;
    const initEnv = i0 > 0 ? Math.exp((-dec * i0) / SR) : 1;
    let re = Math.cos(wStep * i0) * initEnv;
    let im = Math.sin(wStep * i0) * initEnv;
    const aL = amp * gL, aR = amp * gR;
    const atkEnd = i1 < 35 ? i1 : 35;
    for (let i = i0; i < atkEnd; i++) {
      const idx = s0 + i;
      const atk = i * inv35;
      L[idx] += im * atk * aL;
      R[idx] += im * atk * aR;
      const nre = re * dr - im * di;
      im = re * di + im * dr;
      re = nre;
    }
    for (let i = atkEnd > i0 ? atkEnd : i0; i < i1; i++) {
      const idx = s0 + i;
      L[idx] += im * aL;
      R[idx] += im * aR;
      const nre = re * dr - im * di;
      im = re * di + im * dr;
      re = nre;
    }
  }
}

// @section add_arc_snap | 高压电弧击穿瞬态合成（几何衰减与查表加速）
/** Short dielectric whip-zap for high-voltage arc impacts */
function addArcSnap(L, R, t0, strength, seed, pan) {
  const rng = mulberry32(seed);
  const panAng = ((pan + 1) * Math.PI) * 0.25;
  const gL = Math.cos(panAng) * 1.41;
  const gR = Math.sin(panAng) * 1.41;
  // Primary 12ms dielectric breakdown chirp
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
    const v = (fastTanh(fastSin(ph) * 2.5) * 0.65 + (rng() * 2 - 1) * 0.35) * env * 0.62 * strength;
    L[idx] += v * gL;
    R[idx] += v * gR;
  }
  // 3 staggered whip micro-crackles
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

// @section fire_material_impact | 按物理材质分发命中瞬态合成
/** Material-specific impact synthesizer (ZERO generic kick-on-everything!) */
function fireMaterialImpact(L, R, mat, tp, strength, seed, pan, durSec) {
  const rng = mulberry32(seed);
  const style = mat.impactStyle || "steel";
  if (style === "steel") {
    addTransientCrack(L, R, tp, 0.016, 0.52 * strength, seed + 11, pan * 0.6);
    addChestKick(L, R, tp, 310, 68, 0.11, 0.56 * strength, 1.8, pan * 0.35);
    addModalRing(L, R, tp + 0.002, mat.ringHz * lerp(0.95, 1.06, rng()), mat.ratios, 0.38, 0.18 * strength, pan, 8.5);
  } else if (style === "air") {
    addChestKick(L, R, tp, 195, 58, 0.15, 0.44 * strength, 1.1, pan * 0.4);
  } else if (style === "arc") {
    addArcSnap(L, R, tp, strength, seed + 31, pan);
  } else if (style === "flame") {
    addChestKick(L, R, tp, 210, 48, 0.24, 0.62 * strength, 1.6, pan * 0.3);
    addSubCannon(L, R, tp + 0.008, 76, 36, 0.34, 0.42 * strength);
  } else if (style === "glass") {
    addTransientCrack(L, R, tp, 0.012, 0.48 * strength, seed + 17, pan * 0.7);
    addChestKick(L, R, tp, 420, 115, 0.07, 0.32 * strength, 1.3, pan * 0.3);
    for (let k = 0; k < 4; k++) {
      const fz = mat.ringHz * lerp(0.75, 1.65, rng());
      const sp = clamp(pan + (rng() - 0.5) * 0.85, -0.9, 0.9);
      addModalRing(L, R, tp + k * 0.014, fz, mat.ratios, 0.26, 0.12 * strength, sp, 11.5);
    }
  } else if (style === "gravity") {
    duckRegion(L, R, Math.max(0, tp - 0.024), tp, 0.12, SR);
    addSubCannon(L, R, tp, 92, 26, 0.62, 0.82 * strength);
    addModalRing(L, R, tp + 0.006, 155, [1, 1.49, 2.02], 0.55, 0.16 * strength, pan * 0.4, 4.8);
  } else if (style === "blast") {
    duckRegion(L, R, Math.max(0, tp - 0.028), tp, 0.08, SR);
    addTransientCrack(L, R, tp, 0.026, 0.68 * strength, seed + 41, pan * 0.35);
    addChestKick(L, R, tp, 340, 44, 0.28, 0.84 * strength, 2.2, pan * 0.2);
    addSubCannon(L, R, tp + 0.004, 68, 24, Math.min(0.78, Math.max(0.35, durSec - tp)), 0.78 * strength);
  }
}

// @section add_early_space | 单遍环形缓冲早期反射空间（零大数组分配）
/** Subtle stereo early-reflection space (prevents flat/plastic dry mono feel) */
function addEarlySpace(L, R, wetGain = 0.11) {
  const n = L.length;
  const tL0 = Math.floor(0.011 * SR), tL1 = Math.floor(0.023 * SR), tL2 = Math.floor(0.037 * SR);
  const tR0 = Math.floor(0.015 * SR), tR1 = Math.floor(0.029 * SR), tR2 = Math.floor(0.043 * SR);
  // Biquad lowpass 3200Hz Q=0.7 fused directly into single pass
  const w0 = (TWO_PI * 3200) / SR;
  const cosw = Math.cos(w0), sinw = Math.sin(w0);
  const alpha = sinw / (2 * 0.7);
  const invA0 = 1 / (1 + alpha);
  const b0 = ((1 - cosw) * 0.5) * invA0;
  const b1 = (1 - cosw) * invA0;
  const b2 = b0;
  const a1 = (-2 * cosw) * invA0;
  const a2 = (1 - alpha) * invA0;

  let zL1 = 0, zL2 = 0, zR1 = 0, zR2 = 0;
  const ringL = _esRingL, ringR = _esRingR;
  for (let i = 0; i < n; i++) {
    const inL = L[i], inR = R[i];
    const wi = i & 4095;
    ringL[wi] = inL;
    ringR[wi] = inR;

    let sL = 0, sR = 0;
    if (i >= tL0) {
      sL = ringR[(i - tL0) & 4095] * 0.52;
      if (i >= tL1) {
        sL += ringR[(i - tL1) & 4095] * 0.34;
        if (i >= tL2) sL += ringR[(i - tL2) & 4095] * 0.20;
      }
    }
    if (i >= tR0) {
      sR = ringL[(i - tR0) & 4095] * 0.52;
      if (i >= tR1) {
        sR += ringL[(i - tR1) & 4095] * 0.34;
        if (i >= tR2) sR += ringL[(i - tR2) & 4095] * 0.20;
      }
    }

    const yL = b0 * sL + zL1;
    zL1 = b1 * sL - a1 * yL + zL2;
    zL2 = b2 * sL - a2 * yL;
    L[i] = inL + yL * wetGain;

    const yR = b0 * sR + zR1;
    zR1 = b1 * sR - a1 * yR + zR2;
    zR2 = b2 * sR - a2 * yR;
    R[i] = inR + yR * wetGain;
  }
}

// @section build_dry_stem | 基于视觉遥测合成主体干声轨道（逐帧常量提纯与内联噪声）
export function buildDryStem(render, project, registry) {
  const fps = Number.isFinite(render.fps) && render.fps > 0 ? render.fps : 24;
  const frameCount = Number.isFinite(render.frameCount) && render.frameCount > 0 ? render.frameCount : 1;
  const renderWidth = Number.isFinite(render.width) && render.width > 0 ? render.width : 128;
  const clipDur = frameCount / fps;
  const durationSec = clipDur + 0.55;
  const b = createStereo(durationSec);
  const bL = b.L, bR = b.R;
  const impacts = [];

  const byLayer = new Map();
  for (let i = 0; i < render.telemetry.length; i++) {
    const t = render.telemetry[i];
    let arr = byLayer.get(t.layerId);
    if (!arr) { arr = []; byLayer.set(t.layerId, arr); }
    arr.push(t);
  }

  const fpsOverSr = fps / SR;
  const invSr = 1 / SR;
  const twoPiOverSr = TWO_PI / SR;

  for (const [layerId, list] of byLayer) {
    const layer = project.layers.find(l => l.id === layerId);
    if (!layer || !list.length) continue;
    const isBody = layer.kind === "body";
    const srcAsset = isBody
      ? registry.get("body", layer.bodyId)
      : registry.get("texture", layer.textureId);
    const mat = MATERIALS[srcAsset?.audio?.material] || MATERIALS.steel;
    list.sort((a, c) => a.frame - c.frame);

    const nPts = list.length;
    const pts = new Array(nPts);
    let maxAdv = isBody ? 1 : 8;
    for (let i = 0; i < nPts; i++) {
      const t = list[i];
      let rawEnergy;
      if (isBody) {
        rawEnergy = clamp(t.energy ?? (0.35 + (t.impact || 0) * 0.65), 0, 1);
      } else {
        const prevHead = i ? (list[i - 1].head ?? 0) : 0;
        rawEnergy = Math.max(0, (t.head ?? 0) - prevHead) * (t.length || 45);
        if (rawEnergy > maxAdv) maxAdv = rawEnergy;
      }
      pts[i] = {
        t: t.frame / fps,
        adv: rawEnergy,
        pan: clamp(((t.headX ?? renderWidth * 0.5) / renderWidth) * 2 - 1, -0.88, 0.88),
        erode: t.erode || 0
      };
    }

    const invMaxAdv = 1 / maxAdv;
    const startT = Math.max(0, pts[0].t - 0.03);
    const endT = Math.min(durationSec, pts[nPts - 1].t + 1 / fps + 0.24);
    const s0 = Math.min(b.len, Math.max(0, Math.floor(startT * SR)));
    const s1 = Math.min(b.len, Math.max(s0, Math.floor(endT * SR)));
    const t0Pts = pts[0].t;

    // Inline mulberry32 + Paul Kellet pink noise state
    let rngA = ((layer.seed || 7) * 13 + 5) >>> 0;
    let pb0 = 0, pb1 = 0, pb2 = 0, pb3 = 0, pb4 = 0, pb5 = 0, pb6 = 0;

    let lp1 = 0, bp1 = 0, lp2 = 0, bp2 = 0, brown = 0, env = 0, subPh = 0, buzzPh = 0;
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
    const lastIdx = nPts - 1;
    const fc1Lo = clamp(2 * fastSinSmall(PI_OVER_SR * fLo), 0.008, 1.15);
    const fc2Lo = clamp(2 * fastSinSmall(PI_OVER_SR * f2Lo), 0.012, 1.25);

    // Frame-chunked synthesis loop: eliminates per-sample Math.floor / clamp / branch checks
    let i = s0;
    while (i < s1) {
      const fpos0 = (i * invSr - t0Pts) * fps;
      const k = Math.floor(fpos0);
      // Last sample index staying in integer frame k (exact match with Math.floor(fpos) === k)
      let iEnd = Math.ceil((t0Pts + (k + 1) / fps) * SR);
      if (iEnd <= i) iEnd = i + 1;
      if (iEnd > s1) iEnd = s1;
      while (iEnd < s1 && Math.floor((iEnd * invSr - t0Pts) * fps) === k) iEnd++;
      while (iEnd > i + 1 && Math.floor(((iEnd - 1) * invSr - t0Pts) * fps) !== k) iEnd--;

      const ka = k < 0 ? 0 : (k > lastIdx ? lastIdx : k);
      const kc = k + 1 < 0 ? 0 : (k + 1 > lastIdx ? lastIdx : k + 1);
      const ptA = pts[ka], ptC = pts[kc];

      const constPan = ptA.pan === ptC.pan;
      let pCos, pSin, pCosD = 1, pSinD = 0;
      if (constPan) {
        const ang = ((ptA.pan + 1) * Math.PI) * 0.25;
        pCos = Math.cos(ang);
        pSin = Math.sin(ang);
      } else {
        const frInit = clamp(fpos0 - k);
        const panInit = ptA.pan + (ptC.pan - ptA.pan) * frInit;
        const ang = ((panInit + 1) * Math.PI) * 0.25;
        pCos = Math.cos(ang);
        pSin = Math.sin(ang);
        const dAng = ((ptC.pan - ptA.pan) * Math.PI * 0.25) * fpsOverSr;
        pCosD = Math.cos(dAng);
        pSinD = Math.sin(dAng);
      }

      const fullyOutside = fpos0 > nPts || (k < -1);
      const fullyInside = k >= 0 && k < nPts;
      const constEnergy = fullyOutside || (fullyInside && ptA.adv === ptC.adv);
      let cEnergy = 0, cTarget0 = 0, cFc1 = fc1Lo, cFc2 = fc2Lo;
      if (constEnergy && fullyInside) {
        const e = clamp(ptA.adv * invMaxAdv);
        cEnergy = e;
        if (e > 0) {
          const se = Math.sqrt(e);
          cTarget0 = lutPowFromSqrt(POW072_LUT, se);
          const f1 = fLo + fSpan * lutPowFromSqrt(POW082_LUT, se);
          const f2 = f2Lo + f2Span * (se * Math.sqrt(se));
          cFc1 = clamp(2 * fastSinSmall(PI_OVER_SR * f1), 0.008, 1.15);
          cFc2 = clamp(2 * fastSinSmall(PI_OVER_SR * f2), 0.012, 1.25);
        }
      }

      // Ultra-fast inner loop when material has no extra generators and energy/pan are constant
      if (!hasExtra && constEnergy && constPan && ptA.erode === ptC.erode) {
        const target = fullyInside ? cTarget0 * (1 - 0.55 * ptA.erode) : 0;
        const fc1 = cFc1, fc2 = cFc2;
        const gL = matGain141 * pCos, gR = matGain141 * pSin;
        for (; i < iEnd; i++) {
          env += (target - env) * (target > env ? 0.018 : 0.0008);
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

          const sigEnv = (bp1 * 1.35 + bp2 * 0.52) * env;
          bL[i] += sigEnv * gL;
          bR[i] += sigEnv * gR;
        }
        continue;
      }

      const advA = ptA.adv, advD = ptC.adv - ptA.adv;
      const erA = ptA.erode, erD = ptC.erode - ptA.erode;

      for (; i < iEnd; i++) {
        const t = i * invSr;
        const fpos = (t - t0Pts) * fps;
        const fr = fpos - k;
        const frC = fr < 0 ? 0 : (fr > 1 ? 1 : fr);
        let energy, target, fc1, fc2;

        if (constEnergy) {
          energy = cEnergy;
          target = fullyInside ? cTarget0 * (1 - 0.55 * (erA + erD * frC)) : 0;
          fc1 = cFc1;
          fc2 = cFc2;
        } else if (fullyInside || (fpos >= -0.4 && fpos <= nPts)) {
          const rawE = (advA + advD * frC) * invMaxAdv;
          energy = rawE < 0 ? 0 : (rawE > 1 ? 1 : rawE);
          if (energy === 0) {
            target = 0; fc1 = fc1Lo; fc2 = fc2Lo;
          } else {
            const se = Math.sqrt(energy);
            target = lutPowFromSqrt(POW072_LUT, se) * (1 - 0.55 * (erA + erD * frC));
            const f1 = fLo + fSpan * lutPowFromSqrt(POW082_LUT, se);
            const f2 = f2Lo + f2Span * (se * Math.sqrt(se));
            fc1 = clamp(2 * fastSinSmall(PI_OVER_SR * f1), 0.008, 1.15);
            fc2 = clamp(2 * fastSinSmall(PI_OVER_SR * f2), 0.012, 1.25);
          }
        } else {
          energy = 0; target = 0; fc1 = fc1Lo; fc2 = fc2Lo;
        }

        env += (target - env) * (target > env ? 0.018 : 0.0008);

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

        if (hasExtra) {
          if (hasRoar) {
            sig += brown * 2.2 * (0.6 + 0.4 * fbm1(t * 6.5));
          }
          if (hasSubPulse) {
            subPh += twoPiOverSr * (48 + energy * 14);
            sig += (fastSin(subPh) * 0.55 + fastSin(subPh * 1.07) * 0.35) * energy;
          }
          if (hasBuzz) {
            buzzPh += twoPiOverSr * (120 + energy * 65);
            sig = sig * 0.8 + fastTanh(fastSin(buzzPh) * 2.2) * 0.09 * energy;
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
          if (hasEmbers) {
            rngA = (rngA + 0x6d2b79f5) | 0;
            let rt2 = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
            rt2 = (rt2 + Math.imul(rt2 ^ (rt2 >>> 7), 61 | rt2)) ^ rt2;
            if (((rt2 ^ (rt2 >>> 14)) >>> 0) * INV_2_32 < 0.0005 * energy) {
              rngA = (rngA + 0x6d2b79f5) | 0;
              let rt3 = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
              rt3 = (rt3 + Math.imul(rt3 ^ (rt3 >>> 7), 61 | rt3)) ^ rt3;
              sig += (((rt3 ^ (rt3 >>> 14)) >>> 0) * INV_2_32 * 2 - 1) * 1.25;
            }
          }
          if (hasTicks) {
            rngA = (rngA + 0x6d2b79f5) | 0;
            let rt2 = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
            rt2 = (rt2 + Math.imul(rt2 ^ (rt2 >>> 7), 61 | rt2)) ^ rt2;
            if (((rt2 ^ (rt2 >>> 14)) >>> 0) * INV_2_32 < 0.0006 * energy) {
              rngA = (rngA + 0x6d2b79f5) | 0;
              let rt3 = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
              rt3 = (rt3 + Math.imul(rt3 ^ (rt3 >>> 7), 61 | rt3)) ^ rt3;
              sig += fastSin(TWO_PI * (3400 + ((rt3 ^ (rt3 >>> 14)) >>> 0) * INV_2_32 * 2200) * t) * 0.65;
            }
          }
        }

        const v = sig * env * matGain141;
        bL[i] += v * pCos;
        bR[i] += v * pSin;
        if (!constPan) {
          const nc = pCos * pCosD - pSin * pSinD;
          pSin = pSin * pCosD + pCos * pSinD;
          pCos = nc;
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
      fireMaterialImpact(bL, bR, mat, tp, strength, (layer.seed || 7) + pt.frame * 29, pan, durationSec);
      impacts.push({ t: tp, strength });
    }
  }

  addEarlySpace(bL, bR, 0.11);
  masterLimit(bL, bR, 0.92);
  const peakSec = impacts.length ? impacts.reduce((m, x) => (x.strength > m.strength ? x : m)).t : clipDur * 0.5;
  return { ...b, impacts, peakSec, env: extractEnvelope(bL, bR, SR, 441) };
}

// @section compose_audio | 分频保护下组合元素染色与特性总线处理
export function composeAudio(dry, wired, elementIds) {
  const n = dry.len;
  if (!wired.length && !elementIds.length) return { L: new Float32Array(dry.L), R: new Float32Array(dry.R) };

  const reentrant = _composeInUse;
  if (!reentrant) _composeInUse = true;
  const alloc = (slot, zero = false) => (reentrant ? new Float32Array(n) : getScratchF32(slot, n, zero));
  try {
    const subL = alloc(0), subR = alloc(1);
    const midL = alloc(2), midR = alloc(3);
    crossoverSplit(dry.L, dry.R, 180, SR, { lowL: subL, lowR: subR, highL: midL, highR: midR });
    const coreL = alloc(4), coreR = alloc(5);
    coreL.set(midL); coreR.set(midR);

    if (elementIds.length) {
      const blend = clamp(0.42 / Math.sqrt(elementIds.length), 0.20, 0.44);
      const oneMinusBlend = 1 - blend;
      if (elementIds.length === 1) {
        const kit = getElementKit(elementIds[0]);
        if (kit) {
          const c = kit.colorAudio(midL, midR, 0.82);
          const cL = c.L, cR = c.R;
          for (let i = 0; i < n; i++) {
            coreL[i] = coreL[i] * oneMinusBlend + cL[i] * blend;
            coreR[i] = coreR[i] * oneMinusBlend + cR[i] * blend;
          }
        }
      } else {
        const tL = alloc(6, true), tR = alloc(7, true);
        const w = 1 / elementIds.length;
        for (const id of elementIds) {
          const kit = getElementKit(id);
          if (!kit) continue;
          const c = kit.colorAudio(midL, midR, 0.82);
          const cL = c.L, cR = c.R;
          for (let i = 0; i < n; i++) { tL[i] += cL[i] * w; tR[i] += cR[i] * w; }
        }
        for (let i = 0; i < n; i++) {
          coreL[i] = coreL[i] * oneMinusBlend + tL[i] * blend;
          coreR[i] = coreR[i] * oneMinusBlend + tR[i] * blend;
        }
      }
    }

    const meta = { env: dry.env, impacts: dry.impacts, peakSec: dry.peakSec, durationSec: dry.durationSec, seed: 9173 };
    const busL = alloc(8, true), busR = alloc(9, true);
    let sends = 0;
    for (let idx = 0; idx < wired.length; idx++) {
      const wt = wired[idx];
      const fx = TRAIT_AUDIO_FX[wt.traitId];
      if (!fx) continue;
      const ctx = {
        midL, midR, coreL, coreR, subL, subR,
        meta: { ...meta, seed: meta.seed + idx * 131 },
        elemKit: wt.elementId ? getElementKit(wt.elementId) : null,
        params: wt.params || {}
      };
      if (fx.kind === "insert") { fx.apply(ctx); continue; }
      const out = fx.apply(ctx);
      if (!out || !out.L || !out.R) continue;
      sends++;
      const g = out.gain ?? 0.55;
      const oL = out.L, oR = out.R;
      const lim = Math.min(n, oL.length, oR.length);
      for (let i = 0; i < lim; i++) { busL[i] += oL[i] * g; busR[i] += oR[i] * g; }
    }

    if (elementIds.length) {
      const invSq = 1 / Math.sqrt(elementIds.length);
      const bed = 0.20 * invSq, hit = 0.34 * invSq;
      for (let idx = 0; idx < elementIds.length; idx++) {
        const kit = getElementKit(elementIds[idx]);
        if (!kit) continue;
        addEnvelopeFollowedBed(busL, busR, kit, dry.env, bed, idx * 0.37);
        addElementImpactHits(busL, busR, kit, dry.impacts, hit, meta.seed + 777 + idx * 53);
      }
    }

    const comp = 1 / Math.sqrt(Math.max(1, sends * 0.72 + elementIds.length * 0.25));
    for (let i = 0; i < dry.impacts.length; i++) {
      const im = dry.impacts[i];
      if (im.strength >= 0.7) duckRegion(busL, busR, im.t, Math.min(dry.durationSec, im.t + 0.032), 0.34, SR);
    }
    const L = new Float32Array(n), R = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      L[i] = subL[i] * 1.02 + coreL[i] * 0.92 + busL[i] * comp;
      R[i] = subR[i] * 1.02 + coreR[i] * 0.92 + busR[i] * comp;
    }
    masterLimit(L, R, 0.92);
    return { L, R };
  } finally {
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
    if ((layer.kind === "ribbon" || layer.kind === "curve") && layer.textureId) {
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
      if (typeof def.audioFx === "function" && !TRAIT_AUDIO_FX[slot.traitId]) {
        customAudioHooks.push({ fn: def.audioFx, params: p, seedOffset: 67 });
      }
      wired.push({ instanceId: `${layer.id}:${slot.instanceId}`, traitId: slot.traitId, elementId: elId ? kitOf(elId) : null, params: p });
    }
  }

  const wet = composeAudio(dry, wired, [...elementIds]);

  // Mix any AI-generated bespoke `audioFx(L, R, ctx)` hooks safely with NaN guard & limiter
  if (customAudioHooks.length) {
    const n = dry.len;
    const reentrant = _customAudioInUse;
    if (!reentrant) _customAudioInUse = true;
    const allocHook = slot => (reentrant ? new Float32Array(n) : getScratchF32(slot, n, true));
    try {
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
            vl = (vl <= 1e38 && vl >= -1e38) ? (vl < -2 ? -2 : (vl > 2 ? 2 : vl)) : 0;
            let vr = cR[i];
            vr = (vr <= 1e38 && vr >= -1e38) ? (vr < -2 ? -2 : (vr > 2 ? 2 : vr)) : 0;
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
        for (let i = 0; i < n; i++) {
          wL[i] = wL[i] * 0.72 + busL[i] * g;
          wR[i] = wR[i] * 0.72 + busR[i] * g;
        }
        masterLimit(wL, wR, 0.92);
      }
    } finally {
      if (!reentrant) _customAudioInUse = false;
    }
  }

  return {
    durationSec: dry.durationSec,
    impacts: dry.impacts,
    dryL: dry.L, dryR: dry.R,
    wetL: wet.L, wetR: wet.R,
    dryPeaks: buildWavePeaks(dry.L, dry.R, 160),
    wetPeaks: buildWavePeaks(wet.L, wet.R, 160),
    bakeMs: performance.now() - t0
  };
}
