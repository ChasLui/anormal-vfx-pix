/**
 * Shared constants for Pixel VFX Studio: elements, node types, and preview labels.
 * Single source of truth used by Studio App, server.mjs, CLI (vfx.mjs), and Skill workflows.
 */

export const ELEMENTS = [
  { id: "fire", name: "火", color: "#ff7a33" },
  { id: "ice", name: "冰", color: "#58d6ff" },
  { id: "lightning", name: "雷", color: "#7b93ff" },
  { id: "dark", name: "暗", color: "#b56bff" },
  { id: "holy", name: "圣", color: "#ffd866" },
  { id: "poison", name: "毒", color: "#8ee640" },
  { id: "physical", name: "物理", color: "#cbd2de" },
  { id: "arcane", name: "奥术", color: "#ff70b8" },
  { id: "wind", name: "风", color: "#69dfb9" },
  { id: "water", name: "水", color: "#4cb8f0" },
  { id: "earth", name: "土", color: "#c9924c" },
  { id: "blood", name: "血", color: "#e03e46" }
];

export const ELEMENT_IDS = ELEMENTS.map(e => e.id);

export const ASSET_ROLE_LABELS = {
  custom_shape: "自定义形态",
  ribbon: "条带斩击",
  curve: "条带斩击",
  body: "爆发主体",
  projectile: "弹道飞行",
  beam: "激光射线",
  emitter: "循环状态",
  texture: "预设笔触",
  trait: "动态修饰",
  element: "物理粒子",
  palette: "色板",
  mc_shader: "MC 3D着色器",
  mc_postfx: "MC 后处理"
};

export const ANCHOR_LABELS = {
  weapon: "纯特效",
  target: "目标受击",
  ground: "地面爆发",
  caster_to_target: "弹道命中",
  body: "角色环绕",
  caster: "聚能中心"
};

export const PLAYBACK_LABELS = {
  oneshot: "单次播放",
  loop: "无缝循环",
  travel: "路径飞行"
};

export const PIPELINE_MODES = ["pixel", "mc3d"];

export const PIXEL_NODE_TYPES = new Set([
  "custom_shape", "ribbon", "curve", "body", "projectile", "beam", "emitter",
  "texture", "trait", "element", "palette", "mc_shader", "mc_postfx"
]);

export const MC_NODE_TYPES = new Set(["mc_shader", "mc_postfx"]);

export const LAYER_NODE_TYPES = new Set([
  "custom_shape", "ribbon", "curve", "body", "projectile", "beam", "emitter"
]);

// @section get_element | 按元素标识查询元素元数据
export function getElement(id) {
  return ELEMENTS.find(e => e.id === id) || null;
}
