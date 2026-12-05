/**
 * Resolve white-box levels into crisp pixel RGBA (front / back buffers) with
 * per-tint additive Bayer 4x4 pixel glow (zero blurry alpha wash!).
 * UKL-optimized with packed Uint32 palette writes, 4-pixel zero skipping,
 * and direct-blend compositing (`composeSurfaceOver`) for multi-layer clips.
 */
import { BAYER4 } from "./math.js";
import { wasmComposeCore } from "./wasm-pixel.js";

const IS_LE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const INV_255 = 1 / 255;
const BAYER4_TH = new Float64Array(16);
for (let i = 0; i < 16; i++) BAYER4_TH[i] = BAYER4[i] + 0.14;

// Scratch buffers for exact Uint8ClampedArray banker's rounding into packed Uint32
const _u8c = new Uint8ClampedArray(4);
const _u32c = new Uint32Array(_u8c.buffer);
const _palFront0 = new Uint32Array(7);
const _palBack0 = new Uint32Array(7);
const _palGlow0 = new Uint32Array(3); // [0]=lv2@145, [1]=lv3@145, [2]=lv4@215

// @section pack_rgba_clamped | 按 Uint8ClampedArray 舍入规则打包小端 32 位 RGBA
function packRgbaClamped(r, g, b, a) {
  _u8c[0] = r;
  _u8c[1] = g;
  _u8c[2] = b;
  _u8c[3] = a;
  return _u32c[0];
}

// @section pack_base_palette | 预打包单色板前景、背景与三档光晕 32 位色值
function packBasePalette(base) {
  for (let lv = 0; lv <= 6; lv++) {
    const c = base[lv];
    _palFront0[lv] = packRgbaClamped(c[0], c[1], c[2], 255);
    _palBack0[lv] = packRgbaClamped(c[0] * 0.72, c[1] * 0.72, c[2] * 0.72, 255);
  }
  const c2 = base[2], c3 = base[3], c4 = base[4];
  _palGlow0[0] = packRgbaClamped(c2[0], c2[1], c2[2], 145);
  _palGlow0[1] = packRgbaClamped(c3[0], c3[1], c3[2], 145);
  _palGlow0[2] = packRgbaClamped(c4[0], c4[1], c4[2], 215);
}

// @section blend_glow_over | 将半透明像素光晕按 Alpha-Over 混合至目标缓冲
function blendGlowOver(front, front32, i, sa, packed) {
  if ((front32[i] >>> 24) === 0) {
    front32[i] = packed;
    return;
  }
  const o = i << 2;
  const sr = packed & 255;
  const sg = (packed >>> 8) & 255;
  const sb = (packed >>> 16) & 255;
  const a = sa * INV_255;
  const da = front[o + 3] * INV_255;
  const da1a = da * (1 - a);
  const oa = a + da1a;
  const inv = 1 / oa;
  front[o] = (sr * a + front[o] * da1a) * inv;
  front[o + 1] = (sg * a + front[o + 1] * da1a) * inv;
  front[o + 2] = (sb * a + front[o + 2] * da1a) * inv;
  front[o + 3] = oa * 255;
}

// @section compose_core | 白模分级合成内核（支持覆盖写与直混 Alpha-Over）
function composeCore(surf, palettes, front, back, glow, blendOverMode) {
  const { w, h, level, tint, zone, light, lightTint, _level32, _light32 } = surf;
  const base = palettes[0];
  const hasGlow = glow > 0;
  const lMinY = surf._lMinY !== undefined ? surf._lMinY : 0;
  const lMaxY = surf._lMaxY !== undefined ? surf._lMaxY : h - 1;
  const hasLightBounds = lMaxY >= lMinY;
  const w4 = _level32 ? (w >> 2) : 0;
  const singlePal = palettes.length === 1;
  const use32 = IS_LE && front && (front.byteOffset & 3) === 0 && (!back || (back.byteOffset & 3) === 0);
  if (use32) {
    const wasmWroteBack = wasmComposeCore(surf, palettes, front, back, glow, blendOverMode);
    if (wasmWroteBack !== null) return wasmWroteBack;
  }
  let wroteBack = false;

  // @section compose_core:fast_single_pal | 单色板 32 位打包直写与 4 像素空块跳过快路径
  if (use32 && singlePal && _level32) {
    packBasePalette(base);
    const front32 = new Uint32Array(front.buffer, front.byteOffset, front.byteLength >> 2);
    const back32 = back ? new Uint32Array(back.buffer, back.byteOffset, back.byteLength >> 2) : null;
    const pF = _palFront0;
    const pB = _palBack0;
    const gLo32 = _palGlow0[0], gMid32 = _palGlow0[1], gHi32 = _palGlow0[2];
    const gc = base[4];
    const gc0 = gc[0], gc1 = gc[1], gc2 = gc[2];

    for (let y = 0; y < h; y++) {
      const row = y * w;
      const row4 = y * w4;
      const rowHasLight = hasLightBounds && y >= lMinY && y <= lMaxY;

      if (!rowHasLight) {
        // Unlit row: scan _level32 once and skip empty 4-pixel words
        for (let k = 0; k < w4; k++) {
          if (_level32[row4 + k] === 0) continue;
          const i0 = row + (k << 2);
          for (let j = 0; j < 4; j++) {
            const i = i0 + j;
            const lv = level[i];
            if (!lv) continue;
            const clv = lv > 6 ? 6 : lv;
            if (zone[i] === 1) {
              if (back32) { back32[i] = pB[clv]; wroteBack = true; }
            } else {
              front32[i] = pF[clv];
            }
          }
        }
        continue;
      }

      // Lit row: single pass over 4-pixel words (no double scan of _level32!)
      const bayerRow = (y & 3) << 2;
      if (!blendOverMode) {
        for (let k = 0; k < w4; k++) {
          const i0 = row + (k << 2);
          if (_level32[row4 + k] === 0) {
            if (!hasGlow) continue;
            if ((_light32[i0] | _light32[i0 + 1] | _light32[i0 + 2] | _light32[i0 + 3]) === 0) continue;
            const x0 = k << 2;
            for (let j = 0; j < 4; j++) {
              const i = i0 + j;
              const li = light[i];
              if (li > 0.08 && (front32[i] >>> 24) === 0) {
                const L = li * glow;
                const Lc = L > 1.2 ? 1.2 : L;
                if (Lc > BAYER4_TH[bayerRow | ((x0 + j) & 3)]) {
                  front32[i] = Lc > 0.85 ? gHi32 : (Lc > 0.48 ? gMid32 : gLo32);
                }
              }
            }
            continue;
          }
          const x0 = k << 2;
          for (let j = 0; j < 4; j++) {
            const i = i0 + j;
            const lv = level[i];
            if (lv) {
              const clv = lv > 6 ? 6 : lv;
              const li = light[i];
              if (zone[i] === 0) {
                if (clv < 2 || !(li > 0.4)) {
                  front32[i] = pF[clv];
                } else {
                  const lBoost = Math.min(0.22, (li - 0.4) * 0.18);
                  const c = base[clv];
                  const o = i << 2;
                  front[o] = c[0] + gc0 * lBoost;
                  front[o + 1] = c[1] + gc1 * lBoost;
                  front[o + 2] = c[2] + gc2 * lBoost;
                  front[o + 3] = 255;
                }
              } else if (back32) {
                wroteBack = true;
                if (clv < 2 || !(li > 0.4)) {
                  back32[i] = pB[clv];
                } else {
                  const lBoost = Math.min(0.22, (li - 0.4) * 0.18);
                  const c = base[clv];
                  const o = i << 2;
                  back[o] = c[0] * 0.72 + gc0 * lBoost;
                  back[o + 1] = c[1] * 0.72 + gc1 * lBoost;
                  back[o + 2] = c[2] * 0.72 + gc2 * lBoost;
                  back[o + 3] = 255;
                }
              }
            } else if (hasGlow) {
              const li = light[i];
              if (li > 0.08 && (front32[i] >>> 24) === 0) {
                const L = li * glow;
                const Lc = L > 1.2 ? 1.2 : L;
                if (Lc > BAYER4_TH[bayerRow | ((x0 + j) & 3)]) {
                  front32[i] = Lc > 0.85 ? gHi32 : (Lc > 0.48 ? gMid32 : gLo32);
                }
              }
            }
          }
        }
      } else {
        for (let k = 0; k < w4; k++) {
          const i0 = row + (k << 2);
          if (_level32[row4 + k] === 0) {
            if (!hasGlow) continue;
            if ((_light32[i0] | _light32[i0 + 1] | _light32[i0 + 2] | _light32[i0 + 3]) === 0) continue;
            const x0 = k << 2;
            for (let j = 0; j < 4; j++) {
              const i = i0 + j;
              const li = light[i];
              if (li > 0.08) {
                const L = li * glow;
                const Lc = L > 1.2 ? 1.2 : L;
                if (Lc > BAYER4_TH[bayerRow | ((x0 + j) & 3)]) {
                  if (Lc > 0.85) blendGlowOver(front, front32, i, 215, gHi32);
                  else if (Lc > 0.48) blendGlowOver(front, front32, i, 145, gMid32);
                  else blendGlowOver(front, front32, i, 145, gLo32);
                }
              }
            }
            continue;
          }
          const x0 = k << 2;
          for (let j = 0; j < 4; j++) {
            const i = i0 + j;
            const lv = level[i];
            if (lv) {
              const clv = lv > 6 ? 6 : lv;
              const li = light[i];
              if (zone[i] === 0) {
                if (clv < 2 || !(li > 0.4)) {
                  front32[i] = pF[clv];
                } else {
                  const lBoost = Math.min(0.22, (li - 0.4) * 0.18);
                  const c = base[clv];
                  const o = i << 2;
                  front[o] = c[0] + gc0 * lBoost;
                  front[o + 1] = c[1] + gc1 * lBoost;
                  front[o + 2] = c[2] + gc2 * lBoost;
                  front[o + 3] = 255;
                }
              } else if (back32) {
                wroteBack = true;
                if (clv < 2 || !(li > 0.4)) {
                  back32[i] = pB[clv];
                } else {
                  const lBoost = Math.min(0.22, (li - 0.4) * 0.18);
                  const c = base[clv];
                  const o = i << 2;
                  back[o] = c[0] * 0.72 + gc0 * lBoost;
                  back[o + 1] = c[1] * 0.72 + gc1 * lBoost;
                  back[o + 2] = c[2] * 0.72 + gc2 * lBoost;
                  back[o + 3] = 255;
                }
              }
            } else if (hasGlow) {
              const li = light[i];
              if (li > 0.08) {
                const L = li * glow;
                const Lc = L > 1.2 ? 1.2 : L;
                if (Lc > BAYER4_TH[bayerRow | ((x0 + j) & 3)]) {
                  if (Lc > 0.85) blendGlowOver(front, front32, i, 215, gHi32);
                  else if (Lc > 0.48) blendGlowOver(front, front32, i, 145, gMid32);
                  else blendGlowOver(front, front32, i, 145, gLo32);
                }
              }
            }
          }
        }
      }
    }
    return wroteBack;
  }

  // @section compose_core:general_path | 通用多色板与非对齐尺寸合成回退路径
  for (let y = 0; y < h; y++) {
    const row = y * w;
    const rowHasLight = hasLightBounds && y >= lMinY && y <= lMaxY;
    if (_level32) {
      const row4 = y * w4;
      let anyLevel = false;
      for (let k = 0; k < w4; k++) {
        if (_level32[row4 + k] !== 0) { anyLevel = true; break; }
      }
      if (!anyLevel) {
        if (!hasGlow || !rowHasLight) continue;
        let anyLight = false;
        for (let x = 0; x < w; x++) {
          if (_light32[row + x] !== 0) { anyLight = true; break; }
        }
        if (!anyLight) continue;
        const bayerRow = (y & 3) << 2;
        for (let x = 0; x < w; x++) {
          const i = row + x;
          const li = light[i];
          if (li > 0.08) {
            const o = i << 2;
            if (!blendOverMode && front[o + 3] !== 0) continue;
            const L = li * glow;
            const Lc = L > 1.2 ? 1.2 : L;
            if (Lc > BAYER4_TH[bayerRow | (x & 3)]) {
              const gpal = singlePal ? base : (palettes[lightTint[i]] || base);
              const c = Lc > 0.85 ? gpal[4] : (Lc > 0.48 ? gpal[3] : gpal[2]);
              const sa = Lc > 0.85 ? 215 : 145;
              if (!blendOverMode || front[o + 3] === 0) {
                front[o] = c[0];
                front[o + 1] = c[1];
                front[o + 2] = c[2];
                front[o + 3] = sa;
              } else {
                _u8c[0] = c[0];
                _u8c[1] = c[1];
                _u8c[2] = c[2];
                const a = sa * INV_255;
                const da = front[o + 3] * INV_255;
                const da1a = da * (1 - a);
                const oa = a + da1a;
                const inv = 1 / oa;
                front[o] = (_u8c[0] * a + front[o] * da1a) * inv;
                front[o + 1] = (_u8c[1] * a + front[o + 1] * da1a) * inv;
                front[o + 2] = (_u8c[2] * a + front[o + 2] * da1a) * inv;
                front[o + 3] = oa * 255;
              }
            }
          }
        }
        continue;
      }
    }

    const bayerRow = (y & 3) << 2;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      const lv = level[i];
      if (lv) {
        const o = i << 2;
        const pal = singlePal ? base : (palettes[tint[i]] || base);
        const c = pal[lv > 6 ? 6 : lv];
        const isBack = zone[i] === 1;
        const tgt = isBack ? back : front;
        if (!tgt) continue;
        if (isBack) wroteBack = true;
        const li = rowHasLight ? light[i] : 0;
        if (!isBack && (lv < 2 || li <= 0.4)) {
          tgt[o] = c[0];
          tgt[o + 1] = c[1];
          tgt[o + 2] = c[2];
          tgt[o + 3] = 255;
        } else {
          const k = isBack ? 0.72 : 1;
          const lBoost = lv >= 2 && li > 0.4 ? Math.min(0.22, (li - 0.4) * 0.18) : 0;
          const gc = (singlePal ? base : (palettes[lightTint[i]] || pal))[4];
          const r = c[0] * k + gc[0] * lBoost;
          const g = c[1] * k + gc[1] * lBoost;
          const b = c[2] * k + gc[2] * lBoost;
          tgt[o] = r < 0 ? 0 : (r > 255 ? 255 : r);
          tgt[o + 1] = g < 0 ? 0 : (g > 255 ? 255 : g);
          tgt[o + 2] = b < 0 ? 0 : (b > 255 ? 255 : b);
          tgt[o + 3] = 255;
        }
      } else if (hasGlow && rowHasLight) {
        const li = light[i];
        if (li > 0.08) {
          const o = i << 2;
          if (!blendOverMode && front[o + 3] !== 0) continue;
          const L = li * glow;
          const Lc = L > 1.2 ? 1.2 : L;
          if (Lc > BAYER4_TH[bayerRow | (x & 3)]) {
            const gpal = singlePal ? base : (palettes[lightTint[i]] || base);
            const c = Lc > 0.85 ? gpal[4] : (Lc > 0.48 ? gpal[3] : gpal[2]);
            const sa = Lc > 0.85 ? 215 : 145;
            if (!blendOverMode || front[o + 3] === 0) {
              front[o] = c[0];
              front[o + 1] = c[1];
              front[o + 2] = c[2];
              front[o + 3] = sa;
            } else {
              _u8c[0] = c[0];
              _u8c[1] = c[1];
              _u8c[2] = c[2];
              const a = sa * INV_255;
              const da = front[o + 3] * INV_255;
              const da1a = da * (1 - a);
              const oa = a + da1a;
              const inv = 1 / oa;
              front[o] = (_u8c[0] * a + front[o] * da1a) * inv;
              front[o + 1] = (_u8c[1] * a + front[o + 1] * da1a) * inv;
              front[o + 2] = (_u8c[2] * a + front[o + 2] * da1a) * inv;
              front[o + 3] = oa * 255;
            }
          }
        }
      }
    }
  }
  return wroteBack;
}

// @section compose_surface | 白模分级合成前后景 RGBA（覆写模式）
export function composeSurface(surf, palettes, front, back, glow = 0.85) {
  return composeCore(surf, palettes, front, back, glow, false);
}

// @section compose_surface_over | 白模分级直混合成前后景 RGBA（多图层零中间缓冲）
export function composeSurfaceOver(surf, palettes, front, back, glow = 0.85) {
  return composeCore(surf, palettes, front, back, glow, true);
}
