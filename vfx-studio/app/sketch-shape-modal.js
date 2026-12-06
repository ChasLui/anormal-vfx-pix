/**
 * Multi-Curve Custom Shape Studio Modal (V9.5 — Auto-Correct + Split AI / Brush Modes).
 * - Live pointer stabilization + auto-correction (line snap, cubic Bézier fit, Taubin smoothing)
 * - Explicitly split into two independent workflows:
 *     1. "文生特效" (AI Mode): Draw curves + timeline + per-curve intent notes -> directly invoke
 *        body-design (+ optional audio-design) Skill via /api/generate with fast/deep mode,
 *        live 128x128 preview, audio audition, surgical SEARCH/REPLACE edits, and 1-click revert.
 *     2. "预设笔触" (Brush Mode): Assign preset texture brushes + peak width -> real-time preview
 *        and save as a reusable custom_shape preset.
 */
import { clamp, lerp } from "../sdk/core/math.js";
import { ArcCurve } from "../sdk/core/bezier.js";
import {
  CURVE_COLORS,
  stabilizePoint,
  correctFreehandStroke,
  smoothExistingCurve,
  fitCurveToBezier,
  sampleCatmullRom,
  sampleEllipsePoints,
  summarizeCurveGeometry
} from "../sdk/core/custom-shape.js";
import { renderClipFrame } from "../sdk/core/pipeline.js";
import { AiTracePanel } from "./ai-trace-panel.js";
import { esc, safeHex } from "./html.js";

const SVG_NS = "http://www.w3.org/2000/svg";
// @section svg_el | 创建带属性映射的 SVG 绘图矢量节点
function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

const CORRECT_LABELS = {
  off: "关闭",
  light: "轻度",
  standard: "标准",
  strong: "强力"
};

const FITTED_LABELS = {
  line: "直线拉直",
  bezier: "贝塞尔",
  smooth: "平滑轨迹",
  ellipse: "范围轮廓",
  raw: "原始笔迹"
};

// @section sketch_shape_modal_class | 多曲线与椭圆分镜画板及蓝图文生特效弹窗
export class SketchShapeModal {
  constructor({
    getRegistry,
    fsClient,
    onSavePreset,
    onGeneratedBody,
    onAuditionBody,
    onExportSkillRequest,
    onOpenAiSettings,
    onToast
  }) {
    this.getRegistry = getRegistry;
    this.fsClient = fsClient;
    this.onSavePreset = onSavePreset;
    this.onGeneratedBody = onGeneratedBody;
    this.onAuditionBody = onAuditionBody;
    this.onExportSkillRequest = onExportSkillRequest;
    this.onOpenAiSettings = onOpenAiSettings || null;
    this.onToast = onToast || (() => {});

    this.isOpen = false;
    this.workMode = "ai"; // "ai" | "brush"
    this.autoCorrect = "standard"; // "off" | "light" | "standard" | "strong"
    this.aiMode = "fast"; // "fast" | "deep"
    this.customAudio = false;
    this.previewLayer = "overlay"; // "blueprint" | "overlay" | "ai"

    this.editingShapeId = null;
    this.boundNodeId = null;
    this.linkedAsset = null; // { kind: "body", id, name, hasBackup }
    this.shapeName = "自定义形态";
    this.globalPrompt = "";
    this.fps = 24;
    this.frameCount = 24;
    this.curFrame = 6;
    this.playing = false;
    this.busy = false;
    this.tool = "freehand"; // "freehand" | "pen" | "select"
    this.curves = [];
    this.selectedId = null;
    this.draft = null;
    this.drag = null;
    this._undoStack = [];
    this._redoStack = [];
    this._playTimer = null;
    this._stageTimer = null;
    this._tlDragCleanup = null;
    this._scratchBuf = null;
    this._scratchImg = null;
    this._savingPreset = false;
    this._exportingSkill = false;

    this.el = this._buildDom();
    document.body.appendChild(this.el);
    this._bindStage();
  }

  _cancelTimelineDrag() {
    if (this._tlDragCleanup) {
      const fn = this._tlDragCleanup;
      this._tlDragCleanup = null;
      fn();
    }
  }

  _buildDom() {
    const wrap = document.createElement("div");
    wrap.id = "sketch-modal";
    wrap.className = "sk-backdrop hidden";
    wrap.innerHTML = `
      <div class="sk-dialog" role="dialog" aria-modal="true" aria-label="多曲线画板">
        <div class="sk-head">
          <div class="sk-head-l">
            <span class="sk-badge">多曲线画板</span>
            <input id="sk-name" class="sb-search sk-name-inp" type="text" value="自定义形态" placeholder="主体名称..." />
            <div class="sk-mode-seg" id="sk-work-mode">
              <button type="button" class="seg-btn active" data-wmode="ai">文生特效</button>
              <button type="button" class="seg-btn" data-wmode="brush">预设笔触</button>
            </div>
          </div>
          <div class="sk-head-mid">
            <div class="sk-tools" id="sk-tool-seg">
              <button type="button" class="seg-btn active" data-tool="freehand">自由手绘</button>
              <button type="button" class="seg-btn" data-tool="pen">钢笔贝塞尔</button>
              <button type="button" class="seg-btn" data-tool="ellipse">圆/椭圆</button>
              <button type="button" class="seg-btn" data-tool="select">选择调整</button>
            </div>
            <label class="sk-correct-wrap" title="徒手绘制自动纠正强度：过滤手抖、直线吸附、平滑单弧自动拟合为可调贝塞尔">
              <span>纠正</span>
              <select id="sk-correct-sel" class="sb-select sk-correct-sel">
                <option value="off">关闭</option>
                <option value="light">轻度</option>
                <option value="standard" selected>标准</option>
                <option value="strong">强力</option>
              </select>
            </label>
          </div>
          <div class="sk-head-r">
            <select id="sk-frames-sel" class="sb-select" title="总帧数">
              <option value="20">20 帧</option>
              <option value="24" selected>24 帧</option>
              <option value="32">32 帧</option>
              <option value="40">40 帧</option>
            </select>
            <button type="button" id="sk-undo" class="tbtn sm" title="撤销 (Ctrl+Z / Cmd+Z)" disabled>撤销</button>
            <button type="button" id="sk-clear" class="tbtn sm">清空</button>
            <button type="button" id="sk-close" class="tbtn sm">关闭</button>
          </div>
        </div>

        <div class="sk-main">
          <div class="sk-stage-col">
            <div class="sk-stage-top">
              <span class="sk-stage-tag" id="sk-stage-tag">矢量蓝图模式 · 绘制曲线并在右侧写入意图</span>
              <div class="sk-preview-seg hidden" id="sk-preview-seg">
                <button type="button" class="seg-btn" data-pl="blueprint">仅蓝图</button>
                <button type="button" class="seg-btn active" data-pl="overlay">叠加对照</button>
                <button type="button" class="seg-btn" data-pl="ai">AI 成品</button>
              </div>
            </div>
            <div class="sk-stage-frame" id="sk-stage-frame">
              <canvas id="sk-canvas" width="128" height="128"></canvas>
              <svg id="sk-svg" viewBox="0 0 128 128"></svg>
            </div>
            <div class="sk-hint" id="sk-hint">按住鼠标自由绘制有方向曲线；松手后自动去抖并拟合为光滑路径</div>
          </div>

          <div class="sk-inspector">
            <div class="sk-sec-hdr">
              <span>曲线列表 (<em id="sk-curve-count">0</em>)</span>
              <span class="sk-sec-sub" id="sk-mode-badge">文生特效</span>
            </div>
            <div class="sk-curve-list" id="sk-curve-list"></div>

            <div class="sk-prop-box" id="sk-prop-box">
              <div class="sk-empty-prop">在左侧画板绘制曲线，或点击上方列表选择曲线进行配置</div>
            </div>

            <div class="sk-ai-panel" id="sk-ai-panel">
              <div class="sk-ai-head">
                <span class="gp-skill-badge" id="sk-skill-badge">Skill: body-design</span>
                <div class="sk-ai-toggles">
                  <div class="gp-mode-seg" id="sk-ai-mode-seg" title="快速模式 (~10s 直出) / 深度模式 (推理分镜高质感)">
                    <button type="button" class="gp-mode-btn active" data-aimode="fast">快速</button>
                    <button type="button" class="gp-mode-btn" data-aimode="deep">深度</button>
                  </div>
                  <button type="button" id="sk-btn-audio" class="gp-audio-btn" title="开启后联读 audio-design Skill，同步定制专属程序化 DSP 音效">定制音效</button>
                  <button type="button" id="sk-btn-ai-cfg" class="gp-audio-btn" title="打开统一 AI 通道配置与连通性测试">AI 配置</button>
                </div>
              </div>

              <div class="field-row">
                <div class="field-top"><span>整体主体描述（可选）</span></div>
                <input id="sk-global-prompt" class="sk-inp" type="text" placeholder="例如：万剑归宗剑阵爆发、暗影裂隙召唤..." />
              </div>

              <div id="sk-edit-box" class="sk-edit-box hidden">
                <div class="sk-linked-bar">
                  <span class="sk-linked-lbl" id="sk-linked-lbl">已关联主体</span>
                  <button type="button" id="sk-btn-revert" class="gp-audio-btn hidden" title="撤销上次修改，恢复上一版">撤销</button>
                </div>
                <input id="sk-edit-prompt" class="sk-inp" type="text" placeholder="输入局部修改意见（如：飞剑更密集、末端加爆裂冲击环）..." />
                <div class="sk-ai-acts">
                  <button type="button" id="sk-btn-apply-edit" class="tbtn sm primary" style="flex:1;justify-content:center;">应用修改</button>
                  <button type="button" id="sk-btn-regen" class="tbtn sm" title="按当前全部曲线与备注重新生成（旧版自动备份可撤销）">按曲线重生成</button>
                </div>
              </div>

              <div id="sk-create-box" class="sk-ai-acts">
                <button type="button" id="sk-btn-generate" class="tbtn sm primary" style="flex:1;justify-content:center;">AI 生成特效主体</button>
              </div>

              <div id="sk-trace-host"></div>
            </div>
          </div>
        </div>

        <div class="sk-timeline">
          <div class="sk-tl-bar">
            <div class="sk-tl-ctrl">
              <button type="button" id="sk-play" class="tbtn sm">播放</button>
              <button type="button" id="sk-prev" class="tbtn sm">上一帧</button>
              <button type="button" id="sk-next" class="tbtn sm">下一帧</button>
              <button type="button" id="sk-audition" class="tbtn sm hidden" title="试听当前 AI 主体音效">试听音效</button>
              <span id="sk-frame-readout" class="mono-sm">帧 01 / 24</span>
            </div>
            <div class="sk-tl-actions">
              <button type="button" id="sk-export-skill" class="tbtn sm" title="导出结构化 JSON 任务包供外部 Skill 使用">导出 JSON 任务包</button>
              <button type="button" id="sk-save-preset" class="tbtn sm primary hidden">保存为形态预设</button>
            </div>
          </div>
          <div class="sk-tracks" id="sk-tracks"></div>
        </div>
      </div>
    `;

    // Close & basic header controls
    wrap.querySelector("#sk-close").addEventListener("click", () => this.close());
    wrap.querySelector("#sk-name").addEventListener("input", e => { this.shapeName = e.target.value; });
    wrap.querySelector("#sk-global-prompt").addEventListener("input", e => { this.globalPrompt = e.target.value; });
    wrap.querySelector("#sk-frames-sel").addEventListener("change", e => {
      this.frameCount = parseInt(e.target.value, 10) || 24;
      this.curFrame = clamp(this.curFrame, 0, this.frameCount - 1);
      const maxF = this.frameCount - 1;
      for (const c of this.curves) {
        c.frameStart = clamp(Number(c.frameStart) || 0, 0, Math.max(0, maxF - 1));
        c.frameEnd = clamp(Number(c.frameEnd) || maxF, Math.min(maxF, c.frameStart + 1), maxF);
        c.peakFrame = clamp(Number(c.peakFrame) || Math.round((c.frameStart + c.frameEnd) * 0.5), c.frameStart, c.frameEnd);
      }
      this._renderAll();
    });
    wrap.querySelector("#sk-correct-sel").addEventListener("change", e => {
      this.autoCorrect = e.target.value || "standard";
      this._syncHint();
    });
    wrap.querySelector("#sk-undo").addEventListener("click", () => this.undo());
    wrap.querySelector("#sk-clear").addEventListener("click", () => {
      if (this.busy || !this.curves.length) return;
      if (!window.confirm("确定清空画板上的全部曲线吗？")) return;
      this._pushHistory();
      this.curves = [];
      this.selectedId = null;
      this._renderAll();
    });

    // Work Mode switch: AI vs Preset Brush
    wrap.querySelectorAll("#sk-work-mode .seg-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        if (this.busy) return;
        this.workMode = btn.dataset.wmode === "brush" ? "brush" : "ai";
        this._syncModeUi();
        this._renderAll();
      });
    });

    // Drawing tool switch
    wrap.querySelectorAll("#sk-tool-seg .seg-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        this.tool = btn.dataset.tool;
        wrap.querySelectorAll("#sk-tool-seg .seg-btn").forEach(b => b.classList.toggle("active", b.dataset.tool === this.tool));
        this._syncHint();
      });
    });

    // AI Preview layer switch (blueprint / overlay / ai)
    wrap.querySelectorAll("#sk-preview-seg .seg-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        this.previewLayer = btn.dataset.pl;
        wrap.querySelectorAll("#sk-preview-seg .seg-btn").forEach(b => b.classList.toggle("active", b.dataset.pl === this.previewLayer));
        this._renderCanvas();
        this._renderOverlay();
      });
    });

    // AI fast/deep & customAudio toggles
    wrap.querySelectorAll("#sk-ai-mode-seg .gp-mode-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        if (this.busy) return;
        this.aiMode = btn.dataset.aimode === "deep" ? "deep" : "fast";
        wrap.querySelectorAll("#sk-ai-mode-seg .gp-mode-btn").forEach(b => b.classList.toggle("active", b.dataset.aimode === this.aiMode));
      });
    });
    wrap.querySelector("#sk-btn-audio").addEventListener("click", () => {
      if (this.busy) return;
      this.customAudio = !this.customAudio;
      this._syncAiPanelUi();
    });
    wrap.querySelector("#sk-btn-ai-cfg")?.addEventListener("click", () => {
      this.onOpenAiSettings?.();
    });

    this.trace = new AiTracePanel({
      container: wrap.querySelector("#sk-trace-host"),
      onCancel: () => {
        if (this._handoffAbortCtrl) {
          this._handoffAbortCtrl.abort();
          this._handoffAbortCtrl = null;
        }
        if (this._abortCtrl) {
          this._abortCtrl.abort();
          this._abortCtrl = null;
        }
      },
      onHandoff: jobId => {
        if (this._handoffAbortCtrl) this._handoffAbortCtrl.abort();
        const ctrl = new AbortController();
        this._handoffAbortCtrl = ctrl;
        this.fsClient.requestGenerateHandoff(jobId, { signal: ctrl.signal }).catch(err => {
          this.trace.resetHandoff();
          if (!err?.cancelled) this.onToast(`切换失败：${err.message}`);
        }).finally(() => {
          if (this._handoffAbortCtrl === ctrl) this._handoffAbortCtrl = null;
        });
      },
      onResume: ({ thinkingText, context }) => {
        if (context?.action === "edit") {
          this._runAiSurgicalEdit({ resumeThinking: thinkingText });
        } else {
          this._runAiGenerate({ regenerate: Boolean(context?.regenerate), resumeThinking: thinkingText });
        }
      }
    });

    // AI actions
    wrap.querySelector("#sk-btn-generate").addEventListener("click", () => this._runAiGenerate({ regenerate: false }));
    wrap.querySelector("#sk-btn-apply-edit").addEventListener("click", () => this._runAiSurgicalEdit());
    wrap.querySelector("#sk-btn-regen").addEventListener("click", () => this._runAiGenerate({ regenerate: true }));
    wrap.querySelector("#sk-btn-revert").addEventListener("click", () => this._runAiRevert());
    wrap.querySelector("#sk-edit-prompt").addEventListener("keydown", e => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        this._runAiSurgicalEdit();
      }
    });

    // Playback & audio audition
    wrap.querySelector("#sk-play").addEventListener("click", () => this._togglePlay());
    wrap.querySelector("#sk-prev").addEventListener("click", () => this._step(-1));
    wrap.querySelector("#sk-next").addEventListener("click", () => this._step(1));
    wrap.querySelector("#sk-audition").addEventListener("click", () => {
      if (this.linkedAsset?.id) this.onAuditionBody?.(this.linkedAsset, this.frameCount, this.fps);
    });

    // Preset save & JSON export
    const savePresetBtn = wrap.querySelector("#sk-save-preset");
    savePresetBtn.addEventListener("click", async () => {
      if (this.busy || this._savingPreset) return;
      if (!this.curves.length) {
        this.onToast("请先在画板中绘制至少一条曲线");
        return;
      }
      this._savingPreset = true;
      savePresetBtn.disabled = true;
      let ok = false;
      try {
        const name = this.el.querySelector("#sk-name").value.trim() || "自定义形态";
        const payload = {
          id: this.editingShapeId || undefined,
          name,
          fps: this.fps,
          frameCount: this.frameCount,
          curves: structuredClone(this.curves)
        };
        await this.onSavePreset(payload, this.boundNodeId);
        ok = true;
      } catch (err) {
        this.onToast(`保存自定义形态失败：${err?.message || err}`);
      } finally {
        this._savingPreset = false;
        savePresetBtn.disabled = false;
      }
      if (ok) this.close();
    });

    const exportSkillBtn = wrap.querySelector("#sk-export-skill");
    exportSkillBtn.addEventListener("click", async () => {
      if (this.busy || this._exportingSkill) return;
      if (!this.curves.length) {
        this.onToast("请先在画板中绘制曲线并填写备注上下文");
        return;
      }
      this._exportingSkill = true;
      exportSkillBtn.disabled = true;
      try {
        const name = this.el.querySelector("#sk-name").value.trim() || "自定义形态";
        await this.onExportSkillRequest({
          name,
          globalPrompt: this.globalPrompt,
          fps: this.fps,
          frameCount: this.frameCount,
          curves: structuredClone(this.curves)
        });
      } catch (err) {
        this.onToast(`导出任务包失败：${err?.message || err}`);
      } finally {
        this._exportingSkill = false;
        exportSkillBtn.disabled = false;
      }
    });

    return wrap;
  }

  _syncHint() {
    const h = this.el.querySelector("#sk-hint");
    if (this.tool === "freehand") {
      const cLbl = CORRECT_LABELS[this.autoCorrect] || "标准";
      h.textContent = this.autoCorrect === "off"
        ? "自由手绘（平滑纠正已关闭）：保留原始手绘路径"
        : `自由手绘（平滑纠正：${cLbl}）：绘制中实时稳笔，松手后 100% 自动平滑为流畅样条`;
    } else if (this.tool === "pen") {
      h.textContent = "按住从起点拖向终点生成标准贝塞尔曲线，可拖动控制手柄微调曲率";
    } else if (this.tool === "ellipse") {
      h.textContent = "按住定圆心并向外拖出椭圆范围（按住 Shift 锁定正圆），选中后可拖动缩放与旋转手柄";
    } else {
      h.textContent = "点击画板轨迹或范围选中，拖动控制点/缩放/旋转手柄微调形状";
    }
  }

  _syncModeUi() {
    const isAi = this.workMode === "ai";
    this.el.querySelectorAll("#sk-work-mode .seg-btn").forEach(b => b.classList.toggle("active", b.dataset.wmode === this.workMode));
    this.el.querySelector("#sk-mode-badge").textContent = isAi ? "文生特效" : "预设笔触";
    this.el.querySelector("#sk-ai-panel").classList.toggle("hidden", !isAi);
    this.el.querySelector("#sk-save-preset").classList.toggle("hidden", isAi);
    this.el.querySelector("#sk-export-skill").classList.toggle("hidden", !isAi);
    this._syncAiPanelUi();
  }

  _syncAiPanelUi() {
    const isAi = this.workMode === "ai";
    const isBrowser = Boolean(this.fsClient?.isBrowserMode);
    const hasLinked = Boolean(this.linkedAsset?.id);
    const audioBtn = this.el.querySelector("#sk-btn-audio");
    audioBtn.classList.toggle("hidden", isBrowser);
    audioBtn.classList.toggle("active", !isBrowser && this.customAudio);
    this.el.querySelector("#sk-skill-badge").textContent = isBrowser
      ? "Browser AI · 多曲线合成"
      : (this.customAudio ? "Skill: body-design + audio" : "Skill: body-design");

    this.el.querySelector("#sk-edit-box").classList.toggle("hidden", !hasLinked);
    this.el.querySelector("#sk-create-box").classList.toggle("hidden", hasLinked);
    this.el.querySelector("#sk-preview-seg").classList.toggle("hidden", !(isAi && hasLinked));
    this.el.querySelector("#sk-audition").classList.toggle("hidden", !(isAi && hasLinked));

    const stageTag = this.el.querySelector("#sk-stage-tag");
    if (!isAi) {
      stageTag.textContent = "预设笔触模式 · 实时渲染当前帧像素效果";
    } else if (hasLinked) {
      stageTag.textContent = `已生成 AI 主体 · ${this.linkedAsset.name || this.linkedAsset.id}`;
      this.el.querySelector("#sk-linked-lbl").textContent = `已关联：${this.linkedAsset.name || this.linkedAsset.id}`;
      this.el.querySelector("#sk-btn-revert").classList.toggle("hidden", !this.linkedAsset.hasBackup);
    } else {
      stageTag.textContent = "矢量蓝图模式 · 绘制曲线并在右侧填写备注，直接驱动 AI 生成";
    }

    this.el.querySelectorAll("#sk-preview-seg .seg-btn").forEach(b => b.classList.toggle("active", b.dataset.pl === this.previewLayer));
  }

  _setStatus(text, { loading = false, error = false, cancellable = false } = {}) {
    this.trace?.setStatus(text, { loading, error, cancellable });
  }

  _setBusy(flag) {
    this.busy = flag;
    for (const id of ["#sk-btn-generate", "#sk-btn-apply-edit", "#sk-btn-regen", "#sk-btn-revert"]) {
      const btn = this.el.querySelector(id);
      if (btn) btn.disabled = flag;
    }
  }

  _buildSketchContext() {
    const name = this.el.querySelector("#sk-name").value.trim() || "自定义特效主体";
    const summarized = this.curves.map(c => summarizeCurveGeometry(c, this.frameCount, this.fps));
    return {
      name,
      globalPrompt: this.globalPrompt.trim(),
      fps: this.fps,
      frameCount: this.frameCount,
      curves: summarized,
      rawSketch: {
        name,
        globalPrompt: this.globalPrompt.trim(),
        fps: this.fps,
        frameCount: this.frameCount,
        curves: structuredClone(this.curves)
      }
    };
  }

  async _runAiGenerate({ regenerate = false, resumeThinking = "" } = {}) {
    if (this.busy) return;
    if (!this.curves.length) {
      this._setStatus("请先在左侧画板绘制至少一条曲线", { error: true });
      return;
    }
    const sketchContext = this._buildSketchContext();
    const hasNotes = sketchContext.curves.some(c => c.note) || Boolean(sketchContext.globalPrompt);
    const prompt = sketchContext.globalPrompt
      || sketchContext.curves.map(c => `曲线#${c.index}:${c.note || "能量轨迹"}`).join("；")
      || sketchContext.name;
    if (!hasNotes) {
      this.onToast("提示：为曲线补充备注可让 AI 更精准理解特效意图");
    }

    const modeLabel = this.aiMode === "deep" ? "深度模式" : "快速模式";
    const cleanResume = String(resumeThinking || "").trim();
    this._setBusy(true);
    this._abortCtrl = new AbortController();
    const startMs = Date.now();
    let liveStage = cleanResume
      ? `[${modeLabel}] 已载入思考方案 (${cleanResume.length} 字符)，跳过思考直接生成代码...`
      : `[${modeLabel}] 正在打包 ${sketchContext.curves.length} 条曲线蓝图并请求模型...`;
    const resumeCtx = { action: "generate", regenerate };
    this.trace.startRun({
      initialText: liveStage,
      initialThinking: cleanResume,
      resumeContext: resumeCtx,
      startMs
    });
    const renderProgress = () => {
      const sec = Math.floor((Date.now() - startMs) / 1000);
      this._setStatus(`${liveStage} (${sec}s)`, { loading: true, cancellable: true });
    };
    renderProgress();
    clearInterval(this._stageTimer);
    this._stageTimer = setInterval(renderProgress, 1000);

    try {
      const res = await this.fsClient.generateAsset("body", prompt, {
        mode: this.aiMode,
        customAudio: this.customAudio,
        editAsset: (regenerate && this.linkedAsset) ? { kind: "body", id: this.linkedAsset.id } : null,
        sketchContext,
        regenerateWithSketch: regenerate && Boolean(this.linkedAsset),
        resumeThinking: cleanResume,
        signal: this._abortCtrl.signal,
        onMeta: meta => this.trace.setMeta(meta),
        onProgress: ev => {
          this.trace.pushProgress(ev);
          if (ev?.text) {
            liveStage = ev.text;
            renderProgress();
          }
        }
      });
      this._abortCtrl = null;
      clearInterval(this._stageTimer);
      this._stageTimer = null;
      this._setStatus("验收通过，正在热加载预览...", { loading: true });
      await this.onGeneratedBody(res);
      if (res.browserDeclarative && res.shape) {
        this.editingShapeId = res.shape.id;
        if (Array.isArray(res.shape.curves) && res.shape.curves.length) {
          this.curves = structuredClone(res.shape.curves);
          if (!this.curves.some(c => c.id === this.selectedId)) {
            this.selectedId = this.curves[0]?.id || null;
          }
        }
        this.linkedAsset = {
          kind: "custom_shape",
          id: res.shape.id,
          name: res.shape.name,
          hasBackup: false,
          paletteId: res.customPalette?.id || "mono",
          shape: res.shape
        };
      } else {
        this.linkedAsset = {
          kind: "body",
          id: res.entry.id,
          name: res.entry.name,
          hasBackup: Boolean(res.entry.hasBackup)
        };
      }
      this.previewLayer = "overlay";
      this._setBusy(false);
      this.trace.finishSuccess("验收通过，已热加载至预览");
      this._syncAiPanelUi();
      this._renderAll();
      if (this.customAudio && !res.browserDeclarative) {
        this.onAuditionBody?.(this.linkedAsset, this.frameCount, this.fps);
      }
    } catch (err) {
      if (err?.cancelled) {
        this.trace.finishError({
          text: "已取消生成",
          cancelled: true,
          resumeDraft: err?.resumeDraft || null,
          resumeContext: resumeCtx
        });
      } else {
        this.trace.finishError({
          text: `生成失败：${err.message}`,
          cancelled: false,
          resumeDraft: err?.resumeDraft || null,
          resumeContext: resumeCtx
        });
      }
    } finally {
      this._abortCtrl = null;
      if (this._handoffAbortCtrl) {
        this._handoffAbortCtrl.abort();
        this._handoffAbortCtrl = null;
      }
      if (this._stageTimer) {
        clearInterval(this._stageTimer);
        this._stageTimer = null;
      }
      this._setBusy(false);
    }
  }

  async _runAiSurgicalEdit({ resumeThinking = "" } = {}) {
    if (this.busy || !this.linkedAsset?.id) return;
    const inp = this.el.querySelector("#sk-edit-prompt");
    const editPrompt = inp.value.trim();
    if (!editPrompt) {
      this._setStatus("请输入修改意见", { error: true });
      inp.focus();
      return;
    }
    const sketchContext = this._buildSketchContext();
    const modeLabel = this.aiMode === "deep" ? "深度模式" : "快速模式";
    const cleanResume = String(resumeThinking || "").trim();
    this._setBusy(true);
    this._abortCtrl = new AbortController();
    const startMs = Date.now();
    let liveStage = cleanResume
      ? `[${modeLabel}] 已载入思考方案 (${cleanResume.length} 字符)，跳过思考直接生成补丁...`
      : `[${modeLabel}] 正在索引代码区块并请求模型...`;
    const resumeCtx = { action: "edit" };
    this.trace.startRun({
      initialText: liveStage,
      initialThinking: cleanResume,
      resumeContext: resumeCtx,
      startMs
    });
    const renderProgress = () => {
      const sec = Math.floor((Date.now() - startMs) / 1000);
      this._setStatus(`${liveStage} (${sec}s)`, { loading: true, cancellable: true });
    };
    renderProgress();
    clearInterval(this._stageTimer);
    this._stageTimer = setInterval(renderProgress, 1000);

    try {
      const res = await this.fsClient.generateAsset("body", editPrompt, {
        mode: this.aiMode,
        customAudio: this.customAudio,
        editAsset: { kind: "body", id: this.linkedAsset.id },
        sketchContext,
        resumeThinking: cleanResume,
        signal: this._abortCtrl.signal,
        onMeta: meta => this.trace.setMeta(meta),
        onProgress: ev => {
          this.trace.pushProgress(ev);
          if (ev?.text) {
            liveStage = ev.text;
            renderProgress();
          }
        }
      });
      this._abortCtrl = null;
      clearInterval(this._stageTimer);
      this._stageTimer = null;
      this._setStatus("验收通过，正在热更新预览...", { loading: true });
      await this.onGeneratedBody(res);
      if (res.browserDeclarative && res.shape) {
        this.editingShapeId = res.shape.id;
        if (Array.isArray(res.shape.curves) && res.shape.curves.length) {
          this.curves = structuredClone(res.shape.curves);
        }
        this.linkedAsset = {
          kind: "custom_shape",
          id: res.shape.id,
          name: res.shape.name,
          hasBackup: false,
          paletteId: res.customPalette?.id || "mono",
          shape: res.shape
        };
      } else {
        this.linkedAsset = {
          kind: "body",
          id: res.entry.id,
          name: res.entry.name,
          hasBackup: Boolean(res.entry.hasBackup)
        };
      }
      inp.value = "";
      this._setBusy(false);
      this.trace.finishSuccess("验收通过，已热更新预览");
      this._syncAiPanelUi();
      this._renderAll();
    } catch (err) {
      if (err?.cancelled) {
        this.trace.finishError({
          text: "已取消修改",
          cancelled: true,
          resumeDraft: err?.resumeDraft || null,
          resumeContext: resumeCtx
        });
      } else {
        this.trace.finishError({
          text: `修改失败：${err.message}`,
          cancelled: false,
          resumeDraft: err?.resumeDraft || null,
          resumeContext: resumeCtx
        });
      }
    } finally {
      this._abortCtrl = null;
      if (this._handoffAbortCtrl) {
        this._handoffAbortCtrl.abort();
        this._handoffAbortCtrl = null;
      }
      if (this._stageTimer) {
        clearInterval(this._stageTimer);
        this._stageTimer = null;
      }
      this._setBusy(false);
    }
  }

  async _runAiRevert() {
    if (this.busy || !this.linkedAsset?.id) return;
    this._setBusy(true);
    this._setStatus("正在回退至上一版本...", { loading: true });
    try {
      const res = await this.fsClient.revertGeneratedAsset("body", this.linkedAsset.id);
      await this.onGeneratedBody({ ok: true, isJson: false, edited: true, reverted: true, entry: res.entry });
      this.linkedAsset.hasBackup = Boolean(res.entry?.hasBackup);
      this._setBusy(false);
      this._setStatus("");
      this._syncAiPanelUi();
      this._renderCanvas();
    } catch (err) {
      this._setBusy(false);
      this._setStatus(`撤销失败：${err.message}`, { error: true });
    }
  }

  open(opts = {}) {
    this._cancelTimelineDrag();
    this.drag = null;
    this.draft = null;
    this.isOpen = true;
    const hasLinked = Boolean(opts.linkedAsset?.id);
    const hasPreset = Boolean(opts.shape?.id || opts.boundNodeId);
    this.workMode = opts.workMode || (hasLinked ? "ai" : (hasPreset ? "brush" : "ai"));
    this.editingShapeId = opts.shape?.id || null;
    this.boundNodeId = opts.boundNodeId || null;
    this.linkedAsset = opts.linkedAsset ? { ...opts.linkedAsset } : null;

    const src = opts.sketchData || opts.shape || {};
    this.shapeName = src.name || this.linkedAsset?.name || "自定义形态";
    this.globalPrompt = src.globalPrompt || "";
    this.fps = src.fps || 24;
    this.frameCount = src.frameCount || 24;
    this.curves = Array.isArray(src.curves) ? structuredClone(src.curves) : [];
    this.selectedId = this.curves[0]?.id || null;
    this._undoStack = [];
    this._redoStack = [];
    this._syncUndoUi();
    this.curFrame = this.curves[0]?.peakFrame ?? Math.min(6, this.frameCount - 1);
    this.playing = false;
    this.tool = "freehand";
    this.previewLayer = hasLinked ? "overlay" : "blueprint";

    this.el.querySelector("#sk-name").value = this.shapeName;
    this.el.querySelector("#sk-global-prompt").value = this.globalPrompt;
    this.el.querySelector("#sk-edit-prompt").value = "";
    this.el.querySelector("#sk-frames-sel").value = String(this.frameCount);
    this.el.querySelector("#sk-correct-sel").value = this.autoCorrect;
    this.el.querySelectorAll("#sk-tool-seg .seg-btn").forEach(b => b.classList.toggle("active", b.dataset.tool === this.tool));
    this.el.querySelector("#sk-play").textContent = "播放";
    this.trace?.reset();
    this._syncHint();
    this._syncModeUi();
    this.el.classList.remove("hidden");
    this._renderAll();
  }

  close() {
    if (this.busy) return;
    this.isOpen = false;
    this._stopPlay();
    this._cancelTimelineDrag();
    this.drag = null;
    this.draft = null;
    if (this._handoffAbortCtrl) {
      this._handoffAbortCtrl.abort();
      this._handoffAbortCtrl = null;
    }
    if (this._stageTimer) {
      clearInterval(this._stageTimer);
      this._stageTimer = null;
    }
    this.el.classList.add("hidden");
  }

  _pushHistory() {
    this._undoStack.push({
      curves: structuredClone(this.curves),
      selectedId: this.selectedId
    });
    if (this._undoStack.length > 50) this._undoStack.shift();
    this._redoStack = [];
    this._syncUndoUi();
  }

  _syncUndoUi() {
    const btn = this.el.querySelector("#sk-undo");
    if (btn) btn.disabled = this._undoStack.length === 0;
  }

  undo() {
    if (this.busy || !this._undoStack.length) return;
    this._redoStack.push({
      curves: structuredClone(this.curves),
      selectedId: this.selectedId
    });
    const snap = this._undoStack.pop();
    this.curves = snap.curves;
    this.selectedId = snap.selectedId;
    this._syncUndoUi();
    this._renderAll();
  }

  redo() {
    if (this.busy || !this._redoStack.length) return;
    this._undoStack.push({
      curves: structuredClone(this.curves),
      selectedId: this.selectedId
    });
    const snap = this._redoStack.pop();
    this.curves = snap.curves;
    this.selectedId = snap.selectedId;
    this._syncUndoUi();
    this._renderAll();
  }

  _togglePlay() {
    if (this.playing) this._stopPlay();
    else {
      this.playing = true;
      this.el.querySelector("#sk-play").textContent = "暂停";
      this._playTimer = setInterval(() => {
        this.curFrame = (this.curFrame + 1) % this.frameCount;
        this._renderCanvas();
        if (this.workMode === "ai") this._renderOverlay();
        this._renderTimelinePlayhead();
      }, Math.round(1000 / this.fps));
    }
  }

  _stopPlay() {
    this.playing = false;
    if (this._playTimer) { clearInterval(this._playTimer); this._playTimer = null; }
    this.el.querySelector("#sk-play").textContent = "播放";
  }

  _step(delta) {
    this._stopPlay();
    this.curFrame = (this.curFrame + delta + this.frameCount) % this.frameCount;
    this._renderCanvas();
    if (this.workMode === "ai") this._renderOverlay();
    this._renderTimelinePlayhead();
  }

  _clientToStage(cx, cy) {
    const r = this.el.querySelector("#sk-stage-frame").getBoundingClientRect();
    return [
      clamp(((cx - r.left) / r.width) * 128, 2, 126),
      clamp(((cy - r.top) / r.height) * 128, 2, 126)
    ];
  }

  _bindStage() {
    const frame = this.el.querySelector("#sk-stage-frame");
    frame.addEventListener("pointerdown", e => {
      if (e.button !== 0 || this.busy) return;
      const [sx, sy] = this._clientToStage(e.clientX, e.clientY);

      // Ellipse handle dragging (center / rx / ry / rot)
      const eh = e.target.closest("[data-sk-ehandle]");
      if (eh) {
        e.stopPropagation();
        const cid = eh.dataset.cid;
        const kind = eh.dataset.skEhandle;
        const c = this.curves.find(x => x.id === cid);
        if (!c || c.mode !== "ellipse") return;
        this.selectedId = cid;
        this._pushHistory();
        this.drag = { kind: `ellipse_${kind}`, curve: c };
        this._renderListAndInspector();
        return;
      }

      // Curve / Bezier / Freehand anchor handle dragging
      const h = e.target.closest("[data-sk-handle]");
      if (h) {
        e.stopPropagation();
        const cid = h.dataset.cid;
        const idx = Number(h.dataset.skHandle);
        const c = this.curves.find(x => x.id === cid);
        if (!c) return;
        this.selectedId = cid;
        this._pushHistory();
        this.drag = { kind: "handle", curve: c, idx, orig: c.points.map(p => [...p]) };
        this._renderListAndInspector();
        return;
      }

      // Clicking a curve or region selects it in select mode
      const hitCurve = e.target.closest("[data-sk-curve]");
      if (this.tool === "select" && hitCurve) {
        this.selectedId = hitCurve.dataset.skCurve;
        this._renderAll();
        return;
      }

      if (this.tool === "freehand") {
        this.draft = {
          mode: "freehand",
          rawPoints: [[sx, sy]],
          points: [[sx, sy]],
          smoothPt: [sx, sy]
        };
        this._renderOverlay();
      } else if (this.tool === "pen") {
        this.draft = { mode: "pen", p0: [sx, sy], p1: [sx, sy] };
        this._renderOverlay();
      } else if (this.tool === "ellipse") {
        this.draft = { mode: "ellipse", cx: sx, cy: sy, rx: 0, ry: 0 };
        this._renderOverlay();
      }
    });

    window.addEventListener("pointermove", e => {
      if (!this.isOpen) return;
      if (this.drag?.kind?.startsWith("ellipse_")) {
        const [sx, sy] = this._clientToStage(e.clientX, e.clientY);
        const c = this.drag.curve;
        const dx = sx - c.cx, dy = sy - c.cy;
        const rot = Number(c.rotation || 0);
        const cosR = Math.cos(rot), sinR = Math.sin(rot);
        if (this.drag.kind === "ellipse_center") {
          c.cx = Number(sx.toFixed(1));
          c.cy = Number(sy.toFixed(1));
        } else if (this.drag.kind === "ellipse_rx") {
          const localX = Math.abs(dx * cosR + dy * sinR);
          c.rx = Number(clamp(localX, 3, 62).toFixed(1));
          if (e.shiftKey) c.ry = c.rx;
        } else if (this.drag.kind === "ellipse_ry") {
          const localY = Math.abs(-dx * sinR + dy * cosR);
          c.ry = Number(clamp(localY, 3, 62).toFixed(1));
          if (e.shiftKey) c.rx = c.ry;
        } else if (this.drag.kind === "ellipse_rot") {
          let ang = Math.atan2(dy, dx) + Math.PI * 0.5;
          if (e.shiftKey) ang = Math.round(ang / (Math.PI / 12)) * (Math.PI / 12);
          while (ang > Math.PI) ang -= Math.PI * 2;
          while (ang < -Math.PI) ang += Math.PI * 2;
          c.rotation = Number(ang.toFixed(4));
        }
        this._renderCanvas();
        this._renderOverlay();
        const rotSlider = this.el.querySelector("#sk-p-rot");
        const rotVal = this.el.querySelector("#sk-p-rotval");
        if (rotSlider && rotVal && this.selectedId === c.id) {
          const deg = Math.round(((c.rotation || 0) * 180) / Math.PI);
          rotSlider.value = String(deg);
          rotVal.textContent = `${deg}°`;
        }
        return;
      }
      if (this.drag?.kind === "handle") {
        const [sx, sy] = this._clientToStage(e.clientX, e.clientY);
        const { curve, idx, orig } = this.drag;
        const dx = sx - orig[idx][0], dy = sy - orig[idx][1];
        curve.points[idx] = [Number(sx.toFixed(1)), Number(sy.toFixed(1))];
        if (curve.mode === "bezier") {
          if (idx === 0) curve.points[1] = [Number((orig[1][0] + dx).toFixed(1)), Number((orig[1][1] + dy).toFixed(1))];
          if (idx === 3) curve.points[2] = [Number((orig[2][0] + dx).toFixed(1)), Number((orig[2][1] + dy).toFixed(1))];
        }
        this._renderCanvas();
        this._renderOverlay();
        return;
      }
      if (!this.draft) return;
      const [sx, sy] = this._clientToStage(e.clientX, e.clientY);
      if (this.draft.mode === "freehand") {
        const lastRaw = this.draft.rawPoints[this.draft.rawPoints.length - 1];
        if (Math.hypot(sx - lastRaw[0], sy - lastRaw[1]) >= 1.6) {
          this.draft.rawPoints.push([sx, sy]);
          const alpha = this.autoCorrect === "off" ? 1 : (this.autoCorrect === "light" ? 0.56 : (this.autoCorrect === "strong" ? 0.28 : 0.4));
          this.draft.smoothPt = stabilizePoint(this.draft.smoothPt, [sx, sy], alpha);
          this.draft.points.push([...this.draft.smoothPt]);
          this._renderOverlay();
        }
      } else if (this.draft.mode === "pen") {
        this.draft.p1 = [sx, sy];
        this._renderOverlay();
      } else if (this.draft.mode === "ellipse") {
        const dx = Math.abs(sx - this.draft.cx);
        const dy = Math.abs(sy - this.draft.cy);
        if (e.shiftKey) {
          const r = clamp(Math.hypot(dx, dy), 2, 62);
          this.draft.rx = r;
          this.draft.ry = r;
        } else {
          this.draft.rx = clamp(dx, 2, 62);
          this.draft.ry = clamp(dy, 2, 62);
        }
        this._renderOverlay();
      }
    });

    window.addEventListener("pointerup", () => {
      if (!this.isOpen) return;
      if (this.drag) {
        const wasEllipse = this.drag.kind?.startsWith("ellipse_");
        this.drag = null;
        if (wasEllipse) this._renderListAndInspector();
        return;
      }
      if (!this.draft) return;
      const d = this.draft;
      this.draft = null;

      let newCurve = null;
      const nextIndex = this.curves.length + 1;
      const color = CURVE_COLORS[(nextIndex - 1) % CURVE_COLORS.length];
      const prevEnd = this.curves.length ? this.curves[this.curves.length - 1].frameStart + 3 : 1;
      const fStart = clamp(prevEnd, 0, Math.max(0, this.frameCount - 8));
      const fEnd = clamp(fStart + 10, fStart + 2, this.frameCount - 1);
      const peakFrame = Math.round((fStart + fEnd) * 0.5);

      if (d.mode === "freehand" && d.rawPoints.length >= 2) {
        const corrected = correctFreehandStroke(d.rawPoints, { level: this.autoCorrect });
        if (corrected.points.length >= 2) {
          newCurve = {
            id: `c_${Date.now().toString(36)}_${nextIndex}`,
            index: nextIndex,
            color,
            mode: corrected.mode,
            fittedKind: corrected.fittedKind,
            points: corrected.points,
            rawPoints: corrected.rawPoints,
            frameStart: fStart,
            frameEnd: fEnd,
            peakFrame,
            widthPeak: 12,
            brushId: "crescent_blade",
            note: ""
          };
        }
      } else if (d.mode === "pen") {
        const { p0, p1 } = d;
        const dist = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
        if (dist >= 8) {
          const mx = (p0[0] + p1[0]) / 2, my = (p0[1] + p1[1]) / 2;
          const nx = -(p1[1] - p0[1]) / dist, ny = (p1[0] - p0[0]) / dist;
          const bow = dist * 0.34;
          const r = p => [Number(p[0].toFixed(1)), Number(p[1].toFixed(1))];
          newCurve = {
            id: `c_${Date.now().toString(36)}_${nextIndex}`,
            index: nextIndex,
            color,
            mode: "bezier",
            fittedKind: "bezier",
            points: [
              r(p0),
              r([lerp(p0[0], mx, 0.55) + nx * bow, lerp(p0[1], my, 0.55) + ny * bow]),
              r([lerp(p1[0], mx, 0.55) + nx * bow, lerp(p1[1], my, 0.55) + ny * bow]),
              r(p1)
            ],
            frameStart: fStart,
            frameEnd: fEnd,
            peakFrame,
            widthPeak: 13,
            brushId: "crescent_blade",
            note: ""
          };
        }
      } else if (d.mode === "ellipse" && Math.max(d.rx, d.ry) >= 4) {
        newCurve = {
          id: `c_${Date.now().toString(36)}_${nextIndex}`,
          index: nextIndex,
          color,
          mode: "ellipse",
          fittedKind: "ellipse",
          cx: Number(d.cx.toFixed(1)),
          cy: Number(d.cy.toFixed(1)),
          rx: Number(Math.max(3, d.rx).toFixed(1)),
          ry: Number(Math.max(3, d.ry).toFixed(1)),
          rotation: 0,
          frameStart: fStart,
          frameEnd: fEnd,
          peakFrame,
          widthPeak: 10,
          brushId: "crescent_blade",
          note: ""
        };
      }

      if (newCurve) {
        this._pushHistory();
        this.curves.push(newCurve);
        this.selectedId = newCurve.id;
        this.curFrame = newCurve.peakFrame;
        this._renderAll();
        if (newCurve.mode === "ellipse") {
          this.onToast(`范围 #${newCurve.index} 已创建（可拖动中心、半径与顶部旋转手柄）`);
        } else if (newCurve.fittedKind === "line") {
          this.onToast(`轨迹 #${newCurve.index} 已自动拉直`);
        }
      } else {
        this._renderOverlay();
      }
    });

    const cancelActiveDraw = () => {
      if (!this.isOpen) return;
      if (this.drag) {
        const wasEllipse = this.drag.kind?.startsWith("ellipse_");
        this.drag = null;
        if (wasEllipse) this._renderListAndInspector();
      }
      if (this.draft) {
        this.draft = null;
        this._renderOverlay();
      }
    };
    window.addEventListener("pointercancel", cancelActiveDraw);
    window.addEventListener("blur", cancelActiveDraw);

    // Modal-scoped keyboard shortcuts: Escape close, Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z or Ctrl+Y redo, Delete selected curve
    window.addEventListener("keydown", e => {
      if (e.defaultPrevented || !this.isOpen || this.busy) return;
      if (document.querySelector(".aic-backdrop:not(.hidden)")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        this.close();
        return;
      }
      const el = document.activeElement;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el?.isContentEditable) return;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      if (mod && key === "z") {
        e.preventDefault();
        if (e.shiftKey) this.redo();
        else this.undo();
      } else if (mod && key === "y") {
        e.preventDefault();
        this.redo();
      } else if ((e.key === "Delete" || e.key === "Backspace") && this.selectedId) {
        e.preventDefault();
        this._pushHistory();
        this.curves = this.curves.filter(x => x.id !== this.selectedId);
        this.selectedId = this.curves[0]?.id || null;
        this._renderAll();
      }
    });
  }

  _renumberCurves() {
    this.curves.forEach((c, i) => {
      c.index = i + 1;
      if (!c.color) c.color = CURVE_COLORS[i % CURVE_COLORS.length];
    });
  }

  _renderAll() {
    this._renumberCurves();
    this._renderCanvas();
    this._renderOverlay();
    this._renderListAndInspector();
    this._renderTimeline();
  }

  _renderCanvas() {
    const c = this.el.querySelector("#sk-canvas");
    const ctx = c.getContext("2d");
    ctx.clearRect(0, 0, 128, 128);
    this.el.querySelector("#sk-frame-readout").textContent =
      `帧 ${String(this.curFrame + 1).padStart(2, "0")} / ${String(this.frameCount).padStart(2, "0")}`;

    let layer = null;
    if (this.workMode === "brush") {
      if (!this.curves.length) return;
      layer = {
        id: "sk_layer",
        kind: "custom_shape",
        hidden: false,
        seed: 501,
        paletteId: "mono",
        curves: this.curves,
        traits: []
      };
    } else if (this.workMode === "ai" && this.linkedAsset?.id && this.previewLayer !== "blueprint") {
      if (this.linkedAsset.kind === "custom_shape") {
        const curves = this.linkedAsset.shape?.curves || this.curves;
        if (!curves?.length) return;
        const reg = this.getRegistry();
        const palId = this.linkedAsset.paletteId && reg.get("palette", this.linkedAsset.paletteId)
          ? this.linkedAsset.paletteId
          : "mono";
        layer = {
          id: "sk_ai_shape",
          kind: "custom_shape",
          hidden: false,
          seed: 501,
          paletteId: palId,
          curves,
          traits: []
        };
      } else {
        const reg = this.getRegistry();
        if (!reg.get("body", this.linkedAsset.id)) return;
        layer = {
          id: "sk_ai_body",
          kind: "body",
          bodyId: this.linkedAsset.id,
          hidden: false,
          seed: 501,
          paletteId: "mono",
          traits: []
        };
      }
    } else {
      return;
    }

    const proj = {
      id: "sk_preview",
      name: this.shapeName,
      stage: { width: 128, height: 128 },
      clip: { frameCount: this.frameCount, fps: this.fps },
      layers: [layer]
    };
    const { front, back } = renderClipFrame(proj, this.getRegistry(), this.curFrame);
    if (!this._scratchBuf || this._scratchBuf.length !== 128 * 128 * 4) {
      this._scratchBuf = new Uint8ClampedArray(128 * 128 * 4);
      this._scratchImg = new ImageData(this._scratchBuf, 128, 128);
    }
    const out = this._scratchBuf;
    out.set(back);
    for (let i = 0; i < out.length; i += 4) {
      const sa = front[i + 3] / 255;
      if (sa <= 0) continue;
      const da = out[i + 3] / 255;
      const oa = sa + da * (1 - sa);
      if (oa <= 0) continue;
      out[i] = (front[i] * sa + out[i] * da * (1 - sa)) / oa;
      out[i + 1] = (front[i + 1] * sa + out[i + 1] * da * (1 - sa)) / oa;
      out[i + 2] = (front[i + 2] * sa + out[i + 2] * da * (1 - sa)) / oa;
      out[i + 3] = oa * 255;
    }
    ctx.putImageData(this._scratchImg, 0, 0);
  }

  _renderOverlay() {
    const svg = this.el.querySelector("#sk-svg");
    svg.innerHTML = "";

    // In pure AI preview mode, hide blueprint paths unless actively drawing
    if (this.workMode === "ai" && this.linkedAsset?.id && this.previewLayer === "ai" && !this.draft) {
      return;
    }

    const drawArrow = (x, y, tx, ty, color) => {
      const ang = Math.atan2(ty, tx);
      const sz = 2.6;
      const pA = [x - Math.cos(ang - 0.55) * sz, y - Math.sin(ang - 0.55) * sz];
      const pB = [x - Math.cos(ang + 0.55) * sz, y - Math.sin(ang + 0.55) * sz];
      svg.appendChild(svgEl("path", {
        d: `M${pA[0].toFixed(1)} ${pA[1].toFixed(1)} L${x.toFixed(1)} ${y.toFixed(1)} L${pB[0].toFixed(1)} ${pB[1].toFixed(1)}`,
        fill: "none", stroke: color, "stroke-width": 0.75, "stroke-linecap": "round"
      }));
    };

    for (const c of this.curves) {
      const isSel = c.id === this.selectedId;
      const isActiveFrame = this.curFrame >= (c.frameStart ?? 0) && this.curFrame <= (c.frameEnd ?? this.frameCount - 1);

      if (c.mode === "ellipse") {
        const cx = c.cx ?? 64, cy = c.cy ?? 64, rx = c.rx ?? 24, ry = c.ry ?? 14;
        const rot = Number(c.rotation || 0);
        const cosR = Math.cos(rot), sinR = Math.sin(rot);
        const pts = sampleEllipsePoints(cx, cy, rx, ry, rot, 56);
        const d = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ") + " Z";

        // Subtle tinted region fill + dashed contour ring
        svg.appendChild(svgEl("path", {
          d,
          fill: c.color,
          "fill-opacity": isSel ? 0.1 : (isActiveFrame ? 0.07 : 0.03),
          stroke: c.color,
          "stroke-width": isSel ? 1.25 : (isActiveFrame ? 1.0 : 0.7),
          "stroke-dasharray": isSel ? "3.2 1.6" : "2.4 1.8",
          opacity: isSel ? 0.98 : (isActiveFrame ? 0.85 : 0.45),
          "data-sk-curve": c.id,
          style: this.tool === "select" ? "cursor: pointer;" : ""
        }));

        // Active frame subtle pulse ring in AI mode
        if (this.workMode === "ai" && isActiveFrame) {
          const span = Math.max(1, (c.frameEnd ?? 10) - (c.frameStart ?? 0));
          const prog = clamp((this.curFrame - (c.frameStart ?? 0)) / span, 0, 1);
          const sc = 0.65 + 0.42 * Math.sin(prog * Math.PI);
          const pPts = sampleEllipsePoints(cx, cy, rx * sc, ry * sc, rot, 40);
          const pd = pPts.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ") + " Z";
          svg.appendChild(svgEl("path", {
            d: pd, fill: "none", stroke: "#ffffff", "stroke-width": 0.65, opacity: 0.65
          }));
        }

        // Center badge (#index)
        svg.appendChild(svgEl("circle", {
          cx, cy, r: 3.4, fill: c.color, stroke: "#0b0c0f", "stroke-width": 0.6,
          "data-sk-ehandle": isSel ? "center" : "", "data-cid": c.id,
          style: isSel ? "cursor: move;" : ""
        }));
        const txt = svgEl("text", {
          x: cx, y: cy + 1.2, "text-anchor": "middle",
          fill: "#0b0c0f", "font-size": 3.4, "font-weight": "700", "font-family": "monospace",
          style: "pointer-events: none;"
        });
        txt.textContent = String(c.index);
        svg.appendChild(txt);

        // Interactive handles when selected: rx (east), ry (south), rotation (top stem)
        if (isSel) {
          const toWorld = (lx, ly) => [cx + lx * cosR - ly * sinR, cy + lx * sinR + ly * cosR];
          const [ex, ey] = toWorld(rx, 0);
          const [sx, sy] = toWorld(0, ry);
          const [tx, ty] = toWorld(0, -ry);
          const [rxH, ryH] = toWorld(0, -ry - 9);

          // Axis guide lines & rotation stem
          svg.appendChild(svgEl("line", { x1: cx, y1: cy, x2: ex, y2: ey, stroke: "rgba(255,255,255,0.22)", "stroke-width": 0.45 }));
          svg.appendChild(svgEl("line", { x1: cx, y1: cy, x2: sx, y2: sy, stroke: "rgba(255,255,255,0.22)", "stroke-width": 0.45 }));
          svg.appendChild(svgEl("line", { x1: tx, y1: ty, x2: rxH, y2: ryH, stroke: "rgba(255,255,255,0.45)", "stroke-width": 0.5, "stroke-dasharray": "1.2 1.2" }));

          // rx handle
          svg.appendChild(svgEl("rect", {
            x: ex - 1.7, y: ey - 1.7, width: 3.4, height: 3.4, rx: 0.6,
            fill: "#0b0c0f", stroke: "#eceef2", "stroke-width": 0.6,
            style: "cursor: ew-resize;", "data-sk-ehandle": "rx", "data-cid": c.id
          }));
          // ry handle
          svg.appendChild(svgEl("rect", {
            x: sx - 1.7, y: sy - 1.7, width: 3.4, height: 3.4, rx: 0.6,
            fill: "#0b0c0f", stroke: "#eceef2", "stroke-width": 0.6,
            style: "cursor: ns-resize;", "data-sk-ehandle": "ry", "data-cid": c.id
          }));
          // rotation handle
          svg.appendChild(svgEl("circle", {
            cx: rxH, cy: ryH, r: 2.1,
            fill: c.color, stroke: "#ffffff", "stroke-width": 0.65,
            style: "cursor: grab;", "data-sk-ehandle": "rot", "data-cid": c.id
          }));
        }
        continue;
      }

      let samplePts = c.points;
      if (c.mode === "bezier" && c.points.length === 4) {
        const arc = new ArcCurve(c.points);
        samplePts = [];
        for (let i = 0; i <= 36; i++) {
          const p = arc.at(i / 36);
          samplePts.push([p.x, p.y]);
        }
      } else if (c.mode === "freehand" && c.points?.length >= 3) {
        samplePts = sampleCatmullRom(c.points, 6);
      }
      if (!samplePts || samplePts.length < 2) continue;
      const d = samplePts.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ");
      svg.appendChild(svgEl("path", {
        d, fill: "none", stroke: c.color,
        "stroke-width": isSel ? 1.25 : (isActiveFrame ? 1.0 : 0.7),
        opacity: isSel ? 0.98 : (isActiveFrame ? 0.85 : 0.45),
        "data-sk-curve": c.id,
        style: this.tool === "select" ? "cursor: pointer;" : ""
      }));

      // Directional arrows along trajectory path
      for (const frac of [0.35, 0.72]) {
        const idx = Math.min(samplePts.length - 2, Math.max(0, Math.floor(frac * (samplePts.length - 1))));
        const a = samplePts[idx], b = samplePts[idx + 1];
        const dx = b[0] - a[0], dy = b[1] - a[1];
        const l = Math.hypot(dx, dy) || 1;
        drawArrow((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, dx / l, dy / l, "#eceef2");
      }

      // Active playhead tracer dot in AI blueprint mode
      if (this.workMode === "ai" && isActiveFrame) {
        const span = Math.max(1, (c.frameEnd ?? 10) - (c.frameStart ?? 0));
        const prog = clamp((this.curFrame - (c.frameStart ?? 0)) / span, 0, 1);
        const pi = Math.min(samplePts.length - 1, Math.round(prog * (samplePts.length - 1)));
        const pp = samplePts[pi];
        svg.appendChild(svgEl("circle", {
          cx: pp[0], cy: pp[1], r: 2.3,
          fill: "#ffffff", stroke: c.color, "stroke-width": 0.9, opacity: 0.95
        }));
      }

      // Start number badge (#1, #2, ...)
      const sp = samplePts[0];
      svg.appendChild(svgEl("circle", { cx: sp[0], cy: sp[1], r: 3.4, fill: c.color, stroke: "#0b0c0f", "stroke-width": 0.6 }));
      const txt = svgEl("text", {
        x: sp[0], y: sp[1] + 1.2, "text-anchor": "middle",
        fill: "#0b0c0f", "font-size": 3.4, "font-weight": "700", "font-family": "monospace"
      });
      txt.textContent = String(c.index);
      svg.appendChild(txt);

      // Editable handles for selected Bézier curve
      if (isSel && c.mode === "bezier" && c.points.length === 4) {
        const pts = c.points;
        svg.appendChild(svgEl("line", { x1: pts[0][0], y1: pts[0][1], x2: pts[1][0], y2: pts[1][1], stroke: "rgba(255,255,255,0.32)", "stroke-width": 0.45 }));
        svg.appendChild(svgEl("line", { x1: pts[3][0], y1: pts[3][1], x2: pts[2][0], y2: pts[2][1], stroke: "rgba(255,255,255,0.32)", "stroke-width": 0.45 }));
        pts.forEach((p, idx) => {
          const isEnd = idx === 0 || idx === 3;
          svg.appendChild(svgEl("circle", {
            cx: p[0], cy: p[1], r: isEnd ? 2.2 : 1.5,
            fill: isEnd ? c.color : "#0b0c0f", stroke: "#eceef2", "stroke-width": 0.55,
            style: "cursor: grab;", "data-sk-handle": idx, "data-cid": c.id
          }));
        });
      }

      // Editable sparse anchor handles for selected freehand smooth spline (in select mode)
      if (isSel && c.mode === "freehand" && this.tool === "select" && c.points?.length >= 2) {
        c.points.forEach((p, idx) => {
          const isEnd = idx === 0 || idx === c.points.length - 1;
          svg.appendChild(svgEl("circle", {
            cx: p[0], cy: p[1], r: isEnd ? 2.0 : 1.45,
            fill: isEnd ? c.color : "#0b0c0f", stroke: "#eceef2", "stroke-width": 0.5,
            style: "cursor: grab;", "data-sk-handle": idx, "data-cid": c.id
          }));
        });
      }
    }

    // Active drawing draft
    if (this.draft) {
      const nextColor = CURVE_COLORS[this.curves.length % CURVE_COLORS.length];
      if (this.draft.mode === "freehand" && this.draft.points.length >= 2) {
        const d = this.draft.points.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ");
        svg.appendChild(svgEl("path", { d, fill: "none", stroke: nextColor, "stroke-width": 1.15, "stroke-dasharray": "2 1" }));
      } else if (this.draft.mode === "pen") {
        const { p0, p1 } = this.draft;
        svg.appendChild(svgEl("line", { x1: p0[0], y1: p0[1], x2: p1[0], y2: p1[1], stroke: nextColor, "stroke-width": 0.9, "stroke-dasharray": "2 1.5" }));
      } else if (this.draft.mode === "ellipse") {
        const { cx, cy, rx, ry } = this.draft;
        if (Math.max(rx, ry) >= 2) {
          const pts = sampleEllipsePoints(cx, cy, Math.max(2, rx), Math.max(2, ry), 0, 48);
          const d = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ") + " Z";
          svg.appendChild(svgEl("path", { d, fill: nextColor, "fill-opacity": 0.08, stroke: nextColor, "stroke-width": 1.0, "stroke-dasharray": "2.4 1.6" }));
        }
        svg.appendChild(svgEl("line", { x1: cx - 3, y1: cy, x2: cx + 3, y2: cy, stroke: nextColor, "stroke-width": 0.7 }));
        svg.appendChild(svgEl("line", { x1: cx, y1: cy - 3, x2: cx, y2: cy + 3, stroke: nextColor, "stroke-width": 0.7 }));
      }
    }
  }

  _renderListAndInspector() {
    this.el.querySelector("#sk-curve-count").textContent = String(this.curves.length);
    const listEl = this.el.querySelector("#sk-curve-list");
    listEl.innerHTML = "";

    for (const c of this.curves) {
      const row = document.createElement("div");
      row.className = `sk-curve-row ${c.id === this.selectedId ? "active" : ""}`;
      const isEllipse = c.mode === "ellipse";
      const kindLbl = isEllipse ? "范围" : (c.mode === "bezier" ? "贝塞尔" : "轨迹");
      const sub = this.workMode === "ai"
        ? (c.note?.trim() ? c.note.trim() : `${kindLbl} · ${c.frameStart}-${c.frameEnd}帧 · 未写备注`)
        : `${kindLbl} · ${c.frameStart}-${c.frameEnd}帧`;
      row.innerHTML = `
        <span class="sk-cnum" style="background:${safeHex(c.color)}">#${esc(c.index)}</span>
        <span class="sk-csub">${esc(sub)}</span>
        <button type="button" class="sk-cdel" title="删除">×</button>
      `;
      row.addEventListener("click", () => {
        this.selectedId = c.id;
        this._renderOverlay();
        this._renderListAndInspector();
      });
      row.querySelector(".sk-cdel").addEventListener("click", e => {
        e.stopPropagation();
        this._pushHistory();
        this.curves = this.curves.filter(x => x.id !== c.id);
        if (this.selectedId === c.id) this.selectedId = this.curves[0]?.id || null;
        this._renderAll();
      });
      listEl.appendChild(row);
    }

    const propBox = this.el.querySelector("#sk-prop-box");
    const sel = this.curves.find(x => x.id === this.selectedId);
    if (!sel) {
      propBox.innerHTML = `<div class="sk-empty-prop">在左侧画板绘制轨迹或椭圆范围，或点击上方列表选择进行配置</div>`;
      return;
    }

    const isEllipse = sel.mode === "ellipse";
    const geo = summarizeCurveGeometry(sel, this.frameCount, this.fps);
    const rotDeg = Math.round(((sel.rotation || 0) * 180) / Math.PI);

    const refineRowHtml = isEllipse
      ? `
        <div class="sk-refine-row">
          <span class="sk-fit-tag">${geo.isCircle ? "圆形范围" : "椭圆范围"}</span>
          <div class="sk-refine-acts">
            <button type="button" class="tbtn xs" id="sk-act-circle">锁定正圆</button>
            <button type="button" class="tbtn xs" id="sk-act-rot0">角度归零</button>
          </div>
        </div>
        <div class="field-row">
          <div class="field-top"><span>旋转角度</span><span id="sk-p-rotval">${rotDeg}°</span></div>
          <input type="range" id="sk-p-rot" min="-180" max="180" step="1" value="${rotDeg}" />
        </div>
      `
      : `
        <div class="sk-refine-row">
          <span class="sk-fit-tag">${FITTED_LABELS[sel.fittedKind] || (sel.mode === "bezier" ? "贝塞尔" : "平滑轨迹")}</span>
          <div class="sk-refine-acts">
            <button type="button" class="tbtn xs" id="sk-act-smooth">再顺滑</button>
            ${sel.mode !== "bezier" ? `<button type="button" class="tbtn xs" id="sk-act-bezier">转贝塞尔</button>` : ""}
            ${sel.rawPoints?.length >= 2 ? `<button type="button" class="tbtn xs" id="sk-act-restore">还原原笔迹</button>` : ""}
          </div>
        </div>
      `;

    if (this.workMode === "brush") {
      const reg = this.getRegistry();
      const curated = typeof reg.listCurated === "function" ? reg.listCurated("texture") : reg.list("texture");
      const custom = typeof reg.listCustom === "function" ? reg.listCustom("texture") : [];
      const brushes = [];
      const seenBrush = new Set();
      for (const t of [...curated, ...custom]) {
        if (!t?.id || seenBrush.has(t.id)) continue;
        seenBrush.add(t.id);
        brushes.push(t);
      }
      if (sel.brushId && !seenBrush.has(sel.brushId)) {
        const extra = reg.get?.("texture", sel.brushId);
        if (extra?.id) brushes.push(extra);
      }
      const brushOpts = brushes.map(t => `<option value="${esc(t.id)}" ${sel.brushId === t.id ? "selected" : ""}>${esc(t.name)}</option>`).join("");
      propBox.innerHTML = `
        <div class="sk-prop-head">
          <span class="sk-cnum" style="background:${safeHex(sel.color)}">#${esc(sel.index)}</span>
          <span>${isEllipse ? "范围笔触属性" : "轨迹笔触属性"}</span>
        </div>
        ${refineRowHtml}
        <div class="field-row">
          <div class="field-top"><span>预设笔触（直接渲染）</span></div>
          <select class="gn-select" id="sk-p-brush">${brushOpts}</select>
        </div>
        <div class="field-row">
          <div class="field-top"><span>峰宽</span><span id="sk-p-wval">${esc(sel.widthPeak ?? 12)}px</span></div>
          <input type="range" id="sk-p-width" min="3" max="28" step="1" value="${esc(sel.widthPeak ?? 12)}" />
        </div>
      `;
      propBox.querySelector("#sk-p-brush").addEventListener("change", e => {
        sel.brushId = e.target.value;
        this._renderCanvas();
      });
      propBox.querySelector("#sk-p-width").addEventListener("input", e => {
        sel.widthPeak = parseInt(e.target.value, 10) || 12;
        propBox.querySelector("#sk-p-wval").textContent = `${sel.widthPeak}px`;
        this._renderCanvas();
      });
    } else {
      const metaText = isEllipse
        ? `${sel.frameStart}-${sel.frameEnd}f · ${Math.round(sel.rx)}×${Math.round(sel.ry)} · ${rotDeg}°`
        : `${sel.frameStart}-${sel.frameEnd}f · ${geo.angleDeg}°`;
      const ph = isEllipse
        ? `描述范围 #${sel.index} 的视觉与动态意图，例如：地面金色召唤法阵旋转展开 / 落地剧烈爆裂冲击波扩散...`
        : `描述轨迹 #${sel.index} 的视觉与动态意图，例如：无数飞剑沿着这个方向汇聚 / 从左下向右上撕裂的次元刃...`;
      propBox.innerHTML = `
        <div class="sk-prop-head">
          <span class="sk-cnum" style="background:${safeHex(sel.color)}">#${esc(sel.index)}</span>
          <span>${isEllipse ? "范围意图备注" : "轨迹意图备注"}</span>
          <span class="sk-geo-meta">${esc(metaText)}</span>
        </div>
        ${refineRowHtml}
        <div class="field-row">
          <textarea id="sk-p-note" class="sk-note-ta" rows="3" placeholder="${esc(ph)}">${esc(sel.note || "")}</textarea>
        </div>
      `;
      propBox.querySelector("#sk-p-note").addEventListener("input", e => {
        sel.note = e.target.value;
        const rowSub = listEl.querySelector(".sk-curve-row.active .sk-csub");
        if (rowSub) rowSub.textContent = sel.note.trim() || `${isEllipse ? "范围" : "轨迹"} · ${sel.frameStart}-${sel.frameEnd}帧 · 未写备注`;
      });
    }

    // Bind ellipse controls
    propBox.querySelector("#sk-p-rot")?.addEventListener("pointerdown", () => this._pushHistory());
    propBox.querySelector("#sk-p-rot")?.addEventListener("input", e => {
      const deg = parseInt(e.target.value, 10) || 0;
      sel.rotation = Number(((deg * Math.PI) / 180).toFixed(4));
      propBox.querySelector("#sk-p-rotval").textContent = `${deg}°`;
      const metaEl = propBox.querySelector(".sk-geo-meta");
      if (metaEl && isEllipse) metaEl.textContent = `${sel.frameStart}-${sel.frameEnd}f · ${Math.round(sel.rx)}×${Math.round(sel.ry)} · ${deg}°`;
      this._renderCanvas();
      this._renderOverlay();
    });
    propBox.querySelector("#sk-act-rot0")?.addEventListener("click", () => {
      this._pushHistory();
      sel.rotation = 0;
      this._renderAll();
    });
    propBox.querySelector("#sk-act-circle")?.addEventListener("click", () => {
      this._pushHistory();
      const r = Number(((sel.rx + sel.ry) * 0.5).toFixed(1));
      sel.rx = r;
      sel.ry = r;
      this._renderAll();
    });

    // Bind trajectory refinement buttons
    propBox.querySelector("#sk-act-smooth")?.addEventListener("click", () => {
      this._pushHistory();
      const updated = smoothExistingCurve(sel);
      sel.points = updated.points;
      this._renderCanvas();
      this._renderOverlay();
    });
    propBox.querySelector("#sk-act-bezier")?.addEventListener("click", () => {
      this._pushHistory();
      const updated = fitCurveToBezier(sel);
      sel.mode = updated.mode;
      sel.points = updated.points;
      sel.fittedKind = "bezier";
      this._renderAll();
    });
    propBox.querySelector("#sk-act-restore")?.addEventListener("click", () => {
      if (!sel.rawPoints?.length) return;
      this._pushHistory();
      sel.mode = "freehand";
      sel.points = structuredClone(sel.rawPoints);
      sel.fittedKind = "raw";
      this._renderAll();
    });
  }

  _renderTimelinePlayhead() {
    const pct = `${((this.curFrame + 0.5) / this.frameCount) * 100}%`;
    this.el.querySelectorAll(".sk-tl-playhead").forEach(ph => { ph.style.left = pct; });
  }

  _renderTimeline() {
    const box = this.el.querySelector("#sk-tracks");
    box.innerHTML = "";
    const N = this.frameCount;

    if (!this.curves.length) {
      box.innerHTML = `<div class="sk-tl-empty">绘制曲线后，此处将显示每条曲线的时间帧轨道，拖动可编排先后关系</div>`;
      return;
    }

    for (const c of this.curves) {
      const cStart = clamp(Number(c.frameStart) || 0, 0, Math.max(0, N - 1));
      const cEnd = clamp(Number(c.frameEnd) || cStart, cStart, Math.max(0, N - 1));
      const cColor = safeHex(c.color);
      const row = document.createElement("div");
      row.className = `sk-tl-row ${c.id === this.selectedId ? "active" : ""}`;
      row.innerHTML = `
        <div class="sk-tl-lbl"><span class="sk-cnum" style="background:${cColor}">#${esc(c.index)}</span><span>${cStart}-${cEnd}f</span></div>
        <div class="sk-tl-lane">
          <div class="sk-tl-span" style="left:${(cStart / N) * 100}%;width:${((cEnd - cStart + 1) / N) * 100}%;background:${cColor}40;border-color:${cColor}">
            <div class="sk-tl-h left"></div>
            <div class="sk-tl-h right"></div>
          </div>
          <div class="sk-tl-playhead" style="left:${((this.curFrame + 0.5) / N) * 100}%"></div>
        </div>
      `;
      const lane = row.querySelector(".sk-tl-lane");
      const span = row.querySelector(".sk-tl-span");
      const lbl = row.querySelector(".sk-tl-lbl span:last-child");

      lane.addEventListener("pointerdown", e => {
        if (e.target.closest(".sk-tl-span")) return;
        const rect = lane.getBoundingClientRect();
        this.curFrame = clamp(Math.floor(((e.clientX - rect.left) / Math.max(1, rect.width)) * N), 0, N - 1);
        this._renderCanvas();
        if (this.workMode === "ai") this._renderOverlay();
        this._renderTimelinePlayhead();
      });

      const startDrag = (mode, se) => {
        se.stopPropagation();
        this.selectedId = c.id;
        this._pushHistory();
        const rect = lane.getBoundingClientRect();
        const widthPx = Math.max(1, rect.width);
        const os = cStart, oe = cEnd, sx = se.clientX;
        const onMove = ev => {
          if (!this.isOpen) return;
          const df = Math.round(((ev.clientX - sx) / widthPx) * N);
          if (mode === "move") {
            const len = oe - os;
            c.frameStart = clamp(os + df, 0, Math.max(0, N - 1 - len));
            c.frameEnd = c.frameStart + len;
          } else if (mode === "left") {
            c.frameStart = clamp(os + df, 0, Math.max(0, c.frameEnd - 1));
          } else if (mode === "right") {
            c.frameEnd = clamp(oe + df, Math.min(N - 1, c.frameStart + 1), N - 1);
          }
          c.peakFrame = Math.round((c.frameStart + c.frameEnd) * 0.5);
          span.style.left = `${(c.frameStart / N) * 100}%`;
          span.style.width = `${((c.frameEnd - c.frameStart + 1) / N) * 100}%`;
          lbl.textContent = `${c.frameStart}-${c.frameEnd}f`;
          this._renderCanvas();
          if (this.workMode === "ai") this._renderOverlay();
        };
        let finished = false;
        const onUp = () => {
          if (finished) return;
          finished = true;
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onUp);
          window.removeEventListener("blur", onUp);
          if (this._tlDragCleanup === onUp) this._tlDragCleanup = null;
          if (this.isOpen) this._renderListAndInspector();
        };
        this._cancelTimelineDrag();
        this._tlDragCleanup = onUp;
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
        window.addEventListener("blur", onUp);
      };

      span.addEventListener("pointerdown", e => startDrag("move", e));
      span.querySelector(".sk-tl-h.left").addEventListener("pointerdown", e => startDrag("left", e));
      span.querySelector(".sk-tl-h.right").addEventListener("pointerdown", e => startDrag("right", e));
      box.appendChild(row);
    }
  }
}
