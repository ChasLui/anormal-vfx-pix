/**
 * Dual-Mode Auto-Detect ProjectFS Facade for VFX Studio.
 * - Server Mode: disk-backed /api/fs/*, /api/templates, /api/generate via local Node server
 * - Browser Mode: 100% client-side OPFS (SyncAccessHandle WAL -> Async OPFS -> IndexedDB -> Memory) + Offline/BYOK AI + MC 3D ZIP export
 * Includes per-file 1-second debounced autosave & manual saveNow() shared across both modes.
 */
import { migrateFromVfxGraph } from "../sdk/core/vfx-file.js";
import { BrowserProjectFS } from "./browser-fs.js";

// @section read_forced_mode_query | 解析地址栏查询参数中的强制运行模式标记
function readForcedModeFromLocation() {
  try {
    const search = globalThis.location?.search;
    if (!search || typeof search !== "string") return null;
    const params = new URLSearchParams(search);
    const m = (params.get("mode") || "").trim().toLowerCase();
    if (m === "browser" || m === "server") return m;
  } catch {}
  return null;
}

// @section read_document_mode_meta | 读取静态打包注入的运行模式元标签避免无谓探测
function readDefaultModeFromDocumentMeta() {
  try {
    const doc = globalThis.document;
    if (!doc || typeof doc.querySelector !== "function") return null;
    const el = doc.querySelector('meta[name="vfx-studio-mode"]');
    const m = String(el?.getAttribute?.("content") || "").trim().toLowerCase();
    if (m === "browser" || m === "server") return m;
  } catch {}
  return null;
}

// @section probe_local_server | 以短超时静默探测本地后端接口是否就绪
async function probeLocalServer(timeoutMs = 1500) {
  if (typeof globalThis.fetch !== "function") return false;
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  let timer = null;
  if (ctrl) {
    timer = setTimeout(() => {
      try { ctrl.abort(); } catch {}
    }, Math.max(200, Number(timeoutMs) || 1500));
  }
  try {
    const res = await fetch("/api/catalog", {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: ctrl?.signal
    });
    if (!res || res.status !== 200 || !res.ok) return false;
    const ct = String(res.headers?.get?.("content-type") || "").toLowerCase();
    if (!ct.includes("application/json")) return false;
    const data = await res.json().catch(() => null);
    return Boolean(data && typeof data === "object" && data.ok === true);
  } catch {
    return false;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

// @section collect_tree_file_paths | 递归展开目录树中的所有特效工程文件路径
function collectTreeFilePaths(entries, out = []) {
  for (const item of entries || []) {
    if (!item) continue;
    if (item.type === "folder" || item.kind === "dir") {
      collectTreeFilePaths(item.children, out);
    } else if ((item.type === "file" || item.kind === "file") && typeof item.path === "string") {
      out.push(item.path);
    }
  }
  return out;
}

// @section trigger_zip_download | 在浏览器环境中触发工作区 ZIP 文件下载
function triggerZipDownload(bytes, filename) {
  if (typeof globalThis.document === "undefined" || typeof globalThis.Blob === "undefined" || typeof globalThis.URL?.createObjectURL !== "function") {
    return false;
  }
  try {
    const blob = new Blob([bytes], { type: "application/zip" });
    const url = globalThis.URL.createObjectURL(blob);
    const a = globalThis.document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => {
      try { globalThis.URL.revokeObjectURL(url); } catch {}
    }, 1500);
    return true;
  } catch {
    return false;
  }
}

// @section project_fs_class | 封装自动探测服务端与纯浏览器双模式项目文件与生成接口客户端
export class ProjectFS {
  constructor({
    onStatus = () => {},
    onError = () => {},
    onModeChange = () => {},
    mode = null,
    probeTimeoutMs = 1500,
    browserFsOptions = null
  } = {}) {
    this.onStatus = onStatus;
    this.onError = onError;
    this.onModeChange = onModeChange;
    this._forcedMode = mode === "browser" || mode === "server" ? mode : null;
    this._probeTimeoutMs = probeTimeoutMs;
    this._browserFsOptions = browserFsOptions || {};
    this._browserFs = null;
    this._initPromise = null;
    this.mode = null;

    this._timers = new Map();
    this._inFlight = new Map();
    this._saveSeq = new Map();
    this._serverTemplateCache = new Map();
    this._serverTemplateStats = null;
  }

  get isBrowserMode() {
    return this.mode === "browser";
  }

  get storageBackend() {
    if (this.mode === "server") return "disk";
    if (this._browserFs) return this._browserFs.storageBackend;
    return this.mode === "browser" ? "memory" : "unknown";
  }

  // @section project_fs_storage_controls | 暴露底层存储遥测统计刷盘压缩 L2 烘焙缓存与释放方法
  getStorageStats() {
    if (this.mode === "server") return { backend: "disk", isOpfs: false };
    return this._browserFs ? this._browserFs.getStorageStats() : null;
  }

  async flushStorage() {
    if (this.mode === "browser" && this._browserFs) {
      await this._browserFs.flushStorage();
    }
  }

  async compactStorage() {
    if (this.mode === "browser" && this._browserFs) {
      return this._browserFs.compactStorage();
    }
    return null;
  }

  getBakeCache() {
    if (this.mode === "browser" && this._browserFs) {
      return this._browserFs.getBakeCache();
    }
    return null;
  }

  async destroy() {
    for (const timer of this._timers.values()) clearTimeout(timer);
    this._timers.clear();
    if (this._browserFs) {
      await this._browserFs.destroy();
    }
  }

  // @section project_fs_init | 自动探测运行模式并按需初始化浏览器虚拟文件系统后端
  async init() {
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      const forced = this._forcedMode || readForcedModeFromLocation() || readDefaultModeFromDocumentMeta();
      let resolvedMode = forced;
      if (!resolvedMode) {
        const hasServer = await probeLocalServer(this._probeTimeoutMs);
        resolvedMode = hasServer ? "server" : "browser";
      }
      const changed = this.mode !== resolvedMode;
      this.mode = resolvedMode;
      if (resolvedMode === "browser") {
        if (!this._browserFs) {
          this._browserFs = new BrowserProjectFS(this._browserFsOptions);
        }
        await this._browserFs.init();
      }
      if (changed) {
        try { this.onModeChange(this.mode); } catch {}
      }
      return this.mode;
    })();
    return this._initPromise;
  }

  async _json(url, opts = {}) {
    let res;
    try {
      res = await fetch(url, {
        headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
        ...opts
      });
    } catch (err) {
      if (err?.name === "AbortError" || opts.signal?.aborted) {
        const ce = new Error("请求已取消");
        ce.cancelled = true;
        throw ce;
      }
      throw new Error(`连接本地 VFX Studio 服务中断（${err?.message || "Failed to fetch"}），请确认服务仍在运行后重试`);
    }
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || (data.errors ? data.errors.join("; ") : `HTTP ${res.status}`));
    }
    return data;
  }

  async fetchTree() {
    await this.init();
    if (this.mode === "browser") return this._browserFs.fetchTree();
    const res = await this._json("/api/fs/tree");
    return res.entries || res.roots || [];
  }

  // @section build_templates_query | 将模板过滤与分页参数序列化为查询字符串
  _buildTemplatesQuery(opts = {}) {
    const params = new URLSearchParams();
    if (!opts || typeof opts !== "object") return "";
    const scalarKeys = ["q", "pipeline", "category", "subtype", "element", "palette", "trait", "shapeKind", "playbackMode", "tag"];
    for (const k of scalarKeys) {
      if (typeof opts[k] === "string" && opts[k].trim()) {
        params.set(k, opts[k].trim());
      }
    }
    if (opts.curatedOnly) params.set("curatedOnly", "1");
    if (opts.featuredOnly) params.set("featuredOnly", "1");
    if (Number.isInteger(opts.offset) && opts.offset > 0) params.set("offset", String(opts.offset));
    if (Number.isInteger(opts.limit) && opts.limit >= 0) params.set("limit", String(opts.limit));
    if (opts.includeData) params.set("includeData", "1");
    const qs = params.toString();
    return qs ? `?${qs}` : "";
  }

  // @section query_templates | 双模式统一查询轻量级内置模板元数据列表与分面统计
  async queryTemplates(opts = {}) {
    await this.init();
    if (this.mode === "browser") return this._browserFs.queryTemplates(opts);
    const qs = this._buildTemplatesQuery(opts);
    const res = await this._json(`/api/templates${qs}`);
    const templates = Array.isArray(res.templates) ? res.templates : [];
    const total = Number.isInteger(res.total) ? res.total : templates.length;
    const filtered = Number.isInteger(res.filtered) ? res.filtered : templates.length;
    const offset = Number.isInteger(res.offset) ? res.offset : 0;
    const limit = Number.isInteger(res.limit) ? res.limit : templates.length;
    const facets = res.facets || {};
    return {
      total,
      filtered,
      offset,
      limit,
      hasMore: Boolean(res.hasMore),
      facets,
      templates
    };
  }

  // @section fetch_templates | 返回内置模板轻量元数据数组（向后兼容返回类型）
  async fetchTemplates(opts = {}) {
    await this.init();
    if (this.mode === "browser") return this._browserFs.fetchTemplates(opts);
    const page = await this.queryTemplates(opts);
    return page.templates || [];
  }

  // @section fetch_template | 双模式懒加载单个完整内置模板载荷并维护 64 项客户端 LRU 缓存
  async fetchTemplate(idOrFile) {
    await this.init();
    const raw = String(idOrFile || "").trim();
    if (!raw) return null;
    if (this.mode === "browser") return this._browserFs.fetchTemplate(raw);
    const cacheKey = raw.toLowerCase();
    if (this._serverTemplateCache.has(cacheKey)) {
      const hit = this._serverTemplateCache.get(cacheKey);
      this._serverTemplateCache.delete(cacheKey);
      this._serverTemplateCache.set(cacheKey, hit);
      return structuredClone(hit);
    }
    try {
      const res = await this._json(`/api/templates/item?id=${encodeURIComponent(raw)}`);
      const tpl = res?.template || null;
      if (tpl && typeof tpl === "object") {
        if (this._serverTemplateCache.size >= 64) {
          const oldest = this._serverTemplateCache.keys().next().value;
          if (oldest !== undefined) this._serverTemplateCache.delete(oldest);
        }
        this._serverTemplateCache.set(cacheKey, structuredClone(tpl));
        return tpl;
      }
    } catch {
      return null;
    }
    return null;
  }

  // @section fetch_template_stats | 直接从服务端统计接口拉取全部内置模板总量管线与多维分面计数
  async fetchTemplateStats() {
    await this.init();
    if (this.mode === "browser") return this._browserFs.fetchTemplateStats();
    if (this._serverTemplateStats) return this._serverTemplateStats;
    try {
      const res = await this._json("/api/templates/stats");
      const src = res?.stats && typeof res.stats === "object" ? res.stats : res;
      if (src && Number.isInteger(src.total)) {
        const pipelines = src.facets?.pipelines || {};
        const mc3d = Number.isInteger(src.mc3d) ? src.mc3d : (Number(pipelines.mc3d) || 0);
        const pixel = Number.isInteger(src.pixel) ? src.pixel : (Number(pipelines.pixel) || Math.max(0, src.total - mc3d));
        const curated = Number.isInteger(src.curated) ? src.curated : Math.min(26, src.total);
        const procedural = Number.isInteger(src.procedural) ? src.procedural : Math.max(0, src.total - curated);
        this._serverTemplateStats = {
          total: src.total,
          pixel,
          mc3d,
          curated,
          procedural,
          facets: src.facets || {}
        };
        return this._serverTemplateStats;
      }
    } catch {
      // Fallback to unfiltered metadata query when /api/templates/stats is unavailable
    }
    const page = await this.queryTemplates({ limit: 0 });
    const pipelines = page.facets?.pipelines || {};
    const mc3d = Number(pipelines.mc3d) || 0;
    const pixel = Number(pipelines.pixel) || Math.max(0, page.total - mc3d);
    const curated = Math.min(26, page.total);
    this._serverTemplateStats = {
      total: page.total,
      pixel,
      mc3d,
      curated,
      procedural: Math.max(0, page.total - curated),
      facets: page.facets || {}
    };
    return this._serverTemplateStats;
  }

  async fetchCatalog() {
    await this.init();
    if (this.mode === "browser") return this._browserFs.fetchCatalog();
    const res = await this._json("/api/catalog");
    return res.catalog || { hidden: [], customPalettes: [] };
  }

  async saveCatalog(catalog) {
    await this.init();
    if (this.mode === "browser") return this._browserFs.saveCatalog(catalog);
    return this._json("/api/catalog", {
      method: "PUT",
      body: JSON.stringify(catalog)
    });
  }

  async fetchShapes() {
    await this.init();
    if (this.mode === "browser") return this._browserFs.fetchShapes();
    const res = await this._json("/api/shapes");
    return res.shapes || [];
  }

  async saveShape(shape) {
    await this.init();
    if (this.mode === "browser") return this._browserFs.saveShape(shape);
    const res = await this._json("/api/shapes", {
      method: "POST",
      body: JSON.stringify({ shape })
    });
    return res;
  }

  async deleteShape(id) {
    await this.init();
    if (this.mode === "browser") return this._browserFs.deleteShape(id);
    const res = await this._json(`/api/shapes?id=${encodeURIComponent(id)}`, {
      method: "DELETE"
    });
    return res.shapes || [];
  }

  async exportSketchRequest(payload) {
    await this.init();
    if (this.mode === "browser") return this._browserFs.exportSketchRequest(payload);
    return this._json("/api/shapes/sketch-request", {
      method: "POST",
      body: JSON.stringify(payload)
    });
  }

  async fetchAiConfig() {
    await this.init();
    if (this.mode === "browser") return this._browserFs.fetchAiConfig();
    const res = await this._json("/api/ai/config");
    return res.config;
  }

  async saveAiConfig(patch) {
    await this.init();
    if (this.mode === "browser") return this._browserFs.saveAiConfig(patch);
    const res = await this._json("/api/ai/config", {
      method: "PUT",
      body: JSON.stringify(patch)
    });
    return res.config;
  }

  async testAiConnection(draft = {}, { signal = null } = {}) {
    await this.init();
    if (this.mode === "browser") return this._browserFs.testAiConnection(draft, { signal });
    let res;
    try {
      res = await fetch("/api/ai/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
        signal
      });
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) {
        return { ok: false, cancelled: true, error: "已取消连通性测试" };
      }
      return { ok: false, error: `无法连接本地 VFX Studio 服务（${err?.message || "Failed to fetch"}）` };
    }
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok) {
      return { ...data, ok: false, error: data.error || `HTTP ${res.status}` };
    }
    return data;
  }

  async fetchGeneratedManifest() {
    await this.init();
    if (this.mode === "browser") return this._browserFs.fetchGeneratedManifest();
    const res = await this._json("/api/generated/manifest");
    return res.assets || [];
  }

  async deleteGeneratedAsset(kind, id) {
    await this.init();
    if (this.mode === "browser") return this._browserFs.deleteGeneratedAsset(kind, id);
    const res = await this._json(`/api/generated/entry?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`, {
      method: "DELETE"
    });
    return res.assets || [];
  }

  async revertGeneratedAsset(kind, id) {
    await this.init();
    if (this.mode === "browser") return this._browserFs.revertGeneratedAsset(kind, id);
    return this._json("/api/generated/revert", {
      method: "POST",
      body: JSON.stringify({ kind, id })
    });
  }

  async requestGenerateHandoff(jobId, { signal = null } = {}) {
    await this.init();
    if (this.mode === "browser") return this._browserFs.requestGenerateHandoff(jobId, { signal });
    if (!jobId) return { ok: false };
    return this._json("/api/generate/handoff", {
      method: "POST",
      body: JSON.stringify({ jobId }),
      signal
    });
  }

  // @section export_mc3d | 请求导出三维资源包并在浏览器模式直出标准 ZIP
  async exportMc3d(fileObj, { namespace = "pixvfx", outSubdir = null, signal = null } = {}) {
    await this.init();
    if (this.mode === "browser") {
      return this._browserFs.exportMc3d(fileObj, { namespace, outSubdir, signal });
    }
    let res;
    try {
      res = await fetch("/api/export/mc3d", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file: fileObj, namespace, outSubdir }),
        signal
      });
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) {
        const ce = new Error("请求已取消");
        ce.cancelled = true;
        throw ce;
      }
      throw new Error(`连接本地 VFX Studio 服务中断（${err?.message || "Failed to fetch"}），请确认服务仍在运行后重试`);
    }

    let data = null;
    try {
      data = await res.json();
    } catch {
      throw new Error(`导出响应解析失败（HTTP ${res.status}）`);
    }

    const isObj = Boolean(data && typeof data === "object" && !Array.isArray(data));
    const hasRelOutDir = isObj && typeof data.relOutDir === "string" && data.relOutDir.trim().length > 0;
    const hasValidation = isObj && Boolean(data.validation && typeof data.validation === "object" && !Array.isArray(data.validation));
    if (res.ok && (hasRelOutDir || hasValidation)) {
      return data;
    }

    const errList = isObj && Array.isArray(data.errors)
      ? data.errors.map(item => String(item ?? "").trim()).filter(Boolean)
      : (hasValidation && Array.isArray(data.validation.errors)
          ? data.validation.errors.map(item => String(item ?? "").trim()).filter(Boolean)
          : []);
    const baseErr = isObj && typeof data.error === "string" && data.error.trim() ? data.error.trim() : "";
    let detail = "";
    if (baseErr && errList.length) {
      const summary = errList.slice(0, 3).join("；") + (errList.length > 3 ? ` 等 ${errList.length} 项` : "");
      detail = `${baseErr}：${summary}`;
    } else if (errList.length) {
      detail = errList.slice(0, 3).join("；") + (errList.length > 3 ? ` 等 ${errList.length} 项` : "");
    } else if (baseErr) {
      detail = baseErr;
    } else {
      detail = !res.ok ? `HTTP ${res.status}` : "导出响应缺少输出目录";
    }
    const err = new Error(detail);
    err.status = res.status;
    if (errList.length) err.errors = errList;
    throw err;
  }

  // @section generate_asset | 代理文生特效流式接口或在浏览器模式调用本地离线或直连合成器
  async generateAsset(
    targetKind,
    prompt,
    {
      mode = "fast",
      customAudio = false,
      editAsset = null,
      sketchContext = null,
      regenerateWithSketch = false,
      resumeThinking = "",
      resumeCode = "",
      onMeta = null,
      onProgress = null,
      signal = null
    } = {}
  ) {
    await this.init();
    if (this.mode === "browser") {
      return this._browserFs.generateAsset(targetKind, prompt, {
        mode,
        customAudio,
        editAsset,
        sketchContext,
        regenerateWithSketch,
        resumeThinking,
        resumeCode,
        onMeta,
        onProgress,
        signal
      });
    }

    let res;
    try {
      res = await fetch("/api/generate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/x-ndjson, application/json"
        },
        body: JSON.stringify({
          targetKind,
          prompt,
          mode,
          customAudio,
          editAsset,
          sketchContext,
          regenerateWithSketch,
          resumeThinking,
          resumeCode
        }),
        signal
      });
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) {
        const ce = new Error("已取消生成");
        ce.cancelled = true;
        throw ce;
      }
      throw new Error(`连接本地 VFX Studio 服务中断（${err?.message || "Failed to fetch"}），请确认服务仍在运行后重试`);
    }

    const ct = String(res.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("application/x-ndjson") || !res.body?.getReader) {
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        const ge = new Error(data.error || (data.errors ? data.errors.join("; ") : `HTTP ${res.status}`));
        ge.resumeDraft = data.resumeDraft || null;
        throw ge;
      }
      return data;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buf = "";
    let finalResult = null;

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let msg = null;
          try { msg = JSON.parse(trimmed); } catch { continue; }
          if (msg.type === "meta") {
            onMeta?.(msg);
          } else if (msg.type === "progress") {
            onProgress?.(msg);
          } else if (msg.type === "result") {
            finalResult = msg.data;
          }
        }
      }
      buf += decoder.decode();
    } catch (err) {
      reader.cancel().catch(() => {});
      if (err?.name === "AbortError" || signal?.aborted) {
        const ce = new Error("已取消生成");
        ce.cancelled = true;
        throw ce;
      }
      throw new Error(`生成流意外中断（${err?.message || "stream closed"}），请重试`);
    }
    if (buf.trim()) {
      try {
        const msg = JSON.parse(buf.trim());
        if (msg.type === "meta") onMeta?.(msg);
        else if (msg.type === "progress") onProgress?.(msg);
        else if (msg.type === "result") finalResult = msg.data;
      } catch {}
    }

    if (!finalResult) {
      throw new Error(res.ok ? "生成流提前结束，未收到最终结果，请重试" : `生成失败（HTTP ${res.status}）`);
    }
    if (finalResult.cancelled) {
      const ce = new Error("已取消生成");
      ce.cancelled = true;
      ce.resumeDraft = finalResult.resumeDraft || null;
      throw ce;
    }
    if (finalResult.ok === false) {
      const ge = new Error(finalResult.error || "生成失败");
      ge.resumeDraft = finalResult.resumeDraft || null;
      throw ge;
    }
    return finalResult;
  }

  async readFile(relPath) {
    await this.init();
    if (this.mode === "browser") return this._browserFs.readFile(relPath);
    const res = await this._json(`/api/fs/file?path=${encodeURIComponent(relPath)}`);
    return res.data;
  }

  async writeFile(relPath, fileObj) {
    await this.init();
    if (this.mode === "browser") return this._browserFs.writeFile(relPath, fileObj);
    return this._json(`/api/fs/file?path=${encodeURIComponent(relPath)}`, {
      method: "PUT",
      body: JSON.stringify(fileObj)
    });
  }

  async mkdir(relPath) {
    await this.init();
    if (this.mode === "browser") return this._browserFs.mkdir(relPath);
    return this._json("/api/fs/mkdir", {
      method: "POST",
      body: JSON.stringify({ path: relPath })
    });
  }

  async move(from, to) {
    await this.init();
    if (this.mode === "browser") return this._browserFs.move(from, to);
    return this._json("/api/fs/move", {
      method: "POST",
      body: JSON.stringify({ from, to })
    });
  }

  async remove(relPath) {
    await this.init();
    this.cancelSave(relPath);
    this.cancelSavesUnder(relPath);
    const pending = this._inFlight.get(relPath);
    if (pending) await pending.catch(() => {});
    const prefix = `${relPath}/`;
    const childPending = [];
    for (const [k, p] of this._inFlight) {
      if (k.startsWith(prefix)) childPending.push(p.catch(() => {}));
    }
    if (childPending.length) await Promise.all(childPending);
    if (this.mode === "browser") return this._browserFs.remove(relPath);
    return this._json(`/api/fs/entry?path=${encodeURIComponent(relPath)}`, {
      method: "DELETE"
    });
  }

  // @section workspace_utilities | 提供浏览器工作区重置打包导出与外部工程导入工具方法
  async resetBrowserWorkspace() {
    await this.init();
    if (this.mode !== "browser") {
      throw new Error("当前处于本地服务端模式，不支持重置浏览器虚拟工作区");
    }
    for (const timer of this._timers.values()) clearTimeout(timer);
    this._timers.clear();
    return this._browserFs.resetBrowserWorkspace();
  }

  async exportWorkspaceZip() {
    await this.init();
    if (this.mode === "browser") {
      return this._browserFs.exportWorkspaceZip();
    }
    const tree = await this.fetchTree();
    const paths = collectTreeFilePaths(tree).sort((a, b) => a.localeCompare(b));
    const entries = [];
    for (const rel of paths) {
      const data = await this.readFile(rel);
      entries.push({ name: rel, data: JSON.stringify(data, null, 2) });
    }
    const catalog = await this.fetchCatalog().catch(() => ({ hidden: [], customPalettes: [] }));
    if (catalog.hidden?.length || catalog.customPalettes?.length) {
      entries.push({ name: "meta/catalog.json", data: JSON.stringify(catalog, null, 2) });
    }
    const shapes = await this.fetchShapes().catch(() => []);
    if (shapes.length) {
      entries.push({ name: "meta/custom-shapes.json", data: JSON.stringify({ shapes }, null, 2) });
    }
    const { encodeZip } = await import("../sdk/export/zip.js");
    const bytes = encodeZip(entries, { comment: "Anormal VFX Studio Workspace Export" });
    const filename = `anormal-vfx-workspace-${new Date().toISOString().slice(0, 10)}.zip`;
    const downloaded = triggerZipDownload(bytes, filename);
    return {
      ok: true,
      filename,
      bytes,
      fileCount: entries.length,
      totalBytes: bytes.byteLength,
      downloaded
    };
  }

  async importProjectFile(relPath, fileObj) {
    await this.init();
    if (this.mode === "browser") {
      return this._browserFs.importProjectFile(relPath, fileObj);
    }
    if (!fileObj || typeof fileObj !== "object" || Array.isArray(fileObj)) {
      throw new Error("导入内容必须是合法的 JSON 对象");
    }
    const normalizedObj = fileObj.format === "vfx-file/1" ? structuredClone(fileObj) : migrateFromVfxGraph(fileObj);
    const rawRel = typeof relPath === "string" && relPath.trim() ? relPath.trim() : "imported_vfx.vfx.json";
    const finalRel = rawRel.endsWith(".vfx.json") ? rawRel : `${rawRel}.vfx.json`;
    const res = await this.writeFile(finalRel, normalizedObj);
    return { ok: true, path: res.path || finalRel, data: normalizedObj };
  }

  /**
   * Schedule a debounced write (1000ms) for `relPath`.
   */
  scheduleSave(relPath, getLatestObj, onSaved) {
    if (this._timers.has(relPath)) clearTimeout(this._timers.get(relPath));
    this._timers.set(
      relPath,
      setTimeout(() => {
        this._timers.delete(relPath);
        const latest = getLatestObj();
        if (latest) this.saveNow(relPath, latest, onSaved);
      }, 1000)
    );
  }

  cancelSave(relPath) {
    if (this._timers.has(relPath)) {
      clearTimeout(this._timers.get(relPath));
      this._timers.delete(relPath);
    }
  }

  cancelSavesUnder(folderPath) {
    const prefix = `${folderPath}/`;
    for (const [k, timer] of this._timers) {
      if (k === folderPath || k.startsWith(prefix)) {
        clearTimeout(timer);
        this._timers.delete(k);
      }
    }
  }

  async saveNow(relPath, fileObj, onSaved) {
    this.cancelSave(relPath);
    const seq = (this._saveSeq.get(relPath) || 0) + 1;
    this._saveSeq.set(relPath, seq);
    this.onStatus(relPath, "saving");

    const prev = this._inFlight.get(relPath);
    const run = (async () => {
      if (prev) await prev.catch(() => {});
      return this.writeFile(relPath, fileObj);
    })();
    this._inFlight.set(relPath, run);

    try {
      const res = await run;
      const isLatest = this._saveSeq.get(relPath) === seq && !this._timers.has(relPath);
      if (isLatest) {
        this.onStatus(relPath, "saved");
      }
      if (onSaved) onSaved(null, res);
      return true;
    } catch (err) {
      if (this._saveSeq.get(relPath) === seq) {
        this.onStatus(relPath, "error", err.message);
      }
      this.onError(err.message);
      if (onSaved) onSaved(err);
      return false;
    } finally {
      if (this._inFlight.get(relPath) === run) {
        this._inFlight.delete(relPath);
      }
    }
  }
}
