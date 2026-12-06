/**
 * Procedural Variant Matrix Modal (6-up Deterministic Remix Explorer).
 * - Uses `remixVfxFile` + `renderClipFrames(..., [peakFrame])` + `inspectVfxRender`
 * - Zero `Math.random()` (deterministic seed++ stepping)
 * - Supports Apply to Current (preserving 50-step Undo) and Save as New .vfx.json
 */
import { remixVfxFile } from "../sdk/core/remix.js";
import { compileVfxFile } from "../sdk/core/vfx-file.js";
import { renderClipFrames } from "../sdk/core/pipeline.js";
import { inspectVfxRender } from "../sdk/core/inspector.js";
import { composeRenderFramesRgba } from "../sdk/export/index.js";
import { clamp } from "../sdk/core/math.js";
import { esc } from "./html.js";

// @section hash_seed_from_id | 由工程标识符计算确定性初始变体种子
function hashSeedFromId(str) {
  const s = String(str || "vfx");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 90000) + 1000;
}

// @section resolve_peak_frame | 按舞台触发帧与图层峰值帧解析缩略图采样帧号
function resolvePeakFrame(fileObj, compiled, preferredPeak = null) {
  const N = Math.max(1, compiled?.clip?.frameCount || 20);
  if (Number.isInteger(preferredPeak) && preferredPeak >= 0 && preferredPeak < N) {
    return preferredPeak;
  }
  for (const layer of compiled?.layers || []) {
    if (Number.isFinite(layer?.peakFrame)) {
      return clamp(Math.round(layer.peakFrame), 0, N - 1);
    }
  }
  if (Number.isInteger(fileObj?.stage?.triggerFrame)) {
    return clamp(fileObj.stage.triggerFrame, 0, N - 1);
  }
  return clamp(Math.floor(N * 0.45), 0, N - 1);
}

// @section grade_badge_class | 将质量等级映射为视觉样式类名
function gradeBadgeClass(grade) {
  if (grade === "S" || grade === "A") return "ok";
  if (grade === "B") return "mid";
  return "warn";
}

// @section remix_modal_class | 一键变体矩阵模态弹窗控制器
export class RemixModal {
  constructor({ getStore, getRegistry, getPreferredPeakFrame, onApplyVariant, onSaveAsVariant, onToast }) {
    this.getStore = getStore;
    this.getRegistry = getRegistry;
    this.getPreferredPeakFrame = getPreferredPeakFrame;
    this.onApplyVariant = onApplyVariant;
    this.onSaveAsVariant = onSaveAsVariant;
    this.onToast = onToast;

    this.seed = 1337;
    this.busy = false;
    this.variants = [];
    this.opts = {
      varyPalette: true,
      varyElement: true,
      varyTrait: false,
      varySymmetry: false,
      hueShift: 0
    };

    this.el = this._buildDom();
    document.body.appendChild(this.el);

    window.addEventListener("keydown", e => {
      if (e.defaultPrevented || !this.isOpen || this.busy) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        this.close();
      }
    });
  }

  // @section is_open_getter | 返回变体矩阵弹窗当前是否处于打开状态
  get isOpen() {
    return !this.el.classList.contains("hidden");
  }

  // @section build_dom | 自挂载变体矩阵弹窗结构并绑定交互事件
  _buildDom() {
    const wrap = document.createElement("div");
    wrap.id = "remix-modal";
    wrap.className = "rx-backdrop hidden";
    wrap.innerHTML = `
      <div class="rx-dialog" role="dialog" aria-modal="true" aria-labelledby="rx-title">
        <div class="rx-head">
          <div class="rx-head-l">
            <span class="rx-title" id="rx-title">程序化变体矩阵</span>
            <span class="rx-seed-pill" id="rx-seed-pill">Seed #1337</span>
          </div>
          <div class="rx-head-r">
            <button type="button" id="rx-btn-reroll" class="tbtn sm primary">换一批</button>
            <button type="button" class="ibtn" id="rx-close" title="关闭 (Esc)" aria-label="关闭">×</button>
          </div>
        </div>
        <div class="rx-controls">
          <label class="rx-chk"><input type="checkbox" id="rx-vary-palette" checked /><span>色板变异</span></label>
          <label class="rx-chk"><input type="checkbox" id="rx-vary-element" checked /><span>元素变异</span></label>
          <label class="rx-chk"><input type="checkbox" id="rx-vary-trait" /><span>特性变异</span></label>
          <label class="rx-chk"><input type="checkbox" id="rx-vary-symmetry" /><span>对称变异</span></label>
          <label class="rx-hue-wrap">
            <span>色相步进</span>
            <select id="rx-hue-shift" class="sb-select rx-hue-sel">
              <option value="0" selected>关闭 (0°)</option>
              <option value="30">+30°</option>
              <option value="60">+60°</option>
              <option value="90">+90°</option>
              <option value="120">+120°</option>
            </select>
          </label>
        </div>
        <div class="rx-grid" id="rx-grid"></div>
        <div class="rx-foot">
          <span class="rx-foot-hint" id="rx-status">点击卡片下方按钮即可应用（支持 50 步撤销）或另存为新特效文件</span>
          <button type="button" id="rx-cancel" class="tbtn sm">关闭</button>
        </div>
      </div>
    `;

    wrap.querySelector("#rx-close").addEventListener("click", () => this.close());
    wrap.querySelector("#rx-cancel").addEventListener("click", () => this.close());
    wrap.addEventListener("click", e => {
      if (e.target === wrap) this.close();
    });

    const syncOptsAndRender = () => {
      this.opts.varyPalette = Boolean(wrap.querySelector("#rx-vary-palette").checked);
      this.opts.varyElement = Boolean(wrap.querySelector("#rx-vary-element").checked);
      this.opts.varyTrait = Boolean(wrap.querySelector("#rx-vary-trait").checked);
      this.opts.varySymmetry = Boolean(wrap.querySelector("#rx-vary-symmetry").checked);
      this.opts.hueShift = parseInt(wrap.querySelector("#rx-hue-shift").value, 10) || 0;
      this.regenerate();
    };

    wrap.querySelector("#rx-vary-palette").addEventListener("change", syncOptsAndRender);
    wrap.querySelector("#rx-vary-element").addEventListener("change", syncOptsAndRender);
    wrap.querySelector("#rx-vary-trait").addEventListener("change", syncOptsAndRender);
    wrap.querySelector("#rx-vary-symmetry").addEventListener("change", syncOptsAndRender);
    wrap.querySelector("#rx-hue-shift").addEventListener("change", syncOptsAndRender);

    wrap.querySelector("#rx-btn-reroll").addEventListener("click", () => {
      this.seed = (this.seed + 1) >>> 0;
      this.regenerate();
    });

    return wrap;
  }

  // @section open_modal | 打开变体矩阵弹窗并基于当前工程初始化确定性种子
  open() {
    const store = this.getStore();
    if (!store?.file) {
      this.onToast?.("请先打开一个特效工程");
      return;
    }
    this.seed = hashSeedFromId(store.file.id || store.file.name);
    this.el.classList.remove("hidden");
    this.regenerate();
  }

  // @section close_modal | 关闭变体矩阵弹窗
  close() {
    if (this.busy) return;
    this.el.classList.add("hidden");
  }

  // @section regenerate_variants | 确定性生成六组变体并极速渲染峰值帧缩略图与质量分
  regenerate() {
    const store = this.getStore();
    const registry = this.getRegistry();
    const grid = this.el.querySelector("#rx-grid");
    const seedPill = this.el.querySelector("#rx-seed-pill");
    const statusEl = this.el.querySelector("#rx-status");
    if (!store?.file || !registry || !grid) return;

    if (seedPill) seedPill.textContent = `Seed #${this.seed}`;
    const t0 = performance.now();
    const result = remixVfxFile(store.file, registry, {
      count: 6,
      seed: this.seed,
      varySeed: true,
      varyPalette: this.opts.varyPalette,
      varyElement: this.opts.varyElement,
      varyTrait: this.opts.varyTrait,
      varySymmetry: this.opts.varySymmetry,
      hueShift: this.opts.hueShift
    });
    this.variants = result.variants || [];
    grid.innerHTML = "";

    const preferredPeak = this.getPreferredPeakFrame ? this.getPreferredPeakFrame() : null;

    // @section render_variant_cards | 逐项渲染单帧预览画布并挂载应用与另存操作
    for (let i = 0; i < this.variants.length; i++) {
      const item = this.variants[i];
      const compiled = compileVfxFile(item.file, registry);
      const peakFrame = resolvePeakFrame(item.file, compiled, preferredPeak);
      const fastRender = renderClipFrames(compiled, registry, [peakFrame]);
      const report = inspectVfxRender(fastRender);
      const rgbaList = composeRenderFramesRgba(fastRender);
      const thumbRgba = rgbaList[0];

      const card = document.createElement("div");
      card.className = "rx-card";
      const gCls = gradeBadgeClass(report.grade);
      const covPct = (report.visual.peakCoverage * 100).toFixed(1);
      card.innerHTML = `
        <div class="rx-thumb-wrap">
          <canvas class="rx-thumb" width="${fastRender.width}" height="${fastRender.height}"></canvas>
          <span class="rx-score-badge ${gCls}" title="综合质量分 ${report.score} · 覆盖率 ${covPct}%">${esc(report.grade)} · ${report.score}</span>
          <span class="rx-frame-badge">F${peakFrame + 1}</span>
        </div>
        <div class="rx-card-meta">
          <div class="rx-card-title">#${i + 1} · ${esc(item.label)}</div>
          <div class="rx-card-sub">覆盖 ${covPct}% · ${report.warnings.length} 告警</div>
        </div>
        <div class="rx-card-acts">
          <button type="button" class="tbtn xs primary" data-act="apply">应用到当前</button>
          <button type="button" class="tbtn xs" data-act="save-as">另存为新特效</button>
        </div>
      `;

      const cv = card.querySelector("canvas");
      const g = cv.getContext("2d");
      if (thumbRgba) {
        g.putImageData(new ImageData(new Uint8ClampedArray(thumbRgba), fastRender.width, fastRender.height), 0, 0);
      }

      card.querySelector("[data-act='apply']").addEventListener("click", () => {
        if (this.busy) return;
        this.onApplyVariant?.(item.file, item);
        this.close();
      });

      const saveBtn = card.querySelector("[data-act='save-as']");
      saveBtn.addEventListener("click", async () => {
        if (this.busy) return;
        this.busy = true;
        saveBtn.disabled = true;
        saveBtn.textContent = "保存中...";
        try {
          await this.onSaveAsVariant?.(item.file, i + 1, item);
          this.busy = false;
          this.close();
        } catch (err) {
          this.busy = false;
          saveBtn.disabled = false;
          saveBtn.textContent = "另存为新特效";
          this.onToast?.(`另存变体失败：${err?.message || err}`);
        }
      });

      grid.appendChild(card);
    }

    const elapsed = (performance.now() - t0).toFixed(1);
    if (statusEl) {
      statusEl.textContent = `已生成 ${this.variants.length} 组确定性变体（峰值帧极速预览耗时 ${elapsed} ms）`;
    }
  }
}
