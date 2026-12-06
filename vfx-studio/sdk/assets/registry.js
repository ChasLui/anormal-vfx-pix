import { hexToRgb } from "../core/math.js";
import { derivePaletteColors } from "../core/palette-derive.js";

import crescentBlade from "./textures/crescent_blade.js";
import inkBrush from "./textures/ink_brush.js";
import arcLightning from "./textures/arc_lightning.js";
import flameRibbon from "./textures/flame_ribbon.js";
import shardEdge from "./textures/shard_edge.js";
import windVortex from "./textures/wind_vortex.js";
import waterWave from "./textures/water_wave.js";
import thornVine from "./textures/thorn_vine.js";
import runeRibbon from "./textures/rune_ribbon.js";

import bodies from "./bodies/index.js";

import afterimage from "./traits/afterimage.js";
import edgeCrackle from "./traits/edge_crackle.js";
import fbmErosion from "./traits/fbm_erosion.js";
import glitchTear from "./traits/glitch_tear.js";
import impactFrame from "./traits/impact_frame.js";
import crossFlare from "./traits/cross_flare.js";
import shockRings from "./traits/shock_rings.js";
import chromaticSplit from "./traits/chromatic_split.js";
import speedLines from "./traits/speed_lines.js";
import gravityPull from "./traits/gravity_pull.js";
import pixelDither from "./traits/pixel_dither.js";
import heatShimmer from "./traits/heat_shimmer.js";
import runicOrbit from "./traits/runic_orbit.js";

import elements from "./elements/index.js";
import palettes from "./palettes/index.js";
import mcShaders from "./mc-shaders/index.js";
import mcPostFx from "./mc-postfx/index.js";

import {
  ASSET_TYPES as CATALOG_ASSET_TYPES,
  CURATED_ASSET_COUNTS,
  BUILTIN_ASSET_COUNTS,
  buildCuratedMeta,
  freezeAsset,
  isBuiltinAssetRef,
  initCatalogSources,
  hasCatalogAsset,
  getCatalogMeta,
  getCatalogAsset,
  listCuratedAssets,
  listAllCatalogAssets,
  queryCatalogType,
  getCatalogStats
} from "./catalog/index.js";

export const ASSET_TYPES = [...CATALOG_ASSET_TYPES];
export { CURATED_ASSET_COUNTS, BUILTIN_ASSET_COUNTS, isBuiltinAssetRef };

const ASSET_TYPE_SET = new Set(ASSET_TYPES);
const FORBIDDEN_IDS = new Set(["__proto__", "constructor", "prototype"]);
const FALLBACK_MONO_COLORS = Object.freeze([
  "#0d0f14", "#2a2f3a", "#4a5262", "#737d90", "#a3acbd", "#d4d9e3", "#ffffff"
]);

// @section canon_palette_derive | 规范化色板派生参数将 satScale 统一映射为 saturation
function canonDerive(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = { ...raw };
  if (out.saturation === undefined && out.satScale !== undefined) {
    out.saturation = out.satScale;
  }
  delete out.satScale;
  return out;
}

// @section resolve_custom_palette_batch | 拓扑无关解析多跳与乱序自定义色板批次并烘焙七阶色表
export function resolveCustomPaletteBatch(customPalettes, lookupBasePalette = id => getCatalogAsset("palette", id)) {
  if (!Array.isArray(customPalettes) || customPalettes.length === 0) return [];
  const lookup = typeof lookupBasePalette === "function"
    ? lookupBasePalette
    : (id => getCatalogAsset("palette", id));

  const entriesById = new Map();
  for (let i = 0; i < customPalettes.length; i++) {
    const cp = customPalettes[i];
    if (!cp || typeof cp !== "object" || typeof cp.id !== "string") continue;
    const cleanId = cp.id.trim();
    if (!cleanId || FORBIDDEN_IDS.has(cleanId)) continue;
    entriesById.set(cleanId, cp);
  }

  const resolvedById = new Map();
  const visiting = new Set();

  const extractBaseColors = pal => {
    if (!pal || typeof pal !== "object") return null;
    if (Array.isArray(pal.colors) && pal.colors.length === 7) return pal.colors;
    if (Array.isArray(pal.palette) && pal.palette.length === 7) return pal.palette;
    if (Array.isArray(pal.colors) && pal.colors.length > 0) return pal.colors;
    if (Array.isArray(pal.palette) && pal.palette.length > 0) return pal.palette;
    return null;
  };

  const resolveColorsForRef = refId => {
    const cleanRef = typeof refId === "string" && refId.trim() ? refId.trim() : "mono";
    if (!visiting.has(cleanRef) && entriesById.has(cleanRef)) {
      const parentResolved = resolveEntry(cleanRef);
      const c = extractBaseColors(parentResolved);
      if (c) return c;
    }
    const basePal = lookup(cleanRef) || lookup("mono");
    return extractBaseColors(basePal) || FALLBACK_MONO_COLORS;
  };

  const resolveEntry = cleanId => {
    if (resolvedById.has(cleanId)) return resolvedById.get(cleanId);
    const raw = entriesById.get(cleanId);
    if (!raw) return null;

    visiting.add(cleanId);
    let result;
    try {
      const explicitColors = Array.isArray(raw.colors) && raw.colors.length === 7
        ? raw.colors
        : (Array.isArray(raw.palette) && raw.palette.length === 7 ? raw.palette : null);
      const deriveObj = canonDerive(raw.derive);

      if (explicitColors && !deriveObj) {
        const { derive: _unusedDerive, palette: _oldPal, ...rest } = raw;
        result = { ...rest, id: cleanId, colors: explicitColors.slice() };
      } else if (explicitColors && deriveObj) {
        const { derive: _bakedDerive, palette: _oldPal, ...rest } = raw;
        result = { ...rest, id: cleanId, colors: derivePaletteColors(explicitColors, deriveObj) };
      } else if (deriveObj) {
        const refId = (typeof raw.basePaletteId === "string" && raw.basePaletteId.trim())
          ? raw.basePaletteId.trim()
          : ((typeof raw.baseId === "string" && raw.baseId.trim()) ? raw.baseId.trim() : "mono");
        const parentColors = resolveColorsForRef(refId);
        const { derive: _bakedDerive, palette: _oldPal, ...rest } = raw;
        result = { ...rest, id: cleanId, colors: derivePaletteColors(parentColors, deriveObj) };
      } else {
        const { derive: _unusedDerive, ...rest } = raw;
        result = { ...rest, id: cleanId };
      }
    } finally {
      visiting.delete(cleanId);
    }

    resolvedById.set(cleanId, result);
    return result;
  };

  const out = [];
  for (const cleanId of entriesById.keys()) {
    const item = resolveEntry(cleanId);
    if (item) out.push(item);
  }
  return out;
}

// @section prepare_asset | 复制资产定义并预计算色板 RGB 三元组
const prepareAsset = a => {
  const base = { ...a };
  if (a.palette || a.colors) base.rgb = (a.palette || a.colors).map(hexToRgb);
  return base;
};

const RAW_CURATED = {
  texture: [crescentBlade, inkBrush, arcLightning, flameRibbon, shardEdge, windVortex, waterWave, thornVine, runeRibbon],
  body: bodies,
  trait: [
    afterimage, edgeCrackle, fbmErosion, glitchTear, impactFrame, crossFlare, shockRings,
    chromaticSplit, speedLines, gravityPull, pixelDither, heatShimmer, runicOrbit
  ],
  element: elements,
  palette: palettes,
  mc_shader: mcShaders,
  mc_postfx: mcPostFx
};

initCatalogSources(RAW_CURATED, prepareAsset);

// @section builtin_curated_init | 预构建 82 个精选内置资产表（保持原 ID 与行为零变动）
export const BUILTIN_CURATED = Object.freeze(
  Object.fromEntries(
    ASSET_TYPES.map(type => [
      type,
      Object.freeze(RAW_CURATED[type].map(raw => {
        const meta = buildCuratedMeta(type, raw);
        return freezeAsset(prepareAsset({
          ...raw,
          type,
          family: meta.family,
          baseId: meta.baseId,
          curated: true,
          tags: meta.tags.slice()
        }));
      }))
    ])
  )
);

// @section builtin_lazy_getters | 为全量 8,200 内置资产提供可枚举惰性缓存访问器
const _builtinCache = Object.create(null);
export const BUILTIN = {};
for (const type of ASSET_TYPES) {
  Object.defineProperty(BUILTIN, type, {
    enumerable: true,
    configurable: false,
    get() {
      if (!_builtinCache[type]) {
        _builtinCache[type] = listAllCatalogAssets(type);
      }
      return _builtinCache[type].slice();
    }
  });
}

// @section get_asset_catalog_stats | 返回内置或注册表节点库各类型规模统计
export function getAssetCatalogStats(registry = null) {
  if (registry && typeof registry.getStats === "function") {
    return registry.getStats();
  }
  return getCatalogStats();
}

const DEFAULT_CACHE_KEY = "builtin:0";
let registrySeq = 0;

// @section build_custom_meta | 为运行时注册的自定义或派生资产构造统一元数据条目
function buildCustomMeta(type, asset, existingMeta = null) {
  const baseId = asset.baseId || asset.basePaletteId || existingMeta?.baseId || asset.id;
  const family = asset.family || existingMeta?.family || (asset.baseId ? asset.baseId : "custom");
  const isCurated = Boolean(existingMeta?.curated);
  const extraTags = [];
  if (isCurated) extraTags.push("curated");
  if (asset.custom) extraTags.push("custom", "自定义");
  if (asset.aiGenerated) extraTags.push("ai");
  if (type === "element") {
    extraTags.push("粒子");
    if (asset.name) extraTags.push(`${asset.name}粒子`);
  }
  if (asset.archetype) extraTags.push(asset.archetype);
  if (asset.stage) extraTags.push(asset.stage);
  if (asset.shaderKind) extraTags.push(asset.shaderKind);
  const baseTags = Array.isArray(asset.tags) && asset.tags.length > 0
    ? asset.tags
    : ["custom", type, asset.id];
  const tags = [...new Set([...baseTags, ...extraTags].filter(Boolean))];
  return {
    id: asset.id,
    type,
    name: asset.name || asset.id,
    description: asset.description || "",
    family,
    baseId,
    curated: isCurated,
    tags
  };
}

// @section create_overlay_maps | 按需创建 O(custom) 增量覆写映射表集合
function createOverlayMaps() {
  const maps = Object.create(null);
  for (const type of ASSET_TYPES) {
    maps[type] = new Map();
  }
  return maps;
}

// @section create_registry | 创建基于 O(custom) 增量覆写与惰性目录索引的统一资产注册表
export function createRegistry(customPalettes = [], extraAssets = []) {
  const hasCustom = Array.isArray(customPalettes) && customPalettes.length > 0;
  const hasExtra = Array.isArray(extraAssets) && extraAssets.length > 0;
  let overlay = null;
  let overlayMeta = null;
  let registryId = 0;
  let revision = 0;

  const ensureOverlay = () => {
    if (!overlay) {
      overlay = createOverlayMaps();
      overlayMeta = createOverlayMaps();
      registryId = ++registrySeq;
    }
  };

  // @section registry_register | 注册自定义或派生资产并维护增量覆写映射与修订版本
  const register = (type, asset) => {
    if (!ASSET_TYPE_SET.has(type) || !asset || typeof asset !== "object") return;
    if (typeof asset.id !== "string") return;
    const cleanId = asset.id.trim();
    if (!cleanId || FORBIDDEN_IDS.has(cleanId)) return;
    ensureOverlay();
    let next = { ...asset, id: cleanId, type };
    if (
      type === "palette"
      && next.derive && typeof next.derive === "object" && !Array.isArray(next.derive)
    ) {
      const explicitColors = Array.isArray(next.colors) && next.colors.length === 7
        ? next.colors
        : (Array.isArray(next.palette) && next.palette.length === 7 ? next.palette : null);
      const deriveObj = canonDerive(next.derive);
      if (explicitColors && deriveObj) {
        const { derive: _bakedDerive, palette: _oldPal, ...rest } = next;
        next = { ...rest, colors: derivePaletteColors(explicitColors, deriveObj) };
      } else if (deriveObj) {
        const rawRef = next.basePaletteId || next.baseId || "mono";
        const refId = typeof rawRef === "string" && rawRef.trim() ? rawRef.trim() : "mono";
        const basePal = overlay.palette.get(refId)
          || getCatalogAsset("palette", refId)
          || getCatalogAsset("palette", "mono");
        const baseColors = basePal?.colors || basePal?.palette || FALLBACK_MONO_COLORS;
        const { derive: _bakedDerive, palette: _oldPal, ...rest } = next;
        next = { ...rest, colors: derivePaletteColors(baseColors, deriveObj) };
      }
    }
    const existingMeta = getCatalogMeta(type, next.id);
    const meta = buildCustomMeta(type, next, existingMeta);
    const prepared = prepareAsset({
      ...next,
      family: meta.family,
      baseId: meta.baseId,
      curated: meta.curated,
      tags: meta.tags.slice()
    });
    overlay[type].set(prepared.id, prepared);
    overlayMeta[type].set(prepared.id, meta);
    revision += 1;
  };

  if (hasCustom) {
    const resolvedCustom = resolveCustomPaletteBatch(customPalettes, id => getCatalogAsset("palette", id));
    for (const cp of resolvedCustom) {
      register("palette", { ...cp, custom: true });
    }
  }
  if (hasExtra) {
    for (const ex of extraAssets) {
      if (!ex || typeof ex !== "object" || !ex.type) continue;
      register(ex.type, {
        ...ex,
        aiGenerated: typeof ex.aiGenerated === "boolean" ? ex.aiGenerated : true
      });
    }
  }

  return {
    get: (type, id) => {
      if (typeof id !== "string" || !ASSET_TYPE_SET.has(type)) return null;
      const cleanId = id.trim();
      if (!cleanId) return null;
      if (overlay) {
        const hit = overlay[type].get(cleanId);
        if (hit) return hit;
      }
      return getCatalogAsset(type, cleanId);
    },
    has: (type, id) => {
      if (typeof id !== "string" || !ASSET_TYPE_SET.has(type)) return false;
      const cleanId = id.trim();
      if (!cleanId) return false;
      if (overlay && overlay[type].has(cleanId)) return true;
      return hasCatalogAsset(type, cleanId);
    },
    getMeta: (type, id) => {
      if (typeof id !== "string" || !ASSET_TYPE_SET.has(type)) return null;
      const cleanId = id.trim();
      if (!cleanId) return null;
      if (overlayMeta) {
        const hit = overlayMeta[type].get(cleanId);
        if (hit) return { ...hit, tags: hit.tags.slice() };
      }
      return getCatalogMeta(type, cleanId);
    },
    list: type => {
      if (!ASSET_TYPE_SET.has(type)) return [];
      const baseList = BUILTIN[type].slice();
      if (!overlay || overlay[type].size === 0) return baseList;
      const ov = overlay[type];
      const seen = new Set();
      for (let i = 0; i < baseList.length; i++) {
        const id = baseList[i].id;
        if (ov.has(id)) {
          baseList[i] = ov.get(id);
          seen.add(id);
        }
      }
      for (const [id, asset] of ov) {
        if (!seen.has(id)) baseList.push(asset);
      }
      return baseList;
    },
    listCurated: type => {
      if (!ASSET_TYPE_SET.has(type)) return [];
      const list = listCuratedAssets(type);
      if (!overlay || overlay[type].size === 0) return list;
      const ov = overlay[type];
      for (let i = 0; i < list.length; i++) {
        const id = list[i].id;
        if (ov.has(id)) list[i] = ov.get(id);
      }
      return list;
    },
    listCustom: type => {
      if (!ASSET_TYPE_SET.has(type) || !overlay) return [];
      return [...overlay[type].values()];
    },
    query: (type, opts = {}) => {
      if (!ASSET_TYPE_SET.has(type)) {
        return {
          total: 0,
          offset: 0,
          limit: Number.isFinite(opts?.limit) ? opts.limit : 60,
          items: [],
          facets: { families: {}, curatedCount: 0, totalCount: 0 }
        };
      }
      if (!overlayMeta || overlayMeta[type].size === 0) {
        return queryCatalogType(type, opts);
      }
      const extraMetas = [...overlayMeta[type].values()];
      const overrideIds = new Set(overlayMeta[type].keys());
      return queryCatalogType(type, opts, extraMetas, overrideIds);
    },
    getStats: () => {
      if (!overlay) return getCatalogStats();
      const customNewCounts = Object.create(null);
      for (const t of ASSET_TYPES) {
        let added = 0;
        for (const id of overlay[t].keys()) {
          if (!hasCatalogAsset(t, id)) added++;
        }
        customNewCounts[t] = added;
      }
      return getCatalogStats(customNewCounts);
    },
    register,
    get cacheKey() {
      return overlay ? `${registryId}:${revision}` : DEFAULT_CACHE_KEY;
    }
  };
}
