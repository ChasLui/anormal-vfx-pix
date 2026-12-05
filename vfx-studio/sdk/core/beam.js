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

// @section render_beam_frame | 渲染激光蓄力、持续与消散三阶段单帧（内联像素直写）
export function renderBeamFrame(surf, layer, tex, frame) {
  const src = layer.beam || layer;
  const fStart = src.frameStart ?? BEAM_DEFAULTS.frameStart;
  const chargeF = Math.max(0, src.chargeFrames ?? BEAM_DEFAULTS.chargeFrames);
  const holdF = Math.max(1, src.holdFrames ?? BEAM_DEFAULTS.holdFrames);
  const fadeF = Math.max(1, src.fadeFrames ?? BEAM_DEFAULTS.fadeFrames);
  const localF = frame - fStart;
  const totalF = chargeF + holdF + fadeF;
  if (localF < 0 || localF >= totalF) return null;

  const startPt = src.start || BEAM_DEFAULTS.start;
  const endPt = src.end || BEAM_DEFAULTS.end;
  const x0 = startPt[0], y0 = startPt[1];
  const x1 = endPt[0], y1 = endPt[1];
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.max(1, Math.sqrt(dx * dx + dy * dy));
  const invLen = 1 / len;
  const tx = dx * invLen;
  const ty = dy * invLen;
  const nx = -ty;
  const ny = tx;
  const maxW = clamp(src.width ?? BEAM_DEFAULTS.width, 4, 28);
  const jagged = clamp(src.jagged ?? BEAM_DEFAULTS.jagged, 0, 1);
  const pulseFreq = clamp(src.pulseFreq ?? BEAM_DEFAULTS.pulseFreq, 0.5, 6);
  const endFlare = src.endFlare ?? BEAM_DEFAULTS.endFlare;
  const seed = layer.seed || src.seed || BEAM_DEFAULTS.seed;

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
    const lvRing = p > 0.5 ? 5 : 3;
    for (let s = 0; s < segs; s++) {
      const a = (s / segs) * Math.PI * 2;
      surf.put(x0 + Math.cos(a) * ringR, y0 + Math.sin(a) * ringR, lvRing, tx, ty);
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

  const { w, h, level, tint, zone: zoneArr, flowX, flowY, ucoord, activeTint } = surf;
  const wm1 = w - 1, hm1 = h - 1;
  const hasFlow = Boolean(tx || ty);
  let fMinY = surf._fMinY, fMaxY = surf._fMaxY;
  let uMinY = surf._uMinY, uMaxY = surf._uMaxY;
  const coreCut = 0.32 * coreBoost;
  const seed19 = seed + 19;
  const seed83 = seed + 83;
  const f11 = frame * 1.1;
  const f07 = frame * 0.7;
  const f043 = frame * 0.43;
  const f13 = frame * 1.3;
  const isHold = phase === "hold";

  for (let i = 0; i <= steps; i++) {
    const u = i / steps;
    let cx = x0 + dx * u;
    let cy = y0 + dy * u;

    if (jagged > 0.01) {
      const jEnv = Math.sin(u * Math.PI);
      const jOff = (fbm2(u * 9 - f07, f043, seed, 2) - 0.5) * 2 * jagged * maxW * 0.9 * jEnv;
      cx += nx * jOff;
      cy += ny * jOff;
    }

    // Taper slightly at the exact muzzle/impact tips
    const endTaper = u < 0.05 ? (0.7 + 0.3 * (u / 0.05)) : 1;
    const localHalfW = Math.max(1, halfW * endTaper);
    const wSteps = Math.max(1, Math.ceil(localHalfW * 1.4));
    const uStreak = u * 10 - f11;
    const nxW = nx * localHalfW;
    const nyW = ny * localHalfW;

    if (texCtx) {
      texCtx.s = (u * 2 + frame * 0.15) % 1;
      texCtx.rel = u;
      texCtx.cross = localHalfW * 2;
      texCtx.u = u;
    }

    for (let j = -wSteps; j <= wSteps; j++) {
      const vNorm = j / wSteps;
      const dist = vNorm < 0 ? -vNorm : vNorm;
      const px = cx + nxW * vNorm;
      const py = cy + nyW * vNorm;

      // Fast traveling energy streaks along beam (skip fbm2 inside solid hot core)
      let lv = 0;
      if (dist < coreCut) {
        lv = 6;
      } else {
        const streak = fbm2(uStreak, vNorm * 2.2, seed19, 2);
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
        const xi = Math.round(px);
        const yi = Math.round(py);
        if (xi >= 1 && yi >= 1 && xi < wm1 && yi < hm1) {
          const idx = yi * w + xi;
          if (lv > level[idx]) {
            level[idx] = lv;
            tint[idx] = activeTint;
            zoneArr[idx] = 0;
            if (hasFlow) {
              flowX[idx] = tx;
              flowY[idx] = ty;
              if (yi < fMinY) fMinY = yi;
              if (yi > fMaxY) fMaxY = yi;
            }
            ucoord[idx] = u;
            if (yi < uMinY) uMinY = yi;
            if (yi > uMaxY) uMaxY = yi;
          }
        }
      }
    }

    // Outer crackle sparks during hold
    if (isHold && i % 5 === 0) {
      const r = fbm2(i * 0.9, f13, seed83, 2);
      if (r > 0.62) {
        const side = r > 0.78 ? 1 : -1;
        const off = (localHalfW + 2 + (r - 0.6) * 14) * side;
        surf.put(cx + nx * off, cy + ny * off, 5, tx, ty);
      }
    }
  }
  surf._fMinY = fMinY;
  surf._fMaxY = fMaxY;
  surf._uMinY = uMinY;
  surf._uMaxY = uMaxY;

  // Muzzle and impact flares
  if (endFlare !== false && widthFrac > 0.15) {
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
    speed: isHold ? 1 : 0.4,
    area: clamp(widthFrac * (maxW / 18), 0.15, 1),
    impact
  };
}
