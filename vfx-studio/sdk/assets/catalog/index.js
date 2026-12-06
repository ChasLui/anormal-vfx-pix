import {
  STYLE_VARIANTS_99,
  filterAndPaginateMetas,
  makeAssetSearchBlob
} from "./shared.js";
import { buildPaletteVariantMeta, materializePaletteVariant } from "./palettes.js";
import { buildTextureVariantMeta, materializeTextureVariant } from "./textures.js";
import { buildBodyVariantMeta, materializeBodyVariant } from "./bodies.js";
import { buildTraitVariantMeta, materializeTraitVariant } from "./traits.js";
import { buildElementVariantMeta, materializeElementVariant } from "./elements.js";
import { buildMcShaderVariantMeta, materializeMcShaderVariant } from "./mc-shaders.js";
import { buildMcPostFxVariantMeta, materializeMcPostFxVariant } from "./mc-postfx.js";

export const ASSET_TYPES = Object.freeze([
  "texture", "body", "trait", "element", "palette", "mc_shader", "mc_postfx"
]);
const ASSET_TYPE_SET = new Set(ASSET_TYPES);

export const VARIANTS_PER_CURATED = STYLE_VARIANTS_99.length;
export const LRU_PER_TYPE = 256;

export const CURATED_ASSET_COUNTS = Object.freeze({
  texture: 9,
  body: 14,
  trait: 13,
  element: 11,
  palette: 23,
  mc_shader: 6,
  mc_postfx: 6
});

export const BUILTIN_ASSET_COUNTS = Object.freeze({
  texture: CURATED_ASSET_COUNTS.texture * (1 + VARIANTS_PER_CURATED),
  body: CURATED_ASSET_COUNTS.body * (1 + VARIANTS_PER_CURATED),
  trait: CURATED_ASSET_COUNTS.trait * (1 + VARIANTS_PER_CURATED),
  element: CURATED_ASSET_COUNTS.element * (1 + VARIANTS_PER_CURATED),
  palette: CURATED_ASSET_COUNTS.palette * (1 + VARIANTS_PER_CURATED),
  mc_shader: CURATED_ASSET_COUNTS.mc_shader * (1 + VARIANTS_PER_CURATED),
  mc_postfx: CURATED_ASSET_COUNTS.mc_postfx * (1 + VARIANTS_PER_CURATED)
});

const GENERATORS = Object.freeze(Object.assign(Object.create(null), {
  texture: { buildMeta: buildTextureVariantMeta, materialize: materializeTextureVariant },
  body: { buildMeta: buildBodyVariantMeta, materialize: materializeBodyVariant },
  trait: { buildMeta: buildTraitVariantMeta, materialize: materializeTraitVariant },
  element: { buildMeta: buildElementVariantMeta, materialize: materializeElementVariant },
  palette: { buildMeta: buildPaletteVariantMeta, materialize: materializePaletteVariant },
  mc_shader: { buildMeta: buildMcShaderVariantMeta, materialize: materializeMcShaderVariant },
  mc_postfx: { buildMeta: buildMcPostFxVariantMeta, materialize: materializeMcPostFxVariant }
}));

let _curatedSources = null;
let _prepareAsset = null;
const _typeIndices = Object.create(null);
const _builtinAssetRefs = new WeakSet();

// @section is_builtin_asset_ref | O(1) 判断资产对象引用是否属于只读内置资产目录
export function isBuiltinAssetRef(asset) {
  return Boolean(asset && typeof asset === "object" && _builtinAssetRefs.has(asset));
}

// @section freeze_asset | 冻结内置资产对象及其嵌套结构以防止缓存污染
export function freezeAsset(asset) {
  if (!asset || typeof asset !== "object") return asset;
  if (Array.isArray(asset.colors)) Object.freeze(asset.colors);
  if (Array.isArray(asset.palette)) Object.freeze(asset.palette);
  if (Array.isArray(asset.rgb)) {
    for (let i = 0; i < asset.rgb.length; i++) {
      if (Array.isArray(asset.rgb[i])) Object.freeze(asset.rgb[i]);
    }
    Object.freeze(asset.rgb);
  }
  if (asset.motion && typeof asset.motion === "object") Object.freeze(asset.motion);
  if (asset.audio && typeof asset.audio === "object") Object.freeze(asset.audio);
  if (asset.derive && typeof asset.derive === "object") Object.freeze(asset.derive);
  if (Array.isArray(asset.tags)) Object.freeze(asset.tags);
  if (asset.params && typeof asset.params === "object") {
    for (const key of Object.keys(asset.params)) {
      const spec = asset.params[key];
      if (spec && typeof spec === "object") {
        if (Array.isArray(spec.options)) {
          for (let i = 0; i < spec.options.length; i++) {
            if (spec.options[i] && typeof spec.options[i] === "object") {
              Object.freeze(spec.options[i]);
            }
          }
          Object.freeze(spec.options);
        }
        Object.freeze(spec);
      }
    }
    Object.freeze(asset.params);
  }
  const frozen = Object.freeze(asset);
  _builtinAssetRefs.add(frozen);
  return frozen;
}

// @section curated_meta_from_asset | 为精选基准资产提取统一元数据条目
export function buildCuratedMeta(type, asset) {
  const extraTags = [];
  if (asset.archetype) extraTags.push(asset.archetype);
  if (asset.stage) extraTags.push(asset.stage);
  if (asset.shaderKind) extraTags.push(asset.shaderKind);
  if (asset.blendMode) extraTags.push(asset.blendMode);
  if (asset.audio?.material) extraTags.push(asset.audio.material);
  if (asset.audioKit) extraTags.push(asset.audioKit);
  if (type === "element") {
    extraTags.push("粒子");
    if (asset.name) extraTags.push(`${asset.name}粒子`);
  }
  if (type === "mc_shader" || type === "mc_postfx") extraTags.push("3d");
  const tags = [...new Set(["curated", type, asset.id, ...extraTags].filter(Boolean))];
  return {
    id: asset.id,
    type,
    name: asset.name || asset.id,
    description: asset.description || "",
    family: asset.id,
    baseId: asset.id,
    curated: true,
    tags
  };
}

// @section init_catalog_sources | 绑定精选资产数组与准备函数（零预物化冷启动）
export function initCatalogSources(curatedByType, prepareAssetFn) {
  const nextSources = Object.create(null);
  if (curatedByType && typeof curatedByType === "object") {
    for (const type of ASSET_TYPES) {
      if (Array.isArray(curatedByType[type])) {
        nextSources[type] = curatedByType[type].slice();
      }
    }
  }
  _curatedSources = nextSources;
  _prepareAsset = prepareAssetFn;
  for (const type of ASSET_TYPES) {
    delete _typeIndices[type];
  }
}

// @section ensure_type_index | 按类型惰性构建轻量元数据索引与 O(1) 查找映射
function ensureTypeIndex(type) {
  if (typeof type !== "string" || !ASSET_TYPE_SET.has(type) || !_curatedSources) return null;
  const existing = _typeIndices[type];
  if (existing) return existing;
  if (!_curatedSources[type]) return null;

  const curatedList = _curatedSources[type];
  const gen = GENERATORS[type];
  const curatedPrepared = new Array(curatedList.length);
  const curatedById = new Map();
  const metas = [];
  const metaById = new Map();
  const searchBlobs = [];
  const variantSpecById = new Map();

  for (let i = 0; i < curatedList.length; i++) {
    const raw = curatedList[i];
    const meta = buildCuratedMeta(type, raw);
    const prepared = freezeAsset(_prepareAsset({
      ...raw,
      type,
      family: meta.family,
      baseId: meta.baseId,
      curated: true,
      tags: meta.tags.slice()
    }));
    curatedPrepared[i] = prepared;
    curatedById.set(prepared.id, prepared);
    metas.push(meta);
    metaById.set(meta.id, meta);
    searchBlobs.push(makeAssetSearchBlob(meta));
  }

  for (let i = 0; i < curatedList.length; i++) {
    const base = curatedPrepared[i];
    for (let v = 0; v < VARIANTS_PER_CURATED; v++) {
      const meta = gen.buildMeta(base, v);
      metas.push(meta);
      metaById.set(meta.id, meta);
      searchBlobs.push(makeAssetSearchBlob(meta));
      variantSpecById.set(meta.id, { base, variantIdx: v, meta });
    }
  }

  const idx = {
    type,
    curatedPrepared,
    curatedById,
    metas,
    metaById,
    searchBlobs,
    variantSpecById,
    lru: new Map(),
    allPreparedCache: null
  };
  _typeIndices[type] = idx;
  return idx;
}

// @section clone_meta_entry | 返回防外部污染的单条元数据拷贝
function cloneMeta(m) {
  return {
    id: m.id,
    type: m.type,
    name: m.name,
    description: m.description,
    family: m.family,
    baseId: m.baseId,
    curated: Boolean(m.curated),
    tags: Array.isArray(m.tags) ? m.tags.slice() : []
  };
}

// @section has_catalog_asset | O(1) 判断内置目录中是否存在指定资产标识
export function hasCatalogAsset(type, id) {
  if (typeof id !== "string" || !id) return false;
  const idx = ensureTypeIndex(type);
  return idx ? idx.metaById.has(id) : false;
}

// @section get_catalog_meta | O(1) 获取指定内置资产的轻量元数据
export function getCatalogMeta(type, id) {
  if (typeof id !== "string" || !id) return null;
  const idx = ensureTypeIndex(type);
  if (!idx) return null;
  const m = idx.metaById.get(id);
  return m ? cloneMeta(m) : null;
}

// @section get_catalog_asset | O(1) 获取或按需物化内置资产并维护每类型 256 项 LRU 缓存
export function getCatalogAsset(type, id) {
  if (typeof id !== "string" || !id) return null;
  const idx = ensureTypeIndex(type);
  if (!idx) return null;

  const curatedHit = idx.curatedById.get(id);
  if (curatedHit) return curatedHit;

  const lruHit = idx.lru.get(id);
  if (lruHit) {
    idx.lru.delete(id);
    idx.lru.set(id, lruHit);
    return lruHit;
  }

  const spec = idx.variantSpecById.get(id);
  if (!spec) return null;

  const raw = GENERATORS[type].materialize(spec.base, spec.variantIdx, spec.meta);
  const prepared = freezeAsset(_prepareAsset(raw));
  if (idx.lru.size >= LRU_PER_TYPE) {
    const oldest = idx.lru.keys().next().value;
    idx.lru.delete(oldest);
  }
  idx.lru.set(id, prepared);
  return prepared;
}

// @section list_curated_assets | 返回指定类型的精选内置资产浅拷贝数组
export function listCuratedAssets(type) {
  const idx = ensureTypeIndex(type);
  return idx ? idx.curatedPrepared.slice() : [];
}

// @section list_all_catalog_assets | 返回指定类型的全量内置资产数组（按需惰性物化并缓存）
export function listAllCatalogAssets(type) {
  const idx = ensureTypeIndex(type);
  if (!idx) return [];
  if (!idx.allPreparedCache) {
    const gen = GENERATORS[type];
    const total = idx.metas.length;
    const out = new Array(total);
    const curatedLen = idx.curatedPrepared.length;
    for (let i = 0; i < curatedLen; i++) {
      out[i] = idx.curatedPrepared[i];
    }
    for (let i = curatedLen; i < total; i++) {
      const m = idx.metas[i];
      const hit = idx.lru.get(m.id);
      if (hit) {
        out[i] = hit;
      } else {
        const spec = idx.variantSpecById.get(m.id);
        out[i] = freezeAsset(_prepareAsset(gen.materialize(spec.base, spec.variantIdx, spec.meta)));
      }
    }
    idx.allPreparedCache = out;
  }
  return idx.allPreparedCache.slice();
}

// @section query_catalog_type | 对单类型资产元数据执行快速多词搜索、族分面统计与分页
export function queryCatalogType(type, opts = {}, extraOverlayMetas = null, overrideIds = null) {
  const idx = ensureTypeIndex(type);
  if (!idx) {
    return {
      total: 0,
      offset: 0,
      limit: Number.isFinite(opts?.limit) ? opts.limit : 60,
      items: [],
      facets: { families: {}, curatedCount: 0, totalCount: 0 }
    };
  }
  if (!extraOverlayMetas || extraOverlayMetas.length === 0) {
    return filterAndPaginateMetas(idx.metas, idx.searchBlobs, opts);
  }

  const mergedMetas = [];
  const mergedBlobs = [];
  const overlayById = new Map();
  for (let i = 0; i < extraOverlayMetas.length; i++) {
    overlayById.set(extraOverlayMetas[i].id, extraOverlayMetas[i]);
  }
  const seen = new Set();
  const curatedLen = idx.curatedPrepared.length;
  for (let i = 0; i < curatedLen; i++) {
    const baseMeta = idx.metas[i];
    if (overrideIds && overrideIds.has(baseMeta.id) && overlayById.has(baseMeta.id)) {
      const om = overlayById.get(baseMeta.id);
      mergedMetas.push(om);
      mergedBlobs.push(makeAssetSearchBlob(om));
    } else {
      mergedMetas.push(baseMeta);
      mergedBlobs.push(idx.searchBlobs[i]);
    }
    seen.add(baseMeta.id);
  }
  for (let i = 0; i < extraOverlayMetas.length; i++) {
    const om = extraOverlayMetas[i];
    if (!seen.has(om.id) && !idx.metaById.has(om.id)) {
      mergedMetas.push(om);
      mergedBlobs.push(makeAssetSearchBlob(om));
      seen.add(om.id);
    }
  }
  for (let i = curatedLen; i < idx.metas.length; i++) {
    const baseMeta = idx.metas[i];
    if (overrideIds && overrideIds.has(baseMeta.id) && overlayById.has(baseMeta.id)) {
      const om = overlayById.get(baseMeta.id);
      mergedMetas.push(om);
      mergedBlobs.push(makeAssetSearchBlob(om));
    } else {
      mergedMetas.push(baseMeta);
      mergedBlobs.push(idx.searchBlobs[i]);
    }
    seen.add(baseMeta.id);
  }
  return filterAndPaginateMetas(mergedMetas, mergedBlobs, opts);
}

// @section get_catalog_stats | O(1) 返回全量 7 类内置与自定义节点库规模统计
export function getCatalogStats(customCountsByType = null) {
  const byType = {};
  let total = 0;
  let curated = 0;
  let procedural = 0;
  let custom = 0;
  for (let i = 0; i < ASSET_TYPES.length; i++) {
    const t = ASSET_TYPES[i];
    const cCount = CURATED_ASSET_COUNTS[t];
    const bCount = BUILTIN_ASSET_COUNTS[t];
    const pCount = bCount - cCount;
    const xCount = customCountsByType ? (customCountsByType[t] || 0) : 0;
    const tTotal = bCount + xCount;
    byType[t] = {
      total: tTotal,
      builtin: bCount,
      curated: cCount,
      procedural: pCount,
      custom: xCount
    };
    total += tTotal;
    curated += cCount;
    procedural += pCount;
    custom += xCount;
  }
  return { total, builtin: curated + procedural, curated, procedural, custom, byType };
}
