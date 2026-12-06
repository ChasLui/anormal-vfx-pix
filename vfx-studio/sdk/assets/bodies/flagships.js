/**
 * Flagship Boss-Tier White-Box VFX Bodies (Indexed 0..6, ZERO hardcoded RGB!)
 * Each body writes volumetric pixel silhouettes (surf.poly / surf.quadRibbon / surf.ring / surf.glint),
 * 2D velocity fields, dark-core vs hot-edge contrast, surf.addDarkRim(2) at end, and bespoke DSP audioFx().
 */
import { clamp, easeOutCubic, fbm2, lerp, mulberry32, smoothstep } from "../../core/math.js";
import { fastSin, fastTanh } from "../../audio/dsp_core.js";
import { sampleCatmullRom } from "../../core/custom-shape.js";

const outExpo = t => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * clamp(t)));
const inCubic = t => Math.pow(clamp(t), 3);

// Shared exact blueprint constants for Curve-to-VFX demonstration (100% pixel-locked!)
export const CELESTIAL_SWORD_BLUEPRINT = {
  fps: 24,
  frameCount: 52, // 2.167s full 3-phase epic
  curve1: {
    index: 1,
    mode: "freehand",
    points: [[18, 96], [10, 62], [24, 32], [64, 20]],
    frameStart: 0,
    frameEnd: 18,
    note: "左翼八柄飞剑冲天腾跃，向苍穹汇聚"
  },
  curve2: {
    index: 2,
    mode: "freehand",
    points: [[110, 96], [118, 62], [104, 32], [64, 20]],
    frameStart: 1,
    frameEnd: 19,
    note: "右翼八柄飞剑对称腾空，于天穹凝剑"
  },
  region3: {
    index: 3,
    mode: "ellipse",
    cx: 64,
    cy: 22,
    rx: 28,
    ry: 10,
    rotation: 0,
    frameStart: 10,
    frameEnd: 28,
    note: "苍穹凝剑光轮：十六剑合一锻造巨剑"
  },
  region4: {
    index: 4,
    mode: "ellipse",
    cx: 64,
    cy: 96,
    rx: 48,
    ry: 16,
    rotation: -0.279, // -16 deg
    frameStart: 24,
    frameEnd: 51,
    note: "巨剑斩落引爆倾斜-16°太虚剑阵与冲天光柱"
  }
};

// @section draw_rotated_ellipse_ring | 绘制支持虚线分段的旋转椭圆法阵光环
function drawRotatedEllipseRing(surf, cx, cy, rx, ry, rot, width, lvCore, lvMid, lvEdge, dashMod = 0, phase = 0) {
  const cosR = Math.cos(rot), sinR = Math.sin(rot);
  const steps = Math.max(48, Math.ceil((rx + ry) * 3.8));
  for (let i = 0; i < steps; i++) {
    const a = (i / steps) * Math.PI * 2 + phase;
    if (dashMod > 0 && ((Math.floor(((a - phase) / (Math.PI * 2)) * dashMod * 2) & 1) === 1)) continue;
    const ca = Math.cos(a), sa = Math.sin(a);
    const lx = ca * rx, ly = sa * ry;
    const px = cx + lx * cosR - ly * sinR;
    const py = cy + lx * sinR + ly * cosR;
    const nlx = ca / Math.max(1, rx), nly = sa / Math.max(1, ry);
    const nl = Math.hypot(nlx, nly) || 1;
    const nx = (nlx * cosR - nly * sinR) / nl;
    const ny = (nlx * sinR + nly * cosR) / nl;
    const hw = width * 0.5;
    const sw = Math.max(1, Math.ceil(width * 1.4));
    for (let j = -sw; j <= sw; j++) {
      const f = j / sw;
      const af = Math.abs(f);
      const lv = af < 0.35 ? lvCore : (af < 0.72 ? lvMid : lvEdge);
      surf.put(px + nx * f * hw, py + ny * f * hw, lv, -ny, nx);
    }
  }
}

// @section draw_pixel_sword | 沿指定切向绘制带剑格的像素飞剑白模
function drawPixelSword(surf, x, y, tx, ty, len, wid, lvBody = 5, lvCore = 6) {
  const nx = -ty, ny = tx;
  const tip = [x + tx * (len * 0.64), y + ty * (len * 0.64)];
  const shoulderL = [x - tx * (len * 0.16) + nx * wid, y - ty * (len * 0.16) + ny * wid];
  const shoulderR = [x - tx * (len * 0.16) - nx * wid, y - ty * (len * 0.16) - ny * wid];
  const pommel = [x - tx * (len * 0.44), y - ty * (len * 0.44)];
  surf.poly([tip, shoulderL, pommel, shoulderR], (px, py) => {
    const distAxis = Math.abs((px - x) * nx + (py - y) * ny);
    return distAxis < Math.max(0.75, wid * 0.38) ? lvCore : lvBody;
  }, tx, ty);
  const gx = x - tx * (len * 0.22), gy = y - ty * (len * 0.22);
  surf.line(gx - nx * (wid * 2.1), gy - ny * (wid * 2.1), gx + nx * (wid * 2.1), gy + ny * (wid * 2.1), 6);
}

// @section draw_sovereign_greatsword | 绘制带血槽、翼形护手与消散蚀刻的巨剑主体
function drawSovereignGreatsword(surf, cx, tipY, bladeLen, halfW, fadeU = 0, age = 0) {
  const guardY = tipY - bladeLen;
  const pommelY = guardY - 15;
  // Wide sculpted double-edged greatsword blade with glowing central fuller groove
  surf.poly([
    [cx, tipY],
    [cx - halfW, tipY - Math.min(20, bladeLen * 0.26)],
    [cx - halfW * 0.86, guardY],
    [cx + halfW * 0.86, guardY],
    [cx + halfW, tipY - Math.min(20, bladeLen * 0.26)]
  ], (px, py) => {
    if (fadeU > 0.12 && fbm2(px * 0.18, py * 0.18 - age * 7, 31) < fadeU * 1.18) return 0;
    const dx = Math.abs(px - cx) / Math.max(1, halfW);
    if (dx < 0.22) return 6; // razor blazing central fuller
    if (dx < 0.56) return 5;
    if (dx < 0.82) return 4;
    return 6; // blazing sharp outer bevel edge
  }, 0, 1);

  // Dark contrast shadow notch inside fuller ridge for massive metallic weight
  if (fadeU < 0.65) {
    surf.line(cx - halfW * 0.34, guardY + 4, cx - halfW * 0.28, tipY - 16, 2);
    surf.line(cx + halfW * 0.34, guardY + 4, cx + halfW * 0.28, tipY - 16, 2);
  }

  // Ornate swept winged crossguard
  const gw = halfW * 3.1 * (1 - fadeU * 0.35);
  surf.poly([
    [cx - gw, guardY - 4],
    [cx - gw * 0.45, guardY - 7],
    [cx, guardY - 3],
    [cx + gw * 0.45, guardY - 7],
    [cx + gw, guardY - 4],
    [cx + gw * 0.65, guardY + 4],
    [cx, guardY + 6],
    [cx - gw * 0.65, guardY + 4]
  ], (px, py) => {
    const d = Math.hypot((px - cx) * 0.4, py - guardY);
    return d < 4 ? 6 : (Math.abs(py - guardY) < 2.2 ? 5 : 3);
  }, 0, 1);

  // Hilt & blazing pommel gem
  surf.poly([
    [cx - 2.6, guardY - 4],
    [cx + 2.6, guardY - 4],
    [cx + 2.2, pommelY],
    [cx - 2.2, pommelY]
  ], 3, 0, 1);
  surf.disk(cx, pommelY - 1, 3.6 * (1 - fadeU * 0.5), 6);
  surf.disk(cx, guardY, 3.0 * (1 - fadeU * 0.5), 6);
}

// =========================================================================
// 1. CELESTIAL SWORD ARRAY (太虚万剑归宗·天剑斩)
//    Phase 1: 16 flying swords soar UPWARD along twin curves (#1, #2) to sky!
//    Phase 2: Converge inside Sky Forge Halo (#3) -> manifest Sovereign Greatsword!
//    Phase 3: Giant Greatsword CLEAVES DOWNWARD into -16° Ground Rune Array (#4)!
// =========================================================================
export const celestialSwordArray = {
  id: "celestial_sword_array",
  type: "body",
  archetype: "detached",
  name: "太虚万剑归宗",
  description: "十六柄飞剑沿双曲线冲天汇聚，苍穹凝结巨剑后一剑斩落引爆倾斜法阵",
  durationSec: 2.16,
  defaultPalette: "aurum",
  audio: { material: "steel" },
  // @section draw | 绘制太虚万剑归宗三阶段起剑、凝剑与斩落法阵
  draw(surf, t) {
    const bp = CELESTIAL_SWORD_BLUEPRINT;
    const sp1 = sampleCatmullRom(bp.curve1.points, 8);
    const sp2 = sampleCatmullRom(bp.curve2.points, 8);
    const sampleSp = (sp, s) => {
      const idxF = clamp(s, 0, 1) * (sp.length - 1);
      const i0 = Math.min(sp.length - 2, Math.floor(idxF));
      const f = idxF - i0;
      const a = sp[i0], b = sp[i0 + 1];
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const dl = Math.hypot(dx, dy) || 1;
      return { x: lerp(a[0], b[0], f), y: lerp(a[1], b[1], f), tx: dx / dl, ty: dy / dl };
    };

    const { cx: HX, cy: HY, rx: HRX, ry: HRY } = bp.region3; // Sky forge halo (64, 22)
    const { cx: GX, cy: GY, rx: GRX, ry: GRY, rotation: GROT } = bp.region4; // Ground array (64, 96, -16 deg)
    const cosG = Math.cos(GROT), sinG = Math.sin(GROT);
    const toGround = (lx, ly) => [GX + lx * cosG - ly * sinG, GY + lx * sinG + ly * cosG];

    let impact = 0;
    let headX = 64, headY = 64;

    // @section draw:launch_ring | 地面起剑微阵（0.00-0.68s）
    if (t < 0.72) {
      const u = clamp(t / 0.72);
      const fade = u > 0.65 ? smoothstep((u - 0.65) / 0.35) : 0;
      const sc = outExpo(clamp(t / 0.16));
      drawRotatedEllipseRing(surf, GX, GY + 2, 34 * sc, 10 * sc, GROT, 2.0 * (1 - fade), 5, 3, 2, 10, t * 3.2);
    }

    // @section draw:ascending_swords | 双曲线#1/#2 十六柄飞剑冲天汇聚（0.00-0.88s）
    for (let side = 0; side < 2; side++) {
      const sp = side === 0 ? sp1 : sp2;
      for (let k = 0; k < 8; k++) {
        const st = 0.02 + k * 0.048 + side * 0.024;
        const dur = 0.46;
        const u = (t - st) / dur;
        if (u <= 0 || u >= 1.04) continue;
        const prog = Math.pow(clamp(u), 1.18);
        const p = sampleSp(sp, prog);
        const pMid = sampleSp(sp, Math.max(0, prog - 0.10));
        const pTail = sampleSp(sp, Math.max(0, prog - 0.22));
        // Fan spread during ascent, snapping into pinpoint sky convergence at prog -> 1
        const spread = (1 - Math.pow(prog, 1.8)) * ((k % 3) - 1) * 7.0;
        const nx = -p.ty, ny = p.tx;
        const sx = p.x + nx * spread, sy = p.y + ny * spread;
        const mx = pMid.x + nx * spread * 0.9, my = pMid.y + ny * spread * 0.9;
        const tx0 = pTail.x + nx * spread * 0.7, ty0 = pTail.y + ny * spread * 0.7;

        surf.quadRibbon([tx0, ty0], [mx, my], [sx, sy], 0.4, 2.4, 1.5, 2, 4, 6, p.tx, p.ty);
        drawPixelSword(surf, sx, sy, p.tx, p.ty, 13 + (k % 2) * 3, 1.8, 4, 6);
        if (prog > 0.84) {
          surf.glint(HX + (side ? 4 : -4), HY, 9, 4);
        }
        headX = sx; headY = sy;
      }
    }

    // @section draw:sky_forge | 苍穹光轮#3 凝结天剑（0.38-1.18s）
    if (t >= 0.38 && t < 1.24) {
      const age = t - 0.38;
      const openU = outExpo(clamp(age / 0.28));
      const closeU = age > 0.64 ? smoothstep((age - 0.64) / 0.22) : 0;
      const sc = openU * (1 - closeU * 0.5);
      if (closeU < 0.95) {
        drawRotatedEllipseRing(surf, HX, HY, HRX * sc, HRY * sc, 0, 2.4, 6, 4, 2, 0, 0);
        drawRotatedEllipseRing(surf, HX, HY, HRX * 0.66 * sc, HRY * 0.66 * sc, 0, 1.6, 5, 3, 2, 8, -t * 4.2);
        // Converging energy streams pulling inward to sky forge
        for (let r = 0; r < 10; r++) {
          const ang = (r / 10) * Math.PI * 2 + t * 2.8;
          const dist = lerp(34, 4, clamp(age / 0.56));
          if (age < 0.58) {
            surf.line(HX + Math.cos(ang) * dist, HY + Math.sin(ang) * dist * 0.48, HX, HY, r % 2 === 0 ? 6 : 4);
          }
        }
        surf.addLight(HX, HY, 26 * sc, 0.72 * (1 - closeU));
      }

      // Manifesting Giant Sovereign Greatsword hovering high in the sky (0.56..1.10s)
      if (t >= 0.56 && t < 1.12) {
        const forgeU = outExpo(clamp((t - 0.56) / 0.34));
        const hoverY = lerp(52, 66, forgeU) + Math.sin((t - 0.56) * 18) * 1.2;
        const bladeL = lerp(24, 52, forgeU);
        const halfW = lerp(3.5, 7.6, forgeU);
        drawSovereignGreatsword(surf, 64, hoverY, bladeL, halfW, 0, age);

        // Apex gleam freeze right before cleave (0.98..1.12s)!
        if (t >= 0.96) {
          const gu = clamp((t - 0.96) / 0.14);
          const gl = Math.sin(gu * Math.PI);
          surf.glint(64, hoverY - bladeL * 0.5, 52 * gl, 18 * gl);
          surf.addLight(64, hoverY - 12, 34, 0.85 * gl);
        }
        headX = 64; headY = hoverY;
      }
    }

    // @section draw:giant_cleave | 天剑轰然斩落 + 巨型弧光壁 + 倾斜法阵#4 爆裂（1.10-2.16s）
    if (t >= 1.10) {
      const age = t - 1.10;
      const slamU = outExpo(clamp(age / 0.13));
      const fadeU = age < 0.54 ? 0 : smoothstep(clamp((age - 0.54) / 0.48));
      const tipY = lerp(64, GY + 5, slamU);
      const bladeL = lerp(56, 78, slamU);

      // Massive downward sweeping crescent sword-wall behind the plunging greatsword (1.10..1.52s)
      if (age < 0.46) {
        const wu = clamp(age / 0.46);
        const wFade = smoothstep(clamp((wu - 0.25) / 0.75));
        const sw = lerp(16, 2, wFade);
        surf.quadRibbon([30, 12], [64, 48], [64, tipY], sw * 0.4, sw * 1.25, sw * 0.5, 2, 4, 6, 0, 1);
        surf.quadRibbon([98, 12], [64, 48], [64, tipY], sw * 0.4, sw * 1.25, sw * 0.5, 2, 4, 6, 0, 1);
      }

      // Giant Sovereign Greatsword slammed deep into ground rune center
      if (fadeU < 0.92) {
        drawSovereignGreatsword(surf, GX, tipY, bladeL, lerp(8.8, 3.0, fadeU), fadeU, age);
      }

      // Ground Detonation on Impact (age >= 0.09s -> t = 1.19s!)
      if (age >= 0.09) {
        const bAge = age - 0.09;
        const bu = clamp(bAge / 0.92);
        const arrayOpen = outExpo(clamp(bAge / 0.18));
        const arrayFade = bAge < 0.52 ? 0 : smoothstep((bAge - 0.52) / 0.42);
        const spin = bAge * 3.1;

        // 1. Massive Tilted -16° Grand Rune Array (#4)
        if (arrayFade < 0.94) {
          const rx = GRX * lerp(0.35, 1.08, arrayOpen), ry = GRY * lerp(0.35, 1.08, arrayOpen);
          drawRotatedEllipseRing(surf, GX, GY, rx, ry, GROT, lerp(3.4, 1.2, arrayFade), arrayFade < 0.5 ? 6 : 4, 4, 2, 0, 0);
          drawRotatedEllipseRing(surf, GX, GY, rx * 0.78, ry * 0.78, GROT, 2.0, 5, 3, 2, 14, spin);
          drawRotatedEllipseRing(surf, GX, GY, rx * 0.45, ry * 0.45, GROT, 1.8, 6, 4, 2, 6, -spin * 1.6);

          // Inscribed rotating double triangle hexagram
          for (let tri = 0; tri < 2; tri++) {
            const vs = [];
            for (let k = 0; k < 3; k++) {
              const ang = spin * (tri ? -0.7 : 0.7) + (k / 3) * Math.PI * 2 + tri * Math.PI;
              vs.push(toGround(Math.cos(ang) * rx * 0.76, Math.sin(ang) * ry * 0.76));
            }
            for (let k = 0; k < 3; k++) surf.line(vs[k][0], vs[k][1], vs[(k + 1) % 3][0], vs[(k + 1) % 3][1], arrayFade < 0.45 ? 5 : 2);
          }
          for (let k = 0; k < 8; k++) {
            const ang = spin * 0.8 + (k / 8) * Math.PI * 2;
            const [px, py] = toGround(Math.cos(ang) * rx * 0.92, Math.sin(ang) * ry * 0.92);
            surf.disk(px, py, arrayFade < 0.4 ? 2.0 : 1.0, 6);
          }
        }

        // 2. Triple Expanding Tilted Shockwave Rings
        for (let ri = 0; ri < 3; ri++) {
          const ru = clamp((bAge - ri * 0.06) / 0.58);
          if (ru <= 0 || ru >= 0.92) continue;
          const rs = lerp(0.28, 1.38 - ri * 0.14, easeOutCubic(ru));
          drawRotatedEllipseRing(surf, GX, GY, GRX * rs, GRY * rs * 1.12, GROT, lerp(5.2 - ri, 0.9, ru), ru < 0.3 ? 6 : 4, 4, 2, 0, 0);
        }

        // 3. Sky-Splitting Turbulent Vertical Sword-Qi Pillar
        if (bu < 0.74) {
          const pW = lerp(24, 3, bu);
          const pH = lerp(34, 94, easeOutCubic(Math.min(1, bu * 2.1)));
          for (let y = Math.max(2, Math.floor(GY - pH)); y <= Math.min(surf.h - 3, Math.ceil(GY + 4)); y++) {
            const yf = clamp((GY - y) / Math.max(1, pH));
            const curW = pW * (0.48 + 0.52 * (1 - yf * 0.45));
            for (let x = Math.max(2, Math.floor(GX - curW)); x <= Math.min(surf.w - 3, Math.ceil(GX + curW)); x++) {
              const xf = Math.abs(x - GX) / Math.max(1, curW);
              const n = fbm2(x * 0.15, y * 0.11 + bAge * 12, 41);
              const val = (1 - xf) * (0.65 + 0.58 * n) * (1 - bu * 1.28);
              if (val < 0.22) continue;
              surf.putBehind(x, y, val > 0.72 ? 6 : (val > 0.5 ? 5 : (val > 0.32 ? 3 : 2)));
            }
          }
        }

        // 4. Blinding Ground Impact Cross-Flare + 22 Ascending Sword Shards
        if (bAge < 0.26) {
          const pop = Math.sin(clamp(bAge / 0.26) * Math.PI);
          surf.glint(GX, GY, 54 * pop, 32 * pop);
          surf.addLight(GX, GY, 44 * pop, 0.95 * pop);
        }
        const rng = mulberry32(888);
        for (let s = 0; s < 22; s++) {
          const ang = -Math.PI + rng() * Math.PI;
          const spd = 24 + rng() * 44;
          const sx = GX + Math.cos(ang) * spd * easeOutCubic(bu);
          const sy = GY + Math.sin(ang) * spd * 0.92 * easeOutCubic(bu) + bu * bu * 14;
          if (bu < 0.78) {
            surf.disk(sx, sy, lerp(2.2, 0.7, bu), bu < 0.35 ? 6 : 4, Math.cos(ang), Math.sin(ang));
          }
        }
        if (bAge < 0.18) impact = 1 - bAge / 0.18;
      }
      headX = GX; headY = GY;
    }

    surf.addDarkRim(2);
    const energy = clamp((t < 1.98 ? 0.72 : 0.12) + impact * 0.8);
    return { impact, energy, headX, headY, width: 28, maxWidth: 42, erode: clamp((t - 1.65) / 0.52), length: 112, head: clamp(t / 1.19) };
  },
  // @section audio_fx | 太虚万剑归宗全阶段音效合成（阻尼振荡器与几何衰减）
  audioFx(L, R, ctx) {
    const sr = ctx.sr, N = L.length;
    const TWO_PI = Math.PI * 2;
    const twoPiOverSr = TWO_PI / sr;
    const scale = [587.3, 659.3, 784.0, 880.0, 1046.5, 1174.7, 1318.5, 1568.0];
    // 1. 16 ascending steel sword-sings sweeping upward left/right into the sky!
    for (let side = 0; side < 2; side++) {
      for (let k = 0; k < 8; k++) {
        const t0 = 0.02 + k * 0.048 + side * 0.024;
        const pan = (side === 0 ? -0.78 : 0.78) * (1 - k * 0.09);
        const ang = ((pan + 1) * Math.PI) * 0.25;
        const gL = Math.cos(ang) * 0.095, gR = Math.sin(ang) * 0.095;
        const hz = scale[k] * (side ? 1.0 : 1.5);
        const s0 = Math.floor(t0 * sr), len = Math.floor(0.32 * sr);
        const iEnd = s0 + len < N ? len : N - s0;
        if (iEnd <= 0) continue;
        const envMul = Math.exp(-5.8 / len);
        const fBase = hz * 0.88, fStep = (hz * 0.36) / len;
        let fCur = fBase, envDec = 1, ph = 0;
        const inv70 = 1 / 70;
        for (let i = 0; i < iEnd; i++) {
          const env = (i < 70 ? i * inv70 : 1) * envDec;
          envDec *= envMul;
          ph += twoPiOverSr * fCur;
          fCur += fStep;
          const v = (fastSin(ph) * 0.62 + fastSin(ph * 2.38) * 0.25 + fastSin(ph * 3.89) * 0.13) * env;
          L[s0 + i] += v * gL; R[s0 + i] += v * gR;
        }
      }
    }
    // 2. Sky convergence choir shimmer (0.52..0.98s) — exact oscillators
    const f0 = Math.floor(0.52 * sr), fLen = Math.floor(0.46 * sr);
    const fEnd = f0 + fLen < N ? fLen : N - f0;
    if (fEnd > 0) {
      const wE = Math.PI / fLen, ceD = Math.cos(wE), seD = Math.sin(wE);
      const w1 = twoPiOverSr * 587.3, c1D = Math.cos(w1), s1D = Math.sin(w1);
      const w2 = twoPiOverSr * 880, c2D = Math.cos(w2), s2D = Math.sin(w2);
      const w3 = twoPiOverSr * 1174.7, c3D = Math.cos(w3), s3D = Math.sin(w3);
      let ce = 1, se = 0, c1 = 1, s1 = 0, c2 = 1, s2 = 0, c3 = 1, s3 = 0;
      for (let i = 0; i < fEnd; i++) {
        const v = (s1 + s2 * 0.8 + s3 * 0.6) * se * 0.08;
        L[f0 + i] += v * 0.96; R[f0 + i] += v * 1.04;
        let n = ce * ceD - se * seD; se = se * ceD + ce * seD; ce = n;
        n = c1 * c1D - s1 * s1D; s1 = s1 * c1D + c1 * s1D; c1 = n;
        n = c2 * c2D - s2 * s2D; s2 = s2 * c2D + c2 * s2D; c2 = n;
        n = c3 * c3D - s3 * s3D; s3 = s3 * c3D + c3 * s3D; c3 = n;
      }
    }
    // 3. Giant blade whistling cleave (1.09..1.20s) + cataclysmic ground impact & cathedral bell (1.19..2.12s)
    const c0 = Math.floor(1.09 * sr), cLen = Math.floor(0.12 * sr);
    const cEnd = c0 + cLen < N ? cLen : N - c0;
    let cLp = 0;
    if (cEnd > 0) {
      const wC = Math.PI / cLen, ccD = Math.cos(wC), scD = Math.sin(wC);
      let cc = 1, sc = 0;
      const cutStep = 0.34 / cLen;
      let cut = 0.08;
      for (let i = 0; i < cEnd; i++) {
        const wn = ctx.rng() * 2 - 1;
        cLp += (wn - cLp) * cut;
        cut += cutStep;
        const v = cLp * sc * 0.55;
        L[c0 + i] += v; R[c0 + i] += v;
        const n = cc * ccD - sc * scD; sc = sc * ccD + cc * scD; cc = n;
      }
    }
    const slamS = Math.floor(1.19 * sr), slamLen = Math.floor(0.95 * sr);
    const slamEnd = slamS + slamLen < N ? slamLen : N - slamS;
    if (slamEnd > 0) {
      let subPh = 0;
      const hzMul = Math.exp(-9.5 / sr), subEnvMul = Math.exp(-3.6 / sr);
      let hzDec = 112, subEnv = 0.68;
      // 4 damped cathedral bell oscillators
      const wb1 = twoPiOverSr * 293.66, db1 = Math.exp(-3.4 / sr), dr1 = Math.cos(wb1) * db1, di1 = Math.sin(wb1) * db1;
      const wb2 = twoPiOverSr * 587.33, db2 = Math.exp(-4.8 / sr), dr2 = Math.cos(wb2) * db2, di2 = Math.sin(wb2) * db2;
      const wb3 = twoPiOverSr * 1174.7, db3 = Math.exp(-7.2 / sr), dr3 = Math.cos(wb3) * db3, di3 = Math.sin(wb3) * db3;
      const wb4 = twoPiOverSr * 2349.3, db4 = Math.exp(-10.5 / sr), dr4 = Math.cos(wb4) * db4, di4 = Math.sin(wb4) * db4;
      let r1 = 0.26, m1 = 0, r2 = 0.24, m2 = 0, r3 = 0.18, m3 = 0, r4 = 0.11, m4 = 0;
      const inv35 = 1 / 35, inv25 = 1 / 25;
      for (let i = 0; i < slamEnd; i++) {
        subPh += twoPiOverSr * (hzDec + 32);
        hzDec *= hzMul;
        const sub = fastTanh(fastSin(subPh) * 2.0) * (i < 35 ? i * inv35 : 1) * subEnv;
        subEnv *= subEnvMul;
        const bell = (m1 + m2 + m3 + m4) * (i < 25 ? i * inv25 : 1);
        L[slamS + i] += sub + bell * 0.94;
        R[slamS + i] += sub + bell * 1.06;
        let nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
        nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
        nr = r3 * dr3 - m3 * di3; m3 = r3 * di3 + m3 * dr3; r3 = nr;
        nr = r4 * dr4 - m4 * di4; m4 = r4 * di4 + m4 * dr4; r4 = nr;
      }
    }
  }
};

// =========================================================================
// 2. HEAVENLY THUNDER DRAGON (天罚·九霄雷龙降世 — COLD OPEN SHOWSTOPPER!)
// =========================================================================
export const heavenlyThunderDragon = {
  id: "heavenly_thunder_dragon",
  type: "body",
  archetype: "detached",
  name: "九霄雷龙降世",
  description: "裂天黑云撕开苍穹，盘旋雷龙俯冲噬地引发 120ms 静默凝滞与通天雷柱爆裂",
  durationSec: 1.65,
  defaultPalette: "elem_thunder",
  audio: { material: "arc" },
  // @section draw | 绘制九霄雷龙破云俯冲、凝滞与通天雷柱爆裂
  draw(surf, t) {
    const GX = 64, GY = 96;
    const dragonPath = sampleCatmullRom([[78, 6], [34, 30], [94, 52], [44, 74], [GX, GY]], 10);
    const sampleD = s => {
      const idxF = clamp(s, 0, 1) * (dragonPath.length - 1);
      const i0 = Math.min(dragonPath.length - 2, Math.floor(idxF));
      const f = idxF - i0;
      const a = dragonPath[i0], b = dragonPath[i0 + 1];
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const dl = Math.hypot(dx, dy) || 1;
      return { x: lerp(a[0], b[0], f), y: lerp(a[1], b[1], f), tx: dx / dl, ty: dy / dl };
    };

    let impact = 0;
    let headX = GX, headY = 20;

    // @section draw:sky_rift | 苍穹黑云雷裂（0.00-0.55s）
    if (t < 0.58) {
      const u = outExpo(clamp(t / 0.18));
      const fade = t > 0.36 ? smoothstep((t - 0.36) / 0.22) : 0;
      const rw = 44 * u * (1 - fade * 0.4);
      surf.quadRibbon([64 - rw, 14], [64, 8], [64 + rw, 14], 1.5, 6.5 * (1 - fade), 1.5, 1, 4, 6);
      surf.addLight(64, 14, 24 * u, 0.65 * (1 - fade));
    }

    // @section draw:dragon_descent | 盘旋九霄雷龙俯冲（0.14-0.78s）
    if (t >= 0.14 && t < 0.80) {
      const age = t - 0.14;
      const isFreeze = t >= 0.66;
      const prog = isFreeze ? 1.0 : Math.pow(clamp(age / 0.52), 1.25);
      const tailProg = Math.max(0, prog - 0.64);
      const hp = sampleD(prog);
      headX = hp.x; headY = hp.y;

      // Sinuous armored dragon torso with jagged lightning scales
      const segs = 46;
      for (let i = 0; i <= segs; i++) {
        const f = i / segs; // 0 tail .. 1 neck
        const s = lerp(tailProg, prog, f);
        const p = sampleD(s);
        const nx = -p.ty, ny = p.tx;
        const wiggle = Math.sin(f * 16 - age * 28) * 2.2;
        const px = p.x + nx * wiggle, py = p.y + ny * wiggle;
        const hw = lerp(1.5, 7.2, Math.pow(f, 0.72));
        const sw = Math.max(2, Math.ceil(hw * 2.2));
        for (let j = -sw; j <= sw; j++) {
          const k = j / sw;
          const ak = Math.abs(k);
          const lv = ak < 0.28 ? 6 : (ak < 0.65 ? 5 : (ak < 0.88 ? 3 : 1));
          surf.put(px + nx * k * hw, py + ny * k * hw, lv, p.tx, p.ty);
        }
        // Sharp dorsal lightning spines along dragon back
        if (i % 5 === 0 && f > 0.18 && f < 0.94) {
          surf.poly([
            [px + nx * hw * 0.7, py + ny * hw * 0.7],
            [px + nx * (hw + 6.5) - p.tx * 5, py + ny * (hw + 6.5) - p.ty * 5],
            [px + nx * hw * 0.4 - p.tx * 5, py + ny * hw * 0.4 - p.ty * 5]
          ], 6, p.tx, p.ty);
        }
        if (i % 10 === 0) surf.addLight(px, py, hw + 5, 0.30);
      }

      // Sculpted Roaring Horned Dragon Head leading the plunge!
      const tx = hp.tx, ty = hp.ty, nx = -ty, ny = tx;
      // Upper skull & twin swept horns
      surf.poly([
        [headX + tx * 15, headY + ty * 15],
        [headX + tx * 3 + nx * 10, headY + ty * 3 + ny * 10],
        [headX - tx * 11 + nx * 12, headY - ty * 11 + ny * 12],
        [headX - tx * 6 + nx * 1, headY - ty * 6 + ny * 1]
      ], (x, y) => (Math.hypot(x - headX, y - headY) < 6 ? 6 : 5), tx, ty);
      // Sweeping thunder antlers
      surf.quadRibbon([headX - tx * 4 + nx * 8, headY - ty * 4 + ny * 8], [headX - tx * 18 + nx * 18, headY - ty * 18 + ny * 18], [headX - tx * 30 + nx * 12, headY - ty * 30 + ny * 12], 3.0, 2.2, 0.6, 2, 4, 6);
      surf.quadRibbon([headX - tx * 4 - nx * 5, headY - ty * 4 - ny * 5], [headX - tx * 18 - nx * 14, headY - ty * 18 - ny * 14], [headX - tx * 28 - nx * 10, headY - ty * 28 - ny * 10], 2.6, 1.8, 0.5, 2, 4, 6);
      // Open roaring lower jaw + glowing dark eye socket
      surf.poly([
        [headX + tx * 11 - nx * 4, headY + ty * 11 - ny * 4],
        [headX + tx * 1 - nx * 10, headY + ty * 1 - ny * 10],
        [headX - tx * 9 - nx * 6, headY - ty * 9 - ny * 6],
        [headX - tx * 2 - nx * 2, headY - ty * 2 - ny * 2]
      ], 4, tx, ty);
      surf.disk(headX + tx * 2 + nx * 4.5, headY + ty * 2 + ny * 4.5, 2.2, 1);
      surf.put(headX + tx * 3 + nx * 4.5, headY + ty * 3 + ny * 4.5, 6);

      // 120ms Dramatic Impact Hitstop Freeze (0.66..0.78s)!
      if (isFreeze) {
        const fu = clamp((t - 0.66) / 0.12);
        surf.glint(GX, GY, lerp(20, 60, fu), lerp(16, 46, fu));
        surf.disk(GX, GY, lerp(12, 4, fu), 1);
        surf.ring(GX, GY, lerp(16, 6, fu), lerp(16, 6, fu), 2.2, 6, 5, 4);
      }
    }

    // @section draw:thunder_detonation | 通天雷柱与碎裂大地冲击波（0.78-1.62s）
    if (t >= 0.78 && t < 1.63) {
      const age = t - 0.78;
      const u = clamp(age / 0.84);
      const fade = age < 0.30 ? 0 : smoothstep((age - 0.30) / 0.54);

      // Towering Jagged Lightning Pillar from top of screen to ground impact!
      if (fade < 0.92) {
        const colW = lerp(22, 2.5, fade);
        for (let y = 2; y <= GY + 4; y++) {
          const jag = (fbm2(y * 0.12, age * 14, 77) - 0.5) * 14;
          const cx = GX + jag;
          const hw = colW * (0.72 + 0.35 * fbm2(y * 0.18 + age * 10, 3.1, 19));
          for (let x = Math.max(2, Math.floor(cx - hw)); x <= Math.min(surf.w - 3, Math.ceil(cx + hw)); x++) {
            const xf = Math.abs(x - cx) / Math.max(1, hw);
            if (fade > 0.25 && fbm2(x * 0.18, y * 0.18 - age * 10, 93) < fade * 1.15) continue;
            const lv = xf < 0.34 ? 6 : (xf < 0.68 ? 5 : (xf < 0.88 ? 3 : 2));
            surf.put(x, y, lv, 0, 1);
          }
        }
        // 4 massive branching sky-to-ground lightning forks
        const rng = mulberry32(404 + Math.floor(age * 24) * 13);
        for (let f = 0; f < 4; f++) {
          const sgn = f % 2 === 0 ? -1 : 1;
          const y0 = 14 + f * 16;
          const mx = GX + sgn * (18 + rng() * 26);
          const my = y0 + 24 + rng() * 14;
          const ex = mx + sgn * (12 + rng() * 20);
          const ey = Math.min(118, my + 24 + rng() * 12);
          surf.quadRibbon([GX, y0], [mx, my], [ex, ey], 2.2 * (1 - fade), 1.4 * (1 - fade), 0.4, 2, 4, 6);
        }
      }

      // Triple Ground Perspective Shockwaves
      for (let r = 0; r < 3; r++) {
        const ru = clamp((age - r * 0.05) / 0.62);
        if (ru <= 0 || ru >= 0.92) continue;
        const radX = lerp(8, 58 - r * 8, easeOutCubic(ru));
        const radY = radX * 0.34;
        surf.ring(GX, GY, radX, radY, lerp(5.5 - r, 1.0, ru), ru < 0.32 ? 6 : 4, 4, 2,
          a => (fbm2(Math.cos(a) * 2.8, Math.sin(a) * 2.8 + age * 6, 51) - 0.5) * 6 * ru);
      }

      // Blinding impact star + 18 electrified flying earth shards
      if (age < 0.22) {
        const pop = Math.sin((age / 0.22) * Math.PI);
        surf.glint(GX, GY, 58 * pop, 38 * pop);
        surf.addLight(GX, GY, 48 * pop, 0.98 * pop);
      }
      const rng2 = mulberry32(555);
      for (let s = 0; s < 18; s++) {
        const ang = -Math.PI + rng2() * Math.PI;
        const spd = 24 + rng2() * 42;
        const sx = GX + Math.cos(ang) * spd * easeOutCubic(u);
        const sy = GY + Math.sin(ang) * spd * 0.88 * easeOutCubic(u) + u * u * 16;
        if (u < 0.78) surf.disk(sx, sy, lerp(2.4, 0.7, u), u < 0.35 ? 6 : 4, Math.cos(ang), Math.sin(ang));
      }
      if (age < 0.16) impact = 1 - age / 0.16;
      headX = GX; headY = GY;
    }

    surf.addDarkRim(2);
    const energy = clamp((t < 1.52 ? 0.78 : 0.14) + impact * 0.85);
    return { impact, energy, headX, headY, width: 28, maxWidth: 44, erode: clamp((t - 1.15) / 0.5), length: 118, head: clamp(t / 0.78) };
  },
  // @section audio_fx | 天雷降世龙吟与雷轰合成（分阶段振荡器加速）
  audioFx(L, R, ctx) {
    const sr = ctx.sr, N = L.length;
    const TWO_PI = Math.PI * 2;
    const twoPiOverSr = TWO_PI / sr;
    const invSr = 1 / sr;
    let ph = 0, lp = 0;
    const i1 = Math.min(N, Math.ceil(0.66 * sr));
    const i2 = Math.min(N, Math.ceil(0.78 * sr));
    // Phase 1: Descending thunder dragon roar (t < 0.66)
    const wEnv = (Math.PI * 0.92) / (0.66 * sr), ceD = Math.cos(wEnv), seD = Math.sin(wEnv);
    const wPan = (Math.PI * 2.5) / (0.66 * sr), cpD = Math.cos(wPan), spD = Math.sin(wPan);
    let ce = 1, se = 0, cp = 1, sp = 0;
    const inv066Sr = 1 / (0.66 * sr);
    for (let i = 0; i < i1; i++) {
      const u = i * inv066Sr;
      const hz = 260 - 192 * Math.pow(u, 1.3);
      ph += twoPiOverSr * hz;
      const wn = ctx.rng() * 2 - 1;
      lp += (wn - lp) * (0.06 + 0.20 * u);
      const v = (fastTanh(fastSin(ph) * 2.2) * 0.48 + lp * 0.62) * se * 0.45;
      const pan = sp * 0.65;
      const ang = ((pan + 1) * Math.PI) * 0.25;
      L[i] += v * fastSin(ang + Math.PI * 0.5);
      R[i] += v * fastSin(ang);
      let n = ce * ceD - se * seD; se = se * ceD + ce * seD; ce = n;
      n = cp * cpD - sp * spD; sp = sp * cpD + cp * spD; cp = n;
    }
    // Phase 2: 120ms tense high-voltage vacuum freeze (0.66 <= t < 0.78)
    const wHum = twoPiOverSr * 3200;
    const chD = Math.cos(wHum), shD = Math.sin(wHum);
    let ch = Math.cos(wHum * i1), sh = Math.sin(wHum * i1);
    for (let i = i1; i < i2; i++) {
      const v = sh * 0.035;
      L[i] += v; R[i] += v;
      const n = ch * chD - sh * shD; sh = sh * chD + ch * shD; ch = n;
    }
    // Phase 3: Cataclysmic thunderclap + sub pressure wave (t >= 0.78)
    const hzMul = Math.exp(-10.5 * invSr), subMul = Math.exp(-3.8 * invSr), clapMul = Math.exp(-5.2 * invSr);
    const dt0 = i2 * invSr - 0.78;
    let hzDec = 138 * Math.exp(-dt0 * 10.5);
    let subDec = 0.74 * Math.exp(-dt0 * 3.8);
    let clapDec = 0.58 * Math.exp(-dt0 * 5.2);
    for (let i = i2; i < N; i++) {
      const dt = i * invSr - 0.78;
      ph += twoPiOverSr * (hzDec + 30);
      hzDec *= hzMul;
      const atk = dt * 140;
      const sub = fastTanh(fastSin(ph) * 2.2) * (atk < 1 ? atk : 1) * subDec;
      subDec *= subMul;
      const wn = ctx.rng() * 2 - 1;
      const du = dt / 0.55;
      lp += (wn - lp) * (0.55 - 0.51 * (du < 0 ? 0 : (du > 1 ? 1 : du)));
      const clap = lp * clapDec;
      clapDec *= clapMul;
      L[i] += sub + clap * 0.96;
      R[i] += sub + clap * 1.04;
    }
  }
};

// =========================================================================
// 3. DRAGON FLAME CLEAVE (赤莲龙炎破 — BEFORE Surgical Edit)
// =========================================================================
// @section render_dragon_cleave_core | 渲染赤莲龙炎破基础版与狱炎阵增强版核心画布
function renderDragonCleaveCore(surf, t, enhanced = false) {
  const CX = 64, CY = enhanced ? 60 : 66;
  // @section draw:charge | 蓄焰凝核（0.00-0.22s）
  if (t < 0.22) {
    const u = clamp(t / 0.22);
    const r = lerp(3, 13, outExpo(u));
    surf.disk(26, 86, r, 4);
    surf.disk(26, 86, r * 0.58, 6);
    surf.disk(26, 86, r * 0.24, 1);
    surf.glint(26, 86, 18 * Math.sin(u * Math.PI), 11 * Math.sin(u * Math.PI));
    surf.addLight(26, 86, r * 2.2, 0.58 * u);
  }

  // @section draw:ground_array | [AI SURGICAL EDIT ADD-ON] 底部双层旋转狱炎莲阵（0.08-1.46s）
  if (enhanced && t >= 0.08 && t < 1.48) {
    const gAge = t - 0.08;
    const openU = outExpo(clamp(gAge / 0.22));
    const fadeU = gAge < 0.92 ? 0 : smoothstep((gAge - 0.92) / 0.48);
    const rx = 48 * openU, ry = 15 * openU;
    const spin = gAge * 3.4;
    if (fadeU < 0.94) {
      drawRotatedEllipseRing(surf, 64, 98, rx, ry, -0.14, lerp(3.4, 1.2, fadeU), 6, 4, 2, 0, 0);
      drawRotatedEllipseRing(surf, 64, 98, rx * 0.74, ry * 0.74, -0.14, 2.0, 5, 3, 2, 12, spin);
      // 8 blazing lotus flame petals orbiting the ground array
      const cosR = Math.cos(-0.14), sinR = Math.sin(-0.14);
      for (let k = 0; k < 8; k++) {
        const a = spin * 0.8 + (k / 8) * Math.PI * 2;
        const lx = Math.cos(a) * rx * 0.88, ly = Math.sin(a) * ry * 0.88;
        const px = 64 + lx * cosR - ly * sinR, py = 98 + lx * sinR + ly * cosR;
        surf.poly([
          [px, py - 9 * (1 - fadeU)],
          [px - 3.5, py + 1],
          [px, py + 3],
          [px + 3.5, py + 1]
        ], (x, y) => (y < py - 3 ? 6 : 4), 0, -1);
      }
      surf.addLight(64, 98, rx * 0.7, 0.55 * (1 - fadeU));
    }
  }

  // @section draw:flame_arc | 240° 龙炎巨斩主体与镂空焰浪（0.16-1.32s）
  let impact = 0;
  let headX = CX, headY = CY;
  if (t >= 0.16 && t < 1.34) {
    const age = t - 0.16;
    const headU = outExpo(clamp(age / 0.26));
    const tailU = age < 0.22 ? 0 : smoothstep(clamp((age - 0.22) / 0.92));
    const a0 = 2.45, a1 = -1.68;
    const R = enhanced ? 44 : 42;
    const steps = 88;
    const curHeadAng = lerp(a0, a1, headU);
    headX = CX + Math.cos(curHeadAng) * R;
    headY = CY + Math.sin(curHeadAng) * R * 0.80;

    for (let i = 0; i <= steps; i++) {
      const f = i / steps;
      const u = lerp(tailU, headU, f);
      if (u < 0 || u > 1) continue;
      const ang = lerp(a0, a1, u);
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const px0 = CX + ca * R, py0 = CY + sa * R * 0.80;
      const tx = sa, ty = -ca, nx = ca, ny = sa;
      const wave = fbm2(u * 6.5 - age * 3.8, f * 3.2, 23, 3);
      const baseW = enhanced ? 16.5 : 14.5;
      const halfW = (baseW * Math.pow(Math.sin(f * Math.PI), 0.52) * (0.55 + 0.65 * f)) * (1 - tailU * 0.62) * (0.72 + 0.62 * wave);
      if (halfW < 0.8) continue;

      const sw = Math.max(3, Math.ceil(halfW * 2.1));
      for (let j = 0; j <= sw; j++) {
        const k = (j / sw) * 2 - 1;
        const x = px0 + nx * (k * halfW);
        const y = py0 + ny * (k * halfW) - tailU * 8 * (1 - f);
        const cutout = fbm2(x * 0.14 - age * 4.5, y * 0.14 + age * 2.2, 57, 2);
        if (k < 0.25 && cutout < 0.34 + tailU * 0.42) continue;
        if (tailU > 0.35 && cutout < tailU * 0.82) continue;
        const distOut = (1 - k) * halfW;
        let lv;
        if (distOut < 2.2 && f > 0.25 && tailU < 0.55) lv = 6;
        else if (distOut < halfW * 0.48) lv = 5;
        else if (k > -0.1) lv = cutout > 0.58 ? 4 : 3;
        else lv = cutout > 0.55 ? 2 : 1;
        surf.put(x, y, lv, tx, ty);
      }
      if (i % 9 === 0 && tailU < 0.7) surf.addLight(px0, py0, halfW + 5, 0.28 * (1 - tailU * 0.8));
    }

    // Roaring dragon-head crest leading the slash tip
    if (age >= 0.04 && age < 0.62) {
      const dFade = smoothstep(clamp((age - 0.34) / 0.28));
      const tx = Math.sin(curHeadAng), ty = -Math.cos(curHeadAng);
      const nx = Math.cos(curHeadAng), ny = Math.sin(curHeadAng);
      const sc = lerp(enhanced ? 1.32 : 1.15, 0.4, dFade);
      surf.poly([
        [headX + tx * 17 * sc, headY + ty * 17 * sc],
        [headX + tx * 4 * sc + nx * 12 * sc, headY + ty * 4 * sc + ny * 12 * sc],
        [headX - tx * 13 * sc + nx * 15 * sc, headY - ty * 13 * sc + ny * 15 * sc],
        [headX - tx * 6 * sc + nx * 2 * sc, headY - ty * 6 * sc + ny * 2 * sc]
      ], (x, y) => (Math.hypot(x - headX, y - headY) < 6.5 * sc ? 6 : 5), tx, ty);
      surf.poly([
        [headX + tx * 12 * sc - nx * 4 * sc, headY + ty * 12 * sc - ny * 4 * sc],
        [headX + tx * 1 * sc - nx * 10 * sc, headY + ty * 1 * sc - ny * 10 * sc],
        [headX - tx * 10 * sc - nx * 6 * sc, headY - ty * 10 * sc - ny * 6 * sc],
        [headX - tx * 2 * sc - nx * 2 * sc, headY - ty * 2 * sc - ny * 2 * sc]
      ], 4, tx, ty);
      surf.disk(headX + tx * 2 * sc + nx * 5 * sc, headY + ty * 2 * sc + ny * 5 * sc, 2.1, 1);
      surf.put(headX + tx * 3 * sc + nx * 5 * sc, headY + ty * 3 * sc + ny * 5 * sc, 6);
      surf.quadRibbon(
        [headX - tx * 4 * sc + nx * 9 * sc, headY - ty * 4 * sc + ny * 9 * sc],
        [headX - tx * 22 * sc + nx * 19 * sc, headY - ty * 22 * sc + ny * 19 * sc],
        [headX - tx * 36 * sc + nx * 10 * sc, headY - ty * 36 * sc + ny * 10 * sc],
        3.4 * sc, 2.2 * sc, 0.5, 2, 4, 6, tx, ty
      );
      surf.addLight(headX, headY, 26 * sc, 0.78 * (1 - dFade));
    }

    // Enhanced AI-Edited Phoenix-Wing Cross Shockwave on Peak!
    if (enhanced && age >= 0.16 && age < 0.88) {
      const su = clamp((age - 0.16) / 0.72);
      const rad = lerp(8, 56, easeOutCubic(su));
      surf.ring(CX, CY, rad, rad * 0.78, lerp(4.8, 0.9, su), su < 0.35 ? 6 : 4, 4, 2);
      if (su < 0.35) {
        const pop = Math.sin((su / 0.35) * Math.PI);
        surf.glint(CX, CY, 52 * pop, 30 * pop);
      }
    }

    const rng = mulberry32(909);
    for (let e = 0; e < (enhanced ? 24 : 18); e++) {
      const eu = clamp((age - 0.12 - (e % 6) * 0.06) / 0.85);
      if (eu <= 0 || eu >= 1) continue;
      const ea = lerp(a0, a1, rng());
      const ex = CX + Math.cos(ea) * (R + (rng() - 0.5) * 20) + Math.sin(eu * 6 + e) * 5;
      const ey = CY + Math.sin(ea) * R * 0.80 - eu * (18 + rng() * 24);
      surf.disk(ex, ey, lerp(2.8, 0.6, eu), eu < 0.35 ? 6 : (eu < 0.7 ? 4 : 2), 0, -1);
    }
    if (age >= 0.10 && age < 0.28) impact = 1 - (age - 0.10) / 0.18;
  }

  surf.addDarkRim(2);
  const energy = clamp((t >= 0.16 && t < 1.22 ? 0.82 : 0.2) + impact * 0.7);
  return { impact, energy, headX, headY, width: 24, maxWidth: 36, erode: clamp((t - 0.82) / 0.58), length: 112, head: clamp((t - 0.16) / 0.35) };
}

export const dragonFlameCleave = {
  id: "dragon_flame_cleave",
  type: "body",
  archetype: "detached",
  name: "赤莲龙炎破",
  description: "聚焰蓄力后横扫 240° 龙首流火巨斩，暗核强对比与 FBM 镂空焰浪翻涌",
  durationSec: 1.45,
  defaultPalette: "elem_fire",
  audio: { material: "flame" },
  // @section draw | 绘制赤莲龙炎破标准版龙炎巨斩
  draw(surf, t) { return renderDragonCleaveCore(surf, t, false); },
  // @section audio_fx | 炎龙烈空斩火焰轰鸣与重击合成（递推加速）
  audioFx(L, R, ctx) {
    const sr = ctx.sr, N = L.length;
    const TWO_PI = Math.PI * 2;
    const invSr = 1 / sr, twoPiOverSr = TWO_PI / sr;
    let b0 = 0, lpL = 0, lpR = 0, subPh = 0;
    const panLeftAng = ((-0.75 + 1) * Math.PI) * 0.25;
    const panRightAng = ((0.78 + 1) * Math.PI) * 0.25;
    const gLLeft = Math.cos(panLeftAng), gRLeft = Math.sin(panLeftAng);
    const gLRight = Math.cos(panRightAng), gRRight = Math.sin(panRightAng);
    const dPanAng = ((1.53 * Math.PI) * 0.25) / (0.45 * sr);
    const cpD = Math.cos(dPanAng), spD = Math.sin(dPanAng);
    let gL = gLLeft, gR = gRLeft;
    const iPan0 = Math.ceil(0.14 * sr), iPan1 = Math.floor(0.59 * sr);
    const iSub0 = Math.ceil(0.24 * sr), iSub1 = Math.ceil(0.98 * sr);
    const iSw1 = Math.ceil(1.28 * sr);
    const hzMul = Math.exp(-8.5 * invSr), subMul = Math.exp(-4.4 * invSr);
    let hzDec = 0, subDec = 0;
    const wSw = Math.PI / (1.14 * sr), csD = Math.cos(wSw), ssD = Math.sin(wSw);
    let cs = 1, ss = 0;
    for (let i = 0; i < N; i++) {
      const t = i * invSr;
      const wn = ctx.rng() * 2 - 1;
      b0 = 0.96 * b0 + wn * 0.18;

      let sweep = 0;
      if (i >= iPan0 && i < iSw1) {
        if (i === iPan0) {
          const su = (t - 0.14) / 1.14;
          cs = Math.cos(su * Math.PI); ss = Math.sin(su * Math.PI);
          const pa = ((-0.75 + 1.53 * ((t - 0.14) / 0.45) + 1) * Math.PI) * 0.25;
          gL = Math.cos(pa); gR = Math.sin(pa);
        }
        sweep = ss > 0 ? ss : 0;
        const nc = cs * csD - ss * ssD; ss = ss * csD + cs * ssD; cs = nc;
      }
      if (i < iPan0) { gL = gLLeft; gR = gRLeft; }
      else if (i > iPan1) { gL = gLRight; gR = gRRight; }
      else if (i > iPan0) {
        const ng = gL * cpD - gR * spD; gR = gR * cpD + gL * spD; gL = ng;
      }

      const cut = sweep > 0 ? 0.04 + 0.24 * (Math.sqrt(sweep) * Math.sqrt(Math.sqrt(sweep))) : 0.04;
      lpL += (b0 * gL - lpL) * cut;
      lpR += (b0 * gR - lpR) * cut;

      let sub = 0;
      if (i >= iSub0 && i < iSub1) {
        const dt = t - 0.24;
        if (i === iSub0) {
          hzDec = 115 * Math.exp(-dt * 8.5);
          subDec = 0.52 * Math.exp(-dt * 4.4);
        }
        subPh += twoPiOverSr * (hzDec + 38);
        hzDec *= hzMul;
        const atk = dt * 80;
        sub = fastTanh(fastSin(subPh) * 1.9) * (atk < 1 ? atk : 1) * subDec;
        subDec *= subMul;
      }
      if (sweep > 0) {
        const swG = Math.pow(sweep, 0.65) * 0.72;
        L[i] += lpL * swG + sub;
        R[i] += lpR * swG + sub;
      } else if (sub !== 0) {
        L[i] += sub;
        R[i] += sub;
      }
    }
  }
};

export const dragonFlameCleavePro = {
  id: "dragon_flame_cleave_pro",
  type: "body",
  archetype: "detached",
  name: "赤莲龙炎破·狱炎阵",
  description: "AI 局部补丁升级版：叠加双层旋转焰莲阵、凰翼冲击波与钢刃共振重击",
  durationSec: 1.55,
  defaultPalette: "elem_fire",
  audio: { material: "flame" },
  // @section draw | 绘制赤莲龙炎破狱炎阵增强版巨斩
  draw(surf, t) { return renderDragonCleaveCore(surf, t, true); },
  // @section audio_fx | 炎龙烈空斩增强版金属共鸣尾音（阻尼振荡器）
  audioFx(L, R, ctx) {
    dragonFlameCleave.audioFx(L, R, ctx);
    // Surgical Audio Upgrade: fiery metallic chime resonance on impact (t=0.32s)
    const sr = ctx.sr, N = L.length, twoPiOverSr = (Math.PI * 2) / sr;
    const s0 = Math.floor(0.32 * sr), len = Math.floor(0.75 * sr);
    const iEnd = s0 + len < N ? len : N - s0;
    if (iEnd <= 0) return;
    const w1 = twoPiOverSr * 523.25, d1 = Math.exp(-4.5 / sr), dr1 = Math.cos(w1) * d1, di1 = Math.sin(w1) * d1;
    const w2 = twoPiOverSr * 1046.5, d2 = Math.exp(-7.0 / sr), dr2 = Math.cos(w2) * d2, di2 = Math.sin(w2) * d2;
    const w3 = twoPiOverSr * 1568.0, d3 = Math.exp(-9.5 / sr), dr3 = Math.cos(w3) * d3, di3 = Math.sin(w3) * d3;
    let r1 = 0.22, m1 = 0, r2 = 0.16, m2 = 0, r3 = 0.12, m3 = 0;
    const inv25 = 1 / 25;
    for (let i = 0; i < iEnd; i++) {
      const v = (m1 + m2 + m3) * (i < 25 ? i * inv25 : 1);
      L[s0 + i] += v * 0.94;
      R[s0 + i] += v * 1.06;
      let nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
      nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
      nr = r3 * dr3 - m3 * di3; m3 = r3 * di3 + m3 * dr3; r3 = nr;
    }
  }
};

// =========================================================================
// 4. SINGULARITY ECLIPSE (终焉奇点·天蚀崩界 — UPGRADED BOSS FINALE!)
// =========================================================================
export const singularityEclipse = {
  id: "singularity_eclipse",
  type: "body",
  archetype: "detached",
  name: "终焉奇点·天蚀崩界",
  description: "双极相对论喷流 + 28道流光坍缩入黑曜天蚀核 -> 140ms 静默凝滞 -> 维度碎裂爆裂",
  durationSec: 1.60,
  defaultPalette: "elem_void",
  audio: { material: "gravity" },
  // @section draw | 绘制终焉奇点引力坍缩、真空凝滞与维度碎裂
  draw(surf, t) {
    const CX = 64, CY = 64;
    let impact = 0;

    // @section draw:implosion | 28道流光引力坍缩与双极喷流（0.00-0.48s）
    if (t < 0.48) {
      const u = clamp(t / 0.48);
      const orbR = lerp(3, 18, easeOutCubic(u)) * (u > 0.78 ? lerp(1, 0.24, (u - 0.78) / 0.22) : 1);
      // Relativistic polar plasma jets at -32 deg & +148 deg
      const jetAng = -0.56, jca = Math.cos(jetAng), jsa = Math.sin(jetAng);
      const jetLen = lerp(12, 54, Math.sin(u * Math.PI));
      surf.quadRibbon([CX, CY], [CX + jca * jetLen * 0.5, CY + jsa * jetLen * 0.5], [CX + jca * jetLen, CY + jsa * jetLen], 4.2, 2.2, 0.5, 2, 4, 6);
      surf.quadRibbon([CX, CY], [CX - jca * jetLen * 0.5, CY - jsa * jetLen * 0.5], [CX - jca * jetLen, CY - jsa * jetLen], 4.2, 2.2, 0.5, 2, 4, 6);

      for (let k = 0; k < 28; k++) {
        const baseA = (k / 28) * Math.PI * 2 + u * 2.7;
        const rOuter = lerp(58, 12, Math.pow(u, 1.38)) * (0.82 + (k % 3) * 0.11);
        const rMid = rOuter * 0.56;
        const rIn = Math.max(2, orbR * 0.9);
        const p0 = [CX + Math.cos(baseA) * rOuter, CY + Math.sin(baseA) * rOuter];
        const p1 = [CX + Math.cos(baseA + 0.52) * rMid, CY + Math.sin(baseA + 0.52) * rMid];
        const p2 = [CX + Math.cos(baseA + 0.92) * rIn, CY + Math.sin(baseA + 0.92) * rIn];
        if (k % 2 === 0 || u > 0.25) surf.quadRibbon(p0, p1, p2, 0.4, 1.8, 2.4 * (1 - u * 0.35), 2, 4, 6);
      }
      surf.ring(CX, CY, orbR + 2.2, orbR + 2.2, 2.8, 6, 5, 3);
      surf.disk(CX, CY, Math.max(1.5, orbR), 1);
      surf.addLight(CX, CY, orbR * 2.2 + 8, 0.72 * u);
    }

    // @section draw:vacuum_freeze | 140ms 静默凝滞水平天蚀光刃（0.48-0.62s）
    else if (t < 0.62) {
      const u = clamp((t - 0.48) / 0.14);
      const pulse = Math.sin(u * Math.PI);
      surf.disk(CX, CY, lerp(6.0, 2.4, u), 1);
      surf.ring(CX, CY, lerp(8, 3.6, u), lerp(8, 3.6, u), 1.6, 6, 5, 4);
      surf.glint(CX, CY, lerp(18, 60, u), lerp(5, 14, pulse));
      surf.addLight(CX, CY, 22, 0.65);
    }

    // @section draw:shatter_detonation | 维度碎裂与四重冲击爆裂（0.62-1.56s）
    else if (t < 1.56) {
      const age = t - 0.62;
      const u = clamp(age / 0.94);
      const pop = outExpo(clamp(age / 0.08));
      const fade = age < 0.36 ? 0 : smoothstep(clamp((age - 0.36) / 0.58));

      for (let rIdx = 0; rIdx < 4; rIdx++) {
        const ra = clamp((age - rIdx * 0.042) / (0.72 - rIdx * 0.07));
        if (ra <= 0 || ra >= 0.92) continue;
        const rad = lerp(6, 60 - rIdx * 7, easeOutCubic(ra));
        const squash = rIdx === 1 ? 0.52 : (rIdx === 2 ? 0.78 : 1.0);
        surf.ring(
          CX, CY, rad, rad * squash,
          lerp(5.4 - rIdx * 0.8, 0.9, ra),
          ra < 0.3 ? 6 : 4, 4, 2,
          ang => (fbm2(Math.cos(ang) * 2.6 + rIdx * 5, Math.sin(ang) * 2.6 + age * 4.5, 71) - 0.5) * 7.2 * ra
        );
      }

      const rng = mulberry32(1337);
      for (let k = 0; k < 12; k++) {
        const ang = (k / 12) * Math.PI * 2 + (rng() - 0.5) * 0.18;
        const ca = Math.cos(ang), sa = Math.sin(ang), nx = -sa, ny = ca;
        const r0 = lerp(4, 22, easeOutCubic(u));
        const len = lerp(42, 10, fade) * (0.75 + rng() * 0.45) * pop;
        const wid = lerp(5.2, 1.0, fade);
        if (fade < 0.88 && len > 3) {
          surf.poly([
            [CX + ca * r0, CY + sa * r0],
            [CX + ca * (r0 + len * 0.45) + nx * wid, CY + sa * (r0 + len * 0.45) + ny * wid],
            [CX + ca * (r0 + len), CY + sa * (r0 + len)],
            [CX + ca * (r0 + len * 0.45) - nx * wid, CY + sa * (r0 + len * 0.45) - ny * wid]
          ], (px, py) => {
            const d = Math.hypot(px - CX, py - CY);
            if (fade > 0.2 && fbm2(px * 0.2, py * 0.2, 89) < fade * 1.15) return 0;
            return d < r0 + len * 0.35 ? 1 : (d > r0 + len * 0.70 ? 6 : 4);
          }, ca, sa);
        }
      }

      if (age < 0.38) {
        const cu = age / 0.38;
        surf.disk(CX, CY, lerp(18, 2, cu), 6);
        surf.disk(CX, CY, lerp(12, 1, cu), 1);
        surf.glint(CX, CY, 58 * (1 - cu), 40 * (1 - cu));
      }
      surf.addLight(CX, CY, 48 * (1 - fade), 0.98 * (1 - fade));
      if (age < 0.16) impact = 1 - age / 0.16;
    }

    surf.addDarkRim(2);
    const energy = clamp((t < 0.48 ? 0.6 : (t < 0.62 ? 0.15 : (t < 1.42 ? 0.92 : 0.1))) + impact * 0.65);
    return { impact, energy, headX: CX, headY: CY, width: 28, maxWidth: 46, erode: clamp((t - 1.05) / 0.55), length: 112, head: clamp(t / 0.62) };
  },
  // @section audio_fx | 奇点日蚀引力坍缩与晶碎共鸣合成（五模态阻尼振荡器）
  audioFx(L, R, ctx) {
    const sr = ctx.sr, N = L.length, TWO_PI = Math.PI * 2;
    const invSr = 1 / sr, twoPiOverSr = TWO_PI / sr;
    let ph1 = 0, ph2 = 0, lp = 0;
    const i1 = Math.min(N, Math.ceil(0.48 * sr));
    const i2 = Math.min(N, Math.ceil(0.62 * sr));
    // Phase 1: Gravitational implosion swell (t < 0.48)
    const inv048 = 1 / (0.48 * sr);
    const wEnv = (Math.PI * 0.92) * inv048, ceD = Math.cos(wEnv), seD = Math.sin(wEnv);
    let ce = 1, se = 0;
    for (let i = 0; i < i1; i++) {
      const u = i * inv048;
      const hz = 210 - 166 * Math.pow(u, 1.6);
      const shimmer = 420 + 1260 * (u * u);
      ph1 += twoPiOverSr * hz;
      ph2 += twoPiOverSr * shimmer;
      const v = (fastSin(ph1) * 0.70 + fastSin(ph2) * 0.30) * se * 0.45;
      L[i] += v; R[i] += v;
      const n = ce * ceD - se * seD; se = se * ceD + ce * seD; ce = n;
    }
    // Phase 2: Singularity freeze hum (0.48 <= t < 0.62)
    if (i2 > i1) {
      const wTone = twoPiOverSr * 2640, ctD = Math.cos(wTone), stD = Math.sin(wTone);
      let ct = Math.cos(wTone * i1), st = Math.sin(wTone * i1);
      const wE2 = Math.PI / (0.14 * sr), c2D = Math.cos(wE2), s2D = Math.sin(wE2);
      const u0 = (i1 * invSr - 0.48) / 0.14;
      let c2 = Math.cos(u0 * Math.PI), s2 = Math.sin(u0 * Math.PI);
      for (let i = i1; i < i2; i++) {
        const v = st * s2 * 0.035;
        L[i] += v; R[i] += v;
        let n = ct * ctD - st * stD; st = st * ctD + ct * stD; ct = n;
        n = c2 * c2D - s2 * s2D; s2 = s2 * c2D + c2 * s2D; c2 = n;
      }
    }
    // Phase 3: Eclipse burst + 5-mode crystalline shatter (t >= 0.62)
    if (i2 < N) {
      const dt0 = i2 * invSr - 0.62;
      const hzMul = Math.exp(-10.5 * invSr), subMul = Math.exp(-3.6 * invSr), crackMul = Math.exp(-8.8 * invSr);
      let hzDec = 134 * Math.exp(-dt0 * 10.5);
      let subDec = 0.75 * Math.exp(-dt0 * 3.6);
      let crackDec = 0.52 * Math.exp(-dt0 * 8.8);
      const ratios = [1, 1.57, 2.29, 3.41, 4.78];
      const dr = new Float64Array(5), di = new Float64Array(5), gr = new Float64Array(5), gm = new Float64Array(5);
      for (let r = 0; r < 5; r++) {
        const w = twoPiOverSr * 1760 * ratios[r];
        const decRate = 6.2 + r * 2.1;
        const ds = Math.exp(-decRate * invSr);
        dr[r] = Math.cos(w) * ds;
        di[r] = Math.sin(w) * ds;
        const amp = (0.15 / (1 + r * 0.68)) * Math.exp(-dt0 * decRate);
        const ph0 = TWO_PI * 1760 * ratios[r] * dt0;
        gr[r] = Math.cos(ph0) * amp;
        gm[r] = Math.sin(ph0) * amp;
      }
      let r0 = gr[0], m0 = gm[0], r1 = gr[1], m1 = gm[1], r2 = gr[2], m2 = gm[2], r3 = gr[3], m3 = gm[3], r4 = gr[4], m4 = gm[4];
      const dr0 = dr[0], di0 = di[0], dr1 = dr[1], di1 = di[1], dr2 = dr[2], di2 = di[2], dr3 = dr[3], di3 = di[3], dr4 = dr[4], di4 = di[4];
      for (let i = i2; i < N; i++) {
        const dt = i * invSr - 0.62;
        ph1 += twoPiOverSr * (hzDec + 30);
        hzDec *= hzMul;
        const atk = dt * 130;
        const sub = fastTanh(fastSin(ph1) * 2.2) * (atk < 1 ? atk : 1) * subDec;
        subDec *= subMul;
        const wn = ctx.rng() * 2 - 1;
        const du = dt / 0.48;
        lp += (wn - lp) * (0.48 - 0.44 * (du < 0 ? 0 : (du > 1 ? 1 : du)));
        const crack = lp * crackDec;
        crackDec *= crackMul;
        const glass = m0 + m1 + m2 + m3 + m4;
        L[i] += sub + crack * 0.95 + glass * 0.9;
        R[i] += sub + crack * 1.05 + glass * 1.1;
        let nr = r0 * dr0 - m0 * di0; m0 = r0 * di0 + m0 * dr0; r0 = nr;
        nr = r1 * dr1 - m1 * di1; m1 = r1 * di1 + m1 * dr1; r1 = nr;
        nr = r2 * dr2 - m2 * di2; m2 = r2 * di2 + m2 * dr2; r2 = nr;
        nr = r3 * dr3 - m3 * di3; m3 = r3 * di3 + m3 * dr3; r3 = nr;
        nr = r4 * dr4 - m4 * di4; m4 = r4 * di4 + m4 * dr4; r4 = nr;
      }
    }
  }
};

export const FLAGSHIP_BODIES = [
  heavenlyThunderDragon,
  celestialSwordArray,
  dragonFlameCleave,
  dragonFlameCleavePro,
  singularityEclipse
];
