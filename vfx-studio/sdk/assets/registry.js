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

let registrySeq = 0;

// @section create_registry | 创建支持自定义色板与扩展资产的资产注册表
export function createRegistry(customPalettes = [], extraAssets = []) {
  const maps = {};
  const registryId = ++registrySeq;
  let revision = 0;
  for (const type of ASSET_TYPES) maps[type] = new Map(BUILTIN[type].map(a => [a.id, a]));
  const register = (type, asset) => {
    if (!maps[type] || !asset?.id) return;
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
  for (const cp of customPalettes) {
    register("palette", { ...cp, custom: true });
  }
  for (const ex of extraAssets) {
    if (ex?.type && ex?.id) register(ex.type, { ...ex, aiGenerated: true });
  }
  return {
    get: (type, id) => (id ? maps[type]?.get(id) || null : null),
    list: type => [...(maps[type]?.values() || [])],
    register,
    get cacheKey() { return `${registryId}:${revision}`; }
  };
}
