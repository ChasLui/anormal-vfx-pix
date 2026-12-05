/**
 * Projectile travel & ribbon-trail pixel renderer (Phase 2).
 * Supports 4 warhead shapes (orb, arrow, bolt, shard), 3 trajectories (linear, arc, wave),
 * texture-modulated tapered trail, and deterministic arrival impact telemetry.
 */
import { clamp, lerp, easeOutCubic, easeInOutCubic, fbm2, mulberry32 } from "./math.js";
import { ArcCurve } from "./bezier.js";

export const PROJECTILE_DEFAULTS = {
  name: "弹道飞行",
  shape: "orb",       // orb | arrow | bolt | shard
  path: "arc",        // linear | arc | wave | curve
  easing: "linear",   // linear | accel | easeOut | easeInOut
  start: [18, 66],
  end: [108, 64],
  arcHeight: 18,
  waveAmp: 10,
  waveCycles: 2,
  frameStart: 1,
  frameEnd: 15,
  headRadius: 6,
  trailLen: 0.42,
  seed: 203,
  motion: {
    enabled: false,
    points: [[18, 66], [46, 36], [82, 36], [108, 64]],
    easing: "linear"
  }
};

// @section apply_easing | 计算弹道轨迹缓动进度
function applyEasing(u, easing) {
  const t = clamp(u, 0, 1);
  if (easing === "accel") return t * t;
  if (easing === "easeOut") return easeOutCubic(t);
  if (easing === "easeInOut") return easeInOutCubic(t);
  return t;
}

// @section eval_point_into | 零分配求弹道轨迹位置并写入输出对象
function evalPointInto(x0, y0, dx, dy, nx, ny, pathKind, arcH, waveAmp, waveCyc, rawU, arcCurve, out, tmpPt = null) {
  const u = clamp(rawU, 0, 1);
  if (arcCurve) {
    const pt = tmpPt || { x: 0, y: 0, tx: 0, ty: 0 };
    arcCurve.atInto(u, pt);
    out.x = pt.x;
    out.y = pt.y;
    return out;
  }
  let x = x0 + dx * u;
  let y = y0 + dy * u;
  if (pathKind === "arc") {
    y -= 4 * u * (1 - u) * arcH;
  } else if (pathKind === "wave") {
    const env = Math.sin(u * Math.PI);
    const off = Math.sin(u * Math.PI * 2 * waveCyc) * waveAmp * env;
    x += nx * off;
    y += ny * off;
  }
  out.x = x;
  out.y = y;
  return out;
}

// @section eval_point_and_tangent | 零分配同时求弹道位置与单位切向量
function evalPointAndTangent(x0, y0, dx, dy, nx, ny, pathKind, arcH, waveAmp, waveCyc, rawU, arcCurve, out, tmpA = null, tmpB = null) {
  const u = clamp(rawU, 0, 1);
  if (arcCurve) {
    arcCurve.atInto(u, out);
    return out;
  }
  const a = tmpA || { x: 0, y: 0 };
  const b = tmpB || { x: 0, y: 0 };
  evalPointInto(x0, y0, dx, dy, nx, ny, pathKind, arcH, waveAmp, waveCyc, u, null, out);
  const eps = 0.015;
  evalPointInto(x0, y0, dx, dy, nx, ny, pathKind, arcH, waveAmp, waveCyc, Math.max(0, u - eps), null, a);
  evalPointInto(x0, y0, dx, dy, nx, ny, pathKind, arcH, waveAmp, waveCyc, Math.min(1, u + eps), null, b);
  const tdx = b.x - a.x;
  const tdy = b.y - a.y;
  const l = Math.max(1e-4, Math.sqrt(tdx * tdx + tdy * tdy));
  out.tx = tdx / l;
  out.ty = tdy / l;
  return out;
}

// @section eval_projectile_point | 按直线/弧线/波浪/曲线求弹道位置
export function evalProjectilePoint(cfg, rawU, arcCurve = null) {
  const u = clamp(rawU, 0, 1);
  if (arcCurve) {
    const pt = arcCurve.atInto(u, { x: 0, y: 0, tx: 0, ty: 0 });
    return [pt.x, pt.y];
  }
  const st = cfg.start || PROJECTILE_DEFAULTS.start;
  const en = cfg.end || PROJECTILE_DEFAULTS.end;
  const x0 = st[0], y0 = st[1], x1 = en[0], y1 = en[1];
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.max(1, Math.sqrt(dx * dx + dy * dy));
  const pt = { x: 0, y: 0 };
  evalPointInto(x0, y0, dx, dy, -dy / len, dx / len, cfg.path, cfg.arcHeight ?? 18, cfg.waveAmp ?? 10, cfg.waveCycles ?? 2, u, null, pt);
  return [pt.x, pt.y];
}

// @section draw_warhead | 按造型绘制弹头白模与局域光晕
function drawWarhead(surf, shape, cx, cy, tx, ty, r, frame, seed) {
  const nx = -ty;
  const ny = tx;
  const fx = tx;
  const fy = ty;

  if (shape === "orb") {
    surf.disk(cx, cy, r + 0.8, 2, fx, fy);
    surf.disk(cx, cy, r * 0.78, 4, fx, fy);
    surf.disk(cx + tx * r * 0.18, cy + ty * r * 0.18, Math.max(1.4, r * 0.48), 6, fx, fy);
    surf.addLight(cx, cy, r * 2.5, 0.95);
    return;
  }

  if (shape === "arrow") {
    const shaftLen = r * 2.4;
    const tipX = cx + tx * (r * 0.9);
    const tipY = cy + ty * (r * 0.9);
    const tailX = cx - tx * shaftLen;
    const tailY = cy - ty * shaftLen;
    // Shaft
    for (let k = 0; k <= 16; k++) {
      const t = k / 16;
      const px = lerp(tailX, tipX, t);
      const py = lerp(tailY, tipY, t);
      surf.disk(px, py, Math.max(1, r * 0.24), t > 0.55 ? 5 : 3, fx, fy);
    }
    // Arrowhead barbs
    const headLen = r * 1.45;
    const wingW = r * 0.82;
    for (let s = 0; s <= 12; s++) {
      const t = s / 12;
      const px = tipX - tx * headLen * t;
      const py = tipY - ty * headLen * t;
      const halfW = wingW * t;
      const steps = Math.max(1, Math.ceil(halfW * 2));
      for (let w = -steps; w <= steps; w++) {
        const frac = w / Math.max(1, steps);
        const lv = Math.abs(frac) < 0.35 ? 6 : (Math.abs(frac) < 0.7 ? 4 : 2);
        surf.put(px + nx * halfW * frac, py + ny * halfW * frac, lv, fx, fy);
      }
    }
    // Tail fletching
    for (let s = 0; s <= 5; s++) {
      const t = s / 5;
      const fx0 = tailX + tx * (r * 0.7 * (1 - t));
      const fy0 = tailY + ty * (r * 0.7 * (1 - t));
      surf.put(fx0 + nx * (r * 0.65 * t), fy0 + ny * (r * 0.65 * t), 4, fx, fy);
      surf.put(fx0 - nx * (r * 0.65 * t), fy0 - ny * (r * 0.65 * t), 4, fx, fy);
    }
    surf.addLight(tipX, tipY, r * 2.1, 0.8);
    return;
  }

  if (shape === "bolt") {
    // Stretched high-velocity diamond bolt
    const lenF = r * 1.35;
    const lenB = r * 2.1;
    const halfW = r * 0.62;
    const steps = Math.max(8, Math.ceil((lenF + lenB) * 1.5));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const along = lerp(-lenB, lenF, t);
      const profile = t < 0.62 ? (t / 0.62) : ((1 - t) / 0.38);
      const w = halfW * Math.pow(clamp(profile, 0, 1), 0.75);
      const bx = cx + tx * along;
      const by = cy + ty * along;
      const ws = Math.max(1, Math.ceil(w * 1.5));
      for (let j = -ws; j <= ws; j++) {
        const wf = j / Math.max(1, ws);
        const core = 1 - Math.abs(wf);
        const lv = core > 0.6 && t > 0.4 ? 6 : (core > 0.3 ? 4 : 2);
        surf.put(bx + nx * w * wf, by + ny * w * wf, lv, fx, fy);
      }
    }
    surf.addLight(cx, cy, r * 2.2, 0.85);
    return;
  }

  // shard: jagged crystalline lance
  const rng = mulberry32(seed + frame * 13);
  const lenF = r * 1.65;
  const lenB = r * 1.5;
  const steps = Math.max(8, Math.ceil((lenF + lenB) * 1.5));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const along = lerp(-lenB, lenF, t);
    const prof = t < 0.45 ? (t / 0.45) : ((1 - t) / 0.55);
    const jitter = 0.82 + 0.36 * fbm2(t * 5, frame * 0.2, seed);
    const w = r * 0.78 * prof * jitter;
    const bx = cx + tx * along;
    const by = cy + ty * along;
    const ws = Math.max(1, Math.ceil(w * 1.5));
    for (let j = -ws; j <= ws; j++) {
      const wf = j / Math.max(1, ws);
      const lv = Math.abs(wf) < 0.25 ? 6 : (Math.abs(wf) < 0.65 ? 5 : 3);
      surf.put(bx + nx * w * wf, by + ny * w * wf, lv, fx, fy);
    }
  }
  // Small orbiting crystal chips
  for (let c = 0; c < 3; c++) {
    const a = c * 2.1 + frame * 0.35;
    const ox = cx - tx * (r * 0.5 + c * 2) + nx * Math.sin(a) * (r * 0.9);
    const oy = cy - ty * (r * 0.5 + c * 2) + ny * Math.sin(a) * (r * 0.9);
    surf.disk(ox, oy, 1.1 + rng() * 0.4, 5, fx, fy);
  }
  surf.addLight(cx, cy, r * 2.0, 0.78);
}

// @section render_projectile_frame | 渲染弹道单帧拖尾、弹头与发射闪光（零分配采样与内联像素直写）
export function renderProjectileFrame(surf, layer, tex, frame, motionCurve = null) {
  const src = layer.projectile || layer;
  const fStart = src.frameStart ?? PROJECTILE_DEFAULTS.frameStart;
  const fEnd = Math.max(fStart + 1, src.frameEnd ?? PROJECTILE_DEFAULTS.frameEnd);
  if (frame < fStart || frame > fEnd) return null;

  const motionCfg = src.motion ?? PROJECTILE_DEFAULTS.motion;
  const pathKind = src.path ?? PROJECTILE_DEFAULTS.path;
  const validMotionPts = Array.isArray(motionCfg?.points) && motionCfg.points.length === 4
    && motionCfg.points.every(p => Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  const useCurve = (pathKind === "curve" || motionCfg?.enabled) && validMotionPts;
  const arcCurve = useCurve ? (motionCurve || new ArcCurve(motionCfg.points)) : null;

  const span = Math.max(1, fEnd - fStart);
  const rawU = clamp((frame - fStart) / span, 0, 1);
  const baseEasing = src.easing ?? PROJECTILE_DEFAULTS.easing;
  const easing = useCurve ? (motionCfg?.easing || baseEasing) : baseEasing;
  const uHead = applyEasing(rawU, easing);
  const trailLen = clamp(src.trailLen ?? PROJECTILE_DEFAULTS.trailLen, 0.04, 0.9);
  const uTail = Math.max(0, uHead - trailLen);
  const headR = clamp(src.headRadius ?? PROJECTILE_DEFAULTS.headRadius, 2.5, 16);
  const seed = layer.seed || src.seed || PROJECTILE_DEFAULTS.seed;

  const stPt = src.start || PROJECTILE_DEFAULTS.start;
  const enPt = src.end || PROJECTILE_DEFAULTS.end;
  const x0 = stPt[0], y0 = stPt[1];
  const dx0 = enPt[0] - x0, dy0 = enPt[1] - y0;
  const len0 = Math.max(1, Math.sqrt(dx0 * dx0 + dy0 * dy0));
  const nx0 = -dy0 / len0, ny0 = dx0 / len0;
  const arcH = src.arcHeight ?? PROJECTILE_DEFAULTS.arcHeight;
  const waveAmp = src.waveAmp ?? PROJECTILE_DEFAULTS.waveAmp;
  const waveCyc = src.waveCycles ?? PROJECTILE_DEFAULTS.waveCycles;

  // 1. Render tapered ribbon trail from tail to head
  const samples = Math.max(14, Math.ceil(trailLen * 64));
  const hasTex = Boolean(tex && typeof tex.sample === "function");
  const isPositionalTex = hasTex && tex.sample.length >= 2;

  const { w, h, level, tint, zone: zoneArr, flowX, flowY, ucoord, activeTint } = surf;
  const wm1 = w - 1, hm1 = h - 1;
  let fMinY = h, fMaxY = -1;
  let uMinY = h, uMaxY = -1;
  const f035 = frame * 0.35;
  const f09 = frame * 0.9;
  const seed51 = seed + 51;
  const ptOut = { x: 0, y: 0, tx: 0, ty: 0 };
  const tmpA = { x: 0, y: 0 };
  const tmpB = { x: 0, y: 0 };

  for (let i = 0; i <= samples; i++) {
    const k = i / samples; // 0 = tail tip, 1 = right behind head
    const u = lerp(uTail, uHead, k);
    evalPointAndTangent(x0, y0, dx0, dy0, nx0, ny0, pathKind, arcH, waveAmp, waveCyc, u, arcCurve, ptOut, tmpA, tmpB);
    const px = ptOut.x, py = ptOut.y, tx = ptOut.tx, ty = ptOut.ty;
    const nx = -ty, ny = tx;
    const halfW = headR * 0.85 * Math.pow(k, 0.75);
    const wSteps = Math.max(1, Math.ceil(halfW * 1.5));
    const kNoise = k * 6 - f035;
    const nxW = nx * halfW, nyW = ny * halfW;
    const hasFlow = Boolean(tx || ty);
    const crossW = halfW * 2;

    for (let j = -wSteps; j <= wSteps; j++) {
      const vNorm = j / wSteps; // -1..1
      const v01 = (vNorm + 1) * 0.5;
      const sx = px + nxW * vNorm;
      const sy = py + nyW * vNorm;

      let lv = 0;
      if (hasTex) {
        const dist = vNorm < 0 ? -vNorm : vNorm;
        const tc = { s: u, v: v01, rel: k, cross: crossW, life: rawU, erode: 0, reveal: 1, seed, frame, u: k, dist };
        const sampled = isPositionalTex ? tex.sample(k, v01, tc) : tex.sample(tc);
        if (sampled > 0) {
          lv = Math.round(clamp(sampled * (0.45 + 0.6 * k), 1, 5));
        }
      } else {
        const core = 1 - (vNorm < 0 ? -vNorm : vNorm);
        const n = fbm2(kNoise, vNorm * 2.5, seed, 2);
        const density = core * (0.45 + 0.65 * k) - (1 - k) * 0.25 * n;
        if (density > 0.14) {
          lv = Math.round(clamp(1 + density * 4.5, 1, 5));
        }
      }

      if (lv > 0) {
        const xi = Math.round(sx), yi = Math.round(sy);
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
            ucoord[idx] = k;
            if (yi < uMinY) uMinY = yi;
            if (yi > uMaxY) uMaxY = yi;
          }
        }
      }
    }

    // Occasional spark flecks trailing off the ribbon
    if (i % 4 === 0 && k > 0.12 && k < 0.92) {
      const rVal = fbm2(i * 1.7, f09, seed51, 2);
      if (rVal > 0.56) {
        const side = rVal > 0.72 ? 1 : -1;
        const off = halfW * (1.2 + (rVal - 0.5) * 2.4) * side;
        surf.put(px + nx * off, py + ny * off, k > 0.5 ? 5 : 3, tx, ty, k, 0);
      }
    }
  }
  if (fMinY < surf._fMinY) surf._fMinY = fMinY;
  if (fMaxY > surf._fMaxY) surf._fMaxY = fMaxY;
  if (uMinY < surf._uMinY) surf._uMinY = uMinY;
  if (uMaxY > surf._uMaxY) surf._uMaxY = uMaxY;

  // 2. Render warhead on top of trail
  evalPointAndTangent(x0, y0, dx0, dy0, nx0, ny0, pathKind, arcH, waveAmp, waveCyc, uHead, arcCurve, ptOut, tmpA, tmpB);
  const hx = ptOut.x, hy = ptOut.y, htx = ptOut.tx, hty = ptOut.ty;
  drawWarhead(surf, src.shape || PROJECTILE_DEFAULTS.shape, hx, hy, htx, hty, headR, frame, seed);

  // Subtle muzzle flash on launch frames
  if (frame <= fStart + 2) {
    evalPointInto(x0, y0, dx0, dy0, nx0, ny0, pathKind, arcH, waveAmp, waveCyc, 0, arcCurve, tmpA, ptOut);
    const mScale = 1 - (frame - fStart) / 3;
    surf.disk(tmpA.x, tmpA.y, headR * 0.95 * mScale, 5, htx, hty);
    surf.addLight(tmpA.x, tmpA.y, headR * 1.8 * mScale, 0.6 * mScale);
  }

  surf.addDarkRim(2);

  const impact = frame === fEnd ? 1 : (frame === fEnd - 1 ? 0.45 : 0);
  return {
    headX: hx,
    headY: hy,
    dirX: htx,
    dirY: hty,
    speed: clamp(1 - Math.abs(rawU - 0.5) * 0.4, 0.4, 1),
    area: clamp(headR / 10, 0.25, 1),
    impact
  };
}
