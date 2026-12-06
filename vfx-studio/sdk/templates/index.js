/**
 * Unified Built-in VFX Template Catalog (2,600 templates = 2,200 2D pixel + 400 MC 3D).
 * Combines 26 byte-exact curated legacy templates (ordered first) with 2,574 deterministic
 * procedural templates materialized lazily with a bounded 64-entry LRU cache.
 * Browser-safe pure ESM: zero node:* imports, zero Buffer, zero Math.random().
 */
import { LAYER_NODE_TYPES } from "../core/categories.js";
import { CURATED_TEMPLATE_FILES, CURATED_TEMPLATE_DATA } from "./curated-data.js";
import { build2dRecipes } from "./recipes-2d.js";
import { buildMc3dRecipes } from "./recipes-mc3d.js";

const ELEMENT_DEFAULT_PALETTE = Object.freeze({
  fire: "elem_fire",
  ice: "elem_ice",
  lightning: "elem_thunder",
  thunder: "elem_thunder",
  dark: "elem_void",
  void: "elem_void",
  holy: "elem_holy",
  poison: "elem_venom",
  venom: "elem_venom",
  wind: "elem_wind",
  water: "elem_water",
  earth: "elem_earth",
  blood: "elem_blood",
  arcane: "elem_arcane",
  physical: "azure"
});

const LRU_CAPACITY = 64;

export { CURATED_TEMPLATE_FILES };
export const BUILTIN_TEMPLATE_FILES = CURATED_TEMPLATE_FILES;

// @section extract_curated_meta | 从 26 套精选基准模板提取统一元数据索引结构
function extractCuratedMeta(fileName, data) {
  const id = fileName.replace(/\.vfx\.json$/, "");
  const dataId = typeof data?.id === "string" && data.id.trim() ? data.id.trim() : id;
  const nodes = Array.isArray(data?.graph?.nodes) ? data.graph.nodes : [];
  const palNode = nodes.find(n => n && !n.bypass && n.type === "palette" && n.data?.assetId);
  const elArr = Array.isArray(data?.elements) ? data.elements : [];
  const paletteId = palNode?.data?.assetId || ELEMENT_DEFAULT_PALETTE[elArr[0]] || "azure";
  const traits = [...new Set(
    nodes
      .filter(n => n && !n.bypass && n.type === "trait" && n.data?.assetId)
      .map(n => n.data.assetId)
  )];
  const primaryLayer = nodes.find(n => n && !n.bypass && LAYER_NODE_TYPES.has(n.type));
  const rawKind = primaryLayer?.type || "ribbon";
  const shapeKind = rawKind === "curve" ? "ribbon" : rawKind;
  const playback = {
    frames: Number.isInteger(data?.playback?.frames) ? data.playback.frames : 20,
    fps: Number.isInteger(data?.playback?.fps) ? data.playback.fps : 24,
    mode: typeof data?.playback?.mode === "string" ? data.playback.mode : "oneshot"
  };
  const pipeline = data?.pipeline === "mc3d" ? "mc3d" : "pixel";
  const category = typeof data?.category === "string" ? data.category : "";
  const subtype = typeof data?.subtype === "string" ? data.subtype : "";
  const shaderIds = nodes
    .filter(n => n && !n.bypass && n.type === "mc_shader" && n.data?.assetId)
    .map(n => n.data.assetId);
  const tags = [...new Set([
    "curated", "featured", pipeline, pipeline === "mc3d" ? "3d" : "2d",
    category, subtype, shapeKind, playback.mode, paletteId,
    ...elArr, ...traits, ...shaderIds
  ].filter(Boolean))];

  return {
    id,
    dataId,
    file: fileName,
    fileName,
    name: typeof data?.name === "string" ? data.name : id,
    category,
    subtype,
    pipeline,
    elements: [...elArr],
    paletteId,
    palette: paletteId,
    traits,
    shapeKind,
    playbackMode: playback.mode,
    frames: playback.frames,
    fps: playback.fps,
    playback,
    nodes: nodes.length,
    curated: true,
    featured: true,
    tags
  };
}

// @section make_search_blob | 为单条模板元数据预构建小写全文检索索引串
function makeSearchBlob(meta) {
  return [
    meta.id,
    meta.dataId,
    meta.fileName,
    meta.name,
    meta.category,
    meta.subtype,
    meta.pipeline,
    meta.paletteId,
    meta.shapeKind,
    meta.playbackMode,
    ...meta.elements,
    ...meta.traits,
    ...meta.tags
  ].join(" ").toLowerCase();
}

// @section count_facets | 聚合模板元数据数组的多维分面计数表
function computeFacets(metaList) {
  const pipelines = {};
  const categories = {};
  const elements = {};
  const palettes = {};
  const traits = {};
  const shapeKinds = {};
  const playbackModes = {};
  const inc = (map, k) => { if (k) map[k] = (map[k] || 0) + 1; };

  for (let i = 0; i < metaList.length; i++) {
    const m = metaList[i];
    inc(pipelines, m.pipeline);
    inc(categories, m.category);
    inc(palettes, m.paletteId);
    inc(shapeKinds, m.shapeKind);
    inc(playbackModes, m.playbackMode);
    for (let j = 0; j < m.elements.length; j++) inc(elements, m.elements[j]);
    for (let j = 0; j < m.traits.length; j++) inc(traits, m.traits[j]);
  }
  return { pipelines, categories, elements, palettes, traits, shapeKinds, playbackModes };
}

// @section clone_meta | 返回防外部污染的模板元数据浅深拷贝
function cloneMeta(m) {
  return {
    ...m,
    elements: [...m.elements],
    traits: [...m.traits],
    playback: { ...m.playback },
    tags: [...m.tags]
  };
}

// @section init_catalog | 一次性惰性初始化 2,600 套模板全量索引与查找映射
let _catalog = null;

function ensureCatalog() {
  if (_catalog) return _catalog;

  const entries = [];
  const metas = [];
  const searchBlobs = [];
  const byId = new Map();
  const aliasToId = new Map();

  // 1. Curated 26 legacy templates ALWAYS ordered first
  for (let i = 0; i < CURATED_TEMPLATE_FILES.length; i++) {
    const fileName = CURATED_TEMPLATE_FILES[i];
    const id = fileName.replace(/\.vfx\.json$/, "");
    const raw = CURATED_TEMPLATE_DATA[id];
    const meta = extractCuratedMeta(fileName, raw);
    const entry = { id, meta, curated: true, raw, build: null };
    entries.push(entry);
    metas.push(meta);
    searchBlobs.push(makeSearchBlob(meta));
    byId.set(id, entry);
    aliasToId.set(id.toLowerCase(), id);
    aliasToId.set(fileName.toLowerCase(), id);
    if (meta.dataId && !aliasToId.has(meta.dataId.toLowerCase())) {
      aliasToId.set(meta.dataId.toLowerCase(), id);
    }
  }

  // 2. Procedural 2,178 2D + 396 MC 3D templates
  const procedural = [...build2dRecipes(), ...buildMc3dRecipes()];
  for (let i = 0; i < procedural.length; i++) {
    const item = procedural[i];
    const entry = { id: item.id, meta: item.meta, curated: false, raw: null, build: item.build };
    entries.push(entry);
    metas.push(item.meta);
    searchBlobs.push(makeSearchBlob(item.meta));
    byId.set(item.id, entry);
    aliasToId.set(item.id.toLowerCase(), item.id);
    aliasToId.set(item.meta.fileName.toLowerCase(), item.id);
    if (item.meta.dataId && !aliasToId.has(item.meta.dataId.toLowerCase())) {
      aliasToId.set(item.meta.dataId.toLowerCase(), item.id);
    }
  }

  let pixel = 0;
  let mc3d = 0;
  let curated = 0;
  for (let i = 0; i < metas.length; i++) {
    if (metas[i].pipeline === "mc3d") mc3d++;
    else pixel++;
    if (metas[i].curated) curated++;
  }
  const facets = computeFacets(metas);
  const stats = {
    total: metas.length,
    pixel,
    mc3d,
    curated,
    procedural: metas.length - curated,
    facets
  };

  _catalog = {
    entries,
    metas,
    searchBlobs,
    byId,
    aliasToId,
    stats,
    lru: new Map()
  };
  return _catalog;
}

export const TEMPLATE_COUNT = 2600;

// @section lru_get_template | 通过 64 槽位 LRU 缓存惰性物化并返回模板深拷贝
function materializeCached(cat, entry) {
  const hit = cat.lru.get(entry.id);
  if (hit) {
    cat.lru.delete(entry.id);
    cat.lru.set(entry.id, hit);
    return structuredClone(hit);
  }
  const built = entry.curated ? entry.raw : entry.build();
  cat.lru.set(entry.id, built);
  if (cat.lru.size > LRU_CAPACITY) {
    const oldestKey = cat.lru.keys().next().value;
    cat.lru.delete(oldestKey);
  }
  return structuredClone(built);
}

// @section resolve_template_id | 按模板标识、内部 dataId 或文件名 O(1) 大小写不敏感解析规范标识
export function resolveTemplateId(idOrFile) {
  if (typeof idOrFile !== "string") return null;
  const raw = idOrFile.trim().toLowerCase();
  if (!raw) return null;
  const cat = ensureCatalog();
  const direct = cat.aliasToId.get(raw);
  if (direct) return direct;
  if (raw.endsWith(".vfx.json")) {
    const stem = raw.slice(0, -9);
    const byStem = cat.aliasToId.get(stem);
    if (byStem) return byStem;
  }
  return null;
}

// @section has_template | 判断指定标识或文件名是否命中内置模板目录
export function hasTemplate(idOrFile) {
  return resolveTemplateId(idOrFile) !== null;
}

// @section get_template_stats | 返回全局模板总数、管线分布与全部分面统计
export function getTemplateStats() {
  const { stats } = ensureCatalog();
  return {
    total: stats.total,
    pixel: stats.pixel,
    mc3d: stats.mc3d,
    curated: stats.curated,
    procedural: stats.procedural,
    facets: {
      pipelines: { ...stats.facets.pipelines },
      categories: { ...stats.facets.categories },
      elements: { ...stats.facets.elements },
      palettes: { ...stats.facets.palettes },
      traits: { ...stats.facets.traits },
      shapeKinds: { ...stats.facets.shapeKinds },
      playbackModes: { ...stats.facets.playbackModes }
    }
  };
}

// @section get_template_meta | 按标识查询单套内置模板的完整元数据对象
export function getTemplateMeta(idOrFile) {
  const id = resolveTemplateId(idOrFile);
  if (!id) return null;
  const entry = ensureCatalog().byId.get(id);
  return entry ? cloneMeta(entry.meta) : null;
}

// @section get_template_by_id | 按标识惰性物化单套内置模板并返回独立 vfx-file/1 深拷贝
export function getTemplateById(idOrFile) {
  const id = resolveTemplateId(idOrFile);
  if (!id) return null;
  const cat = ensureCatalog();
  const entry = cat.byId.get(id);
  return entry ? materializeCached(cat, entry) : null;
}

// @section list_template_meta | 按关键词、多维分面与分页参数过滤查询模板元数据列表
export function listTemplateMeta(opts = {}) {
  const o = opts && typeof opts === "object" ? opts : {};
  const cat = ensureCatalog();
  const q = typeof o.q === "string" ? o.q.trim().toLowerCase() : "";
  const qTokens = q ? q.split(/\s+/).filter(Boolean) : null;
  const pipeline = typeof o.pipeline === "string" && o.pipeline.trim() ? o.pipeline.trim() : "";
  const category = typeof o.category === "string" && o.category.trim() ? o.category.trim() : "";
  const subtype = typeof o.subtype === "string" && o.subtype.trim() ? o.subtype.trim() : "";
  const element = typeof o.element === "string" && o.element.trim() ? o.element.trim() : "";
  const palette = typeof o.palette === "string" && o.palette.trim() ? o.palette.trim() : "";
  const trait = typeof o.trait === "string" && o.trait.trim() ? o.trait.trim() : "";
  const shapeKind = typeof o.shapeKind === "string" && o.shapeKind.trim() ? o.shapeKind.trim() : "";
  const playbackMode = typeof o.playbackMode === "string" && o.playbackMode.trim() ? o.playbackMode.trim() : "";
  const tag = typeof o.tag === "string" && o.tag.trim() ? o.tag.trim().toLowerCase() : "";
  const curatedOnly = Boolean(o.curatedOnly);
  const featuredOnly = Boolean(o.featuredOnly);

  const hasFilter = Boolean(
    qTokens || pipeline || category || subtype || element || palette
    || trait || shapeKind || playbackMode || tag || curatedOnly || featuredOnly
  );

  let matched;
  if (!hasFilter) {
    matched = cat.metas;
  } else {
    matched = [];
    for (let i = 0; i < cat.metas.length; i++) {
      const m = cat.metas[i];
      if (curatedOnly && !m.curated) continue;
      if (featuredOnly && !m.featured) continue;
      if (pipeline && m.pipeline !== pipeline) continue;
      if (category && m.category !== category) continue;
      if (subtype && m.subtype !== subtype) continue;
      if (element && !m.elements.includes(element)) continue;
      if (palette && m.paletteId !== palette) continue;
      if (trait && !m.traits.includes(trait)) continue;
      if (shapeKind && m.shapeKind !== shapeKind) continue;
      if (playbackMode && m.playbackMode !== playbackMode) continue;
      if (tag && !m.tags.some(t => t.toLowerCase() === tag)) continue;
      if (qTokens) {
        const blob = cat.searchBlobs[i];
        let ok = true;
        for (let k = 0; k < qTokens.length; k++) {
          if (!blob.includes(qTokens[k])) { ok = false; break; }
        }
        if (!ok) continue;
      }
      matched.push(m);
    }
  }

  const total = cat.metas.length;
  const filtered = matched.length;
  const offset = Number.isFinite(o.offset) && o.offset > 0 ? Math.floor(o.offset) : 0;
  const hasLimit = Number.isFinite(o.limit) && o.limit >= 0;
  const limit = hasLimit ? Math.floor(o.limit) : filtered;
  const end = Math.min(filtered, offset + limit);
  const slice = matched.slice(offset, end).map(cloneMeta);
  const facets = hasFilter ? computeFacets(matched) : getTemplateStats().facets;

  return {
    total,
    filtered,
    offset,
    limit,
    hasMore: end < filtered,
    facets,
    templates: slice
  };
}

// @section iterate_all_templates | 流式遍历全部 2,600 套模板（不在内存中常驻全部图载荷）
export function* iterateAllTemplates() {
  const cat = ensureCatalog();
  for (let i = 0; i < cat.entries.length; i++) {
    const entry = cat.entries[i];
    const data = entry.curated ? structuredClone(entry.raw) : entry.build();
    yield { meta: cloneMeta(entry.meta), data };
  }
}
