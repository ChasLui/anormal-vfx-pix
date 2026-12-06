/**
 * VFX Studio Background Baker Web Worker (V10 — Multi-Core Chunked Frames + Dedicated Audio + Dynamic AI Assets)
 * Supports three job kinds:
 *   - "frames": renders a sparse/contiguous subset `frameIndices` via `renderClipFrames()` (zero-copy RGBA transfer)
 *   - "audio":  lazily loads `clip-audio.js` and synthesizes 3-tier DSP audio off the main thread
 *   - "full":   legacy full-clip render + optional audio (kept for backward compatibility)
 */
import { createRegistry } from "../sdk/assets/registry.js";
import { renderClip, renderClipFrames } from "../sdk/core/pipeline.js";
import { derivePaletteColors } from "../sdk/core/palette-derive.js";

const layerCache = new Map();
const loadedModules = new Map(); // url -> asset
let cachedPalKey = "";
let cachedGenKey = "";
let registry = createRegistry([]);

// Lazily loaded audio module so pixel-only worker shards skip parsing sdk/audio/* (~379 KB)
let clipAudioPromise = null;

// Latest job per `${nodeId}:${kind}` slot so queued obsolete jobs are skipped cleanly
const latestJobBySlot = new Map();
let jobQueue = Promise.resolve();

// @section load_clip_audio_module | 按需惰性加载音频烘焙引擎避免纯像素线程解析音频核
async function loadClipAudioModule() {
  if (!clipAudioPromise) {
    clipAudioPromise = import("../sdk/audio/clip-audio.js").catch(err => {
      clipAudioPromise = null;
      throw err;
    });
  }
  return clipAudioPromise;
}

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

// @section normalize_worker_palettes | 归一化自定义与派生色板为标准七阶色表
function normalizeWorkerPalettes(customPalettes) {
  return (Array.isArray(customPalettes) ? customPalettes : []).map(cp => {
    if (!cp || typeof cp !== "object" || typeof cp.id !== "string") return null;
    if (Array.isArray(cp.colors) && cp.colors.length === 7) return cp;
    if (cp.derive && typeof cp.derive === "object") {
      const refId = cp.basePaletteId || cp.baseId || "mono";
      const basePal = registry.get("palette", refId) || registry.get("palette", "mono");
      const baseColors = basePal?.colors || basePal?.palette || ["#0d0f14", "#2a2f3a", "#4a5262", "#737d90", "#a3acbd", "#d4d9e3", "#ffffff"];
      const { derive: _bakedDerive, ...rest } = cp;
      return { ...rest, colors: derivePaletteColors(baseColors, cp.derive) };
    }
    return cp;
  }).filter(Boolean);
}

// @section ensure_worker_registry | 同步自定义色板与动态生成资产并按需重建注册表
async function ensureWorkerRegistry(customPalettes, generatedModules) {
  const normalizedPalettes = normalizeWorkerPalettes(customPalettes);
  const palKey = JSON.stringify(normalizedPalettes);
  const genKey = JSON.stringify((generatedModules || []).map(g => g?.url || ""));
  if (palKey !== cachedPalKey || genKey !== cachedGenKey) {
    const extra = await syncGeneratedModules(generatedModules || []);
    registry = createRegistry(normalizedPalettes, extra);
    layerCache.clear();
    cachedPalKey = palKey;
    cachedGenKey = genKey;
  }
  return registry;
}

// @section collect_transferables | 去重收集非空零拷贝可转移缓冲区
function collectTransferables(render, baked) {
  const seen = new Set();
  const add = typed => {
    const buf = typed?.buffer;
    if (buf && buf.byteLength > 0 && !seen.has(buf)) seen.add(buf);
  };
  if (render?.frames) {
    for (let i = 0; i < render.frames.length; i++) {
      const fr = render.frames[i];
      add(fr?.front);
      add(fr?.back);
    }
  }
  if (baked) {
    add(baked.dryL);
    add(baked.dryR);
    add(baked.wetL);
    add(baked.wetR);
  }
  return [...seen];
}

// @section resolve_slot_key | 生成按节点与任务类型隔离的最新任务防过时槽位键
function resolveSlotKey(payload) {
  if (payload?.slotKey != null) return String(payload.slotKey);
  if (payload?.nodeId == null) return null;
  const kind = payload.kind === "frames" || payload.kind === "audio" ? payload.kind : "full";
  return `${payload.nodeId}:${kind}`;
}

// @section process_job | 串行同步注册表并分发帧分片音频或全片烘焙任务
async function processJob(payload) {
  const kind = payload?.kind === "frames" || payload?.kind === "audio" ? payload.kind : "full";
  const { jobId, nodeId, project, renderProject, renderMeta, frameIndices, chunkIndex, customPalettes, generatedModules, bakeAudio } = payload || {};
  const slotKey = resolveSlotKey(payload);
  if (slotKey !== null && latestJobBySlot.get(slotKey) !== jobId) {
    self.postMessage({ ok: true, skipped: true, kind, jobId, nodeId, chunkIndex });
    return;
  }
  try {
    await ensureWorkerRegistry(customPalettes, generatedModules);

    // Re-check after async module load in case a newer job arrived
    if (slotKey !== null && latestJobBySlot.get(slotKey) !== jobId) {
      self.postMessage({ ok: true, skipped: true, kind, jobId, nodeId, chunkIndex });
      return;
    }

    if (kind === "frames") {
      if (!renderProject || typeof renderProject !== "object") {
        throw new Error("Missing renderProject payload");
      }
      if (!Array.isArray(frameIndices) || !frameIndices.length) {
        throw new Error("Missing frameIndices payload");
      }
      const t0 = performance.now();
      const subRender = renderClipFrames(renderProject, registry, frameIndices);
      const renderMs = performance.now() - t0;
      const transfer = collectTransferables(subRender, null);
      self.postMessage({ ok: true, kind: "frames", jobId, nodeId, chunkIndex: chunkIndex ?? 0, render: subRender, renderMs }, transfer);
      return;
    }

    if (kind === "audio") {
      const targetRender = renderMeta || payload?.render;
      if (!targetRender || typeof targetRender !== "object") {
        throw new Error("Missing renderMeta payload for audio bake");
      }
      if (!project || typeof project !== "object") {
        throw new Error("Missing project payload for audio bake");
      }
      const t0 = performance.now();
      const { bakeClipAudio } = await loadClipAudioModule();
      if (slotKey !== null && latestJobBySlot.get(slotKey) !== jobId) {
        self.postMessage({ ok: true, skipped: true, kind: "audio", jobId, nodeId });
        return;
      }
      const baked = bakeClipAudio(targetRender, project, registry);
      const audioMs = performance.now() - t0;
      const transfer = collectTransferables(null, baked);
      self.postMessage({ ok: true, kind: "audio", jobId, nodeId, baked, audioMs }, transfer);
      return;
    }

    // Legacy "full" clip bake path
    if (!renderProject || typeof renderProject !== "object") {
      throw new Error("Missing renderProject payload");
    }
    const t0 = performance.now();
    const render = renderClip(renderProject, registry, layerCache);
    const renderMs = performance.now() - t0;
    let baked = null;
    if (bakeAudio) {
      const { bakeClipAudio } = await loadClipAudioModule();
      if (slotKey !== null && latestJobBySlot.get(slotKey) !== jobId) {
        self.postMessage({ ok: true, skipped: true, kind: "full", jobId, nodeId });
        return;
      }
      baked = bakeClipAudio(render, project || renderProject, registry);
    }
    const transfer = collectTransferables(render, baked);
    self.postMessage({ ok: true, kind: "full", jobId, nodeId, render, baked, renderMs }, transfer);
  } catch (err) {
    self.postMessage({ ok: false, kind, jobId, nodeId, chunkIndex, error: String(err?.message || err) });
  }
}

// @section worker_onmessage | 校验消息来源与载荷结构并入队执行烘焙任务
self.onmessage = event => {
  if (event.origin && self.location?.origin && event.origin !== self.location.origin) return;
  if (!event.data || typeof event.data !== "object" || Array.isArray(event.data)) return;
  const payload = event.data;
  const slotKey = resolveSlotKey(payload);
  if (slotKey !== null) {
    latestJobBySlot.set(slotKey, payload.jobId);
  }
  jobQueue = jobQueue.then(() => processJob(payload));
};
