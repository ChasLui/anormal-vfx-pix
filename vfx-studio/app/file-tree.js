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

const NODE_GROUPS = [
  {
    id: "shapes",
    label: "形态对象",
    color: "#86d3b2",
    desc: "自定义多曲线形态、条带、主体、弹道、激光与循环",
    icon: `<svg viewBox="0 0 16 16"><path d="M2.5 5.5L8 2.5l5.5 3L8 8.5zM2.5 8.5L8 11.5l5.5-3M2.5 11.2L8 14l5.5-2.8" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`
  },
  {
    id: "textures",
    label: "笔触纹理",
    color: "#a8b3cf",
    desc: "白模笔触纹理节点（可连至条带、弹道或激光）",
    icon: `<svg viewBox="0 0 16 16"><path d="M2.5 11.5c2.2-5 5.4-7.5 11-8.5-1.4 4.8-4.5 7.8-11 8.5z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>`
  },
  {
    id: "traits",
    label: "动态修饰",
    color: "#6ca6f8",
    desc: "残影 / 电弧 / 侵蚀 / 故障 / 冲击帧 / 冲击波",
    icon: `<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.2" fill="none" stroke="currentColor" stroke-width="1.3" stroke-dasharray="2.4 2"/><circle cx="8" cy="8" r="2" fill="currentColor"/></svg>`
  },
  {
    id: "elements",
    label: "元素粒子",
    color: "#e09f67",
    desc: "纯物理微粒与声学材质（可接色板输入）",
    icon: `<svg viewBox="0 0 16 16"><path d="M8 2.2c2.2 2.4 4 4.7 4 7.1a4 4 0 1 1-8 0c0-2.4 1.8-4.7 4-7.1z" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>`
  },
  {
    id: "palettes",
    label: "色板",
    color: "#c4a7e7",
    desc: "7 阶白模自由映射色板（可连元素或主体）",
    icon: `<svg viewBox="0 0 16 16"><rect x="2.2" y="4.5" width="11.6" height="7" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M6 4.5v7M10 4.5v7" stroke="currentColor" stroke-width="1.2"/></svg>`
  },
  {
    id: "mc_shaders",
    label: "MC 3D 着色器",
    color: "#e5b567",
    desc: "网易 MC 3D 网格着色器（连至任意形态节点升级 3D）",
    icon: `<svg viewBox="0 0 16 16"><polygon points="8,1.8 14,5.2 14,10.8 8,14.2 2,10.8 2,5.2" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 1.8v6.2M8 8l6-2.8M8 8L2 5.2" stroke="currentColor" stroke-width="1.1"/></svg>`
  },
  {
    id: "mc_postfx",
    label: "MC 后处理",
    color: "#eb6f92",
    desc: "5-Pass 深度泛光/地形打光/轮廓/压暗/空间扭曲/冲击帧",
    icon: `<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="3" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2l-1.4 1.4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>`
  }
];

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
      this.libQuery = this.libSearchEl.value.trim().toLowerCase();
      this.renderLibrary();
    });
  }

  _bindTreeRootEvents() {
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

  // =========================================================================
  // 3-GROUP ORTHOGONAL NODE CATALOG (形态对象 / 效果加工 / 色板)
  // =========================================================================
  _getGroupItems(groupId) {
    let raw = [];
    if (groupId === "shapes") {
      const aiTextures = this.registry.list("texture").filter(t => t.aiGenerated).map(t => ({
        kind: "ribbon", assetId: t.id, brushId: t.id, name: t.name, tag: "AI", aiGenerated: true, aiKind: "texture",
        desc: t.description || "AI 生成条带斩击笔触", color: "#86d3b2"
      }));
      raw = [
        ...this.customShapes.map(sh => ({
          kind: "custom_shape", assetId: sh.id, name: sh.name, tag: "自定义",
          desc: `${sh.curves?.length || 0} 条自定义曲线 · ${sh.frameCount || 24} 帧`,
          color: "#34d399", customShape: sh
        })),
        ...aiTextures,
        { kind: "ribbon", assetId: "ribbon", name: "条带斩击", tag: "条带", desc: "沿内置运动曲线扫出动态刀光（内置预设笔触）", color: "#86d3b2" },
        ...this.registry.list("body").map(a => ({
          kind: "body", assetId: a.id, name: a.name, tag: a.aiGenerated ? "AI" : "主体",
          aiGenerated: Boolean(a.aiGenerated), aiKind: a.aiGenerated ? "body" : null,
          sketchData: a.sketchData || null, hasBackup: Boolean(a.hasBackup),
          desc: a.description || "独立爆发主体", color: "#86d3b2"
        })),
        { kind: "projectile", assetId: "orb", name: "能量法球", tag: "弹道", desc: "抛物线/自定义曲线飞行法球与拖尾", color: "#f59e0b" },
        { kind: "projectile", assetId: "arrow", name: "穿刺箭矢", tag: "弹道", desc: "高速直线/曲线箭矢与尾羽拖尾", color: "#f59e0b" },
        { kind: "projectile", assetId: "bolt", name: "波动能量弹", tag: "弹道", desc: "正弦波动追踪弹道", color: "#f59e0b" },
        { kind: "projectile", assetId: "shard", name: "晶刺飞镖", tag: "弹道", desc: "多面体晶刺投射物", color: "#f59e0b" },
        { kind: "beam", assetId: "beam", name: "激光射线", tag: "激光", desc: "蓄力瞄准 → 爆发光柱 → 消散", color: "#f59e0b" },
        { kind: "emitter", assetId: "shield", name: "球形护盾", tag: "循环", desc: "无缝循环呼吸护盾与扫光", color: "#58d6ff" },
        { kind: "emitter", assetId: "orbit", name: "环绕光环", tag: "循环", desc: "前后景分层环绕轨道灵球", color: "#58d6ff" },
        { kind: "emitter", assetId: "rise", name: "升腾灼烧", tag: "循环", desc: "无缝上升火焰/毒雾微粒", color: "#58d6ff" },
        { kind: "emitter", assetId: "frost", name: "寒霜冰晶", tag: "循环", desc: "环绕浮游棱晶与闪烁高光", color: "#58d6ff" },
        { kind: "emitter", assetId: "heal", name: "治疗星尘", tag: "循环", desc: "底座光圈与上升十字星", color: "#58d6ff" }
      ];
    } else if (groupId === "textures") {
      raw = this.registry.list("texture").map(a => ({
        kind: "texture", assetId: a.id, name: a.name, tag: a.aiGenerated ? "AI" : "笔触",
        aiGenerated: Boolean(a.aiGenerated), aiKind: a.aiGenerated ? "texture" : null,
        desc: a.description || "可连线白模笔触纹理（条带 / 弹道 / 激光）", color: "#a8b3cf"
      }));
    } else if (groupId === "traits") {
      raw = this.registry.list("trait").map(a => ({
        kind: "trait", assetId: a.id, name: a.name, tag: a.aiGenerated ? "AI" : "修饰",
        aiGenerated: Boolean(a.aiGenerated), aiKind: a.aiGenerated ? "trait" : null,
        desc: a.description || "像素动态修饰", color: "#6ca6f8"
      }));
    } else if (groupId === "elements") {
      raw = this.registry.list("element").map(a => ({
        kind: "element", assetId: a.id, name: `${a.name}粒子`, tag: a.aiGenerated ? "AI" : "元素",
        aiGenerated: Boolean(a.aiGenerated), aiKind: a.aiGenerated ? "element" : null,
        desc: a.description || "物理微粒与声学材质（可接色板独立上色）", color: "#e09f67"
      }));
    } else if (groupId === "palettes") {
      const allPals = this.registry.list("palette");
      const customPals = allPals.filter(p => p.custom);
      const builtinPals = allPals.filter(p => !p.custom);
      raw = [
        ...customPals.map(a => ({
          kind: "palette", assetId: a.id, name: a.name, tag: a.aiGenerated ? "AI" : "自定义",
          aiGenerated: Boolean(a.aiGenerated),
          desc: a.description || "自定义 7 阶色板", swatch: a.colors || null, color: "#c4a7e7", customPalette: a
        })),
        ...builtinPals.map(a => ({
          kind: "palette", assetId: a.id, name: a.name, tag: "色板",
          desc: a.description || "7 阶白模自由映射色板", swatch: a.colors || null, color: "#c4a7e7"
        }))
      ];
    } else if (groupId === "mc_shaders") {
      raw = this.registry.list("mc_shader").map(a => ({
        kind: "mc_shader", assetId: a.id, name: a.name, tag: a.tag || "3D",
        desc: a.description || "MC 3D 网格着色器", color: "#e5b567"
      }));
    } else if (groupId === "mc_postfx") {
      raw = this.registry.list("mc_postfx").map(a => ({
        kind: "mc_postfx", assetId: a.id, name: a.name, tag: a.tag || "后处理",
        desc: a.description || "MC 深度后处理阶段", color: "#eb6f92"
      }));
    }
    return raw.filter(it => !this.hiddenNodes.has(`${it.kind}:${it.assetId}`));
  }

  renderLibrary() {
    this.libListEl.innerHTML = "";
    const q = this.libQuery;

    for (const grp of NODE_GROUPS) {
      let items = this._getGroupItems(grp.id);
      if (q) {
        const grpHit = grp.label.toLowerCase().includes(q) || grp.desc.toLowerCase().includes(q);
        if (!grpHit) {
          items = items.filter(it => `${it.name} ${it.tag || ""} ${it.desc} ${it.assetId}`.toLowerCase().includes(q));
        }
        if (!items.length) continue;
      }

      const isOpen = q ? true : this.expandedGroups.has(grp.id);
      const sec = document.createElement("div");
      sec.className = `nd-group ${isOpen ? "open" : ""}`;

      const head = document.createElement("div");
      head.className = "nd-head";
      head.innerHTML = `
        <span class="nd-ico" style="color:${grp.color}">${grp.icon}</span>
        <div class="nd-head-text">
          <div class="nd-head-title">${grp.label}</div>
          <div class="nd-head-sub">${grp.desc}</div>
        </div>
        <span class="nd-count">${items.length}</span>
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

        for (const it of items) {
          const row = document.createElement("div");
          row.className = "nd-row compat";
          row.draggable = true;
          row.title = it.desc;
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
        sec.appendChild(list);
      }
      this.libListEl.appendChild(sec);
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
