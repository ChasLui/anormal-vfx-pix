/**
 * Deterministic Seamless Tileable 4-Channel Noise Texture Baker (Zero External Dependencies).
 * Works identically in browser (WebGL Texture upload) and Node.js (PNG export).
 *   R = Periodic 4-octave tileable fBm
 *   G = Anisotropic directional flow streaks (blade winds / energy ribbons)
 *   B = Periodic cellular Voronoi ridge/crack field (lava fissures / arc cracks)
 *   A = Constant 255 (strictly opaque per NetEase K-114 rule)
 */
import { clamp } from "./math.js";
import { wasmBakeSeamlessNoiseRgba, wasmBakeSeamlessCurlFlowmapRgba } from "./wasm-noise.js";

const CACHE_LIMIT = 16;
const _noiseCache = new Map();
const _curlCache = new Map();
const _axisCache = new Map();
const _voronoiPxCache = new Map();

// Pooled L1-resident scratch buffers
let _bRow = new Float64Array(0);
let _psiRowA = new Float64Array(0);
let _psiRowB = new Float64Array(0);
let _psiRowC = new Float64Array(0);
let _psiRow0 = new Float64Array(0);
let _rowVals = new Float64Array(128);
const _hPlanePool = new Map();
const _vSitePool = new Map();

// @section lru_get | 读取有界 LRU 缓存并刷新活跃顺序
function lruGet(cache, key) {
  const hit = cache.get(key);
  if (!hit) return null;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

// @section lru_set | 写入有界 LRU 缓存并在超限时淘汰最旧项
function lruSet(cache, key, val) {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= CACHE_LIMIT) {
    cache.delete(cache.keys().next().value);
  }
  cache.set(key, val);
}

// @section acquire_h_plane | 获取或扩容复用的水平插值行缓冲池
function acquireHPlane(slot, len) {
  let buf = _hPlanePool.get(slot);
  if (!buf || buf.length < len) {
    buf = new Float64Array(len);
    _hPlanePool.set(slot, buf);
  }
  return buf;
}

// @section get_axis_lut | 预计算一维采样坐标、平滑权重与单调区间段表
function getAxisLut(size, period, scale = 1) {
  const key = `${size}:${period}:${scale}`;
  const cached = _axisCache.get(key);
  if (cached) return cached;
  const idx = new Int32Array(size);
  const weight = new Float64Array(size);
  for (let i = 0; i < size; i++) {
    const coord = scale === 1 ? (i / size) * period : ((i / size) * scale) * period;
    const fl = Math.floor(coord);
    const f = coord - fl;
    idx[i] = ((fl % period) + period) % period;
    weight[i] = f * f * (3 - 2 * f);
  }
  let spans = null;
  if (scale === 1 && period <= size) {
    spans = new Int32Array(period + 1);
    let cur = 0;
    let valid = true;
    for (let i = 0; i < size; i++) {
      const c = idx[i];
      if (c < cur) { valid = false; break; }
      while (cur < c) {
        cur++;
        spans[cur] = i;
      }
    }
    if (valid) {
      while (cur < period) {
        cur++;
        spans[cur] = size;
      }
    } else {
      spans = null;
    }
  }
  const lut = { idx, weight, spans };
  if (_axisCache.size >= 64) _axisCache.clear();
  _axisCache.set(key, lut);
  return lut;
}

// @section get_voronoi_px | 预计算 Voronoi 水平采样坐标查表
function getVoronoiPx(size, cells) {
  const key = `${size}:${cells}`;
  const cached = _voronoiPxCache.get(key);
  if (cached) return cached;
  const px = new Float64Array(size);
  for (let x = 0; x < size; x++) px[x] = (x / size) * cells;
  if (_voronoiPxCache.size >= 32) _voronoiPxCache.clear();
  _voronoiPxCache.set(key, px);
  return px;
}

// @section build_hash_table | 预计算周期平铺二维哈希查表并扩展环绕边界
function buildHashTable(period, seed) {
  const p1 = period + 1;
  const tbl = new Float64Array(p1 * p1);
  const hs = Math.imul(seed | 0, 982451653);
  for (let y = 0; y < period; y++) {
    const hy = (Math.imul(y, 668265263) + hs) | 0;
    const row = y * p1;
    for (let x = 0; x < period; x++) {
      let h = (Math.imul(x, 374761393) + hy) | 0;
      h = Math.imul(h ^ (h >>> 13), 1274126177);
      h ^= h >>> 16;
      tbl[row + x] = (h >>> 0) / 4294967296;
    }
    tbl[row + period] = tbl[row];
  }
  tbl.copyWithin(period * p1, 0, p1);
  return tbl;
}

// @section build_h_interp_plane | 预计算单八度各格行水平插值平面（消除重复 X 插值）
function buildHInterpPlane(slot, size, period, seed, xLut) {
  const p1 = period + 1;
  const plane = acquireHPlane(slot, p1 * size);
  const hs = Math.imul(seed | 0, 982451653);
  const uxArr = xLut.weight;
  const spans = xLut.spans;

  if (spans) {
    if (_rowVals.length < p1) _rowVals = new Float64Array(p1);
    const rowVals = _rowVals;
    for (let gy = 0; gy < period; gy++) {
      const hy = (Math.imul(gy, 668265263) + hs) | 0;
      for (let c = 0; c < period; c++) {
        let h = (Math.imul(c, 374761393) + hy) | 0;
        h = Math.imul(h ^ (h >>> 13), 1274126177);
        h ^= h >>> 16;
        rowVals[c] = (h >>> 0) / 4294967296;
      }
      rowVals[period] = rowVals[0];
      const dstBase = gy * size;
      for (let c = 0; c < period; c++) {
        const x0 = spans[c];
        const x1 = spans[c + 1];
        if (x0 >= x1) continue;
        const a = rowVals[c];
        const ba = rowVals[c + 1] - a;
        for (let x = x0; x < x1; x++) {
          plane[dstBase + x] = a + ba * uxArr[x];
        }
      }
    }
  } else {
    const tbl = buildHashTable(period, seed);
    const ixArr = xLut.idx;
    for (let gy = 0; gy < period; gy++) {
      const srcBase = gy * p1;
      const dstBase = gy * size;
      for (let x = 0; x < size; x++) {
        const ix = ixArr[x];
        const a = tbl[srcBase + ix];
        plane[dstBase + x] = a + (tbl[srcBase + ix + 1] - a) * uxArr[x];
      }
    }
  }
  plane.copyWithin(period * size, 0, size);
  return plane;
}

// @section build_voronoi_sites | 预计算周期平铺 Voronoi 邻域抖动格点坐标表（池化复用）
function buildVoronoiSites(slot, cells, seed) {
  const span = cells + 2;
  const need = span * span;
  let entry = _vSitePool.get(slot);
  if (!entry || entry.sx.length < need) {
    entry = { sx: new Float64Array(need), sy: new Float64Array(need), span };
    _vSitePool.set(slot, entry);
  }
  entry.span = span;
  const { sx, sy } = entry;
  const hsX = Math.imul((seed + 11) | 0, 982451653);
  const hsY = Math.imul((seed + 53) | 0, 982451653);
  for (let cy = -1; cy <= cells; cy++) {
    const wy = ((cy % cells) + cells) % cells;
    const hyBase = Math.imul(wy, 668265263);
    const hyX = (hyBase + hsX) | 0;
    const hyY = (hyBase + hsY) | 0;
    const row = (cy + 1) * span;
    for (let cx = -1; cx <= cells; cx++) {
      const wx = ((cx % cells) + cells) % cells;
      const hx = Math.imul(wx, 374761393);
      let h1 = (hx + hyX) | 0;
      h1 = Math.imul(h1 ^ (h1 >>> 13), 1274126177);
      h1 ^= h1 >>> 16;
      const jx = ((h1 >>> 0) / 4294967296) * 0.78 + 0.11;

      let h2 = (hx + hyY) | 0;
      h2 = Math.imul(h2 ^ (h2 >>> 13), 1274126177);
      h2 ^= h2 >>> 16;
      const jy = ((h2 >>> 0) / 4294967296) * 0.78 + 0.11;

      sx[row + cx + 1] = cx + jx;
      sy[row + cx + 1] = cy + jy;
    }
  }
  return entry;
}

// @section eval_voronoi_row | 按行计算单个尺度的周期 Voronoi 裂纹脊线值
function evalVoronoiRow(outRow, size, sites, cells, pxArr, py, weight, accumulate) {
  const iy = Math.floor(py);
  const { sx, sy, span } = sites;
  const rowM = iy * span;
  const row0 = (iy + 1) * span;
  const rowP = (iy + 2) * span;
  const exactStep = (cells <= size && (size % cells) === 0) ? (size / cells) : 0;

  if (exactStep > 0) {
    for (let ix = 0; ix < cells; ix++) {
      const cM = ix, c0 = ix + 1, cP = ix + 2;
      const nx0 = sx[rowM + cM], dy0 = sy[rowM + cM] - py, dySq0 = dy0 * dy0;
      const nx1 = sx[rowM + c0], dy1 = sy[rowM + c0] - py, dySq1 = dy1 * dy1;
      const nx2 = sx[rowM + cP], dy2 = sy[rowM + cP] - py, dySq2 = dy2 * dy2;
      const nx3 = sx[row0 + cM], dy3 = sy[row0 + cM] - py, dySq3 = dy3 * dy3;
      const nx4 = sx[row0 + c0], dy4 = sy[row0 + c0] - py, dySq4 = dy4 * dy4;
      const nx5 = sx[row0 + cP], dy5 = sy[row0 + cP] - py, dySq5 = dy5 * dy5;
      const nx6 = sx[rowP + cM], dy6 = sy[rowP + cM] - py, dySq6 = dy6 * dy6;
      const nx7 = sx[rowP + c0], dy7 = sy[rowP + c0] - py, dySq7 = dy7 * dy7;
      const nx8 = sx[rowP + cP], dy8 = sy[rowP + cP] - py, dySq8 = dy8 * dy8;

      const x0 = ix * exactStep;
      const x1 = x0 + exactStep;
      const accScale = accumulate ? 1 : 0;
      for (let x = x0; x < x1; x++) {
        const px = pxArr[x];
        let d1Sq = 1e18, d2Sq = 1e18, dx, dSq;
        dx = nx0 - px; dSq = dx * dx + dySq0; if (dSq < d1Sq) { d2Sq = d1Sq; d1Sq = dSq; } else if (dSq < d2Sq) { d2Sq = dSq; }
        dx = nx1 - px; dSq = dx * dx + dySq1; if (dSq < d1Sq) { d2Sq = d1Sq; d1Sq = dSq; } else if (dSq < d2Sq) { d2Sq = dSq; }
        dx = nx2 - px; dSq = dx * dx + dySq2; if (dSq < d1Sq) { d2Sq = d1Sq; d1Sq = dSq; } else if (dSq < d2Sq) { d2Sq = dSq; }
        dx = nx3 - px; dSq = dx * dx + dySq3; if (dSq < d1Sq) { d2Sq = d1Sq; d1Sq = dSq; } else if (dSq < d2Sq) { d2Sq = dSq; }
        dx = nx4 - px; dSq = dx * dx + dySq4; if (dSq < d1Sq) { d2Sq = d1Sq; d1Sq = dSq; } else if (dSq < d2Sq) { d2Sq = dSq; }
        dx = nx5 - px; dSq = dx * dx + dySq5; if (dSq < d1Sq) { d2Sq = d1Sq; d1Sq = dSq; } else if (dSq < d2Sq) { d2Sq = dSq; }
        dx = nx6 - px; dSq = dx * dx + dySq6; if (dSq < d1Sq) { d2Sq = d1Sq; d1Sq = dSq; } else if (dSq < d2Sq) { d2Sq = dSq; }
        dx = nx7 - px; dSq = dx * dx + dySq7; if (dSq < d1Sq) { d2Sq = d1Sq; d1Sq = dSq; } else if (dSq < d2Sq) { d2Sq = dSq; }
        dx = nx8 - px; dSq = dx * dx + dySq8; if (dSq < d1Sq) { d2Sq = d1Sq; d1Sq = dSq; } else if (dSq < d2Sq) { d2Sq = dSq; }
        const v = 1.0 - (Math.sqrt(d2Sq) - Math.sqrt(d1Sq)) * 2.2;
        const ridge = (v <= 0 ? 0 : v >= 1 ? 1 : v) * weight;
        outRow[x] = outRow[x] * accScale + ridge;
      }
    }
    return;
  }

  for (let x = 0; x < size; x++) {
    const px = pxArr[x];
    const ix = Math.floor(px);
    const cM = ix, c0 = ix + 1, cP = ix + 2;
    let d1Sq = 1e18, d2Sq = 1e18, dx, dy, dSq;
    for (let oy = 0; oy < 3; oy++) {
      const rOff = (iy + oy) * span;
      dx = sx[rOff + cM] - px; dy = sy[rOff + cM] - py; dSq = dx * dx + dy * dy; if (dSq < d1Sq) { d2Sq = d1Sq; d1Sq = dSq; } else if (dSq < d2Sq) { d2Sq = dSq; }
      dx = sx[rOff + c0] - px; dy = sy[rOff + c0] - py; dSq = dx * dx + dy * dy; if (dSq < d1Sq) { d2Sq = d1Sq; d1Sq = dSq; } else if (dSq < d2Sq) { d2Sq = dSq; }
      dx = sx[rOff + cP] - px; dy = sy[rOff + cP] - py; dSq = dx * dx + dy * dy; if (dSq < d1Sq) { d2Sq = d1Sq; d1Sq = dSq; } else if (dSq < d2Sq) { d2Sq = dSq; }
    }
    const v = 1.0 - (Math.sqrt(d2Sq) - Math.sqrt(d1Sq)) * 2.2;
    const ridge = (v <= 0 ? 0 : v >= 1 ? 1 : v) * weight;
    if (accumulate) outRow[x] += ridge;
    else outRow[x] = ridge;
  }
}

// @section eval_value_noise_tbl | 使用预计算周期哈希表在任意 UV 点采样平滑值噪声
function evalValueNoiseTbl(u, v, period, tbl) {
  const px = u * period;
  const py = v * period;
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fx = px - ix;
  const fy = py - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const wx = ((ix % period) + period) % period;
  const wy = ((iy % period) + period) % period;
  const p1 = period + 1;
  const r0 = wy * p1 + wx;
  const r1 = r0 + p1;
  const a = tbl[r0];
  const ab = a + (tbl[r0 + 1] - a) * ux;
  const cc = tbl[r1];
  const cd = cc + (tbl[r1 + 1] - cc) * ux;
  return ab + (cd - ab) * uy;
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
  const cacheKey = `${size}:${safeSeed}`;
  const cached = lruGet(_noiseCache, cacheKey);
  if (cached) return cached.slice();

  // @section wasm_noise_fastpath | 优先调用加速内核烘焙无缝噪声
  const wasmRgba = wasmBakeSeamlessNoiseRgba(size, safeSeed);
  if (wasmRgba) {
    lruSet(_noiseCache, cacheKey, wasmRgba);
    return wasmRgba.slice();
  }

  const xLut4 = getAxisLut(size, 4, 1);
  const xLut6 = getAxisLut(size, 6, 1);
  const xLut8 = getAxisLut(size, 8, 1);
  const xLut16 = getAxisLut(size, 16, 1);
  const xLut32 = getAxisLut(size, 32, 1);
  const xLut64 = getAxisLut(size, 64, 1);

  const yLutG4 = getAxisLut(size, 4, 3);
  const yLutG8 = getAxisLut(size, 8, 3);
  const yLutG16 = getAxisLut(size, 16, 3);
  const yLutG6 = getAxisLut(size, 6, 5);

  const rH0 = buildHInterpPlane(0, size, 8, safeSeed, xLut8);
  const rH1 = buildHInterpPlane(1, size, 16, safeSeed + 31, xLut16);
  const rH2 = buildHInterpPlane(2, size, 32, safeSeed + 62, xLut32);
  const rH3 = buildHInterpPlane(3, size, 64, safeSeed + 93, xLut64);

  const gH0 = buildHInterpPlane(4, size, 4, safeSeed + 101, xLut4);
  const gH1 = buildHInterpPlane(5, size, 8, safeSeed + 132, xLut8);
  const gH2 = buildHInterpPlane(6, size, 16, safeSeed + 163, xLut16);
  const gH3 = buildHInterpPlane(7, size, 6, safeSeed + 211, xLut6);

  const vSites8 = buildVoronoiSites(0, 8, safeSeed + 307);
  const vSites16 = buildVoronoiSites(1, 16, safeSeed + 409);
  const px8 = getVoronoiPx(size, 8);
  const px16 = getVoronoiPx(size, 16);

  if (_bRow.length < size) _bRow = new Float64Array(size);
  const bRow = _bRow;
  const rgba = new Uint8Array(size * size * 4);

  const rY0Idx = xLut8.idx, rY0W = xLut8.weight;
  const rY1Idx = xLut16.idx, rY1W = xLut16.weight;
  const rY2Idx = xLut32.idx, rY2W = xLut32.weight;
  const rY3Idx = xLut64.idx, rY3W = xLut64.weight;

  const gY0Idx = yLutG4.idx, gY0W = yLutG4.weight;
  const gY1Idx = yLutG8.idx, gY1W = yLutG8.weight;
  const gY2Idx = yLutG16.idx, gY2W = yLutG16.weight;
  const gY3Idx = yLutG6.idx, gY3W = yLutG6.weight;

  const invRNorm = 1 / 0.9375;
  const gFbmScale = 0.65 / 0.875;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    evalVoronoiRow(bRow, size, vSites8, 8, px8, v * 8, 0.68, false);
    evalVoronoiRow(bRow, size, vSites16, 16, px16, v * 16, 0.32, true);

    const rr0a = rY0Idx[y] * size, rr0b = rr0a + size, ru0 = rY0W[y];
    const rr1a = rY1Idx[y] * size, rr1b = rr1a + size, ru1 = rY1W[y];
    const rr2a = rY2Idx[y] * size, rr2b = rr2a + size, ru2 = rY2W[y];
    const rr3a = rY3Idx[y] * size, rr3b = rr3a + size, ru3 = rY3W[y];

    const gr0a = gY0Idx[y] * size, gr0b = gr0a + size, gu0 = gY0W[y];
    const gr1a = gY1Idx[y] * size, gr1b = gr1a + size, gu1 = gY1W[y];
    const gr2a = gY2Idx[y] * size, gr2b = gr2a + size, gu2 = gY2W[y];
    const gr3a = gY3Idx[y] * size, gr3b = gr3a + size, gu3 = gY3W[y];

    let o = y * size * 4;
    for (let x = 0; x < size; x++, o += 4) {
      const a0 = rH0[rr0a + x], a1 = rH1[rr1a + x], a2 = rH2[rr2a + x], a3 = rH3[rr3a + x];
      const rv = (
        0.5 * (a0 + (rH0[rr0b + x] - a0) * ru0) +
        0.25 * (a1 + (rH1[rr1b + x] - a1) * ru1) +
        0.125 * (a2 + (rH2[rr2b + x] - a2) * ru2) +
        0.0625 * (a3 + (rH3[rr3b + x] - a3) * ru3)
      ) * invRNorm;

      const b0 = gH0[gr0a + x], b1 = gH1[gr1a + x], b2 = gH2[gr2a + x], b3 = gH3[gr3a + x];
      const gv = (
        0.5 * (b0 + (gH0[gr0b + x] - b0) * gu0) +
        0.25 * (b1 + (gH1[gr1b + x] - b1) * gu1) +
        0.125 * (b2 + (gH2[gr2b + x] - b2) * gu2)
      ) * gFbmScale + (b3 + (gH3[gr3b + x] - b3) * gu3) * 0.35;

      const bv = bRow[x];
      rgba[o] = ((rv <= 0 ? 0 : rv >= 1 ? 1 : rv) * 255 + 0.5) | 0;
      rgba[o + 1] = ((gv <= 0 ? 0 : gv >= 1 ? 1 : gv) * 255 + 0.5) | 0;
      rgba[o + 2] = ((bv <= 0 ? 0 : bv >= 1 ? 1 : bv) * 255 + 0.5) | 0;
      rgba[o + 3] = 255; // Constant 255 alpha (K-114)
    }
  }

  lruSet(_noiseCache, cacheKey, rgba);
  return rgba.slice();
}

// @section bake_psi_row_fused | 从预插值平面融合计算旋度流函数单行标量值
function bakePsiRowFused(outRow, size, y, h0, h1, h2, y0Idx, y0W, y1Idx, y1W, y2Idx, y2W) {
  const r0a = y0Idx[y] * size, r0b = r0a + size, u0 = y0W[y];
  const r1a = y1Idx[y] * size, r1b = r1a + size, u1 = y1W[y];
  const r2a = y2Idx[y] * size, r2b = r2a + size, u2 = y2W[y];
  const invNorm = 1 / 0.875;
  for (let x = 0; x < size; x++) {
    const a0 = h0[r0a + x], a1 = h1[r1a + x], a2 = h2[r2a + x];
    outRow[x] = (
      0.5 * (a0 + (h0[r0b + x] - a0) * u0) +
      0.25 * (a1 + (h1[r1b + x] - a1) * u1) +
      0.125 * (a2 + (h2[r2b + x] - a2) * u2)
    ) * invNorm;
  }
}

// @section bake_seamless_curl_flowmap_rgba | 烘焙无散度无缝旋度流场贴图且 Alpha 恒为 255
/**
 * Bake a seamless tileable 2D divergence-free Curl-Noise Flowmap (RG = velocity, B = magnitude, A = 255).
 * Used for 2-phase ping-pong UV advection so fire/energy/ink flows organically with zero loop pop.
 */
export function bakeSeamlessCurlFlowmapRgba(size = 256, seed = 2048) {
  assertBakeSize(size);
  const safeSeed = Number.isFinite(seed) ? (seed | 0) : 2048;
  const cacheKey = `${size}:${safeSeed}`;
  const cached = lruGet(_curlCache, cacheKey);
  if (cached) return cached.slice();

  // @section wasm_curl_fastpath | 二的幂尺寸优先调用加速内核
  if ((size & (size - 1)) === 0) {
    const wasmRgba = wasmBakeSeamlessCurlFlowmapRgba(size, safeSeed);
    if (wasmRgba) {
      lruSet(_curlCache, cacheKey, wasmRgba);
      return wasmRgba.slice();
    }
  }

  const rgba = new Uint8Array(size * size * 4);
  const eps = 1 / size;

  if ((size & (size - 1)) === 0) {
    const mask = size - 1;
    const xLut6 = getAxisLut(size, 6, 1);
    const xLut12 = getAxisLut(size, 12, 1);
    const xLut24 = getAxisLut(size, 24, 1);
    const h0 = buildHInterpPlane(8, size, 6, safeSeed, xLut6);
    const h1 = buildHInterpPlane(9, size, 12, safeSeed + 31, xLut12);
    const h2 = buildHInterpPlane(10, size, 24, safeSeed + 62, xLut24);

    if (_psiRowA.length < size) {
      _psiRowA = new Float64Array(size);
      _psiRowB = new Float64Array(size);
      _psiRowC = new Float64Array(size);
      _psiRow0 = new Float64Array(size);
    }
    let rowDn = _psiRowA;
    let rowC = _psiRowB;
    let rowUp = _psiRowC;
    const rowFirst = _psiRow0;

    if (size === 1) {
      rgba[0] = 128; rgba[1] = 128; rgba[2] = 0; rgba[3] = 255;
    } else {
      const y0Idx = xLut6.idx, y0W = xLut6.weight;
      const y1Idx = xLut12.idx, y1W = xLut12.weight;
      const y2Idx = xLut24.idx, y2W = xLut24.weight;

      bakePsiRowFused(rowDn, size, size - 1, h0, h1, h2, y0Idx, y0W, y1Idx, y1W, y2Idx, y2W);
      bakePsiRowFused(rowFirst, size, 0, h0, h1, h2, y0Idx, y0W, y1Idx, y1W, y2Idx, y2W);
      rowC.set(rowFirst.subarray(0, size));

      const scaleCurl = (0.5 * size) * 0.24;
      for (let y = 0; y < size; y++) {
        const yNext = y + 1;
        let nextRow;
        if (yNext < size) {
          bakePsiRowFused(rowUp, size, yNext, h0, h1, h2, y0Idx, y0W, y1Idx, y1W, y2Idx, y2W);
          nextRow = rowUp;
        } else {
          nextRow = rowFirst;
        }

        let o = y * size * 4;
        {
          let vx = (nextRow[0] - rowDn[0]) * scaleCurl;
          let vy = -(rowC[1] - rowC[mask]) * scaleCurl;
          if (vx < -1) vx = -1; else if (vx > 1) vx = 1;
          if (vy < -1) vy = -1; else if (vy > 1) vy = 1;
          const magSq = vx * vx + vy * vy;
          rgba[o] = (vx * 127.5 + 128) | 0;
          rgba[o + 1] = (vy * 127.5 + 128) | 0;
          rgba[o + 2] = magSq >= 1 ? 255 : ((Math.sqrt(magSq) * 255 + 0.5) | 0);
          rgba[o + 3] = 255;
          o += 4;
        }
        const xEnd = size - 1;
        for (let x = 1; x < xEnd; x++, o += 4) {
          let vx = (nextRow[x] - rowDn[x]) * scaleCurl;
          let vy = -(rowC[x + 1] - rowC[x - 1]) * scaleCurl;
          if (vx < -1) vx = -1; else if (vx > 1) vx = 1;
          if (vy < -1) vy = -1; else if (vy > 1) vy = 1;
          const magSq = vx * vx + vy * vy;
          rgba[o] = (vx * 127.5 + 128) | 0;
          rgba[o + 1] = (vy * 127.5 + 128) | 0;
          rgba[o + 2] = magSq >= 1 ? 255 : ((Math.sqrt(magSq) * 255 + 0.5) | 0);
          rgba[o + 3] = 255;
        }
        {
          let vx = (nextRow[xEnd] - rowDn[xEnd]) * scaleCurl;
          let vy = -(rowC[0] - rowC[xEnd - 1]) * scaleCurl;
          if (vx < -1) vx = -1; else if (vx > 1) vx = 1;
          if (vy < -1) vy = -1; else if (vy > 1) vy = 1;
          const magSq = vx * vx + vy * vy;
          rgba[o] = (vx * 127.5 + 128) | 0;
          rgba[o + 1] = (vy * 127.5 + 128) | 0;
          rgba[o + 2] = magSq >= 1 ? 255 : ((Math.sqrt(magSq) * 255 + 0.5) | 0);
          rgba[o + 3] = 255;
        }

        const tmp = rowDn;
        rowDn = rowC;
        rowC = rowUp;
        rowUp = tmp;
      }
    }
  } else {
    const t0 = buildHashTable(6, safeSeed);
    const t1 = buildHashTable(12, safeSeed + 31);
    const t2 = buildHashTable(24, safeSeed + 62);
    const norm = 0.875;
    const psiAt = (u, v) => (
      0.5 * evalValueNoiseTbl(u, v, 6, t0) +
      0.25 * evalValueNoiseTbl(u, v, 12, t1) +
      0.125 * evalValueNoiseTbl(u, v, 24, t2)
    ) / norm;

    for (let y = 0; y < size; y++) {
      const v = y / size;
      let o = y * size * 4;
      for (let x = 0; x < size; x++, o += 4) {
        const u = x / size;
        const dPsiDy = (psiAt(u, v + eps) - psiAt(u, v - eps)) / (2 * eps);
        const dPsiDx = (psiAt(u + eps, v) - psiAt(u - eps, v)) / (2 * eps);
        const vx = clamp(dPsiDy * 0.24, -1, 1);
        const vy = clamp(-dPsiDx * 0.24, -1, 1);
        const mag = clamp(Math.hypot(vx, vy), 0, 1);
        rgba[o] = Math.round((vx * 0.5 + 0.5) * 255);
        rgba[o + 1] = Math.round((vy * 0.5 + 0.5) * 255);
        rgba[o + 2] = Math.round(mag * 255);
        rgba[o + 3] = 255; // Constant 255 alpha (K-114)
      }
    }
  }

  lruSet(_curlCache, cacheKey, rgba);
  return rgba.slice();
}
