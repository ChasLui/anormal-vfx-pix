/**
 * Node-only render helpers shared by the CLI, agent API, and MCP server.
 * Zero external dependencies: lossless indexed/RGBA PNG via zlib, 16-bit WAV via Buffer.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRegistry, isBuiltinAssetRef } from "../assets/registry.js";
import { compileVfxFile, validateVfxFile, VFX_FILE_FORMAT } from "../core/vfx-file.js";
import { renderClip, renderClipFrames } from "../core/pipeline.js";
import { bakeClipAudio } from "../audio/clip-audio.js";
import { getWasmNoisePng, ensureWasmCapacity, align16, wasmCrc32Bytes } from "../core/wasm-noise.js";
import {
  composeRenderFramesRgba,
  encodeGifRgbaFrames,
  encodeApngRgbaFrames,
  packSpriteSheet,
  buildEngineExports
} from "../export/index.js";
import { validateSafeDir, writeFileAtomic } from "./fs-safe.mjs";

const VALID_ATLAS_FORMATS = new Set(["aseprite", "godot", "phaser", "unity", "css"]);
const ALL_ATLAS_FORMATS = ["aseprite", "godot", "phaser", "unity", "css"];

const IS_LE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const IEND_CHUNK = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);

// Fallback 256-entry CRC32 table for Node < 22.2 without native zlib.crc32
const HAS_NATIVE_CRC32 = typeof zlib.crc32 === "function";
let CRC32_TABLE = null;
if (!HAS_NATIVE_CRC32) {
  CRC32_TABLE = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    CRC32_TABLE[n] = c >>> 0;
  }
}

// Reusable 512-slot open-addressed palette hash table & scratch buffers for lossless indexed PNG
const _htKeys = new Uint32Array(512);
const _htVals = new Int16Array(512);
const _pal = new Uint32Array(256);
const _plteScratch = Buffer.allocUnsafe(256 * 3);
const _trnsScratch = Buffer.allocUnsafe(256);
const _emptyPngCache = new Map();
let _zeroBuf = Buffer.alloc(0);
let _pngRaw = Buffer.alloc(0);
let _pngRaw4 = Buffer.alloc(0);
let _pngIdx = Buffer.alloc(0);
let _rowDirty = new Uint8Array(0);
let _frameNonZero = new Uint8Array(0);
let _defaultRegistry = null;

// @section get_default_registry | 惰性获取只读内置资产默认注册表单例
function getDefaultRegistry() {
  if (!_defaultRegistry) _defaultRegistry = createRegistry();
  return _defaultRegistry;
}

// @section get_zero_slice | 获取指定长度的静态全零缓冲视图用于 SIMD 判空
function getZeroSlice(len) {
  if (_zeroBuf.length < len) _zeroBuf = Buffer.alloc(len);
  return _zeroBuf.subarray(0, len);
}

// @section crc32_buf | 计算数据块校验值并优先硬件加速
function crc32Buf(buf) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf) >>> 0;
  const wCrc = wasmCrc32Bytes(buf);
  if (wCrc >= 0) return wCrc;
  if (!CRC32_TABLE) {
    CRC32_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      CRC32_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  const tbl = CRC32_TABLE;
  for (let i = 0; i < buf.length; i++) c = tbl[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// @section encode_sheet_wasm | 融合索引放大与无损压缩编码
function encodeSheetWasm(frames, W, H, N, scaleK, frameNonZero) {
  const st = getWasmNoisePng();
  if (!st || !IS_LE) return null;

  let nzCount = 0;
  for (let f = 0; f < N; f++) {
    if (!frameNonZero || frameNonZero[f]) nzCount++;
  }
  if (nzCount === 0) return null;

  const frameBytes = W * H * 4;
  const baseW = W * N;
  const outW = baseW * scaleK;
  const outH = H * scaleK;

  // @section wasm_sheet_layout | 计算线性内存布局并按需安全扩容
  let idatCap;
  let scratchSize;
  if (scaleK === 1) {
    const rawRgbaLen = H * (1 + baseW * 4);
    const raw8Len = H * (baseW + 1);
    const raw4Len = H * (((baseW + 1) >> 1) + 1);
    idatCap = Math.max(4096, Math.ceil(rawRgbaLen * 1.15) + 64);
    scratchSize = Math.max(rawRgbaLen, align16(H) + align16(raw8Len) + raw4Len) + 256;
  } else {
    const strideRgba = 1 + outW * 4;
    const stride8 = outW + 1;
    idatCap = Math.max(8192, Math.ceil(outH * stride8 * 1.2) + 64);
    if (outW * 4 <= 32768) {
      idatCap = Math.max(idatCap, Math.ceil(H * strideRgba * 1.2) + 64);
    }
    scratchSize = Math.max(strideRgba, align16(H) + align16(H * baseW) + stride8) + 256;
  }

  let off = st.heapBase;
  const framesOff = off; off = align16(off + nzCount * frameBytes);
  const slotsOff = off; off = align16(off + nzCount * 4);
  const plteOff = off; off = align16(off + 768);
  const trnsOff = off; off = align16(off + 256);
  const metaOff = off; off = align16(off + 32);
  const idatOff = off; off = align16(off + idatCap);
  const scratchOff = off; off = align16(off + scratchSize);
  if (!ensureWasmCapacity(st, off - st.heapBase)) return null;

  // @section wasm_sheet_copy | 仅复制非空帧像素入共享内存
  const u8 = st.u8;
  const u32 = st.u32;
  const slotsIdx = slotsOff >>> 2;
  for (let f = 0, fi = 0; f < N; f++) {
    if (frameNonZero && !frameNonZero[f]) continue;
    const src = frames[f];
    const view = src.length === frameBytes ? src : src.subarray(0, frameBytes);
    u8.set(view, framesOff + fi * frameBytes);
    u32[slotsIdx + fi] = f;
    fi++;
  }

  // @section wasm_sheet_invoke | 执行加速内核并组装无损图像
  if (scaleK === 1) {
    st.exports.wasm_encode_sheet_1x(framesOff, slotsOff, nzCount, W, H, N, plteOff, trnsOff, idatOff, idatCap, scratchOff, metaOff);
  } else {
    st.exports.wasm_encode_sheet_scaled(framesOff, slotsOff, nzCount, W, H, N, scaleK, plteOff, trnsOff, idatOff, idatCap, scratchOff, metaOff);
  }

  const m = metaOff >>> 2;
  const mode = u32[m];
  const palCount = u32[m + 1];
  const trnsLen = u32[m + 2];
  const idatLen = u32[m + 3];
  if (mode === 0 || idatLen === 0) return null;

  const idatView = Buffer.from(st.buf, idatOff, idatLen);
  if (mode === 4 || mode === 8) {
    const plteLen = palCount * 3;
    _plteScratch.set(u8.subarray(plteOff, plteOff + plteLen), 0);
    if (trnsLen > 0) _trnsScratch.set(u8.subarray(trnsOff, trnsOff + trnsLen), 0);
    return assembleIndexedPng(outW, outH, mode, plteLen, trnsLen, idatView);
  }
  if (mode === 32) {
    return assembleRgbaPng(outW, outH, idatView);
  }
  return null;
}

// @section write_chunk_inplace | 在单块输出缓冲指定偏移原地写入 PNG 数据块与 CRC
function writeChunkInplace(out, off, t0, t1, t2, t3, payload, payloadLen) {
  out.writeUInt32BE(payloadLen, off);
  out[off + 4] = t0;
  out[off + 5] = t1;
  out[off + 6] = t2;
  out[off + 7] = t3;
  if (payloadLen > 0) payload.copy(out, off + 8, 0, payloadLen);
  out.writeUInt32BE(crc32Buf(out.subarray(off + 4, off + 8 + payloadLen)), off + 8 + payloadLen);
  return off + 12 + payloadLen;
}

// @section assemble_indexed_png | 单缓冲零拼接组装索引色板无损 PNG
function assembleIndexedPng(w, h, bitDepth, plteLen, trnsLen, idat) {
  const idatLen = idat.length;
  const idatChunkOff = 33 + (12 + plteLen) + (trnsLen > 0 ? 12 + trnsLen : 0);
  const totalLen = idatChunkOff + (12 + idatLen) + 12;
  const out = Buffer.allocUnsafe(totalLen);
  // Copy idat out first so WASM linear-memory views cannot be clobbered by wasmCrc32Bytes()
  if (idatLen > 0) idat.copy(out, idatChunkOff + 8, 0, idatLen);
  PNG_SIG.copy(out, 0);

  out.writeUInt32BE(13, 8);
  out[12] = 73; out[13] = 72; out[14] = 68; out[15] = 82; // "IHDR"
  out.writeUInt32BE(w, 16);
  out.writeUInt32BE(h, 20);
  out[24] = bitDepth;
  out[25] = 3;
  out[26] = 0; out[27] = 0; out[28] = 0;
  out.writeUInt32BE(crc32Buf(out.subarray(12, 29)), 29);

  let off = 33;
  off = writeChunkInplace(out, off, 80, 76, 84, 69, _plteScratch, plteLen); // "PLTE"
  if (trnsLen > 0) {
    off = writeChunkInplace(out, off, 116, 82, 78, 83, _trnsScratch, trnsLen); // "tRNS"
  }
  out.writeUInt32BE(idatLen, off);
  out[off + 4] = 73; out[off + 5] = 68; out[off + 6] = 65; out[off + 7] = 84; // "IDAT"
  out.writeUInt32BE(crc32Buf(out.subarray(off + 4, off + 8 + idatLen)), off + 8 + idatLen);
  off += 12 + idatLen;
  IEND_CHUNK.copy(out, off);
  return out;
}

// @section assemble_rgba_png | 单缓冲零拼接组装 32 位 RGBA 无损 PNG
function assembleRgbaPng(w, h, idat) {
  const idatLen = idat.length;
  const out = Buffer.allocUnsafe(57 + idatLen);
  // Copy idat out first so WASM linear-memory views cannot be clobbered by wasmCrc32Bytes()
  if (idatLen > 0) idat.copy(out, 41, 0, idatLen);
  PNG_SIG.copy(out, 0);
  out.writeUInt32BE(13, 8);
  out[12] = 73; out[13] = 72; out[14] = 68; out[15] = 82; // "IHDR"
  out.writeUInt32BE(w, 16);
  out.writeUInt32BE(h, 20);
  out[24] = 8;
  out[25] = 6;
  out[26] = 0; out[27] = 0; out[28] = 0;
  out.writeUInt32BE(crc32Buf(out.subarray(12, 29)), 29);
  out.writeUInt32BE(idatLen, 33);
  out[37] = 73; out[38] = 68; out[39] = 65; out[40] = 84; // "IDAT"
  out.writeUInt32BE(crc32Buf(out.subarray(37, 41 + idatLen)), 41 + idatLen);
  IEND_CHUNK.copy(out, 45 + idatLen);
  return out;
}

// @section get_empty_png | 按尺寸缓存并复用全透明 1 位索引 PNG 缓冲
function getEmptyPng(w, h) {
  const dimKey = `${w}x${h}`;
  let cached = _emptyPngCache.get(dimKey);
  if (!cached) {
    const bStride = ((w + 7) >> 3) + 1;
    const idat = zlib.deflateSync(Buffer.alloc(h * bStride), { level: 1 });
    _plteScratch[0] = 0; _plteScratch[1] = 0; _plteScratch[2] = 0;
    _trnsScratch[0] = 0;
    cached = assembleIndexedPng(w, h, 1, 3, 1, idat);
    if (_emptyPngCache.size >= 64) _emptyPngCache.clear();
    _emptyPngCache.set(dimKey, cached);
  }
  return Buffer.from(cached);
}

// @section fill_palette_chunks | 将色板颜色表填充至 PLTE 与 tRNS 复用缓冲
function fillPaletteChunks(palCount) {
  const pal = _pal;
  const plte = _plteScratch;
  const trns = _trnsScratch;
  let lastNonOpaque = -1;
  for (let i = 0; i < palCount; i++) {
    const c = pal[i];
    const o = i * 3;
    plte[o] = c & 255;
    plte[o + 1] = (c >>> 8) & 255;
    plte[o + 2] = (c >>> 16) & 255;
    const a = c >>> 24;
    trns[i] = a;
    if (a < 255) lastNonOpaque = i;
  }
  return lastNonOpaque + 1;
}

// @section encode_rgba_sheet_direct | 零中间拷贝直接将多帧写入 32 位 RGBA PNG 缓冲
function encodeRgbaSheetDirect(frames, W, H, N, frameNonZero) {
  const totalW = W * N;
  const frameRowBytes = W * 4;
  const frameBytes = frameRowBytes * H;
  const rowStride = 1 + totalW * 4;
  const rawLen = H * rowStride;
  if (_pngRaw.length < rawLen) _pngRaw = Buffer.allocUnsafe(rawLen);
  const raw = _pngRaw.subarray(0, rawLen);
  raw.fill(0);
  for (let f = 0; f < N; f++) {
    if (frameNonZero && !frameNonZero[f]) continue;
    const src = frames[f];
    const srcBuf = Buffer.from(src.buffer, src.byteOffset, frameBytes);
    const xOff = 1 + f * frameRowBytes;
    for (let y = 0, sOff = 0, dOff = xOff; y < H; y++, sOff += frameRowBytes, dOff += rowStride) {
      srcBuf.copy(raw, dOff, sOff, sOff + frameRowBytes);
    }
  }
  return assembleRgbaPng(totalW, H, zlib.deflateSync(raw, { level: 1 }));
}

// @section encode_png | 无损 PNG 编码（自动启用 1/4/8 位索引色板与单缓冲组装）
export function encodePng(w, h, rgba) {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new RangeError(`encodePng requires positive integer dimensions, got ${w}x${h}`);
  }
  const n = w * h;
  const byteLen = n * 4;
  if (!rgba || rgba.length < byteLen) {
    throw new RangeError(`encodePng buffer too small: need ${byteLen} bytes, got ${rgba?.length ?? 0}`);
  }
  const srcBuf = Buffer.from(rgba.buffer, rgba.byteOffset, byteLen);
  if (srcBuf.equals(getZeroSlice(byteLen))) return getEmptyPng(w, h);

  // @section encode_png_wasm | 优先使用加速内核编码单帧图像
  const wasmPng = encodeSheetWasm([rgba], w, h, 1, 1, null);
  if (wasmPng) return wasmPng;

  if (IS_LE && (rgba.byteOffset & 3) === 0) {
    const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
    const htKeys = _htKeys, htVals = _htVals, pal = _pal;
    htVals.fill(-1);
    htKeys[0] = 0;
    htVals[0] = 0;
    pal[0] = 0;
    let palCount = 1;
    let tooMany = false;

    const rawStride = w + 1;
    const rawLen = h * rawStride;
    if (_pngRaw.length < rawLen) _pngRaw = Buffer.allocUnsafe(rawLen);
    const raw = _pngRaw.subarray(0, rawLen);
    raw.fill(0);
    if (_rowDirty.length < h) _rowDirty = new Uint8Array(h);
    const rowDirty = _rowDirty;
    let lastC = 0, lastIdx = 0;
    const w4 = w & ~3;

    for (let y = 0; y < h; y++) {
      const srcRow = y * w;
      const dOff = y * rawStride + 1;
      let dirty = 0;
      let x = 0;
      for (; x < w4; x += 4) {
        const p = srcRow + x;
        const c0 = u32[p], c1 = u32[p + 1], c2 = u32[p + 2], c3 = u32[p + 3];
        if ((c0 | c1 | c2 | c3) === 0) continue;
        dirty = 1;
        for (let k = 0; k < 4; k++) {
          const c = u32[p + k];
          if (c === 0) continue;
          if (c === lastC) { raw[dOff + x + k] = lastIdx; continue; }
          let slot = Math.imul(c, 2654435761) >>> 23;
          let idx = -1;
          while (true) {
            const v = htVals[slot];
            if (v < 0) {
              if (palCount >= 256) { tooMany = true; break; }
              idx = palCount++;
              htKeys[slot] = c;
              htVals[slot] = idx;
              pal[idx] = c;
              break;
            }
            if (htKeys[slot] === c) { idx = v; break; }
            slot = (slot + 1) & 511;
          }
          if (tooMany) break;
          lastC = c; lastIdx = idx;
          raw[dOff + x + k] = idx;
        }
        if (tooMany) break;
      }
      if (tooMany) break;
      for (; x < w; x++) {
        const c = u32[srcRow + x];
        if (c === 0) continue;
        dirty = 1;
        if (c === lastC) { raw[dOff + x] = lastIdx; continue; }
        let slot = Math.imul(c, 2654435761) >>> 23;
        let idx = -1;
        while (true) {
          const v = htVals[slot];
          if (v < 0) {
            if (palCount >= 256) { tooMany = true; break; }
            idx = palCount++;
            htKeys[slot] = c;
            htVals[slot] = idx;
            pal[idx] = c;
            break;
          }
          if (htKeys[slot] === c) { idx = v; break; }
          slot = (slot + 1) & 511;
        }
        if (tooMany) break;
        lastC = c; lastIdx = idx;
        raw[dOff + x] = idx;
      }
      if (tooMany) break;
      rowDirty[y] = dirty;
    }

    if (!tooMany) {
      const use4Bit = palCount <= 16;
      const trnsLen = fillPaletteChunks(palCount);
      let idat;
      if (use4Bit) {
        const stride4 = ((w + 1) >> 1) + 1;
        const len4 = h * stride4;
        if (_pngRaw4.length < len4) _pngRaw4 = Buffer.allocUnsafe(len4);
        const raw4 = _pngRaw4.subarray(0, len4);
        const pairs = w >> 1;
        const hasOdd = (w & 1) !== 0;
        for (let y = 0; y < h; y++) {
          const dOff = y * stride4;
          if (!rowDirty[y]) {
            raw4.fill(0, dOff, dOff + stride4);
            continue;
          }
          const sOff = y * rawStride + 1;
          raw4[dOff] = 0;
          const pOff = dOff + 1;
          for (let px = 0, sx = 0; px < pairs; px++, sx += 2) {
            raw4[pOff + px] = (raw[sOff + sx] << 4) | raw[sOff + sx + 1];
          }
          if (hasOdd) raw4[pOff + pairs] = raw[sOff + w - 1] << 4;
        }
        idat = zlib.deflateSync(raw4, { level: 1, strategy: zlib.constants.Z_RLE });
      } else {
        idat = zlib.deflateSync(raw, { level: 1 });
      }
      return assembleIndexedPng(w, h, use4Bit ? 4 : 8, palCount * 3, trnsLen, idat);
    }
  }

  // Lossless 32-bit RGBA fallback when image has > 256 unique colors
  const stride = w * 4;
  const rowStride = 1 + stride;
  const rawLen = h * rowStride;
  if (_pngRaw.length < rawLen) _pngRaw = Buffer.allocUnsafe(rawLen);
  const raw = _pngRaw.subarray(0, rawLen);
  for (let y = 0, sOff = 0, dOff = 0; y < h; y++, sOff += stride, dOff += rowStride) {
    raw[dOff] = 0;
    srcBuf.copy(raw, dOff + 1, sOff, sOff + stride);
  }
  return assembleRgbaPng(w, h, zlib.deflateSync(raw, { level: 1 }));
}

// @section encode_wav | 编码双声道十六位无损波形音频
export function encodeWav(L, R, sr = 44100) {
  const n = Math.min(L?.length || 0, R?.length || 0);
  const safeSr = Number.isFinite(sr) && sr > 0 ? Math.round(sr) : 44100;
  const bytes = n * 4;
  const buf = Buffer.allocUnsafeSlow(44 + bytes);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + bytes, 4); buf.write("WAVE", 8); buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(safeSr, 24); buf.writeUInt32LE(safeSr * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(bytes, 40);

  // @section encode_wav_wasm | 立体声浮点数组走加速量化交错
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
        st.exports.wasm_encode_wav_pcm16(lOff, rOff, n, oOff, 0);
        buf.set(st.u8.subarray(oOff, oOff + bytes), 44);
        return buf;
      }
    }
  }

  if (IS_LE) {
    const pcm = new Int16Array(buf.buffer, buf.byteOffset + 44, n * 2);
    for (let i = 0, o = 0; i < n; i++, o += 2) {
      let sl = L[i];
      if (!(sl >= -1 && sl <= 1)) sl = sl < -1 ? -1 : sl > 1 ? 1 : 0;
      let sr0 = R[i];
      if (!(sr0 >= -1 && sr0 <= 1)) sr0 = sr0 < -1 ? -1 : sr0 > 1 ? 1 : 0;
      const vl = sl < 0 ? sl * 32768 : sl * 32767;
      const vr = sr0 < 0 ? sr0 * 32768 : sr0 * 32767;
      pcm[o] = ((vl + 32768.5) | 0) - 32768;
      pcm[o + 1] = ((vr + 32768.5) | 0) - 32768;
    }
  } else {
    for (let i = 0, o = 44; i < n; i++, o += 4) {
      let sl = L[i];
      if (!(sl >= -1 && sl <= 1)) sl = sl < -1 ? -1 : sl > 1 ? 1 : 0;
      let sr0 = R[i];
      if (!(sr0 >= -1 && sr0 <= 1)) sr0 = sr0 < -1 ? -1 : sr0 > 1 ? 1 : 0;
      buf.writeInt16LE(Math.round(sl < 0 ? sl * 32768 : sl * 32767), o);
      buf.writeInt16LE(Math.round(sr0 < 0 ? sr0 * 32768 : sr0 * 32767), o + 2);
    }
  }
  return buf;
}

// @section load_vfx_input | 读取或透传 VFX 工程输入对象
export function loadVfxInput(input) {
  if (typeof input === "string") {
    return JSON.parse(fs.readFileSync(path.resolve(input), "utf8"));
  }
  if (!input || typeof input !== "object") {
    throw new Error("Expected a vfx-file object or a path to a .vfx.json file");
  }
  return input;
}

// @section merge_registry_with_palettes | 在保留原注册表全部资产的前提下合并额外自定义色板
function mergeRegistryWithPalettes(baseReg, extraPalettes, extraAssets = []) {
  if (!extraPalettes.length && !extraAssets.length) return baseReg;
  const preserveAi = a => ({ ...a, aiGenerated: Boolean(a.aiGenerated) });
  if (typeof baseReg.listCustom === "function") {
    const baseCustomPalettes = baseReg.listCustom("palette").filter(Boolean);
    const baseExtras = [];
    for (const type of ["texture", "body", "trait", "element", "mc_shader", "mc_postfx"]) {
      for (const a of baseReg.listCustom(type)) {
        if (a) baseExtras.push(preserveAi(a));
      }
    }
    return createRegistry([...baseCustomPalettes, ...extraPalettes], [...baseExtras, ...extraAssets]);
  }
  const baseCustomPalettes = typeof baseReg.list === "function"
    ? baseReg.list("palette").filter(p => p && !(isBuiltinAssetRef(p) && p.type === "palette"))
    : [];
  const baseExtras = [];
  if (typeof baseReg.list === "function") {
    for (const type of ["texture", "body", "trait", "element", "mc_shader", "mc_postfx"]) {
      for (const a of baseReg.list(type)) {
        if (a && !(isBuiltinAssetRef(a) && a.type === type)) baseExtras.push(preserveAi(a));
      }
    }
  }
  return createRegistry([...baseCustomPalettes, ...extraPalettes], [...baseExtras, ...extraAssets]);
}

// @section prepare_project | 校验并编译 VFX 工程与资产注册表
export function prepareProject(input, { registry = null, customPalettes = [], extraAssets = [] } = {}) {
  const raw = loadVfxInput(input);
  const palettes = [
    ...customPalettes,
    ...(Array.isArray(raw.customPalettes) ? raw.customPalettes : [])
  ];
  const reg = registry
    ? (palettes.length > 0 || extraAssets.length > 0 ? mergeRegistryWithPalettes(registry, palettes, extraAssets) : registry)
    : createRegistry(palettes, extraAssets);
  const isVfxFile = raw.format === VFX_FILE_FORMAT;
  if (isVfxFile) {
    const check = validateVfxFile(raw, reg);
    if (!check.ok) throw new Error(`Invalid VFX file: ${check.errors.join("; ")}`);
  } else {
    if (raw.format !== undefined) {
      throw new Error(`Unsupported VFX format: "${raw.format}" (expected "${VFX_FILE_FORMAT}")`);
    }
    if (!raw.stage || !Number.isInteger(raw.stage.width) || !Number.isInteger(raw.stage.height) || raw.stage.width <= 0 || raw.stage.height <= 0
      || !raw.clip || !Number.isInteger(raw.clip.frameCount) || raw.clip.frameCount <= 0
      || !Array.isArray(raw.layers)) {
      throw new Error("Invalid compiled project: requires stage.{width,height}, clip.frameCount, and layers[]");
    }
  }
  return {
    file: isVfxFile ? raw : null,
    project: isVfxFile ? compileVfxFile(raw, reg) : raw,
    registry: reg
  };
}

// @section safe_name | 清洗导出文件名前缀
function safeName(value) {
  const replaced = String(value || "vfx").replace(/[\x00-\x1f\\/:*?"<>|\s]+/g, "_");
  let start = 0;
  while (start < replaced.length && replaced.charCodeAt(start) === 46) start++;
  let end = replaced.length;
  while (end > start && replaced.charCodeAt(end - 1) === 95) end--;
  return replaced.slice(start, end) || "vfx";
}

// @section stitch_sheet | 拼接多帧序列为横向精灵图
function stitchSheet(frames, W, H, N) {
  const out = new Uint8Array(W * N * H * 4);
  const rowBytes = W * 4;
  const sheetRowBytes = W * N * 4;
  for (let f = 0; f < N; f++) {
    const src = frames[f];
    const xOff = f * rowBytes;
    for (let y = 0; y < H; y++) {
      out.set(src.subarray(y * rowBytes, (y + 1) * rowBytes), y * sheetRowBytes + xOff);
    }
  }
  return out;
}

// @section upscale_nearest | 像素画最近邻整数倍放大（32 位拷贝）
function upscaleNearest(rgba, w, h, scale) {
  const k = Math.max(1, Math.floor(scale));
  if (k === 1) return { rgba, width: w, height: h };
  const nw = w * k, nh = h * k;
  const out = new Uint8Array(nw * nh * 4);
  if (IS_LE && (rgba.byteOffset & 3) === 0) {
    const s32 = new Uint32Array(rgba.buffer, rgba.byteOffset, w * h);
    const d32 = new Uint32Array(out.buffer);
    for (let sy = 0; sy < h; sy++) {
      const sRow = sy * w;
      const baseY = sy * k;
      const dRow0 = baseY * nw;
      for (let sx = 0; sx < w; sx++) {
        const px = s32[sRow + sx];
        if (px === 0) continue;
        const dx0 = dRow0 + sx * k;
        for (let kx = 0; kx < k; kx++) d32[dx0 + kx] = px;
      }
      const rowSlice = d32.subarray(dRow0, dRow0 + nw);
      for (let ky = 1; ky < k; ky++) d32.set(rowSlice, (baseY + ky) * nw);
    }
  } else {
    for (let y = 0; y < nh; y++) {
      const sy = (y / k) | 0;
      for (let x = 0; x < nw; x++) {
        const sx = (x / k) | 0;
        const si = (sy * w + sx) * 4;
        const di = (y * nw + x) * 4;
        out[di] = rgba[si];
        out[di + 1] = rgba[si + 1];
        out[di + 2] = rgba[si + 2];
        out[di + 3] = rgba[si + 3];
      }
    }
  }
  return { rgba: out, width: nw, height: nh };
}

// @section encode_png_sheet_1x | 单倍精灵图无损 PNG 融合编码（SIMD 判空、跳过空帧与零拷贝 RGBA 回退）
function encodePngSheet1x(frames, W, H, N) {
  const w = W * N;
  const framePixels = W * H;
  const frameBytes = framePixels * 4;

  if (_frameNonZero.length < N) _frameNonZero = new Uint8Array(N);
  const frameNonZero = _frameNonZero;
  const zeroSlice = getZeroSlice(frameBytes);

  let anyNonZero = false;
  let aligned = IS_LE;
  for (let f = 0; f < N; f++) {
    const src = frames[f];
    if ((src.byteOffset & 3) !== 0) aligned = false;
    const nz = Buffer.from(src.buffer, src.byteOffset, frameBytes).equals(zeroSlice) ? 0 : 1;
    frameNonZero[f] = nz;
    if (nz) anyNonZero = true;
  }
  if (!anyNonZero) return getEmptyPng(w, H);

  // @section encode_sheet_1x_wasm | 优先使用加速内核编码单倍序列图
  const wasmPng = encodeSheetWasm(frames, W, H, N, 1, frameNonZero);
  if (wasmPng) return wasmPng;

  if (!aligned) return encodeRgbaSheetDirect(frames, W, H, N, frameNonZero);

  const htKeys = _htKeys, htVals = _htVals, pal = _pal;
  htVals.fill(-1);
  htKeys[0] = 0; htVals[0] = 0; pal[0] = 0;
  let palCount = 1;
  let tooMany = false;

  const rawStride = w + 1;
  const rawLen = H * rawStride;
  if (_pngRaw.length < rawLen) _pngRaw = Buffer.allocUnsafe(rawLen);
  const raw = _pngRaw.subarray(0, rawLen);
  raw.fill(0);

  if (_rowDirty.length < H) _rowDirty = new Uint8Array(H);
  const rowDirty = _rowDirty;
  rowDirty.fill(0, 0, H);

  let lastC = 0, lastIdx = 0;
  const w4 = W & ~3;

  for (let f = 0; f < N && !tooMany; f++) {
    if (!frameNonZero[f]) continue;
    const src = frames[f];
    const u32 = new Uint32Array(src.buffer, src.byteOffset, framePixels);
    const xBase = f * W + 1;
    for (let y = 0; y < H; y++) {
      const srcRow = y * W;
      const dOff = y * rawStride + xBase;
      let dirty = 0;
      let x = 0;
      for (; x < w4; x += 4) {
        const p = srcRow + x;
        const c0 = u32[p], c1 = u32[p + 1], c2 = u32[p + 2], c3 = u32[p + 3];
        if ((c0 | c1 | c2 | c3) === 0) continue;
        dirty = 1;
        for (let k = 0; k < 4; k++) {
          const c = u32[p + k];
          if (c === 0) continue;
          if (c === lastC) { raw[dOff + x + k] = lastIdx; continue; }
          let slot = Math.imul(c, 2654435761) >>> 23;
          let idx = -1;
          while (true) {
            const v = htVals[slot];
            if (v < 0) {
              if (palCount >= 256) { tooMany = true; break; }
              idx = palCount++;
              htKeys[slot] = c; htVals[slot] = idx; pal[idx] = c;
              break;
            }
            if (htKeys[slot] === c) { idx = v; break; }
            slot = (slot + 1) & 511;
          }
          if (tooMany) break;
          lastC = c; lastIdx = idx;
          raw[dOff + x + k] = idx;
        }
        if (tooMany) break;
      }
      if (tooMany) break;
      for (; x < W; x++) {
        const c = u32[srcRow + x];
        if (c === 0) continue;
        dirty = 1;
        if (c === lastC) { raw[dOff + x] = lastIdx; continue; }
        let slot = Math.imul(c, 2654435761) >>> 23;
        let idx = -1;
        while (true) {
          const v = htVals[slot];
          if (v < 0) {
            if (palCount >= 256) { tooMany = true; break; }
            idx = palCount++;
            htKeys[slot] = c; htVals[slot] = idx; pal[idx] = c;
            break;
          }
          if (htKeys[slot] === c) { idx = v; break; }
          slot = (slot + 1) & 511;
        }
        if (tooMany) break;
        lastC = c; lastIdx = idx;
        raw[dOff + x] = idx;
      }
      if (tooMany) break;
      if (dirty) rowDirty[y] = 1;
    }
  }

  if (!tooMany) {
    const use4Bit = palCount <= 16;
    const trnsLen = fillPaletteChunks(palCount);
    let idat;
    if (use4Bit) {
      const stride4 = ((w + 1) >> 1) + 1;
      const len4 = H * stride4;
      if (_pngRaw4.length < len4) _pngRaw4 = Buffer.allocUnsafe(len4);
      const raw4 = _pngRaw4.subarray(0, len4);
      const pairs = w >> 1;
      const hasOdd = (w & 1) !== 0;
      for (let y = 0; y < H; y++) {
        const dOff = y * stride4;
        if (!rowDirty[y]) {
          raw4.fill(0, dOff, dOff + stride4);
          continue;
        }
        const sOff = y * rawStride + 1;
        raw4[dOff] = 0;
        const pOff = dOff + 1;
        for (let px = 0, sx = 0; px < pairs; px++, sx += 2) {
          raw4[pOff + px] = (raw[sOff + sx] << 4) | raw[sOff + sx + 1];
        }
        if (hasOdd) raw4[pOff + pairs] = raw[sOff + w - 1] << 4;
      }
      idat = zlib.deflateSync(raw4, { level: 1, strategy: zlib.constants.Z_RLE });
    } else {
      idat = zlib.deflateSync(raw, { level: 1 });
    }
    return assembleIndexedPng(w, H, use4Bit ? 4 : 8, palCount * 3, trnsLen, idat);
  }
  // UKL Zero-Copy Fallback: stream frames directly into 32-bit RGBA PNG without stitchSheet
  return encodeRgbaSheetDirect(frames, W, H, N, frameNonZero);
}

// @section encode_png_sheet_scaled | UKL 深层捷径融合帧拼接、整数倍放大与索引 PNG 编码
function encodePngSheetScaled(frames, W, H, N, scaleK) {
  if (scaleK === 1) return encodePngSheet1x(frames, W, H, N);
  const baseW = W * N;
  const outW = baseW * scaleK;
  const outH = H * scaleK;
  const framePixels = W * H;
  const frameBytes = framePixels * 4;

  if (_frameNonZero.length < N) _frameNonZero = new Uint8Array(N);
  const frameNonZero = _frameNonZero;
  const zeroSlice = getZeroSlice(frameBytes);

  let anyNonZero = false;
  let aligned = IS_LE;
  for (let f = 0; f < N; f++) {
    const src = frames[f];
    if ((src.byteOffset & 3) !== 0) aligned = false;
    const nz = Buffer.from(src.buffer, src.byteOffset, frameBytes).equals(zeroSlice) ? 0 : 1;
    frameNonZero[f] = nz;
    if (nz) anyNonZero = true;
  }
  if (!anyNonZero) return getEmptyPng(outW, outH);

  // @section encode_sheet_scaled_wasm | 优先使用加速内核放大编码预览图
  const wasmPng = encodeSheetWasm(frames, W, H, N, scaleK, frameNonZero);
  if (wasmPng) return wasmPng;

  if (!aligned) {
    const up = upscaleNearest(stitchSheet(frames, W, H, N), baseW, H, scaleK);
    return encodePng(up.width, up.height, up.rgba);
  }

  // Build palette + 1x indexed sheet once (16x fewer hash lookups when scaleK === 4)
  const htKeys = _htKeys, htVals = _htVals, pal = _pal;
  htVals.fill(-1);
  htKeys[0] = 0; htVals[0] = 0; pal[0] = 0;
  let palCount = 1;
  let tooMany = false;

  if (_rowDirty.length < H) _rowDirty = new Uint8Array(H);
  const rowDirty = _rowDirty;
  rowDirty.fill(0, 0, H);

  const idxLen = H * baseW;
  if (_pngIdx.length < idxLen) _pngIdx = Buffer.allocUnsafe(idxLen);
  const idxBuf = _pngIdx.subarray(0, idxLen);
  idxBuf.fill(0);

  let lastC = 0, lastIdx = 0;
  const w4 = W & ~3;

  for (let f = 0; f < N && !tooMany; f++) {
    if (!frameNonZero[f]) continue;
    const src = frames[f];
    const u32 = new Uint32Array(src.buffer, src.byteOffset, framePixels);
    const xBase = f * W;
    for (let y = 0; y < H; y++) {
      const srcRow = y * W;
      const dOff = y * baseW + xBase;
      let dirty = 0;
      let x = 0;
      for (; x < w4; x += 4) {
        const p = srcRow + x;
        const c0 = u32[p], c1 = u32[p + 1], c2 = u32[p + 2], c3 = u32[p + 3];
        if ((c0 | c1 | c2 | c3) === 0) continue;
        dirty = 1;
        for (let k = 0; k < 4; k++) {
          const c = u32[p + k];
          if (c === 0) continue;
          if (c === lastC) { idxBuf[dOff + x + k] = lastIdx; continue; }
          let slot = Math.imul(c, 2654435761) >>> 23;
          let idx = -1;
          while (true) {
            const v = htVals[slot];
            if (v < 0) {
              if (palCount >= 256) { tooMany = true; break; }
              idx = palCount++;
              htKeys[slot] = c; htVals[slot] = idx; pal[idx] = c;
              break;
            }
            if (htKeys[slot] === c) { idx = v; break; }
            slot = (slot + 1) & 511;
          }
          if (tooMany) break;
          lastC = c; lastIdx = idx;
          idxBuf[dOff + x + k] = idx;
        }
        if (tooMany) break;
      }
      if (tooMany) break;
      for (; x < W; x++) {
        const c = u32[srcRow + x];
        if (c === 0) continue;
        dirty = 1;
        if (c === lastC) { idxBuf[dOff + x] = lastIdx; continue; }
        let slot = Math.imul(c, 2654435761) >>> 23;
        let idx = -1;
        while (true) {
          const v = htVals[slot];
          if (v < 0) {
            if (palCount >= 256) { tooMany = true; break; }
            idx = palCount++;
            htKeys[slot] = c; htVals[slot] = idx; pal[idx] = c;
            break;
          }
          if (htKeys[slot] === c) { idx = v; break; }
          slot = (slot + 1) & 511;
        }
        if (tooMany) break;
        lastC = c; lastIdx = idx;
        idxBuf[dOff + x] = idx;
      }
      if (tooMany) break;
      if (dirty) rowDirty[y] = 1;
    }
  }

  if (!tooMany) {
    const use4Bit = palCount <= 16;
    const trnsLen = fillPaletteChunks(palCount);
    let idat;

    if (use4Bit) {
      const stride4 = ((outW + 1) >> 1) + 1;
      const len4 = outH * stride4;
      if (_pngRaw4.length < len4) _pngRaw4 = Buffer.allocUnsafe(len4);
      const raw4 = _pngRaw4.subarray(0, len4);

      for (let sy = 0; sy < H; sy++) {
        const baseOut = sy * scaleK * stride4;
        if (!rowDirty[sy]) {
          raw4.fill(0, baseOut, baseOut + scaleK * stride4);
          continue;
        }
        const sOff = sy * baseW;
        raw4[baseOut] = 0;
        const pOff = baseOut + 1;
        if (scaleK === 4) {
          for (let sx = 0, dp = pOff; sx < baseW; sx++, dp += 2) {
            const v = idxBuf[sOff + sx];
            const b = (v << 4) | v;
            raw4[dp] = b;
            raw4[dp + 1] = b;
          }
        } else if (scaleK === 2) {
          for (let sx = 0; sx < baseW; sx++) {
            const v = idxBuf[sOff + sx];
            raw4[pOff + sx] = (v << 4) | v;
          }
        } else if ((scaleK & 1) === 0) {
          const reps = scaleK >> 1;
          let dp = pOff;
          for (let sx = 0; sx < baseW; sx++) {
            const v = idxBuf[sOff + sx];
            const b = (v << 4) | v;
            for (let r = 0; r < reps; r++) raw4[dp++] = b;
          }
        } else {
          let dp = pOff;
          let hasHi = false;
          let hi = 0;
          for (let sx = 0; sx < baseW; sx++) {
            const v = idxBuf[sOff + sx];
            for (let k = 0; k < scaleK; k++) {
              if (!hasHi) { hi = v << 4; hasHi = true; }
              else { raw4[dp++] = hi | v; hasHi = false; }
            }
          }
          if (hasHi) raw4[dp] = hi;
        }
        const rowEnd = baseOut + stride4;
        for (let ky = 1; ky < scaleK; ky++) {
          raw4.copy(raw4, baseOut + ky * stride4, baseOut, rowEnd);
        }
      }
      idat = zlib.deflateSync(raw4, { level: 1, strategy: zlib.constants.Z_RLE });
    } else {
      const stride8 = outW + 1;
      const len8 = outH * stride8;
      if (_pngRaw.length < len8) _pngRaw = Buffer.allocUnsafe(len8);
      const raw8 = _pngRaw.subarray(0, len8);

      for (let sy = 0; sy < H; sy++) {
        const baseOut = sy * scaleK * stride8;
        if (!rowDirty[sy]) {
          raw8.fill(0, baseOut, baseOut + scaleK * stride8);
          continue;
        }
        const sOff = sy * baseW;
        raw8[baseOut] = 0;
        const pOff = baseOut + 1;
        if (scaleK === 4) {
          for (let sx = 0, dp = pOff; sx < baseW; sx++, dp += 4) {
            const v = idxBuf[sOff + sx];
            raw8[dp] = v; raw8[dp + 1] = v; raw8[dp + 2] = v; raw8[dp + 3] = v;
          }
        } else {
          let dp = pOff;
          for (let sx = 0; sx < baseW; sx++) {
            const v = idxBuf[sOff + sx];
            for (let k = 0; k < scaleK; k++) raw8[dp++] = v;
          }
        }
        const rowEnd = baseOut + stride8;
        for (let ky = 1; ky < scaleK; ky++) {
          raw8.copy(raw8, baseOut + ky * stride8, baseOut, rowEnd);
        }
      }
      idat = zlib.deflateSync(raw8, { level: 1, strategy: zlib.constants.Z_RLE });
    }
    return assembleIndexedPng(outW, outH, use4Bit ? 4 : 8, palCount * 3, trnsLen, idat);
  }

  // Fallback (> 256 unique colors): fused nearest-neighbor upscale straight into 32-bit RGBA scanlines
  const rowStride = 1 + outW * 4;
  const rawLen = outH * rowStride;
  if (_pngRaw.length < rawLen) _pngRaw = Buffer.allocUnsafe(rawLen);
  const raw = _pngRaw.subarray(0, rawLen);
  raw.fill(0);
  const f32 = new Array(N);
  for (let f = 0; f < N; f++) {
    f32[f] = frameNonZero[f] ? new Uint32Array(frames[f].buffer, frames[f].byteOffset, framePixels) : null;
  }
  const dBuf = raw;
  for (let sy = 0; sy < H; sy++) {
    const baseOut = sy * scaleK * rowStride;
    let rowHasPx = false;
    for (let f = 0; f < N; f++) {
      const u32 = f32[f];
      if (!u32) continue;
      const sRow = sy * W;
      const frameDstBase = baseOut + 1 + f * W * scaleK * 4;
      for (let sx = 0; sx < W; sx++) {
        const px = u32[sRow + sx];
        if (px === 0) continue;
        rowHasPx = true;
        const r = px & 255, g = (px >>> 8) & 255, b = (px >>> 16) & 255, a = px >>> 24;
        let dp = frameDstBase + sx * scaleK * 4;
        for (let k = 0; k < scaleK; k++, dp += 4) {
          dBuf[dp] = r; dBuf[dp + 1] = g; dBuf[dp + 2] = b; dBuf[dp + 3] = a;
        }
      }
    }
    if (rowHasPx) {
      const rowEnd = baseOut + rowStride;
      for (let ky = 1; ky < scaleK; ky++) {
        dBuf.copy(dBuf, baseOut + ky * rowStride, baseOut, rowEnd);
      }
    }
  }
  return assembleRgbaPng(outW, outH, zlib.deflateSync(raw, { level: 1 }));
}

// @section encode_png_sheet | 融合帧序列拼接与无损 PNG 编码（零中间精灵图拷贝）
export function encodePngSheet(frames, W, H, N) {
  if (!Number.isInteger(W) || !Number.isInteger(H) || !Number.isInteger(N) || W <= 0 || H <= 0 || N <= 0) {
    throw new RangeError(`encodePngSheet requires positive integer W, H, N; got ${W}x${H}x${N}`);
  }
  if (!Array.isArray(frames) || frames.length < N) {
    throw new RangeError(`encodePngSheet expected at least ${N} frames, got ${frames?.length ?? 0}`);
  }
  const frameBytes = W * H * 4;
  for (let f = 0; f < N; f++) {
    if (!frames[f] || frames[f].length < frameBytes) {
      throw new RangeError(`encodePngSheet frame ${f} too small: need ${frameBytes} bytes`);
    }
  }
  return encodePngSheet1x(frames, W, H, N);
}

// @section parse_atlas_formats | 解析并校验引擎图集格式参数并展开全量别名
export function parseAtlasFormats(atlas) {
  if (atlas === undefined || atlas === null || atlas === "" || atlas === false) return [];
  const rawList = Array.isArray(atlas)
    ? atlas
    : (typeof atlas === "string" ? atlas.split(",") : null);
  if (!rawList) {
    throw new TypeError('Invalid atlas option: expected a format string (e.g. "aseprite", "godot", "all") or array');
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < rawList.length; i++) {
    const token = String(rawList[i] ?? "").trim().toLowerCase();
    if (!token) continue;
    if (token === "all") {
      for (const fmt of ALL_ATLAS_FORMATS) {
        if (!seen.has(fmt)) {
          seen.add(fmt);
          out.push(fmt);
        }
      }
      continue;
    }
    if (!VALID_ATLAS_FORMATS.has(token)) {
      throw new RangeError(`Unsupported atlas format "${token}". Expected one of: aseprite, godot, phaser, unity, css, all`);
    }
    if (!seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

// @section collect_impact_events | 汇总视觉与音频打击帧事件用于引擎清单注入
export function collectImpactEvents(telemetry, audioImpacts, fps) {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 24;
  const events = [];
  const visualByFrame = new Map();
  if (Array.isArray(telemetry)) {
    for (let i = 0; i < telemetry.length; i++) {
      const t = telemetry[i];
      if (!t || !Number.isFinite(t.frame)) continue;
      const imp = Number.isFinite(t.impact) ? t.impact : 0;
      if (imp < 0.5) continue;
      const fIdx = Math.round(t.frame);
      const en = Number.isFinite(t.energy) ? t.energy : 0;
      const prev = visualByFrame.get(fIdx);
      if (!prev || imp > prev.impact) {
        visualByFrame.set(fIdx, {
          type: "impact",
          source: "visual",
          frame: fIdx,
          timeSec: +((fIdx / safeFps).toFixed(4)),
          impact: +(imp.toFixed(4)),
          energy: +(en.toFixed(4))
        });
      }
    }
  }
  for (const ev of visualByFrame.values()) events.push(ev);

  if (Array.isArray(audioImpacts)) {
    for (let i = 0; i < audioImpacts.length; i++) {
      const imp = audioImpacts[i];
      if (!imp || !Number.isFinite(imp.t)) continue;
      const frame = Math.max(0, Math.round(imp.t * safeFps));
      const strength = Number.isFinite(imp.strength) ? imp.strength : (Number.isFinite(imp.v) ? imp.v : 1);
      events.push({
        type: "impact",
        source: "audio",
        frame,
        timeSec: +(imp.t.toFixed(4)),
        strength: +(strength.toFixed(4))
      });
    }
  }
  events.sort((a, b) => (a.frame - b.frame) || (a.timeSec - b.timeSec) || a.source.localeCompare(b.source));
  return events;
}

// @section write_extra_exports | 按需写出动图与紧致雪碧图及五大引擎清单文件
export function writeExtraExports({
  absOut,
  base,
  frames,
  width,
  height,
  fps,
  loop = false,
  anchor = null,
  events = [],
  gif = false,
  apng = false,
  atlasFormats = [],
  trim = false,
  scale = 1
}) {
  const extraFiles = {};
  let atlasInfo = null;
  const needAtlas = Boolean(trim || atlasFormats.length > 0);
  if (!gif && !apng && !needAtlas) {
    return { extraFiles, atlasInfo };
  }

  const rgbaFrames = composeRenderFramesRgba({ width, height, frames });

  // @section write_extra_exports:anim | 编码并写入可选的 GIF89a 与 APNG 动图
  if (gif) {
    const gifPath = path.join(absOut, `${base}_anim.gif`);
    const gifBytes = encodeGifRgbaFrames(rgbaFrames, width, height, { fps, scale, loop: loop ? 0 : false });
    writeFileAtomic(gifPath, gifBytes);
    extraFiles.gif = gifPath;
  }
  if (apng) {
    const apngPath = path.join(absOut, `${base}_anim.png`);
    const apngBytes = encodeApngRgbaFrames(rgbaFrames, width, height, { fps, scale, loop: loop ? 0 : 1 });
    writeFileAtomic(apngPath, apngBytes);
    extraFiles.apng = apngPath;
  }

  // @section write_extra_exports:atlas | 打包雪碧图并按需写出各游戏引擎清单文件
  if (needAtlas) {
    const packed = packSpriteSheet(rgbaFrames, width, height, { trim: Boolean(trim), scale });
    const atlasFileName = `${base}_atlas.png`;
    const atlasPngPath = path.join(absOut, atlasFileName);
    writeFileAtomic(atlasPngPath, encodePng(packed.sheetWidth, packed.sheetHeight, packed.rgba));
    extraFiles.atlas = atlasPngPath;

    atlasInfo = {
      width: packed.sheetWidth,
      height: packed.sheetHeight,
      cols: packed.cols,
      rows: packed.rows,
      frameCount: packed.frames.length,
      trimmed: packed.trimmed,
      scale: packed.scale,
      formats: atlasFormats.slice()
    };

    if (atlasFormats.length > 0) {
      const manifests = buildEngineExports(packed, {
        formats: atlasFormats,
        imageName: atlasFileName,
        fps,
        name: base,
        loop: Boolean(loop),
        events,
        anchor
      });
      if (manifests.aseprite !== undefined) {
        const fp = path.join(absOut, `${base}_aseprite.json`);
        writeFileAtomic(fp, JSON.stringify(manifests.aseprite, null, 2) + "\n", "utf8");
        extraFiles.aseprite = fp;
      }
      if (manifests.godot !== undefined) {
        const fp = path.join(absOut, `${base}_godot.tres`);
        writeFileAtomic(fp, manifests.godot, "utf8");
        extraFiles.godot = fp;
      }
      if (manifests.phaser !== undefined) {
        const fp = path.join(absOut, `${base}_phaser.json`);
        writeFileAtomic(fp, JSON.stringify(manifests.phaser, null, 2) + "\n", "utf8");
        extraFiles.phaser = fp;
      }
      if (manifests.unity !== undefined) {
        const fp = path.join(absOut, `${base}_unity.json`);
        writeFileAtomic(fp, JSON.stringify(manifests.unity, null, 2) + "\n", "utf8");
        extraFiles.unity = fp;
      }
      if (manifests.css !== undefined) {
        const fp = path.join(absOut, `${base}_keyframes.css`);
        writeFileAtomic(fp, manifests.css, "utf8");
        extraFiles.css = fp;
      }
    }
  }

  return { extraFiles, atlasInfo };
}

// @section render_to_dir | 离线渲染序列图、音频、元数据与可选动图及引擎图集到输出目录
export function renderToDir(
  input,
  outDir,
  {
    prefix = "",
    customPalettes = [],
    extraAssets = [],
    gif = false,
    apng = false,
    atlas = "",
    trim = false,
    fps = undefined,
    scale = 1,
    allowedRoot = null,
    registry: regOverride = null
  } = {}
) {
  if (!outDir) throw new Error("renderToDir requires an outDir");
  const absOut = validateSafeDir(outDir, { allowedRoot, label: "outDir" });

  // @section render_to_dir:validate_opts | 校验缩放倍数、自定义帧率与图集格式参数
  if (!Number.isInteger(scale) || scale < 1 || scale > 4) {
    throw new RangeError(`renderToDir scale must be an integer in 1..4, got ${scale}`);
  }
  let overrideFps = null;
  if (fps !== undefined && fps !== null) {
    const numFps = Number(fps);
    if (!Number.isFinite(numFps) || numFps < 1 || numFps > 120) {
      throw new RangeError(`renderToDir fps must be a number in 1..120, got ${fps}`);
    }
    overrideFps = numFps;
  }
  const atlasFormats = parseAtlasFormats(atlas);

  const raw = loadVfxInput(input);
  const useDefaultReg = !regOverride && customPalettes.length === 0 && extraAssets.length === 0
    && !(Array.isArray(raw.customPalettes) && raw.customPalettes.length > 0);
  const { project, registry } = prepareProject(raw, {
    registry: regOverride || (useDefaultReg ? getDefaultRegistry() : null),
    customPalettes,
    extraAssets
  });
  fs.mkdirSync(absOut, { recursive: true });

  const res = renderClip(project, registry);
  const audio = bakeClipAudio(res, project, registry);
  const { width: W, height: H, frameCount: N } = res;
  const exportFps = overrideFps ?? res.fps;
  const base = safeName(prefix || project.name || "vfx");

  const files = {
    front: path.join(absOut, `${base}_front.png`),
    back: path.join(absOut, `${base}_back.png`),
    sfx: path.join(absOut, `${base}_sfx.wav`),
    meta: path.join(absOut, `${base}_meta.json`)
  };
  fs.writeFileSync(files.front, encodePngSheet(res.frames.map(f => f.front), W, H, N));
  fs.writeFileSync(files.back, encodePngSheet(res.frames.map(f => f.back), W, H, N));
  fs.writeFileSync(files.sfx, encodeWav(audio.wetL, audio.wetR));
  fs.writeFileSync(files.meta, JSON.stringify({
    frameWidth: W,
    frameHeight: H,
    frameCount: N,
    fps: exportFps,
    bakeMs: audio.bakeMs,
    telemetry: res.telemetry
  }, null, 2));

  // @section render_to_dir:extra_exports | 按需生成动图、雪碧图集与多引擎清单
  let atlasInfo = null;
  if (gif || apng || trim || atlasFormats.length > 0) {
    const events = collectImpactEvents(res.telemetry, audio.impacts, exportFps);
    const loop = Boolean(
      raw?.playback?.mode === "loop"
      || project?.playback?.mode === "loop"
      || (Array.isArray(project?.layers) && project.layers.some(l => l && !l.hidden && (l.seamlessLoop || l.kind === "emitter")))
    );
    const extra = writeExtraExports({
      absOut,
      base,
      frames: res.frames,
      width: W,
      height: H,
      fps: exportFps,
      loop,
      anchor: raw?.anchor || project?.anchor || null,
      events,
      gif: Boolean(gif),
      apng: Boolean(apng),
      atlasFormats,
      trim: Boolean(trim),
      scale
    });
    Object.assign(files, extra.extraFiles);
    atlasInfo = extra.atlasInfo;
  }

  return {
    ok: true,
    pipeline: "pixel",
    outDir: absOut,
    name: base,
    frameWidth: W,
    frameHeight: H,
    frameCount: N,
    frames: N,
    fps: exportFps,
    bakeMs: +audio.bakeMs.toFixed(1),
    files,
    ...(atlasInfo ? { atlas: atlasInfo } : {})
  };
}

// @section render_preview | 生成等距抽帧预览联系表 PNG（融合抽帧直渲与整数倍索引编码）
export function renderPreview(input, { frameLimit = 8, scale = 1, layer = "front", customPalettes = [], extraAssets = [] } = {}) {
  const targetLayer = layer === "back" ? "back" : "front";
  const raw = loadVfxInput(input);
  const useDefaultReg = customPalettes.length === 0 && extraAssets.length === 0 && !(Array.isArray(raw.customPalettes) && raw.customPalettes.length > 0);
  const { project, registry } = prepareProject(raw, {
    registry: useDefaultReg ? getDefaultRegistry() : null,
    customPalettes,
    extraAssets
  });

  const W = project.stage.width;
  const H = project.stage.height;
  const N = project.clip.frameCount;
  const rawFps = project.clip.fps;
  const fps = Number.isFinite(rawFps) && rawFps > 0 ? rawFps : 24;
  const limit = Math.max(1, Math.min(24, Math.floor(Number(frameLimit) || 8)));
  const scaleK = Math.max(1, Math.min(8, Math.floor(Number(scale) || 1)));
  const indices = N <= limit
    ? [...Array(N).keys()]
    : (limit === 1
      ? [0]
      : [...new Set(Array.from({ length: limit }, (_, i) => Math.round((i * (N - 1)) / (limit - 1))))]);

  // UKL Deep Shortcut 1: render ONLY the sampled frames directly via renderClipFrames (stateless + stateful windowed warmup)
  let frames;
  if (indices.length < N) {
    const sub = renderClipFrames(project, registry, indices);
    frames = sub.frames.map(fr => fr[targetLayer]);
  } else {
    const res = renderClip(project, registry);
    frames = indices.map(i => res.frames[i][targetLayer]);
  }

  // UKL Deep Shortcut 2: fuse nearest-neighbor scaling straight into indexed PNG encoding
  const sheetW = W * indices.length;
  const pngBuf = encodePngSheetScaled(frames, W, H, indices.length, scaleK);
  return {
    png: pngBuf.toString("base64"),
    width: sheetW * scaleK,
    height: H * scaleK,
    frameWidth: W,
    frameHeight: H,
    frameCount: N,
    fps,
    frames: indices,
    scale: scaleK,
    layer: targetLayer
  };
}
