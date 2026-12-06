/**
 * Reusable live AI trace drawer + manual thinking-to-code handoff + editable thinking resume bar.
 * Shared by GenPopover (right-click text-to-VFX) and SketchShapeModal (multi-curve blueprint forge).
 * Zero-emoji, minimal neutral dark IDE aesthetic.
 */

// @section ai_trace_panel_class | 展示文生特效实时步骤日志与人工接管控制面板
export class AiTracePanel {
  constructor({ container, onCancel = null, onHandoff = null, onResume = null, onResize = null }) {
    this.container = container;
    this.onCancel = onCancel;
    this.onHandoff = onHandoff;
    this.onResume = onResume;
    this.onResize = onResize;

    this.busy = false;
    this.expanded = false;
    this.activeTab = "thinking";
    this._userPickedTab = false;
    this.jobId = null;
    this.handoffRequested = false;
    this.canHandoff = false;
    this.startMs = 0;

    this.thinkingText = "";
    this.codeText = "";
    this.logs = [];
    this._lastLogKey = "";
    this.resumeContext = null;
    this._copyTimer = null;
    this._resizeRaf = 0;

    this.el = this._buildDom();
    if (this.container) {
      this.container.innerHTML = "";
      this.container.appendChild(this.el);
    }
    this._bindEvents();
  }

  _buildDom() {
    const el = document.createElement("div");
    el.className = "ait-wrap hidden";
    el.innerHTML = `
      <div class="gp-status ait-bar" role="status" aria-live="polite">
        <span class="gp-spinner ait-spinner hidden" aria-hidden="true"></span>
        <span class="gp-status-text ait-status-text"></span>
        <div class="ait-bar-acts">
          <button type="button" class="ait-btn accent ait-handoff-btn hidden" title="保留已完成的思考方案，立即跳过剩余思考并直接输出代码">立即出代码</button>
          <button type="button" class="ait-btn ait-detail-btn hidden" aria-expanded="false" title="展开或收起实时思考过程、生成代码与阶段日志">详情 ▾</button>
          <button type="button" class="gp-cancel-btn ait-cancel-btn hidden">取消</button>
        </div>
      </div>

      <div class="ait-resume-bar hidden">
        <span class="ait-resume-lbl"></span>
        <div class="ait-resume-acts">
          <button type="button" class="ait-btn primary ait-resume-btn" title="跳过思考阶段，直接按已有思考方案生成代码">基于已思考继续生成</button>
          <button type="button" class="ait-btn ait-clear-btn" title="清空当前思考草稿">清空</button>
        </div>
      </div>

      <div class="ait-drawer hidden">
        <div class="ait-tabs" role="tablist" aria-label="AI 实时追踪视图">
          <button type="button" class="ait-tab active" role="tab" aria-selected="true" data-tab="thinking">思考过程 <span class="ait-cnt" data-cnt="thinking">0</span></button>
          <button type="button" class="ait-tab" role="tab" aria-selected="false" data-tab="code">生成代码 <span class="ait-cnt" data-cnt="code">0</span></button>
          <button type="button" class="ait-tab" role="tab" aria-selected="false" data-tab="log">阶段日志 <span class="ait-cnt" data-cnt="log">0</span></button>
          <button type="button" class="ait-copy-btn" title="复制当前页内容">复制</button>
        </div>
        <div class="ait-pane" role="tabpanel" data-pane="thinking">
          <textarea class="ait-textarea" spellcheck="false" readonly aria-label="模型思考过程" placeholder="等待模型输出思考过程..."></textarea>
          <div class="ait-edit-hint hidden">可直接查看或微调上方思路，再点击「基于已思考继续生成」跳过思考直出代码</div>
        </div>
        <div class="ait-pane hidden" role="tabpanel" data-pane="code">
          <pre class="ait-code">等待模型输出代码...</pre>
        </div>
        <div class="ait-pane hidden" role="tabpanel" data-pane="log">
          <div class="ait-logs"></div>
        </div>
      </div>
    `;
    return el;
  }

  _bindEvents() {
    this.el.querySelector(".ait-cancel-btn").addEventListener("click", () => {
      this.onCancel?.();
    });

    this.el.querySelector(".ait-detail-btn").addEventListener("click", () => {
      this.setExpanded(!this.expanded);
    });

    this.el.querySelector(".ait-handoff-btn").addEventListener("click", () => {
      if (!this.busy || !this.jobId || this.handoffRequested) return;
      this.handoffRequested = true;
      const btn = this.el.querySelector(".ait-handoff-btn");
      btn.disabled = true;
      btn.textContent = "切入中...";
      this.appendLog("手动触发：保留当前思考方案，切入禁思考直出代码");
      this.onHandoff?.(this.jobId);
    });

    this.el.querySelector(".ait-resume-btn").addEventListener("click", () => {
      if (this.busy) return;
      const notes = this.getResumeThinking();
      if (!notes) return;
      this.onResume?.({ thinkingText: notes, codeText: this.codeText, context: this.resumeContext });
    });

    this.el.querySelector(".ait-clear-btn").addEventListener("click", () => {
      if (this.busy) return;
      this.clearDraft();
    });

    this.el.querySelectorAll(".ait-tab").forEach(btn => {
      btn.addEventListener("click", () => {
        this._userPickedTab = true;
        this.setActiveTab(btn.dataset.tab || "thinking");
      });
    });

    this.el.querySelector(".ait-textarea").addEventListener("input", e => {
      if (this.busy || !this.resumeContext) return;
      this.thinkingText = e.target.value;
      this._updateCounters();
      this._syncResumeBar();
    });

    this.el.querySelector(".ait-copy-btn").addEventListener("click", async () => {
      const btn = this.el.querySelector(".ait-copy-btn");
      const text = this.activeTab === "thinking"
        ? this.thinkingText
        : (this.activeTab === "code"
            ? this.codeText
            : this.logs.map(l => `[${l.ts}] ${l.text}`).join("\n"));
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = "已复制";
        if (this._copyTimer) clearTimeout(this._copyTimer);
        this._copyTimer = setTimeout(() => {
          this._copyTimer = null;
          btn.textContent = "复制";
        }, 1200);
      } catch {}
    });
  }

  _notifyResize() {
    if (this._resizeRaf) cancelAnimationFrame(this._resizeRaf);
    this._resizeRaf = requestAnimationFrame(() => {
      this._resizeRaf = 0;
      this.onResize?.();
    });
  }

  _elapsedTag() {
    if (!this.startMs) return "+0.0s";
    const sec = Math.max(0, (Date.now() - this.startMs) / 1000);
    return `+${sec.toFixed(1)}s`;
  }

  setExpanded(open) {
    this.expanded = Boolean(open);
    this.el.querySelector(".ait-drawer").classList.toggle("hidden", !this.expanded);
    const detailBtn = this.el.querySelector(".ait-detail-btn");
    detailBtn.textContent = this.expanded ? "收起 ▴" : "详情 ▾";
    detailBtn.setAttribute("aria-expanded", String(this.expanded));
    this._notifyResize();
  }

  setActiveTab(tab) {
    const safeTab = ["thinking", "code", "log"].includes(tab) ? tab : "thinking";
    this.activeTab = safeTab;
    this.el.querySelectorAll(".ait-tab").forEach(b => {
      const active = b.dataset.tab === safeTab;
      b.classList.toggle("active", active);
      b.setAttribute("aria-selected", String(active));
    });
    this.el.querySelectorAll(".ait-pane").forEach(p => {
      p.classList.toggle("hidden", p.dataset.pane !== safeTab);
    });
  }

  _updateCounters() {
    const tCnt = this.el.querySelector('[data-cnt="thinking"]');
    const cCnt = this.el.querySelector('[data-cnt="code"]');
    const lCnt = this.el.querySelector('[data-cnt="log"]');
    if (tCnt) tCnt.textContent = String(this.thinkingText.length);
    if (cCnt) cCnt.textContent = String(this.codeText.length);
    if (lCnt) lCnt.textContent = String(this.logs.length);
  }

  // @section sync_thinking_pane | 同步思考过程文本区只读态与续跑提示
  _syncThinkingPane() {
    const ta = this.el.querySelector(".ait-textarea");
    if (!ta) return;
    const nearBottom = ta.scrollHeight - ta.scrollTop - ta.clientHeight < 28;
    const editable = !this.busy && Boolean(this.resumeContext);
    ta.value = this.thinkingText;
    ta.readOnly = !editable;
    if (nearBottom) ta.scrollTop = ta.scrollHeight;
    const hint = this.el.querySelector(".ait-edit-hint");
    hint?.classList.toggle("hidden", !editable || !this.thinkingText.trim());
  }

  _syncCodePane() {
    const pre = this.el.querySelector(".ait-code");
    if (!pre) return;
    const nearBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 28;
    pre.textContent = this.codeText || "等待模型输出代码...";
    if (nearBottom) pre.scrollTop = pre.scrollHeight;
  }

  _syncLogsPane() {
    const box = this.el.querySelector(".ait-logs");
    if (!box) return;
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 28;
    box.innerHTML = "";
    for (const item of this.logs) {
      const row = document.createElement("div");
      row.className = `ait-log-row${item.error ? " error" : ""}`;
      const ts = document.createElement("span");
      ts.className = "ait-log-ts";
      ts.textContent = item.ts;
      const msg = document.createElement("span");
      msg.className = "ait-log-msg";
      msg.textContent = item.text;
      row.append(ts, msg);
      box.appendChild(row);
    }
    if (nearBottom) box.scrollTop = box.scrollHeight;
  }

  _syncHandoffButton() {
    const btn = this.el.querySelector(".ait-handoff-btn");
    const show = this.busy && Boolean(this.jobId) && this.canHandoff;
    btn.classList.toggle("hidden", !show);
    if (!show) {
      btn.disabled = false;
      btn.textContent = "立即出代码";
    }
  }

  _syncResumeBar() {
    const bar = this.el.querySelector(".ait-resume-bar");
    const lbl = this.el.querySelector(".ait-resume-lbl");
    const hasDraft = !this.busy && this.thinkingText.trim().length > 0 && Boolean(this.resumeContext);
    bar.classList.toggle("hidden", !hasDraft);
    if (hasDraft) {
      lbl.textContent = `已保留思考方案 (${this.thinkingText.trim().length} 字符)，可跳过思考直接生成代码`;
    }
    this._notifyResize();
  }

  resetHandoff() {
    this.handoffRequested = false;
    const btn = this.el.querySelector(".ait-handoff-btn");
    if (btn) {
      btn.disabled = false;
      btn.textContent = "立即出代码";
    }
    this._syncHandoffButton();
  }

  _syncDetailButton() {
    const btn = this.el.querySelector(".ait-detail-btn");
    const hasAnything = this.busy || this.thinkingText.length > 0 || this.codeText.length > 0 || this.logs.length > 0;
    btn.classList.toggle("hidden", !hasAnything);
    btn.textContent = this.expanded ? "收起 ▴" : "详情 ▾";
    btn.setAttribute("aria-expanded", String(this.expanded));
  }

  appendLog(text, { error = false, key = "" } = {}) {
    const safeText = String(text ?? "");
    if (!safeText) return;
    if (key && key === this._lastLogKey) return;
    if (key) this._lastLogKey = key;
    this.logs.push({ ts: this._elapsedTag(), text: safeText, error: Boolean(error) });
    if (this.logs.length > 80) this.logs.shift();
    this._syncLogsPane();
    this._updateCounters();
    this._syncDetailButton();
  }

  setStatus(text, { loading = false, error = false, cancellable = false } = {}) {
    const bar = this.el.querySelector(".ait-bar");
    const spin = this.el.querySelector(".ait-spinner");
    const lbl = this.el.querySelector(".ait-status-text");
    const cancelBtn = this.el.querySelector(".ait-cancel-btn");
    const safeText = String(text ?? "");
    if (!safeText) {
      if (!this.thinkingText.trim() || !this.resumeContext) {
        this.el.classList.add("hidden");
      }
      cancelBtn.classList.add("hidden");
      return;
    }
    this.el.classList.remove("hidden");
    bar.classList.toggle("error", Boolean(error));
    spin.classList.toggle("hidden", !loading);
    cancelBtn.classList.toggle("hidden", !(loading && cancellable));
    lbl.textContent = safeText;
    this._syncDetailButton();
    this._syncHandoffButton();
  }

  startRun({ initialText = "", initialThinking = "", resumeContext = null, startMs = Date.now() } = {}) {
    this.busy = true;
    this.startMs = startMs;
    this.jobId = null;
    this.handoffRequested = false;
    this.canHandoff = false;
    this._userPickedTab = false;
    this._lastLogKey = "";
    this.resumeContext = resumeContext;
    this.thinkingText = String(initialThinking || "");
    this.codeText = "";
    this.logs = [];

    const handoffBtn = this.el.querySelector(".ait-handoff-btn");
    handoffBtn.disabled = false;
    handoffBtn.textContent = "立即出代码";

    this.el.classList.remove("hidden");
    this.el.querySelector(".ait-resume-bar").classList.add("hidden");
    if (this.thinkingText.trim()) {
      this.appendLog(`已载入已有思考方案 (${this.thinkingText.trim().length} 字符)，跳过思考直出代码`, { key: "resume_init" });
      this.setActiveTab("code");
    } else {
      this.setActiveTab("thinking");
    }
    if (initialText) {
      this.appendLog(initialText, { key: "start" });
      this.setStatus(initialText, { loading: true, cancellable: true });
    }
    this._syncThinkingPane();
    this._syncCodePane();
    this._syncLogsPane();
    this._updateCounters();
    this._syncDetailButton();
    this._syncHandoffButton();
    this._notifyResize();
  }

  setMeta(meta = {}) {
    if (meta?.jobId) this.jobId = String(meta.jobId);
    if (meta?.model) {
      this.appendLog(`连接通道：${String(meta.model)}`, { key: `meta:${String(meta.model)}` });
    }
    this._syncHandoffButton();
  }

  pushProgress(ev = {}) {
    if (!ev || typeof ev !== "object") return;

    if (ev.stage === "llm_wait" && ev.attempt > 1 && this.codeText) {
      this.codeText = "";
      this._syncCodePane();
    }

    if (typeof ev.thinkingDelta === "string" && ev.thinkingDelta.length > 0) {
      const next = this.thinkingText + ev.thinkingDelta;
      this.thinkingText = next.length > 16000 ? next.slice(-16000) : next;
      this._syncThinkingPane();
      if (!this._userPickedTab && this.activeTab !== "thinking" && !this.codeText) {
        this.setActiveTab("thinking");
      }
    }

    if (typeof ev.codeDelta === "string" && ev.codeDelta.length > 0) {
      const next = this.codeText + ev.codeDelta;
      this.codeText = next.length > 28000 ? next.slice(-28000) : next;
      this._syncCodePane();
      if (!this._userPickedTab && this.activeTab !== "code") {
        this.setActiveTab("code");
      }
    }

    if (ev.stage === "thinking") {
      this.canHandoff = true;
      this.appendLog(`模型开始思考 (${ev.model || "AI"})...`, { key: `thinking:${ev.attempt || 1}` });
    } else if (ev.stage === "handoff") {
      this.canHandoff = false;
      this.handoffRequested = false;
      this.appendLog(ev.text || `已保留思考方案 (${ev.chars || 0} 字符)，切入代码直出`, { key: `handoff:${ev.attempt || 1}:${ev.handoffReason || ""}` });
    } else if (ev.stage === "streaming") {
      this.canHandoff = false;
      this.handoffRequested = false;
      this.appendLog("开始接收代码输出...", { key: `streaming:${ev.attempt || 1}` });
    } else if (ev.stage === "llm_wait") {
      this.canHandoff = false;
      this.appendLog(ev.text || `等待模型响应 (第 ${ev.attempt || 1} 次)...`, { key: `wait:${ev.attempt || 1}` });
    } else if (ev.stage === "locate" || ev.stage === "continue" || ev.stage === "safety" || ev.stage === "sandbox") {
      this.canHandoff = false;
      this.appendLog(ev.text || ev.stage, { key: `${ev.stage}:${ev.attempt || 1}:${ev.round || 0}` });
    } else if (ev.stage === "retry") {
      this.canHandoff = false;
      this.appendLog(`第 ${ev.attempt || 1} 次重试原因：${ev.reason || "校验未通过"}`, { error: true, key: `retry:${ev.attempt || 1}:${ev.reason || ""}` });
    }

    this._updateCounters();
    this._syncHandoffButton();
    this._syncDetailButton();
  }

  finishSuccess(text = "") {
    this.busy = false;
    this.canHandoff = false;
    this.handoffRequested = false;
    this.jobId = null;
    this.resumeContext = null;
    if (text) {
      this.appendLog(text, { key: "done" });
      this.setStatus(text, { loading: false, error: false });
    }
    this._syncThinkingPane();
    this._syncHandoffButton();
    this._syncResumeBar();
  }

  finishError({ text, cancelled = false, resumeDraft = null, resumeContext = null } = {}) {
    this.busy = false;
    this.canHandoff = false;
    this.handoffRequested = false;
    this.jobId = null;

    if (resumeContext) this.resumeContext = resumeContext;
    if (typeof resumeDraft?.thinkingText === "string" && resumeDraft.thinkingText.length > this.thinkingText.length) {
      this.thinkingText = resumeDraft.thinkingText;
    }
    if (typeof resumeDraft?.partialCode === "string" && resumeDraft.partialCode.length > this.codeText.length) {
      this.codeText = resumeDraft.partialCode;
    }

    if (text) {
      this.appendLog(text, { error: !cancelled, key: `end:${text}` });
      this.setStatus(text, { loading: false, error: !cancelled, cancellable: false });
    }

    this._syncThinkingPane();
    this._syncCodePane();
    this._updateCounters();
    this._syncHandoffButton();
    this._syncDetailButton();
    this._syncResumeBar();

    if (!this.thinkingText.trim() && !this.codeText.trim() && this.logs.length > 0 && !this._userPickedTab) {
      this.setActiveTab("log");
    } else if (this.thinkingText.trim() && !this._userPickedTab) {
      this.setActiveTab("thinking");
    }
  }

  getResumeThinking() {
    const ta = this.el.querySelector(".ait-textarea");
    return String(ta ? ta.value : this.thinkingText || "").trim();
  }

  hasResumeDraft() {
    return !this.busy && this.thinkingText.trim().length > 0 && Boolean(this.resumeContext);
  }

  clearDraft() {
    this.thinkingText = "";
    this.codeText = "";
    this.logs = [];
    this.resumeContext = null;
    this.jobId = null;
    this.canHandoff = false;
    this.handoffRequested = false;
    this.setExpanded(false);
    this._syncThinkingPane();
    this._syncCodePane();
    this._syncLogsPane();
    this._updateCounters();
    this.el.querySelector(".ait-resume-bar").classList.add("hidden");
    this.el.classList.add("hidden");
    this._notifyResize();
  }

  reset() {
    this.busy = false;
    if (this._copyTimer) {
      clearTimeout(this._copyTimer);
      this._copyTimer = null;
      const btn = this.el.querySelector(".ait-copy-btn");
      if (btn) btn.textContent = "复制";
    }
    this.clearDraft();
  }

  destroy() {
    if (this._copyTimer) {
      clearTimeout(this._copyTimer);
      this._copyTimer = null;
    }
    if (this._resizeRaf) {
      cancelAnimationFrame(this._resizeRaf);
      this._resizeRaf = 0;
    }
  }
}
