/**
 * Deterministic Seamless Tileable 4-Channel Noise Texture Baker (Zero External Dependencies).
 * Works identically in browser (WebGL Texture upload) and Node.js (PNG export).
 *   R = Periodic 4-octave tileable fBm
 *   G = Anisotropic directional flow streaks (blade winds / energy ribbons)
 *   B = Periodic cellular Voronoi ridge/crack field (lava fissures / arc cracks)
 *   A = Constant 255 (strictly opaque per NetEase K-114 rule)
 */
import { clamp, lerp } from "./math.js";

// @section tile_hash2 | 周期平铺二维整数确定性哈希
function tileHash2(ix, iy, period, seed) {
  const x = ((ix % period) + period) % period;
  const y = ((iy % period) + period) % period;
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed | 0, 982451653)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

// @section tile_value_noise | 周期平铺二维平滑值噪声
function tileValueNoise(u, v, period, seed) {
  const px = u * period;
  const py = v * period;
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fx = px - ix;
  const fy = py - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = tileHash2(ix, iy, period, seed);
  const b = tileHash2(ix + 1, iy, period, seed);
  const c = tileHash2(ix, iy + 1, period, seed);
  const d = tileHash2(ix + 1, iy + 1, period, seed);
  return lerp(lerp(a, b, ux), lerp(c, d, ux), uy);
}

// @section tile_fbm | 周期平铺多层分形布朗运动噪声
function tileFbm(u, v, basePeriod, octaves, seed) {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let p = basePeriod;
  for (let o = 0; o < octaves; o++) {
    sum += amp * tileValueNoise(u, v, p, seed + o * 31);
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / norm;
}

// @section tile_voronoi_ridge | 周期平铺 Voronoi 裂纹脊线场
function tileVoronoiRidge(u, v, cells, seed) {
  const px = u * cells;
  const py = v * cells;
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  let d1 = 9e9;
  let d2 = 9e9;
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      const cx = ix + ox;
      const cy = iy + oy;
      const jx = tileHash2(cx, cy, cells, seed + 11) * 0.78 + 0.11;
      const jy = tileHash2(cx, cy, cells, seed + 53) * 0.78 + 0.11;
      const dx = (cx + jx) - px;
      const dy = (cy + jy) - py;
      const d = Math.hypot(dx, dy);
      if (d < d1) {
        d2 = d1;
        d1 = d;
      } else if (d < d2) {
        d2 = d;
      }
    }
  }
  // High ridge along Voronoi cell borders (cracks / lightning seams)
  const edgeDist = d2 - d1;
  return clamp(1.0 - edgeDist * 2.2, 0, 1);
}

// @section assert_bake_size | 校验无缝纹理烘焙尺寸范围
function assertBakeSize(size) {
  if (!Number.isInteger(size) || size <= 0 || size > 4096) {
    throw new RangeError(`Invalid noise texture size: ${size} (expected integer 1..4096)`);
  }
}

// @section bake_seamless_noise_rgba | 烘焙三通道无缝噪声纹理且 Alpha 恒为 255
export function bakeSeamlessNoiseRgba(size = 256, seed = 1337) {
  assertBakeSize(size);
  const safeSeed = Number.isFinite(seed) ? (seed | 0) : 1337;
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const rFbm = tileFbm(u, v, 8, 4, safeSeed);
      // Anisotropic directional streaks along U with gentle V modulation
      const gRaw = tileFbm(u, v * 3.0, 4, 3, safeSeed + 101) * 0.65 + tileValueNoise(u, v * 5.0, 6, safeSeed + 211) * 0.35;
      // Multi-scale crack ridges
      const bRidge = clamp(
        tileVoronoiRidge(u, v, 8, safeSeed + 307) * 0.68 + tileVoronoiRidge(u, v, 16, safeSeed + 409) * 0.32,
        0,
        1
      );
      const o = (y * size + x) * 4;
      rgba[o] = Math.round(clamp(rFbm, 0, 1) * 255);
      rgba[o + 1] = Math.round(clamp(gRaw, 0, 1) * 255);
      rgba[o + 2] = Math.round(bRidge * 255);
      rgba[o + 3] = 255; // Constant 255 alpha (K-114)
    }
  }
  return rgba;
}

// @section bake_seamless_curl_flowmap_rgba | 烘焙无散度无缝旋度流场贴图且 Alpha 恒为 255
/**
 * Bake a seamless tileable 2D divergence-free Curl-Noise Flowmap (RG = velocity, B = magnitude, A = 255).
 * Used for 2-phase ping-pong UV advection so fire/energy/ink flows organically with zero loop pop.
 */
export function bakeSeamlessCurlFlowmapRgba(size = 256, seed = 2048) {
  assertBakeSize(size);
  const safeSeed = Number.isFinite(seed) ? (seed | 0) : 2048;
  const rgba = new Uint8Array(size * size * 4);
  const eps = 1 / size;
  const psi = (u, v) => tileFbm(u, v, 6, 3, safeSeed);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const dPsiDy = (psi(u, v + eps) - psi(u, v - eps)) / (2 * eps);
      const dPsiDx = (psi(u + eps, v) - psi(u - eps, v)) / (2 * eps);
      // Scale finite-difference curl derivatives into [-1, 1]
      const vx = clamp(dPsiDy * 0.24, -1, 1);
      const vy = clamp(-dPsiDx * 0.24, -1, 1);
      const mag = clamp(Math.hypot(vx, vy), 0, 1);
      const o = (y * size + x) * 4;
      rgba[o] = Math.round((vx * 0.5 + 0.5) * 255);
      rgba[o + 1] = Math.round((vy * 0.5 + 0.5) * 255);
      rgba[o + 2] = Math.round(mag * 255);
      rgba[o + 3] = 255; // Constant 255 alpha (K-114)
    }
  }
  return rgba;
}
