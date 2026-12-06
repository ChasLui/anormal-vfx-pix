import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  OP_PUT_FILE,
  OP_DEL_FILE,
  OP_CLEAR_FILES,
  OP_PUT_META,
  crc32Bytes,
  encodeWalFrame,
  encodeWalBatch,
  encodeWalSnapshot,
  decodeWalStream,
  encodeBakeBinary,
  decodeBakeBinary,
  OpfsSyncAccessEngine,
  OpfsBlobSyncEngine,
  OpfsAsyncDriver,
  OpfsWorkspaceStore,
  OpfsBakeCache,
  detectOpfsSupport
} from "./index.js";
import { createOpfsWorkerHandler } from "./opfs-worker.js";
import { BrowserProjectFS } from "../../app/browser-fs.js";
import { ProjectFS } from "../../app/project-fs.js";
import { BakePool } from "../../app/bake-pool.js";
import { createRegistry } from "../assets/registry.js";
import { renderClip } from "../core/pipeline.js";
import { bakeClipAudio } from "../audio/clip-audio.js";
import { createVfxFile } from "../core/vfx-file.js";
import { compileFile } from "../../app/graph-state.js";
import { decodeZipEntries } from "../export/zip.js";

const STORAGE_DIR = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = path.resolve(STORAGE_DIR, "..", "templates");

// @section load_template_fixture | 从仓库模板目录读取测试用内置 .vfx.json 模板
function loadTemplateFixture(fileName) {
  const full = path.join(TEMPLATES_DIR, path.basename(fileName));
  if (!fs.existsSync(full)) return null;
  return JSON.parse(fs.readFileSync(full, "utf8"));
}

// @section mock_opfs_filesystem | 高保真内存 OPFS 文件系统模拟支持独占 SyncAccessHandle 与异步 Writable
function createMockOpfsEnv() {
  const dirs = new Map(); // dirPath -> { files: Map<name, fileObj>, subdirs: Set<name> }
  const ensureDir = (dirPath) => {
    if (!dirs.has(dirPath)) {
      dirs.set(dirPath, { files: new Map(), subdirs: new Set() });
    }
    return dirs.get(dirPath);
  };
  ensureDir("");

  const makeFileObj = (name) => ({
    name,
    buf: new Uint8Array(4096),
    size: 0,
    locked: false
  });

  const ensureCap = (fileObj, needed) => {
    if (needed <= fileObj.buf.byteLength) return;
    let cap = Math.max(4096, fileObj.buf.byteLength);
    while (cap < needed) cap *= 2;
    const grown = new Uint8Array(cap);
    grown.set(fileObj.buf.subarray(0, fileObj.size), 0);
    fileObj.buf = grown;
  };

  const makeFileHandle = (dirPath, name) => {
    const dirRec = ensureDir(dirPath);
    if (!dirRec.files.has(name)) dirRec.files.set(name, makeFileObj(name));
    const fileObj = dirRec.files.get(name);

    return {
      kind: "file",
      name,
      async getFile() {
        const snap = fileObj.buf.slice(0, fileObj.size);
        return {
          size: snap.byteLength,
          async arrayBuffer() {
            return snap.buffer;
          }
        };
      },
      async createWritable({ keepExistingData = false } = {}) {
        if (fileObj.locked) {
          const err = new Error("Modifications are not allowed while a SyncAccessHandle lock is active");
          err.name = "NoModificationAllowedError";
          throw err;
        }
        let staging = keepExistingData ? fileObj.buf.slice(0, fileObj.size) : new Uint8Array(0);
        let cursor = 0;
        let closed = false;
        return {
          async write(chunk) {
            if (closed) throw new Error("Writable already closed");
            let data;
            let pos = cursor;
            if (chunk && typeof chunk === "object" && chunk.type === "write") {
              pos = Number.isFinite(chunk.position) ? chunk.position : cursor;
              data = chunk.data instanceof Uint8Array
                ? chunk.data
                : (chunk.data instanceof ArrayBuffer ? new Uint8Array(chunk.data) : new Uint8Array(0));
            } else if (chunk instanceof Uint8Array) {
              data = chunk;
            } else if (chunk instanceof ArrayBuffer) {
              data = new Uint8Array(chunk);
            } else if (typeof chunk === "string") {
              data = new TextEncoder().encode(chunk);
            } else {
              data = new Uint8Array(0);
            }
            const end = pos + data.byteLength;
            if (end > staging.byteLength) {
              const grown = new Uint8Array(end);
              grown.set(staging, 0);
              staging = grown;
            }
            staging.set(data, pos);
            cursor = end;
          },
          async close() {
            closed = true;
            ensureCap(fileObj, staging.byteLength);
            fileObj.buf.set(staging, 0);
            fileObj.size = staging.byteLength;
          },
          async abort() {
            closed = true;
          }
        };
      },
      async createSyncAccessHandle() {
        if (fileObj.locked) {
          const err = new Error("Access handle is already open in another context");
          err.name = "NoModificationAllowedError";
          throw err;
        }
        fileObj.locked = true;
        let closed = false;
        return {
          getSize() {
            if (closed) throw new Error("Handle closed");
            return fileObj.size;
          },
          read(buf, { at = 0 } = {}) {
            if (closed) throw new Error("Handle closed");
            const dst = buf instanceof Uint8Array
              ? buf
              : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
            if (at >= fileObj.size) return 0;
            const len = Math.min(dst.byteLength, fileObj.size - at);
            dst.set(fileObj.buf.subarray(at, at + len), 0);
            return len;
          },
          write(buf, { at = 0 } = {}) {
            if (closed) throw new Error("Handle closed");
            const src = buf instanceof Uint8Array
              ? buf
              : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
            const end = at + src.byteLength;
            ensureCap(fileObj, end);
            fileObj.buf.set(src, at);
            if (end > fileObj.size) fileObj.size = end;
            return src.byteLength;
          },
          truncate(newSize) {
            if (closed) throw new Error("Handle closed");
            const size = Math.max(0, Math.floor(newSize));
            ensureCap(fileObj, size);
            fileObj.size = size;
          },
          flush() {
            if (closed) throw new Error("Handle closed");
          },
          close() {
            if (closed) return;
            closed = true;
            fileObj.locked = false;
          }
        };
      }
    };
  };

  const makeDirHandle = (dirPath) => {
    const dirRec = ensureDir(dirPath);
    return {
      kind: "directory",
      name: dirPath.split("/").pop() || "",
      async getDirectoryHandle(name, { create = false } = {}) {
        const nextPath = dirPath ? `${dirPath}/${name}` : name;
        if (!dirs.has(nextPath)) {
          if (!create) {
            const err = new Error(`Directory not found: ${nextPath}`);
            err.name = "NotFoundError";
            throw err;
          }
          dirRec.subdirs.add(name);
          ensureDir(nextPath);
        }
        return makeDirHandle(nextPath);
      },
      async getFileHandle(name, { create = false } = {}) {
        if (!dirRec.files.has(name) && !create) {
          const err = new Error(`File not found: ${name}`);
          err.name = "NotFoundError";
          throw err;
        }
        return makeFileHandle(dirPath, name);
      }
    };
  };

  const storageManager = {
    async getDirectory() {
      return makeDirHandle("");
    }
  };

  // Worker factory wiring createOpfsWorkerHandler directly to storageManager
  const workerFactory = () => {
    let terminated = false;
    const w = {
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      postMessage(msg) {
        if (terminated) return;
        queueMicrotask(() => {
          if (!terminated) dispatch(msg);
        });
      },
      terminate() {
        terminated = true;
      }
    };
    const dispatch = createOpfsWorkerHandler((reply) => {
      if (terminated) return;
      queueMicrotask(() => {
        if (!terminated && typeof w.onmessage === "function") {
          w.onmessage({ data: reply });
        }
      });
    }, { storageManager });
    return w;
  };

  return { storageManager, workerFactory, dirs };
}

// @section mock_indexed_db | 轻量内存 IndexedDB 模拟用于验证无损一次性迁移至 OPFS
function createMockIndexedDb(initialFiles = [], initialMeta = []) {
  const filesStore = new Map(initialFiles.map(r => [r.path, structuredClone(r)]));
  const metaStore = new Map(initialMeta.map(r => [r.key, structuredClone(r)]));

  const makeReq = (fn) => {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = fn();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  };

  const db = {
    objectStoreNames: {
      contains: name => name === "files" || name === "meta"
    },
    transaction(storeName) {
      const target = storeName === "files" ? filesStore : metaStore;
      return {
        objectStore() {
          return {
            getAll: () => makeReq(() => [...target.values()].map(v => structuredClone(v))),
            get: key => makeReq(() => (target.has(key) ? structuredClone(target.get(key)) : undefined)),
            put: rec => makeReq(() => {
              const k = storeName === "files" ? rec.path : rec.key;
              target.set(k, structuredClone(rec));
              return k;
            }),
            delete: key => makeReq(() => { target.delete(key); }),
            clear: () => makeReq(() => { target.clear(); })
          };
        }
      };
    },
    close() {}
  };

  return {
    filesStore,
    metaStore,
    indexedDB: {
      open() {
        const req = { result: db, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
        queueMicrotask(() => {
          req.onsuccess?.({ target: req });
        });
        return req;
      }
    }
  };
}

test("Codec: IEEE 802.3 CRC32, binary WAL frames/batches/snapshots, and crash-safe tail recovery", () => {
  // Standard IEEE 802.3 CRC32 test vector for ASCII "123456789" === 0xCBF43926
  const vec = new TextEncoder().encode("123456789");
  assert.equal(crc32Bytes(vec), 0xcbf43926);

  const f1 = encodeWalFrame(OP_PUT_FILE, "samples/a.vfx.json", JSON.stringify({ kind: "file", path: "samples/a.vfx.json", data: { v: 1 } }));
  const f2 = encodeWalBatch([
    { op: OP_PUT_FILE, key: "samples/b.vfx.json", value: JSON.stringify({ kind: "file", path: "samples/b.vfx.json", data: { v: 2 } }) },
    { op: OP_PUT_META, key: "catalog", value: JSON.stringify({ hidden: ["body:x"], customPalettes: [] }) }
  ]);
  const f3 = encodeWalFrame(OP_DEL_FILE, "samples/a.vfx.json", null);

  const stream = new Uint8Array(f1.byteLength + f2.byteLength + f3.byteLength);
  stream.set(f1, 0);
  stream.set(f2, f1.byteLength);
  stream.set(f3, f1.byteLength + f2.byteLength);

  const decoded = decodeWalStream(stream);
  assert.equal(decoded.truncated, false);
  assert.equal(decoded.recordCount, 3);
  assert.equal(decoded.validBytes, stream.byteLength);
  assert.equal(decoded.files.has("samples/a.vfx.json"), false);
  assert.equal(JSON.parse(decoded.files.get("samples/b.vfx.json")).data.v, 2);
  assert.deepEqual(JSON.parse(decoded.meta.get("catalog")).hidden, ["body:x"]);

  // Truncated tail simulation (crash mid-write) recovers prior valid frames intact
  const partialTail = new Uint8Array(stream.byteLength + 17);
  partialTail.set(stream, 0);
  partialTail.set(f1.subarray(0, 17), stream.byteLength);
  const recoveredTrunc = decodeWalStream(partialTail);
  assert.equal(recoveredTrunc.truncated, true);
  assert.equal(recoveredTrunc.validBytes, stream.byteLength);
  assert.equal(recoveredTrunc.files.size, 1);

  // Corrupted 1-bit flip in final frame stops cleanly before corrupted frame
  const bitFlipped = stream.slice();
  bitFlipped[bitFlipped.byteLength - 2] ^= 0x04;
  const recoveredFlip = decodeWalStream(bitFlipped);
  assert.equal(recoveredFlip.truncated, true);
  assert.equal(recoveredFlip.validBytes, f1.byteLength + f2.byteLength);
  assert.equal(recoveredFlip.files.has("samples/a.vfx.json"), true);
  assert.equal(recoveredFlip.files.has("samples/b.vfx.json"), true);

  // Snapshot compaction round-trip
  const snap = encodeWalSnapshot(decoded.files, decoded.meta);
  const afterSnap = decodeWalStream(snap);
  assert.equal(afterSnap.truncated, false);
  assert.equal(afterSnap.recordCount, 1);
  assert.equal(afterSnap.files.size, 1);
  assert.equal(afterSnap.meta.size, 1);
});

test("OpfsSyncAccessEngine: synchronous WAL persistence, tail repair on reopen, and automatic compaction", async () => {
  const env = createMockOpfsEnv();
  const root = await env.storageManager.getDirectory();
  const dir = await root.getDirectoryHandle("test-sync-engine", { create: true });
  const fh = await dir.getFileHandle("workspace.opfs.wal", { create: true });

  const h1 = await fh.createSyncAccessHandle();
  const engine1 = new OpfsSyncAccessEngine(h1, { compactMinBytes: 4096 });
  assert.equal(engine1.open().walBytes, 0);

  // Overwrite same key 60 times to generate dead WAL bytes and trigger compaction
  const liveFiles = new Map();
  const liveMeta = new Map();
  for (let i = 0; i < 60; i++) {
    const val = JSON.stringify({ kind: "file", path: "hot.vfx.json", data: { rev: i, pad: "x".repeat(120) } });
    liveFiles.set("hot.vfx.json", val);
    engine1.appendOps([{ op: OP_PUT_FILE, key: "hot.vfx.json", value: val }]);
  }
  const beforeCompact = engine1.getStats().walBytes;
  assert.ok(beforeCompact > 8000);
  assert.equal(engine1.maybeCompact(liveFiles, liveMeta), true);
  const afterCompact = engine1.getStats().walBytes;
  assert.ok(afterCompact < beforeCompact / 5, `Compaction should shrink WAL drastically: ${beforeCompact} -> ${afterCompact}`);
  engine1.close();

  // Inject garbage truncated bytes at end of underlying file and verify auto-repair on reopen
  const rawFileObj = env.dirs.get("test-sync-engine").files.get("workspace.opfs.wal");
  const dirtyLen = rawFileObj.size + 11;
  const dirty = new Uint8Array(Math.max(4096, dirtyLen));
  dirty.set(rawFileObj.buf.subarray(0, rawFileObj.size), 0);
  dirty.fill(0xee, rawFileObj.size, dirtyLen);
  rawFileObj.buf = dirty;
  rawFileObj.size = dirtyLen;

  const h2 = await fh.createSyncAccessHandle();
  const engine2 = new OpfsSyncAccessEngine(h2);
  const reopened = engine2.open();
  assert.equal(reopened.truncated, true);
  assert.equal(reopened.walBytes, afterCompact);
  assert.equal(rawFileObj.size, afterCompact, "Corrupted tail must be truncated on disk");
  assert.equal(JSON.parse(reopened.files.get("hot.vfx.json")).data.rev, 59);
  engine2.close();
});

test("OpfsWorkspaceStore: opfs-sync persistence, multi-tab LOCKED fallback to indexeddb, and opfs-async format interoperability", async () => {
  const env = createMockOpfsEnv();
  const cap = detectOpfsSupport({ storageManager: env.storageManager, hasWorker: true });
  assert.equal(cap.supported, true);
  assert.equal(cap.syncWorkerSupported, true);

  // Tab A opens with opfs-sync (holds exclusive SyncAccessHandle lock)
  const tabA = new OpfsWorkspaceStore({
    opfsDirName: "shared-ws",
    storageManager: env.storageManager,
    workerFactory: env.workerFactory,
    enableBakeCache: true,
    migrateFromIndexedDb: false
  });
  assert.equal(await tabA.init(), "opfs-sync");
  assert.equal(tabA.isOpfs, true);
  assert.equal(tabA.hasBakeBlobChannel, true);

  await tabA.putFilesBatch([
    { kind: "folder", path: "samples", updatedAt: "2026-12-06T00:00:00.000Z" },
    { kind: "file", path: "samples/slash.vfx.json", data: { name: "TabA斩击" }, updatedAt: "2026-12-06T00:00:00.000Z" }
  ]);
  await tabA.putMeta("catalog", { hidden: ["body:a"], customPalettes: [] });
  await tabA.flush();

  // Tab B opens same workspace while Tab A holds exclusive lock -> skips locked opfs-async and degrades cleanly to indexeddb
  const mockIdb = createMockIndexedDb();
  const prevIdb = globalThis.indexedDB;
  globalThis.indexedDB = mockIdb.indexedDB;
  try {
    const tabB = new OpfsWorkspaceStore({
      opfsDirName: "shared-ws",
      storageManager: env.storageManager,
      workerFactory: env.workerFactory,
      migrateFromIndexedDb: false
    });
    assert.equal(await tabB.init(), "indexeddb");
    // Writes succeed cleanly without throwing NoModificationAllowedError
    await tabB.putFile({ kind: "file", path: "samples/tab_b_idb.vfx.json", data: { name: "TabB双标签写入" }, updatedAt: "2026-12-06T00:01:00.000Z" });
    await tabB.flush();
    assert.equal((await tabB.getFile("samples/tab_b_idb.vfx.json")).data.name, "TabB双标签写入");
    await tabB.close();
  } finally {
    if (prevIdb === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = prevIdb;
  }

  // Close Tab A, then open opfs-async to prove 100% WAL binary format interoperability with opfs-sync
  await tabA.close();

  const asyncStore = new OpfsWorkspaceStore({
    opfsDirName: "shared-ws",
    preferredBackend: "opfs-async",
    storageManager: env.storageManager,
    workerFactory: env.workerFactory,
    migrateFromIndexedDb: false
  });
  assert.equal(await asyncStore.init(), "opfs-async");
  const readByAsync = await asyncStore.getFile("samples/slash.vfx.json");
  assert.equal(readByAsync.data.name, "TabA斩击");

  await asyncStore.putFile({ kind: "file", path: "samples/from_b.vfx.json", data: { name: "TabB异步写入" }, updatedAt: "2026-12-06T00:01:00.000Z" });
  await asyncStore.flush();
  await asyncStore.close();

  const tabC = new OpfsWorkspaceStore({
    opfsDirName: "shared-ws",
    storageManager: env.storageManager,
    workerFactory: env.workerFactory,
    migrateFromIndexedDb: false
  });
  assert.equal(await tabC.init(), "opfs-sync");
  assert.equal((await tabC.getFile("samples/slash.vfx.json")).data.name, "TabA斩击");
  assert.equal((await tabC.getFile("samples/from_b.vfx.json")).data.name, "TabB异步写入");
  assert.deepEqual((await tabC.getMeta("catalog")).hidden, ["body:a"]);
  await tabC.close();
});

test("OpfsWorkspaceStore: seamless one-time read-only migration from legacy IndexedDB into OPFS", async () => {
  const env = createMockOpfsEnv();
  const legacyVfx = createVfxFile("curve", { name: "老用户旧工程" });
  const mockIdb = createMockIndexedDb(
    [
      { kind: "folder", path: "legacy", updatedAt: "2026-01-01T00:00:00.000Z" },
      { kind: "file", path: "legacy/old.vfx.json", data: legacyVfx, updatedAt: "2026-01-01T00:00:00.000Z" }
    ],
    [
      { key: "workspaceSeeded", value: true },
      { key: "catalog", value: { hidden: ["trait:old"], customPalettes: [] } }
    ]
  );

  const prevIdb = globalThis.indexedDB;
  globalThis.indexedDB = mockIdb.indexedDB;
  try {
    const store = new OpfsWorkspaceStore({
      opfsDirName: "migrated-ws",
      storageManager: env.storageManager,
      workerFactory: env.workerFactory,
      migrateFromIndexedDb: true
    });
    assert.equal(await store.init(), "opfs-sync");
    assert.equal(store.getStats().migratedFromIdb, true);
    const migrated = await store.getFile("legacy/old.vfx.json");
    assert.equal(migrated.data.name, "老用户旧工程");
    assert.deepEqual((await store.getMeta("catalog")).hidden, ["trait:old"]);
    // Legacy IndexedDB records remain intact (read-only migration)
    assert.equal(mockIdb.filesStore.size, 2);
    await store.close();

    // Reopening from OPFS persists migrated data even without IndexedDB present
    delete globalThis.indexedDB;
    const reopened = new OpfsWorkspaceStore({
      opfsDirName: "migrated-ws",
      storageManager: env.storageManager,
      workerFactory: env.workerFactory,
      migrateFromIndexedDb: true
    });
    assert.equal(await reopened.init(), "opfs-sync");
    assert.equal(reopened.getStats().migratedFromIdb, false);
    assert.equal((await reopened.getFile("legacy/old.vfx.json")).data.name, "老用户旧工程");
    await reopened.close();
  } finally {
    if (prevIdb === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = prevIdb;
  }
});

test("BrowserProjectFS & ProjectFS with OPFS backend: CRUD, atomic folder move/remove, tree cache, ZIP, and persistence across reload", async () => {
  const env = createMockOpfsEnv();
  const pfs = new ProjectFS({
    mode: "browser",
    browserFsOptions: {
      opfsDirName: "studio-e2e-ws",
      storageManager: env.storageManager,
      workerFactory: env.workerFactory,
      templateLoader: loadTemplateFixture,
      migrateFromIndexedDb: false
    }
  });
  await pfs.init();
  assert.equal(pfs.storageBackend, "opfs-sync");

  const tree1 = await pfs.fetchTree();
  assert.equal(tree1.length, 1);
  assert.equal(tree1[0].path, "samples");

  // Mutating returned tree must not corrupt cached tree
  tree1[0].name = "mutated_locally";
  const tree2 = await pfs.fetchTree();
  assert.equal(tree2[0].name, "samples");

  const vfx = createVfxFile("curve", { name: "OPFS 高速工程" });
  const w = await pfs.writeFile("custom/deep/opfs_fast.vfx.json", vfx);
  assert.equal(w.ok, true);
  assert.equal((await pfs.readFile("custom/deep/opfs_fast.vfx.json")).name, "OPFS 高速工程");

  // Atomic folder move
  await pfs.move("custom", "archived");
  await assert.rejects(() => pfs.readFile("custom/deep/opfs_fast.vfx.json"), /File not found/);
  assert.equal((await pfs.readFile("archived/deep/opfs_fast.vfx.json")).name, "OPFS 高速工程");

  // Workspace ZIP export includes moved file
  const zip = await pfs.exportWorkspaceZip();
  assert.equal(zip.ok, true);
  const zipNames = new Set(decodeZipEntries(zip.bytes).map(e => e.name));
  assert.ok(zipNames.has("archived/deep/opfs_fast.vfx.json"));

  const stats = pfs.getStorageStats();
  assert.equal(stats.backend, "opfs-sync");
  assert.ok(stats.walBytes > 0);
  await pfs.destroy();

  // Simulate full browser reload with brand-new ProjectFS pointing at same OPFS directory
  const pfsReloaded = new ProjectFS({
    mode: "browser",
    browserFsOptions: {
      opfsDirName: "studio-e2e-ws",
      storageManager: env.storageManager,
      workerFactory: env.workerFactory,
      templateLoader: loadTemplateFixture,
      migrateFromIndexedDb: false
    }
  });
  await pfsReloaded.init();
  assert.equal(pfsReloaded.storageBackend, "opfs-sync");
  assert.equal((await pfsReloaded.readFile("archived/deep/opfs_fast.vfx.json")).name, "OPFS 高速工程");
  await pfsReloaded.remove("archived");
  await assert.rejects(() => pfsReloaded.readFile("archived/deep/opfs_fast.vfx.json"), /File not found/);
  await pfsReloaded.destroy();
});

test("OpfsBakeCache & BakePool L2: pixel-exact & audio-exact recovery across reload with zero re-rendering + LRU eviction", async () => {
  const reg = createRegistry();
  const tpl = loadTemplateFixture("attack_crescent.vfx.json") || createVfxFile("curve", { name: "Bake L2 Test" });
  const compiled = compileFile(tpl, reg);
  const expectedRender = renderClip(compiled, reg);
  const expectedAudio = bakeClipAudio(expectedRender, compiled, reg);

  // 1. Binary bake codec bit-exact round-trip + corruption rejection
  const encoded = encodeBakeBinary("sig_v1", expectedRender, expectedAudio);
  const decoded = decodeBakeBinary(encoded, "sig_v1");
  assert.ok(decoded);
  assert.equal(decoded.render.frameCount, expectedRender.frameCount);
  assert.equal(decoded.render.width, expectedRender.width);
  assert.equal(decoded.render.height, expectedRender.height);
  for (let f = 0; f < expectedRender.frameCount; f++) {
    assert.deepEqual(decoded.render.frames[f].front, expectedRender.frames[f].front);
    assert.deepEqual(decoded.render.frames[f].back, expectedRender.frames[f].back);
  }
  assert.deepEqual(decoded.baked.dryL, expectedAudio.dryL);
  assert.deepEqual(decoded.baked.dryR, expectedAudio.dryR);
  assert.deepEqual(decoded.baked.wetL, expectedAudio.wetL);
  assert.deepEqual(decoded.baked.wetR, expectedAudio.wetR);
  assert.equal(decodeBakeBinary(encoded, "wrong_sig"), null);
  const corrupted = encoded.slice();
  corrupted[corrupted.byteLength - 5] ^= 0x10;
  assert.equal(decodeBakeBinary(corrupted, "sig_v1"), null);

  // 2. End-to-end BakePool with OPFS L2 cache across simulated page reload
  const env = createMockOpfsEnv();
  const bfs1 = new BrowserProjectFS({
    opfsDirName: "bake-l2-ws",
    storageManager: env.storageManager,
    workerFactory: env.workerFactory,
    templateLoader: loadTemplateFixture,
    enableBakeCache: true,
    migrateFromIndexedDb: false
  });
  await bfs1.init();
  const bakeCache1 = bfs1.getBakeCache();
  assert.ok(bakeCache1, "Expected OPFS bake cache channel to be available");

  let renderCalls1 = 0;
  const pool1 = new BakePool({
    maxWorkers: 0,
    persistentCache: bakeCache1,
    loadClipAudio: async () => ({ bakeClipAudio }),
    renderClipFn: (proj, r) => {
      renderCalls1++;
      return renderClip(proj, r);
    }
  });

  const firstResult = await new Promise((resolve, reject) => {
    pool1.bake({
      nodeId: "__file_stage__",
      project: compiled,
      renderProject: compiled,
      registry: reg,
      bakeAudio: true,
      onComplete: resolve,
      onError: reject
    });
  });
  assert.equal(firstResult.fromCache, false);
  assert.equal(renderCalls1, 1);

  // Allow fire-and-forget L2 write to commit, then flush and simulate reload
  await new Promise(r => setTimeout(r, 20));
  pool1.destroy();
  await bfs1.destroy();

  // Session 2 (fresh page reload: empty L1 memory cache, same OPFS directory)
  const bfs2 = new BrowserProjectFS({
    opfsDirName: "bake-l2-ws",
    storageManager: env.storageManager,
    workerFactory: env.workerFactory,
    templateLoader: loadTemplateFixture,
    enableBakeCache: true,
    migrateFromIndexedDb: false
  });
  await bfs2.init();
  const bakeCache2 = bfs2.getBakeCache();

  let renderCalls2 = 0;
  let audioCalls2 = 0;
  const pool2 = new BakePool({
    maxWorkers: 0,
    persistentCache: bakeCache2,
    loadClipAudio: async () => {
      audioCalls2++;
      return { bakeClipAudio };
    },
    renderClipFn: (proj, r) => {
      renderCalls2++;
      return renderClip(proj, r);
    }
  });

  const secondResult = await new Promise((resolve, reject) => {
    pool2.bake({
      nodeId: "__file_stage__",
      project: compiled,
      renderProject: compiled,
      registry: reg,
      bakeAudio: true,
      onComplete: resolve,
      onError: reject
    });
  });

  assert.equal(secondResult.fromCache, true);
  assert.equal(secondResult.cacheTier, "opfs");
  assert.equal(renderCalls2, 0, "OPFS L2 hit must skip CPU/WASM rendering completely");
  assert.equal(audioCalls2, 0, "OPFS L2 hit must skip DSP audio synthesis completely");
  assert.equal(pool2.getCacheStats().persistentHits, 1);
  for (let f = 0; f < expectedRender.frameCount; f++) {
    assert.deepEqual(secondResult.render.frames[f].front, expectedRender.frames[f].front);
    assert.deepEqual(secondResult.render.frames[f].back, expectedRender.frames[f].back);
  }
  assert.deepEqual(secondResult.baked.dryL, expectedAudio.dryL);

  pool2.destroy();
  await bfs2.destroy();

  // 3. OpfsBlobSyncEngine LRU eviction & slab compaction
  const root = await env.storageManager.getDirectory();
  const dir = await root.getDirectoryHandle("blob-lru-test", { create: true });
  const slabH = await (await dir.getFileHandle("slab.bin", { create: true })).createSyncAccessHandle();
  const idxH = await (await dir.getFileHandle("idx.json", { create: true })).createSyncAccessHandle();
  const blobEng = new OpfsBlobSyncEngine(slabH, idxH, { maxEntries: 2, maxBytes: 128 * 1024 });
  blobEng.open();

  const b1 = new Uint8Array(40 * 1024).fill(1);
  const b2 = new Uint8Array(40 * 1024).fill(2);
  const b3 = new Uint8Array(40 * 1024).fill(3);
  assert.equal(blobEng.put("k1", b1), true);
  assert.equal(blobEng.put("k2", b2), true);
  assert.equal(blobEng.get("k1")[0], 1); // Touch k1 so k2 is oldest
  assert.equal(blobEng.put("k3", b3), true); // Should evict k2
  assert.equal(blobEng.get("k2"), null);
  assert.equal(blobEng.get("k1")[0], 1);
  assert.equal(blobEng.get("k3")[0], 3);
  blobEng.close();
});

test("Storage SDK browser-safe boundary: zero node:* imports, zero unguarded Buffer, zero Math.random()", () => {
  const files = ["codec.js", "opfs-driver.js", "opfs-worker.js", "index.js"];
  for (const name of files) {
    const raw = fs.readFileSync(path.join(STORAGE_DIR, name), "utf8");
    const stripped = raw
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/\/\/[^\n]*/g, " ");
    assert.equal(/\bfrom\s+["']node:/.test(stripped), false, `${name} must not import node:*`);
    assert.equal(/\bMath\.random\s*\(/.test(stripped), false, `${name} must not call Math.random()`);
    assert.equal(/\bBuffer\s*(?:\.|\()/.test(stripped), false, `${name} must not reference Buffer`);
  }
});

test("Performance: OPFS WAL + write-through mirror + tree cache achieves strong speedup over naive per-file OPFS", async () => {
  const env = createMockOpfsEnv();
  const sampleVfx = loadTemplateFixture("attack_crescent.vfx.json") || createVfxFile("curve", { name: "Perf Sample" });
  const fileCount = 30;

  // Baseline: naive per-file OPFS (getDirectoryHandle + getFileHandle + getFile/createWritable per file)
  const root = await env.storageManager.getDirectory();
  const naiveDir = await root.getDirectoryHandle("naive-per-file", { create: true });
  const naiveSamples = await naiveDir.getDirectoryHandle("samples", { create: true });
  const sampleJson = JSON.stringify(sampleVfx);
  for (let i = 0; i < fileCount; i++) {
    const fh = await naiveSamples.getFileHandle(`fx_${i}.vfx.json`, { create: true });
    const w = await fh.createWritable();
    await w.write(sampleJson);
    await w.close();
  }

  // Optimized: BrowserProjectFS on opfs-sync
  const bfs = new BrowserProjectFS({
    opfsDirName: "fast-opfs-perf",
    storageManager: env.storageManager,
    workerFactory: env.workerFactory,
    templateLoader: () => null,
    migrateFromIndexedDb: false
  });
  await bfs.init();
  const batchRecs = [{ kind: "folder", path: "samples", updatedAt: "2026-12-06T00:00:00.000Z" }];
  for (let i = 0; i < fileCount; i++) {
    batchRecs.push({
      kind: "file",
      path: `samples/fx_${i}.vfx.json`,
      data: { ...sampleVfx, name: `FX ${i}` },
      updatedAt: "2026-12-06T00:00:00.000Z"
    });
  }
  await bfs.storage.putFilesBatch(batchRecs);
  // Warm up JIT & tree cache
  await bfs.fetchTree();
  await bfs.fetchTree({ readonly: true });

  const loops = 40;
  const td = new TextDecoder();
  const tNaive0 = performance.now();
  for (let iter = 0; iter < loops; iter++) {
    const items = [];
    for (let i = 0; i < fileCount; i++) {
      const fh = await naiveSamples.getFileHandle(`fx_${i}.vfx.json`);
      const file = await fh.getFile();
      const buf = await file.arrayBuffer();
      const obj = JSON.parse(td.decode(buf));
      items.push({ path: `samples/fx_${i}.vfx.json`, name: obj.name });
    }
    assert.equal(items.length, fileCount);
  }
  const naiveMs = Math.max(0.01, performance.now() - tNaive0);

  const tFast0 = performance.now();
  for (let iter = 0; iter < loops; iter++) {
    const tree = await bfs.fetchTree({ readonly: true });
    assert.ok(tree.length >= 1);
  }
  const fastMs = Math.max(0.001, performance.now() - tFast0);

  const speedup = naiveMs / fastMs;
  assert.ok(
    speedup >= 50,
    `Expected >=50x speedup on cached tree listing (naive=${naiveMs.toFixed(2)}ms, fast=${fastMs.toFixed(2)}ms, ratio=${speedup.toFixed(1)}x)`
  );
  await bfs.destroy();
});
