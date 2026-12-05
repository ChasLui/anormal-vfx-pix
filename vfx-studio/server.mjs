/**
 * VFX Studio Server:
 * - Static serving for /app and /sdk
 * - Freeform disk-backed Project Filesystem API locked to vfx-studio/projects/
 * - Built-in pixel templates API, node catalog preferences, & reserved POST /api/generate (501)
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { validateVfxFile } from "./sdk/core/vfx-file.js";
import { findFfmpegExecutable } from "./sdk/cli/doctor.mjs";
import { withFileLock } from "./sdk/node/catalog-lock.mjs";
import {
  readAiConfig,
  saveAiConfig,
  testAiConnection,
  readGeneratedManifest,
  deleteGeneratedAsset,
  revertGeneratedAsset,
  getGeneratedModuleSource,
  generateVfxAsset
} from "./ai/generator.mjs";

const IS_WIN = process.platform === "win32";
const DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECTS_DIR = path.join(DIR, "projects");
const APP_DIR = path.join(DIR, "app");
const SDK_DIR = path.join(DIR, "sdk");
const TEMPLATES_DIR = path.join(DIR, "sdk", "templates");
const PORT = Number(process.env.PORT) || 4180;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function pathsEqual(a, b) {
  return IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isSubPath(parent, child) {
  const rel = path.relative(parent, child);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isLocalHostname(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1";
}

function isLocalHostHeader(host) {
  if (!host) return true;
  return isLocalHostname(host.replace(/:\d+$/, "").toLowerCase());
}

function isLocalOrigin(origin, port) {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return (parsed.protocol === "http:" || parsed.protocol === "https:")
      && isLocalHostname(parsed.hostname.toLowerCase())
      && (parsed.port || (parsed.protocol === "http:" ? "80" : "443")) === String(port);
  } catch {
    return false;
  }
}

function hasSymlinkAncestor(fullPath) {
  let current = fullPath;
  while (current !== PROJECTS_DIR) {
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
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
  ".wav": "audio/wav"
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY"
};
const STATIC_CSP = [
  "default-src 'self'",
  "script-src 'self'",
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

function ensureProjectsDir() {
  fs.mkdirSync(PROJECTS_DIR, { recursive: true });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks = [];
    req.on("data", chunk => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        reject(Object.assign(new Error("Payload too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", err => reject(err));
  });
}

function resolveFfmpegBin() {
  return findFfmpegExecutable() || "ffmpeg";
}

function encodeFramesToMp4({ frames, fps = 24, wavBase64 = "", transparent = true, outSize = 1024 }) {
  return new Promise((resolve, reject) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-mp4-"));
    try {
      for (let i = 0; i < frames.length; i++) {
        const raw = String(frames[i] || "").replace(/^data:image\/png;base64,/, "");
        const fname = path.join(tmpDir, `f_${String(i).padStart(4, "0")}.png`);
        fs.writeFileSync(fname, Buffer.from(raw, "base64"));
      }
      const hasAudio = Boolean(wavBase64);
      const wavPath = path.join(tmpDir, "audio.wav");
      if (hasAudio) {
        const rawWav = String(wavBase64).replace(/^data:audio\/wav;base64,/, "");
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

      execFile(resolveFfmpegBin(), args, { timeout: 45000, windowsHide: true }, (err, _stdout, stderr) => {
        try {
          if (err) {
            reject(new Error(`ffmpeg 编码失败: ${stderr?.trim() || err.message}`));
            return;
          }
          const buf = fs.readFileSync(outPath);
          resolve({ buf, alphaFallback: transparent && !useAlphaHevc });
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      });
    } catch (err) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      reject(err);
    }
  });
}

/**
 * Safely resolve a relative path inside PROJECTS_DIR.
 * Rejects absolute paths, path traversal (`..`), dotfiles, and null bytes.
 */
function resolveProjectPath(relInput, { requireVfxExt = false } = {}) {
  if (typeof relInput !== "string" || !relInput.trim()) {
    throw Object.assign(new Error("Path is required"), { status: 400 });
  }
  if (relInput.includes("\0") || path.isAbsolute(relInput) || relInput.startsWith("/") || relInput.startsWith("\\")) {
    throw Object.assign(new Error("Forbidden path"), { status: 403 });
  }
  const normalized = relInput.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const segments = normalized.split("/").filter(Boolean);
  if (!segments.length || segments.some(s => s === "." || s === ".." || s.startsWith("."))) {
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

function scanTree(dirPath, relPrefix = "") {
  if (!fs.existsSync(dirPath)) return [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const folders = [];
  const files = [];
  for (const ent of entries) {
    if (ent.name.startsWith(".")) continue;
    const childFull = path.join(dirPath, ent.name);
    const childRel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      folders.push({
        type: "folder",
        name: ent.name,
        path: childRel,
        children: scanTree(childFull, childRel)
      });
    } else if (ent.isFile() && ent.name.endsWith(".vfx.json")) {
      let meta = { name: ent.name.replace(/\.vfx\.json$/, ""), elements: [], subtype: "" };
      try {
        const parsed = JSON.parse(fs.readFileSync(childFull, "utf8"));
        meta = {
          id: parsed.id || "",
          name: parsed.name || meta.name,
          subtype: parsed.subtype || "",
          elements: Array.isArray(parsed.elements) ? parsed.elements : []
        };
      } catch {}
      const st = fs.statSync(childFull);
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

function listTemplates() {
  if (!fs.existsSync(TEMPLATES_DIR)) return [];
  const out = [];
  for (const fname of fs.readdirSync(TEMPLATES_DIR)) {
    if (!fname.endsWith(".vfx.json")) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(TEMPLATES_DIR, fname), "utf8"));
      if (data.pipeline && data.pipeline !== "pixel") continue;
      out.push({
        id: fname.replace(/\.vfx\.json$/, ""),
        fileName: fname,
        name: data.name,
        subtype: data.subtype || "",
        elements: data.elements || [],
        data
      });
    } catch {}
  }
  out.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  return out;
}

function atomicWriteJson(fullPath, obj) {
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  const tmp = `${fullPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
  try {
    fs.renameSync(tmp, fullPath);
  } catch (err) {
    if (IS_WIN && (err?.code === "EPERM" || err?.code === "EACCES" || err?.code === "EEXIST")) {
      fs.copyFileSync(tmp, fullPath);
      try { fs.unlinkSync(tmp); } catch {}
    } else {
      throw err;
    }
  }
}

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
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
        return sendJson(res, 404, { ok: false, error: "File not found" });
      }
      const data = JSON.parse(fs.readFileSync(full, "utf8"));
      return sendJson(res, 200, { ok: true, path: cleanRel, data });
    }

    if (pathname === "/api/fs/file" && method === "PUT") {
      const rel = urlObj.searchParams.get("path") || "";
      const { full, rel: cleanRel } = resolveProjectPath(rel, { requireVfxExt: true });
      const body = await readJsonBody(req);
      const fileObj = body?.data && body.data.format ? body.data : body;
      const check = validateVfxFile(fileObj);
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
      const body = await readJsonBody(req);
      const { full, rel: cleanRel } = resolveProjectPath(body?.path || "");
      fs.mkdirSync(full, { recursive: true });
      return sendJson(res, 200, { ok: true, path: cleanRel });
    }

    if (pathname === "/api/fs/move" && method === "POST") {
      const body = await readJsonBody(req);
      const src = resolveProjectPath(body?.from || "");
      const dst = resolveProjectPath(body?.to || "");
      if (!fs.existsSync(src.full)) {
        return sendJson(res, 404, { ok: false, error: "Source does not exist" });
      }
      if (fs.existsSync(dst.full) && !pathsEqual(src.full, dst.full)) {
        return sendJson(res, 409, { ok: false, error: "Destination already exists" });
      }
      const isFile = fs.statSync(src.full).isFile();
      if (isFile && !dst.rel.endsWith(".vfx.json")) {
        return sendJson(res, 400, { ok: false, error: "Target file must end with .vfx.json" });
      }
      if (!isFile && (pathsEqual(dst.full, src.full) || isSubPath(src.full, dst.full))) {
        return sendJson(res, 400, { ok: false, error: "Cannot move folder into itself" });
      }
      fs.mkdirSync(path.dirname(dst.full), { recursive: true });
      fs.renameSync(src.full, dst.full);
      return sendJson(res, 200, { ok: true, from: src.rel, to: dst.rel });
    }

    if (pathname === "/api/fs/entry" && method === "DELETE") {
      const rel = urlObj.searchParams.get("path") || "";
      const { full, rel: cleanRel } = resolveProjectPath(rel);
      if (!fs.existsSync(full)) {
        return sendJson(res, 404, { ok: false, error: "Entry not found" });
      }
      fs.rmSync(full, { recursive: true, force: true });
      return sendJson(res, 200, { ok: true, deleted: cleanRel });
    }

    if (pathname === "/api/templates" && method === "GET") {
      return sendJson(res, 200, { ok: true, templates: listTemplates() });
    }

    if (pathname === "/api/catalog" && method === "GET") {
      const catPath = path.join(PROJECTS_DIR, ".catalog.json");
      let data = { hidden: [], customPalettes: [] };
      if (fs.existsSync(catPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(catPath, "utf8"));
          if (Array.isArray(parsed?.hidden)) data.hidden = parsed.hidden;
          if (Array.isArray(parsed?.customPalettes)) data.customPalettes = parsed.customPalettes;
        } catch {}
      }
      return sendJson(res, 200, { ok: true, catalog: data });
    }

    if (pathname === "/api/catalog" && method === "PUT") {
      const body = await readJsonBody(req);
      const catPath = path.join(PROJECTS_DIR, ".catalog.json");
      const next = withFileLock(`${catPath}.lock`, () => {
        let prev = { hidden: [], customPalettes: [] };
        if (fs.existsSync(catPath)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(catPath, "utf8"));
            if (Array.isArray(parsed?.hidden)) prev.hidden = parsed.hidden;
            if (Array.isArray(parsed?.customPalettes)) prev.customPalettes = parsed.customPalettes;
          } catch {}
        }
        const hidden = Array.isArray(body?.hidden)
          ? [...new Set(body.hidden.filter(x => typeof x === "string"))]
          : prev.hidden;
        const customPalettes = Array.isArray(body?.customPalettes)
          ? body.customPalettes
            .filter(p => p && /^[a-z0-9_-]+$/i.test(p.id || "") && typeof p.name === "string" && p.name.trim() && Array.isArray(p.colors) && p.colors.length === 7 && p.colors.every(c => typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c)))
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
      if (fs.existsSync(shapesPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(shapesPath, "utf8"));
          if (Array.isArray(parsed?.shapes)) shapes = parsed.shapes;
        } catch {}
      }
      return sendJson(res, 200, { ok: true, shapes });
    }

    if (pathname === "/api/shapes" && method === "POST") {
      const body = await readJsonBody(req);
      const shape = body?.shape || body;
      if (!shape || typeof shape.name !== "string" || !shape.name.trim() || !Array.isArray(shape.curves)) {
        return sendJson(res, 400, { ok: false, error: "Invalid shape payload (requires name and curves array)" });
      }
      const shapesPath = path.join(PROJECTS_DIR, ".custom-shapes.json");
      let shapes = [];
      if (fs.existsSync(shapesPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(shapesPath, "utf8"));
          if (Array.isArray(parsed?.shapes)) shapes = parsed.shapes;
        } catch {}
      }
      const id = shape.id && typeof shape.id === "string" ? shape.id : `shape_${Date.now().toString(36)}`;
      const entry = {
        id,
        name: shape.name.trim(),
        fps: shape.fps || 24,
        frameCount: shape.frameCount || 24,
        curves: shape.curves,
        updatedAt: new Date().toISOString()
      };
      const idx = shapes.findIndex(s => s.id === id);
      if (idx >= 0) shapes[idx] = entry;
      else shapes.unshift(entry);
      atomicWriteJson(shapesPath, { shapes });
      return sendJson(res, 200, { ok: true, shape: entry, shapes });
    }

    if (pathname === "/api/shapes" && method === "DELETE") {
      const id = urlObj.searchParams.get("id") || "";
      const shapesPath = path.join(PROJECTS_DIR, ".custom-shapes.json");
      let shapes = [];
      if (fs.existsSync(shapesPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(shapesPath, "utf8"));
          if (Array.isArray(parsed?.shapes)) shapes = parsed.shapes;
        } catch {}
      }
      shapes = shapes.filter(s => s.id !== id);
      atomicWriteJson(shapesPath, { shapes });
      return sendJson(res, 200, { ok: true, shapes });
    }

    if (pathname === "/api/shapes/sketch-request" && method === "POST") {
      const body = await readJsonBody(req);
      const name = (body?.name || "未命名形态").trim();
      const curves = Array.isArray(body?.curves) ? body.curves : [];
      const reqDir = path.join(PROJECTS_DIR, ".sketch-requests");
      fs.mkdirSync(reqDir, { recursive: true });
      const safe = name.replace(/[\\/:*?"<>|\s]+/g, "_");
      const fname = `${safe}_${Date.now().toString(36)}.json`;
      const fullPath = path.join(reqDir, fname);
      const payload = {
        format: "vfx-sketch-request/1",
        name,
        fps: body?.fps || 24,
        frameCount: body?.frameCount || 24,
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
      const body = await readJsonBody(req);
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
      const body = await readJsonBody(req);
      res.setTimeout?.(0);
      const result = await testAiConnection(body || {});
      return sendJson(res, 200, result);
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
        "Cache-Control": "no-store"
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
      const body = await readJsonBody(req);
      const kind = body?.kind || "";
      const id = body?.id || "";
      const result = revertGeneratedAsset(kind, id);
      return sendJson(res, 200, result);
    }

    if (pathname === "/api/export/mp4" && method === "POST") {
      const body = await readJsonBody(req, 32 * 1024 * 1024);
      const frames = Array.isArray(body?.frames) ? body.frames : [];
      if (!frames.length) return sendJson(res, 400, { ok: false, error: "缺少导出帧序列" });
      res.setTimeout?.(0);
      const { buf: mp4Buf, alphaFallback } = await encodeFramesToMp4({
        frames,
        fps: body?.fps || 24,
        wavBase64: body?.wavBase64 || "",
        transparent: body?.transparent !== false,
        outSize: body?.outSize || 1024
      });
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": mp4Buf.length,
        "X-Vfx-Alpha-Fallback": alphaFallback ? "1" : "0",
        "Cache-Control": "no-store"
      });
      res.end(mp4Buf);
      return;
    }

    if (pathname === "/api/generate" && method === "POST") {
      const body = await readJsonBody(req);
      const prompt = (body?.prompt || "").trim();
      const targetKind = body?.targetKind || "body";
      const mode = body?.mode === "deep" ? "deep" : "fast";
      const customAudio = Boolean(body?.customAudio);
      const editAsset = body?.editAsset || null;
      const sketchContext = body?.sketchContext || null;
      const regenerateWithSketch = Boolean(body?.regenerateWithSketch);
      if (!prompt && !sketchContext?.curves?.length) {
        return sendJson(res, 400, { ok: false, error: "请输入特效描述提示词或绘制曲线" });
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
        "X-Accel-Buffering": "no"
      });
      if (!wantsNdjson) res.write(" ");
      const reqAbort = new AbortController();
      const hb = setInterval(() => {
        if (res.writableEnded || res.destroyed) return;
        if (wantsNdjson) writeNdjson({ type: "ping" });
        else res.write(" ");
      }, 10000);
      res.on("close", () => {
        clearInterval(hb);
        if (!res.writableEnded) reqAbort.abort();
      });
      try {
        const result = await generateVfxAsset({
          targetKind,
          prompt: prompt || sketchContext?.name || "自定义曲线特效主体",
          mode,
          customAudio,
          editAsset,
          sketchContext,
          regenerateWithSketch,
          signal: reqAbort.signal,
          onProgress: wantsNdjson ? ev => writeNdjson({ type: "progress", ...ev }) : null
        });
        if (!res.writableEnded && !res.destroyed) {
          if (wantsNdjson) {
            writeNdjson({ type: "result", data: result });
            res.end();
          } else {
            res.end(JSON.stringify(result));
          }
        }
      } catch (genErr) {
        if (!res.writableEnded && !res.destroyed) {
          const errObj = { ok: false, error: genErr?.message || "生成服务内部错误" };
          if (wantsNdjson) {
            writeNdjson({ type: "result", data: errObj });
            res.end();
          } else {
            res.end(JSON.stringify(errObj));
          }
        }
      } finally {
        clearInterval(hb);
      }
      return;
    }

    return sendJson(res, 404, { ok: false, error: "API route not found" });
  } catch (err) {
    if (res.headersSent) {
      if (!res.writableEnded && !res.destroyed) {
        res.end(JSON.stringify({ ok: false, error: err.message || "Internal server error" }));
      }
      return;
    }
    return sendJson(res, err.status || 500, { ok: false, error: err.message || "Internal server error" });
  }
}

export function createStudioServer() {
  ensureProjectsDir();
  const server = http.createServer((req, res) => {
    let urlObj;
    let reqPath;
    try {
      urlObj = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
      reqPath = decodeURIComponent(urlObj.pathname);
    } catch {
      sendJson(res, 400, { ok: false, error: "Invalid URL" });
      return;
    }
    if (!isLocalHostHeader(req.headers.host)) {
      sendJson(res, 403, { ok: false, error: "Forbidden host" });
      return;
    }
    if (!isLocalOrigin(req.headers.origin, req.socket.localPort)) {
      sendJson(res, 403, { ok: false, error: "Forbidden origin" });
      return;
    }
    if (reqPath.startsWith("/api/")) {
      handleApi(req, res, urlObj).catch(() => {
        if (!res.writableEnded) res.destroy();
      });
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
      res.writeHead(302, { Location: "/app/" });
      res.end();
      return;
    }

    const staticRoot = reqPath.startsWith("/app/")
      ? APP_DIR
      : (reqPath.startsWith("/sdk/") ? SDK_DIR : null);
    if (!staticRoot) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const prefix = staticRoot === APP_DIR ? "/app/" : "/sdk/";
    let rel = reqPath.slice(prefix.length).replace(/^\/+/, "");
    if (!rel || rel.endsWith("/")) rel += "index.html";
    const segments = rel.split("/");
    if (segments.some(segment => !segment || segment === "." || segment === ".." || segment.startsWith("."))) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const lexical = path.resolve(staticRoot, ...segments);
    if (!isSubPath(staticRoot, lexical)) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    let realRoot;
    let realFile;
    try {
      realRoot = fs.realpathSync(staticRoot);
      realFile = fs.realpathSync(lexical);
    } catch {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    let isFile = false;
    try { isFile = fs.statSync(realFile).isFile(); } catch {}
    if (!isSubPath(realRoot, realFile) || !isFile) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    res.writeHead(200, {
      "Content-Type": MIME[path.extname(realFile).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-store",
      "Content-Security-Policy": STATIC_CSP,
      ...SECURITY_HEADERS
    });
    const stream = fs.createReadStream(realFile);
    stream.on("error", () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    stream.pipe(res);
  });
  server.requestTimeout = 60000;
  server.headersTimeout = 30000;
  server.keepAliveTimeout = 65000;
  return server;
}

const isMain = Boolean(process.argv[1]) && pathsEqual(path.resolve(process.argv[1]), fileURLToPath(import.meta.url));
if (isMain) {
  createStudioServer().listen(PORT, "127.0.0.1", () => {
    console.log(`VFX Studio running at http://127.0.0.1:${PORT}/app/`);
  });
}
