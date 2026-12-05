/**
 * VFX Studio Background Baker Web Worker (V9 — Supports Dynamic ESM AI Asset Hot-Loading)
 * Runs deterministic pixel clip rendering + 3-tier DSP audio synthesis off the main thread,
 * keeps a persistent per-layer LRU cache, and transfers RGBA + PCM buffers zero-copy.
 */
import { createRegistry } from "../sdk/assets/registry.js";
import { renderClip } from "../sdk/core/pipeline.js";
import { bakeClipAudio } from "../sdk/audio/clip-audio.js";

const layerCache = new Map();
const loadedModules = new Map(); // url -> asset
let cachedPalKey = "";
let cachedGenKey = "";
let registry = createRegistry([]);

// Latest job per nodeId so queued obsolete jobs are skipped cleanly
const latestJobByNode = new Map();
let jobQueue = Promise.resolve();

// @section sync_generated_modules | 热加载并裁剪已生成的动态 ESM 资产模块
async function syncGeneratedModules(list = []) {
  const activeUrls = new Set();
  const loaded = [];
  for (const item of list) {
    if (!item?.url) continue;
    activeUrls.add(item.url);
    let asset = loadedModules.get(item.url);
    if (!asset) {
      try {
        const mod = await import(item.url);
        if (mod?.default?.id) {
          asset = { ...mod.default, type: item.kind, aiGenerated: true };
          loadedModules.set(item.url, asset);
        }
      } catch (err) {
        console.warn("[bake-worker] Failed to hot-load generated module:", item.url, err);
      }
    }
    if (asset) loaded.push(asset);
  }
  for (const url of loadedModules.keys()) {
    if (!activeUrls.has(url)) loadedModules.delete(url);
  }
  return loaded;
}

// @section collect_transferables | 去重收集非空零拷贝可转移缓冲区
function collectTransferables(render, baked) {
  const seen = new Set();
  const add = typed => {
    const buf = typed?.buffer;
    if (buf && buf.byteLength > 0 && !seen.has(buf)) seen.add(buf);
  };
  for (const fr of render.frames) {
    add(fr?.front);
    add(fr?.back);
  }
  if (baked) {
    add(baked.dryL);
    add(baked.dryR);
    add(baked.wetL);
    add(baked.wetR);
  }
  return [...seen];
}

// @section process_job | 串行同步注册表并执行单次烘焙任务
async function processJob(payload) {
  const { jobId, nodeId, project, renderProject, customPalettes, generatedModules, bakeAudio } = payload || {};
  if (nodeId != null && latestJobByNode.get(nodeId) !== jobId) {
    self.postMessage({ ok: true, skipped: true, jobId, nodeId });
    return;
  }
  try {
    if (!renderProject || typeof renderProject !== "object") {
      throw new Error("Missing renderProject payload");
    }
    const palKey = JSON.stringify(customPalettes || []);
    const genKey = JSON.stringify((generatedModules || []).map(g => g?.url || ""));
    if (palKey !== cachedPalKey || genKey !== cachedGenKey) {
      const extra = await syncGeneratedModules(generatedModules || []);
      registry = createRegistry(customPalettes || [], extra);
      layerCache.clear();
      cachedPalKey = palKey;
      cachedGenKey = genKey;
    }

    // Re-check after async module load in case a newer job arrived
    if (nodeId != null && latestJobByNode.get(nodeId) !== jobId) {
      self.postMessage({ ok: true, skipped: true, jobId, nodeId });
      return;
    }

    const t0 = performance.now();
    const render = renderClip(renderProject, registry, layerCache);
    const renderMs = performance.now() - t0;
    const baked = bakeAudio ? bakeClipAudio(render, project, registry) : null;
    const transfer = collectTransferables(render, baked);

    self.postMessage({ ok: true, jobId, nodeId, render, baked, renderMs }, transfer);
  } catch (err) {
    self.postMessage({ ok: false, jobId, nodeId, error: String(err?.message || err) });
  }
}

self.onmessage = e => {
  const payload = e.data || {};
  if (payload.nodeId != null) {
    latestJobByNode.set(payload.nodeId, payload.jobId);
  }
  jobQueue = jobQueue.then(() => processJob(payload));
};
