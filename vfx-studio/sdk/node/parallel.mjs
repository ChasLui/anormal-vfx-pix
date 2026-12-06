/**
 * Public Node.js multi-core parallel execution APIs for Anormal VFX Pix.
 * - `registerNodeParallelBackend()` enables transparent sync multi-core `renderClip` & `renderClipFrames`
 * - `renderClipsParallel`, `renderPipelineBatchParallel`, `bakeClipsAudioParallel`, `renderPreviewsParallel`
 * - Zero npm dependencies, automatic safe fallback when `VFX_WORKERS=0` or custom plugins are present
 */
import { createRegistry } from "../assets/registry.js";
import {
  renderClip,
  setParallelClipRenderer,
  setParallelFramesRenderer
} from "../core/pipeline.js";
import { bakeClipAudio } from "../audio/clip-audio.js";
import {
  encodePngSheet,
  encodeWav,
  loadVfxInput,
  prepareProject,
  renderPreview
} from "./render.mjs";
import {
  BATCH_KIND,
  dispatchBatchSync,
  extractAllBuiltinPalettes,
  getWorkerPoolInfo,
  renderClipFramesParallel,
  renderClipParallel,
  resolveWorkerCount,
  shutdownWorkerPool,
  warmupWorkerPool
} from "./worker-pool.mjs";
import { ARENA_BYTES } from "./render-worker.mjs";

let _defaultRegistry = null;

// @section get_default_registry | 惰性获取内置资产默认注册表单例
function getDefaultRegistry() {
  if (!_defaultRegistry) _defaultRegistry = createRegistry();
  return _defaultRegistry;
}

// @section wrap_sync_or_async | 按调用方选项返回同步值或异步结果
function wrapResult(value, opts) {
  return opts?.async === true ? Promise.resolve(value) : value;
}

// @section copy_aligned_f32 | 从字节切片安全复制出四字节对齐浮点数组
function copyAlignedF32(bin, byteOff, count) {
  const out = new Float32Array(count);
  if (count > 0) {
    new Uint8Array(out.buffer).set(bin.subarray(byteOff, byteOff + count * 4));
  }
  return out;
}

// @section estimate_project_weight | 估算工程渲染耗时权重用于降序调度
function estimateProjectWeight(project, registry = null) {
  const W = project?.stage?.width || 128;
  const H = project?.stage?.height || 128;
  const N = project?.clip?.frameCount || 1;
  const layers = (project?.layers || []).filter(l => !l.hidden);
  let mult = 0;
  for (let i = 0; i < layers.length; i++) {
    const l = layers[i];
    let w = l.kind === "body" ? 3.0 : 1.2;
    const baseEl = l.elementId
      ? (registry?.get?.("element", l.elementId)?.baseElementId || l.elementId)
      : null;
    if (baseEl === "fire") w *= 1.6;
    if (Array.isArray(l.traits) && l.traits.some(t => {
      const baseTr = registry?.get?.("trait", t.traitId)?.baseTraitId || t.traitId;
      return baseTr === "shock_rings" || baseTr === "fbm_erosion";
    })) {
      w *= 1.5;
    }
    mult += w;
  }
  return W * H * N * Math.max(1, mult);
}

// @section build_descending_order | 按权重降序构建工作窃取调度索引序列
function buildDescendingOrder(weights) {
  const order = new Array(weights.length);
  for (let i = 0; i < weights.length; i++) order[i] = i;
  order.sort((a, b) => weights[b] - weights[a]);
  return order;
}

// @section merge_custom_palettes | 合并全局注册表色板与工程自带自定义色板
function mergeCustomPalettes(basePals, extraPals) {
  const hasBase = Array.isArray(basePals) && basePals.length > 0;
  const hasExtra = Array.isArray(extraPals) && extraPals.length > 0;
  if (!hasBase && !hasExtra) return [];
  if (!hasBase) return extraPals;
  if (!hasExtra) return basePals;
  return [...basePals, ...extraPals];
}

// @section register_node_parallel_backend | 向渲染管线注册节点多线程同步并行后端
export function registerNodeParallelBackend() {
  setParallelClipRenderer(renderClipParallel);
  setParallelFramesRenderer(renderClipFramesParallel);
  return {
    registered: true,
    workerCount: resolveWorkerCount()
  };
}

// @section unregister_node_parallel_backend | 注销渲染管线的节点多线程同步并行后端
export function unregisterNodeParallelBackend() {
  setParallelClipRenderer(null);
  setParallelFramesRenderer(null);
  return { registered: false };
}

// @section render_clips_parallel | 多核并行批量渲染多个已编译工程
export function renderClipsParallel(projects, registry = null, opts = {}) {
  if (!Array.isArray(projects)) {
    throw new TypeError("renderClipsParallel requires an array of compiled projects");
  }
  if (projects.length === 0) return wrapResult([], opts);

  const reg = registry || getDefaultRegistry();
  const layerCache = opts?.layerCache || null;
  const fallback = () => projects.map(p => renderClip(p, reg, layerCache));

  if (layerCache || resolveWorkerCount() <= 0) {
    return wrapResult(fallback(), opts);
  }
  if (projects.length === 1) {
    const p = projects[0];
    const layers = (p?.layers || []).filter(l => !l.hidden);
    const W = p?.stage?.width, H = p?.stage?.height, N = p?.clip?.frameCount;
    const rawFps = p?.clip?.fps;
    const fps = Number.isFinite(rawFps) && rawFps > 0 ? rawFps : 24;
    if (Number.isInteger(W) && Number.isInteger(H) && Number.isInteger(N) && W > 0 && H > 0 && N > 0 && layers.length > 0) {
      const par = renderClipParallel(p, reg, layers, W, H, N, fps);
      if (par) return wrapResult([par], opts);
    }
    return wrapResult(fallback(), opts);
  }

  const basePals = extractAllBuiltinPalettes(reg);
  if (basePals === null) {
    return wrapResult(fallback(), opts);
  }

  // Partition into arena-safe chunks so arbitrary batch sizes never overflow SAB
  const maxChunkBytes = Math.floor(ARENA_BYTES * 0.72);
  const chunks = [];
  let curChunk = [];
  let curBytes = 0;

  for (let i = 0; i < projects.length; i++) {
    const p = projects[i];
    const W = p?.stage?.width, H = p?.stage?.height, N = p?.clip?.frameCount;
    if (!Number.isInteger(W) || !Number.isInteger(H) || !Number.isInteger(N) || W <= 0 || H <= 0 || N <= 0) {
      return wrapResult(fallback(), opts);
    }
    const estBytes = W * H * 4 * 2 * N + 32768;
    if (curChunk.length > 0 && curBytes + estBytes > maxChunkBytes) {
      chunks.push(curChunk);
      curChunk = [];
      curBytes = 0;
    }
    curChunk.push(i);
    curBytes += estBytes;
  }
  if (curChunk.length > 0) chunks.push(curChunk);

  const out = new Array(projects.length);
  for (let c = 0; c < chunks.length; c++) {
    const indices = chunks[c];
    if (indices.length === 1) {
      out[indices[0]] = renderClip(projects[indices[0]], reg, null);
      continue;
    }
    const items = indices.map(idx => ({ project: projects[idx], customPalettes: basePals }));
    const order = buildDescendingOrder(indices.map(idx => estimateProjectWeight(projects[idx])));
    const unpacked = dispatchBatchSync(
      BATCH_KIND.RENDER_CLIP,
      items,
      {},
      order,
      null,
      (meta, _sab, arenaU8, binOff) => {
        const N = meta.frameCount;
        const fb = meta.frameBytes;
        const frames = new Array(N);
        let cur = binOff;
        const af = meta.activeFront;
        const ab = meta.activeBack;
        for (let f = 0; f < N; f++) {
          const front = new Uint8ClampedArray(fb);
          if (af[f]) {
            front.set(arenaU8.subarray(cur, cur + fb));
            cur += fb;
          }
          const back = new Uint8ClampedArray(fb);
          if (ab[f]) {
            back.set(arenaU8.subarray(cur, cur + fb));
            cur += fb;
          }
          frames[f] = { front, back };
        }
        return {
          width: meta.width,
          height: meta.height,
          frameCount: N,
          fps: meta.fps,
          frames,
          telemetry: meta.telemetry
        };
      }
    );
    if (!unpacked) {
      for (let k = 0; k < indices.length; k++) {
        out[indices[k]] = renderClip(projects[indices[k]], reg, null);
      }
      continue;
    }
    for (let k = 0; k < indices.length; k++) {
      out[indices[k]] = unpacked[k];
    }
  }

  return wrapResult(out, opts);
}

// @section run_pipeline_item_seq | 单条目完整端到端渲染编码顺序回退
function runPipelineItemSeq(raw, opts, regOverride = null) {
  const customPalettes = Array.isArray(opts?.customPalettes) ? opts.customPalettes : [];
  const extraAssets = Array.isArray(opts?.extraAssets) ? opts.extraAssets : [];
  const loaded = loadVfxInput(raw);
  const useDefault = !regOverride && customPalettes.length === 0 && extraAssets.length === 0
    && !(Array.isArray(loaded.customPalettes) && loaded.customPalettes.length > 0);
  const { project, registry } = prepareProject(loaded, {
    registry: regOverride || (useDefault ? getDefaultRegistry() : null),
    customPalettes,
    extraAssets
  });
  const res = renderClip(project, registry);
  const audio = bakeClipAudio(res, project, registry);
  const W = res.width, H = res.height, N = res.frameCount;
  const item = {
    name: project.name || "vfx",
    width: W,
    height: H,
    frameCount: N,
    fps: res.fps,
    bakeMs: audio.bakeMs,
    impacts: Array.isArray(audio.impacts) ? audio.impacts : [],
    telemetry: res.telemetry,
    frontPng: encodePngSheet(res.frames.map(f => f.front), W, H, N),
    backPng: encodePngSheet(res.frames.map(f => f.back), W, H, N),
    wav: encodeWav(audio.wetL, audio.wetR)
  };
  if (opts?.includeFrames) item.frames = res.frames;
  if (opts?.includeAudioPcm) {
    item.wetL = audio.wetL;
    item.wetR = audio.wetR;
    item.dryL = audio.dryL;
    item.dryR = audio.dryR;
  }
  return item;
}

// @section render_pipeline_batch_parallel | 跨核端到端并行渲染画帧音效与编码
export function renderPipelineBatchParallel(rawVfxFiles, opts = {}) {
  if (!Array.isArray(rawVfxFiles)) {
    throw new TypeError("renderPipelineBatchParallel requires an array of vfx-file objects or paths");
  }
  if (rawVfxFiles.length === 0) return wrapResult([], opts);

  const customPalettes = Array.isArray(opts?.customPalettes) ? opts.customPalettes : [];
  const extraAssets = Array.isArray(opts?.extraAssets) ? opts.extraAssets : [];
  const regOpt = opts?.registry || null;
  const includeFrames = Boolean(opts?.includeFrames);
  const includeAudioPcm = Boolean(opts?.includeAudioPcm);

  const fallback = () => rawVfxFiles.map(raw => runPipelineItemSeq(raw, opts, regOpt));

  const workerCount = resolveWorkerCount();
  if (workerCount <= 0 || extraAssets.length > 0) {
    return wrapResult(fallback(), opts);
  }
  const basePals = regOpt ? extractAllBuiltinPalettes(regOpt) : [];
  if (basePals === null) {
    return wrapResult(fallback(), opts);
  }
  if (rawVfxFiles.length === 1) {
    return wrapResult(fallback(), opts);
  }

  // Load and validate/prepare inputs once on main thread (fast <1ms for 15 templates)
  const loadedList = new Array(rawVfxFiles.length);
  const preparedList = new Array(rawVfxFiles.length);
  const weights = new Array(rawVfxFiles.length);
  const itemPalettes = new Array(rawVfxFiles.length);
  const defaultReg = regOpt || getDefaultRegistry();

  for (let i = 0; i < rawVfxFiles.length; i++) {
    const loaded = loadVfxInput(rawVfxFiles[i]);
    const extraPals = mergeCustomPalettes(
      customPalettes,
      Array.isArray(loaded.customPalettes) ? loaded.customPalettes : []
    );
    let itemPals;
    let reg;
    if (regOpt) {
      itemPals = mergeCustomPalettes(basePals, extraPals);
      reg = extraPals.length > 0 ? createRegistry(itemPals) : regOpt;
    } else {
      itemPals = extraPals;
      reg = itemPals.length > 0 ? createRegistry(itemPals) : defaultReg;
    }
    const prep = prepareProject(loaded, { registry: reg });
    loadedList[i] = loaded;
    preparedList[i] = { project: prep.project, registry: reg };
    itemPalettes[i] = itemPals;
    weights[i] = estimateProjectWeight(prep.project, reg);
  }

  // Hybrid straggler split: only frame-parallelize giant stateful body clips (e.g. 38-40 frame shock_rings)
  // that would otherwise dominate a small-medium batch's critical path.
  const threads = workerCount + 1;
  const preRendered = new Map();
  if (rawVfxFiles.length <= threads * 3 && threads >= 4) {
    for (let i = 0; i < preparedList.length; i++) {
      const { project, registry } = preparedList[i];
      const W = project.stage.width, H = project.stage.height, N = project.clip.frameCount;
      const layers = (project.layers || []).filter(l => !l.hidden);
      const hasGiantBody = N >= 36 && W * H * N >= 550000
        && layers.some(l => l.kind === "body" && Array.isArray(l.traits) && l.traits.some(t => {
          const baseTr = registry?.get?.("trait", t.traitId)?.baseTraitId || t.traitId;
          return baseTr === "shock_rings";
        }));
      if (!hasGiantBody) continue;
      const rawFps = project.clip.fps;
      const fps = Number.isFinite(rawFps) && rawFps > 0 ? rawFps : 24;
      const parRes = renderClipParallel(project, registry, layers, W, H, N, fps);
      if (parRes) {
        preRendered.set(i, {
          project,
          res: parRes,
          frontPng: null,
          backPng: null
        });
      }
    }
  }

  const batchItems = new Array(rawVfxFiles.length);
  const batchWeights = new Array(rawVfxFiles.length);
  for (let i = 0; i < rawVfxFiles.length; i++) {
    const pre = preRendered.get(i);
    if (pre) {
      batchItems[i] = {
        audioOnly: true,
        project: pre.project,
        customPalettes: itemPalettes[i],
        renderStub: {
          width: pre.res.width,
          frameCount: pre.res.frameCount,
          fps: pre.res.fps,
          telemetry: pre.res.telemetry
        }
      };
      batchWeights[i] = weights[i] * 0.45;
    } else {
      batchItems[i] = {
        audioOnly: false,
        project: preparedList[i].project,
        customPalettes: itemPalettes[i]
      };
      batchWeights[i] = weights[i];
    }
  }

  // While workers chew through audio + remaining clips, main thread encodes straggler PNGs concurrently
  const encodePreRenderedOnMain = preRendered.size > 0
    ? () => {
      for (const entry of preRendered.values()) {
        const { res } = entry;
        entry.frontPng = encodePngSheet(res.frames.map(f => f.front), res.width, res.height, res.frameCount);
        entry.backPng = encodePngSheet(res.frames.map(f => f.back), res.width, res.height, res.frameCount);
      }
    }
    : null;

  const order = buildDescendingOrder(batchWeights);
  const out = dispatchBatchSync(
    BATCH_KIND.PIPELINE_FULL,
    batchItems,
    { includeFrames, includeAudioPcm },
    order,
    encodePreRenderedOnMain,
    (meta, _sab, arenaU8, binOff, _binLen, i) => {
      const pre = preRendered.get(i);
      if (pre && meta.audioOnly) {
        const { res, project } = pre;
        let cur = binOff;
        const wav = Buffer.from(arenaU8.subarray(cur, cur + meta.wavLen));
        cur += meta.wavLen;
        const item = {
          name: project.name || "vfx",
          width: res.width,
          height: res.height,
          frameCount: res.frameCount,
          fps: res.fps,
          bakeMs: meta.bakeMs,
          impacts: Array.isArray(meta.impacts) ? meta.impacts : [],
          telemetry: res.telemetry,
          frontPng: pre.frontPng || encodePngSheet(res.frames.map(f => f.front), res.width, res.height, res.frameCount),
          backPng: pre.backPng || encodePngSheet(res.frames.map(f => f.back), res.width, res.height, res.frameCount),
          wav
        };
        if (includeFrames) item.frames = res.frames;
        if (includeAudioPcm && meta.pcmLen > 0) {
          const n = meta.pcmLen;
          item.wetL = copyAlignedF32(arenaU8, cur, n); cur += n * 4;
          item.wetR = copyAlignedF32(arenaU8, cur, n); cur += n * 4;
          item.dryL = copyAlignedF32(arenaU8, cur, n); cur += n * 4;
          item.dryR = copyAlignedF32(arenaU8, cur, n);
        }
        return item;
      }
      let cur = binOff;
      const frontPng = Buffer.from(arenaU8.subarray(cur, cur + meta.frontPngLen)); cur += meta.frontPngLen;
      const backPng = Buffer.from(arenaU8.subarray(cur, cur + meta.backPngLen)); cur += meta.backPngLen;
      const wav = Buffer.from(arenaU8.subarray(cur, cur + meta.wavLen)); cur += meta.wavLen;
      const item = {
        name: meta.name,
        width: meta.width,
        height: meta.height,
        frameCount: meta.frameCount,
        fps: meta.fps,
        bakeMs: meta.bakeMs,
        impacts: Array.isArray(meta.impacts) ? meta.impacts : [],
        telemetry: meta.telemetry,
        frontPng,
        backPng,
        wav
      };
      if (includeFrames) {
        const fb = meta.width * meta.height * 4;
        const N = meta.frameCount;
        const frames = new Array(N);
        const backOffBase = cur + N * fb;
        for (let f = 0; f < N; f++) {
          const front = new Uint8ClampedArray(fb);
          front.set(arenaU8.subarray(cur + f * fb, cur + (f + 1) * fb));
          const back = new Uint8ClampedArray(fb);
          back.set(arenaU8.subarray(backOffBase + f * fb, backOffBase + (f + 1) * fb));
          frames[f] = { front, back };
        }
        cur = backOffBase + N * fb;
        item.frames = frames;
      }
      if (includeAudioPcm && meta.pcmLen > 0) {
        const n = meta.pcmLen;
        item.wetL = copyAlignedF32(arenaU8, cur, n); cur += n * 4;
        item.wetR = copyAlignedF32(arenaU8, cur, n); cur += n * 4;
        item.dryL = copyAlignedF32(arenaU8, cur, n); cur += n * 4;
        item.dryR = copyAlignedF32(arenaU8, cur, n);
      }
      return item;
    }
  );

  if (!out) {
    return wrapResult(fallback(), opts);
  }

  return wrapResult(out, opts);
}

// @section bake_clips_audio_parallel | 跨核并行烘焙多片段立体声音效轨道
export function bakeClipsAudioParallel(items, registry = null, opts = {}) {
  if (!Array.isArray(items)) {
    throw new TypeError("bakeClipsAudioParallel requires an array of { render, project } items");
  }
  if (items.length === 0) return wrapResult([], opts);

  const reg = registry || getDefaultRegistry();
  const fallback = () => items.map(it => bakeClipAudio(it.render, it.project, it.registry || reg));

  if (items.length < 2 || resolveWorkerCount() <= 0) {
    return wrapResult(fallback(), opts);
  }
  const basePals = extractAllBuiltinPalettes(reg);
  if (basePals === null) {
    return wrapResult(fallback(), opts);
  }

  const batchItems = new Array(items.length);
  const weights = new Array(items.length);
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it?.render || !it?.project) return wrapResult(fallback(), opts);
    const itPals = it.registry ? extractAllBuiltinPalettes(it.registry) : basePals;
    if (itPals === null) return wrapResult(fallback(), opts);
    batchItems[i] = {
      render: {
        width: it.render.width,
        frameCount: it.render.frameCount,
        fps: it.render.fps,
        telemetry: it.render.telemetry
      },
      project: it.project,
      customPalettes: mergeCustomPalettes(itPals, it.customPalettes)
    };
    const dur = (it.render.frameCount || 1) / Math.max(1, it.render.fps || 24);
    const traitCount = (it.project.layers || []).reduce((acc, l) => acc + (l.traits?.length || 0), 0);
    weights[i] = dur * (1 + traitCount * 0.5);
  }

  const order = buildDescendingOrder(weights);
  const out = dispatchBatchSync(
    BATCH_KIND.BAKE_AUDIO,
    batchItems,
    {},
    order,
    null,
    (meta, _sab, arenaU8, binOff) => {
      let cur = binOff;
      const len = meta.len;
      const wetL = copyAlignedF32(arenaU8, cur, len); cur += len * 4;
      const wetR = copyAlignedF32(arenaU8, cur, len); cur += len * 4;
      const dryL = copyAlignedF32(arenaU8, cur, len); cur += len * 4;
      const dryR = copyAlignedF32(arenaU8, cur, len); cur += len * 4;
      const dryPeaks = copyAlignedF32(arenaU8, cur, meta.dryPeaksLen); cur += meta.dryPeaksLen * 4;
      const wetPeaks = copyAlignedF32(arenaU8, cur, meta.wetPeaksLen);
      return {
        durationSec: meta.durationSec,
        impacts: meta.impacts,
        dryL,
        dryR,
        wetL,
        wetR,
        dryPeaks,
        wetPeaks,
        bakeMs: meta.bakeMs
      };
    }
  );
  if (!out) {
    return wrapResult(fallback(), opts);
  }

  return wrapResult(out, opts);
}

// @section render_previews_parallel | 跨核并行生成多个特效工程的抽帧预览联系表
export function renderPreviewsParallel(rawVfxFiles, opts = {}) {
  if (!Array.isArray(rawVfxFiles)) {
    throw new TypeError("renderPreviewsParallel requires an array of vfx-file objects or paths");
  }
  if (rawVfxFiles.length === 0) return wrapResult([], opts);

  const customPalettes = Array.isArray(opts?.customPalettes) ? opts.customPalettes : [];
  const extraAssets = Array.isArray(opts?.extraAssets) ? opts.extraAssets : [];
  const pvOpts = {
    frameLimit: opts?.frameLimit ?? 8,
    scale: opts?.scale ?? 1,
    layer: opts?.layer ?? "front",
    customPalettes,
    extraAssets
  };
  const fallback = () => rawVfxFiles.map(raw => renderPreview(raw, pvOpts));

  if (rawVfxFiles.length < 2 || resolveWorkerCount() <= 0 || extraAssets.length > 0) {
    return wrapResult(fallback(), opts);
  }

  const batchItems = new Array(rawVfxFiles.length);
  const weights = new Array(rawVfxFiles.length);
  for (let i = 0; i < rawVfxFiles.length; i++) {
    const loaded = loadVfxInput(rawVfxFiles[i]);
    batchItems[i] = { raw: loaded, customPalettes };
    const frames = loaded?.playback?.frames || loaded?.clip?.frameCount || 20;
    const nodes = loaded?.graph?.nodes?.length || loaded?.layers?.length || 1;
    weights[i] = frames * (1 + nodes * 0.25);
  }

  const order = buildDescendingOrder(weights);
  const out = dispatchBatchSync(
    BATCH_KIND.RENDER_PREVIEW,
    batchItems,
    { frameLimit: pvOpts.frameLimit, scale: pvOpts.scale, layer: pvOpts.layer },
    order,
    null,
    (meta, sab, _arenaU8, binOff, binLen) => ({
      png: Buffer.from(sab, binOff, binLen).toString("base64"),
      width: meta.width,
      height: meta.height,
      frameWidth: meta.frameWidth,
      frameHeight: meta.frameHeight,
      frameCount: meta.frameCount,
      fps: meta.fps,
      frames: meta.frames,
      scale: meta.scale,
      layer: meta.layer
    })
  );
  if (!out) {
    return wrapResult(fallback(), opts);
  }

  return wrapResult(out, opts);
}

export {
  warmupWorkerPool,
  shutdownWorkerPool,
  getWorkerPoolInfo
};
