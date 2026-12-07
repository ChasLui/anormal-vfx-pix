/**
 * High-Performance Infinite Pan/Zoom Node-Graph Canvas for `vfx-file/1` graphs.
 * Architecture for 100x scalability (up to thousands of nodes & wires at 60-120 FPS):
 * - 2D Uniform Spatial Hash Grids for O(k) viewport culling, marquee box-select, and hit-testing
 * - GPU-accelerated Viewport Canvas2D layer for infinite dot grid, frustum-culled batched wires,
 *   wire hover/click hit-testing, draft wire, and semantic-zoom LOD node proxy cards
 * - Viewport-virtualized + differentially-reconciled DOM `.gnode` cards with cached port metrics
 * - GPU-composited `translate3d()` positioning + rAF-coalesced pan/zoom/drag updates (zero layout thrashing)
 * - Graceful SVG fallback when Canvas2D is unavailable
 */
import { renderTexturePreview } from "../sdk/core/preview.js";
import { clamp } from "../sdk/core/math.js";
import { LAYER_NODE_TYPES, PIXEL_NODE_TYPES } from "../sdk/core/categories.js";
import { makeDefaultMotion } from "../sdk/core/vfx-file.js";
import { derivePaletteColors, PALETTE_DERIVE_PRESETS } from "../sdk/core/palette-derive.js";
import { esc, safeHex, cssEsc } from "./html.js";
import {
  SpatialGrid,
  NODE_DEFAULT_WIDTHS,
  NODE_DEFAULT_HEIGHTS,
  estimateNodeSize,
  estimatePortOffset,
  computeWireGeometry,
  hitTestCubicBezier
} from "./canvas-spatial.js";

const PALETTE_PRESET_LABELS = {
  shift_warm: "暖色偏移 (shift_warm)",
  shift_cool: "冷色偏移 (shift_cool)",
  high_contrast: "高对比 (high_contrast)",
  negative: "反相负片 (negative)",
  cyber_shift: "赛博色移 (cyber_shift)",
  golden_hour: "熔金暮光 (golden_hour)"
};

const SVG_NS = "http://www.w3.org/2000/svg";
const PORT_COLORS = {
  texture: "#a8b3cf",
  palette: "#c4a7e7",
  element: "#e09f67",
  trait: "#6ca6f8",
  shader: "#e5b567"
};
const NODE_ACCENT_COLORS = {
  texture: "#a8b3cf",
  palette: "#c4a7e7",
  element: "#e09f67",
  trait: "#6ca6f8",
  ribbon: "#86d3b2",
  curve: "#86d3b2",
  body: "#86d3b2",
  custom_shape: "#34d399",
  projectile: "#7cc4fa",
  beam: "#f4d37b",
  emitter: "#a5b4fc",
  mc_shader: "#e5b567",
  mc_postfx: "#eb6f92"
};

const LARGE_GRAPH_THRESHOLD = 64;
const MAX_DOM_NODES = 96;
const LOD_SCALE_THRESHOLD = 0.44;
const LOD_MAX_PINNED_SELECTED = 16;
const MIN_SCALE_NORMAL = 0.36;
const MIN_SCALE_LARGE = 0.12;
const MAX_SCALE = 2.0;

// @section is_allowed_node_type | 校验画布节点类型是否属于受支持集合
const isAllowedNodeType = type => PIXEL_NODE_TYPES.has(type);
const STAGE_LABELS = { trail: "轨迹", surface: "表面", deform: "形变", overlay: "叠加" };
// Keyed by texture object reference so hot-reloaded AI textures invalidate automatically without leaks
const texPreviewCache = new WeakMap();
// Cache curated+custom brush lists & option markup per registry instance
const brushSelectCache = new WeakMap();
// Assign monotonic integer IDs to texture/asset objects for O(1) signature comparison
const objIdentityMap = new WeakMap();
let nextObjIdentity = 1;
function objId(o) {
  if (!o || typeof o !== "object") return 0;
  let id = objIdentityMap.get(o);
  if (!id) {
    id = nextObjIdentity++;
    objIdentityMap.set(o, id);
  }
  return id;
}

// @section num_val | 将输入安全解析为有限数值并支持默认值回退
const numVal = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

// @section format_time_offset | 将整数或小数时间偏移格式化为可读帧文本
function formatTimeOffset(v) {
  const txt = Math.abs(v - Math.round(v)) < 1e-4 ? String(Math.round(v)) : String(Number(v.toFixed(2)));
  return v > 0 ? `+${txt}` : txt;
}

// @section read_derive_sat | 兼容读取 saturation 与历史别名 satScale 数值
function readDeriveSat(drv) {
  if (!drv || typeof drv !== "object") return 1;
  if (Number.isFinite(drv.saturation)) return drv.saturation;
  if (Number.isFinite(drv.satScale)) return drv.satScale;
  return 1;
}

// @section count_layer_adv_active | 统计图层高级管线倍增器中非默认配置项数量
function countLayerAdvActive(d) {
  let n = 0;
  if (d?.transform?.mirrorX) n++;
  if (d?.transform?.mirrorY) n++;
  if (numVal(d?.transform?.radialSymmetry, 1) > 1) n++;
  if (typeof d?.blend === "string" && d.blend !== "over") n++;
  if (Number.isFinite(d?.opacity) && d.opacity < 0.999) n++;
  if (Number.isFinite(d?.timeOffset) && Math.abs(d.timeOffset) >= 1e-4) n++;
  if (Number.isFinite(d?.timeScale) && Math.abs(d.timeScale - 1) >= 1e-4) n++;
  if (d?.seamlessLoop === true) n++;
  n += countPaletteDeriveActive(d?.paletteTransform);
  return n;
}

// @section count_palette_derive_active | 统计色板派生参数中非默认配置项数量
function countPaletteDeriveActive(drv) {
  if (!drv || typeof drv !== "object") return 0;
  let n = 0;
  if (typeof drv.preset === "string" && drv.preset in PALETTE_DERIVE_PRESETS) n++;
  if (Number.isFinite(drv.hueShift) && Math.abs(drv.hueShift) >= 1e-4) n++;
  const sat = readDeriveSat(drv);
  if (Math.abs(sat - 1) >= 1e-4) n++;
  if (Number.isFinite(drv.temperature) && Math.abs(drv.temperature) >= 1e-4) n++;
  if (Number.isFinite(drv.contrast) && Math.abs(drv.contrast - 1) >= 1e-4) n++;
  if (Number.isFinite(drv.lightShift) && Math.abs(drv.lightShift) >= 1e-4) n++;
  if (drv.invert === true) n++;
  if (drv.monotonic === false) n++;
  return n;
}

// @section prune_derive_obj | 清理回归默认值的色板派生或图层色板变换字段
function pruneDeriveObj(owner, key) {
  const drv = owner?.[key];
  if (!drv || typeof drv !== "object" || Array.isArray(drv)) {
    if (owner) delete owner[key];
    return;
  }
  if (drv.saturation === undefined && Number.isFinite(drv.satScale)) {
    drv.saturation = drv.satScale;
  }
  delete drv.satScale;
  if (typeof drv.preset !== "string" || !(drv.preset in PALETTE_DERIVE_PRESETS)) delete drv.preset;
  if (!Number.isFinite(drv.hueShift) || Math.abs(drv.hueShift) < 1e-4) delete drv.hueShift;
  if (!Number.isFinite(drv.saturation) || Math.abs(drv.saturation - 1) < 1e-4) delete drv.saturation;
  if (!Number.isFinite(drv.temperature) || Math.abs(drv.temperature) < 1e-4) delete drv.temperature;
  if (!Number.isFinite(drv.contrast) || Math.abs(drv.contrast - 1) < 1e-4) delete drv.contrast;
  if (!Number.isFinite(drv.lightShift) || Math.abs(drv.lightShift) < 1e-4) delete drv.lightShift;
  if (drv.invert !== true) delete drv.invert;
  if (drv.monotonic !== false) delete drv.monotonic;
  if (Object.keys(drv).length === 0) delete owner[key];
}

// @section prune_palette_derive | 自动清理回归默认值的色板派生字段保持工程干净
function prunePaletteDerive(node) {
  pruneDeriveObj(node.data, "derive");
}

// @section prune_layer_adv | 自动清理回归默认值的图层高级管线字段保持工程干净
function pruneLayerAdv(d) {
  if (d.transform && typeof d.transform === "object") {
    if (d.transform.mirrorX !== true) delete d.transform.mirrorX;
    if (d.transform.mirrorY !== true) delete d.transform.mirrorY;
    if (!Number.isFinite(d.transform.radialSymmetry) || Math.round(d.transform.radialSymmetry) <= 1) {
      delete d.transform.radialSymmetry;
    }
    if (Object.keys(d.transform).length === 0) delete d.transform;
  }
  if (!d.blend || d.blend === "over") delete d.blend;
  if (!Number.isFinite(d.opacity) || d.opacity >= 0.999) delete d.opacity;
  if (!Number.isFinite(d.timeOffset) || Math.abs(d.timeOffset) < 1e-4) delete d.timeOffset;
  if (!Number.isFinite(d.timeScale) || Math.abs(d.timeScale - 1) < 1e-4) delete d.timeScale;
  if (d.seamlessLoop !== true) delete d.seamlessLoop;
  pruneDeriveObj(d, "paletteTransform");
}

// @section build_derive_controls_html | 构建共享的色板派生与图层色板变换表单控件片段
function buildDeriveControlsHtml(drv, attrKey, valAttrKey, resetAct) {
  const src = (drv && typeof drv === "object") ? drv : {};
  const preset = (typeof src.preset === "string" && src.preset in PALETTE_DERIVE_PRESETS) ? src.preset : "";
  const hue = clamp(numVal(src.hueShift, 0), -360, 360);
  const sat = clamp(readDeriveSat(src), 0, 4);
  const temp = clamp(numVal(src.temperature, 0), -1, 1);
  const cont = clamp(numVal(src.contrast, 1), 0.1, 4);
  const light = clamp(numVal(src.lightShift, 0), -1, 1);
  const inv = src.invert === true;
  const mono = src.monotonic !== false;
  const presetOpts = [
    `<option value="" ${!preset ? "selected" : ""}>无预设</option>`,
    ...Object.keys(PALETTE_DERIVE_PRESETS).map(k =>
      `<option value="${esc(k)}" ${preset === k ? "selected" : ""}>${esc(PALETTE_PRESET_LABELS[k] || k)}</option>`
    )
  ].join("");
  return `
    <div class="field-row">
      <div class="field-top"><span>派生预设</span></div>
      <select class="gn-select" ${attrKey}="preset">${presetOpts}</select>
    </div>
    <div class="field-row">
      <div class="field-top"><span>色相偏移</span><span ${valAttrKey}="hueShift">${hue > 0 ? `+${Math.round(hue)}` : Math.round(hue)}°</span></div>
      <input type="range" ${attrKey}="hueShift" min="-360" max="360" step="5" value="${hue}" />
    </div>
    <div class="field-row">
      <div class="field-top"><span>饱和度</span><span ${valAttrKey}="saturation">${sat.toFixed(2)}×</span></div>
      <input type="range" ${attrKey}="saturation" min="0" max="4" step="0.05" value="${sat}" />
    </div>
    <div class="field-row">
      <div class="field-top"><span>冷暖色温</span><span ${valAttrKey}="temperature">${temp > 0 ? `+${temp.toFixed(2)}` : temp.toFixed(2)}</span></div>
      <input type="range" ${attrKey}="temperature" min="-1" max="1" step="0.05" value="${temp}" />
    </div>
    <div class="field-row">
      <div class="field-top"><span>对比度</span><span ${valAttrKey}="contrast">${cont.toFixed(2)}×</span></div>
      <input type="range" ${attrKey}="contrast" min="0.1" max="4" step="0.05" value="${cont}" />
    </div>
    <div class="field-row">
      <div class="field-top"><span>明度偏移</span><span ${valAttrKey}="lightShift">${light > 0 ? `+${light.toFixed(2)}` : light.toFixed(2)}</span></div>
      <input type="range" ${attrKey}="lightShift" min="-1" max="1" step="0.02" value="${light}" />
    </div>
    <div class="gn-adv-foot">
      <label class="gn-adv-chk"><input type="checkbox" ${attrKey}="invert" ${inv ? "checked" : ""} /><span>反相</span></label>
      <label class="gn-adv-chk"><input type="checkbox" ${attrKey}="monotonic" ${mono ? "checked" : ""} /><span>明度单调</span></label>
      <button type="button" class="tbtn xs" data-act="${esc(resetAct)}">重置</button>
    </div>
  `;
}

// @section build_layer_adv_html | 构建图层节点折叠式对称融合与时间重映射面板
function buildLayerAdvHtml(node) {
  const d = node.data || {};
  const tf = d.transform || {};
  const mx = tf.mirrorX === true;
  const my = tf.mirrorY === true;
  const rad = clamp(Math.round(numVal(tf.radialSymmetry, 1)), 1, 16);
  const blend = typeof d.blend === "string" ? d.blend : "over";
  const opacity = clamp(numVal(d.opacity, 1), 0, 1);
  const rawOff = numVal(d.timeOffset, 0);
  const tOff = clamp(rawOff, -240, 240);
  const tScale = clamp(numVal(d.timeScale, 1), 0.1, 8);
  const loop = d.seamlessLoop === true;
  const activeCount = countLayerAdvActive(d);
  const blendOpts = [
    ["over", "正常 (over)"],
    ["max", "最亮 (max)"],
    ["add", "叠加 (add)"],
    ["subtract", "相减 (subtract)"],
    ["mask", "遮罩 (mask)"]
  ].map(([v, l]) => `<option value="${v}" ${blend === v ? "selected" : ""}>${l}</option>`).join("");
  return `
    <details class="gn-adv">
      <summary class="gn-adv-sum">
        <span>高级管线 · 对称 / 融合 / 时间 / 调色</span>
        <span class="gn-adv-badge ${activeCount ? "on" : ""}" data-adv-count>${activeCount ? `${activeCount} 项` : "默认"}</span>
      </summary>
      <div class="gn-adv-body">
        <div class="gn-adv-checks">
          <label class="gn-adv-chk"><input type="checkbox" data-adv="mirrorX" ${mx ? "checked" : ""} /><span>镜像 X</span></label>
          <label class="gn-adv-chk"><input type="checkbox" data-adv="mirrorY" ${my ? "checked" : ""} /><span>镜像 Y</span></label>
          <label class="gn-adv-chk"><input type="checkbox" data-adv="seamlessLoop" ${loop ? "checked" : ""} /><span>无缝循环</span></label>
        </div>
        <div class="field-row">
          <div class="field-top"><span>径向对称</span><span data-adv-val="radialSymmetry">${rad > 1 ? `${rad} 折` : "关闭"}</span></div>
          <input type="range" data-adv="radialSymmetry" min="1" max="16" step="1" value="${rad}" />
        </div>
        <div class="field-row">
          <div class="field-top"><span>融合模式</span></div>
          <select class="gn-select" data-adv="blend">${blendOpts}</select>
        </div>
        <div class="field-row">
          <div class="field-top"><span>不透明度</span><span data-adv-val="opacity">${Math.round(opacity * 100)}%</span></div>
          <input type="range" data-adv="opacity" min="0" max="1" step="0.05" value="${opacity}" />
        </div>
        <div class="field-row">
          <div class="field-top"><span>时间偏移</span><span data-adv-val="timeOffset">${formatTimeOffset(tOff)} 帧</span></div>
          <input type="range" data-adv="timeOffset" min="-240" max="240" step="0.5" value="${tOff}" />
        </div>
        <div class="field-row">
          <div class="field-top"><span>时间倍速</span><span data-adv-val="timeScale">${tScale.toFixed(2)}×</span></div>
          <input type="range" data-adv="timeScale" min="0.1" max="8" step="0.05" value="${tScale}" />
        </div>
        <div class="gn-adv-subhdr">图层色板变换 (paletteTransform)</div>
        ${buildDeriveControlsHtml(d.paletteTransform, "data-lpt", "data-lpt-val", "reset-layer-pt")}
      </div>
    </details>
  `;
}

// @section build_palette_derive_html | 构建色板节点折叠式程序化派生面板
function buildPaletteDeriveHtml(node) {
  const drv = node.data?.derive || {};
  const activeCount = countPaletteDeriveActive(drv);
  return `
    <details class="gn-adv">
      <summary class="gn-adv-sum">
        <span>程序化派生</span>
        <span class="gn-adv-badge ${activeCount ? "on" : ""}" data-drv-count>${activeCount ? `${activeCount} 项` : "默认"}</span>
      </summary>
      <div class="gn-adv-body">
        ${buildDeriveControlsHtml(drv, "data-drv", "data-drv-val", "reset-derive")}
      </div>
    </details>
  `;
}

// @section build_brush_select_options | 缓存构造条带笔触下拉选项列表避免重复扫描
function buildBrushSelectOptionsHtml(reg, selectedBrushId) {
  let cached = brushSelectCache.get(reg);
  if (!cached) {
    const curated = typeof reg.listCurated === "function" ? reg.listCurated("texture") : reg.list("texture");
    const custom = typeof reg.listCustom === "function" ? reg.listCustom("texture") : [];
    const list = [];
    const seen = new Set();
    for (const t of [...curated, ...custom]) {
      if (!t?.id || seen.has(t.id)) continue;
      seen.add(t.id);
      list.push(t);
    }
    cached = { list, seen, baseHtmlBySel: new Map() };
    brushSelectCache.set(reg, cached);
  }
  const key = selectedBrushId || "";
  if (cached.baseHtmlBySel.has(key)) return cached.baseHtmlBySel.get(key);
  let list = cached.list;
  if (key && !cached.seen.has(key)) {
    const extra = reg.get?.("texture", key);
    if (extra?.id) list = [...list, extra];
  }
  const html = list.map(t =>
    `<option value="${esc(t.id)}" ${key === t.id ? "selected" : ""}>${esc(t.name)}</option>`
  ).join("");
  if (cached.baseHtmlBySel.size < 64) cached.baseHtmlBySel.set(key, html);
  return html;
}

// @section get_tex_preview | 生成并按纹理对象引用缓存白模笔触预览数据地址
function getTexPreview(tex, monoRgb) {
  if (!tex || !monoRgb) return "";
  if (texPreviewCache.has(tex)) return texPreviewCache.get(tex);
  if (typeof ImageData !== "function") return "";
  const w = 84, h = 34;
  const rgba = renderTexturePreview(tex, w, h, monoRgb);
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext?.("2d");
  if (!ctx || typeof ctx.putImageData !== "function" || typeof c.toDataURL !== "function") return "";
  ctx.putImageData(new ImageData(rgba, w, h), 0, 0);
  const url = c.toDataURL("image/png");
  texPreviewCache.set(tex, url);
  return url;
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

// @section alpha_blend | 按标准 Porter-Duff Over 混合两张像素缓冲（含 32 位透明与不透明快路径）
export function alphaBlend(dst, src, mul = 1) {
  if (!dst || !src) return;
  const len = Math.min(dst.length, src.length) & ~3;
  if (len <= 0) return;
  const aligned = IS_LITTLE_ENDIAN
    && ArrayBuffer.isView(dst)
    && ArrayBuffer.isView(src)
    && (dst.byteOffset & 3) === 0
    && (src.byteOffset & 3) === 0;
  if (mul === 1) {
    if (aligned) {
      const dst32 = new Uint32Array(dst.buffer, dst.byteOffset, len >>> 2);
      const src32 = new Uint32Array(src.buffer, src.byteOffset, len >>> 2);
      const n32 = dst32.length;
      for (let p = 0; p < n32; p++) {
        const sp = src32[p];
        if (sp === 0) continue;
        const saByte = sp >>> 24;
        if (saByte === 0) continue;
        if (saByte === 255 || (dst32[p] >>> 24) === 0) {
          dst32[p] = sp;
          continue;
        }
        const i = p << 2;
        const sa = saByte / 255;
        const da = dst[i + 3] / 255;
        const inv = da * (1 - sa);
        const oa = sa + inv;
        const invOa = 1 / oa;
        dst[i]     = (src[i] * sa + dst[i] * inv) * invOa;
        dst[i + 1] = (src[i + 1] * sa + dst[i + 1] * inv) * invOa;
        dst[i + 2] = (src[i + 2] * sa + dst[i + 2] * inv) * invOa;
        dst[i + 3] = oa * 255;
      }
      return;
    }
    for (let i = 0; i < len; i += 4) {
      const saByte = src[i + 3];
      if (saByte === 0) continue;
      if (saByte === 255 || dst[i + 3] === 0) {
        dst[i] = src[i];
        dst[i + 1] = src[i + 1];
        dst[i + 2] = src[i + 2];
        dst[i + 3] = saByte;
        continue;
      }
      const sa = saByte / 255;
      const da = dst[i + 3] / 255;
      const inv = da * (1 - sa);
      const oa = sa + inv;
      const invOa = 1 / oa;
      dst[i]     = (src[i] * sa + dst[i] * inv) * invOa;
      dst[i + 1] = (src[i + 1] * sa + dst[i + 1] * inv) * invOa;
      dst[i + 2] = (src[i + 2] * sa + dst[i + 2] * inv) * invOa;
      dst[i + 3] = oa * 255;
    }
    return;
  }

  if (!Number.isFinite(mul) || mul <= 0) return;
  const src32 = aligned ? new Uint32Array(src.buffer, src.byteOffset, len >>> 2) : null;
  for (let i = 0, p = 0; i < len; i += 4, p++) {
    if (src32 && src32[p] === 0) continue;
    const saByte = src[i + 3];
    if (saByte === 0) continue;
    const sa = Math.min(1, (saByte / 255) * mul);
    if (sa <= 0) continue;
    const daByte = dst[i + 3];
    if (daByte === 0) {
      dst[i] = src[i];
      dst[i + 1] = src[i + 1];
      dst[i + 2] = src[i + 2];
      dst[i + 3] = sa * 255;
      continue;
    }
    const da = daByte / 255;
    const inv = da * (1 - sa);
    const oa = sa + inv;
    if (oa <= 0) continue;
    const invOa = 1 / oa;
    dst[i]     = (src[i] * sa + dst[i] * inv) * invOa;
    dst[i + 1] = (src[i + 1] * sa + dst[i + 1] * inv) * invOa;
    dst[i + 2] = (src[i + 2] * sa + dst[i + 2] * inv) * invOa;
    dst[i + 3] = oa * 255;
  }
}

// @section draw_rounded_rect | 在 Canvas2D 中绘制圆角矩形路径（兼容无 roundRect 的旧引擎）
function traceRoundedRect(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w * 0.5, h * 0.5);
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

// @section graph_canvas_class | 无限缩放拖拽节点图画布与连线交互控制器
export class GraphCanvas {
  constructor(cb) {
    this.store = null;
    this.cb = cb; // { getRegistry, getRuntime, onRequestNodeBake, onOpenCurveEditor, ... }

    this.viewport = document.getElementById("graph-viewport");
    this.world = document.getElementById("graph-world");
    this.nodesLayer = document.getElementById("nodes-layer");
    this.wiresSvg = document.getElementById("wires-svg");
    this.wiresGroup = document.getElementById("wires-group");
    this.wireDraft = document.getElementById("wire-draft");
    this.zoomVal = document.getElementById("cam-zoom-val");
    this.dropHint = document.getElementById("graph-drop-hint");
    this.dropText = document.getElementById("graph-drop-text");

    // Dedicated GPU-accelerated viewport canvas layer for dot grid, wires, and LOD node cards
    this.bgCanvas = document.getElementById("graph-canvas-layer");
    if (!this.bgCanvas && this.viewport && typeof document.createElement === "function") {
      const c = document.createElement("canvas");
      c.id = "graph-canvas-layer";
      c.className = "graph-bg-canvas";
      c.setAttribute?.("aria-hidden", "true");
      if (this.world && typeof this.viewport.insertBefore === "function") {
        this.viewport.insertBefore(c, this.world);
      } else {
        this.viewport.appendChild?.(c);
      }
      this.bgCanvas = c;
    }
    let ctx2d = null;
    try {
      ctx2d = this.bgCanvas?.getContext?.("2d") || null;
    } catch {
      ctx2d = null;
    }
    this.bgCtx = ctx2d;
    this._useCanvas2d = Boolean(ctx2d && typeof ctx2d.bezierCurveTo === "function");
    if (this._useCanvas2d) {
      this.viewport?.classList?.add("canvas-accel");
    }

    this.cam = { x: 48, y: 48, scale: 0.92 };
    this.nodeEls = new Map();
    this.miniCanvases = new Map();
    this._activeDragCleanup = null;
    this._wireRaf = 0;
    this._cameraRaf = 0;
    this._hoverRaf = 0;
    this._fitRaf = 0;
    this._wheelTimer = null;
    this._eventAC = typeof AbortController === "function" ? new AbortController() : null;
    this._wireIndexGraphVer = -1;
    this._wireGeomStamp = 0;
    this._nodeIdxStamp = 0;
    this._wireBoundsPoints = [];
    this._draftEndpoints = null;
    this._draftWire = null;
    this._nodeResizeObserver = null;
    this._viewportResizeObserver = null;
    this._onWindowResize = () => {
      this._syncViewportMetrics();
      this._reconcileViewport({ checkSignatures: false });
      this.scheduleRenderWires();
    };

    // High-performance spatial indices, caches & scratch buffers
    this._nodeGrid = new SpatialGrid(512);
    this._wireGrid = new SpatialGrid(512);
    this._wireGeom = new Map();
    this._nodeMetrics = new Map();
    this._nodeSigs = new Map();
    this._openDetailsIds = new Set();
    this._draggingNodeIds = new Set();
    this._lodVisibleNodes = [];
    this._wirePathPool = new Map();
    this._hoveredWireId = null;
    this._hoveredLodNodeId = null;
    this._lastZoomText = "";
    this._vpW = 1200;
    this._vpH = 800;
    this._vpRect = { left: 0, top: 0, width: 1200, height: 800 };
    this._dpr = 1;
    this._gridTileCanvas = null;
    this._gridPattern = null;
    this._gridTileKey = "";
    this._visNodeIds = [];
    this._visWireIds = [];
    this._hitIds = [];
    this._lastVisibleWireCount = 0;
    this.isInteracting = false;

    // Marquee selection box element
    this.marqueeEl = document.createElement("div");
    this.marqueeEl.className = "marquee-box hidden";
    this.viewport?.appendChild?.(this.marqueeEl);

    // Delegated click listener for SVG fallback wires
    const sigOpt = this._eventAC ? { signal: this._eventAC.signal } : undefined;
    this.wiresGroup?.addEventListener?.("click", e => {
      const wireId = e.target?.dataset?.wireId;
      if (!wireId || !this.store) return;
      this.store.removeWire(wireId);
      this.cb.onToast("已断开连线");
    }, sigOpt);

    this._syncViewportMetrics();
    this._initLayoutObservers();
    this._bindViewport();
    this.applyCamera();
  }

  // @section get_perf_stats | 返回当前画布虚拟化与渲染性能统计信息
  getPerfStats() {
    return {
      totalNodes: this.store?.nodes?.length || 0,
      totalWires: this.store?.wires?.length || 0,
      mountedNodes: this.nodeEls.size,
      lodNodes: this._lodVisibleNodes.length,
      visibleWires: this._lastVisibleWireCount,
      useCanvas2d: this._useCanvas2d,
      scale: this.cam.scale
    };
  }

  // @section get_node_size | 获取节点缓存实测或确定性估算尺寸（无强制回流）
  getNodeSize(nodeOrId) {
    const id = typeof nodeOrId === "string" ? nodeOrId : nodeOrId?.id;
    const node = typeof nodeOrId === "string" ? this.store?.getNode(nodeOrId) : nodeOrId;
    const cached = id ? this._nodeMetrics?.get(id) : null;
    if (cached && cached.w > 0 && cached.h > 0) {
      return { w: cached.w, h: cached.h };
    }
    return estimateNodeSize(node);
  }

  // @section get_min_scale | 根据当前图规模动态计算最小缩放比例以便鸟瞰大图
  _getMinScale() {
    const n = this.store?.nodes?.length || 0;
    return n > LARGE_GRAPH_THRESHOLD ? MIN_SCALE_LARGE : MIN_SCALE_NORMAL;
  }

  // @section sync_viewport_metrics | 缓存视口矩形尺寸与 DPR 并同步画布后备缓冲尺寸
  _syncViewportMetrics() {
    if (!this.viewport) return;
    const rect = this.viewport.getBoundingClientRect?.();
    const w = Math.max(1, Math.round(rect?.width || this.viewport.clientWidth || 1200));
    const h = Math.max(1, Math.round(rect?.height || this.viewport.clientHeight || 800));
    this._vpW = w;
    this._vpH = h;
    this._vpRect = rect && rect.width > 0
      ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
      : { left: 0, top: 0, width: w, height: h };

    if (this._useCanvas2d && this.bgCanvas) {
      const dpr = clamp(Number(globalThis.devicePixelRatio) || 1, 1, 2);
      const pw = Math.round(w * dpr);
      const ph = Math.round(h * dpr);
      if (this._dpr !== dpr || this.bgCanvas.width !== pw || this.bgCanvas.height !== ph) {
        this._dpr = dpr;
        this.bgCanvas.width = pw;
        this.bgCanvas.height = ph;
        this._gridTileKey = "";
      }
    }
  }

  // @section init_layout_observers | 监听挂载节点尺寸与视口变化以增量更新端口与连线
  _initLayoutObservers() {
    if (typeof ResizeObserver === "function") {
      this._nodeResizeObserver = new ResizeObserver(entries => {
        if (!this.store || !entries?.length) return;
        let changed = false;
        const touchedIds = [];
        for (let i = 0; i < entries.length; i++) {
          const el = entries[i]?.target;
          const id = el?.dataset?.nodeId;
          if (!id || !this.nodeEls.has(id)) continue;
          if (this._measureNodeMetrics(id, el)) {
            changed = true;
            touchedIds.push(id);
          }
        }
        if (changed) {
          this._updateIncidentWires(touchedIds);
          this.scheduleRenderWires();
        }
      });
      this._viewportResizeObserver = new ResizeObserver(() => {
        this._syncViewportMetrics();
        this._reconcileViewport({ checkSignatures: false });
        this.scheduleRenderWires();
      });
      if (this.viewport) this._viewportResizeObserver.observe(this.viewport);
    }
    window.addEventListener("resize", this._onWindowResize, { passive: true });
    if (document.fonts?.ready) {
      document.fonts.ready.then(() => {
        this._remeasureAllMounted();
        this.scheduleRenderWires();
      }).catch(() => {});
    }
  }

  // @section schedule_render_wires | 合并同帧多次布局变化为单次连线重绘
  scheduleRenderWires() {
    if (this._wireRaf) return;
    this._wireRaf = requestAnimationFrame(() => {
      this._wireRaf = 0;
      this.renderWires();
    });
  }

  // @section schedule_camera_frame | 合并高频滚轮与平移事件至单次动画帧提交
  _scheduleCameraFrame() {
    if (this._cameraRaf) return;
    this._cameraRaf = requestAnimationFrame(() => {
      this._cameraRaf = 0;
      this.applyCamera();
    });
  }

  // @section apply_node_transform | 使用 GPU 合成层 translate3d 定位节点避免触发布局重排
  _applyNodeTransform(el, x, y) {
    if (!el) return;
    const nx = numVal(x, 0);
    const ny = numVal(y, 0);
    if (el._tx === nx && el._ty === ny) return;
    el._tx = nx;
    el._ty = ny;
    el.style.transform = `translate3d(${nx}px, ${ny}px, 0)`;
  }

  // @section sync_node_positions | 同步节点数据坐标至空间索引与 DOM 并重绘连线
  syncNodePositions() {
    if (!this.store) return;
    const nodes = this.store.nodes;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const sz = this.getNodeSize(node);
      const nx = numVal(node.x, 0);
      const ny = numVal(node.y, 0);
      this._nodeGrid.insert(node.id, nx, ny, nx + sz.w, ny + sz.h);
      const el = this.nodeEls.get(node.id);
      if (el) this._applyNodeTransform(el, nx, ny);
    }
    this._reconcileViewport({ checkSignatures: false });
    this._rebuildWireIndex();
    this.renderWires();
  }

  // @section graph_canvas_destroy | 清理画布观察者、动画帧与窗口事件监听
  destroy() {
    this._cancelActiveDrag();
    if (this._wireRaf) {
      cancelAnimationFrame(this._wireRaf);
      this._wireRaf = 0;
    }
    if (this._cameraRaf) {
      cancelAnimationFrame(this._cameraRaf);
      this._cameraRaf = 0;
    }
    if (this._hoverRaf) {
      cancelAnimationFrame(this._hoverRaf);
      this._hoverRaf = 0;
    }
    if (this._fitRaf) {
      cancelAnimationFrame(this._fitRaf);
      this._fitRaf = 0;
    }
    if (this._wheelTimer) {
      clearTimeout(this._wheelTimer);
      this._wheelTimer = null;
    }
    this.isInteracting = false;
    this.viewport?.classList?.remove("interacting", "panning", "wire-hover", "node-hover");
    this._eventAC?.abort();
    this._nodeResizeObserver?.disconnect();
    this._viewportResizeObserver?.disconnect();
    window.removeEventListener("resize", this._onWindowResize);
  }

  _cancelActiveDrag() {
    if (this._activeDragCleanup) {
      const fn = this._activeDragCleanup;
      this._activeDragCleanup = null;
      fn(null, true);
    }
  }

  _registerWindowDrag(onMove, onEnd) {
    this._cancelActiveDrag();
    let done = false;
    const finish = (ev, isCancelled = false) => {
      if (done) return;
      done = true;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", finish);
      if (this._activeDragCleanup === finish) this._activeDragCleanup = null;
      onEnd(ev, isCancelled);
    };
    this._activeDragCleanup = finish;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("blur", finish);
  }

  setStore(store) {
    this._cancelActiveDrag();
    if (this._fitRaf) {
      cancelAnimationFrame(this._fitRaf);
      this._fitRaf = 0;
    }
    const switched = store !== this.store;
    this.store = store;
    if (switched) {
      this._nodeMetrics.clear();
      this._nodeSigs.clear();
      this._openDetailsIds.clear();
      this._wireGeom.clear();
      this._nodeGrid.clear();
      this._wireGrid.clear();
      this._wirePathPool.clear();
      if (this.wiresGroup) this.wiresGroup.innerHTML = "";
      this._wireIndexGraphVer = -1;
      this._hoveredWireId = null;
      this._hoveredLodNodeId = null;
      this._draftWire = null;
      this._lodVisibleNodes = [];
      if (store && store.nodes?.length) {
        this._computeFitCamera();
      }
    }
    this.rebuildNodes();
    if (store) {
      this._fitRaf = requestAnimationFrame(() => {
        this._fitRaf = 0;
        if (this.store === store) this.fitCamera();
      });
    }
  }

  _getNodeIncoming(nodeId) {
    if (!this.store) return [];
    if (typeof this.store.getIncomingWires === "function") {
      return this.store.getIncomingWires(nodeId);
    }
    return this.store.wires.filter(w => w.to === nodeId);
  }

  _getNodeOutgoing(nodeId) {
    if (!this.store) return [];
    if (typeof this.store.getOutgoingWires === "function") {
      return this.store.getOutgoingWires(nodeId);
    }
    return this.store.wires.filter(w => w.from === nodeId);
  }

  _hasNodeOutgoing(nodeId) {
    if (!this.store) return false;
    if (typeof this.store.hasOutgoingWire === "function") {
      return this.store.hasOutgoingWire(nodeId);
    }
    return this.store.wires.some(w => w.from === nodeId);
  }

  // @section hit_test_wire | 使用空间网格与三次贝塞尔距离检测在 O(1) 内命中悬停或点击连线
  _hitTestWire(wx, wy) {
    if (!this.store || !this._wireGrid.size) return null;
    const radius = Math.max(7, 9 / (this.cam.scale || 1));
    const threshSq = radius * radius;
    const cand = this._wireGrid.queryPoint(wx, wy, radius, this._hitIds);
    let bestId = null;
    let bestSq = threshSq;
    for (let i = 0; i < cand.length; i++) {
      const id = cand[i];
      const g = this._wireGeom.get(id);
      if (!g) continue;
      const dSq = hitTestCubicBezier(wx, wy, g, radius);
      if (dSq < bestSq) {
        bestSq = dSq;
        bestId = id;
      }
    }
    return bestId;
  }

  // @section hit_test_lod_node | 按顶层绘制序命中检测 Canvas2D LOD 代理卡片节点
  _hitTestLodNode(wx, wy) {
    const lod = this._lodVisibleNodes;
    if (!lod.length) return null;
    const cand = this._nodeGrid.queryPoint(wx, wy, 0, this._hitIds);
    let hitSet = null;
    let singleHit = null;
    for (let i = 0; i < cand.length; i++) {
      const id = cand[i];
      if (this.nodeEls.has(id)) continue;
      const box = this._nodeGrid.getBox(id);
      if (box && wx >= box.x0 && wx <= box.x1 && wy >= box.y0 && wy <= box.y1) {
        if (!singleHit) {
          singleHit = id;
        } else {
          if (!hitSet) hitSet = new Set([singleHit]);
          hitSet.add(id);
        }
      }
    }
    if (!singleHit) return null;
    if (!hitSet) return this.store?.getNode(singleHit) || null;
    for (let i = lod.length - 1; i >= 0; i--) {
      const n = lod[i];
      if (hitSet.has(n.id)) return n;
    }
    return this.store?.getNode(singleHit) || null;
  }

  // @section start_node_drag | 启动单选或多选节点组的高性能 GPU 合成拖拽
  _startNodeDrag(primaryNode, e) {
    if (!this.store || !primaryNode) return;
    if (e.shiftKey) {
      const next = new Set(this.store.selectedNodeIds);
      const wasSelected = next.has(primaryNode.id);
      if (wasSelected) next.delete(primaryNode.id);
      else next.add(primaryNode.id);
      this.store.setSelection(next);
      this._updateSelectionClasses();
      if (wasSelected) {
        if (this._useCanvas2d && this._lodVisibleNodes.length) this._renderCanvas2d();
        return;
      }
    } else if (!this.store.selectedNodeIds.has(primaryNode.id)) {
      this.store.setSelection([primaryNode.id]);
      this._updateSelectionClasses();
    } else {
      this._updateSelectionClasses();
    }

    this._syncViewportMetrics();
    const startW = this.screenToWorld(e.clientX, e.clientY);
    const dragTargets = [];
    this._draggingNodeIds.clear();
    const incidentWireSet = new Set();

    for (const id of this.store.selectedNodeIds) {
      const n = this.store.getNode(id);
      if (!n) continue;
      const sz = this.getNodeSize(n);
      const el = this.nodeEls.get(n.id) || null;
      if (el) el.classList.add("dragging");
      this._draggingNodeIds.add(n.id);
      dragTargets.push({ node: n, el, ox: numVal(n.x, 0), oy: numVal(n.y, 0), w: sz.w, h: sz.h });

      const inW = this._getNodeIncoming(n.id);
      for (let i = 0; i < inW.length; i++) incidentWireSet.add(inW[i]);
      const outW = this._getNodeOutgoing(n.id);
      for (let i = 0; i < outW.length; i++) incidentWireSet.add(outW[i]);
    }
    const incidentWires = [...incidentWireSet];

    this.isInteracting = true;
    this.viewport?.classList?.add("interacting");
    let moved = false;
    let pendingEv = null;
    let dragRaf = 0;

    const flushMove = () => {
      dragRaf = 0;
      if (!this.store || !pendingEv) return;
      const cur = this.screenToWorld(pendingEv.clientX, pendingEv.clientY);
      pendingEv = null;
      const dx = Math.round(cur.x - startW.x);
      const dy = Math.round(cur.y - startW.y);
      if (!moved && (dx !== 0 || dy !== 0)) {
        this.store.pushHistory();
        moved = true;
      }
      if (!moved) return;

      for (let i = 0; i < dragTargets.length; i++) {
        const t = dragTargets[i];
        const nx = t.ox + dx;
        const ny = t.oy + dy;
        t.node.x = nx;
        t.node.y = ny;
        this._nodeGrid.insert(t.node.id, nx, ny, nx + t.w, ny + t.h);
        const el = t.el || this.nodeEls.get(t.node.id) || null;
        if (el) {
          t.el = el;
          this._applyNodeTransform(el, nx, ny);
        }
      }

      for (let i = 0; i < incidentWires.length; i++) {
        this._updateSingleWireGeom(incidentWires[i]);
      }

      if (this._useCanvas2d) {
        this._renderCanvas2d();
      } else {
        this._updateSvgWirePaths(incidentWires);
      }
    };

    const onMove = ev => {
      pendingEv = ev;
      if (!dragRaf) dragRaf = requestAnimationFrame(flushMove);
    };

    this._registerWindowDrag(onMove, (_ev, isCancelled) => {
      if (dragRaf) {
        cancelAnimationFrame(dragRaf);
        if (!isCancelled) flushMove();
      }
      for (let i = 0; i < dragTargets.length; i++) {
        dragTargets[i].el?.classList?.remove("dragging");
        this.nodeEls.get(dragTargets[i].node.id)?.classList?.remove("dragging");
      }
      this._draggingNodeIds.clear();
      this.isInteracting = false;
      this.viewport?.classList?.remove("interacting");
      if (moved && this.store && !isCancelled) {
        this.store.emit("move");
        if (this._useCanvas2d && this._lodVisibleNodes.length) {
          this._reconcileViewport({ checkSignatures: false });
          this._renderCanvas2d();
        }
      } else if (!isCancelled && this._useCanvas2d && this._lodVisibleNodes.length) {
        this._reconcileViewport({ checkSignatures: false });
        this._renderCanvas2d();
      }
    });
  }

  _bindViewport() {
    if (!this.viewport) return;
    const signal = this._eventAC?.signal;
    const optSig = signal ? { signal } : undefined;
    const optPassive = signal ? { passive: true, signal } : { passive: true };
    const optWheel = signal ? { passive: false, signal } : { passive: false };

    // Lightweight hover hit-testing for Canvas2D wires & LOD proxy cards
    let lastHoverEvt = null;
    const runHoverHit = () => {
      this._hoverRaf = 0;
      const ev = lastHoverEvt;
      lastHoverEvt = null;
      if (!ev || !this._useCanvas2d || !this.store || this._activeDragCleanup) return;
      const overUi = Boolean(ev.target?.closest?.(".gnode, .canvas-hud, .tg-float, .graph-empty"));
      let nextWire = null;
      let nextLod = null;
      if (!overUi) {
        const wpos = this.screenToWorld(ev.clientX, ev.clientY);
        const lodHit = this._hitTestLodNode(wpos.x, wpos.y);
        if (lodHit) {
          nextLod = lodHit.id;
        } else {
          nextWire = this._hitTestWire(wpos.x, wpos.y);
        }
      }
      let dirty = false;
      if (nextWire !== this._hoveredWireId) {
        this._hoveredWireId = nextWire;
        this.viewport.classList.toggle("wire-hover", Boolean(nextWire));
        dirty = true;
      }
      if (nextLod !== this._hoveredLodNodeId) {
        this._hoveredLodNodeId = nextLod;
        this.viewport.classList.toggle("node-hover", Boolean(nextLod));
        dirty = true;
      }
      if (dirty) this._renderCanvas2d();
    };
    this.viewport.addEventListener("pointermove", e => {
      if (!this._useCanvas2d || this._activeDragCleanup || !this.store) return;
      lastHoverEvt = e;
      if (!this._hoverRaf) this._hoverRaf = requestAnimationFrame(runHoverHit);
    }, optPassive);

    this.viewport.addEventListener("pointerdown", e => {
      const isPanGesture = e.ctrlKey || e.metaKey || e.button === 1;
      const onEmpty = e.target === this.viewport || e.target === this.world || e.target === this.nodesLayer || e.target === this.bgCanvas;
      if (!isPanGesture && !onEmpty) return;

      if (isPanGesture) {
        e.preventDefault();
        this.isInteracting = true;
        this.viewport.classList.add("panning", "interacting");
        const sx = e.clientX, sy = e.clientY, cx = this.cam.x, cy = this.cam.y;
        const onMove = ev => {
          this.cam.x = cx + (ev.clientX - sx);
          this.cam.y = cy + (ev.clientY - sy);
          this._scheduleCameraFrame();
        };
        this._registerWindowDrag(onMove, () => {
          this.isInteracting = false;
          this.viewport.classList.remove("panning", "interacting");
          this.applyCamera();
        });
        return;
      }

      if (e.button !== 0 || !this.store) return;
      this._syncViewportMetrics();
      const downWorld = this.screenToWorld(e.clientX, e.clientY);

      // Click / drag on a Canvas2D LOD proxy node selects & drags it seamlessly
      if (this._useCanvas2d && this._lodVisibleNodes.length) {
        const lodNode = this._hitTestLodNode(downWorld.x, downWorld.y);
        if (lodNode) {
          e.stopPropagation();
          this._startNodeDrag(lodNode, e);
          return;
        }
      }

      // Check if clicking on a Canvas2D wire (click disconnects; drag >4px starts marquee)
      const hitWireId = this._useCanvas2d ? this._hitTestWire(downWorld.x, downWorld.y) : null;

      const vpRect = this._vpRect;
      const x0 = e.clientX - vpRect.left;
      const y0 = e.clientY - vpRect.top;
      const baseSel = e.shiftKey ? new Set(this.store.selectedNodeIds) : new Set();
      let dragged = false;

      if (!e.shiftKey && !hitWireId) {
        this.store.setSelection([]);
        this._updateSelectionClasses();
        if (this._useCanvas2d && this._lodVisibleNodes.length) this._renderCanvas2d();
      }

      let marqueeRaf = 0;
      let pendingEv = null;
      const flushMarquee = () => {
        marqueeRaf = 0;
        if (!this.store || !pendingEv) return;
        const ev = pendingEv;
        pendingEv = null;
        const x1 = ev.clientX - vpRect.left;
        const y1 = ev.clientY - vpRect.top;
        if (!dragged && Math.hypot(x1 - x0, y1 - y0) > 4) {
          dragged = true;
          this.isInteracting = true;
          this.viewport.classList.add("interacting");
          this.marqueeEl.classList.remove("hidden");
        }
        if (!dragged) return;
        const rx = Math.min(x0, x1), ry = Math.min(y0, y1);
        const rw = Math.abs(x1 - x0), rh = Math.abs(y1 - y0);
        this.marqueeEl.style.transform = `translate3d(${rx}px, ${ry}px, 0)`;
        this.marqueeEl.style.width = `${rw}px`;
        this.marqueeEl.style.height = `${rh}px`;

        // Pure world-space spatial-grid query: zero getBoundingClientRect() reflows!
        const scale = this.cam.scale || 1;
        const wx0 = (rx - this.cam.x) / scale;
        const wy0 = (ry - this.cam.y) / scale;
        const wx1 = (rx + rw - this.cam.x) / scale;
        const wy1 = (ry + rh - this.cam.y) / scale;
        const hitIds = this._nodeGrid.queryRect(wx0, wy0, wx1, wy1, this._hitIds);
        const hit = new Set(baseSel);
        for (let i = 0; i < hitIds.length; i++) hit.add(hitIds[i]);
        this.store.setSelection(hit);
        this._updateSelectionClasses();
        if (this._useCanvas2d && this._lodVisibleNodes.length) this._renderCanvas2d();
      };

      const onMove = ev => {
        pendingEv = ev;
        if (!marqueeRaf) marqueeRaf = requestAnimationFrame(flushMarquee);
      };

      this._registerWindowDrag(onMove, ev => {
        if (marqueeRaf) {
          cancelAnimationFrame(marqueeRaf);
          flushMarquee();
        }
        this.isInteracting = false;
        this.viewport.classList.remove("interacting");
        this.marqueeEl.classList.add("hidden");
        if (!dragged && hitWireId && ev?.type === "pointerup" && this.store) {
          this.store.removeWire(hitWireId);
          this._hoveredWireId = null;
          this.viewport.classList.remove("wire-hover");
          this.cb.onToast("已断开连线");
        }
      });
    }, optSig);

    // Right-click empty canvas -> Text-to-VFX Popover
    this.viewport.addEventListener("contextmenu", e => {
      if (e.target.closest?.(".gnode, .canvas-hud, .tg-float, .graph-empty")) return;
      e.preventDefault();
      this._syncViewportMetrics();
      const wpos = this.screenToWorld(e.clientX, e.clientY);
      if (this._useCanvas2d && this._lodVisibleNodes.length && this.store) {
        const lodHit = this._hitTestLodNode(wpos.x, wpos.y);
        if (lodHit) {
          this.store.setSelection([lodHit.id]);
          this._updateSelectionClasses();
          this._reconcileViewport({ checkSignatures: false });
          this._renderCanvas2d();
          return;
        }
      }
      this.cb.onCanvasContextMenu?.(e.clientX, e.clientY, wpos);
    }, optSig);

    this.viewport.addEventListener("wheel", e => {
      e.preventDefault();
      if (!this._wheelTimer) {
        this._syncViewportMetrics();
      }
      this.isInteracting = true;
      this.viewport.classList.add("interacting");
      if (this._wheelTimer) clearTimeout(this._wheelTimer);
      this._wheelTimer = setTimeout(() => {
        this._wheelTimer = null;
        if (!this._activeDragCleanup) {
          this.isInteracting = false;
          this.viewport.classList.remove("interacting");
        }
      }, 140);
      const rect = this._vpRect;
      const mx = e.clientX - rect.left, my = e.clientY - rect.top;
      const prev = this.cam.scale;
      const minScale = this._getMinScale();
      this.cam.scale = clamp(prev * (e.deltaY < 0 ? 1.09 : 0.92), minScale, MAX_SCALE);
      this.cam.x = mx - (mx - this.cam.x) * (this.cam.scale / prev);
      this.cam.y = my - (my - this.cam.y) * (this.cam.scale / prev);
      this._scheduleCameraFrame();
    }, optWheel);

    const zoomAroundCenter = delta => {
      this._syncViewportMetrics();
      const rect = this._vpRect;
      const ws = document.getElementById("workspace-3col");
      const leftEl = document.querySelector(".ide-left");
      const rightEl = document.querySelector(".ide-right");
      const leftInset = ws?.classList.contains("left-collapsed") ? 0 : (leftEl?.offsetWidth || 0);
      const rightInset = ws?.classList.contains("stage-collapsed") ? 0 : (rightEl?.offsetWidth || 0);
      const mx = leftInset + Math.max(120, rect.width - leftInset - rightInset) * 0.5;
      const my = rect.height * 0.5;
      const prev = this.cam.scale;
      this.cam.scale = clamp(prev + delta, this._getMinScale(), MAX_SCALE);
      this.cam.x = mx - (mx - this.cam.x) * (this.cam.scale / prev);
      this.cam.y = my - (my - this.cam.y) * (this.cam.scale / prev);
      this.applyCamera();
    };
    document.getElementById("btn-cam-in")?.addEventListener("click", () => zoomAroundCenter(0.12), optSig);
    document.getElementById("btn-cam-out")?.addEventListener("click", () => zoomAroundCenter(-0.12), optSig);

    this.viewport.addEventListener("dragover", e => {
      if (!e.dataTransfer.types.includes("application/vfx-asset")) return;
      e.preventDefault();
      this.dropHint.classList.remove("hidden");
      this.dropText.textContent = "释放以在画布中添加节点";
    }, optSig);
    this.viewport.addEventListener("dragleave", e => {
      if (!this.viewport.contains(e.relatedTarget)) this.dropHint.classList.add("hidden");
    }, optSig);
    this.viewport.addEventListener("drop", async e => {
      this.dropHint.classList.add("hidden");
      if (!e.dataTransfer?.types?.includes("application/vfx-asset")) return;
      e.preventDefault();
      e.stopPropagation();
      const raw = e.dataTransfer.getData("application/vfx-asset");
      if (!raw) return;
      const clientX = e.clientX;
      const clientY = e.clientY;
      let asset;
      try {
        asset = JSON.parse(raw);
      } catch {
        return;
      }
      if (!this.store && this.cb.onEnsureStore) {
        await this.cb.onEnsureStore();
      }
      if (!this.store) return;
      if (!this.store.canSpawn(asset.kind)) {
        this.cb.onToast(`当前文件为 ${this.store.file.pipeline} 管线，无法添加 ${asset.kind} 节点`);
        return;
      }
      this._syncViewportMetrics();
      const wpos = this.screenToWorld(clientX, clientY);
      this.store.spawnNode(asset.kind, asset.assetId, wpos.x - 110, wpos.y - 45, this.cb.getRegistry(), this.cb.getCustomShapes?.() || []);
    }, optSig);
  }

  screenToWorld(sx, sy) {
    const rect = this._vpRect || this.viewport?.getBoundingClientRect?.() || { left: 0, top: 0 };
    const scale = this.cam.scale || 1;
    return {
      x: (sx - rect.left - (this.viewport?.clientLeft || 0) - this.cam.x) / scale,
      y: (sy - rect.top - (this.viewport?.clientTop || 0) - this.cam.y) / scale
    };
  }

  applyCamera() {
    if (this._cameraRaf) {
      cancelAnimationFrame(this._cameraRaf);
      this._cameraRaf = 0;
    }
    if (this.world) {
      this.world.style.transform = `translate3d(${this.cam.x}px, ${this.cam.y}px, 0) scale(${this.cam.scale})`;
    }
    if (!this._useCanvas2d && this.viewport) {
      this.viewport.style.backgroundPosition = `${this.cam.x}px ${this.cam.y}px`;
      this.viewport.style.backgroundSize = `${24 * this.cam.scale}px ${24 * this.cam.scale}px`;
    }
    if (this.zoomVal) {
      const nextTxt = `${Math.round(this.cam.scale * 100)}%`;
      if (nextTxt !== this._lastZoomText) {
        this._lastZoomText = nextTxt;
        this.zoomVal.textContent = nextTxt;
      }
    }
    if (this.store) {
      this._reconcileViewport({ checkSignatures: false });
    }
    if (this._useCanvas2d) {
      this._renderCanvas2d();
    }
  }

  _computeFitCamera() {
    if (!this.store) return false;
    const nodes = this.store.nodes;
    this._syncViewportMetrics();
    const rect = this._vpRect;
    if (!nodes.length || !rect.width) return false;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const metrics = this._nodeMetrics;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const cached = metrics.get(n.id);
      const w = (cached && cached.w > 0) ? cached.w : (NODE_DEFAULT_WIDTHS[n.type] || 236);
      const h = (cached && cached.h > 0) ? cached.h : (NODE_DEFAULT_HEIGHTS[n.type] || 160);
      const nx = numVal(n.x, 0);
      const ny = numVal(n.y, 0);
      if (nx < x0) x0 = nx;
      if (ny < y0) y0 = ny;
      if (nx + w > x1) x1 = nx + w;
      if (ny + h > y1) y1 = ny + h;
    }
    if (!Number.isFinite(x0)) return false;
    const cw = Math.max(200, x1 - x0), ch = Math.max(200, y1 - y0);
    const ws = document.getElementById("workspace-3col");
    const leftEl = document.querySelector(".ide-left");
    const rightEl = document.querySelector(".ide-right");
    const leftInset = ws?.classList.contains("left-collapsed") ? 0 : (leftEl?.offsetWidth || 248);
    const rightInset = ws?.classList.contains("stage-collapsed") ? 0 : (rightEl?.offsetWidth || 316);
    const availW = Math.max(240, rect.width - leftInset - rightInset);
    const minFitScale = nodes.length > LARGE_GRAPH_THRESHOLD ? 0.14 : 0.45;
    const s = clamp(Math.min((availW - 72) / cw, (rect.height - 116) / ch), minFitScale, 1.0);
    this.cam.scale = s;
    this.cam.x = Math.round(leftInset + (availW - cw * s) * 0.5 - x0 * s);
    this.cam.y = Math.round((rect.height - 64 - ch * s) * 0.5 - y0 * s);
    return true;
  }

  fitCamera() {
    if (!this._computeFitCamera()) return;
    this.applyCamera();
    if (!this._useCanvas2d) this.renderWires();
  }

  // @section measure_node_metrics | 批量读取并缓存单个挂载节点的精确尺寸与端口相对偏移
  _measureNodeMetrics(nodeId, el) {
    if (!el || !this._nodeMetrics) return false;
    const prev = this._nodeMetrics.get(nodeId);
    const w = el.offsetWidth || prev?.w || estimateNodeSize(this.store?.getNode(nodeId)).w;
    const h = el.offsetHeight || prev?.h || estimateNodeSize(this.store?.getNode(nodeId)).h;
    const dots = el.querySelectorAll?.(".port-dot") || [];
    const ports = new Map();
    let changed = !prev || !prev.measured || prev.w !== w || prev.h !== h;

    for (let i = 0; i < dots.length; i++) {
      const dot = dots[i];
      const portType = dot.dataset?.port;
      const dir = dot.dataset?.dir;
      if (!portType || !dir) continue;
      let ox = 0;
      let oy = 0;
      let cur = dot;
      let reachedNode = false;
      while (cur && cur !== el) {
        ox += cur.offsetLeft || 0;
        oy += cur.offsetTop || 0;
        const parent = cur.offsetParent;
        if (!parent) break;
        ox += (parent.clientLeft || 0) - (parent.scrollLeft || 0);
        oy += (parent.clientTop || 0) - (parent.scrollTop || 0);
        if (parent === el) {
          reachedNode = true;
          break;
        }
        cur = parent;
      }
      if (reachedNode) {
        const dx = ox + (dot.offsetWidth || 12) * 0.5;
        const dy = oy;
        const key = `${dir}:${portType}`;
        ports.set(key, { dx, dy });
        const prevP = prev?.ports?.get(key);
        if (!prevP || prevP.dx !== dx || prevP.dy !== dy) changed = true;
      }
    }
    if (prev && prev.ports.size !== ports.size) changed = true;

    const rev = changed ? ((prev?.rev || 0) + 1) : (prev?.rev || 1);
    this._nodeMetrics.set(nodeId, { w, h, measured: true, ports, rev });
    const node = this.store?.getNode(nodeId);
    if (node && changed) {
      const nx = numVal(node.x, 0);
      const ny = numVal(node.y, 0);
      this._nodeGrid.insert(nodeId, nx, ny, nx + w, ny + h);
    }
    return changed;
  }

  _remeasureAllMounted() {
    if (!this.store || !this.nodeEls.size) return;
    const touched = [];
    for (const [id, el] of this.nodeEls) {
      if (this._measureNodeMetrics(id, el)) touched.push(id);
    }
    if (touched.length) this._updateIncidentWires(touched);
  }

  // @section compute_node_sig | 计算单节点渲染签名用于零冗余差分 DOM 协调
  _computeNodeSig(node, reg) {
    const incoming = this._getNodeIncoming(node.id);
    const d = node.data || {};
    const type = node.type;
    const aiAsset = this._resolveAiEditableAsset(node);
    const base = `${type}|${node.bypass ? 1 : 0}|${isAllowedNodeType(type) ? 1 : 0}|${d.assetId || ""}|${d.name || ""}|${aiAsset ? `${aiAsset.kind}:${aiAsset.id}` : ""}`;

    let inSig = "";
    for (let i = 0; i < incoming.length; i++) {
      const w = incoming[i];
      const src = this.store?.getNode(w.from);
      inSig += `;${w.port}:${w.from}:${src?.bypass ? 1 : 0}:${src?.type || ""}:${src?.data?.assetId || ""}`;
    }

    let extra = "";
    if (type === "texture") {
      const tex = reg?.get("texture", d.assetId);
      extra = `${tex?.name || ""}|${tex?.audio?.material || ""}|${objId(tex)}|${reg?.get("palette", "mono")?.rgb ? 1 : 0}`;
    } else if (type === "palette") {
      const pal = reg?.get("palette", d.assetId) || reg?.get("palette", "mono");
      extra = `${pal?.name || ""}|${Array.isArray(pal?.colors) ? pal.colors.join(",") : ""}|${d.derive ? JSON.stringify(d.derive) : ""}`;
    } else if (type === "element") {
      const elem = reg?.get("element", d.assetId);
      const pw = incoming.find(w => w.port === "palette");
      const palNode = pw ? this.store?.getNode(pw.from) : null;
      const activePal = (palNode && !palNode.bypass && palNode.type === "palette") ? palNode : null;
      const boundPal = activePal ? reg?.get("palette", activePal.data?.assetId) : null;
      extra = `${elem?.name || ""}|${elem?.motion?.rise ?? 0}|${boundPal?.name || ""}|${Array.isArray(boundPal?.colors) ? boundPal.colors.join(",") : ""}|${activePal?.data?.derive ? JSON.stringify(activePal.data.derive) : ""}`;
    } else if (type === "trait") {
      const def = reg?.get("trait", d.assetId);
      const ew = incoming.find(w => w.port === "element");
      const boundElem = ew ? reg?.get("element", this.store?.getNode(ew.from)?.data?.assetId) : null;
      extra = `${def?.name || ""}|${def?.stage || ""}|${boundElem?.name || ""}|${d.params ? JSON.stringify(d.params) : ""}`;
    } else if (type === "custom_shape") {
      const curves = Array.isArray(d.curves) ? d.curves : [];
      extra = `${d.frameCount || 24}|${curves.length}|${curves.slice(0, 6).map(c => `${c.index}:${c.color}:${c.note || ""}`).join(",")}`;
    } else if (type === "ribbon" || type === "curve") {
      const texWire = incoming.find(w => w.port === "texture");
      const texSrc = texWire ? this.store?.getNode(texWire.from) : null;
      const wiredDef = (texSrc && !texSrc.bypass && texSrc.type === "texture") ? reg?.get("texture", texSrc.data?.assetId) : null;
      const customTexList = typeof reg?.listCustom === "function" ? reg.listCustom("texture") : null;
      const customTexSig = customTexList?.length ? customTexList.map(t => `${t.id}:${t.name}`).join(",") : "";
      extra = `${d.brushId || "crescent_blade"}|${d.frameStart ?? 5}|${d.frameEnd ?? 15}|${d.geometry?.mode || "center"}|${wiredDef?.name || ""}|${customTexSig}`;
    } else if (type === "body") {
      const def = reg?.get("body", d.assetId);
      extra = `${def?.name || ""}|${def?.sketchData ? 1 : 0}|${d.offsetX ?? 0}|${d.offsetY ?? 0}|${d.scale ?? 1}|${d.motion?.enabled ? 1 : 0}`;
    } else if (type === "projectile") {
      extra = `${d.shape || "orb"}|${d.path || "arc"}|${d.motion?.enabled ? 1 : 0}|${d.frameStart ?? 1}|${d.frameEnd ?? 15}|${d.headRadius ?? 6}|${d.trailLen ?? 0.42}`;
    } else if (type === "beam") {
      extra = `${d.width ?? 14}|${d.chargeFrames ?? 4}|${d.holdFrames ?? 8}|${d.fadeFrames ?? 5}|${d.jagged ?? 0.15}`;
    } else if (type === "emitter") {
      extra = `${d.pattern || "orbit"}|${d.radius ?? 26}|${d.squash ?? 0.42}|${d.count ?? 14}|${d.cycles ?? 1}|${d.motion?.enabled ? 1 : 0}`;
    } else if (type === "mc_shader" || type === "mc_postfx") {
      const def = reg?.get(type, d.assetId || (type === "mc_shader" ? "mc_energy_mesh" : "mc_bloom"));
      const paramSchemaSig = def?.params ? Object.keys(def.params).join(",") : "";
      extra = `${def?.name || ""}|${def?.tag || ""}|${def?.description || ""}|${paramSchemaSig}|${this._hasNodeOutgoing(node.id) ? 1 : 0}|${d.params ? JSON.stringify(d.params) : ""}`;
    }

    if (LAYER_NODE_TYPES.has(type)) {
      extra += `|adv:${countLayerAdvActive(d)}:${d.blend || ""}:${d.opacity ?? ""}:${d.timeOffset ?? ""}:${d.timeScale ?? ""}:${d.seamlessLoop ? 1 : 0}:${d.transform ? JSON.stringify(d.transform) : ""}:${d.paletteTransform ? JSON.stringify(d.paletteTransform) : ""}`;
    }
    return `${base}|in:${inSig}|ex:${extra}`;
  }

  // @section unmount_node_el | 卸载单个离屏或需重建节点的 DOM 并保留展开状态
  _unmountNodeEl(id) {
    const el = this.nodeEls.get(id);
    if (!el) return;
    if (el.querySelector?.("details.gn-adv")?.open) {
      this._openDetailsIds.add(id);
    } else {
      this._openDetailsIds.delete(id);
    }
    this._nodeResizeObserver?.unobserve?.(el);
    if (typeof el.remove === "function") {
      el.remove();
    } else if (el.parentElement && Array.isArray(el.parentElement.children)) {
      const idx = el.parentElement.children.indexOf(el);
      if (idx >= 0) el.parentElement.children.splice(idx, 1);
      el.parentElement = null;
    }
    this.nodeEls.delete(id);
    this.miniCanvases.delete(id);
    this._nodeSigs.delete(id);
  }

  // @section rebuild_node_spatial_index | 增量同步全部节点的二维空间索引并零分配跳过未移动节点
  _rebuildNodeSpatialIndex() {
    if (!this.store) {
      this._nodeGrid.clear();
      return;
    }
    const nodes = this.store.nodes;
    const metrics = this._nodeMetrics;
    const stamp = ++this._nodeIdxStamp;
    let uniqueLive = 0;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const cached = metrics.get(n.id);
      const w = (cached && cached.w > 0) ? cached.w : (NODE_DEFAULT_WIDTHS[n.type] || 236);
      const h = (cached && cached.h > 0) ? cached.h : (NODE_DEFAULT_HEIGHTS[n.type] || 160);
      const nx = numVal(n.x, 0);
      const ny = numVal(n.y, 0);
      const x1 = nx + w;
      const y1 = ny + h;
      let box = this._nodeGrid.getBox(n.id);
      if (box && box.x0 === nx && box.y0 === ny && box.x1 === x1 && box.y1 === y1) {
        if (box._idxStamp !== stamp) {
          box._idxStamp = stamp;
          uniqueLive++;
        }
        continue;
      }
      this._nodeGrid.insert(n.id, nx, ny, x1, y1);
      box = this._nodeGrid.getBox(n.id);
      if (box && box._idxStamp !== stamp) {
        box._idxStamp = stamp;
        uniqueLive++;
      }
    }
    if (uniqueLive !== this._nodeGrid.size) {
      for (const [id, box] of [...this._nodeGrid._items.entries()]) {
        if (box._idxStamp !== stamp) {
          this._nodeGrid.remove(id);
          this._nodeMetrics.delete(id);
          this._openDetailsIds.delete(id);
        }
      }
    }
  }

  // @section reconcile_viewport | 视口虚拟化与差分 DOM 协调，仅挂载可见预算内节点
  _reconcileViewport({ checkSignatures = false } = {}) {
    if (!this.store || !this.nodesLayer) return;
    const totalNodes = this.store.nodes.length;
    const scale = this.cam.scale || 1;
    const pad = 280 / scale;
    const vx0 = (-this.cam.x) / scale - pad;
    const vy0 = (-this.cam.y) / scale - pad;
    const vx1 = (this._vpW - this.cam.x) / scale + pad;
    const vy1 = (this._vpH - this.cam.y) / scale + pad;

    const visIds = this._nodeGrid.queryRect(vx0, vy0, vx1, vy1, this._visNodeIds);
    const visCount = visIds.length;

    const desiredDom = new Set();
    const lodNodes = [];

    // Always pin focused node and currently mounted dragged nodes (bounded by MAX_DOM_NODES)
    const activeDomId = typeof document !== "undefined"
      ? document.activeElement?.closest?.(".gnode")?.dataset?.nodeId
      : null;
    if (activeDomId && this.store.getNode(activeDomId)) desiredDom.add(activeDomId);
    for (const id of this._draggingNodeIds) {
      if (desiredDom.size >= MAX_DOM_NODES) break;
      if (this.nodeEls.has(id) && this.store.getNode(id)) desiredDom.add(id);
    }

    const isLarge = totalNodes > LARGE_GRAPH_THRESHOLD;
    const overviewLod = this._useCanvas2d && isLarge && scale < LOD_SCALE_THRESHOLD && visCount > 36;

    if (!isLarge || (!overviewLod && visCount <= MAX_DOM_NODES)) {
      for (let i = 0; i < visCount; i++) desiredDom.add(visIds[i]);
    } else if (overviewLod) {
      // Overview LOD mode: keep only pinned + up to 16 visible selected nodes in DOM; draw rest on Canvas2D
      let selPinned = 0;
      for (let i = 0; i < visCount; i++) {
        const id = visIds[i];
        if (desiredDom.has(id)) continue;
        if (selPinned < LOD_MAX_PINNED_SELECTED && this.store.selectedNodeIds.has(id)) {
          desiredDom.add(id);
          selPinned++;
        } else {
          const n = this.store.getNode(id);
          if (n) lodNodes.push(n);
        }
      }
    } else {
      // Dense viewport (> MAX_DOM_NODES visible): prioritize pinned, selected, then closest to viewport center
      const vcx = (vx0 + vx1) * 0.5;
      const vcy = (vy0 + vy1) * 0.5;
      const remaining = [];
      for (let i = 0; i < visCount; i++) {
        const id = visIds[i];
        if (desiredDom.has(id)) continue;
        if (this.store.selectedNodeIds.has(id) && desiredDom.size < MAX_DOM_NODES) {
          desiredDom.add(id);
        } else {
          const n = this.store.getNode(id);
          if (!n) continue;
          const dx = numVal(n.x, 0) - vcx;
          const dy = numVal(n.y, 0) - vcy;
          remaining.push({ node: n, distSq: dx * dx + dy * dy });
        }
      }
      if (desiredDom.size < MAX_DOM_NODES && remaining.length > 0) {
        remaining.sort((a, b) => a.distSq - b.distSq);
        const slots = MAX_DOM_NODES - desiredDom.size;
        for (let i = 0; i < remaining.length; i++) {
          if (i < slots) desiredDom.add(remaining[i].node.id);
          else lodNodes.push(remaining[i].node);
        }
      } else {
        for (let i = 0; i < remaining.length; i++) lodNodes.push(remaining[i].node);
      }
    }

    this._lodVisibleNodes = lodNodes;

    // 1. Unmount nodes that left the DOM budget or were deleted
    for (const id of [...this.nodeEls.keys()]) {
      if (!desiredDom.has(id) || !this.store.getNode(id)) {
        this._unmountNodeEl(id);
      }
    }

    // 2. Mount new nodes & differentially replace changed nodes in a single DocumentFragment
    const reg = this.cb.getRegistry();
    const frag = typeof document.createDocumentFragment === "function"
      ? document.createDocumentFragment()
      : null;
    const newlyMounted = [];
    const newlyMountedMinis = [];

    for (const id of desiredDom) {
      const node = this.store.getNode(id);
      if (!node) continue;
      const existing = this.nodeEls.get(id);
      if (existing) {
        if (checkSignatures) {
          const sig = this._computeNodeSig(node, reg);
          if (sig !== this._nodeSigs.get(id)) {
            this._unmountNodeEl(id);
            const el = this._createNodeEl(node, frag, sig);
            newlyMounted.push([id, el]);
            if (node.type === "ribbon" || node.type === "curve" || node.type === "body") {
              newlyMountedMinis.push(id);
            }
            continue;
          }
        }
        this._applyNodeTransform(existing, node.x, node.y);
        existing.classList.toggle("selected", this.store.selectedNodeIds.has(id));
        continue;
      }

      const sig = this._computeNodeSig(node, reg);
      const el = this._createNodeEl(node, frag, sig);
      newlyMounted.push([id, el]);
      if (node.type === "ribbon" || node.type === "curve" || node.type === "body") {
        newlyMountedMinis.push(id);
      }
    }

    if (frag && newlyMounted.length > 0) {
      this.nodesLayer.appendChild(frag);
    }

    // 3. Batch-restore <details> open state, attach ResizeObserver, and measure in ONE read pass
    if (newlyMounted.length > 0) {
      for (let i = 0; i < newlyMounted.length; i++) {
        const [id, el] = newlyMounted[i];
        if (this._openDetailsIds.has(id)) {
          const det = el.querySelector?.("details.gn-adv");
          if (det) det.open = true;
        }
        this._nodeResizeObserver?.observe?.(el);
      }
      const measuredTouched = [];
      for (let i = 0; i < newlyMounted.length; i++) {
        const [id, el] = newlyMounted[i];
        if (this._measureNodeMetrics(id, el)) measuredTouched.push(id);
      }
      if (measuredTouched.length > 0 && this._wireGeom.size > 0) {
        this._updateIncidentWires(measuredTouched);
      }
      if (newlyMountedMinis.length > 0) {
        this.cb.onVisibleMiniNodes?.(newlyMountedMinis);
      }
    }
  }

  rebuildNodes() {
    this._cancelActiveDrag();
    if (!this.store) {
      this._nodeResizeObserver?.disconnect();
      if (this.nodesLayer) this.nodesLayer.innerHTML = "";
      this.nodeEls.clear();
      this.miniCanvases.clear();
      this._nodeSigs.clear();
      this._nodeMetrics.clear();
      this._openDetailsIds.clear();
      this._nodeGrid.clear();
      this._wireGrid.clear();
      this._wireGeom.clear();
      this._lodVisibleNodes = [];
      this._wirePathPool.clear();
      if (this.wiresGroup) this.wiresGroup.innerHTML = "";
      this._wireBoundsPoints = [];
      this._syncWiresSvgBounds([]);
      if (this._useCanvas2d) this._renderCanvas2d();
      return;
    }

    this._rebuildNodeSpatialIndex();
    this._reconcileViewport({ checkSignatures: true });
    this._rebuildWireIndex();
    this.renderWires();
  }

  _resolveAiEditableAsset(node) {
    const reg = this.cb.getRegistry();
    if (!reg) return null;
    if (node.type === "body" || node.type === "trait" || node.type === "element" || node.type === "texture") {
      const def = reg.get(node.type, node.data?.assetId);
      if (def?.aiGenerated) return { kind: node.type, id: def.id, name: def.name };
    } else if (node.type === "ribbon" || node.type === "curve") {
      const def = reg.get("texture", node.data?.brushId);
      if (def?.aiGenerated) return { kind: "texture", id: def.id, name: def.name };
    }
    return null;
  }

  _headerActionsHtml(node) {
    const dupSvg = `<svg viewBox="0 0 14 14" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="4.5" y="4.5" width="7" height="7" rx="1.4"/><path d="M9.5 4.5V3a1.2 1.2 0 0 0-1.2-1.2H3A1.2 1.2 0 0 0 1.8 3v5.3A1.2 1.2 0 0 0 3 9.5h1.5"/></svg>`;
    const aiSvg = `<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.35"><path d="M8 2l1.4 3.6L13 7l-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.4z" stroke-linejoin="round"/></svg>`;
    const aiAsset = this._resolveAiEditableAsset(node);
    const aiBtn = aiAsset ? `<button type="button" class="gn-btn ai-edit" data-act="ai-edit" title="AI 编辑此特效" aria-label="AI 编辑此特效">${aiSvg}</button>` : "";
    const bypassBtn = `<button type="button" class="gn-btn ${node.bypass ? "on" : ""}" data-act="bypass" title="旁路 / 屏蔽此节点 (B)" aria-label="旁路屏蔽">B</button>`;
    return `
      <div class="gn-actions">
        ${aiBtn}
        ${bypassBtn}
        <button type="button" class="gn-btn" data-act="dup" title="复制节点 (Cmd/Ctrl+D)" aria-label="复制节点">${dupSvg}</button>
        <button type="button" class="gn-btn del" data-act="del" title="删除" aria-label="删除节点">×</button>
      </div>
    `;
  }

  _createNodeEl(node, parentTarget = null, precomputedSig = null) {
    const reg = this.cb.getRegistry();
    const isIncompatible = !isAllowedNodeType(node.type);

    const safeTypeClass = /^[a-z0-9_-]+$/i.test(String(node.type || "")) ? node.type : "unknown";
    const el = document.createElement("div");
    el.className = `gnode gnode-${safeTypeClass} ${this.store.selectedNodeIds.has(node.id) ? "selected" : ""} ${node.bypass ? "bypassed" : ""} ${isIncompatible ? "incompatible" : ""}`;
    this._applyNodeTransform(el, numVal(node.x, 0), numVal(node.y, 0));
    el.dataset.nodeId = node.id;

    node.data = node.data || {};
    const incoming = this._getNodeIncoming(node.id);
    const hasPort = p => {
      for (let i = 0; i < incoming.length; i++) if (incoming[i].port === p) return true;
      return false;
    };
    const countPort = p => {
      let c = 0;
      for (let i = 0; i < incoming.length; i++) if (incoming[i].port === p) c++;
      return c;
    };
    const findPort = p => {
      for (let i = 0; i < incoming.length; i++) if (incoming[i].port === p) return incoming[i];
      return null;
    };
    const acts = this._headerActionsHtml(node);
    const assetId = node.data?.assetId;

    if (node.type === "texture") {
      const tex = reg.get("texture", assetId);
      const monoRgb = reg.get("palette", "mono")?.rgb;
      const previewUrl = tex && monoRgb ? getTexPreview(tex, monoRgb) : "";
      el.innerHTML = `
        <div class="gn-head">
          <div class="gn-title"><span>${esc(tex?.name || assetId)}</span><span class="gn-kind">笔触形态</span></div>
          ${acts}
        </div>
        <div class="gn-body">
          ${previewUrl ? `<img class="ac-preview" src="${previewUrl}" alt="${esc(tex.name)}" />` : ""}
          <div class="gn-ports-row">
            <span>材质：${esc(tex?.audio?.material || "steel")}</span>
            <span>输出形态</span>
            <div class="port-dot right" data-port="texture" data-dir="out" style="color:${PORT_COLORS.texture}"></div>
          </div>
        </div>
      `;
    } else if (node.type === "palette") {
      const pal = reg.get("palette", assetId) || reg.get("palette", "mono");
      const baseColors = Array.isArray(pal?.colors) ? pal.colors : [];
      const shownColors = (node.data?.derive && baseColors.length)
        ? derivePaletteColors(baseColors, node.data.derive)
        : baseColors;
      el.innerHTML = `
        <div class="gn-head">
          <div class="gn-title"><span>${esc(pal?.name || assetId || "色板")}</span><span class="gn-kind">色板</span></div>
          ${acts}
        </div>
        <div class="gn-body">
          <div class="ramp-strip">${shownColors.map(c => `<span style="background:${safeHex(c)}"></span>`).join("")}</div>
          <div class="gn-ports-row">
            <span>7 阶白模映射</span><span>输出色板</span>
            <div class="port-dot right" data-port="palette" data-dir="out" style="color:${PORT_COLORS.palette}"></div>
          </div>
          ${buildPaletteDeriveHtml(node)}
        </div>
      `;
      this._bindPaletteDeriveEvents(el, node, baseColors);
    } else if (node.type === "element") {
      const elem = reg.get("element", assetId);
      const pw = findPort("palette");
      const palNode = pw ? this.store.getNode(pw.from) : null;
      const activePalNode = (palNode && !palNode.bypass && palNode.type === "palette") ? palNode : null;
      const boundPal = activePalNode ? reg.get("palette", activePalNode.data?.assetId) : null;
      const rawBoundColors = Array.isArray(boundPal?.colors) ? boundPal.colors : [];
      const boundColors = (activePalNode?.data?.derive && rawBoundColors.length)
        ? derivePaletteColors(rawBoundColors, activePalNode.data.derive)
        : rawBoundColors;
      const rise = numVal(elem?.motion?.rise, 0);
      const riseTxt = rise < 0 ? "上升" : (rise > 0 ? "下坠" : "凝滞");
      el.innerHTML = `
        <div class="gn-head">
          <div class="gn-title"><span>${esc(elem?.name || assetId)}粒子</span><span class="gn-kind">元素粒子</span></div>
          ${acts}
        </div>
        <div class="gn-body">
          ${boundPal
            ? `<div class="ramp-strip">${boundColors.map(c => `<span style="background:${safeHex(c)}"></span>`).join("")}</div>`
            : `<div class="gn-hint-line" style="margin-bottom:6px;">未接色板（继承主体配色）</div>`}
          <div class="gn-ports-row">
            <div class="port-dot left ${boundPal ? "wired" : ""}" data-port="palette" data-dir="in" style="color:${PORT_COLORS.palette}"></div>
            <span>${boundPal ? `色板：${esc(boundPal.name)}` : "输入色板"}</span>
            <span class="mono-sm" style="color:var(--text-dim)">${riseTxt}</span>
          </div>
          <div class="gn-ports-row">
            <span>物理微粒 · 声学材质</span><span>输出元素</span>
            <div class="port-dot diamond right" data-port="element" data-dir="out" style="color:${PORT_COLORS.element}"></div>
          </div>
        </div>
      `;
    } else if (node.type === "trait") {
      const def = reg.get("trait", assetId);
      const ew = findPort("element");
      const boundElem = ew ? reg.get("element", this.store.getNode(ew.from)?.data?.assetId) : null;
      let slidersHtml = "";
      if (def?.params) {
        for (const [k, spec] of Object.entries(def.params)) {
          const val = node.data?.params?.[k] ?? spec.value;
          slidersHtml += `
            <div class="field-row">
              <div class="field-top"><span>${esc(spec.label)}</span><span data-pval="${esc(k)}">${esc(val)}</span></div>
              <input type="range" data-param="${esc(k)}" min="${esc(spec.min)}" max="${esc(spec.max)}" step="${esc(spec.step)}" value="${esc(val)}" />
            </div>`;
        }
      }
      el.innerHTML = `
        <div class="gn-head">
          <div class="gn-title"><span>${esc(def?.name || assetId)}</span><span class="gn-kind">${STAGE_LABELS[def?.stage] || "动态修饰"}</span></div>
          ${acts}
        </div>
        <div class="gn-body">
          <div class="gn-ports-row">
            <div class="port-dot diamond left ${boundElem ? "wired" : ""}" data-port="element" data-dir="in" style="color:${PORT_COLORS.element}"></div>
            <span>${boundElem ? `元素修饰：${esc(boundElem.name)}` : "未接元素"}</span>
            <div class="port-dot right" data-port="trait" data-dir="out" style="color:${PORT_COLORS.trait}"></div>
          </div>
          ${slidersHtml}
        </div>
      `;
      el.querySelectorAll("input[type='range']").forEach(inp => {
        inp.addEventListener("pointerdown", e => { e.stopPropagation(); this.store.pushHistory(); });
        inp.addEventListener("input", e => {
          const k = e.target.dataset.param, v = parseFloat(e.target.value);
          node.data.params = node.data.params || {};
          node.data.params[k] = v;
          const pv = el.querySelector(`[data-pval="${cssEsc(k)}"]`);
          if (pv) pv.textContent = String(v);
          this.store.emit("param", node.id);
        });
        inp.addEventListener("change", () => this.store.emit("param", node.id));
      });
    } else if (node.type === "custom_shape") {
      const d = node.data;
      const trCount = countPort("trait");
      const cCount = d.curves?.length || 0;
      const dotsHtml = (d.curves || []).slice(0, 6).map(c => {
        const index = esc(c.index);
        return `<span class="sk-mini-dot" style="background:${safeHex(c.color)}" title="#${index} ${esc(c.note || "")}">#${index}</span>`;
      }).join("");
      el.innerHTML = `
        <div class="gn-head">
          <div class="gn-title"><span>${esc(d.name || "自定义形态")}</span><span class="gn-kind">自定义形态</span></div>
          ${acts}
        </div>
        <div class="gn-body">
          <div class="curve-ports-grid" style="padding:2px 0 6px;">
            <div class="gn-ports-row">
              <div class="port-dot left ${hasPort("palette") ? "wired" : ""}" data-port="palette" data-dir="in" style="color:${PORT_COLORS.palette}"></div>
              <span>色板</span>
              <span class="mono-sm" style="color:var(--text-dim)">${hasPort("palette") ? "已着色" : "白模"}</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot diamond left ${hasPort("element") ? "wired" : ""}" data-port="element" data-dir="in" style="color:${PORT_COLORS.element}"></div>
              <span>物理粒子</span>
              <span class="mono-sm" style="color:var(--text-dim)">${cCount} 条曲线 · ${esc(d.frameCount || 24)} 帧</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot left ${trCount ? "wired" : ""}" data-port="trait" data-dir="in" style="color:${PORT_COLORS.trait}"></div>
              <span>动态修饰 (${trCount})</span>
              <span style="color:var(--p-vfx)">输出至预览</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot diamond left ${hasPort("shader") ? "wired" : ""}" data-port="shader" data-dir="in" style="color:${PORT_COLORS.shader}"></div>
              <span>MC 3D 着色器</span>
              <span class="mono-sm" style="color:var(--text-dim)">${hasPort("shader") ? "已挂载" : "自动"}</span>
            </div>
          </div>
          <div class="sk-mini-dots">${dotsHtml || `<span class="mono-sm" style="color:var(--text-dim)">尚未绘制曲线</span>`}</div>
          <div class="curve-actions" style="margin-top:6px;">
            <button type="button" class="tbtn sm primary" data-act="edit-sketch" style="flex:1;justify-content:center;">打开多曲线画板</button>
          </div>
        </div>
      `;
      el.querySelector("[data-act='edit-sketch']").addEventListener("click", () => {
        this.cb.onOpenSketchModal?.({
          boundNodeId: node.id,
          shape: { id: d.shapeId, name: d.name, fps: d.fps, frameCount: d.frameCount, curves: d.curves || [] }
        });
      });
    } else if (node.type === "ribbon" || node.type === "curve") {
      const d = node.data;
      const trCount = countPort("trait");
      const texWire = findPort("texture");
      const texSrc = texWire ? this.store.getNode(texWire.from) : null;
      const hasWiredTex = Boolean(texSrc && !texSrc.bypass && texSrc.type === "texture");
      const wiredTexDef = hasWiredTex ? reg.get("texture", texSrc.data?.assetId) : null;
      const wiredTexLabel = wiredTexDef?.name || texSrc?.data?.assetId || "已连线";
      const selectedBrushId = d.brushId || "crescent_blade";
      const brushOpts = buildBrushSelectOptionsHtml(reg, selectedBrushId);
      const fStart = numVal(d.frameStart, 5);
      const fEnd = numVal(d.frameEnd, 15);
      el.innerHTML = `
        <div class="gn-head">
          <div class="gn-title"><span>${esc(d.name || "条带斩击")}</span><span class="gn-kind">条带斩击</span></div>
          ${acts}
        </div>
        <div class="gn-body">
          <div class="curve-ports-grid" style="padding:2px 0 6px;">
            <div class="gn-ports-row">
              <div class="port-dot left ${hasPort("texture") ? "wired" : ""}" data-port="texture" data-dir="in" style="color:${PORT_COLORS.texture}"></div>
              <span>笔触纹理</span>
              <span class="mono-sm" style="color:var(--text-dim)">${hasWiredTex ? esc(wiredTexLabel) : "内置预设"}</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot left ${hasPort("palette") ? "wired" : ""}" data-port="palette" data-dir="in" style="color:${PORT_COLORS.palette}"></div>
              <span>色板</span>
              <span class="mono-sm" style="color:var(--text-dim)">${fStart}-${fEnd} 帧</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot diamond left ${hasPort("element") ? "wired" : ""}" data-port="element" data-dir="in" style="color:${PORT_COLORS.element}"></div>
              <span>物理粒子</span>
              <span class="mono-sm" style="color:var(--text-dim)">${d.geometry?.mode === "dual" ? "双轨" : "单轨"}</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot left ${trCount ? "wired" : ""}" data-port="trait" data-dir="in" style="color:${PORT_COLORS.trait}"></div>
              <span>动态修饰 (${trCount})</span>
              <span style="color:var(--p-vfx)">输出至预览</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot diamond left ${hasPort("shader") ? "wired" : ""}" data-port="shader" data-dir="in" style="color:${PORT_COLORS.shader}"></div>
              <span>MC 3D 着色器</span>
              <span class="mono-sm" style="color:var(--text-dim)">${hasPort("shader") ? "已挂载" : "自动"}</span>
            </div>
          </div>
          <div class="field-row" style="margin-bottom:6px;">
            <div class="field-top">
              <span>预设笔触</span>
              ${hasWiredTex ? `<span class="mono-sm" style="color:var(--accent)">由连线纹理覆盖</span>` : ""}
            </div>
            <select class="gn-select ${hasWiredTex ? "is-overridden" : ""}" data-act="ribbon-brush" ${hasWiredTex ? "disabled" : ""} title="${hasWiredTex ? "已接入外部笔触纹理连线，断开连线后可切换内置预设" : "选择内置条带笔触"}">${brushOpts}</select>
          </div>
          <canvas class="mini-body-canvas" width="128" height="128" title="点击编辑内置运动曲线"></canvas>
          <div class="curve-actions">
            <button type="button" class="tbtn sm primary" data-act="edit-curve" style="flex:1;justify-content:center;">编辑运动曲线</button>
          </div>
        </div>
      `;
      const bSel = el.querySelector("[data-act='ribbon-brush']");
      bSel?.addEventListener("pointerdown", e => e.stopPropagation());
      bSel?.addEventListener("change", e => {
        this.store.pushHistory();
        d.brushId = e.target.value;
        this.store.emit("param", node.id);
      });
      const cc = el.querySelector(".mini-body-canvas");
      if (cc) {
        this.miniCanvases.set(node.id, { vfxCanvas: cc, vfxCtx: cc.getContext?.("2d") || null });
      }
      const openCurve = () => this.cb.onOpenCurveEditor(node.id);
      cc?.addEventListener("click", openCurve);
      el.querySelector("[data-act='edit-curve']")?.addEventListener("click", openCurve);
    } else if (node.type === "body") {
      const def = reg.get("body", assetId);
      const trCount = countPort("trait");
      const bd = node.data;
      const ox = numVal(bd.offsetX, 0), oy = numVal(bd.offsetY, 0), sc = Math.round(numVal(bd.scale, 1) * 100);
      const mOn = Boolean(bd.motion?.enabled);
      el.innerHTML = `
        <div class="gn-head">
          <div class="gn-title"><span>${esc(def?.name || assetId)}</span><span class="gn-kind">主体特效</span></div>
          ${acts}
        </div>
        <div class="gn-body">
          <div class="curve-ports-grid" style="padding:2px 0 6px;">
            <div class="gn-ports-row">
              <div class="port-dot left ${hasPort("palette") ? "wired" : ""}" data-port="palette" data-dir="in" style="color:${PORT_COLORS.palette}"></div>
              <span>色板</span>
              <span class="mono-sm" style="color:var(--text-dim)">${hasPort("palette") ? "已着色" : "白模"}</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot diamond left ${hasPort("element") ? "wired" : ""}" data-port="element" data-dir="in" style="color:${PORT_COLORS.element}"></div>
              <span>元素粒子</span>
              <span class="mono-sm" style="color:var(--text-dim)">${ox},${oy} · ${sc}%</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot left ${trCount ? "wired" : ""}" data-port="trait" data-dir="in" style="color:${PORT_COLORS.trait}"></div>
              <span>动态修饰 (${trCount})</span>
              <span style="color:var(--p-vfx)">输出至预览</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot diamond left ${hasPort("shader") ? "wired" : ""}" data-port="shader" data-dir="in" style="color:${PORT_COLORS.shader}"></div>
              <span>MC 3D 着色器</span>
              <span class="mono-sm" style="color:var(--text-dim)">${hasPort("shader") ? "已挂载" : "自动"}</span>
            </div>
          </div>
          <canvas class="mini-body-canvas" width="128" height="128"></canvas>
          <div class="motion-row">
            <label class="motion-chk"><input type="checkbox" data-act="toggle-motion" ${mOn ? "checked" : ""} /><span>启用运动曲线</span></label>
            <div style="display:flex;gap:4px;">
              ${def?.sketchData ? `<button type="button" class="tbtn sm" data-act="edit-sketch-body" title="重新打开多曲线画板编辑蓝图与 AI 修改">曲线画板</button>` : ""}
              <button type="button" class="tbtn sm ${mOn ? "primary" : ""}" data-act="edit-body">编辑曲线 / 定位</button>
            </div>
          </div>
        </div>
      `;
      const bc = el.querySelector(".mini-body-canvas");
      if (bc) {
        this.miniCanvases.set(node.id, { vfxCanvas: bc, vfxCtx: bc.getContext?.("2d") || null });
      }
      const openBody = () => this.cb.onOpenCurveEditor(node.id);
      bc?.addEventListener("click", openBody);
      el.querySelector("[data-act='edit-body']")?.addEventListener("click", openBody);
      el.querySelector("[data-act='edit-sketch-body']")?.addEventListener("click", () => {
        this.cb.onOpenSketchModal?.({
          workMode: "ai",
          linkedAsset: { kind: "body", id: assetId, name: def?.name || assetId, hasBackup: Boolean(def?.hasBackup) },
          sketchData: def?.sketchData
        });
      });
      const mChk = el.querySelector("[data-act='toggle-motion']");
      mChk?.addEventListener("pointerdown", e => e.stopPropagation());
      mChk?.addEventListener("change", e => {
        this.store.pushHistory();
        if (!bd.motion) bd.motion = makeDefaultMotion("body", false);
        bd.motion.enabled = e.target.checked;
        this.store.emit("graph");
      });
    } else if (node.type === "projectile") {
      const d = node.data;
      const trCount = countPort("trait");
      const shapeOpts = [
        ["orb", "能量法球"], ["arrow", "穿刺箭矢"], ["bolt", "能量脉冲弹"], ["shard", "棱刺晶镖"]
      ].map(([v, l]) => `<option value="${v}" ${(d.shape || "orb") === v ? "selected" : ""}>${l}</option>`).join("");
      const activePath = (d.motion?.enabled || d.path === "curve") ? "curve" : (d.path || "arc");
      const pathOpts = [
        ["arc", "抛物线"], ["linear", "直线"], ["wave", "正弦波动"], ["curve", "自定义运动曲线"]
      ].map(([v, l]) => `<option value="${v}" ${activePath === v ? "selected" : ""}>${l}</option>`).join("");
      const fStart = numVal(d.frameStart, 1);
      const fEnd = numVal(d.frameEnd, 15);
      const headRadius = numVal(d.headRadius, 6);
      const trailLen = numVal(d.trailLen, 0.42);
      el.innerHTML = `
        <div class="gn-head">
          <div class="gn-title"><span>${esc(d.name || "弹道飞行")}</span><span class="gn-kind">弹道飞行</span></div>
          ${acts}
        </div>
        <div class="gn-body">
          <div class="curve-ports-grid" style="padding:2px 0 6px;">
            <div class="gn-ports-row">
              <div class="port-dot left ${hasPort("texture") ? "wired" : ""}" data-port="texture" data-dir="in" style="color:${PORT_COLORS.texture}"></div>
              <span>拖尾笔触</span>
              <span class="mono-sm" style="color:var(--text-dim)">${fStart}-${fEnd} 帧</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot left ${hasPort("palette") ? "wired" : ""}" data-port="palette" data-dir="in" style="color:${PORT_COLORS.palette}"></div>
              <span>色板</span>
              <span class="mono-sm" style="color:var(--text-dim)">${hasPort("palette") ? "已着色" : "白模"}</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot diamond left ${hasPort("element") ? "wired" : ""}" data-port="element" data-dir="in" style="color:${PORT_COLORS.element}"></div>
              <span>元素粒子</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot left ${trCount ? "wired" : ""}" data-port="trait" data-dir="in" style="color:${PORT_COLORS.trait}"></div>
              <span>动态修饰 (${trCount})</span>
              <span style="color:var(--p-vfx)">输出至预览</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot diamond left ${hasPort("shader") ? "wired" : ""}" data-port="shader" data-dir="in" style="color:${PORT_COLORS.shader}"></div>
              <span>MC 3D 着色器</span>
              <span class="mono-sm" style="color:var(--text-dim)">${hasPort("shader") ? "已挂载" : "自动"}</span>
            </div>
          </div>
          <div class="field-row">
            <div class="field-top"><span>弹头形态</span></div>
            <select class="gn-select" data-pk="shape">${shapeOpts}</select>
          </div>
          <div class="field-row">
            <div class="field-top"><span>飞行路径</span></div>
            <select class="gn-select" data-pk="path">${pathOpts}</select>
          </div>
          <div class="field-row">
            <div class="field-top"><span>弹头半径</span><span data-pval="headRadius">${headRadius.toFixed(1)}px</span></div>
            <input type="range" data-pk="headRadius" min="3" max="14" step="0.5" value="${headRadius}" />
          </div>
          <div class="field-row">
            <div class="field-top"><span>拖尾长度</span><span data-pval="trailLen">${Math.round(trailLen * 100)}%</span></div>
            <input type="range" data-pk="trailLen" min="0.08" max="0.85" step="0.02" value="${trailLen}" />
          </div>
          <div class="field-row">
            <div class="field-top"><span>命中帧</span><span data-pval="frameEnd">第 ${Math.round(fEnd)} 帧</span></div>
            <input type="range" data-pk="frameEnd" min="6" max="36" step="1" value="${Math.round(fEnd)}" />
          </div>
          <div class="curve-actions" style="margin-top:6px;">
            <button type="button" class="tbtn sm ${activePath === "curve" ? "primary" : ""}" data-act="edit-proj-curve" style="flex:1;justify-content:center;">编辑运动曲线</button>
          </div>
        </div>
      `;
      el.querySelectorAll("select[data-pk]").forEach(sel => {
        sel.addEventListener("pointerdown", e => e.stopPropagation());
        sel.addEventListener("change", e => {
          this.store.pushHistory();
          const k = e.target.dataset.pk;
          d[k] = e.target.value;
          if (k === "path") {
            if (!d.motion) d.motion = makeDefaultMotion("projectile", false);
            d.motion.enabled = e.target.value === "curve";
            this.store.emit("graph");
            return;
          }
          this.store.emit("param", node.id);
        });
      });
      el.querySelector("[data-act='edit-proj-curve']")?.addEventListener("click", () => {
        if (!d.motion?.enabled || d.path !== "curve") {
          this.store.pushHistory();
          if (!d.motion) d.motion = makeDefaultMotion("projectile", true);
          d.motion.enabled = true;
          d.path = "curve";
          this.store.emit("graph");
        }
        this.cb.onOpenCurveEditor(node.id);
      });
      el.querySelectorAll("input[type='range'][data-pk]").forEach(inp => {
        inp.addEventListener("pointerdown", e => { e.stopPropagation(); this.store.pushHistory(); });
        inp.addEventListener("input", e => {
          const k = e.target.dataset.pk;
          const v = parseFloat(e.target.value);
          d[k] = v;
          const pv = el.querySelector(`[data-pval="${cssEsc(k)}"]`);
          if (pv) {
            if (k === "headRadius") pv.textContent = `${v.toFixed(1)}px`;
            else if (k === "trailLen") pv.textContent = `${Math.round(v * 100)}%`;
            else if (k === "frameEnd") pv.textContent = `第 ${Math.round(v)} 帧`;
          }
          this.store.emit("param", node.id);
        });
      });
    } else if (node.type === "beam") {
      const d = node.data;
      const trCount = countPort("trait");
      const width = numVal(d.width, 14);
      const chargeFrames = numVal(d.chargeFrames, 4);
      const holdFrames = numVal(d.holdFrames, 8);
      const fadeFrames = numVal(d.fadeFrames, 5);
      const jagged = numVal(d.jagged, 0.15);
      el.innerHTML = `
        <div class="gn-head">
          <div class="gn-title"><span>${esc(d.name || "激光射线")}</span><span class="gn-kind">激光射线</span></div>
          ${acts}
        </div>
        <div class="gn-body">
          <div class="curve-ports-grid" style="padding:2px 0 6px;">
            <div class="gn-ports-row">
              <div class="port-dot left ${hasPort("texture") ? "wired" : ""}" data-port="texture" data-dir="in" style="color:${PORT_COLORS.texture}"></div>
              <span>光束纹理</span>
              <span class="mono-sm" style="color:var(--text-dim)">${chargeFrames}+${holdFrames}+${fadeFrames} 帧</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot left ${hasPort("palette") ? "wired" : ""}" data-port="palette" data-dir="in" style="color:${PORT_COLORS.palette}"></div>
              <span>色板</span>
              <span class="mono-sm" style="color:var(--text-dim)">${hasPort("palette") ? "已着色" : "白模"}</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot diamond left ${hasPort("element") ? "wired" : ""}" data-port="element" data-dir="in" style="color:${PORT_COLORS.element}"></div>
              <span>元素粒子</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot left ${trCount ? "wired" : ""}" data-port="trait" data-dir="in" style="color:${PORT_COLORS.trait}"></div>
              <span>动态修饰 (${trCount})</span>
              <span style="color:var(--p-vfx)">输出至预览</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot diamond left ${hasPort("shader") ? "wired" : ""}" data-port="shader" data-dir="in" style="color:${PORT_COLORS.shader}"></div>
              <span>MC 3D 着色器</span>
              <span class="mono-sm" style="color:var(--text-dim)">${hasPort("shader") ? "已挂载" : "自动"}</span>
            </div>
          </div>
          <div class="field-row">
            <div class="field-top"><span>光束宽度</span><span data-pval="width">${Math.round(width)}px</span></div>
            <input type="range" data-bk="width" min="4" max="26" step="1" value="${width}" />
          </div>
          <div class="field-row">
            <div class="field-top"><span>蓄力前摇</span><span data-pval="chargeFrames">${Math.round(chargeFrames)} 帧</span></div>
            <input type="range" data-bk="chargeFrames" min="0" max="12" step="1" value="${chargeFrames}" />
          </div>
          <div class="field-row">
            <div class="field-top"><span>爆发持续</span><span data-pval="holdFrames">${Math.round(holdFrames)} 帧</span></div>
            <input type="range" data-bk="holdFrames" min="2" max="20" step="1" value="${holdFrames}" />
          </div>
          <div class="field-row">
            <div class="field-top"><span>电弧抖动</span><span data-pval="jagged">${Math.round(jagged * 100)}%</span></div>
            <input type="range" data-bk="jagged" min="0" max="1" step="0.05" value="${jagged}" />
          </div>
        </div>
      `;
      el.querySelectorAll("input[type='range'][data-bk]").forEach(inp => {
        inp.addEventListener("pointerdown", e => { e.stopPropagation(); this.store.pushHistory(); });
        inp.addEventListener("input", e => {
          const k = e.target.dataset.bk;
          const v = parseFloat(e.target.value);
          d[k] = v;
          const pv = el.querySelector(`[data-pval="${cssEsc(k)}"]`);
          if (pv) {
            if (k === "width") pv.textContent = `${Math.round(v)}px`;
            else if (k === "jagged") pv.textContent = `${Math.round(v * 100)}%`;
            else pv.textContent = `${Math.round(v)} 帧`;
          }
          this.store.emit("param", node.id);
        });
      });
    } else if (node.type === "emitter") {
      const d = node.data;
      const trCount = countPort("trait");
      const patOpts = [
        ["shield", "球形护盾"], ["orbit", "环绕光环"], ["rise", "上升灼烧/毒雾"], ["frost", "寒霜冰晶"], ["heal", "治疗星尘"]
      ].map(([v, l]) => `<option value="${v}" ${(d.pattern || "orbit") === v ? "selected" : ""}>${l}</option>`).join("");
      const radius = numVal(d.radius, 26);
      const squash = numVal(d.squash, 0.42);
      const count = numVal(d.count, 14);
      const cycles = numVal(d.cycles, 1);
      el.innerHTML = `
        <div class="gn-head">
          <div class="gn-title"><span>${esc(d.name || "循环状态")}</span><span class="gn-kind">无缝循环</span></div>
          ${acts}
        </div>
        <div class="gn-body">
          <div class="curve-ports-grid" style="padding:2px 0 6px;">
            <div class="gn-ports-row">
              <div class="port-dot left ${hasPort("palette") ? "wired" : ""}" data-port="palette" data-dir="in" style="color:${PORT_COLORS.palette}"></div>
              <span>色板</span>
              <span class="mono-sm" style="color:var(--text-dim)">${hasPort("palette") ? "已着色" : "白模"}</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot diamond left ${hasPort("element") ? "wired" : ""}" data-port="element" data-dir="in" style="color:${PORT_COLORS.element}"></div>
              <span>元素粒子</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot left ${trCount ? "wired" : ""}" data-port="trait" data-dir="in" style="color:${PORT_COLORS.trait}"></div>
              <span>动态修饰 (${trCount})</span>
              <span style="color:var(--p-vfx)">前后景循环</span>
            </div>
            <div class="gn-ports-row">
              <div class="port-dot diamond left ${hasPort("shader") ? "wired" : ""}" data-port="shader" data-dir="in" style="color:${PORT_COLORS.shader}"></div>
              <span>MC 3D 着色器</span>
              <span class="mono-sm" style="color:var(--text-dim)">${hasPort("shader") ? "已挂载" : "自动"}</span>
            </div>
          </div>
          <div class="field-row">
            <div class="field-top"><span>循环拓扑</span></div>
            <select class="gn-select" data-ek="pattern">${patOpts}</select>
          </div>
          <div class="field-row">
            <div class="field-top"><span>分布半径</span><span data-pval="radius">${Math.round(radius)}px</span></div>
            <input type="range" data-ek="radius" min="10" max="48" step="1" value="${radius}" />
          </div>
          <div class="field-row">
            <div class="field-top"><span>纵横扁率</span><span data-pval="squash">${squash.toFixed(2)}</span></div>
            <input type="range" data-ek="squash" min="0.2" max="1.05" step="0.02" value="${squash}" />
          </div>
          <div class="field-row">
            <div class="field-top"><span>粒子数量</span><span data-pval="count">${Math.round(count)}</span></div>
            <input type="range" data-ek="count" min="4" max="36" step="1" value="${count}" />
          </div>
          <div class="field-row">
            <div class="field-top"><span>周期圈数</span><span data-pval="cycles">${Math.round(cycles)} 圈</span></div>
            <input type="range" data-ek="cycles" min="1" max="3" step="1" value="${cycles}" />
          </div>
          <div class="motion-row">
            <label class="motion-chk"><input type="checkbox" data-act="toggle-emit-motion" ${d.motion?.enabled ? "checked" : ""} /><span>启用运动曲线</span></label>
            <button type="button" class="tbtn sm ${d.motion?.enabled ? "primary" : ""}" data-act="edit-emit-curve">编辑曲线</button>
          </div>
        </div>
      `;
      el.querySelector("select[data-ek='pattern']")?.addEventListener("pointerdown", e => e.stopPropagation());
      el.querySelector("select[data-ek='pattern']")?.addEventListener("change", e => {
        this.store.pushHistory();
        d.pattern = e.target.value;
        this.store.emit("param", node.id);
      });
      const emChk = el.querySelector("[data-act='toggle-emit-motion']");
      emChk?.addEventListener("pointerdown", e => e.stopPropagation());
      emChk?.addEventListener("change", e => {
        this.store.pushHistory();
        if (!d.motion) d.motion = makeDefaultMotion("emitter", false);
        d.motion.enabled = e.target.checked;
        this.store.emit("graph");
      });
      el.querySelector("[data-act='edit-emit-curve']")?.addEventListener("click", () => {
        if (!d.motion?.enabled) {
          this.store.pushHistory();
          if (!d.motion) d.motion = makeDefaultMotion("emitter", true);
          d.motion.enabled = true;
          this.store.emit("graph");
        }
        this.cb.onOpenCurveEditor(node.id);
      });
      el.querySelectorAll("input[type='range'][data-ek]").forEach(inp => {
        inp.addEventListener("pointerdown", e => { e.stopPropagation(); this.store.pushHistory(); });
        inp.addEventListener("input", e => {
          const k = e.target.dataset.ek;
          const v = parseFloat(e.target.value);
          d[k] = v;
          const pv = el.querySelector(`[data-pval="${cssEsc(k)}"]`);
          if (pv) {
            if (k === "radius") pv.textContent = `${Math.round(v)}px`;
            else if (k === "squash") pv.textContent = v.toFixed(2);
            else if (k === "cycles") pv.textContent = `${Math.round(v)} 圈`;
            else pv.textContent = `${Math.round(v)}`;
          }
          this.store.emit("param", node.id);
        });
      });
    } else if (node.type === "mc_shader" || node.type === "mc_postfx") {
      const isShader = node.type === "mc_shader";
      const mcAssetId = node.data?.assetId || (isShader ? "mc_energy_mesh" : "mc_bloom");
      const def = reg.get(node.type, mcAssetId);
      if (!node.data.params || typeof node.data.params !== "object") node.data.params = {};
      const params = node.data.params;
      const paramRows = [];
      if (def?.params) {
        for (const [k, spec] of Object.entries(def.params)) {
          const val = params[k] !== undefined ? params[k] : spec.value;
          if (spec.type === "select") {
            const optsHtml = (spec.options || []).map(o =>
              `<option value="${esc(o.value)}" ${val === o.value ? "selected" : ""}>${esc(o.label)}</option>`
            ).join("");
            paramRows.push(`
              <div class="field-row">
                <div class="field-top"><span>${esc(spec.label)}</span></div>
                <select class="gn-select" data-mck="${esc(k)}">${optsHtml}</select>
              </div>
            `);
          } else {
            const step = numVal(spec.step, 0.05);
            const numericVal = numVal(val, numVal(spec.value, 0));
            const disp = step >= 1 ? String(Math.round(numericVal)) : numericVal.toFixed(step < 0.1 ? 2 : 1);
            paramRows.push(`
              <div class="field-row">
                <div class="field-top"><span>${esc(spec.label)}</span><span data-mcval="${esc(k)}">${esc(disp)}</span></div>
                <input type="range" data-mck="${esc(k)}" min="${esc(spec.min)}" max="${esc(spec.max)}" step="${esc(step)}" value="${esc(numericVal)}" />
              </div>
            `);
          }
        }
      }
      const badgeColor = isShader ? "#e5b567" : "#eb6f92";
      const kindLabel = isShader ? "MC 3D 着色器" : "MC 后处理";
      const isShaderWired = isShader && this._hasNodeOutgoing(node.id);
      const outRow = isShader
        ? `<div class="gn-ports-row">
             <span class="mono-sm" style="color:var(--text-dim)">${esc(def?.tag || "3D")}</span>
             <span style="margin-left:auto;color:${badgeColor}">输出至形态</span>
             <div class="port-dot diamond right ${isShaderWired ? "wired" : ""}" data-port="shader" data-dir="out" style="color:${PORT_COLORS.shader}"></div>
           </div>`
        : `<div class="gn-ports-row">
             <span class="mono-sm" style="color:${badgeColor}">${esc(def?.tag || "后处理")}</span>
             <span style="margin-left:auto;color:var(--text-dim)">场景级自动生效</span>
           </div>`;

      el.innerHTML = `
        <div class="gn-head">
          <div class="gn-title"><span>${esc(def?.name || mcAssetId)}</span><span class="gn-kind" style="color:${badgeColor}">${kindLabel}</span></div>
          ${acts}
        </div>
        <div class="gn-body">
          <div class="curve-ports-grid" style="padding:2px 0 6px;">${outRow}</div>
          <div class="gn-desc" style="font-size:10.5px;color:var(--text-dim);margin-bottom:6px;line-height:1.35;">${esc(def?.description || "")}</div>
          ${paramRows.join("")}
        </div>
      `;
      el.querySelectorAll("select[data-mck]").forEach(sel => {
        sel.addEventListener("pointerdown", e => e.stopPropagation());
        sel.addEventListener("change", e => {
          this.store.pushHistory();
          params[e.target.dataset.mck] = e.target.value;
          this.store.emit("mc3d_param", node.id);
        });
      });
      el.querySelectorAll("input[type='range'][data-mck]").forEach(inp => {
        inp.addEventListener("pointerdown", e => { e.stopPropagation(); this.store.pushHistory(); });
        inp.addEventListener("input", e => {
          const k = e.target.dataset.mck;
          const v = parseFloat(e.target.value);
          if (!Number.isFinite(v)) return;
          params[k] = v;
          const step = numVal(def?.params?.[k]?.step, 0.05);
          const pv = el.querySelector(`[data-mcval="${cssEsc(k)}"]`);
          if (pv) pv.textContent = step >= 1 ? String(Math.round(v)) : v.toFixed(step < 0.1 ? 2 : 1);
          this.store.emit("mc3d_param", node.id);
        });
      });
    } else {
      el.innerHTML = `
        <div class="gn-head">
          <div class="gn-title"><span>${esc(node.data?.name || assetId || node.type || "未知节点")}</span><span class="gn-kind">不兼容</span></div>
          ${acts}
        </div>
        <div class="gn-body">
          <div class="gn-hint-line">不支持的节点类型：${esc(node.type || "unknown")}</div>
        </div>
      `;
    }

    if (LAYER_NODE_TYPES.has(node.type)) {
      const bodyEl = el.querySelector(".gn-body");
      if (bodyEl) {
        bodyEl.insertAdjacentHTML("beforeend", buildLayerAdvHtml(node));
        this._bindLayerAdvEvents(el, node);
      }
    }

    // Header actions
    el.querySelectorAll(".gn-btn").forEach(btn => btn.addEventListener("pointerdown", e => e.stopPropagation()));
    el.querySelector("[data-act='ai-edit']")?.addEventListener("click", e => {
      const aiAsset = this._resolveAiEditableAsset(node);
      if (!aiAsset) return;
      const rect = e.currentTarget.getBoundingClientRect();
      this.cb.onAiEditAsset?.(rect.left, rect.bottom + 8, aiAsset);
    });
    el.querySelector("[data-act='del']")?.addEventListener("click", () => this.store.removeNode(node.id));
    el.querySelector("[data-act='bypass']")?.addEventListener("click", () => {
      const bypassed = this.store.toggleBypass(node.id);
      this.cb.onToast(bypassed ? "已旁路屏蔽该节点" : "已恢复该节点");
    });
    el.querySelector("[data-act='dup']")?.addEventListener("click", () => {
      this.store.duplicateNode(node.id);
      this.cb.onToast("已复制节点");
    });

    // Node dragging (supports multi-selected group drag & Shift+Click toggle)
    const head = el.querySelector(".gn-head");
    head?.addEventListener("pointerdown", e => {
      if (!this.store || e.target.closest("button") || e.ctrlKey || e.metaKey || e.button === 1) return;
      e.stopPropagation();
      this._startNodeDrag(node, e);
    });

    el.querySelectorAll(".port-dot").forEach(port => {
      port.addEventListener("pointerdown", e => {
        e.stopPropagation();
        if (port.dataset.dir !== "out") return;
        this._startWireDrag(node, port.dataset.port, e);
      });
    });

    this.nodeEls.set(node.id, el);
    if (precomputedSig !== null) this._nodeSigs.set(node.id, precomputedSig);
    (parentTarget || this.nodesLayer).appendChild(el);
    return el;
  }

  // @section bind_derive_controls | 为色板派生或图层色板变换控件绑定统一交互事件
  _bindDeriveControls(det, owner, key, attrKey, valAttrKey, resetAct, onAfterChange) {
    det.querySelector(`select[${attrKey}="preset"]`)?.addEventListener("change", e => {
      this.store.pushHistory();
      const val = e.target.value;
      owner[key] = { ...(owner[key] || {}), preset: val || undefined };
      pruneDeriveObj(owner, key);
      onAfterChange();
    });

    det.querySelectorAll(`input[type='range'][${attrKey}]`).forEach(inp => {
      inp.addEventListener("pointerdown", e => { e.stopPropagation(); this.store.pushHistory(); });
      inp.addEventListener("input", e => {
        const k = e.target.getAttribute(attrKey);
        const v = parseFloat(e.target.value);
        if (!Number.isFinite(v)) return;
        owner[key] = { ...(owner[key] || {}), [k]: v };
        const valEl = det.querySelector(`[${valAttrKey}="${cssEsc(k)}"]`);
        if (valEl) {
          if (k === "hueShift") valEl.textContent = `${v > 0 ? `+${Math.round(v)}` : Math.round(v)}°`;
          else if (k === "temperature" || k === "lightShift") valEl.textContent = `${v > 0 ? `+${v.toFixed(2)}` : v.toFixed(2)}`;
          else valEl.textContent = `${v.toFixed(2)}×`;
        }
        pruneDeriveObj(owner, key);
        onAfterChange();
      });
    });

    det.querySelector(`input[type='checkbox'][${attrKey}="invert"]`)?.addEventListener("change", e => {
      this.store.pushHistory();
      owner[key] = { ...(owner[key] || {}), invert: e.target.checked };
      pruneDeriveObj(owner, key);
      onAfterChange();
    });

    det.querySelector(`input[type='checkbox'][${attrKey}="monotonic"]`)?.addEventListener("change", e => {
      this.store.pushHistory();
      owner[key] = { ...(owner[key] || {}), monotonic: e.target.checked };
      pruneDeriveObj(owner, key);
      onAfterChange();
    });

    det.querySelector(`[data-act="${cssEsc(resetAct)}"]`)?.addEventListener("click", () => {
      this.store.pushHistory();
      delete owner[key];
      const presetSel = det.querySelector(`select[${attrKey}="preset"]`);
      if (presetSel) presetSel.value = "";
      const setRange = (k, val, label) => {
        const inp = det.querySelector(`input[${attrKey}="${cssEsc(k)}"]`);
        if (inp) inp.value = String(val);
        const valEl = det.querySelector(`[${valAttrKey}="${cssEsc(k)}"]`);
        if (valEl) valEl.textContent = label;
      };
      setRange("hueShift", 0, "0°");
      setRange("saturation", 1, "1.00×");
      setRange("temperature", 0, "0.00");
      setRange("contrast", 1, "1.00×");
      setRange("lightShift", 0, "0.00");
      const invChk = det.querySelector(`input[${attrKey}="invert"]`);
      if (invChk) invChk.checked = false;
      const monoChk = det.querySelector(`input[${attrKey}="monotonic"]`);
      if (monoChk) monoChk.checked = true;
      onAfterChange();
    });
  }

  // @section bind_layer_adv_events | 绑定图层节点高级对称融合与时间控件交互事件
  _bindLayerAdvEvents(el, node) {
    const det = el.querySelector(".gn-adv");
    if (!det) return;
    det.addEventListener("pointerdown", e => e.stopPropagation());
    det.addEventListener("toggle", () => {
      if (det.open) this._openDetailsIds.add(node.id);
      else this._openDetailsIds.delete(node.id);
      this._measureNodeMetrics(node.id, el);
      this._updateIncidentWires([node.id]);
      this.renderWires();
    });

    const badge = det.querySelector("[data-adv-count]");
    const syncBadge = () => {
      const c = countLayerAdvActive(node.data);
      if (badge) {
        badge.textContent = c ? `${c} 项` : "默认";
        badge.classList.toggle("on", c > 0);
      }
    };

    det.querySelectorAll("input[type='checkbox'][data-adv]").forEach(chk => {
      chk.addEventListener("change", e => {
        this.store.pushHistory();
        const k = e.target.dataset.adv;
        if (k === "mirrorX" || k === "mirrorY") {
          node.data.transform = { ...(node.data.transform || {}), [k]: e.target.checked };
        } else if (k === "seamlessLoop") {
          node.data.seamlessLoop = e.target.checked;
        }
        pruneLayerAdv(node.data);
        syncBadge();
        this.store.emit("param", node.id);
      });
    });

    det.querySelector("select[data-adv='blend']")?.addEventListener("change", e => {
      this.store.pushHistory();
      node.data.blend = e.target.value;
      pruneLayerAdv(node.data);
      syncBadge();
      this.store.emit("param", node.id);
    });

    det.querySelectorAll("input[type='range'][data-adv]").forEach(inp => {
      inp.addEventListener("pointerdown", e => { e.stopPropagation(); this.store.pushHistory(); });
      inp.addEventListener("input", e => {
        const k = e.target.dataset.adv;
        const v = parseFloat(e.target.value);
        if (!Number.isFinite(v)) return;
        const valEl = det.querySelector(`[data-adv-val="${cssEsc(k)}"]`);
        if (k === "radialSymmetry") {
          const rad = clamp(Math.round(v), 1, 16);
          node.data.transform = { ...(node.data.transform || {}), radialSymmetry: rad };
          if (valEl) valEl.textContent = rad > 1 ? `${rad} 折` : "关闭";
        } else if (k === "opacity") {
          node.data.opacity = clamp(v, 0, 1);
          if (valEl) valEl.textContent = `${Math.round(node.data.opacity * 100)}%`;
        } else if (k === "timeOffset") {
          const off = clamp(v, -240, 240);
          node.data.timeOffset = off;
          if (valEl) valEl.textContent = `${formatTimeOffset(off)} 帧`;
        } else if (k === "timeScale") {
          node.data.timeScale = clamp(v, 0.1, 8);
          if (valEl) valEl.textContent = `${node.data.timeScale.toFixed(2)}×`;
        }
        pruneLayerAdv(node.data);
        syncBadge();
        this.store.emit("param", node.id);
      });
    });

    this._bindDeriveControls(det, node.data, "paletteTransform", "data-lpt", "data-lpt-val", "reset-layer-pt", () => {
      pruneLayerAdv(node.data);
      syncBadge();
      this.store.emit("param", node.id);
    });
  }

  // @section bind_palette_derive_events | 绑定色板节点程序化派生控件并同步下游元素色条
  _bindPaletteDeriveEvents(el, node, baseColors) {
    const det = el.querySelector(".gn-adv");
    if (!det) return;
    det.addEventListener("pointerdown", e => e.stopPropagation());
    det.addEventListener("toggle", () => {
      if (det.open) this._openDetailsIds.add(node.id);
      else this._openDetailsIds.delete(node.id);
      this._measureNodeMetrics(node.id, el);
      this._updateIncidentWires([node.id]);
      this.renderWires();
    });

    const badge = det.querySelector("[data-drv-count]");
    const rampEl = el.querySelector(".ramp-strip");
    const syncRampAndBadge = () => {
      const c = countPaletteDeriveActive(node.data?.derive);
      if (badge) {
        badge.textContent = c ? `${c} 项` : "默认";
        badge.classList.toggle("on", c > 0);
      }
      if (baseColors.length) {
        const shown = node.data?.derive ? derivePaletteColors(baseColors, node.data.derive) : baseColors;
        const swatchesHtml = shown.map(col => `<span style="background:${safeHex(col)}"></span>`).join("");
        if (rampEl) rampEl.innerHTML = swatchesHtml;
        if (!node.bypass) {
          const outWires = this._getNodeOutgoing(node.id);
          for (let i = 0; i < outWires.length; i++) {
            const w = outWires[i];
            if (w.port !== "palette") continue;
            const targetNode = this.store.getNode(w.to);
            if (targetNode?.type === "element") {
              const elemRamp = this.nodeEls.get(targetNode.id)?.querySelector(".ramp-strip");
              if (elemRamp) elemRamp.innerHTML = swatchesHtml;
            }
          }
        }
      }
    };

    this._bindDeriveControls(det, node.data, "derive", "data-drv", "data-drv-val", "reset-derive", () => {
      prunePaletteDerive(node);
      syncRampAndBadge();
      this.store.emit("param", node.id);
    });
  }

  _updateSelectionClasses() {
    if (!this.store) return;
    const sel = this.store.selectedNodeIds;
    for (const [id, el] of this.nodeEls) {
      el.classList.toggle("selected", sel.has(id));
    }
  }

  // @section port_world_pos | 基于缓存实测偏移、未变换 DOM 布局或确定性估算计算端口世界坐标
  _portWorldPos(nodeId, portType, dir) {
    const node = this.store?.getNode(nodeId);
    const rawX = node?.x;
    const rawY = node?.y;
    const nx = (rawX !== undefined && rawX !== null && rawX !== "" && Number.isFinite(Number(rawX))) ? Number(rawX) : null;
    const ny = (rawY !== undefined && rawY !== null && rawY !== "" && Number.isFinite(Number(rawY))) ? Number(rawY) : null;

    // Fast path: O(1) cached measured port offset with zero DOM layout reads
    const cached = this._nodeMetrics?.get(nodeId);
    if (cached && nx !== null && ny !== null) {
      const portOff = cached.ports?.get(`${dir}:${portType}`);
      if (portOff) {
        return { x: nx + portOff.dx, y: ny + portOff.dy };
      }
    }

    const el = this.nodeEls?.get(nodeId);
    if (el) {
      const dot = el.querySelector(`.port-dot[data-port="${cssEsc(portType)}"][data-dir="${cssEsc(dir)}"]`);
      if (dot) {
        // Walk untransformed layout offsets from dot up to its .gnode container.
        // Immune to cam.scale / CSS transform / hover scale / compositor desync.
        let ox = 0;
        let oy = 0;
        let cur = dot;
        let reachedNode = false;
        while (cur && cur !== el) {
          ox += cur.offsetLeft || 0;
          oy += cur.offsetTop || 0;
          const parent = cur.offsetParent;
          if (!parent) break;
          ox += (parent.clientLeft || 0) - (parent.scrollLeft || 0);
          oy += (parent.clientTop || 0) - (parent.scrollTop || 0);
          if (parent === el) {
            reachedNode = true;
            break;
          }
          cur = parent;
        }

        if (reachedNode) {
          const dx = ox + (dot.offsetWidth || 12) * 0.5;
          const dy = oy;
          if (this._nodeMetrics) {
            let entry = this._nodeMetrics.get(nodeId);
            if (!entry) {
              const est = estimateNodeSize(node);
              entry = { w: el.offsetWidth || est.w, h: el.offsetHeight || est.h, measured: false, ports: new Map(), rev: 1 };
              this._nodeMetrics.set(nodeId, entry);
            }
            entry.ports.set(`${dir}:${portType}`, { dx, dy });
          }
          const baseX = nx !== null ? nx : (Number.isFinite(el._tx) ? el._tx : (el.offsetLeft || 0));
          const baseY = ny !== null ? ny : (Number.isFinite(el._ty) ? el._ty : (el.offsetTop || 0));
          return { x: baseX + dx, y: baseY + dy };
        }

        const wr = this.world.getBoundingClientRect();
        const dr = dot.getBoundingClientRect();
        const scale = this.cam.scale || 1;
        return {
          x: (dr.left + dr.width * 0.5 - wr.left) / scale,
          y: (dr.top + dr.height * 0.5 - wr.top) / scale
        };
      }
      // If real mounted DOM has port-dots and none matched, port genuinely does not exist
      if (el.querySelectorAll?.(".port-dot")?.length > 0) return null;
    }

    // Off-screen / virtualized / LOD node fallback: deterministic world anchor
    if (!node) return null;
    const sz = this.getNodeSize(node);
    const estOff = estimatePortOffset(node, portType, dir, sz.w, sz.h);
    if (!estOff) return null;
    return {
      x: numVal(node.x, 0) + estOff.dx,
      y: numVal(node.y, 0) + estOff.dy
    };
  }

  // @section bezier_wire_path | 生成前向与回环均平滑无尖刺的三次贝塞尔连线路径
  _bezier(p0, p1) {
    const spanX = p1.x - p0.x;
    const dx = clamp(Math.abs(spanX) * 0.48, 52, 240);
    if (spanX < -16 && Math.abs(p1.y - p0.y) < 36) {
      const lift = (p1.y >= p0.y ? -1 : 1) * 44;
      return `M ${p0.x} ${p0.y} C ${p0.x + dx} ${p0.y + lift}, ${p1.x - dx} ${p1.y + lift}, ${p1.x} ${p1.y}`;
    }
    return `M ${p0.x} ${p0.y} C ${p0.x + dx} ${p0.y}, ${p1.x - dx} ${p1.y}, ${p1.x} ${p1.y}`;
  }

  // @section sync_wires_svg_bounds | 动态贴合全部连线与草稿线包围盒并保持 1 比 1 像素坐标
  _syncWiresSvgBounds(points = []) {
    if (!this.wiresSvg) return;
    const allPts = this._draftEndpoints ? [...points, ...this._draftEndpoints] : points;
    const applyBox = (x0, y0, w, h) => {
      this.wiresSvg.style.left = `${x0}px`;
      this.wiresSvg.style.top = `${y0}px`;
      this.wiresSvg.style.width = `${w}px`;
      this.wiresSvg.style.height = `${h}px`;
      this.wiresSvg.setAttribute("width", String(w));
      this.wiresSvg.setAttribute("height", String(h));
      this.wiresSvg.removeAttribute("viewBox");
      const tf = (x0 === 0 && y0 === 0) ? "" : `translate(${-x0}, ${-y0})`;
      if (this.wiresGroup) {
        if (tf) this.wiresGroup.setAttribute("transform", tf);
        else this.wiresGroup.removeAttribute("transform");
      }
      if (this.wireDraft) {
        if (tf) this.wireDraft.setAttribute("transform", tf);
        else this.wireDraft.removeAttribute("transform");
      }
    };
    if (!allPts.length) {
      applyBox(0, 0, 1, 1);
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < allPts.length; i++) {
      const p = allPts[i];
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    if (!Number.isFinite(minX)) {
      applyBox(0, 0, 1, 1);
      return;
    }
    const pad = 260;
    const x0 = Math.floor(minX - pad);
    const y0 = Math.floor(minY - pad);
    const w = Math.max(1, Math.ceil(maxX + pad) - x0);
    const h = Math.max(1, Math.ceil(maxY + pad) - y0);
    applyBox(x0, y0, w, h);
  }

  // @section update_single_wire_geom | 增量更新单条连线的贝塞尔控制点、样式桶与空间网格索引
  _updateSingleWireGeom(w) {
    if (!w || !this.store) return null;
    const fn = this.store.getNode(w.from);
    const tn = this.store.getNode(w.to);
    const p0 = this._portWorldPos(w.from, w.port, "out");
    const p1 = this._portWorldPos(w.to, w.port, "in");
    if (!p0 || !p1) {
      this._wireGeom.delete(w.id);
      this._wireGrid.remove(w.id);
      return null;
    }
    const isBypassed = Boolean(fn?.bypass || tn?.bypass);
    const isBad = !isAllowedNodeType(fn?.type) || !isAllowedNodeType(tn?.type);
    const stroke = isBad ? "#e55b5b" : (PORT_COLORS[w.port] || "#8b92a1");
    const dashKind = isBad ? 3 : (isBypassed ? 2 : (w.port === "element" ? 1 : 0));
    const alpha = isBypassed ? 0.22 : 0.86;
    const fx = numVal(fn?.x, 0);
    const fy = numVal(fn?.y, 0);
    const tx = numVal(tn?.x, 0);
    const ty = numVal(tn?.y, 0);
    const fRev = this._nodeMetrics.get(w.from)?.rev || 0;
    const tRev = this._nodeMetrics.get(w.to)?.rev || 0;

    let entry = this._wireGeom.get(w.id);
    if (!entry) {
      entry = {
        wire: w, from: w.from, to: w.to, stroke, dashKind, alpha, isBypassed, isBad, styleKey: "",
        fx, fy, tx, ty, fRev, tRev, fType: fn?.type, tType: tn?.type, port: w.port, stamp: 0
      };
      this._wireGeom.set(w.id, entry);
    } else {
      entry.wire = w;
      entry.from = w.from;
      entry.to = w.to;
      entry.stroke = stroke;
      entry.dashKind = dashKind;
      entry.alpha = alpha;
      entry.isBypassed = isBypassed;
      entry.isBad = isBad;
      entry.fx = fx;
      entry.fy = fy;
      entry.tx = tx;
      entry.ty = ty;
      entry.fRev = fRev;
      entry.tRev = tRev;
      entry.fType = fn?.type;
      entry.tType = tn?.type;
      entry.port = w.port;
    }
    entry.styleKey = `${stroke}|${dashKind}|${alpha}`;
    computeWireGeometry(p0.x, p0.y, p1.x, p1.y, entry);
    this._wireGrid.insert(w.id, entry.minX, entry.minY, entry.maxX, entry.maxY);
    return entry;
  }

  // @section rebuild_wire_index | 增量同步连线贝塞尔几何缓存与空间网格并跳过未变化连线
  _rebuildWireIndex() {
    if (!this.store) {
      this._wireGeom.clear();
      this._wireGrid.clear();
      this._wireIndexGraphVer = -1;
      return;
    }
    const wires = this.store.wires;
    const metrics = this._nodeMetrics;
    const stamp = ++this._wireGeomStamp;
    let validCount = 0;
    for (let i = 0; i < wires.length; i++) {
      const w = wires[i];
      if (!w) continue;
      let g = this._wireGeom.get(w.id);
      if (g) {
        const fn = this.store.getNode(w.from);
        const tn = this.store.getNode(w.to);
        if (
          fn && tn
          && g.wire === w
          && g.from === w.from
          && g.to === w.to
          && g.port === w.port
          && g.fx === numVal(fn.x, 0)
          && g.fy === numVal(fn.y, 0)
          && g.tx === numVal(tn.x, 0)
          && g.ty === numVal(tn.y, 0)
          && g.isBypassed === Boolean(fn.bypass || tn.bypass)
          && g.fType === fn.type
          && g.tType === tn.type
          && g.fRev === (metrics.get(w.from)?.rev || 0)
          && g.tRev === (metrics.get(w.to)?.rev || 0)
        ) {
          if (g.stamp !== stamp) {
            g.stamp = stamp;
            validCount++;
          }
          continue;
        }
      }
      g = this._updateSingleWireGeom(w);
      if (g && g.stamp !== stamp) {
        g.stamp = stamp;
        validCount++;
      }
    }
    if (validCount !== this._wireGeom.size) {
      for (const [id, g] of [...this._wireGeom.entries()]) {
        if (g.stamp !== stamp) {
          this._wireGeom.delete(id);
          this._wireGrid.remove(id);
        }
      }
    }
    this._wireIndexGraphVer = this.store.graphVersion || 0;
  }

  // @section update_incident_wires | 仅更新受变动节点影响的关联连线几何与空间网格
  _updateIncidentWires(nodeIds) {
    if (!this.store || !nodeIds?.length) return;
    const seen = new Set();
    for (let i = 0; i < nodeIds.length; i++) {
      const id = nodeIds[i];
      const inW = this._getNodeIncoming(id);
      for (let j = 0; j < inW.length; j++) {
        const w = inW[j];
        if (!seen.has(w.id)) {
          seen.add(w.id);
          this._updateSingleWireGeom(w);
        }
      }
      const outW = this._getNodeOutgoing(id);
      for (let j = 0; j < outW.length; j++) {
        const w = outW[j];
        if (!seen.has(w.id)) {
          seen.add(w.id);
          this._updateSingleWireGeom(w);
        }
      }
    }
  }

  // @section ensure_grid_pattern | 按当前缩放步长缓存单个点阵瓦片纹理实现 O(1) 背景绘制
  _ensureGridPattern(ctx) {
    const dpr = this._dpr || 1;
    const stepCss = 24 * (this.cam.scale || 1);
    if (stepCss < 5) return null;
    const tilePx = Math.max(5, Math.round(stepCss * dpr));
    const key = `${tilePx}|${dpr}`;
    if (key === this._gridTileKey && this._gridPattern) {
      return { pattern: this._gridPattern, tilePx };
    }
    if (!this._gridTileCanvas && typeof document.createElement === "function") {
      this._gridTileCanvas = document.createElement("canvas");
    }
    const tile = this._gridTileCanvas;
    if (!tile) return null;
    tile.width = tilePx;
    tile.height = tilePx;
    const tctx = tile.getContext?.("2d");
    if (!tctx) return null;
    tctx.clearRect(0, 0, tilePx, tilePx);
    const dotSize = Math.max(1, Math.round(dpr));
    tctx.fillStyle = "rgba(255, 255, 255, 0.10)";
    const cx = Math.floor(tilePx * 0.5);
    tctx.fillRect(cx, cx, dotSize, dotSize);
    this._gridPattern = ctx.createPattern?.(tile, "repeat") || null;
    this._gridTileKey = key;
    return this._gridPattern ? { pattern: this._gridPattern, tilePx } : null;
  }

  // @section render_canvas2d | 单次 GPU 2D 画布绘制：点阵背景 + 视口裁剪合批连线 + LOD 代理节点
  _renderCanvas2d() {
    if (!this._useCanvas2d || !this.bgCtx) return;
    const ctx = this.bgCtx;
    const dpr = this._dpr || 1;
    const vpW = this._vpW;
    const vpH = this._vpH;
    const pw = this.bgCanvas.width;
    const ph = this.bgCanvas.height;
    const scale = this.cam.scale || 1;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, pw, ph);

    // 1. O(1) GPU-tiled dot grid background
    const grid = this._ensureGridPattern(ctx);
    if (grid) {
      const { pattern, tilePx } = grid;
      const ox = (((this.cam.x * dpr) % tilePx) + tilePx) % tilePx;
      const oy = (((this.cam.y * dpr) % tilePx) + tilePx) % tilePx;
      ctx.save();
      ctx.translate(ox, oy);
      ctx.fillStyle = pattern;
      ctx.fillRect(-ox, -oy, pw + tilePx, ph + tilePx);
      ctx.restore();
    }

    if (!this.store) {
      this._lastVisibleWireCount = 0;
      return;
    }

    // 2. World-space frustum-culled batched wires
    const padW = 48 / scale;
    const vx0 = (-this.cam.x) / scale - padW;
    const vy0 = (-this.cam.y) / scale - padW;
    const vx1 = (vpW - this.cam.x) / scale + padW;
    const vy1 = (vpH - this.cam.y) / scale + padW;

    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * this.cam.x, dpr * this.cam.y);
    ctx.lineCap = "round";

    const visWireIds = this._wireGrid.queryRect(vx0, vy0, vx1, vy1, this._visWireIds);
    this._lastVisibleWireCount = visWireIds.length;

    if (visWireIds.length > 0) {
      const buckets = new Map();
      let hoveredGeom = null;
      for (let i = 0; i < visWireIds.length; i++) {
        const id = visWireIds[i];
        const g = this._wireGeom.get(id);
        if (!g) continue;
        if (id === this._hoveredWireId) {
          hoveredGeom = g;
          continue;
        }
        let arr = buckets.get(g.styleKey);
        if (!arr) {
          arr = [];
          buckets.set(g.styleKey, arr);
        }
        arr.push(g);
      }

      const dashes = [[], [6, 4], [3, 4], [4, 3]];
      ctx.lineWidth = Math.max(2.2, 1.35 / scale);
      for (const list of buckets.values()) {
        const first = list[0];
        ctx.strokeStyle = first.stroke;
        ctx.globalAlpha = first.alpha;
        ctx.setLineDash(dashes[first.dashKind]);
        ctx.beginPath();
        for (let i = 0; i < list.length; i++) {
          const g = list[i];
          ctx.moveTo(g.x0, g.y0);
          ctx.bezierCurveTo(g.cx1, g.cy1, g.cx2, g.cy2, g.x1, g.y1);
        }
        ctx.stroke();
      }

      if (hoveredGeom) {
        ctx.strokeStyle = hoveredGeom.stroke;
        ctx.globalAlpha = 1;
        ctx.lineWidth = Math.max(4.2, 3 / scale);
        ctx.setLineDash(dashes[hoveredGeom.dashKind]);
        ctx.beginPath();
        ctx.moveTo(hoveredGeom.x0, hoveredGeom.y0);
        ctx.bezierCurveTo(
          hoveredGeom.cx1, hoveredGeom.cy1,
          hoveredGeom.cx2, hoveredGeom.cy2,
          hoveredGeom.x1, hoveredGeom.y1
        );
        ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    }

    // 3. Active wire-connect draft curve
    if (this._draftWire) {
      const { p0, p1, color } = this._draftWire;
      const g = computeWireGeometry(p0.x, p0.y, p1.x, p1.y);
      const dashLen = 5 / Math.min(1, scale);
      ctx.strokeStyle = color;
      ctx.globalAlpha = 0.94;
      ctx.lineWidth = Math.max(2.4, 1.6 / scale);
      ctx.setLineDash([dashLen, dashLen]);
      ctx.beginPath();
      ctx.moveTo(g.x0, g.y0);
      ctx.bezierCurveTo(g.cx1, g.cy1, g.cx2, g.cy2, g.x1, g.y1);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    }

    // 4. Semantic-zoom / overflow LOD proxy node cards
    if (this._lodVisibleNodes.length > 0) {
      this._drawLodNodes(ctx, scale);
    }
  }

  // @section draw_lod_nodes | 在 Canvas2D 中高速绘制语义缩放与超预算节点的轻量代理卡片
  _drawLodNodes(ctx, scale) {
    const lod = this._lodVisibleNodes;
    const sel = this.store.selectedNodeIds;
    const showDetail = scale >= 0.28;
    const reg = showDetail ? this.cb.getRegistry() : null;

    if (!showDetail) {
      // Ultra-fast overview pass: renders thousands of nodes in <0.5ms
      for (let i = 0; i < lod.length; i++) {
        const n = lod[i];
        const sz = this.getNodeSize(n);
        const nx = numVal(n.x, 0);
        const ny = numVal(n.y, 0);
        const isSel = sel.has(n.id);
        const accent = NODE_ACCENT_COLORS[n.type] || "#8b92a1";
        ctx.globalAlpha = n.bypass ? 0.35 : 0.92;
        ctx.fillStyle = isSel ? "rgba(44, 62, 96, 0.95)" : "rgba(25, 28, 36, 0.94)";
        ctx.fillRect(nx, ny, sz.w, sz.h);
        ctx.fillStyle = isSel ? "#5e9eff" : accent;
        ctx.fillRect(nx, ny, sz.w, Math.min(26, sz.h * 0.28));
      }
      ctx.globalAlpha = 1;
      return;
    }

    ctx.font = "600 12px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.textBaseline = "middle";
    for (let i = 0; i < lod.length; i++) {
      const n = lod[i];
      const sz = this.getNodeSize(n);
      const nx = numVal(n.x, 0);
      const ny = numVal(n.y, 0);
      const isSel = sel.has(n.id);
      const isHov = n.id === this._hoveredLodNodeId;
      const isBad = !isAllowedNodeType(n.type);
      const accent = NODE_ACCENT_COLORS[n.type] || "#8b92a1";

      ctx.globalAlpha = n.bypass ? 0.44 : 1;
      ctx.beginPath();
      traceRoundedRect(ctx, nx, ny, sz.w, sz.h, 12);
      ctx.fillStyle = "rgba(23, 25, 31, 0.94)";
      ctx.fill();
      ctx.lineWidth = isSel ? 2.2 : (isHov ? 1.8 : 1.2);
      ctx.strokeStyle = isBad
        ? "rgba(229, 91, 91, 0.85)"
        : (isSel ? "rgba(94, 158, 255, 0.85)" : (isHov ? "rgba(255, 255, 255, 0.28)" : "rgba(255, 255, 255, 0.11)"));
      ctx.stroke();

      // Header band & accent strip
      ctx.fillStyle = "rgba(255, 255, 255, 0.035)";
      ctx.fillRect(nx + 1, ny + 1, sz.w - 2, 32);
      ctx.fillStyle = accent;
      ctx.fillRect(nx + 1, ny + 1, 3, 32);

      // Node title label
      const label = n.data?.name
        || reg?.get?.(n.type, n.data?.assetId)?.name
        || n.data?.assetId
        || n.type
        || "节点";
      ctx.fillStyle = "#eceef2";
      ctx.fillText(String(label).slice(0, 18), nx + 12, ny + 18, sz.w - 22);
    }
    ctx.globalAlpha = 1;
  }

  _startWireDrag(fromNode, portType, startEvt) {
    this._syncViewportMetrics();
    const p0 = this._portWorldPos(fromNode.id, portType, "out");
    if (!p0) return;
    const color = PORT_COLORS[portType] || "#8b92a1";

    if (!this._useCanvas2d && this.wireDraft) {
      this.wireDraft.classList.remove("hidden");
      this.wireDraft.setAttribute("stroke", color);
    }

    let wireDragRaf = 0;
    let latestEvt = startEvt;
    const flushDraft = () => {
      wireDragRaf = 0;
      if (!latestEvt) return;
      const p1 = this.screenToWorld(latestEvt.clientX, latestEvt.clientY);
      this._draftEndpoints = [p0, p1];
      if (this._useCanvas2d) {
        this._draftWire = { p0, p1, portType, color };
        this._renderCanvas2d();
      } else {
        this._syncWiresSvgBounds(this._wireBoundsPoints);
        this.wireDraft?.setAttribute("d", this._bezier(p0, p1));
      }
    };

    const onMove = ev => {
      latestEvt = ev;
      if (!wireDragRaf) wireDragRaf = requestAnimationFrame(flushDraft);
    };

    this._registerWindowDrag(onMove, ev => {
      if (wireDragRaf) {
        cancelAnimationFrame(wireDragRaf);
        wireDragRaf = 0;
      }
      this._draftEndpoints = null;
      this._draftWire = null;
      if (this._useCanvas2d) {
        this._renderCanvas2d();
      } else {
        this.wireDraft?.classList.add("hidden");
        this._syncWiresSvgBounds(this._wireBoundsPoints);
      }
      if (!this.store || !ev || ev.type !== "pointerup") return;
      const hits = typeof document.elementsFromPoint === "function"
        ? document.elementsFromPoint(ev.clientX, ev.clientY)
        : [];
      const tp = hits.find(h => h.classList?.contains("port-dot") && h.dataset.dir === "in" && h.dataset.port === portType);
      let targetNodeId = tp?.closest?.(".gnode")?.dataset?.nodeId || null;
      if (!targetNodeId) {
        const anyN = hits.find(h => h.classList?.contains("gnode"));
        if (anyN && anyN.querySelector(`.port-dot[data-port="${cssEsc(portType)}"][data-dir="in"]`)) {
          targetNodeId = anyN.dataset.nodeId;
        }
      }
      if (!targetNodeId && this._useCanvas2d && this._lodVisibleNodes.length) {
        const wpos = this.screenToWorld(ev.clientX, ev.clientY);
        const lodHit = this._hitTestLodNode(wpos.x, wpos.y);
        if (lodHit && isAllowedNodeType(lodHit.type) && estimatePortOffset(lodHit, portType, "in") !== null) {
          targetNodeId = lodHit.id;
        }
      }
      if (targetNodeId && this.store.connect(fromNode.id, portType, targetNodeId)) {
        this.cb.onToast("已连接节点");
      }
    });
    flushDraft();
  }

  // @section update_svg_wire_paths | 增量更新 SVG 回退模式下指定连线集合的贝塞尔路径
  _updateSvgWirePaths(wires) {
    if (!this.wiresGroup || !this.store) return;
    for (let i = 0; i < wires.length; i++) {
      const w = wires[i];
      const g = this._wireGeom.get(w.id);
      const path = this._wirePathPool.get(w.id);
      if (!g || !path) continue;
      const dStr = this._bezier({ x: g.x0, y: g.y0 }, { x: g.x1, y: g.y1 });
      if (path._d !== dStr) {
        path.setAttribute("d", dStr);
        path._d = dStr;
      }
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const g of this._wireGeom.values()) {
      if (g.x0 < minX) minX = g.x0;
      if (g.x1 < minX) minX = g.x1;
      if (g.y0 < minY) minY = g.y0;
      if (g.y1 < minY) minY = g.y1;
      if (g.x0 > maxX) maxX = g.x0;
      if (g.x1 > maxX) maxX = g.x1;
      if (g.y0 > maxY) maxY = g.y0;
      if (g.y1 > maxY) maxY = g.y1;
    }
    const pts = Number.isFinite(minX) ? [{ x: minX, y: minY }, { x: maxX, y: maxY }] : [];
    this._wireBoundsPoints = pts;
    this._syncWiresSvgBounds(pts);
  }

  // @section render_wires | 重绘全部节点连线（Canvas2D 主路径与 pooled SVG 回退路径）
  renderWires() {
    if (!this.store) {
      if (this.wiresGroup) this.wiresGroup.innerHTML = "";
      this._wirePathPool.clear();
      this._wireBoundsPoints = [];
      this._syncWiresSvgBounds([]);
      if (this._useCanvas2d) this._renderCanvas2d();
      return;
    }

    if (this._useCanvas2d) {
      const ver = this.store.graphVersion || 0;
      if (this._wireIndexGraphVer !== ver || this._wireGeom.size > this.store.wires.length) {
        this._rebuildWireIndex();
      }
      this._renderCanvas2d();
      return;
    }

    // Pooled SVG fallback (reuses <path> elements instead of tearing down innerHTML)
    const liveIds = new Set();
    const pts = [];
    const wires = this.store.wires;
    for (let i = 0; i < wires.length; i++) {
      const w = wires[i];
      const g = this._updateSingleWireGeom(w);
      if (!g) continue;
      liveIds.add(w.id);
      pts.push({ x: g.x0, y: g.y0 }, { x: g.x1, y: g.y1 });

      let path = this._wirePathPool.get(w.id);
      if (!path) {
        path = document.createElementNS(SVG_NS, "path");
        if (path.dataset) path.dataset.wireId = w.id;
        path.setAttribute("opacity", "0.86");
        this._wirePathPool.set(w.id, path);
        this.wiresGroup.appendChild(path);
      }
      const dStr = this._bezier({ x: g.x0, y: g.y0 }, { x: g.x1, y: g.y1 });
      const cls = `wire-path ${w.port === "element" ? "wire-elem" : ""} ${g.isBypassed ? "bypassed" : ""} ${g.isBad ? "wire-err" : ""}`;
      if (path._d !== dStr) { path.setAttribute("d", dStr); path._d = dStr; }
      if (path._cls !== cls) { path.setAttribute("class", cls); path._cls = cls; }
      if (path._stroke !== g.stroke) { path.setAttribute("stroke", g.stroke); path._stroke = g.stroke; }
    }
    for (const [id, path] of this._wirePathPool) {
      if (!liveIds.has(id)) {
        if (typeof path.remove === "function") path.remove();
        else if (path.parentElement && Array.isArray(path.parentElement.children)) {
          const idx = path.parentElement.children.indexOf(path);
          if (idx >= 0) path.parentElement.children.splice(idx, 1);
          path.parentElement = null;
        }
        this._wirePathPool.delete(id);
      }
    }
    this._wireBoundsPoints = pts;
    this._syncWiresSvgBounds(pts);
  }

  _isNodeVisible(node) {
    const vw = this._vpW || this.viewport?.clientWidth || 1200;
    const vh = this._vpH || this.viewport?.clientHeight || 800;
    const sz = this.getNodeSize(node);
    const sx = numVal(node.x, 0) * this.cam.scale + this.cam.x;
    const sy = numVal(node.y, 0) * this.cam.scale + this.cam.y;
    const sw = sz.w * this.cam.scale;
    const sh = sz.h * this.cam.scale;
    return sx + sw >= -40 && sx <= vw + 40 && sy + sh >= -40 && sy <= vh + 40;
  }

  paintMiniNodes(force = false) {
    if (!this.store || this.miniCanvases.size === 0) return;
    for (const [nodeId, refs] of this.miniCanvases) {
      if (!refs.vfxCtx) continue;
      const rt = this.cb.getRuntime(nodeId);
      const node = this.store.getNode(nodeId);
      if (!rt?.render || !rt.render.frameCount || !node) continue;
      if (!force && !this._isNodeVisible(node)) continue;
      const { width: W, height: H, frameCount: N } = rt.render;
      const f = clamp(rt.frame, 0, N - 1);
      const effF = rt.render.frames?.[f]
        ? f
        : (rt.render.isPartial ? clamp(rt.render.previewFrame ?? 0, 0, N - 1) : f);
      const frame = rt.render.frames?.[effF];
      if (!frame) continue;
      if (!force && refs.lastFrame === effF && refs.lastVer === rt.version) continue;
      if (refs.vfxCanvas.width !== W || refs.vfxCanvas.height !== H) {
        refs.vfxCanvas.width = W;
        refs.vfxCanvas.height = H;
      }
      const cacheKey = `m|${effF}`;
      let imgData = rt.frameCache?.get(cacheKey);
      if (!imgData) {
        const out = new Uint8ClampedArray(W * H * 4);
        if (frame.back) out.set(frame.back);
        if (frame.front) alphaBlend(out, frame.front, 1);
        imgData = new ImageData(out, W, H);
        if (rt.frameCache) rt.frameCache.set(cacheKey, imgData);
      }
      refs.vfxCtx.putImageData(imgData, 0, 0);
      refs.lastFrame = effF;
      refs.lastVer = rt.version;
    }
  }
}
