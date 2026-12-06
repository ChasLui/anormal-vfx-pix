/**
 * Real-Time WebGL1 ES100 3D Minecraft Voxel Stage + 5-Pass Post-Process Previewer.
 * Zero external dependencies. Runs directly in browser ESM with `{ alpha: false }` (K-95)
 * and 24-bit RGBA8 depth packing (no WEBGL_depth_texture required).
 */
import { clamp } from "../sdk/core/math.js";
// Lazy-loaded SDK dependencies (loaded on demand when entering 3D mode)
let _depsPromise = null;
// @section load_stage3d_deps | 惰性加载三维噪声烘焙与网格构建依赖模块
export async function loadStage3DDeps() {
  if (!_depsPromise) {
    _depsPromise = Promise.all([
      import("../sdk/core/noise-baker.js"),
      import("../sdk/mc3d/mesh-builder.js")
    ]).then(([noiseMod, meshMod]) => ({
      bakeSeamlessNoiseRgba: noiseMod.bakeSeamlessNoiseRgba,
      bakeSeamlessCurlFlowmapRgba: noiseMod.bakeSeamlessCurlFlowmapRgba,
      buildLayerPreviewMeshes: meshMod.buildLayerPreviewMeshes,
      buildSparkShardsPreviewMesh: meshMod.buildSparkShardsPreviewMesh
    })).catch(err => {
      _depsPromise = null;
      throw err;
    });
  }
  return _depsPromise;
}

const SHADER_MODE_INDEX = {
  mc_energy_mesh: 0,
  mc_ink_gold: 1,
  mc_plasma_volumetric: 2,
  mc_hex_shield: 3,
  mc_magic_sigil: 4,
  mc_pixel_relief: 5
};

const ENV_PRESETS = {
  day_plains: {
    skyTop: [0.32, 0.58, 0.94],
    skyBot: [0.76, 0.87, 0.98],
    sunDir: [0.55, 0.82, 0.42],
    ambient: [0.46, 0.50, 0.56],
    sunCol: [0.88, 0.86, 0.78]
  },
  dusk_ruins: {
    skyTop: [0.16, 0.14, 0.30],
    skyBot: [0.78, 0.42, 0.28],
    sunDir: [-0.65, 0.38, -0.55],
    ambient: [0.30, 0.24, 0.34],
    sunCol: [0.95, 0.56, 0.34]
  },
  night_arena: {
    skyTop: [0.03, 0.05, 0.12],
    skyBot: [0.09, 0.14, 0.24],
    sunDir: [0.35, 0.75, -0.45],
    ambient: [0.18, 0.22, 0.32],
    sunCol: [0.38, 0.48, 0.72]
  },
  dark_lab: {
    skyTop: [0.02, 0.025, 0.04],
    skyBot: [0.05, 0.06, 0.09],
    sunDir: [0.4, 0.9, 0.3],
    ambient: [0.16, 0.17, 0.20],
    sunCol: [0.32, 0.34, 0.38]
  }
};

// =========================================================================
// Minimal 4x4 Column-Major Matrix Helpers
// =========================================================================
// @section mat4_perspective | 生成右手系透视投影四阶矩阵
function mat4Perspective(fovRad, aspect, near, far) {
  const f = 1.0 / Math.tan(fovRad * 0.5);
  const nf = 1.0 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0
  ]);
}

// @section mat4_look_at | 按相机位置目标与上方向构建视图矩阵
function mat4LookAt(eye, target, up) {
  let zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2];
  let zl = Math.hypot(zx, zy, zz) || 1;
  zx /= zl; zy /= zl; zz /= zl;

  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  let xl = Math.hypot(xx, xy, xz) || 1;
  xx /= xl; xy /= xl; xz /= xl;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  return new Float32Array([
    xx, yx, zx, 0,
    xy, yy, zy, 0,
    xz, yz, zz, 0,
    -(xx * eye[0] + xy * eye[1] + xz * eye[2]),
    -(yx * eye[0] + yy * eye[1] + yz * eye[2]),
    -(zx * eye[0] + zy * eye[1] + zz * eye[2]),
    1
  ]);
}

// @section mat4_mul | 计算两个列主序四阶矩阵乘积
function mat4Mul(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

// @section mat4_translate | 生成三维平移变换四阶矩阵
function mat4Translate(tx, ty, tz) {
  return new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    tx, ty, tz, 1
  ]);
}

// @section transform_point_view | 将世界坐标点变换至相机视图空间
function transformPointView(viewMat, p) {
  const x = p[0], y = p[1], z = p[2];
  return [
    viewMat[0] * x + viewMat[4] * y + viewMat[8] * z + viewMat[12],
    viewMat[1] * x + viewMat[5] * y + viewMat[9] * z + viewMat[13],
    viewMat[2] * x + viewMat[6] * y + viewMat[10] * z + viewMat[14]
  ];
}

// @section transform_dir_view | 将世界方向向量变换至相机视图空间
function transformDirView(viewMat, d) {
  const x = d[0], y = d[1], z = d[2];
  return [
    viewMat[0] * x + viewMat[4] * y + viewMat[8] * z,
    viewMat[1] * x + viewMat[5] * y + viewMat[9] * z,
    viewMat[2] * x + viewMat[6] * y + viewMat[10] * z
  ];
}

// =========================================================================
// Procedural MC Voxel World Geometry Builder
// =========================================================================
// @section build_voxel_arena_geometry | 构建 MC 风格体素竞技场静态测试几何
function buildVoxelArenaGeometry() {
  const pos = [];
  const norm = [];
  const col = [];
  const uv = [];
  const idx = [];

  function pushFace(p0, p1, p2, p3, n, rgb, su, sv) {
    const base = pos.length / 3;
    pos.push(...p0, ...p1, ...p2, ...p3);
    norm.push(...n, ...n, ...n, ...n);
    col.push(...rgb, ...rgb, ...rgb, ...rgb);
    uv.push(0, 0, su, 0, su, sv, 0, sv);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  function addBox(x0, y0, z0, sx, sy, sz, topRgb, sideRgb, botRgb = null) {
    const x1 = x0 + sx, y1 = y0 + sy, z1 = z0 + sz;
    const sc = sideRgb || topRgb;
    const bc = botRgb || sc;
    // +Y top
    pushFace([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0], topRgb, sx, sz);
    // -Y bottom
    pushFace([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0], bc, sx, sz);
    // +Z front
    pushFace([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1], sc, sx, sy);
    // -Z back
    pushFace([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1], sc, sx, sy);
    // +X right
    pushFace([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0], sc, sz, sy);
    // -X left
    pushFace([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0], sc, sz, sy);
  }

  // Green grass meadow (tests K-03 anti-yellowing)
  addBox(-11, -1.0, -11, 22, 1.0, 22, [0.34, 0.58, 0.24], [0.42, 0.30, 0.20]);

  // Center stone slab arena pad
  addBox(-2.2, 0.0, -2.2, 4.4, 0.06, 4.4, [0.48, 0.50, 0.53], [0.38, 0.40, 0.43]);

  // 3-step stone stairs on +X side (tests 3D depth light & K-122 upward-only ground scorch)
  addBox(2.4, 0.0, -1.8, 1.0, 0.5, 3.6, [0.54, 0.56, 0.58], [0.46, 0.48, 0.50]);
  addBox(3.4, 0.0, -1.8, 1.0, 1.0, 3.6, [0.52, 0.54, 0.56], [0.44, 0.46, 0.48]);
  addBox(4.4, 0.0, -1.8, 1.4, 1.5, 3.6, [0.50, 0.52, 0.54], [0.42, 0.44, 0.46]);

  // Cobblestone ruin wall behind arena (-Z)
  addBox(-4.5, 0.0, -4.6, 9.0, 2.6, 0.9, [0.46, 0.47, 0.50], [0.40, 0.41, 0.45]);
  addBox(-4.2, 2.6, -4.6, 1.4, 0.9, 0.9, [0.48, 0.49, 0.52], [0.42, 0.43, 0.46]);
  addBox(2.6, 2.6, -4.6, 1.6, 1.2, 0.9, [0.48, 0.49, 0.52], [0.42, 0.43, 0.46]);

  // Water pool patch (-X, +Z)
  addBox(-5.2, -0.02, 1.4, 2.8, 0.05, 2.6, [0.16, 0.44, 0.72], [0.14, 0.36, 0.60]);

  // Oak tree trunk + multi-block foliage canopy (tests K-123 outline threshold on leaves)
  addBox(-4.2, 0.0, -2.8, 0.85, 3.2, 0.85, [0.42, 0.30, 0.18], [0.36, 0.25, 0.14]);
  addBox(-5.5, 2.6, -4.1, 3.5, 1.2, 3.5, [0.22, 0.46, 0.18], [0.18, 0.38, 0.14]);
  addBox(-4.9, 3.8, -3.5, 2.3, 1.0, 2.3, [0.25, 0.50, 0.20], [0.20, 0.42, 0.16]);

  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(norm),
    colors: new Float32Array(col),
    uvs: new Float32Array(uv),
    indices: new Uint16Array(idx),
    indexCount: idx.length
  };
}

// @section build_dummy_geometry | 构建标准人形体素训练木桩几何体
function buildDummyGeometry() {
  const pos = [];
  const norm = [];
  const col = [];
  const uv = [];
  const idx = [];

  function pushFace(p0, p1, p2, p3, n, rgb) {
    const base = pos.length / 3;
    pos.push(...p0, ...p1, ...p2, ...p3);
    norm.push(...n, ...n, ...n, ...n);
    col.push(...rgb, ...rgb, ...rgb, ...rgb);
    uv.push(0, 0, 1, 0, 1, 1, 0, 1);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  function addBox(x0, y0, z0, sx, sy, sz, rgb) {
    const x1 = x0 + sx, y1 = y0 + sy, z1 = z0 + sz;
    pushFace([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0], rgb);
    pushFace([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0], rgb);
    pushFace([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1], rgb);
    pushFace([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1], rgb);
    pushFace([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0], rgb);
    pushFace([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0], rgb);
  }

  // Classic Minecraft-proportion training dummy (~1.85 blocks tall)
  addBox(-0.22, 0.06, -0.14, 0.19, 0.72, 0.28, [0.34, 0.36, 0.44]); // L leg
  addBox(0.03, 0.06, -0.14, 0.19, 0.72, 0.28, [0.34, 0.36, 0.44]);  // R leg
  addBox(-0.24, 0.78, -0.14, 0.48, 0.68, 0.28, [0.64, 0.50, 0.34]); // Torso
  addBox(-0.46, 0.84, -0.11, 0.22, 0.58, 0.22, [0.58, 0.44, 0.30]); // L arm
  addBox(0.24, 0.84, -0.11, 0.22, 0.58, 0.22, [0.58, 0.44, 0.30]);  // R arm
  addBox(-0.22, 1.46, -0.22, 0.44, 0.44, 0.44, [0.76, 0.62, 0.48]); // Head

  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(norm),
    colors: new Float32Array(col),
    uvs: new Float32Array(uv),
    indices: new Uint16Array(idx),
    indexCount: idx.length
  };
}

// @section build_fp_arm_geometry | 构建第一人称视口豁免测试手臂几何体
function buildFirstPersonArmGeometry() {
  const pos = [];
  const norm = [];
  const col = [];
  const uv = [];
  const idx = [];

  function pushFace(p0, p1, p2, p3, n, rgb) {
    const base = pos.length / 3;
    pos.push(...p0, ...p1, ...p2, ...p3);
    norm.push(...n, ...n, ...n, ...n);
    col.push(...rgb, ...rgb, ...rgb, ...rgb);
    uv.push(0, 0, 1, 0, 1, 1, 0, 1);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  function addBox(x0, y0, z0, sx, sy, sz, rgb) {
    const x1 = x0 + sx, y1 = y0 + sy, z1 = z0 + sz;
    pushFace([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0], rgb);
    pushFace([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0], rgb);
    pushFace([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1], rgb);
    pushFace([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1], rgb);
    pushFace([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0], rgb);
    pushFace([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0], rgb);
  }

  // Placed in view space at z = -0.17..-0.13 (viewZ < 0.22 -> K-99 exemption!)
  addBox(0.055, -0.115, -0.17, 0.032, 0.075, 0.035, [0.76, 0.60, 0.46]); // Hand
  addBox(0.062, -0.042, -0.165, 0.014, 0.025, 0.014, [0.42, 0.28, 0.16]); // Hilt
  addBox(0.048, -0.020, -0.166, 0.042, 0.010, 0.016, [0.68, 0.62, 0.34]); // Guard
  addBox(0.063, -0.010, -0.164, 0.012, 0.088, 0.008, [0.78, 0.84, 0.90]); // Iron blade

  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(norm),
    colors: new Float32Array(col),
    uvs: new Float32Array(uv),
    indices: new Uint16Array(idx),
    indexCount: idx.length
  };
}

// =========================================================================
// WebGL1 ES100 Shaders
// =========================================================================
const PRECISION_HDR = `#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
`;

const QUAD_VS = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const SKY_FS = `${PRECISION_HDR}
uniform vec3 uSkyTop;
uniform vec3 uSkyBot;
varying vec2 vUv;
void main() {
  vec3 c = mix(uSkyBot, uSkyTop, smoothstep(0.05, 0.95, vUv.y));
  gl_FragColor = vec4(c, 1.0);
}
`;

const VOXEL_DEPTH_VS = `
attribute vec3 aPos;
uniform mat4 uModel;
uniform mat4 uView;
uniform mat4 uProj;
varying float vViewZ;
void main() {
  vec4 vp = uView * uModel * vec4(aPos, 1.0);
  vViewZ = -vp.z;
  gl_Position = uProj * vp;
}
`;

const VOXEL_DEPTH_FS = `${PRECISION_HDR}
uniform float uNear;
uniform float uFar;
varying float vViewZ;
vec3 packDepth24(float d01) {
  float v = clamp(d01, 0.0, 0.999999);
  vec3 enc = fract(vec3(1.0, 255.0, 65025.0) * v);
  enc.xy -= enc.yz / 255.0;
  return enc;
}
void main() {
  float d01 = (vViewZ - uNear) / max(uFar - uNear, 0.001);
  gl_FragColor = vec4(packDepth24(d01), 1.0);
}
`;

const VOXEL_COLOR_VS = `
attribute vec3 aPos;
attribute vec3 aNorm;
attribute vec3 aCol;
attribute vec2 aUv;
uniform mat4 uModel;
uniform mat4 uView;
uniform mat4 uProj;
varying vec3 vNorm;
varying vec3 vCol;
varying vec2 vUv;
void main() {
  vNorm = aNorm;
  vCol = aCol;
  vUv = aUv;
  gl_Position = uProj * uView * uModel * vec4(aPos, 1.0);
}
`;

const VOXEL_COLOR_FS = `${PRECISION_HDR}
uniform vec3 uSunDir;
uniform vec3 uSunCol;
uniform vec3 uAmbient;
uniform float uHitFlash;
varying vec3 vNorm;
varying vec3 vCol;
varying vec2 vUv;

float vHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  // Subtle Minecraft 16px block texel grid
  vec2 cell = floor(vUv * 8.0);
  float grain = (vHash(cell) - 0.5) * 0.10;
  vec2 f = fract(vUv);
  float border = (min(min(f.x, 1.0 - f.x), min(f.y, 1.0 - f.y)) < 0.025) ? -0.05 : 0.0;
  vec3 base = clamp(vCol + vec3(grain + border), 0.02, 1.0);
  float ndl = max(dot(normalize(vNorm), normalize(uSunDir)), 0.0);
  vec3 lit = base * (uAmbient + uSunCol * ndl);
  lit = mix(lit, vec3(1.0, 0.92, 0.85), clamp(uHitFlash, 0.0, 0.75));
  gl_FragColor = vec4(lit, 1.0);
}
`;

const VFX_MESH_VS = `
attribute vec3 aPos;
attribute vec3 aNorm;
attribute vec2 aUv;
attribute vec4 aExtra; // (slot, kind, edgeDist, seed)

uniform mat4 uView;
uniform mat4 uProj;
uniform vec3 uCamPos;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform float uAge;
uniform float uScale;
uniform float uElevation;

varying vec2 vUv;
varying vec4 vExtra;
varying vec3 vWorldNorm;
varying vec3 vViewDir;
varying float vViewZ;

float vHash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  float kind = aExtra.y;
  vec3 wPos = aPos;
  vec3 wNorm = aNorm;

  if (kind > 0.5 && kind < 1.5) {
    // Procedural 3D spark shards flying outward around effect center
    float slot = aExtra.x;
    float h1 = vHash12(vec2(slot * 1.37, 13.7));
    float h2 = vHash12(vec2(slot * 2.91, 41.3));
    float h3 = vHash12(vec2(slot * 4.19, 73.1));
    float life = fract(uAge * (1.1 + 0.6 * h3) + h1 * 0.5);
    float theta = h1 * 6.283185 + uAge * 0.9;
    float phi = (h2 - 0.35) * 1.3;
    vec3 dir = normalize(vec3(cos(theta) * cos(phi), sin(phi) + 0.25, sin(theta) * cos(phi)) + vec3(1e-5));
    float dist = uScale * (0.2 + life * (0.65 + 0.45 * h3));
    vec3 center = dir * dist + vec3(0.0, uElevation - 0.3 * life * life, 0.0);
    float sz = uScale * (0.022 + 0.022 * h2) * (1.0 - life * 0.65);
    wPos = center + uCamRight * ((aUv.x - 0.5) * sz) + uCamUp * ((aUv.y - 0.5) * sz * 1.45);
    wNorm = normalize(uCamPos - wPos + vec3(1e-5));
  }

  vUv = aUv;
  vExtra = aExtra;
  vWorldNorm = normalize(wNorm + vec3(1e-5));
  vViewDir = normalize(uCamPos - wPos + vec3(1e-5));
  vec4 vp = uView * vec4(wPos, 1.0);
  vViewZ = -vp.z;
  gl_Position = uProj * vp;
}
`;

const VFX_MESH_FS = `${PRECISION_HDR}
uniform sampler2D uNoiseTex;
uniform sampler2D uReliefTex;
uniform sampler2D uFlowTex;
uniform sampler2D uDepthTex;
uniform vec2 uRes;
uniform float uNear;
uniform float uFar;
uniform float uContactRim;
uniform float uFlowStrength;
uniform float uAge;
uniform float uPower;
uniform float uTime;
uniform float uShaderMode;
uniform float uPassInk;
uniform float uGlowWeight;
uniform float uFresnelPow;
uniform float uDissolveSharp;
uniform float uNoiseSpeed;
uniform vec3 uCol0;
uniform vec3 uCol1;
uniform vec3 uCol2;
uniform vec3 uCol3;
uniform vec3 uCol4;
uniform vec3 uCol5;
uniform vec3 uCol6;

varying vec2 vUv;
varying vec4 vExtra;
varying vec3 vWorldNorm;
varying vec3 vViewDir;
varying float vViewZ;

float vSafePow(float b, float e) {
  return pow(max(b, 0.0001), e);
}

float vUnpackSceneZ(vec2 sUv) {
  vec3 enc = texture2D(uDepthTex, clamp(sUv, vec2(0.001), vec2(0.999))).rgb;
  float d01 = dot(enc, vec3(1.0, 1.0 / 255.0, 1.0 / 65025.0));
  return uNear + d01 * (uFar - uNear);
}

vec3 vTwoPhaseNoise(vec2 uvBase, float tSec, float flowStr) {
  vec2 flowVec = (texture2D(uFlowTex, fract(uvBase * 0.85)).rg * 2.0 - 1.0) * (flowStr * 0.30);
  float fT = tSec * 0.45;
  float p0 = fract(fT);
  float p1 = fract(fT + 0.5);
  float fBlend = abs(p0 * 2.0 - 1.0);
  vec3 a = texture2D(uNoiseTex, fract(uvBase + flowVec * p0)).rgb;
  vec3 b = texture2D(uNoiseTex, fract(uvBase + flowVec * p1)).rgb;
  return mix(a, b, fBlend);
}

vec3 vHexGrid(vec2 p) {
  vec2 r = vec2(1.0, 1.7320508);
  vec2 h = r * 0.5;
  vec2 a = mod(p, r) - h;
  vec2 b = mod(p - h, r) - h;
  vec2 gv = dot(a, a) < dot(b, b) ? a : b;
  float edge = 0.5 - max(abs(gv.x), dot(abs(gv), normalize(r)));
  return vec3(edge, p.x - gv.x, p.y - gv.y);
}

vec3 vPaletteRamp(float t) {
  float x = clamp(t, 0.0, 1.0) * 6.0;
  if (x < 1.0) return mix(uCol0, uCol1, x);
  if (x < 2.0) return mix(uCol1, uCol2, x - 1.0);
  if (x < 3.0) return mix(uCol2, uCol3, x - 2.0);
  if (x < 4.0) return mix(uCol3, uCol4, x - 3.0);
  if (x < 5.0) return mix(uCol4, uCol5, x - 4.0);
  return mix(uCol5, uCol6, x - 5.0);
}

float vEncodeBloom(float glow) {
  return 0.5 - 0.45 * clamp(glow, 0.0, 1.0);
}

void main() {
  if (uPower <= 0.005) discard;
  float kind = vExtra.y;
  float edgeDist = vExtra.z;
  vec3 N = normalize(vWorldNorm + vec3(1e-5));
  vec3 V = normalize(vViewDir + vec3(1e-5));
  float ndv = abs(dot(N, V));
  float fresnel = vSafePow(1.0 - ndv, uFresnelPow);

  // Depth-softened scene integration & luminous contact rim (DEPTH_FADE_GLSL)
  vec2 screenUv = gl_FragCoord.xy / max(uRes, vec2(1.0));
  float sceneZ = vUnpackSceneZ(screenUv);
  float depthDiff = max(0.0, sceneZ - vViewZ);
  float isNearSolid = step(0.001, depthDiff) * step(sceneZ, uFar - 1.0);
  float contactRim = (1.0 - smoothstep(0.0, 0.52, depthDiff)) * isNearSolid * uContactRim;
  float softDepthFade = smoothstep(0.0, 0.16, depthDiff);

  // Spark shards (Kind 1): crisp fiery embers rather than overexposed white squares
  if (kind > 0.5 && kind < 1.5) {
    if (uPassInk > 0.5) discard;
    vec2 spUv = (vUv - vec2(0.5)) * vec2(2.4, 1.8);
    float d = abs(spUv.x) + abs(spUv.y); // sharp diamond ember silhouette
    float m = exp(-d * 3.2) * smoothstep(1.15, 0.2, d) * uPower;
    if (m < 0.03) discard;
    vec3 sp = mix(vPaletteRamp(0.38), vPaletteRamp(0.86), smoothstep(0.65, 0.05, d)) * m * 0.72;
    gl_FragColor = vec4(sp, vEncodeBloom(clamp(m * uGlowWeight * 0.52, 0.0, 0.85)));
    return;
  }

  // Faithful Curved 3D Voxel-Extruded Pixel-Art Volume (Kind 4)
  // Pass 1 (uPassInk > 0.5): Solid opaque pixel-art body + 3D slice bevel shading (NO bloom markers, preserves dark outline!)
  // Pass 2 (uPassInk <= 0.5): Selective hot-core energy shimmer + K-85 bloom markers ONLY on blazing pixels!
  if (kind > 3.5) {
    float zf = vExtra.w; // -1.0 (back extrusion) .. +1.0 (front face)
    vec2 sampleUv = vUv;
    if (abs(uShaderMode - 2.0) < 0.5) {
      // mc_plasma_volumetric: subtle swirling heat distortion on pixel art
      vec2 dc = vUv - vec2(0.5);
      float ang = 0.06 * sin(uTime * 3.0 + length(dc) * 14.0);
      sampleUv = clamp(vUv + vec2(-dc.y, dc.x) * ang, vec2(0.002), vec2(0.998));
    }
    vec4 tex = texture2D(uReliefTex, sampleUv);
    if (tex.a < 0.08) discard;

    float lum = dot(tex.rgb, vec3(0.299, 0.587, 0.114));
    vec3 n1 = vTwoPhaseNoise(vUv * 2.2, uTime * uNoiseSpeed, uFlowStrength);
    vec3 n2 = vTwoPhaseNoise(vUv * 3.8 + vec2(0.31, 0.17), uTime * uNoiseSpeed * 0.8, uFlowStrength);

    if (uPassInk > 0.5) {
      // PASS 1: Solid crisp pixel-art 3D body with sculpted voxel side-wall bevel shading
      float sliceNorm = zf * 0.5 + 0.5; // 0 (back) .. 1 (front)
      float isFront = smoothstep(0.65, 0.95, zf);
      // Inner/back extrusion slices darken slightly toward palette shadow to give real 3D block thickness
      float bevelShade = mix(0.54, 0.90, sliceNorm);
      vec3 bodyCol = mix(mix(tex.rgb * bevelShade, uCol1 * 0.55, (1.0 - sliceNorm) * 0.35), tex.rgb, isFront);

      if (abs(uShaderMode - 1.0) < 0.5) {
        // mc_ink_gold: deepen dark/mid pixels into rich sumi ink
        float inkWeight = smoothstep(0.62, 0.22, lum);
        bodyCol = mix(bodyCol, mix(vec3(0.03, 0.025, 0.035), uCol1 * 0.28, 0.35), inkWeight * 0.72);
      } else if (abs(uShaderMode - 3.0) < 0.5) {
        // mc_hex_shield: overlay subtle luminous hex grid on pixel shield
        vec3 hx = vHexGrid(vUv * vec2(14.0, 14.0));
        float hexLine = smoothstep(0.09, 0.02, hx.x);
        bodyCol = mix(bodyCol, vPaletteRamp(0.75), hexLine * 0.32);
      } else if (abs(uShaderMode - 4.0) < 0.5) {
        // mc_magic_sigil: procedural concentric arcane ring & rotating rune accent on pixel volume
        vec2 sp = (vUv - vec2(0.5)) * 2.0;
        float sr = length(sp);
        float sa = sr > 0.0001 ? atan(sp.y, sp.x) : 0.0;
        float ringA = exp(-abs(sr - 0.78) * 26.0);
        float ringB = exp(-abs(sr - 0.48) * 24.0);
        float runes = step(0.45, sin(sa * 12.0 + uTime * 1.4)) * smoothstep(0.08, 0.02, abs(sr - 0.63));
        float star = smoothstep(0.06, 0.015, abs(sr - (0.56 + 0.11 * cos(sa * 6.0 - uTime * 0.9))));
        float sigilMask = clamp((ringA * 0.72 + ringB * 0.55 + runes * 0.62 + star * 0.58) * smoothstep(0.98, 0.86, sr), 0.0, 1.0);
        bodyCol = mix(bodyCol, vPaletteRamp(0.84), sigilMask * 0.42);
      } else if (abs(uShaderMode - 0.0) < 0.5) {
        // mc_energy_mesh: subtle 3D Fresnel rim sheen ONLY on bright regions, never washing dark outline
        bodyCol += vPaletteRamp(0.72) * fresnel * smoothstep(0.38, 0.85, lum) * 0.16;
      }

      // Luminous scene-intersection contact seam where 3D VFX meets MC blocks/dummy
      bodyCol += vPaletteRamp(0.86) * contactRim * 0.32;
      float outA = tex.a * mix(softDepthFade, 1.0, step(0.82, tex.a));
      if (outA < 0.05) discard;
      gl_FragColor = vec4(clamp(bodyCol, 0.0, 1.0), outA);
      return;
    }

    // PASS 2: Selective hot-core energy shimmer, burning dissolve rim, & contact-rim bloom markers
    if (zf < 0.35 && abs(zf) > 0.25) discard;
    float hotCore = smoothstep(0.46, 0.90, lum) * tex.a;
    float erodeEdge = smoothstep(0.18, 0.36, tex.a) * (1.0 - smoothstep(0.36, 0.78, tex.a)) * smoothstep(0.42, 0.82, n2.b) * uDissolveSharp;

    if (abs(uShaderMode - 1.0) < 0.5) {
      // mc_ink_gold: flowing gold contour veins & gold foil sparkles along bright regions
      float goldVein = exp(-abs(n1.g - 0.56) * 16.0) * smoothstep(0.22, 0.72, lum) * tex.a;
      float goldFoil = step(0.84, n2.b) * tex.a;
      float gm = clamp((hotCore * 0.75 + goldVein * 0.65 + goldFoil * 0.55 + contactRim * 0.6) * uPower, 0.0, 0.92);
      if (gm < 0.04) discard;
      vec3 gCol = mix(vec3(0.95, 0.62, 0.14), vec3(1.0, 0.94, 0.72), clamp(gm, 0.0, 1.0)) * gm * 0.36;
      gl_FragColor = vec4(gCol, vEncodeBloom(clamp(gm * uGlowWeight, 0.0, 0.92)));
      return;
    }

    float combinedHot = clamp(hotCore + erodeEdge * 0.55 + contactRim * 0.72, 0.0, 1.0);
    if (combinedHot < 0.04) discard;
    float shimmer = 0.78 + 0.38 * n1.g + 0.22 * fresnel;
    vec3 glowRgb = (tex.rgb * hotCore * shimmer * 0.24) + vPaletteRamp(0.88) * (erodeEdge * 0.22 + contactRim * 0.34);
    float mxG = max(glowRgb.r, max(glowRgb.g, glowRgb.b));
    if (mxG > 0.44) glowRgb *= 0.44 / mxG;
    float bloomAmt = clamp(combinedHot * (0.76 + 0.24 * n2.b) * uGlowWeight, 0.0, 0.92);
    gl_FragColor = vec4(glowRgb, vEncodeBloom(bloomAmt));
    return;
  }

  vec2 flowUv = vec2(vUv.x * 2.2 - uTime * uNoiseSpeed * 0.6, vUv.y * 1.4);
  vec3 n1 = texture2D(uNoiseTex, fract(flowUv)).rgb;
  vec3 n2 = texture2D(uNoiseTex, fract(flowUv * 1.8 + vec2(0.37, -uTime * 0.25))).rgb;

  float headCut = smoothstep(0.0, 0.12, vUv.x) * smoothstep(1.0, 0.72, vUv.x);
  float dissolve = smoothstep(0.62, 1.0, uAge) * (0.4 + 0.55 * uDissolveSharp);
  float mask = 0.0;
  float glow = 0.0;
  vec3 outCol = vec3(0.0);

  if (abs(uShaderMode - 1.0) < 0.5) {
    // mc_ink_gold dual-pass
    float brush = smoothstep(0.96, 0.18, edgeDist) * headCut;
    float ink = smoothstep(dissolve + 0.10, dissolve + 0.40, brush * (0.58 + 0.62 * n1.r));
    if (uPassInk > 0.5) {
      float aInk = clamp(ink * uPower * 0.94, 0.0, 0.96);
      if (aInk < 0.02) discard;
      vec3 inkRgb = mix(vec3(0.02, 0.02, 0.03), uCol1 * 0.22, fresnel * 0.45);
      gl_FragColor = vec4(inkRgb * aInk, aInk);
      return;
    }
    float goldIso = exp(-abs(n1.g - 0.58) * 18.0) * brush;
    float goldEdge = smoothstep(0.42, 0.86, edgeDist) * smoothstep(0.98, 0.76, edgeDist) * headCut;
    float goldFoil = step(0.84, n2.b) * brush;
    float gm = clamp((goldIso * 0.78 + goldEdge * 0.92 + goldFoil * 0.72) * uPower, 0.0, 0.95);
    if (gm < 0.02) discard;
    outCol = mix(vec3(0.92, 0.58, 0.12), vec3(1.0, 0.92, 0.68), clamp(gm * 0.65, 0.0, 1.0)) * gm * 0.88;
    glow = clamp(gm * uGlowWeight * 0.78, 0.0, 0.92);
    mask = gm;
  } else if (abs(uShaderMode - 2.0) < 0.5) {
    if (uPassInk > 0.5) discard;
    float swirl = n1.r * 0.55 + n2.g * 0.45;
    float shell = fresnel * 0.85 + smoothstep(0.52, 0.90, swirl) * 0.48;
    mask = clamp(shell * (1.0 - dissolve * 0.65) * uPower, 0.0, 0.92);
    outCol = vPaletteRamp(clamp(0.18 + swirl * 0.48 + fresnel * 0.36, 0.0, 0.92)) * mask;
    glow = clamp((fresnel * 0.72 + mask * 0.25) * uGlowWeight, 0.0, 0.92);
  } else if (abs(uShaderMode - 3.0) < 0.5) {
    if (uPassInk > 0.5) discard;
    vec3 hx = vHexGrid(vUv * vec2(12.0, 6.0));
    float hexLine = smoothstep(0.085, 0.015, hx.x);
    float scan = exp(-abs(fract(vUv.y - uTime * 0.35) - 0.5) * 14.0);
    float fpFade = smoothstep(0.14, 0.72, 1.0 - ndv);
    mask = clamp((hexLine * 0.72 + fresnel * 0.76 + scan * 0.38) * fpFade * uPower, 0.0, 0.92);
    outCol = vPaletteRamp(clamp(0.24 + hexLine * 0.38 + scan * 0.32, 0.0, 0.92)) * mask;
    glow = clamp((hexLine * 0.58 + fresnel * 0.52 + scan * 0.45) * uGlowWeight, 0.0, 0.92);
  } else if (abs(uShaderMode - 4.0) < 0.5) {
    if (uPassInk > 0.5) discard;
    vec2 p = (vUv - vec2(0.5)) * 2.0;
    float r = length(p);
    float a = r > 0.0001 ? atan(p.y, p.x) : 0.0;
    float g1 = smoothstep(0.0, 0.25, uAge);
    float g2 = smoothstep(0.12, 0.45, uAge);
    float r1 = exp(-abs(r - 0.88 * g1) * 28.0);
    float r2 = exp(-abs(r - 0.62 * g2) * 24.0);
    float r3 = exp(-abs(r - 0.36 * g1) * 26.0);
    float runes = step(0.45, sin(a * 12.0 + uTime * 1.4)) * smoothstep(0.09, 0.02, abs(r - 0.75 * g2));
    float star = smoothstep(0.06, 0.01, abs(r - (0.52 + 0.14 * cos(a * 6.0 - uTime * 0.9)) * g2));
    float sig = (r1 + r2 * 0.8 + r3 * 0.82 + runes * 0.68 + star * 0.72) * smoothstep(1.02, 0.92, r);
    mask = clamp(sig * (1.0 - dissolve * 0.55) * uPower, 0.0, 0.94);
    outCol = vPaletteRamp(clamp(0.28 + sig * 0.48, 0.0, 0.94)) * mask;
    glow = clamp(mask * uGlowWeight * 0.82, 0.0, 0.92);
  } else {
    if (uPassInk > 0.5) discard;
    // Razor-thin hot leading edge + rich saturated flame body + high-contrast noise streaks
    float sharpCore = exp(-abs(vUv.y - 0.16) * 26.0) * headCut;
    float trail = smoothstep(1.0, 0.18, edgeDist) * headCut * (0.36 + 0.78 * n1.g);
    float cracks = smoothstep(0.56, 0.88, n2.b) * trail;
    float body = smoothstep(dissolve, dissolve + 0.30, trail * (0.45 + 0.72 * n1.r));
    mask = clamp((sharpCore * 0.82 + body * 0.58 + cracks * 0.36 + fresnel * 0.20 * body) * uPower, 0.0, 0.92);
    float tone = clamp(0.08 + body * 0.42 + cracks * 0.22 + sharpCore * 0.46, 0.0, 0.95);
    outCol = vPaletteRamp(tone) * mask;
    glow = clamp((sharpCore * 0.92 + cracks * 0.48 + body * 0.14) * uGlowWeight, 0.0, 0.94);
  }

  // Hue-preserving LDR cap prevents 8-bit framebuffer clipping to flat white before post-fx (K-01)
  float mxCol = max(outCol.r, max(outCol.g, outCol.b));
  if (mxCol > 0.86) outCol *= 0.86 / mxCol;

  if (mask < 0.015 && glow < 0.015) discard;
  gl_FragColor = vec4(outCol, vEncodeBloom(glow));
}
`;

const PP_MAIN_FS = `${PRECISION_HDR}
uniform sampler2D uSceneTex;
uniform sampler2D uDepthTex;
uniform vec2 uTexel;
uniform vec2 uProjDiag; // (PROJ[0][0], PROJ[1][1])
uniform float uNear;
uniform float uFar;
uniform vec4 uAnchorAndTime; // (anchorCam.xyz, timeSec)
uniform vec4 uWorldUpInt;    // (worldUpCam.xyz, intensity)
uniform vec4 uWorldEastPeak; // (worldEastCam.xyz, peakPulse)
uniform vec3 uHotCol;
uniform vec3 uRimCol;
uniform vec3 uBloomTint;

// Feature switches & params packed into vec4s
uniform vec4 uLightCfg;   // (enabled, radius, intensity, scorch)
uniform vec4 uLightCfg2;  // (groundRing, nearFade, 0, 0)
uniform vec4 uOutlineCfg; // (enabled, strength, edgeThreshold, waveSpeed)
uniform vec4 uOutlineCfg2;// (rangeBlocks, desaturate, 0, 0)
uniform vec4 uDarkenCfg;  // (enabled, darken, pocketRadius, affectSky)
uniform vec4 uDarkenCfg2; // (edgeSoftness, 0, 0, 0)
uniform vec4 uWarpCfg;    // (enabled, mode, strength, radius)
uniform vec4 uWarpCfg2;   // (chromatic, 0, 0, 0)
uniform vec4 uImpactCfg;  // (enabled, strength, threshold, radialLines)

varying vec2 vUv;

float vSafePow(float b, float e) {
  return pow(max(b, 0.0001), e);
}

float vHash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float vNoise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(vHash12(i), vHash12(i + vec2(1.0, 0.0)), u.x),
    mix(vHash12(i + vec2(0.0, 1.0)), vHash12(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float unpackDepthZ(vec2 sUv) {
  vec3 enc = texture2D(uDepthTex, clamp(sUv, vec2(0.001), vec2(0.999))).rgb;
  float d01 = dot(enc, vec3(1.0, 1.0 / 255.0, 1.0 / 65025.0));
  return uNear + d01 * (uFar - uNear);
}

vec3 reconstructViewPos(vec2 sUv, float vz) {
  vec2 ndc = sUv * 2.0 - 1.0;
  return vec3(ndc.x / max(abs(uProjDiag.x), 0.001) * vz, ndc.y / max(abs(uProjDiag.y), 0.001) * vz, -vz);
}

float decodeBloom(float a) {
  float inBand = step(0.03, a) * step(a, 0.52);
  return clamp((0.5 - a) / 0.45, 0.0, 1.0) * inBand;
}

void main() {
  vec4 raw = texture2D(uSceneTex, vUv);
  float entityBloom = decodeBloom(raw.a);
  float intensity = uWorldUpInt.w;
  float tSec = uAnchorAndTime.w;
  float peakPulse = uWorldEastPeak.w;

  if (intensity <= 0.001) {
    gl_FragColor = vec4(raw.rgb, entityBloom);
    return;
  }

  float viewZ = unpackDepthZ(vUv);
  bool isSky = viewZ >= (uFar - 0.5);
  bool isFP = (!isSky) && (viewZ < 0.22); // K-99 first-person exemption

  vec3 viewPos = reconstructViewPos(vUv, viewZ);
  vec3 skUp = normalize(uWorldUpInt.xyz + vec3(0.0, 0.0001, 0.0));
  vec3 skEast = normalize(uWorldEastPeak.xyz + vec3(0.0001, 0.0, 0.0));
  vec3 skSouth = normalize(cross(skEast, skUp));
  vec3 rel = viewPos - uAnchorAndTime.xyz;
  vec3 localPos = vec3(dot(rel, skEast), dot(rel, skUp), dot(rel, skSouth));
  float dist3D = length(localPos);

  float worldNormY = 1.0;
  if (!isSky && !isFP) {
    float zR = unpackDepthZ(vUv + vec2(uTexel.x, 0.0));
    float zU = unpackDepthZ(vUv + vec2(0.0, uTexel.y));
    vec3 pR = reconstructViewPos(vUv + vec2(uTexel.x, 0.0), zR);
    vec3 pU = reconstructViewPos(vUv + vec2(0.0, uTexel.y), zU);
    vec3 nC = cross(pR - viewPos, pU - viewPos);
    if (dot(nC, nC) > 0.000001) {
      worldNormY = abs(dot(normalize(nC), skUp));
    }
  }

  vec3 color = raw.rgb;
  float emitCov = entityBloom;

  // Stage A: Space warp
  if (uWarpCfg.x > 0.5 && !isFP) {
    float wRad = uWarpCfg.w;
    float wStr = uWarpCfg.z * intensity;
    float fall = smoothstep(wRad, 0.3, dist3D);
    if (fall > 0.005) {
      vec2 wOff = vec2(0.0);
      if (abs(uWarpCfg.y - 1.0) < 0.5) {
        float ring = exp(-abs(dist3D - fract(tSec * 0.85) * wRad) * 2.4);
        wOff = normalize(vUv - vec2(0.5) + vec2(0.0001)) * ring * 0.015 * wStr;
      } else if (abs(uWarpCfg.y - 2.0) < 0.5) {
        vec2 d2 = vUv - vec2(0.5);
        wOff = vec2(-d2.y, d2.x) * 0.02 * wStr * fall;
      } else {
        float nW = vNoise2(vUv * 16.0 + vec2(0.0, -tSec * 2.8)) - 0.5;
        wOff = vec2(nW, nW * 0.7) * 0.012 * wStr * fall;
      }
      vec2 sUv = clamp(vUv + wOff, vec2(0.002), vec2(0.998));
      float zTest = unpackDepthZ(sUv);
      if (abs(zTest - viewZ) < 1.2 || isSky) {
        vec2 cOff = wOff * uWarpCfg2.x * 0.55;
        color.r = texture2D(uSceneTex, clamp(sUv + cOff, vec2(0.002), vec2(0.998))).r;
        color.g = texture2D(uSceneTex, sUv).g;
        color.b = texture2D(uSceneTex, clamp(sUv - cOff, vec2(0.002), vec2(0.998))).b;
      }
    }
  }

  // Stage B: Spatial frontier darkening
  if (uDarkenCfg.x > 0.5 && !isFP) {
    float darkAmt = uDarkenCfg.y * intensity;
    float soft = clamp(uDarkenCfg2.x, 0.05, 1.0);
    float innerR = uDarkenCfg.z * (1.0 - soft * 0.65);
    float outerR = max(innerR + 0.08, uDarkenCfg.z + soft * 4.5);
    float pocket = isSky ? 0.0 : smoothstep(outerR, innerR, dist3D);
    float dMask = (isSky ? uDarkenCfg.w : (1.0 - pocket));
    float selfLit = max(entityBloom, smoothstep(0.84, 1.0, max(color.r, max(color.g, color.b))));
    dMask *= (1.0 - selfLit * 0.85);
    vec3 darkCol = mix(color * (1.0 - darkAmt), color * uRimCol * (1.0 - darkAmt * 0.5), 0.3);
    color = mix(color, darkCol, clamp(dMask, 0.0, 0.9));
  }

  // Stage C: Depth-reconstructed local terrain light + upward-only scorch & ground ring (K-03 / K-122)
  if (uLightCfg.x > 0.5 && !isSky && !isFP) {
    float rad = uLightCfg.y;
    float lInt = uLightCfg.z * intensity;
    float nearFade = smoothstep(0.22, max(uLightCfg2.y, 0.4), viewZ);
    float att = vSafePow(clamp(1.0 - dist3D / rad, 0.0, 1.0), 1.8) * nearFade;
    float isGreen = clamp(color.g - max(color.r, color.b), 0.0, 1.0);
    vec3 safeBase = mix(color, vec3(dot(color, vec3(0.3, 0.55, 0.15))), isGreen * 0.45);
    color += (safeBase * 0.55 + vec3(0.45)) * uHotCol * att * lInt * 0.55;

    float upMask = smoothstep(0.58, 0.88, worldNormY) * smoothstep(1.35, 0.18, abs(localPos.y));
    float rXZ = length(localPos.xz);
    float scorch = uLightCfg.w * upMask * smoothstep(rad * 0.62, 0.25, rXZ) * intensity;
    float crack = vNoise2(localPos.xz * 3.0);
    color = mix(color, color * 0.34 + uHotCol * smoothstep(0.62, 0.88, crack) * 0.55, scorch * 0.72);

    float ringP = exp(-abs(rXZ - fract(tSec * 0.75) * rad * 0.85) * 3.8) * upMask * uLightCfg2.x * intensity;
    color += uBloomTint * ringP * 0.75;
    emitCov = max(emitCov, clamp(ringP * 0.85 + att * lInt * 0.26, 0.0, 1.0));
  }

  // Stage D: Inverse-depth 2nd-derivative molten contour outline (K-123)
  if (uOutlineCfg.x > 0.5 && !isSky && !isFP && dist3D < uOutlineCfg2.x) {
    float invC = 1.0 / max(viewZ, 0.25);
    float invL = 1.0 / max(unpackDepthZ(vUv - vec2(uTexel.x, 0.0)), 0.25);
    float invR = 1.0 / max(unpackDepthZ(vUv + vec2(uTexel.x, 0.0)), 0.25);
    float invD = 1.0 / max(unpackDepthZ(vUv - vec2(0.0, uTexel.y)), 0.25);
    float invU = 1.0 / max(unpackDepthZ(vUv + vec2(0.0, uTexel.y)), 0.25);
    float lap = abs(invL + invR + invD + invU - 4.0 * invC) * viewZ;
    float thr = uOutlineCfg.z;
    float edge = smoothstep(thr, thr * 1.9, lap);
    float wave = 0.55 + 0.45 * sin(dist3D * 1.4 - tSec * uOutlineCfg.w);
    float rFade = smoothstep(uOutlineCfg2.x, 2.0, dist3D);
    float ol = edge * wave * rFade * uOutlineCfg.y * intensity;
    float gray = dot(color, vec3(0.299, 0.587, 0.114));
    color = mix(color, vec3(gray) * 0.42, uOutlineCfg2.y * rFade * intensity * 0.55);
    color += uHotCol * ol * 1.1;
    emitCov = max(emitCov, clamp(ol * 0.85, 0.0, 1.0));
  }

  // Stage E: Peak-only impact frame (T-90)
  if (uImpactCfg.x > 0.5 && peakPulse > 0.02) {
    float impStr = uImpactCfg.y * peakPulse * intensity;
    float lum = dot(color, vec3(0.299, 0.587, 0.114));
    float bw = step(uImpactCfg.z, lum);
    vec2 dc = vUv - vec2(0.5);
    float dcLen = length(dc);
    float ang = dcLen > 0.0001 ? atan(dc.y, dc.x) : 0.0;
    float rays = smoothstep(0.72, 0.96, sin(ang * 28.0 + tSec * 12.0)) * smoothstep(0.22, 0.70, dcLen) * uImpactCfg.w;
    vec3 impCol = mix(vec3(0.04), vec3(0.95), clamp(bw + rays * 0.45, 0.0, 1.0));
    color = mix(color, impCol, impStr * 0.55);
  }

  gl_FragColor = vec4(color, clamp(emitCov, 0.0, 1.0));
}
`;

const PP_EXTRACT_FS = `${PRECISION_HDR}
uniform sampler2D uTex;
uniform vec2 uTexel;
uniform float uThreshold;
uniform float uTintMix;
uniform vec3 uBloomTint;
varying vec2 vUv;

vec3 sampleTap(vec2 p) {
  vec4 s = texture2D(uTex, clamp(p, vec2(0.001), vec2(0.999)));
  float w = smoothstep(uThreshold * 0.55, uThreshold + 0.35, s.a) * s.a;
  vec3 c = s.rgb * w;
  float mx = max(c.r, max(c.g, c.b));
  if (mx > 0.95) c *= 0.95 / mx;
  return c;
}

void main() {
  vec2 hp = uTexel * 0.5;
  vec3 s0 = sampleTap(vUv + vec2(-hp.x, -hp.y));
  vec3 s1 = sampleTap(vUv + vec2( hp.x, -hp.y));
  vec3 s2 = sampleTap(vUv + vec2(-hp.x,  hp.y));
  vec3 s3 = sampleTap(vUv + vec2( hp.x,  hp.y));
  vec3 avg = (s0 + s1 + s2 + s3) * 0.25;
  vec3 hi = max(max(s0, s1), max(s2, s3));
  vec3 col = mix(avg, hi, 0.75);
  float lum = max(col.r, max(col.g, col.b));
  vec3 tinted = mix(col, uBloomTint * lum, clamp(uTintMix * 0.85, 0.0, 0.95));
  gl_FragColor = vec4(tinted, 1.0);
}
`;

const PP_BLUR_FS = `${PRECISION_HDR}
uniform sampler2D uTex;
uniform vec2 uStep;
varying vec2 vUv;
void main() {
  vec3 sum = texture2D(uTex, vUv).rgb * 0.227027;
  sum += (texture2D(uTex, clamp(vUv + uStep * 1.384615, vec2(0.001), vec2(0.999))).rgb +
          texture2D(uTex, clamp(vUv - uStep * 1.384615, vec2(0.001), vec2(0.999))).rgb) * 0.316216;
  sum += (texture2D(uTex, clamp(vUv + uStep * 3.230769, vec2(0.001), vec2(0.999))).rgb +
          texture2D(uTex, clamp(vUv - uStep * 3.230769, vec2(0.001), vec2(0.999))).rgb) * 0.070270;
  gl_FragColor = vec4(sum, 1.0);
}
`;

const PP_COMPOSE_FS = `${PRECISION_HDR}
uniform sampler2D uSceneTex;
uniform sampler2D uMainTex;
uniform sampler2D uBloomTex;
uniform sampler2D uDepthTex;
uniform float uBloomGain;
uniform float uShoulder;
uniform float uDebugPass; // 0=final, 1=mesh_only, 2=bloom_extract, 3=depth
uniform float uPostEnabled;
uniform float uNear;
uniform float uFar;
varying vec2 vUv;

void main() {
  if (abs(uDebugPass - 1.0) < 0.5) {
    gl_FragColor = vec4(texture2D(uSceneTex, vUv).rgb, 1.0);
    return;
  }
  if (abs(uDebugPass - 2.0) < 0.5) {
    vec3 b = texture2D(uBloomTex, vUv).rgb * 1.8;
    gl_FragColor = vec4(b, 1.0);
    return;
  }
  if (abs(uDebugPass - 3.0) < 0.5) {
    vec3 enc = texture2D(uDepthTex, vUv).rgb;
    float d01 = dot(enc, vec3(1.0, 1.0 / 255.0, 1.0 / 65025.0));
    float vz = uNear + d01 * (uFar - uNear);
    float vis = 1.0 - clamp(vz / 24.0, 0.0, 1.0);
    vec3 col = vec3(vis);
    if (vz < 0.22) col = vec3(0.25, 0.92, 0.96); // Highlight K-99 FP exemption zone
    gl_FragColor = vec4(col, 1.0);
    return;
  }

  if (uPostEnabled < 0.5) {
    gl_FragColor = vec4(texture2D(uSceneTex, vUv).rgb, 1.0);
    return;
  }

  vec3 baseCol = texture2D(uMainTex, vUv).rgb;
  vec3 bloomCol = texture2D(uBloomTex, vUv).rgb * (uBloomGain * 0.34);
  // Safe-add attenuates bloom where baseCol is already bright (K-47)
  vec3 hdr = baseCol + bloomCol * (vec3(1.0) - baseCol * 0.58);
  // Hue-preserving asymptotic Reinhard shoulder prevents >1.0 white clipping (K-01 / K-47)
  float mx = max(hdr.r, max(hdr.g, hdr.b));
  float sh = clamp(uShoulder, 0.35, 0.92);
  vec3 finalCol = hdr;
  if (mx > sh) {
    float over = mx - sh;
    float comp = sh + (1.0 - sh) * (over / (over + (1.0 - sh) * 1.45));
    finalCol = hdr * (comp / mx);
    float coreWhiten = smoothstep(1.45, 2.8, mx) * 0.18;
    finalCol = mix(finalCol, vec3(comp), coreWhiten);
  }
  gl_FragColor = vec4(clamp(finalCol, 0.0, 1.0), 1.0);
}
`;

// @section stage3d_class | 实时 WebGL1 三维体素舞台与五通道后处理渲染器
export class Stage3D {
  constructor(canvas, deps = {}) {
    this.canvas = canvas;
    this._deps = {
      bakeSeamlessNoiseRgba: deps.bakeSeamlessNoiseRgba || null,
      bakeSeamlessCurlFlowmapRgba: deps.bakeSeamlessCurlFlowmapRgba || null,
      buildLayerPreviewMeshes: deps.buildLayerPreviewMeshes || null,
      buildSparkShardsPreviewMesh: deps.buildSparkShardsPreviewMesh || null
    };
    this.onContextLost = typeof deps.onContextLost === "function" ? deps.onContextLost : null;
    this.onContextRestored = typeof deps.onContextRestored === "function" ? deps.onContextRestored : null;

    this.errors = [];
    this.ok = false;
    this._destroyed = false;
    this._contextLost = false;
    this.scene = null;
    this.layerMeshes = [];
    this._layerGeoSig = "";
    this._layerMeshesBuilt = false;
    this.progs = null;
    this._locs = null;
    this.fbos = null;
    this.fboSize = null;
    this.quadBuf = null;
    this.arenaGpu = null;
    this.dummyGpu = null;
    this.fpArmGpu = null;
    this.sparksGpu = null;
    this.noiseTex = null;
    this.flowTex = null;
    this.reliefTex = null;
    this._reliefTexSize = null;
    this._reliefMergeBuf = null;
    this._evtAbort = null;

    this.options = {
      cameraMode: "third",
      mcEnv: "dusk_ruins",
      debugPass: "final",
      postfxEnabled: true
    };
    this.orbit = { yaw: 0.52, pitch: 0.34, dist: 6.8 };
    this._dragging = false;
    this._lastPtr = { x: 0, y: 0 };
    this._near = 0.08;
    this._far = 48.0;
    this._lastReliefFrame = -1;
    this._lastReliefRenderRef = null;

    if (!this._deps.bakeSeamlessNoiseRgba || !this._deps.bakeSeamlessCurlFlowmapRgba ||
        !this._deps.buildLayerPreviewMeshes || !this._deps.buildSparkShardsPreviewMesh) {
      this.errors.push("MC 3D SDK modules not loaded");
      return;
    }

    const glOpts = { alpha: false, antialias: true, preserveDrawingBuffer: true };
    this.gl =
      canvas?.getContext("webgl", glOpts) ||
      canvas?.getContext("experimental-webgl", glOpts) ||
      null;

    if (!this.gl) {
      this.errors.push("WebGL context unavailable");
      return;
    }

    if (this._initGpuState()) {
      this._bindEvents();
    }
  }

  static async create(canvas, opts = {}) {
    const deps = await loadStage3DDeps();
    return new Stage3D(canvas, { ...deps, ...opts });
  }

  // @section release_gpu_resources | 释放当前上下文全部着色器缓冲与纹理
  _releaseGpuResources() {
    const gl = this.gl;
    if (gl && !gl.isContextLost()) {
      this._disposeLayerMeshes();
      this._disposeStaticGeo(this.arenaGpu);
      this._disposeStaticGeo(this.dummyGpu);
      this._disposeStaticGeo(this.fpArmGpu);
      this._disposeStaticGeo(this.sparksGpu);
      if (this.quadBuf) gl.deleteBuffer(this.quadBuf);
      if (this.noiseTex) gl.deleteTexture(this.noiseTex);
      if (this.flowTex) gl.deleteTexture(this.flowTex);
      if (this.reliefTex) gl.deleteTexture(this.reliefTex);
      if (this.fbos) {
        for (const k of Object.keys(this.fbos)) this._deleteFbo(this.fbos[k]);
      }
      if (this.progs) {
        for (const prog of Object.values(this.progs)) {
          if (prog) gl.deleteProgram(prog);
        }
      }
    }
    this.layerMeshes = [];
    this._layerGeoSig = "";
    this._layerMeshesBuilt = false;
    this.arenaGpu = null;
    this.dummyGpu = null;
    this.fpArmGpu = null;
    this.sparksGpu = null;
    this.quadBuf = null;
    this.noiseTex = null;
    this.flowTex = null;
    this.reliefTex = null;
    this._reliefTexSize = null;
    this._lastReliefFrame = -1;
    this._lastReliefRenderRef = null;
    this.fbos = null;
    this.fboSize = null;
    this.progs = null;
    this._locs = null;
  }

  // @section init_gpu_state | 初始化着色器静态网格纹理与离屏缓冲
  _initGpuState() {
    this.errors = [];
    this._releaseGpuResources();
    if (!this.gl || this.gl.isContextLost()) {
      this.errors.push("WebGL context lost");
      this.ok = false;
      return false;
    }
    this._initPrograms();
    const allProgsOk = this.progs && Object.values(this.progs).every(Boolean);
    if (!allProgsOk || this.errors.length > 0) {
      this._releaseGpuResources();
      this.ok = false;
      return false;
    }
    this._initStaticBuffers();
    this._initTextures();
    const fbosOk = this._initFbos(this.canvas.width || 384, this.canvas.height || 384);
    if (!fbosOk || this.errors.length > 0) {
      this._releaseGpuResources();
      this.ok = false;
      return false;
    }
    this.ok = true;
    return true;
  }

  getCompileStatus() {
    return {
      ok: this.ok && !this._contextLost && !this._destroyed && this.errors.length === 0,
      errors: [...this.errors],
      backend: this.gl ? "webgl1" : "none"
    };
  }

  _compileShader(type, src, label) {
    const gl = this.gl;
    if (!gl || gl.isContextLost()) return null;
    const sh = gl.createShader(type);
    if (!sh) {
      this.errors.push(`[${label}] Failed to allocate shader`);
      return null;
    }
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh) || "Unknown compile error";
      this.errors.push(`[${label}] ${log}`);
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  _linkProgram(vsSrc, fsSrc, label) {
    const gl = this.gl;
    if (!gl || gl.isContextLost()) return null;
    const vs = this._compileShader(gl.VERTEX_SHADER, vsSrc, `${label}.vs`);
    const fs = this._compileShader(gl.FRAGMENT_SHADER, fsSrc, `${label}.fs`);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      return null;
    }
    const prog = gl.createProgram();
    if (!prog) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      this.errors.push(`[${label}.link] Failed to allocate program`);
      return null;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      this.errors.push(`[${label}.link] ${gl.getProgramInfoLog(prog) || "Link failed"}`);
      gl.deleteProgram(prog);
      return null;
    }
    return prog;
  }

  // @section cache_program_locations | 预查询并缓存着色器属性与统一变量位置
  _cacheProgramLocations(prog, attribs, uniforms) {
    if (!prog || !this.gl) return null;
    const gl = this.gl;
    const a = {};
    const u = {};
    for (const name of attribs) a[name] = gl.getAttribLocation(prog, name);
    for (const name of uniforms) u[name] = gl.getUniformLocation(prog, name);
    return { a, u };
  }

  // @section init_programs | 编译链接全部三维与后处理着色器程序
  _initPrograms() {
    this.progs = {
      sky: this._linkProgram(QUAD_VS, SKY_FS, "sky"),
      depth: this._linkProgram(VOXEL_DEPTH_VS, VOXEL_DEPTH_FS, "voxel_depth"),
      voxel: this._linkProgram(VOXEL_COLOR_VS, VOXEL_COLOR_FS, "voxel_color"),
      vfx: this._linkProgram(VFX_MESH_VS, VFX_MESH_FS, "vfx_mesh"),
      ppMain: this._linkProgram(QUAD_VS, PP_MAIN_FS, "pp_main"),
      ppExtract: this._linkProgram(QUAD_VS, PP_EXTRACT_FS, "pp_extract"),
      ppBlur: this._linkProgram(QUAD_VS, PP_BLUR_FS, "pp_blur"),
      ppCompose: this._linkProgram(QUAD_VS, PP_COMPOSE_FS, "pp_compose")
    };
    const vfxLocs = this._cacheProgramLocations(
      this.progs.vfx,
      ["aPos", "aNorm", "aUv", "aExtra"],
      [
        "uView", "uProj", "uCamPos", "uCamRight", "uCamUp",
        "uAge", "uPower", "uTime", "uScale", "uElevation",
        "uShaderMode", "uPassInk", "uGlowWeight", "uFresnelPow",
        "uDissolveSharp", "uNoiseSpeed", "uContactRim", "uFlowStrength",
        "uRes", "uNear", "uFar",
        "uCol0", "uCol1", "uCol2", "uCol3", "uCol4", "uCol5", "uCol6",
        "uNoiseTex", "uReliefTex", "uFlowTex", "uDepthTex"
      ]
    );
    if (vfxLocs) {
      vfxLocs.u.cols = [
        vfxLocs.u.uCol0, vfxLocs.u.uCol1, vfxLocs.u.uCol2, vfxLocs.u.uCol3,
        vfxLocs.u.uCol4, vfxLocs.u.uCol5, vfxLocs.u.uCol6
      ];
    }
    this._locs = {
      sky: this._cacheProgramLocations(this.progs.sky, ["aPos"], ["uSkyTop", "uSkyBot"]),
      depth: this._cacheProgramLocations(this.progs.depth, ["aPos"], ["uModel", "uView", "uProj", "uNear", "uFar"]),
      voxel: this._cacheProgramLocations(
        this.progs.voxel,
        ["aPos", "aNorm", "aCol", "aUv"],
        ["uModel", "uView", "uProj", "uSunDir", "uSunCol", "uAmbient", "uHitFlash"]
      ),
      vfx: vfxLocs,
      ppMain: this._cacheProgramLocations(
        this.progs.ppMain,
        ["aPos"],
        [
          "uSceneTex", "uDepthTex", "uTexel", "uProjDiag", "uNear", "uFar",
          "uAnchorAndTime", "uWorldUpInt", "uWorldEastPeak",
          "uHotCol", "uRimCol", "uBloomTint",
          "uLightCfg", "uLightCfg2", "uOutlineCfg", "uOutlineCfg2",
          "uDarkenCfg", "uDarkenCfg2", "uWarpCfg", "uWarpCfg2", "uImpactCfg"
        ]
      ),
      ppExtract: this._cacheProgramLocations(
        this.progs.ppExtract,
        ["aPos"],
        ["uTex", "uTexel", "uThreshold", "uTintMix", "uBloomTint"]
      ),
      ppBlur: this._cacheProgramLocations(this.progs.ppBlur, ["aPos"], ["uTex", "uStep"]),
      ppCompose: this._cacheProgramLocations(
        this.progs.ppCompose,
        ["aPos"],
        ["uSceneTex", "uMainTex", "uBloomTex", "uDepthTex", "uBloomGain", "uShoulder", "uDebugPass", "uPostEnabled", "uNear", "uFar"]
      )
    };
  }

  _uploadStaticGeo(geo) {
    const gl = this.gl;
    const makeBuf = (data, target = gl.ARRAY_BUFFER) => {
      const b = gl.createBuffer();
      gl.bindBuffer(target, b);
      gl.bufferData(target, data, gl.STATIC_DRAW);
      return b;
    };
    return {
      pos: makeBuf(geo.positions),
      norm: makeBuf(geo.normals),
      col: geo.colors ? makeBuf(geo.colors) : null,
      uv: makeBuf(geo.uvs),
      extra: geo.extras ? makeBuf(geo.extras) : null,
      idx: makeBuf(geo.indices, gl.ELEMENT_ARRAY_BUFFER),
      indexCount: geo.indexCount
    };
  }

  _disposeStaticGeo(gpu) {
    if (!gpu || !this.gl) return;
    const gl = this.gl;
    if (gpu.pos) gl.deleteBuffer(gpu.pos);
    if (gpu.norm) gl.deleteBuffer(gpu.norm);
    if (gpu.col) gl.deleteBuffer(gpu.col);
    if (gpu.uv) gl.deleteBuffer(gpu.uv);
    if (gpu.extra) gl.deleteBuffer(gpu.extra);
    if (gpu.idx) gl.deleteBuffer(gpu.idx);
  }

  _initStaticBuffers() {
    const gl = this.gl;
    this.quadBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    this.arenaGpu = this._uploadStaticGeo(buildVoxelArenaGeometry());
    this.dummyGpu = this._uploadStaticGeo(buildDummyGeometry());
    this.fpArmGpu = this._uploadStaticGeo(buildFirstPersonArmGeometry());
    this.sparksGpu = this._uploadStaticGeo(this._deps.buildSparkShardsPreviewMesh(48));
  }

  // @section init_textures | 初始化无缝噪声流场与像素浮雕动态纹理
  _initTextures() {
    const gl = this.gl;
    const noiseRgba = this._deps.bakeSeamlessNoiseRgba(256, 1337);
    this.noiseTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.noiseTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 256, 0, gl.RGBA, gl.UNSIGNED_BYTE, noiseRgba);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);

    // Seamless 2D Curl-Noise Flowmap texture (RG=curl velocity, B=magnitude, A=255)
    const flowRgba = this._deps.bakeSeamlessCurlFlowmapRgba(256, 2048);
    this.flowTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.flowTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 256, 0, gl.RGBA, gl.UNSIGNED_BYTE, flowRgba);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);

    // Dynamic 128x128 texture for baked pixel-art frames
    this.reliefTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.reliefTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    this._reliefTexSize = { w: 1, h: 1 };
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  // @section create_fbo | 创建离屏帧缓冲并在不完整时立即释放
  _createFbo(w, h, withDepth = false, filter = null) {
    const gl = this.gl;
    if (!gl || gl.isContextLost()) return null;
    const tex = gl.createTexture();
    const f = filter || gl.LINEAR;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);

    let depthRb = null;
    if (withDepth) {
      depthRb = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, depthRb);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, w, h);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthRb);
    }

    const obj = { fbo, tex, depthRb, w, h };
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!tex || !fbo || (withDepth && !depthRb) || status !== gl.FRAMEBUFFER_COMPLETE) {
      this.errors.push(`[fbo] Incomplete framebuffer (${status})`);
      this._deleteFbo(obj);
      return null;
    }

    return obj;
  }

  _deleteFbo(obj) {
    if (!obj || !this.gl) return;
    if (obj.fbo) this.gl.deleteFramebuffer(obj.fbo);
    if (obj.tex) this.gl.deleteTexture(obj.tex);
    if (obj.depthRb) this.gl.deleteRenderbuffer(obj.depthRb);
  }

  // @section init_fbos | 初始化或重建全部后处理离屏帧缓冲
  _initFbos(w, h) {
    const gl = this.gl;
    if (!gl || gl.isContextLost()) {
      this.fbos = null;
      this.fboSize = null;
      this.ok = false;
      return false;
    }
    const W = Math.max(64, w | 0);
    const H = Math.max(64, h | 0);
    const qW = Math.max(32, Math.floor(W / 4));
    const qH = Math.max(32, Math.floor(H / 4));

    if (this.fbos) {
      for (const k of Object.keys(this.fbos)) this._deleteFbo(this.fbos[k]);
      this.fbos = null;
    }

    const specs = [
      ["depth", W, H, true, gl.NEAREST],
      ["scene", W, H, true, gl.LINEAR],
      ["ppMain", W, H, false, gl.LINEAR],
      ["ppExtract", qW, qH, false, gl.LINEAR],
      ["ppBlurH", qW, qH, false, gl.LINEAR],
      ["ppBlurV", qW, qH, false, gl.LINEAR]
    ];
    const next = {};
    for (const [key, fw, fh, withDepth, filter] of specs) {
      const created = this._createFbo(fw, fh, withDepth, filter);
      if (!created) {
        for (const prev of Object.values(next)) this._deleteFbo(prev);
        this.fbos = null;
        this.fboSize = null;
        this.ok = false;
        return false;
      }
      next[key] = created;
    }

    this.fboSize = { W, H, qW, qH };
    this.fbos = next;
    return true;
  }

  // @section bind_events | 绑定轨道拖拽滚轮缩放与上下文丢失监听
  _bindEvents() {
    if (this._evtAbort) this._evtAbort.abort();
    const ctrl = new AbortController();
    this._evtAbort = ctrl;
    const sig = ctrl.signal;

    this.canvas.addEventListener("pointerdown", e => {
      this._dragging = true;
      this._lastPtr = { x: e.clientX, y: e.clientY };
      this.canvas.setPointerCapture?.(e.pointerId);
    }, { signal: sig });

    this.canvas.addEventListener("pointermove", e => {
      if (!this._dragging) return;
      const dx = e.clientX - this._lastPtr.x;
      const dy = e.clientY - this._lastPtr.y;
      this._lastPtr = { x: e.clientX, y: e.clientY };
      this.orbit.yaw -= dx * 0.012;
      this.orbit.pitch = clamp(this.orbit.pitch + dy * 0.01, -0.25, 1.35);
    }, { signal: sig });

    const endDrag = () => { this._dragging = false; };
    this.canvas.addEventListener("pointerup", endDrag, { signal: sig });
    this.canvas.addEventListener("pointercancel", endDrag, { signal: sig });
    this.canvas.addEventListener("lostpointercapture", endDrag, { signal: sig });

    this.canvas.addEventListener("wheel", e => {
      e.preventDefault();
      this.orbit.dist = clamp(this.orbit.dist + e.deltaY * 0.006, 2.2, 16.0);
    }, { passive: false, signal: sig });

    this.canvas.addEventListener("webglcontextlost", e => {
      e.preventDefault();
      this._contextLost = true;
      this.ok = false;
      this._dragging = false;
      this.layerMeshes = [];
      this._layerGeoSig = "";
      this._layerMeshesBuilt = false;
      this.fbos = null;
      this.fboSize = null;
      this.progs = null;
      this._locs = null;
      this._reliefTexSize = null;
      this.onContextLost?.();
    }, { signal: sig });

    this.canvas.addEventListener("webglcontextrestored", () => {
      if (this._destroyed) return;
      this._contextLost = false;
      this._lastReliefFrame = -1;
      this._lastReliefRenderRef = null;
      if (this._initGpuState() && this.scene) {
        this.setScene(this.scene);
      }
      this.onContextRestored?.();
    }, { signal: sig });
  }

  setOptions(partial) {
    Object.assign(this.options, partial || {});
  }

  _disposeLayerMeshes() {
    if (!this.gl) {
      this.layerMeshes = [];
      this._layerMeshesBuilt = false;
      return;
    }
    for (const item of this.layerMeshes) {
      this._disposeStaticGeo(item.gpu);
    }
    this.layerMeshes = [];
    this._layerMeshesBuilt = false;
  }

  // @section compute_layer_geo_signature | 计算图层几何签名以跳过纯后处理网格重建
  _computeLayerGeoSignature(compiledScene) {
    if (!compiledScene || !Array.isArray(compiledScene.layers)) return "";
    const parts = compiledScene.layers.map((layer, idx) => {
      const sp = layer?.mcShader?.params || {};
      const geoParams = {
        scaleBlocks: sp.scaleBlocks ?? null,
        curvature: sp.curvature ?? null,
        extrudeDepth: sp.extrudeDepth ?? null,
        tiltPitch: sp.tiltPitch ?? null,
        tiltRoll: sp.tiltRoll ?? null,
        elevation: sp.elevation ?? null,
        meshMode: sp.meshMode ?? null
      };
      const base = {
        idx,
        id: layer?.id ?? "",
        kind: layer?.kind ?? "",
        meshMode: layer?.meshMode ?? "",
        geoParams
      };
      if (idx > 0) {
        const d = layer?.data;
        if (layer?.kind === "ribbon") base.geo = d?.geometry ?? null;
        else if (layer?.kind === "custom_shape") base.curves = d?.curves ?? null;
        else if (layer?.kind === "body") base.assetId = d?.assetId ?? null;
        else base.data = d ?? null;
      }
      return base;
    });
    return JSON.stringify({
      anchorType: compiledScene.anchorType || "weapon",
      layers: parts
    });
  }

  // @section set_scene | 绑定三维场景按签名更新网格或清空残帧
  setScene(compiledScene) {
    if (!compiledScene) {
      this.scene = null;
      this._layerGeoSig = "";
      this._lastReliefFrame = -1;
      this._lastReliefRenderRef = null;
      this._disposeLayerMeshes();
      if (!this._destroyed && !this._contextLost && this.gl && !this.gl.isContextLost()) {
        const gl = this.gl;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      }
      return;
    }

    const prevSceneId = this.scene?.id;
    this.scene = compiledScene;
    if (prevSceneId !== compiledScene.id) {
      this._lastReliefFrame = -1;
      this._lastReliefRenderRef = null;
    }
    if (this._destroyed || this._contextLost || !this.gl || !this.ok || this.gl.isContextLost()) return;

    const layers = Array.isArray(compiledScene.layers) ? compiledScene.layers : [];
    const nextSig = this._computeLayerGeoSignature(compiledScene);
    if (nextSig && nextSig === this._layerGeoSig && this._layerMeshesBuilt) {
      for (const item of this.layerMeshes) {
        if (layers[item.layerIdx]) item.layer = layers[item.layerIdx];
      }
      return;
    }

    this._disposeLayerMeshes();
    this._layerGeoSig = nextSig;
    this._layerMeshesBuilt = true;
    this._lastReliefFrame = -1;
    this._lastReliefRenderRef = null;
    if (!layers.length) return;
    layers.forEach((layer, idx) => {
      // Layer 0 carries the composite faithful curved 3D pixel-art volume;
      // Secondary layers (e.g. ground magic sigil under a shield) render as procedural 3D accents.
      const mesh = this._deps.buildLayerPreviewMeshes(layer, compiledScene, { proceduralOnly: idx > 0 });
      if (mesh && mesh.indexCount > 0) {
        this.layerMeshes.push({ layer, layerIdx: idx, gpu: this._uploadStaticGeo(mesh), pixelVolume: Boolean(mesh.pixelVolume) });
      }
    });
  }

  // @section upload_relief_frame | 合并前后景帧并按同尺寸复用上传浮雕纹理
  _uploadReliefFrameIfNeeded(frameIdx, renderRes) {
    if (!renderRes?.frames?.length) return false;
    const f = clamp(frameIdx, 0, renderRes.frames.length - 1);
    if (f === this._lastReliefFrame && renderRes === this._lastReliefRenderRef) return true;
    const frameData = renderRes.frames[f];
    if (!frameData?.front || !frameData?.back) return false;
    this._lastReliefFrame = f;
    this._lastReliefRenderRef = renderRes;
    const W = renderRes.width, H = renderRes.height;
    const front = frameData.front;
    const back = frameData.back;
    const byteLen = W * H * 4;
    if (!this._reliefMergeBuf || this._reliefMergeBuf.length !== byteLen) {
      this._reliefMergeBuf = new Uint8Array(byteLen);
    }
    const merged = this._reliefMergeBuf;
    for (let i = 0; i < byteLen; i += 4) {
      const fa = front[i + 3] / 255;
      const ba = back[i + 3] / 255;
      const a = fa + ba * (1 - fa);
      merged[i + 3] = Math.round(a * 255);
      if (a > 0) {
        merged[i] = Math.round((front[i] * fa + back[i] * ba * (1 - fa)) / a);
        merged[i + 1] = Math.round((front[i + 1] * fa + back[i + 1] * ba * (1 - fa)) / a);
        merged[i + 2] = Math.round((front[i + 2] * fa + back[i + 2] * ba * (1 - fa)) / a);
      } else {
        merged[i] = 0;
        merged[i + 1] = 0;
        merged[i + 2] = 0;
      }
    }
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.reliefTex);
    if (this._reliefTexSize && this._reliefTexSize.w === W && this._reliefTexSize.h === H) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, merged);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, merged);
      this._reliefTexSize = { w: W, h: H };
    }
    return true;
  }

  _getCameraMatrices(aspect) {
    const mode = this.options.cameraMode || "third";
    let eye, target;
    if (mode === "first") {
      eye = [0.0, 1.55, 2.1];
      target = [0.0, 1.25, -2.5];
    } else if (mode === "top") {
      eye = [0.01, 9.2, 2.2];
      target = [0.0, 0.4, 0.0];
    } else if (mode === "free") {
      const d = this.orbit.dist;
      const cy = Math.cos(this.orbit.pitch);
      eye = [Math.sin(this.orbit.yaw) * cy * d, Math.max(0.5, Math.sin(this.orbit.pitch) * d + 1.0), Math.cos(this.orbit.yaw) * cy * d];
      target = [0.0, 1.0, 0.0];
    } else {
      // third person orbit
      const d = this.orbit.dist;
      const cy = Math.cos(this.orbit.pitch);
      eye = [Math.sin(this.orbit.yaw) * cy * d, Math.max(0.7, Math.sin(this.orbit.pitch) * d + 1.15), Math.cos(this.orbit.yaw) * cy * d];
      target = [0.0, 1.05, 0.0];
    }
    const view = mat4LookAt(eye, target, [0, 1, 0]);
    const proj = mat4Perspective((mode === "first" ? 68 : 54) * Math.PI / 180, aspect, this._near, this._far);
    const camRight = [view[0], view[4], view[8]];
    const camUp = [view[1], view[5], view[9]];
    return { eye, target, view, proj, camRight, camUp };
  }

  // @section draw_quad | 使用预缓存属性位置绘制全屏后处理四边形
  _drawQuad(locPos) {
    const gl = this.gl;
    if (locPos === undefined || locPos === null || locPos < 0) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
    gl.enableVertexAttribArray(locPos);
    gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disableVertexAttribArray(locPos);
  }

  // @section draw_voxel_depth | 绘制体素世界与手臂的线性深度预通道
  _drawVoxelDepth(gpu, modelMat, viewMat, projMat) {
    const gl = this.gl;
    const p = this.progs.depth;
    const loc = this._locs.depth;
    gl.useProgram(p);
    gl.uniformMatrix4fv(loc.u.uModel, false, modelMat);
    gl.uniformMatrix4fv(loc.u.uView, false, viewMat);
    gl.uniformMatrix4fv(loc.u.uProj, false, projMat);
    gl.uniform1f(loc.u.uNear, this._near);
    gl.uniform1f(loc.u.uFar, this._far);

    const locPos = loc.a.aPos;
    if (locPos < 0) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, gpu.pos);
    gl.enableVertexAttribArray(locPos);
    gl.vertexAttribPointer(locPos, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gpu.idx);
    gl.drawElements(gl.TRIANGLES, gpu.indexCount, gl.UNSIGNED_SHORT, 0);
    gl.disableVertexAttribArray(locPos);
  }

  // @section draw_voxel_color | 绘制带光照与受击闪白的体素场景网格
  _drawVoxelColor(gpu, modelMat, viewMat, projMat, env, hitFlash = 0) {
    const gl = this.gl;
    const p = this.progs.voxel;
    const loc = this._locs.voxel;
    gl.useProgram(p);
    gl.uniformMatrix4fv(loc.u.uModel, false, modelMat);
    gl.uniformMatrix4fv(loc.u.uView, false, viewMat);
    gl.uniformMatrix4fv(loc.u.uProj, false, projMat);
    gl.uniform3fv(loc.u.uSunDir, env.sunDir);
    gl.uniform3fv(loc.u.uSunCol, env.sunCol);
    gl.uniform3fv(loc.u.uAmbient, env.ambient);
    gl.uniform1f(loc.u.uHitFlash, hitFlash);

    const bindAttr = (attrLoc, buf, size) => {
      if (attrLoc < 0 || !buf) return -1;
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.enableVertexAttribArray(attrLoc);
      gl.vertexAttribPointer(attrLoc, size, gl.FLOAT, false, 0, 0);
      return attrLoc;
    };
    const l0 = bindAttr(loc.a.aPos, gpu.pos, 3);
    const l1 = bindAttr(loc.a.aNorm, gpu.norm, 3);
    const l2 = bindAttr(loc.a.aCol, gpu.col, 3);
    const l3 = bindAttr(loc.a.aUv, gpu.uv, 2);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gpu.idx);
    gl.drawElements(gl.TRIANGLES, gpu.indexCount, gl.UNSIGNED_SHORT, 0);
    if (l0 >= 0) gl.disableVertexAttribArray(l0);
    if (l1 >= 0) gl.disableVertexAttribArray(l1);
    if (l2 >= 0) gl.disableVertexAttribArray(l2);
    if (l3 >= 0) gl.disableVertexAttribArray(l3);
  }

  // @section draw_vfx_mesh | 绘制三维特效体积网格与多阶色板着色
  _drawVfxMesh(gpu, layer, cam, ageNorm, power, nowSec, passInk) {
    const gl = this.gl;
    const p = this.progs.vfx;
    const loc = this._locs.vfx;
    const u = loc.u;
    const sp = layer.mcShader.params;
    const pal = layer.palette.rgb;

    gl.useProgram(p);
    gl.uniformMatrix4fv(u.uView, false, cam.view);
    gl.uniformMatrix4fv(u.uProj, false, cam.proj);
    gl.uniform3fv(u.uCamPos, cam.eye);
    gl.uniform3fv(u.uCamRight, cam.camRight);
    gl.uniform3fv(u.uCamUp, cam.camUp);
    gl.uniform1f(u.uAge, ageNorm);
    gl.uniform1f(u.uPower, power);
    gl.uniform1f(u.uTime, nowSec);
    gl.uniform1f(u.uScale, sp.scaleBlocks ?? 3.2);
    gl.uniform1f(u.uElevation, sp.elevation ?? 1.0);
    gl.uniform1f(u.uShaderMode, SHADER_MODE_INDEX[layer.mcShader.shaderKind] ?? 0);
    gl.uniform1f(u.uPassInk, passInk ? 1.0 : 0.0);
    gl.uniform1f(u.uGlowWeight, sp.glowWeight ?? 0.85);
    gl.uniform1f(u.uFresnelPow, sp.fresnelPower ?? 2.2);
    gl.uniform1f(u.uDissolveSharp, sp.dissolveSharp ?? 0.65);
    gl.uniform1f(u.uNoiseSpeed, sp.noiseSpeed ?? 1.4);
    gl.uniform1f(u.uContactRim, sp.contactRim ?? 0.65);
    gl.uniform1f(u.uFlowStrength, sp.flowStrength ?? 0.35);
    gl.uniform2f(u.uRes, this.fboSize.W, this.fboSize.H);
    gl.uniform1f(u.uNear, this._near);
    gl.uniform1f(u.uFar, this._far);

    for (let i = 0; i < 7; i++) {
      gl.uniform3fv(u.cols[i], pal[i] || [1, 1, 1]);
    }

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.noiseTex);
    gl.uniform1i(u.uNoiseTex, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.reliefTex);
    gl.uniform1i(u.uReliefTex, 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.flowTex);
    gl.uniform1i(u.uFlowTex, 2);

    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.fbos.depth.tex);
    gl.uniform1i(u.uDepthTex, 3);

    const bindAttr = (attrLoc, buf, size) => {
      if (attrLoc < 0 || !buf) return -1;
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.enableVertexAttribArray(attrLoc);
      gl.vertexAttribPointer(attrLoc, size, gl.FLOAT, false, 0, 0);
      return attrLoc;
    };
    const l0 = bindAttr(loc.a.aPos, gpu.pos, 3);
    const l1 = bindAttr(loc.a.aNorm, gpu.norm, 3);
    const l2 = bindAttr(loc.a.aUv, gpu.uv, 2);
    const l3 = bindAttr(loc.a.aExtra, gpu.extra, 4);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gpu.idx);
    gl.drawElements(gl.TRIANGLES, gpu.indexCount, gl.UNSIGNED_SHORT, 0);
    if (l0 >= 0) gl.disableVertexAttribArray(l0);
    if (l1 >= 0) gl.disableVertexAttribArray(l1);
    if (l2 >= 0) gl.disableVertexAttribArray(l2);
    if (l3 >= 0) gl.disableVertexAttribArray(l3);
  }

  // @section render_frame | 执行三维主场景与五通道后处理渲染管线
  render(frameIndex, nowSec, renderRes = null) {
    if (this._destroyed || this._contextLost || !this.gl || !this.ok || !this._locs || this.gl.isContextLost()) return;
    const gl = this.gl;
    const W = Math.max(64, (this.canvas.width || 384) | 0);
    const H = Math.max(64, (this.canvas.height || 384) | 0);
    if (!this.fboSize || !this.fbos || this.fboSize.W !== W || this.fboSize.H !== H) {
      if (!this._initFbos(W, H)) return;
    }

    const scene = this.scene;
    const totalF = scene?.frameCount || renderRes?.frameCount || 20;
    const fps = scene?.fps || renderRes?.fps || 24;
    const curF = clamp(frameIndex ?? Math.floor((nowSec * fps) % totalF), 0, totalF - 1);
    const env = ENV_PRESETS[this.options.mcEnv] || ENV_PRESETS.dusk_ruins;
    const cam = this._getCameraMatrices(W / H);
    const isFP = this.options.cameraMode === "first";
    const idMat = mat4Translate(0, 0, 0);

    // Peak hit pulse detection (strictly tight around exact climax frame for T-90)
    let peakPulse = 0.0;
    if (scene?.peakFrames?.length) {
      for (const pf of scene.peakFrames) {
        const d = Math.abs(curF - pf);
        if (d <= 1) peakPulse = Math.max(peakPulse, d === 0 ? 1.0 : 0.32);
      }
    }
    const dummyModel = mat4Translate(0, 0, peakPulse > 0.1 ? -0.06 * peakPulse : 0);

    const hasPixelArt = this._uploadReliefFrameIfNeeded(curF, renderRes);

    // =====================================================================
    // Pass D: 24-bit RGBA8 Depth Pre-pass (world voxels + optional FP arm)
    // =====================================================================
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbos.depth.fbo);
    gl.viewport(0, 0, W, H);
    gl.disable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.clearColor(1.0, 1.0, 1.0, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    this._drawVoxelDepth(this.arenaGpu, idMat, cam.view, cam.proj);
    this._drawVoxelDepth(this.dummyGpu, dummyModel, cam.view, cam.proj);
    if (isFP) {
      this._drawVoxelDepth(this.fpArmGpu, idMat, idMat, cam.proj);
    }

    // =====================================================================
    // Pass S: Scene Color + 3D VFX Meshes (bloom alpha markers in [0.05..0.5])
    // =====================================================================
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbos.scene.fbo);
    gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // Sky quad (no depth write)
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    const skyLoc = this._locs.sky;
    gl.useProgram(this.progs.sky);
    gl.uniform3fv(skyLoc.u.uSkyTop, env.skyTop);
    gl.uniform3fv(skyLoc.u.uSkyBot, env.skyBot);
    this._drawQuad(skyLoc.a.aPos);

    // Voxel arena + dummy + optional FP arm
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    this._drawVoxelColor(this.arenaGpu, idMat, cam.view, cam.proj, env, 0);
    this._drawVoxelColor(this.dummyGpu, dummyModel, cam.view, cam.proj, env, peakPulse * 0.55);
    if (isFP) {
      this._drawVoxelColor(this.fpArmGpu, idMat, idMat, cam.proj, env, 0);
    }

    // 3D VFX Meshes (depth test ON, depth write OFF)
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);

    let maxPower = 0.0;
    for (const item of this.layerMeshes) {
      const l = item.layer;
      const span = Math.max(1, l.frameEnd - l.frameStart);
      const localAge = clamp((curF - l.frameStart) / span, 0, 1);
      const visible = curF >= l.frameStart && curF <= l.frameEnd;
      const envPower = visible
        ? clamp(Math.min(1, localAge / 0.14) * Math.min(1, (1 - localAge) / 0.25), 0, 1)
        : 0.0;

      if (item.pixelVolume && hasPixelArt) {
        // Faithful Dual-Pass 3D Pixel-Art Volume (baked frames carry exact animation timing!)
        maxPower = Math.max(maxPower, Math.max(envPower, 0.55));
        // Pass 1: Solid opaque pixel-art body + 3D slice bevel shading (preserves dark borders, alpha untouched)
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
        this._drawVfxMesh(item.gpu, l, cam, localAge, 1.0, nowSec, true);
        // Pass 2: Selective hot-core energy shimmer + K-85 bloom markers ONLY on bright core pixels
        gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ZERO);
        this._drawVfxMesh(item.gpu, l, cam, localAge, 1.0, nowSec, false);
        continue;
      }

      if (envPower <= 0.005) continue;
      maxPower = Math.max(maxPower, envPower);

      if (l.mcShader.shaderKind === "mc_ink_gold") {
        gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
        this._drawVfxMesh(item.gpu, l, cam, localAge, envPower, nowSec, true);
        gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ZERO);
        this._drawVfxMesh(item.gpu, l, cam, localAge, envPower, nowSec, false);
      } else {
        gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ZERO);
        this._drawVfxMesh(item.gpu, l, cam, localAge, envPower, nowSec, false);
      }
      if (!hasPixelArt) {
        gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ZERO);
        this._drawVfxMesh(this.sparksGpu, l, cam, localAge, envPower * 0.75, nowSec, false);
      }
    }

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);

    // =====================================================================
    // Pass 0: Full-Res Depth-Reconstructed Post-Process (pp_main)
    // =====================================================================
    const pf = scene?.postfx || {};
    const pal = scene?.palette || { hotRgb: [1, 0.72, 0.3], rimRgb: [0.35, 0.18, 0.65], bloomTint: [1, 0.65, 0.3] };
    const anchorElev = scene?.layers?.[0]?.mcShader?.params?.elevation ?? 1.0;
    const anchorCam = transformPointView(cam.view, [0, anchorElev, 0]);
    const worldUpCam = transformDirView(cam.view, [0, 1, 0]);
    const worldEastCam = transformDirView(cam.view, [1, 0, 0]);
    const postInt = maxPower > 0.01 ? maxPower : 0.35;

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbos.ppMain.fbo);
    gl.viewport(0, 0, W, H);
    const pmLoc = this._locs.ppMain;
    const pmu = pmLoc.u;
    gl.useProgram(this.progs.ppMain);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.fbos.scene.tex);
    gl.uniform1i(pmu.uSceneTex, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.fbos.depth.tex);
    gl.uniform1i(pmu.uDepthTex, 1);

    gl.uniform2f(pmu.uTexel, 1 / W, 1 / H);
    gl.uniform2f(pmu.uProjDiag, cam.proj[0], cam.proj[5]);
    gl.uniform1f(pmu.uNear, this._near);
    gl.uniform1f(pmu.uFar, this._far);
    gl.uniform4f(pmu.uAnchorAndTime, anchorCam[0], anchorCam[1], anchorCam[2], nowSec);
    gl.uniform4f(pmu.uWorldUpInt, worldUpCam[0], worldUpCam[1], worldUpCam[2], postInt);
    gl.uniform4f(pmu.uWorldEastPeak, worldEastCam[0], worldEastCam[1], worldEastCam[2], peakPulse);
    gl.uniform3fv(pmu.uHotCol, pal.hotRgb || [1, 0.72, 0.3]);
    gl.uniform3fv(pmu.uRimCol, pal.rimRgb || [0.35, 0.18, 0.65]);
    gl.uniform3fv(pmu.uBloomTint, pal.bloomTint || [1, 0.65, 0.3]);

    const dl = pf.depthLight || {};
    const ol = pf.depthOutline || {};
    const ed = pf.envDarken || {};
    const sw = pf.spaceWarp || {};
    const imp = pf.impactFrame || {};
    const bl = pf.bloom || {};

    gl.uniform4f(pmu.uLightCfg, dl.enabled ? 1 : 0, dl.radiusBlocks ?? 6.5, dl.intensity ?? 1.0, dl.scorch ?? 0.4);
    gl.uniform4f(pmu.uLightCfg2, dl.groundRing ?? 0.3, dl.nearFade ?? 1.8, 0, 0);
    gl.uniform4f(pmu.uOutlineCfg, ol.enabled ? 1 : 0, ol.strength ?? 0.8, ol.edgeThreshold ?? 0.48, ol.waveSpeed ?? 4.0);
    gl.uniform4f(pmu.uOutlineCfg2, ol.rangeBlocks ?? 18.0, ol.desaturate ?? 0.5, 0, 0);
    gl.uniform4f(pmu.uDarkenCfg, ed.enabled ? 1 : 0, ed.darken ?? 0.48, ed.pocketRadius ?? 3.0, ed.affectSky ?? 0.75);
    gl.uniform4f(pmu.uDarkenCfg2, ed.edgeSoftness ?? 0.45, 0, 0, 0);
    const warpNum = sw.warpMode === "shock" ? 1 : sw.warpMode === "vortex" ? 2 : 0;
    gl.uniform4f(pmu.uWarpCfg, sw.enabled ? 1 : 0, warpNum, sw.strength ?? 0.45, sw.radiusBlocks ?? 7.0);
    gl.uniform4f(pmu.uWarpCfg2, sw.chromatic ?? 0.3, 0, 0, 0);
    gl.uniform4f(pmu.uImpactCfg, imp.enabled ? 1 : 0, imp.strength ?? 0.85, imp.threshold ?? 0.52, imp.radialLines ?? 0.7);
    this._drawQuad(pmLoc.a.aPos);

    // =====================================================================
    // Pass 1 (0.25x): Brightest-weighted Extract
    // =====================================================================
    const { qW, qH } = this.fboSize;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbos.ppExtract.fbo);
    gl.viewport(0, 0, qW, qH);
    const peLoc = this._locs.ppExtract;
    const peu = peLoc.u;
    gl.useProgram(this.progs.ppExtract);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.fbos.ppMain.tex);
    gl.uniform1i(peu.uTex, 0);
    gl.uniform2f(peu.uTexel, 1 / W, 1 / H);
    gl.uniform1f(peu.uThreshold, bl.threshold ?? 0.28);
    gl.uniform1f(peu.uTintMix, bl.tintMix ?? 0.72);
    gl.uniform3fv(peu.uBloomTint, pal.bloomTint || [1, 0.65, 0.3]);
    this._drawQuad(peLoc.a.aPos);

    // =====================================================================
    // Pass 2 & 3 (0.25x): Separable H / V Gaussian Blur
    // =====================================================================
    const spread = bl.spread ?? 1.35;
    const pbLoc = this._locs.ppBlur;
    const pbu = pbLoc.u;
    gl.useProgram(this.progs.ppBlur);
    gl.uniform1i(pbu.uTex, 0);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbos.ppBlurH.fbo);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.fbos.ppExtract.tex);
    gl.uniform2f(pbu.uStep, (1 / qW) * spread, 0);
    this._drawQuad(pbLoc.a.aPos);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbos.ppBlurV.fbo);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.fbos.ppBlurH.tex);
    gl.uniform2f(pbu.uStep, 0, (1 / qH) * spread);
    this._drawQuad(pbLoc.a.aPos);

    // =====================================================================
    // Pass 4 (1.0x Screen): Soft-Shoulder Compose / Debug Pass View
    // =====================================================================
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    const pcLoc = this._locs.ppCompose;
    const pcu = pcLoc.u;
    gl.useProgram(this.progs.ppCompose);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.fbos.scene.tex);
    gl.uniform1i(pcu.uSceneTex, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.fbos.ppMain.tex);
    gl.uniform1i(pcu.uMainTex, 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.fbos.ppBlurV.tex);
    gl.uniform1i(pcu.uBloomTex, 2);

    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.fbos.depth.tex);
    gl.uniform1i(pcu.uDepthTex, 3);

    const dbgMap = { final: 0, mesh_only: 1, bloom_extract: 2, depth: 3 };
    gl.uniform1f(pcu.uBloomGain, bl.enabled ? (bl.gain ?? 2.3) : 0.0);
    gl.uniform1f(pcu.uShoulder, bl.softShoulder ?? 0.85);
    gl.uniform1f(pcu.uDebugPass, dbgMap[this.options.debugPass] ?? 0);
    gl.uniform1f(pcu.uPostEnabled, this.options.postfxEnabled ? 1.0 : 0.0);
    gl.uniform1f(pcu.uNear, this._near);
    gl.uniform1f(pcu.uFar, this._far);
    this._drawQuad(pcLoc.a.aPos);
  }

  // @section destroy_stage3d | 销毁三维舞台监听与全部显存资源状态
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this.ok = false;
    this._dragging = false;

    if (this._evtAbort) {
      this._evtAbort.abort();
      this._evtAbort = null;
    }

    this._releaseGpuResources();
    this._reliefMergeBuf = null;
    this.scene = null;
    this.gl = null;
  }
}
