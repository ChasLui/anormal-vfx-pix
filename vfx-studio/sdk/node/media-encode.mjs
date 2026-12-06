/**
 * Shared Node.js zero-dependency PNG RGBA & 16-bit PCM WAV encoders.
 */
import zlib from "node:zlib";
import { getWasmNoisePng, ensureWasmCapacity, align16, wasmCrc32Bytes } from "../core/wasm-noise.js";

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

// @section crc32 | 计算数据块校验值并优先硬件加速
function crc32(buf) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf) >>> 0;
  const wCrc = wasmCrc32Bytes(buf);
  if (wCrc >= 0) return wCrc;
  if (!CRC32_TABLE) {
    CRC32_TABLE = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
      CRC32_TABLE[i] = c >>> 0;
    }
  }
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
  // Copy idat out first so WASM linear-memory views cannot be clobbered by wasmCrc32Bytes()
  idat.copy(out, 41);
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

  // IDAT chunk at offset 33 (payload already copied at 41)
  out.writeUInt32BE(idatLen, 33);
  out[37] = 73; out[38] = 68; out[39] = 65; out[40] = 84; // "IDAT"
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

  // @section encode_png_rgba_wasm | 优先使用加速内核编码真彩图像
  const isStoredOnly = Boolean(opts && typeof opts === "object" && opts.level === 0 && Object.keys(opts).length === 1);
  const canUseWasm = !opts || isStoredOnly;
  if (canUseWasm) {
    const st = getWasmNoisePng();
    if (st) {
      const idatCap = isStoredOnly
        ? (rawLen + Math.ceil(rawLen / 65535) * 5 + 16)
        : Math.max(4096, Math.ceil(rawLen * 1.15) + 64);
      let off = st.heapBase;
      const inOff = off; off = align16(off + expected);
      const idatOff = off; off = align16(off + idatCap);
      const scratchOff = off; off = align16(off + rawLen + 64);
      if (ensureWasmCapacity(st, off - st.heapBase)) {
        st.u8.set(src, inOff);
        const idatLen = st.exports.wasm_encode_rgba_idat(inOff, w, h, idatOff, idatCap, scratchOff, isStoredOnly ? 1 : 0);
        if (idatLen > 0) {
          return assembleRgbaPng(w, h, Buffer.from(st.buf, idatOff, idatLen));
        }
      }
    }
  }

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

// @section composite_frame_rgba | 快速合成单帧前后景透明像素
function compositeFrameRgba(dst, front, back, frameBytes) {
  if (IS_LE && frameBytes >= 1024) {
    const st = getWasmNoisePng();
    if (st) {
      let off = st.heapBase;
      const dOff = off; off = align16(off + frameBytes);
      const fOff = off; off = align16(off + frameBytes);
      const bOff = off; off = align16(off + frameBytes);
      if (ensureWasmCapacity(st, off - st.heapBase)) {
        st.u8.set(front.length === frameBytes ? front : front.subarray(0, frameBytes), fOff);
        st.u8.set(back.length === frameBytes ? back : back.subarray(0, frameBytes), bOff);
        st.exports.wasm_composite_frame_rgba(dOff, fOff, bOff, frameBytes >>> 2);
        dst.set(st.u8.subarray(dOff, dOff + frameBytes), 0);
        return;
      }
    }
  }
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

// @section encode_png_rgba_composite_sheet | 融合前后景合成并编码横向序列 PNG
export function encodePngRgbaCompositeSheet(frames, W, H, opts = null) {
  if (!Array.isArray(frames)) {
    throw new TypeError("frames must be a non-empty array");
  }
  if (frames.length === 0) {
    throw new RangeError("frames must not be empty");
  }
  if (!Number.isInteger(W) || !Number.isInteger(H) || W <= 0 || H <= 0) {
    throw new RangeError(`Invalid PNG sheet dimensions: ${W}x${H}`);
  }
  const N = frames.length;
  const totalW = W * N;
  const frameRowBytes = W * 4;
  const frameBytes = frameRowBytes * H;
  if (!Number.isSafeInteger(totalW) || !Number.isSafeInteger(frameBytes) || !Number.isSafeInteger(totalW * H * 4)) {
    throw new RangeError(`PNG sheet dimensions overflow safe integer range: ${W}x${H}x${N}`);
  }
  for (let f = 0; f < N; f++) {
    const fr = frames[f];
    if (!fr || typeof fr !== "object") {
      throw new TypeError(`Invalid frame object at index ${f}`);
    }
    const { front, back } = fr;
    if (
      !ArrayBuffer.isView(front) || !ArrayBuffer.isView(back) ||
      !(front instanceof Uint8Array || front instanceof Uint8ClampedArray) ||
      !(back instanceof Uint8Array || back instanceof Uint8ClampedArray)
    ) {
      throw new TypeError(`Frame ${f} front and back must be Uint8Array or Uint8ClampedArray views`);
    }
    if (front.byteLength < frameBytes || back.byteLength < frameBytes) {
      throw new RangeError(`Frame ${f} buffer length too small: expected at least ${frameBytes}`);
    }
  }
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

  // @section composite_sheet_wasm_deflate | 默认选项走加速内核压缩序列图
  if (!opts) {
    const st = getWasmNoisePng();
    if (st) {
      const idatCap = Math.max(4096, Math.ceil(rawLen * 1.15) + 64);
      let off = st.heapBase;
      const rawOff = off; off = align16(off + rawLen);
      const idatOff = off; off = align16(off + idatCap);
      if (ensureWasmCapacity(st, off - st.heapBase)) {
        st.u8.set(raw, rawOff);
        const idatLen = st.exports.wasm_deflate_fast(rawOff, rawLen, idatOff, idatCap, rowStride, 4);
        if (idatLen > 0) {
          return assembleRgbaPng(totalW, H, Buffer.from(st.buf, idatOff, idatLen));
        }
      }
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
  const buf = Buffer.allocUnsafeSlow(44 + bytes);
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

  // @section encode_wav_pcm16_wasm | 立体声浮点数组走加速量化交错
  if (IS_LE && n >= 256 && L instanceof Float32Array && R instanceof Float32Array) {
    const st = getWasmNoisePng();
    if (st) {
      let off = st.heapBase;
      const lOff = off; off = align16(off + bytes);
      const rOff = off; off = align16(off + bytes);
      const oOff = off; off = align16(off + bytes);
      if (ensureWasmCapacity(st, off - st.heapBase)) {
        st.f32.set(L.length === n ? L : L.subarray(0, n), lOff >>> 2);
        st.f32.set(R.length === n ? R : R.subarray(0, n), rOff >>> 2);
        st.exports.wasm_encode_wav_pcm16(lOff, rOff, n, oOff, 1);
        buf.set(st.u8.subarray(oOff, oOff + bytes), 44);
        return buf;
      }
    }
  }

  if (IS_LE) {
    const pcm = new Int16Array(buf.buffer, buf.byteOffset + 44, n * 2);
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
