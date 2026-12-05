/**
 * Per-file Node-Graph Store operating directly on `vfx-file/1` objects.
 * - Independent 50-step Undo/Redo stack per open file tab
 * - Pure Pixel VFX node spawning
 * - No Stage node: `compileFile()` gathers all active curve & body layers for the right-side Game Preview Panel
 */
import { swordsmanDefaultCurve } from "../sdk/character/swordsman.js";
import { PIXEL_NODE_TYPES, LAYER_NODE_TYPES } from "../sdk/core/categories.js";
import { makeDefaultMotion } from "../sdk/core/vfx-file.js";
import { PROJECTILE_DEFAULTS } from "../sdk/core/projectile.js";
import { BEAM_DEFAULTS, beamTotalFrames } from "../sdk/core/beam.js";
import { EMITTER_DEFAULTS } from "../sdk/core/emitter.js";

const MAX_HISTORY = 50;
let seq = 1;
const uid = p => `${p}_${Date.now().toString(36)}_${(seq++).toString(36)}`;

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

function resolveElementPalette(graph, byId, elemNodeId) {
  const pw = graph.wires.find(x => x.to === elemNodeId && x.port === "palette");
  const pn = pw ? byId.get(pw.from) : null;
  return (pn && !pn.bypass && pn.type === "palette") ? (pn.data?.assetId || null) : null;
}

function collectLayerInputs(graph, byId, targetId) {
  const incoming = graph.wires.filter(w => w.to === targetId);
  let hasTexture = false;
  let textureId = "crescent_blade";
  let paletteId = null;
  let elementId = null;
  let elementPaletteId = null;
  const traits = [];
  for (const w of incoming) {
    const src = byId.get(w.from);
    if (!src || src.bypass) continue;
    if (w.port === "texture" && src.type === "texture") {
      hasTexture = true;
      textureId = src.data?.assetId || "crescent_blade";
    } else if (w.port === "palette" && src.type === "palette") paletteId = src.data?.assetId || null;
    else if (w.port === "element" && src.type === "element") {
      elementId = src.data?.assetId || null;
      elementPaletteId = resolveElementPalette(graph, byId, src.id);
    } else if (w.port === "trait" && src.type === "trait") {
      const ew = graph.wires.find(x => x.to === src.id && x.port === "element");
      const en = ew ? byId.get(ew.from) : null;
      const validEl = en && !en.bypass && en.type === "element";
      traits.push({
        instanceId: src.id,
        traitId: src.data?.assetId,
        elementId: validEl ? en.data?.assetId : null,
        paletteId: validEl ? resolveElementPalette(graph, byId, en.id) : null,
        params: { ...(src.data?.params || {}) }
      });
    }
  }
  return { hasTexture, textureId, paletteId, elementId, elementPaletteId, traits };
}

/**
 * Compile all active curve & body nodes in a `pixel` .vfx.json file into a single renderable clip.
 */
export function compileFile(fileObj, registry) {
  const graph = fileObj.graph || { nodes: [], wires: [] };
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const layers = [];
  const fps = fileObj.playback?.fps || 24;
  let frameCount = fileObj.playback?.frames || 20;

  for (const n of graph.nodes) {
    if (n.bypass) continue;
    if (n.type === "custom_shape") {
      const inp = collectLayerInputs(graph, byId, n.id);
      const d = n.data || {};
      const curves = d.curves || [];
      for (const c of curves) frameCount = Math.max(frameCount, (c.frameEnd ?? 12) + 3);
      if (d.frameCount) frameCount = Math.max(frameCount, d.frameCount);
      layers.push({
        id: n.id,
        kind: "custom_shape",
        name: d.name || "自定义形态",
        hidden: false,
        seed: d.seed || 501,
        paletteId: inp.paletteId,
        elementId: inp.elementId,
        elementPaletteId: inp.elementPaletteId,
        curves,
        traits: inp.traits
      });
    } else if (n.type === "ribbon" || n.type === "curve") {
      const inp = collectLayerInputs(graph, byId, n.id);
      const d = n.data || {};
      const fEnd = d.frameEnd ?? 15;
      frameCount = Math.max(frameCount, fEnd + 3);
      layers.push({
        id: n.id,
        kind: "ribbon",
        name: d.name || "条带斩击",
        hidden: false,
        seed: d.seed || 101,
        textureId: inp.hasTexture ? inp.textureId : (d.brushId || inp.textureId || "crescent_blade"),
        paletteId: inp.paletteId,
        elementId: inp.elementId,
        elementPaletteId: inp.elementPaletteId,
        frameStart: d.frameStart ?? 5,
        frameEnd: fEnd,
        peakFrame: d.peakFrame ?? 10,
        zSplit: d.zSplit || { enabled: false, at: 0.42, backFirst: true },
        geometry: d.geometry || makeCurveLayerData().geometry,
        traits: inp.traits
      });
    } else if (n.type === "projectile") {
      const inp = collectLayerInputs(graph, byId, n.id);
      const d = n.data || {};
      const fEnd = d.frameEnd ?? PROJECTILE_DEFAULTS.frameEnd;
      frameCount = Math.max(frameCount, fEnd + 4);
      layers.push({
        id: n.id,
        kind: "projectile",
        name: d.name || "弹道飞行",
        hidden: false,
        seed: d.seed || PROJECTILE_DEFAULTS.seed,
        textureId: inp.hasTexture ? inp.textureId : null,
        paletteId: inp.paletteId,
        elementId: inp.elementId,
        elementPaletteId: inp.elementPaletteId,
        projectile: d,
        motion: d.motion || null,
        frameStart: d.frameStart ?? PROJECTILE_DEFAULTS.frameStart,
        frameEnd: fEnd,
        traits: inp.traits
      });
    } else if (n.type === "beam") {
      const inp = collectLayerInputs(graph, byId, n.id);
      const d = n.data || {};
      const fStart = d.frameStart ?? BEAM_DEFAULTS.frameStart;
      frameCount = Math.max(frameCount, fStart + beamTotalFrames(d) + 2);
      layers.push({
        id: n.id,
        kind: "beam",
        name: d.name || "激光射线",
        hidden: false,
        seed: d.seed || BEAM_DEFAULTS.seed,
        textureId: inp.hasTexture ? inp.textureId : null,
        paletteId: inp.paletteId,
        elementId: inp.elementId,
        elementPaletteId: inp.elementPaletteId,
        beam: d,
        frameStart: fStart,
        chargeFrames: d.chargeFrames ?? BEAM_DEFAULTS.chargeFrames,
        holdFrames: d.holdFrames ?? BEAM_DEFAULTS.holdFrames,
        fadeFrames: d.fadeFrames ?? BEAM_DEFAULTS.fadeFrames,
        traits: inp.traits
      });
    } else if (n.type === "emitter") {
      const inp = collectLayerInputs(graph, byId, n.id);
      const d = n.data || {};
      layers.push({
        id: n.id,
        kind: "emitter",
        name: d.name || "循环状态",
        hidden: false,
        seed: d.seed || EMITTER_DEFAULTS.seed,
        paletteId: inp.paletteId,
        elementId: inp.elementId,
        elementPaletteId: inp.elementPaletteId,
        emitter: d,
        motion: d.motion || null,
        traits: inp.traits
      });
    } else if (n.type === "body") {
      const inp = collectLayerInputs(graph, byId, n.id);
      const bodyId = n.data?.assetId || "hit_burst";
      const def = registry?.get("body", bodyId);
      const bodyFrames = Math.max(12, Math.round((def?.durationSec || 0.8) * fps));
      const fStart = n.data?.frameStart ?? 0;
      frameCount = Math.max(frameCount, fStart + bodyFrames);
      layers.push({
        id: n.id,
        kind: "body",
        name: def?.name || bodyId,
        hidden: false,
        seed: n.data?.seed || 109,
        bodyId,
        paletteId: inp.paletteId,
        elementId: inp.elementId,
        elementPaletteId: inp.elementPaletteId,
        frameStart: fStart,
        offsetX: n.data?.offsetX ?? 0,
        offsetY: n.data?.offsetY ?? 0,
        scale: n.data?.scale ?? 1,
        motion: n.data?.motion || null,
        traits: inp.traits
      });
    }
  }

  return {
    id: fileObj.id,
    name: fileObj.name,
    stage: { width: 128, height: 128 },
    clip: { frameCount: Math.max(1, Math.min(240, frameCount)), fps },
    layers
  };
}

export function compileStandaloneCurveNode(graph, curveNode) {
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const inp = collectLayerInputs(graph, byId, curveNode.id);
  const d = curveNode.data || {};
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
      textureId: inp.hasTexture ? inp.textureId : (d.brushId || inp.textureId || "crescent_blade"),
      paletteId: inp.paletteId,
      elementId: inp.elementId,
      elementPaletteId: inp.elementPaletteId,
      frameStart: d.frameStart ?? 5,
      frameEnd: d.frameEnd ?? 15,
      peakFrame: d.peakFrame ?? 10,
      geometry: d.geometry || makeCurveLayerData().geometry,
      zSplit: d.zSplit || { enabled: false, at: 0.42, backFirst: true },
      traits: inp.traits
    }]
  };
}

export function compileStandaloneBodyNode(graph, bodyNode, registry) {
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const inp = collectLayerInputs(graph, byId, bodyNode.id);
  const bodyId = bodyNode.data?.assetId || "hit_burst";
  const def = registry?.get("body", bodyId);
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
      traits: inp.traits
    }]
  };
}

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
    this.file.graph = next.graph;
    this.file.stage = next.stage;
    this.file.playback = next.playback;
    if (next.anchor !== undefined) this.file.anchor = next.anchor;
    this._pruneTransientRefs();
    this.emit("graph");
    return true;
  }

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

  updateStage(patch) {
    this.pushHistory();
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
      palette: 0, texture: 0, element: 1, trait: 2,
      custom_shape: 3, ribbon: 3, curve: 3, body: 4, projectile: 5, beam: 6, emitter: 7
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
