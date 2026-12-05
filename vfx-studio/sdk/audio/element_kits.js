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
  POW078_LUT,
  biquadStereo,
  clamp,
  combStereo,
  createStereo,
  fastSin,
  fastSinSmall,
  fastTanh,
  fbm1,
  lerp,
  lutPowFromSqrt,
  masterLimit,
  mixStamp,
  mulberry32,
  sampleEnvelope
} from "./dsp_core.js";

const TWO_PI = Math.PI * 2;
const kitCache = new Map();

/** Make any buffer seamlessly loopable via 120ms overlap crossfade */
function makeSeamlessLoop(L, R, fadeSamples = 5200) {
  const n = L.length;
  const outLen = n - fadeSamples;
  const oL = new Float32Array(outLen), oR = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    oL[i] = L[i];
    oR[i] = R[i];
  }
  for (let i = 0; i < fadeSamples; i++) {
    const u = i / fadeSamples;
    const wA = Math.sin(u * Math.PI * 0.5);
    const wB = Math.cos(u * Math.PI * 0.5);
    oL[i] = oL[i] * wA + L[outLen + i] * wB;
    oR[i] = oR[i] * wA + R[outLen + i] * wB;
  }
  return { L: oL, R: oR };
}

/** Synthesize the 6 standalone Element Kits ONCE (zero body coupling!) */
const KIT_BUILDERS = {
  // =========================================================================
  // 🔥 FIRE — Warm roaring flame bed + dense ember crackles + warm overdrive
  // =========================================================================
  fire() {
    const rng = mulberry32(1001);
    const raw = createStereo(2.0);
    // Warm billowing flame bed (brown-shaped thermal air, zero raw white-noise hiss)
    let brL = 0, brR = 0;
    for (let i = 0; i < raw.len; i++) {
      const t = i / SR;
      const billow = 0.52 + 0.48 * fbm1(t * 6.2);
      const wnL = rng() * 2 - 1, wnR = rng() * 2 - 1;
      brL = brL * 0.945 + wnL * 0.14;
      brR = brR * 0.945 + wnR * 0.14;
      raw.L[i] = brL * 2.4 * billow;
      raw.R[i] = brR * 2.4 * billow;
    }
    // High-pass >320Hz so fire bed never muddies Body sub-bass, warm low-pass at 2600Hz
    let f = biquadStereo(raw.L, raw.R, "highpass", 320, 0.7);
    f = biquadStereo(f.L, f.R, "lowpass", 2600, 0.75);
    // Add crisp bandpass charcoal crackle pops (realistic wood-fire snaps, not static bursts)
    for (let p = 0; p < 54; p++) {
      const pos = Math.floor(rng() * (raw.len - 320));
      const amp = lerp(0.28, 0.78, rng());
      const pan = rng() * 2 - 1;
      const dur = 35 + Math.floor(rng() * 85);
      const popHz = lerp(1600, 3800, rng());
      for (let k = 0; k < dur; k++) {
        const env = Math.exp(-k / (dur * 0.18));
        const cr = (Math.sin(TWO_PI * popHz * k / SR) * 0.55 + (rng() * 2 - 1) * 0.45) * env * amp;
        f.L[pos + k] += cr * (pan < 0 ? 1 : 0.4);
        f.R[pos + k] += cr * (pan > 0 ? 1 : 0.4);
      }
    }
    const loop = makeSeamlessLoop(f.L, f.R);

    // 3 Combustion Flare + Ember Burst one-shots (0.30s)
    const hits = [0, 1, 2].map(v => {
      const h = createStereo(0.32);
      const hr = mulberry32(1100 + v * 37);
      for (let i = 0; i < h.len; i++) {
        const u = i / h.len;
        const flare = Math.min(1, i / (SR * 0.008)) * Math.exp(-u * 4.5);
        const pop = hr() < 0.012 * (1 - u) ? (hr() * 2 - 1) * 2.8 : 0;
        h.L[i] = ((hr() * 2 - 1) * 0.8 + pop) * flare;
        h.R[i] = ((hr() * 2 - 1) * 0.8 + pop) * flare;
      }
      const hf = biquadStereo(h.L, h.R, "bandpass", 950 + v * 180, 0.85);
      for (let i = 0; i < h.len; i++) {
        h.L[i] = Math.tanh((hf.L[i] * 2.4 + h.L[i] * 0.38));
        h.R[i] = Math.tanh((hf.R[i] * 2.4 + h.R[i] * 0.38));
      }
      return h;
    });

    return {
      id: "fire",
      audioTag: "炽焰过载 + 火星爆裂",
      pitchDrift: 1.03, // Rising flame heat
      loopL: loop.L,
      loopR: loop.R,
      hits,
      colorAudio(L, R, intensity = 1.0) {
        // Warm low-mid flame saturation + smoky high-mid sizzle
        const n = L.length;
        const warm = biquadStereo(L, R, "peaking", 420, 0.9, 5.5 * intensity);
        const wL = warm.L, wR = warm.R;
        const outL = new Float32Array(n), outR = new Float32Array(n);
        const drive = 1 + 2.6 * intensity;
        const bias = 0.06 * intensity;
        const biasTanh = Math.tanh(bias * drive);
        const mix = clamp(intensity * 0.85);
        const oneMinusMix = 1 - mix;
        const wetScale = 0.82 * mix;
        for (let i = 0; i < n; i++) {
          const sL = fastTanh((wL[i] + bias) * drive) - biasTanh;
          const sR = fastTanh((wR[i] + bias) * drive) - biasTanh;
          outL[i] = L[i] * oneMinusMix + sL * wetScale;
          outR[i] = R[i] * oneMinusMix + sR * wetScale;
        }
        return { L: outL, R: outR };
      }
    };
  },

  // =========================================================================
  // ❄️ ICE — Crystalline frost wind + glass shatter hits + metallic comb filter
  // =========================================================================
  ice() {
    const rng = mulberry32(2002);
    const raw = createStereo(2.0);
    // Delicate frost-air shimmer (gentle filtered breeze + sparkling crystalline overtones)
    let brL = 0, brR = 0;
    for (let i = 0; i < raw.len; i++) {
      const t = i / SR;
      const shimmer = 0.52 + 0.48 * Math.sin(TWO_PI * 2.1 * t + fbm1(t * 3.5) * 2.5);
      brL = brL * 0.88 + (rng() * 2 - 1) * 0.24;
      brR = brR * 0.88 + (rng() * 2 - 1) * 0.24;
      raw.L[i] = brL * shimmer * 0.42;
      raw.R[i] = brR * shimmer * 0.42;
    }
    let f = biquadStereo(raw.L, raw.R, "bandpass", 3100, 1.8);
    // Add twinkling frozen glass micro-chimes (damped oscillators — zero Math.sin/exp in inner loop)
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
        f.L[pos + k] += s * gL;
        f.R[pos + k] += s * gR;
        let nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
        nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
      }
      for (let k = atkEnd; k < dur; k++) {
        const s = m1 + m2;
        f.L[pos + k] += s * gL;
        f.R[pos + k] += s * gR;
        let nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
        nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
      }
    }
    const loop = makeSeamlessLoop(f.L, f.R);

    // 3 Razor-crisp Ice / Glass Shatter Crunch one-shots
    const hits = [0, 1, 2].map(v => {
      const h = createStereo(0.32);
      const hr = mulberry32(2200 + v * 53);
      const nDecMul = Math.exp(-1 / 45);
      // Sharp shard burst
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
          h.L[delay + k] += sig * gL;
          h.R[delay + k] += sig * gR;
          eTot *= dStep;
          nEnv *= nDecMul;
          let nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
          nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
        }
      }
      const hp = biquadStereo(h.L, h.R, "highpass", 1400, 0.8);
      return { L: hp.L, R: hp.R, len: h.len, sr: SR };
    });

    return {
      id: "ice",
      audioTag: "晶体梳状共振 + 碎冰脆裂",
      pitchDrift: 1.07, // Brittle tight frozen pitch
      loopL: loop.L,
      loopR: loop.R,
      hits,
      colorAudio(L, R, intensity = 1.0) {
        // Crystalline comb resonance + high-shelf glassy bite
        const c1 = combStereo(L, R, 3.6, 0.62 * intensity, 0.58 * intensity);
        const c2 = combStereo(c1.L, c1.R, 6.3, 0.48 * intensity, 0.42 * intensity);
        return biquadStereo(c2.L, c2.R, "highshelf", 3400, 0.8, 7.5 * intensity);
      }
    };
  },

  // =========================================================================
  // ⚡ THUNDER — High-voltage plasma arc hum + sharp lightning whip cracks
  // =========================================================================
  thunder() {
    const rng = mulberry32(3003);
    const raw = createStereo(2.0);
    // 100Hz/150Hz erratic high-voltage arc buzz + crisp static zaps (oscillators + fastTanh)
    const w120 = (TWO_PI * 120) / SR, c1D = Math.cos(w120), s1D = Math.sin(w120);
    const w240 = (TWO_PI * 240) / SR, c2D = Math.cos(w240), s2D = Math.sin(w240);
    const w660 = (TWO_PI * 660) / SR, c3D = Math.cos(w660), s3D = Math.sin(w660);
    let c1 = 1, s1 = 0, c2 = 1, s2 = 0, c3 = 1, s3 = 0;
    const invSr = 1 / SR;
    for (let i = 0; i < raw.len; i++) {
      const gate = fbm1((i * invSr) * 28) > 0.36 ? 1 : 0.18;
      const buzz = fastTanh((s1 + 0.6 * s2 + 0.5 * s3) * 3.2);
      const staticL = (rng() * 2 - 1) * 0.65;
      const staticR = (rng() * 2 - 1) * 0.65;
      raw.L[i] = (buzz * 0.35 + staticL) * gate;
      raw.R[i] = (buzz * 0.35 + staticR) * gate;
      let n = c1 * c1D - s1 * s1D; s1 = s1 * c1D + c1 * s1D; c1 = n;
      n = c2 * c2D - s2 * s2D; s2 = s2 * c2D + c2 * s2D; c2 = n;
      n = c3 * c3D - s3 * s3D; s3 = s3 * c3D + c3 * s3D; c3 = n;
    }
    let f = biquadStereo(raw.L, raw.R, "bandpass", 2600, 1.15);
    // Random ultra-sharp lightning arc snaps
    for (let z = 0; z < 32; z++) {
      const pos = Math.floor(rng() * (raw.len - 600));
      const pan = rng() * 2 - 1;
      for (let k = 0; k < 280; k++) {
        const env = Math.exp(-k / 42);
        const s = Math.tanh((rng() * 2 - 1) * 3.5) * env * 0.95;
        f.L[pos + k] += s * (pan < 0 ? 1 : 0.35);
        f.R[pos + k] += s * (pan > 0 ? 1 : 0.35);
      }
    }
    const loop = makeSeamlessLoop(f.L, f.R);

    // 3 Piercing Lightning Whip Snap + Arc Tail one-shots
    const hits = [0, 1, 2].map(v => {
      const h = createStereo(0.30);
      const hr = mulberry32(3300 + v * 61);
      for (let i = 0; i < h.len; i++) {
        const t = i / SR;
        const u = i / h.len;
        const crack = Math.exp(-t * 85) * 1.4;
        const arc = Math.exp(-t * 14) * (0.5 + 0.5 * Math.sign(Math.sin(TWO_PI * (95 + v * 15) * t)));
        const z = Math.tanh(((hr() * 2 - 1) * (crack + arc * 0.65) + Math.sin(TWO_PI * (2400 * Math.exp(-u * 3)) * t) * 0.45 * crack) * 2.5);
        h.L[i] = z;
        h.R[i] = z * (v % 2 === 0 ? 0.92 : 1.0);
      }
      return biquadStereo(h.L, h.R, "highpass", 650, 0.75);
    });

    return {
      id: "thunder",
      audioTag: "高压斩波电弧 + 雷鞭脆击",
      pitchDrift: 1.04,
      loopL: loop.L,
      loopR: loop.R,
      hits,
      colorAudio(L, R, intensity = 1.0) {
        // Hard electrical edge + rapid jagged AM chopper (65Hz arc stutter)
        const n = L.length;
        const bite = biquadStereo(L, R, "peaking", 3100, 1.3, 6.5 * intensity);
        const bL = bite.L, bR = bite.R;
        const outL = new Float32Array(n), outR = new Float32Array(n);
        const drv = 1 + 2.4 * intensity;
        const mix = clamp(intensity * 0.82);
        const oneMinusMix = 1 - mix;
        const amDepth = 0.36 * intensity;
        const invSr = 1 / SR;
        const w72 = (TWO_PI * 72) * invSr;
        let amNoise5 = 2.5;
        for (let i = 0; i < n; i++) {
          if ((i & 15) === 0) amNoise5 = fbm1((i * invSr) * 24) * 5;
          const am = 1 - amDepth * (0.5 + 0.5 * fastSin(w72 * i + amNoise5));
          let cL = bL[i] * drv;
          cL = (cL < -0.82 ? -0.82 : (cL > 0.82 ? 0.82 : cL)) * am;
          let cR = bR[i] * drv;
          cR = (cR < -0.82 ? -0.82 : (cR > 0.82 ? 0.82 : cR)) * am;
          outL[i] = L[i] * oneMinusMix + cL * mix;
          outR[i] = R[i] * oneMinusMix + cR * mix;
        }
        return { L: outL, R: outR };
      }
    };
  },

  // =========================================================================
  // ☠️ VENOM — Bubbling corrosive acid sizzle + wet resonant squelch phaser
  // =========================================================================
  venom() {
    const rng = mulberry32(4004);
    const raw = createStereo(2.0);
    // Corrosive fizz hiss
    for (let i = 0; i < raw.len; i++) {
      raw.L[i] = (rng() * 2 - 1) * 0.32;
      raw.R[i] = (rng() * 2 - 1) * 0.32;
    }
    let f = biquadStereo(raw.L, raw.R, "bandpass", 4200, 1.4);
    // Wet popping acid bubbles! (classic upward resonant sine blip 260 -> 1100Hz!)
    for (let b = 0; b < 58; b++) {
      const pos = Math.floor(rng() * (raw.len - 2200));
      const f0 = lerp(240, 620, rng());
      const f1 = f0 * lerp(2.1, 3.4, rng());
      const dur = Math.floor(lerp(0.018, 0.048, rng()) * SR);
      const pan = rng() * 2 - 1;
      let ph = 0;
      for (let k = 0; k < dur; k++) {
        const u = k / dur;
        const hz = f0 * Math.pow(f1 / f0, u * u);
        ph += (TWO_PI * hz) / SR;
        const env = Math.sin(u * Math.PI) * 0.52;
        const s = Math.sin(ph) * env;
        f.L[pos + k] += s * (1 - Math.max(0, pan) * 0.5);
        f.R[pos + k] += s * (1 + Math.min(0, pan) * 0.5);
      }
    }
    const loop = makeSeamlessLoop(f.L, f.R);

    // 3 Wet Acid Splash + Corrosive Sizzle one-shots
    const hits = [0, 1, 2].map(v => {
      const h = createStereo(0.32);
      const hr = mulberry32(4400 + v * 71);
      // Resonant squelch sweep downward then sizzling bubbles
      let lp = 0, bp = 0;
      for (let i = 0; i < h.len; i++) {
        const u = i / h.len;
        const freq = lerp(1900, 420, Math.pow(u, 0.55));
        const fc = clamp(2 * Math.sin(Math.PI * freq / SR), 0.02, 1.2);
        const wn = hr() * 2 - 1;
        const hp = wn - lp - 0.28 * bp;
        bp += fc * hp; lp += fc * bp;
        const env = Math.min(1, i / 120) * Math.exp(-u * 3.8);
        h.L[i] = bp * env * 1.45;
        h.R[i] = bp * env * 1.35;
      }
      for (let bb = 0; bb < 5; bb++) {
        const off = Math.floor(hr() * 0.14 * SR);
        const bf = lerp(340, 740, hr());
        let ph = 0;
        for (let k = 0; k < 1400 && off + k < h.len; k++) {
          const u = k / 1400;
          ph += (TWO_PI * bf * (1 + u * 2.1)) / SR;
          const s = Math.sin(ph) * Math.sin(u * Math.PI) * 0.45;
          h.L[off + k] += s;
          h.R[off + k] += s;
        }
      }
      return h;
    });

    return {
      id: "venom",
      audioTag: "酸腐共鸣移相 + 冒泡嘶蚀",
      pitchDrift: 0.91, // Heavy viscous downward drip!
      loopL: loop.L,
      loopR: loop.R,
      hits,
      colorAudio(L, R, intensity = 1.0) {
        // Wet LFO sweeping resonant bandpass squelch!
        const n = L.length;
        const outL = new Float32Array(n), outR = new Float32Array(n);
        let lpL = 0, bpL = 0, lpR = 0, bpR = 0;
        const mix = clamp(intensity * 0.85);
        const oneMinusMix = 1 - mix;
        const piOverSr = Math.PI / SR;
        const wLfo = (TWO_PI * 7.5) / SR;
        const cD = Math.cos(wLfo), sD = Math.sin(wLfo);
        let cLfo = 1, sLfo = 0;
        for (let i = 0; i < n; i++) {
          const lfo = 0.5 + 0.5 * sLfo;
          const nc = cLfo * cD - sLfo * sD;
          sLfo = sLfo * cD + cLfo * sD;
          cLfo = nc;
          const freq = 420 + 1730 * lfo;
          let fc = 2 * fastSinSmall(piOverSr * freq);
          if (fc < 0.02) fc = 0.02; else if (fc > 1.2) fc = 1.2;
          const xL = L[i], xR = R[i];
          const hpL = xL - lpL - 0.34 * bpL; bpL += fc * hpL; lpL += fc * bpL;
          const hpR = xR - lpR - 0.34 * bpR; bpR += fc * hpR; lpR += fc * bpR;
          outL[i] = xL * oneMinusMix + (bpL * 1.35 + xL * 0.32) * mix;
          outR[i] = xR * oneMinusMix + (bpR * 1.35 + xR * 0.32) * mix;
        }
        return { L: outL, R: outR };
      }
    };
  },

  // =========================================================================
  // 🌌 VOID — Eerie abyssal ring-mod shimmer + downward spatial gulp
  // =========================================================================
  void() {
    const rng = mulberry32(5005);
    const raw = createStereo(2.0);
    // Dark phase-sweeping abyssal shimmer + eerie hollow whale harmonics
    for (let i = 0; i < raw.len; i++) {
      const t = i / SR;
      const mod = Math.sin(TWO_PI * 64 * t + 2.5 * Math.sin(TWO_PI * 1.8 * t));
      const airy = (rng() * 2 - 1) * 0.25 * (0.6 + 0.4 * Math.sin(TWO_PI * 3.1 * t));
      const hollow = Math.sin(TWO_PI * 212 * t) * Math.sin(TWO_PI * 77 * t) * 0.55;
      raw.L[i] = (hollow + mod * 0.22 + airy);
      raw.R[i] = (hollow * Math.cos(TWO_PI * 1.2 * t) - mod * 0.22 + airy);
    }
    const f = biquadStereo(raw.L, raw.R, "bandpass", 560, 1.2);
    const loop = makeSeamlessLoop(f.L, f.R);

    // 3 Abyssal Spatial Implosion Gulp one-shots
    const hits = [0, 1, 2].map(v => {
      const h = createStereo(0.34);
      let ph = 0;
      for (let i = 0; i < h.len; i++) {
        const t = i / SR;
        const u = i / h.len;
        // Reverse-swell into sudden downward pitch warp!
        const freq = lerp(740 + v * 90, 95, Math.pow(u, 0.65));
        ph += (TWO_PI * freq) / SR;
        const ring = Math.sin(TWO_PI * 82 * t);
        const env = Math.pow(Math.sin(u * Math.PI), 0.7) * Math.exp(-u * 2.2);
        const s = Math.tanh((Math.sin(ph) * (0.5 + 0.5 * ring) + 0.35 * Math.sin(ph * 0.5)) * 1.8) * env;
        h.L[i] = s;
        h.R[i] = s * Math.cos(u * Math.PI * 0.7);
      }
      return h;
    });

    return {
      id: "void",
      audioTag: "深渊环形调制 + 降调扭曲",
      pitchDrift: 0.79, // Heavy abyssal drop!
      loopL: loop.L,
      loopR: loop.R,
      hits,
      colorAudio(L, R, intensity = 1.0) {
        // Eerie ring modulation + hollow mid-scoop + downward ghost octave
        const n = Math.min(L.length, R.length);
        const outL = new Float32Array(n), outR = new Float32Array(n);
        const mix = clamp(intensity * 0.85);
        const oneMinusMix = 1 - mix;
        const invSr = 1 / SR;
        const twoPiOverSr = TWO_PI * invSr;
        const wLfo = (TWO_PI * 2.1) * invSr;
        const cD = Math.cos(wLfo), sD = Math.sin(wLfo);
        let cLfo = 1, sLfo = 0;
        const maxIdx = n - 1;
        for (let i = 0; i < n; i++) {
          const ti = i * twoPiOverSr;
          const rmL = fastSin((76 + 18 * sLfo) * ti);
          const rmR = fastSin((81 + 18 * cLfo) * ti);
          const nc = cLfo * cD - sLfo * sD;
          sLfo = sLfo * cD + cLfo * sD;
          cLfo = nc;
          let downIdx = (i * 0.78) | 0;
          if (downIdx > maxIdx) downIdx = maxIdx;
          const xL = L[i], xR = R[i];
          const vL = xL * (0.45 + 0.65 * rmL) + L[downIdx] * 0.45;
          const vR = xR * (0.45 + 0.65 * rmR) + R[downIdx] * 0.45;
          outL[i] = xL * oneMinusMix + vL * mix;
          outR[i] = xR * oneMinusMix + vR * mix;
        }
        return biquadStereo(outL, outR, "peaking", 680, 1.1, -4.5 * intensity);
      }
    };
  },

  // =========================================================================
  // ✨ HOLY — Radiant angelic fifth/octave shimmer + golden cathedral chimes
  // =========================================================================
  holy() {
    const rng = mulberry32(6006);
    const raw = createStereo(2.0);
    // Radiant airy celestial chord bed (D5-A5-E6-F#6) — pure oscillators (zero Math.sin in loop)
    const freqs = [587.33, 880.0, 1318.51, 1479.98, 2349.32];
    const twoPiOverSr = TWO_PI / SR;
    const nF = freqs.length;
    const rc = new Float64Array(nF), rs = new Float64Array(nF), drc = new Float64Array(nF), drs = new Float64Array(nF);
    const pc = new Float64Array(nF), ps = new Float64Array(nF), dpc = new Float64Array(nF), dps = new Float64Array(nF);
    for (let k = 0; k < nF; k++) {
      const amp = 0.28 / (k * 0.35 + 1);
      rc[k] = Math.cos(k * 0.9) * amp;
      rs[k] = Math.sin(k * 0.9) * amp;
      const wf = twoPiOverSr * freqs[k];
      drc[k] = Math.cos(wf); drs[k] = Math.sin(wf);
      pc[k] = 1; ps[k] = 0;
      const wp = twoPiOverSr * (0.8 + k * 0.3);
      dpc[k] = Math.cos(wp); dps[k] = Math.sin(wp);
    }
    for (let i = 0; i < raw.len; i++) {
      let sL = 0, sR = 0;
      for (let k = 0; k < nF; k++) {
        const w = rs[k];
        const pan35 = ps[k] * 0.35;
        sL += w * (0.65 - pan35);
        sR += w * (0.65 + pan35);
        let nr = rc[k] * drc[k] - rs[k] * drs[k];
        rs[k] = rs[k] * drc[k] + rc[k] * drs[k];
        rc[k] = nr;
        nr = pc[k] * dpc[k] - ps[k] * dps[k];
        ps[k] = ps[k] * dpc[k] + pc[k] * dps[k];
        pc[k] = nr;
      }
      const air = (rng() * 2 - 1) * 0.08;
      raw.L[i] = sL + air;
      raw.R[i] = sR + air;
    }
    const f = biquadStereo(raw.L, raw.R, "highpass", 450, 0.7);
    const loop = makeSeamlessLoop(f.L, f.R);

    // 3 Golden Cathedral Bell-Chord Sparkle one-shots — damped oscillators
    const hits = [0, 1, 2].map(v => {
      const h = createStereo(0.36);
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
        h.L[i] = (t0 + t1 * 0.55 + t2 + t3 * 0.55) * att;
        h.R[i] = (t0 * 0.55 + t1 + t2 * 0.55 + t3) * att;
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
      pitchDrift: 1.12, // Radiant rising lift!
      loopL: loop.L,
      loopR: loop.R,
      hits,
      colorAudio(L, R, intensity = 1.0) {
        // Harmonic fifth (1.5x) + octave (2.0x) shimmer + golden comb resonance
        const n = Math.min(L.length, R.length);
        const outL = new Float32Array(n), outR = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          const i5 = Math.floor((i * 1.5) % n);
          const i8 = Math.floor((i * 2.0) % n);
          outL[i] = L[i] * 0.72 + (L[i5] * 0.30 + R[i8] * 0.24) * intensity;
          outR[i] = R[i] * 0.72 + (R[i5] * 0.30 + L[i8] * 0.24) * intensity;
        }
        const comb = combStereo(outL, outR, 8.2, 0.45 * intensity, 0.38 * intensity);
        return biquadStereo(comb.L, comb.R, "highshelf", 4000, 0.7, 5.0 * intensity);
      }
    };
  }
};

/**
 * Retrieve (and lazily cache ONCE) the immutable Atomic Element Acoustic Kit.
 * Zero Body dependency — works identically on ANY Body!
 */
export function getElementKit(elemId) {
  if (!elemId) return null;
  if (kitCache.has(elemId)) return kitCache.get(elemId);
  const builder = KIT_BUILDERS[elemId];
  if (!builder) return null;
  const kit = builder();
  kitCache.set(elemId, kit);
  return kit;
}

// @section add_envelope_followed_bed | 按干声包络调制元素循环底噪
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
  const invHop = 1 / hop;
  const rawOff = Number.isFinite(phaseOffsetSec) ? Math.floor(phaseOffsetSec * SR) : 0;
  const off = ((rawOff % loopLen) + loopLen) % loopLen;
  let li = off;

  for (let f = 0; f < envLen; f++) {
    const s0 = f * hop;
    if (s0 >= n) break;
    const s1 = s0 + hop < n ? s0 + hop : n;
    const e0 = envData[f];
    const e1 = f + 1 < envLen ? envData[f + 1] : e0;
    // Fast skip completely silent hop chunks
    if (e0 < 0.03 && e1 < 0.03) {
      li = (li + (s1 - s0)) % loopLen;
      continue;
    }
    const de = (e1 - e0) * invHop;
    let e = e0;
    for (let i = s0; i < s1; i++) {
      if (e >= 0.03) {
        const shape = lutPowFromSqrt(POW078_LUT, Math.sqrt(e)) * gain;
        dstL[i] += loopL[li] * shape;
        dstR[i] += loopR[li] * shape;
      }
      e += de;
      if (++li === loopLen) li = 0;
    }
  }
}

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
