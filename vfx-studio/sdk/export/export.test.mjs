import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import {
  encodeGifRgbaFrames,
  composeRenderFramesRgba,
  encodeApngRgbaFrames,
  encodePngRgba,
  normalizeAnchor,
  packSpriteSheet,
  formatAsepriteJson,
  formatGodotTres,
  formatPhaserAtlas,
  formatUnityAtlas,
  formatCssKeyframes,
  buildEngineExports,
  encodeZip,
  decodeZipEntries
} from "./index.js";
import {
  buildMc3dPackFiles,
  exportMc3dPackZip,
  deterministicUuid,
  encodeWavPcm16Bytes
} from "../mc3d/pack-builder.js";

const EXPORT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SDK_DIR = path.resolve(EXPORT_DIR, "..");
const TEMPLATES_DIR = path.join(SDK_DIR, "templates");

// @section test_crc32_ref | 测试用独立 IEEE 802.3 CRC32 参考实现
function refCrc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// @section test_parse_png_chunks | 解析 PNG 或 APNG 字节流为块列表并校验签名
function parsePngChunks(bytes) {
  assert.ok(bytes instanceof Uint8Array);
  assert.deepEqual(Array.from(bytes.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks = [];
  let off = 8;
  while (off < bytes.length) {
    const len = dv.getUint32(off, false);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    const data = bytes.subarray(off + 8, off + 8 + len);
    const storedCrc = dv.getUint32(off + 8 + len, false);
    const computedCrc = refCrc32(bytes.subarray(off + 4, off + 8 + len));
    assert.equal(storedCrc, computedCrc, `CRC32 mismatch on chunk ${type}`);
    chunks.push({ type, len, data, crc: storedCrc });
    off += 12 + len;
  }
  assert.equal(off, bytes.length);
  return chunks;
}

// @section test_decode_gif89a | 完整 GIF89a 字节流解析与 LZW 解码器用于往返校验
function decodeGif89a(bytes) {
  assert.ok(bytes instanceof Uint8Array);
  const header = String.fromCharCode(...bytes.subarray(0, 6));
  assert.equal(header, "GIF89a");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = dv.getUint16(6, true);
  const height = dv.getUint16(8, true);
  const packed = bytes[10];
  const hasGct = (packed & 0x80) !== 0;
  const gctSize = hasGct ? (1 << ((packed & 0x07) + 1)) : 0;
  const bgIndex = bytes[11];
  let off = 13;
  const gct = [];
  if (hasGct) {
    for (let i = 0; i < gctSize; i++) {
      gct.push([bytes[off], bytes[off + 1], bytes[off + 2]]);
      off += 3;
    }
  }
  let netscapeLoop = null;
  let lastGce = null;
  const frames = [];

  const readSubBlocks = () => {
    const parts = [];
    let total = 0;
    while (true) {
      const sz = bytes[off++];
      if (sz === 0) break;
      const slice = bytes.subarray(off, off + sz);
      parts.push(slice);
      total += sz;
      off += sz;
    }
    const out = new Uint8Array(total);
    let p = 0;
    for (const part of parts) {
      out.set(part, p);
      p += part.length;
    }
    return out;
  };

  const lzwDecode = (minCodeSize, data, pixelCount) => {
    const clearCode = 1 << minCodeSize;
    const eoiCode = clearCode + 1;
    let codeSize = minCodeSize + 1;
    let nextCode = eoiCode + 1;
    let dict = [];
    const resetDict = () => {
      dict = [];
      for (let i = 0; i < clearCode; i++) dict[i] = [i];
      dict[clearCode] = null;
      dict[eoiCode] = null;
      codeSize = minCodeSize + 1;
      nextCode = eoiCode + 1;
    };
    resetDict();

    let bitPos = 0;
    const readCode = () => {
      let code = 0;
      for (let b = 0; b < codeSize; b++) {
        const byteIdx = bitPos >> 3;
        const bitIdx = bitPos & 7;
        assert.ok(byteIdx < data.length, "Unexpected EOF in GIF LZW stream");
        code |= ((data[byteIdx] >>> bitIdx) & 1) << b;
        bitPos++;
      }
      return code;
    };

    const out = [];
    let prev = null;
    while (true) {
      const code = readCode();
      if (code === clearCode) {
        resetDict();
        prev = null;
        continue;
      }
      if (code === eoiCode) break;
      let entry;
      if (code < nextCode && dict[code]) {
        entry = dict[code];
      } else if (code === nextCode && prev) {
        entry = prev.concat(prev[0]);
      } else {
        throw new Error(`Invalid LZW code ${code} (nextCode=${nextCode})`);
      }
      for (let i = 0; i < entry.length; i++) out.push(entry[i]);
      if (prev && nextCode < 4096) {
        dict[nextCode++] = prev.concat(entry[0]);
        if (nextCode === (1 << codeSize) && codeSize < 12) {
          codeSize++;
        }
      }
      prev = entry;
    }
    assert.equal(out.length, pixelCount, "Decoded GIF frame pixel count mismatch");
    return new Uint8Array(out);
  };

  while (off < bytes.length) {
    const intro = bytes[off++];
    if (intro === 0x3b) break;
    if (intro === 0x21) {
      const label = bytes[off++];
      if (label === 0xf9) {
        const blkSize = bytes[off++];
        assert.equal(blkSize, 4);
        const gcePacked = bytes[off++];
        const delayCs = dv.getUint16(off, true);
        off += 2;
        const transparentIndex = bytes[off++];
        assert.equal(bytes[off++], 0x00);
        lastGce = {
          disposal: (gcePacked >>> 2) & 0x07,
          hasTransparency: (gcePacked & 0x01) !== 0,
          delayCs,
          transparentIndex
        };
      } else if (label === 0xff) {
        const blkSize = bytes[off++];
        assert.equal(blkSize, 11);
        const appId = String.fromCharCode(...bytes.subarray(off, off + 11));
        off += 11;
        const payload = readSubBlocks();
        if (appId === "NETSCAPE2.0") {
          assert.equal(payload[0], 1);
          netscapeLoop = payload[1] | (payload[2] << 8);
        }
      } else {
        readSubBlocks();
      }
    } else if (intro === 0x2c) {
      const left = dv.getUint16(off, true);
      const top = dv.getUint16(off + 2, true);
      const w = dv.getUint16(off + 4, true);
      const h = dv.getUint16(off + 6, true);
      const imgPacked = bytes[off + 8];
      off += 9;
      assert.equal(imgPacked, 0);
      const minCodeSize = bytes[off++];
      const lzwBytes = readSubBlocks();
      const indices = lzwDecode(minCodeSize, lzwBytes, w * h);
      frames.push({ left, top, width: w, height: h, gce: lastGce, indices });
      lastGce = null;
    } else {
      throw new Error(`Unexpected GIF block introducer 0x${intro.toString(16)}`);
    }
  }
  assert.equal(off, bytes.length);
  return { width, height, bgIndex, gct, netscapeLoop, frames };
}

// @section test_make_rgba_frame | 生成确定性像素测试帧辅助函数
function makeRgbaFrame(w, h, fn) {
  const buf = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = fn(x, y);
      const o = (y * w + x) * 4;
      buf[o] = c[0];
      buf[o + 1] = c[1];
      buf[o + 2] = c[2];
      buf[o + 3] = c[3];
    }
  }
  return buf;
}

// @section test_gif_basic_roundtrip | 校验 GIF89a 魔数、透明索引、NETSCAPE2.0 与无损多帧解码
test("GIF89a lossless multi-frame encode & LZW round-trip decode", () => {
  const W = 12;
  const H = 10;
  const f0 = makeRgbaFrame(W, H, (x, y) => {
    if (x >= 2 && x <= 5 && y >= 2 && y <= 5) return [255, 80, 20, 255];
    if (x === 8 && y === 7) return [40, 220, 255, 255];
    return [0, 0, 0, 0];
  });
  const f1 = makeRgbaFrame(W, H, (x, y) => {
    if (x >= 4 && x <= 9 && y >= 3 && y <= 6) return [255, 240, 120, 255];
    if (x === 1 && y === 1) return [255, 80, 20, 10]; // below alphaThreshold=16 -> transparent
    return [0, 0, 0, 0];
  });

  const gif = encodeGifRgbaFrames([f0, f1], W, H, { fps: 20, loop: 0, scale: 1 });
  assert.equal(gif[gif.length - 1], 0x3b);

  const decoded = decodeGif89a(gif);
  assert.equal(decoded.width, W);
  assert.equal(decoded.height, H);
  assert.equal(decoded.netscapeLoop, 0);
  assert.equal(decoded.frames.length, 2);

  for (let f = 0; f < 2; f++) {
    const df = decoded.frames[f];
    assert.equal(df.gce.disposal, 2);
    assert.equal(df.gce.hasTransparency, true);
    assert.equal(df.gce.transparentIndex, 0);
    assert.equal(df.gce.delayCs, 5); // round(100 / 20) = 5
  }

  // Pixel-exact verification for frame 0
  const idx0 = decoded.frames[0].indices;
  assert.equal(idx0[0], 0); // transparent corner
  const c0 = decoded.gct[idx0[3 * W + 3]];
  assert.deepEqual(c0, [255, 80, 20]);
  const c1 = decoded.gct[idx0[7 * W + 8]];
  assert.deepEqual(c1, [40, 220, 255]);

  // Pixel with alpha=10 (< alphaThreshold=16) becomes transparent index 0
  const idx1 = decoded.frames[1].indices;
  assert.equal(idx1[1 * W + 1], 0);
  assert.deepEqual(decoded.gct[idx1[4 * W + 5]], [255, 240, 120]);
});

// @section test_gif_quantize_and_scale | 校验超 255 色量化回退、12 位 LZW 溢出与 scale=2 放大
test("GIF89a >255 color Median-Cut fallback, 12-bit LZW reset, and scale=2", () => {
  const W = 32;
  const H = 32;
  // 1024 unique opaque colors (>255) to force Median-Cut quantization
  const f0 = makeRgbaFrame(W, H, (x, y) => [
    (x * 8) & 255,
    (y * 8) & 255,
    ((x * 3 + y * 5) * 4) & 255,
    255
  ]);
  const f1 = makeRgbaFrame(W, H, (x, y) => [
    ((x * 7 + 33) * 3) & 255,
    ((y * 11 + 17) * 5) & 255,
    ((x ^ y) * 9) & 255,
    255
  ]);

  const gif = encodeGifRgbaFrames([f0, f1], W, H, { fps: 24, scale: 2, transparentBg: true });
  const decoded = decodeGif89a(gif);
  assert.equal(decoded.width, W * 2);
  assert.equal(decoded.height, H * 2);
  assert.equal(decoded.gct.length, 256);
  assert.equal(decoded.frames.length, 2);
  assert.equal(decoded.frames[0].indices.length, W * 2 * H * 2);

  // Verify 2x2 nearest-neighbor block uniformity
  const idx = decoded.frames[0].indices;
  const stride = W * 2;
  for (let y = 0; y < H; y += 4) {
    for (let x = 0; x < W; x += 4) {
      const p00 = idx[(y * 2) * stride + x * 2];
      const p01 = idx[(y * 2) * stride + x * 2 + 1];
      const p10 = idx[(y * 2 + 1) * stride + x * 2];
      const p11 = idx[(y * 2 + 1) * stride + x * 2 + 1];
      assert.equal(p00, p01);
      assert.equal(p00, p10);
      assert.equal(p00, p11);
      assert.ok(p00 > 0, "Opaque pixels must not map to transparent slot 0");
    }
  }

  // Stress 12-bit LZW table overflow (>4096 transitions) on 100x100 pseudo-random pattern
  const LW = 96;
  const LH = 96;
  const noisy = makeRgbaFrame(LW, LH, (x, y) => {
    const h = Math.imul(x * 374761393 + y * 668265263, 1274126177) >>> 0;
    return [(h & 7) * 36, ((h >>> 3) & 7) * 36, ((h >>> 6) & 7) * 36, 255];
  });
  const gifLarge = encodeGifRgbaFrames([noisy], LW, LH, { fps: 12, transparentBg: false });
  const decLarge = decodeGif89a(gifLarge);
  assert.equal(decLarge.frames[0].indices.length, LW * LH);
  assert.equal(decLarge.frames[0].gce.hasTransparency, false);
});

// @section test_compose_render_frames | 校验前后景 Alpha 合成与可选背景色渲染
test("composeRenderFramesRgba composites front over back with optional bgRgb", () => {
  const W = 4;
  const H = 2;
  const front = new Uint8ClampedArray(W * H * 4);
  const back = new Uint8ClampedArray(W * H * 4);

  // Pixel 0: opaque front over back
  front.set([200, 100, 50, 255], 0);
  back.set([10, 20, 30, 255], 0);

  // Pixel 1: transparent front, opaque back
  back.set([40, 80, 120, 255], 4);

  // Pixel 2: 50% front over opaque back
  front.set([255, 0, 0, 128], 8);
  back.set([0, 0, 255, 255], 8);

  // Pixel 3: both transparent
  const render = { width: W, height: H, frames: [{ front, back }] };

  const transparentOut = composeRenderFramesRgba(render);
  assert.equal(transparentOut.length, 1);
  assert.ok(transparentOut[0] instanceof Uint8Array);
  assert.deepEqual(Array.from(transparentOut[0].subarray(0, 4)), [200, 100, 50, 255]);
  assert.deepEqual(Array.from(transparentOut[0].subarray(4, 8)), [40, 80, 120, 255]);
  assert.ok(transparentOut[0][8] > 120 && transparentOut[0][10] > 110 && transparentOut[0][11] === 255);
  assert.deepEqual(Array.from(transparentOut[0].subarray(12, 16)), [0, 0, 0, 0]);

  const bgOut = composeRenderFramesRgba(render, { bgRgb: [16, 24, 32] });
  assert.deepEqual(Array.from(bgOut[0].subarray(12, 16)), [16, 24, 32, 255]);
});

// @section test_apng_and_png_encoding | 校验 APNG 结构、序列号单调性、CRC32 与单帧 PNG 解压还原
test("APNG multi-frame chunks, monotonic sequence numbers, CRC32, and pixel-exact inflate", () => {
  const W = 8;
  const H = 6;
  const frames = [
    makeRgbaFrame(W, H, (x, y) => [(x * 30) & 255, (y * 40) & 255, 100, (x + y) % 2 === 0 ? 255 : 0]),
    makeRgbaFrame(W, H, (x, y) => [255 - x * 20, 80, (y * 35) & 255, 180]),
    makeRgbaFrame(W, H, (x, y) => [10, 200, 250, x === y ? 255 : 64])
  ];

  const apng = encodeApngRgbaFrames(frames, W, H, { fps: 24, loop: 0, scale: 2 });
  const chunks = parsePngChunks(apng);
  const types = chunks.map(c => c.type);
  assert.deepEqual(types, ["IHDR", "acTL", "fcTL", "IDAT", "fcTL", "fdAT", "fcTL", "fdAT", "IEND"]);

  const ihdrDv = new DataView(chunks[0].data.buffer, chunks[0].data.byteOffset, chunks[0].data.byteLength);
  assert.equal(ihdrDv.getUint32(0, false), W * 2);
  assert.equal(ihdrDv.getUint32(4, false), H * 2);
  assert.equal(chunks[0].data[8], 8);
  assert.equal(chunks[0].data[9], 6);

  const actlDv = new DataView(chunks[1].data.buffer, chunks[1].data.byteOffset, chunks[1].data.byteLength);
  assert.equal(actlDv.getUint32(0, false), 3);
  assert.equal(actlDv.getUint32(4, false), 0);

  // Verify strictly monotonic sequence numbers 0, 1, 2, 3, 4 across fcTL & fdAT
  const seqs = [];
  for (const ch of chunks) {
    if (ch.type === "fcTL" || ch.type === "fdAT") {
      const dv = new DataView(ch.data.buffer, ch.data.byteOffset, ch.data.byteLength);
      seqs.push(dv.getUint32(0, false));
    }
    if (ch.type === "fcTL") {
      const dv = new DataView(ch.data.buffer, ch.data.byteOffset, ch.data.byteLength);
      assert.equal(dv.getUint32(4, false), W * 2);
      assert.equal(dv.getUint32(8, false), H * 2);
      assert.equal(dv.getUint16(20, false), 1);
      assert.equal(dv.getUint16(22, false), 24);
      assert.equal(ch.data[24], 1); // DISPOSE_OP_BACKGROUND
      assert.equal(ch.data[25], 0); // BLEND_OP_SOURCE
    }
  }
  assert.deepEqual(seqs, [0, 1, 2, 3, 4]);

  // Inflate IDAT & fdAT payloads to guarantee zero WASM memory corruption and exact pixels
  const rowStride = 1 + W * 2 * 4;
  const payloads = [chunks[3].data, chunks[5].data.subarray(4), chunks[7].data.subarray(4)];
  for (let f = 0; f < 3; f++) {
    const raw = zlib.inflateSync(payloads[f]);
    assert.equal(raw.length, H * 2 * rowStride);
    // Spot-check scaled pixels match source frame
    for (let y = 0; y < H; y++) {
      const rowOff = (y * 2) * rowStride;
      assert.equal(raw[rowOff], 0);
      for (let x = 0; x < W; x++) {
        const si = (y * W + x) * 4;
        const di = rowOff + 1 + (x * 2) * 4;
        assert.deepEqual(
          Array.from(raw.subarray(di, di + 4)),
          Array.from(frames[f].subarray(si, si + 4))
        );
      }
    }
  }

  // Single-frame encodePngRgba verification
  const png = encodePngRgba(frames[0], W, H, { scale: 1 });
  const pngChunks = parsePngChunks(png);
  assert.deepEqual(pngChunks.map(c => c.type), ["IHDR", "IDAT", "IEND"]);
  const raw0 = zlib.inflateSync(pngChunks[1].data);
  assert.equal(raw0.length, H * (1 + W * 4));
  assert.deepEqual(Array.from(raw0.subarray(1, 5)), Array.from(frames[0].subarray(0, 4)));
});

// @section test_atlas_pack_and_engines | 校验雪碧图裁切打包、空帧占位及五大引擎导出清单
test("packSpriteSheet (trim=false & trim=true + empty placeholder) and 5-engine exporters", () => {
  const W = 16;
  const H = 16;
  // Frame 0: pixels in [4..9, 2..7] (6x6)
  const f0 = makeRgbaFrame(W, H, (x, y) => (x >= 4 && x <= 9 && y >= 2 && y <= 7 ? [255, 128, 0, 255] : [0, 0, 0, 0]));
  // Frame 1: completely empty -> 1x1 placeholder when trimmed
  const f1 = new Uint8Array(W * H * 4);
  // Frame 2: pixels in [1..3, 10..14] (3x5)
  const f2 = makeRgbaFrame(W, H, (x, y) => (x >= 1 && x <= 3 && y >= 10 && y <= 14 ? [50, 200, 255, 255] : [0, 0, 0, 0]));
  // Frame 3: full-frame non-empty corners
  const f3 = makeRgbaFrame(W, H, (x, y) => ((x === 0 && y === 0) || (x === 15 && y === 15) ? [255, 255, 255, 255] : [0, 0, 0, 0]));

  // 1) Untrimmed strip
  const unpackedStrip = packSpriteSheet([f0, f1, f2, f3], W, H, { cols: 4, trim: false, padding: 0, scale: 1 });
  assert.equal(unpackedStrip.sheetWidth, 64);
  assert.equal(unpackedStrip.sheetHeight, 16);
  assert.equal(unpackedStrip.cols, 4);
  assert.equal(unpackedStrip.rows, 1);
  assert.equal(unpackedStrip.frames.every(f => !f.trimmed), true);

  const cssStrip = formatCssKeyframes(unpackedStrip, { imageName: "slash.png", fps: 24, name: "slash" });
  assert.match(cssStrip, /image-rendering:\s*pixelated/);
  assert.match(cssStrip, /steps\(4\)/);
  assert.match(cssStrip, /@keyframes\s+vfx-slash-frames/);

  // 2) Trimmed 2x2 grid with padding=2
  const packed = packSpriteSheet([f0, f1, f2, f3], W, H, { cols: 2, trim: true, padding: 2, scale: 1 });
  assert.equal(packed.cols, 2);
  assert.equal(packed.rows, 2);
  assert.equal(packed.frames.length, 4);

  // Frame 0: 6x6 at (0, 0)
  assert.deepEqual(packed.frames[0].spriteSourceSize, { x: 4, y: 2, w: 6, h: 6 });
  assert.equal(packed.frames[0].w, 6);
  assert.equal(packed.frames[0].h, 6);
  assert.equal(packed.frames[0].trimmed, true);

  // Frame 1: empty -> 1x1 placeholder at (6 + 2 = 8, 0)
  assert.equal(packed.frames[1].w, 1);
  assert.equal(packed.frames[1].h, 1);
  assert.equal(packed.frames[1].x, 8);
  assert.equal(packed.frames[1].y, 0);
  assert.equal(packed.frames[1].trimmed, true);

  // Frame 2: 3x5 on row 1 -> y = 6 + 2 = 8
  assert.deepEqual(packed.frames[2].spriteSourceSize, { x: 1, y: 10, w: 3, h: 5 });
  assert.equal(packed.frames[2].x, 0);
  assert.equal(packed.frames[2].y, 8);

  // Frame 3: untrimmed 16x16 at x = 3 + 2 = 5, y = 8
  assert.equal(packed.frames[3].x, 5);
  assert.equal(packed.frames[3].y, 8);
  assert.equal(packed.frames[3].w, 16);
  assert.equal(packed.frames[3].h, 16);
  assert.equal(packed.frames[3].trimmed, false);
  assert.equal(packed.sheetWidth, 21); // max(6+2+1=9, 3+2+16=21)
  assert.equal(packed.sheetHeight, 24); // 6 + 2 + 16

  // Verify blitted pixel in sheet RGBA for Frame 0 (0,0) corresponds to f0(4,2)
  assert.deepEqual(Array.from(packed.rgba.subarray(0, 4)), [255, 128, 0, 255]);

  // 3) All 5 engine exports with impact events
  const events = [{ frame: 2, type: "impact", label: "hit" }];
  const exportsAll = buildEngineExports(packed, {
    formats: ["aseprite", "godot", "phaser", "unity", "css"],
    imageName: "fire_slash.png",
    fps: 24,
    name: "fire_slash",
    loop: false,
    pixelsPerUnit: 16,
    events
  });

  // Aseprite JSON
  assert.equal(exportsAll.aseprite.meta.image, "fire_slash.png");
  assert.equal(exportsAll.aseprite.meta.frameTags[0].name, "fire_slash");
  assert.equal(exportsAll.aseprite.meta.frameTags[0].to, 3);
  assert.deepEqual(exportsAll.aseprite.meta.vfxEvents, events);
  assert.deepEqual(exportsAll.aseprite.frames["fire_slash_0000.png"].frame, { x: 0, y: 0, w: 6, h: 6 });

  // Godot 4 .tres
  assert.match(exportsAll.godot, /^\[gd_resource type="SpriteFrames" load_steps=6 format=3\]/);
  assert.match(exportsAll.godot, /region = Rect2\(0, 0, 6, 6\)/);
  assert.match(exportsAll.godot, /margin = Rect2\(4, 2, 10, 10\)/);
  assert.match(exportsAll.godot, /"loop": false/);
  assert.match(exportsAll.godot, /"speed": 24\.0/);

  // Phaser 3 MultiAtlas
  assert.equal(exportsAll.phaser.textures[0].image, "fire_slash.png");
  assert.equal(exportsAll.phaser.textures[0].frames.length, 4);
  assert.deepEqual(exportsAll.phaser.textures[0].frames[2].frame, { x: 0, y: 8, w: 3, h: 5 });
  assert.deepEqual(exportsAll.phaser.meta.vfxEvents, events);

  // Unity Sprite Sheet (bottom-left Y inversion: y = sheetHeight - frame.y - frame.h)
  assert.equal(exportsAll.unity.pixelsPerUnit, 16);
  assert.equal(exportsAll.unity.sprites.length, 4);
  assert.equal(exportsAll.unity.sprites[0].rect.y, packed.sheetHeight - 0 - 6);
  assert.equal(exportsAll.unity.sprites[2].rect.y, packed.sheetHeight - 8 - 5);
  assert.equal(exportsAll.unity.sprites[3].rect.y, packed.sheetHeight - 8 - 16);
  assert.deepEqual(exportsAll.unity.events, events);

  // Trimmed CSS keyframes
  assert.match(exportsAll.css, /::before/);
  assert.match(exportsAll.css, /image-rendering:\s*pixelated/);
  assert.match(exportsAll.css, /left: 4px; top: 2px; width: 6px; height: 6px;/);

  // Direct formatters match buildEngineExports
  assert.deepEqual(formatAsepriteJson(packed, { imageName: "fire_slash.png", fps: 24, name: "fire_slash", events }), exportsAll.aseprite);
  assert.equal(formatGodotTres(packed, { imageName: "fire_slash.png", fps: 24, name: "fire_slash", loop: false, events }), exportsAll.godot);
  assert.deepEqual(formatPhaserAtlas(packed, { imageName: "fire_slash.png", fps: 24, name: "fire_slash", events }), exportsAll.phaser);
  assert.deepEqual(formatUnityAtlas(packed, { imageName: "fire_slash.png", fps: 24, name: "fire_slash", pixelsPerUnit: 16, events }), exportsAll.unity);

  // Non-loop single-row untrimmed CSS strip must hold on the final frame (not past sheetWidth)
  const untrimmedStrip = packSpriteSheet([f0, f1, f2], W, H, { trim: false, cols: 3 });
  const cssOnce = formatCssKeyframes(untrimmedStrip, { imageName: "strip.png", fps: 24, name: "strip", loop: false });
  assert.match(cssOnce, /100% \{ background-position: -32px -0px; \}/);
  assert.doesNotMatch(cssOnce, /background-position: -48px 0px/);
  const cssLoop = formatCssKeyframes(untrimmedStrip, { imageName: "strip.png", fps: 24, name: "strip", loop: true });
  assert.match(cssLoop, /steps\(3\) infinite/);
});

// @section test_apng_large_multiblock | 校验超过 65535 字节的多块无损 PNG/APNG 压缩解压一致性
test("encodePngRgba & encodeApngRgbaFrames handle >65535 raw scanline bytes cleanly", () => {
  const W = 130;
  const H = 130; // rawLen = 130 * (1 + 520) = 67730 > 65535
  const f0 = makeRgbaFrame(W, H, (x, y) => [(x * 3) & 255, (y * 5) & 255, (x ^ y) & 255, 255]);
  const f1 = makeRgbaFrame(W, H, (x, y) => [((x + 17) * 7) & 255, (y * 2) & 255, 190, 200]);

  const png = encodePngRgba(f0, W, H, { scale: 1 });
  const pngChunks = parsePngChunks(png);
  const rawPng = zlib.inflateSync(pngChunks[1].data);
  const rowStride = 1 + W * 4;
  assert.equal(rawPng.length, H * rowStride);
  const lastRowOff = (H - 1) * rowStride + 1 + (W - 1) * 4;
  const srcLastOff = ((H - 1) * W + (W - 1)) * 4;
  assert.deepEqual(
    Array.from(rawPng.subarray(lastRowOff, lastRowOff + 4)),
    Array.from(f0.subarray(srcLastOff, srcLastOff + 4))
  );

  const apng = encodeApngRgbaFrames([f0, f1], W, H, { fps: 29.97, loop: 2, scale: 1 });
  const apngChunks = parsePngChunks(apng);
  assert.deepEqual(apngChunks.map(c => c.type), ["IHDR", "acTL", "fcTL", "IDAT", "fcTL", "fdAT", "IEND"]);
  const rawF1 = zlib.inflateSync(apngChunks[5].data.subarray(4));
  assert.equal(rawF1.length, H * rowStride);
  assert.deepEqual(
    Array.from(rawF1.subarray(lastRowOff, lastRowOff + 4)),
    Array.from(f1.subarray(srcLastOff, srcLastOff + 4))
  );
});

// @section test_all_transparent_gif | 校验全透明帧 GIF 编码边界安全
test("GIF89a handles all-transparent frames without throwing", () => {
  const empty = new Uint8Array(8 * 8 * 4);
  const gif = encodeGifRgbaFrames([empty, empty], 8, 8, { fps: 60, transparentBg: true });
  const decoded = decodeGif89a(gif);
  assert.equal(decoded.width, 8);
  assert.equal(decoded.height, 8);
  assert.equal(decoded.frames.length, 2);
  assert.equal(decoded.frames[0].gce.delayCs, 2);
  assert.equal(decoded.frames[0].indices.every(v => v === 0), true);
});

// @section test_anchor_and_loop_semantics | 校验 normalizeAnchor 五大引擎双倍缩放换算与 GIF/APNG 循环语义
test("normalizeAnchor maps vfx.json ground anchor accurately across all 5 engines at scale=1 and scale=2, plus GIF/APNG loop flags", () => {
  const groundAnchor = { type: "ground", offset: [16, -32], scale: 1 };
  // On 128x128: base=(0.5, 0.85), offset=[+16, -32] => x=0.5 + 0.125 = 0.625, y=0.85 - 0.25 = 0.6
  assert.deepEqual(normalizeAnchor(groundAnchor, { w: 128, h: 128 }), { x: 0.625, y: 0.6 });
  assert.deepEqual(normalizeAnchor({ type: "caster_to_target", offset: [0, 0] }, { w: 128, h: 128 }), { x: 0.15, y: 0.5 });
  assert.deepEqual(normalizeAnchor({ x: 0.25, y: 0.75 }), { x: 0.25, y: 0.75 });
  assert.deepEqual(normalizeAnchor(null), { x: 0.5, y: 0.5 });

  const W = 128;
  const H = 128;
  const f0 = makeRgbaFrame(W, H, (x, y) => (x >= 48 && x <= 79 && y >= 48 && y <= 79 ? [255, 160, 40, 255] : [0, 0, 0, 0]));
  const f1 = makeRgbaFrame(W, H, (x, y) => (x >= 40 && x <= 87 && y >= 40 && y <= 87 ? [80, 220, 255, 255] : [0, 0, 0, 0]));

  for (const scale of [1, 2]) {
    const packed = packSpriteSheet([f0, f1], W, H, { cols: 2, trim: false, padding: 0, scale });
    const out = buildEngineExports(packed, {
      formats: ["aseprite", "godot", "phaser", "unity", "css"],
      imageName: "anchor_demo.png",
      fps: 24,
      name: "anchor_demo",
      loop: true,
      anchor: groundAnchor
    });

    assert.deepEqual(out.aseprite.meta.anchor, { x: 0.625, y: 0.6 }, `aseprite anchor mismatch at scale=${scale}`);
    assert.match(out.godot, /metadata\/vfx_anchor = Vector2\(0\.625, 0\.6\)/, `godot anchor mismatch at scale=${scale}`);
    assert.deepEqual(out.phaser.meta.anchor, { x: 0.625, y: 0.6 }, `phaser meta anchor mismatch at scale=${scale}`);
    assert.deepEqual(out.phaser.textures[0].frames[0].anchor, { x: 0.625, y: 0.6 }, `phaser frame anchor mismatch at scale=${scale}`);
    assert.deepEqual(out.unity.anchor, { x: 0.625, y: 0.6 }, `unity anchor mismatch at scale=${scale}`);
    assert.deepEqual(out.unity.sprites[0].pivot, { x: 0.625, y: 0.4 }, `unity pivot mismatch at scale=${scale}`);
    assert.match(out.css, /transform-origin:\s*62\.5% 60%;/, `css transform-origin mismatch at scale=${scale}`);
  }

  // GIF loop: false (no NETSCAPE2.0) vs loop: 0 & loop: true (NETSCAPE2.0 infinite loop=0)
  const smallA = makeRgbaFrame(8, 8, (x, y) => (x === 3 && y === 3 ? [255, 40, 40, 255] : [0, 0, 0, 0]));
  const smallB = makeRgbaFrame(8, 8, (x, y) => (x === 4 && y === 4 ? [40, 200, 255, 255] : [0, 0, 0, 0]));

  const gifOnce = decodeGif89a(encodeGifRgbaFrames([smallA, smallB], 8, 8, { fps: 20, loop: false }));
  assert.equal(gifOnce.netscapeLoop, null, "GIF loop:false must omit NETSCAPE2.0 extension");

  const gifInf = decodeGif89a(encodeGifRgbaFrames([smallA, smallB], 8, 8, { fps: 20, loop: 0 }));
  assert.equal(gifInf.netscapeLoop, 0, "GIF loop:0 must emit NETSCAPE2.0 loop=0");

  const gifBoolTrue = decodeGif89a(encodeGifRgbaFrames([smallA, smallB], 8, 8, { fps: 20, loop: true }));
  assert.equal(gifBoolTrue.netscapeLoop, 0, "GIF loop:true must emit NETSCAPE2.0 loop=0");

  // APNG loop: 1 & loop: false (acTL numPlays=1) vs loop: 0 (acTL numPlays=0)
  const readActlNumPlays = apngBytes => {
    const actl = parsePngChunks(apngBytes).find(c => c.type === "acTL");
    assert.ok(actl, "APNG must contain acTL chunk");
    const dv = new DataView(actl.data.buffer, actl.data.byteOffset, actl.data.byteLength);
    return dv.getUint32(4, false);
  };
  assert.equal(readActlNumPlays(encodeApngRgbaFrames([smallA, smallB], 8, 8, { fps: 20, loop: 1 })), 1);
  assert.equal(readActlNumPlays(encodeApngRgbaFrames([smallA, smallB], 8, 8, { fps: 20, loop: false })), 1);
  assert.equal(readActlNumPlays(encodeApngRgbaFrames([smallA, smallB], 8, 8, { fps: 20, loop: 0 })), 0);
});

// @section test_zip_roundtrip_and_security | 校验 ZIP UTF-8 中文路径、空文件、二进制 PNG、确定性与穿越拦截
test("encodeZip & decodeZipEntries round-trip UTF-8/empty/binary entries, determinism, and traversal rejection", () => {
  const pngBytes = encodePngRgba(
    makeRgbaFrame(4, 4, (x, y) => [x * 60, y * 60, 200, 255]),
    4,
    4
  );
  const textContent = "你好，Anormal VFX Pix 像素特效归档！\nLine 2.";
  const entries = [
    { name: "/docs/说明文档.txt", data: textContent },
    { name: "assets\\empty.bin", data: new Uint8Array(0) },
    { name: "textures/preview_中文.png", data: pngBytes }
  ];

  const zipA = encodeZip(entries);
  const zipB = encodeZip(entries);

  assert.ok(zipA instanceof Uint8Array);
  assert.deepEqual(Array.from(zipA.subarray(0, 4)), [0x50, 0x4b, 0x03, 0x04], "ZIP must start with PK\\x03\\x04");
  assert.deepEqual(zipA, zipB, "encodeZip must be byte-for-byte deterministic when mtime is omitted");

  // Verify UTF-8 general purpose bit flag (0x0800) in first Local File Header
  const dv = new DataView(zipA.buffer, zipA.byteOffset, zipA.byteLength);
  assert.equal(dv.getUint16(6, true) & 0x0800, 0x0800, "UTF-8 flag 0x0800 must be set");
  assert.equal(dv.getUint16(8, true), 0, "Compression method must be STORE (0)");

  const decoded = decodeZipEntries(zipA);
  assert.equal(decoded.length, 3);
  assert.equal(decoded[0].name, "docs/说明文档.txt");
  assert.equal(new TextDecoder("utf-8").decode(decoded[0].data), textContent);
  assert.equal(decoded[0].crc32, refCrc32(new TextEncoder().encode(textContent)));

  assert.equal(decoded[1].name, "assets/empty.bin");
  assert.equal(decoded[1].size, 0);
  assert.equal(decoded[1].data.byteLength, 0);
  assert.equal(decoded[1].crc32, 0);

  assert.equal(decoded[2].name, "textures/preview_中文.png");
  assert.equal(decoded[2].size, pngBytes.byteLength);
  assert.deepEqual(decoded[2].data, pngBytes);
  assert.equal(decoded[2].crc32, refCrc32(pngBytes));

  // Empty archive round-trip & comment + custom mtime
  const emptyZip = encodeZip([], { comment: "empty archive" });
  assert.deepEqual(decodeZipEntries(emptyZip), []);
  const timedZip = encodeZip([{ name: "a.txt", data: "hi", mtime: new Date("2026-05-10T12:30:04Z") }]);
  assert.equal(decodeZipEntries(timedZip)[0].name, "a.txt");

  // Corrupt payload triggers CRC32 mismatch on decode
  const corrupted = zipA.slice();
  corrupted[30 + new TextEncoder().encode("docs/说明文档.txt").length] ^= 0xff;
  assert.throws(() => decodeZipEntries(corrupted), /CRC32 mismatch/);

  // Security: reject path traversal, null bytes, drive prefixes, and duplicate paths
  assert.throws(() => encodeZip([{ name: "../escape.txt", data: "x" }]), /traversal/i);
  assert.throws(() => encodeZip([{ name: "a/../../escape.txt", data: "x" }]), /traversal/i);
  assert.throws(() => encodeZip([{ name: "bad\0name.txt", data: "x" }]), /null byte/i);
  assert.throws(() => encodeZip([{ name: "C:/windows/win.ini", data: "x" }]), /drive prefix/i);
  assert.throws(() => encodeZip([{ name: "dup.txt", data: "1" }, { name: "/dup.txt", data: "2" }]), /Duplicate/i);
});

// @section test_mc3d_pack_builder_molten_slash | 校验单层 MC3D 模板打包、UUID 确定性与 ZIP 完整往返
test("buildMc3dPackFiles & exportMc3dPackZip produce valid deterministic Bedrock pack for mc3d_molten_slash", () => {
  // Verify pure-JS SHA-256 deterministicUuid matches Node crypto SHA-256
  const sampleSeed = "pixvfx:mc3d_molten_slash:rp:header";
  const nodeSha = crypto.createHash("sha256").update(sampleSeed).digest("hex");
  const expectedUuid = `${nodeSha.slice(0, 8)}-${nodeSha.slice(8, 12)}-4${nodeSha.slice(13, 16)}-a${nodeSha.slice(17, 20)}-${nodeSha.slice(20, 32)}`;
  assert.equal(deterministicUuid(sampleSeed), expectedUuid);

  // Verify browser-safe WAV encoder header & PCM16 layout
  const wav = encodeWavPcm16Bytes(new Float32Array([0, 0.5, -0.5, 1]), new Float32Array([0, -0.5, 0.5, -1]), 44100);
  assert.equal(wav.byteLength, 44 + 16);
  assert.equal(String.fromCharCode(...wav.subarray(0, 4)), "RIFF");
  assert.equal(String.fromCharCode(...wav.subarray(8, 12)), "WAVE");

  const tpl = JSON.parse(fs.readFileSync(path.join(TEMPLATES_DIR, "mc3d_molten_slash.vfx.json"), "utf8"));
  const zipResA = exportMc3dPackZip(tpl, { namespace: "pixvfx" });
  const zipResB = exportMc3dPackZip(tpl, { namespace: "pixvfx" });

  assert.equal(zipResA.ok, true);
  assert.equal(zipResA.validation.ok, true);
  assert.deepEqual(zipResA.validation.errors, []);
  assert.equal(zipResA.filename, "pixvfx_mc3d_molten_slash_mc3d.zip");
  assert.deepEqual(Array.from(zipResA.bytes.subarray(0, 4)), [0x50, 0x4b, 0x03, 0x04]);
  assert.deepEqual(zipResA.bytes, zipResB.bytes, "MC3D ZIP export must be byte-for-byte deterministic");

  const entries = decodeZipEntries(zipResA.bytes);
  assert.equal(entries.length, zipResA.fileCount);
  const byName = new Map(entries.map(e => [e.name, e.data]));

  const requiredPaths = [
    "RP/manifest.json",
    "BP/manifest.json",
    "RP/models/entity/pixvfx_mc3d_molten_slash.geo.json",
    "RP/entity/pixvfx_mc3d_molten_slash.entity.json",
    "RP/render_controllers/pixvfx_mc3d_molten_slash.render_controllers.json",
    "RP/materials/entity.material",
    "RP/materials/postprocess.material",
    "RP/shaders/glsl/pixvfx_vfx_common.h",
    "RP/shaders/glsl/pixvfx_pp_quad.vertex",
    "RP/shaders/glsl/pixvfx_mc3d_molten_slash.vertex",
    "RP/shaders/glsl/pixvfx_mc3d_molten_slash.fragment",
    "RP/shaders/glsl/pixvfx_mc3d_molten_slash_pp_main.fragment",
    "RP/shaders/glsl/pixvfx_mc3d_molten_slash_pp_extract.fragment",
    "RP/shaders/glsl/pixvfx_mc3d_molten_slash_pp_blur_h.fragment",
    "RP/shaders/glsl/pixvfx_mc3d_molten_slash_pp_blur_v.fragment",
    "RP/shaders/glsl/pixvfx_mc3d_molten_slash_pp_compose.fragment",
    "RP/textures/pixvfx/mc3d_molten_slash_noise.png",
    "RP/textures/pixvfx/mc3d_molten_slash_flow.png",
    "RP/textures/pixvfx/mc3d_molten_slash_frames.png",
    "RP/sounds/pixvfx/mc3d_molten_slash.wav",
    "RP/sounds/sound_definitions.json",
    "BP/scripts/pixvfx_vfx/__init__.py",
    "BP/scripts/pixvfx_vfx/modMain.py",
    "BP/scripts/pixvfx_vfx/camera_view.py",
    "BP/scripts/pixvfx_vfx/post_lease.py",
    "BP/scripts/pixvfx_vfx/effect_profiles.py",
    "BP/scripts/pixvfx_vfx/vfx_client_system.py",
    "README.txt",
    "manifest_summary.json"
  ];
  for (const p of requiredPaths) {
    assert.ok(byName.has(p), `Missing expected MC3D pack entry: ${p}`);
  }

  // Verify RP/BP UUID dependency linkage
  const rpManifest = JSON.parse(new TextDecoder().decode(byName.get("RP/manifest.json")));
  const bpManifest = JSON.parse(new TextDecoder().decode(byName.get("BP/manifest.json")));
  assert.equal(rpManifest.header.uuid, expectedUuid);
  assert.equal(bpManifest.dependencies[0].uuid, rpManifest.header.uuid);

  // Verify every PNG has valid PNG signature & CRC chunks
  for (const [name, data] of byName) {
    if (name.endsWith(".png")) {
      const chunks = parsePngChunks(data);
      assert.equal(chunks[0].type, "IHDR", `${name} must start with IHDR`);
      assert.equal(chunks[chunks.length - 1].type, "IEND", `${name} must end with IEND`);
    } else if (name.endsWith(".json") || name.endsWith(".material")) {
      assert.doesNotThrow(() => JSON.parse(new TextDecoder().decode(data)), `${name} must be valid JSON`);
    } else if (name.endsWith(".vertex") || name.endsWith(".fragment")) {
      const glsl = new TextDecoder().decode(data);
      assert.match(glsl, /\bvoid\s+main\s*\(/, `${name} must contain void main()`);
    }
  }
});

// @section test_mc3d_pack_builder_multilayer | 校验多层 MC3D 模板 VFX_LAYER_i、可选预览与精简开关
test("buildMc3dPackFiles & exportMc3dPackZip handle multi-layer mc3d_hex_aegis_beam + options", () => {
  const tpl = JSON.parse(fs.readFileSync(path.join(TEMPLATES_DIR, "mc3d_hex_aegis_beam.vfx.json"), "utf8"));
  const built = buildMc3dPackFiles(tpl, {
    namespace: "demo_ns",
    includePython: true,
    includeAudio: true,
    includePreview: true
  });

  assert.equal(built.ok, true);
  assert.equal(built.validation.ok, true);
  assert.equal(built.namespace, "demo_ns");
  assert.equal(built.id, "mc3d_hex_aegis_beam");
  assert.equal(built.compiled.layers.length, 2);

  const byPath = new Map(built.files.map(f => [f.path, f.data]));
  assert.ok(byPath.has("preview/mc3d_hex_aegis_beam_sheet.png"), "includePreview=true must emit preview sheet PNG");
  parsePngChunks(byPath.get("preview/mc3d_hex_aegis_beam_sheet.png"));

  // Check multi-layer VFX_LAYER_1 material & render controller wiring
  const entMat = JSON.parse(new TextDecoder().decode(byPath.get("RP/materials/entity.material")));
  const secKey = "demo_ns_mc3d_hex_aegis_beam_l1:entity_static";
  const secBodyKey = "demo_ns_mc3d_hex_aegis_beam_l1_body:entity_static";
  assert.ok(entMat.materials[secKey], "Missing secondary additive layer material");
  assert.ok(entMat.materials[secBodyKey], "Missing secondary body layer material");
  assert.ok(entMat.materials[secKey].defines.includes("VFX_LAYER_1"));
  assert.ok(entMat.materials[secBodyKey].defines.includes("VFX_LAYER_1"));
  assert.ok(entMat.materials[secBodyKey].defines.includes("VFX_PASS_BODY"));

  const entityJson = JSON.parse(new TextDecoder().decode(byPath.get("RP/entity/demo_ns_mc3d_hex_aegis_beam.entity.json")));
  assert.equal(entityJson["minecraft:client_entity"].description.materials.default_l1, "demo_ns_mc3d_hex_aegis_beam_l1");
  assert.equal(entityJson["minecraft:client_entity"].description.materials.body_l1, "demo_ns_mc3d_hex_aegis_beam_l1_body");

  // Round-trip ZIP with includePython=false & includeAudio=false
  const slimZip = exportMc3dPackZip(tpl, { namespace: "demo_ns", includePython: false, includeAudio: false });
  assert.equal(slimZip.ok, true);
  assert.equal(slimZip.validation.ok, true);
  assert.equal(slimZip.validation.warnings.length, 2);
  const slimEntries = decodeZipEntries(slimZip.bytes);
  assert.equal(slimEntries.some(e => e.name.endsWith(".py")), false);
  assert.equal(slimEntries.some(e => e.name.endsWith(".wav")), false);
  assert.equal(slimEntries.some(e => e.name.endsWith("sound_definitions.json")), false);
});

// @section test_browser_safety_boundary | 静态断言 sdk/export 与 mc3d/pack-builder 零 node 导入、零 Buffer、零 Math.random
test("sdk/export/*.js and sdk/mc3d/pack-builder.js strictly obey browser-safe boundary", () => {
  const jsFiles = fs.readdirSync(EXPORT_DIR).filter(f => f.endsWith(".js"));
  assert.deepEqual(jsFiles.sort(), ["apng.js", "atlas.js", "gif.js", "index.js", "zip.js"]);

  const targets = [
    ...jsFiles.map(file => ({ label: `sdk/export/${file}`, full: path.join(EXPORT_DIR, file) })),
    { label: "sdk/mc3d/pack-builder.js", full: path.join(SDK_DIR, "mc3d", "pack-builder.js") }
  ];

  for (const { label, full } of targets) {
    const src = fs.readFileSync(full, "utf8");
    assert.doesNotMatch(src, /["'`]node:/, `${label} must not import node:*`);
    assert.doesNotMatch(src, /\bBuffer\b/, `${label} must not reference Node Buffer`);
    assert.doesNotMatch(src, /\bMath\.random\s*\(/, `${label} must not call Math.random()`);
  }
});
