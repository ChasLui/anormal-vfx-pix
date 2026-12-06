/**
 * Lazy-Loaded Built-In Template Browser Modal (2,600+ Templates).
 * - Metadata-first query + facet filtering + 24-card pagination (O(1) DOM)
 * - Pure-CSS 7-step palette swatch bars on cards (zero eager canvas allocation)
 * - Single on-demand live animated preview canvas with 32-entry LRU cache & abort-on-switch
 * Strictly browser-safe: zero node:*, zero unguarded Buffer, zero Math.random().
 */
import { compileVfxFile } from "../sdk/core/vfx-file.js";
import { renderClip, renderClipFrame } from "../sdk/core/pipeline.js";
import { clamp } from "../sdk/core/math.js";
import { esc, safeHex } from "./html.js";

const PAGE_SIZE = 24;
const MAX_PREVIEW_CACHE = 32;

const CATEGORY_LABELS = Object.freeze({
  attack: "斩击攻击",
  projectile: "弹道投射",
  beam: "激光射线",
  aoe: "范围爆发",
  impact: "受击冲击",
  cast: "施法蓄力",
  combo: "连段组合",
  status: "状态光环",
  movement: "位移残影",
  ambient: "环境氛围",
  environmental: "场地灾害",
  ultimate: "终极奥义",
  attack_melee: "3D 近战斩击",
  buff_shield: "3D 护盾法阵",
  mc3d_beam: "3D 光柱射线",
  mc3d_aoe: "3D 范围爆发",
  mc3d_projectile: "3D 投射弹道",
  mc3d_sigil: "3D 仪式法阵",
  mc3d_relief: "3D 浮雕体素",
  mc3d_ultimate: "3D 终极奥义"
});

const ELEMENT_LABELS = Object.freeze({
  fire: "火",
  ice: "冰",
  lightning: "雷",
  thunder: "雷",
  poison: "毒",
  venom: "毒",
  dark: "虚空",
  void: "虚空",
  holy: "圣光",
  wind: "风",
  water: "水",
  earth: "土",
  blood: "血",
  arcane: "奥术",
  physical: "物理"
});

const PLAYBACK_LABELS = Object.freeze({
  oneshot: "单次播放",
  loop: "无缝循环",
  travel: "路径飞行"
});

// @section format_category_label | 将模板分类键映射为中文可读标签
function formatCategoryLabel(cat) {
  return CATEGORY_LABELS[cat] || cat || "其他";
}

// @section format_element_label | 将模板元素键映射为中文简写标签
function formatElementLabel(el) {
  return ELEMENT_LABELS[el] || el || "";
}

// @section alpha_blend_rgba | 按标准源覆盖混合前后景 RGBA 像素缓冲
function alphaBlendRgba(dst, src) {
  if (!src) return;
  for (let i = 0; i < dst.length; i += 4) {
    const sa = src[i + 3] / 255;
    if (sa <= 0) continue;
    const da = dst[i + 3] / 255;
    const oa = sa + da * (1 - sa);
    if (oa <= 0) continue;
    const invOa = 1 / oa;
    const daTerm = da * (1 - sa);
    dst[i] = (src[i] * sa + dst[i] * daTerm) * invOa;
    dst[i + 1] = (src[i + 1] * sa + dst[i + 1] * daTerm) * invOa;
    dst[i + 2] = (src[i + 2] * sa + dst[i + 2] * daTerm) * invOa;
    dst[i + 3] = oa * 255;
  }
}

// @section build_frame_rgba | 将单帧前后景渲染输出合成为单个 RGBA 像素缓冲
function buildFrameRgba(frame, width, height) {
  const out = new Uint8ClampedArray(width * height * 4);
  if (frame?.back) alphaBlendRgba(out, frame.back);
  if (frame?.front) alphaBlendRgba(out, frame.front);
  return out;
}

// @section resolve_peak_frame_index | 解析用于首帧瞬时展示的代表性峰值帧索引
function resolvePeakFrameIndex(fileObj, compiled) {
  const count = Math.max(1, compiled?.clip?.frameCount || 20);
  for (const layer of compiled?.layers || []) {
    if (Number.isFinite(layer?.peakFrame)) {
      return clamp(Math.round(layer.peakFrame), 0, count - 1);
    }
  }
  if (Number.isInteger(fileObj?.stage?.triggerFrame)) {
    return clamp(fileObj.stage.triggerFrame, 0, count - 1);
  }
  return clamp(Math.floor(count * 0.45), 0, count - 1);
}

// @section template_browser_modal_class | 2600+ 内置特效模板浏览器模态弹窗控制器
export class TemplateBrowserModal {
  constructor({
    fsClient,
    getRegistry,
    onCreateFromTemplate,
    onReplaceActiveTab,
    onToast
  }) {
    this.fsClient = fsClient;
    this.getRegistry = getRegistry;
    this.onCreateFromTemplate = onCreateFromTemplate;
    this.onReplaceActiveTab = onReplaceActiveTab;
    this.onToast = onToast || (() => {});

    this.targetFolder = "";
    this.stats = null;
    this.pageData = null;
    this.selectedMeta = null;
    this.selectedFull = null;

    this.filters = {
      q: "",
      pipeline: "",
      category: "",
      element: "",
      palette: "",
      trait: "",
      playbackMode: "",
      curatedOnly: false,
      offset: 0,
      limit: PAGE_SIZE
    };

    this._querySeq = 0;
    this._previewSeq = 0;
    this._searchTimer = null;
    this._previewCache = new Map();
    this._activePreview = null;
    this._previewFrame = 0;
    this._previewAcc = 0;
    this._previewPlaying = true;
    this._rafId = 0;
    this._lastMs = 0;
    this._facetsPopulated = false;

    this.el = this._buildDom();
    document.body.appendChild(this.el);

    this._onKeyDown = e => {
      if (e.defaultPrevented || !this.isOpen) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        this.close();
      }
    };
    window.addEventListener("keydown", this._onKeyDown);
  }

  // @section is_open_getter | 返回模板浏览器弹窗当前是否处于打开状态
  get isOpen() {
    return !this.el.classList.contains("hidden");
  }

  // @section build_dom | 自挂载模板浏览器弹窗结构并绑定检索筛选分页与预览交互
  _buildDom() {
    const wrap = document.createElement("div");
    wrap.id = "template-browser-modal";
    wrap.className = "tbm-backdrop hidden";
    wrap.innerHTML = `
      <div class="tbm-dialog" role="dialog" aria-modal="true" aria-labelledby="tbm-title">
        <div class="tbm-head">
          <div class="tbm-head-l">
            <span class="tbm-title" id="tbm-title">内置特效模板库</span>
            <span class="tbm-count-pill" id="tbm-total-pill">加载中…</span>
          </div>
          <div class="tbm-head-r">
            <input id="tbm-search" class="tbm-search" type="text" placeholder="搜索模板名称、ID、元素、修饰或标签..." aria-label="搜索内置特效模板" />
            <button type="button" class="ibtn" id="tbm-close" title="关闭 (Esc)" aria-label="关闭模板库">×</button>
          </div>
        </div>

        <div class="tbm-filters">
          <div class="tbm-seg" id="tbm-pipeline-seg" role="group" aria-label="渲染管线筛选">
            <button type="button" class="tbm-seg-btn active" data-pipeline="">全部</button>
            <button type="button" class="tbm-seg-btn" data-pipeline="pixel">2D 像素</button>
            <button type="button" class="tbm-seg-btn" data-pipeline="mc3d">MC 3D</button>
          </div>
          <button type="button" id="tbm-curated-btn" class="tbtn xs" aria-pressed="false" title="仅显示 26 套经典精选模板">仅看精选 (26)</button>
          <select id="tbm-elem-sel" class="sb-select tbm-sel" aria-label="按元素筛选">
            <option value="">全部元素</option>
          </select>
          <select id="tbm-pal-sel" class="sb-select tbm-sel" aria-label="按色板筛选">
            <option value="">全部色板</option>
          </select>
          <select id="tbm-trait-sel" class="sb-select tbm-sel" aria-label="按修饰筛选">
            <option value="">全部修饰</option>
          </select>
          <select id="tbm-mode-sel" class="sb-select tbm-sel" aria-label="按播放模式筛选">
            <option value="">全部模式</option>
            <option value="oneshot">单次播放 (oneshot)</option>
            <option value="loop">无缝循环 (loop)</option>
            <option value="travel">路径飞行 (travel)</option>
          </select>
          <button type="button" id="tbm-reset-btn" class="tbtn xs">重置</button>
        </div>

        <div class="tbm-cats" id="tbm-cats" role="tablist" aria-label="模板分类"></div>

        <div class="tbm-body">
          <div class="tbm-list-col">
            <div class="tbm-grid" id="tbm-grid"></div>
            <div class="tbm-pager">
              <span class="tbm-pager-info" id="tbm-pager-info">—</span>
              <div class="tbm-pager-btns">
                <button type="button" id="tbm-prev-btn" class="tbtn xs" disabled>上一页</button>
                <button type="button" id="tbm-next-btn" class="tbtn xs" disabled>下一页</button>
              </div>
            </div>
          </div>

          <aside class="tbm-preview-col" aria-label="选中模板实时预览">
            <div class="tbm-stage-wrap">
              <canvas id="tbm-preview-canvas" class="tbm-canvas" width="128" height="128"></canvas>
              <div class="tbm-stage-badges">
                <span id="tbm-pv-pipe" class="tbm-badge hidden">2D</span>
                <span id="tbm-pv-frame" class="tbm-badge mono">01 / 20</span>
              </div>
              <button type="button" id="tbm-pv-play" class="tbtn xs tbm-pv-play-btn" title="播放 / 暂停预览">暂停</button>
            </div>
            <div class="tbm-detail">
              <div class="tbm-detail-name" id="tbm-detail-name">点击左侧任意模板预览</div>
              <div class="tbm-detail-id mono" id="tbm-detail-id">—</div>
              <div class="tbm-detail-ramp" id="tbm-detail-ramp"></div>
              <div class="tbm-detail-tags" id="tbm-detail-tags"></div>
            </div>
            <div class="tbm-actions">
              <button type="button" id="tbm-btn-create" class="tbtn sm primary" disabled>新建到当前目录</button>
              <button type="button" id="tbm-btn-replace" class="tbtn sm" disabled>替换当前标签页</button>
            </div>
          </aside>
        </div>
      </div>
    `;

    this._searchInput = wrap.querySelector("#tbm-search");
    this._totalPill = wrap.querySelector("#tbm-total-pill");
    this._catsEl = wrap.querySelector("#tbm-cats");
    this._gridEl = wrap.querySelector("#tbm-grid");
    this._pagerInfoEl = wrap.querySelector("#tbm-pager-info");
    this._prevBtn = wrap.querySelector("#tbm-prev-btn");
    this._nextBtn = wrap.querySelector("#tbm-next-btn");
    this._curatedBtn = wrap.querySelector("#tbm-curated-btn");
    this._elemSel = wrap.querySelector("#tbm-elem-sel");
    this._palSel = wrap.querySelector("#tbm-pal-sel");
    this._traitSel = wrap.querySelector("#tbm-trait-sel");
    this._modeSel = wrap.querySelector("#tbm-mode-sel");
    this._pvCanvas = wrap.querySelector("#tbm-preview-canvas");
    this._pvCtx = this._pvCanvas.getContext("2d");
    this._pvPipe = wrap.querySelector("#tbm-pv-pipe");
    this._pvFrame = wrap.querySelector("#tbm-pv-frame");
    this._pvPlayBtn = wrap.querySelector("#tbm-pv-play");
    this._detailName = wrap.querySelector("#tbm-detail-name");
    this._detailId = wrap.querySelector("#tbm-detail-id");
    this._detailRamp = wrap.querySelector("#tbm-detail-ramp");
    this._detailTags = wrap.querySelector("#tbm-detail-tags");
    this._createBtn = wrap.querySelector("#tbm-btn-create");
    this._replaceBtn = wrap.querySelector("#tbm-btn-replace");

    wrap.addEventListener("pointerdown", e => {
      if (e.target === wrap) this.close();
    });
    wrap.querySelector("#tbm-close").addEventListener("click", () => this.close());

    this._searchInput.addEventListener("input", () => {
      clearTimeout(this._searchTimer);
      this._searchTimer = setTimeout(() => {
        this.filters.q = this._searchInput.value.trim();
        this.filters.offset = 0;
        this._runQuery();
      }, 100);
    });

    wrap.querySelectorAll("#tbm-pipeline-seg .tbm-seg-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        const pipe = btn.dataset.pipeline || "";
        this.filters.pipeline = pipe;
        this.filters.category = "";
        this.filters.offset = 0;
        wrap.querySelectorAll("#tbm-pipeline-seg .tbm-seg-btn").forEach(b => b.classList.toggle("active", b === btn));
        this._renderCategoryTabs();
        this._runQuery();
      });
    });

    this._curatedBtn.addEventListener("click", () => {
      this.filters.curatedOnly = !this.filters.curatedOnly;
      this.filters.offset = 0;
      this._curatedBtn.classList.toggle("active", this.filters.curatedOnly);
      this._curatedBtn.setAttribute("aria-pressed", String(this.filters.curatedOnly));
      this._runQuery();
    });

    this._elemSel.addEventListener("change", () => {
      this.filters.element = this._elemSel.value;
      this.filters.offset = 0;
      this._runQuery();
    });
    this._palSel.addEventListener("change", () => {
      this.filters.palette = this._palSel.value;
      this.filters.offset = 0;
      this._runQuery();
    });
    this._traitSel.addEventListener("change", () => {
      this.filters.trait = this._traitSel.value;
      this.filters.offset = 0;
      this._runQuery();
    });
    this._modeSel.addEventListener("change", () => {
      this.filters.playbackMode = this._modeSel.value;
      this.filters.offset = 0;
      this._runQuery();
    });

    wrap.querySelector("#tbm-reset-btn").addEventListener("click", () => {
      this._resetFilters();
      this._runQuery();
    });

    this._prevBtn.addEventListener("click", () => {
      if (this.filters.offset <= 0) return;
      this.filters.offset = Math.max(0, this.filters.offset - PAGE_SIZE);
      this._runQuery();
    });
    this._nextBtn.addEventListener("click", () => {
      if (!this.pageData?.hasMore) return;
      this.filters.offset += PAGE_SIZE;
      this._runQuery();
    });

    this._pvPlayBtn.addEventListener("click", () => {
      this._previewPlaying = !this._previewPlaying;
      this._pvPlayBtn.textContent = this._previewPlaying ? "暂停" : "播放";
      if (this._previewPlaying) this._startPreviewLoop();
      else this._stopPreviewLoop();
    });

    this._createBtn.addEventListener("click", async () => {
      await this._commitAction("create");
    });
    this._replaceBtn.addEventListener("click", async () => {
      await this._commitAction("replace");
    });

    return wrap;
  }

  // @section reset_filters | 重置模板浏览器全部检索与多维分面条件
  _resetFilters() {
    this.filters = {
      q: "",
      pipeline: "",
      category: "",
      element: "",
      palette: "",
      trait: "",
      playbackMode: "",
      curatedOnly: false,
      offset: 0,
      limit: PAGE_SIZE
    };
    this._searchInput.value = "";
    this._elemSel.value = "";
    this._palSel.value = "";
    this._traitSel.value = "";
    this._modeSel.value = "";
    this._curatedBtn.classList.remove("active");
    this._curatedBtn.setAttribute("aria-pressed", "false");
    this.el.querySelectorAll("#tbm-pipeline-seg .tbm-seg-btn").forEach(b => {
      b.classList.toggle("active", (b.dataset.pipeline || "") === "");
    });
    this._renderCategoryTabs();
  }

  // @section open_modal | 打开模板浏览器并加载初始统计与首屏模板分页
  async open(folderPath = "") {
    this.targetFolder = folderPath || "";
    this.el.classList.remove("hidden");
    this._createBtn.textContent = this.targetFolder ? `新建到 ${this.targetFolder}` : "新建到项目根目录";
    if (!this.stats) {
      this.stats = await this.fsClient.fetchTemplateStats().catch(() => null);
    }
    this._populateFacetDropdowns();
    this._renderCategoryTabs();
    await this._runQuery();
    this._searchInput.focus();
  }

  // @section close_modal | 关闭模板浏览器取消在途预览并停止动画循环释放主线程
  close() {
    clearTimeout(this._searchTimer);
    this._previewSeq++;
    this._stopPreviewLoop();
    this._activePreview = null;
    this.el.classList.add("hidden");
  }

  // @section populate_facet_dropdowns | 使用模板统计分面与注册表填充元素色板修饰筛选器
  _populateFacetDropdowns() {
    if (this._facetsPopulated || !this.stats) return;
    const reg = this.getRegistry?.();
    const facets = this.stats?.facets || {};

    const elemCounts = facets.elements || {};
    const elemKeys = Object.keys(elemCounts).sort((a, b) => (elemCounts[b] || 0) - (elemCounts[a] || 0));
    this._elemSel.innerHTML = `<option value="">全部元素</option>` + elemKeys.map(k =>
      `<option value="${esc(k)}">${esc(formatElementLabel(k))} (${elemCounts[k]})</option>`
    ).join("");

    const palCounts = facets.palettes || {};
    const palKeys = Object.keys(palCounts).sort((a, b) => (palCounts[b] || 0) - (palCounts[a] || 0));
    this._palSel.innerHTML = `<option value="">全部色板</option>` + palKeys.map(k => {
      const def = reg?.get?.("palette", k);
      const label = def?.name ? `${def.name} (${palCounts[k]})` : `${k} (${palCounts[k]})`;
      return `<option value="${esc(k)}">${esc(label)}</option>`;
    }).join("");

    const traitCounts = facets.traits || {};
    const traitKeys = Object.keys(traitCounts).sort((a, b) => (traitCounts[b] || 0) - (traitCounts[a] || 0));
    this._traitSel.innerHTML = `<option value="">全部修饰</option>` + traitKeys.map(k => {
      const def = reg?.get?.("trait", k);
      const label = def?.name ? `${def.name} (${traitCounts[k]})` : `${k} (${traitCounts[k]})`;
      return `<option value="${esc(k)}">${esc(label)}</option>`;
    }).join("");

    if (this.stats) {
      const pipeBtns = this.el.querySelectorAll("#tbm-pipeline-seg .tbm-seg-btn");
      pipeBtns.forEach(btn => {
        const p = btn.dataset.pipeline || "";
        if (p === "") btn.textContent = `全部 (${this.stats.total})`;
        else if (p === "pixel") btn.textContent = `2D 像素 (${this.stats.pixel})`;
        else if (p === "mc3d") btn.textContent = `MC 3D (${this.stats.mc3d})`;
      });
      this._curatedBtn.textContent = `仅看精选 (${this.stats.curated || 26})`;
    }

    this._facetsPopulated = true;
  }

  // @section render_category_tabs | 按当前渲染管线渲染分类筛选标签页
  _renderCategoryTabs() {
    const catCounts = this.stats?.facets?.categories || {};
    const allCats = Object.keys(catCounts).filter(k => {
      if (!this.filters.pipeline) return true;
      const is3dCat = k.startsWith("mc3d_") || k === "attack_melee" || k === "buff_shield";
      return this.filters.pipeline === "mc3d" ? is3dCat : !is3dCat;
    }).sort((a, b) => (catCounts[b] || 0) - (catCounts[a] || 0));

    this._catsEl.innerHTML = "";
    const addTab = (catId, label) => {
      const b = document.createElement("button");
      b.type = "button";
      b.role = "tab";
      b.className = `tbm-cat-btn ${this.filters.category === catId ? "active" : ""}`;
      b.setAttribute("aria-selected", String(this.filters.category === catId));
      b.textContent = label;
      b.addEventListener("click", () => {
        this.filters.category = catId;
        this.filters.offset = 0;
        this._renderCategoryTabs();
        this._runQuery();
      });
      this._catsEl.appendChild(b);
    };

    addTab("", "全部分类");
    for (const c of allCats) {
      addTab(c, `${formatCategoryLabel(c)} (${catCounts[c]})`);
    }
  }

  // @section run_query | 执行防竞态分页查询并刷新当前 24 张模板卡片网格
  async _runQuery() {
    const seq = ++this._querySeq;
    try {
      const res = await this.fsClient.queryTemplates({ ...this.filters });
      if (seq !== this._querySeq) return;
      this.pageData = res;
      this._renderGrid(res);
      if (res.templates.length > 0) {
        const stillVisible = this.selectedMeta && res.templates.some(t => t.id === this.selectedMeta.id);
        if (!stillVisible || !this._activePreview) {
          this._selectCard(stillVisible ? this.selectedMeta : res.templates[0]);
        }
      } else {
        this.selectedMeta = null;
        this.selectedFull = null;
        this._previewSeq++;
        this._activePreview = null;
        this._stopPreviewLoop();
        this._pvCtx.clearRect(0, 0, this._pvCanvas.width, this._pvCanvas.height);
        this._pvPipe.classList.add("hidden");
        this._pvFrame.textContent = "-- / --";
        this._detailName.textContent = "无匹配模板";
        this._detailId.textContent = "请调整搜索关键词或筛选条件";
        this._detailRamp.innerHTML = "";
        this._detailTags.innerHTML = "";
        this._createBtn.disabled = true;
        this._replaceBtn.disabled = true;
      }
    } catch (err) {
      if (seq !== this._querySeq) return;
      this.onToast(`查询模板失败：${err?.message || err}`);
    }
  }

  // @section resolve_palette_colors | 按色板标识从注册表读取 7 阶十六进制颜色数组
  _resolvePaletteColors(meta) {
    const reg = this.getRegistry?.();
    const pid = meta?.paletteId || meta?.palette || "azure";
    const pal = reg?.get?.("palette", pid) || reg?.get?.("palette", "azure");
    return pal?.colors || pal?.palette || ["#0d0f14", "#2a2f3a", "#4a5262", "#737d90", "#a3acbd", "#d4d9e3", "#ffffff"];
  }

  // @section render_grid | 以固定每页 24 张卡片渲染纯 CSS 色条模板网格保证 O(1) DOM 规模
  _renderGrid(res) {
    const total = res.total || 0;
    const filtered = res.filtered || 0;
    const list = res.templates || [];
    this._totalPill.textContent = filtered === total
      ? `共 ${total} 套`
      : `匹配 ${filtered} / ${total} 套`;

    const start = filtered === 0 ? 0 : res.offset + 1;
    const end = Math.min(filtered, res.offset + list.length);
    const totalPages = Math.max(1, Math.ceil(filtered / PAGE_SIZE));
    const curPage = Math.floor(res.offset / PAGE_SIZE) + 1;
    this._pagerInfoEl.textContent = filtered === 0
      ? "0 条结果"
      : `第 ${curPage} / ${totalPages} 页 · 显示 ${start}–${end} / ${filtered}`;
    this._prevBtn.disabled = res.offset <= 0;
    this._nextBtn.disabled = !res.hasMore;

    this._gridEl.innerHTML = "";
    if (!list.length) {
      const empty = document.createElement("div");
      empty.className = "tbm-empty";
      empty.textContent = "没有找到符合条件的内置模板，可点击「重置」恢复全部列表";
      this._gridEl.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const tpl of list) {
      const card = document.createElement("button");
      card.type = "button";
      card.className = `tbm-card ${this.selectedMeta?.id === tpl.id ? "active" : ""}`;
      card.dataset.id = tpl.id;

      const colors = this._resolvePaletteColors(tpl);
      const swatches = colors.map(c => `<span style="background:${safeHex(c)}"></span>`).join("");
      const isMc3d = (tpl.pipeline || "pixel") === "mc3d";
      const pipeBadge = isMc3d
        ? `<span class="tbm-tag mc3d">MC 3D</span>`
        : `<span class="tbm-tag">2D</span>`;
      const curatedBadge = tpl.curated ? `<span class="tbm-tag curated">精选</span>` : "";
      const frames = tpl.frames || tpl.playback?.frames || 20;
      const elems = (tpl.elements || []).map(formatElementLabel).filter(Boolean).join("/");
      const sub = [formatCategoryLabel(tpl.category), `${frames}帧`, elems].filter(Boolean).join(" · ");

      card.innerHTML = `
        <div class="tbm-card-ramp">${swatches}</div>
        <div class="tbm-card-top">
          <span class="tbm-card-name" title="${esc(tpl.name)}">${esc(tpl.name)}</span>
          <span class="tbm-card-badges">${curatedBadge}${pipeBadge}</span>
        </div>
        <div class="tbm-card-sub" title="${esc(sub)}">${esc(sub)}</div>
      `;
      card.addEventListener("click", () => this._selectCard(tpl));
      card.addEventListener("dblclick", async () => {
        await this._selectCard(tpl);
        await this._commitAction("create");
      });
      frag.appendChild(card);
    }
    this._gridEl.appendChild(frag);
  }

  // @section select_card | 选中单张模板卡片并按需懒加载其唯一预览画布帧序列
  async _selectCard(meta) {
    if (!meta) return;
    this._stopPreviewLoop();
    this._activePreview = null;
    this.selectedMeta = meta;
    this.selectedFull = null;
    for (const el of this._gridEl.children) {
      el.classList.toggle("active", el.dataset.id === meta.id);
    }

    const isMc3d = (meta.pipeline || "pixel") === "mc3d";
    this._pvPipe.textContent = isMc3d ? "MC 3D" : "2D 像素";
    this._pvPipe.className = `tbm-badge ${isMc3d ? "mc3d" : ""}`;
    this._detailName.textContent = meta.name || meta.id;
    this._detailId.textContent = meta.dataId && meta.dataId !== meta.id
      ? `${meta.id} (${meta.dataId})`
      : meta.id;

    const colors = this._resolvePaletteColors(meta);
    this._detailRamp.innerHTML = colors.map(c => `<span style="background:${safeHex(c)}"></span>`).join("");

    const tagPills = [
      formatCategoryLabel(meta.category),
      PLAYBACK_LABELS[meta.playbackMode || meta.playback?.mode] || "",
      `${meta.frames || meta.playback?.frames || 20} 帧 @ ${meta.fps || meta.playback?.fps || 24}fps`,
      ...(meta.elements || []).map(formatElementLabel),
      ...(meta.traits || []).slice(0, 3)
    ].filter(Boolean);
    this._detailTags.innerHTML = tagPills.map(t => `<span class="tbm-pill">${esc(t)}</span>`).join("");

    this._createBtn.disabled = false;
    this._replaceBtn.disabled = false;

    const seq = ++this._previewSeq;
    const cached = this._getPreviewCache(meta.id);
    if (cached) {
      this.selectedFull = cached.fullTpl;
      this._activatePreview(cached);
      return;
    }

    try {
      const fullTpl = await this.fsClient.fetchTemplate(meta.id);
      if (seq !== this._previewSeq || !this.isOpen || !fullTpl?.data) return;
      this.selectedFull = fullTpl;
      const reg = this.getRegistry?.();
      const compiled = compileVfxFile(fullTpl.data, reg);
      const peakIdx = resolvePeakFrameIndex(fullTpl.data, compiled);
      const firstFrame = renderClipFrame(compiled, reg, peakIdx);
      const W = compiled.stage?.width || 128;
      const H = compiled.stage?.height || 128;
      const firstRgba = buildFrameRgba(firstFrame, W, H);

      // Paint instant single peak frame immediately before full sequence bake
      this._paintRgbaToPreview(firstRgba, W, H);
      this._pvFrame.textContent = `${String(peakIdx + 1).padStart(2, "0")} / ${String(compiled.clip?.frameCount || 20).padStart(2, "0")}`;

      // Defer full clip bake by 1 frame so card selection feels instant
      await new Promise(resolve => requestAnimationFrame(resolve));
      if (seq !== this._previewSeq || !this.isOpen) return;

      const clip = renderClip(compiled, reg);
      const rgbaFrames = clip.frames.map(fr => buildFrameRgba(fr, clip.width, clip.height));
      const entry = {
        id: meta.id,
        fullTpl,
        width: clip.width,
        height: clip.height,
        fps: clip.fps || 24,
        frameCount: clip.frameCount || rgbaFrames.length,
        rgbaFrames
      };
      this._setPreviewCache(meta.id, entry);
      this._activatePreview(entry);
    } catch (err) {
      if (seq !== this._previewSeq) return;
      this.onToast(`预览模板失败：${err?.message || err}`);
    }
  }

  // @section preview_lru | 维护 32 项模板动画预览帧序列 LRU 缓存避免显存与堆膨胀
  _getPreviewCache(id) {
    if (!this._previewCache.has(id)) return null;
    const v = this._previewCache.get(id);
    this._previewCache.delete(id);
    this._previewCache.set(id, v);
    return v;
  }

  _setPreviewCache(id, entry) {
    if (this._previewCache.has(id)) {
      this._previewCache.delete(id);
    } else if (this._previewCache.size >= MAX_PREVIEW_CACHE) {
      const oldest = this._previewCache.keys().next().value;
      if (oldest !== undefined) this._previewCache.delete(oldest);
    }
    this._previewCache.set(id, entry);
  }

  // @section activate_preview | 激活当前选中模板的动画帧序列并启动预览循环
  _activatePreview(entry) {
    this._activePreview = entry;
    this._previewFrame = 0;
    this._previewAcc = 0;
    this._paintPreviewFrame(0);
    if (this._previewPlaying && this.isOpen) {
      this._startPreviewLoop();
    }
  }

  // @section paint_rgba_to_preview | 将单帧 RGBA 像素缓冲绘制到模板预览画布
  _paintRgbaToPreview(rgba, W, H) {
    if (this._pvCanvas.width !== W || this._pvCanvas.height !== H) {
      this._pvCanvas.width = W;
      this._pvCanvas.height = H;
    }
    const img = new ImageData(rgba, W, H);
    this._pvCtx.clearRect(0, 0, W, H);
    this._pvCtx.putImageData(img, 0, 0);
  }

  // @section paint_preview_frame | 绘制当前缓存动画帧并刷新右上角帧号读数
  _paintPreviewFrame(idx) {
    const pv = this._activePreview;
    if (!pv || !pv.rgbaFrames.length) return;
    const f = clamp(idx, 0, pv.rgbaFrames.length - 1);
    this._paintRgbaToPreview(pv.rgbaFrames[f], pv.width, pv.height);
    this._pvFrame.textContent = `${String(f + 1).padStart(2, "0")} / ${String(pv.frameCount).padStart(2, "0")}`;
  }

  // @section preview_loop | 驱动模态弹窗打开期间的单画布动画播放循环
  _startPreviewLoop() {
    if (this._rafId || !this.isOpen || !this._previewPlaying || !this._activePreview) return;
    this._lastMs = performance.now();
    const step = now => {
      this._rafId = 0;
      if (!this.isOpen || !this._previewPlaying || !this._activePreview) return;
      const dt = Math.min(0.05, Math.max(0, (now - this._lastMs) / 1000));
      this._lastMs = now;
      const pv = this._activePreview;
      const frameStep = 1 / Math.max(1, pv.fps || 24);
      this._previewAcc += dt;
      if (this._previewAcc >= frameStep) {
        this._previewAcc %= frameStep;
        this._previewFrame = (this._previewFrame + 1) % Math.max(1, pv.frameCount);
        this._paintPreviewFrame(this._previewFrame);
      }
      this._rafId = requestAnimationFrame(step);
    };
    this._rafId = requestAnimationFrame(step);
  }

  _stopPreviewLoop() {
    if (!this._rafId) return;
    cancelAnimationFrame(this._rafId);
    this._rafId = 0;
  }

  // @section commit_action | 执行选中模板的新建或替换当前标签页操作
  async _commitAction(mode) {
    if (!this.selectedMeta) return;
    let full = this.selectedFull;
    if (!full?.data) {
      full = await this.fsClient.fetchTemplate(this.selectedMeta.id).catch(() => null);
    }
    if (!full?.data) {
      this.onToast(`无法加载模板「${this.selectedMeta.name}」`);
      return;
    }
    const targetFolder = this.targetFolder;
    this.close();
    if (mode === "replace") {
      await this.onReplaceActiveTab?.(full);
    } else {
      await this.onCreateFromTemplate?.(targetFolder, full);
    }
  }
}
