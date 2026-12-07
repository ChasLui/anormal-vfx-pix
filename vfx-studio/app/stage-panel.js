/**
 * Right-Side Game Preview Panel (2D Pixel VFX + Lazy 3D MC WebGL1 Toggle).
 * Defaults to native 2D Pixel VFX preview for standard pixel projects,
 * and lazily loads the real-time 3D Minecraft Voxel Stage + 5-Pass Post-Process
 * for `mc3d` templates or whenever the user toggles to `3D MC`.
 * Supports selectable preview modes:
 *   weapon           -> Pure pixel VFX over backdrop
 *   target           -> Training dummy with hit-flash & recoil
 *   ground           -> Ground-centered AoE burst with camera shake
 *   caster_to_target -> Left origin reticle + right target dummy with auto-detected impact hit
 *   body             -> Centered dummy with true front/back wraparound (status shields & orbits)
 */
import { clamp } from "../sdk/core/math.js";
import { ANCHOR_LABELS } from "../sdk/core/categories.js";
import { STAGE_SCENES, drawStageBackdrop } from "../sdk/stage/scenes.js";
import { drawTrainingDummy } from "../sdk/character/dummy.js";
import { inspectVfxRender } from "../sdk/core/inspector.js";
import { esc } from "./html.js";

const LEVEL_BAR_COLORS = ["#3a4152", "#4d5870", "#5f7090", "#6f89b5", "#86a9de", "#b7d1f7", "#ffffff"];

// @section has_visible_alpha | 快速扫描像素缓冲区判断是否包含任意非零不透明像素
function hasVisibleAlpha(rgba) {
  if (!rgba || !rgba.length) return false;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] !== 0) return true;
  }
  return false;
}

let _mc3dRuntimePromise = null;
// @section load_mc3d_runtime | 惰性按需加载三维舞台编译器与渲染器依赖
async function loadMc3dRuntime() {
  if (!_mc3dRuntimePromise) {
    _mc3dRuntimePromise = Promise.all([
      import("../sdk/mc3d/compiler.js"),
      import("./stage-3d.js")
    ]).then(async ([compilerMod, stage3dMod]) => {
      const deps = await stage3dMod.loadStage3DDeps();
      return {
        compileMc3dScene: compilerMod.compileMc3dScene,
        Stage3D: stage3dMod.Stage3D,
        stage3dDeps: deps
      };
    }).catch(err => {
      _mc3dRuntimePromise = null;
      throw err;
    });
  }
  return _mc3dRuntimePromise;
}

// @section stage_panel_class | 管理右侧二维像素与三维体素游戏预览舞台面板
export class StagePanel {
  constructor(opts) {
    this.el = opts.el;
    this.cb = opts.cb; // { getStore, getFileRuntime, onPlayAudio, onToast, onExportMc3d, onExportPng, onExportWav, onExportMp4, onTogglePlay, isPlaying, isMuted, onToggleMute }

    this.canvas3d = this.el.querySelector("#sp-3d-canvas");
    this.pixelCanvas = this.el.querySelector("#sp-pixel-canvas");
    this.pixelCtx = this.pixelCanvas.getContext("2d");
    this.waveCanvas = this.el.querySelector("#sp-wave-canvas");
    this.waveCtx = this.waveCanvas.getContext("2d");

    this.viewBtn3d = this.el.querySelector("#sp-view-3d");
    this.viewBtn2d = this.el.querySelector("#sp-view-2d");
    this.hint3dEl = this.el.querySelector("#sp-3d-hint");
    this.rows3d = [...this.el.querySelectorAll(".sp-3d-only")];
    this.rows2d = [...this.el.querySelectorAll(".sp-2d-only")];

    this.camSel3d = this.el.querySelector("#sp-3d-cam");
    this.envSel3d = this.el.querySelector("#sp-3d-env");
    this.passSel3d = this.el.querySelector("#sp-3d-pass");
    this.postChk3d = this.el.querySelector("#sp-3d-postfx");

    this.metaAnchorEl = this.el.querySelector("#sp-meta-anchor");
    this.anchorSel = this.el.querySelector("#sp-anchor");
    this.sceneSel = this.el.querySelector("#sp-scene");
    this.zoomSel = this.el.querySelector("#sp-zoom");
    this.playbackModeSel = this.el.querySelector("#sp-playback-mode");
    this.playbackFramesInp = this.el.querySelector("#sp-playback-frames");
    this.triggerInp = this.el.querySelector("#sp-trigger");
    this.triggerValEl = this.el.querySelector("#sp-trigger-val");
    this._triggerHistoryPushed = false;
    this.playBtn = this.el.querySelector("#sp-btn-play");
    this.prevBtn = this.el.querySelector("#sp-btn-prev");
    this.nextBtn = this.el.querySelector("#sp-btn-next");
    this.muteBtn = this.el.querySelector("#sp-btn-mute");
    this.speedSel = this.el.querySelector("#sp-speed-sel");
    this.pingPongBtn = this.el.querySelector("#sp-btn-pingpong");
    this.onionBtn = this.el.querySelector("#sp-btn-onion");
    this.frameReadoutEl = this.el.querySelector("#sp-frame-readout");

    this.hudGradeEl = this.el.querySelector("#sp-hud-grade");
    this.hudCovEl = this.el.querySelector("#sp-hud-cov");
    this.hudPeakEl = this.el.querySelector("#sp-hud-peak");
    this.hudLoopEl = this.el.querySelector("#sp-hud-loop");
    this.hudHistEl = this.el.querySelector("#sp-hud-hist");
    this.hudWarnsEl = this.el.querySelector("#sp-hud-warns");

    this.exportMoreBtn = this.el.querySelector("#sp-btn-export-more");
    this.exportMenuEl = this.el.querySelector("#sp-export-menu");

    this._vfxScratch = document.createElement("canvas");
    this._vfxScratch.width = 128;
    this._vfxScratch.height = 128;
    this._vfxScratchCtx = this._vfxScratch.getContext("2d");
    this._frameCanvasCache = new WeakMap();
    this._lastReadout = "";
    this._lastWaveKey = "";
    this._lastWaveBaked = null;
    this._lastStageDrawKey = "";
    this._lastStageRt = null;
    this._lastBackdropDrawMs = 0;
    this._workspaceEl = this.el?.closest?.("#workspace-3col") || document.getElementById("workspace-3col");

    this.viewMode = "2d";
    this.onionSkin = false;
    this.mc3dScene = null;
    this.stage3d = null;
    this._mc3dRuntime = null;
    this._lastRegistry = null;
    this._lastInspectKey = "";
    this._lastInspection = null;
    this._viewSeq = 0;
    this._destroyed = false;

    this._onDocClick = e => {
      if (!this.exportMenuEl || this.exportMenuEl.classList.contains("hidden")) return;
      if (this.exportMenuEl.contains(e.target) || this.exportMoreBtn?.contains(e.target)) return;
      this._setExportMenuOpen(false);
    };
    document.addEventListener("click", this._onDocClick);

    this._initControls();
    this._syncViewDom("2d");
  }

  _syncViewDom(mode) {
    this.viewMode = mode === "3d" ? "3d" : "2d";
    const is3d = this.viewMode === "3d";
    this.viewBtn3d?.classList.toggle("active", is3d);
    this.viewBtn2d?.classList.toggle("active", !is3d);
    this.viewBtn3d?.setAttribute("aria-pressed", String(is3d));
    this.viewBtn2d?.setAttribute("aria-pressed", String(!is3d));
    this.canvas3d?.classList.toggle("hidden", !is3d);
    this.pixelCanvas?.classList.toggle("hidden", is3d);
    this.hint3dEl?.classList.toggle("hidden", !is3d);
    for (const r of this.rows3d) r.classList.toggle("hidden", !is3d);
    for (const r of this.rows2d) r.classList.toggle("hidden", is3d);
  }

  // @section ensure_stage_3d | 惰性加载并初始化三维舞台渲染实例
  async _ensureStage3d() {
    if (this._destroyed || !this.canvas3d) return null;
    if (this.stage3d) {
      if (!this.stage3d.ok && !this.stage3d._contextLost) {
        this.stage3d.destroy();
        this.stage3d = null;
      } else {
        return this.stage3d;
      }
    }
    const runtime = await loadMc3dRuntime();
    if (this._destroyed) return null;
    this._mc3dRuntime = runtime;
    if (!this.stage3d) {
      this.stage3d = new runtime.Stage3D(this.canvas3d, {
        ...runtime.stage3dDeps,
        onContextLost: () => {
          if (this.viewMode === "3d") {
            this.cb.onToast?.("3D WebGL 上下文已丢失，请稍候恢复或重新切换");
          }
        }
      });
      if (this.mc3dScene && this.stage3d.ok) {
        this.stage3d.setScene(this.mc3dScene);
      }
    }
    return this.stage3d;
  }

  // @section apply_view_mode | 切换二维像素与三维视图并处理异常回退
  async _applyViewMode(mode, persist = true) {
    const seq = ++this._viewSeq;
    let target = mode === "3d" ? "3d" : "2d";
    if (target === "3d") {
      let s3d = null;
      let loadErr = null;
      try {
        s3d = await this._ensureStage3d();
      } catch (err) {
        loadErr = err;
      }
      if (this._destroyed || seq !== this._viewSeq) return;
      if (!s3d || !s3d.ok) {
        const isContextLost = Boolean(s3d?._contextLost);
        if (s3d && !s3d.ok && !isContextLost) {
          s3d.destroy();
          if (this.stage3d === s3d) this.stage3d = null;
        }
        target = "2d";
        if (persist) {
          const reason = loadErr
            ? "MC 3D 预览模块暂不可用，已自动切换回 2D 像素预览"
            : (isContextLost
                ? "3D WebGL 上下文已丢失，请稍候恢复或重新切换"
                : "当前浏览器不支持 WebGL，已自动切换回 2D 像素预览");
          this.cb.onToast?.(reason);
        }
      } else {
        this._syncViewDom("3d");
        if (!this.mc3dScene && this._lastRegistry) {
          this._compileAndBindMc3dScene(this._lastRegistry, this.cb.getFileRuntime()?.render || null);
        }
        s3d.setOptions({
          cameraMode: this.camSel3d?.value || "third",
          mcEnv: this.envSel3d?.value || "dusk_ruins",
          debugPass: this.passSel3d?.value || "final",
          postfxEnabled: this.postChk3d ? Boolean(this.postChk3d.checked) : true
        });
      }
    }
    if (this._destroyed || seq !== this._viewSeq) return;
    this._syncViewDom(target);
    if (persist) {
      const store = this.cb.getStore();
      if (store) store.updateStage({ viewMode: this.viewMode });
    }
  }

  _compileAndBindMc3dScene(registry, renderRes = null) {
    const store = this.cb.getStore();
    if (!store || !registry || !this._mc3dRuntime?.compileMc3dScene) return;
    this.mc3dScene = this._mc3dRuntime.compileMc3dScene(store.file, registry, renderRes);
    this.stage3d?.setScene(this.mc3dScene);
  }

  _initControls() {
    this.sceneSel.innerHTML = STAGE_SCENES.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join("");

    this.viewBtn3d?.addEventListener("click", () => { void this._applyViewMode("3d", true); });
    this.viewBtn2d?.addEventListener("click", () => { void this._applyViewMode("2d", true); });

    this.camSel3d?.addEventListener("change", () => {
      const v = this.camSel3d.value;
      this.stage3d?.setOptions({ cameraMode: v });
      const store = this.cb.getStore();
      if (store) store.updateStage({ cameraMode: v });
    });
    this.envSel3d?.addEventListener("change", () => {
      const v = this.envSel3d.value;
      this.stage3d?.setOptions({ mcEnv: v });
      const store = this.cb.getStore();
      if (store) store.updateStage({ mcEnv: v });
    });
    this.passSel3d?.addEventListener("change", () => {
      const v = this.passSel3d.value;
      this.stage3d?.setOptions({ debugPass: v });
      const store = this.cb.getStore();
      if (store) store.updateStage({ debugPass: v });
    });
    this.postChk3d?.addEventListener("change", () => {
      this.stage3d?.setOptions({ postfxEnabled: Boolean(this.postChk3d.checked) });
    });

    this.anchorSel?.addEventListener("change", () => {
      const store = this.cb.getStore();
      if (!store) return;
      store.pushHistory();
      store.file.anchor = { ...(store.file.anchor || {}), type: this.anchorSel.value };
      store.emit("stage");
      this.syncMeta();
    });
    this.sceneSel.addEventListener("change", () => {
      const store = this.cb.getStore();
      if (store) store.updateStage({ scene: this.sceneSel.value });
    });
    this.zoomSel.addEventListener("change", () => {
      const store = this.cb.getStore();
      if (store) store.updateStage({ zoom: clamp(parseInt(this.zoomSel.value, 10) || 2, 1, 4) });
    });
    this.playbackModeSel?.addEventListener("change", () => {
      const store = this.cb.getStore();
      if (!store) return;
      const mode = this.playbackModeSel.value;
      store.pushHistory();
      store.file.playback = { fps: 24, frames: 20, ...(store.file.playback || {}), mode };
      store.emit("stage");
      this.syncMeta();
    });
    this.playbackFramesInp?.addEventListener("change", () => {
      const store = this.cb.getStore();
      if (!store) return;
      const frames = clamp(Math.round(parseInt(this.playbackFramesInp.value, 10) || 20), 1, 240);
      this.playbackFramesInp.value = String(frames);
      store.pushHistory();
      store.file.playback = { fps: 24, mode: "oneshot", ...(store.file.playback || {}), frames };
      store.emit("stage");
      this.syncMeta();
    });
    this.triggerInp.addEventListener("pointerdown", () => {
      const store = this.cb.getStore();
      if (store) {
        store.pushHistory();
        this._triggerHistoryPushed = true;
      }
    });
    this.triggerInp.addEventListener("input", () => {
      const v = parseInt(this.triggerInp.value, 10) || 0;
      this.triggerValEl.textContent = `第 ${v} 帧`;
      const store = this.cb.getStore();
      if (store) {
        const recordHistory = !this._triggerHistoryPushed;
        this._triggerHistoryPushed = true;
        store.updateStage({ triggerFrame: v }, { recordHistory });
      }
    });
    this.triggerInp.addEventListener("change", () => {
      this._triggerHistoryPushed = false;
    });
    this.triggerInp.addEventListener("pointerup", () => {
      this._triggerHistoryPushed = false;
    });
    this.playBtn.addEventListener("click", () => {
      this.cb.onTogglePlay();
      this.syncMeta();
    });
    this.prevBtn?.addEventListener("click", () => {
      this.cb.onStepFrame?.(-1);
      this.syncMeta();
    });
    this.nextBtn?.addEventListener("click", () => {
      this.cb.onStepFrame?.(1);
      this.syncMeta();
    });
    this.speedSel?.addEventListener("change", () => {
      const rate = parseFloat(this.speedSel.value);
      this.cb.onSetSpeed?.(Number.isFinite(rate) ? rate : 1);
    });
    this.pingPongBtn?.addEventListener("click", () => {
      this.cb.onTogglePingPong?.();
      this.syncMeta();
    });
    this.onionBtn?.addEventListener("click", () => {
      this.toggleOnionSkin();
    });
    this.muteBtn.addEventListener("click", () => {
      this.cb.onToggleMute();
      this.syncMeta();
    });
    this.waveCanvas.addEventListener("click", () => this.cb.onPlayAudio());
    this.el.querySelector("#sp-btn-mc3d")?.addEventListener("click", () => this.cb.onExportMc3d?.());
    this.el.querySelector("#sp-btn-png").addEventListener("click", () => this.cb.onExportPng());
    this.el.querySelector("#sp-btn-wav").addEventListener("click", () => this.cb.onExportWav());
    this.el.querySelector("#sp-btn-mp4")?.addEventListener("click", () => this.cb.onExportMp4?.());

    this.exportMoreBtn?.addEventListener("click", e => {
      e.stopPropagation();
      const willOpen = this.exportMenuEl?.classList.contains("hidden");
      this._setExportMenuOpen(Boolean(willOpen));
    });
    this.exportMenuEl?.querySelectorAll(".sp-exp-item").forEach(btn => {
      btn.addEventListener("click", () => {
        const fmt = btn.dataset.exp;
        this._setExportMenuOpen(false);
        if (fmt) this.cb.onExportFormat?.(fmt);
      });
    });
  }

  // @section set_export_menu_open | 切换多格式浏览器导出下拉菜单显隐状态
  _setExportMenuOpen(open) {
    if (!this.exportMenuEl || !this.exportMoreBtn) return;
    this.exportMenuEl.classList.toggle("hidden", !open);
    this.exportMoreBtn.setAttribute("aria-expanded", String(Boolean(open)));
  }

  // @section toggle_onion_skin | 切换纯瞬态洋葱皮开关而不触发工程脏标记
  toggleOnionSkin(forceVal = null) {
    this.onionSkin = forceVal === null ? !this.onionSkin : Boolean(forceVal);
    this.onionBtn?.classList.toggle("active", this.onionSkin);
    this.onionBtn?.setAttribute("aria-pressed", String(this.onionSkin));
    return this.onionSkin;
  }

  // @section get_last_inspection | 获取最近一次缓存的质量遥测报告
  getLastInspection() {
    return this._lastInspection;
  }

  refreshMc3dScene(registry, renderRes = null) {
    const store = this.cb.getStore();
    if (!store || !registry) return;
    this._lastRegistry = registry;
    const shouldCompile = this.viewMode === "3d" || store.file?.pipeline === "mc3d" || store.file?.stage?.viewMode === "3d";
    if (!shouldCompile) {
      this.mc3dScene = null;
      return;
    }
    if (this._mc3dRuntime) {
      this._compileAndBindMc3dScene(registry, renderRes);
      return;
    }
    loadMc3dRuntime().then(runtime => {
      if (this._destroyed) return;
      this._mc3dRuntime = runtime;
      if (this.viewMode === "3d" || this.cb.getStore()?.file?.pipeline === "mc3d" || this.cb.getStore()?.file?.stage?.viewMode === "3d") {
        this._compileAndBindMc3dScene(this._lastRegistry || registry, this.cb.getFileRuntime()?.render || renderRes);
      }
    }).catch(() => {});
  }

  // @section sync_meta | 同步舞台元数据并处理空工程清屏状态
  syncMeta() {
    const store = this.cb.getStore();
    this.playBtn.textContent = this.cb.isPlaying() ? "暂停" : "播放";
    this.muteBtn.textContent = this.cb.isMuted() ? "已静音" : "音效开";
    this.muteBtn.classList.toggle("active", !this.cb.isMuted());
    const pp = Boolean(this.cb.isPingPong?.());
    this.pingPongBtn?.classList.toggle("active", pp);
    this.pingPongBtn?.setAttribute("aria-pressed", String(pp));
    this.onionBtn?.classList.toggle("active", this.onionSkin);
    this.onionBtn?.setAttribute("aria-pressed", String(this.onionSkin));
    if (this.speedSel && this.cb.getSpeed) {
      const spd = String(this.cb.getSpeed());
      if (this.speedSel.value !== spd) this.speedSel.value = spd;
    }

    if (!store) {
      this._viewSeq++;
      this._clearPreview();
      this._hadRender = false;
      return;
    }
    const f = store.file;
    const anchor = f.anchor?.type || "weapon";
    const normalizedAnchor = ["weapon", "target", "ground", "caster_to_target", "body", "caster"].includes(anchor) ? anchor : "weapon";

    if (this.metaAnchorEl) this.metaAnchorEl.textContent = ANCHOR_LABELS[normalizedAnchor] || "纯特效";
    if (this.anchorSel) this.anchorSel.value = normalizedAnchor;
    this.sceneSel.value = f.stage?.scene || "cathedral";
    this.zoomSel.value = String(clamp(f.stage?.zoom || 2, 1, 4));
    if (this.playbackModeSel) {
      const pm = f.playback?.mode || "oneshot";
      this.playbackModeSel.value = ["oneshot", "loop", "travel"].includes(pm) ? pm : "oneshot";
    }
    if (this.playbackFramesInp) {
      const pf = clamp(Math.round(f.playback?.frames || 20), 1, 240);
      if (document.activeElement !== this.playbackFramesInp) {
        this.playbackFramesInp.value = String(pf);
      }
    }
    const tf = f.stage?.triggerFrame ?? 6;
    this.triggerInp.value = String(tf);
    this.triggerValEl.textContent = `第 ${tf} 帧`;

    const desiredView = f.stage?.viewMode || (f.pipeline === "mc3d" ? "3d" : "2d");
    void this._applyViewMode(desiredView, false);

    const camMode = f.stage?.cameraMode || this.camSel3d?.value || "third";
    const mcEnv = f.stage?.mcEnv || this.envSel3d?.value || "dusk_ruins";
    const debugPass = f.stage?.debugPass || this.passSel3d?.value || "final";
    if (this.camSel3d) this.camSel3d.value = camMode;
    if (this.envSel3d) this.envSel3d.value = mcEnv;
    if (this.passSel3d) this.passSel3d.value = debugPass;
    this.stage3d?.setOptions({
      cameraMode: camMode,
      mcEnv,
      debugPass,
      postfxEnabled: this.postChk3d ? Boolean(this.postChk3d.checked) : true
    });
  }

  _paintWave(peaks, progress, active) {
    const ctx = this.waveCtx;
    const ww = this.waveCanvas.width, wh = this.waveCanvas.height, mid = wh * 0.5;
    ctx.clearRect(0, 0, ww, wh);
    if (!peaks || !peaks.length) return;
    const n = peaks.length, bw = ww / n;
    for (let i = 0; i < n; i++) {
      const h = Math.max(1.5, peaks[i] * wh * 0.44);
      ctx.fillStyle = active ? "rgba(134, 211, 178, 0.88)" : "rgba(94, 158, 255, 0.54)";
      ctx.fillRect(i * bw, mid - h, Math.max(1, bw - 1), h * 2);
    }
    ctx.fillStyle = "#eceef2";
    ctx.fillRect(clamp(progress, 0, 1) * ww, 0, 1.5, wh);
  }

  _ensureScratchSize(W, H) {
    if (this._vfxScratch.width !== W || this._vfxScratch.height !== H) {
      this._vfxScratch.width = W;
      this._vfxScratch.height = H;
      this._vfxScratchCtx = this._vfxScratch.getContext("2d");
    }
  }

  // @section clear_preview | 清空二维画布波形与三维舞台残帧状态
  clearPreview() {
    this._clearPreview();
    this._hadRender = false;
  }

  // @section clear_preview_internal | 重置舞台画布波形读数与质量遥测面板
  _clearPreview() {
    this.mc3dScene = null;
    this.stage3d?.setScene(null);
    this.pixelCtx.clearRect(0, 0, this.pixelCanvas.width, this.pixelCanvas.height);
    this.waveCtx.clearRect(0, 0, this.waveCanvas.width, this.waveCanvas.height);
    this._lastReadout = "帧 -- / --";
    this._lastWaveKey = "";
    this._lastWaveBaked = null;
    this._lastStageDrawKey = "";
    this._lastStageRt = null;
    if (this.frameReadoutEl) this.frameReadoutEl.textContent = this._lastReadout;
    this._lastInspectKey = "";
    this._lastInspection = null;
    this._renderTelemetryHud(null);
  }

  // @section get_frame_layer_canvas | 按渲染对象弱引用缓存单帧离屏画布避免播放时重复上传像素
  _getFrameLayerCanvas(render, frameIndex, layerKey) {
    if (!render || !render.frames) return null;
    const frameObj = render.frames[frameIndex];
    if (!frameObj) return null;
    let entry = this._frameCanvasCache.get(render);
    if (!entry) {
      entry = {
        front: new Array(render.frameCount),
        back: new Array(render.frameCount)
      };
      this._frameCanvasCache.set(render, entry);
    }
    const bucket = entry[layerKey];
    const cached = bucket[frameIndex];
    if (cached === false) return null;
    if (cached) return cached;

    const pixels = frameObj[layerKey];
    if (!pixels || !hasVisibleAlpha(pixels)) {
      bucket[frameIndex] = false;
      return null;
    }
    const W = render.width;
    const H = render.height;
    const off = document.createElement("canvas");
    off.width = W;
    off.height = H;
    const octx = off.getContext("2d");
    octx.putImageData(new ImageData(pixels, W, H), 0, 0);
    bucket[frameIndex] = off;
    return off;
  }

  // @section draw_onion_layer | 按指定透明度在当前帧下方叠加前后帧洋葱皮预览
  _drawOnionFrame(ctx, render, frameIndex, drawX, drawY, drawW, drawH, alpha) {
    if (!render || alpha <= 0) return;
    const backCanvas = this._getFrameLayerCanvas(render, frameIndex, "back");
    const frontCanvas = this._getFrameLayerCanvas(render, frameIndex, "front");
    if (!backCanvas && !frontCanvas) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    if (backCanvas) ctx.drawImage(backCanvas, drawX, drawY, drawW, drawH);
    if (frontCanvas) ctx.drawImage(frontCanvas, drawX, drawY, drawW, drawH);
    ctx.restore();
  }

  // @section update_telemetry_hud | 按烘焙版本号缓存执行质量检查并刷新遥测界面
  _updateTelemetryHud(rt) {
    if (!rt?.render?.frameCount) {
      if (this._lastInspectKey !== "") {
        this._lastInspectKey = "";
        this._lastInspection = null;
        this._renderTelemetryHud(null);
      }
      return;
    }
    if (rt.render.isPartial) return;
    const audioObj = rt.audio || rt.baked || null;
    const key = `${rt.version}|${rt.render.frameCount}|${audioObj ? audioObj.durationSec || 1 : 0}`;
    if (key === this._lastInspectKey) return;
    this._lastInspectKey = key;
    try {
      this._lastInspection = inspectVfxRender(rt.render, { audio: audioObj });
    } catch {
      this._lastInspection = null;
    }
    this._renderTelemetryHud(this._lastInspection);
  }

  // @section render_telemetry_hud | 渲染综合评级覆盖率循环度七阶直方图与告警徽章
  _renderTelemetryHud(report) {
    if (!this.hudGradeEl) return;
    if (!report) {
      this.hudGradeEl.textContent = "--";
      this.hudGradeEl.className = "sp-hud-grade";
      if (this.hudCovEl) this.hudCovEl.textContent = "--";
      if (this.hudPeakEl) this.hudPeakEl.textContent = "--";
      if (this.hudLoopEl) this.hudLoopEl.textContent = "--";
      if (this.hudHistEl) this.hudHistEl.innerHTML = "";
      if (this.hudWarnsEl) this.hudWarnsEl.innerHTML = "";
      return;
    }
    const g = report.grade || "D";
    const gCls = (g === "S" || g === "A") ? "ok" : (g === "B" ? "mid" : "warn");
    this.hudGradeEl.textContent = `${g} · ${report.score}`;
    this.hudGradeEl.className = `sp-hud-grade ${gCls}`;

    const vis = report.visual || {};
    if (this.hudCovEl) this.hudCovEl.textContent = `${((vis.peakCoverage || 0) * 100).toFixed(1)}%`;
    if (this.hudPeakEl) this.hudPeakEl.textContent = `F${(vis.peakFrame ?? 0) + 1}`;
    if (this.hudLoopEl) this.hudLoopEl.textContent = `${Math.round((vis.loopSeamlessScore ?? 0) * 100)}%`;

    if (this.hudHistEl) {
      const hist = Array.isArray(vis.levelHistogram) ? vis.levelHistogram : [0, 0, 0, 0, 0, 0, 0];
      const totalAll = hist.reduce((s, v) => s + v, 0) || 1;
      const nonZeroMax = Math.max(1, hist[1] || 0, hist[2] || 0, hist[3] || 0, hist[4] || 0, hist[5] || 0, hist[6] || 0);
      const bars = [];
      for (let lv = 0; lv < 7; lv++) {
        const cnt = hist[lv] || 0;
        const pct = ((cnt / totalAll) * 100).toFixed(1);
        const hPct = lv === 0
          ? Math.max(8, Math.round((cnt / totalAll) * 100))
          : (cnt > 0 ? Math.max(10, Math.round((cnt / nonZeroMax) * 100)) : 4);
        bars.push(
          `<div class="sp-hist-col" title="L${lv}: ${pct}% (${cnt} px)">`
          + `<div class="sp-hist-track"><span class="sp-hist-bar" style="height:${hPct}%;background:${LEVEL_BAR_COLORS[lv]}"></span></div>`
          + `<span class="sp-hist-lbl">L${lv}</span>`
          + `</div>`
        );
      }
      this.hudHistEl.innerHTML = bars.join("");
    }

    if (this.hudWarnsEl) {
      const warns = Array.isArray(report.warnings) ? report.warnings : [];
      if (!warns.length) {
        this.hudWarnsEl.innerHTML = `<span class="sp-warn-pill ok">0 告警 · 质量通过</span>`;
      } else {
        this.hudWarnsEl.innerHTML = warns.map(w => {
          const sev = w.severity === "error" ? "err" : "warn";
          return `<span class="sp-warn-pill ${sev}" title="${esc(w.message || w.code)}">${esc(w.code)}</span>`;
        }).join("");
      }
    }
  }

  renderFrameToCanvas(ctx, cw, ch, frameIndex, nowSec = 0, opts = {}) {
    const store = this.cb.getStore();
    const rt = this.cb.getFileRuntime();
    if (!store || !rt?.render || !rt.render.frameCount) return false;
    const f = store.file;
    const { width: W, height: H, frameCount: N } = rt.render;
    const curF = clamp(frameIndex, 0, N - 1);
    const effectiveIdx = rt.render.frames?.[curF]
      ? curF
      : (rt.render.isPartial ? clamp(rt.render.previewFrame ?? 0, 0, N - 1) : curF);
    const frameData = rt.render.frames?.[effectiveIdx];
    if (!frameData) return false;
    const anchor = f.anchor?.type || "weapon";
    const sceneId = f.stage?.scene || "cathedral";
    const triggerFrame = f.stage?.triggerFrame ?? 6;
    const baseZoom = clamp(f.stage?.zoom ?? 2, 1, 4);
    const zoom = baseZoom * (cw / 320);
    const anchorScale = (Number.isFinite(f.anchor?.scale) && f.anchor.scale > 0)
      ? clamp(f.anchor.scale, 0.1, 4)
      : 1;
    const effZoom = zoom * anchorScale;
    const rawOff = Array.isArray(f.anchor?.offset) ? f.anchor.offset : [0, 0];
    const anchorOffX = (Number.isFinite(rawOff[0]) ? rawOff[0] : 0) * zoom;
    const anchorOffY = (Number.isFinite(rawOff[1]) ? rawOff[1] : 0) * zoom;

    ctx.imageSmoothingEnabled = false;
    let shakeX = 0, shakeY = 0;
    if (anchor === "ground" && curF >= triggerFrame && curF < triggerFrame + 6) {
      const decay = 1 - (curF - triggerFrame) / 6;
      shakeX = Math.round(Math.sin(curF * 27.3) * 4 * decay * (cw / 320));
      shakeY = Math.round(Math.cos(curF * 31.7) * 3 * decay * (ch / 320));
    }

    ctx.save();
    ctx.translate(shakeX, shakeY);
    const logicalW = 160, logicalH = 160;
    ctx.save();
    ctx.scale(cw / logicalW, ch / logicalH);
    drawStageBackdrop(ctx, logicalW, logicalH, sceneId, nowSec);
    ctx.restore();

    let vfxDrawX = (cw - W * effZoom) * 0.5 + anchorOffX;
    let vfxDrawY = (ch - H * effZoom) * 0.5 + anchorOffY;
    if (anchor === "ground") vfxDrawY += 22 * (ch / 320);

    const isProjectile = anchor === "caster_to_target";
    let hitTrigger = triggerFrame;
    if (isProjectile && Array.isArray(rt.render.telemetry)) {
      const hitPt = rt.render.telemetry.find(t => (t.impact || 0) >= 0.7);
      if (hitPt) hitTrigger = hitPt.frame;
    }

    const drawX = Math.round(vfxDrawX);
    const drawY = Math.round(vfxDrawY);
    const drawW = Math.round(W * effZoom);
    const drawH = Math.round(H * effZoom);

    if (this.onionSkin && !opts.skipOnion && !rt.render.isPartial && N > 1) {
      const isLoop = f.playback?.mode === "loop";
      const prevIdx = curF > 0 ? curF - 1 : (isLoop ? N - 1 : -1);
      const nextIdx = curF < N - 1 ? curF + 1 : (isLoop ? 0 : -1);
      if (prevIdx >= 0 && prevIdx !== curF) {
        this._drawOnionFrame(ctx, rt.render, prevIdx, drawX, drawY, drawW, drawH, 0.24);
      }
      if (nextIdx >= 0 && nextIdx !== curF && nextIdx !== prevIdx) {
        this._drawOnionFrame(ctx, rt.render, nextIdx, drawX, drawY, drawW, drawH, 0.14);
      }
    }

    const backCanvas = this._getFrameLayerCanvas(rt.render, effectiveIdx, "back");
    if (backCanvas) {
      ctx.drawImage(backCanvas, drawX, drawY, drawW, drawH);
    }

    if (isProjectile) {
      ctx.save();
      ctx.scale(cw / logicalW, ch / logicalH);
      const mx = 22, my = 80;
      ctx.strokeStyle = "rgba(255,255,255,0.22)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(mx, my, 5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = "rgba(255,255,255,0.38)";
      ctx.fillRect(mx - 1, my - 1, 2, 2);
      drawTrainingDummy(ctx, logicalW * 0.76, logicalH * 0.76, curF, hitTrigger);
      ctx.restore();
    } else if (anchor === "body") {
      ctx.save();
      ctx.scale(cw / logicalW, ch / logicalH);
      drawTrainingDummy(ctx, logicalW * 0.5, logicalH * 0.76, curF, -999);
      ctx.restore();
    } else if (anchor === "caster") {
      ctx.save();
      ctx.scale(cw / logicalW, ch / logicalH);
      const cx = logicalW * 0.5, cy = logicalH * 0.52;
      ctx.strokeStyle = "rgba(134, 211, 178, 0.34)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, 7, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx - 11, cy); ctx.lineTo(cx - 4, cy);
      ctx.moveTo(cx + 4, cy); ctx.lineTo(cx + 11, cy);
      ctx.moveTo(cx, cy - 11); ctx.lineTo(cx, cy - 4);
      ctx.moveTo(cx, cy + 4); ctx.lineTo(cx, cy + 11);
      ctx.stroke();
      ctx.fillStyle = "rgba(255, 255, 255, 0.5)";
      ctx.fillRect(cx - 1, cy - 1, 2, 2);
      ctx.restore();
    } else if (anchor === "target" || anchor === "ground") {
      ctx.save();
      ctx.scale(cw / logicalW, ch / logicalH);
      drawTrainingDummy(ctx, logicalW * 0.5, logicalH * 0.76, curF, triggerFrame);
      ctx.restore();
    }

    const frontCanvas = this._getFrameLayerCanvas(rt.render, effectiveIdx, "front");
    if (frontCanvas) {
      ctx.drawImage(frontCanvas, drawX, drawY, drawW, drawH);
    }
    ctx.restore();
    return true;
  }

  tick(dt, nowSec, opts = null) {
    if (this._destroyed) return;
    const store = this.cb.getStore();
    const rt = this.cb.getFileRuntime();
    const has2d = Boolean(rt?.render && rt.render.frameCount);
    const has3d = this.viewMode === "3d" && Boolean(this.stage3d?.ok);

    if (!store || (!has2d && !has3d)) {
      if (this._hadRender) {
        this._clearPreview();
        this._hadRender = false;
      }
      return;
    }
    this._hadRender = true;

    // Skip expensive pixel/WebGL redraws when stage drawer is collapsed (O(1) cached check)
    if (this._workspaceEl ? this._workspaceEl.classList.contains("stage-collapsed") : this.el.closest(".stage-collapsed")) {
      return;
    }

    const N = rt?.render?.frameCount || this.mc3dScene?.frameCount || 20;
    const fps = rt?.render?.fps || this.mc3dScene?.fps || 24;
    const maxTrig = String(Math.max(1, N - 1));
    if (this.triggerInp && this.triggerInp.max !== maxTrig) {
      this.triggerInp.max = maxTrig;
    }
    const curF = rt
      ? clamp(rt.frame, 0, N - 1)
      : 0;
    const isPlayingNow = Boolean(this.cb.isPlaying());

    if (has3d) {
      this.stage3d.render(curF, nowSec, rt?.render || null);
    } else if (has2d) {
      const f = store.file;
      const sceneId = f.stage?.scene || "cathedral";
      const anchor = f.anchor?.type || "weapon";
      const anchorOff = Array.isArray(f.anchor?.offset) ? `${f.anchor.offset[0]},${f.anchor.offset[1]}` : "0,0";
      const pw = this.pixelCanvas.width;
      const ph = this.pixelCanvas.height;
      const stageKey = `${rt.version}|${curF}|${pw}x${ph}|${sceneId}|${anchor}|${f.anchor?.scale ?? 1}|${anchorOff}|${f.stage?.zoom ?? 2}|${f.stage?.triggerFrame ?? 6}|${this.onionSkin ? 1 : 0}|${f.playback?.mode || "oneshot"}`;
      const nowMs = nowSec * 1000;
      const isDirty = stageKey !== this._lastStageDrawKey || rt !== this._lastStageRt;
      const canvasBusy = Boolean(opts?.canvasInteracting);
      const elapsedMs = nowMs - this._lastBackdropDrawMs;
      const timeReset = elapsedMs < 0;
      const shouldRedraw = isDirty
        || (!canvasBusy && (timeReset || (isPlayingNow
          ? elapsedMs >= 32
          : (sceneId !== "dark" && elapsedMs >= 80))));
      if (shouldRedraw) {
        this.renderFrameToCanvas(this.pixelCtx, pw, ph, curF, nowSec);
        this._lastStageDrawKey = stageKey;
        this._lastStageRt = rt;
        this._lastBackdropDrawMs = nowMs;
      }
    }

    this._updateTelemetryHud(rt);

    const waveKey = rt?.baked
      ? `${rt.version}|${curF}|${fps}|${isPlayingNow ? 1 : 0}|${rt.baked.durationSec || 0}`
      : "empty";
    if (waveKey !== this._lastWaveKey || rt?.baked !== this._lastWaveBaked) {
      this._lastWaveKey = waveKey;
      this._lastWaveBaked = rt?.baked || null;
      if (rt?.baked) {
        const prog = ((curF + 0.5) / fps) / Math.max(0.01, rt.baked.durationSec);
        this._paintWave(rt.baked.wetPeaks, prog, isPlayingNow);
      } else {
        this._paintWave(null, 0, false);
      }
    }
    const readout = `帧 ${String(curF + 1).padStart(2, "0")} / ${N} · ${fps} fps`;
    if (readout !== this._lastReadout) {
      this._lastReadout = readout;
      this.frameReadoutEl.textContent = readout;
    }
  }

  // @section destroy_stage_panel | 释放三维舞台资源并清理全局菜单监听
  destroy() {
    this._destroyed = true;
    this._viewSeq++;
    if (this._onDocClick) {
      document.removeEventListener("click", this._onDocClick);
      this._onDocClick = null;
    }
    if (this.stage3d) {
      this.stage3d.destroy();
      this.stage3d = null;
    }
    this.mc3dScene = null;
  }
}
