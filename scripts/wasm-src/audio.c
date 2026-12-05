/*
 * WebAssembly SIMD128 Procedural Audio DSP Kernel for Anormal VFX Pix (v5 Vertical 4-Lane SIMD)
 * - Zero-shuffle pure vertical SIMD128 (f32x4):
 *     * 4-stripe vertical SIMD layer synthesizer (pink + brown + decoupled SVF + all materials)
 *     * [La, Ra, Lb, Rb] 2-half stereo vertical SIMD + transpose4x4 for earlySpace+DC,
 *       mixSubCoreBus+DC, mixDrySubBoost+DC, biquadStereo, colorFire, colorVoid, sweptWhoosh
 *     * 8-wide Chebyshev soft-limiter, 4-wide transposed modal ring / cross flare /
 *       chest kick / sub cannon, 4-wide stamp mix (pitch=1 & resampled), envelope bed,
 *       FBM erosion, and SIMD128 PCM16 stereo encoder.
 * - Dual-chain scalar f32 ILP where fastest (crossoverSplit, combStereo, colorIce, colorHoly).
 *
 * Compiled with:
 *   zig cc -target wasm32-freestanding -O3 -msimd128 -nostdlib \
 *     -Wl,--no-entry -Wl,--export-dynamic -Wl,--strip-all -Wl,-z,stack-size=65536
 */
#include <stdint.h>
#include <wasm_simd128.h>

#define AUDIO_EXPORT(name) __attribute__((export_name(name)))
#define PI_D 3.14159265358979323846
#define TWO_PI_D 6.28318530717958647692
#define HALF_PI_D 1.57079632679489661923
#define INV_HALF_PI_D 0.63661977236758134308
#define INV_2_32_D (1.0 / 4294967296.0)
#define INV_2_32_F 2.3283064365386963e-10f
#define TWO_OVER_2_32_F 4.6566128730773926e-10f
#define SIN_LUT_MASK 4095
#define SIN_LUT_SCALE_D (4096.0 / TWO_PI_D)
#define TANH_LUT_SCALE_F (4095.0f / 8.0f)
#define HASH1_SIZE 4096
#define POW_N 2048

/* Degree-9 Chebyshev minimax odd polynomial coefficients for tanh(x) on [-1.46, 1.46] */
#define TANH_C1 0.9994074530514
#define TANH_C3 -0.327265534357
#define TANH_C5 0.1150612245833
#define TANH_C7 -0.02920222553143
#define TANH_C9 0.003540241769982

extern unsigned char __heap_base;

/* Bound LUT and control pointers (initialized once from JS via set_luts) */
static const float *g_tanh_lut = 0;
static const float *g_sin_lut = 0;
static const double *g_hash1_lut = 0;
static const double *g_pow072_lut = 0;
static const double *g_pow082_lut = 0;
static float *g_comb1L = 0;
static float *g_comb1R = 0;
static float *g_comb2L = 0;
static float *g_comb2R = 0;
static double *g_syn_state = 0;
static double *g_out_stats = 0;

/* =========================================================================
 * IEEE-754 Finite Checks & High-Precision Freestanding Math (err < 1e-12)
 * ========================================================================= */

static inline int is_finite_f64(double x) {
  union { double d; uint64_t u; } v;
  v.d = x;
  return (v.u & 0x7ff0000000000000ULL) != 0x7ff0000000000000ULL;
}

static inline int is_finite_f32(float x) {
  union { float f; uint32_t u; } v;
  v.f = x;
  return (v.u & 0x7f800000U) != 0x7f800000U;
}

static inline double w_floor(double x) { return __builtin_floor(x); }
static inline double w_ceil(double x) { return __builtin_ceil(x); }
static inline double w_fabs(double x) { return __builtin_fabs(x); }
static inline float w_fabsf(float x) { return __builtin_fabsf(x); }
static inline double w_sqrt(double x) { return __builtin_sqrt(x); }

static inline double clamp_d(double v, double lo, double hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

static inline float clamp_f(float v, float lo, float hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

static __attribute__((noinline)) void w_sincos(double x, double *out_s, double *out_c) {
  double qd = w_floor(x * INV_HALF_PI_D + 0.5);
  int64_t k = (int64_t)qd;
  double r = (x - qd * 1.57079632673412561417e+00) - qd * 6.07710050650619224932e-11;
  double r2 = r * r;
  double s = r * (1.0 - r2 * (0.16666666666666665741 - r2 * (0.00833333333333333322
             - r2 * (0.00019841269841269841 - r2 * (2.75573192239858925e-6
             - r2 * 2.50521083854417202e-8)))));
  double c = 1.0 - r2 * (0.5 - r2 * (0.04166666666666666435 - r2 * (0.00138888888888888894
             - r2 * (2.48015873015873016e-5 - r2 * 2.75573192239858925e-7))));
  switch (k & 3) {
    case 0: *out_s = s; *out_c = c; break;
    case 1: *out_s = c; *out_c = -s; break;
    case 2: *out_s = -s; *out_c = -c; break;
    default: *out_s = -c; *out_c = s; break;
  }
}

static inline double w_sin(double x) {
  double s, c;
  w_sincos(x, &s, &c);
  return s;
}

static inline double fast_sin_small(double x) {
  double x2 = x * x;
  return x * (1.0 - x2 * (0.16666666666666666 - x2 * (0.008333333333333333
         - x2 * (0.0001984126984126984 - x2 * 2.7557319223985893e-6))));
}

static inline double fast_cos_small(double x) {
  double x2 = x * x;
  return 1.0 - x2 * (0.5 - x2 * (0.041666666666666664 - x2 * (0.001388888888888889
         - x2 * 2.48015873015873e-5)));
}

static inline void fast_sincos_q1(double x, double *out_s, double *out_c) {
  /* Exact to < 1e-11 for x in [0, PI/2] */
  if (x <= 0.7853981633974483) {
    *out_s = fast_sin_small(x);
    *out_c = fast_cos_small(x);
  } else {
    double r = HALF_PI_D - x;
    *out_c = fast_sin_small(r);
    *out_s = fast_cos_small(r);
  }
}

static inline void transpose4x4_f32(v128_t *r0, v128_t *r1, v128_t *r2, v128_t *r3) {
  v128_t t0 = wasm_i32x4_shuffle(*r0, *r1, 0, 4, 1, 5);
  v128_t t1 = wasm_i32x4_shuffle(*r0, *r1, 2, 6, 3, 7);
  v128_t t2 = wasm_i32x4_shuffle(*r2, *r3, 0, 4, 1, 5);
  v128_t t3 = wasm_i32x4_shuffle(*r2, *r3, 2, 6, 3, 7);
  *r0 = wasm_i32x4_shuffle(t0, t2, 0, 1, 4, 5);
  *r1 = wasm_i32x4_shuffle(t0, t2, 2, 3, 6, 7);
  *r2 = wasm_i32x4_shuffle(t1, t3, 0, 1, 4, 5);
  *r3 = wasm_i32x4_shuffle(t1, t3, 2, 3, 6, 7);
}

static inline int vec_all_finite_f32x4(v128_t v) {
  return is_finite_f32(wasm_f32x4_extract_lane(v, 0))
      && is_finite_f32(wasm_f32x4_extract_lane(v, 1))
      && is_finite_f32(wasm_f32x4_extract_lane(v, 2))
      && is_finite_f32(wasm_f32x4_extract_lane(v, 3));
}

static inline v128_t sanitize_finite_f32x4(v128_t x) {
  return wasm_v128_and(x, wasm_f32x4_lt(wasm_f32x4_abs(x), wasm_f32x4_splat(__builtin_inff())));
}

static __attribute__((noinline)) double w_exp(double x) {
  if (x < -709.0) return 0.0;
  if (x > 709.0) return 1.7976931348623157e+308;
  double kd = w_floor(x * 1.44269504088896340736 + 0.5);
  int k = (int)kd;
  double r = (x - kd * 0.69314718036912381649) - kd * 1.90821492927058770002e-10;
  double p = 1.0 + r * (1.0 + r * (0.5 + r * (0.16666666666666666
             + r * (0.041666666666666664 + r * (0.008333333333333333
             + r * (0.0013888888888888889 + r * 0.0001984126984126984))))));
  union { double d; uint64_t u; } scale;
  scale.u = (uint64_t)(k + 1023) << 52;
  return p * scale.d;
}

static __attribute__((noinline)) double w_log(double x) {
  if (!(x > 0.0)) return -709.0;
  union { double d; uint64_t u; } v;
  v.d = x;
  int e = (int)((v.u >> 52) & 0x7ffU) - 1023;
  v.u = (v.u & 0x000fffffffffffffULL) | 0x3ff0000000000000ULL;
  double m = v.d;
  if (m > 1.4142135623730951) { m *= 0.5; e += 1; }
  double t = (m - 1.0) / (m + 1.0);
  double t2 = t * t;
  double poly = 1.0 + t2 * (0.33333333333333331 + t2 * (0.2
                + t2 * (0.14285714285714285 + t2 * (0.1111111111111111
                + t2 * (0.09090909090909091 + t2 * 0.07692307692307693)))));
  return (double)e * 0.69314718055994530942 + 2.0 * t * poly;
}

static inline double w_pow(double x, double y) {
  if (y == 0.0) return 1.0;
  if (!(x > 0.0)) return 0.0;
  return w_exp(y * w_log(x));
}

static __attribute__((noinline)) double w_tanh(double x) {
  if (x != x) return 0.0;
  if (x >= 19.0) return 1.0;
  if (x <= -19.0) return -1.0;
  double e2x = w_exp(2.0 * x);
  return (e2x - 1.0) / (e2x + 1.0);
}

static inline float fast_tanh_f(float x) {
  if (x >= -3.0f && x <= 3.0f) {
    float x2 = x * x;
    return (x * (945.0f + x2 * (105.0f + x2))) / (945.0f + x2 * (420.0f + x2 * 15.0f));
  }
  if (x > 6.0f) return 1.0f;
  if (x < -6.0f) return -1.0f;
  return (float)w_tanh((double)x);
}

static inline v128_t fast_tanh_f32x4(v128_t x) {
  x = wasm_v128_and(x, wasm_f32x4_eq(x, x));
  v128_t xc = wasm_f32x4_pmax(wasm_f32x4_splat(-3.4f), wasm_f32x4_pmin(wasm_f32x4_splat(3.4f), x));
  v128_t x2 = wasm_f32x4_mul(xc, xc);
  v128_t num = wasm_f32x4_mul(xc, wasm_f32x4_add(wasm_f32x4_splat(945.0f), wasm_f32x4_mul(x2, wasm_f32x4_add(wasm_f32x4_splat(105.0f), x2))));
  v128_t den = wasm_f32x4_add(wasm_f32x4_splat(945.0f), wasm_f32x4_mul(x2, wasm_f32x4_add(wasm_f32x4_splat(420.0f), wasm_f32x4_mul(x2, wasm_f32x4_splat(15.0f)))));
  return wasm_f32x4_div(num, den);
}

static inline float tanh_lut_f(float x) {
  if (x <= -4.0f) return -1.0f;
  if (x >= 4.0f) return 1.0f;
  return g_tanh_lut[(int)((x + 4.0f) * TANH_LUT_SCALE_F)];
}

static inline uint32_t rng_next_u32(uint32_t *state) {
  uint32_t a = *state + 0x6d2b79f5U;
  *state = a;
  uint32_t t = (a ^ (a >> 15)) * (1U | a);
  t = (t + ((t ^ (t >> 7)) * (61U | t))) ^ t;
  return t ^ (t >> 14);
}

static inline float rng_next_f32(uint32_t *state) {
  return (float)rng_next_u32(state) * INV_2_32_F;
}

static inline float rng_next_pm1_f32(uint32_t *state) {
  return (float)rng_next_u32(state) * TWO_OVER_2_32_F - 1.0f;
}

static inline v128_t rng_next_u32x4(v128_t *vstate) {
  v128_t a = wasm_i32x4_add(*vstate, wasm_i32x4_splat(0x6d2b79f5));
  *vstate = a;
  v128_t t = wasm_i32x4_mul(wasm_v128_xor(a, wasm_u32x4_shr(a, 15)), wasm_v128_or(wasm_i32x4_splat(1), a));
  t = wasm_v128_xor(wasm_i32x4_add(t, wasm_i32x4_mul(wasm_v128_xor(t, wasm_u32x4_shr(t, 7)), wasm_v128_or(wasm_i32x4_splat(61), t))), t);
  return wasm_v128_xor(t, wasm_u32x4_shr(t, 14));
}

static inline v128_t rng_next_u32x4_step(v128_t *vstate, v128_t vstep) {
  v128_t a = wasm_i32x4_add(*vstate, vstep);
  *vstate = a;
  v128_t t = wasm_i32x4_mul(wasm_v128_xor(a, wasm_u32x4_shr(a, 15)), wasm_v128_or(wasm_i32x4_splat(1), a));
  t = wasm_v128_xor(wasm_i32x4_add(t, wasm_i32x4_mul(wasm_v128_xor(t, wasm_u32x4_shr(t, 7)), wasm_v128_or(wasm_i32x4_splat(61), t))), t);
  return wasm_v128_xor(t, wasm_u32x4_shr(t, 14));
}

static inline v128_t rng_next_pm1_f32x4(v128_t *vstate) {
  v128_t u = rng_next_u32x4(vstate);
  return wasm_f32x4_sub(wasm_f32x4_mul(wasm_f32x4_convert_u32x4(u), wasm_f32x4_splat(TWO_OVER_2_32_F)), wasm_f32x4_splat(1.0f));
}

static inline v128_t rng_next_pm1_f32x4_step2(v128_t *vstate) {
  v128_t u = rng_next_u32x4_step(vstate, wasm_i32x4_splat((int32_t)(0x6d2b79f5U * 2U)));
  return wasm_f32x4_sub(wasm_f32x4_mul(wasm_f32x4_convert_u32x4(u), wasm_f32x4_splat(TWO_OVER_2_32_F)), wasm_f32x4_splat(1.0f));
}

static inline double hash1_fallback(int n) {
  double x = w_sin((double)n * 127.1 + 311.7) * 43758.5453;
  return x - w_floor(x);
}

static __attribute__((noinline)) double fbm1_d(double x) {
  const double *lut = g_hash1_lut;
  double sum = 0.0;
  int i = (int)w_floor(x);
  double f = x - (double)i;
  double u = f * f * (3.0 - 2.0 * f);
  double h0 = (i >= 0 && i < HASH1_SIZE - 1) ? lut[i] : hash1_fallback(i);
  double h1 = (i >= 0 && i < HASH1_SIZE - 1) ? lut[i + 1] : hash1_fallback(i + 1);
  sum += 0.5 * (h0 + (h1 - h0) * u);

  double xf = x * 2.03;
  i = (int)w_floor(xf); f = xf - (double)i; u = f * f * (3.0 - 2.0 * f);
  h0 = (i >= 0 && i < HASH1_SIZE - 1) ? lut[i] : hash1_fallback(i);
  h1 = (i >= 0 && i < HASH1_SIZE - 1) ? lut[i + 1] : hash1_fallback(i + 1);
  sum += 0.25 * (h0 + (h1 - h0) * u);

  xf = x * 4.1209;
  i = (int)w_floor(xf); f = xf - (double)i; u = f * f * (3.0 - 2.0 * f);
  h0 = (i >= 0 && i < HASH1_SIZE - 1) ? lut[i] : hash1_fallback(i);
  h1 = (i >= 0 && i < HASH1_SIZE - 1) ? lut[i + 1] : hash1_fallback(i + 1);
  sum += 0.125 * (h0 + (h1 - h0) * u);

  xf = x * 8.365427;
  i = (int)w_floor(xf); f = xf - (double)i; u = f * f * (3.0 - 2.0 * f);
  h0 = (i >= 0 && i < HASH1_SIZE - 1) ? lut[i] : hash1_fallback(i);
  h1 = (i >= 0 && i < HASH1_SIZE - 1) ? lut[i + 1] : hash1_fallback(i + 1);
  sum += 0.0625 * (h0 + (h1 - h0) * u);
  return sum;
}

static inline double lut_pow_from_sqrt(const double *lut, double u) {
  if (!(u > 0.0)) return 0.0;
  if (u >= 1.0) return lut[POW_N];
  double p = u * (double)POW_N;
  int i = (int)p;
  return lut[i] + (lut[i + 1] - lut[i]) * (p - (double)i);
}

static inline float hmax_f32x4(v128_t v) {
  float a = wasm_f32x4_extract_lane(v, 0), b = wasm_f32x4_extract_lane(v, 1);
  float c = wasm_f32x4_extract_lane(v, 2), d = wasm_f32x4_extract_lane(v, 3);
  float m0 = a > b ? a : b, m1 = c > d ? c : d;
  return m0 > m1 ? m0 : m1;
}

/* =========================================================================
 * Setup Exports
 * ========================================================================= */

AUDIO_EXPORT("heap_base")
uint32_t heap_base(void) {
  return (uint32_t)(uintptr_t)&__heap_base;
}

AUDIO_EXPORT("set_luts")
void set_luts(
  const float *tanh_lut,
  const float *sin_lut,
  const double *hash1_lut,
  const double *pow072_lut,
  const double *pow082_lut,
  float *comb_bufs,
  double *syn_state,
  double *out_stats
) {
  g_tanh_lut = tanh_lut;
  g_sin_lut = sin_lut;
  g_hash1_lut = hash1_lut;
  g_pow072_lut = pow072_lut;
  g_pow082_lut = pow082_lut;
  g_comb1L = comb_bufs;
  g_comb1R = comb_bufs + 2048;
  g_comb2L = comb_bufs + 4096;
  g_comb2R = comb_bufs + 6144;
  g_syn_state = syn_state;
  g_out_stats = out_stats;
}

/* =========================================================================
 * 1. Early Reflection Space + 3200Hz LP + DC Blocker + Peak Scan
 *    4-chain scalar ILP (half A + half B, L & R) — ZERO vector shuffles!
 *    Exact per-sample f64 guarded fallback if any NaN/Inf detected!
 * ========================================================================= */

static __attribute__((noinline)) double early_space_guarded_f64(
  const float *srcL, const float *srcR, float *dstL, float *dstR,
  int s0, int s1, double wetGain,
  int tL0, int tL1, int tL2, int tR0, int tR1, int tR2,
  double b0, double b1, double b2, double a1, double a2
) {
  double zL1 = 0, zL2 = 0, zR1 = 0, zR2 = 0;
  double xL1 = 0, yL1 = 0, xR1 = 0, yR1 = 0;
  double peak = 0;
  int preEnd = (tR2 < s1 - s0) ? (s0 + tR2) : s1;
  for (int i = s0; i < preEnd; i++) {
    int rel = i - s0;
    double inL = (double)srcL[i], inR = (double)srcR[i];
    double sL = 0, sR = 0;
    if (rel >= tL0) {
      sL = (double)srcR[i - tL0] * 0.52;
      if (rel >= tL1) {
        sL += (double)srcR[i - tL1] * 0.34;
        if (rel >= tL2) sL += (double)srcR[i - tL2] * 0.20;
      }
    }
    if (rel >= tR0) {
      sR = (double)srcL[i - tR0] * 0.52;
      if (rel >= tR1) sR += (double)srcL[i - tR1] * 0.34;
    }
    double yL = b0 * sL + zL1; zL1 = b1 * sL - a1 * yL + zL2; zL2 = b2 * sL - a2 * yL;
    double wL = inL + yL * wetGain;
    if (!is_finite_f64(wL)) { wL = 0.0; if (!is_finite_f64(yL)) { zL1 = 0.0; zL2 = 0.0; } }
    double dL = wL - xL1 + 0.996 * yL1; xL1 = wL; yL1 = dL; dstL[i] = (float)dL;

    double yR = b0 * sR + zR1; zR1 = b1 * sR - a1 * yR + zR2; zR2 = b2 * sR - a2 * yR;
    double wR = inR + yR * wetGain;
    if (!is_finite_f64(wR)) { wR = 0.0; if (!is_finite_f64(yR)) { zR1 = 0.0; zR2 = 0.0; } }
    double dR = wR - xR1 + 0.996 * yR1; xR1 = wR; yR1 = dR; dstR[i] = (float)dR;

    double al = w_fabs(dL), ar = w_fabs(dR);
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
  }
  for (int i = preEnd; i < s1; i++) {
    double inL = (double)srcL[i], inR = (double)srcR[i];
    double sL = (double)srcR[i - tL0] * 0.52 + (double)srcR[i - tL1] * 0.34 + (double)srcR[i - tL2] * 0.20;
    double yL = b0 * sL + zL1; zL1 = b1 * sL - a1 * yL + zL2; zL2 = b2 * sL - a2 * yL;
    double wL = inL + yL * wetGain;
    if (!is_finite_f64(wL)) { wL = 0.0; if (!is_finite_f64(yL)) { zL1 = 0.0; zL2 = 0.0; } }
    double dL = wL - xL1 + 0.996 * yL1; xL1 = wL; yL1 = dL; dstL[i] = (float)dL;

    double sR = (double)srcL[i - tR0] * 0.52 + (double)srcL[i - tR1] * 0.34 + (double)srcL[i - tR2] * 0.20;
    double yR = b0 * sR + zR1; zR1 = b1 * sR - a1 * yR + zR2; zR2 = b2 * sR - a2 * yR;
    double wR = inR + yR * wetGain;
    if (!is_finite_f64(wR)) { wR = 0.0; if (!is_finite_f64(yR)) { zR1 = 0.0; zR2 = 0.0; } }
    double dR = wR - xR1 + 0.996 * yR1; xR1 = wR; yR1 = dR; dstR[i] = (float)dR;

    double al = w_fabs(dL), ar = w_fabs(dR);
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
  }
  return peak;
}

AUDIO_EXPORT("early_space_dc_block_f32")
double early_space_dc_block_f32(
  const float *srcL, const float *srcR,
  float *dstL, float *dstR,
  int s0, int s1, double wetGain,
  int tL0, int tL1, int tL2,
  int tR0, int tR1, int tR2,
  double b0d, double b1d, double b2d, double a1d, double a2d
) {
  if (s0 < 0 || s0 >= s1 || tL0 < 0 || tL1 < tL0 || tL2 < tL1 || tR0 < 0 || tR1 < tR0 || tR2 < tR1 || tR2 < tL2) return 0.0;
  const float b0 = (float)b0d, b1 = (float)b1d, b2 = (float)b2d, a1 = (float)a1d, a2 = (float)a2d;
  const float wg = (float)wetGain;
  float zL1 = 0.0f, zL2 = 0.0f, zR1 = 0.0f, zR2 = 0.0f;
  float xL1 = 0.0f, yL1 = 0.0f, xR1 = 0.0f, yR1 = 0.0f;
  float peak = 0.0f;

  int preEnd = (tR2 < s1 - s0) ? (s0 + tR2) : s1;
  for (int i = s0; i < preEnd; i++) {
    int rel = i - s0;
    float sL = 0.0f, sR = 0.0f;
    if (rel >= tL0) {
      sL = srcR[i - tL0] * 0.52f;
      if (rel >= tL1) {
        sL += srcR[i - tL1] * 0.34f;
        if (rel >= tL2) sL += srcR[i - tL2] * 0.20f;
      }
    }
    if (rel >= tR0) {
      sR = srcL[i - tR0] * 0.52f;
      if (rel >= tR1) sR += srcL[i - tR1] * 0.34f;
    }
    float yL = b0 * sL + zL1; zL1 = b1 * sL - a1 * yL + zL2; zL2 = b2 * sL - a2 * yL;
    float wL = srcL[i] + yL * wg;
    float dL = wL - xL1 + 0.996f * yL1; xL1 = wL; yL1 = dL; dstL[i] = dL;

    float yR = b0 * sR + zR1; zR1 = b1 * sR - a1 * yR + zR2; zR2 = b2 * sR - a2 * yR;
    float wR = srcR[i] + yR * wg;
    float dR = wR - xR1 + 0.996f * yR1; xR1 = wR; yR1 = dR; dstR[i] = dR;

    float al = w_fabsf(dL), ar = w_fabsf(dR);
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
  }

  int span = s1 - preEnd;
  if (span >= 8192) {
    /* [La, Ra, Lb, Rb] 4-lane vertical SIMD128 with 2048-sample exact warmup on half B */
    int h = (span >> 1) & ~3;
    int mid = preEnd + h;
    float zL1b = 0.0f, zL2b = 0.0f, zR1b = 0.0f, zR2b = 0.0f;
    float xL1b = 0.0f, yL1b = 0.0f, xR1b = 0.0f, yR1b = 0.0f;
    int warm0 = mid - 2048;
    if (warm0 < preEnd) warm0 = preEnd;
    for (int i = warm0; i < mid; i++) {
      float sL = srcR[i - tL0] * 0.52f + srcR[i - tL1] * 0.34f + srcR[i - tL2] * 0.20f;
      float sR = srcL[i - tR0] * 0.52f + srcL[i - tR1] * 0.34f + srcL[i - tR2] * 0.20f;
      float yL = b0 * sL + zL1b; zL1b = b1 * sL - a1 * yL + zL2b; zL2b = b2 * sL - a2 * yL;
      float yR = b0 * sR + zR1b; zR1b = b1 * sR - a1 * yR + zR2b; zR2b = b2 * sR - a2 * yR;
      float wL = srcL[i] + yL * wg, wR = srcR[i] + yR * wg;
      float dL = wL - xL1b + 0.996f * yL1b; xL1b = wL; yL1b = dL;
      float dR = wR - xR1b + 0.996f * yR1b; xR1b = wR; yR1b = dR;
    }

    const v128_t vc52 = wasm_f32x4_splat(0.52f);
    const v128_t vc34 = wasm_f32x4_splat(0.34f);
    const v128_t vc20 = wasm_f32x4_splat(0.20f);
    const v128_t vb0 = wasm_f32x4_splat(b0), vb1 = wasm_f32x4_splat(b1), vb2 = wasm_f32x4_splat(b2);
    const v128_t va1 = wasm_f32x4_splat(a1), va2 = wasm_f32x4_splat(a2);
    const v128_t vwg = wasm_f32x4_splat(wg), v996 = wasm_f32x4_splat(0.996f);

    v128_t vz1 = wasm_f32x4_make(zL1, zR1, zL1b, zR1b);
    v128_t vz2 = wasm_f32x4_make(zL2, zR2, zL2b, zR2b);
    v128_t vx1 = wasm_f32x4_make(xL1, xR1, xL1b, xR1b);
    v128_t vy1 = wasm_f32x4_make(yL1, yR1, yL1b, yR1b);
    v128_t vpk = wasm_f32x4_splat(peak);

    for (int k = 0; k < h; k += 4) {
      int ia = preEnd + k, ib = mid + k;
      v128_t s0 = wasm_f32x4_add(wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(srcR + ia - tL0), vc52), wasm_f32x4_mul(wasm_v128_load(srcR + ia - tL1), vc34)), wasm_f32x4_mul(wasm_v128_load(srcR + ia - tL2), vc20));
      v128_t s1v = wasm_f32x4_add(wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(srcL + ia - tR0), vc52), wasm_f32x4_mul(wasm_v128_load(srcL + ia - tR1), vc34)), wasm_f32x4_mul(wasm_v128_load(srcL + ia - tR2), vc20));
      v128_t s2 = wasm_f32x4_add(wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(srcR + ib - tL0), vc52), wasm_f32x4_mul(wasm_v128_load(srcR + ib - tL1), vc34)), wasm_f32x4_mul(wasm_v128_load(srcR + ib - tL2), vc20));
      v128_t s3 = wasm_f32x4_add(wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(srcL + ib - tR0), vc52), wasm_f32x4_mul(wasm_v128_load(srcL + ib - tR1), vc34)), wasm_f32x4_mul(wasm_v128_load(srcL + ib - tR2), vc20));
      transpose4x4_f32(&s0, &s1v, &s2, &s3);

      v128_t in0 = wasm_v128_load(srcL + ia), in1 = wasm_v128_load(srcR + ia);
      v128_t in2 = wasm_v128_load(srcL + ib), in3 = wasm_v128_load(srcR + ib);
      transpose4x4_f32(&in0, &in1, &in2, &in3);

      v128_t d0, d1, d2, d3, vy, vw, vd;
      #define ES_VSTEP(SV, INV, OUTV) do { \
        vy = wasm_f32x4_add(wasm_f32x4_mul(vb0, SV), vz1); \
        vz1 = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vb1, SV), wasm_f32x4_mul(va1, vy)), vz2); \
        vz2 = wasm_f32x4_sub(wasm_f32x4_mul(vb2, SV), wasm_f32x4_mul(va2, vy)); \
        vw = wasm_f32x4_add(INV, wasm_f32x4_mul(vy, vwg)); \
        vd = wasm_f32x4_add(wasm_f32x4_sub(vw, vx1), wasm_f32x4_mul(v996, vy1)); \
        vx1 = vw; vy1 = vd; OUTV = vd; \
        vpk = wasm_f32x4_pmax(vpk, wasm_f32x4_abs(vd)); \
      } while (0)
      ES_VSTEP(s0, in0, d0);
      ES_VSTEP(s1v, in1, d1);
      ES_VSTEP(s2, in2, d2);
      ES_VSTEP(s3, in3, d3);
      #undef ES_VSTEP

      transpose4x4_f32(&d0, &d1, &d2, &d3);
      wasm_v128_store(dstL + ia, d0);
      wasm_v128_store(dstR + ia, d1);
      wasm_v128_store(dstL + ib, d2);
      wasm_v128_store(dstR + ib, d3);
    }

    peak = hmax_f32x4(vpk);
    zL1b = wasm_f32x4_extract_lane(vz1, 2); zR1b = wasm_f32x4_extract_lane(vz1, 3);
    zL2b = wasm_f32x4_extract_lane(vz2, 2); zR2b = wasm_f32x4_extract_lane(vz2, 3);
    xL1b = wasm_f32x4_extract_lane(vx1, 2); xR1b = wasm_f32x4_extract_lane(vx1, 3);
    yL1b = wasm_f32x4_extract_lane(vy1, 2); yR1b = wasm_f32x4_extract_lane(vy1, 3);

    for (int i = mid + h; i < s1; i++) {
      float sL = srcR[i - tL0] * 0.52f + srcR[i - tL1] * 0.34f + srcR[i - tL2] * 0.20f;
      float sR = srcL[i - tR0] * 0.52f + srcL[i - tR1] * 0.34f + srcL[i - tR2] * 0.20f;
      float yL = b0 * sL + zL1b; zL1b = b1 * sL - a1 * yL + zL2b; zL2b = b2 * sL - a2 * yL;
      float yR = b0 * sR + zR1b; zR1b = b1 * sR - a1 * yR + zR2b; zR2b = b2 * sR - a2 * yR;
      float wL = srcL[i] + yL * wg, wR = srcR[i] + yR * wg;
      float dL = wL - xL1b + 0.996f * yL1b; xL1b = wL; yL1b = dL; dstL[i] = dL;
      float dR = wR - xR1b + 0.996f * yR1b; xR1b = wR; yR1b = dR; dstR[i] = dR;
      float al = w_fabsf(dL), ar = w_fabsf(dR);
      if (al > peak) peak = al;
      if (ar > peak) peak = ar;
    }
    if (__builtin_expect(
      !vec_all_finite_f32x4(vy1) || !vec_all_finite_f32x4(vx1) ||
      !vec_all_finite_f32x4(vz1) || !vec_all_finite_f32x4(vz2) ||
      !is_finite_f32(yL1b) || !is_finite_f32(yR1b) || !is_finite_f32(zL1b) || !is_finite_f32(zR1b) ||
      !is_finite_f32(peak), 0)) {
      return early_space_guarded_f64(srcL, srcR, dstL, dstR, s0, s1, wetGain, tL0, tL1, tL2, tR0, tR1, tR2, b0d, b1d, b2d, a1d, a2d);
    }
    return (double)peak;
  }

  for (int i = preEnd; i < s1; i++) {
    float sL = srcR[i - tL0] * 0.52f + srcR[i - tL1] * 0.34f + srcR[i - tL2] * 0.20f;
    float sR = srcL[i - tR0] * 0.52f + srcL[i - tR1] * 0.34f + srcL[i - tR2] * 0.20f;
    float yL = b0 * sL + zL1; zL1 = b1 * sL - a1 * yL + zL2; zL2 = b2 * sL - a2 * yL;
    float yR = b0 * sR + zR1; zR1 = b1 * sR - a1 * yR + zR2; zR2 = b2 * sR - a2 * yR;
    float wL = srcL[i] + yL * wg, wR = srcR[i] + yR * wg;
    float dL = wL - xL1 + 0.996f * yL1; xL1 = wL; yL1 = dL; dstL[i] = dL;
    float dR = wR - xR1 + 0.996f * yR1; xR1 = wR; yR1 = dR; dstR[i] = dR;
    float al = w_fabsf(dL), ar = w_fabsf(dR);
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
  }
  if (__builtin_expect(!is_finite_f32(yL1) || !is_finite_f32(yR1) || !is_finite_f32(zL1) || !is_finite_f32(zR1) || !is_finite_f32(peak), 0)) {
    return early_space_guarded_f64(srcL, srcR, dstL, dstR, s0, s1, wetGain, tL0, tL1, tL2, tR0, tR1, tR2, b0d, b1d, b2d, a1d, a2d);
  }
  return (double)peak;
}

/* =========================================================================
 * 2. Master Limiter (SIMD128 f32x4 8-Wide Degree-9 Chebyshev + Env/Peaks)
 * ========================================================================= */

AUDIO_EXPORT("master_limit_dc_scan_f32")
double master_limit_dc_scan_f32(float *L, float *R, int n) {
  if (n <= 0) return 0.0;
  float xL1 = 0.0f, yL1 = 0.0f, xR1 = 0.0f, yR1 = 0.0f, pkL = 0.0f, pkR = 0.0f;
  for (int i = 0; i < n; i++) {
    float xL = L[i]; if (!is_finite_f32(xL)) xL = 0.0f;
    float xR = R[i]; if (!is_finite_f32(xR)) xR = 0.0f;
    float dL = xL - xL1 + 0.996f * yL1; xL1 = xL; yL1 = dL; L[i] = dL;
    float dR = xR - xR1 + 0.996f * yR1; xR1 = xR; yR1 = dR; R[i] = dR;
    float al = w_fabsf(dL); if (al > pkL) pkL = al;
    float ar = w_fabsf(dR); if (ar > pkR) pkR = ar;
  }
  return (double)(pkR > pkL ? pkR : pkL);
}

static inline float limit_scalar_sample(
  float x, double xLimSq, double k1, double k3, double k5, double k7, double k9,
  double drive, double ceil
) {
  double xd = (double)x;
  double x2 = xd * xd;
  if (x2 <= xLimSq) {
    double x4 = x2 * x2;
    return (float)(xd * ((k1 + x2 * k3) + x4 * ((k5 + x2 * k7) + x4 * k9)));
  }
  return (float)(w_tanh(xd * drive) * ceil);
}

static inline v128_t eval_poly_f32x4(
  v128_t x, v128_t x2,
  v128_t vk1, v128_t vk3, v128_t vk5, v128_t vk7, v128_t vk9
) {
  v128_t x4 = wasm_f32x4_mul(x2, x2);
  v128_t lo = wasm_f32x4_add(vk1, wasm_f32x4_mul(x2, vk3));
  v128_t hi = wasm_f32x4_add(wasm_f32x4_add(vk5, wasm_f32x4_mul(x2, vk7)), wasm_f32x4_mul(x4, vk9));
  return wasm_f32x4_mul(x, wasm_f32x4_add(lo, wasm_f32x4_mul(x4, hi)));
}

static __attribute__((noinline)) void limit_steady_simd(
  float *L, float *R, int start, int end,
  double k1, double k3, double k5, double k7, double k9,
  double xLimSq, double drive, double ceil,
  int wantEnv, int wantPeaks,
  double *pEnvSum, float *pBarMax
) {
  const v128_t vk1 = wasm_f32x4_splat((float)k1);
  const v128_t vk3 = wasm_f32x4_splat((float)k3);
  const v128_t vk5 = wasm_f32x4_splat((float)k5);
  const v128_t vk7 = wasm_f32x4_splat((float)k7);
  const v128_t vk9 = wasm_f32x4_splat((float)k9);
  const float xLimSqF = xLimSq > 1e8 ? 1e8f : (float)xLimSq;
  const v128_t vXLimSq = wasm_f32x4_splat(xLimSqF);

  v128_t vBarMax = wasm_f32x4_splat(*pBarMax);
  double envSum = *pEnvSum;
  int i = start;

  if (!wantEnv && !wantPeaks) {
    for (; i + 8 <= end; i += 8) {
      v128_t xL0 = wasm_v128_load(L + i), xL1 = wasm_v128_load(L + i + 4);
      v128_t xR0 = wasm_v128_load(R + i), xR1 = wasm_v128_load(R + i + 4);
      v128_t l0sq = wasm_f32x4_mul(xL0, xL0), l1sq = wasm_f32x4_mul(xL1, xL1);
      v128_t r0sq = wasm_f32x4_mul(xR0, xR0), r1sq = wasm_f32x4_mul(xR1, xR1);
      v128_t ok = wasm_v128_and(
        wasm_v128_and(wasm_f32x4_le(l0sq, vXLimSq), wasm_f32x4_le(l1sq, vXLimSq)),
        wasm_v128_and(wasm_f32x4_le(r0sq, vXLimSq), wasm_f32x4_le(r1sq, vXLimSq)));
      if (__builtin_expect(wasm_i32x4_all_true(ok), 1)) {
        wasm_v128_store(L + i, eval_poly_f32x4(xL0, l0sq, vk1, vk3, vk5, vk7, vk9));
        wasm_v128_store(L + i + 4, eval_poly_f32x4(xL1, l1sq, vk1, vk3, vk5, vk7, vk9));
        wasm_v128_store(R + i, eval_poly_f32x4(xR0, r0sq, vk1, vk3, vk5, vk7, vk9));
        wasm_v128_store(R + i + 4, eval_poly_f32x4(xR1, r1sq, vk1, vk3, vk5, vk7, vk9));
      } else {
        for (int j = 0; j < 8; j++) {
          L[i + j] = limit_scalar_sample(L[i + j], xLimSq, k1, k3, k5, k7, k9, drive, ceil);
          R[i + j] = limit_scalar_sample(R[i + j], xLimSq, k1, k3, k5, k7, k9, drive, ceil);
        }
      }
    }
    for (; i < end; i++) {
      L[i] = limit_scalar_sample(L[i], xLimSq, k1, k3, k5, k7, k9, drive, ceil);
      R[i] = limit_scalar_sample(R[i], xLimSq, k1, k3, k5, k7, k9, drive, ceil);
    }
    return;
  }

  if (!wantEnv && wantPeaks) {
    for (; i + 8 <= end; i += 8) {
      v128_t xL0 = wasm_v128_load(L + i), xL1 = wasm_v128_load(L + i + 4);
      v128_t xR0 = wasm_v128_load(R + i), xR1 = wasm_v128_load(R + i + 4);
      v128_t l0sq = wasm_f32x4_mul(xL0, xL0), l1sq = wasm_f32x4_mul(xL1, xL1);
      v128_t r0sq = wasm_f32x4_mul(xR0, xR0), r1sq = wasm_f32x4_mul(xR1, xR1);
      v128_t ok = wasm_v128_and(
        wasm_v128_and(wasm_f32x4_le(l0sq, vXLimSq), wasm_f32x4_le(l1sq, vXLimSq)),
        wasm_v128_and(wasm_f32x4_le(r0sq, vXLimSq), wasm_f32x4_le(r1sq, vXLimSq)));
      v128_t yL0, yL1, yR0, yR1;
      if (__builtin_expect(wasm_i32x4_all_true(ok), 1)) {
        yL0 = eval_poly_f32x4(xL0, l0sq, vk1, vk3, vk5, vk7, vk9);
        yL1 = eval_poly_f32x4(xL1, l1sq, vk1, vk3, vk5, vk7, vk9);
        yR0 = eval_poly_f32x4(xR0, r0sq, vk1, vk3, vk5, vk7, vk9);
        yR1 = eval_poly_f32x4(xR1, r1sq, vk1, vk3, vk5, vk7, vk9);
        wasm_v128_store(L + i, yL0);
        wasm_v128_store(L + i + 4, yL1);
        wasm_v128_store(R + i, yR0);
        wasm_v128_store(R + i + 4, yR1);
      } else {
        for (int j = 0; j < 8; j++) {
          L[i + j] = limit_scalar_sample(L[i + j], xLimSq, k1, k3, k5, k7, k9, drive, ceil);
          R[i + j] = limit_scalar_sample(R[i + j], xLimSq, k1, k3, k5, k7, k9, drive, ceil);
        }
        yL0 = wasm_v128_load(L + i); yL1 = wasm_v128_load(L + i + 4);
        yR0 = wasm_v128_load(R + i); yR1 = wasm_v128_load(R + i + 4);
      }
      v128_t p0 = wasm_f32x4_pmax(wasm_f32x4_abs(yL0), wasm_f32x4_abs(yR0));
      v128_t p1 = wasm_f32x4_pmax(wasm_f32x4_abs(yL1), wasm_f32x4_abs(yR1));
      vBarMax = wasm_f32x4_pmax(vBarMax, wasm_f32x4_pmax(p0, p1));
    }
    for (; i + 4 <= end; i += 4) {
      v128_t xL = wasm_v128_load(L + i), xR = wasm_v128_load(R + i);
      v128_t xL2 = wasm_f32x4_mul(xL, xL), xR2 = wasm_f32x4_mul(xR, xR);
      v128_t ok = wasm_v128_and(wasm_f32x4_le(xL2, vXLimSq), wasm_f32x4_le(xR2, vXLimSq));
      v128_t yL, yR;
      if (__builtin_expect(wasm_i32x4_all_true(ok), 1)) {
        yL = eval_poly_f32x4(xL, xL2, vk1, vk3, vk5, vk7, vk9);
        yR = eval_poly_f32x4(xR, xR2, vk1, vk3, vk5, vk7, vk9);
        wasm_v128_store(L + i, yL);
        wasm_v128_store(R + i, yR);
      } else {
        for (int j = 0; j < 4; j++) {
          L[i + j] = limit_scalar_sample(L[i + j], xLimSq, k1, k3, k5, k7, k9, drive, ceil);
          R[i + j] = limit_scalar_sample(R[i + j], xLimSq, k1, k3, k5, k7, k9, drive, ceil);
        }
        yL = wasm_v128_load(L + i); yR = wasm_v128_load(R + i);
      }
      vBarMax = wasm_f32x4_pmax(vBarMax, wasm_f32x4_pmax(wasm_f32x4_abs(yL), wasm_f32x4_abs(yR)));
    }
    float barMax = hmax_f32x4(vBarMax);
    for (; i < end; i++) {
      float yL = limit_scalar_sample(L[i], xLimSq, k1, k3, k5, k7, k9, drive, ceil);
      float yR = limit_scalar_sample(R[i], xLimSq, k1, k3, k5, k7, k9, drive, ceil);
      L[i] = yL; R[i] = yR;
      float al = w_fabsf(yL), ar = w_fabsf(yR);
      if (al > barMax) barMax = al;
      if (ar > barMax) barMax = ar;
    }
    *pBarMax = barMax;
    return;
  }

  v128_t vEnvAcc = wasm_f32x4_splat(0.0f);
  for (; i + 8 <= end; i += 8) {
    v128_t xL0 = wasm_v128_load(L + i), xL1 = wasm_v128_load(L + i + 4);
    v128_t xR0 = wasm_v128_load(R + i), xR1 = wasm_v128_load(R + i + 4);
    v128_t l0sq = wasm_f32x4_mul(xL0, xL0), l1sq = wasm_f32x4_mul(xL1, xL1);
    v128_t r0sq = wasm_f32x4_mul(xR0, xR0), r1sq = wasm_f32x4_mul(xR1, xR1);
    v128_t ok = wasm_v128_and(
      wasm_v128_and(wasm_f32x4_le(l0sq, vXLimSq), wasm_f32x4_le(l1sq, vXLimSq)),
      wasm_v128_and(wasm_f32x4_le(r0sq, vXLimSq), wasm_f32x4_le(r1sq, vXLimSq)));
    v128_t yL0, yL1, yR0, yR1;
    if (__builtin_expect(wasm_i32x4_all_true(ok), 1)) {
      yL0 = eval_poly_f32x4(xL0, l0sq, vk1, vk3, vk5, vk7, vk9);
      yL1 = eval_poly_f32x4(xL1, l1sq, vk1, vk3, vk5, vk7, vk9);
      yR0 = eval_poly_f32x4(xR0, r0sq, vk1, vk3, vk5, vk7, vk9);
      yR1 = eval_poly_f32x4(xR1, r1sq, vk1, vk3, vk5, vk7, vk9);
      wasm_v128_store(L + i, yL0);
      wasm_v128_store(L + i + 4, yL1);
      wasm_v128_store(R + i, yR0);
      wasm_v128_store(R + i + 4, yR1);
    } else {
      for (int j = 0; j < 8; j++) {
        L[i + j] = limit_scalar_sample(L[i + j], xLimSq, k1, k3, k5, k7, k9, drive, ceil);
        R[i + j] = limit_scalar_sample(R[i + j], xLimSq, k1, k3, k5, k7, k9, drive, ceil);
      }
      yL0 = wasm_v128_load(L + i); yL1 = wasm_v128_load(L + i + 4);
      yR0 = wasm_v128_load(R + i); yR1 = wasm_v128_load(R + i + 4);
    }
    if (wantEnv) {
      v128_t m0 = wasm_f32x4_add(yL0, yR0), m1 = wasm_f32x4_add(yL1, yR1);
      vEnvAcc = wasm_f32x4_add(vEnvAcc, wasm_f32x4_add(wasm_f32x4_mul(m0, m0), wasm_f32x4_mul(m1, m1)));
    }
    if (wantPeaks) {
      v128_t p0 = wasm_f32x4_pmax(wasm_f32x4_abs(yL0), wasm_f32x4_abs(yR0));
      v128_t p1 = wasm_f32x4_pmax(wasm_f32x4_abs(yL1), wasm_f32x4_abs(yR1));
      vBarMax = wasm_f32x4_pmax(vBarMax, wasm_f32x4_pmax(p0, p1));
    }
  }

  for (; i + 4 <= end; i += 4) {
    v128_t xL = wasm_v128_load(L + i), xR = wasm_v128_load(R + i);
    v128_t xL2 = wasm_f32x4_mul(xL, xL), xR2 = wasm_f32x4_mul(xR, xR);
    v128_t ok = wasm_v128_and(wasm_f32x4_le(xL2, vXLimSq), wasm_f32x4_le(xR2, vXLimSq));
    v128_t yL, yR;
    if (__builtin_expect(wasm_i32x4_all_true(ok), 1)) {
      yL = eval_poly_f32x4(xL, xL2, vk1, vk3, vk5, vk7, vk9);
      yR = eval_poly_f32x4(xR, xR2, vk1, vk3, vk5, vk7, vk9);
      wasm_v128_store(L + i, yL);
      wasm_v128_store(R + i, yR);
    } else {
      for (int j = 0; j < 4; j++) {
        L[i + j] = limit_scalar_sample(L[i + j], xLimSq, k1, k3, k5, k7, k9, drive, ceil);
        R[i + j] = limit_scalar_sample(R[i + j], xLimSq, k1, k3, k5, k7, k9, drive, ceil);
      }
      yL = wasm_v128_load(L + i); yR = wasm_v128_load(R + i);
    }
    if (wantEnv) {
      v128_t vm = wasm_f32x4_add(yL, yR);
      vEnvAcc = wasm_f32x4_add(vEnvAcc, wasm_f32x4_mul(vm, vm));
    }
    if (wantPeaks) {
      vBarMax = wasm_f32x4_pmax(vBarMax, wasm_f32x4_pmax(wasm_f32x4_abs(yL), wasm_f32x4_abs(yR)));
    }
  }

  if (wantEnv) {
    envSum += (double)wasm_f32x4_extract_lane(vEnvAcc, 0)
            + (double)wasm_f32x4_extract_lane(vEnvAcc, 1)
            + (double)wasm_f32x4_extract_lane(vEnvAcc, 2)
            + (double)wasm_f32x4_extract_lane(vEnvAcc, 3);
  }
  float barMax = *pBarMax;
  if (wantPeaks) {
    float bm = hmax_f32x4(vBarMax);
    if (bm > barMax) barMax = bm;
  }

  for (; i < end; i++) {
    float yL = limit_scalar_sample(L[i], xLimSq, k1, k3, k5, k7, k9, drive, ceil);
    float yR = limit_scalar_sample(R[i], xLimSq, k1, k3, k5, k7, k9, drive, ceil);
    L[i] = yL; R[i] = yR;
    if (wantEnv) { double m = (double)yL + (double)yR; envSum += m * m; }
    if (wantPeaks) {
      float al = w_fabsf(yL), ar = w_fabsf(yR);
      if (al > barMax) barMax = al;
      if (ar > barMax) barMax = ar;
    }
  }
  *pEnvSum = envSum;
  *pBarMax = barMax;
}

AUDIO_EXPORT("master_limit_pass2_f32")
double master_limit_pass2_f32(
  float *L, float *R, int n, double peak, double ceil,
  int act0, int act1,
  int wantEnv, int envHop, float *envArr, int envFrames,
  int wantPeaks, int peaksBars, float *peaks
) {
  if (wantEnv && (envFrames <= 0 || !envArr)) wantEnv = 0;
  if (wantPeaks && (peaksBars < 1 || peaksBars > 1024 || !peaks)) wantPeaks = 0;
  if (wantEnv) { for (int f = 0; f < envFrames; f++) envArr[f] = 0.0f; }
  if (wantPeaks) { for (int b = 0; b < peaksBars; b++) peaks[b] = 0.0f; }
  if (n <= 0 || act0 < 0 || act1 < act0 || act1 > n) return 1e-6;
  if (wantEnv && envHop <= 0) wantEnv = 0;
  double safePeak = peak;
  if (!is_finite_f64(safePeak)) {
    safePeak = 0.0;
    for (int i = act0; i < act1; i++) {
      float l = L[i]; if (!is_finite_f32(l)) { l = 0.0f; L[i] = 0.0f; }
      float r = R[i]; if (!is_finite_f32(r)) { r = 0.0f; R[i] = 0.0f; }
      double al = l < 0.0f ? -(double)l : (double)l;
      double ar = r < 0.0f ? -(double)r : (double)r;
      if (al > safePeak) safePeak = al;
      if (ar > safePeak) safePeak = ar;
    }
  }
  if (n <= 0 || safePeak <= 0.0 || act0 >= act1) return 1e-6;

  double normGain = safePeak > 1.35 ? (1.35 / safePeak)
    : (safePeak > 0.05 && safePeak < 0.55 ? (0.72 / safePeak < 1.6 ? 0.72 / safePeak : 1.6) : 1.0);
  double drive = normGain * 1.08;
  double xLim = 1.4 / drive;
  double xLimSq = xLim * xLim;
  int fadeOutSamples = (int)w_floor((double)n * 0.03);
  if (fadeOutSamples > 640) fadeOutSamples = 640;
  int fadeStart = n - fadeOutSamples;
  double invFadeOut = fadeOutSamples > 0 ? 1.0 / (double)fadeOutSamples : 0.0;
  double inv120 = 1.0 / 120.0;
  int fadeInEnd = n < 120 ? n : 120;
  int midEnd = fadeStart < n ? fadeStart : n;

  double d2 = drive * drive, d4 = d2 * d2;
  double k1 = TANH_C1 * ceil * drive, k3 = TANH_C3 * ceil * drive * d2;
  double k5 = TANH_C5 * ceil * drive * d4, k7 = TANH_C7 * ceil * drive * d4 * d2;
  double k9 = TANH_C9 * ceil * drive * d4 * d4;
  double p1 = TANH_C1 * drive, p3 = TANH_C3 * drive * d2, p5 = TANH_C5 * drive * d4;
  double p7 = TANH_C7 * drive * d4 * d2, p9 = TANH_C9 * drive * d4 * d4;

  double envPeak = 1e-6;
  int envF = wantEnv ? (act0 / envHop) : 0;
  int envEnd = (wantEnv && envF < envFrames) ? ((envF + 1) * envHop < n ? (envF + 1) * envHop : n) : n;
  double envSum = 0.0;
  int envCount = (wantEnv && envF < envFrames) ? (envEnd - envF * envHop) : 1;

  double barStep = wantPeaks ? (double)n / (double)peaksBars : (double)n;
  int barIdx = 0, barEnd = n;
  if (wantPeaks) {
    barIdx = (int)w_floor((double)act0 / barStep);
    if (barIdx >= peaksBars) barIdx = peaksBars - 1;
    barEnd = (int)w_ceil((double)(barIdx + 1) * barStep);
    if (barEnd > n) barEnd = n;
    while (barIdx < peaksBars && barEnd <= act0) {
      barIdx++;
      barEnd = barIdx < peaksBars ? (int)w_ceil((double)(barIdx + 1) * barStep) : n + 1;
      if (barEnd > n && barIdx < peaksBars) barEnd = n;
    }
  }
  float barMax = 0.0f;

  int fiEnd = fadeInEnd < act1 ? fadeInEnd : act1;
  for (int i = act0; i < fiEnd; i++) {
    double fc = ceil * ((double)i * inv120);
    if (i > fadeStart) fc *= (double)(n - i) * invFadeOut;
    float yL = limit_scalar_sample(L[i], xLimSq, p1 * fc, p3 * fc, p5 * fc, p7 * fc, p9 * fc, drive, fc);
    float yR = limit_scalar_sample(R[i], xLimSq, p1 * fc, p3 * fc, p5 * fc, p7 * fc, p9 * fc, drive, fc);
    L[i] = yL; R[i] = yR;
    if (wantEnv) {
      double m = (double)yL + (double)yR; envSum += m * m;
      if (i + 1 == envEnd && envF < envFrames) {
        int denom = envCount > 1 ? envCount : 1;
        double rms = w_sqrt(envSum / (4.0 * (double)denom));
        envArr[envF++] = (float)rms;
        if (rms > envPeak) envPeak = rms;
        envSum = 0.0;
        if (envF >= envFrames) {
          envEnd = n;
          envCount = 1;
        } else {
          int nextEnd = envEnd + envHop;
          envEnd = nextEnd < n ? nextEnd : n;
          envCount = envEnd - (i + 1);
        }
      }
    }
    if (wantPeaks) {
      float al = w_fabsf(yL), ar = w_fabsf(yR);
      float v = al > ar ? al : ar; if (v > barMax) barMax = v;
      if (i + 1 >= barEnd && barIdx < peaksBars) {
        float flushed = barMax; barMax = 0.0f;
        while (barIdx < peaksBars && barEnd <= i + 1) {
          peaks[barIdx++] = flushed;
          if (barIdx < peaksBars) { int be = (int)w_ceil((double)(barIdx + 1) * barStep); barEnd = be < n ? be : n; }
          else barEnd = n + 1;
        }
      }
    }
  }

  int mStart = fadeInEnd > act0 ? fadeInEnd : act0;
  int mLim = midEnd + 1 < n ? midEnd + 1 : n;
  int mEnd = mLim < act1 ? mLim : act1;

  if (!wantEnv && !wantPeaks) {
    if (mStart < mEnd) limit_steady_simd(L, R, mStart, mEnd, k1, k3, k5, k7, k9, xLimSq, drive, ceil, 0, 0, &envSum, &barMax);
  } else {
    int i = mStart;
    while (i < mEnd) {
      if (wantPeaks && barEnd <= i) {
        float flushed = barMax; barMax = 0.0f;
        while (barIdx < peaksBars && barEnd <= i) {
          peaks[barIdx++] = flushed;
          if (barIdx < peaksBars) { int be = (int)w_ceil((double)(barIdx + 1) * barStep); barEnd = be < n ? be : n; }
          else barEnd = n + 1;
        }
      }
      int segEnd = mEnd;
      if (wantEnv && envEnd < segEnd) segEnd = envEnd;
      if (wantPeaks && barEnd < segEnd) segEnd = barEnd;

      limit_steady_simd(L, R, i, segEnd, k1, k3, k5, k7, k9, xLimSq, drive, ceil, wantEnv, wantPeaks, &envSum, &barMax);
      i = segEnd;

      if (wantEnv && i == envEnd && envF < envFrames) {
        int denom = envCount > 1 ? envCount : 1;
        double rms = w_sqrt(envSum / (4.0 * (double)denom));
        envArr[envF++] = (float)rms;
        if (rms > envPeak) envPeak = rms;
        envSum = 0.0;
        if (envF >= envFrames) {
          envEnd = n;
          envCount = 1;
        } else {
          int nextEnd = envEnd + envHop;
          envEnd = nextEnd < n ? nextEnd : n;
          envCount = envEnd - i;
        }
      }
      if (wantPeaks && i >= barEnd && barIdx < peaksBars) {
        float flushed = barMax; barMax = 0.0f;
        while (barIdx < peaksBars && barEnd <= i) {
          peaks[barIdx++] = flushed;
          if (barIdx < peaksBars) { int be = (int)w_ceil((double)(barIdx + 1) * barStep); barEnd = be < n ? be : n; }
          else barEnd = n + 1;
        }
      }
    }
  }

  int foBase = midEnd + 1 > fadeInEnd ? midEnd + 1 : fadeInEnd;
  int foStart = foBase > act0 ? foBase : act0;
  for (int j = foStart; j < act1; j++) {
    double fc = ceil * ((double)(n - j) * invFadeOut);
    float yL = limit_scalar_sample(L[j], xLimSq, p1 * fc, p3 * fc, p5 * fc, p7 * fc, p9 * fc, drive, fc);
    float yR = limit_scalar_sample(R[j], xLimSq, p1 * fc, p3 * fc, p5 * fc, p7 * fc, p9 * fc, drive, fc);
    L[j] = yL; R[j] = yR;
    if (wantEnv) {
      double m = (double)yL + (double)yR; envSum += m * m;
      if (j + 1 == envEnd && envF < envFrames) {
        int denom = envCount > 1 ? envCount : 1;
        double rms = w_sqrt(envSum / (4.0 * (double)denom));
        envArr[envF++] = (float)rms;
        if (rms > envPeak) envPeak = rms;
        envSum = 0.0;
        if (envF >= envFrames) {
          envEnd = n;
          envCount = 1;
        } else {
          int nextEnd = envEnd + envHop;
          envEnd = nextEnd < n ? nextEnd : n;
          envCount = envEnd - (j + 1);
        }
      }
    }
    if (wantPeaks) {
      float al = w_fabsf(yL), ar = w_fabsf(yR);
      float v = al > ar ? al : ar; if (v > barMax) barMax = v;
      if (j + 1 >= barEnd && barIdx < peaksBars) {
        float flushed = barMax; barMax = 0.0f;
        while (barIdx < peaksBars && barEnd <= j + 1) {
          peaks[barIdx++] = flushed;
          if (barIdx < peaksBars) { int be = (int)w_ceil((double)(barIdx + 1) * barStep); barEnd = be < n ? be : n; }
          else barEnd = n + 1;
        }
      }
    }
  }

  if (wantEnv && envSum > 0.0 && envF < envFrames) {
    int denom = envCount > 1 ? envCount : 1;
    double rms = w_sqrt(envSum / (4.0 * (double)denom));
    envArr[envF] = (float)rms;
    if (rms > envPeak) envPeak = rms;
  }
  if (wantPeaks && barMax > 0.0f && barIdx < peaksBars) peaks[barIdx] = barMax;
  return envPeak;
}

/* =========================================================================
 * 3. Compose Mix + DC Block Stereo Kernels ([La, Ra, Lb, Rb] Vertical SIMD128!)
 * ========================================================================= */

AUDIO_EXPORT("mix_dry_subboost_dc_stereo_f32")
double mix_dry_subboost_dc_stereo_f32(
  const float *dryL, const float *dryR,
  const float *busL, const float *busR,
  float *dstL, float *dstR,
  int wet0, int wet1, double compD, int hasBus,
  double aLpD, double bLpD
) {
  if (wet0 < 0 || wet1 <= wet0) return 0.0;
  const float aLp = (float)aLpD, bLp = (float)bLpD, comp = (float)compD;
  float s1L = 0.0f, s2L = 0.0f, x1L = 0.0f, y1L = 0.0f, pkL = 0.0f;
  float s1R = 0.0f, s2R = 0.0f, x1R = 0.0f, y1R = 0.0f, pkR = 0.0f;
  int span = wet1 - wet0;
  int nonFinite = 0;

  if (span >= 8192) {
    int h = (span >> 1) & ~3;
    int mid = wet0 + h;
    float s1Lb = 0.0f, s2Lb = 0.0f, x1Lb = 0.0f, y1Lb = 0.0f;
    float s1Rb = 0.0f, s2Rb = 0.0f, x1Rb = 0.0f, y1Rb = 0.0f;
    int warm0 = mid - 2048; if (warm0 < wet0) warm0 = wet0;
    for (int i = warm0; i < mid; i++) {
      float dvL = dryL[i], dvR = dryR[i];
      s1Lb = aLp * dvL + bLp * s1Lb; s2Lb = aLp * s1Lb + bLp * s2Lb;
      s1Rb = aLp * dvR + bLp * s1Rb; s2Rb = aLp * s1Rb + bLp * s2Rb;
      float xL = dvL * 0.92f + s2Lb * 0.10f + (hasBus ? busL[i] * comp : 0.0f);
      float xR = dvR * 0.92f + s2Rb * 0.10f + (hasBus ? busR[i] * comp : 0.0f);
      float dL = xL - x1Lb + 0.996f * y1Lb; x1Lb = xL; y1Lb = dL;
      float dR = xR - x1Rb + 0.996f * y1Rb; x1Rb = xR; y1Rb = dR;
    }
    const v128_t va = wasm_f32x4_splat(aLp), vb = wasm_f32x4_splat(bLp);
    const v128_t v92 = wasm_f32x4_splat(0.92f), v10 = wasm_f32x4_splat(0.10f);
    const v128_t vcomp = wasm_f32x4_splat(comp), v996 = wasm_f32x4_splat(0.996f);
    v128_t vs1 = wasm_f32x4_make(0.0f, 0.0f, s1Lb, s1Rb);
    v128_t vs2 = wasm_f32x4_make(0.0f, 0.0f, s2Lb, s2Rb);
    v128_t vx1 = wasm_f32x4_make(0.0f, 0.0f, x1Lb, x1Rb);
    v128_t vy1 = wasm_f32x4_make(0.0f, 0.0f, y1Lb, y1Rb);
    v128_t vpk = wasm_f32x4_splat(0.0f);

    if (hasBus) {
      for (int k = 0; k < h; k += 4) {
        int ia = wet0 + k, ib = mid + k;
        v128_t dv0 = wasm_v128_load(dryL + ia), dv1 = wasm_v128_load(dryR + ia);
        v128_t dv2 = wasm_v128_load(dryL + ib), dv3 = wasm_v128_load(dryR + ib);
        v128_t base0 = wasm_f32x4_add(wasm_f32x4_mul(dv0, v92), wasm_f32x4_mul(wasm_v128_load(busL + ia), vcomp));
        v128_t base1 = wasm_f32x4_add(wasm_f32x4_mul(dv1, v92), wasm_f32x4_mul(wasm_v128_load(busR + ia), vcomp));
        v128_t base2 = wasm_f32x4_add(wasm_f32x4_mul(dv2, v92), wasm_f32x4_mul(wasm_v128_load(busL + ib), vcomp));
        v128_t base3 = wasm_f32x4_add(wasm_f32x4_mul(dv3, v92), wasm_f32x4_mul(wasm_v128_load(busR + ib), vcomp));
        transpose4x4_f32(&dv0, &dv1, &dv2, &dv3);
        transpose4x4_f32(&base0, &base1, &base2, &base3);

        v128_t d0, d1, d2, d3, vx, vd;
        #define MD_STEP(DV, BS, OUTV) do { \
          vs1 = wasm_f32x4_add(wasm_f32x4_mul(va, DV), wasm_f32x4_mul(vb, vs1)); \
          vs2 = wasm_f32x4_add(wasm_f32x4_mul(va, vs1), wasm_f32x4_mul(vb, vs2)); \
          vx = wasm_f32x4_add(BS, wasm_f32x4_mul(vs2, v10)); \
          vd = wasm_f32x4_add(wasm_f32x4_sub(vx, vx1), wasm_f32x4_mul(v996, vy1)); \
          vx1 = vx; vy1 = vd; OUTV = vd; \
          vpk = wasm_f32x4_pmax(vpk, wasm_f32x4_abs(vd)); \
        } while (0)
        MD_STEP(dv0, base0, d0);
        MD_STEP(dv1, base1, d1);
        MD_STEP(dv2, base2, d2);
        MD_STEP(dv3, base3, d3);
        #undef MD_STEP

        transpose4x4_f32(&d0, &d1, &d2, &d3);
        wasm_v128_store(dstL + ia, d0); wasm_v128_store(dstR + ia, d1);
        wasm_v128_store(dstL + ib, d2); wasm_v128_store(dstR + ib, d3);
      }
    } else {
      for (int k = 0; k < h; k += 4) {
        int ia = wet0 + k, ib = mid + k;
        v128_t dv0 = wasm_v128_load(dryL + ia), dv1 = wasm_v128_load(dryR + ia);
        v128_t dv2 = wasm_v128_load(dryL + ib), dv3 = wasm_v128_load(dryR + ib);
        transpose4x4_f32(&dv0, &dv1, &dv2, &dv3);

        v128_t d0, d1, d2, d3, vx, vd;
        #define MD_NOBUS(DV, OUTV) do { \
          vs1 = wasm_f32x4_add(wasm_f32x4_mul(va, DV), wasm_f32x4_mul(vb, vs1)); \
          vs2 = wasm_f32x4_add(wasm_f32x4_mul(va, vs1), wasm_f32x4_mul(vb, vs2)); \
          vx = wasm_f32x4_add(wasm_f32x4_mul(DV, v92), wasm_f32x4_mul(vs2, v10)); \
          vd = wasm_f32x4_add(wasm_f32x4_sub(vx, vx1), wasm_f32x4_mul(v996, vy1)); \
          vx1 = vx; vy1 = vd; OUTV = vd; \
          vpk = wasm_f32x4_pmax(vpk, wasm_f32x4_abs(vd)); \
        } while (0)
        MD_NOBUS(dv0, d0);
        MD_NOBUS(dv1, d1);
        MD_NOBUS(dv2, d2);
        MD_NOBUS(dv3, d3);
        #undef MD_NOBUS

        transpose4x4_f32(&d0, &d1, &d2, &d3);
        wasm_v128_store(dstL + ia, d0); wasm_v128_store(dstR + ia, d1);
        wasm_v128_store(dstL + ib, d2); wasm_v128_store(dstR + ib, d3);
      }
    }

    pkL = hmax_f32x4(vpk);
    s1Lb = wasm_f32x4_extract_lane(vs1, 2); s1Rb = wasm_f32x4_extract_lane(vs1, 3);
    s2Lb = wasm_f32x4_extract_lane(vs2, 2); s2Rb = wasm_f32x4_extract_lane(vs2, 3);
    x1Lb = wasm_f32x4_extract_lane(vx1, 2); x1Rb = wasm_f32x4_extract_lane(vx1, 3);
    y1Lb = wasm_f32x4_extract_lane(vy1, 2); y1Rb = wasm_f32x4_extract_lane(vy1, 3);
    for (int i = mid + h; i < wet1; i++) {
      float dvL = dryL[i], dvR = dryR[i];
      s1Lb = aLp * dvL + bLp * s1Lb; s2Lb = aLp * s1Lb + bLp * s2Lb;
      s1Rb = aLp * dvR + bLp * s1Rb; s2Rb = aLp * s1Rb + bLp * s2Rb;
      float xL = dvL * 0.92f + s2Lb * 0.10f + (hasBus ? busL[i] * comp : 0.0f);
      float xR = dvR * 0.92f + s2Rb * 0.10f + (hasBus ? busR[i] * comp : 0.0f);
      float dL = xL - x1Lb + 0.996f * y1Lb; x1Lb = xL; y1Lb = dL; dstL[i] = dL;
      float dR = xR - x1Rb + 0.996f * y1Rb; x1Rb = xR; y1Rb = dR; dstR[i] = dR;
      float al = w_fabsf(dL); if (al > pkL) pkL = al;
      float ar = w_fabsf(dR); if (ar > pkR) pkR = ar;
    }
    nonFinite = !vec_all_finite_f32x4(vy1) || !vec_all_finite_f32x4(vx1) ||
                !vec_all_finite_f32x4(vs2) || !is_finite_f32(y1Lb) || !is_finite_f32(y1Rb);
  } else {
    if (hasBus) {
      for (int i = wet0; i < wet1; i++) {
        float dvL = dryL[i], dvR = dryR[i];
        s1L = aLp * dvL + bLp * s1L; s2L = aLp * s1L + bLp * s2L;
        s1R = aLp * dvR + bLp * s1R; s2R = aLp * s1R + bLp * s2R;
        float xL = dvL * 0.92f + s2L * 0.10f + busL[i] * comp;
        float xR = dvR * 0.92f + s2R * 0.10f + busR[i] * comp;
        float dL = xL - x1L + 0.996f * y1L; x1L = xL; y1L = dL; dstL[i] = dL;
        float dR = xR - x1R + 0.996f * y1R; x1R = xR; y1R = dR; dstR[i] = dR;
        float al = w_fabsf(dL); if (al > pkL) pkL = al;
        float ar = w_fabsf(dR); if (ar > pkR) pkR = ar;
      }
    } else {
      for (int i = wet0; i < wet1; i++) {
        float dvL = dryL[i], dvR = dryR[i];
        s1L = aLp * dvL + bLp * s1L; s2L = aLp * s1L + bLp * s2L;
        s1R = aLp * dvR + bLp * s1R; s2R = aLp * s1R + bLp * s2R;
        float xL = dvL * 0.92f + s2L * 0.10f;
        float xR = dvR * 0.92f + s2R * 0.10f;
        float dL = xL - x1L + 0.996f * y1L; x1L = xL; y1L = dL; dstL[i] = dL;
        float dR = xR - x1R + 0.996f * y1R; x1R = xR; y1R = dR; dstR[i] = dR;
        float al = w_fabsf(dL); if (al > pkL) pkL = al;
        float ar = w_fabsf(dR); if (ar > pkR) pkR = ar;
      }
    }
    nonFinite = !is_finite_f32(y1L) || !is_finite_f32(y1R);
  }

  float peak = pkR > pkL ? pkR : pkL;
  if (__builtin_expect(nonFinite || !is_finite_f32(peak), 0)) {
    double ds1L = 0, ds2L = 0, dx1L = 0, dy1L = 0, pL = 0;
    double ds1R = 0, ds2R = 0, dx1R = 0, dy1R = 0, pR = 0;
    for (int j = wet0; j < wet1; j++) {
      double dvL = (double)dryL[j]; if (!(dvL <= 1e38 && dvL >= -1e38)) dvL = 0.0;
      ds1L = aLpD * dvL + bLpD * ds1L; ds2L = aLpD * ds1L + bLpD * ds2L;
      double xL = dvL * 0.92 + ds2L * 0.10 + (hasBus ? (double)busL[j] * compD : 0.0);
      if (!(xL <= 1e38 && xL >= -1e38)) xL = 0.0;
      double dL = xL - dx1L + 0.996 * dy1L; dx1L = xL; dy1L = dL; dstL[j] = (float)dL;
      double al = w_fabs(dL); if (al > pL) pL = al;

      double dvR = (double)dryR[j]; if (!(dvR <= 1e38 && dvR >= -1e38)) dvR = 0.0;
      ds1R = aLpD * dvR + bLpD * ds1R; ds2R = aLpD * ds1R + bLpD * ds2R;
      double xR = dvR * 0.92 + ds2R * 0.10 + (hasBus ? (double)busR[j] * compD : 0.0);
      if (!(xR <= 1e38 && xR >= -1e38)) xR = 0.0;
      double dR = xR - dx1R + 0.996 * dy1R; dx1R = xR; dy1R = dR; dstR[j] = (float)dR;
      double ar = w_fabs(dR); if (ar > pR) pR = ar;
    }
    return pR > pL ? pR : pL;
  }
  return (double)peak;
}

AUDIO_EXPORT("mix_sub_core_bus_dc_stereo_f32")
double mix_sub_core_bus_dc_stereo_f32(
  const float *subL, const float *subR,
  const float *coreL, const float *coreR,
  const float *busL, const float *busR,
  float *dstL, float *dstR,
  int wet0, int wet1, double compD, int hasBus
) {
  if (wet0 < 0 || wet1 <= wet0) return 0.0;
  const float comp = (float)compD;
  float x1L = 0.0f, y1L = 0.0f, pkL = 0.0f;
  float x1R = 0.0f, y1R = 0.0f, pkR = 0.0f;
  int span = wet1 - wet0;
  int nonFinite = 0;

  if (span >= 8192) {
    int h = (span >> 1) & ~3;
    int mid = wet0 + h;
    float x1Lb = 0.0f, y1Lb = 0.0f, x1Rb = 0.0f, y1Rb = 0.0f;
    int warm0 = mid - 2048; if (warm0 < wet0) warm0 = wet0;
    for (int i = warm0; i < mid; i++) {
      float xL = subL[i] * 1.02f + coreL[i] * 0.92f + (hasBus ? busL[i] * comp : 0.0f);
      float xR = subR[i] * 1.02f + coreR[i] * 0.92f + (hasBus ? busR[i] * comp : 0.0f);
      float dL = xL - x1Lb + 0.996f * y1Lb; x1Lb = xL; y1Lb = dL;
      float dR = xR - x1Rb + 0.996f * y1Rb; x1Rb = xR; y1Rb = dR;
    }
    const v128_t v102 = wasm_f32x4_splat(1.02f), v92 = wasm_f32x4_splat(0.92f);
    const v128_t vcomp = wasm_f32x4_splat(comp), v996 = wasm_f32x4_splat(0.996f);
    v128_t vx1 = wasm_f32x4_make(0.0f, 0.0f, x1Lb, x1Rb);
    v128_t vy1 = wasm_f32x4_make(0.0f, 0.0f, y1Lb, y1Rb);
    v128_t vpk = wasm_f32x4_splat(0.0f);

    if (hasBus) {
      for (int k = 0; k < h; k += 4) {
        int ia = wet0 + k, ib = mid + k;
        v128_t x0 = wasm_f32x4_add(wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(subL + ia), v102), wasm_f32x4_mul(wasm_v128_load(coreL + ia), v92)), wasm_f32x4_mul(wasm_v128_load(busL + ia), vcomp));
        v128_t x1v = wasm_f32x4_add(wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(subR + ia), v102), wasm_f32x4_mul(wasm_v128_load(coreR + ia), v92)), wasm_f32x4_mul(wasm_v128_load(busR + ia), vcomp));
        v128_t x2 = wasm_f32x4_add(wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(subL + ib), v102), wasm_f32x4_mul(wasm_v128_load(coreL + ib), v92)), wasm_f32x4_mul(wasm_v128_load(busL + ib), vcomp));
        v128_t x3 = wasm_f32x4_add(wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(subR + ib), v102), wasm_f32x4_mul(wasm_v128_load(coreR + ib), v92)), wasm_f32x4_mul(wasm_v128_load(busR + ib), vcomp));
        transpose4x4_f32(&x0, &x1v, &x2, &x3);

        v128_t d0 = wasm_f32x4_add(wasm_f32x4_sub(x0, vx1), wasm_f32x4_mul(v996, vy1)); vx1 = x0; vy1 = d0; vpk = wasm_f32x4_pmax(vpk, wasm_f32x4_abs(d0));
        v128_t d1 = wasm_f32x4_add(wasm_f32x4_sub(x1v, vx1), wasm_f32x4_mul(v996, vy1)); vx1 = x1v; vy1 = d1; vpk = wasm_f32x4_pmax(vpk, wasm_f32x4_abs(d1));
        v128_t d2 = wasm_f32x4_add(wasm_f32x4_sub(x2, vx1), wasm_f32x4_mul(v996, vy1)); vx1 = x2; vy1 = d2; vpk = wasm_f32x4_pmax(vpk, wasm_f32x4_abs(d2));
        v128_t d3 = wasm_f32x4_add(wasm_f32x4_sub(x3, vx1), wasm_f32x4_mul(v996, vy1)); vx1 = x3; vy1 = d3; vpk = wasm_f32x4_pmax(vpk, wasm_f32x4_abs(d3));

        transpose4x4_f32(&d0, &d1, &d2, &d3);
        wasm_v128_store(dstL + ia, d0); wasm_v128_store(dstR + ia, d1);
        wasm_v128_store(dstL + ib, d2); wasm_v128_store(dstR + ib, d3);
      }
    } else {
      for (int k = 0; k < h; k += 4) {
        int ia = wet0 + k, ib = mid + k;
        v128_t x0 = wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(subL + ia), v102), wasm_f32x4_mul(wasm_v128_load(coreL + ia), v92));
        v128_t x1v = wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(subR + ia), v102), wasm_f32x4_mul(wasm_v128_load(coreR + ia), v92));
        v128_t x2 = wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(subL + ib), v102), wasm_f32x4_mul(wasm_v128_load(coreL + ib), v92));
        v128_t x3 = wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(subR + ib), v102), wasm_f32x4_mul(wasm_v128_load(coreR + ib), v92));
        transpose4x4_f32(&x0, &x1v, &x2, &x3);

        v128_t d0 = wasm_f32x4_add(wasm_f32x4_sub(x0, vx1), wasm_f32x4_mul(v996, vy1)); vx1 = x0; vy1 = d0; vpk = wasm_f32x4_pmax(vpk, wasm_f32x4_abs(d0));
        v128_t d1 = wasm_f32x4_add(wasm_f32x4_sub(x1v, vx1), wasm_f32x4_mul(v996, vy1)); vx1 = x1v; vy1 = d1; vpk = wasm_f32x4_pmax(vpk, wasm_f32x4_abs(d1));
        v128_t d2 = wasm_f32x4_add(wasm_f32x4_sub(x2, vx1), wasm_f32x4_mul(v996, vy1)); vx1 = x2; vy1 = d2; vpk = wasm_f32x4_pmax(vpk, wasm_f32x4_abs(d2));
        v128_t d3 = wasm_f32x4_add(wasm_f32x4_sub(x3, vx1), wasm_f32x4_mul(v996, vy1)); vx1 = x3; vy1 = d3; vpk = wasm_f32x4_pmax(vpk, wasm_f32x4_abs(d3));

        transpose4x4_f32(&d0, &d1, &d2, &d3);
        wasm_v128_store(dstL + ia, d0); wasm_v128_store(dstR + ia, d1);
        wasm_v128_store(dstL + ib, d2); wasm_v128_store(dstR + ib, d3);
      }
    }

    pkL = hmax_f32x4(vpk);
    x1Lb = wasm_f32x4_extract_lane(vx1, 2); x1Rb = wasm_f32x4_extract_lane(vx1, 3);
    y1Lb = wasm_f32x4_extract_lane(vy1, 2); y1Rb = wasm_f32x4_extract_lane(vy1, 3);
    for (int i = mid + h; i < wet1; i++) {
      float xL = subL[i] * 1.02f + coreL[i] * 0.92f + (hasBus ? busL[i] * comp : 0.0f);
      float xR = subR[i] * 1.02f + coreR[i] * 0.92f + (hasBus ? busR[i] * comp : 0.0f);
      float dL = xL - x1Lb + 0.996f * y1Lb; x1Lb = xL; y1Lb = dL; dstL[i] = dL;
      float dR = xR - x1Rb + 0.996f * y1Rb; x1Rb = xR; y1Rb = dR; dstR[i] = dR;
      float al = w_fabsf(dL); if (al > pkL) pkL = al;
      float ar = w_fabsf(dR); if (ar > pkR) pkR = ar;
    }
    nonFinite = !vec_all_finite_f32x4(vy1) || !vec_all_finite_f32x4(vx1) ||
                !is_finite_f32(y1Lb) || !is_finite_f32(y1Rb);
  } else {
    if (hasBus) {
      for (int i = wet0; i < wet1; i++) {
        float xL = subL[i] * 1.02f + coreL[i] * 0.92f + busL[i] * comp;
        float xR = subR[i] * 1.02f + coreR[i] * 0.92f + busR[i] * comp;
        float dL = xL - x1L + 0.996f * y1L; x1L = xL; y1L = dL; dstL[i] = dL;
        float dR = xR - x1R + 0.996f * y1R; x1R = xR; y1R = dR; dstR[i] = dR;
        float al = w_fabsf(dL); if (al > pkL) pkL = al;
        float ar = w_fabsf(dR); if (ar > pkR) pkR = ar;
      }
    } else {
      for (int i = wet0; i < wet1; i++) {
        float xL = subL[i] * 1.02f + coreL[i] * 0.92f;
        float xR = subR[i] * 1.02f + coreR[i] * 0.92f;
        float dL = xL - x1L + 0.996f * y1L; x1L = xL; y1L = dL; dstL[i] = dL;
        float dR = xR - x1R + 0.996f * y1R; x1R = xR; y1R = dR; dstR[i] = dR;
        float al = w_fabsf(dL); if (al > pkL) pkL = al;
        float ar = w_fabsf(dR); if (ar > pkR) pkR = ar;
      }
    }
    nonFinite = !is_finite_f32(y1L) || !is_finite_f32(y1R);
  }

  float peak = pkR > pkL ? pkR : pkL;
  if (__builtin_expect(nonFinite || !is_finite_f32(peak), 0)) {
    double dx1L = 0, dy1L = 0, pL = 0, dx1R = 0, dy1R = 0, pR = 0;
    for (int j = wet0; j < wet1; j++) {
      double xL = (double)subL[j] * 1.02 + (double)coreL[j] * 0.92 + (hasBus ? (double)busL[j] * compD : 0.0);
      if (!(xL <= 1e38 && xL >= -1e38)) xL = 0.0;
      double dL = xL - dx1L + 0.996 * dy1L; dx1L = xL; dy1L = dL; dstL[j] = (float)dL;
      double al = w_fabs(dL); if (al > pL) pL = al;

      double xR = (double)subR[j] * 1.02 + (double)coreR[j] * 0.92 + (hasBus ? (double)busR[j] * compD : 0.0);
      if (!(xR <= 1e38 && xR >= -1e38)) xR = 0.0;
      double dR = xR - dx1R + 0.996 * dy1R; dx1R = xR; dy1R = dR; dstR[j] = (float)dR;
      double ar = w_fabs(dR); if (ar > pR) pR = ar;
    }
    return pR > pL ? pR : pL;
  }
  return (double)peak;
}

/* =========================================================================
 * 4. Crossover Split, Biquad Stereo/Mono, Comb Stereo (Dual-Chain Scalar f32 ILP!)
 * ========================================================================= */

AUDIO_EXPORT("crossover_split_f32")
void crossover_split_f32(
  const float *L, const float *R,
  float *lowL, float *lowR, float *highL, float *highR,
  int s0, int s1, double aD, double bD
) {
  if (s0 < 0 || s1 <= s0) return;
  const float a = (float)aD, b = (float)bD;
  float s1L = 0.0f, s2L = 0.0f, s1R = 0.0f, s2R = 0.0f;
  for (int i = s0; i < s1; i++) {
    float xL = L[i], xR = R[i];
    s1L = a * xL + b * s1L; s2L = a * s1L + b * s2L;
    s1R = a * xR + b * s1R; s2R = a * s1R + b * s2R;
    lowL[i] = s2L; highL[i] = xL - s2L;
    lowR[i] = s2R; highR[i] = xR - s2R;
  }
}

AUDIO_EXPORT("biquad_stereo_f32")
void biquad_stereo_f32(
  const float *L, const float *R,
  float *dstL, float *dstR,
  int s0, int s1,
  double b0d, double b1d, double b2d, double a1d, double a2d
) {
  if (s0 < 0 || s1 <= s0) return;
  const float b0 = (float)b0d, b1 = (float)b1d, b2 = (float)b2d, a1 = (float)a1d, a2 = (float)a2d;
  int span = s1 - s0;
  if (span >= 4096) {
    int h = (span >> 1) & ~3;
    int mid = s0 + h;
    float zL1b = 0.0f, zL2b = 0.0f, zR1b = 0.0f, zR2b = 0.0f;
    int warm0 = mid - 512; if (warm0 < s0) warm0 = s0;
    for (int i = warm0; i < mid; i++) {
      float xL = L[i], xR = R[i];
      float yL = b0 * xL + zL1b; zL1b = b1 * xL - a1 * yL + zL2b; zL2b = b2 * xL - a2 * yL;
      float yR = b0 * xR + zR1b; zR1b = b1 * xR - a1 * yR + zR2b; zR2b = b2 * xR - a2 * yR;
    }
    const v128_t vb0 = wasm_f32x4_splat(b0), vb1 = wasm_f32x4_splat(b1), vb2 = wasm_f32x4_splat(b2);
    const v128_t va1 = wasm_f32x4_splat(a1), va2 = wasm_f32x4_splat(a2);
    v128_t vz1 = wasm_f32x4_make(0.0f, 0.0f, zL1b, zR1b);
    v128_t vz2 = wasm_f32x4_make(0.0f, 0.0f, zL2b, zR2b);
    for (int k = 0; k < h; k += 4) {
      int ia = s0 + k, ib = mid + k;
      v128_t x0 = wasm_v128_load(L + ia), x1 = wasm_v128_load(R + ia);
      v128_t x2 = wasm_v128_load(L + ib), x3 = wasm_v128_load(R + ib);
      transpose4x4_f32(&x0, &x1, &x2, &x3);
      v128_t y0, y1, y2, y3;
      #define BQ_STEP(XV, YV) do { \
        YV = wasm_f32x4_add(wasm_f32x4_mul(vb0, XV), vz1); \
        vz1 = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vb1, XV), wasm_f32x4_mul(va1, YV)), vz2); \
        vz2 = wasm_f32x4_sub(wasm_f32x4_mul(vb2, XV), wasm_f32x4_mul(va2, YV)); \
      } while (0)
      BQ_STEP(x0, y0); BQ_STEP(x1, y1); BQ_STEP(x2, y2); BQ_STEP(x3, y3);
      #undef BQ_STEP
      transpose4x4_f32(&y0, &y1, &y2, &y3);
      wasm_v128_store(dstL + ia, y0); wasm_v128_store(dstR + ia, y1);
      wasm_v128_store(dstL + ib, y2); wasm_v128_store(dstR + ib, y3);
    }
    zL1b = wasm_f32x4_extract_lane(vz1, 2); zR1b = wasm_f32x4_extract_lane(vz1, 3);
    zL2b = wasm_f32x4_extract_lane(vz2, 2); zR2b = wasm_f32x4_extract_lane(vz2, 3);
    for (int i = mid + h; i < s1; i++) {
      float xL = L[i], xR = R[i];
      float yL = b0 * xL + zL1b; zL1b = b1 * xL - a1 * yL + zL2b; zL2b = b2 * xL - a2 * yL;
      float yR = b0 * xR + zR1b; zR1b = b1 * xR - a1 * yR + zR2b; zR2b = b2 * xR - a2 * yR;
      dstL[i] = yL; dstR[i] = yR;
    }
    return;
  }
  float zL1 = 0.0f, zL2 = 0.0f, zR1 = 0.0f, zR2 = 0.0f;
  for (int i = s0; i < s1; i++) {
    float xL = L[i], xR = R[i];
    float yL = b0 * xL + zL1; zL1 = b1 * xL - a1 * yL + zL2; zL2 = b2 * xL - a2 * yL;
    float yR = b0 * xR + zR1; zR1 = b1 * xR - a1 * yR + zR2; zR2 = b2 * xR - a2 * yR;
    dstL[i] = yL; dstR[i] = yR;
  }
}

AUDIO_EXPORT("biquad_mono_f32")
void biquad_mono_f32(
  const float *in, float *out, int n,
  double b0d, double b1d, double b2d, double a1d, double a2d
) {
  if (n <= 0) return;
  const float b0 = (float)b0d, b1 = (float)b1d, b2 = (float)b2d, a1 = (float)a1d, a2 = (float)a2d;
  float z1 = 0.0f, z2 = 0.0f;
  for (int i = 0; i < n; i++) {
    float x = in[i]; float y = b0 * x + z1; z1 = b1 * x - a1 * y + z2; z2 = b2 * x - a2 * y; out[i] = y;
  }
}

AUDIO_EXPORT("comb_stereo_f32")
void comb_stereo_f32(
  const float *L, const float *R, float *dstL, float *dstR,
  int n, int dL, int dR, double fbD, double wMixD
) {
  if (n <= 0 || dL < 1 || dL > 2048 || dR < 1 || dR > 2048) return;
  float *bufL = g_comb1L, *bufR = g_comb1R;
  for (int i = 0; i < dL; i++) bufL[i] = 0.0f;
  for (int i = 0; i < dR; i++) bufR[i] = 0.0f;
  int pL = 0, pR = 0;
  const float fb = (float)fbD, wMix = (float)wMixD, dry = (float)(1.0 - wMixD * 0.45);
  for (int i = 0; i < n; i++) {
    float xL = L[i], tapL = bufL[pL]; bufL[pL] = xL + tapL * fb; if (++pL == dL) pL = 0; dstL[i] = xL * dry + tapL * wMix;
    float xR = R[i], tapR = bufR[pR]; bufR[pR] = xR + tapR * fb; if (++pR == dR) pR = 0; dstR[i] = xR * dry + tapR * wMix;
  }
}

/* =========================================================================
 * 5. Stereo Stamp Mixing (SIMD128 f32x4 for pitch=1, 32.32 Fixed-Point Resample)
 * ========================================================================= */

AUDIO_EXPORT("mix_stamp_f32")
void mix_stamp_f32(
  float *dstL, float *dstR,
  const float *srcL, const float *srcR,
  int dstLen, int fullSrcLen, int start,
  int sStart, int sEnd,
  double gLd, double gRd, double pitch
) {
  if (dstLen <= 0 || fullSrcLen <= 0 || sStart < 0 || sStart >= sEnd || sEnd > fullSrcLen || !is_finite_f64(pitch) || !(pitch > 0.0)) return;
  const float gL = (float)gLd, gR = (float)gRd;
  int i0 = start < 0 ? -start : 0;
  int maxDst = dstLen - start;

  if (pitch == 1.0) {
    if (sStart > i0) i0 = sStart;
    int i1 = sEnd < maxDst ? sEnd : maxDst;
    if (i0 >= i1) return;
    v128_t vgL = wasm_f32x4_splat(gL), vgR = wasm_f32x4_splat(gR);
    int i = i0;
    for (; i + 8 <= i1; i += 8) {
      int di = start + i;
      wasm_v128_store(dstL + di, wasm_f32x4_add(wasm_v128_load(dstL + di), wasm_f32x4_mul(wasm_v128_load(srcL + i), vgL)));
      wasm_v128_store(dstL + di + 4, wasm_f32x4_add(wasm_v128_load(dstL + di + 4), wasm_f32x4_mul(wasm_v128_load(srcL + i + 4), vgL)));
      wasm_v128_store(dstR + di, wasm_f32x4_add(wasm_v128_load(dstR + di), wasm_f32x4_mul(wasm_v128_load(srcR + i), vgR)));
      wasm_v128_store(dstR + di + 4, wasm_f32x4_add(wasm_v128_load(dstR + di + 4), wasm_f32x4_mul(wasm_v128_load(srcR + i + 4), vgR)));
    }
    for (; i + 4 <= i1; i += 4) {
      int di = start + i;
      wasm_v128_store(dstL + di, wasm_f32x4_add(wasm_v128_load(dstL + di), wasm_f32x4_mul(wasm_v128_load(srcL + i), vgL)));
      wasm_v128_store(dstR + di, wasm_f32x4_add(wasm_v128_load(dstR + di), wasm_f32x4_mul(wasm_v128_load(srcR + i), vgR)));
    }
    for (; i < i1; i++) { int di = start + i; dstL[di] += srcL[i] * gL; dstR[di] += srcR[i] * gR; }
    return;
  }

  int minIForSrc = sStart > 0 ? (int)w_ceil((double)(sStart - 1) / pitch) : 0;
  if (minIForSrc > i0) i0 = minIForSrc;
  int outSamples = (int)w_ceil((double)sEnd / pitch);
  int i1 = outSamples < maxDst ? outSamples : maxDst;
  if (sEnd >= fullSrcLen) {
    int maxPitchIdx = (int)w_ceil((double)(fullSrcLen - 1) / pitch);
    if (maxPitchIdx < i1) i1 = maxPitchIdx;
    while (i1 > i0 && (int)((double)(i1 - 1) * pitch) >= fullSrcLen - 1) i1--;
  } else {
    while (i1 > i0 && (int)((double)(i1 - 1) * pitch) >= sEnd) i1--;
  }
  if (i0 >= i1) return;

  int i = i0;
  double pos = (double)i0 * pitch;
  while (i < i1 && (int)pos < sStart) {
    int idx = (int)pos; float frac = (float)(pos - (double)idx); pos += pitch;
    int nextIdx = idx + 1;
    if (nextIdx >= sStart && nextIdx < sEnd) {
      int di = start + i; dstL[di] += srcL[nextIdx] * frac * gL; dstR[di] += srcR[nextIdx] * frac * gR;
    }
    i++;
  }

  int innerLim = (int)w_floor(((double)sEnd - 1.0001) / pitch);
  int innerEnd = innerLim < i1 ? innerLim : i1;
  if (i < innerEnd) {
    uint64_t posFx = (uint64_t)(pos * 4294967296.0);
    uint64_t stepFx = (uint64_t)(pitch * 4294967296.0);
    int innerStart = i;
    const v128_t vgL = wasm_f32x4_splat(gL), vgR = wasm_f32x4_splat(gR);
    for (; i + 4 <= innerEnd; i += 4) {
      int k0 = (int)(posFx >> 32); float f0 = (float)(uint32_t)posFx * INV_2_32_F; posFx += stepFx;
      int k1 = (int)(posFx >> 32); float f1 = (float)(uint32_t)posFx * INV_2_32_F; posFx += stepFx;
      int k2 = (int)(posFx >> 32); float f2 = (float)(uint32_t)posFx * INV_2_32_F; posFx += stepFx;
      int k3 = (int)(posFx >> 32); float f3 = (float)(uint32_t)posFx * INV_2_32_F; posFx += stepFx;
      v128_t vf = wasm_f32x4_make(f0, f1, f2, f3);
      v128_t l0 = wasm_f32x4_make(srcL[k0], srcL[k1], srcL[k2], srcL[k3]);
      v128_t l1 = wasm_f32x4_make(srcL[k0 + 1], srcL[k1 + 1], srcL[k2 + 1], srcL[k3 + 1]);
      v128_t r0 = wasm_f32x4_make(srcR[k0], srcR[k1], srcR[k2], srcR[k3]);
      v128_t r1 = wasm_f32x4_make(srcR[k0 + 1], srcR[k1 + 1], srcR[k2 + 1], srcR[k3 + 1]);
      v128_t vL = wasm_f32x4_mul(wasm_f32x4_add(l0, wasm_f32x4_mul(wasm_f32x4_sub(l1, l0), vf)), vgL);
      v128_t vR = wasm_f32x4_mul(wasm_f32x4_add(r0, wasm_f32x4_mul(wasm_f32x4_sub(r1, r0), vf)), vgR);
      int di = start + i;
      wasm_v128_store(dstL + di, wasm_f32x4_add(wasm_v128_load(dstL + di), vL));
      wasm_v128_store(dstR + di, wasm_f32x4_add(wasm_v128_load(dstR + di), vR));
    }
    for (; i < innerEnd; i++) {
      int idx = (int)(posFx >> 32);
      float frac = (float)(uint32_t)posFx * INV_2_32_F;
      posFx += stepFx;
      int di = start + i;
      float l0 = srcL[idx], r0 = srcR[idx];
      dstL[di] += (l0 + (srcL[idx + 1] - l0) * frac) * gL;
      dstR[di] += (r0 + (srcR[idx + 1] - r0) * frac) * gR;
    }
    pos += pitch * (double)(i - innerStart);
  }

  for (; i < i1; i++) {
    int idx = (int)pos; float frac = (float)(pos - (double)idx); pos += pitch;
    if (idx >= sEnd) break;
    int di = start + i;
    float l0 = idx >= sStart ? srcL[idx] : 0.0f;
    float r0 = idx >= sStart ? srcR[idx] : 0.0f;
    int nextIdx = idx + 1;
    float l1 = (nextIdx >= sStart && nextIdx < sEnd) ? srcL[nextIdx] : 0.0f;
    float r1 = (nextIdx >= sStart && nextIdx < sEnd) ? srcR[nextIdx] : 0.0f;
    dstL[di] += (l0 + (l1 - l0) * frac) * gL;
    dstR[di] += (r0 + (r1 - r0) * frac) * gR;
  }
}

/* =========================================================================
 * 6. Full-Layer Dry Stem Synthesizer (4-Stripe Vertical SIMD128 + Decoupled SVF!)
 * ========================================================================= */

#define MAT_ROAR 1
#define MAT_SUBPULSE 2
#define MAT_BUZZ 4
#define MAT_EMBERS 8
#define MAT_TICKS 16
#define BLK_CHUNK 4096

/* Static BSS chunk tables (0 bytes in .wasm binary, supports arbitrary clip lengths via chunking) */
static float g_blk_fc1[BLK_CHUNK];
static float g_blk_fc2[BLK_CHUNK];
static float g_blk_gL[BLK_CHUNK];
static float g_blk_gR[BLK_CHUNK];
static float g_blk_dgL[BLK_CHUNK];
static float g_blk_dgR[BLK_CHUNK];
static float g_blk_aux1[BLK_CHUNK];
static double g_blk_ph[BLK_CHUNK];
static uint32_t g_blk_rng[BLK_CHUNK];
static uint8_t g_blk_act[BLK_CHUNK];

static inline float pink_scalar_step(
  float w, float *pb0, float *pb1, float *pb2, float *pb3, float *pb4, float *pb5, float *pb6
) {
  float p0 = 0.99886f * (*pb0) + w * 0.0555179f;
  float p1 = 0.99332f * (*pb1) + w * 0.0750759f;
  float p2 = 0.96900f * (*pb2) + w * 0.1538520f;
  float p3 = 0.86650f * (*pb3) + w * 0.3104856f;
  float p4 = 0.55000f * (*pb4) + w * 0.5329522f;
  float p5 = -0.7616f * (*pb5) - w * 0.0168980f;
  *pb0 = p0; *pb1 = p1; *pb2 = p2; *pb3 = p3; *pb4 = p4; *pb5 = p5;
  float pk = ((p0 + p1) + (p2 + p3) + (p4 + p5) + ((*pb6) + w * 0.5362f)) * 0.11f;
  *pb6 = w * 0.115926f;
  return pk;
}

static inline v128_t pink_simd4_step(
  v128_t w,
  v128_t *p0, v128_t *p1, v128_t *p2, v128_t *p3, v128_t *p4, v128_t *p5, v128_t *p6
) {
  *p0 = wasm_f32x4_add(wasm_f32x4_mul(*p0, wasm_f32x4_splat(0.99886f)), wasm_f32x4_mul(w, wasm_f32x4_splat(0.0555179f)));
  *p1 = wasm_f32x4_add(wasm_f32x4_mul(*p1, wasm_f32x4_splat(0.99332f)), wasm_f32x4_mul(w, wasm_f32x4_splat(0.0750759f)));
  *p2 = wasm_f32x4_add(wasm_f32x4_mul(*p2, wasm_f32x4_splat(0.96900f)), wasm_f32x4_mul(w, wasm_f32x4_splat(0.1538520f)));
  *p3 = wasm_f32x4_add(wasm_f32x4_mul(*p3, wasm_f32x4_splat(0.86650f)), wasm_f32x4_mul(w, wasm_f32x4_splat(0.3104856f)));
  *p4 = wasm_f32x4_add(wasm_f32x4_mul(*p4, wasm_f32x4_splat(0.55000f)), wasm_f32x4_mul(w, wasm_f32x4_splat(0.5329522f)));
  *p5 = wasm_f32x4_sub(wasm_f32x4_mul(*p5, wasm_f32x4_splat(-0.7616f)), wasm_f32x4_mul(w, wasm_f32x4_splat(0.0168980f)));
  v128_t sum = wasm_f32x4_add(
    wasm_f32x4_add(wasm_f32x4_add(*p0, *p1), wasm_f32x4_add(*p2, *p3)),
    wasm_f32x4_add(wasm_f32x4_add(*p4, *p5), wasm_f32x4_add(*p6, wasm_f32x4_mul(w, wasm_f32x4_splat(0.5362f))))
  );
  *p6 = wasm_f32x4_mul(w, wasm_f32x4_splat(0.115926f));
  return wasm_f32x4_mul(sum, wasm_f32x4_splat(0.11f));
}

typedef struct {
  float pb0, pb1, pb2, pb3, pb4, pb5, pb6;
  float lp1, bp1, lp2, bp2, brown;
} SynFilterState;

static void synth_warmup_stripe(
  SynFilterState *st, int bTarget, int mixType, int rngPerSample, float invQ1, float invQ2
) {
  st->pb0 = st->pb1 = st->pb2 = st->pb3 = st->pb4 = st->pb5 = st->pb6 = 0.0f;
  st->lp1 = st->bp1 = st->lp2 = st->bp2 = st->brown = 0.0f;
  int b0 = bTarget - 32;
  if (b0 < 0) b0 = 0;
  float pb0 = 0, pb1 = 0, pb2 = 0, pb3 = 0, pb4 = 0, pb5 = 0, pb6 = 0;
  float lp1 = 0, bp1 = 0, lp2 = 0, bp2 = 0, brown = 0;
  float brW = mixType == 2 ? 2.4f : (mixType == 1 ? 1.45f : 0.0f);
  float pkW = mixType == 2 ? 0.35f : (mixType == 1 ? 0.72f : 1.15f);
  for (int b = b0; b < bTarget; b++) {
    if (!g_blk_act[b]) continue;
    uint32_t ra = g_blk_rng[b];
    float fc1 = g_blk_fc1[b], fc2 = g_blk_fc2[b];
    float c1 = 1.0f - fc1 * (invQ1 + fc1), c2 = 1.0f - fc2 * (invQ2 + fc2);
    float lp1Lag = lp1 - fc1 * bp1, lp2Lag = lp2 - fc2 * bp2;
    float fc1Br = fc1 * brW, fc1Pk = fc1 * pkW;
    for (int t = 0; t < 32; t++) {
      float pk = pink_scalar_step(rng_next_pm1_f32(&ra), &pb0, &pb1, &pb2, &pb3, &pb4, &pb5, &pb6);
      if (rngPerSample == 2) ra += 0x6d2b79f5U;
      if (mixType != 0) brown = brown * 0.965f + pk * 0.24f;
      float nbp1 = c1 * bp1 - fc1 * lp1Lag + (mixType != 0 ? (brown * fc1Br + pk * fc1Pk) : (pk * fc1Pk));
      lp1Lag += fc1 * bp1; bp1 = nbp1;
      float nbp2 = c2 * bp2 - fc2 * lp2Lag + pk * fc2;
      lp2Lag += fc2 * bp2; bp2 = nbp2;
    }
    lp1 = lp1Lag + fc1 * bp1;
    lp2 = lp2Lag + fc2 * bp2;
  }
  st->pb0 = pb0; st->pb1 = pb1; st->pb2 = pb2; st->pb3 = pb3; st->pb4 = pb4; st->pb5 = pb5; st->pb6 = pb6;
  st->lp1 = lp1; st->bp1 = bp1; st->lp2 = lp2; st->bp2 = bp2; st->brown = brown;
}

static void synth_scalar_block(
  float *bL, float *bR, int idx0, int cnt,
  SynFilterState *st, uint32_t *pRng,
  float fc1, float fc2, float invQ1, float invQ2,
  float gL, float gR, float dgL, float dgR,
  int mixType, int flags, float aux1, double phStart, double twoPiOverSr, double invSr
) {
  const int hasRoar = (flags & MAT_ROAR) != 0;
  const int hasSubPulse = (flags & MAT_SUBPULSE) != 0;
  const int hasBuzz = (flags & MAT_BUZZ) != 0;
  const int hasEmbers = (flags & MAT_EMBERS) != 0;
  const int hasTicks = (flags & MAT_TICKS) != 0;
  const int hasExtra = flags != 0;
  uint32_t rngA = *pRng;
  float pb0 = st->pb0, pb1 = st->pb1, pb2 = st->pb2, pb3 = st->pb3, pb4 = st->pb4, pb5 = st->pb5, pb6 = st->pb6;
  float lp1 = st->lp1, bp1 = st->bp1, lp2 = st->lp2, bp2 = st->bp2, brown = st->brown;
  float c1 = 1.0f - fc1 * (invQ1 + fc1), c2 = 1.0f - fc2 * (invQ2 + fc2);
  float lp1Lag = lp1 - fc1 * bp1, lp2Lag = lp2 - fc2 * bp2;
  int blkEnd = idx0 + cnt;

  if (!hasExtra) {
    if (mixType == 0) {
      float fc1_115 = fc1 * 1.15f;
      for (int j = idx0; j < blkEnd; j++) {
        float pk = pink_scalar_step(rng_next_pm1_f32(&rngA), &pb0, &pb1, &pb2, &pb3, &pb4, &pb5, &pb6);
        float nbp1 = c1 * bp1 - fc1 * lp1Lag + pk * fc1_115; lp1Lag += fc1 * bp1; bp1 = nbp1;
        float nbp2 = c2 * bp2 - fc2 * lp2Lag + pk * fc2; lp2Lag += fc2 * bp2; bp2 = nbp2;
        float sig = bp1 * 1.35f + bp2 * 0.52f;
        bL[j] += sig * gL; bR[j] += sig * gR; gL += dgL; gR += dgR;
      }
    } else {
      float fc1Br = fc1 * (mixType == 2 ? 2.4f : 1.45f);
      float fc1Pk = fc1 * (mixType == 2 ? 0.35f : 0.72f);
      for (int j = idx0; j < blkEnd; j++) {
        float pk = pink_scalar_step(rng_next_pm1_f32(&rngA), &pb0, &pb1, &pb2, &pb3, &pb4, &pb5, &pb6);
        brown = brown * 0.965f + pk * 0.24f;
        float nbp1 = c1 * bp1 - fc1 * lp1Lag + (brown * fc1Br + pk * fc1Pk); lp1Lag += fc1 * bp1; bp1 = nbp1;
        float nbp2 = c2 * bp2 - fc2 * lp2Lag + pk * fc2; lp2Lag += fc2 * bp2; bp2 = nbp2;
        float sig = bp1 * 1.35f + bp2 * 0.52f;
        bL[j] += sig * gL; bR[j] += sig * gR; gL += dgL; gR += dgR;
      }
    }
  } else if (hasRoar && !hasSubPulse && !hasBuzz && !hasTicks) {
    float roarGain = aux1;
    float fc1Br = fc1 * 2.4f, fc1Pk = fc1 * 0.35f;
    if (!hasEmbers) {
      for (int j = idx0; j < blkEnd; j++) {
        float pk = pink_scalar_step(rng_next_pm1_f32(&rngA), &pb0, &pb1, &pb2, &pb3, &pb4, &pb5, &pb6);
        brown = brown * 0.965f + pk * 0.24f;
        float nbp1 = c1 * bp1 - fc1 * lp1Lag + (brown * fc1Br + pk * fc1Pk); lp1Lag += fc1 * bp1; bp1 = nbp1;
        float nbp2 = c2 * bp2 - fc2 * lp2Lag + pk * fc2; lp2Lag += fc2 * bp2; bp2 = nbp2;
        float sig = bp1 * 1.35f + bp2 * 0.52f + brown * roarGain;
        bL[j] += sig * gL; bR[j] += sig * gR; gL += dgL; gR += dgR;
      }
    } else {
      float embThresh = (float)(0.0005 * (double)phStart);
      for (int j = idx0; j < blkEnd; j++) {
        float pk = pink_scalar_step(rng_next_pm1_f32(&rngA), &pb0, &pb1, &pb2, &pb3, &pb4, &pb5, &pb6);
        brown = brown * 0.965f + pk * 0.24f;
        float nbp1 = c1 * bp1 - fc1 * lp1Lag + (brown * fc1Br + pk * fc1Pk); lp1Lag += fc1 * bp1; bp1 = nbp1;
        float nbp2 = c2 * bp2 - fc2 * lp2Lag + pk * fc2; lp2Lag += fc2 * bp2; bp2 = nbp2;
        float sig = bp1 * 1.35f + bp2 * 0.52f + brown * roarGain;
        if (rng_next_f32(&rngA) < embThresh) sig += rng_next_pm1_f32(&rngA) * 1.25f;
        bL[j] += sig * gL; bR[j] += sig * gR; gL += dgL; gR += dgR;
      }
    }
  } else if (hasSubPulse && !hasRoar && !hasBuzz && !hasEmbers && !hasTicks) {
    double energy = (double)aux1;
    double w1 = twoPiOverSr * (48.0 + energy * 14.0), w2 = w1 * 1.07;
    float s1D = (float)fast_sin_small(w1), c1D = (float)fast_cos_small(w1);
    float s2D = (float)fast_sin_small(w2), c2D = (float)fast_cos_small(w2);
    double s1vd, c1vd, s2vd, c2vd;
    w_sincos(phStart, &s1vd, &c1vd); w_sincos(phStart * 1.07, &s2vd, &c2vd);
    float s1v = (float)s1vd, c1v = (float)c1vd, s2v = (float)s2vd, c2v = (float)c2vd;
    float e55 = (float)(0.55 * energy), e35 = (float)(0.35 * energy);
    float fc1Br = fc1 * 2.4f, fc1Pk = fc1 * 0.35f;
    for (int j = idx0; j < blkEnd; j++) {
      float ns1 = s1v * c1D + c1v * s1D; c1v = c1v * c1D - s1v * s1D; s1v = ns1;
      float ns2 = s2v * c2D + c2v * s2D; c2v = c2v * c2D - s2v * s2D; s2v = ns2;
      float pk = pink_scalar_step(rng_next_pm1_f32(&rngA), &pb0, &pb1, &pb2, &pb3, &pb4, &pb5, &pb6);
      brown = brown * 0.965f + pk * 0.24f;
      float nbp1 = c1 * bp1 - fc1 * lp1Lag + (brown * fc1Br + pk * fc1Pk); lp1Lag += fc1 * bp1; bp1 = nbp1;
      float nbp2 = c2 * bp2 - fc2 * lp2Lag + pk * fc2; lp2Lag += fc2 * bp2; bp2 = nbp2;
      float sig = bp1 * 1.35f + bp2 * 0.52f + s1v * e55 + s2v * e35;
      bL[j] += sig * gL; bR[j] += sig * gR; gL += dgL; gR += dgR;
    }
  } else if (hasTicks && !hasRoar && !hasSubPulse && !hasBuzz && !hasEmbers) {
    float tickThresh = (float)(0.0006 * (double)aux1);
    float fc1_115 = fc1 * 1.15f;
    for (int j = idx0; j < blkEnd; j++) {
      float pk = pink_scalar_step(rng_next_pm1_f32(&rngA), &pb0, &pb1, &pb2, &pb3, &pb4, &pb5, &pb6);
      float nbp1 = c1 * bp1 - fc1 * lp1Lag + pk * fc1_115; lp1Lag += fc1 * bp1; bp1 = nbp1;
      float nbp2 = c2 * bp2 - fc2 * lp2Lag + pk * fc2; lp2Lag += fc2 * bp2; bp2 = nbp2;
      float sig = bp1 * 1.35f + bp2 * 0.52f;
      if (rng_next_f32(&rngA) < tickThresh) {
        sig += (float)(w_sin(TWO_PI_D * (3400.0 + (double)rng_next_f32(&rngA) * 2200.0) * ((double)j * invSr)) * 0.65);
      }
      bL[j] += sig * gL; bR[j] += sig * gR; gL += dgL; gR += dgR;
    }
  } else {
    double energy = (double)aux1;
    float roarGain = hasRoar ? (float)(2.2 * (0.6 + 0.4 * fbm1_d(((double)(idx0 + (cnt >> 1)) * invSr) * 6.5))) : 0.0f;
    double wSub = hasSubPulse ? twoPiOverSr * (48.0 + energy * 14.0) : 0.0;
    double wBuzz = hasBuzz ? twoPiOverSr * (120.0 + energy * 65.0) : 0.0;
    float sBD = (float)fast_sin_small(wBuzz), cBD = (float)fast_cos_small(wBuzz);
    double sBd = 0.0, cBd = 1.0;
    if (hasBuzz) w_sincos(phStart, &sBd, &cBd);
    float sB = (float)sBd, cB = (float)cBd;
    double subPh = phStart;
    float buzzAmp = (float)(0.09 * energy), buzzThresh = (float)(0.0007 * energy);
    for (int j = idx0; j < blkEnd; j++) {
      float pk = pink_scalar_step(rng_next_pm1_f32(&rngA), &pb0, &pb1, &pb2, &pb3, &pb4, &pb5, &pb6);
      brown = brown * 0.965f + pk * 0.24f;
      float srcN = mixType == 2 ? (brown * 2.4f + pk * 0.35f)
        : (mixType == 1 ? (brown * 1.45f + pk * 0.72f) : pk * 1.15f);
      float nbp1 = c1 * bp1 - fc1 * lp1Lag + srcN * fc1; lp1Lag += fc1 * bp1; bp1 = nbp1;
      float nbp2 = c2 * bp2 - fc2 * lp2Lag + pk * fc2; lp2Lag += fc2 * bp2; bp2 = nbp2;
      float sig = bp1 * 1.35f + bp2 * 0.52f;
      if (hasRoar) sig += brown * roarGain;
      if (hasSubPulse) { subPh += wSub; sig += (float)((w_sin(subPh) * 0.55 + w_sin(subPh * 1.07) * 0.35) * energy); }
      if (hasBuzz) {
        float nsB = sB * cBD + cB * sBD; cB = cB * cBD - sB * sBD; sB = nsB;
        sig = sig * 0.8f + fast_tanh_f(sB * 2.2f) * buzzAmp;
        if (rng_next_f32(&rngA) < buzzThresh) sig += rng_next_pm1_f32(&rngA) * 1.35f;
      }
      bL[j] += sig * gL; bR[j] += sig * gR; gL += dgL; gR += dgR;
    }
  }
  st->pb0 = pb0; st->pb1 = pb1; st->pb2 = pb2; st->pb3 = pb3; st->pb4 = pb4; st->pb5 = pb5; st->pb6 = pb6;
  st->lp1 = lp1Lag + fc1 * bp1; st->bp1 = bp1;
  st->lp2 = lp2Lag + fc2 * bp2; st->bp2 = bp2;
  st->brown = brown;
  *pRng = rngA;
}

AUDIO_EXPORT("synth_layer_dry_f32")
void synth_layer_dry_f32(
  float *bL, float *bR, int s0, int s1,
  const double *ptsT, const double *ptsAdv, const double *ptsPan, const double *ptsErode,
  int nPts, double fps, double invMaxAdv, double t0Pts,
  uint32_t rngA,
  double fLo, double fSpan, double f2Lo, double f2Span,
  double invQ1D, double invQ2D, double matGain141,
  int mixType, int flags
) {
  (void)ptsT;
  if (s0 < 0 || s1 <= s0 || nPts <= 0) {
    g_out_stats[0] = (double)(s1 > 0 ? s1 : 0);
    g_out_stats[1] = 0.0;
    return;
  }
  const double SR = 44100.0;
  const double invSr = 1.0 / SR;
  const double piOverSr = PI_D * invSr;
  const double twoPiOverSr = TWO_PI_D * invSr;
  const double atkBlock32 = w_pow(1.0 - 0.018, 32.0);
  const double relBlock32 = w_pow(1.0 - 0.0008, 32.0);

  SynFilterState st = { 0 };
  double subPh = 0.0, buzzPh = 0.0, env = 0.0;

  const float invQ1 = (float)invQ1D, invQ2 = (float)invQ2D;
  const int hasRoar = (flags & MAT_ROAR) != 0;
  const int hasSubPulse = (flags & MAT_SUBPULSE) != 0;
  const int hasBuzz = (flags & MAT_BUZZ) != 0;
  const int hasEmbers = (flags & MAT_EMBERS) != 0;
  const int hasTicks = (flags & MAT_TICKS) != 0;
  const int hasExtra = flags != 0;
  const int rngPerSample = (hasEmbers || hasTicks || hasBuzz) ? 2 : 1;
  const int lastIdx = nPts - 1;
  const float fc1Lo = (float)clamp_d(2.0 * fast_sin_small(piOverSr * fLo), 0.008, 1.15);
  const float fc2Lo = (float)clamp_d(2.0 * fast_sin_small(piOverSr * f2Lo), 0.012, 1.25);

  /* Classify fast SIMD mode: 0=steel, 1=warm, 2=roar, 3=flame(roar+embers), 4=subPulse, 5=ticks, 6=buzz, 7=general */
  int mode = 7;
  if (!hasExtra) mode = (mixType == 0) ? 0 : 1;
  else if (hasRoar && !hasSubPulse && !hasBuzz && !hasTicks) mode = hasEmbers ? 3 : 2;
  else if (hasSubPulse && !hasRoar && !hasBuzz && !hasEmbers && !hasTicks) mode = 4;
  else if (hasTicks && !hasRoar && !hasSubPulse && !hasBuzz && !hasEmbers) mode = 5;
  else if (hasBuzz && !hasRoar && !hasSubPulse && !hasEmbers && !hasTicks) mode = 6;

  int lDry0 = s1, lDry1 = 0;
  int totalFullBlocks = (s1 - s0) >> 5;
  int chunkBaseIdx = s0;
  int remBlocks = totalFullBlocks;

  while (remBlocks > 0) {
    int cBlocks = remBlocks > BLK_CHUNK ? BLK_CHUNK : remBlocks;
    uint32_t rngCur = rngA;

    /* Block-rate pre-pass for this chunk */
    for (int b = 0; b < cBlocks; b++) {
      int bi = chunkBaseIdx + (b << 5);
      double tMid = (double)(bi + 16) * invSr;
      double fpos = (tMid - t0Pts) * fps;
      int k = (int)w_floor(fpos);
      int ka = k < 0 ? 0 : (k > lastIdx ? lastIdx : k);
      int kc = k + 1 < 0 ? 0 : (k + 1 > lastIdx ? lastIdx : k + 1);
      double fr = fpos - (double)k;
      double frC = fr < 0.0 ? 0.0 : (fr > 1.0 ? 1.0 : fr);

      double energy = 0.0, target = 0.0;
      float fc1 = fc1Lo, fc2 = fc2Lo;
      if (fpos >= -0.4 && fpos <= (double)nPts) {
        double rawE = (ptsAdv[ka] + (ptsAdv[kc] - ptsAdv[ka]) * frC) * invMaxAdv;
        energy = rawE < 0.0 ? 0.0 : (rawE > 1.0 ? 1.0 : rawE);
        if (energy > 0.0) {
          double se = w_sqrt(energy);
          double erode = ptsErode[ka] + (ptsErode[kc] - ptsErode[ka]) * frC;
          target = lut_pow_from_sqrt(g_pow072_lut, se) * (1.0 - 0.55 * erode);
          double f1 = fLo + fSpan * lut_pow_from_sqrt(g_pow082_lut, se);
          double f2 = f2Lo + f2Span * (se * w_sqrt(se));
          fc1 = (float)clamp_d(2.0 * fast_sin_small(piOverSr * f1), 0.008, 1.15);
          fc2 = (float)clamp_d(2.0 * fast_sin_small(piOverSr * f2), 0.012, 1.25);
        }
      }

      double decayFactor = target > env ? atkBlock32 : relBlock32;
      double envNext = target + (env - target) * decayFactor;
      g_blk_rng[b] = rngCur;
      rngCur += 0x6d2b79f5U * (uint32_t)(32 * rngPerSample);

      if (target == 0.0 && env < 1e-5) {
        g_blk_act[b] = 0;
        g_blk_fc1[b] = fc1; g_blk_fc2[b] = fc2;
        g_blk_gL[b] = 0.0f; g_blk_gR[b] = 0.0f; g_blk_dgL[b] = 0.0f; g_blk_dgR[b] = 0.0f;
        g_blk_aux1[b] = 0.0f; g_blk_ph[b] = 0.0;
        env = envNext;
        continue;
      }

      if (bi < lDry0) lDry0 = bi;
      if (bi + 32 > lDry1) lDry1 = bi + 32;

      double pan = ptsPan[ka] + (ptsPan[kc] - ptsPan[ka]) * frC;
      double ang = clamp_d(((pan + 1.0) * PI_D) * 0.25, 0.0, HALF_PI_D);
      double sAng, cAng;
      fast_sincos_q1(ang, &sAng, &cAng);
      double pL = cAng * matGain141, pR = sAng * matGain141;
      float gL = (float)(env * pL), gR = (float)(env * pR);
      float dgL = (float)((envNext * pL - (double)gL) * 0.03125);
      float dgR = (float)((envNext * pR - (double)gR) * 0.03125);
      env = envNext;

      g_blk_act[b] = 1;
      g_blk_fc1[b] = fc1; g_blk_fc2[b] = fc2;
      g_blk_gL[b] = gL; g_blk_gR[b] = gR; g_blk_dgL[b] = dgL; g_blk_dgR[b] = dgR;

      if (mode == 2 || mode == 3) {
        g_blk_aux1[b] = (float)(2.2 * (0.6 + 0.4 * fbm1_d(tMid * 6.5)));
        g_blk_ph[b] = energy;
      } else if (mode == 4) {
        g_blk_aux1[b] = (float)energy;
        g_blk_ph[b] = subPh;
        subPh += twoPiOverSr * (48.0 + energy * 14.0) * 32.0;
      } else if (mode == 6) {
        g_blk_aux1[b] = (float)energy;
        g_blk_ph[b] = buzzPh;
        buzzPh += twoPiOverSr * (120.0 + energy * 65.0) * 32.0;
      } else {
        g_blk_aux1[b] = (float)energy;
        g_blk_ph[b] = hasSubPulse ? subPh : buzzPh;
        if (hasSubPulse) subPh += twoPiOverSr * (48.0 + energy * 14.0) * 32.0;
        if (hasBuzz) buzzPh += twoPiOverSr * (120.0 + energy * 65.0) * 32.0;
      }
    }

    /* mode == 3 (flame: roar + stochastic 3rd-RNG embers) keeps exact sequential PRNG phase for >0.9999 envCos */
    int qBlocks = (cBlocks >= 48 && mode <= 6 && mode != 3) ? (cBlocks >> 2) : 0;
    if (qBlocks > 0) {
      /* Initialize 4 stripe states (lane 0 = exact incoming, lanes 1..3 = 12-block warmup) */
      SynFilterState sSt[4];
      sSt[0] = st;
      for (int m = 1; m < 4; m++) {
        synth_warmup_stripe(&sSt[m], m * qBlocks, mixType, rngPerSample, invQ1, invQ2);
      }

      v128_t vp0 = wasm_f32x4_make(sSt[0].pb0, sSt[1].pb0, sSt[2].pb0, sSt[3].pb0);
      v128_t vp1 = wasm_f32x4_make(sSt[0].pb1, sSt[1].pb1, sSt[2].pb1, sSt[3].pb1);
      v128_t vp2 = wasm_f32x4_make(sSt[0].pb2, sSt[1].pb2, sSt[2].pb2, sSt[3].pb2);
      v128_t vp3 = wasm_f32x4_make(sSt[0].pb3, sSt[1].pb3, sSt[2].pb3, sSt[3].pb3);
      v128_t vp4 = wasm_f32x4_make(sSt[0].pb4, sSt[1].pb4, sSt[2].pb4, sSt[3].pb4);
      v128_t vp5 = wasm_f32x4_make(sSt[0].pb5, sSt[1].pb5, sSt[2].pb5, sSt[3].pb5);
      v128_t vp6 = wasm_f32x4_make(sSt[0].pb6, sSt[1].pb6, sSt[2].pb6, sSt[3].pb6);
      v128_t vlp1 = wasm_f32x4_make(sSt[0].lp1, sSt[1].lp1, sSt[2].lp1, sSt[3].lp1);
      v128_t vbp1 = wasm_f32x4_make(sSt[0].bp1, sSt[1].bp1, sSt[2].bp1, sSt[3].bp1);
      v128_t vlp2 = wasm_f32x4_make(sSt[0].lp2, sSt[1].lp2, sSt[2].lp2, sSt[3].lp2);
      v128_t vbp2 = wasm_f32x4_make(sSt[0].bp2, sSt[1].bp2, sSt[2].bp2, sSt[3].bp2);
      v128_t vbr = wasm_f32x4_make(sSt[0].brown, sSt[1].brown, sSt[2].brown, sSt[3].brown);
      v128_t vrng = wasm_i32x4_make(
        (int32_t)g_blk_rng[0], (int32_t)g_blk_rng[qBlocks],
        (int32_t)g_blk_rng[qBlocks * 2], (int32_t)g_blk_rng[qBlocks * 3]
      );

      const v128_t vinvQ1 = wasm_f32x4_splat(invQ1), vinvQ2 = wasm_f32x4_splat(invQ2);
      const v128_t vone = wasm_f32x4_splat(1.0f);
      const v128_t v135 = wasm_f32x4_splat(1.35f), v052 = wasm_f32x4_splat(0.52f);
      const v128_t v965 = wasm_f32x4_splat(0.965f), v024 = wasm_f32x4_splat(0.24f);
      const v128_t v115 = wasm_f32x4_splat(1.15f);
      const v128_t vBrW = wasm_f32x4_splat(mixType == 2 ? 2.4f : (mixType == 1 ? 1.45f : 0.0f));
      const v128_t vPkW = wasm_f32x4_splat(mixType == 2 ? 0.35f : (mixType == 1 ? 0.72f : 1.15f));
      const v128_t vRngSkip = wasm_i32x4_splat((int32_t)(0x6d2b79f5U * (uint32_t)(32 * rngPerSample)));

      for (int sb = 0; sb < qBlocks; sb++) {
        int b0 = sb, b1 = sb + qBlocks, b2 = sb + qBlocks * 2, b3 = sb + qBlocks * 3;
        uint8_t a0 = g_blk_act[b0], a1 = g_blk_act[b1], a2 = g_blk_act[b2], a3 = g_blk_act[b3];
        if (!(a0 | a1 | a2 | a3)) {
          vrng = wasm_i32x4_add(vrng, vRngSkip);
          continue;
        }

        v128_t vfc1 = wasm_f32x4_make(g_blk_fc1[b0], g_blk_fc1[b1], g_blk_fc1[b2], g_blk_fc1[b3]);
        v128_t vfc2 = wasm_f32x4_make(g_blk_fc2[b0], g_blk_fc2[b1], g_blk_fc2[b2], g_blk_fc2[b3]);
        v128_t vc1 = wasm_f32x4_sub(vone, wasm_f32x4_mul(vfc1, wasm_f32x4_add(vinvQ1, vfc1)));
        v128_t vc2 = wasm_f32x4_sub(vone, wasm_f32x4_mul(vfc2, wasm_f32x4_add(vinvQ2, vfc2)));
        v128_t vlp1Lag = wasm_f32x4_sub(vlp1, wasm_f32x4_mul(vfc1, vbp1));
        v128_t vlp2Lag = wasm_f32x4_sub(vlp2, wasm_f32x4_mul(vfc2, vbp2));

        float *pL0 = bL + chunkBaseIdx + (b0 << 5), *pR0 = bR + chunkBaseIdx + (b0 << 5);
        float *pL1 = bL + chunkBaseIdx + (b1 << 5), *pR1 = bR + chunkBaseIdx + (b1 << 5);
        float *pL2 = bL + chunkBaseIdx + (b2 << 5), *pR2 = bR + chunkBaseIdx + (b2 << 5);
        float *pL3 = bL + chunkBaseIdx + (b3 << 5), *pR3 = bR + chunkBaseIdx + (b3 << 5);

        #define INIT_GAIN_VECS(M, BI) \
          float gL_##M = g_blk_gL[BI], dgL_##M = g_blk_dgL[BI]; \
          float gR_##M = g_blk_gR[BI], dgR_##M = g_blk_dgR[BI]; \
          v128_t vgL_##M = wasm_f32x4_make(gL_##M, gL_##M + dgL_##M, gL_##M + dgL_##M * 2.0f, gL_##M + dgL_##M * 3.0f); \
          v128_t vgR_##M = wasm_f32x4_make(gR_##M, gR_##M + dgR_##M, gR_##M + dgR_##M * 2.0f, gR_##M + dgR_##M * 3.0f); \
          v128_t vdgL4_##M = wasm_f32x4_splat(dgL_##M * 4.0f); \
          v128_t vdgR4_##M = wasm_f32x4_splat(dgR_##M * 4.0f);
        INIT_GAIN_VECS(0, b0)
        INIT_GAIN_VECS(1, b1)
        INIT_GAIN_VECS(2, b2)
        INIT_GAIN_VECS(3, b3)
        #undef INIT_GAIN_VECS

        const int all4 = a0 & a1 & a2 & a3;
        #define FLUSH_4SAMPLES(S0, S1, S2, S3, T) do { \
          transpose4x4_f32(&(S0), &(S1), &(S2), &(S3)); \
          if (__builtin_expect(all4, 1)) { \
            wasm_v128_store(pL0 + (T), wasm_f32x4_add(wasm_v128_load(pL0 + (T)), wasm_f32x4_mul(S0, vgL_0))); \
            wasm_v128_store(pR0 + (T), wasm_f32x4_add(wasm_v128_load(pR0 + (T)), wasm_f32x4_mul(S0, vgR_0))); \
            vgL_0 = wasm_f32x4_add(vgL_0, vdgL4_0); vgR_0 = wasm_f32x4_add(vgR_0, vdgR4_0); \
            wasm_v128_store(pL1 + (T), wasm_f32x4_add(wasm_v128_load(pL1 + (T)), wasm_f32x4_mul(S1, vgL_1))); \
            wasm_v128_store(pR1 + (T), wasm_f32x4_add(wasm_v128_load(pR1 + (T)), wasm_f32x4_mul(S1, vgR_1))); \
            vgL_1 = wasm_f32x4_add(vgL_1, vdgL4_1); vgR_1 = wasm_f32x4_add(vgR_1, vdgR4_1); \
            wasm_v128_store(pL2 + (T), wasm_f32x4_add(wasm_v128_load(pL2 + (T)), wasm_f32x4_mul(S2, vgL_2))); \
            wasm_v128_store(pR2 + (T), wasm_f32x4_add(wasm_v128_load(pR2 + (T)), wasm_f32x4_mul(S2, vgR_2))); \
            vgL_2 = wasm_f32x4_add(vgL_2, vdgL4_2); vgR_2 = wasm_f32x4_add(vgR_2, vdgR4_2); \
            wasm_v128_store(pL3 + (T), wasm_f32x4_add(wasm_v128_load(pL3 + (T)), wasm_f32x4_mul(S3, vgL_3))); \
            wasm_v128_store(pR3 + (T), wasm_f32x4_add(wasm_v128_load(pR3 + (T)), wasm_f32x4_mul(S3, vgR_3))); \
            vgL_3 = wasm_f32x4_add(vgL_3, vdgL4_3); vgR_3 = wasm_f32x4_add(vgR_3, vdgR4_3); \
          } else { \
            if (a0) { \
              wasm_v128_store(pL0 + (T), wasm_f32x4_add(wasm_v128_load(pL0 + (T)), wasm_f32x4_mul(S0, vgL_0))); \
              wasm_v128_store(pR0 + (T), wasm_f32x4_add(wasm_v128_load(pR0 + (T)), wasm_f32x4_mul(S0, vgR_0))); \
              vgL_0 = wasm_f32x4_add(vgL_0, vdgL4_0); vgR_0 = wasm_f32x4_add(vgR_0, vdgR4_0); \
            } \
            if (a1) { \
              wasm_v128_store(pL1 + (T), wasm_f32x4_add(wasm_v128_load(pL1 + (T)), wasm_f32x4_mul(S1, vgL_1))); \
              wasm_v128_store(pR1 + (T), wasm_f32x4_add(wasm_v128_load(pR1 + (T)), wasm_f32x4_mul(S1, vgR_1))); \
              vgL_1 = wasm_f32x4_add(vgL_1, vdgL4_1); vgR_1 = wasm_f32x4_add(vgR_1, vdgR4_1); \
            } \
            if (a2) { \
              wasm_v128_store(pL2 + (T), wasm_f32x4_add(wasm_v128_load(pL2 + (T)), wasm_f32x4_mul(S2, vgL_2))); \
              wasm_v128_store(pR2 + (T), wasm_f32x4_add(wasm_v128_load(pR2 + (T)), wasm_f32x4_mul(S2, vgR_2))); \
              vgL_2 = wasm_f32x4_add(vgL_2, vdgL4_2); vgR_2 = wasm_f32x4_add(vgR_2, vdgR4_2); \
            } \
            if (a3) { \
              wasm_v128_store(pL3 + (T), wasm_f32x4_add(wasm_v128_load(pL3 + (T)), wasm_f32x4_mul(S3, vgL_3))); \
              wasm_v128_store(pR3 + (T), wasm_f32x4_add(wasm_v128_load(pR3 + (T)), wasm_f32x4_mul(S3, vgR_3))); \
              vgL_3 = wasm_f32x4_add(vgL_3, vdgL4_3); vgR_3 = wasm_f32x4_add(vgR_3, vdgR4_3); \
            } \
          } \
        } while (0)

        if (mode == 0) {
          v128_t vfc1_115 = wasm_f32x4_mul(vfc1, v115);
          for (int t = 0; t < 32; t += 4) {
            v128_t sigs[4];
            for (int u = 0; u < 4; u++) {
              v128_t pk = pink_simd4_step(rng_next_pm1_f32x4(&vrng), &vp0, &vp1, &vp2, &vp3, &vp4, &vp5, &vp6);
              v128_t nbp1 = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vc1, vbp1), wasm_f32x4_mul(vfc1, vlp1Lag)), wasm_f32x4_mul(pk, vfc1_115));
              vlp1Lag = wasm_f32x4_add(vlp1Lag, wasm_f32x4_mul(vfc1, vbp1)); vbp1 = nbp1;
              v128_t nbp2 = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vc2, vbp2), wasm_f32x4_mul(vfc2, vlp2Lag)), wasm_f32x4_mul(pk, vfc2));
              vlp2Lag = wasm_f32x4_add(vlp2Lag, wasm_f32x4_mul(vfc2, vbp2)); vbp2 = nbp2;
              sigs[u] = wasm_f32x4_add(wasm_f32x4_mul(vbp1, v135), wasm_f32x4_mul(vbp2, v052));
            }
            FLUSH_4SAMPLES(sigs[0], sigs[1], sigs[2], sigs[3], t);
          }
        } else if (mode == 1) {
          v128_t vfc1Br = wasm_f32x4_mul(vfc1, vBrW), vfc1Pk = wasm_f32x4_mul(vfc1, vPkW);
          for (int t = 0; t < 32; t += 4) {
            v128_t sigs[4];
            for (int u = 0; u < 4; u++) {
              v128_t pk = pink_simd4_step(rng_next_pm1_f32x4(&vrng), &vp0, &vp1, &vp2, &vp3, &vp4, &vp5, &vp6);
              vbr = wasm_f32x4_add(wasm_f32x4_mul(vbr, v965), wasm_f32x4_mul(pk, v024));
              v128_t in1 = wasm_f32x4_add(wasm_f32x4_mul(vbr, vfc1Br), wasm_f32x4_mul(pk, vfc1Pk));
              v128_t nbp1 = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vc1, vbp1), wasm_f32x4_mul(vfc1, vlp1Lag)), in1);
              vlp1Lag = wasm_f32x4_add(vlp1Lag, wasm_f32x4_mul(vfc1, vbp1)); vbp1 = nbp1;
              v128_t nbp2 = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vc2, vbp2), wasm_f32x4_mul(vfc2, vlp2Lag)), wasm_f32x4_mul(pk, vfc2));
              vlp2Lag = wasm_f32x4_add(vlp2Lag, wasm_f32x4_mul(vfc2, vbp2)); vbp2 = nbp2;
              sigs[u] = wasm_f32x4_add(wasm_f32x4_mul(vbp1, v135), wasm_f32x4_mul(vbp2, v052));
            }
            FLUSH_4SAMPLES(sigs[0], sigs[1], sigs[2], sigs[3], t);
          }
        } else if (mode == 2 || mode == 3) {
          v128_t vfc1Br = wasm_f32x4_mul(vfc1, wasm_f32x4_splat(2.4f));
          v128_t vfc1Pk = wasm_f32x4_mul(vfc1, wasm_f32x4_splat(0.35f));
          v128_t vRoar = wasm_f32x4_make(g_blk_aux1[b0], g_blk_aux1[b1], g_blk_aux1[b2], g_blk_aux1[b3]);
          v128_t vEmbTh = wasm_i32x4_make(
            (int32_t)(uint32_t)(g_blk_ph[b0] * (0.0005 * 4294967296.0)),
            (int32_t)(uint32_t)(g_blk_ph[b1] * (0.0005 * 4294967296.0)),
            (int32_t)(uint32_t)(g_blk_ph[b2] * (0.0005 * 4294967296.0)),
            (int32_t)(uint32_t)(g_blk_ph[b3] * (0.0005 * 4294967296.0))
          );
          for (int t = 0; t < 32; t += 4) {
            v128_t sigs[4];
            for (int u = 0; u < 4; u++) {
              v128_t pk = pink_simd4_step(rng_next_pm1_f32x4(&vrng), &vp0, &vp1, &vp2, &vp3, &vp4, &vp5, &vp6);
              vbr = wasm_f32x4_add(wasm_f32x4_mul(vbr, v965), wasm_f32x4_mul(pk, v024));
              v128_t in1 = wasm_f32x4_add(wasm_f32x4_mul(vbr, vfc1Br), wasm_f32x4_mul(pk, vfc1Pk));
              v128_t nbp1 = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vc1, vbp1), wasm_f32x4_mul(vfc1, vlp1Lag)), in1);
              vlp1Lag = wasm_f32x4_add(vlp1Lag, wasm_f32x4_mul(vfc1, vbp1)); vbp1 = nbp1;
              v128_t nbp2 = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vc2, vbp2), wasm_f32x4_mul(vfc2, vlp2Lag)), wasm_f32x4_mul(pk, vfc2));
              vlp2Lag = wasm_f32x4_add(vlp2Lag, wasm_f32x4_mul(vfc2, vbp2)); vbp2 = nbp2;
              v128_t sg = wasm_f32x4_add(wasm_f32x4_add(wasm_f32x4_mul(vbp1, v135), wasm_f32x4_mul(vbp2, v052)), wasm_f32x4_mul(vbr, vRoar));
              if (mode == 3) {
                v128_t u2 = rng_next_u32x4(&vrng);
                v128_t hit = wasm_u32x4_lt(u2, vEmbTh);
                if (__builtin_expect(wasm_v128_any_true(hit), 0)) {
                  v128_t vrngTmp = vrng;
                  v128_t emb = wasm_f32x4_mul(rng_next_pm1_f32x4(&vrngTmp), wasm_f32x4_splat(1.25f));
                  vrng = wasm_v128_bitselect(vrngTmp, vrng, hit);
                  sg = wasm_f32x4_add(sg, wasm_v128_and(emb, hit));
                }
              }
              sigs[u] = sg;
            }
            FLUSH_4SAMPLES(sigs[0], sigs[1], sigs[2], sigs[3], t);
          }
        } else if (mode == 4) {
          /* subPulse: 4-lane vertical dual phasor + pink/brown/SVF */
          v128_t vfc1Br = wasm_f32x4_mul(vfc1, wasm_f32x4_splat(2.4f));
          v128_t vfc1Pk = wasm_f32x4_mul(vfc1, wasm_f32x4_splat(0.35f));
          int bs[4] = { b0, b1, b2, b3 };
          uint8_t acts[4] = { a0, a1, a2, a3 };
          float s1Da[4], c1Da[4], s2Da[4], c2Da[4], s1va[4], c1va[4], s2va[4], c2va[4], e55a[4], e35a[4];
          for (int m = 0; m < 4; m++) {
            if (acts[m]) {
              double en = (double)g_blk_aux1[bs[m]];
              double w1 = twoPiOverSr * (48.0 + en * 14.0), w2 = w1 * 1.07;
              s1Da[m] = (float)fast_sin_small(w1); c1Da[m] = (float)fast_cos_small(w1);
              s2Da[m] = (float)fast_sin_small(w2); c2Da[m] = (float)fast_cos_small(w2);
              double s1d, c1d, s2d, c2d;
              w_sincos(g_blk_ph[bs[m]], &s1d, &c1d);
              w_sincos(g_blk_ph[bs[m]] * 1.07, &s2d, &c2d);
              s1va[m] = (float)s1d; c1va[m] = (float)c1d; s2va[m] = (float)s2d; c2va[m] = (float)c2d;
              e55a[m] = (float)(0.55 * en); e35a[m] = (float)(0.35 * en);
            } else {
              s1Da[m] = 0; c1Da[m] = 1; s2Da[m] = 0; c2Da[m] = 1;
              s1va[m] = 0; c1va[m] = 1; s2va[m] = 0; c2va[m] = 1;
              e55a[m] = 0; e35a[m] = 0;
            }
          }
          v128_t vs1D = wasm_f32x4_make(s1Da[0], s1Da[1], s1Da[2], s1Da[3]);
          v128_t vc1D = wasm_f32x4_make(c1Da[0], c1Da[1], c1Da[2], c1Da[3]);
          v128_t vs2D = wasm_f32x4_make(s2Da[0], s2Da[1], s2Da[2], s2Da[3]);
          v128_t vc2D = wasm_f32x4_make(c2Da[0], c2Da[1], c2Da[2], c2Da[3]);
          v128_t vs1v = wasm_f32x4_make(s1va[0], s1va[1], s1va[2], s1va[3]);
          v128_t vc1v = wasm_f32x4_make(c1va[0], c1va[1], c1va[2], c1va[3]);
          v128_t vs2v = wasm_f32x4_make(s2va[0], s2va[1], s2va[2], s2va[3]);
          v128_t vc2v = wasm_f32x4_make(c2va[0], c2va[1], c2va[2], c2va[3]);
          v128_t ve55 = wasm_f32x4_make(e55a[0], e55a[1], e55a[2], e55a[3]);
          v128_t ve35 = wasm_f32x4_make(e35a[0], e35a[1], e35a[2], e35a[3]);
          for (int t = 0; t < 32; t += 4) {
            v128_t sigs[4];
            for (int u = 0; u < 4; u++) {
              v128_t ns1 = wasm_f32x4_add(wasm_f32x4_mul(vs1v, vc1D), wasm_f32x4_mul(vc1v, vs1D));
              vc1v = wasm_f32x4_sub(wasm_f32x4_mul(vc1v, vc1D), wasm_f32x4_mul(vs1v, vs1D)); vs1v = ns1;
              v128_t ns2 = wasm_f32x4_add(wasm_f32x4_mul(vs2v, vc2D), wasm_f32x4_mul(vc2v, vs2D));
              vc2v = wasm_f32x4_sub(wasm_f32x4_mul(vc2v, vc2D), wasm_f32x4_mul(vs2v, vs2D)); vs2v = ns2;
              v128_t pk = pink_simd4_step(rng_next_pm1_f32x4(&vrng), &vp0, &vp1, &vp2, &vp3, &vp4, &vp5, &vp6);
              vbr = wasm_f32x4_add(wasm_f32x4_mul(vbr, v965), wasm_f32x4_mul(pk, v024));
              v128_t in1 = wasm_f32x4_add(wasm_f32x4_mul(vbr, vfc1Br), wasm_f32x4_mul(pk, vfc1Pk));
              v128_t nbp1 = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vc1, vbp1), wasm_f32x4_mul(vfc1, vlp1Lag)), in1);
              vlp1Lag = wasm_f32x4_add(vlp1Lag, wasm_f32x4_mul(vfc1, vbp1)); vbp1 = nbp1;
              v128_t nbp2 = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vc2, vbp2), wasm_f32x4_mul(vfc2, vlp2Lag)), wasm_f32x4_mul(pk, vfc2));
              vlp2Lag = wasm_f32x4_add(vlp2Lag, wasm_f32x4_mul(vfc2, vbp2)); vbp2 = nbp2;
              v128_t sg = wasm_f32x4_add(wasm_f32x4_mul(vbp1, v135), wasm_f32x4_mul(vbp2, v052));
              sigs[u] = wasm_f32x4_add(sg, wasm_f32x4_add(wasm_f32x4_mul(vs1v, ve55), wasm_f32x4_mul(vs2v, ve35)));
            }
            FLUSH_4SAMPLES(sigs[0], sigs[1], sigs[2], sigs[3], t);
          }
        } else if (mode == 5) {
          /* ticks: steel pink+SVF + sparse crystal pings */
          v128_t vfc1_115 = wasm_f32x4_mul(vfc1, v115);
          v128_t vTkTh = wasm_i32x4_make(
            (int32_t)(uint32_t)((double)g_blk_aux1[b0] * (0.0006 * 4294967296.0)),
            (int32_t)(uint32_t)((double)g_blk_aux1[b1] * (0.0006 * 4294967296.0)),
            (int32_t)(uint32_t)((double)g_blk_aux1[b2] * (0.0006 * 4294967296.0)),
            (int32_t)(uint32_t)((double)g_blk_aux1[b3] * (0.0006 * 4294967296.0))
          );
          int baseIdx[4] = { chunkBaseIdx + (b0 << 5), chunkBaseIdx + (b1 << 5), chunkBaseIdx + (b2 << 5), chunkBaseIdx + (b3 << 5) };
          for (int t = 0; t < 32; t += 4) {
            v128_t sigs[4];
            for (int u = 0; u < 4; u++) {
              v128_t pk = pink_simd4_step(rng_next_pm1_f32x4(&vrng), &vp0, &vp1, &vp2, &vp3, &vp4, &vp5, &vp6);
              v128_t nbp1 = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vc1, vbp1), wasm_f32x4_mul(vfc1, vlp1Lag)), wasm_f32x4_mul(pk, vfc1_115));
              vlp1Lag = wasm_f32x4_add(vlp1Lag, wasm_f32x4_mul(vfc1, vbp1)); vbp1 = nbp1;
              v128_t nbp2 = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vc2, vbp2), wasm_f32x4_mul(vfc2, vlp2Lag)), wasm_f32x4_mul(pk, vfc2));
              vlp2Lag = wasm_f32x4_add(vlp2Lag, wasm_f32x4_mul(vfc2, vbp2)); vbp2 = nbp2;
              v128_t sg = wasm_f32x4_add(wasm_f32x4_mul(vbp1, v135), wasm_f32x4_mul(vbp2, v052));
              v128_t u2 = rng_next_u32x4(&vrng);
              v128_t hit = wasm_u32x4_lt(u2, vTkTh);
              if (__builtin_expect(wasm_v128_any_true(hit), 0)) {
                v128_t vrngTmp = vrng;
                v128_t u3 = rng_next_u32x4(&vrngTmp);
                vrng = wasm_v128_bitselect(vrngTmp, vrng, hit);
                float add[4] = { 0, 0, 0, 0 };
                int jOff = t + u;
                if (wasm_i32x4_extract_lane(hit, 0)) add[0] = (float)(w_sin(TWO_PI_D * (3400.0 + (double)(uint32_t)wasm_i32x4_extract_lane(u3, 0) * INV_2_32_D * 2200.0) * ((double)(baseIdx[0] + jOff) * invSr)) * 0.65);
                if (wasm_i32x4_extract_lane(hit, 1)) add[1] = (float)(w_sin(TWO_PI_D * (3400.0 + (double)(uint32_t)wasm_i32x4_extract_lane(u3, 1) * INV_2_32_D * 2200.0) * ((double)(baseIdx[1] + jOff) * invSr)) * 0.65);
                if (wasm_i32x4_extract_lane(hit, 2)) add[2] = (float)(w_sin(TWO_PI_D * (3400.0 + (double)(uint32_t)wasm_i32x4_extract_lane(u3, 2) * INV_2_32_D * 2200.0) * ((double)(baseIdx[2] + jOff) * invSr)) * 0.65);
                if (wasm_i32x4_extract_lane(hit, 3)) add[3] = (float)(w_sin(TWO_PI_D * (3400.0 + (double)(uint32_t)wasm_i32x4_extract_lane(u3, 3) * INV_2_32_D * 2200.0) * ((double)(baseIdx[3] + jOff) * invSr)) * 0.65);
                sg = wasm_f32x4_add(sg, wasm_f32x4_make(add[0], add[1], add[2], add[3]));
              }
              sigs[u] = sg;
            }
            FLUSH_4SAMPLES(sigs[0], sigs[1], sigs[2], sigs[3], t);
          }
        } else {
          /* mode == 6: buzz (thunder / arc) */
          v128_t vfc1Br = wasm_f32x4_mul(vfc1, vBrW), vfc1Pk = wasm_f32x4_mul(vfc1, vPkW);
          int bs[4] = { b0, b1, b2, b3 };
          uint8_t acts[4] = { a0, a1, a2, a3 };
          float sBDa[4], cBDa[4], sBa[4], cBa[4], bAmp[4];
          int32_t bTh[4];
          for (int m = 0; m < 4; m++) {
            if (acts[m]) {
              double en = (double)g_blk_aux1[bs[m]];
              double wb = twoPiOverSr * (120.0 + en * 65.0);
              sBDa[m] = (float)fast_sin_small(wb); cBDa[m] = (float)fast_cos_small(wb);
              double sbD, cbD; w_sincos(g_blk_ph[bs[m]], &sbD, &cbD);
              sBa[m] = (float)sbD; cBa[m] = (float)cbD;
              bAmp[m] = (float)(0.09 * en);
              bTh[m] = (int32_t)(uint32_t)(en * (0.0007 * 4294967296.0));
            } else {
              sBDa[m] = 0; cBDa[m] = 1; sBa[m] = 0; cBa[m] = 1; bAmp[m] = 0; bTh[m] = 0;
            }
          }
          v128_t vsBD = wasm_f32x4_make(sBDa[0], sBDa[1], sBDa[2], sBDa[3]);
          v128_t vcBD = wasm_f32x4_make(cBDa[0], cBDa[1], cBDa[2], cBDa[3]);
          v128_t vsB = wasm_f32x4_make(sBa[0], sBa[1], sBa[2], sBa[3]);
          v128_t vcB = wasm_f32x4_make(cBa[0], cBa[1], cBa[2], cBa[3]);
          v128_t vbAmp = wasm_f32x4_make(bAmp[0], bAmp[1], bAmp[2], bAmp[3]);
          v128_t vbTh = wasm_i32x4_make(bTh[0], bTh[1], bTh[2], bTh[3]);
          const v128_t v08 = wasm_f32x4_splat(0.8f), v22 = wasm_f32x4_splat(2.2f);
          for (int t = 0; t < 32; t += 4) {
            v128_t sigs[4];
            for (int u = 0; u < 4; u++) {
              v128_t pk = pink_simd4_step(rng_next_pm1_f32x4(&vrng), &vp0, &vp1, &vp2, &vp3, &vp4, &vp5, &vp6);
              if (mixType != 0) vbr = wasm_f32x4_add(wasm_f32x4_mul(vbr, v965), wasm_f32x4_mul(pk, v024));
              v128_t in1 = mixType != 0
                ? wasm_f32x4_add(wasm_f32x4_mul(vbr, vfc1Br), wasm_f32x4_mul(pk, vfc1Pk))
                : wasm_f32x4_mul(pk, vfc1Pk);
              v128_t nbp1 = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vc1, vbp1), wasm_f32x4_mul(vfc1, vlp1Lag)), in1);
              vlp1Lag = wasm_f32x4_add(vlp1Lag, wasm_f32x4_mul(vfc1, vbp1)); vbp1 = nbp1;
              v128_t nbp2 = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vc2, vbp2), wasm_f32x4_mul(vfc2, vlp2Lag)), wasm_f32x4_mul(pk, vfc2));
              vlp2Lag = wasm_f32x4_add(vlp2Lag, wasm_f32x4_mul(vfc2, vbp2)); vbp2 = nbp2;
              v128_t sg = wasm_f32x4_add(wasm_f32x4_mul(vbp1, v135), wasm_f32x4_mul(vbp2, v052));
              v128_t nsB = wasm_f32x4_add(wasm_f32x4_mul(vsB, vcBD), wasm_f32x4_mul(vcB, vsBD));
              vcB = wasm_f32x4_sub(wasm_f32x4_mul(vcB, vcBD), wasm_f32x4_mul(vsB, vsBD)); vsB = nsB;
              sg = wasm_f32x4_add(wasm_f32x4_mul(sg, v08), wasm_f32x4_mul(fast_tanh_f32x4(wasm_f32x4_mul(vsB, v22)), vbAmp));
              v128_t u2 = rng_next_u32x4(&vrng);
              v128_t hit = wasm_u32x4_lt(u2, vbTh);
              if (__builtin_expect(wasm_v128_any_true(hit), 0)) {
                v128_t vrngTmp = vrng;
                v128_t spk = wasm_f32x4_mul(rng_next_pm1_f32x4(&vrngTmp), wasm_f32x4_splat(1.35f));
                vrng = wasm_v128_bitselect(vrngTmp, vrng, hit);
                sg = wasm_f32x4_add(sg, wasm_v128_and(spk, hit));
              }
              sigs[u] = sg;
            }
            FLUSH_4SAMPLES(sigs[0], sigs[1], sigs[2], sigs[3], t);
          }
        }
        #undef FLUSH_4SAMPLES

        vlp1 = wasm_f32x4_add(vlp1Lag, wasm_f32x4_mul(vfc1, vbp1));
        vlp2 = wasm_f32x4_add(vlp2Lag, wasm_f32x4_mul(vfc2, vbp2));
      }

      /* Extract lane 3 final state into scalar st for remaining 0..3 tail blocks */
      st.pb0 = wasm_f32x4_extract_lane(vp0, 3); st.pb1 = wasm_f32x4_extract_lane(vp1, 3);
      st.pb2 = wasm_f32x4_extract_lane(vp2, 3); st.pb3 = wasm_f32x4_extract_lane(vp3, 3);
      st.pb4 = wasm_f32x4_extract_lane(vp4, 3); st.pb5 = wasm_f32x4_extract_lane(vp5, 3);
      st.pb6 = wasm_f32x4_extract_lane(vp6, 3);
      st.lp1 = wasm_f32x4_extract_lane(vlp1, 3); st.bp1 = wasm_f32x4_extract_lane(vbp1, 3);
      st.lp2 = wasm_f32x4_extract_lane(vlp2, 3); st.bp2 = wasm_f32x4_extract_lane(vbp2, 3);
      st.brown = wasm_f32x4_extract_lane(vbr, 3);
    }

    /* Scalar loop for chunks < 48 blocks, mode == 3, OR the 0..3 leftover blocks after 4*qBlocks */
    int scStart = qBlocks * 4;
    uint32_t scRng = (qBlocks > 0 && scStart < cBlocks) ? g_blk_rng[scStart] : rngA;
    for (int b = scStart; b < cBlocks; b++) {
      if (!g_blk_act[b]) {
        scRng += 0x6d2b79f5U * (uint32_t)(32 * rngPerSample);
        continue;
      }
      synth_scalar_block(
        bL, bR, chunkBaseIdx + (b << 5), 32,
        &st, &scRng, g_blk_fc1[b], g_blk_fc2[b], invQ1, invQ2,
        g_blk_gL[b], g_blk_gR[b], g_blk_dgL[b], g_blk_dgR[b],
        mixType, flags, g_blk_aux1[b], g_blk_ph[b], twoPiOverSr, invSr
      );
    }

    rngA = (qBlocks > 0) ? rngCur : scRng;
    chunkBaseIdx += cBlocks << 5;
    remBlocks -= cBlocks;
  }

  /* Final partial block (< 32 samples) */
  if (chunkBaseIdx < s1) {
    int cnt = s1 - chunkBaseIdx;
    double tMid = (double)(chunkBaseIdx + (cnt >> 1)) * invSr;
    double fpos = (tMid - t0Pts) * fps;
    int k = (int)w_floor(fpos);
    int ka = k < 0 ? 0 : (k > lastIdx ? lastIdx : k);
    int kc = k + 1 < 0 ? 0 : (k + 1 > lastIdx ? lastIdx : k + 1);
    double fr = fpos - (double)k;
    double frC = fr < 0.0 ? 0.0 : (fr > 1.0 ? 1.0 : fr);

    double energy = 0.0, target = 0.0;
    float fc1 = fc1Lo, fc2 = fc2Lo;
    if (fpos >= -0.4 && fpos <= (double)nPts) {
      double rawE = (ptsAdv[ka] + (ptsAdv[kc] - ptsAdv[ka]) * frC) * invMaxAdv;
      energy = rawE < 0.0 ? 0.0 : (rawE > 1.0 ? 1.0 : rawE);
      if (energy > 0.0) {
        double se = w_sqrt(energy);
        double erode = ptsErode[ka] + (ptsErode[kc] - ptsErode[ka]) * frC;
        target = lut_pow_from_sqrt(g_pow072_lut, se) * (1.0 - 0.55 * erode);
        double f1 = fLo + fSpan * lut_pow_from_sqrt(g_pow082_lut, se);
        double f2 = f2Lo + f2Span * (se * w_sqrt(se));
        fc1 = (float)clamp_d(2.0 * fast_sin_small(piOverSr * f1), 0.008, 1.15);
        fc2 = (float)clamp_d(2.0 * fast_sin_small(piOverSr * f2), 0.012, 1.25);
      }
    }
    double decayFactor = w_pow(target > env ? 0.982 : 0.9992, (double)cnt);
    double envNext = target + (env - target) * decayFactor;
    if (!(target == 0.0 && env < 1e-5)) {
      if (chunkBaseIdx < lDry0) lDry0 = chunkBaseIdx;
      if (s1 > lDry1) lDry1 = s1;
      double pan = ptsPan[ka] + (ptsPan[kc] - ptsPan[ka]) * frC;
      double ang = clamp_d(((pan + 1.0) * PI_D) * 0.25, 0.0, HALF_PI_D);
      double sAng, cAng;
      fast_sincos_q1(ang, &sAng, &cAng);
      double pL = cAng * matGain141, pR = sAng * matGain141;
      float gL = (float)(env * pL), gR = (float)(env * pR);
      double invCnt = 1.0 / (double)cnt;
      float dgL = (float)((envNext * pL - (double)gL) * invCnt);
      float dgR = (float)((envNext * pR - (double)gR) * invCnt);
      float aux1 = (mode == 2 || mode == 3)
        ? (float)(2.2 * (0.6 + 0.4 * fbm1_d(tMid * 6.5))) : (float)energy;
      double phS = (mode == 3) ? energy : (hasSubPulse ? subPh : buzzPh);
      synth_scalar_block(
        bL, bR, chunkBaseIdx, cnt,
        &st, &rngA, fc1, fc2, invQ1, invQ2,
        gL, gR, dgL, dgR, mixType, flags, aux1, phS, twoPiOverSr, invSr
      );
    }
  }

  g_out_stats[0] = (double)lDry0;
  g_out_stats[1] = (double)lDry1;
}

/* =========================================================================
 * 7. Impact & Transient Primitives (4-Wide Time-Parallel SIMD128!)
 * ========================================================================= */

AUDIO_EXPORT("duck_region_f32")
void duck_region_f32(float *L, float *R, int s0, int s1, double depthD) {
  if (s0 < 0 || s1 <= s0) return;
  int span = s1 - s0;
  double step = PI_D / (double)span, sStepD, cStepD;
  w_sincos(step, &sStepD, &cStepD);
  float sStep = (float)sStepD, cStep = (float)cStepD, depth = (float)depthD;
  float c = 1.0f, s = 0.0f;
  for (int i = s0; i < s1; i++) {
    float g = 1.0f - depth * s;
    L[i] *= g; R[i] *= g;
    float nc = c * cStep - s * sStep; s = s * cStep + c * sStep; c = nc;
  }
}

AUDIO_EXPORT("add_chest_kick_f32")
void add_chest_kick_f32(
  float *L, float *R, int nBuf, int s0, int len,
  double fStart, double fEnd, double gain, double driveD, double pan, double sr
) {
  if (nBuf <= 0 || len <= 0 || !(sr > 0.0)) return;
  int64_t s64 = (int64_t)s0, n64 = (int64_t)nBuf, l64 = (int64_t)len;
  int64_t i0_64 = s64 < 0 ? -s64 : 0;
  int64_t rem64 = n64 - s64;
  int64_t i1_64 = l64 < rem64 ? l64 : rem64;
  if (i0_64 >= i1_64) return;
  int i0 = (int)i0_64, i1 = (int)i1_64;
  float gL = (float)(gain * (1.0 - (pan > 0.0 ? pan : 0.0) * 0.4));
  float gR = (float)(gain * (1.0 + (pan < 0.0 ? pan : 0.0) * 0.4));
  float drive = (float)driveD;
  double fDiff = fStart - fEnd, twoPiOverSr = TWO_PI_D / sr, atkLen = sr * 0.0018;
  float invAtk = (float)(1.0 / atkLen);
  int atkEnd = atkLen >= (double)i1 ? i1 : (int)w_ceil(atkLen);
  double freqMul16 = w_exp((-34.0 * 16.0) / sr);
  float envMul = (float)w_exp(-5.2 / (double)len);
  float envMul2 = envMul * envMul, envMul3 = envMul2 * envMul, envMul4 = envMul2 * envMul2;
  const v128_t venvPow = wasm_f32x4_make(1.0f, envMul, envMul2, envMul3);
  const v128_t vdrive = wasm_f32x4_splat(drive), vhalf = wasm_f32x4_splat(0.5f), vone = wasm_f32x4_splat(1.0f);
  const v128_t vgL = wasm_f32x4_splat(gL), vgR = wasm_f32x4_splat(gR);
  float envDecay = (float)w_exp((-5.2 * (double)i0) / (double)len);

  double phase = 0.0;
  if (i0 > 0) {
    double fm1 = w_exp(-34.0 / sr), fd = 1.0;
    for (int i = 0; i < i0; i++) { phase += twoPiOverSr * (fEnd + fDiff * fd); fd *= fm1; }
  }
  double freqDecay = w_exp((-34.0 * (double)i0) / sr);

  int i = i0;
  while (i < i1) {
    int cnt = i1 - i; if (cnt > 16) cnt = 16;
    int blkEnd = i + cnt;
    double w = twoPiOverSr * (fEnd + fDiff * freqDecay);
    double sd, cd;
    w_sincos(phase, &sd, &cd);
    phase += w * (double)cnt; freqDecay *= freqMul16;
    float sw = (float)fast_sin_small(w), cw = (float)fast_cos_small(w), s = (float)sd, c = (float)cd;

    if (i < atkEnd) {
      int aEnd = blkEnd < atkEnd ? blkEnd : atkEnd;
      for (; i < aEnd; i++) {
        float ns = s * cw + c * sw; c = c * cw - s * sw; s = ns;
        float sig = tanh_lut_f(s * (1.0f + 0.5f * c) * drive) * ((float)i * invAtk) * envDecay;
        envDecay *= envMul;
        int idx = s0 + i; L[idx] += sig * gL; R[idx] += sig * gR;
      }
    }
    if (blkEnd - i >= 4) {
      float sa[4], ca[4];
      for (int lane = 0; lane < 4; lane++) {
        float ns = s * cw + c * sw; c = c * cw - s * sw; s = ns; sa[lane] = s; ca[lane] = c;
      }
      double w4 = w * 4.0;
      v128_t vs = wasm_f32x4_make(sa[0], sa[1], sa[2], sa[3]);
      v128_t vc = wasm_f32x4_make(ca[0], ca[1], ca[2], ca[3]);
      v128_t vsw4 = wasm_f32x4_splat((float)fast_sin_small(w4)), vcw4 = wasm_f32x4_splat((float)fast_cos_small(w4));
      for (; blkEnd - i >= 4; i += 4) {
        v128_t vx = wasm_f32x4_mul(wasm_f32x4_mul(vs, wasm_f32x4_add(vone, wasm_f32x4_mul(vhalf, vc))), vdrive);
        v128_t vsig = wasm_f32x4_mul(fast_tanh_f32x4(vx), wasm_f32x4_mul(wasm_f32x4_splat(envDecay), venvPow));
        envDecay *= envMul4;
        int idx = s0 + i;
        wasm_v128_store(L + idx, wasm_f32x4_add(wasm_v128_load(L + idx), wasm_f32x4_mul(vsig, vgL)));
        wasm_v128_store(R + idx, wasm_f32x4_add(wasm_v128_load(R + idx), wasm_f32x4_mul(vsig, vgR)));
        v128_t ns = wasm_f32x4_add(wasm_f32x4_mul(vs, vcw4), wasm_f32x4_mul(vc, vsw4));
        vc = wasm_f32x4_sub(wasm_f32x4_mul(vc, vcw4), wasm_f32x4_mul(vs, vsw4)); vs = ns;
      }
      if (i < blkEnd) {
        s = wasm_f32x4_extract_lane(vs, 0); c = wasm_f32x4_extract_lane(vc, 0);
        for (; i < blkEnd; i++) {
          float sig = tanh_lut_f(s * (1.0f + 0.5f * c) * drive) * envDecay; envDecay *= envMul;
          int idx = s0 + i; L[idx] += sig * gL; R[idx] += sig * gR;
          float ns = s * cw + c * sw; c = c * cw - s * sw; s = ns;
        }
      }
    } else {
      for (; i < blkEnd; i++) {
        float ns = s * cw + c * sw; c = c * cw - s * sw; s = ns;
        float sig = tanh_lut_f(s * (1.0f + 0.5f * c) * drive) * envDecay; envDecay *= envMul;
        int idx = s0 + i; L[idx] += sig * gL; R[idx] += sig * gR;
      }
    }
  }
}

AUDIO_EXPORT("add_sub_cannon_f32")
void add_sub_cannon_f32(
  float *L, float *R, int nBuf, int s0, int len,
  double fStart, double fEnd, double gain, double sr
) {
  if (nBuf <= 0 || len <= 0 || !(sr > 0.0)) return;
  int64_t s64 = (int64_t)s0, n64 = (int64_t)nBuf, l64 = (int64_t)len;
  int64_t i0_64 = s64 < 0 ? -s64 : 0;
  int64_t rem64 = n64 - s64;
  int64_t i1_64 = l64 < rem64 ? l64 : rem64;
  if (i0_64 >= i1_64) return;
  int i0 = (int)i0_64, i1 = (int)i1_64;
  double fDiff = fStart - fEnd, twoPiOverSr = TWO_PI_D / sr, atkLen = sr * 0.004;
  float invAtk = (float)(1.0 / atkLen);
  int atkEnd = atkLen >= (double)i1 ? i1 : (int)w_ceil(atkLen);
  double invLen = 1.0 / (double)len, freqMul16 = w_exp(-6.5 * 16.0 * invLen);
  double phase = 0.0;
  if (i0 > 0) {
    double fm1 = w_exp(-6.5 * invLen), fd = 1.0;
    for (int i = 0; i < i0; i++) { phase += twoPiOverSr * (fEnd + fDiff * fd); fd *= fm1; }
  }
  double freqDecay = w_exp(-6.5 * (double)i0 * invLen);
  double rem0 = 1.0 - (double)i0 * invLen; if (rem0 < 0.0) rem0 = 0.0;
  float envCur = (float)(w_pow(rem0, 1.85) * gain);
  const v128_t v19 = wasm_f32x4_splat(1.9f);

  int i = i0;
  while (i < i1) {
    int cnt = i1 - i; if (cnt > 16) cnt = 16;
    int blkEnd = i + cnt;
    double remNext = 1.0 - (double)blkEnd * invLen; if (remNext < 0.0) remNext = 0.0;
    float envNext = (float)(w_pow(remNext, 1.85) * gain);
    float dEnv = (envNext - envCur) / (float)cnt;

    double w = twoPiOverSr * (fEnd + fDiff * freqDecay);
    double sd, cd;
    w_sincos(phase, &sd, &cd);
    phase += w * (double)cnt; freqDecay *= freqMul16;
    float sw = (float)fast_sin_small(w), cw = (float)fast_cos_small(w), s = (float)sd, c = (float)cd;

    if (i < atkEnd) {
      int aEnd = blkEnd < atkEnd ? blkEnd : atkEnd;
      for (; i < aEnd; i++) {
        float ns = s * cw + c * sw; c = c * cw - s * sw; s = ns;
        float sig = g_tanh_lut[(int)((s * 1.9f + 4.0f) * TANH_LUT_SCALE_F)] * ((float)i * invAtk) * envCur;
        envCur += dEnv; int idx = s0 + i; L[idx] += sig; R[idx] += sig;
      }
    }
    if (blkEnd - i >= 4) {
      float sa[4], ca[4];
      for (int lane = 0; lane < 4; lane++) {
        float ns = s * cw + c * sw; c = c * cw - s * sw; s = ns; sa[lane] = s; ca[lane] = c;
      }
      double w4 = w * 4.0;
      v128_t vs = wasm_f32x4_make(sa[0], sa[1], sa[2], sa[3]);
      v128_t vc = wasm_f32x4_make(ca[0], ca[1], ca[2], ca[3]);
      v128_t vsw4 = wasm_f32x4_splat((float)fast_sin_small(w4)), vcw4 = wasm_f32x4_splat((float)fast_cos_small(w4));
      v128_t venv = wasm_f32x4_make(envCur, envCur + dEnv, envCur + dEnv * 2.0f, envCur + dEnv * 3.0f);
      v128_t vde4 = wasm_f32x4_splat(dEnv * 4.0f);
      for (; blkEnd - i >= 4; i += 4) {
        v128_t vsig = wasm_f32x4_mul(fast_tanh_f32x4(wasm_f32x4_mul(vs, v19)), venv);
        int idx = s0 + i;
        wasm_v128_store(L + idx, wasm_f32x4_add(wasm_v128_load(L + idx), vsig));
        wasm_v128_store(R + idx, wasm_f32x4_add(wasm_v128_load(R + idx), vsig));
        venv = wasm_f32x4_add(venv, vde4); envCur += dEnv * 4.0f;
        v128_t ns = wasm_f32x4_add(wasm_f32x4_mul(vs, vcw4), wasm_f32x4_mul(vc, vsw4));
        vc = wasm_f32x4_sub(wasm_f32x4_mul(vc, vcw4), wasm_f32x4_mul(vs, vsw4)); vs = ns;
      }
      if (i < blkEnd) {
        s = wasm_f32x4_extract_lane(vs, 0); c = wasm_f32x4_extract_lane(vc, 0);
        for (; i < blkEnd; i++) {
          float sig = g_tanh_lut[(int)((s * 1.9f + 4.0f) * TANH_LUT_SCALE_F)] * envCur; envCur += dEnv;
          int idx = s0 + i; L[idx] += sig; R[idx] += sig;
          float ns = s * cw + c * sw; c = c * cw - s * sw; s = ns;
        }
      }
    } else {
      for (; i < blkEnd; i++) {
        float ns = s * cw + c * sw; c = c * cw - s * sw; s = ns;
        float sig = g_tanh_lut[(int)((s * 1.9f + 4.0f) * TANH_LUT_SCALE_F)] * envCur; envCur += dEnv;
        int idx = s0 + i; L[idx] += sig; R[idx] += sig;
      }
    }
    envCur = envNext;
  }
}

AUDIO_EXPORT("add_transient_crack_f32")
void add_transient_crack_f32(
  float *L, float *R, int nBuf, int s0, int len,
  double gain, uint32_t seed, double pan, double sr
) {
  if (nBuf <= 0 || len <= 0 || !(sr > 0.0)) return;
  uint32_t a = seed;
  int64_t s64 = (int64_t)s0, n64 = (int64_t)nBuf, l64 = (int64_t)len;
  int64_t i0_64 = s64 < 0 ? -s64 : 0;
  int64_t rem64 = n64 - s64;
  int64_t i1_64 = l64 < rem64 ? l64 : rem64;
  if (i0_64 >= i1_64) return;
  int i0 = (int)i0_64, i1 = (int)i1_64;
  float gL = (float)(gain * (1.0 - (pan > 0.0 ? pan : 0.0) * 0.45));
  float gR = (float)(gain * (1.0 + (pan < 0.0 ? pan : 0.0) * 0.45));
  double atkLen = sr * 0.0005;
  float invAtk = (float)(1.0 / atkLen);
  int atkEnd = atkLen >= (double)i1 ? i1 : (int)w_ceil(atkLen);
  float envMul = (float)w_exp(-9.5 / (double)len);
  float envDecay = (float)w_exp((-9.5 * (double)i0) / (double)len);
  float prev = 0.0f;

  int i = i0;
  for (; i < atkEnd; i++) {
    float wn = rng_next_pm1_f32(&a);
    float hp = wn - prev * 0.55f; prev = wn;
    float sig = tanh_lut_f(hp * 2.2f) * ((float)i * invAtk) * envDecay; envDecay *= envMul;
    int idx = s0 + i; L[idx] += sig * gL; R[idx] += sig * gR;
  }
  for (; i < i1; i++) {
    float wn = rng_next_pm1_f32(&a);
    float hp = wn - prev * 0.55f; prev = wn;
    float sig = tanh_lut_f(hp * 2.2f) * envDecay; envDecay *= envMul;
    int idx = s0 + i; L[idx] += sig * gL; R[idx] += sig * gR;
  }
}

static inline double whoosh_env(double u, double gain14) {
  double xPi = u * PI_D;
  double sPi = fast_sin_small(xPi <= HALF_PI_D ? xPi : (PI_D - xPi));
  double u2 = u * 1.15;
  if (u2 >= 1.0) return gain14 * sPi;
  double sU = fast_sin_small(u2 * HALF_PI_D);
  return gain14 * sPi * (sU > 0.0 ? w_pow(sU, 0.6) : 0.0);
}

AUDIO_EXPORT("add_swept_whoosh_f32")
void add_swept_whoosh_f32(
  float *L, float *R, int nBuf, int s0, int len,
  double safeF0, double safeF1, double Q, double gain,
  double pan0, double pan1, uint32_t seed, double sr
) {
  if (nBuf <= 0 || len <= 0 || !(sr > 0.0) || !(safeF0 > 0.0) || !(safeF1 > 0.0)) return;
  uint32_t a = seed;
  int64_t s64 = (int64_t)s0, n64 = (int64_t)nBuf, l64 = (int64_t)len;
  int64_t i0_64 = s64 < 0 ? -s64 : 0;
  int64_t rem64 = n64 - s64;
  int64_t i1_64 = l64 < rem64 ? l64 : rem64;
  if (i0_64 >= i1_64) return;
  int i0 = (int)i0_64, i1 = (int)i1_64;
  float damp = (float)(1.0 / (Q > 0.7 ? Q : 0.7));
  float lpL = 0.0f, bpL = 0.0f, lpR = 0.0f, bpR = 0.0f;

  double invLen = 1.0 / (double)len, ratio = safeF1 / safeF0;
  double freqMul16 = w_pow(ratio, 16.0 * invLen);
  double freq = safeF0 * w_pow(ratio, (double)i0 * invLen);
  double piOverSr = PI_D / sr, maxFreq = sr * 0.38, gain14 = gain * 1.4;

  double u0 = (double)i0 * invLen;
  double ge0 = whoosh_env(u0, gain14);
  double pAng0 = clamp_d(((pan0 + (pan1 - pan0) * u0 + 1.0) * PI_D) * 0.25, 0.0, HALF_PI_D);
  double sp0, cp0; fast_sincos_q1(pAng0, &sp0, &cp0);
  float gL = (float)(ge0 * cp0), gR = (float)(ge0 * sp0);

  int span = i1 - i0;
  if (span >= 1024) {
    /* [La, Ra, Lb, Rb] 4-lane vertical SIMD128 for swept whoosh! */
    int h = ((span >> 1) & ~15);
    int mid = i0 + h;
    double freqB = safeF0 * w_pow(ratio, (double)mid * invLen);
    double uB0 = (double)mid * invLen;
    double geB0 = whoosh_env(uB0, gain14);
    double pAngB0 = clamp_d(((pan0 + (pan1 - pan0) * uB0 + 1.0) * PI_D) * 0.25, 0.0, HALF_PI_D);
    double spB0, cpB0; fast_sincos_q1(pAngB0, &spB0, &cpB0);
    float gLB = (float)(geB0 * cpB0), gRB = (float)(geB0 * spB0);

    /* Warm up half B SVF for 256 samples before mid using exact rng stream */
    float lpLb = 0.0f, bpLb = 0.0f, lpRb = 0.0f, bpRb = 0.0f;
    int warm0 = mid - 256; if (warm0 < i0) warm0 = i0;
    uint32_t rngW = a + 0x6d2b79f5U * (uint32_t)((warm0 - i0) * 2);
    double freqW = safeF0 * w_pow(ratio, (double)warm0 * invLen);
    for (int iw = warm0; iw < mid; ) {
      int wEnd = iw + 16 < mid ? iw + 16 : mid;
      float fcW = (float)clamp_d(2.0 * fast_sin_small(piOverSr * clamp_d(freqW, 40.0, maxFreq)), 0.005, 1.4);
      freqW *= freqMul16;
      float cW = 1.0f - fcW * (damp + fcW);
      float lpLL = lpLb - fcW * bpLb, lpRL = lpRb - fcW * bpRb;
      for (; iw < wEnd; iw++) {
        float nL = rng_next_pm1_f32(&rngW), nR = rng_next_pm1_f32(&rngW);
        float nbL = cW * bpLb - fcW * lpLL + fcW * nL; lpLL += fcW * bpLb; bpLb = nbL;
        float nbR = cW * bpRb - fcW * lpRL + fcW * nR; lpRL += fcW * bpRb; bpRb = nbR;
      }
      lpLb = lpLL + fcW * bpLb; lpRb = lpRL + fcW * bpRb;
    }

    uint32_t rngB = a + 0x6d2b79f5U * (uint32_t)(h * 2);
    /* Start 1 step behind so first step2 (+2*step) lands on a+1 (L) and a+2 (R) exact! */
    v128_t vrng = wasm_i32x4_make(
      (int32_t)(a - 0x6d2b79f5U), (int32_t)a,
      (int32_t)(rngB - 0x6d2b79f5U), (int32_t)rngB
    );
    v128_t vlp = wasm_f32x4_make(0.0f, 0.0f, lpLb, lpRb);
    v128_t vbp = wasm_f32x4_make(0.0f, 0.0f, bpLb, bpRb);
    const v128_t vdamp = wasm_f32x4_splat(damp), vone = wasm_f32x4_splat(1.0f);

    for (int k = 0; k < h; k += 16) {
      int ia = i0 + k, ib = mid + k;
      float fcA = (float)clamp_d(2.0 * fast_sin_small(piOverSr * clamp_d(freq, 40.0, maxFreq)), 0.005, 1.4);
      float fcB = (float)clamp_d(2.0 * fast_sin_small(piOverSr * clamp_d(freqB, 40.0, maxFreq)), 0.005, 1.4);
      freq *= freqMul16; freqB *= freqMul16;

      double uAN = (double)(ia + 16) * invLen, geAN = whoosh_env(uAN, gain14);
      double pAN = clamp_d(((pan0 + (pan1 - pan0) * uAN + 1.0) * PI_D) * 0.25, 0.0, HALF_PI_D);
      double spAN, cpAN; fast_sincos_q1(pAN, &spAN, &cpAN);
      float gLAN = (float)(geAN * cpAN), gRAN = (float)(geAN * spAN);

      double uBN = (double)(ib + 16) * invLen, geBN = whoosh_env(uBN, gain14);
      double pBN = clamp_d(((pan0 + (pan1 - pan0) * uBN + 1.0) * PI_D) * 0.25, 0.0, HALF_PI_D);
      double spBN, cpBN; fast_sincos_q1(pBN, &spBN, &cpBN);
      float gLBN = (float)(geBN * cpBN), gRBN = (float)(geBN * spBN);

      v128_t vfc = wasm_f32x4_make(fcA, fcA, fcB, fcB);
      v128_t vc = wasm_f32x4_sub(vone, wasm_f32x4_mul(vfc, wasm_f32x4_add(vdamp, vfc)));
      v128_t vlpLag = wasm_f32x4_sub(vlp, wasm_f32x4_mul(vfc, vbp));

      v128_t vg = wasm_f32x4_make(gL, gR, gLB, gRB);
      v128_t vdg = wasm_f32x4_make((gLAN - gL) * 0.0625f, (gRAN - gR) * 0.0625f, (gLBN - gLB) * 0.0625f, (gRBN - gRB) * 0.0625f);
      gL = gLAN; gR = gRAN; gLB = gLBN; gRB = gRBN;

      for (int t = 0; t < 16; t += 4) {
        v128_t o[4];
        for (int u = 0; u < 4; u++) {
          v128_t wn = rng_next_pm1_f32x4_step2(&vrng);
          v128_t nb = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vc, vbp), wasm_f32x4_mul(vfc, vlpLag)), wasm_f32x4_mul(vfc, wn));
          vlpLag = wasm_f32x4_add(vlpLag, wasm_f32x4_mul(vfc, vbp)); vbp = nb;
          o[u] = wasm_f32x4_mul(vbp, vg);
          vg = wasm_f32x4_add(vg, vdg);
        }
        transpose4x4_f32(&o[0], &o[1], &o[2], &o[3]);
        int da = s0 + ia + t, db = s0 + ib + t;
        wasm_v128_store(L + da, wasm_f32x4_add(wasm_v128_load(L + da), o[0]));
        wasm_v128_store(R + da, wasm_f32x4_add(wasm_v128_load(R + da), o[1]));
        wasm_v128_store(L + db, wasm_f32x4_add(wasm_v128_load(L + db), o[2]));
        wasm_v128_store(R + db, wasm_f32x4_add(wasm_v128_load(R + db), o[3]));
      }
      vlp = wasm_f32x4_add(vlpLag, wasm_f32x4_mul(vfc, vbp));
    }

    int i = mid + h;
    if (i < i1) {
      lpL = wasm_f32x4_extract_lane(vlp, 2); lpR = wasm_f32x4_extract_lane(vlp, 3);
      bpL = wasm_f32x4_extract_lane(vbp, 2); bpR = wasm_f32x4_extract_lane(vbp, 3);
      a = (uint32_t)wasm_i32x4_extract_lane(vrng, 3);
      gL = gLB; gR = gRB; freq = freqB;
      while (i < i1) {
        int cnt = i1 - i; if (cnt > 16) cnt = 16;
        int blkEnd = i + cnt;
        float fc = (float)clamp_d(2.0 * fast_sin_small(piOverSr * clamp_d(freq, 40.0, maxFreq)), 0.005, 1.4);
        freq *= freqMul16;
        double uN = (double)blkEnd * invLen, geN = whoosh_env(uN, gain14);
        double pAngN = clamp_d(((pan0 + (pan1 - pan0) * uN + 1.0) * PI_D) * 0.25, 0.0, HALF_PI_D);
        double spN, cpN; fast_sincos_q1(pAngN, &spN, &cpN);
        float gLNext = (float)(geN * cpN), gRNext = (float)(geN * spN);
        float invCnt = 1.0f / (float)cnt;
        float dgL = (gLNext - gL) * invCnt, dgR = (gRNext - gR) * invCnt;
        float c = 1.0f - fc * (damp + fc);
        float lpLLag = lpL - fc * bpL, lpRLag = lpR - fc * bpR;
        for (; i < blkEnd; i++) {
          float nL = rng_next_pm1_f32(&a), nR = rng_next_pm1_f32(&a);
          float nbL = c * bpL - fc * lpLLag + fc * nL; lpLLag += fc * bpL; bpL = nbL;
          float nbR = c * bpR - fc * lpRLag + fc * nR; lpRLag += fc * bpR; bpR = nbR;
          int idx = s0 + i; L[idx] += bpL * gL; R[idx] += bpR * gR; gL += dgL; gR += dgR;
        }
        lpL = lpLLag + fc * bpL; lpR = lpRLag + fc * bpR;
        gL = gLNext; gR = gRNext;
      }
    }
    return;
  }

  int i = i0;
  while (i < i1) {
    int cnt = i1 - i; if (cnt > 16) cnt = 16;
    int blkEnd = i + cnt;
    double fClamped = clamp_d(freq, 40.0, maxFreq);
    float fc = (float)clamp_d(2.0 * fast_sin_small(piOverSr * fClamped), 0.005, 1.4);
    freq *= freqMul16;

    double uN = (double)blkEnd * invLen;
    double geN = whoosh_env(uN, gain14);
    double pAngN = clamp_d(((pan0 + (pan1 - pan0) * uN + 1.0) * PI_D) * 0.25, 0.0, HALF_PI_D);
    double spN, cpN; fast_sincos_q1(pAngN, &spN, &cpN);
    float gLNext = (float)(geN * cpN), gRNext = (float)(geN * spN);
    float invCnt = 1.0f / (float)cnt;
    float dgL = (gLNext - gL) * invCnt, dgR = (gRNext - gR) * invCnt;

    float c = 1.0f - fc * (damp + fc);
    float lpLLag = lpL - fc * bpL, lpRLag = lpR - fc * bpR;
    for (; i < blkEnd; i++) {
      float nL = rng_next_pm1_f32(&a), nR = rng_next_pm1_f32(&a);
      float nbL = c * bpL - fc * lpLLag + fc * nL; lpLLag += fc * bpL; bpL = nbL;
      float nbR = c * bpR - fc * lpRLag + fc * nR; lpRLag += fc * bpR; bpR = nbR;
      int idx = s0 + i; L[idx] += bpL * gL; R[idx] += bpR * gR; gL += dgL; gR += dgR;
    }
    lpL = lpLLag + fc * bpL; lpR = lpRLag + fc * bpR;
    gL = gLNext; gR = gRNext;
  }
}

AUDIO_EXPORT("add_modal_ring_f32")
void add_modal_ring_f32(
  float *L, float *R, int nBuf, int s0, int len,
  double hz, const double *ratios, int nModes,
  double gain, double pan, double decayBase, double sr
) {
  if (nBuf <= 0 || len <= 0 || !(sr > 0.0)) return;
  int64_t s64 = (int64_t)s0, n64 = (int64_t)nBuf, l64 = (int64_t)len;
  int64_t i0_64 = s64 < 0 ? -s64 : 0;
  int64_t rem64 = n64 - s64;
  int64_t i1_64 = l64 < rem64 ? l64 : rem64;
  if (i0_64 >= i1_64 || nModes <= 0 || nModes > 8) return;
  int i0 = (int)i0_64, i1 = (int)i1_64;
  double panAng = ((pan + 1.0) * PI_D) * 0.25, sP, cP;
  w_sincos(panAng, &sP, &cP);
  float gL = (float)(gain * cP * 1.41), gR = (float)(gain * sP * 1.41);
  float inv35 = 1.0f / 35.0f;
  int atkEnd = i1 < 35 ? i1 : 35;
  int bodyStart = atkEnd > i0 ? atkEnd : i0;

  double re[8], im[8], dr[8], di[8];
  v128_t vre[8], vim[8], vdr4[8], vdi4[8];
  for (int k = 0; k < nModes; k++) {
    double amp = 1.0 / (1.0 + (double)k * 1.15);
    double dec = decayBase * (1.0 + (double)k * 0.55);
    double wStep = (TWO_PI_D * hz * ratios[k]) / sr, dStep = w_exp(-dec / sr);
    double sw, cw; w_sincos(wStep, &sw, &cw);
    dr[k] = cw * dStep; di[k] = sw * dStep;
    double initEnv = (i0 > 0 ? w_exp((-dec * (double)i0) / sr) : 1.0) * amp;
    double si0, ci0; w_sincos(wStep * (double)i0, &si0, &ci0);
    re[k] = ci0 * initEnv; im[k] = si0 * initEnv;
  }

  for (int i = i0; i < atkEnd; i++) {
    double sum = 0.0;
    for (int k = 0; k < nModes; k++) {
      double r = re[k], m = im[k]; sum += m;
      re[k] = r * dr[k] - m * di[k]; im[k] = r * di[k] + m * dr[k];
    }
    float sm = (float)(sum * ((double)i * (double)inv35));
    int idx = s0 + i; L[idx] += sm * gL; R[idx] += sm * gR;
  }

  if (i1 - bodyStart >= 4) {
    for (int k = 0; k < nModes; k++) {
      double r = re[k], m = im[k], r1 = dr[k], i1k = di[k];
      float rv[4], mv[4];
      for (int lane = 0; lane < 4; lane++) {
        rv[lane] = (float)r; mv[lane] = (float)m;
        double nr = r * r1 - m * i1k; m = r * i1k + m * r1; r = nr;
      }
      double r2 = r1 * r1 - i1k * i1k, i2 = 2.0 * r1 * i1k;
      double r4 = r2 * r2 - i2 * i2, i4 = 2.0 * r2 * i2;
      vre[k] = wasm_f32x4_make(rv[0], rv[1], rv[2], rv[3]);
      vim[k] = wasm_f32x4_make(mv[0], mv[1], mv[2], mv[3]);
      vdr4[k] = wasm_f32x4_splat((float)r4);
      vdi4[k] = wasm_f32x4_splat((float)i4);
    }
    const v128_t vgL = wasm_f32x4_splat(gL), vgR = wasm_f32x4_splat(gR);
    int i = bodyStart;
    if (nModes == 4) {
      v128_t r0 = vre[0], m0 = vim[0], dr0 = vdr4[0], di0 = vdi4[0];
      v128_t r1 = vre[1], m1 = vim[1], dr1 = vdr4[1], di1 = vdi4[1];
      v128_t r2 = vre[2], m2 = vim[2], dr2 = vdr4[2], di2 = vdi4[2];
      v128_t r3 = vre[3], m3 = vim[3], dr3 = vdr4[3], di3 = vdi4[3];
      for (; i1 - i >= 4; i += 4) {
        v128_t vsum = wasm_f32x4_add(wasm_f32x4_add(m0, m1), wasm_f32x4_add(m2, m3));
        int idx = s0 + i;
        wasm_v128_store(L + idx, wasm_f32x4_add(wasm_v128_load(L + idx), wasm_f32x4_mul(vsum, vgL)));
        wasm_v128_store(R + idx, wasm_f32x4_add(wasm_v128_load(R + idx), wasm_f32x4_mul(vsum, vgR)));
        v128_t nr;
        nr = wasm_f32x4_sub(wasm_f32x4_mul(r0, dr0), wasm_f32x4_mul(m0, di0)); m0 = wasm_f32x4_add(wasm_f32x4_mul(r0, di0), wasm_f32x4_mul(m0, dr0)); r0 = nr;
        nr = wasm_f32x4_sub(wasm_f32x4_mul(r1, dr1), wasm_f32x4_mul(m1, di1)); m1 = wasm_f32x4_add(wasm_f32x4_mul(r1, di1), wasm_f32x4_mul(m1, dr1)); r1 = nr;
        nr = wasm_f32x4_sub(wasm_f32x4_mul(r2, dr2), wasm_f32x4_mul(m2, di2)); m2 = wasm_f32x4_add(wasm_f32x4_mul(r2, di2), wasm_f32x4_mul(m2, dr2)); r2 = nr;
        nr = wasm_f32x4_sub(wasm_f32x4_mul(r3, dr3), wasm_f32x4_mul(m3, di3)); m3 = wasm_f32x4_add(wasm_f32x4_mul(r3, di3), wasm_f32x4_mul(m3, dr3)); r3 = nr;
      }
      vre[0] = r0; vim[0] = m0; vre[1] = r1; vim[1] = m1; vre[2] = r2; vim[2] = m2; vre[3] = r3; vim[3] = m3;
    } else if (nModes == 5) {
      v128_t r0 = vre[0], m0 = vim[0], dr0 = vdr4[0], di0 = vdi4[0];
      v128_t r1 = vre[1], m1 = vim[1], dr1 = vdr4[1], di1 = vdi4[1];
      v128_t r2 = vre[2], m2 = vim[2], dr2 = vdr4[2], di2 = vdi4[2];
      v128_t r3 = vre[3], m3 = vim[3], dr3 = vdr4[3], di3 = vdi4[3];
      v128_t r4 = vre[4], m4 = vim[4], dr4 = vdr4[4], di4 = vdi4[4];
      for (; i1 - i >= 4; i += 4) {
        v128_t vsum = wasm_f32x4_add(wasm_f32x4_add(wasm_f32x4_add(m0, m1), wasm_f32x4_add(m2, m3)), m4);
        int idx = s0 + i;
        wasm_v128_store(L + idx, wasm_f32x4_add(wasm_v128_load(L + idx), wasm_f32x4_mul(vsum, vgL)));
        wasm_v128_store(R + idx, wasm_f32x4_add(wasm_v128_load(R + idx), wasm_f32x4_mul(vsum, vgR)));
        v128_t nr;
        nr = wasm_f32x4_sub(wasm_f32x4_mul(r0, dr0), wasm_f32x4_mul(m0, di0)); m0 = wasm_f32x4_add(wasm_f32x4_mul(r0, di0), wasm_f32x4_mul(m0, dr0)); r0 = nr;
        nr = wasm_f32x4_sub(wasm_f32x4_mul(r1, dr1), wasm_f32x4_mul(m1, di1)); m1 = wasm_f32x4_add(wasm_f32x4_mul(r1, di1), wasm_f32x4_mul(m1, dr1)); r1 = nr;
        nr = wasm_f32x4_sub(wasm_f32x4_mul(r2, dr2), wasm_f32x4_mul(m2, di2)); m2 = wasm_f32x4_add(wasm_f32x4_mul(r2, di2), wasm_f32x4_mul(m2, dr2)); r2 = nr;
        nr = wasm_f32x4_sub(wasm_f32x4_mul(r3, dr3), wasm_f32x4_mul(m3, di3)); m3 = wasm_f32x4_add(wasm_f32x4_mul(r3, di3), wasm_f32x4_mul(m3, dr3)); r3 = nr;
        nr = wasm_f32x4_sub(wasm_f32x4_mul(r4, dr4), wasm_f32x4_mul(m4, di4)); m4 = wasm_f32x4_add(wasm_f32x4_mul(r4, di4), wasm_f32x4_mul(m4, dr4)); r4 = nr;
      }
      vre[0] = r0; vim[0] = m0; vre[1] = r1; vim[1] = m1; vre[2] = r2; vim[2] = m2; vre[3] = r3; vim[3] = m3; vre[4] = r4; vim[4] = m4;
    } else if (nModes == 3) {
      v128_t r0 = vre[0], m0 = vim[0], dr0 = vdr4[0], di0 = vdi4[0];
      v128_t r1 = vre[1], m1 = vim[1], dr1 = vdr4[1], di1 = vdi4[1];
      v128_t r2 = vre[2], m2 = vim[2], dr2 = vdr4[2], di2 = vdi4[2];
      for (; i1 - i >= 4; i += 4) {
        v128_t vsum = wasm_f32x4_add(wasm_f32x4_add(m0, m1), m2);
        int idx = s0 + i;
        wasm_v128_store(L + idx, wasm_f32x4_add(wasm_v128_load(L + idx), wasm_f32x4_mul(vsum, vgL)));
        wasm_v128_store(R + idx, wasm_f32x4_add(wasm_v128_load(R + idx), wasm_f32x4_mul(vsum, vgR)));
        v128_t nr;
        nr = wasm_f32x4_sub(wasm_f32x4_mul(r0, dr0), wasm_f32x4_mul(m0, di0)); m0 = wasm_f32x4_add(wasm_f32x4_mul(r0, di0), wasm_f32x4_mul(m0, dr0)); r0 = nr;
        nr = wasm_f32x4_sub(wasm_f32x4_mul(r1, dr1), wasm_f32x4_mul(m1, di1)); m1 = wasm_f32x4_add(wasm_f32x4_mul(r1, di1), wasm_f32x4_mul(m1, dr1)); r1 = nr;
        nr = wasm_f32x4_sub(wasm_f32x4_mul(r2, dr2), wasm_f32x4_mul(m2, di2)); m2 = wasm_f32x4_add(wasm_f32x4_mul(r2, di2), wasm_f32x4_mul(m2, dr2)); r2 = nr;
      }
      vre[0] = r0; vim[0] = m0; vre[1] = r1; vim[1] = m1; vre[2] = r2; vim[2] = m2;
    } else {
      for (; i1 - i >= 4; i += 4) {
        v128_t vsum = wasm_f32x4_splat(0.0f);
        for (int k = 0; k < nModes; k++) {
          vsum = wasm_f32x4_add(vsum, vim[k]);
          v128_t nr = wasm_f32x4_sub(wasm_f32x4_mul(vre[k], vdr4[k]), wasm_f32x4_mul(vim[k], vdi4[k]));
          vim[k] = wasm_f32x4_add(wasm_f32x4_mul(vre[k], vdi4[k]), wasm_f32x4_mul(vim[k], vdr4[k]));
          vre[k] = nr;
        }
        int idx = s0 + i;
        wasm_v128_store(L + idx, wasm_f32x4_add(wasm_v128_load(L + idx), wasm_f32x4_mul(vsum, vgL)));
        wasm_v128_store(R + idx, wasm_f32x4_add(wasm_v128_load(R + idx), wasm_f32x4_mul(vsum, vgR)));
      }
    }
    if (i < i1) {
      for (int k = 0; k < nModes; k++) { re[k] = wasm_f32x4_extract_lane(vre[k], 0); im[k] = wasm_f32x4_extract_lane(vim[k], 0); }
      for (; i < i1; i++) {
        double sum = 0.0;
        for (int k = 0; k < nModes; k++) {
          double r = re[k], m = im[k]; sum += m;
          re[k] = r * dr[k] - m * di[k]; im[k] = r * di[k] + m * dr[k];
        }
        int idx = s0 + i; L[idx] += (float)sum * gL; R[idx] += (float)sum * gR;
      }
    }
    return;
  }

  for (int i = bodyStart; i < i1; i++) {
    double sum = 0.0;
    for (int k = 0; k < nModes; k++) {
      double r = re[k], m = im[k]; sum += m;
      re[k] = r * dr[k] - m * di[k]; im[k] = r * di[k] + m * dr[k];
    }
    int idx = s0 + i; L[idx] += (float)sum * gL; R[idx] += (float)sum * gR;
  }
}

/* =========================================================================
 * 8. Element Kit Color Audio Kernels (Dual-Chain Scalar f32 ILP!) & Env Bed
 * ========================================================================= */

AUDIO_EXPORT("color_fire_f32")
void color_fire_f32(
  const float *L, const float *R, float *dstL, float *dstR,
  int s0, int s1,
  double b0d, double b1d, double b2d, double a1d, double a2d,
  double driveD, double biasD, double biasTanhD, double dryKeepD, double wetScaleD
) {
  (void)biasTanhD;
  if (s0 < 0 || s1 <= s0) return;
  const float b0 = (float)b0d, b1 = (float)b1d, b2 = (float)b2d, a1 = (float)a1d, a2 = (float)a2d;
  const float drive = (float)driveD, bias = (float)biasD;
  const float biasU = clamp_f(bias * drive, -3.4f, 3.4f), bU2 = biasU * biasU;
  /* Exact same Padé [5/4] formula as fast_tanh_f32x4 => fire(0) === 0 bit-exact! */
  const float biasTanh = (biasU * (945.0f + bU2 * (105.0f + bU2))) / (945.0f + bU2 * (420.0f + bU2 * 15.0f));
  const float dryKeep = (float)dryKeepD, wetScale = (float)wetScaleD;

  int span = s1 - s0;
  if (span >= 4096) {
    /* [La, Ra, Lb, Rb] 4-lane vertical SIMD biquad + vectorized fast_tanh_f32x4! */
    int h = (span >> 1) & ~3;
    int mid = s0 + h;
    float zL1b = 0.0f, zL2b = 0.0f, zR1b = 0.0f, zR2b = 0.0f;
    int warm0 = mid - 256; if (warm0 < s0) warm0 = s0;
    for (int i = warm0; i < mid; i++) {
      float xL = L[i]; if (!is_finite_f32(xL)) xL = 0.0f;
      float xR = R[i]; if (!is_finite_f32(xR)) xR = 0.0f;
      float wL = b0 * xL + zL1b; zL1b = b1 * xL - a1 * wL + zL2b; zL2b = b2 * xL - a2 * wL;
      float wR = b0 * xR + zR1b; zR1b = b1 * xR - a1 * wR + zR2b; zR2b = b2 * xR - a2 * wR;
    }
    const v128_t vb0 = wasm_f32x4_splat(b0), vb1 = wasm_f32x4_splat(b1), vb2 = wasm_f32x4_splat(b2);
    const v128_t va1 = wasm_f32x4_splat(a1), va2 = wasm_f32x4_splat(a2);
    const v128_t vbias = wasm_f32x4_splat(bias), vdrive = wasm_f32x4_splat(drive);
    const v128_t vbiasTanh = wasm_f32x4_splat(biasTanh);
    const v128_t vdry = wasm_f32x4_splat(dryKeep), vwet = wasm_f32x4_splat(wetScale);
    v128_t vz1 = wasm_f32x4_make(0.0f, 0.0f, zL1b, zR1b);
    v128_t vz2 = wasm_f32x4_make(0.0f, 0.0f, zL2b, zR2b);

    for (int k = 0; k < h; k += 4) {
      int ia = s0 + k, ib = mid + k;
      v128_t xLa = sanitize_finite_f32x4(wasm_v128_load(L + ia));
      v128_t xRa = sanitize_finite_f32x4(wasm_v128_load(R + ia));
      v128_t xLb = sanitize_finite_f32x4(wasm_v128_load(L + ib));
      v128_t xRb = sanitize_finite_f32x4(wasm_v128_load(R + ib));
      v128_t x0 = xLa, x1 = xRa, x2 = xLb, x3 = xRb;
      transpose4x4_f32(&x0, &x1, &x2, &x3);

      v128_t w0, w1, w2, w3;
      #define FBQ(XV, WV) do { \
        WV = wasm_f32x4_add(wasm_f32x4_mul(vb0, XV), vz1); \
        vz1 = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vb1, XV), wasm_f32x4_mul(va1, WV)), vz2); \
        vz2 = wasm_f32x4_sub(wasm_f32x4_mul(vb2, XV), wasm_f32x4_mul(va2, WV)); \
      } while (0)
      FBQ(x0, w0); FBQ(x1, w1); FBQ(x2, w2); FBQ(x3, w3);
      #undef FBQ

      transpose4x4_f32(&w0, &w1, &w2, &w3);
      v128_t t0 = fast_tanh_f32x4(wasm_f32x4_mul(wasm_f32x4_add(w0, vbias), vdrive));
      v128_t t1 = fast_tanh_f32x4(wasm_f32x4_mul(wasm_f32x4_add(w1, vbias), vdrive));
      v128_t t2 = fast_tanh_f32x4(wasm_f32x4_mul(wasm_f32x4_add(w2, vbias), vdrive));
      v128_t t3 = fast_tanh_f32x4(wasm_f32x4_mul(wasm_f32x4_add(w3, vbias), vdrive));

      wasm_v128_store(dstL + ia, wasm_f32x4_add(wasm_f32x4_mul(xLa, vdry), wasm_f32x4_mul(wasm_f32x4_sub(t0, vbiasTanh), vwet)));
      wasm_v128_store(dstR + ia, wasm_f32x4_add(wasm_f32x4_mul(xRa, vdry), wasm_f32x4_mul(wasm_f32x4_sub(t1, vbiasTanh), vwet)));
      wasm_v128_store(dstL + ib, wasm_f32x4_add(wasm_f32x4_mul(xLb, vdry), wasm_f32x4_mul(wasm_f32x4_sub(t2, vbiasTanh), vwet)));
      wasm_v128_store(dstR + ib, wasm_f32x4_add(wasm_f32x4_mul(xRb, vdry), wasm_f32x4_mul(wasm_f32x4_sub(t3, vbiasTanh), vwet)));
    }

    zL1b = wasm_f32x4_extract_lane(vz1, 2); zR1b = wasm_f32x4_extract_lane(vz1, 3);
    zL2b = wasm_f32x4_extract_lane(vz2, 2); zR2b = wasm_f32x4_extract_lane(vz2, 3);
    for (int i = mid + h; i < s1; i++) {
      float xL = L[i]; if (!is_finite_f32(xL)) xL = 0.0f;
      float xR = R[i]; if (!is_finite_f32(xR)) xR = 0.0f;
      float wL = b0 * xL + zL1b; zL1b = b1 * xL - a1 * wL + zL2b; zL2b = b2 * xL - a2 * wL;
      float wR = b0 * xR + zR1b; zR1b = b1 * xR - a1 * wR + zR2b; zR2b = b2 * xR - a2 * wR;
      float uL = (wL + bias) * drive; if (!(uL == uL)) uL = 0.0f;
      float uR = (wR + bias) * drive; if (!(uR == uR)) uR = 0.0f;
      uL = clamp_f(uL, -3.4f, 3.4f); float uL2 = uL * uL;
      uR = clamp_f(uR, -3.4f, 3.4f); float uR2 = uR * uR;
      float tL = (uL * (945.0f + uL2 * (105.0f + uL2))) / (945.0f + uL2 * (420.0f + uL2 * 15.0f));
      float tR = (uR * (945.0f + uR2 * (105.0f + uR2))) / (945.0f + uR2 * (420.0f + uR2 * 15.0f));
      dstL[i] = xL * dryKeep + (tL - biasTanh) * wetScale;
      dstR[i] = xR * dryKeep + (tR - biasTanh) * wetScale;
    }
    return;
  }

  float zL1 = 0.0f, zL2 = 0.0f, zR1 = 0.0f, zR2 = 0.0f;
  for (int i = s0; i < s1; i++) {
    float xL = L[i]; if (!is_finite_f32(xL)) xL = 0.0f;
    float xR = R[i]; if (!is_finite_f32(xR)) xR = 0.0f;
    float wL = b0 * xL + zL1; zL1 = b1 * xL - a1 * wL + zL2; zL2 = b2 * xL - a2 * wL;
    float wR = b0 * xR + zR1; zR1 = b1 * xR - a1 * wR + zR2; zR2 = b2 * xR - a2 * wR;
    float uL = (wL + bias) * drive; if (!(uL == uL)) uL = 0.0f;
    float uR = (wR + bias) * drive; if (!(uR == uR)) uR = 0.0f;
    uL = clamp_f(uL, -3.4f, 3.4f); float uL2 = uL * uL;
    uR = clamp_f(uR, -3.4f, 3.4f); float uR2 = uR * uR;
    float tL = (uL * (945.0f + uL2 * (105.0f + uL2))) / (945.0f + uL2 * (420.0f + uL2 * 15.0f));
    float tR = (uR * (945.0f + uR2 * (105.0f + uR2))) / (945.0f + uR2 * (420.0f + uR2 * 15.0f));
    dstL[i] = xL * dryKeep + (tL - biasTanh) * wetScale;
    dstR[i] = xR * dryKeep + (tR - biasTanh) * wetScale;
  }
}

static void biquad_blend_simd4(
  const float *cmL, const float *cmR,
  const float *dryL, const float *dryR,
  float *dstL, float *dstR,
  int s0, int s1,
  float b0, float b1, float b2, float a1, float a2,
  float outBlend, int fullBlend
) {
  const float obDry = 1.0f - outBlend;
  int span = s1 - s0;
  if (span >= 4096) {
    int h = (span >> 1) & ~3;
    int mid = s0 + h;
    float zL1b = 0.0f, zL2b = 0.0f, zR1b = 0.0f, zR2b = 0.0f;
    int warm0 = mid - 256; if (warm0 < s0) warm0 = s0;
    for (int i = warm0; i < mid; i++) {
      float mL = cmL[i], mR = cmR[i];
      float yL = b0 * mL + zL1b; zL1b = b1 * mL - a1 * yL + zL2b; zL2b = b2 * mL - a2 * yL;
      float yR = b0 * mR + zR1b; zR1b = b1 * mR - a1 * yR + zR2b; zR2b = b2 * mR - a2 * yR;
    }
    const v128_t vb0 = wasm_f32x4_splat(b0), vb1 = wasm_f32x4_splat(b1), vb2 = wasm_f32x4_splat(b2);
    const v128_t va1 = wasm_f32x4_splat(a1), va2 = wasm_f32x4_splat(a2);
    const v128_t vob = wasm_f32x4_splat(outBlend), vobDry = wasm_f32x4_splat(obDry);
    v128_t vz1 = wasm_f32x4_make(0.0f, 0.0f, zL1b, zR1b);
    v128_t vz2 = wasm_f32x4_make(0.0f, 0.0f, zL2b, zR2b);
    for (int k = 0; k < h; k += 4) {
      int ia = s0 + k, ib = mid + k;
      v128_t m0 = wasm_v128_load(cmL + ia), m1 = wasm_v128_load(cmR + ia);
      v128_t m2 = wasm_v128_load(cmL + ib), m3 = wasm_v128_load(cmR + ib);
      transpose4x4_f32(&m0, &m1, &m2, &m3);
      v128_t y0, y1, y2, y3;
      #define BB_STEP(MV, YV) do { \
        YV = wasm_f32x4_add(wasm_f32x4_mul(vb0, MV), vz1); \
        vz1 = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vb1, MV), wasm_f32x4_mul(va1, YV)), vz2); \
        vz2 = wasm_f32x4_sub(wasm_f32x4_mul(vb2, MV), wasm_f32x4_mul(va2, YV)); \
      } while (0)
      BB_STEP(m0, y0); BB_STEP(m1, y1); BB_STEP(m2, y2); BB_STEP(m3, y3);
      #undef BB_STEP
      transpose4x4_f32(&y0, &y1, &y2, &y3);
      if (fullBlend) {
        wasm_v128_store(dstL + ia, y0); wasm_v128_store(dstR + ia, y1);
        wasm_v128_store(dstL + ib, y2); wasm_v128_store(dstR + ib, y3);
      } else {
        wasm_v128_store(dstL + ia, wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(dryL + ia), vobDry), wasm_f32x4_mul(y0, vob)));
        wasm_v128_store(dstR + ia, wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(dryR + ia), vobDry), wasm_f32x4_mul(y1, vob)));
        wasm_v128_store(dstL + ib, wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(dryL + ib), vobDry), wasm_f32x4_mul(y2, vob)));
        wasm_v128_store(dstR + ib, wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(dryR + ib), vobDry), wasm_f32x4_mul(y3, vob)));
      }
    }
    zL1b = wasm_f32x4_extract_lane(vz1, 2); zR1b = wasm_f32x4_extract_lane(vz1, 3);
    zL2b = wasm_f32x4_extract_lane(vz2, 2); zR2b = wasm_f32x4_extract_lane(vz2, 3);
    for (int i = mid + h; i < s1; i++) {
      float mL = cmL[i], mR = cmR[i];
      float yL = b0 * mL + zL1b; zL1b = b1 * mL - a1 * yL + zL2b; zL2b = b2 * mL - a2 * yL;
      float yR = b0 * mR + zR1b; zR1b = b1 * mR - a1 * yR + zR2b; zR2b = b2 * mR - a2 * yR;
      dstL[i] = fullBlend ? yL : (dryL[i] * obDry + yL * outBlend);
      dstR[i] = fullBlend ? yR : (dryR[i] * obDry + yR * outBlend);
    }
    return;
  }
  float zL1 = 0.0f, zL2 = 0.0f, zR1 = 0.0f, zR2 = 0.0f;
  for (int i = s0; i < s1; i++) {
    float mL = cmL[i], mR = cmR[i];
    float yL = b0 * mL + zL1; zL1 = b1 * mL - a1 * yL + zL2; zL2 = b2 * mL - a2 * yL;
    float yR = b0 * mR + zR1; zR1 = b1 * mR - a1 * yR + zR2; zR2 = b2 * mR - a2 * yR;
    dstL[i] = fullBlend ? yL : (dryL[i] * obDry + yL * outBlend);
    dstR[i] = fullBlend ? yR : (dryR[i] * obDry + yR * outBlend);
  }
}

static inline v128_t comb4_step(
  float *buf, int *pp, int d, v128_t vx, v128_t vfb, v128_t vdry, v128_t vw,
  float fb, float dry, float w
) {
  int p = *pp;
  if (__builtin_expect(p + 4 <= d, 1)) {
    v128_t tap = wasm_v128_load(buf + p);
    wasm_v128_store(buf + p, wasm_f32x4_add(vx, wasm_f32x4_mul(tap, vfb)));
    p += 4; if (p == d) p = 0;
    *pp = p;
    return wasm_f32x4_add(wasm_f32x4_mul(vx, vdry), wasm_f32x4_mul(tap, vw));
  }
  float xa[4] = {
    wasm_f32x4_extract_lane(vx, 0), wasm_f32x4_extract_lane(vx, 1),
    wasm_f32x4_extract_lane(vx, 2), wasm_f32x4_extract_lane(vx, 3)
  };
  float oa[4];
  for (int k = 0; k < 4; k++) {
    float tap = buf[p]; buf[p] = xa[k] + tap * fb; if (++p == d) p = 0;
    oa[k] = xa[k] * dry + tap * w;
  }
  *pp = p;
  return wasm_f32x4_make(oa[0], oa[1], oa[2], oa[3]);
}

AUDIO_EXPORT("color_ice_f32")
void color_ice_f32(
  const float *L, const float *R, float *dstL, float *dstR,
  int s0, int s1,
  double fb1d, double w1d, double dry1d, int d1L, int d1R,
  double fb2d, double w2d, double dry2d, int d2L, int d2R,
  double b0d, double b1d, double b2d, double a1d, double a2d,
  double outBlendD
) {
  if (s0 < 0 || s1 <= s0 || d1L < 1 || d1L > 2048 || d1R < 1 || d1R > 2048 || d2L < 1 || d2L > 2048 || d2R < 1 || d2R > 2048) return;
  float *c1L = g_comb1L, *c1R = g_comb1R, *c2L = g_comb2L, *c2R = g_comb2R;
  for (int i = 0; i < d1L; i++) c1L[i] = 0.0f;
  for (int i = 0; i < d1R; i++) c1R[i] = 0.0f;
  for (int i = 0; i < d2L; i++) c2L[i] = 0.0f;
  for (int i = 0; i < d2R; i++) c2R[i] = 0.0f;
  int p1L = 0, p1R = 0, p2L = 0, p2R = 0;

  const float fb1 = (float)fb1d, w1 = (float)w1d, dry1 = (float)dry1d;
  const float fb2 = (float)fb2d, w2 = (float)w2d, dry2 = (float)dry2d;
  const float b0 = (float)b0d, b1 = (float)b1d, b2 = (float)b2d, a1 = (float)a1d, a2 = (float)a2d;
  const float outBlend = (float)outBlendD, obDry = (float)(1.0 - outBlendD);

  if (dstL != L && dstR != R && d1L >= 4 && d1R >= 4 && d2L >= 4 && d2R >= 4 && (s1 - s0) >= 4096) {
    const v128_t vfb1 = wasm_f32x4_splat(fb1), vw1 = wasm_f32x4_splat(w1), vdry1 = wasm_f32x4_splat(dry1);
    const v128_t vfb2 = wasm_f32x4_splat(fb2), vw2 = wasm_f32x4_splat(w2), vdry2 = wasm_f32x4_splat(dry2);
    int i = s0;
    for (; i + 4 <= s1; i += 4) {
      v128_t m1L = comb4_step(c1L, &p1L, d1L, wasm_v128_load(L + i), vfb1, vdry1, vw1, fb1, dry1, w1);
      v128_t m2L = comb4_step(c2L, &p2L, d2L, m1L, vfb2, vdry2, vw2, fb2, dry2, w2);
      wasm_v128_store(dstL + i, m2L);
      v128_t m1R = comb4_step(c1R, &p1R, d1R, wasm_v128_load(R + i), vfb1, vdry1, vw1, fb1, dry1, w1);
      v128_t m2R = comb4_step(c2R, &p2R, d2R, m1R, vfb2, vdry2, vw2, fb2, dry2, w2);
      wasm_v128_store(dstR + i, m2R);
    }
    for (; i < s1; i++) {
      float xL = L[i], t1L = c1L[p1L]; c1L[p1L] = xL + t1L * fb1; if (++p1L == d1L) p1L = 0;
      float m1L = xL * dry1 + t1L * w1;
      float t2L = c2L[p2L]; c2L[p2L] = m1L + t2L * fb2; if (++p2L == d2L) p2L = 0;
      dstL[i] = m1L * dry2 + t2L * w2;
      float xR = R[i], t1R = c1R[p1R]; c1R[p1R] = xR + t1R * fb1; if (++p1R == d1R) p1R = 0;
      float m1R = xR * dry1 + t1R * w1;
      float t2R = c2R[p2R]; c2R[p2R] = m1R + t2R * fb2; if (++p2R == d2R) p2R = 0;
      dstR[i] = m1R * dry2 + t2R * w2;
    }
    biquad_blend_simd4(dstL, dstR, L, R, dstL, dstR, s0, s1, b0, b1, b2, a1, a2, outBlend, outBlendD == 1.0);
    return;
  }

  float zL1 = 0.0f, zL2 = 0.0f, zR1 = 0.0f, zR2 = 0.0f;
  if (outBlendD == 1.0) {
    for (int i = s0; i < s1; i++) {
      float xL = L[i], xR = R[i];
      float t1L = c1L[p1L]; c1L[p1L] = xL + t1L * fb1; if (++p1L == d1L) p1L = 0;
      float m1L = xL * dry1 + t1L * w1;
      float t2L = c2L[p2L]; c2L[p2L] = m1L + t2L * fb2; if (++p2L == d2L) p2L = 0;
      float m2L = m1L * dry2 + t2L * w2;
      float yL = b0 * m2L + zL1; zL1 = b1 * m2L - a1 * yL + zL2; zL2 = b2 * m2L - a2 * yL;
      dstL[i] = yL;

      float t1R = c1R[p1R]; c1R[p1R] = xR + t1R * fb1; if (++p1R == d1R) p1R = 0;
      float m1R = xR * dry1 + t1R * w1;
      float t2R = c2R[p2R]; c2R[p2R] = m1R + t2R * fb2; if (++p2R == d2R) p2R = 0;
      float m2R = m1R * dry2 + t2R * w2;
      float yR = b0 * m2R + zR1; zR1 = b1 * m2R - a1 * yR + zR2; zR2 = b2 * m2R - a2 * yR;
      dstR[i] = yR;
    }
  } else {
    for (int i = s0; i < s1; i++) {
      float xL = L[i], xR = R[i];
      float t1L = c1L[p1L]; c1L[p1L] = xL + t1L * fb1; if (++p1L == d1L) p1L = 0;
      float m1L = xL * dry1 + t1L * w1;
      float t2L = c2L[p2L]; c2L[p2L] = m1L + t2L * fb2; if (++p2L == d2L) p2L = 0;
      float m2L = m1L * dry2 + t2L * w2;
      float yL = b0 * m2L + zL1; zL1 = b1 * m2L - a1 * yL + zL2; zL2 = b2 * m2L - a2 * yL;
      dstL[i] = xL * obDry + yL * outBlend;

      float t1R = c1R[p1R]; c1R[p1R] = xR + t1R * fb1; if (++p1R == d1R) p1R = 0;
      float m1R = xR * dry1 + t1R * w1;
      float t2R = c2R[p2R]; c2R[p2R] = m1R + t2R * fb2; if (++p2R == d2R) p2R = 0;
      float m2R = m1R * dry2 + t2R * w2;
      float yR = b0 * m2R + zR1; zR1 = b1 * m2R - a1 * yR + zR2; zR2 = b2 * m2R - a2 * yR;
      dstR[i] = xR * obDry + yR * outBlend;
    }
  }
}

AUDIO_EXPORT("color_thunder_f32")
void color_thunder_f32(
  const float *L, const float *R, float *dstL, float *dstR,
  int s0, int s1,
  double b0d, double b1d, double b2d, double a1d, double a2d,
  double drvD, double mixD, double oneMinusMixD, double amDepthD, double sr
) {
  if (s0 < 0 || s1 <= s0 || !(sr > 0.0)) return;
  const float b0 = (float)b0d, b1 = (float)b1d, b2 = (float)b2d, a1 = (float)a1d, a2 = (float)a2d;
  const float drv = (float)drvD, mix = (float)mixD, oneMinusMix = (float)oneMinusMixD, amDepth = (float)amDepthD;
  double invSr = 1.0 / sr, w72Lut = (TWO_PI_D * 72.0 * invSr) * SIN_LUT_SCALE_D;
  uint32_t stepFx = (uint32_t)(w72Lut * 1048576.0);
  double noiseScale = 5.0 * SIN_LUT_SCALE_D;

  int span = s1 - s0;
  if (span >= 4096) {
    int h = ((span >> 1) & ~15);
    int mid = s0 + h;
    float zL1b = 0.0f, zL2b = 0.0f, zR1b = 0.0f, zR2b = 0.0f;
    int warm0 = mid - 256; if (warm0 < s0) warm0 = s0;
    for (int i = warm0; i < mid; i++) {
      float xL = L[i]; if (!is_finite_f32(xL)) xL = 0.0f;
      float xR = R[i]; if (!is_finite_f32(xR)) xR = 0.0f;
      float yL = b0 * xL + zL1b; zL1b = b1 * xL - a1 * yL + zL2b; zL2b = b2 * xL - a2 * yL;
      float yR = b0 * xR + zR1b; zR1b = b1 * xR - a1 * yR + zR2b; zR2b = b2 * xR - a2 * yR;
    }
    const v128_t vb0 = wasm_f32x4_splat(b0), vb1 = wasm_f32x4_splat(b1), vb2 = wasm_f32x4_splat(b2);
    const v128_t va1 = wasm_f32x4_splat(a1), va2 = wasm_f32x4_splat(a2);
    const v128_t vdrv = wasm_f32x4_splat(drv), vmix = wasm_f32x4_splat(mix), vomm = wasm_f32x4_splat(oneMinusMix);
    const v128_t vamD = wasm_f32x4_splat(amDepth), vhalf = wasm_f32x4_splat(0.5f), vone = wasm_f32x4_splat(1.0f);
    const v128_t vPos82 = wasm_f32x4_splat(0.82f), vNeg82 = wasm_f32x4_splat(-0.82f);
    v128_t vz1 = wasm_f32x4_make(0.0f, 0.0f, zL1b, zR1b);
    v128_t vz2 = wasm_f32x4_make(0.0f, 0.0f, zL2b, zR2b);

    for (int k = 0; k < h; k += 16) {
      int ia = s0 + k, ib = mid + k;
      double amOffA = fbm1_d(((double)ia * invSr) * 24.0) * noiseScale;
      uint32_t phA = (uint32_t)((int64_t)(((double)ia * w72Lut + amOffA) * 1048576.0));
      double amOffB = fbm1_d(((double)ib * invSr) * 24.0) * noiseScale;
      uint32_t phB = (uint32_t)((int64_t)(((double)ib * w72Lut + amOffB) * 1048576.0));

      for (int t = 0; t < 16; t += 4) {
        int iA = ia + t, iB = ib + t;
        float sA0 = g_sin_lut[(phA >> 20) & SIN_LUT_MASK]; phA += stepFx;
        float sA1 = g_sin_lut[(phA >> 20) & SIN_LUT_MASK]; phA += stepFx;
        float sA2 = g_sin_lut[(phA >> 20) & SIN_LUT_MASK]; phA += stepFx;
        float sA3 = g_sin_lut[(phA >> 20) & SIN_LUT_MASK]; phA += stepFx;
        v128_t amA = wasm_f32x4_mul(wasm_f32x4_sub(vone, wasm_f32x4_mul(vamD, wasm_f32x4_add(vhalf, wasm_f32x4_mul(vhalf, wasm_f32x4_make(sA0, sA1, sA2, sA3))))), vmix);

        float sB0 = g_sin_lut[(phB >> 20) & SIN_LUT_MASK]; phB += stepFx;
        float sB1 = g_sin_lut[(phB >> 20) & SIN_LUT_MASK]; phB += stepFx;
        float sB2 = g_sin_lut[(phB >> 20) & SIN_LUT_MASK]; phB += stepFx;
        float sB3 = g_sin_lut[(phB >> 20) & SIN_LUT_MASK]; phB += stepFx;
        v128_t amB = wasm_f32x4_mul(wasm_f32x4_sub(vone, wasm_f32x4_mul(vamD, wasm_f32x4_add(vhalf, wasm_f32x4_mul(vhalf, wasm_f32x4_make(sB0, sB1, sB2, sB3))))), vmix);

        v128_t xAL = sanitize_finite_f32x4(wasm_v128_load(L + iA));
        v128_t xAR = sanitize_finite_f32x4(wasm_v128_load(R + iA));
        v128_t xBL = sanitize_finite_f32x4(wasm_v128_load(L + iB));
        v128_t xBR = sanitize_finite_f32x4(wasm_v128_load(R + iB));
        v128_t x0 = xAL, x1 = xAR, x2 = xBL, x3 = xBR;
        transpose4x4_f32(&x0, &x1, &x2, &x3);

        v128_t y0, y1, y2, y3;
        #define TBQ(XV, YV) do { \
          YV = wasm_f32x4_add(wasm_f32x4_mul(vb0, XV), vz1); \
          vz1 = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vb1, XV), wasm_f32x4_mul(va1, YV)), vz2); \
          vz2 = wasm_f32x4_sub(wasm_f32x4_mul(vb2, XV), wasm_f32x4_mul(va2, YV)); \
        } while (0)
        TBQ(x0, y0); TBQ(x1, y1); TBQ(x2, y2); TBQ(x3, y3);
        #undef TBQ

        transpose4x4_f32(&y0, &y1, &y2, &y3);
        v128_t u0 = wasm_f32x4_mul(y0, vdrv); u0 = wasm_v128_and(u0, wasm_f32x4_eq(u0, u0));
        v128_t u1 = wasm_f32x4_mul(y1, vdrv); u1 = wasm_v128_and(u1, wasm_f32x4_eq(u1, u1));
        v128_t u2 = wasm_f32x4_mul(y2, vdrv); u2 = wasm_v128_and(u2, wasm_f32x4_eq(u2, u2));
        v128_t u3 = wasm_f32x4_mul(y3, vdrv); u3 = wasm_v128_and(u3, wasm_f32x4_eq(u3, u3));
        v128_t c0 = wasm_f32x4_pmax(vNeg82, wasm_f32x4_pmin(vPos82, u0));
        v128_t c1 = wasm_f32x4_pmax(vNeg82, wasm_f32x4_pmin(vPos82, u1));
        v128_t c2 = wasm_f32x4_pmax(vNeg82, wasm_f32x4_pmin(vPos82, u2));
        v128_t c3 = wasm_f32x4_pmax(vNeg82, wasm_f32x4_pmin(vPos82, u3));
        wasm_v128_store(dstL + iA, wasm_f32x4_add(wasm_f32x4_mul(xAL, vomm), wasm_f32x4_mul(c0, amA)));
        wasm_v128_store(dstR + iA, wasm_f32x4_add(wasm_f32x4_mul(xAR, vomm), wasm_f32x4_mul(c1, amA)));
        wasm_v128_store(dstL + iB, wasm_f32x4_add(wasm_f32x4_mul(xBL, vomm), wasm_f32x4_mul(c2, amB)));
        wasm_v128_store(dstR + iB, wasm_f32x4_add(wasm_f32x4_mul(xBR, vomm), wasm_f32x4_mul(c3, amB)));
      }
    }

    int i = mid + h;
    zL1b = wasm_f32x4_extract_lane(vz1, 2); zR1b = wasm_f32x4_extract_lane(vz1, 3);
    zL2b = wasm_f32x4_extract_lane(vz2, 2); zR2b = wasm_f32x4_extract_lane(vz2, 3);
    while (i < s1) {
      int blkEnd = i + 16 < s1 ? i + 16 : s1;
      double amOff = fbm1_d(((double)i * invSr) * 24.0) * noiseScale;
      uint32_t phFx = (uint32_t)((int64_t)(((double)i * w72Lut + amOff) * 1048576.0));
      for (; i < blkEnd; i++) {
        float am = (1.0f - amDepth * (0.5f + 0.5f * g_sin_lut[(phFx >> 20) & SIN_LUT_MASK])) * mix;
        phFx += stepFx;
        float xL = L[i]; if (!is_finite_f32(xL)) xL = 0.0f;
        float xR = R[i]; if (!is_finite_f32(xR)) xR = 0.0f;
        float yL = b0 * xL + zL1b; zL1b = b1 * xL - a1 * yL + zL2b; zL2b = b2 * xL - a2 * yL;
        float yR = b0 * xR + zR1b; zR1b = b1 * xR - a1 * yR + zR2b; zR2b = b2 * xR - a2 * yR;
        float uL = yL * drv; if (!(uL == uL)) uL = 0.0f;
        float uR = yR * drv; if (!(uR == uR)) uR = 0.0f;
        dstL[i] = xL * oneMinusMix + clamp_f(uL, -0.82f, 0.82f) * am;
        dstR[i] = xR * oneMinusMix + clamp_f(uR, -0.82f, 0.82f) * am;
      }
    }
    return;
  }

  float zL1 = 0.0f, zL2 = 0.0f, zR1 = 0.0f, zR2 = 0.0f;
  int i = s0;
  while (i < s1) {
    int blkEnd = i + 16 < s1 ? i + 16 : s1;
    double amOff = fbm1_d(((double)i * invSr) * 24.0) * noiseScale;
    uint32_t phFx = (uint32_t)((int64_t)(((double)i * w72Lut + amOff) * 1048576.0));
    for (; i < blkEnd; i++) {
      float am = (1.0f - amDepth * (0.5f + 0.5f * g_sin_lut[(phFx >> 20) & SIN_LUT_MASK])) * mix;
      phFx += stepFx;
      float xL = L[i]; if (!is_finite_f32(xL)) xL = 0.0f;
      float xR = R[i]; if (!is_finite_f32(xR)) xR = 0.0f;
      float yL = b0 * xL + zL1; zL1 = b1 * xL - a1 * yL + zL2; zL2 = b2 * xL - a2 * yL;
      float yR = b0 * xR + zR1; zR1 = b1 * xR - a1 * yR + zR2; zR2 = b2 * xR - a2 * yR;
      float uL = yL * drv; if (!(uL == uL)) uL = 0.0f;
      float uR = yR * drv; if (!(uR == uR)) uR = 0.0f;
      dstL[i] = xL * oneMinusMix + clamp_f(uL, -0.82f, 0.82f) * am;
      dstR[i] = xR * oneMinusMix + clamp_f(uR, -0.82f, 0.82f) * am;
    }
  }
}

AUDIO_EXPORT("color_venom_f32")
void color_venom_f32(
  const float *L, const float *R, float *dstL, float *dstR,
  int s0, int s1, double dryKeepD, double wetBpD, double sr
) {
  if (s0 < 0 || s1 <= s0 || !(sr > 0.0)) return;
  const float dryKeep = (float)dryKeepD, wetBp = (float)wetBpD;
  float lpL = 0.0f, bpL = 0.0f, lpR = 0.0f, bpR = 0.0f;
  double piOverSr = PI_D / sr, wLfo = (TWO_PI_D * 7.5) / sr;
  double sD, cD, sLfo, cLfo;
  w_sincos(wLfo * 16.0, &sD, &cD);
  w_sincos(wLfo * (double)s0, &sLfo, &cLfo);

  int i = s0;
  while (i < s1) {
    int blkEnd = i + 16 < s1 ? i + 16 : s1;
    double freq = 420.0 + 1730.0 * (0.5 + 0.5 * sLfo);
    float fc = (float)clamp_d(2.0 * fast_sin_small(piOverSr * freq), 0.02, 1.2);
    double nc = cLfo * cD - sLfo * sD; sLfo = sLfo * cD + cLfo * sD; cLfo = nc;
    float c = 1.0f - fc * (0.34f + fc);
    float lpLLag = lpL - fc * bpL, lpRLag = lpR - fc * bpR;
    for (; i < blkEnd; i++) {
      float xL = L[i], xR = R[i];
      float nbL = c * bpL - fc * lpLLag + fc * xL; lpLLag += fc * bpL; bpL = nbL;
      float nbR = c * bpR - fc * lpRLag + fc * xR; lpRLag += fc * bpR; bpR = nbR;
      dstL[i] = xL * dryKeep + bpL * wetBp;
      dstR[i] = xR * dryKeep + bpR * wetBp;
    }
    lpL = lpLLag + fc * bpL; lpR = lpRLag + fc * bpR;
  }
}

AUDIO_EXPORT("color_void_f32")
void color_void_f32(
  const float *srcL, const float *srcR, float *dstL, float *dstR,
  int s0, int s1,
  double b0d, double b1d, double b2d, double a1d, double a2d,
  double dryBaseD, double rmScaleD, double downScaleD, double outBlendD, double sr
) {
  if (s0 < 0 || s1 <= s0 || !(sr > 0.0)) return;
  const float b0 = (float)b0d, b1 = (float)b1d, b2 = (float)b2d, a1 = (float)a1d, a2 = (float)a2d;
  const float dryBase = (float)dryBaseD, rmScale = (float)rmScaleD, downScale = (float)downScaleD;
  const float outBlend = (float)outBlendD, obDry = (float)(1.0 - outBlendD);
  const int fullBlend = (outBlendD == 1.0);
  double lutStepBase = (TWO_PI_D / sr) * SIN_LUT_SCALE_D;
  double wLfo = (TWO_PI_D * 2.1) / sr;
  double sD, cD, sLfo, cLfo;
  w_sincos(wLfo * 16.0, &sD, &cD);
  w_sincos(wLfo * (double)s0, &sLfo, &cLfo);
  const uint64_t downStepFx = (uint64_t)(0.78 * 4294967296.0);

  int span = s1 - s0;
  if (span >= 4096) {
    /* [La, Ra, Lb, Rb] 4-lane vertical SIMD biquad + vectorized ring-mod! */
    int h = ((span >> 1) & ~15);
    int mid = s0 + h;

    /* Warm up half B biquad for 256 samples (16 blocks) before mid */
    float zL1b = 0.0f, zL2b = 0.0f, zR1b = 0.0f, zR2b = 0.0f;
    int warm0 = mid - 256; if (warm0 < s0) warm0 = s0;
    double sLfoW, cLfoW; w_sincos(wLfo * (double)warm0, &sLfoW, &cLfoW);
    uint64_t downW = (uint64_t)((double)warm0 * 0.78 * 4294967296.0);
    for (int iw = warm0; iw < mid; ) {
      int wEnd = iw + 16 < mid ? iw + 16 : mid;
      double stLd = (76.0 + 18.0 * sLfoW) * lutStepBase, stRd = (81.0 + 18.0 * cLfoW) * lutStepBase;
      uint32_t phL = (uint32_t)((int64_t)((double)iw * stLd * 1048576.0)), stL = (uint32_t)(stLd * 1048576.0);
      uint32_t phR = (uint32_t)((int64_t)((double)iw * stRd * 1048576.0)), stR = (uint32_t)(stRd * 1048576.0);
      double nc = cLfoW * cD - sLfoW * sD; sLfoW = sLfoW * cD + cLfoW * sD; cLfoW = nc;
      for (; iw < wEnd; iw++) {
        float rmL = g_sin_lut[(phL >> 20) & SIN_LUT_MASK]; phL += stL;
        float rmR = g_sin_lut[(phR >> 20) & SIN_LUT_MASK]; phR += stR;
        int dIdx = (int)(downW >> 32); downW += downStepFx;
        int inD = (dIdx >= s0 && dIdx < s1);
        float mL = srcL[iw] * (dryBase + rmScale * rmL) + (inD ? srcL[dIdx] * downScale : 0.0f);
        float mR = srcR[iw] * (dryBase + rmScale * rmR) + (inD ? srcR[dIdx] * downScale : 0.0f);
        float yL = b0 * mL + zL1b; zL1b = b1 * mL - a1 * yL + zL2b; zL2b = b2 * mL - a2 * yL;
        float yR = b0 * mR + zR1b; zR1b = b1 * mR - a1 * yR + zR2b; zR2b = b2 * mR - a2 * yR;
      }
    }

    double sLfoB, cLfoB; w_sincos(wLfo * (double)mid, &sLfoB, &cLfoB);
    uint64_t downA = (uint64_t)((double)s0 * 0.78 * 4294967296.0);
    uint64_t downB = (uint64_t)((double)mid * 0.78 * 4294967296.0);
    const v128_t vb0 = wasm_f32x4_splat(b0), vb1 = wasm_f32x4_splat(b1), vb2 = wasm_f32x4_splat(b2);
    const v128_t va1 = wasm_f32x4_splat(a1), va2 = wasm_f32x4_splat(a2);
    const v128_t vdryB = wasm_f32x4_splat(dryBase), vrmS = wasm_f32x4_splat(rmScale), vdnS = wasm_f32x4_splat(downScale);
    const v128_t vob = wasm_f32x4_splat(outBlend), vobDry = wasm_f32x4_splat(obDry);
    v128_t vz1 = wasm_f32x4_make(0.0f, 0.0f, zL1b, zR1b);
    v128_t vz2 = wasm_f32x4_make(0.0f, 0.0f, zL2b, zR2b);

    for (int k = 0; k < h; k += 16) {
      int ia = s0 + k, ib = mid + k;
      double stALd = (76.0 + 18.0 * sLfo) * lutStepBase, stARd = (81.0 + 18.0 * cLfo) * lutStepBase;
      uint32_t phAL = (uint32_t)((int64_t)((double)ia * stALd * 1048576.0)), stAL = (uint32_t)(stALd * 1048576.0);
      uint32_t phAR = (uint32_t)((int64_t)((double)ia * stARd * 1048576.0)), stAR = (uint32_t)(stARd * 1048576.0);
      double ncA = cLfo * cD - sLfo * sD; sLfo = sLfo * cD + cLfo * sD; cLfo = ncA;

      double stBLd = (76.0 + 18.0 * sLfoB) * lutStepBase, stBRd = (81.0 + 18.0 * cLfoB) * lutStepBase;
      uint32_t phBL = (uint32_t)((int64_t)((double)ib * stBLd * 1048576.0)), stBL = (uint32_t)(stBLd * 1048576.0);
      uint32_t phBR = (uint32_t)((int64_t)((double)ib * stBRd * 1048576.0)), stBR = (uint32_t)(stBRd * 1048576.0);
      double ncB = cLfoB * cD - sLfoB * sD; sLfoB = sLfoB * cD + cLfoB * sD; cLfoB = ncB;

      for (int t = 0; t < 16; t += 4) {
        int iA = ia + t, iB = ib + t;
        float rAL0 = g_sin_lut[(phAL >> 20) & SIN_LUT_MASK]; phAL += stAL;
        float rAL1 = g_sin_lut[(phAL >> 20) & SIN_LUT_MASK]; phAL += stAL;
        float rAL2 = g_sin_lut[(phAL >> 20) & SIN_LUT_MASK]; phAL += stAL;
        float rAL3 = g_sin_lut[(phAL >> 20) & SIN_LUT_MASK]; phAL += stAL;

        float rAR0 = g_sin_lut[(phAR >> 20) & SIN_LUT_MASK]; phAR += stAR;
        float rAR1 = g_sin_lut[(phAR >> 20) & SIN_LUT_MASK]; phAR += stAR;
        float rAR2 = g_sin_lut[(phAR >> 20) & SIN_LUT_MASK]; phAR += stAR;
        float rAR3 = g_sin_lut[(phAR >> 20) & SIN_LUT_MASK]; phAR += stAR;

        float rBL0 = g_sin_lut[(phBL >> 20) & SIN_LUT_MASK]; phBL += stBL;
        float rBL1 = g_sin_lut[(phBL >> 20) & SIN_LUT_MASK]; phBL += stBL;
        float rBL2 = g_sin_lut[(phBL >> 20) & SIN_LUT_MASK]; phBL += stBL;
        float rBL3 = g_sin_lut[(phBL >> 20) & SIN_LUT_MASK]; phBL += stBL;

        float rBR0 = g_sin_lut[(phBR >> 20) & SIN_LUT_MASK]; phBR += stBR;
        float rBR1 = g_sin_lut[(phBR >> 20) & SIN_LUT_MASK]; phBR += stBR;
        float rBR2 = g_sin_lut[(phBR >> 20) & SIN_LUT_MASK]; phBR += stBR;
        float rBR3 = g_sin_lut[(phBR >> 20) & SIN_LUT_MASK]; phBR += stBR;

        int dA0 = (int)(downA >> 32); downA += downStepFx;
        int dA1 = (int)(downA >> 32); downA += downStepFx;
        int dA2 = (int)(downA >> 32); downA += downStepFx;
        int dA3 = (int)(downA >> 32); downA += downStepFx;

        int dB0 = (int)(downB >> 32); downB += downStepFx;
        int dB1 = (int)(downB >> 32); downB += downStepFx;
        int dB2 = (int)(downB >> 32); downB += downStepFx;
        int dB3 = (int)(downB >> 32); downB += downStepFx;

        v128_t dnAL, dnAR, dnBL, dnBR;
        if (dA0 >= s0 && dA3 < s1) {
          dnAL = wasm_f32x4_make(srcL[dA0], srcL[dA1], srcL[dA2], srcL[dA3]);
          dnAR = wasm_f32x4_make(srcR[dA0], srcR[dA1], srcR[dA2], srcR[dA3]);
        } else {
          dnAL = wasm_f32x4_make(dA0 >= s0 && dA0 < s1 ? srcL[dA0] : 0.0f, dA1 >= s0 && dA1 < s1 ? srcL[dA1] : 0.0f, dA2 >= s0 && dA2 < s1 ? srcL[dA2] : 0.0f, dA3 >= s0 && dA3 < s1 ? srcL[dA3] : 0.0f);
          dnAR = wasm_f32x4_make(dA0 >= s0 && dA0 < s1 ? srcR[dA0] : 0.0f, dA1 >= s0 && dA1 < s1 ? srcR[dA1] : 0.0f, dA2 >= s0 && dA2 < s1 ? srcR[dA2] : 0.0f, dA3 >= s0 && dA3 < s1 ? srcR[dA3] : 0.0f);
        }
        if (dB0 >= s0 && dB3 < s1) {
          dnBL = wasm_f32x4_make(srcL[dB0], srcL[dB1], srcL[dB2], srcL[dB3]);
          dnBR = wasm_f32x4_make(srcR[dB0], srcR[dB1], srcR[dB2], srcR[dB3]);
        } else {
          dnBL = wasm_f32x4_make(dB0 >= s0 && dB0 < s1 ? srcL[dB0] : 0.0f, dB1 >= s0 && dB1 < s1 ? srcL[dB1] : 0.0f, dB2 >= s0 && dB2 < s1 ? srcL[dB2] : 0.0f, dB3 >= s0 && dB3 < s1 ? srcL[dB3] : 0.0f);
          dnBR = wasm_f32x4_make(dB0 >= s0 && dB0 < s1 ? srcR[dB0] : 0.0f, dB1 >= s0 && dB1 < s1 ? srcR[dB1] : 0.0f, dB2 >= s0 && dB2 < s1 ? srcR[dB2] : 0.0f, dB3 >= s0 && dB3 < s1 ? srcR[dB3] : 0.0f);
        }

        v128_t xAL = wasm_v128_load(srcL + iA), xAR = wasm_v128_load(srcR + iA);
        v128_t xBL = wasm_v128_load(srcL + iB), xBR = wasm_v128_load(srcR + iB);
        v128_t m0 = wasm_f32x4_add(wasm_f32x4_mul(xAL, wasm_f32x4_add(vdryB, wasm_f32x4_mul(vrmS, wasm_f32x4_make(rAL0, rAL1, rAL2, rAL3)))), wasm_f32x4_mul(dnAL, vdnS));
        v128_t m1 = wasm_f32x4_add(wasm_f32x4_mul(xAR, wasm_f32x4_add(vdryB, wasm_f32x4_mul(vrmS, wasm_f32x4_make(rAR0, rAR1, rAR2, rAR3)))), wasm_f32x4_mul(dnAR, vdnS));
        v128_t m2 = wasm_f32x4_add(wasm_f32x4_mul(xBL, wasm_f32x4_add(vdryB, wasm_f32x4_mul(vrmS, wasm_f32x4_make(rBL0, rBL1, rBL2, rBL3)))), wasm_f32x4_mul(dnBL, vdnS));
        v128_t m3 = wasm_f32x4_add(wasm_f32x4_mul(xBR, wasm_f32x4_add(vdryB, wasm_f32x4_mul(vrmS, wasm_f32x4_make(rBR0, rBR1, rBR2, rBR3)))), wasm_f32x4_mul(dnBR, vdnS));
        transpose4x4_f32(&m0, &m1, &m2, &m3);

        v128_t y0, y1, y2, y3;
        #define VBQ(MV, YV) do { \
          YV = wasm_f32x4_add(wasm_f32x4_mul(vb0, MV), vz1); \
          vz1 = wasm_f32x4_add(wasm_f32x4_sub(wasm_f32x4_mul(vb1, MV), wasm_f32x4_mul(va1, YV)), vz2); \
          vz2 = wasm_f32x4_sub(wasm_f32x4_mul(vb2, MV), wasm_f32x4_mul(va2, YV)); \
        } while (0)
        VBQ(m0, y0); VBQ(m1, y1); VBQ(m2, y2); VBQ(m3, y3);
        #undef VBQ

        transpose4x4_f32(&y0, &y1, &y2, &y3);
        if (fullBlend) {
          wasm_v128_store(dstL + iA, y0); wasm_v128_store(dstR + iA, y1);
          wasm_v128_store(dstL + iB, y2); wasm_v128_store(dstR + iB, y3);
        } else {
          wasm_v128_store(dstL + iA, wasm_f32x4_add(wasm_f32x4_mul(xAL, vobDry), wasm_f32x4_mul(y0, vob)));
          wasm_v128_store(dstR + iA, wasm_f32x4_add(wasm_f32x4_mul(xAR, vobDry), wasm_f32x4_mul(y1, vob)));
          wasm_v128_store(dstL + iB, wasm_f32x4_add(wasm_f32x4_mul(xBL, vobDry), wasm_f32x4_mul(y2, vob)));
          wasm_v128_store(dstR + iB, wasm_f32x4_add(wasm_f32x4_mul(xBR, vobDry), wasm_f32x4_mul(y3, vob)));
        }
      }
    }

    int i = mid + h;
    if (i < s1) {
      float zL1 = wasm_f32x4_extract_lane(vz1, 2), zR1 = wasm_f32x4_extract_lane(vz1, 3);
      float zL2 = wasm_f32x4_extract_lane(vz2, 2), zR2 = wasm_f32x4_extract_lane(vz2, 3);
      sLfo = sLfoB; cLfo = cLfoB;
      uint64_t downFx = downB;
      while (i < s1) {
        int blkEnd = i + 16 < s1 ? i + 16 : s1;
        double stepLd = (76.0 + 18.0 * sLfo) * lutStepBase, stepRd = (81.0 + 18.0 * cLfo) * lutStepBase;
        uint32_t phLFx = (uint32_t)((int64_t)((double)i * stepLd * 1048576.0)), stLFx = (uint32_t)(stepLd * 1048576.0);
        uint32_t phRFx = (uint32_t)((int64_t)((double)i * stepRd * 1048576.0)), stRFx = (uint32_t)(stepRd * 1048576.0);
        double nc = cLfo * cD - sLfo * sD; sLfo = sLfo * cD + cLfo * sD; cLfo = nc;
        for (; i < blkEnd; i++) {
          float rmL = g_sin_lut[(phLFx >> 20) & SIN_LUT_MASK]; phLFx += stLFx;
          float rmR = g_sin_lut[(phRFx >> 20) & SIN_LUT_MASK]; phRFx += stRFx;
          int downIdx = (int)(downFx >> 32); downFx += downStepFx;
          int inDown = (downIdx >= s0 && downIdx < s1);
          float xL = srcL[i], xR = srcR[i];
          float mL = xL * (dryBase + rmScale * rmL) + (inDown ? srcL[downIdx] * downScale : 0.0f);
          float mR = xR * (dryBase + rmScale * rmR) + (inDown ? srcR[downIdx] * downScale : 0.0f);
          float yL = b0 * mL + zL1; zL1 = b1 * mL - a1 * yL + zL2; zL2 = b2 * mL - a2 * yL;
          float yR = b0 * mR + zR1; zR1 = b1 * mR - a1 * yR + zR2; zR2 = b2 * mR - a2 * yR;
          dstL[i] = fullBlend ? yL : (xL * obDry + yL * outBlend);
          dstR[i] = fullBlend ? yR : (xR * obDry + yR * outBlend);
        }
      }
    }
    return;
  }

  float zL1 = 0.0f, zL2 = 0.0f, zR1 = 0.0f, zR2 = 0.0f;
  uint64_t downFx = (uint64_t)((double)s0 * 0.78 * 4294967296.0);
  int i = s0;
  while (i < s1) {
    int blkEnd = i + 16 < s1 ? i + 16 : s1;
    double stepLd = (76.0 + 18.0 * sLfo) * lutStepBase;
    double stepRd = (81.0 + 18.0 * cLfo) * lutStepBase;
    uint32_t phLFx = (uint32_t)((int64_t)((double)i * stepLd * 1048576.0));
    uint32_t phRFx = (uint32_t)((int64_t)((double)i * stepRd * 1048576.0));
    uint32_t stLFx = (uint32_t)(stepLd * 1048576.0);
    uint32_t stRFx = (uint32_t)(stepRd * 1048576.0);
    double nc = cLfo * cD - sLfo * sD; sLfo = sLfo * cD + cLfo * sD; cLfo = nc;

    if (fullBlend) {
      for (; i < blkEnd; i++) {
        float rmL = g_sin_lut[(phLFx >> 20) & SIN_LUT_MASK]; phLFx += stLFx;
        float rmR = g_sin_lut[(phRFx >> 20) & SIN_LUT_MASK]; phRFx += stRFx;
        int downIdx = (int)(downFx >> 32); downFx += downStepFx;
        int inDown = (downIdx >= s0 && downIdx < s1);
        float xL = srcL[i], xR = srcR[i];
        float mL = xL * (dryBase + rmScale * rmL) + (inDown ? srcL[downIdx] * downScale : 0.0f);
        float mR = xR * (dryBase + rmScale * rmR) + (inDown ? srcR[downIdx] * downScale : 0.0f);
        float yL = b0 * mL + zL1; zL1 = b1 * mL - a1 * yL + zL2; zL2 = b2 * mL - a2 * yL;
        float yR = b0 * mR + zR1; zR1 = b1 * mR - a1 * yR + zR2; zR2 = b2 * mR - a2 * yR;
        dstL[i] = yL; dstR[i] = yR;
      }
    } else {
      for (; i < blkEnd; i++) {
        float rmL = g_sin_lut[(phLFx >> 20) & SIN_LUT_MASK]; phLFx += stLFx;
        float rmR = g_sin_lut[(phRFx >> 20) & SIN_LUT_MASK]; phRFx += stRFx;
        int downIdx = (int)(downFx >> 32); downFx += downStepFx;
        int inDown = (downIdx >= s0 && downIdx < s1);
        float xL = srcL[i], xR = srcR[i];
        float mL = xL * (dryBase + rmScale * rmL) + (inDown ? srcL[downIdx] * downScale : 0.0f);
        float mR = xR * (dryBase + rmScale * rmR) + (inDown ? srcR[downIdx] * downScale : 0.0f);
        float yL = b0 * mL + zL1; zL1 = b1 * mL - a1 * yL + zL2; zL2 = b2 * mL - a2 * yL;
        float yR = b0 * mR + zR1; zR1 = b1 * mR - a1 * yR + zR2; zR2 = b2 * mR - a2 * yR;
        dstL[i] = xL * obDry + yL * outBlend;
        dstR[i] = xR * obDry + yR * outBlend;
      }
    }
  }
}

AUDIO_EXPORT("color_holy_f32")
void color_holy_f32(
  const float *srcL, const float *srcR, float *dstL, float *dstR,
  int n,
  double fbD, double wMixD, double dryD, int dL, int dR,
  double b0d, double b1d, double b2d, double a1d, double a2d,
  double g5d, double g8d, double outBlendD
) {
  if (n <= 0 || dL < 1 || dL > 2048 || dR < 1 || dR > 2048) return;
  float *cL = g_comb1L, *cR = g_comb1R;
  for (int i = 0; i < dL; i++) cL[i] = 0.0f;
  for (int i = 0; i < dR; i++) cR[i] = 0.0f;
  int pL = 0, pR = 0;

  const float fb = (float)fbD, wMix = (float)wMixD, dry = (float)dryD;
  const float b0 = (float)b0d, b1 = (float)b1d, b2 = (float)b2d, a1 = (float)a1d, a2 = (float)a2d;
  const float g5 = (float)g5d, g8 = (float)g8d;
  const float outBlend = (float)outBlendD, obDry = (float)(1.0 - outBlendD);

  if (dstL != srcL && dstR != srcR && dL >= 4 && dR >= 4 && n >= 4096) {
    /* Pass 1: 4-wide SIMD shimmer gather + exact 4-wide comb filter -> dstL/R */
    const v128_t v72 = wasm_f32x4_splat(0.72f), vg5 = wasm_f32x4_splat(g5), vg8 = wasm_f32x4_splat(g8);
    const v128_t vfb = wasm_f32x4_splat(fb), vdry = wasm_f32x4_splat(dry), vw = wasm_f32x4_splat(wMix);
    int i = 0, i8 = 0;
    for (; i + 4 <= n; i += 4) {
      int a0 = i + (i >> 1); if (a0 >= n) a0 -= n;
      int a1i = (i + 1) + ((i + 1) >> 1); if (a1i >= n) a1i -= n;
      int a2i = (i + 2) + ((i + 2) >> 1); if (a2i >= n) a2i -= n;
      int a3i = (i + 3) + ((i + 3) >> 1); if (a3i >= n) a3i -= n;

      int b0i = i8; i8 += 2; if (i8 >= n) i8 -= n;
      int b1i = i8; i8 += 2; if (i8 >= n) i8 -= n;
      int b2i = i8; i8 += 2; if (i8 >= n) i8 -= n;
      int b3i = i8; i8 += 2; if (i8 >= n) i8 -= n;

      v128_t sL = wasm_f32x4_add(
        wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(srcL + i), v72),
                       wasm_f32x4_mul(wasm_f32x4_make(srcL[a0], srcL[a1i], srcL[a2i], srcL[a3i]), vg5)),
        wasm_f32x4_mul(wasm_f32x4_make(srcR[b0i], srcR[b1i], srcR[b2i], srcR[b3i]), vg8));
      v128_t sR = wasm_f32x4_add(
        wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(srcR + i), v72),
                       wasm_f32x4_mul(wasm_f32x4_make(srcR[a0], srcR[a1i], srcR[a2i], srcR[a3i]), vg5)),
        wasm_f32x4_mul(wasm_f32x4_make(srcL[b0i], srcL[b1i], srcL[b2i], srcL[b3i]), vg8));

      wasm_v128_store(dstL + i, comb4_step(cL, &pL, dL, sL, vfb, vdry, vw, fb, dry, wMix));
      wasm_v128_store(dstR + i, comb4_step(cR, &pR, dR, sR, vfb, vdry, vw, fb, dry, wMix));
    }
    for (; i < n; i++) {
      int i5 = i + (i >> 1); if (i5 >= n) i5 -= n;
      float sL = srcL[i] * 0.72f + srcL[i5] * g5 + srcR[i8] * g8;
      float tapL = cL[pL]; cL[pL] = sL + tapL * fb; if (++pL == dL) pL = 0;
      dstL[i] = sL * dry + tapL * wMix;
      float sR = srcR[i] * 0.72f + srcR[i5] * g5 + srcL[i8] * g8;
      float tapR = cR[pR]; cR[pR] = sR + tapR * fb; if (++pR == dR) pR = 0;
      dstR[i] = sR * dry + tapR * wMix;
      i8 += 2; if (i8 >= n) i8 -= n;
    }
    /* Pass 2: [La, Ra, Lb, Rb] 4-lane vertical SIMD biquad + optional dry blend */
    biquad_blend_simd4(dstL, dstR, srcL, srcR, dstL, dstR, 0, n, b0, b1, b2, a1, a2, outBlend, outBlendD == 1.0);
    return;
  }

  float zL1 = 0.0f, zL2 = 0.0f, zR1 = 0.0f, zR2 = 0.0f;
  int i8 = 0;
  if (outBlendD == 1.0) {
    for (int i = 0; i < n; i++) {
      int i5 = i + (i >> 1); if (i5 >= n) i5 -= n;
      float sL = srcL[i] * 0.72f + srcL[i5] * g5 + srcR[i8] * g8;
      float tapL = cL[pL]; cL[pL] = sL + tapL * fb; if (++pL == dL) pL = 0;
      float cmL = sL * dry + tapL * wMix;
      float yL = b0 * cmL + zL1; zL1 = b1 * cmL - a1 * yL + zL2; zL2 = b2 * cmL - a2 * yL;
      dstL[i] = yL;

      float sR = srcR[i] * 0.72f + srcR[i5] * g5 + srcL[i8] * g8;
      float tapR = cR[pR]; cR[pR] = sR + tapR * fb; if (++pR == dR) pR = 0;
      float cmR = sR * dry + tapR * wMix;
      float yR = b0 * cmR + zR1; zR1 = b1 * cmR - a1 * yR + zR2; zR2 = b2 * cmR - a2 * yR;
      dstR[i] = yR;

      i8 += 2; if (i8 >= n) i8 -= n;
    }
  } else {
    for (int i = 0; i < n; i++) {
      int i5 = i + (i >> 1); if (i5 >= n) i5 -= n;
      float xL = srcL[i], sL = xL * 0.72f + srcL[i5] * g5 + srcR[i8] * g8;
      float tapL = cL[pL]; cL[pL] = sL + tapL * fb; if (++pL == dL) pL = 0;
      float cmL = sL * dry + tapL * wMix;
      float yL = b0 * cmL + zL1; zL1 = b1 * cmL - a1 * yL + zL2; zL2 = b2 * cmL - a2 * yL;
      dstL[i] = xL * obDry + yL * outBlend;

      float xR = srcR[i], sR = xR * 0.72f + srcR[i5] * g5 + srcL[i8] * g8;
      float tapR = cR[pR]; cR[pR] = sR + tapR * fb; if (++pR == dR) pR = 0;
      float cmR = sR * dry + tapR * wMix;
      float yR = b0 * cmR + zR1; zR1 = b1 * cmR - a1 * yR + zR2; zR2 = b2 * cmR - a2 * yR;
      dstR[i] = xR * obDry + yR * outBlend;

      i8 += 2; if (i8 >= n) i8 -= n;
    }
  }
}

AUDIO_EXPORT("add_env_bed_f32")
void add_env_bed_f32(
  float *dstL, float *dstR, int n,
  const float *loopL, const float *loopR, int loopLen,
  const float *envData, int envLen, int hop,
  double gain, int initLi
) {
  if (n <= 0 || loopLen <= 0 || envLen <= 0 || hop <= 0) return;
  int li = initLi % loopLen;
  if (li < 0) li += loopLen;
  const double p03 = w_pow(0.03, 0.78) * gain;
  for (int f = 0; f < envLen; f++) {
    int s0 = f * hop; if (s0 >= n) break;
    int s1 = s0 + hop < n ? s0 + hop : n;
    double e0 = (double)envData[f];
    double e1 = (f + 1 < envLen) ? (double)envData[f + 1] : e0;
    int span = s1 - s0;
    if (e0 < 0.03 && e1 < 0.03) { li += span; if (li >= loopLen) li %= loopLen; continue; }

    int a0 = s0, a1 = s1;
    double sh0, sh1;
    if (e0 >= 0.03 && e1 >= 0.03) { sh0 = w_pow(e0, 0.78) * gain; sh1 = w_pow(e1, 0.78) * gain; }
    else if (e0 < 0.03) {
      int skip = (int)w_ceil(((0.03 - e0) / (e1 - e0)) * (double)hop);
      a0 = s0 + skip < s1 ? s0 + skip : s1;
      li += a0 - s0; if (li >= loopLen) li %= loopLen;
      sh0 = p03; sh1 = w_pow(e1, 0.78) * gain;
    } else {
      int active = (int)w_floor(((e0 - 0.03) / (e0 - e1)) * (double)hop) + 1;
      a1 = s0 + active < s1 ? s0 + active : s1;
      sh0 = w_pow(e0, 0.78) * gain; sh1 = p03;
    }

    int activeLen = a1 - a0;
    if (activeLen > 0) {
      float dsh = (float)((sh1 - sh0) / (double)activeLen);
      float sh = (float)sh0;
      int i = a0;
      v128_t vdsh4 = wasm_f32x4_splat(dsh * 4.0f);
      while (i < a1) {
        int avail = loopLen - li, rem = a1 - i;
        int segEnd = i + (avail < rem ? avail : rem);
        v128_t vsh = wasm_f32x4_make(sh, sh + dsh, sh + dsh * 2.0f, sh + dsh * 3.0f);
        for (; i + 4 <= segEnd; i += 4, li += 4) {
          wasm_v128_store(dstL + i, wasm_f32x4_add(wasm_v128_load(dstL + i), wasm_f32x4_mul(wasm_v128_load(loopL + li), vsh)));
          wasm_v128_store(dstR + i, wasm_f32x4_add(wasm_v128_load(dstR + i), wasm_f32x4_mul(wasm_v128_load(loopR + li), vsh)));
          vsh = wasm_f32x4_add(vsh, vdsh4); sh += dsh * 4.0f;
        }
        for (; i < segEnd; i++, li++) { dstL[i] += loopL[li] * sh; dstR[i] += loopR[li] * sh; sh += dsh; }
        if (li == loopLen) li = 0;
      }
    }
    if (a1 < s1) { li += s1 - a1; if (li >= loopLen) li %= loopLen; }
  }
}

/* =========================================================================
 * 9. Trait DSP Hot Loops (Transposed Time-Parallel SIMD128)
 * ========================================================================= */

static inline double sample_env_d(const float *envData, int envLen, int hop, int sampleIdx) {
  if (envLen <= 0 || hop <= 0) return 0.0;
  int maxI = envLen - 1;
  double rawF = (double)sampleIdx / (double)hop;
  double f = rawF < 0.0 ? 0.0 : (rawF > (double)maxI ? (double)maxI : rawF);
  int i0 = (int)f, i1 = i0 < maxI ? i0 + 1 : maxI;
  double d0 = (double)envData[i0];
  return d0 + ((double)envData[i1] - d0) * (f - (double)i0);
}

AUDIO_EXPORT("trait_edge_crackle_f32")
void trait_edge_crackle_f32(
  float *outL, float *outR, int n,
  const float *envData, int envLen, int hop,
  int sparkCount, int sparkLen, uint32_t seed, double sr
) {
  if (n <= 0 || sparkCount <= 0 || sparkLen <= 0 || !(sr > 0.0)) {
    g_out_stats[0] = (double)(n > 0 ? n : 0);
    g_out_stats[1] = 0.0;
    return;
  }
  uint32_t rngA = seed;
  int maxPos = n - sparkLen - 10;
  int a0 = n, a1 = 0;
  if (maxPos > 0 && sparkLen > 0) {
    float dStep = (float)w_exp(-6.5 / (double)sparkLen);
    for (int s = 0; s < sparkCount; s++) {
      int pos = (int)((double)rng_next_u32(&rngA) * INV_2_32_D * (double)maxPos);
      double env = sample_env_d(envData, envLen, hop, pos);
      if (env < 0.14) continue;
      double pan = (double)rng_next_u32(&rngA) * INV_2_32_D * 2.0 - 1.0;
      float gL = (float)(env * (pan < 0.0 ? 0.95 : 0.35));
      float gR = (float)(env * (pan > 0.0 ? 0.95 : 0.35));
      double hz = 1800.0 + (5600.0 - 1800.0) * ((double)rng_next_u32(&rngA) * INV_2_32_D);
      double wStep = (TWO_PI_D * hz) / sr, diD, drD;
      w_sincos(wStep, &diD, &drD);
      float dr = (float)drD, di = (float)diD, re = 1.0f, im = 0.0f, dec = 1.0f;
      if (pos < a0) a0 = pos;
      if (pos + sparkLen > a1) a1 = pos + sparkLen;
      for (int k = 0; k < sparkLen; k++) {
        float wn = rng_next_pm1_f32(&rngA);
        float zap = tanh_lut_f((wn * 0.75f + im * 0.45f) * 2.4f) * dec;
        outL[pos + k] += zap * gL; outR[pos + k] += zap * gR;
        dec *= dStep;
        float nre = re * dr - im * di; im = re * di + im * dr; re = nre;
      }
    }
  }
  g_out_stats[0] = (double)a0;
  g_out_stats[1] = (double)a1;
}

AUDIO_EXPORT("trait_cross_flare_f32")
void trait_cross_flare_f32(
  float *outL, float *outR, int s0, int iEnd,
  double base, double gLd, double gRd, double dStep, double sr
) {
  if (s0 < 0 || iEnd <= 0 || !(sr > 0.0)) return;
  double w[3] = { (TWO_PI_D * base) / sr, (TWO_PI_D * base * 1.5) / sr, (TWO_PI_D * base * 2.005) / sr };
  double re[3] = { 1.0, 0.45, 0.25 }, im[3] = { 0.0, 0.0, 0.0 }, dr[3], di[3];
  for (int k = 0; k < 3; k++) {
    double sw, cw; w_sincos(w[k], &sw, &cw);
    dr[k] = cw * dStep; di[k] = sw * dStep;
  }
  float gL = (float)gLd, gR = (float)gRd, inv55 = 1.0f / 55.0f;
  int atkEnd = iEnd < 55 ? iEnd : 55;
  for (int i = 0; i < atkEnd; i++) {
    float shimmer = (float)(im[0] + im[1] + im[2]) * ((float)i * inv55);
    outL[s0 + i] += shimmer * gL; outR[s0 + i] += shimmer * gR;
    for (int k = 0; k < 3; k++) {
      double nr = re[k] * dr[k] - im[k] * di[k]; im[k] = re[k] * di[k] + im[k] * dr[k]; re[k] = nr;
    }
  }

  int i = atkEnd;
  if (i + 4 <= iEnd) {
    v128_t vr[3], vm[3], vdr4[3], vdi4[3];
    for (int k = 0; k < 3; k++) {
      double r = re[k], m = im[k], r1 = dr[k], i1k = di[k];
      float rv[4], mv[4];
      for (int lane = 0; lane < 4; lane++) {
        rv[lane] = (float)r; mv[lane] = (float)m;
        double nr = r * r1 - m * i1k; m = r * i1k + m * r1; r = nr;
      }
      double r2 = r1 * r1 - i1k * i1k, i2 = 2.0 * r1 * i1k;
      double r4 = r2 * r2 - i2 * i2, i4 = 2.0 * r2 * i2;
      vr[k] = wasm_f32x4_make(rv[0], rv[1], rv[2], rv[3]);
      vm[k] = wasm_f32x4_make(mv[0], mv[1], mv[2], mv[3]);
      vdr4[k] = wasm_f32x4_splat((float)r4);
      vdi4[k] = wasm_f32x4_splat((float)i4);
    }
    const v128_t vgL = wasm_f32x4_splat(gL), vgR = wasm_f32x4_splat(gR);
    v128_t r0 = vr[0], m0 = vm[0], dr0 = vdr4[0], di0 = vdi4[0];
    v128_t r1 = vr[1], m1 = vm[1], dr1 = vdr4[1], di1 = vdi4[1];
    v128_t r2 = vr[2], m2 = vm[2], dr2 = vdr4[2], di2 = vdi4[2];
    for (; i + 4 <= iEnd; i += 4) {
      v128_t vsum = wasm_f32x4_add(wasm_f32x4_add(m0, m1), m2);
      int idx = s0 + i;
      wasm_v128_store(outL + idx, wasm_f32x4_add(wasm_v128_load(outL + idx), wasm_f32x4_mul(vsum, vgL)));
      wasm_v128_store(outR + idx, wasm_f32x4_add(wasm_v128_load(outR + idx), wasm_f32x4_mul(vsum, vgR)));
      v128_t nr;
      nr = wasm_f32x4_sub(wasm_f32x4_mul(r0, dr0), wasm_f32x4_mul(m0, di0)); m0 = wasm_f32x4_add(wasm_f32x4_mul(r0, di0), wasm_f32x4_mul(m0, dr0)); r0 = nr;
      nr = wasm_f32x4_sub(wasm_f32x4_mul(r1, dr1), wasm_f32x4_mul(m1, di1)); m1 = wasm_f32x4_add(wasm_f32x4_mul(r1, di1), wasm_f32x4_mul(m1, dr1)); r1 = nr;
      nr = wasm_f32x4_sub(wasm_f32x4_mul(r2, dr2), wasm_f32x4_mul(m2, di2)); m2 = wasm_f32x4_add(wasm_f32x4_mul(r2, di2), wasm_f32x4_mul(m2, dr2)); r2 = nr;
    }
    if (i < iEnd) {
      re[0] = wasm_f32x4_extract_lane(r0, 0); im[0] = wasm_f32x4_extract_lane(m0, 0);
      re[1] = wasm_f32x4_extract_lane(r1, 0); im[1] = wasm_f32x4_extract_lane(m1, 0);
      re[2] = wasm_f32x4_extract_lane(r2, 0); im[2] = wasm_f32x4_extract_lane(m2, 0);
    }
  }
  for (; i < iEnd; i++) {
    float shimmer = (float)(im[0] + im[1] + im[2]);
    outL[s0 + i] += shimmer * gL; outR[s0 + i] += shimmer * gR;
    for (int k = 0; k < 3; k++) {
      double nr = re[k] * dr[k] - im[k] * di[k]; im[k] = re[k] * di[k] + im[k] * dr[k]; re[k] = nr;
    }
  }
}

AUDIO_EXPORT("trait_fbm_erosion_f32")
void trait_fbm_erosion_f32(
  float *coreL, float *coreR, int a0, int a1,
  double thresh, double invThresh, double rateOverSr, double seedOff
) {
  if (a0 < 0 || a1 <= a0) return;
  int bStart = a0 & ~15;
  double g0 = 1.0, g1 = 1.0;
  if (bStart > 0) {
    double prevNoise = fbm1_d((double)bStart * rateOverSr + seedOff);
    g1 = prevNoise < thresh ? (0.18 + 0.37 * (prevNoise * invThresh)) : 1.12;
  }
  int i = bStart;
  while (i < a1) {
    int blkEnd = i + 16 < a1 ? i + 16 : a1;
    g0 = g1;
    double noise = fbm1_d((double)(i + 16) * rateOverSr + seedOff);
    g1 = noise < thresh ? (0.18 + 0.37 * (noise * invThresh)) : 1.12;
    float dg = (float)((g1 - g0) * 0.0625);
    float gate = (float)g0;
    if (i < a0) {
      int skip = (a0 < blkEnd ? a0 : blkEnd) - i;
      gate += dg * (float)skip; i += skip;
    }
    v128_t vdg4 = wasm_f32x4_splat(dg * 4.0f);
    v128_t vg = wasm_f32x4_make(gate, gate + dg, gate + dg * 2.0f, gate + dg * 3.0f);
    for (; i + 4 <= blkEnd; i += 4) {
      wasm_v128_store(coreL + i, wasm_f32x4_mul(wasm_v128_load(coreL + i), vg));
      wasm_v128_store(coreR + i, wasm_f32x4_mul(wasm_v128_load(coreR + i), vg));
      vg = wasm_f32x4_add(vg, vdg4); gate += dg * 4.0f;
    }
    for (; i < blkEnd; i++) { coreL[i] *= gate; coreR[i] *= gate; gate += dg; }
  }
}

AUDIO_EXPORT("trait_light_bend_f32")
void trait_light_bend_f32(
  const float *midL, const float *midR, float *outL, float *outR,
  int a0, int a1, double midDelayD, double halfSpanD, double wStep
) {
  if (a0 < 0 || a1 <= a0) return;
  double sDd, cDd, sd, cd;
  w_sincos(wStep, &sDd, &cDd); w_sincos(wStep * (double)a0, &sd, &cd);
  float sD = (float)sDd, cD = (float)cDd, s = (float)sd, c = (float)cd;
  float midDelay = (float)midDelayD, halfSpan = (float)halfSpanD;
  float maxIdx = (float)(a1 - 1);
  for (int i = a0; i < a1; i++) {
    float fi = (float)i;
    float iL = fi - (midDelay + halfSpan * s);
    float iR = fi - (midDelay + halfSpan * c);
    if (iL >= 1.0f && iL < maxIdx) {
      int k = (int)iL; float f = iL - (float)k;
      outL[i] = (midL[k] + (midL[k + 1] - midL[k]) * f) * 0.65f - midL[i] * 0.35f;
    } else {
      outL[i] = 0.0f;
    }
    if (iR >= 1.0f && iR < maxIdx) {
      int k = (int)iR; float f = iR - (float)k;
      outR[i] = (midR[k] + (midR[k + 1] - midR[k]) * f) * 0.65f - midR[i] * 0.35f;
    } else {
      outR[i] = 0.0f;
    }
    float nc = c * cD - s * sD; s = s * cD + c * sD; c = nc;
  }
}

AUDIO_EXPORT("trait_power_outline_f32")
void trait_power_outline_f32(
  const float *midL, const float *midR, float *outL, float *outR,
  int n, const float *envData, int envLen, int hop,
  double driveD, double subGainD, double pulse35D
) {
  if (n <= 0 || (envLen > 0 && hop <= 0)) return;
  const float drive = (float)driveD, subGain = (float)subGainD, pulse35 = (float)pulse35D;
  int i = 0;
  if (envLen > 0) {
    float invHop = 1.0f / (float)hop;
    for (int f = 0; i < n; f++) {
      int s1 = (f + 1) * hop < n ? (f + 1) * hop : n;
      float e0 = f < envLen ? envData[f] : envData[envLen - 1];
      float e1 = (f + 1 < envLen) ? envData[f + 1] : e0;
      float boost = 1.0f + pulse35 * e0;
      float dBoost = (pulse35 * (e1 - e0)) * invHop;
      for (; i < s1; i++) {
        int subIdx = i >> 1;
        outL[i] = tanh_lut_f((midL[i] * drive + midL[subIdx] * subGain) * boost) * 0.65f;
        outR[i] = tanh_lut_f((midR[i] * drive + midR[subIdx] * subGain) * boost) * 0.65f;
        boost += dBoost;
      }
    }
  } else {
    for (; i < n; i++) {
      int subIdx = i >> 1;
      outL[i] = tanh_lut_f(midL[i] * drive + midL[subIdx] * subGain) * 0.65f;
      outR[i] = tanh_lut_f(midR[i] * drive + midR[subIdx] * subGain) * 0.65f;
    }
  }
}

AUDIO_EXPORT("trait_chromatic_split_f32")
void trait_chromatic_split_f32(
  const float *coreL, const float *coreR, float *outL, float *outR,
  int n, int delaySamps, double upRateD, double dnRateD, double mixD
) {
  if (n < 2) return;
  float mix = (float)mixD, oneMinusMix = (float)(1.0 - mixD);
  float maxPos = (float)(n - 2);
  float upRate = (float)upRateD, dnRate = (float)dnRateD;
  for (int i = 0; i < n; i++) {
    float pL = (float)i * upRate; if (pL < 0.0f) pL = 0.0f; else if (pL > maxPos) pL = maxPos;
    int kL = (int)pL; float fL = pL - (float)kL;
    outL[i] = coreL[i] * oneMinusMix + (coreL[kL] + (coreL[kL + 1] - coreL[kL]) * fL) * mix;

    if (i >= delaySamps) {
      float pR = (float)(i - delaySamps) * dnRate; if (pR < 0.0f) pR = 0.0f; else if (pR > maxPos) pR = maxPos;
      int kR = (int)pR; float fR = pR - (float)kR;
      outR[i] = coreR[i] * oneMinusMix + (coreR[kR] + (coreR[kR + 1] - coreR[kR]) * fR) * mix;
    } else {
      outR[i] = coreR[i] * oneMinusMix;
    }
  }
}

/* =========================================================================
 * 10. SIMD128 Vector Mix Helpers & Interleaved Stereo PCM16 Encoder
 * ========================================================================= */

AUDIO_EXPORT("vec_add_scaled_stereo_f32")
void vec_add_scaled_stereo_f32(
  float *dstL, float *dstR, const float *srcL, const float *srcR,
  int s0, int s1, float g
) {
  if (s0 < 0 || s1 <= s0) return;
  v128_t vg = wasm_f32x4_splat(g);
  int i = s0;
  for (; i + 4 <= s1; i += 4) {
    wasm_v128_store(dstL + i, wasm_f32x4_add(wasm_v128_load(dstL + i), wasm_f32x4_mul(wasm_v128_load(srcL + i), vg)));
    wasm_v128_store(dstR + i, wasm_f32x4_add(wasm_v128_load(dstR + i), wasm_f32x4_mul(wasm_v128_load(srcR + i), vg)));
  }
  for (; i < s1; i++) { dstL[i] += srcL[i] * g; dstR[i] += srcR[i] * g; }
}

AUDIO_EXPORT("vec_mix2_stereo_f32")
void vec_mix2_stereo_f32(
  float *dstL, float *dstR,
  const float *aL, const float *aR,
  const float *bL, const float *bR,
  int s0, int s1, float wa, float wb
) {
  if (s0 < 0 || s1 <= s0) return;
  v128_t vwa = wasm_f32x4_splat(wa), vwb = wasm_f32x4_splat(wb);
  int i = s0;
  for (; i + 4 <= s1; i += 4) {
    wasm_v128_store(dstL + i, wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(aL + i), vwa), wasm_f32x4_mul(wasm_v128_load(bL + i), vwb)));
    wasm_v128_store(dstR + i, wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(aR + i), vwa), wasm_f32x4_mul(wasm_v128_load(bR + i), vwb)));
  }
  for (; i < s1; i++) { dstL[i] = aL[i] * wa + bL[i] * wb; dstR[i] = aR[i] * wa + bR[i] * wb; }
}

AUDIO_EXPORT("encode_pcm16_stereo_f32")
void encode_pcm16_stereo_f32(const float *L, const float *R, int16_t *out, int n) {
  if (n <= 0) return;
  const v128_t vZero = wasm_f32x4_splat(0.0f);
  const v128_t vNeg1 = wasm_f32x4_splat(-1.0f);
  const v128_t vPos1 = wasm_f32x4_splat(1.0f);
  const v128_t v32768 = wasm_f32x4_splat(32768.0f);
  const v128_t v32767 = wasm_f32x4_splat(32767.0f);
  const v128_t vHalf = wasm_f32x4_splat(0.5f);

  int i = 0;
  for (; i + 4 <= n; i += 4) {
    v128_t sL = wasm_v128_load(L + i), sR = wasm_v128_load(R + i);
    sL = wasm_v128_and(sL, wasm_f32x4_eq(sL, sL));
    sR = wasm_v128_and(sR, wasm_f32x4_eq(sR, sR));
    sL = wasm_f32x4_pmax(vNeg1, wasm_f32x4_pmin(vPos1, sL));
    sR = wasm_f32x4_pmax(vNeg1, wasm_f32x4_pmin(vPos1, sR));

    v128_t scL = wasm_v128_bitselect(v32768, v32767, wasm_f32x4_lt(sL, vZero));
    v128_t scR = wasm_v128_bitselect(v32768, v32767, wasm_f32x4_lt(sR, vZero));
    v128_t rL = wasm_f32x4_floor(wasm_f32x4_add(wasm_f32x4_mul(sL, scL), vHalf));
    v128_t rR = wasm_f32x4_floor(wasm_f32x4_add(wasm_f32x4_mul(sR, scR), vHalf));

    v128_t iL = wasm_i32x4_trunc_sat_f32x4(rL);
    v128_t iR = wasm_i32x4_trunc_sat_f32x4(rR);
    v128_t packed = wasm_i16x8_narrow_i32x4(iL, iR);
    v128_t interleaved = wasm_i16x8_shuffle(packed, packed, 0, 4, 1, 5, 2, 6, 3, 7);
    wasm_v128_store(out + (i << 1), interleaved);
  }
  for (; i < n; i++) {
    float sL = L[i];
    if (!(sL >= -1.0f)) sL = (sL < -1.0f) ? -1.0f : 0.0f; else if (sL > 1.0f) sL = 1.0f;
    float sR = R[i];
    if (!(sR >= -1.0f)) sR = (sR < -1.0f) ? -1.0f : 0.0f; else if (sR > 1.0f) sR = 1.0f;
    double vL = (double)sL * (sL < 0.0f ? 32768.0 : 32767.0);
    double vR = (double)sR * (sR < 0.0f ? 32768.0 : 32767.0);
    out[i << 1] = (int16_t)w_floor(vL + 0.5);
    out[(i << 1) + 1] = (int16_t)w_floor(vR + 0.5);
  }
}
