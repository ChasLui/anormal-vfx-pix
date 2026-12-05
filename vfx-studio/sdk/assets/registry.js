/**
 * Unified Asset Registry: Textures (preset brushes), Bodies, Traits, Elements, Palettes.
 * Supports runtime injection of user-created custom 7-step palettes.
 */
import { hexToRgb } from "../core/math.js";

import crescentBlade from "./textures/crescent_blade.js";
import inkBrush from "./textures/ink_brush.js";
import arcLightning from "./textures/arc_lightning.js";
import flameRibbon from "./textures/flame_ribbon.js";
import shardEdge from "./textures/shard_edge.js";

import bodies from "./bodies/index.js";

import afterimage from "./traits/afterimage.js";
import edgeCrackle from "./traits/edge_crackle.js";
import fbmErosion from "./traits/fbm_erosion.js";
import glitchTear from "./traits/glitch_tear.js";
import impactFrame from "./traits/impact_frame.js";
import crossFlare from "./traits/cross_flare.js";
import shockRings from "./traits/shock_rings.js";

import elements from "./elements/index.js";
import palettes from "./palettes/index.js";

export const ASSET_TYPES = ["texture", "body", "trait", "element", "palette"];

const prepareAsset = a => {
  const base = { ...a };
  if (a.palette || a.colors) base.rgb = (a.palette || a.colors).map(hexToRgb);
  return base;
};

export const BUILTIN = {
  texture: [crescentBlade, inkBrush, arcLightning, flameRibbon, shardEdge].map(prepareAsset),
  body: bodies.map(prepareAsset),
  trait: [afterimage, edgeCrackle, fbmErosion, glitchTear, impactFrame, crossFlare, shockRings].map(prepareAsset),
  element: elements.map(prepareAsset),
  palette: palettes.map(prepareAsset)
};

let registrySeq = 0;

export function createRegistry(customPalettes = [], extraAssets = []) {
  const maps = {};
  const registryId = ++registrySeq;
  let revision = 0;
  for (const type of ASSET_TYPES) maps[type] = new Map(BUILTIN[type].map(a => [a.id, a]));
  const register = (type, asset) => {
    if (!maps[type] || !asset?.id) return;
    maps[type].set(asset.id, prepareAsset({ ...asset, type }));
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
