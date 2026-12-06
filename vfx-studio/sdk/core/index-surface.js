/**
 * IndexSurface — the white-box field every asset reads and writes.
 * Pixels store a semantic level (0 empty, 1 darkest rim ... 6 hot core), never a color.
 *   tint : palette slot (0 = layer palette, n = element palette bound to a trait)
 *   zone : 0 = front of character, 1 = behind character
 * Color is only resolved by the compositor, so any asset can be recolored live.
 */
import { lerp } from "./math.js";
import {
  allocSurfaceBacking,
  wasmAddDarkRim,
  wasmAddLight,
  wasmComputeFields,
  wasmDisk,
  wasmScanBounds
} from "./wasm-pixel.js";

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
    const backing = allocSurfaceBacking(this, w, h);
    if (backing) {
      this._wasm = backing.meta;
      this.level = backing.level;
      this.tint = backing.tint;
      this.zone = backing.zone;
      this.flowX = backing.flowX;
      this.flowY = backing.flowY;
      this.light = backing.light;
      this.lightTint = backing.lightTint;
      this.edgeDist = backing.edgeDist;
      this.ucoord = backing.ucoord;
      this._dist16 = backing._dist16;
      this._rimSrc = backing._rimSrc;
      this._level32 = backing._level32;
      this._rimSrc32 = backing._rimSrc32;
      this._light32 = backing._light32;
    } else {
      this._wasm = null;
      this.level = new Uint8Array(n);
      this.tint = new Uint8Array(n);
      this.zone = new Uint8Array(n);
      this.flowX = new Float32Array(n);
      this.flowY = new Float32Array(n);
      this.light = new Float32Array(n);
      this.lightTint = new Uint8Array(n);
      this.edgeDist = new Uint8Array(n);
      this.ucoord = new Float32Array(n);
      this._dist16 = new Uint16Array(n);
      this._rimSrc = new Uint8Array(n);
      this._level32 = (w & 3) === 0 ? new Uint32Array(this.level.buffer, this.level.byteOffset, n >> 2) : null;
      this._rimSrc32 = (w & 3) === 0 ? new Uint32Array(this._rimSrc.buffer, this._rimSrc.byteOffset, n >> 2) : null;
      this._light32 = new Uint32Array(this.light.buffer, this.light.byteOffset, n);
    }
    this._dist = null;
    this._xs = [];
    this._symLevel = null;
    this._symTint = null;
    this._symZone = null;
    this._symLight = null;
    this._symLightTint = null;
    this._wroteFlow = true;
    this._fMinY = 0;
    this._fMaxY = h - 1;
    this._wroteUcoord = true;
    this._uMinY = 0;
    this._uMaxY = h - 1;
    this._wroteEdgeDist = true;
    this._edY0 = 0;
    this._edY1 = h - 1;
    this._lMinY = 0;
    this._lMaxY = h - 1;
    this._bounds = { minX: w, maxX: -1, minY: h, maxY: -1 };
    this.clear();
  }

  // @section clear | 重置画布全部索引与辅助通道（行域精准清理）
  clear() {
    this.level.fill(0);
    this.tint.fill(0);
    this.zone.fill(0);
    if (this._wroteFlow) {
      this.flowX.fill(0);
      this.flowY.fill(0);
      this._wroteFlow = false;
      this._fMinY = this.h;
      this._fMaxY = -1;
    } else if (this._fMaxY >= this._fMinY) {
      const s = this._fMinY * this.w;
      const e = (this._fMaxY + 1) * this.w;
      this.flowX.fill(0, s, e);
      this.flowY.fill(0, s, e);
      this._fMinY = this.h;
      this._fMaxY = -1;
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
      this._uMinY = this.h;
      this._uMaxY = -1;
    } else if (this._uMaxY >= this._uMinY) {
      const s = this._uMinY * this.w;
      const e = (this._uMaxY + 1) * this.w;
      this.ucoord.fill(-1, s, e);
      this._uMinY = this.h;
      this._uMaxY = -1;
    }
    this.activeTint = 0;
    this.activeZone = 0;
    this.edgePoints = [];
    this.hotPoints = [];
    this.count = 0;
    this.cx = this.w * 0.5;
    this.cy = this.h * 0.5;
  }

  // @section scan_bounds | 扫描非零像素紧密包围盒（双端行定界与外缘剪枝扫描）
  scanBounds() {
    if (wasmScanBounds(this, this._bounds)) return this._bounds;
    const { w, h, level, _level32 } = this;
    let minX = w, maxX = -1, minY = h, maxY = -1;
    if (_level32) {
      const w4 = w >> 2;
      // 1. Find minY from top
      let minX4 = w4, maxX4 = -1;
      for (let y = 0; y < h; y++) {
        const row4 = y * w4;
        for (let x4 = 0; x4 < w4; x4++) {
          if (_level32[row4 + x4] !== 0) {
            minY = y;
            minX4 = x4;
            maxX4 = x4;
            for (let rx4 = w4 - 1; rx4 > x4; rx4--) {
              if (_level32[row4 + rx4] !== 0) { maxX4 = rx4; break; }
            }
            break;
          }
        }
        if (minY < h) break;
      }
      if (minY < h) {
        // 2. Find maxY from bottom
        maxY = minY;
        for (let y = h - 1; y > minY; y--) {
          const row4 = y * w4;
          let found = false;
          for (let x4 = 0; x4 < w4; x4++) {
            if (_level32[row4 + x4] !== 0) {
              maxY = y;
              if (x4 < minX4) minX4 = x4;
              if (x4 > maxX4) maxX4 = x4;
              for (let rx4 = w4 - 1; rx4 > maxX4; rx4--) {
                if (_level32[row4 + rx4] !== 0) { maxX4 = rx4; break; }
              }
              found = true;
              break;
            }
          }
          if (found) break;
        }
        // 3. Refine minX4 & maxX4 across interior rows (only scan outside current [minX4..maxX4])
        for (let y = minY + 1; y < maxY; y++) {
          const row4 = y * w4;
          for (let x4 = 0; x4 < minX4; x4++) {
            if (_level32[row4 + x4] !== 0) { minX4 = x4; break; }
          }
          for (let x4 = w4 - 1; x4 > maxX4; x4--) {
            if (_level32[row4 + x4] !== 0) { maxX4 = x4; break; }
          }
          if (minX4 === 0 && maxX4 === w4 - 1) break;
        }
        // 4. Exact byte-level minX in column minX4 and maxX in column maxX4
        const fx0 = minX4 << 2;
        const lx1 = (maxX4 << 2) + 3;
        minX = fx0 + 3;
        maxX = lx1 - 3;
        for (let y = minY; y <= maxY; y++) {
          const row = y * w;
          if (_level32[y * w4 + minX4] !== 0 && minX > fx0) {
            for (let x = fx0; x < minX; x++) {
              if (level[row + x]) { minX = x; break; }
            }
          }
          if (_level32[y * w4 + maxX4] !== 0 && maxX < lx1) {
            for (let x = lx1; x > maxX; x--) {
              if (level[row + x]) { maxX = x; break; }
            }
          }
          if (minX === fx0 && maxX === lx1) break;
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
        if (yi < this._fMinY) this._fMinY = yi;
        if (yi > this._fMaxY) this._fMaxY = yi;
      }
      if (u >= 0) {
        this.ucoord[i] = u;
        if (yi < this._uMinY) this._uMinY = yi;
        if (yi > this._uMaxY) this._uMaxY = yi;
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

  // @section add_light | 叠加局部径向光晕场（收紧行跨度去内循环分支）
  addLight(x, y, r, amount, tint = this.activeTint) {
    if (!(r > 0) || !(amount > 0) || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(r) || !Number.isFinite(amount)) return;
    if (wasmAddLight(this, x, y, r, amount, tint)) return;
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
      const dy2 = dy * dy;
      const rem = r2 - dy2;
      if (rem <= 0) continue;
      const span = Math.sqrt(rem);
      let x0 = Math.floor(x - span);
      if (x0 < 0) x0 = 0;
      let x1 = Math.ceil(x + span);
      if (x1 > wm1) x1 = wm1;
      while (x0 <= x1 && (x0 - x) * (x0 - x) + dy2 >= r2) x0++;
      while (x1 >= x0 && (x1 - x) * (x1 - x) + dy2 >= r2) x1--;
      const row = yy * w;
      for (let xx = x0; xx <= x1; xx++) {
        const dx = xx - x;
        const i = row + xx;
        const add = amount * (1 - (dx * dx + dy2) * invR2);
        const cur = light[i];
        if (add > cur * 0.5) lightTint[i] = tint;
        light[i] = cur + add;
      }
    }
  }

  // @section disk | 绘制实心圆盘并写入流场（收紧行跨度与流场分支外提）
  disk(cx, cy, r, lv, fx = 0, fy = 0, zone = this.activeZone) {
    if (!(lv > 0) || !(r >= 0) || !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(r)) return;
    const ilv = lv > MAX_LEVEL ? MAX_LEVEL : (lv | 0);
    const hasFlow = Boolean(fx || fy);
    if (wasmDisk(this, cx, cy, r, ilv, fx, fy, hasFlow, zone)) return;
    const r2 = r * r;
    const { w, h, level, tint, zone: zn, flowX, flowY, activeTint } = this;
    const y0 = Math.max(1, Math.floor(cy - r)), y1 = Math.min(h - 2, Math.ceil(cy + r));
    if (y0 > y1) return;
    const wm2 = w - 2;
    if (hasFlow) {
      if (y0 < this._fMinY) this._fMinY = y0;
      if (y1 > this._fMaxY) this._fMaxY = y1;
      for (let y = y0; y <= y1; y++) {
        const dy = y - cy;
        const dy2 = dy * dy;
        const rem = r2 - dy2;
        if (rem < 0) continue;
        const span = Math.sqrt(rem);
        let x0 = Math.floor(cx - span);
        if (x0 < 1) x0 = 1;
        let x1 = Math.ceil(cx + span);
        if (x1 > wm2) x1 = wm2;
        while (x0 <= x1 && (x0 - cx) * (x0 - cx) + dy2 > r2) x0++;
        while (x1 >= x0 && (x1 - cx) * (x1 - cx) + dy2 > r2) x1--;
        const row = y * w;
        for (let x = x0; x <= x1; x++) {
          const i = row + x;
          if (ilv > level[i]) {
            level[i] = ilv;
            tint[i] = activeTint;
            zn[i] = zone;
            flowX[i] = fx;
            flowY[i] = fy;
          }
        }
      }
    } else {
      for (let y = y0; y <= y1; y++) {
        const dy = y - cy;
        const dy2 = dy * dy;
        const rem = r2 - dy2;
        if (rem < 0) continue;
        const span = Math.sqrt(rem);
        let x0 = Math.floor(cx - span);
        if (x0 < 1) x0 = 1;
        let x1 = Math.ceil(cx + span);
        if (x1 > wm2) x1 = wm2;
        while (x0 <= x1 && (x0 - cx) * (x0 - cx) + dy2 > r2) x0++;
        while (x1 >= x0 && (x1 - cx) * (x1 - cx) + dy2 > r2) x1--;
        const row = y * w;
        for (let x = x0; x <= x1; x++) {
          const i = row + x;
          if (ilv > level[i]) {
            level[i] = ilv;
            tint[i] = activeTint;
            zn[i] = zone;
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
    if (hasFlow && y0 <= y1) {
      if (y0 < this._fMinY) this._fMinY = y0;
      if (y1 > this._fMaxY) this._fMaxY = y1;
    }
    const xs = isFn ? [] : this._xs;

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

  // @section quad_ribbon | 二次贝塞尔渐变带状光栅化（内联像素直写）
  /** Auto-dense tapered quadratic Bezier ribbon (horns, slashes, claws, tendrils — zero comb gaps). */
  quadRibbon(p0, p1, p2, wStart, wMid, wEnd, lvEdge = 2, lvMid = 4, lvCore = 6, fx = 0, fy = 0, zone = this.activeZone) {
    if (!p0 || !p1 || !p2) return;
    const dx01 = p1[0] - p0[0], dy01 = p1[1] - p0[1];
    const dx12 = p2[0] - p1[0], dy12 = p2[1] - p1[1];
    const approxLen = Math.sqrt(dx01 * dx01 + dy01 * dy01) + Math.sqrt(dx12 * dx12 + dy12 * dy12);
    if (!Number.isFinite(approxLen)) return;
    const steps = Math.max(16, Math.ceil(approxLen * 1.8));
    const p0x = p0[0], p0y = p0[1], p1x = p1[0], p1y = p1[1], p2x = p2[0], p2y = p2[1];
    const { w, h, level, tint, zone: zn, flowX, flowY, activeTint } = this;
    const wm1 = w - 1, hm1 = h - 1;
    const cCore = lvCore > MAX_LEVEL ? MAX_LEVEL : (lvCore | 0);
    const cMid = lvMid > MAX_LEVEL ? MAX_LEVEL : (lvMid | 0);
    const cEdge = lvEdge > MAX_LEVEL ? MAX_LEVEL : (lvEdge | 0);
    let fMinY = h, fMaxY = -1;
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
      const hasFlow = Boolean(ffx || ffy);
      for (let j = 0; j <= samples; j++) {
        const k = (j / samples) * 2 - 1;
        const ak = k < 0 ? -k : k;
        const ilv = ak < 0.3 ? cCore : (ak < 0.68 ? cMid : cEdge);
        if (ilv <= 0) continue;
        const xi = Math.round(x + nx * k * hw);
        const yi = Math.round(y + ny * k * hw);
        if (xi < 1 || yi < 1 || xi >= wm1 || yi >= hm1) continue;
        const idx = yi * w + xi;
        if (ilv > level[idx]) {
          level[idx] = ilv;
          tint[idx] = activeTint;
          zn[idx] = zone;
          if (hasFlow) {
            flowX[idx] = ffx;
            flowY[idx] = ffy;
            if (yi < fMinY) fMinY = yi;
            if (yi > fMaxY) fMaxY = yi;
          }
        }
      }
    }
    if (fMinY < this._fMinY) this._fMinY = fMinY;
    if (fMaxY > this._fMaxY) this._fMaxY = fMaxY;
  }

  // @section ring | 椭圆冲击波光环绘制（复旋转递推与内联像素直写）
  /** Auto-dense elliptical shockwave ring (zero comb gaps). */
  ring(cx, cy, rx, ry, width = 3, lvCore = 6, lvMid = 4, lvEdge = 2, wobbleFn = null, zone = this.activeZone) {
    if (!Number.isFinite(cx) || !Number.isFinite(cy) || !(rx > 0) || !(ry > 0) || !Number.isFinite(rx) || !Number.isFinite(ry) || !(width > 0) || !Number.isFinite(width)) return;
    const perim = Math.PI * (3 * (rx + ry) - Math.sqrt(Math.max(1, (3 * rx + ry) * (rx + 3 * ry))));
    const segs = Math.max(36, Math.ceil(perim * 1.6));
    const steps = Math.max(1, Math.ceil(width * 1.6));
    const twoPiOverSegs = (Math.PI * 2) / segs;
    const cD = Math.cos(twoPiOverSegs), sD = Math.sin(twoPiOverSegs);
    const invSteps = 1 / steps;
    const wStep = width * invSteps;
    const coreEnd = Math.ceil(0.28 * steps);
    const midEnd = Math.ceil(0.68 * steps);
    const { w, h, level, tint, zone: zn, flowX, flowY, activeTint } = this;
    const wm1 = w - 1, hm1 = h - 1;
    const cCore = lvCore > MAX_LEVEL ? MAX_LEVEL : (lvCore | 0);
    const cMid = lvMid > MAX_LEVEL ? MAX_LEVEL : (lvMid | 0);
    const cEdge = lvEdge > MAX_LEVEL ? MAX_LEVEL : (lvEdge | 0);
    let fMinY = h, fMaxY = -1;
    let ca = 1, sa = 0;
    for (let i = 0; i < segs; i++) {
      const wob = wobbleFn ? wobbleFn(i * twoPiOverSegs, ca, sa) : 0;
      const px = cx + ca * (rx + wob * 0.6);
      const py = cy + sa * (ry + wob);
      const stepX = ca * wStep;
      const stepY = sa * wStep;
      let curX = px, curY = py;
      for (let j = 0; j < steps; j++) {
        const ilv = j < coreEnd ? cCore : (j < midEnd ? cMid : cEdge);
        if (ilv > 0) {
          const xi = Math.round(curX);
          const yi = Math.round(curY);
          if (xi >= 1 && yi >= 1 && xi < wm1 && yi < hm1) {
            const idx = yi * w + xi;
            if (ilv > level[idx]) {
              level[idx] = ilv;
              tint[idx] = activeTint;
              zn[idx] = zone;
              flowX[idx] = ca;
              flowY[idx] = sa;
              if (yi < fMinY) fMinY = yi;
              if (yi > fMaxY) fMaxY = yi;
            }
          }
        }
        curX -= stepX;
        curY -= stepY;
      }
      const nca = ca * cD - sa * sD;
      sa = sa * cD + ca * sD;
      ca = nca;
    }
    if (fMinY < this._fMinY) this._fMinY = fMinY;
    if (fMaxY > this._fMaxY) this._fMaxY = fMaxY;
  }

  // @section add_dark_rim | 在形体外缘生成 1px 暗影收边（紧密包围盒与 4 像素空块跳过）
  /** Crisp 1px dark silhouette anchor (lv=1) around outer boundary of bright pixels (optional polish pass) */
  addDarkRim(minNeighborLv = 2) {
    if (wasmAddDarkRim(this, minNeighborLv)) return;
    const { w, h, level, tint, zone } = this;
    const b = this.scanBounds();
    if (b.minX > b.maxX) return;

    const y0 = Math.max(1, b.minY - 1);
    const y1 = Math.min(h - 2, b.maxY + 1);
    const x0 = Math.max(1, b.minX - 1);
    const x1 = Math.min(w - 2, b.maxX + 1);
    if (y0 > y1 || x0 > x1) return;
    const src = this._rimSrc;
    const src32 = this._rimSrc32;
    const copyY0 = Math.max(0, y0 - 1);
    const copyY1 = Math.min(h - 1, y1 + 1);
    src.set(level.subarray(copyY0 * w, (copyY1 + 1) * w), copyY0 * w);

    if (src32) {
      const w4 = w >> 2;
      for (let y = y0; y <= y1; y++) {
        const row = y * w;
        const row4 = y * w4;
        for (let x = x0; x <= x1; x++) {
          if ((x & 3) === 0 && x + 3 <= x1) {
            const x4 = x >> 2;
            const k = row4 + x4;
            if ((src32[k] | src32[k - w4] | src32[k + w4]) === 0 && src[row + x - 1] === 0 && src[row + x + 4] === 0) {
              x += 3;
              continue;
            }
          }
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
      return;
    }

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

  // @section compute_fields | 计算距离场、轮廓点、核心点与质心（融合定点倒角与掩码裁剪）
  /** Distance-to-shape field, boundary points, hot points and centroid. */
  computeFields(maxBand = 10, needDist = true, mask = 3) {
    if (wasmComputeFields(this, maxBand, needDist, mask)) return;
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

    const wantEdge = (mask & 1) !== 0;
    const wantHot = (mask & 2) !== 0;
    const edge = [];
    const hot = [];
    let sx = 0, sy = 0, count = 0;

    if (needDist) {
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

      const ey0 = Math.max(1, by0), ey1 = Math.min(h - 2, by1);
      const ex0 = Math.max(1, bx0), ex1 = Math.min(w - 2, bx1);
      const edgeDist = this.edgeDist;

      if (maxBand <= 20) {
        // UKL Fixed-point Uint16 chamfer (1000=ortho, 1414=diag, 60000=inf): bit-exact to float32 for maxBand<=20
        const d = this._dist16;
        const maxBand1000 = maxBand * 1000;
        const INF = 60000;
        // Fused init + forward chamfer pass
        {
          const row0 = by0 * w;
          d[row0 + bx0] = level[row0 + bx0] > 0 ? 0 : INF;
          for (let x = bx0 + 1; x <= bx1; x++) {
            const i = row0 + x;
            if (level[i] > 0) { d[i] = 0; }
            else { const t = d[i - 1] + 1000; d[i] = t < INF ? t : INF; }
          }
          for (let y = by0 + 1; y <= by1; y++) {
            const row = y * w;
            // Left edge x = bx0
            {
              const i = row + bx0;
              if (level[i] > 0) {
                d[i] = 0;
              } else {
                const up = i - w;
                let v = d[up] + 1000;
                if (v > INF) v = INF;
                if (bx0 < bx1) { const t = d[up + 1] + 1414; if (t < v) v = t; }
                d[i] = v;
              }
            }
            // Branchless interior x in [bx0 + 1 .. bx1 - 1] with sliding registers
            let prev = d[row + bx0];
            const upRow = row - w;
            let uLeft = d[upRow + bx0];
            let uMid = bx0 < bx1 ? d[upRow + bx0 + 1] : INF;
            for (let x = bx0 + 1; x < bx1; x++) {
              const i = row + x;
              const uRight = d[upRow + x + 1];
              if (level[i] > 0) {
                d[i] = 0;
                prev = 0;
              } else {
                let v = prev + 1000;
                let t = uMid + 1000; if (t < v) v = t;
                t = uLeft + 1414; if (t < v) v = t;
                t = uRight + 1414; if (t < v) v = t;
                if (v > INF) v = INF;
                d[i] = v;
                prev = v;
              }
              uLeft = uMid;
              uMid = uRight;
            }
            // Right edge x = bx1
            if (bx1 > bx0) {
              const i = row + bx1;
              if (level[i] > 0) {
                d[i] = 0;
              } else {
                const up = i - w;
                let v = d[i - 1] + 1000;
                let t = d[up] + 1000; if (t < v) v = t;
                t = d[up - 1] + 1414; if (t < v) v = t;
                d[i] = v < INF ? v : INF;
              }
            }
          }
        }
        // Fused backward chamfer pass + direct edgeDist write
        {
          const rowLast = by1 * w;
          const lastInY = by1 >= ey0 && by1 <= ey1;
          if (lastInY && bx1 >= ex0 && bx1 <= ex1) {
            const v = d[rowLast + bx1];
            edgeDist[rowLast + bx1] = v === 0 ? 0 : (v > maxBand1000 ? 255 : (((v + 500) * 0.001) | 0));
          }
          for (let x = bx1 - 1; x >= bx0; x--) {
            const i = rowLast + x;
            let v = d[i];
            if (v !== 0) {
              const t = d[i + 1] + 1000;
              if (t < v) { v = t; d[i] = v; }
            }
            if (lastInY && x >= ex0 && x <= ex1) {
              edgeDist[i] = v === 0 ? 0 : (v > maxBand1000 ? 255 : (((v + 500) * 0.001) | 0));
            }
          }
          for (let y = by1 - 1; y >= by0; y--) {
            const row = y * w;
            const inY = y >= ey0 && y <= ey1;
            // Right edge x = bx1
            {
              const i = row + bx1;
              let v = d[i];
              if (v !== 0) {
                const dn = i + w;
                let t = d[dn] + 1000; if (t < v) v = t;
                if (bx1 > bx0) { t = d[dn - 1] + 1414; if (t < v) v = t; }
                d[i] = v;
              }
              if (inY && bx1 >= ex0 && bx1 <= ex1) {
                edgeDist[i] = v === 0 ? 0 : (v > maxBand1000 ? 255 : (((v + 500) * 0.001) | 0));
              }
            }
            // Branchless interior x in [bx1 - 1 .. bx0 + 1] (always within [ex0..ex1]) with sliding registers
            let prev = d[row + bx1];
            const dnRow = row + w;
            let dRight = d[dnRow + bx1];
            let dMid = bx1 > bx0 ? d[dnRow + bx1 - 1] : INF;
            if (inY) {
              for (let x = bx1 - 1; x > bx0; x--) {
                const i = row + x;
                const dLeft = d[dnRow + x - 1];
                let v = d[i];
                if (v === 0) {
                  edgeDist[i] = 0;
                  prev = 0;
                } else {
                  let t = prev + 1000; if (t < v) v = t;
                  t = dMid + 1000; if (t < v) v = t;
                  t = dRight + 1414; if (t < v) v = t;
                  t = dLeft + 1414; if (t < v) v = t;
                  d[i] = v;
                  prev = v;
                  edgeDist[i] = v > maxBand1000 ? 255 : (Math.imul(v + 500, 67109) >>> 26);
                }
                dRight = dMid;
                dMid = dLeft;
              }
            } else {
              for (let x = bx1 - 1; x > bx0; x--) {
                const i = row + x;
                const dLeft = d[dnRow + x - 1];
                let v = d[i];
                if (v === 0) {
                  prev = 0;
                } else {
                  let t = prev + 1000; if (t < v) v = t;
                  t = dMid + 1000; if (t < v) v = t;
                  t = dRight + 1414; if (t < v) v = t;
                  t = dLeft + 1414; if (t < v) v = t;
                  d[i] = v;
                  prev = v;
                }
                dRight = dMid;
                dMid = dLeft;
              }
            }
            // Left edge x = bx0
            if (bx0 < bx1) {
              const i = row + bx0;
              let v = d[i];
              if (v !== 0) {
                const dn = i + w;
                let t = d[i + 1] + 1000; if (t < v) v = t;
                t = d[dn] + 1000; if (t < v) v = t;
                t = d[dn + 1] + 1414; if (t < v) v = t;
                d[i] = v;
              }
              if (inY && bx0 >= ex0 && bx0 <= ex1) {
                edgeDist[i] = v === 0 ? 0 : (v > maxBand1000 ? 255 : (((v + 500) * 0.001) | 0));
              }
            }
          }
        }
      } else {
        // Fallback float32 chamfer for large maxBand > 20
        const d = this._dist || (this._dist = new Float32Array(w * h));
        for (let y = by0; y <= by1; y++) {
          const row = y * w;
          for (let x = bx0; x <= bx1; x++) {
            const i = row + x;
            d[i] = level[i] > 0 ? 0 : 1e4;
          }
        }
        const row0 = by0 * w;
        for (let x = bx0 + 1; x <= bx1; x++) {
          const i = row0 + x;
          const v = d[i];
          if (v !== 0) { const t = d[i - 1] + 1; if (t < v) d[i] = t; }
        }
        for (let y = by0 + 1; y <= by1; y++) {
          const row = y * w;
          for (let x = bx0; x <= bx1; x++) {
            const i = row + x;
            let v = d[i];
            if (v === 0) continue;
            const up = i - w;
            if (x > bx0) { const t = d[i - 1] + 1; if (t < v) v = t; }
            let t = d[up] + 1; if (t < v) v = t;
            if (x > bx0) { t = d[up - 1] + 1.414; if (t < v) v = t; }
            if (x < bx1) { t = d[up + 1] + 1.414; if (t < v) v = t; }
            d[i] = v;
          }
        }
        const rowLast = by1 * w;
        for (let x = bx1 - 1; x >= bx0; x--) {
          const i = rowLast + x;
          const v = d[i];
          if (v !== 0) { const t = d[i + 1] + 1; if (t < v) d[i] = t; }
        }
        for (let y = by1 - 1; y >= by0; y--) {
          const row = y * w;
          for (let x = bx1; x >= bx0; x--) {
            const i = row + x;
            let v = d[i];
            if (v === 0) continue;
            const dn = i + w;
            if (x < bx1) { const t = d[i + 1] + 1; if (t < v) v = t; }
            let t = d[dn] + 1; if (t < v) v = t;
            if (x < bx1) { t = d[dn + 1] + 1.414; if (t < v) v = t; }
            if (x > bx0) { t = d[dn - 1] + 1.414; if (t < v) v = t; }
            d[i] = v;
          }
        }
        for (let y = ey0; y <= ey1; y++) {
          const row = y * w;
          for (let x = ex0; x <= ex1; x++) {
            const i = row + x;
            const dv = d[i];
            edgeDist[i] = dv === 0 ? 0 : (dv > maxBand ? 255 : Math.min(254, Math.round(dv)));
          }
        }
      }
    }

    // Collect edgePoints / hotPoints / centroid strictly inside unpadded tight bbox
    const y0 = Math.max(1, b.minY), y1 = Math.min(h - 2, b.maxY);
    const x0 = Math.max(1, b.minX), x1 = Math.min(w - 2, b.maxX);
    if (wantEdge && !wantHot) {
      for (let y = y0; y <= y1; y++) {
        const row = y * w;
        for (let x = x0; x <= x1; x++) {
          const i = row + x;
          if (!level[i]) continue;
          count++; sx += x; sy += y;
          if (!level[i - 1] || !level[i + 1] || !level[i - w] || !level[i + w]) edge.push([x, y]);
        }
      }
    } else if (wantHot && !wantEdge) {
      for (let y = y0; y <= y1; y++) {
        const row = y * w;
        for (let x = x0; x <= x1; x++) {
          const lv = level[row + x];
          if (!lv) continue;
          count++; sx += x; sy += y;
          if (lv === MAX_LEVEL) hot.push([x, y]);
        }
      }
    } else if (wantEdge || wantHot) {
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
    } else {
      for (let y = y0; y <= y1; y++) {
        const row = y * w;
        for (let x = x0; x <= x1; x++) {
          if (!level[row + x]) continue;
          count++; sx += x; sy += y;
        }
      }
    }
    this.edgePoints = edge;
    this.hotPoints = hot;
    this.count = count;
    if (count) { this.cx = sx / count; this.cy = sy / count; }
  }

  // @section snapshot | 捕获当前层白模快照（双端 32 位扫描紧密有效区间）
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
      const wm3 = w - 3;
      for (let y = 2; y < h - 2; y++) {
        const row4 = y * w4;
        let first = -1;
        for (let x4 = 0; x4 < w4; x4++) {
          if (l32[row4 + x4] !== 0) { first = x4; break; }
        }
        if (first < 0) continue;
        let last = first;
        for (let x4 = w4 - 1; x4 > first; x4--) {
          if (l32[row4 + x4] !== 0) { last = x4; break; }
        }
        const row = y * w;
        let lo = w, hi = -1;
        const xStart = Math.max(2, first << 2);
        const xEnd = Math.min(wm3, (last << 2) + 3);
        for (let x = xStart; x <= xEnd; x++) {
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

  // @section apply_symmetry | 应用水平垂直镜像与多折旋转对称变换
  applySymmetry(opts) {
    if (!opts || typeof opts !== "object") return;
    const mirrorX = Boolean(opts.mirrorX);
    const mirrorY = Boolean(opts.mirrorY);
    const rawFolds = Number.isFinite(opts.radialSymmetry) ? Math.round(opts.radialSymmetry) : 1;
    const folds = rawFolds > 1 ? Math.min(16, rawFolds) : 1;
    if (!mirrorX && !mirrorY && folds <= 1) return;

    const { w, h, level, tint, zone, light, lightTint } = this;

    // @section apply_symmetry:mirror_x | 绕画布水平中心执行左右对称最大值混合
    if (mirrorX) {
      const halfW = w >> 1;
      const hasLt = this._lMaxY >= this._lMinY;
      const lMinY = this._lMinY;
      const lMaxY = this._lMaxY;
      for (let y = 0; y < h; y++) {
        const row = y * w;
        const rowHasLt = hasLt && y >= lMinY && y <= lMaxY;
        for (let x = 0; x < halfW; x++) {
          const i = row + x;
          const j = row + (w - 1 - x);
          const lvI = level[i];
          const lvJ = level[j];
          if (lvI > lvJ) {
            level[j] = lvI;
            tint[j] = tint[i];
            zone[j] = zone[i];
          } else if (lvJ > lvI) {
            level[i] = lvJ;
            tint[i] = tint[j];
            zone[i] = zone[j];
          }
          if (rowHasLt) {
            const li = light[i];
            const lj = light[j];
            if (li > 0 || lj > 0) {
              const sum = li + lj;
              const bestTint = li >= lj ? lightTint[i] : lightTint[j];
              light[i] = sum;
              light[j] = sum;
              lightTint[i] = bestTint;
              lightTint[j] = bestTint;
            }
          }
        }
      }
    }

    // @section apply_symmetry:mirror_y | 绕画布垂直中心执行上下对称并同步光晕行域
    if (mirrorY) {
      const halfH = h >> 1;
      const hasLt = this._lMaxY >= this._lMinY;
      const origLMinY = this._lMinY;
      const origLMaxY = this._lMaxY;
      let newLMinY = origLMinY;
      let newLMaxY = origLMaxY;
      for (let y = 0; y < halfH; y++) {
        const my = h - 1 - y;
        const rowA = y * w;
        const rowB = my * w;
        const pairHasLt = hasLt && ((y >= origLMinY && y <= origLMaxY) || (my >= origLMinY && my <= origLMaxY));
        for (let x = 0; x < w; x++) {
          const i = rowA + x;
          const j = rowB + x;
          const lvI = level[i];
          const lvJ = level[j];
          if (lvI > lvJ) {
            level[j] = lvI;
            tint[j] = tint[i];
            zone[j] = zone[i];
          } else if (lvJ > lvI) {
            level[i] = lvJ;
            tint[i] = tint[j];
            zone[i] = zone[j];
          }
          if (pairHasLt) {
            const li = light[i];
            const lj = light[j];
            if (li > 0 || lj > 0) {
              const sum = li + lj;
              const bestTint = li >= lj ? lightTint[i] : lightTint[j];
              light[i] = sum;
              light[j] = sum;
              lightTint[i] = bestTint;
              lightTint[j] = bestTint;
              if (y < newLMinY) newLMinY = y;
              if (my > newLMaxY) newLMaxY = my;
            }
          }
        }
      }
      this._lMinY = newLMinY;
      this._lMaxY = newLMaxY;
    }

    // @section apply_symmetry:radial | 基于复用缓冲执行多折旋转最近邻采样与光晕累加
    if (folds >= 2) {
      const b = this.scanBounds();
      const hasLv = b.minX <= b.maxX;
      const origLMinY = this._lMinY;
      const origLMaxY = this._lMaxY;
      const hasLt = origLMaxY >= origLMinY;
      if (!hasLv && !hasLt) return;

      const n = w * h;
      if (!this._symLevel || this._symLevel.length !== n) {
        this._symLevel = new Uint8Array(n);
        this._symTint = new Uint8Array(n);
        this._symZone = new Uint8Array(n);
        this._symLight = new Float32Array(n);
        this._symLightTint = new Uint8Array(n);
      }
      const sLevel = this._symLevel;
      const sTint = this._symTint;
      const sZone = this._symZone;
      const sLight = this._symLight;
      const sLightTint = this._symLightTint;

      sLevel.set(level);
      sTint.set(tint);
      sZone.set(zone);
      if (hasLt) {
        const lStart = origLMinY * w;
        const lEnd = (origLMaxY + 1) * w;
        sLight.set(light.subarray(lStart, lEnd), lStart);
        sLightTint.set(lightTint.subarray(lStart, lEnd), lStart);
      }

      const cx = (w - 1) * 0.5;
      const cy = (h - 1) * 0.5;
      let maxR = 0;
      if (hasLt) {
        const dxMax = Math.max(cx, w - 1 - cx);
        const dyMax = Math.max(Math.abs(origLMinY - cy), Math.abs(origLMaxY - cy));
        maxR = Math.hypot(dxMax, dyMax) + 1;
      } else {
        const dxMax = Math.max(Math.abs(b.minX - cx), Math.abs(b.maxX - cx));
        const dyMax = Math.max(Math.abs(b.minY - cy), Math.abs(b.maxY - cy));
        maxR = Math.hypot(dxMax, dyMax) + 1;
      }
      const x0 = Math.max(0, Math.floor(cx - maxR));
      const x1 = Math.min(w - 1, Math.ceil(cx + maxR));
      const y0 = Math.max(0, Math.floor(cy - maxR));
      const y1 = Math.min(h - 1, Math.ceil(cy + maxR));

      const cosArr = new Float64Array(folds);
      const sinArr = new Float64Array(folds);
      const step = (Math.PI * 2) / folds;
      for (let k = 1; k < folds; k++) {
        const ang = step * k;
        cosArr[k] = Math.cos(ang);
        sinArr[k] = Math.sin(ang);
      }

      let newLMinY = origLMinY;
      let newLMaxY = origLMaxY;

      for (let dy = y0; dy <= y1; dy++) {
        const ry = dy - cy;
        const dRow = dy * w;
        for (let dx = x0; dx <= x1; dx++) {
          const rx = dx - cx;
          const di = dRow + dx;
          let bestLv = level[di];
          let bestTint = tint[di];
          let bestZone = zone[di];
          let curLight = hasLt ? light[di] : 0;
          let curLightTint = hasLt ? lightTint[di] : 0;
          let wroteLight = false;

          for (let k = 1; k < folds; k++) {
            const ca = cosArr[k];
            const sa = sinArr[k];
            const sx = Math.round(cx + rx * ca + ry * sa);
            const sy = Math.round(cy - rx * sa + ry * ca);
            if (sx < 0 || sx >= w || sy < 0 || sy >= h) continue;
            const si = sy * w + sx;
            const slv = sLevel[si];
            if (slv > bestLv) {
              bestLv = slv;
              bestTint = sTint[si];
              bestZone = sZone[si];
            }
            if (hasLt && sy >= origLMinY && sy <= origLMaxY) {
              const sli = sLight[si];
              if (sli > 0) {
                if (sli > curLight * 0.5) curLightTint = sLightTint[si];
                curLight += sli;
                wroteLight = true;
              }
            }
          }

          if (bestLv > level[di]) {
            level[di] = bestLv;
            tint[di] = bestTint;
            zone[di] = bestZone;
          }
          if (wroteLight) {
            light[di] = curLight;
            lightTint[di] = curLightTint;
            if (dy < newLMinY) newLMinY = dy;
            if (dy > newLMaxY) newLMaxY = dy;
          }
        }
      }
      this._lMinY = newLMinY;
      this._lMaxY = newLMaxY;
    }
  }
}
