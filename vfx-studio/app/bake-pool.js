/**
 * VFX Studio Multi-Core Browser Bake Pool + Progressive Preview + Content-Addressed LRU Cache.
 * - Content-addressed LRU cache (maxEntries=16, maxBytes=32MB) returns cache hits in <0.5ms without touching workers.
 * - Never transfers or detaches cached ArrayBuffers.
 * - On cache miss, emits an instant single-frame progressive preview via `renderClipFrame` (<5ms),
 *   then fans out contiguous frame chunks across lazily-spawned Web Workers + off-thread audio synthesis.
 * - Supersedes obsolete jobs per `nodeId` cleanly and falls back to main-thread baking if Workers fail.
 * Strictly browser-safe: zero node:*, zero unguarded Buffer, zero Math.random().
 */
import { renderClip, renderClipFrame } from "../sdk/core/pipeline.js";
import { clamp } from "../sdk/core/math.js";

const DEFAULT_MAX_CACHE_ENTRIES = 16;
const DEFAULT_MAX_CACHE_BYTES = 32 * 1024 * 1024;

// @section default_worker_count | 根据硬件并发核心数计算默认并行烘焙线程上限
export function resolveDefaultWorkerCount(hardwareConcurrency = globalThis.navigator?.hardwareConcurrency) {
  const hc = Number.isFinite(Number(hardwareConcurrency)) && Number(hardwareConcurrency) > 0
    ? Math.floor(Number(hardwareConcurrency))
    : 4;
  return Math.min(Math.max(2, hc - 1), 4);
}

// @section hash_fnv1a_pair | 计算双种子 FNV-1a 64 位确定性内容摘要
function hashFnv1aPair(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i) & 0xffff;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}

// @section normalize_cache_palettes | 提炼色板列表为稳定可序列化的缓存键结构
export function normalizePalettesForKey(customPalettes = []) {
  if (!Array.isArray(customPalettes) || !customPalettes.length) return [];
  const out = [];
  for (let i = 0; i < customPalettes.length; i++) {
    const p = customPalettes[i];
    if (!p || typeof p !== "object" || typeof p.id !== "string") continue;
    if (Array.isArray(p.colors) && p.colors.length === 7) {
      out.push({ id: p.id, colors: p.colors });
    } else if (p.derive && typeof p.derive === "object") {
      out.push({ id: p.id, basePaletteId: p.basePaletteId || p.baseId || "mono", derive: p.derive });
    }
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

// @section compute_bake_cache_key | 生成含渲染工程色板动态资产与音频开关的内容寻址缓存键
export function computeBakeCacheKey({
  renderProject,
  project = null,
  normalizedPalettes = [],
  genKey = "",
  bakeAudio = false
}) {
  const needsAudioProject = Boolean(bakeAudio && project && project !== renderProject);
  const sig = JSON.stringify({
    r: renderProject,
    a: needsAudioProject ? project : null,
    p: normalizedPalettes,
    g: String(genKey || ""),
    au: Boolean(bakeAudio)
  });
  return {
    key: `${hashFnv1aPair(sig)}:${sig.length}`,
    sig
  };
}

// @section estimate_bake_bytes | 估算渲染帧像素缓冲与立体声采样缓冲占用的总字节数
export function estimateBakeBytes(render, baked) {
  let bytes = 0;
  const frames = render?.frames;
  if (Array.isArray(frames)) {
    for (let i = 0; i < frames.length; i++) {
      const fr = frames[i];
      if (!fr) continue;
      if (fr.front?.byteLength) bytes += fr.front.byteLength;
      if (fr.back?.byteLength) bytes += fr.back.byteLength;
    }
  }
  if (baked) {
    if (baked.dryL?.byteLength) bytes += baked.dryL.byteLength;
    if (baked.dryR?.byteLength) bytes += baked.dryR.byteLength;
    if (baked.wetL?.byteLength) bytes += baked.wetL.byteLength;
    if (baked.wetR?.byteLength) bytes += baked.wetR.byteLength;
  }
  return bytes;
}

// @section split_frame_chunks | 将总帧序列切分为连续且负载均衡的分片以复用有状态热身
export function splitFrameChunks(frameCount, workerCount) {
  const total = Math.max(1, Math.floor(Number(frameCount) || 1));
  const shards = Math.max(1, Math.min(total, Math.floor(Number(workerCount) || 1)));
  const chunks = [];
  const base = Math.floor(total / shards);
  const rem = total % shards;
  let cursor = 0;
  for (let i = 0; i < shards; i++) {
    const len = base + (i < rem ? 1 : 0);
    const indices = new Array(len);
    for (let j = 0; j < len; j++) indices[j] = cursor + j;
    chunks.push(indices);
    cursor += len;
  }
  return chunks;
}

// @section merge_chunk_renders | 按原始帧序与图层顺序无损合并多核分片像素与遥测数据
export function mergeChunkRenders(chunks, renderProject) {
  const first = chunks.find(Boolean);
  const width = first?.width || renderProject?.stage?.width || 128;
  const height = first?.height || renderProject?.stage?.height || 128;
  const frameCount = first?.frameCount || renderProject?.clip?.frameCount || 1;
  const fps = first?.fps || renderProject?.clip?.fps || 24;
  const frames = new Array(frameCount);

  const layerOrder = [];
  const teleByLayer = new Map();
  for (const layer of renderProject?.layers || []) {
    if (layer && !layer.hidden && layer.id != null && !teleByLayer.has(layer.id)) {
      layerOrder.push(layer.id);
      teleByLayer.set(layer.id, []);
    }
  }

  for (let ci = 0; ci < chunks.length; ci++) {
    const sub = chunks[ci];
    if (!sub) continue;
    const idxs = Array.isArray(sub.frameIndices) ? sub.frameIndices : [];
    const subFrames = Array.isArray(sub.frames) ? sub.frames : [];
    for (let i = 0; i < idxs.length; i++) {
      const f = idxs[i];
      if (f >= 0 && f < frameCount) frames[f] = subFrames[i];
    }
    const subTele = Array.isArray(sub.telemetry) ? sub.telemetry : [];
    for (let i = 0; i < subTele.length; i++) {
      const t = subTele[i];
      if (!t) continue;
      let arr = teleByLayer.get(t.layerId);
      if (!arr) {
        arr = [];
        teleByLayer.set(t.layerId, arr);
        layerOrder.push(t.layerId);
      }
      arr.push(t);
    }
  }

  const telemetry = [];
  for (let li = 0; li < layerOrder.length; li++) {
    const arr = teleByLayer.get(layerOrder[li]);
    if (!arr || !arr.length) continue;
    arr.sort((a, b) => (a.frame ?? 0) - (b.frame ?? 0));
    for (let i = 0; i < arr.length; i++) telemetry.push(arr[i]);
  }

  return { width, height, frameCount, fps, frames, telemetry };
}

// @section bake_pool_class | 管理浏览器多核并行烘焙线程池渐进首帧与 LRU 缓存
export class BakePool {
  constructor({
    workerUrl = null,
    workerFactory = null,
    maxWorkers = null,
    maxCacheEntries = DEFAULT_MAX_CACHE_ENTRIES,
    maxCacheBytes = DEFAULT_MAX_CACHE_BYTES,
    loadClipAudio = null,
    renderClipFn = renderClip,
    renderClipFrameFn = renderClipFrame,
    persistentCache = null
  } = {}) {
    this._workerUrl = workerUrl;
    this._workerFactory = typeof workerFactory === "function" ? workerFactory : null;
    this._maxWorkers = Number.isInteger(maxWorkers) && maxWorkers >= 0
      ? maxWorkers
      : resolveDefaultWorkerCount();
    this._maxCacheEntries = Math.max(1, Math.floor(Number(maxCacheEntries) || DEFAULT_MAX_CACHE_ENTRIES));
    this._maxCacheBytes = Math.max(1024 * 1024, Math.floor(Number(maxCacheBytes) || DEFAULT_MAX_CACHE_BYTES));
    this._loadClipAudio = typeof loadClipAudio === "function" ? loadClipAudio : null;
    this._renderClipFn = typeof renderClipFn === "function" ? renderClipFn : renderClip;
    this._renderClipFrameFn = typeof renderClipFrameFn === "function" ? renderClipFrameFn : renderClipFrame;
    this._persistentCache = persistentCache || null;

    this._workers = [];
    this._workersDisabled = this._maxWorkers === 0;
    this._destroyed = false;

    this._jobSeq = 1;
    this._latestJobByNode = new Map();
    this._activeJobs = new Map();

    // LRU cache: key -> { sig, render, baked, bytes }
    this._cache = new Map();
    this._cacheBytes = 0;
    this._cacheHits = 0;
    this._cacheMisses = 0;
    this._persistentHits = 0;
  }

  // @section bake_pool_set_persistent_cache | 动态挂载或卸载 OPFS 二进制 L2 持久化烘焙缓存
  setPersistentCache(cache) {
    this._persistentCache = cache || null;
  }

  // @section bake_pool_cache_get | 按确定性内容哈希与精确签名查询 LRU 缓存并刷新热度
  _getCached(cacheKey, sig) {
    const entry = this._cache.get(cacheKey);
    if (!entry || entry.sig !== sig) return null;
    // Touch LRU order
    this._cache.delete(cacheKey);
    this._cache.set(cacheKey, entry);
    this._cacheHits++;
    return entry;
  }

  // @section bake_pool_cache_put | 写入全片烘焙结果至 LRU 缓存并按条目数与内存上限淘汰旧项
  _putCached(cacheKey, sig, render, baked) {
    if (!render || render.isPartial) return;
    const bytes = estimateBakeBytes(render, baked);
    const prev = this._cache.get(cacheKey);
    if (prev) {
      this._cacheBytes = Math.max(0, this._cacheBytes - prev.bytes);
      this._cache.delete(cacheKey);
    }
    this._cache.set(cacheKey, { sig, render, baked, bytes });
    this._cacheBytes += bytes;

    while (
      this._cache.size > this._maxCacheEntries
      || (this._cache.size > 1 && this._cacheBytes > this._maxCacheBytes)
    ) {
      const oldestKey = this._cache.keys().next().value;
      const oldest = this._cache.get(oldestKey);
      this._cache.delete(oldestKey);
      if (oldest) this._cacheBytes = Math.max(0, this._cacheBytes - oldest.bytes);
    }
  }

  // @section bake_pool_cache_stats | 返回当前缓存条目数字节占用与 L1/L2 命中统计信息
  getCacheStats() {
    return {
      entries: this._cache.size,
      bytes: this._cacheBytes,
      maxEntries: this._maxCacheEntries,
      maxBytes: this._maxCacheBytes,
      hits: this._cacheHits,
      persistentHits: this._persistentHits,
      misses: this._cacheMisses,
      workerCount: this._workers.length,
      persistentCache: typeof this._persistentCache?.getStats === "function"
        ? this._persistentCache.getStats()
        : null
    };
  }

  // @section bake_pool_clear_cache | 清空内容寻址内存与持久化烘焙缓存释放像素与音频引用
  clearCache() {
    this._cache.clear();
    this._cacheBytes = 0;
    if (typeof this._persistentCache?.clear === "function") {
      try { void this._persistentCache.clear(); } catch {}
    }
  }

  // @section bake_pool_cancel | 取消指定节点或全部节点的在途烘焙任务
  cancel(nodeId) {
    const activeId = this._latestJobByNode.get(nodeId);
    if (activeId !== undefined) {
      this._activeJobs.delete(activeId);
      this._latestJobByNode.delete(nodeId);
    }
  }

  cancelAll() {
    this._activeJobs.clear();
    this._latestJobByNode.clear();
  }

  // @section bake_pool_spawn_workers | 按需惰性扩充 Web Worker 池并绑定消息与故障回退监听
  _ensureWorkers(desiredCount) {
    if (this._destroyed || this._workersDisabled) return [];
    const target = Math.min(this._maxWorkers, Math.max(1, desiredCount));
    if (this._workers.length >= target) return this._workers;

    const canNativeWorker = typeof globalThis.Worker === "function";
    if (!this._workerFactory && !canNativeWorker) {
      this._workersDisabled = true;
      return [];
    }

    while (this._workers.length < target) {
      const idx = this._workers.length;
      try {
        const w = this._workerFactory
          ? this._workerFactory(idx)
          : new globalThis.Worker(this._workerUrl || new URL("./bake-worker.js", import.meta.url), { type: "module" });
        if (!w || typeof w.postMessage !== "function") {
          throw new Error("Invalid worker instance");
        }
        w.onmessage = ev => this._handleWorkerMessage(ev);
        w.onerror = err => this._handleWorkerFailure(w, err?.message || err);
        w.onmessageerror = err => this._handleWorkerFailure(w, err?.message || "onmessageerror");
        this._workers.push(w);
      } catch (err) {
        if (this._workers.length === 0) {
          this._workersDisabled = true;
        }
        break;
      }
    }
    return this._workers;
  }

  // @section bake_pool_handle_failure | 销毁异常 Worker 并将所有最新在途任务无缝回退至主线程
  _handleWorkerFailure(failedWorker, reason) {
    const idx = this._workers.indexOf(failedWorker);
    if (idx >= 0) this._workers.splice(idx, 1);
    if (failedWorker) {
      try { failedWorker.terminate?.(); } catch {}
    }
    if (this._workers.length === 0) {
      this._workersDisabled = true;
    }
    console.warn("[bake-pool] Worker failed, falling back to main-thread baking:", reason);
    const pending = [...this._activeJobs.values()];
    for (const job of pending) {
      if (this._latestJobByNode.get(job.nodeId) !== job.jobId) {
        this._activeJobs.delete(job.jobId);
        continue;
      }
      if (!job.fallbackStarted) {
        this._runMainThreadFallback(job);
      }
    }
  }

  // @section bake_pool_handle_message | 汇总并行帧分片并在全帧齐备后异步触发音频烘焙
  _handleWorkerMessage(event) {
    if (this._destroyed) return;
    const data = event?.data;
    if (!data || typeof data !== "object") return;
    const { jobId, ok, skipped, kind, chunkIndex, render, baked } = data;
    const job = this._activeJobs.get(jobId);
    if (!job || job.fallbackStarted) return;
    if (this._latestJobByNode.get(job.nodeId) !== jobId) {
      this._activeJobs.delete(jobId);
      return;
    }
    if (skipped) return;
    if (!ok) {
      this._runMainThreadFallback(job);
      return;
    }

    if (kind === "frames") {
      const cIdx = Number.isInteger(chunkIndex) ? chunkIndex : 0;
      if (job.chunkResults[cIdx] !== null) return;
      job.chunkResults[cIdx] = render;
      job.completedChunks++;
      if (job.completedChunks < job.totalChunks) return;

      const fullRender = mergeChunkRenders(job.chunkResults, job.renderProject);
      job.fullRender = fullRender;

      if (!job.bakeAudio) {
        this._finishJob(job, fullRender, null);
        return;
      }

      // Emit full animation frames immediately while audio synthesizes on worker[0]
      if (job.onPreview) {
        try { job.onPreview(fullRender); } catch {}
      }

      const audioWorker = this._workers[0];
      if (!audioWorker) {
        this._runMainThreadAudioFallback(job, fullRender);
        return;
      }
      try {
        audioWorker.postMessage({
          kind: "audio",
          jobId: job.jobId,
          nodeId: job.nodeId,
          project: job.project,
          renderMeta: {
            width: fullRender.width,
            height: fullRender.height,
            frameCount: fullRender.frameCount,
            fps: fullRender.fps,
            telemetry: fullRender.telemetry
          },
          customPalettes: job.customPalettes,
          generatedModules: job.generatedModules
        });
      } catch {
        this._runMainThreadAudioFallback(job, fullRender);
      }
      return;
    }

    if (kind === "audio") {
      if (!job.fullRender) return;
      this._finishJob(job, job.fullRender, baked || null);
      return;
    }

    // Legacy "full" response compatibility
    this._finishJob(job, render, job.bakeAudio ? (baked || null) : null);
  }

  // @section bake_pool_finish_job | 写入 L1/L2 缓存并向调用方提交最终全片像素与音效结果
  _finishJob(job, render, baked) {
    if (this._destroyed || this._latestJobByNode.get(job.nodeId) !== job.jobId) {
      this._activeJobs.delete(job.jobId);
      return;
    }
    this._activeJobs.delete(job.jobId);
    this._putCached(job.cacheKey, job.cacheSig, render, baked);
    if (this._persistentCache && typeof this._persistentCache.put === "function") {
      try {
        void this._persistentCache.put(job.cacheKey, job.cacheSig, render, baked);
      } catch {}
    }
    if (job.onComplete) {
      job.onComplete({ render, baked, fromCache: false });
    }
  }

  // @section bake_pool_audio_fallback | 当音频线程不可用时按需加载主线程音频模块完成回退
  async _runMainThreadAudioFallback(job, fullRender) {
    if (job.audioFallbackStarted) return;
    job.audioFallbackStarted = true;
    try {
      let baked = null;
      if (job.bakeAudio && this._loadClipAudio && job.registry) {
        const mod = await this._loadClipAudio();
        if (this._destroyed || this._latestJobByNode.get(job.nodeId) !== job.jobId) {
          this._activeJobs.delete(job.jobId);
          return;
        }
        if (typeof mod?.bakeClipAudio === "function") {
          baked = mod.bakeClipAudio(fullRender, job.project || job.renderProject, job.registry);
        }
      }
      this._finishJob(job, fullRender, baked);
    } catch {
      this._finishJob(job, fullRender, null);
    }
  }

  // @section bake_pool_main_fallback | 在 Worker 不可用或出错时无缝回退至主线程渲染烘焙
  async _runMainThreadFallback(job) {
    if (job.fallbackStarted) return;
    job.fallbackStarted = true;
    if (this._destroyed || this._latestJobByNode.get(job.nodeId) !== job.jobId) {
      this._activeJobs.delete(job.jobId);
      return;
    }
    try {
      const fullRender = job.fullRender || this._renderClipFn(job.renderProject, job.registry);
      if (this._destroyed || this._latestJobByNode.get(job.nodeId) !== job.jobId) {
        this._activeJobs.delete(job.jobId);
        return;
      }
      job.fullRender = fullRender;
      if (!job.bakeAudio) {
        this._finishJob(job, fullRender, null);
        return;
      }
      if (job.onPreview) {
        try { job.onPreview(fullRender); } catch {}
      }
      await this._runMainThreadAudioFallback(job, fullRender);
    } catch (err) {
      this._activeJobs.delete(job.jobId);
      if (job.onError) job.onError(err);
    }
  }

  // @section bake_pool_emit_preview | 在缓存未命中时即时渲染单帧渐进预览确保五毫秒内反馈
  _emitProgressivePreview(job) {
    if (!job.onPreview || !job.registry || !job.progressive) return;
    const W = job.renderProject?.stage?.width;
    const H = job.renderProject?.stage?.height;
    const N = job.renderProject?.clip?.frameCount;
    const rawFps = job.renderProject?.clip?.fps;
    const fps = Number.isFinite(rawFps) && rawFps > 0 ? rawFps : 24;
    if (!Number.isInteger(W) || !Number.isInteger(H) || !Number.isInteger(N) || W <= 0 || H <= 0 || N <= 0) {
      return;
    }
    const targetF = clamp(Math.floor(Number.isFinite(job.previewFrame) ? job.previewFrame : 0), 0, N - 1);
    try {
      const single = this._renderClipFrameFn(job.renderProject, job.registry, targetF);
      const frames = new Array(N).fill(null);
      frames[targetF] = single;
      job.onPreview({
        width: W,
        height: H,
        frameCount: N,
        fps,
        frames,
        telemetry: [],
        isPartial: true,
        previewFrame: targetF
      });
    } catch {}
  }

  // @section bake_pool_bake | 统一入口执行缓存直出渐进首帧与多核并行烘焙调度
  bake({
    nodeId,
    project,
    renderProject,
    registry = null,
    customPalettes = [],
    generatedModules = [],
    bakeAudio = false,
    previewFrame = 0,
    progressive = true,
    sync = false,
    maxShards = null,
    onPreview = null,
    onComplete = null,
    onError = null
  }) {
    if (this._destroyed) return null;
    const jobId = this._jobSeq++;
    this._latestJobByNode.set(nodeId, jobId);

    const normalizedPalettes = normalizePalettesForKey(customPalettes);
    const genList = Array.isArray(generatedModules) ? generatedModules : [];
    const genKey = JSON.stringify(genList.map(g => g?.url || ""));
    const { key: cacheKey, sig: cacheSig } = computeBakeCacheKey({
      renderProject,
      project: project || renderProject,
      normalizedPalettes,
      genKey,
      bakeAudio: Boolean(bakeAudio)
    });

    // Fast path: <0.5ms L1 memory LRU cache hit (never transfers/detaches cached buffers)
    const cached = this._getCached(cacheKey, cacheSig);
    if (cached) {
      if (onComplete) {
        onComplete({ render: cached.render, baked: cached.baked, fromCache: true, cacheTier: "memory" });
      }
      return { jobId, fromCache: true, cacheTier: "memory" };
    }
    this._cacheMisses++;

    const job = {
      jobId,
      nodeId,
      project: project || renderProject,
      renderProject,
      registry,
      customPalettes,
      generatedModules: genList,
      bakeAudio: Boolean(bakeAudio),
      previewFrame,
      progressive: Boolean(progressive),
      maxShards,
      cacheKey,
      cacheSig,
      onPreview,
      onComplete,
      onError,
      chunkResults: [],
      totalChunks: 0,
      completedChunks: 0,
      fullRender: null,
      fallbackStarted: false,
      audioFallbackStarted: false
    };

    if (sync) {
      this._activeJobs.set(jobId, job);
      void this._runMainThreadFallback(job);
      return { jobId, fromCache: false };
    }

    // L2 OPFS binary persistent cache lookup before spinning up CPU/WASM rendering
    if (this._persistentCache && typeof this._persistentCache.get === "function") {
      this._activeJobs.set(jobId, job);
      Promise.resolve()
        .then(() => this._persistentCache.get(cacheKey, cacheSig))
        .then(l2 => {
          if (this._destroyed || this._latestJobByNode.get(nodeId) !== jobId) {
            this._activeJobs.delete(jobId);
            return;
          }
          if (l2 && l2.render) {
            this._activeJobs.delete(jobId);
            this._persistentHits++;
            this._putCached(cacheKey, cacheSig, l2.render, l2.baked || null);
            if (onComplete) {
              onComplete({ render: l2.render, baked: l2.baked || null, fromCache: true, cacheTier: "opfs" });
            }
            return;
          }
          this._dispatchComputeJob(job);
        })
        .catch(() => {
          if (this._destroyed || this._latestJobByNode.get(nodeId) !== jobId) {
            this._activeJobs.delete(jobId);
            return;
          }
          this._dispatchComputeJob(job);
        });
      return { jobId, fromCache: false };
    }

    this._dispatchComputeJob(job);
    return { jobId, fromCache: false };
  }

  // @section bake_pool_dispatch_compute | 触发渐进首帧预览并将全片分片派发至多核烘焙线程池
  _dispatchComputeJob(job) {
    if (this._destroyed || this._latestJobByNode.get(job.nodeId) !== job.jobId) {
      this._activeJobs.delete(job.jobId);
      return;
    }

    // Immediate <5ms progressive single-frame preview on cache miss
    this._emitProgressivePreview(job);

    const { renderProject, customPalettes, generatedModules, maxShards, jobId, nodeId } = job;
    const N = Number.isInteger(renderProject?.clip?.frameCount) && renderProject.clip.frameCount > 0
      ? renderProject.clip.frameCount
      : 1;
    const shardCap = Number.isInteger(maxShards) && maxShards > 0
      ? Math.min(this._maxWorkers, maxShards)
      : this._maxWorkers;
    const layerCount = Math.max(1, Array.isArray(renderProject?.layers) ? renderProject.layers.length : 1);
    const workUnits = N * layerCount;
    // Real browser module workers pay ESM+WASM init cost per worker; scale pool smoothly by workload
    const desiredWorkers = this._workerFactory
      ? (N >= 4 ? shardCap : Math.min(shardCap, N))
      : (workUnits <= 28 ? 1 : (workUnits <= 64 ? Math.min(2, shardCap) : shardCap));
    const workers = this._ensureWorkers(desiredWorkers);

    this._activeJobs.set(jobId, job);

    if (!workers.length) {
      void this._runMainThreadFallback(job);
      return;
    }

    const effectiveShards = Math.min(workers.length, shardCap);
    const chunks = splitFrameChunks(N, effectiveShards);
    job.totalChunks = chunks.length;
    job.chunkResults = new Array(chunks.length).fill(null);

    let startWorkerIdx = 0;
    if (chunks.length === 1 && workers.length > 1 && typeof nodeId === "string") {
      let h = 0;
      for (let i = 0; i < nodeId.length; i++) h = (h * 31 + nodeId.charCodeAt(i)) >>> 0;
      startWorkerIdx = h % workers.length;
    }

    try {
      for (let ci = 0; ci < chunks.length; ci++) {
        const w = workers[(startWorkerIdx + ci) % workers.length];
        w.postMessage({
          kind: "frames",
          jobId,
          nodeId,
          chunkIndex: ci,
          frameIndices: chunks[ci],
          renderProject,
          customPalettes,
          generatedModules
        });
      }
    } catch {
      void this._runMainThreadFallback(job);
    }
  }

  // @section bake_pool_destroy | 终止所有后台烘焙线程并清空待处理任务与缓存
  destroy() {
    this._destroyed = true;
    this.cancelAll();
    for (let i = 0; i < this._workers.length; i++) {
      try { this._workers[i].terminate?.(); } catch {}
    }
    this._workers = [];
    this._cache.clear();
    this._cacheBytes = 0;
    this._persistentCache = null;
  }
}
