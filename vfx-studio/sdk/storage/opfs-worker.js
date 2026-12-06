/**
 * Dedicated Web Worker for microsecond-level OPFS FileSystemSyncAccessHandle persistence.
 * - Holds persistent SyncAccessHandle(s) for workspace WAL and optional BakePool L2 binary slab
 * - Zero temporary swap files, zero per-op directory traversal IPC, Transferable zero-copy buffers
 * - Gracefully reports `code: "LOCKED"` on multi-tab NoModificationAllowedError for clean fallback
 * Strictly browser-safe: zero node:*, zero unguarded Buffer, zero Math.random().
 */
import {
  OpfsSyncAccessEngine,
  OpfsBlobSyncEngine,
  DEFAULT_OPFS_DIR,
  WAL_FILE_NAME,
  BAKE_SLAB_FILE_NAME,
  BAKE_INDEX_FILE_NAME,
  isOpfsLockError
} from "./opfs-driver.js";

// @section create_opfs_worker_handler | 创建可复用与可单测的 OPFS 同步存储 Worker 消息调度器
export function createOpfsWorkerHandler(postMessageFn, { storageManager = null } = {}) {
  let walEngine = null;
  let blobEngine = null;
  let queue = Promise.resolve();

  // @section close_engines | 安全释放当前持有的全部 OPFS 同步文件句柄
  function closeEngines() {
    if (walEngine) {
      try { walEngine.close(); } catch {}
      walEngine = null;
    }
    if (blobEngine) {
      try { blobEngine.close(); } catch {}
      blobEngine = null;
    }
  }

  // @section handle_open_cmd | 打开工作区目录与常驻 SyncAccessHandle 并回放 WAL 状态
  async function handleOpen(msg) {
    closeEngines();
    const sm = storageManager || globalThis.navigator?.storage || null;
    if (!sm || typeof sm.getDirectory !== "function") {
      return { ok: false, code: "UNSUPPORTED", error: "OPFS storage.getDirectory unavailable in worker" };
    }
    const dirName = typeof msg.dirName === "string" && msg.dirName.trim() ? msg.dirName.trim() : DEFAULT_OPFS_DIR;
    const root = await sm.getDirectory();
    const dir = await root.getDirectoryHandle(dirName, { create: true });
    const walFile = await dir.getFileHandle(WAL_FILE_NAME, { create: true });
    if (typeof walFile.createSyncAccessHandle !== "function") {
      return { ok: false, code: "UNSUPPORTED", error: "FileSystemSyncAccessHandle unavailable in worker" };
    }

    let walHandle;
    try {
      walHandle = await walFile.createSyncAccessHandle();
    } catch (err) {
      if (isOpfsLockError(err)) {
        return { ok: false, code: "LOCKED", error: err?.message || "OPFS workspace locked by another tab" };
      }
      throw err;
    }

    walEngine = new OpfsSyncAccessEngine(walHandle, {
      compactMinBytes: msg.compactMinBytes
    });
    const opened = walEngine.open();

    let blobCacheReady = false;
    if (msg.enableBakeCache) {
      try {
        const slabFile = await dir.getFileHandle(BAKE_SLAB_FILE_NAME, { create: true });
        const idxFile = await dir.getFileHandle(BAKE_INDEX_FILE_NAME, { create: true });
        const slabHandle = await slabFile.createSyncAccessHandle();
        let idxHandle = null;
        try {
          idxHandle = await idxFile.createSyncAccessHandle();
        } catch (idxErr) {
          try { slabHandle.close?.(); } catch {}
          throw idxErr;
        }
        blobEngine = new OpfsBlobSyncEngine(slabHandle, idxHandle, {
          maxEntries: msg.blobMaxEntries,
          maxBytes: msg.blobMaxBytes
        });
        blobEngine.open();
        blobCacheReady = true;
      } catch {
        blobEngine = null;
        blobCacheReady = false;
      }
    }

    return {
      ok: true,
      files: [...opened.files.entries()],
      meta: [...opened.meta.entries()],
      walBytes: opened.walBytes,
      recordCount: opened.recordCount,
      truncated: opened.truncated,
      compactions: 0,
      blobCacheReady
    };
  }

  // @section dispatch_worker_command | 按序分发单条 OPFS 同步读写压缩与缓存控制指令
  async function dispatch(msg) {
    const id = msg?.id;
    const cmd = msg?.cmd;
    try {
      if (cmd === "open") {
        const res = await handleOpen(msg);
        postMessageFn({ ...res, id });
        return;
      }
      if (cmd === "close") {
        closeEngines();
        postMessageFn({ ok: true, id });
        return;
      }
      if (cmd === "append") {
        if (!walEngine) throw new Error("OPFS workspace is not open");
        const buf = msg.buffer instanceof ArrayBuffer ? new Uint8Array(msg.buffer) : new Uint8Array(0);
        const res = walEngine.appendBytes(buf, { flush: Boolean(msg.flush) });
        postMessageFn({ ok: true, id, walBytes: res.walBytes, bytesWritten: res.bytesWritten });
        return;
      }
      if (cmd === "compact_bytes") {
        if (!walEngine) throw new Error("OPFS workspace is not open");
        const snap = msg.buffer instanceof ArrayBuffer ? new Uint8Array(msg.buffer) : null;
        if (!snap || snap.byteLength === 0) throw new Error("Empty snapshot buffer");
        const handle = walEngine._handle;
        const written = handle.write(snap, { at: 0 });
        if (written !== snap.byteLength) {
          throw new Error(`Short OPFS snapshot write: expected ${snap.byteLength}, wrote ${written}`);
        }
        if (typeof handle.truncate === "function") handle.truncate(snap.byteLength);
        if (typeof handle.flush === "function") handle.flush();
        walEngine._offset = snap.byteLength;
        walEngine._recordCount = 1;
        walEngine._compactions++;
        postMessageFn({ ok: true, id, walBytes: walEngine._offset, compactions: walEngine._compactions });
        return;
      }
      if (cmd === "flush") {
        if (walEngine) walEngine.flush();
        postMessageFn({ ok: true, id });
        return;
      }
      if (cmd === "blob_get") {
        if (!blobEngine) {
          postMessageFn({ ok: true, id, buffer: null });
          return;
        }
        const bytes = blobEngine.get(String(msg.key || ""));
        if (!bytes) {
          postMessageFn({ ok: true, id, buffer: null });
          return;
        }
        const owned = (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength)
          ? bytes
          : bytes.slice();
        postMessageFn({ ok: true, id, buffer: owned.buffer }, [owned.buffer]);
        return;
      }
      if (cmd === "blob_put") {
        if (!blobEngine) {
          postMessageFn({ ok: true, id, stored: false });
          return;
        }
        const bytes = msg.buffer instanceof ArrayBuffer ? new Uint8Array(msg.buffer) : null;
        const stored = bytes ? blobEngine.put(String(msg.key || ""), bytes) : false;
        postMessageFn({ ok: true, id, stored });
        return;
      }
      if (cmd === "blob_clear") {
        if (blobEngine) blobEngine.clear();
        postMessageFn({ ok: true, id });
        return;
      }
      if (cmd === "blob_stats") {
        postMessageFn({ ok: true, id, stats: blobEngine ? blobEngine.getStats() : null });
        return;
      }
      postMessageFn({ ok: false, id, error: `Unknown OPFS worker command: ${cmd}` });
    } catch (err) {
      const code = isOpfsLockError(err) ? "LOCKED" : (err?.code || "IO_ERROR");
      postMessageFn({ ok: false, id, code, error: String(err?.message || err) });
    }
  }

  return function onMessage(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    queue = queue.then(() => dispatch(msg));
  };
}

// @section bootstrap_dedicated_worker | 在真实 Dedicated Worker 运行时中绑定消息入口
if (
  typeof self !== "undefined"
  && typeof self.postMessage === "function"
  && typeof globalThis.document === "undefined"
) {
  const handle = createOpfsWorkerHandler((msg, transfer) => {
    if (Array.isArray(transfer) && transfer.length > 0) {
      self.postMessage(msg, transfer);
    } else {
      self.postMessage(msg);
    }
  });
  self.onmessage = event => {
    if (event.origin && self.location?.origin && event.origin !== self.location.origin) return;
    handle(event.data);
  };
}
