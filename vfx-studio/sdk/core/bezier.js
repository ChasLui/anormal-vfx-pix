/** Cubic Bézier with arc-length parameterization (s ∈ [0,1] is uniform along the path). */
import { clamp } from "./math.js";

// @section cubic_point | 计算三次贝塞尔曲线采样点
export function cubicPoint(p, t) {
  const [p0, p1, p2, p3] = p;
  const mt = 1 - t;
  const a = mt * mt * mt, b = 3 * mt * mt * t, c = 3 * mt * t * t, d = t * t * t;
  return [
    a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0],
    a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1]
  ];
}

// @section cubic_tangent | 计算三次贝塞尔曲线单位切向量
export function cubicTangent(p, t) {
  const [p0, p1, p2, p3] = p;
  const mt = 1 - t;
  const a = 3 * mt * mt, b = 6 * mt * t, c = 3 * t * t;
  let x = a * (p1[0] - p0[0]) + b * (p2[0] - p1[0]) + c * (p3[0] - p2[0]);
  let y = a * (p1[1] - p0[1]) + b * (p2[1] - p1[1]) + c * (p3[1] - p2[1]);
  let l = Math.sqrt(x * x + y * y);
  if (l < 1e-6) {
    x = p3[0] - p0[0];
    y = p3[1] - p0[1];
    l = Math.sqrt(x * x + y * y) || 1;
  }
  return [x / l, y / l];
}

// @section arc_curve | 等弧长参数化三次贝塞尔曲线
export class ArcCurve {
  constructor(points, samples = 96) {
    const safeSamples = Math.max(1, samples | 0);
    this.points = points;
    this.samples = safeSamples;
    this.ts = new Float32Array(safeSamples + 1);
    this.ls = new Float32Array(safeSamples + 1);
    const p0 = points[0], p1 = points[1], p2 = points[2], p3 = points[3];
    this._x0 = p0[0]; this._y0 = p0[1];
    this._x1 = p1[0]; this._y1 = p1[1];
    this._x2 = p2[0]; this._y2 = p2[1];
    this._x3 = p3[0]; this._y3 = p3[1];
    this._dx01 = this._x1 - this._x0; this._dy01 = this._y1 - this._y0;
    this._dx12 = this._x2 - this._x1; this._dy12 = this._y2 - this._y1;
    this._dx23 = this._x3 - this._x2; this._dy23 = this._y3 - this._y2;
    this._lastLo = 1;
    let px = p0[0], py = p0[1], acc = 0;
    for (let i = 0; i <= safeSamples; i++) {
      const t = i / safeSamples;
      const mt = 1 - t;
      const a = mt * mt * mt, b = 3 * mt * mt * t, c = 3 * mt * t * t, d = t * t * t;
      const x = a * this._x0 + b * this._x1 + c * this._x2 + d * this._x3;
      const y = a * this._y0 + b * this._y1 + c * this._y2 + d * this._y3;
      const dx = x - px, dy = y - py;
      acc += Math.sqrt(dx * dx + dy * dy);
      this.ts[i] = t;
      this.ls[i] = acc;
      px = x; py = y;
    }
    this.length = Math.max(1e-6, acc);
  }

  // @section t_at | 弧长比例反查贝塞尔参数（单调步进缓存与二分回退）
  tAt(s) {
    const target = clamp(s) * this.length;
    const ls = this.ls;
    const n = this.samples;
    let lo = this._lastLo;
    if (!(lo > 0 && lo <= n && ls[lo - 1] < target && ls[lo] >= target)) {
      if (lo >= 0 && lo < n && ls[lo] < target && ls[lo + 1] >= target) {
        lo = lo + 1;
      } else {
        lo = 0;
        let hi = n;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (ls[mid] < target) lo = mid + 1; else hi = mid;
        }
      }
      this._lastLo = lo;
    }
    if (lo === 0) return 0;
    const l0 = ls[lo - 1], l1 = ls[lo];
    const f = l1 > l0 ? (target - l0) / (l1 - l0) : 0;
    const ts = this.ts;
    return ts[lo - 1] + (ts[lo] - ts[lo - 1]) * f;
  }

  // @section at_into | 零分配写入弧长对应坐标与单位切线
  atInto(s, out) {
    const t = this.tAt(s);
    const mt = 1 - t;
    const mt2 = mt * mt, t2 = t * t;
    const a = mt2 * mt, b = 3 * mt2 * t, c = 3 * mt * t2, d = t2 * t;
    out.x = a * this._x0 + b * this._x1 + c * this._x2 + d * this._x3;
    out.y = a * this._y0 + b * this._y1 + c * this._y2 + d * this._y3;
    const ta = 3 * mt2, tb = 6 * mt * t, tc = 3 * t2;
    let tx = ta * this._dx01 + tb * this._dx12 + tc * this._dx23;
    let ty = ta * this._dy01 + tb * this._dy12 + tc * this._dy23;
    let l = Math.sqrt(tx * tx + ty * ty);
    if (l < 1e-6) {
      tx = this._x3 - this._x0;
      ty = this._y3 - this._y0;
      l = Math.sqrt(tx * tx + ty * ty) || 1;
    }
    const invL = 1 / l;
    out.tx = tx * invL;
    out.ty = ty * invL;
    return out;
  }

  // @section at | 返回弧长对应坐标与单位切线对象
  at(s) {
    return this.atInto(s, { x: 0, y: 0, tx: 0, ty: 0 });
  }

  // @section nearest | 查找曲线上距离目标点最近的弧长位置
  nearest(x, y, steps = 160) {
    let best = 0, bestD = Infinity;
    const tmp = { x: 0, y: 0, tx: 0, ty: 0 };
    for (let i = 0; i <= steps; i++) {
      const s = i / steps;
      this.atInto(s, tmp);
      const dx = tmp.x - x, dy = tmp.y - y;
      const d = dx * dx + dy * dy;
      if (d < bestD) { bestD = d; best = s; }
    }
    return { s: best, dist: Math.sqrt(bestD) };
  }
}
