/**
 * Seamless-Loop Status Emitter pixel renderer (Phase 2).
 * All orbital angles and particle phases wrap modulo `frameCount` with integer cycles,
 * guaranteeing mathematically seamless frame-(N-1) -> frame-0 transitions.
 * Supports front/back depth sorting (`zone: 0` front, `zone: 1` behind body).
 */
import { clamp, mulberry32 } from "./math.js";
import { ArcCurve } from "./bezier.js";

export const EMITTER_DEFAULTS = {
  name: "循环状态",
  pattern: "orbit",   // shield | orbit | rise | frost | heal
  count: 14,
  radius: 26,
  squash: 0.42,       // vertical aspect ratio (1.0 = circle/sphere, 0.35 = ground aura ellipse)
  cycles: 1,          // integer revolutions / rise cycles per clip loop
  size: 2.4,
  center: [64, 68],
  seed: 409,
  motion: {
    enabled: false,
    points: [[36, 68], [52, 42], [76, 94], [92, 68]],
    easing: "easeInOut"
  }
};

function fract(x) {
  return x - Math.floor(x);
}

function drawPlus(surf, cx, cy, arm, lv, zone) {
  const a = Math.max(1, Math.round(arm));
  surf.put(cx, cy, Math.min(6, lv + 1), 0, -1, -1, zone);
  for (let k = 1; k <= a; k++) {
    const l = k === a ? Math.max(2, lv - 1) : lv;
    surf.put(cx + k, cy, l, 0, -1, -1, zone);
    surf.put(cx - k, cy, l, 0, -1, -1, zone);
    surf.put(cx, cy + k, l, 0, -1, -1, zone);
    surf.put(cx, cy - k, l, 0, -1, -1, zone);
  }
}

function drawDiamond(surf, cx, cy, r, lv, zone) {
  const ir = Math.max(1, Math.round(r));
  for (let dy = -ir; dy <= ir; dy++) {
    const rem = ir - Math.abs(dy);
    for (let dx = -rem; dx <= rem; dx++) {
      const dist = (Math.abs(dx) + Math.abs(dy)) / Math.max(1, ir);
      const l = dist < 0.35 ? Math.min(6, lv + 1) : (dist < 0.75 ? lv : Math.max(2, lv - 2));
      surf.put(cx + dx, cy + dy, l, 0, 0, -1, zone);
    }
  }
}

function renderShield(surf, cfg, phase) {
  const [cx, cy] = cfg.center;
  const baseR = clamp(cfg.radius, 10, 52);
  const sq = clamp(cfg.squash, 0.45, 1.2);
  const cycles = Math.max(1, Math.round(cfg.cycles));
  const breathe = 1 + 0.045 * Math.sin(phase * Math.PI * 2 * cycles);
  const rx = baseR * breathe;
  const ry = baseR * sq * breathe;
  const rimSegs = Math.max(48, Math.round(baseR * 3.2));

  // Outer energy shell ring (split upper/back subtly vs lower/front)
  for (let i = 0; i < rimSegs; i++) {
    const a = (i / rimSegs) * Math.PI * 2;
    const x = cx + Math.cos(a) * rx;
    const y = cy + Math.sin(a) * ry;
    const shimmer = 0.5 + 0.5 * Math.sin(a * 3 - phase * Math.PI * 2 * cycles);
    const lv = shimmer > 0.72 ? 6 : (shimmer > 0.35 ? 4 : 3);
    const zone = Math.sin(a) < -0.55 ? 1 : 0;
    surf.disk(x, y, Math.max(1, cfg.size * 0.55), lv, -Math.sin(a), Math.cos(a), zone);
  }

  // Diagonal seamless scanning specular sheen across the front dome
  const sweepU = fract(phase * cycles);
  const sweepPos = -rx * 1.15 + sweepU * rx * 2.3;
  for (let dy = -Math.ceil(ry); dy <= Math.ceil(ry); dy++) {
    for (let dx = -Math.ceil(rx); dx <= Math.ceil(rx); dx++) {
      const nx = dx / Math.max(1, rx);
      const ny = dy / Math.max(1, ry);
      const d2 = nx * nx + ny * ny;
      if (d2 > 0.94 || d2 < 0.05) continue;
      // Soft inner Fresnel glow near rim
      if (d2 > 0.72 && ((dx + dy) & 1) === 0) {
        surf.putBehind(cx + dx, cy + dy, 2, 0);
      }
      // Diagonal highlight band
      const band = Math.abs((dx + dy * 0.65) - sweepPos);
      if (band < 2.2) {
        const lv = band < 0.9 ? 6 : 4;
        surf.put(cx + dx, cy + dy, lv, 1, -0.65, -1, 0);
      }
    }
  }

  // Subtle hex/rune pips around equator
  const pips = clamp(Math.round(cfg.count), 4, 24);
  for (let k = 0; k < pips; k++) {
    const ang = (k / pips) * Math.PI * 2 + phase * Math.PI * 2 * cycles;
    const px = cx + Math.cos(ang) * rx * 0.86;
    const py = cy + Math.sin(ang) * ry * 0.32;
    const behind = Math.sin(ang) < 0 ? 1 : 0;
    surf.put(px, py, behind ? 3 : 5, -Math.sin(ang), 0, -1, behind);
  }

  surf.addLight(cx, cy, rx * 1.15, 0.42);
}

function renderOrbit(surf, cfg, phase) {
  const [cx, cy] = cfg.center;
  const rx = clamp(cfg.radius, 8, 54);
  const ry = Math.max(4, rx * clamp(cfg.squash, 0.18, 1.1));
  const cycles = Math.max(1, Math.round(cfg.cycles));
  const count = clamp(Math.round(cfg.count), 2, 32);
  const sz = clamp(cfg.size, 1, 6);

  // Subtle base ellipse track (back half zone=1, front half zone=0)
  const segs = Math.max(40, Math.round(rx * 2.8));
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    const x = cx + Math.cos(a) * rx;
    const y = cy + Math.sin(a) * ry;
    const behind = Math.sin(a) < 0 ? 1 : 0;
    const wave = 0.5 + 0.5 * Math.sin(a * 2 - phase * Math.PI * 2 * cycles);
    if (wave > 0.25) {
      surf.put(x, y, behind ? 2 : (wave > 0.7 ? 4 : 3), -Math.sin(a), Math.cos(a), -1, behind);
    }
  }

  // Orbiting motes with tapered trails
  for (let k = 0; k < count; k++) {
    const baseA = (k / count) * Math.PI * 2;
    const headA = baseA + phase * Math.PI * 2 * cycles;
    const trailSteps = 6;
    for (let t = trailSteps; t >= 0; t--) {
      const a = headA - t * 0.095;
      const x = cx + Math.cos(a) * rx;
      const y = cy + Math.sin(a) * ry + Math.sin(a * 2) * 1.5;
      const behind = Math.sin(a) < 0 ? 1 : 0;
      const frac = 1 - t / trailSteps;
      const r = Math.max(0.8, sz * (0.4 + 0.65 * frac) * (behind ? 0.8 : 1.0));
      const lv = t === 0 ? (behind ? 4 : 6) : Math.max(2, Math.round((behind ? 3 : 5) * frac));
      surf.disk(x, y, r, lv, -Math.sin(a), Math.cos(a), behind);
      if (t === 0 && !behind) surf.addLight(x, y, sz * 2.4, 0.35);
    }
  }
}

function renderRise(surf, cfg, phase) {
  const [cx, cy] = cfg.center;
  const rx = clamp(cfg.radius, 8, 52);
  const riseH = Math.max(16, rx * 1.65);
  const cycles = Math.max(1, Math.round(cfg.cycles));
  const count = clamp(Math.round(cfg.count), 4, 48);
  const sz = clamp(cfg.size, 1, 6);
  const rng = mulberry32(cfg.seed);

  for (let k = 0; k < count; k++) {
    const p0 = rng();
    const xBase = (rng() * 2 - 1) * rx;
    const swayAmp = 2 + rng() * 4.5;
    const swayFreq = 1 + Math.floor(rng() * 2);
    const sizeMul = 0.65 + rng() * 0.7;
    const behind = rng() < 0.42 ? 1 : 0;

    // Seamless vertical wrap
    const p = fract(p0 + phase * cycles);
    const fade = Math.sin(p * Math.PI); // 0 at spawn & top, 1 at middle
    if (fade < 0.08) continue;

    const px = cx + xBase * (1 - p * 0.25) + Math.sin((p * swayFreq + p0) * Math.PI * 2) * swayAmp;
    const py = cy + riseH * 0.42 - p * riseH;
    const r = Math.max(0.9, sz * sizeMul * (0.45 + 0.65 * fade));
    const lv = Math.round(clamp(2 + fade * 4.2 - (behind ? 1 : 0), 2, 6));
    surf.disk(px, py, r, lv, 0, -1, behind);
    // Elongated flame/ember tip
    if (fade > 0.35 && r >= 1.4) {
      surf.put(px, py - r - 1, Math.max(2, lv - 1), 0, -1, -1, behind);
    }
    if (!behind && fade > 0.5) surf.addLight(px, py, r * 2.1, 0.28 * fade);
  }
}

function renderFrost(surf, cfg, phase) {
  const [cx, cy] = cfg.center;
  const rx = clamp(cfg.radius, 8, 52);
  const ry = Math.max(8, rx * clamp(cfg.squash, 0.35, 1.1));
  const cycles = Math.max(1, Math.round(cfg.cycles));
  const count = clamp(Math.round(cfg.count), 4, 32);
  const sz = clamp(cfg.size, 1.5, 6);
  const rng = mulberry32(cfg.seed + 17);

  for (let k = 0; k < count; k++) {
    const a0 = (k / count) * Math.PI * 2 + rng() * 0.35;
    const rMul = 0.65 + rng() * 0.45;
    const bobPhase = rng();
    const ang = a0 + phase * Math.PI * 2 * cycles;
    const px = cx + Math.cos(ang) * rx * rMul;
    const py = cy + Math.sin(ang) * ry * rMul + Math.sin((phase * cycles + bobPhase) * Math.PI * 2) * 3.5;
    const behind = Math.sin(ang) < 0 ? 1 : 0;
    const glint = 0.5 + 0.5 * Math.sin((phase * cycles * 2 + bobPhase) * Math.PI * 2);
    const lv = behind ? (glint > 0.65 ? 4 : 3) : (glint > 0.6 ? 6 : 4);

    drawDiamond(surf, px, py, sz * (0.75 + 0.35 * glint), lv, behind);
    if (!behind && glint > 0.72) {
      surf.addLight(px, py, sz * 2.2, 0.35);
    }
  }
}

function renderHeal(surf, cfg, phase) {
  const [cx, cy] = cfg.center;
  const rx = clamp(cfg.radius, 10, 50);
  const cycles = Math.max(1, Math.round(cfg.cycles));
  const count = clamp(Math.round(cfg.count), 4, 32);
  const sz = clamp(cfg.size, 1.2, 5);
  const rng = mulberry32(cfg.seed + 31);

  // Soft breathing ground halo
  const haloY = cy + rx * 0.55;
  const haloRy = Math.max(4, rx * 0.3);
  const breathe = 0.92 + 0.1 * Math.sin(phase * Math.PI * 2 * cycles);
  for (let i = 0; i < 40; i++) {
    const a = (i / 40) * Math.PI * 2;
    const behind = Math.sin(a) < 0 ? 1 : 0;
    const x = cx + Math.cos(a) * rx * breathe;
    const y = haloY + Math.sin(a) * haloRy * breathe;
    surf.put(x, y, behind ? 2 : 4, 0, -1, -1, behind);
  }

  // Rising pixel plus signs & sparkles
  const riseH = rx * 1.75;
  for (let k = 0; k < count; k++) {
    const p0 = rng();
    const xOff = (rng() * 2 - 1) * rx * 0.85;
    const isCross = k % 2 === 0;
    const behind = rng() < 0.35 ? 1 : 0;
    const p = fract(p0 + phase * cycles);
    const fade = Math.sin(p * Math.PI);
    if (fade < 0.1) continue;

    const px = cx + xOff + Math.sin((p + p0) * Math.PI * 2) * 2.2;
    const py = haloY - p * riseH;
    const lv = Math.round(clamp(2 + fade * 4 - (behind ? 1 : 0), 2, 6));
    if (isCross) {
      drawPlus(surf, px, py, Math.max(1, sz * 0.85 * fade), lv, behind);
    } else {
      surf.disk(px, py, Math.max(0.9, sz * 0.5 * fade), lv, 0, -1, behind);
    }
    if (!behind && fade > 0.5) surf.addLight(px, py, sz * 2.1, 0.32 * fade);
  }
}

// @section render_emitter_frame | 渲染无缝循环状态发射器单帧
export function renderEmitterFrame(surf, layer, frame, frameCount, motionCurve = null) {
  const cfg = { ...EMITTER_DEFAULTS, ...(layer.emitter || layer) };
  cfg.seed = layer.seed || cfg.seed || 409;
  const N = Math.max(1, frameCount || 24);
  const phase = ((frame % N) + N) % N / N;

  // Seamless ping-pong patrol along custom motion curve when enabled
  const m = cfg.motion || layer.motion;
  const validMotionPts = Array.isArray(m?.points) && m.points.length === 4
    && m.points.every(p => Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (m?.enabled && validMotionPts) {
    const curve = motionCurve || new ArcCurve(m.points);
    const cyc = Math.max(1, Math.round(cfg.cycles || 1));
    const u = 0.5 - 0.5 * Math.cos(phase * Math.PI * 2 * cyc);
    const pt = curve.at(u);
    cfg.center = [pt.x, pt.y];
  }

  switch (cfg.pattern) {
    case "shield": renderShield(surf, cfg, phase); break;
    case "rise": renderRise(surf, cfg, phase); break;
    case "frost": renderFrost(surf, cfg, phase); break;
    case "heal": renderHeal(surf, cfg, phase); break;
    case "orbit":
    default: renderOrbit(surf, cfg, phase); break;
  }

  surf.addDarkRim(3);

  return {
    headX: cfg.center[0],
    headY: cfg.center[1],
    dirX: 0,
    dirY: -1,
    speed: 0.35,
    area: clamp(cfg.radius / 42, 0.25, 0.9),
    impact: 0
  };
}
