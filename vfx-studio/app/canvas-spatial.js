/**
 * Zero-dependency 2D Spatial Hash Grid, Deterministic Node Metrics Estimator,
 * and Cubic Bezier Geometry / Hit-Testing utilities for high-performance GraphCanvas.
 * Strictly browser-safe: zero node:*, zero Buffer, zero Math.random().
 */
import { clamp } from "../sdk/core/math.js";

const DEFAULT_CELL_SIZE = 512;

export const NODE_DEFAULT_WIDTHS = Object.freeze({
  texture: 214,
  palette: 214,
  element: 214,
  trait: 232,
  ribbon: 264,
  curve: 264,
  body: 264,
  custom_shape: 264,
  projectile: 260,
  beam: 260,
  emitter: 260,
  mc_shader: 252,
  mc_postfx: 238,
  stage: 368
});

export const NODE_DEFAULT_HEIGHTS = Object.freeze({
  texture: 118,
  palette: 148,
  element: 128,
  trait: 148,
  ribbon: 356,
  curve: 356,
  body: 344,
  custom_shape: 236,
  projectile: 382,
  beam: 332,
  emitter: 382,
  mc_shader: 248,
  mc_postfx: 214,
  stage: 320
});

// Port row indices per node type & direction for accurate off-screen / LOD port anchor fallback
const PORT_ROW_INDEX = Object.freeze({
  texture: { "out:texture": 1.6 },
  palette: { "out:palette": 0.9 },
  element: { "in:palette": 0.85, "out:element": 1.95 },
  trait: { "in:element": 0.35, "out:trait": 0.35 },
  custom_shape: { "in:palette": 0.35, "in:element": 1.35, "in:trait": 2.35, "in:shader": 3.35 },
  ribbon: { "in:texture": 0.35, "in:palette": 1.35, "in:element": 2.35, "in:trait": 3.35, "in:shader": 4.35 },
  curve: { "in:texture": 0.35, "in:palette": 1.35, "in:element": 2.35, "in:trait": 3.35, "in:shader": 4.35 },
  body: { "in:palette": 0.35, "in:element": 1.35, "in:trait": 2.35, "in:shader": 3.35 },
  projectile: { "in:texture": 0.35, "in:palette": 1.35, "in:element": 2.35, "in:trait": 3.35, "in:shader": 4.35 },
  beam: { "in:texture": 0.35, "in:palette": 1.35, "in:element": 2.35, "in:trait": 3.35, "in:shader": 4.35 },
  emitter: { "in:palette": 0.35, "in:element": 1.35, "in:trait": 2.35, "in:shader": 4.35 },
  mc_shader: { "out:shader": 0.35 }
});

// @section estimate_node_size | 依据节点类型返回与 CSS 样式一致的确定性默认尺寸
export function estimateNodeSize(node) {
  const type = node?.type || "";
  return {
    w: NODE_DEFAULT_WIDTHS[type] || 236,
    h: NODE_DEFAULT_HEIGHTS[type] || 160
  };
}

// @section estimate_port_offset | 为离屏或 LOD 代理节点估算相对节点左上角的精确端口锚点偏移
export function estimatePortOffset(node, portType, dir, width, height) {
  const rows = PORT_ROW_INDEX[node?.type];
  const rowIdx = rows ? rows[`${dir}:${portType}`] : undefined;
  if (rowIdx === undefined) return null;
  const w = Number.isFinite(width) && width > 0 ? width : (NODE_DEFAULT_WIDTHS[node?.type] || 236);
  const h = Number.isFinite(height) && height > 0 ? height : (NODE_DEFAULT_HEIGHTS[node?.type] || 160);
  const dx = dir === "out" ? (w - 1) : 1;
  const dy = clamp(48 + rowIdx * 25, 42, Math.max(48, h - 18));
  return { dx, dy };
}

// @section compute_wire_geometry | 无字符串分配计算三次贝塞尔连线控制点与紧致包围盒
export function computeWireGeometry(x0, y0, x1, y1, out = {}) {
  const spanX = x1 - x0;
  const dx = clamp(Math.abs(spanX) * 0.48, 52, 240);
  let cy1 = y0;
  let cy2 = y1;
  if (spanX < -16 && Math.abs(y1 - y0) < 36) {
    const lift = (y1 >= y0 ? -1 : 1) * 44;
    cy1 = y0 + lift;
    cy2 = y1 + lift;
  }
  const cx1 = x0 + dx;
  const cx2 = x1 - dx;

  out.x0 = x0;
  out.y0 = y0;
  out.cx1 = cx1;
  out.cy1 = cy1;
  out.cx2 = cx2;
  out.cy2 = cy2;
  out.x1 = x1;
  out.y1 = y1;

  // Convex hull of cubic Bezier control points conservatively bounds the entire curve
  out.minX = Math.min(x0, cx1, cx2, x1);
  out.minY = Math.min(y0, cy1, cy2, y1);
  out.maxX = Math.max(x0, cx1, cx2, x1);
  out.maxY = Math.max(y0, cy1, cy2, y1);
  return out;
}

// @section point_seg_dist_sq | 计算点到二维线段的平方距离用于高速命中检测
function pointToSegmentDistSq(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-9) {
    return wx * wx + wy * wy;
  }
  let t = (wx * vx + wy * vy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return dx * dx + dy * dy;
}

// @section hit_test_cubic_bezier | 通过包围盒剪枝与分段折线近似检测点与三次贝塞尔曲线距离
export function hitTestCubicBezier(px, py, geom, threshold) {
  if (
    px < geom.minX - threshold
    || px > geom.maxX + threshold
    || py < geom.minY - threshold
    || py > geom.maxY + threshold
  ) {
    return Infinity;
  }
  const { x0, y0, cx1, cy1, cx2, cy2, x1, y1 } = geom;
  const steps = 14;
  let prevX = x0;
  let prevY = y0;
  let minSq = Infinity;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    const mt2 = mt * mt;
    const t2 = t * t;
    const a = mt2 * mt;
    const b = 3 * mt2 * t;
    const c = 3 * mt * t2;
    const d = t2 * t;
    const curX = a * x0 + b * cx1 + c * cx2 + d * x1;
    const curY = a * y0 + b * cy1 + c * cy2 + d * y1;
    const dSq = pointToSegmentDistSq(px, py, prevX, prevY, curX, curY);
    if (dSq < minSq) minSq = dSq;
    prevX = curX;
    prevY = curY;
  }
  return minSq;
}

// @section pack_cell_key | 将二维整数网格坐标编码为无字符串碰撞的数值键
const CELL_COORD_LIMIT = 16_000_000;
const MAX_CELLS_PER_ITEM = 64;

function cellKey(cx, cy) {
  // Supports grid cells in [-16_777_216, +16_777_215] (±8.5 billion px at 512px cells)
  return (cx + 16777216) * 33554432 + (cy + 16777216);
}

// @section spatial_grid_class | 均匀二维空间哈希网格支持 O(k) 视口裁剪与框选查询
export class SpatialGrid {
  constructor(cellSize = DEFAULT_CELL_SIZE) {
    this.cellSize = Math.max(64, Number(cellSize) || DEFAULT_CELL_SIZE);
    this._invCell = 1 / this.cellSize;
    this._cells = new Map();
    this._items = new Map();
    this._oversized = new Set();
    this._stamp = 0;
  }

  get size() {
    return this._items.size;
  }

  clear() {
    this._cells.clear();
    this._items.clear();
    this._oversized.clear();
    this._stamp = 0;
  }

  getBox(id) {
    return this._items.get(id) || null;
  }

  insert(id, x0, y0, x1, y1) {
    if (
      !Number.isFinite(x0) || !Number.isFinite(y0)
      || !Number.isFinite(x1) || !Number.isFinite(y1)
    ) {
      this.remove(id);
      return;
    }
    if (x0 > x1) { const t = x0; x0 = x1; x1 = t; }
    if (y0 > y1) { const t = y0; y0 = y1; y1 = t; }

    const inv = this._invCell;
    const cMinX = Math.floor(x0 * inv);
    const cMinY = Math.floor(y0 * inv);
    const cMaxX = Math.floor(x1 * inv);
    const cMaxY = Math.floor(y1 * inv);
    const spanCells = (cMaxX - cMinX + 1) * (cMaxY - cMinY + 1);
    const oversized = spanCells > MAX_CELLS_PER_ITEM
      || Math.abs(cMinX) >= CELL_COORD_LIMIT
      || Math.abs(cMaxX) >= CELL_COORD_LIMIT
      || Math.abs(cMinY) >= CELL_COORD_LIMIT
      || Math.abs(cMaxY) >= CELL_COORD_LIMIT;

    const existing = this._items.get(id);
    if (existing) {
      if (
        existing.oversized === oversized
        && (oversized || (
          existing.cMinX === cMinX
          && existing.cMinY === cMinY
          && existing.cMaxX === cMaxX
          && existing.cMaxY === cMaxY
        ))
      ) {
        existing.x0 = x0;
        existing.y0 = y0;
        existing.x1 = x1;
        existing.y1 = y1;
        if (oversized) {
          existing.cMinX = cMinX;
          existing.cMinY = cMinY;
          existing.cMaxX = cMaxX;
          existing.cMaxY = cMaxY;
        }
        return;
      }
      this._unlink(existing);
      existing.x0 = x0;
      existing.y0 = y0;
      existing.x1 = x1;
      existing.y1 = y1;
      existing.cMinX = cMinX;
      existing.cMinY = cMinY;
      existing.cMaxX = cMaxX;
      existing.cMaxY = cMaxY;
      existing.oversized = oversized;
      this._link(existing);
      return;
    }

    const entry = { id, x0, y0, x1, y1, cMinX, cMinY, cMaxX, cMaxY, oversized, stamp: 0 };
    this._items.set(id, entry);
    this._link(entry);
  }

  remove(id) {
    const entry = this._items.get(id);
    if (!entry) return;
    this._unlink(entry);
    this._items.delete(id);
  }

  _link(entry) {
    if (entry.oversized) {
      this._oversized.add(entry);
      return;
    }
    const cells = this._cells;
    for (let cy = entry.cMinY; cy <= entry.cMaxY; cy++) {
      for (let cx = entry.cMinX; cx <= entry.cMaxX; cx++) {
        const key = cellKey(cx, cy);
        let bucket = cells.get(key);
        if (!bucket) {
          bucket = [];
          cells.set(key, bucket);
        }
        bucket.push(entry);
      }
    }
  }

  _unlink(entry) {
    if (entry.oversized) {
      this._oversized.delete(entry);
      return;
    }
    const cells = this._cells;
    for (let cy = entry.cMinY; cy <= entry.cMaxY; cy++) {
      for (let cx = entry.cMinX; cx <= entry.cMaxX; cx++) {
        const key = cellKey(cx, cy);
        const bucket = cells.get(key);
        if (!bucket) continue;
        const idx = bucket.indexOf(entry);
        if (idx >= 0) {
          const last = bucket.length - 1;
          if (idx !== last) bucket[idx] = bucket[last];
          bucket.pop();
          if (bucket.length === 0) cells.delete(key);
        }
      }
    }
  }

  queryRect(x0, y0, x1, y1, out = []) {
    out.length = 0;
    if (this._items.size === 0) return out;
    if (
      !Number.isFinite(x0) || !Number.isFinite(y0)
      || !Number.isFinite(x1) || !Number.isFinite(y1)
    ) {
      return out;
    }
    if (x0 > x1) { const t = x0; x0 = x1; x1 = t; }
    if (y0 > y1) { const t = y0; y0 = y1; y1 = t; }

    const inv = this._invCell;
    const cMinX = Math.floor(x0 * inv);
    const cMinY = Math.floor(y0 * inv);
    const cMaxX = Math.floor(x1 * inv);
    const cMaxY = Math.floor(y1 * inv);

    const spanCells = (cMaxX - cMinX + 1) * (cMaxY - cMinY + 1);
    const coordOutOfRange = Math.abs(cMinX) >= CELL_COORD_LIMIT
      || Math.abs(cMaxX) >= CELL_COORD_LIMIT
      || Math.abs(cMinY) >= CELL_COORD_LIMIT
      || Math.abs(cMaxY) >= CELL_COORD_LIMIT;
    // If query covers far more cells than total indexed items or exceeds safe key range, scan directly
    if (coordOutOfRange || (spanCells > this._items.size * 2 && spanCells > 64)) {
      for (const entry of this._items.values()) {
        if (entry.x1 >= x0 && entry.x0 <= x1 && entry.y1 >= y0 && entry.y0 <= y1) {
          out.push(entry.id);
        }
      }
      return out;
    }

    let stamp = ++this._stamp;
    if (stamp >= 0x7fffffff) {
      for (const entry of this._items.values()) entry.stamp = 0;
      this._stamp = 1;
      stamp = 1;
    }

    const cells = this._cells;
    for (let cy = cMinY; cy <= cMaxY; cy++) {
      for (let cx = cMinX; cx <= cMaxX; cx++) {
        const bucket = cells.get(cellKey(cx, cy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const entry = bucket[i];
          if (entry.stamp === stamp) continue;
          entry.stamp = stamp;
          if (entry.x1 >= x0 && entry.x0 <= x1 && entry.y1 >= y0 && entry.y0 <= y1) {
            out.push(entry.id);
          }
        }
      }
    }
    if (this._oversized.size > 0) {
      for (const entry of this._oversized) {
        if (entry.stamp === stamp) continue;
        entry.stamp = stamp;
        if (entry.x1 >= x0 && entry.x0 <= x1 && entry.y1 >= y0 && entry.y0 <= y1) {
          out.push(entry.id);
        }
      }
    }
    return out;
  }

  queryPoint(px, py, pad = 0, out = []) {
    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pad)) {
      out.length = 0;
      return out;
    }
    const p = Math.max(0, pad);
    return this.queryRect(px - p, py - p, px + p, py + p, out);
  }
}
