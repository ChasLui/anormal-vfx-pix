/**
 * Unified AI Channel Configuration & Connectivity Probe Modal.
 * Supports:
 *   1. Local CLI (auto-detects claude / codex / gemini with executable paths)
 *   2. OpenAI-Compatible API (POST /chat/completions · Bearer · SSE + auto-continuation)
 *   3. Anthropic-Compatible API (POST /v1/messages · x-api-key · SSE + auto-continuation)
 * Includes one-click live connectivity testing for unsaved form drafts.
 */

import { esc } from "./html.js";

const OPENAI_PRESETS = [
  { id: "openrouter", label: "OpenRouter (推荐 CORS)", baseUrl: "https://openrouter.ai/api/v1", model: "openai/gpt-4o-mini" },
  { id: "deepseek", label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { id: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { id: "siliconflow", label: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1", model: "Qwen/Qwen3-Coder-480B-A35B-Instruct" }
];

const ANTHROPIC_PRESETS = [
  { id: "anthropic", label: "Anthropic 官方", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-4-20250514" },
  { id: "deepseek_ant", label: "DeepSeek", baseUrl: "https://api.deepseek.com/anthropic", model: "deepseek-chat" },
  { id: "bigmodel", label: "智谱 BigModel", baseUrl: "https://open.bigmodel.cn/api/anthropic", model: "glm-4.6" },
  { id: "custom_ant", label: "自定义中转", baseUrl: "", model: "claude-sonnet-4-20250514" }
];

const CLI_CANDIDATES = [
  { id: "claude", name: "Claude Code", cmd: "claude" },
  { id: "codex", name: "Codex CLI", cmd: "codex" },
  { id: "gemini", name: "Gemini CLI", cmd: "gemini" }
];

const SVG_EYE = `<svg viewBox="0 0 16 16" width="13" height="13"><path d="M1.8 8s2.3-4 6.2-4 6.2 4 6.2 4-2.3 4-6.2 4-6.2-4-6.2-4z" fill="none" stroke="currentColor" stroke-width="1.25"/><circle cx="8" cy="8" r="1.8" fill="none" stroke="currentColor" stroke-width="1.25"/></svg>`;
const SVG_REFRESH = `<svg viewBox="0 0 16 16" width="12" height="12"><path d="M12.5 8a4.5 4.5 0 1 1-1.3-3.2L13 6.5M13 3.2v3.3H9.7" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

// @section format_ai_button_badge | 格式化顶栏 AI 通道按钮状态徽标与悬浮提示
export function formatAiButtonBadge(cfg) {
  if (!cfg) return { ready: false, text: "AI 配置", title: "点击配置 AI 通道" };
  if (cfg.provider === "offline") {
    return {
      ready: true,
      text: "离线合成",
      title: "零配置离线智能合成引擎就绪（浏览器本地确定性合成，无需 API Key）"
    };
  }
  const clis = Array.isArray(cfg.detectedClis) ? cfg.detectedClis : [];
  if (cfg.provider === "cli") {
    const activeCli = clis.find(c => c.id === cfg.cliTool);
    if (activeCli) {
      return {
        ready: true,
        text: `AI · ${activeCli.id}`,
        title: `本机 CLI: ${activeCli.id} (${activeCli.path})`
      };
    }
    return {
      ready: false,
      text: "AI · 未检测 CLI",
      title: `未检测到本机 ${cfg.cliTool || "claude"}，点击配置 OpenAI / Anthropic API`
    };
  }
  if (cfg.provider === "anthropic") {
    const ready = Boolean(cfg.hasAnthropicApiKey);
    const shortModel = (cfg.anthropicModel || "Anthropic").split("/").pop().slice(0, 18);
    const suffix = cfg.browserMode ? "直连" : "兼容";
    return {
      ready,
      text: ready ? "AI · Anthropic" : "AI · 未填 Key",
      title: ready
        ? `Anthropic ${suffix}: ${shortModel} (${cfg.anthropicBaseUrl})`
        : "请点击填写 Anthropic 兼容 API Key"
    };
  }
  const ready = Boolean(cfg.hasApiKey);
  const shortModel = (cfg.model || "OpenAI").split("/").pop().slice(0, 18);
  const suffix = cfg.browserMode ? "直连" : "兼容";
  return {
    ready,
    text: ready ? "AI · OpenAI" : "AI · 未填 Key",
    title: ready
      ? `OpenAI ${suffix}: ${shortModel} (${cfg.baseUrl})`
      : "请点击填写 OpenAI 兼容 API Key"
  };
}

// @section ai_config_modal_class | 统一配置本机 CLI 与云端模型通道的弹窗控制器
export class AiConfigModal {
  constructor({ fsClient, onConfigChanged, onToast }) {
    this.fsClient = fsClient;
    this.onConfigChanged = onConfigChanged || (() => {});
    this.onToast = onToast || (() => {});

    this.provider = "cli";
    this.browserMode = false;
    this.cliTool = "claude";
    this.config = null;
    this.testing = false;
    this.saving = false;
    this._refreshSeq = 0;
    this._testAbortCtrl = null;

    this.el = this._buildDom();
    document.body.appendChild(this.el);
    this._bindEvents();
  }

  get isOpen() {
    return !this.el.classList.contains("hidden");
  }

  _buildDom() {
    const wrap = document.createElement("div");
    wrap.id = "ai-config-modal";
    wrap.className = "aic-backdrop hidden";
    wrap.innerHTML = `
      <div class="aic-dialog" role="dialog" aria-modal="true" aria-labelledby="aic-title">
        <div class="aic-head">
          <div class="aic-head-left">
            <span class="aic-title" id="aic-title">AI 通道配置</span>
            <span class="aic-subtitle" id="aic-active-tag">未配置</span>
          </div>
          <button type="button" class="ibtn" id="aic-close" title="关闭 (Esc)" aria-label="关闭">×</button>
        </div>

        <div class="aic-tabs" id="aic-provider-tabs">
          <button type="button" class="aic-tab hidden" data-prov="offline">离线智能合成</button>
          <button type="button" class="aic-tab" data-prov="cli">本机 CLI</button>
          <button type="button" class="aic-tab" data-prov="openai">OpenAI 兼容</button>
          <button type="button" class="aic-tab" data-prov="anthropic">Anthropic 兼容</button>
        </div>

        <div class="aic-body">
          <!-- Pane 0: Browser Zero-Config Offline Smart Synthesizer -->
          <section class="aic-pane hidden" id="aic-pane-offline">
            <div class="aic-offline-card">
              <div class="aic-offline-head">
                <span class="aic-offline-title">离线智能合成引擎（零配置 · 默认启用）</span>
                <span class="aic-offline-badge">0 API Key</span>
              </div>
              <ul class="aic-offline-list">
                <li>纯浏览器本地确定性语义解析：直接将中英文描述合成为完整 2D/3D 特效工程、7 阶 Rec.709 色板、投射物、循环发射器与多曲线形态。</li>
                <li>无需填写任何密钥、零网络延迟、零费用，支持在 GitHub Pages 与离线环境下开箱即用。</li>
                <li>如需接入云端大模型，可切换至「OpenAI 兼容直连」或「Anthropic 兼容直连」（BYOK，密钥仅驻留当前页面内存，不落盘 localStorage）。</li>
              </ul>
            </div>
            <div class="aic-cli-browser-note">提示：本机 CLI（claude / codex / gemini）仅在本地 Node 服务模式（npm start）下可用。</div>
          </section>

          <!-- Pane 1: Local CLI -->
          <section class="aic-pane" id="aic-pane-cli">
            <div class="aic-sec-head">
              <span class="aic-sec-title">本机可用 CLI 自动检测</span>
              <button type="button" class="tbtn sm aic-rescan-btn" id="aic-btn-rescan">
                ${SVG_REFRESH}<span>重新检测</span>
              </button>
            </div>
            <div class="aic-cli-grid" id="aic-cli-grid"></div>
            <div class="aic-field">
              <label class="aic-lbl" for="aic-cli-model">CLI 模型档位</label>
              <select id="aic-cli-model" class="sb-select aic-select">
                <option value="sonnet">sonnet（均衡快速）</option>
                <option value="haiku">haiku（极速响应）</option>
                <option value="default">default（遵循本机 CLI 默认配置）</option>
              </select>
            </div>
            <div class="aic-field hidden" id="aic-codex-http-field">
              <label class="aic-lbl" for="aic-codex-http-provider">Codex HTTP/SSE 自定义 provider</label>
              <input id="aic-codex-http-provider" class="aic-inp" type="text" placeholder="provider ID，例如 custom" autocomplete="off" aria-describedby="aic-codex-http-note" />
              <div class="aic-note" id="aic-codex-http-note">WebSocket 超时可填写当前 model_provider 的 ID。留空时使用 Codex 原有的连接配置。</div>
            </div>
            <div class="aic-note" id="aic-cli-note"></div>
          </section>

          <!-- Pane 2: OpenAI Compatible API -->
          <section class="aic-pane hidden" id="aic-pane-openai">
            <div class="aic-sec-head">
              <span class="aic-sec-title">快捷端点预设</span>
              <span class="aic-proto-badge">POST /chat/completions · SSE</span>
            </div>
            <div class="aic-presets" id="aic-openai-presets"></div>

            <div class="aic-field">
              <label class="aic-lbl" for="aic-oai-url">Base URL</label>
              <input id="aic-oai-url" class="aic-inp" type="text" placeholder="https://api.openai.com/v1" autocomplete="off" />
            </div>
            <div class="aic-field">
              <label class="aic-lbl" for="aic-oai-key">API Key</label>
              <div class="aic-key-wrap">
                <input id="aic-oai-key" class="aic-inp" type="password" placeholder="sk-..." autocomplete="off" />
                <button type="button" class="ibtn aic-eye-btn" data-target="aic-oai-key" title="显示 / 隐藏 Key" aria-label="显示或隐藏 API Key" aria-pressed="false">${SVG_EYE}</button>
              </div>
            </div>
            <div class="aic-field">
              <label class="aic-lbl" for="aic-oai-model">Model</label>
              <input id="aic-oai-model" class="aic-inp" type="text" placeholder="gpt-4o-mini / deepseek-chat / gemini-2.5-pro" autocomplete="off" />
            </div>
            <div class="aic-browser-tip hidden" id="aic-oai-browser-tip">
              浏览器直连模式 (BYOK)：API Key 仅保存在当前标签页内存中（不落盘 localStorage，关闭页面即销毁），绝不经过第三方服务器。直连需目标端点支持浏览器 CORS（推荐 OpenRouter 或支持 CORS 的中转/DeepSeek）。
            </div>
            <div class="aic-note" id="aic-oai-note">支持任意 OpenAI 兼容接口（自动补全 /chat/completions、SSE 流式保活与截断自动续写）。</div>
          </section>

          <!-- Pane 3: Anthropic Compatible API -->
          <section class="aic-pane hidden" id="aic-pane-anthropic">
            <div class="aic-sec-head">
              <span class="aic-sec-title">快捷端点预设</span>
              <span class="aic-proto-badge">POST /v1/messages · x-api-key</span>
            </div>
            <div class="aic-presets" id="aic-ant-presets"></div>

            <div class="aic-field">
              <label class="aic-lbl" for="aic-ant-url">Base URL</label>
              <input id="aic-ant-url" class="aic-inp" type="text" placeholder="https://api.anthropic.com" autocomplete="off" />
            </div>
            <div class="aic-field">
              <label class="aic-lbl" for="aic-ant-key">API Key</label>
              <div class="aic-key-wrap">
                <input id="aic-ant-key" class="aic-inp" type="password" placeholder="sk-ant-..." autocomplete="off" />
                <button type="button" class="ibtn aic-eye-btn" data-target="aic-ant-key" title="显示 / 隐藏 Key" aria-label="显示或隐藏 API Key" aria-pressed="false">${SVG_EYE}</button>
              </div>
            </div>
            <div class="aic-field-row">
              <div class="aic-field" style="flex:1.6;">
                <label class="aic-lbl" for="aic-ant-model">Model</label>
                <input id="aic-ant-model" class="aic-inp" type="text" placeholder="claude-sonnet-4-20250514" autocomplete="off" />
              </div>
              <div class="aic-field" style="flex:0.8;">
                <label class="aic-lbl" for="aic-ant-ver">API Version</label>
                <input id="aic-ant-ver" class="aic-inp" type="text" value="2023-06-01" autocomplete="off" />
              </div>
            </div>
            <div class="aic-browser-tip hidden" id="aic-ant-browser-tip">
              浏览器直连模式 (BYOK)：API Key 仅保存在当前标签页内存中（不落盘 localStorage，关闭页面即销毁），请求会自动附带 anthropic-dangerous-direct-browser-access 头。如遇 CORS 限制，可改用「离线智能合成」或本地运行 npm start。
            </div>
            <div class="aic-note" id="aic-ant-note">支持官方 Anthropic 与兼容 Messages 协议的中转/国产端点（自动补全 /v1/messages 与 SSE 流式续写）。</div>
          </section>

          <!-- Connectivity Probe Result Banner -->
          <div class="aic-probe hidden" id="aic-probe">
            <span class="gp-spinner hidden" id="aic-probe-spin"></span>
            <div class="aic-probe-body">
              <div class="aic-probe-title" id="aic-probe-title"></div>
              <div class="aic-probe-meta" id="aic-probe-meta"></div>
            </div>
          </div>
        </div>

        <div class="aic-foot">
          <button type="button" class="tbtn sm" id="aic-btn-test">测试连通性</button>
          <div class="aic-foot-right">
            <button type="button" class="tbtn sm" id="aic-btn-cancel">取消</button>
            <button type="button" class="tbtn sm primary" id="aic-btn-save">保存并启用</button>
          </div>
        </div>
      </div>
    `;

    // Render preset buttons
    const oaiWrap = wrap.querySelector("#aic-openai-presets");
    for (const p of OPENAI_PRESETS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "aic-preset-btn";
      btn.textContent = p.label;
      btn.addEventListener("click", () => {
        if (this.testing || this.saving) return;
        wrap.querySelector("#aic-oai-url").value = p.baseUrl;
        wrap.querySelector("#aic-oai-model").value = p.model;
        this._clearProbe();
      });
      oaiWrap.appendChild(btn);
    }

    const antWrap = wrap.querySelector("#aic-ant-presets");
    for (const p of ANTHROPIC_PRESETS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "aic-preset-btn";
      btn.textContent = p.label;
      btn.addEventListener("click", () => {
        if (this.testing || this.saving) return;
        if (p.baseUrl) wrap.querySelector("#aic-ant-url").value = p.baseUrl;
        wrap.querySelector("#aic-ant-model").value = p.model;
        if (!p.baseUrl) wrap.querySelector("#aic-ant-url").focus();
        this._clearProbe();
      });
      antWrap.appendChild(btn);
    }

    return wrap;
  }

  // @section bind_events | 绑定配置弹窗按钮与键盘快捷键事件
  _bindEvents() {
    this.el.querySelector("#aic-close").addEventListener("click", () => this.close());
    this.el.querySelector("#aic-btn-cancel").addEventListener("click", () => this.close());
    this.el.addEventListener("click", e => {
      if (e.target === this.el) this.close();
    });

    this.el.querySelectorAll("#aic-provider-tabs .aic-tab").forEach(btn => {
      btn.addEventListener("click", () => {
        if (this.testing || this.saving) return;
        this._setProviderTab(btn.dataset.prov);
        this._clearProbe();
      });
    });

    this.el.querySelectorAll(".aic-eye-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        const inp = this.el.querySelector(`#${btn.dataset.target}`);
        if (!inp) return;
        const shown = inp.type === "password";
        inp.type = shown ? "text" : "password";
        btn.classList.toggle("active", shown);
        btn.setAttribute("aria-pressed", String(shown));
      });
    });

    this.el.querySelector("#aic-btn-rescan").addEventListener("click", () => {
      if (this.testing || this.saving) return;
      this.refreshConfig(true);
    });
    this.el.querySelector("#aic-btn-test").addEventListener("click", () => this._runConnectivityTest());
    this.el.querySelector("#aic-btn-save").addEventListener("click", () => this._save());

    window.addEventListener("keydown", e => {
      if (e.key === "Escape" && this.isOpen) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!this.saving) this.close();
      }
    }, true);
  }

  _setProviderTab(prov) {
    const allowed = this.browserMode ? ["offline", "openai", "anthropic"] : ["cli", "openai", "anthropic"];
    const fallback = this.browserMode ? "offline" : "openai";
    this.provider = allowed.includes(prov) ? prov : fallback;
    this.el.querySelectorAll("#aic-provider-tabs .aic-tab").forEach(b => {
      b.classList.toggle("active", b.dataset.prov === this.provider);
    });
    this.el.querySelector("#aic-pane-offline")?.classList.toggle("hidden", this.provider !== "offline");
    this.el.querySelector("#aic-pane-cli").classList.toggle("hidden", this.provider !== "cli");
    this.el.querySelector("#aic-pane-openai").classList.toggle("hidden", this.provider !== "openai");
    this.el.querySelector("#aic-pane-anthropic").classList.toggle("hidden", this.provider !== "anthropic");
  }

  // @section render_cli_cards | 渲染本机命令行工具卡片与切换守卫
  _renderCliCards(detectedClis = []) {
    this.el.querySelector("#aic-codex-http-field")?.classList.toggle("hidden", this.cliTool !== "codex");
    const map = new Map(detectedClis.map(c => [c.id, c.path]));
    const grid = this.el.querySelector("#aic-cli-grid");
    grid.innerHTML = "";

    for (const item of CLI_CANDIDATES) {
      const binPath = map.get(item.id) || "";
      const available = Boolean(binPath);
      const selected = this.cliTool === item.id;
      const card = document.createElement("button");
      card.type = "button";
      card.className = `aic-cli-card${available ? " available" : " missing"}${selected ? " selected" : ""}`;
      card.title = available ? binPath : `未检测到 ${item.cmd}`;
      card.innerHTML = `
        <div class="aic-cli-top">
          <span class="aic-cli-dot"></span>
          <span class="aic-cli-name">${esc(item.cmd)}</span>
          <span class="aic-cli-state">${available ? "可用" : "未安装"}</span>
        </div>
        <div class="aic-cli-path">${available ? esc(binPath) : esc(`npm run setup -- --install-cli=${item.cmd}`)}</div>
      `;
      card.addEventListener("click", () => {
        if (this.testing || this.saving) return;
        this.cliTool = item.id;
        this._renderCliCards(detectedClis);
        this._clearProbe();
      });
      grid.appendChild(card);
    }

    const noteEl = this.el.querySelector("#aic-cli-note");
    if (detectedClis.length) {
      noteEl.textContent = `已自动检测到 ${detectedClis.length} 个可用 CLI（${detectedClis.map(c => c.id).join(" / ")}），点击卡片即可切换并测试连通性。`;
    } else {
      noteEl.textContent = "未检测到本机 claude / codex / gemini CLI。建议切换至「OpenAI 兼容」或「Anthropic 兼容」填入 API Key 使用。";
    }
  }

  _collectDraftPayload() {
    const patch = {
      provider: this.provider,
      cliTool: this.cliTool,
      cliModel: this.el.querySelector("#aic-cli-model").value,
      codexHttpProvider: this.el.querySelector("#aic-codex-http-provider").value.trim(),
      baseUrl: this.el.querySelector("#aic-oai-url").value.trim(),
      model: this.el.querySelector("#aic-oai-model").value.trim(),
      anthropicBaseUrl: this.el.querySelector("#aic-ant-url").value.trim(),
      anthropicModel: this.el.querySelector("#aic-ant-model").value.trim(),
      anthropicVersion: this.el.querySelector("#aic-ant-ver").value.trim() || "2023-06-01"
    };
    const oaiKey = this.el.querySelector("#aic-oai-key").value.trim();
    if (oaiKey) patch.apiKey = oaiKey;
    const antKey = this.el.querySelector("#aic-ant-key").value.trim();
    if (antKey) patch.anthropicApiKey = antKey;
    return patch;
  }

  _applyConfigToForm(cfg) {
    this.config = cfg;
    this.browserMode = Boolean(cfg?.browserMode);
    const clis = Array.isArray(cfg.detectedClis) ? cfg.detectedClis : [];
    this.cliTool = cfg.cliTool || clis[0]?.id || "claude";

    // Sync browser vs server provider tabs & BYOK guidance
    const offTab = this.el.querySelector('#aic-provider-tabs .aic-tab[data-prov="offline"]');
    const cliTab = this.el.querySelector('#aic-provider-tabs .aic-tab[data-prov="cli"]');
    const oaiTab = this.el.querySelector('#aic-provider-tabs .aic-tab[data-prov="openai"]');
    const antTab = this.el.querySelector('#aic-provider-tabs .aic-tab[data-prov="anthropic"]');
    offTab?.classList.toggle("hidden", !this.browserMode);
    cliTab?.classList.toggle("hidden", this.browserMode);
    if (oaiTab) oaiTab.textContent = this.browserMode ? "OpenAI 直连 (BYOK)" : "OpenAI 兼容";
    if (antTab) antTab.textContent = this.browserMode ? "Anthropic 直连 (BYOK)" : "Anthropic 兼容";
    this.el.querySelector("#aic-oai-browser-tip")?.classList.toggle("hidden", !this.browserMode);
    this.el.querySelector("#aic-ant-browser-tip")?.classList.toggle("hidden", !this.browserMode);

    const defaultProv = this.browserMode ? "offline" : (clis.length ? "cli" : "openai");
    this._setProviderTab(cfg.provider || defaultProv);
    if (!this.browserMode) this._renderCliCards(clis);

    this.el.querySelector("#aic-cli-model").value = cfg.cliModel || "sonnet";
    this.el.querySelector("#aic-codex-http-provider").value = cfg.codexHttpProvider || "";
    this.el.querySelector("#aic-oai-url").value = cfg.baseUrl || (this.browserMode ? "https://openrouter.ai/api/v1" : "https://api.openai.com/v1");
    this.el.querySelector("#aic-oai-key").value = "";
    this.el.querySelector("#aic-oai-key").placeholder = cfg.hasApiKey ? "已保存密钥（留空保持不变）" : "sk-...";
    this.el.querySelector("#aic-oai-model").value = cfg.model || (this.browserMode ? "openai/gpt-4o-mini" : "gpt-4o-mini");

    this.el.querySelector("#aic-ant-url").value = cfg.anthropicBaseUrl || "https://api.anthropic.com";
    this.el.querySelector("#aic-ant-key").value = "";
    this.el.querySelector("#aic-ant-key").placeholder = cfg.hasAnthropicApiKey ? "已保存密钥（留空保持不变）" : "sk-ant-...";
    this.el.querySelector("#aic-ant-model").value = cfg.anthropicModel || "claude-sonnet-4-20250514";
    this.el.querySelector("#aic-ant-ver").value = cfg.anthropicVersion || "2023-06-01";

    const badge = formatAiButtonBadge(cfg);
    const tagEl = this.el.querySelector("#aic-active-tag");
    tagEl.textContent = badge.text;
    tagEl.classList.toggle("ready", badge.ready);
  }

  _clearProbe() {
    const box = this.el.querySelector("#aic-probe");
    box.classList.add("hidden");
    box.classList.remove("ok", "err");
  }

  _setProbeState({ loading = false, ok = false, title = "", meta = "" }) {
    const box = this.el.querySelector("#aic-probe");
    const spin = this.el.querySelector("#aic-probe-spin");
    const tEl = this.el.querySelector("#aic-probe-title");
    const mEl = this.el.querySelector("#aic-probe-meta");
    box.classList.remove("hidden", "ok", "err");
    if (!loading) box.classList.add(ok ? "ok" : "err");
    spin.classList.toggle("hidden", !loading);
    tEl.textContent = title;
    mEl.textContent = meta;
    mEl.classList.toggle("hidden", !meta);
  }

  _resetPasswordVisibility() {
    for (const id of ["#aic-oai-key", "#aic-ant-key"]) {
      const inp = this.el.querySelector(id);
      if (inp) inp.type = "password";
    }
    this.el.querySelectorAll(".aic-eye-btn").forEach(btn => {
      btn.classList.remove("active");
      btn.setAttribute("aria-pressed", "false");
    });
  }

  async refreshConfig(notify = false) {
    const reqId = ++this._refreshSeq;
    const btn = this.el.querySelector("#aic-btn-rescan");
    if (btn) btn.disabled = true;
    try {
      const cfg = await this.fsClient.fetchAiConfig();
      if (reqId !== this._refreshSeq) return null;
      this._applyConfigToForm(cfg);
      this.onConfigChanged(cfg);
      if (notify) {
        const n = cfg.detectedClis?.length || 0;
        this.onToast(n ? `检测完成：发现 ${n} 个可用本机 CLI` : "检测完成：未发现可用本机 CLI");
      }
      return cfg;
    } catch (err) {
      if (reqId === this._refreshSeq) {
        this.onToast(`读取 AI 配置失败：${err.message}`);
      }
      return null;
    } finally {
      if (reqId === this._refreshSeq && btn) btn.disabled = false;
    }
  }

  async open() {
    this._resetPasswordVisibility();
    this._clearProbe();
    this.el.classList.remove("hidden");
    await this.refreshConfig(false);
  }

  // @section reset_testing_state | 重置连通性探测按钮与测试锁定状态
  _resetTestingState() {
    this.testing = false;
    const testBtn = this.el.querySelector("#aic-btn-test");
    const saveBtn = this.el.querySelector("#aic-btn-save");
    if (testBtn) {
      testBtn.disabled = false;
      testBtn.textContent = "测试连通性";
    }
    if (saveBtn) {
      saveBtn.disabled = this.saving;
    }
  }

  // @section close_modal | 关闭配置弹窗并在探测中主动中止请求
  close() {
    if (this.saving) return;
    if (this.testing || this._testAbortCtrl) {
      const ctrl = this._testAbortCtrl;
      this._testAbortCtrl = null;
      ctrl?.abort();
      this._resetTestingState();
      this._clearProbe();
    }
    this._resetPasswordVisibility();
    this.el.classList.add("hidden");
  }

  // @section run_connectivity_test | 执行未保存草稿的实时连通性探针测试
  async _runConnectivityTest() {
    if (this.testing || this.saving) return;
    this.testing = true;
    const testBtn = this.el.querySelector("#aic-btn-test");
    const saveBtn = this.el.querySelector("#aic-btn-save");
    testBtn.disabled = true;
    saveBtn.disabled = true;
    testBtn.textContent = "测试中...";

    const draft = this._collectDraftPayload();
    const provLabel = draft.provider === "offline"
      ? "离线智能合成引擎"
      : (draft.provider === "cli"
        ? `本机 CLI (${draft.cliTool})`
        : (draft.provider === "anthropic" ? `Anthropic 兼容 (${draft.anthropicModel || "未填模型"})` : `OpenAI 兼容 (${draft.model || "未填模型"})`));

    this._setProbeState({
      loading: true,
      title: `正在探测 ${provLabel} 连通性...`,
      meta: "发送极简探针请求并等待模型真实回复"
    });

    const ctrl = new AbortController();
    this._testAbortCtrl = ctrl;
    try {
      const res = await this.fsClient.testAiConnection(draft, { signal: ctrl.signal });
      if (this._testAbortCtrl !== ctrl) return;
      const ms = typeof res.latencyMs === "number" ? `${res.latencyMs}ms` : "";
      if (res.ok) {
        this._setProbeState({
          loading: false,
          ok: true,
          title: `连通成功${ms ? ` · ${ms}` : ""}${res.model ? ` · ${res.model}` : ""}`,
          meta: `响应: ${res.reply || "OK"}${res.endpoint ? `  |  ${res.endpoint}` : ""}`
        });
      } else {
        this._setProbeState({
          loading: false,
          ok: false,
          title: `连通失败${ms ? ` · ${ms}` : ""}`,
          meta: res.error || "未知连接错误"
        });
      }
    } catch (err) {
      if (this._testAbortCtrl !== ctrl) return;
      this._setProbeState({
        loading: false,
        ok: false,
        title: "连通测试异常",
        meta: err?.message || String(err)
      });
    } finally {
      if (this._testAbortCtrl === ctrl) {
        this._testAbortCtrl = null;
        this._resetTestingState();
      }
    }
  }

  async _save() {
    if (this.saving || this.testing) return;
    this.saving = true;
    const saveBtn = this.el.querySelector("#aic-btn-save");
    const testBtn = this.el.querySelector("#aic-btn-test");
    const cancelBtn = this.el.querySelector("#aic-btn-cancel");
    saveBtn.disabled = true;
    testBtn.disabled = true;
    cancelBtn.disabled = true;
    saveBtn.textContent = "保存中...";
    let ok = false;
    try {
      const patch = this._collectDraftPayload();
      const saved = await this.fsClient.saveAiConfig(patch);
      this._applyConfigToForm(saved);
      this.onConfigChanged(saved);
      this.onToast(`AI 通道已切换为 ${formatAiButtonBadge(saved).text.replace(/^AI · /, "")}`);
      ok = true;
    } catch (err) {
      this.onToast(`保存配置失败：${err.message}`);
    } finally {
      this.saving = false;
      saveBtn.disabled = false;
      testBtn.disabled = false;
      cancelBtn.disabled = false;
      saveBtn.textContent = "保存并启用";
    }
    if (ok) this.close();
  }
}
