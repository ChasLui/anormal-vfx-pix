/**
 * Zero-dependency browser-safe pure ESM APNG & single-frame PNG RGBA encoder.
 * - Uses WASM SIMD128 `wasm_encode_rgba_idat` + `wasmCrc32Bytes` when available
 * - Immediately slices WASM linear memory outputs into independent Uint8Arrays
 * - Pure JS stored-DEFLATE + IEEE 802.3 CRC32 fallback for VFX_NO_WASM=1 / no-WASM envs
 */
import { getWasmNoisePng, ensureWasmCapacity, align16, wasmCrc32Bytes } from "../core/wasm-noise.js";

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const IEND_CHUNK = new Uint8Array([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);
const MOD_ADLER = 65521;

let _crc32Table = null;

// @section js_crc32 | 纯脚本查表计算标准 PNG 数据块 CRC32 校验和
function jsCrc32(bytes) {
  if (!_crc32Table) {
    _crc32Table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      _crc32Table[i] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  const tbl = _crc32Table;
  for (let i = 0; i < bytes.length; i++) {
    c = tbl[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// @section crc32_bytes | 优先加速核并在不可用时回退纯脚本 CRC32
function crc32Bytes(bytes) {
  const wCrc = wasmCrc32Bytes(bytes);
  if (wCrc >= 0) return wCrc >>> 0;
  return jsCrc32(bytes);
}

// @section write_u32_be | 向字节数组指定偏移写入大端无符号 32 位整数
function writeU32BE(buf, off, val) {
  buf[off] = (val >>> 24) & 0xff;
  buf[off + 1] = (val >>> 16) & 0xff;
  buf[off + 2] = (val >>> 8) & 0xff;
  buf[off + 3] = val & 0xff;
}

// @section write_u16_be | 向字节数组指定偏移写入大端无符号 16 位整数
function writeU16BE(buf, off, val) {
  buf[off] = (val >>> 8) & 0xff;
  buf[off + 1] = val & 0xff;
}

// @section adler32_bytes | 计算未压缩扫描行数据的 zlib Adler-32 校验和
function adler32Bytes(raw) {
  let s1 = 1;
  let s2 = 0;
  let i = 0;
  const n = raw.length;
  while (i < n) {
    const end = Math.min(n, i + 5552);
    for (; i < end; i++) {
      s1 += raw[i];
      s2 += s1;
    }
    s1 %= MOD_ADLER;
    s2 %= MOD_ADLER;
  }
  return (((s2 & 0xffff) << 16) | (s1 & 0xffff)) >>> 0;
}

// @section deflate_stored_js | 纯脚本无压缩 stored DEFLATE 封装为合法 zlib 流
function deflateStoredJs(raw) {
  const len = raw.length;
  const numBlocks = Math.max(1, Math.ceil(len / 65535));
  const out = new Uint8Array(2 + numBlocks * 5 + len + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let pos = 2;
  let srcOff = 0;
  let remaining = len;

  for (let b = 0; b < numBlocks; b++) {
    const blockLen = Math.min(65535, remaining);
    const isFinal = b === numBlocks - 1 ? 1 : 0;
    const nlen = (~blockLen) & 0xffff;
    out[pos++] = isFinal;
    out[pos++] = blockLen & 0xff;
    out[pos++] = (blockLen >>> 8) & 0xff;
    out[pos++] = nlen & 0xff;
    out[pos++] = (nlen >>> 8) & 0xff;
    if (blockLen > 0) {
      out.set(raw.subarray(srcOff, srcOff + blockLen), pos);
      pos += blockLen;
      srcOff += blockLen;
      remaining -= blockLen;
    }
  }
  writeU32BE(out, pos, adler32Bytes(raw));
  return out;
}

// @section scale_rgba_nearest | 按整数倍数执行最近邻像素放大保持清晰边缘
function scaleRgbaNearest(rgba, width, height, scale) {
  const expected = width * height * 4;
  if (scale === 1) {
    return rgba instanceof Uint8Array && rgba.length === expected
      ? rgba
      : new Uint8Array(rgba.buffer, rgba.byteOffset, expected);
  }
  const outW = width * scale;
  const outH = height * scale;
  const outRowBytes = outW * 4;
  const out = new Uint8Array(outRowBytes * outH);
  const srcRowBytes = width * 4;

  for (let y = 0; y < height; y++) {
    const sRow = y * srcRowBytes;
    const dRow = y * scale * outRowBytes;
    for (let x = 0; x < width; x++) {
      const si = sRow + (x << 2);
      const r = rgba[si];
      const g = rgba[si + 1];
      const b = rgba[si + 2];
      const a = rgba[si + 3];
      let di = dRow + x * scale * 4;
      for (let kx = 0; kx < scale; kx++, di += 4) {
        out[di] = r;
        out[di + 1] = g;
        out[di + 2] = b;
        out[di + 3] = a;
      }
    }
    const firstRow = out.subarray(dRow, dRow + outRowBytes);
    for (let ky = 1; ky < scale; ky++) {
      out.set(firstRow, dRow + ky * outRowBytes);
    }
  }
  return out;
}

// @section encode_rgba_idat | 将单帧 RGBA 压缩为独立拷贝的 zlib 图像数据块
function encodeRgbaIdat(rgba, width, height) {
  const expected = width * height * 4;
  const stride = width * 4;
  const rowStride = 1 + stride;
  const rawLen = height * rowStride;
  const srcView = rgba.length === expected ? rgba : rgba.subarray(0, expected);

  // @section encode_idat_wasm | 优先调用内置 WASM 加速压缩并立即脱离共享内存拷贝
  const st = getWasmNoisePng();
  if (st) {
    const idatCap = Math.max(4096, Math.ceil(rawLen * 1.15) + 64);
    let off = st.heapBase;
    const inOff = off; off = align16(off + expected);
    const idatOff = off; off = align16(off + idatCap);
    const scratchOff = off; off = align16(off + rawLen + 64);
    if (ensureWasmCapacity(st, off - st.heapBase)) {
      st.u8.set(srcView, inOff);
      const idatLen = st.exports.wasm_encode_rgba_idat(inOff, width, height, idatOff, idatCap, scratchOff, 0);
      if (idatLen > 0) {
        // Critical: copy out of WASM linear memory before any subsequent WASM/CRC32 call
        return st.u8.slice(idatOff, idatOff + idatLen);
      }
    }
    const storedCap = rawLen + Math.max(1, Math.ceil(rawLen / 65535)) * 5 + 16;
    off = st.heapBase;
    const sInOff = off; off = align16(off + expected);
    const sIdatOff = off; off = align16(off + storedCap);
    const sScratchOff = off; off = align16(off + rawLen + 64);
    if (ensureWasmCapacity(st, off - st.heapBase)) {
      st.u8.set(srcView, sInOff);
      const storedLen = st.exports.wasm_encode_rgba_idat(sInOff, width, height, sIdatOff, storedCap, sScratchOff, 1);
      if (storedLen > 0) {
        return st.u8.slice(sIdatOff, sIdatOff + storedLen);
      }
    }
  }

  // @section encode_idat_js | 纯脚本拼接滤波扫描行并执行 stored DEFLATE 回退
  const raw = new Uint8Array(rawLen);
  for (let y = 0, sOff = 0, dOff = 0; y < height; y++, sOff += stride, dOff += rowStride) {
    raw[dOff] = 0;
    raw.set(srcView.subarray(sOff, sOff + stride), dOff + 1);
  }
  return deflateStoredJs(raw);
}

// @section make_png_chunk | 构造含大端长度、类型标识与 CRC32 的标准 PNG 块
function makePngChunk(typeStr, dataBytes) {
  const dataLen = dataBytes.length;
  const chunk = new Uint8Array(12 + dataLen);
  writeU32BE(chunk, 0, dataLen);
  chunk[4] = typeStr.charCodeAt(0) & 0xff;
  chunk[5] = typeStr.charCodeAt(1) & 0xff;
  chunk[6] = typeStr.charCodeAt(2) & 0xff;
  chunk[7] = typeStr.charCodeAt(3) & 0xff;
  if (dataLen > 0) chunk.set(dataBytes, 8);
  writeU32BE(chunk, 8 + dataLen, crc32Bytes(chunk.subarray(4, 8 + dataLen)));
  return chunk;
}

// @section make_ihdr_data | 构造 32 位真彩 RGBA 图像头数据载荷
function makeIhdrData(width, height) {
  const data = new Uint8Array(13);
  writeU32BE(data, 0, width);
  writeU32BE(data, 4, height);
  data[8] = 8; // bit depth 8
  data[9] = 6; // color type 6 (RGBA)
  data[10] = 0;
  data[11] = 0;
  data[12] = 0;
  return data;
}

// @section compute_delay_fraction | 将帧率化简为 APNG 合法的 16 位分子分母分数
function computeDelayFraction(fps) {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 24;
  let num = 1000;
  let den = Math.max(1, Math.round(safeFps * 1000));
  let a = num;
  let b = den;
  while (b !== 0) {
    const t = a % b;
    a = b;
    b = t;
  }
  num = Math.floor(num / a);
  den = Math.floor(den / a);
  if (den > 65535) {
    const scale = 65535 / den;
    den = 65535;
    num = Math.max(1, Math.min(65535, Math.round(num * scale)));
  } else if (num > 65535) {
    const scale = 65535 / num;
    num = 65535;
    den = Math.max(1, Math.min(65535, Math.round(den * scale)));
  }
  return { delayNum: num, delayDen: den };
}

// @section make_fctl_data | 构造单帧 APNG 帧控制块载荷数据
function makeFctlData(seq, width, height, delayNum, delayDen) {
  const data = new Uint8Array(26);
  writeU32BE(data, 0, seq);
  writeU32BE(data, 4, width);
  writeU32BE(data, 8, height);
  writeU32BE(data, 12, 0); // x_offset
  writeU32BE(data, 16, 0); // y_offset
  writeU16BE(data, 20, delayNum);
  writeU16BE(data, 22, delayDen);
  data[24] = 1; // APNG_DISPOSE_OP_BACKGROUND
  data[25] = 0; // APNG_BLEND_OP_SOURCE
  return data;
}

// @section concat_chunks | 拼接签名与全部 PNG 数据块为单一字节流
function concatChunks(chunks) {
  let total = 0;
  for (let i = 0; i < chunks.length; i++) total += chunks[i].length;
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], off);
    off += chunks[i].length;
  }
  return out;
}

// @section validate_scale_and_dims | 校验图像宽高与最近邻整数放大参数
function validateScaleAndDims(width, height, scale) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`Invalid PNG dimensions: ${width}x${height}`);
  }
  if (!Number.isInteger(scale) || scale < 1 || scale > 4) {
    throw new RangeError(`scale must be an integer in 1..4, got ${scale}`);
  }
  const outW = width * scale;
  const outH = height * scale;
  if (!Number.isSafeInteger(outW * outH * 4)) {
    throw new RangeError(`Scaled PNG dimensions overflow safe range: ${outW}x${outH}`);
  }
  return { outW, outH };
}

// @section validate_rgba_frame | 校验 RGBA 帧缓冲区类型与最小长度
function validateRgbaFrame(rgba, expectedBytes, label) {
  if (
    !ArrayBuffer.isView(rgba) ||
    !(rgba instanceof Uint8Array || rgba instanceof Uint8ClampedArray)
  ) {
    throw new TypeError(`${label} must be a Uint8Array or Uint8ClampedArray`);
  }
  if (rgba.length < expectedBytes) {
    throw new RangeError(`${label} length too small: expected at least ${expectedBytes}, got ${rgba.length}`);
  }
}

// @section encode_png_rgba | 纯浏览器安全单帧 RGBA 无损 PNG 编码器
export function encodePngRgba(rgba, width, height, { scale = 1 } = {}) {
  const { outW, outH } = validateScaleAndDims(width, height, scale);
  validateRgbaFrame(rgba, width * height * 4, "rgba");
  const scaled = scaleRgbaNearest(rgba, width, height, scale);
  const idat = encodeRgbaIdat(scaled, outW, outH);
  return concatChunks([
    PNG_SIG,
    makePngChunk("IHDR", makeIhdrData(outW, outH)),
    makePngChunk("IDAT", idat),
    IEND_CHUNK
  ]);
}

// @section encode_apng_rgba_frames | 将多帧 RGBA 序列编码为全透明通道 APNG 动图
export function encodeApngRgbaFrames(
  framesRgba,
  width,
  height,
  { fps = 24, loop = 0, scale = 1 } = {}
) {
  if (!Array.isArray(framesRgba) || framesRgba.length === 0) {
    throw new RangeError("framesRgba must be a non-empty array");
  }
  const { outW, outH } = validateScaleAndDims(width, height, scale);
  const frameBytes = width * height * 4;
  for (let f = 0; f < framesRgba.length; f++) {
    validateRgbaFrame(framesRgba[f], frameBytes, `framesRgba[${f}]`);
  }
  const numPlays = loop === false
    ? 1
    : (Number.isInteger(loop) && loop >= 0 ? (loop >>> 0) : 0);
  const { delayNum, delayDen } = computeDelayFraction(fps);

  // @section apng_assemble_chunks | 按规范依次写入头块、动画控制块与连续序列帧块
  const chunks = [];
  chunks.push(PNG_SIG);
  chunks.push(makePngChunk("IHDR", makeIhdrData(outW, outH)));

  const actlData = new Uint8Array(8);
  writeU32BE(actlData, 0, framesRgba.length);
  writeU32BE(actlData, 4, numPlays);
  chunks.push(makePngChunk("acTL", actlData));

  let seq = 0;
  for (let f = 0; f < framesRgba.length; f++) {
    const scaled = scaleRgbaNearest(framesRgba[f], width, height, scale);
    const compressed = encodeRgbaIdat(scaled, outW, outH);

    chunks.push(makePngChunk("fcTL", makeFctlData(seq++, outW, outH, delayNum, delayDen)));
    if (f === 0) {
      chunks.push(makePngChunk("IDAT", compressed));
    } else {
      const fdatData = new Uint8Array(4 + compressed.length);
      writeU32BE(fdatData, 0, seq++);
      fdatData.set(compressed, 4);
      chunks.push(makePngChunk("fdAT", fdatData));
    }
  }

  chunks.push(IEND_CHUNK);
  return concatChunks(chunks);
}
