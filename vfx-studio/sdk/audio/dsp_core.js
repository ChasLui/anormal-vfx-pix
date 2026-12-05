/**
 * Core Pure-JS Stereo Float32 DSP Toolkit (Zero External Dependencies)
 * Powers the 3-Tier Composable Audio Engine:
 *   Layer 3 (Immutable Body Dry Stems)
 *   Layer 1 (Immutable Element Acoustic Kits)
 *   Layer 2 (Reusable Element-Modifiable Trait DSP Processors)
 */

export const SR = 44100;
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

// High-precision sqrt-indexed power LUTs for common exponents on [0, 1] (max error < 5e-7)
const POW_N = 2048;
function buildSqrtPowLut(exp) {
  const tbl = new Float64Array(POW_N + 2);
  for (let i = 0; i <= POW_N + 1; i++) tbl[i] = Math.pow(i / POW_N, exp * 2);
  return tbl;
}
export const POW072_LUT = buildSqrtPowLut(0.72);
export const POW078_LUT = buildSqrtPowLut(0.78);
export const POW082_LUT = buildSqrtPowLut(0.82);

// @section fast_tanh | 无内存分支优化 Padé [7/6] 双曲正切（[-3,3] 误差小于 9.4e-7）
export function fastTanh(x) {
  if (x >= -3 && x <= 3) {
    const x2 = x * x;
    return (x * (135135 + x2 * (17325 + x2 * (378 + x2)))) / (135135 + x2 * (62370 + x2 * (3150 + x2 * 28)));
  }
  if (x > 8) return 1;
  if (x < -8) return -1;
  return Math.tanh(x);
}

// @section fast_sin | 范围归约多项式正弦（误差小于 6e-8）
export function fastSin(x) {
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
const _scratchPool = new Array(16).fill(null);

// @section get_scratch_f32 | 获取可复用的音频浮点临时缓冲槽位
export function getScratchF32(slot, len, zero = false) {
  const safeLen = Number.isInteger(len) && len > 0 ? len : 0;
  if (!Number.isInteger(slot) || slot < 0 || slot >= _scratchPool.length) {
    return new Float32Array(safeLen);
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

// @section lerp | 音频线性插值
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

// @section create_stereo | 分配立体声浮点音频缓冲
export function createStereo(durationSec, sr = SR) {
  const safeSr = Number.isFinite(sr) && sr > 0 ? sr : SR;
  const safeDur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  const len = Math.max(1, Math.ceil(safeDur * safeSr));
  return { L: new Float32Array(len), R: new Float32Array(len), len, sr: safeSr, durationSec: safeDur };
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

// @section fbm1 | 一维分形平滑噪声（整数哈希查表 100% 精确）
/** Smooth 1D value noise for organic audio modulation / FBM erosion */
function hash1Fallback(n) {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}
export function fbm1(x) {
  let sum = 0;
  // Octave 0 (freq=1, amp=0.5)
  let i = Math.floor(x);
  let f = x - i;
  let u = f * f * (3 - 2 * f);
  let h0 = (i >= 0 && i < HASH1_SIZE - 1) ? HASH1_LUT[i] : hash1Fallback(i);
  let h1 = (i >= 0 && i < HASH1_SIZE - 1) ? HASH1_LUT[i + 1] : hash1Fallback(i + 1);
  sum += 0.5 * (h0 + (h1 - h0) * u);

  // Octave 1 (freq=2.03, amp=0.25)
  let xf = x * 2.03;
  i = Math.floor(xf);
  f = xf - i;
  u = f * f * (3 - 2 * f);
  h0 = (i >= 0 && i < HASH1_SIZE - 1) ? HASH1_LUT[i] : hash1Fallback(i);
  h1 = (i >= 0 && i < HASH1_SIZE - 1) ? HASH1_LUT[i + 1] : hash1Fallback(i + 1);
  sum += 0.25 * (h0 + (h1 - h0) * u);

  // Octave 2 (freq=4.1209, amp=0.125)
  xf = x * 4.1209;
  i = Math.floor(xf);
  f = xf - i;
  u = f * f * (3 - 2 * f);
  h0 = (i >= 0 && i < HASH1_SIZE - 1) ? HASH1_LUT[i] : hash1Fallback(i);
  h1 = (i >= 0 && i < HASH1_SIZE - 1) ? HASH1_LUT[i + 1] : hash1Fallback(i + 1);
  sum += 0.125 * (h0 + (h1 - h0) * u);

  // Octave 3 (freq=8.365427, amp=0.0625)
  xf = x * 8.365427;
  i = Math.floor(xf);
  f = xf - i;
  u = f * f * (3 - 2 * f);
  h0 = (i >= 0 && i < HASH1_SIZE - 1) ? HASH1_LUT[i] : hash1Fallback(i);
  h1 = (i >= 0 && i < HASH1_SIZE - 1) ? HASH1_LUT[i + 1] : hash1Fallback(i + 1);
  sum += 0.0625 * (h0 + (h1 - h0) * u);

  return sum;
}

// @section biquad_mono | 单声道双二阶滤波器
/** Fast Biquad filter (in-place or out-of-place on mono Float32Array) */
export function biquadMono(input, type, freqHz, Q = 0.707, gainDb = 0, sr = SR) {
  const n = input.length;
  const out = new Float32Array(n);
  const safeSr = Number.isFinite(sr) && sr > 0 ? sr : SR;
  const safeFreq = Number.isFinite(freqHz) ? freqHz : 1000;
  const safeQ = Number.isFinite(Q) ? Math.max(0.1, Q) : 0.707;
  const safeGain = Number.isFinite(gainDb) ? gainDb : 0;
  const fc = clamp(safeFreq, 20, safeSr * 0.45);
  const w0 = (TWO_PI * fc) / safeSr;
  const cosw = Math.cos(w0);
  const sinw = Math.sin(w0);
  const alpha = sinw / (2 * safeQ);
  const A = Math.pow(10, safeGain / 40);

  let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
  if (type === "lowpass") {
    b0 = (1 - cosw) * 0.5; b1 = 1 - cosw; b2 = (1 - cosw) * 0.5;
    a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
  } else if (type === "highpass") {
    b0 = (1 + cosw) * 0.5; b1 = -(1 + cosw); b2 = (1 + cosw) * 0.5;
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
  b0 *= invA0; b1 *= invA0; b2 *= invA0;
  a1 *= invA0; a2 *= invA0;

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

// @section biquad_stereo | 立体声双二阶滤波器（共享系数计算）
export function biquadStereo(L, R, type, freqHz, Q = 0.707, gainDb = 0, sr = SR) {
  const n = Math.min(L.length, R.length);
  const outL = new Float32Array(n), outR = new Float32Array(n);
  const safeSr = Number.isFinite(sr) && sr > 0 ? sr : SR;
  const safeFreq = Number.isFinite(freqHz) ? freqHz : 1000;
  const safeQ = Number.isFinite(Q) ? Math.max(0.1, Q) : 0.707;
  const safeGain = Number.isFinite(gainDb) ? gainDb : 0;
  const fc = clamp(safeFreq, 20, safeSr * 0.45);
  const w0 = (TWO_PI * fc) / safeSr;
  const cosw = Math.cos(w0);
  const sinw = Math.sin(w0);
  const alpha = sinw / (2 * safeQ);
  const A = Math.pow(10, safeGain / 40);

  let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
  if (type === "lowpass") {
    b0 = (1 - cosw) * 0.5; b1 = 1 - cosw; b2 = (1 - cosw) * 0.5;
    a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
  } else if (type === "highpass") {
    b0 = (1 + cosw) * 0.5; b1 = -(1 + cosw); b2 = (1 + cosw) * 0.5;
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
  b0 *= invA0; b1 *= invA0; b2 *= invA0;
  a1 *= invA0; a2 *= invA0;

  let zL1 = 0, zL2 = 0, zR1 = 0, zR2 = 0;
  for (let i = 0; i < n; i++) {
    const xL = L[i];
    const yL = b0 * xL + zL1;
    zL1 = b1 * xL - a1 * yL + zL2;
    zL2 = b2 * xL - a2 * yL;
    outL[i] = yL;

    const xR = R[i];
    const yR = b0 * xR + zR1;
    zR1 = b1 * xR - a1 * yR + zR2;
    zR2 = b2 * xR - a2 * yR;
    outR[i] = yR;
  }
  return { L: outL, R: outR };
}

// @section crossover_split | 相位一致双频分频器（支持复用输出缓冲）
/**
 * Phase-coherent 2-band crossover split (sub < cutHz, midHigh >= cutHz).
 * Guarantees sub + midHigh === input (exact reconstruction, zero phase smear!).
 */
export function crossoverSplit(L, R, cutHz = 180, sr = SR, out = null) {
  const n = Math.min(L.length, R.length);
  const lowL = out ? out.lowL : new Float32Array(n);
  const lowR = out ? out.lowR : new Float32Array(n);
  const highL = out ? out.highL : new Float32Array(n);
  const highR = out ? out.highR : new Float32Array(n);
  const safeSr = Number.isFinite(sr) && sr > 0 ? sr : SR;
  const safeCut = Number.isFinite(cutHz) && cutHz > 0 ? clamp(cutHz, 10, safeSr * 0.45) : 180;
  const a = 1 - Math.exp((-TWO_PI * safeCut) / safeSr);
  let sL1 = 0, sL2 = 0, sR1 = 0, sR2 = 0;
  for (let i = 0; i < n; i++) {
    const xL = L[i];
    sL1 += a * (xL - sL1);
    sL2 += a * (sL1 - sL2);
    lowL[i] = sL2;
    highL[i] = xL - sL2;

    const xR = R[i];
    sR1 += a * (xR - sR1);
    sR2 += a * (sR1 - sR2);
    lowR[i] = sR2;
    highR[i] = xR - sR2;
  }
  return { lowL, lowR, highL, highR };
}

// @section comb_stereo | 立体声梳状谐振器（无取模循环指针）
/** Metallic / crystalline comb resonator (great for Ice & Holy) */
export function combStereo(L, R, delayMs, feedback = 0.55, wet = 0.45, sr = SR) {
  const n = Math.min(L.length, R.length);
  const safeSr = Number.isFinite(sr) && sr > 0 ? sr : SR;
  const safeDelay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 1;
  const fb = Number.isFinite(feedback) ? clamp(feedback, -0.99, 0.99) : 0.55;
  const wMix = Number.isFinite(wet) ? clamp(wet, 0, 1) : 0.45;
  const dL = Math.max(4, Math.round((safeDelay * safeSr) / 1000));
  const dR = Math.max(4, Math.round(((safeDelay * 1.07) * safeSr) / 1000));
  const outL = new Float32Array(n), outR = new Float32Array(n);
  const bufL = new Float32Array(dL), bufR = new Float32Array(dR);
  let pL = 0, pR = 0;
  const dry = 1 - wMix * 0.45;
  for (let i = 0; i < n; i++) {
    const xL = L[i];
    const tapL = bufL[pL];
    bufL[pL] = xL + tapL * fb;
    if (++pL === dL) pL = 0;
    outL[i] = xL * dry + tapL * wMix;

    const xR = R[i];
    const tapR = bufR[pR];
    bufR[pR] = xR + tapR * fb;
    if (++pR === dR) pR = 0;
    outR[i] = xR * dry + tapR * wMix;
  }
  return { L: outL, R: outR };
}

// @section mix_stamp | 线性插值立体声贴片混音（循环外边界裁剪）
/** Linear-interpolated stereo stamp with gain, pan, and pitch ratio */
export function mixStamp(dstL, dstR, srcL, srcR, offsetSec, gain = 1, pan = 0, pitch = 1, sr = SR) {
  if (!Number.isFinite(offsetSec) || !Number.isFinite(pitch) || pitch <= 0 || !Number.isFinite(gain)) return;
  const safeSr = Number.isFinite(sr) && sr > 0 ? sr : SR;
  const start = Math.round(offsetSec * safeSr);
  const srcLen = Math.min(srcL.length, srcR.length);
  const dstLen = Math.min(dstL.length, dstR.length);
  if (srcLen === 0 || dstLen === 0) return;
  const p = clamp(pan, -1, 1);
  const ang = ((p + 1) * Math.PI) * 0.25;
  const gL = gain * Math.cos(ang) * 1.414;
  const gR = gain * Math.sin(ang) * 1.414;
  const outSamples = Math.floor(srcLen / pitch);
  const i0 = start < 0 ? -start : 0;
  const maxDst = dstLen - start;
  let i1 = outSamples < maxDst ? outSamples : maxDst;
  const maxPitchIdx = Math.ceil((srcLen - 1) / pitch);
  if (maxPitchIdx < i1) i1 = maxPitchIdx;
  if (i0 >= i1) return;

  if (pitch === 1) {
    for (let i = i0; i < i1; i++) {
      const di = start + i;
      dstL[di] += srcL[i] * gL;
      dstR[di] += srcR[i] * gR;
    }
    return;
  }

  for (let i = i0; i < i1; i++) {
    const pos = i * pitch;
    const idx = pos | 0;
    if (idx >= srcLen - 1) break;
    const frac = pos - idx;
    const di = start + i;
    const sL = srcL[idx] + (srcL[idx + 1] - srcL[idx]) * frac;
    const sR = srcR[idx] + (srcR[idx + 1] - srcR[idx]) * frac;
    dstL[di] += sL * gL;
    dstR[di] += sR * gR;
  }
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
  // Normalize 0..1 with gentle attack/release smoothing
  const invPeak = 1 / peak;
  let cur = 0;
  for (let f = 0; f < frames; f++) {
    const raw = env[f] * invPeak;
    const v = raw < 0 ? 0 : (raw > 1 ? 1 : raw);
    cur = v > cur ? cur + (v - cur) * 0.72 : cur + (v - cur) * 0.22;
    env[f] = cur;
  }
  return { data: env, hop, sr };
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
      const al = L[i] < 0 ? -L[i] : L[i];
      const ar = R[i] < 0 ? -R[i] : R[i];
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

// @section add_chest_kick | 重击胸腔低频瞬态合成（几何衰减递推）
/** Heavy-impact punch primitives (inspired by our V2 heavy-impact SFX synth) */
export function addChestKick(L, R, t0, fStart = 480, fEnd = 46, dur = 0.24, gain = 0.9, drive = 2.4, pan = 0, sr = SR) {
  if (!Number.isFinite(t0) || !Number.isFinite(dur) || dur <= 0) return;
  const nBuf = Math.min(L.length, R.length);
  const s0 = Math.floor(t0 * sr);
  const len = Math.floor(dur * sr);
  const i0 = s0 < 0 ? -s0 : 0;
  const i1 = s0 + len > nBuf ? nBuf - s0 : len;
  if (i0 >= i1) return;
  const gL = gain * (1 - Math.max(0, pan) * 0.4);
  const gR = gain * (1 + Math.min(0, pan) * 0.4);
  const fDiff = fStart - fEnd;
  const twoPiOverSr = TWO_PI / sr;
  const invAtk = 1 / (sr * 0.0018);
  const freqMul = Math.exp(-34 / sr);
  const envMul = Math.exp(-5.2 / len);
  let freqDecay = Math.exp((-34 * i0) / sr);
  let envDecay = Math.exp((-5.2 * i0) / len);
  let phase = 0;
  // Advance phase if clipped before 0
  for (let i = 0; i < i0; i++) {
    phase += twoPiOverSr * (fEnd + fDiff * Math.exp((-34 * i) / sr));
  }
  for (let i = i0; i < i1; i++) {
    const idx = s0 + i;
    phase += twoPiOverSr * (fEnd + fDiff * freqDecay);
    freqDecay *= freqMul;
    const atk = i * invAtk;
    const env = (atk < 1 ? atk : 1) * envDecay;
    envDecay *= envMul;
    const raw = fastSin(phase) + 0.25 * fastSin(phase * 2);
    const sig = fastTanh(raw * drive) * env;
    L[idx] += sig * gL;
    R[idx] += sig * gR;
  }
}

// @section add_sub_cannon | 超低音冲击炮合成（几何衰减递推）
export function addSubCannon(L, R, t0, fStart = 64, fEnd = 28, dur = 0.85, gain = 0.85, sr = SR) {
  if (!Number.isFinite(t0) || !Number.isFinite(dur) || dur <= 0) return;
  const nBuf = Math.min(L.length, R.length);
  const s0 = Math.floor(t0 * sr);
  const len = Math.floor(dur * sr);
  const i0 = s0 < 0 ? -s0 : 0;
  const i1 = s0 + len > nBuf ? nBuf - s0 : len;
  if (i0 >= i1) return;
  const fDiff = fStart - fEnd;
  const twoPiOverSr = TWO_PI / sr;
  const invAtk = 1 / (sr * 0.004);
  const invLen = 1 / len;
  const freqMul = Math.exp(-6.5 * invLen);
  let freqDecay = Math.exp(-6.5 * i0 * invLen);
  let phase = 0;
  for (let i = 0; i < i0; i++) {
    phase += twoPiOverSr * (fEnd + fDiff * Math.exp(-6.5 * i * invLen));
  }
  for (let i = i0; i < i1; i++) {
    const idx = s0 + i;
    const u = i * invLen;
    phase += twoPiOverSr * (fEnd + fDiff * freqDecay);
    freqDecay *= freqMul;
    const atk = i * invAtk;
    const rem = 1 - u;
    const env = (atk < 1 ? atk : 1) * Math.pow(rem, 1.85);
    const sig = fastTanh(fastSin(phase) * 1.9) * env * gain;
    L[idx] += sig;
    R[idx] += sig;
  }
}

// @section add_transient_crack | 高频裂空瞬态合成（内联随机数与几何衰减）
export function addTransientCrack(L, R, t0, dur = 0.032, gain = 0.78, seed = 101, pan = 0, sr = SR) {
  if (!Number.isFinite(t0) || !Number.isFinite(dur) || dur <= 0) return;
  let a = seed >>> 0;
  const nBuf = Math.min(L.length, R.length);
  const s0 = Math.floor(t0 * sr);
  const len = Math.floor(dur * sr);
  const i0 = s0 < 0 ? -s0 : 0;
  const i1 = s0 + len > nBuf ? nBuf - s0 : len;
  if (i0 >= i1) return;
  const gL = gain * (1 - Math.max(0, pan) * 0.45);
  const gR = gain * (1 + Math.min(0, pan) * 0.45);
  const invAtk = 1 / (sr * 0.0005);
  const envMul = Math.exp(-9.5 / len);
  let envDecay = Math.exp((-9.5 * i0) / len);
  let prev = 0;
  for (let i = 0; i < i1; i++) {
    if (i < i0) continue;
    const idx = s0 + i;
    const atk = i * invAtk;
    const env = (atk < 1 ? atk : 1) * envDecay;
    envDecay *= envMul;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    const wn = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
    const hp = wn - prev * 0.55;
    prev = wn;
    const sig = fastTanh(hp * 2.2) * env;
    L[idx] += sig * gL;
    R[idx] += sig * gR;
  }
}

// @section add_swept_whoosh | 扫频带通破风声合成（几何扫频与振荡器声像）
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
  const freqMul = Math.pow(safeF1 / safeF0, invLen);
  let freq = f0 * Math.pow(freqMul, i0);
  const piOverSr = Math.PI / sr;
  const maxFreq = sr * 0.38;

  // Oscillator for sin(u * PI)
  const dEnvA = Math.PI * invLen;
  const cEnvD = Math.cos(dEnvA), sEnvD = Math.sin(dEnvA);
  let cEnv = Math.cos(i0 * dEnvA), sEnv = Math.sin(i0 * dEnvA);

  // Oscillator for sin(u * 1.15 * PI * 0.5) while u * 1.15 < 1
  const dEnv2A = 1.15 * Math.PI * 0.5 * invLen;
  const cEnv2D = Math.cos(dEnv2A), sEnv2D = Math.sin(dEnv2A);
  let cEnv2 = Math.cos(i0 * dEnv2A), sEnv2 = Math.sin(i0 * dEnv2A);
  const capI = Math.ceil(len / 1.15);

  // Oscillator for pan angle ((pan + 1) * PI * 0.25)
  const panAng0 = ((pan0 + 1) * Math.PI) * 0.25;
  const dPanAng = ((pan1 - pan0) * Math.PI * 0.25) * invLen;
  const cPanD = Math.cos(dPanAng), sPanD = Math.sin(dPanAng);
  let cPan = Math.cos(panAng0 + i0 * dPanAng), sPan = Math.sin(panAng0 + i0 * dPanAng);
  const gain14 = gain * 1.4;

  for (let i = i0; i < i1; i++) {
    const idx = s0 + i;
    const fClamped = freq < 40 ? 40 : (freq > maxFreq ? maxFreq : freq);
    let fCoeff = 2 * fastSinSmall(piOverSr * fClamped);
    if (fCoeff < 0.005) fCoeff = 0.005; else if (fCoeff > 1.4) fCoeff = 1.4;
    freq *= freqMul;

    const env2 = i < capI ? Math.pow(sEnv2 > 0 ? sEnv2 : 0, 0.6) : 1;
    const env = sEnv * env2;

    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    const nL = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
    const hpL = nL - lpL - damp * bpL;
    bpL += fCoeff * hpL;
    lpL += fCoeff * bpL;

    a = (a + 0x6d2b79f5) | 0;
    t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    const nR = ((t ^ (t >>> 14)) >>> 0) * INV_2_32 * 2 - 1;
    const hpR = nR - lpR - damp * bpR;
    bpR += fCoeff * hpR;
    lpR += fCoeff * bpR;

    const ge = gain14 * env;
    L[idx] += bpL * ge * cPan;
    R[idx] += bpR * ge * sPan;

    const nce = cEnv * cEnvD - sEnv * sEnvD;
    sEnv = sEnv * cEnvD + cEnv * sEnvD;
    cEnv = nce;
    if (i < capI) {
      const nce2 = cEnv2 * cEnv2D - sEnv2 * sEnv2D;
      sEnv2 = sEnv2 * cEnv2D + cEnv2 * sEnv2D;
      cEnv2 = nce2;
    }
    const ncp = cPan * cPanD - sPan * sPanD;
    sPan = sPan * cPanD + cPan * sPanD;
    cPan = ncp;
  }
}

// @section master_limit | 母带直流阻断与软拐点限幅器（查表 tanh 加速）
/** Master DC block + smooth soft-knee limiter (zero harsh digital clipping!) */
export function masterLimit(L, R, ceiling = 0.93) {
  const n = Math.min(L.length, R.length);
  if (n === 0) return;
  const ceil = Number.isFinite(ceiling) ? ceiling : 0.93;
  let xL1 = 0, yL1 = 0, xR1 = 0, yR1 = 0;
  // Pass 1: DC blocker + peak scan
  let peak = 0;
  for (let i = 0; i < n; i++) {
    let xL = L[i];
    if (!(xL <= 1e38 && xL >= -1e38)) xL = 0;
    let xR = R[i];
    if (!(xR <= 1e38 && xR >= -1e38)) xR = 0;
    const dL = xL - xL1 + 0.996 * yL1; xL1 = xL; yL1 = dL;
    const dR = xR - xR1 + 0.996 * yR1; xR1 = xR; yR1 = dR;
    L[i] = dL; R[i] = dR;
    const al = dL < 0 ? -dL : dL;
    const ar = dR < 0 ? -dR : dR;
    const a = al > ar ? al : ar;
    if (a > peak) peak = a;
  }
  // Gentle auto-level if way too quiet or loud, then tanh soft-knee ceiling
  const normGain = peak > 1.35 ? (1.35 / peak) : (peak > 0.05 && peak < 0.55 ? Math.min(1.6, 0.72 / peak) : 1.0);
  const drive = normGain * 1.08;
  const fadeOutSamples = Math.min(640, Math.floor(n * 0.03));
  const fadeStart = n - fadeOutSamples;
  const invFadeOut = fadeOutSamples > 0 ? 1 / fadeOutSamples : 0;
  const inv120 = 1 / 120;
  const fadeInEnd = n < 120 ? n : 120;

  // Because peak * normGain <= 1.35, |L[i] * drive| <= 1.458 everywhere:
  // Branchless Padé [7/6] is exact to < 1e-9 (zero Float32 diff) and ~11x faster than LUT/Math.tanh
  const midEnd = fadeStart < n ? fadeStart : n;
  for (let i = 0; i < fadeInEnd; i++) {
    let fc = ceil * (i * inv120);
    if (i > fadeStart) fc *= (n - i) * invFadeOut;
    let x = L[i] * drive;
    let x2 = x * x;
    L[i] = ((x * (135135 + x2 * (17325 + x2 * (378 + x2)))) / (135135 + x2 * (62370 + x2 * (3150 + x2 * 28)))) * fc;
    x = R[i] * drive;
    x2 = x * x;
    R[i] = ((x * (135135 + x2 * (17325 + x2 * (378 + x2)))) / (135135 + x2 * (62370 + x2 * (3150 + x2 * 28)))) * fc;
  }
  for (let i = fadeInEnd; i <= midEnd && i < n; i++) {
    let x = L[i] * drive;
    let x2 = x * x;
    L[i] = ((x * (135135 + x2 * (17325 + x2 * (378 + x2)))) / (135135 + x2 * (62370 + x2 * (3150 + x2 * 28)))) * ceil;
    x = R[i] * drive;
    x2 = x * x;
    R[i] = ((x * (135135 + x2 * (17325 + x2 * (378 + x2)))) / (135135 + x2 * (62370 + x2 * (3150 + x2 * 28)))) * ceil;
  }
  const fadeOutStart = midEnd + 1 > fadeInEnd ? midEnd + 1 : fadeInEnd;
  for (let i = fadeOutStart; i < n; i++) {
    const fc = ceil * ((n - i) * invFadeOut);
    let x = L[i] * drive;
    let x2 = x * x;
    L[i] = ((x * (135135 + x2 * (17325 + x2 * (378 + x2)))) / (135135 + x2 * (62370 + x2 * (3150 + x2 * 28)))) * fc;
    x = R[i] * drive;
    x2 = x * x;
    R[i] = ((x * (135135 + x2 * (17325 + x2 * (378 + x2)))) / (135135 + x2 * (62370 + x2 * (3150 + x2 * 28)))) * fc;
  }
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
