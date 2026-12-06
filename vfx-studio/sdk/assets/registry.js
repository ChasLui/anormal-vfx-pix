/**
 * Unified Asset Registry: Textures (preset brushes), Bodies, Traits, Elements, Palettes.
 * Supports runtime injection of user-created custom 7-step palettes.
 */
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

export const ASSET_TYPES = ["texture", "body", "trait", "element", "palette", "mc_shader", "mc_postfx"];

// @section prepare_asset | 复制资产定义并预计算色板 RGB 三元组
const prepareAsset = a => {
  const base = { ...a };
  if (a.palette || a.colors) base.rgb = (a.palette || a.colors).map(hexToRgb);
  return base;
};

export const BUILTIN = {
  texture: [crescentBlade, inkBrush, arcLightning, flameRibbon, shardEdge, windVortex, waterWave, thornVine, runeRibbon].map(prepareAsset),
  body: bodies.map(prepareAsset),
  trait: [
    afterimage, edgeCrackle, fbmErosion, glitchTear, impactFrame, crossFlare, shockRings,
    chromaticSplit, speedLines, gravityPull, pixelDither, heatShimmer, runicOrbit
  ].map(prepareAsset),
  element: elements.map(prepareAsset),
  palette: palettes.map(prepareAsset),
  mc_shader: mcShaders.map(prepareAsset),
  mc_postfx: mcPostFx.map(prepareAsset)
};

// @section builtin_maps_init | 预构建只读内置资产映射表以支持零拷贝默认注册表
const BUILTIN_MAPS = Object.create(null);
for (const type of ASSET_TYPES) {
  BUILTIN_MAPS[type] = new Map(BUILTIN[type].map(a => [a.id, a]));
}

const DEFAULT_CACHE_KEY = "builtin:0";
let registrySeq = 0;

// @section clone_builtin_maps | 按需克隆内置资产映射表用于写时复制隔离
function cloneBuiltinMaps() {
  const maps = Object.create(null);
  for (const type of ASSET_TYPES) {
    maps[type] = new Map(BUILTIN_MAPS[type]);
  }
  return maps;
}

// @section create_registry | 创建支持写时复制默认快路径与自定义扩展的资产注册表
export function createRegistry(customPalettes = [], extraAssets = []) {
  const hasCustom = Array.isArray(customPalettes) && customPalettes.length > 0;
  const hasExtra = Array.isArray(extraAssets) && extraAssets.length > 0;
  let maps = (hasCustom || hasExtra) ? cloneBuiltinMaps() : null;
  let registryId = (hasCustom || hasExtra) ? ++registrySeq : 0;
  let revision = 0;

  // @section registry_register | 注册自定义或派生资产并维护不可变写时复制状态
  const register = (type, asset) => {
    if (!BUILTIN_MAPS[type] || !asset?.id) return;
    if (!maps) {
      maps = cloneBuiltinMaps();
      registryId = ++registrySeq;
    }
    let next = { ...asset, type };
    if (
      type === "palette"
      && !(Array.isArray(next.colors) && next.colors.length === 7)
      && !(Array.isArray(next.palette) && next.palette.length === 7)
      && next.derive && typeof next.derive === "object" && !Array.isArray(next.derive)
    ) {
      const refId = next.basePaletteId || next.baseId || "mono";
      const basePal = maps.palette.get(refId) || maps.palette.get("mono");
      const baseColors = basePal?.colors || basePal?.palette || ["#0d0f14", "#2a2f3a", "#4a5262", "#737d90", "#a3acbd", "#d4d9e3", "#ffffff"];
      const { derive: _bakedDerive, ...rest } = next;
      next = { ...rest, colors: derivePaletteColors(baseColors, next.derive) };
    }
    maps[type].set(asset.id, prepareAsset(next));
    revision += 1;
  };

  if (hasCustom) {
    for (const cp of customPalettes) {
      register("palette", { ...cp, custom: true });
    }
  }
  if (hasExtra) {
    for (const ex of extraAssets) {
      if (ex?.type && ex?.id) register(ex.type, { ...ex, aiGenerated: true });
    }
  }

  return {
    get: (type, id) => {
      if (!id) return null;
      const table = maps ? maps[type] : BUILTIN_MAPS[type];
      return table ? (table.get(id) || null) : null;
    },
    list: type => {
      if (!maps) return BUILTIN[type] ? BUILTIN[type].slice() : [];
      return [...(maps[type]?.values() || [])];
    },
    register,
    get cacheKey() {
      return maps ? `${registryId}:${revision}` : DEFAULT_CACHE_KEY;
    }
  };
}
