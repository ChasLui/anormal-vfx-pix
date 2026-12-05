/**
 * Core Pure-JS Stereo Float32 DSP Toolkit (Zero External Dependencies)
 * Powers the 3-Tier Composable Audio Engine:
 *   Layer 3 (Immutable Body Dry Stems)
 *   Layer 1 (Immutable Element Acoustic Kits)
 *   Layer 2 (Reusable Element-Modifiable Trait DSP Processors)
 */

import {
  HAS_WASM_AUDIO,
  bindAudioLuts,
  encodePcm16Stereo,
  getWasmScratchF32,
  wasmAddChestKick,
  wasmAddSubCannon,
  wasmAddSweptWhoosh,
  wasmAddTransientCrack,
  wasmBiquadMono,
  wasmBiquadStereo,
  wasmCombStereo,
  wasmCrossoverSplit,
  wasmDuckRegion,
  wasmMasterLimitDcScan,
  wasmMasterLimitPass2,
  wasmMixStamp
} from "./wasm-audio.js";

export const SR = 44100;
const IS_LE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const TWO_PI = Math.PI * 2;
const INV_PI = 1 / Math.PI;
const INV_2_32 = 1 / 4294967296;

// Exact precomputed hash1 table for integer n in [0, 4096) (100% bit-exact)
const HASH1_SIZE = 4096;
const HASH1_LUT = new Float64Array(HASH1_SIZE);
for (let n = 0; n < HASH1_SIZE; n++) {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  HASH1_LUT[n] = x - Math.floor(x);
}

// 4096-entry L1-resident sine LUT for fast audio modulation/oscillators (16KB)
export const SIN_LUT_MASK = 4095;
export const SIN_LUT_SCALE = 4096 / TWO_PI;
export const SIN_LUT = new Float32Array(4096);
for (let i = 0; i < 4096; i++) {
  SIN_LUT[i] = Math.sin((i * TWO_PI) / 4096);
}

// 4096-entry L1-resident tanh LUT covering [-4, 4] (16KB, zero divisions, max err < 0.001)
export const TANH_LUT_SCALE = 4095 / 8;
export const TANH_LUT = new Float32Array(4096);
for (let i = 0; i < 4096; i++) {
  TANH_LUT[i] = Math.tanh((i / 4095) * 8 - 4);
}

// High-precision sqrt-indexed power LUTs for common exponents on [0, 1] (max error < 5e-7)
const POW_N = 2048;
// @section build_sqrt_pow_lut | 构建平方根索引幂函数查找表
function buildSqrtPowLut(exp) {
  const tbl = new Float64Array(POW_N + 2);
  for (let i = 0; i <= POW_N + 1; i++) tbl[i] = Math.pow(i / POW_N, exp * 2);
  return tbl;
}
export const POW072_LUT = buildSqrtPowLut(0.72);
export const POW078_LUT = buildSqrtPowLut(0.78);
export const POW082_LUT = buildSqrtPowLut(0.82);

if (HAS_WASM_AUDIO) {
  bindAudioLuts(TANH_LUT, SIN_LUT, HASH1_LUT, POW072_LUT, POW082_LUT);
}

// Degree-9 Chebyshev minimax odd polynomial for tanh(x) on [-1.46, 1.46] (max err 7.5e-5, zero divisions)
const TANH_C1 = 0.9994074530514;
const TANH_C3 = -0.327265534357;
const TANH_C5 = 0.1150612245833;
const TANH_C7 = -0.02920222553143;
const TANH_C9 = 0.003540241769982;

// @section fast_tanh | 无内存分支优化 Padé [5/4] 双曲正切
export function fastTanh(x) {
  if (x >= -3 && x <= 3) {
    const x2 = x * x;
    return (x * (945 + x2 * (105 + x2))) / (945 + x2 * (420 + x2 * 15));
  }
  if (x > 6) return 1;
  if (x < -6) return -1;
  return Math.tanh(x);
}

// @section fast_sin | 范围归约多项式正弦（误差小于 6e-8）
export function fastSin(x) {
  if (!(x > -1e9 && x < 1e9)) return Math.sin(x);
  const k = Math.round(x * INV_PI);
  const r = x - k * Math.PI;
  const r2 = r * r;
  const s = r * (1 - r2 * (0.16666666666666666 - r2 * (0.008333333333333333 - r2 * (0.0001984126984126984 - r2 * (2.7557319223985893e-6 - r2 * 2.505210838544172e-8)))));
  return (k & 1) ? -s : s;
}

// @section fast_sin_small | 小角多项式正弦（适用于滤波器系数，误差小于 2e-11）
export function fastSinSmall(x) {
  const x2 = x * x;
  return x * (1 - x2 * (0.16666666666666666 - x2 * (0.008333333333333333 - x2 * (0.0001984126984126984 - x2 * 2.7557319223985893e-6))));
}

// @section lut_pow_sqrt | 基于平方根索引的幂函数查表插值
export function lutPowFromSqrt(lut, u) {
  if (!(u > 0)) return 0;
  if (u >= 1) return lut[POW_N];
  const p = u * POW_N;
  const i = p | 0;
  return lut[i] + (lut[i + 1] - lut[i]) * (p - i);
}

// Reusable audio scratch pool for intermediate DSP buffers (never returned/transferred!)
const _scratchPool = new Array(24).fill(null);

// Reusable L1-resident delay lines for combStereo
let _combBufL = new Float32Array(2048);
let _combBufR = new Float32Array(2048);

// @section get_scratch_f32 | 获取可复用的音频浮点临时缓冲槽位
export function getScratchF32(slot, len, zero = false) {
  const safeLen = Number.isInteger(len) && len > 0 ? len : 0;
  if (!Number.isInteger(slot) || slot < 0 || slot >= _scratchPool.length) {
    return new Float32Array(safeLen);
  }
  if (HAS_WASM_AUDIO && safeLen > 0) {
    const wView = getWasmScratchF32(slot, safeLen, zero);
    if (wView) return wView;
  }
  let buf = _scratchPool[slot];
  if (!buf || buf.length < safeLen) {
    buf = new Float32Array(Math.max(safeLen, 131072));
    _scratchPool[slot] = buf;
  }
  const view = buf.subarray(0, safeLen);
  if (zero) view.fill(0);
  return view;
}

// @section clamp | 音频标量区间钳制
export function clamp(v, lo = 0, hi = 1) {
  return v < lo ? lo : (v > hi ? hi : v);
}

// @section lerp | 音频双标量线性插值计算
export function lerp(a, b, t) {
  return a + (b - a) * t;
}

// @section mulberry32 | 音频确定性伪随机数发生器
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) * INV_2_32;
  };
}

// @section create_stereo | 分配单块共享底层缓冲的立体声浮点音频
export function createStereo(durationSec, sr = SR) {
  const safeSr = Number.isFinite(sr) && sr > 0 ? sr : SR;
  const safeDur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  const len = Math.max(1, Math.ceil(safeDur * safeSr));
  const slab = new Float32Array(len * 2);
  return { L: slab.subarray(0, len), R: slab.subarray(len), len, sr: safeSr, durationSec: safeDur };
}

// @section clone_stereo | 深拷贝立体声浮点音频缓冲
export function cloneStereo(buf) {
  return {
    L: new Float32Array(buf.L),
    R: new Float32Array(buf.R),
    len: buf.len,
    sr: buf.sr,
    durationSec: buf.durationSec
  };
}

// @section hash1_fallback | 超出查表范围的一维整数哈希兜底计算
function hash1Fallback(n) {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

// @section fbm1 | 一维分形平滑噪声（整数哈希查表 100% 精确）
/** Smooth 1D value noise for organic audio modulation / FBM erosion */
export function fbm1(x) {
  let sum = 0;
  let i = Math.floor(x);
  let f = x - i;
  let u = f * f * (3 - 2 * f);
  let h0 = (i >= 0 && i < HASH1_SIZE - 1) ? HASH1_LUT[i] : hash1Fallback(i);
  let h1 = (i >= 0 && i < HASH1_SIZE - 1) ? HASH1_LUT[i + 1] : hash1Fallback(i + 1);
  sum += 0.5 * (h0 + (h1 - h0) * u);

  let xf = x * 2.03;
  i = Math.floor(xf);
  f = xf - i;
  u = f * f * (3 - 2 * f);
  h0 = (i >= 0 && i < HASH1_SIZE - 1) ? HASH1_LUT[i] : hash1Fallback(i);
  h1 = (i >= 0 && i < HASH1_SIZE - 1) ? HASH1_LUT[i + 1] : hash1Fallback(i + 1);
  sum += 0.25 * (h0 + (h1 - h0) * u);

  xf = x * 4.1209;
  i = Math.floor(xf);
  f = xf - i;
  u = f * f * (3 - 2 * f);
  h0 = (i >= 0 && i < HASH1_SIZE - 1) ? HASH1_LUT[i] : hash1Fallback(i);
  h1 = (i >= 0 && i < HASH1_SIZE - 1) ? HASH1_LUT[i + 1] : hash1Fallback(i + 1);
  sum += 0.125 * (h0 + (h1 - h0) * u);

  xf = x * 8.365427;
  i = Math.floor(xf);
  f = xf - i;
  u = f * f * (3 - 2 * f);
  h0 = (i >= 0 && i < HASH1_SIZE - 1) ? HASH1_LUT[i] : hash1Fallback(i);
  h1 = (i >= 0 && i < HASH1_SIZE - 1) ? HASH1_LUT[i + 1] : hash1Fallback(i + 1);
  sum += 0.0625 * (h0 + (h1 - h0) * u);

  return sum;
}

// @section compute_biquad_coeffs | 计算归一化双二阶滤波器五项系数
export function computeBiquadCoeffs(type, freqHz, Q = 0.707, gainDb = 0, sr = SR, dst = null) {
  const out = dst || new Float64Array(5);
  const safeSr = Number.isFinite(sr) && sr > 0 ? sr : SR;
  const safeFreq = Number.isFinite(freqHz) ? freqHz : 1000;
  const safeQ = Number.isFinite(Q) ? Math.max(0.1, Q) : 0.707;
  const safeGain = Number.isFinite(gainDb) ? gainDb : 0;
  const fc = clamp(safeFreq, 20, safeSr * 0.45);
  const w0 = (TWO_PI * fc) / safeSr;
  const cosw = Math.cos(w0);
  const sinw = Math.sin(w0);
  const alpha = sinw / (2 * safeQ);
  const A = safeGain === 0 ? 1 : Math.pow(10, safeGain / 40);

  let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
  if (type === "lowpass") {
    b0 = (1 - cosw) * 0.5; b1 = 1 - cosw; b2 = b0;
    a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
  } else if (type === "highpass") {
    b0 = (1 + cosw) * 0.5; b1 = -(1 + cosw); b2 = b0;
    a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
  } else if (type === "bandpass") {
    b0 = alpha; b1 = 0; b2 = -alpha;
    a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
  } else if (type === "peaking") {
    b0 = 1 + alpha * A; b1 = -2 * cosw; b2 = 1 - alpha * A;
    a0 = 1 + alpha / A; a1 = -2 * cosw; a2 = 1 - alpha / A;
  } else if (type === "highshelf") {
    const sq = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) + (A - 1) * cosw + sq);
    b1 = -2 * A * ((A - 1) + (A + 1) * cosw);
    b2 = A * ((A + 1) + (A - 1) * cosw - sq);
    a0 = (A + 1) - (A - 1) * cosw + sq;
    a1 = 2 * ((A - 1) - (A + 1) * cosw);
    a2 = (A + 1) - (A - 1) * cosw - sq;
  } else if (type === "lowshelf") {
    const sq = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) - (A - 1) * cosw + sq);
    b1 = 2 * A * ((A - 1) - (A + 1) * cosw);
    b2 = A * ((A + 1) - (A - 1) * cosw - sq);
    a0 = (A + 1) + (A - 1) * cosw + sq;
    a1 = -2 * ((A - 1) + (A + 1) * cosw);
    a2 = (A + 1) + (A - 1) * cosw - sq;
  }

  const invA0 = 1 / a0;
  out[0] = b0 * invA0;
  out[1] = b1 * invA0;
  out[2] = b2 * invA0;
  out[3] = a1 * invA0;
  out[4] = a2 * invA0;
  return out;
}

const _bqCoeffs = new Float64Array(5);

// @section biquad_mono | 单声道双二阶滤波器（支持原地处理）
/** Fast Biquad filter (in-place or out-of-place on mono Float32Array) */
export function biquadMono(input, type, freqHz, Q = 0.707, gainDb = 0, sr = SR, outBuf = null) {
  const n = input.length;
  const out = outBuf || new Float32Array(n);
  computeBiquadCoeffs(type, freqHz, Q, gainDb, sr, _bqCoeffs);
  const b0 = _bqCoeffs[0], b1 = _bqCoeffs[1], b2 = _bqCoeffs[2], a1 = _bqCoeffs[3], a2 = _bqCoeffs[4];
  if (HAS_WASM_AUDIO && n >= 64 && wasmBiquadMono(input, out, n, b0, b1, b2, a1, a2)) {
    return out;
  }

  let z1 = 0, z2 = 0;
  for (let i = 0; i < n; i++) {
    const x = input[i];
    const y = b0 * x + z1;
    z1 = b1 * x - a1 * y + z2;
    z2 = b2 * x - a2 * y;
    out[i] = y;
  }
  return out;
}

// @section biquad_stereo | 立体声双二阶滤波器（支持原地与活动窗口范围）
export function biquadStereo(L, R, type, freqHz, Q = 0.707, gainDb = 0, sr = SR, outL = null, outR = null, start = 0, end = -1) {
  const n = Math.min(L.length, R.length);
  const dstL = outL || new Float32Array(n);
  const dstR = outR || new Float32Array(n);
  const s0 = start > 0 ? (start < n ? start : n) : 0;
  const s1 = end >= 0 && end < n ? end : n;
  if (s0 >= s1) return { L: dstL, R: dstR };
  computeBiquadCoeffs(type, freqHz, Q, gainDb, sr, _bqCoeffs);
  const b0 = _bqCoeffs[0], b1 = _bqCoeffs[1], b2 = _bqCoeffs[2], a1 = _bqCoeffs[3], a2 = _bqCoeffs[4];
  if (HAS_WASM_AUDIO && (s1 - s0) >= 64 && wasmBiquadStereo(L, R, dstL, dstR, s0, s1, b0, b1, b2, a1, a2)) {
    return { L: dstL, R: dstR };
  }

  let zL1 = 0, zL2 = 0, zR1 = 0, zR2 = 0;
  for (let i = s0; i < s1; i++) {
    const xL = L[i];
    const yL = b0 * xL + zL1;
    zL1 = b1 * xL - a1 * yL + zL2;
    zL2 = b2 * xL - a2 * yL;
    dstL[i] = yL;

    const xR = R[i];
    const yR = b0 * xR + zR1;
    zR1 = b1 * xR - a1 * yR + zR2;
    zR2 = b2 * xR - a2 * yR;
    dstR[i] = yR;
  }
  return { L: dstL, R: dstR };
}

// @section crossover_split | 相位一致双频分频器（支持活动区间裁剪与缓冲复用）
/**
 * Phase-coherent 2-band crossover split (sub < cutHz, midHigh >= cutHz).
 * Guarantees sub + midHigh === input (exact reconstruction, zero phase smear!).
 */
export function crossoverSplit(L, R, cutHz = 180, sr = SR, out = null, start = 0, end = -1) {
  const n = Math.min(L.length, R.length);
  const lowL = out ? out.lowL : new Float32Array(n);
  const lowR = out ? out.lowR : new Float32Array(n);
  const highL = out ? out.highL : new Float32Array(n);
  const highR = out ? out.highR : new Float32Array(n);
  const s0 = start > 0 ? (start < n ? start : n) : 0;
  const s1 = end >= 0 && end < n ? end : n;
  if (s0 >= s1) return { lowL, lowR, highL, highR };
  const safeSr = Number.isFinite(sr) && sr > 0 ? sr : SR;
  const safeCut = Number.isFinite(cutHz) && cutHz > 0 ? clamp(cutHz, 10, safeSr * 0.45) : 180;
  const b = Math.exp((-TWO_PI * safeCut) / safeSr);
  const a = 1 - b;
  if (HAS_WASM_AUDIO && (s1 - s0) >= 64 && wasmCrossoverSplit(L, R, lowL, lowR, highL, highR, s0, s1, a, b)) {
    return { lowL, lowR, highL, highR };
  }
  let s1L = 0, s2L = 0;
  for (let i = s0; i < s1; i++) {
    const xL = L[i];
    s1L = a * xL + b * s1L;
    s2L = a * s1L + b * s2L;
    lowL[i] = s2L;
    highL[i] = xL - s2L;
  }
  let s1R = 0, s2R = 0;
  for (let i = s0; i < s1; i++) {
    const xR = R[i];
    s1R = a * xR + b * s1R;
    s2R = a * s1R + b * s2R;
    lowR[i] = s2R;
    highR[i] = xR - s2R;
  }
  return { lowL, lowR, highL, highR };
}

// @section comb_stereo | 立体声梳状谐振器（共享延迟线与原地输出）
/** Metallic / crystalline comb resonator (great for Ice & Holy) */
export function combStereo(L, R, delayMs, feedback = 0.55, wet = 0.45, sr = SR, outL = null, outR = null) {
  const n = Math.min(L.length, R.length);
  const safeSr = Number.isFinite(sr) && sr > 0 ? sr : SR;
  const safeDelay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 1;
  const fb = Number.isFinite(feedback) ? clamp(feedback, -0.99, 0.99) : 0.55;
  const wMix = Number.isFinite(wet) ? clamp(wet, 0, 1) : 0.45;
  const dL = Math.max(4, Math.round((safeDelay * safeSr) / 1000));
  const dR = Math.max(4, Math.round(((safeDelay * 1.07) * safeSr) / 1000));
  const dstL = outL || new Float32Array(n);
  const dstR = outR || new Float32Array(n);
  if (HAS_WASM_AUDIO && n >= 64 && wasmCombStereo(L, R, dstL, dstR, n, dL, dR, fb, wMix)) {
    return { L: dstL, R: dstR };
  }
  if (_combBufL.length < dL) _combBufL = new Float32Array(dL);
  if (_combBufR.length < dR) _combBufR = new Float32Array(dR);
  const bufL = _combBufL, bufR = _combBufR;
  bufL.fill(0, 0, dL);
  bufR.fill(0, 0, dR);
  let pL = 0, pR = 0;
  const dry = 1 - wMix * 0.45;
  for (let i = 0; i < n; i++) {
    const xL = L[i];
    const tapL = bufL[pL];
    bufL[pL] = xL + tapL * fb;
    if (++pL === dL) pL = 0;
    dstL[i] = xL * dry + tapL * wMix;

    const xR = R[i];
    const tapR = bufR[pR];
    bufR[pR] = xR + tapR * fb;
    if (++pR === dR) pR = 0;
    dstR[i] = xR * dry + tapR * wMix;
  }
  return { L: dstL, R: dstR };
}

// @section mix_stamp | 线性插值立体声贴片混音（支持源活动窗口裁剪）
/** Linear-interpolated stereo stamp with gain, pan, and pitch ratio */
export function mixStamp(dstL, dstR, srcL, srcR, offsetSec, gain = 1, pan = 0, pitch = 1, sr = SR, srcStart = 0, srcEnd = -1) {
  if (!Number.isFinite(offsetSec) || !Number.isFinite(pitch) || pitch <= 0 || !Number.isFinite(gain)) return;
  const safeSr = Number.isFinite(sr) && sr > 0 ? sr : SR;
  const start = Math.round(offsetSec * safeSr);
  const fullSrcLen = Math.min(srcL.length, srcR.length);
  const dstLen = Math.min(dstL.length, dstR.length);
  if (fullSrcLen === 0 || dstLen === 0) return;
  const sEnd = srcEnd >= 0 && srcEnd < fullSrcLen ? srcEnd : fullSrcLen;
  const sStart = srcStart > 0 ? (srcStart < sEnd ? srcStart : sEnd) : 0;
  if (sStart >= sEnd) return;

  const p = clamp(pan, -1, 1);
  const ang = ((p + 1) * Math.PI) * 0.25;
  const gL = gain * Math.cos(ang) * 1.414;
  const gR = gain * Math.sin(ang) * 1.414;

  if (HAS_WASM_AUDIO && (sEnd - sStart) >= 64 && wasmMixStamp(dstL, dstR, srcL, srcR, dstLen, fullSrcLen, start, sStart, sEnd, gL, gR, pitch)) {
    return;
  }

  let i0 = start < 0 ? -start : 0;
  const maxDst = dstLen - start;

  if (pitch === 1) {
    if (sStart > i0) i0 = sStart;
    let i1 = sEnd < maxDst ? sEnd : maxDst;
    if (i0 >= i1) return;
    for (let i = i0; i < i1; i++) {
      const di = start + i;
      dstL[di] += srcL[i] * gL;
      dstR[di] += srcR[i] * gR;
    }
    return;
  }

  const minIForSrc = sStart > 0 ? Math.ceil((sStart - 1) / pitch) : 0;
  if (minIForSrc > i0) i0 = minIForSrc;
  const outSamples = Math.ceil(sEnd / pitch);
  let i1 = outSamples < maxDst ? outSamples : maxDst;

  if (sEnd >= fullSrcLen) {
    const maxPitchIdx = Math.ceil((fullSrcLen - 1) / pitch);
    if (maxPitchIdx < i1) i1 = maxPitchIdx;
    while (i1 > i0 && (((i1 - 1) * pitch) | 0) >= fullSrcLen - 1) i1--;
  } else {
    while (i1 > i0 && (((i1 - 1) * pitch) | 0) >= sEnd) i1--;
  }
  if (i0 >= i1) return;

  let i = i0;
  let pos = i0 * pitch;
  while (i < i1 && (pos | 0) < sStart) {
    const idx = pos | 0;
    const frac = pos - idx;
    pos += pitch;
    const nextIdx = idx + 1;
    if (nextIdx >= sStart && nextIdx < sEnd) {
      const di = start + i;
      dstL[di] += srcL[nextIdx] * frac * gL;
      dstR[di] += srcR[nextIdx] * frac * gR;
    }
    i++;
  }

  const innerLim = Math.floor((sEnd - 1.0001) / pitch);
  const innerEnd = innerLim < i1 ? innerLim : i1;
  for (; i < innerEnd; i++) {
    const idx = pos | 0;
    const frac = pos - idx;
    pos += pitch;
    const di = start + i;
    const l0 = srcL[idx], r0 = srcR[idx];
    dstL[di] += (l0 + (srcL[idx + 1] - l0) * frac) * gL;
    dstR[di] += (r0 + (srcR[idx + 1] - r0) * frac) * gR;
  }

  for (; i < i1; i++) {
    const idx = pos | 0;
    const frac = pos - idx;
    pos += pitch;
    if (idx >= sEnd) break;
    const di = start + i;
    const l0 = idx >= sStart ? srcL[idx] : 0;
    const r0 = idx >= sStart ? srcR[idx] : 0;
    const nextIdx = idx + 1;
    const l1 = nextIdx >= sStart && nextIdx < sEnd ? srcL[nextIdx] : 0;
    const r1 = nextIdx >= sStart && nextIdx < sEnd ? srcR[nextIdx] : 0;
    dstL[di] += (l0 + (l1 - l0) * frac) * gL;
    dstR[di] += (r0 + (r1 - r0) * frac) * gR;
  }
}

// @section finalize_envelope | 将分段均方和归一化并平滑为 100Hz 振幅包络
export function finalizeEnvelope(env, frames, peak, hop = 441, sr = SR) {
  const invPeak = 1 / (peak > 1e-6 ? peak : 1e-6);
  let cur = 0;
  for (let f = 0; f < frames; f++) {
    const raw = env[f] * invPeak;
    const v = raw < 0 ? 0 : (raw > 1 ? 1 : raw);
    cur = v > cur ? cur + (v - cur) * 0.72 : cur + (v - cur) * 0.22;
    env[f] = cur;
  }
  return { data: env, hop, sr };
}

// @section extract_envelope | 提取 100Hz 平滑 RMS 振幅包络
/** Extract smooth RMS amplitude envelope at ~100Hz (hop = 441 samples) */
export function extractEnvelope(L, R, sr = SR, hop = 441) {
  const n = L.length;
  const frames = Math.max(1, Math.ceil(n / hop));
  const env = new Float32Array(frames);
  let peak = 1e-6;
  for (let f = 0; f < frames; f++) {
    const s0 = f * hop;
    const s1 = s0 + hop < n ? s0 + hop : n;
    let sum = 0;
    for (let i = s0; i < s1; i++) {
      const m = (L[i] + R[i]) * 0.5;
      sum += m * m;
    }
    const rms = Math.sqrt(sum / Math.max(1, s1 - s0));
    env[f] = rms;
    if (rms > peak) peak = rms;
  }
  return finalizeEnvelope(env, frames, peak, hop, sr);
}

// @section sample_envelope | 线性插值采样包络值
export function sampleEnvelope(envObj, sampleIdx) {
  if (!envObj?.data?.length || !(envObj.hop > 0) || !Number.isFinite(sampleIdx)) return 0;
  const maxI = envObj.data.length - 1;
  const rawF = sampleIdx / envObj.hop;
  const f = rawF < 0 ? 0 : (rawF > maxI ? maxI : rawF);
  const i0 = f | 0;
  const i1 = i0 < maxI ? i0 + 1 : maxI;
  const d0 = envObj.data[i0];
  return d0 + (envObj.data[i1] - d0) * (f - i0);
}

// @section build_wave_peaks | 计算波形显示峰值条
/** Build waveform display peaks (e.g., 96 bars) for instant visual A/B inspection */
export function buildWavePeaks(L, R, bars = 96) {
  const safeBars = Math.max(1, bars | 0);
  const peaks = new Float32Array(safeBars);
  const n = Math.min(L.length, R.length);
  if (n === 0) return peaks;
  const step = n / safeBars;
  for (let b = 0; b < safeBars; b++) {
    const s0 = Math.floor(b * step);
    const s1 = Math.min(n, Math.ceil((b + 1) * step));
    let mx = 0;
    for (let i = s0; i < s1; i += 2) {
      const l = L[i], r = R[i];
      const al = l < 0 ? -l : l;
      const ar = r < 0 ? -r : r;
      const v = al > ar ? al : ar;
      if (v > mx) mx = v;
    }
    peaks[b] = mx;
  }
  return peaks;
}

// @section duck_region | 撞击前真空闪避包络（递推振荡器零三角函数）
/** Carve a dramatic pre-impact vacuum (makes heavy hits explode out of silence!) */
export function duckRegion(L, R, startSec, endSec, depth = 0.88, sr = SR) {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || !Number.isFinite(depth)) return;
  const n = Math.min(L.length, R.length);
  const s0 = Math.max(0, Math.floor(startSec * sr));
  const s1 = Math.min(n, Math.floor(endSec * sr));
  if (s0 >= s1) return;
  if (HAS_WASM_AUDIO && (s1 - s0) >= 64 && wasmDuckRegion(L, R, s0, s1, depth)) return;
  const span = s1 - s0;
  const step = Math.PI / span;
  const cStep = Math.cos(step), sStep = Math.sin(step);
  let c = 1, s = 0;
  for (let i = s0; i < s1; i++) {
    const g = 1 - depth * s;
    L[i] *= g;
    R[i] *= g;
    const nc = c * cStep - s * sStep;
    s = s * cStep + c * sStep;
    c = nc;
  }
}

// @section add_chest_kick | 重击胸腔低频瞬态合成（分块相量零三角调用）
/** Heavy-impact punch primitives (inspired by our V2 heavy-impact SFX synth) */
export function addChestKick(L, R, t0, fStart = 480, fEnd = 46, dur = 0.24, gain = 0.9, drive = 2.4, pan = 0, sr = SR) {
  if (!Number.isFinite(t0) || !Number.isFinite(dur) || dur <= 0) return;
  const nBuf = Math.min(L.length, R.length);
  const s0 = Math.floor(t0 * sr);
  const len = Math.floor(dur * sr);
  const i0 = s0 < 0 ? -s0 : 0;
  const i1 = s0 + len > nBuf ? nBuf - s0 : len;
  if (i0 >= i1) return;
  if (HAS_WASM_AUDIO && (i1 - i0) >= 64 && wasmAddChestKick(L, R, nBuf, s0, len, fStart, fEnd, gain, drive, pan, sr)) return;
  const gL = gain * (1 - Math.max(0, pan) * 0.4);
  const gR = gain * (1 + Math.min(0, pan) * 0.4);
  const fDiff = fStart - fEnd;
  const twoPiOverSr = TWO_PI / sr;
  const atkLen = sr * 0.0018;
  const invAtk = 1 / atkLen;
  const atkEnd = Math.min(i1, Math.ceil(atkLen));
  const freqMul16 = Math.exp((-34 * 16) / sr);
  const envMul = Math.exp(-5.2 / len);
  let envDecay = Math.exp((-5.2 * i0) / len);

  let phase = 0;
  if (i0 > 0) {
    const fm1 = Math.exp(-34 / sr);
    let fd = 1;
    for (let i = 0; i < i0; i++) {
      phase += twoPiOverSr * (fEnd + fDiff * fd);
      fd *= fm1;
    }
  }
  let freqDecay = Math.exp((-34 * i0) / sr);

  let i = i0;
  while (i < i1) {
    const blkEnd = i + 16 < i1 ? i + 16 : i1;
    const cnt = blkEnd - i;
    const w = twoPiOverSr * (fEnd + fDiff * freqDecay);
    const cw = Math.cos(w), sw = Math.sin(w);
    let c = Math.cos(phase), s = Math.sin(phase);
    phase += w * cnt;
    freqDecay *= freqMul16;

    if (i < atkEnd) {
      const aEnd = blkEnd < atkEnd ? blkEnd : atkEnd;
      for (; i < aEnd; i++) {
        const ns = s * cw + c * sw;
        c = c * cw - s * sw;
        s = ns;
        const x = s * (1 + 0.5 * c) * drive;
        const th = x <= -4 ? -1 : (x >= 4 ? 1 : TANH_LUT[((x + 4) * TANH_LUT_SCALE) | 0]);
        const sig = th * (i * invAtk) * envDecay;
        envDecay *= envMul;
        const idx = s0 + i;
        L[idx] += sig * gL;
        R[idx] += sig * gR;
      }
    }
    for (; i < blkEnd; i++) {
      const ns = s * cw + c * sw;
      c = c * cw - s * sw;
      s = ns;
      const x = s * (1 + 0.5 * c) * drive;
      const th = x <= -4 ? -1 : (x >= 4 ? 1 : TANH_LUT[((x + 4) * TANH_LUT_SCALE) | 0]);
      const sig = th * envDecay;
      envDecay *= envMul;
      const idx = s0 + i;
      L[idx] += sig * gL;
      R[idx] += sig * gR;
    }
  }
}

// @section add_sub_cannon | 超低音冲击炮合成（分块相量与包络插值）
export function addSubCannon(L, R, t0, fStart = 64, fEnd = 28, dur = 0.85, gain = 0.85, sr = SR) {
  if (!Number.isFinite(t0) || !Number.isFinite(dur) || dur <= 0) return;
  const nBuf = Math.min(L.length, R.length);
  const s0 = Math.floor(t0 * sr);
  const len = Math.floor(dur * sr);
  const i0 = s0 < 0 ? -s0 : 0;
  const i1 = s0 + len > nBuf ? nBuf - s0 : len;
  if (i0 >= i1) return;
  if (HAS_WASM_AUDIO && (i1 - i0) >= 64 && wasmAddSubCannon(L, R, nBuf, s0, len, fStart, fEnd, gain, sr)) return;
  const fDiff = fStart - fEnd;
  const twoPiOverSr = TWO_PI / sr;
  const atkLen = sr * 0.004;
  const invAtk = 1 / atkLen;
  const atkEnd = Math.min(i1, Math.ceil(atkLen));
  const invLen = 1 / len;
  const freqMul16 = Math.exp(-6.5 * 16 * invLen);
  let phase = 0;
  if (i0 > 0) {
    const fm1 = Math.exp(-6.5 * invLen);
    let fd = 1;
    for (let i = 0; i < i0; i++) {
      phase += twoPiOverSr * (fEnd + fDiff * fd);
      fd *= fm1;
    }
  }
  let freqDecay = Math.exp(-6.5 * i0 * invLen);
  const rem0 = Math.max(0, 1 - i0 * invLen);
  let envCur = Math.pow(rem0, 1.85) * gain;

  let i = i0;
  while (i < i1) {
    const blkEnd = i + 16 < i1 ? i + 16 : i1;
    const cnt = blkEnd - i;
    const remNext = Math.max(0, 1 - blkEnd * invLen);
    const envNext = Math.pow(remNext, 1.85) * gain;
    const dEnv = (envNext - envCur) / cnt;

    const w = twoPiOverSr * (fEnd + fDiff * freqDecay);
    const cw = Math.cos(w), sw = Math.sin(w);
    let c = Math.cos(phase), s = Math.sin(phase);
    phase += w * cnt;
    freqDecay *= freqMul16;

    if (i < atkEnd) {
      const aEnd = blkEnd < atkEnd ? blkEnd : atkEnd;
      for (; i < aEnd; i++) {
        const ns = s * cw + c * sw;
        c = c * cw - s * sw;
        s = ns;
        const sig = TANH_LUT[((s * 1.9 + 4) * TANH_LUT_SCALE) | 0] * (i * invAtk) * envCur;
        envCur += dEnv;
        const idx = s0 + i;
        L[idx] += sig;
        R[idx] += sig;
      }
    }
    for (; i < blkEnd; i++) {
      const ns = s * cw + c * sw;
      c = c * cw - s * sw;
      s = ns;
      const sig = TANH_LUT[((s * 1.9 + 4) * TANH_LUT_SCALE) | 0] * envCur;
      envCur += dEnv;
      const idx = s0 + i;
      L[idx] += sig;
      R[idx] += sig;
    }
    envCur = envNext;
  }
}

// @section add_transient_crack | 高频裂空瞬态合成（精确内联随机与几何衰减）
export function addTransientCrack(L, R, t0, dur = 0.032, gain = 0.78, seed = 101, pan = 0, sr = SR) {
  if (!Number.isFinite(t0) || !Number.isFinite(dur) || dur <= 0) return;
  let a = seed >>> 0;
  const nBuf = Math.min(L.length, R.length);
  const s0 = Math.floor(t0 * sr);
  const len = Math.floor(dur * sr);
  const i0 = s0 < 0 ? -s0 : 0;
  const i1 = s0 + len > nBuf ? nBuf - s0 : len;
  if (i0 >= i1) return;
  if (HAS_WASM_AUDIO && (i1 - i0) >= 64 && wasmAddTransientCrack(L, R, nBuf, s0, len, gain, seed, pan, sr)) return;
  const gL = gain * (1 - Math.max(0, pan) * 0.45);
  const gR = gain * (1 + Math.min(0, pan) * 0.45);
  const atkLen = sr * 0.0005;
  const invAtk = 1 / atkLen;
  const atkEnd = Math.min(i1, Math.ceil(atkLen));
  const envMul = Math.exp(-9.5 / len);
  let envDecay = Math.exp((-9.5 * i0) / len);
  let prev = 0;

  let i = i0;
  for (; i < atkEnd; i++) {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    const wn = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
    const hp = wn - prev * 0.55;
    prev = wn;
    const x = hp * 2.2;
    const th = x <= -4 ? -1 : (x >= 4 ? 1 : TANH_LUT[((x + 4) * TANH_LUT_SCALE) | 0]);
    const sig = th * (i * invAtk) * envDecay;
    envDecay *= envMul;
    const idx = s0 + i;
    L[idx] += sig * gL;
    R[idx] += sig * gR;
  }
  for (; i < i1; i++) {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    const wn = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
    const hp = wn - prev * 0.55;
    prev = wn;
    const x = hp * 2.2;
    const th = x <= -4 ? -1 : (x >= 4 ? 1 : TANH_LUT[((x + 4) * TANH_LUT_SCALE) | 0]);
    const sig = th * envDecay;
    envDecay *= envMul;
    const idx = s0 + i;
    L[idx] += sig * gL;
    R[idx] += sig * gR;
  }
}

// @section add_swept_whoosh | 扫频带通破风声合成（分块控制率与精确内联随机）
/** Bandpass sweeping noise whoosh (great for meteors, blinks, blades) */
export function addSweptWhoosh(L, R, t0, dur, f0, f1, Q = 2.4, gain = 0.55, pan0 = 0, pan1 = 0, seed = 303, sr = SR) {
  if (!Number.isFinite(t0) || !Number.isFinite(dur) || dur <= 0) return;
  let a = seed >>> 0;
  const nBuf = Math.min(L.length, R.length);
  const s0 = Math.floor(t0 * sr);
  const len = Math.floor(dur * sr);
  const i0 = s0 < 0 ? -s0 : 0;
  const i1 = s0 + len > nBuf ? nBuf - s0 : len;
  if (i0 >= i1) return;
  let lpL = 0, bpL = 0, lpR = 0, bpR = 0;
  const damp = 1 / Math.max(0.7, Q);
  const invLen = 1 / len;
  const safeF0 = Math.max(20, Number.isFinite(f0) ? f0 : 200);
  const safeF1 = Math.max(20, Number.isFinite(f1) ? f1 : 200);
  if (HAS_WASM_AUDIO && (i1 - i0) >= 64 && wasmAddSweptWhoosh(L, R, nBuf, s0, len, safeF0, safeF1, Q, gain, pan0, pan1, seed, sr)) return;
  const freqMul16 = Math.pow(safeF1 / safeF0, 16 * invLen);
  let freq = safeF0 * Math.pow(safeF1 / safeF0, i0 * invLen);
  const piOverSr = Math.PI / sr;
  const maxFreq = sr * 0.38;
  const gain14 = gain * 1.4;

  const u0 = i0 * invLen;
  const u02 = u0 * 1.15;
  const ge0 = gain14 * Math.sin(u0 * Math.PI) * (u02 < 1 ? Math.pow(Math.max(0, Math.sin(u02 * Math.PI * 0.5)), 0.6) : 1);
  const pAng0 = ((pan0 + (pan1 - pan0) * u0 + 1) * Math.PI) * 0.25;
  let gL = ge0 * Math.cos(pAng0);
  let gR = ge0 * Math.sin(pAng0);

  let i = i0;
  while (i < i1) {
    const blkEnd = i + 16 < i1 ? i + 16 : i1;
    const cnt = blkEnd - i;
    const fClamped = freq < 40 ? 40 : (freq > maxFreq ? maxFreq : freq);
    let fCoeff = 2 * fastSinSmall(piOverSr * fClamped);
    if (fCoeff < 0.005) fCoeff = 0.005; else if (fCoeff > 1.4) fCoeff = 1.4;
    freq *= freqMul16;

    const uN = blkEnd * invLen;
    const uN2 = uN * 1.15;
    const geN = gain14 * Math.sin(uN * Math.PI) * (uN2 < 1 ? Math.pow(Math.max(0, Math.sin(uN2 * Math.PI * 0.5)), 0.6) : 1);
    const pAngN = ((pan0 + (pan1 - pan0) * uN + 1) * Math.PI) * 0.25;
    const gLNext = geN * Math.cos(pAngN);
    const gRNext = geN * Math.sin(pAngN);
    const invCnt = 1 / cnt;
    const dgL = (gLNext - gL) * invCnt;
    const dgR = (gRNext - gR) * invCnt;

    for (; i < blkEnd; i++) {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const nL = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
      bpL += fCoeff * (nL - lpL - damp * bpL);
      lpL += fCoeff * bpL;

      a = (a + 0x6d2b79f5) | 0;
      t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const nR = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
      bpR += fCoeff * (nR - lpR - damp * bpR);
      lpR += fCoeff * bpR;

      const idx = s0 + i;
      L[idx] += bpL * gL;
      R[idx] += bpR * gR;
      gL += dgL;
      gR += dgR;
    }
    gL = gLNext;
    gR = gRNext;
  }
}

// @section limit_steady_pure | 无统计稳态区九次多项式软限幅微内核
function limitSteadyPure(L, R, start, end, k1, k3, k5, k7, k9, xLimSq, drive, ceil) {
  for (let i = start; i < end; i++) {
    const xL = L[i], xL2 = xL * xL;
    if (xL2 <= xLimSq) {
      const xL4 = xL2 * xL2;
      L[i] = xL * ((k1 + xL2 * k3) + xL4 * ((k5 + xL2 * k7) + xL4 * k9));
    } else {
      L[i] = Math.tanh(xL * drive) * ceil;
    }
    const xR = R[i], xR2 = xR * xR;
    if (xR2 <= xLimSq) {
      const xR4 = xR2 * xR2;
      R[i] = xR * ((k1 + xR2 * k3) + xR4 * ((k5 + xR2 * k7) + xR4 * k9));
    } else {
      R[i] = Math.tanh(xR * drive) * ceil;
    }
  }
}

// @section limit_steady_peaks | 融合步进峰值扫描的稳态区软限幅微内核
function limitSteadyPeaks(L, R, start, end, k1, k3, k5, k7, k9, xLimSq, drive, ceil, barMax) {
  let i = start;
  const pairEnd = end - 1;
  for (; i < pairEnd; i += 2) {
    let xL = L[i], xL2 = xL * xL, xL4 = xL2 * xL2;
    let xR = R[i], xR2 = xR * xR, xR4 = xR2 * xR2;
    const yL0 = xL2 <= xLimSq
      ? xL * ((k1 + xL2 * k3) + xL4 * ((k5 + xL2 * k7) + xL4 * k9))
      : Math.tanh(xL * drive) * ceil;
    const yR0 = xR2 <= xLimSq
      ? xR * ((k1 + xR2 * k3) + xR4 * ((k5 + xR2 * k7) + xR4 * k9))
      : Math.tanh(xR * drive) * ceil;
    L[i] = yL0; R[i] = yR0;
    const al = yL0 < 0 ? -yL0 : yL0;
    const ar = yR0 < 0 ? -yR0 : yR0;
    if (al > barMax) barMax = al;
    if (ar > barMax) barMax = ar;

    xL = L[i + 1]; xL2 = xL * xL; xL4 = xL2 * xL2;
    xR = R[i + 1]; xR2 = xR * xR; xR4 = xR2 * xR2;
    L[i + 1] = xL2 <= xLimSq
      ? xL * ((k1 + xL2 * k3) + xL4 * ((k5 + xL2 * k7) + xL4 * k9))
      : Math.tanh(xL * drive) * ceil;
    R[i + 1] = xR2 <= xLimSq
      ? xR * ((k1 + xR2 * k3) + xR4 * ((k5 + xR2 * k7) + xR4 * k9))
      : Math.tanh(xR * drive) * ceil;
  }
  if (i < end) {
    const xL = L[i], xL2 = xL * xL, xL4 = xL2 * xL2;
    const xR = R[i], xR2 = xR * xR, xR4 = xR2 * xR2;
    const yL = xL2 <= xLimSq
      ? xL * ((k1 + xL2 * k3) + xL4 * ((k5 + xL2 * k7) + xL4 * k9))
      : Math.tanh(xL * drive) * ceil;
    const yR = xR2 <= xLimSq
      ? xR * ((k1 + xR2 * k3) + xR4 * ((k5 + xR2 * k7) + xR4 * k9))
      : Math.tanh(xR * drive) * ceil;
    L[i] = yL; R[i] = yR;
    const al = yL < 0 ? -yL : yL;
    const ar = yR < 0 ? -yR : yR;
    if (al > barMax) barMax = al;
    if (ar > barMax) barMax = ar;
  }
  return barMax;
}

const _envPeakOut = new Float64Array(2);

// @section limit_steady_env_peaks | 融合包络均方和与峰值扫描的稳态区软限幅微内核
function limitSteadyEnvPeaks(L, R, start, end, k1, k3, k5, k7, k9, xLimSq, drive, ceil, envSum, barMax) {
  let i = start;
  const pairEnd = end - 1;
  for (; i < pairEnd; i += 2) {
    let xL = L[i], xL2 = xL * xL, xL4 = xL2 * xL2;
    let xR = R[i], xR2 = xR * xR, xR4 = xR2 * xR2;
    const yL0 = xL2 <= xLimSq
      ? xL * ((k1 + xL2 * k3) + xL4 * ((k5 + xL2 * k7) + xL4 * k9))
      : Math.tanh(xL * drive) * ceil;
    const yR0 = xR2 <= xLimSq
      ? xR * ((k1 + xR2 * k3) + xR4 * ((k5 + xR2 * k7) + xR4 * k9))
      : Math.tanh(xR * drive) * ceil;
    L[i] = yL0; R[i] = yR0;
    const m0 = yL0 + yR0;
    envSum += m0 * m0;
    const al = yL0 < 0 ? -yL0 : yL0;
    const ar = yR0 < 0 ? -yR0 : yR0;
    if (al > barMax) barMax = al;
    if (ar > barMax) barMax = ar;

    xL = L[i + 1]; xL2 = xL * xL; xL4 = xL2 * xL2;
    xR = R[i + 1]; xR2 = xR * xR; xR4 = xR2 * xR2;
    const yL1 = xL2 <= xLimSq
      ? xL * ((k1 + xL2 * k3) + xL4 * ((k5 + xL2 * k7) + xL4 * k9))
      : Math.tanh(xL * drive) * ceil;
    const yR1 = xR2 <= xLimSq
      ? xR * ((k1 + xR2 * k3) + xR4 * ((k5 + xR2 * k7) + xR4 * k9))
      : Math.tanh(xR * drive) * ceil;
    L[i + 1] = yL1; R[i + 1] = yR1;
    const m1 = yL1 + yR1;
    envSum += m1 * m1;
  }
  if (i < end) {
    const xL = L[i], xL2 = xL * xL, xL4 = xL2 * xL2;
    const xR = R[i], xR2 = xR * xR, xR4 = xR2 * xR2;
    const yL = xL2 <= xLimSq
      ? xL * ((k1 + xL2 * k3) + xL4 * ((k5 + xL2 * k7) + xL4 * k9))
      : Math.tanh(xL * drive) * ceil;
    const yR = xR2 <= xLimSq
      ? xR * ((k1 + xR2 * k3) + xR4 * ((k5 + xR2 * k7) + xR4 * k9))
      : Math.tanh(xR * drive) * ceil;
    L[i] = yL; R[i] = yR;
    const m = yL + yR;
    envSum += m * m;
    const al = yL < 0 ? -yL : yL;
    const ar = yR < 0 ? -yR : yR;
    if (al > barMax) barMax = al;
    if (ar > barMax) barMax = ar;
  }
  _envPeakOut[0] = envSum;
  _envPeakOut[1] = barMax;
}

// @section master_limit_pass2 | 母带限幅第二遍无除法九次多项式软限幅（单态微内核调度）
export function masterLimitPass2(L, R, n, peak, ceiling = 0.93, opts = null) {
  const ceil = Number.isFinite(ceiling) ? ceiling : 0.93;
  const wantEnv = Boolean(opts?.wantEnv);
  const envHop = Math.max(1, (opts?.envHop | 0) || 441);
  const wantPeaks = opts?.peaksBars > 0;
  const peaksBars = opts?.peaksBars || 0;
  const peaks = wantPeaks ? new Float32Array(peaksBars) : null;
  const envFrames = wantEnv ? Math.max(1, Math.ceil(n / envHop)) : 0;
  const envArr = wantEnv ? new Float32Array(envFrames) : null;

  const act0 = opts && opts.start > 0 ? (opts.start < n ? opts.start : n) : 0;
  const act1 = opts && opts.end >= 0 && opts.end < n ? opts.end : n;
  if (HAS_WASM_AUDIO && act0 < act1) {
    const wEnvPeak = wasmMasterLimitPass2(L, R, n, peak, ceil, act0, act1, wantEnv, envHop, envArr, envFrames, wantPeaks, peaksBars, peaks);
    if (wEnvPeak !== null) {
      return {
        env: wantEnv ? finalizeEnvelope(envArr, envFrames, wEnvPeak, envHop, opts.sr || SR) : null,
        peaks
      };
    }
  }
  let safePeak = peak;
  if (!Number.isFinite(safePeak)) {
    safePeak = 0;
    for (let i = act0; i < act1; i++) {
      let l = L[i]; if (!Number.isFinite(l)) { l = 0; L[i] = 0; }
      let r = R[i]; if (!Number.isFinite(r)) { r = 0; R[i] = 0; }
      const al = l < 0 ? -l : l, ar = r < 0 ? -r : r;
      if (al > safePeak) safePeak = al;
      if (ar > safePeak) safePeak = ar;
    }
  }
  if (n === 0 || safePeak <= 0 || act0 >= act1) {
    return {
      env: wantEnv ? finalizeEnvelope(envArr, envFrames, 1e-6, envHop, opts.sr || SR) : null,
      peaks
    };
  }

  const normGain = safePeak > 1.35 ? (1.35 / safePeak) : (safePeak > 0.05 && safePeak < 0.55 ? Math.min(1.6, 0.72 / safePeak) : 1.0);
  const drive = normGain * 1.08;
  const xLim = 1.4 / drive;
  const xLimSq = xLim * xLim;
  const fadeOutSamples = Math.min(640, Math.floor(n * 0.03));
  const fadeStart = n - fadeOutSamples;
  const invFadeOut = fadeOutSamples > 0 ? 1 / fadeOutSamples : 0;
  const inv120 = 1 / 120;
  const fadeInEnd = n < 120 ? n : 120;
  const midEnd = fadeStart < n ? fadeStart : n;

  const d2 = drive * drive;
  const d4 = d2 * d2;
  const k1 = TANH_C1 * ceil * drive;
  const k3 = TANH_C3 * ceil * drive * d2;
  const k5 = TANH_C5 * ceil * drive * d4;
  const k7 = TANH_C7 * ceil * drive * d4 * d2;
  const k9 = TANH_C9 * ceil * drive * d4 * d4;

  const p1 = TANH_C1 * drive;
  const p3 = TANH_C3 * drive * d2;
  const p5 = TANH_C5 * drive * d4;
  const p7 = TANH_C7 * drive * d4 * d2;
  const p9 = TANH_C9 * drive * d4 * d4;

  if (!wantEnv && !wantPeaks) {
    const fiEnd = fadeInEnd < act1 ? fadeInEnd : act1;
    for (let i = act0; i < fiEnd; i++) {
      let fc = ceil * (i * inv120);
      if (i > fadeStart) fc *= (n - i) * invFadeOut;
      const xL = L[i], xL2 = xL * xL;
      const xR = R[i], xR2 = xR * xR;
      L[i] = (xL2 <= xLimSq
        ? xL * ((p1 + xL2 * p3) + (xL2 * xL2) * ((p5 + xL2 * p7) + (xL2 * xL2) * p9))
        : Math.tanh(xL * drive)) * fc;
      R[i] = (xR2 <= xLimSq
        ? xR * ((p1 + xR2 * p3) + (xR2 * xR2) * ((p5 + xR2 * p7) + (xR2 * xR2) * p9))
        : Math.tanh(xR * drive)) * fc;
    }
    const mStart = fadeInEnd > act0 ? fadeInEnd : act0;
    const mLim = midEnd + 1 < n ? midEnd + 1 : n;
    const mEnd = mLim < act1 ? mLim : act1;
    if (mStart < mEnd) limitSteadyPure(L, R, mStart, mEnd, k1, k3, k5, k7, k9, xLimSq, drive, ceil);
    const foBase = midEnd + 1 > fadeInEnd ? midEnd + 1 : fadeInEnd;
    const foStart = foBase > act0 ? foBase : act0;
    for (let i = foStart; i < act1; i++) {
      const fc = ceil * ((n - i) * invFadeOut);
      const xL = L[i], xL2 = xL * xL;
      const xR = R[i], xR2 = xR * xR;
      L[i] = (xL2 <= xLimSq
        ? xL * ((p1 + xL2 * p3) + (xL2 * xL2) * ((p5 + xL2 * p7) + (xL2 * xL2) * p9))
        : Math.tanh(xL * drive)) * fc;
      R[i] = (xR2 <= xLimSq
        ? xR * ((p1 + xR2 * p3) + (xR2 * xR2) * ((p5 + xR2 * p7) + (xR2 * xR2) * p9))
        : Math.tanh(xR * drive)) * fc;
    }
    return { env: null, peaks: null };
  }

  let envPeak = 1e-6;
  let envF = wantEnv ? Math.floor(act0 / envHop) : 0;
  let envEnd = wantEnv ? Math.min(n, (envF + 1) * envHop) : n;
  let envSum = 0;
  let envCount = wantEnv ? (envEnd - envF * envHop) : 1;

  const barStep = wantPeaks ? n / peaksBars : n;
  let barIdx = wantPeaks ? Math.min(peaksBars - 1, Math.floor(act0 / barStep)) : 0;
  let barEnd = wantPeaks ? Math.min(n, Math.ceil((barIdx + 1) * barStep)) : n;
  while (wantPeaks && barIdx < peaksBars && barEnd <= act0) {
    barIdx++;
    barEnd = barIdx < peaksBars ? Math.min(n, Math.ceil((barIdx + 1) * barStep)) : n + 1;
  }
  let barMax = 0;

  const fiEnd = fadeInEnd < act1 ? fadeInEnd : act1;
  for (let i = act0; i < fiEnd; i++) {
    let fc = ceil * (i * inv120);
    if (i > fadeStart) fc *= (n - i) * invFadeOut;
    const xL = L[i], xL2 = xL * xL;
    const xR = R[i], xR2 = xR * xR;
    const yL = (xL2 <= xLimSq
      ? xL * ((p1 + xL2 * p3) + (xL2 * xL2) * ((p5 + xL2 * p7) + (xL2 * xL2) * p9))
      : Math.tanh(xL * drive)) * fc;
    const yR = (xR2 <= xLimSq
      ? xR * ((p1 + xR2 * p3) + (xR2 * xR2) * ((p5 + xR2 * p7) + (xR2 * xR2) * p9))
      : Math.tanh(xR * drive)) * fc;
    L[i] = yL; R[i] = yR;
    if (wantEnv) {
      const m = yL + yR;
      envSum += m * m;
      if (i + 1 === envEnd && envF < envFrames) {
        const rms = Math.sqrt(envSum / (4 * Math.max(1, envCount)));
        envArr[envF++] = rms;
        if (rms > envPeak) envPeak = rms;
        envSum = 0;
        const nextEnd = envEnd + envHop;
        envEnd = nextEnd < n ? nextEnd : n;
        envCount = envEnd - (i + 1);
      }
    }
    if (wantPeaks) {
      const al = yL < 0 ? -yL : yL;
      const ar = yR < 0 ? -yR : yR;
      const v = al > ar ? al : ar;
      if (v > barMax) barMax = v;
      if (i + 1 >= barEnd && barIdx < peaksBars) {
        const flushed = barMax;
        barMax = 0;
        while (barIdx < peaksBars && barEnd <= i + 1) {
          peaks[barIdx++] = flushed;
          barEnd = barIdx < peaksBars ? Math.min(n, Math.ceil((barIdx + 1) * barStep)) : n + 1;
        }
      }
    }
  }

  const mStart = fadeInEnd > act0 ? fadeInEnd : act0;
  const mLim = midEnd + 1 < n ? midEnd + 1 : n;
  const mEnd = mLim < act1 ? mLim : act1;
  let i = mStart;
  while (i < mEnd) {
    if (wantPeaks && barEnd <= i) {
      const flushed = barMax;
      barMax = 0;
      while (barIdx < peaksBars && barEnd <= i) {
        peaks[barIdx++] = flushed;
        barEnd = barIdx < peaksBars ? Math.min(n, Math.ceil((barIdx + 1) * barStep)) : n + 1;
      }
    }
    let segEnd = mEnd;
    if (wantEnv && envEnd < segEnd) segEnd = envEnd;
    if (wantPeaks && barEnd < segEnd) segEnd = barEnd;

    if (wantEnv && wantPeaks) {
      limitSteadyEnvPeaks(L, R, i, segEnd, k1, k3, k5, k7, k9, xLimSq, drive, ceil, envSum, barMax);
      envSum = _envPeakOut[0];
      barMax = _envPeakOut[1];
    } else if (wantPeaks) {
      barMax = limitSteadyPeaks(L, R, i, segEnd, k1, k3, k5, k7, k9, xLimSq, drive, ceil, barMax);
    } else {
      limitSteadyEnvPeaks(L, R, i, segEnd, k1, k3, k5, k7, k9, xLimSq, drive, ceil, envSum, 0);
      envSum = _envPeakOut[0];
    }
    i = segEnd;

    if (wantEnv && i === envEnd && envF < envFrames) {
      const rms = Math.sqrt(envSum / (4 * Math.max(1, envCount)));
      envArr[envF++] = rms;
      if (rms > envPeak) envPeak = rms;
      envSum = 0;
      const nextEnd = envEnd + envHop;
      envEnd = nextEnd < n ? nextEnd : n;
      envCount = envEnd - i;
    }
    if (wantPeaks && i >= barEnd && barIdx < peaksBars) {
      const flushed = barMax;
      barMax = 0;
      while (barIdx < peaksBars && barEnd <= i) {
        peaks[barIdx++] = flushed;
        barEnd = barIdx < peaksBars ? Math.min(n, Math.ceil((barIdx + 1) * barStep)) : n + 1;
      }
    }
  }

  const foBase = midEnd + 1 > fadeInEnd ? midEnd + 1 : fadeInEnd;
  const foStart = foBase > act0 ? foBase : act0;
  for (let j = foStart; j < act1; j++) {
    const fc = ceil * ((n - j) * invFadeOut);
    const xL = L[j], xL2 = xL * xL;
    const xR = R[j], xR2 = xR * xR;
    const yL = (xL2 <= xLimSq
      ? xL * ((p1 + xL2 * p3) + (xL2 * xL2) * ((p5 + xL2 * p7) + (xL2 * xL2) * p9))
      : Math.tanh(xL * drive)) * fc;
    const yR = (xR2 <= xLimSq
      ? xR * ((p1 + xR2 * p3) + (xR2 * xR2) * ((p5 + xR2 * p7) + (xR2 * xR2) * p9))
      : Math.tanh(xR * drive)) * fc;
    L[j] = yL; R[j] = yR;
    if (wantEnv) {
      const m = yL + yR;
      envSum += m * m;
      if (j + 1 === envEnd && envF < envFrames) {
        const rms = Math.sqrt(envSum / (4 * Math.max(1, envCount)));
        envArr[envF++] = rms;
        if (rms > envPeak) envPeak = rms;
        envSum = 0;
        const nextEnd = envEnd + envHop;
        envEnd = nextEnd < n ? nextEnd : n;
        envCount = envEnd - (j + 1);
      }
    }
    if (wantPeaks) {
      const al = yL < 0 ? -yL : yL;
      const ar = yR < 0 ? -yR : yR;
      const v = al > ar ? al : ar;
      if (v > barMax) barMax = v;
      if (j + 1 >= barEnd && barIdx < peaksBars) {
        const flushed = barMax;
        barMax = 0;
        while (barIdx < peaksBars && barEnd <= j + 1) {
          peaks[barIdx++] = flushed;
          barEnd = barIdx < peaksBars ? Math.min(n, Math.ceil((barIdx + 1) * barStep)) : n + 1;
        }
      }
    }
  }

  if (wantEnv && envSum > 0 && envF < envFrames) {
    const rms = Math.sqrt(envSum / (4 * Math.max(1, envCount)));
    envArr[envF] = rms;
    if (rms > envPeak) envPeak = rms;
  }
  if (wantPeaks && barMax > 0 && barIdx < peaksBars) {
    peaks[barIdx] = barMax;
  }

  return {
    env: wantEnv ? finalizeEnvelope(envArr, envFrames, envPeak, envHop, opts.sr || SR) : null,
    peaks
  };
}

// @section master_limit | 母带直流阻断与无除法多项式软限幅器
/** Master DC block + smooth soft-knee limiter (zero harsh digital clipping!) */
export function masterLimit(L, R, ceiling = 0.93) {
  const n = Math.min(L.length, R.length);
  if (n === 0) return;
  if (HAS_WASM_AUDIO && n >= 64) {
    const peak = wasmMasterLimitDcScan(L, R, n);
    if (peak >= 0) {
      masterLimitPass2(L, R, n, peak, ceiling, null);
      return;
    }
  }
  let xL1 = 0, yL1 = 0, xR1 = 0, yR1 = 0;
  let peak = 0;
  for (let i = 0; i < n; i++) {
    let xL = L[i];
    if (xL * 0 !== 0) xL = 0;
    let xR = R[i];
    if (xR * 0 !== 0) xR = 0;
    const dL = xL - xL1 + 0.996 * yL1; xL1 = xL; yL1 = dL;
    const dR = xR - xR1 + 0.996 * yR1; xR1 = xR; yR1 = dR;
    L[i] = dL; R[i] = dR;
    const al = dL < 0 ? -dL : dL;
    const ar = dR < 0 ? -dR : dR;
    const a = al > ar ? al : ar;
    if (a > peak) peak = a;
  }
  masterLimitPass2(L, R, n, peak, ceiling, null);
}

// @section encode_stereo_wav_blob | 浏览器端 16-bit PCM WAV 编码
/** Encode stereo Float32Arrays to a downloadable 16-bit PCM WAV Blob */
export function encodeStereoWavBlob(L, R, sr = SR) {
  const n = Math.min(L.length, R.length);
  const safeSr = Number.isFinite(sr) && sr > 0 ? Math.round(sr) : SR;
  const dataBytes = n * 4;
  const buf = new ArrayBuffer(44 + dataBytes);
  const dv = new DataView(buf);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, "RIFF");
  dv.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 2, true);
  dv.setUint32(24, safeSr, true);
  dv.setUint32(28, safeSr * 4, true);
  dv.setUint16(32, 4, true);
  dv.setUint16(34, 16, true);
  writeStr(36, "data");
  dv.setUint32(40, dataBytes, true);

  if (IS_LE && HAS_WASM_AUDIO && n >= 64) {
    encodePcm16Stereo(L, R, new Int16Array(buf, 44, n * 2));
    return new Blob([buf], { type: "audio/wav" });
  }

  let off = 44;
  for (let i = 0; i < n; i++) {
    let sL = L[i];
    if (!(sL >= -1)) sL = sL < -1 ? -1 : 0; else if (sL > 1) sL = 1;
    let sR = R[i];
    if (!(sR >= -1)) sR = sR < -1 ? -1 : 0; else if (sR > 1) sR = 1;
    dv.setInt16(off, Math.round(sL < 0 ? sL * 32768 : sL * 32767), true);
    dv.setInt16(off + 2, Math.round(sR < 0 ? sR * 32768 : sR * 32767), true);
    off += 4;
  }
  return new Blob([buf], { type: "audio/wav" });
}
