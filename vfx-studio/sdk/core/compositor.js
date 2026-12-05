/**
 * Resolve white-box levels into crisp pixel RGBA (front / back buffers) with
 * per-tint additive Bayer 4x4 pixel glow (zero blurry alpha wash!).
 */
import { BAYER4 } from "./math.js";

// @section compose_surface | 白模分级合成前后景 RGBA（空行跳过与光晕行域剪枝）
export function composeSurface(surf, palettes, front, back, glow = 0.85) {
  const { w, h, level, tint, zone, light, lightTint, _level32, _light32 } = surf;
  const base = palettes[0];
  const hasGlow = glow > 0;
  const lMinY = surf._lMinY !== undefined ? surf._lMinY : 0;
  const lMaxY = surf._lMaxY !== undefined ? surf._lMaxY : h - 1;
  const hasLightBounds = lMaxY >= lMinY;
  const w4 = _level32 ? (w >> 2) : 0;
  const singlePal = palettes.length === 1;
  let wroteBack = false;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    const rowHasLight = hasLightBounds && y >= lMinY && y <= lMaxY;
    // Fast row skip via 32-bit scans when row has neither pixels nor light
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
            if (front[o + 3] === 0) {
              const L = li * glow;
              const Lc = L > 1.2 ? 1.2 : L;
              if (Lc > BAYER4[bayerRow | (x & 3)] + 0.14) {
                const gpal = singlePal ? base : (palettes[lightTint[i]] || base);
                const c = Lc > 0.85 ? gpal[4] : (Lc > 0.48 ? gpal[3] : gpal[2]);
                front[o] = c[0];
                front[o + 1] = c[1];
                front[o + 2] = c[2];
                front[o + 3] = Lc > 0.85 ? 215 : 145;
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
          if (front[o + 3] === 0) {
            const L = li * glow;
            const Lc = L > 1.2 ? 1.2 : L;
            if (Lc > BAYER4[bayerRow | (x & 3)] + 0.14) {
              const gpal = singlePal ? base : (palettes[lightTint[i]] || base);
              const c = Lc > 0.85 ? gpal[4] : (Lc > 0.48 ? gpal[3] : gpal[2]);
              front[o] = c[0];
              front[o + 1] = c[1];
              front[o + 2] = c[2];
              front[o + 3] = Lc > 0.85 ? 215 : 145;
            }
          }
        }
      }
    }
  }
  return wroteBack;
}
