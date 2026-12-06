/**
 * High-performance OPFS storage drivers:
 * - OpfsSyncAccessEngine: Single persistent FileSystemSyncAccessHandle binary WAL + Snapshot engine
 * - OpfsBlobSyncEngine:   Single persistent FileSystemSyncAccessHandle binary slab LRU cache (for BakePool L2)
 * - OpfsAsyncDriver:      Async FileSystemDirectoryHandle fallback sharing the exact same WAL binary format
 * - OpfsSyncWorkerClient: Main-thread RPC + Transferable zero-copy client for Dedicated Storage Worker
 * Strictly browser-safe: zero node:*, zero unguarded Buffer, zero Math.random().
 */
import {
  encodeWalBatch,
  encodeWalSnapshot,
  decodeWalStream,
  encodeUtf8,
  decodeUtf8
} from "./codec.js";

export const DEFAULT_OPFS_DIR = "anormal-vfx-studio-v1";
export const WAL_FILE_NAME = "workspace.opfs.wal";
export const BAKE_SLAB_FILE_NAME = "bake-slab.opfs.bin";
export const BAKE_INDEX_FILE_NAME = "bake-index.opfs.json";

const DEFAULT_COMPACT_MIN_BYTES = 256 * 1024;
const DEFAULT_BLOB_MAX_ENTRIES = 24;
const DEFAULT_BLOB_MAX_BYTES = 32 * 1024 * 1024;

// @section is_lock_error | 判定异常是否属于 OPFS SyncAccessHandle 多标签页独占锁冲突
export function isOpfsLockError(err) {
  const name = String(err?.name || "");
  if (name === "NoModificationAllowedError" || name === "InvalidStateError") {
    return true;
  }
  const lower = String(err?.message || "").toLowerCase();
  return (
    lower.includes("nomodificationallowed")
    || (lower.includes("access handle") && lower.includes("open"))
    || (lower.includes("already") && lower.includes("locked"))
    || lower.includes("cannot be modified")
  );
}

// @section estimate_live_map_bytes | 估算内存文件与元数据字符串占用的有效字节总长度
function estimateLiveBytes(filesMap, metaMap) {
  let bytes = 0;
  for (const [k, v] of filesMap.entries()) {
    bytes += k.length + (typeof v === "string" ? v.length : (v?.byteLength || 0)) + 20;
  }
  for (const [k, v] of metaMap.entries()) {
    bytes += k.length + (typeof v === "string" ? v.length : (v?.byteLength || 0)) + 20;
  }
  return bytes;
}

// @section opfs_sync_engine | 基于单个常驻 FileSystemSyncAccessHandle 的微秒级二进制 WAL 引擎
export class OpfsSyncAccessEngine {
  constructor(syncHandle, { compactMinBytes = DEFAULT_COMPACT_MIN_BYTES } = {}) {
    if (!syncHandle || typeof syncHandle.read !== "function" || typeof syncHandle.write !== "function") {
      throw new Error("Valid FileSystemSyncAccessHandle is required");
    }
    this._handle = syncHandle;
    this._compactMinBytes = Math.max(4096, Number(compactMinBytes) || DEFAULT_COMPACT_MIN_BYTES);
    this._offset = 0;
    this._recordCount = 0;
    this._compactions = 0;
    this._writes = 0;
    this._closed = false;
  }

  // @section opfs_sync_engine_open | 一次性顺序读取并回放 WAL 流且自动截断损坏尾部
  open() {
    if (this._closed) throw new Error("OpfsSyncAccessEngine is closed");
    const size = Math.max(0, Number(this._handle.getSize?.() || 0));
    if (size === 0) {
      this._offset = 0;
      this._recordCount = 0;
      return {
        files: new Map(),
        meta: new Map(),
        walBytes: 0,
        recordCount: 0,
        truncated: false
      };
    }
    const buf = new Uint8Array(size);
    const bytesRead = this._handle.read(buf, { at: 0 });
    const actual = bytesRead < size ? buf.subarray(0, Math.max(0, bytesRead)) : buf;
    const decoded = decodeWalStream(actual);
    if (decoded.truncated && typeof this._handle.truncate === "function") {
      this._handle.truncate(decoded.validBytes);
      if (typeof this._handle.flush === "function") this._handle.flush();
    }
    this._offset = decoded.validBytes;
    this._recordCount = decoded.recordCount;
    return {
      files: decoded.files,
      meta: decoded.meta,
      walBytes: this._offset,
      recordCount: decoded.recordCount,
      truncated: decoded.truncated
    };
  }

  // @section opfs_sync_engine_append_bytes | 以单次同步连续写入向 WAL 尾部追加已编码帧
  appendBytes(frameBytes, { flush = false } = {}) {
    if (this._closed) throw new Error("OpfsSyncAccessEngine is closed");
    const u8 = frameBytes instanceof Uint8Array
      ? frameBytes
      : (frameBytes instanceof ArrayBuffer ? new Uint8Array(frameBytes) : null);
    if (!u8 || u8.byteLength === 0) {
      return { walBytes: this._offset, bytesWritten: 0 };
    }
    const written = this._handle.write(u8, { at: this._offset });
    if (written !== u8.byteLength) {
      // Roll back partial write cleanly
      if (typeof this._handle.truncate === "function") this._handle.truncate(this._offset);
      throw new Error(`Short OPFS write: expected ${u8.byteLength}, wrote ${written}`);
    }
    this._offset += written;
    this._recordCount++;
    this._writes++;
    if (flush && typeof this._handle.flush === "function") {
      this._handle.flush();
    }
    return { walBytes: this._offset, bytesWritten: written };
  }

  // @section opfs_sync_engine_append_ops | 编码并单次提交一组文件或元数据变更操作
  appendOps(ops, opts = {}) {
    const encoded = encodeWalBatch(ops);
    return this.appendBytes(encoded, opts);
  }

  // @section opfs_sync_engine_compact | 将活跃工作区状态压缩为单条快照帧并截断回收冗余空间
  compact(filesMap, metaMap) {
    if (this._closed) throw new Error("OpfsSyncAccessEngine is closed");
    const snap = encodeWalSnapshot(filesMap, metaMap);
    const written = this._handle.write(snap, { at: 0 });
    if (written !== snap.byteLength) {
      throw new Error(`Short OPFS snapshot write: expected ${snap.byteLength}, wrote ${written}`);
    }
    if (typeof this._handle.truncate === "function") {
      this._handle.truncate(snap.byteLength);
    }
    if (typeof this._handle.flush === "function") {
      this._handle.flush();
    }
    this._offset = snap.byteLength;
    this._recordCount = 1;
    this._compactions++;
    return { walBytes: this._offset, compactions: this._compactions };
  }

  // @section opfs_sync_engine_maybe_compact | 当 WAL 死数据比例超限时自动触发快照压缩
  maybeCompact(filesMap, metaMap, knownLiveBytes = -1) {
    if (this._closed || this._offset < this._compactMinBytes) return false;
    const liveBytes = knownLiveBytes >= 0 ? knownLiveBytes : estimateLiveBytes(filesMap, metaMap);
    if (this._offset > Math.max(this._compactMinBytes, liveBytes * 3)) {
      this.compact(filesMap, metaMap);
      return true;
    }
    return false;
  }

  // @section opfs_sync_engine_flush | 强制将操作系统页缓存中的 WAL 数据落盘
  flush() {
    if (this._closed) return;
    if (typeof this._handle.flush === "function") this._handle.flush();
  }

  // @section opfs_sync_engine_stats | 返回当前同步句柄的 WAL 字节数写入次数与压缩统计
  getStats() {
    return {
      walBytes: this._offset,
      recordCount: this._recordCount,
      writes: this._writes,
      compactions: this._compactions,
      closed: this._closed
    };
  }

  // @section opfs_sync_engine_close | 落盘并关闭常驻 SyncAccessHandle 释放独占文件锁
  close() {
    if (this._closed) return;
    this._closed = true;
    try {
      if (typeof this._handle.flush === "function") this._handle.flush();
    } catch {}
    try {
      if (typeof this._handle.close === "function") this._handle.close();
    } catch {}
  }
}

// @section opfs_blob_sync_engine | 基于常驻二进制 Slab 句柄的 L2 烘焙缓存 LRU 持久化引擎
export class OpfsBlobSyncEngine {
  constructor(slabHandle, indexHandle, {
    maxEntries = DEFAULT_BLOB_MAX_ENTRIES,
    maxBytes = DEFAULT_BLOB_MAX_BYTES
  } = {}) {
    if (!slabHandle || !indexHandle) {
      throw new Error("Both slabHandle and indexHandle are required");
    }
    this._slab = slabHandle;
    this._indexHandle = indexHandle;
    this._maxEntries = Math.max(1, Math.floor(Number(maxEntries) || DEFAULT_BLOB_MAX_ENTRIES));
    this._maxBytes = Math.max(64 * 1024, Math.floor(Number(maxBytes) || DEFAULT_BLOB_MAX_BYTES));
    this._entries = new Map(); // key -> { offset, length }
    this._liveBytes = 0;
    this._slabEnd = 0;
    this._hits = 0;
    this._misses = 0;
    this._writes = 0;
    this._compactions = 0;
    this._closed = false;
  }

  // @section opfs_blob_open | 载入持久化二进制缓存索引并验证偏移边界安全性
  open() {
    if (this._closed) throw new Error("OpfsBlobSyncEngine is closed");
    this._entries.clear();
    this._liveBytes = 0;
    const slabSize = Math.max(0, Number(this._slab.getSize?.() || 0));
    this._slabEnd = slabSize;

    const idxSize = Math.max(0, Number(this._indexHandle.getSize?.() || 0));
    if (idxSize === 0) return this.getStats();

    try {
      const raw = new Uint8Array(idxSize);
      const read = this._indexHandle.read(raw, { at: 0 });
      const parsed = JSON.parse(decodeUtf8(raw, 0, Math.max(0, read)));
      if (parsed?.version === 1 && Array.isArray(parsed.entries)) {
        for (const item of parsed.entries) {
          if (
            item
            && typeof item.key === "string"
            && Number.isInteger(item.offset)
            && Number.isInteger(item.length)
            && item.offset >= 0
            && item.length > 0
            && item.offset + item.length <= slabSize
          ) {
            this._entries.set(item.key, { offset: item.offset, length: item.length });
            this._liveBytes += item.length;
          }
        }
      }
    } catch {
      this._entries.clear();
      this._liveBytes = 0;
    }
    return this.getStats();
  }

  // @section opfs_blob_persist_index | 将精简内存 LRU 索引表原子写回索引句柄
  _persistIndex() {
    const entries = [];
    for (const [key, rec] of this._entries.entries()) {
      entries.push({ key, offset: rec.offset, length: rec.length });
    }
    const bytes = encodeUtf8(JSON.stringify({ version: 1, entries }));
    this._indexHandle.write(bytes, { at: 0 });
    if (typeof this._indexHandle.truncate === "function") {
      this._indexHandle.truncate(bytes.byteLength);
    }
  }

  // @section opfs_blob_compact | 在 Slab 死空间过高时紧缩搬移活跃二进制块回收磁盘占用
  _compactSlab() {
    if (this._entries.size === 0) {
      this._slabEnd = 0;
      this._liveBytes = 0;
      if (typeof this._slab.truncate === "function") this._slab.truncate(0);
      this._persistIndex();
      return;
    }
    const items = [];
    let total = 0;
    for (const [key, rec] of this._entries.entries()) {
      const buf = new Uint8Array(rec.length);
      const got = this._slab.read(buf, { at: rec.offset });
      if (got === rec.length) {
        items.push({ key, buf });
        total += rec.length;
      }
    }
    let pos = 0;
    this._entries.clear();
    this._liveBytes = 0;
    for (const { key, buf } of items) {
      const written = this._slab.write(buf, { at: pos });
      if (written === buf.byteLength) {
        this._entries.set(key, { offset: pos, length: written });
        this._liveBytes += written;
        pos += written;
      }
    }
    this._slabEnd = pos;
    if (typeof this._slab.truncate === "function") this._slab.truncate(pos);
    this._persistIndex();
    this._compactions++;
    return total;
  }

  // @section opfs_blob_get | 单次同步读取命中条目原始二进制块并刷新 LRU 热度
  get(key) {
    if (this._closed) return null;
    const rec = this._entries.get(key);
    if (!rec) {
      this._misses++;
      return null;
    }
    const out = new Uint8Array(rec.length);
    const got = this._slab.read(out, { at: rec.offset });
    if (got !== rec.length) {
      this._entries.delete(key);
      this._liveBytes = Math.max(0, this._liveBytes - rec.length);
      this._persistIndex();
      this._misses++;
      return null;
    }
    // Refresh LRU position
    this._entries.delete(key);
    this._entries.set(key, rec);
    this._hits++;
    return out;
  }

  // @section opfs_blob_put | 追加写入二进制烘焙块并按 LRU 条目数与字节上限自动淘汰压缩
  put(key, bytes) {
    if (this._closed || typeof key !== "string" || !key) return false;
    const u8 = bytes instanceof Uint8Array
      ? bytes
      : (bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : null);
    if (!u8 || u8.byteLength === 0 || u8.byteLength > this._maxBytes) return false;

    const prev = this._entries.get(key);
    if (prev) {
      this._liveBytes = Math.max(0, this._liveBytes - prev.length);
      this._entries.delete(key);
    }

    while (
      this._entries.size >= this._maxEntries
      || (this._entries.size > 0 && this._liveBytes + u8.byteLength > this._maxBytes)
    ) {
      const oldestKey = this._entries.keys().next().value;
      const oldest = this._entries.get(oldestKey);
      this._entries.delete(oldestKey);
      if (oldest) this._liveBytes = Math.max(0, this._liveBytes - oldest.length);
    }

    // Reclaim dead space if slab grew beyond 1.5x maxBytes
    if (this._slabEnd + u8.byteLength > Math.floor(this._maxBytes * 1.5)) {
      this._compactSlab();
    }

    const offset = this._slabEnd;
    const written = this._slab.write(u8, { at: offset });
    if (written !== u8.byteLength) return false;

    this._slabEnd = offset + written;
    this._entries.set(key, { offset, length: written });
    this._liveBytes += written;
    this._writes++;
    this._persistIndex();
    return true;
  }

  // @section opfs_blob_clear | 清空全部持久化二进制缓存块与索引文件
  clear() {
    if (this._closed) return;
    this._entries.clear();
    this._liveBytes = 0;
    this._slabEnd = 0;
    try { if (typeof this._slab.truncate === "function") this._slab.truncate(0); } catch {}
    try { if (typeof this._indexHandle.truncate === "function") this._indexHandle.truncate(0); } catch {}
  }

  // @section opfs_blob_stats | 返回二进制持久化缓存条目数磁盘占用与命中统计
  getStats() {
    return {
      entries: this._entries.size,
      liveBytes: this._liveBytes,
      slabBytes: this._slabEnd,
      maxEntries: this._maxEntries,
      maxBytes: this._maxBytes,
      hits: this._hits,
      misses: this._misses,
      writes: this._writes,
      compactions: this._compactions
    };
  }

  // @section opfs_blob_close | 刷新并释放二进制缓存的两个常驻同步句柄
  close() {
    if (this._closed) return;
    this._closed = true;
    try { this._slab.flush?.(); } catch {}
    try { this._indexHandle.flush?.(); } catch {}
    try { this._slab.close?.(); } catch {}
    try { this._indexHandle.close?.(); } catch {}
  }
}

// @section opfs_async_driver | 无 Worker 或独占锁冲突时的纯异步 OPFS WAL 降级驱动
export class OpfsAsyncDriver {
  constructor({
    dirName = DEFAULT_OPFS_DIR,
    storageManager = null,
    compactMinBytes = DEFAULT_COMPACT_MIN_BYTES
  } = {}) {
    this._dirName = dirName;
    this._storageManager = storageManager || globalThis.navigator?.storage || null;
    this._compactMinBytes = Math.max(4096, Number(compactMinBytes) || DEFAULT_COMPACT_MIN_BYTES);
    this._dirHandle = null;
    this._walHandle = null;
    this._walBytes = 0;
    this._compactions = 0;
    this._writes = 0;
    this._writeQueue = Promise.resolve();
  }

  // @section opfs_async_open | 打开异步 OPFS 目录与 WAL 文件并解码恢复最新工作区状态
  async open() {
    if (!this._storageManager || typeof this._storageManager.getDirectory !== "function") {
      throw new Error("OPFS storage.getDirectory is unavailable");
    }
    const root = await this._storageManager.getDirectory();
    this._dirHandle = await root.getDirectoryHandle(this._dirName, { create: true });
    this._walHandle = await this._dirHandle.getFileHandle(WAL_FILE_NAME, { create: true });

    const file = await this._walHandle.getFile();
    const buf = await file.arrayBuffer();
    if (buf.byteLength === 0) {
      this._walBytes = 0;
      return {
        files: new Map(),
        meta: new Map(),
        walBytes: 0,
        recordCount: 0,
        truncated: false
      };
    }
    const decoded = decodeWalStream(new Uint8Array(buf));
    this._walBytes = decoded.validBytes;
    if (decoded.truncated) {
      await this.compact(decoded.files, decoded.meta);
    }
    return {
      files: decoded.files,
      meta: decoded.meta,
      walBytes: this._walBytes,
      recordCount: decoded.recordCount,
      truncated: decoded.truncated
    };
  }

  // @section opfs_async_append | 串行排队向异步 OPFS WAL 文件尾部追加二进制帧
  appendBytes(frameBytes) {
    const u8 = frameBytes instanceof Uint8Array
      ? frameBytes
      : (frameBytes instanceof ArrayBuffer ? new Uint8Array(frameBytes) : new Uint8Array(0));
    if (u8.byteLength === 0) return Promise.resolve({ walBytes: this._walBytes, bytesWritten: 0 });

    const run = async () => {
      if (!this._walHandle || typeof this._walHandle.createWritable !== "function") {
        throw new Error("OPFS createWritable is unavailable");
      }
      const writable = await this._walHandle.createWritable({ keepExistingData: true });
      try {
        await writable.write({ type: "write", position: this._walBytes, data: u8 });
        await writable.close();
        this._walBytes += u8.byteLength;
        this._writes++;
        return { walBytes: this._walBytes, bytesWritten: u8.byteLength };
      } catch (err) {
        try { await writable.abort?.(); } catch {}
        throw err;
      }
    };

    this._writeQueue = this._writeQueue.then(run, run);
    return this._writeQueue;
  }

  // @section opfs_async_compact | 将完整状态编码为单条快照覆盖写入异步 WAL 文件
  compact(filesMap, metaMap) {
    const snap = encodeWalSnapshot(filesMap, metaMap);
    const run = async () => {
      const writable = await this._walHandle.createWritable({ keepExistingData: false });
      try {
        await writable.write(snap);
        await writable.close();
        this._walBytes = snap.byteLength;
        this._compactions++;
        return { walBytes: this._walBytes, compactions: this._compactions };
      } catch (err) {
        try { await writable.abort?.(); } catch {}
        throw err;
      }
    };
    this._writeQueue = this._writeQueue.then(run, run);
    return this._writeQueue;
  }

  // @section opfs_async_maybe_compact | 异步模式下检测冗余阈值并按需执行快照压缩
  async maybeCompact(filesMap, metaMap, knownLiveBytes = -1) {
    if (this._walBytes < this._compactMinBytes) return false;
    const liveBytes = knownLiveBytes >= 0 ? knownLiveBytes : estimateLiveBytes(filesMap, metaMap);
    if (this._walBytes > Math.max(this._compactMinBytes, liveBytes * 3)) {
      await this.compact(filesMap, metaMap);
      return true;
    }
    return false;
  }

  // @section opfs_async_flush | 等待全部排队的异步写入完成
  async flush() {
    await this._writeQueue.catch(() => {});
  }

  // @section opfs_async_stats | 返回异步 OPFS 驱动的字节占用写入与压缩统计
  getStats() {
    return {
      walBytes: this._walBytes,
      writes: this._writes,
      compactions: this._compactions
    };
  }

  // @section opfs_async_close | 冲刷队列并释放异步目录与文件句柄引用
  async close() {
    await this.flush();
    this._walHandle = null;
    this._dirHandle = null;
  }
}

// @section opfs_worker_client | 驱动 Dedicated Storage Worker 与零拷贝传输的 RPC 客户端
export class OpfsSyncWorkerClient {
  constructor({
    dirName = DEFAULT_OPFS_DIR,
    workerUrl = null,
    workerFactory = null,
    timeoutMs = 5000,
    compactMinBytes = DEFAULT_COMPACT_MIN_BYTES,
    blobMaxEntries = DEFAULT_BLOB_MAX_ENTRIES,
    blobMaxBytes = DEFAULT_BLOB_MAX_BYTES
  } = {}) {
    this._dirName = dirName;
    this._workerUrl = workerUrl;
    this._workerFactory = typeof workerFactory === "function" ? workerFactory : null;
    this._timeoutMs = Math.max(200, Number(timeoutMs) || 5000);
    this._compactMinBytes = compactMinBytes;
    this._blobMaxEntries = blobMaxEntries;
    this._blobMaxBytes = blobMaxBytes;
    this._worker = null;
    this._reqSeq = 1;
    this._pending = new Map();
    this._closed = false;
    this._walBytes = 0;
    this._compactions = 0;
    this._writes = 0;
  }

  // @section opfs_worker_spawn | 惰性创建专用 OPFS 存储 Worker 并绑定响应与异常监听
  _spawnWorker() {
    if (this._worker) return this._worker;
    if (!this._workerFactory && typeof globalThis.Worker !== "function") {
      throw new Error("Dedicated Worker is unavailable");
    }
    const w = this._workerFactory
      ? this._workerFactory()
      : new globalThis.Worker(this._workerUrl || new URL("./opfs-worker.js", import.meta.url), { type: "module" });
    if (!w || typeof w.postMessage !== "function") {
      throw new Error("Invalid OPFS storage worker");
    }
    w.onmessage = ev => this._handleMessage(ev);
    w.onerror = err => this._rejectAll(new Error(err?.message || "OPFS worker error"));
    w.onmessageerror = () => this._rejectAll(new Error("OPFS worker message error"));
    this._worker = w;
    return w;
  }

  // @section opfs_worker_handle_msg | 匹配请求标识并唤醒对应的异步等待方
  _handleMessage(ev) {
    const msg = ev?.data;
    if (!msg || typeof msg !== "object") return;
    const req = this._pending.get(msg.id);
    if (!req) return;
    this._pending.delete(msg.id);
    if (req.timer !== null) clearTimeout(req.timer);
    if (msg.ok) {
      req.resolve(msg);
    } else {
      const err = new Error(msg.error || "OPFS worker request failed");
      if (msg.code) err.code = msg.code;
      req.reject(err);
    }
  }

  // @section opfs_worker_reject_all | 在 Worker 异常中断时统一拒绝全部在途请求
  _rejectAll(err) {
    for (const req of this._pending.values()) {
      if (req.timer !== null) clearTimeout(req.timer);
      req.reject(err);
    }
    this._pending.clear();
  }

  // @section opfs_worker_call | 通过可转移缓冲发送单条 RPC 请求并受超时保护
  _call(payload, transfer = []) {
    if (this._closed) return Promise.reject(new Error("OpfsSyncWorkerClient is closed"));
    let w;
    try {
      w = this._spawnWorker();
    } catch (err) {
      return Promise.reject(err);
    }
    const id = this._reqSeq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`OPFS worker request "${payload.cmd}" timed out`));
      }, this._timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      try {
        w.postMessage({ ...payload, id }, transfer);
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  // @section opfs_worker_open | 通知 Worker 打开常驻 SyncAccessHandle 并回传解码后的初始状态
  async open({ enableBakeCache = false } = {}) {
    const res = await this._call({
      cmd: "open",
      dirName: this._dirName,
      compactMinBytes: this._compactMinBytes,
      enableBakeCache: Boolean(enableBakeCache),
      blobMaxEntries: this._blobMaxEntries,
      blobMaxBytes: this._blobMaxBytes
    });
    this._walBytes = res.walBytes || 0;
    this._compactions = res.compactions || 0;
    const files = new Map(Array.isArray(res.files) ? res.files : []);
    const meta = new Map(Array.isArray(res.meta) ? res.meta : []);
    return {
      files,
      meta,
      walBytes: this._walBytes,
      recordCount: res.recordCount || 0,
      truncated: Boolean(res.truncated),
      blobCacheReady: Boolean(res.blobCacheReady)
    };
  }

  // @section opfs_worker_append | 将二进制 WAL 帧通过 Transferable 零拷贝发往 Worker 同步追加
  async appendBytes(frameBytes, { flush = false } = {}) {
    const u8 = frameBytes instanceof Uint8Array
      ? frameBytes
      : (frameBytes instanceof ArrayBuffer ? new Uint8Array(frameBytes) : new Uint8Array(0));
    if (u8.byteLength === 0) return { walBytes: this._walBytes, bytesWritten: 0 };
    // Ensure sole ownership of ArrayBuffer before transferring
    const owned = (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength)
      ? u8
      : u8.slice();
    const res = await this._call(
      { cmd: "append", buffer: owned.buffer, flush: Boolean(flush) },
      [owned.buffer]
    );
    this._walBytes = res.walBytes ?? this._walBytes;
    this._writes++;
    return { walBytes: this._walBytes, bytesWritten: res.bytesWritten || owned.byteLength };
  }

  // @section opfs_worker_compact | 将完整快照二进制帧零拷贝传给 Worker 执行原子压缩
  async compactSnapshotBytes(snapBytes) {
    const u8 = snapBytes instanceof Uint8Array ? snapBytes : new Uint8Array(snapBytes);
    const owned = (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength)
      ? u8
      : u8.slice();
    const res = await this._call(
      { cmd: "compact_bytes", buffer: owned.buffer },
      [owned.buffer]
    );
    this._walBytes = res.walBytes ?? owned.byteLength;
    this._compactions = res.compactions ?? (this._compactions + 1);
    return { walBytes: this._walBytes, compactions: this._compactions };
  }

  // @section opfs_worker_compact_maps | 编码内存映射并驱动 Worker 覆写快照截断 WAL
  async compact(filesMap, metaMap) {
    const snap = encodeWalSnapshot(filesMap, metaMap);
    return this.compactSnapshotBytes(snap);
  }

  // @section opfs_worker_maybe_compact | 检查冗余度阈值并在需要时通过 Worker 压缩 WAL
  async maybeCompact(filesMap, metaMap, knownLiveBytes = -1) {
    if (this._walBytes < this._compactMinBytes) return false;
    const liveBytes = knownLiveBytes >= 0 ? knownLiveBytes : estimateLiveBytes(filesMap, metaMap);
    if (this._walBytes > Math.max(this._compactMinBytes, liveBytes * 3)) {
      await this.compact(filesMap, metaMap);
      return true;
    }
    return false;
  }

  // @section opfs_worker_blob_ops | 零拷贝读写 L2 持久化烘焙缓存二进制块
  async blobGet(key) {
    const res = await this._call({ cmd: "blob_get", key });
    if (!res.buffer) return null;
    return new Uint8Array(res.buffer);
  }

  async blobPut(key, bytes) {
    const u8 = bytes instanceof Uint8Array
      ? bytes
      : (bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : null);
    if (!u8 || u8.byteLength === 0) return false;
    const owned = (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength)
      ? u8
      : u8.slice();
    const res = await this._call(
      { cmd: "blob_put", key, buffer: owned.buffer },
      [owned.buffer]
    );
    return Boolean(res.stored);
  }

  async blobClear() {
    await this._call({ cmd: "blob_clear" });
  }

  async blobStats() {
    const res = await this._call({ cmd: "blob_stats" });
    return res.stats || null;
  }

  // @section opfs_worker_flush | 触发 Worker 内 SyncAccessHandle 强制刷盘
  async flush() {
    if (this._closed || !this._worker) return;
    await this._call({ cmd: "flush" });
  }

  // @section opfs_worker_stats | 返回 Worker 同步通道的字节占用写入与压缩统计
  getStats() {
    return {
      walBytes: this._walBytes,
      writes: this._writes,
      compactions: this._compactions
    };
  }

  // @section opfs_worker_close | 优雅关闭 Worker 内常驻同步句柄并终止线程
  async close() {
    if (this._closed) return;
    const w = this._worker;
    if (w) {
      try {
        await this._call({ cmd: "close" });
      } catch {}
    }
    this._closed = true;
    this._rejectAll(new Error("OpfsSyncWorkerClient closed"));
    if (w) {
      try { w.terminate?.(); } catch {}
    }
    this._worker = null;
  }
}
