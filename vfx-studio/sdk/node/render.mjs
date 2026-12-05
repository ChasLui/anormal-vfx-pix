/**
 * Node-only render helpers shared by the CLI, agent API, and MCP server.
 * Zero external dependencies: lossless indexed/RGBA PNG via zlib, 16-bit WAV via Buffer.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRegistry } from "../assets/registry.js";
import { compileVfxFile, validateVfxFile, VFX_FILE_FORMAT } from "../core/vfx-file.js";
import { renderClip } from "../core/pipeline.js";
import { bakeClipAudio } from "../audio/clip-audio.js";
import { clamp } from "../core/math.js";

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

// Reusable 512-slot open-addressed palette hash table for fast lossless indexed PNG
const _htKeys = new Uint32Array(512);
const _htVals = new Int16Array(512);
const _pal = new Uint32Array(256);
const _emptyIdatCache = new Map();
let _pngRaw = Buffer.alloc(0);
let _pngRaw4 = Buffer.alloc(0);

// @section crc32_buf | 计算 PNG 块 CRC32 校验（优先使用原生硬件加速）
function crc32Buf(buf) {
  if (HAS_NATIVE_CRC32) return zlib.crc32(buf);
  let c = 0xffffffff;
  const tbl = CRC32_TABLE;
  for (let i = 0; i < buf.length; i++) c = tbl[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// @section png_chunk | 组装单个带长度与 CRC 的 PNG 数据块
function pngChunk(typeStr, data) {
  const len = data.length;
  const out = Buffer.allocUnsafe(12 + len);
  out.writeUInt32BE(len, 0);
  out.write(typeStr, 4, 4, "ascii");
  if (len > 0) data.copy(out, 8);
  out.writeUInt32BE(crc32Buf(out.subarray(4, 8 + len)), 8 + len);
  return out;
}

// @section encode_png | 无损 PNG 编码（自动启用 1/8 位索引色板与快速压缩）
export function encodePng(w, h, rgba) {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new RangeError(`encodePng requires positive integer dimensions, got ${w}x${h}`);
  }
  const n = w * h;
  if (!rgba || rgba.length < n * 4) {
    throw new RangeError(`encodePng buffer too small: need ${n * 4} bytes, got ${rgba?.length ?? 0}`);
  }
  if (IS_LE && (rgba.byteOffset & 3) === 0) {
    const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);

    // Fast 4-pixel-at-a-time all-zero probe before touching raw buffer or hash table
    let allZero = true;
    const n4 = n & ~3;
    let probe = 0;
    for (; probe < n4; probe += 4) {
      if ((u32[probe] | u32[probe + 1] | u32[probe + 2] | u32[probe + 3]) !== 0) { allZero = false; break; }
    }
    if (allZero) {
      for (; probe < n; probe++) {
        if (u32[probe] !== 0) { allZero = false; break; }
      }
    }

    if (allZero) {
      // 1-bit indexed all-transparent PNG (32x smaller raw stream + cached IDAT per dimension)
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 1; ihdr[9] = 3;
      const plte = Buffer.alloc(3);
      const trns = Buffer.alloc(1);
      const dimKey = `${w}x${h}`;
      let idat = _emptyIdatCache.get(dimKey);
      if (!idat) {
        const bStride = ((w + 7) >> 3) + 1;
        idat = zlib.deflateSync(Buffer.alloc(h * bStride), { level: 1 });
        if (_emptyIdatCache.size > 64) _emptyIdatCache.clear();
        _emptyIdatCache.set(dimKey, idat);
      }
      return Buffer.concat([PNG_SIG, pngChunk("IHDR", ihdr), pngChunk("PLTE", plte), pngChunk("tRNS", trns), pngChunk("IDAT", idat), IEND_CHUNK]);
    }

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
    let lastC = 0, lastIdx = 0;
    const w4 = w & ~3;

    for (let y = 0; y < h; y++) {
      const srcRow = y * w;
      const dOff = y * rawStride + 1;
      let x = 0;
      for (; x < w4; x += 4) {
        const p = srcRow + x;
        const c0 = u32[p], c1 = u32[p + 1], c2 = u32[p + 2], c3 = u32[p + 3];
        if ((c0 | c1 | c2 | c3) === 0) continue;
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
    }

    if (!tooMany) {
      // Lossless 4-bit (<=16 colors, 8x smaller) or 8-bit (<=256 colors, 4x smaller) indexed PNG
      const use4Bit = palCount <= 16;
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = use4Bit ? 4 : 8; ihdr[9] = 3;
      const plte = Buffer.allocUnsafe(palCount * 3);
      const trns = Buffer.allocUnsafe(palCount);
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
      let idat;
      if (use4Bit) {
        const stride4 = ((w + 1) >> 1) + 1;
        const len4 = h * stride4;
        if (_pngRaw4.length < len4) _pngRaw4 = Buffer.allocUnsafe(len4);
        const raw4 = _pngRaw4.subarray(0, len4);
        const pairs = w >> 1;
        const hasOdd = (w & 1) !== 0;
        for (let y = 0; y < h; y++) {
          const sOff = y * rawStride + 1;
          const dOff = y * stride4;
          raw4[dOff] = 0;
          const pOff = dOff + 1;
          for (let px = 0, sx = 0; px < pairs; px++, sx += 2) {
            raw4[pOff + px] = (raw[sOff + sx] << 4) | raw[sOff + sx + 1];
          }
          if (hasOdd) raw4[pOff + pairs] = raw[sOff + w - 1] << 4;
        }
        idat = zlib.deflateSync(raw4, { level: 1 });
      } else {
        idat = zlib.deflateSync(raw, { level: 1 });
      }
      if (lastNonOpaque >= 0) {
        return Buffer.concat([
          PNG_SIG,
          pngChunk("IHDR", ihdr),
          pngChunk("PLTE", plte),
          pngChunk("tRNS", trns.subarray(0, lastNonOpaque + 1)),
          pngChunk("IDAT", idat),
          IEND_CHUNK
        ]);
      }
      return Buffer.concat([PNG_SIG, pngChunk("IHDR", ihdr), pngChunk("PLTE", plte), pngChunk("IDAT", idat), IEND_CHUNK]);
    }
  }

  // Lossless 32-bit RGBA fallback when image has > 256 unique colors
  const stride = w * 4;
  const rowStride = 1 + stride;
  const raw = Buffer.allocUnsafe(h * rowStride);
  for (let y = 0; y < h; y++) {
    const off = y * rowStride;
    raw[off] = 0;
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), off + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([PNG_SIG, pngChunk("IHDR", ihdr), pngChunk("IDAT", zlib.deflateSync(raw, { level: 1 })), IEND_CHUNK]);
}

// @section encode_wav | 立体声 16-bit PCM WAV 快速编码（ArrayBuffer 对齐直写与精确位取整）
export function encodeWav(L, R, sr = 44100) {
  const n = Math.min(L?.length || 0, R?.length || 0);
  const safeSr = Number.isFinite(sr) && sr > 0 ? Math.round(sr) : 44100;
  const bytes = n * 4;
  const ab = new ArrayBuffer(44 + bytes);
  const buf = Buffer.from(ab);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + bytes, 4); buf.write("WAVE", 8); buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(safeSr, 24); buf.writeUInt32LE(safeSr * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(bytes, 40);
  if (IS_LE) {
    const pcm = new Int16Array(ab, 44, n * 2);
    for (let i = 0, o = 0; i < n; i++, o += 2) {
      let sl = L[i];
      if (!(sl >= -1)) sl = sl < -1 ? -1 : 0; else if (sl > 1) sl = 1;
      let sr0 = R[i];
      if (!(sr0 >= -1)) sr0 = sr0 < -1 ? -1 : 0; else if (sr0 > 1) sr0 = 1;
      const vl = sl < 0 ? sl * 32768 : sl * 32767;
      const vr = sr0 < 0 ? sr0 * 32768 : sr0 * 32767;
      // Bit-exact with Math.round for all v in [-32768, 32767]: floor(v + 0.5)
      pcm[o] = ((vl + 32768.5) | 0) - 32768;
      pcm[o + 1] = ((vr + 32768.5) | 0) - 32768;
    }
  } else {
    for (let i = 0, o = 44; i < n; i++, o += 4) {
      let sl = L[i];
      if (!(sl >= -1)) sl = sl < -1 ? -1 : 0; else if (sl > 1) sl = 1;
      let sr0 = R[i];
      if (!(sr0 >= -1)) sr0 = sr0 < -1 ? -1 : 0; else if (sr0 > 1) sr0 = 1;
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

// @section prepare_project | 校验并编译 VFX 工程与资产注册表
export function prepareProject(input, { registry = null, customPalettes = [], extraAssets = [] } = {}) {
  const raw = loadVfxInput(input);
  const palettes = [
    ...(Array.isArray(raw.customPalettes) ? raw.customPalettes : []),
    ...customPalettes
  ];
  const reg = registry || createRegistry(palettes, extraAssets);
  const isVfxFile = raw.format === VFX_FILE_FORMAT;
  if (isVfxFile) {
    const check = validateVfxFile(raw);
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
  const cleaned = String(value || "vfx")
    .replace(/[\x00-\x1f\\/:*?"<>|\s]+/g, "_")
    .replace(/^\.+/, "")
    .replace(/_+$/g, "");
  return cleaned || "vfx";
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
  const w = W * N;
  if (!IS_LE || (W & 3) !== 0) {
    return encodePng(w, H, stitchSheet(frames, W, H, N));
  }
  const f32 = new Array(N);
  let allZero = true;
  const framePixels = W * H;
  const fp4 = framePixels & ~3;
  for (let f = 0; f < N; f++) {
    const src = frames[f];
    if ((src.byteOffset & 3) !== 0) return encodePng(w, H, stitchSheet(frames, W, H, N));
    const u32 = new Uint32Array(src.buffer, src.byteOffset, framePixels);
    f32[f] = u32;
    if (allZero) {
      for (let p = 0; p < fp4; p += 4) {
        if ((u32[p] | u32[p + 1] | u32[p + 2] | u32[p + 3]) !== 0) { allZero = false; break; }
      }
    }
  }
  if (allZero) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 1; ihdr[9] = 3;
    const plte = Buffer.alloc(3);
    const trns = Buffer.alloc(1);
    const dimKey = `${w}x${H}`;
    let idat = _emptyIdatCache.get(dimKey);
    if (!idat) {
      const bStride = ((w + 7) >> 3) + 1;
      idat = zlib.deflateSync(Buffer.alloc(H * bStride), { level: 1 });
      if (_emptyIdatCache.size > 64) _emptyIdatCache.clear();
      _emptyIdatCache.set(dimKey, idat);
    }
    return Buffer.concat([PNG_SIG, pngChunk("IHDR", ihdr), pngChunk("PLTE", plte), pngChunk("tRNS", trns), pngChunk("IDAT", idat), IEND_CHUNK]);
  }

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
  let lastC = 0, lastIdx = 0;

  for (let f = 0; f < N && !tooMany; f++) {
    const u32 = f32[f];
    const xBase = f * W + 1;
    for (let y = 0; y < H; y++) {
      const srcRow = y * W;
      const dOff = y * rawStride + xBase;
      for (let x = 0; x < W; x += 4) {
        const p = srcRow + x;
        const c0 = u32[p], c1 = u32[p + 1], c2 = u32[p + 2], c3 = u32[p + 3];
        if ((c0 | c1 | c2 | c3) === 0) continue;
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
    }
  }

  if (!tooMany) {
    const use4Bit = palCount <= 16;
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = use4Bit ? 4 : 8; ihdr[9] = 3;
    const plte = Buffer.allocUnsafe(palCount * 3);
    const trns = Buffer.allocUnsafe(palCount);
    let lastNonOpaque = -1;
    for (let i = 0; i < palCount; i++) {
      const c = pal[i];
      const o = i * 3;
      plte[o] = c & 255; plte[o + 1] = (c >>> 8) & 255; plte[o + 2] = (c >>> 16) & 255;
      const a = c >>> 24;
      trns[i] = a;
      if (a < 255) lastNonOpaque = i;
    }
    let idat;
    if (use4Bit) {
      const stride4 = ((w + 1) >> 1) + 1;
      const len4 = H * stride4;
      if (_pngRaw4.length < len4) _pngRaw4 = Buffer.allocUnsafe(len4);
      const raw4 = _pngRaw4.subarray(0, len4);
      const pairs = w >> 1;
      const hasOdd = (w & 1) !== 0;
      for (let y = 0; y < H; y++) {
        const sOff = y * rawStride + 1;
        const dOff = y * stride4;
        raw4[dOff] = 0;
        const pOff = dOff + 1;
        for (let px = 0, sx = 0; px < pairs; px++, sx += 2) {
          raw4[pOff + px] = (raw[sOff + sx] << 4) | raw[sOff + sx + 1];
        }
        if (hasOdd) raw4[pOff + pairs] = raw[sOff + w - 1] << 4;
      }
      idat = zlib.deflateSync(raw4, { level: 1 });
    } else {
      idat = zlib.deflateSync(raw, { level: 1 });
    }
    if (lastNonOpaque >= 0) {
      return Buffer.concat([PNG_SIG, pngChunk("IHDR", ihdr), pngChunk("PLTE", plte), pngChunk("tRNS", trns.subarray(0, lastNonOpaque + 1)), pngChunk("IDAT", idat), IEND_CHUNK]);
    }
    return Buffer.concat([PNG_SIG, pngChunk("IHDR", ihdr), pngChunk("PLTE", plte), pngChunk("IDAT", idat), IEND_CHUNK]);
  }
  return encodePng(w, H, stitchSheet(frames, W, H, N));
}

// @section render_to_dir | 离线渲染序列图、音频与元数据到输出目录
export function renderToDir(input, outDir, { prefix = "", customPalettes = [], extraAssets = [] } = {}) {
  if (!outDir) throw new Error("renderToDir requires an outDir");
  const absOut = path.resolve(outDir);
  const { project, registry } = prepareProject(input, { customPalettes, extraAssets });
  fs.mkdirSync(absOut, { recursive: true });

  const res = renderClip(project, registry);
  const audio = bakeClipAudio(res, project, registry);
  const { width: W, height: H, frameCount: N, fps } = res;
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
    fps,
    bakeMs: audio.bakeMs,
    telemetry: res.telemetry
  }, null, 2));

  return {
    ok: true,
    pipeline: "pixel",
    outDir: absOut,
    name: base,
    frameWidth: W,
    frameHeight: H,
    frameCount: N,
    frames: N,
    fps,
    bakeMs: +audio.bakeMs.toFixed(1),
    files
  };
}

// @section render_preview | 生成等距抽帧预览联系表 PNG
export function renderPreview(input, { frameLimit = 8, scale = 1, layer = "front", customPalettes = [], extraAssets = [] } = {}) {
  const targetLayer = layer === "back" ? "back" : "front";
  const { project, registry } = prepareProject(input, { customPalettes, extraAssets });
  const res = renderClip(project, registry);
  const { width: W, height: H, frameCount: N, fps } = res;
  const limit = Math.max(1, Math.min(24, Math.floor(Number(frameLimit) || 8)));
  const scaleK = Math.max(1, Math.min(8, Math.floor(Number(scale) || 1)));
  const indices = N <= limit
    ? [...Array(N).keys()]
    : (limit === 1
      ? [0]
      : [...new Set(Array.from({ length: limit }, (_, i) => Math.round((i * (N - 1)) / (limit - 1))))]);
  const frames = indices.map(i => res.frames[i][targetLayer]);
  const sheetW = W * indices.length;
  const pngBuf = scaleK === 1
    ? encodePngSheet(frames, W, H, indices.length)
    : (() => {
        const up = upscaleNearest(stitchSheet(frames, W, H, indices.length), sheetW, H, scaleK);
        return encodePng(up.width, up.height, up.rgba);
      })();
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
