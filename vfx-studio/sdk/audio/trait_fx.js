/**
 * Layer 2: 13 Reusable Element-Modifiable Trait Audio DSP Processors
 * (+ 2 legacy compatibility aliases: `light_bend`, `power_outline`)
 *
 * STRICT ARCHITECTURAL GUARANTEE:
 * - ZERO Body IDs anywhere in this file! Every Trait operates purely on:
 *     - `midL, midR` (Body's >180Hz renderable signal; <180Hz sub-bass is protected!)
 *     - `meta` (`env`, `impacts`, `peakSec`, `durationSec`, `seed`)
 *     - `elemKit` (optional immutable Element Acoustic Kit — null = neutral!)
 *     - `params` (exact same slider parameters as visual Traits!)
 * - Two processing modes:
 *     - `kind: "insert"`: modifies the mid-high core buffer in place (`coreL/R`)
 *     - `kind: "send"`: generates an additive stereo wet layer (`wetL/R`) mixed via auto-leveled bus
 */
import {
  SR,
  SIN_LUT,
  SIN_LUT_MASK,
  SIN_LUT_SCALE,
  TANH_LUT,
  TANH_LUT_SCALE,
  addChestKick,
  addSweptWhoosh,
  addTransientCrack,
  biquadStereo,
  clamp,
  duckRegion,
  fastSinSmall,
  fbm1,
  lerp,
  mixStamp,
  mulberry32,
  sampleEnvelope
} from "./dsp_core.js";
import { addElementImpactHits, addEnvelopeFollowedBed, envelopeActiveRange } from "./element_kits.js";
import {
  HAS_WASM_AUDIO,
  wasmTraitChromaticSplit,
  wasmTraitCrossFlare,
  wasmTraitEdgeCrackle,
  wasmTraitFbmErosion,
  wasmTraitLightBend,
  wasmTraitPowerOutline,
  wasmVecMix2Stereo
} from "./wasm-audio.js";

const TWO_PI = Math.PI * 2;
const INV_2_32 = 1 / 4294967296;

// @section alloc_trait_buf | 获取特性处理器临时浮点缓冲（优先复用共享池）
function allocTraitBuf(ctx, slot, n, zero = false) {
  return ctx.alloc ? ctx.alloc(slot, zero) : new Float32Array(n);
}

// @section color_range | 按元素特性计算有效处理范围并执行染色
function colorInRange(elemKit, srcL, srcR, intensity, dstL, dstR, a0, a1, n) {
  if (a0 >= a1) return { L: dstL, R: dstR, a0: 0, a1: 0 };
  if (elemKit.id === "holy") {
    if (a0 > 0) { srcL.fill(0, 0, a0); srcR.fill(0, 0, a0); }
    if (a1 < n) { srcL.fill(0, a1, n); srcR.fill(0, a1, n); }
    const res = elemKit.colorAudio(srcL, srcR, intensity, dstL, dstR, 0, n);
    return { L: res.L, R: res.R, a0: 0, a1: n };
  }
  const tail = elemKit.id === "void"
    ? Math.min(n, Math.ceil(a1 / 0.78) + 512)
    : Math.min(n, a1 + (elemKit.id === "ice" ? Math.ceil(0.35 * SR) : (elemKit.id === "venom" ? 1024 : 512)));
  if (tail > a1) { srcL.fill(0, a1, tail); srcR.fill(0, a1, tail); }
  const res = elemKit.colorAudio(srcL, srcR, intensity, dstL, dstR, a0, tail);
  return { L: res.L, R: res.R, a0, a1: tail };
}

export const TRAIT_AUDIO_FX = {
  // =========================================================================
  // 1. AFTERIMAGE (残影拖尾) — Multi-Tap Ping-Pong Echo infused with Element!
  // =========================================================================
  afterimage: {
    kind: "send",
    audioTag: "多抽头元素残影回声",
    // @section trait_afterimage | 合成多抽头元素染色残影回声发送轨（活动窗口裁剪）
    apply(ctx) {
      const { midL, midR, meta, elemKit, params } = ctx;
      const n = midL.length;
      const src0 = ctx.act0 ?? 0;
      const src1 = ctx.act1 ?? n;
      const outL = allocTraitBuf(ctx, 14, n, true);
      const outR = allocTraitBuf(ctx, 15, n, true);
      const tmpL = allocTraitBuf(ctx, 16, n, false);
      const tmpR = allocTraitBuf(ctx, 17, n, false);
      const ghosts = clamp(Math.round(params.ghosts ?? 4), 2, 6);
      const decay = clamp(params.decay ?? 0.72, 0.35, 0.95);

      let g0 = src0, g1 = src1, ghostSrc;
      if (src0 >= src1) {
        g0 = 0; g1 = 0;
        ghostSrc = { L: tmpL, R: tmpR };
      } else if (elemKit) {
        const cr = colorInRange(elemKit, midL, midR, 0.95, tmpL, tmpR, src0, src1, n);
        ghostSrc = cr; g0 = cr.a0; g1 = cr.a1;
      } else {
        g1 = Math.min(n, src1 + 256);
        if (g1 > src1) { midL.fill(0, src1, g1); midR.fill(0, src1, g1); }
        ghostSrc = biquadStereo(midL, midR, "bandpass", 1500, 0.8, 0, SR, tmpL, tmpR, g0, g1);
      }

      const tapStepSec = 0.088;
      const pitchStep = elemKit ? (elemKit.pitchDrift - 1.0) * 0.48 : -0.025;
      let a0 = n, a1 = 0;
      if (g0 < g1) {
        for (let g = 1; g <= ghosts; g++) {
          const delaySec = g * tapStepSec;
          const amp = Math.pow(decay, g) * 0.56;
          const pan = (g % 2 === 1 ? -0.58 : 0.58) * Math.min(1, 0.5 + g * 0.14);
          const pitch = clamp(1.0 + pitchStep * g, 0.72, 1.32);
          const dStart = Math.max(0, Math.round(delaySec * SR) + (g0 > 0 ? Math.floor((g0 - 1) / pitch) : 0));
          const dEnd = Math.min(n, Math.round(delaySec * SR) + Math.ceil(g1 / pitch));
          if (dStart < a0) a0 = dStart;
          if (dEnd > a1) a1 = dEnd;
          mixStamp(outL, outR, ghostSrc.L, ghostSrc.R, delaySec, amp, pan, pitch, SR, g0, g1);
        }
      }
      if (elemKit) {
        const delayedImpacts = meta.impacts.map(im => ({
          t: Math.min(meta.durationSec - 0.06, im.t + tapStepSec * 1.15),
          strength: im.strength * decay * 0.75
        }));
        addElementImpactHits(outL, outR, elemKit, delayedImpacts, 0.42, meta.seed + 101);
        addEnvelopeFollowedBed(outL, outR, elemKit, meta.env, 0.24 * decay, 0.25);
        a0 = 0; a1 = n;
      }
      return { L: outL, R: outR, gain: 0.78, a0: a0 < a1 ? a0 : 0, a1: a0 < a1 ? a1 : 0 };
    }
  },

  // =========================================================================
  // 2. LIGHT BEND (光线扭曲) — Spatial Phase-Warp Flanger + Lensing Shimmer
  // =========================================================================
  light_bend: {
    kind: "send",
    audioTag: "空间相位弯折镶边",
    // @section trait_light_bend | 递推相量驱动立体声相位弯折镶边效果
    apply(ctx) {
      const { midL, midR, meta, elemKit, params } = ctx;
      const n = midL.length;
      const outL = allocTraitBuf(ctx, 14, n, true);
      const outR = allocTraitBuf(ctx, 15, n, true);
      const strength = clamp(params.strength ?? 1.35, 0.3, 2.2);
      const band = clamp(params.band ?? 6, 2, 10);
      const rateHz = lerp(1.6, 5.4, (band - 2) / 8);
      const maxDelay = Math.round((0.0045 + strength * 0.0022) * SR);
      const minDelay = Math.round(0.0012 * SR);
      const halfSpan = (maxDelay - minDelay) * 0.5;
      const midDelay = minDelay + halfSpan;
      const src0 = ctx.act0 ?? 0;
      const src1 = ctx.act1 ?? n;
      const a0 = src0;
      const a1 = Math.min(n, src1 + maxDelay + 4);
      if (src0 > 0) { midL.fill(0, Math.max(0, src0 - maxDelay - 4), src0); midR.fill(0, Math.max(0, src0 - maxDelay - 4), src0); }
      if (a1 > src1) { midL.fill(0, src1, a1); midR.fill(0, src1, a1); }
      const wStep = (TWO_PI * rateHz) / SR;
      if (!(HAS_WASM_AUDIO && (a1 - a0) >= 64 && wasmTraitLightBend(midL, midR, outL, outR, a0, a1, midDelay, halfSpan, wStep))) {
        const cD = Math.cos(wStep), sD = Math.sin(wStep);
        let c = Math.cos(wStep * a0), s = Math.sin(wStep * a0);

        for (let i = a0; i < a1; i++) {
          const iL = i - (midDelay + halfSpan * s);
          const iR = i - (midDelay + halfSpan * c);
          if (iL >= 1) {
            const k = iL | 0, f = iL - k;
            outL[i] = (midL[k] + (midL[k + 1] - midL[k]) * f) * 0.65 - midL[i] * 0.35;
          }
          if (iR >= 1) {
            const k = iR | 0, f = iR - k;
            outR[i] = (midR[k] + (midR[k + 1] - midR[k]) * f) * 0.65 - midR[i] * 0.35;
          }
          const nc = c * cD - s * sD;
          s = s * cD + c * sD;
          c = nc;
        }
      }
      let res = { L: outL, R: outR, a0, a1 };
      if (elemKit) {
        const tmpL = allocTraitBuf(ctx, 16, n, true);
        const tmpR = allocTraitBuf(ctx, 17, n, true);
        res = colorInRange(elemKit, outL, outR, 0.85, tmpL, tmpR, a0, a1, n);
        addEnvelopeFollowedBed(res.L, res.R, elemKit, meta.env, 0.22 * clamp(strength * 0.7), 0.4);
        res.a0 = 0; res.a1 = n;
      }
      return { L: res.L, R: res.R, gain: clamp(0.42 * strength, 0.25, 0.78), a0: res.a0, a1: res.a1 };
    }
  },

  // =========================================================================
  // 3. EDGE CRACKLE (轮廓爬电) — Envelope-Gated High-Freq Arc / Element Sparks
  // =========================================================================
  edge_crackle: {
    kind: "send",
    audioTag: "包络门控爬电微弧",
    // @section trait_edge_crackle | 包络门控轮廓爬电高频微弧合成（活动窗口裁剪）
    apply(ctx) {
      const { midL, meta, elemKit, params } = ctx;
      const n = midL.length;
      const outL = allocTraitBuf(ctx, 14, n, true);
      const outR = allocTraitBuf(ctx, 15, n, true);
      const bolts = clamp(Math.round(params.bolts ?? 6), 2, 12);
      const reach = clamp(params.reach ?? 13, 6, 22);
      let rngA = (meta.seed + 303) >>> 0;
      const nextRng = () => {
        rngA = (rngA + 0x6d2b79f5) | 0;
        let t = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) * INV_2_32;
      };

      const sparkCount = Math.round(bolts * 5 * meta.durationSec);
      const sparkLen = Math.round(lerp(0.012, 0.042, (reach - 6) / 16) * SR);
      const maxPos = n - sparkLen - 10;
      let a0 = n, a1 = 0;
      const wSpan = HAS_WASM_AUDIO && maxPos > 0 && sparkLen > 0 && meta.env?.data?.length
        ? wasmTraitEdgeCrackle(outL, outR, n, meta.env.data, meta.env.data.length, meta.env.hop || 441, sparkCount, sparkLen, rngA, SR)
        : null;
      if (wSpan) {
        a0 = wSpan[0];
        a1 = wSpan[1];
      } else if (maxPos > 0) {
        const dStep = Math.exp(-6.5 / sparkLen);
        for (let s = 0; s < sparkCount; s++) {
          const pos = Math.floor(nextRng() * maxPos);
          const env = sampleEnvelope(meta.env, pos);
          if (env < 0.14) continue;
          const pan = nextRng() * 2 - 1;
          const gL = env * (pan < 0 ? 0.95 : 0.35);
          const gR = env * (pan > 0 ? 0.95 : 0.35);
          const hz = lerp(1800, 5600, nextRng());
          const wStep = (TWO_PI * hz) / SR;
          const dr = Math.cos(wStep), di = Math.sin(wStep);
          let re = 1, im = 0, dec = 1;
          if (pos < a0) a0 = pos;
          if (pos + sparkLen > a1) a1 = pos + sparkLen;
          for (let k = 0; k < sparkLen; k++) {
            rngA = (rngA + 0x6d2b79f5) | 0;
            let rt = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
            rt = (rt + Math.imul(rt ^ (rt >>> 7), 61 | rt)) ^ rt;
            const wn = ((rt ^ (rt >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
            const x = (wn * 0.75 + im * 0.45) * 2.4;
            const th = x <= -4 ? -1 : (x >= 4 ? 1 : TANH_LUT[((x + 4) * TANH_LUT_SCALE) | 0]);
            const zap = th * dec;
            outL[pos + k] += zap * gL;
            outR[pos + k] += zap * gR;
            dec *= dStep;
            const nre = re * dr - im * di;
            im = re * di + im * dr;
            re = nre;
          }
        }
      }
      if (a0 < a1) {
        a1 = Math.min(n, a1 + 256);
        biquadStereo(outL, outR, "highpass", 1500, 0.8, 0, SR, outL, outR, a0, a1);
      } else {
        a0 = 0; a1 = 0;
      }
      let res = { L: outL, R: outR, a0, a1 };
      if (elemKit) {
        const tmpL = allocTraitBuf(ctx, 16, n, true);
        const tmpR = allocTraitBuf(ctx, 17, n, true);
        if (a0 < a1) {
          res = colorInRange(elemKit, outL, outR, 0.82, tmpL, tmpR, a0, a1, n);
        } else {
          res = { L: tmpL, R: tmpR, a0: 0, a1: 0 };
        }
        addEnvelopeFollowedBed(res.L, res.R, elemKit, meta.env, 0.32, 0.12);
        addElementImpactHits(res.L, res.R, elemKit, meta.impacts, 0.36, meta.seed + 317);
        res.a0 = 0; res.a1 = n;
      }
      return { L: res.L, R: res.R, gain: 0.64, a0: res.a0, a1: res.a1 };
    }
  },

  // =========================================================================
  // 4. SHOCK RINGS (爆裂冲击波) — Dual Concentric Sub-Boom Ripples + Element Blast
  // =========================================================================
  shock_rings: {
    kind: "send",
    audioTag: "双层冲击波纹轰鸣",
    // @section trait_shock_rings | 双层同心冲击波纹与元素爆裂染色合成（活动窗口裁剪）
    apply(ctx) {
      const { midL, meta, elemKit, params } = ctx;
      const n = midL.length;
      const outL = allocTraitBuf(ctx, 14, n, true);
      const outR = allocTraitBuf(ctx, 15, n, true);
      const power = clamp(params.power ?? 1.25, 0.5, 1.8);
      const shakeAdd = clamp(params.shakeAdd ?? 3, 0, 5);

      let a0 = n, a1 = 0;
      for (let i = 0; i < meta.impacts.length; i++) {
        const im = meta.impacts[i];
        if (im.strength < 0.45) continue;
        const amp = (0.42 + shakeAdd * 0.06) * Math.min(1.25, power * 0.85) * im.strength;
        const sStart = Math.max(0, Math.floor(im.t * SR));
        const sEnd = Math.min(n, Math.ceil((im.t + 0.40) * SR));
        if (sStart < a0) a0 = sStart;
        if (sEnd > a1) a1 = sEnd;
        addChestKick(outL, outR, im.t, 220 * power, 36, 0.30, amp * 0.85, 2.2, 0, SR);
        addSweptWhoosh(outL, outR, im.t, 0.36, 950, 140, 1.8, amp * 0.55, -0.35, 0.35, meta.seed + 400 + i, SR);
        addChestKick(outL, outR, im.t + 0.072, 165 * power, 32, 0.24, amp * 0.58, 1.9, 0.15, SR);
        addSweptWhoosh(outL, outR, im.t + 0.072, 0.32, 680, 110, 2.0, amp * 0.42, 0.35, -0.35, meta.seed + 440 + i, SR);
      }
      if (elemKit) {
        if (a0 < a1) {
          const hiEnd = Math.min(n, a1 + 512);
          const hiL = allocTraitBuf(ctx, 16, n, false);
          const hiR = allocTraitBuf(ctx, 17, n, false);
          biquadStereo(outL, outR, "highpass", 240, 0.7, 0, SR, hiL, hiR, a0, hiEnd);
          const colL = allocTraitBuf(ctx, 18, n, false);
          const colR = allocTraitBuf(ctx, 19, n, false);
          const cr = colorInRange(elemKit, hiL, hiR, 0.9, colL, colR, a0, hiEnd, n);
          const mix0 = cr.a0, mix1 = cr.a1;
          if (!(HAS_WASM_AUDIO && (mix1 - mix0) >= 256 && wasmVecMix2Stereo(outL, outR, outL, outR, cr.L, cr.R, mix0, mix1, 0.65, 0.65))) {
            for (let i = mix0; i < mix1; i++) {
              outL[i] = outL[i] * 0.65 + cr.L[i] * 0.65;
              outR[i] = outR[i] * 0.65 + cr.R[i] * 0.65;
            }
          }
          a0 = mix0; a1 = mix1;
        }
        addElementImpactHits(outL, outR, elemKit, meta.impacts, 0.68 * clamp(power * 0.8), meta.seed + 455);
        for (let i = 0; i < meta.impacts.length; i++) {
          const hs0 = Math.max(0, Math.floor(meta.impacts[i].t * SR));
          const hs1 = Math.min(n, Math.ceil((meta.impacts[i].t + 0.42) * SR));
          if (hs0 < a0) a0 = hs0;
          if (hs1 > a1) a1 = hs1;
        }
      }
      return { L: outL, R: outR, gain: 0.72, a0: a0 < a1 ? a0 : 0, a1: a0 < a1 ? a1 : 0 };
    }
  },

  // =========================================================================
  // 5. POWER OUTLINE (霸气描边) — Parallel Boss Aura Exciter + Sub-Octave Halo
  // =========================================================================
  power_outline: {
    kind: "send",
    audioTag: "霸气双层谐波厚壁",
    // @section trait_power_outline | 分段包络插值与次八度谐波过载厚壁合成
    apply(ctx) {
      const { midL, midR, meta, elemKit, params } = ctx;
      const n = midL.length;
      const thick = clamp(params.thick ?? 3, 1, 5);
      const pulse = clamp(params.pulse ?? 1.2, 0, 2);
      const outL = allocTraitBuf(ctx, 14, n, false);
      const outR = allocTraitBuf(ctx, 15, n, false);
      const drive = 1.6 + thick * 0.75;
      const subGain = 0.25 * thick * 0.22;
      const pulse35 = pulse * 0.35;
      const envData = meta.env?.data;
      const hop = Number.isFinite(meta.env?.hop) && meta.env.hop > 0 ? Math.max(1, Math.floor(meta.env.hop)) : 441;
      const envLen = envData ? envData.length : 0;

      let i = 0;
      if (HAS_WASM_AUDIO && n >= 64 && wasmTraitPowerOutline(midL, midR, outL, outR, n, envData || new Float32Array(0), envLen, hop, drive, subGain, pulse35)) {
        i = n;
      } else if (envLen > 0) {
        const invHop = 1 / hop;
        for (let f = 0; i < n; f++) {
          const s1 = (f + 1) * hop < n ? (f + 1) * hop : n;
          const e0 = f < envLen ? envData[f] : envData[envLen - 1];
          const e1 = f + 1 < envLen ? envData[f + 1] : e0;
          let boost = 1 + pulse35 * e0;
          const dBoost = (pulse35 * (e1 - e0)) * invHop;
          for (; i < s1; i++) {
            const subIdx = i >> 1;
            const uL = (midL[i] * drive + midL[subIdx] * subGain) * boost;
            const uR = (midR[i] * drive + midR[subIdx] * subGain) * boost;
            boost += dBoost;
            const tL = uL <= -4 ? -1 : (uL >= 4 ? 1 : TANH_LUT[((uL + 4) * TANH_LUT_SCALE) | 0]);
            const tR = uR <= -4 ? -1 : (uR >= 4 ? 1 : TANH_LUT[((uR + 4) * TANH_LUT_SCALE) | 0]);
            outL[i] = tL * 0.65;
            outR[i] = tR * 0.65;
          }
        }
      } else {
        for (; i < n; i++) {
          const subIdx = i >> 1;
          const uL = midL[i] * drive + midL[subIdx] * subGain;
          const uR = midR[i] * drive + midR[subIdx] * subGain;
          const tL = uL <= -4 ? -1 : (uL >= 4 ? 1 : TANH_LUT[((uL + 4) * TANH_LUT_SCALE) | 0]);
          const tR = uR <= -4 ? -1 : (uR >= 4 ? 1 : TANH_LUT[((uR + 4) * TANH_LUT_SCALE) | 0]);
          outL[i] = tL * 0.65;
          outR[i] = tR * 0.65;
        }
      }
      const tmpL = allocTraitBuf(ctx, 16, n, false);
      const tmpR = allocTraitBuf(ctx, 17, n, false);
      const res = elemKit
        ? elemKit.colorAudio(outL, outR, 0.92, tmpL, tmpR)
        : biquadStereo(outL, outR, "peaking", 850, 0.9, 5.0, SR, tmpL, tmpR);
      if (elemKit) addEnvelopeFollowedBed(res.L, res.R, elemKit, meta.env, 0.28, 0.55);
      return { L: res.L, R: res.R, gain: 0.52, a0: 0, a1: n };
    }
  },

  // =========================================================================
  // 6. CHROMATIC SPLIT (色散裂边) — Stereo Haas Split + L/R Detune Dichotomy
  // =========================================================================
  chromatic_split: {
    kind: "insert",
    audioTag: "左右声道色散失谐",
    // @section trait_chromatic_split | 左右声道哈斯延迟与微失谐色散插入处理
    apply(ctx) {
      const { coreL, coreR, elemKit, params } = ctx;
      const n = Math.min(coreL.length, coreR.length);
      if (n < 2) return;
      const offset = clamp(params.offset ?? 2, 1, 5);
      const intensity = clamp(params.intensity ?? 1.0, 0.3, 1.5);
      const delaySamps = Math.round((offset * 4.5) * SR / 1000);
      const detune = 0.014 * offset * clamp(intensity, 0.4, 1.3);
      const mix = 0.58 * clamp(intensity, 0.4, 1.1);
      const oneMinusMix = 1 - mix;
      const outL = allocTraitBuf(ctx, 16, n, false);
      const outR = allocTraitBuf(ctx, 17, n, false);
      const maxPos = n - 2;
      const upRate = 1 + detune;
      const dnRate = 1 - detune;

      if (!(HAS_WASM_AUDIO && n >= 64 && wasmTraitChromaticSplit(coreL, coreR, outL, outR, n, delaySamps, upRate, dnRate, mix))) {
        for (let i = 0; i < n; i++) {
          let pL = i * upRate;
          if (pL > maxPos) pL = maxPos;
          const kL = pL | 0, fL = pL - kL;
          const sL = coreL[kL] + (coreL[kL + 1] - coreL[kL]) * fL;
          outL[i] = coreL[i] * oneMinusMix + sL * mix;

          if (i >= delaySamps) {
            let pR = (i - delaySamps) * dnRate;
            if (pR > maxPos) pR = maxPos;
            const kR = pR | 0, fR = pR - kR;
            const sR = coreR[kR] + (coreR[kR + 1] - coreR[kR]) * fR;
            outR[i] = coreR[i] * oneMinusMix + sR * mix;
          } else {
            outR[i] = coreR[i] * oneMinusMix;
          }
        }
      }
      if (elemKit) {
        elemKit.colorAudio(outL, outR, 0.45 * clamp(intensity, 0.4, 1.2), coreL, coreR);
      } else {
        coreL.set(outL);
        coreR.set(outR);
      }
    }
  },

  // =========================================================================
  // 7. GRAVITY PULL (星尘吸入) — True Reverse-Envelope Suction Into Impact!
  // =========================================================================
  gravity_pull: {
    kind: "send",
    audioTag: "倒吸真空引力漩涡",
    // @section trait_gravity_pull | 分块控制率倒吸漩涡与星尘闪光发送轨
    apply(ctx) {
      const { midL, meta, elemKit, params } = ctx;
      const n = midL.length;
      const outL = allocTraitBuf(ctx, 14, n, true);
      const outR = allocTraitBuf(ctx, 15, n, true);
      const count = clamp(params.count ?? 20, 8, 36);
      const speed = clamp(params.speed ?? 1.3, 0.5, 2.2);
      let rngA = (meta.seed + 707) >>> 0;
      const nextRng = () => {
        rngA = (rngA + 0x6d2b79f5) | 0;
        let t = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) * INV_2_32;
      };

      const peakT = meta.peakSec ?? (meta.durationSec * 0.5);
      const pullDur = clamp(0.48 / speed, 0.16, Math.max(0.18, peakT - 0.02));
      const startT = Math.max(0.01, peakT - pullDur);
      const s0 = Math.floor(startT * SR);
      const len = Math.floor(pullDur * SR);
      const iEnd = s0 + len < n ? len : n - s0;
      let a0 = s0 >= 0 ? s0 : 0;
      let a1 = s0 >= 0 && iEnd > 0 ? s0 + iEnd : a0;

      if (iEnd > 0 && s0 >= 0) {
        let lpL = 0, bpL = 0, lpR = 0, bpR = 0;
        const invLen = 1 / Math.max(1, len);
        const invSr = 1 / SR;
        const piOverSr = Math.PI * invSr;
        const twoPiOverSrLut = TWO_PI * invSr * SIN_LUT_SCALE;
        let i = 0;
        while (i < iEnd) {
          const blkEnd = i + 16 < iEnd ? i + 16 : iEnd;
          const u = i * invLen;
          const u2 = u * u;
          const revEnv = Math.pow(u, 2.6) * (u > 0.94 ? (1 - u) / 0.06 : 1);
          const freq = 180 + 2420 * u2;
          const fc = clamp(2 * fastSinSmall(piOverSr * freq), 0.01, 1.3);
          const pan = Math.sin(u * Math.PI * 5 * speed);
          const gL = revEnv * (0.75 - pan * 0.35);
          const gR = revEnv * (0.75 + pan * 0.35);
          const vFreq = 90 + 330 * u2;
          const vStep = vFreq * twoPiOverSrLut;
          let vPh = i * vStep;
          for (; i < blkEnd; i++) {
            rngA = (rngA + 0x6d2b79f5) | 0;
            let rt = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
            rt = (rt + Math.imul(rt ^ (rt >>> 7), 61 | rt)) ^ rt;
            const nL = ((rt ^ (rt >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
            rngA = (rngA + 0x6d2b79f5) | 0;
            rt = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
            rt = (rt + Math.imul(rt ^ (rt >>> 7), 61 | rt)) ^ rt;
            const nR = ((rt ^ (rt >>> 14)) >>> 0) * INV_2_32 * 2 - 1;

            bpL += fc * (nL - lpL - 0.32 * bpL); lpL += fc * bpL;
            bpR += fc * (nR - lpR - 0.32 * bpR); lpR += fc * bpR;
            const vortex = SIN_LUT[(vPh | 0) & SIN_LUT_MASK] * 0.35;
            vPh += vStep;
            outL[s0 + i] += (bpL * 0.9 + vortex) * gL;
            outR[s0 + i] += (bpR * 0.9 + vortex) * gR;
          }
        }
      }

      const dustN = Math.round(count * 0.7);
      const endDustT = Math.max(startT, peakT - 0.02);
      const invPullDur = 1 / Math.max(0.05, pullDur);
      const eStep = Math.PI / 900;
      const cE = Math.cos(eStep), sE = Math.sin(eStep);
      for (let d = 0; d < dustN; d++) {
        const t = lerp(startT, endDustT, nextRng());
        const idx = Math.floor(t * SR);
        if (idx < 0 || idx >= n) continue;
        const hz = lerp(900, 3200, (t - startT) * invPullDur);
        const pan = nextRng() * 2 - 1;
        const gL = (pan < 0 ? 1 : 0.4) * 0.18;
        const gR = (pan > 0 ? 1 : 0.4) * 0.18;
        const w = (TWO_PI * hz) / SR;
        const dr = Math.cos(w), di = Math.sin(w);
        let re = 1, im = 0, ce = 1, se = 0;
        const kEnd = idx + 900 < n ? 900 : n - idx;
        if (idx < a0) a0 = idx;
        if (idx + kEnd > a1) a1 = idx + kEnd;
        for (let k = 0; k < kEnd; k++) {
          const sig = im * se;
          outL[idx + k] += sig * gL;
          outR[idx + k] += sig * gR;
          let nr = re * dr - im * di; im = re * di + im * dr; re = nr;
          nr = ce * cE - se * sE; se = se * cE + ce * sE; ce = nr;
        }
      }
      let res = { L: outL, R: outR, a0, a1 };
      if (elemKit) {
        const tmpL = allocTraitBuf(ctx, 16, n, true);
        const tmpR = allocTraitBuf(ctx, 17, n, true);
        res = colorInRange(elemKit, outL, outR, 0.85, tmpL, tmpR, a0, a1, n);
        addEnvelopeFollowedBed(res.L, res.R, elemKit, meta.env, 0.24, 0.7);
        const envR = envelopeActiveRange(meta.env, n);
        if (envR) {
          if (res.a0 >= res.a1) { res.a0 = envR[0]; res.a1 = envR[1]; }
          else { if (envR[0] < res.a0) res.a0 = envR[0]; if (envR[1] > res.a1) res.a1 = envR[1]; }
        }
      }
      return { L: res.L, R: res.R, gain: 0.66, a0: res.a0, a1: res.a1 };
    }
  },

  // =========================================================================
  // 8. FBM EROSION (灵火撕裂) — Organic FBM Granular Dropout Crumble + Sizzle
  // =========================================================================
  fbm_erosion: {
    kind: "insert",
    audioTag: "有机噪波颗粒啃蚀",
    // @section trait_fbm_erosion | 分块一维分形噪声门控啃蚀与活动窗口染色插入处理
    apply(ctx) {
      const { coreL, coreR, meta, elemKit, params } = ctx;
      const n = coreL.length;
      const a0 = ctx.act0 ?? 0;
      const a1 = ctx.act1 ?? n;
      const bite = clamp(params.bite ?? 0.5, 0.2, 0.85);
      const scale = clamp(params.scale ?? 0.15, 0.08, 0.24);
      const rateHz = lerp(18, 65, (scale - 0.08) / 0.16);
      const thresh = bite * 0.58;
      const invThresh = 1 / Math.max(0.01, thresh);
      const rateOverSr = rateHz / SR;
      const seedOff = meta.seed * 0.01;

      // Start at 16-aligned block boundary <= a0 so gate values match full pass exactly
      if (!(HAS_WASM_AUDIO && (a1 - a0) >= 64 && wasmTraitFbmErosion(coreL, coreR, a0, a1, thresh, invThresh, rateOverSr, seedOff))) {
        const bStart = a0 & ~15;
        let g0 = 1, g1 = 1;
        if (bStart > 0) {
          const prevNoise = fbm1(bStart * rateOverSr + seedOff);
          g1 = prevNoise < thresh ? (0.18 + 0.37 * (prevNoise * invThresh)) : 1.12;
        }
        let i = bStart;
        while (i < a1) {
          const blkEnd = i + 16 < a1 ? i + 16 : a1;
          g0 = g1;
          const noise = fbm1((i + 16) * rateOverSr + seedOff);
          g1 = noise < thresh ? (0.18 + 0.37 * (noise * invThresh)) : 1.12;
          const dg = (g1 - g0) * 0.0625;
          let gate = g0;
          if (i < a0) {
            const skip = (a0 < blkEnd ? a0 : blkEnd) - i;
            gate += dg * skip;
            i += skip;
          }
          for (; i < blkEnd; i++) {
            coreL[i] *= gate;
            coreR[i] *= gate;
            gate += dg;
          }
        }
      }
      if (elemKit) {
        const tmpL = allocTraitBuf(ctx, 16, n, false);
        const tmpR = allocTraitBuf(ctx, 17, n, false);
        const cr = colorInRange(elemKit, coreL, coreR, 0.55 * bite, tmpL, tmpR, a0, a1, n);
        if (cr.a0 < cr.a1) {
          coreL.set(cr.L.subarray(cr.a0, cr.a1), cr.a0);
          coreR.set(cr.R.subarray(cr.a0, cr.a1), cr.a0);
        }
        let c0 = a0 < a1 ? (cr.a0 < cr.a1 ? Math.min(a0, cr.a0) : a0) : cr.a0;
        let c1 = a0 < a1 ? (cr.a0 < cr.a1 ? Math.max(a1, cr.a1) : a1) : cr.a1;
        const envRange = envelopeActiveRange(meta.env, n);
        if (envRange) {
          const e0 = envRange[0], e1 = envRange[1];
          if (c0 >= c1) {
            coreL.fill(0, e0, e1);
            coreR.fill(0, e0, e1);
            c0 = e0; c1 = e1;
          } else {
            if (e0 < c0) { coreL.fill(0, e0, c0); coreR.fill(0, e0, c0); c0 = e0; }
            if (e1 > c1) { coreL.fill(0, c1, e1); coreR.fill(0, c1, e1); c1 = e1; }
          }
        }
        addEnvelopeFollowedBed(coreL, coreR, elemKit, meta.env, 0.34 * bite, 0.33);
        if (ctx.expandCore && c0 < c1) ctx.expandCore(c0, c1);
      }
    }
  },

  // =========================================================================
  // 9. IMPACT FRAME (黑白冲击帧) — 28ms Pre-Impact Dead Vacuum + Hard Slam!
  // =========================================================================
  impact_frame: {
    kind: "insert",
    audioTag: "撞击前真空抽空 + 硬瞬态重锤",
    // @section trait_impact_frame | 撞击前真空抽空与硬瞬态重锤插入处理
    apply(ctx) {
      const { coreL, coreR, subL, subR, meta, elemKit, params } = ctx;
      const threshold = clamp(params.threshold ?? 0.45, 0.15, 0.85);
      const invert = (params.invert ?? 1) > 0.5;
      const minStr = 1 - threshold;

      for (let i = 0; i < meta.impacts.length; i++) {
        const im = meta.impacts[i];
        if (im.strength < minStr * 0.85) continue;
        duckRegion(coreL, coreR, Math.max(0, im.t - 0.032), im.t - 0.002, 0.96, SR);
        duckRegion(subL, subR, Math.max(0, im.t - 0.032), im.t - 0.002, 0.94, SR);
        addTransientCrack(coreL, coreR, im.t, 0.028, 0.85 * im.strength, meta.seed + 900 + i, 0, SR);
        addChestKick(subL, subR, im.t, 190, 38, 0.18, 0.55 * im.strength, 2.8, 0, SR);
        if (invert) {
          addTransientCrack(coreL, coreR, im.t + 0.032, 0.018, 0.52 * im.strength, meta.seed + 940 + i, 0.25, SR);
        }
      }
      if (elemKit) {
        addElementImpactHits(coreL, coreR, elemKit, meta.impacts, 0.62, meta.seed + 980);
      }
      if (ctx.expandCore) ctx.expandCore(0, coreL.length);
    }
  },

  // =========================================================================
  // 10. SPEED LINES (动势集中刺) — High-Pass Directional Air-Slice Rush
  // =========================================================================
  speed_lines: {
    kind: "send",
    audioTag: "高频破风集中气流",
    // @section trait_speed_lines | 高频方向性破风扫频发送轨合成
    apply(ctx) {
      const { midL, meta, elemKit, params } = ctx;
      const n = midL.length;
      const outL = allocTraitBuf(ctx, 14, n, true);
      const outR = allocTraitBuf(ctx, 15, n, true);
      const density = clamp(params.density ?? 22, 10, 36);
      const reach = clamp(params.reach ?? 14, 6, 20);
      const rng = mulberry32(meta.seed + 1010);
      const count = Math.round(density * 0.45);
      const dur = lerp(0.06, 0.18, (reach - 6) / 14);
      let a0 = n, a1 = 0;

      for (let i = 0; i < count; i++) {
        const t0 = rng() * Math.max(0.1, meta.durationSec - dur - 0.02);
        const env = sampleEnvelope(meta.env, Math.floor(t0 * SR));
        if (env < 0.18) continue;
        const p0 = rng() * 1.4 - 0.7;
        const s0 = Math.max(0, Math.floor(t0 * SR));
        const s1 = Math.min(n, Math.ceil((t0 + dur) * SR));
        if (s0 < a0) a0 = s0;
        if (s1 > a1) a1 = s1;
        addSweptWhoosh(outL, outR, t0, dur, lerp(1600, 4400, rng()), lerp(600, 1400, rng()), 3.4, 0.36 * env, p0, -p0, meta.seed + 1050 + i, SR);
      }
      const tmpL = allocTraitBuf(ctx, 16, n, true);
      const tmpR = allocTraitBuf(ctx, 17, n, true);
      let res;
      if (elemKit) {
        res = a0 < a1
          ? colorInRange(elemKit, outL, outR, 0.78, tmpL, tmpR, a0, a1, n)
          : { L: tmpL, R: tmpR, a0: 0, a1: 0 };
        addEnvelopeFollowedBed(res.L, res.R, elemKit, meta.env, 0.20, 0.8);
        res.a0 = 0; res.a1 = n;
      } else if (a0 < a1) {
        const end = Math.min(n, a1 + 256);
        const f = biquadStereo(outL, outR, "highpass", 1200, 0.8, 0, SR, tmpL, tmpR, a0, end);
        res = { L: f.L, R: f.R, a0, a1: end };
      } else {
        res = { L: tmpL, R: tmpR, a0: 0, a1: 0 };
      }
      return { L: res.L, R: res.R, gain: 0.58, a0: res.a0, a1: res.a1 };
    }
  },

  // =========================================================================
  // 11. CROSS FLARE (极光星芒) — Anamorphic Metallic "Shing!" Sparkle Glints
  // =========================================================================
  cross_flare: {
    kind: "send",
    audioTag: "星芒金属清鸣耀斑",
    // @section trait_cross_flare | 三重阻尼复振荡器金属星芒清鸣发送轨（活动窗口裁剪）
    apply(ctx) {
      const { midL, meta, elemKit, params } = ctx;
      const n = midL.length;
      const outL = allocTraitBuf(ctx, 14, n, true);
      const outR = allocTraitBuf(ctx, 15, n, true);
      const flareLen = clamp(params.flareLen ?? 32, 12, 52);
      const count = clamp(Math.round(params.count ?? 3), 1, 6);
      const decay = lerp(0.18, 0.56, (flareLen - 12) / 40);
      const basePitches = [2093.0, 2637.0, 3135.96, 3520.0, 4186.0];

      const targets = meta.impacts.length ? meta.impacts : [{ t: meta.peakSec ?? 0.35, strength: 0.9 }];
      const decRate = 7.5 / Math.max(0.25, decay * 2);
      const dStep = Math.exp(-decRate / SR);
      const activeMax = Math.ceil(Math.log(5000) / (decRate / SR));
      const inv55 = 1 / 55;
      let a0 = n, a1 = 0;

      for (let ti = 0; ti < targets.length; ti++) {
        const im = targets[ti];
        for (let k = 0; k < Math.min(count, 4); k++) {
          const t0 = im.t + k * 0.032;
          const s0 = Math.floor(t0 * SR);
          const len = Math.min(Math.floor(decay * SR), activeMax);
          const base = basePitches[(ti + k) % basePitches.length] * (elemKit ? elemKit.pitchDrift : 1.0);
          const pan = (k % 2 === 0 ? -0.42 : 0.42) * (k === 0 ? 0.3 : 1.0);
          const gL = (k === 0 ? 0.42 : 0.24) * im.strength * (1 - Math.max(0, pan) * 0.4);
          const gR = (k === 0 ? 0.42 : 0.24) * im.strength * (1 + Math.min(0, pan) * 0.4);
          const iEnd = s0 + len < n ? len : n - s0;
          if (s0 < 0 || iEnd <= 0) continue;
          if (s0 < a0) a0 = s0;
          if (s0 + iEnd > a1) a1 = s0 + iEnd;
          if (HAS_WASM_AUDIO && iEnd >= 64 && wasmTraitCrossFlare(outL, outR, n, s0, iEnd, base, gL, gR, dStep, SR)) continue;
          const w1 = (TWO_PI * base) / SR, w2 = w1 * 1.5, w3 = w1 * 2.005;
          const dr1 = Math.cos(w1) * dStep, di1 = Math.sin(w1) * dStep;
          const dr2 = Math.cos(w2) * dStep, di2 = Math.sin(w2) * dStep;
          const dr3 = Math.cos(w3) * dStep, di3 = Math.sin(w3) * dStep;
          let r1 = 1, m1 = 0, r2 = 0.45, m2 = 0, r3 = 0.25, m3 = 0;
          const atkEnd = iEnd < 55 ? iEnd : 55;
          for (let i = 0; i < atkEnd; i++) {
            const shimmer = (m1 + m2 + m3) * (i * inv55);
            outL[s0 + i] += shimmer * gL;
            outR[s0 + i] += shimmer * gR;
            let nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
            nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
            nr = r3 * dr3 - m3 * di3; m3 = r3 * di3 + m3 * dr3; r3 = nr;
          }
          for (let i = atkEnd; i < iEnd; i++) {
            const shimmer = m1 + m2 + m3;
            outL[s0 + i] += shimmer * gL;
            outR[s0 + i] += shimmer * gR;
            let nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
            nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
            nr = r3 * dr3 - m3 * di3; m3 = r3 * di3 + m3 * dr3; r3 = nr;
          }
        }
      }
      let res = { L: outL, R: outR, a0: a0 < a1 ? a0 : 0, a1: a0 < a1 ? a1 : 0 };
      if (elemKit) {
        const tmpL = allocTraitBuf(ctx, 16, n, true);
        const tmpR = allocTraitBuf(ctx, 17, n, true);
        if (a0 < a1) {
          res = colorInRange(elemKit, outL, outR, 0.72, tmpL, tmpR, a0, a1, n);
        } else {
          res = { L: tmpL, R: tmpR, a0: 0, a1: 0 };
        }
        addElementImpactHits(res.L, res.R, elemKit, targets, 0.44, meta.seed + 1111);
        for (let i = 0; i < targets.length; i++) {
          const hs0 = Math.max(0, Math.floor(targets[i].t * SR));
          const hs1 = Math.min(n, Math.ceil((targets[i].t + 0.42) * SR));
          if (res.a0 >= res.a1) { res.a0 = hs0; res.a1 = hs1; }
          else { if (hs0 < res.a0) res.a0 = hs0; if (hs1 > res.a1) res.a1 = hs1; }
        }
      }
      return { L: res.L, R: res.R, gain: 0.56, a0: res.a0, a1: res.a1 };
    }
  },

  // =========================================================================
  // 12. GLITCH TEAR (空间故障撕裂) — Sample-Accurate Micro-Stutter + Bitcrush!
  // =========================================================================
  glitch_tear: {
    kind: "insert",
    audioTag: "微切片卡顿 + 降采样撕裂",
    // @section trait_glitch_tear | 微切片卡顿重复与降采样量化插入处理
    apply(ctx) {
      const { coreL, coreR, meta, elemKit, params } = ctx;
      const n = coreL.length;
      const shift = clamp(params.shift ?? 7, 2, 14);
      const chaos = clamp(params.chaos ?? 0.65, 0.2, 1.0);
      const rng = mulberry32(meta.seed + 1212);
      const srcL = allocTraitBuf(ctx, 16, n, false);
      const srcR = allocTraitBuf(ctx, 17, n, false);
      srcL.set(coreL);
      srcR.set(coreR);

      const sliceCount = Math.round(lerp(5, 16, chaos) * meta.durationSec);
      const dsFactor = Math.max(2, Math.round(lerp(3, 14, (shift - 2) / 12)));
      const qLevels = Math.max(6, Math.round(lerp(28, 7, chaos)));
      const invQ = 1.15 / qLevels;

      if (n > 3200) {
        for (let s = 0; s < sliceCount; s++) {
          const start = Math.floor(rng() * (n - 3200));
          const env = sampleEnvelope(meta.env, start);
          if (env < 0.16) continue;
          const grainLen = Math.floor(lerp(0.012, 0.032, rng()) * SR);
          const repeats = 2 + Math.floor(rng() * 3);
          const offset = Math.floor((rng() - 0.5) * shift * 180);
          const srcStart = clamp(start + offset, 0, Math.max(0, n - grainLen - 1));
          const fadeOutStart = grainLen - 32;

          for (let r = 0; r < repeats; r++) {
            const dstStart = start + r * grainLen;
            if (dstStart + grainLen >= n) break;
            let holdL = 0, holdR = 0, dsCnt = 0;
            for (let k = 0; k < grainLen; k++) {
              if (dsCnt === 0) {
                holdL = Math.round(srcL[srcStart + k] * qLevels) * invQ;
                holdR = Math.round(srcR[srcStart + k] * qLevels) * invQ;
                dsCnt = dsFactor;
              }
              dsCnt--;
              const fade = k < 32 ? (k * 0.03125) : (k > fadeOutStart ? ((grainLen - k) * 0.03125) : 1);
              const w = fade * 0.88;
              const invW = 1 - w;
              coreL[dstStart + k] = coreL[dstStart + k] * invW + holdL * w;
              coreR[dstStart + k] = coreR[dstStart + k] * invW + holdR * w;
            }
          }
        }
      }
      if (elemKit) {
        elemKit.colorAudio(coreL, coreR, 0.5 * chaos, srcL, srcR);
        coreL.set(srcL);
        coreR.set(srcR);
      }
      if (ctx.expandCore) ctx.expandCore(0, n);
    }
  },

  // =========================================================================
  // 13. PIXEL DITHER (像素抖动) — Lightweight Ordered Retro Bit-Quantization
  // =========================================================================
  pixel_dither: {
    kind: "insert",
    audioTag: "有序复古像素量化颗粒",
    // @section trait_pixel_dither | 轻量确定性有序微量化与活动窗口采样保持插入处理
    apply(ctx) {
      const { coreL, coreR, meta, elemKit, params } = ctx;
      const n = Math.min(coreL.length, coreR.length);
      if (n < 2) return;
      const a0 = ctx.act0 ?? 0;
      const a1 = ctx.act1 ?? n;
      if (a0 >= a1) return;
      const strength = clamp(params.strength ?? 0.65, 0.2, 1.0);
      const cutoff = clamp(Math.round(params.cutoff ?? 4), 2, 5);
      const levels = Math.max(8, Math.round(lerp(42, 12, strength)));
      const invLevels = 1 / levels;
      const holdStep = Math.max(1, Math.round(lerp(1, 4, strength * (cutoff / 5))));
      const wet = clamp(0.28 + strength * 0.45, 0.15, 0.72);
      const dry = 1 - wet;
      const ditherAmp = invLevels * 0.45;
      const stepIdx0 = Math.floor(a0 / holdStep);
      const startI = stepIdx0 * holdStep;
      let rngA = (((meta.seed || 7) + 1313) + Math.imul(0x6d2b79f5, stepIdx0 * 2)) >>> 0;
      let hL = 0, hR = 0, cnt = 0;

      for (let i = startI; i < a1; i++) {
        if (cnt === 0) {
          rngA = (rngA + 0x6d2b79f5) | 0;
          let t1 = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
          t1 = (t1 + Math.imul(t1 ^ (t1 >>> 7), 61 | t1)) ^ t1;
          const r1 = ((t1 ^ (t1 >>> 14)) >>> 0) * INV_2_32;
          rngA = (rngA + 0x6d2b79f5) | 0;
          let t2 = Math.imul(rngA ^ (rngA >>> 15), 1 | rngA);
          t2 = (t2 + Math.imul(t2 ^ (t2 >>> 7), 61 | t2)) ^ t2;
          const r2 = ((t2 ^ (t2 >>> 14)) >>> 0) * INV_2_32;
          const d = (r1 - r2) * ditherAmp;
          hL = Math.round((coreL[i] + d) * levels) * invLevels;
          hR = Math.round((coreR[i] - d) * levels) * invLevels;
          cnt = holdStep;
        }
        cnt--;
        if (i >= a0) {
          coreL[i] = coreL[i] * dry + hL * wet;
          coreR[i] = coreR[i] * dry + hR * wet;
        }
      }
      let c0 = a0, c1 = a1;
      if (elemKit) {
        const tmpL = allocTraitBuf(ctx, 16, n, false);
        const tmpR = allocTraitBuf(ctx, 17, n, false);
        const cr = colorInRange(elemKit, coreL, coreR, 0.42 * strength, tmpL, tmpR, a0, a1, n);
        if (cr.a0 < cr.a1) {
          coreL.set(cr.L.subarray(cr.a0, cr.a1), cr.a0);
          coreR.set(cr.R.subarray(cr.a0, cr.a1), cr.a0);
          if (cr.a0 < c0) c0 = cr.a0;
          if (cr.a1 > c1) c1 = cr.a1;
        }
      }
      if (ctx.expandCore) ctx.expandCore(c0, c1);
    }
  },

  // =========================================================================
  // 14. HEAT SHIMMER (热浪折射) — Convective Stereo Delay Shimmer Send
  // =========================================================================
  heat_shimmer: {
    kind: "send",
    audioTag: "热浪对流立体声微颤折射",
    // @section trait_heat_shimmer | 基于上升热浪调制延迟的活动窗口立体声微颤发送轨
    apply(ctx) {
      const { midL, midR, meta, elemKit, params } = ctx;
      const n = Math.min(midL.length, midR.length);
      const act0 = ctx.act0 ?? 0;
      const act1 = ctx.act1 ?? n;
      const amp = clamp(params.amp ?? 2.5, 1, 5);
      const freq = clamp(params.freq ?? 0.16, 0.08, 0.30);
      const rateHz = lerp(2.4, 7.2, (freq - 0.08) / 0.22);
      const midDelay = Math.round(0.0042 * SR);
      const span = Math.round(lerp(0.0008, 0.0028, (amp - 1) / 4) * SR);
      const outL = allocTraitBuf(ctx, 14, n, false);
      const outR = allocTraitBuf(ctx, 15, n, false);
      const gain = clamp(0.32 + amp * 0.06, 0.30, 0.62);

      let a0 = n, a1 = 0;
      if (act0 < act1) {
        const s0 = act0;
        const s1 = Math.min(n, act1 + midDelay + span + 2);
        const bq1 = Math.min(n, s1 + 512);
        const wStep = (TWO_PI * rateHz) / SR;
        const cD = Math.cos(wStep), sD = Math.sin(wStep);
        let c = Math.cos(wStep * s0), s = Math.sin(wStep * s0);
        const loLim = act0 > 1 ? act0 - 1 : 1;
        const hiLim = act1 < n - 1 ? act1 : n - 1;
        for (let i = s0; i < s1; i++) {
          const pL = i - (midDelay + span * s);
          const pR = i - (midDelay + span * c);
          if (pL >= loLim && pL < hiLim) {
            const k = pL | 0, f = pL - k;
            outL[i] = (midL[k] + (midL[k + 1] - midL[k]) * f) * 0.72;
          } else {
            outL[i] = 0;
          }
          if (pR >= loLim && pR < hiLim) {
            const k = pR | 0, f = pR - k;
            outR[i] = (midR[k] + (midR[k + 1] - midR[k]) * f) * 0.72;
          } else {
            outR[i] = 0;
          }
          const nc = c * cD - s * sD;
          s = s * cD + c * sD;
          c = nc;
        }
        if (bq1 > s1) {
          outL.fill(0, s1, bq1);
          outR.fill(0, s1, bq1);
        }
        biquadStereo(outL, outR, "bandpass", 1350, 0.9, 0, SR, outL, outR, s0, bq1);
        a0 = s0;
        a1 = bq1;
      }
      let res = { L: outL, R: outR, a0: a0 < a1 ? a0 : 0, a1: a0 < a1 ? a1 : 0 };
      if (elemKit) {
        const tmpL = allocTraitBuf(ctx, 16, n, true);
        const tmpR = allocTraitBuf(ctx, 17, n, true);
        if (a0 < a1) {
          res = colorInRange(elemKit, outL, outR, 0.75, tmpL, tmpR, a0, a1, n);
        } else {
          res = { L: tmpL, R: tmpR, a0: 0, a1: 0 };
        }
        addEnvelopeFollowedBed(res.L, res.R, elemKit, meta.env, 0.18, 0.31);
        const envR = envelopeActiveRange(meta.env, n);
        if (envR) {
          if (res.a0 >= res.a1) { res.a0 = envR[0]; res.a1 = envR[1]; }
          else { if (envR[0] < res.a0) res.a0 = envR[0]; if (envR[1] > res.a1) res.a1 = envR[1]; }
        }
      }
      return { L: res.L, R: res.R, gain, a0: res.a0, a1: res.a1 };
    }
  },

  // =========================================================================
  // 15. RUNIC ORBIT (符文环轨) — Orbiting Harmonic Chime & Stereo Pan Send
  // =========================================================================
  runic_orbit: {
    kind: "send",
    audioTag: "符文轨道立体声环绕晶鸣",
    // @section trait_runic_orbit | 随轨道相位环绕摆动的符文泛音晶鸣发送轨（展开声部与分块包络）
    apply(ctx) {
      const { midL, meta, elemKit, params } = ctx;
      const n = midL.length;
      const outL = allocTraitBuf(ctx, 14, n, false);
      const outR = allocTraitBuf(ctx, 15, n, false);
      const count = clamp(Math.round(params.count ?? 5), 3, 8);
      const radius = clamp(params.radius ?? 28, 16, 42);
      const baseScale = [659.25, 880.0, 987.77, 1318.51, 1479.98, 1760.0];
      const pitchMul = (elemKit ? elemKit.pitchDrift : 1.0) * lerp(1.12, 0.88, (radius - 16) / 26);
      const twoPiOverSr = TWO_PI / SR;
      const orbitHz = lerp(1.4, 3.2, (count - 3) / 5);
      let a0 = n, a1 = 0;

      const envRange = envelopeActiveRange(meta.env, n);
      const s0 = envRange ? envRange[0] : 0;
      const s1 = envRange ? envRange[1] : n;
      if (s0 < s1) {
        a0 = s0; a1 = s1;
        outL.fill(0, s0, s1);
        outR.fill(0, s0, s1);
        const voices = Math.min(4, count);
        const w0 = twoPiOverSr * baseScale[0] * pitchMul;
        const w1 = twoPiOverSr * baseScale[1] * pitchMul;
        const w2 = twoPiOverSr * baseScale[2] * pitchMul;
        const w3 = twoPiOverSr * baseScale[3] * pitchMul;
        let r0 = 0.24, m0 = 0;
        let r1 = 0.24 / 1.25, m1 = 0;
        let r2 = 0.24 / 1.5, m2 = 0;
        let r3 = voices >= 4 ? (0.24 / 1.75) : 0, m3 = 0;
        const dr0 = Math.cos(w0), di0 = Math.sin(w0);
        const dr1 = Math.cos(w1), di1 = Math.sin(w1);
        const dr2 = Math.cos(w2), di2 = Math.sin(w2);
        const dr3 = Math.cos(w3), di3 = Math.sin(w3);

        const panStep = twoPiOverSr * orbitHz;
        const cP = Math.cos(panStep), sP = Math.sin(panStep);
        let cp = Math.cos(panStep * s0), sp = Math.sin(panStep * s0);

        const envObj = meta.env;
        const envData = envObj?.data;
        const envLen = envData ? envData.length : 0;
        const hop = envObj?.hop || 1;
        const invHop = 1 / hop;
        const hasV4 = voices >= 4;

        let i = s0;
        while (i < s1) {
          let blkEnd = s1;
          let envVal = 0;
          let dEnv = 0;
          if (envLen > 0) {
            const fIdx = Math.floor(i * invHop);
            const nextEdge = (fIdx + 1) * hop;
            if (nextEdge < blkEnd) blkEnd = nextEdge;
            if (fIdx >= envLen - 1) {
              envVal = envData[envLen - 1];
              dEnv = 0;
            } else {
              const eA = envData[fIdx];
              const eB = envData[fIdx + 1];
              dEnv = (eB - eA) * invHop;
              envVal = eA + dEnv * (i - fIdx * hop);
            }
          }
          if (hasV4) {
            for (; i < blkEnd; i++) {
              if (envVal > 0.02) {
                const sig = m0 + m1 + m2 + m3;
                outL[i] = sig * (0.62 - sp * 0.36) * envVal;
                outR[i] = sig * (0.62 + sp * 0.36) * envVal;
              }
              envVal += dEnv;
              let nr = r0 * dr0 - m0 * di0; m0 = r0 * di0 + m0 * dr0; r0 = nr;
              nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
              nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
              nr = r3 * dr3 - m3 * di3; m3 = r3 * di3 + m3 * dr3; r3 = nr;
              const ncp = cp * cP - sp * sP; sp = sp * cP + cp * sP; cp = ncp;
            }
          } else {
            for (; i < blkEnd; i++) {
              if (envVal > 0.02) {
                const sig = m0 + m1 + m2;
                outL[i] = sig * (0.62 - sp * 0.36) * envVal;
                outR[i] = sig * (0.62 + sp * 0.36) * envVal;
              }
              envVal += dEnv;
              let nr = r0 * dr0 - m0 * di0; m0 = r0 * di0 + m0 * dr0; r0 = nr;
              nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
              nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
              const ncp = cp * cP - sp * sP; sp = sp * cP + cp * sP; cp = ncp;
            }
          }
        }
      }
      let res = { L: outL, R: outR, a0: a0 < a1 ? a0 : 0, a1: a0 < a1 ? a1 : 0 };
      if (elemKit) {
        const tmpL = allocTraitBuf(ctx, 16, n, true);
        const tmpR = allocTraitBuf(ctx, 17, n, true);
        if (a0 < a1) {
          res = colorInRange(elemKit, outL, outR, 0.72, tmpL, tmpR, a0, a1, n);
        } else {
          res = { L: tmpL, R: tmpR, a0: 0, a1: 0 };
        }
        if (meta.impacts?.length) {
          addElementImpactHits(res.L, res.R, elemKit, meta.impacts, 0.35, (meta.seed || 17) + 1505);
          for (let k = 0; k < meta.impacts.length; k++) {
            const hs0 = Math.max(0, Math.floor(meta.impacts[k].t * SR));
            const hs1 = Math.min(n, Math.ceil((meta.impacts[k].t + 0.42) * SR));
            if (res.a0 >= res.a1) { res.a0 = hs0; res.a1 = hs1; }
            else { if (hs0 < res.a0) res.a0 = hs0; if (hs1 > res.a1) res.a1 = hs1; }
          }
        }
      }
      return { L: res.L, R: res.R, gain: 0.48, a0: res.a0, a1: res.a1 };
    }
  }
};
