/**
 * Agent-first programmatic surface for VFX Studio (Code Mode).
 *
 * Stable JSON-in / JSON-out helpers over the SDK, generator, and sandbox.
 * Importable from any Node >= 20 process, and used by the CLI + MCP server.
 *
 * Example:
 *   import * as vfx from "./vfx-studio/agent/api.mjs";
 *   const { file } = vfx.createFile({ preset: "impact", name: "雷霆坠击" });
 *   const preview = vfx.renderPreviewFile(file);
 *   const out = vfx.renderFile(file, { outDir: "out/thunder" });
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { createRegistry } from "../sdk/assets/registry.js";
import {
  ASSET_ROLE_LABELS,
  ELEMENTS,
  LAYER_NODE_TYPES,
  PIXEL_NODE_TYPES
} from "../sdk/core/categories.js";
import {
  compileVfxFile,
  createVfxFile,
  validateVfxFile,
  VFX_FILE_FORMAT
} from "../sdk/core/vfx-file.js";
import { TRAIT_STAGES } from "../sdk/core/pipeline.js";
import { MATERIALS } from "../sdk/audio/clip-audio.js";
import { renderPreview, renderToDir } from "../sdk/node/render.mjs";
import { exportVfxToMc3d } from "../sdk/mc3d/exporter.js";
import {
  generateVfxAsset,
  getGeneratedModuleSource,
  loadGeneratedAssets,
  normalizeImportsToSdkWeb,
  persistGeneratedAsset,
  readGeneratedManifest,
  runSandboxTest,
  staticSafetyCheck
} from "../ai/generator.mjs";
import { withFileLock } from "../sdk/node/catalog-lock.mjs";

const AGENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = path.resolve(AGENT_DIR, "..");
const REPO_ROOT = path.resolve(STUDIO_DIR, "..");
const SDK_DIR = path.join(STUDIO_DIR, "sdk");
const SKILL_DIR = path.join(REPO_ROOT, ".agents", "skills", "craft-pixel-vfx-composable");
const CATALOG_PATH = path.join(STUDIO_DIR, "projects", ".catalog.json");

const MAX_ID_LEN = 64;
const MAX_CODE_MODE_BYTES = 256 * 1024;
const MAX_RESUME_THINKING_CHARS = 64 * 1024;
const MAX_RESUME_CODE_CHARS = 128 * 1024;
const VALID_ID_RE = /^[a-z0-9_-]{1,64}$/i;

export const GENERATED_ASSET_KINDS = ["texture", "body", "trait", "element"];
export const PRESETS = [
  "curve", "blank", "projectile", "beam", "emitter", "status", "body", "impact", "aoe",
  "mc3d_slash", "mc3d_ink", "mc3d_beam"
];
export const CATALOG_TYPES = [
  "all", "node", "texture", "body", "trait", "element", "palette", "template", "generated", "mc_shader", "mc_postfx"
];

// @section get_paths | 返回仓库与 SDK 核心路径配置
export function getPaths() {
  return {
    repoRoot: REPO_ROOT,
    sdk: SDK_DIR,
    skill: SKILL_DIR,
    schema: path.join(SDK_DIR, "schema", "vfx-file.schema.json"),
    templates: path.join(SDK_DIR, "templates"),
    generated: path.join(STUDIO_DIR, "projects", ".generated"),
    catalog: CATALOG_PATH
  };
}

// @section get_schema | 读取并解析 vfx-file JSON Schema
export function getSchema() {
  return JSON.parse(fs.readFileSync(getPaths().schema, "utf8"));
}

// @section is_hex_color | 校验六位十六进制颜色字符串
function isHexColor(value) {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
}

// @section is_valid_id | 校验资产与色板标识符格式
function isValidId(value) {
  return typeof value === "string" && value.length <= MAX_ID_LEN && VALID_ID_RE.test(value);
}

// @section is_valid_palette | 校验自定义七阶色板对象结构
function isValidPalette(palette) {
  return Boolean(
    palette
    && isValidId(palette.id)
    && typeof palette.name === "string"
    && palette.name.trim().length > 0
    && Array.isArray(palette.colors)
    && palette.colors.length === 7
    && palette.colors.every(isHexColor)
  );
}

// @section read_catalog | 安全读取项目目录中的自定义目录配置
function readCatalog() {
  if (!fs.existsSync(CATALOG_PATH)) return { hidden: [], customPalettes: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
    return {
      hidden: Array.isArray(parsed?.hidden) ? parsed.hidden.filter(x => typeof x === "string") : [],
      customPalettes: Array.isArray(parsed?.customPalettes) ? parsed.customPalettes.filter(isValidPalette) : []
    };
  } catch {
    return { hidden: [], customPalettes: [] };
  }
}

// @section get_custom_palettes | 获取已安装的自定义七阶色板列表
export function getCustomPalettes() {
  return readCatalog().customPalettes;
}

// @section write_catalog | 原子写入目录文件并清理临时文件
function writeCatalog(catalog) {
  fs.mkdirSync(path.dirname(CATALOG_PATH), { recursive: true });
  const tmp = `${CATALOG_PATH}.tmp.${process.pid}.${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(catalog, null, 2) + "\n", "utf8");
    try {
      fs.renameSync(tmp, CATALOG_PATH);
    } catch (err) {
      if (process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES" || err?.code === "EEXIST")) {
        fs.copyFileSync(tmp, CATALOG_PATH);
      } else {
        throw err;
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {}
  }
}

// @section install_palette | 加锁校验并持久化自定义七阶色板
export function installPalette({ id, name, colors } = {}) {
  if (!isValidId(id)) {
    return { ok: false, error: "id must be a 1-64 char string matching /^[a-z0-9_-]+$/i" };
  }
  if (typeof name !== "string" || !name.trim()) {
    return { ok: false, error: "name must be a non-empty string" };
  }
  if (!Array.isArray(colors) || colors.length !== 7 || !colors.every(isHexColor)) {
    return { ok: false, error: "colors must be an array of 7 hex strings like #aabbcc" };
  }
  const palette = { id, name: name.trim(), colors: colors.map(c => c.toLowerCase()) };
  const catalog = withFileLock(`${CATALOG_PATH}.lock`, () => {
    const current = readCatalog();
    current.customPalettes = [palette, ...current.customPalettes.filter(p => p.id !== id)];
    writeCatalog(current);
    return current;
  });
  return { ok: true, palette, catalog };
}

// @section list_templates | 枚举内置模板文件及摘要信息
function listTemplates() {
  const dir = getPaths().templates;
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(f => f.endsWith(".vfx.json"))
    .sort()
    .map(file => {
      try {
        const obj = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
        return {
          file,
          id: obj.id,
          name: obj.name,
          pipeline: obj.pipeline || "pixel",
          category: obj.category || "",
          subtype: obj.subtype || "",
          elements: obj.elements || [],
          playback: obj.playback || null,
          nodes: obj.graph?.nodes?.length || 0
        };
      } catch {
        return { file, error: "invalid JSON" };
      }
    });
}

// @section get_catalog | 按类型聚合内置与自定义资产目录
export function getCatalog(type = "all", { extraAssets = [] } = {}) {
  const resolvedType = type || "all";
  if (!CATALOG_TYPES.includes(resolvedType)) {
    throw new Error(`Invalid catalog type "${resolvedType}". Expected one of: ${CATALOG_TYPES.join(", ")}`);
  }
  const customPalettes = getCustomPalettes();
  const reg = createRegistry(customPalettes, Array.isArray(extraAssets) ? extraAssets : []);
  const all = resolvedType === "all";
  const pick = key => all || resolvedType === key;
  const catalog = {
    format: VFX_FILE_FORMAT,
    pipeline: "pixel",
    presets: PRESETS,
    paths: getPaths(),
    customPalettes,
    traitStages: TRAIT_STAGES,
    audioMaterials: Object.keys(MATERIALS),
    elements: ELEMENTS
  };
  if (pick("node")) {
    catalog.nodeTypes = [...PIXEL_NODE_TYPES].map(id => ({
      id,
      label: ASSET_ROLE_LABELS[id] || id,
      layer: LAYER_NODE_TYPES.has(id)
    }));
  }
  if (pick("texture")) {
    catalog.textures = reg.list("texture").map(t => ({
      id: t.id, name: t.name, material: t.audio?.material,
      ...(t.aiGenerated ? { aiGenerated: true } : {})
    }));
  }
  if (pick("body")) {
    catalog.bodies = reg.list("body").map(b => ({
      id: b.id, name: b.name, archetype: b.archetype,
      durationSec: b.durationSec, description: b.description,
      ...(b.aiGenerated ? { aiGenerated: true } : {})
    }));
  }
  if (pick("trait")) {
    catalog.traits = reg.list("trait").map(t => ({
      id: t.id, name: t.name, stage: t.stage, params: t.params,
      ...(t.aiGenerated ? { aiGenerated: true } : {})
    }));
  }
  if (pick("element")) {
    catalog.elementAssets = reg.list("element").map(e => ({
      id: e.id, name: e.name, audioKit: e.audioKit, motion: e.motion, palette: e.palette,
      ...(e.aiGenerated ? { aiGenerated: true } : {})
    }));
  }
  if (pick("palette")) {
    catalog.palettes = reg.list("palette").map(p => ({ id: p.id, name: p.name, colors: p.palette || p.colors, custom: Boolean(p.custom) }));
  }
  if (pick("mc_shader")) {
    catalog.mcShaders = (reg.list?.("mc_shader") || []).map(s => ({
      id: s.id,
      name: s.name,
      tag: s.tag,
      shaderKind: s.shaderKind,
      blendMode: s.blendMode,
      description: s.description,
      params: s.params,
      ...(s.aiGenerated ? { aiGenerated: true } : {})
    }));
  }
  if (pick("mc_postfx")) {
    catalog.mcPostfx = (reg.list?.("mc_postfx") || []).map(p => ({
      id: p.id,
      name: p.name,
      tag: p.tag,
      stage: p.stage,
      description: p.description,
      params: p.params,
      ...(p.aiGenerated ? { aiGenerated: true } : {})
    }));
  }
  if (pick("template")) catalog.templates = listTemplates();
  if (pick("generated")) catalog.generated = readGeneratedManifest().assets;
  return catalog;
}

// @section load_input | 加载并基础校验 vfx 文件或路径输入
function loadInput(input) {
  if (typeof input === "string") {
    if (!input.trim() || input.includes("\0")) {
      throw new Error("Invalid file path");
    }
    return JSON.parse(fs.readFileSync(path.resolve(input), "utf8"));
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Expected a vfx-file object or a path to a .vfx.json file");
  }
  return input;
}

// @section validate_file | 校验 vfx-file 结构与资产引用合法性
export function validateFile(input, { extraAssets = [] } = {}) {
  try {
    const file = loadInput(input);
    const result = validateVfxFile(file, createRegistry(getCustomPalettes(), Array.isArray(extraAssets) ? extraAssets : []));
    return { ok: result.ok, errors: result.errors, warnings: result.warnings };
  } catch (err) {
    return { ok: false, errors: [err.message], warnings: [] };
  }
}

// @section compile_file | 单次读取校验并编译 vfx-file 为管线工程
export function compileFile(input, { extraAssets = [] } = {}) {
  let file;
  try {
    file = loadInput(input);
  } catch (err) {
    return { ok: false, errors: [err.message], warnings: [] };
  }
  const registry = createRegistry(getCustomPalettes(), Array.isArray(extraAssets) ? extraAssets : []);
  const check = validateVfxFile(file, registry);
  if (!check.ok) return { ok: false, errors: check.errors, warnings: check.warnings };
  const project = compileVfxFile(file, registry);
  return {
    ok: true,
    project,
    summary: {
      name: project.name,
      frameCount: project.clip.frameCount,
      fps: project.clip.fps,
      layers: project.layers.map(l => ({ id: l.id, kind: l.kind, name: l.name }))
    }
  };
}

// @section create_file | 按预设创建并校验 vfx-file 图谱对象
export function createFile(options = {}) {
  const opts = options && typeof options === "object" && !Array.isArray(options) ? options : {};
  if (opts.preset !== undefined && !PRESETS.includes(opts.preset)) {
    return {
      ok: false,
      file: null,
      errors: [`Invalid preset "${opts.preset}". Expected one of: ${PRESETS.join(", ")}`],
      warnings: []
    };
  }
  const preset = opts.preset || "curve";
  const extraAssets = Array.isArray(opts.extraAssets) ? opts.extraAssets : [];
  const file = createVfxFile(preset, { ...opts, preset, source: opts.source || "agent" });
  const check = validateVfxFile(file, createRegistry(getCustomPalettes(), extraAssets));
  return { ok: check.ok, file, errors: check.errors, warnings: check.warnings };
}

// @section render_file | 校验输出参数并离线渲染精灵图与音频
export function renderFile(input, { outDir, prefix = "", extraAssets = [] } = {}) {
  if (typeof outDir !== "string" || !outDir.trim() || outDir.includes("\0")) {
    throw new Error("renderFile requires a valid non-empty outDir path");
  }
  if (typeof prefix !== "string") {
    throw new Error("renderFile prefix must be a string");
  }
  if (prefix && (/[\\/\0]/.test(prefix) || prefix === "." || prefix === "..")) {
    throw new Error("renderFile prefix must not contain path separators or traversal segments");
  }
  return renderToDir(input, outDir, {
    prefix,
    customPalettes: getCustomPalettes(),
    extraAssets: Array.isArray(extraAssets) ? extraAssets : []
  });
}

// @section render_preview_file | 校验缩放与图层参数并渲染预览联系表
export function renderPreviewFile(input, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  if (opts.layer !== undefined && opts.layer !== "front" && opts.layer !== "back") {
    throw new Error(`Invalid preview layer "${opts.layer}". Expected "front" or "back"`);
  }
  if (opts.scale !== undefined) {
    const scaleNum = Number(opts.scale);
    if (!Number.isFinite(scaleNum) || scaleNum < 1 || scaleNum > 4) {
      throw new Error("Preview scale must be a number between 1 and 4");
    }
  }
  if (opts.frameLimit !== undefined) {
    const limitNum = Number(opts.frameLimit);
    if (!Number.isFinite(limitNum) || limitNum < 1 || limitNum > 24) {
      throw new Error("Preview frameLimit must be a number between 1 and 24");
    }
  }
  const extraPalettes = Array.isArray(opts.customPalettes) ? opts.customPalettes.filter(isValidPalette) : [];
  const customPalettes = [...getCustomPalettes(), ...extraPalettes];
  const extraAssets = Array.isArray(opts.extraAssets) ? opts.extraAssets : [];
  return renderPreview(input, { ...opts, customPalettes, extraAssets });
}

// @section export_mc3d_file | 校验并导出单个 .vfx.json 为网易 Minecraft 3D 资源包与 ModSDK 包
export function exportMc3dFile(input, { outDir, namespace = "pixvfx", includeManifests = true, extraAssets = [] } = {}) {
  if (typeof outDir !== "string" || !outDir.trim() || outDir.includes("\0")) {
    throw new Error("exportMc3dFile requires a valid non-empty outDir path");
  }
  const fileObj = loadInput(input);
  const customPalettes = getCustomPalettes();
  const reg = createRegistry(customPalettes, Array.isArray(extraAssets) ? extraAssets : []);
  const check = validateVfxFile(fileObj, reg);
  if (!check.ok) {
    return { ok: false, errors: check.errors, warnings: check.warnings };
  }
  return exportVfxToMc3d([fileObj], reg, {
    outDir: path.resolve(outDir),
    namespace,
    includeManifests: includeManifests !== false
  });
}

// @section check_asset | 执行候选插件静态扫描与隔离沙箱门禁
export async function checkAsset({ kind, code, customAudio = false, timeoutMs = 2500, signal = null } = {}) {
  if (!GENERATED_ASSET_KINDS.includes(kind)) {
    return { ok: false, stage: "input", error: `kind must be one of: ${GENERATED_ASSET_KINDS.join(", ")}` };
  }
  if (typeof code !== "string" || !code.trim()) {
    return { ok: false, kind, stage: "input", error: "code must be a non-empty string" };
  }
  const numTimeout = Number(timeoutMs);
  const limit = Math.min(Math.max(500, Number.isFinite(numTimeout) ? numTimeout : 2500), 10000);
  const normalized = normalizeImportsToSdkWeb(code);
  const safety = staticSafetyCheck(normalized);
  if (!safety.ok) return { ok: false, kind, stage: "static", issues: safety.issues };
  const sandbox = await runSandboxTest(normalized, kind, limit, Boolean(customAudio), signal);
  if (sandbox.cancelled) return { ok: false, kind, stage: "sandbox", cancelled: true, error: "cancelled" };
  if (!sandbox.ok) return { ok: false, kind, stage: "sandbox", error: sandbox.error };
  return { ok: true, kind, stage: "sandbox", meta: sandbox.meta };
}

// @section install_asset | 门禁验收后持久化资产插件供热加载
export async function installAsset({
  kind,
  id,
  code,
  name = "",
  description = "",
  prompt = "",
  customAudio = false,
  timeoutMs = 2500,
  signal = null
} = {}) {
  if (!GENERATED_ASSET_KINDS.includes(kind)) {
    return { ok: false, error: `kind must be one of: ${GENERATED_ASSET_KINDS.join(", ")}` };
  }
  if (!isValidId(id)) {
    return { ok: false, error: "id must be a 1-64 char string matching /^[a-z0-9_-]+$/i" };
  }
  if (typeof code !== "string" || !code.trim()) {
    return { ok: false, error: "code must be a non-empty string" };
  }
  const checked = await checkAsset({ kind, code, customAudio, timeoutMs, signal });
  if (!checked.ok) return checked;
  if (checked.meta.id !== id) {
    return { ok: false, stage: "contract", error: `Exported asset id "${checked.meta.id}" must equal install id "${id}"` };
  }
  const entry = persistGeneratedAsset({
    kind,
    id,
    code: normalizeImportsToSdkWeb(code),
    name: (typeof name === "string" && name.trim()) ? name.trim() : checked.meta.name,
    description: (typeof description === "string" && description.trim()) ? description.trim() : checked.meta.description,
    prompt: typeof prompt === "string" ? prompt : "",
    mode: "manual"
  });
  return { ok: true, kind, id, entry, meta: checked.meta };
}

// @section generate_asset | 读取分镜上下文并调用双通道文生特效
export async function generateAsset(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const { sketchPath, resumeThinking, resumeCode, handoffSignal = null, ...rest } = opts;
  if (resumeThinking !== undefined) {
    if (typeof resumeThinking !== "string") {
      throw new Error("resumeThinking must be a string");
    }
    if (resumeThinking.length > MAX_RESUME_THINKING_CHARS) {
      throw new Error(`resumeThinking exceeds ${MAX_RESUME_THINKING_CHARS} characters limit`);
    }
  }
  if (resumeCode !== undefined) {
    if (typeof resumeCode !== "string") {
      throw new Error("resumeCode must be a string");
    }
    if (resumeCode.length > MAX_RESUME_CODE_CHARS) {
      throw new Error(`resumeCode exceeds ${MAX_RESUME_CODE_CHARS} characters limit`);
    }
  }
  let sketchContext = rest.sketchContext;
  if (sketchPath !== undefined && sketchPath !== null && sketchPath !== "") {
    if (typeof sketchPath !== "string" || sketchPath.includes("\0")) {
      throw new Error("sketchPath must be a valid file path string");
    }
    try {
      sketchContext = JSON.parse(fs.readFileSync(path.resolve(sketchPath), "utf8"));
    } catch (err) {
      throw new Error(`Failed to load sketchPath "${sketchPath}": ${err.message}`);
    }
  }
  return generateVfxAsset({
    ...rest,
    sketchContext,
    ...(resumeThinking !== undefined ? { resumeThinking } : {}),
    ...(resumeCode !== undefined ? { resumeCode } : {}),
    handoffSignal
  });
}

export { getGeneratedModuleSource, loadGeneratedAssets };

// @section run_code | 在隔离 Worker 中受限时与取消信号执行代码
export function runCode(code, { timeoutMs = 10000, signal = null } = {}) {
  if (typeof code !== "string" || !code.trim()) {
    return Promise.resolve({ ok: false, error: "code must be a non-empty string" });
  }
  if (Buffer.byteLength(code, "utf8") > MAX_CODE_MODE_BYTES) {
    return Promise.resolve({ ok: false, error: `code exceeds ${MAX_CODE_MODE_BYTES} bytes limit` });
  }
  const numTimeout = Number(timeoutMs);
  if (timeoutMs !== undefined && !Number.isFinite(numTimeout)) {
    return Promise.resolve({ ok: false, error: "timeoutMs must be a finite number" });
  }
  const limit = Math.min(Math.max(1000, Number.isFinite(numTimeout) ? numTimeout : 10000), 60000);
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, cancelled: true, error: "Code execution cancelled" });
  }
  return new Promise(resolve => {
    const worker = new Worker(new URL("./codemode-worker.mjs", import.meta.url), {
      workerData: { code },
      resourceLimits: { maxOldGenerationSizeMb: 512 },
      execArgv: [],
      stdout: true,
      stderr: true
    });
    worker.stdout?.resume();
    worker.stderr?.resume();
    let settled = false;
    const onAbort = () => finish({ ok: false, cancelled: true, error: "Code execution cancelled" });
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      worker.terminate().catch(() => {});
      resolve(result);
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      finish({ ok: false, error: `Code timed out after ${limit}ms` });
    }, limit);
    worker.on("message", finish);
    worker.on("error", err => finish({ ok: false, error: err?.message || String(err) }));
    worker.on("exit", exitCode => {
      if (!settled) finish({ ok: false, error: `Code worker exited with code ${exitCode}` });
    });
  });
}
