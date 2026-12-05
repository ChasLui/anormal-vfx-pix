/**
 * Node-only render helpers shared by the CLI, agent API, and MCP server.
 * Zero external dependencies: PNG via zlib, 16-bit WAV via Buffer.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRegistry } from "../assets/registry.js";
import { compileVfxFile, validateVfxFile, VFX_FILE_FORMAT } from "../core/vfx-file.js";
import { renderClip } from "../core/pipeline.js";
import { bakeClipAudio } from "../audio/clip-audio.js";
import { clamp } from "../core/math.js";

export function encodePng(w, h, rgba) {
  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i];
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  }
  function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  }
  const stride = w * 4;
  const raw = Buffer.alloc(h * (1 + stride));
  for (let y = 0; y < h; y++) {
    raw[y * (1 + stride)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (1 + stride) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

export function encodeWav(L, R, sr = 44100) {
  const n = L.length, bytes = n * 4, buf = Buffer.alloc(44 + bytes);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + bytes, 4); buf.write("WAVE", 8); buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(bytes, 40);
  for (let i = 0, o = 44; i < n; i++, o += 4) {
    const sl = clamp(L[i], -1, 1), sr0 = clamp(R[i], -1, 1);
    buf.writeInt16LE(Math.round(sl < 0 ? sl * 32768 : sl * 32767), o);
    buf.writeInt16LE(Math.round(sr0 < 0 ? sr0 * 32768 : sr0 * 32767), o + 2);
  }
  return buf;
}

export function loadVfxInput(input) {
  if (typeof input === "string") {
    return JSON.parse(fs.readFileSync(path.resolve(input), "utf8"));
  }
  if (!input || typeof input !== "object") {
    throw new Error("Expected a vfx-file object or a path to a .vfx.json file");
  }
  return input;
}

export function prepareProject(input, { registry = null, customPalettes = [] } = {}) {
  const raw = loadVfxInput(input);
  const palettes = [
    ...(Array.isArray(raw.customPalettes) ? raw.customPalettes : []),
    ...customPalettes
  ];
  const reg = registry || createRegistry(palettes);
  const isVfxFile = raw.format === VFX_FILE_FORMAT;
  if (isVfxFile) {
    const check = validateVfxFile(raw);
    if (!check.ok) throw new Error(`Invalid VFX file: ${check.errors.join("; ")}`);
  }
  return {
    file: isVfxFile ? raw : null,
    project: isVfxFile ? compileVfxFile(raw, reg) : raw,
    registry: reg
  };
}

function safeName(value) {
  return String(value || "vfx").replace(/[\\/:*?"<>|\s]+/g, "_");
}

function stitchSheet(frames, W, H, N) {
  const out = new Uint8Array(W * N * H * 4);
  for (let f = 0; f < N; f++) {
    for (let y = 0; y < H; y++) {
      out.set(frames[f].subarray(y * W * 4, (y + 1) * W * 4), (y * W * N + f * W) * 4);
    }
  }
  return out;
}

function upscaleNearest(rgba, w, h, scale) {
  const k = Math.max(1, Math.floor(scale));
  if (k === 1) return { rgba, width: w, height: h };
  const out = new Uint8Array(w * k * h * k * 4);
  for (let y = 0; y < h * k; y++) {
    const sy = (y / k) | 0;
    for (let x = 0; x < w * k; x++) {
      const sx = (x / k) | 0;
      const si = (sy * w + sx) * 4;
      const di = (y * w * k + x) * 4;
      out[di] = rgba[si];
      out[di + 1] = rgba[si + 1];
      out[di + 2] = rgba[si + 2];
      out[di + 3] = rgba[si + 3];
    }
  }
  return { rgba: out, width: w * k, height: h * k };
}

export function renderToDir(input, outDir, { prefix = "", customPalettes = [] } = {}) {
  if (!outDir) throw new Error("renderToDir requires an outDir");
  const absOut = path.resolve(outDir);
  const { project, registry } = prepareProject(input, { customPalettes });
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
  fs.writeFileSync(files.front, encodePng(W * N, H, stitchSheet(res.frames.map(f => f.front), W, H, N)));
  fs.writeFileSync(files.back, encodePng(W * N, H, stitchSheet(res.frames.map(f => f.back), W, H, N)));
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

export function renderPreview(input, { frameLimit = 8, scale = 1, layer = "front", customPalettes = [] } = {}) {
  const targetLayer = layer === "back" ? "back" : "front";
  const { project, registry } = prepareProject(input, { customPalettes });
  const res = renderClip(project, registry);
  const { width: W, height: H, frameCount: N, fps } = res;
  const limit = Math.max(1, Math.min(24, Math.floor(Number(frameLimit) || 8)));
  const scaleK = Math.max(1, Math.floor(Number(scale) || 1));
  const indices = N <= limit
    ? [...Array(N).keys()]
    : (limit === 1
      ? [0]
      : [...new Set(Array.from({ length: limit }, (_, i) => Math.round((i * (N - 1)) / (limit - 1))))]);
  const frames = indices.map(i => res.frames[i][targetLayer]);
  const sheetW = W * indices.length;
  const sheet = stitchSheet(frames, W, H, indices.length);
  const up = upscaleNearest(sheet, sheetW, H, scaleK);
  return {
    png: encodePng(up.width, up.height, up.rgba).toString("base64"),
    width: up.width,
    height: up.height,
    frameWidth: W,
    frameHeight: H,
    frameCount: N,
    fps,
    frames: indices,
    scale: scaleK,
    layer: targetLayer
  };
}
