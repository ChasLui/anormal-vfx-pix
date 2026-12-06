#include <stdint.h>
#include <stddef.h>
#include <wasm_simd128.h>

extern unsigned char __heap_base;

#define EXPORT __attribute__((visibility("default")))
#define NOINLINE __attribute__((noinline))
#define MOD_ADLER 65521u

/* Freestanding memory helpers required under -nostdlib */
void *memset(void *dst, int val, size_t n) {
  uint8_t *p = (uint8_t *)dst;
  uint8_t b = (uint8_t)val;
  if (n >= 16) {
    v128_t vb = wasm_i8x16_splat((int8_t)b);
    while (n >= 16) {
      wasm_v128_store(p, vb);
      p += 16;
      n -= 16;
    }
  }
  while (n--) *p++ = b;
  return dst;
}

void *memcpy(void *restrict dst, const void *restrict src, size_t n) {
  uint8_t *d = (uint8_t *)dst;
  const uint8_t *s = (const uint8_t *)src;
  while (n >= 16) {
    wasm_v128_store(d, wasm_v128_load(s));
    d += 16;
    s += 16;
    n -= 16;
  }
  while (n--) *d++ = *s++;
  return dst;
}

EXPORT uint32_t wasm_heap_base(void) {
  uintptr_t base = (uintptr_t)&__heap_base;
  return (uint32_t)((base + 15u) & ~15u);
}

/* ============================================================================
 * 1. Slice-by-8 CRC32 (IEEE 802.3 / PNG)
 * ========================================================================== */
static uint32_t g_crc_tables[8][256];
static int g_crc_ready = 0;

static NOINLINE void init_crc_tables(void) {
  if (g_crc_ready) return;
  for (uint32_t i = 0; i < 256; i++) {
    uint32_t c = i;
    for (int k = 0; k < 8; k++) {
      c = (c & 1u) ? (0xEDB88320u ^ (c >> 1)) : (c >> 1);
    }
    g_crc_tables[0][i] = c;
  }
  for (uint32_t i = 0; i < 256; i++) {
    uint32_t c = g_crc_tables[0][i];
    for (int t = 1; t < 8; t++) {
      c = g_crc_tables[0][c & 0xFFu] ^ (c >> 8);
      g_crc_tables[t][i] = c;
    }
  }
  g_crc_ready = 1;
}

EXPORT uint32_t wasm_crc32(const uint8_t *buf, uint32_t len) {
  if (!g_crc_ready) init_crc_tables();
  uint32_t c = 0xFFFFFFFFu;
  uint32_t i = 0;
  while (i + 8 <= len) {
    uint32_t lo = (uint32_t)buf[i] | ((uint32_t)buf[i + 1] << 8)
                | ((uint32_t)buf[i + 2] << 16) | ((uint32_t)buf[i + 3] << 24);
    uint32_t hi = (uint32_t)buf[i + 4] | ((uint32_t)buf[i + 5] << 8)
                | ((uint32_t)buf[i + 6] << 16) | ((uint32_t)buf[i + 7] << 24);
    c ^= lo;
    c = g_crc_tables[7][c & 0xFFu]
      ^ g_crc_tables[6][(c >> 8) & 0xFFu]
      ^ g_crc_tables[5][(c >> 16) & 0xFFu]
      ^ g_crc_tables[4][(c >> 24) & 0xFFu]
      ^ g_crc_tables[3][hi & 0xFFu]
      ^ g_crc_tables[2][(hi >> 8) & 0xFFu]
      ^ g_crc_tables[1][(hi >> 16) & 0xFFu]
      ^ g_crc_tables[0][(hi >> 24) & 0xFFu];
    i += 8;
  }
  while (i < len) {
    c = g_crc_tables[0][(c ^ buf[i]) & 0xFFu] ^ (c >> 8);
    i++;
  }
  return c ^ 0xFFFFFFFFu;
}

/* ============================================================================
 * 2. SIMD128 Adler32 + O(1) Zero-Run & Row-Repeat Algebra
 * ========================================================================== */
static NOINLINE uint32_t adler32_update_simd(uint32_t adler, const uint8_t *buf, uint32_t len) {
  uint32_t s1 = adler & 0xFFFFu;
  uint32_t s2 = (adler >> 16) & 0xFFFFu;
  const v128_t v_ones = wasm_i16x8_splat(1);
  const v128_t v_wlo = wasm_i16x8_const(16, 15, 14, 13, 12, 11, 10, 9);
  const v128_t v_whi = wasm_i16x8_const(8, 7, 6, 5, 4, 3, 2, 1);

  while (len >= 16) {
    uint32_t blocks = len >> 4;
    if (blocks > 256) blocks = 256;
    uint32_t nbytes = blocks << 4;
    v128_t v_s1_run = wasm_i32x4_splat(0);
    v128_t v_sum = wasm_i32x4_splat(0);
    v128_t v_wsum = wasm_i32x4_splat(0);

    for (uint32_t b = 0; b < blocks; b++) {
      v128_t data = wasm_v128_load(buf + (b << 4));
      v128_t lo = wasm_u16x8_extend_low_u8x16(data);
      v128_t hi = wasm_u16x8_extend_high_u8x16(data);
      v_s1_run = wasm_i32x4_add(v_s1_run, v_sum);
      v_wsum = wasm_i32x4_add(v_wsum, wasm_i32x4_dot_i16x8(lo, v_wlo));
      v_wsum = wasm_i32x4_add(v_wsum, wasm_i32x4_dot_i16x8(hi, v_whi));
      v_sum = wasm_i32x4_add(v_sum, wasm_i32x4_dot_i16x8(lo, v_ones));
      v_sum = wasm_i32x4_add(v_sum, wasm_i32x4_dot_i16x8(hi, v_ones));
    }

    uint32_t sum_bytes = (uint32_t)wasm_i32x4_extract_lane(v_sum, 0)
                       + (uint32_t)wasm_i32x4_extract_lane(v_sum, 1)
                       + (uint32_t)wasm_i32x4_extract_lane(v_sum, 2)
                       + (uint32_t)wasm_i32x4_extract_lane(v_sum, 3);
    uint32_t wsum_bytes = (uint32_t)wasm_i32x4_extract_lane(v_wsum, 0)
                        + (uint32_t)wasm_i32x4_extract_lane(v_wsum, 1)
                        + (uint32_t)wasm_i32x4_extract_lane(v_wsum, 2)
                        + (uint32_t)wasm_i32x4_extract_lane(v_wsum, 3);
    uint64_t s1_block_sum = (uint64_t)(uint32_t)wasm_i32x4_extract_lane(v_s1_run, 0)
                          + (uint64_t)(uint32_t)wasm_i32x4_extract_lane(v_s1_run, 1)
                          + (uint64_t)(uint32_t)wasm_i32x4_extract_lane(v_s1_run, 2)
                          + (uint64_t)(uint32_t)wasm_i32x4_extract_lane(v_s1_run, 3);

    uint64_t new_s2 = (uint64_t)s2 + (uint64_t)nbytes * (uint64_t)s1 + (s1_block_sum << 4) + (uint64_t)wsum_bytes;
    s1 = (s1 + sum_bytes) % MOD_ADLER;
    s2 = (uint32_t)(new_s2 % MOD_ADLER);
    buf += nbytes;
    len -= nbytes;
  }

  while (len > 0) {
    s1 += *buf++;
    if (s1 >= MOD_ADLER) s1 -= MOD_ADLER;
    s2 += s1;
    if (s2 >= MOD_ADLER) s2 -= MOD_ADLER;
    len--;
  }
  return (s2 << 16) | s1;
}

static inline uint32_t adler32_advance_zeros(uint32_t adler, uint32_t count) {
  uint32_t s1 = adler & 0xFFFFu;
  uint32_t s2 = (adler >> 16) & 0xFFFFu;
  uint64_t ns2 = (uint64_t)s2 + (uint64_t)count * (uint64_t)s1;
  return ((uint32_t)(ns2 % MOD_ADLER) << 16) | s1;
}

static inline uint32_t adler32_combine_row(uint32_t adler, uint32_t row_adler_zero, uint32_t row_len) {
  uint32_t s1 = adler & 0xFFFFu;
  uint32_t s2 = (adler >> 16) & 0xFFFFu;
  uint32_t r1 = row_adler_zero & 0xFFFFu;
  uint32_t r2 = (row_adler_zero >> 16) & 0xFFFFu;
  uint32_t ns1 = s1 + r1;
  if (ns1 >= MOD_ADLER) ns1 -= MOD_ADLER;
  uint64_t ns2 = (uint64_t)s2 + (uint64_t)row_len * (uint64_t)s1 + (uint64_t)r2;
  return ((uint32_t)(ns2 % MOD_ADLER) << 16) | ns1;
}

/* ============================================================================
 * 3. Deterministic Seamless 4-Channel Noise + Curl Flowmap (f64x2 Bit-Exact)
 * ========================================================================== */
static inline double hash2_f64(int32_t x, uint32_t hy) {
  uint32_t h = (uint32_t)x * 374761393u + hy;
  h = (h ^ (h >> 13)) * 1274126177u;
  h ^= h >> 16;
  return (double)h * (1.0 / 4294967296.0);
}

static NOINLINE void build_axis_lut(int32_t size, int32_t period, int32_t scale,
                                    int32_t *idx, double *weight, int32_t *spans_out, int *has_spans) {
  double dsize = (double)size;
  double dperiod = (double)period;
  double dscale = (double)scale;
  for (int32_t i = 0; i < size; i++) {
    double coord = (scale == 1)
      ? (((double)i / dsize) * dperiod)
      : ((((double)i / dsize) * dscale) * dperiod);
    double fl = __builtin_floor(coord);
    double f = coord - fl;
    int32_t ifl = (int32_t)fl;
    int32_t m = ifl % period;
    if (m < 0) m += period;
    idx[i] = m;
    weight[i] = (f * f) * (3.0 - 2.0 * f);
  }
  *has_spans = 0;
  if (scale == 1 && period <= size && spans_out) {
    int32_t cur = 0;
    int valid = 1;
    spans_out[0] = 0;
    for (int32_t i = 0; i < size; i++) {
      int32_t c = idx[i];
      if (c < cur) { valid = 0; break; }
      while (cur < c) {
        cur++;
        spans_out[cur] = i;
      }
    }
    if (valid) {
      while (cur < period) {
        cur++;
        spans_out[cur] = size;
      }
      *has_spans = 1;
    }
  }
}

/* Cached LUTs for common size <= 256 so repeated seeds pay zero LUT overhead */
static int32_t g_noise_lut_size = 0;
static double  g_nW4[256], g_nW6[256], g_nW8[256], g_nW16[256], g_nW32[256], g_nW64[256];
static double  g_gYW4[256], g_gYW8[256], g_gYW16[256], g_gYW6[256];
static double  g_px8[256], g_px16[256];
static int32_t g_nI4[256], g_nI6[256], g_nI8[256], g_nI16[256], g_nI32[256], g_nI64[256];
static int32_t g_gYI4[256], g_gYI8[256], g_gYI16[256], g_gYI6[256];
static int32_t g_sp4[8], g_sp6[8], g_sp8[12], g_sp16[20], g_sp32[36], g_sp64[68];
static int     g_hs4, g_hs6, g_hs8, g_hs16, g_hs32, g_hs64;

static int32_t g_curl_lut_size = 0;
static double  g_cW6[256], g_cW12[256], g_cW24[256];
static int32_t g_cI6[256], g_cI12[256], g_cI24[256];
static int32_t g_csp6[12], g_csp12[16], g_csp24[28];
static int     g_chs6, g_chs12, g_chs24;

static NOINLINE void build_h_interp_plane(double *plane, int32_t size, int32_t period, int32_t seed,
                                          const int32_t *ixArr, const double *uxArr,
                                          const int32_t *spans, int has_spans, double *rowVals) {
  uint32_t hs = (uint32_t)seed * 982451653u;
  if (has_spans) {
    for (int32_t gy = 0; gy < period; gy++) {
      uint32_t hy = (uint32_t)gy * 668265263u + hs;
      for (int32_t c = 0; c < period; c++) {
        rowVals[c] = hash2_f64(c, hy);
      }
      rowVals[period] = rowVals[0];
      double *dst = plane + (size_t)gy * (size_t)size;
      for (int32_t c = 0; c < period; c++) {
        int32_t x0 = spans[c];
        int32_t x1 = spans[c + 1];
        if (x0 >= x1) continue;
        double a = rowVals[c];
        double ba = rowVals[c + 1] - a;
        v128_t va = wasm_f64x2_splat(a);
        v128_t vba = wasm_f64x2_splat(ba);
        int32_t x = x0;
        for (; x + 4 <= x1; x += 4) {
          v128_t u0 = wasm_v128_load(uxArr + x);
          v128_t u1 = wasm_v128_load(uxArr + x + 2);
          wasm_v128_store(dst + x, wasm_f64x2_add(va, wasm_f64x2_mul(vba, u0)));
          wasm_v128_store(dst + x + 2, wasm_f64x2_add(va, wasm_f64x2_mul(vba, u1)));
        }
        for (; x + 2 <= x1; x += 2) {
          v128_t u0 = wasm_v128_load(uxArr + x);
          wasm_v128_store(dst + x, wasm_f64x2_add(va, wasm_f64x2_mul(vba, u0)));
        }
        for (; x < x1; x++) {
          dst[x] = a + ba * uxArr[x];
        }
      }
    }
  } else {
    for (int32_t gy = 0; gy < period; gy++) {
      uint32_t hy = (uint32_t)gy * 668265263u + hs;
      for (int32_t c = 0; c < period; c++) {
        rowVals[c] = hash2_f64(c, hy);
      }
      rowVals[period] = rowVals[0];
      double *dst = plane + (size_t)gy * (size_t)size;
      for (int32_t x = 0; x < size; x++) {
        int32_t ix = ixArr[x];
        double a = rowVals[ix];
        dst[x] = a + (rowVals[ix + 1] - a) * uxArr[x];
      }
    }
  }
  memcpy(plane + (size_t)period * (size_t)size, plane, (size_t)size * sizeof(double));
}

/* Precompute rowB - rowA into diffRow so vertical blend avoids recomputing sub per scanline */
static NOINLINE void compute_diff_row(double *diff, const double *ra, const double *rb, int32_t size) {
  int32_t x = 0;
  for (; x + 4 <= size; x += 4) {
    wasm_v128_store(diff + x, wasm_f64x2_sub(wasm_v128_load(rb + x), wasm_v128_load(ra + x)));
    wasm_v128_store(diff + x + 2, wasm_f64x2_sub(wasm_v128_load(rb + x + 2), wasm_v128_load(ra + x + 2)));
  }
  for (; x + 2 <= size; x += 2) {
    wasm_v128_store(diff + x, wasm_f64x2_sub(wasm_v128_load(rb + x), wasm_v128_load(ra + x)));
  }
  for (; x < size; x++) diff[x] = rb[x] - ra[x];
}

static NOINLINE void build_voronoi_sites(double *sx, double *sy, int32_t cells, int32_t seed) {
  int32_t span = cells + 2;
  uint32_t hsX = (uint32_t)(seed + 11) * 982451653u;
  uint32_t hsY = (uint32_t)(seed + 53) * 982451653u;
  for (int32_t cy = -1; cy <= cells; cy++) {
    int32_t wy = cy % cells;
    if (wy < 0) wy += cells;
    uint32_t hyBase = (uint32_t)wy * 668265263u;
    uint32_t hyX = hyBase + hsX;
    uint32_t hyY = hyBase + hsY;
    int32_t row = (cy + 1) * span;
    for (int32_t cx = -1; cx <= cells; cx++) {
      int32_t wx = cx % cells;
      if (wx < 0) wx += cells;
      double jx = hash2_f64(wx, hyX) * 0.78 + 0.11;
      double jy = hash2_f64(wx, hyY) * 0.78 + 0.11;
      sx[row + cx + 1] = (double)cx + jx;
      sy[row + cx + 1] = (double)cy + jy;
    }
  }
}

/* 3-op branchless sorting-network Voronoi step: d1' = min(d1, dSq), d2' = min(d2, max(d1, dSq)) */
#define VOR_STEP(dxSq, dySq, d1, d2) do { \
  v128_t _d = wasm_f64x2_add((dxSq), (dySq)); \
  v128_t _mx = wasm_f64x2_max((d1), _d); \
  (d1) = wasm_f64x2_min((d1), _d); \
  (d2) = wasm_f64x2_min((d2), _mx); \
} while (0)

/* Register-pinned strip Voronoi evaluator: pins dxSq[0..8] in 9 SIMD regs across chunkH <= 16 rows! */
static NOINLINE void eval_voronoi_strip_exact(double *bStrip, int32_t size, int32_t chunkH,
                                              const double *sx, const double *sy, int32_t cells,
                                              const double *pxArr, int32_t y0, double weight, int accumulate) {
  int32_t exactStep = size / cells;
  double dsize = (double)size;
  double dcells = (double)cells;
  double pyFirst = ((double)y0 / dsize) * dcells;
  int32_t iy = (int32_t)__builtin_floor(pyFirst);
  int32_t span = cells + 2;
  int32_t rowM = iy * span;
  int32_t row0 = (iy + 1) * span;
  int32_t rowP = (iy + 2) * span;

  double pys[16];
  for (int32_t r = 0; r < chunkH; r++) {
    pys[r] = ((double)(y0 + r) / dsize) * dcells;
  }

  const v128_t vZero = wasm_f64x2_splat(0.0);
  const v128_t vOne = wasm_f64x2_splat(1.0);
  const v128_t v2_2 = wasm_f64x2_splat(2.2);
  const v128_t vW = wasm_f64x2_splat(weight);

  double dyTbl[16][9];

  for (int32_t ix = 0; ix < cells; ix++) {
    int32_t cM = ix, c0 = ix + 1, cP = ix + 2;
    v128_t nx0 = wasm_f64x2_splat(sx[rowM + cM]);
    v128_t nx1 = wasm_f64x2_splat(sx[rowM + c0]);
    v128_t nx2 = wasm_f64x2_splat(sx[rowM + cP]);
    v128_t nx3 = wasm_f64x2_splat(sx[row0 + cM]);
    v128_t nx4 = wasm_f64x2_splat(sx[row0 + c0]);
    v128_t nx5 = wasm_f64x2_splat(sx[row0 + cP]);
    v128_t nx6 = wasm_f64x2_splat(sx[rowP + cM]);
    v128_t nx7 = wasm_f64x2_splat(sx[rowP + c0]);
    v128_t nx8 = wasm_f64x2_splat(sx[rowP + cP]);

    double sy0 = sy[rowM + cM], sy1 = sy[rowM + c0], sy2 = sy[rowM + cP];
    double sy3 = sy[row0 + cM], sy4 = sy[row0 + c0], sy5 = sy[row0 + cP];
    double sy6 = sy[rowP + cM], sy7 = sy[rowP + c0], sy8 = sy[rowP + cP];
    for (int32_t r = 0; r < chunkH; r++) {
      double py = pys[r];
      double t;
      t = sy0 - py; dyTbl[r][0] = t * t;
      t = sy1 - py; dyTbl[r][1] = t * t;
      t = sy2 - py; dyTbl[r][2] = t * t;
      t = sy3 - py; dyTbl[r][3] = t * t;
      t = sy4 - py; dyTbl[r][4] = t * t;
      t = sy5 - py; dyTbl[r][5] = t * t;
      t = sy6 - py; dyTbl[r][6] = t * t;
      t = sy7 - py; dyTbl[r][7] = t * t;
      t = sy8 - py; dyTbl[r][8] = t * t;
    }

    int32_t xStart = ix * exactStep;
    int32_t xEnd = xStart + exactStep;
    for (int32_t x = xStart; x + 2 <= xEnd; x += 2) {
      v128_t px = wasm_v128_load(pxArr + x);
      v128_t t;
      t = wasm_f64x2_sub(nx0, px); v128_t dxSq0 = wasm_f64x2_mul(t, t);
      t = wasm_f64x2_sub(nx1, px); v128_t dxSq1 = wasm_f64x2_mul(t, t);
      t = wasm_f64x2_sub(nx2, px); v128_t dxSq2 = wasm_f64x2_mul(t, t);
      t = wasm_f64x2_sub(nx3, px); v128_t dxSq3 = wasm_f64x2_mul(t, t);
      t = wasm_f64x2_sub(nx4, px); v128_t dxSq4 = wasm_f64x2_mul(t, t);
      t = wasm_f64x2_sub(nx5, px); v128_t dxSq5 = wasm_f64x2_mul(t, t);
      t = wasm_f64x2_sub(nx6, px); v128_t dxSq6 = wasm_f64x2_mul(t, t);
      t = wasm_f64x2_sub(nx7, px); v128_t dxSq7 = wasm_f64x2_mul(t, t);
      t = wasm_f64x2_sub(nx8, px); v128_t dxSq8 = wasm_f64x2_mul(t, t);

      double *dst = bStrip + x;
      for (int32_t r = 0; r < chunkH; r++, dst += size) {
        const double *dy = dyTbl[r];
        v128_t d1 = wasm_f64x2_add(dxSq0, wasm_f64x2_splat(dy[0]));
        v128_t q1 = wasm_f64x2_add(dxSq1, wasm_f64x2_splat(dy[1]));
        v128_t d2 = wasm_f64x2_max(d1, q1);
        d1 = wasm_f64x2_min(d1, q1);
        VOR_STEP(dxSq2, wasm_f64x2_splat(dy[2]), d1, d2);
        VOR_STEP(dxSq3, wasm_f64x2_splat(dy[3]), d1, d2);
        VOR_STEP(dxSq4, wasm_f64x2_splat(dy[4]), d1, d2);
        VOR_STEP(dxSq5, wasm_f64x2_splat(dy[5]), d1, d2);
        VOR_STEP(dxSq6, wasm_f64x2_splat(dy[6]), d1, d2);
        VOR_STEP(dxSq7, wasm_f64x2_splat(dy[7]), d1, d2);
        VOR_STEP(dxSq8, wasm_f64x2_splat(dy[8]), d1, d2);

        v128_t diff = wasm_f64x2_sub(wasm_f64x2_sqrt(d2), wasm_f64x2_sqrt(d1));
        v128_t v = wasm_f64x2_sub(vOne, wasm_f64x2_mul(diff, v2_2));
        v128_t ridge = wasm_f64x2_mul(wasm_f64x2_min(vOne, wasm_f64x2_max(vZero, v)), vW);
        if (accumulate) ridge = wasm_f64x2_add(wasm_v128_load(dst), ridge);
        wasm_v128_store(dst, ridge);
      }
    }
  }
}

static NOINLINE void eval_voronoi_row_scalar(double *outRow, int32_t size,
                                             const double *sx, const double *sy, int32_t cells,
                                             const double *pxArr, double py, double weight, int accumulate) {
  int32_t iy = (int32_t)__builtin_floor(py);
  int32_t span = cells + 2;
  for (int32_t x = 0; x < size; x++) {
    double px = pxArr[x];
    int32_t ix = (int32_t)__builtin_floor(px);
    double d1Sq = 1e18, d2Sq = 1e18;
    for (int32_t oy = 0; oy < 3; oy++) {
      int32_t ro = (iy + oy) * span;
      for (int32_t ox = 0; ox < 3; ox++) {
        double dx = sx[ro + ix + ox] - px;
        double dy = sy[ro + ix + ox] - py;
        double dSq = dx * dx + dy * dy;
        if (dSq < d1Sq) { d2Sq = d1Sq; d1Sq = dSq; }
        else if (dSq < d2Sq) { d2Sq = dSq; }
      }
    }
    double v = 1.0 - (__builtin_sqrt(d2Sq) - __builtin_sqrt(d1Sq)) * 2.2;
    double ridge = (v <= 0.0 ? 0.0 : (v >= 1.0 ? 1.0 : v)) * weight;
    outRow[x] = accumulate ? (outRow[x] + ridge) : ridge;
  }
}

EXPORT uint32_t wasm_noise_scratch_bytes(int32_t size) {
  if (size <= 0) return 0;
  /* 10 LUTs + 8 H-planes (162*size) + 8 diff rows (8*size) + 16 bStrip rows (16*size) + px + sites */
  size_t i32_cnt = (size_t)size * 10u + 512u;
  size_t f64_cnt = (size_t)size * (10u + 162u + 8u + 16u + 2u) + 1024u;
  return (uint32_t)(i32_cnt * 4u + f64_cnt * 8u + 256u);
}

static NOINLINE void build_noise_luts_large(int32_t size, double *fcur,
                                            double **xW4, double **xW6, double **xW8, double **xW16, double **xW32, double **xW64,
                                            double **gYW4, double **gYW8, double **gYW16, double **gYW6, double **px8, double **px16,
                                            int32_t **xI4, int32_t **xI6, int32_t **xI8, int32_t **xI16, int32_t **xI32, int32_t **xI64,
                                            int32_t **gYI4, int32_t **gYI8, int32_t **gYI16, int32_t **gYI6,
                                            int32_t **sp4, int32_t **sp6, int32_t **sp8, int32_t **sp16, int32_t **sp32, int32_t **sp64,
                                            int *hs4, int *hs6, int *hs8, int *hs16, int *hs32, int *hs64) {
  int hsd;
  *xW4 = fcur; fcur += size; *xW6 = fcur; fcur += size; *xW8 = fcur; fcur += size;
  *xW16 = fcur; fcur += size; *xW32 = fcur; fcur += size; *xW64 = fcur; fcur += size;
  *gYW4 = fcur; fcur += size; *gYW8 = fcur; fcur += size; *gYW16 = fcur; fcur += size; *gYW6 = fcur; fcur += size;
  *px8 = fcur; fcur += size; *px16 = fcur; fcur += size;
  int32_t *icur = (int32_t *)fcur;
  *xI4 = icur; icur += size; *xI6 = icur; icur += size; *xI8 = icur; icur += size;
  *xI16 = icur; icur += size; *xI32 = icur; icur += size; *xI64 = icur; icur += size;
  *gYI4 = icur; icur += size; *gYI8 = icur; icur += size; *gYI16 = icur; icur += size; *gYI6 = icur; icur += size;
  *sp4 = icur; icur += 8; *sp6 = icur; icur += 8; *sp8 = icur; icur += 12;
  *sp16 = icur; icur += 20; *sp32 = icur; icur += 36; *sp64 = icur; icur += 68;
  build_axis_lut(size, 4, 1, *xI4, *xW4, *sp4, hs4);
  build_axis_lut(size, 6, 1, *xI6, *xW6, *sp6, hs6);
  build_axis_lut(size, 8, 1, *xI8, *xW8, *sp8, hs8);
  build_axis_lut(size, 16, 1, *xI16, *xW16, *sp16, hs16);
  build_axis_lut(size, 32, 1, *xI32, *xW32, *sp32, hs32);
  build_axis_lut(size, 64, 1, *xI64, *xW64, *sp64, hs64);
  build_axis_lut(size, 4, 3, *gYI4, *gYW4, NULL, &hsd);
  build_axis_lut(size, 8, 3, *gYI8, *gYW8, NULL, &hsd);
  build_axis_lut(size, 16, 3, *gYI16, *gYW16, NULL, &hsd);
  build_axis_lut(size, 6, 5, *gYI6, *gYW6, NULL, &hsd);
  double dsz = (double)size;
  for (int32_t x = 0; x < size; x++) {
    double u = (double)x / dsz;
    (*px8)[x] = u * 8.0;
    (*px16)[x] = u * 16.0;
  }
}

EXPORT int32_t wasm_bake_seamless_noise_rgba(int32_t size, int32_t seed, uint8_t *out, uint8_t *scratch) {
  if (size <= 0 || size > 4096) return -1;

  uintptr_t ptr = ((uintptr_t)scratch + 7u) & ~7u;
  double *fcur = (double *)ptr;

  double *rH0 = fcur; fcur += (size_t)9 * (size_t)size;
  double *rH1 = fcur; fcur += (size_t)17 * (size_t)size;
  double *rH2 = fcur; fcur += (size_t)33 * (size_t)size;
  double *rH3 = fcur; fcur += (size_t)65 * (size_t)size;
  double *gH0 = fcur; fcur += (size_t)5 * (size_t)size;
  double *gH1 = fcur; fcur += (size_t)9 * (size_t)size;
  double *gH2 = fcur; fcur += (size_t)17 * (size_t)size;
  double *gH3 = fcur; fcur += (size_t)7 * (size_t)size;

  double *rD0 = fcur; fcur += size;
  double *rD1 = fcur; fcur += size;
  double *rD2 = fcur; fcur += size;
  double *rD3 = fcur; fcur += size;
  double *gD0 = fcur; fcur += size;
  double *gD1 = fcur; fcur += size;
  double *gD2 = fcur; fcur += size;
  double *gD3 = fcur; fcur += size;

  double *bRows = fcur; fcur += (size_t)16 * (size_t)size;
  double *rowVals = fcur; fcur += 72;
  double *vSx8 = fcur; fcur += 100;
  double *vSy8 = fcur; fcur += 100;
  double *vSx16 = fcur; fcur += 324;
  double *vSy16 = fcur; fcur += 324;

  double *xW4, *xW6, *xW8, *xW16, *xW32, *xW64, *gYW4, *gYW8, *gYW16, *gYW6, *px8, *px16;
  int32_t *xI4, *xI6, *xI8, *xI16, *xI32, *xI64, *gYI4, *gYI8, *gYI16, *gYI6;
  int32_t *sp4, *sp6, *sp8, *sp16, *sp32, *sp64;
  int hs4, hs6, hs8, hs16, hs32, hs64, hsd;

  if (size <= 256) {
    if (g_noise_lut_size != size) {
      build_axis_lut(size, 4, 1, g_nI4, g_nW4, g_sp4, &g_hs4);
      build_axis_lut(size, 6, 1, g_nI6, g_nW6, g_sp6, &g_hs6);
      build_axis_lut(size, 8, 1, g_nI8, g_nW8, g_sp8, &g_hs8);
      build_axis_lut(size, 16, 1, g_nI16, g_nW16, g_sp16, &g_hs16);
      build_axis_lut(size, 32, 1, g_nI32, g_nW32, g_sp32, &g_hs32);
      build_axis_lut(size, 64, 1, g_nI64, g_nW64, g_sp64, &g_hs64);
      build_axis_lut(size, 4, 3, g_gYI4, g_gYW4, NULL, &hsd);
      build_axis_lut(size, 8, 3, g_gYI8, g_gYW8, NULL, &hsd);
      build_axis_lut(size, 16, 3, g_gYI16, g_gYW16, NULL, &hsd);
      build_axis_lut(size, 6, 5, g_gYI6, g_gYW6, NULL, &hsd);
      double dsz = (double)size;
      for (int32_t x = 0; x < size; x++) {
        double u = (double)x / dsz;
        g_px8[x] = u * 8.0;
        g_px16[x] = u * 16.0;
      }
      g_noise_lut_size = size;
    }
    xW4 = g_nW4; xW6 = g_nW6; xW8 = g_nW8; xW16 = g_nW16; xW32 = g_nW32; xW64 = g_nW64;
    gYW4 = g_gYW4; gYW8 = g_gYW8; gYW16 = g_gYW16; gYW6 = g_gYW6;
    px8 = g_px8; px16 = g_px16;
    xI4 = g_nI4; xI6 = g_nI6; xI8 = g_nI8; xI16 = g_nI16; xI32 = g_nI32; xI64 = g_nI64;
    gYI4 = g_gYI4; gYI8 = g_gYI8; gYI16 = g_gYI16; gYI6 = g_gYI6;
    sp4 = g_sp4; sp6 = g_sp6; sp8 = g_sp8; sp16 = g_sp16; sp32 = g_sp32; sp64 = g_sp64;
    hs4 = g_hs4; hs6 = g_hs6; hs8 = g_hs8; hs16 = g_hs16; hs32 = g_hs32; hs64 = g_hs64;
  } else {
    build_noise_luts_large(size, fcur,
      &xW4, &xW6, &xW8, &xW16, &xW32, &xW64, &gYW4, &gYW8, &gYW16, &gYW6, &px8, &px16,
      &xI4, &xI6, &xI8, &xI16, &xI32, &xI64, &gYI4, &gYI8, &gYI16, &gYI6,
      &sp4, &sp6, &sp8, &sp16, &sp32, &sp64, &hs4, &hs6, &hs8, &hs16, &hs32, &hs64);
  }

  build_h_interp_plane(rH0, size, 8, seed, xI8, xW8, sp8, hs8, rowVals);
  build_h_interp_plane(rH1, size, 16, seed + 31, xI16, xW16, sp16, hs16, rowVals);
  build_h_interp_plane(rH2, size, 32, seed + 62, xI32, xW32, sp32, hs32, rowVals);
  build_h_interp_plane(rH3, size, 64, seed + 93, xI64, xW64, sp64, hs64, rowVals);

  build_h_interp_plane(gH0, size, 4, seed + 101, xI4, xW4, sp4, hs4, rowVals);
  build_h_interp_plane(gH1, size, 8, seed + 132, xI8, xW8, sp8, hs8, rowVals);
  build_h_interp_plane(gH2, size, 16, seed + 163, xI16, xW16, sp16, hs16, rowVals);
  build_h_interp_plane(gH3, size, 6, seed + 211, xI6, xW6, sp6, hs6, rowVals);

  build_voronoi_sites(vSx8, vSy8, 8, seed + 307);
  build_voronoi_sites(vSx16, vSy16, 16, seed + 409);

  const double invRNorm = 1.0 / 0.9375;
  const double gFbmScale = 0.65 / 0.875;
  const v128_t vInvRNorm = wasm_f64x2_splat(invRNorm);
  const v128_t vGFbmScale = wasm_f64x2_splat(gFbmScale);
  const v128_t vHalf = wasm_f64x2_splat(0.5);
  const v128_t vQuarter = wasm_f64x2_splat(0.25);
  const v128_t vEighth = wasm_f64x2_splat(0.125);
  const v128_t vSixteenth = wasm_f64x2_splat(0.0625);
  const v128_t v035 = wasm_f64x2_splat(0.35);
  const v128_t vZero = wasm_f64x2_splat(0.0);
  const v128_t vOne = wasm_f64x2_splat(1.0);
  const v128_t v255 = wasm_f64x2_splat(255.0);

  uint32_t *out32 = (uint32_t *)out;
  const int can_vor_strip = (size >= 32 && (size % 32) == 0);
  int32_t stripStep = 1;
  if (can_vor_strip) {
    int32_t cellH = size / 16;
    if (cellH <= 16) {
      stripStep = cellH;
    } else {
      for (int32_t d = 16; d >= 1; d--) {
        if ((cellH % d) == 0) { stripStep = d; break; }
      }
    }
  }
  double dsize = (double)size;

  int32_t prevRI0 = -1, prevRI1 = -1, prevRI2 = -1, prevRI3 = -1;
  int32_t prevGI0 = -1, prevGI1 = -1, prevGI2 = -1, prevGI3 = -1;

  for (int32_t y = 0; y < size; y++) {
    double *bRow;
    if (can_vor_strip) {
      int32_t sub = y % stripStep;
      if (sub == 0) {
        eval_voronoi_strip_exact(bRows, size, stripStep, vSx8, vSy8, 8, px8, y, 0.68, 0);
        eval_voronoi_strip_exact(bRows, size, stripStep, vSx16, vSy16, 16, px16, y, 0.32, 1);
      }
      bRow = bRows + (size_t)sub * (size_t)size;
    } else {
      double v = (double)y / dsize;
      eval_voronoi_row_scalar(bRows, size, vSx8, vSy8, 8, px8, v * 8.0, 0.68, 0);
      eval_voronoi_row_scalar(bRows, size, vSx16, vSy16, 16, px16, v * 16.0, 0.32, 1);
      bRow = bRows;
    }

    int32_t ri0 = xI8[y], ri1 = xI16[y], ri2 = xI32[y], ri3 = xI64[y];
    int32_t gi0 = gYI4[y], gi1 = gYI8[y], gi2 = gYI16[y], gi3 = gYI6[y];
    const double *r0a = rH0 + (size_t)ri0 * (size_t)size;
    const double *r1a = rH1 + (size_t)ri1 * (size_t)size;
    const double *r2a = rH2 + (size_t)ri2 * (size_t)size;
    const double *r3a = rH3 + (size_t)ri3 * (size_t)size;
    const double *g0a = gH0 + (size_t)gi0 * (size_t)size;
    const double *g1a = gH1 + (size_t)gi1 * (size_t)size;
    const double *g2a = gH2 + (size_t)gi2 * (size_t)size;
    const double *g3a = gH3 + (size_t)gi3 * (size_t)size;

    if (ri0 != prevRI0) { compute_diff_row(rD0, r0a, r0a + size, size); prevRI0 = ri0; }
    if (ri1 != prevRI1) { compute_diff_row(rD1, r1a, r1a + size, size); prevRI1 = ri1; }
    if (ri2 != prevRI2) { compute_diff_row(rD2, r2a, r2a + size, size); prevRI2 = ri2; }
    if (ri3 != prevRI3) { compute_diff_row(rD3, r3a, r3a + size, size); prevRI3 = ri3; }
    if (gi0 != prevGI0) { compute_diff_row(gD0, g0a, g0a + size, size); prevGI0 = gi0; }
    if (gi1 != prevGI1) { compute_diff_row(gD1, g1a, g1a + size, size); prevGI1 = gi1; }
    if (gi2 != prevGI2) { compute_diff_row(gD2, g2a, g2a + size, size); prevGI2 = gi2; }
    if (gi3 != prevGI3) { compute_diff_row(gD3, g3a, g3a + size, size); prevGI3 = gi3; }

    v128_t vru0 = wasm_f64x2_splat(xW8[y]), vru1 = wasm_f64x2_splat(xW16[y]);
    v128_t vru2 = wasm_f64x2_splat(xW32[y]), vru3 = wasm_f64x2_splat(xW64[y]);
    v128_t vgu0 = wasm_f64x2_splat(gYW4[y]), vgu1 = wasm_f64x2_splat(gYW8[y]);
    v128_t vgu2 = wasm_f64x2_splat(gYW16[y]), vgu3 = wasm_f64x2_splat(gYW6[y]);

    uint32_t *dstRow = out32 + (size_t)y * (size_t)size;
    int32_t x = 0;
    for (; x + 2 <= size; x += 2) {
      v128_t t0 = wasm_f64x2_mul(vHalf, wasm_f64x2_add(wasm_v128_load(r0a + x), wasm_f64x2_mul(wasm_v128_load(rD0 + x), vru0)));
      v128_t t1 = wasm_f64x2_mul(vQuarter, wasm_f64x2_add(wasm_v128_load(r1a + x), wasm_f64x2_mul(wasm_v128_load(rD1 + x), vru1)));
      v128_t t2 = wasm_f64x2_mul(vEighth, wasm_f64x2_add(wasm_v128_load(r2a + x), wasm_f64x2_mul(wasm_v128_load(rD2 + x), vru2)));
      v128_t t3 = wasm_f64x2_mul(vSixteenth, wasm_f64x2_add(wasm_v128_load(r3a + x), wasm_f64x2_mul(wasm_v128_load(rD3 + x), vru3)));
      v128_t rv = wasm_f64x2_mul(wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_add(t0, t1), t2), t3), vInvRNorm);

      v128_t s0 = wasm_f64x2_mul(vHalf, wasm_f64x2_add(wasm_v128_load(g0a + x), wasm_f64x2_mul(wasm_v128_load(gD0 + x), vgu0)));
      v128_t s1 = wasm_f64x2_mul(vQuarter, wasm_f64x2_add(wasm_v128_load(g1a + x), wasm_f64x2_mul(wasm_v128_load(gD1 + x), vgu1)));
      v128_t s2 = wasm_f64x2_mul(vEighth, wasm_f64x2_add(wasm_v128_load(g2a + x), wasm_f64x2_mul(wasm_v128_load(gD2 + x), vgu2)));
      v128_t s3 = wasm_f64x2_mul(wasm_f64x2_add(wasm_v128_load(g3a + x), wasm_f64x2_mul(wasm_v128_load(gD3 + x), vgu3)), v035);
      v128_t gv = wasm_f64x2_add(wasm_f64x2_mul(wasm_f64x2_add(wasm_f64x2_add(s0, s1), s2), vGFbmScale), s3);

      v128_t bv = wasm_v128_load(bRow + x);

      v128_t rc = wasm_f64x2_add(wasm_f64x2_mul(wasm_f64x2_min(vOne, wasm_f64x2_max(vZero, rv)), v255), vHalf);
      v128_t gc = wasm_f64x2_add(wasm_f64x2_mul(wasm_f64x2_min(vOne, wasm_f64x2_max(vZero, gv)), v255), vHalf);
      v128_t bc = wasm_f64x2_add(wasm_f64x2_mul(wasm_f64x2_min(vOne, wasm_f64x2_max(vZero, bv)), v255), vHalf);

      v128_t ri = wasm_i32x4_trunc_sat_f64x2_zero(rc);
      v128_t gi = wasm_i32x4_trunc_sat_f64x2_zero(gc);
      v128_t bi = wasm_i32x4_trunc_sat_f64x2_zero(bc);

      uint32_t r0 = (uint32_t)wasm_i32x4_extract_lane(ri, 0), r1 = (uint32_t)wasm_i32x4_extract_lane(ri, 1);
      uint32_t g0 = (uint32_t)wasm_i32x4_extract_lane(gi, 0), g1 = (uint32_t)wasm_i32x4_extract_lane(gi, 1);
      uint32_t bl0 = (uint32_t)wasm_i32x4_extract_lane(bi, 0), bl1 = (uint32_t)wasm_i32x4_extract_lane(bi, 1);
      dstRow[x] = r0 | (g0 << 8) | (bl0 << 16) | 0xFF000000u;
      dstRow[x + 1] = r1 | (g1 << 8) | (bl1 << 16) | 0xFF000000u;
    }
    for (; x < size; x++) {
      double rv = (
        0.5 * (r0a[x] + rD0[x] * xW8[y]) +
        0.25 * (r1a[x] + rD1[x] * xW16[y]) +
        0.125 * (r2a[x] + rD2[x] * xW32[y]) +
        0.0625 * (r3a[x] + rD3[x] * xW64[y])
      ) * invRNorm;
      double gv = (
        0.5 * (g0a[x] + gD0[x] * gYW4[y]) +
        0.25 * (g1a[x] + gD1[x] * gYW8[y]) +
        0.125 * (g2a[x] + gD2[x] * gYW16[y])
      ) * gFbmScale + (g3a[x] + gD3[x] * gYW6[y]) * 0.35;
      double bv = bRow[x];
      uint32_t r = (uint32_t)((rv <= 0.0 ? 0.0 : (rv >= 1.0 ? 1.0 : rv)) * 255.0 + 0.5);
      uint32_t g = (uint32_t)((gv <= 0.0 ? 0.0 : (gv >= 1.0 ? 1.0 : gv)) * 255.0 + 0.5);
      uint32_t b = (uint32_t)((bv <= 0.0 ? 0.0 : (bv >= 1.0 ? 1.0 : bv)) * 255.0 + 0.5);
      dstRow[x] = r | (g << 8) | (b << 16) | 0xFF000000u;
    }
  }
  return 0;
}

static NOINLINE void bake_psi_row_fused(double *outRow, int32_t size, int32_t y,
                               const double *h0, const double *h1, const double *h2,
                               const int32_t *y0I, const double *y0W,
                               const int32_t *y1I, const double *y1W,
                               const int32_t *y2I, const double *y2W,
                               double *d0, double *d1, double *d2,
                               int32_t *p0, int32_t *p1, int32_t *p2) {
  int32_t i0 = y0I[y], i1 = y1I[y], i2 = y2I[y];
  const double *r0a = h0 + (size_t)i0 * (size_t)size;
  const double *r1a = h1 + (size_t)i1 * (size_t)size;
  const double *r2a = h2 + (size_t)i2 * (size_t)size;
  if (i0 != *p0) { compute_diff_row(d0, r0a, r0a + size, size); *p0 = i0; }
  if (i1 != *p1) { compute_diff_row(d1, r1a, r1a + size, size); *p1 = i1; }
  if (i2 != *p2) { compute_diff_row(d2, r2a, r2a + size, size); *p2 = i2; }

  const double invNorm = 1.0 / 0.875;
  v128_t vu0 = wasm_f64x2_splat(y0W[y]);
  v128_t vu1 = wasm_f64x2_splat(y1W[y]);
  v128_t vu2 = wasm_f64x2_splat(y2W[y]);
  v128_t vHalf = wasm_f64x2_splat(0.5);
  v128_t vQuarter = wasm_f64x2_splat(0.25);
  v128_t vEighth = wasm_f64x2_splat(0.125);
  v128_t vInvNorm = wasm_f64x2_splat(invNorm);

  int32_t x = 0;
  for (; x + 4 <= size; x += 4) {
    v128_t t0 = wasm_f64x2_mul(vHalf, wasm_f64x2_add(wasm_v128_load(r0a + x), wasm_f64x2_mul(wasm_v128_load(d0 + x), vu0)));
    v128_t t1 = wasm_f64x2_mul(vQuarter, wasm_f64x2_add(wasm_v128_load(r1a + x), wasm_f64x2_mul(wasm_v128_load(d1 + x), vu1)));
    v128_t t2 = wasm_f64x2_mul(vEighth, wasm_f64x2_add(wasm_v128_load(r2a + x), wasm_f64x2_mul(wasm_v128_load(d2 + x), vu2)));
    wasm_v128_store(outRow + x, wasm_f64x2_mul(wasm_f64x2_add(wasm_f64x2_add(t0, t1), t2), vInvNorm));

    v128_t s0 = wasm_f64x2_mul(vHalf, wasm_f64x2_add(wasm_v128_load(r0a + x + 2), wasm_f64x2_mul(wasm_v128_load(d0 + x + 2), vu0)));
    v128_t s1 = wasm_f64x2_mul(vQuarter, wasm_f64x2_add(wasm_v128_load(r1a + x + 2), wasm_f64x2_mul(wasm_v128_load(d1 + x + 2), vu1)));
    v128_t s2 = wasm_f64x2_mul(vEighth, wasm_f64x2_add(wasm_v128_load(r2a + x + 2), wasm_f64x2_mul(wasm_v128_load(d2 + x + 2), vu2)));
    wasm_v128_store(outRow + x + 2, wasm_f64x2_mul(wasm_f64x2_add(wasm_f64x2_add(s0, s1), s2), vInvNorm));
  }
  for (; x < size; x++) {
    outRow[x] = (
      0.5 * (r0a[x] + d0[x] * y0W[y]) +
      0.25 * (r1a[x] + d1[x] * y1W[y]) +
      0.125 * (r2a[x] + d2[x] * y2W[y])
    ) * invNorm;
  }
}

EXPORT uint32_t wasm_curl_scratch_bytes(int32_t size) {
  if (size <= 0) return 0;
  size_t i32_cnt = (size_t)size * 3u + 128u;
  size_t f64_cnt = (size_t)size * (3u + 45u + 7u) + 128u;
  return (uint32_t)(i32_cnt * 4u + f64_cnt * 8u + 256u);
}

EXPORT int32_t wasm_bake_seamless_curl_rgba(int32_t size, int32_t seed, uint8_t *out, uint8_t *scratch) {
  if (size <= 0 || size > 4096 || (size & (size - 1)) != 0) return -1;
  if (size == 1) {
    out[0] = 128; out[1] = 128; out[2] = 0; out[3] = 255;
    return 0;
  }

  uintptr_t ptr = ((uintptr_t)scratch + 7u) & ~7u;
  double *fcur = (double *)ptr;
  double *h0 = fcur; fcur += (size_t)7 * (size_t)size;
  double *h1 = fcur; fcur += (size_t)13 * (size_t)size;
  double *h2 = fcur; fcur += (size_t)25 * (size_t)size;
  double *d0 = fcur; fcur += size;
  double *d1 = fcur; fcur += size;
  double *d2 = fcur; fcur += size;
  double *rowDn = fcur; fcur += size;
  double *rowC = fcur; fcur += size;
  double *rowUp = fcur; fcur += size;
  double *rowFirst = fcur; fcur += size;
  double *rowVals = fcur; fcur += 32;

  double *xW6, *xW12, *xW24;
  int32_t *xI6, *xI12, *xI24, *sp6, *sp12, *sp24;
  int hs6, hs12, hs24;

  if (size <= 256) {
    if (g_curl_lut_size != size) {
      build_axis_lut(size, 6, 1, g_cI6, g_cW6, g_csp6, &g_chs6);
      build_axis_lut(size, 12, 1, g_cI12, g_cW12, g_csp12, &g_chs12);
      build_axis_lut(size, 24, 1, g_cI24, g_cW24, g_csp24, &g_chs24);
      g_curl_lut_size = size;
    }
    xW6 = g_cW6; xW12 = g_cW12; xW24 = g_cW24;
    xI6 = g_cI6; xI12 = g_cI12; xI24 = g_cI24;
    sp6 = g_csp6; sp12 = g_csp12; sp24 = g_csp24;
    hs6 = g_chs6; hs12 = g_chs12; hs24 = g_chs24;
  } else {
    xW6 = fcur; fcur += size; xW12 = fcur; fcur += size; xW24 = fcur; fcur += size;
    int32_t *icur = (int32_t *)fcur;
    xI6 = icur; icur += size; xI12 = icur; icur += size; xI24 = icur; icur += size;
    sp6 = icur; icur += 12; sp12 = icur; icur += 16; sp24 = icur; icur += 28;
    build_axis_lut(size, 6, 1, xI6, xW6, sp6, &hs6);
    build_axis_lut(size, 12, 1, xI12, xW12, sp12, &hs12);
    build_axis_lut(size, 24, 1, xI24, xW24, sp24, &hs24);
  }

  build_h_interp_plane(h0, size, 6, seed, xI6, xW6, sp6, hs6, rowVals);
  build_h_interp_plane(h1, size, 12, seed + 31, xI12, xW12, sp12, hs12, rowVals);
  build_h_interp_plane(h2, size, 24, seed + 62, xI24, xW24, sp24, hs24, rowVals);

  int32_t p0 = -1, p1 = -1, p2 = -1;
  bake_psi_row_fused(rowDn, size, size - 1, h0, h1, h2, xI6, xW6, xI12, xW12, xI24, xW24, d0, d1, d2, &p0, &p1, &p2);
  bake_psi_row_fused(rowFirst, size, 0, h0, h1, h2, xI6, xW6, xI12, xW12, xI24, xW24, d0, d1, d2, &p0, &p1, &p2);
  memcpy(rowC, rowFirst, (size_t)size * sizeof(double));

  const double scaleCurl = (0.5 * (double)size) * 0.24;
  const v128_t vScale = wasm_f64x2_splat(scaleCurl);
  const v128_t vNegOne = wasm_f64x2_splat(-1.0);
  const v128_t vOne = wasm_f64x2_splat(1.0);
  const v128_t v127_5 = wasm_f64x2_splat(127.5);
  const v128_t v128 = wasm_f64x2_splat(128.0);
  const v128_t v255 = wasm_f64x2_splat(255.0);
  const v128_t vHalf = wasm_f64x2_splat(0.5);
  const int32_t mask = size - 1;
  const int32_t xEnd = size - 1;
  uint32_t *out32 = (uint32_t *)out;

  for (int32_t y = 0; y < size; y++) {
    int32_t yNext = y + 1;
    const double *nextRow;
    if (yNext < size) {
      bake_psi_row_fused(rowUp, size, yNext, h0, h1, h2, xI6, xW6, xI12, xW12, xI24, xW24, d0, d1, d2, &p0, &p1, &p2);
      nextRow = rowUp;
    } else {
      nextRow = rowFirst;
    }

    uint32_t *dstRow = out32 + (size_t)y * (size_t)size;
    {
      double vx = (nextRow[0] - rowDn[0]) * scaleCurl;
      double vy = -(rowC[1] - rowC[mask]) * scaleCurl;
      if (vx < -1.0) vx = -1.0; else if (vx > 1.0) vx = 1.0;
      if (vy < -1.0) vy = -1.0; else if (vy > 1.0) vy = 1.0;
      double magSq = vx * vx + vy * vy;
      uint32_t r = (uint32_t)(int32_t)(vx * 127.5 + 128.0);
      uint32_t g = (uint32_t)(int32_t)(vy * 127.5 + 128.0);
      uint32_t b = (magSq >= 1.0) ? 255u : (uint32_t)(int32_t)(__builtin_sqrt(magSq) * 255.0 + 0.5);
      dstRow[0] = r | (g << 8) | (b << 16) | 0xFF000000u;
    }
    int32_t x = 1;
    for (; x + 4 <= xEnd; x += 4) {
      v128_t vx0 = wasm_f64x2_mul(wasm_f64x2_sub(wasm_v128_load(nextRow + x), wasm_v128_load(rowDn + x)), vScale);
      v128_t vy0 = wasm_f64x2_mul(wasm_f64x2_neg(wasm_f64x2_sub(wasm_v128_load(rowC + x + 1), wasm_v128_load(rowC + x - 1))), vScale);
      v128_t vx1 = wasm_f64x2_mul(wasm_f64x2_sub(wasm_v128_load(nextRow + x + 2), wasm_v128_load(rowDn + x + 2)), vScale);
      v128_t vy1 = wasm_f64x2_mul(wasm_f64x2_neg(wasm_f64x2_sub(wasm_v128_load(rowC + x + 3), wasm_v128_load(rowC + x + 1))), vScale);

      vx0 = wasm_f64x2_min(vOne, wasm_f64x2_max(vNegOne, vx0));
      vy0 = wasm_f64x2_min(vOne, wasm_f64x2_max(vNegOne, vy0));
      vx1 = wasm_f64x2_min(vOne, wasm_f64x2_max(vNegOne, vx1));
      vy1 = wasm_f64x2_min(vOne, wasm_f64x2_max(vNegOne, vy1));

      v128_t mag0 = wasm_f64x2_add(wasm_f64x2_mul(vx0, vx0), wasm_f64x2_mul(vy0, vy0));
      v128_t mag1 = wasm_f64x2_add(wasm_f64x2_mul(vx1, vx1), wasm_f64x2_mul(vy1, vy1));
      v128_t bi0 = wasm_i32x4_trunc_sat_f64x2_zero(wasm_f64x2_add(wasm_f64x2_mul(wasm_f64x2_sqrt(wasm_f64x2_min(vOne, mag0)), v255), vHalf));
      v128_t bi1 = wasm_i32x4_trunc_sat_f64x2_zero(wasm_f64x2_add(wasm_f64x2_mul(wasm_f64x2_sqrt(wasm_f64x2_min(vOne, mag1)), v255), vHalf));
      v128_t ri0 = wasm_i32x4_trunc_sat_f64x2_zero(wasm_f64x2_add(wasm_f64x2_mul(vx0, v127_5), v128));
      v128_t gi0 = wasm_i32x4_trunc_sat_f64x2_zero(wasm_f64x2_add(wasm_f64x2_mul(vy0, v127_5), v128));
      v128_t ri1 = wasm_i32x4_trunc_sat_f64x2_zero(wasm_f64x2_add(wasm_f64x2_mul(vx1, v127_5), v128));
      v128_t gi1 = wasm_i32x4_trunc_sat_f64x2_zero(wasm_f64x2_add(wasm_f64x2_mul(vy1, v127_5), v128));

      dstRow[x]     = (uint32_t)wasm_i32x4_extract_lane(ri0, 0) | ((uint32_t)wasm_i32x4_extract_lane(gi0, 0) << 8) | ((uint32_t)wasm_i32x4_extract_lane(bi0, 0) << 16) | 0xFF000000u;
      dstRow[x + 1] = (uint32_t)wasm_i32x4_extract_lane(ri0, 1) | ((uint32_t)wasm_i32x4_extract_lane(gi0, 1) << 8) | ((uint32_t)wasm_i32x4_extract_lane(bi0, 1) << 16) | 0xFF000000u;
      dstRow[x + 2] = (uint32_t)wasm_i32x4_extract_lane(ri1, 0) | ((uint32_t)wasm_i32x4_extract_lane(gi1, 0) << 8) | ((uint32_t)wasm_i32x4_extract_lane(bi1, 0) << 16) | 0xFF000000u;
      dstRow[x + 3] = (uint32_t)wasm_i32x4_extract_lane(ri1, 1) | ((uint32_t)wasm_i32x4_extract_lane(gi1, 1) << 8) | ((uint32_t)wasm_i32x4_extract_lane(bi1, 1) << 16) | 0xFF000000u;
    }
    for (; x < xEnd; x++) {
      double vx = (nextRow[x] - rowDn[x]) * scaleCurl;
      double vy = -(rowC[x + 1] - rowC[x - 1]) * scaleCurl;
      if (vx < -1.0) vx = -1.0; else if (vx > 1.0) vx = 1.0;
      if (vy < -1.0) vy = -1.0; else if (vy > 1.0) vy = 1.0;
      double magSq = vx * vx + vy * vy;
      uint32_t r = (uint32_t)(int32_t)(vx * 127.5 + 128.0);
      uint32_t g = (uint32_t)(int32_t)(vy * 127.5 + 128.0);
      uint32_t b = (magSq >= 1.0) ? 255u : (uint32_t)(int32_t)(__builtin_sqrt(magSq) * 255.0 + 0.5);
      dstRow[x] = r | (g << 8) | (b << 16) | 0xFF000000u;
    }
    {
      double vx = (nextRow[xEnd] - rowDn[xEnd]) * scaleCurl;
      double vy = -(rowC[0] - rowC[xEnd - 1]) * scaleCurl;
      if (vx < -1.0) vx = -1.0; else if (vx > 1.0) vx = 1.0;
      if (vy < -1.0) vy = -1.0; else if (vy > 1.0) vy = 1.0;
      double magSq = vx * vx + vy * vy;
      uint32_t r = (uint32_t)(int32_t)(vx * 127.5 + 128.0);
      uint32_t g = (uint32_t)(int32_t)(vy * 127.5 + 128.0);
      uint32_t b = (magSq >= 1.0) ? 255u : (uint32_t)(int32_t)(__builtin_sqrt(magSq) * 255.0 + 0.5);
      dstRow[xEnd] = r | (g << 8) | (b << 16) | 0xFF000000u;
    }

    double *tmp = rowDn;
    rowDn = rowC;
    rowC = rowUp;
    rowUp = tmp;
  }
  return 0;
}

/* ============================================================================
 * 4. RFC-1950/1951 Fast Fixed-Huffman DEFLATE + Stored Zlib
 * ========================================================================== */
static uint16_t g_lit_code[288];
static uint8_t  g_lit_bits[288];
static uint16_t g_len_code[259];
static uint8_t  g_len_bits[259];
static uint8_t  g_dist5_rev[32];
static int      g_deflate_ready = 0;

static uint32_t bitrev(uint32_t v, int n) {
  uint32_t r = 0;
  for (int i = 0; i < n; i++) {
    r = (r << 1) | (v & 1u);
    v >>= 1;
  }
  return r;
}

static NOINLINE void init_deflate_tables(void) {
  if (g_deflate_ready) return;
  for (uint32_t i = 0; i <= 143; i++) {
    g_lit_code[i] = (uint16_t)bitrev(i + 48u, 8);
    g_lit_bits[i] = 8;
  }
  for (uint32_t i = 144; i <= 255; i++) {
    g_lit_code[i] = (uint16_t)bitrev((i - 144u) + 400u, 9);
    g_lit_bits[i] = 9;
  }
  for (uint32_t i = 256; i <= 279; i++) {
    g_lit_code[i] = (uint16_t)bitrev(i - 256u, 7);
    g_lit_bits[i] = 7;
  }
  for (uint32_t i = 280; i <= 287; i++) {
    g_lit_code[i] = (uint16_t)bitrev((i - 280u) + 192u, 8);
    g_lit_bits[i] = 8;
  }

  static const uint16_t LEN_BASE[29] = {
    3,4,5,6,7,8,9,10, 11,13,15,17, 19,23,27,31,
    35,43,51,59, 67,83,99,115, 131,163,195,227, 258
  };
  static const uint8_t LEN_EXTRA[29] = {
    0,0,0,0,0,0,0,0, 1,1,1,1, 2,2,2,2,
    3,3,3,3, 4,4,4,4, 5,5,5,5, 0
  };
  for (uint32_t idx = 0; idx < 28; idx++) {
    uint32_t sym = 257u + idx;
    uint32_t hcode = g_lit_code[sym];
    uint32_t hbits = g_lit_bits[sym];
    uint32_t eb = LEN_EXTRA[idx];
    uint32_t cnt = 1u << eb;
    for (uint32_t e = 0; e < cnt; e++) {
      uint32_t l = LEN_BASE[idx] + e;
      if (l <= 257u) {
        g_len_code[l] = (uint16_t)(hcode | (e << hbits));
        g_len_bits[l] = (uint8_t)(hbits + eb);
      }
    }
  }
  g_len_code[258] = g_lit_code[285];
  g_len_bits[258] = g_lit_bits[285];

  for (uint32_t i = 0; i < 32; i++) {
    g_dist5_rev[i] = (uint8_t)bitrev(i, 5);
  }
  g_deflate_ready = 1;
}

typedef struct {
  uint8_t *out;
  uint32_t pos;
  uint32_t cap;
  uint64_t bitbuf;
  uint32_t bitcnt;
  int overflow;
} BitWriter;

static inline void bw_init(BitWriter *bw, uint8_t *out, uint32_t cap) {
  bw->out = out;
  bw->pos = 0;
  bw->cap = cap;
  bw->bitbuf = 0;
  bw->bitcnt = 0;
  bw->overflow = 0;
  if (cap < 8) { bw->overflow = 1; return; }
  out[0] = 0x78;
  out[1] = 0x01;
  bw->pos = 2;
  bw->bitbuf = 3ULL;
  bw->bitcnt = 3;
}

static inline void bw_flush32(BitWriter *bw) {
  if (bw->bitcnt >= 32) {
    if (bw->pos + 4 > bw->cap) { bw->overflow = 1; return; }
    uint32_t w = (uint32_t)bw->bitbuf;
    bw->out[bw->pos] = (uint8_t)w;
    bw->out[bw->pos + 1] = (uint8_t)(w >> 8);
    bw->out[bw->pos + 2] = (uint8_t)(w >> 16);
    bw->out[bw->pos + 3] = (uint8_t)(w >> 24);
    bw->pos += 4;
    bw->bitbuf >>= 32;
    bw->bitcnt -= 32;
  }
}

static inline void bw_put(BitWriter *bw, uint32_t code, uint32_t nbits) {
  bw->bitbuf |= ((uint64_t)code) << bw->bitcnt;
  bw->bitcnt += nbits;
  bw_flush32(bw);
}

static inline void bw_put_lit(BitWriter *bw, uint8_t b) {
  bw_put(bw, g_lit_code[b], g_lit_bits[b]);
}

static inline void bw_encode_dist(uint32_t dist, uint32_t *out_code, uint32_t *out_bits) {
  if (dist <= 4u) {
    *out_code = g_dist5_rev[dist - 1u];
    *out_bits = 5u;
  } else {
    uint32_t d = dist - 1u;
    uint32_t msb = 31u - (uint32_t)__builtin_clz(d);
    uint32_t eb = msb - 1u;
    uint32_t sym = (msb << 1) | ((d >> eb) & 1u);
    uint32_t ev = d & ((1u << eb) - 1u);
    *out_code = (uint32_t)g_dist5_rev[sym] | (ev << 5);
    *out_bits = 5u + eb;
  }
}

static inline void bw_put_match(BitWriter *bw, uint32_t len, uint32_t dcode, uint32_t dbits) {
  bw_put(bw, g_len_code[len], g_len_bits[len]);
  bw_put(bw, dcode, dbits);
}

static NOINLINE void bw_put_long_match(BitWriter *bw, uint32_t total_len, uint32_t dist) {
  uint32_t dcode, dbits;
  bw_encode_dist(dist, &dcode, &dbits);
  uint32_t c258 = g_len_code[258];
  uint32_t b258 = g_len_bits[258];
  uint32_t pair_bits = b258 + dbits;
  uint32_t pair_code = c258 | (dcode << b258);

  if (pair_bits <= 16 && total_len >= 516u) {
    uint64_t dbl_code = (uint64_t)pair_code | ((uint64_t)pair_code << pair_bits);
    uint32_t dbl_bits = pair_bits * 2u;
    while (total_len >= 519u) {
      bw->bitbuf |= dbl_code << bw->bitcnt;
      bw->bitcnt += dbl_bits;
      bw_flush32(bw);
      if (bw->overflow) return;
      total_len -= 516u;
    }
  }
  while (total_len > 258u) {
    uint32_t chunk = (total_len == 259u || total_len == 260u) ? 256u : 258u;
    bw_put_match(bw, chunk, dcode, dbits);
    if (bw->overflow) return;
    total_len -= chunk;
  }
  if (total_len >= 3u) {
    bw_put_match(bw, total_len, dcode, dbits);
  }
}

static NOINLINE uint32_t bw_finish(BitWriter *bw, uint32_t adler) {
  bw_put(bw, g_lit_code[256], g_lit_bits[256]);
  while (bw->bitcnt > 0) {
    if (bw->pos >= bw->cap) { bw->overflow = 1; return 0; }
    bw->out[bw->pos++] = (uint8_t)(bw->bitbuf & 0xFFu);
    bw->bitbuf >>= 8;
    bw->bitcnt = (bw->bitcnt >= 8u) ? (bw->bitcnt - 8u) : 0u;
  }
  if (bw->overflow || bw->pos + 4u > bw->cap) return 0;
  bw->out[bw->pos++] = (uint8_t)(adler >> 24);
  bw->out[bw->pos++] = (uint8_t)(adler >> 16);
  bw->out[bw->pos++] = (uint8_t)(adler >> 8);
  bw->out[bw->pos++] = (uint8_t)adler;
  return bw->pos;
}

static inline uint32_t load32_u(const uint8_t *p) {
  uint32_t v;
  memcpy(&v, p, 4);
  return v;
}

static inline uint32_t count_byte_run_simd(const uint8_t *src, uint32_t i, uint32_t len, uint8_t val) {
  uint32_t p = i;
  v128_t target = wasm_i8x16_splat((int8_t)val);
  while (p + 16u <= len) {
    v128_t chunk = wasm_v128_load(src + p);
    uint32_t mask = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(chunk, target));
    if (mask != 0xFFFFu) {
      return (p - i) + (uint32_t)__builtin_ctz(~mask);
    }
    p += 16u;
  }
  while (p < len && src[p] == val) p++;
  return p - i;
}

static inline uint32_t count_match_simd(const uint8_t *a, const uint8_t *b, uint32_t max_len) {
  uint32_t m = 0;
  while (m + 16u <= max_len) {
    v128_t va = wasm_v128_load(a + m);
    v128_t vb = wasm_v128_load(b + m);
    uint32_t mask = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(va, vb));
    if (mask != 0xFFFFu) {
      return m + (uint32_t)__builtin_ctz(~mask);
    }
    m += 16u;
  }
  while (m < max_len && a[m] == b[m]) m++;
  return m;
}

#define LZ_HT_BITS 11
#define LZ_HT_SIZE (1u << LZ_HT_BITS)
static uint32_t g_lz_ht[LZ_HT_SIZE];

static inline uint32_t hash3_at(const uint8_t *p) {
  uint32_t v = (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16);
  return (v * 2654435761u) >> (32 - LZ_HT_BITS);
}

static inline uint32_t hash4_val(uint32_t v) {
  return (v * 2654435761u) >> (32 - LZ_HT_BITS);
}

EXPORT uint32_t wasm_deflate_stored(const uint8_t *src, uint32_t src_len, uint8_t *dst, uint32_t dst_cap) {
  uint32_t nblocks = (src_len == 0) ? 1u : ((src_len + 65534u) / 65535u);
  uint32_t need = 2u + nblocks * 5u + src_len + 4u;
  if (dst_cap < need) return 0;
  uint32_t adler = adler32_update_simd(1u, src, src_len);
  uint32_t outp = 0;
  dst[outp++] = 0x78;
  dst[outp++] = 0x01;
  uint32_t pos = 0;
  for (uint32_t b = 0; b < nblocks; b++) {
    uint32_t rem = src_len - pos;
    uint32_t chunk = (rem > 65535u) ? 65535u : rem;
    uint32_t last = (b + 1u == nblocks) ? 1u : 0u;
    uint16_t nlen = (uint16_t)(~chunk);
    dst[outp++] = (uint8_t)last;
    dst[outp++] = (uint8_t)(chunk & 0xFFu);
    dst[outp++] = (uint8_t)(chunk >> 8);
    dst[outp++] = (uint8_t)(nlen & 0xFFu);
    dst[outp++] = (uint8_t)(nlen >> 8);
    if (chunk > 0) {
      memcpy(dst + outp, src + pos, chunk);
      outp += chunk;
      pos += chunk;
    }
  }
  dst[outp++] = (uint8_t)(adler >> 24);
  dst[outp++] = (uint8_t)(adler >> 16);
  dst[outp++] = (uint8_t)(adler >> 8);
  dst[outp++] = (uint8_t)adler;
  return outp;
}

/* Fast pixel-aligned RGBA deflate (bpp_hint == 4) for >256-color sheets & RGBA PNGs */
static NOINLINE uint32_t deflate_rgba_fast(const uint8_t *src, uint32_t src_len,
                                           uint8_t *dst, uint32_t dst_cap,
                                           uint32_t row_stride, uint32_t adler) {
  BitWriter bw;
  bw_init(&bw, dst, dst_cap);
  if (bw.overflow) return 0;
  if (src_len == 0) return bw_finish(&bw, adler);

  memset(g_lz_ht, 0xFF, sizeof(g_lz_ht));
  const int has_row = (row_stride >= 5u && row_stride <= 32768u);
  uint32_t row_dcode = 0, row_dbits = 0;
  if (has_row) bw_encode_dist(row_stride, &row_dcode, &row_dbits);

  uint32_t i = 0;

  while (i < src_len) {
    if (bw.overflow) return 0;

    /* Fast path 1: long zero/byte runs starting at i (even when src[i] != src[i-1]!) */
    if (i + 3u < src_len && src[i] == src[i + 1] && src[i] == src[i + 2] && src[i] == src[i + 3]) {
      uint8_t b = src[i];
      uint32_t run = count_byte_run_simd(src, i, src_len, b);
      if (i > 0 && src[i - 1] == b) {
        bw_put_long_match(&bw, run, 1u);
      } else {
        bw_put_lit(&bw, b);
        bw_put_long_match(&bw, run - 1u, 1u);
      }
      i += run;
      continue;
    }

    if (i + 4u <= src_len) {
      uint32_t px = load32_u(src + i);

      /* Fast path 2: 4-byte pixel repeat (dist=4) */
      if (i >= 4u && px == load32_u(src + i - 4u)) {
        uint32_t max_m = src_len - i;
        uint32_t m = 4u + count_match_simd(src + i + 4u, src + i, max_m - 4u);
        bw_put_long_match(&bw, m, 4u);
        i += m;
        continue;
      }

      /* Fast path 3: previous row match */
      if (has_row && i >= row_stride && px == load32_u(src + i - row_stride)) {
        uint32_t max_m = src_len - i;
        if (max_m > 258u) max_m = 258u;
        uint32_t m = 4u + count_match_simd(src + i + 4u, src + i - row_stride + 4u, max_m - 4u);
        bw_put_match(&bw, m, row_dcode, row_dbits);
        i += m;
        continue;
      }

      /* Fast path 4: 4-byte pixel hash LZ77 */
      uint32_t h = hash4_val(px);
      uint32_t cand = g_lz_ht[h];
      g_lz_ht[h] = i;
      if (cand != 0xFFFFFFFFu) {
        uint32_t dist = i - cand;
        if (dist >= 1u && dist <= 32768u && load32_u(src + cand) == px) {
          uint32_t max_m = src_len - i;
          if (max_m > 258u) max_m = 258u;
          uint32_t m = 4u + count_match_simd(src + i + 4u, src + cand + 4u, max_m - 4u);
          uint32_t dcode, dbits;
          bw_encode_dist(dist, &dcode, &dbits);
          bw_put_match(&bw, m, dcode, dbits);
          i += m;
          continue;
        }
      }

      /* Emit full 4-byte pixel on miss (avoids 4x redundant hash lookups!) */
      if (px == 0) {
        bw_put_lit(&bw, 0);
        bw_put_match(&bw, 3u, g_dist5_rev[0], 5u);
      } else {
        bw_put_lit(&bw, src[i]);
        bw_put_lit(&bw, src[i + 1]);
        bw_put_lit(&bw, src[i + 2]);
        bw_put_lit(&bw, src[i + 3]);
      }
      i += 4u;
      continue;
    }

    bw_put_lit(&bw, src[i]);
    i++;
  }
  return bw_finish(&bw, adler);
}

EXPORT uint32_t wasm_deflate_fast(const uint8_t *src, uint32_t src_len,
                                  uint8_t *dst, uint32_t dst_cap,
                                  uint32_t row_stride, uint32_t bpp_hint) {
  if (!g_deflate_ready) init_deflate_tables();
  uint32_t adler = adler32_update_simd(1u, src, src_len);
  if (bpp_hint == 4u) {
    return deflate_rgba_fast(src, src_len, dst, dst_cap, row_stride, adler);
  }

  BitWriter bw;
  bw_init(&bw, dst, dst_cap);
  if (bw.overflow) return 0;
  if (src_len == 0) return bw_finish(&bw, adler);

  memset(g_lz_ht, 0xFF, sizeof(g_lz_ht));

  uint32_t i = 0;
  const uint32_t limit = (src_len >= 4u) ? (src_len - 3u) : 0u;
  const int has_row_dist = (row_stride >= 2u && row_stride <= 32768u);
  uint32_t row_dcode = 0, row_dbits = 0;
  if (has_row_dist) bw_encode_dist(row_stride, &row_dcode, &row_dbits);

  while (i < src_len) {
    if (bw.overflow) return 0;

    /* Fast path 1: byte RLE starting immediately at i (16B/cycle SIMD zero/solid skip!) */
    if (i + 3u < src_len && src[i] == src[i + 1] && src[i] == src[i + 2] && src[i] == src[i + 3]) {
      uint8_t b = src[i];
      uint32_t run = count_byte_run_simd(src, i, src_len, b);
      if (i > 0 && src[i - 1] == b) {
        bw_put_long_match(&bw, run, 1u);
      } else {
        bw_put_lit(&bw, b);
        bw_put_long_match(&bw, run - 1u, 1u);
      }
      i += run;
      continue;
    }

    if (i < limit) {
      /* Fast path 2: previous row match (very common in pixel art!) */
      if (has_row_dist && i >= row_stride &&
          src[i - row_stride] == src[i] && src[i - row_stride + 1] == src[i + 1] && src[i - row_stride + 2] == src[i + 2]) {
        uint32_t max_m = src_len - i;
        if (max_m > 258u) max_m = 258u;
        uint32_t m = 3u + count_match_simd(src + i + 3u, src + i - row_stride + 3u, max_m - 3u);
        bw_put_match(&bw, m, row_dcode, row_dbits);
        i += m;
        continue;
      }

      /* Fast path 3: 3-byte hash LZ77 */
      uint32_t h = hash3_at(src + i);
      uint32_t cand = g_lz_ht[h];
      g_lz_ht[h] = i;

      if (cand != 0xFFFFFFFFu) {
        uint32_t dist = i - cand;
        if (dist >= 1u && dist <= 32768u &&
            src[cand] == src[i] && src[cand + 1] == src[i + 1] && src[cand + 2] == src[i + 2]) {
          uint32_t max_m = src_len - i;
          if (max_m > 258u) max_m = 258u;
          uint32_t m = 3u + count_match_simd(src + i + 3u, src + cand + 3u, max_m - 3u);
          uint32_t dcode, dbits;
          bw_encode_dist(dist, &dcode, &dbits);
          bw_put_match(&bw, m, dcode, dbits);
          i += m;
          continue;
        }
      }
    }

    bw_put_lit(&bw, src[i]);
    i++;
  }

  return bw_finish(&bw, adler);
}

/* ============================================================================
 * 5. Direct Scaled Indexed-to-DEFLATE (Zero 16x Raw Buffer Expansion!)
 * ========================================================================== */
static void bw_emit_rle_row(BitWriter *bw, const uint8_t *row, uint32_t len, int has_prev_byte, uint8_t prev_byte) {
  uint32_t i = 0;
  if (has_prev_byte && len >= 3u && row[0] == prev_byte && row[1] == prev_byte && row[2] == prev_byte) {
    uint32_t run = count_byte_run_simd(row, 0, len, prev_byte);
    bw_put_long_match(bw, run, 1u);
    i = run;
  }
  while (i < len) {
    if (bw->overflow) return;
    uint8_t b = row[i];
    bw_put_lit(bw, b);
    if (i + 3u < len && row[i + 1] == b && row[i + 2] == b && row[i + 3] == b) {
      uint32_t run = count_byte_run_simd(row, i + 1u, len, b);
      bw_put_long_match(bw, run, 1u);
      i += 1u + run;
    } else {
      i += 1u;
    }
  }
}

static void bw_emit_zeros(BitWriter *bw, uint32_t count, int *emitted_any, uint8_t *last_byte) {
  if (count == 0) return;
  if (!*emitted_any || *last_byte != 0) {
    bw_put_lit(bw, 0);
    *emitted_any = 1;
    *last_byte = 0;
    count--;
  }
  if (count >= 3u) {
    bw_put_long_match(bw, count, 1u);
  } else {
    while (count--) bw_put_lit(bw, 0);
  }
}

/* ============================================================================
 * 6. SIMD128 Palette Indexing + Sheet Encoding (1x & Scaled)
 * ========================================================================== */
static uint32_t g_ht_keys[512];
static int16_t  g_ht_vals[512];
static uint32_t g_pal[256];

static uint32_t fill_plte_trns(uint32_t pal_count, uint8_t *plte_out, uint8_t *trns_out) {
  int32_t last_non_opaque = -1;
  for (uint32_t i = 0; i < pal_count; i++) {
    uint32_t c = g_pal[i];
    uint32_t o = i * 3u;
    plte_out[o]     = (uint8_t)(c & 0xFFu);
    plte_out[o + 1] = (uint8_t)((c >> 8) & 0xFFu);
    plte_out[o + 2] = (uint8_t)((c >> 16) & 0xFFu);
    uint8_t a = (uint8_t)(c >> 24);
    trns_out[i] = a;
    if (a < 255u) last_non_opaque = (int32_t)i;
  }
  return (uint32_t)(last_non_opaque + 1);
}

static NOINLINE uint32_t index_frames_simd(const uint8_t *frames_rgba, const uint32_t *nz_slots, uint32_t nz_count,
                                           uint32_t W, uint32_t H, uint8_t *idx_out, uint32_t idx_stride,
                                           uint32_t x_prefix, uint8_t *row_dirty) {
  memset(g_ht_vals, 0xFF, sizeof(g_ht_vals));
  g_ht_keys[0] = 0;
  g_ht_vals[0] = 0;
  g_pal[0] = 0;
  uint32_t pal_count = 1;
  uint32_t last_c = 0;
  uint8_t last_idx = 0;

  const uint32_t frame_pixels = W * H;

  memset(row_dirty, 0, H);
  memset(idx_out, 0, (size_t)H * (size_t)idx_stride);

  for (uint32_t fi = 0; fi < nz_count; fi++) {
    const uint32_t *u32 = (const uint32_t *)(frames_rgba + (size_t)fi * (size_t)frame_pixels * 4u);
    const uint32_t x_base = nz_slots[fi] * W + x_prefix;

    for (uint32_t y = 0; y < H; y++) {
      const uint32_t *src_row = u32 + (size_t)y * (size_t)W;
      uint8_t *dst_row = idx_out + (size_t)y * (size_t)idx_stride + x_base;
      uint8_t dirty = 0;
      uint32_t x = 0;

      const uint32_t w16 = W & ~15u;
      for (; x < w16; x += 16u) {
        v128_t v0 = wasm_v128_load(src_row + x);
        v128_t v1 = wasm_v128_load(src_row + x + 4u);
        v128_t v2 = wasm_v128_load(src_row + x + 8u);
        v128_t v3 = wasm_v128_load(src_row + x + 12u);
        if (!wasm_v128_any_true(wasm_v128_or(wasm_v128_or(v0, v1), wasm_v128_or(v2, v3)))) continue;
        dirty = 1;
        for (uint32_t q = 0; q < 16u; q += 4u) {
          v128_t v = wasm_v128_load(src_row + x + q);
          if (!wasm_v128_any_true(v)) continue;
          if (wasm_i32x4_all_true(wasm_i32x4_eq(v, wasm_i32x4_splat((int32_t)last_c)))) {
            uint32_t rep = (uint32_t)last_idx * 0x01010101u;
            memcpy(dst_row + x + q, &rep, 4u);
            continue;
          }
          for (uint32_t k = 0; k < 4u; k++) {
            uint32_t c = src_row[x + q + k];
            if (c == 0) continue;
            if (c == last_c) { dst_row[x + q + k] = last_idx; continue; }
            uint32_t slot = (c * 2654435761u) >> 23;
            int32_t idx = -1;
            for (;;) {
              int16_t vv = g_ht_vals[slot];
              if (vv < 0) {
                if (pal_count >= 256u) return 0;
                idx = (int32_t)pal_count++;
                g_ht_keys[slot] = c;
                g_ht_vals[slot] = (int16_t)idx;
                g_pal[idx] = c;
                break;
              }
              if (g_ht_keys[slot] == c) { idx = vv; break; }
              slot = (slot + 1u) & 511u;
            }
            last_c = c;
            last_idx = (uint8_t)idx;
            dst_row[x + q + k] = last_idx;
          }
        }
      }
      for (; x < W; x++) {
        uint32_t c = src_row[x];
        if (c == 0) continue;
        dirty = 1;
        if (c == last_c) { dst_row[x] = last_idx; continue; }
        uint32_t slot = (c * 2654435761u) >> 23;
        int32_t idx = -1;
        for (;;) {
          int16_t vv = g_ht_vals[slot];
          if (vv < 0) {
            if (pal_count >= 256u) return 0;
            idx = (int32_t)pal_count++;
            g_ht_keys[slot] = c;
            g_ht_vals[slot] = (int16_t)idx;
            g_pal[idx] = c;
            break;
          }
          if (g_ht_keys[slot] == c) { idx = vv; break; }
          slot = (slot + 1u) & 511u;
        }
        last_c = c;
        last_idx = (uint8_t)idx;
        dst_row[x] = last_idx;
      }
      if (dirty) row_dirty[y] = 1;
    }
  }
  return pal_count;
}

EXPORT void wasm_encode_sheet_1x(const uint8_t *frames_rgba, const uint32_t *nz_slots, uint32_t nz_count,
                                 uint32_t W, uint32_t H, uint32_t N,
                                 uint8_t *plte_out, uint8_t *trns_out,
                                 uint8_t *idat_out, uint32_t idat_cap,
                                 uint8_t *scratch, uint32_t *meta_out) {
  const uint32_t total_w = W * N;
  const uint32_t raw8_stride = total_w + 1u;
  uint8_t *row_dirty = scratch;
  uint8_t *raw8 = scratch + ((H + 15u) & ~15u);

  uint32_t pal_count = index_frames_simd(frames_rgba, nz_slots, nz_count, W, H, raw8, raw8_stride, 1u, row_dirty);

  if (pal_count > 0) {
    uint32_t trns_len = fill_plte_trns(pal_count, plte_out, trns_out);
    if (pal_count <= 16u) {
      uint32_t stride4 = ((total_w + 1u) >> 1) + 1u;
      uint8_t *raw4 = raw8 + (((size_t)H * (size_t)raw8_stride + 15u) & ~15u);
      uint32_t pairs = total_w >> 1;
      uint32_t has_odd = total_w & 1u;
      for (uint32_t y = 0; y < H; y++) {
        uint8_t *dst = raw4 + (size_t)y * (size_t)stride4;
        if (!row_dirty[y]) {
          memset(dst, 0, stride4);
          continue;
        }
        const uint8_t *src = raw8 + (size_t)y * (size_t)raw8_stride + 1u;
        dst[0] = 0;
        uint8_t *p = dst + 1;
        for (uint32_t px = 0, sx = 0; px < pairs; px++, sx += 2u) {
          p[px] = (uint8_t)((src[sx] << 4) | src[sx + 1u]);
        }
        if (has_odd) p[pairs] = (uint8_t)(src[total_w - 1u] << 4);
      }
      uint32_t idat_len = wasm_deflate_fast(raw4, H * stride4, idat_out, idat_cap, stride4, 1u);
      meta_out[0] = idat_len ? 4u : 0u;
      meta_out[1] = pal_count;
      meta_out[2] = trns_len;
      meta_out[3] = idat_len;
    } else {
      uint32_t idat_len = wasm_deflate_fast(raw8, H * raw8_stride, idat_out, idat_cap, raw8_stride, 1u);
      meta_out[0] = idat_len ? 8u : 0u;
      meta_out[1] = pal_count;
      meta_out[2] = trns_len;
      meta_out[3] = idat_len;
    }
    return;
  }

  uint32_t frame_row_bytes = W * 4u;
  uint32_t frame_bytes = frame_row_bytes * H;
  uint32_t rgba_stride = 1u + total_w * 4u;
  uint32_t raw_len = H * rgba_stride;
  uint8_t *raw_rgba = scratch;
  if (nz_count < N) {
    memset(raw_rgba, 0, raw_len);
  } else {
    for (uint32_t y = 0; y < H; y++) raw_rgba[(size_t)y * (size_t)rgba_stride] = 0;
  }
  for (uint32_t fi = 0; fi < nz_count; fi++) {
    const uint8_t *src = frames_rgba + (size_t)fi * (size_t)frame_bytes;
    uint32_t x_off = 1u + nz_slots[fi] * frame_row_bytes;
    for (uint32_t y = 0; y < H; y++) {
      memcpy(raw_rgba + (size_t)y * (size_t)rgba_stride + x_off, src + (size_t)y * (size_t)frame_row_bytes, frame_row_bytes);
    }
  }
  uint32_t idat_len = wasm_deflate_fast(raw_rgba, raw_len, idat_out, idat_cap, rgba_stride, 4u);
  meta_out[0] = idat_len ? 32u : 0u;
  meta_out[1] = 0;
  meta_out[2] = 0;
  meta_out[3] = idat_len;
}

EXPORT void wasm_encode_sheet_scaled(const uint8_t *frames_rgba, const uint32_t *nz_slots, uint32_t nz_count,
                                     uint32_t W, uint32_t H, uint32_t N, uint32_t scaleK,
                                     uint8_t *plte_out, uint8_t *trns_out,
                                     uint8_t *idat_out, uint32_t idat_cap,
                                     uint8_t *scratch, uint32_t *meta_out) {
  if (!g_deflate_ready) init_deflate_tables();
  const uint32_t base_w = W * N;
  const uint32_t out_w = base_w * scaleK;
  uint8_t *row_dirty = scratch;
  uint8_t *idx_buf = scratch + ((H + 15u) & ~15u);

  uint32_t pal_count = index_frames_simd(frames_rgba, nz_slots, nz_count, W, H, idx_buf, base_w, 0u, row_dirty);

  if (pal_count > 0) {
    uint32_t trns_len = fill_plte_trns(pal_count, plte_out, trns_out);
    int use4 = (pal_count <= 16u);
    uint32_t stride = use4 ? (((out_w + 1u) >> 1) + 1u) : (out_w + 1u);
    uint8_t *row_buf = idx_buf + (((size_t)H * (size_t)base_w + 15u) & ~15u);

    BitWriter bw;
    bw_init(&bw, idat_out, idat_cap);
    uint32_t adler = 1u;
    int emitted_any = 0;
    uint8_t last_byte = 0;

    uint32_t sy = 0;
    while (sy < H) {
      if (bw.overflow) { meta_out[0] = 0; return; }
      if (!row_dirty[sy]) {
        uint32_t empty_rows = 0;
        while (sy < H && !row_dirty[sy]) { empty_rows++; sy++; }
        uint32_t zero_bytes = empty_rows * scaleK * stride;
        adler = adler32_advance_zeros(adler, zero_bytes);
        bw_emit_zeros(&bw, zero_bytes, &emitted_any, &last_byte);
        continue;
      }

      const uint8_t *srow = idx_buf + (size_t)sy * (size_t)base_w;
      row_buf[0] = 0;
      uint8_t *p = row_buf + 1;
      if (use4) {
        if (scaleK == 4u) {
          for (uint32_t sx = 0, dp = 0; sx < base_w; sx++, dp += 2u) {
            uint8_t v = srow[sx];
            uint8_t b = (uint8_t)((v << 4) | v);
            p[dp] = b;
            p[dp + 1u] = b;
          }
        } else if (scaleK == 2u) {
          for (uint32_t sx = 0; sx < base_w; sx++) {
            uint8_t v = srow[sx];
            p[sx] = (uint8_t)((v << 4) | v);
          }
        } else if ((scaleK & 1u) == 0u) {
          uint32_t reps = scaleK >> 1;
          uint32_t dp = 0;
          for (uint32_t sx = 0; sx < base_w; sx++) {
            uint8_t v = srow[sx];
            uint8_t b = (uint8_t)((v << 4) | v);
            for (uint32_t r = 0; r < reps; r++) p[dp++] = b;
          }
        } else {
          uint32_t dp = 0;
          int has_hi = 0;
          uint8_t hi = 0;
          for (uint32_t sx = 0; sx < base_w; sx++) {
            uint8_t v = srow[sx];
            for (uint32_t k = 0; k < scaleK; k++) {
              if (!has_hi) { hi = (uint8_t)(v << 4); has_hi = 1; }
              else { p[dp++] = (uint8_t)(hi | v); has_hi = 0; }
            }
          }
          if (has_hi) p[dp] = hi;
        }
      } else {
        if (scaleK == 4u) {
          for (uint32_t sx = 0, dp = 0; sx < base_w; sx++, dp += 4u) {
            uint8_t v = srow[sx];
            p[dp] = v; p[dp + 1u] = v; p[dp + 2u] = v; p[dp + 3u] = v;
          }
        } else if (scaleK == 2u) {
          for (uint32_t sx = 0, dp = 0; sx < base_w; sx++, dp += 2u) {
            uint8_t v = srow[sx];
            p[dp] = v; p[dp + 1u] = v;
          }
        } else {
          uint32_t dp = 0;
          for (uint32_t sx = 0; sx < base_w; sx++) {
            uint8_t v = srow[sx];
            for (uint32_t k = 0; k < scaleK; k++) p[dp++] = v;
          }
        }
      }

      uint32_t row_adler0 = adler32_update_simd(0u, row_buf, stride);
      for (uint32_t ky = 0; ky < scaleK; ky++) {
        adler = adler32_combine_row(adler, row_adler0, stride);
      }

      bw_emit_rle_row(&bw, row_buf, stride, emitted_any, last_byte);
      emitted_any = 1;
      last_byte = row_buf[stride - 1u];

      if (scaleK > 1u) {
        if (stride <= 32768u && (scaleK - 1u) * stride >= 3u) {
          bw_put_long_match(&bw, (scaleK - 1u) * stride, stride);
        } else {
          for (uint32_t ky = 1u; ky < scaleK; ky++) {
            bw_emit_rle_row(&bw, row_buf, stride, 1, last_byte);
          }
        }
      }
      sy++;
    }

    uint32_t idat_len = bw_finish(&bw, adler);
    meta_out[0] = idat_len ? (use4 ? 4u : 8u) : 0u;
    meta_out[1] = pal_count;
    meta_out[2] = trns_len;
    meta_out[3] = idat_len;
    return;
  }

  uint32_t stride = 1u + out_w * 4u;
  if (scaleK > 1u && stride > 32768u) { meta_out[0] = 0; return; }
  uint8_t *row_buf = scratch;
  uint32_t frame_pixels = W * H;

  BitWriter bw;
  bw_init(&bw, idat_out, idat_cap);
  uint32_t adler = 1u;
  int emitted_any = 0;
  uint8_t last_byte = 0;

  for (uint32_t sy = 0; sy < H; sy++) {
    if (bw.overflow) { meta_out[0] = 0; return; }
    memset(row_buf, 0, stride);
    int row_has_px = 0;
    for (uint32_t fi = 0; fi < nz_count; fi++) {
      const uint32_t *u32 = (const uint32_t *)(frames_rgba + (size_t)fi * (size_t)frame_pixels * 4u) + (size_t)sy * (size_t)W;
      uint8_t *dst_base = row_buf + 1u + (size_t)nz_slots[fi] * (size_t)W * (size_t)scaleK * 4u;
      for (uint32_t sx = 0; sx < W; sx++) {
        uint32_t px = u32[sx];
        if (px == 0) continue;
        row_has_px = 1;
        uint8_t *dp = dst_base + (size_t)sx * (size_t)scaleK * 4u;
        for (uint32_t k = 0; k < scaleK; k++, dp += 4u) {
          memcpy(dp, &px, 4u);
        }
      }
    }
    if (!row_has_px) {
      uint32_t zbytes = scaleK * stride;
      adler = adler32_advance_zeros(adler, zbytes);
      bw_emit_zeros(&bw, zbytes, &emitted_any, &last_byte);
      continue;
    }
    uint32_t row_adler0 = adler32_update_simd(0u, row_buf, stride);
    for (uint32_t ky = 0; ky < scaleK; ky++) {
      adler = adler32_combine_row(adler, row_adler0, stride);
    }
    uint32_t i = 0;
    while (i < stride) {
      if (bw.overflow) { meta_out[0] = 0; return; }
      if (row_buf[i] == 0 && i + 2u < stride && row_buf[i + 1] == 0 && row_buf[i + 2] == 0) {
        uint32_t run = count_byte_run_simd(row_buf, i, stride, 0);
        bw_emit_zeros(&bw, run, &emitted_any, &last_byte);
        i += run;
        continue;
      }
      if (i >= 4u && i + 4u <= stride && load32_u(row_buf + i) == load32_u(row_buf + i - 4u)) {
        uint32_t m = 4u + count_match_simd(row_buf + i + 4u, row_buf + i, stride - i - 4u);
        bw_put_long_match(&bw, m, 4u);
        emitted_any = 1;
        last_byte = row_buf[i + m - 1u];
        i += m;
        continue;
      }
      bw_put_lit(&bw, row_buf[i]);
      emitted_any = 1;
      last_byte = row_buf[i];
      i++;
    }
    if (scaleK > 1u) {
      bw_put_long_match(&bw, (scaleK - 1u) * stride, stride);
    }
  }

  uint32_t idat_len = bw_finish(&bw, adler);
  meta_out[0] = idat_len ? 32u : 0u;
  meta_out[1] = 0;
  meta_out[2] = 0;
  meta_out[3] = idat_len;
}

/* ============================================================================
 * 7. Direct RGBA PNG IDAT + Composite Sheet Helpers (media-encode.mjs)
 * ========================================================================== */
EXPORT uint32_t wasm_encode_rgba_idat(const uint8_t *rgba, uint32_t w, uint32_t h,
                                      uint8_t *idat_out, uint32_t idat_cap,
                                      uint8_t *scratch, int32_t stored_only) {
  uint32_t stride = w * 4u;
  uint32_t row_stride = 1u + stride;
  uint32_t raw_len = h * row_stride;
  uint8_t *raw = scratch;
  for (uint32_t y = 0; y < h; y++) {
    uint8_t *d = raw + (size_t)y * (size_t)row_stride;
    d[0] = 0;
    memcpy(d + 1, rgba + (size_t)y * (size_t)stride, stride);
  }
  if (stored_only) {
    return wasm_deflate_stored(raw, raw_len, idat_out, idat_cap);
  }
  return wasm_deflate_fast(raw, raw_len, idat_out, idat_cap, row_stride, 4u);
}

EXPORT void wasm_composite_frame_rgba(uint8_t *dst, const uint8_t *front, const uint8_t *back, uint32_t num_pixels) {
  const uint32_t *f32 = (const uint32_t *)front;
  const uint32_t *b32 = (const uint32_t *)back;
  uint32_t *d32 = (uint32_t *)dst;
  uint32_t p = 0;
  const uint32_t n4 = num_pixels & ~3u;

  for (; p < n4; p += 4u) {
    v128_t vf = wasm_v128_load(f32 + p);
    v128_t vb = wasm_v128_load(b32 + p);
    if (!wasm_v128_any_true(wasm_v128_or(vf, vb))) {
      wasm_v128_store(d32 + p, wasm_i32x4_splat(0));
      continue;
    }
    for (uint32_t k = 0; k < 4u; k++) {
      uint32_t idx = p + k;
      uint32_t fv = f32[idx];
      uint32_t bv = b32[idx];
      uint32_t faByte = fv >> 24;
      uint32_t baByte = bv >> 24;
      if ((faByte | baByte) == 0u) { d32[idx] = 0u; continue; }
      if (faByte == 255u || baByte == 0u) { d32[idx] = fv; continue; }
      if (faByte == 0u) { d32[idx] = bv; continue; }
      double fa = (double)faByte / 255.0;
      double ba = (double)baByte / 255.0;
      double oneMinusFa = 1.0 - fa;
      double a = fa + ba * oneMinusFa;
      uint32_t si = idx << 2;
      uint32_t r = (uint32_t)__builtin_floor(((double)front[si] * fa + (double)back[si] * ba * oneMinusFa) / a + 0.5);
      uint32_t g = (uint32_t)__builtin_floor(((double)front[si + 1] * fa + (double)back[si + 1] * ba * oneMinusFa) / a + 0.5);
      uint32_t b = (uint32_t)__builtin_floor(((double)front[si + 2] * fa + (double)back[si + 2] * ba * oneMinusFa) / a + 0.5);
      uint32_t oa = (uint32_t)__builtin_floor(a * 255.0 + 0.5);
      d32[idx] = r | (g << 8) | (b << 16) | (oa << 24);
    }
  }
  for (; p < num_pixels; p++) {
    uint32_t fv = f32[p];
    uint32_t bv = b32[p];
    uint32_t faByte = fv >> 24;
    uint32_t baByte = bv >> 24;
    if ((faByte | baByte) == 0u) { d32[p] = 0u; continue; }
    if (faByte == 255u || baByte == 0u) { d32[p] = fv; continue; }
    if (faByte == 0u) { d32[p] = bv; continue; }
    double fa = (double)faByte / 255.0;
    double ba = (double)baByte / 255.0;
    double oneMinusFa = 1.0 - fa;
    double a = fa + ba * oneMinusFa;
    uint32_t si = p << 2;
    uint32_t r = (uint32_t)__builtin_floor(((double)front[si] * fa + (double)back[si] * ba * oneMinusFa) / a + 0.5);
    uint32_t g = (uint32_t)__builtin_floor(((double)front[si + 1] * fa + (double)back[si + 1] * ba * oneMinusFa) / a + 0.5);
    uint32_t b = (uint32_t)__builtin_floor(((double)front[si + 2] * fa + (double)back[si + 2] * ba * oneMinusFa) / a + 0.5);
    uint32_t oa = (uint32_t)__builtin_floor(a * 255.0 + 0.5);
    d32[p] = r | (g << 8) | (b << 16) | (oa << 24);
  }
}

/* ============================================================================
 * 8. SIMD128 Stereo 16-bit PCM WAV Encoder (Exact IEEE-754 Parity)
 * ========================================================================== */
EXPORT void wasm_encode_wav_pcm16(const float *L, const float *R, uint32_t n, int16_t *out, int32_t reject_inf) {
  const v128_t vAbsMask = wasm_i32x4_splat(0x7FFFFFFF);
  const v128_t vInfBits = wasm_i32x4_splat(0x7F800000);
  const v128_t vNegOneF = wasm_f32x4_splat(-1.0f);
  const v128_t vOneF = wasm_f32x4_splat(1.0f);
  const v128_t vZeroD = wasm_f64x2_splat(0.0);
  const v128_t v32768 = wasm_f64x2_splat(32768.0);
  const v128_t v32767 = wasm_f64x2_splat(32767.0);
  const v128_t vBias = wasm_f64x2_splat(32768.5);
  const v128_t vSubI = wasm_i32x4_splat(32768);

  uint32_t i = 0;
  for (; i + 4u <= n; i += 4u) {
    v128_t vl = wasm_v128_load(L + i);
    v128_t vr = wasm_v128_load(R + i);

    v128_t ml = reject_inf
      ? wasm_i32x4_lt(wasm_v128_and(vl, vAbsMask), vInfBits)
      : wasm_f32x4_eq(vl, vl);
    v128_t mr = reject_inf
      ? wasm_i32x4_lt(wasm_v128_and(vr, vAbsMask), vInfBits)
      : wasm_f32x4_eq(vr, vr);

    vl = wasm_f32x4_min(vOneF, wasm_f32x4_max(vNegOneF, wasm_v128_and(vl, ml)));
    vr = wasm_f32x4_min(vOneF, wasm_f32x4_max(vNegOneF, wasm_v128_and(vr, mr)));

    v128_t l0 = wasm_f64x2_promote_low_f32x4(vl);
    v128_t l1 = wasm_f64x2_promote_low_f32x4(wasm_i32x4_shuffle(vl, vl, 2, 3, 2, 3));
    v128_t r0 = wasm_f64x2_promote_low_f32x4(vr);
    v128_t r1 = wasm_f64x2_promote_low_f32x4(wasm_i32x4_shuffle(vr, vr, 2, 3, 2, 3));

    v128_t sl0 = wasm_f64x2_mul(l0, wasm_v128_bitselect(v32768, v32767, wasm_f64x2_lt(l0, vZeroD)));
    v128_t sl1 = wasm_f64x2_mul(l1, wasm_v128_bitselect(v32768, v32767, wasm_f64x2_lt(l1, vZeroD)));
    v128_t sr0 = wasm_f64x2_mul(r0, wasm_v128_bitselect(v32768, v32767, wasm_f64x2_lt(r0, vZeroD)));
    v128_t sr1 = wasm_f64x2_mul(r1, wasm_v128_bitselect(v32768, v32767, wasm_f64x2_lt(r1, vZeroD)));

    v128_t il0 = wasm_i32x4_sub(wasm_i32x4_trunc_sat_f64x2_zero(wasm_f64x2_add(sl0, vBias)), vSubI);
    v128_t il1 = wasm_i32x4_sub(wasm_i32x4_trunc_sat_f64x2_zero(wasm_f64x2_add(sl1, vBias)), vSubI);
    v128_t ir0 = wasm_i32x4_sub(wasm_i32x4_trunc_sat_f64x2_zero(wasm_f64x2_add(sr0, vBias)), vSubI);
    v128_t ir1 = wasm_i32x4_sub(wasm_i32x4_trunc_sat_f64x2_zero(wasm_f64x2_add(sr1, vBias)), vSubI);

    v128_t p0 = wasm_i32x4_shuffle(il0, ir0, 0, 4, 1, 5);
    v128_t p1 = wasm_i32x4_shuffle(il1, ir1, 0, 4, 1, 5);
    v128_t packed = wasm_i16x8_narrow_i32x4(p0, p1);
    wasm_v128_store(out + (i << 1), packed);
  }

  for (; i < n; i++) {
    double sl = (double)L[i];
    double sr = (double)R[i];
    if (reject_inf) {
      if (!(sl == sl && sl > -1e300 && sl < 1e300)) sl = 0.0;
      else if (sl < -1.0) sl = -1.0; else if (sl > 1.0) sl = 1.0;
      if (!(sr == sr && sr > -1e300 && sr < 1e300)) sr = 0.0;
      else if (sr < -1.0) sr = -1.0; else if (sr > 1.0) sr = 1.0;
    } else {
      if (!(sl >= -1.0 && sl <= 1.0)) sl = sl < -1.0 ? -1.0 : (sl > 1.0 ? 1.0 : 0.0);
      if (!(sr >= -1.0 && sr <= 1.0)) sr = sr < -1.0 ? -1.0 : (sr > 1.0 ? 1.0 : 0.0);
    }
    double vl = sl < 0.0 ? sl * 32768.0 : sl * 32767.0;
    double vr = sr < 0.0 ? sr * 32768.0 : sr * 32767.0;
    out[i << 1] = (int16_t)((int32_t)(vl + 32768.5) - 32768);
    out[(i << 1) + 1u] = (int16_t)((int32_t)(vr + 32768.5) - 32768);
  }
}
