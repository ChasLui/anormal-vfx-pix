/**
 * NetEase Minecraft Bedrock GLSL Shader Generator (ES100 / ES300 __multiversion__).
 * Produces:
 *   1. Shared ES100/ES300 helper header (`<ns>_vfx_common.h`)
 *   2. Parametric 3D mesh entity vertex + fragment shaders (`<ns>_<slug>.vertex/.fragment`)
 *      - WORLD column-inverse projection (`vfxToLocal` + `WORLDVIEWPROJ`, K-12)
 *      - Explicit 4-slot EXTRA_ACTOR_UNIFORM protocol with VFX_TAG = 7.0 visibility gate (R16)
 *      - All 6 shader modes: mc_energy_mesh, mc_ink_gold (dual pass via VFX_PASS_INK),
 *        mc_plasma_volumetric, mc_hex_shield, mc_magic_sigil, mc_pixel_relief
 *      - Framebuffer alpha bloom handoff in [0.05..0.5] (K-85)
 *   3. 5-Pass depth-aware Post-Process chain:
 *      - Pass 0: pp_main (depth reconstruction, K-99 first-person exemption, K-122 ground normal clamp,
 *        K-03 anti-yellowing, K-123 high-threshold outline, spatial darken, 3D warp, peak impact, K-88 alpha coverage)
 *      - Pass 1: pp_extract (0.25x 2x2 brightest-weighted 0.75 tap + hue-preserving cap, K-01/K-23/K-153)
 *      - Pass 2/3: pp_blur_h / pp_blur_v (0.25x 9-tap separable bilinear Gaussian using EXTRA_VECTOR4.zw)
 *      - Pass 4: pp_compose (1.0x TEXTURE_3 original + TEXTURE_0 bloom soft-shoulder synthesis, K-47)
 */

// @section sanitize_glsl_ident | 清洗 GLSL 命名空间与标识防止注入
function sanitizeGlslIdent(raw, fallback = "vfx") {
  const s = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return s || fallback;
}

// @section safe_num_f | 提取有限数值参数并在异常时回退默认
function safeNumF(v, fallback) {
  return Number.isFinite(v) ? v : fallback;
}

// @section fmt_f | 格式化有限浮点数为 GLSL 浮点字面量
function fmtF(n) {
  const v = Number.isFinite(n) ? n : 0;
  const s = (+v.toFixed(5)).toString();
  return s.includes(".") ? s : `${s}.0`;
}

// @section fmt_vec3 | 格式化三通道数组为 GLSL vec3 字面量
function fmtVec3(rgb) {
  const c = Array.isArray(rgb) ? rgb : [1, 1, 1];
  return `vec3(${fmtF(c[0])}, ${fmtF(c[1])}, ${fmtF(c[2])})`;
}

export const SHADER_MODE_IDS = {
  mc_energy_mesh: 0,
  mc_ink_gold: 1,
  mc_plasma_volumetric: 2,
  mc_hex_shield: 3,
  mc_magic_sigil: 4,
  mc_pixel_relief: 5
};

export const MESH_MODE_IDS = {
  ribbon3d: 0,
  cylinder: 1,
  sphere: 2,
  dome: 3,
  ground_ring: 4,
  relief3d: 5,
  beam3d: 6,
  projectile3d: 7,
  orbit3d: 8,
  burst3d: 9,
  cone60: 10,
  rupture: 11,
  wave_crest: 12
};

// @section generate_common_header | 生成 ES100/ES300 共享 GLSL 头文件
export function generateCommonHeader(ns) {
  const safeNs = sanitizeGlslIdent(ns, "pixvfx");
  return `// __multiversion__
// Shared ES100 / ES300 compatibility & procedural math helpers for ${safeNs} 3D VFX.
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

#if __VERSION__ >= 300
  #define VFX_TEX2D(s, u) texture(s, u)
#else
  #define VFX_TEX2D(s, u) texture2D(s, u)
#endif

const float VFX_PI = 3.14159265;
const float VFX_TAU = 6.28318530;
const float VFX_TAG = 7.0;

float vfxSafePow(float baseVal, float expVal) {
  return pow(max(baseVal, 0.0001), expVal);
}

vec3 vfxSafeNorm3(vec3 v) {
  return v / max(length(v), 0.0001);
}

float vfxHash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec2 vfxHash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}

float vfxNoise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = vfxHash12(i);
  float b = vfxHash12(i + vec2(1.0, 0.0));
  float c = vfxHash12(i + vec2(0.0, 1.0));
  float d = vfxHash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float vfxFbm2(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 3; i++) {
    v += a * vfxNoise2(p);
    p = rot * p * 2.03 + vec2(17.1, 31.7);
    a *= 0.5;
  }
  return v;
}

// Procedural 2D regular hex grid distance (edge distance in x, cell id in yz)
vec3 vfxHexGrid(vec2 p) {
  vec2 r = vec2(1.0, 1.7320508);
  vec2 h = r * 0.5;
  vec2 a = mod(p, r) - h;
  vec2 b = mod(p - h, r) - h;
  vec2 gv = dot(a, a) < dot(b, b) ? a : b;
  float edge = 0.5 - max(abs(gv.x), dot(abs(gv), normalize(r)));
  vec2 id = p - gv;
  return vec3(edge, id.x, id.y);
}

// Encode bloom marker into framebuffer alpha [0.05..0.5] (K-85)
float vfxEncodeBloomMarker(float glow) {
  return 0.5 - 0.45 * clamp(glow, 0.0, 1.0);
}

// Decode bloom marker from framebuffer alpha [0.05..0.5]
float vfxDecodeBloomMarker(float a) {
  float inBand = step(0.03, a) * step(a, 0.52);
  float raw = clamp((0.5 - a) / 0.45, 0.0, 1.0);
  return raw * inBand;
}

// Hue-preserving safe-add + asymptotic Reinhard soft-shoulder composition (K-01 / K-47)
vec3 vfxSoftShoulderAdd(vec3 baseCol, vec3 bloomCol, float shoulder) {
  float bloomPeak = max(bloomCol.r, max(bloomCol.g, bloomCol.b));
  if (bloomPeak <= 0.0001) return clamp(baseCol, 0.0, 1.0);
  vec3 hdr = baseCol + bloomCol * (vec3(1.0) - baseCol * 0.58);
  float mx = max(hdr.r, max(hdr.g, hdr.b));
  float sh = clamp(shoulder, 0.35, 0.92);
  vec3 mapped = hdr;
  if (mx > sh) {
    float over = mx - sh;
    float comp = sh + (1.0 - sh) * (over / (over + (1.0 - sh) * 1.45));
    mapped = hdr * (comp / mx);
    float coreWhiten = smoothstep(1.45, 2.8, mx) * 0.18;
    mapped = mix(mapped, vec3(comp), coreWhiten);
  }
  return clamp(mapped, 0.0, 1.0);
}
`;
}

// @section build_palette_ramp_glsl | 生成七阶色板线性插值 GLSL 函数
function buildPaletteRampGlsl(palette) {
  const rgb = palette?.rgb || [];
  const c = [];
  for (let i = 0; i < 7; i++) c.push(fmtVec3(rgb[i] || [1, 1, 1]));
  return `vec3 vfxPaletteRamp(float t) {
  float x = clamp(t, 0.0, 1.0) * 6.0;
  vec3 c0 = ${c[0]};
  vec3 c1 = ${c[1]};
  vec3 c2 = ${c[2]};
  vec3 c3 = ${c[3]};
  vec3 c4 = ${c[4]};
  vec3 c5 = ${c[5]};
  vec3 c6 = ${c[6]};
  if (x < 1.0) return mix(c0, c1, x);
  if (x < 2.0) return mix(c1, c2, x - 1.0);
  if (x < 3.0) return mix(c2, c3, x - 2.0);
  if (x < 4.0) return mix(c3, c4, x - 3.0);
  if (x < 5.0) return mix(c4, c5, x - 4.0);
  return mix(c5, c6, x - 5.0);
}`;
}

// @section build_scene_palette_ramp_glsl | 按场景图层生成单层或分层色板插值 GLSL 代码
function buildScenePaletteRampGlsl(scene) {
  const layers = Array.isArray(scene?.layers) ? scene.layers : [];
  if (layers.length <= 1) return buildPaletteRampGlsl(scene?.palette);
  const baseCode = buildPaletteRampGlsl(layers[0]?.palette || scene?.palette);
  const extraBranches = [];
  const limit = Math.min(layers.length, 16);
  for (let i = 1; i < limit; i++) {
    const code = buildPaletteRampGlsl(layers[i]?.palette || scene?.palette);
    if (code !== baseCode) {
      extraBranches.push({ idx: i, code });
    }
  }
  if (extraBranches.length === 0) return baseCode;
  const parts = extraBranches.map((b, bi) =>
    `${bi === 0 ? "#ifdef" : "#elif defined("} VFX_LAYER_${b.idx}${bi === 0 ? "" : ")"}\n${b.code}`
  );
  return `${parts.join("\n")}\n#else\n${baseCode}\n#endif`;
}

// @section build_layer_vertex_consts_glsl | 生成单层或分层顶点几何参数常量块
function buildLayerVertexConstsGlsl(scene) {
  const layers = Array.isArray(scene?.layers) ? scene.layers : [];
  const frameCount = Math.max(1, Number.isFinite(scene?.frameCount) ? Math.round(scene.frameCount) : 20);
  const primary = layers[0];
  const baseScale = Math.max(0.25, safeNumF(primary?.mcShader?.params?.scaleBlocks, 3.2));

  const formatLayerBlock = (layer, idx) => {
    const params = layer?.mcShader?.params || {};
    const tiltPitchRad = (safeNumF(params.tiltPitch, 0) * Math.PI) / 180;
    const tiltRollRad = (safeNumF(params.tiltRoll, 0) * Math.PI) / 180;
    const elevation = safeNumF(params.elevation, 1.0);
    const curvature = safeNumF(params.curvature, 0.55);
    const extrudeDepth = safeNumF(params.extrudeDepth, 0.18);
    const layerScale = Math.max(0.25, safeNumF(params.scaleBlocks, baseScale));
    const scaleMul = idx === 0 ? 1.0 : Math.max(0.1, Math.min(8.0, layerScale / baseScale));
    const meshOverride = idx === 0 ? -1.0 : (MESH_MODE_IDS[layer?.meshMode] ?? 0);
    const fStart = Math.max(0, safeNumF(layer?.frameStart, 0));
    const fEnd = Math.max(fStart, safeNumF(layer?.frameEnd, frameCount - 1));
    const useWindow = idx > 0 && !layer?.seamlessLoop && (fStart > 0 || fEnd < frameCount - 1);
    const startNorm = Math.max(0, Math.min(1, fStart / frameCount));
    const endNorm = Math.max(startNorm, Math.min(1, (fEnd + 1) / frameCount));
    return [
      `const float VFX_TILT_CP = ${fmtF(Math.cos(tiltPitchRad))};`,
      `const float VFX_TILT_SP = ${fmtF(Math.sin(tiltPitchRad))};`,
      `const float VFX_TILT_CR = ${fmtF(Math.cos(tiltRollRad))};`,
      `const float VFX_TILT_SR = ${fmtF(Math.sin(tiltRollRad))};`,
      `const float VFX_ELEVATION = ${fmtF(elevation)};`,
      `const float VFX_CURVATURE = ${fmtF(curvature)};`,
      `const float VFX_EXTRUDE = ${fmtF(extrudeDepth)};`,
      `const float VFX_SCALE_MUL = ${fmtF(scaleMul)};`,
      `const float VFX_LAYER_MESH_MODE = ${fmtF(meshOverride)};`,
      `const float VFX_USE_WINDOW = ${useWindow ? "1.0" : "0.0"};`,
      `const float VFX_WIN_START = ${fmtF(startNorm)};`,
      `const float VFX_WIN_END = ${fmtF(endNorm)};`
    ].join("\n");
  };

  if (layers.length <= 1) return formatLayerBlock(primary, 0);
  const limit = Math.min(layers.length, 16);
  const blocks = [];
  for (let i = 1; i < limit; i++) {
    const dir = i === 1 ? `#ifdef VFX_LAYER_${i}` : `#elif defined(VFX_LAYER_${i})`;
    blocks.push(`${dir}\n${formatLayerBlock(layers[i], i)}`);
  }
  blocks.push(`#else\n${formatLayerBlock(primary, 0)}\n#endif`);
  return blocks.join("\n");
}

// @section build_layer_fragment_consts_glsl | 生成单层或分层片元材质参数常量块
function buildLayerFragmentConstsGlsl(scene) {
  const layers = Array.isArray(scene?.layers) ? scene.layers : [];
  const primary = layers[0];
  const baseGlow = Math.max(0.05, safeNumF(primary?.mcShader?.params?.glowWeight, 0.85));

  const formatLayerBlock = (layer, idx) => {
    const params = layer?.mcShader?.params || {};
    const fresnelPower = safeNumF(params.fresnelPower, 2.2);
    const noiseSpeed = safeNumF(params.noiseSpeed, 1.4);
    const flowStrength = safeNumF(params.flowStrength, 0.35);
    const dissolveSharp = safeNumF(params.dissolveSharp, 0.65);
    const layerGlow = Math.max(0.0, safeNumF(params.glowWeight, baseGlow));
    const glowMul = idx === 0 ? 1.0 : Math.max(0.0, Math.min(4.0, layerGlow / baseGlow));
    const shaderOverride = idx === 0 ? -1.0 : (SHADER_MODE_IDS[layer?.mcShader?.shaderKind] ?? 0);
    return [
      `const float VFX_FRESNEL_POW = ${fmtF(fresnelPower)};`,
      `const float VFX_NOISE_SPEED = ${fmtF(noiseSpeed)};`,
      `const float VFX_FLOW_STR = ${fmtF(flowStrength)};`,
      `const float VFX_DISSOLVE_SHARP = ${fmtF(dissolveSharp)};`,
      `const float VFX_GLOW_MUL = ${fmtF(glowMul)};`,
      `const float VFX_LAYER_SHADER_MODE = ${fmtF(shaderOverride)};`
    ].join("\n");
  };

  if (layers.length <= 1) return formatLayerBlock(primary, 0);
  const limit = Math.min(layers.length, 16);
  const blocks = [];
  for (let i = 1; i < limit; i++) {
    const dir = i === 1 ? `#ifdef VFX_LAYER_${i}` : `#elif defined(VFX_LAYER_${i})`;
    blocks.push(`${dir}\n${formatLayerBlock(layers[i], i)}`);
  }
  blocks.push(`#else\n${formatLayerBlock(primary, 0)}\n#endif`);
  return blocks.join("\n");
}

// @section generate_entity_vertex | 生成实体参数化 3D 顶点着色器
export function generateEntityVertex(ns, slug, scene = {}) {
  const safeNs = sanitizeGlslIdent(ns, "pixvfx");
  const safeSlug = sanitizeGlslIdent(slug, "effect");
  const layerConsts = buildLayerVertexConstsGlsl(scene);

  return `// __multiversion__
// Parametric 3D Curved Voxel-Extruded Pixel-Art Vertex Shader for ${safeNs}:${safeSlug}
// Uses WORLD column-inverse projection + WORLDVIEWPROJ (K-12) and VFX_TAG=7.0 gate (R16).
#include "vertexVersionSimple.h"
#include "uniformWorldConstants.h"
#include "uniformEntityConstants.h"
#include "uniformPerFrameConstants.h"
#include "${safeNs}_vfx_common.h"

uniform vec4 EXTRA_ACTOR_UNIFORM1; // (ageNorm, power, scaleBlocks, timeSec)
uniform vec4 EXTRA_ACTOR_UNIFORM2; // (forward.xyz, shaderModeId)
uniform vec4 EXTRA_ACTOR_UNIFORM3; // (right.xyz, glowWeight)
uniform vec4 EXTRA_ACTOR_UNIFORM4; // (camYawRad, camPitchRad, VFX_TAG=7.0, meshModeId)

attribute vec4 POSITION;
attribute vec2 TEXCOORD_0;

varying vec2 vUv;
varying vec4 vMeta;      // (kind, zfOrEdge, ageNorm, slotNorm)
varying vec3 vWorldNorm;
varying vec3 vViewDir;

${layerConsts}

// Convert world-space delta to actor-local coordinates via WORLD columns (K-12)
vec3 vfxToLocal(vec3 worldDelta) {
  vec3 colX = WORLD[0].xyz;
  vec3 colY = WORLD[1].xyz;
  vec3 colZ = WORLD[2].xyz;
  float lx = dot(worldDelta, colX) / max(dot(colX, colX), 0.0001);
  float ly = dot(worldDelta, colY) / max(dot(colY, colY), 0.0001);
  float lz = dot(worldDelta, colZ) / max(dot(colZ, colZ), 0.0001);
  return vec3(lx, ly, lz);
}

vec3 vfxApplyTilt(vec3 p) {
  float cp = VFX_TILT_CP;
  float sp = VFX_TILT_SP;
  float cr = VFX_TILT_CR;
  float sr = VFX_TILT_SR;
  vec3 a = vec3(p.x, p.y * cp - p.z * sp, p.y * sp + p.z * cp);
  return vec3(a.x * cr - a.y * sr, a.x * sr + a.y * cr, a.z);
}

void main() {
  // Visibility gate: default uninitialized EXTRA_ACTOR_UNIFORM slots are (1,1,1,1) (R16)
  float tagDelta = abs(EXTRA_ACTOR_UNIFORM4.z - VFX_TAG);
  float power = EXTRA_ACTOR_UNIFORM1.y;
  float age = clamp(EXTRA_ACTOR_UNIFORM1.x, 0.0, 1.0);
  if (tagDelta >= 0.5 || power <= 0.001 || (VFX_USE_WINDOW > 0.5 && (age < VFX_WIN_START || age > VFX_WIN_END))) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vUv = vec2(0.0);
    vMeta = vec4(0.0);
    vWorldNorm = vec3(0.0, 1.0, 0.0);
    vViewDir = vec3(0.0, 0.0, 1.0);
    return;
  }

  float scale = max(EXTRA_ACTOR_UNIFORM1.z, 0.25) * VFX_SCALE_MUL;
  float meshMode = VFX_LAYER_MESH_MODE >= -0.5 ? VFX_LAYER_MESH_MODE : floor(EXTRA_ACTOR_UNIFORM4.w + 0.5);

  vec3 fwd = vfxSafeNorm3(EXTRA_ACTOR_UNIFORM2.xyz + vec3(0.0, 0.0, 0.0001));
  vec3 rgt = vfxSafeNorm3(EXTRA_ACTOR_UNIFORM3.xyz + vec3(0.0001, 0.0, 0.0));
  vec3 upAxis = vfxSafeNorm3(cross(fwd, rgt));

  float camYaw = EXTRA_ACTOR_UNIFORM4.x;
  float camPitch = EXTRA_ACTOR_UNIFORM4.y;
  vec3 camFwd = vfxSafeNorm3(vec3(cos(camPitch) * sin(camYaw), sin(camPitch), cos(camPitch) * cos(camYaw)));
  vec3 camRight = vfxSafeNorm3(cross(vec3(0.0, 1.0, 0.0), camFwd) + vec3(0.0001, 0.0, 0.0));
  vec3 camUp = vfxSafeNorm3(cross(camFwd, camRight));

  float kind = floor(TEXCOORD_0.x * 64.0);
  float s = clamp(POSITION.x / 16.0, 0.0, 1.0);
  float w = clamp(POSITION.z / 16.0, 0.0, 1.0);
  float slot = POSITION.y;

  vec3 localDelta = vec3(0.0);
  vec3 localNorm = vec3(0.0, 1.0, 0.0);
  vec2 outUv = vec2(s, w);
  float edgeVal = 0.0;

  if (kind < 0.5) {
    // Kind 0: 16x16 x 5-slice curved 3D pixel-art voxel volume
    float zf = clamp(slot / 4.0, 0.0, 1.0) * 2.0 - 1.0;
    float halfSz = scale * 0.56;
    float curv = VFX_CURVATURE;
    float thick = scale * VFX_EXTRUDE;
    float sliceOff = zf * thick * 0.5;
    float nx = s * 2.0 - 1.0;
    float ny = 1.0 - 2.0 * w; // w=0 top (+Y), w=1 bottom (-Y)
    edgeVal = zf;

    if (abs(meshMode - 1.0) < 0.5) {
      // cylinder: 3 crossed volumetric planes (0/60/120 deg) around vertical Y axis
      float pAng = (slot < 1.5) ? 0.0 : ((slot < 2.5 || slot > 3.5) ? 1.0471976 : 2.0943951);
      float offN = (slot < 0.5) ? (-thick * 0.22) : ((slot < 1.5 || slot > 3.5) ? (thick * 0.22) : 0.0);
      float ca = cos(pAng);
      float sa = sin(pAng);
      localDelta = vec3(nx * halfSz * ca - offN * sa, ny * halfSz, nx * halfSz * sa + offN * ca);
      localNorm = vfxSafeNorm3(vec3(-sa, 0.0, ca));
      edgeVal = (slot < 0.5) ? -0.6 : 0.95;
    } else if (abs(meshMode - 6.0) < 0.5) {
      // beam3d: 3 crossed volumetric planes (0/60/120 deg) around beam X axis (matches mesh-builder.js)
      float pAng = (slot < 1.5) ? 0.0 : ((slot < 2.5 || slot > 3.5) ? 1.0471976 : 2.0943951);
      float offN = (slot < 0.5) ? (-thick * 0.22) : ((slot < 1.5 || slot > 3.5) ? (thick * 0.22) : 0.0);
      float ca = cos(pAng);
      float sa = sin(pAng);
      localDelta = vec3(nx * halfSz, ny * halfSz * ca - offN * sa, ny * halfSz * sa + offN * ca);
      localNorm = vfxSafeNorm3(vec3(0.0, -sa, ca));
      edgeVal = (slot < 0.5) ? -0.6 : 0.95;
    } else if (abs(meshMode - 7.0) < 0.5) {
      // projectile3d: 3 crossed volumetric planes (0/60/120 deg) along travel axis with subtle taper & arc lift
      float pAng = (slot < 1.5) ? 0.0 : ((slot < 2.5 || slot > 3.5) ? 1.0471976 : 2.0943951);
      float offN = (slot < 0.5) ? (-thick * 0.22) : ((slot < 1.5 || slot > 3.5) ? (thick * 0.22) : 0.0);
      float ca = cos(pAng);
      float sa = sin(pAng);
      float taper = 0.85 + 0.15 * s;
      float arcLift = (1.0 - nx * nx) * scale * 0.05 * curv;
      localDelta = vec3(nx * halfSz, (ny * halfSz * taper) * ca - offN * sa + arcLift, (ny * halfSz * taper) * sa + offN * ca);
      localNorm = vfxSafeNorm3(vec3(0.0, -sa, ca));
      edgeVal = (slot < 0.5) ? -0.6 : 0.95;
    } else if (abs(meshMode - 4.0) < 0.5 || abs(meshMode - 3.0) < 0.5) {
      float r2 = clamp(nx * nx + ny * ny, 0.0, 1.0);
      float domeLift = (1.0 - r2) * scale * (abs(meshMode - 3.0) < 0.5 ? 0.38 : 0.12) * curv;
      localDelta = vec3(nx * halfSz, 0.06 + domeLift + sliceOff, -ny * halfSz);
      localNorm = vfxSafeNorm3(vec3(nx * 0.35 * curv, 1.0, -ny * 0.35 * curv));
    } else if (abs(meshMode - 2.0) < 0.5 || abs(meshMode - 8.0) < 0.5) {
      float ang = nx * 1.55 * max(0.28, curv);
      float rad = halfSz * 0.90 + sliceOff;
      localDelta = vec3(sin(ang) * rad, ny * halfSz, cos(ang) * rad - halfSz * 0.32);
      localNorm = vfxSafeNorm3(vec3(sin(ang), ny * 0.25, cos(ang)));
    } else if (abs(meshMode - 10.0) < 0.5) {
      // cone60: 60-degree frontal shock cone
      float az = nx * 0.523599 * max(0.45, curv);
      float dist = (0.18 + (1.0 - w) * 0.96) * scale * 0.65;
      float rCone = dist * 0.58 + sliceOff;
      localDelta = vec3(sin(az) * rCone, ny * halfSz * (0.28 + 0.72 * (1.0 - w)), cos(az) * dist - scale * 0.25);
      localNorm = vfxSafeNorm3(vec3(sin(az), 0.35, cos(az)));
    } else if (abs(meshMode - 11.0) < 0.5) {
      // rupture: fault-line ground fissure + vertical eruption wall
      float jag = sin(nx * 14.0) * scale * 0.045 * curv;
      if (ny < 0.0) {
        localDelta = vec3(nx * halfSz + jag, 0.05 + sliceOff * 0.4, -ny * halfSz * 0.85 + jag);
        localNorm = vec3(0.0, 1.0, 0.0);
      } else {
        localDelta = vec3(nx * halfSz + jag, ny * halfSz * 1.15, sliceOff + jag);
        localNorm = vfxSafeNorm3(vec3(sin(nx * 6.0) * 0.2, 0.25, zf >= 0.0 ? 1.0 : -1.0));
      }
    } else if (abs(meshMode - 12.0) < 0.5) {
      // wave_crest: cresting wave curl
      float crest = max(0.0, ny) * max(0.0, ny);
      float curlZ = crest * scale * 0.48 * curv + cos(nx * 1.1 * curv) * scale * 0.16 * curv + sliceOff;
      float curlY = ny * halfSz - crest * scale * 0.14 * curv;
      localDelta = vec3(nx * halfSz * 1.05, curlY, curlZ);
      localNorm = vfxSafeNorm3(vec3(nx * 0.2, 0.35 + crest * 0.4, 1.0));
    } else if (abs(meshMode - 5.0) < 0.5 || curv <= 0.02) {
      localDelta = vec3(nx * halfSz, ny * halfSz, sliceOff);
      localNorm = vec3(0.0, 0.0, zf >= 0.0 ? 1.0 : -1.0);
    } else {
      float maxAng = 1.28 * curv;
      float ang = nx * maxAng;
      float sinMax = max(0.22, sin(maxAng));
      float px = (sin(ang) / sinMax) * halfSz * 0.98 + sin(ang) * sliceOff * 0.45;
      float pz = (cos(ang) - 0.56) * halfSz * 0.82 * curv + cos(ang) * sliceOff;
      float py = ny * halfSz + (1.0 - nx * nx) * scale * 0.06 * curv;
      localDelta = vec3(px, py, pz);
      localNorm = vfxSafeNorm3(vec3(sin(ang), ny * 0.2, cos(ang)));
    }
  } else {
    // Collapse secondary procedural slots when pixel-art volume is active
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vUv = vec2(0.0);
    vMeta = vec4(kind, 0.0, age, 0.0);
    vWorldNorm = vec3(0.0, 1.0, 0.0);
    vViewDir = -camFwd;
    return;
  }

  localDelta = vfxApplyTilt(localDelta);
  vec3 worldDelta = rgt * localDelta.x + upAxis * (localDelta.y + VFX_ELEVATION) + fwd * localDelta.z;
  vec3 worldNorm = vfxSafeNorm3(rgt * localNorm.x + upAxis * localNorm.y + fwd * localNorm.z);

  vec3 modelPos = vfxToLocal(worldDelta);
  gl_Position = WORLDVIEWPROJ * vec4(modelPos, 1.0);

  vUv = outUv;
  vMeta = vec4(kind, edgeVal, age, slot / 4.0);
  vWorldNorm = worldNorm;
  vViewDir = -camFwd;
}
`;
}

// @section generate_entity_fragment | 生成实体双遍像素体素片元着色器
export function generateEntityFragment(ns, slug, scene = {}) {
  const safeNs = sanitizeGlslIdent(ns, "pixvfx");
  const safeSlug = sanitizeGlslIdent(slug, "effect");
  const frameCount = Math.max(1, Number.isFinite(scene?.frameCount) ? Math.round(scene.frameCount) : 20);
  const paletteRampCode = buildScenePaletteRampGlsl(scene);
  const layerFragConsts = buildLayerFragmentConstsGlsl(scene);

  return `// __multiversion__
// Faithful Dual-Pass 3D Pixel-Art Volume Fragment Shader for ${safeNs}:${safeSlug}
// TEXTURE_0: Crisp Point-filtered horizontal pixel flipbook strip (${frameCount} frames)
// TEXTURE_1: Seamless 3-channel noise PNG (A=255) for energy shimmer & gold veins
// TEXTURE_2: Seamless 2D Curl-Noise Flowmap PNG (A=255) for 2-phase ping-pong UV advection
// Pass 1 (#ifdef VFX_PASS_BODY): Solid opaque pixel-art body + 3D slice bevel shading (NO bloom markers)
// Pass 2 (default): Selective hot-core energy shimmer + burning dissolve rim + K-85 bloom markers
#include "fragmentVersionSimple.h"
#include "uniformPerFrameConstants.h"
#include "${safeNs}_vfx_common.h"

LAYOUT_BINDING(0) uniform sampler2D TEXTURE_0;
LAYOUT_BINDING(1) uniform sampler2D TEXTURE_1;
LAYOUT_BINDING(2) uniform sampler2D TEXTURE_2;

uniform vec4 EXTRA_ACTOR_UNIFORM1; // (ageNorm, power, scaleBlocks, timeSec)
uniform vec4 EXTRA_ACTOR_UNIFORM2; // (forward.xyz, shaderModeId)
uniform vec4 EXTRA_ACTOR_UNIFORM3; // (right.xyz, glowWeight)
uniform vec4 EXTRA_ACTOR_UNIFORM4; // (camYawRad, camPitchRad, VFX_TAG=7.0, meshModeId)

varying vec2 vUv;
varying vec4 vMeta;      // (kind, zf, ageNorm, slotNorm)
varying vec3 vWorldNorm;
varying vec3 vViewDir;

const float VFX_FRAME_COUNT = ${fmtF(frameCount)};
${layerFragConsts}

${paletteRampCode}

void main() {
  float kind = vMeta.x;
  if (kind >= 0.5) discard;

  float zf = vMeta.y;
  float age = clamp(vMeta.z, 0.0, 0.999);
  float power = EXTRA_ACTOR_UNIFORM1.y;
  float tSec = EXTRA_ACTOR_UNIFORM1.w;
  float shaderMode = VFX_LAYER_SHADER_MODE >= -0.5 ? VFX_LAYER_SHADER_MODE : floor(EXTRA_ACTOR_UNIFORM2.w + 0.5);
  float glowWeight = clamp(EXTRA_ACTOR_UNIFORM3.w * VFX_GLOW_MUL, 0.0, 1.0);
  if (power <= 0.001) discard;

  vec3 N = vfxSafeNorm3(vWorldNorm);
  vec3 V = vfxSafeNorm3(vViewDir);
  float ndv = abs(dot(N, V));
  float fresnel = vfxSafePow(1.0 - ndv, VFX_FRESNEL_POW);

  vec2 localUv = vUv;
  if (abs(shaderMode - 2.0) < 0.5) {
    vec2 dc = vUv - vec2(0.5);
    float ang = 0.06 * sin(tSec * 3.0 + length(dc) * 14.0);
    localUv = clamp(vUv + vec2(-dc.y, dc.x) * ang, vec2(0.002), vec2(0.998));
  }

  float fIdx = floor(age * VFX_FRAME_COUNT);
  vec2 frameUv = vec2((fIdx + clamp(localUv.x, 0.002, 0.998)) / VFX_FRAME_COUNT, clamp(localUv.y, 0.002, 0.998));
  vec4 tex = VFX_TEX2D(TEXTURE_0, frameUv);
  if (tex.a < 0.08) discard;

  float lum = dot(tex.rgb, vec3(0.299, 0.587, 0.114));
  // 2-Phase Ping-Pong Curl Flowmap UV Advection (zero rigid scroll / loop pop)
  vec2 flowVec = (VFX_TEX2D(TEXTURE_2, fract(vUv * 1.85)).rg * 2.0 - 1.0) * (VFX_FLOW_STR * 0.30);
  float fT = tSec * VFX_NOISE_SPEED * 0.45;
  float p0 = fract(fT);
  float p1 = fract(fT + 0.5);
  float fBlend = abs(p0 * 2.0 - 1.0);
  vec3 n1 = mix(
    VFX_TEX2D(TEXTURE_1, fract(vUv * 2.2 + flowVec * p0)).rgb,
    VFX_TEX2D(TEXTURE_1, fract(vUv * 2.2 + flowVec * p1)).rgb,
    fBlend
  );
  vec3 n2 = mix(
    VFX_TEX2D(TEXTURE_1, fract(vUv * 3.8 + vec2(0.31, 0.17) + flowVec * p0)).rgb,
    VFX_TEX2D(TEXTURE_1, fract(vUv * 3.8 + vec2(0.31, 0.17) + flowVec * p1)).rgb,
    fBlend
  );

  #ifdef VFX_PASS_BODY
    float sliceNorm = zf * 0.5 + 0.5;
    float isFront = smoothstep(0.65, 0.95, zf);
    float bevelShade = mix(0.54, 0.90, sliceNorm);
    vec3 bodyCol = mix(mix(tex.rgb * bevelShade, vfxPaletteRamp(0.16) * 0.55, (1.0 - sliceNorm) * 0.35), tex.rgb, isFront);

    #ifdef VFX_PASS_INK
      float inkWeight = smoothstep(0.62, 0.22, lum);
      bodyCol = mix(bodyCol, mix(vec3(0.03, 0.025, 0.035), vfxPaletteRamp(0.14) * 0.28, 0.35), inkWeight * 0.72);
    #else
      if (abs(shaderMode - 3.0) < 0.5) {
        vec3 hx = vfxHexGrid(vUv * vec2(14.0, 14.0));
        float hexLine = smoothstep(0.09, 0.02, hx.x);
        bodyCol = mix(bodyCol, vfxPaletteRamp(0.75), hexLine * 0.32);
      } else if (abs(shaderMode - 4.0) < 0.5) {
        // mc_magic_sigil: procedural concentric magic rings, rotating rune ticks & hexagram accent
        vec2 sigP = (vUv - vec2(0.5)) * 2.0;
        float sigR = length(sigP);
        vec2 safeSigP = sigR > 0.0001 ? sigP : vec2(1.0, 0.0);
        float sigA = atan(safeSigP.y, safeSigP.x);
        float g1 = smoothstep(0.0, 0.22, age);
        float g2 = smoothstep(0.10, 0.42, age);
        float rOuter = exp(-abs(sigR - 0.86 * g1) * 26.0);
        float rInner = exp(-abs(sigR - 0.46 * g2) * 24.0);
        float runes = step(0.45, sin(sigA * 12.0 + tSec * 1.4)) * smoothstep(0.09, 0.02, abs(sigR - 0.68 * g2));
        float star = smoothstep(0.06, 0.015, abs(sigR - (0.54 + 0.12 * cos(sigA * 6.0 - tSec * 0.9)) * g2));
        float sigMask = clamp((rOuter + rInner * 0.8 + runes * 0.68 + star * 0.72) * smoothstep(1.02, 0.90, sigR), 0.0, 1.0);
        bodyCol = mix(bodyCol, vfxPaletteRamp(0.80), sigMask * 0.42);
      } else if (abs(shaderMode - 0.0) < 0.5) {
        bodyCol += vfxPaletteRamp(0.72) * fresnel * smoothstep(0.38, 0.85, lum) * 0.16;
      }
    #endif

    gl_FragColor = vec4(clamp(bodyCol, 0.0, 1.0), tex.a);
    return;
  #endif

  // PASS 2: Selective hot-core energy shimmer + hot dissolve erosion rim + K-85 bloom markers
  if (zf < 0.35 && abs(zf) > 0.25) discard;
  float hotCore = smoothstep(0.46, 0.90, lum) * tex.a;
  float erodeEdge = smoothstep(0.18, 0.36, tex.a) * (1.0 - smoothstep(0.36, 0.78, tex.a)) * smoothstep(0.42, 0.82, n2.b) * VFX_DISSOLVE_SHARP;

  if (abs(shaderMode - 1.0) < 0.5) {
    float goldVein = exp(-abs(n1.g - 0.56) * 16.0) * smoothstep(0.22, 0.72, lum) * tex.a;
    float goldFoil = step(0.84, n2.b) * tex.a;
    float gm = clamp((hotCore * 0.75 + goldVein * 0.65 + goldFoil * 0.55), 0.0, 0.92);
    if (gm < 0.04) discard;
    vec3 gCol = mix(vec3(0.95, 0.62, 0.14), vec3(1.0, 0.94, 0.72), gm) * gm * 0.36;
    gl_FragColor = vec4(gCol, vfxEncodeBloomMarker(clamp(gm * glowWeight, 0.0, 0.92)));
    return;
  }

  if (abs(shaderMode - 4.0) < 0.5) {
    // mc_magic_sigil Pass 2: luminous concentric rings & rotating rune pulse bloom markers
    vec2 sigP = (vUv - vec2(0.5)) * 2.0;
    float sigR = length(sigP);
    vec2 safeSigP = sigR > 0.0001 ? sigP : vec2(1.0, 0.0);
    float sigA = atan(safeSigP.y, safeSigP.x);
    float g1 = smoothstep(0.0, 0.22, age);
    float g2 = smoothstep(0.10, 0.42, age);
    float rOuter = exp(-abs(sigR - 0.86 * g1) * 26.0);
    float rMid = exp(-abs(sigR - 0.62 * g2) * 24.0);
    float rInner = exp(-abs(sigR - 0.36 * g1) * 26.0);
    float runes = step(0.45, sin(sigA * 12.0 + tSec * 1.4)) * smoothstep(0.09, 0.02, abs(sigR - 0.74 * g2));
    float pulse = 0.72 + 0.28 * sin(tSec * 3.2 - sigR * 8.0);
    float sigHot = clamp((rOuter + rMid * 0.8 + rInner * 0.78 + runes * 0.72) * smoothstep(1.02, 0.90, sigR) * pulse * tex.a, 0.0, 1.0);
    float sm = clamp(hotCore * 0.70 + erodeEdge * 0.45 + sigHot * 0.82, 0.0, 0.94);
    if (sm < 0.04) discard;
    vec3 sigRgb = (tex.rgb * hotCore * 0.20) + vfxPaletteRamp(clamp(0.45 + sigHot * 0.48, 0.0, 0.96)) * (sigHot * 0.32 + erodeEdge * 0.18);
    float mxS = max(sigRgb.r, max(sigRgb.g, sigRgb.b));
    if (mxS > 0.44) sigRgb *= 0.44 / mxS;
    gl_FragColor = vec4(sigRgb, vfxEncodeBloomMarker(clamp(sm * glowWeight, 0.0, 0.92)));
    return;
  }

  float combinedHot = clamp(hotCore + erodeEdge * 0.55, 0.0, 1.0);
  if (combinedHot < 0.04) discard;
  float shimmer = 0.78 + 0.38 * n1.g + 0.22 * fresnel;
  vec3 glowRgb = (tex.rgb * hotCore * shimmer * 0.24) + vfxPaletteRamp(0.88) * erodeEdge * 0.22;
  float mxG = max(glowRgb.r, max(glowRgb.g, glowRgb.b));
  if (mxG > 0.44) glowRgb *= 0.44 / mxG;
  float bloomAmt = clamp(combinedHot * (0.76 + 0.24 * n2.b) * glowWeight, 0.0, 0.92);
  gl_FragColor = vec4(glowRgb, vfxEncodeBloomMarker(bloomAmt));
}
`;
}

// @section generate_post_quad_vertex | 生成全屏后处理四边形顶点着色器
export function generatePostQuadVertex(ns) {
  const safeNs = sanitizeGlslIdent(ns, "pixvfx");
  return `// __multiversion__
// Fullscreen Post-Process Quad Vertex Shader for ${safeNs}
#include "vertexVersionSimple.h"

attribute vec4 POSITION;
attribute vec2 TEXCOORD_0;
varying vec2 uv;

void main() {
  gl_Position = POSITION;
  uv = TEXCOORD_0;
}
`;
}

// @section generate_post_process_shaders | 生成 5-Pass 深度感知后处理片元着色器组
export function generatePostProcessShaders(ns, slug, scene = {}) {
  const safeNs = sanitizeGlslIdent(ns, "pixvfx");
  const safeSlug = sanitizeGlslIdent(slug, "effect");
  const pf = scene?.postfx || {};
  const bloom = pf.bloom || {};
  const dl = pf.depthLight || {};
  const ol = pf.depthOutline || {};
  const ed = pf.envDarken || {};
  const sw = pf.spaceWarp || {};
  const imp = pf.impactFrame || {};

  const warpModeNum = sw.warpMode === "shock" ? 1 : sw.warpMode === "vortex" ? 2 : 0;
  const bloomTint = fmtVec3(scene?.palette?.bloomTint || [0.95, 0.65, 0.35]);
  const hotCol = fmtVec3(scene?.palette?.hotRgb || [1.0, 0.75, 0.35]);
  const rimCol = fmtVec3(scene?.palette?.rimRgb || [0.4, 0.2, 0.7]);

  const ppMain = `// __multiversion__
// Post-Process Pass 0 (depth_enable: true) for ${safeNs}:${safeSlug}
// Reconstructs 3D camera/anchor coordinates from TEXTURE_2 depth (shenqi_skill_common layout).
// Enforces: K-99 FP hand exemption (viewZ < 0.22), K-122 upward normal ground decal clamp,
// K-03 grass anti-yellowing, K-123 high-threshold outline, K-88 emission-only alpha handoff.
#include "fragmentVersionSimple.h"
#include "uniformWorldConstants.h"
#include "uniformExtraVectorConstants.h"
#include "${safeNs}_vfx_common.h"

LAYOUT_BINDING(0) uniform sampler2D TEXTURE_0; // Scene color + entity bloom markers in .a
LAYOUT_BINDING(2) uniform sampler2D TEXTURE_2; // Scene hardware depth buffer

// EXTRA_VECTOR1 = (anchorCamX, anchorCamY, anchorCamZ, timeSec)
// EXTRA_VECTOR2 = (worldUpCamX, worldUpCamY, worldUpCamZ, intensity)
// EXTRA_VECTOR3 = (worldEastCamX, worldEastCamY, worldEastCamZ, peakPulse)
// EXTRA_VECTOR4 = Engine texel size (w, h, 1/w, 1/h) - NEVER written by Python!

varying vec2 uv;

float vfxLinearizeDepth(float d) {
  float ndc = d * 2.0 - 1.0;
  float p22 = PROJ[2][2];
  float p32 = PROJ[3][2];
  return abs(p32 / max(abs(ndc + p22), 0.00001));
}

vec3 vfxReconstructViewPos(vec2 sampleUv, float depthVal) {
  float vz = vfxLinearizeDepth(depthVal);
  float px = max(abs(PROJ[0][0]), 0.0001);
  float py = max(abs(PROJ[1][1]), 0.0001);
  vec2 ndc = sampleUv * 2.0 - 1.0;
  return vec3(ndc.x / px * vz, ndc.y / py * vz, -vz);
}

void main() {
  float intensity = clamp(EXTRA_VECTOR2.w, 0.0, 2.0);
  float tSec = EXTRA_VECTOR1.w;
  float peakPulse = clamp(EXTRA_VECTOR3.w, 0.0, 1.0);
  vec2 texel = max(EXTRA_VECTOR4.zw, vec2(1.0 / 1280.0, 1.0 / 720.0));

  vec4 rawCol = VFX_TEX2D(TEXTURE_0, uv);
  float rawDepth = VFX_TEX2D(TEXTURE_2, uv).r;
  float entityBloom = vfxDecodeBloomMarker(rawCol.a);

  if (intensity <= 0.001) {
    gl_FragColor = vec4(rawCol.rgb, entityBloom);
    return;
  }

  bool isSky = rawDepth >= 0.99992;
  vec3 viewPos = vfxReconstructViewPos(uv, rawDepth);
  float viewZ = abs(viewPos.z);
  bool isFirstPerson = (!isSky) && (viewZ < 0.22); // K-99 first-person arm/weapon exemption

  vec3 anchorCam = EXTRA_VECTOR1.xyz;
  vec3 skUp = vfxSafeNorm3(EXTRA_VECTOR2.xyz + vec3(0.0, 0.0001, 0.0));
  vec3 skEast = vfxSafeNorm3(EXTRA_VECTOR3.xyz + vec3(0.0001, 0.0, 0.0));
  vec3 skSouth = vfxSafeNorm3(cross(skEast, skUp));

  vec3 relCam = viewPos - anchorCam;
  vec3 localPos = vec3(dot(relCam, skEast), dot(relCam, skUp), dot(relCam, skSouth));
  float dist3D = length(localPos);

  vec3 viewNorm = skUp;
  float worldNormY = 1.0;
  if (!isSky && !isFirstPerson) {
    float dR = VFX_TEX2D(TEXTURE_2, uv + vec2(texel.x, 0.0)).r;
    float dU = VFX_TEX2D(TEXTURE_2, uv + vec2(0.0, texel.y)).r;
    vec3 pR = vfxReconstructViewPos(uv + vec2(texel.x, 0.0), dR);
    vec3 pU = vfxReconstructViewPos(uv + vec2(0.0, texel.y), dU);
    vec3 nCross = cross(pR - viewPos, pU - viewPos);
    if (dot(nCross, nCross) > 0.000001) {
      viewNorm = vfxSafeNorm3(nCross);
      worldNormY = abs(dot(viewNorm, skUp));
    }
  }

  vec3 color = rawCol.rgb;
  float emitCoverage = entityBloom;

  // Stage A: Localized 3D space warp (with depth-edge tear guard K-97)
  ${sw.enabled ? `{
    float warpRadius = max(${fmtF(safeNumF(sw.radiusBlocks, 7.0))}, 0.001);
    float warpStr = ${fmtF(safeNumF(sw.strength, 0.45))} * intensity;
    float warpFalloff = smoothstep(warpRadius, 0.4, dist3D) * (isFirstPerson ? 0.0 : 1.0);
    if (warpFalloff > 0.005) {
      vec2 wOff = vec2(0.0);
      ${warpModeNum === 1 ? `
      float ring = exp(-abs(dist3D - fract(tSec * 0.85) * warpRadius) * 2.4);
      vec2 d2Shock = uv - vec2(0.5);
      vec2 dir2 = d2Shock / max(length(d2Shock), 0.0001);
      wOff = dir2 * ring * 0.014 * warpStr;
      ` : warpModeNum === 2 ? `
      vec2 d2 = uv - vec2(0.5);
      float ang = 0.25 * warpStr * warpFalloff;
      wOff = vec2(-d2.y, d2.x) * ang * 0.08;
      ` : `
      float nW = vfxNoise2(uv * 16.0 + vec2(0.0, -tSec * 2.8)) - 0.5;
      wOff = vec2(nW, nW * 0.7) * 0.012 * warpStr * warpFalloff;
      `}
      vec2 sampleUv = clamp(uv + wOff, vec2(0.002), vec2(0.998));
      float dTest = VFX_TEX2D(TEXTURE_2, sampleUv).r;
      if (abs(vfxLinearizeDepth(dTest) - viewZ) < 1.2 || isSky) {
        float chrom = ${fmtF(safeNumF(sw.chromatic, 0.3))} * 0.55;
        vec2 cOff = wOff * chrom;
        color.r = VFX_TEX2D(TEXTURE_0, clamp(sampleUv + cOff, vec2(0.002), vec2(0.998))).r;
        color.g = VFX_TEX2D(TEXTURE_0, sampleUv).g;
        color.b = VFX_TEX2D(TEXTURE_0, clamp(sampleUv - cOff, vec2(0.002), vec2(0.998))).b;
      }
    }
  }` : "// spaceWarp disabled"}

  // Stage B: Spatial frontier environment darkening (DrawExposure pattern)
  ${ed.enabled ? `{
    float darkAmt = ${fmtF(safeNumF(ed.darken, 0.48))} * intensity;
    float pocketR = ${fmtF(safeNumF(ed.pocketRadius, 3.0))};
    float softEdge = max(${fmtF(safeNumF(ed.edgeSoftness, 0.45))}, 0.05);
    float affectSky = ${fmtF(safeNumF(ed.affectSky, 0.75))};
    float pocket = isSky ? 0.0 : smoothstep(pocketR + softEdge * 4.0, pocketR * 0.4, dist3D);
    float darkMask = (isSky ? affectSky : (1.0 - pocket)) * (isFirstPerson ? 0.0 : 1.0);
    float selfLit = max(entityBloom, smoothstep(0.82, 1.0, max(color.r, max(color.g, color.b))));
    darkMask *= (1.0 - selfLit * 0.85);
    vec3 tintDark = mix(color * (1.0 - darkAmt), color * ${rimCol} * (1.0 - darkAmt * 0.55), 0.32);
    color = mix(color, tintDark, clamp(darkMask, 0.0, 0.92));
  }` : "// envDarken disabled"}

  // Stage C: Depth-reconstructed local terrain lighting + upward-only scorch & ground wave (K-03 / K-122)
  ${dl.enabled ? `{
    if (!isSky && !isFirstPerson) {
      float rad = max(${fmtF(safeNumF(dl.radiusBlocks, 6.5))}, 0.001);
      float lInt = ${fmtF(safeNumF(dl.intensity, 1.0))} * intensity;
      float nearFade = smoothstep(0.22, max(${fmtF(safeNumF(dl.nearFade, 1.8))}, 0.4), viewZ);
      float att = vfxSafePow(clamp(1.0 - dist3D / rad, 0.0, 1.0), 1.8) * nearFade;
      vec3 lightCol = ${hotCol};
      float isGreen = clamp(color.g - max(color.r, color.b), 0.0, 1.0);
      vec3 safeBase = mix(color, vec3(dot(color, vec3(0.3, 0.55, 0.15))), isGreen * 0.45);
      color += (safeBase * 0.55 + vec3(0.45)) * lightCol * att * lInt * 0.52;

      float upMask = smoothstep(0.58, 0.88, worldNormY) * smoothstep(1.35, 0.18, abs(localPos.y));
      float rXZ = length(localPos.xz);
      float scorchAmt = ${fmtF(safeNumF(dl.scorch, 0.45))} * upMask * smoothstep(rad * 0.62, 0.25, rXZ) * intensity;
      float crackN = vfxFbm2(localPos.xz * 2.2);
      color = mix(color, color * 0.32 + ${hotCol} * smoothstep(0.62, 0.88, crackN) * 0.55, scorchAmt * 0.72);

      float ringPulse = exp(-abs(rXZ - fract(tSec * 0.75) * rad * 0.85) * 3.8) * upMask * ${fmtF(safeNumF(dl.groundRing, 0.35))} * intensity;
      color += ${bloomTint} * ringPulse * 0.75;

      // 3D Surface-Shell Intersection Contact Rim where terrain/walls meet the active effect envelope
      float shellR = ${fmtF(safeNumF(scene?.layers?.[0]?.mcShader?.params?.scaleBlocks, 3.2) * 0.56)};
      float cRimStr = ${fmtF(safeNumF(scene?.layers?.[0]?.mcShader?.params?.contactRim, 0.65))};
      float contactRim = exp(-abs(dist3D - shellR) * 6.5) * nearFade * cRimStr * intensity;
      color += ${hotCol} * contactRim * 0.45;
      emitCoverage = max(emitCoverage, clamp(ringPulse * 0.85 + contactRim * 0.75 + att * lInt * 0.28, 0.0, 1.0));
    }
  }` : "// depthLight disabled"}

  // Stage D: Inverse-depth 2nd-derivative molten contour outline (high threshold K-123)
  ${ol.enabled ? `{
    if (!isSky && !isFirstPerson && dist3D < ${fmtF(safeNumF(ol.rangeBlocks, 18.0))}) {
      float invC = 1.0 / max(viewZ, 0.25);
      float invL = 1.0 / max(vfxLinearizeDepth(VFX_TEX2D(TEXTURE_2, uv - vec2(texel.x, 0.0)).r), 0.25);
      float invR = 1.0 / max(vfxLinearizeDepth(VFX_TEX2D(TEXTURE_2, uv + vec2(texel.x, 0.0)).r), 0.25);
      float invD = 1.0 / max(vfxLinearizeDepth(VFX_TEX2D(TEXTURE_2, uv - vec2(0.0, texel.y)).r), 0.25);
      float invU = 1.0 / max(vfxLinearizeDepth(VFX_TEX2D(TEXTURE_2, uv + vec2(0.0, texel.y)).r), 0.25);
      float lap = abs(invL + invR + invD + invU - 4.0 * invC) * viewZ;
      float thr = ${fmtF(safeNumF(ol.edgeThreshold, 0.48))};
      float edge = smoothstep(thr, thr * 1.9, lap);
      float wave = 0.55 + 0.45 * sin(dist3D * 1.4 - tSec * ${fmtF(safeNumF(ol.waveSpeed, 4.0))});
      float rangeFade = smoothstep(${fmtF(safeNumF(ol.rangeBlocks, 18.0))}, 2.0, dist3D);
      float olMask = edge * wave * rangeFade * ${fmtF(safeNumF(ol.strength, 0.8))} * intensity;
      float desat = ${fmtF(safeNumF(ol.desaturate, 0.5))} * rangeFade * intensity;
      float gray = dot(color, vec3(0.299, 0.587, 0.114));
      color = mix(color, vec3(gray) * 0.42, desat * 0.55);
      color += ${hotCol} * olMask * 1.1;
      emitCoverage = max(emitCoverage, clamp(olMask * 0.85, 0.0, 1.0));
    }
  }` : "// depthOutline disabled"}

  // Stage E: Peak-only impact frame (T-90)
  ${imp.enabled ? `{
    float impStr = ${fmtF(safeNumF(imp.strength, 0.85))} * peakPulse * intensity;
    if (impStr > 0.02) {
      float lum = dot(color, vec3(0.299, 0.587, 0.114));
      float bw = step(${fmtF(safeNumF(imp.threshold, 0.52))}, lum);
      vec2 dc = uv - vec2(0.5);
      float dcLen = length(dc);
      vec2 safeDc = dcLen > 0.0001 ? dc : vec2(1.0, 0.0);
      float ang = atan(safeDc.y, safeDc.x);
      float rays = smoothstep(0.65, 0.96, sin(ang * 28.0 + tSec * 12.0)) * smoothstep(0.18, 0.65, dcLen) * ${fmtF(safeNumF(imp.radialLines, 0.7))};
      vec3 impCol = mix(vec3(0.04), vec3(0.98), clamp(bw + rays * 0.6, 0.0, 1.0));
      color = mix(color, impCol, impStr * 0.88);
    }
  }` : "// impactFrame disabled"}

  // K-88: gl_FragColor.a carries ONLY effect emission coverage (never sky or plain bright blocks)
  gl_FragColor = vec4(color, clamp(emitCoverage, 0.0, 1.0));
}
`;

  const ppExtract = `// __multiversion__
// Post-Process Pass 1 (0.25x scale): 2x2 brightest-weighted 0.75 extraction + hue-preserving cap (K-01/K-23/K-153)
#include "fragmentVersionSimple.h"
#include "uniformExtraVectorConstants.h"
#include "${safeNs}_vfx_common.h"

LAYOUT_BINDING(0) uniform sampler2D TEXTURE_0;
varying vec2 uv;

vec3 vfxExtractSample(vec2 p) {
  vec4 s = VFX_TEX2D(TEXTURE_0, clamp(p, vec2(0.001), vec2(0.999)));
  float cov = s.a;
  float thr = ${fmtF(safeNumF(bloom.threshold, 0.36))};
  float w = smoothstep(thr * 0.55, thr + 0.35, cov) * cov;
  vec3 c = s.rgb * w;
  float mx = max(c.r, max(c.g, c.b));
  float cap = 0.95;
  if (mx > cap) c *= cap / mx;
  return c;
}

void main() {
  vec2 hp = max(EXTRA_VECTOR4.zw, vec2(1.0 / 320.0, 1.0 / 180.0)) * 0.5;
  vec3 s0 = vfxExtractSample(uv + vec2(-hp.x, -hp.y));
  vec3 s1 = vfxExtractSample(uv + vec2( hp.x, -hp.y));
  vec3 s2 = vfxExtractSample(uv + vec2(-hp.x,  hp.y));
  vec3 s3 = vfxExtractSample(uv + vec2( hp.x,  hp.y));

  vec3 avg = (s0 + s1 + s2 + s3) * 0.25;
  vec3 brightest = max(max(s0, s1), max(s2, s3));
  vec3 outCol = mix(avg, brightest, 0.75);
  float outLum = max(outCol.r, max(outCol.g, outCol.b));
  vec3 tinted = mix(outCol, ${bloomTint} * outLum, clamp(${fmtF(safeNumF(bloom.tintMix, 0.82))} * 0.85, 0.0, 0.95));
  gl_FragColor = vec4(tinted, 1.0);
}
`;

  const spread = fmtF(safeNumF(bloom.spread, 1.35));
  const ppBlurH = `// __multiversion__
// Post-Process Pass 2 (0.25x scale): 9-tap separable horizontal Gaussian blur
#include "fragmentVersionSimple.h"
#include "uniformExtraVectorConstants.h"
#include "${safeNs}_vfx_common.h"

LAYOUT_BINDING(0) uniform sampler2D TEXTURE_0;
varying vec2 uv;

void main() {
  vec2 stepUv = vec2(max(EXTRA_VECTOR4.z, 1.0 / 320.0) * ${spread}, 0.0);
  vec3 sum = VFX_TEX2D(TEXTURE_0, uv).rgb * 0.227027;
  sum += (VFX_TEX2D(TEXTURE_0, uv + stepUv * 1.384615).rgb + VFX_TEX2D(TEXTURE_0, uv - stepUv * 1.384615).rgb) * 0.316216;
  sum += (VFX_TEX2D(TEXTURE_0, uv + stepUv * 3.230769).rgb + VFX_TEX2D(TEXTURE_0, uv - stepUv * 3.230769).rgb) * 0.070270;
  gl_FragColor = vec4(sum, 1.0);
}
`;

  const ppBlurV = `// __multiversion__
// Post-Process Pass 3 (0.25x scale): 9-tap separable vertical Gaussian blur
#include "fragmentVersionSimple.h"
#include "uniformExtraVectorConstants.h"
#include "${safeNs}_vfx_common.h"

LAYOUT_BINDING(0) uniform sampler2D TEXTURE_0;
varying vec2 uv;

void main() {
  vec2 stepUv = vec2(0.0, max(EXTRA_VECTOR4.w, 1.0 / 180.0) * ${spread});
  vec3 sum = VFX_TEX2D(TEXTURE_0, uv).rgb * 0.227027;
  sum += (VFX_TEX2D(TEXTURE_0, uv + stepUv * 1.384615).rgb + VFX_TEX2D(TEXTURE_0, uv - stepUv * 1.384615).rgb) * 0.316216;
  sum += (VFX_TEX2D(TEXTURE_0, uv + stepUv * 3.230769).rgb + VFX_TEX2D(TEXTURE_0, uv - stepUv * 3.230769).rgb) * 0.070270;
  gl_FragColor = vec4(sum, 1.0);
}
`;

  // @section generate_post_process_shaders:pp_compose | 合成最终画面并按泛光开关守卫软肩压缩
  const bloomEnabled = Boolean(bloom.enabled);
  const ppCompose = `// __multiversion__
// Post-Process Pass 4 (1.0x scale): Combine Pass 0 scene (TEXTURE_3) + Pass 3 bloom (TEXTURE_0) with soft-shoulder (K-47)
#include "fragmentVersionSimple.h"
#include "uniformExtraVectorConstants.h"
#include "${safeNs}_vfx_common.h"

LAYOUT_BINDING(0) uniform sampler2D TEXTURE_0; // Pass 3 blurred bloom
LAYOUT_BINDING(3) uniform sampler2D TEXTURE_3; // Pass 0 scene color bridged via PostPassResultToOtherPass

varying vec2 uv;

void main() {
  vec3 sceneCol = VFX_TEX2D(TEXTURE_3, uv).rgb;
  ${bloomEnabled
    ? `vec3 bloomCol = VFX_TEX2D(TEXTURE_0, uv).rgb * (${fmtF(safeNumF(bloom.gain, 1.5))} * 0.34);
  vec3 finalCol = vfxSoftShoulderAdd(sceneCol, bloomCol, ${fmtF(safeNumF(bloom.softShoulder, 0.72))});`
    : `vec3 bloomCol = VFX_TEX2D(TEXTURE_0, uv).rgb * 0.0;
  vec3 finalCol = clamp(sceneCol + bloomCol, 0.0, 1.0);`}
  gl_FragColor = vec4(finalCol, 1.0);
}
`;

  return {
    quadVertex: generatePostQuadVertex(safeNs),
    ppMain,
    ppExtract,
    ppBlurH,
    ppBlurV,
    ppCompose
  };
}
