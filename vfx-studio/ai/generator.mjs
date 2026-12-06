/**
 * Dual-Channel Text-to-VFX Generator (OpenAI-compatible HTTP API + Local CLI fallback).
 * - Dynamically loads matching Sub-Skill SKILL.md + strict code/JSON skeleton template
 * - Runs static security scanner + isolated 5-frame render verification (permissioned child, Worker fallback)
 * - Auto-retries up to 2 times with error feedback on compilation/sandbox failures
 * - Persists verified assets to vfx-studio/projects/.generated/ for 0-reload ESM hot-loading
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { Worker } from "node:worker_threads";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { indexModuleSections, formatOutline, extractFocusedContext, parseAndApplyPatches } from "./code-indexer.mjs";
import { withFileLock } from "../sdk/node/catalog-lock.mjs";
import { createRegistry } from "../sdk/assets/registry.js";
import { MATERIALS } from "../sdk/audio/clip-audio.js";

const IS_WIN = process.platform === "win32";
const AI_DIR = path.dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = path.resolve(AI_DIR, "..");
const PROJECTS_DIR = path.join(STUDIO_DIR, "projects");
const GENERATED_DIR = path.join(PROJECTS_DIR, ".generated");
const HISTORY_DIR = path.join(GENERATED_DIR, ".history");
const MANIFEST_PATH = path.join(GENERATED_DIR, "manifest.json");
const CONFIG_PATH = path.join(PROJECTS_DIR, ".ai-config.json");
const SDK_CORE_DIR = path.join(STUDIO_DIR, "sdk", "core");
const SUBSKILLS_DIR = path.resolve(STUDIO_DIR, "../.agents/skills/craft-pixel-vfx-composable/subskills");
const MATERIAL_IDS = Object.keys(MATERIALS);
const ELEMENT_KIT_IDS = [...new Set(createRegistry().listCurated("element").map(e => e.audioKit || e.id))];
const PROJECTILE_SHAPES = new Set(["orb", "arrow", "bolt", "shard"]);
const PROJECTILE_PATHS = new Set(["linear", "arc", "wave", "curve"]);
const PROJECTILE_EASINGS = new Set(["linear", "accel", "easeOut", "easeInOut"]);
const EMITTER_PATTERNS = new Set(["shield", "orbit", "rise", "frost", "heal"]);

const ALLOWED_IMPORTS = new Set(["math.js", "bezier.js", "timeline.js", "ribbon.js", "index-surface.js"]);
const ALLOWED_IMPORT_SPEC_RX = /^(?:\/sdk\/core\/|\.\.\/\.\.\/sdk\/core\/|\.\.\/\.\.\/core\/)(math|bezier|timeline|ribbon|index-surface)\.js$/;
const ALLOWED_CLI_TOOLS = new Set(["claude", "codex", "gemini"]);
const GENERATED_MODULE_KINDS = new Set(["body", "texture", "trait", "element"]);
const ASSET_ID_RX = /^[a-z0-9_-]{1,64}$/i;
const CLI_MODEL_RX = /^[a-zA-Z0-9._:/@-]{1,128}$/;
const SANDBOX_CHILD = path.join(AI_DIR, "sandbox-child.mjs");
const SANDBOX_WORKER = path.join(AI_DIR, "sandbox-worker.mjs");
const SANDBOX_PERMISSION_FLAG = process.allowedNodeEnvironmentFlags?.has("--permission")
  ? "--permission"
  : (process.allowedNodeEnvironmentFlags?.has("--experimental-permission") ? "--experimental-permission" : "");

export const MAX_RESUME_THINKING = 64 * 1024;
export const MAX_RESUME_CODE = 128 * 1024;

const MAX_STREAM_BUF_CHARS = 256 * 1024;
const MAX_STREAM_CONTENT_CHARS = 512 * 1024;
const MAX_THINKING_BUFFER_CHARS = MAX_RESUME_THINKING;
const MAX_RESUME_CODE_CHARS = MAX_RESUME_CODE;
const MAX_GENERATED_ASSET_BYTES = 512 * 1024;
const MAX_GENERATED_CACHE_ENTRIES = 256;
const REQUIRED_ASSET_METHOD = { body: "draw", texture: "sample", trait: "apply", element: "decorate" };
const _generatedAssetCache = new Map();
const MAX_CLI_STDOUT_CHARS = 2 * 1024 * 1024;
const MAX_CLI_STDERR_CHARS = 16 * 1024;
const CODEX_PROVIDER_ID_RX = /^[a-z0-9_-]{1,64}$/i;

const FORBIDDEN_PATTERNS = [
  [/\beval\b(?!\s*:)/, "eval is forbidden"],
  [/\bnew\s+Function\b/, "new Function is forbidden"],
  [/\bFunction\b(?!\s*:)/, "Function is forbidden"],
  [/\b(?:AsyncFunction|GeneratorFunction|AsyncGeneratorFunction)\b/, "dynamic function constructors are forbidden"],
  [/\bfetch\b(?!\s*:)/, "fetch is forbidden"],
  [/\bXMLHttpRequest\b/, "XMLHttpRequest is forbidden"],
  [/\bWebSocket\b|\bEventSource\b/, "network streaming APIs are forbidden"],
  [/\bimport\s*\(/, "dynamic import() inside generated asset is forbidden"],
  [/\b(window|document|globalThis|process|require|Deno|Bun)\b/, "host/DOM globals are forbidden"],
  [/\bglobal\b|\bBuffer\b/, "global/Buffer access is forbidden"],
  [/\bconstructor\b|\b__proto__\b|\bprototype\b|\bsetPrototypeOf\b|\bgetPrototypeOf\b|\b__lookupGetter__\b|\b__defineGetter__\b/, "prototype/constructor access is forbidden"],
  [/\bReflect\b|\bProxy\b/, "reflection is forbidden"],
  [/\bWebAssembly\b/, "WebAssembly is forbidden"],
  [/\bworker_threads\b|\bparentPort\b/, "worker APIs are forbidden"],
  [/\bimport\.meta\b/, "import.meta is forbidden"],
  [/\b(?:child_process|node:fs|node:os|node:path|node:http|node:https|node:net|node:dns|node:vm|node:module|node:inspector|node:cluster|node:dgram|node:tls)\b/, "Node built-in modules are forbidden"],
  [/\bMath\.random\b/, "Math.random() is forbidden; use deterministic mulberry32 or hash2"]
];

function replaceFileSync(tmp, dest) {
  try {
    fs.renameSync(tmp, dest);
  } catch (err) {
    if (IS_WIN && (err?.code === "EPERM" || err?.code === "EACCES" || err?.code === "EEXIST")) {
      try {
        fs.copyFileSync(tmp, dest);
      } finally {
        try { fs.unlinkSync(tmp); } catch {}
      }
    } else {
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
  }
}

function atomicWriteFileSync(dest, content, { mode = null } = {}) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp.${process.pid}.${randomUUID()}`;
  try {
    const opts = mode != null && !IS_WIN ? { encoding: "utf8", mode } : "utf8";
    fs.writeFileSync(tmp, content, opts);
    if (mode != null && !IS_WIN) {
      try { fs.chmodSync(tmp, mode); } catch {}
    }
    replaceFileSync(tmp, dest);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function validateAssetKey(kind, id) {
  if (!GENERATED_MODULE_KINDS.has(kind) || typeof id !== "string" || !ASSET_ID_RX.test(id)) {
    throw Object.assign(new Error("Invalid asset kind or id"), { status: 400 });
  }
}

function validateCliTool(cliTool) {
  const clean = String(cliTool || "").trim();
  if (!ALLOWED_CLI_TOOLS.has(clean)) {
    const err = Object.assign(new Error(`Unsupported CLI tool "${clean}"; allowed: ${[...ALLOWED_CLI_TOOLS].join(", ")}`), {
      status: 400,
      nonRetryable: true
    });
    throw err;
  }
  return clean;
}

function validateCliModel(cliModel) {
  const clean = String(cliModel ?? "").trim();
  if (!clean || clean === "default") return clean;
  if (clean.startsWith("-") || !CLI_MODEL_RX.test(clean)) {
    const err = Object.assign(new Error("Invalid CLI model name"), {
      status: 400,
      nonRetryable: true
    });
    throw err;
  }
  return clean;
}

function sanitizeUrlForDisplay(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.username || u.password) {
      u.username = "";
      u.password = "";
    }
    if (u.search) u.search = "";
    return u.toString();
  } catch {
    const masked = String(rawUrl || "").replace(/\/\/[^/\s@]+@/g, "//***@");
    const qIdx = masked.indexOf("?");
    return qIdx >= 0 ? masked.slice(0, qIdx) : masked;
  }
}

// @section strip_trailing_slashes | 以线性复杂度移除 URL 末尾连续斜杠
function stripTrailingSlashes(str) {
  let end = str.length;
  while (end > 0 && str.charCodeAt(end - 1) === 47) end--;
  return end === str.length ? str : str.slice(0, end);
}

// @section extract_error_message | 安全提取异常简短消息避免序列化堆栈对象
function extractErrorMessage(err, fallback = "操作失败") {
  if (typeof err?.message === "string" && err.message.trim()) return err.message.trim();
  if (typeof err === "string" && err.trim()) return err.trim();
  return fallback;
}

// @section strip_stack_frames | 剥离报错文本中的堆栈跟踪行避免泄露内部路径
function stripStackFrames(text) {
  const lines = String(text || "").split(/\r?\n/);
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    if (i > 0 && /^\s+at\s+/.test(lines[i])) break;
    kept.push(lines[i]);
  }
  return kept.join("\n").trim();
}

// @section read_regular_file_if_exists | 原子打开并校验常规文件后读取内容（禁止跟随符号链接）
function readRegularFileIfExists(filePath) {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd = -1;
  try {
    fd = fs.openSync(filePath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    return fs.readFileSync(fd, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ELOOP" || err?.code === "EISDIR") return null;
    throw err;
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function assertValidHttpUrl(rawUrl, label = "API URL") {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    const err = Object.assign(new Error(`Invalid ${label}`), { status: 400, nonRetryable: true });
    throw err;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    const err = Object.assign(new Error(`${label} must use http:// or https://`), { status: 400, nonRetryable: true });
    throw err;
  }
  return parsed.toString();
}

export function sanitizeErrorText(text, secrets = []) {
  let out = stripStackFrames(text);
  for (const s of secrets) {
    if (typeof s === "string" && s.length >= 6) {
      out = out.split(s).join("[REDACTED]");
    }
  }
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]");
  out = out.replace(/\bsk-(?:ant-)?[A-Za-z0-9_-]{10,}/g, "[REDACTED]");
  out = out.replace(/(https?:\/\/)[^/\s@:]+:[^/\s@]+@/gi, "$1***@");
  return out;
}

export function findLocalCliPath(cmd) {
  if (!ALLOWED_CLI_TOOLS.has(cmd)) return "";
  const locator = IS_WIN ? "where" : "which";
  try {
    const raw = execFileSync(locator, [cmd], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true
    });
    const candidates = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (!candidates.length) return "";
    if (!IS_WIN) return candidates[0];
    for (const ext of [".exe", ".cmd", ".bat", ".com"]) {
      const hit = candidates.find(p => p.toLowerCase().endsWith(ext));
      if (hit) return hit;
    }
    return candidates[0];
  } catch {
    return "";
  }
}

export function detectLocalClis() {
  const found = [];
  for (const cmd of ["claude", "codex", "gemini"]) {
    const p = findLocalCliPath(cmd);
    if (p) found.push({ id: cmd, path: p });
  }
  return found;
}

// @section parse_codex_http_provider | 校验 Codex 自定义 HTTP/SSE provider ID
export function parseCodexHttpProvider(value) {
  const id = String(value ?? "").trim();
  if (id && !CODEX_PROVIDER_ID_RX.test(id)) {
    const err = new Error("Codex provider ID 只能包含英文字母、数字、下划线和连字符");
    err.status = 400;
    err.nonRetryable = true;
    throw err;
  }
  return id;
}

export function readAiConfig() {
  const clis = detectLocalClis();
  let saved = {};
  try {
    const raw = readRegularFileIfExists(CONFIG_PATH);
    if (raw !== null) saved = JSON.parse(raw);
  } catch {}
  const defaultProvider = saved.provider
    || (saved.apiKey ? "openai" : (saved.anthropicApiKey ? "anthropic" : (clis[0] ? "cli" : "openai")));
  const safeCliTool = ALLOWED_CLI_TOOLS.has(saved.cliTool) ? saved.cliTool : (clis[0]?.id || "claude");
  const rawCliModel = typeof saved.cliModel === "string" ? saved.cliModel.trim() : "";
  const safeCliModel = (!rawCliModel || rawCliModel === "default" || (!rawCliModel.startsWith("-") && CLI_MODEL_RX.test(rawCliModel)))
    ? (rawCliModel || "sonnet")
    : "sonnet";
  let safeCodexHttpProvider = "";
  try {
    safeCodexHttpProvider = parseCodexHttpProvider(saved.codexHttpProvider);
  } catch {
    safeCodexHttpProvider = "";
  }
  return {
    provider: ["cli", "openai", "anthropic"].includes(defaultProvider) ? defaultProvider : "openai",
    baseUrl: saved.baseUrl || "https://api.openai.com/v1",
    apiKey: saved.apiKey || "",
    model: saved.model || "gpt-4o-mini",
    anthropicBaseUrl: saved.anthropicBaseUrl || "https://api.anthropic.com",
    anthropicApiKey: saved.anthropicApiKey || "",
    anthropicModel: saved.anthropicModel || "claude-sonnet-4-20250514",
    anthropicVersion: saved.anthropicVersion || "2023-06-01",
    cliTool: safeCliTool,
    cliModel: safeCliModel,
    codexHttpProvider: safeCodexHttpProvider,
    detectedClis: clis
  };
}

export function saveAiConfig(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw Object.assign(new Error("Invalid AI config payload"), { status: 400 });
  }
  fs.mkdirSync(PROJECTS_DIR, { recursive: true });
  return withFileLock(`${CONFIG_PATH}.lock`, () => {
    const prev = readAiConfig();
    const nextProvider = ["cli", "openai", "anthropic"].includes(patch.provider) ? patch.provider : prev.provider;
    const baseUrl = String(patch.baseUrl ?? prev.baseUrl).trim();
    const anthropicBaseUrl = String(patch.anthropicBaseUrl ?? prev.anthropicBaseUrl).trim();
    if (baseUrl) assertValidHttpUrl(baseUrl, "OpenAI baseUrl");
    if (anthropicBaseUrl) assertValidHttpUrl(anthropicBaseUrl, "Anthropic baseUrl");
    const cliTool = patch.cliTool !== undefined ? validateCliTool(patch.cliTool) : prev.cliTool;
    const cliModel = patch.cliModel !== undefined ? (validateCliModel(patch.cliModel) || "sonnet") : (prev.cliModel || "sonnet");
    let codexHttpProvider = prev.codexHttpProvider;
    if (nextProvider === "cli" && cliTool === "codex") {
      codexHttpProvider = parseCodexHttpProvider(patch.codexHttpProvider ?? prev.codexHttpProvider);
    } else if (patch.codexHttpProvider !== undefined) {
      try {
        codexHttpProvider = parseCodexHttpProvider(patch.codexHttpProvider);
      } catch {
        // Do not block saving Claude / OpenAI / Anthropic configs because of a stale hidden Codex field
        codexHttpProvider = prev.codexHttpProvider;
      }
    }
    const next = {
      provider: nextProvider,
      baseUrl: baseUrl || "https://api.openai.com/v1",
      apiKey: patch.apiKey !== undefined ? String(patch.apiKey).trim() : prev.apiKey,
      model: String(patch.model ?? prev.model).trim(),
      anthropicBaseUrl: anthropicBaseUrl || "https://api.anthropic.com",
      anthropicApiKey: patch.anthropicApiKey !== undefined ? String(patch.anthropicApiKey).trim() : prev.anthropicApiKey,
      anthropicModel: String(patch.anthropicModel ?? prev.anthropicModel).trim(),
      anthropicVersion: String(patch.anthropicVersion ?? prev.anthropicVersion).trim() || "2023-06-01",
      cliTool,
      cliModel,
      codexHttpProvider
    };
    atomicWriteFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), { mode: 0o600 });
    return readAiConfig();
  });
}

function backupPathFor(kind, id) {
  return path.join(HISTORY_DIR, kind, `${id}.prev.js`);
}

export function hasBackupSnapshot(kind, id) {
  if (!GENERATED_MODULE_KINDS.has(kind) || typeof id !== "string" || !ASSET_ID_RX.test(id)) return false;
  return fs.existsSync(backupPathFor(kind, id));
}

function saveBackupSnapshot(kind, id, source) {
  validateAssetKey(kind, id);
  atomicWriteFileSync(backupPathFor(kind, id), source);
}

export function revertGeneratedAsset(kind, id) {
  validateAssetKey(kind, id);
  return withFileLock(`${MANIFEST_PATH}.lock`, () => {
    const bak = backupPathFor(kind, id);
    const prevSrc = readRegularFileIfExists(bak);
    if (prevSrc === null) {
      throw Object.assign(new Error("没有可撤销的历史版本快照"), { status: 404 });
    }
    const curPath = path.join(GENERATED_DIR, kind, `${id}.js`);
    const curSrc = readRegularFileIfExists(curPath) || "";
    atomicWriteFileSync(curPath, prevSrc);
    if (curSrc) atomicWriteFileSync(bak, curSrc);
    else fs.rmSync(bak, { force: true });

    const manifest = readGeneratedManifest();
    const existing = manifest.assets.find(a => a.kind === kind && a.id === id);
    const entry = {
      ...(existing || { kind, id, name: id, description: "" }),
      url: `/api/generated/module?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}&v=${Date.now()}`,
      hasBackup: hasBackupSnapshot(kind, id),
      revertedAt: new Date().toISOString()
    };
    manifest.assets = [entry, ...manifest.assets.filter(a => !(a.kind === kind && a.id === id))];
    writeGeneratedManifest(manifest);
    return { ok: true, entry };
  });
}

export function readGeneratedManifest() {
  try {
    const raw = readRegularFileIfExists(MANIFEST_PATH);
    if (raw === null) return { assets: [] };
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed?.assets) ? parsed.assets : [];
    return {
      assets: list.map(a => ({ ...a, hasBackup: hasBackupSnapshot(a.kind, a.id) }))
    };
  } catch {
    return { assets: [] };
  }
}

export function writeGeneratedManifest(manifest) {
  atomicWriteFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2));
}


export function deleteGeneratedAsset(kind, id) {
  validateAssetKey(kind, id);
  return withFileLock(`${MANIFEST_PATH}.lock`, () => {
    const manifest = readGeneratedManifest();
    manifest.assets = manifest.assets.filter(a => !(a.kind === kind && a.id === id));
    writeGeneratedManifest(manifest);
    const fp = path.join(GENERATED_DIR, kind, `${id}.js`);
    fs.rmSync(fp, { force: true });
    _generatedAssetCache.delete(`${kind}:${id}`);
    const bak = backupPathFor(kind, id);
    fs.rmSync(bak, { force: true });
    return manifest;
  });
}

export function getGeneratedModuleSource(kind, id) {
  if (!GENERATED_MODULE_KINDS.has(kind) || typeof id !== "string" || !ASSET_ID_RX.test(id)) return null;
  const fp = path.join(GENERATED_DIR, kind, `${id}.js`);
  try {
    return readRegularFileIfExists(fp);
  } catch {
    return null;
  }
}

// @section rewrite_generated_imports | 将受控核心模块导入改写为 Node 文件绝对 URL
function rewriteGeneratedImportsForNode(src) {
  const baseUrl = pathToFileURL(SDK_CORE_DIR + path.sep).href;
  return src.replace(
    /(from\s+["'])(?:\/sdk\/core\/|\.\.\/\.\.\/sdk\/core\/|\.\.\/\.\.\/core\/)([a-zA-Z0-9_-]+\.js)(["'])/g,
    (full, pre, file, post) => (ALLOWED_IMPORTS.has(file) ? `${pre}${baseUrl}${file}${post}` : full)
  );
}

// @section load_generated_assets | 安全校验并动态加载已安装的生成资产插件
export async function loadGeneratedAssets({ warn = false } = {}) {
  const { assets } = readGeneratedManifest();
  if (!assets.length) return [];
  let realGeneratedDir;
  try {
    realGeneratedDir = fs.realpathSync(GENERATED_DIR);
  } catch {
    return [];
  }
  const loaded = [];
  const seenKeys = new Set();
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  for (const entry of assets) {
    if (!entry || typeof entry !== "object") continue;
    const { kind, id } = entry;
    if (!GENERATED_MODULE_KINDS.has(kind) || typeof id !== "string" || !ASSET_ID_RX.test(id)) continue;
    const cacheKey = `${kind}:${id}`;
    if (seenKeys.has(cacheKey)) continue;
    seenKeys.add(cacheKey);
    const candidate = path.join(GENERATED_DIR, kind, `${id}.js`);
    let fd = -1;
    try {
      const realFp = fs.realpathSync(candidate);
      const rel = path.relative(realGeneratedDir, realFp);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      fd = fs.openSync(candidate, openFlags);
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > MAX_GENERATED_ASSET_BYTES) continue;
      const src = fs.readFileSync(fd, "utf8");
      const safety = staticSafetyCheck(src);
      if (!safety.ok) {
        if (warn) console.warn(`[generated] skipped unsafe asset ${cacheKey}: ${safety.issues.join("; ")}`);
        continue;
      }
      const rewritten = rewriteGeneratedImportsForNode(src);
      const hash = createHash("sha256").update(rewritten).digest("hex");
      const cached = _generatedAssetCache.get(cacheKey);
      if (cached && cached.hash === hash) {
        loaded.push(cached.asset);
        continue;
      }
      const dataUrl = `data:text/javascript;base64,${Buffer.from(rewritten, "utf8").toString("base64")}`;
      const mod = await import(dataUrl);
      const asset = mod?.default;
      const reqMethod = REQUIRED_ASSET_METHOD[kind];
      if (!asset || typeof asset !== "object" || asset.id !== id || typeof asset[reqMethod] !== "function") {
        if (warn) console.warn(`[generated] skipped invalid asset ${cacheKey}: contract mismatch`);
        continue;
      }
      const prepared = {
        ...asset,
        name: (typeof asset.name === "string" && asset.name.trim()) ? asset.name : (entry.name || id),
        type: kind,
        aiGenerated: true
      };
      if (_generatedAssetCache.size >= MAX_GENERATED_CACHE_ENTRIES) {
        const oldestKey = _generatedAssetCache.keys().next().value;
        if (oldestKey !== undefined) _generatedAssetCache.delete(oldestKey);
      }
      _generatedAssetCache.set(cacheKey, { hash, asset: prepared });
      loaded.push(prepared);
    } catch (err) {
      if (warn) console.warn(`[generated] failed to load ${cacheKey}: ${extractErrorMessage(err, "load failed")}`);
    } finally {
      if (fd >= 0) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }
  return loaded;
}

export function persistGeneratedAsset({ kind, id, code, name, description = "", prompt = "", mode = "manual", sketchData = null }) {
  validateAssetKey(kind, id);
  return withFileLock(`${MANIFEST_PATH}.lock`, () => {
    const kindDir = path.join(GENERATED_DIR, kind);
    fs.mkdirSync(kindDir, { recursive: true });
    const target = path.join(kindDir, `${id}.js`);
    const previousSource = readRegularFileIfExists(target) || "";
    if (previousSource && previousSource !== code) saveBackupSnapshot(kind, id, previousSource);
    atomicWriteFileSync(target, code);
    const manifest = readGeneratedManifest();
    const prevEntry = manifest.assets.find(a => a.kind === kind && a.id === id);
    const entry = {
      kind,
      id,
      name: name || prevEntry?.name || id,
      description: description || prevEntry?.description || "",
      prompt: prompt || prevEntry?.prompt || "",
      mode,
      hasBackup: hasBackupSnapshot(kind, id),
      ...(sketchData ? { sketchData } : {}),
      url: `/api/generated/module?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}&v=${Date.now()}`,
      createdAt: new Date().toISOString()
    };
    manifest.assets = [entry, ...manifest.assets.filter(a => !(a.kind === kind && a.id === id))];
    writeGeneratedManifest(manifest);
    return entry;
  });
}

function decodeUnicodeEscapesForScan(src) {
  return src.replace(/\\u(?:\{([0-9a-fA-F]{1,6})\}|([0-9a-fA-F]{4}))/g, (full, braced, four) => {
    const cp = parseInt(braced || four, 16);
    if (!Number.isFinite(cp) || cp > 0x10ffff) return full;
    try { return String.fromCodePoint(cp); } catch { return full; }
  });
}

function collectStaticModuleSpecifiers(src) {
  const specs = [];
  const patterns = [
    /\bimport\s*["']([^"']+)["']/g,
    /\b(?:import|export)\b[^;\n]*?\bfrom\s*["']([^"']+)["']/g,
    /\b(?:import|export)\s*\{[\s\S]*?\}\s*from\s*["']([^"']+)["']/g
  ];
  for (const rx of patterns) {
    let m;
    while ((m = rx.exec(src)) !== null) {
      specs.push(m[1]);
    }
  }
  return specs;
}

export function staticSafetyCheck(code) {
  const issues = [];
  const seenIssues = new Set();
  const addIssue = msg => {
    if (!seenIssues.has(msg)) {
      seenIssues.add(msg);
      issues.push(msg);
    }
  };
  if (typeof code !== "string" || code.length < 40) {
    return { ok: false, issues: ["Generated code is empty or too short"] };
  }
  if (code.length > 32000) {
    return { ok: false, issues: ["Generated code exceeds 32KB safety limit"] };
  }
  const decoded = decodeUnicodeEscapesForScan(code);
  const decommented = decoded
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\r\n]*/g, " ");
  for (const [rx, msg] of FORBIDDEN_PATTERNS) {
    if (rx.test(code) || rx.test(decommented)) addIssue(msg);
  }
  // Validate every static import/re-export specifier (reject traversal, side-effect imports, unknown modules)
  const specs = new Set([
    ...collectStaticModuleSpecifiers(code),
    ...collectStaticModuleSpecifiers(decommented)
  ]);
  for (const spec of specs) {
    const match = spec.match(ALLOWED_IMPORT_SPEC_RX);
    if (!match || !ALLOWED_IMPORTS.has(`${match[1]}.js`)) {
      addIssue(`Disallowed import "${spec}". Only /sdk/core/{math,bezier,timeline,ribbon,index-surface}.js are permitted.`);
    }
  }
  if (!/\bexport\s+default\b/.test(code) && !/\bexport\s+default\b/.test(decommented)) {
    addIssue("Code must contain `export default { ... }`");
  }
  return { ok: issues.length === 0, issues };
}

function makeCancelledError() {
  const err = new Error("已取消生成");
  err.code = "CANCELLED";
  err.nonRetryable = true;
  return err;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw makeCancelledError();
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.reject(makeCancelledError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(makeCancelledError());
    };
    const t = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function linkAbortController(parentSignal, timeoutMs) {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort();
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    controller,
    cleanup() {
      clearTimeout(timer);
      parentSignal?.removeEventListener?.("abort", onParentAbort);
    }
  };
}

export function runSandboxTest(code, kind, timeoutMs = 2500, customAudio = false, signal = null) {
  if (signal?.aborted) return Promise.resolve({ ok: false, cancelled: true, error: "已取消生成" });
  if (SANDBOX_PERMISSION_FLAG) return runSandboxChild(code, kind, timeoutMs, customAudio, signal);
  return runSandboxWorker(code, kind, timeoutMs, customAudio, signal);
}

// @section run_sandbox_worker | 降级使用隔离工作线程执行候选插件沙箱验证
function runSandboxWorker(code, kind, timeoutMs, customAudio, signal) {
  return new Promise(resolve => {
    const worker = new Worker(SANDBOX_WORKER, {
      workerData: {
        code,
        kind,
        sdkCoreDir: SDK_CORE_DIR,
        customAudio,
        validAudioMaterials: MATERIAL_IDS,
        validElementKits: ELEMENT_KIT_IDS
      },
      resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 },
      execArgv: [],
      stdout: true,
      stderr: true
    });
    worker.stdout?.resume();
    worker.stderr?.resume();
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      worker.terminate().catch(() => {});
      resolve(result);
    };
    const onAbort = () => finish({ ok: false, cancelled: true, error: "已取消生成" });
    signal?.addEventListener?.("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      finish({ ok: false, error: `Sandbox execution timed out after ${timeoutMs}ms (possible infinite loop)` });
    }, timeoutMs);
    worker.on("message", msg => finish(msg));
    worker.on("error", err => finish({ ok: false, error: extractErrorMessage(err, "Sandbox worker error") }));
    worker.on("exit", exitCode => {
      if (!settled) finish({ ok: false, error: `Sandbox worker exited with code ${exitCode}` });
    });
  });
}

function killProcessHard(child) {
  if (!child || child.exitCode !== null) return;
  if (IS_WIN) {
    if (child.pid) {
      try { spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch {}
    }
    try { child.kill(); } catch {}
  } else {
    try { child.kill("SIGKILL"); } catch {}
  }
}

// @section run_sandbox_child | 启动权限受限的独立子进程执行插件沙箱渲染验证
function runSandboxChild(code, kind, timeoutMs, customAudio, signal) {
  return new Promise(resolve => {
    const nonce = randomUUID();
    const child = spawn(process.execPath, [
      SANDBOX_PERMISSION_FLAG,
      "--no-warnings",
      "--max-old-space-size=512",
      `--allow-fs-read=${SANDBOX_CHILD}`,
      `--allow-fs-read=${SANDBOX_WORKER}`,
      `--allow-fs-read=${SDK_CORE_DIR}`,
      SANDBOX_CHILD
    ], {
      stdio: ["pipe", "pipe", "pipe"],
      env: IS_WIN ? { SystemRoot: process.env.SystemRoot || "", TEMP: process.env.TEMP || "" } : {},
      windowsHide: true
    });
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (result, { forceKill = false } = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      if (forceKill) killProcessHard(child);
      else if (child.exitCode === null) {
        try { child.kill(); } catch {}
      }
      resolve(result);
    };
    const onAbort = () => finish({ ok: false, cancelled: true, error: "已取消生成" }, { forceKill: true });
    signal?.addEventListener?.("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      finish({ ok: false, error: `Sandbox execution timed out after ${timeoutMs}ms (possible infinite loop)` }, { forceKill: true });
    }, timeoutMs);
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      if (settled) return;
      stdout += chunk;
      if (stdout.length > 1000000) {
        finish({ ok: false, error: "Sandbox output exceeded 1MB" }, { forceKill: true });
      }
    });
    child.stderr.on("data", chunk => {
      if (settled) return;
      stderr = (stderr + chunk.slice(-4000)).slice(-4000);
    });
    child.on("error", err => finish({ ok: false, error: extractErrorMessage(err, "Sandbox child error") }, { forceKill: true }));
    child.on("close", exitCode => {
      if (settled) return;
      const lines = stdout.trim().split(/\r?\n/);
      const line = lines.pop();
      if (line) {
        try {
          const parsed = JSON.parse(line);
          if (!parsed || typeof parsed !== "object" || parsed.nonce !== nonce) {
            finish({ ok: false, error: "Sandbox result authentication failed" });
          } else {
            const { nonce: _nonce, ...result } = parsed;
            finish(result);
          }
          return;
        } catch {}
      }
      finish({ ok: false, error: stderr.trim() || `Sandbox child exited with code ${exitCode}` });
    });
    child.stdin.end(JSON.stringify({
      code,
      kind,
      sdkCoreDir: SDK_CORE_DIR,
      customAudio,
      validAudioMaterials: MATERIAL_IDS,
      validElementKits: ELEMENT_KIT_IDS,
      nonce
    }));
  });
}

function readSubskill(name) {
  const p = path.join(SUBSKILLS_DIR, name, "SKILL.md");
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

export function normalizeImportsToSdkWeb(code) {
  return code.replace(
    /(from\s+["'])(?:\.\.\/\.\.\/sdk\/core\/|\.\.\/\.\.\/core\/|\/sdk\/core\/)([a-zA-Z0-9_-]+\.js)(["'])/g,
    "$1/sdk/core/$2$3"
  );
}

function extractCodeBlock(text) {
  const s = String(text || "").trim();
  const blocks = [...s.matchAll(/```(?:js|javascript|mjs|json)?\s*\r?\n([\s\S]*?)```/gi)];
  if (blocks.length) {
    // Pick the longest fenced block (avoids matching tiny inline snippets)
    blocks.sort((a, b) => b[1].length - a[1].length);
    return blocks[0][1].trim();
  }
  // Handle unclosed opening fence (e.g., model hit length or omitted closing ```)
  const openOnly = s.match(/^```(?:js|javascript|mjs|json)?\s*\r?\n([\s\S]*)$/i);
  return (openOnly ? openOnly[1] : s).trim();
}

function formatSketchBlueprint(sketchContext) {
  if (!sketchContext || !Array.isArray(sketchContext.curves) || !sketchContext.curves.length) return "";
  const fps = sketchContext.fps || 24;
  const frameCount = sketchContext.frameCount || 24;
  const dur = Number((frameCount / Math.max(1, fps)).toFixed(3));
  const lines = [
    `MULTI-CURVE & REGION CHOREOGRAPHY BLUEPRINT (MUST FOLLOW STRICTLY):`,
    `- Subject Name: ${sketchContext.name || "自定义特效主体"}`,
    `- Timeline: ${frameCount} frames @ ${fps} fps -> set \`durationSec: ${dur}\` in export default`,
    ...(sketchContext.globalPrompt ? [`- Overall Direction / Style: ${sketchContext.globalPrompt}`] : []),
    `- Elements (128x128 stage coordinates, origin top-left):`
  ];
  for (const c of sketchContext.curves) {
    if (c.mode === "ellipse" || c.kind === "region") {
      const shapeTag = c.isCircle ? "circle region/contour" : "ellipse region/contour";
      lines.push(
        `  * Region #${c.index} [${shapeTag}, center=(${c.cx}, ${c.cy}), rx=${c.rx}, ry=${c.ry}, rotation=${c.rotationDeg ?? 0}deg, active t=${c.tStart}s..${c.tEnd}s (frames ${c.frameStart}-${c.frameEnd}), peak=${c.tPeak}s (frame ${c.peakFrame})]:`,
        `    intent: "${c.note || "在此椭圆/圆形区域内的主体范围或轮廓效果"}"`
      );
    } else {
      const ptsStr = JSON.stringify(c.points || []);
      const dirStr = Array.isArray(c.dir) ? `(${c.dir[0]}, ${c.dir[1]}), angle=${c.angleDeg ?? 0}deg` : "";
      lines.push(
        `  * Trajectory #${c.index} [${c.mode === "bezier" ? "cubic-bezier 4pts" : "smooth-spline"}, active t=${c.tStart}s..${c.tEnd}s (frames ${c.frameStart}-${c.frameEnd}), peak=${c.tPeak}s (frame ${c.peakFrame}), len=${c.lengthPx ?? 0}px, dir=${dirStr}]:`,
        `    points: ${ptsStr}`,
        `    intent: "${c.note || "沿此轨迹的主体视觉流"}"`
      );
    }
  }
  lines.push(
    `IMPLEMENTATION RULES FOR BLUEPRINT:`,
    `1. For Trajectories: import \`ArcCurve\` from "/sdk/core/bezier.js" for 4-point cubic-bezier curves (e.g. \`const c1 = new ArcCurve(pts); const p = c1.at(s); // {x, y, tx, ty}\`) or write a small smooth polyline sampler for smooth-spline curves.`,
    `2. For Regions (ellipse/circle contours): place the magic circle, shockwave ring, barrier dome, explosion zone, or ground impact EXACTLY at \`(cx, cy)\` with radii \`(rx, ry)\` and rotation \`rot = rotationDeg * Math.PI / 180\`. When rotation is 0 you can use \`surf.ring(cx, cy, rx, ry, ...)\` directly; when rotated, transform local points \`(rx*cos(a), ry*sin(a))\` by \`(cos(rot), sin(rot))\`.`,
    `3. Strictly obey each element's time window [tStart, tEnd] and peak time tPeak, and render the exact visual concept described in its \`intent\`.`,
    `4. Label each element's rendering block with \`// @section draw:elem1 | #1 ...\` so future surgical edits can target individual curves/regions cleanly.`,
    `5. Keep white-box lv 1..6 shading, volumetric surf.poly()/surf.quadRibbon()/surf.ring()/surf.glint(), and call surf.addDarkRim(2) at the very end of draw().`
  );
  return lines.join("\n");
}

// @section rec709_lum | 计算十六进制色值的 Rec.709 相对亮度
function rec709Lum(hex) {
  const h = hex.replace("#", "");
  return 0.2126 * parseInt(h.slice(0, 2), 16) + 0.7152 * parseInt(h.slice(2, 4), 16) + 0.0722 * parseInt(h.slice(4, 6), 16);
}

// @section validate_generated_json_payload | 校验生成的色板与投射物发射器配置结构及数值边界
function validateGeneratedJsonPayload(resolvedKind, obj, uniqueId) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error("Expected a JSON object");
  }
  if (resolvedKind === "palette") {
    if (typeof obj.name !== "string" || !obj.name.trim()) {
      throw new Error("palette name must be a non-empty string");
    }
    if (!Array.isArray(obj.colors) || obj.colors.length !== 7 || !obj.colors.every(c => typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c))) {
      throw new Error("colors must be an array of exactly 7 #rrggbb hex strings");
    }
    const lums = obj.colors.map(rec709Lum);
    for (let i = 1; i < lums.length; i++) {
      if (lums[i] < lums[i - 1] - 2) {
        throw new Error(`palette colors must be Rec.709 luminance-monotonic (index ${i}: ${lums[i].toFixed(1)} < ${lums[i - 1].toFixed(1)})`);
      }
    }
    obj.name = obj.name.trim();
    obj.colors = obj.colors.map(c => c.toLowerCase());
    obj.id = uniqueId;
    obj.type = "palette";
    obj.custom = true;
    obj.aiGenerated = true;
    return obj;
  }
  if (resolvedKind === "projectile_cfg") {
    if (obj.name !== undefined && (typeof obj.name !== "string" || !obj.name.trim())) {
      throw new Error("projectile_cfg name must be a non-empty string");
    }
    if (typeof obj.shape !== "string" || !PROJECTILE_SHAPES.has(obj.shape)) {
      throw new Error(`projectile_cfg shape must be one of: ${[...PROJECTILE_SHAPES].join(", ")}`);
    }
    if (typeof obj.path !== "string" || !PROJECTILE_PATHS.has(obj.path)) {
      throw new Error(`projectile_cfg path must be one of: ${[...PROJECTILE_PATHS].join(", ")}`);
    }
    if (obj.easing !== undefined && (typeof obj.easing !== "string" || !PROJECTILE_EASINGS.has(obj.easing))) {
      throw new Error(`projectile_cfg easing must be one of: ${[...PROJECTILE_EASINGS].join(", ")}`);
    }
    const checkNum = (key, min, max, intOnly = false) => {
      if (obj[key] === undefined) return;
      const v = obj[key];
      if (typeof v !== "number" || !Number.isFinite(v) || (intOnly && !Number.isInteger(v)) || v < min || v > max) {
        throw new Error(`projectile_cfg ${key} must be ${intOnly ? "an integer" : "a number"} in ${min}..${max}`);
      }
    };
    checkNum("arcHeight", -80, 80);
    checkNum("waveAmp", 0, 64);
    checkNum("waveCycles", 0, 16);
    checkNum("frameStart", 0, 239, true);
    checkNum("frameEnd", 1, 240, true);
    checkNum("headRadius", 1, 32);
    checkNum("trailLen", 0, 1);
    if (obj.frameStart !== undefined && obj.frameEnd !== undefined && obj.frameEnd <= obj.frameStart) {
      throw new Error("projectile_cfg frameEnd must be greater than frameStart");
    }
    return obj;
  }
  if (resolvedKind === "emitter_cfg") {
    if (obj.name !== undefined && (typeof obj.name !== "string" || !obj.name.trim())) {
      throw new Error("emitter_cfg name must be a non-empty string");
    }
    if (typeof obj.pattern !== "string" || !EMITTER_PATTERNS.has(obj.pattern)) {
      throw new Error(`emitter_cfg pattern must be one of: ${[...EMITTER_PATTERNS].join(", ")}`);
    }
    const checkNum = (key, min, max, intOnly = false) => {
      if (obj[key] === undefined) return;
      const v = obj[key];
      if (typeof v !== "number" || !Number.isFinite(v) || (intOnly && !Number.isInteger(v)) || v < min || v > max) {
        throw new Error(`emitter_cfg ${key} must be ${intOnly ? "an integer" : "a number"} in ${min}..${max}`);
      }
    };
    checkNum("count", 1, 64, true);
    checkNum("radius", 2, 64);
    checkNum("squash", 0.05, 2);
    checkNum("cycles", 1, 12, true);
    checkNum("size", 0.5, 16);
    return obj;
  }
  return obj;
}

// @section build_prompt_for_target | 为指定资产类型组装系统规范、参考实现与用户提示词
function buildPromptForTarget(targetKind, userPrompt, uniqueId, { mode = "fast", existingCode = "", customAudio = false, sketchContext = null } = {}) {
  if (targetKind === "palette") {
    return {
      isJson: true,
      system: `You are a pixel-art VFX colorist. Return ONLY a valid JSON object (no prose) for a luminance-monotonic 7-step pixel VFX palette.
Format:
{
  "name": "简短中文名(2-5字)",
  "description": "一句话描述",
  "colors": ["#hex0", "#hex1", "#hex2", "#hex3", "#hex4", "#hex5", "#hex6"]
}
Rules:
- colors[0] is darkest halo/shadow (luminance 5-15%), colors[1] is 1px crisp dark rim, ..., colors[5] highlight, colors[6] near-white hot core.
- Luminance must strictly increase from index 0 to index 6.`,
      user: `请为以下特效描述设计 7 阶像素色板：${userPrompt}`
    };
  }

  if (targetKind === "projectile_cfg") {
    return {
      isJson: true,
      system: `You are a pixel VFX designer. Return ONLY a valid JSON object configuring a projectile node:
{
  "name": "简短中文名",
  "shape": "orb | arrow | bolt | shard",
  "path": "arc | linear | wave | curve",
  "easing": "linear | accel | easeOut | easeInOut",
  "arcHeight": 16,
  "waveAmp": 10,
  "waveCycles": 2,
  "frameStart": 1,
  "frameEnd": 15,
  "headRadius": 6,
  "trailLen": 0.45
}`,
      user: `请根据描述配置投射物参数：${userPrompt}`
    };
  }

  if (targetKind === "emitter_cfg") {
    return {
      isJson: true,
      system: `You are a pixel VFX designer. Return ONLY a valid JSON object configuring a seamless-loop status emitter node:
{
  "name": "简短中文名",
  "pattern": "shield | orbit | rise | frost | heal",
  "count": 14,
  "radius": 26,
  "squash": 0.45,
  "cycles": 1,
  "size": 2.4
}`,
      user: `请根据描述配置循环状态发射器参数：${userPrompt}`
    };
  }

  const INDEX_SURFACE_API = `IndexSurface API (128x128 white-box grid, lv 0=empty, 1=dark rim/core, 2..4=body volume, 5=bright, 6=hot white core):
- surf.w, surf.h (both 128)
- surf.put(x, y, lv, fx=0, fy=0): max-blend pixel write (only overwrites if lv is higher)
- surf.putBehind(x, y, lv): write only into empty pixels (behind existing foreground)
- surf.disk(cx, cy, r, lv, fx=0, fy=0): filled pixel disk
- surf.poly(pts, lvOrFn, fx=0, fy=0): scanline polygon fill! pts=[[x,y],...]; lvOrFn is constant 1..6 or (x,y)=>lv. PREFER THIS for sharp jaws, blades, crystals, runes, armor/skull silhouettes!
- surf.quadRibbon(p0, p1, p2, wStart, wMid, wEnd, lvEdge=2, lvMid=4, lvCore=6, fx=0, fy=0): auto-dense continuous tapered Bezier ribbon (zero comb gaps)! PREFER THIS for curved horns, crescent slashes, lightning arcs, vortex tails, flame tendrils!
- surf.ring(cx, cy, rx, ry, width=3, lvCore=6, lvMid=4, lvEdge=2, wobbleFn=null): auto-dense elliptical shockwave ring (zero comb gaps)! wobbleFn=(angle,cosA,sinA)=>offsetPx.
- surf.glint(cx, cy, ax, ay): crisp 4-point star impact flash!
- surf.line(x0, y0, x1, y1, lv): 1px line (use for thin wind streaks/sparks ONLY, NEVER main shapes)
- surf.addLight(x, y, r, amount): local Bayer pixel glow (4 args, amount ~0.2..0.8)
- surf.addDarkRim(minNeighborLv=2): adds crisp 1px lv=1 outline around all drawn pixels — MUST be called AT THE VERY END of draw() after all shapes are drawn!
- surf.applySymmetry({ mirrorX, mirrorY, radialSymmetry }): applies horizontal/vertical mirror and/or N-fold rotational symmetry (2..16) across the white-box grid and light buffer
- surf.level (Uint8Array), surf.edgeDist (Uint8Array, 0=inside, 1..10=distance outside), surf.flowX/Y (Float32Array)
Math imports from "/sdk/core/math.js": clamp, lerp, smoothstep (supports both 1-arg smoothstep(t) and 3-arg smoothstep(a,b,x)), easeOutCubic, easeInOutCubic, fbm2, noise2, hash2, mulberry32, BAYER4`;

  const GOLDEN_BODY_REF = `// GOLDEN REFERENCE (AAA pixel VFX quality — multi-phase timing, volumetric tapered arcs, FBM jagged rift, dark core + hot rim, @section anchors, addDarkRim at END):
import { clamp, lerp, smoothstep, fbm2 } from "/sdk/core/math.js";
const outExpo = t => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * clamp(t)));
export default {
  id: "ref_dim_slash", type: "body", archetype: "detached", name: "次元斩击", durationSec: 1.2, audio: { material: "steel" },
  draw(surf, t) {
    const CX = surf.w * 0.5, CY = surf.h * 0.5;
    // @section draw:slash_arc | 主体斩弧（0.12-0.52s）：锥形体积剑弧与外刃高光
    if (t > 0.12 && t < 0.52) {
      const lt = t - 0.12, headU = outExpo(lt / 0.08), tailU = lt <= 0.14 ? 0 : smoothstep((lt - 0.14) / 0.26);
      for (let i = 0; i <= 56; i++) {
        const f = i / 56, u = lerp(tailU, headU, f), ang = lerp(-2.2, 0.85, u);
        const px0 = CX + Math.cos(ang) * 46, py0 = CY + Math.sin(ang) * 26;
        const nx = Math.cos(ang), ny = Math.sin(ang);
        const halfW = 9 * (1 - 0.6 * tailU) * Math.pow(Math.sin(f * Math.PI), 0.65);
        for (let j = 0; j <= Math.max(3, Math.ceil(halfW * 2)); j++) {
          const k = (j / Math.max(3, Math.ceil(halfW * 2))) * 2 - 1;
          const lv = (1 - k) * halfW <= 1.8 && f > 0.2 ? 6 : (k > 0 ? 5 : (k > -0.5 ? 4 : 2));
          surf.put(px0 + nx * k * halfW, py0 + ny * k * halfW, lv, nx, ny);
        }
      }
    }
    // @section draw:spatial_rift | 次元裂隙（0.48-1.15s）：FBM锯齿裂口、暗核与炽白裂边
    if (t >= 0.48 && t < 1.15) {
      const age = t - 0.48, openU = outExpo(age / 0.07), closeU = age < 0.28 ? 0 : smoothstep((age - 0.28) / 0.35);
      const halfLen = lerp(50, 8, closeU) * openU, maxHalfW = lerp(12, 0.6, closeU) * openU;
      for (let y = CY - 52; y <= CY + 52; y++) for (let x = CX - 52; x <= CX + 52; x++) {
        const dx = x - CX, dy = y - CY, u = dx * 0.96 - dy * 0.26, v = dx * 0.26 + dy * 0.96;
        if (Math.abs(u) > halfLen) continue;
        const uf = Math.abs(u) / Math.max(1, halfLen);
        const jag = (fbm2(u * 0.16 + 4.2, (v >= 0 ? 1.7 : 9.3) + age * 2.5, 9) - 0.48) * 5.8;
        const lw = Math.max(0, maxHalfW * Math.pow(1 - uf * uf, 0.78) + jag), av = Math.abs(v);
        if (av > lw + 2) continue;
        const lv = av < lw * 0.52 && closeU < 0.7 ? 1 : (av < lw * 0.78 ? 6 : (av < lw + 0.8 ? 4 : 2));
        surf.put(x, y, lv, 0.26 * Math.sign(v), 0.96 * Math.sign(v));
      }
      surf.addLight(CX, CY, 24 * (1 - closeU * 0.5), 0.65 * (1 - closeU));
    }
    // @section draw:telemetry | 末尾暗边收口与遥测返回
    surf.addDarkRim(3);
    const impact = t >= 0.48 && t < 0.62 ? 1 - (t - 0.48) / 0.14 : 0;
    return { impact, energy: clamp(0.6 + impact * 0.4), headX: CX, headY: CY, maxWidth: 22 };
  }
};`;

  const GOLDEN_TEXTURE_REF = `// GOLDEN REFERENCE (crisp tapered pixel blade brush with hot outer edge, FBM internal energy streaks, trailing breakup):
import { clamp, fbm2, hash2 } from "/sdk/core/math.js";
import { standardTimeline } from "/sdk/core/timeline.js";
export default {
  id: "ref_blade", type: "texture", name: "月牙剑气", darkRim: true, audio: { material: "steel" },
  timeline: (life, revealFrac) => standardTimeline(life, revealFrac, { headPow: 2.6, hold: 0.12, thinOut: 0.45 }),
  sample({ s, v, rel, cross, life, erode, seed }) {
    const n = fbm2(s * 7.5 + seed * 0.1, v * 4.5 - life * 2.2, seed);
    if (erode > 0 && n < erode * 0.85 * (1 - rel * 0.45)) return 0;
    if (v > 0.78 && rel > 0.22) return 6;
    if (v > 0.52) return n > 0.42 ? 5 : 4;
    if (v > 0.24) return n > 0.52 ? 4 : 3;
    return n > 0.48 && hash2(Math.floor(s * 36), Math.floor(v * 14), seed) > 0.35 ? 2 : 0;
  }
};`;

  const GOLDEN_TRAIT_REF = `// GOLDEN REFERENCE (reads surf.edgeDist & surf.flowX/Y, writes crisp tapered arcs/sparks via surf.put / putBehind):
import { clamp, fbm2 } from "/sdk/core/math.js";
export default {
  id: "ref_crackle", type: "trait", name: "边缘电弧", stage: "overlay",
  params: { intensity: { label: "强度", min: 0.3, max: 2.0, step: 0.1, value: 1.0 } },
  apply(surf, ctx, params) {
    const pts = surf.edgePoints || [];
    if (!pts.length) return;
    const count = Math.round(6 * (params.intensity ?? 1));
    for (let k = 0; k < count; k++) {
      const p = pts[Math.floor(ctx.rng() * pts.length)];
      let x = p[0], y = p[1], ang = ctx.rng() * Math.PI * 2;
      for (let s = 0; s < 10; s++) {
        ang += (ctx.rng() - 0.5) * 1.1;
        x += Math.cos(ang) * 1.8; y += Math.sin(ang) * 1.8;
        surf.put(x, y, s < 3 ? 6 : (s < 7 ? 5 : 3));
      }
    }
  }
};`;

  const GOLDEN_ELEMENT_REF = `// GOLDEN REFERENCE (cohesive distance-field advected FBM flowing pixel mantle using surf.edgeDist + putBehind so blade core stays crisp):
import { fbm2 } from "/sdk/core/math.js";
export default {
  id: "ref_fire", type: "element", name: "流火", audioKit: "fire",
  palette: ["#1e0502", "#5c1104", "#a82406", "#e8500a", "#ff9214", "#ffd94a", "#fffce0"],
  motion: { rise: -1.1, jitter: 1.2, breakup: 0.38, hollowCore: false },
  decorate(surf, pts, ctx) {
    const W = surf.w, H = surf.h, t = ctx.frame * 0.24, seed = (ctx.seed || 101) * 0.17;
    for (let y = 2; y < H - 2; y++) {
      const row = y * W;
      for (let x = 2; x < W - 2; x++) {
        const d = surf.edgeDist[row + x];
        if (d < 1 || d > 9) continue;
        const warp = (fbm2(x * 0.11 + seed, y * 0.11 + t * 0.9, 5) - 0.5) * 5.0;
        const n = fbm2((x + warp) * 0.14, (y + t * 2.4) * 0.14, 7);
        const reach = 2.0 + n * 7.2;
        if (d > reach) continue;
        const r = d / reach;
        const lv = r < 0.26 ? 5 : (r < 0.55 ? 4 : (r < 0.8 ? 3 : 2));
        surf.putBehind(x, y, lv);
      }
    }
  }
};`;

  const sketchDuration = sketchContext?.frameCount
    ? Number((sketchContext.frameCount / Math.max(1, sketchContext.fps || 24)).toFixed(3))
    : 1.0;

  const skillMap = {
    body: {
      subskill: "body-design",
      reference: GOLDEN_BODY_REF,
      skeleton: `import { clamp, lerp, smoothstep, easeOutCubic, fbm2, mulberry32 } from "/sdk/core/math.js";
${sketchContext?.curves?.length ? `import { ArcCurve } from "/sdk/core/bezier.js";\n` : ""}
export default {
  id: "${uniqueId}",
  type: "body",
  name: "${(sketchContext?.name || "中文名(2-6字)").replace(/"/g, "")}",
  archetype: "detached", // "detached" | "impact"
  durationSec: ${sketchDuration},
  description: "一句话视觉特征描述",
  audio: { material: "arc" }, // ${MATERIAL_IDS.join(" | ")}
  draw(surf, t) {
    const W = surf.w, H = surf.h, cx = W * 0.5, cy = H * 0.5;
    const p = clamp(t / this.durationSec, 0, 1);
    const rng = mulberry32(101 + Math.floor(t * 24) * 37);
    // Multi-phase volumetric shapes (anticipation -> burst/strike -> FBM dissolve), then surf.addDarkRim(2) at the END!
    return { impact: 0, energy: 0.5, headX: cx, headY: cy, maxWidth: 16 };
  }
};`
    },
    texture: {
      subskill: "texture-design",
      reference: GOLDEN_TEXTURE_REF,
      skeleton: `import { clamp, fbm2, hash2 } from "/sdk/core/math.js";
import { standardTimeline } from "/sdk/core/timeline.js";

export default {
  id: "${uniqueId}",
  type: "texture",
  name: "中文名(2-6字)",
  description: "一句话笔触描述",
  darkRim: true,
  audio: { material: "steel" }, // ${MATERIAL_IDS.join(" | ")}
  timeline: (life, revealFrac) => standardTimeline(life, revealFrac, { headPow: 2.4, hold: 0.12, thinOut: 0.48 }),
  sample({ s, v, rel, cross, life, erode, reveal, seed }) {
    // Return 0..6 white-box level
    return 0;
  }
};`
    },
    trait: {
      subskill: "trait-design",
      reference: GOLDEN_TRAIT_REF,
      skeleton: `import { clamp, fbm2 } from "/sdk/core/math.js";

export default {
  id: "${uniqueId}",
  type: "trait",
  name: "中文名(2-6字)",
  stage: "overlay", // "trail" | "surface" | "deform" | "overlay"
  description: "一句话动态修饰描述",
  params: {
    intensity: { label: "强度", min: 0.2, max: 2.0, step: 0.1, value: 1.0 }
  },
  apply(surf, ctx, params) {
    // Mutate IndexSurface using surf.level, surf.edgeDist, surf.put, surf.putBehind, surf.addLight; use ctx.rng (never Math.random)
  }
};`
    },
    element: {
      subskill: "element-design",
      reference: GOLDEN_ELEMENT_REF,
      skeleton: `import { fbm2 } from "/sdk/core/math.js";

export default {
  id: "${uniqueId}",
  type: "element",
  name: "中文名(1-3字)",
  audioKit: "fire", // ${ELEMENT_KIT_IDS.join(" | ")}
  description: "一句话物理微粒描述",
  palette: ["#100818", "#2a1640", "#4f2c78", "#834db8", "#b980e8", "#e3c4ff", "#ffffff"],
  motion: { rise: -0.8, jitter: 1.4, breakup: 0.4, hollowCore: false },
  decorate(surf, pts, ctx) {
    if (!pts.length) return;
    // Use surf.edgeDist, surf.flowX/Y, surf.putBehind / surf.put, ctx.rng (never Math.random)
  }
};`
    }
  };

  const spec = skillMap[targetKind];
  if (!spec) throw new Error(`Unsupported targetKind: ${targetKind}`);
  const subskillDoc = readSubskill(spec.subskill);

  const deepAddon = mode === "deep"
    ? `\nDEEP QUALITY MODE DIRECTIVE:
- Keep internal reasoning focused (under 900 words) so full output budget goes into rich, dramatic, complete JS code.
- Architect a boss-tier 3-phase combat animation choreography: Phase 1 dramatic anticipation/windup -> Phase 2 unmistakable commanding hero silhouette with foreground/midground/background volume & dynamic motion trail -> Phase 3 impact flash/shockwave/cracks + FBM organic erosion & crisp spark dissolve.
- Use surf.poly(), surf.quadRibbon(), surf.ring(), and surf.glint() heavily for razor-sharp, gap-free pixel silhouettes instead of crude ovals or 1px lines.
- Maximize dark-vs-bright contrast: pair lv=1..2 dark cavities/cores against lv=5..6 blazing leading edges, and ALWAYS finish with surf.addDarkRim(2).`
    : `\nHIGH-CRAFT VISUAL DIRECTIVE:
- Sculpt unmistakable, recognizable hero anatomy whenever the prompt names a concrete subject (e.g., for a sword/greatsword: tapered double-edged blade + central lv=6 fuller ridge + lv=2 bevel shadow + winged crossguard + hilt + pommel gem + sweeping motion trail + ground impact burst; for a dragon/claw/meteor/array: full sculpted silhouette, NEVER reduce concrete objects to generic circles or thin arcs).
- Write straightforward, bug-free shading callbacks (NEVER write tricky eroder wrappers that return 0 during active strike phases). Ensure peak frames fill a bold 40-70% of the 128x128 stage with strong lv=1..2 vs lv=5..6 contrast.`;

  const sketchBlueprint = formatSketchBlueprint(sketchContext);
  const sketchAudioHint = (customAudio && sketchContext?.curves?.length)
    ? `\n  5. CURVE TIMING SYNC: Align major audio transients/whooshes/impacts to the curve peak times: ${sketchContext.curves.map(c => `Curve #${c.index} @ t=${c.tPeak}s (${c.note || "burst"})`).join("; ")}.`
    : "";

  const audioAddon = customAudio
    ? `\n---\nAUDIO DESIGN SUB-SKILL (REQUIRED because customAudio is ON):\n${readSubskill("audio-design")}\n---
CUSTOM DSP CONTRACT — You MUST add an \`audioFx(L, R, ctx)\` method to the exported default object:
- Signature: \`audioFx(L, R, ctx)\` where \`L\` and \`R\` are Float32Array(Math.floor(ctx.sr * ctx.durationSec)) stereo buffers (add into them via \`L[i] += ...; R[i] += ...\`).
- \`ctx\` provides: \`{ sr: 44100, durationSec, impacts: [{ t, strength, pan }], peakSec, env, seed, rng, params }\`.
- Follow the Audio Design Sub-Skill strictly:
  1. NO raw harsh white-noise hiss (use 1-pole smoothed brown/pink noise or resonant modal sine clusters).
  2. Align main bursts/transients to \`ctx.impacts\` (or \`ctx.peakSec\`), NEVER hardcode fixed unrelated timestamps.
  3. 100% deterministic using \`ctx.rng()\` (NEVER Math.random()).
  4. Keep peak amplitude clean (~0.3..0.85), zero NaN/Infinity, smooth fade-in/fade-out envelopes (no clicks).${sketchAudioHint}`
    : "";

  const isEdit = Boolean(existingCode);
  const userMsg = isEdit
    ? `以下是当前已生成的像素特效完整代码（id="${uniqueId}"），请保留其优秀部分并根据用户的修改意见进行高质量改写升级：\n\`\`\`js\n${existingCode}\n\`\`\`\n\n${sketchBlueprint ? `${sketchBlueprint}\n\n` : ""}用户修改意见：${userPrompt}`
    : sketchBlueprint
      ? `请严格按照以下多曲线分镜蓝图与每条曲线的意图备注，设计并实现高质感像素特效主体（id="${uniqueId}"）：\n\n${sketchBlueprint}\n\n补充说明：${userPrompt}`
      : `请设计并实现以下高质感像素特效资产：${userPrompt}`;

  return {
    isJson: false,
    system: `You are an elite pixel-art game VFX engineer (Dead Cells / Hyper Light Drifter / Blasphemous caliber) writing a single zero-dependency ES Module plugin for VFX Studio.
Follow the Sub-Skill specification below strictly:
---
${subskillDoc}
---
${INDEX_SURFACE_API}
${spec.reference ? `\n---\n${spec.reference}\n---` : ""}${deepAddon}${audioAddon}
STRICT RULES:
1. Output ONLY raw JavaScript code inside a single \`\`\`js ... \`\`\` block. No explanation text.
2. Only import from "/sdk/core/math.js", "/sdk/core/bezier.js", "/sdk/core/timeline.js", "/sdk/core/ribbon.js", or "/sdk/core/index-surface.js".
3. NEVER use Math.random(), eval(), Function(), fetch(), window, document, or process. Use ctx.rng or mulberry32().
4. Write ONLY white-box semantic levels 1..6 (never hardcode RGB colors).
5. VISUAL QUALITY BAR: NEVER draw flat 1px stick lines or crude ovals! Use surf.poly(), surf.quadRibbon(), surf.ring(), and surf.glint() for dense, gap-free silhouettes, multi-phase timing, FBM organic breakup, and ALWAYS call surf.addDarkRim(2) AT THE VERY END of draw().
6. SELF-INDEXING SECTION ANCHORS (REQUIRED for fast surgical AI edits): Place a concise 1-line anchor comment above every top-level helper function AND every logical visual/audio phase inside draw()/sample()/apply()/decorate()/audioFx():
   \`// @section <id> | <8-20字简略中文描述，说明画什么/什么声音与时间段>\`
   Examples: \`// @section helper:drawArray | 底部旋转法阵（椭圆外环与符文）\`, \`// @section draw:charge | 蓄势阶段（0-0.18s）：暗核坍缩\`, \`// @section audio:impact | 落地重击（钢刃瞬态+胸腔低频）\`. Keep each anchor to ONE short line (no verbose multi-line comments).
7. CLEAN STRUCTURE: Use clear helper functions and loops rather than repeating boilerplate coordinates (keep total module cleanly under 24KB) so the full effect is visually rich and always finishes inside a single closed \`\`\`js ... \`\`\` block.
8. Keep id strictly equal to "${uniqueId}".
9. Follow this exact export skeleton:
\`\`\`js
${spec.skeleton}
\`\`\``,
    user: userMsg
  };
}

export function isReasoningModelName(modelName) {
  return /(?:reasoner|deepseek-flash|deepseek-v3\.2|\br1\b|\bo[134](?:[-_.]|$)|\bgpt-5(?:[-_.]|$)|thinking|qwq|qwen3|glm-z1|glm-4\.[5-9]|gemini-2\.5|gemini-3|claude-(?:3[-.]7|sonnet-4|opus-4)|minimax-m\d|kimi-k2|doubao-seed)/i.test(
    String(modelName || "")
  );
}

// @section append_thinking_cap | 有界追加思考或代码缓存避免内存膨胀
function appendThinkingCap(prev, chunk, maxChars = MAX_RESUME_THINKING) {
  if (!chunk) return prev;
  const merged = prev + chunk;
  return merged.length > maxChars ? merged.slice(-maxChars) : merged;
}

// @section build_thinking_handoff_message | 构建零浪费思考与代码草稿接力提示词
export function buildThinkingHandoffMessage(thinkingText, resumeCode = "") {
  const clean = String(thinkingText || "").trim();
  const cleanCode = String(resumeCode || "").trim();
  if (!clean && !cleanCode) {
    return "Skip extended thinking completely and immediately output ONLY the exact runnable response requested in the system prompt (a single closed ```js ... ``` or ```json ... ``` code block, or <<<SEARCH ... === ... >>> patch blocks when editing).";
  }
  const parts = [];
  if (clean) {
    const excerpt = clean.length > 16000
      ? `${clean.slice(0, 5000)}\n...\n${clean.slice(-11000)}`
      : clean;
    parts.push(
      "You have ALREADY finished designing the full visual choreography and math below. Do NOT rethink, restart, or repeat any analysis.",
      "Immediately translate your finalized design notes into the exact runnable output requested in the system prompt (a single closed ```js ... ``` or ```json ... ``` code block, or <<<SEARCH ... === ... >>> patch blocks when editing):",
      "",
      "<finalized_design_notes>",
      excerpt,
      "</finalized_design_notes>"
    );
  } else {
    parts.push(
      "Skip extended thinking and continue directly from the partial code draft below to output ONLY the complete runnable response requested in the system prompt (a single closed ```js ... ``` or ```json ... ``` code block, or <<<SEARCH ... === ... >>> patch blocks when editing)."
    );
  }
  if (cleanCode) {
    const codeExcerpt = cleanCode.length > 32000
      ? `${cleanCode.slice(0, 12000)}\n// ...\n${cleanCode.slice(-20000)}`
      : cleanCode;
    parts.push(
      "",
      "Here is the partial code draft already written so far. Reuse its valid parts and finish/repair it into the complete runnable output:",
      "<partial_code_draft>",
      codeExcerpt,
      "</partial_code_draft>"
    );
  }
  return parts.join("\n");
}

// @section should_trigger_thinking_handoff | 判断纯思考阶段是否触发自动代码接力
function shouldTriggerThinkingHandoff({ mode, contentLen, reasoningLen, thinkingStartMs, nowMs, maxThinkingChars, maxThinkingMs }) {
  if (contentLen > 0 || reasoningLen <= 0 || !thinkingStartMs) return false;
  const elapsed = nowMs - thinkingStartMs;
  const charHardCap = maxThinkingChars ?? (mode === "deep" ? 5500 : 2400);
  const timeHardCap = maxThinkingMs ?? (mode === "deep" ? 55000 : 25000);
  const softCharCap = Math.round(charHardCap * 0.69);
  const softTimeCap = Math.round(timeHardCap * 0.58);
  if (reasoningLen >= charHardCap) return true;
  if (elapsed >= timeHardCap && reasoningLen >= 400) return true;
  if (reasoningLen >= softCharCap && elapsed >= softTimeCap) return true;
  return false;
}

function pickInitialMaxTokens(modelName, mode, maxTokensOverride) {
  if (maxTokensOverride) return maxTokensOverride;
  const name = String(modelName || "");
  if (/deepseek-chat/i.test(name)) return 8192;
  if (isReasoningModelName(name)) return mode === "deep" ? 32768 : 16384;
  return mode === "deep" ? 16384 : 8192;
}

export function normalizeChatCompletionsUrl(baseUrl) {
  const clean = stripTrailingSlashes(String(baseUrl || "https://api.openai.com/v1").trim());
  return /\/chat\/completions$/i.test(clean) ? clean : `${clean}/chat/completions`;
}

export function spliceContinuation(prev, next) {
  let tail = String(next || "");
  if (!tail) return prev;
  // If `prev` already has an unclosed opening code fence and model re-opened ```js, strip the duplicate fence
  const fenceCount = (prev.match(/```/g) || []).length;
  if (fenceCount % 2 === 1) {
    tail = tail.replace(/^\s*```(?:js|javascript|mjs|json)?\s*\r?\n/i, "");
  }
  const maxOverlap = Math.min(200, prev.length, tail.length);
  for (let k = maxOverlap; k >= 12; k--) {
    if (prev.endsWith(tail.slice(0, k))) {
      return prev + tail.slice(k);
    }
  }
  return prev + tail;
}

async function readBoundedText(res, maxChars = MAX_STREAM_CONTENT_CHARS) {
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    if (text.length > maxChars) throw new Error("Upstream response exceeded size limit");
    return text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let out = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
      if (out.length > maxChars) {
        throw new Error("Upstream response exceeded size limit");
      }
    }
    out += decoder.decode();
    return out;
  } finally {
    reader.cancel().catch(() => {});
  }
}

async function readOpenAiStreamOrJson(
  res,
  {
    idleTimeoutMs = 90000,
    controller,
    userSignal = null,
    handoffSignal = null,
    onProgress,
    mode = "fast",
    allowThinkingHandoff = true,
    maxThinkingChars = null,
    maxThinkingMs = null,
    secrets = []
  } = {}
) {
  const redact = text => sanitizeErrorText(text, secrets);
  const ct = String(res.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("application/json") || !res.body || typeof res.body.getReader !== "function") {
    const text = await readBoundedText(res);
    let data;
    try {
      data = text.trim() ? JSON.parse(text) : {};
    } catch {
      throw new Error("上游返回了无效的 JSON 响应");
    }
    if (data?.error?.message) throw new Error(redact(data.error.message));
    const choice = data?.choices?.[0];
    const msg = choice?.message || {};
    const thinkingText = appendThinkingCap("", redact(String(msg.reasoning_content || msg.reasoning || "")));
    const content = typeof msg.content === "string" ? msg.content.slice(0, MAX_STREAM_CONTENT_CHARS) : "";
    if (thinkingText) onProgress?.({ stage: "thinking", chars: thinkingText.length, thinkingDelta: thinkingText });
    if (content) onProgress?.({ stage: "streaming", chars: content.length, reasoningChars: thinkingText.length, codeDelta: redact(content) });
    return {
      content,
      thinkingText,
      reasoningLen: thinkingText.length,
      finishReason: choice?.finish_reason || null
    };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  let rawAll = "";
  let sawDataLine = false;
  let content = "";
  let thinkingText = "";
  let pendingThinkingDelta = "";
  let pendingCodeDelta = "";
  let reasoningLen = 0;
  let thinkingStartMs = 0;
  let finishReason = null;
  let idleTimedOut = false;
  let manualHandoff = false;
  let idleTimer = null;
  let lastEmitMs = 0;

  const emitStreamProgress = (force = false) => {
    if (typeof onProgress !== "function") return;
    const now = Date.now();
    const pendingSize = pendingThinkingDelta.length + pendingCodeDelta.length;
    if (!force && now - lastEmitMs < 200 && pendingSize < 240) return;
    if (!pendingSize && !force) return;
    lastEmitMs = now;
    const tDelta = pendingThinkingDelta ? redact(pendingThinkingDelta) : "";
    const cDelta = pendingCodeDelta ? redact(pendingCodeDelta) : "";
    pendingThinkingDelta = "";
    pendingCodeDelta = "";
    if (content.length > 0 || cDelta) {
      onProgress({
        stage: "streaming",
        chars: content.length,
        reasoningChars: reasoningLen,
        ...(tDelta ? { thinkingDelta: tDelta } : {}),
        ...(cDelta ? { codeDelta: cDelta } : {})
      });
    } else if (reasoningLen > 0 || tDelta) {
      onProgress({
        stage: "thinking",
        chars: reasoningLen,
        ...(tDelta ? { thinkingDelta: tDelta } : {})
      });
    }
  };

  const onManualHandoff = () => {
    if (!allowThinkingHandoff || content.trim().length > 0) return;
    manualHandoff = true;
    try { controller?.abort(); } catch {}
  };
  if (allowThinkingHandoff && handoffSignal) {
    if (handoffSignal.aborted && content.trim().length === 0) {
      manualHandoff = true;
      try { controller?.abort(); } catch {}
    } else {
      handoffSignal.addEventListener("abort", onManualHandoff, { once: true });
    }
  }

  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      try { controller?.abort(); } catch {}
    }, idleTimeoutMs);
  };
  resetIdle();

  const processDataLine = payload => {
    let parsed = null;
    try { parsed = JSON.parse(payload); } catch { return false; }
    if (parsed?.error?.message) {
      throw Object.assign(new Error(redact(parsed.error.message)), { noSalvage: true });
    }
    const choice = parsed?.choices?.[0];
    if (!choice) return false;
    const delta = choice.delta || {};
    if (typeof delta.content === "string" && delta.content.length > 0) {
      content += delta.content;
      if (content.length > MAX_STREAM_CONTENT_CHARS) {
        throw Object.assign(new Error("上游流式输出超过安全长度上限"), { noSalvage: true });
      }
      pendingCodeDelta = appendThinkingCap(pendingCodeDelta, delta.content, MAX_RESUME_CODE_CHARS);
    } else if (!content && typeof choice.message?.content === "string" && choice.message.content.length > 0) {
      content = choice.message.content.slice(0, MAX_STREAM_CONTENT_CHARS);
      pendingCodeDelta = appendThinkingCap(pendingCodeDelta, content, MAX_RESUME_CODE_CHARS);
    }
    const rChunk = delta.reasoning_content || delta.reasoning;
    if (typeof rChunk === "string" && rChunk.length > 0) {
      if (!thinkingStartMs) thinkingStartMs = Date.now();
      reasoningLen += rChunk.length;
      thinkingText = appendThinkingCap(thinkingText, rChunk);
      pendingThinkingDelta = appendThinkingCap(pendingThinkingDelta, rChunk, MAX_THINKING_BUFFER_CHARS);
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
    emitStreamProgress(false);

    if (
      allowThinkingHandoff &&
      ((manualHandoff && !content.trim()) || shouldTriggerThinkingHandoff({
        mode,
        contentLen: content.length,
        reasoningLen,
        thinkingStartMs,
        nowMs: Date.now(),
        maxThinkingChars,
        maxThinkingMs
      }))
    ) {
      return true;
    }
    return false;
  };

  try {
    while (true) {
      if (manualHandoff && allowThinkingHandoff && !content.trim()) {
        emitStreamProgress(true);
        return {
          content: "",
          thinkingText: redact(thinkingText),
          reasoningLen,
          finishReason: "thinking_handoff",
          handoffReason: "manual"
        };
      }
      const { value, done } = await reader.read();
      if (done) break;
      resetIdle();
      const chunk = decoder.decode(value, { stream: true });
      buf += chunk;
      if (buf.length > MAX_STREAM_BUF_CHARS) {
        throw Object.assign(new Error("上游 SSE 单行缓冲超过安全上限"), { noSalvage: true });
      }
      if (!sawDataLine && rawAll.length < 262144) rawAll += chunk;

      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(":")) continue;
        if (!trimmed.startsWith("data:")) continue;
        sawDataLine = true;
        const payload = trimmed.slice(5).trim();
        if (!payload) continue;
        if (payload === "[DONE]") {
          emitStreamProgress(true);
          return { content, thinkingText: redact(thinkingText), reasoningLen, finishReason };
        }
        if (processDataLine(payload)) {
          emitStreamProgress(true);
          try { controller?.abort(); } catch {}
          return {
            content: "",
            thinkingText: redact(thinkingText),
            reasoningLen,
            finishReason: "thinking_handoff",
            handoffReason: manualHandoff ? "manual" : "auto_budget"
          };
        }
      }
    }
    const tail = decoder.decode();
    if (tail) buf += tail;
    if (buf.trim().startsWith("data:")) {
      sawDataLine = true;
      const payload = buf.trim().slice(5).trim();
      if (payload && payload !== "[DONE]") {
        if (processDataLine(payload)) {
          emitStreamProgress(true);
          return {
            content: "",
            thinkingText: redact(thinkingText),
            reasoningLen,
            finishReason: "thinking_handoff",
            handoffReason: manualHandoff ? "manual" : "auto_budget"
          };
        }
      }
    }
    emitStreamProgress(true);
    // Fallback: proxy returned JSON with non-JSON Content-Type
    if (!sawDataLine && rawAll.trim().startsWith("{")) {
      try {
        const data = JSON.parse(rawAll);
        if (data?.error?.message) throw Object.assign(new Error(redact(data.error.message)), { noSalvage: true });
        const choice = data?.choices?.[0];
        const fallbackThinking = appendThinkingCap("", redact(String(choice?.message?.reasoning_content || choice?.message?.reasoning || "")));
        const fallbackContent = typeof choice?.message?.content === "string"
          ? choice.message.content.slice(0, MAX_STREAM_CONTENT_CHARS)
          : "";
        if (fallbackThinking) onProgress?.({ stage: "thinking", chars: fallbackThinking.length, thinkingDelta: fallbackThinking });
        if (fallbackContent) onProgress?.({ stage: "streaming", chars: fallbackContent.length, reasoningChars: fallbackThinking.length, codeDelta: redact(fallbackContent) });
        return {
          content: fallbackContent,
          thinkingText: fallbackThinking,
          reasoningLen: fallbackThinking.length,
          finishReason: choice?.finish_reason || null
        };
      } catch (e) {
        if (e?.message && !/JSON/i.test(e.message)) throw e;
      }
    }
    return { content, thinkingText: redact(thinkingText), reasoningLen, finishReason };
  } catch (err) {
    emitStreamProgress(true);
    if (userSignal?.aborted) throw makeCancelledError();
    if (manualHandoff && allowThinkingHandoff && !content.trim()) {
      return { content: "", thinkingText: redact(thinkingText), reasoningLen, finishReason: "thinking_handoff", handoffReason: "manual" };
    }
    if (!err?.noSalvage && !err?.nonRetryable) {
      if (content.trim().length >= 160) {
        return { content, thinkingText: redact(thinkingText), reasoningLen, finishReason: "length", salvagedTimeout: true };
      }
      if (allowThinkingHandoff && !content.trim() && thinkingText.trim().length >= 400) {
        return {
          content: "",
          thinkingText: redact(thinkingText),
          reasoningLen,
          finishReason: "thinking_handoff",
          handoffReason: "timeout_salvage",
          salvagedTimeout: true
        };
      }
    }
    if (idleTimedOut) {
      const e = new Error(`上游模型响应空闲超时 (${Math.round(idleTimeoutMs / 1000)}s 无数据回传)`);
      e.code = "STREAM_IDLE_TIMEOUT";
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(idleTimer);
    handoffSignal?.removeEventListener?.("abort", onManualHandoff);
    reader.cancel().catch(() => {});
  }
}

async function singleOpenAiChatTurn(
  cfg,
  system,
  messages,
  {
    mode = "fast",
    maxTokensOverride = null,
    timeoutMs = 150000,
    maxNetTries = 3,
    onProgress,
    signal = null,
    handoffSignal = null,
    thinkingOverride = null,
    allowThinkingHandoff = true,
    maxThinkingChars = null,
    maxThinkingMs = null
  } = {}
) {
  throwIfAborted(signal);
  const apiKey = String(cfg.apiKey || "").trim().replace(/^Bearer\s+/i, "");
  if (!apiKey) {
    const err = new Error("未配置 OpenAI 兼容 API Key，请在 AI 配置中填写后重试");
    err.nonRetryable = true;
    throw err;
  }
  const url = assertValidHttpUrl(normalizeChatCompletionsUrl(cfg.baseUrl), "OpenAI baseUrl");
  const urlHost = new URL(url).hostname.toLowerCase();
  const safeUrl = sanitizeUrlForDisplay(url);
  const model = String(cfg.model || "gpt-4o-mini").trim();
  const isReasoner = isReasoningModelName(model);
  const forceDisableThinking = thinkingOverride === "disabled";

  // Vendor-specific fast-mode / handoff thinking controls (~2-4x faster; auto-dropped cleanly if gateway returns HTTP 400)
  const supportsThinkingObj = (
    ((isHostInDomain(urlHost, "deepseek.com") || /deepseek-flash|deepseek-v3/i.test(model)) && !/reasoner/i.test(model))
    || (isHostInDomain(urlHost, "bigmodel.cn") && /glm-4\.[5-9]/i.test(model))
    || /glm-4\.[5-9]|minimax-m\d|doubao-seed|kimi-k2|claude-(?:3[-.]7|sonnet-4|opus-4)/i.test(model)
  );
  const disableThinkingObj = (mode === "fast" || forceDisableThinking) && supportsThinkingObj;
  const disableQwenThinking = (mode === "fast" || forceDisableThinking) && /\bqwen3/i.test(model);
  const useLowReasoningEffort = (mode === "fast" || forceDisableThinking) && !disableThinkingObj && !disableQwenThinking
    && /\b(?:o[34](?:[-_.]|$)|gpt-5(?:[-_.]|$)|gemini-2\.5|gemini-3)/i.test(model);

  let useStream = true;
  const isOpenAiReasoningFamily = /\b(?:o[134](?:[-_.]|$)|gpt-5(?:[-_.]|$))/i.test(model);
  let tokenField = isOpenAiReasoningFamily ? "max_completion_tokens" : "max_tokens";
  let tokenLimit = pickInitialMaxTokens(model, mode, maxTokensOverride);
  let includeTemp = !isReasoner || ((disableThinkingObj || disableQwenThinking) && !isOpenAiReasoningFamily);
  let thinkingOpt = disableThinkingObj ? { type: "disabled" } : null;
  let enableThinkingOpt = disableQwenThinking ? false : null;
  let reasoningEffortOpt = useLowReasoningEffort ? "low" : null;
  let adaptCount = 0;

  let lastErr = null;
  for (let netTry = 1; netTry <= maxNetTries; netTry++) {
    throwIfAborted(signal);
    const payload = {
      model,
      stream: useStream,
      messages: [{ role: "system", content: system }, ...messages]
    };
    if (tokenLimit && tokenField) payload[tokenField] = tokenLimit;
    if (includeTemp) payload.temperature = 0.4;
    if (thinkingOpt) payload.thinking = thinkingOpt;
    if (enableThinkingOpt !== null) payload.enable_thinking = enableThinkingOpt;
    if (reasoningEffortOpt) payload.reasoning_effort = reasoningEffortOpt;

    const linked = linkAbortController(signal, timeoutMs);

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: useStream ? "text/event-stream, application/json" : "application/json",
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify(payload),
        signal: linked.controller.signal
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        let apiMsg = "";
        try {
          const parsed = JSON.parse(errBody);
          apiMsg = parsed?.error?.message || parsed?.message || "";
        } catch {
          apiMsg = errBody.slice(0, 240).trim();
        }
        const status = res.status;

        // Auto-negotiate HTTP 400 parameter quirks (max_completion_tokens / max_tokens cap / temperature / thinking / stream)
        if (status === 400 && adaptCount < 4) {
          let adapted = false;
          if (/max_completion_tokens/i.test(apiMsg) && tokenField === "max_tokens") {
            tokenField = "max_completion_tokens";
            adapted = true;
          } else if (/(?:max_tokens|max_completion_tokens)/i.test(apiMsg) && tokenLimit) {
            const capMatch = apiMsg.match(/(?:<=|maximum(?:\s+allowed)?(?:\s+is)?|at most|must be less than or equal to|range[^0-9]*\d+\s*,\s*|limit[^0-9]*)\s*(\d{3,6})/i);
            const parsedCap = capMatch ? Number(capMatch[1]) : 0;
            if (parsedCap >= 1024 && parsedCap < tokenLimit) {
              tokenLimit = parsedCap;
            } else {
              tokenLimit = null; // Omit max_tokens so provider uses its native ceiling
            }
            adapted = true;
          }
          if (/temperature/i.test(apiMsg) && includeTemp) {
            includeTemp = false;
            adapted = true;
          }
          if (/enable_thinking/i.test(apiMsg) && enableThinkingOpt !== null) {
            enableThinkingOpt = null;
            adapted = true;
          }
          if (/reasoning_effort/i.test(apiMsg) && reasoningEffortOpt) {
            reasoningEffortOpt = null;
            adapted = true;
          }
          if (/thinking/i.test(apiMsg) && thinkingOpt) {
            thinkingOpt = null;
            adapted = true;
          }
          if (/\bstream\b/i.test(apiMsg) && useStream) {
            useStream = false;
            adapted = true;
          }
          if (adapted) {
            adaptCount++;
            netTry--; // Parameter adaptation does not consume network retry budget
            continue;
          }
        }

        // Non-retryable client/auth errors fail fast with clear diagnostics
        const safeApiMsg = sanitizeErrorText(apiMsg, [apiKey]);
        if (status === 401 || status === 403) {
          const err = new Error(`API 鉴权失败 (HTTP ${status}): ${safeApiMsg || "请检查 API Key 是否有效"}`);
          err.nonRetryable = true;
          throw err;
        }
        if (status === 402) {
          const err = new Error(`API 余额不足 (HTTP 402): ${safeApiMsg || "请检查账户额度"}`);
          err.nonRetryable = true;
          throw err;
        }
        if (status === 404) {
          const err = new Error(`API 地址或模型不存在 (HTTP 404): ${safeApiMsg || safeUrl}`);
          err.nonRetryable = true;
          throw err;
        }
        if (status === 400) {
          const err = new Error(`API 请求参数被拒绝 (HTTP 400): ${safeApiMsg || "请检查模型名称与 Base URL"}`);
          err.nonRetryable = true;
          throw err;
        }

        // Transient rate-limit / gateway / upstream errors -> retry with backoff
        const retryableStatus = status === 408 || status === 429 || (status >= 500 && status <= 599);
        const err = new Error(safeApiMsg ? `HTTP ${status}: ${safeApiMsg}` : `HTTP ${status}`);
        if (!retryableStatus) err.nonRetryable = true;
        throw err;
      }

      return await readOpenAiStreamOrJson(res, {
        idleTimeoutMs: Math.min(90000, timeoutMs),
        controller: linked.controller,
        userSignal: signal,
        handoffSignal,
        onProgress,
        mode,
        allowThinkingHandoff,
        maxThinkingChars,
        maxThinkingMs,
        secrets: [apiKey]
      });
    } catch (err) {
      if (signal?.aborted || err?.code === "CANCELLED") throw makeCancelledError();
      if (err?.nonRetryable) throw err;
      const isAbort = err?.name === "AbortError" && err?.code !== "STREAM_IDLE_TIMEOUT";
      const isStreamIdle = err?.code === "STREAM_IDLE_TIMEOUT";
      const code = err?.cause?.code || err?.code || "";
      const safeErrMsg = sanitizeErrorText(err?.message || "fetch failed", [apiKey]);
      lastErr = isAbort
        ? new Error(`上游 API 响应超时 (${Math.round(timeoutMs / 1000)}s)`)
        : (isStreamIdle ? err : new Error(`网络/流式连接中断 (${code || safeErrMsg})`));
      // Do NOT silently repeat a full timeout 3x inside the inner network loop (prevents 500s+ stalls)
      if (!isAbort && !isStreamIdle && netTry < maxNetTries) {
        const delay = 800 * netTry + randomInt(0, 400);
        await sleepAbortable(delay, signal);
        continue;
      }
      throw new Error(
        (!isAbort && !isStreamIdle && maxNetTries > 1)
          ? `${lastErr.message}，已自动重试 ${maxNetTries} 次，请检查网络或中转网关稳定性`
          : lastErr.message
      );
    } finally {
      linked.cleanup();
    }
  }
  throw lastErr || new Error("网络请求失败，请重试");
}

export async function callOpenAiCompatible(
  cfg,
  system,
  messages,
  {
    mode = "fast",
    maxTokensOverride = null,
    allowContinue = true,
    onProgress,
    signal = null,
    handoffSignal = null,
    forceDisableThinking: initialDisableThinking = false,
    maxThinkingChars = null,
    maxThinkingMs = null,
    timeoutMs = 150000
  } = {}
) {
  const workingMsgs = [...messages];
  let accumulated = "";
  let finishReason = null;
  let reasoningLen = 0;
  let handedOff = Boolean(initialDisableThinking);
  let forceDisableThinking = Boolean(initialDisableThinking);
  const maxContinues = allowContinue ? 2 : 0;

  for (let cont = 0; cont <= maxContinues; cont++) {
    throwIfAborted(signal);
    if (cont > 0) onProgress?.({ stage: "continue", round: cont });
    const turn = await singleOpenAiChatTurn(cfg, system, workingMsgs, {
      mode: forceDisableThinking ? "fast" : mode,
      maxTokensOverride,
      timeoutMs,
      onProgress,
      signal,
      handoffSignal: handedOff ? null : handoffSignal,
      thinkingOverride: forceDisableThinking ? "disabled" : null,
      allowThinkingHandoff: !handedOff,
      maxThinkingChars,
      maxThinkingMs
    });
    reasoningLen += turn.reasoningLen || 0;
    finishReason = turn.finishReason;

    // Zero-waste Thinking-to-Code Handoff: preserve everything the model thought & switch straight to code output!
    const isManualHandoff = turn.handoffReason === "manual" && finishReason === "thinking_handoff";
    if (
      !accumulated.trim() &&
      !(turn.content || "").trim() &&
      (Boolean(turn.thinkingText?.trim()) || isManualHandoff) &&
      !handedOff &&
      (finishReason === "thinking_handoff" || finishReason === "length" || finishReason === "stop" || !finishReason)
    ) {
      handedOff = true;
      forceDisableThinking = true;
      onProgress?.({
        stage: "handoff",
        chars: reasoningLen,
        handoffReason: turn.handoffReason || (finishReason === "length" ? "max_tokens" : "auto_budget")
      });
      const handoffText = buildThinkingHandoffMessage(turn.thinkingText);
      const lastMsg = workingMsgs[workingMsgs.length - 1];
      if (lastMsg?.role === "user") {
        workingMsgs[workingMsgs.length - 1] = { role: "user", content: `${lastMsg.content}\n\n${handoffText}` };
      } else {
        workingMsgs.push({ role: "user", content: handoffText });
      }
      cont = -1; // Handoff consumes its own code-emission phase without stealing continuation rounds
      continue;
    }

    if (!accumulated) {
      accumulated = turn.content || "";
    } else if (turn.content) {
      accumulated = spliceContinuation(accumulated, turn.content);
    }

    if (finishReason !== "length") break;

    if (!accumulated.trim()) {
      const err = new Error("模型思考过程耗尽了输出额度（未输出代码），正在切换精简提示重试");
      err.code = "REASONING_EXHAUSTED";
      throw err;
    }

    // Already got partial code -> automatically ask model to continue from exact cutoff
    if (cont < maxContinues) {
      workingMsgs.push(
        { role: "assistant", content: accumulated },
        {
          role: "user",
          content:
            "Your previous response was cut off by max_tokens. Continue IMMEDIATELY from the exact last character without repeating any already-written code, finish the remaining lines concisely, and close the ``` code fence."
        }
      );
    }
  }

  if (!accumulated.trim()) {
    const err = new Error(reasoningLen > 0 ? "模型仅输出了思考过程而未返回代码" : "模型返回为空");
    err.code = reasoningLen > 0 ? "REASONING_EXHAUSTED" : "EMPTY_OUTPUT";
    throw err;
  }
  if (finishReason === "length") {
    const err = new Error("模型输出超过长度（自动续写 2 次后仍未收尾）");
    err.code = "TRUNCATED";
    throw err;
  }
  return accumulated;
}

export function normalizeAnthropicMessagesUrl(baseUrl) {
  const clean = stripTrailingSlashes(String(baseUrl || "https://api.anthropic.com").trim());
  if (/\/messages$/i.test(clean)) return clean;
  if (/\/v1$/i.test(clean)) return `${clean}/messages`;
  return `${clean}/v1/messages`;
}

function extractAnthropicTextBlocks(contentArr) {
  if (!Array.isArray(contentArr)) {
    return { content: typeof contentArr === "string" ? contentArr : "", thinkingText: "", reasoningLen: 0 };
  }
  let content = "";
  let thinkingText = "";
  let reasoningLen = 0;
  for (const blk of contentArr) {
    if (!blk || typeof blk !== "object") continue;
    if (blk.type === "text" && typeof blk.text === "string") content += blk.text;
    else if (blk.type === "thinking" && typeof blk.thinking === "string") {
      reasoningLen += blk.thinking.length;
      thinkingText = appendThinkingCap(thinkingText, blk.thinking);
    }
  }
  return { content, thinkingText, reasoningLen };
}

async function readAnthropicStreamOrJson(
  res,
  {
    idleTimeoutMs = 90000,
    controller,
    userSignal = null,
    handoffSignal = null,
    onProgress,
    mode = "fast",
    allowThinkingHandoff = true,
    maxThinkingChars = null,
    maxThinkingMs = null,
    secrets = []
  } = {}
) {
  const redact = text => sanitizeErrorText(text, secrets);
  const ct = String(res.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("application/json") || !res.body || typeof res.body.getReader !== "function") {
    const text = await readBoundedText(res);
    let data;
    try {
      data = text.trim() ? JSON.parse(text) : {};
    } catch {
      throw new Error("Anthropic 兼容 API 返回了无效的 JSON 响应");
    }
    if (data?.error?.message) throw new Error(redact(data.error.message));
    const { content, thinkingText, reasoningLen } = extractAnthropicTextBlocks(data?.content);
    const safeThinking = redact(thinkingText);
    const boundedContent = content.slice(0, MAX_STREAM_CONTENT_CHARS);
    if (safeThinking) onProgress?.({ stage: "thinking", chars: reasoningLen, thinkingDelta: safeThinking });
    if (boundedContent) onProgress?.({ stage: "streaming", chars: boundedContent.length, reasoningChars: reasoningLen, codeDelta: redact(boundedContent) });
    return { content: boundedContent, thinkingText: safeThinking, reasoningLen, stopReason: data?.stop_reason || null, model: data?.model || "" };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  let rawAll = "";
  let sawDataLine = false;
  let content = "";
  let thinkingText = "";
  let pendingThinkingDelta = "";
  let pendingCodeDelta = "";
  let reasoningLen = 0;
  let thinkingStartMs = 0;
  let stopReason = null;
  let respModel = "";
  let idleTimedOut = false;
  let manualHandoff = false;
  let idleTimer = null;
  let lastEmitMs = 0;

  const emitStreamProgress = (force = false) => {
    if (typeof onProgress !== "function") return;
    const now = Date.now();
    const pendingSize = pendingThinkingDelta.length + pendingCodeDelta.length;
    if (!force && now - lastEmitMs < 200 && pendingSize < 240) return;
    if (!pendingSize && !force) return;
    lastEmitMs = now;
    const tDelta = pendingThinkingDelta ? redact(pendingThinkingDelta) : "";
    const cDelta = pendingCodeDelta ? redact(pendingCodeDelta) : "";
    pendingThinkingDelta = "";
    pendingCodeDelta = "";
    if (content.length > 0 || cDelta) {
      onProgress({
        stage: "streaming",
        chars: content.length,
        reasoningChars: reasoningLen,
        ...(tDelta ? { thinkingDelta: tDelta } : {}),
        ...(cDelta ? { codeDelta: cDelta } : {})
      });
    } else if (reasoningLen > 0 || tDelta) {
      onProgress({
        stage: "thinking",
        chars: reasoningLen,
        ...(tDelta ? { thinkingDelta: tDelta } : {})
      });
    }
  };

  const onManualHandoff = () => {
    if (!allowThinkingHandoff || content.trim().length > 0) return;
    manualHandoff = true;
    try { controller?.abort(); } catch {}
  };
  if (allowThinkingHandoff && handoffSignal) {
    if (handoffSignal.aborted && content.trim().length === 0) {
      manualHandoff = true;
      try { controller?.abort(); } catch {}
    } else {
      handoffSignal.addEventListener("abort", onManualHandoff, { once: true });
    }
  }

  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      try { controller?.abort(); } catch {}
    }, idleTimeoutMs);
  };
  resetIdle();

  const processEventPayload = payload => {
    let ev = null;
    try { ev = JSON.parse(payload); } catch { return "continue"; }
    if (ev?.type === "error" || ev?.error?.message) {
      throw Object.assign(new Error(redact(ev?.error?.message || ev?.message || "Anthropic SSE stream error")), { noSalvage: true });
    }
    if (ev?.type === "message_start" && ev?.message?.model) {
      respModel = ev.message.model;
    } else if (ev?.type === "content_block_delta") {
      const d = ev.delta || {};
      if (d.type === "text_delta" && typeof d.text === "string" && d.text.length > 0) {
        content += d.text;
        if (content.length > MAX_STREAM_CONTENT_CHARS) {
          throw Object.assign(new Error("Anthropic 流式输出超过安全长度上限"), { noSalvage: true });
        }
        pendingCodeDelta = appendThinkingCap(pendingCodeDelta, d.text, MAX_RESUME_CODE_CHARS);
      } else if (d.type === "thinking_delta" && typeof d.thinking === "string" && d.thinking.length > 0) {
        if (!thinkingStartMs) thinkingStartMs = Date.now();
        reasoningLen += d.thinking.length;
        thinkingText = appendThinkingCap(thinkingText, d.thinking);
        pendingThinkingDelta = appendThinkingCap(pendingThinkingDelta, d.thinking, MAX_THINKING_BUFFER_CHARS);
      }
      emitStreamProgress(false);
    } else if (ev?.type === "content_block_start") {
      const cb = ev.content_block;
      if (cb?.type === "text" && cb.text) {
        content += cb.text;
        if (content.length > MAX_STREAM_CONTENT_CHARS) {
          throw Object.assign(new Error("Anthropic 流式输出超过安全长度上限"), { noSalvage: true });
        }
        pendingCodeDelta = appendThinkingCap(pendingCodeDelta, cb.text, MAX_RESUME_CODE_CHARS);
        emitStreamProgress(false);
      } else if (cb?.type === "thinking" && typeof cb.thinking === "string" && cb.thinking.length > 0) {
        if (!thinkingStartMs) thinkingStartMs = Date.now();
        reasoningLen += cb.thinking.length;
        thinkingText = appendThinkingCap(thinkingText, cb.thinking);
        pendingThinkingDelta = appendThinkingCap(pendingThinkingDelta, cb.thinking, MAX_THINKING_BUFFER_CHARS);
        emitStreamProgress(false);
      }
    } else if (ev?.type === "message_delta") {
      if (ev?.delta?.stop_reason) stopReason = ev.delta.stop_reason;
    } else if (ev?.type === "message_stop") {
      return "stop";
    }

    if (
      allowThinkingHandoff &&
      ((manualHandoff && !content.trim()) || shouldTriggerThinkingHandoff({
        mode,
        contentLen: content.length,
        reasoningLen,
        thinkingStartMs,
        nowMs: Date.now(),
        maxThinkingChars,
        maxThinkingMs
      }))
    ) {
      return "handoff";
    }
    return "continue";
  };

  try {
    while (true) {
      if (manualHandoff && allowThinkingHandoff && !content.trim()) {
        emitStreamProgress(true);
        return {
          content: "",
          thinkingText: redact(thinkingText),
          reasoningLen,
          stopReason: "thinking_handoff",
          handoffReason: "manual",
          model: respModel
        };
      }
      const { value, done } = await reader.read();
      if (done) break;
      resetIdle();
      const chunk = decoder.decode(value, { stream: true });
      buf += chunk;
      if (buf.length > MAX_STREAM_BUF_CHARS) {
        throw Object.assign(new Error("Anthropic SSE 单行缓冲超过安全上限"), { noSalvage: true });
      }
      if (!sawDataLine && rawAll.length < 262144) rawAll += chunk;

      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(":") || trimmed.startsWith("event:")) continue;
        if (!trimmed.startsWith("data:")) continue;
        sawDataLine = true;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        const action = processEventPayload(payload);
        if (action === "stop") {
          emitStreamProgress(true);
          return { content, thinkingText: redact(thinkingText), reasoningLen, stopReason, model: respModel };
        }
        if (action === "handoff") {
          emitStreamProgress(true);
          try { controller?.abort(); } catch {}
          return {
            content: "",
            thinkingText: redact(thinkingText),
            reasoningLen,
            stopReason: "thinking_handoff",
            handoffReason: manualHandoff ? "manual" : "auto_budget",
            model: respModel
          };
        }
      }
    }
    const tail = decoder.decode();
    if (tail) buf += tail;
    if (buf.trim().startsWith("data:")) {
      sawDataLine = true;
      const payload = buf.trim().slice(5).trim();
      if (payload && payload !== "[DONE]") {
        const action = processEventPayload(payload);
        if (action === "handoff") {
          emitStreamProgress(true);
          return {
            content: "",
            thinkingText: redact(thinkingText),
            reasoningLen,
            stopReason: "thinking_handoff",
            handoffReason: manualHandoff ? "manual" : "auto_budget",
            model: respModel
          };
        }
      }
    }
    emitStreamProgress(true);
    if (!sawDataLine && rawAll.trim().startsWith("{")) {
      try {
        const data = JSON.parse(rawAll);
        if (data?.error?.message) throw Object.assign(new Error(redact(data.error.message)), { noSalvage: true });
        const extracted = extractAnthropicTextBlocks(data?.content);
        const safeThinking = redact(extracted.thinkingText);
        const boundedContent = extracted.content.slice(0, MAX_STREAM_CONTENT_CHARS);
        if (safeThinking) onProgress?.({ stage: "thinking", chars: extracted.reasoningLen, thinkingDelta: safeThinking });
        if (boundedContent) onProgress?.({ stage: "streaming", chars: boundedContent.length, reasoningChars: extracted.reasoningLen, codeDelta: redact(boundedContent) });
        return {
          content: boundedContent,
          thinkingText: safeThinking,
          reasoningLen: extracted.reasoningLen,
          stopReason: data?.stop_reason || null,
          model: data?.model || ""
        };
      } catch (e) {
        if (e?.message && !/JSON/i.test(e.message)) throw e;
      }
    }
    return { content, thinkingText: redact(thinkingText), reasoningLen, stopReason, model: respModel };
  } catch (err) {
    emitStreamProgress(true);
    if (userSignal?.aborted) throw makeCancelledError();
    if (manualHandoff && allowThinkingHandoff && !content.trim()) {
      return { content: "", thinkingText: redact(thinkingText), reasoningLen, stopReason: "thinking_handoff", handoffReason: "manual", model: respModel };
    }
    if (!err?.noSalvage && !err?.nonRetryable) {
      if (content.trim().length >= 160) {
        return { content, thinkingText: redact(thinkingText), reasoningLen, stopReason: "max_tokens", model: respModel, salvagedTimeout: true };
      }
      if (allowThinkingHandoff && !content.trim() && thinkingText.trim().length >= 400) {
        return {
          content: "",
          thinkingText: redact(thinkingText),
          reasoningLen,
          stopReason: "thinking_handoff",
          handoffReason: "timeout_salvage",
          model: respModel,
          salvagedTimeout: true
        };
      }
    }
    if (idleTimedOut) {
      const e = new Error(`Anthropic 兼容 API 响应空闲超时 (${Math.round(idleTimeoutMs / 1000)}s 无数据回传)`);
      e.code = "STREAM_IDLE_TIMEOUT";
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(idleTimer);
    handoffSignal?.removeEventListener?.("abort", onManualHandoff);
    reader.cancel().catch(() => {});
  }
}

async function singleAnthropicTurn(
  cfg,
  system,
  messages,
  {
    mode = "fast",
    maxTokensOverride = null,
    timeoutMs = 150000,
    maxNetTries = 3,
    onProgress,
    signal = null,
    handoffSignal = null,
    thinkingOverride = null,
    allowThinkingHandoff = true,
    maxThinkingChars = null,
    maxThinkingMs = null
  } = {}
) {
  throwIfAborted(signal);
  const apiKey = String(cfg.anthropicApiKey || "").trim().replace(/^Bearer\s+/i, "");
  if (!apiKey) {
    const err = new Error("未配置 Anthropic 兼容 API Key，请在 AI 配置中填写后重试");
    err.nonRetryable = true;
    throw err;
  }
  const url = assertValidHttpUrl(normalizeAnthropicMessagesUrl(cfg.anthropicBaseUrl), "Anthropic baseUrl");
  const safeUrl = sanitizeUrlForDisplay(url);
  const model = String(cfg.anthropicModel || "claude-sonnet-4-20250514").trim();
  const version = String(cfg.anthropicVersion || "2023-06-01").trim() || "2023-06-01";
  const isReasoner = isReasoningModelName(model);

  // Anthropic messages must start with user and avoid consecutive same-role messages
  const cleanMsgs = [];
  for (const m of messages) {
    const role = m.role === "assistant" ? "assistant" : "user";
    const text = String(m.content || "");
    if (cleanMsgs.length && cleanMsgs[cleanMsgs.length - 1].role === role) {
      cleanMsgs[cleanMsgs.length - 1].content += `\n\n${text}`;
    } else {
      cleanMsgs.push({ role, content: text });
    }
  }

  let useStream = true;
  const isProbe = Boolean(maxTokensOverride && maxTokensOverride <= 256);
  let thinkingOpt = null;
  if (thinkingOverride === "disabled" || isProbe || mode === "fast") {
    thinkingOpt = { type: "disabled" };
  } else if (mode === "deep" && isReasoner) {
    // Cap thinking budget so reasoning models (MiniMax-M4 / Claude / GLM / DeepSeek) never starve code output!
    thinkingOpt = { type: "enabled", budget_tokens: thinkingOverride === "compact" ? 1024 : 2048 };
  }

  let tokenLimit = maxTokensOverride || (mode === "deep" ? 16384 : 8192);
  if (thinkingOpt?.type === "enabled") {
    tokenLimit = Math.max(tokenLimit, thinkingOpt.budget_tokens + 12288);
  }
  // Anthropic API forbids custom temperature when extended thinking is enabled
  let includeTemp = thinkingOpt?.type !== "enabled" && (!isReasoner || thinkingOpt?.type === "disabled");
  let useBearerHeader = false;
  let adaptCount = 0;

  let lastErr = null;
  for (let netTry = 1; netTry <= maxNetTries; netTry++) {
    throwIfAborted(signal);
    const payload = {
      model,
      max_tokens: tokenLimit,
      stream: useStream,
      ...(system ? { system } : {}),
      messages: cleanMsgs
    };
    if (includeTemp) payload.temperature = 0.4;
    if (thinkingOpt) payload.thinking = thinkingOpt;

    const headers = {
      "Content-Type": "application/json",
      Accept: useStream ? "text/event-stream, application/json" : "application/json",
      "anthropic-version": version,
      "x-api-key": apiKey
    };
    if (useBearerHeader) headers.Authorization = `Bearer ${apiKey}`;

    const linked = linkAbortController(signal, timeoutMs);

    try {
      const res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: linked.controller.signal
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        let apiMsg = "";
        try {
          const parsed = JSON.parse(errBody);
          apiMsg = parsed?.error?.message || parsed?.message || "";
        } catch {
          apiMsg = errBody.slice(0, 240).trim();
        }
        const status = res.status;

        // Some third-party Anthropic-compatible gateways expect Authorization: Bearer alongside x-api-key
        if ((status === 401 || status === 403) && !useBearerHeader && /bearer|authorization/i.test(apiMsg)) {
          useBearerHeader = true;
          netTry--;
          continue;
        }

        if (status === 400 && adaptCount < 5) {
          let adapted = false;
          if (/thinking|budget_tokens/i.test(apiMsg) && thinkingOpt) {
            const minBudget = apiMsg.match(/(?:at least|>=|minimum)[^0-9]*(\d{3,5})/i);
            const maxBudget = apiMsg.match(/(?:at most|<=|maximum|less than)[^0-9]*(\d{3,5})/i);
            if (thinkingOpt.type === "enabled" && minBudget && Number(minBudget[1]) > thinkingOpt.budget_tokens && Number(minBudget[1]) <= 4096) {
              thinkingOpt = { type: "enabled", budget_tokens: Number(minBudget[1]) };
              tokenLimit = Math.max(tokenLimit, thinkingOpt.budget_tokens + 8192);
            } else if (thinkingOpt.type === "enabled" && maxBudget && Number(maxBudget[1]) >= 1024 && Number(maxBudget[1]) < thinkingOpt.budget_tokens) {
              thinkingOpt = { type: "enabled", budget_tokens: Number(maxBudget[1]) };
            } else {
              thinkingOpt = null;
            }
            adapted = true;
          }
          if (/max_tokens/i.test(apiMsg) && tokenLimit > 4096) {
            const capMatch = apiMsg.match(/(?:<=|maximum(?:\s+allowed)?(?:\s+is)?|at most|must be less than or equal to|range[^0-9]*\d+\s*,\s*|limit[^0-9]*)\s*(\d{3,6})/i);
            const parsedCap = capMatch ? Number(capMatch[1]) : 0;
            tokenLimit = parsedCap >= 1024 && parsedCap < tokenLimit ? parsedCap : 8192;
            if (thinkingOpt?.type === "enabled" && thinkingOpt.budget_tokens >= tokenLimit - 1024) {
              thinkingOpt = tokenLimit >= 4096 ? { type: "enabled", budget_tokens: 1024 } : null;
            }
            adapted = true;
          }
          if (/temperature/i.test(apiMsg) && includeTemp) {
            includeTemp = false;
            adapted = true;
          }
          if (/\bstream\b/i.test(apiMsg) && useStream) {
            useStream = false;
            adapted = true;
          }
          if (adapted) {
            adaptCount++;
            netTry--;
            continue;
          }
        }

        const safeApiMsg = sanitizeErrorText(apiMsg, [apiKey]);
        if (status === 401 || status === 403) {
          const err = new Error(`Anthropic API 鉴权失败 (HTTP ${status}): ${safeApiMsg || "请检查 API Key 是否有效"}`);
          err.nonRetryable = true;
          throw err;
        }
        if (status === 402) {
          const err = new Error(`Anthropic API 余额不足 (HTTP 402): ${safeApiMsg || "请检查账户额度"}`);
          err.nonRetryable = true;
          throw err;
        }
        if (status === 404) {
          const err = new Error(`Anthropic 接口或模型不存在 (HTTP 404): ${safeApiMsg || safeUrl}`);
          err.nonRetryable = true;
          throw err;
        }
        if (status === 400) {
          const err = new Error(`Anthropic 请求参数被拒绝 (HTTP 400): ${safeApiMsg || "请检查模型名称与 Base URL"}`);
          err.nonRetryable = true;
          throw err;
        }

        const retryableStatus = status === 408 || status === 429 || status === 529 || (status >= 500 && status <= 599);
        const err = new Error(safeApiMsg ? `HTTP ${status}: ${safeApiMsg}` : `HTTP ${status}`);
        if (!retryableStatus) err.nonRetryable = true;
        throw err;
      }

      return await readAnthropicStreamOrJson(res, {
        idleTimeoutMs: Math.min(90000, timeoutMs),
        controller: linked.controller,
        userSignal: signal,
        handoffSignal,
        onProgress,
        mode,
        allowThinkingHandoff,
        maxThinkingChars,
        maxThinkingMs,
        secrets: [apiKey]
      });
    } catch (err) {
      if (signal?.aborted || err?.code === "CANCELLED") throw makeCancelledError();
      if (err?.nonRetryable) throw err;
      const isAbort = err?.name === "AbortError" && err?.code !== "STREAM_IDLE_TIMEOUT";
      const isStreamIdle = err?.code === "STREAM_IDLE_TIMEOUT";
      const code = err?.cause?.code || err?.code || "";
      const safeErrMsg = sanitizeErrorText(err?.message || "fetch failed", [apiKey]);
      lastErr = isAbort
        ? new Error(`Anthropic API 响应超时 (${Math.round(timeoutMs / 1000)}s)`)
        : (isStreamIdle ? err : new Error(`网络/流式连接中断 (${code || safeErrMsg})`));
      // Never silently multiply a full turn timeout by 3x inside the inner network retry loop
      if (!isAbort && !isStreamIdle && netTry < maxNetTries) {
        const delay = 800 * netTry + randomInt(0, 400);
        await sleepAbortable(delay, signal);
        continue;
      }
      throw new Error(
        (!isAbort && !isStreamIdle && maxNetTries > 1)
          ? `${lastErr.message}，已自动重试 ${maxNetTries} 次，请检查网络或中转网关稳定性`
          : lastErr.message
      );
    } finally {
      linked.cleanup();
    }
  }
  throw lastErr || new Error("Anthropic 网络请求失败，请重试");
}

export async function callAnthropicCompatible(
  cfg,
  system,
  messages,
  {
    mode = "fast",
    maxTokensOverride = null,
    allowContinue = true,
    onProgress,
    signal = null,
    handoffSignal = null,
    forceDisableThinking: initialDisableThinking = false,
    maxThinkingChars = null,
    maxThinkingMs = null,
    timeoutMs = 150000
  } = {}
) {
  const workingMsgs = [...messages];
  let accumulated = "";
  let stopReason = null;
  let reasoningLen = 0;
  let handedOff = Boolean(initialDisableThinking);
  let forceDisableThinking = Boolean(initialDisableThinking);
  const maxContinues = allowContinue ? 2 : 0;

  for (let cont = 0; cont <= maxContinues; cont++) {
    throwIfAborted(signal);
    if (cont > 0) onProgress?.({ stage: "continue", round: cont });
    const turn = await singleAnthropicTurn(cfg, system, workingMsgs, {
      mode: forceDisableThinking ? "fast" : mode,
      maxTokensOverride,
      timeoutMs,
      onProgress,
      signal,
      handoffSignal: handedOff ? null : handoffSignal,
      thinkingOverride: forceDisableThinking ? "disabled" : null,
      allowThinkingHandoff: !handedOff,
      maxThinkingChars,
      maxThinkingMs
    });
    reasoningLen += turn.reasoningLen || 0;
    stopReason = turn.stopReason;

    // Zero-waste Thinking-to-Code Handoff: preserve the model's already-completed reasoning & jump straight to code!
    const isManualHandoff = turn.handoffReason === "manual" && stopReason === "thinking_handoff";
    if (
      !accumulated.trim() &&
      !(turn.content || "").trim() &&
      (Boolean(turn.thinkingText?.trim()) || isManualHandoff) &&
      !handedOff &&
      (stopReason === "thinking_handoff" || stopReason === "max_tokens" || stopReason === "end_turn" || !stopReason)
    ) {
      handedOff = true;
      forceDisableThinking = true;
      onProgress?.({
        stage: "handoff",
        chars: reasoningLen,
        handoffReason: turn.handoffReason || (stopReason === "max_tokens" ? "max_tokens" : "auto_budget")
      });
      const handoffText = buildThinkingHandoffMessage(turn.thinkingText);
      const lastMsg = workingMsgs[workingMsgs.length - 1];
      if (lastMsg?.role === "user") {
        workingMsgs[workingMsgs.length - 1] = { role: "user", content: `${lastMsg.content}\n\n${handoffText}` };
      } else {
        workingMsgs.push({ role: "user", content: handoffText });
      }
      cont = -1; // Handoff gets its full code-emission & continuation budget
      continue;
    }

    if (!accumulated) {
      accumulated = turn.content || "";
    } else if (turn.content) {
      accumulated = spliceContinuation(accumulated, turn.content);
    }

    if (stopReason !== "max_tokens") break;

    if (!accumulated.trim()) {
      const err = new Error("模型思考过程耗尽了输出额度（未输出代码），正在切换精简提示重试");
      err.code = "REASONING_EXHAUSTED";
      throw err;
    }

    if (cont < maxContinues) {
      workingMsgs.push(
        { role: "assistant", content: accumulated },
        {
          role: "user",
          content:
            "Your previous response was cut off by max_tokens. Continue IMMEDIATELY from the exact last character without repeating any already-written code, finish the remaining lines concisely, and close the ``` code fence."
        }
      );
    }
  }

  if (!accumulated.trim()) {
    const err = new Error(reasoningLen > 0 ? "模型仅输出了思考过程而未返回代码" : "模型返回为空");
    err.code = reasoningLen > 0 ? "REASONING_EXHAUSTED" : "EMPTY_OUTPUT";
    throw err;
  }
  if (stopReason === "max_tokens") {
    const err = new Error("模型输出超过长度（自动续写 2 次后仍未收尾）");
    err.code = "TRUNCATED";
    throw err;
  }
  return accumulated;
}

function isHostInDomain(hostname, domain) {
  const h = String(hostname || "").toLowerCase();
  return h === domain || h.endsWith(`.${domain}`);
}

// @section read_claude_direct_channel | 解析 Claude 配置中的第三方直连流式通道
export function readClaudeDirectChannel(cfg = {}, mode = "fast", settingsPathOverride = null) {
  try {
    const p = settingsPathOverride || path.join(os.homedir(), ".claude", "settings.json");
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    const env = j?.env || {};
    const rawBase = String(env.ANTHROPIC_BASE_URL || "").trim();
    const token = String(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || "").trim();
    if (!token || !rawBase) return null;

    let validatedBase = "";
    let host = "";
    try {
      validatedBase = assertValidHttpUrl(rawBase, "Claude ANTHROPIC_BASE_URL");
      host = new URL(validatedBase).hostname.toLowerCase();
    } catch {
      return null;
    }

    if (isHostInDomain(host, "deepseek.com")) {
      const dsModel = mode === "deep" ? "deepseek-reasoner" : "deepseek-chat";
      return {
        kind: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: token,
        model: dsModel,
        label: `${dsModel} (Claude配置直连)`
      };
    }

    // Keep official Anthropic Claude endpoints on native Claude CLI (OAuth / subscription auth)
    if (!host || host === "api.anthropic.com") return null;

    const cliModel = String(cfg?.cliModel || "sonnet").trim().toLowerCase();
    let rawModel = "";
    if (cliModel === "haiku") {
      rawModel = env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME || env.ANTHROPIC_DEFAULT_HAIKU_MODEL || env.ANTHROPIC_MODEL || j?.model || "";
    } else if (cliModel === "opus") {
      rawModel = env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME || env.ANTHROPIC_DEFAULT_OPUS_MODEL || env.ANTHROPIC_MODEL || j?.model || "";
    } else if (cliModel === "sonnet") {
      rawModel = env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME || env.ANTHROPIC_DEFAULT_SONNET_MODEL || env.ANTHROPIC_MODEL || j?.model || "";
    } else if (!cliModel || cliModel === "default") {
      rawModel = env.ANTHROPIC_MODEL || j?.model || env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME || env.ANTHROPIC_DEFAULT_SONNET_MODEL || env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME || env.ANTHROPIC_DEFAULT_OPUS_MODEL || "";
    } else {
      rawModel = String(cfg.cliModel).trim();
    }
    // Strip Claude Code context-window modifier suffixes like "[1M]" / "[200k]" before direct API calls
    const cleanModel = String(rawModel || "").replace(/\[\d+[km]\]$/i, "").trim();
    if (!cleanModel || /[\x00-\x1f]/.test(cleanModel)) return null;

    return {
      kind: "anthropic",
      anthropicBaseUrl: stripTrailingSlashes(validatedBase),
      anthropicApiKey: token,
      anthropicModel: cleanModel,
      anthropicVersion: "2023-06-01",
      label: `${cleanModel} (Claude配置直连)`
    };
  } catch {
    return null;
  }
}

// @section format_cli_failure_message | 折叠 Claude 证书刷屏并脱敏格式化 CLI 报错
export function formatCliFailureMessage(cli, code, stderr = "", stdout = "", secrets = []) {
  const rawErr = sanitizeErrorText(String(stderr || "").trim(), secrets);
  const rawOut = sanitizeErrorText(String(stdout || "").trim(), secrets);
  let detail = rawErr || rawOut;

  // Collapse repetitive Claude Code NODE_EXTRA_CA_CERTS self-named certificate warnings
  const certWarnRe = /Claude Code ignored the certificate with SHA-256 fingerprint[\s\S]*?(?:can break connections that work without it\.|CLAUDE_CODE_DISABLE_SELF_NAMED_CERT_DROP=1[^\n]*)/g;
  const certMatches = rawErr.match(certWarnRe) || [];
  let certCount = certMatches.length;
  const hasExtraCaMention = certCount > 0 || /NODE_EXTRA_CA_CERTS/i.test(rawErr);

  if (certCount > 0) {
    detail = rawErr.replace(certWarnRe, "").replace(/\n{3,}/g, "\n\n").trim();
    if (!detail && rawOut) detail = rawOut;
  } else if (hasExtraCaMention && rawErr.length > 600) {
    // Fallback filter if future Claude Code wording changes slightly
    const lines = rawErr.split(/\r?\n/);
    const kept = [];
    for (const ln of lines) {
      if (/NODE_EXTRA_CA_CERTS|ignored the certificate|CLAUDE_CODE_DISABLE_SELF_NAMED_CERT_DROP/i.test(ln)) {
        certCount += 1;
      } else if (ln.trim()) {
        kept.push(ln.trim());
      }
    }
    detail = kept.join("\n").trim() || rawOut;
  }

  // Deduplicate adjacent identical noise lines & cap length so UI modals stay clean
  if (detail) {
    const dedup = [];
    for (const ln of detail.split(/\r?\n/)) {
      const t = ln.trim();
      if (!t) continue;
      if (dedup[dedup.length - 1] !== t) dedup.push(t);
    }
    detail = dedup.join("\n");
    if (detail.length > 420) {
      detail = `${detail.slice(0, 220)}\n...（已折叠 ${detail.length - 400} 字符）...\n${detail.slice(-180)}`;
    }
  }

  const head = detail ? `${cli} 退出码 ${code}: ${detail}` : `${cli} 退出码 ${code}`;
  if (hasExtraCaMention) {
    const countLabel = certCount > 0 ? `${certCount} 张` : "若干";
    const hint = `检测到系统环境变量 NODE_EXTRA_CA_CERTS 中有 ${countLabel} 自签证书被 Claude Code 忽略（常见于代理/企业安全证书）。如非必需请清除 NODE_EXTRA_CA_CERTS 并重启终端；若确需受信任代理证书可设 CLAUDE_CODE_DISABLE_SELF_NAMED_CERT_DROP=1，或改用 OpenAI / Anthropic 兼容 API。`;
    return sanitizeErrorText(`${head}\n${hint}`, secrets);
  }
  return sanitizeErrorText(head, secrets);
}

// @section format_cli_timeout_error | 生成带 Codex 断流指引与快速失败标记的超时错误
export function formatCliTimeoutError(cli, timeoutMs, stderr = "", codexHttpProvider = "", secrets = []) {
  const safeStderr = sanitizeErrorText(String(stderr || ""), secrets);
  const message = `本机 ${cli} CLI 调用超时 (${Math.round(timeoutMs / 1000)}s)`;
  const codexStreamFailed = cli === "codex" && /stream disconnected|sampling_error=request timed out/i.test(safeStderr);
  const hint = codexHttpProvider
    ? "Codex 响应流已断开或正在重连。请检查当前 provider 的 HTTP/SSE 连接。"
    : "Codex 响应流已断开或正在重连。若使用自定义 provider，可在 AI 配置中填写其 ID，改用 HTTP/SSE 后重试。";
  const timeoutErr = new Error(codexStreamFailed ? `${message}。${hint}` : message);
  if (codexStreamFailed && !codexHttpProvider) timeoutErr.nonRetryable = true;
  return timeoutErr;
}

// @section build_cli_turn_args | 构造本地CLI单轮调用参数列表
export function buildCliTurnArgs({
  cli = "claude",
  validatedModel = "",
  mode = "fast",
  forceLowEffort = false,
  useStreamJson = false,
  codexHttpProvider = "",
  needsWinShell = false,
  useStdin = true,
  combined = ""
} = {}) {
  const safeModel = validatedModel && validatedModel !== "default" ? validatedModel : "";
  const effort = (forceLowEffort || mode === "fast") ? "low" : "high";
  if (cli === "claude") {
    return [
      "-p",
      ...(useStreamJson
        ? ["--output-format", "stream-json", "--verbose", "--include-partial-messages"]
        : ["--output-format", "text"]),
      "--tools", needsWinShell ? '""' : "",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--disable-slash-commands",
      "--effort", effort,
      ...(safeModel ? ["--model", safeModel] : [])
    ];
  }
  if (cli === "codex") {
    const safeProvider = parseCodexHttpProvider(codexHttpProvider);
    return [
      "exec",
      ...(safeProvider
        ? ["-c", `model_providers.${safeProvider}.supports_websockets=false`]
        : []),
      "-"
    ];
  }
  return useStdin ? ["-p", needsWinShell ? '""' : ""] : ["-p", combined];
}

// @section spawn_single_cli_turn | 启动单轮本地CLI子进程并支持流式追踪
export function spawnSingleCliTurn(
  cfg,
  system,
  messages,
  {
    cli = "claude",
    validatedModel = "",
    mode = "fast",
    timeoutMs = 150000,
    onProgress = null,
    signal = null,
    handoffSignal = null,
    allowThinkingHandoff = true,
    forceLowEffort = false,
    useStreamJson = false,
    maxThinkingChars = null,
    maxThinkingMs = null,
    secrets = []
  } = {}
) {
  const redact = text => sanitizeErrorText(text, secrets);
  const combined = [
    `[SYSTEM]\n${system}`,
    ...messages.map(m => `[${m.role.toUpperCase()}]\n${m.content}`)
  ].join("\n\n");

  const codexHttpProvider = cli === "codex" ? parseCodexHttpProvider(cfg.codexHttpProvider) : "";

  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(makeCancelledError()); return; }
    if (allowThinkingHandoff && handoffSignal?.aborted) {
      resolve({
        content: "",
        thinkingText: "",
        reasoningLen: 0,
        finishReason: "thinking_handoff",
        handoffReason: "manual"
      });
      return;
    }
    const resolvedBin = findLocalCliPath(cli) || cli;
    const needsWinShell = IS_WIN && !/\.(exe|com)$/i.test(resolvedBin);
    const spawnCmd = needsWinShell ? cli : resolvedBin;
    const useStdin = cli === "claude" || cli === "codex" || (cli === "gemini" && IS_WIN);
    const args = buildCliTurnArgs({
      cli,
      validatedModel,
      mode,
      forceLowEffort,
      useStreamJson,
      codexHttpProvider,
      needsWinShell,
      useStdin,
      combined
    });

    const child = spawn(spawnCmd, args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: needsWinShell,
      detached: !IS_WIN,
      windowsHide: true
    });

    let rawStdout = "";
    let lineBuf = "";
    let stderr = "";
    let content = "";
    let thinkingText = "";
    let pendingThinkingDelta = "";
    let pendingCodeDelta = "";
    let reasoningLen = 0;
    let thinkingStartMs = 0;
    let sawStreamDelta = false;
    let assistantThinkingCursor = 0;
    let assistantContentCursor = 0;
    let resultFallbackText = "";
    let totalStdoutBytes = 0;
    let settled = false;
    let lastEmitMs = 0;
    let timer = null;

    const killChild = () => {
      if (IS_WIN && child.pid) {
        try { spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch {}
        try { child.kill(); } catch {}
      } else if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch {
          try { child.kill("SIGKILL"); } catch {}
        }
      } else {
        try { child.kill("SIGKILL"); } catch {}
      }
    };

    const flushCliProgress = (force = false) => {
      if (typeof onProgress !== "function") return;
      const now = Date.now();
      const pendingSize = pendingThinkingDelta.length + pendingCodeDelta.length;
      if (!force && now - lastEmitMs < 200 && pendingSize < 240) return;
      if (!pendingSize && !force) return;
      lastEmitMs = now;
      const tDelta = pendingThinkingDelta ? redact(pendingThinkingDelta) : "";
      const cDelta = pendingCodeDelta ? redact(pendingCodeDelta) : "";
      pendingThinkingDelta = "";
      pendingCodeDelta = "";
      if (content.length > 0 || cDelta) {
        onProgress({
          stage: "streaming",
          chars: content.length,
          reasoningChars: reasoningLen,
          ...(tDelta ? { thinkingDelta: tDelta } : {}),
          ...(cDelta ? { codeDelta: cDelta } : {})
        });
      } else if (reasoningLen > 0 || tDelta) {
        onProgress({
          stage: "thinking",
          chars: reasoningLen,
          ...(tDelta ? { thinkingDelta: tDelta } : {})
        });
      }
    };

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener?.("abort", onAbort);
      handoffSignal?.removeEventListener?.("abort", onManualHandoff);
    };

    const triggerHandoff = reason => {
      if (settled) return;
      settled = true;
      flushCliProgress(true);
      cleanup();
      killChild();
      resolve({
        content: "",
        thinkingText: redact(thinkingText),
        reasoningLen,
        finishReason: "thinking_handoff",
        handoffReason: reason
      });
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      flushCliProgress(true);
      cleanup();
      killChild();
      reject(makeCancelledError());
    };

    const onManualHandoff = () => {
      if (!allowThinkingHandoff || content.trim().length > 0) return;
      triggerHandoff("manual");
    };

    signal?.addEventListener?.("abort", onAbort, { once: true });
    if (allowThinkingHandoff && handoffSignal) {
      if (handoffSignal.aborted) {
        triggerHandoff("manual");
        return;
      }
      handoffSignal.addEventListener("abort", onManualHandoff, { once: true });
    }

    timer = setTimeout(() => {
      if (settled) return;
      flushCliProgress(true);
      if (content.trim().length >= 160) {
        settled = true;
        cleanup();
        killChild();
        resolve({ content, thinkingText: redact(thinkingText), reasoningLen, finishReason: "length", salvagedTimeout: true });
        return;
      }
      if (allowThinkingHandoff && thinkingText.trim().length >= 400) {
        triggerHandoff("timeout_salvage");
        return;
      }
      settled = true;
      cleanup();
      killChild();
      reject(formatCliTimeoutError(cli, timeoutMs, stderr, codexHttpProvider, secrets));
    }, timeoutMs);

    const failOutputLimit = msg => {
      if (settled) return;
      settled = true;
      cleanup();
      killChild();
      reject(new Error(msg));
    };

    const parseStreamJsonLine = line => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("{")) return;
      let ev = null;
      try { ev = JSON.parse(trimmed); } catch { return; }

      if (ev?.type === "stream_event" && ev.event) {
        const se = ev.event;
        if (se.type === "content_block_delta") {
          const d = se.delta || {};
          if (d.type === "thinking_delta" && typeof d.thinking === "string" && d.thinking.length > 0) {
            sawStreamDelta = true;
            if (!thinkingStartMs) thinkingStartMs = Date.now();
            reasoningLen += d.thinking.length;
            thinkingText = appendThinkingCap(thinkingText, d.thinking);
            pendingThinkingDelta = appendThinkingCap(pendingThinkingDelta, d.thinking, MAX_THINKING_BUFFER_CHARS);
          } else if (d.type === "text_delta" && typeof d.text === "string" && d.text.length > 0) {
            sawStreamDelta = true;
            content += d.text;
            if (content.length > MAX_STREAM_CONTENT_CHARS) {
              failOutputLimit(`本机 ${cli} CLI 输出超过安全长度上限`);
              return;
            }
            pendingCodeDelta = appendThinkingCap(pendingCodeDelta, d.text, MAX_RESUME_CODE_CHARS);
          }
          flushCliProgress(false);
        } else if (se.type === "content_block_start" && se.content_block) {
          const cb = se.content_block;
          if (cb.type === "thinking" && typeof cb.thinking === "string" && cb.thinking.length > 0) {
            sawStreamDelta = true;
            if (!thinkingStartMs) thinkingStartMs = Date.now();
            reasoningLen += cb.thinking.length;
            thinkingText = appendThinkingCap(thinkingText, cb.thinking);
            pendingThinkingDelta = appendThinkingCap(pendingThinkingDelta, cb.thinking, MAX_THINKING_BUFFER_CHARS);
            flushCliProgress(false);
          } else if (cb.type === "text" && typeof cb.text === "string" && cb.text.length > 0) {
            sawStreamDelta = true;
            content += cb.text;
            if (content.length > MAX_STREAM_CONTENT_CHARS) {
              failOutputLimit(`本机 ${cli} CLI 输出超过安全长度上限`);
              return;
            }
            pendingCodeDelta = appendThinkingCap(pendingCodeDelta, cb.text, MAX_RESUME_CODE_CHARS);
            flushCliProgress(false);
          }
        }
      } else if (ev?.type === "assistant" && Array.isArray(ev.message?.content) && !sawStreamDelta) {
        let rawThinking = "";
        let rawContent = "";
        for (const blk of ev.message.content) {
          if (!blk || typeof blk !== "object") continue;
          if (blk.type === "thinking" && typeof blk.thinking === "string") rawThinking += blk.thinking;
          else if (blk.type === "text" && typeof blk.text === "string") rawContent += blk.text;
        }
        if (rawThinking.length > assistantThinkingCursor) {
          const diff = rawThinking.slice(assistantThinkingCursor);
          assistantThinkingCursor = rawThinking.length;
          if (!thinkingStartMs) thinkingStartMs = Date.now();
          thinkingText = appendThinkingCap(thinkingText, diff);
          reasoningLen += diff.length;
          pendingThinkingDelta = appendThinkingCap(pendingThinkingDelta, diff, MAX_THINKING_BUFFER_CHARS);
        }
        if (rawContent.length > assistantContentCursor) {
          const diff = rawContent.slice(assistantContentCursor);
          assistantContentCursor = rawContent.length;
          content += diff;
          if (content.length > MAX_STREAM_CONTENT_CHARS) {
            failOutputLimit(`本机 ${cli} CLI 输出超过安全长度上限`);
            return;
          }
          pendingCodeDelta = appendThinkingCap(pendingCodeDelta, diff, MAX_RESUME_CODE_CHARS);
        }
        flushCliProgress(false);
      } else if (ev?.type === "result" && typeof ev.result === "string" && ev.result.trim()) {
        resultFallbackText = ev.result.slice(0, MAX_STREAM_CONTENT_CHARS);
      }

      if (
        allowThinkingHandoff &&
        shouldTriggerThinkingHandoff({
          mode,
          contentLen: content.length,
          reasoningLen,
          thinkingStartMs,
          nowMs: Date.now(),
          maxThinkingChars,
          maxThinkingMs
        })
      ) {
        triggerHandoff("auto_budget");
      }
    };

    child.stdin.on("error", () => {});
    child.stdout.on("data", d => {
      if (settled) return;
      const chunk = d.toString("utf8");
      totalStdoutBytes += chunk.length;
      if (totalStdoutBytes > MAX_CLI_STDOUT_CHARS) {
        failOutputLimit(`本机 ${cli} CLI 输出超过 2MB 安全上限`);
        return;
      }
      if (useStreamJson) {
        lineBuf += chunk;
        if (lineBuf.length > MAX_STREAM_BUF_CHARS) {
          failOutputLimit(`本机 ${cli} CLI 流式单行缓冲超过安全上限`);
          return;
        }
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() ?? "";
        for (const ln of lines) {
          if (settled) break;
          parseStreamJsonLine(ln);
        }
      } else {
        rawStdout += chunk;
        content = rawStdout;
        pendingCodeDelta = appendThinkingCap(pendingCodeDelta, chunk, MAX_RESUME_CODE_CHARS);
        flushCliProgress(false);
      }
    });
    child.stderr.on("data", d => {
      if (settled) return;
      const chunk = d.toString("utf8");
      stderr = (stderr + chunk.slice(-MAX_CLI_STDERR_CHARS)).slice(-MAX_CLI_STDERR_CHARS);
    });
    child.on("error", err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`启动 ${cli} 失败: ${sanitizeErrorText(err.message, secrets)}`));
    });
    child.on("close", code => {
      if (settled) return;
      if (useStreamJson && lineBuf.trim()) parseStreamJsonLine(lineBuf);
      if (settled) return;
      flushCliProgress(true);
      settled = true;
      cleanup();
      const out = (content || resultFallbackText || rawStdout).trim();
      if (code !== 0) {
        const err = new Error(formatCliFailureMessage(cli, code, stderr, out, secrets));
        err.cliStderr = sanitizeErrorText(stderr, secrets);
        reject(err);
      } else if (!out) {
        reject(new Error(`${cli} 返回为空（请确认服务具备网络权限且 ${cli} 已登录）`));
      } else {
        resolve({ content: out, thinkingText: redact(thinkingText), reasoningLen, finishReason: "stop" });
      }
    });
    if (useStdin) {
      child.stdin.write(combined, "utf8");
      child.stdin.end();
    } else {
      child.stdin.end();
    }
  });
}

async function callLocalCli(
  cfg,
  system,
  messages,
  {
    mode = "fast",
    timeoutMs = 150000,
    onProgress,
    signal = null,
    handoffSignal = null,
    forceDisableThinking = false,
    isProbe = false,
    maxThinkingChars = null,
    maxThinkingMs = null
  } = {}
) {
  throwIfAborted(signal);
  const cli = validateCliTool(cfg.cliTool || "claude");
  const validatedModel = validateCliModel(cfg.cliModel);
  // Direct streaming HTTP channel when ~/.claude/settings.json points to a third-party Anthropic-compatible or DeepSeek endpoint
  if (cli === "claude") {
    const direct = readClaudeDirectChannel({ ...cfg, cliModel: validatedModel }, mode);
    if (direct?.kind === "anthropic") {
      return await callAnthropicCompatible(direct, system, messages, {
        mode,
        maxTokensOverride: isProbe ? 64 : null,
        allowContinue: !isProbe,
        onProgress,
        signal,
        handoffSignal,
        forceDisableThinking,
        maxThinkingChars,
        maxThinkingMs,
        timeoutMs
      });
    }
    if (direct?.kind === "openai") {
      try {
        return await callOpenAiCompatible(direct, system, messages, {
          mode,
          maxTokensOverride: isProbe ? 64 : null,
          allowContinue: !isProbe,
          onProgress,
          signal,
          handoffSignal,
          forceDisableThinking,
          maxThinkingChars,
          maxThinkingMs,
          timeoutMs
        });
      } catch (err) {
        if (err?.code === "CANCELLED" || signal?.aborted) throw err;
        // If deep reasoner exhausts reasoning budget and returns empty content, gracefully fallback to deepseek-chat with deep prompt
        if (mode === "deep" && /额度|为空|截断/.test(err.message)) {
          return callOpenAiCompatible({ ...direct, model: "deepseek-chat" }, system, messages, {
            mode,
            onProgress,
            signal,
            forceDisableThinking: true,
            timeoutMs
          });
        }
        throw err;
      }
    }
  }

  const useStreamJson = cli === "claude" && !isProbe;
  const secrets = [cfg.apiKey, cfg.anthropicApiKey].filter(Boolean);
  let turn;
  try {
    turn = await spawnSingleCliTurn(cfg, system, messages, {
      cli,
      validatedModel,
      mode,
      timeoutMs,
      onProgress,
      signal,
      handoffSignal: forceDisableThinking ? null : handoffSignal,
      allowThinkingHandoff: !forceDisableThinking && useStreamJson,
      forceLowEffort: forceDisableThinking,
      useStreamJson,
      maxThinkingChars,
      maxThinkingMs,
      secrets
    });
  } catch (err) {
    // Graceful fallback if an older claude CLI version lacks --include-partial-messages / stream-json
    if (useStreamJson && /unknown option|include-partial-messages|stream-json/i.test(String(err?.cliStderr || err?.message || ""))) {
      turn = await spawnSingleCliTurn(cfg, system, messages, {
        cli,
        validatedModel,
        mode,
        timeoutMs,
        onProgress,
        signal,
        allowThinkingHandoff: false,
        forceLowEffort: forceDisableThinking,
        useStreamJson: false,
        secrets
      });
    } else {
      throw err;
    }
  }

  if (turn.finishReason === "thinking_handoff") {
    onProgress?.({
      stage: "handoff",
      chars: turn.reasoningLen || turn.thinkingText?.length || 0,
      handoffReason: turn.handoffReason || "auto_budget"
    });
    const workingMsgs = [...messages];
    const handoffText = buildThinkingHandoffMessage(turn.thinkingText);
    const lastMsg = workingMsgs[workingMsgs.length - 1];
    if (lastMsg?.role === "user") {
      workingMsgs[workingMsgs.length - 1] = { role: "user", content: `${lastMsg.content}\n\n${handoffText}` };
    } else {
      workingMsgs.push({ role: "user", content: handoffText });
    }
    const followUp = await spawnSingleCliTurn(cfg, system, workingMsgs, {
      cli,
      validatedModel,
      mode: "fast",
      timeoutMs,
      onProgress,
      signal,
      allowThinkingHandoff: false,
      forceLowEffort: true,
      useStreamJson,
      secrets
    });
    return followUp.content;
  }

  return turn.content;
}

async function invokeModel(cfg, system, messages, opts = {}) {
  if (cfg.provider === "cli") return callLocalCli(cfg, system, messages, opts);
  if (cfg.provider === "anthropic") return callAnthropicCompatible(cfg, system, messages, opts);
  return callOpenAiCompatible(cfg, system, messages, opts);
}

/**
 * Live end-to-end connectivity probe for CLI / OpenAI-compatible / Anthropic-compatible channels.
 * Accepts unsaved form drafts (falls back to saved API key when key input is omitted or masked).
 */
export async function testAiConnection(draftPatch = {}, { signal = null } = {}) {
  const saved = readAiConfig();
  const cleanDraft = (draftPatch && typeof draftPatch === "object" && !Array.isArray(draftPatch))
    ? { ...draftPatch }
    : {};
  if (!cleanDraft.apiKey || cleanDraft.apiKey === "••••••••") delete cleanDraft.apiKey;
  if (!cleanDraft.anthropicApiKey || cleanDraft.anthropicApiKey === "••••••••") delete cleanDraft.anthropicApiKey;

  const cfg = {
    ...saved,
    ...cleanDraft,
    provider: ["cli", "openai", "anthropic"].includes(cleanDraft.provider) ? cleanDraft.provider : saved.provider
  };

  const t0 = Date.now();
  const probeSystem = "You are a connectivity probe. Reply with OK only.";
  const probeMessages = [{ role: "user", content: "Ping. Reply OK." }];
  let directSecrets = [];

  try {
    if (cfg.provider === "openai") {
      const endpoint = assertValidHttpUrl(normalizeChatCompletionsUrl(cfg.baseUrl), "OpenAI baseUrl");
      const turn = await singleOpenAiChatTurn(cfg, probeSystem, probeMessages, {
        mode: "fast",
        maxTokensOverride: 64,
        timeoutMs: 25000,
        maxNetTries: 1,
        signal
      });
      const reply = (turn.content || "").trim().slice(0, 80) || "(已连接)";
      return {
        ok: true,
        provider: "openai",
        model: cfg.model,
        endpoint: sanitizeUrlForDisplay(endpoint),
        latencyMs: Date.now() - t0,
        reply
      };
    }

    if (cfg.provider === "anthropic") {
      const endpoint = assertValidHttpUrl(normalizeAnthropicMessagesUrl(cfg.anthropicBaseUrl), "Anthropic baseUrl");
      const turn = await singleAnthropicTurn(cfg, probeSystem, probeMessages, {
        mode: "fast",
        maxTokensOverride: 64,
        timeoutMs: 25000,
        maxNetTries: 1,
        signal
      });
      const reply = (turn.content || "").trim().slice(0, 80) || "(已连接)";
      return {
        ok: true,
        provider: "anthropic",
        model: turn.model || cfg.anthropicModel,
        endpoint: sanitizeUrlForDisplay(endpoint),
        latencyMs: Date.now() - t0,
        reply
      };
    }

    // Local CLI probe
    const cliTool = validateCliTool(cfg.cliTool || "claude");
    const safeModel = validateCliModel(cfg.cliModel);
    if (cliTool === "codex") {
      parseCodexHttpProvider(cfg.codexHttpProvider);
    }
    const directClaude = cliTool === "claude" ? readClaudeDirectChannel({ ...cfg, cliModel: safeModel }, "fast") : null;
    if (directClaude?.kind === "anthropic") {
      directSecrets = [directClaude.anthropicApiKey];
      const endpoint = assertValidHttpUrl(normalizeAnthropicMessagesUrl(directClaude.anthropicBaseUrl), "Anthropic baseUrl");
      const turn = await singleAnthropicTurn(directClaude, probeSystem, probeMessages, {
        mode: "fast",
        maxTokensOverride: 64,
        timeoutMs: 25000,
        maxNetTries: 1,
        signal
      });
      return {
        ok: true,
        provider: "cli",
        cliTool,
        model: directClaude.label,
        endpoint: sanitizeUrlForDisplay(endpoint),
        latencyMs: Date.now() - t0,
        reply: (turn.content || "").trim().slice(0, 80) || "OK"
      };
    }
    if (directClaude?.kind === "openai") {
      directSecrets = [directClaude.apiKey];
      const endpoint = assertValidHttpUrl(normalizeChatCompletionsUrl(directClaude.baseUrl), "OpenAI baseUrl");
      const turn = await singleOpenAiChatTurn(directClaude, probeSystem, probeMessages, {
        mode: "fast",
        maxTokensOverride: 64,
        timeoutMs: 25000,
        maxNetTries: 1,
        signal
      });
      return {
        ok: true,
        provider: "cli",
        cliTool,
        model: directClaude.label,
        endpoint: sanitizeUrlForDisplay(endpoint),
        latencyMs: Date.now() - t0,
        reply: (turn.content || "").trim().slice(0, 80) || "OK"
      };
    }

    const cliPath = findLocalCliPath(cliTool);
    if (!cliPath) {
      return {
        ok: false,
        provider: "cli",
        cliTool,
        latencyMs: Date.now() - t0,
        error: `未在本机检测到 ${cliTool}，可先安装（npm run setup -- --install-cli=${cliTool}）或切换为 OpenAI / Anthropic API`
      };
    }
    const out = await callLocalCli({ ...cfg, cliTool, cliModel: safeModel }, probeSystem, probeMessages, {
      mode: "fast",
      timeoutMs: 35000,
      isProbe: true,
      signal
    });
    return {
      ok: true,
      provider: "cli",
      cliTool,
      cliPath,
      model: cliTool === "codex" ? "default" : (safeModel || "sonnet"),
      endpoint: cliPath,
      latencyMs: Date.now() - t0,
      reply: String(out || "").trim().slice(0, 80) || "OK"
    };
  } catch (err) {
    const safeEndpoint = cfg.provider === "anthropic"
      ? sanitizeUrlForDisplay(normalizeAnthropicMessagesUrl(cfg.anthropicBaseUrl))
      : (cfg.provider === "openai"
          ? sanitizeUrlForDisplay(normalizeChatCompletionsUrl(cfg.baseUrl))
          : (ALLOWED_CLI_TOOLS.has(cfg.cliTool) ? (findLocalCliPath(cfg.cliTool) || cfg.cliTool) : String(cfg.cliTool || "")));
    return {
      ok: false,
      provider: cfg.provider,
      model: cfg.provider === "anthropic" ? cfg.anthropicModel : (cfg.provider === "openai" ? cfg.model : cfg.cliTool),
      endpoint: safeEndpoint,
      latencyMs: Date.now() - t0,
      error: sanitizeErrorText(extractErrorMessage(err, "连接测试失败"), [cfg.apiKey, cfg.anthropicApiKey, ...directSecrets])
    };
  }
}

async function locateEditSections(cfg, sections, userPrompt, { customAudio = false, signal = null } = {}) {
  throwIfAborted(signal);
  const outline = formatOutline(sections);
  const validIds = new Set(sections.map(s => s.id));
  const sys = `You are a code locator for a pixel VFX JS module.
Given the file's structural outline and the user's edit request, select ONLY the minimal section IDs that need to be read/modified.
Return ONLY valid JSON:
{"sectionIds":["id1","id2"],"needAudio":false}
Rules:
- Pick 1 to 5 section IDs from the outline that directly relate to the request.
- NEVER select audioFx sections unless the user mentions sound/audio OR customAudio is requested.
- If the request changes a visual element drawn by a helper function (e.g. fn:drawArray) AND its call site in draw(), include both.`;
  const usr = `customAudio=${customAudio}\nUser edit request: ${userPrompt}\n\nFile outline:\n${outline}`;
  try {
    const raw = await invokeModel(cfg, sys, [{ role: "user", content: usr }], { mode: "fast", maxTokensOverride: 2048, allowContinue: false, signal });
    const parsed = JSON.parse(extractCodeBlock(raw));
    const picked = (Array.isArray(parsed?.sectionIds) ? parsed.sectionIds : []).filter(id => validIds.has(id));
    if (picked.length) {
      return { sectionIds: picked.slice(0, 6), needAudio: Boolean(parsed?.needAudio) || customAudio };
    }
  } catch (err) {
    if (err?.code === "CANCELLED" || signal?.aborted) throw err;
  }
  // Safe fallback: pick all non-audioFx sections if visual, or audioFx if customAudio
  const fallback = sections
    .filter(s => (customAudio ? true : s.kind !== "audioFx"))
    .slice(0, 6)
    .map(s => s.id);
  return { sectionIds: fallback, needAudio: customAudio };
}

// @section active_model_label | 返回当前激活生成通道的可读模型名称
export function activeModelLabel(cfg, mode = "fast") {
  if (cfg.provider === "cli") {
    const cli = cfg.cliTool || "claude";
    if (cli === "claude") {
      const direct = readClaudeDirectChannel(cfg, mode);
      if (direct?.label) return direct.label;
    }
    return `${cli} CLI`;
  }
  if (cfg.provider === "anthropic") return cfg.anthropicModel || "Anthropic";
  return cfg.model || "OpenAI";
}

// @section collect_cfg_secrets | 收集当前配置及直连通道中的敏感密钥供脱敏使用
function collectConfigSecrets(cfg, mode = "fast") {
  const out = [];
  if (cfg?.apiKey) out.push(cfg.apiKey);
  if (cfg?.anthropicApiKey) out.push(cfg.anthropicApiKey);
  if (cfg?.provider === "cli" && (cfg?.cliTool || "claude") === "claude") {
    const direct = readClaudeDirectChannel(cfg, mode);
    if (direct?.apiKey) out.push(direct.apiKey);
    if (direct?.anthropicApiKey) out.push(direct.anthropicApiKey);
  }
  return out;
}

function makeProgressEmitter(onProgress, cfg, mode, runTrace = null, secrets = []) {
  const model = activeModelLabel(cfg, mode);
  const modeTag = mode === "deep" ? "深度" : "快速";
  const redact = text => sanitizeErrorText(text, secrets);
  return ev => {
    const safeThinkingDelta = typeof ev.thinkingDelta === "string" && ev.thinkingDelta.length > 0
      ? redact(ev.thinkingDelta)
      : "";
    const safeCodeDelta = typeof ev.codeDelta === "string" && ev.codeDelta.length > 0
      ? redact(ev.codeDelta)
      : "";
    const safeReason = typeof ev.reason === "string" && ev.reason.length > 0
      ? redact(ev.reason)
      : ev.reason;
    if (runTrace) {
      if (ev.stage === "llm_wait" && ev.attempt > 1) {
        runTrace.partialCode = "";
      }
      if (safeThinkingDelta) {
        runTrace.thinkingText = appendThinkingCap(runTrace.thinkingText, safeThinkingDelta, MAX_THINKING_BUFFER_CHARS);
      }
      if (safeCodeDelta) {
        runTrace.partialCode = appendThinkingCap(runTrace.partialCode, safeCodeDelta, MAX_RESUME_CODE_CHARS);
      }
    }
    if (typeof onProgress !== "function") return;
    let text = ev.text ? redact(ev.text) : "";
    if (!text) {
      if (ev.stage === "locate") text = `[${modeTag}] 正在索引并定位待修改代码区块 (${model})...`;
      else if (ev.stage === "llm_wait") {
        const tryStr = ev.attempt > 1 ? ` · 第 ${ev.attempt}/3 次` : "";
        text = `[${modeTag}] 等待 ${model} 响应${tryStr}...`;
      } else if (ev.stage === "thinking") {
        text = `[${modeTag}] ${model} 思考中 (${ev.chars} 字符)...`;
      } else if (ev.stage === "handoff") {
        if (ev.handoffReason === "manual") {
          text = `[${modeTag}] 已手动结束思考 (${ev.chars || 0} 字符)，正在直接生成代码...`;
        } else if (ev.handoffReason === "resume") {
          text = `[${modeTag}] 已载入已有思考方案 (${ev.chars || 0} 字符)，跳过思考直接生成代码...`;
        } else if (ev.handoffReason === "timeout_salvage") {
          text = `[${modeTag}] 思考耗时较长，已保留方案 (${ev.chars || 0} 字符) 并切入代码生成...`;
        } else {
          text = `[${modeTag}] 已保留思考方案 (${ev.chars || 0} 字符)，正在直接生成代码...`;
        }
      } else if (ev.stage === "streaming") {
        text = `[${modeTag}] 正在接收代码 (${ev.chars} 字符)...`;
      } else if (ev.stage === "continue") {
        text = `[${modeTag}] 输出触达上限，自动续写 (第 ${ev.round} 轮)...`;
      } else if (ev.stage === "safety") {
        text = `[${modeTag}] 正在静态安全检查...`;
      } else if (ev.stage === "sandbox") {
        text = `[${modeTag}] 正在沙箱实跑 5 帧验收...`;
      } else if (ev.stage === "retry") {
        text = `[${modeTag}] 第 ${ev.attempt} 次未通过 (${String(safeReason || "").slice(0, 36)})，自动重试...`;
      }
    }
    const payload = {
      ...ev,
      ...(safeThinkingDelta ? { thinkingDelta: safeThinkingDelta } : {}),
      ...(safeCodeDelta ? { codeDelta: safeCodeDelta } : {}),
      ...(safeReason !== undefined ? { reason: safeReason } : {}),
      model,
      text
    };
    try { onProgress(payload); } catch {}
  };
}

// @section run_surgical_edit | 执行聚焦区块定位与补丁式增量编辑生成流程
async function runSurgicalEdit({
  cfg,
  kind,
  uniqueId,
  existingCode,
  prompt,
  mode = "fast",
  customAudio = false,
  sketchContext = null,
  resumeThinking = "",
  resumeCode = "",
  onProgress = null,
  signal = null,
  handoffSignal = null
}) {
  const secrets = collectConfigSecrets(cfg, mode);
  const initialThinking = sanitizeErrorText(String(resumeThinking || "").trim(), secrets).slice(0, MAX_RESUME_THINKING);
  const initialCode = sanitizeErrorText(String(resumeCode || "").trim(), secrets).slice(0, MAX_RESUME_CODE);
  const hasResume = Boolean(initialThinking || initialCode);
  const runTrace = {
    thinkingText: initialThinking,
    partialCode: initialCode,
    model: activeModelLabel(cfg, mode),
    mode,
    targetKind: kind
  };
  const buildResumeDraft = () => (
    (runTrace.thinkingText.trim() || runTrace.partialCode.trim())
      ? {
          thinkingText: sanitizeErrorText(runTrace.thinkingText.trim(), secrets),
          partialCode: sanitizeErrorText(runTrace.partialCode.trim(), secrets),
          model: runTrace.model,
          mode,
          targetKind: kind,
          prompt
        }
      : null
  );
  if (signal?.aborted) return { ok: false, cancelled: true, error: "已取消生成", resumeDraft: buildResumeDraft() };
  const tStart = Date.now();
  let llmMs = 0;
  let sandboxMs = 0;
  const emit = makeProgressEmitter(onProgress, cfg, mode, runTrace, secrets);
  const sections = indexModuleSections(existingCode);
  const lineCount = existingCode.split(/\r?\n/).length;

  let selectedIds = sections.map(s => s.id);
  let needAudio = customAudio;
  let focusedSource = existingCode;

  if (lineCount > 160 && sections.length > 3) {
    emit({ stage: "locate" });
    try {
      const loc = await locateEditSections(cfg, sections, prompt, { customAudio, signal });
      selectedIds = loc.sectionIds;
      needAudio = loc.needAudio || selectedIds.some(id => id.startsWith("audioFx"));
    } catch (err) {
      if (err?.code === "CANCELLED" || signal?.aborted) return { ok: false, cancelled: true, error: "已取消生成", resumeDraft: buildResumeDraft() };
    }
    // If customAudio is requested on a file that doesn't have audioFx yet, include the tail of export default
    if (customAudio && !sections.some(s => s.kind === "audioFx")) {
      const lastSec = sections[sections.length - 1];
      if (lastSec && !selectedIds.includes(lastSec.id)) selectedIds.push(lastSec.id);
    }
    focusedSource = extractFocusedContext(existingCode, sections, selectedIds);
  } else {
    needAudio = customAudio || /音效|声音|audio/i.test(prompt);
  }

  const compactApi = `IndexSurface API (128x128 white-box lv 0..6, 1=dark rim/core, 2..4=volume, 5..6=hot):
- surf.put(x,y,lv,fx,fy), surf.putBehind(x,y,lv), surf.disk(cx,cy,r,lv,fx,fy), surf.line(x0,y0,x1,y1,lv)
- surf.poly(pts, lvOrFn, fx, fy): scanline polygon fill
- surf.quadRibbon(p0,p1,p2, w0,w1,w2, lvEdge,lvMid,lvCore, fx,fy): dense gap-free Bezier ribbon
- surf.ring(cx,cy,rx,ry, width, lvCore,lvMid,lvEdge, wobbleFn): dense gap-free elliptical shockwave ring
- surf.glint(cx,cy,ax,ay), surf.addLight(x,y,r,amount), surf.applySymmetry({mirrorX,mirrorY,radialSymmetry}), surf.addDarkRim(minLv=2) (call at END of draw)
Math: clamp, lerp, smoothstep(t or a,b,x), easeOutCubic, easeInOutCubic, fbm2, noise2, hash2, mulberry32, BAYER4. NEVER use Math.random().`;

  const audioNote = needAudio
    ? `\nAUDIO DSP RULES (when editing/adding audioFx(L, R, ctx)):
- L, R are Float32Array(Math.floor(ctx.sr * ctx.durationSec)); ctx = { sr:44100, durationSec, impacts:[{t,strength,pan}], peakSec, env, seed, rng, params }.
- No raw white-noise hiss (use smoothed pink/brown noise or modal sine clusters), align bursts to ctx.impacts/ctx.peakSec, deterministic ctx.rng(), peak ~0.3..0.85, zero NaN.`
    : "";

  const deepNote = mode === "deep"
    ? "\nDEEP MODE: Think concisely (<800 words) to design crisp, dramatic pixel silhouettes using surf.poly/quadRibbon/ring/glint before outputting patches."
    : "";

  const system = `You are an elite pixel-art game VFX engineer performing a SURGICAL EDIT on an existing ES Module plugin (id="${uniqueId}", kind="${kind}").
${compactApi}${audioNote}${deepNote}

OUTPUT FORMAT (CRITICAL):
- Output ONLY one or more SEARCH/REPLACE patch blocks in this exact format (NO full-file rewrite, NO explanation text):
<<<SEARCH
exact lines from the existing file to replace
===
replacement lines
>>>
- Every SEARCH block MUST match verbatim lines present in the provided code excerpt (including indentation).
- Do NOT include omitted placeholder comments (\`// ... [L... omitted] ...\`) inside SEARCH or REPLACE.
- When adding any new helper function or logical phase, label it with a 1-line \`// @section <id> | <简略中文描述>\` anchor so future edits stay easy to locate.
- Keep id strictly equal to "${uniqueId}". Only import from "/sdk/core/{math,bezier,timeline,ribbon,index-surface}.js".`;

  const sketchRef = formatSketchBlueprint(sketchContext);
  const baseEditContent = `以下是已精准定位的相关代码片段（总计 ${lineCount} 行，无关段落已折叠保留原样）：\n\`\`\`js\n${focusedSource}\n\`\`\`\n\n${sketchRef ? `当前画板多曲线参考蓝图：\n${sketchRef}\n\n` : ""}用户修改意见：${prompt}\n请输出精准的 <<<SEARCH ... === ... >>> 补丁块完成修改。`;
  const messages = [{
    role: "user",
    content: hasResume ? `${baseEditContent}\n\n${buildThinkingHandoffMessage(initialThinking, initialCode)}` : baseEditContent
  }];
  if (hasResume) {
    emit({ stage: "handoff", chars: initialThinking.length + initialCode.length, handoffReason: "resume" });
  }

  let lastError = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (signal?.aborted) return { ok: false, cancelled: true, error: "已取消生成", resumeDraft: buildResumeDraft() };
    let raw = "";
    const tLlm = Date.now();
    emit({ stage: "llm_wait", attempt });
    try {
      raw = await invokeModel(cfg, system, messages, {
        mode,
        onProgress: ev => emit({ ...ev, attempt }),
        signal,
        handoffSignal: hasResume ? null : handoffSignal,
        forceDisableThinking: hasResume || attempt > 1
      });
      llmMs += Date.now() - tLlm;
    } catch (err) {
      llmMs += Date.now() - tLlm;
      if (err?.code === "CANCELLED" || signal?.aborted) return { ok: false, cancelled: true, error: "已取消生成", resumeDraft: buildResumeDraft() };
      const safeErrMsg = sanitizeErrorText(extractErrorMessage(err, "资产生成失败"), secrets);
      if (err?.nonRetryable) return { ok: false, error: safeErrMsg, resumeDraft: buildResumeDraft() };
      lastError = safeErrMsg;
      if (attempt < 3) {
        emit({ stage: "retry", attempt, reason: lastError });
        if (err?.code === "REASONING_EXHAUSTED" || err?.code === "TRUNCATED") {
          messages.splice(1);
          messages.push({
            role: "user",
            content: "Previous attempt hit token limit. Keep internal thinking ultra-brief (<200 words) and output ONLY minimal, compact <<<SEARCH ... === ... >>> patch blocks."
          });
        }
        continue;
      }
      return { ok: false, error: lastError, resumeDraft: buildResumeDraft() };
    }
    const patchRes = parseAndApplyPatches(existingCode, raw);
    if (!patchRes.ok) {
      lastError = `Patch apply failed: ${patchRes.error}`;
      emit({ stage: "retry", attempt, reason: "补丁定位未命中" });
      messages.splice(1);
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: `${lastError}\nPlease copy the exact lines from the provided excerpt into <<<SEARCH and output ONLY valid <<<SEARCH ... === ... >>> blocks.` });
      continue;
    }

    emit({ stage: "safety", attempt });
    const normalized = normalizeImportsToSdkWeb(patchRes.code);
    const safety = staticSafetyCheck(normalized);
    if (!safety.ok) {
      lastError = `Static safety check failed: ${safety.issues.join("; ")}`;
      emit({ stage: "retry", attempt, reason: safety.issues[0] || "安全校验未通过" });
      messages.splice(1);
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: `${lastError}\nPlease output corrected <<<SEARCH ... === ... >>> patch blocks.` });
      continue;
    }

    emit({ stage: "sandbox", attempt });
    const tSb = Date.now();
    const sandbox = await runSandboxTest(normalized, kind, 2500, customAudio, signal);
    sandboxMs += Date.now() - tSb;
    if (sandbox.cancelled || signal?.aborted) return { ok: false, cancelled: true, error: "已取消生成", resumeDraft: buildResumeDraft() };
    if (!sandbox.ok) {
      lastError = `Sandbox render test failed: ${sandbox.error}`;
      emit({ stage: "retry", attempt, reason: sandbox.error });
      messages.splice(1);
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: `${lastError}\nPlease fix the bug and output ONLY corrected <<<SEARCH ... === ... >>> patch blocks (against the ORIGINAL excerpt provided above).` });
      continue;
    }

    // Passed all gates -> save backup snapshot + overwrite file + update manifest
    const sketchData = sketchContext?.rawSketch || readGeneratedManifest().assets.find(a => a.kind === kind && a.id === uniqueId)?.sketchData || null;
    const entry = persistGeneratedAsset({
      kind,
      id: uniqueId,
      code: normalized,
      name: sandbox.meta.name,
      description: sandbox.meta.description || prompt.slice(0, 48),
      prompt,
      mode,
      sketchData
    });

    return {
      ok: true,
      isJson: false,
      edited: true,
      surgical: true,
      locatedSections: selectedIds,
      appliedPatches: patchRes.appliedCount,
      hasBackup: entry.hasBackup,
      mode,
      targetKind: kind,
      entry,
      meta: sandbox.meta,
      attempts: attempt,
      timing: { totalMs: Date.now() - tStart, llmMs, sandboxMs }
    };
  }

  return { ok: false, error: lastError || "Surgical edit failed after 3 attempts", resumeDraft: buildResumeDraft() };
}

// @section generate_vfx_asset | 执行完整文生特效、沙箱验收、失败重试与资产持久化管线
/**
 * Full Text-to-VFX pipeline (create new or AI-edit existing asset) with fast/deep mode & curve blueprints.
 */
export async function generateVfxAsset({
  targetKind,
  prompt,
  mode = "fast",
  customAudio = false,
  editAsset = null,
  sketchContext = null,
  regenerateWithSketch = false,
  resumeThinking = "",
  resumeCode = "",
  configOverride = null,
  onProgress = null,
  signal = null,
  handoffSignal = null
}) {
  const cfg = { ...readAiConfig(), ...(configOverride || {}) };
  const secrets = collectConfigSecrets(cfg, mode);
  const isEdit = Boolean(editAsset?.kind && editAsset?.id);
  const resolvedKind = isEdit ? editAsset.kind : targetKind;
  const uniqueId = isEdit ? editAsset.id : `ai_${resolvedKind}_${Date.now().toString(36)}`;
  const initialThinking = sanitizeErrorText(String(resumeThinking || "").trim(), secrets).slice(0, MAX_RESUME_THINKING);
  const initialCode = sanitizeErrorText(String(resumeCode || "").trim(), secrets).slice(0, MAX_RESUME_CODE);
  const hasResume = Boolean(initialThinking || initialCode);
  const runTrace = {
    thinkingText: initialThinking,
    partialCode: initialCode,
    model: activeModelLabel(cfg, mode),
    mode,
    targetKind: resolvedKind
  };
  const buildResumeDraft = () => (
    (runTrace.thinkingText.trim() || runTrace.partialCode.trim())
      ? {
          thinkingText: sanitizeErrorText(runTrace.thinkingText.trim(), secrets),
          partialCode: sanitizeErrorText(runTrace.partialCode.trim(), secrets),
          model: runTrace.model,
          mode,
          targetKind: resolvedKind,
          prompt
        }
      : null
  );
  if (signal?.aborted) return { ok: false, cancelled: true, error: "已取消生成", resumeDraft: buildResumeDraft() };
  const tStart = Date.now();
  let llmMs = 0;
  let sandboxMs = 0;
  const emit = makeProgressEmitter(onProgress, cfg, mode, runTrace, secrets);

  let prevSourceForBackup = "";
  if (isEdit) {
    const existingCode = getGeneratedModuleSource(editAsset.kind, editAsset.id) || "";
    if (!existingCode) throw new Error(`找不到要编辑的 AI 资产源码 (${editAsset.kind}/${editAsset.id})`);
    if (!regenerateWithSketch) {
      return runSurgicalEdit({
        cfg,
        kind: resolvedKind,
        uniqueId,
        existingCode,
        prompt,
        mode,
        customAudio,
        sketchContext,
        resumeThinking,
        resumeCode,
        onProgress,
        signal,
        handoffSignal
      });
    }
    prevSourceForBackup = existingCode;
  }

  const built = buildPromptForTarget(resolvedKind, prompt, uniqueId, { mode, existingCode: "", customAudio, sketchContext });

  const messages = [{
    role: "user",
    content: hasResume ? `${built.user}\n\n${buildThinkingHandoffMessage(initialThinking, initialCode)}` : built.user
  }];
  if (hasResume) {
    emit({ stage: "handoff", chars: initialThinking.length + initialCode.length, handoffReason: "resume" });
  }
  let lastError = "";

  for (let attempt = 1; attempt <= 3; attempt++) {
    if (signal?.aborted) return { ok: false, cancelled: true, error: "已取消生成", resumeDraft: buildResumeDraft() };
    let raw = "";
    const tLlm = Date.now();
    emit({ stage: "llm_wait", attempt });
    try {
      raw = await invokeModel(cfg, built.system, messages, {
        mode,
        onProgress: ev => emit({ ...ev, attempt }),
        signal,
        handoffSignal: hasResume ? null : handoffSignal,
        forceDisableThinking: hasResume || attempt > 1
      });
      llmMs += Date.now() - tLlm;
    } catch (err) {
      llmMs += Date.now() - tLlm;
      if (err?.code === "CANCELLED" || signal?.aborted) return { ok: false, cancelled: true, error: "已取消生成", resumeDraft: buildResumeDraft() };
      const safeErrMsg = sanitizeErrorText(extractErrorMessage(err, "资产生成失败"), secrets);
      if (err?.nonRetryable) return { ok: false, error: safeErrMsg, resumeDraft: buildResumeDraft() };
      lastError = safeErrMsg;
      if (attempt < 3) {
        emit({ stage: "retry", attempt, reason: lastError });
        if (err?.code === "REASONING_EXHAUSTED" || err?.code === "TRUNCATED") {
          messages.splice(1);
          messages.push({
            role: "user",
            content: built.isJson
              ? "Previous attempt hit token limit. Keep thinking ultra-brief and return ONLY compact valid JSON."
              : "Previous attempt hit token limit. Keep internal thinking ultra-brief (<250 words) and write a clean, complete JS module inside a single ```js ... ``` block."
          });
        }
        continue;
      }
      return { ok: false, error: lastError, resumeDraft: buildResumeDraft() };
    }
    const extracted = extractCodeBlock(raw);

    if (built.isJson) {
      try {
        const obj = validateGeneratedJsonPayload(resolvedKind, JSON.parse(extracted), uniqueId);
        return {
          ok: true,
          isJson: true,
          edited: isEdit,
          mode,
          targetKind: resolvedKind,
          data: obj,
          attempts: attempt,
          timing: { totalMs: Date.now() - tStart, llmMs, sandboxMs }
        };
      } catch (err) {
        lastError = `JSON parse/schema error: ${err.message}`;
        emit({ stage: "retry", attempt, reason: "JSON 格式错误" });
        messages.splice(1);
        messages.push({ role: "assistant", content: raw });
        messages.push({ role: "user", content: `The output failed validation: ${lastError}. Please return ONLY valid JSON.` });
        continue;
      }
    }

    // JS ESM plugin path: static safety check -> Node Worker 5-frame sandbox
    emit({ stage: "safety", attempt });
    const normalized = normalizeImportsToSdkWeb(extracted);
    const safety = staticSafetyCheck(normalized);
    if (!safety.ok) {
      lastError = `Static safety check failed: ${safety.issues.join("; ")}`;
      emit({ stage: "retry", attempt, reason: safety.issues[0] || "安全校验未通过" });
      messages.splice(1);
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: `${lastError}\nPlease fix and output ONLY the corrected \`\`\`js code block.` });
      continue;
    }

    emit({ stage: "sandbox", attempt });
    const tSb = Date.now();
    const sandbox = await runSandboxTest(normalized, resolvedKind, 2500, customAudio, signal);
    sandboxMs += Date.now() - tSb;
    if (sandbox.cancelled || signal?.aborted) return { ok: false, cancelled: true, error: "已取消生成", resumeDraft: buildResumeDraft() };
    if (!sandbox.ok) {
      lastError = `Sandbox render test failed: ${sandbox.error}`;
      emit({ stage: "retry", attempt, reason: sandbox.error });
      messages.splice(1);
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: `${lastError}\nPlease fix the bug and output ONLY the corrected \`\`\`js code block.` });
      continue;
    }

    // Passed all gates -> persist to projects/.generated/<kind>/<id>.js & manifest
    const assetId = isEdit ? uniqueId : (sandbox.meta.id || uniqueId);
    if (isEdit && prevSourceForBackup) {
      saveBackupSnapshot(resolvedKind, assetId, prevSourceForBackup);
    }
    const sketchData = sketchContext?.rawSketch || readGeneratedManifest().assets.find(a => a.kind === resolvedKind && a.id === assetId)?.sketchData || null;
    const entry = persistGeneratedAsset({
      kind: resolvedKind,
      id: assetId,
      code: normalized,
      name: sandbox.meta.name,
      description: sandbox.meta.description || prompt.slice(0, 48),
      prompt,
      mode,
      sketchData
    });

    return {
      ok: true,
      isJson: false,
      edited: isEdit,
      hasBackup: entry.hasBackup,
      mode,
      targetKind: resolvedKind,
      entry,
      meta: sandbox.meta,
      attempts: attempt,
      timing: { totalMs: Date.now() - tStart, llmMs, sandboxMs }
    };
  }

  return { ok: false, error: lastError || "Generation failed after 3 attempts", resumeDraft: buildResumeDraft() };
}
