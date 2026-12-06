/**
 * Left Sidebar:
 *   Pane 1: Freeform Project File Tree (user-managed folders & .vfx.json files)
 *   Pane 2: 4-Group Data-Flow Node Catalog (主图层 / 笔触纹理 / 动态修饰 / 元素与色板)
 * Strict zero-emoji monochrome SVG aesthetic.
 */
import { ELEMENTS } from "../sdk/core/categories.js";
import { esc, safeHex } from "./html.js";

const SVG_FOLDER = `<svg class="ft-ico" viewBox="0 0 16 16"><path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.3 1.5h5.3A1.2 1.2 0 0 1 14 5.7v6.1a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8z" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>`;
const SVG_FILE = `<svg class="ft-ico" viewBox="0 0 16 16"><path d="M4 2.5h5.2L12.5 5.8v7.7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M9 2.5v3.5h3.5" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>`;
const SVG_CHEV = `<svg class="ft-chev" viewBox="0 0 12 12"><path d="M4.2 2.8L7.8 6L4.2 9.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const LIB_PAGE_SIZE = 30;
const LIB_SEARCH_DEBOUNCE_MS = 120;

const fmtNum = n => Number(n || 0).toLocaleString("en-US");

const STATIC_SHAPES = Object.freeze([
  Object.freeze({ kind: "ribbon", assetId: "ribbon", name: "条带斩击", tag: "条带", desc: "沿内置运动曲线扫出动态刀光（内置预设笔触）", color: "#86d3b2" }),
  Object.freeze({ kind: "projectile", assetId: "orb", name: "能量法球", tag: "弹道", desc: "抛物线/自定义曲线飞行法球与拖尾", color: "#f59e0b" }),
  Object.freeze({ kind: "projectile", assetId: "arrow", name: "穿刺箭矢", tag: "弹道", desc: "高速直线/曲线箭矢与尾羽拖尾", color: "#f59e0b" }),
  Object.freeze({ kind: "projectile", assetId: "bolt", name: "波动能量弹", tag: "弹道", desc: "正弦波动追踪弹道", color: "#f59e0b" }),
  Object.freeze({ kind: "projectile", assetId: "shard", name: "晶刺飞镖", tag: "弹道", desc: "多面体晶刺投射物", color: "#f59e0b" }),
  Object.freeze({ kind: "beam", assetId: "beam", name: "激光射线", tag: "激光", desc: "蓄力瞄准 → 爆发光柱 → 消散", color: "#f59e0b" }),
  Object.freeze({ kind: "emitter", assetId: "shield", name: "球形护盾", tag: "循环", desc: "无缝循环呼吸护盾与扫光", color: "#58d6ff" }),
  Object.freeze({ kind: "emitter", assetId: "orbit", name: "环绕光环", tag: "循环", desc: "前后景分层环绕轨道灵球", color: "#58d6ff" }),
  Object.freeze({ kind: "emitter", assetId: "rise", name: "升腾灼烧", tag: "循环", desc: "无缝上升火焰/毒雾微粒", color: "#58d6ff" }),
  Object.freeze({ kind: "emitter", assetId: "frost", name: "寒霜冰晶", tag: "循环", desc: "环绕浮游棱晶与闪烁高光", color: "#58d6ff" }),
  Object.freeze({ kind: "emitter", assetId: "heal", name: "治疗星尘", tag: "循环", desc: "底座光圈与上升十字星", color: "#58d6ff" })
]);

const NODE_GROUPS = [
  {
    id: "shapes",
    assetType: "body",
    label: "形态对象",
    color: "#86d3b2",
    desc: "自定义多曲线形态、条带、主体、弹道、激光与循环",
    icon: `<svg viewBox="0 0 16 16"><path d="M2.5 5.5L8 2.5l5.5 3L8 8.5zM2.5 8.5L8 11.5l5.5-3M2.5 11.2L8 14l5.5-2.8" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`
  },
  {
    id: "textures",
    assetType: "texture",
    label: "笔触纹理",
    color: "#a8b3cf",
    desc: "白模笔触纹理节点（可连至条带、弹道或激光）",
    icon: `<svg viewBox="0 0 16 16"><path d="M2.5 11.5c2.2-5 5.4-7.5 11-8.5-1.4 4.8-4.5 7.8-11 8.5z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>`
  },
  {
    id: "traits",
    assetType: "trait",
    label: "动态修饰",
    color: "#6ca6f8",
    desc: "残影 / 电弧 / 侵蚀 / 故障 / 冲击帧 / 冲击波",
    icon: `<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.2" fill="none" stroke="currentColor" stroke-width="1.3" stroke-dasharray="2.4 2"/><circle cx="8" cy="8" r="2" fill="currentColor"/></svg>`
  },
  {
    id: "elements",
    assetType: "element",
    label: "元素粒子",
    color: "#e09f67",
    desc: "纯物理微粒与声学材质（可接色板输入）",
    icon: `<svg viewBox="0 0 16 16"><path d="M8 2.2c2.2 2.4 4 4.7 4 7.1a4 4 0 1 1-8 0c0-2.4 1.8-4.7 4-7.1z" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>`
  },
  {
    id: "palettes",
    assetType: "palette",
    label: "色板",
    color: "#c4a7e7",
    desc: "7 阶白模自由映射色板（可连元素或主体）",
    icon: `<svg viewBox="0 0 16 16"><rect x="2.2" y="4.5" width="11.6" height="7" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M6 4.5v7M10 4.5v7" stroke="currentColor" stroke-width="1.2"/></svg>`
  },
  {
    id: "mc_shaders",
    assetType: "mc_shader",
    label: "MC 3D 着色器",
    color: "#e5b567",
    desc: "网易 MC 3D 网格着色器（连至任意形态节点升级 3D）",
    icon: `<svg viewBox="0 0 16 16"><polygon points="8,1.8 14,5.2 14,10.8 8,14.2 2,10.8 2,5.2" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 1.8v6.2M8 8l6-2.8M8 8L2 5.2" stroke="currentColor" stroke-width="1.1"/></svg>`
  },
  {
    id: "mc_postfx",
    assetType: "mc_postfx",
    label: "MC 后处理",
    color: "#eb6f92",
    desc: "5-Pass 深度泛光/地形打光/轮廓/压暗/空间扭曲/冲击帧",
    icon: `<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="3" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2l-1.4 1.4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>`
  }
];

function matchesTokens(haystack, tokens) {
  if (!tokens.length) return true;
  const low = String(haystack || "").toLowerCase();
  for (let i = 0; i < tokens.length; i++) {
    if (!low.includes(tokens[i])) return false;
  }
  return true;
}

// @section sidebar_controller_class | 管理左侧项目文件树与正交节点库侧边栏控制器
export class SidebarController {
  constructor(opts) {
    this.treeEl = opts.treeEl;
    this.searchEl = opts.searchEl;
    this.libSearchEl = opts.libSearchEl;
    this.libListEl = opts.libListEl;
    this.ctxMenuEl = opts.ctxMenuEl;
    this.registry = opts.registry;
    this.callbacks = opts.callbacks;
    this.isBrowserMode = opts.isBrowserMode || (() => false);

    this.entries = [];
    this.templates = [];
    this.templateTotal = 0;
    this.customShapes = [];
    this.hiddenNodes = new Set();
    this.activeFilePath = null;
    this.searchQuery = "";
    this.libQuery = "";
    this.expanded = new Set();
    this.expandedGroups = new Set(); // All node catalog groups collapsed by default
    this.libCuratedOnly = false;
    this.groupLimits = Object.create(null);
    this.groupFamilies = Object.create(null);
    this._libSearchTimer = null;
    this.draggedPath = null;
    this._initializedExpand = false;

    this._bindSearch();
    this._bindTreeRootEvents();
    this._bindGlobalCloseMenu();
  }

  _bindSearch() {
    this.searchEl?.addEventListener("input", () => {
      this.searchQuery = this.searchEl.value.trim().toLowerCase();
      this.renderTree();
    });
    this.libSearchEl?.addEventListener("input", () => {
      clearTimeout(this._libSearchTimer);
      this._libSearchTimer = setTimeout(() => {
        this._libSearchTimer = null;
        this.libQuery = this.libSearchEl.value.trim().toLowerCase();
        this.groupLimits = Object.create(null);
        this.groupFamilies = Object.create(null);
        this.renderLibrary();
      }, LIB_SEARCH_DEBOUNCE_MS);
    });
  }

  _bindTreeRootEvents() {
    if (!this.treeEl) return;
    // Allow right-clicking empty tree area to create folder/effect at root
    this.treeEl.addEventListener("contextmenu", e => {
      if (e.target !== this.treeEl) return;
      e.preventDefault();
      this.showContextMenu(e.clientX, e.clientY, { type: "root", path: "" });
    });
    // Allow dropping files/folders onto empty tree area to move them to root
    this.treeEl.addEventListener("dragover", e => {
      if (e.target !== this.treeEl || !this.draggedPath) return;
      e.preventDefault();
      this.treeEl.classList.add("drag-over");
    });
    this.treeEl.addEventListener("dragleave", () => this.treeEl.classList.remove("drag-over"));
    this.treeEl.addEventListener("drop", e => {
      this.treeEl.classList.remove("drag-over");
      if (e.target !== this.treeEl) return;
      const srcPath = e.dataTransfer.getData("text/vfx-path") || this.draggedPath;
      this.draggedPath = null;
      if (!srcPath || !srcPath.includes("/")) return;
      e.preventDefault();
      this.callbacks.onMoveEntry(srcPath, "");
    });
  }

  _bindGlobalCloseMenu() {
    if (typeof window === "undefined" || !this.ctxMenuEl) return;
    window.addEventListener("pointerdown", e => {
      if (!this.ctxMenuEl.classList.contains("hidden") && !this.ctxMenuEl.contains(e.target)) {
        this.hideContextMenu();
      }
    });
    window.addEventListener("blur", () => this.hideContextMenu());
    window.addEventListener("keydown", e => {
      if (e.key === "Escape" && !this.ctxMenuEl.classList.contains("hidden")) {
        e.preventDefault();
        this.hideContextMenu();
      }
    });
  }

  setData({ entries, templates, templateTotal, hiddenNodes, customShapes, registry }) {
    if (registry) this.registry = registry;
    if (entries) {
      this.entries = entries;
      if (!this._initializedExpand) {
        for (const it of entries) {
          if (it.type === "folder") this.expanded.add(it.path);
        }
        this._initializedExpand = true;
      }
    }
    if (templates) this.templates = templates;
    if (Number.isInteger(templateTotal) && templateTotal >= 0) this.templateTotal = templateTotal;
    else if (templates && this.templateTotal === 0) this.templateTotal = templates.length;
    if (customShapes) this.customShapes = customShapes;
    if (hiddenNodes) this.hiddenNodes = new Set(hiddenNodes);
    this.renderTree();
    this.renderLibrary();
  }

  // @section get_quick_featured_templates | 从模板列表中挑选最多 8 套常用精选模板用于右键菜单快捷新建
  _getQuickFeaturedTemplates(maxCount = 8) {
    if (!Array.isArray(this.templates) || !this.templates.length) return [];
    const preferredIds = [
      "attack_crescent",
      "attack_flame_slash",
      "projectile_fireball",
      "aoe_gravity",
      "impact_thunder_spark",
      "status_frost_orbit",
      "mc3d_molten_slash",
      "mc3d_hex_aegis_beam"
    ];
    const byId = new Map();
    for (const t of this.templates) {
      if (t?.id) byId.set(t.id, t);
    }
    const picked = [];
    const seen = new Set();
    for (const id of preferredIds) {
      const hit = byId.get(id);
      if (hit && !seen.has(hit.id)) {
        seen.add(hit.id);
        picked.push(hit);
      }
      if (picked.length >= maxCount) return picked;
    }
    for (const t of this.templates) {
      if (!t?.id || seen.has(t.id)) continue;
      if (t.curated || t.featured) {
        seen.add(t.id);
        picked.push(t);
      }
      if (picked.length >= maxCount) return picked;
    }
    for (const t of this.templates) {
      if (!t?.id || seen.has(t.id)) continue;
      seen.add(t.id);
      picked.push(t);
      if (picked.length >= maxCount) return picked;
    }
    return picked;
  }

  setActiveFile(relPath) {
    this.activeFilePath = relPath;
    if (relPath && relPath.includes("/")) {
      const parts = relPath.split("/");
      let acc = "";
      for (let i = 0; i < parts.length - 1; i++) {
        acc = acc ? `${acc}/${parts[i]}` : parts[i];
        this.expanded.add(acc);
      }
    }
    this.renderTree();
  }

  _matchesFilter(fileNode) {
    if (!this.searchQuery) return true;
    const hay = `${fileNode.name} ${fileNode.fileName || ""} ${fileNode.path || ""}`.toLowerCase();
    return hay.includes(this.searchQuery);
  }

  _countMatchingFiles(nodes) {
    let n = 0;
    for (const item of nodes || []) {
      if (item.type === "file") { if (this._matchesFilter(item)) n++; }
      else n += this._countMatchingFiles(item.children);
    }
    return n;
  }

  renderTree() {
    this.treeEl.innerHTML = "";
    if (!this.entries.length) {
      const empty = document.createElement("div");
      empty.className = "ft-empty";
      empty.textContent = "暂无项目文件，点击上方 + 新建特效或目录";
      this.treeEl.appendChild(empty);
      return;
    }
    this._renderChildren(this.treeEl, this.entries, 0);
  }

  _renderChildren(container, items, depth) {
    if (!items || !items.length) return;
    const filtering = Boolean(this.searchQuery);

    for (const item of items) {
      if (item.type === "folder") {
        const count = this._countMatchingFiles(item.children);
        const isOpen = filtering ? count > 0 : this.expanded.has(item.path);
        const row = document.createElement("div");
        row.className = `ft-row ft-folder ${isOpen ? "open" : ""}`;
        row.style.paddingLeft = `${depth * 14 + 6}px`;
        row.draggable = true;
        row.dataset.path = item.path;
        row.innerHTML = `
          ${SVG_CHEV}
          ${SVG_FOLDER}
          <span class="ft-label" title="${esc(item.path)}">${esc(item.name)}</span>
          ${count > 0 ? `<span class="ft-count">${count}</span>` : ""}
          <button type="button" class="ft-add-btn" title="在此目录新建" aria-label="在此目录新建">+</button>
        `;
        row.querySelector(".ft-add-btn").addEventListener("click", e => {
          e.stopPropagation();
          const rect = e.currentTarget.getBoundingClientRect();
          this.showContextMenu(rect.left, rect.bottom + 4, item);
        });
        row.addEventListener("click", () => {
          if (this.expanded.has(item.path)) this.expanded.delete(item.path);
          else this.expanded.add(item.path);
          this.renderTree();
        });
        row.addEventListener("contextmenu", e => {
          e.preventDefault();
          this.showContextMenu(e.clientX, e.clientY, item);
        });
        row.addEventListener("dragstart", e => {
          this.draggedPath = item.path;
          e.dataTransfer.setData("text/vfx-path", item.path);
        });
        row.addEventListener("dragend", () => { this.draggedPath = null; });
        this._bindDropTarget(row, item.path);
        container.appendChild(row);

        if (isOpen) {
          const box = document.createElement("div");
          box.className = "ft-children";
          this._renderChildren(box, item.children, depth + 1);
          container.appendChild(box);
        }
      } else if (item.type === "file") {
        if (!this._matchesFilter(item)) continue;
        const active = item.path === this.activeFilePath;
        const dots = (item.elements || []).slice(0, 3).map(eid => {
          const def = ELEMENTS.find(x => x.id === eid);
          return def ? `<span class="el-dot" style="background:${safeHex(def.color)}" title="${esc(def.name)}"></span>` : "";
        }).join("");

        const row = document.createElement("div");
        row.className = `ft-row ft-file ${active ? "active" : ""}`;
        row.style.paddingLeft = `${depth * 14 + 18}px`;
        row.draggable = true;
        row.innerHTML = `
          ${SVG_FILE}
          <span class="ft-label" title="${esc(item.path)}">${esc(item.name)}</span>
          <span class="ft-dots">${dots}</span>
        `;
        row.addEventListener("click", () => this.callbacks.onOpenFile(item.path));
        row.addEventListener("contextmenu", e => {
          e.preventDefault();
          this.showContextMenu(e.clientX, e.clientY, item);
        });
        row.addEventListener("dragstart", e => {
          this.draggedPath = item.path;
          e.dataTransfer.setData("text/vfx-path", item.path);
        });
        row.addEventListener("dragend", () => { this.draggedPath = null; });
        container.appendChild(row);
      }
    }
  }

  _bindDropTarget(el, folderPath) {
    el.addEventListener("dragover", e => {
      if (!this.draggedPath || this.draggedPath === folderPath) return;
      if (folderPath.startsWith(this.draggedPath + "/")) return;
      e.preventDefault();
      el.classList.add("drag-over");
    });
    el.addEventListener("dragleave", () => el.classList.remove("drag-over"));
    el.addEventListener("drop", e => {
      e.preventDefault();
      el.classList.remove("drag-over");
      const srcPath = e.dataTransfer.getData("text/vfx-path") || this.draggedPath;
      this.draggedPath = null;
      if (!srcPath || srcPath === folderPath || folderPath.startsWith(srcPath + "/")) return;
      this.callbacks.onMoveEntry(srcPath, folderPath);
    });
  }

  showNewEffectMenu(x, y, folderPath = "") {
    const m = this.ctxMenuEl;
    m.innerHTML = "";
    const addBtn = (label, fn) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "ctx-item";
      b.textContent = label;
      b.addEventListener("click", e => { e.stopPropagation(); this.hideContextMenu(); fn(); });
      m.appendChild(b);
    };
    const addSep = () => {
      const d = document.createElement("div");
      d.className = "ctx-sep";
      m.appendChild(d);
    };
    const addHeader = text => {
      const d = document.createElement("div");
      d.className = "ctx-hdr";
      d.textContent = text;
      m.appendChild(d);
    };

    addBtn("空白画布特效", () => this.callbacks.onCreateBlank(folderPath, "blank"));
    addBtn("曲线刀光起步", () => this.callbacks.onCreateBlank(folderPath, "curve"));
    const totalCount = this.templateTotal || this.templates.length;
    if (totalCount > 0) {
      addSep();
      addBtn(`浏览全部模板库 (${totalCount})…`, () => this.callbacks.onOpenTemplateBrowser?.(folderPath));
      const quick = this._getQuickFeaturedTemplates(8);
      if (quick.length) {
        addHeader("精选快速新建");
        for (const tpl of quick) {
          addBtn(tpl.name, () => this.callbacks.onCreateFromTemplate(folderPath, tpl));
        }
      }
    }
    this._positionMenu(x, y);
  }

  showContextMenu(x, y, item) {
    const m = this.ctxMenuEl;
    m.innerHTML = "";
    const isFile = item.type === "file";
    const isRoot = item.type === "root";
    const parentFolder = isFile
      ? (item.path.includes("/") ? item.path.split("/").slice(0, -1).join("/") : "")
      : item.path;

    const addBtn = (label, fn, danger = false) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `ctx-item ${danger ? "danger" : ""}`;
      b.textContent = label;
      b.addEventListener("click", e => { e.stopPropagation(); this.hideContextMenu(); fn(); });
      m.appendChild(b);
    };
    const addSep = () => {
      const d = document.createElement("div");
      d.className = "ctx-sep";
      m.appendChild(d);
    };
    const addHeader = text => {
      const d = document.createElement("div");
      d.className = "ctx-hdr";
      d.textContent = text;
      m.appendChild(d);
    };

    addBtn("新建空白特效", () => this.callbacks.onCreateBlank(parentFolder, "blank"));
    addBtn("曲线刀光起步", () => this.callbacks.onCreateBlank(parentFolder, "curve"));
    const totalCount = this.templateTotal || this.templates.length;
    if (totalCount > 0) {
      addSep();
      addBtn(`浏览全部模板库 (${totalCount})…`, () => this.callbacks.onOpenTemplateBrowser?.(parentFolder));
      const quick = this._getQuickFeaturedTemplates(8);
      if (quick.length) {
        addHeader(`精选快速新建 (${quick.length}/${totalCount})`);
        for (const tpl of quick) {
          addBtn(tpl.name, () => this.callbacks.onCreateFromTemplate(parentFolder, tpl));
        }
      }
    }
    addSep();
    addBtn("新建文件夹", () => this.callbacks.onCreateFolder(parentFolder));

    if (!isRoot) {
      addSep();
      addBtn("重命名", () => this.callbacks.onRenameEntry(item));
      if (isFile) {
        addBtn("复制副本", () => this.callbacks.onDuplicateFile(item));
        addBtn("导出 .vfx.json", () => this.callbacks.onExportFileJson?.(item));
      }
      addBtn("删除", () => this.callbacks.onDeleteEntry(item), true);
      addSep();
      addBtn(this.isBrowserMode() ? "复制虚拟路径" : "复制磁盘路径", () => this.callbacks.onCopyPath(item.path));
    }

    this._positionMenu(x, y);
  }

  _positionMenu(x, y) {
    const m = this.ctxMenuEl;
    m.classList.remove("hidden");
    const vw = window.innerWidth, vh = window.innerHeight;
    const rect = m.getBoundingClientRect();
    m.style.left = `${Math.max(8, Math.min(x, vw - rect.width - 8))}px`;
    m.style.top = `${Math.max(8, Math.min(y, vh - rect.height - 8))}px`;
  }

  hideContextMenu() {
    this.ctxMenuEl.classList.add("hidden");
  }

  _getCustomForType(assetType) {
    if (!this.registry) return [];
    if (typeof this.registry.listCustom === "function") {
      return this.registry.listCustom(assetType) || [];
    }
    const all = typeof this.registry.list === "function" ? (this.registry.list(assetType) || []) : [];
    return all.filter(a => a?.custom || a?.aiGenerated);
  }

  _getLibraryTotals() {
    if (typeof this.registry?.getStats === "function") {
      const stats = this.registry.getStats();
      return {
        allTotal: stats?.total || 0,
        curatedTotal: stats?.curated || 0,
        stats
      };
    }
    let allTotal = 0;
    let curatedTotal = 0;
    for (const grp of NODE_GROUPS) {
      const list = typeof this.registry?.list === "function" ? (this.registry.list(grp.assetType) || []) : [];
      allTotal += list.length;
      curatedTotal += list.filter(a => a?.curated !== false && !a?.custom && !a?.aiGenerated).length;
    }
    return { allTotal, curatedTotal, stats: null };
  }

  _itemFromAsset(groupId, asset, meta = null) {
    const id = meta?.id || asset?.id || "";
    const curated = meta ? Boolean(meta.curated) : (asset?.curated !== false && !asset?.custom && !asset?.aiGenerated);
    const rawName = meta?.name || asset?.name || id;
    const rawDesc = meta?.description || asset?.description || "";

    if (groupId === "shapes") {
      const isAi = Boolean(asset?.aiGenerated);
      return {
        kind: "body",
        assetId: id,
        name: rawName,
        tag: isAi ? "AI" : (curated ? "主体" : "变体"),
        aiGenerated: isAi,
        aiKind: isAi ? "body" : null,
        sketchData: asset?.sketchData || null,
        hasBackup: Boolean(asset?.hasBackup),
        desc: rawDesc || "独立爆发主体",
        color: "#86d3b2"
      };
    }
    if (groupId === "textures") {
      const isAi = Boolean(asset?.aiGenerated);
      return {
        kind: "texture",
        assetId: id,
        name: rawName,
        tag: isAi ? "AI" : (curated ? "笔触" : "变体"),
        aiGenerated: isAi,
        aiKind: isAi ? "texture" : null,
        desc: rawDesc || "可连线白模笔触纹理（条带 / 弹道 / 激光）",
        color: "#a8b3cf"
      };
    }
    if (groupId === "traits") {
      const isAi = Boolean(asset?.aiGenerated);
      return {
        kind: "trait",
        assetId: id,
        name: rawName,
        tag: isAi ? "AI" : (curated ? "修饰" : "变体"),
        aiGenerated: isAi,
        aiKind: isAi ? "trait" : null,
        desc: rawDesc || "像素动态修饰",
        color: "#6ca6f8"
      };
    }
    if (groupId === "elements") {
      const isAi = Boolean(asset?.aiGenerated);
      return {
        kind: "element",
        assetId: id,
        name: `${rawName}粒子`,
        tag: isAi ? "AI" : (curated ? "元素" : "变体"),
        aiGenerated: isAi,
        aiKind: isAi ? "element" : null,
        desc: rawDesc || "物理微粒与声学材质（可接色板独立上色）",
        color: "#e09f67"
      };
    }
    if (groupId === "palettes") {
      const pal = asset || (typeof this.registry?.get === "function" ? this.registry.get("palette", id) : null);
      const isCustom = Boolean(pal?.custom);
      const isAi = Boolean(pal?.aiGenerated);
      return {
        kind: "palette",
        assetId: id,
        name: rawName,
        tag: isCustom ? (isAi ? "AI" : "自定义") : (curated ? "色板" : "变体"),
        aiGenerated: isAi,
        desc: rawDesc || (isCustom ? "自定义 7 阶色板" : "7 阶白模自由映射色板"),
        swatch: pal?.colors || pal?.palette || null,
        color: "#c4a7e7",
        customPalette: isCustom ? pal : null
      };
    }
    if (groupId === "mc_shaders") {
      const def = asset || (typeof this.registry?.get === "function" ? this.registry.get("mc_shader", id) : null);
      return {
        kind: "mc_shader",
        assetId: id,
        name: rawName,
        tag: def?.tag || "3D",
        desc: rawDesc || "MC 3D 网格着色器",
        color: "#e5b567"
      };
    }
    const def = asset || (typeof this.registry?.get === "function" ? this.registry.get("mc_postfx", id) : null);
    return {
      kind: "mc_postfx",
      assetId: id,
      name: rawName,
      tag: def?.tag || "后处理",
      desc: rawDesc || "MC 深度后处理阶段",
      color: "#eb6f92"
    };
  }

  _matchesMetaTokens(meta, assetType, tokens) {
    if (!tokens.length) return true;
    const blob = `${meta?.id || ""} ${meta?.type || assetType} ${meta?.name || ""} ${meta?.description || ""} ${meta?.family || ""} ${meta?.baseId || ""} ${(meta?.tags || []).join(" ")}`;
    return matchesTokens(blob, tokens);
  }

  _matchesOverlayAsset(asset, item, meta, fam, assetType, tokens) {
    if (!tokens.length) return true;
    const tags = Array.isArray(meta?.tags)
      ? meta.tags.join(" ")
      : (Array.isArray(asset?.tags) ? asset.tags.join(" ") : "");
    const blob = `${item.name || ""} ${item.tag || ""} ${item.desc || ""} ${item.assetId || ""} ${fam || ""} ${meta?.id || ""} ${meta?.type || assetType} ${meta?.name || ""} ${meta?.description || ""} ${meta?.family || ""} ${meta?.baseId || asset?.baseId || ""} ${tags} ${asset?.custom ? "自定义 custom" : ""} ${asset?.aiGenerated ? "ai" : ""} ${asset?.curated ? "curated" : ""}`;
    return matchesTokens(blob, tokens);
  }

  _countHiddenInQuery(assetType, kind, tokens, activeFamily, curatedOnly) {
    if (!this.hiddenNodes.size) return 0;
    const prefix = `${kind}:`;
    let count = 0;
    for (const key of this.hiddenNodes) {
      if (!key.startsWith(prefix)) continue;
      const id = key.slice(prefix.length);
      const meta = typeof this.registry?.getMeta === "function"
        ? this.registry.getMeta(assetType, id)
        : (typeof this.registry?.get === "function" ? this.registry.get(assetType, id) : null);
      if (!meta) continue;
      const isCurated = Boolean(meta.curated);
      if (curatedOnly && !isCurated) continue;
      if (activeFamily && (meta.family || meta.baseId || "other") !== activeFamily) continue;
      if (!this._matchesMetaTokens(meta, assetType, tokens)) continue;
      count++;
    }
    return count;
  }

  _getShapesNonRegPrefix(tokens, activeFamily) {
    if (activeFamily) return [];
    const out = [];
    if (!this.libCuratedOnly) {
      for (const sh of this.customShapes) {
        const it = {
          kind: "custom_shape",
          assetId: sh.id,
          name: sh.name,
          tag: "自定义",
          desc: `${sh.curves?.length || 0} 条自定义曲线 · ${sh.frameCount || 24} 帧`,
          color: "#34d399",
          customShape: sh
        };
        if (this.hiddenNodes.has(`${it.kind}:${it.assetId}`)) continue;
        if (tokens.length && !matchesTokens(`${it.name} ${it.tag} ${it.desc} ${it.assetId}`, tokens)) continue;
        out.push(it);
      }
      const customTextures = this._getCustomForType("texture").filter(t => t?.aiGenerated);
      for (const t of customTextures) {
        const it = {
          kind: "ribbon",
          assetId: t.id,
          brushId: t.id,
          name: t.name,
          tag: "AI",
          aiGenerated: true,
          aiKind: "texture",
          desc: t.description || "AI 生成条带斩击笔触",
          color: "#86d3b2"
        };
        if (this.hiddenNodes.has(`${it.kind}:${it.assetId}`)) continue;
        if (tokens.length && !matchesTokens(`${it.name} ${it.tag} ${it.desc} ${it.assetId}`, tokens)) continue;
        out.push(it);
      }
    }
    for (const it of STATIC_SHAPES) {
      if (this.hiddenNodes.has(`${it.kind}:${it.assetId}`)) continue;
      if (tokens.length && !matchesTokens(`${it.name} ${it.tag} ${it.desc} ${it.assetId} ${it.kind}`, tokens)) continue;
      out.push(it);
    }
    return out;
  }

  _subtractHiddenFromFamilies(families, assetType, kind, tokens) {
    if (!families) return null;
    if (!this.hiddenNodes.size) return families;
    const adjusted = Object.create(null);
    for (const [famKey, cnt] of Object.entries(families)) adjusted[famKey] = cnt;
    const prefix = `${kind}:`;
    for (const key of this.hiddenNodes) {
      if (!key.startsWith(prefix)) continue;
      const id = key.slice(prefix.length);
      const meta = typeof this.registry?.getMeta === "function"
        ? this.registry.getMeta(assetType, id)
        : (typeof this.registry?.get === "function" ? this.registry.get(assetType, id) : null);
      if (!meta) continue;
      if (!this._matchesMetaTokens(meta, assetType, tokens)) continue;
      const fam = meta.family || meta.baseId || "other";
      if (adjusted[fam] !== undefined) {
        adjusted[fam] -= 1;
        if (adjusted[fam] <= 0) delete adjusted[fam];
      }
    }
    return adjusted;
  }

  _queryGroup(grp, q, { needItems = false, stats = null } = {}) {
    const hasQueryApi = typeof this.registry?.query === "function";
    const trimmedQ = typeof q === "string" ? q.trim().toLowerCase() : "";
    let activeFamily = this.libCuratedOnly ? "" : (this.groupFamilies[grp.id] || "");
    const limit = this.groupLimits[grp.id] || LIB_PAGE_SIZE;
    const grpHit = Boolean(trimmedQ) && grp.label.toLowerCase().includes(trimmedQ);
    const effectiveQ = grpHit ? "" : trimmedQ;
    const tokens = effectiveQ ? effectiveQ.split(/\s+/).filter(Boolean) : [];
    const regQ = (grp.id === "elements" && effectiveQ.includes("粒子"))
      ? effectiveQ.replace(/粒子/g, " ").trim().replace(/\s+/g, " ")
      : effectiveQ;
    const regTokens = regQ ? regQ.split(/\s+/).filter(Boolean) : [];
    const kind = grp.assetType;

    if (!needItems && !trimmedQ && !activeFamily && this.hiddenNodes.size === 0 && stats?.byType?.[grp.assetType]) {
      const tStats = stats.byType[grp.assetType];
      const customCount = this._getCustomForType(grp.assetType).length;
      if (!this.libCuratedOnly || customCount === 0) {
        const regCount = this.libCuratedOnly ? tStats.curated : tStats.total;
        const extraShapes = grp.id === "shapes"
          ? ((this.libCuratedOnly ? 0 : (this.customShapes.length + this._getCustomForType("texture").filter(t => t?.aiGenerated).length)) + STATIC_SHAPES.length)
          : 0;
        return {
          total: regCount + extraShapes,
          items: [],
          families: null,
          activeFamily: "",
          limit
        };
      }
    }

    const allCustom = this._getCustomForType(grp.assetType);
    const overlayIdSet = new Set(allCustom.map(a => a?.id).filter(Boolean));
    const matchedOverlays = [];
    for (const a of allCustom) {
      if (!a?.id) continue;
      if (this.libCuratedOnly && a.curated !== true) continue;
      if (this.hiddenNodes.has(`${kind}:${a.id}`)) continue;
      const meta = typeof this.registry?.getMeta === "function"
        ? this.registry.getMeta(grp.assetType, a.id)
        : a;
      const fam = meta?.family || a.family || meta?.baseId || a.baseId || "custom";
      const it = this._itemFromAsset(grp.id, a, null);
      if (!this._matchesOverlayAsset(a, it, meta, fam, grp.assetType, regTokens)) continue;
      const inRegRes = Boolean(meta)
        && (!this.libCuratedOnly || Boolean(meta.curated))
        && this._matchesMetaTokens(meta, grp.assetType, regTokens);
      matchedOverlays.push({ item: it, fam, inRegRes });
    }

    if (hasQueryApi) {
      const finalizeFamilies = rawFamilies => {
        const adj = this._subtractHiddenFromFamilies(rawFamilies || null, grp.assetType, kind, regTokens);
        let out = adj;
        let cloned = adj !== rawFamilies;
        for (const ov of matchedOverlays) {
          if (!ov.inRegRes) {
            if (!out) {
              out = Object.create(null);
              cloned = true;
            } else if (!cloned) {
              const copy = Object.create(null);
              for (const [k, v] of Object.entries(out)) copy[k] = v;
              out = copy;
              cloned = true;
            }
            out[ov.fam] = (out[ov.fam] || 0) + 1;
          }
        }
        return out;
      };

      let families = null;
      if (activeFamily) {
        const famRes = this.registry.query(grp.assetType, { q: regQ, offset: 0, limit: 1 });
        families = finalizeFamilies(famRes?.facets?.families || null);
        if (!families || !families[activeFamily]) {
          delete this.groupFamilies[grp.id];
          activeFamily = "";
        }
      }

      const nonRegPrefix = grp.id === "shapes" ? this._getShapesNonRegPrefix(tokens, activeFamily) : [];
      const overlayItems = [];
      let visibleOverlayInRes = 0;
      for (const ov of matchedOverlays) {
        if (activeFamily && ov.fam !== activeFamily) continue;
        overlayItems.push(ov.item);
        if (ov.inRegRes) visibleOverlayInRes++;
      }

      const hiddenInQuery = this._countHiddenInQuery(grp.assetType, kind, regTokens, activeFamily, this.libCuratedOnly);
      const prefixCount = nonRegPrefix.length + overlayItems.length;
      const neededFromQuery = needItems ? Math.max(1, limit - prefixCount) : 1;
      const queryLimit = needItems ? (neededFromQuery + hiddenInQuery + overlayIdSet.size) : 1;
      const res = this.registry.query(grp.assetType, {
        q: regQ,
        family: activeFamily || undefined,
        curated: this.libCuratedOnly ? true : undefined,
        offset: 0,
        limit: queryLimit
      });
      const nonOverlayVisibleInRes = Math.max(0, (res?.total || 0) - hiddenInQuery - visibleOverlayInRes);
      const total = nonRegPrefix.length + overlayItems.length + nonOverlayVisibleInRes;

      if (needItems && !this.libCuratedOnly && families === null) {
        families = finalizeFamilies(res?.facets?.families || null);
      }

      const items = [];
      if (needItems) {
        for (const it of nonRegPrefix) {
          if (items.length >= limit) break;
          items.push(it);
        }
        for (const it of overlayItems) {
          if (items.length >= limit) break;
          items.push(it);
        }
        for (const meta of res?.items || []) {
          if (items.length >= limit) break;
          if (!meta?.id || overlayIdSet.has(meta.id)) continue;
          if (this.hiddenNodes.has(`${kind}:${meta.id}`)) continue;
          items.push(this._itemFromAsset(grp.id, null, meta));
        }
      }
      return { total, items, families, activeFamily, limit };
    }

    const rawList = typeof this.registry?.list === "function" ? (this.registry.list(grp.assetType) || []) : [];
    const families = Object.create(null);
    for (const ov of matchedOverlays) {
      families[ov.fam] = (families[ov.fam] || 0) + 1;
    }
    const allRegMatches = [];
    for (const a of rawList) {
      if (!a?.id || overlayIdSet.has(a.id)) continue;
      if (this.hiddenNodes.has(`${kind}:${a.id}`)) continue;
      const isCurated = a.curated !== false && !a.custom && !a.aiGenerated;
      if (this.libCuratedOnly && !isCurated) continue;
      const fam = a.family || a.baseId || a.id;
      const it = this._itemFromAsset(grp.id, a, null);
      if (!this._matchesOverlayAsset(a, it, a, fam, grp.assetType, regTokens)) continue;
      families[fam] = (families[fam] || 0) + 1;
      allRegMatches.push({ item: it, fam });
    }
    if (activeFamily && !families[activeFamily]) {
      delete this.groupFamilies[grp.id];
      activeFamily = "";
    }
    const nonRegPrefix = grp.id === "shapes" ? this._getShapesNonRegPrefix(tokens, activeFamily) : [];
    const overlayItems = activeFamily
      ? matchedOverlays.filter(ov => ov.fam === activeFamily).map(ov => ov.item)
      : matchedOverlays.map(ov => ov.item);
    const matchedReg = activeFamily
      ? allRegMatches.filter(r => r.fam === activeFamily).map(r => r.item)
      : allRegMatches.map(r => r.item);
    const allMatched = [...nonRegPrefix, ...overlayItems, ...matchedReg];
    return {
      total: allMatched.length,
      items: needItems ? allMatched.slice(0, limit) : [],
      families: !this.libCuratedOnly ? families : null,
      activeFamily,
      limit
    };
  }

  _getGroupItems(groupId) {
    const grp = NODE_GROUPS.find(g => g.id === groupId);
    if (!grp) return [];
    return this._queryGroup(grp, this.libQuery, { needItems: true }).items;
  }

  _familyLabel(assetType, famId) {
    if (famId === "custom") return "自定义";
    const meta = typeof this.registry?.getMeta === "function"
      ? this.registry.getMeta(assetType, famId)
      : (typeof this.registry?.get === "function" ? this.registry.get(assetType, famId) : null);
    return meta?.name || famId;
  }

  renderLibrary() {
    if (!this.libListEl) return;
    this.libListEl.innerHTML = "";
    const q = typeof this.libQuery === "string" ? this.libQuery.trim().toLowerCase() : "";
    const { allTotal, curatedTotal, stats } = this._getLibraryTotals();

    const scopeBar = document.createElement("div");
    scopeBar.className = "nd-scope-bar";
    scopeBar.innerHTML = `
      <div class="nd-scope-seg" role="group" aria-label="节点库范围切换">
        <button type="button" class="nd-scope-btn ${!this.libCuratedOnly ? "active" : ""}" data-lib-scope="all" aria-pressed="${!this.libCuratedOnly}">全部 (${fmtNum(allTotal)})</button>
        <button type="button" class="nd-scope-btn ${this.libCuratedOnly ? "active" : ""}" data-lib-scope="curated" aria-pressed="${this.libCuratedOnly}">精选 (${fmtNum(curatedTotal)})</button>
      </div>
      <span class="nd-lib-badge" data-lib-summary>${fmtNum(this.libCuratedOnly ? curatedTotal : allTotal)} 节点</span>
    `;
    scopeBar.querySelectorAll("[data-lib-scope]").forEach(btn => {
      btn.addEventListener("click", () => {
        const nextCurated = btn.dataset.libScope === "curated";
        if (this.libCuratedOnly === nextCurated) return;
        this.libCuratedOnly = nextCurated;
        if (nextCurated) this.groupFamilies = Object.create(null);
        this.groupLimits = Object.create(null);
        this.renderLibrary();
      });
    });
    this.libListEl.appendChild(scopeBar);

    let totalMatched = 0;

    for (const grp of NODE_GROUPS) {
      const wantOpen = q ? true : this.expandedGroups.has(grp.id);
      const groupRes = this._queryGroup(grp, q, { needItems: wantOpen, stats });
      totalMatched += groupRes.total;

      if (q && groupRes.total === 0) continue;

      const isOpen = wantOpen;
      const sec = document.createElement("div");
      sec.className = `nd-group ${isOpen ? "open" : ""}`;
      sec.dataset.groupId = grp.id;

      const head = document.createElement("div");
      head.className = "nd-head";
      head.innerHTML = `
        <span class="nd-ico" style="color:${grp.color}">${grp.icon}</span>
        <div class="nd-head-text">
          <div class="nd-head-title">${grp.label}</div>
          <div class="nd-head-sub">${grp.desc}</div>
        </div>
        <span class="nd-count">${fmtNum(groupRes.total)}</span>
        ${SVG_CHEV}
      `;
      head.addEventListener("click", () => {
        if (this.expandedGroups.has(grp.id)) this.expandedGroups.delete(grp.id);
        else this.expandedGroups.add(grp.id);
        this.renderLibrary();
      });
      sec.appendChild(head);

      if (isOpen) {
        const list = document.createElement("div");
        list.className = "nd-items";

        if (grp.id === "shapes" && !q) {
          const act = document.createElement("button");
          act.type = "button";
          act.className = "nd-create-btn";
          act.textContent = "+ 自定义形态（打开多曲线画板）";
          act.addEventListener("click", () => this.callbacks.onOpenSketchModal?.());
          list.appendChild(act);
        } else if (grp.id === "palettes" && !q) {
          const act = document.createElement("button");
          act.type = "button";
          act.className = "nd-create-btn";
          act.textContent = "+ 新建 7 阶色板";
          act.addEventListener("click", () => this.callbacks.onOpenPaletteModal?.());
          list.appendChild(act);
        }

        if (!this.libCuratedOnly && groupRes.families) {
          const famEntries = Object.entries(groupRes.families)
            .filter(([, cnt]) => cnt > 0)
            .sort((a, b) => b[1] - a[1]);
          if (famEntries.length > 1) {
            const strip = document.createElement("div");
            strip.className = "nd-family-strip";
            strip.dataset.familyGroup = grp.id;

            const allBtn = document.createElement("button");
            allBtn.type = "button";
            allBtn.className = `nd-fam-chip ${!groupRes.activeFamily ? "active" : ""}`;
            allBtn.dataset.family = "";
            allBtn.textContent = "全部族";
            allBtn.addEventListener("click", e => {
              e.stopPropagation();
              if (!this.groupFamilies[grp.id]) return;
              delete this.groupFamilies[grp.id];
              this.groupLimits[grp.id] = LIB_PAGE_SIZE;
              this.renderLibrary();
            });
            strip.appendChild(allBtn);

            for (const [famId, cnt] of famEntries.slice(0, 24)) {
              const famName = this._familyLabel(grp.assetType, famId);
              const chip = document.createElement("button");
              chip.type = "button";
              chip.className = `nd-fam-chip ${groupRes.activeFamily === famId ? "active" : ""}`;
              chip.dataset.family = famId;
              chip.title = `${famName} (${famId})`;
              chip.textContent = `${famName} (${cnt})`;
              chip.addEventListener("click", e => {
                e.stopPropagation();
                if (this.groupFamilies[grp.id] === famId) {
                  delete this.groupFamilies[grp.id];
                } else {
                  this.groupFamilies[grp.id] = famId;
                }
                this.groupLimits[grp.id] = LIB_PAGE_SIZE;
                this.renderLibrary();
              });
              strip.appendChild(chip);
            }
            list.appendChild(strip);
          }
        }

        for (const it of groupRes.items) {
          const row = document.createElement("div");
          row.className = "nd-row compat";
          row.draggable = true;
          row.title = it.desc;
          row.dataset.kind = it.kind;
          row.dataset.assetId = it.assetId;
          const swHtml = it.swatch
            ? `<div class="nd-swatch">${it.swatch.slice(1).map(c => `<i style="background:${safeHex(c)}"></i>`).join("")}</div>`
            : "";
          const editBtnHtml = (it.customShape || it.customPalette || it.aiKind)
            ? `<button type="button" class="nd-edit" title="${it.aiKind ? "AI 编辑此特效" : "编辑"}" aria-label="${it.aiKind ? "AI 编辑此特效" : "编辑"}"><svg viewBox="0 0 14 14" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M9.6 2.4l2 2-6.8 6.8H2.8v-2z"/></svg></button>`
            : "";
          row.innerHTML = `
            <span class="nd-dot" style="background:${safeHex(it.color || grp.color)}"></span>
            <div class="nd-row-main">
              <div class="nd-row-top">
                <span class="nd-row-name">${esc(it.name)}</span>
                ${it.tag ? `<span class="nd-tag ${it.aiGenerated ? "ai" : ""}">${esc(it.tag)}</span>` : ""}
              </div>
              ${swHtml || `<div class="nd-row-desc">${esc(it.desc)}</div>`}
            </div>
            <div class="nd-row-acts">
              ${editBtnHtml}
              <button type="button" class="nd-add" title="添加到画布" aria-label="添加到画布">+</button>
              <button type="button" class="nd-del" title="删除" aria-label="删除">×</button>
            </div>
          `;
          row.addEventListener("dragstart", e => {
            e.dataTransfer.setData("application/vfx-asset", JSON.stringify({ kind: it.kind, assetId: it.assetId }));
          });
          row.addEventListener("dblclick", () => this.callbacks.onSpawnAsset(it.kind, it.assetId));
          row.querySelector(".nd-add").addEventListener("click", e => {
            e.stopPropagation();
            this.callbacks.onSpawnAsset(it.kind, it.assetId);
          });
          row.querySelector(".nd-edit")?.addEventListener("click", e => {
            e.stopPropagation();
            if (it.customShape) this.callbacks.onOpenSketchModal?.({ workMode: "brush", shape: it.customShape });
            else if (it.customPalette) this.callbacks.onOpenPaletteModal?.(it.customPalette);
            else if (it.aiKind === "body" && it.sketchData) {
              this.callbacks.onOpenSketchModal?.({
                workMode: "ai",
                linkedAsset: { kind: "body", id: it.assetId, name: it.name, hasBackup: Boolean(it.hasBackup) },
                sketchData: it.sketchData
              });
            } else if (it.aiKind) {
              const rect = e.currentTarget.getBoundingClientRect();
              this.callbacks.onAiEditAsset?.(rect.right + 8, rect.top, { kind: it.aiKind, id: it.assetId, name: it.name });
            }
          });
          row.querySelector(".nd-del").addEventListener("click", e => {
            e.stopPropagation();
            if (it.customShape) this.callbacks.onDeleteCustomShape?.(it.customShape);
            else if (it.customPalette) this.callbacks.onDeleteCustomPalette?.(it.customPalette);
            else if (it.aiKind) this.callbacks.onDeleteGeneratedAsset?.(it.aiKind, it.assetId, it.name);
            else this.callbacks.onDeleteCatalogNode?.(it.kind, it.assetId, it.name);
          });
          list.appendChild(row);
        }

        if (groupRes.total > groupRes.items.length) {
          const moreBtn = document.createElement("button");
          moreBtn.type = "button";
          moreBtn.className = "nd-load-more";
          moreBtn.dataset.loadMore = grp.id;
          moreBtn.textContent = `加载更多 (已显示 ${groupRes.items.length} / ${fmtNum(groupRes.total)})`;
          moreBtn.addEventListener("click", e => {
            e.stopPropagation();
            this.groupLimits[grp.id] = groupRes.limit + LIB_PAGE_SIZE;
            this.renderLibrary();
          });
          list.appendChild(moreBtn);
        }

        sec.appendChild(list);
      }
      this.libListEl.appendChild(sec);
    }

    const summaryEl = scopeBar.querySelector("[data-lib-summary]");
    if (summaryEl) {
      summaryEl.textContent = q
        ? `匹配 ${fmtNum(totalMatched)}`
        : `${fmtNum(this.libCuratedOnly ? curatedTotal : allTotal)} 节点`;
    }

    if (q && totalMatched === 0) {
      const empty = document.createElement("div");
      empty.className = "nd-empty";
      empty.textContent = "未找到匹配节点，可切换至「全部」或清空搜索词";
      this.libListEl.appendChild(empty);
    }

    if (this.hiddenNodes.size > 0) {
      const rest = document.createElement("button");
      rest.type = "button";
      rest.className = "nd-restore-btn";
      rest.textContent = `恢复已删除节点 (${this.hiddenNodes.size})`;
      rest.addEventListener("click", () => this.callbacks.onRestoreCatalogNodes?.());
      this.libListEl.appendChild(rest);
    }
  }
}
