/**
 * 3-stage Laser / Energy Beam pixel renderer (Phase 2).
 * Stage 1: Charge / targeting hairline + muzzle gather ring
 * Stage 2: Full-width pulsing core beam + optional jagged arc + muzzle/impact flares
 * Stage 3: Tapered collapse & lingering sparks
 */
import { clamp, lerp, fbm2, mulberry32 } from "./math.js";

export const BEAM_DEFAULTS = {
  name: "激光射线",
  start: [14, 64],
  end: [114, 64],
  width: 14,
  frameStart: 1,
  chargeFrames: 4,
  holdFrames: 8,
  fadeFrames: 5,
  jagged: 0.15,
  pulseFreq: 2.0,
  endFlare: true,
  seed: 307
};

// @section beam_total_frames | 计算激光三阶段总帧数
export function beamTotalFrames(cfg) {
  return Math.max(4, (cfg.chargeFrames ?? 4) + (cfg.holdFrames ?? 8) + (cfg.fadeFrames ?? 5));
}

// @section render_beam_frame | 渲染激光蓄力、持续与消散三阶段单帧
export function renderBeamFrame(surf, layer, tex, frame) {
  const cfg = { ...BEAM_DEFAULTS, ...(layer.beam || layer) };
  const fStart = cfg.frameStart ?? 1;
  const chargeF = Math.max(0, cfg.chargeFrames ?? 4);
  const holdF = Math.max(1, cfg.holdFrames ?? 8);
  const fadeF = Math.max(1, cfg.fadeFrames ?? 5);
  const localF = frame - fStart;
  const totalF = chargeF + holdF + fadeF;
  if (localF < 0 || localF >= totalF) return null;

  const [x0, y0] = cfg.start || BEAM_DEFAULTS.start;
  const [x1, y1] = cfg.end || BEAM_DEFAULTS.end;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.max(1, Math.hypot(dx, dy));
  const tx = dx / len;
  const ty = dy / len;
  const nx = -ty;
  const ny = tx;
  const maxW = clamp(cfg.width ?? 14, 4, 28);
  const jagged = clamp(cfg.jagged ?? 0.15, 0, 1);
  const pulseFreq = clamp(cfg.pulseFreq ?? 2, 0.5, 6);
  const seed = layer.seed || cfg.seed || 307;

  let phase = "hold";
  let widthFrac = 1;
  let coreBoost = 1;
  let impact = 0;

  if (localF < chargeF) {
    phase = "charge";
    const p = (localF + 1) / Math.max(1, chargeF);
    widthFrac = 0.08 + 0.1 * p;
    coreBoost = 0.7;
    // Targeting hairline
    surf.line(x0, y0, x1, y1, p > 0.65 ? 5 : 3);
    // Muzzle gather rings shrinking inward
    const ringR = lerp(maxW * 1.15, maxW * 0.25, p);
    const segs = 24;
    for (let s = 0; s < segs; s++) {
      const a = (s / segs) * Math.PI * 2;
      surf.put(x0 + Math.cos(a) * ringR, y0 + Math.sin(a) * ringR, p > 0.5 ? 5 : 3, tx, ty);
    }
    surf.disk(x0, y0, maxW * 0.28 * p, 6, tx, ty);
    surf.addLight(x0, y0, maxW * 1.3 * p, 0.7 * p);
    surf.addDarkRim(3);
    return {
      headX: x0,
      headY: y0,
      dirX: tx,
      dirY: ty,
      speed: 0.35,
      area: 0.2,
      impact: 0
    };
  } else if (localF < chargeF + holdF) {
    phase = "hold";
    const hp = (localF - chargeF) / Math.max(1, holdF);
    const pulse = 0.88 + 0.16 * Math.sin(hp * Math.PI * 2 * pulseFreq);
    const pop = localF === chargeF ? 1.22 : 1.0;
    widthFrac = pulse * pop;
    coreBoost = localF === chargeF ? 1.25 : 1.0;
    impact = localF === chargeF ? 1.0 : 0.35;
  } else {
    phase = "fade";
    const fp = (localF - chargeF - holdF + 1) / Math.max(1, fadeF);
    widthFrac = Math.pow(Math.max(0, 1 - fp), 1.35);
    coreBoost = Math.max(0.2, 1 - fp);
    impact = 0;
  }

  const halfW = (maxW * 0.5) * widthFrac;
  const steps = Math.max(20, Math.ceil(len * 1.15));
  const hasTex = Boolean(tex && typeof tex.sample === "function");
  const isPositionalTex = hasTex && tex.sample.length >= 2;
  const texErode = phase === "fade" ? clamp(1 - widthFrac) : 0;
  const texCtx = hasTex
    ? { s: 0, v: 0, rel: 0, cross: 0, life: localF / totalF, erode: texErode, reveal: 1, seed, frame, u: 0, dist: 0 }
    : null;

  for (let i = 0; i <= steps; i++) {
    const u = i / steps;
    let cx = lerp(x0, x1, u);
    let cy = lerp(y0, y1, u);

    if (jagged > 0.01) {
      const jEnv = Math.sin(u * Math.PI);
      const jOff = (fbm2(u * 9 - frame * 0.7, frame * 0.43, seed, 2) - 0.5) * 2 * jagged * maxW * 0.9 * jEnv;
      cx += nx * jOff;
      cy += ny * jOff;
    }

    // Taper slightly at the exact muzzle/impact tips
    const endTaper = u < 0.05 ? (0.7 + 0.3 * (u / 0.05)) : 1;
    const localHalfW = Math.max(1, halfW * endTaper);
    const wSteps = Math.max(1, Math.ceil(localHalfW * 1.4));

    const coreCut = 0.32 * coreBoost;
    const uStreak = u * 10 - frame * 1.1;
    if (texCtx) {
      texCtx.s = (u * 2 + frame * 0.15) % 1;
      texCtx.rel = u;
      texCtx.cross = localHalfW * 2;
      texCtx.u = u;
    }

    for (let j = -wSteps; j <= wSteps; j++) {
      const vNorm = j / Math.max(1, wSteps);
      const dist = Math.abs(vNorm);
      const px = cx + nx * localHalfW * vNorm;
      const py = cy + ny * localHalfW * vNorm;

      // Fast traveling energy streaks along beam (skip fbm2 inside solid hot core)
      let lv = 0;
      if (dist < coreCut) {
        lv = 6;
      } else {
        const streak = fbm2(uStreak, vNorm * 2.2, seed + 19, 2);
        if (dist < 0.62) {
          lv = streak > 0.55 ? 6 : 5;
        } else if (dist < 0.88) {
          lv = streak > 0.45 ? 4 : 3;
        } else if (streak > 0.38) {
          lv = 2;
        }
      }

      if (hasTex && dist > 0.3) {
        texCtx.v = (vNorm + 1) * 0.5;
        texCtx.dist = dist;
        const ts = isPositionalTex ? tex.sample(texCtx.s, texCtx.v, texCtx) : tex.sample(texCtx);
        if (ts > 0) lv = Math.max(lv, Math.min(5, Math.round(ts)));
      }

      if (lv > 0) {
        surf.put(px, py, lv, tx, ty, u, 0);
      }
    }

    // Outer crackle sparks during hold
    if (phase === "hold" && i % 5 === 0) {
      const r = fbm2(i * 0.9, frame * 1.3, seed + 83, 2);
      if (r > 0.62) {
        const side = r > 0.78 ? 1 : -1;
        surf.put(cx + nx * (localHalfW + 2 + (r - 0.6) * 14) * side, cy + ny * (localHalfW + 2 + (r - 0.6) * 14) * side, 5, tx, ty);
      }
    }
  }

  // Muzzle and impact flares
  if (cfg.endFlare !== false && widthFrac > 0.15) {
    const flareR = maxW * 0.68 * widthFrac;
    surf.disk(x0, y0, flareR * 0.85, 5, tx, ty);
    surf.disk(x0, y0, flareR * 0.45, 6, tx, ty);
    surf.addLight(x0, y0, flareR * 2.2, 0.85 * widthFrac);

    // Impact flare + cross spikes at target end
    surf.disk(x1, y1, flareR * 1.05, 5, tx, ty);
    surf.disk(x1, y1, flareR * 0.55, 6, tx, ty);
    const rng = mulberry32(seed + frame * 37);
    for (let s = 0; s < 6; s++) {
      const ang = (s / 6) * Math.PI * 2 + frame * 0.25 + rng() * 0.3;
      const sl = flareR * (1.2 + rng() * 1.1);
      surf.line(x1, y1, x1 + Math.cos(ang) * sl, y1 + Math.sin(ang) * sl, s % 2 === 0 ? 6 : 4);
    }
    surf.addLight(x1, y1, flareR * 2.6, 1.0 * widthFrac);
  }

  surf.addDarkRim(2);

  return {
    headX: x1,
    headY: y1,
    dirX: tx,
    dirY: ty,
    speed: phase === "hold" ? 1 : 0.4,
    area: clamp(widthFrac * (maxW / 18), 0.15, 1),
    impact
  };
}
