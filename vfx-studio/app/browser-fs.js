/**
 * Browser-side Virtual Project Filesystem for VFX Studio Standalone Mode.
 * - IndexedDB persistence (`anormal-vfx-studio-v1`, object stores: `files`, `meta`)
 * - Graceful in-memory + localStorage fallback for Node unit tests & private browsing
 * - Built-in 26 template loader with manifest support & curated starter workspace
 * - Strict .vfx.json schema validation, catalog/shapes persistence, MC 3D ZIP & workspace ZIP export
 * Strictly browser-safe: zero node:*, zero unguarded Buffer, zero Math.random().
 */
import { createRegistry } from "../sdk/assets/registry.js";
import { createVfxFile, migrateFromVfxGraph, validateVfxFile } from "../sdk/core/vfx-file.js";

const BROWSER_AI_STORAGE_KEY = "anormal_vfx_browser_ai_cfg_v1";
const VALID_BROWSER_PROVIDERS = new Set(["offline", "openai", "anthropic"]);
let _browserAiMod = null;
let _browserAiPromise = null;

// @section load_browser_ai | 按需惰性加载浏览器端离线与直连 AI 合成引擎模块
async function loadBrowserAi() {
  if (_browserAiMod) return _browserAiMod;
  if (!_browserAiPromise) {
    _browserAiPromise = import("./browser-ai.js").then(mod => {
      _browserAiMod = mod;
      return mod;
    }).catch(err => {
      _browserAiPromise = null;
      throw err;
    });
  }
  return _browserAiPromise;
}

// @section read_browser_ai_config_lite | 轻量化读取脱敏 AI 通道元配置避免首屏加载合成引擎
function readBrowserAiConfigLite() {
  let saved = {};
  try {
    const raw = typeof globalThis.localStorage !== "undefined" && globalThis.localStorage
      ? globalThis.localStorage.getItem(BROWSER_AI_STORAGE_KEY)
      : null;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) saved = parsed;
    }
  } catch {}
  const provider = VALID_BROWSER_PROVIDERS.has(saved.provider) ? saved.provider : "offline";
  return {
    browserMode: true,
    provider,
    activeProvider: provider,
    providers: ["offline", "openai", "anthropic"],
    baseUrl: typeof saved.baseUrl === "string" && saved.baseUrl.trim() ? saved.baseUrl.trim() : "https://openrouter.ai/api/v1",
    apiKey: "",
    apiKeyMasked: "",
    hasApiKey: false,
    model: typeof saved.model === "string" && saved.model.trim() ? saved.model.trim() : "openai/gpt-4o-mini",
    anthropicBaseUrl: typeof saved.anthropicBaseUrl === "string" && saved.anthropicBaseUrl.trim()
      ? saved.anthropicBaseUrl.trim()
      : "https://api.anthropic.com",
    anthropicApiKey: "",
    anthropicApiKeyMasked: "",
    hasAnthropicApiKey: false,
    anthropicModel: typeof saved.anthropicModel === "string" && saved.anthropicModel.trim()
      ? saved.anthropicModel.trim()
      : "claude-sonnet-4-20250514",
    anthropicVersion: typeof saved.anthropicVersion === "string" && saved.anthropicVersion.trim()
      ? saved.anthropicVersion.trim()
      : "2023-06-01",
    cliTool: "claude",
    cliModel: "sonnet",
    codexHttpProvider: "",
    detectedClis: []
  };
}

export const IDB_NAME = "anormal-vfx-studio-v1";
export const IDB_VERSION = 1;
export const FALLBACK_STORAGE_KEY = "anormal_vfx_studio_vfs_fallback_v1";

const ASSET_ID_RX = /^[a-z0-9_-]{1,64}$/i;
const HEX_COLOR_RX = /^#[0-9a-f]{6}$/i;
const WIN_RESERVED_NAME_RX = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const MAX_FALLBACK_LS_CHARS = 1_500_000;

export const BUILTIN_TEMPLATE_FILES = Object.freeze([
  "aoe_gravity.vfx.json",
  "aoe_holy_judgment.vfx.json",
  "aoe_meteor_impact.vfx.json",
  "aoe_nuclear.vfx.json",
  "attack_blood_cleave.vfx.json",
  "attack_crescent.vfx.json",
  "attack_flame_slash.vfx.json",
  "attack_water_tide.vfx.json",
  "attack_wind_gale.vfx.json",
  "cast_gather.vfx.json",
  "cast_magic_sigil.vfx.json",
  "impact_hit_burst.vfx.json",
  "impact_ice_shatter.vfx.json",
  "impact_thunder_spark.vfx.json",
  "mc3d_cyber_rune_slash.vfx.json",
  "mc3d_hex_aegis_beam.vfx.json",
  "mc3d_ink_gold_crescent.vfx.json",
  "mc3d_molten_slash.vfx.json",
  "movement_dash.vfx.json",
  "projectile_arcane_bolt.vfx.json",
  "projectile_fireball.vfx.json",
  "projectile_frost_arrow.vfx.json",
  "projectile_laser_beam.vfx.json",
  "status_burn_aura.vfx.json",
  "status_frost_orbit.vfx.json",
  "status_holy_shield.vfx.json"
]);

export const DEFAULT_STARTER_SAMPLES = Object.freeze([
  "attack_crescent.vfx.json",
  "attack_flame_slash.vfx.json",
  "mc3d_molten_slash.vfx.json",
  "mc3d_hex_aegis_beam.vfx.json",
  "projectile_fireball.vfx.json",
  "status_frost_orbit.vfx.json"
]);

let _idSeq = 1;

// @section make_unique_token | 生成浏览器安全短唯一标识符且不依赖 Math.random
function makeUniqueToken(prefix = "id") {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `${prefix}_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
  }
  const seq = (_idSeq++).toString(36).padStart(4, "0");
  return `${prefix}_${Date.now().toString(36)}_${seq}`;
}

// @section trim_char_ends | 以线性扫描移除字符串首尾指定字符避免正则回溯
function trimCharEnds(str, ch) {
  const code = ch.charCodeAt(0);
  let start = 0;
  let end = str.length;
  while (start < end && str.charCodeAt(start) === code) start++;
  while (end > start && str.charCodeAt(end - 1) === code) end--;
  return str.slice(start, end);
}

// @section normalize_virtual_path | 校验并规范化虚拟项目目录内相对路径
export function normalizeVirtualPath(relInput, { requireVfxExt = false } = {}) {
  if (typeof relInput !== "string" || !relInput.trim()) {
    throw new Error("Path is required");
  }
  if (/[\x00-\x1f]/.test(relInput) || /^[a-zA-Z]:/.test(relInput) || relInput.startsWith("/") || relInput.startsWith("\\")) {
    throw new Error("Forbidden path");
  }
  const normalized = trimCharEnds(relInput.replace(/\\/g, "/"), "/");
  const segments = normalized.split("/").filter(Boolean);
  if (
    !segments.length
    || segments.some(s => s === "." || s === ".." || s.startsWith(".") || /[<>:"|?*]/.test(s) || /[ .]$/.test(s) || WIN_RESERVED_NAME_RX.test(s))
  ) {
    throw new Error("Forbidden path traversal");
  }
  const cleanRel = segments.join("/");
  if (requireVfxExt && !cleanRel.endsWith(".vfx.json")) {
    throw new Error("Only .vfx.json files are permitted");
  }
  return { rel: cleanRel, segments };
}

// @section is_valid_custom_palette | 校验自定义七阶色板对象结构
export function isValidCustomPalette(p) {
  return Boolean(
    p
    && typeof p === "object"
    && !Array.isArray(p)
    && typeof p.id === "string"
    && ASSET_ID_RX.test(p.id)
    && typeof p.name === "string"
    && p.name.trim().length > 0
    && Array.isArray(p.colors)
    && p.colors.length === 7
    && p.colors.every(c => typeof c === "string" && HEX_COLOR_RX.test(c))
  );
}

// @section trigger_browser_download | 在浏览器环境中触发二进制或文本 Blob 下载
function triggerBrowserDownload(data, filename, mimeType) {
  if (typeof globalThis.document === "undefined" || typeof globalThis.Blob === "undefined" || typeof globalThis.URL?.createObjectURL !== "function") {
    return false;
  }
  try {
    const blob = data instanceof Blob ? data : new Blob([data], { type: mimeType });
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

// @section safe_slug | 将工程名清洗为跨平台安全导出文件名前缀
function safeSlug(name, fallback = "vfx") {
  const replaced = String(name || "").replace(/[\x00-\x1f\\/:*?"<>|\s]+/g, "_");
  const cleaned = trimCharEnds(trimCharEnds(replaced, "."), "_").slice(0, 64);
  return cleaned || fallback;
}

// @section kv_storage_adapter | 封装 IndexedDB 与内存本地存储回退的统一异步键值引擎
class VirtualStorageAdapter {
  constructor({ dbName = IDB_NAME, fallbackKey = FALLBACK_STORAGE_KEY, forceMemory = false } = {}) {
    this.dbName = dbName;
    this.fallbackKey = fallbackKey;
    this.forceMemory = Boolean(forceMemory);
    this.db = null;
    this.backend = "memory";
    this._readyPromise = null;
    this._filesMap = new Map();
    this._metaMap = new Map();
  }

  // @section kv_storage_adapter:init | 优先初始化 IndexedDB 并在不可用时回退至内存与 localStorage
  async init() {
    if (this._readyPromise) return this._readyPromise;
    this._readyPromise = (async () => {
      if (!this.forceMemory && typeof globalThis.indexedDB !== "undefined" && globalThis.indexedDB) {
        try {
          this.db = await this._openIndexedDb();
          this.backend = "indexeddb";
          return this.backend;
        } catch {
          this.db = null;
        }
      }
      this.backend = "memory";
      this._hydrateFromLocalStorage();
      return this.backend;
    })();
    return this._readyPromise;
  }

  _openIndexedDb() {
    return new Promise((resolve, reject) => {
      let req;
      try {
        req = globalThis.indexedDB.open(this.dbName, IDB_VERSION);
      } catch (err) {
        reject(err);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("files")) {
          db.createObjectStore("files", { keyPath: "path" });
        }
        if (!db.objectStoreNames.contains("meta")) {
          db.createObjectStore("meta", { keyPath: "key" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("Failed to open IndexedDB"));
      req.onblocked = () => reject(new Error("IndexedDB open blocked"));
    });
  }

  _hydrateFromLocalStorage() {
    if (this.forceMemory) return;
    try {
      if (typeof globalThis.localStorage === "undefined" || !globalThis.localStorage) return;
      const raw = globalThis.localStorage.getItem(this.fallbackKey);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.files)) {
        for (const rec of parsed.files) {
          if (rec && typeof rec.path === "string") this._filesMap.set(rec.path, rec);
        }
      }
      if (Array.isArray(parsed?.meta)) {
        for (const rec of parsed.meta) {
          if (rec && typeof rec.key === "string") this._metaMap.set(rec.key, rec.value);
        }
      }
    } catch {}
  }

  _persistFallbackLocalStorage() {
    if (this.forceMemory || this.backend !== "memory") return;
    try {
      if (typeof globalThis.localStorage === "undefined" || !globalThis.localStorage) return;
      const payload = JSON.stringify({
        files: [...this._filesMap.values()],
        meta: [...this._metaMap.entries()].map(([key, value]) => ({ key, value }))
      });
      if (payload.length <= MAX_FALLBACK_LS_CHARS) {
        globalThis.localStorage.setItem(this.fallbackKey, payload);
      }
    } catch {}
  }

  _idbTx(storeName, mode, op) {
    return new Promise((resolve, reject) => {
      try {
        const tx = this.db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const req = op(store);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error(`IDB ${storeName} op failed`));
      } catch (err) {
        reject(err);
      }
    });
  }

  async getFile(relPath) {
    await this.init();
    if (this.db) return (await this._idbTx("files", "readonly", s => s.get(relPath))) || null;
    const rec = this._filesMap.get(relPath);
    return rec ? structuredClone(rec) : null;
  }

  async putFile(record) {
    await this.init();
    const copy = structuredClone(record);
    if (this.db) {
      await this._idbTx("files", "readwrite", s => s.put(copy));
      return;
    }
    this._filesMap.set(copy.path, copy);
    this._persistFallbackLocalStorage();
  }

  async deleteFile(relPath) {
    await this.init();
    if (this.db) {
      await this._idbTx("files", "readwrite", s => s.delete(relPath));
      return;
    }
    this._filesMap.delete(relPath);
    this._persistFallbackLocalStorage();
  }

  async getAllFiles() {
    await this.init();
    if (this.db) return (await this._idbTx("files", "readonly", s => s.getAll())) || [];
    return [...this._filesMap.values()].map(r => structuredClone(r));
  }

  async clearFiles() {
    await this.init();
    if (this.db) {
      await this._idbTx("files", "readwrite", s => s.clear());
      return;
    }
    this._filesMap.clear();
    this._persistFallbackLocalStorage();
  }

  async getMeta(key, fallback = null) {
    await this.init();
    if (this.db) {
      const rec = await this._idbTx("meta", "readonly", s => s.get(key));
      return rec !== undefined && rec !== null ? rec.value : fallback;
    }
    return this._metaMap.has(key) ? structuredClone(this._metaMap.get(key)) : fallback;
  }

  async putMeta(key, value) {
    await this.init();
    const copy = structuredClone(value);
    if (this.db) {
      await this._idbTx("meta", "readwrite", s => s.put({ key, value: copy }));
      return;
    }
    this._metaMap.set(key, copy);
    this._persistFallbackLocalStorage();
  }
}

// @section browser_project_fs_class | 浏览器端虚拟项目文件系统与模板导出后端
export class BrowserProjectFS {
  constructor(opts = {}) {
    this.storage = new VirtualStorageAdapter({
      dbName: opts.dbName || IDB_NAME,
      fallbackKey: opts.fallbackKey || FALLBACK_STORAGE_KEY,
      forceMemory: Boolean(opts.forceMemory)
    });
    this._templateLoader = typeof opts.templateLoader === "function" ? opts.templateLoader : null;
    this._templateListCache = null;
    this._templateDataCache = new Map();
    this._bundlePromise = null;
    this._initPromise = null;
  }

  // @section browser_fs_init | 初始化虚拟存储引擎并按需预置精选示例工作区
  async init() {
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      await this.storage.init();
      const existingFiles = await this.storage.getAllFiles();
      const seeded = await this.storage.getMeta("workspaceSeeded", false);
      if (existingFiles.length === 0 && !seeded) {
        await this._seedStarterWorkspace();
      }
      return this;
    })();
    return this._initPromise;
  }

  // @section hydrate_template_bundle | 通过单次请求预热静态发布打包的全部内置模板减少冷启动延迟
  async _tryHydrateTemplateBundle() {
    if (this._templateLoader || this._templateDataCache.size >= BUILTIN_TEMPLATE_FILES.length) return false;
    if (this._bundlePromise) return this._bundlePromise;
    this._bundlePromise = (async () => {
      try {
        const bundleUrl = new URL("../sdk/templates/bundle.json", import.meta.url);
        if (bundleUrl.protocol !== "http:" && bundleUrl.protocol !== "https:") return false;
        const res = await fetch(bundleUrl);
        if (!res.ok) return false;
        const ct = String(res.headers.get("content-type") || "").toLowerCase();
        if (!ct.includes("application/json")) return false;
        const parsed = await res.json();
        const map = parsed?.templates;
        if (!map || typeof map !== "object" || Array.isArray(map)) return false;
        const names = [];
        for (const [fileName, obj] of Object.entries(map)) {
          if (typeof fileName === "string" && fileName.endsWith(".vfx.json") && obj && typeof obj === "object") {
            this._templateDataCache.set(fileName, structuredClone(obj));
            names.push(fileName);
          }
        }
        if (names.length > 0) {
          this._templateListCache = names.sort();
          return true;
        }
      } catch {}
      return false;
    })();
    return this._bundlePromise;
  }

  // @section load_template_manifest | 加载模板索引清单并回退至内置 26 套模板列表
  async _loadTemplateFileList() {
    if (this._templateListCache) return this._templateListCache;
    if (await this._tryHydrateTemplateBundle() && this._templateListCache) {
      return this._templateListCache;
    }
    try {
      const manifestUrl = new URL("../sdk/templates/index.json", import.meta.url);
      if (manifestUrl.protocol === "http:" || manifestUrl.protocol === "https:") {
        const res = await fetch(manifestUrl);
        if (res.ok) {
          const ct = String(res.headers.get("content-type") || "").toLowerCase();
          if (ct.includes("application/json")) {
            const parsed = await res.json();
            const rawList = Array.isArray(parsed)
              ? parsed
              : (Array.isArray(parsed?.templates) ? parsed.templates : (Array.isArray(parsed?.files) ? parsed.files : []));
            const names = rawList
              .map(item => (typeof item === "string" ? item : (item?.fileName || item?.file || (item?.id ? `${item.id}.vfx.json` : ""))))
              .filter(name => typeof name === "string" && name.endsWith(".vfx.json"));
            if (names.length > 0) {
              this._templateListCache = [...new Set(names)];
              return this._templateListCache;
            }
          }
        }
      }
    } catch {}
    this._templateListCache = [...BUILTIN_TEMPLATE_FILES];
    return this._templateListCache;
  }

  // @section load_single_template | 读取并缓存单个内置模板的 vfx.json 工程数据
  async _loadSingleTemplate(fileName) {
    if (this._templateDataCache.has(fileName)) {
      return structuredClone(this._templateDataCache.get(fileName));
    }
    let data = null;
    if (this._templateLoader) {
      data = await this._templateLoader(fileName);
    } else {
      try {
        const tplUrl = new URL(`../sdk/templates/${fileName}`, import.meta.url);
        if (tplUrl.protocol === "http:" || tplUrl.protocol === "https:") {
          const res = await fetch(tplUrl);
          if (res.ok) data = await res.json();
        }
      } catch {}
    }
    if (data && typeof data === "object") {
      this._templateDataCache.set(fileName, structuredClone(data));
      return structuredClone(data);
    }
    return null;
  }

  // @section seed_starter_workspace | 首次启动时向虚拟工作区写入精选可编辑示例工程
  async _seedStarterWorkspace() {
    const now = new Date().toISOString();
    await this.storage.putFile({ kind: "folder", path: "samples", updatedAt: now });
    await this._tryHydrateTemplateBundle();
    const loadedStarters = await Promise.all(
      DEFAULT_STARTER_SAMPLES.map(async fileName => ({
        fileName,
        tplData: await this._loadSingleTemplate(fileName)
      }))
    );
    let seededCount = 0;
    for (const { fileName, tplData } of loadedStarters) {
      if (!tplData) continue;
      const copy = structuredClone(tplData);
      copy.meta = { ...(copy.meta || {}), source: "template", updatedAt: now };
      await this.storage.putFile({
        kind: "file",
        path: `samples/${fileName}`,
        data: copy,
        updatedAt: now
      });
      seededCount++;
    }
    if (seededCount === 0) {
      // Offline / Node test fallback when HTTP template fetch is unavailable
      const fallbackCurve = createVfxFile("curve", { name: "月牙挥砍示例" });
      fallbackCurve.meta = { ...(fallbackCurve.meta || {}), source: "template", updatedAt: now };
      await this.storage.putFile({
        kind: "file",
        path: "samples/attack_crescent.vfx.json",
        data: fallbackCurve,
        updatedAt: now
      });
    }
    await this.storage.putMeta("workspaceSeeded", true);
  }

  // @section build_browser_registry | 合并工程内嵌与目录自定义色板构建浏览器资产注册表
  async buildBrowserRegistry(fileObj = null) {
    const inlinePalettes = Array.isArray(fileObj?.customPalettes)
      ? fileObj.customPalettes.filter(p => (
        p && typeof p.id === "string" && p.id.trim()
        && ((Array.isArray(p.colors) && p.colors.length === 7)
          || (p.derive && typeof p.derive === "object" && !Array.isArray(p.derive)))
      ))
      : [];
    const catalog = await this.fetchCatalog();
    return createRegistry([...inlinePalettes, ...(catalog.customPalettes || [])]);
  }

  // @section ensure_ancestor_folders | 递归补全目标路径之上的全部虚拟目录记录
  async _ensureAncestorFolders(segments) {
    const now = new Date().toISOString();
    let acc = "";
    for (let i = 0; i < segments.length - 1; i++) {
      acc = acc ? `${acc}/${segments[i]}` : segments[i];
      const existing = await this.storage.getFile(acc);
      if (existing && existing.kind === "file") {
        throw new Error(`Parent path "${acc}" is an existing file`);
      }
      if (!existing) {
        await this.storage.putFile({ kind: "folder", path: acc, updatedAt: now });
      }
    }
  }

  // @section fetch_tree | 构建与服务端完全一致的项目目录树与文件元数据摘要
  async fetchTree() {
    await this.init();
    const allRecords = await this.storage.getAllFiles();
    const rootMap = new Map();

    const getOrCreateFolder = (folderPath) => {
      const segs = folderPath.split("/").filter(Boolean);
      let currentMap = rootMap;
      let acc = "";
      let folderNode = null;
      for (const seg of segs) {
        acc = acc ? `${acc}/${seg}` : seg;
        let existing = currentMap.get(acc);
        if (!existing) {
          existing = {
            type: "folder",
            kind: "dir",
            name: seg,
            path: acc,
            _childMap: new Map()
          };
          currentMap.set(acc, existing);
        }
        folderNode = existing;
        currentMap = existing._childMap;
      }
      return folderNode;
    };

    for (const rec of allRecords) {
      if (!rec?.path) continue;
      if (rec.kind === "folder") {
        getOrCreateFolder(rec.path);
      } else if (rec.kind === "file" && rec.path.endsWith(".vfx.json")) {
        const segs = rec.path.split("/").filter(Boolean);
        const fileName = segs[segs.length - 1];
        const parentPath = segs.slice(0, -1).join("/");
        const targetMap = parentPath ? getOrCreateFolder(parentPath)._childMap : rootMap;
        const parsed = rec.data && typeof rec.data === "object" ? rec.data : {};
        const displayName = parsed.name || fileName.replace(/\.vfx\.json$/, "");
        const elements = Array.isArray(parsed.elements) ? parsed.elements : [];
        const subtype = parsed.subtype || "";
        const pipeline = parsed.pipeline || "pixel";
        const category = parsed.category || "";
        const nodesCount = Array.isArray(parsed.graph?.nodes) ? parsed.graph.nodes.length : 0;
        targetMap.set(rec.path, {
          type: "file",
          kind: "file",
          fileName,
          name: displayName,
          path: rec.path,
          subtype,
          elements,
          updatedAt: rec.updatedAt || parsed.meta?.updatedAt || new Date().toISOString(),
          meta: {
            id: parsed.id || "",
            name: displayName,
            pipeline,
            category,
            subtype,
            elements,
            nodes: nodesCount
          }
        });
      }
    }

    const finalize = (map) => {
      const folders = [];
      const files = [];
      for (const node of map.values()) {
        if (node.type === "folder") {
          folders.push({
            type: "folder",
            kind: "dir",
            name: node.name,
            path: node.path,
            children: finalize(node._childMap)
          });
        } else {
          files.push(node);
        }
      }
      folders.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
      files.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
      return [...folders, ...files];
    };

    return finalize(rootMap);
  }

  // @section fetch_templates | 加载全部 26 套内置模板并返回与服务端兼容的对象数组
  async fetchTemplates() {
    await this.init();
    const fileList = await this._loadTemplateFileList();
    const loaded = await Promise.all(fileList.map(async fileName => {
      const data = await this._loadSingleTemplate(fileName);
      if (!data) return null;
      const id = fileName.replace(/\.vfx\.json$/, "");
      return {
        id,
        fileName,
        file: fileName,
        name: data.name || id,
        category: data.category || "",
        subtype: data.subtype || "",
        pipeline: data.pipeline || "pixel",
        elements: Array.isArray(data.elements) ? data.elements : [],
        data
      };
    }));
    const valid = loaded.filter(Boolean);
    valid.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    return valid;
  }

  // @section read_file | 从虚拟文件系统读取指定 .vfx.json 工程文件
  async readFile(relPath) {
    await this.init();
    const { rel } = normalizeVirtualPath(relPath, { requireVfxExt: true });
    const rec = await this.storage.getFile(rel);
    if (!rec || rec.kind !== "file" || !rec.data) {
      throw new Error("File not found");
    }
    return structuredClone(rec.data);
  }

  // @section write_file | 严格校验并持久化 .vfx.json 工程文件至虚拟文件系统
  async writeFile(relPath, fileObj) {
    await this.init();
    const { rel, segments } = normalizeVirtualPath(relPath, { requireVfxExt: true });
    const payload = fileObj?.data && fileObj.data.format ? fileObj.data : fileObj;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("Invalid file payload");
    }
    const existing = await this.storage.getFile(rel);
    if (existing && existing.kind === "folder") {
      throw new Error("A folder already exists at this path");
    }
    const reg = await this.buildBrowserRegistry(payload);
    const check = validateVfxFile(payload, reg);
    if (!check.ok) {
      throw new Error(check.errors.join("; "));
    }
    await this._ensureAncestorFolders(segments);
    const updatedAt = new Date().toISOString();
    const copy = structuredClone(payload);
    copy.meta = { ...(copy.meta || {}), updatedAt };
    await this.storage.putFile({
      kind: "file",
      path: rel,
      data: copy,
      updatedAt
    });
    return { ok: true, path: rel, updatedAt };
  }

  // @section mkdir | 在虚拟文件系统中递归创建目录
  async mkdir(relPath) {
    await this.init();
    const { rel, segments } = normalizeVirtualPath(relPath);
    const existing = await this.storage.getFile(rel);
    if (existing && existing.kind === "file") {
      throw new Error("A file already exists at this path");
    }
    await this._ensureAncestorFolders(segments);
    if (!existing) {
      await this.storage.putFile({ kind: "folder", path: rel, updatedAt: new Date().toISOString() });
    }
    return { ok: true, path: rel };
  }

  // @section move | 移动或重命名虚拟文件系统中的工程文件或目录子树
  async move(from, to) {
    await this.init();
    const src = normalizeVirtualPath(from);
    const dst = normalizeVirtualPath(to);
    const srcRec = await this.storage.getFile(src.rel);
    if (!srcRec) {
      throw new Error("Source does not exist");
    }
    if (src.rel === dst.rel) {
      return { ok: true, from: src.rel, to: dst.rel };
    }
    const dstRec = await this.storage.getFile(dst.rel);
    if (dstRec) {
      throw new Error("Destination already exists");
    }
    if (srcRec.kind === "file") {
      if (!dst.rel.endsWith(".vfx.json")) {
        throw new Error("Target file must end with .vfx.json");
      }
      await this._ensureAncestorFolders(dst.segments);
      await this.storage.putFile({ ...srcRec, path: dst.rel, updatedAt: new Date().toISOString() });
      await this.storage.deleteFile(src.rel);
      return { ok: true, from: src.rel, to: dst.rel };
    }
    // Folder move
    if (dst.rel.startsWith(`${src.rel}/`)) {
      throw new Error("Cannot move folder into itself");
    }
    await this._ensureAncestorFolders(dst.segments);
    const all = await this.storage.getAllFiles();
    const prefix = `${src.rel}/`;
    const affected = all.filter(r => r.path === src.rel || r.path.startsWith(prefix));
    for (const rec of affected) {
      const nextPath = rec.path === src.rel ? dst.rel : `${dst.rel}${rec.path.slice(src.rel.length)}`;
      await this.storage.putFile({ ...rec, path: nextPath });
    }
    for (const rec of affected) {
      await this.storage.deleteFile(rec.path);
    }
    return { ok: true, from: src.rel, to: dst.rel };
  }

  // @section remove | 删除虚拟文件系统中的指定工程文件或整个目录子树
  async remove(relPath) {
    await this.init();
    const { rel } = normalizeVirtualPath(relPath);
    const rec = await this.storage.getFile(rel);
    if (!rec) {
      throw new Error("Entry not found");
    }
    if (rec.kind === "file") {
      await this.storage.deleteFile(rel);
    } else {
      const all = await this.storage.getAllFiles();
      const prefix = `${rel}/`;
      for (const item of all) {
        if (item.path === rel || item.path.startsWith(prefix)) {
          await this.storage.deleteFile(item.path);
        }
      }
    }
    return { ok: true, deleted: rel };
  }

  // @section fetch_catalog | 读取持久化的隐藏节点列表与自定义七阶色板
  async fetchCatalog() {
    await this.init();
    const saved = await this.storage.getMeta("catalog", null);
    const hidden = Array.isArray(saved?.hidden)
      ? [...new Set(saved.hidden.filter(x => typeof x === "string"))]
      : [];
    const customPalettes = Array.isArray(saved?.customPalettes)
      ? saved.customPalettes
        .filter(isValidCustomPalette)
        .map(p => ({ ...p, name: p.name.trim(), colors: p.colors.map(c => c.toLowerCase()) }))
      : [];
    return { hidden, customPalettes };
  }

  // @section save_catalog | 校验合并并持久化节点库配置与自定义色板
  async saveCatalog(catalog = {}) {
    await this.init();
    const prev = await this.fetchCatalog();
    const hidden = Array.isArray(catalog?.hidden)
      ? [...new Set(catalog.hidden.filter(x => typeof x === "string"))]
      : prev.hidden;
    const customPalettes = Array.isArray(catalog?.customPalettes)
      ? catalog.customPalettes
        .filter(isValidCustomPalette)
        .map(p => ({ ...p, name: p.name.trim(), colors: p.colors.map(c => c.toLowerCase()) }))
      : prev.customPalettes;
    const merged = { hidden, customPalettes };
    await this.storage.putMeta("catalog", merged);
    return { ok: true, catalog: merged };
  }

  // @section fetch_shapes | 读取用户保存的多曲线自定义形态预设列表
  async fetchShapes() {
    await this.init();
    const saved = await this.storage.getMeta("customShapes", []);
    return Array.isArray(saved) ? saved : [];
  }

  // @section save_shape | 校验并新增或更新多曲线自定义形态预设
  async saveShape(shapeInput) {
    await this.init();
    const shape = shapeInput?.shape && typeof shapeInput.shape === "object" && !Array.isArray(shapeInput.shape)
      ? shapeInput.shape
      : shapeInput;
    if (!shape || typeof shape.name !== "string" || !shape.name.trim() || !Array.isArray(shape.curves)) {
      throw new Error("Invalid shape payload (requires name and curves array)");
    }
    if (shape.curves.length > 200) {
      throw new Error("Too many curves in shape (max 200)");
    }
    if (shape.id !== undefined && (typeof shape.id !== "string" || !ASSET_ID_RX.test(shape.id))) {
      throw new Error("Invalid shape id");
    }
    const id = shape.id || makeUniqueToken("shape");
    const entry = {
      id,
      name: shape.name.trim().slice(0, 120),
      fps: Math.max(1, Math.min(120, Math.round(Number(shape.fps) || 24))),
      frameCount: Math.max(1, Math.min(240, Math.round(Number(shape.frameCount) || 24))),
      curves: structuredClone(shape.curves),
      updatedAt: new Date().toISOString()
    };
    const current = await this.fetchShapes();
    const idx = current.findIndex(s => s.id === id);
    if (idx >= 0) current[idx] = entry;
    else current.unshift(entry);
    await this.storage.putMeta("customShapes", current);
    return { ok: true, shape: entry, shapes: current };
  }

  // @section delete_shape | 按标识删除自定义形态预设并返回最新列表
  async deleteShape(id) {
    await this.init();
    if (!id || typeof id !== "string" || !ASSET_ID_RX.test(id)) {
      throw new Error("Invalid shape id");
    }
    const current = (await this.fetchShapes()).filter(s => s.id !== id);
    await this.storage.putMeta("customShapes", current);
    return current;
  }

  // @section export_sketch_request | 打包导出 vfx-sketch-request/1 任务包 JSON 并触发浏览器下载
  async exportSketchRequest(payload = {}) {
    await this.init();
    const rawName = typeof payload?.name === "string" ? payload.name.trim() : "";
    const name = rawName || "未命名形态";
    const curves = Array.isArray(payload?.curves) ? payload.curves : [];
    if (curves.length > 200) {
      throw new Error("Too many curves in sketch request (max 200)");
    }
    const reqObj = {
      format: "vfx-sketch-request/1",
      name,
      globalPrompt: typeof payload?.globalPrompt === "string" ? payload.globalPrompt.trim() : "",
      fps: Math.max(1, Math.min(120, Math.round(Number(payload?.fps) || 24))),
      frameCount: Math.max(1, Math.min(240, Math.round(Number(payload?.frameCount) || 24))),
      curves: structuredClone(curves),
      createdAt: new Date().toISOString()
    };
    const filename = `${safeSlug(name, "sketch")}_sketch_request.json`;
    const json = JSON.stringify(reqObj, null, 2);
    const downloaded = triggerBrowserDownload(json, filename, "application/json;charset=utf-8");
    return {
      ok: true,
      relPath: `浏览器下载/${filename}`,
      filename,
      json,
      payload: reqObj,
      downloaded
    };
  }

  // @section fetch_generated_manifest | 读取浏览器端持久化的生成资产清单
  async fetchGeneratedManifest() {
    await this.init();
    const assets = await this.storage.getMeta("generatedAssets", []);
    return Array.isArray(assets) ? assets : [];
  }

  // @section delete_generated_asset | 从浏览器生成清单中移除指定条目
  async deleteGeneratedAsset(kind, id) {
    await this.init();
    const assets = (await this.fetchGeneratedManifest()).filter(a => !(a?.kind === kind && a?.id === id));
    await this.storage.putMeta("generatedAssets", assets);
    return assets;
  }

  // @section revert_generated_asset | 浏览器模式下说明不支持动态代码快照回退
  async revertGeneratedAsset() {
    throw new Error("纯浏览器模式采用声明式资产，不包含动态代码快照回退");
  }

  // @section ai_channel_delegates | 代理浏览器模式 AI 配置连通性测试与资产生成
  async fetchAiConfig() {
    await this.init();
    if (_browserAiMod) return _browserAiMod.getBrowserAiConfig();
    return readBrowserAiConfigLite();
  }

  async saveAiConfig(patch) {
    await this.init();
    const ai = await loadBrowserAi();
    return ai.saveBrowserAiConfig(patch);
  }

  async testAiConnection(draft = {}, opts = {}) {
    await this.init();
    const ai = await loadBrowserAi();
    return ai.testBrowserAiConnection(draft, opts);
  }

  async requestGenerateHandoff() {
    return { ok: false, error: "浏览器模式直接生成声明式结果，无需思考接管" };
  }

  async generateAsset(targetKind, prompt, opts = {}) {
    await this.init();
    const ai = await loadBrowserAi();
    return ai.generateBrowserAsset(targetKind, prompt, {
      ...opts,
      browserFs: this
    });
  }

  // @section export_mc3d | 纯浏览器打包校验网易 MC 3D 资源包 ZIP 并触发下载
  async exportMc3d(fileObj, { namespace = "pixvfx", signal = null } = {}) {
    await this.init();
    if (signal?.aborted) {
      const ce = new Error("请求已取消");
      ce.cancelled = true;
      throw ce;
    }
    if (!fileObj || typeof fileObj !== "object" || Array.isArray(fileObj)) {
      throw new Error("无效的 .vfx.json 工程对象");
    }
    const reg = await this.buildBrowserRegistry(fileObj);
    const check = validateVfxFile(fileObj, reg);
    if (!check.ok) {
      const err = new Error(`工程校验失败：${check.errors.join("；")}`);
      err.errors = check.errors;
      throw err;
    }
    let packBuilder;
    try {
      packBuilder = await import("../sdk/mc3d/pack-builder.js");
    } catch (err) {
      throw new Error(`无法加载浏览器 MC 3D 打包模块：${err?.message || err}`);
    }
    if (typeof packBuilder?.exportMc3dPackZip !== "function") {
      throw new Error("MC 3D 打包模块缺少 exportMc3dPackZip 导出");
    }
    if (signal?.aborted) {
      const ce = new Error("请求已取消");
      ce.cancelled = true;
      throw ce;
    }
    const pack = packBuilder.exportMc3dPackZip(fileObj, {
      registry: reg,
      namespace: namespace || "pixvfx"
    });
    const downloaded = pack?.bytes ? triggerBrowserDownload(pack.bytes, pack.filename, "application/zip") : false;
    return {
      ok: Boolean(pack?.ok),
      mode: "browser",
      filename: pack.filename,
      packName: pack.packName,
      namespace: pack.namespace,
      relOutDir: `浏览器下载/${pack.filename}`,
      outDir: `浏览器下载/${pack.filename}`,
      fileCount: pack.fileCount,
      totalBytes: pack.totalBytes,
      bytes: pack.bytes,
      validation: pack.validation,
      summary: pack.summary,
      downloaded
    };
  }

  // @section reset_browser_workspace | 清空虚拟文件系统并重新写入默认精选示例工程
  async resetBrowserWorkspace() {
    await this.init();
    await this.storage.clearFiles();
    await this.storage.putMeta("workspaceSeeded", false);
    await this._seedStarterWorkspace();
    const entries = await this.fetchTree();
    return { ok: true, entries };
  }

  // @section export_workspace_zip | 将当前浏览器虚拟工作区全部工程与资产打包为 ZIP 下载
  async exportWorkspaceZip() {
    await this.init();
    const allFiles = await this.storage.getAllFiles();
    const entries = [];
    const fileRecords = allFiles
      .filter(r => r?.kind === "file" && typeof r.path === "string" && r.data)
      .sort((a, b) => a.path.localeCompare(b.path));
    for (const rec of fileRecords) {
      entries.push({
        name: rec.path,
        data: JSON.stringify(rec.data, null, 2)
      });
    }
    const catalog = await this.fetchCatalog();
    if (catalog.hidden.length || catalog.customPalettes.length) {
      entries.push({
        name: "meta/catalog.json",
        data: JSON.stringify(catalog, null, 2)
      });
    }
    const shapes = await this.fetchShapes();
    if (shapes.length) {
      entries.push({
        name: "meta/custom-shapes.json",
        data: JSON.stringify({ shapes }, null, 2)
      });
    }
    const { encodeZip } = await import("../sdk/export/zip.js");
    const bytes = encodeZip(entries, { comment: "Anormal VFX Studio Browser Workspace" });
    const filename = `anormal-vfx-workspace-${new Date().toISOString().slice(0, 10)}.zip`;
    const downloaded = triggerBrowserDownload(bytes, filename, "application/zip");
    return {
      ok: true,
      filename,
      bytes,
      fileCount: entries.length,
      totalBytes: bytes.byteLength,
      downloaded
    };
  }

  // @section import_project_file | 规范化并导入外部或旧版特效工程文件至虚拟工作区
  async importProjectFile(relPath, fileObj) {
    await this.init();
    if (!fileObj || typeof fileObj !== "object" || Array.isArray(fileObj)) {
      throw new Error("导入内容必须是合法的 JSON 对象");
    }
    const normalizedObj = fileObj.format === "vfx-file/1" ? structuredClone(fileObj) : migrateFromVfxGraph(fileObj);
    const rawRel = typeof relPath === "string" && relPath.trim()
      ? relPath.trim()
      : `${safeSlug(normalizedObj.name, "imported_vfx")}.vfx.json`;
    const finalRel = rawRel.endsWith(".vfx.json") ? rawRel : `${rawRel}.vfx.json`;
    const writeRes = await this.writeFile(finalRel, normalizedObj);
    return { ok: true, path: writeRes.path, data: normalizedObj };
  }
}
