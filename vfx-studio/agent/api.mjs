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
import { ASSET_TYPES, createRegistry } from "../sdk/assets/registry.js";
import {
  getTemplateById,
  getTemplateMeta,
  getTemplateStats,
  listTemplateMeta
} from "../sdk/templates/index.js";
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
import { inspectVfxRender } from "../sdk/core/inspector.js";
import { remixVfxFile } from "../sdk/core/remix.js";
import { buildDerivedPalette, PALETTE_DERIVE_PRESETS } from "../sdk/core/palette-derive.js";
import { renderClip, TRAIT_STAGES } from "../sdk/core/pipeline.js";
import { bakeClipAudio, MATERIALS } from "../sdk/audio/clip-audio.js";
import { parseAtlasFormats, prepareProject, renderPreview, renderToDir } from "../sdk/node/render.mjs";
import { batchRenderMatrix } from "../sdk/node/batch.mjs";
import { assertPathWithinRoot, readFileIfExists, validateSafeDir, writeFileAtomic } from "../sdk/node/fs-safe.mjs";
import { exportVfxToMc3d } from "../sdk/mc3d/exporter.js";
import {
  MAX_RESUME_CODE,
  MAX_RESUME_THINKING,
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
const VALID_ID_RE = /^[a-z0-9_-]{1,64}$/i;

export { MAX_RESUME_THINKING, MAX_RESUME_CODE };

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

// @section read_catalog | 无竞态读取项目目录中的自定义目录配置
function readCatalog() {
  const raw = readFileIfExists(CATALOG_PATH, "utf8");
  if (raw === null) return { hidden: [], customPalettes: [] };
  try {
    const parsed = JSON.parse(raw);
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
  writeFileAtomic(CATALOG_PATH, JSON.stringify(catalog, null, 2) + "\n", "utf8");
}

// @section install_palette | 加锁校验并持久化自定义七阶色板
export function installPalette({ id, name, colors, description } = {}) {
  if (!isValidId(id)) {
    return { ok: false, error: "id must be a 1-64 char string matching /^[a-z0-9_-]+$/i" };
  }
  if (typeof name !== "string" || !name.trim()) {
    return { ok: false, error: "name must be a non-empty string" };
  }
  if (!Array.isArray(colors) || colors.length !== 7 || !colors.every(isHexColor)) {
    return { ok: false, error: "colors must be an array of 7 hex strings like #aabbcc" };
  }
  if (description !== undefined && description !== null && typeof description !== "string") {
    return { ok: false, error: "description must be a string" };
  }
  const palette = {
    id,
    name: name.trim(),
    ...(typeof description === "string" && description.trim() ? { description: description.trim() } : {}),
    colors: colors.map(c => c.toLowerCase())
  };
  const catalog = withFileLock(`${CATALOG_PATH}.lock`, () => {
    const current = readCatalog();
    current.customPalettes = [palette, ...current.customPalettes.filter(p => p.id !== id)];
    writeCatalog(current);
    return current;
  });
  return { ok: true, palette, catalog };
}

// @section list_templates | 从统一模板目录查询内置模板摘要与分页统计
function listTemplates(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const hasExplicitLimit = opts.limit !== undefined && opts.limit !== null && opts.limit !== "";
  const parsedLimit = hasExplicitLimit ? Number(opts.limit) : Number.NaN;
  const limit = Number.isFinite(parsedLimit)
    ? Math.max(0, Math.min(2600, Math.trunc(parsedLimit)))
    : 50;
  const parsedOffset = opts.offset !== undefined && opts.offset !== null && opts.offset !== ""
    ? Number(opts.offset)
    : 0;
  const offset = parsedOffset === Infinity
    ? Number.MAX_SAFE_INTEGER
    : (Number.isFinite(parsedOffset) ? Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(parsedOffset))) : 0);
  return listTemplateMeta({
    ...(typeof opts.q === "string" && opts.q.trim() ? { q: opts.q.trim() } : {}),
    ...(typeof opts.pipeline === "string" && opts.pipeline.trim() ? { pipeline: opts.pipeline.trim() } : {}),
    ...(typeof opts.category === "string" && opts.category.trim() ? { category: opts.category.trim() } : {}),
    ...(typeof opts.subtype === "string" && opts.subtype.trim() ? { subtype: opts.subtype.trim() } : {}),
    ...(typeof opts.element === "string" && opts.element.trim() ? { element: opts.element.trim() } : {}),
    ...(typeof opts.palette === "string" && opts.palette.trim() ? { palette: opts.palette.trim() } : {}),
    ...(typeof opts.trait === "string" && opts.trait.trim() ? { trait: opts.trait.trim() } : {}),
    ...(typeof opts.shapeKind === "string" && opts.shapeKind.trim() ? { shapeKind: opts.shapeKind.trim() } : {}),
    ...(typeof opts.playbackMode === "string" && opts.playbackMode.trim() ? { playbackMode: opts.playbackMode.trim() } : {}),
    ...(typeof opts.tag === "string" && opts.tag.trim() ? { tag: opts.tag.trim() } : {}),
    ...(opts.curatedOnly ? { curatedOnly: true } : {}),
    ...(opts.featuredOnly ? { featuredOnly: true } : {}),
    offset,
    limit
  });
}

// @section search_templates | 按条件筛选并分页检索内置 2,600+ 特效模板元数据
export function searchTemplates(options = {}) {
  return listTemplates(options);
}

// @section get_template | 按模板 ID、dataId 或文件名获取完整内置模板 vfx-file/1 工程
export function getTemplate(idOrFile) {
  if (typeof idOrFile !== "string" || !idOrFile.trim()) {
    return { ok: false, error: "Template id or filename is required" };
  }
  const meta = getTemplateMeta(idOrFile.trim());
  const file = meta ? getTemplateById(meta.id) : null;
  if (!meta || !file) {
    return { ok: false, error: `Unknown built-in template "${idOrFile}"` };
  }
  return { ok: true, template: meta, file };
}

const REGISTRY_ASSET_TYPE_SET = new Set(ASSET_TYPES);
const ASSET_CATALOG_KEYS = Object.freeze({
  texture: "textures",
  body: "bodies",
  trait: "traits",
  element: "elementAssets",
  palette: "palettes",
  mc_shader: "mcShaders",
  mc_postfx: "mcPostfx"
});

// @section merge_curated_custom_assets | 合并精选内置资产与运行时自定义或生成资产以保护上下文窗口
function mergeCuratedAndCustom(reg, assetType) {
  const curated = reg.listCurated(assetType);
  const custom = reg.listCustom(assetType);
  if (!custom.length) return curated;
  const seen = new Set(curated.map(item => item.id));
  const merged = curated.slice();
  for (const item of custom) {
    if (!seen.has(item.id)) {
      merged.push(item);
      seen.add(item.id);
    }
  }
  return merged;
}

// @section format_catalog_asset | 将物化后的资产对象格式化为稳定的 Agent API 目录条目
function formatCatalogAsset(assetType, item) {
  if (assetType === "texture") {
    return {
      id: item.id,
      name: item.name,
      material: item.audio?.material,
      family: item.family,
      curated: Boolean(item.curated),
      ...(item.aiGenerated ? { aiGenerated: true } : {})
    };
  }
  if (assetType === "body") {
    return {
      id: item.id,
      name: item.name,
      archetype: item.archetype,
      durationSec: item.durationSec,
      description: item.description,
      family: item.family,
      curated: Boolean(item.curated),
      ...(item.aiGenerated ? { aiGenerated: true } : {})
    };
  }
  if (assetType === "trait") {
    return {
      id: item.id,
      name: item.name,
      stage: item.stage,
      params: item.params,
      family: item.family,
      curated: Boolean(item.curated),
      ...(item.aiGenerated ? { aiGenerated: true } : {})
    };
  }
  if (assetType === "element") {
    return {
      id: item.id,
      name: item.name,
      audioKit: item.audioKit,
      motion: item.motion,
      palette: item.palette,
      family: item.family,
      curated: Boolean(item.curated),
      ...(item.aiGenerated ? { aiGenerated: true } : {})
    };
  }
  if (assetType === "palette") {
    return {
      id: item.id,
      name: item.name,
      colors: item.palette || item.colors,
      custom: Boolean(item.custom),
      family: item.family,
      curated: Boolean(item.curated)
    };
  }
  if (assetType === "mc_shader") {
    return {
      id: item.id,
      name: item.name,
      tag: item.tag,
      shaderKind: item.shaderKind,
      blendMode: item.blendMode,
      description: item.description,
      params: item.params,
      family: item.family,
      curated: Boolean(item.curated),
      ...(item.aiGenerated ? { aiGenerated: true } : {})
    };
  }
  if (assetType === "mc_postfx") {
    return {
      id: item.id,
      name: item.name,
      tag: item.tag,
      stage: item.stage,
      description: item.description,
      params: item.params,
      family: item.family,
      curated: Boolean(item.curated),
      ...(item.aiGenerated ? { aiGenerated: true } : {})
    };
  }
  return { id: item.id, name: item.name };
}

// @section query_catalog_assets | 对单个节点类型执行 8,200+ 全量检索、分面统计与按页物化
function queryCatalogAssets(reg, assetType, opts = {}) {
  const hasExplicitLimit = opts.limit !== undefined && opts.limit !== null && opts.limit !== "";
  const parsedLimit = hasExplicitLimit ? Number(opts.limit) : Number.NaN;
  const limit = Number.isFinite(parsedLimit)
    ? Math.max(0, Math.min(500, Math.trunc(parsedLimit)))
    : 50;
  const parsedOffset = opts.offset !== undefined && opts.offset !== null && opts.offset !== ""
    ? Number(opts.offset)
    : 0;
  const offset = parsedOffset === Infinity
    ? Number.MAX_SAFE_INTEGER
    : (Number.isFinite(parsedOffset) ? Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(parsedOffset))) : 0);
  const curatedFilter = opts.curatedOnly === true || opts.curated === true
    ? true
    : (opts.curated === false ? false : undefined);
  const queryOpts = {
    ...(typeof opts.q === "string" && opts.q.trim() ? { q: opts.q.trim() } : {}),
    ...(typeof opts.family === "string" && opts.family.trim()
      ? { family: opts.family.trim() }
      : (Array.isArray(opts.family) && opts.family.length ? { family: opts.family } : {})),
    ...(typeof opts.tag === "string" && opts.tag.trim() ? { tag: opts.tag.trim() } : {}),
    ...(curatedFilter !== undefined ? { curated: curatedFilter } : {}),
    offset: limit === 0 ? 0 : offset,
    limit: limit === 0 ? 1 : limit
  };
  const page = reg.query(assetType, queryOpts);
  const effectiveOffset = limit === 0 ? Math.min(offset, page.total) : page.offset;
  const rawItems = limit === 0
    ? []
    : page.items.map(meta => reg.get(assetType, meta.id)).filter(Boolean);
  const items = rawItems.map(item => formatCatalogAsset(assetType, item));
  const typeTotal = reg.getStats().byType[assetType].total;
  const hasMore = effectiveOffset + items.length < page.total;
  return {
    items,
    total: typeTotal,
    filtered: page.total,
    offset: effectiveOffset,
    limit,
    hasMore,
    facets: page.facets
  };
}

// @section get_catalog | 按类型聚合内置与自定义资产目录
export function getCatalog(type = "all", options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const extraAssets = Array.isArray(opts.extraAssets) ? opts.extraAssets : [];
  const resolvedType = type || "all";
  if (!CATALOG_TYPES.includes(resolvedType)) {
    throw new Error(`Invalid catalog type "${resolvedType}". Expected one of: ${CATALOG_TYPES.join(", ")}`);
  }
  const customPalettes = getCustomPalettes();
  const reg = createRegistry(customPalettes, extraAssets);
  const assetStats = reg.getStats();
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
    elements: ELEMENTS,
    assetCount: assetStats.total,
    assetStats
  };
  if (pick("node")) {
    catalog.nodeTypes = [...PIXEL_NODE_TYPES].map(id => ({
      id,
      label: ASSET_ROLE_LABELS[id] || id,
      layer: LAYER_NODE_TYPES.has(id)
    }));
  }
  if (all) {
    for (const assetType of ASSET_TYPES) {
      catalog[ASSET_CATALOG_KEYS[assetType]] = mergeCuratedAndCustom(reg, assetType)
        .map(item => formatCatalogAsset(assetType, item));
    }
  } else if (REGISTRY_ASSET_TYPE_SET.has(resolvedType)) {
    const page = queryCatalogAssets(reg, resolvedType, opts);
    catalog[ASSET_CATALOG_KEYS[resolvedType]] = page.items;
    catalog.total = page.total;
    catalog.filtered = page.filtered;
    catalog.offset = page.offset;
    catalog.limit = page.limit;
    catalog.hasMore = page.hasMore;
    catalog.facets = page.facets;
    catalog.assetPagination = {
      total: page.total,
      filtered: page.filtered,
      offset: page.offset,
      limit: page.limit,
      hasMore: page.hasMore
    };
  }
  if (pick("template")) {
    const stats = getTemplateStats();
    const page = listTemplates(opts);
    catalog.templateCount = stats.total;
    catalog.templateStats = stats;
    catalog.templatePagination = {
      total: page.total,
      filtered: page.filtered,
      offset: page.offset,
      limit: page.limit,
      hasMore: page.hasMore
    };
    catalog.templates = page.templates;
  }
  if (pick("generated")) catalog.generated = readGeneratedManifest().assets;
  return catalog;
}

// @section load_input | 加载并基础校验 vfx 文件、路径或 template:<id> 引用输入
function loadInput(input) {
  if (typeof input === "string") {
    if (!input.trim() || input.includes("\0")) {
      throw new Error("Invalid file path");
    }
    if (input.startsWith("template:")) {
      const tplId = input.slice("template:".length).trim();
      const tpl = getTemplateById(tplId);
      if (!tpl) {
        throw new Error(`Unknown built-in template "${tplId}"`);
      }
      return tpl;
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

// @section create_file | 按预设或内置模板创建并校验 vfx-file 图谱对象
export function createFile(options = {}) {
  const opts = options && typeof options === "object" && !Array.isArray(options) ? options : {};
  const extraAssets = Array.isArray(opts.extraAssets) ? opts.extraAssets : [];
  let file;
  if (opts.template !== undefined && opts.template !== null) {
    if (typeof opts.template !== "string" || !opts.template.trim()) {
      return {
        ok: false,
        file: null,
        errors: ["Invalid template: must be a non-empty string"],
        warnings: []
      };
    }
    const base = getTemplateById(opts.template.trim());
    if (!base) {
      return {
        ok: false,
        file: null,
        errors: [`Unknown template "${opts.template}"`],
        warnings: []
      };
    }
    file = structuredClone(base);
    if (typeof opts.id === "string" && opts.id.trim()) file.id = opts.id.trim();
    if (typeof opts.name === "string" && opts.name.trim()) file.name = opts.name.trim();
    if (opts.category !== undefined) file.category = opts.category;
    if (opts.subtype !== undefined) file.subtype = opts.subtype;
    if (opts.pipeline !== undefined) file.pipeline = opts.pipeline;
    if (Array.isArray(opts.elements)) file.elements = [...opts.elements];
    if (opts.playback && typeof opts.playback === "object") file.playback = { ...(file.playback || {}), ...opts.playback };
    if (opts.anchor && typeof opts.anchor === "object") file.anchor = { ...(file.anchor || {}), ...opts.anchor };
    if (opts.stage && typeof opts.stage === "object") file.stage = { ...(file.stage || {}), ...opts.stage };
    if (opts.graph && typeof opts.graph === "object") file.graph = structuredClone(opts.graph);
    file.meta = {
      ...(file.meta || {}),
      source: opts.source || "agent",
      ...(typeof opts.prompt === "string" && opts.prompt ? { prompt: opts.prompt } : {}),
      updatedAt: new Date().toISOString()
    };
  } else {
    if (opts.preset !== undefined && !PRESETS.includes(opts.preset)) {
      return {
        ok: false,
        file: null,
        errors: [`Invalid preset "${opts.preset}". Expected one of: ${PRESETS.join(", ")}`],
        warnings: []
      };
    }
    const preset = opts.preset || "curve";
    file = createVfxFile(preset, { ...opts, preset, source: opts.source || "agent" });
  }
  if (Array.isArray(opts.customPalettes) && opts.customPalettes.length > 0) {
    file.customPalettes = structuredClone(opts.customPalettes);
  }
  const customPalettes = [
    ...getCustomPalettes(),
    ...(Array.isArray(opts.customPalettes) ? opts.customPalettes : [])
  ];
  const check = validateVfxFile(file, createRegistry(customPalettes, extraAssets));
  return { ok: check.ok, file, errors: check.errors, warnings: check.warnings };
}

// @section render_file | 校验输出与导出参数并离线渲染精灵图、音频、动图与引擎图集
export function renderFile(
  input,
  {
    outDir,
    prefix = "",
    extraAssets = [],
    gif = false,
    apng = false,
    atlas = "",
    trim = false,
    fps = undefined,
    scale = 1,
    allowedRoot = null
  } = {}
) {
  if (typeof outDir !== "string" || !outDir.trim() || outDir.includes("\0")) {
    throw new Error("renderFile requires a valid non-empty outDir path");
  }
  if (typeof prefix !== "string") {
    throw new Error("renderFile prefix must be a string");
  }
  if (prefix && (/[\\/\0]/.test(prefix) || prefix === "." || prefix === ".." || prefix.includes(".."))) {
    throw new Error("renderFile prefix must not contain path separators or traversal segments");
  }
  if (!Number.isInteger(scale) || scale < 1 || scale > 4) {
    throw new RangeError("renderFile scale must be an integer between 1 and 4");
  }
  if (fps !== undefined && fps !== null) {
    const numFps = Number(fps);
    if (!Number.isFinite(numFps) || numFps < 1 || numFps > 120) {
      throw new RangeError("renderFile fps must be a finite number between 1 and 120");
    }
  }
  parseAtlasFormats(atlas);
  validateSafeDir(outDir, { allowedRoot, label: "outDir" });
  const resolvedInput = typeof input === "string" && input.startsWith("template:")
    ? loadInput(input)
    : input;
  return renderToDir(resolvedInput, outDir, {
    prefix,
    gif: Boolean(gif),
    apng: Boolean(apng),
    atlas,
    trim: Boolean(trim),
    fps,
    scale,
    allowedRoot,
    customPalettes: getCustomPalettes(),
    extraAssets: Array.isArray(extraAssets) ? extraAssets : []
  });
}

// @section inspect_file | 渲染特效工程并输出视觉白模层级与音频质量遥测报告
export function inspectFile(input, { includeAudio = true, perFrame = false, extraAssets = [] } = {}) {
  const raw = loadInput(input);
  const { project, registry } = prepareProject(raw, {
    customPalettes: getCustomPalettes(),
    extraAssets: Array.isArray(extraAssets) ? extraAssets : []
  });
  const res = renderClip(project, registry);
  const audio = includeAudio === false ? null : bakeClipAudio(res, project, registry);
  return inspectVfxRender(res, {
    audio,
    project: { ...project, playback: raw.playback || null },
    registry,
    perFrame: Boolean(perFrame)
  });
}

// @section remix_file | 确定性批量派生特效变体并按需原子写入目录
export function remixFile(
  input,
  {
    count = 6,
    seed = 1337,
    palettes = null,
    elements = null,
    traits = null,
    varySeed = true,
    varyPalette = true,
    varyElement = false,
    varyTrait = false,
    varySymmetry = false,
    varyTiming = false,
    hueShift = 0,
    outDir = null,
    prefix = "",
    allowedRoot = null,
    extraAssets = []
  } = {}
) {
  if (!Number.isInteger(count) || count < 1 || count > 24) {
    throw new RangeError("remixFile count must be an integer between 1 and 24");
  }
  if (typeof seed !== "number" || !Number.isInteger(seed)) {
    throw new RangeError("remixFile seed must be an integer");
  }
  if (typeof hueShift !== "number" || !Number.isFinite(hueShift) || hueShift < -180 || hueShift > 180) {
    throw new RangeError("remixFile hueShift must be a finite number between -180 and 180");
  }
  if (typeof prefix !== "string") {
    throw new TypeError("remixFile prefix must be a string");
  }
  if (prefix && (/[\\/\0]/.test(prefix) || prefix === "." || prefix === ".." || prefix.includes(".."))) {
    throw new Error("remixFile prefix must not contain path separators or traversal segments");
  }
  if (palettes !== null && (!Array.isArray(palettes) || !palettes.every(x => typeof x === "string"))) {
    throw new TypeError("remixFile palettes must be null or an array of strings");
  }
  if (elements !== null && (!Array.isArray(elements) || !elements.every(x => typeof x === "string"))) {
    throw new TypeError("remixFile elements must be null or an array of strings");
  }
  if (traits !== null && (!Array.isArray(traits) || !traits.every(x => typeof x === "string"))) {
    throw new TypeError("remixFile traits must be null or an array of strings");
  }

  let absOut = null;
  if (outDir !== undefined && outDir !== null && outDir !== "") {
    absOut = validateSafeDir(outDir, { allowedRoot, label: "outDir" });
  }

  const fileObj = loadInput(input);
  const customPalettes = [
    ...(Array.isArray(fileObj.customPalettes) ? fileObj.customPalettes : []),
    ...getCustomPalettes()
  ];
  const reg = createRegistry(customPalettes, Array.isArray(extraAssets) ? extraAssets : []);
  const check = validateVfxFile(fileObj, reg);
  if (!check.ok) {
    throw new Error(`Invalid VFX file: ${check.errors.join("; ")}`);
  }

  const remixed = remixVfxFile(fileObj, reg, {
    count,
    seed,
    palettes,
    elements,
    traits,
    varySeed: Boolean(varySeed),
    varyPalette: Boolean(varyPalette),
    varyElement: Boolean(varyElement || (Array.isArray(elements) && elements.length > 0)),
    varyTrait: Boolean(varyTrait || (Array.isArray(traits) && traits.length > 0)),
    varySymmetry: Boolean(varySymmetry),
    varyTiming: Boolean(varyTiming),
    hueShift
  });

  if (absOut) {
    fs.mkdirSync(absOut, { recursive: true });
    const writtenFiles = [];
    for (let i = 0; i < remixed.variants.length; i++) {
      const v = remixed.variants[i];
      const safeId = String(v.file?.id || `variant_${i + 1}`)
        .replace(/[^a-zA-Z0-9_-]+/g, "_")
        .replace(/^_+|_+$/g, "") || `variant_${i + 1}`;
      const fname = `${prefix ? `${prefix}_` : ""}${safeId}.vfx.json`;
      const fp = assertPathWithinRoot(absOut, path.join(absOut, fname));
      writeFileAtomic(fp, JSON.stringify(v.file, null, 2) + "\n", "utf8");
      v.path = fp;
      writtenFiles.push(fp);
    }
    return { ...remixed, outDir: absOut, files: writtenFiles };
  }
  return remixed;
}

// @section batch_render | 校验矩阵批量参数并调度多核批量渲染与总览图生成
export function batchRender({
  inputs,
  palettes = null,
  elements = null,
  seeds = null,
  outDir,
  prefix = "",
  contactSheet = true,
  scale = 1,
  gif = false,
  apng = false,
  atlas = "",
  trim = false,
  fps = undefined,
  inspect = false,
  maxItems = 64,
  allowedRoot = null,
  extraAssets = [],
  signal = null
} = {}) {
  if (typeof outDir !== "string" || !outDir.trim() || outDir.includes("\0")) {
    throw new Error("batchRender requires a valid non-empty outDir path");
  }
  if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > 64) {
    throw new RangeError("batchRender maxItems must be an integer between 1 and 64");
  }
  validateSafeDir(outDir, { allowedRoot, label: "outDir" });
  const resolveBatchInput = item => (
    typeof item === "string" && item.startsWith("template:") ? loadInput(item) : item
  );
  const resolvedInputs = Array.isArray(inputs)
    ? inputs.map(resolveBatchInput)
    : resolveBatchInput(inputs);
  return batchRenderMatrix({
    inputs: resolvedInputs,
    palettes,
    elements,
    seeds,
    outDir,
    prefix,
    contactSheet: contactSheet !== false,
    scale,
    gif: Boolean(gif),
    apng: Boolean(apng),
    atlas,
    trim: Boolean(trim),
    fps,
    inspect: Boolean(inspect),
    maxItems,
    allowedRoot,
    customPalettes: getCustomPalettes(),
    extraAssets: Array.isArray(extraAssets) ? extraAssets : [],
    signal
  });
}

// @section derive_palette | 基于内置色板或七阶色值确定性派生新色板并可选安装入库
export function derivePalette({
  baseId = null,
  colors = null,
  id = undefined,
  name = undefined,
  description = undefined,
  preset = undefined,
  hueShift = 0,
  saturation = 1,
  temperature = 0,
  contrast = 1,
  lightShift = 0,
  invert = false,
  monotonic = true,
  install = false
} = {}) {
  let baseObj = null;
  if (typeof baseId === "string" && baseId.trim()) {
    const reg = createRegistry(getCustomPalettes());
    baseObj = reg.get("palette", baseId.trim());
    if (!baseObj) {
      return { ok: false, error: `Unknown base palette "${baseId}"` };
    }
  } else if (Array.isArray(colors)) {
    if (colors.length !== 7 || !colors.every(isHexColor)) {
      return { ok: false, error: "colors must be an array of 7 hex strings like #aabbcc" };
    }
    baseObj = colors;
  } else {
    return { ok: false, error: "Provide either baseId or a 7-color hex array in colors" };
  }

  if (preset !== undefined && preset !== null && preset !== "") {
    if (typeof preset !== "string" || !Object.prototype.hasOwnProperty.call(PALETTE_DERIVE_PRESETS, preset)) {
      return { ok: false, error: `Invalid preset "${preset}". Expected one of: ${Object.keys(PALETTE_DERIVE_PRESETS).join(", ")}` };
    }
  }
  if (id !== undefined && id !== null && id !== "" && !isValidId(id)) {
    return { ok: false, error: "id must be a 1-64 char string matching /^[a-z0-9_-]+$/i" };
  }
  if (typeof hueShift !== "number" || !Number.isFinite(hueShift) || hueShift < -360 || hueShift > 360) {
    return { ok: false, error: "hueShift must be a finite number between -360 and 360" };
  }
  if (typeof saturation !== "number" || !Number.isFinite(saturation) || saturation < 0 || saturation > 4) {
    return { ok: false, error: "saturation must be a finite number between 0 and 4" };
  }
  if (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < -1 || temperature > 1) {
    return { ok: false, error: "temperature must be a finite number between -1 and 1" };
  }
  if (typeof contrast !== "number" || !Number.isFinite(contrast) || contrast < 0.1 || contrast > 4) {
    return { ok: false, error: "contrast must be a finite number between 0.1 and 4" };
  }
  if (typeof lightShift !== "number" || !Number.isFinite(lightShift) || lightShift < -1 || lightShift > 1) {
    return { ok: false, error: "lightShift must be a finite number between -1 and 1" };
  }

  const derived = buildDerivedPalette(
    baseObj,
    {
      preset: typeof preset === "string" && preset ? preset : undefined,
      hueShift,
      saturation,
      temperature,
      contrast,
      lightShift,
      invert: Boolean(invert),
      monotonic: monotonic !== false
    },
    {
      id: typeof id === "string" && id.trim() ? id.trim() : undefined,
      name: typeof name === "string" && name.trim() ? name.trim() : undefined,
      description: typeof description === "string" && description.trim() ? description.trim() : undefined
    }
  );

  const paletteOut = {
    id: derived.id,
    name: derived.name,
    description: derived.description,
    colors: derived.colors
  };

  if (install === true) {
    const installed = installPalette({
      id: paletteOut.id,
      name: paletteOut.name,
      description: paletteOut.description,
      colors: paletteOut.colors
    });
    if (!installed.ok) return installed;
    return {
      ok: true,
      baseId: typeof baseId === "string" && baseId.trim() ? baseId.trim() : null,
      palette: paletteOut,
      installed: true
    };
  }

  return {
    ok: true,
    baseId: typeof baseId === "string" && baseId.trim() ? baseId.trim() : null,
    palette: paletteOut,
    installed: false
  };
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
  const resolvedInput = typeof input === "string" && input.startsWith("template:")
    ? loadInput(input)
    : input;
  return renderPreview(resolvedInput, { ...opts, customPalettes, extraAssets });
}

// @section export_mc3d_file | 校验目录边界并导出单个工程为网易 Minecraft 3D 资源包与 ModSDK 包
export function exportMc3dFile(input, { outDir, namespace = "pixvfx", includeManifests = true, allowedRoot = null, extraAssets = [] } = {}) {
  const absOut = validateSafeDir(outDir, { allowedRoot, label: "outDir" });
  const fileObj = loadInput(input);
  const customPalettes = [
    ...(Array.isArray(fileObj.customPalettes) ? fileObj.customPalettes : []),
    ...getCustomPalettes()
  ];
  const reg = createRegistry(customPalettes, Array.isArray(extraAssets) ? extraAssets : []);
  const check = validateVfxFile(fileObj, reg);
  if (!check.ok) {
    return { ok: false, errors: check.errors, warnings: check.warnings };
  }
  return exportVfxToMc3d([fileObj], reg, {
    outDir: absOut,
    ...(allowedRoot !== undefined && allowedRoot !== null ? { allowedRoot } : {}),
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
    if (resumeThinking.length > MAX_RESUME_THINKING) {
      throw new Error(`resumeThinking exceeds ${MAX_RESUME_THINKING} characters limit`);
    }
  }
  if (resumeCode !== undefined) {
    if (typeof resumeCode !== "string") {
      throw new Error("resumeCode must be a string");
    }
    if (resumeCode.length > MAX_RESUME_CODE) {
      throw new Error(`resumeCode exceeds ${MAX_RESUME_CODE} characters limit`);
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
