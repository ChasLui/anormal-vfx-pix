/**
 * IndexSurface — the white-box field every asset reads and writes.
 * Pixels store a semantic level (0 empty, 1 darkest rim ... 6 hot core), never a color.
 *   tint : palette slot (0 = layer palette, n = element palette bound to a trait)
 *   zone : 0 = front of character, 1 = behind character
 * Color is only resolved by the compositor, so any asset can be recolored live.
 */
import { lerp } from "./math.js";

export const MAX_LEVEL = 6;

// @section index_surface | 白模索引画布类定义
export class IndexSurface {
  constructor(w, h) {
    if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
      throw new RangeError(`IndexSurface requires positive integer dimensions, got ${w}x${h}`);
    }
    this.w = w;
    this.h = h;
    const n = w * h;
    this.level = new Uint8Array(n);
    this.tint = new Uint8Array(n);
    this.zone = new Uint8Array(n);
    this.flowX = new Float32Array(n);
    this.flowY = new Float32Array(n);
    this.light = new Float32Array(n);
    this.lightTint = new Uint8Array(n);
    this.edgeDist = new Uint8Array(n);
    this.ucoord = new Float32Array(n);
    this._dist = new Float32Array(n);
    this._rimSrc = new Uint8Array(n);
    this._level32 = (w & 3) === 0 ? new Uint32Array(this.level.buffer) : null;
    this._light32 = new Uint32Array(this.light.buffer);
    this._xs = [];
    this._wroteFlow = true;
    this._wroteUcoord = true;
    this._wroteEdgeDist = true;
    this._edY0 = 0;
    this._edY1 = h - 1;
    this._lMinY = 0;
    this._lMaxY = h - 1;
    this._bounds = { minX: w, maxX: -1, minY: h, maxY: -1 };
    this.clear();
  }

  // @section clear | 重置画布全部索引与辅助通道
  clear() {
    this.level.fill(0);
    this.tint.fill(0);
    this.zone.fill(0);
    if (this._wroteFlow) {
      this.flowX.fill(0);
      this.flowY.fill(0);
      this._wroteFlow = false;
    }
    if (this._lMaxY >= this._lMinY) {
      const s = this._lMinY * this.w;
      const e = (this._lMaxY + 1) * this.w;
      this.light.fill(0, s, e);
      this.lightTint.fill(0, s, e);
      this._lMinY = this.h;
      this._lMaxY = -1;
    }
    if (this._wroteEdgeDist) {
      this.edgeDist.fill(255, this._edY0 * this.w, (this._edY1 + 1) * this.w);
      this._wroteEdgeDist = false;
      this._edY0 = this.h;
      this._edY1 = -1;
    }
    if (this._wroteUcoord) {
      this.ucoord.fill(-1);
      this._wroteUcoord = false;
    }
    this.activeTint = 0;
    this.activeZone = 0;
    this.edgePoints = [];
    this.hotPoints = [];
    this.count = 0;
    this.cx = this.w * 0.5;
    this.cy = this.h * 0.5;
  }

  // @section scan_bounds | 扫描非零像素紧密包围盒（兼容任意直写）
  scanBounds() {
    const { w, h, level, _level32 } = this;
    let minX = w, maxX = -1, minY = h, maxY = -1;
    if (_level32) {
      const w4 = w >> 2;
      for (let y = 0; y < h; y++) {
        const row4 = y * w4;
        let first = -1;
        for (let x4 = 0; x4 < w4; x4++) {
          if (_level32[row4 + x4] !== 0) { first = x4; break; }
        }
        if (first < 0) continue;
        let last = first;
        for (let x4 = w4 - 1; x4 > first; x4--) {
          if (_level32[row4 + x4] !== 0) { last = x4; break; }
        }
        if (y < minY) minY = y;
        maxY = y;
        const row = y * w;
        const fx0 = first << 2;
        for (let x = fx0; x < fx0 + 4; x++) {
          if (level[row + x]) { if (x < minX) minX = x; break; }
        }
        const lx1 = (last << 2) + 3;
        for (let x = lx1; x >= lx1 - 3; x--) {
          if (level[row + x]) { if (x > maxX) maxX = x; break; }
        }
      }
    } else {
      for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let x = 0; x < w; x++) {
          if (level[row + x]) {
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
          }
        }
      }
    }
    const b = this._bounds;
    b.minX = minX; b.maxX = maxX; b.minY = minY; b.maxY = maxY;
    return b;
  }

  // @section index | 浮点坐标取整并映射为一维像素下标
  index(x, y) {
    const xi = Math.round(x), yi = Math.round(y);
    if (!(xi >= 1 && yi >= 1 && xi < this.w - 1 && yi < this.h - 1)) return -1;
    return yi * this.w + xi;
  }

  // @section put | 最大值混合写入白模分级与流场
  /** Max-blend write: a pixel only gets brighter. */
  put(x, y, lv, fx = 0, fy = 0, u = -1, zone = this.activeZone) {
    if (!(lv > 0)) return;
    const xi = Math.round(x), yi = Math.round(y);
    const w = this.w;
    if (!(xi >= 1 && yi >= 1 && xi < w - 1 && yi < this.h - 1)) return;
    const i = yi * w + xi;
    let ilv = lv | 0;
    if (ilv > MAX_LEVEL) ilv = MAX_LEVEL;
    if (ilv > this.level[i]) {
      this.level[i] = ilv;
      this.tint[i] = this.activeTint;
      this.zone[i] = zone;
      if (fx || fy) {
        this.flowX[i] = fx;
        this.flowY[i] = fy;
        this._wroteFlow = true;
      }
      if (u >= 0) {
        this.ucoord[i] = u;
        this._wroteUcoord = true;
      }
    }
  }

  // @section put_behind | 仅向空白像素写入背景层级
  /** Write only into empty pixels (draw behind existing shapes). */
  putBehind(x, y, lv, zone = this.activeZone) {
    if (!(lv > 0)) return;
    const xi = Math.round(x), yi = Math.round(y);
    const w = this.w;
    if (!(xi >= 1 && yi >= 1 && xi < w - 1 && yi < this.h - 1)) return;
    const i = yi * w + xi;
    if (this.level[i] > 0) return;
    let ilv = lv | 0;
    if (ilv > MAX_LEVEL) ilv = MAX_LEVEL;
    this.level[i] = ilv;
    this.tint[i] = this.activeTint;
    this.zone[i] = zone;
  }

  // @section line | 绘制抗断裂像素线段
  line(x0, y0, x1, y1, lv, zone = this.activeZone) {
    if (!(lv > 0) || !Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) return;
    const dx = x1 - x0, dy = y1 - y0;
    const dist = Math.sqrt(dx * dx + dy * dy);
    if (!Number.isFinite(dist)) return;
    const n = Math.max(1, Math.ceil(dist * 1.4));
    const ilv = Math.min(MAX_LEVEL, lv | 0);
    const { w, h, level, tint, zone: zn, activeTint } = this;
    const wm1 = w - 1, hm1 = h - 1;
    const invN = 1 / n;
    for (let k = 0; k <= n; k++) {
      const t = k * invN;
      const xi = Math.round(x0 + dx * t);
      const yi = Math.round(y0 + dy * t);
      if (xi < 1 || yi < 1 || xi >= wm1 || yi >= hm1) continue;
      const i = yi * w + xi;
      if (ilv > level[i]) {
        level[i] = ilv;
        tint[i] = activeTint;
        zn[i] = zone;
      }
    }
  }

  // @section add_light | 叠加局部径向光晕场
  addLight(x, y, r, amount, tint = this.activeTint) {
    if (!(r > 0) || !(amount > 0) || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(r) || !Number.isFinite(amount)) return;
    const r2 = r * r;
    const invR2 = 1 / r2;
    const { w, h, light, lightTint } = this;
    const y0 = Math.max(0, Math.floor(y - r)), y1 = Math.min(h - 1, Math.ceil(y + r));
    if (y0 <= y1) {
      if (y0 < this._lMinY) this._lMinY = y0;
      if (y1 > this._lMaxY) this._lMaxY = y1;
    }
    const wm1 = w - 1;
    for (let yy = y0; yy <= y1; yy++) {
      const dy = yy - y;
      const rem = r2 - dy * dy;
      if (rem <= 0) continue;
      const span = Math.sqrt(rem);
      const x0 = Math.max(0, Math.floor(x - span));
      const x1 = Math.min(wm1, Math.ceil(x + span));
      const row = yy * w;
      const dy2 = dy * dy;
      for (let xx = x0; xx <= x1; xx++) {
        const dx = xx - x;
        const d2 = dx * dx + dy2;
        if (d2 < r2) {
          const i = row + xx;
          const add = amount * (1 - d2 * invR2);
          const cur = light[i];
          if (add > cur * 0.5) lightTint[i] = tint;
          light[i] = cur + add;
        }
      }
    }
  }

  // @section disk | 绘制实心圆盘并写入流场
  disk(cx, cy, r, lv, fx = 0, fy = 0, zone = this.activeZone) {
    if (!(lv > 0) || !(r >= 0) || !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(r)) return;
    const ilv = Math.min(MAX_LEVEL, lv | 0);
    const r2 = r * r;
    const { w, h, level, tint, zone: zn, flowX, flowY, activeTint } = this;
    const y0 = Math.max(1, Math.floor(cy - r)), y1 = Math.min(h - 2, Math.ceil(cy + r));
    const wm2 = w - 2;
    const hasFlow = Boolean(fx || fy);
    if (hasFlow) this._wroteFlow = true;
    for (let y = y0; y <= y1; y++) {
      const dy = y - cy;
      const rem = r2 - dy * dy;
      if (rem < 0) continue;
      const span = Math.sqrt(rem);
      const x0 = Math.max(1, Math.floor(cx - span));
      const x1 = Math.min(wm2, Math.ceil(cx + span));
      const row = y * w;
      const dy2 = dy * dy;
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        if (dx * dx + dy2 <= r2) {
          const i = row + x;
          if (ilv > level[i]) {
            level[i] = ilv;
            tint[i] = activeTint;
            zn[i] = zone;
            if (hasFlow) { flowX[i] = fx; flowY[i] = fy; }
          }
        }
      }
    }
  }

  // @section glint | 绘制十字星芒高光
  /** Crisp 4-point pixel star glint (cross flash). */
  glint(cx, cy, ax, ay, zone = this.activeZone) {
    const ix = Math.round(ax), iy = Math.round(ay);
    for (let d = 1; d <= ix; d++) {
      const lv = d < ix * 0.35 ? 6 : (d < ix * 0.72 ? 5 : 3);
      this.put(cx + d, cy, lv, 0, 0, -1, zone);
      this.put(cx - d, cy, lv, 0, 0, -1, zone);
    }
    for (let d = 1; d <= iy; d++) {
      const lv = d < iy * 0.35 ? 6 : (d < iy * 0.72 ? 5 : 3);
      this.put(cx, cy + d, lv, 0, 0, -1, zone);
      this.put(cx, cy - d, lv, 0, 0, -1, zone);
    }
    if (ix >= 1 || iy >= 1) this.put(cx, cy, 6, 0, 0, -1, zone);
  }

  // @section poly | 扫描线多边形填充（复用交点缓冲）
  /** Scanline polygon fill; `lvOrFn` can be a constant 1..6 or `(x, y) => lv`. */
  poly(pts, lvOrFn, fx = 0, fy = 0, zone = this.activeZone) {
    if (!pts || pts.length < 3) return;
    const plen = pts.length;
    let minY = 1e9, maxY = -1e9;
    for (let i = 0; i < plen; i++) {
      const py = pts[i][1];
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    const { w, h, level, tint, zone: zn, flowX, flowY, activeTint } = this;
    const y0 = Math.max(1, Math.floor(minY));
    const y1 = Math.min(h - 2, Math.ceil(maxY));
    const wm2 = w - 2;
    const isFn = typeof lvOrFn === "function";
    const constLv = isFn ? 0 : Math.min(MAX_LEVEL, lvOrFn | 0);
    if (!isFn && constLv <= 0) return;
    const hasFlow = Boolean(fx || fy);
    if (hasFlow) this._wroteFlow = true;
    const xs = this._xs;

    for (let y = y0; y <= y1; y++) {
      let xCount = 0;
      for (let i = 0, j = plen - 1; i < plen; j = i++) {
        const pi = pts[i], pj = pts[j];
        const yi = pi[1], yj = pj[1];
        if ((yi > y) !== (yj > y)) {
          const val = pi[0] + ((y - yi) * (pj[0] - pi[0])) / (yj - yi);
          // Insertion sort directly into xs[0..xCount]
          let pos = xCount++;
          while (pos > 0 && xs[pos - 1] > val) {
            xs[pos] = xs[pos - 1];
            pos--;
          }
          xs[pos] = val;
        }
      }
      const row = y * w;
      for (let k = 0; k + 1 < xCount; k += 2) {
        const x0 = Math.max(1, Math.ceil(xs[k]));
        const x1 = Math.min(wm2, Math.floor(xs[k + 1]));
        if (isFn) {
          for (let x = x0; x <= x1; x++) {
            const rawLv = lvOrFn(x, y);
            if (rawLv > 0) {
              const ilv = rawLv > MAX_LEVEL ? MAX_LEVEL : (rawLv | 0);
              const idx = row + x;
              if (ilv > level[idx]) {
                level[idx] = ilv;
                tint[idx] = activeTint;
                zn[idx] = zone;
                if (hasFlow) { flowX[idx] = fx; flowY[idx] = fy; }
              }
            }
          }
        } else {
          for (let x = x0; x <= x1; x++) {
            const idx = row + x;
            if (constLv > level[idx]) {
              level[idx] = constLv;
              tint[idx] = activeTint;
              zn[idx] = zone;
              if (hasFlow) { flowX[idx] = fx; flowY[idx] = fy; }
            }
          }
        }
      }
    }
  }

  // @section quad_ribbon | 二次贝塞尔渐变带状光栅化
  /** Auto-dense tapered quadratic Bezier ribbon (horns, slashes, claws, tendrils — zero comb gaps). */
  quadRibbon(p0, p1, p2, wStart, wMid, wEnd, lvEdge = 2, lvMid = 4, lvCore = 6, fx = 0, fy = 0, zone = this.activeZone) {
    if (!p0 || !p1 || !p2) return;
    const dx01 = p1[0] - p0[0], dy01 = p1[1] - p0[1];
    const dx12 = p2[0] - p1[0], dy12 = p2[1] - p1[1];
    const approxLen = Math.sqrt(dx01 * dx01 + dy01 * dy01) + Math.sqrt(dx12 * dx12 + dy12 * dy12);
    if (!Number.isFinite(approxLen)) return;
    const steps = Math.max(16, Math.ceil(approxLen * 1.8));
    const p0x = p0[0], p0y = p0[1], p1x = p1[0], p1y = p1[1], p2x = p2[0], p2y = p2[1];
    for (let i = 0; i <= steps; i++) {
      const u = i / steps, iu = 1 - u;
      const iu2 = iu * iu, u2 = u * u, twoIuU = 2 * iu * u;
      const x = iu2 * p0x + twoIuU * p1x + u2 * p2x;
      const y = iu2 * p0y + twoIuU * p1y + u2 * p2y;
      const tx = 2 * iu * dx01 + 2 * u * dx12;
      const ty = 2 * iu * dy01 + 2 * u * dy12;
      const tl = Math.sqrt(tx * tx + ty * ty) || 1;
      const itl = 1 / tl;
      const nx = -ty * itl, ny = tx * itl;
      const hw = u < 0.5 ? lerp(wStart, wMid, u * 2) : lerp(wMid, wEnd, (u - 0.5) * 2);
      if (hw < 0.45) continue;
      const samples = Math.max(2, Math.ceil(hw * 2.2));
      const ffx = fx || tx * itl, ffy = fy || ty * itl;
      for (let j = 0; j <= samples; j++) {
        const k = (j / samples) * 2 - 1;
        const ak = Math.abs(k);
        const lv = ak < 0.3 ? lvCore : (ak < 0.68 ? lvMid : lvEdge);
        this.put(x + nx * k * hw, y + ny * k * hw, lv, ffx, ffy, -1, zone);
      }
    }
  }

  // @section ring | 椭圆冲击波光环绘制
  /** Auto-dense elliptical shockwave ring (zero comb gaps). */
  ring(cx, cy, rx, ry, width = 3, lvCore = 6, lvMid = 4, lvEdge = 2, wobbleFn = null, zone = this.activeZone) {
    if (!Number.isFinite(cx) || !Number.isFinite(cy) || !(rx > 0) || !(ry > 0) || !Number.isFinite(rx) || !Number.isFinite(ry) || !(width > 0) || !Number.isFinite(width)) return;
    const perim = Math.PI * (3 * (rx + ry) - Math.sqrt(Math.max(1, (3 * rx + ry) * (rx + 3 * ry))));
    const segs = Math.max(36, Math.ceil(perim * 1.6));
    const steps = Math.max(1, Math.ceil(width * 1.6));
    const twoPiOverSegs = (Math.PI * 2) / segs;
    for (let i = 0; i < segs; i++) {
      const a = i * twoPiOverSegs;
      const ca = Math.cos(a), sa = Math.sin(a);
      const wob = wobbleFn ? wobbleFn(a, ca, sa) : 0;
      const px = cx + ca * (rx + wob * 0.6);
      const py = cy + sa * (ry + wob);
      for (let j = 0; j < steps; j++) {
        const k = j / steps;
        const d = k * width;
        const lv = k < 0.28 ? lvCore : (k < 0.68 ? lvMid : lvEdge);
        this.put(px - ca * d, py - sa * d, lv, ca, sa, -1, zone);
      }
    }
  }

  // @section add_dark_rim | 在形体外缘生成 1px 暗影收边（紧密包围盒零分配）
  /** Crisp 1px dark silhouette anchor (lv=1) around outer boundary of bright pixels (optional polish pass) */
  addDarkRim(minNeighborLv = 2) {
    const { w, h, level, tint, zone } = this;
    const b = this.scanBounds();
    if (b.minX > b.maxX) return;

    const y0 = Math.max(1, b.minY - 1);
    const y1 = Math.min(h - 2, b.maxY + 1);
    const x0 = Math.max(1, b.minX - 1);
    const x1 = Math.min(w - 2, b.maxX + 1);
    if (y0 > y1 || x0 > x1) return;
    const src = this._rimSrc;
    const copyY0 = Math.max(0, y0 - 1);
    const copyY1 = Math.min(h - 1, y1 + 1);
    src.set(level.subarray(copyY0 * w, (copyY1 + 1) * w), copyY0 * w);

    for (let y = y0; y <= y1; y++) {
      const row = y * w;
      for (let x = x0; x <= x1; x++) {
        const i = row + x;
        if (src[i] > 0) continue;
        const l = src[i - 1], r = src[i + 1], u = src[i - w], d = src[i + w];
        if ((l | r | u | d) === 0) continue;
        let maxN = l, nIdx = i - 1;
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

  // @section compute_fields | 计算距离场、轮廓点、核心点与质心（按需跳过距离变换）
  /** Distance-to-shape field, boundary points, hot points and centroid. */
  computeFields(maxBand = 10, needDist = true) {
    const { w, h, level } = this;
    const b = this.scanBounds();
    if (b.minX > b.maxX) {
      if (needDist && this._wroteEdgeDist) {
        this.edgeDist.fill(255, this._edY0 * w, (this._edY1 + 1) * w);
        this._wroteEdgeDist = false;
        this._edY0 = h;
        this._edY1 = -1;
      }
      this.edgePoints = [];
      this.hotPoints = [];
      this.count = 0;
      return;
    }

    const edge = [], hot = [];
    let sx = 0, sy = 0, count = 0;

    if (!needDist) {
      const y0 = Math.max(1, b.minY), y1 = Math.min(h - 2, b.maxY);
      const x0 = Math.max(1, b.minX), x1 = Math.min(w - 2, b.maxX);
      for (let y = y0; y <= y1; y++) {
        const row = y * w;
        for (let x = x0; x <= x1; x++) {
          const i = row + x;
          const lv = level[i];
          if (!lv) continue;
          count++; sx += x; sy += y;
          if (lv === MAX_LEVEL) hot.push([x, y]);
          if (!level[i - 1] || !level[i + 1] || !level[i - w] || !level[i + w]) edge.push([x, y]);
        }
      }
      this.edgePoints = edge;
      this.hotPoints = hot;
      this.count = count;
      if (count) { this.cx = sx / count; this.cy = sy / count; }
      return;
    }

    const pad = maxBand + 1;
    const bx0 = Math.max(0, b.minX - pad), bx1 = Math.min(w - 1, b.maxX + pad);
    const by0 = Math.max(0, b.minY - pad), by1 = Math.min(h - 1, b.maxY + pad);

    // Clear any previously written edgeDist outside new band if computeFields called twice in one frame
    if (this._wroteEdgeDist) {
      this.edgeDist.fill(255, this._edY0 * w, (this._edY1 + 1) * w);
    }
    this._wroteEdgeDist = true;
    this._edY0 = by0;
    this._edY1 = by1;

    const d = this._dist;
    for (let y = by0; y <= by1; y++) {
      const row = y * w;
      for (let x = bx0; x <= bx1; x++) {
        const i = row + x;
        d[i] = level[i] > 0 ? 0 : 1e4;
      }
    }
    // Forward chamfer pass: split first row/col from branchless interior
    {
      const row0 = by0 * w;
      for (let x = bx0 + 1; x <= bx1; x++) {
        const i = row0 + x;
        const v = d[i];
        if (v !== 0) { const t = d[i - 1] + 1; if (t < v) d[i] = t; }
      }
      for (let y = by0 + 1; y <= by1; y++) {
        const row = y * w;
        // Left edge x = bx0
        {
          const i = row + bx0;
          let v = d[i];
          if (v !== 0) {
            const up = i - w;
            let t = d[up] + 1; if (t < v) v = t;
            if (bx0 < bx1) { t = d[up + 1] + 1.414; if (t < v) v = t; }
            d[i] = v;
          }
        }
        // Branchless interior x in [bx0 + 1 .. bx1 - 1]
        for (let x = bx0 + 1; x < bx1; x++) {
          const i = row + x;
          let v = d[i];
          if (v === 0) continue;
          const up = i - w;
          let t = d[i - 1] + 1; if (t < v) v = t;
          t = d[up] + 1; if (t < v) v = t;
          t = d[up - 1] + 1.414; if (t < v) v = t;
          t = d[up + 1] + 1.414; if (t < v) v = t;
          d[i] = v;
        }
        // Right edge x = bx1
        if (bx1 > bx0) {
          const i = row + bx1;
          let v = d[i];
          if (v !== 0) {
            const up = i - w;
            let t = d[i - 1] + 1; if (t < v) v = t;
            t = d[up] + 1; if (t < v) v = t;
            t = d[up - 1] + 1.414; if (t < v) v = t;
            d[i] = v;
          }
        }
      }
    }
    // Backward chamfer pass: split bottom row/edges from branchless interior
    {
      const rowLast = by1 * w;
      for (let x = bx1 - 1; x >= bx0; x--) {
        const i = rowLast + x;
        const v = d[i];
        if (v !== 0) { const t = d[i + 1] + 1; if (t < v) d[i] = t; }
      }
      for (let y = by1 - 1; y >= by0; y--) {
        const row = y * w;
        // Right edge x = bx1
        {
          const i = row + bx1;
          let v = d[i];
          if (v !== 0) {
            const dn = i + w;
            let t = d[dn] + 1; if (t < v) v = t;
            if (bx1 > bx0) { t = d[dn - 1] + 1.414; if (t < v) v = t; }
            d[i] = v;
          }
        }
        // Branchless interior x in [bx1 - 1 .. bx0 + 1]
        for (let x = bx1 - 1; x > bx0; x--) {
          const i = row + x;
          let v = d[i];
          if (v === 0) continue;
          const dn = i + w;
          let t = d[i + 1] + 1; if (t < v) v = t;
          t = d[dn] + 1; if (t < v) v = t;
          t = d[dn + 1] + 1.414; if (t < v) v = t;
          t = d[dn - 1] + 1.414; if (t < v) v = t;
          d[i] = v;
        }
        // Left edge x = bx0
        if (bx0 < bx1) {
          const i = row + bx0;
          let v = d[i];
          if (v !== 0) {
            const dn = i + w;
            let t = d[i + 1] + 1; if (t < v) v = t;
            t = d[dn] + 1; if (t < v) v = t;
            t = d[dn + 1] + 1.414; if (t < v) v = t;
            d[i] = v;
          }
        }
      }
    }

    const ey0 = Math.max(1, by0), ey1 = Math.min(h - 2, by1);
    const ex0 = Math.max(1, bx0), ex1 = Math.min(w - 2, bx1);
    const edgeDist = this.edgeDist;
    for (let y = ey0; y <= ey1; y++) {
      const row = y * w;
      for (let x = ex0; x <= ex1; x++) {
        const i = row + x;
        const dv = d[i];
        edgeDist[i] = dv === 0 ? 0 : (dv > maxBand ? 255 : Math.min(254, Math.round(dv)));
        const lv = level[i];
        if (!lv) continue;
        count++; sx += x; sy += y;
        if (lv === MAX_LEVEL) hot.push([x, y]);
        if (!level[i - 1] || !level[i + 1] || !level[i - w] || !level[i + w]) edge.push([x, y]);
      }
    }
    this.edgePoints = edge;
    this.hotPoints = hot;
    this.count = count;
    if (count) { this.cx = sx / count; this.cy = sy / count; }
  }

  // @section snapshot | 捕获当前层白模快照（含逐行有效区间）
  snapshot() {
    const { w, h, level } = this;
    const rowMinX = new Int16Array(h);
    const rowMaxX = new Int16Array(h);
    rowMinX.fill(w);
    rowMaxX.fill(-1);
    let minY = h, maxY = -1;
    const l32 = this._level32;
    if (l32) {
      const w4 = w >> 2;
      for (let y = 2; y < h - 2; y++) {
        const row4 = y * w4;
        let first = -1;
        for (let x4 = 0; x4 < w4; x4++) {
          if (l32[row4 + x4] !== 0) { first = x4; break; }
        }
        if (first < 0) continue;
        const row = y * w;
        let lo = w, hi = -1;
        const xEnd = Math.min(w - 3, ((w4 - 1) << 2) + 3);
        for (let x = Math.max(2, first << 2); x <= xEnd; x++) {
          if (level[row + x] >= 2) {
            if (x < lo) lo = x;
            hi = x;
          }
        }
        if (hi >= lo) {
          rowMinX[y] = lo;
          rowMaxX[y] = hi;
          if (y < minY) minY = y;
          maxY = y;
        }
      }
    } else {
      for (let y = 2; y < h - 2; y++) {
        const row = y * w;
        let lo = w, hi = -1;
        for (let x = 2; x < w - 2; x++) {
          if (level[row + x] >= 2) {
            if (x < lo) lo = x;
            hi = x;
          }
        }
        if (hi >= lo) {
          rowMinX[y] = lo;
          rowMaxX[y] = hi;
          if (y < minY) minY = y;
          maxY = y;
        }
      }
    }
    return { level: this.level.slice(), tint: this.tint.slice(), zone: this.zone.slice(), rowMinX, rowMaxX, minY, maxY };
  }
}
