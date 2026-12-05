/**
 * Right-Side Game Preview Panel (Pure Pixel VFX).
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
import { esc } from "./html.js";

export class StagePanel {
  constructor(opts) {
    this.el = opts.el;
    this.cb = opts.cb; // { getStore, getFileRuntime, onPlayAudio, onExportPng, onExportWav, onTogglePlay, isPlaying, isMuted, onToggleMute }

    this.pixelCanvas = this.el.querySelector("#sp-pixel-canvas");
    this.pixelCtx = this.pixelCanvas.getContext("2d");
    this.waveCanvas = this.el.querySelector("#sp-wave-canvas");
    this.waveCtx = this.waveCanvas.getContext("2d");

    this.metaAnchorEl = this.el.querySelector("#sp-meta-anchor");
    this.anchorSel = this.el.querySelector("#sp-anchor");
    this.sceneSel = this.el.querySelector("#sp-scene");
    this.zoomSel = this.el.querySelector("#sp-zoom");
    this.triggerInp = this.el.querySelector("#sp-trigger");
    this.triggerValEl = this.el.querySelector("#sp-trigger-val");
    this.playBtn = this.el.querySelector("#sp-btn-play");
    this.muteBtn = this.el.querySelector("#sp-btn-mute");
    this.frameReadoutEl = this.el.querySelector("#sp-frame-readout");

    this._vfxScratch = document.createElement("canvas");
    this._vfxScratch.width = 128;
    this._vfxScratch.height = 128;
    this._vfxScratchCtx = this._vfxScratch.getContext("2d");

    this._initControls();
  }

  _initControls() {
    this.sceneSel.innerHTML = STAGE_SCENES.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join("");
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
      if (store) store.updateStage({ zoom: parseInt(this.zoomSel.value, 10) || 2 });
    });
    this.triggerInp.addEventListener("input", () => {
      const v = parseInt(this.triggerInp.value, 10) || 0;
      this.triggerValEl.textContent = `第 ${v} 帧`;
      const store = this.cb.getStore();
      if (store) store.updateStage({ triggerFrame: v });
    });
    this.playBtn.addEventListener("click", () => {
      this.cb.onTogglePlay();
      this.syncMeta();
    });
    this.muteBtn.addEventListener("click", () => {
      this.cb.onToggleMute();
      this.syncMeta();
    });
    this.waveCanvas.addEventListener("click", () => this.cb.onPlayAudio());
    this.el.querySelector("#sp-btn-png").addEventListener("click", () => this.cb.onExportPng());
    this.el.querySelector("#sp-btn-wav").addEventListener("click", () => this.cb.onExportWav());
    this.el.querySelector("#sp-btn-mp4")?.addEventListener("click", () => this.cb.onExportMp4?.());
  }

  syncMeta() {
    const store = this.cb.getStore();
    this.playBtn.textContent = this.cb.isPlaying() ? "暂停" : "播放";
    this.muteBtn.textContent = this.cb.isMuted() ? "已静音" : "音效开";
    this.muteBtn.classList.toggle("active", !this.cb.isMuted());

    if (!store) return;
    const f = store.file;
    const anchor = f.anchor?.type || "weapon";
    const normalizedAnchor = ["weapon", "target", "ground", "caster_to_target", "body"].includes(anchor) ? anchor : "weapon";

    if (this.metaAnchorEl) this.metaAnchorEl.textContent = ANCHOR_LABELS[normalizedAnchor] || "纯特效";
    if (this.anchorSel) this.anchorSel.value = normalizedAnchor;
    this.sceneSel.value = f.stage?.scene || "cathedral";
    this.zoomSel.value = String(f.stage?.zoom || 2);
    const tf = f.stage?.triggerFrame ?? 6;
    this.triggerInp.value = String(tf);
    this.triggerValEl.textContent = `第 ${tf} 帧`;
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

  _clearPreview() {
    this.pixelCtx.clearRect(0, 0, this.pixelCanvas.width, this.pixelCanvas.height);
    this.waveCtx.clearRect(0, 0, this.waveCanvas.width, this.waveCanvas.height);
    if (this.frameReadoutEl) this.frameReadoutEl.textContent = "帧 -- / --";
  }

  renderFrameToCanvas(ctx, cw, ch, frameIndex, nowSec = 0) {
    const store = this.cb.getStore();
    const rt = this.cb.getFileRuntime();
    if (!store || !rt?.render || !rt.render.frameCount) return false;
    const f = store.file;
    const { width: W, height: H, frameCount: N } = rt.render;
    const curF = clamp(frameIndex, 0, N - 1);
    const frameData = rt.render.frames?.[curF];
    if (!frameData) return false;
    this._ensureScratchSize(W, H);
    const anchor = f.anchor?.type || "weapon";
    const sceneId = f.stage?.scene || "cathedral";
    const triggerFrame = f.stage?.triggerFrame ?? 6;
    const baseZoom = clamp(f.stage?.zoom ?? 2, 1, 3);
    const zoom = baseZoom * (cw / 320);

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

    let vfxDrawX = (cw - W * zoom) * 0.5;
    let vfxDrawY = (ch - H * zoom) * 0.5;
    if (anchor === "ground") vfxDrawY += 22 * (ch / 320);

    const isProjectile = anchor === "caster_to_target";
    let hitTrigger = triggerFrame;
    if (isProjectile && Array.isArray(rt.render.telemetry)) {
      const hitPt = rt.render.telemetry.find(t => (t.impact || 0) >= 0.7);
      if (hitPt) hitTrigger = hitPt.frame;
    }

    const backPixels = frameData.back;
    if (backPixels) {
      this._vfxScratchCtx.putImageData(new ImageData(backPixels, W, H), 0, 0);
      ctx.drawImage(this._vfxScratch, Math.round(vfxDrawX), Math.round(vfxDrawY), Math.round(W * zoom), Math.round(H * zoom));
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
    } else if (anchor === "target" || anchor === "ground") {
      ctx.save();
      ctx.scale(cw / logicalW, ch / logicalH);
      drawTrainingDummy(ctx, logicalW * 0.5, logicalH * 0.76, curF, triggerFrame);
      ctx.restore();
    }

    const frontPixels = frameData.front;
    if (frontPixels) {
      this._vfxScratchCtx.putImageData(new ImageData(frontPixels, W, H), 0, 0);
      ctx.drawImage(this._vfxScratch, Math.round(vfxDrawX), Math.round(vfxDrawY), Math.round(W * zoom), Math.round(H * zoom));
    }
    ctx.restore();
    return true;
  }

  tick(dt, nowSec) {
    const store = this.cb.getStore();
    const rt = this.cb.getFileRuntime();
    if (!store || !rt?.render || !rt.render.frameCount) {
      if (this._hadRender) {
        this._clearPreview();
        this._hadRender = false;
      }
      return;
    }
    this._hadRender = true;

    // Skip expensive pixel redraws when stage drawer is collapsed
    if (this.el.closest(".stage-collapsed")) return;

    const { frameCount: N } = rt.render;
    const maxTrig = String(Math.max(1, N - 1));
    if (this.triggerInp && this.triggerInp.max !== maxTrig) {
      this.triggerInp.max = maxTrig;
    }
    const curF = clamp(rt.frame, 0, N - 1);

    this.renderFrameToCanvas(this.pixelCtx, this.pixelCanvas.width, this.pixelCanvas.height, curF, nowSec);

    if (rt.baked) {
      const prog = ((curF + 0.5) / (rt.render.fps || 24)) / Math.max(0.01, rt.baked.durationSec);
      this._paintWave(rt.baked.wetPeaks, prog, this.cb.isPlaying());
    } else {
      this._paintWave(null, 0, false);
    }
    this.frameReadoutEl.textContent = `帧 ${String(curF + 1).padStart(2, "0")} / ${N} · ${rt.render.fps} fps`;
  }
}
