/**
 * Layer 1: Immutable Atomic Element Acoustic Kits (6 Elements)
 *
 * STRICT ARCHITECTURAL GUARANTEE:
 * - Each Element Kit is synthesized ONCE with ZERO knowledge of any Body.
 * - Contains 3 universal acoustic components mirroring Visual Element 4-Tuple:
 *     1. `colorAudio(L, R, intensity)`  <-> Visual `ramp` (Spectral timbre transformation)
 *     2. `loopL / loopR` (1.8s seamless) <-> Visual `edgeMode` (Envelope-followed texture bed)
 *     3. `hits[0..2]` (0.28s one-shots)  <-> Visual `decorate()` (Impact-synced micro-bursts)
 *     4. `pitchDrift`                    <-> Visual `motionY` (Acoustic buoyancy/gravity drift)
 */
import {
  SR,
  SIN_LUT,
  SIN_LUT_MASK,
  SIN_LUT_SCALE,
  TANH_LUT,
  TANH_LUT_SCALE,
  biquadStereo,
  clamp,
  computeBiquadCoeffs,
  createStereo,
  fastSinSmall,
  fastTanh,
  fbm1,
  lerp,
  masterLimit,
  mixStamp,
  mulberry32
} from "./dsp_core.js";
import {
  HAS_WASM_AUDIO,
  wasmAddEnvelopeFollowedBed,
  wasmColorFire,
  wasmColorHoly,
  wasmColorIce,
  wasmColorThunder,
  wasmColorVenom,
  wasmColorVoid
} from "./wasm-audio.js";

const TWO_PI = Math.PI * 2;
const INV_2_32 = 1 / 4294967296;
const kitCache = new Map();
const _bqC = new Float64Array(5);

// Reusable L1-resident comb delay lines for fused ice & holy colorAudio
const _comb1L = new Float32Array(512);
const _comb1R = new Float32Array(512);
const _comb2L = new Float32Array(512);
const _comb2R = new Float32Array(512);

// @section make_seamless_loop | 通过 120ms 等功率交叉淡化制作无缝循环缓冲
/** Make any buffer seamlessly loopable via 120ms overlap crossfade */
function makeSeamlessLoop(L, R, fadeSamples = 5200) {
  const n = L.length;
  const outLen = n - fadeSamples;
  const oL = new Float32Array(outLen), oR = new Float32Array(outLen);
  oL.set(L.subarray(0, outLen));
  oR.set(R.subarray(0, outLen));
  const step = (Math.PI * 0.5) / fadeSamples;
  const cD = Math.cos(step), sD = Math.sin(step);
  let wB = 1, wA = 0;
  for (let i = 0; i < fadeSamples; i++) {
    oL[i] = oL[i] * wA + L[outLen + i] * wB;
    oR[i] = oR[i] * wA + R[outLen + i] * wB;
    const nwB = wB * cD - wA * sD;
    wA = wA * cD + wB * sD;
    wB = nwB;
  }
  return { L: oL, R: oR };
}

/** Synthesize the 6 standalone Element Kits ONCE (zero body coupling!) */
const KIT_BUILDERS = {
  // =========================================================================
  // 🔥 FIRE — Warm roaring flame bed + dense ember crackles + warm overdrive
  // =========================================================================
  // @section kit_fire | 合成火元素循环底噪、爆裂瞬态与单遍融合染色器
  fire() {
    const rng = mulberry32(1001);
    const raw = createStereo(2.0);
    const rawL = raw.L, rawR = raw.R;
    let brL = 0, brR = 0, billow = 0.52;
    const invSr = 1 / SR;
    let ra = 1001 >>> 0;
    for (let i = 0; i < raw.len; i++) {
      if ((i & 15) === 0) billow = 0.52 + 0.48 * fbm1((i * invSr) * 6.2);
      ra = (ra + 0x6d2b79f5) | 0;
      let t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const wnL = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
      ra = (ra + 0x6d2b79f5) | 0;
      t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const wnR = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
      brL = brL * 0.945 + wnL * 0.14;
      brR = brR * 0.945 + wnR * 0.14;
      rawL[i] = brL * 2.4 * billow;
      rawR[i] = brR * 2.4 * billow;
    }
    const rngAfter = mulberry32(ra);
    biquadStereo(rawL, rawR, "highpass", 320, 0.7, 0, SR, rawL, rawR);
    biquadStereo(rawL, rawR, "lowpass", 2600, 0.75, 0, SR, rawL, rawR);
    for (let p = 0; p < 54; p++) {
      const pos = Math.floor(rngAfter() * (raw.len - 320));
      const amp = lerp(0.28, 0.78, rngAfter());
      const pan = rngAfter() * 2 - 1;
      const dur = 35 + Math.floor(rngAfter() * 85);
      const popHz = lerp(1600, 3800, rngAfter());
      const dStep = Math.exp(-1 / (dur * 0.18));
      const w = (TWO_PI * popHz) / SR;
      const dr = Math.cos(w), di = Math.sin(w);
      let re = 1, im = 0, env = amp;
      const gL = pan < 0 ? 1 : 0.4, gR = pan > 0 ? 1 : 0.4;
      for (let k = 0; k < dur; k++) {
        const cr = (im * 0.55 + (rngAfter() * 2 - 1) * 0.45) * env;
        rawL[pos + k] += cr * gL;
        rawR[pos + k] += cr * gR;
        env *= dStep;
        const nre = re * dr - im * di; im = re * di + im * dr; re = nre;
      }
    }
    const loop = makeSeamlessLoop(rawL, rawR);

    const hits = [0, 1, 2].map(v => {
      const h = createStereo(0.32);
      const hL = h.L, hR = h.R;
      const hr = mulberry32(1100 + v * 37);
      const invLen = 1 / h.len;
      const invAtk = 1 / (SR * 0.008);
      const envMul = Math.exp(-4.5 * invLen);
      let envDec = 1;
      for (let i = 0; i < h.len; i++) {
        const u = i * invLen;
        const atk = i * invAtk;
        const flare = (atk < 1 ? atk : 1) * envDec;
        envDec *= envMul;
        const pop = hr() < 0.012 * (1 - u) ? (hr() * 2 - 1) * 2.8 : 0;
        hL[i] = ((hr() * 2 - 1) * 0.8 + pop) * flare;
        hR[i] = ((hr() * 2 - 1) * 0.8 + pop) * flare;
      }
      const hf = biquadStereo(hL, hR, "bandpass", 950 + v * 180, 0.85);
      const hfL = hf.L, hfR = hf.R;
      for (let i = 0; i < h.len; i++) {
        hL[i] = fastTanh(hfL[i] * 2.4 + hL[i] * 0.38);
        hR[i] = fastTanh(hfR[i] * 2.4 + hR[i] * 0.38);
      }
      return h;
    });

    return {
      id: "fire",
      audioTag: "炽焰过载 + 火星爆裂",
      pitchDrift: 1.03,
      loopL: loop.L,
      loopR: loop.R,
      hits,
      // @section fire_color_audio | 火元素单遍融合峰值滤波、查表饱和与可选混入染色
      colorAudio(L, R, intensity = 1.0, outL = null, outR = null, start = 0, end = -1, outBlend = 1) {
        const n = Math.min(L.length, R.length);
        const dstL = outL || new Float32Array(n);
        const dstR = outR || new Float32Array(n);
        const s0 = start > 0 ? (start < n ? start : n) : 0;
        const s1 = end >= 0 && end < n ? end : n;
        if (s0 >= s1) return { L: dstL, R: dstR };
        computeBiquadCoeffs("peaking", 420, 0.9, 5.5 * intensity, SR, _bqC);
        const b0 = _bqC[0], b1 = _bqC[1], b2 = _bqC[2], a1 = _bqC[3], a2 = _bqC[4];
        const drive = 1 + 2.6 * intensity;
        const bias = 0.06 * intensity;
        const biasU = bias * drive;
        const biasTanh = biasU <= -4 ? -1 : (biasU >= 4 ? 1 : TANH_LUT[((biasU + 4) * TANH_LUT_SCALE) | 0]);
        const mix = clamp(intensity * 0.85) * outBlend;
        const dryKeep = 1 - mix;
        const wetScale = 0.82 * mix;
        if (HAS_WASM_AUDIO && (s1 - s0) >= 64 && wasmColorFire(L, R, dstL, dstR, s0, s1, b0, b1, b2, a1, a2, drive, bias, biasTanh, dryKeep, wetScale)) {
          return { L: dstL, R: dstR };
        }
        let zL1 = 0, zL2 = 0, zR1 = 0, zR2 = 0;

        for (let i = s0; i < s1; i++) {
          const xL = L[i];
          const wL = b0 * xL + zL1;
          zL1 = b1 * xL - a1 * wL + zL2;
          zL2 = b2 * xL - a2 * wL;
          const uL = (wL + bias) * drive;
          const tL = uL <= -4 ? -1 : (uL >= 4 ? 1 : TANH_LUT[((uL + 4) * TANH_LUT_SCALE) | 0]);
          dstL[i] = xL * dryKeep + (tL - biasTanh) * wetScale;

          const xR = R[i];
          const wR = b0 * xR + zR1;
          zR1 = b1 * xR - a1 * wR + zR2;
          zR2 = b2 * xR - a2 * wR;
          const uR = (wR + bias) * drive;
          const tR = uR <= -4 ? -1 : (uR >= 4 ? 1 : TANH_LUT[((uR + 4) * TANH_LUT_SCALE) | 0]);
          dstR[i] = xR * dryKeep + (tR - biasTanh) * wetScale;
        }
        return { L: dstL, R: dstR };
      }
    };
  },

  // =========================================================================
  // ❄️ ICE — Crystalline frost wind + glass shatter hits + metallic comb filter
  // =========================================================================
  // @section kit_ice | 合成冰元素晶风底噪、碎冰瞬态与单遍双梳高架染色器
  ice() {
    const raw = createStereo(2.0);
    const rawL = raw.L, rawR = raw.R;
    let brL = 0, brR = 0, shimmer = 0.52;
    const invSr = 1 / SR;
    let ra = 2002 >>> 0;
    for (let i = 0; i < raw.len; i++) {
      if ((i & 15) === 0) {
        const t = i * invSr;
        shimmer = 0.52 + 0.48 * Math.sin(TWO_PI * 2.1 * t + fbm1(t * 3.5) * 2.5);
      }
      ra = (ra + 0x6d2b79f5) | 0;
      let t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const nL = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
      ra = (ra + 0x6d2b79f5) | 0;
      t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const nR = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
      brL = brL * 0.88 + nL * 0.24;
      brR = brR * 0.88 + nR * 0.24;
      rawL[i] = brL * shimmer * 0.42;
      rawR[i] = brR * shimmer * 0.42;
    }
    const rng = mulberry32(ra);
    biquadStereo(rawL, rawR, "bandpass", 3100, 1.8, 0, SR, rawL, rawR);
    const crystalHz = [2637, 3136, 3951, 4698, 5274, 6271];
    const twoPiOverSr = TWO_PI / SR;
    for (let c = 0; c < 42; c++) {
      const pos = Math.floor(rng() * (raw.len - 2600));
      const hz = crystalHz[Math.floor(rng() * crystalHz.length)] * lerp(0.96, 1.04, rng());
      const pan = rng() * 2 - 1;
      const dur = 1200 + Math.floor(rng() * 1400);
      const gL = (pan < 0 ? 1 : 0.4) * 0.34, gR = (pan > 0 ? 1 : 0.4) * 0.34;
      const dStep = Math.exp(-1 / (dur * 0.25));
      const w1 = twoPiOverSr * hz, w2 = w1 * 1.414;
      const dr1 = Math.cos(w1) * dStep, di1 = Math.sin(w1) * dStep;
      const dr2 = Math.cos(w2) * dStep, di2 = Math.sin(w2) * dStep;
      let r1 = 1, m1 = 0, r2 = 0.4, m2 = 0;
      const atkEnd = dur < 25 ? dur : 25;
      for (let k = 0; k < atkEnd; k++) {
        const s = (m1 + m2) * (k / 25);
        rawL[pos + k] += s * gL;
        rawR[pos + k] += s * gR;
        let nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
        nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
      }
      for (let k = atkEnd; k < dur; k++) {
        const s = m1 + m2;
        rawL[pos + k] += s * gL;
        rawR[pos + k] += s * gR;
        let nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
        nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
      }
    }
    const loop = makeSeamlessLoop(rawL, rawR);

    const hits = [0, 1, 2].map(v => {
      const h = createStereo(0.32);
      const hL = h.L, hR = h.R;
      const hr = mulberry32(2200 + v * 53);
      const nDecMul = Math.exp(-1 / 45);
      for (let sh = 0; sh < 14; sh++) {
        const delay = Math.floor(hr() * 0.065 * SR);
        const hz = lerp(2100, 7800, hr());
        const dur = Math.floor(lerp(0.035, 0.16, hr()) * SR);
        const pan = hr() * 2 - 1;
        const kEnd = delay + dur < h.len ? dur : h.len - delay;
        const gL = (1 - Math.max(0, pan) * 0.5) * 0.42;
        const gR = (1 + Math.min(0, pan) * 0.5) * 0.42;
        const dStep = Math.exp(-1 / (dur * 0.24));
        const w1 = twoPiOverSr * hz, w2 = w1 * 1.58;
        const dr1 = Math.cos(w1) * dStep, di1 = Math.sin(w1) * dStep;
        const dr2 = Math.cos(w2) * dStep, di2 = Math.sin(w2) * dStep;
        let r1 = 1, m1 = 0, r2 = 0.55, m2 = 0;
        let eTot = 1, nEnv = 0.35;
        for (let k = 0; k < kEnd; k++) {
          const atk = k < 12 ? k / 12 : 1;
          const sig = ((m1 + m2) + (hr() * 2 - 1) * nEnv * eTot) * atk;
          hL[delay + k] += sig * gL;
          hR[delay + k] += sig * gR;
          eTot *= dStep;
          nEnv *= nDecMul;
          let nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
          nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
        }
      }
      biquadStereo(hL, hR, "highpass", 1400, 0.8, 0, SR, hL, hR);
      return { L: hL, R: hR, len: h.len, sr: SR };
    });

    return {
      id: "ice",
      audioTag: "晶体梳状共振 + 碎冰脆裂",
      pitchDrift: 1.07,
      loopL: loop.L,
      loopR: loop.R,
      hits,
      // @section ice_color_audio | 冰元素单遍融合双级梳状滤波、高频高架与可选混入染色
      colorAudio(L, R, intensity = 1.0, outL = null, outR = null, start = 0, end = -1, outBlend = 1) {
        const n = Math.min(L.length, R.length);
        const dstL = outL || new Float32Array(n);
        const dstR = outR || new Float32Array(n);
        const s0 = start > 0 ? (start < n ? start : n) : 0;
        const s1 = end >= 0 && end < n ? end : n;
        if (s0 >= s1) return { L: dstL, R: dstR };
        const fb1 = clamp(0.62 * intensity, -0.99, 0.99);
        const w1 = clamp(0.58 * intensity, 0, 1);
        const dry1 = 1 - w1 * 0.45;
        const d1L = Math.max(4, Math.round((3.6 * SR) / 1000));
        const d1R = Math.max(4, Math.round((3.6 * 1.07 * SR) / 1000));

        const fb2 = clamp(0.48 * intensity, -0.99, 0.99);
        const w2 = clamp(0.42 * intensity, 0, 1);
        const dry2 = 1 - w2 * 0.45;
        const d2L = Math.max(4, Math.round((6.3 * SR) / 1000));
        const d2R = Math.max(4, Math.round((6.3 * 1.07 * SR) / 1000));

        _comb1L.fill(0, 0, d1L); _comb1R.fill(0, 0, d1R);
        _comb2L.fill(0, 0, d2L); _comb2R.fill(0, 0, d2R);
        let p1L = 0, p1R = 0, p2L = 0, p2R = 0;

        computeBiquadCoeffs("highshelf", 3400, 0.8, 7.5 * intensity, SR, _bqC);
        const b0 = _bqC[0], b1 = _bqC[1], b2 = _bqC[2], a1 = _bqC[3], a2 = _bqC[4];
        if (HAS_WASM_AUDIO && (s1 - s0) >= 64 && wasmColorIce(L, R, dstL, dstR, s0, s1, fb1, w1, dry1, d1L, d1R, fb2, w2, dry2, d2L, d2R, b0, b1, b2, a1, a2, outBlend)) {
          return { L: dstL, R: dstR };
        }
        let zL1 = 0, zL2 = 0, zR1 = 0, zR2 = 0;
        const obDry = 1 - outBlend;

        if (outBlend === 1) {
          for (let i = s0; i < s1; i++) {
            const xL = L[i];
            const t1L = _comb1L[p1L];
            _comb1L[p1L] = xL + t1L * fb1;
            if (++p1L === d1L) p1L = 0;
            const m1L = xL * dry1 + t1L * w1;
            const t2L = _comb2L[p2L];
            _comb2L[p2L] = m1L + t2L * fb2;
            if (++p2L === d2L) p2L = 0;
            const m2L = m1L * dry2 + t2L * w2;
            const yL = b0 * m2L + zL1;
            zL1 = b1 * m2L - a1 * yL + zL2;
            zL2 = b2 * m2L - a2 * yL;
            dstL[i] = yL;

            const xR = R[i];
            const t1R = _comb1R[p1R];
            _comb1R[p1R] = xR + t1R * fb1;
            if (++p1R === d1R) p1R = 0;
            const m1R = xR * dry1 + t1R * w1;
            const t2R = _comb2R[p2R];
            _comb2R[p2R] = m1R + t2R * fb2;
            if (++p2R === d2R) p2R = 0;
            const m2R = m1R * dry2 + t2R * w2;
            const yR = b0 * m2R + zR1;
            zR1 = b1 * m2R - a1 * yR + zR2;
            zR2 = b2 * m2R - a2 * yR;
            dstR[i] = yR;
          }
        } else {
          for (let i = s0; i < s1; i++) {
            const xL = L[i];
            const t1L = _comb1L[p1L];
            _comb1L[p1L] = xL + t1L * fb1;
            if (++p1L === d1L) p1L = 0;
            const m1L = xL * dry1 + t1L * w1;
            const t2L = _comb2L[p2L];
            _comb2L[p2L] = m1L + t2L * fb2;
            if (++p2L === d2L) p2L = 0;
            const m2L = m1L * dry2 + t2L * w2;
            const yL = b0 * m2L + zL1;
            zL1 = b1 * m2L - a1 * yL + zL2;
            zL2 = b2 * m2L - a2 * yL;
            dstL[i] = xL * obDry + yL * outBlend;

            const xR = R[i];
            const t1R = _comb1R[p1R];
            _comb1R[p1R] = xR + t1R * fb1;
            if (++p1R === d1R) p1R = 0;
            const m1R = xR * dry1 + t1R * w1;
            const t2R = _comb2R[p2R];
            _comb2R[p2R] = m1R + t2R * fb2;
            if (++p2R === d2R) p2R = 0;
            const m2R = m1R * dry2 + t2R * w2;
            const yR = b0 * m2R + zR1;
            zR1 = b1 * m2R - a1 * yR + zR2;
            zR2 = b2 * m2R - a2 * yR;
            dstR[i] = xR * obDry + yR * outBlend;
          }
        }
        return { L: dstL, R: dstR };
      }
    };
  },

  // =========================================================================
  // ⚡ THUNDER — High-voltage plasma arc hum + sharp lightning whip cracks
  // =========================================================================
  // @section kit_thunder | 合成雷元素高压电弧底噪、雷鞭瞬态与单遍斩波染色器
  thunder() {
    const raw = createStereo(2.0);
    const rawL = raw.L, rawR = raw.R;
    const w120 = (TWO_PI * 120) / SR, c1D = Math.cos(w120), s1D = Math.sin(w120);
    const w240 = (TWO_PI * 240) / SR, c2D = Math.cos(w240), s2D = Math.sin(w240);
    const w660 = (TWO_PI * 660) / SR, c3D = Math.cos(w660), s3D = Math.sin(w660);
    let c1 = 1, s1 = 0, c2 = 1, s2 = 0, c3 = 1, s3 = 0;
    const invSr = 1 / SR;
    let gate = 1;
    let ra = 3003 >>> 0;
    for (let i = 0; i < raw.len; i++) {
      if ((i & 15) === 0) gate = fbm1((i * invSr) * 28) > 0.36 ? 1 : 0.18;
      const buzz = fastTanh((s1 + 0.6 * s2 + 0.5 * s3) * 3.2);
      ra = (ra + 0x6d2b79f5) | 0;
      let t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const staticL = (((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1) * 0.65;
      ra = (ra + 0x6d2b79f5) | 0;
      t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const staticR = (((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1) * 0.65;
      rawL[i] = (buzz * 0.35 + staticL) * gate;
      rawR[i] = (buzz * 0.35 + staticR) * gate;
      let n = c1 * c1D - s1 * s1D; s1 = s1 * c1D + c1 * s1D; c1 = n;
      n = c2 * c2D - s2 * s2D; s2 = s2 * c2D + c2 * s2D; c2 = n;
      n = c3 * c3D - s3 * s3D; s3 = s3 * c3D + c3 * s3D; c3 = n;
    }
    const rng = mulberry32(ra);
    biquadStereo(rawL, rawR, "bandpass", 2600, 1.15, 0, SR, rawL, rawR);
    const snapMul = Math.exp(-1 / 42);
    for (let z = 0; z < 32; z++) {
      const pos = Math.floor(rng() * (raw.len - 600));
      const pan = rng() * 2 - 1;
      const gL = (pan < 0 ? 1 : 0.35) * 0.95, gR = (pan > 0 ? 1 : 0.35) * 0.95;
      let env = 1;
      for (let k = 0; k < 280; k++) {
        const s = fastTanh((rng() * 2 - 1) * 3.5) * env;
        rawL[pos + k] += s * gL;
        rawR[pos + k] += s * gR;
        env *= snapMul;
      }
    }
    const loop = makeSeamlessLoop(rawL, rawR);

    const hits = [0, 1, 2].map(v => {
      const h = createStereo(0.30);
      const hL = h.L, hR = h.R;
      const hr = mulberry32(3300 + v * 61);
      const crackMul = Math.exp(-85 / SR);
      const arcMul = Math.exp(-14 / SR);
      const chirMul = Math.exp(-3 / h.len);
      const wArc = (TWO_PI * (95 + v * 15)) / SR;
      const cA = Math.cos(wArc), sA = Math.sin(wArc);
      let ca = 1, sa = 0, crack = 1.4, arcE = 1, chirF = 2400;
      const rGain = v % 2 === 0 ? 0.92 : 1.0;
      for (let i = 0; i < h.len; i++) {
        const arc = arcE * (sa >= 0 ? 1 : 0);
        const sinChirp = SIN_LUT[((TWO_PI * chirF * (i * invSr)) * SIN_LUT_SCALE) & SIN_LUT_MASK];
        const z = fastTanh(((hr() * 2 - 1) * (crack + arc * 0.65) + sinChirp * 0.45 * crack) * 2.5);
        hL[i] = z;
        hR[i] = z * rGain;
        crack *= crackMul;
        arcE *= arcMul;
        chirF *= chirMul;
        const nca = ca * cA - sa * sA; sa = sa * cA + ca * sA; ca = nca;
      }
      biquadStereo(hL, hR, "highpass", 650, 0.75, 0, SR, hL, hR);
      return { L: hL, R: hR, len: h.len, sr: SR };
    });

    return {
      id: "thunder",
      audioTag: "高压斩波电弧 + 雷鞭脆击",
      pitchDrift: 1.04,
      loopL: loop.L,
      loopR: loop.R,
      hits,
      // @section thunder_color_audio | 雷元素单遍融合峰值滤波、查表斩波与可选混入染色
      colorAudio(L, R, intensity = 1.0, outL = null, outR = null, start = 0, end = -1, outBlend = 1) {
        const n = Math.min(L.length, R.length);
        const dstL = outL || new Float32Array(n);
        const dstR = outR || new Float32Array(n);
        const s0 = start > 0 ? (start < n ? start : n) : 0;
        const s1 = end >= 0 && end < n ? end : n;
        if (s0 >= s1) return { L: dstL, R: dstR };
        computeBiquadCoeffs("peaking", 3100, 1.3, 6.5 * intensity, SR, _bqC);
        const b0 = _bqC[0], b1 = _bqC[1], b2 = _bqC[2], a1 = _bqC[3], a2 = _bqC[4];
        const drv = 1 + 2.4 * intensity;
        const mix = clamp(intensity * 0.82) * outBlend;
        const oneMinusMix = 1 - mix;
        const amDepth = 0.36 * intensity;
        if (HAS_WASM_AUDIO && (s1 - s0) >= 64 && wasmColorThunder(L, R, dstL, dstR, s0, s1, b0, b1, b2, a1, a2, drv, mix, oneMinusMix, amDepth, SR)) {
          return { L: dstL, R: dstR };
        }
        const invSr = 1 / SR;
        const w72Lut = (TWO_PI * 72 * invSr) * SIN_LUT_SCALE;
        const noiseScale = 5 * SIN_LUT_SCALE;
        let zL1 = 0, zL2 = 0, zR1 = 0, zR2 = 0;

        let i = s0;
        while (i < s1) {
          const blkEnd = i + 16 < s1 ? i + 16 : s1;
          const amOff = fbm1((i * invSr) * 24) * noiseScale;
          let ph = i * w72Lut + amOff;
          for (; i < blkEnd; i++) {
            const am = (1 - amDepth * (0.5 + 0.5 * SIN_LUT[(ph | 0) & SIN_LUT_MASK])) * mix;
            ph += w72Lut;

            const xL = L[i];
            const yL = b0 * xL + zL1;
            zL1 = b1 * xL - a1 * yL + zL2;
            zL2 = b2 * xL - a2 * yL;
            let cL = yL * drv;
            cL = cL < -0.82 ? -0.82 : (cL > 0.82 ? 0.82 : cL);
            dstL[i] = xL * oneMinusMix + cL * am;

            const xR = R[i];
            const yR = b0 * xR + zR1;
            zR1 = b1 * xR - a1 * yR + zR2;
            zR2 = b2 * xR - a2 * yR;
            let cR = yR * drv;
            cR = cR < -0.82 ? -0.82 : (cR > 0.82 ? 0.82 : cR);
            dstR[i] = xR * oneMinusMix + cR * am;
          }
        }
        return { L: dstL, R: dstR };
      }
    };
  },

  // =========================================================================
  // ☠️ VENOM — Bubbling corrosive acid sizzle + wet resonant squelch phaser
  // =========================================================================
  // @section kit_venom | 合成毒元素冒泡酸蚀底噪、飞溅瞬态与分块扫频染色器
  venom() {
    const raw = createStereo(2.0);
    const rawL = raw.L, rawR = raw.R;
    let ra = 4004 >>> 0;
    for (let i = 0; i < raw.len; i++) {
      ra = (ra + 0x6d2b79f5) | 0;
      let t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      rawL[i] = (((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1) * 0.32;
      ra = (ra + 0x6d2b79f5) | 0;
      t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      rawR[i] = (((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1) * 0.32;
    }
    const rng = mulberry32(ra);
    biquadStereo(rawL, rawR, "bandpass", 4200, 1.4, 0, SR, rawL, rawR);
    const twoPiOverSr = TWO_PI / SR;
    for (let b = 0; b < 58; b++) {
      const pos = Math.floor(rng() * (raw.len - 2200));
      const f0 = lerp(240, 620, rng());
      const f1 = f0 * lerp(2.1, 3.4, rng());
      const dur = Math.floor(lerp(0.018, 0.048, rng()) * SR);
      const pan = rng() * 2 - 1;
      const gL = (1 - Math.max(0, pan) * 0.5) * 0.52;
      const gR = (1 + Math.min(0, pan) * 0.5) * 0.52;
      const logRatio = Math.log(f1 / f0);
      const invDur = 1 / dur;
      const eStep = Math.PI * invDur;
      const cE = Math.cos(eStep), sE = Math.sin(eStep);
      const aExp = logRatio * invDur * invDur;
      const rStep = Math.exp(2 * aExp);
      let rMul = Math.exp(aExp);
      let hz = f0;
      const kScale = twoPiOverSr * SIN_LUT_SCALE;
      let ce = 1, se = 0, ph = 0;
      for (let k = 0; k < dur; k++) {
        ph += kScale * hz;
        hz *= rMul;
        rMul *= rStep;
        const s = SIN_LUT[(ph | 0) & SIN_LUT_MASK] * se;
        rawL[pos + k] += s * gL;
        rawR[pos + k] += s * gR;
        const nce = ce * cE - se * sE; se = se * cE + ce * sE; ce = nce;
      }
    }
    const loop = makeSeamlessLoop(rawL, rawR);

    const hits = [0, 1, 2].map(v => {
      const h = createStereo(0.32);
      const hL = h.L, hR = h.R;
      const hr = mulberry32(4400 + v * 71);
      let lp = 0, bp = 0, fc = 0.2;
      const invLen = 1 / h.len;
      const envMul = Math.exp(-3.8 * invLen);
      let envDec = 1;
      const piOverSr = Math.PI / SR;
      for (let i = 0; i < h.len; i++) {
        if ((i & 15) === 0) {
          const u = i * invLen;
          const freq = lerp(1900, 420, Math.pow(u, 0.55));
          fc = clamp(2 * fastSinSmall(piOverSr * freq), 0.02, 1.2);
        }
        const wn = hr() * 2 - 1;
        const hp = wn - lp - 0.28 * bp;
        bp += fc * hp; lp += fc * bp;
        const env = (i < 120 ? i / 120 : 1) * envDec;
        envDec *= envMul;
        hL[i] = bp * env * 1.45;
        hR[i] = bp * env * 1.35;
      }
      for (let bb = 0; bb < 5; bb++) {
        const off = Math.floor(hr() * 0.14 * SR);
        const bf = lerp(340, 740, hr());
        const eStep = Math.PI / 1400;
        const cE = Math.cos(eStep), sE = Math.sin(eStep);
        let ce = 1, se = 0, ph = 0;
        const kEnd = off + 1400 < h.len ? 1400 : h.len - off;
        for (let k = 0; k < kEnd; k++) {
          const u = k / 1400;
          ph += twoPiOverSr * bf * (1 + u * 2.1) * SIN_LUT_SCALE;
          const s = SIN_LUT[(ph | 0) & SIN_LUT_MASK] * se * 0.45;
          hL[off + k] += s;
          hR[off + k] += s;
          const nce = ce * cE - se * sE; se = se * cE + ce * sE; ce = nce;
        }
      }
      return h;
    });

    return {
      id: "venom",
      audioTag: "酸腐共鸣移相 + 冒泡嘶蚀",
      pitchDrift: 0.91,
      loopL: loop.L,
      loopR: loop.R,
      hits,
      // @section venom_color_audio | 毒元素分块控制率带通共鸣移相与可选混入染色
      colorAudio(L, R, intensity = 1.0, outL = null, outR = null, start = 0, end = -1, outBlend = 1) {
        const n = Math.min(L.length, R.length);
        const dstL = outL || new Float32Array(n);
        const dstR = outR || new Float32Array(n);
        const s0 = start > 0 ? (start < n ? start : n) : 0;
        const s1 = end >= 0 && end < n ? end : n;
        if (s0 >= s1) return { L: dstL, R: dstR };
        let lpL = 0, bpL = 0, lpR = 0, bpR = 0;
        const mix = clamp(intensity * 0.85) * outBlend;
        const dryKeep = 1 - mix + 0.32 * mix;
        const wetBp = 1.35 * mix;
        if (HAS_WASM_AUDIO && (s1 - s0) >= 64 && wasmColorVenom(L, R, dstL, dstR, s0, s1, dryKeep, wetBp, SR)) {
          return { L: dstL, R: dstR };
        }
        const piOverSr = Math.PI / SR;
        const wLfo = (TWO_PI * 7.5) / SR;
        const wLfo16 = wLfo * 16;
        const cD = Math.cos(wLfo16), sD = Math.sin(wLfo16);
        let cLfo = Math.cos(wLfo * s0), sLfo = Math.sin(wLfo * s0);

        let i = s0;
        while (i < s1) {
          const blkEnd = i + 16 < s1 ? i + 16 : s1;
          const freq = 420 + 1730 * (0.5 + 0.5 * sLfo);
          let fc = 2 * fastSinSmall(piOverSr * freq);
          if (fc < 0.02) fc = 0.02; else if (fc > 1.2) fc = 1.2;
          const nc = cLfo * cD - sLfo * sD;
          sLfo = sLfo * cD + cLfo * sD;
          cLfo = nc;
          for (; i < blkEnd; i++) {
            const xL = L[i], xR = R[i];
            bpL += fc * (xL - lpL - 0.34 * bpL); lpL += fc * bpL;
            bpR += fc * (xR - lpR - 0.34 * bpR); lpR += fc * bpR;
            dstL[i] = xL * dryKeep + bpL * wetBp;
            dstR[i] = xR * dryKeep + bpR * wetBp;
          }
        }
        return { L: dstL, R: dstR };
      }
    };
  },

  // =========================================================================
  // 🌌 VOID — Eerie abyssal ring-mod shimmer + downward spatial gulp
  // =========================================================================
  // @section kit_void | 合成虚空深渊底噪、坍缩瞬态与单遍环调降调染色器
  void() {
    const raw = createStereo(2.0);
    const rawL = raw.L, rawR = raw.R;
    const invSr = 1 / SR;
    const w212 = (TWO_PI * 212) * invSr, c212D = Math.cos(w212), s212D = Math.sin(w212);
    const w77 = (TWO_PI * 77) * invSr, c77D = Math.cos(w77), s77D = Math.sin(w77);
    const w12 = (TWO_PI * 1.2) * invSr, c12D = Math.cos(w12), s12D = Math.sin(w12);
    const w18 = (TWO_PI * 1.8) * invSr, c18D = Math.cos(w18), s18D = Math.sin(w18);
    const w31 = (TWO_PI * 3.1) * invSr, c31D = Math.cos(w31), s31D = Math.sin(w31);
    let c212 = 1, s212 = 0, c77 = 1, s77 = 0, c12 = 1, s12 = 0, c18 = 1, s18 = 0, c31 = 1, s31 = 0;
    const w64Lut = (TWO_PI * 64 * invSr) * SIN_LUT_SCALE;
    const m25Lut = 2.5 * SIN_LUT_SCALE;
    let ra = 5005 >>> 0;
    for (let i = 0; i < raw.len; i++) {
      ra = (ra + 0x6d2b79f5) | 0;
      let t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const mod = SIN_LUT[((i * w64Lut + m25Lut * s18) | 0) & SIN_LUT_MASK];
      const airy = (((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1) * 0.25 * (0.6 + 0.4 * s31);
      const hollow = s212 * s77 * 0.55;
      rawL[i] = hollow + mod * 0.22 + airy;
      rawR[i] = hollow * c12 - mod * 0.22 + airy;
      let nr = c212 * c212D - s212 * s212D; s212 = s212 * c212D + c212 * s212D; c212 = nr;
      nr = c77 * c77D - s77 * s77D; s77 = s77 * c77D + c77 * s77D; c77 = nr;
      nr = c12 * c12D - s12 * s12D; s12 = s12 * c12D + c12 * s12D; c12 = nr;
      nr = c18 * c18D - s18 * s18D; s18 = s18 * c18D + c18 * s18D; c18 = nr;
      nr = c31 * c31D - s31 * s31D; s31 = s31 * c31D + c31 * s31D; c31 = nr;
    }
    biquadStereo(rawL, rawR, "bandpass", 560, 1.2, 0, SR, rawL, rawR);
    const loop = makeSeamlessLoop(rawL, rawR);

    const hits = [0, 1, 2].map(v => {
      const h = createStereo(0.34);
      const hL = h.L, hR = h.R;
      const invLen = 1 / h.len;
      const w82 = (TWO_PI * 82) * invSr, c82D = Math.cos(w82), s82D = Math.sin(w82);
      const wPan = (Math.PI * 0.7) * invLen, cPD = Math.cos(wPan), sPD = Math.sin(wPan);
      let c82 = 1, s82 = 0, cP = 1, sP = 0, ph = 0;
      const fStart = 740 + v * 90;
      let freq = fStart, env = 0;
      for (let i = 0; i < h.len; i++) {
        if ((i & 15) === 0) {
          const u = i * invLen;
          freq = lerp(fStart, 95, Math.pow(u, 0.65));
          env = Math.pow(Math.max(0, Math.sin(u * Math.PI)), 0.7) * Math.exp(-u * 2.2);
        }
        ph += (TWO_PI * freq * invSr) * SIN_LUT_SCALE;
        const sp = SIN_LUT[(ph | 0) & SIN_LUT_MASK];
        const sh = SIN_LUT[((ph * 0.5) | 0) & SIN_LUT_MASK];
        const s = fastTanh((sp * (0.5 + 0.5 * s82) + 0.35 * sh) * 1.8) * env;
        hL[i] = s;
        hR[i] = s * cP;
        let nr = c82 * c82D - s82 * s82D; s82 = s82 * c82D + c82 * s82D; c82 = nr;
        nr = cP * cPD - sP * sPD; sP = sP * cPD + cP * sPD; cP = nr;
      }
      return h;
    });

    return {
      id: "void",
      audioTag: "深渊环形调制 + 降调扭曲",
      pitchDrift: 0.79,
      loopL: loop.L,
      loopR: loop.R,
      hits,
      // @section void_color_audio | 虚空元素分块低频调制、单遍环调降调与可选混入染色
      colorAudio(L, R, intensity = 1.0, outL = null, outR = null, start = 0, end = -1, outBlend = 1) {
        const n = Math.min(L.length, R.length);
        const s0 = start > 0 ? (start < n ? start : n) : 0;
        const s1 = end >= 0 && end < n ? end : n;
        const srcL = outL === L ? new Float32Array(L) : L;
        const srcR = outR === R ? new Float32Array(R) : R;
        const dstL = outL || new Float32Array(n);
        const dstR = outR || new Float32Array(n);
        if (s0 >= s1) return { L: dstL, R: dstR };

        computeBiquadCoeffs("peaking", 680, 1.1, -4.5 * intensity, SR, _bqC);
        const b0 = _bqC[0], b1 = _bqC[1], b2 = _bqC[2], a1 = _bqC[3], a2 = _bqC[4];
        const mix = clamp(intensity * 0.85);
        const oneMinusMix = 1 - mix;
        const dryBase = oneMinusMix + 0.45 * mix;
        const rmScale = 0.65 * mix;
        const downScale = 0.45 * mix;
        if (HAS_WASM_AUDIO && (s1 - s0) >= 64 && wasmColorVoid(srcL, srcR, dstL, dstR, s0, s1, b0, b1, b2, a1, a2, dryBase, rmScale, downScale, outBlend, SR)) {
          return { L: dstL, R: dstR };
        }
        const obDry = 1 - outBlend;
        const lutStepBase = (TWO_PI / SR) * SIN_LUT_SCALE;
        const wLfo = (TWO_PI * 2.1) / SR;
        const wLfo16 = wLfo * 16;
        const cD = Math.cos(wLfo16), sD = Math.sin(wLfo16);
        let cLfo = Math.cos(wLfo * s0), sLfo = Math.sin(wLfo * s0);
        let zL1 = 0, zL2 = 0, zR1 = 0, zR2 = 0;
        let downPos = s0 * 0.78;

        let i = s0;
        if (outBlend === 1) {
          while (i < s1) {
            const blkEnd = i + 16 < s1 ? i + 16 : s1;
            const stepL = (76 + 18 * sLfo) * lutStepBase;
            const stepR = (81 + 18 * cLfo) * lutStepBase;
            let phL = i * stepL;
            let phR = i * stepR;
            const nc = cLfo * cD - sLfo * sD;
            sLfo = sLfo * cD + cLfo * sD;
            cLfo = nc;

            for (; i < blkEnd; i++) {
              const rmL = SIN_LUT[(phL | 0) & SIN_LUT_MASK];
              const rmR = SIN_LUT[(phR | 0) & SIN_LUT_MASK];
              phL += stepL;
              phR += stepR;

              const downIdx = downPos | 0;
              downPos += 0.78;
              const inDown = downIdx >= s0 && downIdx < s1;

              const xL = srcL[i];
              const mL = xL * (dryBase + rmScale * rmL) + (inDown ? srcL[downIdx] * downScale : 0);
              const yL = b0 * mL + zL1;
              zL1 = b1 * mL - a1 * yL + zL2;
              zL2 = b2 * mL - a2 * yL;
              dstL[i] = yL;

              const xR = srcR[i];
              const mR = xR * (dryBase + rmScale * rmR) + (inDown ? srcR[downIdx] * downScale : 0);
              const yR = b0 * mR + zR1;
              zR1 = b1 * mR - a1 * yR + zR2;
              zR2 = b2 * mR - a2 * yR;
              dstR[i] = yR;
            }
          }
        } else {
          while (i < s1) {
            const blkEnd = i + 16 < s1 ? i + 16 : s1;
            const stepL = (76 + 18 * sLfo) * lutStepBase;
            const stepR = (81 + 18 * cLfo) * lutStepBase;
            let phL = i * stepL;
            let phR = i * stepR;
            const nc = cLfo * cD - sLfo * sD;
            sLfo = sLfo * cD + cLfo * sD;
            cLfo = nc;

            for (; i < blkEnd; i++) {
              const rmL = SIN_LUT[(phL | 0) & SIN_LUT_MASK];
              const rmR = SIN_LUT[(phR | 0) & SIN_LUT_MASK];
              phL += stepL;
              phR += stepR;

              const downIdx = downPos | 0;
              downPos += 0.78;
              const inDown = downIdx >= s0 && downIdx < s1;

              const xL = srcL[i];
              const mL = xL * (dryBase + rmScale * rmL) + (inDown ? srcL[downIdx] * downScale : 0);
              const yL = b0 * mL + zL1;
              zL1 = b1 * mL - a1 * yL + zL2;
              zL2 = b2 * mL - a2 * yL;
              dstL[i] = xL * obDry + yL * outBlend;

              const xR = srcR[i];
              const mR = xR * (dryBase + rmScale * rmR) + (inDown ? srcR[downIdx] * downScale : 0);
              const yR = b0 * mR + zR1;
              zR1 = b1 * mR - a1 * yR + zR2;
              zR2 = b2 * mR - a2 * yR;
              dstR[i] = xR * obDry + yR * outBlend;
            }
          }
        }
        return { L: dstL, R: dstR };
      }
    };
  },

  // =========================================================================
  // ✨ HOLY — Radiant angelic fifth/octave shimmer + golden cathedral chimes
  // =========================================================================
  // @section kit_holy | 合成圣光和弦底噪、金钟瞬态与单遍五度八度梳状染色器
  holy() {
    const raw = createStereo(2.0);
    const rawL = raw.L, rawR = raw.R;
    const freqs = [587.33, 880.0, 1318.51, 1479.98, 2349.32];
    const twoPiOverSr = TWO_PI / SR;
    const amp0 = 0.28, amp1 = 0.28 / 1.35, amp2 = 0.28 / 1.7, amp3 = 0.28 / 2.05, amp4 = 0.28 / 2.4;
    let rc0 = Math.cos(0) * amp0, rs0 = Math.sin(0) * amp0;
    let rc1 = Math.cos(0.9) * amp1, rs1 = Math.sin(0.9) * amp1;
    let rc2 = Math.cos(1.8) * amp2, rs2 = Math.sin(1.8) * amp2;
    let rc3 = Math.cos(2.7) * amp3, rs3 = Math.sin(2.7) * amp3;
    let rc4 = Math.cos(3.6) * amp4, rs4 = Math.sin(3.6) * amp4;
    const drc0 = Math.cos(twoPiOverSr * freqs[0]), drs0 = Math.sin(twoPiOverSr * freqs[0]);
    const drc1 = Math.cos(twoPiOverSr * freqs[1]), drs1 = Math.sin(twoPiOverSr * freqs[1]);
    const drc2 = Math.cos(twoPiOverSr * freqs[2]), drs2 = Math.sin(twoPiOverSr * freqs[2]);
    const drc3 = Math.cos(twoPiOverSr * freqs[3]), drs3 = Math.sin(twoPiOverSr * freqs[3]);
    const drc4 = Math.cos(twoPiOverSr * freqs[4]), drs4 = Math.sin(twoPiOverSr * freqs[4]);
    let pc0 = 1, ps0 = 0, pc1 = 1, ps1 = 0, pc2 = 1, ps2 = 0, pc3 = 1, ps3 = 0, pc4 = 1, ps4 = 0;
    const dpc0 = Math.cos(twoPiOverSr * 0.8), dps0 = Math.sin(twoPiOverSr * 0.8);
    const dpc1 = Math.cos(twoPiOverSr * 1.1), dps1 = Math.sin(twoPiOverSr * 1.1);
    const dpc2 = Math.cos(twoPiOverSr * 1.4), dps2 = Math.sin(twoPiOverSr * 1.4);
    const dpc3 = Math.cos(twoPiOverSr * 1.7), dps3 = Math.sin(twoPiOverSr * 1.7);
    const dpc4 = Math.cos(twoPiOverSr * 2.0), dps4 = Math.sin(twoPiOverSr * 2.0);
    let ra = 6006 >>> 0;
    for (let i = 0; i < raw.len; i++) {
      const p0 = ps0 * 0.35, p1 = ps1 * 0.35, p2 = ps2 * 0.35, p3 = ps3 * 0.35, p4 = ps4 * 0.35;
      const sL = rs0 * (0.65 - p0) + rs1 * (0.65 - p1) + rs2 * (0.65 - p2) + rs3 * (0.65 - p3) + rs4 * (0.65 - p4);
      const sR = rs0 * (0.65 + p0) + rs1 * (0.65 + p1) + rs2 * (0.65 + p2) + rs3 * (0.65 + p3) + rs4 * (0.65 + p4);
      ra = (ra + 0x6d2b79f5) | 0;
      let t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const air = (((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1) * 0.08;
      rawL[i] = sL + air;
      rawR[i] = sR + air;
      let nr = rc0 * drc0 - rs0 * drs0; rs0 = rs0 * drc0 + rc0 * drs0; rc0 = nr;
      nr = rc1 * drc1 - rs1 * drs1; rs1 = rs1 * drc1 + rc1 * drs1; rc1 = nr;
      nr = rc2 * drc2 - rs2 * drs2; rs2 = rs2 * drc2 + rc2 * drs2; rc2 = nr;
      nr = rc3 * drc3 - rs3 * drs3; rs3 = rs3 * drc3 + rc3 * drs3; rc3 = nr;
      nr = rc4 * drc4 - rs4 * drs4; rs4 = rs4 * drc4 + rc4 * drs4; rc4 = nr;
      nr = pc0 * dpc0 - ps0 * dps0; ps0 = ps0 * dpc0 + pc0 * dps0; pc0 = nr;
      nr = pc1 * dpc1 - ps1 * dps1; ps1 = ps1 * dpc1 + pc1 * dps1; pc1 = nr;
      nr = pc2 * dpc2 - ps2 * dps2; ps2 = ps2 * dpc2 + pc2 * dps2; pc2 = nr;
      nr = pc3 * dpc3 - ps3 * dps3; ps3 = ps3 * dpc3 + pc3 * dps3; pc3 = nr;
      nr = pc4 * dpc4 - ps4 * dps4; ps4 = ps4 * dpc4 + pc4 * dps4; pc4 = nr;
    }
    biquadStereo(rawL, rawR, "highpass", 450, 0.7, 0, SR, rawL, rawR);
    const loop = makeSeamlessLoop(rawL, rawR);

    const hits = [0, 1, 2].map(v => {
      const h = createStereo(0.36);
      const hL = h.L, hR = h.R;
      const base = [880, 1174.66, 1318.51][v];
      const chord = [1, 1.5, 2.0, 2.5];
      const cr = new Float64Array(4), cm = new Float64Array(4), cdr = new Float64Array(4), cdi = new Float64Array(4);
      for (let c = 0; c < 4; c++) {
        const amp = 0.42 / (c * 0.3 + 1);
        const w = twoPiOverSr * base * chord[c];
        const dec = Math.exp(-(6.5 + c * 2.2) / SR);
        cr[c] = amp; cm[c] = 0;
        cdr[c] = Math.cos(w) * dec; cdi[c] = Math.sin(w) * dec;
      }
      for (let i = 0; i < h.len; i++) {
        const att = i < 90 ? i / 90 : 1;
        const t0 = cm[0], t1 = cm[1], t2 = cm[2], t3 = cm[3];
        hL[i] = (t0 + t1 * 0.55 + t2 + t3 * 0.55) * att;
        hR[i] = (t0 * 0.55 + t1 + t2 * 0.55 + t3) * att;
        for (let c = 0; c < 4; c++) {
          const nr = cr[c] * cdr[c] - cm[c] * cdi[c];
          cm[c] = cr[c] * cdi[c] + cm[c] * cdr[c];
          cr[c] = nr;
        }
      }
      return h;
    });

    return {
      id: "holy",
      audioTag: "五度/八度圣辉泛音 + 金钟星芒",
      pitchDrift: 1.12,
      loopL: loop.L,
      loopR: loop.R,
      hits,
      // @section holy_color_audio | 圣光元素单遍融合泛音移频、梳状共振、高架滤波与可选混入
      colorAudio(L, R, intensity = 1.0, outL = null, outR = null, _start = 0, _end = -1, outBlend = 1) {
        const n = Math.min(L.length, R.length);
        const srcL = outL === L ? new Float32Array(L) : L;
        const srcR = outR === R ? new Float32Array(R) : R;
        const dstL = outL || new Float32Array(n);
        const dstR = outR || new Float32Array(n);

        const fb = clamp(0.45 * intensity, -0.99, 0.99);
        const wMix = clamp(0.38 * intensity, 0, 1);
        const dry = 1 - wMix * 0.45;
        const dL = Math.max(4, Math.round((8.2 * SR) / 1000));
        const dR = Math.max(4, Math.round((8.2 * 1.07 * SR) / 1000));
        _comb1L.fill(0, 0, dL);
        _comb1R.fill(0, 0, dR);
        let pL = 0, pR = 0;

        computeBiquadCoeffs("highshelf", 4000, 0.7, 5.0 * intensity, SR, _bqC);
        const b0 = _bqC[0], b1 = _bqC[1], b2 = _bqC[2], a1 = _bqC[3], a2 = _bqC[4];
        let zL1 = 0, zL2 = 0, zR1 = 0, zR2 = 0;

        const g5 = 0.30 * intensity;
        const g8 = 0.24 * intensity;
        if (HAS_WASM_AUDIO && n >= 64 && wasmColorHoly(srcL, srcR, dstL, dstR, n, fb, wMix, dry, dL, dR, b0, b1, b2, a1, a2, g5, g8, outBlend)) {
          return { L: dstL, R: dstR };
        }
        const obDry = 1 - outBlend;
        let i8 = 0;
        if (outBlend === 1) {
          for (let i = 0; i < n; i++) {
            let i5 = i + (i >> 1);
            if (i5 >= n) i5 -= n;

            const sL = srcL[i] * 0.72 + srcL[i5] * g5 + srcR[i8] * g8;
            const tapL = _comb1L[pL];
            _comb1L[pL] = sL + tapL * fb;
            if (++pL === dL) pL = 0;
            const cL = sL * dry + tapL * wMix;
            const yL = b0 * cL + zL1;
            zL1 = b1 * cL - a1 * yL + zL2;
            zL2 = b2 * cL - a2 * yL;
            dstL[i] = yL;

            const sR = srcR[i] * 0.72 + srcR[i5] * g5 + srcL[i8] * g8;
            const tapR = _comb1R[pR];
            _comb1R[pR] = sR + tapR * fb;
            if (++pR === dR) pR = 0;
            const cR = sR * dry + tapR * wMix;
            const yR = b0 * cR + zR1;
            zR1 = b1 * cR - a1 * yR + zR2;
            zR2 = b2 * cR - a2 * yR;
            dstR[i] = yR;

            i8 += 2;
            if (i8 >= n) i8 -= n;
          }
        } else {
          for (let i = 0; i < n; i++) {
            let i5 = i + (i >> 1);
            if (i5 >= n) i5 -= n;

            const xL = srcL[i];
            const sL = xL * 0.72 + srcL[i5] * g5 + srcR[i8] * g8;
            const tapL = _comb1L[pL];
            _comb1L[pL] = sL + tapL * fb;
            if (++pL === dL) pL = 0;
            const cL = sL * dry + tapL * wMix;
            const yL = b0 * cL + zL1;
            zL1 = b1 * cL - a1 * yL + zL2;
            zL2 = b2 * cL - a2 * yL;
            dstL[i] = xL * obDry + yL * outBlend;

            const xR = srcR[i];
            const sR = xR * 0.72 + srcR[i5] * g5 + srcL[i8] * g8;
            const tapR = _comb1R[pR];
            _comb1R[pR] = sR + tapR * fb;
            if (++pR === dR) pR = 0;
            const cR = sR * dry + tapR * wMix;
            const yR = b0 * cR + zR1;
            zR1 = b1 * cR - a1 * yR + zR2;
            zR2 = b2 * cR - a2 * yR;
            dstR[i] = xR * obDry + yR * outBlend;

            i8 += 2;
            if (i8 >= n) i8 -= n;
          }
        }
        return { L: dstL, R: dstR };
      }
    };
  },

  // =========================================================================
  // 🌪️ WIND — Sweeping turbulent air stream + resonant flute-sheen + whip gusts
  // =========================================================================
  // @section kit_wind | 合成风元素疾风气旋底噪、破风鞭瞬态与双峰扫频染色器
  wind() {
    const raw = createStereo(2.0);
    const rawL = raw.L, rawR = raw.R;
    const invSr = 1 / SR;
    const twoPiOverSr = TWO_PI / SR;
    let brL = 0, brR = 0, gust = 0.55;
    let phW = 0;
    let ra = 7007 >>> 0;
    for (let i = 0; i < raw.len; i++) {
      if ((i & 15) === 0) gust = 0.48 + 0.52 * fbm1((i * invSr) * 4.6);
      ra = (ra + 0x6d2b79f5) | 0;
      let t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const nL = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
      ra = (ra + 0x6d2b79f5) | 0;
      t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const nR = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
      brL = brL * 0.90 + nL * 0.22;
      brR = brR * 0.90 + nR * 0.22;
      const whHz = 820 + 480 * gust;
      phW += twoPiOverSr * whHz * SIN_LUT_SCALE;
      const whistle = SIN_LUT[(phW | 0) & SIN_LUT_MASK] * 0.12 * gust;
      rawL[i] = brL * 1.9 * gust + whistle;
      rawR[i] = brR * 1.9 * gust - whistle * 0.7;
    }
    biquadStereo(rawL, rawR, "highpass", 360, 0.7, 0, SR, rawL, rawR);
    biquadStereo(rawL, rawR, "lowpass", 4200, 0.75, 0, SR, rawL, rawR);
    const loop = makeSeamlessLoop(rawL, rawR);

    const hits = [0, 1, 2].map(v => {
      const h = createStereo(0.28);
      const hL = h.L, hR = h.R;
      const hr = mulberry32(7100 + v * 43);
      const invLen = 1 / h.len;
      const piOverSr = Math.PI / SR;
      let lpL = 0, bpL = 0, lpR = 0, bpR = 0, fc = 0.25;
      const envMul = Math.exp(-5.2 * invLen);
      let envDec = 1;
      for (let i = 0; i < h.len; i++) {
        if ((i & 15) === 0) {
          const u = i * invLen;
          const freq = lerp(2800 + v * 320, 620, Math.pow(u, 0.6));
          fc = clamp(2 * fastSinSmall(piOverSr * freq), 0.02, 1.25);
        }
        const nL = hr() * 2 - 1, nR = hr() * 2 - 1;
        bpL += fc * (nL - lpL - 0.30 * bpL); lpL += fc * bpL;
        bpR += fc * (nR - lpR - 0.30 * bpR); lpR += fc * bpR;
        const atk = i < 90 ? i / 90 : 1;
        const env = atk * envDec;
        envDec *= envMul;
        hL[i] = fastTanh(bpL * env * 1.65);
        hR[i] = fastTanh(bpR * env * 1.65);
      }
      biquadStereo(hL, hR, "highpass", 420, 0.75, 0, SR, hL, hR);
      return h;
    });

    return {
      id: "wind",
      audioTag: "疾风扫频气旋 + 破空哨鸣",
      pitchDrift: 1.06,
      loopL: loop.L,
      loopR: loop.R,
      hits,
      // @section wind_color_audio | 风元素扫频空气共振与高频气流高架染色
      colorAudio(L, R, intensity = 1.0, outL = null, outR = null, start = 0, end = -1, outBlend = 1) {
        const n = Math.min(L.length, R.length);
        const dstL = outL || new Float32Array(n);
        const dstR = outR || new Float32Array(n);
        const s0 = start > 0 ? (start < n ? start : n) : 0;
        const s1 = end >= 0 && end < n ? end : n;
        if (s0 >= s1) return { L: dstL, R: dstR };
        computeBiquadCoeffs("highshelf", 2600, 0.75, 4.5 * intensity, SR, _bqC);
        const b0 = _bqC[0], b1 = _bqC[1], b2 = _bqC[2], a1 = _bqC[3], a2 = _bqC[4];
        const mix = clamp(intensity * 0.78) * outBlend;
        const dryKeep = 1 - mix + 0.42 * mix;
        const wetScale = 0.95 * mix;
        const piOverSr = Math.PI / SR;
        const wLfo = (TWO_PI * 4.2) / SR;
        const cD = Math.cos(wLfo * 16), sD = Math.sin(wLfo * 16);
        let cLfo = Math.cos(wLfo * s0), sLfo = Math.sin(wLfo * s0);
        let lpL = 0, bpL = 0, lpR = 0, bpR = 0;
        let zL1 = 0, zL2 = 0, zR1 = 0, zR2 = 0;
        let i = s0;
        while (i < s1) {
          const blkEnd = i + 16 < s1 ? i + 16 : s1;
          const fL = 780 + 1320 * (0.5 + 0.5 * sLfo);
          const fR = 780 + 1320 * (0.5 + 0.5 * cLfo);
          const fcL = clamp(2 * fastSinSmall(piOverSr * fL), 0.02, 1.15);
          const fcR = clamp(2 * fastSinSmall(piOverSr * fR), 0.02, 1.15);
          const nc = cLfo * cD - sLfo * sD;
          sLfo = sLfo * cD + cLfo * sD;
          cLfo = nc;
          for (; i < blkEnd; i++) {
            const xL = L[i], xR = R[i];
            bpL += fcL * (xL - lpL - 0.42 * bpL); lpL += fcL * bpL;
            bpR += fcR * (xR - lpR - 0.42 * bpR); lpR += fcR * bpR;
            const mL = xL * dryKeep + bpL * wetScale;
            const yL = b0 * mL + zL1;
            zL1 = b1 * mL - a1 * yL + zL2;
            zL2 = b2 * mL - a2 * yL;
            dstL[i] = yL;
            const mR = xR * dryKeep + bpR * wetScale;
            const yR = b0 * mR + zR1;
            zR1 = b1 * mR - a1 * yR + zR2;
            zR2 = b2 * mR - a2 * yR;
            dstR[i] = yR;
          }
        }
        return { L: dstL, R: dstR };
      }
    };
  },

  // =========================================================================
  // 💧 WATER — Rushing liquid cascade + resonant droplet pops + fluid chorus
  // =========================================================================
  // @section kit_water | 合成水元素奔涌浪底、飞溅水花瞬态与流体立体声合唱染色器
  water() {
    const raw = createStereo(2.0);
    const rawL = raw.L, rawR = raw.R;
    const invSr = 1 / SR;
    const twoPiOverSr = TWO_PI / SR;
    let brL = 0, brR = 0, swell = 0.55;
    let ra = 8008 >>> 0;
    for (let i = 0; i < raw.len; i++) {
      if ((i & 15) === 0) swell = 0.50 + 0.50 * fbm1((i * invSr) * 3.8);
      ra = (ra + 0x6d2b79f5) | 0;
      let t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const nL = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
      ra = (ra + 0x6d2b79f5) | 0;
      t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const nR = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
      brL = brL * 0.91 + nL * 0.20;
      brR = brR * 0.91 + nR * 0.20;
      rawL[i] = brL * 1.75 * swell;
      rawR[i] = brR * 1.75 * swell;
    }
    const rng = mulberry32(ra);
    biquadStereo(rawL, rawR, "highpass", 350, 0.7, 0, SR, rawL, rawR);
    biquadStereo(rawL, rawR, "lowpass", 3400, 0.75, 0, SR, rawL, rawR);
    for (let b = 0; b < 48; b++) {
      const pos = Math.floor(rng() * (raw.len - 1800));
      const f0 = lerp(380, 920, rng());
      const f1 = f0 * lerp(1.8, 2.9, rng());
      const dur = Math.floor(lerp(0.014, 0.036, rng()) * SR);
      const pan = rng() * 2 - 1;
      const gL = (1 - Math.max(0, pan) * 0.5) * 0.42;
      const gR = (1 + Math.min(0, pan) * 0.5) * 0.42;
      const logR = Math.log(f1 / f0);
      const invDur = 1 / dur;
      const eStep = Math.PI * invDur;
      const cE = Math.cos(eStep), sE = Math.sin(eStep);
      const aExp = logR * invDur * invDur;
      const rStep = Math.exp(2 * aExp);
      let rMul = Math.exp(aExp);
      let hz = f0;
      const kScale = twoPiOverSr * SIN_LUT_SCALE;
      let ce = 1, se = 0, ph = 0;
      for (let k = 0; k < dur; k++) {
        ph += kScale * hz;
        hz *= rMul;
        rMul *= rStep;
        const s = SIN_LUT[(ph | 0) & SIN_LUT_MASK] * se;
        rawL[pos + k] += s * gL;
        rawR[pos + k] += s * gR;
        const nce = ce * cE - se * sE; se = se * cE + ce * sE; ce = nce;
      }
    }
    const loop = makeSeamlessLoop(rawL, rawR);

    const hits = [0, 1, 2].map(v => {
      const h = createStereo(0.30);
      const hL = h.L, hR = h.R;
      const hr = mulberry32(8200 + v * 47);
      const invLen = 1 / h.len;
      const piOverSr = Math.PI / SR;
      let lp = 0, bp = 0, fc = 0.22;
      const envMul = Math.exp(-4.6 * invLen);
      let envDec = 1;
      for (let i = 0; i < h.len; i++) {
        if ((i & 15) === 0) {
          const u = i * invLen;
          const freq = lerp(2200 + v * 200, 480, Math.pow(u, 0.55));
          fc = clamp(2 * fastSinSmall(piOverSr * freq), 0.02, 1.2);
        }
        const wn = hr() * 2 - 1;
        bp += fc * (wn - lp - 0.35 * bp); lp += fc * bp;
        const env = (i < 80 ? i / 80 : 1) * envDec;
        envDec *= envMul;
        hL[i] = bp * env * 1.4;
        hR[i] = bp * env * 1.32;
      }
      for (let d = 0; d < 6; d++) {
        const off = Math.floor(hr() * 0.12 * SR);
        const bf = lerp(460, 1180, hr());
        const dLen = 900;
        const eStep = Math.PI / dLen;
        const cE = Math.cos(eStep), sE = Math.sin(eStep);
        let ce = 1, se = 0, ph = 0;
        const kEnd = off + dLen < h.len ? dLen : h.len - off;
        const pan = hr() * 2 - 1;
        const gL = (pan < 0 ? 0.42 : 0.22), gR = (pan > 0 ? 0.42 : 0.22);
        for (let k = 0; k < kEnd; k++) {
          const u = k / dLen;
          ph += twoPiOverSr * bf * (1 + u * 1.75) * SIN_LUT_SCALE;
          const s = SIN_LUT[(ph | 0) & SIN_LUT_MASK] * se;
          hL[off + k] += s * gL;
          hR[off + k] += s * gR;
          const nce = ce * cE - se * sE; se = se * cE + ce * sE; ce = nce;
        }
      }
      return h;
    });

    return {
      id: "water",
      audioTag: "流体立体声合唱 + 浪花气泡",
      pitchDrift: 0.96,
      loopL: loop.L,
      loopR: loop.R,
      hits,
      // @section water_color_audio | 水元素正交调制立体声流体合唱与水感峰滤波染色
      colorAudio(L, R, intensity = 1.0, outL = null, outR = null, start = 0, end = -1, outBlend = 1) {
        const n = Math.min(L.length, R.length);
        const srcL = outL === L ? new Float32Array(L) : L;
        const srcR = outR === R ? new Float32Array(R) : R;
        const dstL = outL || new Float32Array(n);
        const dstR = outR || new Float32Array(n);
        const s0 = start > 0 ? (start < n ? start : n) : 0;
        const s1 = end >= 0 && end < n ? end : n;
        if (s0 >= s1) return { L: dstL, R: dstR };
        computeBiquadCoeffs("peaking", 920, 1.15, 4.2 * intensity, SR, _bqC);
        const b0 = _bqC[0], b1 = _bqC[1], b2 = _bqC[2], a1 = _bqC[3], a2 = _bqC[4];
        const mix = clamp(intensity * 0.72) * outBlend;
        const dryKeep = 1 - mix * 0.55;
        const wetScale = 0.65 * mix;
        const midD = (5.4 * SR) / 1000;
        const spanD = (2.1 * SR) / 1000;
        const wLfo = (TWO_PI * 3.1) / SR;
        const cD = Math.cos(wLfo), sD = Math.sin(wLfo);
        let c = Math.cos(wLfo * s0), s = Math.sin(wLfo * s0);
        let zL1 = 0, zL2 = 0, zR1 = 0, zR2 = 0;
        for (let i = s0; i < s1; i++) {
          const xL = srcL[i], xR = srcR[i];
          let pL = i - (midD + spanD * s);
          let tapL = 0;
          if (pL >= s0 && pL < s1 - 1) {
            const k = pL | 0, f = pL - k;
            tapL = srcL[k] + (srcL[k + 1] - srcL[k]) * f;
          }
          let pR = i - (midD + spanD * c);
          let tapR = 0;
          if (pR >= s0 && pR < s1 - 1) {
            const k = pR | 0, f = pR - k;
            tapR = srcR[k] + (srcR[k + 1] - srcR[k]) * f;
          }
          const mL = xL * dryKeep + tapL * wetScale;
          const yL = b0 * mL + zL1;
          zL1 = b1 * mL - a1 * yL + zL2;
          zL2 = b2 * mL - a2 * yL;
          dstL[i] = yL;

          const mR = xR * dryKeep + tapR * wetScale;
          const yR = b0 * mR + zR1;
          zR1 = b1 * mR - a1 * yR + zR2;
          zR2 = b2 * mR - a2 * yR;
          dstR[i] = yR;

          const nc = c * cD - s * sD;
          s = s * cD + c * sD;
          c = nc;
        }
        return { L: dstL, R: dstR };
      }
    };
  },

  // =========================================================================
  // 🪨 EARTH — Grinding basalt rumble + gravel clatter + dry stone crunch
  // =========================================================================
  // @section kit_earth | 合成土元素碎石滚动底噪、岩裂瞬态与厚重岩质饱和染色器
  earth() {
    const raw = createStereo(2.0);
    const rawL = raw.L, rawR = raw.R;
    const invSr = 1 / SR;
    const twoPiOverSr = TWO_PI / SR;
    let brL = 0, brR = 0, rumble = 0.5;
    let ra = 9009 >>> 0;
    for (let i = 0; i < raw.len; i++) {
      if ((i & 15) === 0) rumble = 0.45 + 0.55 * fbm1((i * invSr) * 8.5);
      ra = (ra + 0x6d2b79f5) | 0;
      let t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const nL = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
      ra = (ra + 0x6d2b79f5) | 0;
      t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const nR = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
      brL = brL * 0.94 + nL * 0.18;
      brR = brR * 0.94 + nR * 0.18;
      rawL[i] = brL * 2.1 * rumble;
      rawR[i] = brR * 2.1 * rumble;
    }
    const rng = mulberry32(ra);
    biquadStereo(rawL, rawR, "highpass", 340, 0.75, 0, SR, rawL, rawR);
    biquadStereo(rawL, rawR, "lowpass", 2400, 0.85, 0, SR, rawL, rawR);
    for (let g = 0; g < 64; g++) {
      const pos = Math.floor(rng() * (raw.len - 480));
      const dur = 80 + Math.floor(rng() * 220);
      const hz = lerp(420, 1450, rng());
      const pan = rng() * 2 - 1;
      const gL = (pan < 0 ? 0.52 : 0.24), gR = (pan > 0 ? 0.52 : 0.24);
      const w = twoPiOverSr * hz;
      const dStep = Math.exp(-1 / (dur * 0.22));
      const dr = Math.cos(w) * dStep, di = Math.sin(w) * dStep;
      let re = 1, im = 0, nEnv = 0.65;
      for (let k = 0; k < dur; k++) {
        const s = (im * 0.6 + (rng() * 2 - 1) * nEnv * 0.5);
        rawL[pos + k] += s * gL;
        rawR[pos + k] += s * gR;
        nEnv *= dStep;
        const nr = re * dr - im * di; im = re * di + im * dr; re = nr;
      }
    }
    const loop = makeSeamlessLoop(rawL, rawR);

    const hits = [0, 1, 2].map(v => {
      const h = createStereo(0.32);
      const hL = h.L, hR = h.R;
      const hr = mulberry32(9300 + v * 59);
      const invLen = 1 / h.len;
      const envMul = Math.exp(-5.8 * invLen);
      let envDec = 1, lpL = 0, lpR = 0;
      for (let i = 0; i < h.len; i++) {
        const wnL = hr() * 2 - 1, wnR = hr() * 2 - 1;
        lpL = lpL * 0.82 + wnL * 0.18;
        lpR = lpR * 0.82 + wnR * 0.18;
        const atk = i < 45 ? i / 45 : 1;
        const e = atk * envDec;
        envDec *= envMul;
        hL[i] = fastTanh(lpL * 3.2) * e;
        hR[i] = fastTanh(lpR * 3.2) * e;
      }
      for (let c = 0; c < 10; c++) {
        const off = Math.floor(hr() * 0.16 * SR);
        const dur = 120 + Math.floor(hr() * 240);
        const hz = lerp(480, 1900, hr());
        const pan = hr() * 2 - 1;
        const gL = (pan < 0 ? 0.45 : 0.20), gR = (pan > 0 ? 0.45 : 0.20);
        const dStep = Math.exp(-1 / (dur * 0.20));
        const w = twoPiOverSr * hz;
        const dr = Math.cos(w) * dStep, di = Math.sin(w) * dStep;
        let re = 1, im = 0;
        const kEnd = off + dur < h.len ? dur : h.len - off;
        for (let k = 0; k < kEnd; k++) {
          hL[off + k] += im * gL;
          hR[off + k] += im * gR;
          const nr = re * dr - im * di; im = re * di + im * dr; re = nr;
        }
      }
      biquadStereo(hL, hR, "lowpass", 2800, 0.8, 0, SR, hL, hR);
      return h;
    });

    return {
      id: "earth",
      audioTag: "玄岩重压饱和 + 碎砾崩裂",
      pitchDrift: 0.86,
      loopL: loop.L,
      loopR: loop.R,
      hits,
      // @section earth_color_audio | 土元素低中频岩体增益、轻度低通阻尼与砾石饱和染色
      colorAudio(L, R, intensity = 1.0, outL = null, outR = null, start = 0, end = -1, outBlend = 1) {
        const n = Math.min(L.length, R.length);
        const dstL = outL || new Float32Array(n);
        const dstR = outR || new Float32Array(n);
        const s0 = start > 0 ? (start < n ? start : n) : 0;
        const s1 = end >= 0 && end < n ? end : n;
        if (s0 >= s1) return { L: dstL, R: dstR };
        computeBiquadCoeffs("peaking", 360, 0.95, 5.2 * intensity, SR, _bqC);
        const b0 = _bqC[0], b1 = _bqC[1], b2 = _bqC[2], a1 = _bqC[3], a2 = _bqC[4];
        const drive = 1 + 1.9 * intensity;
        const mix = clamp(intensity * 0.82) * outBlend;
        const dryKeep = 1 - mix;
        const wetScale = 0.86 * mix;
        let zL1 = 0, zL2 = 0, zR1 = 0, zR2 = 0;
        let lpL = 0, lpR = 0;
        for (let i = s0; i < s1; i++) {
          const xL = L[i];
          const wL = b0 * xL + zL1;
          zL1 = b1 * xL - a1 * wL + zL2;
          zL2 = b2 * xL - a2 * wL;
          lpL = lpL * 0.32 + wL * 0.68;
          const uL = lpL * drive;
          const tL = uL <= -4 ? -1 : (uL >= 4 ? 1 : TANH_LUT[((uL + 4) * TANH_LUT_SCALE) | 0]);
          dstL[i] = xL * dryKeep + tL * wetScale;

          const xR = R[i];
          const wR = b0 * xR + zR1;
          zR1 = b1 * xR - a1 * wR + zR2;
          zR2 = b2 * xR - a2 * wR;
          lpR = lpR * 0.32 + wR * 0.68;
          const uR = lpR * drive;
          const tR = uR <= -4 ? -1 : (uR >= 4 ? 1 : TANH_LUT[((uR + 4) * TANH_LUT_SCALE) | 0]);
          dstR[i] = xR * dryKeep + tR * wetScale;
        }
        return { L: dstL, R: dstR };
      }
    };
  },

  // =========================================================================
  // 🩸 BLOOD — Viscous arterial whip + dark metallic overtone + wet squelch
  // =========================================================================
  // @section kit_blood | 合成血元素粘稠脉动底噪、血鞭甩溅瞬态与暗铁共振染色器
  blood() {
    const raw = createStereo(2.0);
    const rawL = raw.L, rawR = raw.R;
    const invSr = 1 / SR;
    const twoPiOverSr = TWO_PI / SR;
    let brL = 0, brR = 0, pulse = 0.5;
    let ra = 10101 >>> 0;
    for (let i = 0; i < raw.len; i++) {
      if ((i & 15) === 0) {
        const t = i * invSr;
        pulse = 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(TWO_PI * 2.4 * t + fbm1(t * 5.0) * 1.8));
      }
      ra = (ra + 0x6d2b79f5) | 0;
      let t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const nL = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
      ra = (ra + 0x6d2b79f5) | 0;
      t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const nR = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
      brL = brL * 0.92 + nL * 0.22;
      brR = brR * 0.92 + nR * 0.22;
      rawL[i] = brL * 1.8 * pulse;
      rawR[i] = brR * 1.8 * pulse;
    }
    const rng = mulberry32(ra);
    biquadStereo(rawL, rawR, "highpass", 350, 0.75, 0, SR, rawL, rawR);
    biquadStereo(rawL, rawR, "lowpass", 3200, 0.8, 0, SR, rawL, rawR);
    for (let q = 0; q < 42; q++) {
      const pos = Math.floor(rng() * (raw.len - 2000));
      const f0 = lerp(980, 1650, rng());
      const f1 = f0 * lerp(0.28, 0.48, rng());
      const dur = Math.floor(lerp(0.016, 0.040, rng()) * SR);
      const pan = rng() * 2 - 1;
      const gL = (1 - Math.max(0, pan) * 0.45) * 0.46;
      const gR = (1 + Math.min(0, pan) * 0.45) * 0.46;
      const logR = Math.log(f1 / f0);
      const invDur = 1 / dur;
      const eStep = Math.PI * invDur;
      const cE = Math.cos(eStep), sE = Math.sin(eStep);
      let ce = 1, se = 0, ph = 0;
      for (let k = 0; k < dur; k++) {
        const u = k * invDur;
        const hz = f0 * Math.exp(logR * Math.sqrt(u));
        ph += twoPiOverSr * hz * SIN_LUT_SCALE;
        const s = fastTanh(SIN_LUT[(ph | 0) & SIN_LUT_MASK] * 2.2) * se * 0.65;
        rawL[pos + k] += s * gL;
        rawR[pos + k] += s * gR;
        const nce = ce * cE - se * sE; se = se * cE + ce * sE; ce = nce;
      }
    }
    const loop = makeSeamlessLoop(rawL, rawR);

    const hits = [0, 1, 2].map(v => {
      const h = createStereo(0.30);
      const hL = h.L, hR = h.R;
      const hr = mulberry32(10400 + v * 67);
      const invLen = 1 / h.len;
      const piOverSr = Math.PI / SR;
      let lp = 0, bp = 0, fc = 0.25;
      const envMul = Math.exp(-4.8 * invLen);
      let envDec = 1;
      for (let i = 0; i < h.len; i++) {
        if ((i & 15) === 0) {
          const u = i * invLen;
          const freq = lerp(1750 + v * 160, 340, Math.pow(u, 0.5));
          fc = clamp(2 * fastSinSmall(piOverSr * freq), 0.02, 1.2);
        }
        const wn = hr() * 2 - 1;
        bp += fc * (wn - lp - 0.26 * bp); lp += fc * bp;
        const atk = i < 55 ? i / 55 : 1;
        const env = atk * envDec;
        envDec *= envMul;
        const sat = fastTanh(bp * 2.2) * env;
        hL[i] = sat * 0.92;
        hR[i] = sat * 0.86;
      }
      biquadStereo(hL, hR, "highpass", 280, 0.75, 0, SR, hL, hR);
      return h;
    });

    return {
      id: "blood",
      audioTag: "血煞非对称过载 + 粘稠湿溅",
      pitchDrift: 0.92,
      loopL: loop.L,
      loopR: loop.R,
      hits,
      // @section blood_color_audio | 血元素非对称暗饱和与共鸣湿润峰染色
      colorAudio(L, R, intensity = 1.0, outL = null, outR = null, start = 0, end = -1, outBlend = 1) {
        const n = Math.min(L.length, R.length);
        const dstL = outL || new Float32Array(n);
        const dstR = outR || new Float32Array(n);
        const s0 = start > 0 ? (start < n ? start : n) : 0;
        const s1 = end >= 0 && end < n ? end : n;
        if (s0 >= s1) return { L: dstL, R: dstR };
        computeBiquadCoeffs("peaking", 720, 1.35, 5.4 * intensity, SR, _bqC);
        const b0 = _bqC[0], b1 = _bqC[1], b2 = _bqC[2], a1 = _bqC[3], a2 = _bqC[4];
        const drive = 1 + 2.3 * intensity;
        const bias = -0.07 * intensity;
        const biasU = bias * drive;
        const biasTanh = biasU <= -4 ? -1 : (biasU >= 4 ? 1 : TANH_LUT[((biasU + 4) * TANH_LUT_SCALE) | 0]);
        const mix = clamp(intensity * 0.82) * outBlend;
        const dryKeep = 1 - mix;
        const wetScale = 0.84 * mix;
        if (HAS_WASM_AUDIO && (s1 - s0) >= 64 && wasmColorFire(L, R, dstL, dstR, s0, s1, b0, b1, b2, a1, a2, drive, bias, biasTanh, dryKeep, wetScale)) {
          return { L: dstL, R: dstR };
        }
        let zL1 = 0, zL2 = 0, zR1 = 0, zR2 = 0;
        for (let i = s0; i < s1; i++) {
          const xL = L[i];
          const wL = b0 * xL + zL1;
          zL1 = b1 * xL - a1 * wL + zL2;
          zL2 = b2 * xL - a2 * wL;
          const uL = (wL + bias) * drive;
          const tL = uL <= -4 ? -1 : (uL >= 4 ? 1 : TANH_LUT[((uL + 4) * TANH_LUT_SCALE) | 0]);
          dstL[i] = xL * dryKeep + (tL - biasTanh) * wetScale;

          const xR = R[i];
          const wR = b0 * xR + zR1;
          zR1 = b1 * xR - a1 * wR + zR2;
          zR2 = b2 * xR - a2 * wR;
          const uR = (wR + bias) * drive;
          const tR = uR <= -4 ? -1 : (uR >= 4 ? 1 : TANH_LUT[((uR + 4) * TANH_LUT_SCALE) | 0]);
          dstR[i] = xR * dryKeep + (tR - biasTanh) * wetScale;
        }
        return { L: dstL, R: dstR };
      }
    };
  },

  // =========================================================================
  // ✨ ARCANE — Mystical Lydian crystal resonance + FM glyph chimes
  // =========================================================================
  // @section kit_arcane | 合成奥术星辉和弦底噪、符文钟瞬态与双梳星辉染色器
  arcane() {
    const raw = createStereo(2.0);
    const rawL = raw.L, rawR = raw.R;
    const freqs = [523.25, 739.99, 987.77, 1479.98, 2093.0];
    const twoPiOverSr = TWO_PI / SR;
    const amp0 = 0.25, amp1 = 0.25 / 1.35, amp2 = 0.25 / 1.7, amp3 = 0.25 / 2.05, amp4 = 0.25 / 2.4;
    let rc0 = Math.cos(0) * amp0, rs0 = Math.sin(0) * amp0;
    let rc1 = Math.cos(1.1) * amp1, rs1 = Math.sin(1.1) * amp1;
    let rc2 = Math.cos(2.2) * amp2, rs2 = Math.sin(2.2) * amp2;
    let rc3 = Math.cos(3.3) * amp3, rs3 = Math.sin(3.3) * amp3;
    let rc4 = Math.cos(4.4) * amp4, rs4 = Math.sin(4.4) * amp4;
    const drc0 = Math.cos(twoPiOverSr * freqs[0]), drs0 = Math.sin(twoPiOverSr * freqs[0]);
    const drc1 = Math.cos(twoPiOverSr * freqs[1]), drs1 = Math.sin(twoPiOverSr * freqs[1]);
    const drc2 = Math.cos(twoPiOverSr * freqs[2]), drs2 = Math.sin(twoPiOverSr * freqs[2]);
    const drc3 = Math.cos(twoPiOverSr * freqs[3]), drs3 = Math.sin(twoPiOverSr * freqs[3]);
    const drc4 = Math.cos(twoPiOverSr * freqs[4]), drs4 = Math.sin(twoPiOverSr * freqs[4]);
    let pc0 = 1, ps0 = 0, pc1 = 1, ps1 = 0, pc2 = 1, ps2 = 0, pc3 = 1, ps3 = 0, pc4 = 1, ps4 = 0;
    const dpc0 = Math.cos(twoPiOverSr * 1.1), dps0 = Math.sin(twoPiOverSr * 1.1);
    const dpc1 = Math.cos(twoPiOverSr * 1.48), dps1 = Math.sin(twoPiOverSr * 1.48);
    const dpc2 = Math.cos(twoPiOverSr * 1.86), dps2 = Math.sin(twoPiOverSr * 1.86);
    const dpc3 = Math.cos(twoPiOverSr * 2.24), dps3 = Math.sin(twoPiOverSr * 2.24);
    const dpc4 = Math.cos(twoPiOverSr * 2.62), dps4 = Math.sin(twoPiOverSr * 2.62);
    let ra = 11111 >>> 0;
    for (let i = 0; i < raw.len; i++) {
      const p0 = ps0 * 0.38, p1 = ps1 * 0.38, p2 = ps2 * 0.38, p3 = ps3 * 0.38, p4 = ps4 * 0.38;
      const sL = rs0 * (0.62 - p0) + rs1 * (0.62 - p1) + rs2 * (0.62 - p2) + rs3 * (0.62 - p3) + rs4 * (0.62 - p4);
      const sR = rs0 * (0.62 + p0) + rs1 * (0.62 + p1) + rs2 * (0.62 + p2) + rs3 * (0.62 + p3) + rs4 * (0.62 + p4);
      ra = (ra + 0x6d2b79f5) | 0;
      let t = Math.imul(ra ^ (ra >>> 15), 1 | ra);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const air = (((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1) * 0.10;
      rawL[i] = sL + air;
      rawR[i] = sR + air;
      let nr = rc0 * drc0 - rs0 * drs0; rs0 = rs0 * drc0 + rc0 * drs0; rc0 = nr;
      nr = rc1 * drc1 - rs1 * drs1; rs1 = rs1 * drc1 + rc1 * drs1; rc1 = nr;
      nr = rc2 * drc2 - rs2 * drs2; rs2 = rs2 * drc2 + rc2 * drs2; rc2 = nr;
      nr = rc3 * drc3 - rs3 * drs3; rs3 = rs3 * drc3 + rc3 * drs3; rc3 = nr;
      nr = rc4 * drc4 - rs4 * drs4; rs4 = rs4 * drc4 + rc4 * drs4; rc4 = nr;
      nr = pc0 * dpc0 - ps0 * dps0; ps0 = ps0 * dpc0 + pc0 * dps0; pc0 = nr;
      nr = pc1 * dpc1 - ps1 * dps1; ps1 = ps1 * dpc1 + pc1 * dps1; pc1 = nr;
      nr = pc2 * dpc2 - ps2 * dps2; ps2 = ps2 * dpc2 + pc2 * dps2; pc2 = nr;
      nr = pc3 * dpc3 - ps3 * dps3; ps3 = ps3 * dpc3 + pc3 * dps3; pc3 = nr;
      nr = pc4 * dpc4 - ps4 * dps4; ps4 = ps4 * dpc4 + pc4 * dps4; pc4 = nr;
    }
    biquadStereo(rawL, rawR, "highpass", 420, 0.7, 0, SR, rawL, rawR);
    const loop = makeSeamlessLoop(rawL, rawR);

    const hits = [0, 1, 2].map(v => {
      const h = createStereo(0.34);
      const hL = h.L, hR = h.R;
      const base = [739.99, 987.77, 1174.66][v];
      const ratios = [1, 1.414, 2.0, 2.756];
      const cr = new Float64Array(4), cm = new Float64Array(4), cdr = new Float64Array(4), cdi = new Float64Array(4);
      for (let c = 0; c < 4; c++) {
        const amp = 0.38 / (c * 0.35 + 1);
        const w = twoPiOverSr * base * ratios[c];
        const dec = Math.exp(-(7.0 + c * 2.4) / SR);
        cr[c] = amp; cm[c] = 0;
        cdr[c] = Math.cos(w) * dec; cdi[c] = Math.sin(w) * dec;
      }
      for (let i = 0; i < h.len; i++) {
        const att = i < 65 ? i / 65 : 1;
        const m0 = cm[0], m1 = cm[1], m2 = cm[2], m3 = cm[3];
        hL[i] = (m0 + m1 * 0.6 + m2 + m3 * 0.5) * att;
        hR[i] = (m0 * 0.6 + m1 + m2 * 0.5 + m3) * att;
        for (let c = 0; c < 4; c++) {
          const nr = cr[c] * cdr[c] - cm[c] * cdi[c];
          cm[c] = cr[c] * cdi[c] + cm[c] * cdr[c];
          cr[c] = nr;
        }
      }
      return h;
    });

    return {
      id: "arcane",
      audioTag: "奥术失谐梳状共振 + 符文晶鸣",
      pitchDrift: 1.09,
      loopL: loop.L,
      loopR: loop.R,
      hits,
      // @section arcane_color_audio | 奥术元素失谐立体声梳状共振与星辉高架染色
      colorAudio(L, R, intensity = 1.0, outL = null, outR = null, start = 0, end = -1, outBlend = 1) {
        const n = Math.min(L.length, R.length);
        const dstL = outL || new Float32Array(n);
        const dstR = outR || new Float32Array(n);
        const s0 = start > 0 ? (start < n ? start : n) : 0;
        const s1 = end >= 0 && end < n ? end : n;
        if (s0 >= s1) return { L: dstL, R: dstR };
        const fb = clamp(0.54 * intensity, -0.95, 0.95);
        const wMix = clamp(0.46 * intensity, 0, 1);
        const dry = 1 - wMix * 0.42;
        const dL = Math.max(4, Math.min(510, Math.round((5.1 * SR) / 1000)));
        const dR = Math.max(4, Math.min(510, Math.round((5.85 * SR) / 1000)));
        _comb1L.fill(0, 0, dL);
        _comb1R.fill(0, 0, dR);
        let pL = 0, pR = 0;
        computeBiquadCoeffs("highshelf", 3600, 0.75, 5.5 * intensity, SR, _bqC);
        const b0 = _bqC[0], b1 = _bqC[1], b2 = _bqC[2], a1 = _bqC[3], a2 = _bqC[4];
        let zL1 = 0, zL2 = 0, zR1 = 0, zR2 = 0;
        const obDry = 1 - outBlend;
        if (outBlend === 1) {
          for (let i = s0; i < s1; i++) {
            const xL = L[i];
            const tapL = _comb1L[pL];
            _comb1L[pL] = xL + tapL * fb;
            if (++pL === dL) pL = 0;
            const mL = xL * dry + tapL * wMix;
            const yL = b0 * mL + zL1;
            zL1 = b1 * mL - a1 * yL + zL2;
            zL2 = b2 * mL - a2 * yL;
            dstL[i] = yL;

            const xR = R[i];
            const tapR = _comb1R[pR];
            _comb1R[pR] = xR + tapR * fb;
            if (++pR === dR) pR = 0;
            const mR = xR * dry + tapR * wMix;
            const yR = b0 * mR + zR1;
            zR1 = b1 * mR - a1 * yR + zR2;
            zR2 = b2 * mR - a2 * yR;
            dstR[i] = yR;
          }
        } else {
          for (let i = s0; i < s1; i++) {
            const xL = L[i];
            const tapL = _comb1L[pL];
            _comb1L[pL] = xL + tapL * fb;
            if (++pL === dL) pL = 0;
            const mL = xL * dry + tapL * wMix;
            const yL = b0 * mL + zL1;
            zL1 = b1 * mL - a1 * yL + zL2;
            zL2 = b2 * mL - a2 * yL;
            dstL[i] = xL * obDry + yL * outBlend;

            const xR = R[i];
            const tapR = _comb1R[pR];
            _comb1R[pR] = xR + tapR * fb;
            if (++pR === dR) pR = 0;
            const mR = xR * dry + tapR * wMix;
            const yR = b0 * mR + zR1;
            zR1 = b1 * mR - a1 * yR + zR2;
            zR2 = b2 * mR - a2 * yR;
            dstR[i] = xR * obDry + yR * outBlend;
          }
        }
        return { L: dstL, R: dstR };
      }
    };
  }
};

const KIT_BUILDER_MAP = new Map(Object.entries(KIT_BUILDERS));

// @section get_element_kit | 懒加载并缓存不可变原子元素声学套件
/**
 * Retrieve (and lazily cache ONCE) the immutable Atomic Element Acoustic Kit.
 * Zero Body dependency — works identically on ANY Body!
 */
export function getElementKit(elemId) {
  if (typeof elemId !== "string" || !elemId) return null;
  if (kitCache.has(elemId)) return kitCache.get(elemId);
  const builder = KIT_BUILDER_MAP.get(elemId);
  if (typeof builder !== "function") return null;
  const kit = builder();
  kitCache.set(elemId, kit);
  return kit;
}

// @section envelope_active_range | 计算包络超过阈值门限的精确样本起止范围
export function envelopeActiveRange(envObj, n) {
  if (!envObj?.data?.length || !(envObj.hop > 0) || !(n > 0)) return null;
  const data = envObj.data;
  const len = data.length;
  const hop = envObj.hop;
  let firstF = -1, lastF = -1;
  for (let f = 0; f < len; f++) {
    const s0 = f * hop;
    if (s0 >= n) break;
    const e0 = data[f];
    const e1 = f + 1 < len ? data[f + 1] : e0;
    if (e0 >= 0.03 || e1 >= 0.03) {
      if (firstF < 0) firstF = f;
      lastF = f;
    }
  }
  if (firstF < 0) return null;
  const e0 = firstF * hop;
  const e1 = Math.min(n, (lastF + 1) * hop);
  return [e0, e1];
}

// @section add_envelope_followed_bed | 按干声包络分段线性调制元素循环底噪（零内环分支与开方）
/** Envelope-follow an immutable Element loop strictly onto ANY Body's RMS silhouette */
export function addEnvelopeFollowedBed(dstL, dstR, kit, envObj, gain = 0.35, phaseOffsetSec = 0) {
  if (!kit || !envObj?.data?.length || !(envObj.hop > 0)) return;
  const n = Math.min(dstL.length, dstR.length);
  const loopL = kit.loopL, loopR = kit.loopR;
  const loopLen = loopL.length;
  if (loopLen === 0 || n === 0) return;
  const envData = envObj.data;
  const envLen = envData.length;
  const hop = envObj.hop;
  const rawOff = Number.isFinite(phaseOffsetSec) ? Math.floor(phaseOffsetSec * SR) : 0;
  let li = ((rawOff % loopLen) + loopLen) % loopLen;
  if (HAS_WASM_AUDIO && n >= 64 && wasmAddEnvelopeFollowedBed(dstL, dstR, n, loopL, loopR, loopLen, envData, envLen, hop, gain, li)) {
    return;
  }

  for (let f = 0; f < envLen; f++) {
    const s0 = f * hop;
    if (s0 >= n) break;
    const s1 = s0 + hop < n ? s0 + hop : n;
    const e0 = envData[f];
    const e1 = f + 1 < envLen ? envData[f + 1] : e0;
    const span = s1 - s0;
    if (e0 < 0.03 && e1 < 0.03) {
      li += span;
      if (li >= loopLen) li %= loopLen;
      continue;
    }

    // Compute active sub-range [a0, a1) where e >= 0.03 and linearly interpolate e^0.78 * gain
    let a0 = s0, a1 = s1;
    let sh0, sh1;
    if (e0 >= 0.03 && e1 >= 0.03) {
      sh0 = Math.pow(e0, 0.78) * gain;
      sh1 = Math.pow(e1, 0.78) * gain;
    } else if (e0 < 0.03) {
      const skip = Math.ceil(((0.03 - e0) / (e1 - e0)) * hop);
      a0 = s0 + skip < s1 ? s0 + skip : s1;
      li += a0 - s0;
      if (li >= loopLen) li %= loopLen;
      sh0 = Math.pow(0.03, 0.78) * gain;
      sh1 = Math.pow(e1, 0.78) * gain;
    } else {
      const active = Math.floor(((e0 - 0.03) / (e0 - e1)) * hop) + 1;
      a1 = s0 + active < s1 ? s0 + active : s1;
      sh0 = Math.pow(e0, 0.78) * gain;
      sh1 = Math.pow(0.03, 0.78) * gain;
    }

    const activeLen = a1 - a0;
    if (activeLen > 0) {
      const dsh = (sh1 - sh0) / activeLen;
      let sh = sh0;
      let i = a0;
      while (i < a1) {
        const avail = loopLen - li;
        const rem = a1 - i;
        const segEnd = i + (avail < rem ? avail : rem);
        for (; i < segEnd; i++, li++) {
          dstL[i] += loopL[li] * sh;
          dstR[i] += loopR[li] * sh;
          sh += dsh;
        }
        if (li === loopLen) li = 0;
      }
    }
    if (a1 < s1) {
      li += s1 - a1;
      if (li >= loopLen) li %= loopLen;
    }
  }
}

// @section add_element_impact_hits | 在主体命中时间戳叠加元素瞬态打击音
/** Trigger an immutable Element's one-shot micro-bursts at ANY Body's impact timestamps */
export function addElementImpactHits(dstL, dstR, kit, impacts, gain = 0.55, seed = 42, panBias = 0) {
  if (!kit || !impacts?.length) return;
  const rng = mulberry32(seed);
  for (let idx = 0; idx < impacts.length; idx++) {
    const imp = impacts[idx];
    const hit = kit.hits[idx % kit.hits.length];
    const pitch = lerp(0.92, 1.09, rng());
    const pan = clamp(panBias + (rng() - 0.5) * 0.45, -0.85, 0.85);
    mixStamp(dstL, dstR, hit.L, hit.R, imp.t, gain * (0.45 + 0.55 * imp.strength), pan, pitch, SR);
  }
}

// @section render_element_audition | 渲染独立 0.75 秒元素声学试听样本
/** Render a short standalone 0.72s audition preview of an immutable Element Kit itself */
export function renderElementAudition(elemId) {
  const kit = getElementKit(elemId);
  if (!kit) return null;
  const b = createStereo(0.75);
  for (let i = 0; i < b.len; i++) {
    const u = i / b.len;
    const env = Math.min(1, u * 10) * Math.pow(1 - u, 0.85);
    const li = i % kit.loopL.length;
    b.L[i] += kit.loopL[li] * env * 0.78;
    b.R[i] += kit.loopR[li] * env * 0.78;
  }
  mixStamp(b.L, b.R, kit.hits[0].L, kit.hits[0].R, 0.06, 0.88, 0, 1.0, SR);
  masterLimit(b.L, b.R, 0.90);
  return b;
}
