/**
 * Browser VFX Studio <-> W3C WebMCP Live Bridge.
 * - Shares Studio's live BakePool (multi-worker pool + content-addressed LRU cache),
 *   ProjectFS, GraphStore (with Cmd+Z undo), TabManager, StagePanel, and custom palettes.
 * - Uses dedicated `__webmcp__:<seq>` nodeIds so WebMCP jobs never supersede canvas previews.
 * - Strictly browser-safe: zero node:*, zero Buffer, zero Math.random().
 */
import { createVfxWebMcp, formatToolResult } from "../sdk/webmcp/index.js";
import { createRegistry } from "../sdk/assets/registry.js";
import { renderClip } from "../sdk/core/pipeline.js";
import { validateVfxFile } from "../sdk/core/vfx-file.js";
import { derivePaletteColors } from "../sdk/core/palette-derive.js";
import { normalizeVirtualPath } from "./browser-fs.js";

const FORBIDDEN_PATCH_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const NULL_DELETABLE_DATA_KEYS = new Set(["derive", "paletteTransform", "transform", "motion"]);

let _webmcpBakeSeq = 0;

// @section is_plain_object | 判断输入值是否为非数组普通对象字面量
function isPlainObject(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

// @section apply_whitebox_project | 按白模审视开关剥离编译工程色板与元素注入
function applyWhiteboxToProject(project, whitebox) {
  if (!whitebox || !project || !Array.isArray(project.layers)) return project;
  return {
    ...project,
    layers: project.layers.map(l => {
      const next = {
        ...l,
        paletteId: "mono",
        elementId: null,
        elementPaletteId: null,
        traits: (l.traits || []).map(tr => {
          const t = { ...tr, elementId: null, paletteId: null };
          delete t.paletteDerive;
          return t;
        })
      };
      delete next.paletteTransform;
      delete next.elementPaletteDerive;
      return next;
    })
  };
}

// @section merge_effective_palettes | 合并全局自定义色板与工程内嵌色板用于校验
function mergeEffectivePalettes(basePalettes = [], fileObj = null, extraAssets = []) {
  const baseList = Array.isArray(basePalettes) ? basePalettes : [];
  const embedded = Array.isArray(fileObj?.customPalettes)
    ? fileObj.customPalettes.filter(p => p && typeof p.id === "string" && p.id.trim())
    : [];
  if (!embedded.length) return baseList;
  const byId = new Map();
  for (const p of baseList) {
    if (p?.id) byId.set(p.id, p);
  }
  const baseReg = createRegistry([...byId.values()], Array.isArray(extraAssets) ? extraAssets : []);
  for (const p of embedded) {
    if (Array.isArray(p.colors) && p.colors.length === 7) {
      byId.set(p.id, p);
    } else if (isPlainObject(p.derive)) {
      const refId = p.basePaletteId || p.baseId || "mono";
      const basePal = byId.get(refId) || baseReg.get("palette", refId) || baseReg.get("palette", "mono");
      const baseColors = basePal?.colors || basePal?.palette || [
        "#0d0f14", "#2a2f3a", "#4a5262", "#737d90", "#a3acbd", "#d4d9e3", "#ffffff"
      ];
      const { derive: _bakedDerive, ...rest } = p;
      byId.set(p.id, { ...rest, colors: derivePaletteColors(baseColors, p.derive) });
    }
  }
  return [...byId.values()];
}

// @section flatten_tree_files | 递归展平项目文件树为有序文件摘要列表
function flattenTreeFiles(entries, out = []) {
  for (const item of entries || []) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "folder" || item.kind === "dir") {
      flattenTreeFiles(item.children, out);
    } else if ((item.type === "file" || item.kind === "file") && typeof item.path === "string") {
      out.push({
        path: item.path,
        name: item.name || item.fileName || item.path,
        fileName: item.fileName || item.path.split("/").pop(),
        pipeline: item.meta?.pipeline || "pixel",
        nodeCount: Number.isInteger(item.meta?.nodes) ? item.meta.nodes : null,
        updatedAt: item.updatedAt || null
      });
    }
  }
  return out;
}

// @section match_template_entry | 按模板标识历史 dataId 或文件名不区分大小写匹配内置模板
function matchTemplateEntry(templates, queryRaw) {
  const raw = String(queryRaw || "").trim();
  if (!raw || !Array.isArray(templates) || !templates.length) return null;
  const stem = raw.replace(/\.vfx\.json$/i, "");
  const lower = raw.toLowerCase();
  const lowerStem = stem.toLowerCase();
  return templates.find(t => {
    if (!t || typeof t !== "object") return false;
    const tFile = String(t.fileName || t.file || "");
    const tStem = tFile.replace(/\.vfx\.json$/i, "");
    const tDataId = String(t.dataId || t.data?.id || "");
    return t.id === raw
      || t.id === stem
      || tFile === raw
      || tStem === stem
      || tDataId === raw
      || tDataId.toLowerCase() === lower
      || String(t.id || "").toLowerCase() === lowerStem
      || tFile.toLowerCase() === lower
      || tStem.toLowerCase() === lowerStem;
  }) || null;
}

// @section safe_merge_node_data | 过滤原型污染键并递归合并节点数据补丁
function safeMergeNodeData(target, patch, depth = 0) {
  if (!isPlainObject(patch) || depth > 6) return target;
  for (const key of Object.keys(patch)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype" || FORBIDDEN_PATCH_KEYS.has(key)) {
      throw new Error(`Forbidden property key in node patch: ${key}`);
    }
    const val = patch[key];
    if (val === undefined) continue;
    if (val === null && depth === 0 && NULL_DELETABLE_DATA_KEYS.has(key)) {
      delete target[key];
      continue;
    }
    const existing = Object.prototype.hasOwnProperty.call(target, key) ? target[key] : undefined;
    if (isPlainObject(val) && isPlainObject(existing)) {
      safeMergeNodeData(existing, val, depth + 1);
    } else if (isPlainObject(val)) {
      const fresh = {};
      safeMergeNodeData(fresh, val, depth + 1);
      Object.defineProperty(target, key, {
        value: fresh,
        writable: true,
        enumerable: true,
        configurable: true
      });
    } else if (Array.isArray(val)) {
      Object.defineProperty(target, key, {
        value: structuredClone(val),
        writable: true,
        enumerable: true,
        configurable: true
      });
    } else {
      Object.defineProperty(target, key, {
        value: val,
        writable: true,
        enumerable: true,
        configurable: true
      });
    }
  }
  return target;
}

// @section apply_file_to_store | 带撤销历史快照将合法工程数据写入当前图状态
function applyFileToStore(store, nextFile) {
  const clone = structuredClone(nextFile);
  store.pushHistory();
  if (clone.name !== undefined) store.file.name = clone.name;
  if (clone.category !== undefined) store.file.category = clone.category;
  if (clone.pipeline !== undefined) store.file.pipeline = clone.pipeline;
  if (Array.isArray(clone.elements)) store.file.elements = [...clone.elements];
  else delete store.file.elements;
  if (Array.isArray(clone.customPalettes)) store.file.customPalettes = structuredClone(clone.customPalettes);
  else delete store.file.customPalettes;
  store.file.graph = structuredClone(clone.graph);
  if (clone.stage !== undefined) store.file.stage = structuredClone(clone.stage);
  if (clone.playback !== undefined) store.file.playback = structuredClone(clone.playback);
  if (clone.anchor !== undefined) store.file.anchor = structuredClone(clone.anchor);
  store._pruneTransientRefs?.();
  store.emit("graph");
}

// @section trim_underscores | 以线性时间裁剪文件名主干首尾下划线避免正则回溯
function trimUnderscores(str) {
  let start = 0;
  let end = str.length;
  while (start < end && str.charCodeAt(start) === 95) start++;
  while (end > start && str.charCodeAt(end - 1) === 95) end--;
  return (start === 0 && end === str.length) ? str : str.slice(start, end);
}

// @section sanitize_file_base | 将工程显示名称清洗为安全模板文件名主干
function sanitizeFileBase(name) {
  return trimUnderscores(String(name || "vfx").replace(/[\\/:*?"<>|\s]+/g, "_")) || "vfx";
}

// @section create_studio_bake_provider | 创建共享工作室 BakePool 线程池与 LRU 缓存的渲染提供器
export function createStudioBakeProvider(ctx = {}) {
  return {
    async renderClipAsync(project, registryOverride = null, { includeAudio = false, whitebox = false, signal = null } = {}) {
      if (signal?.aborted) {
        const abortErr = new Error("WebMCP render aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }

      const customPalettes = typeof ctx.getCustomPalettes === "function" ? (ctx.getCustomPalettes() || []) : [];
      const extraAssets = typeof ctx.getExtraAssets === "function" ? (ctx.getExtraAssets() || []) : [];
      const reg = registryOverride
        || (typeof ctx.getRegistry === "function" ? ctx.getRegistry() : null)
        || createRegistry(customPalettes, Array.isArray(extraAssets) ? extraAssets : []);
      const renderProject = applyWhiteboxToProject(project, Boolean(whitebox));
      const bakePool = ctx.bakePool;

      if (!bakePool || typeof bakePool.bake !== "function" || bakePool._destroyed) {
        const render = renderClip(renderProject, reg);
        let audio = null;
        if (includeAudio && typeof ctx.loadClipAudio === "function") {
          const mod = await ctx.loadClipAudio();
          if (typeof mod?.bakeClipAudio === "function") {
            audio = mod.bakeClipAudio(render, project, reg);
          }
        }
        return { render, audio };
      }

      const nodeId = `__webmcp__:${++_webmcpBakeSeq}`;
      const generatedModules = typeof ctx.getGeneratedModules === "function" ? (ctx.getGeneratedModules() || []) : [];

      return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          if (signal) {
            try { signal.removeEventListener("abort", onAbort); } catch {}
          }
          try { bakePool.cancel?.(nodeId); } catch {}
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          const abortErr = new Error("WebMCP render aborted");
          abortErr.name = "AbortError";
          reject(abortErr);
        };
        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }

        const handle = bakePool.bake({
          nodeId,
          project,
          renderProject,
          registry: reg,
          customPalettes,
          generatedModules,
          bakeAudio: Boolean(includeAudio),
          previewFrame: 0,
          progressive: false,
          sync: false,
          onComplete: ({ render, baked }) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve({ render, audio: baked || null });
          },
          onError: err => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err instanceof Error ? err : new Error(String(err || "BakePool render failed")));
          }
        });

        if (!handle && !settled) {
          settled = true;
          cleanup();
          try {
            const render = renderClip(renderProject, reg);
            resolve({ render, audio: null });
          } catch (err) {
            reject(err);
          }
        }
      });
    }
  };
}

// @section create_studio_webmcp_tools | 构建面向实时 VFX Studio 状态与编辑的七项 WebMCP 工具
export function createStudioWebMcpTools(ctx = {}, handleRef = { current: null }) {
  const getTemplatesList = async () => {
    if (Array.isArray(ctx.sidebar?.templates) && ctx.sidebar.templates.length) {
      return ctx.sidebar.templates;
    }
    if (typeof ctx.fsClient?.fetchTemplates === "function") {
      return ctx.fsClient.fetchTemplates();
    }
    return [];
  };

  const resolveValidationRegistry = (fileObj) => {
    const basePalettes = typeof ctx.getCustomPalettes === "function" ? (ctx.getCustomPalettes() || []) : [];
    const extraAssets = typeof ctx.getExtraAssets === "function" ? (ctx.getExtraAssets() || []) : [];
    const mergedPalettes = mergeEffectivePalettes(basePalettes, fileObj, extraAssets);
    if (Array.isArray(fileObj?.customPalettes) && fileObj.customPalettes.length) {
      return createRegistry(mergedPalettes, Array.isArray(extraAssets) ? extraAssets : []);
    }
    return (typeof ctx.getRegistry === "function" ? ctx.getRegistry() : null)
      || createRegistry(mergedPalettes, Array.isArray(extraAssets) ? extraAssets : []);
  };

  return [
    {
      name: "studio_get_state",
      title: "Get Studio State",
      description: "Read live VFX Studio mode (browser/server), active tab metadata, node/edge counts, whitebox/playback state, BakePool cache stats, and WebMCP host info. Call before inspecting or mutating the canvas.",
      inputSchema: {
        type: "object",
        properties: {
          includeNodes: {
            type: "boolean",
            description: "Include summary list of nodes in the active tab graph."
          }
        },
        additionalProperties: false
      },
      annotations: {
        readOnlyHint: true,
        consequentialHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      execute: async (input = {}) => {
        const fsClient = ctx.fsClient;
        const tabs = ctx.tabs;
        const activeTab = tabs?.activeTab || null;
        const store = activeTab?.store || null;
        const file = store?.file || null;
        const nodes = Array.isArray(store?.nodes) ? store.nodes : (Array.isArray(file?.graph?.nodes) ? file.graph.nodes : []);
        const wires = Array.isArray(store?.wires) ? store.wires : (Array.isArray(file?.graph?.wires) ? file.graph.wires : []);
        const runtimesMap = typeof ctx.getRuntimes === "function" ? ctx.getRuntimes() : null;
        const stageRt = runtimesMap?.get?.("__file_stage__") || null;
        const pb = typeof ctx.getPlaybackState === "function" ? (ctx.getPlaybackState() || {}) : {};
        const mode = fsClient?.mode || (fsClient?.isBrowserMode ? "browser" : "unknown");

        const activeTabInfo = activeTab
          ? {
              path: activeTab.path,
              name: file?.name || "",
              id: file?.id || null,
              pipeline: file?.pipeline || "pixel",
              category: file?.category || "",
              dirty: Boolean(activeTab.dirty),
              saving: Boolean(activeTab.saving),
              canUndo: Boolean(store?.canUndo),
              canRedo: Boolean(store?.canRedo),
              nodeCount: nodes.length,
              wireCount: wires.length,
              edgeCount: wires.length,
              playback: file?.playback || null,
              anchor: file?.anchor || null,
              ...(input?.includeNodes
                ? {
                    nodes: nodes.map(n => ({
                      id: n.id,
                      type: n.type,
                      bypass: Boolean(n.bypass),
                      assetId: n.data?.assetId || null,
                      name: n.data?.name || null
                    }))
                  }
                : {})
            }
          : null;

        const payload = {
          ok: true,
          mode,
          activePath: tabs?.activePath || activeTab?.path || null,
          tabCount: Array.isArray(tabs?.tabs) ? tabs.tabs.length : 0,
          openTabs: Array.isArray(tabs?.tabs)
            ? tabs.tabs.map(t => ({
                path: t.path,
                name: t.store?.file?.name || "",
                pipeline: t.store?.file?.pipeline || "pixel",
                dirty: Boolean(t.dirty)
              }))
            : [],
          activeTab: activeTabInfo,
          playback: {
            playing: Boolean(pb.playing),
            muted: Boolean(pb.muted),
            whitebox: Boolean(pb.whitebox),
            speed: Number.isFinite(pb.speed) ? pb.speed : 1,
            pingPong: Boolean(pb.pingPong),
            viewMode: ctx.stagePanel?.viewMode || "2d",
            currentFrame: Number.isInteger(stageRt?.frame) ? stageRt.frame : 0,
            frameCount: stageRt?.render?.frameCount || ctx.stagePanel?.mc3dScene?.frameCount || file?.playback?.frames || 0,
            fps: stageRt?.render?.fps || ctx.stagePanel?.mc3dScene?.fps || file?.playback?.fps || 24
          },
          bakePool: typeof ctx.bakePool?.getCacheStats === "function" ? ctx.bakePool.getCacheStats() : null,
          storage: ctx.fsClient?.storageBackend || (ctx.fsClient?.isBrowserMode ? "opfs" : "disk"),
          storageStats: typeof ctx.fsClient?.getStorageStats === "function" ? ctx.fsClient.getStorageStats() : null,
          webmcp: handleRef.current
            ? {
                hostInfo: handleRef.current.hostInfo,
                toolCount: handleRef.current.getTools().length
              }
            : null
        };
        return formatToolResult(payload);
      }
    },
    {
      name: "studio_list_files",
      title: "List Studio Workspace Files",
      description: "List .vfx.json files in the current VFX Studio workspace and optionally paginated/filtered built-in templates (2,600+ catalog, default limit 50). Use before opening a file or template.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Optional case-insensitive substring filter matched against path, name, id, category, element, or pipeline."
          },
          includeTemplates: {
            type: "boolean",
            description: "Include built-in VFX templates in the response (default true)."
          },
          pipeline: {
            type: "string",
            enum: ["pixel", "mc3d"],
            description: "Optional template rendering pipeline filter."
          },
          category: {
            type: "string",
            description: "Optional template category filter."
          },
          element: {
            type: "string",
            description: "Optional template element filter."
          },
          featuredOnly: {
            type: "boolean",
            description: "If true, restrict templates to the 26 curated featured templates."
          },
          curatedOnly: {
            type: "boolean",
            description: "Alias of featuredOnly: restrict templates to the 26 curated featured templates."
          },
          offset: {
            type: "integer",
            minimum: 0,
            description: "Pagination offset for templates (default 0)."
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 200,
            description: "Maximum templates to return per call (default 50, max 200)."
          }
        },
        additionalProperties: false
      },
      annotations: {
        readOnlyHint: true,
        consequentialHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      execute: async (input = {}) => {
        const q = String(input?.query || "").trim().toLowerCase();
        const includeTemplates = input?.includeTemplates !== false;
        const offset = Number.isInteger(input?.offset) && input.offset >= 0 ? input.offset : 0;
        const limit = Number.isInteger(input?.limit) && input.limit >= 1
          ? Math.min(200, input.limit)
          : 50;

        let treeEntries = [];
        if (typeof ctx.fsClient?.fetchTree === "function") {
          treeEntries = await ctx.fsClient.fetchTree();
        } else if (Array.isArray(ctx.sidebar?.entries)) {
          treeEntries = ctx.sidebar.entries;
        }
        let files = flattenTreeFiles(treeEntries);
        if (q) {
          files = files.filter(f =>
            `${f.path} ${f.name} ${f.fileName} ${f.pipeline}`.toLowerCase().includes(q)
          );
        }

        let templates = [];
        let templateTotal = 0;
        let templateFiltered = 0;
        let templateHasMore = false;
        if (includeTemplates) {
          if (typeof ctx.fsClient?.queryTemplates === "function") {
            const page = await ctx.fsClient.queryTemplates({
              q: input?.query || "",
              pipeline: input?.pipeline || "",
              category: input?.category || "",
              element: input?.element || "",
              featuredOnly: Boolean(input?.featuredOnly || input?.curatedOnly),
              curatedOnly: Boolean(input?.curatedOnly || input?.featuredOnly),
              offset,
              limit
            });
            templateTotal = page.total || 0;
            templateFiltered = page.filtered || 0;
            templateHasMore = Boolean(page.hasMore);
            templates = (page.templates || []).map(t => ({
              id: t.id || String(t.fileName || "").replace(/\.vfx\.json$/i, ""),
              dataId: t.dataId || t.id || "",
              name: t.name || t.id || "",
              fileName: t.fileName || t.file || (t.id ? `${t.id}.vfx.json` : ""),
              pipeline: t.pipeline || "pixel",
              category: t.category || "",
              elements: Array.isArray(t.elements) ? t.elements : [],
              curated: Boolean(t.curated)
            }));
          } else {
            const rawTemplates = await getTemplatesList();
            let mapped = rawTemplates.map(t => ({
              id: t.id || String(t.fileName || "").replace(/\.vfx\.json$/i, ""),
              dataId: t.dataId || t.data?.id || t.id || "",
              name: t.name || t.data?.name || t.id || "",
              fileName: t.fileName || t.file || (t.id ? `${t.id}.vfx.json` : ""),
              pipeline: t.pipeline || t.data?.pipeline || "pixel",
              category: t.category || t.data?.category || "",
              elements: Array.isArray(t.elements) ? t.elements : [],
              curated: Boolean(t.curated)
            }));
            templateTotal = mapped.length;
            if (input?.pipeline) mapped = mapped.filter(t => t.pipeline === input.pipeline);
            if (input?.category) mapped = mapped.filter(t => t.category === input.category);
            if (input?.element) mapped = mapped.filter(t => t.elements.includes(input.element));
            if (input?.featuredOnly || input?.curatedOnly) mapped = mapped.filter(t => t.curated);
            if (q) {
              mapped = mapped.filter(t =>
                `${t.id} ${t.dataId} ${t.name} ${t.fileName} ${t.pipeline} ${t.category} ${t.elements.join(" ")}`.toLowerCase().includes(q)
              );
            }
            templateFiltered = mapped.length;
            templates = mapped.slice(offset, offset + limit);
            templateHasMore = offset + templates.length < templateFiltered;
          }
        }

        return formatToolResult({
          ok: true,
          mode: ctx.fsClient?.mode || (ctx.fsClient?.isBrowserMode ? "browser" : "unknown"),
          activePath: ctx.tabs?.activePath || ctx.tabs?.activeTab?.path || null,
          fileCount: files.length,
          files,
          templateTotal,
          templateFiltered,
          templateOffset: offset,
          templateLimit: limit,
          templateHasMore,
          templateCount: templates.length,
          templates
        });
      }
    },
    {
      name: "studio_open_file",
      title: "Open Studio File",
      description: "Open an existing .vfx.json workspace file in VFX Studio tabs and activate live preview. Safely rejects path traversal or non-.vfx.json paths.",
      inputSchema: {
        type: "object",
        properties: {
          path: {
            type: "string",
            minLength: 1,
            description: "Workspace-relative .vfx.json path (e.g. 'samples/attack_crescent.vfx.json')."
          }
        },
        required: ["path"],
        additionalProperties: false
      },
      annotations: {
        readOnlyHint: false,
        consequentialHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      execute: async (input = {}) => {
        let rel;
        try {
          rel = normalizeVirtualPath(input?.path, { requireVfxExt: true }).rel;
        } catch (err) {
          return formatToolResult({ ok: false, error: err.message }, { isError: true });
        }

        try {
          let tab = null;
          if (typeof ctx.openFileByPath === "function") {
            tab = await ctx.openFileByPath(rel);
          } else if (ctx.tabs && ctx.fsClient) {
            const existing = ctx.tabs.getTab?.(rel);
            if (existing) {
              tab = ctx.tabs.switchTab(rel);
            } else {
              const data = await ctx.fsClient.readFile(rel);
              tab = ctx.tabs.openTab(rel, data);
            }
          } else {
            return formatToolResult({ ok: false, error: "Studio file opener is unavailable" }, { isError: true });
          }

          const resolvedTab = tab || ctx.tabs?.getTab?.(rel) || ctx.tabs?.activeTab;
          const file = resolvedTab?.store?.file || null;
          return formatToolResult({
            ok: true,
            path: resolvedTab?.path || rel,
            activePath: ctx.tabs?.activePath || rel,
            name: file?.name || "",
            pipeline: file?.pipeline || "pixel",
            nodeCount: Array.isArray(file?.graph?.nodes) ? file.graph.nodes.length : 0,
            wireCount: Array.isArray(file?.graph?.wires) ? file.graph.wires.length : 0
          });
        } catch (err) {
          return formatToolResult({ ok: false, error: err?.message || String(err) }, { isError: true });
        }
      }
    },
    {
      name: "studio_load_template",
      title: "Load Studio Template",
      description: "Load a built-in VFX template by ID or filename into a new or active Studio tab (with undo support when replacing active tab) and trigger live preview.",
      inputSchema: {
        type: "object",
        properties: {
          template: {
            type: "string",
            minLength: 1,
            description: "Built-in template ID or filename (e.g. 'attack_crescent' or 'mc3d_molten_slash.vfx.json')."
          },
          target: {
            type: "string",
            enum: ["new_tab", "active_tab"],
            description: "Target tab: 'new_tab' (default) opens/creates under samples/, 'active_tab' replaces active tab graph with undo history."
          },
          name: {
            type: "string",
            description: "Optional display name override."
          },
          autoplay: {
            type: "boolean",
            description: "Start stage playback after loading (default true)."
          }
        },
        required: ["template"],
        additionalProperties: false
      },
      annotations: {
        readOnlyHint: false,
        consequentialHint: false,
        idempotentHint: false,
        openWorldHint: false
      },
      execute: async (input = {}) => {
        const query = String(input?.template || "").trim();
        const target = input?.target === "active_tab" ? "active_tab" : "new_tab";
        const nameOverride = typeof input?.name === "string" && input.name.trim() ? input.name.trim() : null;
        const autoplay = input?.autoplay !== false;

        try {
          if (typeof ctx.loadTemplateByFile === "function") {
            const res = await ctx.loadTemplateByFile(query, { target, name: nameOverride, autoplay });
            const tab = res?.tab || ctx.tabs?.activeTab;
            const tpl = res?.template || null;
            const file = tab?.store?.file || null;
            return formatToolResult({
              ok: true,
              templateId: tpl?.id || query.replace(/\.vfx\.json$/i, ""),
              fileName: tpl?.fileName || tpl?.file || `${query.replace(/\.vfx\.json$/i, "")}.vfx.json`,
              target: res?.target || target,
              path: tab?.path || null,
              name: file?.name || "",
              pipeline: file?.pipeline || "pixel",
              nodeCount: Array.isArray(file?.graph?.nodes) ? file.graph.nodes.length : 0,
              wireCount: Array.isArray(file?.graph?.wires) ? file.graph.wires.length : 0
            });
          }

          let matched = null;
          if (typeof ctx.fsClient?.fetchTemplate === "function") {
            matched = await ctx.fsClient.fetchTemplate(query).catch(() => null);
          }
          if (!matched?.data) {
            const templates = await getTemplatesList();
            matched = matchTemplateEntry(templates, query);
          }
          if (!matched?.data) {
            return formatToolResult({ ok: false, error: `Template not found: ${query}` }, { isError: true });
          }
          const copy = structuredClone(matched.data);
          if (nameOverride) copy.name = nameOverride;

          if (target === "active_tab" && ctx.tabs?.activeTab?.store) {
            applyFileToStore(ctx.tabs.activeTab.store, copy);
            ctx.triggerBake?.(false);
            if (autoplay) ctx.setPlaying?.(true);
            const tab = ctx.tabs.activeTab;
            return formatToolResult({
              ok: true,
              templateId: matched.id,
              fileName: matched.fileName || matched.file || `${matched.id}.vfx.json`,
              target: "active_tab",
              path: tab.path,
              name: tab.store.file.name,
              pipeline: tab.store.file.pipeline || "pixel",
              nodeCount: tab.store.nodes.length,
              wireCount: tab.store.wires.length
            });
          }

          if (!ctx.fsClient || !ctx.tabs) {
            return formatToolResult({ ok: false, error: "Studio tab/filesystem controller unavailable" }, { isError: true });
          }
          const stem = sanitizeFileBase(nameOverride || matched.id || matched.name);
          const relPath = `samples/${stem}.vfx.json`;
          await ctx.fsClient.writeFile(relPath, copy);
          await ctx.refreshTree?.();
          const tab = ctx.tabs.openTab(relPath, copy);
          if (autoplay) ctx.setPlaying?.(true);
          return formatToolResult({
            ok: true,
            templateId: matched.id,
            fileName: matched.fileName || matched.file || `${matched.id}.vfx.json`,
            target: "new_tab",
            path: tab.path,
            name: tab.store.file.name,
            pipeline: tab.store.file.pipeline || "pixel",
            nodeCount: tab.store.nodes.length,
            wireCount: tab.store.wires.length
          });
        } catch (err) {
          return formatToolResult({ ok: false, error: err?.message || String(err) }, { isError: true });
        }
      }
    },
    {
      name: "studio_apply_graph",
      title: "Apply VFX Graph to Active Tab",
      description: "Validate a vfx-file/1 JSON object via validateVfxFile and apply it to the active Studio tab with GraphStore undo history (Cmd+Z) and live preview rebake.",
      inputSchema: {
        type: "object",
        properties: {
          file: {
            type: "object",
            description: "Complete vfx-file/1 project object to validate and apply to the active tab."
          },
          syncBake: {
            type: "boolean",
            description: "Trigger synchronous rebake instead of background BakePool (default false)."
          }
        },
        required: ["file"],
        additionalProperties: false
      },
      annotations: {
        readOnlyHint: false,
        consequentialHint: false,
        idempotentHint: false,
        openWorldHint: false
      },
      execute: async (input = {}) => {
        const candidate = input?.file;
        if (!isPlainObject(candidate)) {
          return formatToolResult({ ok: false, error: "file must be a vfx-file/1 object" }, { isError: true });
        }

        const valReg = resolveValidationRegistry(candidate);
        const check = validateVfxFile(candidate, valReg);
        if (!check.ok) {
          return formatToolResult(
            {
              ok: false,
              error: `Invalid vfx-file/1 graph: ${(check.errors || []).join("; ")}`,
              errors: check.errors || [],
              warnings: check.warnings || []
            },
            { isError: true }
          );
        }

        let tab = ctx.tabs?.activeTab || null;
        if (!tab && typeof ctx.ensureActiveTab === "function") {
          tab = await ctx.ensureActiveTab();
        }
        if (!tab?.store) {
          return formatToolResult({ ok: false, error: "No active Studio tab available" }, { isError: true });
        }

        applyFileToStore(tab.store, candidate);
        if (input?.syncBake === true) {
          ctx.triggerBake?.(true);
        }

        return formatToolResult({
          ok: true,
          path: tab.path,
          name: tab.store.file.name,
          pipeline: tab.store.file.pipeline || "pixel",
          nodeCount: tab.store.nodes.length,
          wireCount: tab.store.wires.length,
          canUndo: Boolean(tab.store.canUndo),
          warnings: check.warnings || []
        });
      }
    },
    {
      name: "studio_mutate_node",
      title: "Mutate Node in Active Tab",
      description: "Update data fields, params, assetId, bypass, or coordinates of a node (matched by nodeId or nodeType) in the active Studio tab with validation, undo history, and live preview refresh.",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Exact node ID to mutate (e.g. 'n_pal_1')."
          },
          nodeType: {
            type: "string",
            description: "Node type selector when nodeId is omitted (e.g. 'palette', 'element', 'ribbon', 'trait', 'body', 'mc_shader')."
          },
          patch: {
            type: "object",
            description: "Data fields merged into node.data (nested plain objects merge recursively)."
          },
          params: {
            type: "object",
            description: "Key-value parameter updates merged into node.data.params."
          },
          bypass: {
            type: "boolean",
            description: "Optional node bypass state."
          },
          x: {
            type: "number",
            description: "Optional canvas X coordinate."
          },
          y: {
            type: "number",
            description: "Optional canvas Y coordinate."
          }
        },
        additionalProperties: false
      },
      annotations: {
        readOnlyHint: false,
        consequentialHint: false,
        idempotentHint: false,
        openWorldHint: false
      },
      execute: async (input = {}) => {
        const nodeId = typeof input?.nodeId === "string" && input.nodeId.trim() ? input.nodeId.trim() : null;
        const nodeType = typeof input?.nodeType === "string" && input.nodeType.trim() ? input.nodeType.trim() : null;
        if (!nodeId && !nodeType) {
          return formatToolResult({ ok: false, error: "Either nodeId or nodeType is required" }, { isError: true });
        }

        const tab = ctx.tabs?.activeTab || null;
        const store = tab?.store || null;
        if (!tab || !store) {
          return formatToolResult({ ok: false, error: "No active Studio tab available" }, { isError: true });
        }

        const nodes = Array.isArray(store.nodes) ? store.nodes : [];
        let targetNode = null;
        if (nodeId) {
          targetNode = typeof store.getNode === "function"
            ? store.getNode(nodeId)
            : nodes.find(n => n.id === nodeId) || null;
        } else {
          targetNode = nodes.find(n => n.type === nodeType && !n.bypass)
            || nodes.find(n => n.type === nodeType)
            || null;
        }

        if (!targetNode) {
          return formatToolResult(
            {
              ok: false,
              error: `Node not found (${nodeId ? `nodeId=${nodeId}` : `nodeType=${nodeType}`})`,
              availableNodes: nodes.map(n => ({ id: n.id, type: n.type }))
            },
            { isError: true }
          );
        }

        // Dry-run mutation on a clone first so invalid patches never corrupt the graph or undo stack
        const candidateFile = structuredClone(store.file);
        const candidateNode = candidateFile.graph.nodes.find(n => n.id === targetNode.id);
        if (!candidateNode.data || !isPlainObject(candidateNode.data)) candidateNode.data = {};
        try {
          if (input.bypass !== undefined) candidateNode.bypass = Boolean(input.bypass);
          if (Number.isFinite(input.x)) candidateNode.x = Math.round(input.x);
          if (Number.isFinite(input.y)) candidateNode.y = Math.round(input.y);
          if (isPlainObject(input.patch)) safeMergeNodeData(candidateNode.data, input.patch);
          if (isPlainObject(input.params)) {
            if (!isPlainObject(candidateNode.data.params)) candidateNode.data.params = {};
            safeMergeNodeData(candidateNode.data.params, input.params);
          }
        } catch (err) {
          return formatToolResult({ ok: false, error: err?.message || String(err) }, { isError: true });
        }

        const valReg = resolveValidationRegistry(candidateFile);
        const check = validateVfxFile(candidateFile, valReg);
        if (!check.ok) {
          return formatToolResult(
            {
              ok: false,
              error: `Node mutation failed validation: ${(check.errors || []).join("; ")}`,
              errors: check.errors || [],
              warnings: check.warnings || []
            },
            { isError: true }
          );
        }

        store.pushHistory();
        targetNode.bypass = Boolean(candidateNode.bypass);
        targetNode.x = candidateNode.x;
        targetNode.y = candidateNode.y;
        targetNode.data = structuredClone(candidateNode.data);
        store.emit("graph");

        return formatToolResult({
          ok: true,
          path: tab.path,
          nodeId: targetNode.id,
          nodeType: targetNode.type,
          bypass: Boolean(targetNode.bypass),
          data: structuredClone(targetNode.data),
          canUndo: Boolean(store.canUndo),
          warnings: check.warnings || []
        });
      }
    },
    {
      name: "studio_save_file",
      title: "Save Active Studio File",
      description: "Persist the active (or specified open) VFX Studio tab immediately to disk (server mode) or browser OPFS/IndexedDB storage (browser mode) via ProjectFS.",
      inputSchema: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Optional workspace path of an open tab to save (defaults to active tab)."
          }
        },
        additionalProperties: false
      },
      annotations: {
        readOnlyHint: false,
        consequentialHint: true,
        idempotentHint: true,
        openWorldHint: false
      },
      execute: async (input = {}) => {
        let targetPath = null;
        if (typeof input?.path === "string" && input.path.trim()) {
          try {
            targetPath = normalizeVirtualPath(input.path, { requireVfxExt: true }).rel;
          } catch (err) {
            return formatToolResult({ ok: false, error: err.message }, { isError: true });
          }
        }

        const tab = targetPath ? ctx.tabs?.getTab?.(targetPath) : ctx.tabs?.activeTab;
        if (!tab?.store) {
          return formatToolResult(
            { ok: false, error: targetPath ? `Open tab not found: ${targetPath}` : "No active Studio tab to save" },
            { isError: true }
          );
        }

        try {
          let saved = false;
          if (typeof ctx.saveActiveFile === "function") {
            saved = Boolean(await ctx.saveActiveFile(tab.path));
          } else if (typeof ctx.fsClient?.saveNow === "function") {
            saved = Boolean(await ctx.fsClient.saveNow(tab.path, tab.store.file));
            if (saved) await ctx.refreshTree?.();
          } else {
            return formatToolResult({ ok: false, error: "ProjectFS save handler is unavailable" }, { isError: true });
          }

          if (!saved) {
            return formatToolResult({ ok: false, error: `Failed to save ${tab.path}` }, { isError: true });
          }

          return formatToolResult({
            ok: true,
            path: tab.path,
            mode: ctx.fsClient?.mode || (ctx.fsClient?.isBrowserMode ? "browser" : "unknown"),
            storage: ctx.fsClient?.storageBackend || (ctx.fsClient?.isBrowserMode ? "opfs" : "disk"),
            dirty: Boolean(tab.dirty)
          });
        } catch (err) {
          return formatToolResult({ ok: false, error: err?.message || String(err) }, { isError: true });
        }
      }
    }
  ];
}

// @section init_studio_webmcp | 初始化绑定工作室实时管线与烘焙池的 W3C WebMCP 桥接实例
export function initStudioWebMcp(ctx = {}, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const bakeProvider = createStudioBakeProvider(ctx);
  const handleRef = { current: null };
  const extraTools = createStudioWebMcpTools(ctx, handleRef);

  const getTemplateByFile = async (fileName) => {
    const raw = String(fileName || "").trim();
    if (!raw) return null;
    if (typeof ctx.fsClient?.fetchTemplate === "function") {
      const full = await ctx.fsClient.fetchTemplate(raw).catch(() => null);
      if (full?.data) return structuredClone(full.data);
    }
    const templates = Array.isArray(ctx.sidebar?.templates) && ctx.sidebar.templates.length
      ? ctx.sidebar.templates
      : (typeof ctx.fsClient?.fetchTemplates === "function" ? await ctx.fsClient.fetchTemplates() : []);
    const matched = matchTemplateEntry(templates, raw);
    return matched?.data ? structuredClone(matched.data) : null;
  };

  const exposeGlobal = opts.exposeGlobal !== undefined
    ? Boolean(opts.exposeGlobal)
    : (ctx.exposeGlobal !== undefined ? Boolean(ctx.exposeGlobal) : true);
  const userExtra = Array.isArray(opts.extraTools) ? opts.extraTools : [];

  const handle = createVfxWebMcp({
    env: opts.env ?? ctx.env ?? globalThis,
    host: opts.host ?? ctx.host ?? null,
    bakeProvider: opts.bakeProvider ?? bakeProvider,
    getCustomPalettes: () => (typeof ctx.getCustomPalettes === "function" ? (ctx.getCustomPalettes() || []) : []),
    getExtraAssets: () => (typeof ctx.getExtraAssets === "function" ? (ctx.getExtraAssets() || null) : null),
    getTemplateByFile: opts.getTemplateByFile ?? getTemplateByFile,
    extraTools: [...extraTools, ...userExtra],
    exposeGlobal,
    namespace: opts.namespace || ctx.namespace || "vfx-studio"
  });

  handleRef.current = handle;
  return {
    ...handle,
    bakeProvider
  };
}
