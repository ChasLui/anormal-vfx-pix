/**
 * Shared Node.js zero-dependency PNG RGBA & 16-bit PCM WAV encoders.
 */
import zlib from "node:zlib";
import { clamp } from "../core/math.js";

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    table[i] = c >>> 0;
  }
  return table;
})();

// @section crc32 | 计算 PNG 数据块 CRC32 校验值
function crc32(buf) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// @section png_chunk | 封装单个带长度与校验和的 PNG 数据块
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

// @section encode_png_rgba | 将 RGBA 像素缓冲无损编码为 32 位 PNG
export function encodePngRgba(w, h, rgba) {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new RangeError(`Invalid PNG dimensions: ${w}x${h}`);
  }
  const expected = w * h * 4;
  if (!rgba || typeof rgba.length !== "number" || rgba.length < expected) {
    throw new RangeError(`Invalid RGBA buffer length: expected at least ${expected}`);
  }
  const src = ArrayBuffer.isView(rgba)
    ? new Uint8Array(rgba.buffer, rgba.byteOffset, expected)
    : Uint8Array.from(rgba.slice(0, expected));
  const stride = w * 4;
  const raw = Buffer.alloc(h * (1 + stride));
  for (let y = 0; y < h; y++) {
    const dstOff = y * (1 + stride);
    raw[dstOff] = 0;
    raw.set(src.subarray(y * stride, (y + 1) * stride), dstOff + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

// @section encode_wav_pcm16 | 将双声道浮点音频编码为 16 位立体声 WAV
export function encodeWavPcm16(L, R, sr = 44100) {
  if (!L || !R || typeof L.length !== "number" || typeof R.length !== "number") {
    throw new TypeError("L and R audio buffers must be array-like");
  }
  const sampleRate = Number.isInteger(sr) && sr > 0 ? sr : 44100;
  const n = Math.min(L.length, R.length);
  const bytes = n * 4;
  const buf = Buffer.alloc(44 + bytes);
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
  for (let i = 0, o = 44; i < n; i++, o += 4) {
    const rawL = L[i];
    const rawR = R[i];
    const sl = Number.isFinite(rawL) ? clamp(rawL, -1, 1) : 0;
    const sr0 = Number.isFinite(rawR) ? clamp(rawR, -1, 1) : 0;
    buf.writeInt16LE(Math.round(sl < 0 ? sl * 32768 : sl * 32767), o);
    buf.writeInt16LE(Math.round(sr0 < 0 ? sr0 * 32768 : sr0 * 32767), o + 2);
  }
  return buf;
}
