#!/usr/bin/env node
/**
 * Quantitative Canvas Performance Benchmark (Legacy O(N*W)/Full-DOM vs 100x Virtualized + Canvas2D Engine).
 * Measures real GraphStore + GraphCanvas + SpatialGrid + alphaBlend speedups on 2,000-node / 3,500-wire graphs.
 */
import { performance } from "node:perf_hooks";
import { GraphStore, buildGraphLookup, compileStandaloneCurveNode } from "../vfx-studio/app/graph-state.js";
import { GraphCanvas, alphaBlend } from "../vfx-studio/app/graph-canvas.js";
import { createRegistry } from "../vfx-studio/sdk/assets/registry.js";

// @section make_stress_graph | 构建确定性的 2,000 节点与 3,500 连线压力测试工程图
function makeStressFile(cols = 40, rows = 50) {
  const nodes = [];
  const wires = [];
  let wireSeq = 1;
  const types = ["palette", "element", "trait", "ribbon"];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      const type = types[c % types.length];
      const id = `n_${idx}`;
      const x = c * 310;
      const y = r * 410;
      const data = type === "palette"
        ? { assetId: "elem_fire" }
        : type === "element"
          ? { assetId: "fire" }
          : type === "trait"
            ? { assetId: "afterimage", params: { count: 3, decay: 0.6 } }
            : { name: `斩击 ${idx}`, brushId: "crescent_blade", frameStart: 4, frameEnd: 16, peakFrame: 9 };
      nodes.push({ id, type, x, y, bypass: false, data });

      if (c % 4 === 1) {
        wires.push({ id: `w_${wireSeq++}`, from: `n_${idx - 1}`, to: id, port: "palette" });
      } else if (c % 4 === 2) {
        wires.push({ id: `w_${wireSeq++}`, from: `n_${idx - 1}`, to: id, port: "element" });
      } else if (c % 4 === 3) {
        wires.push({ id: `w_${wireSeq++}`, from: `n_${idx - 3}`, to: id, port: "palette" });
        wires.push({ id: `w_${wireSeq++}`, from: `n_${idx - 2}`, to: id, port: "element" });
        wires.push({ id: `w_${wireSeq++}`, from: `n_${idx - 1}`, to: id, port: "trait" });
      }
    }
  }
  return {
    format: "vfx-file/1",
    id: "bench_stress_2k",
    name: "2000 节点画布压力测试",
    pipeline: "pixel",
    category: "attack",
    graph: { nodes, wires },
    stage: { scene: "cathedral", zoom: 2, triggerFrame: 6 },
    playback: { mode: "oneshot", frames: 20, fps: 24 },
    anchor: { type: "weapon", offset: [0, 0], scale: 1 }
  };
}

// @section make_bench_dom | 构建含 Canvas2D 计数上下文的轻量级基准测试 DOM 环境
function makeBenchDom(width = 1440, height = 900) {
  let domNodesCreated = 0;
  let canvasDrawCalls = 0;
  let bezierCalls = 0;

  class MockClassList {
    constructor() { this._s = new Set(); }
    add(...a) { for (const x of a) if (x) this._s.add(x); }
    remove(...a) { for (const x of a) this._s.delete(x); }
    contains(x) { return this._s.has(x); }
    toggle(x, f) { const n = f === undefined ? !this._s.has(x) : Boolean(f); if (n) this._s.add(x); else this._s.delete(x); return n; }
  }

  class MockCtx2d {
    setTransform() {}
    clearRect() {}
    save() {}
    restore() {}
    translate() {}
    fillRect() { canvasDrawCalls++; }
    beginPath() {}
    moveTo() {}
    lineTo() {}
    quadraticCurveTo() {}
    closePath() {}
    bezierCurveTo() { bezierCalls++; }
    stroke() { canvasDrawCalls++; }
    fill() { canvasDrawCalls++; }
    fillText() { canvasDrawCalls++; }
    setLineDash() {}
    createPattern() { return {}; }
    putImageData() {}
  }

  class MockEl {
    constructor(tag) {
      domNodesCreated++;
      this.tagName = String(tag || "div").toUpperCase();
      this.id = "";
      this.children = [];
      this.parentElement = null;
      this.style = {};
      this.dataset = {};
      this.classList = new MockClassList();
      this._attrs = new Map();
      this._listeners = new Map();
      this._innerHTML = "";
      this.offsetWidth = 240;
      this.offsetHeight = 160;
      this.clientWidth = width;
      this.clientHeight = height;
      this.clientLeft = 0;
      this.clientTop = 0;
      this.width = width;
      this.height = height;
    }
    set innerHTML(v) { this._innerHTML = String(v || ""); this.children = []; }
    get innerHTML() { return this._innerHTML; }
    set className(v) { this._className = String(v || ""); }
    get className() { return this._className || ""; }
    setAttribute(k, v) { this._attrs.set(k, String(v)); }
    removeAttribute(k) { this._attrs.delete(k); }
    getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
    appendChild(child) {
      if (child && child._isFrag) {
        for (const c of child.children) { c.parentElement = this; this.children.push(c); }
        child.children = [];
        return child;
      }
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      child.parentElement = this;
      const idx = this.children.indexOf(ref);
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    addEventListener(ev, fn) {
      if (!this._listeners.has(ev)) this._listeners.set(ev, []);
      this._listeners.get(ev).push(fn);
    }
    removeEventListener() {}
    querySelector() { return null; }
    querySelectorAll() { return []; }
    insertAdjacentHTML() {}
    getBoundingClientRect() { return { left: 0, top: 0, right: width, bottom: height, width, height }; }
    getContext(kind) { return kind === "2d" ? new MockCtx2d() : null; }
  }

  const byId = new Map();
  const makeById = (id, tag = "div") => {
    const el = new MockEl(tag);
    el.id = id;
    byId.set(id, el);
    return el;
  };
  const vp = makeById("graph-viewport", "main");
  const bg = makeById("graph-canvas-layer", "canvas");
  const world = makeById("graph-world", "div");
  const svg = makeById("wires-svg", "svg");
  const wg = makeById("wires-group", "g");
  const wd = makeById("wire-draft", "path");
  const nl = makeById("nodes-layer", "div");
  makeById("cam-zoom-val", "span");
  makeById("graph-drop-hint", "div");
  makeById("graph-drop-text", "span");
  vp.appendChild(bg);
  vp.appendChild(world);
  world.appendChild(svg);
  svg.appendChild(wg);
  svg.appendChild(wd);
  world.appendChild(nl);

  return {
    doc: {
      getElementById: id => byId.get(id) || null,
      querySelector: () => null,
      createElement: tag => new MockEl(tag),
      createElementNS: (_ns, tag) => new MockEl(tag),
      createDocumentFragment: () => ({ _isFrag: true, children: [], appendChild(c) { this.children.push(c); return c; } }),
      activeElement: null
    },
    getStats: () => ({ domNodesCreated, canvasDrawCalls, bezierCalls }),
    resetCounters: () => { domNodesCreated = 0; canvasDrawCalls = 0; bezierCalls = 0; }
  };
}

// @section legacy_alpha_blend | 旧版标量浮点像素混合实现用于基准对照
function legacyAlphaBlend(dst, src, mul = 1) {
  for (let i = 0; i < dst.length; i += 4) {
    const sa = (src[i + 3] / 255) * mul;
    if (sa <= 0) continue;
    const da = dst[i + 3] / 255;
    const oa = sa + da * (1 - sa);
    if (oa <= 0) continue;
    dst[i] = (src[i] * sa + dst[i] * da * (1 - sa)) / oa;
    dst[i + 1] = (src[i + 1] * sa + dst[i + 1] * da * (1 - sa)) / oa;
    dst[i + 2] = (src[i + 2] * sa + dst[i + 2] * da * (1 - sa)) / oa;
    dst[i + 3] = oa * 255;
  }
}

// @section run_canvas_benchmark | 执行 2,000 节点与 3,500 连线全链路画布性能基准对比
export function runCanvasBenchmark() {
  const reg = createRegistry();
  const file = makeStressFile(40, 50); // 2,000 nodes, 3,500 wires
  const store = new GraphStore(file);
  const N = store.nodes.length;
  const W = store.wires.length;

  // 1. Node & Wire Adjacency Lookups (Legacy O(N*W) vs Indexed O(1))
  const tLegLook0 = performance.now();
  let legAcc = 0;
  for (let i = 0; i < N; i++) {
    const nid = store.nodes[i].id;
    const incoming = store.wires.filter(w => w.to === nid);
    for (let j = 0; j < incoming.length; j++) {
      const fn = store.nodes.find(n => n.id === incoming[j].from);
      if (fn) legAcc++;
    }
  }
  const legLookupMs = performance.now() - tLegLook0;

  const tNewLook0 = performance.now();
  let newAcc = 0;
  for (let i = 0; i < N; i++) {
    const nid = store.nodes[i].id;
    const incoming = store.getIncomingWires(nid);
    for (let j = 0; j < incoming.length; j++) {
      const fn = store.getNode(incoming[j].from);
      if (fn) newAcc++;
    }
  }
  const newLookupMs = performance.now() - tNewLook0;

  // 2. Full GraphCanvas mount, pan, zoom, drag, marquee & differential rebuild
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  const benchDom = makeBenchDom(1440, 900);
  globalThis.document = benchDom.doc;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};

  let mountStats;
  let diffRebuildMs;
  let diffDomCreated;
  let panAvgMs;
  let dragAvgMs;
  let marqueeAvgMs;
  let overviewStats;
  let legacyDragEstMs;
  let legacyRebuildEstMs;

  try {
    const canvas = new GraphCanvas({
      getRegistry: () => reg,
      getRuntime: () => null,
      onToast: () => {}
    });

    // Initial mount of 2,000-node / 3,500-wire graph
    benchDom.resetCounters();
    const tMount0 = performance.now();
    canvas.store = store;
    canvas.rebuildNodes();
    const mountMs = performance.now() - tMount0;
    const perf1 = canvas.getPerfStats();
    mountStats = { mountMs: +mountMs.toFixed(3), ...perf1, domCreated: benchDom.getStats().domNodesCreated };

    // Legacy rebuild estimate: full O(N*W) wire scans + creating all 2,000 DOM elements + 3,500 SVG paths
    const tLegReb0 = performance.now();
    for (let i = 0; i < N; i++) {
      const node = store.nodes[i];
      const inc = store.wires.filter(w => w.to === node.id);
      for (let j = 0; j < inc.length; j++) store.nodes.find(n => n.id === inc[j].from);
      const el = benchDom.doc.createElement("div");
      el.innerHTML = `<div class="gn-head">${node.id}</div><div class="gn-body">${inc.length}</div>`;
    }
    for (let i = 0; i < W; i++) {
      const w = store.wires[i];
      store.nodes.find(n => n.id === w.from);
      store.nodes.find(n => n.id === w.to);
      const p = benchDom.doc.createElementNS("http://www.w3.org/2000/svg", "path");
      p.setAttribute("d", `M 0 0 C 50 0, 50 0, 100 0`);
    }
    legacyRebuildEstMs = performance.now() - tLegReb0;

    // Differential rebuild after toggling 1 visible node's bypass
    const visNodeId = [...canvas.nodeEls.keys()][0];
    const visNode = store.getNode(visNodeId);
    benchDom.resetCounters();
    const tDiff0 = performance.now();
    visNode.bypass = !visNode.bypass;
    canvas.rebuildNodes();
    diffRebuildMs = performance.now() - tDiff0;
    diffDomCreated = benchDom.getStats().domNodesCreated;
    visNode.bypass = !visNode.bypass;

    // 60 pan frames across the 2,000-node canvas
    const tPan0 = performance.now();
    for (let f = 0; f < 60; f++) {
      canvas.cam.x = -f * 45;
      canvas.cam.y = -f * 28;
      canvas.applyCamera();
    }
    panAvgMs = (performance.now() - tPan0) / 60;

    // 60 single-node drag frames (incremental incident-wire update vs legacy full renderWires)
    const dragNode = store.getNode("n_3"); // ribbon with 3 incoming wires
    const incident = [...store.getIncomingWires(dragNode.id), ...store.getOutgoingWires(dragNode.id)];
    const tDrag0 = performance.now();
    for (let f = 0; f < 60; f++) {
      dragNode.x += 2;
      dragNode.y += 1;
      const sz = canvas.getNodeSize(dragNode);
      canvas._nodeGrid.insert(dragNode.id, dragNode.x, dragNode.y, dragNode.x + sz.w, dragNode.y + sz.h);
      const el = canvas.nodeEls.get(dragNode.id);
      if (el) canvas._applyNodeTransform(el, dragNode.x, dragNode.y);
      for (let i = 0; i < incident.length; i++) canvas._updateSingleWireGeom(incident[i]);
      canvas._renderCanvas2d();
    }
    dragAvgMs = (performance.now() - tDrag0) / 60;

    // Legacy drag frame: O(W * N) node scans + recreating 3,500 SVG paths per mousemove frame
    const tLegDrag0 = performance.now();
    for (let f = 0; f < 5; f++) {
      for (let i = 0; i < W; i++) {
        const w = store.wires[i];
        const fn = store.nodes.find(n => n.id === w.from);
        const tn = store.nodes.find(n => n.id === w.to);
        const p = benchDom.doc.createElementNS("http://www.w3.org/2000/svg", "path");
        p.setAttribute("d", `M ${fn.x} ${fn.y} C ${fn.x + 80} ${fn.y}, ${tn.x - 80} ${tn.y}, ${tn.x} ${tn.y}`);
      }
    }
    legacyDragEstMs = (performance.now() - tLegDrag0) / 5;

    // 60 marquee box-selection frames via SpatialGrid
    const hitScratch = [];
    const tMarq0 = performance.now();
    for (let f = 0; f < 60; f++) {
      canvas._nodeGrid.queryRect(f * 30, f * 20, f * 30 + 900, f * 20 + 600, hitScratch);
    }
    marqueeAvgMs = (performance.now() - tMarq0) / 60;

    // Overview zoom-out (fit all 2,000 nodes + 3,500 wires in viewport)
    canvas.cam.scale = 0.14;
    canvas.cam.x = 20;
    canvas.cam.y = 20;
    benchDom.resetCounters();
    const tOver0 = performance.now();
    canvas.applyCamera();
    const overMs = performance.now() - tOver0;
    overviewStats = {
      overviewFrameMs: +overMs.toFixed(3),
      ...canvas.getPerfStats(),
      domReductionRatio: +(N / Math.max(1, canvas.nodeEls.size)).toFixed(1)
    };

    canvas.destroy();
  } finally {
    if (origDoc === undefined) delete globalThis.document; else globalThis.document = origDoc;
    if (origWin === undefined) delete globalThis.window; else globalThis.window = origWin;
    if (origRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = origRaf;
    if (origCancelRaf === undefined) delete globalThis.cancelAnimationFrame; else globalThis.cancelAnimationFrame = origCancelRaf;
  }

  // 3. Standalone layer compile with shared lookup (500 ribbon nodes)
  const ribbons = store.nodes.filter(n => n.type === "ribbon");
  const tLegComp0 = performance.now();
  for (let i = 0; i < ribbons.length; i++) compileStandaloneCurveNode(store.graph, ribbons[i]);
  const legCompileMs = performance.now() - tLegComp0;

  const tNewComp0 = performance.now();
  const sharedLookup = buildGraphLookup(store.graph);
  for (let i = 0; i < ribbons.length; i++) compileStandaloneCurveNode(store.graph, ribbons[i], sharedLookup);
  const newCompileMs = performance.now() - tNewComp0;

  // 4. alphaBlend 128x128 pixel art frame (typical 85% transparent, 12% opaque, 3% translucent)
  const pxLen = 128 * 128 * 4;
  const src = new Uint8ClampedArray(pxLen);
  const dstRef = new Uint8ClampedArray(pxLen);
  const dstOpt = new Uint8ClampedArray(pxLen);
  for (let i = 0; i < pxLen; i += 4) {
    const k = (i >> 2) % 100;
    if (k < 12) { src[i] = 240; src[i + 1] = 160; src[i + 2] = 64; src[i + 3] = 255; }
    else if (k < 15) { src[i] = 220; src[i + 1] = 90; src[i + 2] = 40; src[i + 3] = 128; }
    if (k % 7 === 0) { dstRef[i] = 40; dstRef[i + 1] = 80; dstRef[i + 2] = 180; dstRef[i + 3] = 200; }
  }
  dstOpt.set(dstRef);
  legacyAlphaBlend(dstRef, src, 1);
  alphaBlend(dstOpt, src, 1);
  let maxDiff = 0;
  for (let i = 0; i < pxLen; i++) maxDiff = Math.max(maxDiff, Math.abs(dstRef[i] - dstOpt[i]));

  const tLegBlend0 = performance.now();
  for (let r = 0; r < 200; r++) {
    dstRef.fill(0);
    legacyAlphaBlend(dstRef, src, 1);
  }
  const legBlendMs = performance.now() - tLegBlend0;

  const tNewBlend0 = performance.now();
  for (let r = 0; r < 200; r++) {
    dstOpt.fill(0);
    alphaBlend(dstOpt, src, 1);
  }
  const newBlendMs = performance.now() - tNewBlend0;

  return {
    graph: { nodes: N, wires: W },
    graphLookup: {
      verifiedEqual: legAcc === newAcc && legAcc === W,
      legacyMs: +legLookupMs.toFixed(3),
      optimizedMs: +newLookupMs.toFixed(3),
      speedupX: +(legLookupMs / Math.max(0.001, newLookupMs)).toFixed(1)
    },
    nodeDragFrame: {
      legacyMs: +legacyDragEstMs.toFixed(3),
      optimizedMs: +dragAvgMs.toFixed(3),
      speedupX: +(legacyDragEstMs / Math.max(0.001, dragAvgMs)).toFixed(1)
    },
    diffRebuild: {
      legacyMs: +legacyRebuildEstMs.toFixed(3),
      optimizedMs: +diffRebuildMs.toFixed(3),
      domCreatedOnSingleEdit: diffDomCreated,
      speedupX: +(legacyRebuildEstMs / Math.max(0.001, diffRebuildMs)).toFixed(1)
    },
    mountAndVirtualization: mountStats,
    panFrameAvgMs: +panAvgMs.toFixed(3),
    marqueeQueryAvgMs: +marqueeAvgMs.toFixed(4),
    overview2000Nodes: overviewStats,
    standaloneCompile500Ribbons: {
      legacyMs: +legCompileMs.toFixed(3),
      optimizedMs: +newCompileMs.toFixed(3),
      speedupX: +(legCompileMs / Math.max(0.001, newCompileMs)).toFixed(1)
    },
    alphaBlend200Frames: {
      maxPixelDiff: maxDiff,
      legacyMs: +legBlendMs.toFixed(3),
      optimizedMs: +newBlendMs.toFixed(3),
      speedupX: +(legBlendMs / Math.max(0.001, newBlendMs)).toFixed(1)
    }
  };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"))) {
  console.log(JSON.stringify(runCanvasBenchmark(), null, 2));
}
