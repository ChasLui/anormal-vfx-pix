/**
 * Zero-dependency, 100% browser-safe NetEase Minecraft Bedrock MC3D Pack Builder (RP + BP).
 * Assembles the complete MC3D Resource Pack + Behavior Pack in-memory as `Array<{ path, data: Uint8Array }>`
 * and optionally archives it into a deterministic ZIP via `sdk/export/zip.js`.
 *
 * Browser-safe contract:
 *   - Pure ESM with standard Web APIs (Uint8Array, DataView, TextEncoder/TextDecoder)
 *   - Deterministic SHA-256 v4-formatted UUIDs, noise/flow PNGs, WAV audio, and ZIP output
 */
import { createRegistry, isBuiltinAssetRef } from "../assets/registry.js";
import { compileVfxFile } from "../core/vfx-file.js";
import { renderClip } from "../core/pipeline.js";
import { bakeClipAudio } from "../audio/clip-audio.js";
import { encodePcm16Stereo } from "../audio/wasm-audio.js";
import { bakeSeamlessNoiseRgba, bakeSeamlessCurlFlowmapRgba } from "../core/noise-baker.js";
import { composeRenderFramesRgba } from "../export/gif.js";
import { encodePngRgba } from "../export/apng.js";
import { packSpriteSheet } from "../export/atlas.js";
import { encodeZip } from "../export/zip.js";
import { compileMc3dScene } from "./compiler.js";
import { serializeBedrockPolyMeshGeo } from "./mesh-builder.js";
import {
  SHADER_MODE_IDS,
  MESH_MODE_IDS,
  generateCommonHeader,
  generateEntityVertex,
  generateEntityFragment,
  generatePostQuadVertex,
  generatePostProcessShaders
} from "./glsl-templates.js";
import {
  generateInitPy,
  generateModMainPy,
  generateCameraViewPy,
  generatePostLeasePy,
  generateEffectProfilesPy,
  generateVfxClientSystemPy
} from "./python-templates.js";

const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PNG_MAGIC = [137, 80, 78, 71, 13, 10, 26, 10];

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

const _textEncoder = new TextEncoder();
const _textDecoder = new TextDecoder("utf-8");
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;
const PNG_CACHE_LIMIT = 16;
const _noisePngCache = new Map();
const _flowPngCache = new Map();
let _defaultRegistry = null;

// @section pack_default_registry | 惰性获取内置资产默认注册表单例
function getDefaultRegistry() {
  if (!_defaultRegistry) _defaultRegistry = createRegistry();
  return _defaultRegistry;
}

// @section pack_trim_char | 线性扫描剔除字符串首尾指定字符避免回溯正则
function trimCharCode(str, code) {
  let start = 0;
  let end = str.length;
  while (start < end && str.charCodeAt(start) === code) start++;
  while (end > start && str.charCodeAt(end - 1) === code) end--;
  return str.slice(start, end);
}

// @section pack_sanitize_id | 清洗为安全的小写下划线标识符并避开保留名
function sanitizeId(raw, fallback = "vfx") {
  const normalized = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_");
  const clean = trimCharCode(normalized, 95) || fallback;
  return WIN_RESERVED_RE.test(clean) ? `vfx_${clean}` : clean;
}

// @section pack_validate_namespace | 校验命名空间格式并拒绝路径穿越与非法字符
function validateNamespace(rawNs) {
  if (rawNs === undefined || rawNs === null || rawNs === "") return "pixvfx";
  if (typeof rawNs !== "string") {
    throw new TypeError("Invalid namespace: expected string");
  }
  if (rawNs.includes("\0") || rawNs.includes("/") || rawNs.includes("\\") || rawNs.includes("..")) {
    throw new Error(`Invalid namespace "${rawNs}": path separators, traversal, and null bytes are forbidden`);
  }
  const normalized = rawNs
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_");
  const clean = trimCharCode(normalized, 95);
  if (!clean || !/^[a-z][a-z0-9_]*$/.test(clean) || WIN_RESERVED_RE.test(clean)) {
    throw new Error(`Invalid namespace "${rawNs}": must start with a lowercase letter (a-z), match /^[a-z][a-z0-9_]*$/, and not be a reserved name`);
  }
  return clean;
}

// @section pack_sha256_hex | 纯脚本实现 FIPS 180-4 SHA-256 哈希输出十六进制串
function sha256Hex(input) {
  const msg = typeof input === "string" ? _textEncoder.encode(input) : input;
  const msgLen = msg.length;
  const bitLenHi = Math.floor(msgLen / 0x20000000);
  const bitLenLo = (msgLen << 3) >>> 0;
  const paddedLen = (((msgLen + 9 + 63) >> 6) << 6);
  const buf = new Uint8Array(paddedLen);
  buf.set(msg, 0);
  buf[msgLen] = 0x80;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  dv.setUint32(paddedLen - 8, bitLenHi, false);
  dv.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = dv.getUint32(off + (i << 2), false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const w2 = w[i - 2];
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ ((~e) & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const parts = [h0, h1, h2, h3, h4, h5, h6, h7];
  let hex = "";
  for (let i = 0; i < 8; i++) {
    hex += parts[i].toString(16).padStart(8, "0");
  }
  return hex;
}

// @section pack_deterministic_uuid | 基于确定性哈希派生基岩版 v4 格式 UUID
export function deterministicUuid(seedStr) {
  const h = sha256Hex(String(seedStr));
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// @section pack_encode_wav_pcm16 | 纯浏览器安全 16 位立体声 PCM WAV 编码器
export function encodeWavPcm16Bytes(L, R, sampleRate = 44100) {
  if (!L || !R || typeof L.length !== "number" || typeof R.length !== "number") {
    throw new TypeError("L and R audio buffers must be array-like");
  }
  const sr = Number.isInteger(sampleRate) && sampleRate > 0 ? sampleRate : 44100;
  const n = Math.min(L.length, R.length);
  const dataBytes = n * 4;
  const out = new Uint8Array(44 + dataBytes);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);

  // "RIFF"
  out[0] = 0x52; out[1] = 0x49; out[2] = 0x46; out[3] = 0x46;
  dv.setUint32(4, 36 + dataBytes, true);
  // "WAVE"
  out[8] = 0x57; out[9] = 0x41; out[10] = 0x56; out[11] = 0x45;
  // "fmt "
  out[12] = 0x66; out[13] = 0x6d; out[14] = 0x74; out[15] = 0x20;
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 2, true);
  dv.setUint32(24, sr, true);
  dv.setUint32(28, sr * 4, true);
  dv.setUint16(32, 4, true);
  dv.setUint16(34, 16, true);
  // "data"
  out[36] = 0x64; out[37] = 0x61; out[38] = 0x74; out[39] = 0x61;
  dv.setUint32(40, dataBytes, true);

  if (n > 0) {
    if (IS_LITTLE_ENDIAN && L instanceof Float32Array && R instanceof Float32Array) {
      encodePcm16Stereo(L, R, new Int16Array(out.buffer, out.byteOffset + 44, n * 2));
    } else if (IS_LITTLE_ENDIAN) {
      const pcm = new Int16Array(out.buffer, out.byteOffset + 44, n * 2);
      for (let i = 0, o = 0; i < n; i++, o += 2) {
        let sL = L[i];
        if (!(sL >= -1)) sL = sL < -1 ? -1 : 0; else if (sL > 1) sL = 1;
        let sR = R[i];
        if (!(sR >= -1)) sR = sR < -1 ? -1 : 0; else if (sR > 1) sR = 1;
        pcm[o] = Math.round(sL < 0 ? sL * 32768 : sL * 32767);
        pcm[o + 1] = Math.round(sR < 0 ? sR * 32768 : sR * 32767);
      }
    } else {
      let off = 44;
      for (let i = 0; i < n; i++, off += 4) {
        const rawL = L[i];
        const rawR = R[i];
        const sl = Number.isFinite(rawL) ? (rawL < -1 ? -1 : rawL > 1 ? 1 : rawL) : 0;
        const sr0 = Number.isFinite(rawR) ? (rawR < -1 ? -1 : rawR > 1 ? 1 : rawR) : 0;
        const il = Math.round(sl < 0 ? sl * 32768 : sl * 32767);
        const ir = Math.round(sr0 < 0 ? sr0 * 32768 : sr0 * 32767);
        dv.setInt16(off, Math.max(-32768, Math.min(32767, il)), true);
        dv.setInt16(off + 2, Math.max(-32768, Math.min(32767, ir)), true);
      }
    }
  }
  return out;
}

// @section pack_cached_noise_png | 烘焙并缓存 256x256 无缝噪声 PNG 字节流
function getCachedNoisePng(seed) {
  const safeSeed = Number.isFinite(seed) ? (seed | 0) : 1337;
  const hit = _noisePngCache.get(safeSeed);
  if (hit) {
    _noisePngCache.delete(safeSeed);
    _noisePngCache.set(safeSeed, hit);
    return hit;
  }
  const rgba = bakeSeamlessNoiseRgba(256, safeSeed);
  const png = encodePngRgba(rgba, 256, 256);
  if (_noisePngCache.size >= PNG_CACHE_LIMIT) _noisePngCache.delete(_noisePngCache.keys().next().value);
  _noisePngCache.set(safeSeed, png);
  return png;
}

// @section pack_cached_flow_png | 烘焙并缓存 256x256 旋度流场 PNG 字节流
function getCachedFlowPng(seed) {
  const safeSeed = Number.isFinite(seed) ? (seed | 0) : 2048;
  const hit = _flowPngCache.get(safeSeed);
  if (hit) {
    _flowPngCache.delete(safeSeed);
    _flowPngCache.set(safeSeed, hit);
    return hit;
  }
  const rgba = bakeSeamlessCurlFlowmapRgba(256, safeSeed);
  const png = encodePngRgba(rgba, 256, 256);
  if (_flowPngCache.size >= PNG_CACHE_LIMIT) _flowPngCache.delete(_flowPngCache.keys().next().value);
  _flowPngCache.set(safeSeed, png);
  return png;
}

// @section pack_clip_registry | 合并基础注册表与工程自定义色板集合
function buildClipRegistry(baseReg, customPalettes) {
  if (!Array.isArray(customPalettes) || customPalettes.length === 0) return baseReg;
  const preserveAi = a => ({ ...a, aiGenerated: Boolean(a.aiGenerated) });
  const extra = [];
  if (typeof baseReg.listCustom === "function") {
    for (const type of ["texture", "body", "trait", "element", "mc_shader", "mc_postfx"]) {
      const customList = baseReg.listCustom(type);
      for (let i = 0; i < customList.length; i++) {
        if (customList[i]) extra.push(preserveAi(customList[i]));
      }
    }
    const existingCustomPals = baseReg.listCustom("palette").filter(Boolean);
    return createRegistry([...existingCustomPals, ...customPalettes], extra);
  }
  for (const type of ["texture", "body", "trait", "element", "mc_shader", "mc_postfx"]) {
    for (const a of baseReg.list(type)) {
      if (a && !(isBuiltinAssetRef(a) && a.type === type)) extra.push(preserveAi(a));
    }
  }
  const existingCustomPals = baseReg.list("palette").filter(p => p && !(isBuiltinAssetRef(p) && p.type === "palette"));
  return createRegistry([...existingCustomPals, ...customPalettes], extra);
}

// @section pack_compile_clip | 编译用于像素序列帧与音频烘焙的统一扁平工程
function compileClipForAudioAndRelief(fileObj, registry) {
  const compiled = compileVfxFile(fileObj, registry);
  return {
    ...compiled,
    pipeline: "pixel",
    clip: {
      fps: compiled.clip.fps,
      frameCount: Math.min(240, Math.max(1, compiled.clip.frameCount))
    },
    customPalettes: Array.isArray(fileObj.customPalettes) ? fileObj.customPalettes : []
  };
}

// @section pack_layers_metadata | 提取多图层着色器网格与双遍材质导出元数据
function buildExportLayersMetadata(scene, ns, slug) {
  const rawLayers = Array.isArray(scene?.layers) ? scene.layers : [];
  return rawLayers.map((l, idx) => {
    const shaderKind = l?.mcShader?.shaderKind || "mc_energy_mesh";
    const meshMode = l?.meshMode || "ribbon3d";
    const params = l?.mcShader?.params || {};
    const suffix = idx === 0 ? "" : `_l${idx}`;
    const matName = `${ns}_${slug}${suffix}`;
    const bodyMatName = `${ns}_${slug}${suffix}_body`;
    return {
      index: idx,
      id: l?.id || `layer_${idx}`,
      kind: l?.kind || "ribbon",
      name: l?.name || `layer_${idx}`,
      shaderKind,
      shaderModeId: SHADER_MODE_IDS[shaderKind] ?? 0,
      meshMode,
      meshModeId: MESH_MODE_IDS[meshMode] ?? 0,
      isDualInk: shaderKind === "mc_ink_gold",
      scaleBlocks: Number.isFinite(params.scaleBlocks) ? params.scaleBlocks : 3.2,
      elevation: Number.isFinite(params.elevation) ? params.elevation : 1.0,
      glowWeight: Number.isFinite(params.glowWeight) ? params.glowWeight : 0.85,
      tiltPitch: Number.isFinite(params.tiltPitch) ? params.tiltPitch : 0,
      tiltRoll: Number.isFinite(params.tiltRoll) ? params.tiltRoll : 0,
      curvature: Number.isFinite(params.curvature) ? params.curvature : 0.55,
      extrudeDepth: Number.isFinite(params.extrudeDepth) ? params.extrudeDepth : 0.18,
      frameStart: Number.isFinite(l?.frameStart) ? l.frameStart : 0,
      frameEnd: Number.isFinite(l?.frameEnd) ? l.frameEnd : Math.max(0, (scene?.frameCount || 1) - 1),
      peakFrame: Number.isFinite(l?.peakFrame) ? l.peakFrame : 0,
      timeOffset: Number.isFinite(l?.timeOffset) ? l.timeOffset : 0,
      timeScale: Number.isFinite(l?.timeScale) ? l.timeScale : 1,
      seamlessLoop: Boolean(l?.seamlessLoop),
      matName,
      bodyMatName,
      materialKey: `${matName}:entity_static`,
      bodyMaterialKey: `${bodyMatName}:entity_static`,
      rcDefaultId: `controller.render.${matName}`,
      rcBodyId: `controller.render.${bodyMatName}`
    };
  });
}

// @section pack_strip_glsl_es100 | 切片法线性剥离注释与 ES300 条件编译块以便静态校验 ES100
function stripGlslForEs100(src) {
  const parts = [];
  let segStart = 0;
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src.charCodeAt(i);
    if (ch === 47) {
      const next = src.charCodeAt(i + 1);
      if (next === 47) {
        if (i > segStart) parts.push(src.slice(segStart, i));
        const nl = src.indexOf("\n", i + 2);
        if (nl < 0) { segStart = n; break; }
        segStart = nl;
        i = nl + 1;
        continue;
      }
      if (next === 42) {
        if (i > segStart) parts.push(src.slice(segStart, i));
        const end = src.indexOf("*/", i + 2);
        if (end < 0) { segStart = n; break; }
        segStart = end + 2;
        i = segStart;
        continue;
      }
    }
    i++;
  }
  if (segStart < n) parts.push(src.slice(segStart));
  const noComments = parts.length === 1 ? parts[0] : parts.join("");
  // Remove `#if __VERSION__ >= 300 ... #else` branches linearly without regex backtracking
  const lines = noComments.split("\n");
  const kept = [];
  let skipEs300 = false;
  for (let li = 0; li < lines.length; li++) {
    const trimmed = lines[li].trim();
    if (!skipEs300 && trimmed.startsWith("#if") && trimmed.includes("__VERSION__") && trimmed.includes("300")) {
      skipEs300 = true;
      continue;
    }
    if (skipEs300) {
      if (trimmed.startsWith("#else") || trimmed.startsWith("#endif")) {
        skipEs300 = false;
      }
      continue;
    }
    kept.push(lines[li]);
  }
  return kept.join("\n");
}

// @section pack_validate_in_memory | 内存校验导出的全部 PNG、JSON、GLSL、WAV 与 Python 契约
function validatePackInMemory(files, effects, opts, textCache = null) {
  const errors = [];
  const warnings = [];
  const stats = {
    totalFiles: files.length,
    totalBytes: 0,
    pngCount: 0,
    jsonCount: 0,
    glslCount: 0,
    wavCount: 0,
    pyCount: 0,
    effectCount: effects.length,
    layerCount: effects.reduce((acc, e) => acc + (e.layerCount || 0), 0)
  };

  const byPath = new Map();
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    stats.totalBytes += f.data.byteLength;
    byPath.set(f.path, f.data);
  }

  // @section pack_validate_files_loop | 逐文件执行魔数、JSON 解析、GLSL 入口与音频头校验
  for (let i = 0; i < files.length; i++) {
    const { path: fp, data } = files[i];

    if (fp.endsWith(".png")) {
      stats.pngCount++;
      if (data.byteLength < 33) {
        errors.push(`Invalid PNG (too short: ${data.byteLength} bytes): ${fp}`);
        continue;
      }
      let magicOk = true;
      for (let m = 0; m < 8; m++) {
        if (data[m] !== PNG_MAGIC[m]) {
          magicOk = false;
          break;
        }
      }
      if (!magicOk) {
        errors.push(`Invalid PNG magic signature: ${fp}`);
        continue;
      }
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const w = dv.getUint32(16, false);
      const h = dv.getUint32(20, false);
      const bitDepth = data[24];
      const colorType = data[25];
      if (w <= 0 || h <= 0 || bitDepth !== 8 || colorType !== 6) {
        errors.push(`Unexpected PNG IHDR (${w}x${h}, depth=${bitDepth}, colorType=${colorType}): ${fp}`);
      }
    } else if (fp.endsWith(".json") || fp.endsWith(".material")) {
      stats.jsonCount++;
      try {
        const text = (textCache && textCache.get(fp)) ?? _textDecoder.decode(data);
        const parsed = JSON.parse(text);
        if (fp === "RP/manifest.json" || fp === "BP/manifest.json") {
          const hdrUuid = parsed?.header?.uuid;
          const modUuid = parsed?.modules?.[0]?.uuid;
          if (typeof hdrUuid !== "string" || !UUID_V4_RE.test(hdrUuid)) {
            errors.push(`Invalid deterministic v4 header UUID in ${fp}`);
          }
          if (typeof modUuid !== "string" || !UUID_V4_RE.test(modUuid)) {
            errors.push(`Invalid deterministic v4 module UUID in ${fp}`);
          }
        }
      } catch (err) {
        errors.push(`Invalid JSON in ${fp}: ${err.message}`);
      }
    } else if (fp.endsWith(".vertex") || fp.endsWith(".fragment") || fp.endsWith(".h")) {
      stats.glslCount++;
      const src = (textCache && textCache.get(fp)) ?? _textDecoder.decode(data);
      const nl = src.indexOf("\n");
      const firstLine = nl >= 0 ? src.slice(0, nl) : src;
      if (!firstLine.includes("// __multiversion__")) {
        errors.push(`GLSL missing '// __multiversion__' header: ${fp}`);
      }
      const es100 = stripGlslForEs100(src);
      if (/\buint\b/.test(es100)) errors.push(`ES100 forbidden token 'uint' in ${fp}`);
      if (/\btexelFetch\b/.test(es100)) errors.push(`ES100 forbidden token 'texelFetch' in ${fp}`);
      if (/\bgl_VertexID\b/.test(es100)) errors.push(`ES100 forbidden token 'gl_VertexID' in ${fp}`);
      if (/\btexture\s*\(/.test(es100)) errors.push(`ES100 forbidden bare 'texture(' in ${fp}`);

      if (fp.endsWith(".h")) {
        if (!src.includes("GL_FRAGMENT_PRECISION_HIGH")) {
          errors.push(`GLSL common header missing GL_FRAGMENT_PRECISION_HIGH guard: ${fp}`);
        }
        if (!src.includes("vfxSafeNorm3")) {
          errors.push(`GLSL common header missing vfxSafeNorm3 helper: ${fp}`);
        }
      } else {
        if (!/\bvoid\s+main\s*\(/.test(es100)) {
          errors.push(`GLSL shader missing 'void main()' entrypoint: ${fp}`);
        }
        if (fp.endsWith(".vertex") && !fp.endsWith("_pp_quad.vertex")) {
          if (!src.includes("EXTRA_ACTOR_UNIFORM4.z") || !src.includes("VFX_TAG")) {
            errors.push(`Entity vertex shader missing VFX_TAG visibility gate: ${fp}`);
          }
          if (!src.includes("WORLDVIEWPROJ")) {
            errors.push(`Entity vertex shader missing WORLDVIEWPROJ projection: ${fp}`);
          }
          if (/\bWORLDVIEW\b/.test(es100)) {
            errors.push(`Entity vertex shader must not use unavailable WORLDVIEW matrix: ${fp}`);
          }
        }
        if (fp.endsWith("_pp_main.fragment")) {
          if (!src.includes("0.22")) {
            errors.push(`Post-process Pass 0 missing first-person exemption (0.22): ${fp}`);
          }
          if (!src.includes("TEXTURE_2")) {
            errors.push(`Post-process Pass 0 missing TEXTURE_2 depth sampler: ${fp}`);
          }
        }
        if (fp.endsWith("_pp_compose.fragment")) {
          if (!src.includes("TEXTURE_3") || !src.includes("TEXTURE_0")) {
            errors.push(`Post-process Pass 4 must sample TEXTURE_3 and TEXTURE_0: ${fp}`);
          }
        }
      }
    } else if (fp.endsWith(".wav")) {
      stats.wavCount++;
      if (data.byteLength < 44) {
        errors.push(`Invalid WAV (too short: ${data.byteLength} bytes): ${fp}`);
        continue;
      }
      const riff = String.fromCharCode(data[0], data[1], data[2], data[3]);
      const wave = String.fromCharCode(data[8], data[9], data[10], data[11]);
      if (riff !== "RIFF" || wave !== "WAVE") {
        errors.push(`Invalid WAV RIFF/WAVE header: ${fp}`);
        continue;
      }
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const riffSize = dv.getUint32(4, true);
      if (riffSize < 36 || riffSize + 8 > data.byteLength) {
        errors.push(`Invalid WAV RIFF size (${riffSize}): ${fp}`);
      }
    } else if (fp.endsWith(".py")) {
      stats.pyCount++;
      const src = (textCache && textCache.get(fp)) ?? _textDecoder.decode(data);
      if (/(^|[^A-Za-z0-9_])f["']/.test(src)) {
        errors.push(`Python 3 f-string detected in ${fp}`);
      }
      if (/\basync\s+def\b/.test(src)) {
        errors.push(`Python 3 async def detected in ${fp}`);
      }
      if (/^\s*except\s*:/m.test(src)) {
        errors.push(`Bare 'except:' detected in ${fp}`);
      }
      if (/SetParameter\s*\([^)]*["']EXTRA_VECTOR4["']/.test(src)) {
        errors.push(`Python must never write engine-owned EXTRA_VECTOR4 in ${fp}`);
      }
    }
  }

  // @section pack_validate_cross_refs | 交叉校验材质、帧条带比例与多图层宏定义一致性
  const entMatRaw = byPath.get("RP/materials/entity.material");
  const postMatRaw = byPath.get("RP/materials/postprocess.material");
  let entMats = {};
  let postMats = {};
  try {
    const t = (textCache && textCache.get("RP/materials/entity.material")) ?? (entMatRaw ? _textDecoder.decode(entMatRaw) : null);
    if (t) entMats = JSON.parse(t).materials || {};
  } catch { /* already reported */ }
  try {
    const t = (textCache && textCache.get("RP/materials/postprocess.material")) ?? (postMatRaw ? _textDecoder.decode(postMatRaw) : null);
    if (t) postMats = JSON.parse(t).materials || {};
  } catch { /* already reported */ }

  for (let i = 0; i < effects.length; i++) {
    const eff = effects[i];
    const framesBytes = byPath.get(eff.files.framesPng);
    if (framesBytes && framesBytes.byteLength >= 24) {
      const dv = new DataView(framesBytes.buffer, framesBytes.byteOffset, framesBytes.byteLength);
      const fw = dv.getUint32(16, false);
      const fh = dv.getUint32(20, false);
      if (fh > 0 && Math.abs(fw / fh - eff.frameCount) > 1e-6) {
        errors.push(`[${eff.slug}] framesPng aspect (${fw}/${fh}) does not match frameCount (${eff.frameCount})`);
      }
    }
    if (!entMats[eff.materialKey]) {
      errors.push(`[${eff.slug}] entity.material missing primary key: ${eff.materialKey}`);
    }
    if (!entMats[eff.bodyMaterialKey]) {
      errors.push(`[${eff.slug}] entity.material missing body key: ${eff.bodyMaterialKey}`);
    }
    const secLimit = Math.min(eff.layers.length, 16);
    for (let li = 1; li < secLimit; li++) {
      const lm = eff.layers[li];
      const defTok = `VFX_LAYER_${li}`;
      const secMat = entMats[lm.materialKey];
      const secBody = entMats[lm.bodyMaterialKey];
      if (!secMat || !Array.isArray(secMat.defines) || !secMat.defines.includes(defTok)) {
        errors.push(`[${eff.slug}] entity.material missing secondary layer define ${defTok} on ${lm.materialKey}`);
      }
      if (!secBody || !Array.isArray(secBody.defines) || !secBody.defines.includes(defTok) || !secBody.defines.includes("VFX_PASS_BODY")) {
        errors.push(`[${eff.slug}] entity.material missing secondary body defines on ${lm.bodyMaterialKey}`);
      }
    }
    for (let pi = 0; pi < eff.postPassMaterials.length; pi++) {
      const pName = eff.postPassMaterials[pi];
      const pDef = postMats[`${pName}:pass_common`];
      if (!pDef) {
        errors.push(`[${eff.slug}] postprocess.material missing pass: ${pName}`);
      } else if (pi === 0 && pDef.depth_enable !== true) {
        errors.push(`[${eff.slug}] Post-process Pass 0 must set depth_enable: true`);
      } else if (pi > 0 && pDef.depth_enable === true) {
        errors.push(`[${eff.slug}] Post-process Pass ${pi} must not enable depth_enable`);
      }
    }
  }

  if (!opts.includeAudio) {
    warnings.push("Audio export disabled (includeAudio=false); sound WAV and sound_definitions.json omitted.");
  }
  if (!opts.includePython) {
    warnings.push("Python runtime scripts disabled (includePython=false); BP/scripts omitted.");
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    checks: {
      glslFilesChecked: stats.glslCount,
      jsonFilesChecked: stats.jsonCount,
      pngFilesChecked: stats.pngCount,
      wavFilesChecked: stats.wavCount,
      pythonFilesChecked: stats.pyCount
    },
    stats
  };
}

// @section pack_build_readme | 生成基岩版资源包与行为包导入及 ModSDK 调用说明文档
function buildReadmeText(packName, ns, pkgName, effects, opts) {
  const lines = [
    `Anormal VFX Pix — Minecraft Bedrock MC3D Pack (${packName})`,
    "================================================================",
    "",
    `Namespace : ${ns}`,
    `BP Module : ${pkgName}`,
    `Effects   : ${effects.length}`,
    ""
  ];
  for (let i = 0; i < effects.length; i++) {
    const e = effects[i];
    lines.push(`- ${e.slug} (${e.name})`);
    lines.push(`    Entity ID : ${e.entityId}`);
    lines.push(`    Geometry  : ${e.geometryId}`);
    lines.push(`    Shader    : ${e.shaderKind} / Mesh: ${e.meshMode} / Layers: ${e.layerCount}`);
    lines.push(`    Timing    : ${e.frameCount} frames @ ${e.fps} fps (${e.durationSec}s)`);
    if (opts.includeAudio && e.soundName) {
      lines.push(`    Sound     : ${e.soundName}`);
    }
  }
  lines.push("");
  lines.push("Installation (NetEase Minecraft Bedrock / ModSDK):");
  lines.push("  1. Copy RP/ into your behavior/resource addon's resource_packs folder.");
  lines.push("  2. Copy BP/ into your behavior_packs folder (BP depends on RP UUID automatically).");
  if (opts.includePython) {
    const first = effects[0];
    lines.push("  3. Trigger an effect from client ModSDK script:");
    lines.push(`       sys = clientApi.GetSystem("${ns}", "VfxClientSystem")`);
    lines.push(`       sys.PlayEffect("${first ? first.slug : "effect_1"}", (x, y, z), yaw_rad=0.0, pitch_rad=0.0, scale_mult=1.0)`);
  }
  lines.push("");
  return lines.join("\n");
}

// @section pack_build_mc3d_files | 纯浏览器同步构建完整 MC3D 资源包与行为包内存文件集
/**
 * Synchronously builds the full NetEase Minecraft Bedrock MC3D Resource Pack + Behavior Pack
 * file list in memory using only browser-safe SDK modules.
 *
 * @param {object | object[]} fileObj - Single `vfx-file/1` object (or non-empty array of them).
 * @param {object} [options]
 * @param {object} [options.registry] - Optional custom asset registry (defaults to built-in registry).
 * @param {string} [options.namespace="pixvfx"] - Bedrock addon namespace (`^[a-z][a-z0-9_]*$`).
 * @param {boolean} [options.includePython=true] - Include NetEase ModSDK Python 2.7 runtime scripts in `BP/scripts/`.
 * @param {boolean} [options.includeAudio=true] - Bake stereo DSP WAV & `sound_definitions.json`.
 * @param {boolean} [options.includePreview=false] - Include a grid contact-sheet PNG under `preview/`.
 */
export function buildMc3dPackFiles(
  fileObj,
  {
    registry = null,
    namespace = "pixvfx",
    includePython = true,
    includeAudio = true,
    includePreview = false
  } = {}
) {
  const fileObjs = Array.isArray(fileObj) ? fileObj : [fileObj];
  if (fileObjs.length === 0) {
    throw new TypeError("buildMc3dPackFiles requires a vfx-file/1 object or non-empty array");
  }
  for (let i = 0; i < fileObjs.length; i++) {
    const f = fileObjs[i];
    if (!f || typeof f !== "object" || Array.isArray(f)) {
      throw new TypeError(`Invalid VFX file object at index ${i}`);
    }
  }

  const ns = validateNamespace(namespace);
  const pkgName = `${ns}_vfx`;
  const reg = registry || getDefaultRegistry();
  const files = [];
  const textCache = new Map();

  const pushText = (relPath, text) => {
    textCache.set(relPath, text);
    files.push({ path: relPath, data: _textEncoder.encode(text) });
  };
  const pushBytes = (relPath, bytes) => {
    files.push({ path: relPath, data: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes) });
  };

  // @section pack_assign_slugs | 为每个特效分配唯一且安全的标识符与包名
  const usedSlugs = new Set();
  const slugs = new Array(fileObjs.length);
  for (let i = 0; i < fileObjs.length; i++) {
    const f = fileObjs[i];
    const baseSlug = sanitizeId(f.id || f.name || `effect_${i + 1}`, `effect_${i + 1}`);
    let slug = baseSlug;
    let dup = 2;
    while (usedSlugs.has(slug)) {
      slug = `${baseSlug}_${dup++}`;
    }
    usedSlugs.add(slug);
    slugs[i] = slug;
  }
  const primarySlug = slugs[0];
  const packName = `${ns}_${primarySlug}_mc3d`;

  // @section pack_manifests | 基于确定性哈希生成 RP 与 BP manifest.json
  const uuidSeedBase = `${ns}:${primarySlug}`;
  const rpUuid = deterministicUuid(`${uuidSeedBase}:rp:header`);
  const rpModUuid = deterministicUuid(`${uuidSeedBase}:rp:module`);
  const bpUuid = deterministicUuid(`${uuidSeedBase}:bp:header`);
  const bpModUuid = deterministicUuid(`${uuidSeedBase}:bp:module`);

  pushText(
    "RP/manifest.json",
    JSON.stringify({
      format_version: 2,
      header: {
        name: `${ns} 3D VFX Resource Pack`,
        description: "Exported by Anormal VFX Studio (3D Mesh + ES100 GLSL + 5-Pass PostProcess)",
        uuid: rpUuid,
        version: [1, 0, 0],
        min_engine_version: [1, 18, 0]
      },
      modules: [
        {
          type: "resources",
          uuid: rpModUuid,
          version: [1, 0, 0]
        }
      ]
    }, null, 2)
  );

  pushText(
    "BP/manifest.json",
    JSON.stringify({
      format_version: 2,
      header: {
        name: `${ns} 3D VFX Behavior Pack`,
        description: "NetEase ModSDK Python 2.7 3D VFX Client Runtime",
        uuid: bpUuid,
        version: [1, 0, 0],
        min_engine_version: [1, 18, 0]
      },
      modules: [
        {
          type: "data",
          uuid: bpModUuid,
          version: [1, 0, 0]
        }
      ],
      dependencies: [
        {
          uuid: rpUuid,
          version: [1, 0, 0]
        }
      ]
    }, null, 2)
  );

  // Shared GLSL header & fullscreen post quad vertex
  pushText(`RP/shaders/glsl/${ns}_vfx_common.h`, generateCommonHeader(ns));
  pushText(`RP/shaders/glsl/${ns}_pp_quad.vertex`, generatePostQuadVertex(ns));

  const entityMatJson = { materials: { version: "1.0.0" } };
  const postMatJson = { materials: { version: "1.0.0" } };
  const soundDefsJson = { format_version: "1.14.0", sound_definitions: {} };

  const effects = [];
  const pyEntries = [];
  let primaryCompiled = null;

  // @section pack_build_effects_loop | 逐特效编译 3D 场景、烘焙贴图与音频并生成材质和着色器
  for (let idx = 0; idx < fileObjs.length; idx++) {
    const fObj = fileObjs[idx];
    const slug = slugs[idx];

    const geometryId = `geometry.${ns}_${slug}`;
    const entityId = `${ns}:${slug}`;
    const matName = `${ns}_${slug}`;
    const materialKey = `${matName}:entity_static`;
    const bodyMatName = `${ns}_${slug}_body`;
    const bodyMaterialKey = `${bodyMatName}:entity_static`;
    const rcDefaultId = `controller.render.${ns}_${slug}`;
    const rcBodyId = `controller.render.${ns}_${slug}_body`;
    const postName = `${ns}_${slug}_pp`;
    const soundName = includeAudio ? `${ns}.${slug}` : "";

    const clipReg = buildClipRegistry(reg, fObj.customPalettes);
    const clipProj = compileClipForAudioAndRelief(fObj, clipReg);
    const renderRes = clipProj.layers.length ? renderClip(clipProj, clipReg) : null;
    const scene = compileMc3dScene(fObj, clipReg, renderRes);

    const hasFrames = Boolean(renderRes?.frames?.length);
    scene.frameCount = hasFrames ? renderRes.frames.length : 1;
    if (idx === 0) primaryCompiled = scene;

    const primaryLayer = scene.layers[0];
    const primaryShaderKind = primaryLayer?.mcShader?.shaderKind || "mc_energy_mesh";
    const meshMode = primaryLayer?.meshMode || "ribbon3d";
    const scaleBlocks = primaryLayer?.mcShader?.params?.scaleBlocks ?? 3.2;
    const glowWeight = primaryLayer?.mcShader?.params?.glowWeight ?? 0.85;
    const elevation = primaryLayer?.mcShader?.params?.elevation ?? 1.0;
    const isDualInk = primaryShaderKind === "mc_ink_gold";
    const layersMeta = buildExportLayersMetadata(scene, ns, slug);

    // 1. Parametric poly_mesh .geo.json
    const geoPath = `RP/models/entity/${ns}_${slug}.geo.json`;
    pushText(geoPath, serializeBedrockPolyMeshGeo(geometryId, scene.boundsBlocks));

    // 2. Seamless noise PNG (slot 1), curl flowmap PNG (slot 2), pixel flipbook strip PNG (slot 0)
    const noiseSeed = (primaryLayer?.seed || 1337) + idx * 31;
    const noisePng = getCachedNoisePng(noiseSeed);
    const flowPng = getCachedFlowPng(noiseSeed + 77);

    let composedFrames = null;
    let framesPng = noisePng;
    if (hasFrames) {
      composedFrames = composeRenderFramesRgba(renderRes);
      const strip = packSpriteSheet(composedFrames, renderRes.width, renderRes.height, {
        cols: composedFrames.length,
        trim: false,
        padding: 0,
        scale: 1
      });
      framesPng = encodePngRgba(strip.rgba, strip.sheetWidth, strip.sheetHeight);
    }

    const noisePath = `RP/textures/${ns}/${slug}_noise.png`;
    const flowPath = `RP/textures/${ns}/${slug}_flow.png`;
    const framesPath = `RP/textures/${ns}/${slug}_frames.png`;
    pushBytes(noisePath, noisePng);
    pushBytes(flowPath, flowPng);
    pushBytes(framesPath, framesPng);

    if (includePreview && composedFrames && composedFrames.length > 0) {
      const cols = Math.min(8, composedFrames.length);
      const sheet = packSpriteSheet(composedFrames, renderRes.width, renderRes.height, {
        cols,
        trim: false,
        padding: 2,
        scale: 1
      });
      pushBytes(`preview/${slug}_sheet.png`, encodePngRgba(sheet.rgba, sheet.sheetWidth, sheet.sheetHeight));
    }

    // 3. GLSL Shaders (entity vertex/fragment + 5 post-process passes)
    const vertPath = `RP/shaders/glsl/${ns}_${slug}.vertex`;
    const fragPath = `RP/shaders/glsl/${ns}_${slug}.fragment`;
    pushText(vertPath, generateEntityVertex(ns, slug, scene));
    pushText(fragPath, generateEntityFragment(ns, slug, scene));

    const ppShaders = generatePostProcessShaders(ns, slug, scene);
    const ppMainPath = `RP/shaders/glsl/${ns}_${slug}_pp_main.fragment`;
    const ppExtractPath = `RP/shaders/glsl/${ns}_${slug}_pp_extract.fragment`;
    const ppBlurHPath = `RP/shaders/glsl/${ns}_${slug}_pp_blur_h.fragment`;
    const ppBlurVPath = `RP/shaders/glsl/${ns}_${slug}_pp_blur_v.fragment`;
    const ppComposePath = `RP/shaders/glsl/${ns}_${slug}_pp_compose.fragment`;
    pushText(ppMainPath, ppShaders.ppMain);
    pushText(ppExtractPath, ppShaders.ppExtract);
    pushText(ppBlurHPath, ppShaders.ppBlurH);
    pushText(ppBlurVPath, ppShaders.ppBlurV);
    pushText(ppComposePath, ppShaders.ppCompose);

    // 4. Dual-pass entity.material entries (primary + secondary VFX_LAYER_i up to 16 layers)
    const makeSamplerStates = () => [
      { samplerIndex: 0, textureFilter: "Point", textureWrap: "Clamp" },
      { samplerIndex: 1, textureFilter: "Bilinear", textureWrap: "Repeat" },
      { samplerIndex: 2, textureFilter: "Bilinear", textureWrap: "Repeat" }
    ];

    entityMatJson.materials[bodyMaterialKey] = {
      vertexShader: `shaders/${ns}_${slug}.vertex`,
      fragmentShader: `shaders/${ns}_${slug}.fragment`,
      defines: isDualInk ? ["VFX_PASS_BODY", "VFX_PASS_INK"] : ["VFX_PASS_BODY"],
      vertexFields: [{ field: "Position" }, { field: "Normal" }, { field: "UV0" }],
      states: ["Blending", "DisableCulling", "DisableDepthWrite"],
      blendSrc: "SourceAlpha",
      blendDst: "InvSourceAlpha",
      alphaSrc: "Zero",
      alphaDst: "One",
      samplerStates: makeSamplerStates()
    };

    entityMatJson.materials[materialKey] = {
      vertexShader: `shaders/${ns}_${slug}.vertex`,
      fragmentShader: `shaders/${ns}_${slug}.fragment`,
      vertexFields: [{ field: "Position" }, { field: "Normal" }, { field: "UV0" }],
      states: ["Blending", "DisableCulling", "DisableDepthWrite"],
      blendSrc: "One",
      blendDst: "One",
      alphaSrc: "One",
      alphaDst: "Zero",
      samplerStates: makeSamplerStates()
    };

    const secondaryLayerCount = Math.min(layersMeta.length, 16);
    for (let li = 1; li < secondaryLayerCount; li++) {
      const lm = layersMeta[li];
      const layerDefine = `VFX_LAYER_${li}`;
      entityMatJson.materials[lm.bodyMaterialKey] = {
        vertexShader: `shaders/${ns}_${slug}.vertex`,
        fragmentShader: `shaders/${ns}_${slug}.fragment`,
        defines: lm.isDualInk ? ["VFX_PASS_BODY", "VFX_PASS_INK", layerDefine] : ["VFX_PASS_BODY", layerDefine],
        vertexFields: [{ field: "Position" }, { field: "Normal" }, { field: "UV0" }],
        states: ["Blending", "DisableCulling", "DisableDepthWrite"],
        blendSrc: "SourceAlpha",
        blendDst: "InvSourceAlpha",
        alphaSrc: "Zero",
        alphaDst: "One",
        samplerStates: makeSamplerStates()
      };
      entityMatJson.materials[lm.materialKey] = {
        vertexShader: `shaders/${ns}_${slug}.vertex`,
        fragmentShader: `shaders/${ns}_${slug}.fragment`,
        defines: [layerDefine],
        vertexFields: [{ field: "Position" }, { field: "Normal" }, { field: "UV0" }],
        states: ["Blending", "DisableCulling", "DisableDepthWrite"],
        blendSrc: "One",
        blendDst: "One",
        alphaSrc: "One",
        alphaDst: "Zero",
        samplerStates: makeSamplerStates()
      };
    }

    // 5. 5-Pass postprocess.material (depth_enable ONLY on Pass 0)
    const passNames = [
      `${ns}_${slug}_pp_main`,
      `${ns}_${slug}_pp_extract`,
      `${ns}_${slug}_pp_blur_h`,
      `${ns}_${slug}_pp_blur_v`,
      `${ns}_${slug}_pp_compose`
    ];
    postMatJson.materials[`${passNames[0]}:pass_common`] = {
      vertexShader: `shaders/${ns}_pp_quad.vertex`,
      fragmentShader: `shaders/${ns}_${slug}_pp_main.fragment`,
      depth_enable: true,
      samplerStates: [
        { samplerIndex: 0, textureFilter: "Bilinear", textureWrap: "Clamp" },
        { samplerIndex: 2, textureFilter: "Point", textureWrap: "Clamp" }
      ]
    };
    postMatJson.materials[`${passNames[1]}:pass_common`] = {
      vertexShader: `shaders/${ns}_pp_quad.vertex`,
      fragmentShader: `shaders/${ns}_${slug}_pp_extract.fragment`,
      scale: 0.25,
      samplerStates: [{ samplerIndex: 0, textureFilter: "Bilinear", textureWrap: "Clamp" }]
    };
    postMatJson.materials[`${passNames[2]}:pass_common`] = {
      vertexShader: `shaders/${ns}_pp_quad.vertex`,
      fragmentShader: `shaders/${ns}_${slug}_pp_blur_h.fragment`,
      scale: 0.25,
      samplerStates: [{ samplerIndex: 0, textureFilter: "Bilinear", textureWrap: "Clamp" }]
    };
    postMatJson.materials[`${passNames[3]}:pass_common`] = {
      vertexShader: `shaders/${ns}_pp_quad.vertex`,
      fragmentShader: `shaders/${ns}_${slug}_pp_blur_v.fragment`,
      scale: 0.25,
      samplerStates: [{ samplerIndex: 0, textureFilter: "Bilinear", textureWrap: "Clamp" }]
    };
    postMatJson.materials[`${passNames[4]}:pass_common`] = {
      vertexShader: `shaders/${ns}_pp_quad.vertex`,
      fragmentShader: `shaders/${ns}_${slug}_pp_compose.fragment`,
      samplerStates: [
        { samplerIndex: 0, textureFilter: "Bilinear", textureWrap: "Clamp" },
        { samplerIndex: 3, textureFilter: "Bilinear", textureWrap: "Clamp" }
      ]
    };

    // 6. Render controllers & client entity JSON
    const rcDefs = {
      [rcBodyId]: {
        geometry: "Geometry.default",
        materials: [{ "*": "Material.body" }],
        textures: ["Texture.default", "Texture.noise", "Texture.flow"]
      },
      [rcDefaultId]: {
        geometry: "Geometry.default",
        materials: [{ "*": "Material.default" }],
        textures: ["Texture.default", "Texture.noise", "Texture.flow"]
      }
    };
    const entityMaterials = { body: bodyMatName, default: matName };
    const entityRenderControllers = [rcBodyId, rcDefaultId];
    for (let li = 1; li < secondaryLayerCount; li++) {
      const lm = layersMeta[li];
      const bodySlot = `body_l${li}`;
      const defSlot = `default_l${li}`;
      entityMaterials[bodySlot] = lm.bodyMatName;
      entityMaterials[defSlot] = lm.matName;
      rcDefs[lm.rcBodyId] = {
        geometry: "Geometry.default",
        materials: [{ "*": `Material.${bodySlot}` }],
        textures: ["Texture.default", "Texture.noise", "Texture.flow"]
      };
      rcDefs[lm.rcDefaultId] = {
        geometry: "Geometry.default",
        materials: [{ "*": `Material.${defSlot}` }],
        textures: ["Texture.default", "Texture.noise", "Texture.flow"]
      };
      entityRenderControllers.push(lm.rcBodyId, lm.rcDefaultId);
    }

    const rcPath = `RP/render_controllers/${ns}_${slug}.render_controllers.json`;
    pushText(rcPath, JSON.stringify({ format_version: "1.8.0", render_controllers: rcDefs }, null, 2));

    const entityPath = `RP/entity/${ns}_${slug}.entity.json`;
    pushText(
      entityPath,
      JSON.stringify({
        format_version: "1.10.0",
        "minecraft:client_entity": {
          description: {
            identifier: entityId,
            materials: entityMaterials,
            textures: {
              default: `textures/${ns}/${slug}_frames`,
              noise: `textures/${ns}/${slug}_noise`,
              flow: `textures/${ns}/${slug}_flow`
            },
            geometry: { default: geometryId },
            render_controllers: entityRenderControllers
          }
        }
      }, null, 2)
    );

    // 7. DSP stereo WAV audio & sound_definitions registration
    let wavPath = null;
    if (includeAudio) {
      const audio = renderRes
        ? bakeClipAudio(renderRes, clipProj, clipReg)
        : { wetL: new Float32Array(4410), wetR: new Float32Array(4410) };
      wavPath = `RP/sounds/${ns}/${slug}.wav`;
      pushBytes(wavPath, encodeWavPcm16Bytes(audio.wetL, audio.wetR, 44100));
      soundDefsJson.sound_definitions[soundName] = {
        category: "neutral",
        sounds: [{ name: `sounds/${ns}/${slug}`, volume: 1.0, pitch: 1.0 }]
      };
    }

    const pf = scene.postfx || {};
    const hasPostFx = Boolean(
      pf.bloom?.enabled ||
      pf.depthLight?.enabled ||
      pf.depthOutline?.enabled ||
      pf.envDarken?.enabled ||
      pf.spaceWarp?.enabled ||
      pf.impactFrame?.enabled
    );

    effects.push({
      slug,
      name: scene.name,
      entityId,
      geometryId,
      materialKey,
      bodyMaterialKey,
      isDualInk,
      shaderKind: primaryShaderKind,
      meshMode,
      fps: scene.fps,
      frameCount: scene.frameCount,
      layerCount: layersMeta.length,
      layers: layersMeta,
      postName,
      postPassMaterials: passNames,
      hasPostFx,
      soundName,
      durationSec: scene.durationSec,
      files: {
        geo: geoPath,
        entity: entityPath,
        renderController: rcPath,
        noisePng: noisePath,
        flowPng: flowPath,
        framesPng: framesPath,
        vertex: vertPath,
        fragment: fragPath,
        ppMain: ppMainPath,
        ppExtract: ppExtractPath,
        ppBlurH: ppBlurHPath,
        ppBlurV: ppBlurVPath,
        ppCompose: ppComposePath,
        wav: wavPath
      }
    });

    pyEntries.push({
      slug,
      entityId,
      postName,
      postPassMaterials: passNames,
      hasPostFx,
      soundName,
      durationSec: scene.durationSec,
      scaleBlocks,
      shaderModeId: SHADER_MODE_IDS[primaryShaderKind] ?? 0,
      meshModeId: MESH_MODE_IDS[meshMode] ?? 0,
      glowWeight,
      elevation,
      peakTimes: scene.peakTimes || []
    });
  }

  // @section pack_shared_and_python | 写入合并材质、音频定义与 ModSDK Python 运行时脚本
  pushText("RP/materials/entity.material", JSON.stringify(entityMatJson, null, 2));
  pushText("RP/materials/postprocess.material", JSON.stringify(postMatJson, null, 2));
  if (includeAudio) {
    pushText("RP/sounds/sound_definitions.json", JSON.stringify(soundDefsJson, null, 2));
  }

  if (includePython) {
    const pyFilesMap = {
      "__init__.py": generateInitPy(),
      "modMain.py": generateModMainPy(ns, pkgName),
      "camera_view.py": generateCameraViewPy(),
      "post_lease.py": generatePostLeasePy(),
      "effect_profiles.py": generateEffectProfilesPy(pyEntries),
      "vfx_client_system.py": generateVfxClientSystemPy(ns, pkgName)
    };
    for (const [fname, content] of Object.entries(pyFilesMap)) {
      pushText(`BP/scripts/${pkgName}/${fname}`, content);
    }
  }

  pushText("README.txt", buildReadmeText(packName, ns, pkgName, effects, { includePython, includeAudio }));

  // @section pack_validate_and_summarize | 执行内存校验并附加确定性清单摘要文件
  const validation = validatePackInMemory(files, effects, { includePython, includeAudio, includePreview }, textCache);
  const summaryPayload = {
    ok: validation.ok,
    packName,
    namespace: ns,
    pkgName,
    id: primarySlug,
    effectCount: effects.length,
    layerCount: validation.stats.layerCount,
    hasAudio: Boolean(includeAudio),
    hasPython: Boolean(includePython),
    hasPreview: Boolean(includePreview),
    effects: effects.map(e => ({
      slug: e.slug,
      name: e.name,
      entityId: e.entityId,
      geometryId: e.geometryId,
      shaderKind: e.shaderKind,
      meshMode: e.meshMode,
      fps: e.fps,
      frameCount: e.frameCount,
      layerCount: e.layerCount,
      postName: e.postName,
      soundName: e.soundName,
      durationSec: e.durationSec
    })),
    validation,
    files: files.map(f => ({ path: f.path, bytes: f.data.byteLength }))
  };

  const summaryBytes = _textEncoder.encode(JSON.stringify(summaryPayload, null, 2));
  files.push({ path: "manifest_summary.json", data: summaryBytes });
  validation.stats.totalFiles = files.length;
  validation.stats.jsonCount += 1;
  validation.stats.totalBytes += summaryBytes.byteLength;

  const summary = {
    packName,
    namespace: ns,
    pkgName,
    id: primarySlug,
    effectCount: effects.length,
    layerCount: validation.stats.layerCount,
    fileCount: files.length,
    totalBytes: validation.stats.totalBytes,
    hasAudio: Boolean(includeAudio),
    hasPython: Boolean(includePython),
    hasPreview: Boolean(includePreview),
    effects: summaryPayload.effects
  };

  return {
    ok: validation.ok,
    packName,
    namespace: ns,
    id: primarySlug,
    pkgName,
    compiled: primaryCompiled,
    effects,
    files,
    validation,
    summary
  };
}

// @section pack_export_mc3d_zip | 构建完整 MC3D 资源包并直接归档为浏览器可下载 ZIP
/**
 * Builds the MC3D Resource + Behavior Pack in-memory and encodes it as a deterministic
 * browser-downloadable `.zip` archive (`Uint8Array`).
 *
 * @param {object | object[]} fileObj - Single `vfx-file/1` object (or non-empty array).
 * @param {object} [opts] - Forwarded to `buildMc3dPackFiles`, plus optional `{ mtime?: Date, comment?: string }`.
 */
export function exportMc3dPackZip(fileObj, opts = {}) {
  const options = opts && typeof opts === "object" && !Array.isArray(opts) ? opts : {};
  const built = buildMc3dPackFiles(fileObj, options);
  const zipEntries = built.files.map(f => ({
    name: f.path,
    data: f.data
  }));
  const bytes = encodeZip(zipEntries, {
    mtime: options.mtime,
    comment: options.comment
  });
  return {
    ok: built.ok,
    filename: `${built.packName}.zip`,
    packName: built.packName,
    namespace: built.namespace,
    id: built.id,
    bytes,
    fileCount: built.files.length,
    totalBytes: bytes.byteLength,
    validation: built.validation,
    summary: built.summary
  };
}
