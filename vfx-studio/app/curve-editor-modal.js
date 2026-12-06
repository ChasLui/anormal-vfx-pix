/**
 * Unified Multi-Layer Stage, Curve & Body Editor Overlay (V6.2)
 * Opens from ANY `stage`, `curve`, or `body` node.
 * - Bottom timeline displays ALL layers connected to the Stage simultaneously.
 * - Click any layer chip or timeline row to switch active layer without closing the modal.
 * - `curve` layers expose Bézier handles, Dual-Rail edges, Z-Split, and frame span.
 * - `body` layers expose a draggable target crosshair (offsetX, offsetY), scale, and trigger frame.
 */
import { ArcCurve } from "../sdk/core/bezier.js";
import { buildRibbon, edgesAt, ribbonOutline } from "../sdk/core/ribbon.js";
import { clamp, lerp } from "../sdk/core/math.js";
import { makeDefaultMotion } from "../sdk/core/vfx-file.js";
import { alphaBlend } from "./graph-canvas.js";
import { esc } from "./html.js";

const isRibbonNode = n => n && (n.type === "ribbon" || n.type === "curve");
const isMotionNode = n => n && (n.type === "body" || n.type === "projectile" || n.type === "emitter");

// @section ensure_motion | 确保图层节点持有合法的四点贝塞尔运动路径对象
function ensureMotion(layer) {
  layer.data = layer.data || {};
  if (!layer.data.motion || !Array.isArray(layer.data.motion.points) || layer.data.motion.points.length !== 4) {
    layer.data.motion = makeDefaultMotion(layer.type === "projectile" ? "projectile" : (layer.type === "emitter" ? "emitter" : "body"), false);
  }
  return layer.data.motion;
}

const SVG_NS = "http://www.w3.org/2000/svg";
// @section svg_el | 创建带属性集合的 SVG 矢量元素节点
function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

// @section curve_editor_modal_class | 多图层贝塞尔曲线定位与时间轴编辑弹窗控制器
export class CurveEditorModal {
  constructor(store, cb) {
    this.store = store;
    this.cb = cb; // { getRegistry, getRuntime, onLayerChanged, onCharUploaded, onCharReset, onAudition, onToast }

    this.backdrop = document.getElementById("curve-modal");
    this.tagEl = document.getElementById("cm-tag");
    this.nameInp = document.getElementById("cm-name");
    this.toolSeg = document.getElementById("cm-tool-seg");
    this.frameEl = document.getElementById("cm-stage-frame");
    this.canvas = document.getElementById("cm-canvas");
    this.ctx = this.canvas.getContext("2d");
    this.svg = document.getElementById("cm-svg");
    this.hintEl = document.getElementById("cm-stage-hint");
    this.layerBarEl = document.getElementById("cm-layer-bar");
    this.inspectorEl = document.getElementById("cm-inspector");
    this.rulerEl = document.getElementById("cm-ruler");
    this.tracksEl = document.getElementById("cm-layer-tracks");
    this.frameReadout = document.getElementById("cm-frame-readout");
    this.playbackModeSel = document.getElementById("cm-playback-mode");
    this.framesInp = document.getElementById("cm-frames");
    this.fpsSel = document.getElementById("cm-fps");
    this.playBtn = document.getElementById("cm-play");

    this.tool = "select";
    this.view = { char: true, onion: false, guides: true };
    this.drag = null;
    this.penDraft = null;
    this._tlDragCleanup = null;
    this._scratchBuf = null;
    this._scratchImg = null;
    this._lastStageFrame = -1;
    this._lastStageVer = -1;
    this._bind();
  }

  _cancelTimelineDrag() {
    if (this._tlDragCleanup) {
      const fn = this._tlDragCleanup;
      this._tlDragCleanup = null;
      fn();
    }
  }

  setStore(store) {
    this._cancelTimelineDrag();
    this.drag = null;
    this.penDraft = null;
    this.store = store;
    if (!store) this.backdrop.classList.add("hidden");
  }

  get isOpen() {
    return Boolean(this.store?.editingLayerNodeId);
  }

  get activeLayer() {
    return this.store?.editingLayerNodeId ? this.store.getNode(this.store.editingLayerNodeId) : null;
  }

  get stageLayers() {
    return this.store ? this.store.getLayerNodes() : [];
  }

  get previewNodeId() {
    return "__file_stage__";
  }

  _layerLabel(layer) {
    if (!layer) return "";
    if (isRibbonNode(layer)) return layer.data?.name || "条带容器";
    if (layer.type === "projectile") return layer.data?.name || "弹道飞行";
    if (layer.type === "beam") return layer.data?.name || "激光射线";
    if (layer.type === "emitter") return layer.data?.name || "循环状态";
    const def = this.cb.getRegistry().get("body", layer.data?.assetId);
    return def?.name || layer.data?.assetId || "主体特效";
  }

  open(focusLayerNodeId = null) {
    if (!this.store) return;
    const layers = this.store.getLayerNodes();
    this.store.editingLayerNodeId = focusLayerNodeId || layers[0]?.id || null;
    if (!this.store.editingLayerNodeId) return;

    this.tool = "select";
    this.backdrop.classList.remove("hidden");
    this._syncHeaderAndToolbar();
    this.renderLayerBar();
    this.renderInspector();
    this.renderTimeline();
    this.renderStage();
  }

  selectLayer(layerId) {
    this.store.editingLayerNodeId = layerId;
    this.tool = "select";
    this._syncHeaderAndToolbar();
    this.renderLayerBar();
    this.renderInspector();
    this.renderTimeline();
    this.renderStage();
  }

  close() {
    this._cancelTimelineDrag();
    this.drag = null;
    this.penDraft = null;
    if (this.store) this.store.editingLayerNodeId = null;
    this.backdrop.classList.add("hidden");
    this.store?.emit("graph");
  }

  _syncHeaderAndToolbar() {
    const al = this.activeLayer;
    const isRibbon = isRibbonNode(al);
    const isMotion = isMotionNode(al);
    const mEnabled = isMotion && (al.data?.motion?.enabled || al.data?.path === "curve");
    const kindLabels = { ribbon: "条带容器", curve: "条带容器", body: "主体特效", projectile: "弹道飞行", emitter: "循环状态", beam: "激光射线" };
    this.tagEl.textContent = `运动曲线编辑器 · ${kindLabels[al?.type] || "主图层"}`;
    this.nameInp.value = al ? this._layerLabel(al) : this.store.file.name;
    this.nameInp.disabled = !(isRibbon || al?.type === "projectile" || al?.type === "emitter");
    this.toolSeg.classList.toggle("hidden", !(isRibbon || mEnabled));
    const zBtn = this.toolSeg.querySelector("[data-tool='zsplit']");
    if (zBtn) zBtn.classList.toggle("hidden", !isRibbon);
    this.fpsSel.value = String(this.store.file.playback?.fps || 24);
    if (this.playbackModeSel) {
      const pm = this.store.file.playback?.mode || "oneshot";
      this.playbackModeSel.value = ["oneshot", "loop", "travel"].includes(pm) ? pm : "oneshot";
    }
    if (this.framesInp) {
      const pf = clamp(Math.round(this.store.file.playback?.frames || 20), 1, 240);
      this.framesInp.value = String(pf);
    }

    const rt = this.cb.getRuntime(this.previewNodeId);
    const hasChar = Boolean(rt?.charFrames?.length);
    document.querySelectorAll("#cm-tool-seg .seg-btn").forEach(b => b.classList.toggle("active", b.dataset.tool === this.tool));
    document.querySelectorAll("#cm-view-seg .seg-btn").forEach(b => {
      if (b.dataset.view === "char") {
        b.classList.toggle("hidden", !hasChar);
      } else {
        b.classList.remove("hidden");
      }
      b.classList.toggle("active", this.view[b.dataset.view]);
    });
    this.playBtn.textContent = this.cb.isPlaying() ? "暂停" : "播放";
  }

  _bind() {
    document.getElementById("cm-btn-close").addEventListener("click", () => this.close());
    this.nameInp.addEventListener("change", () => {
      const al = this.activeLayer;
      if (!al || (!isRibbonNode(al) && al.type !== "projectile" && al.type !== "emitter")) return;
      this.store.pushHistory();
      al.data = al.data || {};
      al.data.name = this.nameInp.value.trim() || "主图层";
      this.cb.onLayerChanged(this.previewNodeId, true);
      this.renderLayerBar();
      this.renderTimeline();
    });
    this.playbackModeSel?.addEventListener("change", () => {
      if (!this.store) return;
      const mode = this.playbackModeSel.value;
      this.store.pushHistory();
      this.store.file.playback = { fps: 24, frames: 20, ...(this.store.file.playback || {}), mode };
      this.cb.onLayerChanged(this.previewNodeId, true);
    });
    this.framesInp?.addEventListener("change", () => {
      if (!this.store) return;
      const frames = clamp(Math.round(parseInt(this.framesInp.value, 10) || 20), 1, 240);
      this.framesInp.value = String(frames);
      this.store.pushHistory();
      this.store.file.playback = { fps: 24, mode: "oneshot", ...(this.store.file.playback || {}), frames };
      this.cb.onLayerChanged(this.previewNodeId, true);
      this.renderTimeline();
      this.renderStage();
    });
    this.fpsSel.addEventListener("change", () => {
      if (!this.store) return;
      const fps = parseInt(this.fpsSel.value, 10) || 24;
      this.store.pushHistory();
      this.store.file.playback = this.store.file.playback || { fps: 24, frames: 20 };
      this.store.file.playback.fps = fps;
      this.cb.onLayerChanged(this.previewNodeId, true);
      this.renderTimeline();
    });
    this.playBtn.addEventListener("click", () => {
      this.cb.togglePlaying();
      this._syncHeaderAndToolbar();
    });
    document.getElementById("cm-prev").addEventListener("click", () => this._step(-1));
    document.getElementById("cm-next").addEventListener("click", () => this._step(1));
    document.getElementById("cm-audition").addEventListener("click", () => {
      if (this.previewNodeId) this.cb.onAudition(this.previewNodeId);
    });

    document.querySelectorAll("#cm-tool-seg .seg-btn").forEach(b => b.addEventListener("click", () => {
      this.tool = b.dataset.tool; this._syncHeaderAndToolbar(); this.renderOverlay();
    }));
    document.querySelectorAll("#cm-view-seg .seg-btn").forEach(b => b.addEventListener("click", () => {
      this.view[b.dataset.view] = !this.view[b.dataset.view]; this._syncHeaderAndToolbar(); this.renderStage();
    }));

    this.svg.addEventListener("pointerdown", e => this._onDown(e));
    window.addEventListener("pointermove", e => this._onMove(e));
    window.addEventListener("pointerup", () => this._onUp());
    window.addEventListener("pointercancel", () => this._onUp());
    window.addEventListener("blur", () => this._onUp());
    window.addEventListener("keydown", e => {
      if (e.defaultPrevented || !this.isOpen) return;
      if (document.querySelector(".aic-backdrop:not(.hidden)")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (this.drag || this.penDraft) {
          this.drag = null;
          this.penDraft = null;
          this.renderOverlay();
        } else {
          this.close();
        }
      }
    });
  }

  _step(delta) {
    const pid = this.previewNodeId;
    if (!pid) return;
    this.cb.setPlaying(false);
    this._syncHeaderAndToolbar();
    const rt = this.cb.getRuntime(pid);
    if (!rt?.render) return;
    const N = rt.render.frameCount;
    rt.frame = (rt.frame + delta + N) % N;
    this.renderStage();
    this.renderTimeline();
  }

  _clientToStage(cx, cy) {
    const r = this.frameEl.getBoundingClientRect();
    const W = 128, H = 128;
    return [clamp(((cx - r.left) / r.width) * W, 1, W - 1), clamp(((cy - r.top) / r.height) * H, 1, H - 1)];
  }

  _onDown(e) {
    const al = this.activeLayer;
    if (!al) return;
    const [sx, sy] = this._clientToStage(e.clientX, e.clientY);

    const h = e.target.closest("[data-handle]");
    if (h && this.tool === "select") {
      e.stopPropagation();
      this.store.pushHistory();
      const track = h.dataset.track, idx = Number(h.dataset.handle);
      if (track === "motion" && isMotionNode(al)) {
        const m = ensureMotion(al);
        this.drag = { kind: "motionHandle", idx, orig: m.points.map(p => [...p]) };
        return;
      }
      if (isRibbonNode(al)) {
        this.drag = { kind: "handle", track, idx, orig: al.data.geometry[track].map(p => [...p]) };
        return;
      }
    }

    if (al.type === "body" && e.target.closest("[data-body-target]")) {
      e.stopPropagation();
      this.store.pushHistory();
      al.data = al.data || {};
      this.drag = { kind: "bodyTarget" };
      return;
    }

    if (this.tool === "zsplit" && isRibbonNode(al)) {
      this.store.pushHistory();
      const arc = new ArcCurve(al.data.geometry.center);
      const hit = arc.nearest(sx, sy);
      al.data.zSplit = al.data.zSplit || { enabled: true, at: 0.5, backFirst: true };
      al.data.zSplit.enabled = true;
      al.data.zSplit.at = Number(clamp(hit.s, 0.05, 0.95).toFixed(2));
      this.cb.onLayerChanged(this.previewNodeId, true);
      this.renderInspector();
      this.cb.onToast(`已更新前后穿插切点：${Math.round(al.data.zSplit.at * 100)}%`);
      return;
    }

    if (this.tool === "pen" && (isRibbonNode(al) || (isMotionNode(al) && (al.data?.motion?.enabled || al.data?.path === "curve")))) {
      this.store.pushHistory();
      this.penDraft = { p0: [sx, sy], p1: [sx, sy] };
      this.drag = { kind: "pen" };
      this.renderOverlay();
    }
  }

  _onMove(e) {
    if (!this.isOpen) return;
    const al = this.activeLayer;
    if (!this.drag || !al) return;
    const [sx, sy] = this._clientToStage(e.clientX, e.clientY);

    if (this.drag.kind === "bodyTarget" && al.type === "body") {
      const W = 128, H = 128;
      al.data.offsetX = Math.round(clamp(sx - W * 0.5, -60, 60));
      al.data.offsetY = Math.round(clamp(sy - H * 0.5, -60, 60));
      this.cb.onLayerChanged(this.previewNodeId, false);
      this.renderInspector();
      this.renderStage();
      return;
    }

    if (this.drag.kind === "motionHandle" && isMotionNode(al)) {
      const { idx, orig } = this.drag;
      const pts = ensureMotion(al).points;
      const dx = sx - orig[idx][0], dy = sy - orig[idx][1];
      pts[idx] = [Number(sx.toFixed(1)), Number(sy.toFixed(1))];
      if (idx === 0) pts[1] = [Number((orig[1][0] + dx).toFixed(1)), Number((orig[1][1] + dy).toFixed(1))];
      if (idx === 3) pts[2] = [Number((orig[2][0] + dx).toFixed(1)), Number((orig[2][1] + dy).toFixed(1))];
      this.cb.onLayerChanged(this.previewNodeId, false);
      this.renderStage();
      return;
    }

    if (this.drag.kind === "handle" && isRibbonNode(al)) {
      const { track, idx, orig } = this.drag;
      const pts = al.data.geometry[track];
      const dx = sx - orig[idx][0], dy = sy - orig[idx][1];
      pts[idx] = [Number(sx.toFixed(1)), Number(sy.toFixed(1))];
      if (idx === 0) pts[1] = [Number((orig[1][0] + dx).toFixed(1)), Number((orig[1][1] + dy).toFixed(1))];
      if (idx === 3) pts[2] = [Number((orig[2][0] + dx).toFixed(1)), Number((orig[2][1] + dy).toFixed(1))];
      this.cb.onLayerChanged(this.previewNodeId, false);
      this.renderStage();
    } else if (this.drag.kind === "pen" && this.penDraft) {
      this.penDraft.p1 = [sx, sy];
      this.renderOverlay();
    }
  }

  _onUp() {
    if (!this.isOpen) {
      this.drag = null;
      this.penDraft = null;
      return;
    }
    const al = this.activeLayer;
    if (!this.drag || !al) {
      this.drag = null;
      this.penDraft = null;
      return;
    }
    if (this.drag.kind === "bodyTarget" || this.drag.kind === "motionHandle" || this.drag.kind === "handle") {
      this.cb.onLayerChanged(this.previewNodeId, true);
    } else if (this.drag.kind === "pen" && this.penDraft) {
      const { p0, p1 } = this.penDraft;
      this.penDraft = null;
      const dist = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
      if (dist >= 10) {
        const mx = (p0[0] + p1[0]) / 2, my = (p0[1] + p1[1]) / 2;
        const nx = -(p1[1] - p0[1]) / dist, ny = (p1[0] - p0[0]) / dist;
        const bow = dist * 0.35;
        const r = p => [Number(p[0].toFixed(1)), Number(p[1].toFixed(1))];
        const pts = [
          r(p0),
          r([lerp(p0[0], mx, 0.55) + nx * bow, lerp(p0[1], my, 0.55) + ny * bow]),
          r([lerp(p1[0], mx, 0.55) + nx * bow, lerp(p1[1], my, 0.55) + ny * bow]),
          r(p1)
        ];
        if (isRibbonNode(al)) {
          al.data.geometry.center = pts;
          al.data.geometry.inner = pts.map(p => r([p[0] - nx * 10, p[1] - ny * 10]));
        } else if (isMotionNode(al)) {
          const m = ensureMotion(al);
          m.enabled = true;
          m.points = pts;
          if (al.type === "projectile") al.data.path = "curve";
        }
        this.tool = "select";
        this._syncHeaderAndToolbar();
        this.cb.onLayerChanged(this.previewNodeId, true);
        this.renderStage();
      }
    }
    this.drag = null;
  }

  renderLayerBar() {
    const layers = this.stageLayers;
    this.layerBarEl.innerHTML = "";
    if (!layers.length) {
      this.layerBarEl.innerHTML = `<span style="font-size:11px;color:var(--text-dim)">当前舞台尚未接入任何曲线或离体层</span>`;
      return;
    }
    for (const layer of layers) {
      const btn = document.createElement("button");
      btn.type = "button";
      const isAct = layer.id === this.store.editingLayerNodeId;
      btn.className = `cm-layer-chip ${layer.type === "body" ? "body-chip" : ""} ${isAct ? "active" : ""} ${layer.bypass ? "bypassed" : ""}`;
      btn.innerHTML = `<i class="cm-layer-dot"></i><span>${esc(this._layerLabel(layer))}</span>`;
      btn.addEventListener("click", () => this.selectLayer(layer.id));
      this.layerBarEl.appendChild(btn);
    }
  }

  renderStage(force = true) {
    const pid = this.previewNodeId;
    if (!pid) return;
    const rt = this.cb.getRuntime(pid);
    if (!rt?.render || !rt.render.frameCount) return;
    const { width: W, height: H, frameCount: N } = rt.render;
    const f = clamp(rt.frame, 0, N - 1);
    const frame = rt.render.frames?.[f];
    if (!frame) return;
    if (!force && this._lastStageFrame === f && this._lastStageVer === rt.version) return;
    this._lastStageFrame = f;
    this._lastStageVer = rt.version;

    if (!this._scratchBuf || this._scratchBuf.length !== W * H * 4) {
      this._scratchBuf = new Uint8ClampedArray(W * H * 4);
      this._scratchImg = new ImageData(this._scratchBuf, W, H);
    }
    const out = this._scratchBuf;
    out.fill(0);
    const hasChar = Boolean(rt.charFrames?.length);
    const charAt = fi => rt.charFrames[clamp(Math.floor((fi / N) * rt.charFrames.length), 0, rt.charFrames.length - 1)];

    if (this.view.onion) {
      if (f > 0 && rt.render.frames[f - 1]) {
        if (this.view.char && hasChar) alphaBlend(out, charAt(f - 1), 0.16);
        if (rt.render.frames[f - 1].front) alphaBlend(out, rt.render.frames[f - 1].front, 0.22);
      }
      if (f < N - 1 && rt.render.frames[f + 1]) {
        if (this.view.char && hasChar) alphaBlend(out, charAt(f + 1), 0.12);
        if (rt.render.frames[f + 1].front) alphaBlend(out, rt.render.frames[f + 1].front, 0.14);
      }
    }
    if (frame.back) alphaBlend(out, frame.back, 1);
    if (this.view.char && hasChar) alphaBlend(out, charAt(f), 1);
    if (frame.front) alphaBlend(out, frame.front, 1);
    this.ctx.putImageData(this._scratchImg, 0, 0);
    this.frameReadout.textContent = `帧 ${String(f + 1).padStart(2, "0")} / ${String(N).padStart(2, "0")}`;
    if (force) this.renderOverlay();
  }

  /**
   * Lightweight playback tick inside modal: zero DOM destruction/recreation!
   * Only updates canvas if frame changed, toggles active ruler cell, and moves playhead CSS.
   */
  tickPlayback() {
    const pid = this.previewNodeId;
    if (!pid) return;
    const rt = this.cb.getRuntime(pid);
    if (!rt?.render) return;
    const N = rt.render.frameCount;
    const f = clamp(rt.frame, 0, N - 1);
    if (this._lastStageFrame === f && this._lastStageVer === rt.version) return;
    this.renderStage(false);
    const pct = `${((f + 0.5) / N) * 100}%`;
    this.tracksEl.querySelectorAll(".tl-playhead").forEach(ph => { ph.style.left = pct; });
    const cells = this.rulerEl.querySelectorAll(".tl-cell");
    for (let i = 0; i < cells.length; i++) cells[i].classList.toggle("current", i === f);
  }

  renderOverlay() {
    this.svg.innerHTML = "";
    const al = this.activeLayer;
    if (!al) {
      this.hintEl.textContent = "在右侧或下方时间轴点击任意图层即可进入编辑";
      return;
    }

    // Subtle reference guides for sibling ribbon layers
    if (this.view.guides) {
      const toPath = pts => pts.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(2)} ${p[1].toFixed(2)}`).join(" ");
      for (const layer of this.stageLayers) {
        if (layer.id === al.id || !isRibbonNode(layer) || layer.bypass) continue;
        const rb = buildRibbon(layer.data.geometry);
        const { outer } = ribbonOutline(rb, 32);
        this.svg.appendChild(svgEl("path", {
          d: toPath(outer), fill: "none",
          stroke: "rgba(255,255,255,0.16)", "stroke-width": 0.45, "stroke-dasharray": "1.5 1.5"
        }));
      }
    }

    if (isMotionNode(al)) {
      const m = ensureMotion(al);
      const mActive = Boolean(m.enabled || al.data?.path === "curve");
      if (this.penDraft) {
        const { p0, p1 } = this.penDraft;
        this.svg.appendChild(svgEl("line", { x1: p0[0], y1: p0[1], x2: p1[0], y2: p1[1], stroke: "#f59e0b", "stroke-width": 0.7, "stroke-dasharray": "2 1.5" }));
        this.svg.appendChild(svgEl("circle", { cx: p0[0], cy: p0[1], r: 1.8, fill: "#f59e0b" }));
        this.svg.appendChild(svgEl("circle", { cx: p1[0], cy: p1[1], r: 1.8, fill: "#eceef2" }));
      }
      if (mActive) {
        this.hintEl.textContent = this.tool === "pen"
          ? "按住从起点拖向终点，一键重绘当前图层的贝塞尔运动路径"
          : "拖动端点与手柄编辑运动曲线；实时预览该图层沿路径的运动效果";
        if (!this.view.guides) return;
        const arc = new ArcCurve(m.points);
        const samples = [];
        for (let i = 0; i <= 48; i++) {
          const p = arc.at(i / 48);
          samples.push([p.x, p.y]);
        }
        const pathD = samples.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(2)} ${p[1].toFixed(2)}`).join(" ");
        const color = al.type === "projectile" ? "#f59e0b" : (al.type === "emitter" ? "#58d6ff" : "#86d3b2");
        this.svg.appendChild(svgEl("path", { d: pathD, fill: "none", stroke: color, "stroke-width": 0.75 }));
        for (const s of [0.25, 0.55, 0.85]) {
          const p = arc.at(s);
          const ang = Math.atan2(p.ty, p.tx);
          const sz = 2.4;
          const pA = [p.x - Math.cos(ang - 0.55) * sz, p.y - Math.sin(ang - 0.55) * sz];
          const pB = [p.x - Math.cos(ang + 0.55) * sz, p.y - Math.sin(ang + 0.55) * sz];
          this.svg.appendChild(svgEl("path", {
            d: `M${pA[0].toFixed(2)} ${pA[1].toFixed(2)} L${p.x.toFixed(2)} ${p.y.toFixed(2)} L${pB[0].toFixed(2)} ${pB[1].toFixed(2)}`,
            fill: "none", stroke: "#eceef2", "stroke-width": 0.55, "stroke-linecap": "round"
          }));
        }
        const pts = m.points;
        this.svg.appendChild(svgEl("line", { x1: pts[0][0], y1: pts[0][1], x2: pts[1][0], y2: pts[1][1], stroke: "rgba(255,255,255,0.28)", "stroke-width": 0.45 }));
        this.svg.appendChild(svgEl("line", { x1: pts[3][0], y1: pts[3][1], x2: pts[2][0], y2: pts[2][1], stroke: "rgba(255,255,255,0.28)", "stroke-width": 0.45 }));
        pts.forEach((p, idx) => {
          const isEnd = idx === 0 || idx === 3;
          this.svg.appendChild(svgEl("circle", {
            cx: p[0], cy: p[1], r: isEnd ? 2.2 : 1.6,
            fill: isEnd ? (idx === 0 ? "#eceef2" : color) : "#0b0c0f",
            stroke: color, "stroke-width": 0.65, style: "cursor: grab;",
            "data-handle": idx, "data-track": "motion"
          }));
        });
        return;
      }

      if (al.type === "body") {
        this.hintEl.textContent = "拖动绿色靶心调整定点落点，或在右侧开启「运动曲线」让主体沿路径移动";
        if (!this.view.guides) return;
        const W = 128, H = 128;
        const ox = al.data?.offsetX ?? 0, oy = al.data?.offsetY ?? 0, sc = al.data?.scale ?? 1;
        const cx = W * 0.5 + ox, cy = H * 0.5 + oy;
        const g = svgEl("g", { "data-body-target": "1", style: "cursor: grab;" });
        g.appendChild(svgEl("circle", { cx, cy, r: clamp(16 * sc, 5, 42), fill: "rgba(134, 211, 178, 0.08)", stroke: "rgba(134, 211, 178, 0.72)", "stroke-width": 0.65, "stroke-dasharray": "2 1.5" }));
        g.appendChild(svgEl("line", { x1: cx - 5.5, y1: cy, x2: cx + 5.5, y2: cy, stroke: "#86d3b2", "stroke-width": 0.75 }));
        g.appendChild(svgEl("line", { x1: cx, y1: cy - 5.5, x2: cx, y2: cy + 5.5, stroke: "#86d3b2", "stroke-width": 0.75 }));
        g.appendChild(svgEl("circle", { cx, cy, r: 2.2, fill: "#eceef2", stroke: "#86d3b2", "stroke-width": 0.7 }));
        this.svg.appendChild(g);
      } else {
        this.hintEl.textContent = "在右侧开启「运动曲线」即可为当前图层自定义贝塞尔路径";
      }
      return;
    }

    if (!isRibbonNode(al)) return;

    const hints = {
      select: "拖动端点与手柄编辑当前曲线；点击右侧图层芯片或下方时间轴可无缝切换其他图层",
      pen: "按住从起点拖向终点，沿角色挥刀轨迹重新绘制贝塞尔路径",
      zsplit: "点击曲线任意位置设置角色前/后遮挡切点"
    };
    this.hintEl.textContent = hints[this.tool] || "";
    if (!this.view.guides && !this.penDraft) return;

    if (this.penDraft) {
      const { p0, p1 } = this.penDraft;
      this.svg.appendChild(svgEl("line", { x1: p0[0], y1: p0[1], x2: p1[0], y2: p1[1], stroke: "#5e9eff", "stroke-width": 0.7, "stroke-dasharray": "2 1.5" }));
      this.svg.appendChild(svgEl("circle", { cx: p0[0], cy: p0[1], r: 1.8, fill: "#5e9eff" }));
      this.svg.appendChild(svgEl("circle", { cx: p1[0], cy: p1[1], r: 1.8, fill: "#eceef2" }));
    }

    const geom = al.data.geometry;
    const rb = buildRibbon(geom);
    const { outer, inner } = ribbonOutline(rb, 48);
    const toPath = pts => pts.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(2)} ${p[1].toFixed(2)}`).join(" ");

    this.svg.appendChild(svgEl("path", { d: toPath(outer), fill: "none", stroke: "rgba(94, 158, 255, 0.85)", "stroke-width": 0.65 }));
    this.svg.appendChild(svgEl("path", { d: toPath(inner), fill: "none", stroke: "rgba(236, 238, 242, 0.42)", "stroke-width": 0.55, "stroke-dasharray": "1.6 1.4" }));

    for (const s of [0.22, 0.52, 0.82]) {
      const e = edgesAt(rb, s, 1);
      const ang = Math.atan2(e.ty, e.tx);
      const ax = e.ox, ay = e.oy, sz = 2.4;
      const pA = [ax - Math.cos(ang - 0.55) * sz, ay - Math.sin(ang - 0.55) * sz];
      const pB = [ax - Math.cos(ang + 0.55) * sz, ay - Math.sin(ang + 0.55) * sz];
      this.svg.appendChild(svgEl("path", {
        d: `M${pA[0].toFixed(2)} ${pA[1].toFixed(2)} L${ax.toFixed(2)} ${ay.toFixed(2)} L${pB[0].toFixed(2)} ${pB[1].toFixed(2)}`,
        fill: "none", stroke: "rgba(236,238,242,0.85)", "stroke-width": 0.55, "stroke-linecap": "round"
      }));
    }

    if (al.data.zSplit?.enabled) {
      const zp = rb.outer.at(al.data.zSplit.at);
      this.svg.appendChild(svgEl("rect", {
        x: zp.x - 1.9, y: zp.y - 1.9, width: 3.8, height: 3.8,
        transform: `rotate(45 ${zp.x} ${zp.y})`, fill: "#eceef2", stroke: "#0b0c0f", "stroke-width": 0.6
      }));
    }

    const drawTrack = (pts, track, color) => {
      this.svg.appendChild(svgEl("line", { x1: pts[0][0], y1: pts[0][1], x2: pts[1][0], y2: pts[1][1], stroke: "rgba(255,255,255,0.28)", "stroke-width": 0.45 }));
      this.svg.appendChild(svgEl("line", { x1: pts[3][0], y1: pts[3][1], x2: pts[2][0], y2: pts[2][1], stroke: "rgba(255,255,255,0.28)", "stroke-width": 0.45 }));
      pts.forEach((p, idx) => {
        const isEnd = idx === 0 || idx === 3;
        this.svg.appendChild(svgEl("circle", {
          cx: p[0], cy: p[1], r: isEnd ? 2.1 : 1.55,
          fill: isEnd ? (idx === 0 ? "#eceef2" : color) : "#0b0c0f",
          stroke: color, "stroke-width": 0.65, style: "cursor: grab;",
          "data-handle": idx, "data-track": track
        }));
      });
    };
    drawTrack(geom.center, "center", "#5e9eff");
    if (geom.mode === "dual" && geom.inner) drawTrack(geom.inner, "inner", "#b8c0d0");
  }

  renderInspector() {
    const al = this.activeLayer;
    this.inspectorEl.innerHTML = "";

    if (isRibbonNode(al)) {
      al.data = al.data || {};
      const g = al.data.geometry;
      if (!g) return;
      al.data.zSplit = al.data.zSplit || { enabled: false, at: 0.42, backFirst: true };
      const z = al.data.zSplit;
      const sec1 = document.createElement("div");
      sec1.className = "sec";
      sec1.innerHTML = `
        <div class="sec-title">曲线与非对称断面</div>
        <div class="toggle-row">
          <span>轨道模式</span>
          <div class="switch">
            <button type="button" data-mode="center" class="${g.mode === "center" ? "active" : ""}">单轨</button>
            <button type="button" data-mode="dual" class="${g.mode === "dual" ? "active" : ""}">双轨透视</button>
          </div>
        </div>
        <div class="toggle-row">
          <span>外刃朝向</span>
          <div class="switch">
            <button type="button" data-flip="1" class="${g.flip ? "active" : ""}">外侧</button>
            <button type="button" data-flip="0" class="${!g.flip ? "active" : ""}">反转</button>
          </div>
        </div>
      `;
      sec1.querySelectorAll("[data-mode]").forEach(b => b.addEventListener("click", () => { this.store.pushHistory(); g.mode = b.dataset.mode; this.cb.onLayerChanged(this.previewNodeId, true); this.renderInspector(); this.renderStage(); }));
      sec1.querySelectorAll("[data-flip]").forEach(b => b.addEventListener("click", () => { this.store.pushHistory(); g.flip = b.dataset.flip === "1"; this.cb.onLayerChanged(this.previewNodeId, true); this.renderInspector(); this.renderStage(); }));

      const sliders = [
        { label: "峰宽 (px)", min: 3, max: 32, step: 1, val: g.width.peak, set: v => { g.width.peak = v; } },
        { label: "峰位", min: 0.15, max: 0.85, step: 0.05, val: g.width.peakAt, set: v => { g.width.peakAt = v; } },
        { label: "起点宽比", min: 0, max: 0.8, step: 0.05, val: g.width.start, set: v => { g.width.start = v; } },
        { label: "终点宽比", min: 0, max: 0.8, step: 0.05, val: g.width.end, set: v => { g.width.end = v; } },
        { label: "外刃偏置", min: 0.05, max: 0.95, step: 0.05, val: g.bias, set: v => { g.bias = v; } }
      ];
      for (const s of sliders) {
        const row = document.createElement("div");
        row.className = "field-row";
        row.innerHTML = `<div class="field-top"><span>${esc(s.label)}</span><span>${esc(s.val)}</span></div><input type="range" min="${esc(s.min)}" max="${esc(s.max)}" step="${esc(s.step)}" value="${esc(s.val)}" />`;
        const sp = row.querySelector(".field-top span:last-child");
        const inp = row.querySelector("input");
        inp.addEventListener("pointerdown", () => this.store.pushHistory());
        inp.addEventListener("input", e => {
          const v = parseFloat(e.target.value); s.set(v); sp.textContent = v;
          this.cb.onLayerChanged(this.previewNodeId, false); this.renderStage();
        });
        inp.addEventListener("change", () => this.cb.onLayerChanged(this.previewNodeId, true));
        sec1.appendChild(row);
      }
      this.inspectorEl.appendChild(sec1);

      const sec2 = document.createElement("div");
      sec2.className = "sec";
      sec2.innerHTML = `
        <div class="sec-title">前后层遮挡 (环身深度)</div>
        <div class="toggle-row">
          <span>启用前后分层</span>
          <div class="switch">
            <button type="button" data-zen="0" class="${!z.enabled ? "active" : ""}">关闭</button>
            <button type="button" data-zen="1" class="${z.enabled ? "active" : ""}">开启</button>
          </div>
        </div>
      `;
      sec2.querySelectorAll("[data-zen]").forEach(b => b.addEventListener("click", () => { this.store.pushHistory(); z.enabled = b.dataset.zen === "1"; this.cb.onLayerChanged(this.previewNodeId, true); this.renderInspector(); this.renderStage(); }));
      if (z.enabled) {
        const zr = document.createElement("div");
        zr.className = "field-row";
        zr.innerHTML = `<div class="field-top"><span>穿插切点</span><span>${Math.round(z.at * 100)}%</span></div><input type="range" min="0.05" max="0.95" step="0.01" value="${esc(z.at)}" />`;
        const zsp = zr.querySelector(".field-top span:last-child");
        const zinp = zr.querySelector("input");
        zinp.addEventListener("pointerdown", () => this.store.pushHistory());
        zinp.addEventListener("input", e => {
          z.at = parseFloat(e.target.value); zsp.textContent = `${Math.round(z.at * 100)}%`;
          this.cb.onLayerChanged(this.previewNodeId, false); this.renderStage();
        });
        zinp.addEventListener("change", () => this.cb.onLayerChanged(this.previewNodeId, true));
        sec2.appendChild(zr);
      }
      this.inspectorEl.appendChild(sec2);
    } else if (isMotionNode(al)) {
      const m = ensureMotion(al);
      const mOn = Boolean(m.enabled || al.data?.path === "curve");
      const secM = document.createElement("div");
      secM.className = "sec";
      const easingOpts = [
        ["linear", "匀速"], ["accel", "加速"], ["easeOut", "缓出"], ["easeInOut", "缓入缓出"]
      ].map(([v, l]) => `<option value="${v}" ${(m.easing || "linear") === v ? "selected" : ""}>${l}</option>`).join("");
      secM.innerHTML = `
        <div class="sec-title">内置运动曲线 (Motion Path)</div>
        <div class="toggle-row">
          <span>应用运动曲线</span>
          <div class="switch">
            <button type="button" data-men="0" class="${!mOn ? "active" : ""}">关闭</button>
            <button type="button" data-men="1" class="${mOn ? "active" : ""}">开启</button>
          </div>
        </div>
        <div class="field-row" style="margin-top:6px;">
          <div class="field-top"><span>速度缓动</span></div>
          <select class="gn-select" id="cm-motion-easing">${easingOpts}</select>
        </div>
        <div class="pb-row" style="margin-top:6px;">
          <button type="button" class="tbtn sm" id="cm-motion-reset" style="flex:1;justify-content:center;">重置默认曲线</button>
        </div>
      `;
      secM.querySelectorAll("[data-men]").forEach(b => b.addEventListener("click", () => {
        this.store.pushHistory();
        const en = b.dataset.men === "1";
        m.enabled = en;
        if (al.type === "projectile") al.data.path = en ? "curve" : "arc";
        this._syncHeaderAndToolbar();
        this.cb.onLayerChanged(this.previewNodeId, true);
        this.renderInspector();
        this.renderStage();
      }));
      secM.querySelector("#cm-motion-easing").addEventListener("change", e => {
        this.store.pushHistory();
        m.easing = e.target.value;
        this.cb.onLayerChanged(this.previewNodeId, true);
        this.renderStage();
      });
      secM.querySelector("#cm-motion-reset").addEventListener("click", () => {
        this.store.pushHistory();
        const def = makeDefaultMotion(al.type === "projectile" ? "projectile" : (al.type === "emitter" ? "emitter" : "body"), mOn);
        m.points = def.points;
        m.easing = def.easing;
        this.cb.onLayerChanged(this.previewNodeId, true);
        this.renderInspector();
        this.renderStage();
      });
      this.inspectorEl.appendChild(secM);

      if (al.type === "body") {
        al.data = al.data || { frameStart: 0, offsetX: 0, offsetY: 0, scale: 1 };
        const bd = al.data;
        const maxF = Math.max(19, (this.store.file.playback?.frames || 20) - 1);
        const secB = document.createElement("div");
        secB.className = "sec";
        secB.innerHTML = `
          <div class="sec-title">主体特效空间变换</div>
          <div class="pb-row" style="justify-content:space-between;">
            <span style="font-size:11px;color:var(--text-muted)">${mOn ? "叠加在运动曲线上的微调偏移" : "可直接拖动左侧画布靶心定位"}</span>
            <button type="button" class="tbtn sm" id="cm-body-reset">归零居中</button>
          </div>
        `;
        secB.querySelector("#cm-body-reset").addEventListener("click", () => {
          this.store.pushHistory();
          bd.offsetX = 0; bd.offsetY = 0; bd.scale = 1;
          this.cb.onLayerChanged(this.previewNodeId, true);
          this.renderInspector(); this.renderStage();
        });

        const bodySliders = [
          { label: "X 偏移 (px)", min: -60, max: 60, step: 1, val: bd.offsetX ?? 0, set: v => { bd.offsetX = v; } },
          { label: "Y 偏移 (px)", min: -60, max: 60, step: 1, val: bd.offsetY ?? 0, set: v => { bd.offsetY = v; } },
          { label: "缩放倍率", min: 0.3, max: 1.8, step: 0.05, val: bd.scale ?? 1, set: v => { bd.scale = v; } },
          { label: "触发起始帧", min: 0, max: maxF, step: 1, val: bd.frameStart ?? 0, set: v => { bd.frameStart = v; } }
        ];
        for (const s of bodySliders) {
          const row = document.createElement("div");
          row.className = "field-row";
          row.innerHTML = `<div class="field-top"><span>${esc(s.label)}</span><span>${esc(s.val)}</span></div><input type="range" min="${esc(s.min)}" max="${esc(s.max)}" step="${esc(s.step)}" value="${esc(s.val)}" />`;
          const sp = row.querySelector(".field-top span:last-child");
          const inp = row.querySelector("input");
          inp.addEventListener("pointerdown", () => this.store.pushHistory());
          inp.addEventListener("input", e => {
            const v = parseFloat(e.target.value); s.set(v); sp.textContent = v;
            this.cb.onLayerChanged(this.previewNodeId, false);
            this.renderStage(); this.renderTimeline();
          });
          inp.addEventListener("change", () => this.cb.onLayerChanged(this.previewNodeId, true));
          secB.appendChild(row);
        }
        this.inspectorEl.appendChild(secB);
      }
    }
  }

  renderTimeline() {
    const pid = this.previewNodeId;
    if (!pid) return;
    const rt = this.cb.getRuntime(pid);
    if (!rt?.render) return;
    const N = rt.render.frameCount;
    const fCur = clamp(rt.frame, 0, N - 1);

    this.rulerEl.innerHTML = `<span class="tl-row-label">舞台帧序</span><div class="tl-ruler-cells" style="grid-template-columns:repeat(${N},1fr)"></div>`;
    const wrap = this.rulerEl.querySelector(".tl-ruler-cells");
    for (let f = 0; f < N; f++) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `tl-cell ${f === fCur ? "current" : ""}`;
      b.textContent = f % 2 === 0 || N <= 16 ? String(f).padStart(2, "0") : "·";
      b.addEventListener("click", () => { rt.frame = f; this.renderStage(); this.renderTimeline(); });
      wrap.appendChild(b);
    }

    this.tracksEl.innerHTML = "";
    const reg = this.cb.getRegistry();
    for (const layer of this.stageLayers) {
      const isAct = layer.id === this.store.editingLayerNodeId;
      const row = document.createElement("div");
      row.className = `tl-row ${isAct ? "active-layer" : ""} ${layer.bypass ? "bypassed" : ""}`;
      row.innerHTML = `<span class="tl-row-label" title="${esc(this._layerLabel(layer))}">${esc(this._layerLabel(layer))}</span><div class="tl-bar-track"></div>`;
      row.addEventListener("click", () => { if (!isAct) this.selectLayer(layer.id); });

      const track = row.querySelector(".tl-bar-track");
      const ph = document.createElement("div");
      ph.className = "tl-playhead";
      ph.style.left = `${((fCur + 0.5) / N) * 100}%`;

      if (isRibbonNode(layer)) {
        const d = layer.data;
        const span = document.createElement("div");
        span.className = "tl-span";
        span.style.left = `${(d.frameStart / N) * 100}%`;
        span.style.width = `${((d.frameEnd - d.frameStart + 1) / N) * 100}%`;
        span.innerHTML = `<div class="tl-handle left"></div><div class="tl-handle right"></div>`;

        const peak = document.createElement("div");
        peak.className = "tl-peak";
        peak.style.left = `${((d.peakFrame + 0.5) / N) * 100}%`;

        const startDrag = (mode, se) => {
          se.stopPropagation();
          if (!isAct) this.selectLayer(layer.id);
          this.store.pushHistory();
          const rect = track.getBoundingClientRect();
          const widthPx = Math.max(1, rect.width);
          const os = d.frameStart, oe = d.frameEnd, op = d.peakFrame, sx = se.clientX;
          const onM = ev => {
            if (!this.isOpen) return;
            const df = Math.round(((ev.clientX - sx) / widthPx) * N);
            if (mode === "move") {
              const len = oe - os;
              const ns = clamp(os + df, 0, Math.max(0, N - 1 - len));
              d.frameStart = ns; d.frameEnd = ns + len;
              d.peakFrame = clamp(op + (ns - os), d.frameStart, d.frameEnd);
            } else if (mode === "left") {
              d.frameStart = clamp(os + df, 0, d.frameEnd);
              d.peakFrame = clamp(d.peakFrame, d.frameStart, d.frameEnd);
            } else if (mode === "right") {
              d.frameEnd = clamp(oe + df, d.frameStart, N - 1);
              d.peakFrame = clamp(d.peakFrame, d.frameStart, d.frameEnd);
            } else if (mode === "peak") {
              d.peakFrame = clamp(op + df, d.frameStart, d.frameEnd);
            }
            this.cb.onLayerChanged(pid, false);
            this.renderTimeline();
            this.renderStage();
          };
          let finished = false;
          const onU = () => {
            if (finished) return;
            finished = true;
            window.removeEventListener("pointermove", onM);
            window.removeEventListener("pointerup", onU);
            window.removeEventListener("pointercancel", onU);
            window.removeEventListener("blur", onU);
            if (this._tlDragCleanup === onU) this._tlDragCleanup = null;
            if (this.isOpen) this.cb.onLayerChanged(pid, true);
          };
          this._cancelTimelineDrag();
          this._tlDragCleanup = onU;
          window.addEventListener("pointermove", onM);
          window.addEventListener("pointerup", onU);
          window.addEventListener("pointercancel", onU);
          window.addEventListener("blur", onU);
        };

        span.addEventListener("pointerdown", e => {
          if (e.target.classList.contains("left")) startDrag("left", e);
          else if (e.target.classList.contains("right")) startDrag("right", e);
          else startDrag("move", e);
        });
        peak.addEventListener("pointerdown", e => startDrag("peak", e));
        track.appendChild(span);
        track.appendChild(peak);
      } else if (layer.type === "body") {
        layer.data = layer.data || { frameStart: 0, offsetX: 0, offsetY: 0, scale: 1 };
        const bd = layer.data;
        const def = reg.get("body", layer.data?.assetId);
        const fps = rt.render.fps || this.store.file.playback?.fps || 24;
        const dur = Math.min(N, Math.max(1, Math.round((def?.durationSec || 1.0) * fps)));
        const fs = clamp(bd.frameStart ?? 0, 0, N - 1);
        const fe = Math.min(N - 1, fs + dur - 1);

        const span = document.createElement("div");
        span.className = "tl-span body-span";
        span.style.left = `${(fs / N) * 100}%`;
        span.style.width = `${((fe - fs + 1) / N) * 100}%`;
        span.addEventListener("pointerdown", se => {
          se.stopPropagation();
          if (!isAct) this.selectLayer(layer.id);
          this.store.pushHistory();
          const rect = track.getBoundingClientRect();
          const widthPx = Math.max(1, rect.width);
          const os = fs, sx = se.clientX;
          const onM = ev => {
            if (!this.isOpen) return;
            const df = Math.round(((ev.clientX - sx) / widthPx) * N);
            bd.frameStart = clamp(os + df, 0, N - 1);
            this.cb.onLayerChanged(pid, false);
            this.renderTimeline();
            this.renderInspector();
            this.renderStage();
          };
          let finished = false;
          const onU = () => {
            if (finished) return;
            finished = true;
            window.removeEventListener("pointermove", onM);
            window.removeEventListener("pointerup", onU);
            window.removeEventListener("pointercancel", onU);
            window.removeEventListener("blur", onU);
            if (this._tlDragCleanup === onU) this._tlDragCleanup = null;
            if (this.isOpen) this.cb.onLayerChanged(pid, true);
          };
          this._cancelTimelineDrag();
          this._tlDragCleanup = onU;
          window.addEventListener("pointermove", onM);
          window.addEventListener("pointerup", onU);
          window.addEventListener("pointercancel", onU);
          window.addEventListener("blur", onU);
        });
        track.appendChild(span);
      } else if (layer.type === "projectile") {
        const d = layer.data || {};
        const fs = clamp(d.frameStart ?? 1, 0, N - 1);
        const fe = clamp(d.frameEnd ?? 15, fs, N - 1);
        const span = document.createElement("div");
        span.className = "tl-span proj-span";
        span.style.left = `${(fs / N) * 100}%`;
        span.style.width = `${((fe - fs + 1) / N) * 100}%`;
        span.addEventListener("pointerdown", se => {
          se.stopPropagation();
          if (!isAct) this.selectLayer(layer.id);
          this.store.pushHistory();
          const rect = track.getBoundingClientRect();
          const widthPx = Math.max(1, rect.width);
          const os = fs, len = fe - fs, sx = se.clientX;
          const onM = ev => {
            if (!this.isOpen) return;
            const df = Math.round(((ev.clientX - sx) / widthPx) * N);
            const ns = clamp(os + df, 0, Math.max(0, N - 1 - len));
            d.frameStart = ns;
            d.frameEnd = ns + len;
            this.cb.onLayerChanged(pid, false);
            this.renderTimeline();
            this.renderStage();
          };
          let finished = false;
          const onU = () => {
            if (finished) return;
            finished = true;
            window.removeEventListener("pointermove", onM);
            window.removeEventListener("pointerup", onU);
            window.removeEventListener("pointercancel", onU);
            window.removeEventListener("blur", onU);
            if (this._tlDragCleanup === onU) this._tlDragCleanup = null;
            if (this.isOpen) this.cb.onLayerChanged(pid, true);
          };
          this._cancelTimelineDrag();
          this._tlDragCleanup = onU;
          window.addEventListener("pointermove", onM);
          window.addEventListener("pointerup", onU);
          window.addEventListener("pointercancel", onU);
          window.addEventListener("blur", onU);
        });
        track.appendChild(span);
      } else if (layer.type === "beam") {
        const d = layer.data || {};
        const fs = clamp(d.frameStart ?? 1, 0, N - 1);
        const tot = Math.max(1, (d.chargeFrames ?? 4) + (d.holdFrames ?? 8) + (d.fadeFrames ?? 5));
        const fe = clamp(fs + tot - 1, fs, N - 1);
        const span = document.createElement("div");
        span.className = "tl-span beam-span";
        span.style.left = `${(fs / N) * 100}%`;
        span.style.width = `${((fe - fs + 1) / N) * 100}%`;
        span.addEventListener("pointerdown", se => {
          se.stopPropagation();
          if (!isAct) this.selectLayer(layer.id);
          this.store.pushHistory();
          const rect = track.getBoundingClientRect();
          const widthPx = Math.max(1, rect.width);
          const os = fs, sx = se.clientX;
          const onM = ev => {
            if (!this.isOpen) return;
            const df = Math.round(((ev.clientX - sx) / widthPx) * N);
            d.frameStart = clamp(os + df, 0, N - 1);
            this.cb.onLayerChanged(pid, false);
            this.renderTimeline();
            this.renderStage();
          };
          let finished = false;
          const onU = () => {
            if (finished) return;
            finished = true;
            window.removeEventListener("pointermove", onM);
            window.removeEventListener("pointerup", onU);
            window.removeEventListener("pointercancel", onU);
            window.removeEventListener("blur", onU);
            if (this._tlDragCleanup === onU) this._tlDragCleanup = null;
            if (this.isOpen) this.cb.onLayerChanged(pid, true);
          };
          this._cancelTimelineDrag();
          this._tlDragCleanup = onU;
          window.addEventListener("pointermove", onM);
          window.addEventListener("pointerup", onU);
          window.addEventListener("pointercancel", onU);
          window.addEventListener("blur", onU);
        });
        track.appendChild(span);
      } else if (layer.type === "emitter") {
        const span = document.createElement("div");
        span.className = "tl-span emitter-span";
        span.style.left = "0%";
        span.style.width = "100%";
        track.appendChild(span);
      } else if (layer.type === "custom_shape") {
        const curves = Array.isArray(layer.data?.curves) ? layer.data.curves : [];
        let fs = 0, fe = N - 1;
        if (curves.length) {
          fs = clamp(Math.min(...curves.map(c => Number.isFinite(c?.frameStart) ? c.frameStart : 0)), 0, N - 1);
          fe = clamp(Math.max(...curves.map(c => Number.isFinite(c?.frameEnd) ? c.frameEnd : N - 1)), fs, N - 1);
        }
        const span = document.createElement("div");
        span.className = "tl-span body-span";
        span.style.left = `${(fs / N) * 100}%`;
        span.style.width = `${((fe - fs + 1) / N) * 100}%`;
        track.appendChild(span);
      }

      track.appendChild(ph);
      this.tracksEl.appendChild(row);
    }
  }
}
