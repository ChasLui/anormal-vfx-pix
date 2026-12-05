/**
 * Layer 2: 12 Reusable Element-Modifiable Trait Audio DSP Processors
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
  addChestKick,
  addSweptWhoosh,
  addTransientCrack,
  biquadStereo,
  clamp,
  duckRegion,
  fastTanh,
  fbm1,
  lerp,
  mixStamp,
  mulberry32,
  sampleEnvelope
} from "./dsp_core.js";
import { addElementImpactHits, addEnvelopeFollowedBed } from "./element_kits.js";

const TWO_PI = Math.PI * 2;

export const TRAIT_AUDIO_FX = {
  // =========================================================================
  // 1. AFTERIMAGE (残影拖尾) — Multi-Tap Ping-Pong Echo infused with Element!
  //    Dry body stays crisp in front; ONLY the delayed ghosts get Element DSP + embers/ice!
  // =========================================================================
  afterimage: {
    kind: "send",
    audioTag: "多抽头元素残影回声",
    apply(ctx) {
      const { midL, midR, meta, elemKit, params } = ctx;
      const n = midL.length;
      const outL = new Float32Array(n), outR = new Float32Array(n);
      const ghosts = clamp(Math.round(params.ghosts ?? 4), 2, 6);
      const decay = clamp(params.decay ?? 0.72, 0.35, 0.95);

      // Color the ghost source ONCE with Element DSP (or crisp bandpass if neutral)
      const ghostSrc = elemKit
        ? elemKit.colorAudio(midL, midR, 0.95)
        : biquadStereo(midL, midR, "bandpass", 1500, 0.8);

      const tapStepSec = 0.088;
      const pitchStep = elemKit ? (elemKit.pitchDrift - 1.0) * 0.48 : -0.025;
      for (let g = 1; g <= ghosts; g++) {
        const delaySec = g * tapStepSec;
        const amp = Math.pow(decay, g) * 0.56;
        const pan = (g % 2 === 1 ? -0.58 : 0.58) * Math.min(1, 0.5 + g * 0.14);
        const pitch = clamp(1.0 + pitchStep * g, 0.72, 1.32);
        mixStamp(outL, outR, ghostSrc.L, ghostSrc.R, delaySec, amp, pan, pitch, SR);
      }
      // If Element wired, delayed impacts also sparkle with quiet Element micro-hits!
      if (elemKit) {
        const delayedImpacts = meta.impacts.map(im => ({
          t: Math.min(meta.durationSec - 0.06, im.t + tapStepSec * 1.15),
          strength: im.strength * decay * 0.75
        }));
        addElementImpactHits(outL, outR, elemKit, delayedImpacts, 0.42, meta.seed + 101);
        addEnvelopeFollowedBed(outL, outR, elemKit, meta.env, 0.24 * decay, 0.25);
      }
      return { L: outL, R: outR, gain: 0.78 };
    }
  },

  // =========================================================================
  // 2. LIGHT BEND (光线扭曲) — Spatial Phase-Warp Flanger + Lensing Shimmer
  // =========================================================================
  light_bend: {
    kind: "send",
    audioTag: "空间相位弯折镶边",
    apply(ctx) {
      const { midL, midR, meta, elemKit, params } = ctx;
      const n = midL.length;
      const outL = new Float32Array(n), outR = new Float32Array(n);
      const strength = clamp(params.strength ?? 1.35, 0.3, 2.2);
      const band = clamp(params.band ?? 6, 2, 10);
      const rateHz = lerp(1.6, 5.4, (band - 2) / 8);
      const maxDelay = Math.round((0.0045 + strength * 0.0022) * SR);
      const minDelay = Math.round(0.0012 * SR);

      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const dL = minDelay + (maxDelay - minDelay) * (0.5 + 0.5 * Math.sin(TWO_PI * rateHz * t));
        const dR = minDelay + (maxDelay - minDelay) * (0.5 + 0.5 * Math.cos(TWO_PI * rateHz * t));
        const iL = i - dL, iR = i - dR;
        if (iL >= 1) {
          const k = iL | 0, f = iL - k;
          outL[i] = (midL[k] + (midL[k + 1] - midL[k]) * f) * 0.65 - midL[i] * 0.35;
        }
        if (iR >= 1) {
          const k = iR | 0, f = iR - k;
          outR[i] = (midR[k] + (midR[k + 1] - midR[k]) * f) * 0.65 - midR[i] * 0.35;
        }
      }
      let res = elemKit ? elemKit.colorAudio(outL, outR, 0.85) : { L: outL, R: outR };
      if (elemKit) addEnvelopeFollowedBed(res.L, res.R, elemKit, meta.env, 0.22 * clamp(strength * 0.7), 0.4);
      return { L: res.L, R: res.R, gain: clamp(0.42 * strength, 0.25, 0.78) };
    }
  },

  // =========================================================================
  // 3. EDGE CRACKLE (轮廓爬电) — Envelope-Gated High-Freq Arc / Element Sparks
  // =========================================================================
  edge_crackle: {
    kind: "send",
    audioTag: "包络门控爬电微弧",
    apply(ctx) {
      const { midL, meta, elemKit, params } = ctx;
      const n = midL.length;
      const outL = new Float32Array(n), outR = new Float32Array(n);
      const bolts = clamp(Math.round(params.bolts ?? 6), 2, 12);
      const reach = clamp(params.reach ?? 13, 6, 22);
      const rng = mulberry32(meta.seed + 303);

      // Spawn tight crackle micro-arcs ONLY where Body envelope is active!
      const sparkCount = Math.round(bolts * 5 * meta.durationSec);
      const sparkLen = Math.round(lerp(0.012, 0.042, (reach - 6) / 16) * SR);
      const maxPos = n - sparkLen - 10;
      if (maxPos > 0) {
        for (let s = 0; s < sparkCount; s++) {
          const pos = Math.floor(rng() * maxPos);
          const env = sampleEnvelope(meta.env, pos);
          if (env < 0.14) continue;
          const pan = rng() * 2 - 1;
          const gL = env * (pan < 0 ? 0.95 : 0.35);
          const gR = env * (pan > 0 ? 0.95 : 0.35);
          const hz = lerp(1800, 5600, rng());
          const wStep = (TWO_PI * hz) / SR;
          const dStep = Math.exp(-6.5 / sparkLen);
          const dr = Math.cos(wStep), di = Math.sin(wStep);
          let re = 1, im = 0, dec = 1;
          for (let k = 0; k < sparkLen; k++) {
            const zap = fastTanh(((rng() * 2 - 1) * 0.75 + im * 0.45) * 2.4) * dec;
            outL[pos + k] += zap * gL;
            outR[pos + k] += zap * gR;
            dec *= dStep;
            const nre = re * dr - im * di;
            im = re * di + im * dr;
            re = nre;
          }
        }
      }
      let res = biquadStereo(outL, outR, "highpass", 1500, 0.8);
      if (elemKit) {
        res = elemKit.colorAudio(res.L, res.R, 0.82);
        addEnvelopeFollowedBed(res.L, res.R, elemKit, meta.env, 0.32, 0.12);
        addElementImpactHits(res.L, res.R, elemKit, meta.impacts, 0.36, meta.seed + 317);
      }
      return { L: res.L, R: res.R, gain: 0.64 };
    }
  },

  // =========================================================================
  // 4. SHOCK RINGS (爆裂冲击波) — Dual Concentric Sub-Boom Ripples + Element Blast
  // =========================================================================
  shock_rings: {
    kind: "send",
    audioTag: "双层冲击波纹轰鸣",
    apply(ctx) {
      const { midL, meta, elemKit, params } = ctx;
      const n = midL.length;
      const outL = new Float32Array(n), outR = new Float32Array(n);
      const power = clamp(params.power ?? 1.25, 0.5, 1.8);
      const shakeAdd = clamp(params.shakeAdd ?? 3, 0, 5);

      for (let i = 0; i < meta.impacts.length; i++) {
        const im = meta.impacts[i];
        if (im.strength < 0.45) continue;
        // Ring 1 (main pressure boom) + Ring 2 (+72ms secondary concentric ripple!)
        const amp = (0.42 + shakeAdd * 0.06) * Math.min(1.25, power * 0.85) * im.strength;
        addChestKick(outL, outR, im.t, 220 * power, 36, 0.30, amp * 0.85, 2.2, 0, SR);
        addSweptWhoosh(outL, outR, im.t, 0.36, 950, 140, 1.8, amp * 0.55, -0.35, 0.35, meta.seed + 400 + i, SR);
        addChestKick(outL, outR, im.t + 0.072, 165 * power, 32, 0.24, amp * 0.58, 1.9, 0.15, SR);
        addSweptWhoosh(outL, outR, im.t + 0.072, 0.32, 680, 110, 2.0, amp * 0.42, 0.35, -0.35, meta.seed + 440 + i, SR);
      }
      let res = { L: outL, R: outR };
      if (elemKit) {
        const hi = biquadStereo(outL, outR, "highpass", 240, 0.7);
        const colored = elemKit.colorAudio(hi.L, hi.R, 0.9);
        for (let i = 0; i < n; i++) {
          res.L[i] = res.L[i] * 0.65 + colored.L[i] * 0.65;
          res.R[i] = res.R[i] * 0.65 + colored.R[i] * 0.65;
        }
        addElementImpactHits(res.L, res.R, elemKit, meta.impacts, 0.68 * clamp(power * 0.8), meta.seed + 455);
      }
      return { L: res.L, R: res.R, gain: 0.72 };
    }
  },

  // =========================================================================
  // 5. POWER OUTLINE (霸气描边) — Parallel Boss Aura Exciter + Sub-Octave Halo
  // =========================================================================
  power_outline: {
    kind: "send",
    audioTag: "霸气双层谐波厚壁",
    apply(ctx) {
      const { midL, midR, meta, elemKit, params } = ctx;
      const n = midL.length;
      const thick = clamp(params.thick ?? 3, 1, 5);
      const pulse = clamp(params.pulse ?? 1.2, 0, 2);
      const outL = new Float32Array(n), outR = new Float32Array(n);
      const drive = 1.6 + thick * 0.75;

      for (let i = 0; i < n; i++) {
        const subIdx = i >> 1; // Half-speed sub-octave aura weight
        const e = sampleEnvelope(meta.env, i);
        const boost = 1 + pulse * 0.35 * e;
        outL[i] = Math.tanh((midL[i] * drive + midL[subIdx] * 0.25 * thick * 0.22) * boost) * 0.65;
        outR[i] = Math.tanh((midR[i] * drive + midR[subIdx] * 0.25 * thick * 0.22) * boost) * 0.65;
      }
      let res = elemKit ? elemKit.colorAudio(outL, outR, 0.92) : biquadStereo(outL, outR, "peaking", 850, 0.9, 5.0);
      if (elemKit) addEnvelopeFollowedBed(res.L, res.R, elemKit, meta.env, 0.28, 0.55);
      return { L: res.L, R: res.R, gain: 0.52 };
    }
  },

  // =========================================================================
  // 6. CHROMATIC SPLIT (色散裂边) — Stereo Haas Split + L/R Detune Dichotomy
  // =========================================================================
  chromatic_split: {
    kind: "insert",
    audioTag: "左右声道色散失谐",
    apply(ctx) {
      const { coreL, coreR, elemKit, params } = ctx;
      const n = Math.min(coreL.length, coreR.length);
      if (n < 2) return;
      const offset = clamp(params.offset ?? 2, 1, 5);
      const intensity = clamp(params.intensity ?? 1.0, 0.3, 1.5);
      const delaySamps = Math.round((offset * 4.5) * SR / 1000); // 4.5..22.5ms Haas stereo widening
      const detune = 0.014 * offset * clamp(intensity, 0.4, 1.3);
      const outL = new Float32Array(n), outR = new Float32Array(n);

      for (let i = 0; i < n; i++) {
        // Left slightly pitched up, Right delayed & pitched down -> acoustic chromatic split!
        const pL = Math.min(n - 2, i * (1 + detune));
        const kL = pL | 0, fL = pL - kL;
        const sL = coreL[kL] + (coreL[kL + 1] - coreL[kL]) * fL;

        const pR = Math.max(0, Math.min(n - 2, (i - delaySamps) * (1 - detune)));
        const kR = pR | 0, fR = pR - kR;
        const sR = i >= delaySamps ? (coreR[kR] + (coreR[kR + 1] - coreR[kR]) * fR) : 0;

        outL[i] = lerp(coreL[i], sL, 0.58 * clamp(intensity, 0.4, 1.1));
        outR[i] = lerp(coreR[i], sR, 0.58 * clamp(intensity, 0.4, 1.1));
      }
      if (elemKit) {
        const col = elemKit.colorAudio(outL, outR, 0.45 * clamp(intensity, 0.4, 1.2));
        for (let i = 0; i < n; i++) { coreL[i] = col.L[i]; coreR[i] = col.R[i]; }
      } else {
        coreL.set(outL); coreR.set(outR);
      }
    }
  },

  // =========================================================================
  // 7. GRAVITY PULL (星尘吸入) — True Reverse-Envelope Suction Into Impact!
  // =========================================================================
  gravity_pull: {
    kind: "send",
    audioTag: "倒吸真空引力漩涡",
    apply(ctx) {
      const { midL, meta, elemKit, params } = ctx;
      const n = midL.length;
      const outL = new Float32Array(n), outR = new Float32Array(n);
      const count = clamp(params.count ?? 20, 8, 36);
      const speed = clamp(params.speed ?? 1.3, 0.5, 2.2);
      const rng = mulberry32(meta.seed + 707);

      // Build accelerating reverse-suction whoosh leading directly into the main impact peak!
      const peakT = meta.peakSec ?? (meta.durationSec * 0.5);
      const pullDur = clamp(0.48 / speed, 0.16, Math.max(0.18, peakT - 0.02));
      const startT = Math.max(0.01, peakT - pullDur);
      const s0 = Math.floor(startT * SR);
      const len = Math.floor(pullDur * SR);
      let lpL = 0, bpL = 0, lpR = 0, bpR = 0;
      for (let i = 0; i < len && s0 + i < n; i++) {
        const u = i / Math.max(1, len);
        // Accelerating reverse exponential ramp -> stops dead right at impact!
        const revEnv = Math.pow(u, 2.6) * (u > 0.94 ? (1 - u) / 0.06 : 1);
        const freq = lerp(180, 2600, u * u);
        const fc = clamp(2 * Math.sin(Math.PI * freq / SR), 0.01, 1.3);
        const pan = Math.sin(u * Math.PI * 5 * speed);
        const nL = rng() * 2 - 1, nR = rng() * 2 - 1;
        bpL += fc * (nL - lpL - 0.32 * bpL); lpL += fc * bpL;
        bpR += fc * (nR - lpR - 0.32 * bpR); lpR += fc * bpR;
        // Orbiting pitch-pull sine vortex
        const vortex = Math.sin(TWO_PI * lerp(90, 420, u * u) * (i / SR)) * 0.35;
        outL[s0 + i] += (bpL * 0.9 + vortex) * revEnv * (0.75 - pan * 0.35);
        outR[s0 + i] += (bpR * 0.9 + vortex) * revEnv * (0.75 + pan * 0.35);
      }
      // Subtle inward stardust micro-twinkles
      const dustN = Math.round(count * 0.7);
      const endDustT = Math.max(startT, peakT - 0.02);
      for (let d = 0; d < dustN; d++) {
        const t = lerp(startT, endDustT, rng());
        const idx = Math.floor(t * SR);
        if (idx < 0 || idx >= n) continue;
        const hz = lerp(900, 3200, (t - startT) / Math.max(0.05, pullDur));
        const pan = rng() * 2 - 1;
        for (let k = 0; k < 900 && idx + k < n; k++) {
          const env = Math.sin((k / 900) * Math.PI) * 0.18;
          const sig = Math.sin(TWO_PI * hz * k / SR) * env;
          outL[idx + k] += sig * (pan < 0 ? 1 : 0.4);
          outR[idx + k] += sig * (pan > 0 ? 1 : 0.4);
        }
      }
      let res = elemKit ? elemKit.colorAudio(outL, outR, 0.85) : { L: outL, R: outR };
      if (elemKit) addEnvelopeFollowedBed(res.L, res.R, elemKit, meta.env, 0.24, 0.7);
      return { L: res.L, R: res.R, gain: 0.66 };
    }
  },

  // =========================================================================
  // 8. FBM EROSION (灵火撕裂) — Organic FBM Granular Dropout Crumble + Sizzle
  // =========================================================================
  fbm_erosion: {
    kind: "insert",
    audioTag: "有机噪波颗粒啃蚀",
    apply(ctx) {
      const { coreL, coreR, meta, elemKit, params } = ctx;
      const n = coreL.length;
      const bite = clamp(params.bite ?? 0.5, 0.2, 0.85);
      const scale = clamp(params.scale ?? 0.15, 0.08, 0.24);
      const rateHz = lerp(18, 65, (scale - 0.08) / 0.16);

      const block = 16;
      let g0 = 1, g1 = 1;
      for (let i = 0; i < n; i++) {
        if ((i & 15) === 0) {
          g0 = g1;
          const noise = fbm1(((i + block) / SR) * rateHz + meta.seed * 0.01);
          g1 = noise < bite * 0.58 ? lerp(0.18, 0.55, noise / Math.max(0.01, bite * 0.58)) : 1.12;
        }
        const gate = lerp(g0, g1, (i & 15) / block);
        coreL[i] *= gate;
        coreR[i] *= gate;
      }
      if (elemKit) {
        const col = elemKit.colorAudio(coreL, coreR, 0.55 * bite);
        coreL.set(col.L); coreR.set(col.R);
        addEnvelopeFollowedBed(coreL, coreR, elemKit, meta.env, 0.34 * bite, 0.33);
      }
    }
  },

  // =========================================================================
  // 9. IMPACT FRAME (黑白冲击帧) — 28ms Pre-Impact Dead Vacuum + Hard Slam!
  // =========================================================================
  impact_frame: {
    kind: "insert",
    audioTag: "撞击前真空抽空 + 硬瞬态重锤",
    apply(ctx) {
      const { coreL, coreR, subL, subR, meta, elemKit, params } = ctx;
      const threshold = clamp(params.threshold ?? 0.45, 0.15, 0.85);
      const invert = (params.invert ?? 1) > 0.5;
      const minStr = 1 - threshold;

      for (let i = 0; i < meta.impacts.length; i++) {
        const im = meta.impacts[i];
        if (im.strength < minStr * 0.85) continue;
        // 1) Carve dramatic 30ms dead vacuum on BOTH sub and core right before impact!
        duckRegion(coreL, coreR, Math.max(0, im.t - 0.032), im.t - 0.002, 0.96, SR);
        duckRegion(subL, subR, Math.max(0, im.t - 0.032), im.t - 0.002, 0.94, SR);
        // 2) Explosive hard-transient punch + extra sub slam!
        addTransientCrack(coreL, coreR, im.t, 0.028, 0.85 * im.strength, meta.seed + 900 + i, 0, SR);
        addChestKick(subL, subR, im.t, 190, 38, 0.18, 0.55 * im.strength, 2.8, 0, SR);
        if (invert) {
          // 2-frame high-contrast metallic flash snap
          addTransientCrack(coreL, coreR, im.t + 0.032, 0.018, 0.52 * im.strength, meta.seed + 940 + i, 0.25, SR);
        }
      }
      if (elemKit) {
        addElementImpactHits(coreL, coreR, elemKit, meta.impacts, 0.62, meta.seed + 980);
      }
    }
  },

  // =========================================================================
  // 10. SPEED LINES (动势集中刺) — High-Pass Directional Air-Slice Rush
  // =========================================================================
  speed_lines: {
    kind: "send",
    audioTag: "高频破风集中气流",
    apply(ctx) {
      const { midL, meta, elemKit, params } = ctx;
      const n = midL.length;
      const outL = new Float32Array(n), outR = new Float32Array(n);
      const density = clamp(params.density ?? 22, 10, 36);
      const reach = clamp(params.reach ?? 14, 6, 20);
      const rng = mulberry32(meta.seed + 1010);
      const count = Math.round(density * 0.45);
      const dur = lerp(0.06, 0.18, (reach - 6) / 14);

      for (let i = 0; i < count; i++) {
        const t0 = rng() * Math.max(0.1, meta.durationSec - dur - 0.02);
        const env = sampleEnvelope(meta.env, Math.floor(t0 * SR));
        if (env < 0.18) continue;
        const p0 = rng() * 1.4 - 0.7;
        addSweptWhoosh(outL, outR, t0, dur, lerp(1600, 4400, rng()), lerp(600, 1400, rng()), 3.4, 0.36 * env, p0, -p0, meta.seed + 1050 + i, SR);
      }
      let res = elemKit ? elemKit.colorAudio(outL, outR, 0.78) : biquadStereo(outL, outR, "highpass", 1200, 0.8);
      if (elemKit) addEnvelopeFollowedBed(res.L, res.R, elemKit, meta.env, 0.20, 0.8);
      return { L: res.L, R: res.R, gain: 0.58 };
    }
  },

  // =========================================================================
  // 11. CROSS FLARE (极光星芒) — Anamorphic Metallic "Shing!" Sparkle Glints
  // =========================================================================
  cross_flare: {
    kind: "send",
    audioTag: "星芒金属清鸣耀斑",
    apply(ctx) {
      const { midL, meta, elemKit, params } = ctx;
      const n = midL.length;
      const outL = new Float32Array(n), outR = new Float32Array(n);
      const flareLen = clamp(params.flareLen ?? 32, 12, 52);
      const count = clamp(Math.round(params.count ?? 3), 1, 6);
      const decay = lerp(0.18, 0.56, (flareLen - 12) / 40);
      const basePitches = [2093.0, 2637.0, 3135.96, 3520.0, 4186.0];

      const targets = meta.impacts.length ? meta.impacts : [{ t: meta.peakSec ?? 0.35, strength: 0.9 }];
      for (let ti = 0; ti < targets.length; ti++) {
        const im = targets[ti];
        for (let k = 0; k < Math.min(count, 4); k++) {
          const t0 = im.t + k * 0.032;
          const s0 = Math.floor(t0 * SR);
          const len = Math.floor(decay * SR);
          const base = basePitches[(ti + k) % basePitches.length] * (elemKit ? elemKit.pitchDrift : 1.0);
          const pan = (k % 2 === 0 ? -0.42 : 0.42) * (k === 0 ? 0.3 : 1.0);
          const gL = (k === 0 ? 0.42 : 0.24) * im.strength * (1 - Math.max(0, pan) * 0.4);
          const gR = (k === 0 ? 0.42 : 0.24) * im.strength * (1 + Math.min(0, pan) * 0.4);
          const iEnd = s0 + len < n ? len : n - s0;
          if (s0 < 0 || iEnd <= 0) continue;
          const decRate = 7.5 / Math.max(0.25, decay * 2);
          const dStep = Math.exp(-decRate / SR);
          const w1 = (TWO_PI * base) / SR, w2 = w1 * 1.5, w3 = w1 * 2.005;
          const dr1 = Math.cos(w1) * dStep, di1 = Math.sin(w1) * dStep;
          const dr2 = Math.cos(w2) * dStep, di2 = Math.sin(w2) * dStep;
          const dr3 = Math.cos(w3) * dStep, di3 = Math.sin(w3) * dStep;
          let r1 = 1, m1 = 0, r2 = 1, m2 = 0, r3 = 1, m3 = 0;
          const atkEnd = iEnd < 55 ? iEnd : 55;
          const inv55 = 1 / 55;
          for (let i = 0; i < atkEnd; i++) {
            const shimmer = (m1 + 0.45 * m2 + 0.25 * m3) * (i * inv55);
            outL[s0 + i] += shimmer * gL;
            outR[s0 + i] += shimmer * gR;
            let nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
            nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
            nr = r3 * dr3 - m3 * di3; m3 = r3 * di3 + m3 * dr3; r3 = nr;
          }
          for (let i = atkEnd; i < iEnd; i++) {
            const shimmer = m1 + 0.45 * m2 + 0.25 * m3;
            outL[s0 + i] += shimmer * gL;
            outR[s0 + i] += shimmer * gR;
            let nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
            nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
            nr = r3 * dr3 - m3 * di3; m3 = r3 * di3 + m3 * dr3; r3 = nr;
          }
        }
      }
      let res = elemKit ? elemKit.colorAudio(outL, outR, 0.72) : { L: outL, R: outR };
      if (elemKit) addElementImpactHits(res.L, res.R, elemKit, targets, 0.44, meta.seed + 1111);
      return { L: res.L, R: res.R, gain: 0.56 };
    }
  },

  // =========================================================================
  // 12. GLITCH TEAR (空间故障撕裂) — Sample-Accurate Micro-Stutter + Bitcrush!
  // =========================================================================
  glitch_tear: {
    kind: "insert",
    audioTag: "微切片卡顿 + 降采样撕裂",
    apply(ctx) {
      const { coreL, coreR, meta, elemKit, params } = ctx;
      const n = coreL.length;
      const shift = clamp(params.shift ?? 7, 2, 14);
      const chaos = clamp(params.chaos ?? 0.65, 0.2, 1.0);
      const rng = mulberry32(meta.seed + 1212);
      const srcL = new Float32Array(coreL), srcR = new Float32Array(coreR);

      // 1) Micro-buffer stutter slices on active energy windows
      const sliceCount = Math.round(lerp(5, 16, chaos) * meta.durationSec);
      const dsFactor = Math.max(2, Math.round(lerp(3, 14, (shift - 2) / 12)));
      const qLevels = Math.max(6, Math.round(lerp(28, 7, chaos)));

      if (n > 3200) {
        for (let s = 0; s < sliceCount; s++) {
          const start = Math.floor(rng() * (n - 3200));
          const env = sampleEnvelope(meta.env, start);
          if (env < 0.16) continue;
          const grainLen = Math.floor(lerp(0.012, 0.032, rng()) * SR);
          const repeats = 2 + Math.floor(rng() * 3);
          const offset = Math.floor((rng() - 0.5) * shift * 180);
          const srcStart = clamp(start + offset, 0, Math.max(0, n - grainLen - 1));

          for (let r = 0; r < repeats; r++) {
            const dstStart = start + r * grainLen;
            if (dstStart + grainLen >= n) break;
            let holdL = 0, holdR = 0;
            for (let k = 0; k < grainLen; k++) {
              if (k % dsFactor === 0) {
                holdL = Math.round(srcL[srcStart + k] * qLevels) / qLevels;
                holdR = Math.round(srcR[srcStart + k] * qLevels) / qLevels;
              }
              const fade = k < 32 ? k / 32 : (k > grainLen - 32 ? (grainLen - k) / 32 : 1);
              coreL[dstStart + k] = lerp(coreL[dstStart + k], holdL * 1.15, fade * 0.88);
              coreR[dstStart + k] = lerp(coreR[dstStart + k], holdR * 1.15, fade * 0.88);
            }
          }
        }
      }
      if (elemKit) {
        const col = elemKit.colorAudio(coreL, coreR, 0.5 * chaos);
        coreL.set(col.L); coreR.set(col.R);
      }
    }
  }
};
