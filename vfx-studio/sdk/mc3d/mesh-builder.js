/**
 * 3D Mesh Builder for both:
 *   1. Real-time WebGL1 preview meshes (`buildLayerPreviewMeshes`, `buildSparkShardsPreviewMesh`)
 *   2. NetEase Bedrock parametric `poly_mesh` geometry (`buildBedrockPolyMeshGeo`)
 */
import { clamp, lerp } from "../core/math.js";
import { buildRibbon, edgesAt } from "../core/ribbon.js";
import { sampleCatmullRom } from "../core/custom-shape.js";
import { evalProjectilePoint, PROJECTILE_DEFAULTS } from "../core/projectile.js";
import { BEAM_DEFAULTS } from "../core/beam.js";
import { EMITTER_DEFAULTS } from "../core/emitter.js";

// @section rot_x | 绕 X 轴旋转三维向量
function rotX(v, rad) {
  const c = Math.cos(rad), s = Math.sin(rad);
  return [v[0], v[1] * c - v[2] * s, v[1] * s + v[2] * c];
}

// @section rot_z | 绕 Z 轴旋转三维向量
function rotZ(v, rad) {
  const c = Math.cos(rad), s = Math.sin(rad);
  return [v[0] * c - v[1] * s, v[0] * s + v[1] * c, v[2]];
}

// @section apply_layer_transform | 应用图层俯仰横滚倾角与离地高度变换
function applyLayerTransform(pt, params, anchorType) {
  const pitch = ((Number.isFinite(params.tiltPitch) ? params.tiltPitch : 0) * Math.PI) / 180;
  const roll = ((Number.isFinite(params.tiltRoll) ? params.tiltRoll : 0) * Math.PI) / 180;
  let v = [pt[0], pt[1], pt[2]];
  if (anchorType === "ground" && !params.tiltPitch) {
    // Keep ground layers grounded cleanly unless tilted explicitly
    v = rotZ(v, roll);
  } else {
    v = rotX(v, pitch);
    v = rotZ(v, roll);
  }
  v[1] += Number.isFinite(params.elevation) ? params.elevation : 1.0;
  return v;
}

// @section normalize3 | 安全归一化三维方向向量
function normalize3(x, y, z) {
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
}

// @section create_mesh_accumulator | 创建顶点与索引网格累积缓冲器
function createMeshAccumulator() {
  const pos = [];
  const norm = [];
  const uv = [];
  const extra = [];
  const idx = [];
  return {
    get vertexCount() { return pos.length / 3; },
    get indexCount() { return idx.length; },
    addVertex(p, n, u, v, slot = 0, kind = 0, edge = 0.5, seed = 0) {
      const id = pos.length / 3;
      pos.push(p[0], p[1], p[2]);
      norm.push(n[0], n[1], n[2]);
      uv.push(u, v);
      extra.push(slot, kind, edge, seed);
      return id;
    },
    addTri(a, b, c) {
      idx.push(a, b, c);
    },
    addQuad(a, b, c, d) {
      idx.push(a, b, c, a, c, d);
    },
    finish(meta = {}) {
      return {
        positions: new Float32Array(pos),
        normals: new Float32Array(norm),
        uvs: new Float32Array(uv),
        extras: new Float32Array(extra),
        indices: new Uint16Array(idx),
        vertexCount: pos.length / 3,
        indexCount: idx.length,
        ...meta
      };
    }
  };
}

// @section stage_pt_to_world | 将 128x128 舞台坐标映射到 3D 世界坐标
function stagePtToWorld(sx, sy, scale, depthZ = 0, isGround = false) {
  const nx = (sx - 64) / 64;
  const ny = (64 - sy) / 64;
  const half = scale * 0.55;
  if (isGround) {
    return [nx * half, depthZ, -ny * half];
  }
  return [nx * half, ny * half, depthZ];
}

// @section build_ribbon_3d_strip | 构建带 Z 轴包络曲率的 3D 条带网格
function buildRibbon3dStrip(acc, geom, params, anchorType, slot = 0, zCurvature = 0.38) {
  const rb = buildRibbon(geom);
  const scale = Number.isFinite(params.scaleBlocks) && params.scaleBlocks > 0 ? params.scaleBlocks : 3.4;
  const isGround = anchorType === "ground" || params.meshMode === "ground_ring";
  const segs = 64;
  const baseV = acc.vertexCount;
  const rows = [];

  for (let i = 0; i <= segs; i++) {
    const s = i / segs;
    const e = edgesAt(rb, s, 1.0);
    // Add natural 3D crescent curvature along Z so slashes wrap around caster/target in 3D
    const arcDepth = Math.sin(s * Math.PI) * scale * zCurvature * (isGround ? 0.08 : 1.0);
    const pInRaw = stagePtToWorld(e.ix, e.iy, scale, arcDepth - 0.08 * scale, isGround);
    const pMidRaw = stagePtToWorld((e.ix + e.ox) * 0.5, (e.iy + e.oy) * 0.5, scale, arcDepth + 0.05 * scale, isGround);
    const pOutRaw = stagePtToWorld(e.ox, e.oy, scale, arcDepth, isGround);

    const pIn = applyLayerTransform(pInRaw, params, anchorType);
    const pMid = applyLayerTransform(pMidRaw, params, anchorType);
    const pOut = applyLayerTransform(pOutRaw, params, anchorType);
    const nrm = isGround ? [0, 1, 0] : normalize3(0, 0.25, 1);

    const v0 = acc.addVertex(pIn, nrm, s, 0.0, slot, 0, 0.0, 0.0);
    const v1 = acc.addVertex(pMid, nrm, s, 0.5, slot, 0, 0.5, 0.0);
    const v2 = acc.addVertex(pOut, nrm, s, 1.0, slot, 0, 1.0, 0.0);
    rows.push([v0, v1, v2]);
  }
  for (let i = 0; i < segs; i++) {
    acc.addQuad(rows[i][0], rows[i + 1][0], rows[i + 1][1], rows[i][1]);
    acc.addQuad(rows[i][1], rows[i + 1][1], rows[i + 1][2], rows[i][2]);
  }
  return baseV;
}

// @section build_sphere_or_dome | 构建 3D 球壳或半球穹顶网格
function buildSphereOrDome(acc, radius, rings, segs, params, anchorType, kind = 3, isDome = false, flattenY = 1.0) {
  const rows = [];
  const phiMax = isDome ? Math.PI * 0.5 : Math.PI;
  for (let r = 0; r <= rings; r++) {
    const v = r / rings;
    const phi = v * phiMax;
    const sinP = Math.sin(phi);
    const cosP = Math.cos(phi);
    const ringIdx = [];
    for (let s = 0; s <= segs; s++) {
      const u = s / segs;
      const theta = u * Math.PI * 2;
      const lx = sinP * Math.cos(theta) * radius;
      const ly = cosP * radius * flattenY;
      const lz = sinP * Math.sin(theta) * radius;
      const p = applyLayerTransform([lx, ly, lz], params, anchorType);
      const n = normalize3(lx, ly / Math.max(0.15, flattenY), lz);
      ringIdx.push(acc.addVertex(p, n, u, v, 0, kind, sinP, 0.0));
    }
    rows.push(ringIdx);
  }
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < segs; s++) {
      acc.addQuad(rows[r][s], rows[r + 1][s], rows[r + 1][s + 1], rows[r][s + 1]);
    }
  }
}

// @section build_cylinder_tube | 构建沿任意轴向的圆柱或螺旋管状网格
function buildCylinderTube(acc, p0, p1, r0, r1, rings, segs, params, anchorType, kind = 0, twist = 0) {
  const dx = p1[0] - p0[0], dy = p1[1] - p0[1], dz = p1[2] - p0[2];
  const fwd = normalize3(dx, dy, dz);
  const ref = Math.abs(fwd[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const right = normalize3(
    fwd[1] * ref[2] - fwd[2] * ref[1],
    fwd[2] * ref[0] - fwd[0] * ref[2],
    fwd[0] * ref[1] - fwd[1] * ref[0]
  );
  const up = [
    right[1] * fwd[2] - right[2] * fwd[1],
    right[2] * fwd[0] - right[0] * fwd[2],
    right[0] * fwd[1] - right[1] * fwd[0]
  ];
  const rows = [];
  for (let i = 0; i <= rings; i++) {
    const s = i / rings;
    const rad = lerp(r0, r1, s);
    const cx = lerp(p0[0], p1[0], s);
    const cy = lerp(p0[1], p1[1], s);
    const cz = lerp(p0[2], p1[2], s);
    const ring = [];
    for (let j = 0; j <= segs; j++) {
      const w = j / segs;
      const ang = w * Math.PI * 2 + s * twist;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const nx = right[0] * ca + up[0] * sa;
      const ny = right[1] * ca + up[1] * sa;
      const nz = right[2] * ca + up[2] * sa;
      const p = applyLayerTransform([cx + nx * rad, cy + ny * rad, cz + nz * rad], params, anchorType);
      ring.push(acc.addVertex(p, [nx, ny, nz], s, w, 0, kind, 1.0, 0.0));
    }
    rows.push(ring);
  }
  for (let i = 0; i < rings; i++) {
    for (let j = 0; j < segs; j++) {
      acc.addQuad(rows[i][j], rows[i + 1][j], rows[i + 1][j + 1], rows[i][j + 1]);
    }
  }
}

// @section build_ground_disc | 构建贴地法阵圆盘平面网格
function buildGroundDisc(acc, rx, rz, rings, segs, params, anchorType, kind = 0) {
  const rows = [];
  for (let r = 0; r <= rings; r++) {
    const radFrac = r / rings;
    const ring = [];
    for (let s = 0; s <= segs; s++) {
      const u = s / segs;
      const a = u * Math.PI * 2;
      const p = applyLayerTransform([Math.cos(a) * rx * radFrac, 0.03, Math.sin(a) * rz * radFrac], params, anchorType);
      // Encode planar UV in [0..1] for radial SDF shaders (sigil / pool)
      const uvU = 0.5 + 0.5 * Math.cos(a) * radFrac;
      const uvV = 0.5 + 0.5 * Math.sin(a) * radFrac;
      ring.push(acc.addVertex(p, [0, 1, 0], uvU, uvV, 0, kind, radFrac, 0.0));
    }
    rows.push(ring);
  }
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < segs; s++) {
      acc.addQuad(rows[r][s], rows[r + 1][s], rows[r + 1][s + 1], rows[r][s + 1]);
    }
  }
}

// @section build_curved_voxel_volume | 构建多层弯曲像素体素挤出体积网格
function buildCurvedVoxelVolume(acc, scale, params, anchorType, mode) {
  const half = scale * 0.56;
  const curv = clamp(Number.isFinite(params.curvature) ? params.curvature : 0.55, 0.0, 1.2);
  const extrude = clamp(Number.isFinite(params.extrudeDepth) ? params.extrudeDepth : 0.18, 0.02, 0.45);
  const thick = scale * extrude;
  const sliceCount = mode === "relief3d" ? 9 : 7;
  const segsU = 16;
  const segsV = 16;

  // @section build_curved_voxel_volume:crossed_planes | 光束弹道与圆柱三交叉体素平面构建
  // Beams / projectiles / cylinders: 3 crossed volumetric planes (0°, 60°, 120°) for full 360° 3D thickness
  if (mode === "beam3d" || mode === "projectile3d" || mode === "cylinder") {
    const angles = [0, Math.PI / 3, (Math.PI * 2) / 3];
    const isVerticalAxis = mode === "cylinder";
    for (let ai = 0; ai < angles.length; ai++) {
      const ca = Math.cos(angles[ai]);
      const sa = Math.sin(angles[ai]);
      const localSlices = 3;
      for (let k = 0; k < localSlices; k++) {
        const zf = (k / (localSlices - 1) - 0.5) * 2.0;
        const offN = zf * thick * 0.22;
        const rows = [];
        for (let r = 0; r <= segsV; r++) {
          const v = r / segsV;
          const ny = 1.0 - 2.0 * v; // v=0 top (+1), v=1 bottom (-1)
          const row = [];
          for (let c = 0; c <= segsU; c++) {
            const u = c / segsU;
            const nx = u * 2.0 - 1.0;
            const lx = isVerticalAxis ? (nx * half * ca - offN * sa) : (nx * half);
            const ly = isVerticalAxis ? (ny * half) : (ny * half * ca - offN * sa);
            const lz = isVerticalAxis ? (nx * half * sa + offN * ca) : (ny * half * sa + offN * ca);
            const p = applyLayerTransform([lx, ly, lz], params, anchorType);
            const n = isVerticalAxis ? normalize3(-sa, 0, ca) : normalize3(0, -sa, ca);
            row.push(acc.addVertex(p, n, u, v, k, 4, Math.abs(zf), zf));
          }
          rows.push(row);
        }
        for (let r = 0; r < segsV; r++) {
          for (let c = 0; c < segsU; c++) {
            acc.addQuad(rows[r][c], rows[r][c + 1], rows[r + 1][c + 1], rows[r + 1][c]);
          }
        }
      }
    }
    return;
  }

  // Emit slices strictly back-to-front (zf = -1 .. +1) for clean volumetric depth layering
  for (let k = 0; k < sliceCount; k++) {
    const zf = sliceCount > 1 ? (k / (sliceCount - 1) - 0.5) * 2.0 : 0.0;
    const sliceOff = zf * thick * 0.5;
    const rows = [];

    for (let r = 0; r <= segsV; r++) {
      const v = r / segsV;
      const ny = 1.0 - 2.0 * v; // v=0 is canvas top (+Y), v=1 is canvas bottom (-Y)
      const row = [];
      for (let c = 0; c <= segsU; c++) {
        const u = c / segsU;
        const nx = u * 2.0 - 1.0;
        let pt;
        let nrm;

        if (mode === "ground_ring" || mode === "dome") {
          const r2 = clamp(nx * nx + ny * ny, 0.0, 1.0);
          const domeLift = (1.0 - r2) * scale * (mode === "dome" ? 0.38 : 0.12) * curv;
          pt = [nx * half, 0.06 + domeLift + sliceOff, -ny * half];
          nrm = normalize3(nx * 0.35 * curv, 1.0, -ny * 0.35 * curv);
        } else if (mode === "sphere" || mode === "orbit3d") {
          const ang = nx * 1.55 * Math.max(0.28, curv);
          const rad = half * 0.90 + sliceOff;
          pt = [Math.sin(ang) * rad, ny * half, Math.cos(ang) * rad - half * 0.32];
          nrm = normalize3(Math.sin(ang), ny * 0.25, Math.cos(ang));
        } else if (mode === "cone60") {
          // 60° frontal shockwave cone expanding outward along +Z (anti-circle silhouette)
          const az = nx * (Math.PI / 6) * Math.max(0.45, curv);
          const dist = (0.18 + (1.0 - v) * 0.96) * scale * 0.65;
          const rCone = dist * 0.58 + sliceOff;
          pt = [Math.sin(az) * rCone, ny * half * (0.28 + 0.72 * (1.0 - v)), Math.cos(az) * dist - scale * 0.25];
          nrm = normalize3(Math.sin(az), 0.35, Math.cos(az));
        } else if (mode === "rupture") {
          // Fault-line ground fissure + vertical energy eruption wall
          const jag = Math.sin(nx * 14.0) * scale * 0.045 * curv;
          if (ny < 0.0) {
            pt = [nx * half + jag, 0.05 + sliceOff * 0.4, -ny * half * 0.85 + jag];
            nrm = [0, 1, 0];
          } else {
            pt = [nx * half + jag, ny * half * 1.15, sliceOff + jag];
            nrm = normalize3(Math.sin(nx * 6.0) * 0.2, 0.25, zf >= 0 ? 1 : -1);
          }
        } else if (mode === "wave_crest") {
          // Sweeping cresting fluid/flame wave curling forward at top
          const crest = Math.max(0, ny) * Math.max(0, ny);
          const curlZ = crest * scale * 0.48 * curv + Math.cos(nx * 1.1 * curv) * scale * 0.16 * curv + sliceOff;
          const curlY = ny * half - crest * scale * 0.14 * curv;
          pt = [nx * half * 1.05, curlY, curlZ];
          nrm = normalize3(nx * 0.2, 0.35 + crest * 0.4, 1.0);
        } else {
          // ribbon3d / burst3d / relief3d: bold 3D curved arc wrapping around MC character
          if (curv > 0.02 && mode !== "relief3d") {
            const maxAng = 1.28 * curv;
            const ang = nx * maxAng;
            const sinMax = Math.max(0.22, Math.sin(maxAng));
            const px = (Math.sin(ang) / sinMax) * half * 0.98 + Math.sin(ang) * sliceOff * 0.45;
            const pz = (Math.cos(ang) - 0.56) * half * 0.82 * curv + Math.cos(ang) * sliceOff;
            const py = ny * half + (1.0 - nx * nx) * scale * 0.06 * curv;
            pt = [px, py, pz];
            nrm = normalize3(Math.sin(ang), ny * 0.2, Math.cos(ang));
          } else {
            pt = [nx * half, ny * half, sliceOff];
            nrm = [0, 0, zf >= 0 ? 1 : -1];
          }
        }

        const worldPt = applyLayerTransform(pt, params, anchorType);
        row.push(acc.addVertex(worldPt, nrm, u, v, k, 4, Math.abs(zf), zf));
      }
      rows.push(row);
    }

    for (let r = 0; r < segsV; r++) {
      for (let c = 0; c < segsU; c++) {
        acc.addQuad(rows[r][c], rows[r][c + 1], rows[r + 1][c + 1], rows[r + 1][c]);
      }
    }
  }
}

// @section build_layer_preview_meshes | 为单个编译图层生成 WebGL 3D 预览网格
export function buildLayerPreviewMeshes(layer, scene = {}, opts = {}) {
  const params = layer?.mcShader?.params || {};
  const scale = Number.isFinite(params.scaleBlocks) && params.scaleBlocks > 0 ? params.scaleBlocks : 3.4;
  const anchorType = scene?.anchorType || "weapon";
  const mode = layer?.meshMode || "ribbon3d";
  const acc = createMeshAccumulator();

  if (!opts.proceduralOnly) {
    buildCurvedVoxelVolume(acc, scale, params, anchorType, mode);
    return acc.finish({ mode, pixelVolume: true });
  }

  if (mode === "relief3d") {
    buildCurvedVoxelVolume(acc, scale, params, anchorType, "relief3d");
    return acc.finish({ mode: "relief3d", pixelVolume: true });
  }

  if (layer.kind === "ribbon") {
    const geom = layer.data?.geometry || {
      mode: "center",
      center: [[108, 108], [104, 24], [24, 16], [16, 86]],
      width: { start: 0.08, peak: 15, end: 0.12, peakAt: 0.56 },
      bias: 0.25,
      flip: true
    };
    buildRibbon3dStrip(acc, geom, params, anchorType, 0, 0.36);
    if (mode === "cylinder") {
      buildCylinderTube(acc, [0, -0.2, 0], [0, scale * 0.9, 0], scale * 0.24, scale * 0.14, 16, 20, params, anchorType, 3);
    }
    return acc.finish({ mode });
  }

  if (layer.kind === "custom_shape") {
    const curves = Array.isArray(layer.data?.curves) ? layer.data.curves : [];
    for (let i = 0; i < curves.length; i++) {
      const c = curves[i];
      if (!c || typeof c !== "object") continue;
      if (c.mode === "ellipse") {
        const r = clamp(((c.rx || 24) + (c.ry || 14)) * 0.5 / 64 * scale * 0.65, 0.4, scale);
        buildGroundDisc(acc, r, r * clamp((c.ry || 14) / Math.max(1, c.rx || 24), 0.3, 1.5), 10, 40, params, anchorType, 0);
      } else if (c.mode === "bezier" && Array.isArray(c.points) && c.points.length === 4) {
        buildRibbon3dStrip(acc, {
          mode: "center",
          center: c.points,
          width: { start: 0.1, peak: c.widthPeak ?? 13, end: 0.12, peakAt: 0.55 },
          bias: 0.28,
          flip: true
        }, params, anchorType, i, 0.28);
      } else if (Array.isArray(c.points) && c.points.length >= 2) {
        const dense = c.points.length >= 3 ? sampleCatmullRom(c.points, 4) : c.points;
        // Direct multi-segment 3D ribbon preserving full polyline detail
        const hw = clamp(((c.widthPeak ?? 12) / 64) * scale * 0.35, 0.08, 0.8);
        const rows = [];
        for (let k = 0; k < dense.length; k++) {
          const s = k / Math.max(1, dense.length - 1);
          const prev = dense[Math.max(0, k - 1)];
          const next = dense[Math.min(dense.length - 1, k + 1)];
          const tx = next[0] - prev[0], ty = next[1] - prev[1];
          const tl = Math.hypot(tx, ty) || 1;
          const nx = -ty / tl, ny = tx / tl;
          const prof = Math.sin(s * Math.PI) * 0.8 + 0.2;
          const zArc = Math.sin(s * Math.PI) * scale * 0.25;
          const a = applyLayerTransform(stagePtToWorld(dense[k][0] - nx * hw * 28 * prof, dense[k][1] - ny * hw * 28 * prof, scale, zArc, anchorType === "ground"), params, anchorType);
          const b = applyLayerTransform(stagePtToWorld(dense[k][0] + nx * hw * 28 * prof, dense[k][1] + ny * hw * 28 * prof, scale, zArc + 0.06 * scale, anchorType === "ground"), params, anchorType);
          const n = anchorType === "ground" ? [0, 1, 0] : [0, 0.25, 1];
          rows.push([acc.addVertex(a, n, s, 0, i, 0, 0), acc.addVertex(b, n, s, 1, i, 0, 1)]);
        }
        for (let k = 0; k < rows.length - 1; k++) {
          acc.addQuad(rows[k][0], rows[k + 1][0], rows[k + 1][1], rows[k][1]);
        }
      }
    }
    if (!acc.indexCount) buildGroundDisc(acc, scale * 0.6, scale * 0.6, 8, 32, params, anchorType, 0);
    return acc.finish({ mode });
  }

  if (layer.kind === "beam") {
    const cfg = { ...BEAM_DEFAULTS, ...(layer.data || {}) };
    const reach = scale * 1.45;
    const rad = clamp((cfg.width || 14) / 28, 0.14, 0.75) * (scale / 3.4);
    const z0 = -reach * 0.45;
    const z1 = reach * 0.55;
    // Outer volumetric beam tube + inner core tube + helical energy band
    buildCylinderTube(acc, [0, 0, z0], [0, 0, z1], rad * 0.92, rad * 1.05, 24, 16, params, anchorType, 0, 0);
    buildCylinderTube(acc, [0, 0, z0], [0, 0, z1], rad * 0.42, rad * 0.46, 20, 12, params, anchorType, 3, Math.PI * 3.0);
    buildCylinderTube(acc, [0, 0, z1 - 0.05], [0, 0, z1 + 0.05], rad * 1.9, rad * 0.2, 4, 24, params, anchorType, 2, 0);
    return acc.finish({ mode: "beam3d" });
  }

  if (layer.kind === "projectile") {
    const cfg = { ...PROJECTILE_DEFAULTS, ...(layer.data || {}) };
    const reach = scale * 1.45;
    const samples = 40;
    const rows = [];
    const rHead = clamp((cfg.headRadius || 6) / 14, 0.14, 0.6) * (scale / 3.2);
    for (let i = 0; i <= samples; i++) {
      const u = i / samples;
      const [sx, sy] = evalProjectilePoint(cfg, u);
      const z = lerp(-reach * 0.48, reach * 0.52, u);
      const y = ((64 - sy) / 64) * scale * 0.45;
      const x = ((sx - 64) / 64) * scale * 0.25;
      const w = rHead * Math.pow(u, 0.55);
      const a = applyLayerTransform([x - w, y, z], params, anchorType);
      const b = applyLayerTransform([x + w, y, z], params, anchorType);
      const c = applyLayerTransform([x, y + w, z], params, anchorType);
      rows.push([
        acc.addVertex(a, [-1, 0, 0], u, 0.0, 0, 0, 0),
        acc.addVertex(c, [0, 1, 0], u, 0.5, 0, 0, 0.5),
        acc.addVertex(b, [1, 0, 0], u, 1.0, 0, 0, 1.0)
      ]);
    }
    for (let i = 0; i < samples; i++) {
      acc.addQuad(rows[i][0], rows[i + 1][0], rows[i + 1][1], rows[i][1]);
      acc.addQuad(rows[i][1], rows[i + 1][1], rows[i + 1][2], rows[i][2]);
    }
    // 3D Warhead orb/crystal at end (animated via uniform u_HeadU in shader)
    buildSphereOrDome(acc, rHead * 1.15, 10, 16, params, anchorType, 3, false, 1.0);
    return acc.finish({ mode: "projectile3d" });
  }

  if (layer.kind === "emitter") {
    const cfg = { ...EMITTER_DEFAULTS, ...(layer.data || {}) };
    const rad = clamp((cfg.radius || 26) / 26, 0.4, 2.2) * (scale * 0.42);
    if (mode === "sphere" || cfg.pattern === "shield") {
      buildSphereOrDome(acc, rad, 18, 32, params, anchorType, 3, false, clamp(cfg.squash || 0.94, 0.5, 1.2));
    } else if (mode === "cylinder" || cfg.pattern === "rise") {
      buildCylinderTube(acc, [0, -rad * 0.4, 0], [0, rad * 1.6, 0], rad * 0.85, rad * 1.1, 16, 28, params, anchorType, 0, 1.2);
    } else if (mode === "ground_ring" || cfg.pattern === "heal") {
      buildGroundDisc(acc, rad * 1.15, rad * 1.15, 10, 40, { ...params, elevation: 0.05 }, anchorType, 0);
      buildCylinderTube(acc, [0, 0.05, 0], [0, rad * 1.5, 0], rad * 0.65, rad * 0.72, 12, 24, { ...params, elevation: 0.05 }, anchorType, 0, 0.8);
    } else {
      // Orbit / Frost: 3D tilted orbital torus band + inner halo
      const segs = 56;
      const rows = [];
      for (let i = 0; i <= segs; i++) {
        const s = i / segs;
        const a = s * Math.PI * 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        const h = Math.sin(a * 2) * rad * 0.14;
        const inner = applyLayerTransform([ca * rad * 0.82, h - 0.08, sa * rad * 0.82], params, anchorType);
        const outer = applyLayerTransform([ca * rad * 1.16, h + 0.08, sa * rad * 1.16], params, anchorType);
        rows.push([
          acc.addVertex(inner, [0, 1, 0], s, 0, 0, 0, 0),
          acc.addVertex(outer, [0, 1, 0], s, 1, 0, 0, 1)
        ]);
      }
      for (let i = 0; i < segs; i++) {
        acc.addQuad(rows[i][0], rows[i + 1][0], rows[i + 1][1], rows[i][1]);
      }
      buildGroundDisc(acc, rad * 0.9, rad * 0.9, 6, 32, { ...params, elevation: 0.04 }, anchorType, 3);
    }
    return acc.finish({ mode });
  }

  // Body archetypes -> true 3D volume geometry
  const bid = layer.data?.assetId || "hit_burst";
  if (bid === "black_hole" || mode === "sphere") {
    buildSphereOrDome(acc, scale * 0.34, 16, 28, params, anchorType, 3, false, 1.0);
    // Tilted accretion ring
    const rows = [];
    const segs = 64;
    for (let i = 0; i <= segs; i++) {
      const s = i / segs;
      const a = s * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      const p0 = applyLayerTransform([ca * scale * 0.38, sa * scale * 0.1, sa * scale * 0.38], params, anchorType);
      const p1 = applyLayerTransform([ca * scale * 0.92, sa * scale * 0.25, sa * scale * 0.92], params, anchorType);
      rows.push([acc.addVertex(p0, [0, 1, 0], s, 0, 0, 0, 0), acc.addVertex(p1, [0, 1, 0], s, 1, 0, 0, 1)]);
    }
    for (let i = 0; i < segs; i++) acc.addQuad(rows[i][0], rows[i + 1][0], rows[i + 1][1], rows[i][1]);
    return acc.finish({ mode: "sphere" });
  }

  if (bid === "nuclear_plume" || mode === "dome") {
    const gParams = { ...params, elevation: 0.04 };
    buildSphereOrDome(acc, scale * 0.72, 16, 32, gParams, anchorType, 3, true, 0.85);
    buildCylinderTube(acc, [0, 0, 0], [0, scale * 1.15, 0], scale * 0.22, scale * 0.42, 14, 24, gParams, anchorType, 0, 0.6);
    buildGroundDisc(acc, scale * 0.98, scale * 0.98, 10, 40, gParams, anchorType, 0);
    return acc.finish({ mode: "dome" });
  }

  if (bid === "dimensional_slash" || mode === "ribbon3d") {
    const slashCurves = [
      [[108, 104], [92, 26], [28, 20], [18, 90]],
      [[20, 102], [44, 28], [96, 32], [112, 92]],
      [[16, 68], [46, 34], [84, 34], [114, 62]]
    ];
    slashCurves.forEach((pts, idx) => {
      buildRibbon3dStrip(acc, {
        mode: "center",
        center: pts,
        width: { start: 0.08, peak: 14, end: 0.1, peakAt: 0.55 },
        bias: 0.25,
        flip: true
      }, { ...params, tiltPitch: (params.tiltPitch || 0) + (idx - 1) * 24 }, anchorType, idx, 0.34);
    });
    return acc.finish({ mode: "ribbon3d" });
  }

  if (mode === "ground_ring") {
    buildGroundDisc(acc, scale * 0.75, scale * 0.75, 10, 48, { ...params, elevation: 0.04 }, anchorType, 0);
    return acc.finish({ mode: "ground_ring" });
  }

  // hit_burst / burst3d: radial 3D spikes + central core shell
  buildSphereOrDome(acc, scale * 0.24, 12, 20, params, anchorType, 3, false, 1.0);
  for (let k = 0; k < 10; k++) {
    const a = (k / 10) * Math.PI * 2;
    const elev = ((k % 3) - 1) * 0.35;
    const dir = normalize3(Math.cos(a), elev, Math.sin(a));
    const len = scale * (k % 2 === 0 ? 0.78 : 0.52);
    buildCylinderTube(acc, [dir[0] * 0.15, dir[1] * 0.15, dir[2] * 0.15], [dir[0] * len, dir[1] * len, dir[2] * len], 0.12, 0.01, 4, 6, params, anchorType, 0, 0);
  }
  return acc.finish({ mode: "burst3d" });
}

// @section build_spark_shards_preview_mesh | 构建 WebGL 预览用火花碎片批次网格
export function buildSparkShardsPreviewMesh(count = 48) {
  const n = Math.max(0, Math.min(2048, Math.floor(Number.isFinite(count) ? count : 48)));
  const acc = createMeshAccumulator();
  for (let slot = 0; slot < n; slot++) {
    const seed = slot / Math.max(1, n);
    const v0 = acc.addVertex([0, 0, 0], [0, 1, 0], 0, 0, slot, 1, 0, seed);
    const v1 = acc.addVertex([0, 0, 0], [0, 1, 0], 1, 0, slot, 1, 0, seed);
    const v2 = acc.addVertex([0, 0, 0], [0, 1, 0], 1, 1, slot, 1, 1, seed);
    const v3 = acc.addVertex([0, 0, 0], [0, 1, 0], 0, 1, slot, 1, 1, seed);
    acc.addQuad(v0, v1, v2, v3);
  }
  return acc.finish({ mode: "sparks" });
}

let _cachedStaticPolyMesh = null;
let _cachedStaticPolyMeshJson = null;

// @section get_static_poly_mesh | 惰性构建并缓存静态参数化 poly_mesh 几何数据
function getStaticPolyMesh() {
  if (_cachedStaticPolyMesh) return _cachedStaticPolyMesh;
  const positions = [];
  const normals = [[0.0, 1.0, 0.0]];
  const uvs = [];
  const polys = [];

  function pushQuad(p0, p1, p2, p3, kind) {
    const base = positions.length;
    const u = +((kind + 0.25) / 64.0).toFixed(6);
    positions.push(p0, p1, p2, p3);
    uvs.push([u, 0.0], [u, 0.0], [u, 1.0], [u, 1.0]);
    polys.push([
      [base, 0, base],
      [base + 1, 0, base + 1],
      [base + 2, 0, base + 2],
      [base + 3, 0, base + 3]
    ]);
  }

  // Kind 0: 16x16 x 5-slice curved 3D pixel-art voxel volume (POSITION.x/16 = u, POSITION.z/16 = v, POSITION.y = slice 0..4)
  const u0 = +(0.25 / 64.0).toFixed(6);
  const gridU = 16, gridV = 16, slices = 5;
  const stride0 = gridU + 1;
  for (let sl = 0; sl < slices; sl++) {
    const baseSl = positions.length;
    for (let r = 0; r <= gridV; r++) {
      const vz = +((r / gridV) * 16.0).toFixed(5);
      for (let c = 0; c <= gridU; c++) {
        const ux = +((c / gridU) * 16.0).toFixed(5);
        positions.push([ux, sl, vz]);
        uvs.push([u0, +(r / gridV).toFixed(5)]);
      }
    }
    for (let r = 0; r < gridV; r++) {
      for (let c = 0; c < gridU; c++) {
        const a = baseSl + r * stride0 + c;
        const b = a + 1;
        const cc = a + stride0 + 1;
        const d = a + stride0;
        polys.push([[a, 0, a], [b, 0, b], [cc, 0, cc], [d, 0, d]]);
      }
    }
  }

  // Kind 1: 48 independent spark/shard quads (POSITION.y = slot 0..47)
  for (let slot = 0; slot < 48; slot++) {
    pushQuad(
      [0.0, slot, 0.0],
      [16.0, slot, 0.0],
      [16.0, slot, 16.0],
      [0.0, slot, 16.0],
      1
    );
  }

  // Kind 2: 1 localized flare/star billboard quad
  pushQuad([0.0, 0.0, 0.0], [16.0, 0.0, 0.0], [16.0, 0.0, 16.0], [0.0, 0.0, 16.0], 2);

  // Kind 3: 24x12 closed parametric sphere/shell/tube grid (s: 0..16, w: 0..16)
  const u3 = +(3.25 / 64.0).toFixed(6);
  const r3 = 12, s3 = 24;
  const base3 = positions.length;
  for (let r = 0; r <= r3; r++) {
    const wz = +((r / r3) * 16.0).toFixed(5);
    for (let s = 0; s <= s3; s++) {
      const sx = +((s / s3) * 16.0).toFixed(5);
      positions.push([sx, 0.0, wz]);
      uvs.push([u3, +(r / r3).toFixed(5)]);
    }
  }
  const stride3 = s3 + 1;
  for (let r = 0; r < r3; r++) {
    for (let s = 0; s < s3; s++) {
      const a = base3 + r * stride3 + s;
      const b = a + 1;
      const c = a + stride3 + 1;
      const d = a + stride3;
      polys.push([[a, 0, a], [b, 0, b], [c, 0, c], [d, 0, d]]);
    }
  }

  _cachedStaticPolyMesh = {
    normalized_uvs: true,
    positions,
    normals,
    uvs,
    polys
  };
  return _cachedStaticPolyMesh;
}

// @section build_bedrock_poly_mesh_geo | 生成基岩版参数化 poly_mesh 几何体定义
/**
 * Generate a valid NetEase Bedrock 1.12.0 parametric `poly_mesh` `.geo.json`.
 * Mirrors `daozhan_fx` encoding:
 *   POSITION.x / 16 = s (0..1), POSITION.z / 16 = w (0..1), POSITION.y = slot index
 *   TEXCOORD_0.x = kind / 64.0 + 0.004  (kind 0 = 64-seg ribbon/tube, 1 = 48 sparks, 2 = flare quad, 3 = 3D shell)
 */
export function buildBedrockPolyMeshGeo(identifier, bounds = { width: 10, height: 10 }) {
  if (typeof identifier !== "string" || !identifier.trim()) {
    throw new TypeError("Bedrock geometry identifier must be a non-empty string");
  }
  const bw = Number.isFinite(bounds?.width) ? bounds.width : 10;
  const bh = Number.isFinite(bounds?.height) ? bounds.height : 10;

  return {
    format_version: "1.12.0",
    "minecraft:geometry": [
      {
        description: {
          identifier,
          texture_width: 16,
          texture_height: 16,
          visible_bounds_width: Math.max(6, Math.ceil(bw)),
          visible_bounds_height: Math.max(6, Math.ceil(bh)),
          visible_bounds_offset: [0, 1.5, 0]
        },
        bones: [
          {
            name: "root",
            pivot: [0, 0, 0],
            poly_mesh: structuredClone(getStaticPolyMesh())
          }
        ]
      }
    ]
  };
}

// @section serialize_bedrock_poly_mesh_geo | 复用静态网格 JSON 片段零重算序列化 .geo.json
export function serializeBedrockPolyMeshGeo(identifier, bounds = { width: 10, height: 10 }) {
  if (typeof identifier !== "string" || !identifier.trim()) {
    throw new TypeError("Bedrock geometry identifier must be a non-empty string");
  }
  if (_cachedStaticPolyMeshJson === null) {
    _cachedStaticPolyMeshJson = JSON.stringify(getStaticPolyMesh());
  }
  const bw = Number.isFinite(bounds?.width) ? bounds.width : 10;
  const bh = Number.isFinite(bounds?.height) ? bounds.height : 10;
  const desc = JSON.stringify({
    identifier,
    texture_width: 16,
    texture_height: 16,
    visible_bounds_width: Math.max(6, Math.ceil(bw)),
    visible_bounds_height: Math.max(6, Math.ceil(bh)),
    visible_bounds_offset: [0, 1.5, 0]
  });
  return `{"format_version":"1.12.0","minecraft:geometry":[{"description":${desc},"bones":[{"name":"root","pivot":[0,0,0],"poly_mesh":${_cachedStaticPolyMeshJson}}]}]}`;
}
