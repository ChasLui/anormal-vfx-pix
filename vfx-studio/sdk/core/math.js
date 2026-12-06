/** Shared deterministic math helpers (browser + Node). */

const INV_2_32 = 1 / 4294967296;
const INV_PI = 1 / Math.PI;
const SD_STEP = Math.imul(17, 982451653);

// @section fast_tanh | 无内存分支优化 Padé [5/4] 双曲正切
export function fastTanh(x) {
  if (x >= -3 && x <= 3) {
    const x2 = x * x;
    return (x * (945 + x2 * (105 + x2))) / (945 + x2 * (420 + x2 * 15));
  }
  if (x > 6) return 1;
  if (x < -6) return -1;
  return Math.tanh(x);
}

// @section fast_sin | 范围归约多项式正弦（误差小于 6e-8）
export function fastSin(x) {
  if (!(x > -1e9 && x < 1e9)) return Math.sin(x);
  const k = Math.round(x * INV_PI);
  const r = x - k * Math.PI;
  const r2 = r * r;
  const s = r * (1 - r2 * (0.16666666666666666 - r2 * (0.008333333333333333 - r2 * (0.0001984126984126984 - r2 * (2.7557319223985893e-6 - r2 * 2.505210838544172e-8)))));
  return (k & 1) ? -s : s;
}

// @section clamp | 标量区间钳制
export const clamp = (v, a = 0, b = 1) => (v < a ? a : v > b ? b : v);
// @section lerp | 线性插值
export const lerp = (a, b, t) => a + (b - a) * t;
// @section smoothstep | 三次埃尔米特平滑步进
export const smoothstep = (a, b, x) => {
  const t = x !== undefined ? clamp((x - a) / (b - a || 1e-6)) : clamp(a);
  return t * t * (3 - 2 * t);
};
// @section ease_out_cubic | 三次缓出曲线
export const easeOutCubic = t => {
  const u = 1 - clamp(t);
  return 1 - u * u * u;
};
// @section ease_in_out_cubic | 三次缓入缓出曲线
export const easeInOutCubic = t => {
  t = clamp(t);
  if (t < 0.5) return 4 * t * t * t;
  const u = -2 * t + 2;
  return 1 - (u * u * u) * 0.5;
};

// @section mulberry32 | 确定性伪随机数发生器
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) * INV_2_32;
  };
}

// @section hash2 | 二维整数坐标确定性哈希
export function hash2(ix, iy, seed = 0) {
  let h = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 982451653)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) * INV_2_32;
}

// @section noise2 | 二维平滑值噪声（四路独立哈希与尾部统一缩放）
export function noise2(x, y, seed = 0) {
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
  const hx0 = Math.imul(ix, 374761393);
  const hx1 = (hx0 + 374761393) | 0;
  const hy0 = (Math.imul(iy, 668265263) + Math.imul(seed, 982451653)) | 0;
  const hy1 = (hy0 + 668265263) | 0;

  let h0 = (hx0 + hy0) | 0;
  let h1 = (hx1 + hy0) | 0;
  let h2 = (hx0 + hy1) | 0;
  let h3 = (hx1 + hy1) | 0;
  h0 = Math.imul(h0 ^ (h0 >>> 13), 1274126177);
  h1 = Math.imul(h1 ^ (h1 >>> 13), 1274126177);
  h2 = Math.imul(h2 ^ (h2 >>> 13), 1274126177);
  h3 = Math.imul(h3 ^ (h3 >>> 13), 1274126177);

  const a = (h0 ^ (h0 >>> 16)) >>> 0;
  const b = (h1 ^ (h1 >>> 16)) >>> 0;
  const c = (h2 ^ (h2 >>> 16)) >>> 0;
  const d = (h3 ^ (h3 >>> 16)) >>> 0;

  const ab = a + (b - a) * ux;
  const cd = c + (d - c) * ux;
  return (ab + (cd - ab) * uy) * INV_2_32;
}

// @section fbm2 | 二维分形布朗运动噪声（四路并行哈希与单次归一化）
export function fbm2(x, y, seed = 0, octaves = 4) {
  let sum = 0, amp = 0.5, freq = 1;
  let hs = Math.imul(seed, 982451653);
  for (let o = 0; o < octaves; o++) {
    const sx = x * freq, sy = y * freq;
    const ix = Math.floor(sx), iy = Math.floor(sy);
    const fx = sx - ix, fy = sy - iy;
    const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
    const hx0 = Math.imul(ix, 374761393);
    const hx1 = (hx0 + 374761393) | 0;
    const hy0 = (Math.imul(iy, 668265263) + hs) | 0;
    const hy1 = (hy0 + 668265263) | 0;

    let h0 = (hx0 + hy0) | 0;
    let h1 = (hx1 + hy0) | 0;
    let h2 = (hx0 + hy1) | 0;
    let h3 = (hx1 + hy1) | 0;
    h0 = Math.imul(h0 ^ (h0 >>> 13), 1274126177);
    h1 = Math.imul(h1 ^ (h1 >>> 13), 1274126177);
    h2 = Math.imul(h2 ^ (h2 >>> 13), 1274126177);
    h3 = Math.imul(h3 ^ (h3 >>> 13), 1274126177);

    const a = (h0 ^ (h0 >>> 16)) >>> 0;
    const b = (h1 ^ (h1 >>> 16)) >>> 0;
    const c = (h2 ^ (h2 >>> 16)) >>> 0;
    const d = (h3 ^ (h3 >>> 16)) >>> 0;

    const ab = a + (b - a) * ux;
    const cd = c + (d - c) * ux;
    sum += amp * (ab + (cd - ab) * uy);
    amp *= 0.5;
    freq *= 2.03;
    hs = (hs + SD_STEP) | 0;
  }
  return (sum * INV_2_32) / (1 - amp * 2);
}

export const BAYER4 = new Float64Array([0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(v => (v + 0.5) / 16));

// @section hex_to_rgb | 十六进制色值转 RGB 数组
export function hexToRgb(hex) {
  const h = hex.replace("#", "");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

// @section rgb_to_hex | RGB 数组转十六进制色值
export function rgbToHex(rgb) {
  return "#" + rgb.map(v => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0")).join("");
}

// @section hsl_to_hex | HSL 转十六进制色值
export function hslToHex(h, s, l) {
  h = ((h % 360) + 360) % 360; s = clamp(s / 100); l = clamp(l / 100);
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return rgbToHex([(r + m) * 255, (g + m) * 255, (b + m) * 255]);
}
