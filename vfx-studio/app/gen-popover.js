/**
 * Right-Click Canvas Text-to-VFX Popover + Inline AI Channel Settings.
 * Zero-emoji, minimal neutral dark IDE aesthetic.
 */
import { AiTracePanel } from "./ai-trace-panel.js";

const PRIMARY_TABS = [
  { id: "shape", label: "形态对象", color: "#86d3b2" },
  { id: "trait", label: "动态修饰", color: "#6ca6f8" },
  { id: "element", label: "元素粒子", color: "#e09f67" },
  { id: "palette", label: "色板", color: "#c4a7e7" }
];

const SHAPE_SUBTYPES = [
  { id: "body", label: "爆发主体", badge: "JS", hint: "例如：紫黑空间裂隙爆发、地面十字圣光冲击" },
  { id: "projectile_cfg", label: "投射物", badge: "参数", hint: "例如：高速穿透寒冰晶刺、弧线拖尾暗影火球" },
  { id: "emitter_cfg", label: "循环状态", badge: "参数", hint: "例如：旋转圣光治疗护盾、上升翠绿毒雾粒子" },
  { id: "texture", label: "条带笔触", badge: "JS", hint: "例如：锯齿雷电裂纹刀光、水墨晕染剑气笔触" }
];

const SHAPE_SUBTYPES_BROWSER = [
  { id: "vfx", label: "完整特效", badge: "VFX", hint: "例如：绯红熔岩月牙斩、赛博霓虹雷电光束、幽冥黑洞爆发、MC 3D 火焰剑气" },
  { id: "body", label: "爆发主体", badge: "声明", hint: "例如：紫黑空间裂隙爆发、地面十字圣光冲击" },
  { id: "projectile_cfg", label: "投射物", badge: "参数", hint: "例如：高速穿透寒冰晶刺、弧线拖尾暗影火球" },
  { id: "emitter_cfg", label: "循环状态", badge: "参数", hint: "例如：旋转圣光治疗护盾、上升翠绿毒雾粒子" },
  { id: "texture", label: "条带笔触", badge: "声明", hint: "例如：锯齿雷电裂纹刀光、水墨晕染剑气笔触" }
];

const KIND_HINTS = {
  vfx: "例如：绯红熔岩月牙斩、赛博霓虹雷电光束、幽冥黑洞爆发、MC 3D 熔岩剑气",
  body: "例如：紫黑空间裂隙爆发、地面十字圣光冲击、暗影爪痕爆裂",
  projectile_cfg: "例如：高速穿透寒冰晶刺、弧线拖尾暗影火球",
  emitter_cfg: "例如：旋转金色护盾光环、上升幽蓝鬼火循环",
  texture: "例如：锯齿电弧刀光笔触、撕裂感血月斩击纹理",
  trait: "例如：高频像素闪烁残影、外扩像素星芒火花、边缘溶解抖动",
  element: "例如：樱花花瓣飘散粒子、金砂星尘粒子、熔岩飞溅余烬",
  palette: "例如：赛博霓虹青粉7阶色板、幽冥鬼火青绿7阶色板"
};

const SKILL_LABEL = {
  vfx: "vfx-graph",
  body: "body-design",
  texture: "texture-design",
  trait: "trait-design",
  element: "element-design",
  palette: "palette-json",
  projectile_cfg: "projectile-json",
  emitter_cfg: "emitter-json"
};

const SVG_SPARK = `<svg viewBox="0 0 16 16" width="13" height="13"><path d="M8 1.8l1.5 3.7 3.7 1.5-3.7 1.5L8 12.2 6.5 8.5 2.8 7l3.7-1.5z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>`;
const SVG_GEAR = `<svg viewBox="0 0 16 16" width="13" height="13"><circle cx="8" cy="8" r="2.3" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M8 2.2v1.5M8 12.3v1.5M2.2 8h1.5M12.3 8h1.5M3.9 3.9l1.1 1.1M11 11l1.1 1.1M12.1 3.9L11 5M5 11l-1.1 1.1" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/></svg>`;

// @section gen_popover_class | 画布右键文生特效与局部改写浮动弹层控制器
export class GenPopover {
  constructor({ fsClient, onGenerated, onOpenAiSettings, onToast }) {
    this.fsClient = fsClient;
    this.onGenerated = onGenerated;
    this.onOpenAiSettings = onOpenAiSettings || null;
    this.onToast = onToast || (() => {});

    this.primary = "shape";
    this.shapeSubtype = "body";
    this.mode = "fast"; // "fast" | "deep"
    this.customAudio = false; // Load audio-design/SKILL.md & generate bespoke audioFx() DSP
    this.editAsset = null; // { kind, id, name } when editing an existing AI asset
    this._lastEditAssetKey = null;
    this.worldPos = { x: 220, y: 160 };
    this.busy = false;
    this.settingsOpen = false;
    this.aiConfig = null;
    this._stageTimer = null;
    this._abortCtrl = null;
    this._handoffAbortCtrl = null;

    this.el = this._buildDom();
    document.body.appendChild(this.el);
    this.trace = new AiTracePanel({
      container: this.el.querySelector("#gp-trace-host"),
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
      onResume: ({ thinkingText }) => {
        this._submit({ resumeThinking: thinkingText });
      },
      onResize: () => {
        this.el.classList.toggle("has-detail", Boolean(this.trace?.expanded));
        this._clampToViewport();
      }
    });
    this._bindEvents();
  }

  get targetKind() {
    if (this.primary === "shape") return this.shapeSubtype;
    return this.primary;
  }

  get isOpen() {
    return !this.el.classList.contains("hidden");
  }

  _buildDom() {
    const el = document.createElement("div");
    el.id = "gen-popover";
    el.className = "gen-popover hidden";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", "文生特效节点");
    el.innerHTML = `
      <div class="gp-head">
        <div class="gp-title-wrap">
          <span class="gp-ico">${SVG_SPARK}</span>
          <span class="gp-title" id="gp-title">文生特效节点</span>
          <span class="gp-skill-badge" id="gp-skill-badge">Skill: body-design</span>
        </div>
        <div class="gp-head-acts">
          <div class="gp-mode-seg" id="gp-mode-seg" title="快速模式 (~10s 直出) / 深度模式 (推理分镜高质感)">
            <button type="button" class="gp-mode-btn active" data-mode="fast">快速</button>
            <button type="button" class="gp-mode-btn" data-mode="deep">深度</button>
          </div>
          <button type="button" class="ibtn gp-gear" id="gp-btn-settings" title="AI 通道设置">${SVG_GEAR}</button>
          <button type="button" class="ibtn gp-close" id="gp-btn-close" title="关闭 (Esc)">×</button>
        </div>
      </div>

      <div class="gp-tabs" id="gp-primary-tabs"></div>
      <div class="gp-subtabs" id="gp-sub-tabs"></div>

      <div class="gp-input-row">
        <input id="gp-prompt" class="gp-prompt" type="text" placeholder="" autocomplete="off" />
        <button type="button" id="gp-btn-revert" class="gp-audio-btn hidden" title="撤销上次 AI 修改，免刷新恢复上一版">撤销</button>
        <button type="button" id="gp-btn-audio" class="gp-audio-btn" title="开启后联读 audio-design Skill，同步定制专属程序化 DSP 音效">定制音效</button>
        <button type="button" id="gp-submit" class="tbtn primary sm">生成</button>
      </div>

      <div id="gp-trace-host"></div>

      <div class="gp-settings hidden" id="gp-settings">
        <div class="gp-set-row">
          <span class="gp-set-lbl">AI 通道</span>
          <div class="gp-seg">
            <button type="button" class="gp-seg-btn" data-prov="cli">本机 CLI</button>
            <button type="button" class="gp-seg-btn" data-prov="openai">OpenAI 兼容 API</button>
          </div>
        </div>
        <div class="gp-set-cli" id="gp-set-cli">
          <div class="gp-set-row">
            <span class="gp-set-lbl">CLI 工具</span>
            <select id="gp-cli-tool" class="sb-select">
              <option value="claude">claude</option>
              <option value="codex">codex</option>
              <option value="gemini">gemini</option>
            </select>
          </div>
          <div class="gp-set-row">
            <span class="gp-set-lbl">速度 / 模型</span>
            <select id="gp-cli-model" class="sb-select">
              <option value="sonnet">sonnet（均衡快速）</option>
              <option value="haiku">haiku（极速）</option>
              <option value="default">default（默认）</option>
            </select>
          </div>
          <div class="gp-set-hint" id="gp-cli-detected">检测中...</div>
        </div>
        <div class="gp-set-api hidden" id="gp-set-api">
          <div class="gp-set-row">
            <span class="gp-set-lbl">Base URL</span>
            <input id="gp-base-url" class="gp-set-inp" type="text" placeholder="https://api.openai.com/v1" />
          </div>
          <div class="gp-set-row">
            <span class="gp-set-lbl">API Key</span>
            <input id="gp-api-key" class="gp-set-inp" type="password" placeholder="sk-..." />
          </div>
          <div class="gp-set-row">
            <span class="gp-set-lbl">Model</span>
            <input id="gp-model" class="gp-set-inp" type="text" placeholder="gpt-4o-mini" />
          </div>
        </div>
        <div class="gp-set-foot">
          <span class="gp-set-note" id="gp-channel-summary"></span>
          <button type="button" id="gp-save-cfg" class="tbtn sm">保存配置</button>
        </div>
      </div>
    `;
    return el;
  }

  _bindEvents() {
    this.el.addEventListener("pointerdown", e => e.stopPropagation());
    this.el.addEventListener("contextmenu", e => e.stopPropagation());

    this.el.querySelector("#gp-btn-close").addEventListener("click", () => this.close());
    this.el.querySelector("#gp-btn-settings").addEventListener("click", () => {
      if (this.onOpenAiSettings) {
        this.onOpenAiSettings();
        return;
      }
      this.settingsOpen = !this.settingsOpen;
      this.el.querySelector("#gp-settings").classList.toggle("hidden", !this.settingsOpen);
      this.el.querySelector("#gp-btn-settings").classList.toggle("active", this.settingsOpen);
      if (this.settingsOpen) this._loadAiConfig();
    });

    this.el.querySelector("#gp-submit").addEventListener("click", () => this._submit());
    this.el.querySelector("#gp-prompt").addEventListener("keydown", e => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        this._submit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        this.close();
      }
    });

    this.el.querySelectorAll(".gp-mode-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        if (this.busy) return;
        this.mode = btn.dataset.mode === "deep" ? "deep" : "fast";
        this.el.querySelectorAll(".gp-mode-btn").forEach(b => b.classList.toggle("active", b.dataset.mode === this.mode));
      });
    });

    this.el.querySelector("#gp-btn-audio").addEventListener("click", () => {
      if (this.busy) return;
      this.customAudio = !this.customAudio;
      this._renderTabs();
    });

    this.el.querySelector("#gp-btn-revert").addEventListener("click", () => this._revertEdit());

    this.el.querySelectorAll(".gp-seg-btn").forEach(btn => {
      btn.addEventListener("click", () => this._setProviderUi(btn.dataset.prov));
    });

    this.el.querySelector("#gp-save-cfg").addEventListener("click", () => this._saveAiConfig());

    window.addEventListener("pointerdown", e => {
      if (!this.isOpen || this.busy) return;
      if (e.target.closest?.(".aic-backdrop")) return;
      if (!this.el.contains(e.target) && !e.target.closest?.(".tg-float")) {
        this.close();
      }
    });
    window.addEventListener("keydown", e => {
      if (e.defaultPrevented || !this.isOpen || this.busy) return;
      if (document.querySelector(".aic-backdrop:not(.hidden)")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        this.close();
      }
    });
  }

  _renderTabs() {
    const pWrap = this.el.querySelector("#gp-primary-tabs");
    const sWrap = this.el.querySelector("#gp-sub-tabs");
    const titleEl = this.el.querySelector("#gp-title");
    const submitEl = this.el.querySelector("#gp-submit");

    const audioBtn = this.el.querySelector("#gp-btn-audio");
    const revertBtn = this.el.querySelector("#gp-btn-revert");
    const isBrowser = Boolean(this.fsClient?.isBrowserMode);
    const updateAudioUi = kind => {
      const supportsAudio = !isBrowser && ["body", "texture", "trait", "element"].includes(kind);
      audioBtn.classList.toggle("hidden", !supportsAudio);
      const activeAudio = supportsAudio && this.customAudio;
      audioBtn.classList.toggle("active", activeAudio);
      const label = SKILL_LABEL[kind] || kind;
      this.el.querySelector("#gp-skill-badge").textContent = isBrowser
        ? `Browser AI · ${label}`
        : (activeAudio ? `Skill: ${label} + audio` : `Skill: ${label}`);
    };

    if (this.editAsset) {
      pWrap.classList.add("hidden");
      sWrap.classList.add("hidden");
      revertBtn.classList.toggle("hidden", !this.editAsset.hasBackup);
      titleEl.textContent = `AI 编辑 · ${this.editAsset.name || this.editAsset.id}`;
      submitEl.textContent = "应用修改";
      updateAudioUi(this.editAsset.kind);
      this.el.querySelector("#gp-prompt").placeholder = "描述如何修改此特效（如：底部法阵改成标准椭圆、加粗尾焰、定制音效）...";
      return;
    }

    revertBtn.classList.add("hidden");

    pWrap.classList.remove("hidden");
    titleEl.textContent = "文生特效节点";
    submitEl.textContent = "生成";

    pWrap.innerHTML = "";
    for (const t of PRIMARY_TABS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `gp-tab ${this.primary === t.id ? "active" : ""}`;
      b.innerHTML = `<span class="gp-dot" style="background:${t.color}"></span><span>${t.label}</span>`;
      b.addEventListener("click", () => {
        if (this.busy) return;
        this.primary = t.id;
        this._renderTabs();
      });
      pWrap.appendChild(b);
    }

    sWrap.innerHTML = "";
    if (this.primary === "shape") {
      sWrap.classList.remove("hidden");
      const subtypes = isBrowser ? SHAPE_SUBTYPES_BROWSER : SHAPE_SUBTYPES;
      if (!subtypes.some(st => st.id === this.shapeSubtype)) {
        this.shapeSubtype = subtypes[0].id;
      }
      for (const st of subtypes) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = `gp-subtab ${this.shapeSubtype === st.id ? "active" : ""}`;
        b.innerHTML = `<span>${st.label}</span><span class="gp-badge">${st.badge}</span>`;
        b.addEventListener("click", () => {
          if (this.busy) return;
          this.shapeSubtype = st.id;
          this._renderTabs();
        });
        sWrap.appendChild(b);
      }
    } else {
      sWrap.classList.add("hidden");
    }

    const kind = this.targetKind;
    updateAudioUi(kind);
    this.el.querySelector("#gp-prompt").placeholder = KIND_HINTS[kind] || "描述你想生成的像素特效...";
  }

  async _loadAiConfig() {
    try {
      const cfg = await this.fsClient.fetchAiConfig();
      this.aiConfig = cfg;
      this._setProviderUi(cfg.provider || "cli");
      this.el.querySelector("#gp-cli-tool").value = cfg.cliTool || "claude";
      this.el.querySelector("#gp-cli-model").value = cfg.cliModel || "sonnet";
      this.el.querySelector("#gp-base-url").value = cfg.baseUrl || "https://api.openai.com/v1";
      this.el.querySelector("#gp-api-key").value = "";
      this.el.querySelector("#gp-api-key").placeholder = cfg.hasApiKey ? "已配置 (留空保持不变)" : "sk-...";
      this.el.querySelector("#gp-model").value = cfg.model || "gpt-4o-mini";

      const det = cfg.detectedClis;
      const found = Array.isArray(det)
        ? det.map(item => (typeof item === "string" ? item : item?.id)).filter(Boolean)
        : Object.entries(det || {}).filter(([, p]) => Boolean(p)).map(([k]) => k);
      this.el.querySelector("#gp-cli-detected").textContent = found.length
        ? `已检测到本机 CLI: ${found.join(", ")}`
        : "未检测到 claude/codex/gemini，请切换为 OpenAI 兼容 API";
      this.el.querySelector("#gp-channel-summary").textContent =
        cfg.provider === "cli" ? `当前: ${cfg.cliTool} (${cfg.cliModel || "sonnet"})` : `当前: ${cfg.model || "API"}`;
    } catch (err) {
      this.el.querySelector("#gp-cli-detected").textContent = `读取配置失败: ${err.message}`;
    }
  }

  _setProviderUi(prov) {
    const normalized = prov === "cli" ? "cli" : "openai";
    this._selectedProvider = normalized;
    this.el.querySelectorAll(".gp-seg-btn").forEach(b => {
      b.classList.toggle("active", b.dataset.prov === normalized);
    });
    this.el.querySelector("#gp-set-cli").classList.toggle("hidden", normalized !== "cli");
    this.el.querySelector("#gp-set-api").classList.toggle("hidden", normalized !== "openai");
  }

  async _saveAiConfig() {
    const patch = {
      provider: this._selectedProvider || "cli",
      cliTool: this.el.querySelector("#gp-cli-tool").value,
      cliModel: this.el.querySelector("#gp-cli-model").value,
      baseUrl: this.el.querySelector("#gp-base-url").value.trim(),
      model: this.el.querySelector("#gp-model").value.trim()
    };
    const keyVal = this.el.querySelector("#gp-api-key").value.trim();
    if (keyVal) patch.apiKey = keyVal;
    try {
      const saved = await this.fsClient.saveAiConfig(patch);
      this.aiConfig = saved;
      this.el.querySelector("#gp-channel-summary").textContent =
        saved.provider === "cli" ? `已保存: ${saved.cliTool} (${saved.cliModel || "sonnet"})` : `已保存: ${saved.model || "API"}`;
      this.onToast("AI 通道配置已保存");
    } catch (err) {
      this.onToast(`保存配置失败：${err.message}`);
    }
  }

  _clampToViewport() {
    if (!this.isOpen) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rect = this.el.getBoundingClientRect();
    const curLeft = parseFloat(this.el.style.left) || rect.left || 12;
    const curTop = parseFloat(this.el.style.top) || rect.top || 48;
    const x = Math.max(12, Math.min(curLeft, vw - rect.width - 12));
    const y = Math.max(48, Math.min(curTop, vh - rect.height - 14));
    this.el.style.left = `${Math.round(x)}px`;
    this.el.style.top = `${Math.round(y)}px`;
  }

  _setStatus(text, { loading = false, error = false, cancellable = false } = {}) {
    this.trace?.setStatus(text, { loading, error, cancellable });
    this._clampToViewport();
  }

  open(clientX, clientY, worldPos, initialPrompt = "") {
    this.editAsset = null;
    this._lastEditAssetKey = null;
    this.worldPos = worldPos || { x: 220, y: 160 };
    if (this.fsClient?.isBrowserMode && !this._browserSubtypeInitialized) {
      this._browserSubtypeInitialized = true;
      this.shapeSubtype = "vfx";
    }
    this._renderTabs();
    if (!this.trace?.hasResumeDraft() || (initialPrompt && initialPrompt !== this.el.querySelector("#gp-prompt").value.trim())) {
      this.trace?.reset();
    }
    this.el.classList.toggle("has-detail", Boolean(this.trace?.expanded));
    this.el.classList.remove("hidden");

    this.el.style.left = `${Math.round(clientX)}px`;
    this.el.style.top = `${Math.round(clientY)}px`;
    this._clampToViewport();

    const inp = this.el.querySelector("#gp-prompt");
    if (initialPrompt) inp.value = initialPrompt;
    requestAnimationFrame(() => { if (this.isOpen) inp.focus(); });
  }

  openEdit(clientX, clientY, asset) {
    if (!asset?.kind || !asset?.id) return;
    const assetKey = `${asset.kind}:${asset.id}`;
    const sameAsset = this._lastEditAssetKey === assetKey;
    this._lastEditAssetKey = assetKey;
    this.editAsset = {
      kind: asset.kind,
      id: asset.id,
      name: asset.name || asset.id,
      hasBackup: Boolean(asset.hasBackup)
    };
    this._renderTabs();
    if (!sameAsset || !this.trace?.hasResumeDraft()) {
      this.trace?.reset();
    }
    this.el.classList.toggle("has-detail", Boolean(this.trace?.expanded));
    this.el.classList.remove("hidden");

    this.el.style.left = `${Math.round(clientX)}px`;
    this.el.style.top = `${Math.round(clientY)}px`;
    this._clampToViewport();

    const inp = this.el.querySelector("#gp-prompt");
    if (!sameAsset) inp.value = "";
    requestAnimationFrame(() => { if (this.isOpen) inp.focus(); });
  }

  _setBusy(flag, submitLabel = null) {
    this.busy = flag;
    const submitBtn = this.el.querySelector("#gp-submit");
    const revertBtn = this.el.querySelector("#gp-btn-revert");
    const promptInp = this.el.querySelector("#gp-prompt");
    if (submitBtn) {
      submitBtn.disabled = flag;
      if (submitLabel !== null) submitBtn.textContent = submitLabel;
    }
    if (revertBtn) revertBtn.disabled = flag;
    if (promptInp) promptInp.disabled = flag;
  }

  async _revertEdit() {
    if (this.busy || !this.editAsset) return;
    this._setBusy(true, "回退中...");
    this._setStatus("正在回退至上一版本并热刷新...", { loading: true });
    let ok = false;
    try {
      const res = await this.fsClient.revertGeneratedAsset(this.editAsset.kind, this.editAsset.id);
      await this.onGenerated({ ok: true, isJson: false, edited: true, reverted: true, entry: res.entry }, this.worldPos);
      ok = true;
    } catch (err) {
      this._setStatus(`回退失败：${err.message}`, { error: true });
    } finally {
      this._setBusy(false, this.editAsset ? "应用修改" : "生成");
    }
    if (ok) this.close();
  }

  close() {
    if (this.busy) return;
    if (this._handoffAbortCtrl) {
      this._handoffAbortCtrl.abort();
      this._handoffAbortCtrl = null;
    }
    if (this._stageTimer) {
      clearInterval(this._stageTimer);
      this._stageTimer = null;
    }
    this.editAsset = null;
    this.el.classList.add("hidden");
  }

  async _submit({ resumeThinking = "" } = {}) {
    if (this.busy) return;
    const inp = this.el.querySelector("#gp-prompt");
    const prompt = inp.value.trim();
    if (!prompt) {
      this._setStatus(this.editAsset ? "请输入修改意见" : "请输入想生成的特效描述", { error: true });
      inp.focus();
      return;
    }

    const kind = this.editAsset ? this.editAsset.kind : this.targetKind;
    const isEdit = Boolean(this.editAsset);
    const modeLabel = this.mode === "deep" ? "深度模式" : "快速模式";
    const cleanResume = String(resumeThinking || "").trim();
    this._setBusy(true, isEdit ? "修改中..." : "生成中...");

    const startMs = Date.now();
    this._abortCtrl = new AbortController();
    const supportsAudio = !this.fsClient?.isBrowserMode && ["body", "texture", "trait", "element"].includes(kind);
    const isBrowser = Boolean(this.fsClient?.isBrowserMode);
    let liveStage = cleanResume
      ? `[${modeLabel}] 已载入思考方案 (${cleanResume.length} 字符)，跳过思考直接生成代码...`
      : (isBrowser
          ? `[浏览器合成] 正在解析描述并生成 ${SKILL_LABEL[kind] || kind}...`
          : (isEdit
              ? `[${modeLabel}] 正在连接模型并索引代码区块...`
              : `[${modeLabel}] 正在加载 ${SKILL_LABEL[kind] || kind} 规范并请求模型...`));
    const resumeCtx = { kind, prompt, isEdit };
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
    if (this._stageTimer) clearInterval(this._stageTimer);
    this._stageTimer = setInterval(renderProgress, 1000);

    let ok = false;
    try {
      const res = await this.fsClient.generateAsset(kind, prompt, {
        mode: this.mode,
        customAudio: supportsAudio && this.customAudio,
        editAsset: isEdit ? { kind: this.editAsset.kind, id: this.editAsset.id } : null,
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
      if (this._stageTimer) { clearInterval(this._stageTimer); this._stageTimer = null; }
      this._setStatus("验收通过，正在热更新画布与预览...", { loading: true });
      await this.onGenerated(res, this.worldPos);
      inp.value = "";
      this.trace.finishSuccess("验收通过，已写入画布");
      this.trace.clearDraft();
      this.el.classList.remove("has-detail");
      ok = true;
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
          text: `${isEdit ? "修改" : "生成"}失败：${err.message}`,
          cancelled: false,
          resumeDraft: err?.resumeDraft || null,
          resumeContext: resumeCtx
        });
      }
      this._clampToViewport();
    } finally {
      this._abortCtrl = null;
      if (this._handoffAbortCtrl) {
        this._handoffAbortCtrl.abort();
        this._handoffAbortCtrl = null;
      }
      if (this._stageTimer) { clearInterval(this._stageTimer); this._stageTimer = null; }
      this._setBusy(false, isEdit ? "应用修改" : "生成");
    }
    if (ok) this.close();
  }
}
