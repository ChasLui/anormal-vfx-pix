/**
 * VFX Studio Main Entrypoint (V7: Game-Developer Taxonomy + Disk File System + Game Preview Panel)
 */
import { createRegistry, resolveCustomPaletteBatch } from "../sdk/assets/registry.js";
import { renderClip, renderClipFrame } from "../sdk/core/pipeline.js";
import { clamp } from "../sdk/core/math.js";
import { createVfxFile, migrateFromVfxGraph } from "../sdk/core/vfx-file.js";

import { BakePool } from "./bake-pool.js";
import { ProjectFS } from "./project-fs.js";
import { TabManager } from "./tabs.js";
import { SidebarController } from "./file-tree.js";
import { GraphStore, buildGraphLookup, compileFile, compileStandaloneBodyNode, compileStandaloneCurveNode } from "./graph-state.js";
import { GraphCanvas } from "./graph-canvas.js";
import { StagePanel } from "./stage-panel.js";
import { esc } from "./html.js";

const SR = 44100;

let _clipAudioModPromise = null;
// @section load_clip_audio | 按需惰性加载音频合成模块避免首屏解析音频内核
async function loadClipAudio() {
  if (!_clipAudioModPromise) {
    _clipAudioModPromise = import("../sdk/audio/clip-audio.js").catch(err => {
      _clipAudioModPromise = null;
      throw err;
    });
  }
  return _clipAudioModPromise;
}

let _exportSdkPromise = null;
// @section load_export_sdk | 按需惰性加载浏览器多格式导出的动图与图集编码器
async function loadExportSdk() {
  if (!_exportSdkPromise) {
    _exportSdkPromise = import("../sdk/export/index.js").catch(err => {
      _exportSdkPromise = null;
      throw err;
    });
  }
  return _exportSdkPromise;
}

// @section format_ai_button_badge_lite | 轻量化格式化顶栏 AI 通道状态徽标避免首屏加载弹窗
function formatAiButtonBadgeLite(cfg) {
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
const LEGACY_STORAGE_KEY = "vfx_studio_v62_node_projects";
let customPalettes = [];
let customShapes = [];
let generatedManifest = [];
let loadedGenAssets = [];
let registry = createRegistry(customPalettes, loadedGenAssets);

// @section get_effective_custom_palettes | 合并全局自定义色板与当前工程内嵌自定义色板
function getEffectiveCustomPalettes(fileObj = null) {
  const embedded = Array.isArray(fileObj?.customPalettes)
    ? fileObj.customPalettes.filter(p => p && typeof p.id === "string" && p.id.trim())
    : [];
  if (!embedded.length && !customPalettes.length) return [];
  const lookup = loadedGenAssets.length
    ? (() => {
        const genReg = createRegistry([], loadedGenAssets);
        return id => genReg.get("palette", id);
      })()
    : undefined;
  return resolveCustomPaletteBatch([...customPalettes, ...embedded], lookup);
}

// @section rebuild_registry | 重建包含全局与工程内嵌自定义色板及动态资产的注册表
function rebuildRegistry(fileObj = null) {
  const activeFile = fileObj ?? (typeof tabs !== "undefined" ? tabs?.activeTab?.store?.file : null);
  registry = createRegistry(getEffectiveCustomPalettes(activeFile), loadedGenAssets);
  if (window.__vfxStudio) window.__vfxStudio.registry = registry;
  return registry;
}

// @section hot_load_generated_entry | 动态热加载单条已生成的 ESM 资产插件
async function hotLoadGeneratedEntry(entry) {
  if (!entry || typeof entry.url !== "string" || !entry.url.trim()) return null;
  if (typeof fsClient !== "undefined" && fsClient.isBrowserMode) return null;
  try {
    const mod = await import(entry.url);
    if (mod?.default?.id) {
      return {
        ...mod.default,
        type: entry.kind,
        aiGenerated: true,
        sketchData: entry.sketchData || null,
        hasBackup: Boolean(entry.hasBackup)
      };
    }
  } catch (err) {
    console.warn("[main] Failed to hot-load generated module:", entry.url, err);
  }
  return null;
}

let playing = false;
let muted = false;
let whitebox = false;
let playbackSpeed = 1;
let pingPong = false;

// Audio playback (Web Audio API)
let audioCtx = null;
let activeAudioSrc = null;
let audioPlaySeq = 0;

// @section stop_active_audio | 停止当前正在播放的舞台音效节点并断开连接
function stopActiveAudio() {
  audioPlaySeq++;
  if (!activeAudioSrc) return;
  const src = activeAudioSrc;
  activeAudioSrc = null;
  try { src.onended = null; } catch {}
  try { src.stop(); } catch {}
  try { src.disconnect(); } catch {}
}

// @section ensure_audio_unlocked | 按需初始化并恢复浏览器 WebAudio 上下文
function ensureAudioUnlocked() {
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: SR });
    if (audioCtx.state === "suspended") return audioCtx.resume().catch(() => {});
  } catch {}
  return null;
}
window.addEventListener("pointerdown", ensureAudioUnlocked, { passive: true });
window.addEventListener("keydown", ensureAudioUnlocked, { passive: true });
window.addEventListener("pagehide", () => {
  stopActiveAudio();
  if (audioCtx && audioCtx.state !== "closed") {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
});

// @section play_stereo_buffer | 播放指定双声道浮点音频缓冲并同步当前倍速
function playStereoBuffer(L, R, { userGesture = false } = {}) {
  if (muted || !L?.length || !R?.length) return;
  if (!userGesture && (!audioCtx || audioCtx.state !== "running")) return;
  try {
    const resumePromise = ensureAudioUnlocked();
    if (!audioCtx) return;
    stopActiveAudio();
    const token = ++audioPlaySeq;
    const startPlayback = () => {
      if (muted || token !== audioPlaySeq || !audioCtx || audioCtx.state !== "running") return;
      try {
        const ab = audioCtx.createBuffer(2, L.length, SR);
        ab.getChannelData(0).set(L);
        ab.getChannelData(1).set(R);
        const src = audioCtx.createBufferSource();
        src.buffer = ab;
        src.playbackRate.value = playbackSpeed;
        src.connect(audioCtx.destination);
        src.onended = () => {
          try { src.disconnect(); } catch {}
          if (activeAudioSrc === src) activeAudioSrc = null;
        };
        src.start();
        activeAudioSrc = src;
      } catch {}
    };
    if (audioCtx.state === "running") {
      startPlayback();
    } else if (resumePromise) {
      resumePromise.then(startPlayback);
    }
  } catch {}
}

// Toast
const toastEl = document.getElementById("toast");
let toastTimer = null;
// @section show_toast | 显示短暂浮动状态提示条并自动隐藏
function showToast(msg) {
  const text = String(msg || "");
  toastEl.textContent = text;
  toastEl.classList.remove("hidden");
  clearTimeout(toastTimer);
  const duration = text.length > 36 ? 3400 : 2200;
  toastTimer = setTimeout(() => toastEl.classList.add("hidden"), duration);
}

// Multi-core background baking pool with progressive frame preview & LRU cache
let jobSeq = 1;
const bakePool = new BakePool({
  loadClipAudio,
  renderClipFn: renderClip,
  renderClipFrameFn: renderClipFrame
});

// Per-key runtime cache (`__file_stage__` for the open file, plus mini-canvas node IDs)
const runtimes = new Map();
// @section get_runtime | 按运行态键名读取帧缓存与音频烘焙状态
function getRuntime(key) {
  return runtimes.get(key) || null;
}

// @section make_file_id | 生成短随机工程唯一标识符
function makeFileId() {
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  return `${Date.now().toString(36)}${(jobSeq++).toString(36)}`.slice(-8);
}

// @section to_render_project | 按白模审视开关转换编译工程并剥离色板与元素注入
function toRenderProject(compiled) {
  if (!whitebox) return compiled;
  return {
    ...compiled,
    layers: compiled.layers.map(l => {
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

// @section bake_runtime_key | 通过多核烘焙池执行缓存直出渐进首帧与后台全片烘焙
function bakeRuntimeKey(key, compiled, opts = {}) {
  const existing = runtimes.get(key) || { frame: 0, acc: 0, version: 0, frameCache: new Map(), charFrames: [] };
  runtimes.set(key, existing);
  const renderProject = toRenderProject(compiled);
  const bakeAudio = key === "__file_stage__";
  const effectivePalettes = getEffectiveCustomPalettes(tabs?.activeTab?.store?.file);
  const frameCount = renderProject?.clip?.frameCount || 1;
  const previewFrame = clamp(existing.frame || 0, 0, Math.max(0, frameCount - 1));

  const applyRender = (render, baked, isFinal) => {
    existing.render = render;
    if (isFinal) {
      existing.baked = bakeAudio ? baked : null;
    }
    if (render?.frameCount) {
      existing.frame = clamp(existing.frame, 0, render.frameCount - 1);
    } else {
      existing.frame = 0;
    }
    existing.version++;
    existing.frameCache.clear();
    if (opts.onDone && (isFinal || !render?.isPartial)) opts.onDone(existing);
  };

  bakePool.bake({
    nodeId: key,
    project: compiled,
    renderProject,
    registry,
    customPalettes: effectivePalettes,
    generatedModules: generatedManifest.filter(g => typeof g?.url === "string" && g.url.trim()),
    bakeAudio,
    previewFrame,
    progressive: true,
    sync: Boolean(opts.sync),
    maxShards: bakeAudio ? null : 1,
    onPreview: partialOrFull => applyRender(partialOrFull, null, false),
    onComplete: ({ render, baked }) => applyRender(render, baked, true)
  });
}

const MAX_MINI_RUNTIMES = 48;

// @section bake_mini_nodes_subset | 按共享图索引为指定可见缩略图节点列表执行按需烘焙并按 LRU 控制内存上限
function bakeMiniNodeIds(store, nodeIds, { sync = false, lookup = null } = {}) {
  if (!store || !nodeIds?.length) return;
  const graphLookup = lookup || buildGraphLookup(store.graph);
  const graphVer = store.graphVersion || 0;
  for (let i = 0; i < nodeIds.length; i++) {
    const id = nodeIds[i];
    const n = store.getNode(id);
    if (!n) continue;
    const rt = runtimes.get(id);
    if (rt) {
      // Touch LRU order in Map
      runtimes.delete(id);
      runtimes.set(id, rt);
    }
    if (!sync && rt?.render && rt.bakedGraphVer === graphVer && rt.bakedWhitebox === whitebox) continue;
    if (n.type === "ribbon" || n.type === "curve") {
      bakeRuntimeKey(id, compileStandaloneCurveNode(store.graph, n, graphLookup), { sync });
      const cur = runtimes.get(id);
      if (cur) { cur.bakedGraphVer = graphVer; cur.bakedWhitebox = whitebox; }
    } else if (n.type === "body") {
      bakeRuntimeKey(id, compileStandaloneBodyNode(store.graph, n, registry, graphLookup), { sync });
      const cur = runtimes.get(id);
      if (cur) { cur.bakedGraphVer = graphVer; cur.bakedWhitebox = whitebox; }
    }
  }
  // Evict oldest off-screen mini-node runtimes when browsing large graphs
  if (runtimes.size > MAX_MINI_RUNTIMES + 1) {
    for (const key of runtimes.keys()) {
      if (runtimes.size <= MAX_MINI_RUNTIMES + 1) break;
      if (key === "__file_stage__" || canvas?.nodeEls?.has(key)) continue;
      runtimes.delete(key);
      bakePool.cancel(key);
    }
  }
}

// @section rebake_active_file | 重新编译并烘焙当前激活标签页的主舞台与可见节点缩略预览
function rebakeActiveFile(sync = false) {
  const tab = tabs.activeTab;
  if (!tab) return;
  const store = tab.store;
  const activeKeys = new Set(["__file_stage__"]);
  const compiled = compileFile(store.file, registry);
  stagePanel?.refreshMc3dScene(registry, getRuntime("__file_stage__")?.render || null);
  bakeRuntimeKey("__file_stage__", compiled, {
    sync,
    onDone: rt => stagePanel?.refreshMc3dScene(registry, rt?.render || null)
  });

  const miniCandidates = [];
  for (let i = 0; i < store.nodes.length; i++) {
    const n = store.nodes[i];
    if (n.type === "ribbon" || n.type === "curve" || n.type === "body") {
      miniCandidates.push(n.id);
    }
  }

  // For normal graphs (<=8 mini nodes) or sync requests, bake all mini nodes;
  // for large graphs, only bake currently visible/mounted mini nodes and lazy-bake others on pan/zoom.
  const targets = (sync || miniCandidates.length <= 8)
    ? miniCandidates
    : miniCandidates.filter(id => canvas?.nodeEls?.has(id));
  for (let i = 0; i < targets.length; i++) activeKeys.add(targets[i]);

  if (targets.length > 0) {
    const lookup = buildGraphLookup(store.graph);
    const graphVer = store.graphVersion || 0;
    for (let i = 0; i < targets.length; i++) {
      const id = targets[i];
      const n = store.getNode(id);
      if (!n) continue;
      if (n.type === "ribbon" || n.type === "curve") {
        bakeRuntimeKey(id, compileStandaloneCurveNode(store.graph, n, lookup), { sync });
      } else if (n.type === "body") {
        bakeRuntimeKey(id, compileStandaloneBodyNode(store.graph, n, registry, lookup), { sync });
      }
      const cur = runtimes.get(id);
      if (cur) { cur.bakedGraphVer = graphVer; cur.bakedWhitebox = whitebox; }
    }
  }

  for (const key of runtimes.keys()) {
    if (!activeKeys.has(key)) {
      runtimes.delete(key);
      bakePool.cancel(key);
    }
  }
}

// =========================================================================
// CORE CONTROLLERS
// =========================================================================
const saveBadgeEl = document.getElementById("save-status");
// @section sync_save_badge | 根据标签页脏标记与保存状态刷新顶部保存指示点
function syncSaveBadge(tab) {
  if (!tab) {
    saveBadgeEl.className = "save-dot";
    saveBadgeEl.title = "已就绪";
    return;
  }
  const savedLabel = fsClient.isBrowserMode ? "已保存到浏览器" : "已保存到磁盘";
  if (tab.saving) {
    saveBadgeEl.className = "save-dot saving";
    saveBadgeEl.title = "保存中...";
  } else if (tab.error) {
    saveBadgeEl.className = "save-dot error";
    saveBadgeEl.title = `保存失败: ${tab.error}`;
  } else if (tab.dirty) {
    saveBadgeEl.className = "save-dot dirty";
    saveBadgeEl.title = "未保存";
  } else {
    saveBadgeEl.className = "save-dot saved";
    saveBadgeEl.title = savedLabel;
  }
}

// @section describe_browser_storage | 生成面向用户提示的浏览器持久化后端中文标签
function describeBrowserStorage() {
  const b = fsClient.storageBackend;
  if (b === "opfs-sync") return "OPFS 高速存储";
  if (b === "opfs-async") return "OPFS 本地存储";
  if (b === "indexeddb") return "IndexedDB";
  return "浏览器本地存储";
}

// @section sync_studio_mode_ui | 根据浏览器独立模式或本地服务模式同步顶栏徽章与导出文案
function syncStudioModeUi(mode) {
  const isBrowser = mode === "browser";
  const storageLabel = describeBrowserStorage();
  const badgeEl = document.getElementById("studio-mode-badge");
  if (badgeEl) {
    badgeEl.classList.remove("hidden", "browser", "server");
    badgeEl.classList.add(isBrowser ? "browser" : "server");
    badgeEl.textContent = isBrowser ? "浏览器独立版" : "本地服务";
    badgeEl.title = isBrowser
      ? `数据持久保存在本机浏览器 ${storageLabel}，支持完整 2D/3D 编排与导出`
      : "已连接本地 Node VFX Studio 服务，工程实时持久化到磁盘";
  }
  const backSiteEl = document.getElementById("btn-back-site");
  if (backSiteEl) {
    const showBack = isBrowser && String(window.location?.pathname || "").includes("/studio");
    backSiteEl.classList.toggle("hidden", !showBack);
  }
  const resetWsBtn = document.getElementById("btn-reset-ws");
  if (resetWsBtn) {
    resetWsBtn.classList.toggle("hidden", !isBrowser);
  }
  const saveNowBtn = document.getElementById("btn-save-now");
  if (saveNowBtn) {
    saveNowBtn.title = isBrowser
      ? `立即保存到浏览器 ${storageLabel} (Cmd/Ctrl+S)`
      : "保存到磁盘 (Cmd/Ctrl+S)";
  }
  const mp4Btn = document.getElementById("sp-btn-mp4");
  if (mp4Btn && !mp4Btn.disabled) {
    mp4Btn.textContent = isBrowser ? "导出视频" : "导出 MP4";
    mp4Btn.title = isBrowser
      ? "导出视频 (WebM/MP4 · 浏览器原生录制含音效)"
      : "通过本地服务编码 1024×1024 透明高清 MP4";
  }
  const mc3dBtn = document.getElementById("sp-btn-mc3d");
  if (mc3dBtn && !mc3dBtn.disabled) {
    mc3dBtn.textContent = isBrowser ? "导出 MC 3D (.zip)" : "导出 MC 3D (RP+BP)";
    mc3dBtn.title = isBrowser
      ? "纯浏览器打包并下载网易 MC 3D 资源包 ZIP (RP+BP)"
      : "导出网易 MC 3D 资源包与行为包到本地目录";
  }
  syncSaveBadge(typeof tabs !== "undefined" ? tabs.activeTab : null);
}

const fsClient = new ProjectFS({
  onStatus(relPath, status, errMsg) {
    tabs.setSaveState(relPath, status, errMsg);
    if (tabs.activePath === relPath) {
      saveBadgeEl.className = `save-dot ${status}`;
      const savedLabel = fsClient.isBrowserMode ? "已保存到浏览器" : "已保存到磁盘";
      saveBadgeEl.title = status === "saving" ? "保存中..." : (status === "saved" ? savedLabel : `保存失败: ${errMsg}`);
    }
  },
  onError(msg) {
    showToast(`保存失败：${msg}`);
  },
  onModeChange(mode) {
    syncStudioModeUi(mode);
  }
});

const tabs = new TabManager({
  createStore(fileObj) {
    return new GraphStore(fileObj, (reason) => {
      const tab = tabs.tabs.find(t => t.store.file === fileObj);
      if (!tab) return;
      tabs.markDirty(tab.path, true);
      if (tabs.activeTab === tab) syncSaveBadge(tab);
      fsClient.scheduleSave(tab.path, () => tab.store.file, err => {
        if (!err) refreshTree();
      });
      if (tabs.activeTab !== tab) return;
      updateUndoRedoButtons();
      if (reason === "graph" || reason === "wires") {
        rebuildRegistry(tab.store.file);
        canvas.rebuildNodes();
      } else if (reason === "move") {
        canvas.syncNodePositions();
      } else {
        canvas.scheduleRenderWires();
      }
      if (reason === "mc3d_param") {
        stagePanel.refreshMc3dScene(registry, getRuntime("__file_stage__")?.render || null);
      } else if (reason !== "move") {
        rebakeActiveFile(false);
        stagePanel.syncMeta();
      }
    });
  },
  onChange(kind, tab) {
    renderTabBar();
    updateUndoRedoButtons();
    syncSaveBadge(tabs.activeTab);
    const emptyEl = document.getElementById("graph-empty");
    if (!tab) {
      // @section tab_empty_cleanup | 全部标签页关闭后清空画布与三维预览
      stopActiveAudio();
      runtimes.clear();
      bakePool.cancelAll();
      emptyEl.classList.remove("hidden");
      canvas.setStore(null);
      _curveModal?.setStore(null);
      sidebar.setActiveFile(null);
      stagePanel.clearPreview();
      stagePanel.syncMeta();
      return;
    }
    emptyEl.classList.add("hidden");
    if (kind === "open" || kind === "switch" || kind === "close") {
      stopActiveAudio();
      rebuildRegistry(tab.store.file);
      const stageRt = runtimes.get("__file_stage__");
      if (stageRt) {
        stageRt.render = null;
        stageRt.baked = null;
        stageRt.frame = 0;
        stageRt.acc = 0;
        stageRt.dir = 1;
        stageRt.version++;
        stageRt.frameCache.clear();
      }
      stagePanel.clearPreview();
      canvas.setStore(tab.store);
      _curveModal?.setStore(tab.store);
      sidebar.setActiveFile(tab.path);
      stagePanel.syncMeta();
      rebakeActiveFile(false);
    }
  }
});

let ensuringTabPromise = null;
// @section ensure_active_tab | 无打开工程时自动创建空白工程并激活标签页
async function ensureActiveTab() {
  if (tabs.activeTab) return tabs.activeTab;
  if (ensuringTabPromise) return ensuringTabPromise;
  ensuringTabPromise = (async () => {
    const existing = new Set();
    const collectPaths = items => {
      for (const item of items || []) {
        if (item?.type === "folder") collectPaths(item.children);
        else if (item?.path) existing.add(item.path);
      }
    };
    collectPaths(await fsClient.fetchTree());
    const base = "未命名特效";
    let name = base;
    let relPath = `${base}.vfx.json`;
    for (let n = 2; existing.has(relPath); n++) {
      name = `${base}_${n}`;
      relPath = `${name}.vfx.json`;
    }
    const obj = createVfxFile("blank", { name });
    await fsClient.writeFile(relPath, obj);
    await refreshTree();
    tabs.openTab(relPath, obj);
    showToast(`已自动新建 ${relPath}`);
    return tabs.activeTab;
  })().catch(err => {
    showToast(`创建特效文件失败：${err.message}`);
    return null;
  }).finally(() => {
    ensuringTabPromise = null;
  });
  return ensuringTabPromise;
}

const canvas = new GraphCanvas({
  getRegistry: () => registry,
  getCustomShapes: () => customShapes,
  getRuntime: id => getRuntime(id),
  onVisibleMiniNodes: nodeIds => {
    const store = tabs.activeTab?.store;
    if (store && nodeIds?.length) bakeMiniNodeIds(store, nodeIds, { sync: false });
  },
  onEnsureStore: async () => (await ensureActiveTab())?.store || null,
  onOpenCurveEditor: layerId => {
    void loadCurveEditorModal().then(m => {
      m.setStore(tabs.activeTab?.store || null);
      m.open(layerId);
    }).catch(err => showToast(`加载曲线编辑器失败：${err?.message || err}`));
  },
  onOpenSketchModal: opts => {
    void loadSketchShapeModal().then(m => m.open(opts)).catch(err => showToast(`加载曲线画板失败：${err?.message || err}`));
  },
  onCanvasContextMenu: async (cx, cy, wpos) => {
    const tab = await ensureActiveTab();
    if (!tab) return;
    try {
      const pop = await loadGenPopover();
      pop.open(cx, cy, wpos);
    } catch (err) {
      showToast(`加载 AI 生成面板失败：${err?.message || err}`);
    }
  },
  onAiEditAsset: (cx, cy, asset) => {
    const mf = generatedManifest.find(g => g.kind === asset.kind && g.id === asset.id);
    void loadGenPopover().then(pop => {
      pop.openEdit(cx, cy, { ...asset, hasBackup: Boolean(mf?.hasBackup) });
    }).catch(err => showToast(`加载 AI 生成面板失败：${err?.message || err}`));
  },
  onToast: showToast
});

// @section collect_tree_paths | 递归收集项目目录树中的全部已有文件路径集合
function collectTreePaths(items, out = new Set()) {
  for (const item of items || []) {
    if (item?.type === "folder") collectTreePaths(item.children, out);
    else if (item?.path) out.add(item.path);
  }
  return out;
}

// @section apply_generated_result | 应用文生特效结果并热加载节点至当前画布
async function applyGeneratedResult(res, worldPos = null) {
  if (res?.customPalette?.id && Array.isArray(res.customPalette.colors) && res.customPalette.colors.length === 7) {
    const pal = res.customPalette;
    customPalettes = [pal, ...customPalettes.filter(p => p.id !== pal.id)];
    rebuildRegistry();
    sidebar.setData({ registry });
  }

  // Full VFX graph synthesis in browser mode (targetKind: "vfx" | "graph")
  if (res?.isJson && (res.targetKind === "vfx" || res.targetKind === "graph") && res.file) {
    const existing = collectTreePaths(await fsClient.fetchTree());
    const base = safeFileBase(res.file.name || "ai_vfx");
    let relPath = `ai/${base}.vfx.json`;
    for (let n = 2; existing.has(relPath); n++) relPath = `ai/${base}_${n}.vfx.json`;
    await fsClient.writeFile(relPath, res.file);
    await refreshTree();
    tabs.openTab(relPath, res.file);
    playing = true;
    stagePanel.syncMeta();
    showToast(res.summary || `已合成特效工程「${res.file.name}」并打开`);
    return;
  }

  const tab = tabs.activeTab || await ensureActiveTab();
  const x = Math.round((worldPos?.x ?? (180 + ((tab?.store.nodes.length || 0) % 4) * 52)) - 40);
  const y = Math.round((worldPos?.y ?? (120 + Math.floor((tab?.store.nodes.length || 0) / 4) * 64)) - 20);

  if (res.isJson) {
    if (res.targetKind === "palette") {
      const pal = res.data;
      customPalettes = [pal, ...customPalettes.filter(p => p.id !== pal.id)];
      rebuildRegistry();
      sidebar.setData({ registry });
      fsClient.saveCatalog({ hidden: [...sidebar.hiddenNodes], customPalettes }).catch(() => {});
      if (tab) tab.store.spawnNode("palette", pal.id, x, y, registry, customShapes);
      showToast(`已生成 7 阶色板「${pal.name}」并加入节点库`);
      return;
    }
    if (res.targetKind === "projectile_cfg" && tab) {
      const d = res.data || {};
      const node = tab.store.spawnNode("projectile", d.shape || "orb", x, y, registry, customShapes);
      if (node) {
        Object.assign(node.data, d);
        tab.store.emit("graph");
      }
      showToast(`已生成投射物「${d.name || "AI 投射物"}」`);
      return;
    }
    if (res.targetKind === "emitter_cfg" && tab) {
      const d = res.data || {};
      const node = tab.store.spawnNode("emitter", d.pattern || "orbit", x, y, registry, customShapes);
      if (node) {
        Object.assign(node.data, d);
        tab.store.emit("graph");
      }
      showToast(`已生成循环状态「${d.name || "AI 循环"}」`);
      return;
    }
    // Browser declarative multi-curve custom shape from SketchShapeModal
    if (res.browserDeclarative && res.shape) {
      customShapes = await fsClient.fetchShapes().catch(() => [res.shape, ...customShapes.filter(s => s.id !== res.shape.id)]);
      sidebar.setData({ customShapes, registry });
      if (tab && !res.edited) {
        tab.store.spawnNode("custom_shape", res.shape, x, y, registry, customShapes);
      }
      canvas.rebuildNodes();
      rebakeActiveFile(false);
      showToast(res.summary || `已合成自定义形态「${res.shape.name}」并加入画布`);
      return;
    }
    // Browser declarative body / texture / trait / element recommendation + derived palette
    if (res.browserDeclarative && res.recommendedAsset) {
      if (tab && !res.edited) {
        const spawnKind = res.recommendedAsset.type === "texture" ? "ribbon" : res.recommendedAsset.type;
        tab.store.spawnNode(spawnKind, res.recommendedAsset.id, x, y, registry, customShapes);
      }
      canvas.rebuildNodes();
      rebakeActiveFile(false);
      showToast(res.summary || `已合成「${res.entry?.name || res.recommendedAsset.name}」并加入画布`);
      return;
    }
    return;
  }

  // JS ESM plugin hot-load path (body / texture / trait / element)
  const entry = res.entry;
  const asset = await hotLoadGeneratedEntry(entry);
  if (!asset) {
    throw new Error("生成的 ESM 模块热加载失败");
  }
  generatedManifest = [entry, ...generatedManifest.filter(g => !(g.kind === entry.kind && g.id === entry.id))];
  loadedGenAssets = [asset, ...loadedGenAssets.filter(a => !(a.type === asset.type && a.id === asset.id))];
  rebuildRegistry();
  sidebar.setData({ registry });

  if (tab && !res.edited) {
    const spawnKind = entry.kind === "texture" ? "ribbon" : entry.kind;
    tab.store.spawnNode(spawnKind, asset.id, x, y, registry, customShapes);
  }
  canvas.rebuildNodes();
  rebakeActiveFile(false);
  const timingTag = res.timing
    ? `（模型 ${(res.timing.llmMs / 1000).toFixed(1)}s · 沙箱 ${Math.max(1, Math.round(res.timing.sandboxMs))}ms）`
    : "";
  if (res.reverted) {
    showToast(`已回退「${asset.name}」至上一版本`);
  } else if (res.edited) {
    const locTag = res.locatedSections?.length ? `（定位 ${res.locatedSections.slice(0, 3).join(", ")}）` : "";
    showToast(`已精准局部更新「${asset.name}」${locTag}${timingTag}`);
  } else {
    showToast(`已生成「${asset.name}」并加入节点库与画布${timingTag}`);
  }
}

// @section update_ai_topbar_badge | 刷新顶栏 AI 通道连通性状态徽章文案
function updateAiTopbarBadge(cfg) {
  const btn = document.getElementById("btn-ai-config");
  const dot = document.getElementById("ai-cfg-dot");
  const lbl = document.getElementById("ai-cfg-label");
  if (!btn || !dot || !lbl) return;
  const info = formatAiButtonBadgeLite(cfg);
  lbl.textContent = info.text;
  btn.title = info.title;
  dot.classList.toggle("ready", info.ready);
  dot.classList.toggle("warn", !info.ready);
}

let _aiConfigModal = null;
let _aiConfigModalPromise = null;
// @section load_ai_config_modal | 按需惰性加载并实例化 AI 通道配置弹窗
async function loadAiConfigModal() {
  if (_aiConfigModal) return _aiConfigModal;
  if (!_aiConfigModalPromise) {
    _aiConfigModalPromise = import("./ai-config-modal.js").then(({ AiConfigModal }) => {
      _aiConfigModal = new AiConfigModal({
        fsClient,
        onConfigChanged: updateAiTopbarBadge,
        onToast: showToast
      });
      return _aiConfigModal;
    }).catch(err => {
      _aiConfigModalPromise = null;
      throw err;
    });
  }
  return _aiConfigModalPromise;
}

document.getElementById("btn-ai-config")?.addEventListener("click", () => {
  void loadAiConfigModal().then(m => m.open()).catch(err => showToast(`加载 AI 配置失败：${err?.message || err}`));
});

let _genPopover = null;
let _genPopoverPromise = null;
// @section load_gen_popover | 按需惰性加载并实例化文生特效浮动面板
async function loadGenPopover() {
  if (_genPopover) return _genPopover;
  if (!_genPopoverPromise) {
    _genPopoverPromise = import("./gen-popover.js").then(({ GenPopover }) => {
      _genPopover = new GenPopover({
        fsClient,
        onGenerated: applyGeneratedResult,
        onOpenAiSettings: () => {
          void loadAiConfigModal().then(m => m.open()).catch(err => showToast(`加载 AI 配置失败：${err?.message || err}`));
        },
        onToast: showToast
      });
      return _genPopover;
    }).catch(err => {
      _genPopoverPromise = null;
      throw err;
    });
  }
  return _genPopoverPromise;
}

let _paletteModal = null;
let _paletteModalPromise = null;
// @section load_palette_modal | 按需惰性加载并实例化自定义七阶色板编辑器弹窗
async function loadPaletteModal() {
  if (_paletteModal) return _paletteModal;
  if (!_paletteModalPromise) {
    _paletteModalPromise = import("./palette-modal.js").then(({ PaletteModal }) => {
      _paletteModal = new PaletteModal({
        getRegistry: () => registry,
        async onSave(pal) {
          const idx = customPalettes.findIndex(p => p.id === pal.id);
          if (idx >= 0) customPalettes[idx] = pal;
          else customPalettes.unshift(pal);
          rebuildRegistry();
          sidebar.setData({ registry });
          canvas.rebuildNodes();
          rebakeActiveFile(false);
          try {
            await fsClient.saveCatalog({ hidden: [...sidebar.hiddenNodes], customPalettes });
            showToast(`已保存自定义色板「${pal.name}」`);
          } catch (err) {
            showToast(`保存色板失败：${err.message}`);
          }
        },
        onToast: showToast
      });
      return _paletteModal;
    }).catch(err => {
      _paletteModalPromise = null;
      throw err;
    });
  }
  return _paletteModalPromise;
}

let _remixModal = null;
let _remixModalPromise = null;
// @section load_remix_modal | 按需惰性加载并实例化程序化变体矩阵弹窗
async function loadRemixModal() {
  if (_remixModal) return _remixModal;
  if (!_remixModalPromise) {
    _remixModalPromise = import("./remix-modal.js").then(({ RemixModal }) => {
      _remixModal = new RemixModal({
        getStore: () => tabs.activeTab?.store || null,
        getRegistry: () => registry,
        getPreferredPeakFrame: () => stagePanel.getLastInspection()?.visual?.peakFrame ?? null,
        onApplyVariant(variantFile, item) {
          const store = tabs.activeTab?.store;
          if (!store) return;
          store.pushHistory();
          store.file.graph = structuredClone(variantFile.graph);
          if (Array.isArray(variantFile.elements)) store.file.elements = [...variantFile.elements];
          store.emit("graph");
          showToast(`已应用变体（${item?.label || "变体"} · 可 Cmd/Ctrl+Z 撤销）`);
        },
        async onSaveAsVariant(variantFile, idx) {
          const activePath = tabs.activePath || "";
          const dir = activePath.includes("/") ? activePath.split("/").slice(0, -1).join("/") : "";
          const baseName = safeFileBase(tabs.activeTab?.store?.file?.name || "vfx");
          const existing = new Set();
          const collectPaths = items => {
            for (const it of items || []) {
              if (it?.type === "folder") collectPaths(it.children);
              else if (it?.path) existing.add(it.path);
            }
          };
          collectPaths(await fsClient.fetchTree());
          let suffix = idx;
          let relPath = joinRel(dir, `${baseName}_变体${suffix}.vfx.json`);
          while (existing.has(relPath)) {
            suffix++;
            relPath = joinRel(dir, `${baseName}_变体${suffix}.vfx.json`);
          }
          const clone = structuredClone(variantFile);
          clone.id = makeFileId();
          clone.name = `${tabs.activeTab?.store?.file?.name || "特效"}_变体${suffix}`;
          clone.meta = {
            ...(clone.meta || {}),
            source: "user",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          };
          await fsClient.writeFile(relPath, clone);
          await refreshTree();
          tabs.openTab(relPath, clone);
          showToast(`已另存变体至 ${relPath}`);
        },
        onToast: showToast
      });
      return _remixModal;
    }).catch(err => {
      _remixModalPromise = null;
      throw err;
    });
  }
  return _remixModalPromise;
}

let _sketchModal = null;
let _sketchModalPromise = null;
// @section load_sketch_shape_modal | 按需惰性加载并实例化多曲线分镜形态画板弹窗
async function loadSketchShapeModal() {
  if (_sketchModal) return _sketchModal;
  if (!_sketchModalPromise) {
    _sketchModalPromise = import("./sketch-shape-modal.js").then(({ SketchShapeModal }) => {
      _sketchModal = new SketchShapeModal({
        getRegistry: () => registry,
        fsClient,
        onOpenAiSettings: () => {
          void loadAiConfigModal().then(m => m.open()).catch(err => showToast(`加载 AI 配置失败：${err?.message || err}`));
        },
        onGeneratedBody: async res => applyGeneratedResult(res, null),
        async onAuditionBody(assetOrId, frameCount = 24, fps = 24) {
          try {
            const isCustom = typeof assetOrId === "object" && assetOrId?.kind === "custom_shape";
            const bodyId = typeof assetOrId === "string" ? assetOrId : assetOrId?.id;
            const layer = isCustom
              ? {
                  id: "sk_custom_shape",
                  kind: "custom_shape",
                  hidden: false,
                  seed: 501,
                  paletteId: assetOrId.paletteId || "mono",
                  curves: assetOrId.shape?.curves || [],
                  traits: []
                }
              : {
                  id: "sk_body",
                  kind: "body",
                  bodyId,
                  hidden: false,
                  seed: 501,
                  paletteId: "mono",
                  traits: []
                };
            const proj = {
              id: "sk_audition",
              name: (typeof assetOrId === "object" ? assetOrId?.name : bodyId) || "audition",
              stage: { width: 128, height: 128 },
              clip: { frameCount, fps },
              layers: [layer]
            };
            const render = renderClip(proj, registry);
            const { bakeClipAudio } = await loadClipAudio();
            const baked = bakeClipAudio(render, proj, registry);
            if (baked?.wetL?.length) {
              playStereoBuffer(baked.wetL, baked.wetR, { userGesture: true });
            } else {
              showToast("当前主体无音频数据");
            }
          } catch (err) {
            showToast(`音效试听失败：${err.message}`);
          }
        },
        async onSavePreset(shapePayload, boundNodeId) {
          try {
            const res = await fsClient.saveShape(shapePayload);
            customShapes = res.shapes || [];
            sidebar.setData({ customShapes });
            const saved = res.shape;
            if (boundNodeId && tabs.activeTab) {
              const node = tabs.activeTab.store.getNode(boundNodeId);
              if (node && node.type === "custom_shape") {
                tabs.activeTab.store.pushHistory();
                node.data = {
                  ...node.data,
                  shapeId: saved.id,
                  name: saved.name,
                  fps: saved.fps,
                  frameCount: saved.frameCount,
                  curves: structuredClone(saved.curves)
                };
                tabs.activeTab.store.emit("graph");
              }
            } else if (tabs.activeTab) {
              const tab = tabs.activeTab;
              const x = 140 + (tab.store.nodes.length % 4) * 56;
              const y = 100 + Math.floor(tab.store.nodes.length / 4) * 70;
              tab.store.spawnNode("custom_shape", saved, x, y, registry, customShapes);
            }
            showToast(`已保存自定义形态「${saved.name}」至节点库`);
          } catch (err) {
            showToast(`保存自定义形态失败：${err.message}`);
          }
        },
        async onExportSkillRequest(payload) {
          try {
            const res = await fsClient.exportSketchRequest(payload);
            const summary = [
              `请使用 craft-pixel-vfx-composable Skill，基于以下多曲线画板数据与备注生成高精度像素特效主体「${payload.name}」：`,
              `任务包文件：${res.relPath}`,
              `帧率：${payload.fps} fps，总帧数：${payload.frameCount}`,
              ...payload.curves.map(c =>
                `- 曲线 #${c.index} (${c.mode}, 第${c.frameStart}-${c.frameEnd}帧, 峰帧${c.peakFrame}, 预设笔触:${c.brushId}): ${c.note || "无备注"}`
              )
            ].join("\n");
            navigator.clipboard?.writeText(summary).catch(() => {});
            showToast(
              res.downloaded && res.filename
                ? `已下载多曲线任务包 ${res.filename}（提示词已复制）`
                : `已导出 Skill 任务包至 ${res.relPath}（提示词已复制）`
            );
          } catch (err) {
            showToast(`导出任务包失败：${err.message}`);
          }
        },
        onToast: showToast
      });
      return _sketchModal;
    }).catch(err => {
      _sketchModalPromise = null;
      throw err;
    });
  }
  return _sketchModalPromise;
}

let _curveModal = null;
let _curveModalPromise = null;

let _templateModal = null;
let _templateModalPromise = null;
// @section load_template_browser_modal | 按需惰性加载并实例化 2600+ 内置特效模板浏览器弹窗
async function loadTemplateBrowserModal() {
  if (_templateModal) return _templateModal;
  if (!_templateModalPromise) {
    _templateModalPromise = import("./template-browser-modal.js").then(({ TemplateBrowserModal }) => {
      _templateModal = new TemplateBrowserModal({
        fsClient,
        getRegistry: () => registry,
        onCreateFromTemplate: (folderPath, tpl) => sidebar.callbacks.onCreateFromTemplate(folderPath, tpl),
        onReplaceActiveTab: async tpl => {
          const targetId = tpl?.id || tpl?.fileName || tpl?.dataId;
          if (!targetId) return;
          await loadTemplateByFile(targetId, { target: "active_tab", autoplay: true });
          showToast(`已替换当前标签页为模板「${tpl.name || targetId}」`);
        },
        onToast: showToast
      });
      return _templateModal;
    }).catch(err => {
      _templateModalPromise = null;
      throw err;
    });
  }
  return _templateModalPromise;
}
// @section load_curve_editor_modal | 按需惰性加载并实例化贝塞尔曲线精细编辑弹窗
async function loadCurveEditorModal() {
  if (_curveModal) return _curveModal;
  if (!_curveModalPromise) {
    _curveModalPromise = import("./curve-editor-modal.js").then(({ CurveEditorModal }) => {
      _curveModal = new CurveEditorModal(tabs.activeTab?.store || null, {
        getRegistry: () => registry,
        getRuntime: id => getRuntime(id),
        isPlaying: () => playing,
        setPlaying: v => { playing = v; },
        togglePlaying: () => { playing = !playing; },
        onLayerChanged: (_pid, full) => {
          const tab = tabs.activeTab;
          if (!tab) return;
          if (!full && (tab.store.file.pipeline === "pixel" || tab.store.file.pipeline === "mc3d")) {
            // Copy-on-write single-frame preview so cached BakePool buffers stay immutable
            const rt = getRuntime("__file_stage__");
            if (rt?.render && rt.render.frameCount > 0) {
              const compiled = compileFile(tab.store.file, registry);
              const renderProject = toRenderProject(compiled);
              const f = clamp(rt.frame, 0, rt.render.frameCount - 1);
              const nextFrames = rt.render.frames.slice();
              nextFrames[f] = renderClipFrame(renderProject, registry, f);
              rt.render = { ...rt.render, frames: nextFrames };
              rt.version++;
              rt.frameCache.clear();
            }
          } else {
            rebakeActiveFile(false);
            tab.store.emit("wires");
          }
        },
        onAudition: () => auditionCurrentFile(),
        onToast: showToast
      });
      return _curveModal;
    }).catch(err => {
      _curveModalPromise = null;
      throw err;
    });
  }
  return _curveModalPromise;
}

// @section get_stage_playback_meta | 获取当前舞台含三维场景回退的有效总帧数与帧率
function getStagePlaybackMeta() {
  const rt = getRuntime("__file_stage__");
  const frameCount = rt?.render?.frameCount || stagePanel?.mc3dScene?.frameCount || 0;
  const fps = rt?.render?.fps || stagePanel?.mc3dScene?.fps || 24;
  return { rt, frameCount, fps };
}

// @section stage_playback_helpers | 统一处理舞台播放暂停变速往返与逐帧步进控制
function toggleStagePlay() {
  playing = !playing;
  if (playing) {
    const { rt, frameCount } = getStagePlaybackMeta();
    if (rt) {
      rt.dir = 1;
      if (frameCount > 0 && rt.frame >= frameCount - 1) rt.frame = 0;
    }
    auditionCurrentFile();
  } else {
    stopActiveAudio();
  }
  stagePanel.syncMeta();
}

// @section step_stage_frame | 暂停播放并将当前舞台精确步进指定帧数
function stepStageFrame(delta) {
  let { rt, frameCount } = getStagePlaybackMeta();
  if (!frameCount) return;
  if (!rt) {
    rt = { frame: 0, acc: 0, dir: 1, version: 0, frameCache: new Map(), charFrames: [] };
    runtimes.set("__file_stage__", rt);
  }
  playing = false;
  stopActiveAudio();
  rt.frame = ((rt.frame + delta) % frameCount + frameCount) % frameCount;
  rt.acc = 0;
  stagePanel.syncMeta();
}

// @section set_stage_speed | 更新舞台播放倍速并实时同步当前音频重采样速率
function setStageSpeed(rate) {
  const safe = clamp(Number.isFinite(rate) ? rate : 1, 0.25, 2);
  playbackSpeed = safe;
  if (activeAudioSrc) {
    try { activeAudioSrc.playbackRate.value = playbackSpeed; } catch {}
  }
  stagePanel.syncMeta();
}

const stagePanel = new StagePanel({
  el: document.getElementById("stage-panel"),
  cb: {
    getStore: () => tabs.activeTab?.store || null,
    getFileRuntime: () => getRuntime("__file_stage__"),
    isPlaying: () => playing,
    isMuted: () => muted,
    isPingPong: () => pingPong,
    getSpeed: () => playbackSpeed,
    onTogglePlay: () => toggleStagePlay(),
    onStepFrame: delta => stepStageFrame(delta),
    onSetSpeed: rate => setStageSpeed(rate),
    onTogglePingPong: () => {
      pingPong = !pingPong;
      const rt = getRuntime("__file_stage__");
      if (rt) rt.dir = 1;
      showToast(pingPong ? "已开启 Ping-Pong 往返播放" : "已切换为正序循环播放");
    },
    onToggleMute: () => {
      muted = !muted;
      if (muted) stopActiveAudio();
      else if (playing) auditionCurrentFile();
    },
    onPlayAudio: () => auditionCurrentFile(),
    onToast: msg => showToast(msg),
    onExportMc3d: () => exportCurrentMc3d(),
    onExportPng: () => exportCurrentPng(),
    onExportWav: () => exportCurrentWav(),
    onExportMp4: () => exportCurrentMp4(),
    onExportFormat: fmt => exportCurrentFormat(fmt)
  }
});

// @section join_rel | 拼接项目目录与子路径为相对路径
function joinRel(folderPath, name) {
  return folderPath ? `${folderPath}/${name}` : name;
}

let openFileSeq = 0;

const sidebar = new SidebarController({
  treeEl: document.getElementById("ft-tree"),
  searchEl: document.getElementById("ft-search"),
  libSearchEl: document.getElementById("lib-search"),
  libListEl: document.getElementById("lib-list"),
  ctxMenuEl: document.getElementById("ft-ctx-menu"),
  registry,
  isBrowserMode: () => fsClient.isBrowserMode,
  callbacks: {
    async onOpenFile(relPath) {
      const reqId = ++openFileSeq;
      const existing = tabs.getTab(relPath);
      if (existing) { tabs.switchTab(relPath); return; }
      try {
        const data = await fsClient.readFile(relPath);
        if (reqId !== openFileSeq) return;
        tabs.openTab(relPath, data);
      } catch (err) {
        if (reqId === openFileSeq) showToast(`打开失败：${err.message}`);
      }
    },
    async onCreateBlank(folderPath, preset = "curve") {
      const defaultName = preset === "blank" ? "空白特效" : "新建特效";
      const name = window.prompt("新建特效名称：", defaultName);
      if (!name || !name.trim()) return;
      const safe = name.trim().replace(/[\\/:*?"<>|]/g, "_");
      const relPath = joinRel(folderPath, `${safe}.vfx.json`);
      const obj = createVfxFile(preset, { name: name.trim() });
      try {
        await fsClient.writeFile(relPath, obj);
        await refreshTree();
        tabs.openTab(relPath, obj);
        showToast(`已创建 ${safe}.vfx.json`);
      } catch (err) {
        showToast(`创建失败：${err.message}`);
      }
    },
    async onOpenTemplateBrowser(folderPath = "") {
      try {
        const modal = await loadTemplateBrowserModal();
        await modal.open(folderPath);
      } catch (err) {
        showToast(`打开模板库失败：${err?.message || err}`);
      }
    },
    async onCreateFromTemplate(folderPath, tpl) {
      const name = window.prompt(`从模板「${tpl.name}」新建特效：`, tpl.name);
      if (!name || !name.trim()) return;
      const safe = name.trim().replace(/[\\/:*?"<>|]/g, "_");
      const relPath = joinRel(folderPath, `${safe}.vfx.json`);
      let rawData = tpl?.data || null;
      if (!rawData) {
        const loaded = await fsClient.fetchTemplate(tpl.id || tpl.fileName || tpl.dataId).catch(() => null);
        rawData = loaded?.data || null;
      }
      if (!rawData) {
        showToast(`创建失败：未能加载模板「${tpl.name || tpl.id}」`);
        return;
      }
      const obj = structuredClone(rawData);
      obj.id = makeFileId();
      obj.name = name.trim();
      obj.meta = { ...(obj.meta || {}), source: "user", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      try {
        await fsClient.writeFile(relPath, obj);
        await refreshTree();
        tabs.openTab(relPath, obj);
        showToast(`已从模板创建 ${safe}.vfx.json`);
      } catch (err) {
        showToast(`创建失败：${err.message}`);
      }
    },
    async onCreateFolder(folderPath) {
      const name = window.prompt("新建目录名称：", "角色技能");
      if (!name || !name.trim()) return;
      const safe = name.trim().replace(/[\\/:*?"<>|]/g, "_");
      try {
        await fsClient.mkdir(joinRel(folderPath, safe));
        await refreshTree();
        showToast(`已创建目录 ${safe}`);
      } catch (err) {
        showToast(`创建目录失败：${err.message}`);
      }
    },
    async onDuplicateFile(itemOrPath) {
      const relPath = typeof itemOrPath === "string" ? itemOrPath : itemOrPath?.path;
      if (!relPath) return;
      try {
        const data = await fsClient.readFile(relPath);
        const dir = relPath.includes("/") ? relPath.split("/").slice(0, -1).join("/") : "";
        const base = data.name || relPath.split("/").pop().replace(/\.vfx\.json$/, "");
        const copyName = `${base}_副本`;
        const copyPath = joinRel(dir, `${copyName}.vfx.json`);
        const clone = structuredClone(data);
        clone.id = makeFileId();
        clone.name = copyName;
        await fsClient.writeFile(copyPath, clone);
        await refreshTree();
        tabs.openTab(copyPath, clone);
      } catch (err) {
        showToast(`复制失败：${err.message}`);
      }
    },
    async onRenameEntry(item) {
      const oldBase = item.type === "file" ? item.fileName.replace(/\.vfx\.json$/, "") : item.name;
      const next = window.prompt("重命名为：", oldBase);
      if (!next || !next.trim() || next.trim() === oldBase) return;
      const safe = next.trim().replace(/[\\/:*?"<>|]/g, "_");
      const parent = item.path.includes("/") ? item.path.split("/").slice(0, -1).join("/") : "";
      const newPath = joinRel(parent, item.type === "file" ? `${safe}.vfx.json` : safe);
      try {
        fsClient.cancelSave(item.path);
        if (item.type === "folder") fsClient.cancelSavesUnder(item.path);
        await fsClient.move(item.path, newPath);
        if (item.type === "file") {
          const tab = tabs.getTab(item.path);
          if (tab) {
            tab.store.file.name = next.trim();
            tabs.renamePath(item.path, newPath, tab.store.file);
            await fsClient.saveNow(newPath, tab.store.file);
          }
        } else if (item.type === "folder") {
          tabs.renamePrefix(item.path, newPath);
          if (tabs.activePath) sidebar.setActiveFile(tabs.activePath);
        }
        await refreshTree();
        showToast(`已重命名为 ${safe}`);
      } catch (err) {
        showToast(`重命名失败：${err.message}`);
      }
    },
    async onDeleteEntry(item) {
      const scope = fsClient.isBrowserMode ? "浏览器工作区中的该条目" : "磁盘文件";
      if (!window.confirm(`确定删除「${item.name}」吗？${scope}将被永久移除。`)) return;
      try {
        await fsClient.remove(item.path);
        if (item.type === "file") tabs.closeTab(item.path, true);
        else if (item.type === "folder") tabs.closeTabsUnder(item.path);
        await refreshTree();
        showToast(`已删除 ${item.name}`);
      } catch (err) {
        showToast(`删除失败：${err.message}`);
      }
    },
    async onMoveEntry(srcPath, targetFolder) {
      const base = srcPath.split("/").pop();
      const dstPath = joinRel(targetFolder, base);
      if (srcPath === dstPath) return;
      try {
        const affectedTabs = tabs.tabs.filter(t =>
          t.dirty && (t.path === srcPath || (!srcPath.endsWith(".vfx.json") && t.path.startsWith(`${srcPath}/`)))
        );
        for (const dirtyTab of affectedTabs) {
          await fsClient.saveNow(dirtyTab.path, dirtyTab.store.file);
        }
        fsClient.cancelSave(srcPath);
        if (!srcPath.endsWith(".vfx.json")) fsClient.cancelSavesUnder(srcPath);
        await fsClient.move(srcPath, dstPath);
        if (srcPath.endsWith(".vfx.json") && tabs.getTab(srcPath)) {
          const updated = await fsClient.readFile(dstPath);
          tabs.renamePath(srcPath, dstPath, updated);
          if (tabs.activePath === dstPath) {
            canvas.rebuildNodes();
            sidebar.setActiveFile(dstPath);
            stagePanel.syncMeta();
          }
        } else if (!srcPath.endsWith(".vfx.json")) {
          tabs.renamePrefix(srcPath, dstPath);
          if (tabs.activePath) sidebar.setActiveFile(tabs.activePath);
        }
        await refreshTree();
        showToast("已移动");
      } catch (err) {
        showToast(`移动失败：${err.message}`);
      }
    },
    async onExportFileJson(item) {
      if (!item?.path) return;
      try {
        const openTab = tabs.getTab(item.path);
        const data = openTab ? openTab.store.file : await fsClient.readFile(item.path);
        const filename = `${safeFileBase(data?.name || item.name)}.vfx.json`;
        downloadBlob(new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" }), filename);
        showToast(`已导出 ${filename}`);
      } catch (err) {
        showToast(`导出 JSON 失败：${err.message}`);
      }
    },
    onCopyPath(relPath) {
      const full = fsClient.isBrowserMode ? relPath : `vfx-studio/projects/${relPath}`;
      navigator.clipboard?.writeText(full).catch(() => {});
      showToast(`已复制路径：${full}`);
    },
    async onSpawnAsset(kind, assetId) {
      const tab = await ensureActiveTab();
      if (!tab) return;
      if (!tab.store.canSpawn(kind)) {
        showToast(`无法添加该节点 (${kind})`);
        return;
      }
      const x = 120 + (tab.store.nodes.length % 4) * 56;
      const y = 100 + Math.floor(tab.store.nodes.length / 4) * 70;
      tab.store.spawnNode(kind, assetId, x, y, registry, customShapes);
    },
    onOpenSketchModal(opts) {
      void loadSketchShapeModal().then(m => m.open(opts || {})).catch(err => showToast(`加载曲线画板失败：${err?.message || err}`));
    },
    onOpenPaletteModal(existingPal) {
      void loadPaletteModal().then(m => m.open(existingPal || null)).catch(err => showToast(`加载色板编辑器失败：${err?.message || err}`));
    },
    onAiEditAsset(cx, cy, asset) {
      const mf = generatedManifest.find(g => g.kind === asset.kind && g.id === asset.id);
      void loadGenPopover().then(pop => {
        pop.openEdit(cx, cy, { ...asset, hasBackup: Boolean(mf?.hasBackup) });
      }).catch(err => showToast(`加载 AI 生成面板失败：${err?.message || err}`));
    },
    async onDeleteCustomShape(shape) {
      if (!window.confirm(`确定永久删除自定义形态「${shape.name}」吗？`)) return;
      try {
        customShapes = await fsClient.deleteShape(shape.id);
        sidebar.setData({ customShapes });
        showToast(`已删除自定义形态「${shape.name}」`);
      } catch (err) {
        showToast(`删除失败：${err.message}`);
      }
    },
    async onDeleteCustomPalette(pal) {
      if (!window.confirm(`确定永久删除自定义色板「${pal.name}」吗？`)) return;
      customPalettes = customPalettes.filter(p => p.id !== pal.id);
      rebuildRegistry();
      sidebar.setData({ registry });
      canvas.rebuildNodes();
      rebakeActiveFile(false);
      try {
        await fsClient.saveCatalog({ hidden: [...sidebar.hiddenNodes], customPalettes });
        showToast(`已删除自定义色板「${pal.name}」`);
      } catch (err) {
        showToast(`删除色板失败：${err.message}`);
      }
    },
    async onDeleteGeneratedAsset(kind, id, name) {
      if (!window.confirm(`确定永久删除 AI 生成节点「${name}」吗？`)) return;
      try {
        generatedManifest = await fsClient.deleteGeneratedAsset(kind, id);
        loadedGenAssets = loadedGenAssets.filter(a => !(a.type === kind && a.id === id));
        rebuildRegistry();
        sidebar.setData({ registry });
        canvas.rebuildNodes();
        rebakeActiveFile(false);
        showToast(`已删除 AI 节点「${name}」`);
      } catch (err) {
        showToast(`删除失败：${err.message}`);
      }
    },
    async onDeleteCatalogNode(kind, assetId, name) {
      if (!window.confirm(`确定从节点库删除「${name}」吗？（已有工程不受影响，随时可在底部恢复）`)) return;
      sidebar.hiddenNodes.add(`${kind}:${assetId}`);
      sidebar.renderLibrary();
      try {
        await fsClient.saveCatalog({ hidden: [...sidebar.hiddenNodes], customPalettes });
        showToast(`已从节点库删除「${name}」`);
      } catch (err) {
        showToast(`保存节点库配置失败：${err.message}`);
      }
    },
    async onRestoreCatalogNodes() {
      sidebar.hiddenNodes.clear();
      sidebar.renderLibrary();
      try {
        await fsClient.saveCatalog({ hidden: [], customPalettes });
        showToast("已恢复全部节点");
      } catch (err) {
        showToast(`恢复失败：${err.message}`);
      }
    }
  }
});

// =========================================================================
// TAB BAR, AUDIO, EXPORTS & TOOLBAR
// =========================================================================
const tabBarEl = document.getElementById("tab-bar");
// @section render_tab_bar | 渲染顶部多工程打开标签栏与关闭交互
function renderTabBar() {
  tabBarEl.innerHTML = "";
  for (const t of tabs.tabs) {
    const el = document.createElement("div");
    el.className = `file-tab ${t.path === tabs.activePath ? "active" : ""}`;
    el.innerHTML = `
      ${t.dirty ? `<span class="tab-dirty" title="未保存"></span>` : ""}
      <span>${esc(t.store.file.name)}</span>
      <button type="button" class="tab-close" title="关闭标签" aria-label="关闭标签">×</button>
    `;
    el.addEventListener("click", e => {
      if (e.target.classList.contains("tab-close")) {
        tabs.closeTab(t.path);
        return;
      }
      tabs.switchTab(t.path);
    });
    tabBarEl.appendChild(el);
  }
}

// @section update_undo_redo_buttons | 同步顶栏撤销与重做按钮的可用状态
function updateUndoRedoButtons() {
  const s = tabs.activeTab?.store;
  document.getElementById("btn-undo").disabled = !s?.canUndo;
  document.getElementById("btn-redo").disabled = !s?.canRedo;
}

// @section audition_current_file | 试听当前打开特效已烘焙的立体声音效
function auditionCurrentFile() {
  const tab = tabs.activeTab;
  if (!tab) return;
  const rt = getRuntime("__file_stage__");
  if (rt?.baked) playStereoBuffer(rt.baked.wetL, rt.baked.wetR, { userGesture: true });
}

// @section download_blob | 触发浏览器本地文件下载并延迟回收对象 URL
function downloadBlob(blob, filename) {
  if (!blob) return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

// @section safe_file_base | 将工程名称清洗为跨平台安全导出文件前缀
function safeFileBase(name) {
  return (String(name || "vfx").replace(/[\\/:*?"<>|\s]+/g, "_").replace(/^_+|_+$/g, "") || "vfx");
}

// @section encode_wav_blob | 将双声道浮点采样编码为 16-bit PCM WAV 二进制
function encodeWavBlob(L, R) {
  const n = L.length, bytes = n * 4, buf = new ArrayBuffer(44 + bytes), dv = new DataView(buf);
  const ws = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  ws(0, "RIFF"); dv.setUint32(4, 36 + bytes, true); ws(8, "WAVE"); ws(12, "fmt ");
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 2, true);
  dv.setUint32(24, SR, true); dv.setUint32(28, SR * 4, true); dv.setUint16(32, 4, true); dv.setUint16(34, 16, true);
  ws(36, "data"); dv.setUint32(40, bytes, true);
  for (let i = 0, o = 44; i < n; i++, o += 4) {
    const sl = clamp(L[i], -1, 1), sr0 = clamp(R[i], -1, 1);
    dv.setInt16(o, sl < 0 ? sl * 32768 : sl * 32767, true);
    dv.setInt16(o + 2, sr0 < 0 ? sr0 * 32768 : sr0 * 32767, true);
  }
  return new Blob([buf], { type: "audio/wav" });
}

// @section export_current_wav | 导出当前特效的立体声同步 WAV 音频文件
function exportCurrentWav() {
  const tab = tabs.activeTab;
  if (!tab) return;
  const base = safeFileBase(tab.store.file.name);
  const rt = getRuntime("__file_stage__");
  if (!rt?.baked?.wetL?.length) {
    showToast("当前特效暂无可导出的音频");
    return;
  }
  downloadBlob(encodeWavBlob(rt.baked.wetL, rt.baked.wetR), `${base}.wav`);
  showToast(`已导出 ${base}.wav`);
}

// @section blob_to_base64 | 将浏览器二进制 Blob 编码为纯 Base64 字符串
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || "").split(",")[1] || "");
    fr.onerror = reject;
    fr.readAsDataURL(blob);
  });
}

// @section pick_supported_video_mime | 协商浏览器 MediaRecorder 支持的最优视频编码格式
function pickSupportedVideoMime(preferAudio = false) {
  if (typeof MediaRecorder !== "function" || typeof MediaRecorder.isTypeSupported !== "function") {
    return null;
  }
  const candidates = preferAudio
    ? [
        "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
        "video/mp4;codecs=avc1",
        "video/mp4",
        "video/webm;codecs=vp9,opus",
        "video/webm;codecs=vp9",
        "video/webm;codecs=vp8,opus",
        "video/webm;codecs=vp8",
        "video/webm"
      ]
    : [
        "video/mp4;codecs=avc1",
        "video/mp4",
        "video/webm;codecs=vp9",
        "video/webm;codecs=vp8",
        "video/webm"
      ];
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {}
  }
  return "";
}

// @section ensure_full_stage_render | 导出前确保舞台全帧已烘焙完成而非渐进单帧预览
function ensureFullStageRender(tab, rt) {
  if (!tab || !rt?.render?.frames?.length) return null;
  if (!rt.render.isPartial) return rt.render;
  const compiled = compileFile(tab.store.file, registry);
  const full = renderClip(toRenderProject(compiled), registry);
  rt.render = full;
  rt.version++;
  rt.frameCache.clear();
  return full;
}

// @section export_current_video_browser | 纯浏览器原生录制含音效视频并支持无损 APNG 回退
async function exportCurrentVideoBrowser() {
  const tab = tabs.activeTab;
  const rt = getRuntime("__file_stage__");
  const fullRender = ensureFullStageRender(tab, rt);
  if (!tab || !fullRender?.frames?.length) {
    showToast("当前没有可导出的特效帧");
    return;
  }
  const btn = document.getElementById("sp-btn-mp4");
  const base = safeFileBase(tab.store.file.name);
  const { width: W, height: H, frameCount: N, fps } = rt.render;
  const isLoop = tab.store.file.playback?.mode === "loop";

  const fallbackToApng = async (reason) => {
    const { composeRenderFramesRgba, encodeApngRgbaFrames } = await loadExportSdk();
    const rgbaFrames = composeRenderFramesRgba(rt.render);
    const bytes = encodeApngRgbaFrames(rgbaFrames, W, H, { fps, scale: 4, loop: isLoop ? 0 : 1 });
    downloadBlob(new Blob([bytes], { type: "image/png" }), `${base}_anim.png`);
    showToast(`${reason}，已自动回退导出无损动图 ${base}_anim.png（${W * 4}×${H * 4} · ${N} 帧）`);
  };

  if (btn) { btn.disabled = true; btn.textContent = "录制中..."; }
  let recAudioCtx = null;
  let audioSrcNode = null;
  let videoStream = null;
  try {
    const outCanvas = document.createElement("canvas");
    const outSize = 512;
    outCanvas.width = outSize;
    outCanvas.height = outSize;
    const outCtx = outCanvas.getContext("2d");
    outCtx.imageSmoothingEnabled = false;

    const canCapture = typeof MediaRecorder === "function" && typeof outCanvas.captureStream === "function";
    const hasAudioData = Boolean(rt.baked?.wetL?.length && rt.baked?.wetR?.length);
    const mimeType = canCapture ? pickSupportedVideoMime(hasAudioData) : null;
    if (!canCapture || mimeType === null) {
      await fallbackToApng("当前浏览器不支持 MediaRecorder 视频录制");
      return;
    }

    const use3dStage = stagePanel.viewMode === "3d" && Boolean(stagePanel.stage3d?.ok);
    const drawFrameAt = (f) => {
      outCtx.clearRect(0, 0, outSize, outSize);
      outCtx.imageSmoothingEnabled = false;
      if (use3dStage) {
        stagePanel.stage3d.render(f, f / Math.max(1, fps), rt.render);
        outCtx.fillStyle = "#08090d";
        outCtx.fillRect(0, 0, outSize, outSize);
        outCtx.drawImage(stagePanel.canvas3d, 0, 0, outSize, outSize);
      } else {
        const ok = stagePanel.renderFrameToCanvas(outCtx, outSize, outSize, f, f / Math.max(1, fps), { skipOnion: true });
        if (!ok) {
          outCtx.fillStyle = "#08090d";
          outCtx.fillRect(0, 0, outSize, outSize);
        }
      }
    };

    // Paint initial frame before stream capture starts
    drawFrameAt(0);
    videoStream = outCanvas.captureStream(fps);
    const combinedTracks = [...videoStream.getVideoTracks()];
    let attachedAudio = false;

    if (hasAudioData) {
      const AudioCtor = window.AudioContext || window.webkitAudioContext;
      if (typeof AudioCtor === "function") {
        try {
          recAudioCtx = new AudioCtor({ sampleRate: SR });
          if (recAudioCtx.state === "suspended") {
            await recAudioCtx.resume().catch(() => {});
          }
          if (recAudioCtx.state === "running" && typeof recAudioCtx.createMediaStreamDestination === "function") {
            const dest = recAudioCtx.createMediaStreamDestination();
            const ab = recAudioCtx.createBuffer(2, rt.baked.wetL.length, SR);
            ab.getChannelData(0).set(rt.baked.wetL);
            ab.getChannelData(1).set(rt.baked.wetR);
            audioSrcNode = recAudioCtx.createBufferSource();
            audioSrcNode.buffer = ab;
            audioSrcNode.connect(dest);
            const aTracks = dest.stream.getAudioTracks();
            if (aTracks.length) {
              combinedTracks.push(aTracks[0]);
              attachedAudio = true;
            }
          }
        } catch {
          attachedAudio = false;
        }
      }
    }

    let recorder = null;
    const recOpts = mimeType ? { mimeType, videoBitsPerSecond: 4_000_000 } : { videoBitsPerSecond: 4_000_000 };
    try {
      recorder = new MediaRecorder(new MediaStream(combinedTracks), recOpts);
    } catch {
      // Retry cleanly with video-only stream if browser rejects combined audio track or codec string
      attachedAudio = false;
      const fallbackMime = pickSupportedVideoMime(false);
      recorder = new MediaRecorder(
        new MediaStream(videoStream.getVideoTracks()),
        fallbackMime ? { mimeType: fallbackMime, videoBitsPerSecond: 4_000_000 } : undefined
      );
    }

    const chunks = [];
    const stoppedPromise = new Promise((resolve, reject) => {
      recorder.ondataavailable = ev => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      recorder.onerror = ev => reject(ev?.error || new Error("视频录制器异常"));
      recorder.onstop = () => resolve();
    });

    showToast(`正在浏览器录制 ${outSize}×${outSize} 视频（${N} 帧 @ ${fps} fps）...`);
    recorder.start(100);
    if (attachedAudio && audioSrcNode) {
      try { audioSrcNode.start(); } catch {}
    }

    const frameMs = 1000 / Math.max(1, fps);
    const t0 = performance.now();
    for (let f = 0; f < N; f++) {
      drawFrameAt(f);
      const targetAt = t0 + (f + 1) * frameMs;
      const waitMs = targetAt - performance.now();
      if (waitMs > 1) {
        await new Promise(resolve => setTimeout(resolve, waitMs));
      }
    }
    // Brief tail pad so the final frame & audio tail flush cleanly
    await new Promise(resolve => setTimeout(resolve, 120));
    if (recorder.state !== "inactive") recorder.stop();
    await stoppedPromise;

    const finalMime = recorder.mimeType || mimeType || "video/webm";
    const blob = new Blob(chunks, { type: finalMime });
    if (!blob.size) {
      await fallbackToApng("浏览器视频录制输出为空");
      return;
    }
    const ext = finalMime.toLowerCase().includes("mp4") ? "mp4" : "webm";
    const fileName = `${base}_${outSize}.${ext}`;
    downloadBlob(blob, fileName);
    const kb = Math.max(1, Math.round(blob.size / 1024));
    showToast(`已导出 ${fileName}（${outSize}×${outSize} · ${N} 帧 · ${kb} KB${attachedAudio ? " · 含音效" : ""}）`);
  } catch (err) {
    try {
      await fallbackToApng(`视频录制受限（${err?.message || "编解码器不可用"}）`);
    } catch (fbErr) {
      showToast(`导出视频失败：${fbErr?.message || err?.message || err}`);
    }
  } finally {
    if (audioSrcNode) {
      try { audioSrcNode.stop(); } catch {}
      try { audioSrcNode.disconnect(); } catch {}
    }
    if (recAudioCtx && recAudioCtx.state !== "closed") {
      recAudioCtx.close().catch(() => {});
    }
    if (videoStream) {
      for (const tr of videoStream.getTracks()) {
        try { tr.stop(); } catch {}
      }
    }
    if (btn) {
      btn.disabled = false;
      btn.textContent = fsClient.isBrowserMode ? "导出视频" : "导出 MP4";
    }
  }
}

// @section export_current_mp4 | 服务端编码高清 MP4 或在浏览器模式原生录制视频
async function exportCurrentMp4() {
  if (fsClient.isBrowserMode) {
    return exportCurrentVideoBrowser();
  }
  const tab = tabs.activeTab;
  const rt = getRuntime("__file_stage__");
  const fullRender = ensureFullStageRender(tab, rt);
  if (!tab || !fullRender) return;
  const btn = document.getElementById("sp-btn-mp4");
  if (btn) { btn.disabled = true; btn.textContent = "编码中..."; }
  showToast("正在编码 1024×1024 透明背景高清 MP4...");
  let fallbackBrowser = false;
  try {
    const { width: W, height: H, frameCount: N, fps, frames: rendered } = fullRender;
    // Send native 128x128 lossless RGBA PNGs; server ffmpeg upscales exact 8x (1024x1024) with flags=neighbor
    const scratch = document.createElement("canvas");
    scratch.width = W; scratch.height = H;
    const sctx = scratch.getContext("2d");

    const frames = [];
    for (let f = 0; f < N; f++) {
      const out = new Uint8ClampedArray(W * H * 4);
      const back = rendered[f].back;
      const front = rendered[f].front;
      for (let i = 0; i < out.length; i++) out[i] = back[i];
      for (let i = 0; i < out.length; i += 4) {
        const sa = front[i + 3] / 255;
        if (sa <= 0) continue;
        const da = out[i + 3] / 255;
        const oa = sa + da * (1 - sa);
        if (oa <= 0) continue;
        out[i]     = (front[i] * sa + out[i] * da * (1 - sa)) / oa;
        out[i + 1] = (front[i + 1] * sa + out[i + 1] * da * (1 - sa)) / oa;
        out[i + 2] = (front[i + 2] * sa + out[i + 2] * da * (1 - sa)) / oa;
        out[i + 3] = oa * 255;
      }
      sctx.putImageData(new ImageData(out, W, H), 0, 0);
      frames.push(scratch.toDataURL("image/png"));
    }

    let wavBase64 = "";
    if (rt.baked?.wetL?.length) {
      wavBase64 = await blobToBase64(encodeWavBlob(rt.baked.wetL, rt.baked.wetR));
    }
    const res = await fetch("/api/export/mp4", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fps, frames, wavBase64, transparent: true, outSize: 1024 })
    });
    if (res.status === 404 || res.status === 501) {
      fallbackBrowser = true;
      return;
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    const mp4Blob = await res.blob();
    const alphaFallback = res.headers.get("X-Vfx-Alpha-Fallback") === "1";
    const base = safeFileBase(tab.store.file.name);
    const fileName = alphaFallback ? `${base}_1024.mp4` : `${base}_1024_alpha.mp4`;
    downloadBlob(mp4Blob, fileName);
    showToast(
      alphaFallback
        ? `已导出 1024×1024 高清 ${fileName}（${N} 帧 · 含音效；当前系统不支持 HEVC Alpha，已回退 H.264）`
        : `已导出 1024×1024 透明高清 ${fileName}（${N} 帧 · 含音效）`
    );
  } catch (err) {
    if (err?.name === "TypeError") {
      fallbackBrowser = true;
    } else {
      showToast(`导出 MP4 失败：${err.message}`);
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = fsClient.isBrowserMode ? "导出视频" : "导出 MP4";
    }
  }
  if (fallbackBrowser) {
    return exportCurrentVideoBrowser();
  }
}

// @section export_current_png | 合成前后景并导出横向无损 PNG 序列图
function exportCurrentPng() {
  const tab = tabs.activeTab;
  const rt = getRuntime("__file_stage__");
  const fullRender = ensureFullStageRender(tab, rt);
  if (!tab || !fullRender) return;
  const { width: W, height: H, frameCount: N, frames } = fullRender;
  const sheet = document.createElement("canvas");
  sheet.width = W * N;
  sheet.height = H;
  const sctx = sheet.getContext("2d");
  for (let f = 0; f < N; f++) {
    const out = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < out.length; i++) out[i] = frames[f].back[i];
    // blend front over back
    const src = frames[f].front;
    for (let i = 0; i < out.length; i += 4) {
      const sa = src[i + 3] / 255;
      if (sa <= 0) continue;
      const da = out[i + 3] / 255;
      const oa = sa + da * (1 - sa);
      if (oa <= 0) continue;
      out[i] = (src[i] * sa + out[i] * da * (1 - sa)) / oa;
      out[i + 1] = (src[i + 1] * sa + out[i + 1] * da * (1 - sa)) / oa;
      out[i + 2] = (src[i + 2] * sa + out[i + 2] * da * (1 - sa)) / oa;
      out[i + 3] = oa * 255;
    }
    sctx.putImageData(new ImageData(out, W, H), f * W, 0);
  }
  sheet.toBlob(blob => {
    if (!blob) {
      showToast("导出 PNG 失败：画布编码为空");
      return;
    }
    const base = safeFileBase(tab.store.file.name);
    downloadBlob(blob, `${base}_${N}f.png`);
    showToast(`已导出 ${base}_${N}f.png`);
  }, "image/png");
}

// @section export_current_format | 纯浏览器直出 GIF APNG 与五大引擎图集及动画代码
async function exportCurrentFormat(fmt) {
  const tab = tabs.activeTab;
  const rt = getRuntime("__file_stage__");
  const fullRender = ensureFullStageRender(tab, rt);
  if (!tab || !fullRender?.frames?.length) {
    showToast("当前没有可导出的特效帧");
    return;
  }
  const base = safeFileBase(tab.store.file.name);
  const { width: W, height: H, fps } = fullRender;
  const isLoop = tab.store.file.playback?.mode === "loop";
  const anchor = tab.store.file.anchor || null;
  try {
    const exp = await loadExportSdk();
    const rgbaFrames = exp.composeRenderFramesRgba(fullRender);
    if (fmt === "gif") {
      const bytes = exp.encodeGifRgbaFrames(rgbaFrames, W, H, { fps, scale: 2, loop: isLoop ? 0 : false, transparentBg: true });
      downloadBlob(new Blob([bytes], { type: "image/gif" }), `${base}_anim.gif`);
      showToast(`已导出 ${base}_anim.gif（${W * 2}×${H * 2} · ${rgbaFrames.length} 帧）`);
      return;
    }
    if (fmt === "apng") {
      const bytes = exp.encodeApngRgbaFrames(rgbaFrames, W, H, { fps, scale: 2, loop: isLoop ? 0 : 1 });
      downloadBlob(new Blob([bytes], { type: "image/png" }), `${base}_anim.png`);
      showToast(`已导出 ${base}_anim.png（全 Alpha 通道 · ${rgbaFrames.length} 帧）`);
      return;
    }
    const packed = exp.packSpriteSheet(rgbaFrames, W, H, { trim: true, padding: 1, scale: 1 });
    const atlasName = `${base}_atlas.png`;
    const pngBytes = exp.encodePngRgba(packed.rgba, packed.sheetWidth, packed.sheetHeight);
    const downloadAtlasCompanion = () => {
      setTimeout(() => downloadBlob(new Blob([pngBytes], { type: "image/png" }), atlasName), 120);
    };
    if (fmt === "aseprite") {
      const jsonText = JSON.stringify(exp.formatAsepriteJson(packed, { imageName: atlasName, fps, name: base, anchor }), null, 2);
      downloadBlob(new Blob([jsonText], { type: "application/json" }), `${base}_aseprite.json`);
      downloadAtlasCompanion();
      showToast(`已导出 ${base}_aseprite.json + ${atlasName}`);
      return;
    }
    if (fmt === "godot") {
      const tres = exp.formatGodotTres(packed, { imageName: atlasName, fps, name: base, loop: isLoop, anchor });
      downloadBlob(new Blob([tres], { type: "text/plain;charset=utf-8" }), `${base}_godot.tres`);
      downloadAtlasCompanion();
      showToast(`已导出 ${base}_godot.tres + ${atlasName}`);
      return;
    }
    if (fmt === "unity") {
      const jsonText = JSON.stringify(exp.formatUnityAtlas(packed, { imageName: atlasName, fps, name: base, anchor }), null, 2);
      downloadBlob(new Blob([jsonText], { type: "application/json" }), `${base}_unity.json`);
      downloadAtlasCompanion();
      showToast(`已导出 ${base}_unity.json + ${atlasName}`);
      return;
    }
    if (fmt === "phaser") {
      const jsonText = JSON.stringify(exp.formatPhaserAtlas(packed, { imageName: atlasName, fps, name: base, anchor }), null, 2);
      downloadBlob(new Blob([jsonText], { type: "application/json" }), `${base}_phaser.json`);
      downloadAtlasCompanion();
      showToast(`已导出 ${base}_phaser.json + ${atlasName}`);
      return;
    }
    if (fmt === "css") {
      const cssText = exp.formatCssKeyframes(packed, { imageName: atlasName, fps, name: base, loop: isLoop, anchor });
      downloadBlob(new Blob([cssText], { type: "text/css;charset=utf-8" }), `${base}_anim.css`);
      downloadAtlasCompanion();
      navigator.clipboard?.writeText(cssText).catch(() => {});
      showToast(`已导出 ${base}_anim.css + ${atlasName}（代码已复制到剪贴板）`);
    }
  } catch (err) {
    showToast(`导出 ${fmt.toUpperCase()} 失败：${err?.message || err}`);
  }
}

let mc3dExportAbortCtrl = null;
// @section export_current_mc3d | 导出当前特效为三维资源包并在浏览器模式直出 ZIP
async function exportCurrentMc3d() {
  const tab = tabs.activeTab;
  if (!tab || mc3dExportAbortCtrl) return;
  const btn = document.getElementById("sp-btn-mc3d");
  if (btn) { btn.disabled = true; btn.textContent = fsClient.isBrowserMode ? "打包 ZIP 中..." : "导出 MC 3D 中..."; }
  const ctrl = new AbortController();
  mc3dExportAbortCtrl = ctrl;
  try {
    const res = await fsClient.exportMc3d(tab.store.file, { namespace: "pixvfx", signal: ctrl.signal });
    const chk = res.validation?.checks || {};
    const glslChecked = chk.glslFilesChecked ?? res.validation?.stats?.glslCount ?? 0;
    const valErrors = Array.isArray(res.validation?.errors)
      ? res.validation.errors.map(e => String(e ?? "").trim()).filter(Boolean)
      : [];
    const passed = Boolean(res.ok && res.validation?.ok !== false && valErrors.length === 0);
    if (res.mode === "browser") {
      const sizeKb = Math.max(1, Math.round((Number(res.totalBytes) || 0) / 1024));
      const fCount = Number(res.fileCount) || 0;
      const fname = res.filename || "mc3d_pack.zip";
      if (passed) {
        showToast(`已打包下载 ${fname}（${fCount} 文件 · ${sizeKb} KB · 校验通过 · ${glslChecked} 着色器）`);
      } else {
        const warnCount = valErrors.length;
        const preview = warnCount ? `：${valErrors[0].slice(0, 64)}` : "";
        showToast(`已打包下载 ${fname}（${fCount} 文件 · ${sizeKb} KB · 校验警告 ${warnCount} 项${preview}）`);
      }
      return;
    }
    const outLabel = res.relOutDir || res.outDir || "导出目录";
    if (passed) {
      showToast(`已导出 MC 3D RP+BP → ${outLabel}（校验通过 · ${glslChecked} 着色器）`);
    } else {
      const warnCount = valErrors.length;
      const preview = warnCount ? `：${valErrors[0].slice(0, 80)}` : "";
      showToast(`已导出 MC 3D RP+BP → ${outLabel}（校验警告 ${warnCount} 项${preview} · ${glslChecked} 着色器）`);
    }
  } catch (err) {
    if (!err?.cancelled) showToast(`导出 MC 3D 失败：${err.message}`);
  } finally {
    if (mc3dExportAbortCtrl === ctrl) mc3dExportAbortCtrl = null;
    if (btn) {
      btn.disabled = false;
      btn.textContent = fsClient.isBrowserMode ? "导出 MC 3D (.zip)" : "导出 MC 3D (RP+BP)";
    }
  }
}

// @section tidy_active_graph | 自动拓扑重排当前工程节点并居中适配视口
function tidyActiveGraph() {
  const s = tabs.activeTab?.store;
  if (!s) return;
  s.autoLayout(node => canvas.getNodeSize(node));
  requestAnimationFrame(() => {
    canvas.fitCamera();
    canvas.scheduleRenderWires();
  });
  showToast("已一键整理节点排版");
}

// Topbar bindings
document.getElementById("btn-undo").addEventListener("click", () => tabs.activeTab?.store.undo());
document.getElementById("btn-redo").addEventListener("click", () => tabs.activeTab?.store.redo());
document.getElementById("btn-tidy").addEventListener("click", tidyActiveGraph);
document.getElementById("btn-fit").addEventListener("click", () => canvas.fitCamera());
document.getElementById("btn-save-now").addEventListener("click", () => {
  const t = tabs.activeTab;
  if (t) fsClient.saveNow(t.path, t.store.file, err => { if (!err) refreshTree(); });
});
document.getElementById("btn-whitebox").addEventListener("click", e => {
  whitebox = !whitebox;
  e.target.classList.toggle("active", whitebox);
  rebakeActiveFile(false);
});
document.getElementById("btn-remix")?.addEventListener("click", () => {
  void loadRemixModal().then(m => m.open()).catch(err => showToast(`加载变体矩阵失败：${err?.message || err}`));
});
document.getElementById("btn-toggle-stage").addEventListener("click", e => {
  const ws = document.getElementById("workspace-3col");
  const collapsed = ws.classList.toggle("stage-collapsed");
  e.target.classList.toggle("active", !collapsed);
  canvas.scheduleRenderWires();
});
document.getElementById("btn-toggle-left").addEventListener("click", e => {
  const ws = document.getElementById("workspace-3col");
  const collapsed = ws.classList.toggle("left-collapsed");
  e.currentTarget.classList.toggle("active", !collapsed);
  canvas.scheduleRenderWires();
});
document.getElementById("btn-refresh-tree").addEventListener("click", () => refreshTree());
document.getElementById("btn-new-folder")?.addEventListener("click", () => sidebar.callbacks.onCreateFolder(""));
document.getElementById("btn-new-file")?.addEventListener("click", e => {
  e.stopPropagation();
  const rect = e.currentTarget.getBoundingClientRect();
  sidebar.showNewEffectMenu(rect.left, rect.bottom + 4, "");
});
document.getElementById("btn-open-templates")?.addEventListener("click", () => {
  sidebar.callbacks.onOpenTemplateBrowser?.("");
});

// Floating bottom Text-to-VFX pill opens GenPopover centered on canvas
const tgInput = document.getElementById("tg-input");
const openCenteredGen = async () => {
  if (_genPopover?.isOpen) return;
  const tab = await ensureActiveTab();
  if (!tab || _genPopover?.isOpen) return;
  try {
    const pop = await loadGenPopover();
    if (pop.isOpen) return;
    const rect = canvas.viewport.getBoundingClientRect();
    const cx = rect.left + rect.width * 0.5 - 190;
    const cy = Math.max(80, rect.bottom - 290);
    const wpos = canvas.screenToWorld(rect.left + rect.width * 0.5, rect.top + rect.height * 0.45);
    const draft = tgInput?.value?.trim() || "";
    if (tgInput) tgInput.value = "";
    pop.open(cx, cy, wpos, draft);
  } catch (err) {
    showToast(`加载 AI 生成面板失败：${err?.message || err}`);
  }
};
tgInput?.addEventListener("focus", openCenteredGen);
document.getElementById("tg-float")?.addEventListener("click", openCenteredGen);

// Left sidebar segmented switch: Project Files <-> Asset Library
document.querySelectorAll(".sb-sw-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    const target = btn.dataset.sbPane;
    document.querySelectorAll(".sb-sw-btn").forEach(b => b.classList.toggle("active", b.dataset.sbPane === target));
    document.getElementById("sb-pane-files").classList.toggle("hidden", target !== "files");
    document.getElementById("sb-pane-library").classList.toggle("hidden", target !== "library");
  });
});

// @section export_active_vfx_json | 直接下载当前激活标签页的 .vfx.json 工程文件
function exportActiveVfxJson() {
  const tab = tabs.activeTab;
  if (!tab) {
    showToast("当前没有打开的特效工程");
    return;
  }
  const filename = `${safeFileBase(tab.store.file?.name || "vfx")}.vfx.json`;
  const json = JSON.stringify(tab.store.file, null, 2);
  downloadBlob(new Blob([json], { type: "application/json;charset=utf-8" }), filename);
  showToast(`已导出 ${filename}`);
}

// @section export_workspace_backup_zip | 打包导出工作区全部工程与自定义资产为 ZIP
async function exportWorkspaceBackupZip() {
  const btn = document.getElementById("btn-export-ws-zip");
  if (btn?.disabled) return;
  if (btn) { btn.disabled = true; btn.textContent = "打包中..."; }
  try {
    const res = await fsClient.exportWorkspaceZip();
    const kb = Math.max(1, Math.round((Number(res.totalBytes) || 0) / 1024));
    showToast(`已打包下载 ${res.filename}（${res.fileCount} 文件 · ${kb} KB）`);
  } catch (err) {
    showToast(`导出工作区备份失败：${err.message}`);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "备份 ZIP"; }
  }
}

// @section reset_browser_workspace_ui | 重置浏览器虚拟工作区为默认精选示例并重新打开
async function resetBrowserWorkspaceUi() {
  if (!fsClient.isBrowserMode) return;
  if (!window.confirm("确定重置浏览器工作区并恢复默认精选示例吗？当前未导出的自定义工程将会丢失。")) return;
  const btn = document.getElementById("btn-reset-ws");
  if (btn) { btn.disabled = true; btn.textContent = "重置中..."; }
  try {
    for (const t of [...tabs.tabs]) {
      tabs.closeTab(t.path, true);
    }
    const res = await fsClient.resetBrowserWorkspace();
    const entries = res?.entries || await fsClient.fetchTree();
    sidebar.setData({ entries });
    const target = pickInitialSamplePath(entries);
    if (target) {
      const data = await fsClient.readFile(target);
      tabs.openTab(target, data);
      playing = true;
      stagePanel.syncMeta();
    }
    showToast("已恢复浏览器默认精选示例工作区");
  } catch (err) {
    showToast(`重置示例失败：${err.message}`);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "重置示例"; }
  }
}

// @section import_vfx_json_files | 统一解析并导入外部或拖入的一个或多个 .vfx.json 工程
async function importVfxJsonFiles(fileList) {
  const files = [...(fileList || [])].filter(f => f && /\.json$/i.test(f.name || ""));
  if (!files.length) {
    showToast("请拖入或选择 .vfx.json / .json 特效工程文件");
    return;
  }
  const existing = collectTreePaths(await fsClient.fetchTree());
  let importedCount = 0;
  let lastOpened = null;
  const errs = [];
  for (const f of files) {
    try {
      const raw = JSON.parse(await f.text());
      const vfxObj = raw?.format === "vfx-file/1" ? raw : migrateFromVfxGraph(raw);
      const fallbackName = String(f.name || "导入特效").replace(/\.vfx\.json$/i, "").replace(/\.json$/i, "");
      const base = ((vfxObj.name || fallbackName || "导入特效").replace(/[\\/:*?"<>|]/g, "_").replace(/\.vfx\.json$/i, "").trim() || "导入特效").slice(0, 80);
      let relPath = `${base}.vfx.json`;
      for (let n = 2; existing.has(relPath); n++) relPath = `${base}_${n}.vfx.json`;
      existing.add(relPath);
      vfxObj.name = base;
      const res = await fsClient.importProjectFile(relPath, vfxObj);
      importedCount++;
      lastOpened = { path: res.path || relPath, data: res.data || vfxObj };
    } catch (err) {
      errs.push(`${f.name}: ${err.message}`);
    }
  }
  if (importedCount > 0) {
    await refreshTree();
    if (lastOpened) {
      tabs.openTab(lastOpened.path, lastOpened.data);
      playing = true;
      stagePanel.syncMeta();
    }
    showToast(
      importedCount === 1
        ? `已导入并打开 ${lastOpened.path}`
        : `已成功导入 ${importedCount} 个特效工程并打开 ${lastOpened.path}`
    );
  }
  if (errs.length) {
    showToast(`部分导入失败：${errs[0]}`);
  }
}

// Workspace footer bindings
document.getElementById("btn-export-vfx-json")?.addEventListener("click", exportActiveVfxJson);
document.getElementById("btn-export-ws-zip")?.addEventListener("click", exportWorkspaceBackupZip);
document.getElementById("btn-reset-ws")?.addEventListener("click", resetBrowserWorkspaceUi);

const fileImp = document.getElementById("file-import-proj");
document.getElementById("btn-import-legacy").addEventListener("click", () => fileImp.click());
fileImp.addEventListener("change", async () => {
  if (fileImp.files?.length) {
    await importVfxJsonFiles(fileImp.files);
  }
  fileImp.value = "";
});

// Global Drag-and-Drop .vfx.json onto .ide-shell
const ideShellEl = document.querySelector(".ide-shell");
const globalDropOverlay = document.getElementById("global-drop-overlay");
let globalDragDepth = 0;

// @section has_external_files | 判断拖拽载荷是否来自操作系统外部文件而非内部节点
function hasExternalFiles(dt) {
  if (!dt?.types) return false;
  const types = [...dt.types];
  if (types.includes("application/vfx-asset") || types.includes("text/vfx-path")) return false;
  return types.includes("Files");
}

ideShellEl?.addEventListener("dragenter", e => {
  if (!hasExternalFiles(e.dataTransfer)) return;
  e.preventDefault();
  globalDragDepth++;
  globalDropOverlay?.classList.remove("hidden");
});
ideShellEl?.addEventListener("dragover", e => {
  if (!hasExternalFiles(e.dataTransfer)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  globalDropOverlay?.classList.remove("hidden");
});
ideShellEl?.addEventListener("dragleave", e => {
  if (!hasExternalFiles(e.dataTransfer)) return;
  globalDragDepth = Math.max(0, globalDragDepth - 1);
  if (globalDragDepth === 0) {
    globalDropOverlay?.classList.add("hidden");
  }
});
ideShellEl?.addEventListener("drop", async e => {
  globalDragDepth = 0;
  globalDropOverlay?.classList.add("hidden");
  if (!hasExternalFiles(e.dataTransfer)) return;
  e.preventDefault();
  if (e.dataTransfer?.files?.length) {
    await importVfxJsonFiles(e.dataTransfer.files);
  }
});

// Keyboard Shortcuts Help Modal
const shortcutsModalEl = document.getElementById("shortcuts-modal");
// @section shortcuts_modal_helpers | 打开关闭快捷键速查弹窗并同步可见状态
function isShortcutsModalOpen() {
  return Boolean(shortcutsModalEl && !shortcutsModalEl.classList.contains("hidden"));
}
function openShortcutsModal() {
  shortcutsModalEl?.classList.remove("hidden");
}
function closeShortcutsModal() {
  shortcutsModalEl?.classList.add("hidden");
}
document.getElementById("btn-shortcuts")?.addEventListener("click", () => {
  if (isShortcutsModalOpen()) closeShortcutsModal();
  else openShortcutsModal();
});
document.getElementById("sc-close")?.addEventListener("click", closeShortcutsModal);
shortcutsModalEl?.addEventListener("click", e => {
  if (e.target === shortcutsModalEl) closeShortcutsModal();
});

// Keyboard shortcuts
window.addEventListener("keydown", e => {
  if (e.key === "Escape" && isShortcutsModalOpen()) {
    e.preventDefault();
    closeShortcutsModal();
    return;
  }
  if (_sketchModal?.isOpen || _aiConfigModal?.isOpen || _paletteModal?.isOpen || _genPopover?.isOpen || _remixModal?.isOpen || _templateModal?.isOpen) return;
  const activeEl = document.activeElement;
  const tag = activeEl?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || activeEl?.isContentEditable) return;
  const mod = e.metaKey || e.ctrlKey;
  if (!mod && !e.altKey && (e.key === "?" || (e.shiftKey && e.key === "/"))) {
    e.preventDefault();
    if (isShortcutsModalOpen()) closeShortcutsModal();
    else openShortcutsModal();
    return;
  }
  if (isShortcutsModalOpen()) return;
  if (mod && e.key.toLowerCase() === "s") {
    e.preventDefault();
    const t = tabs.activeTab;
    if (t) fsClient.saveNow(t.path, t.store.file, err => { if (!err) refreshTree(); });
  } else if (mod && e.key.toLowerCase() === "z") {
    e.preventDefault();
    const changed = e.shiftKey ? tabs.activeTab?.store.redo() : tabs.activeTab?.store.undo();
    if (changed && _curveModal?.isOpen) {
      _curveModal.renderLayerBar();
      _curveModal.renderInspector();
      _curveModal.renderTimeline();
      _curveModal.renderStage(true);
    }
  } else if (_curveModal?.isOpen) {
    return;
  } else if (e.code === "Space" && !mod && !e.altKey) {
    e.preventDefault();
    toggleStagePlay();
  } else if (e.key === "ArrowLeft" && !mod && !e.altKey) {
    e.preventDefault();
    stepStageFrame(-1);
  } else if (e.key === "ArrowRight" && !mod && !e.altKey) {
    e.preventDefault();
    stepStageFrame(1);
  } else if (!mod && !e.altKey && e.key.toLowerCase() === "o") {
    e.preventDefault();
    const on = stagePanel.toggleOnionSkin();
    showToast(on ? "已开启洋葱皮预览 (O)" : "已关闭洋葱皮预览");
  } else if (mod && e.key.toLowerCase() === "d") {
    e.preventDefault();
    const s = tabs.activeTab?.store;
    if (s?.selectedNodeIds.size) s.duplicateNodes(s.selectedNodeIds);
  } else if (!mod && !e.altKey && e.shiftKey && e.key.toLowerCase() === "l") {
    e.preventDefault();
    tidyActiveGraph();
  } else if (!mod && !e.altKey && e.key.toLowerCase() === "b") {
    const s = tabs.activeTab?.store;
    if (s?.selectedNodeIds.size) {
      s.toggleBypassNodes(s.selectedNodeIds);
    }
  } else if (e.key === "Delete" || e.key === "Backspace") {
    const s = tabs.activeTab?.store;
    if (s?.selectedNodeIds.size) {
      e.preventDefault();
      s.removeNodes(s.selectedNodeIds);
    }
  }
});

// =========================================================================
// LEGACY LOCALSTORAGE MIGRATION + BOOTSTRAP
// =========================================================================
// @section migrate_legacy_storage | 将旧版浏览器本地工程迁移至磁盘项目目录
async function migrateLegacyLocalStorage() {
  try {
    const raw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return;
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr) || !arr.length) return;
    await fsClient.mkdir("attack/导入的旧工程");
    for (let i = 0; i < arr.length; i++) {
      const migrated = migrateFromVfxGraph(arr[i]);
      migrated.category = "attack";
      migrated.pipeline = "pixel";
      const safe = (migrated.name || `旧工程_${i + 1}`).replace(/[\\/:*?"<>|]/g, "_");
      await fsClient.writeFile(`attack/导入的旧工程/${safe}.vfx.json`, migrated);
    }
    localStorage.removeItem(LEGACY_STORAGE_KEY);
    showToast(`已将 ${arr.length} 个旧工程迁移至 attack/导入的旧工程/`);
  } catch {}
}

// @section refresh_tree | 拉取最新项目目录树并刷新左侧边栏
async function refreshTree() {
  try {
    const entries = await fsClient.fetchTree();
    sidebar.setData({ entries });
    return entries;
  } catch (err) {
    showToast(`刷新目录失败：${err.message}`);
    return null;
  }
}

// @section find_first_file | 深度优先查找目录树中的首个特效工程路径
function findFirstFile(entries) {
  for (const item of entries || []) {
    if (item.type === "file") return item.path;
    if (item.type === "folder") {
      const hit = findFirstFile(item.children);
      if (hit) return hit;
    }
  }
  return null;
}

// @section resolve_template_param | 按地址栏模板标识历史 dataId 或文件名匹配内置模板对象
function resolveTemplateParam(rawParam, templates = []) {
  const raw = String(rawParam || "").trim();
  if (!raw || !Array.isArray(templates) || !templates.length) return null;
  const stem = raw.replace(/\.vfx\.json$/i, "");
  const lower = raw.toLowerCase();
  const lowerStem = stem.toLowerCase();
  return templates.find(t => {
    if (!t) return false;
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

// @section pick_initial_sample_path | 优先挑选默认月牙斩击示例否则回退至目录树首个文件
function pickInitialSamplePath(entries) {
  const paths = collectTreePaths(entries);
  if (paths.has("samples/attack_crescent.vfx.json")) {
    return "samples/attack_crescent.vfx.json";
  }
  return findFirstFile(entries);
}

// @section register_studio_sw | 静态浏览器托管模式以无 HTTP 缓存检查注册 SW 并在无未保存修改时自动刷新升级
function registerStudioServiceWorker() {
  try {
    if (!fsClient.isBrowserMode) return;
    const modeMeta = document.querySelector('meta[name="vfx-studio-mode"]');
    const metaVal = String(modeMeta?.getAttribute?.("content") || "").trim().toLowerCase();
    if (metaVal !== "browser") return;
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    const sw = navigator.serviceWorker;
    const hadController = Boolean(sw.controller);
    let reloaded = false;
    sw.addEventListener("controllerchange", () => {
      if (!hadController || reloaded) return;
      const hasDirty = Array.isArray(tabs?.tabs) && tabs.tabs.some(t => t?.dirty);
      if (hasDirty) {
        showToast("检测到新版本已就绪，保存后刷新页面即可生效");
        return;
      }
      reloaded = true;
      window.location.reload();
    });
    const doRegister = () => {
      try {
        sw.register("../sw.js", { updateViaCache: "none" })
          .then(reg => reg?.update?.().catch(() => {}))
          .catch(() => {});
      } catch {}
    };
    if (document.readyState === "complete") {
      doRegister();
    } else {
      window.addEventListener("load", doRegister, { once: true });
    }
  } catch {}
}

// @section boot_studio | 双模式初始化工作室模板资产深链接与首屏实时动画预览
async function boot() {
  try {
    await fsClient.init();
    if (fsClient.isBrowserMode) {
      const opfsBakeCache = fsClient.getBakeCache();
      if (opfsBakeCache) bakePool.setPersistentCache(opfsBakeCache);
    }
    syncStudioModeUi(fsClient.mode);
    registerStudioServiceWorker();
    await migrateLegacyLocalStorage();
    const [entries, curatedPage, catalog, shapes, genList, aiCfg] = await Promise.all([
      fsClient.fetchTree(),
      fsClient.queryTemplates({ curatedOnly: true, limit: 26 }),
      fsClient.fetchCatalog().catch(() => ({ hidden: [], customPalettes: [] })),
      fsClient.fetchShapes().catch(() => []),
      fsClient.fetchGeneratedManifest().catch(() => []),
      fsClient.fetchAiConfig().catch(() => null)
    ]);
    const templates = Array.isArray(curatedPage?.templates) ? curatedPage.templates : [];
    const templateTotal = Number.isInteger(curatedPage?.total) && curatedPage.total > 0
      ? curatedPage.total
      : templates.length;
    const tplBtn = document.getElementById("btn-open-templates");
    if (tplBtn && templateTotal > 0) {
      tplBtn.textContent = `模板库 (${templateTotal})`;
    }
    updateAiTopbarBadge(aiCfg);
    customPalettes = catalog.customPalettes || [];
    customShapes = shapes || [];
    generatedManifest = genList || [];
    loadedGenAssets = (await Promise.all(generatedManifest.map(hotLoadGeneratedEntry))).filter(Boolean);
    rebuildRegistry();
    sidebar.setData({ entries, templates, templateTotal, hiddenNodes: catalog.hidden || [], customShapes, registry });

    // Support URL deep-linking via ?template=<id|dataId|fileName> or ?tpl=<id>
    let openedPath = null;
    try {
      const params = new URLSearchParams(window.location?.search || "");
      const tplParam = (params.get("template") || params.get("tpl") || "").trim();
      if (tplParam) {
        const matchedTpl = await fsClient.fetchTemplate(tplParam).catch(() => null);
        if (matchedTpl?.data) {
          const tplId = safeFileBase(
            matchedTpl.id || String(matchedTpl.fileName || matchedTpl.file || "").replace(/\.vfx\.json$/i, "") || matchedTpl.name
          );
          const targetPath = `samples/${tplId}.vfx.json`;
          const treePaths = collectTreePaths(entries);
          const copy = structuredClone(matchedTpl.data);
          copy.meta = { ...(copy.meta || {}), source: "template", updatedAt: new Date().toISOString() };
          let openedData = null;
          try {
            if (!treePaths.has(targetPath)) {
              await fsClient.writeFile(targetPath, copy);
              await refreshTree();
            }
            openedData = await fsClient.readFile(targetPath);
          } catch (persistErr) {
            // If storage is read-only / locked across tabs, still open the requested template in-memory
            openedData = copy;
            showToast(`存储写入受限，已以只读临时副本打开「${copy.name || tplId}」`);
          }
          tabs.openTab(targetPath, openedData);
          openedPath = targetPath;
        }
      }
    } catch (deepErr) {
      showToast(`打开指定模板失败：${deepErr?.message || deepErr}`);
    }

    if (!openedPath) {
      const initial = pickInitialSamplePath(entries);
      if (initial) {
        const data = await fsClient.readFile(initial);
        tabs.openTab(initial, data);
        openedPath = initial;
      } else {
        document.getElementById("graph-empty").classList.remove("hidden");
      }
    }

    if (openedPath) {
      playing = true;
      stagePanel.syncMeta();
    }
  } catch (err) {
    showToast(err?.message || "初始化 VFX Studio 失败");
    document.getElementById("graph-empty").classList.remove("hidden");
  }
}

// Main Animation Loop (pauses cleanly when tab is hidden)
let lastMs = performance.now();
let rafId = 0;

// @section start_animation_loop | 启动或恢复主舞台与节点画布的帧同步渲染循环
function startLoop() {
  if (rafId || document.visibilityState === "hidden") return;
  lastMs = performance.now();
  rafId = requestAnimationFrame(loop);
}

// @section stop_animation_loop | 暂停渲染循环并取消排队中的动画帧回调
function stopLoop() {
  if (!rafId) return;
  cancelAnimationFrame(rafId);
  rafId = 0;
}

// @section handle_visibility_change | 监听页面可见性并在后台挂起时彻底暂停动画循环
function handleVisibilityChange() {
  if (document.visibilityState === "hidden") {
    stopLoop();
  } else {
    startLoop();
  }
}
document.addEventListener("visibilitychange", handleVisibilityChange);

// @section animation_loop | 驱动主舞台与节点缩略图的倍速及往返动画步进循环
function loop(now) {
  rafId = 0;
  if (document.visibilityState === "hidden") return;
  const dt = Math.min(0.05, (now - lastMs) / 1000);
  lastMs = now;

  if (playing) {
    if (!runtimes.has("__file_stage__") && stagePanel.viewMode === "3d" && stagePanel.mc3dScene?.frameCount) {
      runtimes.set("__file_stage__", { frame: 0, acc: 0, dir: 1, version: 0, frameCache: new Map(), charFrames: [] });
    }
    for (const [key, rt] of runtimes) {
      const isStage = key === "__file_stage__";
      const N = rt.render?.frameCount || (isStage && stagePanel.viewMode === "3d" ? (stagePanel.mc3dScene?.frameCount || 0) : 0);
      if (!N) continue;
      const fps = rt.render?.fps || (isStage ? (stagePanel.mc3dScene?.fps || 24) : 24);
      rt.acc += dt;
      const effRate = isStage ? playbackSpeed : 1;
      const step = 1 / (fps * effRate);
      if (rt.acc >= step) {
        rt.acc %= step;
        let nextF;
        let wrappedStart = false;
        if (isStage && pingPong && N > 1) {
          let dir = rt.dir === -1 ? -1 : 1;
          nextF = rt.frame + dir;
          if (nextF >= N - 1) {
            nextF = N - 1;
            dir = -1;
          } else if (nextF <= 0) {
            nextF = 0;
            dir = 1;
            wrappedStart = true;
          }
          rt.dir = dir;
        } else {
          nextF = (rt.frame + 1) % N;
          wrappedStart = nextF === 0;
        }
        rt.frame = nextF;
        if (isStage && wrappedStart && rt.baked && (tabs.activeTab?.store.file.pipeline === "pixel" || tabs.activeTab?.store.file.pipeline === "mc3d")) {
          playStereoBuffer(rt.baked.wetL, rt.baked.wetR);
        }
      }
    }
  }

  canvas.paintMiniNodes(false);
  stagePanel.tick(dt, now / 1000, { canvasInteracting: canvas.isInteracting });
  if (_curveModal?.isOpen) _curveModal.tickPlayback();

  if (document.visibilityState !== "hidden") {
    rafId = requestAnimationFrame(loop);
  }
}

let _webmcpHandle = null;
let _webmcpInitPromise = null;
let _webmcpDisposed = false;

// @section open_file_by_path | 按工作区相对路径打开或切换至指定特效标签页
async function openFileByPath(relPath) {
  const existing = tabs.getTab(relPath);
  if (existing) {
    tabs.switchTab(relPath);
    return existing;
  }
  const data = await fsClient.readFile(relPath);
  return tabs.openTab(relPath, data);
}

// @section load_template_by_file | 按模板标识懒加载内置模板至新建或当前标签页并预览
async function loadTemplateByFile(fileNameOrId, { target = "new_tab", name = null, autoplay = true } = {}) {
  let matched = await fsClient.fetchTemplate(fileNameOrId).catch(() => null);
  if (!matched?.data) {
    const fallbackList = sidebar.templates?.length ? sidebar.templates : await fsClient.fetchTemplates();
    const metaHit = resolveTemplateParam(fileNameOrId, fallbackList);
    if (metaHit?.data) matched = metaHit;
    else if (metaHit?.id) matched = await fsClient.fetchTemplate(metaHit.id).catch(() => null);
  }
  if (!matched?.data) {
    throw new Error(`Template not found: ${fileNameOrId}`);
  }
  const tplCopy = structuredClone(matched.data);
  if (typeof name === "string" && name.trim()) {
    tplCopy.name = name.trim();
  }
  if (target === "active_tab" && tabs.activeTab) {
    const store = tabs.activeTab.store;
    store.pushHistory();
    store.file.name = tplCopy.name || matched.name || store.file.name;
    if (tplCopy.category !== undefined) store.file.category = tplCopy.category;
    if (tplCopy.pipeline !== undefined) store.file.pipeline = tplCopy.pipeline;
    if (Array.isArray(tplCopy.elements)) store.file.elements = [...tplCopy.elements];
    else delete store.file.elements;
    if (Array.isArray(tplCopy.customPalettes)) store.file.customPalettes = structuredClone(tplCopy.customPalettes);
    else delete store.file.customPalettes;
    store.file.graph = structuredClone(tplCopy.graph);
    if (tplCopy.stage !== undefined) store.file.stage = structuredClone(tplCopy.stage);
    if (tplCopy.playback !== undefined) store.file.playback = structuredClone(tplCopy.playback);
    if (tplCopy.anchor !== undefined) store.file.anchor = structuredClone(tplCopy.anchor);
    store._pruneTransientRefs();
    store.emit("graph");
    if (autoplay) {
      playing = true;
      stagePanel.syncMeta();
    }
    return { tab: tabs.activeTab, template: matched, target: "active_tab" };
  }
  const tplId = safeFileBase(
    (typeof name === "string" && name.trim())
      || matched.id
      || String(matched.fileName || matched.file || "").replace(/\.vfx\.json$/i, "")
      || matched.name
  );
  let targetPath = `samples/${tplId}.vfx.json`;
  const treePaths = collectTreePaths(await fsClient.fetchTree());
  if (typeof name === "string" && name.trim() && treePaths.has(targetPath)) {
    for (let n = 2; treePaths.has(targetPath); n++) {
      targetPath = `samples/${tplId}_${n}.vfx.json`;
    }
  }
  if (!treePaths.has(targetPath)) {
    tplCopy.id = makeFileId();
    tplCopy.meta = { ...(tplCopy.meta || {}), source: "template", updatedAt: new Date().toISOString() };
    await fsClient.writeFile(targetPath, tplCopy);
    await refreshTree();
  }
  const data = await fsClient.readFile(targetPath);
  const tab = tabs.openTab(targetPath, data);
  if (autoplay) {
    playing = true;
    stagePanel.syncMeta();
  }
  return { tab, template: matched, target: "new_tab" };
}

// @section save_active_file | 立即持久化指定或当前激活标签页并刷新项目树
async function saveActiveFile(relPath = null) {
  const tab = relPath ? tabs.getTab(relPath) : tabs.activeTab;
  if (!tab) return false;
  const ok = await fsClient.saveNow(tab.path, tab.store.file);
  if (ok) await refreshTree();
  return ok;
}

// @section schedule_webmcp_bridge | 惰性按需挂载 W3C WebMCP 工作室桥接且不阻塞首屏
function scheduleStudioWebMcp() {
  if (_webmcpDisposed || _webmcpInitPromise) return;
  const load = () => {
    if (_webmcpDisposed || _webmcpInitPromise) return;
    _webmcpInitPromise = import("./webmcp-bridge.js")
      .then(async ({ initStudioWebMcp }) => {
        if (_webmcpDisposed) return null;
        const handle = await initStudioWebMcp({
          fsClient,
          tabs,
          sidebar,
          canvas,
          stagePanel,
          bakePool,
          getRegistry: () => registry,
          getCustomPalettes: () => getEffectiveCustomPalettes(tabs.activeTab?.store?.file),
          getExtraAssets: () => loadedGenAssets,
          getGeneratedModules: () => generatedManifest.filter(g => typeof g?.url === "string" && g.url.trim()),
          getRuntimes: () => runtimes,
          getPlaybackState: () => ({ playing, muted, whitebox, speed: playbackSpeed, pingPong }),
          setPlaying: next => {
            playing = Boolean(next);
            stagePanel.syncMeta();
          },
          ensureActiveTab,
          openFileByPath,
          loadTemplateByFile,
          saveActiveFile,
          refreshTree,
          triggerBake: (sync = false) => rebakeActiveFile(Boolean(sync)),
          loadClipAudio
        });
        if (_webmcpDisposed) {
          handle?.dispose?.();
          return null;
        }
        _webmcpHandle = handle;
        return handle;
      })
      .catch(err => {
        _webmcpInitPromise = null;
        console.warn("[main] WebMCP bridge init skipped:", err?.message || err);
        return null;
      });
  };
  const hasNativeHost = Boolean(
    (typeof document !== "undefined" && document?.modelContext)
    || (typeof navigator !== "undefined" && navigator?.modelContext)
  );
  if (hasNativeHost) {
    Promise.resolve().then(load);
  } else if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(load, { timeout: 150 });
  } else {
    setTimeout(load, 0);
  }
}

window.addEventListener("pagehide", () => {
  document.removeEventListener("visibilitychange", handleVisibilityChange);
  stopLoop();
  _webmcpDisposed = true;
  _webmcpHandle?.dispose?.();
  _webmcpHandle = null;
  if (mc3dExportAbortCtrl) {
    mc3dExportAbortCtrl.abort();
    mc3dExportAbortCtrl = null;
  }
  bakePool.destroy();
  void fsClient.destroy();
  stagePanel.destroy();
  _genPopover?.trace?.destroy();
  _sketchModal?.trace?.destroy();
});

boot();
scheduleStudioWebMcp();
startLoop();

window.__vfxStudio = {
  fsClient, tabs, sidebar, canvas, stagePanel, bakePool,
  get stage3d() { return stagePanel.stage3d; },
  get modal() { return _curveModal; },
  get genPopover() { return _genPopover; },
  get aiConfigModal() { return _aiConfigModal; },
  get remixModal() { return _remixModal; },
  get paletteModal() { return _paletteModal; },
  get sketchModal() { return _sketchModal; },
  get webmcp() { return _webmcpHandle; },
  registry, runtimes
};
