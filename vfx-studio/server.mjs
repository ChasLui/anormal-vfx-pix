/**
 * VFX Studio Server:
 * - Static serving for /app and /sdk
 * - Freeform disk-backed Project Filesystem API locked to vfx-studio/projects/
 * - Built-in pixel templates, catalog preferences, custom shapes, MP4 export, and streaming AI generation
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compileVfxFile, validateVfxFile } from "./sdk/core/vfx-file.js";
import * as categories from "./sdk/core/categories.js";
import { renderClip } from "./sdk/core/pipeline.js";
import { bakeClipAudio } from "./sdk/audio/clip-audio.js";
import { inspectVfxRender } from "./sdk/core/inspector.js";
import { remixVfxFile } from "./sdk/core/remix.js";
import { ASSET_TYPES, createRegistry, getAssetCatalogStats } from "./sdk/assets/registry.js";
import {
  getTemplateById,
  getTemplateMeta,
  getTemplateStats,
  hasTemplate,
  listTemplateMeta
} from "./sdk/templates/index.js";
import { findFfmpegExecutable } from "./sdk/cli/doctor.mjs";
import { withFileLock } from "./sdk/node/catalog-lock.mjs";
import { readFileIfExists, writeFileAtomic } from "./sdk/node/fs-safe.mjs";
import {
  MAX_RESUME_CODE,
  MAX_RESUME_THINKING,
  readAiConfig,
  saveAiConfig,
  testAiConnection,
  readGeneratedManifest,
  deleteGeneratedAsset,
  revertGeneratedAsset,
  getGeneratedModuleSource,
  loadGeneratedAssets,
  activeModelLabel,
  sanitizeErrorText,
  generateVfxAsset
} from "./ai/generator.mjs";

const activeGenerateJobs = new Map();
const MAX_ACTIVE_GENERATE_JOBS = 32;
const SUPPORTED_PIPELINES = Array.isArray(categories.PIPELINE_MODES) ? categories.PIPELINE_MODES : ["pixel", "mc3d"];

const IS_WIN = process.platform === "win32";
const DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECTS_DIR = path.join(DIR, "projects");
const APP_DIR = path.join(DIR, "app");
const SDK_DIR = path.join(DIR, "sdk");
const PORT = Number(process.env.PORT) || 4180;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_MP4_FRAMES = 600;
const MAX_REMIX_COUNT = 24;
const MAX_TREE_DEPTH = 16;
const VALID_GENERATE_KINDS = new Set(["body", "texture", "trait", "element", "palette", "projectile_cfg", "emitter_cfg"]);
const GENERATED_MODULE_KINDS = new Set(["body", "texture", "trait", "element"]);
const ASSET_ID_RX = /^[a-z0-9_-]{1,64}$/i;
const JOB_ID_RX = /^gen_[a-z0-9_-]{4,64}$/i;
const WIN_RESERVED_NAME_RX = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const LOCAL_HOST_HEADER_RX = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;

// @section trim_char_helpers | 以线性复杂度裁剪字符串首尾指定字符
function trimLeadingChar(str, code) {
  let start = 0;
  while (start < str.length && str.charCodeAt(start) === code) start++;
  return start === 0 ? str : str.slice(start);
}

function trimTrailingChar(str, code) {
  let end = str.length;
  while (end > 0 && str.charCodeAt(end - 1) === code) end--;
  return end === str.length ? str : str.slice(0, end);
}

function trimChar(str, code) {
  let start = 0;
  let end = str.length;
  while (start < end && str.charCodeAt(start) === code) start++;
  while (end > start && str.charCodeAt(end - 1) === code) end--;
  return (start === 0 && end === str.length) ? str : str.slice(start, end);
}

// @section sanitize_http_error | 剥离内部堆栈并截断对外返回的 HTTP 错误摘要
function sanitizeHttpErrorMessage(raw, fallback = "Internal server error") {
  if (typeof raw !== "string") return fallback;
  const lines = raw.split(/\r?\n/);
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    if (i > 0 && /^\s+at\s+/.test(lines[i])) break;
    kept.push(lines[i]);
  }
  const cleaned = kept.join("\n").trim();
  return cleaned ? cleaned.slice(0, 2000) : fallback;
}

// @section paths_equal | 兼容 Windows 大小写不敏感的路径等价比较
function pathsEqual(a, b) {
  return IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// @section is_sub_path | 判断目标路径是否严格位于父目录之内
function isSubPath(parent, child) {
  const rel = path.relative(parent, child);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

// @section is_local_hostname | 判断主机名是否为本机回环地址
function isLocalHostname(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1";
}

// @section is_local_host_header | 校验 HTTP Host 请求头仅允许本机回环地址与端口
function isLocalHostHeader(host, localPort) {
  if (!host) return true;
  if (typeof host !== "string") return false;
  const match = host.match(LOCAL_HOST_HEADER_RX);
  if (!match) return false;
  if (match[1] !== undefined) {
    const portNum = Number(match[1]);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false;
    if (localPort && portNum !== localPort) return false;
  }
  return true;
}

// @section is_local_origin | 校验 Origin 请求头匹配当前本机回环监听端口
function isLocalOrigin(origin, port) {
  if (!origin) return true;
  if (typeof origin !== "string") return false;
  try {
    const parsed = new URL(origin);
    return (parsed.protocol === "http:" || parsed.protocol === "https:")
      && isLocalHostname(parsed.hostname.toLowerCase())
      && (parsed.port || (parsed.protocol === "http:" ? "80" : "443")) === String(port);
  } catch {
    return false;
  }
}

// @section is_cross_site_request | 判断浏览器请求头是否标识为跨站请求
function isCrossSiteRequest(req) {
  const sfs = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
  return sfs === "cross-site";
}

// @section has_symlink_ancestor | 检查项目目录之下路径祖先是否包含符号链接或越界目标
function hasSymlinkAncestor(fullPath) {
  let current = fullPath;
  while (!pathsEqual(current, PROJECTS_DIR)) {
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    const parent = path.dirname(current);
    if (pathsEqual(parent, current)) break;
    current = parent;
  }
  // Verify deepest existing ancestor stays inside real PROJECTS_DIR
  let realRoot;
  try {
    realRoot = fs.realpathSync(PROJECTS_DIR);
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
  let probe = fullPath;
  while (!pathsEqual(probe, PROJECTS_DIR)) {
    try {
      const realProbe = fs.realpathSync(probe);
      if (!pathsEqual(realProbe, realRoot) && !isSubPath(realRoot, realProbe)) return true;
      break;
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    const parent = path.dirname(probe);
    if (pathsEqual(parent, probe)) break;
    probe = parent;
  }
  return false;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wav": "audio/wav",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".txt": "text/plain; charset=utf-8"
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY"
};
const STATIC_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "worker-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "form-action 'self'",
  "frame-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'"
].join("; ");

// @section ensure_projects_dir | 确保本地工程数据根目录存在
function ensureProjectsDir() {
  fs.mkdirSync(PROJECTS_DIR, { recursive: true });
}

// @section is_valid_custom_palette | 校验自定义七阶色板对象结构
function isValidCustomPalette(p) {
  return Boolean(
    p
    && typeof p === "object"
    && !Array.isArray(p)
    && typeof p.id === "string"
    && ASSET_ID_RX.test(p.id)
    && typeof p.name === "string"
    && p.name.trim().length > 0
    && Array.isArray(p.colors)
    && p.colors.length === 7
    && p.colors.every(c => typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c))
  );
}

// @section read_custom_palettes_disk | 无竞态从磁盘目录配置读取合法自定义色板列表
function readCustomPalettesFromDisk() {
  const catPath = path.join(PROJECTS_DIR, ".catalog.json");
  const raw = readFileIfExists(catPath, "utf8");
  if (raw === null) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed?.customPalettes)) return [];
    return parsed.customPalettes
      .filter(isValidCustomPalette)
      .map(p => ({ ...p, name: p.name.trim(), colors: p.colors.map(c => c.toLowerCase()) }));
  } catch {
    return [];
  }
}

// @section load_api_vfx_input | 从接口请求体安全加载内存工程或受控项目路径下的 vfx.json
function loadApiVfxInput(body) {
  if (body?.file !== undefined) {
    if (!body.file || typeof body.file !== "object" || Array.isArray(body.file)) {
      throw Object.assign(new Error("Invalid file payload: expected a vfx-file/1 object"), { status: 400 });
    }
    return body.file;
  }
  if (body?.path !== undefined) {
    if (typeof body.path !== "string" || !body.path.trim()) {
      throw Object.assign(new Error("Invalid path: expected a non-empty .vfx.json relative path"), { status: 400 });
    }
    const { full } = resolveProjectPath(body.path, { requireVfxExt: true });
    let fd = -1;
    let raw;
    try {
      const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
      fd = fs.openSync(full, openFlags);
      const st = fs.fstatSync(fd);
      if (!st.isFile()) {
        throw Object.assign(new Error("File not found"), { status: 404 });
      }
      raw = fs.readFileSync(fd, "utf8");
    } catch (err) {
      if (err?.status) throw err;
      if (err?.code === "ELOOP") {
        throw Object.assign(new Error("Symbolic links are not permitted"), { status: 403 });
      }
      if (err?.code === "ENOENT") {
        throw Object.assign(new Error("File not found"), { status: 404 });
      }
      throw err;
    } finally {
      if (fd >= 0) {
        try { fs.closeSync(fd); } catch {}
      }
    }
    try {
      return JSON.parse(raw);
    } catch {
      throw Object.assign(new Error("Project file contains invalid JSON"), { status: 422 });
    }
  }
  throw Object.assign(new Error("Provide either file or path"), { status: 400 });
}

// @section build_server_registry | 构建包含自定义色板与已校验生成资产的服务端注册表
async function buildServerRegistry(fileObj = null) {
  const inlinePalettes = Array.isArray(fileObj?.customPalettes)
    ? fileObj.customPalettes.filter(p => (
      p && typeof p.id === "string" && p.id.trim()
      && ((Array.isArray(p.colors) && p.colors.length === 7)
        || (p.derive && typeof p.derive === "object" && !Array.isArray(p.derive)))
    ))
    : [];
  const customPalettes = [...inlinePalettes, ...readCustomPalettesFromDisk()];
  const extraAssets = await loadGeneratedAssets();
  return createRegistry(customPalettes, extraAssets);
}

// @section resolve_mc3d_export_target | 严格校验并解析 MC3D 导出目录与命名空间
function resolveMc3dExportTarget(body, fileObj) {
  const rawNs = body?.namespace;
  let ns = "pixvfx";
  if (rawNs !== undefined && rawNs !== null && rawNs !== "") {
    if (typeof rawNs !== "string" || /[\x00-\x1f/\\]/.test(rawNs) || rawNs.includes("..")) {
      throw Object.assign(new Error("非法的导出命名空间"), { status: 400 });
    }
    const cleanNs = trimTrailingChar(
      rawNs
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_]+/g, "_"),
      95
    );
    if (!cleanNs || cleanNs.length > 64 || !/^[a-z][a-z0-9_]*$/.test(cleanNs)) {
      throw Object.assign(new Error("导出命名空间须以小写字母开头，仅含小写字母/数字/下划线且不超过 64 字符"), { status: 400 });
    }
    if (WIN_RESERVED_NAME_RX.test(cleanNs)) {
      throw Object.assign(new Error("导出命名空间不能使用系统保留名称"), { status: 400 });
    }
    ns = cleanNs;
  }

  const rawSubdir = body?.outSubdir;
  if (rawSubdir !== undefined && rawSubdir !== null && rawSubdir !== "") {
    if (typeof rawSubdir !== "string") {
      throw Object.assign(new Error("非法的导出子目录"), { status: 400 });
    }
    const trimmedSub = rawSubdir.trim();
    if (
      /[\x00-\x1f/\\]/.test(trimmedSub)
      || trimmedSub.includes("..")
      || /^[a-zA-Z]:/.test(trimmedSub)
      || trimmedSub.startsWith(".")
      || WIN_RESERVED_NAME_RX.test(trimmedSub)
    ) {
      throw Object.assign(new Error("非法导出路径"), { status: 403 });
    }
  }

  const slugSource = (typeof rawSubdir === "string" && rawSubdir.trim())
    ? rawSubdir.trim()
    : String(fileObj.id || fileObj.name || "mc3d_vfx");
  const slug = trimChar(
    slugSource
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_"),
    95
  ).slice(0, 64) || "mc3d_vfx";
  if (WIN_RESERVED_NAME_RX.test(slug) || slug.startsWith(".")) {
    throw Object.assign(new Error("导出目录名不能使用系统保留名称"), { status: 403 });
  }

  const exportsRoot = path.resolve(PROJECTS_DIR, "_mc3d_exports");
  const outDir = path.resolve(exportsRoot, slug);
  if (!isSubPath(PROJECTS_DIR, exportsRoot) || !isSubPath(exportsRoot, outDir)) {
    throw Object.assign(new Error("非法导出路径"), { status: 403 });
  }
  if (hasSymlinkAncestor(exportsRoot) || hasSymlinkAncestor(outDir)) {
    throw Object.assign(new Error("Symbolic links are not permitted"), { status: 403 });
  }
  return { ns, slug, outDir };
}

// @section send_json | 输出带安全响应头的 JSON 响应并按需关闭连接
function sendJson(res, status, payload, { close = false } = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...(close ? { Connection: "close" } : {}),
    ...SECURITY_HEADERS
  });
  if (close) {
    res.once("finish", () => {
      const sock = res.socket;
      if (!sock || sock.destroyed) return;
      const killer = setTimeout(() => {
        try { if (!sock.destroyed) sock.destroy(); } catch {}
      }, 2000);
      killer.unref?.();
      sock.once("close", () => clearTimeout(killer));
    });
  }
  res.end(body);
}

// @section send_plain | 输出带安全响应头的纯文本响应
function sendPlain(res, status, message, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
    ...extraHeaders
  });
  res.end(message);
}

// @section read_json_body | 有界读取并解析请求体 JSON 且防御超大载荷
function readJsonBody(req, maxBytes = MAX_BODY_BYTES, { requireObject = false } = {}) {
  return new Promise((resolve, reject) => {
    const hardDropBytes = maxBytes + 8 * 1024 * 1024;
    const contentLen = Number(req.headers["content-length"]);
    if (Number.isFinite(contentLen) && contentLen > hardDropBytes) {
      req.resume();
      reject(Object.assign(new Error("Payload too large"), { status: 413, closeConnection: true }));
      return;
    }
    let bytes = 0;
    let settled = false;
    let overflowed = Number.isFinite(contentLen) && contentLen > maxBytes;
    let drainTimer = null;
    const chunks = [];
    const clearDrainTimer = () => {
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
    };
    const fail = err => {
      if (settled) return;
      settled = true;
      clearDrainTimer();
      chunks.length = 0;
      reject(err);
    };
    const armOverflowDrain = () => {
      overflowed = true;
      chunks.length = 0;
      if (!drainTimer) {
        drainTimer = setTimeout(() => {
          fail(Object.assign(new Error("Payload too large"), { status: 413, closeConnection: true }));
        }, 1500);
        drainTimer.unref?.();
      }
    };
    if (overflowed) armOverflowDrain();
    req.on("data", chunk => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > hardDropBytes) {
        req.resume();
        fail(Object.assign(new Error("Payload too large"), { status: 413, closeConnection: true }));
        return;
      }
      if (overflowed || bytes > maxBytes) {
        armOverflowDrain();
        return;
      }
      chunks.push(chunk);
    });
    req.on("aborted", () => {
      fail(Object.assign(new Error("Request aborted"), { status: 499 }));
    });
    req.on("end", () => {
      if (settled) return;
      if (overflowed) {
        fail(Object.assign(new Error("Payload too large"), { status: 413 }));
        return;
      }
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        const parsed = text ? JSON.parse(text) : {};
        if (requireObject && (!parsed || typeof parsed !== "object" || Array.isArray(parsed))) {
          fail(Object.assign(new Error("JSON body must be an object"), { status: 400 }));
          return;
        }
        settled = true;
        clearDrainTimer();
        resolve(parsed);
      } catch {
        fail(Object.assign(new Error("Invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", err => fail(err));
  });
}

// @section resolve_ffmpeg_bin | 定位本机 ffmpeg 可执行路径用于视频导出
function resolveFfmpegBin() {
  return findFfmpegExecutable() || "ffmpeg";
}

// @section encode_frames_to_mp4 | 将帧图像序列与可选音频编码为高清 MP4 视频
function encodeFramesToMp4({ frames, fps = 24, wavBase64 = "", transparent = true, outSize = 1024, signal = null }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error("Export cancelled"), { status: 499 }));
      return;
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-mp4-"));
    let cleaned = false;
    const cleanupDir = () => {
      if (cleaned) return;
      cleaned = true;
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    };
    try {
      for (let i = 0; i < frames.length; i++) {
        if (typeof frames[i] !== "string" || !frames[i]) {
          throw Object.assign(new Error(`第 ${i + 1} 帧数据无效`), { status: 400 });
        }
        const raw = frames[i].replace(/^data:image\/png;base64,/, "");
        const buf = Buffer.from(raw, "base64");
        if (!buf.length) {
          throw Object.assign(new Error(`第 ${i + 1} 帧解码为空`), { status: 400 });
        }
        const fname = path.join(tmpDir, `f_${String(i).padStart(4, "0")}.png`);
        fs.writeFileSync(fname, buf);
      }
      const hasAudio = typeof wavBase64 === "string" && Boolean(wavBase64);
      const wavPath = path.join(tmpDir, "audio.wav");
      if (hasAudio) {
        const rawWav = wavBase64.replace(/^data:audio\/wav;base64,/, "");
        fs.writeFileSync(wavPath, Buffer.from(rawWav, "base64"));
      }
      const outPath = path.join(tmpDir, "out.mp4");
      const safeFps = Math.max(1, Math.min(60, Number(fps) || 24));
      const safeSize = Math.max(256, Math.min(2048, Math.round((Number(outSize) || 1024) / 2) * 2));
      const args = [
        "-y",
        "-framerate", String(safeFps),
        "-i", path.join(tmpDir, "f_%04d.png")
      ];
      if (hasAudio) args.push("-i", wavPath);

      args.push("-vf", `scale=${safeSize}:${safeSize}:flags=neighbor`);

      // hevc_videotoolbox alpha encoding is macOS-only; gracefully fall back to H.264 on Windows/Linux
      const useAlphaHevc = transparent && process.platform === "darwin";
      if (useAlphaHevc) {
        // High-res 1024x1024 HEVC with Alpha inside .mp4 (exact integer nearest-neighbor pixel upscale)
        args.push(
          "-c:v", "hevc_videotoolbox",
          "-alpha_quality", "1.0",
          "-allow_sw", "1",
          "-vtag", "hvc1",
          "-pix_fmt", "bgra",
          "-q:v", "92",
          "-movflags", "+faststart"
        );
      } else {
        args.push(
          "-c:v", "libx264",
          "-pix_fmt", "yuv420p",
          "-crf", "14",
          "-preset", "fast",
          "-movflags", "+faststart"
        );
      }
      if (hasAudio) args.push("-c:a", "aac", "-b:a", "192k", "-shortest");
      args.push(outPath);

      let child = null;
      const onAbort = () => {
        if (child && child.exitCode === null) {
          try { child.kill(IS_WIN ? undefined : "SIGKILL"); } catch {}
        }
      };
      signal?.addEventListener?.("abort", onAbort, { once: true });

      child = execFile(
        resolveFfmpegBin(),
        args,
        { timeout: 45000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, signal: signal || undefined },
        (err, _stdout, stderr) => {
          signal?.removeEventListener?.("abort", onAbort);
          try {
            if (signal?.aborted) {
              reject(Object.assign(new Error("Export cancelled"), { status: 499 }));
              return;
            }
            if (err) {
              const tail = String(stderr || "").trim().slice(-1000);
              reject(new Error(`ffmpeg 编码失败: ${tail || err.message}`));
              return;
            }
            const buf = fs.readFileSync(outPath);
            resolve({ buf, alphaFallback: transparent && !useAlphaHevc });
          } catch (readErr) {
            reject(readErr);
          } finally {
            cleanupDir();
          }
        }
      );
    } catch (err) {
      cleanupDir();
      reject(err);
    }
  });
}

// @section resolve_project_path | 安全解析项目目录内相对路径并拒绝穿越与保留名
/**
 * Safely resolve a relative path inside PROJECTS_DIR.
 * Rejects absolute paths, path traversal (`..`), dotfiles, control chars, drive prefixes, and reserved names.
 */
function resolveProjectPath(relInput, { requireVfxExt = false } = {}) {
  if (typeof relInput !== "string" || !relInput.trim()) {
    throw Object.assign(new Error("Path is required"), { status: 400 });
  }
  if (/[\x00-\x1f]/.test(relInput) || /^[a-zA-Z]:/.test(relInput) || path.isAbsolute(relInput) || relInput.startsWith("/") || relInput.startsWith("\\")) {
    throw Object.assign(new Error("Forbidden path"), { status: 403 });
  }
  const normalized = trimChar(relInput.replace(/\\/g, "/"), 47);
  const segments = normalized.split("/").filter(Boolean);
  if (
    !segments.length
    || segments.some(s => s === "." || s === ".." || s.startsWith(".") || /[<>:"|?*]/.test(s) || /[ .]$/.test(s) || WIN_RESERVED_NAME_RX.test(s))
  ) {
    throw Object.assign(new Error("Forbidden path traversal"), { status: 403 });
  }
  if (requireVfxExt && !normalized.endsWith(".vfx.json")) {
    throw Object.assign(new Error("Only .vfx.json files are permitted"), { status: 403 });
  }
  const full = path.resolve(PROJECTS_DIR, ...segments);
  if (!isSubPath(PROJECTS_DIR, full)) {
    throw Object.assign(new Error("Path escapes projects directory"), { status: 403 });
  }
  if (hasSymlinkAncestor(full)) {
    throw Object.assign(new Error("Symbolic links are not permitted"), { status: 403 });
  }
  return { full, rel: segments.join("/"), segments };
}

// @section scan_tree | 递归扫描项目目录树并提取 vfx.json 摘要元数据
function scanTree(dirPath, relPrefix = "", depth = 0) {
  if (depth > MAX_TREE_DEPTH) return [];
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  const folders = [];
  const files = [];
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  for (const ent of entries) {
    if (ent.name.startsWith(".") || ent.isSymbolicLink()) continue;
    const childFull = path.join(dirPath, ent.name);
    const childRel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      folders.push({
        type: "folder",
        name: ent.name,
        path: childRel,
        children: scanTree(childFull, childRel, depth + 1)
      });
    } else if (ent.isFile() && ent.name.endsWith(".vfx.json")) {
      let fd = -1;
      let st;
      let raw;
      try {
        fd = fs.openSync(childFull, openFlags);
        st = fs.fstatSync(fd);
        if (!st.isFile()) continue;
        raw = fs.readFileSync(fd, "utf8");
      } catch {
        continue;
      } finally {
        if (fd >= 0) {
          try { fs.closeSync(fd); } catch {}
        }
      }
      let meta = { name: ent.name.replace(/\.vfx\.json$/, ""), elements: [], subtype: "" };
      try {
        const parsed = JSON.parse(raw);
        meta = {
          id: parsed.id || "",
          name: parsed.name || meta.name,
          subtype: parsed.subtype || "",
          elements: Array.isArray(parsed.elements) ? parsed.elements : []
        };
      } catch {}
      files.push({
        type: "file",
        fileName: ent.name,
        name: meta.name,
        path: childRel,
        subtype: meta.subtype,
        elements: meta.elements,
        updatedAt: st.mtime.toISOString()
      });
    }
  }
  folders.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  files.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  return [...folders, ...files];
}

// @section query_templates | 基于统一内置模板目录执行筛选分页与按需载荷组装
function queryTemplates(searchParams = null) {
  const getParam = key => {
    const raw = searchParams?.get(key);
    return typeof raw === "string" ? raw.trim() : "";
  };
  const parseBoolFlag = key => {
    const v = getParam(key).toLowerCase();
    return v === "1" || v === "true";
  };

  const pipelineParam = getParam("pipeline");
  const includeData = parseBoolFlag("includeData");
  const rawOffset = getParam("offset");
  const rawLimit = getParam("limit");
  const offset = /^\d+$/.test(rawOffset) ? Number.parseInt(rawOffset, 10) : 0;
  let limit;
  if (rawLimit !== "") {
    if (/^\d+$/.test(rawLimit)) {
      const parsed = Number.parseInt(rawLimit, 10);
      limit = includeData ? Math.min(parsed, 200) : parsed;
    } else if (/^-\d+$/.test(rawLimit)) {
      limit = 0;
    } else {
      limit = includeData ? 64 : 50;
    }
  } else if (includeData) {
    limit = 64;
  }

  if (pipelineParam && !SUPPORTED_PIPELINES.includes(pipelineParam)) {
    const stats = getTemplateStats();
    return {
      total: stats.total,
      filtered: 0,
      offset,
      limit: limit ?? 0,
      hasMore: false,
      facets: {
        pipelines: {},
        categories: {},
        elements: {},
        palettes: {},
        traits: {},
        shapeKinds: {},
        playbackModes: {}
      },
      templates: []
    };
  }

  const opts = {
    offset,
    ...(limit !== undefined ? { limit } : {}),
    ...(getParam("q") ? { q: getParam("q") } : {}),
    ...(pipelineParam ? { pipeline: pipelineParam } : {}),
    ...(getParam("category") ? { category: getParam("category") } : {}),
    ...(getParam("subtype") ? { subtype: getParam("subtype") } : {}),
    ...(getParam("element") ? { element: getParam("element") } : {}),
    ...(getParam("palette") ? { palette: getParam("palette") } : {}),
    ...(getParam("trait") ? { trait: getParam("trait") } : {}),
    ...(getParam("shapeKind") ? { shapeKind: getParam("shapeKind") } : {}),
    ...(getParam("playbackMode") ? { playbackMode: getParam("playbackMode") } : {}),
    ...(getParam("tag") ? { tag: getParam("tag") } : {}),
    ...(parseBoolFlag("curatedOnly") ? { curatedOnly: true } : {}),
    ...(parseBoolFlag("featuredOnly") ? { featuredOnly: true } : {})
  };

  const result = listTemplateMeta(opts);
  const templates = result.templates.filter(t => !t.pipeline || SUPPORTED_PIPELINES.includes(t.pipeline));
  if (!includeData) {
    return { ...result, templates };
  }
  return {
    ...result,
    templates: templates.map(meta => ({ ...meta, data: getTemplateById(meta.id) }))
  };
}

// @section serialize_http_asset | 将物化后的节点资产序列化为安全的 HTTP JSON 载荷
function serializeHttpAsset(type, item) {
  const base = {
    id: item.id,
    type,
    name: item.name || item.id,
    description: item.description || "",
    family: item.family || item.baseId || item.id,
    baseId: item.baseId || item.id,
    curated: Boolean(item.curated),
    tags: Array.isArray(item.tags) ? item.tags.slice() : [],
    ...(item.custom ? { custom: true } : {}),
    ...(item.aiGenerated ? { aiGenerated: true } : {})
  };
  if (type === "texture") {
    return { ...base, material: item.audio?.material || null };
  }
  if (type === "body") {
    return { ...base, archetype: item.archetype, durationSec: item.durationSec, material: item.audio?.material || null };
  }
  if (type === "trait") {
    return { ...base, stage: item.stage, params: item.params || {} };
  }
  if (type === "element") {
    return { ...base, palette: item.palette, audioKit: item.audioKit, motion: item.motion };
  }
  if (type === "palette") {
    return { ...base, colors: item.palette || item.colors };
  }
  if (type === "mc_shader") {
    return { ...base, tag: item.tag, shaderKind: item.shaderKind, blendMode: item.blendMode, params: item.params || {} };
  }
  if (type === "mc_postfx") {
    return { ...base, tag: item.tag, stage: item.stage, params: item.params || {} };
  }
  return base;
}

// @section query_http_assets | 校验查询参数并从服务端注册表分页检索 8,200+ 内置与自定义节点
function queryHttpAssets(registry, searchParams) {
  const getParam = key => {
    const raw = searchParams?.get(key);
    return typeof raw === "string" ? raw.trim() : "";
  };
  const assetType = getParam("type");
  if (!assetType || !ASSET_TYPES.includes(assetType)) {
    throw Object.assign(
      new Error(`Invalid or missing query parameter "type". Expected one of: ${ASSET_TYPES.join(", ")}`),
      { status: 400 }
    );
  }
  const rawOffset = getParam("offset");
  let offset = 0;
  if (rawOffset !== "") {
    if (!/^\d+$/.test(rawOffset)) {
      throw Object.assign(new Error('Invalid query parameter "offset": expected a non-negative integer'), { status: 400 });
    }
    const parsedOffset = Number.parseInt(rawOffset, 10);
    if (!Number.isSafeInteger(parsedOffset)) {
      throw Object.assign(new Error('Invalid query parameter "offset": integer out of safe range'), { status: 400 });
    }
    offset = parsedOffset;
  }
  const rawLimit = getParam("limit");
  let limit = 50;
  if (rawLimit !== "") {
    if (!/^\d+$/.test(rawLimit)) {
      throw Object.assign(new Error('Invalid query parameter "limit": expected a non-negative integer'), { status: 400 });
    }
    const parsedLimit = Number.parseInt(rawLimit, 10);
    if (!Number.isSafeInteger(parsedLimit)) {
      throw Object.assign(new Error('Invalid query parameter "limit": integer out of safe range'), { status: 400 });
    }
    limit = Math.min(500, parsedLimit);
  }
  const rawCurated = getParam("curated").toLowerCase();
  let curated;
  if (rawCurated === "true" || rawCurated === "1") curated = true;
  else if (rawCurated === "false" || rawCurated === "0") curated = false;
  else if (rawCurated !== "") {
    throw Object.assign(new Error('Invalid query parameter "curated": expected true or false'), { status: 400 });
  }

  const q = getParam("q");
  const family = getParam("family");
  const tag = getParam("tag");
  const page = registry.query(assetType, {
    ...(q ? { q } : {}),
    ...(family ? { family } : {}),
    ...(tag ? { tag } : {}),
    ...(curated !== undefined ? { curated } : {}),
    offset: limit === 0 ? 0 : offset,
    limit: limit === 0 ? 1 : limit
  });
  const effectiveOffset = limit === 0 ? Math.min(offset, page.total) : page.offset;
  const rawItems = limit === 0
    ? []
    : page.items.map(meta => registry.get(assetType, meta.id)).filter(Boolean);
  const items = rawItems.map(item => serializeHttpAsset(assetType, item));
  const stats = getAssetCatalogStats(registry);
  const typeTotal = stats.byType[assetType].total;
  const hasMore = effectiveOffset + items.length < page.total;
  return {
    type: assetType,
    total: typeTotal,
    filtered: page.total,
    offset: effectiveOffset,
    limit,
    hasMore,
    facets: page.facets,
    items
  };
}

// @section atomic_write_json | 通过跨平台临时文件原子写入 JSON 数据
function atomicWriteJson(fullPath, obj) {
  writeFileAtomic(fullPath, JSON.stringify(obj, null, 2), "utf8");
}

// @section handle_api | 分发并处理全部本地工作室 REST API 请求
async function handleApi(req, res, urlObj) {
  const pathname = urlObj.pathname;
  const method = req.method || "GET";

  try {
    if (pathname === "/api/fs/tree" && method === "GET") {
      ensureProjectsDir();
      return sendJson(res, 200, { ok: true, entries: scanTree(PROJECTS_DIR) });
    }

    if (pathname === "/api/fs/file" && method === "GET") {
      const rel = urlObj.searchParams.get("path") || "";
      const { full, rel: cleanRel } = resolveProjectPath(rel, { requireVfxExt: true });
      let fd = -1;
      let raw;
      try {
        const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
        fd = fs.openSync(full, openFlags);
        const st = fs.fstatSync(fd);
        if (!st.isFile()) {
          return sendJson(res, 404, { ok: false, error: "File not found" });
        }
        raw = fs.readFileSync(fd, "utf8");
      } catch (err) {
        if (err?.code === "ELOOP") {
          return sendJson(res, 403, { ok: false, error: "Symbolic links are not permitted" });
        }
        if (err?.code === "ENOENT") {
          return sendJson(res, 404, { ok: false, error: "File not found" });
        }
        throw err;
      } finally {
        if (fd >= 0) {
          try { fs.closeSync(fd); } catch {}
        }
      }
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        return sendJson(res, 422, { ok: false, error: "Project file contains invalid JSON" });
      }
      return sendJson(res, 200, { ok: true, path: cleanRel, data });
    }

    if (pathname === "/api/fs/file" && method === "PUT") {
      const rel = urlObj.searchParams.get("path") || "";
      const { full, rel: cleanRel } = resolveProjectPath(rel, { requireVfxExt: true });
      const body = await readJsonBody(req, MAX_BODY_BYTES, { requireObject: true });
      const fileObj = body?.data && body.data.format ? body.data : body;
      const srvRegistry = await buildServerRegistry(fileObj);
      const check = validateVfxFile(fileObj, srvRegistry);
      if (!check.ok) {
        return sendJson(res, 400, { ok: false, error: "Validation failed", errors: check.errors });
      }
      fileObj.meta = {
        ...(fileObj.meta || {}),
        updatedAt: new Date().toISOString()
      };
      atomicWriteJson(full, fileObj);
      return sendJson(res, 200, { ok: true, path: cleanRel, updatedAt: fileObj.meta.updatedAt });
    }

    if (pathname === "/api/fs/mkdir" && method === "POST") {
      const body = await readJsonBody(req, MAX_BODY_BYTES, { requireObject: true });
      const { full, rel: cleanRel } = resolveProjectPath(body?.path || "");
      try {
        fs.mkdirSync(full, { recursive: true });
      } catch (err) {
        if (err?.code === "EEXIST" || err?.code === "ENOTDIR") {
          return sendJson(res, 409, { ok: false, error: "A file already exists at this path" });
        }
        throw err;
      }
      return sendJson(res, 200, { ok: true, path: cleanRel });
    }

    if (pathname === "/api/fs/move" && method === "POST") {
      const body = await readJsonBody(req, MAX_BODY_BYTES, { requireObject: true });
      const src = resolveProjectPath(body?.from || "");
      const dst = resolveProjectPath(body?.to || "");
      let srcStat;
      try {
        srcStat = fs.lstatSync(src.full);
      } catch {
        return sendJson(res, 404, { ok: false, error: "Source does not exist" });
      }
      if (srcStat.isSymbolicLink()) {
        return sendJson(res, 403, { ok: false, error: "Symbolic links are not permitted" });
      }
      if (fs.existsSync(dst.full) && !pathsEqual(src.full, dst.full)) {
        return sendJson(res, 409, { ok: false, error: "Destination already exists" });
      }
      const isFile = srcStat.isFile();
      if (isFile && !dst.rel.endsWith(".vfx.json")) {
        return sendJson(res, 400, { ok: false, error: "Target file must end with .vfx.json" });
      }
      if (!isFile && (pathsEqual(dst.full, src.full) || isSubPath(src.full, dst.full))) {
        return sendJson(res, 400, { ok: false, error: "Cannot move folder into itself" });
      }
      if (isFile && pathsEqual(src.full, dst.full)) {
        return sendJson(res, 200, { ok: true, from: src.rel, to: dst.rel });
      }
      fs.mkdirSync(path.dirname(dst.full), { recursive: true });
      fs.renameSync(src.full, dst.full);
      return sendJson(res, 200, { ok: true, from: src.rel, to: dst.rel });
    }

    if (pathname === "/api/fs/entry" && method === "DELETE") {
      const rel = urlObj.searchParams.get("path") || "";
      const { full, rel: cleanRel } = resolveProjectPath(rel);
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        return sendJson(res, 404, { ok: false, error: "Entry not found" });
      }
      if (st.isSymbolicLink()) {
        return sendJson(res, 403, { ok: false, error: "Symbolic links are not permitted" });
      }
      fs.rmSync(full, { recursive: true, force: true });
      return sendJson(res, 200, { ok: true, deleted: cleanRel });
    }

    if (pathname === "/api/templates" && method === "GET") {
      return sendJson(res, 200, { ok: true, ...queryTemplates(urlObj.searchParams) });
    }

    if (pathname === "/api/templates/item" && method === "GET") {
      const rawId = (urlObj.searchParams.get("id") || "").trim();
      if (!rawId) {
        return sendJson(res, 400, { ok: false, error: "Template id is required" });
      }
      const meta = getTemplateMeta(rawId);
      if (!meta || (meta.pipeline && !SUPPORTED_PIPELINES.includes(meta.pipeline))) {
        return sendJson(res, 404, { ok: false, error: "Template not found" });
      }
      const data = getTemplateById(meta.id);
      if (!data) {
        return sendJson(res, 404, { ok: false, error: "Template not found" });
      }
      return sendJson(res, 200, { ok: true, template: { ...meta, data } });
    }

    if (pathname === "/api/templates/stats" && method === "GET") {
      return sendJson(res, 200, { ok: true, ...getTemplateStats() });
    }

    if (pathname === "/api/assets/stats" && method === "GET") {
      const srvRegistry = await buildServerRegistry();
      return sendJson(res, 200, { ok: true, ...getAssetCatalogStats(srvRegistry) });
    }

    if (pathname === "/api/assets" && method === "GET") {
      const srvRegistry = await buildServerRegistry();
      return sendJson(res, 200, { ok: true, ...queryHttpAssets(srvRegistry, urlObj.searchParams) });
    }

    if (pathname === "/api/catalog" && method === "GET") {
      const catPath = path.join(PROJECTS_DIR, ".catalog.json");
      const data = { hidden: [], customPalettes: [] };
      const raw = readFileIfExists(catPath, "utf8");
      if (raw !== null) {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed?.hidden)) {
            data.hidden = [...new Set(parsed.hidden.filter(x => typeof x === "string"))];
          }
          if (Array.isArray(parsed?.customPalettes)) {
            data.customPalettes = parsed.customPalettes
              .filter(isValidCustomPalette)
              .map(p => ({ ...p, name: p.name.trim(), colors: p.colors.map(c => c.toLowerCase()) }));
          }
        } catch {}
      }
      return sendJson(res, 200, { ok: true, catalog: data });
    }

    if (pathname === "/api/catalog" && method === "PUT") {
      const body = await readJsonBody(req, MAX_BODY_BYTES, { requireObject: true });
      const catPath = path.join(PROJECTS_DIR, ".catalog.json");
      const next = withFileLock(`${catPath}.lock`, () => {
        let prev = { hidden: [], customPalettes: [] };
        const raw = readFileIfExists(catPath, "utf8");
        if (raw !== null) {
          try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed?.hidden)) prev.hidden = parsed.hidden;
            if (Array.isArray(parsed?.customPalettes)) prev.customPalettes = parsed.customPalettes;
          } catch {}
        }
        const hidden = Array.isArray(body?.hidden)
          ? [...new Set(body.hidden.filter(x => typeof x === "string"))]
          : prev.hidden;
        const customPalettes = Array.isArray(body?.customPalettes)
          ? body.customPalettes
            .filter(isValidCustomPalette)
            .map(p => ({ ...p, name: p.name.trim(), colors: p.colors.map(c => c.toLowerCase()) }))
          : prev.customPalettes;
        const merged = { hidden, customPalettes };
        atomicWriteJson(catPath, merged);
        return merged;
      });
      return sendJson(res, 200, { ok: true, catalog: next });
    }

    if (pathname === "/api/shapes" && method === "GET") {
      const shapesPath = path.join(PROJECTS_DIR, ".custom-shapes.json");
      let shapes = [];
      const raw = readFileIfExists(shapesPath, "utf8");
      if (raw !== null) {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed?.shapes)) shapes = parsed.shapes;
        } catch {}
      }
      return sendJson(res, 200, { ok: true, shapes });
    }

    if (pathname === "/api/shapes" && method === "POST") {
      const body = await readJsonBody(req, MAX_BODY_BYTES, { requireObject: true });
      const shape = body?.shape && typeof body.shape === "object" && !Array.isArray(body.shape) ? body.shape : body;
      if (!shape || typeof shape.name !== "string" || !shape.name.trim() || !Array.isArray(shape.curves)) {
        return sendJson(res, 400, { ok: false, error: "Invalid shape payload (requires name and curves array)" });
      }
      if (shape.curves.length > 200) {
        return sendJson(res, 400, { ok: false, error: "Too many curves in shape (max 200)" });
      }
      if (shape.id !== undefined && (typeof shape.id !== "string" || !ASSET_ID_RX.test(shape.id))) {
        return sendJson(res, 400, { ok: false, error: "Invalid shape id" });
      }
      const shapesPath = path.join(PROJECTS_DIR, ".custom-shapes.json");
      const id = shape.id || `shape_${Date.now().toString(36)}_${randomUUID().slice(0, 4)}`;
      const entry = {
        id,
        name: shape.name.trim().slice(0, 120),
        fps: Math.max(1, Math.min(120, Math.round(Number(shape.fps) || 24))),
        frameCount: Math.max(1, Math.min(240, Math.round(Number(shape.frameCount) || 24))),
        curves: shape.curves,
        updatedAt: new Date().toISOString()
      };
      const shapes = withFileLock(`${shapesPath}.lock`, () => {
        let current = [];
        const raw = readFileIfExists(shapesPath, "utf8");
        if (raw !== null) {
          try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed?.shapes)) current = parsed.shapes;
          } catch {}
        }
        const idx = current.findIndex(s => s.id === id);
        if (idx >= 0) current[idx] = entry;
        else current.unshift(entry);
        atomicWriteJson(shapesPath, { shapes: current });
        return current;
      });
      return sendJson(res, 200, { ok: true, shape: entry, shapes });
    }

    if (pathname === "/api/shapes" && method === "DELETE") {
      const id = urlObj.searchParams.get("id") || "";
      if (!id || !ASSET_ID_RX.test(id)) {
        return sendJson(res, 400, { ok: false, error: "Invalid shape id" });
      }
      const shapesPath = path.join(PROJECTS_DIR, ".custom-shapes.json");
      const shapes = withFileLock(`${shapesPath}.lock`, () => {
        let current = [];
        const raw = readFileIfExists(shapesPath, "utf8");
        if (raw !== null) {
          try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed?.shapes)) current = parsed.shapes;
          } catch {}
        }
        current = current.filter(s => s.id !== id);
        atomicWriteJson(shapesPath, { shapes: current });
        return current;
      });
      return sendJson(res, 200, { ok: true, shapes });
    }

    if (pathname === "/api/shapes/sketch-request" && method === "POST") {
      const body = await readJsonBody(req, MAX_BODY_BYTES, { requireObject: true });
      const rawName = typeof body?.name === "string" ? body.name.trim() : "";
      const name = rawName || "未命名形态";
      const curves = Array.isArray(body?.curves) ? body.curves : [];
      if (curves.length > 200) {
        return sendJson(res, 400, { ok: false, error: "Too many curves in sketch request (max 200)" });
      }
      const reqDir = path.join(PROJECTS_DIR, ".sketch-requests");
      fs.mkdirSync(reqDir, { recursive: true });
      const safe = trimChar(
        trimChar(name.replace(/[\x00-\x1f\\/:*?"<>|\s]+/g, "_"), 46),
        95
      ).slice(0, 64) || "sketch";
      const fname = `${safe}_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}.json`;
      const fullPath = path.resolve(reqDir, fname);
      if (!isSubPath(reqDir, fullPath)) {
        return sendJson(res, 400, { ok: false, error: "Invalid sketch request name" });
      }
      const payload = {
        format: "vfx-sketch-request/1",
        name,
        fps: Math.max(1, Math.min(120, Math.round(Number(body?.fps) || 24))),
        frameCount: Math.max(1, Math.min(240, Math.round(Number(body?.frameCount) || 24))),
        curves,
        createdAt: new Date().toISOString()
      };
      atomicWriteJson(fullPath, payload);
      return sendJson(res, 200, {
        ok: true,
        relPath: `vfx-studio/projects/.sketch-requests/${fname}`,
        payload
      });
    }

    if (pathname === "/api/ai/config" && method === "GET") {
      const cfg = readAiConfig();
      return sendJson(res, 200, {
        ok: true,
        config: {
          ...cfg,
          hasApiKey: Boolean(cfg.apiKey),
          apiKey: cfg.apiKey ? "••••••••" : "",
          hasAnthropicApiKey: Boolean(cfg.anthropicApiKey),
          anthropicApiKey: cfg.anthropicApiKey ? "••••••••" : ""
        }
      });
    }

    if (pathname === "/api/ai/config" && method === "PUT") {
      const body = await readJsonBody(req, MAX_BODY_BYTES, { requireObject: true });
      const patch = { ...body };
      if (patch.apiKey === "••••••••") delete patch.apiKey;
      if (patch.anthropicApiKey === "••••••••") delete patch.anthropicApiKey;
      const saved = saveAiConfig(patch);
      return sendJson(res, 200, {
        ok: true,
        config: {
          ...saved,
          hasApiKey: Boolean(saved.apiKey),
          apiKey: saved.apiKey ? "••••••••" : "",
          hasAnthropicApiKey: Boolean(saved.anthropicApiKey),
          anthropicApiKey: saved.anthropicApiKey ? "••••••••" : ""
        }
      });
    }

    if (pathname === "/api/ai/test" && method === "POST") {
      const body = await readJsonBody(req, MAX_BODY_BYTES, { requireObject: true });
      res.setTimeout?.(0);
      const reqAbort = new AbortController();
      if (res.destroyed || req.socket?.destroyed) reqAbort.abort();
      res.on("close", () => {
        if (!res.writableEnded) reqAbort.abort();
      });
      const result = await testAiConnection(body || {}, { signal: reqAbort.signal });
      if (!res.writableEnded && !res.destroyed) {
        const safeResult = result && typeof result === "object"
          ? (result.ok ? result : { ...result, error: sanitizeHttpErrorMessage(result.error, "连接测试失败") })
          : { ok: false, error: "连接测试失败" };
        return sendJson(res, 200, safeResult);
      }
      return;
    }

    if (pathname === "/api/generated/manifest" && method === "GET") {
      return sendJson(res, 200, { ok: true, ...readGeneratedManifest() });
    }

    if (pathname === "/api/generated/module" && method === "GET") {
      const kind = urlObj.searchParams.get("kind") || "";
      const id = urlObj.searchParams.get("id") || "";
      const src = getGeneratedModuleSource(kind, id);
      if (!src) return sendJson(res, 404, { ok: false, error: "Generated module not found" });
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
        ...SECURITY_HEADERS
      });
      res.end(src);
      return;
    }

    if (pathname === "/api/generated/entry" && method === "DELETE") {
      const kind = urlObj.searchParams.get("kind") || "";
      const id = urlObj.searchParams.get("id") || "";
      const manifest = deleteGeneratedAsset(kind, id);
      return sendJson(res, 200, { ok: true, ...manifest });
    }

    if (pathname === "/api/generated/revert" && method === "POST") {
      const body = await readJsonBody(req, MAX_BODY_BYTES, { requireObject: true });
      const kind = body?.kind || "";
      const id = body?.id || "";
      const result = revertGeneratedAsset(kind, id);
      return sendJson(res, 200, result);
    }

    if (pathname === "/api/export/mp4" && method === "POST") {
      const body = await readJsonBody(req, 32 * 1024 * 1024, { requireObject: true });
      const frames = Array.isArray(body?.frames) ? body.frames : [];
      if (!frames.length) return sendJson(res, 400, { ok: false, error: "缺少导出帧序列" });
      if (frames.length > MAX_MP4_FRAMES) {
        return sendJson(res, 400, { ok: false, error: `导出帧数超过上限 (最多 ${MAX_MP4_FRAMES} 帧)` });
      }
      res.setTimeout?.(0);
      const reqAbort = new AbortController();
      if (res.destroyed || req.socket?.destroyed) reqAbort.abort();
      res.on("close", () => {
        if (!res.writableEnded) reqAbort.abort();
      });
      const { buf: mp4Buf, alphaFallback } = await encodeFramesToMp4({
        frames,
        fps: body?.fps || 24,
        wavBase64: body?.wavBase64 || "",
        transparent: body?.transparent !== false,
        outSize: body?.outSize || 1024,
        signal: reqAbort.signal
      });
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": mp4Buf.length,
        "X-Vfx-Alpha-Fallback": alphaFallback ? "1" : "0",
        "Cache-Control": "no-store",
        ...SECURITY_HEADERS
      });
      res.end(mp4Buf);
      return;
    }

    if (pathname === "/api/inspect" && method === "POST") {
      const body = await readJsonBody(req, MAX_BODY_BYTES, { requireObject: true });
      const fileObj = loadApiVfxInput(body);
      const srvRegistry = await buildServerRegistry(fileObj);
      const check = validateVfxFile(fileObj, srvRegistry);
      if (!check.ok) {
        return sendJson(res, 400, { ok: false, error: "Validation failed", errors: check.errors });
      }
      const project = compileVfxFile(fileObj, srvRegistry);
      const rendered = renderClip(project, srvRegistry);
      const audio = body?.includeAudio === false ? null : bakeClipAudio(rendered, project, srvRegistry);
      const report = inspectVfxRender(rendered, {
        audio,
        project: { ...project, playback: fileObj.playback || null },
        registry: srvRegistry,
        perFrame: Boolean(body?.perFrame)
      });
      return sendJson(res, 200, { ok: true, report });
    }

    if (pathname === "/api/remix" && method === "POST") {
      const body = await readJsonBody(req, MAX_BODY_BYTES, { requireObject: true });
      const fileObj = loadApiVfxInput(body);
      const count = body?.count === undefined ? 6 : body.count;
      if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > MAX_REMIX_COUNT) {
        return sendJson(res, 400, { ok: false, error: `count must be an integer between 1 and ${MAX_REMIX_COUNT}` });
      }
      const seed = body?.seed === undefined ? 1337 : body.seed;
      if (typeof seed !== "number" || !Number.isInteger(seed)) {
        return sendJson(res, 400, { ok: false, error: "seed must be an integer" });
      }
      const hueShift = body?.hueShift === undefined ? 0 : body.hueShift;
      if (typeof hueShift !== "number" || !Number.isFinite(hueShift) || hueShift < -180 || hueShift > 180) {
        return sendJson(res, 400, { ok: false, error: "hueShift must be a finite number between -180 and 180" });
      }
      const checkStrList = (val, field) => {
        if (val === undefined || val === null) return null;
        if (!Array.isArray(val) || !val.every(x => typeof x === "string")) {
          throw Object.assign(new Error(`${field} must be an array of strings`), { status: 400 });
        }
        return val;
      };
      const palettes = checkStrList(body?.palettes, "palettes");
      const elements = checkStrList(body?.elements, "elements");
      const traits = checkStrList(body?.traits, "traits");
      const srvRegistry = await buildServerRegistry(fileObj);
      const check = validateVfxFile(fileObj, srvRegistry);
      if (!check.ok) {
        return sendJson(res, 400, { ok: false, error: "Validation failed", errors: check.errors });
      }
      const remixed = remixVfxFile(fileObj, srvRegistry, {
        count,
        seed,
        palettes,
        elements,
        traits,
        varySeed: body?.varySeed !== false,
        varyPalette: body?.varyPalette !== false,
        varyElement: Boolean(body?.varyElement || (elements && elements.length > 0)),
        varyTrait: Boolean(body?.varyTrait || (traits && traits.length > 0)),
        varySymmetry: Boolean(body?.varySymmetry),
        varyTiming: Boolean(body?.varyTiming),
        hueShift
      });
      return sendJson(res, 200, remixed);
    }

    if (pathname === "/api/export/mc3d" && method === "POST") {
      const body = await readJsonBody(req, MAX_BODY_BYTES, { requireObject: true });
      const fileObj = loadApiVfxInput(body);
      const { ns, outDir } = resolveMc3dExportTarget(body, fileObj);
      let exportVfxToMc3d;
      try {
        ({ exportVfxToMc3d } = await import("./sdk/mc3d/exporter.js"));
      } catch (modErr) {
        if (modErr?.code === "ERR_MODULE_NOT_FOUND" || modErr?.code === "ENOENT") {
          return sendJson(res, 501, { ok: false, error: "MC3D 导出模块未安装或不可用" });
        }
        throw modErr;
      }
      if (typeof exportVfxToMc3d !== "function") {
        return sendJson(res, 501, { ok: false, error: "MC3D 导出模块未安装或不可用" });
      }
      const srvRegistry = await buildServerRegistry(fileObj);
      const check = validateVfxFile(fileObj, srvRegistry);
      if (!check.ok) {
        return sendJson(res, 400, { ok: false, error: "Validation failed", errors: check.errors });
      }
      const res3d = exportVfxToMc3d([fileObj], srvRegistry, {
        outDir,
        allowedRoot: path.resolve(PROJECTS_DIR, "_mc3d_exports"),
        namespace: ns,
        includeManifests: true
      });
      const relOutDir = path.relative(DIR, outDir).replace(/\\/g, "/");
      return sendJson(res, 200, {
        ok: Boolean(res3d?.ok),
        outDir: res3d.outDir,
        relOutDir,
        namespace: res3d.namespace,
        pkgName: res3d.pkgName,
        effects: (res3d.effects || []).map(e => ({
          slug: e.slug,
          entityId: e.entityId,
          shaderKind: e.shaderKind,
          meshMode: e.meshMode,
          postName: e.postName,
          soundName: e.soundName
        })),
        validation: res3d.validation
      });
    }

    if (pathname === "/api/generate/handoff" && method === "POST") {
      const body = await readJsonBody(req, MAX_BODY_BYTES, { requireObject: true });
      const jobId = typeof body?.jobId === "string" ? body.jobId.trim() : "";
      if (!jobId || !JOB_ID_RX.test(jobId)) {
        return sendJson(res, 400, { ok: false, error: "Invalid jobId" });
      }
      const job = activeGenerateJobs.get(jobId);
      if (!job) {
        return sendJson(res, 404, { ok: false, error: "当前没有进行中的生成任务" });
      }
      try { job.handoffCtrl.abort(); } catch {}
      return sendJson(res, 200, { ok: true, jobId });
    }

    if (pathname === "/api/generate" && method === "POST") {
      const body = await readJsonBody(req, MAX_BODY_BYTES, { requireObject: true });
      const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
      const targetKind = typeof body?.targetKind === "string" && body.targetKind ? body.targetKind : "body";
      const mode = body?.mode === "deep" ? "deep" : "fast";
      const customAudio = Boolean(body?.customAudio);
      const editAsset = body?.editAsset && typeof body.editAsset === "object" && !Array.isArray(body.editAsset)
        ? body.editAsset
        : null;
      const sketchContext = body?.sketchContext && typeof body.sketchContext === "object" && !Array.isArray(body.sketchContext)
        ? body.sketchContext
        : null;
      const regenerateWithSketch = Boolean(body?.regenerateWithSketch);
      if (body?.resumeThinking !== undefined && typeof body.resumeThinking !== "string") {
        return sendJson(res, 400, { ok: false, error: "Invalid resumeThinking" });
      }
      if (body?.resumeCode !== undefined && typeof body.resumeCode !== "string") {
        return sendJson(res, 400, { ok: false, error: "Invalid resumeCode" });
      }
      const resumeThinking = typeof body?.resumeThinking === "string" ? body.resumeThinking : "";
      const resumeCode = typeof body?.resumeCode === "string" ? body.resumeCode : "";
      if (resumeThinking.length > MAX_RESUME_THINKING) {
        return sendJson(res, 400, { ok: false, error: "resumeThinking exceeds size limit" });
      }
      if (resumeCode.length > MAX_RESUME_CODE) {
        return sendJson(res, 400, { ok: false, error: "resumeCode exceeds size limit" });
      }
      if (!VALID_GENERATE_KINDS.has(targetKind)) {
        return sendJson(res, 400, { ok: false, error: `Unsupported targetKind: ${targetKind}` });
      }
      if (editAsset && (!GENERATED_MODULE_KINDS.has(editAsset.kind) || typeof editAsset.id !== "string" || !ASSET_ID_RX.test(editAsset.id))) {
        return sendJson(res, 400, { ok: false, error: "Invalid editAsset kind or id" });
      }
      if (!prompt && !sketchContext?.curves?.length) {
        return sendJson(res, 400, { ok: false, error: "请输入特效描述提示词或绘制曲线" });
      }
      if (activeGenerateJobs.size >= MAX_ACTIVE_GENERATE_JOBS) {
        return sendJson(res, 429, { ok: false, error: "并发生成任务过多，请稍后重试" });
      }
      const wantsNdjson = String(req.headers.accept || "").includes("application/x-ndjson");
      const writeNdjson = obj => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(`${JSON.stringify(obj)}\n`);
        }
      };

      res.setTimeout?.(0);
      res.writeHead(200, {
        "Content-Type": wantsNdjson ? "application/x-ndjson; charset=utf-8" : "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
        ...SECURITY_HEADERS
      });
      if (!wantsNdjson) res.write(" ");
      const jobId = `gen_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
      const reqAbort = new AbortController();
      const handoffCtrl = new AbortController();
      activeGenerateJobs.set(jobId, { handoffCtrl, abortCtrl: reqAbort, createdAt: Date.now() });
      if (res.destroyed || req.socket?.destroyed) reqAbort.abort();
      let cfgSnapshot = null;
      try { cfgSnapshot = readAiConfig(); } catch {}
      if (wantsNdjson) {
        let modelLabel = "";
        try { modelLabel = cfgSnapshot ? activeModelLabel(cfgSnapshot, mode) : ""; } catch {}
        writeNdjson({ type: "meta", jobId, mode, targetKind, model: modelLabel });
      }
      const hb = setInterval(() => {
        if (res.writableEnded || res.destroyed) return;
        if (wantsNdjson) writeNdjson({ type: "ping" });
        else res.write(" ");
      }, 10000);
      const stopStream = () => {
        clearInterval(hb);
        activeGenerateJobs.delete(jobId);
        if (!res.writableEnded) reqAbort.abort();
      };
      res.on("close", stopStream);
      res.on("error", stopStream);
      try {
        const result = await generateVfxAsset({
          targetKind,
          prompt: prompt || sketchContext?.name || "自定义曲线特效主体",
          mode,
          customAudio,
          editAsset,
          sketchContext,
          regenerateWithSketch,
          resumeThinking,
          resumeCode,
          signal: reqAbort.signal,
          handoffSignal: handoffCtrl.signal,
          onProgress: wantsNdjson ? ev => writeNdjson({ type: "progress", ...ev }) : null
        });
        if (!res.writableEnded && !res.destroyed) {
          let safeResult;
          if (result && typeof result === "object" && result.ok) {
            safeResult = {
              ok: true,
              isJson: Boolean(result.isJson),
              edited: Boolean(result.edited),
              ...(result.surgical !== undefined ? { surgical: Boolean(result.surgical) } : {}),
              ...(Array.isArray(result.locatedSections) ? { locatedSections: result.locatedSections } : {}),
              ...(result.appliedPatches !== undefined ? { appliedPatches: result.appliedPatches } : {}),
              ...(result.hasBackup !== undefined ? { hasBackup: Boolean(result.hasBackup) } : {}),
              ...(result.mode !== undefined ? { mode: result.mode } : {}),
              ...(result.targetKind !== undefined ? { targetKind: result.targetKind } : {}),
              ...(result.entry !== undefined ? { entry: result.entry } : {}),
              ...(result.meta !== undefined ? { meta: result.meta } : {}),
              ...(result.data !== undefined ? { data: result.data } : {}),
              ...(result.attempts !== undefined ? { attempts: result.attempts } : {}),
              ...(result.timing !== undefined ? { timing: result.timing } : {})
            };
          } else if (result && typeof result === "object") {
            safeResult = {
              ok: false,
              error: sanitizeHttpErrorMessage(result.error, "生成失败"),
              ...(result.cancelled ? { cancelled: true } : {}),
              ...(result.resumeDraft ? { resumeDraft: result.resumeDraft } : {})
            };
          } else {
            safeResult = { ok: false, error: "生成失败" };
          }
          if (wantsNdjson) {
            writeNdjson({ type: "result", data: safeResult });
            res.end();
          } else {
            res.end(JSON.stringify(safeResult));
          }
        }
      } catch (genErr) {
        const errCode = typeof genErr?.code === "string" ? genErr.code.replace(/[^\w.-]/g, "") : "ERR_GENERATE";
        console.error("[VFX Studio /api/generate error] code=%s", errCode);
        if (!res.writableEnded && !res.destroyed) {
          let secrets = [];
          try {
            const cfg = cfgSnapshot || readAiConfig();
            secrets = [cfg?.apiKey, cfg?.anthropicApiKey].filter(Boolean);
          } catch {}
          const rawMsg = typeof genErr?.message === "string" && genErr.message.trim()
            ? sanitizeErrorText(genErr.message, secrets)
            : "生成服务内部错误";
          const errObj = { ok: false, error: sanitizeHttpErrorMessage(rawMsg, "生成服务内部错误") };
          if (wantsNdjson) {
            writeNdjson({ type: "result", data: errObj });
            res.end();
          } else {
            res.end(JSON.stringify(errObj));
          }
        }
      } finally {
        clearInterval(hb);
        activeGenerateJobs.delete(jobId);
      }
      return;
    }

    return sendJson(res, 404, { ok: false, error: "API route not found" });
  } catch (err) {
    if (res.destroyed || res.writableEnded) return;
    const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
    const clientError = status < 500
      ? sanitizeHttpErrorMessage(err?.message, "Bad request")
      : "Internal server error";
    if (status >= 500) {
      console.error("[VFX Studio API error] status=%d", status);
    }
    if (res.headersSent) {
      res.end(JSON.stringify({ ok: false, error: clientError }));
      return;
    }
    return sendJson(
      res,
      status,
      { ok: false, error: clientError },
      { close: Boolean(err?.closeConnection) }
    );
  }
}

// @section create_studio_server | 创建绑定本地安全策略的静态与 API 工作室 HTTP 服务
export function createStudioServer() {
  ensureProjectsDir();
  const server = http.createServer((req, res) => {
    const localPort = req.socket?.localPort || PORT;
    let urlObj;
    let reqPath;
    try {
      urlObj = new URL(req.url || "/", `http://127.0.0.1:${localPort}`);
      reqPath = decodeURIComponent(urlObj.pathname);
    } catch {
      sendJson(res, 400, { ok: false, error: "Invalid URL" });
      return;
    }
    if (!isLocalHostHeader(req.headers.host, req.socket?.localPort)) {
      sendJson(res, 403, { ok: false, error: "Forbidden host" });
      return;
    }
    if (isCrossSiteRequest(req) || !isLocalOrigin(req.headers.origin, localPort)) {
      sendJson(res, 403, { ok: false, error: "Forbidden origin" });
      return;
    }
    if (reqPath.startsWith("/api/")) {
      handleApi(req, res, urlObj).catch(() => {
        if (!res.writableEnded && !res.destroyed) res.destroy();
      });
      return;
    }

    const method = req.method || "GET";
    if (method !== "GET" && method !== "HEAD") {
      sendPlain(res, 405, "Method Not Allowed", { Allow: "GET, HEAD" });
      return;
    }

    if (reqPath === "/favicon.ico") {
      res.writeHead(204, {
        "Cache-Control": "no-store",
        ...SECURITY_HEADERS
      });
      res.end();
      return;
    }

    if (reqPath === "/" || reqPath === "/app") {
      res.writeHead(302, {
        Location: `/app/${urlObj.search || ""}`,
        "Cache-Control": "no-store",
        ...SECURITY_HEADERS
      });
      res.end();
      return;
    }

    if (reqPath.includes("\0") || reqPath.includes("\\")) {
      sendPlain(res, 404, "Not found");
      return;
    }

    const staticRoot = reqPath.startsWith("/app/")
      ? APP_DIR
      : (reqPath.startsWith("/sdk/") ? SDK_DIR : null);
    if (!staticRoot) {
      sendPlain(res, 404, "Not found");
      return;
    }

    const prefix = staticRoot === APP_DIR ? "/app/" : "/sdk/";
    let rel = trimLeadingChar(reqPath.slice(prefix.length), 47);
    if (!rel || rel.endsWith("/")) rel += "index.html";
    const segments = rel.split("/");
    if (segments.some(segment => !segment || segment === "." || segment === ".." || segment.startsWith("."))) {
      sendPlain(res, 404, "Not found");
      return;
    }

    const lexical = path.resolve(staticRoot, ...segments);
    if (!isSubPath(staticRoot, lexical)) {
      sendPlain(res, 404, "Not found");
      return;
    }

    let realRoot;
    let realFile;
    try {
      realRoot = fs.realpathSync(staticRoot);
      realFile = fs.realpathSync(lexical);
    } catch {
      if (
        staticRoot === SDK_DIR
        && segments.length === 2
        && segments[0] === "templates"
        && segments[1].endsWith(".vfx.json")
        && hasTemplate(segments[1])
      ) {
        const tplObj = getTemplateById(segments[1]);
        if (tplObj) {
          const buf = Buffer.from(JSON.stringify(tplObj), "utf8");
          res.writeHead(200, {
            "Content-Type": MIME[".json"],
            "Content-Length": buf.length,
            "Cache-Control": "no-store",
            "Content-Security-Policy": STATIC_CSP,
            ...SECURITY_HEADERS
          });
          if (method === "HEAD") {
            res.end();
          } else {
            res.end(buf);
          }
          return;
        }
      }
      sendPlain(res, 404, "Not found");
      return;
    }
    if (!isSubPath(realRoot, realFile)) {
      sendPlain(res, 404, "Not found");
      return;
    }
    let fd = -1;
    let stat = null;
    try {
      fd = fs.openSync(realFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      stat = fs.fstatSync(fd);
    } catch {
      if (fd >= 0) {
        try { fs.closeSync(fd); } catch {}
      }
      sendPlain(res, 404, "Not found");
      return;
    }
    if (!stat.isFile()) {
      try { fs.closeSync(fd); } catch {}
      sendPlain(res, 404, "Not found");
      return;
    }

    res.writeHead(200, {
      "Content-Type": MIME[path.extname(realFile).toLowerCase()] || "application/octet-stream",
      "Content-Length": stat.size,
      "Cache-Control": "no-store",
      "Content-Security-Policy": STATIC_CSP,
      ...SECURITY_HEADERS
    });
    if (method === "HEAD") {
      try { fs.closeSync(fd); } catch {}
      res.end();
      return;
    }
    const stream = fs.createReadStream("", { fd, autoClose: true });
    res.on("close", () => {
      if (!stream.destroyed) stream.destroy();
    });
    stream.on("error", () => {
      if (!res.headersSent) res.writeHead(500, SECURITY_HEADERS);
      if (!res.writableEnded) res.end();
    });
    stream.pipe(res);
  });
  server.requestTimeout = 60000;
  server.headersTimeout = 30000;
  server.keepAliveTimeout = 65000;
  return server;
}

// @section build_port_candidates | 生成有界端口顺延候选列表（ephemeral 0 不顺延）
export function buildPortCandidates(preferredPort = PORT) {
  if (preferredPort === 0 || preferredPort === "0") return [0];
  const num = Number(preferredPort);
  const p = Number.isInteger(num) && num > 0 && num <= 65535 ? num : 4180;
  const raw = [p, p + 1, p + 2, 14180, 14181, 14182, 18080, 18081, 24180, 0];
  const seen = new Set();
  const out = [];
  for (const cand of raw) {
    if (cand !== 0 && (cand < 1024 || cand > 65535)) continue;
    if (seen.has(cand)) continue;
    seen.add(cand);
    out.push(cand);
  }
  return out;
}

// @section listen_with_fallback | 仅限回环地址的 EACCES/EADDRINUSE 自动端口顺延绑定
export function listenWithFallback(server, preferredPort = PORT, host = "127.0.0.1") {
  const cleanHost = String(host || "").trim().toLowerCase();
  if (!isLocalHostname(cleanHost)) {
    return Promise.reject(Object.assign(new Error(`Refusing to bind non-loopback host: ${host}`), { code: "ERR_NON_LOOPBACK" }));
  }
  const isEphemeral = preferredPort === 0 || preferredPort === "0";
  const candidates = buildPortCandidates(preferredPort);
  return new Promise((resolve, reject) => {
    let idx = 0;
    let firstErr = null;

    const tryNext = () => {
      const port = candidates[idx];
      const onError = err => {
        server.off("listening", onListening);
        if (!firstErr) firstErr = { port, code: err?.code || "ERR", message: typeof err?.message === "string" ? err.message : "Listen failed" };
        const retryable = !isEphemeral && (err?.code === "EACCES" || err?.code === "EADDRINUSE");
        if (retryable && idx + 1 < candidates.length) {
          idx += 1;
          tryNext();
          return;
        }
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        const addr = server.address();
        const actualPort = typeof addr === "object" && addr ? addr.port : port;
        resolve({ port: actualPort, preferredPort: isEphemeral ? 0 : candidates[0], fallbackFrom: firstErr });
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    };

    tryNext();
  });
}

// @section is_main_module | 兼容符号链接与大小写路径判断是否为直接入口执行
function isMainEntry() {
  if (!process.argv[1]) return false;
  const resolveReal = p => {
    try { return fs.realpathSync(p); } catch { return path.resolve(p); }
  };
  return pathsEqual(resolveReal(process.argv[1]), resolveReal(fileURLToPath(import.meta.url)));
}

if (isMainEntry()) {
  const server = createStudioServer();
  listenWithFallback(server, PORT, "127.0.0.1").then(({ port: actualPort, preferredPort, fallbackFrom }) => {
    if (fallbackFrom && actualPort !== preferredPort) {
      const reason = fallbackFrom.code === "EACCES"
        ? "被系统保留 (EACCES，常见于 Windows WSL2/Hyper-V/Docker 排除端口段)"
        : `已被占用 (${fallbackFrom.code})`;
      console.warn(`[VFX Studio] 端口 ${preferredPort} ${reason}，已自动切换至可用端口 ${actualPort}`);
    }
    console.log(`VFX Studio running at http://127.0.0.1:${actualPort}/app/`);
  }).catch(err => {
    console.error(`[VFX Studio] 启动失败 (${err?.code || "ERR"}): ${err?.message || err}`);
    console.error("可尝试手动指定高位端口，例如 PowerShell: $env:PORT=14180; npm start");
    process.exit(1);
  });
}
