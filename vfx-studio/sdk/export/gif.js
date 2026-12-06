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

// @section compose_render_frames_rgba | 将渲染结果前后景合成为标准 RGBA 帧序列
export function composeRenderFramesRgba(render, { bgRgb = null } = {}) {
  if (!render || !Array.isArray(render.frames)) {
    throw new TypeError("render must be an object with a frames array");
  }
  const bg = normalizeBgRgb(bgRgb);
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
          dst[i] = bg[0];
          dst[i + 1] = bg[1];
          dst[i + 2] = bg[2];
          dst[i + 3] = 255;
        } else {
          const a = aByte / 255;
          const inv = 1 - a;
          dst[i] = Math.round(r * a + bg[0] * inv);
          dst[i + 1] = Math.round(g * a + bg[1] * inv);
          dst[i + 2] = Math.round(b * a + bg[2] * inv);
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
  const binCount = 32768;
  const counts = new Uint32Array(binCount);
  const sumR = new Float64Array(binCount);
  const sumG = new Float64Array(binCount);
  const sumB = new Float64Array(binCount);

  // @section quantize_histogram | 统计全帧所有不透明像素的 5-5-5 色彩直方图
  for (let f = 0; f < framesRgba.length; f++) {
    const rgba = framesRgba[f];
    for (let i = 0; i < frameBytes; i += 4) {
      const rgb = resolvePixelRgb(rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3], alphaThreshold, useTransparent, bg);
      if (rgb < 0) continue;
      const r = (rgb >>> 16) & 255;
      const g = (rgb >>> 8) & 255;
      const b = rgb & 255;
      const bin = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      counts[bin]++;
      sumR[bin] += r;
      sumG[bin] += g;
      sumB[bin] += b;
    }
  }

  const entries = [];
  for (let bin = 0; bin < binCount; bin++) {
    const c = counts[bin];
    if (c === 0) continue;
    entries.push({
      bin,
      count: c,
      r: Math.round(sumR[bin] / c),
      g: Math.round(sumG[bin] / c),
      b: Math.round(sumB[bin] / c),
      sumR: sumR[bin],
      sumG: sumG[bin],
      sumB: sumB[bin]
    });
  }

  const slotOffset = useTransparent ? 1 : 0;
  const binToIndex = new Uint8Array(binCount);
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
  const exactMap = new Map();
  let overflow = false;

  // @section exact_color_scan | 扫描全帧唯一不透明颜色判断是否可无损入表
  for (let f = 0; f < framesRgba.length && !overflow; f++) {
    const rgba = framesRgba[f];
    for (let i = 0; i < frameBytes; i += 4) {
      const rgb = resolvePixelRgb(rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3], alphaThreshold, useTransparent, bg);
      if (rgb < 0) continue;
      if (!exactMap.has(rgb)) {
        if (exactMap.size >= maxOpaque) {
          overflow = true;
          break;
        }
        exactMap.set(rgb, (useTransparent ? 1 : 0) + exactMap.size);
      }
    }
  }

  let paletteRgb;
  let binToIndex = null;
  let rgbToIndex = null;

  if (!overflow) {
    const sortedKeys = [...exactMap.keys()].sort((a, b) => a - b);
    rgbToIndex = new Map();
    paletteRgb = new Array(sortedKeys.length);
    const slotOffset = useTransparent ? 1 : 0;
    for (let i = 0; i < sortedKeys.length; i++) {
      const rgb = sortedKeys[i];
      rgbToIndex.set(rgb, slotOffset + i);
      paletteRgb[i] = [(rgb >>> 16) & 255, (rgb >>> 8) & 255, rgb & 255];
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
    rgbToIndex,
    binToIndex,
    quantized: overflow
  };
}

// @section map_frame_to_indices | 将单帧 RGBA 像素映射并按倍数放大为调色板索引
function mapFrameToIndices(rgba, width, height, scale, palette, alphaThreshold, useTransparent, bg) {
  const outW = width * scale;
  const outH = height * scale;
  const out = new Uint8Array(outW * outH);
  const { rgbToIndex, binToIndex } = palette;

  for (let y = 0; y < height; y++) {
    const srcRowOff = y * width * 4;
    const dstRowBase = y * scale * outW;
    for (let x = 0; x < width; x++) {
      const si = srcRowOff + (x << 2);
      const rgb = resolvePixelRgb(rgba[si], rgba[si + 1], rgba[si + 2], rgba[si + 3], alphaThreshold, useTransparent, bg);
      let idx = 0;
      if (rgb >= 0) {
        if (rgbToIndex) {
          idx = rgbToIndex.get(rgb) ?? 0;
        } else {
          const bin = (((rgb >>> 16) & 255) >> 3) << 10 | (((rgb >>> 8) & 255) >> 3) << 5 | ((rgb & 255) >> 3);
          idx = binToIndex[bin];
        }
      }
      if (scale === 1) {
        out[dstRowBase + x] = idx;
      } else {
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

// @section encode_lzw_blocks | 执行符合 GIF89a 规范的变长 LZW 压缩与子块封装
function encodeLzwBlocks(indices, minCodeSize) {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  const HT_SIZE = 8192;
  const HT_MASK = HT_SIZE - 1;
  const htKeys = new Int32Array(HT_SIZE);
  const htVals = new Int16Array(HT_SIZE);
  htKeys.fill(-1);

  const chunks = [];
  const subBlock = new Uint8Array(256);
  let subLen = 0;
  let bitBuf = 0;
  let bitCount = 0;

  // @section lzw_bit_emit | 将指定位宽的编码按小端位序写入 255 字节子块
  const pushByte = byte => {
    subBlock[++subLen] = byte;
    if (subLen === 255) {
      subBlock[0] = 255;
      chunks.push(subBlock.slice(0, 256));
      subLen = 0;
    }
  };

  const emitCode = (code, size) => {
    bitBuf |= (code << bitCount);
    bitCount += size;
    while (bitCount >= 8) {
      pushByte(bitBuf & 0xff);
      bitBuf >>>= 8;
      bitCount -= 8;
    }
  };

  let codeSize = minCodeSize + 1;
  let limit = 1 << codeSize;
  let nextCode = eoiCode + 1;

  emitCode(clearCode, codeSize);

  // @section lzw_dict_compress | 遍历像素索引维护哈希字典并处理 12 位溢出重置
  if (indices.length > 0) {
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i];
      const key = (prefix << 8) | k;
      let slot = ((key * 2654435761) >>> 19) & HT_MASK;
      let found = -1;
      while (true) {
        const hk = htKeys[slot];
        if (hk === -1) break;
        if (hk === key) {
          found = htVals[slot];
          break;
        }
        slot = (slot + 1) & HT_MASK;
      }
      if (found >= 0) {
        prefix = found;
        continue;
      }

      emitCode(prefix, codeSize);
      if (nextCode === limit && codeSize < 12) {
        codeSize++;
        limit <<= 1;
      }

      if (nextCode < 4096) {
        htKeys[slot] = key;
        htVals[slot] = nextCode++;
      } else {
        emitCode(clearCode, codeSize);
        htKeys.fill(-1);
        codeSize = minCodeSize + 1;
        limit = 1 << codeSize;
        nextCode = eoiCode + 1;
      }
      prefix = k;
    }

    emitCode(prefix, codeSize);
    if (nextCode === limit && codeSize < 12) {
      codeSize++;
      limit <<= 1;
    }
  }

  emitCode(eoiCode, codeSize);
  if (bitCount > 0) {
    pushByte(bitBuf & 0xff);
  }
  if (subLen > 0) {
    subBlock[0] = subLen;
    chunks.push(subBlock.slice(0, subLen + 1));
  }
  chunks.push(new Uint8Array([0x00]));

  let totalLen = 1;
  for (let i = 0; i < chunks.length; i++) totalLen += chunks[i].length;
  const out = new Uint8Array(totalLen);
  out[0] = minCodeSize;
  let off = 1;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], off);
    off += chunks[i].length;
  }
  return out;
}

// @section concat_uint8 | 拼接多个字节块生成最终连续二进制数组
function concatUint8(parts) {
  let total = 0;
  for (let i = 0; i < parts.length; i++) total += parts[i].length;
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], off);
    off += parts[i].length;
  }
  return out;
}

// @section encode_gif_rgba_frames | 将多帧 RGBA 像素编码为标准 GIF89a 动图字节流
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
  const parts = [];
  parts.push(GIF89A_HEADER);

  const lsd = new Uint8Array(7);
  lsd[0] = outW & 0xff;
  lsd[1] = (outW >>> 8) & 0xff;
  lsd[2] = outH & 0xff;
  lsd[3] = (outH >>> 8) & 0xff;
  lsd[4] = 0x80 | 0x70 | (palette.gctSizeField & 0x07);
  lsd[5] = 0;
  lsd[6] = 0;
  parts.push(lsd);
  parts.push(palette.gct);

  const effectiveLoop = loop === true ? 0 : loop;
  if (effectiveLoop !== false && effectiveLoop !== null && Number.isInteger(effectiveLoop) && effectiveLoop >= 0) {
    const loopCount = Math.min(65535, effectiveLoop);
    const netscape = new Uint8Array(19);
    netscape[0] = 0x21;
    netscape[1] = 0xff;
    netscape[2] = 0x0b;
    netscape.set(NETSCAPE_APP_ID, 3);
    netscape[14] = 0x03;
    netscape[15] = 0x01;
    netscape[16] = loopCount & 0xff;
    netscape[17] = (loopCount >>> 8) & 0xff;
    netscape[18] = 0x00;
    parts.push(netscape);
  }

  // @section gif_frame_blocks | 逐帧写入图形控制扩展、图像描述符与 LZW 数据
  const delayCs = Math.max(2, Math.min(65535, Math.round(100 / safeFps)));
  const gcePacked = 0x08 | (useTransparent ? 0x01 : 0x00);

  for (let f = 0; f < framesRgba.length; f++) {
    const gce = new Uint8Array(8);
    gce[0] = 0x21;
    gce[1] = 0xf9;
    gce[2] = 0x04;
    gce[3] = gcePacked;
    gce[4] = delayCs & 0xff;
    gce[5] = (delayCs >>> 8) & 0xff;
    gce[6] = 0;
    gce[7] = 0x00;
    parts.push(gce);

    const desc = new Uint8Array(10);
    desc[0] = 0x2c;
    desc[5] = outW & 0xff;
    desc[6] = (outW >>> 8) & 0xff;
    desc[7] = outH & 0xff;
    desc[8] = (outH >>> 8) & 0xff;
    desc[9] = 0x00;
    parts.push(desc);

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
    parts.push(encodeLzwBlocks(indices, palette.minCodeSize));
  }

  parts.push(new Uint8Array([0x3b]));
  return concatUint8(parts);
}
