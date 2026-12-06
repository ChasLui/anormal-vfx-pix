/**
 * Unified high-performance OPFS storage engine & BakePool L2 persistent binary cache.
 * - Backend priority: opfs-sync (Dedicated Worker + SyncAccessHandle WAL)
 *                     -> opfs-async (FileSystemDirectoryHandle WAL, identical binary format)
 *                     -> indexeddb (legacy browser fallback)
 *                     -> memory (+ localStorage fallback)
 * - Write-through memory mirror with lazy parsing, O(1) metadata summaries, and single-frame batch WAL writes
 * - Seamless one-time read-only migration from legacy IndexedDB workspaces into OPFS
 * - Shared zero-copy binary BakePool L2 cache (`OpfsBakeCache`) for instant post-reload playback
 * Strictly browser-safe: zero node:*, zero unguarded Buffer, zero Math.random().
 */
import {
  OP_PUT_FILE,
  OP_DEL_FILE,
  OP_CLEAR_FILES,
  OP_PUT_META,
  OP_DEL_META,
  encodeWalBatch,
  encodeBakeBinary,
  decodeBakeBinary
} from "./codec.js";
import {
  DEFAULT_OPFS_DIR,
  OpfsSyncAccessEngine,
  OpfsBlobSyncEngine,
  OpfsAsyncDriver,
  OpfsSyncWorkerClient,
  isOpfsLockError
} from "./opfs-driver.js";

export {
  WAL_MAGIC,
  WAL_VERSION,
  BAKE_MAGIC,
  BAKE_VERSION,
  OP_PUT_FILE,
  OP_DEL_FILE,
  OP_CLEAR_FILES,
  OP_PUT_META,
  OP_DEL_META,
  OP_SNAPSHOT,
  OP_BATCH,
  crc32Bytes,
  encodeWalFrame,
  encodeWalBatch,
  encodeWalSnapshot,
  decodeWalStream,
  encodeBakeBinary,
  decodeBakeBinary
} from "./codec.js";

export {
  DEFAULT_OPFS_DIR,
  WAL_FILE_NAME,
  BAKE_SLAB_FILE_NAME,
  BAKE_INDEX_FILE_NAME,
  OpfsSyncAccessEngine,
  OpfsBlobSyncEngine,
  OpfsAsyncDriver,
  OpfsSyncWorkerClient,
  isOpfsLockError
} from "./opfs-driver.js";

const DEFAULT_IDB_NAME = "anormal-vfx-studio-v1";
const DEFAULT_IDB_VERSION = 1;
const DEFAULT_FALLBACK_KEY = "anormal_vfx_studio_vfs_fallback_v1";
const MAX_FALLBACK_LS_CHARS = 1_500_000;

// @section now_ms | 获取高精度毫秒级时间戳用于存储性能遥测
function nowMs() {
  return typeof globalThis.performance?.now === "function" ? globalThis.performance.now() : Date.now();
}

// @section detect_opfs_support | 探测当前运行环境的 OPFS 同步与异步能力支持情况
export function detectOpfsSupport({
  storageManager = globalThis.navigator?.storage || null,
  hasWorker = typeof globalThis.Worker === "function"
} = {}) {
  const hasGetDir = Boolean(storageManager && typeof storageManager.getDirectory === "function");
  return {
    supported: hasGetDir,
    syncWorkerSupported: Boolean(hasGetDir && hasWorker),
    asyncSupported: hasGetDir
  };
}

// @section extract_file_summary | 从文件记录提炼轻量级目录树元数据摘要避免重复反序列化
function extractFileSummary(rec) {
  if (!rec || typeof rec !== "object" || typeof rec.path !== "string") return null;
  if (rec.kind === "folder") {
    return {
      kind: "folder",
      path: rec.path,
      updatedAt: rec.updatedAt || ""
    };
  }
  const data = rec.data && typeof rec.data === "object" ? rec.data : {};
  const segs = rec.path.split("/");
  const fileName = segs[segs.length - 1] || rec.path;
  const displayName = data.name || fileName.replace(/\.vfx\.json$/, "");
  return {
    kind: "file",
    path: rec.path,
    fileName,
    name: displayName,
    id: data.id || "",
    pipeline: data.pipeline || "pixel",
    category: data.category || "",
    subtype: data.subtype || "",
    elements: Array.isArray(data.elements) ? data.elements.slice() : [],
    nodes: Array.isArray(data.graph?.nodes) ? data.graph.nodes.length : 0,
    updatedAt: rec.updatedAt || data.meta?.updatedAt || ""
  };
}

// @section clone_fast_json | 通过缓存 JSON 字符串或结构化克隆生成隔离副本
function cloneRecordFromRaw(rawStr, parsedFallback = null) {
  if (typeof rawStr === "string") {
    return JSON.parse(rawStr);
  }
  return parsedFallback ? structuredClone(parsedFallback) : null;
}

// @section opfs_workspace_store | 多后端自适应且支持写透镜像与微秒级批提交的工作区存储引擎
export class OpfsWorkspaceStore {
  constructor({
    dbName = DEFAULT_IDB_NAME,
    idbVersion = DEFAULT_IDB_VERSION,
    opfsDirName = null,
    fallbackKey = DEFAULT_FALLBACK_KEY,
    forceMemory = false,
    preferredBackend = "auto",
    storageManager = null,
    workerFactory = null,
    workerUrl = null,
    syncEngine = null,
    enableBakeCache = false,
    migrateFromIndexedDb = true,
    compactMinBytes = 256 * 1024,
    blobMaxEntries = 24,
    blobMaxBytes = 32 * 1024 * 1024
  } = {}) {
    this.dbName = dbName;
    this.idbVersion = idbVersion;
    this.opfsDirName = opfsDirName || dbName || DEFAULT_OPFS_DIR;
    this.fallbackKey = fallbackKey;
    this.forceMemory = Boolean(forceMemory);
    this.preferredBackend = forceMemory ? "memory" : (preferredBackend || "auto");
    this._storageManager = storageManager || null;
    this._workerFactory = typeof workerFactory === "function" ? workerFactory : null;
    this._workerUrl = workerUrl || null;
    this._directSyncEngine = syncEngine || null;
    this._enableBakeCache = Boolean(enableBakeCache);
    this._migrateFromIndexedDb = Boolean(migrateFromIndexedDb);
    this._compactMinBytes = compactMinBytes;
    this._blobMaxEntries = blobMaxEntries;
    this._blobMaxBytes = blobMaxBytes;

    this.backend = "memory";
    this._driver = null; // OpfsSyncWorkerClient | OpfsSyncAccessEngine | OpfsAsyncDriver
    this.db = null;      // Legacy IndexedDB handle when backend === "indexeddb"
    this._blobCacheReady = false;
    this._readyPromise = null;
    this._initialized = false;
    this._closed = false;

    // Write-through memory mirrors
    this._filesRaw = new Map();       // path -> JSON string of { kind, path, data?, updatedAt }
    this._filesParsed = new Map();    // path -> lazily parsed record
    this._fileSummaries = new Map();  // path -> lightweight tree summary
    this._metaRaw = new Map();        // key -> JSON string of value
    this._metaParsed = new Map();     // key -> lazily parsed value

    this._filesVersion = 0;
    this._metaVersion = 0;
    this._approxLiveBytes = 0;
    this._migratedFromIdb = false;

    // Telemetry counters
    this._stats = {
      reads: 0,
      cacheHits: 0,
      writes: 0,
      batchWrites: 0,
      deletes: 0,
      compactions: 0,
      totalReadMs: 0,
      totalWriteMs: 0,
      initMs: 0
    };
  }

  get filesVersion() {
    return this._filesVersion;
  }

  get metaVersion() {
    return this._metaVersion;
  }

  get isOpfs() {
    return this.backend === "opfs-sync" || this.backend === "opfs-async";
  }

  get hasBakeBlobChannel() {
    return Boolean(this._blobCacheReady && this._driver instanceof OpfsSyncWorkerClient);
  }

  // @section store_init | 按优先级探测并初始化 OPFS 同步异步 IndexedDB 或内存存储后端
  async init() {
    if (this._initialized) return this.backend;
    if (this._readyPromise) return this._readyPromise;
    this._readyPromise = this._initInternal().then(res => {
      this._initialized = true;
      return res;
    });
    return this._readyPromise;
  }

  async _initInternal() {
    const t0 = nowMs();
    const pref = this.preferredBackend;

    // 1. Direct injected OpfsSyncAccessEngine (unit tests / worker-local usage)
    if (this._directSyncEngine) {
      const opened = this._directSyncEngine.open();
      this._driver = this._directSyncEngine;
      this.backend = "opfs-sync";
      this._hydrateMapsFromRaw(opened.files, opened.meta);
      this._stats.initMs = nowMs() - t0;
      return this.backend;
    }

    const sm = this._storageManager || globalThis.navigator?.storage || null;
    const cap = detectOpfsSupport({
      storageManager: sm,
      hasWorker: Boolean(this._workerFactory || typeof globalThis.Worker === "function")
    });

    // 2. OPFS Sync via Dedicated Worker + FileSystemSyncAccessHandle (fastest real-browser tier)
    const allowSync = !this.forceMemory && (pref === "auto" || pref === "opfs" || pref === "opfs-sync");
    let syncLockConflict = false;
    if (allowSync && (this._workerFactory || cap.syncWorkerSupported)) {
      const client = new OpfsSyncWorkerClient({
        dirName: this.opfsDirName,
        workerFactory: this._workerFactory,
        workerUrl: this._workerUrl,
        compactMinBytes: this._compactMinBytes,
        blobMaxEntries: this._blobMaxEntries,
        blobMaxBytes: this._blobMaxBytes
      });
      try {
        const opened = await client.open({ enableBakeCache: this._enableBakeCache });
        this._driver = client;
        this.backend = "opfs-sync";
        this._blobCacheReady = Boolean(opened.blobCacheReady);
        this._hydrateMapsFromRaw(opened.files, opened.meta);
        if (this._filesRaw.size === 0 && this._metaRaw.size === 0) {
          await this._migrateFromIndexedDbIfNeeded();
        }
        this._stats.initMs = nowMs() - t0;
        return this.backend;
      } catch (err) {
        await client.close().catch(() => {});
        if (pref === "opfs-sync") throw err;
        syncLockConflict = isOpfsLockError(err);
        if (syncLockConflict && pref === "opfs") throw err;
        // If another tab holds an exclusive SyncAccessHandle lock on the WAL, skip opfs-async
        // on that same locked file (browsers reject createWritable with NoModificationAllowedError)
        // and fall through cleanly to IndexedDB / memory.
      }
    }

    // 3. OPFS Async fallback (shares identical WAL binary format; skip when WAL is locked by another tab)
    const allowAsync = !this.forceMemory && !syncLockConflict && (pref === "auto" || pref === "opfs" || pref === "opfs-async");
    if (allowAsync && cap.asyncSupported) {
      const asyncDriver = new OpfsAsyncDriver({
        dirName: this.opfsDirName,
        storageManager: sm,
        compactMinBytes: this._compactMinBytes
      });
      try {
        const opened = await asyncDriver.open();
        this._driver = asyncDriver;
        this.backend = "opfs-async";
        this._hydrateMapsFromRaw(opened.files, opened.meta);
        if (this._filesRaw.size === 0 && this._metaRaw.size === 0) {
          await this._migrateFromIndexedDbIfNeeded();
        }
        this._stats.initMs = nowMs() - t0;
        return this.backend;
      } catch (err) {
        await asyncDriver.close().catch(() => {});
        if (pref === "opfs" || pref === "opfs-async") throw err;
      }
    }

    // 4. Legacy IndexedDB fallback
    const allowIdb = !this.forceMemory && (pref === "auto" || pref === "indexeddb");
    if (allowIdb && typeof globalThis.indexedDB !== "undefined" && globalThis.indexedDB) {
      try {
        this.db = await this._openIndexedDb();
        this.backend = "indexeddb";
        await this._hydrateMirrorFromIdb();
        this._stats.initMs = nowMs() - t0;
        return this.backend;
      } catch (err) {
        this.db = null;
        if (pref === "indexeddb") throw err;
      }
    }

    // 5. In-memory + localStorage fallback
    this.backend = "memory";
    this._hydrateFromLocalStorage();
    this._stats.initMs = nowMs() - t0;
    return this.backend;
  }

  // @section hydrate_raw_maps | 将 WAL 回放得到的原始字节字符串映射装入热镜像与摘要索引
  _hydrateMapsFromRaw(rawFiles, rawMeta) {
    this._filesRaw.clear();
    this._filesParsed.clear();
    this._fileSummaries.clear();
    this._metaRaw.clear();
    this._metaParsed.clear();
    this._approxLiveBytes = 0;

    for (const [p, raw] of rawFiles.entries()) {
      if (typeof p !== "string" || typeof raw !== "string") continue;
      this._filesRaw.set(p, raw);
      try {
        const parsed = JSON.parse(raw);
        this._filesParsed.set(p, parsed);
        const summary = extractFileSummary(parsed);
        if (summary) this._fileSummaries.set(p, summary);
        this._approxLiveBytes += p.length + raw.length + 20;
      } catch {
        // Skip malformed legacy entry cleanly
        this._filesRaw.delete(p);
      }
    }
    for (const [k, raw] of rawMeta.entries()) {
      if (typeof k !== "string" || typeof raw !== "string") continue;
      this._metaRaw.set(k, raw);
      try {
        this._metaParsed.set(k, JSON.parse(raw));
        this._approxLiveBytes += k.length + raw.length + 20;
      } catch {
        this._metaRaw.delete(k);
      }
    }
    this._filesVersion++;
    this._metaVersion++;
  }

  // @section open_indexed_db | 以兼容版本打开旧版浏览器 IndexedDB 数据库
  _openIndexedDb() {
    return new Promise((resolve, reject) => {
      let req;
      try {
        req = globalThis.indexedDB.open(this.dbName, this.idbVersion);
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

  // @section idb_tx | 执行单条 IndexedDB 事务请求并封装为 Promise
  _idbTx(db, storeName, mode, op) {
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const req = op(store);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error(`IDB ${storeName} op failed`));
      } catch (err) {
        reject(err);
      }
    });
  }

  // @section hydrate_mirror_from_idb | 在 IndexedDB 回退模式下一次性预热热态内存镜像
  async _hydrateMirrorFromIdb() {
    if (!this.db) return;
    const files = (await this._idbTx(this.db, "files", "readonly", s => s.getAll())) || [];
    const metas = (await this._idbTx(this.db, "meta", "readonly", s => s.getAll())) || [];
    for (const rec of files) {
      if (!rec || typeof rec.path !== "string") continue;
      const raw = JSON.stringify(rec);
      this._filesRaw.set(rec.path, raw);
      this._filesParsed.set(rec.path, rec);
      const summary = extractFileSummary(rec);
      if (summary) this._fileSummaries.set(rec.path, summary);
    }
    for (const rec of metas) {
      if (!rec || typeof rec.key !== "string") continue;
      this._metaRaw.set(rec.key, JSON.stringify(rec.value));
      this._metaParsed.set(rec.key, rec.value);
    }
    this._filesVersion++;
    this._metaVersion++;
  }

  // @section migrate_idb_to_opfs | 首次切入 OPFS 时无损只读迁移旧版 IndexedDB 工作区数据
  async _migrateFromIndexedDbIfNeeded() {
    if (!this._migrateFromIndexedDb || !this.isOpfs) return false;
    if (typeof globalThis.indexedDB === "undefined" || !globalThis.indexedDB) return false;
    let legacyDb = null;
    try {
      legacyDb = await this._openIndexedDb();
      if (!legacyDb.objectStoreNames.contains("files") && !legacyDb.objectStoreNames.contains("meta")) {
        return false;
      }
      const files = legacyDb.objectStoreNames.contains("files")
        ? ((await this._idbTx(legacyDb, "files", "readonly", s => s.getAll())) || [])
        : [];
      const metas = legacyDb.objectStoreNames.contains("meta")
        ? ((await this._idbTx(legacyDb, "meta", "readonly", s => s.getAll())) || [])
        : [];
      if (files.length === 0 && metas.length === 0) return false;

      const ops = [];
      for (const rec of files) {
        if (!rec || typeof rec.path !== "string") continue;
        const raw = JSON.stringify(rec);
        this._filesRaw.set(rec.path, raw);
        this._filesParsed.set(rec.path, JSON.parse(raw));
        const summary = extractFileSummary(rec);
        if (summary) this._fileSummaries.set(rec.path, summary);
        ops.push({ op: OP_PUT_FILE, key: rec.path, value: raw });
      }
      for (const rec of metas) {
        if (!rec || typeof rec.key !== "string") continue;
        const raw = JSON.stringify(rec.value);
        this._metaRaw.set(rec.key, raw);
        this._metaParsed.set(rec.key, JSON.parse(raw));
        ops.push({ op: OP_PUT_META, key: rec.key, value: raw });
      }
      const migratedMarker = JSON.stringify(true);
      this._metaRaw.set("migratedFromIdb", migratedMarker);
      this._metaParsed.set("migratedFromIdb", true);
      ops.push({ op: OP_PUT_META, key: "migratedFromIdb", value: migratedMarker });

      await this._commitOpsToDriver(ops, { flush: true });
      this._filesVersion++;
      this._metaVersion++;
      this._migratedFromIdb = true;
      return true;
    } catch {
      return false;
    } finally {
      if (legacyDb) {
        try { legacyDb.close?.(); } catch {}
      }
    }
  }

  // @section hydrate_local_storage | 从 localStorage 回退键恢复内存工作区记录
  _hydrateFromLocalStorage() {
    if (this.forceMemory) return;
    try {
      if (typeof globalThis.localStorage === "undefined" || !globalThis.localStorage) return;
      const raw = globalThis.localStorage.getItem(this.fallbackKey);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.files)) {
        for (const rec of parsed.files) {
          if (!rec || typeof rec.path !== "string") continue;
          const s = JSON.stringify(rec);
          this._filesRaw.set(rec.path, s);
          this._filesParsed.set(rec.path, rec);
          const summary = extractFileSummary(rec);
          if (summary) this._fileSummaries.set(rec.path, summary);
        }
      }
      if (Array.isArray(parsed?.meta)) {
        for (const rec of parsed.meta) {
          if (!rec || typeof rec.key !== "string") continue;
          this._metaRaw.set(rec.key, JSON.stringify(rec.value));
          this._metaParsed.set(rec.key, rec.value);
        }
      }
      this._filesVersion++;
      this._metaVersion++;
    } catch {}
  }

  // @section persist_local_storage | 在纯内存回退模式下尽力同步写入 localStorage
  _persistFallbackLocalStorage() {
    if (this.forceMemory || this.backend !== "memory") return;
    try {
      if (typeof globalThis.localStorage === "undefined" || !globalThis.localStorage) return;
      const files = [];
      for (const raw of this._filesRaw.values()) {
        try { files.push(JSON.parse(raw)); } catch {}
      }
      const meta = [];
      for (const [key, raw] of this._metaRaw.entries()) {
        try { meta.push({ key, value: JSON.parse(raw) }); } catch {}
      }
      const payload = JSON.stringify({ files, meta });
      if (payload.length <= MAX_FALLBACK_LS_CHARS) {
        globalThis.localStorage.setItem(this.fallbackKey, payload);
      }
    } catch {}
  }

  // @section commit_ops_driver | 将单条或批量二进制 WAL 帧提交至底层 OPFS 或回退引擎
  async _commitOpsToDriver(ops, { flush = false } = {}) {
    if (!ops.length) return;
    if (this._driver) {
      const encoded = encodeWalBatch(ops);
      await this._driver.appendBytes(encoded, { flush });
      const compacted = await this._driver.maybeCompact(this._filesRaw, this._metaRaw, this._approxLiveBytes);
      if (compacted) this._stats.compactions++;
      return;
    }
    if (this.db) {
      for (const item of ops) {
        if (item.op === OP_PUT_FILE) {
          await this._idbTx(this.db, "files", "readwrite", s => s.put(JSON.parse(item.value)));
        } else if (item.op === OP_DEL_FILE) {
          await this._idbTx(this.db, "files", "readwrite", s => s.delete(item.key));
        } else if (item.op === OP_CLEAR_FILES) {
          await this._idbTx(this.db, "files", "readwrite", s => s.clear());
        } else if (item.op === OP_PUT_META) {
          await this._idbTx(this.db, "meta", "readwrite", s => s.put({ key: item.key, value: JSON.parse(item.value) }));
        } else if (item.op === OP_DEL_META) {
          await this._idbTx(this.db, "meta", "readwrite", s => s.delete(item.key));
        }
      }
      return;
    }
    this._persistFallbackLocalStorage();
  }

  // @section store_has_file | O(1) 检查虚拟路径是否存在于热镜像中
  hasFile(relPath) {
    return this._filesRaw.has(relPath);
  }

  // @section store_get_file_summary | O(1) 读取单个路径的轻量元数据摘要且不拷贝正文
  getFileSummary(relPath) {
    return this._fileSummaries.get(relPath) || null;
  }

  // @section store_list_summaries | O(N) 枚举全部目录与工程轻量摘要供高速目录树构建
  async listFileSummaries() {
    if (!this._initialized) await this.init();
    const t0 = nowMs();
    this._stats.reads++;
    this._stats.cacheHits++;
    const out = [...this._fileSummaries.values()];
    this._stats.totalReadMs += nowMs() - t0;
    return out;
  }

  // @section store_get_file_raw_sync | 同步零拷贝读取热镜像中的原始工程 JSON 字符串
  getFileRawSync(relPath) {
    this._stats.reads++;
    const raw = this._filesRaw.get(relPath) ?? null;
    if (raw !== null) this._stats.cacheHits++;
    return raw;
  }

  // @section store_get_file_raw | 零拷贝零反序列化读取缓存的原始工程 JSON 字符串
  async getFileRaw(relPath) {
    if (!this._initialized) await this.init();
    this._stats.reads++;
    const raw = this._filesRaw.get(relPath) ?? null;
    if (raw !== null) this._stats.cacheHits++;
    return raw;
  }

  // @section store_get_file | 从热镜像微秒级读取单个文件记录并返回隔离副本
  async getFile(relPath) {
    if (!this._initialized) await this.init();
    const t0 = nowMs();
    this._stats.reads++;
    const raw = this._filesRaw.get(relPath);
    if (raw === undefined) {
      this._stats.totalReadMs += nowMs() - t0;
      return null;
    }
    this._stats.cacheHits++;
    const out = cloneRecordFromRaw(raw, this._filesParsed.get(relPath));
    this._stats.totalReadMs += nowMs() - t0;
    return out;
  }

  // @section store_get_all_files | 从热镜像返回全部文件与目录记录的隔离副本数组
  async getAllFiles() {
    if (!this._initialized) await this.init();
    const t0 = nowMs();
    this._stats.reads++;
    this._stats.cacheHits++;
    const out = [];
    for (const [p, raw] of this._filesRaw.entries()) {
      out.push(cloneRecordFromRaw(raw, this._filesParsed.get(p)));
    }
    this._stats.totalReadMs += nowMs() - t0;
    return out;
  }

  // @section store_put_file | 写透更新热镜像并单次提交 WAL 帧持久化单条记录
  async putFile(record) {
    return this.applyBatch([{ op: OP_PUT_FILE, record }]);
  }

  // @section store_put_files_batch | 单次原子批量写入多条文件与目录记录仅触发一次底层 I/O
  async putFilesBatch(records) {
    if (!Array.isArray(records) || records.length === 0) return;
    const ops = new Array(records.length);
    for (let i = 0; i < records.length; i++) {
      ops[i] = { op: OP_PUT_FILE, record: records[i] };
    }
    return this.applyBatch(ops);
  }

  // @section store_delete_file | 删除单条文件或目录记录并持久化至 WAL
  async deleteFile(relPath) {
    return this.applyBatch([{ op: OP_DEL_FILE, key: relPath }]);
  }

  // @section store_delete_files_batch | 单次原子批量删除多条路径记录仅触发一次底层 I/O
  async deleteFilesBatch(paths) {
    if (!Array.isArray(paths) || paths.length === 0) return;
    const ops = new Array(paths.length);
    for (let i = 0; i < paths.length; i++) {
      ops[i] = { op: OP_DEL_FILE, key: paths[i] };
    }
    return this.applyBatch(ops);
  }

  // @section store_clear_files | 清空全部虚拟文件与目录记录并写入单条清除帧
  async clearFiles() {
    return this.applyBatch([{ op: OP_CLEAR_FILES }]);
  }

  // @section store_apply_batch | 原子更新内存镜像并将整批混合变更打包为单帧 OP_BATCH 写入
  async applyBatch(batchOps, { flush = false } = {}) {
    if (!this._initialized) await this.init();
    if (!Array.isArray(batchOps) || batchOps.length === 0) return;
    const t0 = nowMs();
    const walOps = [];
    let filesTouched = false;
    let metaTouched = false;

    for (let i = 0; i < batchOps.length; i++) {
      const item = batchOps[i];
      if (!item) continue;
      if (item.op === OP_PUT_FILE) {
        const rec = item.record;
        if (!rec || typeof rec.path !== "string") continue;
        const prevRaw = this._filesRaw.get(rec.path);
        const raw = typeof item.raw === "string" ? item.raw : JSON.stringify(rec);
        if (prevRaw !== undefined) {
          this._approxLiveBytes += raw.length - prevRaw.length;
        } else {
          this._approxLiveBytes += rec.path.length + raw.length + 20;
        }
        this._filesRaw.set(rec.path, raw);
        this._filesParsed.delete(rec.path);
        const summary = extractFileSummary(rec);
        if (summary) this._fileSummaries.set(rec.path, summary);
        walOps.push({ op: OP_PUT_FILE, key: rec.path, value: raw });
        filesTouched = true;
      } else if (item.op === OP_DEL_FILE) {
        const key = String(item.key || "");
        if (!key) continue;
        const prevRaw = this._filesRaw.get(key);
        if (prevRaw !== undefined) {
          this._approxLiveBytes = Math.max(0, this._approxLiveBytes - (key.length + prevRaw.length + 20));
        }
        this._filesRaw.delete(key);
        this._filesParsed.delete(key);
        this._fileSummaries.delete(key);
        walOps.push({ op: OP_DEL_FILE, key, value: null });
        this._stats.deletes++;
        filesTouched = true;
      } else if (item.op === OP_CLEAR_FILES) {
        let metaBytes = 0;
        for (const [mk, mv] of this._metaRaw.entries()) metaBytes += mk.length + mv.length + 20;
        this._approxLiveBytes = metaBytes;
        this._filesRaw.clear();
        this._filesParsed.clear();
        this._fileSummaries.clear();
        walOps.push({ op: OP_CLEAR_FILES, key: "", value: null });
        filesTouched = true;
      } else if (item.op === OP_PUT_META) {
        const key = String(item.key || "");
        if (!key) continue;
        const prevRaw = this._metaRaw.get(key);
        const raw = JSON.stringify(item.value === undefined ? null : item.value);
        if (prevRaw !== undefined) {
          this._approxLiveBytes += raw.length - prevRaw.length;
        } else {
          this._approxLiveBytes += key.length + raw.length + 20;
        }
        this._metaRaw.set(key, raw);
        this._metaParsed.delete(key);
        walOps.push({ op: OP_PUT_META, key, value: raw });
        metaTouched = true;
      } else if (item.op === OP_DEL_META) {
        const key = String(item.key || "");
        if (!key) continue;
        const prevRaw = this._metaRaw.get(key);
        if (prevRaw !== undefined) {
          this._approxLiveBytes = Math.max(0, this._approxLiveBytes - (key.length + prevRaw.length + 20));
        }
        this._metaRaw.delete(key);
        this._metaParsed.delete(key);
        walOps.push({ op: OP_DEL_META, key, value: null });
        metaTouched = true;
      }
    }

    if (filesTouched) this._filesVersion++;
    if (metaTouched) this._metaVersion++;

    await this._commitOpsToDriver(walOps, { flush });
    this._stats.writes += walOps.length;
    if (walOps.length > 1) this._stats.batchWrites++;
    this._stats.totalWriteMs += nowMs() - t0;
  }

  // @section store_get_meta | 从热镜像微秒级读取持久化元配置并返回隔离副本
  async getMeta(key, fallback = null) {
    if (!this._initialized) await this.init();
    const t0 = nowMs();
    this._stats.reads++;
    const raw = this._metaRaw.get(key);
    if (raw === undefined) {
      this._stats.totalReadMs += nowMs() - t0;
      return fallback;
    }
    this._stats.cacheHits++;
    const val = JSON.parse(raw);
    this._stats.totalReadMs += nowMs() - t0;
    return val;
  }

  // @section store_put_meta | 更新并持久化单个元配置键值对
  async putMeta(key, value) {
    return this.applyBatch([{ op: OP_PUT_META, key, value }]);
  }

  // @section store_flush | 强制冲刷全部待写缓冲并同步落盘
  async flush() {
    await this.init();
    if (this._driver && typeof this._driver.flush === "function") {
      await this._driver.flush();
    }
  }

  // @section store_compact | 手动触发 OPFS 快照压缩回收历史 WAL 冗余空间
  async compact() {
    await this.init();
    if (this._driver && typeof this._driver.compact === "function") {
      const res = await this._driver.compact(this._filesRaw, this._metaRaw);
      this._stats.compactions++;
      return res;
    }
    return { walBytes: 0, compactions: 0 };
  }

  // @section store_create_bake_cache | 复用当前 OPFS Worker 通道创建 L2 持久化烘焙缓存适配器
  createBakeCache({ maxEntries = this._blobMaxEntries, maxBytes = this._blobMaxBytes } = {}) {
    if (this._blobCacheReady && this._driver instanceof OpfsSyncWorkerClient) {
      return new OpfsBakeCache({
        workerClient: this._driver,
        maxEntries,
        maxBytes
      });
    }
    return null;
  }

  // @section store_stats | 返回后端类型容量占用命中率与耗时遥测快照
  getStats() {
    const driverStats = this._driver?.getStats?.() || {};
    const reads = this._stats.reads;
    const writes = this._stats.writes;
    return {
      backend: this.backend,
      isOpfs: this.isOpfs,
      fileCount: this._filesRaw.size,
      metaCount: this._metaRaw.size,
      filesVersion: this._filesVersion,
      metaVersion: this._metaVersion,
      walBytes: driverStats.walBytes || 0,
      compactions: Math.max(this._stats.compactions, driverStats.compactions || 0),
      migratedFromIdb: this._migratedFromIdb,
      bakeCacheReady: this._blobCacheReady,
      reads,
      cacheHits: this._stats.cacheHits,
      cacheHitRate: reads > 0 ? Number((this._stats.cacheHits / reads).toFixed(4)) : 1,
      writes,
      batchWrites: this._stats.batchWrites,
      deletes: this._stats.deletes,
      initMs: Number(this._stats.initMs.toFixed(3)),
      avgReadUs: reads > 0 ? Number(((this._stats.totalReadMs * 1000) / reads).toFixed(2)) : 0,
      avgWriteUs: writes > 0 ? Number(((this._stats.totalWriteMs * 1000) / writes).toFixed(2)) : 0
    };
  }

  // @section store_close | 冲刷并释放 OPFS 独占同步句柄与 IndexedDB 连接
  async close() {
    if (this._closed) return;
    this._closed = true;
    if (this._driver && typeof this._driver.close === "function") {
      try { await this._driver.close(); } catch {}
    }
    if (this.db && typeof this.db.close === "function") {
      try { this.db.close(); } catch {}
    }
    this._driver = null;
    this.db = null;
  }
}

// @section opfs_bake_cache | 面向 BakePool 的 L2 二进制持久化像素与音频缓存封装
export class OpfsBakeCache {
  constructor({
    workerClient = null,
    blobEngine = null,
    maxEntries = 24,
    maxBytes = 32 * 1024 * 1024
  } = {}) {
    this._workerClient = workerClient || null;
    this._blobEngine = blobEngine || null;
    this._maxEntries = maxEntries;
    this._maxBytes = maxBytes;
    this._hits = 0;
    this._misses = 0;
    this._writes = 0;
    this._destroyed = false;
  }

  // @section opfs_bake_cache_get | 按缓存键与精确签名异步检索并零拷贝解码持久化烘焙帧
  async get(cacheKey, expectedSig) {
    if (this._destroyed || typeof cacheKey !== "string" || !cacheKey) return null;
    let rawBytes = null;
    try {
      if (this._blobEngine) {
        rawBytes = this._blobEngine.get(cacheKey);
      } else if (this._workerClient) {
        rawBytes = await this._workerClient.blobGet(cacheKey);
      }
    } catch {
      rawBytes = null;
    }
    if (!rawBytes) {
      this._misses++;
      return null;
    }
    const decoded = decodeBakeBinary(rawBytes, expectedSig, { zeroCopy: true });
    if (!decoded) {
      this._misses++;
      return null;
    }
    this._hits++;
    return {
      render: decoded.render,
      baked: decoded.baked,
      bytes: rawBytes.byteLength
    };
  }

  // @section opfs_bake_cache_put | 将完整烘焙像素与音频编码为紧凑二进制块写入 OPFS Slab
  async put(cacheKey, sig, render, baked = null) {
    if (this._destroyed || !render || render.isPartial || typeof cacheKey !== "string" || !cacheKey) {
      return false;
    }
    try {
      const encoded = encodeBakeBinary(sig, render, baked);
      if (encoded.byteLength > this._maxBytes) return false;
      let stored = false;
      if (this._blobEngine) {
        stored = Boolean(this._blobEngine.put(cacheKey, encoded));
      } else if (this._workerClient) {
        stored = Boolean(await this._workerClient.blobPut(cacheKey, encoded));
      }
      if (stored) this._writes++;
      return stored;
    } catch {
      return false;
    }
  }

  // @section opfs_bake_cache_clear | 清空持久化烘焙二进制缓存
  async clear() {
    if (this._destroyed) return;
    try {
      if (this._blobEngine) this._blobEngine.clear();
      else if (this._workerClient) await this._workerClient.blobClear();
    } catch {}
  }

  // @section opfs_bake_cache_stats | 返回 L2 持久化烘焙缓存的命中写入与空间统计
  getStats() {
    const engineStats = this._blobEngine?.getStats?.() || null;
    return {
      backend: this._blobEngine ? "opfs-sync-direct" : (this._workerClient ? "opfs-sync-worker" : "none"),
      hits: this._hits,
      misses: this._misses,
      writes: this._writes,
      maxEntries: this._maxEntries,
      maxBytes: this._maxBytes,
      ...(engineStats ? { entries: engineStats.entries, liveBytes: engineStats.liveBytes, slabBytes: engineStats.slabBytes } : {})
    };
  }

  // @section opfs_bake_cache_destroy | 停止接收后续缓存读写请求并释放本地引用
  destroy() {
    this._destroyed = true;
    this._workerClient = null;
    this._blobEngine = null;
  }
}

// @section create_opfs_storage | 工厂函数创建并初始化高性能 OPFS 工作区存储实例
export async function createOpfsStorage(options = {}) {
  const store = new OpfsWorkspaceStore(options);
  await store.init();
  return store;
}
