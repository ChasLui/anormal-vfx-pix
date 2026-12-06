#!/usr/bin/env node
/**
 * Reproducible OPFS Storage + BakePool L2 Benchmark Harness.
 * Measures BOTH:
 *   1. Real OS filesystem I/O (persistent fd WAL SyncAccessHandle vs per-file swap+rename createWritable)
 *   2. Pure in-memory protocol/cache paths (O(1) tree cache, zero-deserialize reads, zero-span BakePool L2)
 *
 * Usage:
 *   node scripts/bench-opfs.mjs [--samples=50] [--files=32] [--json]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  OpfsSyncAccessEngine,
  OpfsBlobSyncEngine,
  OpfsWorkspaceStore,
  OpfsBakeCache,
  encodeBakeBinary
} from "../vfx-studio/sdk/storage/index.js";
import { BrowserProjectFS } from "../vfx-studio/app/browser-fs.js";
import { createRegistry } from "../vfx-studio/sdk/assets/registry.js";
import { renderClip } from "../vfx-studio/sdk/core/pipeline.js";
import { bakeClipAudio } from "../vfx-studio/sdk/audio/clip-audio.js";
import { compileFile } from "../vfx-studio/app/graph-state.js";

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPTS_DIR, "..");
const TEMPLATES_DIR = path.join(REPO_ROOT, "vfx-studio", "sdk", "templates");

// @section parse_args | 解析命令行采样次数文件数与输出格式参数
function parseArgs(argv) {
  let samples = 50;
  let files = 32;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") json = true;
    else if (a.startsWith("--samples=")) samples = Math.max(5, Math.floor(Number(a.slice(10)) || 50));
    else if (a.startsWith("--files=")) files = Math.max(8, Math.floor(Number(a.slice(8)) || 32));
  }
  return { samples, files, json };
}

// @section load_templates | 从本地模板目录加载全部内置特效工程样本
function loadAllTemplates() {
  const names = fs.readdirSync(TEMPLATES_DIR).filter(f => f.endsWith(".vfx.json")).sort();
  return names.map(fileName => ({
    fileName,
    data: JSON.parse(fs.readFileSync(path.join(TEMPLATES_DIR, fileName), "utf8"))
  }));
}

// @section posix_sync_handle | 使用真实操作系统文件描述符实现 SyncAccessHandle 接口用于真磁盘基准
function createPosixSyncHandle(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, "a+");
  let size = fs.fstatSync(fd).size;
  let closed = false;
  return {
    getSize() {
      return size;
    },
    read(buf, { at = 0 } = {}) {
      const dst = buf instanceof Uint8Array ? buf : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      return fs.readSync(fd, dst, 0, dst.byteLength, at);
    },
    write(buf, { at = 0 } = {}) {
      const src = buf instanceof Uint8Array ? buf : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      const written = fs.writeSync(fd, src, 0, src.byteLength, at);
      if (at + written > size) size = at + written;
      return written;
    },
    truncate(newSize) {
      const sz = Math.max(0, Math.floor(newSize));
      fs.ftruncateSync(fd, sz);
      size = sz;
    },
    flush() {
      fs.fsyncSync(fd);
    },
    close() {
      if (closed) return;
      closed = true;
      fs.closeSync(fd);
    }
  };
}

// @section run_benchmark | 运行真实磁盘内核与纯内存六大核心 OPFS 性能基准测试
async function main() {
  const { samples, files: fileCount, json } = parseArgs(process.argv.slice(2));
  const templates = loadAllTemplates();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-opfs-bench-"));

  try {
    const dataset = [];
    for (let i = 0; i < fileCount; i++) {
      const tpl = templates[i % templates.length];
      const obj = { ...structuredClone(tpl.data), name: `${tpl.data.name || tpl.fileName}_${i}` };
      const name = `fx_${String(i).padStart(3, "0")}.vfx.json`;
      dataset.push({ name, path: `samples/${name}`, obj });
    }

    // Real POSIX disk workspace simulating per-file OPFS createWritable (swap file + atomic rename)
    const naiveDiskDir = path.join(tmpDir, "naive_per_file", "samples");
    fs.mkdirSync(naiveDiskDir, { recursive: true });
    for (const d of dataset) {
      fs.writeFileSync(path.join(naiveDiskDir, d.name), JSON.stringify(d.obj), "utf8");
    }

    // Real POSIX persistent fd SyncAccessHandle backing OpfsWorkspaceStore & BrowserProjectFS
    const walPath = path.join(tmpDir, "opfs_wal", "workspace.opfs.wal");
    const walHandle = createPosixSyncHandle(walPath);
    const walEngine = new OpfsSyncAccessEngine(walHandle, { compactMinBytes: 8 * 1024 * 1024 });
    const bfs = new BrowserProjectFS({
      syncEngine: walEngine,
      templateLoader: () => null,
      migrateFromIndexedDb: false
    });
    await bfs.init();
    await bfs.storage.putFilesBatch([
      { kind: "folder", path: "samples", updatedAt: "2026-12-06T00:00:00.000Z" },
      ...dataset.map(d => ({ kind: "file", path: d.path, data: d.obj, updatedAt: "2026-12-06T00:00:00.000Z" }))
    ]);

    const results = [];
    const measure = async (name, ioReduction, baselineFn, optimizedFn, iters = samples) => {
      await baselineFn(0);
      await optimizedFn(0);

      const t0 = performance.now();
      for (let i = 0; i < iters; i++) await baselineFn(i);
      const baseMs = Math.max(0.001, performance.now() - t0);

      const t1 = performance.now();
      for (let i = 0; i < iters; i++) await optimizedFn(i);
      const optMs = Math.max(0.0005, performance.now() - t1);

      results.push({
        workload: name,
        ioReduction,
        iterations: iters,
        baselineMs: Number(baseMs.toFixed(3)),
        optimizedMs: Number(optMs.toFixed(3)),
        speedup: Number((baseMs / optMs).toFixed(1))
      });
    };

    // 1. fetchTree (isolated clone) vs real per-file disk directory scan + read + parse
    await measure(
      `fetchTree isolated (${fileCount} projects, real disk)`,
      `${fileCount} reads -> 0`,
      async () => {
        const names = fs.readdirSync(naiveDiskDir);
        const out = [];
        for (let i = 0; i < names.length; i++) {
          const parsed = JSON.parse(fs.readFileSync(path.join(naiveDiskDir, names[i]), "utf8"));
          out.push({ path: `samples/${names[i]}`, name: parsed.name, nodes: parsed.graph?.nodes?.length || 0 });
        }
        return out;
      },
      async () => bfs.fetchTree(),
      samples
    );

    // 2. fetchTree readonly view vs real per-file disk scan
    await measure(
      `fetchTree readonly (${fileCount} projects, real disk)`,
      `${fileCount} reads -> 0`,
      async () => {
        const names = fs.readdirSync(naiveDiskDir);
        const out = [];
        for (let i = 0; i < names.length; i++) {
          const parsed = JSON.parse(fs.readFileSync(path.join(naiveDiskDir, names[i]), "utf8"));
          out.push({ path: `samples/${names[i]}`, name: parsed.name, nodes: parsed.graph?.nodes?.length || 0 });
        }
        return out;
      },
      async () => bfs.fetchTree({ readonly: true }),
      samples
    );

    // 3. Hot file raw read (ZIP export / inspector) vs per-file disk read
    await measure(
      "hot_file_raw_read (zero-deserialize mirror vs disk read)",
      "1 read -> 0",
      (i = 0) => fs.readFileSync(path.join(naiveDiskDir, dataset[i % dataset.length].name), "utf8"),
      (i = 0) => bfs.storage.getFileRawSync(dataset[i % dataset.length].path),
      samples * 10
    );

    // 4. Batch seed 16 projects: per-file swap+rename (Chromium OPFS createWritable) vs single OP_BATCH SyncAccessHandle
    const batchRecs = [
      { kind: "folder", path: "seed", updatedAt: "2026-12-06T00:00:00.000Z" },
      ...dataset.slice(0, 16).map(d => ({ kind: "file", path: `seed/${d.name}`, data: d.obj, updatedAt: "2026-12-06T00:00:00.000Z" }))
    ];
    const swapDir = path.join(tmpDir, "naive_swap");
    fs.mkdirSync(swapDir, { recursive: true });
    const batchWalHandle = createPosixSyncHandle(path.join(tmpDir, "batch_wal", "workspace.opfs.wal"));
    const batchEngine = new OpfsSyncAccessEngine(batchWalHandle, { compactMinBytes: 64 * 1024 * 1024 });
    const batchStore = new OpfsWorkspaceStore({ syncEngine: batchEngine, migrateFromIndexedDb: false });
    await batchStore.init();

    await measure(
      "batch_seed_16 (per-file swap+rename vs 1 OP_BATCH SyncHandle)",
      "16 swap+rename -> 1 write",
      async () => {
        for (let i = 0; i < 16; i++) {
          const target = path.join(swapDir, dataset[i].name);
          const swap = `${target}.crswap`;
          fs.writeFileSync(swap, JSON.stringify(dataset[i].obj), "utf8");
          fs.renameSync(swap, target);
        }
      },
      async () => batchStore.putFilesBatch(batchRecs),
      Math.min(20, samples)
    );
    await batchStore.close();

    // 5. Autosave write burst: per-save swap+rename vs SyncAccessHandle WAL append
    const hotTarget = path.join(swapDir, "hot.vfx.json");
    const hotObj = dataset[0].obj;
    await measure(
      "autosave_burst (swap+rename vs SyncAccessHandle WAL append)",
      "open+write+rename -> 1 pwrite",
      async () => {
        const swap = `${hotTarget}.crswap`;
        fs.writeFileSync(swap, JSON.stringify(hotObj), "utf8");
        fs.renameSync(swap, hotTarget);
      },
      async () => bfs.storage.putFile({ kind: "file", path: "samples/fx_000.vfx.json", data: hotObj, updatedAt: "2026-12-06T00:00:00.000Z" }),
      samples * 2
    );

    // 6. Post-reload BakePool L2 (real disk SyncAccessHandle Slab + Zero-Span trimming) vs cold render+audio
    const reg = createRegistry();
    const crescent = templates.find(t => t.fileName === "attack_crescent.vfx.json")?.data || dataset[0].obj;
    const compiled = compileFile(crescent, reg);
    const coldRender = renderClip(compiled, reg);
    const coldAudio = bakeClipAudio(coldRender, compiled, reg);

    const rawRgbaAudioBytes =
      coldRender.frames.reduce((s, f) => s + f.front.byteLength + f.back.byteLength, 0)
      + coldAudio.dryL.byteLength * 4;
    const trimmedBlobBytes = encodeBakeBinary("crescent_sig", coldRender, coldAudio).byteLength;

    const slabH = createPosixSyncHandle(path.join(tmpDir, "bake_l2", "slab.bin"));
    const idxH = createPosixSyncHandle(path.join(tmpDir, "bake_l2", "idx.json"));
    const blobEng = new OpfsBlobSyncEngine(slabH, idxH);
    blobEng.open();
    const l2 = new OpfsBakeCache({ blobEngine: blobEng });
    await l2.put("crescent_key", "crescent_sig", coldRender, coldAudio);

    await measure(
      `post_reload_bake (cold render+DSP vs OPFS L2, ${(rawRgbaAudioBytes / trimmedBlobBytes).toFixed(1)}x smaller)`,
      "20f WASM+DSP -> 1 pread",
      async () => {
        const r = renderClip(compiled, reg);
        const a = bakeClipAudio(r, compiled, reg);
        return { r, a };
      },
      async () => l2.get("crescent_key", "crescent_sig"),
      Math.min(20, samples)
    );
    blobEng.close();
    await bfs.destroy();

    if (json) {
      console.log(JSON.stringify({
        samples,
        files: fileCount,
        bakeBlobCompression: {
          rawBytes: rawRgbaAudioBytes,
          trimmedBytes: trimmedBlobBytes,
          ratio: Number((rawRgbaAudioBytes / trimmedBlobBytes).toFixed(2))
        },
        results
      }, null, 2));
      return;
    }

    console.log(`\nOPFS High-Performance Storage Benchmark (real OS disk fd, samples=${samples}, files=${fileCount})`);
    console.log(`BakePool L2 Zero-Span Compression: ${(rawRgbaAudioBytes / 1024).toFixed(0)} KB -> ${(trimmedBlobBytes / 1024).toFixed(0)} KB (${(rawRgbaAudioBytes / trimmedBlobBytes).toFixed(2)}x smaller)\n`);
    console.log(
      "Workload".padEnd(64),
      "I/O".padEnd(28),
      "Baseline".padStart(10),
      "OPFS Opt".padStart(10),
      "Speedup".padStart(10)
    );
    console.log("-".repeat(126));
    for (const r of results) {
      console.log(
        r.workload.padEnd(64),
        r.ioReduction.padEnd(28),
        `${r.baselineMs.toFixed(2)}ms`.padStart(10),
        `${r.optimizedMs.toFixed(2)}ms`.padStart(10),
        `${r.speedup.toFixed(1)}x`.padStart(10)
      );
    }
    console.log("");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
