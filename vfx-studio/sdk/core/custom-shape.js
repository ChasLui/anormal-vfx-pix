/**
 * Multi-Curve Custom Shape Renderer (V9 Unified Architecture).
 * Renders a user-drawn set of numbered, directional curves (both freehand polylines and
 * cubic Bézier paths), each with its own frameStart/frameEnd/peakFrame, width, brush style,
 * and optional natural-language note context for Skill-powered generation.
 */
import { clamp, lerp, fbm2 } from "./math.js";
import { buildRibbon, rasterizeRibbon } from "./ribbon.js";

export const CURVE_COLORS = [
  "#5e9eff", "#f59e0b", "#34d399", "#f472b6", "#a78bfa",
  "#38bdf8", "#fb7185", "#a3e635", "#fbbf24", "#2dd4bf"
];

// @section stabilize_point | 对手绘采样点执行指数移动平均防抖滤波
/**
 * Live pointer stabilization (EMA low-pass filter) while drawing freehand strokes.
 */
export function stabilizePoint(prev, raw, alpha = 0.42) {
  if (!prev) return [raw[0], raw[1]];
  return [lerp(prev[0], raw[0], alpha), lerp(prev[1], raw[1], alpha)];
}

// @section round_pt | 将画布坐标钳制并量化到一位小数
function roundPt(p) {
  return [Number(clamp(p[0], 1, 127).toFixed(1)), Number(clamp(p[1], 1, 127).toFixed(1))];
}

// @section perp_dist | 计算二维点到线段的最短垂直距离
function perpDist(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-6) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2, 0, 1);
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

// @section rdp_simplify | 使用道格拉斯普克算法简化折线点集
function rdpSimplify(pts, eps) {
  if (pts.length <= 2) return pts.slice();
  let maxD = 0, idx = 0;
  const a = pts[0], b = pts[pts.length - 1];
  for (let i = 1; i < pts.length - 1; i++) {
    const d = perpDist(pts[i], a, b);
    if (d > maxD) { maxD = d; idx = i; }
  }
  if (maxD > eps) {
    const left = rdpSimplify(pts.slice(0, idx + 1), eps);
    const right = rdpSimplify(pts.slice(idx), eps);
    return [...left.slice(0, -1), ...right];
  }
  return [a, b];
}

// @section trim_hooks | 裁除手绘笔画起止端微小的反向回钩
function trimHooks(pts) {
  if (pts.length < 6) return pts.slice();
  let start = 0, end = pts.length - 1;
  // Trim tiny start reversal hook
  for (let k = 0; k < 2 && end - start >= 4; k++) {
    const a = pts[start], b = pts[start + 1], c = pts[start + 2];
    const l1 = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const l2 = Math.hypot(c[0] - b[0], c[1] - b[1]);
    if (l1 < 5.5 && l2 > 0.5) {
      const dot = ((b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1])) / (Math.max(1e-4, l1 * l2));
      if (dot < -0.25) start++;
      else break;
    } else break;
  }
  // Trim tiny end reversal hook
  for (let k = 0; k < 2 && end - start >= 4; k++) {
    const a = pts[end - 2], b = pts[end - 1], c = pts[end];
    const l1 = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const l2 = Math.hypot(c[0] - b[0], c[1] - b[1]);
    if (l2 < 5.5 && l1 > 0.5) {
      const dot = ((b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1])) / (Math.max(1e-4, l1 * l2));
      if (dot < -0.25) end--;
      else break;
    } else break;
  }
  return pts.slice(start, end + 1);
}

// @section taubin_smooth | 对折线顶点执行无收缩陶宾平滑滤波
function taubinSmooth(pts, passes = 3, lambda = 0.5, mu = -0.53) {
  if (pts.length <= 2) return pts.slice();
  let cur = pts.map(p => [p[0], p[1]]);
  const step = (arr, factor) => {
    const next = arr.map(p => [p[0], p[1]]);
    for (let i = 1; i < arr.length - 1; i++) {
      const avgX = (arr[i - 1][0] + arr[i + 1][0]) * 0.5;
      const avgY = (arr[i - 1][1] + arr[i + 1][1]) * 0.5;
      next[i][0] = arr[i][0] + (avgX - arr[i][0]) * factor;
      next[i][1] = arr[i][1] + (avgY - arr[i][1]) * factor;
    }
    return next;
  };
  for (let p = 0; p < passes; p++) {
    cur = step(cur, lambda);
    cur = step(cur, mu);
  }
  return cur;
}

// @section resample_uniform | 按弧长等距重采样折线控制点
function resampleUniform(pts, targetCount) {
  if (pts.length <= 2) return pts.slice();
  const arc = buildPolylineArc(pts);
  const n = Math.max(2, targetCount);
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = arc.at(i / (n - 1));
    out.push([p.x, p.y]);
  }
  return out;
}

// @section is_monotonic_arc | 判断折线是否为无反向拐弯的单调弧段
function isMonotonicArc(pts) {
  if (pts.length <= 2) return true;
  if (pts.length > 18) return false;
  let pos = 0, neg = 0, totalTurn = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const ax = pts[i][0] - pts[i - 1][0], ay = pts[i][1] - pts[i - 1][1];
    const bx = pts[i + 1][0] - pts[i][0], by = pts[i + 1][1] - pts[i][1];
    const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
    if (la < 1 || lb < 1) continue;
    const cross = (ax * by - ay * bx) / (la * lb);
    const dot = clamp((ax * bx + ay * by) / (la * lb), -1, 1);
    const ang = Math.acos(dot);
    totalTurn += ang;
    if (Math.abs(cross) > 0.14) {
      if (cross > 0) pos += ang;
      else neg += ang;
    }
  }
  if (totalTurn > 2.75) return false; // > ~158 deg spiral/loop -> keep polyline
  const minor = Math.min(pos, neg);
  const major = Math.max(pos, neg);
  return minor <= Math.max(0.22, major * 0.18);
}

// @section fit_cubic_bezier | 基于弦长最小二乘法将折线拟合为三次贝塞尔曲线
/**
 * Fit a single cubic Bézier [P0, P1, P2, P3] to a polyline using chord-length least squares.
 */
export function fitCubicBezier(pts) {
  const n = pts.length;
  const p0 = pts[0], p3 = pts[n - 1];
  const chord = Math.max(1e-4, Math.hypot(p3[0] - p0[0], p3[1] - p0[1]));
  if (n <= 2) {
    return {
      points: [p0, [lerp(p0[0], p3[0], 1 / 3), lerp(p0[1], p3[1], 1 / 3)], [lerp(p0[0], p3[0], 2 / 3), lerp(p0[1], p3[1], 2 / 3)], p3],
      maxError: 0
    };
  }

  // Chord-length parameterization
  const u = new Float64Array(n);
  let acc = 0;
  for (let i = 1; i < n; i++) {
    acc += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    u[i] = acc;
  }
  const total = Math.max(1e-4, acc);
  for (let i = 0; i < n; i++) u[i] /= total;

  // Estimate inward unit tangents at start and end
  const kEnd = Math.min(n - 1, Math.max(1, Math.floor(n * 0.2)));
  let t1x = pts[kEnd][0] - p0[0], t1y = pts[kEnd][1] - p0[1];
  const l1 = Math.max(1e-4, Math.hypot(t1x, t1y));
  t1x /= l1; t1y /= l1;

  const kStart = Math.max(0, n - 1 - kEnd);
  let t2x = pts[kStart][0] - p3[0], t2y = pts[kStart][1] - p3[1];
  const l2 = Math.max(1e-4, Math.hypot(t2x, t2y));
  t2x /= l2; t2y /= l2;

  // Least-squares matrix C and RHS X (Schneider 1990)
  let c00 = 0, c01 = 0, c11 = 0, x0 = 0, x1 = 0;
  for (let i = 0; i < n; i++) {
    const t = u[i], mt = 1 - t;
    const b0 = mt * mt * mt;
    const b1 = 3 * mt * mt * t;
    const b2 = 3 * mt * t * t;
    const b3 = t * t * t;
    const a1x = t1x * b1, a1y = t1y * b1;
    const a2x = t2x * b2, a2y = t2y * b2;
    c00 += a1x * a1x + a1y * a1y;
    c01 += a1x * a2x + a1y * a2y;
    c11 += a2x * a2x + a2y * a2y;

    const bx = p0[0] * (b0 + b1) + p3[0] * (b2 + b3);
    const by = p0[1] * (b0 + b1) + p3[1] * (b2 + b3);
    const rx = pts[i][0] - bx, ry = pts[i][1] - by;
    x0 += a1x * rx + a1y * ry;
    x1 += a2x * rx + a2y * ry;
  }

  const det = c00 * c11 - c01 * c01;
  let alpha1 = chord / 3, alpha2 = chord / 3;
  if (Math.abs(det) > 1e-6) {
    alpha1 = (c11 * x0 - c01 * x1) / det;
    alpha2 = (c00 * x1 - c01 * x0) / det;
  }
  const minA = chord * 0.08, maxA = total * 0.85;
  if (!Number.isFinite(alpha1) || alpha1 < minA || alpha1 > maxA) alpha1 = clamp(chord / 3, 2, maxA);
  if (!Number.isFinite(alpha2) || alpha2 < minA || alpha2 > maxA) alpha2 = clamp(chord / 3, 2, maxA);

  const p1 = [p0[0] + t1x * alpha1, p0[1] + t1y * alpha1];
  const p2 = [p3[0] + t2x * alpha2, p3[1] + t2y * alpha2];

  // Evaluate max fitting error
  let maxError = 0;
  for (let i = 0; i < n; i++) {
    const t = u[i], mt = 1 - t;
    const ex = mt * mt * mt * p0[0] + 3 * mt * mt * t * p1[0] + 3 * mt * t * t * p2[0] + t * t * t * p3[0];
    const ey = mt * mt * mt * p0[1] + 3 * mt * mt * t * p1[1] + 3 * mt * t * t * p2[1] + t * t * t * p3[1];
    const err = Math.hypot(pts[i][0] - ex, pts[i][1] - ey);
    if (err > maxError) maxError = err;
  }
  return { points: [p0, p1, p2, p3], maxError };
}

// @section sample_catmull_rom | 沿控制锚点采样平滑的卡特穆尔罗姆样条曲线
/**
 * Evaluate a smooth centripetal-like Catmull-Rom spline through control anchors.
 * Guarantees 100% smooth C1 curve rendering for any freehand trajectory (S-curves, loops, arcs).
 */
export function sampleCatmullRom(anchors, segsPerSpan = 6) {
  if (!Array.isArray(anchors) || anchors.length < 2) return anchors || [];
  if (anchors.length === 2) return [anchors[0], anchors[1]];
  const n = anchors.length;
  const out = [];
  for (let i = 0; i < n - 1; i++) {
    const p0 = anchors[Math.max(0, i - 1)];
    const p1 = anchors[i];
    const p2 = anchors[i + 1];
    const p3 = anchors[Math.min(n - 1, i + 2)];
    const steps = i === n - 2 ? segsPerSpan : segsPerSpan;
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const t2 = t * t, t3 = t2 * t;
      const x = 0.5 * (
        (2 * p1[0]) +
        (-p0[0] + p2[0]) * t +
        (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
        (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3
      );
      const y = 0.5 * (
        (2 * p1[1]) +
        (-p0[1] + p2[1]) * t +
        (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
        (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3
      );
      out.push([clamp(x, 1, 127), clamp(y, 1, 127)]);
    }
  }
  out.push(anchors[n - 1]);
  return out;
}

// @section sample_ellipse_points | 按旋转角采样闭合椭圆区域轮廓点集
/**
 * Sample a rotated ellipse/circle contour centered at (cx, cy) with radii (rx, ry) and rotation (radians).
 */
export function sampleEllipsePoints(cx, cy, rx, ry, rotation = 0, steps = 48) {
  const cosR = Math.cos(rotation), sinR = Math.sin(rotation);
  const out = [];
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    const lx = Math.cos(a) * rx;
    const ly = Math.sin(a) * ry;
    out.push([
      cx + lx * cosR - ly * sinR,
      cy + lx * sinR + ly * cosR
    ]);
  }
  return out;
}

// @section correct_freehand_stroke | 自动去抖平滑并压缩手绘笔画为稀疏样条锚点
/**
 * Auto-correct a freehand stroke:
 * - Guaranteed 100% smooth output for ANY shape (arcs, S-curves, loops, spirals)
 * - Removes hand-jitter & start/end reversal hooks
 * - Snaps near-straight strokes to clean lines (standard/strong)
 * - Produces sparse, evenly-spaced smooth anchors rendered via Catmull-Rom spline
 */
export function correctFreehandStroke(rawPts, { level = "standard" } = {}) {
  if (!Array.isArray(rawPts) || rawPts.length < 2) {
    return { mode: "freehand", points: rawPts || [], rawPoints: rawPts || [], fittedKind: "raw" };
  }
  const cleanRaw = rawPts.map(roundPt);
  if (level === "off") {
    const pts = simplifyAndSmoothStroke(cleanRaw, 3.5);
    return { mode: "freehand", points: pts, rawPoints: cleanRaw, fittedKind: "raw" };
  }

  const trimmed = trimHooks(cleanRaw);
  const arc = buildPolylineArc(trimmed);
  const len = arc.length;
  const p0 = trimmed[0], pEnd = trimmed[trimmed.length - 1];
  const chord = Math.hypot(pEnd[0] - p0[0], pEnd[1] - p0[1]);

  if (len < 4 || trimmed.length <= 2) {
    return { mode: "freehand", points: [roundPt(p0), roundPt(pEnd)], rawPoints: cleanRaw, fittedKind: "raw" };
  }

  // 1. Near-straight line snap (standard / strong)
  if (level === "standard" || level === "strong") {
    let maxPerp = 0;
    for (let i = 1; i < trimmed.length - 1; i++) {
      const d = perpDist(trimmed[i], p0, pEnd);
      if (d > maxPerp) maxPerp = d;
    }
    const lineThresh = level === "strong" ? Math.max(4.0, len * 0.065) : Math.max(2.6, len * 0.042);
    if (maxPerp <= lineThresh && chord >= 8) {
      const mid = [lerp(p0[0], pEnd[0], 0.5), lerp(p0[1], pEnd[1], 0.5)];
      return {
        mode: "freehand",
        points: [roundPt(p0), roundPt(mid), roundPt(pEnd)],
        rawPoints: cleanRaw,
        fittedKind: "line"
      };
    }
  }

  // 2. Guaranteed 100% smooth pipeline: uniform resample -> multi-pass Taubin -> RDP/sparse anchors
  const denseCount = clamp(Math.round(len / 2.2), 8, 64);
  const uniform = resampleUniform(trimmed, denseCount);
  const smoothPasses = level === "light" ? 3 : (level === "strong" ? 7 : 5);
  const smoothed = taubinSmooth(uniform, smoothPasses);

  // Compress into clean sparse anchors (5..14 points) so Catmull-Rom spline is silky & easily draggable
  const anchorStep = level === "light" ? 9 : (level === "strong" ? 16 : 12);
  const targetAnchors = clamp(Math.round(len / anchorStep) + 1, 4, 14);
  const anchors = resampleUniform(smoothed, targetAnchors);
  const finalAnchors = taubinSmooth(anchors, 2).map(roundPt);

  return { mode: "freehand", points: finalAnchors, rawPoints: cleanRaw, fittedKind: "smooth" };
}

// @section smooth_existing_curve | 对已有贝塞尔或手绘曲线追加一次平滑迭代
/**
 * Apply one additional smoothing pass to an existing curve in-place (returns updated fields).
 */
export function smoothExistingCurve(curve) {
  if (!curve?.points || curve.points.length < 3) return curve;
  if (curve.mode === "bezier" && curve.points.length === 4) {
    const [p0, p1, p2, p3] = curve.points;
    const ideal1 = [lerp(p0[0], p3[0], 1 / 3), lerp(p0[1], p3[1], 1 / 3)];
    const ideal2 = [lerp(p0[0], p3[0], 2 / 3), lerp(p0[1], p3[1], 2 / 3)];
    return {
      ...curve,
      points: [
        roundPt(p0),
        roundPt([lerp(p1[0], ideal1[0], 0.18), lerp(p1[1], ideal1[1], 0.18)]),
        roundPt([lerp(p2[0], ideal2[0], 0.18), lerp(p2[1], ideal2[1], 0.18)]),
        roundPt(p3)
      ]
    };
  }
  const smoothed = taubinSmooth(curve.points, 3).map(roundPt);
  return { ...curve, points: smoothed };
}

// @section fit_curve_to_bezier | 将手绘曲线转换为可编辑四点三次贝塞尔曲线
/**
 * Convert a freehand curve into an editable 4-point cubic Bézier curve.
 */
export function fitCurveToBezier(curve) {
  if (!curve?.points || curve.points.length < 2) return curve;
  if (curve.mode === "bezier" && curve.points.length === 4) return curve;
  const fit = fitCubicBezier(curve.points);
  return { ...curve, mode: "bezier", points: fit.points.map(roundPt), fittedKind: "bezier" };
}

// @section summarize_curve_geometry | 提取单条曲线或区域的结构化几何与时序摘要
/**
 * Compute structured geometric & timing summary of a curve or region for AI blueprint prompt injection.
 */
export function summarizeCurveGeometry(curve, frameCount = 24, fps = 24) {
  const fStart = curve?.frameStart ?? 0;
  const fEnd = Math.max(fStart + 1, curve?.frameEnd ?? Math.min(frameCount - 1, fStart + 10));
  const peakF = clamp(curve?.peakFrame ?? Math.round((fStart + fEnd) * 0.5), fStart, fEnd);
  const dur = Math.max(0.1, frameCount / Math.max(1, fps));
  const tStart = Number(((fStart / Math.max(1, frameCount)) * dur).toFixed(3));
  const tEnd = Number((((fEnd + 1) / Math.max(1, frameCount)) * dur).toFixed(3));
  const tPeak = Number((((peakF + 0.5) / Math.max(1, frameCount)) * dur).toFixed(3));

  if (curve?.mode === "ellipse") {
    const cx = Number(clamp(curve.cx ?? 64, 1, 127).toFixed(1));
    const cy = Number(clamp(curve.cy ?? 64, 1, 127).toFixed(1));
    const rx = Number(clamp(curve.rx ?? 24, 2, 62).toFixed(1));
    const ry = Number(clamp(curve.ry ?? 14, 2, 62).toFixed(1));
    const rotRad = Number(curve.rotation || 0);
    const rotationDeg = Math.round((rotRad * 180) / Math.PI);
    const isCircle = Math.abs(rx - ry) <= Math.max(1.5, Math.max(rx, ry) * 0.08);
    return {
      index: curve.index || 1,
      kind: "region",
      mode: "ellipse",
      cx,
      cy,
      rx,
      ry,
      rotationDeg,
      isCircle,
      frameStart: fStart,
      frameEnd: fEnd,
      peakFrame: peakF,
      tStart,
      tEnd,
      tPeak,
      note: String(curve.note || "").trim()
    };
  }

  const pts = curve?.points || [];
  let startPt = [64, 64], endPt = [64, 64], lengthPx = 0, keyPoints = [];
  if (pts.length >= 2) {
    startPt = roundPt(pts[0]);
    endPt = roundPt(pts[pts.length - 1]);
    if (curve.mode === "bezier" && pts.length === 4) {
      const [p0, p1, p2, p3] = pts;
      let prev = p0;
      for (let i = 1; i <= 20; i++) {
        const t = i / 20, mt = 1 - t;
        const x = mt * mt * mt * p0[0] + 3 * mt * mt * t * p1[0] + 3 * mt * t * t * p2[0] + t * t * t * p3[0];
        const y = mt * mt * mt * p0[1] + 3 * mt * mt * t * p1[1] + 3 * mt * t * t * p2[1] + t * t * t * p3[1];
        lengthPx += Math.hypot(x - prev[0], y - prev[1]);
        prev = [x, y];
      }
      keyPoints = pts.map(roundPt);
    } else {
      const smoothPts = sampleCatmullRom(pts, 5);
      const arc = buildPolylineArc(smoothPts);
      lengthPx = arc.length;
      const sampleN = Math.min(10, Math.max(4, pts.length));
      keyPoints = resampleUniform(smoothPts, sampleN).map(roundPt);
    }
  }
  const dx = endPt[0] - startPt[0], dy = endPt[1] - startPt[1];
  const dl = Math.max(1e-4, Math.hypot(dx, dy));
  return {
    index: curve.index || 1,
    kind: "trajectory",
    mode: curve.mode || "freehand",
    points: keyPoints,
    frameStart: fStart,
    frameEnd: fEnd,
    peakFrame: peakF,
    tStart,
    tEnd,
    tPeak,
    startPt,
    endPt,
    lengthPx: Number(lengthPx.toFixed(1)),
    dir: [Number((dx / dl).toFixed(2)), Number((dy / dl).toFixed(2))],
    angleDeg: Math.round((Math.atan2(dy, dx) * 180) / Math.PI),
    note: String(curve.note || "").trim()
  };
}

// @section simplify_and_smooth_stroke | 简化并切角平滑原始手绘折线为方向控制点
/**
 * Simplify & smooth a raw freehand polyline into clean directional control points.
 */
export function simplifyAndSmoothStroke(rawPts, minStep = 3.2) {
  if (!Array.isArray(rawPts) || rawPts.length < 2) return rawPts || [];
  const resampled = [rawPts[0]];
  let last = rawPts[0];
  for (let i = 1; i < rawPts.length; i++) {
    const p = rawPts[i];
    if (Math.hypot(p[0] - last[0], p[1] - last[1]) >= minStep || i === rawPts.length - 1) {
      resampled.push(p);
      last = p;
    }
  }
  if (resampled.length <= 2) {
    return resampled.map(p => [Number(p[0].toFixed(1)), Number(p[1].toFixed(1))]);
  }
  // One pass of Chaikin corner-cutting (preserving exact start/end)
  const out = [resampled[0]];
  for (let i = 0; i < resampled.length - 1; i++) {
    const a = resampled[i], b = resampled[i + 1];
    out.push([lerp(a[0], b[0], 0.25), lerp(a[1], b[1], 0.25)]);
    out.push([lerp(a[0], b[0], 0.75), lerp(a[1], b[1], 0.75)]);
  }
  out.push(resampled[resampled.length - 1]);
  // Cap to <= 40 points evenly spaced
  const maxPts = 40;
  let finalPts = out;
  if (out.length > maxPts) {
    finalPts = [];
    for (let k = 0; k < maxPts; k++) {
      const idx = Math.round((k / (maxPts - 1)) * (out.length - 1));
      finalPts.push(out[idx]);
    }
  }
  return finalPts.map(p => [Number(p[0].toFixed(1)), Number(p[1].toFixed(1))]);
}

// @section build_polyline_arc | 构建折线弧长查找表（含零分配采样方法）
function buildPolylineArc(points) {
  const n = points.length;
  const dists = new Float32Array(n);
  let acc = 0;
  for (let i = 1; i < n; i++) {
    const dx = points[i][0] - points[i - 1][0];
    const dy = points[i][1] - points[i - 1][1];
    acc += Math.sqrt(dx * dx + dy * dy);
    dists[i] = acc;
  }
  const total = Math.max(1e-4, acc);
  const atInto = (s, out) => {
    const target = clamp(s, 0, 1) * total;
    let lo = 0, hi = n - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (dists[mid] <= target) lo = mid; else hi = mid;
    }
    const segLen = Math.max(1e-4, dists[lo + 1] - dists[lo]);
    const f = clamp((target - dists[lo]) / segLen, 0, 1);
    const a = points[lo], b = points[lo + 1];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const l = Math.max(1e-4, Math.sqrt(dx * dx + dy * dy));
    out.x = a[0] + dx * f;
    out.y = a[1] + dy * f;
    out.tx = dx / l;
    out.ty = dy / l;
    return out;
  };
  const at = s => atInto(s, { x: 0, y: 0, tx: 0, ty: 0 });
  return { length: total, at, atInto };
}

const isFinitePoint = p => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);
const hasFinitePoints = (pts, minLen = 2) => Array.isArray(pts) && pts.length >= minLen && pts.every(isFinitePoint);

// @section rasterize_freehand_curve | 光栅化手绘折线曲线并内联写入白模
function rasterizeFreehandCurve(surf, curve, tex, tl, seed, frame) {
  const rawPts = curve.points;
  if (!hasFinitePoints(rawPts, 2)) return null;
  const pts = rawPts.length >= 3 ? sampleCatmullRom(rawPts, 5) : rawPts;
  const arc = buildPolylineArc(pts);
  const head = clamp(tl.head ?? 1, 0, 1);
  const tail = clamp(tl.tail ?? 0, 0, head);
  if (head - tail < 0.01) return null;

  const peakW = clamp(curve.widthPeak ?? 12, 2, 28);
  const samples = Math.max(16, Math.ceil((head - tail) * arc.length * 1.4));
  const hasTex = Boolean(tex && typeof tex.sample === "function");
  const isPositionalTex = hasTex && tex.sample.length >= 2;
  const erode = tl.erode || 0;
  const texLife = tl.life ?? 0.5;
  const texReveal = tl.reveal ?? 1;
  const arcPt = { x: 0, y: 0, tx: 0, ty: 0 };

  const { w, h, level, tint, zone: zoneArr, flowX, flowY, ucoord, activeTint } = surf;
  const wm1 = w - 1, hm1 = h - 1;
  let fMinY = h, fMaxY = -1;
  let uMinY = h, uMaxY = -1;
  const f03 = frame * 0.3;

  for (let i = 0; i <= samples; i++) {
    const k = i / samples; // 0 = tail, 1 = head
    const s = lerp(tail, head, k);
    const pt = arc.atInto(s, arcPt);
    const x = pt.x, y = pt.y, tx = pt.tx, ty = pt.ty;
    const nx = -ty, ny = tx;
    const widthProfile = Math.sin(clamp(s, 0, 1) * Math.PI) * 0.85 + 0.15;
    const halfW = Math.max(1, peakW * 0.5 * widthProfile * (0.35 + 0.65 * k));
    const wSteps = Math.max(1, Math.ceil(halfW * 1.5));
    const nxW = nx * halfW, nyW = ny * halfW;
    const hasFlow = Boolean(tx || ty);
    const crossW = halfW * 2;

    for (let j = -wSteps; j <= wSteps; j++) {
      const vNorm = j / wSteps;
      const v01 = (vNorm + 1) * 0.5;
      const px = x + nxW * vNorm;
      const py = y + nyW * vNorm;
      let lv = 0;
      if (hasTex) {
        const dist = vNorm < 0 ? -vNorm : vNorm;
        const tc = { s, v: v01, rel: k, cross: crossW, life: texLife, erode, reveal: texReveal, seed, frame, u: k, dist };
        const val = isPositionalTex ? tex.sample(k, v01, tc) : tex.sample(tc);
        if (val > 0) lv = Math.round(clamp(val * (1 - erode * 0.7), 1, 6));
      } else {
        const core = 1 - (vNorm < 0 ? -vNorm : vNorm);
        const n = fbm2(k * 6 - f03, vNorm * 2.5, seed, 2);
        const d = core * (0.5 + 0.5 * k) - erode * n * 0.7;
        if (d > 0.14) lv = Math.round(clamp(1 + d * 5.2, 1, 6));
      }
      if (lv > 0) {
        const xi = Math.round(px), yi = Math.round(py);
        if (xi >= 1 && yi >= 1 && xi < wm1 && yi < hm1) {
          const idx = yi * w + xi;
          if (lv > level[idx]) {
            level[idx] = lv;
            tint[idx] = activeTint;
            zoneArr[idx] = 0;
            if (hasFlow) {
              flowX[idx] = tx;
              flowY[idx] = ty;
              if (yi < fMinY) fMinY = yi;
              if (yi > fMaxY) fMaxY = yi;
            }
            ucoord[idx] = k;
            if (yi < uMinY) uMinY = yi;
            if (yi > uMaxY) uMaxY = yi;
          }
        }
      }
    }
  }
  if (fMinY < surf._fMinY) surf._fMinY = fMinY;
  if (fMaxY > surf._fMaxY) surf._fMaxY = fMaxY;
  if (uMinY < surf._uMinY) surf._uMinY = uMinY;
  if (uMaxY > surf._uMaxY) surf._uMaxY = uMaxY;

  const hp = arc.atInto(head, arcPt);
  surf.addLight(hp.x, hp.y, peakW * 1.2, 0.45 * (1 - erode));
  surf.addDarkRim(2);
  return {
    headX: hp.x,
    headY: hp.y,
    dirX: hp.tx,
    dirY: hp.ty,
    speed: clamp(arc.length / 80, 0.3, 1),
    area: clamp(peakW / 20, 0.2, 1)
  };
}

// @section rasterize_ellipse_region | 光栅化椭圆法阵区域并内联写入白模
function rasterizeEllipseRegion(surf, curve, tex, tl, seed, frame) {
  const cx = Number.isFinite(curve.cx) ? curve.cx : 64;
  const cy = Number.isFinite(curve.cy) ? curve.cy : 64;
  const rx = Math.max(2, Number.isFinite(curve.rx) ? curve.rx : 24);
  const ry = Math.max(2, Number.isFinite(curve.ry) ? curve.ry : 14);
  const rot = Number.isFinite(Number(curve.rotation)) ? Number(curve.rotation) : 0;
  const life = clamp(tl.life ?? 0.5, 0, 1);
  const scale = 0.72 + 0.34 * Math.sin(life * Math.PI * 0.85);
  const pts = sampleEllipsePoints(cx, cy, rx * scale, ry * scale, rot, 56);
  const arc = buildPolylineArc(pts);
  const peakW = clamp((curve.widthPeak ?? 10) * 0.65, 2, 18);
  const samples = Math.max(28, Math.ceil(arc.length * 1.4));
  const erode = tl.erode || 0;
  const texReveal = tl.reveal ?? 1;
  const hasTex = Boolean(tex && typeof tex.sample === "function");
  const isPositionalTex = hasTex && tex.sample.length >= 2;
  const arcPt = { x: 0, y: 0, tx: 0, ty: 0 };

  const { w, h, level, tint, zone: zoneArr, flowX, flowY, ucoord, activeTint } = surf;
  const wm1 = w - 1, hm1 = h - 1;
  let fMinY = h, fMaxY = -1;
  let uMinY = h, uMaxY = -1;
  const halfW = Math.max(1, peakW * 0.5 * (1 - erode * 0.45));
  const crossW = halfW * 2;
  const wSteps = Math.max(1, Math.ceil(halfW * 1.4));
  const f025 = frame * 0.25;

  for (let i = 0; i <= samples; i++) {
    const k = i / samples;
    const pt = arc.atInto(k, arcPt);
    const x = pt.x, y = pt.y, tx = pt.tx, ty = pt.ty;
    const nxW = -ty * halfW, nyW = tx * halfW;
    const hasFlow = Boolean(tx || ty);
    for (let j = -wSteps; j <= wSteps; j++) {
      const vNorm = j / wSteps;
      const v01 = (vNorm + 1) * 0.5;
      const px = x + nxW * vNorm;
      const py = y + nyW * vNorm;
      let lv = 0;
      if (hasTex) {
        const dist = vNorm < 0 ? -vNorm : vNorm;
        const tc = { s: k, v: v01, rel: 1, cross: crossW, life, erode, reveal: texReveal, seed, frame, u: k, dist };
        const val = isPositionalTex ? tex.sample(k, v01, tc) : tex.sample(tc);
        if (val > 0) lv = Math.round(clamp(val * (1 - erode * 0.65), 1, 6));
      } else {
        const core = 1 - (vNorm < 0 ? -vNorm : vNorm);
        const n = fbm2(k * 8 - f025, vNorm * 2.2, seed, 2);
        const d = core - erode * n * 0.7;
        if (d > 0.14) lv = Math.round(clamp(1 + d * 5.2, 1, 6));
      }
      if (lv > 0) {
        const xi = Math.round(px), yi = Math.round(py);
        if (xi >= 1 && yi >= 1 && xi < wm1 && yi < hm1) {
          const idx = yi * w + xi;
          if (lv > level[idx]) {
            level[idx] = lv;
            tint[idx] = activeTint;
            zoneArr[idx] = 0;
            if (hasFlow) {
              flowX[idx] = tx;
              flowY[idx] = ty;
              if (yi < fMinY) fMinY = yi;
              if (yi > fMaxY) fMaxY = yi;
            }
            ucoord[idx] = k;
            if (yi < uMinY) uMinY = yi;
            if (yi > uMaxY) uMaxY = yi;
          }
        }
      }
    }
  }
  if (fMinY < surf._fMinY) surf._fMinY = fMinY;
  if (fMaxY > surf._fMaxY) surf._fMaxY = fMaxY;
  if (uMinY < surf._uMinY) surf._uMinY = uMinY;
  if (uMaxY > surf._uMaxY) surf._uMaxY = uMaxY;
  surf.addLight(cx, cy, Math.max(rx, ry) * 0.9, 0.35 * (1 - erode));
  surf.addDarkRim(2);
  return {
    headX: cx,
    headY: cy,
    dirX: Math.cos(rot),
    dirY: Math.sin(rot),
    speed: 0.5,
    area: clamp((rx + ry) / 60, 0.2, 1)
  };
}

// @section is_custom_shape_frame_active | 判断自定义形态图层在指定帧是否存在活跃曲线
export function isCustomShapeFrameActive(layer, registry, frame) {
  const curves = layer.curves || layer.customShape?.curves || [];
  for (let idx = 0; idx < curves.length; idx++) {
    const c = curves[idx];
    if (!c || typeof c !== "object") continue;
    const fStart = Number.isFinite(c.frameStart) ? c.frameStart : 0;
    const fEnd = Math.max(fStart + 1, Number.isFinite(c.frameEnd) ? c.frameEnd : 12);
    if (frame < fStart || frame > fEnd) continue;
    if (c.mode === "ellipse") return true;
    const span = Math.max(1, fEnd - fStart + 1);
    const life = (frame - fStart + 0.55) / span;
    const peakF = clamp(Number.isFinite(c.peakFrame) ? c.peakFrame : Math.round((fStart + fEnd) * 0.5), fStart, fEnd);
    const revealFrac = clamp((peakF - fStart + 0.55) / span, 0.1, 0.92);
    const tex = registry.get("texture", c.brushId || "crescent_blade") || registry.get("texture", "crescent_blade");
    const tl = tex.timeline(life, revealFrac);
    if (c.mode === "bezier" && hasFinitePoints(c.points, 4) && c.points.length === 4) {
      if (tl.head - tl.tail >= 0.004) return true;
    } else if (hasFinitePoints(c.points, 2)) {
      const head = clamp(tl.head ?? 1, 0, 1);
      const tail = clamp(tl.tail ?? 0, 0, head);
      if (head - tail >= 0.01) return true;
    }
  }
  return false;
}

// @section render_custom_shape_frame | 渲染多曲线自定义形态图层的单帧
export function renderCustomShapeFrame(surf, layer, registry, frame) {
  const curves = layer.curves || layer.customShape?.curves || [];
  if (!curves.length) return null;

  let hitAny = false;
  let lastTele = null;
  let maxImpact = 0;

  for (let idx = 0; idx < curves.length; idx++) {
    const c = curves[idx];
    if (!c || typeof c !== "object") continue;
    const fStart = Number.isFinite(c.frameStart) ? c.frameStart : 0;
    const fEnd = Math.max(fStart + 1, Number.isFinite(c.frameEnd) ? c.frameEnd : 12);
    if (frame < fStart || frame > fEnd) continue;

    const span = Math.max(1, fEnd - fStart + 1);
    const life = (frame - fStart + 0.55) / span;
    const peakF = clamp(Number.isFinite(c.peakFrame) ? c.peakFrame : Math.round((fStart + fEnd) * 0.5), fStart, fEnd);
    const revealFrac = clamp((peakF - fStart + 0.55) / span, 0.1, 0.92);
    const tex = registry.get("texture", c.brushId || "crescent_blade") || registry.get("texture", "crescent_blade");
    const tl = tex.timeline(life, revealFrac);
    const seed = (layer.seed || 501) + idx * 43;

    let t = null;
    if (c.mode === "ellipse") {
      t = rasterizeEllipseRegion(surf, c, tex, { ...tl, life }, seed, frame);
    } else if (c.mode === "bezier" && hasFinitePoints(c.points, 4) && c.points.length === 4) {
      const geom = {
        mode: "center",
        center: c.points,
        width: { start: 0.1, peak: c.widthPeak ?? 13, end: 0.12, peakAt: 0.55 },
        bias: 0.28,
        flip: true
      };
      const rb = buildRibbon(geom);
      t = rasterizeRibbon(surf, rb, tex, tl, { seed, zSplit: { enabled: false } });
    } else {
      t = rasterizeFreehandCurve(surf, c, tex, { ...tl, life }, seed, frame);
    }

    if (t) {
      hitAny = true;
      lastTele = t;
      const imp = frame === peakF ? 1 : (frame === peakF + 1 ? 0.6 : 0);
      if (imp > maxImpact) maxImpact = imp;
    }
  }

  if (!hitAny || !lastTele) return null;
  return { ...lastTele, impact: maxImpact };
}
