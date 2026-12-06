/*
 * WebAssembly SIMD128 Pixel VFX Kernel for Anormal VFX Pix.
 * Built with:
 *   zig cc -target wasm32-freestanding -O3 -msimd128 -mbulk-memory -ffp-contract=off \
 *     -nostdlib -Wl,--no-entry -Wl,--export-dynamic -Wl,--strip-all \
 *     -Wl,--import-memory -Wl,-z,stack-size=65536
 *
 * Bit-exact IEEE-754 f64 parity with JavaScript reference implementations.
 */
#include <stdint.h>
#include <stddef.h>
#include <wasm_simd128.h>

#define EXPORT __attribute__((visibility("default")))
#define NOINLINE __attribute__((noinline))
#define INV_2_32 (1.0 / 4294967296.0)
#define INV_NORM4 (1.0 / 0.9375)
#define INV_255 (1.0 / 255.0)
#define MAX_LEVEL 6
#define PI 3.14159265358979323846264338327950288

extern unsigned char __heap_base;
EXPORT uint32_t get_heap_base(void) {
  return (uint32_t)(uintptr_t)&__heap_base;
}

/* ============================================================================
 * 1. Bulk-memory helpers & IEEE-754 exact math
 * ============================================================================ */

static inline void mem_zero(void *dst, size_t n) { __builtin_memset(dst, 0, n); }
static inline void mem_fill_u8(uint8_t *dst, uint8_t val, size_t n) { __builtin_memset(dst, val, n); }
static inline void mem_copy(void *dst, const void *src, size_t n) { __builtin_memcpy(dst, src, n); }

static inline double d_abs(double x) { return __builtin_fabs(x); }
static inline double d_sqrt(double x) { return __builtin_sqrt(x); }
static inline double d_floor(double x) { return __builtin_floor(x); }
static inline double d_ceil(double x) { return __builtin_ceil(x); }
static inline double d_min(double a, double b) { return a < b ? a : b; }
static inline double d_max(double a, double b) { return a > b ? a : b; }
static inline double d_clamp(double v, double lo, double hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}
static inline double d_clamp01(double v) {
  return v < 0.0 ? 0.0 : (v > 1.0 ? 1.0 : v);
}
static inline double d_lerp(double a, double b, double t) {
  return a + (b - a) * t;
}

/* Exact ECMAScript Math.round(x) for finite pixel coordinates (ties toward +inf). */
static inline int32_t js_round_i32(double x) {
  double fl = d_floor(x);
  return (int32_t)((x - fl >= 0.5) ? (fl + 1.0) : fl);
}

/* Exact ECMAScript ToUint8Clamp (IEEE-754 round-to-nearest-even). */
static inline uint8_t clamp_u8_even(double v) {
  if (!(v > 0.0)) return 0;
  if (v >= 255.0) return 255;
  return (uint8_t)__builtin_rint(v);
}

static inline uint64_t f64_to_u64(double x) {
  union { double d; uint64_t u; } v;
  v.d = x;
  return v.u;
}
static inline double u64_to_f64(uint64_t u) {
  union { double d; uint64_t u; } v;
  v.u = u;
  return v.d;
}

/* fdlibm-grade kernel sin/cos on [-pi/4, pi/4] (<0.55 ULP) */
static inline double k_sin(double x, double y) {
  const double S1 = -1.66666666666666324348e-01;
  const double S2 =  8.33333333332248946124e-03;
  const double S3 = -1.98412698298579493134e-04;
  const double S4 =  2.75573137070700676789e-06;
  const double S5 = -2.50507602534068634195e-08;
  const double S6 =  1.58969099521155010221e-10;
  double z = x * x;
  double w = z * z;
  double r = S2 + z * (S3 + z * S4) + z * w * (S5 + z * S6);
  double v = z * x;
  return x - ((z * (0.5 * y - v * r) - y) - v * S1);
}

static inline double k_cos(double x, double y) {
  const double C1 =  4.16666666666666019037e-02;
  const double C2 = -1.38888888888741095749e-03;
  const double C3 =  2.48015872894767294178e-05;
  const double C4 = -2.75573143513906633035e-07;
  const double C5 =  2.08757232129817482790e-09;
  const double C6 = -1.13596475577881948265e-11;
  double z = x * x;
  double w = z * z;
  double r = z * (C1 + z * (C2 + z * C3)) + w * w * (C4 + z * (C5 + z * C6));
  double hz = 0.5 * z;
  double t = 1.0 - hz;
  return t + (((1.0 - t) - hz) + (z * r - x * y));
}

static NOINLINE int32_t rem_pio2_cw(double x, double *y0, double *y1) {
  const double INV_PIO2 = 6.36619772367581382433e-01;
  const double PIO2_1   = 1.57079632673412561417e+00;
  const double PIO2_2   = 6.07710050630396597660e-11;
  const double PIO2_3   = 2.02226624871116645580e-21;
  const double PIO2_3T  = 8.47842766036889956997e-32;
  double fn = __builtin_rint(x * INV_PIO2);
  int32_t n = (int32_t)fn;
  double r = x - fn * PIO2_1;
  double w = fn * PIO2_2;
  double y = r - w;
  double t = y - r;
  double c = (r - (y - t)) - (w + t);
  r = y;
  w = fn * PIO2_3;
  double y_hi = r - w;
  t = y_hi - r;
  double y_lo = ((r - (y_hi - t)) - (w + t)) + c - fn * PIO2_3T;
  double s = y_hi + y_lo;
  t = s - y_hi;
  *y0 = s;
  *y1 = (y_hi - (s - t)) + (y_lo - t);
  return n;
}

static NOINLINE double vfx_sin(double x) {
  double ax = d_abs(x);
  if (ax <= 0.7853981633974483) {
    if (ax < 1e-12) return x;
    return k_sin(x, 0.0);
  }
  double y0, y1;
  int32_t n = rem_pio2_cw(x, &y0, &y1);
  switch (n & 3) {
    case 0: return k_sin(y0, y1);
    case 1: return k_cos(y0, y1);
    case 2: return -k_sin(y0, y1);
    default: return -k_cos(y0, y1);
  }
}

static inline void vfx_sincos(double x, double *out_s, double *out_c) {
  double ax = d_abs(x);
  if (ax <= 0.7853981633974483) {
    *out_s = (ax < 1e-12) ? x : k_sin(x, 0.0);
    *out_c = (ax < 1e-12) ? 1.0 : k_cos(x, 0.0);
    return;
  }
  double y0, y1;
  int32_t n = rem_pio2_cw(x, &y0, &y1);
  double sv = k_sin(y0, y1);
  double cv = k_cos(y0, y1);
  switch (n & 3) {
    case 0: *out_s = sv;  *out_c = cv;  break;
    case 1: *out_s = cv;  *out_c = -sv; break;
    case 2: *out_s = -sv; *out_c = -cv; break;
    default:*out_s = -cv; *out_c = sv;  break;
  }
}

static NOINLINE double vfx_log(double x) {
  const double LN2_HI = 6.93147180369123816490e-01;
  const double LN2_LO = 1.90821492927058770002e-10;
  const double Lg1 = 6.666666666666735130e-01;
  const double Lg2 = 3.999999999940941908e-01;
  const double Lg3 = 2.857142874366239149e-01;
  const double Lg4 = 2.222219843214978396e-01;
  const double Lg5 = 1.818357216161805012e-01;
  const double Lg6 = 1.531383769920937332e-01;
  const double Lg7 = 1.479819860511658591e-01;

  uint64_t ix = f64_to_u64(x);
  int32_t k = 0;
  if (ix < 0x0010000000000000ULL) {
    x *= 18014398509481984.0;
    k -= 54;
    ix = f64_to_u64(x);
  }
  uint32_t hx = (uint32_t)(ix >> 32);
  k += (int32_t)(hx >> 20) - 1023;
  hx &= 0x000fffffu;
  int32_t i = (int32_t)((hx + 0x95f64u) & 0x100000u);
  uint64_t ux = ((uint64_t)(hx | (uint32_t)(i ^ 0x3ff00000)) << 32) | (ix & 0xffffffffULL);
  k += (i >> 20);
  double f = u64_to_f64(ux) - 1.0;
  double s = f / (2.0 + f);
  double z = s * s;
  double w = z * z;
  double t1 = w * (Lg2 + w * (Lg4 + w * Lg6));
  double t2 = z * (Lg1 + w * (Lg3 + w * (Lg5 + w * Lg7)));
  double R = t2 + t1;
  double hfsq = 0.5 * f * f;
  double dk = (double)k;
  return dk * LN2_HI - ((hfsq - (s * (hfsq + R) + dk * LN2_LO)) - f);
}

static NOINLINE double vfx_exp(double x) {
  const double INVLN2 = 1.44269504088896338700e+00;
  const double LN2_HI = 6.93147180369123816490e-01;
  const double LN2_LO = 1.90821492927058770002e-10;
  const double P1 =  1.66666666666666019037e-01;
  const double P2 = -2.77777777770155933842e-03;
  const double P3 =  6.61375632143793436117e-05;
  const double P4 = -1.65339022054652515390e-06;
  const double P5 =  4.13813679705723846039e-08;
  if (x > 709.78) return 1.0 / 0.0;
  if (x < -745.13) return 0.0;
  double fn = __builtin_rint(x * INVLN2);
  int32_t k = (int32_t)fn;
  double hi = x - fn * LN2_HI;
  double lo = fn * LN2_LO;
  double r = hi - lo;
  double t = r * r;
  double c = r - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
  double y = 1.0 - ((lo - (r * c) / (2.0 - c)) - hi);
  if (k == 0) return y;
  if (k >= -1021) {
    uint64_t u = f64_to_u64(y) + ((uint64_t)(int64_t)k << 52);
    return u64_to_f64(u);
  }
  uint64_t u = f64_to_u64(y) + ((uint64_t)(int64_t)(k + 1000) << 52);
  return u64_to_f64(u) * u64_to_f64((uint64_t)(1023 - 1000) << 52);
}

static NOINLINE double vfx_pow_pos(double x, double y) {
  if (y == 0.0 || x == 1.0) return 1.0;
  if (x <= 0.0) return 0.0;
  return vfx_exp(y * vfx_log(x));
}

/* ============================================================================
 * 2. Deterministic Hash, SIMD128 Grid/Col Fill & Scalar Bilinear Sampling
 * ============================================================================ */

static inline double hash2_d(int32_t ix, int32_t iy, int32_t seed) {
  uint32_t h = (uint32_t)ix * 374761393u + (uint32_t)iy * 668265263u + (uint32_t)seed * 982451653u;
  h = (h ^ (h >> 13)) * 1274126177u;
  h ^= h >> 16;
  return (double)h * INV_2_32;
}

static inline double fbm2_exact(double x, double y, int32_t seed, int32_t octaves) {
  double sum = 0.0, amp = 0.5, freq = 1.0;
  uint32_t hs = (uint32_t)seed * 982451653u;
  const uint32_t SD_STEP = 17u * 982451653u;
  const v128_t v_mul = wasm_i32x4_splat(1274126177);
  for (int32_t o = 0; o < octaves; o++) {
    double sx = x * freq, sy = y * freq;
    double flx = d_floor(sx), fly = d_floor(sy);
    int32_t ix = (int32_t)flx, iy = (int32_t)fly;
    double fx = sx - flx, fy = sy - fly;
    double ux = fx * fx * (3.0 - 2.0 * fx);
    double uy = fy * fy * (3.0 - 2.0 * fy);
    uint32_t hx0 = (uint32_t)ix * 374761393u;
    uint32_t hx1 = hx0 + 374761393u;
    uint32_t hy0 = (uint32_t)iy * 668265263u + hs;
    uint32_t hy1 = hy0 + 668265263u;
    v128_t h = wasm_i32x4_make(
      (int32_t)(hx0 + hy0), (int32_t)(hx1 + hy0),
      (int32_t)(hx0 + hy1), (int32_t)(hx1 + hy1)
    );
    h = wasm_i32x4_mul(wasm_v128_xor(h, wasm_u32x4_shr(h, 13)), v_mul);
    h = wasm_v128_xor(h, wasm_u32x4_shr(h, 16));
    double a = (double)(uint32_t)wasm_i32x4_extract_lane(h, 0);
    double b = (double)(uint32_t)wasm_i32x4_extract_lane(h, 1);
    double c = (double)(uint32_t)wasm_i32x4_extract_lane(h, 2);
    double d = (double)(uint32_t)wasm_i32x4_extract_lane(h, 3);
    double ab = a + (b - a) * ux;
    double cd = c + (d - c) * ux;
    sum += amp * (ab + (cd - ab) * uy);
    amp *= 0.5;
    freq *= 2.03;
    hs += SD_STEP;
  }
  return (sum * INV_2_32) / (1.0 - amp * 2.0);
}

static NOINLINE void fill_grid_simd(double *buf, int32_t ix0, int32_t wG, int32_t iy0, int32_t hG, int32_t sd) {
  const uint32_t hs = (uint32_t)sd * 982451653u;
  const v128_t v_step = wasm_i32x4_splat((int32_t)(374761393u * 4u));
  const v128_t v_mul = wasm_i32x4_splat(1274126177);
  const v128_t v_inv = wasm_f64x2_splat(INV_2_32);
  const uint32_t hx_base = (uint32_t)ix0 * 374761393u;
  const v128_t v_hx_init = wasm_i32x4_make(
    (int32_t)hx_base,
    (int32_t)(hx_base + 374761393u),
    (int32_t)(hx_base + 374761393u * 2u),
    (int32_t)(hx_base + 374761393u * 3u)
  );
  double *p = buf;
  for (int32_t dy = 0; dy < hG; dy++) {
    uint32_t hy = (uint32_t)(iy0 + dy) * 668265263u + hs;
    v128_t v_hy = wasm_i32x4_splat((int32_t)hy);
    v128_t v_hx = v_hx_init;
    int32_t dx = 0;
    for (; dx + 4 <= wG; dx += 4) {
      v128_t h = wasm_i32x4_add(v_hx, v_hy);
      h = wasm_i32x4_mul(wasm_v128_xor(h, wasm_u32x4_shr(h, 13)), v_mul);
      h = wasm_v128_xor(h, wasm_u32x4_shr(h, 16));
      v128_t d01 = wasm_f64x2_mul(wasm_f64x2_convert_low_u32x4(h), v_inv);
      v128_t h_hi = wasm_i32x4_shuffle(h, h, 2, 3, 2, 3);
      v128_t d23 = wasm_f64x2_mul(wasm_f64x2_convert_low_u32x4(h_hi), v_inv);
      wasm_v128_store(p, d01);
      wasm_v128_store(p + 2, d23);
      p += 4;
      v_hx = wasm_i32x4_add(v_hx, v_step);
    }
    uint32_t hx = hx_base + (uint32_t)dx * 374761393u;
    for (; dx < wG; dx++) {
      uint32_t h = hx + hy;
      h = (h ^ (h >> 13)) * 1274126177u;
      *p++ = (double)(h ^ (h >> 16)) * INV_2_32;
      hx += 374761393u;
    }
  }
}

static inline void lerp_row_simd(double *out, const double *a, const double *b, int32_t n, double uy) {
  v128_t v_uy = wasm_f64x2_splat(uy);
  int32_t k = 0;
  for (; k + 2 <= n; k += 2) {
    v128_t va = wasm_v128_load(a + k);
    v128_t vb = wasm_v128_load(b + k);
    wasm_v128_store(out + k, wasm_f64x2_add(va, wasm_f64x2_mul(wasm_f64x2_sub(vb, va), v_uy)));
  }
  for (; k < n; k++) out[k] = a[k] + (b[k] - a[k]) * uy;
}

static inline double sample_oct_4(int32_t ix, int32_t iy, double ux, double uy, uint32_t hs) {
  uint32_t hx0 = (uint32_t)ix * 374761393u;
  uint32_t hx1 = hx0 + 374761393u;
  uint32_t hy0 = (uint32_t)iy * 668265263u + hs;
  uint32_t hy1 = hy0 + 668265263u;
  v128_t v_mul = wasm_i32x4_splat(1274126177);
  v128_t h = wasm_i32x4_make(
    (int32_t)(hx0 + hy0), (int32_t)(hx1 + hy0),
    (int32_t)(hx0 + hy1), (int32_t)(hx1 + hy1)
  );
  h = wasm_i32x4_mul(wasm_v128_xor(h, wasm_u32x4_shr(h, 13)), v_mul);
  h = wasm_v128_xor(h, wasm_u32x4_shr(h, 16));
  double a = (double)(uint32_t)wasm_i32x4_extract_lane(h, 0) * INV_2_32;
  double b = (double)(uint32_t)wasm_i32x4_extract_lane(h, 1) * INV_2_32;
  double c = (double)(uint32_t)wasm_i32x4_extract_lane(h, 2) * INV_2_32;
  double d = (double)(uint32_t)wasm_i32x4_extract_lane(h, 3) * INV_2_32;
  double ab = a + (b - a) * ux;
  double cd = c + (d - c) * ux;
  return ab + (cd - ab) * uy;
}

/* ============================================================================
 * 3. IndexSurface Kernels: scanBounds, addLight, disk, addDarkRim, computeFields
 * ============================================================================ */

static inline int32_t find_first_nz(const uint8_t *row, int32_t x0, int32_t x1) {
  int32_t x = x0;
  for (; x + 16 <= x1; x += 16) {
    v128_t v = wasm_v128_load(row + x);
    if (wasm_v128_any_true(v)) {
      v128_t nz = wasm_i8x16_ne(v, wasm_i8x16_splat(0));
      uint32_t m = (uint32_t)wasm_i8x16_bitmask(nz);
      return x + __builtin_ctz(m);
    }
  }
  for (; x < x1; x++) {
    if (row[x]) return x;
  }
  return -1;
}

static inline int32_t find_last_nz(const uint8_t *row, int32_t x0, int32_t x1) {
  int32_t x = x1;
  while (x - 16 >= x0) {
    x -= 16;
    v128_t v = wasm_v128_load(row + x);
    if (wasm_v128_any_true(v)) {
      v128_t nz = wasm_i8x16_ne(v, wasm_i8x16_splat(0));
      uint32_t m = (uint32_t)wasm_i8x16_bitmask(nz);
      return x + (31 - __builtin_clz(m));
    }
  }
  while (x > x0) {
    x--;
    if (row[x]) return x;
  }
  return -1;
}

static void scan_bounds_impl(const uint8_t *level, int32_t w, int32_t h, int32_t out[4]) {
  int32_t minX = w, maxX = -1, minY = h, maxY = -1;
  for (int32_t y = 0; y < h; y++) {
    const uint8_t *row = level + y * w;
    int32_t fx = find_first_nz(row, 0, w);
    if (fx >= 0) {
      minY = y;
      minX = fx;
      int32_t lx = find_last_nz(row, fx, w);
      maxX = lx >= 0 ? lx : fx;
      break;
    }
  }
  if (minY < h) {
    maxY = minY;
    for (int32_t y = h - 1; y > minY; y--) {
      const uint8_t *row = level + y * w;
      int32_t fx = find_first_nz(row, 0, w);
      if (fx >= 0) {
        maxY = y;
        if (fx < minX) minX = fx;
        int32_t lx = find_last_nz(row, maxX + 1, w);
        if (lx > maxX) maxX = lx;
        else if (fx > maxX) maxX = fx;
        break;
      }
    }
    for (int32_t y = minY + 1; y < maxY; y++) {
      const uint8_t *row = level + y * w;
      if (minX > 0) {
        int32_t fx = find_first_nz(row, 0, minX);
        if (fx >= 0) minX = fx;
      }
      if (maxX < w - 1) {
        int32_t lx = find_last_nz(row, maxX + 1, w);
        if (lx >= 0) maxX = lx;
      }
      if (minX == 0 && maxX == w - 1) break;
    }
  }
  out[0] = minX;
  out[1] = maxX;
  out[2] = minY;
  out[3] = maxY;
}

EXPORT void wasm_scan_bounds(const uint8_t *level, int32_t w, int32_t h, int32_t *out) {
  scan_bounds_impl(level, w, h, out);
}

EXPORT void wasm_add_light(
  float *light, uint8_t *lightTint, int32_t w, int32_t h,
  double x, double y, double r, double amount, uint8_t tint,
  int32_t *outYBounds
) {
  double r2 = r * r;
  double invR2 = 1.0 / r2;
  int32_t y0 = (int32_t)d_floor(y - r);
  if (y0 < 0) y0 = 0;
  int32_t y1 = (int32_t)d_ceil(y + r);
  if (y1 > h - 1) y1 = h - 1;
  outYBounds[0] = y0;
  outYBounds[1] = y1;
  if (y0 > y1) return;

  int32_t wm1 = w - 1;
  for (int32_t yy = y0; yy <= y1; yy++) {
    double dy = (double)yy - y;
    double dy2 = dy * dy;
    double rem = r2 - dy2;
    if (rem <= 0.0) continue;
    double span = d_sqrt(rem);
    int32_t x0 = (int32_t)d_floor(x - span);
    if (x0 < 0) x0 = 0;
    int32_t x1 = (int32_t)d_ceil(x + span);
    if (x1 > wm1) x1 = wm1;
    while (x0 <= x1 && ((double)x0 - x) * ((double)x0 - x) + dy2 >= r2) x0++;
    while (x1 >= x0 && ((double)x1 - x) * ((double)x1 - x) + dy2 >= r2) x1--;
    if (x0 > x1) continue;

    float *ltRow = light + yy * w;
    uint8_t *tnRow = lightTint + yy * w;
    for (int32_t xx = x0; xx <= x1; xx++) {
      double dx = (double)xx - x;
      double add = amount * (1.0 - (dx * dx + dy2) * invR2);
      double cur = (double)ltRow[xx];
      if (add > cur * 0.5) tnRow[xx] = tint;
      ltRow[xx] = (float)(cur + add);
    }
  }
}

EXPORT void wasm_disk(
  uint8_t *level, uint8_t *tint, uint8_t *zone, float *flowX, float *flowY,
  int32_t w, int32_t h,
  double cx, double cy, double r, uint8_t ilv,
  uint8_t activeTint, uint8_t activeZone,
  float fx, float fy, int32_t hasFlow,
  int32_t *outFBounds
) {
  double r2 = r * r;
  int32_t y0 = (int32_t)d_floor(cy - r);
  if (y0 < 1) y0 = 1;
  int32_t y1 = (int32_t)d_ceil(cy + r);
  if (y1 > h - 2) y1 = h - 2;
  outFBounds[0] = y0;
  outFBounds[1] = y1;
  if (y0 > y1) return;
  int32_t wm2 = w - 2;

  for (int32_t y = y0; y <= y1; y++) {
    double dy = (double)y - cy;
    double dy2 = dy * dy;
    double rem = r2 - dy2;
    if (rem < 0.0) continue;
    double span = d_sqrt(rem);
    int32_t x0 = (int32_t)d_floor(cx - span);
    if (x0 < 1) x0 = 1;
    int32_t x1 = (int32_t)d_ceil(cx + span);
    if (x1 > wm2) x1 = wm2;
    while (x0 <= x1 && ((double)x0 - cx) * ((double)x0 - cx) + dy2 > r2) x0++;
    while (x1 >= x0 && ((double)x1 - cx) * ((double)x1 - cx) + dy2 > r2) x1--;
    int32_t row = y * w;
    if (hasFlow) {
      for (int32_t x = x0; x <= x1; x++) {
        int32_t i = row + x;
        if (ilv > level[i]) {
          level[i] = ilv;
          tint[i] = activeTint;
          zone[i] = activeZone;
          flowX[i] = fx;
          flowY[i] = fy;
        }
      }
    } else {
      for (int32_t x = x0; x <= x1; x++) {
        int32_t i = row + x;
        if (ilv > level[i]) {
          level[i] = ilv;
          tint[i] = activeTint;
          zone[i] = activeZone;
        }
      }
    }
  }
}

EXPORT void wasm_add_dark_rim(
  uint8_t *level, uint8_t *tint, uint8_t *zone, uint8_t *rimSrc,
  int32_t w, int32_t h, int32_t minNeighborLv
) {
  int32_t b[4];
  scan_bounds_impl(level, w, h, b);
  if (b[0] > b[1]) return;

  int32_t y0 = b[2] - 1; if (y0 < 1) y0 = 1;
  int32_t y1 = b[3] + 1; if (y1 > h - 2) y1 = h - 2;
  int32_t x0 = b[0] - 1; if (x0 < 1) x0 = 1;
  int32_t x1 = b[1] + 1; if (x1 > w - 2) x1 = w - 2;
  if (y0 > y1 || x0 > x1) return;

  int32_t copyY0 = y0 - 1; if (copyY0 < 0) copyY0 = 0;
  int32_t copyY1 = y1 + 1; if (copyY1 > h - 1) copyY1 = h - 1;
  mem_copy(rimSrc + copyY0 * w, level + copyY0 * w, (size_t)(copyY1 - copyY0 + 1) * (size_t)w);

  if (minNeighborLv > 255) return;
  if (minNeighborLv < 1) minNeighborLv = 1;
  v128_t v_zero = wasm_i8x16_splat(0);
  uint8_t minLv8 = (uint8_t)minNeighborLv;
  v128_t v_minLv = wasm_i8x16_splat((int8_t)minLv8);

  for (int32_t y = y0; y <= y1; y++) {
    int32_t row = y * w;
    int32_t x = x0;
    for (; x + 15 <= x1; x += 16) {
      int32_t i0 = row + x;
      v128_t cur = wasm_v128_load(rimSrc + i0);
      v128_t vl = wasm_v128_load(rimSrc + i0 - 1);
      v128_t vr = wasm_v128_load(rimSrc + i0 + 1);
      v128_t vu = wasm_v128_load(rimSrc + i0 - w);
      v128_t vd = wasm_v128_load(rimSrc + i0 + w);
      v128_t mx = wasm_u8x16_max(wasm_u8x16_max(vl, vr), wasm_u8x16_max(vu, vd));
      v128_t cand = wasm_v128_and(wasm_i8x16_eq(cur, v_zero), wasm_u8x16_ge(mx, v_minLv));
      uint32_t mask = (uint32_t)wasm_i8x16_bitmask(cand);
      while (mask) {
        int32_t bit = __builtin_ctz(mask);
        mask &= mask - 1;
        int32_t i = i0 + bit;
        uint8_t l = rimSrc[i - 1], r = rimSrc[i + 1], u = rimSrc[i - w], d = rimSrc[i + w];
        uint8_t maxN = l; int32_t nIdx = i - 1;
        if (r > maxN) { maxN = r; nIdx = i + 1; }
        if (u > maxN) { maxN = u; nIdx = i - w; }
        if (d > maxN) { maxN = d; nIdx = i + w; }
        if (maxN >= minNeighborLv) {
          level[i] = 1;
          tint[i] = tint[nIdx];
          zone[i] = zone[nIdx];
        }
      }
    }
    for (; x <= x1; x++) {
      int32_t i = row + x;
      if (rimSrc[i] > 0) continue;
      uint8_t l = rimSrc[i - 1], r = rimSrc[i + 1], u = rimSrc[i - w], d = rimSrc[i + w];
      if ((l | r | u | d) == 0) continue;
      uint8_t maxN = l; int32_t nIdx = i - 1;
      if (r > maxN) { maxN = r; nIdx = i + 1; }
      if (u > maxN) { maxN = u; nIdx = i - w; }
      if (d > maxN) { maxN = d; nIdx = i + w; }
      if (maxN >= minNeighborLv) {
        level[i] = 1;
        tint[i] = tint[nIdx];
        zone[i] = zone[nIdx];
      }
    }
  }
}

static const uint8_t BIT_INDEX_SUM[256] = {
  0,0,1,1,2,2,3,3,3,3,4,4,5,5,6,6,4,4,5,5,6,6,7,7,7,7,8,8,9,9,10,10,
  5,5,6,6,7,7,8,8,8,8,9,9,10,10,11,11,9,9,10,10,11,11,12,12,12,12,13,13,14,14,15,15,
  6,6,7,7,8,8,9,9,9,9,10,10,11,11,12,12,10,10,11,11,12,12,13,13,13,13,14,14,15,15,16,16,
  11,11,12,12,13,13,14,14,14,14,15,15,16,16,17,17,15,15,16,16,17,17,18,18,18,18,19,19,20,20,21,21,
  7,7,8,8,9,9,10,10,10,10,11,11,12,12,13,13,11,11,12,12,13,13,14,14,14,14,15,15,16,16,17,17,
  12,12,13,13,14,14,15,15,15,15,16,16,17,17,18,18,16,16,17,17,18,18,19,19,19,19,20,20,21,21,22,22,
  13,13,14,14,15,15,16,16,16,16,17,17,18,18,19,19,17,17,18,18,19,19,20,20,20,20,21,21,22,22,23,23,
  18,18,19,19,20,20,21,21,21,21,22,22,23,23,24,24,22,22,23,23,24,24,25,25,25,25,26,26,27,27,28,28
};

EXPORT int32_t wasm_compute_fields(
  const uint8_t *level, uint8_t *edgeDist, uint16_t *dist16, float *distF32,
  int32_t w, int32_t h,
  int32_t maxBand, int32_t needDist, int32_t mask,
  int32_t wroteEdgeDist, int32_t prevEdY0, int32_t prevEdY1,
  int32_t *edgeOut, int32_t *hotOut, int32_t maxPts,
  int32_t *statsOut, double *sumOut
) {
  int32_t b[4];
  scan_bounds_impl(level, w, h, b);
  statsOut[0] = b[0]; statsOut[1] = b[1]; statsOut[2] = b[2]; statsOut[3] = b[3];
  statsOut[4] = 0; statsOut[5] = 0; statsOut[6] = 0;
  statsOut[7] = 0; statsOut[8] = 0;
  statsOut[9] = wroteEdgeDist; statsOut[10] = prevEdY0; statsOut[11] = prevEdY1;
  sumOut[0] = 0.0; sumOut[1] = 0.0;

  if (b[0] > b[1]) {
    if (needDist) {
      if (edgeDist == NULL) return 0;
      if (wroteEdgeDist) {
        if (prevEdY0 < 0 || prevEdY1 < prevEdY0 || prevEdY1 >= h) return 0;
        mem_fill_u8(edgeDist + prevEdY0 * w, 255, (size_t)(prevEdY1 - prevEdY0 + 1) * (size_t)w);
        statsOut[9] = 0;
        statsOut[10] = h;
        statsOut[11] = -1;
      }
    }
    return 1;
  }

  v128_t v_zero = wasm_i8x16_splat(0);

  if (needDist) {
    if (edgeDist == NULL || maxBand < 0 || maxBand > 1000000) return 0;
    if (maxBand <= 20) {
      if (dist16 == NULL) return 0;
    } else {
      if (distF32 == NULL) return 0;
    }

    int32_t pad = maxBand + 1;
    int32_t bx0 = b[0] - pad; if (bx0 < 0) bx0 = 0;
    int32_t bx1 = b[1] + pad; if (bx1 > w - 1) bx1 = w - 1;
    int32_t by0 = b[2] - pad; if (by0 < 0) by0 = 0;
    int32_t by1 = b[3] + pad; if (by1 > h - 1) by1 = h - 1;

    if (wroteEdgeDist) {
      if (prevEdY0 < 0 || prevEdY1 < prevEdY0 || prevEdY1 >= h) return 0;
      mem_fill_u8(edgeDist + prevEdY0 * w, 255, (size_t)(prevEdY1 - prevEdY0 + 1) * (size_t)w);
    }
    statsOut[9] = 1;
    statsOut[10] = by0;
    statsOut[11] = by1;

    int32_t ey0 = by0 < 1 ? 1 : by0;
    int32_t ey1 = by1 > h - 2 ? h - 2 : by1;
    int32_t ex0 = bx0 < 1 ? 1 : bx0;
    int32_t ex1 = bx1 > w - 2 ? w - 2 : bx1;

    if (maxBand <= 20 && dist16 != NULL) {
      uint16_t *d = dist16;
      const uint32_t maxBand1000 = (uint32_t)(maxBand * 1000);
      const uint32_t INF = 60000u;

      {
        int32_t row0 = by0 * w;
        d[row0 + bx0] = level[row0 + bx0] > 0 ? 0 : (uint16_t)INF;
        for (int32_t x = bx0 + 1; x <= bx1; x++) {
          int32_t i = row0 + x;
          if (level[i] > 0) d[i] = 0;
          else {
            uint32_t t = (uint32_t)d[i - 1] + 1000u;
            d[i] = (uint16_t)(t < INF ? t : INF);
          }
        }
        for (int32_t y = by0 + 1; y <= by1; y++) {
          int32_t row = y * w;
          int32_t upRow = row - w;
          {
            int32_t i = row + bx0;
            if (level[i] > 0) d[i] = 0;
            else {
              uint32_t v = (uint32_t)d[upRow + bx0] + 1000u;
              if (v > INF) v = INF;
              if (bx0 < bx1) {
                uint32_t t = (uint32_t)d[upRow + bx0 + 1] + 1414u;
                if (t < v) v = t;
              }
              d[i] = (uint16_t)v;
            }
          }
          uint32_t prev = d[row + bx0];
          uint32_t uLeft = d[upRow + bx0];
          uint32_t uMid = bx0 < bx1 ? (uint32_t)d[upRow + bx0 + 1] : INF;
          int32_t x = bx0 + 1;
          while (x < bx1) {
            if (x + 16 <= bx1) {
              v128_t lv16 = wasm_v128_load(level + row + x);
              if (wasm_i8x16_all_true(lv16)) {
                wasm_v128_store(d + row + x, v_zero);
                wasm_v128_store(d + row + x + 8, v_zero);
                prev = 0;
                x += 16;
                uLeft = d[upRow + x - 1];
                uMid = d[upRow + x];
                continue;
              }
            }
            int32_t i = row + x;
            uint32_t uRight = d[upRow + x + 1];
            if (level[i] > 0) {
              d[i] = 0;
              prev = 0;
            } else {
              uint32_t v = prev + 1000u;
              uint32_t t = uMid + 1000u; if (t < v) v = t;
              t = uLeft + 1414u; if (t < v) v = t;
              t = uRight + 1414u; if (t < v) v = t;
              if (v > INF) v = INF;
              d[i] = (uint16_t)v;
              prev = v;
            }
            uLeft = uMid;
            uMid = uRight;
            x++;
          }
          if (bx1 > bx0) {
            int32_t i = row + bx1;
            if (level[i] > 0) d[i] = 0;
            else {
              uint32_t v = (uint32_t)d[i - 1] + 1000u;
              uint32_t t = (uint32_t)d[upRow + bx1] + 1000u; if (t < v) v = t;
              t = (uint32_t)d[upRow + bx1 - 1] + 1414u; if (t < v) v = t;
              d[i] = (uint16_t)(v < INF ? v : INF);
            }
          }
        }
      }
      {
        int32_t rowLast = by1 * w;
        int32_t lastInY = (by1 >= ey0 && by1 <= ey1);
        if (lastInY && bx1 >= ex0 && bx1 <= ex1) {
          uint32_t v = d[rowLast + bx1];
          edgeDist[rowLast + bx1] = v == 0 ? 0 : (v > maxBand1000 ? 255 : (uint8_t)(((v + 500u) * 67109u) >> 26));
        }
        for (int32_t x = bx1 - 1; x >= bx0; x--) {
          int32_t i = rowLast + x;
          uint32_t v = d[i];
          if (v != 0) {
            uint32_t t = (uint32_t)d[i + 1] + 1000u;
            if (t < v) { v = t; d[i] = (uint16_t)v; }
          }
          if (lastInY && x >= ex0 && x <= ex1) {
            edgeDist[i] = v == 0 ? 0 : (v > maxBand1000 ? 255 : (uint8_t)(((v + 500u) * 67109u) >> 26));
          }
        }
        for (int32_t y = by1 - 1; y >= by0; y--) {
          int32_t row = y * w;
          int32_t dnRow = row + w;
          int32_t inY = (y >= ey0 && y <= ey1);
          {
            int32_t i = row + bx1;
            uint32_t v = d[i];
            if (v != 0) {
              uint32_t t = (uint32_t)d[dnRow + bx1] + 1000u; if (t < v) v = t;
              if (bx1 > bx0) {
                t = (uint32_t)d[dnRow + bx1 - 1] + 1414u;
                if (t < v) v = t;
              }
              d[i] = (uint16_t)v;
            }
            if (inY && bx1 >= ex0 && bx1 <= ex1) {
              edgeDist[i] = v == 0 ? 0 : (v > maxBand1000 ? 255 : (uint8_t)(((v + 500u) * 67109u) >> 26));
            }
          }
          uint32_t prev = d[row + bx1];
          uint32_t dRight = d[dnRow + bx1];
          uint32_t dMid = bx1 > bx0 ? (uint32_t)d[dnRow + bx1 - 1] : INF;
          if (inY) {
            int32_t x = bx1 - 1;
            while (x > bx0) {
              if (x - 15 > bx0) {
                v128_t d0 = wasm_v128_load(d + row + x - 15);
                v128_t d1 = wasm_v128_load(d + row + x - 7);
                if (!wasm_v128_any_true(wasm_v128_or(d0, d1))) {
                  wasm_v128_store(edgeDist + row + x - 15, v_zero);
                  prev = 0;
                  x -= 16;
                  dRight = d[dnRow + x + 1];
                  dMid = d[dnRow + x];
                  continue;
                }
              }
              int32_t i = row + x;
              uint32_t dLeft = d[dnRow + x - 1];
              uint32_t v = d[i];
              if (v == 0) {
                edgeDist[i] = 0;
                prev = 0;
              } else {
                uint32_t t = prev + 1000u; if (t < v) v = t;
                t = dMid + 1000u; if (t < v) v = t;
                t = dRight + 1414u; if (t < v) v = t;
                t = dLeft + 1414u; if (t < v) v = t;
                d[i] = (uint16_t)v;
                prev = v;
                edgeDist[i] = v > maxBand1000 ? 255 : (uint8_t)(((v + 500u) * 67109u) >> 26);
              }
              dRight = dMid;
              dMid = dLeft;
              x--;
            }
          } else {
            for (int32_t x = bx1 - 1; x > bx0; x--) {
              int32_t i = row + x;
              uint32_t dLeft = d[dnRow + x - 1];
              uint32_t v = d[i];
              if (v == 0) {
                prev = 0;
              } else {
                uint32_t t = prev + 1000u; if (t < v) v = t;
                t = dMid + 1000u; if (t < v) v = t;
                t = dRight + 1414u; if (t < v) v = t;
                t = dLeft + 1414u; if (t < v) v = t;
                d[i] = (uint16_t)v;
                prev = v;
              }
              dRight = dMid;
              dMid = dLeft;
            }
          }
          if (bx0 < bx1) {
            int32_t i = row + bx0;
            uint32_t v = d[i];
            if (v != 0) {
              uint32_t t = (uint32_t)d[i + 1] + 1000u; if (t < v) v = t;
              t = (uint32_t)d[dnRow + bx0] + 1000u; if (t < v) v = t;
              t = (uint32_t)d[dnRow + bx0 + 1] + 1414u; if (t < v) v = t;
              d[i] = (uint16_t)v;
            }
            if (inY && bx0 >= ex0 && bx0 <= ex1) {
              edgeDist[i] = v == 0 ? 0 : (v > maxBand1000 ? 255 : (uint8_t)(((v + 500u) * 67109u) >> 26));
            }
          }
        }
      }
    } else if (distF32 != NULL) {
      float *d = distF32;
      for (int32_t y = by0; y <= by1; y++) {
        int32_t row = y * w;
        for (int32_t x = bx0; x <= bx1; x++) d[row + x] = level[row + x] > 0 ? 0.0f : 1e4f;
      }
      int32_t row0 = by0 * w;
      for (int32_t x = bx0 + 1; x <= bx1; x++) {
        int32_t i = row0 + x;
        double v = d[i];
        if (v != 0.0) { double t = (double)d[i - 1] + 1.0; if (t < v) d[i] = (float)t; }
      }
      for (int32_t y = by0 + 1; y <= by1; y++) {
        int32_t row = y * w;
        for (int32_t x = bx0; x <= bx1; x++) {
          int32_t i = row + x;
          double v = d[i];
          if (v == 0.0) continue;
          int32_t up = i - w;
          if (x > bx0) { double t = (double)d[i - 1] + 1.0; if (t < v) v = t; }
          double t = (double)d[up] + 1.0; if (t < v) v = t;
          if (x > bx0) { t = (double)d[up - 1] + 1.414; if (t < v) v = t; }
          if (x < bx1) { t = (double)d[up + 1] + 1.414; if (t < v) v = t; }
          d[i] = (float)v;
        }
      }
      int32_t rowLast = by1 * w;
      for (int32_t x = bx1 - 1; x >= bx0; x--) {
        int32_t i = rowLast + x;
        double v = d[i];
        if (v != 0.0) { double t = (double)d[i + 1] + 1.0; if (t < v) d[i] = (float)t; }
      }
      for (int32_t y = by1 - 1; y >= by0; y--) {
        int32_t row = y * w;
        for (int32_t x = bx1; x >= bx0; x--) {
          int32_t i = row + x;
          double v = d[i];
          if (v == 0.0) continue;
          int32_t dn = i + w;
          if (x < bx1) { double t = (double)d[i + 1] + 1.0; if (t < v) v = t; }
          double t = (double)d[dn] + 1.0; if (t < v) v = t;
          if (x < bx1) { t = (double)d[dn + 1] + 1.414; if (t < v) v = t; }
          if (x > bx0) { t = (double)d[dn - 1] + 1.414; if (t < v) v = t; }
          d[i] = (float)v;
        }
      }
      for (int32_t y = ey0; y <= ey1; y++) {
        int32_t row = y * w;
        for (int32_t x = ex0; x <= ex1; x++) {
          int32_t i = row + x;
          double dv = d[i];
          if (dv == 0.0) edgeDist[i] = 0;
          else if (dv > (double)maxBand) edgeDist[i] = 255;
          else {
            int32_t r = js_round_i32(dv);
            edgeDist[i] = (uint8_t)(r > 254 ? 254 : r);
          }
        }
      }
    } else {
      return 0;
    }
  }

  int32_t y0 = b[2] < 1 ? 1 : b[2];
  int32_t y1 = b[3] > h - 2 ? h - 2 : b[3];
  int32_t x0 = b[0] < 1 ? 1 : b[0];
  int32_t x1 = b[1] > w - 2 ? w - 2 : b[1];
  int32_t wantEdge = (mask & 1) != 0;
  int32_t wantHot = (mask & 2) != 0;
  int32_t count = 0;
  int64_t sx = 0, sy = 0;
  int32_t edgeCount = 0, hotCount = 0;
  v128_t v_six = wasm_i8x16_splat(MAX_LEVEL);

  for (int32_t y = y0; y <= y1; y++) {
    int32_t row = y * w;
    int32_t yShift = y << 16;
    int32_t x = x0;
    for (; x + 15 <= x1; x += 16) {
      int32_t i0 = row + x;
      v128_t lv16 = wasm_v128_load(level + i0);
      if (!wasm_v128_any_true(lv16)) continue;
      v128_t nzVec = wasm_i8x16_ne(lv16, v_zero);
      uint32_t nzMask = (uint32_t)wasm_i8x16_bitmask(nzVec);
      if (nzMask == 0xffffu) {
        count += 16;
        sx += (int64_t)16 * (int64_t)x + 120;
        sy += (int64_t)16 * (int64_t)y;
      } else {
        uint32_t lo8 = nzMask & 0xffu;
        uint32_t hi8 = nzMask >> 8;
        int32_t cLo = __builtin_popcount(lo8);
        int32_t cHi = __builtin_popcount(hi8);
        int32_t cnt = cLo + cHi;
        count += cnt;
        sx += (int64_t)cnt * (int64_t)x + (int64_t)BIT_INDEX_SUM[lo8] + (int64_t)BIT_INDEX_SUM[hi8] + (int64_t)(8 * cHi);
        sy += (int64_t)cnt * (int64_t)y;
      }
      if (wantHot) {
        uint32_t hm = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(lv16, v_six));
        while (hm) {
          int32_t bit = __builtin_ctz(hm);
          hm &= hm - 1;
          if (hotCount < maxPts) hotOut[hotCount++] = yShift | (x + bit);
        }
      }
      if (wantEdge) {
        v128_t vl = wasm_v128_load(level + i0 - 1);
        v128_t vr = wasm_v128_load(level + i0 + 1);
        v128_t vu = wasm_v128_load(level + i0 - w);
        v128_t vd = wasm_v128_load(level + i0 + w);
        v128_t zNbr = wasm_v128_or(
          wasm_v128_or(wasm_i8x16_eq(vl, v_zero), wasm_i8x16_eq(vr, v_zero)),
          wasm_v128_or(wasm_i8x16_eq(vu, v_zero), wasm_i8x16_eq(vd, v_zero))
        );
        uint32_t em = (uint32_t)wasm_i8x16_bitmask(wasm_v128_and(nzVec, zNbr));
        while (em) {
          int32_t bit = __builtin_ctz(em);
          em &= em - 1;
          if (edgeCount < maxPts) edgeOut[edgeCount++] = yShift | (x + bit);
        }
      }
    }
    for (; x <= x1; x++) {
      int32_t i = row + x;
      uint8_t lv = level[i];
      if (!lv) continue;
      count++; sx += x; sy += y;
      if (wantHot && lv == MAX_LEVEL && hotCount < maxPts) {
        hotOut[hotCount++] = yShift | x;
      }
      if (wantEdge && (!level[i - 1] || !level[i + 1] || !level[i - w] || !level[i + w]) && edgeCount < maxPts) {
        edgeOut[edgeCount++] = yShift | x;
      }
    }
  }

  statsOut[4] = count;
  statsOut[5] = 0;
  statsOut[6] = 0;
  statsOut[7] = edgeCount;
  statsOut[8] = hotCount;
  sumOut[0] = (double)sx;
  sumOut[1] = (double)sy;
  return 1;
}

/* ============================================================================
 * 4. Compositor SIMD128 Kernel (fused prep + 16-pixel swizzle LUT)
 * ============================================================================ */

static const double BAYER4_TH[16] = {
  (0.5 / 16.0) + 0.14,  (8.5 / 16.0) + 0.14,  (2.5 / 16.0) + 0.14,  (10.5 / 16.0) + 0.14,
  (12.5 / 16.0) + 0.14, (4.5 / 16.0) + 0.14,  (14.5 / 16.0) + 0.14, (6.5 / 16.0) + 0.14,
  (3.5 / 16.0) + 0.14,  (11.5 / 16.0) + 0.14, (1.5 / 16.0) + 0.14,  (9.5 / 16.0) + 0.14,
  (15.5 / 16.0) + 0.14, (7.5 / 16.0) + 0.14,  (13.5 / 16.0) + 0.14, (5.5 / 16.0) + 0.14
};

/* Fused compose prep: computes active [yStart, yEnd] and hasBack in ONE call */
EXPORT void wasm_compose_prep(
  const uint8_t *level, const uint8_t *zone, int32_t w, int32_t h,
  int32_t hasLightBounds, int32_t lMinY, int32_t lMaxY, int32_t hasGlow, int32_t checkBack,
  int32_t *out /* [yStart, yEnd, hasBack] */
) {
  int32_t b[4];
  scan_bounds_impl(level, w, h, b);
  int32_t hasLv = b[0] <= b[1];
  int32_t yStart = hasLv ? b[2] : h;
  int32_t yEnd = hasLv ? b[3] : -1;
  if (hasLightBounds && hasGlow) {
    if (lMinY < yStart) yStart = lMinY;
    if (lMaxY > yEnd) yEnd = lMaxY;
  }
  int32_t hasBack = 0;
  if (checkBack && hasLv) {
    int32_t start = b[2] * w;
    int32_t end = (b[3] + 1) * w;
    v128_t v_zero = wasm_i8x16_splat(0);
    v128_t v_one = wasm_i8x16_splat(1);
    int32_t i = start;
    for (; i + 16 <= end; i += 16) {
      v128_t lv = wasm_v128_load(level + i);
      if (!wasm_v128_any_true(lv)) continue;
      v128_t zn = wasm_v128_load(zone + i);
      if (wasm_v128_any_true(wasm_v128_and(wasm_i8x16_ne(lv, v_zero), wasm_i8x16_eq(zn, v_one)))) {
        hasBack = 1;
        break;
      }
    }
    if (!hasBack) {
      for (; i < end; i++) {
        if (level[i] && zone[i] == 1) { hasBack = 1; break; }
      }
    }
  }
  out[0] = yStart;
  out[1] = yEnd;
  out[2] = hasBack;
}

static inline void blend_glow_over_px(uint8_t *front, uint32_t *front32, int32_t i, uint32_t sa, uint32_t packed) {
  if ((front32[i] >> 24) == 0) {
    front32[i] = packed;
    return;
  }
  int32_t o = i << 2;
  double sr = (double)(packed & 255u);
  double sg = (double)((packed >> 8) & 255u);
  double sb = (double)((packed >> 16) & 255u);
  double a = (double)sa * INV_255;
  double da = (double)front[o + 3] * INV_255;
  double da1a = da * (1.0 - a);
  double oa = a + da1a;
  double inv = 1.0 / oa;
  front[o]     = clamp_u8_even((sr * a + (double)front[o]     * da1a) * inv);
  front[o + 1] = clamp_u8_even((sg * a + (double)front[o + 1] * da1a) * inv);
  front[o + 2] = clamp_u8_even((sb * a + (double)front[o + 2] * da1a) * inv);
  front[o + 3] = clamp_u8_even(oa * 255.0);
}

static inline void swizzle_write_16(
  uint8_t *dst, v128_t lv16, v128_t v_six, v128_t v_zero,
  v128_t v_palR, v128_t v_palG, v128_t v_palB, v128_t v_palA
) {
  v128_t clv = wasm_u8x16_min(lv16, v_six);
  v128_t r = wasm_i8x16_swizzle(v_palR, clv);
  v128_t g = wasm_i8x16_swizzle(v_palG, clv);
  v128_t b = wasm_i8x16_swizzle(v_palB, clv);
  v128_t a = wasm_i8x16_swizzle(v_palA, clv);

  v128_t rg_lo = wasm_i8x16_shuffle(r, g, 0,16, 1,17, 2,18, 3,19, 4,20, 5,21, 6,22, 7,23);
  v128_t rg_hi = wasm_i8x16_shuffle(r, g, 8,24, 9,25, 10,26, 11,27, 12,28, 13,29, 14,30, 15,31);
  v128_t ba_lo = wasm_i8x16_shuffle(b, a, 0,16, 1,17, 2,18, 3,19, 4,20, 5,21, 6,22, 7,23);
  v128_t ba_hi = wasm_i8x16_shuffle(b, a, 8,24, 9,25, 10,26, 11,27, 12,28, 13,29, 14,30, 15,31);

  v128_t p0 = wasm_i16x8_shuffle(rg_lo, ba_lo, 0,8, 1,9, 2,10, 3,11);
  v128_t p1 = wasm_i16x8_shuffle(rg_lo, ba_lo, 4,12, 5,13, 6,14, 7,15);
  v128_t p2 = wasm_i16x8_shuffle(rg_hi, ba_hi, 0,8, 1,9, 2,10, 3,11);
  v128_t p3 = wasm_i16x8_shuffle(rg_hi, ba_hi, 4,12, 5,13, 6,14, 7,15);

  if (wasm_i8x16_all_true(lv16)) {
    wasm_v128_store(dst, p0);
    wasm_v128_store(dst + 16, p1);
    wasm_v128_store(dst + 32, p2);
    wasm_v128_store(dst + 48, p3);
  } else {
    v128_t nz = wasm_i8x16_ne(lv16, v_zero);
    v128_t m0 = wasm_i8x16_shuffle(nz, nz, 0,0,0,0, 1,1,1,1, 2,2,2,2, 3,3,3,3);
    v128_t m1 = wasm_i8x16_shuffle(nz, nz, 4,4,4,4, 5,5,5,5, 6,6,6,6, 7,7,7,7);
    v128_t m2 = wasm_i8x16_shuffle(nz, nz, 8,8,8,8, 9,9,9,9, 10,10,10,10, 11,11,11,11);
    v128_t m3 = wasm_i8x16_shuffle(nz, nz, 12,12,12,12, 13,13,13,13, 14,14,14,14, 15,15,15,15);
    wasm_v128_store(dst,      wasm_v128_bitselect(p0, wasm_v128_load(dst),      m0));
    wasm_v128_store(dst + 16, wasm_v128_bitselect(p1, wasm_v128_load(dst + 16), m1));
    wasm_v128_store(dst + 32, wasm_v128_bitselect(p2, wasm_v128_load(dst + 32), m2));
    wasm_v128_store(dst + 48, wasm_v128_bitselect(p3, wasm_v128_load(dst + 48), m3));
  }
}

EXPORT int32_t wasm_compose_core(
  const uint8_t *level, const uint8_t *tint, const uint8_t *zone,
  const float *light, const uint8_t *lightTint,
  int32_t w, int32_t h,
  const uint32_t *palFront32, const uint32_t *palBack32, const uint32_t *palGlow32,
  const double *palRawF64, int32_t palCount,
  uint8_t *front, uint8_t *back, int32_t hasBack,
  double glow, int32_t blendOverMode,
  int32_t hasLightBounds, int32_t lMinY, int32_t lMaxY,
  int32_t yStart, int32_t yEnd
) {
  (void)h;
  uint32_t *front32 = (uint32_t *)front;
  uint32_t *back32 = hasBack ? (uint32_t *)back : NULL;
  const int32_t hasGlow = glow > 0.0;
  const int32_t singlePal = palCount == 1;
  int32_t wroteBack = 0;
  v128_t v_zero = wasm_i8x16_splat(0);
  v128_t v_six = wasm_i8x16_splat(6);

  if (singlePal) {
    uint8_t lutR[16], lutG[16], lutB[16], lutA[16];
    lutR[0] = lutG[0] = lutB[0] = lutA[0] = 0;
    for (int32_t lv = 1; lv <= 6; lv++) {
      uint32_t p = palFront32[lv];
      lutR[lv] = (uint8_t)(p & 255u);
      lutG[lv] = (uint8_t)((p >> 8) & 255u);
      lutB[lv] = (uint8_t)((p >> 16) & 255u);
      lutA[lv] = 255u;
    }
    for (int32_t lv = 7; lv < 16; lv++) {
      lutR[lv] = lutR[6]; lutG[lv] = lutG[6]; lutB[lv] = lutB[6]; lutA[lv] = 255u;
    }
    v128_t v_palR = wasm_v128_load(lutR);
    v128_t v_palG = wasm_v128_load(lutG);
    v128_t v_palB = wasm_v128_load(lutB);
    v128_t v_palA = wasm_v128_load(lutA);
    v128_t v_04f = wasm_f32x4_splat(0.4f);
    v128_t v_008f = wasm_f32x4_splat(0.08f);

    const uint32_t gLo32 = palGlow32[0], gMid32 = palGlow32[1], gHi32 = palGlow32[2];
    const double gc0 = palRawF64[4 * 3 + 0];
    const double gc1 = palRawF64[4 * 3 + 1];
    const double gc2 = palRawF64[4 * 3 + 2];

    for (int32_t y = yStart; y <= yEnd; y++) {
      int32_t row = y * w;
      int32_t rowHasLight = hasLightBounds && y >= lMinY && y <= lMaxY;

      if (!rowHasLight) {
        int32_t x = 0;
        for (; x + 16 <= w; x += 16) {
          int32_t i0 = row + x;
          v128_t lv16 = wasm_v128_load(level + i0);
          if (!wasm_v128_any_true(lv16)) continue;
          if (!wasm_v128_any_true(wasm_v128_load(zone + i0))) {
            swizzle_write_16(front + (i0 << 2), lv16, v_six, v_zero, v_palR, v_palG, v_palB, v_palA);
            continue;
          }
          for (int32_t j = 0; j < 16; j++) {
            int32_t i = i0 + j;
            uint8_t lv = level[i];
            if (!lv) continue;
            uint8_t clv = lv > 6 ? 6 : lv;
            if (zone[i] == 1) {
              if (back32) { back32[i] = palBack32[clv]; wroteBack = 1; }
            } else {
              front32[i] = palFront32[clv];
            }
          }
        }
        for (; x < w; x++) {
          int32_t i = row + x;
          uint8_t lv = level[i];
          if (!lv) continue;
          uint8_t clv = lv > 6 ? 6 : lv;
          if (zone[i] == 1) {
            if (back32) { back32[i] = palBack32[clv]; wroteBack = 1; }
          } else {
            front32[i] = palFront32[clv];
          }
        }
        continue;
      }

      const int32_t bayerRow = (y & 3) << 2;
      int32_t x = 0;
      for (; x + 16 <= w; x += 16) {
        int32_t i0 = row + x;
        v128_t lv16 = wasm_v128_load(level + i0);
        v128_t l0 = wasm_v128_load(light + i0);
        v128_t l1 = wasm_v128_load(light + i0 + 4);
        v128_t l2 = wasm_v128_load(light + i0 + 8);
        v128_t l3 = wasm_v128_load(light + i0 + 12);

        v128_t g0 = wasm_f32x4_gt(l0, v_008f);
        v128_t g1 = wasm_f32x4_gt(l1, v_008f);
        v128_t g2 = wasm_f32x4_gt(l2, v_008f);
        v128_t g3 = wasm_f32x4_gt(l3, v_008f);
        int32_t anyLv = wasm_v128_any_true(lv16);
        int32_t anyGlowLt = wasm_v128_any_true(wasm_v128_or(wasm_v128_or(g0, g1), wasm_v128_or(g2, g3)));
        if (!anyLv) {
          if (!hasGlow || !anyGlowLt) continue;
          for (int32_t j = 0; j < 16; j++) {
            int32_t i = i0 + j;
            double li = (double)light[i];
            if (li > 0.08) {
              if (!blendOverMode && (front32[i] >> 24) != 0) continue;
              double L = li * glow;
              double Lc = L > 1.2 ? 1.2 : L;
              if (Lc > BAYER4_TH[bayerRow | ((x + j) & 3)]) {
                uint32_t packed = Lc > 0.85 ? gHi32 : (Lc > 0.48 ? gMid32 : gLo32);
                if (!blendOverMode) front32[i] = packed;
                else blend_glow_over_px(front, front32, i, Lc > 0.85 ? 215u : 145u, packed);
              }
            }
          }
          continue;
        }
        v128_t lt0 = wasm_f32x4_lt(l0, v_04f);
        v128_t lt1 = wasm_f32x4_lt(l1, v_04f);
        v128_t lt2 = wasm_f32x4_lt(l2, v_04f);
        v128_t lt3 = wasm_f32x4_lt(l3, v_04f);
        int32_t anyBoostLt = !wasm_i32x4_all_true(wasm_v128_and(wasm_v128_and(lt0, lt1), wasm_v128_and(lt2, lt3)));
        int32_t anyZone = wasm_v128_any_true(wasm_v128_load(zone + i0));
        if (!anyBoostLt && !anyZone &&
            (!hasGlow || !anyGlowLt || wasm_i8x16_all_true(lv16))) {
          swizzle_write_16(front + (i0 << 2), lv16, v_six, v_zero, v_palR, v_palG, v_palB, v_palA);
          continue;
        }
        v128_t ltVecs[4] = { lt0, lt1, lt2, lt3 };
        v128_t gVecs[4] = { g0, g1, g2, g3 };
        for (int32_t q = 0; q < 4; q++) {
          int32_t q0 = i0 + (q << 2);
          int32_t qBoost = anyBoostLt && !wasm_i32x4_all_true(ltVecs[q]);
          int32_t qGlow = hasGlow && anyGlowLt && wasm_v128_any_true(gVecs[q]);
          if (!qBoost && !qGlow && (!anyZone || !(zone[q0] | zone[q0 + 1] | zone[q0 + 2] | zone[q0 + 3]))) {
            for (int32_t j = 0; j < 4; j++) {
              uint8_t lv = level[q0 + j];
              if (lv) front32[q0 + j] = palFront32[lv > 6 ? 6 : lv];
            }
            continue;
          }
          for (int32_t j = 0; j < 4; j++) {
            int32_t i = q0 + j;
            uint8_t lv = level[i];
            if (lv) {
              uint8_t clv = lv > 6 ? 6 : lv;
              double li = (double)light[i];
              if (zone[i] == 0) {
                if (clv < 2 || !(li > 0.4)) {
                  front32[i] = palFront32[clv];
                } else {
                  double lBoost = d_min(0.22, (li - 0.4) * 0.18);
                  const double *c = palRawF64 + clv * 3;
                  int32_t o = i << 2;
                  front[o]     = clamp_u8_even(c[0] + gc0 * lBoost);
                  front[o + 1] = clamp_u8_even(c[1] + gc1 * lBoost);
                  front[o + 2] = clamp_u8_even(c[2] + gc2 * lBoost);
                  front[o + 3] = 255;
                }
              } else if (back32) {
                wroteBack = 1;
                if (clv < 2 || !(li > 0.4)) {
                  back32[i] = palBack32[clv];
                } else {
                  double lBoost = d_min(0.22, (li - 0.4) * 0.18);
                  const double *c = palRawF64 + clv * 3;
                  int32_t o = i << 2;
                  back[o]     = clamp_u8_even(c[0] * 0.72 + gc0 * lBoost);
                  back[o + 1] = clamp_u8_even(c[1] * 0.72 + gc1 * lBoost);
                  back[o + 2] = clamp_u8_even(c[2] * 0.72 + gc2 * lBoost);
                  back[o + 3] = 255;
                }
              }
            } else if (hasGlow) {
              double li = (double)light[i];
              if (li > 0.08) {
                if (!blendOverMode && (front32[i] >> 24) != 0) continue;
                double L = li * glow;
                double Lc = L > 1.2 ? 1.2 : L;
                if (Lc > BAYER4_TH[bayerRow | ((x + (q << 2) + j) & 3)]) {
                  uint32_t packed = Lc > 0.85 ? gHi32 : (Lc > 0.48 ? gMid32 : gLo32);
                  if (!blendOverMode) front32[i] = packed;
                  else blend_glow_over_px(front, front32, i, Lc > 0.85 ? 215u : 145u, packed);
                }
              }
            }
          }
        }
      }
      for (; x < w; x++) {
        int32_t i = row + x;
        uint8_t lv = level[i];
        if (lv) {
          uint8_t clv = lv > 6 ? 6 : lv;
          double li = (double)light[i];
          if (zone[i] == 0) {
            if (clv < 2 || !(li > 0.4)) front32[i] = palFront32[clv];
            else {
              double lBoost = d_min(0.22, (li - 0.4) * 0.18);
              const double *c = palRawF64 + clv * 3;
              int32_t o = i << 2;
              front[o]     = clamp_u8_even(c[0] + gc0 * lBoost);
              front[o + 1] = clamp_u8_even(c[1] + gc1 * lBoost);
              front[o + 2] = clamp_u8_even(c[2] + gc2 * lBoost);
              front[o + 3] = 255;
            }
          } else if (back32) {
            wroteBack = 1;
            if (clv < 2 || !(li > 0.4)) back32[i] = palBack32[clv];
            else {
              double lBoost = d_min(0.22, (li - 0.4) * 0.18);
              const double *c = palRawF64 + clv * 3;
              int32_t o = i << 2;
              back[o]     = clamp_u8_even(c[0] * 0.72 + gc0 * lBoost);
              back[o + 1] = clamp_u8_even(c[1] * 0.72 + gc1 * lBoost);
              back[o + 2] = clamp_u8_even(c[2] * 0.72 + gc2 * lBoost);
              back[o + 3] = 255;
            }
          }
        } else if (hasGlow) {
          double li = (double)light[i];
          if (li > 0.08) {
            if (!blendOverMode && (front32[i] >> 24) != 0) continue;
            double L = li * glow;
            double Lc = L > 1.2 ? 1.2 : L;
            if (Lc > BAYER4_TH[bayerRow | (x & 3)]) {
              uint32_t packed = Lc > 0.85 ? gHi32 : (Lc > 0.48 ? gMid32 : gLo32);
              if (!blendOverMode) front32[i] = packed;
              else blend_glow_over_px(front, front32, i, Lc > 0.85 ? 215u : 145u, packed);
            }
          }
        }
      }
    }
    return wroteBack;
  }

  for (int32_t y = yStart; y <= yEnd; y++) {
    int32_t row = y * w;
    int32_t rowHasLight = hasLightBounds && y >= lMinY && y <= lMaxY;
    const int32_t bayerRow = (y & 3) << 2;

    if (!rowHasLight) {
      int32_t x = 0;
      for (; x + 16 <= w; x += 16) {
        int32_t i0 = row + x;
        if (!wasm_v128_any_true(wasm_v128_load(level + i0))) continue;
        for (int32_t j = 0; j < 16; j++) {
          int32_t i = i0 + j;
          uint8_t lv = level[i];
          if (!lv) continue;
          uint8_t clv = lv > 6 ? 6 : lv;
          int32_t pid = tint[i];
          if (pid >= palCount) pid = 0;
          if (zone[i] == 1) {
            if (back32) { back32[i] = palBack32[pid * 7 + clv]; wroteBack = 1; }
          } else {
            front32[i] = palFront32[pid * 7 + clv];
          }
        }
      }
      for (; x < w; x++) {
        int32_t i = row + x;
        uint8_t lv = level[i];
        if (!lv) continue;
        uint8_t clv = lv > 6 ? 6 : lv;
        int32_t pid = tint[i];
        if (pid >= palCount) pid = 0;
        if (zone[i] == 1) {
          if (back32) { back32[i] = palBack32[pid * 7 + clv]; wroteBack = 1; }
        } else {
          front32[i] = palFront32[pid * 7 + clv];
        }
      }
      continue;
    }

    int32_t x = 0;
    for (; x + 4 <= w; x += 4) {
      int32_t i0 = row + x;
      uint32_t lv4 = ((uint32_t)level[i0]) | ((uint32_t)level[i0 + 1] << 8)
                   | ((uint32_t)level[i0 + 2] << 16) | ((uint32_t)level[i0 + 3] << 24);
      if (lv4 == 0) {
        if (!hasGlow) continue;
        if (!wasm_v128_any_true(wasm_v128_load(light + i0))) continue;
      }
      for (int32_t j = 0; j < 4; j++) {
        int32_t i = i0 + j;
        uint8_t lv = level[i];
        if (lv) {
          uint8_t clv = lv > 6 ? 6 : lv;
          int32_t pid = tint[i];
          if (pid >= palCount) pid = 0;
          double li = (double)light[i];
          if (zone[i] == 0) {
            if (clv < 2 || !(li > 0.4)) front32[i] = palFront32[pid * 7 + clv];
            else {
              int32_t gpid = lightTint[i];
              if (gpid >= palCount) gpid = pid;
              double lBoost = d_min(0.22, (li - 0.4) * 0.18);
              const double *c = palRawF64 + (pid * 7 + clv) * 3;
              const double *gc = palRawF64 + (gpid * 7 + 4) * 3;
              int32_t o = i << 2;
              front[o]     = clamp_u8_even(c[0] + gc[0] * lBoost);
              front[o + 1] = clamp_u8_even(c[1] + gc[1] * lBoost);
              front[o + 2] = clamp_u8_even(c[2] + gc[2] * lBoost);
              front[o + 3] = 255;
            }
          } else if (back32) {
            wroteBack = 1;
            if (clv < 2 || !(li > 0.4)) back32[i] = palBack32[pid * 7 + clv];
            else {
              int32_t gpid = lightTint[i];
              if (gpid >= palCount) gpid = pid;
              double lBoost = d_min(0.22, (li - 0.4) * 0.18);
              const double *c = palRawF64 + (pid * 7 + clv) * 3;
              const double *gc = palRawF64 + (gpid * 7 + 4) * 3;
              int32_t o = i << 2;
              back[o]     = clamp_u8_even(c[0] * 0.72 + gc[0] * lBoost);
              back[o + 1] = clamp_u8_even(c[1] * 0.72 + gc[1] * lBoost);
              back[o + 2] = clamp_u8_even(c[2] * 0.72 + gc[2] * lBoost);
              back[o + 3] = 255;
            }
          }
        } else if (hasGlow) {
          double li = (double)light[i];
          if (li > 0.08) {
            if (!blendOverMode && (front32[i] >> 24) != 0) continue;
            double L = li * glow;
            double Lc = L > 1.2 ? 1.2 : L;
            if (Lc > BAYER4_TH[bayerRow | ((x + j) & 3)]) {
              int32_t gpid = lightTint[i];
              if (gpid >= palCount) gpid = 0;
              uint32_t packed = Lc > 0.85 ? palGlow32[gpid * 3 + 2]
                                          : (Lc > 0.48 ? palGlow32[gpid * 3 + 1] : palGlow32[gpid * 3 + 0]);
              if (!blendOverMode) front32[i] = packed;
              else blend_glow_over_px(front, front32, i, Lc > 0.85 ? 215u : 145u, packed);
            }
          }
        }
      }
    }
    for (; x < w; x++) {
      int32_t i = row + x;
      uint8_t lv = level[i];
      if (lv) {
        uint8_t clv = lv > 6 ? 6 : lv;
        int32_t pid = tint[i];
        if (pid >= palCount) pid = 0;
        double li = (double)light[i];
        if (zone[i] == 0) {
          if (clv < 2 || !(li > 0.4)) front32[i] = palFront32[pid * 7 + clv];
          else {
            int32_t gpid = lightTint[i];
            if (gpid >= palCount) gpid = pid;
            double lBoost = d_min(0.22, (li - 0.4) * 0.18);
            const double *c = palRawF64 + (pid * 7 + clv) * 3;
            const double *gc = palRawF64 + (gpid * 7 + 4) * 3;
            int32_t o = i << 2;
            front[o]     = clamp_u8_even(c[0] + gc[0] * lBoost);
            front[o + 1] = clamp_u8_even(c[1] + gc[1] * lBoost);
            front[o + 2] = clamp_u8_even(c[2] + gc[2] * lBoost);
            front[o + 3] = 255;
          }
        } else if (back32) {
          wroteBack = 1;
          if (clv < 2 || !(li > 0.4)) back32[i] = palBack32[pid * 7 + clv];
          else {
            int32_t gpid = lightTint[i];
            if (gpid >= palCount) gpid = pid;
            double lBoost = d_min(0.22, (li - 0.4) * 0.18);
            const double *c = palRawF64 + (pid * 7 + clv) * 3;
            const double *gc = palRawF64 + (gpid * 7 + 4) * 3;
            int32_t o = i << 2;
            back[o]     = clamp_u8_even(c[0] * 0.72 + gc[0] * lBoost);
            back[o + 1] = clamp_u8_even(c[1] * 0.72 + gc[1] * lBoost);
            back[o + 2] = clamp_u8_even(c[2] * 0.72 + gc[2] * lBoost);
            back[o + 3] = 255;
          }
        }
      } else if (hasGlow) {
        double li = (double)light[i];
        if (li > 0.08) {
          if (!blendOverMode && (front32[i] >> 24) != 0) continue;
          double L = li * glow;
          double Lc = L > 1.2 ? 1.2 : L;
          if (Lc > BAYER4_TH[bayerRow | (x & 3)]) {
            int32_t gpid = lightTint[i];
            if (gpid >= palCount) gpid = 0;
            uint32_t packed = Lc > 0.85 ? palGlow32[gpid * 3 + 2]
                                        : (Lc > 0.48 ? palGlow32[gpid * 3 + 1] : palGlow32[gpid * 3 + 0]);
            if (!blendOverMode) front32[i] = packed;
            else blend_glow_over_px(front, front32, i, Lc > 0.85 ? 215u : 145u, packed);
          }
        }
      }
    }
  }
  return wroteBack;
}

/* ============================================================================
 * 5. Fire Element Mantle Kernel (SIMD128 halo mask + scalar f64 bilinear + progressive oct0/1)
 * ============================================================================ */

static const double FIRE_MIN_ALIGN[11] = {
  ((0.0 / 1.9664728) - 1.5) / 5.2 - 0.3 - 1e-6,
  ((1.0 / 1.9664728) - 1.5) / 5.2 - 0.3 - 1e-6,
  ((2.0 / 1.9664728) - 1.5) / 5.2 - 0.3 - 1e-6,
  ((3.0 / 1.9664728) - 1.5) / 5.2 - 0.3 - 1e-6,
  ((4.0 / 1.9664728) - 1.5) / 5.2 - 0.3 - 1e-6,
  ((5.0 / 1.9664728) - 1.5) / 5.2 - 0.3 - 1e-6,
  ((6.0 / 1.9664728) - 1.5) / 5.2 - 0.3 - 1e-6,
  ((7.0 / 1.9664728) - 1.5) / 5.2 - 0.3 - 1e-6,
  ((8.0 / 1.9664728) - 1.5) / 5.2 - 0.3 - 1e-6,
  ((9.0 / 1.9664728) - 1.5) / 5.2 - 0.3 - 1e-6,
  ((10.0 / 1.9664728) - 1.5) / 5.2 - 0.3 - 1e-6
};

static inline void fire_row_init(
  int32_t y, double cy, double streamY, double tShiftY07,
  const double *g, int32_t o0, int32_t o1, int32_t o2, int32_t o3,
  int32_t wyMin0, int32_t wyMin1, int32_t gw0, int32_t gw1, int32_t gw2, int32_t gw3,
  double *r0, double *r1, double *r2, double *r3,
  double *outRy2, double *outRyS
) {
  double ry = (double)y - cy;
  *outRy2 = ry * ry;
  *outRyS = ry * streamY;
  double y08 = (double)y * 0.08 + tShiftY07;
  double iy0_d = d_floor(y08), fy0 = y08 - iy0_d, uy0 = fy0 * fy0 * (3.0 - 2.0 * fy0);
  int32_t iy0 = (int32_t)iy0_d;
  double y08_1 = y08 * 2.03;
  double iy1_d = d_floor(y08_1), fy1 = y08_1 - iy1_d, uy1 = fy1 * fy1 * (3.0 - 2.0 * fy1);
  int32_t iy1 = (int32_t)iy1_d;
  int32_t g0a = o0 + (iy0 - wyMin0) * gw0;
  lerp_row_simd(r0, g + g0a, g + g0a + gw0, gw0, uy0);
  int32_t g1a = o1 + (iy1 - wyMin1) * gw1;
  lerp_row_simd(r1, g + g1a, g + g1a + gw1, gw1, uy1);
  int32_t g2a = o2 + (iy0 - wyMin0) * gw2;
  lerp_row_simd(r2, g + g2a, g + g2a + gw2, gw2, uy0);
  int32_t g3a = o3 + (iy1 - wyMin1) * gw3;
  lerp_row_simd(r3, g + g3a, g + g3a + gw3, gw3, uy1);
}

EXPORT int32_t wasm_fire_mantle(
  uint8_t *level, uint8_t *tint, uint8_t *zone, const uint8_t *edgeDist,
  int32_t w, int32_t h,
  int32_t edY0, int32_t edY1,
  double cx, double cy, double streamX, double streamY,
  double f, int32_t seed, uint8_t activeTint, uint8_t activeZone,
  double *scratchF64, int32_t scratchF64Cap,
  int32_t *scratchI32, int32_t scratchI32Cap
) {
  int32_t b[4];
  scan_bounds_impl(level, w, h, b);
  if (b[0] > b[1]) return 1;

  const int32_t maxBand = 10;
  int32_t y0 = b[2] - maxBand; if (y0 < 1) y0 = 1; if (y0 < edY0) y0 = edY0;
  int32_t y1 = b[3] + maxBand; if (y1 > h - 2) y1 = h - 2; if (y1 > edY1) y1 = edY1;
  int32_t x0 = b[0] - maxBand; if (x0 < 1) x0 = 1;
  int32_t x1 = b[1] + maxBand; if (x1 > w - 2) x1 = w - 2;
  if (y0 > y1 || x0 > x1) return 1;

  const double tShiftX = -streamX * f * 0.52;
  const double tShiftY = -streamY * f * 0.52;
  const double tShiftX07 = tShiftX * 0.7;
  const double tShiftY07 = tShiftY * 0.7;
  const int32_t s13 = seed + 13, s29 = seed + 29, s3 = seed + 3, s47 = seed + 47;
  const double detailYOff = -f * 0.25;

  const int32_t wxMin0 = (int32_t)d_floor((double)x0 * 0.08 + tShiftX07);
  const int32_t gw0 = (int32_t)d_floor((double)x1 * 0.08 + tShiftX07) - wxMin0 + 2;
  const int32_t wyMin0 = (int32_t)d_floor((double)y0 * 0.08 + tShiftY07);
  const int32_t gh0 = (int32_t)d_floor((double)y1 * 0.08 + tShiftY07) - wyMin0 + 2;

  const int32_t wxMin1 = (int32_t)d_floor(((double)x0 * 0.08 + tShiftX07) * 2.03);
  const int32_t gw1 = (int32_t)d_floor(((double)x1 * 0.08 + tShiftX07) * 2.03) - wxMin1 + 2;
  const int32_t wyMin1 = (int32_t)d_floor(((double)y0 * 0.08 + tShiftY07) * 2.03);
  const int32_t gh1 = (int32_t)d_floor(((double)y1 * 0.08 + tShiftY07) * 2.03) - wyMin1 + 2;

  const int32_t wyxMin0 = (int32_t)d_floor((double)x0 * 0.08 + tShiftX07 + 19.0);
  const int32_t gw2 = (int32_t)d_floor((double)x1 * 0.08 + tShiftX07 + 19.0) - wyxMin0 + 2;
  const int32_t wyxMin1 = (int32_t)d_floor(((double)x0 * 0.08 + tShiftX07 + 19.0) * 2.03);
  const int32_t gw3 = (int32_t)d_floor(((double)x1 * 0.08 + tShiftX07 + 19.0) * 2.03) - wyxMin1 + 2;

  const double bsx0 = ((double)x0 - 3.3) * 0.095 + tShiftX, bsx1 = ((double)x1 + 3.3) * 0.095 + tShiftX;
  const double bsy0 = ((double)y0 - 3.3) * 0.095 + tShiftY, bsy1 = ((double)y1 + 3.3) * 0.095 + tShiftY;
  const int32_t bxMin0 = (int32_t)d_floor(bsx0), bgw0 = (int32_t)d_floor(bsx1) - bxMin0 + 2;
  const int32_t byMin0 = (int32_t)d_floor(bsy0), bgh0 = (int32_t)d_floor(bsy1) - byMin0 + 2;
  const int32_t bxMin1 = (int32_t)d_floor(bsx0 * 2.03), bgw1 = (int32_t)d_floor(bsx1 * 2.03) - bxMin1 + 2;
  const int32_t byMin1 = (int32_t)d_floor(bsy0 * 2.03), bgh1 = (int32_t)d_floor(bsy1 * 2.03) - byMin1 + 2;
  const int32_t bxMin2 = (int32_t)d_floor((bsx0 * 2.03) * 2.03), bgw2 = (int32_t)d_floor((bsx1 * 2.03) * 2.03) - bxMin2 + 2;
  const int32_t byMin2 = (int32_t)d_floor((bsy0 * 2.03) * 2.03), bgh2 = (int32_t)d_floor((bsy1 * 2.03) * 2.03) - byMin2 + 2;

  const double ddx0 = bsx0 * 2.2 + 7.0, ddx1 = bsx1 * 2.2 + 7.0;
  const double ddy0 = bsy0 * 2.2 + detailYOff, ddy1 = bsy1 * 2.2 + detailYOff;
  const int32_t dxMin0 = (int32_t)d_floor(ddx0), dgw0 = (int32_t)d_floor(ddx1) - dxMin0 + 2;
  const int32_t dyMin0 = (int32_t)d_floor(ddy0), dgh0 = (int32_t)d_floor(ddy1) - dyMin0 + 2;

  int32_t off = 0;
  const int32_t o0 = off; off += gw0 * gh0;
  const int32_t o1 = off; off += gw1 * gh1;
  const int32_t o2 = off; off += gw2 * gh0;
  const int32_t o3 = off; off += gw3 * gh1;
  const int32_t ob0 = off; off += bgw0 * bgh0;
  const int32_t ob1 = off; off += bgw1 * bgh1;
  const int32_t ob2 = off; off += bgw2 * bgh2;
  const int32_t od0 = off; off += dgw0 * dgh0;

  const int32_t r0Off = off; off += gw0;
  const int32_t r1Off = off; off += gw1;
  const int32_t r2Off = off; off += gw2;
  const int32_t r3Off = off; off += gw3;
  const int32_t xUx0Off = off; off += w;
  const int32_t xUx1Off = off; off += w;
  const int32_t xUx2Off = off; off += w;
  const int32_t xUx3Off = off; off += w;

  if (off > scratchF64Cap || w * 4 > scratchI32Cap) return 0;

  double *g = scratchF64;
  fill_grid_simd(g + o0, wxMin0, gw0, wyMin0, gh0, s13);
  fill_grid_simd(g + o1, wxMin1, gw1, wyMin1, gh1, s13 + 17);
  fill_grid_simd(g + o2, wyxMin0, gw2, wyMin0, gh0, s29);
  fill_grid_simd(g + o3, wyxMin1, gw3, wyMin1, gh1, s29 + 17);
  fill_grid_simd(g + ob0, bxMin0, bgw0, byMin0, bgh0, s3);
  fill_grid_simd(g + ob1, bxMin1, bgw1, byMin1, bgh1, s3 + 17);
  fill_grid_simd(g + ob2, bxMin2, bgw2, byMin2, bgh2, s3 + 34);
  fill_grid_simd(g + od0, dxMin0, dgw0, dyMin0, dgh0, s47);
  const uint32_t hs47_1 = (uint32_t)(s47 + 17) * 982451653u;

  int32_t *xIdx0 = scratchI32;
  int32_t *xIdx1 = xIdx0 + w;
  int32_t *xIdx2 = xIdx1 + w;
  int32_t *xIdx3 = xIdx2 + w;
  double *xUx0 = g + xUx0Off;
  double *xUx1 = g + xUx1Off;
  double *xUx2 = g + xUx2Off;
  double *xUx3 = g + xUx3Off;

  for (int32_t x = x0; x <= x1; x++) {
    double x08 = (double)x * 0.08 + tShiftX07;
    double fl = d_floor(x08), fx = x08 - fl;
    xIdx0[x] = (int32_t)fl - wxMin0; xUx0[x] = fx * fx * (3.0 - 2.0 * fx);
    double x08_1 = x08 * 2.03;
    fl = d_floor(x08_1); fx = x08_1 - fl;
    xIdx1[x] = (int32_t)fl - wxMin1; xUx1[x] = fx * fx * (3.0 - 2.0 * fx);
    double x08p = x08 + 19.0;
    fl = d_floor(x08p); fx = x08p - fl;
    xIdx2[x] = (int32_t)fl - wyxMin0; xUx2[x] = fx * fx * (3.0 - 2.0 * fx);
    double x08p_1 = x08p * 2.03;
    fl = d_floor(x08p_1); fx = x08p_1 - fl;
    xIdx3[x] = (int32_t)fl - wyxMin1; xUx3[x] = fx * fx * (3.0 - 2.0 * fx);
  }

  double *r0 = g + r0Off, *r1 = g + r1Off, *r2 = g + r2Off, *r3 = g + r3Off;
  const v128_t v_zero = wasm_i8x16_splat(0);
  const v128_t v_one = wasm_i8x16_splat(1);
  const v128_t v_maxB = wasm_i8x16_splat((int8_t)maxBand);
  const double inv135_155 = 1.0 / (1.35 * 1.55);
  const double inv1136 = 1.0 / 1.136;
  const double inv075 = 1.0 / 0.75;
  const double inv0875 = 1.0 / 0.875;

  for (int32_t y = y0; y <= y1; y++) {
    int32_t row = y * w;
    int32_t rowInit = 0;
    double ry2 = 0.0, ryS = 0.0;

    int32_t x = x0;
    while (x <= x1) {
      if (x + 15 <= x1) {
        v128_t ed = wasm_v128_load(edgeDist + row + x);
        v128_t lv = wasm_v128_load(level + row + x);
        v128_t hit = wasm_v128_and(wasm_u8x16_lt(wasm_i8x16_sub(ed, v_one), v_maxB), wasm_i8x16_eq(lv, v_zero));
        if (!wasm_v128_any_true(hit)) {
          x += 16;
          continue;
        }
      }
      int32_t chunkEnd = x + 15 <= x1 ? x + 15 : x1;
      for (; x <= chunkEnd; x++) {
        int32_t i = row + x;
        uint32_t d = edgeDist[i];
        if ((d - 1u) >= (uint32_t)maxBand || level[i] > 0) continue;

        if (!rowInit) {
          fire_row_init(y, cy, streamY, tShiftY07, g, o0, o1, o2, o3, wyMin0, wyMin1, gw0, gw1, gw2, gw3, r0, r1, r2, r3, &ry2, &ryS);
          rowInit = 1;
        }

        double rx = (double)x - cx, r2p = rx * rx + ry2;
        double dot = rx * streamX + ryS;
        if (d >= 3u) {
          double ma = FIRE_MIN_ALIGN[d];
          double ma2 = ma * ma;
          if (ma >= 0.0) {
            if (dot <= 0.0 || dot * dot <= ma2 * r2p) continue;
          } else if (dot < 0.0 && dot * dot >= ma2 * r2p) {
            continue;
          }
        }

        double baseReach;
        if (dot < 0.0 && dot * dot >= 0.09 * r2p) {
          baseReach = 1.5;
        } else {
          double rl = d_sqrt(r2p);
          if (rl == 0.0) rl = 1.0;
          double align = dot / rl;
          baseReach = 1.5 + (align + 0.3 > 0.0 ? (align + 0.3) * 5.2 : 0.0);
        }

        double minBroad875 = -1.0;
        if (d >= 3u) {
          double maxReach = baseReach * 1.73105;
          if (1.0 - (double)d / (maxReach > 1.2 ? maxReach : 1.2) + 0.216 <= 0.08) continue;
          double reqReach = (double)d * inv1136;
          if (reqReach > 1.2) {
            double ratio = reqReach / baseReach;
            if (ratio > 0.35) {
              double reqNBroad = 0.34 + (ratio - 0.35) * inv135_155;
              minBroad875 = reqNBroad * 0.875 - 1e-7;
            }
          }
        }

        int32_t k0 = xIdx0[x], k1 = xIdx1[x], k2 = xIdx2[x], k3 = xIdx3[x];
        double w0 = r0[k0] + (r0[k0 + 1] - r0[k0]) * xUx0[x];
        double w1 = r1[k1] + (r1[k1 + 1] - r1[k1]) * xUx1[x];
        double warpX = ((0.5 * w0 + 0.25 * w1) * inv075 - 0.5) * 6.5;
        double w2 = r2[k2] + (r2[k2 + 1] - r2[k2]) * xUx2[x];
        double w3 = r3[k3] + (r3[k3 + 1] - r3[k3]) * xUx3[x];
        double warpY = ((0.5 * w2 + 0.25 * w3) * inv075 - 0.5) * 6.5;

        double sx = ((double)x + warpX) * 0.095 + tShiftX;
        double sy = ((double)y + warpY) * 0.095 + tShiftY;

        double flx = d_floor(sx), fly = d_floor(sy);
        double fx = sx - flx, fy = sy - fly;
        double ux = fx * fx * (3.0 - 2.0 * fx), uy = fy * fy * (3.0 - 2.0 * fy);
        int32_t p = ob0 + ((int32_t)fly - byMin0) * bgw0 + ((int32_t)flx - bxMin0);
        double ab = g[p] + (g[p + 1] - g[p]) * ux;
        double cd = g[p + bgw0] + (g[p + bgw0 + 1] - g[p + bgw0]) * ux;
        double bSum = 0.5 * (ab + (cd - ab) * uy);
        if (minBroad875 > 0.0 && bSum + 0.375 <= minBroad875) continue;

        double sx1 = sx * 2.03, sy1 = sy * 2.03;
        flx = d_floor(sx1); fly = d_floor(sy1); fx = sx1 - flx; fy = sy1 - fly;
        ux = fx * fx * (3.0 - 2.0 * fx); uy = fy * fy * (3.0 - 2.0 * fy);
        p = ob1 + ((int32_t)fly - byMin1) * bgw1 + ((int32_t)flx - bxMin1);
        ab = g[p] + (g[p + 1] - g[p]) * ux;
        cd = g[p + bgw1] + (g[p + bgw1 + 1] - g[p + bgw1]) * ux;
        bSum += 0.25 * (ab + (cd - ab) * uy);
        if (minBroad875 > 0.0 && bSum + 0.125 <= minBroad875) continue;

        double crest;
        if (bSum <= 0.1724999) {
          crest = 0.0;
        } else {
          double sx2 = sx1 * 2.03, sy2 = sy1 * 2.03;
          flx = d_floor(sx2); fly = d_floor(sy2); fx = sx2 - flx; fy = sy2 - fly;
          ux = fx * fx * (3.0 - 2.0 * fx); uy = fy * fy * (3.0 - 2.0 * fy);
          p = ob2 + ((int32_t)fly - byMin2) * bgw2 + ((int32_t)flx - bxMin2);
          ab = g[p] + (g[p + 1] - g[p]) * ux;
          cd = g[p + bgw2] + (g[p + bgw2 + 1] - g[p + bgw2]) * ux;
          double nBroad = (bSum + 0.125 * (ab + (cd - ab) * uy)) * inv0875;
          crest = nBroad > 0.34 ? (nBroad - 0.34) * 1.55 : 0.0;
        }
        double reach = baseReach * (0.35 + crest * 1.35);
        double baseHeat = 1.0 - (double)d / (reach > 1.2 ? reach : 1.2);
        if (baseHeat + 0.216 <= 0.08) continue;

        double dsx = sx * 2.2 + 7.0, dsy = sy * 2.2 + detailYOff;
        flx = d_floor(dsx); fly = d_floor(dsy); fx = dsx - flx; fy = dsy - fly;
        ux = fx * fx * (3.0 - 2.0 * fx); uy = fy * fy * (3.0 - 2.0 * fy);
        p = od0 + ((int32_t)fly - dyMin0) * dgw0 + ((int32_t)flx - dxMin0);
        ab = g[p] + (g[p + 1] - g[p]) * ux;
        cd = g[p + dgw0] + (g[p + dgw0 + 1] - g[p + dgw0]) * ux;
        double dSum0 = 0.5 * (ab + (cd - ab) * uy);

        double hLo = baseHeat + (dSum0 * inv075 - 0.52) * 0.45;
        double hHi = baseHeat + ((dSum0 + 0.25) * inv075 - 0.52) * 0.45;
        uint8_t lv;
        if (hHi <= 0.08 - 1e-9) {
          continue;
        } else if (d <= 2u && hLo > 0.72 + 1e-9) {
          lv = 5;
        } else if (hLo > 0.50 + 1e-9 && (d > 2u || hHi <= 0.72 - 1e-9)) {
          lv = 4;
        } else if (hLo > 0.30 + 1e-9 && hHi <= 0.50 - 1e-9) {
          lv = 3;
        } else if (hLo > 0.16 + 1e-9 && hHi <= 0.30 - 1e-9) {
          lv = 2;
        } else if (hLo > 0.08 + 1e-9 && hHi <= 0.16 - 1e-9) {
          lv = 1;
        } else {
          double dsx1 = dsx * 2.03, dsy1 = dsy * 2.03;
          flx = d_floor(dsx1); fly = d_floor(dsy1); fx = dsx1 - flx; fy = dsy1 - fly;
          ux = fx * fx * (3.0 - 2.0 * fx); uy = fy * fy * (3.0 - 2.0 * fy);
          double n1 = sample_oct_4((int32_t)flx, (int32_t)fly, ux, uy, hs47_1);
          double heat = baseHeat + ((dSum0 + 0.25 * n1) / 0.75 - 0.52) * 0.45;
          if (heat <= 0.08) continue;
          if (heat > 0.72 && d <= 2u) lv = 5;
          else if (heat > 0.50) lv = 4;
          else if (heat > 0.30) lv = 3;
          else if (heat > 0.16) lv = 2;
          else lv = 1;
        }

        level[i] = lv;
        tint[i] = activeTint;
        zone[i] = activeZone;
      }
    }
  }
  return 1;
}

/* ============================================================================
 * 6. Procedural Body Kernels: nuclear_plume, black_hole, fbm_ring, dimensional_rift
 * ============================================================================ */

EXPORT void wasm_nuclear_mach_ring(
  uint8_t *level, uint8_t *tint, uint8_t *zone, float *flowX, float *flowY,
  int32_t w, int32_t h,
  double CX, double GND, double rx, double ry, double th,
  uint8_t lvMach, double ru3, double thRu, int32_t needFbm,
  uint8_t activeTint, uint8_t activeZone
) {
  double thNorm = th / rx;
  double dMin = 1.0 - thNorm - 1e-6, dMin2 = dMin > 0.0 ? dMin * dMin : 0.0;
  double dMax = 1.0 + thNorm + 1e-6, dMax2 = dMax * dMax;
  double invRx = 1.0 / rx, invRy = 1.0 / ry;
  int32_t y0 = (int32_t)d_floor(GND - ry - th); if (y0 < 3) y0 = 3;
  int32_t y1 = (int32_t)d_ceil(GND + ry + th); if (y1 > h - 4) y1 = h - 4;
  int32_t xMinClamp = (int32_t)d_floor(CX - rx - th); if (xMinClamp < 3) xMinClamp = 3;
  int32_t xMaxClamp = (int32_t)d_ceil(CX + rx + th); if (xMaxClamp > w - 4) xMaxClamp = w - 4;

  for (int32_t y = y0; y <= y1; y++) {
    double ny = ((double)y - GND) * invRy, ny2 = ny * ny;
    if (ny2 > dMax2) continue;
    double outSpan = d_sqrt(dMax2 - ny2) * rx;
    int32_t rx0 = (int32_t)d_floor(CX - outSpan); if (rx0 < xMinClamp) rx0 = xMinClamp;
    int32_t rx1 = (int32_t)d_ceil(CX + outSpan); if (rx1 > xMaxClamp) rx1 = xMaxClamp;
    double inRem = dMin2 - ny2;
    int32_t hasHole = inRem > 0.0;
    double inSpan = hasHole ? d_sqrt(inRem) * rx : 0.0;
    int32_t holeL = hasHole ? (int32_t)d_ceil(CX - inSpan) : rx1 + 1;
    int32_t holeR = hasHole ? (int32_t)d_floor(CX + inSpan) : rx0 - 1;
    int32_t row = y * w;
    double y014 = (double)y * 0.14;
    for (int32_t x = rx0; x <= rx1; x++) {
      if (x > holeL && x < holeR) { x = holeR - 1; continue; }
      int32_t idx = row + x;
      if (lvMach <= level[idx]) continue;
      double nx = ((double)x - CX) * invRx;
      double d2 = nx * nx + ny2;
      if (d2 < dMin2 || d2 > dMax2) continue;
      double d = d_sqrt(d2);
      if (d_abs(d - 1.0) * rx <= th) {
        if (needFbm && fbm2_exact((double)x * 0.14 + ru3, y014, 11, 4) < thRu) continue;
        level[idx] = lvMach;
        tint[idx] = activeTint;
        zone[idx] = activeZone;
        flowX[idx] = (float)nx;
        flowY[idx] = -0.2f;
      }
    }
  }
}

EXPORT int32_t wasm_nuclear_plume_body(
  uint8_t *level, uint8_t *tint, uint8_t *zone, float *flowX, float *flowY,
  int32_t w, int32_t h,
  double CX, double GND, double t, double riseU, double fadeU, double cool,
  double capY, double capW, double stemW,
  uint8_t activeTint, uint8_t activeZone,
  double *scratchF64, int32_t scratchF64Cap,
  int32_t *scratchI32, int32_t scratchI32Cap
) {
  const double lx0 = CX, ly0 = capY - 6.0, lr0 = capW * 0.54, k0 = lr0 * lr0 * 1.15;
  const double off1 = capW * 0.52, ly1 = capY + 2.0, lr1 = capW * 0.44, k1 = lr1 * lr1;
  const double off3 = capW * 0.26, ly3 = capY - 12.0, lr3 = capW * 0.45, k3 = lr3 * lr3 * 1.05;
  const double baseOff = d_lerp(11.0, 24.0, riseU), baseR = 11.0 * (1.0 - fadeU * 0.4), k56 = baseR * baseR * 0.85;
  const double ly5 = GND - 3.0;
  const double lx1 = CX - off1, lx2 = CX + off1;
  const double lx3 = CX - off3, lx4 = CX + off3;
  const double lx5 = CX - baseOff, lx6 = CX + baseOff;

  int32_t yMin = (int32_t)d_floor(capY - capW * 0.9 - 4.0); if (yMin < 3) yMin = 3;
  int32_t yMax = (int32_t)d_ceil(GND + 6.0); if (yMax > h - 4) yMax = h - 4;
  int32_t xMin = (int32_t)d_floor(CX - capW - 12.0); if (xMin < 3) xMin = 3;
  int32_t xMax = (int32_t)d_ceil(CX + capW + 12.0); if (xMax > w - 4) xMax = w - 4;
  if (yMin > yMax || xMin > xMax) return 1;

  const double fadeTerm = fadeU * 0.95;
  const double minFVal = (0.72 + fadeTerm) / 1.26;
  const double stemSpan = d_max(1.0, GND - capY);
  const double invCoreDenX = 1.0 / d_max(8.0, capW * 0.75);
  const double coreDenY = d_max(8.0, capW * 0.45);
  const double stemHalf55 = stemW * 0.55;
  const double coolTerm = cool * 0.68;
  const double t28 = t * 2.8;

  const double x011Min = (double)xMin * 0.11, x011Max = (double)xMax * 0.11;
  const double y011Min = (double)yMin * 0.11 + t28, y011Max = (double)yMax * 0.11 + t28;
  const int32_t gx0 = (int32_t)d_floor(x011Min), gw0 = (int32_t)d_floor(x011Max) - gx0 + 2;
  const int32_t gy0 = (int32_t)d_floor(y011Min), gh0 = (int32_t)d_floor(y011Max) - gy0 + 2;
  const int32_t gx1 = (int32_t)d_floor(x011Min * 2.03), gw1 = (int32_t)d_floor(x011Max * 2.03) - gx1 + 2;
  const int32_t gy1 = (int32_t)d_floor(y011Min * 2.03), gh1 = (int32_t)d_floor(y011Max * 2.03) - gy1 + 2;
  const int32_t gx2 = (int32_t)d_floor((x011Min * 2.03) * 2.03), gw2 = (int32_t)d_floor((x011Max * 2.03) * 2.03) - gx2 + 2;
  const int32_t gy2 = (int32_t)d_floor((y011Min * 2.03) * 2.03), gh2 = (int32_t)d_floor((y011Max * 2.03) * 2.03) - gy2 + 2;

  int32_t off = 0;
  const int32_t o0 = off; off += gw0 * gh0;
  const int32_t o1 = off; off += gw1 * gh1;
  const int32_t o2 = off; off += gw2 * gh2;
  const int32_t r0Off = off; off += gw0;
  const int32_t r1Off = off; off += gw1;
  const int32_t r2Off = off; off += gw2;
  const int32_t xUx0Off = off; off += w;
  const int32_t xUx1Off = off; off += w;
  const int32_t xUx2Off = off; off += w;

  if (off > scratchF64Cap || w * 3 > scratchI32Cap) return 0;

  double *g = scratchF64;
  fill_grid_simd(g + o0, gx0, gw0, gy0, gh0, 13);
  fill_grid_simd(g + o1, gx1, gw1, gy1, gh1, 30);
  fill_grid_simd(g + o2, gx2, gw2, gy2, gh2, 47);

  int32_t *xIdx0 = scratchI32;
  int32_t *xIdx1 = xIdx0 + w;
  int32_t *xIdx2 = xIdx1 + w;
  double *xUx0 = g + xUx0Off;
  double *xUx1 = g + xUx1Off;
  double *xUx2 = g + xUx2Off;

  for (int32_t x = xMin; x <= xMax; x++) {
    double s0 = (double)x * 0.11;
    double fl = d_floor(s0), fx = s0 - fl;
    xIdx0[x] = (int32_t)fl - gx0; xUx0[x] = fx * fx * (3.0 - 2.0 * fx);
    double s1 = s0 * 2.03;
    fl = d_floor(s1); fx = s1 - fl;
    xIdx1[x] = (int32_t)fl - gx1; xUx1[x] = fx * fx * (3.0 - 2.0 * fx);
    double s2 = s1 * 2.03;
    fl = d_floor(s2); fx = s2 - fl;
    xIdx2[x] = (int32_t)fl - gx2; xUx2[x] = fx * fx * (3.0 - 2.0 * fx);
  }

  double *r0 = g + r0Off, *r1 = g + r1Off, *r2 = g + r2Off;
  const uint32_t NP_HS3 = (uint32_t)(13 + 51) * 982451653u;
  const double maxLobeOff = d_max(off1, d_max(off3, baseOff));
  const int32_t cxInt = (int32_t)CX;
  const int32_t isSym = (CX == (double)cxInt && xMin <= cxInt && xMax >= cxInt);
  const int32_t maxD = isSym ? ((cxInt - xMin) > (xMax - cxInt) ? (cxInt - xMin) : (xMax - cxInt)) : 0;

  const v128_t v_k1 = wasm_f64x2_splat(k1);
  const v128_t v_k3 = wasm_f64x2_splat(k3);
  const v128_t v_k56 = wasm_f64x2_splat(k56);
  const v128_t v_off1 = wasm_f64x2_make(-off1, off1);
  const v128_t v_off3 = wasm_f64x2_make(-off3, off3);
  const v128_t v_off5 = wasm_f64x2_make(-baseOff, baseOff);

  for (int32_t y = yMin; y <= yMax; y++) {
    double dy0 = ((double)y - ly0) * ((double)y - ly0) + 18.0;
    double dy1 = ((double)y - ly1) * ((double)y - ly1) + 18.0;
    double dy3 = ((double)y - ly3) * ((double)y - ly3) + 18.0;
    double dy5 = ((double)y - ly5) * ((double)y - ly5) + 18.0;
    int32_t inStemY = ((double)y >= capY && (double)y <= GND);
    double maxRowF = k0 / dy0 + (2.0 * k1) / dy1 + (2.0 * k3) / dy3 + (2.0 * k56) / dy5;
    if (!inStemY && maxRowF < minFVal) continue;

    double sy = inStemY ? ((double)y - capY) / stemSpan : 0.0;
    double invStemWRow = inStemY ? 1.0 / d_max(1.0, stemW * (0.85 + 0.45 * sy * sy)) : 0.0;
    int32_t aboveCap = (double)y > capY;
    int32_t flowCap = (double)y < capY + 8.0;
    double nyCore = ((double)y - (capY + 4.0)) / coreDenY;
    double nyCore2 = nyCore * nyCore;
    double y011 = (double)y * 0.11 + t28;
    int32_t row = y * w;

    double fl = d_floor(y011), fy = y011 - fl, uy = fy * fy * (3.0 - 2.0 * fy);
    int32_t ga = o0 + ((int32_t)fl - gy0) * gw0;
    lerp_row_simd(r0, g + ga, g + ga + gw0, gw0, uy);

    double y1v = y011 * 2.03;
    fl = d_floor(y1v); fy = y1v - fl; uy = fy * fy * (3.0 - 2.0 * fy);
    ga = o1 + ((int32_t)fl - gy1) * gw1;
    lerp_row_simd(r1, g + ga, g + ga + gw1, gw1, uy);

    double y2v = y1v * 2.03;
    fl = d_floor(y2v); fy = y2v - fl; uy = fy * fy * (3.0 - 2.0 * fy);
    ga = o2 + ((int32_t)fl - gy2) * gw2;
    lerp_row_simd(r2, g + ga, g + ga + gw2, gw2, uy);

    double y3v = y2v * 2.03;
    double fl3 = d_floor(y3v), fy3 = y3v - fl3, uy3 = fy3 * fy3 * (3.0 - 2.0 * fy3);
    int32_t iy3 = (int32_t)fl3;

    if (isSym) {
      v128_t v_dy1 = wasm_f64x2_splat(dy1);
      v128_t v_dy3 = wasm_f64x2_splat(dy3);
      v128_t v_dy5 = wasm_f64x2_splat(dy5);
      for (int32_t d = 0; d <= maxD; d++) {
        double dd = (double)d;
        v128_t vd = wasm_f64x2_splat(dd);
        v128_t d1 = wasm_f64x2_add(vd, v_off1);
        v128_t q1 = wasm_f64x2_div(v_k1, wasm_f64x2_add(wasm_f64x2_mul(d1, d1), v_dy1));
        v128_t d3 = wasm_f64x2_add(vd, v_off3);
        v128_t q3 = wasm_f64x2_div(v_k3, wasm_f64x2_add(wasm_f64x2_mul(d3, d3), v_dy3));
        v128_t d5 = wasm_f64x2_add(vd, v_off5);
        v128_t q5 = wasm_f64x2_div(v_k56, wasm_f64x2_add(wasm_f64x2_mul(d5, d5), v_dy5));
        double fVal =
          k0 / (dd * dd + dy0) +
          (wasm_f64x2_extract_lane(q1, 0) + wasm_f64x2_extract_lane(q1, 1)) +
          (wasm_f64x2_extract_lane(q3, 0) + wasm_f64x2_extract_lane(q3, 1)) +
          (wasm_f64x2_extract_lane(q5, 0) + wasm_f64x2_extract_lane(q5, 1));
        int32_t inStem = 0;
        if (inStemY) {
          double dxS = dd * invStemWRow;
          if (dxS < 1.35) {
            inStem = 1;
            double sv = (1.35 - dxS) * 1.15;
            if (sv > fVal) fVal = sv;
          }
        }
        if (fVal < minFVal) {
          if (dd > maxLobeOff && !inStem) break;
          continue;
        }
        double nxCore = dd * invCoreDenX;
        double nearCore = d_sqrt(nxCore * nxCore + nyCore2);
        double stemBoost = (aboveCap && dd < stemHalf55) ? 0.55 : 0.0;
        double baseHeatMul = 1.15 - nearCore * 0.65 + stemBoost;

        int32_t sides = d == 0 ? 1 : 2;
        for (int32_t side = 0; side < sides; side++) {
          int32_t x = side == 0 ? cxInt + d : cxInt - d;
          if (x < xMin || x > xMax) continue;
          int32_t idx = row + x;
          uint8_t curLv = level[idx];
          if (curLv >= 6) continue;

          int32_t k0i = xIdx0[x], k1i = xIdx1[x], k2i = xIdx2[x];
          double sum3 =
            0.5 * (r0[k0i] + (r0[k0i + 1] - r0[k0i]) * xUx0[x]) +
            0.25 * (r1[k1i] + (r1[k1i + 1] - r1[k1i]) * xUx1[x]) +
            0.125 * (r2[k2i] + (r2[k2i + 1] - r2[k2i]) * xUx2[x]);

          double nLo = sum3 * INV_NORM4;
          double nHi = (sum3 + 0.0625) * INV_NORM4;
          if (fVal * (0.7 + 0.56 * nHi) - fadeTerm < 0.72 - 1e-9) continue;

          uint8_t lv = 0;
          if (fVal * (0.7 + 0.56 * nLo) - fadeTerm >= 0.72 + 1e-9) {
            double hLo = d_clamp01(baseHeatMul * (0.65 + 0.55 * nLo) - coolTerm);
            double hHi = d_clamp01(baseHeatMul * (0.65 + 0.55 * nHi) - coolTerm);
            uint8_t lvLo = hLo > 0.84 + 1e-9 ? 6 : (hLo > 0.64 + 1e-9 ? 5 : (hLo > 0.46 + 1e-9 ? 4 : (hLo > 0.30 + 1e-9 ? 3 : (hLo > 0.16 + 1e-9 ? 2 : 1))));
            uint8_t lvHi = hHi > 0.84 - 1e-9 ? 6 : (hHi > 0.64 - 1e-9 ? 5 : (hHi > 0.46 - 1e-9 ? 4 : (hHi > 0.30 - 1e-9 ? 3 : (hHi > 0.16 - 1e-9 ? 2 : 1))));
            if (lvLo == lvHi) lv = lvLo;
          }
          if (lv == 0) {
            double x3 = (double)x * 0.11 * 8.365427;
            double flx3 = d_floor(x3), fx3 = x3 - flx3, ux3 = fx3 * fx3 * (3.0 - 2.0 * fx3);
            double n3 = sample_oct_4((int32_t)flx3, iy3, ux3, uy3, NP_HS3);
            double n = (sum3 + 0.0625 * n3) * INV_NORM4;
            if (fVal * (0.7 + 0.56 * n) - fadeTerm < 0.72) continue;
            double heat = d_clamp01(baseHeatMul * (0.65 + 0.55 * n) - coolTerm);
            lv = heat > 0.84 ? 6 : (heat > 0.64 ? 5 : (heat > 0.46 ? 4 : (heat > 0.30 ? 3 : (heat > 0.16 ? 2 : 1))));
          }

          if (lv > curLv) {
            level[idx] = lv;
            tint[idx] = activeTint;
            zone[idx] = activeZone;
            flowX[idx] = flowCap ? ((double)x < CX ? -0.8f : 0.8f) : 0.0f;
            flowY[idx] = -0.85f;
          }
        }
      }
    } else {
      for (int32_t x = xMin; x <= xMax; x++) {
        int32_t idx = row + x;
        uint8_t curLv = level[idx];
        if (curLv >= 6) continue;
        double dx0 = (double)x - lx0, dx1 = (double)x - lx1, dx2 = (double)x - lx2;
        double dx3 = (double)x - lx3, dx4 = (double)x - lx4, dx5 = (double)x - lx5, dx6 = (double)x - lx6;
        double fVal =
          k0 / (dx0 * dx0 + dy0) +
          k1 / (dx1 * dx1 + dy1) +
          k1 / (dx2 * dx2 + dy1) +
          k3 / (dx3 * dx3 + dy3) +
          k3 / (dx4 * dx4 + dy3) +
          k56 / (dx5 * dx5 + dy5) +
          k56 / (dx6 * dx6 + dy5);
        double adx0 = dx0 < 0.0 ? -dx0 : dx0;
        if (inStemY) {
          double dxS = adx0 * invStemWRow;
          if (dxS < 1.35) {
            double sv = (1.35 - dxS) * 1.15;
            if (sv > fVal) fVal = sv;
          }
        }
        if (fVal < minFVal) continue;

        int32_t k0i = xIdx0[x], k1i = xIdx1[x], k2i = xIdx2[x];
        double sum3 =
          0.5 * (r0[k0i] + (r0[k0i + 1] - r0[k0i]) * xUx0[x]) +
          0.25 * (r1[k1i] + (r1[k1i + 1] - r1[k1i]) * xUx1[x]) +
          0.125 * (r2[k2i] + (r2[k2i + 1] - r2[k2i]) * xUx2[x]);

        double nLo = sum3 * INV_NORM4;
        double nHi = (sum3 + 0.0625) * INV_NORM4;
        if (fVal * (0.7 + 0.56 * nHi) - fadeTerm < 0.72 - 1e-9) continue;

        double nxCore = dx0 * invCoreDenX;
        double nearCore = d_sqrt(nxCore * nxCore + nyCore2);
        double stemBoost = (aboveCap && adx0 < stemHalf55) ? 0.55 : 0.0;
        double baseHeatMul = 1.15 - nearCore * 0.65 + stemBoost;

        uint8_t lv = 0;
        if (fVal * (0.7 + 0.56 * nLo) - fadeTerm >= 0.72 + 1e-9) {
          double hLo = d_clamp01(baseHeatMul * (0.65 + 0.55 * nLo) - coolTerm);
          double hHi = d_clamp01(baseHeatMul * (0.65 + 0.55 * nHi) - coolTerm);
          uint8_t lvLo = hLo > 0.84 + 1e-9 ? 6 : (hLo > 0.64 + 1e-9 ? 5 : (hLo > 0.46 + 1e-9 ? 4 : (hLo > 0.30 + 1e-9 ? 3 : (hLo > 0.16 + 1e-9 ? 2 : 1))));
          uint8_t lvHi = hHi > 0.84 - 1e-9 ? 6 : (hHi > 0.64 - 1e-9 ? 5 : (hHi > 0.46 - 1e-9 ? 4 : (hHi > 0.30 - 1e-9 ? 3 : (hHi > 0.16 - 1e-9 ? 2 : 1))));
          if (lvLo == lvHi) lv = lvLo;
        }
        if (lv == 0) {
          double x3 = (double)x * 0.11 * 8.365427;
          double flx3 = d_floor(x3), fx3 = x3 - flx3, ux3 = fx3 * fx3 * (3.0 - 2.0 * fx3);
          double n3 = sample_oct_4((int32_t)flx3, iy3, ux3, uy3, NP_HS3);
          double n = (sum3 + 0.0625 * n3) * INV_NORM4;
          if (fVal * (0.7 + 0.56 * n) - fadeTerm < 0.72) continue;
          double heat = d_clamp01(baseHeatMul * (0.65 + 0.55 * n) - coolTerm);
          lv = heat > 0.84 ? 6 : (heat > 0.64 ? 5 : (heat > 0.46 ? 4 : (heat > 0.30 ? 3 : (heat > 0.16 ? 2 : 1))));
        }

        if (lv > curLv) {
          level[idx] = lv;
          tint[idx] = activeTint;
          zone[idx] = activeZone;
          flowX[idx] = flowCap ? ((double)x < CX ? -0.8f : 0.8f) : 0.0f;
          flowY[idx] = -0.85f;
        }
      }
    }
  }
  return 1;
}

EXPORT void wasm_fbm_ring(
  uint8_t *level, uint8_t *tint, uint8_t *zone, float *flowX, float *flowY,
  int32_t w, int32_t h,
  double CX, double CY, double rad, double halfT,
  uint8_t lvRing, double fbmScale, double uShift, double thU, int32_t seed, int32_t needFbm,
  uint8_t activeTint, uint8_t activeZone
) {
  double rMin = rad - halfT - 0.5, rMin2 = rMin > 0.0 ? rMin * rMin : 0.0;
  double rMax = rad + halfT + 0.5, rMax2 = rMax * rMax;
  int32_t y0 = (int32_t)d_floor(CY - rMax); if (y0 < 3) y0 = 3;
  int32_t y1 = (int32_t)d_ceil(CY + rMax); if (y1 > h - 4) y1 = h - 4;
  int32_t xMinClamp = (int32_t)d_floor(CX - rMax); if (xMinClamp < 3) xMinClamp = 3;
  int32_t xMaxClamp = (int32_t)d_ceil(CX + rMax); if (xMaxClamp > w - 4) xMaxClamp = w - 4;

  for (int32_t y = y0; y <= y1; y++) {
    double dy = (double)y - CY, dy2 = dy * dy;
    double outRem = rMax2 - dy2;
    if (outRem < 0.0) continue;
    double outSpan = d_sqrt(outRem);
    int32_t rx0 = (int32_t)d_floor(CX - outSpan); if (rx0 < xMinClamp) rx0 = xMinClamp;
    int32_t rx1 = (int32_t)d_ceil(CX + outSpan); if (rx1 > xMaxClamp) rx1 = xMaxClamp;
    double inRem = rMin2 - dy2;
    int32_t hasHole = inRem > 0.0;
    double inSpan = hasHole ? d_sqrt(inRem) : 0.0;
    int32_t holeL = hasHole ? (int32_t)d_ceil(CX - inSpan) : rx1 + 1;
    int32_t holeR = hasHole ? (int32_t)d_floor(CX + inSpan) : rx0 - 1;
    int32_t row = y * w;
    double ySc = (double)y * fbmScale;
    for (int32_t x = rx0; x <= rx1; x++) {
      if (x > holeL && x < holeR) { x = holeR - 1; continue; }
      int32_t idx = row + x;
      if (lvRing <= level[idx]) continue;
      double dx = (double)x - CX, d2 = dx * dx + dy2;
      if (d2 < rMin2 || d2 > rMax2) continue;
      double d = d_sqrt(d2);
      if (d == 0.0) d = 1.0;
      if (d_abs(d - rad) <= halfT) {
        if (needFbm && fbm2_exact((double)x * fbmScale + uShift, ySc, seed, 4) < thU) continue;
        level[idx] = lvRing;
        tint[idx] = activeTint;
        zone[idx] = activeZone;
        flowX[idx] = (float)(dx / d);
        flowY[idx] = (float)(dy / d);
      }
    }
  }
}

EXPORT int32_t wasm_black_hole_accretion(
  uint8_t *level, uint8_t *tint, uint8_t *zone, float *flowX, float *flowY,
  int32_t w, int32_t h,
  double t, double horizonR, double diskScale, double diskPower,
  double ellA, double ellB2, double invA, double squash, double invQ2,
  uint8_t activeTint, uint8_t activeZone,
  const double *bhF64, const float *bhF32,
  double *scratchF64, int32_t scratchF64Cap
) {
  const int32_t n = w * h;
  const double *gRS = bhF64 + 0 * n;
  const double *gRD = bhF64 + 1 * n;
  const double *gU = bhF64 + 2 * n;
  const double *gV = bhF64 + 3 * n;
  const double *gTh = bhF64 + 4 * n;
  const double *gRPow = bhF64 + 5 * n;
  const double *gPolar = bhF64 + 6 * n;
  const double *gCosRd = bhF64 + 7 * n;
  const double *gSinRd = bhF64 + 8 * n;
  const double *stEnv = bhF64 + 9 * n;
  const double *stInner = bhF64 + 10 * n;
  const double *stLens = bhF64 + 11 * n;
  const double *stDop = bhF64 + 12 * n;
  const float *gFlowX = bhF32;
  const float *gFlowY = bhF32 + n;

  const double CX = (double)w * 0.5, CY = (double)h * 0.5;
  const int32_t isSteady = (horizonR == 15.5 && diskScale == 1.0 && diskPower == 1.0);
  const double outerR = 46.0 * diskScale;
  const double innerR = d_max(horizonR * 1.04, 3.5);
  const double lensOuter = horizonR * 1.65 + 2.0 * diskScale;
  const double outerR2 = outerR * outerR;
  const double innerMin = innerR * 0.88;
  const int32_t hasLens = diskPower > 0.2;
  const double lensBase = horizonR * 0.98;
  const double sphereR = hasLens ? d_max(horizonR, lensOuter) : horizonR;
  const double sphereR2 = sphereR * sphereR;
  const double maxDiskY = d_sqrt(ellA * outerR2 * squash * squash);
  const double maxYExtent = d_max(maxDiskY, sphereR) + 1.0;
  int32_t y0 = (int32_t)d_floor(CY - maxYExtent); if (y0 < 3) y0 = 3;
  int32_t y1 = (int32_t)d_ceil(CY + maxYExtent); if (y1 > h - 4) y1 = h - 4;
  int32_t xMinClamp = (int32_t)d_floor(CX - outerR - 3.0); if (xMinClamp < 3) xMinClamp = 3;
  int32_t xMaxClamp = (int32_t)d_ceil(CX + outerR + 3.0); if (xMaxClamp > w - 4) xMaxClamp = w - 4;
  const double invDopDen = 1.0 / d_max(12.0, outerR * 0.72);
  const double invDiskSpan = 1.0 / d_max(4.0, outerR - innerR);
  const double invLensSpan = 1.0 / d_max(2.0, lensOuter - lensBase);
  const double t09 = t * 0.9;
  const double t18 = 18.0 * t;
  const double aOuterR2 = ellA * outerR2;

  const double fxMin = -1.75, fxMax = 1.75 + outerR * 0.08 + 0.1;
  const double fyMin = -1.75 + t09, fyMax = 1.75 + t09;
  const int32_t gx0 = (int32_t)d_floor(fxMin), gw0 = (int32_t)d_floor(fxMax) - gx0 + 2;
  const int32_t gy0 = (int32_t)d_floor(fyMin), gh0 = (int32_t)d_floor(fyMax) - gy0 + 2;
  const int32_t gx1 = (int32_t)d_floor(fxMin * 2.03), gw1 = (int32_t)d_floor(fxMax * 2.03) - gx1 + 2;
  const int32_t gy1 = (int32_t)d_floor(fyMin * 2.03), gh1 = (int32_t)d_floor(fyMax * 2.03) - gy1 + 2;
  const int32_t gx2 = (int32_t)d_floor((fxMin * 2.03) * 2.03), gw2 = (int32_t)d_floor((fxMax * 2.03) * 2.03) - gx2 + 2;
  const int32_t gy2 = (int32_t)d_floor((fyMin * 2.03) * 2.03), gh2 = (int32_t)d_floor((fyMax * 2.03) * 2.03) - gy2 + 2;

  const int32_t o0 = 0, o1 = gw0 * gh0, o2 = o1 + gw1 * gh1, totG = o2 + gw2 * gh2;
  if (totG > scratchF64Cap) return 0;

  double *g = scratchF64;
  fill_grid_simd(g + o0, gx0, gw0, gy0, gh0, 5);
  fill_grid_simd(g + o1, gx1, gw1, gy1, gh1, 22);
  fill_grid_simd(g + o2, gx2, gw2, gy2, gh2, 39);
  const uint32_t BH_HS3 = (uint32_t)(5 + 51) * 982451653u;

  for (int32_t y = y0; y <= y1; y++) {
    double dy = (double)y - CY;
    double dy2 = dy * dy;
    double discD = aOuterR2 - invQ2 * dy2;
    double discS = sphereR2 - dy2;
    if (discD < 0.0 && discS < 0.0) continue;

    int32_t rx0 = xMaxClamp + 1, rx1 = xMinClamp - 1;
    if (discD >= 0.0) {
      double halfW = d_sqrt(discD) * invA;
      double midX = CX - ellB2 * dy * invA;
      int32_t dl = (int32_t)d_floor(midX - halfW) - 1;
      int32_t dr = (int32_t)d_ceil(midX + halfW) + 1;
      if (dl < rx0) rx0 = dl;
      if (dr > rx1) rx1 = dr;
    }
    if (discS >= 0.0) {
      double halfS = d_sqrt(discS);
      int32_t sl = (int32_t)d_floor(CX - halfS) - 1;
      int32_t sr = (int32_t)d_ceil(CX + halfS) + 1;
      if (sl < rx0) rx0 = sl;
      if (sr > rx1) rx1 = sr;
    }
    if (rx0 < xMinClamp) rx0 = xMinClamp;
    if (rx1 > xMaxClamp) rx1 = xMaxClamp;
    if (rx0 > rx1) continue;

    int32_t row = y * w;
    for (int32_t x = rx0; x <= rx1; x++) {
      int32_t idx = row + x;
      double rS = gRS[idx];
      double v = gV[idx];
      int32_t inHorizon = rS < horizonR;

      if (inHorizon && v < 0.0) {
        if (1 > level[idx]) {
          level[idx] = 1;
          tint[idx] = activeTint;
          zone[idx] = activeZone;
          flowX[idx] = gFlowX[idx];
          flowY[idx] = gFlowY[idx];
        }
        continue;
      }

      double rD = gRD[idx];
      int32_t inDisk = (rD >= innerMin && rD <= outerR);
      int32_t inLens = (hasLens && !inHorizon && rS > lensBase && rS < lensOuter);
      if (!inDisk && !inHorizon && !inLens) continue;

      double lensVal = 0.0;
      double minDiskThresh = (v >= 0.0 && inHorizon) ? 0.16 : 0.15;

      if (v < 0.0 && inLens) {
        if (isSteady) {
          lensVal = stLens[idx];
        } else {
          double bt = (rS - lensBase) * invLensSpan;
          if (bt > 0.0 && bt < 1.0) {
            lensVal = vfx_sin(bt * PI) * vfx_pow_pos(1.0 - bt, 0.65) * (0.35 + 0.65 * gPolar[idx]) * diskPower;
          }
        }
        if (lensVal > minDiskThresh) minDiskThresh = lensVal;
      }

      double diskVal = 0.0;
      uint8_t lv = 0;
      if (inDisk) {
        double envPower, innerAdd;
        if (isSteady) {
          envPower = stEnv[idx];
          innerAdd = stInner[idx];
        } else {
          double rn = d_clamp01((rD - innerR) * invDiskSpan);
          double env = rn >= 1.0 ? 0.0 : vfx_sin(d_clamp01(rn * 1.15) * PI) * vfx_pow_pos(1.0 - rn, 0.55);
          innerAdd = rD < innerR + 5.0 ? (1.0 - (rD - innerR) * 0.2) * 0.42 * diskPower : 0.0;
          envPower = env * diskPower;
        }
        if (envPower * 1.2 + innerAdd > minDiskThresh) {
          double ph = gTh[idx] + t18 * gRPow[idx];
          double sp, cp;
          vfx_sincos(ph, &sp, &cp);
          double sin3 = (3.0 - 4.0 * sp * sp) * sp;
          double cos3 = (4.0 * cp * cp - 3.0) * cp;
          double spiral = ((sin3 * gCosRd[idx] + cos3 * gSinRd[idx]) * 0.5 + 0.5) * 0.55 + 0.45;
          double es = envPower * spiral;
          if (es * 1.2 + innerAdd > minDiskThresh) {
            double fx = cp * 1.7 + rD * 0.08;
            double fy = sp * 1.7 + t09;

            double flx = d_floor(fx), fly = d_floor(fy), dfx = fx - flx, dfy = fy - fly;
            double ux = dfx * dfx * (3.0 - 2.0 * dfx), uy = dfy * dfy * (3.0 - 2.0 * dfy);
            int32_t p = o0 + ((int32_t)fly - gy0) * gw0 + ((int32_t)flx - gx0);
            double ab = g[p] + (g[p + 1] - g[p]) * ux;
            double cd = g[p + gw0] + (g[p + gw0 + 1] - g[p + gw0]) * ux;
            double sum3 = 0.5 * (ab + (cd - ab) * uy);

            int32_t resolved = 0;
            if (es * (0.7 + 0.5 * ((sum3 + 0.4375) * INV_NORM4)) + innerAdd <= minDiskThresh - 1e-9) {
              diskVal = es * (0.7 + 0.5 * (sum3 * INV_NORM4)) + innerAdd;
              resolved = 1;
            }
            if (!resolved) {
              double fx1 = fx * 2.03, fy1 = fy * 2.03;
              flx = d_floor(fx1); fly = d_floor(fy1); dfx = fx1 - flx; dfy = fy1 - fly;
              ux = dfx * dfx * (3.0 - 2.0 * dfx); uy = dfy * dfy * (3.0 - 2.0 * dfy);
              p = o1 + ((int32_t)fly - gy1) * gw1 + ((int32_t)flx - gx1);
              ab = g[p] + (g[p + 1] - g[p]) * ux;
              cd = g[p + gw1] + (g[p + gw1 + 1] - g[p + gw1]) * ux;
              sum3 += 0.25 * (ab + (cd - ab) * uy);

              double fx2 = fx1 * 2.03, fy2 = fy1 * 2.03;
              flx = d_floor(fx2); fly = d_floor(fy2); dfx = fx2 - flx; dfy = fy2 - fly;
              ux = dfx * dfx * (3.0 - 2.0 * dfx); uy = dfy * dfy * (3.0 - 2.0 * dfy);
              p = o2 + ((int32_t)fly - gy2) * gw2 + ((int32_t)flx - gx2);
              ab = g[p] + (g[p + 1] - g[p]) * ux;
              cd = g[p + gw2] + (g[p + gw2 + 1] - g[p + gw2]) * ux;
              sum3 += 0.125 * (ab + (cd - ab) * uy);

              double dvLo = es * (0.7 + 0.5 * (sum3 * INV_NORM4)) + innerAdd;
              double dvHi = es * (0.7 + 0.5 * ((sum3 + 0.0625) * INV_NORM4)) + innerAdd;
              if (dvHi <= minDiskThresh - 1e-9) {
                diskVal = dvLo;
                resolved = 1;
              } else if (v >= 0.0 && dvLo > 0.16 + 1e-9) {
                double doppler = isSteady ? stDop[idx] : d_clamp(-gU[idx] * invDopDen, -1.0, 1.0);
                double dopT = doppler * 0.28;
                double hLo = d_clamp01(dvLo * 0.95 + dopT);
                double hHi = d_clamp01(dvHi * 0.95 + dopT);
                uint8_t lvLo = hLo > 0.85 + 1e-9 ? 6 : (hLo > 0.65 + 1e-9 ? 5 : (hLo > 0.46 + 1e-9 ? 4 : (hLo > 0.30 + 1e-9 ? 3 : 2)));
                uint8_t lvHi = hHi > 0.85 - 1e-9 ? 6 : (hHi > 0.65 - 1e-9 ? 5 : (hHi > 0.46 - 1e-9 ? 4 : (hHi > 0.30 - 1e-9 ? 3 : 2)));
                if (lvLo == lvHi) { lv = lvLo; resolved = 1; }
              } else if (v < 0.0 && dvLo > minDiskThresh + 1e-9) {
                double doppler = isSteady ? stDop[idx] : d_clamp(-gU[idx] * invDopDen, -1.0, 1.0);
                double dopT = doppler * 0.24;
                double hLo = d_clamp01(dvLo * 0.92 + dopT);
                double hHi = d_clamp01(dvHi * 0.92 + dopT);
                uint8_t lvLo = hLo > 0.86 + 1e-9 ? 6 : (hLo > 0.66 + 1e-9 ? 5 : (hLo > 0.46 + 1e-9 ? 4 : (hLo > 0.30 + 1e-9 ? 3 : 2)));
                uint8_t lvHi = hHi > 0.86 - 1e-9 ? 6 : (hHi > 0.66 - 1e-9 ? 5 : (hHi > 0.46 - 1e-9 ? 4 : (hHi > 0.30 - 1e-9 ? 3 : 2)));
                if (lvLo == lvHi) { lv = lvLo; resolved = 1; }
              }

              if (!resolved) {
                double fx3 = fx2 * 2.03, fy3 = fy2 * 2.03;
                flx = d_floor(fx3); fly = d_floor(fy3); dfx = fx3 - flx; dfy = fy3 - fly;
                ux = dfx * dfx * (3.0 - 2.0 * dfx); uy = dfy * dfy * (3.0 - 2.0 * dfy);
                double n3 = sample_oct_4((int32_t)flx, (int32_t)fly, ux, uy, BH_HS3);
                double nv = (sum3 + 0.0625 * n3) * INV_NORM4;
                diskVal = es * (0.7 + 0.5 * nv) + innerAdd;
              }
            }
          }
        }
      }

      if (lv == 0) {
        if (v >= 0.0 && diskVal > 0.16) {
          double doppler = isSteady ? stDop[idx] : d_clamp(-gU[idx] * invDopDen, -1.0, 1.0);
          double hv = d_clamp01(diskVal * 0.95 + doppler * 0.28);
          lv = hv > 0.85 ? 6 : (hv > 0.65 ? 5 : (hv > 0.46 ? 4 : (hv > 0.30 ? 3 : 2)));
        } else if (inHorizon) {
          lv = 1;
        } else {
          if (v >= 0.0 && inLens) {
            if (isSteady) {
              lensVal = stLens[idx];
            } else {
              double bt = (rS - lensBase) * invLensSpan;
              if (bt > 0.0 && bt < 1.0) {
                lensVal = vfx_sin(bt * PI) * vfx_pow_pos(1.0 - bt, 0.65) * (0.35 + 0.65 * gPolar[idx]) * diskPower;
              }
            }
          }
          double comb = diskVal > lensVal ? diskVal : lensVal;
          if (comb > 0.15) {
            double doppler = isSteady ? stDop[idx] : d_clamp(-gU[idx] * invDopDen, -1.0, 1.0);
            double hv = d_clamp01(comb * 0.92 + doppler * 0.24);
            lv = hv > 0.86 ? 6 : (hv > 0.66 ? 5 : (hv > 0.46 ? 4 : (hv > 0.30 ? 3 : 2)));
          }
        }
      }
      if (lv > 0 && lv > level[idx]) {
        level[idx] = lv;
        tint[idx] = activeTint;
        zone[idx] = activeZone;
        flowX[idx] = gFlowX[idx];
        flowY[idx] = gFlowY[idx];
      }
    }
  }
  return 1;
}

EXPORT void wasm_dimensional_rift(
  uint8_t *level, uint8_t *tint, uint8_t *zone, float *flowX, float *flowY,
  int32_t w, int32_t h,
  double CX, double CY, double halfLen, double maxHalfW, double closeU,
  double ca, double sa, double age25,
  uint8_t activeTint, uint8_t activeZone
) {
  int32_t pad = (int32_t)d_ceil(halfLen + 8.0);
  int32_t y0 = (int32_t)d_floor(CY - (double)pad); if (y0 < 3) y0 = 3;
  int32_t y1 = (int32_t)d_ceil(CY + (double)pad); if (y1 > h - 4) y1 = h - 4;
  int32_t x0 = (int32_t)d_floor(CX - (double)pad); if (x0 < 3) x0 = 3;
  int32_t x1 = (int32_t)d_ceil(CX + (double)pad); if (x1 > w - 4) x1 = w - 4;
  double invHalfLen = 1.0 / d_max(1.0, halfLen);

  for (int32_t y = y0; y <= y1; y++) {
    double dy = (double)y - CY;
    double dyCa = dy * ca, dySa = dy * sa;
    int32_t row = y * w;
    for (int32_t x = x0; x <= x1; x++) {
      double dx = (double)x - CX;
      double u = dx * ca + dySa;
      double au = u < 0.0 ? -u : u;
      if (au > halfLen) continue;
      double v = -dx * sa + dyCa;
      double av = v < 0.0 ? -v : v;
      double uf = au * invHalfLen;
      double baseLw = maxHalfW * vfx_pow_pos(1.0 - uf * uf, 0.78);
      if (av > baseLw + 5.216) continue;
      double jag = (fbm2_exact(u * 0.16 + 4.2, (v >= 0.0 ? 1.7 : 9.3) + age25, 9, 4) - 0.48) * 5.8;
      double lw = baseLw + jag > 0.0 ? baseLw + jag : 0.0;
      if (av > lw + 2.2) continue;
      double sgn = v >= 0.0 ? 1.0 : -1.0;
      uint8_t lv = (av < lw * 0.54 && closeU < 0.7) ? 1 : (av < lw * 0.78 ? 6 : (av < lw + 0.8 ? 4 : 2));
      int32_t idx = row + x;
      if (lv > level[idx]) {
        level[idx] = lv;
        tint[idx] = activeTint;
        zone[idx] = activeZone;
        flowX[idx] = (float)(-sa * sgn);
        flowY[idx] = (float)(ca * sgn);
      }
    }
  }
}

/* ============================================================================
 * 7. Fused Ribbon Rasterizer + All 5 Built-In Textures
 *    Cross-s ix-cached 1D column tables (eliminates ~90% of column hashes!)
 *    + exact pixel-visibility & curLv early rejection!
 * ============================================================================ */

typedef struct {
  int32_t ix;
  int32_t iyMin;
  int32_t valid;
  double a[64];
  double b[64];
} ColCache;

static NOINLINE void hash_col_one_simd(double *dst, int32_t ix, int32_t iyMin, int32_t count, int32_t sd) {
  uint32_t hx = (uint32_t)ix * 374761393u;
  uint32_t hs = (uint32_t)sd * 982451653u;
  uint32_t hyBase = (uint32_t)iyMin * 668265263u + hs;
  const v128_t v_mul = wasm_i32x4_splat(1274126177);
  const v128_t v_inv = wasm_f64x2_splat(INV_2_32);
  const v128_t v_hx = wasm_i32x4_splat((int32_t)hx);
  const v128_t v_hyStep = wasm_i32x4_splat((int32_t)(668265263u * 4u));
  v128_t v_hy = wasm_i32x4_make(
    (int32_t)hyBase,
    (int32_t)(hyBase + 668265263u),
    (int32_t)(hyBase + 668265263u * 2u),
    (int32_t)(hyBase + 668265263u * 3u)
  );
  int32_t i = 0;
  for (; i + 4 <= count; i += 4) {
    v128_t h = wasm_i32x4_add(v_hx, v_hy);
    h = wasm_i32x4_mul(wasm_v128_xor(h, wasm_u32x4_shr(h, 13)), v_mul);
    h = wasm_v128_xor(h, wasm_u32x4_shr(h, 16));
    wasm_v128_store(dst + i, wasm_f64x2_mul(wasm_f64x2_convert_low_u32x4(h), v_inv));
    wasm_v128_store(dst + i + 2, wasm_f64x2_mul(wasm_f64x2_convert_low_u32x4(wasm_i32x4_shuffle(h, h, 2, 3, 2, 3)), v_inv));
    v_hy = wasm_i32x4_add(v_hy, v_hyStep);
  }
  uint32_t hy = hyBase + (uint32_t)i * 668265263u;
  for (; i < count; i++) {
    uint32_t h = hx + hy;
    h = (h ^ (h >> 13)) * 1274126177u;
    dst[i] = (double)(h ^ (h >> 16)) * INV_2_32;
    hy += 668265263u;
  }
}

static inline void fill_col_cached(ColCache *cc, double *out, int32_t iyMin, int32_t count, double x, int32_t sd) {
  double fl = d_floor(x);
  int32_t ix = (int32_t)fl;
  double fx = x - fl;
  double ux = fx * fx * (3.0 - 2.0 * fx);
  if (!cc->valid || cc->iyMin != iyMin || cc->ix != ix) {
    if (cc->valid && cc->iyMin == iyMin && cc->ix + 1 == ix) {
      mem_copy(cc->a, cc->b, (size_t)count * sizeof(double));
      hash_col_one_simd(cc->b, ix + 1, iyMin, count, sd);
    } else {
      hash_col_one_simd(cc->a, ix, iyMin, count, sd);
      hash_col_one_simd(cc->b, ix + 1, iyMin, count, sd);
    }
    cc->ix = ix;
    cc->iyMin = iyMin;
    cc->valid = 1;
  }
  lerp_row_simd(out, cc->a, cc->b, count, ux);
}

static inline double sample_x_oct(uint32_t hx0, uint32_t hx1, double ux, uint32_t hs, double y) {
  double fl = d_floor(y), fy = y - fl, uy = fy * fy * (3.0 - 2.0 * fy);
  uint32_t hy0 = (uint32_t)(int32_t)fl * 668265263u + hs;
  uint32_t hy1 = hy0 + 668265263u;
  v128_t v_mul = wasm_i32x4_splat(1274126177);
  v128_t h = wasm_i32x4_make(
    (int32_t)(hx0 + hy0), (int32_t)(hx1 + hy0),
    (int32_t)(hx0 + hy1), (int32_t)(hx1 + hy1)
  );
  h = wasm_i32x4_mul(wasm_v128_xor(h, wasm_u32x4_shr(h, 13)), v_mul);
  h = wasm_v128_xor(h, wasm_u32x4_shr(h, 16));
  double a = (double)(uint32_t)wasm_i32x4_extract_lane(h, 0) * INV_2_32;
  double b = (double)(uint32_t)wasm_i32x4_extract_lane(h, 1) * INV_2_32;
  double c = (double)(uint32_t)wasm_i32x4_extract_lane(h, 2) * INV_2_32;
  double d = (double)(uint32_t)wasm_i32x4_extract_lane(h, 3) * INV_2_32;
  double ab = a + (b - a) * ux;
  double cd = c + (d - c) * ux;
  return ab + (cd - ab) * uy;
}

static inline double sample_col4_1d(
  const double *c0, int32_t o0, const double *c1, int32_t o1,
  const double *c2, int32_t o2, const double *c3, int32_t o3, double y
) {
  double fl = d_floor(y), fy = y - fl, uy = fy * fy * (3.0 - 2.0 * fy);
  int32_t k = (int32_t)fl - o0;
  double sum = 0.5 * (c0[k] + (c0[k + 1] - c0[k]) * uy);

  double y1 = y * 2.03;
  fl = d_floor(y1); fy = y1 - fl; uy = fy * fy * (3.0 - 2.0 * fy);
  k = (int32_t)fl - o1;
  sum += 0.25 * (c1[k] + (c1[k + 1] - c1[k]) * uy);

  double y2 = y1 * 2.03;
  fl = d_floor(y2); fy = y2 - fl; uy = fy * fy * (3.0 - 2.0 * fy);
  k = (int32_t)fl - o2;
  sum += 0.125 * (c2[k] + (c2[k + 1] - c2[k]) * uy);

  double y3 = y2 * 2.03;
  fl = d_floor(y3); fy = y3 - fl; uy = fy * fy * (3.0 - 2.0 * fy);
  k = (int32_t)fl - o3;
  sum += 0.0625 * (c3[k] + (c3[k + 1] - c3[k]) * uy);
  return sum * INV_NORM4;
}

static inline double sample_col3_1d(
  const double *c0, int32_t o0, const double *c1, int32_t o1, const double *c2, int32_t o2, double y
) {
  double fl = d_floor(y), fy = y - fl, uy = fy * fy * (3.0 - 2.0 * fy);
  int32_t k = (int32_t)fl - o0;
  double sum = 0.5 * (c0[k] + (c0[k + 1] - c0[k]) * uy);

  double y1 = y * 2.03;
  fl = d_floor(y1); fy = y1 - fl; uy = fy * fy * (3.0 - 2.0 * fy);
  k = (int32_t)fl - o1;
  sum += 0.25 * (c1[k] + (c1[k + 1] - c1[k]) * uy);

  double y2 = y1 * 2.03;
  fl = d_floor(y2); fy = y2 - fl; uy = fy * fy * (3.0 - 2.0 * fy);
  k = (int32_t)fl - o2;
  return sum + 0.125 * (c2[k] + (c2[k + 1] - c2[k]) * uy);
}

static inline int32_t classify_flame(double heat, double rel) {
  if (heat < 0.18) return 0;
  if (heat > 0.88 && rel > 0.25) return 6;
  if (heat > 0.68) return 5;
  if (heat > 0.50) return 4;
  if (heat > 0.36) return 3;
  if (heat > 0.25) return 2;
  return 1;
}

static inline int32_t classify_ink(double ink, double v, double rel, double erode) {
  if (ink < 0.34) return 0;
  if (v > 0.90 && rel > 0.35 && erode < 0.45) return 6;
  if (v > 0.78 && ink > 0.55) return 5;
  if (ink > 0.70) return 3;
  if (ink > 0.52) return 2;
  return 1;
}

static const double FLAME_MIN_HEAT[7] = { -1.0, 0.18, 0.25, 0.36, 0.50, 0.68, 0.88 };

typedef struct {
  double x0, y0, x1, y1, x2, y2, x3, y3;
  double dx01, dy01, dx12, dy12, dx23, dy23;
  double length;
  int32_t samples;
  int32_t lastLo;
  const float *ts;
  const float *ls;
} ArcCurveC;

static inline double arc_t_at(ArcCurveC *c, double s) {
  double target = d_clamp01(s) * c->length;
  const float *ls = c->ls;
  int32_t n = c->samples;
  int32_t lo = c->lastLo;
  if (!(lo > 0 && lo <= n && (double)ls[lo - 1] < target && (double)ls[lo] >= target)) {
    if (lo >= 0 && lo < n && (double)ls[lo] < target && (double)ls[lo + 1] >= target) {
      lo = lo + 1;
    } else {
      lo = 0;
      int32_t hi = n;
      while (lo < hi) {
        int32_t mid = (lo + hi) >> 1;
        if ((double)ls[mid] < target) lo = mid + 1;
        else hi = mid;
      }
    }
    c->lastLo = lo;
  }
  if (lo == 0) return 0.0;
  double l0 = (double)ls[lo - 1], l1 = (double)ls[lo];
  double f = l1 > l0 ? (target - l0) / (l1 - l0) : 0.0;
  double ts0 = (double)c->ts[lo - 1], ts1 = (double)c->ts[lo];
  return ts0 + (ts1 - ts0) * f;
}

static inline void arc_at_into(ArcCurveC *c, double s, double *ox, double *oy, double *otx, double *oty) {
  double t = arc_t_at(c, s);
  double mt = 1.0 - t;
  double mt2 = mt * mt, t2 = t * t;
  double a = mt2 * mt, b = 3.0 * mt2 * t, cv = 3.0 * mt * t2, d = t2 * t;
  *ox = a * c->x0 + b * c->x1 + cv * c->x2 + d * c->x3;
  *oy = a * c->y0 + b * c->y1 + cv * c->y2 + d * c->y3;
  double ta = 3.0 * mt2, tb = 6.0 * mt * t, tc = 3.0 * t2;
  double tx = ta * c->dx01 + tb * c->dx12 + tc * c->dx23;
  double ty = ta * c->dy01 + tb * c->dy12 + tc * c->dy23;
  double l = d_sqrt(tx * tx + ty * ty);
  if (l < 1e-6) {
    tx = c->x3 - c->x0;
    ty = c->y3 - c->y0;
    l = d_sqrt(tx * tx + ty * ty);
    if (l == 0.0) l = 1.0;
  }
  double invL = 1.0 / l;
  *otx = tx * invL;
  *oty = ty * invL;
}

static inline double ribbon_envelope(double s, double peakAt, double wStart, double wEnd) {
  if (s <= peakAt) {
    double u = s / peakAt;
    return d_lerp(wStart, 1.0, vfx_pow_pos(vfx_sin((u * PI) * 0.5), 0.78));
  }
  double u = (s - peakAt) / (1.0 - peakAt);
  return d_lerp(1.0, wEnd, vfx_pow_pos(u, 1.45));
}

typedef struct {
  uint8_t *level, *tint, *zoneArr;
  float *flowX, *flowY, *ucoord;
  int32_t w, wm1, hm1;
  uint8_t activeTint, zn;
  int32_t back, hasFlow, hasU;
  float fEtx, fEty, fS;
  double s, rel, life, erode;
  int32_t seed;
  double ix0, iy0, dx, dy;
  int32_t vs;
  int32_t fMinY, fMaxY, uMinY, uMaxY;
  ColCache *cc;
} RibbonColCtx;

static inline void ribbon_write_px(RibbonColCtx *rc, int32_t idx, int32_t yi, uint8_t curLv, int32_t lv) {
  if (lv <= 0) return;
  if (rc->back) lv = lv > 1 ? lv - 1 : 1;
  uint8_t ilv = (uint8_t)(lv > MAX_LEVEL ? MAX_LEVEL : lv);
  if (ilv > curLv) {
    rc->level[idx] = ilv;
    rc->tint[idx] = rc->activeTint;
    rc->zoneArr[idx] = rc->zn;
    if (rc->hasFlow) {
      rc->flowX[idx] = rc->fEtx;
      rc->flowY[idx] = rc->fEty;
      if (yi < rc->fMinY) rc->fMinY = yi;
      if (yi > rc->fMaxY) rc->fMaxY = yi;
    }
    if (rc->hasU) {
      rc->ucoord[idx] = rc->fS;
      if (yi < rc->uMinY) rc->uMinY = yi;
      if (yi > rc->uMaxY) rc->uMaxY = yi;
    }
  }
}

static NOINLINE void ribbon_col_crescent(RibbonColCtx *rc) {
  double cA0[7], cA1[12], cA2[21];
  double cB0[10], cB1[18];
  double cC0[17], cC1[31];
  int32_t hasA = 0, hasB = 0, hasC = 0, hasTooth = 0;
  double tooth = 0.0;
  int32_t bOff0 = 0, bOff1 = 0;
  uint32_t tx3Hx0 = 0, tx3Hx1 = 0, tx3Hs = 0; double tx3Ux = 0.0;
  uint32_t bx2Hx0 = 0, bx2Hx1 = 0, bx2Hs = 0; double bx2Ux = 0.0;
  uint32_t bx3Hx0 = 0, bx3Hx1 = 0, bx3Hs = 0; double bx3Ux = 0.0;
  uint32_t gx2Hx0 = 0, gx2Hx1 = 0, gx2Hs = 0; double gx2Ux = 0.0;
  uint32_t gx3Hx0 = 0, gx3Hx1 = 0, gx3Hs = 0; double gx3Ux = 0.0;

  const double s = rc->s, rel = rc->rel, life = rc->life, erode = rc->erode;
  const int32_t seed = rc->seed, vs = rc->vs, w = rc->w, wm1 = rc->wm1, hm1 = rc->hm1;
  const double ix0 = rc->ix0, iy0 = rc->iy0, dx = rc->dx, dy = rc->dy;
  const double trailCut = 0.24 + (1.0 - rel) * 0.28 + erode * 0.42;
  const double bTh = erode * 0.78 + (1.0 - rel) * erode * 0.35;
  ColCache *cc = rc->cc;

  for (int32_t k = 0; k <= vs; k++) {
    double v = (double)k / (double)vs;
    int32_t xi = js_round_i32(ix0 + dx * v);
    int32_t yi = js_round_i32(iy0 + dy * v);
    if (xi < 1 || yi < 1 || xi >= wm1 || yi >= hm1) continue;
    int32_t idx = yi * w + xi;
    uint8_t curLv = rc->level[idx];
    int32_t needLv = rc->back ? (curLv >= 1 ? (int32_t)curLv + 2 : 1) : ((int32_t)curLv + 1);
    if (needLv > MAX_LEVEL) continue;

    if (!hasTooth) {
      tooth = (fbm2_exact(s * 28.0, life * 4.0, seed + 3, 4) - 0.5) * 0.14;
      hasTooth = 1;
    }
    double ve = v + tooth;
    int32_t maxLv;
    if (ve > 0.90 && rel > 0.22 && erode < 0.52) maxLv = 6;
    else if (ve > 0.74 || (rel > 0.93 && v > 0.45 && erode < 0.45)) maxLv = 5;
    else if (ve > 0.48) maxLv = 4;
    else if (ve > 0.24) maxLv = 3;
    else maxLv = 1;
    if (maxLv < needLv) continue;

    if (v < trailCut) {
      double th = 0.64 - v * 1.4;
      if (th > 0.0) {
        if (!hasA) {
          double xt = s * 18.0 - life * 3.2;
          fill_col_cached(&cc[0], cA0, 0, 7, xt, seed);
          fill_col_cached(&cc[1], cA1, 0, 12, xt * 2.03, seed + 17);
          fill_col_cached(&cc[2], cA2, 0, 21, xt * 4.1209, seed + 34);
          double xt3 = xt * 8.365427, fl3 = d_floor(xt3), fx3 = xt3 - fl3;
          tx3Ux = fx3 * fx3 * (3.0 - 2.0 * fx3);
          tx3Hx0 = (uint32_t)(int32_t)fl3 * 374761393u; tx3Hx1 = tx3Hx0 + 374761393u;
          tx3Hs = (uint32_t)(seed + 51) * 982451653u;
          hasA = 1;
        }
        double y0 = v * 4.5, fl = d_floor(y0), fy = y0 - fl, uy = fy * fy * (3.0 - 2.0 * fy);
        int32_t iy = (int32_t)fl;
        double sum = 0.5 * (cA0[iy] + (cA0[iy + 1] - cA0[iy]) * uy);
        double th9375 = th * 0.9375;
        if (sum + 0.4375 < th9375 - 1e-9) continue;
        if (sum < th9375 + 1e-9) {
          double y1 = y0 * 2.03; fl = d_floor(y1); fy = y1 - fl; uy = fy * fy * (3.0 - 2.0 * fy); iy = (int32_t)fl;
          sum += 0.25 * (cA1[iy] + (cA1[iy + 1] - cA1[iy]) * uy);
          if (sum + 0.1875 < th9375 - 1e-9) continue;
          if (sum < th9375 + 1e-9) {
            double y2 = y1 * 2.03; fl = d_floor(y2); fy = y2 - fl; uy = fy * fy * (3.0 - 2.0 * fy); iy = (int32_t)fl;
            sum += 0.125 * (cA2[iy] + (cA2[iy + 1] - cA2[iy]) * uy);
            if (sum + 0.0625 < th9375 - 1e-9) continue;
            if (sum < th9375 + 1e-9) {
              sum += 0.0625 * sample_x_oct(tx3Hx0, tx3Hx1, tx3Ux, tx3Hs, y2 * 2.03);
              if (sum * INV_NORM4 < th) continue;
            }
          }
        }
      }
    }
    if (erode > 0.04) {
      double by = v * 6.5 - life * 4.0;
      if (!hasB) {
        double xb = s * 14.0 + 4.1;
        int32_t sb = seed + 13;
        double yMin = -life * 4.0;
        bOff0 = (int32_t)d_floor(yMin);
        bOff1 = (int32_t)d_floor(yMin * 2.03);
        fill_col_cached(&cc[3], cB0, bOff0, 10, xb, sb);
        fill_col_cached(&cc[4], cB1, bOff1, 18, xb * 2.03, sb + 17);
        double xb2 = xb * 4.1209, fl2 = d_floor(xb2), fx2 = xb2 - fl2;
        bx2Ux = fx2 * fx2 * (3.0 - 2.0 * fx2);
        bx2Hx0 = (uint32_t)(int32_t)fl2 * 374761393u; bx2Hx1 = bx2Hx0 + 374761393u;
        bx2Hs = (uint32_t)(sb + 34) * 982451653u;
        double xb3 = xb * 8.365427, fl3 = d_floor(xb3), fx3 = xb3 - fl3;
        bx3Ux = fx3 * fx3 * (3.0 - 2.0 * fx3);
        bx3Hx0 = (uint32_t)(int32_t)fl3 * 374761393u; bx3Hx1 = bx3Hx0 + 374761393u;
        bx3Hs = (uint32_t)(sb + 51) * 982451653u;
        hasB = 1;
      }
      double fl = d_floor(by), fy = by - fl, uy = fy * fy * (3.0 - 2.0 * fy);
      int32_t k0 = (int32_t)fl - bOff0;
      double sum = 0.5 * (cB0[k0] + (cB0[k0 + 1] - cB0[k0]) * uy);
      double th9375 = bTh * 0.9375;
      if (sum + 0.4375 < th9375 - 1e-9) continue;
      if (sum < th9375 + 1e-9) {
        double y1 = by * 2.03; fl = d_floor(y1); fy = y1 - fl; uy = fy * fy * (3.0 - 2.0 * fy);
        int32_t k1 = (int32_t)fl - bOff1;
        sum += 0.25 * (cB1[k1] + (cB1[k1 + 1] - cB1[k1]) * uy);
        if (sum + 0.1875 < th9375 - 1e-9) continue;
        if (sum < th9375 + 1e-9) {
          double y2 = y1 * 2.03;
          sum += 0.125 * sample_x_oct(bx2Hx0, bx2Hx1, bx2Ux, bx2Hs, y2);
          if (sum + 0.0625 < th9375 - 1e-9) continue;
          if (sum < th9375 + 1e-9) {
            sum += 0.0625 * sample_x_oct(bx3Hx0, bx3Hx1, bx3Ux, bx3Hs, y2 * 2.03);
            if (sum * INV_NORM4 < bTh) continue;
          }
        }
      }
    }
    int32_t lv;
    if (maxLv >= 5 || maxLv == 1) {
      lv = maxLv;
    } else {
      double gTh = (maxLv == 4) ? 0.56 : 0.52;
      int32_t hiLv = maxLv, loLv = maxLv - 1;
      if (!hasC) {
        double xg = s * 5.5 - life * 2.0;
        int32_t sg = seed + 7;
        fill_col_cached(&cc[5], cC0, 0, 17, xg, sg);
        fill_col_cached(&cc[6], cC1, 0, 31, xg * 2.03, sg + 17);
        double xg2 = xg * 4.1209, fl2 = d_floor(xg2), fx2 = xg2 - fl2;
        gx2Ux = fx2 * fx2 * (3.0 - 2.0 * fx2);
        gx2Hx0 = (uint32_t)(int32_t)fl2 * 374761393u; gx2Hx1 = gx2Hx0 + 374761393u;
        gx2Hs = (uint32_t)(sg + 34) * 982451653u;
        double xg3 = xg * 8.365427, fl3 = d_floor(xg3), fx3 = xg3 - fl3;
        gx3Ux = fx3 * fx3 * (3.0 - 2.0 * fx3);
        gx3Hx0 = (uint32_t)(int32_t)fl3 * 374761393u; gx3Hx1 = gx3Hx0 + 374761393u;
        gx3Hs = (uint32_t)(sg + 51) * 982451653u;
        hasC = 1;
      }
      double y0 = v * 14.0, fl = d_floor(y0), fy = y0 - fl, uy = fy * fy * (3.0 - 2.0 * fy);
      int32_t iy = (int32_t)fl;
      double sum = 0.5 * (cC0[iy] + (cC0[iy + 1] - cC0[iy]) * uy);
      double th9375 = gTh * 0.9375;
      if (sum > th9375 + 1e-9) lv = hiLv;
      else if (sum + 0.4375 <= th9375 - 1e-9) lv = loLv;
      else {
        double y1 = y0 * 2.03; fl = d_floor(y1); fy = y1 - fl; uy = fy * fy * (3.0 - 2.0 * fy); iy = (int32_t)fl;
        sum += 0.25 * (cC1[iy] + (cC1[iy + 1] - cC1[iy]) * uy);
        if (sum > th9375 + 1e-9) lv = hiLv;
        else if (sum + 0.1875 <= th9375 - 1e-9) lv = loLv;
        else {
          double y2 = y1 * 2.03;
          sum += 0.125 * sample_x_oct(gx2Hx0, gx2Hx1, gx2Ux, gx2Hs, y2);
          if (sum > th9375 + 1e-9) lv = hiLv;
          else if (sum + 0.0625 <= th9375 - 1e-9) lv = loLv;
          else {
            sum += 0.0625 * sample_x_oct(gx3Hx0, gx3Hx1, gx3Ux, gx3Hs, y2 * 2.03);
            lv = (sum * INV_NORM4 > gTh) ? hiLv : loLv;
          }
        }
      }
    }
    ribbon_write_px(rc, idx, yi, curLv, lv);
  }
}

static NOINLINE void ribbon_col_flame(RibbonColCtx *rc) {
  double cA0[9], cA1[17], cA2[31], cA3[61];
  double cB0[7], cB1[12], cB2[21], cB3[40];
  double cC0[10], cC1[18], cC2[34];
  int32_t hasA = 0, hasA2 = 0, hasA3 = 0, hasB = 0, hasC = 0;
  uint32_t gx3Hx0 = 0, gx3Hx1 = 0, gx3Hs = 0; double gx3Ux = 0.0;

  const double s = rc->s, rel = rc->rel, life = rc->life, erode = rc->erode;
  const int32_t seed = rc->seed, vs = rc->vs, w = rc->w, wm1 = rc->wm1, hm1 = rc->hm1;
  const double ix0 = rc->ix0, iy0 = rc->iy0, dx = rc->dx, dy = rc->dy;
  const double tailOff = erode * 0.72 + (1.0 - rel) * 0.18;
  ColCache *cc = rc->cc;

  for (int32_t k = 0; k <= vs; k++) {
    double v = (double)k / (double)vs;
    int32_t xi = js_round_i32(ix0 + dx * v);
    int32_t yi = js_round_i32(iy0 + dy * v);
    if (xi < 1 || yi < 1 || xi >= wm1 || yi >= hm1) continue;
    int32_t idx = yi * w + xi;
    uint8_t curLv = rc->level[idx];
    int32_t needLv = rc->back ? (curLv >= 1 ? (int32_t)curLv + 2 : 1) : ((int32_t)curLv + 1);
    if (needLv > MAX_LEVEL || (needLv == 6 && rel <= 0.25)) continue;

    double minHeat = FLAME_MIN_HEAT[needLv];
    double baseTail = (1.0 - d_abs(v - 0.68) * 1.85) - tailOff;
    if (baseTail + 0.742 < minHeat - 1e-9) continue;

    if (!hasB) {
      double xw = s * 8.0 - life * 5.2;
      fill_col_cached(&cc[0], cB0, 0, 7, xw, seed);
      fill_col_cached(&cc[1], cB1, 0, 12, xw * 2.03, seed + 17);
      fill_col_cached(&cc[2], cB2, 0, 21, xw * 4.1209, seed + 34);
      fill_col_cached(&cc[3], cB3, 0, 40, xw * 8.365427, seed + 51);
      hasB = 1;
    }
    double warp = (sample_col4_1d(cB0, 0, cB1, 0, cB2, 0, cB3, 0, v * 4.5) - 0.5) * 0.36;

    double ny = (v + warp) * 5.0;
    double n;
    int32_t fastTopLv = 0;
    if (ny >= -1.0 && ny < 6.0) {
      double xn = s * 11.0 - life * 6.5;
      int32_t sn = seed + 11;
      if (!hasA) {
        fill_col_cached(&cc[4], cA0, -1, 9, xn, sn);
        fill_col_cached(&cc[5], cA1, -3, 17, xn * 2.03, sn + 17);
        hasA = 1;
      }
      const double inv105 = 1.0 / 1.05;
      const double reqN = ((minHeat - 0.175 - baseTail) * inv105 + 0.46) * 0.9375 - 1e-7;
      const double topThresh = rel > 0.25 ? 0.88 : 0.68;
      const double topN = ((topThresh + 0.175 - baseTail) * inv105 + 0.46) * 0.9375 + 1e-7;
      double fl = d_floor(ny), fy = ny - fl, uy = fy * fy * (3.0 - 2.0 * fy);
      int32_t ki = (int32_t)fl + 1;
      double nSum = 0.5 * (cA0[ki] + (cA0[ki + 1] - cA0[ki]) * uy);
      if (nSum + 0.4375 < reqN) continue;
      if (nSum > topN) {
        fastTopLv = rel > 0.25 ? 6 : 5;
        n = 0.0;
      } else {
        double ny1 = ny * 2.03;
        fl = d_floor(ny1); fy = ny1 - fl; uy = fy * fy * (3.0 - 2.0 * fy);
        ki = (int32_t)fl + 3;
        nSum += 0.25 * (cA1[ki] + (cA1[ki + 1] - cA1[ki]) * uy);
        if (nSum + 0.1875 < reqN) continue;
        if (nSum > topN) {
          fastTopLv = rel > 0.25 ? 6 : 5;
          n = 0.0;
        } else {
          if (!hasA2) {
            fill_col_cached(&cc[6], cA2, -5, 31, xn * 4.1209, sn + 34);
            hasA2 = 1;
          }
          double ny2 = ny1 * 2.03;
          fl = d_floor(ny2); fy = ny2 - fl; uy = fy * fy * (3.0 - 2.0 * fy);
          ki = (int32_t)fl + 5;
          nSum += 0.125 * (cA2[ki] + (cA2[ki + 1] - cA2[ki]) * uy);
          if (nSum + 0.0625 < reqN) continue;
          if (nSum > topN) {
            fastTopLv = rel > 0.25 ? 6 : 5;
            n = 0.0;
          } else {
            if (!hasA3) {
              fill_col_cached(&cc[7], cA3, -9, 61, xn * 8.365427, sn + 51);
              hasA3 = 1;
            }
            double ny3 = ny2 * 2.03;
            fl = d_floor(ny3); fy = ny3 - fl; uy = fy * fy * (3.0 - 2.0 * fy);
            ki = (int32_t)fl + 9;
            nSum += 0.0625 * (cA3[ki] + (cA3[ki + 1] - cA3[ki]) * uy);
            n = nSum * INV_NORM4;
          }
        }
      }
    } else {
      n = fbm2_exact(s * 11.0 - life * 6.5, ny, seed + 11, 4);
    }

    int32_t lv;
    if (fastTopLv) {
      lv = fastTopLv;
    } else {
    double midHeat = baseTail + (n - 0.46) * 1.05;
    if (midHeat + 0.175 < minHeat - 1e-9) continue;
    if (midHeat - 0.175 > 0.88 && rel > 0.25) lv = 6;
    else if (midHeat - 0.175 > 0.68 && rel <= 0.25) lv = 5;
    else {
      if (!hasC) {
        double xc = s * 22.0 - life * 8.0;
        int32_t sc = seed + 29;
        fill_col_cached(&cc[8], cC0, 0, 10, xc, sc);
        fill_col_cached(&cc[9], cC1, 0, 18, xc * 2.03, sc + 17);
        fill_col_cached(&cc[10], cC2, 0, 34, xc * 4.1209, sc + 34);
        double xc3 = xc * 8.365427, fl3 = d_floor(xc3), fx3 = xc3 - fl3;
        gx3Ux = fx3 * fx3 * (3.0 - 2.0 * fx3);
        gx3Hx0 = (uint32_t)(int32_t)fl3 * 374761393u; gx3Hx1 = gx3Hx0 + 374761393u;
        gx3Hs = (uint32_t)(sc + 51) * 982451653u;
        hasC = 1;
      }
      double cy_v = v * 7.5;
      double cSum3 = sample_col3_1d(cC0, 0, cC1, 0, cC2, 0, cy_v);
      int32_t lvHi = classify_flame(midHeat + ((cSum3 + 0.0625) * INV_NORM4 - 0.5) * 0.35 + 1e-9, rel);
      if (lvHi < needLv) continue;
      int32_t lvLo = classify_flame(midHeat + (cSum3 * INV_NORM4 - 0.5) * 0.35 - 1e-9, rel);
      if (lvLo == lvHi) lv = lvLo;
      else {
        double curl = (cSum3 + 0.0625 * sample_x_oct(gx3Hx0, gx3Hx1, gx3Ux, gx3Hs, cy_v * 8.365427)) * INV_NORM4;
        lv = classify_flame(midHeat + (curl - 0.5) * 0.35, rel);
      }
    }
    }
    ribbon_write_px(rc, idx, yi, curLv, lv);
  }
}

static NOINLINE void ribbon_col_ink(RibbonColCtx *rc) {
  double cA0[19], cA1[35];
  int32_t hasA = 0, hasIbWarp = 0;
  double ibWarp = 0.0;
  uint32_t gx2Hx0 = 0, gx2Hx1 = 0, gx2Hs = 0; double gx2Ux = 0.0;
  uint32_t gx3Hx0 = 0, gx3Hx1 = 0, gx3Hs = 0; double gx3Ux = 0.0;

  const double s = rc->s, rel = rc->rel, life = rc->life, erode = rc->erode;
  const int32_t seed = rc->seed, vs = rc->vs, w = rc->w, wm1 = rc->wm1, hm1 = rc->hm1;
  const double ix0 = rc->ix0, iy0 = rc->iy0, dx = rc->dx, dy = rc->dy;
  const double inkSub = erode * 0.62 + (1.0 - rel) * 0.22;
  const int32_t canEdge6 = (rel > 0.35 && erode < 0.45);
  ColCache *cc = rc->cc;

  for (int32_t k = 0; k <= vs; k++) {
    double v = (double)k / (double)vs;
    int32_t xi = js_round_i32(ix0 + dx * v);
    int32_t yi = js_round_i32(iy0 + dy * v);
    if (xi < 1 || yi < 1 || xi >= wm1 || yi >= hm1) continue;
    int32_t idx = yi * w + xi;
    uint8_t curLv = rc->level[idx];
    int32_t needLv = rc->back ? (curLv >= 1 ? (int32_t)curLv + 2 : 1) : ((int32_t)curLv + 1);
    if (needLv > MAX_LEVEL) continue;

    int32_t isEdge6 = (v > 0.90 && canEdge6);
    int32_t maxLv = isEdge6 ? 6 : (v > 0.78 ? 5 : 3);
    if (maxLv < needLv) continue;

    if (!hasIbWarp) {
      ibWarp = (fbm2_exact(s * 4.5, 1.3, seed, 4) - 0.5) * 0.18;
      hasIbWarp = 1;
    }
    double bristle = vfx_sin((v + ibWarp) * PI * 6.5) * 0.5 + 0.5;
    double baseInk = bristle * 0.52 - inkSub;
    double minInk = isEdge6 ? 0.34 : (needLv >= 4 ? 0.55 : (needLv == 3 ? (v > 0.78 ? 0.55 : 0.70) : (needLv == 2 ? 0.52 : 0.34)));
    if (baseInk + 0.58 < minInk - 1e-9) continue;
    if (v < 0.18 && hash2_d((int32_t)d_floor(s * 48.0), (int32_t)d_floor(v * 20.0), seed) < 0.42) continue;

    int32_t lv;
    if (isEdge6 && baseInk >= 0.34) {
      lv = 6;
    } else {
      if (!hasA) {
        double xs = s * 3.2 - life * 1.4;
        int32_t ss = seed + 5;
        fill_col_cached(&cc[0], cA0, 0, 19, xs, ss);
        fill_col_cached(&cc[1], cA1, 0, 35, xs * 2.03, ss + 17);
        double xs2 = xs * 4.1209, fl2 = d_floor(xs2), fx2 = xs2 - fl2;
        gx2Ux = fx2 * fx2 * (3.0 - 2.0 * fx2);
        gx2Hx0 = (uint32_t)(int32_t)fl2 * 374761393u; gx2Hx1 = gx2Hx0 + 374761393u;
        gx2Hs = (uint32_t)(ss + 34) * 982451653u;
        double xs3 = xs * 8.365427, fl3 = d_floor(xs3), fx3 = xs3 - fl3;
        gx3Ux = fx3 * fx3 * (3.0 - 2.0 * fx3);
        gx3Hx0 = (uint32_t)(int32_t)fl3 * 374761393u; gx3Hx1 = gx3Hx0 + 374761393u;
        gx3Hs = (uint32_t)(ss + 51) * 982451653u;
        hasA = 1;
      }
      double y0 = v * 16.0, fl = d_floor(y0), fy = y0 - fl, uy = fy * fy * (3.0 - 2.0 * fy);
      int32_t iy = (int32_t)fl;
      double sum = 0.5 * (cA0[iy] + (cA0[iy + 1] - cA0[iy]) * uy);
      int32_t hi1 = classify_ink(baseInk + ((sum + 0.4375) * INV_NORM4) * 0.58 + 1e-9, v, rel, erode);
      if (hi1 < needLv) continue;
      int32_t lo1 = classify_ink(baseInk + (sum * INV_NORM4) * 0.58 - 1e-9, v, rel, erode);
      if (lo1 == hi1) lv = lo1;
      else {
        double y1 = y0 * 2.03; fl = d_floor(y1); fy = y1 - fl; uy = fy * fy * (3.0 - 2.0 * fy); iy = (int32_t)fl;
        sum += 0.25 * (cA1[iy] + (cA1[iy + 1] - cA1[iy]) * uy);
        int32_t hi2 = classify_ink(baseInk + ((sum + 0.1875) * INV_NORM4) * 0.58 + 1e-9, v, rel, erode);
        if (hi2 < needLv) continue;
        int32_t lo2 = classify_ink(baseInk + (sum * INV_NORM4) * 0.58 - 1e-9, v, rel, erode);
        if (lo2 == hi2) lv = lo2;
        else {
          double y2 = y1 * 2.03;
          sum += 0.125 * sample_x_oct(gx2Hx0, gx2Hx1, gx2Ux, gx2Hs, y2);
          int32_t hi3 = classify_ink(baseInk + ((sum + 0.0625) * INV_NORM4) * 0.58 + 1e-9, v, rel, erode);
          if (hi3 < needLv) continue;
          int32_t lo3 = classify_ink(baseInk + (sum * INV_NORM4) * 0.58 - 1e-9, v, rel, erode);
          if (lo3 == hi3) lv = lo3;
          else {
            sum += 0.0625 * sample_x_oct(gx3Hx0, gx3Hx1, gx3Ux, gx3Hs, y2 * 2.03);
            lv = classify_ink(baseInk + (sum * INV_NORM4) * 0.58, v, rel, erode);
          }
        }
      }
    }
    ribbon_write_px(rc, idx, yi, curLv, lv);
  }
}

static NOINLINE void ribbon_col_arc(RibbonColCtx *rc) {
  const double s = rc->s, rel = rc->rel, life = rc->life, erode = rc->erode;
  const int32_t seed = rc->seed, vs = rc->vs, w = rc->w, wm1 = rc->wm1, hm1 = rc->hm1;
  int32_t alTSnap = (int32_t)d_floor(life * 10.0);
  if (erode > 0.05 && hash2_d((int32_t)d_floor(s * 14.0), alTSnap, seed + 3) < erode * 0.85) return;
  double s18 = s * 18.0;
  int32_t seg = (int32_t)d_floor(s18);
  double f = s18 - (double)seg;
  double z0 = hash2_d(seg, alTSnap, seed) * 0.68 + 0.18;
  double z1 = hash2_d(seg + 1, alTSnap, seed) * 0.68 + 0.18;
  double alSpine1 = z0 + (z1 - z0) * f;
  double z2a = hash2_d(seg, alTSnap + 9, seed + 17) * 0.76 + 0.12;
  double z2b = hash2_d(seg + 1, alTSnap + 9, seed + 17) * 0.76 + 0.12;
  double alSpine2 = z2a + (z2b - z2a) * f;

  const double ix0 = rc->ix0, iy0 = rc->iy0, dx = rc->dx, dy = rc->dy;
  for (int32_t k = 0; k <= vs; k++) {
    double v = (double)k / (double)vs;
    int32_t xi = js_round_i32(ix0 + dx * v);
    int32_t yi = js_round_i32(iy0 + dy * v);
    if (xi < 1 || yi < 1 || xi >= wm1 || yi >= hm1) continue;
    int32_t idx = yi * w + xi;
    uint8_t curLv = rc->level[idx];
    int32_t needLv = rc->back ? (curLv >= 1 ? (int32_t)curLv + 2 : 1) : ((int32_t)curLv + 1);
    if (needLv > MAX_LEVEL) continue;

    double d1 = d_abs(v - alSpine1);
    double d2 = d_abs(v - alSpine2);
    int32_t lv = 0;
    if (d1 < 0.065) lv = 6;
    else if (d1 < 0.14 || d2 < 0.055) lv = 5;
    else if (d1 < 0.22 || d2 < 0.11) lv = 3;
    else if (needLv <= 5 && (d1 < 0.42 || rel > 0.75)) {
      double fork = fbm2_exact(s * 34.0, v * 10.0 + (double)alTSnap * 1.7, seed + 23, 4);
      if (fork > 0.76) lv = fork > 0.83 ? 5 : 2;
    }
    ribbon_write_px(rc, idx, yi, curLv, lv);
  }
}

static NOINLINE void ribbon_col_shard(RibbonColCtx *rc) {
  const double s = rc->s, rel = rc->rel, erode = rc->erode;
  const int32_t seed = rc->seed, vs = rc->vs, w = rc->w, wm1 = rc->wm1, hm1 = rc->hm1;
  double pos = s * 15.0 + fbm2_exact(s * 3.5, 0.5, seed, 4) * 1.6;
  double seg_d = d_floor(pos);
  double seLocal = pos - seg_d;
  double seH = hash2_d((int32_t)seg_d, 7, seed);
  if (seH < erode * 1.15 - rel * 0.18) return;

  double apex = 0.35 + seH * 0.35;
  double slope = seLocal < apex ? seLocal / apex : (1.0 - seLocal) / d_max(0.01, 1.0 - apex);
  double toothDepth = 0.28 + slope * (0.52 + seH * 0.24);
  int32_t leadingFace = seLocal >= apex;
  int32_t nearApex = d_abs(seLocal - apex) < 0.06;

  const double ix0 = rc->ix0, iy0 = rc->iy0, dx = rc->dx, dy = rc->dy;
  for (int32_t k = 0; k <= vs; k++) {
    double v = (double)k / (double)vs;
    double distFromOuter = 1.0 - v;
    if (distFromOuter > toothDepth) continue;
    int32_t xi = js_round_i32(ix0 + dx * v);
    int32_t yi = js_round_i32(iy0 + dy * v);
    if (xi < 1 || yi < 1 || xi >= wm1 || yi >= hm1) continue;
    int32_t idx = yi * w + xi;
    uint8_t curLv = rc->level[idx];
    int32_t needLv = rc->back ? (curLv >= 1 ? (int32_t)curLv + 2 : 1) : ((int32_t)curLv + 1);
    if (needLv > MAX_LEVEL) continue;

    int32_t lv;
    if (distFromOuter < 0.08 || nearApex) lv = 6;
    else if (distFromOuter > toothDepth - 0.12) lv = 1;
    else lv = leadingFace ? (distFromOuter < 0.35 ? 5 : 4) : (distFromOuter < 0.32 ? 3 : 2);
    ribbon_write_px(rc, idx, yi, curLv, lv);
  }
}

/* Scratch-backed column cache array (11 ColCaches = ~11.5 KB, passed via scratchF64 so zero stack bloat!) */
EXPORT void wasm_rasterize_ribbon(
  uint8_t *level, uint8_t *tint, uint8_t *zoneArr,
  float *flowX, float *flowY, float *ucoord,
  int32_t w, int32_t h, uint8_t activeTint,
  int32_t texId,
  const double *curveF64, const float *curveF32,
  int32_t outerSamples, int32_t hasInner, int32_t innerSamples,
  int32_t flip, int32_t zEnabled, int32_t zBackFirst,
  double tail, double head, double thin, double life, double erode, int32_t seed,
  double *outStats,
  void *colCacheScratch
) {
  double span = head - tail;
  if (span < 0.004) {
    outStats[0] = 0.0; outStats[1] = (double)h; outStats[2] = -1.0; outStats[3] = (double)h; outStats[4] = -1.0;
    return;
  }

  ArcCurveC outer;
  outer.x0 = curveF64[0]; outer.y0 = curveF64[1];
  outer.x1 = curveF64[2]; outer.y1 = curveF64[3];
  outer.x2 = curveF64[4]; outer.y2 = curveF64[5];
  outer.x3 = curveF64[6]; outer.y3 = curveF64[7];
  outer.dx01 = outer.x1 - outer.x0; outer.dy01 = outer.y1 - outer.y0;
  outer.dx12 = outer.x2 - outer.x1; outer.dy12 = outer.y2 - outer.y1;
  outer.dx23 = outer.x3 - outer.x2; outer.dy23 = outer.y3 - outer.y2;
  outer.length = curveF64[8];
  outer.samples = outerSamples;
  outer.lastLo = 1;
  outer.ts = curveF32;
  outer.ls = curveF32 + (outerSamples + 1);

  ArcCurveC inner;
  if (hasInner) {
    inner.x0 = curveF64[9];  inner.y0 = curveF64[10];
    inner.x1 = curveF64[11]; inner.y1 = curveF64[12];
    inner.x2 = curveF64[13]; inner.y2 = curveF64[14];
    inner.x3 = curveF64[15]; inner.y3 = curveF64[16];
    inner.dx01 = inner.x1 - inner.x0; inner.dy01 = inner.y1 - inner.y0;
    inner.dx12 = inner.x2 - inner.x1; inner.dy12 = inner.y2 - inner.y1;
    inner.dx23 = inner.x3 - inner.x2; inner.dy23 = inner.y3 - inner.y2;
    inner.length = curveF64[17];
    inner.samples = innerSamples;
    inner.lastLo = 1;
    const float *inBase = curveF32 + 2 * (outerSamples + 1);
    inner.ts = inBase;
    inner.ls = inBase + (innerSamples + 1);
  }

  const double wPeak = curveF64[18];
  const double peakAt = d_clamp(curveF64[19], 0.08, 0.92);
  const double wStart = d_clamp01(curveF64[20]);
  const double wEnd = d_clamp01(curveF64[21]);
  const double bias = d_clamp01(curveF64[22]);
  const double zAt = curveF64[23];
  const double sign = flip ? -1.0 : 1.0;

  const double ds = 1.0 / d_max(24.0, outer.length * 3.0);
  const int32_t seed5 = seed + 5;
  const double headEnd = head + 1e-6;
  const double life25 = life * 2.5;

  double maxCross = 0.0;
  ColCache *cc = (ColCache *)colCacheScratch;
  for (int32_t ci = 0; ci < 11; ci++) cc[ci].valid = 0;

  RibbonColCtx rc;
  rc.level = level; rc.tint = tint; rc.zoneArr = zoneArr;
  rc.flowX = flowX; rc.flowY = flowY; rc.ucoord = ucoord;
  rc.w = w; rc.wm1 = w - 1; rc.hm1 = h - 1;
  rc.activeTint = activeTint;
  rc.life = life; rc.erode = erode; rc.seed = seed;
  rc.fMinY = h; rc.fMaxY = -1;
  rc.uMinY = h; rc.uMaxY = -1;
  rc.cc = cc;

  for (double s = tail; s <= headEnd; s += ds) {
    double rel = d_clamp01((s - tail) / span);
    double tipTaper = vfx_pow_pos(vfx_sin(d_min(1.0, rel * 1.02) * PI), 0.42);
    double tailPinch = rel < 0.22 ? d_lerp(0.15, 1.0, rel / 0.22) : 1.0;
    double headSharp = rel > 0.88 ? d_lerp(1.0, 0.22, (rel - 0.88) / 0.12) : 1.0;
    double wob = 0.86 + 0.28 * fbm2_exact(s * 12.0, life25, seed5, 4);
    double localThin = thin * d_clamp(tipTaper * 0.45 + tailPinch * headSharp * 0.65, 0.08, 1.15) * wob;

    double oox, ooy, etx, ety;
    arc_at_into(&outer, s, &oox, &ooy, &etx, &ety);
    double envK = ribbon_envelope(s, peakAt, wStart, wEnd) * localThin;

    double eox, eoy, ix0, iy0;
    if (hasInner) {
      double iix, iiy, itx, ity;
      arc_at_into(&inner, s, &iix, &iiy, &itx, &ity);
      eox = oox; eoy = ooy;
      ix0 = d_lerp(oox, iix, envK);
      iy0 = d_lerp(ooy, iiy, envK);
    } else {
      double nx = -ety * sign, ny = etx * sign;
      double W = wPeak * envK;
      eox = oox + nx * W * bias;
      eoy = ooy + ny * W * bias;
      ix0 = oox - nx * W * (1.0 - bias);
      iy0 = ooy - ny * W * (1.0 - bias);
    }

    double dx = eox - ix0, dy = eoy - iy0;
    double cross = d_sqrt(dx * dx + dy * dy);
    if (cross < 0.4) continue;
    if (cross > maxCross) maxCross = cross;
    int32_t vs = (int32_t)d_ceil(cross * 2.4);
    if (vs < 3) vs = 3;

    rc.back = zEnabled && (zBackFirst ? (s < zAt) : (s > zAt));
    rc.zn = rc.back ? 1 : 0;
    rc.hasFlow = (etx != 0.0 || ety != 0.0);
    rc.hasU = (s >= 0.0);
    rc.fEtx = (float)etx; rc.fEty = (float)ety; rc.fS = (float)s;
    rc.s = s; rc.rel = rel;
    rc.ix0 = ix0; rc.iy0 = iy0; rc.dx = dx; rc.dy = dy; rc.vs = vs;

    switch (texId) {
      case 1: ribbon_col_crescent(&rc); break;
      case 2: ribbon_col_flame(&rc); break;
      case 3: ribbon_col_ink(&rc); break;
      case 4: ribbon_col_arc(&rc); break;
      case 5: ribbon_col_shard(&rc); break;
    }
  }

  outStats[0] = maxCross;
  outStats[1] = (double)rc.fMinY;
  outStats[2] = (double)rc.fMaxY;
  outStats[3] = (double)rc.uMinY;
  outStats[4] = (double)rc.uMaxY;
}
