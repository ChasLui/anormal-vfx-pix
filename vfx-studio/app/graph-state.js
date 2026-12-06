/**
 * Per-file Node-Graph Store operating directly on `vfx-file/1` objects.
 * - Independent 50-step Undo/Redo stack per open file tab
 * - Pure Pixel VFX node spawning
 * - No Stage node: `compileFile()` gathers all active curve & body layers for the right-side Game Preview Panel
 */
import { swordsmanDefaultCurve } from "../sdk/character/swordsman.js";
import { PIXEL_NODE_TYPES, LAYER_NODE_TYPES } from "../sdk/core/categories.js";
import { compileVfxFile, makeDefaultMotion } from "../sdk/core/vfx-file.js";
import { PROJECTILE_DEFAULTS } from "../sdk/core/projectile.js";
import { BEAM_DEFAULTS } from "../sdk/core/beam.js";
import { EMITTER_DEFAULTS } from "../sdk/core/emitter.js";

const MAX_HISTORY = 50;
let seq = 1;
const uid = p => `${p}_${Date.now().toString(36)}_${(seq++).toString(36)}`;

// @section make_curve_layer_data | 生成默认运动曲线条带图层数据结构
export function makeCurveLayerData(name = "主运动曲线", W = 128, H = 128, offset = [0, 0]) {
  const base = swordsmanDefaultCurve(W, H).map(p => [
    Number((p[0] + offset[0]).toFixed(1)),
    Number((p[1] + offset[1]).toFixed(1))
  ]);
  const inner = [
    [base[0][0] + 5, base[0][1] + 4],
    [base[1][0] - 10, base[1][1] + 10],
    [base[2][0] - 12, base[2][1] + 4],
    [base[3][0] - 6, base[3][1] - 4]
  ];
  return {
    name,
    seed: 101 + seq * 29,
    frameStart: 5,
    frameEnd: 15,
    peakFrame: 10,
    zSplit: { enabled: false, at: 0.42, backFirst: true },
    geometry: {
      mode: "center",
      center: base,
      inner,
      width: { start: 0.08, peak: 14, end: 0.12, peakAt: 0.56 },
      bias: 0.25,
      flip: true
    }
  };
}

function trimAssetId(v) {
  return (typeof v === "string" ? v.trim() : "") || null;
}

// @section resolve_element_palette | 解析元素节点上游绑定的独立色板标识与派生参数
function resolveElementPalette(graph, byId, elemNodeId) {
  const pw = graph.wires.find(x => x.to === elemNodeId && x.port === "palette");
  const pn = pw ? byId.get(pw.from) : null;
  if (!pn || pn.bypass || pn.type !== "palette") return { id: null, derive: null };
  const derive = (pn.data?.derive && typeof pn.data.derive === "object" && !Array.isArray(pn.data.derive))
    ? pn.data.derive
    : null;
  return { id: trimAssetId(pn.data?.assetId), derive };
}

// @section collect_layer_inputs | 收集单图层节点全部上游纹理色板元素与特性输入
function collectLayerInputs(graph, byId, targetId) {
  const incoming = graph.wires.filter(w => w.to === targetId);
  let hasTexture = false;
  let textureId = "crescent_blade";
  let paletteId = null;
  let paletteDerive = null;
  let elementId = null;
  let elementPaletteId = null;
  let elementPaletteDerive = null;
  const traits = [];
  for (const w of incoming) {
    const src = byId.get(w.from);
    if (!src || src.bypass) continue;
    if (w.port === "texture" && src.type === "texture") {
      hasTexture = true;
      textureId = trimAssetId(src.data?.assetId) || "crescent_blade";
    } else if (w.port === "palette" && src.type === "palette") {
      paletteId = trimAssetId(src.data?.assetId);
      paletteDerive = (src.data?.derive && typeof src.data.derive === "object" && !Array.isArray(src.data.derive))
        ? src.data.derive
        : null;
    } else if (w.port === "element" && src.type === "element") {
      elementId = trimAssetId(src.data?.assetId);
      const ep = resolveElementPalette(graph, byId, src.id);
      elementPaletteId = ep.id;
      elementPaletteDerive = ep.derive;
    } else if (w.port === "trait" && src.type === "trait") {
      const ew = graph.wires.find(x => x.to === src.id && x.port === "element");
      const en = ew ? byId.get(ew.from) : null;
      const validEl = en && !en.bypass && en.type === "element";
      const tp = validEl ? resolveElementPalette(graph, byId, en.id) : { id: null, derive: null };
      traits.push({
        instanceId: src.id,
        traitId: trimAssetId(src.data?.assetId),
        elementId: validEl ? trimAssetId(en.data?.assetId) : null,
        paletteId: tp.id,
        ...(tp.derive ? { paletteDerive: tp.derive } : {}),
        params: { ...(src.data?.params || {}) }
      });
    }
  }
  return { hasTexture, textureId, paletteId, paletteDerive, elementId, elementPaletteId, elementPaletteDerive, traits };
}

// @section pick_standalone_extras | 为单节点预览提取可选对称融合时间与色板派生参数
function pickStandaloneExtras(d, paletteDerive) {
  const extras = {};
  if (d && typeof d === "object") {
    if (d.transform && typeof d.transform === "object" && !Array.isArray(d.transform)) {
      const tf = {};
      if (d.transform.mirrorX === true) tf.mirrorX = true;
      if (d.transform.mirrorY === true) tf.mirrorY = true;
      if (Number.isFinite(d.transform.radialSymmetry) && Math.round(d.transform.radialSymmetry) > 1) {
        tf.radialSymmetry = Math.max(2, Math.min(16, Math.round(d.transform.radialSymmetry)));
      }
      if (Object.keys(tf).length > 0) extras.transform = tf;
    }
    if (typeof d.blend === "string" && d.blend !== "over") extras.blend = d.blend;
    if (Number.isFinite(d.opacity) && d.opacity < 1) extras.opacity = Math.max(0, Math.min(1, d.opacity));
    if (Number.isFinite(d.timeOffset) && d.timeOffset !== 0) extras.timeOffset = d.timeOffset;
    if (Number.isFinite(d.timeScale) && d.timeScale !== 1) extras.timeScale = d.timeScale;
    if (d.seamlessLoop === true) extras.seamlessLoop = true;
  }
  const merged = (paletteDerive && d?.paletteTransform && typeof d.paletteTransform === "object")
    ? { ...paletteDerive, ...d.paletteTransform }
    : (d?.paletteTransform || paletteDerive);
  if (merged && typeof merged === "object" && Object.keys(merged).length > 0) {
    extras.paletteTransform = merged;
  }
  return extras;
}

// @section compile_file | 复用 SDK 权威编译器将节点图编译为渲染工程
/**
 * Compile all active layer nodes in a `pixel` .vfx.json file into a single renderable clip.
 * Delegates directly to `compileVfxFile` so Studio App, Node CLI, Agent API, and MCP never drift.
 */
export function compileFile(fileObj, registry) {
  return compileVfxFile(fileObj, registry);
}

// @section compile_standalone_curve | 编译单个条带曲线节点用于节点卡缩略预览
export function compileStandaloneCurveNode(graph, curveNode) {
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const inp = collectLayerInputs(graph, byId, curveNode.id);
  const d = curveNode.data || {};
  const extras = pickStandaloneExtras(d, inp.paletteDerive);
  if (inp.elementPaletteDerive) extras.elementPaletteDerive = inp.elementPaletteDerive;
  const fps = 24;
  const frameCount = Math.max(20, (d.frameEnd ?? 15) + 3);
  return {
    id: curveNode.id,
    name: d.name || "运动曲线",
    stage: { width: 128, height: 128 },
    clip: { frameCount: Math.min(240, frameCount), fps },
    layers: [{
      id: curveNode.id,
      kind: "curve",
      name: d.name || "运动曲线",
      hidden: false,
      seed: d.seed || 101,
      textureId: inp.hasTexture ? inp.textureId : (trimAssetId(d.brushId) || inp.textureId || "crescent_blade"),
      paletteId: inp.paletteId,
      elementId: inp.elementId,
      elementPaletteId: inp.elementPaletteId,
      frameStart: d.frameStart ?? 5,
      frameEnd: d.frameEnd ?? 15,
      peakFrame: d.peakFrame ?? 10,
      geometry: d.geometry || makeCurveLayerData().geometry,
      zSplit: d.zSplit || { enabled: false, at: 0.42, backFirst: true },
      traits: inp.traits,
      ...extras
    }]
  };
}

// @section compile_standalone_body | 编译单个爆发主体节点用于节点卡缩略预览
export function compileStandaloneBodyNode(graph, bodyNode, registry) {
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const inp = collectLayerInputs(graph, byId, bodyNode.id);
  const bodyId = trimAssetId(bodyNode.data?.assetId) || "hit_burst";
  const def = registry?.get("body", bodyId);
  const extras = pickStandaloneExtras(bodyNode.data, inp.paletteDerive);
  if (inp.elementPaletteDerive) extras.elementPaletteDerive = inp.elementPaletteDerive;
  const fps = 24;
  const frameCount = Math.max(12, Math.round((def?.durationSec || 1.0) * fps));
  return {
    id: bodyNode.id,
    name: def?.name || bodyId,
    stage: { width: 128, height: 128 },
    clip: { frameCount: Math.min(240, frameCount), fps },
    layers: [{
      id: bodyNode.id,
      kind: "body",
      name: def?.name || bodyId,
      hidden: false,
      seed: bodyNode.data?.seed || 109,
      bodyId,
      paletteId: inp.paletteId,
      elementId: inp.elementId,
      elementPaletteId: inp.elementPaletteId,
      frameStart: 0,
      offsetX: bodyNode.data?.offsetX ?? 0,
      offsetY: bodyNode.data?.offsetY ?? 0,
      scale: bodyNode.data?.scale ?? 1,
      motion: bodyNode.data?.motion || null,
      traits: inp.traits,
      ...extras
    }]
  };
}

// @section graph_store_class | 管理单文件节点图状态历史记录与连线操作
export class GraphStore {
  constructor(fileObj, onMutate = () => {}) {
    this.file = fileObj;
    if (!this.file.graph || typeof this.file.graph !== "object") {
      this.file.graph = { nodes: [], wires: [] };
    }
    if (!Array.isArray(this.file.graph.nodes)) this.file.graph.nodes = [];
    if (!Array.isArray(this.file.graph.wires)) this.file.graph.wires = [];
    this.onMutate = onMutate;
    this.selectedNodeId = this.file.graph.nodes[0]?.id || null;
    this.selectedNodeIds = new Set(this.selectedNodeId ? [this.selectedNodeId] : []);
    this.editingLayerNodeId = null;
    this.audioNodeId = null;
    this.audioDry = false;
    this.whitebox = false;

    this._undo = [];
    this._redo = [];
    this._listeners = new Set();
  }

  get graph() { return this.file.graph; }
  get nodes() { return this.file.graph.nodes; }
  get wires() { return this.file.graph.wires; }
  getNode(id) { return this.file.graph.nodes.find(n => n.id === id) || null; }

  getLayerNodes() {
    return this.file.graph.nodes.filter(n => LAYER_NODE_TYPES.has(n.type));
  }

  subscribe(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  emit(reason = "all", payload = null) {
    this.onMutate(reason, payload);
    for (const fn of this._listeners) fn(reason, payload);
  }

  _snapshot() {
    return JSON.stringify({
      name: this.file.name,
      pipeline: this.file.pipeline,
      elements: this.file.elements,
      customPalettes: this.file.customPalettes,
      graph: this.file.graph,
      stage: this.file.stage,
      playback: this.file.playback,
      anchor: this.file.anchor
    });
  }

  _pruneTransientRefs() {
    const valid = new Set(this.nodes.map(n => n.id));
    for (const id of [...this.selectedNodeIds]) {
      if (!valid.has(id)) this.selectedNodeIds.delete(id);
    }
    this.selectedNodeId = [...this.selectedNodeIds][0] || null;
    if (this.editingLayerNodeId && !valid.has(this.editingLayerNodeId)) {
      this.editingLayerNodeId = null;
    }
    if (this.audioNodeId && !valid.has(this.audioNodeId)) {
      this.audioNodeId = null;
    }
  }

  pushHistory() {
    const snap = this._snapshot();
    if (this._undo.length && this._undo[this._undo.length - 1] === snap) return;
    this._undo.push(snap);
    if (this._undo.length > MAX_HISTORY) this._undo.shift();
    this._redo.length = 0;
  }

  get canUndo() { return this._undo.length > 0; }
  get canRedo() { return this._redo.length > 0; }

  undo() {
    if (!this._undo.length) return false;
    this._redo.push(this._snapshot());
    const prev = JSON.parse(this._undo.pop());
    if (prev.name !== undefined) this.file.name = prev.name;
    if (prev.pipeline !== undefined) this.file.pipeline = prev.pipeline;
    if (prev.elements !== undefined) this.file.elements = prev.elements;
    else delete this.file.elements;
    if (prev.customPalettes !== undefined) this.file.customPalettes = prev.customPalettes;
    else delete this.file.customPalettes;
    this.file.graph = prev.graph;
    this.file.stage = prev.stage;
    this.file.playback = prev.playback;
    if (prev.anchor !== undefined) this.file.anchor = prev.anchor;
    this._pruneTransientRefs();
    this.emit("graph");
    return true;
  }

  redo() {
    if (!this._redo.length) return false;
    this._undo.push(this._snapshot());
    const next = JSON.parse(this._redo.pop());
    if (next.name !== undefined) this.file.name = next.name;
    if (next.pipeline !== undefined) this.file.pipeline = next.pipeline;
    if (next.elements !== undefined) this.file.elements = next.elements;
    else delete this.file.elements;
    if (next.customPalettes !== undefined) this.file.customPalettes = next.customPalettes;
    else delete this.file.customPalettes;
    this.file.graph = next.graph;
    this.file.stage = next.stage;
    this.file.playback = next.playback;
    if (next.anchor !== undefined) this.file.anchor = next.anchor;
    this._pruneTransientRefs();
    this.emit("graph");
    return true;
  }

  // @section can_spawn | 校验当前画布是否允许创建指定节点类型
  canSpawn(type) {
    return PIXEL_NODE_TYPES.has(type);
  }

  spawnNode(type, assetId, x, y, registry, customShapes = []) {
    if (!this.canSpawn(type)) return null;
    this.pushHistory();
    const node = { id: uid("n"), type, x: Math.round(x), y: Math.round(y), bypass: false, data: {} };

    if (type === "custom_shape") {
      const sh = typeof assetId === "object"
        ? assetId
        : customShapes.find(s => s.id === assetId);
      node.data = {
        shapeId: sh?.id || null,
        name: sh?.name || "自定义形态",
        fps: sh?.fps || 24,
        frameCount: sh?.frameCount || 24,
        curves: structuredClone(sh?.curves || []),
        seed: 501 + seq * 37
      };
    } else if (type === "ribbon" || type === "curve") {
      node.type = "ribbon";
      const c = this.nodes.filter(n => n.type === "ribbon" || n.type === "curve").length + 1;
      const texDef = assetId && assetId !== "ribbon" ? registry?.get("texture", assetId) : null;
      const brushId = texDef ? texDef.id : "crescent_blade";
      const label = texDef ? texDef.name : `条带斩击 ${c}`;
      node.data = { ...makeCurveLayerData(label, 128, 128, [(c - 1) * 3, -(c - 1) * 2]), brushId };
    } else if (type === "projectile") {
      const shape = ["orb", "arrow", "bolt", "shard"].includes(assetId) ? assetId : "orb";
      const path = shape === "arrow" ? "linear" : (shape === "bolt" ? "wave" : "arc");
      const names = { orb: "法球弹道", arrow: "穿刺箭弹道", bolt: "波动能量弹", shard: "晶刺弹道" };
      node.data = {
        ...structuredClone(PROJECTILE_DEFAULTS),
        name: names[shape] || "弹道飞行",
        shape,
        path,
        seed: 201 + seq * 23,
        motion: makeDefaultMotion("projectile", false)
      };
    } else if (type === "beam") {
      node.data = { ...structuredClone(BEAM_DEFAULTS), seed: 307 + seq * 29 };
    } else if (type === "emitter") {
      const pattern = ["shield", "orbit", "rise", "frost", "heal"].includes(assetId) ? assetId : "orbit";
      const names = { shield: "循环护盾", orbit: "环绕光环", rise: "上升灼烧", frost: "寒霜冰晶", heal: "治疗星尘" };
      const squash = pattern === "shield" ? 0.94 : (pattern === "orbit" ? 0.36 : 0.8);
      node.data = {
        ...structuredClone(EMITTER_DEFAULTS),
        name: names[pattern] || "循环状态",
        pattern,
        squash,
        seed: 409 + seq * 31,
        motion: makeDefaultMotion("emitter", false)
      };
    } else if (type === "body") {
      node.data = {
        assetId, frameStart: 0, offsetX: 0, offsetY: 0, scale: 1.0,
        seed: 101 + seq * 19,
        motion: makeDefaultMotion("body", false)
      };
    } else if (type === "trait") {
      const def = registry?.get("trait", assetId);
      const params = {};
      if (def?.params) for (const [k, s] of Object.entries(def.params)) params[k] = s.value;
      node.data = { assetId, params };
    } else if (type === "mc_shader" || type === "mc_postfx") {
      if (type === "mc_shader" && (this.file.pipeline || "pixel") !== "mc3d") {
        this.file.pipeline = "mc3d";
      }
      const def = registry?.get(type, assetId);
      const params = {};
      if (def?.params) for (const [k, s] of Object.entries(def.params)) params[k] = s.value;
      node.data = { assetId, params };
    } else if (type === "texture" || type === "element" || type === "palette") {
      node.data = { assetId };
    }

    this.nodes.push(node);
    this.selectedNodeId = node.id;
    this.selectedNodeIds = new Set([node.id]);
    this.emit("graph");
    return node;
  }

  setSelection(ids) {
    this.selectedNodeIds = new Set(ids);
    this.selectedNodeId = [...this.selectedNodeIds][0] || null;
  }

  duplicateNodes(nodeIds) {
    const list = [...nodeIds].map(id => this.getNode(id)).filter(Boolean);
    if (!list.length) return [];
    this.pushHistory();
    const created = [];
    for (const src of list) {
      const copy = JSON.parse(JSON.stringify(src));
      copy.id = uid("n");
      copy.x += 28;
      copy.y += 28;
      if (copy.data?.name) copy.data.name += " 副本";
      if (copy.data?.seed) copy.data.seed += 17;
      this.nodes.push(copy);
      created.push(copy);
    }
    this.setSelection(created.map(n => n.id));
    this.emit("graph");
    return created;
  }

  duplicateNode(nodeId) {
    return this.duplicateNodes([nodeId])[0] || null;
  }

  toggleBypass(nodeId) {
    const n = this.getNode(nodeId);
    if (!n) return false;
    this.pushHistory();
    n.bypass = !n.bypass;
    this.emit("wires");
    return n.bypass;
  }

  // @section toggle_bypass_nodes | 批量切换多选节点旁路状态并合并为单次撤销步
  toggleBypassNodes(nodeIds) {
    const list = [...nodeIds].map(id => this.getNode(id)).filter(Boolean);
    if (!list.length) return false;
    this.pushHistory();
    for (const n of list) n.bypass = !n.bypass;
    this.emit("wires");
    return true;
  }

  removeNodes(nodeIds) {
    const del = new Set(nodeIds);
    if (!del.size) return;
    this.pushHistory();
    this.file.graph.nodes = this.nodes.filter(n => !del.has(n.id));
    this.file.graph.wires = this.wires.filter(w => !del.has(w.from) && !del.has(w.to));
    for (const id of del) this.selectedNodeIds.delete(id);
    this.selectedNodeId = [...this.selectedNodeIds][0] || null;
    if (del.has(this.editingLayerNodeId)) this.editingLayerNodeId = null;
    if (del.has(this.audioNodeId)) this.audioNodeId = null;
    this.emit("graph");
  }

  removeNode(nodeId) {
    this.removeNodes([nodeId]);
  }

  connect(fromNode, port, toNode) {
    if (fromNode === toNode) return false;
    if (port === "trait" && this.wires.some(w => w.from === fromNode && w.to === toNode && w.port === port)) return false;
    this.pushHistory();
    if (port !== "trait") {
      this.file.graph.wires = this.wires.filter(w => !(w.to === toNode && w.port === port));
    }
    this.wires.push({ id: uid("w"), from: fromNode, to: toNode, port });
    this.emit("wires");
    return true;
  }

  removeWire(wireId) {
    this.pushHistory();
    this.file.graph.wires = this.wires.filter(w => w.id !== wireId);
    this.emit("wires");
  }

  updateStage(patch, { recordHistory = true } = {}) {
    if (recordHistory) this.pushHistory();
    this.file.stage = { ...(this.file.stage || {}), ...patch };
    this.emit("stage");
  }

  /**
   * Smart left-to-right topological auto-layout:
   * - Separates connected components into clean horizontal bands so unrelated chains never tangle
   * - Assigns column ranks by longest-path depth (inputs -> modifiers -> outputs)
   * - Orders each column by barycenter of neighbors to minimize wire crossings
   * - Uses real rendered node dimensions to guarantee zero overlap
   */
  autoLayout(getSize = () => ({ w: 236, h: 160 })) {
    const nodes = this.nodes;
    const wires = this.wires;
    if (!nodes.length) return;
    this.pushHistory();

    const byId = new Map(nodes.map(n => [n.id, n]));
    const outs = new Map(nodes.map(n => [n.id, []]));
    const ins = new Map(nodes.map(n => [n.id, []]));
    const undir = new Map(nodes.map(n => [n.id, []]));

    for (const w of wires) {
      if (!byId.has(w.from) || !byId.has(w.to) || w.from === w.to) continue;
      outs.get(w.from).push(w.to);
      ins.get(w.to).push(w.from);
      undir.get(w.from).push(w.to);
      undir.get(w.to).push(w.from);
    }

    // 1. Find connected components
    const visited = new Set();
    const components = [];
    for (const n of nodes) {
      if (visited.has(n.id)) continue;
      const comp = [];
      const stack = [n.id];
      visited.add(n.id);
      while (stack.length) {
        const cur = stack.pop();
        comp.push(byId.get(cur));
        for (const nb of undir.get(cur)) {
          if (!visited.has(nb)) {
            visited.add(nb);
            stack.push(nb);
          }
        }
      }
      components.push(comp);
    }
    // Larger connected chains first, isolated nodes last
    components.sort((a, b) => b.length - a.length);

    const ROLE_ORDER = {
      palette: 0, texture: 0, element: 1, trait: 2, mc_shader: 2,
      custom_shape: 3, ribbon: 3, curve: 3, body: 4, projectile: 5, beam: 6, emitter: 7,
      mc_postfx: 8
    };
    const COL_GAP = 92;
    const ROW_GAP = 26;
    const COMP_GAP = 56;
    let cursorY = 48;

    for (const comp of components) {
      const compSet = new Set(comp.map(n => n.id));
      // Longest-path rank from sources
      const rank = new Map();
      const visiting = new Set();
      const getRank = id => {
        if (rank.has(id)) return rank.get(id);
        if (visiting.has(id)) return 0;
        visiting.add(id);
        const parents = ins.get(id).filter(p => compSet.has(p));
        let r = 0;
        for (const p of parents) r = Math.max(r, getRank(p) + 1);
        visiting.delete(id);
        rank.set(id, r);
        return r;
      };
      for (const n of comp) getRank(n.id);

      // Push pure sinks (layer nodes) to the rightmost column of this component
      let maxRank = Math.max(0, ...rank.values());
      for (const n of comp) {
        if (LAYER_NODE_TYPES.has(n.type) && outs.get(n.id).length === 0) {
          rank.set(n.id, maxRank);
        }
      }

      // Group by column
      const cols = new Map();
      for (const n of comp) {
        const r = rank.get(n.id) || 0;
        if (!cols.has(r)) cols.set(r, []);
        cols.get(r).push(n);
      }
      const sortedRanks = [...cols.keys()].sort((a, b) => a - b);

      // Initial deterministic order by role & port flow
      for (const r of sortedRanks) {
        cols.get(r).sort((a, b) => (ROLE_ORDER[a.type] ?? 9) - (ROLE_ORDER[b.type] ?? 9));
      }

      // Barycenter sweep right-to-left to reduce wire crossings
      for (let i = sortedRanks.length - 2; i >= 0; i--) {
        const r = sortedRanks[i];
        const nextList = cols.get(sortedRanks[i + 1]);
        const nextIdx = new Map(nextList.map((n, idx) => [n.id, idx]));
        cols.get(r).sort((a, b) => {
          const avg = n => {
            const kids = outs.get(n.id).filter(k => nextIdx.has(k));
            if (!kids.length) return (ROLE_ORDER[n.type] ?? 9) * 0.1;
            return kids.reduce((s, k) => s + nextIdx.get(k), 0) / kids.length;
          };
          const d = avg(a) - avg(b);
          return Math.abs(d) > 1e-4 ? d : (ROLE_ORDER[a.type] ?? 9) - (ROLE_ORDER[b.type] ?? 9);
        });
      }

      // Compute column widths & heights
      const colW = new Map();
      const colH = new Map();
      let maxCompH = 0;
      for (const r of sortedRanks) {
        let mw = 220, th = 0;
        const list = cols.get(r);
        for (let i = 0; i < list.length; i++) {
          const sz = getSize(list[i]);
          mw = Math.max(mw, sz.w);
          th += sz.h + (i > 0 ? ROW_GAP : 0);
        }
        colW.set(r, mw);
        colH.set(r, th);
        maxCompH = Math.max(maxCompH, th);
      }

      // Place each column vertically centered within this component band
      let cursorX = 56;
      for (const r of sortedRanks) {
        const list = cols.get(r);
        let y = cursorY + Math.round((maxCompH - colH.get(r)) * 0.5);
        for (const n of list) {
          const sz = getSize(n);
          n.x = Math.round(cursorX);
          n.y = Math.round(y);
          y += sz.h + ROW_GAP;
        }
        cursorX += colW.get(r) + COL_GAP;
      }

      cursorY += maxCompH + COMP_GAP;
    }

    this.emit("graph");
  }
}
