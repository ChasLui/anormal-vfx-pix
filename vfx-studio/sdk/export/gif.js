/**
 * Zero-dependency browser-safe pure ESM GIF89a animated image encoder.
 * - Lossless exact palette for pixel art (<= 255 opaque colors + slot 0 transparent)
 * - Deterministic 5-5-5 Median-Cut quantization fallback for > 255 colors
 * - Full GIF89a bitstream: NETSCAPE2.0 loop, GCE disposal=2, compliant variable-bit LZW
 */

const GIF89A_HEADER = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
const NETSCAPE_APP_ID = new Uint8Array([
  0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30
]);
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

// Pooled module-level scratch buffers for zero-allocation palette building & LZW encoding
const PAL_HT_SIZE = 1024;
const PAL_HT_MASK = PAL_HT_SIZE - 1;
const _palKeys = new Int32Array(PAL_HT_SIZE);
const _palVals = new Uint8Array(PAL_HT_SIZE);
const _palStamp = new Uint32Array(PAL_HT_SIZE);
const _palList = new Int32Array(256);
let _palCurStamp = 0;

const LZW_HT_SIZE = 16384;
const LZW_HT_MASK = LZW_HT_SIZE - 1;
const _lzwKeys = new Int32Array(LZW_HT_SIZE);
const _lzwVals = new Uint16Array(LZW_HT_SIZE);
const _lzwStamp = new Uint32Array(LZW_HT_SIZE);
const _lzwZeroChain = new Uint16Array(4096);
let _lzwCurStamp = 0;
let _gifOutBuf = new Uint8Array(131072);
let _idxScratch = new Uint8Array(65536);
let _idxScratchU32 = new Uint32Array(_idxScratch.buffer);

const QUANT_BINS = 32768;
const _qCounts = new Uint32Array(QUANT_BINS);
const _qSumR = new Float64Array(QUANT_BINS);
const _qSumG = new Float64Array(QUANT_BINS);
const _qSumB = new Float64Array(QUANT_BINS);
const _qUsed = new Int32Array(QUANT_BINS);

// @section clamp_byte | 将数值安全钳制并舍入到字节范围
function clampByte(v) {
  if (!Number.isFinite(v)) return 0;
  const r = Math.round(v);
  return r < 0 ? 0 : (r > 255 ? 255 : r);
}

// @section normalize_bg_rgb | 校验并规范化可选背景三通道颜色
function normalizeBgRgb(bgRgb) {
  if (bgRgb == null) return null;
  if (typeof bgRgb.length !== "number" || bgRgb.length < 3) {
    throw new TypeError("bgRgb must be an array-like [r, g, b] or null");
  }
  return [clampByte(bgRgb[0]), clampByte(bgRgb[1]), clampByte(bgRgb[2])];
}

// @section validate_scale | 校验像素最近邻整数放大倍数范围
function validateScale(scale) {
  if (!Number.isInteger(scale) || scale < 1 || scale > 4) {
    throw new RangeError(`scale must be an integer in 1..4, got ${scale}`);
  }
  return scale;
}

// @section validate_rgba_view | 校验单帧 RGBA 像素视图与字节长度
function validateRgbaView(frame, expectedBytes, label) {
  if (
    !ArrayBuffer.isView(frame) ||
    !(frame instanceof Uint8Array || frame instanceof Uint8ClampedArray)
  ) {
    throw new TypeError(`${label} must be a Uint8Array or Uint8ClampedArray`);
  }
  if (frame.length < expectedBytes) {
    throw new RangeError(`${label} length too small: expected at least ${expectedBytes}, got ${frame.length}`);
  }
  return frame;
}

// @section as_u32_view | 在小端与四字节对齐时创建零拷贝 32 位像素视图
function asU32View(u8, pixelCount) {
  if (!IS_LITTLE_ENDIAN || (u8.byteOffset & 3) !== 0) return null;
  return new Uint32Array(u8.buffer, u8.byteOffset, pixelCount);
}

// @section next_pal_stamp | 递增调色板哈希表代际戳以实现 O1 清空
function nextPalStamp() {
  _palCurStamp = (_palCurStamp + 1) >>> 0;
  if (_palCurStamp === 0) {
    _palStamp.fill(0);
    _palCurStamp = 1;
  }
  return _palCurStamp;
}

// @section next_lzw_stamp | 递增 LZW 哈希表代际戳以实现 O1 清空
function nextLzwStamp() {
  _lzwCurStamp = (_lzwCurStamp + 1) >>> 0;
  if (_lzwCurStamp === 0) {
    _lzwStamp.fill(0);
    _lzwCurStamp = 1;
  }
  return _lzwCurStamp;
}

// @section acquire_idx_scratch | 复用四字节对齐的单帧索引缓冲区避免逐帧分配
function acquireIdxScratch(len) {
  const padded = (len + 3) & ~3;
  if (_idxScratch.length < padded) {
    let cap = _idxScratch.length;
    while (cap < padded) cap <<= 1;
    _idxScratch = new Uint8Array(cap);
    _idxScratchU32 = new Uint32Array(_idxScratch.buffer);
  }
  _idxScratch.fill(0, 0, padded);
  return _idxScratch.subarray(0, len);
}

// @section compose_render_frames_rgba | 将渲染结果前后景合成为标准 RGBA 帧序列
export function composeRenderFramesRgba(render, { bgRgb = null } = {}) {
  if (!render || !Array.isArray(render.frames)) {
    throw new TypeError("render must be an object with a frames array");
  }
  const bg = normalizeBgRgb(bgRgb);
  const bgR = bg ? bg[0] : 0;
  const bgG = bg ? bg[1] : 0;
  const bgB = bg ? bg[2] : 0;
  const bg32 = bg ? ((bgR | (bgG << 8) | (bgB << 16) | 0xff000000) >>> 0) : 0;
  const hasDims = Number.isInteger(render.width) && render.width > 0 && Number.isInteger(render.height) && render.height > 0;
  const fixedBytes = hasDims ? render.width * render.height * 4 : 0;
  const outFrames = new Array(render.frames.length);

  // @section compose_render_loop | 逐帧执行前景覆写背景与可选背景色混合
  for (let f = 0; f < render.frames.length; f++) {
    const fr = render.frames[f];
    let front = null;
    let back = null;
    if (fr instanceof Uint8Array || fr instanceof Uint8ClampedArray) {
      front = fr;
    } else if (fr && typeof fr === "object") {
      front = fr.front || null;
      back = fr.back || null;
    } else {
      throw new TypeError(`Invalid frame entry at index ${f}`);
    }
    const frameBytes = fixedBytes || (front ? front.length : (back ? back.length : 0));
    if (frameBytes <= 0 || (frameBytes & 3) !== 0) {
      throw new RangeError(`Invalid frame byte length at index ${f}: ${frameBytes}`);
    }
    if (front) validateRgbaView(front, frameBytes, `frames[${f}].front`);
    if (back) validateRgbaView(back, frameBytes, `frames[${f}].back`);

    const dst = new Uint8Array(frameBytes);
    const pxCount = frameBytes >>> 2;
    const d32 = asU32View(dst, pxCount);
    const f32Arr = front ? asU32View(front, pxCount) : null;
    const b32Arr = back ? asU32View(back, pxCount) : null;

    if (d32 && (!front || f32Arr) && (!back || b32Arr)) {
      if (!bg) {
        if (f32Arr && b32Arr) {
          let p = 0;
          const lim4 = pxCount & ~3;
          while (p < lim4) {
            const f0 = f32Arr[p], f1 = f32Arr[p + 1], f2 = f32Arr[p + 2], f3 = f32Arr[p + 3];
            const b0 = b32Arr[p], b1 = b32Arr[p + 1], b2 = b32Arr[p + 2], b3 = b32Arr[p + 3];
            if ((f0 | f1 | f2 | f3 | b0 | b1 | b2 | b3) === 0) {
              p += 4;
              continue;
            }
            for (let k = 0; k < 4; k++, p++) {
              const fPx = f32Arr[p];
              const fa = fPx >>> 24;
              if (fa === 255) {
                d32[p] = fPx;
              } else if (fa === 0) {
                const bPx = b32Arr[p];
                if ((bPx >>> 24) !== 0) d32[p] = bPx;
              } else {
                const bPx = b32Arr[p];
                const ba = bPx >>> 24;
                if (ba === 0) {
                  d32[p] = fPx;
                } else {
                  const faF = fa / 255;
                  const baF = ba / 255;
                  const oneMinusFa = 1 - faF;
                  const baTerm = baF * oneMinusFa;
                  const a = faF + baTerm;
                  const r = Math.round(((fPx & 255) * faF + (bPx & 255) * baTerm) / a);
                  const g = Math.round((((fPx >>> 8) & 255) * faF + ((bPx >>> 8) & 255) * baTerm) / a);
                  const b = Math.round((((fPx >>> 16) & 255) * faF + ((bPx >>> 16) & 255) * baTerm) / a);
                  const aByte = Math.round(a * 255);
                  d32[p] = (r | (g << 8) | (b << 16) | (aByte << 24)) >>> 0;
                }
              }
            }
          }
          for (; p < pxCount; p++) {
            const fPx = f32Arr[p];
            const fa = fPx >>> 24;
            if (fa === 255) {
              d32[p] = fPx;
            } else if (fa === 0) {
              const bPx = b32Arr[p];
              if ((bPx >>> 24) !== 0) d32[p] = bPx;
            } else {
              const bPx = b32Arr[p];
              const ba = bPx >>> 24;
              if (ba === 0) {
                d32[p] = fPx;
              } else {
                const faF = fa / 255;
                const baF = ba / 255;
                const oneMinusFa = 1 - faF;
                const baTerm = baF * oneMinusFa;
                const a = faF + baTerm;
                const r = Math.round(((fPx & 255) * faF + (bPx & 255) * baTerm) / a);
                const g = Math.round((((fPx >>> 8) & 255) * faF + ((bPx >>> 8) & 255) * baTerm) / a);
                const b = Math.round((((fPx >>> 16) & 255) * faF + ((bPx >>> 16) & 255) * baTerm) / a);
                const aByte = Math.round(a * 255);
                d32[p] = (r | (g << 8) | (b << 16) | (aByte << 24)) >>> 0;
              }
            }
          }
        } else if (f32Arr) {
          for (let p = 0; p < pxCount; p++) {
            const fPx = f32Arr[p];
            if ((fPx >>> 24) !== 0) d32[p] = fPx;
          }
        } else if (b32Arr) {
          for (let p = 0; p < pxCount; p++) {
            const bPx = b32Arr[p];
            if ((bPx >>> 24) !== 0) d32[p] = bPx;
          }
        }
      } else {
        for (let p = 0; p < pxCount; p++) {
          const fPx = f32Arr ? f32Arr[p] : 0;
          const fa = fPx >>> 24;
          if (fa === 255) {
            d32[p] = fPx;
            continue;
          }
          const bPx = b32Arr ? b32Arr[p] : 0;
          const ba = bPx >>> 24;
          let r = 0;
          let g = 0;
          let b = 0;
          let aByte = 0;
          if (fa === 0) {
            if (ba === 0) {
              d32[p] = bg32;
              continue;
            }
            if (ba === 255) {
              d32[p] = bPx;
              continue;
            }
            r = bPx & 255;
            g = (bPx >>> 8) & 255;
            b = (bPx >>> 16) & 255;
            aByte = ba;
          } else if (ba === 0) {
            r = fPx & 255;
            g = (fPx >>> 8) & 255;
            b = (fPx >>> 16) & 255;
            aByte = fa;
          } else {
            const faF = fa / 255;
            const baF = ba / 255;
            const oneMinusFa = 1 - faF;
            const baTerm = baF * oneMinusFa;
            const a = faF + baTerm;
            r = Math.round(((fPx & 255) * faF + (bPx & 255) * baTerm) / a);
            g = Math.round((((fPx >>> 8) & 255) * faF + ((bPx >>> 8) & 255) * baTerm) / a);
            b = Math.round((((fPx >>> 16) & 255) * faF + ((bPx >>> 16) & 255) * baTerm) / a);
            aByte = Math.round(a * 255);
          }
          if (aByte === 255) {
            d32[p] = (r | (g << 8) | (b << 16) | 0xff000000) >>> 0;
          } else if (aByte === 0) {
            d32[p] = bg32;
          } else {
            const af = aByte / 255;
            const inv = 1 - af;
            const rr = Math.round(r * af + bgR * inv);
            const gg = Math.round(g * af + bgG * inv);
            const bb = Math.round(b * af + bgB * inv);
            d32[p] = (rr | (gg << 8) | (bb << 16) | 0xff000000) >>> 0;
          }
        }
      }
      outFrames[f] = dst;
      continue;
    }

    // Fallback for unaligned views or big-endian hosts
    for (let i = 0; i < frameBytes; i += 4) {
      const faByte = front ? front[i + 3] : 0;
      const baByte = back ? back[i + 3] : 0;
      let r = 0;
      let g = 0;
      let b = 0;
      let aByte = 0;

      if (faByte === 255) {
        r = front[i];
        g = front[i + 1];
        b = front[i + 2];
        aByte = 255;
      } else if (faByte === 0) {
        if (baByte > 0) {
          r = back[i];
          g = back[i + 1];
          b = back[i + 2];
          aByte = baByte;
        }
      } else if (baByte === 0) {
        r = front[i];
        g = front[i + 1];
        b = front[i + 2];
        aByte = faByte;
      } else {
        const fa = faByte / 255;
        const ba = baByte / 255;
        const oneMinusFa = 1 - fa;
        const a = fa + ba * oneMinusFa;
        r = Math.round((front[i] * fa + back[i] * ba * oneMinusFa) / a);
        g = Math.round((front[i + 1] * fa + back[i + 1] * ba * oneMinusFa) / a);
        b = Math.round((front[i + 2] * fa + back[i + 2] * ba * oneMinusFa) / a);
        aByte = Math.round(a * 255);
      }

      if (bg) {
        if (aByte === 255) {
          dst[i] = r;
          dst[i + 1] = g;
          dst[i + 2] = b;
          dst[i + 3] = 255;
        } else if (aByte === 0) {
          dst[i] = bgR;
          dst[i + 1] = bgG;
          dst[i + 2] = bgB;
          dst[i + 3] = 255;
        } else {
          const a = aByte / 255;
          const inv = 1 - a;
          dst[i] = Math.round(r * a + bgR * inv);
          dst[i + 1] = Math.round(g * a + bgG * inv);
          dst[i + 2] = Math.round(b * a + bgB * inv);
          dst[i + 3] = 255;
        }
      } else if (aByte === 0) {
        dst[i] = 0;
        dst[i + 1] = 0;
        dst[i + 2] = 0;
        dst[i + 3] = 0;
      } else {
        dst[i] = r;
        dst[i + 1] = g;
        dst[i + 2] = b;
        dst[i + 3] = aByte;
      }
    }
    outFrames[f] = dst;
  }
  return outFrames;
}

// @section resolve_pixel_rgb | 根据透明阈值或背景色计算有效三通道色
function resolvePixelRgb(r, g, b, a, alphaThreshold, useTransparent, bg) {
  if (bg) {
    if (a === 255) return (r << 16) | (g << 8) | b;
    if (a === 0) return (bg[0] << 16) | (bg[1] << 8) | bg[2];
    const af = a / 255;
    const inv = 1 - af;
    const rr = Math.round(r * af + bg[0] * inv);
    const gg = Math.round(g * af + bg[1] * inv);
    const bb = Math.round(b * af + bg[2] * inv);
    return (rr << 16) | (gg << 8) | bb;
  }
  if (useTransparent) {
    if (a < alphaThreshold) return -1;
    return (r << 16) | (g << 8) | b;
  }
  if (a === 255) return (r << 16) | (g << 8) | b;
  if (a === 0) return 0;
  const af = a / 255;
  return (Math.round(r * af) << 16) | (Math.round(g * af) << 8) | Math.round(b * af);
}

// @section make_median_cut_box | 计算色盒边界与像素总权重用于中位切分
function makeMedianCutBox(entries, start, end) {
  let rMin = 255, rMax = 0;
  let gMin = 255, gMax = 0;
  let bMin = 255, bMax = 0;
  let total = 0;
  for (let i = start; i < end; i++) {
    const e = entries[i];
    if (e.r < rMin) rMin = e.r;
    if (e.r > rMax) rMax = e.r;
    if (e.g < gMin) gMin = e.g;
    if (e.g > gMax) gMax = e.g;
    if (e.b < bMin) bMin = e.b;
    if (e.b > bMax) bMax = e.b;
    total += e.count;
  }
  const rRange = rMax - rMin;
  const gRange = gMax - gMin;
  const bRange = bMax - bMin;
  const maxRange = rRange >= gRange ? (rRange >= bRange ? rRange : bRange) : (gRange >= bRange ? gRange : bRange);
  return { start, end, rRange, gRange, bRange, maxRange, total };
}

// @section quantize_median_cut | 超出色表上限时执行确定性五位直方图中位切分
function quantizeMedianCut(framesRgba, frameBytes, maxOpaque, alphaThreshold, useTransparent, bg) {
  const counts = _qCounts;
  const sumR = _qSumR;
  const sumG = _qSumG;
  const sumB = _qSumB;
  const used = _qUsed;
  let usedLen = 0;
  const pxCount = frameBytes >>> 2;
  const lim4 = pxCount & ~3;

  // @section quantize_histogram | 统计全帧所有不透明像素的 5-5-5 色彩直方图
  for (let f = 0; f < framesRgba.length; f++) {
    const rgba = framesRgba[f];
    const u32 = asU32View(rgba, pxCount);
    if (u32 && useTransparent && !bg) {
      let p = 0;
      if (alphaThreshold > 0) {
        while (p < lim4) {
          if ((u32[p] | u32[p + 1] | u32[p + 2] | u32[p + 3]) === 0) {
            p += 4;
            continue;
          }
          for (let k = 0; k < 4; k++, p++) {
            const px = u32[p];
            if ((px >>> 24) < alphaThreshold) continue;
            const bin = ((px & 0xf8) << 7) | ((px & 0xf800) >>> 6) | ((px & 0xf80000) >>> 19);
            if (counts[bin] === 0) used[usedLen++] = bin;
            counts[bin]++;
            sumR[bin] += px & 255;
            sumG[bin] += (px >>> 8) & 255;
            sumB[bin] += (px >>> 16) & 255;
          }
        }
      }
      for (; p < pxCount; p++) {
        const px = u32[p];
        if ((px >>> 24) < alphaThreshold) continue;
        const bin = ((px & 0xf8) << 7) | ((px & 0xf800) >>> 6) | ((px & 0xf80000) >>> 19);
        if (counts[bin] === 0) used[usedLen++] = bin;
        counts[bin]++;
        sumR[bin] += px & 255;
        sumG[bin] += (px >>> 8) & 255;
        sumB[bin] += (px >>> 16) & 255;
      }
    } else {
      for (let i = 0; i < frameBytes; i += 4) {
        const rgb = resolvePixelRgb(rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3], alphaThreshold, useTransparent, bg);
        if (rgb < 0) continue;
        const r = (rgb >>> 16) & 255;
        const g = (rgb >>> 8) & 255;
        const b = rgb & 255;
        const bin = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
        if (counts[bin] === 0) used[usedLen++] = bin;
        counts[bin]++;
        sumR[bin] += r;
        sumG[bin] += g;
        sumB[bin] += b;
      }
    }
  }

  // Sort used bin indices ascending so entry order matches full 0..32767 scan deterministically
  const usedSorted = used.subarray(0, usedLen);
  usedSorted.sort();

  const entries = new Array(usedLen);
  for (let i = 0; i < usedLen; i++) {
    const bin = usedSorted[i];
    const c = counts[bin];
    const sR = sumR[bin];
    const sG = sumG[bin];
    const sB = sumB[bin];
    entries[i] = {
      bin,
      count: c,
      r: Math.round(sR / c),
      g: Math.round(sG / c),
      b: Math.round(sB / c),
      sumR: sR,
      sumG: sG,
      sumB: sB
    };
    counts[bin] = 0;
    sumR[bin] = 0;
    sumG[bin] = 0;
    sumB[bin] = 0;
  }

  const slotOffset = useTransparent ? 1 : 0;
  const binToIndex = new Uint8Array(QUANT_BINS);
  const paletteRgb = [];

  // @section quantize_split_boxes | 迭代切分最大跨度色盒直至达到目标色数
  if (entries.length <= maxOpaque) {
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const idx = slotOffset + i;
      paletteRgb.push([e.r, e.g, e.b]);
      binToIndex[e.bin] = idx;
    }
    return { paletteRgb, binToIndex };
  }

  const boxes = [makeMedianCutBox(entries, 0, entries.length)];
  while (boxes.length < maxOpaque) {
    let bestIdx = -1;
    let bestScore = -1;
    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i];
      if (box.end - box.start <= 1) continue;
      const score = box.maxRange * Math.sqrt(box.total);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;

    const box = boxes[bestIdx];
    const channel = box.rRange >= box.gRange && box.rRange >= box.bRange
      ? "r"
      : (box.gRange >= box.bRange ? "g" : "b");

    const slice = entries.slice(box.start, box.end);
    slice.sort((a, b) => (a[channel] - b[channel]) || (a.bin - b.bin));
    for (let i = 0; i < slice.length; i++) entries[box.start + i] = slice[i];

    const half = box.total * 0.5;
    let acc = 0;
    let split = box.start + 1;
    for (let i = box.start; i < box.end - 1; i++) {
      acc += entries[i].count;
      split = i + 1;
      if (acc >= half) break;
    }
    if (split <= box.start) split = box.start + 1;
    if (split >= box.end) split = box.end - 1;

    boxes[bestIdx] = makeMedianCutBox(entries, box.start, split);
    boxes.push(makeMedianCutBox(entries, split, box.end));
  }

  for (let i = 0; i < boxes.length; i++) {
    const box = boxes[i];
    let sR = 0, sG = 0, sB = 0, tot = 0;
    const palIdx = slotOffset + i;
    for (let k = box.start; k < box.end; k++) {
      const e = entries[k];
      sR += e.sumR;
      sG += e.sumG;
      sB += e.sumB;
      tot += e.count;
      binToIndex[e.bin] = palIdx;
    }
    paletteRgb.push([
      clampByte(sR / tot),
      clampByte(sG / tot),
      clampByte(sB / tot)
    ]);
  }
  return { paletteRgb, binToIndex };
}

// @section build_global_palette | 优先构建无损精确调色板并在超限时自动量化
function buildGlobalPalette(framesRgba, frameBytes, alphaThreshold, useTransparent, bg) {
  const maxOpaque = useTransparent ? 255 : 256;
  const pxCount = frameBytes >>> 2;
  const lim4 = pxCount & ~3;
  const stamp = nextPalStamp();
  let uniqueCount = 0;
  let overflow = false;

  const fastLeMode = IS_LITTLE_ENDIAN && useTransparent && !bg;

  // @section exact_color_scan | 扫描全帧唯一不透明颜色判断是否可无损入表
  for (let f = 0; f < framesRgba.length && !overflow; f++) {
    const rgba = framesRgba[f];
    const u32 = fastLeMode ? asU32View(rgba, pxCount) : null;
    if (u32) {
      let lastKey = -1;
      let p = 0;
      if (alphaThreshold > 0) {
        while (p < lim4) {
          if ((u32[p] | u32[p + 1] | u32[p + 2] | u32[p + 3]) === 0) {
            p += 4;
            continue;
          }
          for (let k = 0; k < 4; k++, p++) {
            const px = u32[p];
            if ((px >>> 24) < alphaThreshold) continue;
            const key = px & 0x00ffffff;
            if (key === lastKey) continue;
            lastKey = key;
            let slot = (Math.imul(key, 2654435761) >>> 22) & PAL_HT_MASK;
            while (true) {
              if (_palStamp[slot] !== stamp) {
                if (uniqueCount >= maxOpaque) {
                  overflow = true;
                  break;
                }
                _palStamp[slot] = stamp;
                _palKeys[slot] = key;
                _palList[uniqueCount++] = key;
                break;
              }
              if (_palKeys[slot] === key) break;
              slot = (slot + 1) & PAL_HT_MASK;
            }
            if (overflow) break;
          }
          if (overflow) break;
        }
      }
      for (; p < pxCount && !overflow; p++) {
        const px = u32[p];
        if ((px >>> 24) < alphaThreshold) continue;
        const key = px & 0x00ffffff;
        if (key === lastKey) continue;
        lastKey = key;
        let slot = (Math.imul(key, 2654435761) >>> 22) & PAL_HT_MASK;
        while (true) {
          if (_palStamp[slot] !== stamp) {
            if (uniqueCount >= maxOpaque) {
              overflow = true;
              break;
            }
            _palStamp[slot] = stamp;
            _palKeys[slot] = key;
            _palList[uniqueCount++] = key;
            break;
          }
          if (_palKeys[slot] === key) break;
          slot = (slot + 1) & PAL_HT_MASK;
        }
      }
    } else {
      let lastKey = -1;
      for (let i = 0; i < frameBytes; i += 4) {
        const rgb = resolvePixelRgb(rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3], alphaThreshold, useTransparent, bg);
        if (rgb < 0) continue;
        if (rgb === lastKey) continue;
        lastKey = rgb;
        let slot = (Math.imul(rgb, 2654435761) >>> 22) & PAL_HT_MASK;
        while (true) {
          if (_palStamp[slot] !== stamp) {
            if (uniqueCount >= maxOpaque) {
              overflow = true;
              break;
            }
            _palStamp[slot] = stamp;
            _palKeys[slot] = rgb;
            _palList[uniqueCount++] = rgb;
            break;
          }
          if (_palKeys[slot] === rgb) break;
          slot = (slot + 1) & PAL_HT_MASK;
        }
        if (overflow) break;
      }
    }
  }

  let paletteRgb;
  let binToIndex = null;
  let exactStamp = 0;
  let exactKeyIsLe = false;

  if (!overflow) {
    const sortedBe = new Int32Array(uniqueCount);
    if (fastLeMode) {
      for (let i = 0; i < uniqueCount; i++) {
        const le = _palList[i];
        sortedBe[i] = ((le & 255) << 16) | (le & 0xff00) | (le >>> 16);
      }
    } else {
      for (let i = 0; i < uniqueCount; i++) sortedBe[i] = _palList[i];
    }
    sortedBe.sort();

    exactStamp = nextPalStamp();
    exactKeyIsLe = fastLeMode;
    paletteRgb = new Array(uniqueCount);
    const slotOffset = useTransparent ? 1 : 0;
    for (let i = 0; i < uniqueCount; i++) {
      const be = sortedBe[i];
      const r = (be >>> 16) & 255;
      const g = (be >>> 8) & 255;
      const b = be & 255;
      paletteRgb[i] = [r, g, b];
      const lutKey = fastLeMode ? (r | (g << 8) | (b << 16)) : be;
      let slot = (Math.imul(lutKey, 2654435761) >>> 22) & PAL_HT_MASK;
      while (_palStamp[slot] === exactStamp) slot = (slot + 1) & PAL_HT_MASK;
      _palStamp[slot] = exactStamp;
      _palKeys[slot] = lutKey;
      _palVals[slot] = slotOffset + i;
    }
  } else {
    const quant = quantizeMedianCut(framesRgba, frameBytes, maxOpaque, alphaThreshold, useTransparent, bg);
    paletteRgb = quant.paletteRgb;
    binToIndex = quant.binToIndex;
  }

  const slotOffset = useTransparent ? 1 : 0;
  const usedEntries = Math.max(2, slotOffset + paletteRgb.length);
  let tableBits = 1;
  while ((1 << tableBits) < usedEntries && tableBits < 8) tableBits++;
  const tableSize = 1 << tableBits;
  const gct = new Uint8Array(tableSize * 3);

  for (let i = 0; i < paletteRgb.length; i++) {
    const c = paletteRgb[i];
    const o = (slotOffset + i) * 3;
    gct[o] = c[0];
    gct[o + 1] = c[1];
    gct[o + 2] = c[2];
  }

  return {
    gct,
    tableBits,
    gctSizeField: tableBits - 1,
    minCodeSize: Math.max(2, tableBits),
    exactStamp,
    exactKeyIsLe,
    binToIndex,
    quantized: overflow
  };
}

// @section map_frame_to_indices | 将单帧 RGBA 像素映射并按倍数放大为调色板索引
function mapFrameToIndices(rgba, width, height, scale, palette, alphaThreshold, useTransparent, bg) {
  const outW = width * scale;
  const outH = height * scale;
  const out = acquireIdxScratch(outW * outH);
  const { exactStamp, exactKeyIsLe, binToIndex } = palette;
  const pxCount = width * height;
  const lim4 = pxCount & ~3;
  const u32 = (useTransparent && !bg) ? asU32View(rgba, pxCount) : null;

  // @section map_fast_scale1 | 针对一倍无缩放与透明模式执行 32 位零跳过快路径映射
  if (u32 && scale === 1) {
    if (exactStamp && exactKeyIsLe) {
      let lastKey = -1;
      let lastIdx = 0;
      let p = 0;
      if (alphaThreshold > 0) {
        while (p < lim4) {
          if ((u32[p] | u32[p + 1] | u32[p + 2] | u32[p + 3]) === 0) {
            p += 4;
            continue;
          }
          for (let k = 0; k < 4; k++, p++) {
            const px = u32[p];
            if ((px >>> 24) < alphaThreshold) continue;
            const key = px & 0x00ffffff;
            if (key === lastKey) {
              out[p] = lastIdx;
              continue;
            }
            let slot = (Math.imul(key, 2654435761) >>> 22) & PAL_HT_MASK;
            let idx = 0;
            while (_palStamp[slot] === exactStamp) {
              if (_palKeys[slot] === key) {
                idx = _palVals[slot];
                break;
              }
              slot = (slot + 1) & PAL_HT_MASK;
            }
            lastKey = key;
            lastIdx = idx;
            out[p] = idx;
          }
        }
      }
      for (; p < pxCount; p++) {
        const px = u32[p];
        if ((px >>> 24) < alphaThreshold) continue;
        const key = px & 0x00ffffff;
        if (key === lastKey) {
          out[p] = lastIdx;
          continue;
        }
        let slot = (Math.imul(key, 2654435761) >>> 22) & PAL_HT_MASK;
        let idx = 0;
        while (_palStamp[slot] === exactStamp) {
          if (_palKeys[slot] === key) {
            idx = _palVals[slot];
            break;
          }
          slot = (slot + 1) & PAL_HT_MASK;
        }
        lastKey = key;
        lastIdx = idx;
        out[p] = idx;
      }
      return out;
    }
    if (binToIndex) {
      let lastPx = 0;
      let lastIdx = 0;
      let p = 0;
      if (alphaThreshold > 0) {
        while (p < lim4) {
          if ((u32[p] | u32[p + 1] | u32[p + 2] | u32[p + 3]) === 0) {
            p += 4;
            continue;
          }
          for (let k = 0; k < 4; k++, p++) {
            const px = u32[p];
            if ((px >>> 24) < alphaThreshold) continue;
            if (px === lastPx) {
              out[p] = lastIdx;
              continue;
            }
            const bin = ((px & 0xf8) << 7) | ((px & 0xf800) >>> 6) | ((px & 0xf80000) >>> 19);
            const idx = binToIndex[bin];
            lastPx = px;
            lastIdx = idx;
            out[p] = idx;
          }
        }
      }
      for (; p < pxCount; p++) {
        const px = u32[p];
        if ((px >>> 24) < alphaThreshold) continue;
        if (px === lastPx) {
          out[p] = lastIdx;
          continue;
        }
        const bin = ((px & 0xf8) << 7) | ((px & 0xf800) >>> 6) | ((px & 0xf80000) >>> 19);
        const idx = binToIndex[bin];
        lastPx = px;
        lastIdx = idx;
        out[p] = idx;
      }
      return out;
    }
  }

  // @section map_general_path | 通用缩放与背景混合场景的逐像素查表映射
  let lastKey = -1;
  let lastIdx = 0;
  for (let y = 0; y < height; y++) {
    const srcRowOff = y * width * 4;
    const dstRowBase = y * scale * outW;
    for (let x = 0; x < width; x++) {
      const si = srcRowOff + (x << 2);
      let idx = 0;
      if (u32) {
        const px = u32[y * width + x];
        if ((px >>> 24) >= alphaThreshold) {
          if (exactStamp && exactKeyIsLe) {
            const key = px & 0x00ffffff;
            if (key === lastKey) {
              idx = lastIdx;
            } else {
              let slot = (Math.imul(key, 2654435761) >>> 22) & PAL_HT_MASK;
              while (_palStamp[slot] === exactStamp) {
                if (_palKeys[slot] === key) {
                  idx = _palVals[slot];
                  break;
                }
                slot = (slot + 1) & PAL_HT_MASK;
              }
              lastKey = key;
              lastIdx = idx;
            }
          } else {
            const bin = ((px & 0xf8) << 7) | ((px & 0xf800) >>> 6) | ((px & 0xf80000) >>> 19);
            idx = binToIndex[bin];
          }
        }
      } else {
        const rgb = resolvePixelRgb(rgba[si], rgba[si + 1], rgba[si + 2], rgba[si + 3], alphaThreshold, useTransparent, bg);
        if (rgb >= 0) {
          if (exactStamp) {
            const key = exactKeyIsLe
              ? (((rgb >>> 16) & 255) | (rgb & 0xff00) | ((rgb & 255) << 16))
              : rgb;
            if (key === lastKey) {
              idx = lastIdx;
            } else {
              let slot = (Math.imul(key, 2654435761) >>> 22) & PAL_HT_MASK;
              while (_palStamp[slot] === exactStamp) {
                if (_palKeys[slot] === key) {
                  idx = _palVals[slot];
                  break;
                }
                slot = (slot + 1) & PAL_HT_MASK;
              }
              lastKey = key;
              lastIdx = idx;
            }
          } else {
            const bin = (((rgb >>> 16) & 255) >> 3) << 10 | (((rgb >>> 8) & 255) >> 3) << 5 | ((rgb & 255) >> 3);
            idx = binToIndex[bin];
          }
        }
      }
      if (scale === 1) {
        out[dstRowBase + x] = idx;
      } else if (idx !== 0) {
        const dx0 = x * scale;
        for (let kx = 0; kx < scale; kx++) out[dstRowBase + dx0 + kx] = idx;
      }
    }
    if (scale > 1) {
      const firstRow = out.subarray(dstRowBase, dstRowBase + outW);
      for (let ky = 1; ky < scale; ky++) {
        out.set(firstRow, dstRowBase + ky * outW);
      }
    }
  }
  return out;
}

// @section ensure_gif_out_capacity | 按需倍增复用 GIF 总输出缓冲避免逐帧拷贝
function ensureGifOutCapacity(minBytes, keepBytes = 0) {
  if (_gifOutBuf.length >= minBytes) return _gifOutBuf;
  let cap = _gifOutBuf.length;
  while (cap < minBytes) cap <<= 1;
  const next = new Uint8Array(cap);
  if (keepBytes > 0) next.set(_gifOutBuf.subarray(0, keepBytes), 0);
  _gifOutBuf = next;
  return _gifOutBuf;
}

// @section encode_lzw_into | 将单帧像素索引直接 LZW 压缩写入统一输出缓冲
function encodeLzwInto(indices, minCodeSize, startPos, idxU32 = null) {
  const n = indices.length;
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  const maxBytes = ((n * 2) | 0) + 1024;
  const out = ensureGifOutCapacity(startPos + maxBytes, startPos);
  const htKeys = _lzwKeys;
  const htVals = _lzwVals;
  const htStamp = _lzwStamp;
  const zeroChain = _lzwZeroChain;
  let stamp = nextLzwStamp();

  let outPos = startPos;
  out[outPos++] = minCodeSize;
  let subHeaderPos = outPos++;
  let subLen = 0;
  let bitBuf = 0;
  let bitCount = 0;

  let codeSize = minCodeSize + 1;
  let limit = 1 << codeSize;
  let nextCode = eoiCode + 1;
  zeroChain[0] = 0;
  let zeroChainLen = 1;

  // @section lzw_emit_initial_clear | 写入初始清空码重置解码器字典状态
  bitBuf |= (clearCode << bitCount);
  bitCount += codeSize;
  while (bitCount >= 8) {
    out[outPos++] = bitBuf & 0xff;
    bitBuf >>>= 8;
    bitCount -= 8;
    if (++subLen === 255) {
      out[subHeaderPos] = 255;
      subHeaderPos = outPos++;
      subLen = 0;
    }
  }

  // @section lzw_dict_compress | 遍历像素索引并以确定性零行程链跳过透明区哈希探查
  if (n > 0) {
    let prefix = indices[0];
    const u32Words = idxU32 ? (n >>> 2) : 0;
    for (let i = 1; i < n; i++) {
      const k = indices[i];

      // Zero-run analytical fast path: mathematically bit-identical to step-by-step LZW
      if (prefix === 0 && k === 0) {
        let j = i + 1;
        if (idxU32) {
          while (j < n && (j & 3) !== 0 && indices[j] === 0) j++;
          if ((j & 3) === 0) {
            let w = j >>> 2;
            while (w < u32Words && idxU32[w] === 0) w++;
            j = w << 2;
            while (j < n && indices[j] === 0) j++;
          }
        } else {
          while (j < n && indices[j] === 0) j++;
        }
        let total = (j - i) + 1;
        while (total > zeroChainLen) {
          const runLen = zeroChainLen;
          const emit = zeroChain[runLen - 1];
          bitBuf |= (emit << bitCount);
          bitCount += codeSize;
          while (bitCount >= 8) {
            out[outPos++] = bitBuf & 0xff;
            bitBuf >>>= 8;
            bitCount -= 8;
            if (++subLen === 255) {
              out[subHeaderPos] = 255;
              subHeaderPos = outPos++;
              subLen = 0;
            }
          }
          if (nextCode === limit && codeSize < 12) {
            codeSize++;
            limit <<= 1;
          }
          if (nextCode < 4096) {
            const zKey = emit << 8;
            let zSlot = (Math.imul(zKey, 2654435761) >>> 18) & LZW_HT_MASK;
            while (htStamp[zSlot] === stamp) zSlot = (zSlot + 1) & LZW_HT_MASK;
            const newCode = nextCode++;
            htStamp[zSlot] = stamp;
            htKeys[zSlot] = zKey;
            htVals[zSlot] = newCode;
            zeroChain[zeroChainLen++] = newCode;
          } else {
            bitBuf |= (clearCode << bitCount);
            bitCount += codeSize;
            while (bitCount >= 8) {
              out[outPos++] = bitBuf & 0xff;
              bitBuf >>>= 8;
              bitCount -= 8;
              if (++subLen === 255) {
                out[subHeaderPos] = 255;
                subHeaderPos = outPos++;
                subLen = 0;
              }
            }
            stamp = nextLzwStamp();
            codeSize = minCodeSize + 1;
            limit = 1 << codeSize;
            nextCode = eoiCode + 1;
            zeroChainLen = 1;
          }
          total -= runLen;
        }
        prefix = zeroChain[total - 1];
        i = j - 1;
        continue;
      }

      const key = (prefix << 8) | k;
      let slot = (Math.imul(key, 2654435761) >>> 18) & LZW_HT_MASK;
      let found = -1;
      while (htStamp[slot] === stamp) {
        if (htKeys[slot] === key) {
          found = htVals[slot];
          break;
        }
        slot = (slot + 1) & LZW_HT_MASK;
      }
      if (found >= 0) {
        prefix = found;
        continue;
      }

      bitBuf |= (prefix << bitCount);
      bitCount += codeSize;
      while (bitCount >= 8) {
        out[outPos++] = bitBuf & 0xff;
        bitBuf >>>= 8;
        bitCount -= 8;
        if (++subLen === 255) {
          out[subHeaderPos] = 255;
          subHeaderPos = outPos++;
          subLen = 0;
        }
      }

      if (nextCode === limit && codeSize < 12) {
        codeSize++;
        limit <<= 1;
      }

      if (nextCode < 4096) {
        const newCode = nextCode++;
        htStamp[slot] = stamp;
        htKeys[slot] = key;
        htVals[slot] = newCode;
        if (k === 0 && prefix === zeroChain[zeroChainLen - 1]) {
          zeroChain[zeroChainLen++] = newCode;
        }
      } else {
        bitBuf |= (clearCode << bitCount);
        bitCount += codeSize;
        while (bitCount >= 8) {
          out[outPos++] = bitBuf & 0xff;
          bitBuf >>>= 8;
          bitCount -= 8;
          if (++subLen === 255) {
            out[subHeaderPos] = 255;
            subHeaderPos = outPos++;
            subLen = 0;
          }
        }
        stamp = nextLzwStamp();
        codeSize = minCodeSize + 1;
        limit = 1 << codeSize;
        nextCode = eoiCode + 1;
        zeroChainLen = 1;
      }
      prefix = k;
    }

    bitBuf |= (prefix << bitCount);
    bitCount += codeSize;
    while (bitCount >= 8) {
      out[outPos++] = bitBuf & 0xff;
      bitBuf >>>= 8;
      bitCount -= 8;
      if (++subLen === 255) {
        out[subHeaderPos] = 255;
        subHeaderPos = outPos++;
        subLen = 0;
      }
    }
    if (nextCode === limit && codeSize < 12) {
      codeSize++;
      limit <<= 1;
    }
  }

  // @section lzw_flush_eoi | 输出结束码、剩余比特位与零长度终止子块
  bitBuf |= (eoiCode << bitCount);
  bitCount += codeSize;
  while (bitCount >= 8) {
    out[outPos++] = bitBuf & 0xff;
    bitBuf >>>= 8;
    bitCount -= 8;
    if (++subLen === 255) {
      out[subHeaderPos] = 255;
      subHeaderPos = outPos++;
      subLen = 0;
    }
  }
  if (bitCount > 0) {
    out[outPos++] = bitBuf & 0xff;
    if (++subLen === 255) {
      out[subHeaderPos] = 255;
      subHeaderPos = outPos++;
      subLen = 0;
    }
  }
  if (subLen > 0) {
    out[subHeaderPos] = subLen;
    out[outPos++] = 0x00;
  } else {
    out[subHeaderPos] = 0x00;
  }

  return outPos;
}

// @section encode_gif_rgba_frames | 将多帧 RGBA 像素直接编码至连续 GIF89a 动图字节流
export function encodeGifRgbaFrames(
  framesRgba,
  width,
  height,
  {
    fps = 24,
    loop = 0,
    scale = 1,
    alphaThreshold = 16,
    transparentBg = true,
    bgRgb = null
  } = {}
) {
  if (!Array.isArray(framesRgba) || framesRgba.length === 0) {
    throw new RangeError("framesRgba must be a non-empty array");
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`Invalid GIF dimensions: ${width}x${height}`);
  }
  const s = validateScale(scale);
  const outW = width * s;
  const outH = height * s;
  if (outW > 65535 || outH > 65535) {
    throw new RangeError(`Scaled GIF dimensions exceed 65535: ${outW}x${outH}`);
  }
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 24;
  const safeThreshold = clampByte(alphaThreshold);
  const bg = normalizeBgRgb(bgRgb);
  const useTransparent = Boolean(transparentBg && !bg);
  const frameBytes = width * height * 4;
  for (let f = 0; f < framesRgba.length; f++) {
    validateRgbaView(framesRgba[f], frameBytes, `framesRgba[${f}]`);
  }

  // @section gif_header_and_gct | 构建全局调色板、逻辑屏幕描述符与循环扩展块
  const palette = buildGlobalPalette(framesRgba, frameBytes, safeThreshold, useTransparent, bg);
  const headerMax = 6 + 7 + palette.gct.length + 19 + 64;
  let out = ensureGifOutCapacity(headerMax, 0);
  let pos = 0;

  out.set(GIF89A_HEADER, pos);
  pos += 6;

  out[pos++] = outW & 0xff;
  out[pos++] = (outW >>> 8) & 0xff;
  out[pos++] = outH & 0xff;
  out[pos++] = (outH >>> 8) & 0xff;
  out[pos++] = 0x80 | 0x70 | (palette.gctSizeField & 0x07);
  out[pos++] = 0;
  out[pos++] = 0;

  out.set(palette.gct, pos);
  pos += palette.gct.length;

  const effectiveLoop = loop === true ? 0 : loop;
  if (effectiveLoop !== false && effectiveLoop !== null && Number.isInteger(effectiveLoop) && effectiveLoop >= 0) {
    const loopCount = Math.min(65535, effectiveLoop);
    out[pos++] = 0x21;
    out[pos++] = 0xff;
    out[pos++] = 0x0b;
    out.set(NETSCAPE_APP_ID, pos);
    pos += 11;
    out[pos++] = 0x03;
    out[pos++] = 0x01;
    out[pos++] = loopCount & 0xff;
    out[pos++] = (loopCount >>> 8) & 0xff;
    out[pos++] = 0x00;
  }

  // @section gif_frame_blocks | 逐帧原地写入图形控制扩展、图像描述符与 LZW 数据
  const delayCs = Math.max(2, Math.min(65535, Math.round(100 / safeFps)));
  const gcePacked = 0x08 | (useTransparent ? 0x01 : 0x00);

  for (let f = 0; f < framesRgba.length; f++) {
    out = ensureGifOutCapacity(pos + 24, pos);
    out[pos++] = 0x21;
    out[pos++] = 0xf9;
    out[pos++] = 0x04;
    out[pos++] = gcePacked;
    out[pos++] = delayCs & 0xff;
    out[pos++] = (delayCs >>> 8) & 0xff;
    out[pos++] = 0;
    out[pos++] = 0x00;

    out[pos++] = 0x2c;
    out[pos++] = 0;
    out[pos++] = 0;
    out[pos++] = 0;
    out[pos++] = 0;
    out[pos++] = outW & 0xff;
    out[pos++] = (outW >>> 8) & 0xff;
    out[pos++] = outH & 0xff;
    out[pos++] = (outH >>> 8) & 0xff;
    out[pos++] = 0x00;

    const indices = mapFrameToIndices(
      framesRgba[f],
      width,
      height,
      s,
      palette,
      safeThreshold,
      useTransparent,
      bg
    );
    pos = encodeLzwInto(indices, palette.minCodeSize, pos, IS_LITTLE_ENDIAN ? _idxScratchU32 : null);
  }

  out = ensureGifOutCapacity(pos + 1, pos);
  out[pos++] = 0x3b;
  return out.slice(0, pos);
}
