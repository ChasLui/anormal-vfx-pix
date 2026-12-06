/**
 * Shared Node.js zero-dependency PNG RGBA & 16-bit PCM WAV encoders.
 */
import zlib from "node:zlib";

const IS_LE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const IEND_CHUNK = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);
const HAS_NATIVE_CRC32 = typeof zlib.crc32 === "function";

let CRC32_TABLE = null;
if (!HAS_NATIVE_CRC32) {
  CRC32_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    CRC32_TABLE[i] = c >>> 0;
  }
}

let _pngRaw = Buffer.alloc(0);
let _zeroBuf = Buffer.alloc(0);
let _compFrame = Buffer.alloc(0);

// @section crc32 | 计算 PNG 数据块 CRC32 校验值（优先原生加速）
function crc32(buf) {
  if (HAS_NATIVE_CRC32) return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  const tbl = CRC32_TABLE;
  for (let i = 0; i < buf.length; i++) {
    c = tbl[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// @section assemble_rgba_png | 单缓冲零拼接组装 32 位 RGBA 无损 PNG
function assembleRgbaPng(w, h, idat) {
  const idatLen = idat.length;
  const out = Buffer.allocUnsafe(57 + idatLen);
  PNG_SIG.copy(out, 0);

  // IHDR chunk at offset 8
  out.writeUInt32BE(13, 8);
  out[12] = 73; out[13] = 72; out[14] = 68; out[15] = 82; // "IHDR"
  out.writeUInt32BE(w, 16);
  out.writeUInt32BE(h, 20);
  out[24] = 8; // bit depth 8
  out[25] = 6; // color type 6 (RGBA)
  out[26] = 0; out[27] = 0; out[28] = 0;
  out.writeUInt32BE(crc32(out.subarray(12, 29)), 29);

  // IDAT chunk at offset 33
  out.writeUInt32BE(idatLen, 33);
  out[37] = 73; out[38] = 68; out[39] = 65; out[40] = 84; // "IDAT"
  idat.copy(out, 41);
  out.writeUInt32BE(crc32(out.subarray(37, 41 + idatLen)), 41 + idatLen);

  // IEND chunk
  IEND_CHUNK.copy(out, 45 + idatLen);
  return out;
}

// @section encode_png_rgba | 将 RGBA 像素缓冲无损编码为 32 位 PNG（零拷贝单缓冲组装）
export function encodePngRgba(w, h, rgba, opts = null) {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new RangeError(`Invalid PNG dimensions: ${w}x${h}`);
  }
  const expected = w * h * 4;
  if (!rgba || typeof rgba.length !== "number" || rgba.length < expected) {
    throw new RangeError(`Invalid RGBA buffer length: expected at least ${expected}`);
  }
  const src = ArrayBuffer.isView(rgba)
    ? Buffer.from(rgba.buffer, rgba.byteOffset, expected)
    : Buffer.from(rgba.slice(0, expected));
  const stride = w * 4;
  const rowStride = 1 + stride;
  const rawLen = h * rowStride;
  if (_pngRaw.length < rawLen) _pngRaw = Buffer.allocUnsafe(rawLen);
  const raw = _pngRaw.subarray(0, rawLen);
  for (let y = 0, sOff = 0, dOff = 0; y < h; y++, sOff += stride, dOff += rowStride) {
    raw[dOff] = 0;
    src.copy(raw, dOff + 1, sOff, sOff + stride);
  }
  const deflateOpts = opts && typeof opts === "object" ? opts : { level: 1 };
  const idat = zlib.deflateSync(raw, deflateOpts);
  return assembleRgbaPng(w, h, idat);
}

// @section composite_frame_rgba | 快速合成单帧前后景 RGBA（32 位透明像素跳过）
function compositeFrameRgba(dst, front, back, frameBytes) {
  if (IS_LE && (front.byteOffset & 3) === 0 && (back.byteOffset & 3) === 0 && (dst.byteOffset & 3) === 0) {
    const n = frameBytes >>> 2;
    const d32 = new Uint32Array(dst.buffer, dst.byteOffset, n);
    const f32 = new Uint32Array(front.buffer, front.byteOffset, n);
    const b32 = new Uint32Array(back.buffer, back.byteOffset, n);
    for (let p = 0; p < n; p++) {
      const fv = f32[p];
      const bv = b32[p];
      const faByte = fv >>> 24;
      const baByte = bv >>> 24;
      if ((faByte | baByte) === 0) {
        d32[p] = 0;
        continue;
      }
      if (faByte === 255 || baByte === 0) {
        d32[p] = fv;
        continue;
      }
      if (faByte === 0) {
        d32[p] = bv;
        continue;
      }
      const si = p << 2;
      const fa = faByte / 255;
      const ba = baByte / 255;
      const oneMinusFa = 1 - fa;
      const a = fa + ba * oneMinusFa;
      dst[si + 3] = Math.round(a * 255);
      dst[si] = Math.round((front[si] * fa + back[si] * ba * oneMinusFa) / a);
      dst[si + 1] = Math.round((front[si + 1] * fa + back[si + 1] * ba * oneMinusFa) / a);
      dst[si + 2] = Math.round((front[si + 2] * fa + back[si + 2] * ba * oneMinusFa) / a);
    }
    return;
  }
  for (let si = 0; si < frameBytes; si += 4) {
    const fa = front[si + 3] / 255;
    const ba = back[si + 3] / 255;
    const oneMinusFa = 1 - fa;
    const a = fa + ba * oneMinusFa;
    dst[si + 3] = Math.round(a * 255);
    if (a > 0) {
      dst[si] = Math.round((front[si] * fa + back[si] * ba * oneMinusFa) / a);
      dst[si + 1] = Math.round((front[si + 1] * fa + back[si + 1] * ba * oneMinusFa) / a);
      dst[si + 2] = Math.round((front[si + 2] * fa + back[si + 2] * ba * oneMinusFa) / a);
    } else {
      dst[si] = 0; dst[si + 1] = 0; dst[si + 2] = 0;
    }
  }
}

// @section encode_png_rgba_composite_sheet | 融合前后景合成与横向序列条带 32 位 RGBA PNG 编码
export function encodePngRgbaCompositeSheet(frames, W, H, opts = null) {
  const N = frames.length;
  const totalW = W * N;
  const frameRowBytes = W * 4;
  const frameBytes = frameRowBytes * H;
  const sheetStride = totalW * 4;
  const rowStride = 1 + sheetStride;
  const rawLen = H * rowStride;

  if (_pngRaw.length < rawLen) _pngRaw = Buffer.allocUnsafe(rawLen);
  const raw = _pngRaw.subarray(0, rawLen);
  for (let y = 0, dOff = 0; y < H; y++, dOff += rowStride) raw[dOff] = 0;

  if (_zeroBuf.length < frameBytes) _zeroBuf = Buffer.alloc(frameBytes);
  const zeroSlice = _zeroBuf.subarray(0, frameBytes);

  for (let f = 0; f < N; f++) {
    const fr = frames[f];
    const front = fr.front;
    const back = fr.back;
    const backBuf = Buffer.from(back.buffer, back.byteOffset, frameBytes);
    let srcBuf;
    if (backBuf.equals(zeroSlice)) {
      // UKL Dead-Work Elimination: empty back skips alpha blending, sanitizing dirty zero-alpha RGB if present
      let hasDirtyZeroAlpha = false;
      if (IS_LE && (front.byteOffset & 3) === 0) {
        const n = frameBytes >>> 2;
        const f32 = new Uint32Array(front.buffer, front.byteOffset, n);
        for (let p = 0; p < n; p++) {
          const fv = f32[p];
          if (fv !== 0 && (fv >>> 24) === 0) {
            hasDirtyZeroAlpha = true;
            break;
          }
        }
        if (!hasDirtyZeroAlpha) {
          srcBuf = Buffer.from(front.buffer, front.byteOffset, frameBytes);
        } else {
          if (_compFrame.length < frameBytes) _compFrame = Buffer.from(new ArrayBuffer(frameBytes));
          const comp = _compFrame.subarray(0, frameBytes);
          const d32 = new Uint32Array(comp.buffer, comp.byteOffset, n);
          for (let p = 0; p < n; p++) {
            const fv = f32[p];
            d32[p] = (fv >>> 24) === 0 ? 0 : fv;
          }
          srcBuf = comp;
        }
      } else {
        for (let si = 0; si < frameBytes; si += 4) {
          if (front[si + 3] === 0 && (front[si] | front[si + 1] | front[si + 2]) !== 0) {
            hasDirtyZeroAlpha = true;
            break;
          }
        }
        if (!hasDirtyZeroAlpha) {
          srcBuf = Buffer.from(front.buffer, front.byteOffset, frameBytes);
        } else {
          if (_compFrame.length < frameBytes) _compFrame = Buffer.from(new ArrayBuffer(frameBytes));
          const comp = _compFrame.subarray(0, frameBytes);
          for (let si = 0; si < frameBytes; si += 4) {
            if (front[si + 3] === 0) {
              comp[si] = 0; comp[si + 1] = 0; comp[si + 2] = 0; comp[si + 3] = 0;
            } else {
              comp[si] = front[si]; comp[si + 1] = front[si + 1]; comp[si + 2] = front[si + 2]; comp[si + 3] = front[si + 3];
            }
          }
          srcBuf = comp;
        }
      }
    } else {
      if (_compFrame.length < frameBytes) _compFrame = Buffer.from(new ArrayBuffer(frameBytes));
      const comp = _compFrame.subarray(0, frameBytes);
      compositeFrameRgba(comp, front, back, frameBytes);
      srcBuf = comp;
    }
    const xOff = 1 + f * frameRowBytes;
    for (let y = 0, sOff = 0, dOff = xOff; y < H; y++, sOff += frameRowBytes, dOff += rowStride) {
      srcBuf.copy(raw, dOff, sOff, sOff + frameRowBytes);
    }
  }

  const deflateOpts = opts && typeof opts === "object" ? opts : { level: 1 };
  const idat = zlib.deflateSync(raw, deflateOpts);
  return assembleRgbaPng(totalW, H, idat);
}

// @section encode_wav_pcm16 | 将双声道浮点音频编码为 16 位立体声 WAV（零拷贝直写）
export function encodeWavPcm16(L, R, sr = 44100) {
  if (!L || !R || typeof L.length !== "number" || typeof R.length !== "number") {
    throw new TypeError("L and R audio buffers must be array-like");
  }
  const sampleRate = Number.isInteger(sr) && sr > 0 ? sr : 44100;
  const n = Math.min(L.length, R.length);
  const bytes = n * 4;
  const ab = new ArrayBuffer(44 + bytes);
  const buf = Buffer.from(ab);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + bytes, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(bytes, 40);
  if (IS_LE) {
    const pcm = new Int16Array(ab, 44, n * 2);
    for (let i = 0, o = 0; i < n; i++, o += 2) {
      const rawL = L[i];
      const rawR = R[i];
      let sl = 0;
      if (Number.isFinite(rawL)) sl = rawL < -1 ? -1 : rawL > 1 ? 1 : rawL;
      let sr0 = 0;
      if (Number.isFinite(rawR)) sr0 = rawR < -1 ? -1 : rawR > 1 ? 1 : rawR;
      const vl = sl < 0 ? sl * 32768 : sl * 32767;
      const vr = sr0 < 0 ? sr0 * 32768 : sr0 * 32767;
      pcm[o] = ((vl + 32768.5) | 0) - 32768;
      pcm[o + 1] = ((vr + 32768.5) | 0) - 32768;
    }
  } else {
    for (let i = 0, o = 44; i < n; i++, o += 4) {
      const rawL = L[i];
      const rawR = R[i];
      let sl = 0;
      if (Number.isFinite(rawL)) sl = rawL < -1 ? -1 : rawL > 1 ? 1 : rawL;
      let sr0 = 0;
      if (Number.isFinite(rawR)) sr0 = rawR < -1 ? -1 : rawR > 1 ? 1 : rawR;
      buf.writeInt16LE(Math.round(sl < 0 ? sl * 32768 : sl * 32767), o);
      buf.writeInt16LE(Math.round(sr0 < 0 ? sr0 * 32768 : sr0 * 32767), o + 2);
    }
  }
  return buf;
}
