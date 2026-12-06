/**
 * Shared SAB + Atomics worker thread & shard executor for Anormal VFX Pix.
 * - Imports pure ESM SDK modules directly (zero npm dependencies)
 * - Runs as a persistent worker when launched via worker_threads (`!isMainThread`)
 * - Exports protocol constants & shard runners so main thread participates as shard 0
 */
import { isMainThread, workerData } from "node:worker_threads";
import { performance } from "node:perf_hooks";
import { createRegistry } from "../assets/registry.js";
import { IndexSurface } from "../core/index-surface.js";
import { compileVfxFile } from "../core/vfx-file.js";
import {
  advanceShockRingsState,
  computeWarmupStart,
  prepareLayer,
  renderBaseShape,
  renderClip,
  renderPreparedLayerFrame,
  renderPreparedLayerPrefix,
  renderPreparedLayerSuffix,
  warmupLayerFrame
} from "../core/pipeline.js";
import { bakeClipAudio } from "../audio/clip-audio.js";
import { bakeSeamlessNoiseRgba, bakeSeamlessCurlFlowmapRgba } from "../core/noise-baker.js";
import { encodePngSheet, encodeWav, prepareProject, renderPreview } from "./render.mjs";
import { encodePngRgba, encodePngRgbaCompositeSheet, encodeWavPcm16 } from "./media-encode.mjs";
import { compileMc3dScene } from "../mc3d/compiler.js";
import { serializeBedrockPolyMeshGeo } from "../mc3d/mesh-builder.js";
import {
  generateEntityVertex,
  generateEntityFragment,
  generatePostProcessShaders
} from "../mc3d/glsl-templates.js";

export const CTRL_BYTES = 16384;
export const PAYLOAD_BYTES = 8 * 1024 * 1024;
export const ARENA_BYTES = 96 * 1024 * 1024;
export const MAX_SHARDS = 32;
export const MAX_BARRIERS = 32;
export const MAX_TARGET_FRAMES = 768;
export const MAX_SURF_BANK = 16;
export const WORKER_GEN_STRIDE = 32;

// Cache-line padded (128-byte / 32-int32 stride on Apple Silicon) to avoid false sharing
export const CTRL = {
  CMD: 0,
  ACTIVE_WORKERS: 1,
  PROJECT_ID: 2,
  PAYLOAD_LEN: 3,
  WIDTH: 4,
  HEIGHT: 5,
  FRAME_COUNT: 6,
  NUM_SHARDS: 7,
  NUM_LAYERS: 8,
  TARGET_COUNT: 9,
  BATCH_COUNT: 10,
  BATCH_KIND: 11,
  OUT_OFFSET: 12,
  TELE_OFFSET: 13,
  P1_OFFSET: 14,
  EXEC_MODE: 15,
  MAX_TARGET_FRAME: 16,
  GEN: 32,
  PENDING: 64,
  ERROR_FLAG: 96,
  QUEUE_CURSOR: 128,
  RES_WRITE_OFF: 160,
  WORKER_READY: 192,
  BARRIER_BASE: 224,
  SHARD_START_BASE: 256,
  SHARD_END_BASE: 288,
  TARGET_BASE: 320,
  POOL_DEAD: 1088,
  WORKER_GEN_BASE: 1120
};

export const CMD = {
  NOP: 0,
  CLIP_SLICE: 1,
  FRAMES_SLICE: 2,
  BATCH_SYNC: 3,
  SHUTDOWN: 99
};

export const EXEC_MODE = {
  STATELESS_STEAL: 0,
  STRIDED_SHOCK: 1,
  CONTIGUOUS_AFTERIMAGE: 2
};

export const BATCH_KIND = {
  RENDER_CLIP: 1,
  PIPELINE_FULL: 2,
  BAKE_AUDIO: 3,
  RENDER_PREVIEW: 4,
  MC3D_TEMPLATE: 5
};

export const TELE_KEYS = [
  "impact", "energy", "headX", "headY",
  "width", "maxWidth", "erode", "length",
  "head", "tail", "dirX", "dirY", "speed", "area"
];
export const TELE_STRIDE = 16;

// Per-thread reusable caches (isolated per V8 isolate / worker thread)
let _defaultReg = null;
const _projectCache = new Map();
const _surfBanks = new Map();
const _tmpSurfMap = new Map();
const _noisePngCache = new Map();
const _flowPngCache = new Map();
let _zeroFrameBuf = Buffer.alloc(0);

// @section get_zero_frame_buf | 复用全零帧缓冲用于快速判空跳过拷贝
function getZeroFrameBuf(len) {
  if (_zeroFrameBuf.length < len) _zeroFrameBuf = Buffer.alloc(len);
  return _zeroFrameBuf.subarray(0, len);
}

// @section get_worker_default_registry | 获取当前线程复用的内置默认资产注册表
function getWorkerDefaultRegistry() {
  if (!_defaultReg) _defaultReg = createRegistry();
  return _defaultReg;
}

// @section align8 | 将字节偏移向上对齐到八字节边界
export function align8(n) {
  return Math.ceil(n / 8) * 8;
}

// @section get_thread_surfaces | 获取或扩容当前线程复用的索引画布组
function getThreadSurfaces(W, H, count) {
  const key = `${W}x${H}`;
  let bank = _surfBanks.get(key);
  if (!bank) {
    if (_surfBanks.size >= 4) _surfBanks.clear();
    bank = [];
    _surfBanks.set(key, bank);
  }
  while (bank.length < count) {
    bank.push(new IndexSurface(W, H));
  }
  let tmp = _tmpSurfMap.get(key);
  if (!tmp) {
    if (_tmpSurfMap.size >= 4) _tmpSurfMap.clear();
    tmp = new IndexSurface(W, H);
    _tmpSurfMap.set(key, tmp);
  }
  return { bank, tmp };
}

// @section get_cached_noise_png | 线程内缓存烘焙无缝噪声 PNG 缓冲
function getWorkerNoisePng(seed) {
  const safeSeed = Number.isFinite(seed) ? (seed | 0) : 1337;
  const hit = _noisePngCache.get(safeSeed);
  if (hit) return hit;
  const rgba = bakeSeamlessNoiseRgba(256, safeSeed);
  const png = encodePngRgba(256, 256, rgba, { level: 0 });
  if (_noisePngCache.size >= 16) _noisePngCache.delete(_noisePngCache.keys().next().value);
  _noisePngCache.set(safeSeed, png);
  return png;
}

// @section get_cached_flow_png | 线程内缓存烘焙旋度流场 PNG 缓冲
function getWorkerFlowPng(seed) {
  const safeSeed = Number.isFinite(seed) ? (seed | 0) : 2048;
  const hit = _flowPngCache.get(safeSeed);
  if (hit) return hit;
  const rgba = bakeSeamlessCurlFlowmapRgba(256, safeSeed);
  const png = encodePngRgba(256, 256, rgba, { level: 0 });
  if (_flowPngCache.size >= 16) _flowPngCache.delete(_flowPngCache.keys().next().value);
  _flowPngCache.set(safeSeed, png);
  return png;
}

// @section pack_telemetry_slot | 将单帧遥测对象编码写入共享浮点槽位
export function packTelemetrySlot(teleF64, base, res) {
  if (!res) {
    teleF64[base] = 0;
    teleF64[base + 15] = 0;
    return;
  }
  const t = res.tele;
  let flags = 1;
  for (let k = 0; k < 14; k++) {
    const v = t[TELE_KEYS[k]];
    if (v !== undefined) {
      flags |= (1 << (k + 1));
      teleF64[base + 1 + k] = v;
    }
  }
  teleF64[base] = flags;
  teleF64[base + 15] = res.wroteBack ? 1 : 0;
}

// @section wake_all_barriers | 异常时唤醒全部屏障槽避免线程死锁
export function wakeAllBarriers(ctrl) {
  for (let b = 0; b < MAX_BARRIERS; b++) {
    const slot = CTRL.BARRIER_BASE + b;
    Atomics.add(ctrl, slot, 1024);
    Atomics.notify(ctrl, slot);
  }
}

// @section wait_barrier | 带超时与错误检测的共享内存栅栏同步
export function waitBarrier(ctrl, slotIdx, expectedCount) {
  const arrived = Atomics.add(ctrl, slotIdx, 1) + 1;
  if (arrived >= expectedCount) {
    Atomics.notify(ctrl, slotIdx);
    return Atomics.load(ctrl, CTRL.ERROR_FLAG) === 0;
  }
  const deadline = performance.now() + 15000;
  while (true) {
    if (Atomics.load(ctrl, CTRL.ERROR_FLAG) !== 0) return false;
    const cur = Atomics.load(ctrl, slotIdx);
    if (cur >= expectedCount) return Atomics.load(ctrl, CTRL.ERROR_FLAG) === 0;
    const rem = deadline - performance.now();
    if (rem <= 0) {
      Atomics.store(ctrl, CTRL.ERROR_FLAG, 1);
      wakeAllBarriers(ctrl);
      return false;
    }
    Atomics.wait(ctrl, slotIdx, cur, Math.min(10, rem));
  }
}

// @section resolve_cached_project | 按工程编号缓存工程与图层预解析数据
function resolveCachedProject(projectId, payloadSab, payloadLen) {
  const hit = _projectCache.get(projectId);
  if (hit) {
    _projectCache.delete(projectId);
    _projectCache.set(projectId, hit);
    return hit;
  }
  if (payloadLen <= 0) {
    throw new Error(`Worker project cache miss for projectId=${projectId}`);
  }
  const parsed = JSON.parse(Buffer.from(payloadSab, 0, payloadLen).toString("utf8"));
  const project = parsed.project;
  const customPalettes = Array.isArray(parsed.customPalettes) ? parsed.customPalettes : [];
  const registry = customPalettes.length > 0
    ? createRegistry(customPalettes)
    : getWorkerDefaultRegistry();
  const layers = (project.layers || []).filter(l => !l.hidden);
  const preps = layers.map(l => prepareLayer(l, registry));
  const entry = { project, registry, layers, preps };
  _projectCache.set(projectId, entry);
  if (_projectCache.size > 64) {
    _projectCache.delete(_projectCache.keys().next().value);
  }
  return entry;
}

// @section execute_clip_or_frames_shard | 在指定分片上执行全片或稀疏帧渲染任务
export function executeClipOrFramesShard(shardId, ctrl, arenaSab, cachedEntry, isSparse) {
  const { project, registry, preps } = cachedEntry;
  const W = Atomics.load(ctrl, CTRL.WIDTH);
  const H = Atomics.load(ctrl, CTRL.HEIGHT);
  const N = Atomics.load(ctrl, CTRL.FRAME_COUNT);
  const L = preps.length;
  const numShards = Atomics.load(ctrl, CTRL.NUM_SHARDS);
  const totalSlots = isSparse ? Atomics.load(ctrl, CTRL.TARGET_COUNT) : N;
  const mode = Atomics.load(ctrl, CTRL.EXEC_MODE);
  const frameBytes = W * H * 4;
  const frontBase = Atomics.load(ctrl, CTRL.OUT_OFFSET);
  const backBase = frontBase + totalSlots * frameBytes;
  const teleOffset = Atomics.load(ctrl, CTRL.TELE_OFFSET);
  const p1Offset = Atomics.load(ctrl, CTRL.P1_OFFSET);
  const teleF64 = new Float64Array(arenaSab, teleOffset, L * totalSlots * TELE_STRIDE);

  const targetFrames = isSparse
    ? new Int32Array(ctrl.buffer, CTRL.TARGET_BASE * 4, totalSlots)
    : null;

  // @section execute_shard:stateless_steal | 无状态图层动态窃取帧槽并行渲染
  if (mode === EXEC_MODE.STATELESS_STEAL) {
    const { bank, tmp } = getThreadSurfaces(W, H, 1);
    const surf = bank[0];
    const emptyStates = {};
    while (true) {
      if (Atomics.load(ctrl, CTRL.ERROR_FLAG) !== 0) return;
      const slot = Atomics.add(ctrl, CTRL.QUEUE_CURSOR, 1);
      if (slot >= totalSlots) break;
      const f = isSparse ? targetFrames[slot] : slot;
      const outFront = new Uint8ClampedArray(arenaSab, frontBase + slot * frameBytes, frameBytes);
      const outBack = new Uint8ClampedArray(arenaSab, backBase + slot * frameBytes, frameBytes);
      outFront.fill(0);
      outBack.fill(0);
      for (let li = 0; li < L; li++) {
        const res = renderPreparedLayerFrame(
          preps[li], f, project, surf, tmp, emptyStates, outFront, outBack, registry, li > 0
        );
        packTelemetrySlot(teleF64, (li * totalSlots + slot) * TELE_STRIDE, res);
      }
    }
    return;
  }

  // @section execute_shard:contiguous_afterimage | 残影有状态图层分块热身并行渲染
  if (mode === EXEC_MODE.CONTIGUOUS_AFTERIMAGE) {
    const startSlot = Atomics.load(ctrl, CTRL.SHARD_START_BASE + shardId);
    const endSlot = Atomics.load(ctrl, CTRL.SHARD_END_BASE + shardId);
    if (startSlot >= endSlot) return;

    const { bank, tmp } = getThreadSurfaces(W, H, 1);
    const surf = bank[0];
    const count = endSlot - startSlot;
    const outFronts = new Array(count);
    const outBacks = new Array(count);
    for (let k = 0; k < count; k++) {
      const slot = startSlot + k;
      const of = new Uint8ClampedArray(arenaSab, frontBase + slot * frameBytes, frameBytes);
      const ob = new Uint8ClampedArray(arenaSab, backBase + slot * frameBytes, frameBytes);
      of.fill(0);
      ob.fill(0);
      outFronts[k] = of;
      outBacks[k] = ob;
    }

    for (let li = 0; li < L; li++) {
      const prep = preps[li];
      const blendOverMode = li > 0;
      if (!prep.hasStateful) {
        const emptyStates = {};
        for (let k = 0; k < count; k++) {
          const slot = startSlot + k;
          const f = isSparse ? targetFrames[slot] : slot;
          const res = renderPreparedLayerFrame(
            prep, f, project, surf, tmp, emptyStates, outFronts[k], outBacks[k], registry, blendOverMode
          );
          packTelemetrySlot(teleF64, (li * totalSlots + slot) * TELE_STRIDE, res);
        }
      } else {
        let layerStates = {};
        let lastFrame = -1;
        for (let k = 0; k < count; k++) {
          const slot = startSlot + k;
          const fTarget = isSparse ? targetFrames[slot] : slot;
          const neededStart = computeWarmupStart(prep, fTarget, registry, N);
          let fCursor;
          if (lastFrame < 0 || neededStart > lastFrame + 1) {
            layerStates = {};
            fCursor = neededStart;
          } else {
            fCursor = lastFrame + 1;
          }
          for (let wf = fCursor; wf < fTarget; wf++) {
            warmupLayerFrame(prep, wf, project, surf, tmp, layerStates, registry);
          }
          const res = renderPreparedLayerFrame(
            prep, fTarget, project, surf, tmp, layerStates, outFronts[k], outBacks[k], registry, blendOverMode
          );
          packTelemetrySlot(teleF64, (li * totalSlots + slot) * TELE_STRIDE, res);
          lastFrame = fTarget;
        }
      }
    }
    return;
  }

  // @section execute_shard:strided_shock | 冲击波纹图层交错双阶段栅栏并行渲染
  const ownedSlots = [];
  for (let slot = shardId; slot < totalSlots; slot += numShards) {
    ownedSlots.push(slot);
  }
  const ownedCount = ownedSlots.length;
  const outFronts = new Array(ownedCount);
  const outBacks = new Array(ownedCount);
  for (let k = 0; k < ownedCount; k++) {
    const slot = ownedSlots[k];
    const of = new Uint8ClampedArray(arenaSab, frontBase + slot * frameBytes, frameBytes);
    const ob = new Uint8ClampedArray(arenaSab, backBase + slot * frameBytes, frameBytes);
    of.fill(0);
    ob.fill(0);
    outFronts[k] = of;
    outBacks[k] = ob;
  }

  const maxTargetF = isSparse ? Atomics.load(ctrl, CTRL.MAX_TARGET_FRAME) : (N - 1);
  const p1F64 = new Float64Array(arenaSab, p1Offset, L * N * 4);
  const centerStub = { cx: W * 0.5, cy: H * 0.5 };
  let barrierIdx = 0;

  let frameToOwnedIdx = null;
  if (isSparse) {
    frameToOwnedIdx = new Int32Array(N).fill(-1);
    for (let k = 0; k < ownedCount; k++) {
      frameToOwnedIdx[targetFrames[ownedSlots[k]]] = k;
    }
  }

  for (let li = 0; li < L; li++) {
    if (Atomics.load(ctrl, CTRL.ERROR_FLAG) !== 0) return;
    const prep = preps[li];
    const blendOverMode = li > 0;

    if (!prep.hasStateful) {
      const { bank, tmp } = getThreadSurfaces(W, H, 1);
      const surf = bank[0];
      const emptyStates = {};
      for (let k = 0; k < ownedCount; k++) {
        const slot = ownedSlots[k];
        const f = isSparse ? targetFrames[slot] : slot;
        const res = renderPreparedLayerFrame(
          prep, f, project, surf, tmp, emptyStates, outFronts[k], outBacks[k], registry, blendOverMode
        );
        packTelemetrySlot(teleF64, (li * totalSlots + slot) * TELE_STRIDE, res);
      }
      continue;
    }

    if (prep.shockRingsOnlyWarmup && !prep.isBody && prep.kind !== "custom_shape") {
      const { bank, tmp } = getThreadSurfaces(W, H, 1);
      const surf = bank[0];
      const layerStates = {};
      let lastFrame = -1;
      for (let k = 0; k < ownedCount; k++) {
        const slot = ownedSlots[k];
        const fTarget = isSparse ? targetFrames[slot] : slot;
        const fCursor = lastFrame < 0 ? 0 : lastFrame + 1;
        for (let wf = fCursor; wf < fTarget; wf++) {
          warmupLayerFrame(prep, wf, project, surf, tmp, layerStates, registry);
        }
        const res = renderPreparedLayerFrame(
          prep, fTarget, project, surf, tmp, layerStates, outFronts[k], outBacks[k], registry, blendOverMode
        );
        packTelemetrySlot(teleF64, (li * totalSlots + slot) * TELE_STRIDE, res);
        lastFrame = fTarget;
      }
      continue;
    }

    // Body / custom_shape + shock_rings: 2-stage barrier with zero duplicate work when ownedCount <= MAX_SURF_BANK
    let firstShockIdx = 0;
    for (let ti = 0; ti < prep.traits.length; ti++) {
      const def = prep.traits[ti].def;
      if ((def.baseTraitId || def.id) === "shock_rings") { firstShockIdx = ti; break; }
    }
    const useBank = ownedCount <= MAX_SURF_BANK;
    const { bank, tmp } = getThreadSurfaces(W, H, useBank ? Math.max(1, ownedCount + 1) : 1);
    const scratchSurf = useBank ? bank[ownedCount] : bank[0];
    const savedPrefix = useBank ? new Array(ownedCount).fill(undefined) : null;
    const p1LayerBase = li * N * 4;
    const dummyStates = {};

    // Phase 1: parallel strided evaluation of 0..maxTargetF
    for (let f = shardId; f <= maxTargetF; f += numShards) {
      const ownedK = isSparse ? frameToOwnedIdx[f] : ((f - shardId) / numShards);
      const isOwnedTarget = ownedK >= 0 && (!isSparse || targetFrames[ownedSlots[ownedK]] === f);
      if (useBank && isOwnedTarget) {
        const sSurf = bank[ownedK];
        const pref = renderPreparedLayerPrefix(prep, f, project, sSurf, tmp, dummyStates, registry, firstShockIdx);
        savedPrefix[ownedK] = pref;
        const pOff = p1LayerBase + f * 4;
        if (pref) {
          p1F64[pOff] = 1;
          p1F64[pOff + 1] = pref.impact;
          p1F64[pOff + 2] = pref.tele.headX ?? sSurf.cx;
          p1F64[pOff + 3] = pref.tele.headY ?? sSurf.cy;
        } else {
          p1F64[pOff] = 0;
        }
      } else {
        const base = renderBaseShape(prep, f, project, scratchSurf, tmp, registry);
        const pOff = p1LayerBase + f * 4;
        if (base) {
          let hx = base.tele.headX;
          let hy = base.tele.headY;
          if (base.impact >= 0.7 && (hx == null || hy == null) && prep.shockRingsNeedsFields) {
            const pref = renderPreparedLayerPrefix(prep, f, project, scratchSurf, tmp, dummyStates, registry, firstShockIdx);
            hx = pref?.tele?.headX ?? scratchSurf.cx;
            hy = pref?.tele?.headY ?? scratchSurf.cy;
          }
          p1F64[pOff] = 1;
          p1F64[pOff + 1] = base.impact;
          p1F64[pOff + 2] = hx ?? scratchSurf.cx;
          p1F64[pOff + 3] = hy ?? scratchSurf.cy;
        } else {
          p1F64[pOff] = 0;
        }
      }
    }

    // Barrier sync across all active shards before reading full 0..maxTargetF table
    const ok = waitBarrier(ctrl, CTRL.BARRIER_BASE + barrierIdx++, numShards);
    if (!ok) return;

    // Phase 2: fast arithmetic warmup from SAB phase1 table + suffix apply + composite
    const layerStates = {};
    let cursor = 0;
    for (let k = 0; k < ownedCount; k++) {
      const slot = ownedSlots[k];
      const f = isSparse ? targetFrames[slot] : slot;
      for (let wf = cursor; wf < f; wf++) {
        const pOff = p1LayerBase + wf * 4;
        if (p1F64[pOff] === 1) {
          advanceShockRingsState(
            prep.traits, layerStates, p1F64[pOff + 1], p1F64[pOff + 2], p1F64[pOff + 3], centerStub
          );
        }
      }
      let res = null;
      if (useBank && savedPrefix[k] !== undefined) {
        if (savedPrefix[k] !== null) {
          res = renderPreparedLayerSuffix(
            prep, f, project, bank[k], savedPrefix[k], layerStates, outFronts[k], outBacks[k], blendOverMode, firstShockIdx
          );
        }
      } else {
        res = renderPreparedLayerFrame(
          prep, f, project, scratchSurf, tmp, layerStates, outFronts[k], outBacks[k], registry, blendOverMode
        );
      }
      packTelemetrySlot(teleF64, (li * totalSlots + slot) * TELE_STRIDE, res);
      cursor = f + 1;
    }
  }
}

// @section build_batch_registry | 为批处理条目构造含自定义色板的注册表
function buildBatchRegistry(customPalettes) {
  if (!Array.isArray(customPalettes) || customPalettes.length === 0) {
    return getWorkerDefaultRegistry();
  }
  return createRegistry(customPalettes);
}

// @section write_batch_result_to_arena | 原子分配竞技场空间并写入批处理条目输出
function writeBatchResultToArena(ctrl, arenaSab, headerI32, itemIdx, metaObj, binBufs) {
  const metaJson = JSON.stringify(metaObj);
  const metaLen = Buffer.byteLength(metaJson, "utf8");
  let binLen = 0;
  for (let i = 0; i < binBufs.length; i++) binLen += binBufs[i].byteLength;

  const metaAligned = align8(metaLen);
  const binAligned = align8(binLen);
  const totalBytes = metaAligned + binAligned;
  if (!Number.isSafeInteger(totalBytes) || totalBytes > arenaSab.byteLength) {
    Atomics.store(ctrl, CTRL.ERROR_FLAG, 2);
    return false;
  }
  const baseOff = Atomics.add(ctrl, CTRL.RES_WRITE_OFF, totalBytes);
  if (baseOff < 0 || baseOff + totalBytes > arenaSab.byteLength) {
    Atomics.store(ctrl, CTRL.ERROR_FLAG, 2);
    return false;
  }

  Buffer.from(arenaSab, baseOff, metaLen).write(metaJson, 0, "utf8");
  const binOff = baseOff + metaAligned;
  let cur = binOff;
  const arenaU8 = new Uint8Array(arenaSab);
  for (let i = 0; i < binBufs.length; i++) {
    const b = binBufs[i];
    if (b.byteLength > 0) {
      arenaU8.set(new Uint8Array(b.buffer, b.byteOffset, b.byteLength), cur);
      cur += b.byteLength;
    }
  }

  const hBase = itemIdx * 4;
  headerI32[hBase] = baseOff;
  headerI32[hBase + 1] = metaLen;
  headerI32[hBase + 2] = binOff;
  headerI32[hBase + 3] = binLen;
  return true;
}

// @section execute_batch_item | 执行单个批处理任务并将结果写入共享竞技场
function executeBatchItem(batchKind, item, opts, ctrl, arenaSab, headerI32, itemIdx) {
  if (batchKind === BATCH_KIND.RENDER_CLIP) {
    const reg = buildBatchRegistry(item.customPalettes);
    const res = renderClip(item.project, reg);
    const frameBytes = res.width * res.height * 4;
    const N = res.frameCount;
    const activeFront = new Array(N);
    const activeBack = new Array(N);
    const binBufs = [];
    const zeroSlice = getZeroFrameBuf(frameBytes);
    for (let f = 0; f < N; f++) {
      const fr = res.frames[f];
      const fNz = !Buffer.from(fr.front.buffer, fr.front.byteOffset, frameBytes).equals(zeroSlice);
      activeFront[f] = fNz ? 1 : 0;
      if (fNz) binBufs.push(fr.front);
      const bNz = !Buffer.from(fr.back.buffer, fr.back.byteOffset, frameBytes).equals(zeroSlice);
      activeBack[f] = bNz ? 1 : 0;
      if (bNz) binBufs.push(fr.back);
    }
    const meta = {
      width: res.width,
      height: res.height,
      frameCount: N,
      fps: res.fps,
      frameBytes,
      activeFront,
      activeBack,
      telemetry: res.telemetry
    };
    return writeBatchResultToArena(ctrl, arenaSab, headerI32, itemIdx, meta, binBufs);
  }

  if (batchKind === BATCH_KIND.PIPELINE_FULL) {
    const reg = buildBatchRegistry(item.customPalettes);
    if (item.audioOnly) {
      const renderStub = item.renderStub;
      const audio = bakeClipAudio(renderStub, item.project, reg);
      const wav = encodeWav(audio.wetL, audio.wetR);
      const binBufs = [wav];
      const meta = {
        audioOnly: true,
        bakeMs: audio.bakeMs,
        impacts: Array.isArray(audio.impacts) ? audio.impacts : [],
        wavLen: wav.byteLength,
        pcmLen: opts?.includeAudioPcm ? audio.wetL.length : 0
      };
      if (opts?.includeAudioPcm) {
        binBufs.push(audio.wetL, audio.wetR, audio.dryL, audio.dryR);
      }
      return writeBatchResultToArena(ctrl, arenaSab, headerI32, itemIdx, meta, binBufs);
    }

    const project = item.project || prepareProject(item.raw, { registry: reg }).project;
    const res = renderClip(project, reg);
    const audio = bakeClipAudio(res, project, reg);
    const W = res.width, H = res.height, N = res.frameCount;
    const frontPng = encodePngSheet(res.frames.map(f => f.front), W, H, N);
    const backPng = encodePngSheet(res.frames.map(f => f.back), W, H, N);
    const wav = encodeWav(audio.wetL, audio.wetR);
    const binBufs = [frontPng, backPng, wav];
    const meta = {
      name: project.name || "vfx",
      width: W,
      height: H,
      frameCount: N,
      fps: res.fps,
      bakeMs: audio.bakeMs,
      impacts: Array.isArray(audio.impacts) ? audio.impacts : [],
      telemetry: res.telemetry,
      frontPngLen: frontPng.byteLength,
      backPngLen: backPng.byteLength,
      wavLen: wav.byteLength,
      includeFrames: Boolean(opts?.includeFrames),
      includeAudioPcm: Boolean(opts?.includeAudioPcm),
      pcmLen: opts?.includeAudioPcm ? audio.wetL.length : 0
    };
    if (opts?.includeFrames) {
      for (let f = 0; f < N; f++) binBufs.push(res.frames[f].front);
      for (let f = 0; f < N; f++) binBufs.push(res.frames[f].back);
    }
    if (opts?.includeAudioPcm) {
      binBufs.push(audio.wetL, audio.wetR, audio.dryL, audio.dryR);
    }
    return writeBatchResultToArena(ctrl, arenaSab, headerI32, itemIdx, meta, binBufs);
  }

  if (batchKind === BATCH_KIND.BAKE_AUDIO) {
    const reg = buildBatchRegistry(item.customPalettes);
    const audio = bakeClipAudio(item.render, item.project, reg);
    const binBufs = [audio.wetL, audio.wetR, audio.dryL, audio.dryR, audio.dryPeaks, audio.wetPeaks];
    const meta = {
      durationSec: audio.durationSec,
      impacts: audio.impacts,
      bakeMs: audio.bakeMs,
      len: audio.wetL.length,
      dryPeaksLen: audio.dryPeaks.length,
      wetPeaksLen: audio.wetPeaks.length
    };
    return writeBatchResultToArena(ctrl, arenaSab, headerI32, itemIdx, meta, binBufs);
  }

  if (batchKind === BATCH_KIND.RENDER_PREVIEW) {
    const pv = renderPreview(item.raw, {
      frameLimit: opts?.frameLimit ?? 8,
      scale: opts?.scale ?? 1,
      layer: opts?.layer ?? "front",
      customPalettes: item.customPalettes ?? opts?.customPalettes ?? []
    });
    const pngBuf = Buffer.from(pv.png, "base64");
    const meta = {
      width: pv.width,
      height: pv.height,
      frameWidth: pv.frameWidth,
      frameHeight: pv.frameHeight,
      frameCount: pv.frameCount,
      fps: pv.fps,
      frames: pv.frames,
      scale: pv.scale,
      layer: pv.layer
    };
    return writeBatchResultToArena(ctrl, arenaSab, headerI32, itemIdx, meta, [pngBuf]);
  }

  if (batchKind === BATCH_KIND.MC3D_TEMPLATE) {
    const { fileObj, slug, ns, idx } = item;
    const cachedNoiseSeeds = opts?.cachedNoiseSeeds;
    const cachedFlowSeeds = opts?.cachedFlowSeeds;
    const reg = buildBatchRegistry(item.customPalettes);
    const compiled = compileVfxFile(fileObj, reg);
    const clipProj = {
      ...compiled,
      pipeline: "pixel",
      clip: {
        fps: compiled.clip.fps,
        frameCount: Math.min(240, Math.max(1, compiled.clip.frameCount))
      },
      customPalettes: Array.isArray(fileObj.customPalettes) ? fileObj.customPalettes : []
    };
    const renderRes = clipProj.layers.length ? renderClip(clipProj, reg) : null;
    const scene = compileMc3dScene(fileObj, reg, renderRes);

    const hasFrames = Boolean(renderRes?.frames?.length);
    scene.frameCount = hasFrames ? renderRes.frames.length : 1;

    const primaryLayer = scene.layers[0];
    const primaryShaderKind = primaryLayer?.mcShader?.shaderKind || "mc_energy_mesh";
    const geometryId = `geometry.${ns}_${slug}`;
    const geoJson = serializeBedrockPolyMeshGeo(geometryId, scene.boundsBlocks);

    const noiseSeed = (primaryLayer?.seed || 1337) + idx * 31;
    const flowSeed = noiseSeed + 77;
    const skipNoise = Array.isArray(cachedNoiseSeeds) && cachedNoiseSeeds.includes(noiseSeed | 0);
    const skipFlow = Array.isArray(cachedFlowSeeds) && cachedFlowSeeds.includes(flowSeed | 0);
    const noisePng = skipNoise ? Buffer.alloc(0) : getWorkerNoisePng(noiseSeed);
    const flowPng = skipFlow ? Buffer.alloc(0) : getWorkerFlowPng(flowSeed);
    const framesPng = hasFrames
      ? encodePngRgbaCompositeSheet(renderRes.frames, renderRes.width, renderRes.height)
      : Buffer.alloc(0);

    const vertex = generateEntityVertex(ns, slug, scene);
    const fragment = generateEntityFragment(ns, slug, scene);
    const ppShaders = generatePostProcessShaders(ns, slug, scene);

    const audio = renderRes
      ? bakeClipAudio(renderRes, clipProj, reg)
      : { wetL: new Float32Array(4410), wetR: new Float32Array(4410) };
    const wav = encodeWavPcm16(audio.wetL, audio.wetR);

    const meta = {
      slug,
      noiseSeed,
      hasFrames,
      primaryShaderKind,
      meshMode: primaryLayer?.meshMode || "ribbon3d",
      scaleBlocks: primaryLayer?.mcShader?.params?.scaleBlocks ?? 3.2,
      glowWeight: primaryLayer?.mcShader?.params?.glowWeight ?? 0.85,
      elevation: primaryLayer?.mcShader?.params?.elevation ?? 1.0,
      sceneName: scene.name,
      durationSec: scene.durationSec,
      peakTimes: scene.peakTimes || [],
      postfx: scene.postfx || {},
      geoJson,
      vertex,
      fragment,
      ppShaders,
      noiseLen: noisePng.byteLength,
      flowLen: flowPng.byteLength,
      framesLen: framesPng.byteLength,
      wavLen: wav.byteLength
    };
    return writeBatchResultToArena(ctrl, arenaSab, headerI32, itemIdx, meta, [noisePng, flowPng, framesPng, wav]);
  }

  return false;
}

// @section execute_batch_worker_loop | 以原子工作窃取模式消费批处理任务队列
export function executeBatchQueue(ctrl, payloadSab, arenaSab, parsedBatch = null) {
  const payloadLen = Atomics.load(ctrl, CTRL.PAYLOAD_LEN);
  const batchData = parsedBatch || JSON.parse(Buffer.from(payloadSab, 0, payloadLen).toString("utf8"));
  const items = batchData.items;
  const order = batchData.order;
  const opts = batchData.opts || {};
  const batchKind = Atomics.load(ctrl, CTRL.BATCH_KIND);
  const total = Atomics.load(ctrl, CTRL.BATCH_COUNT);
  const headerI32 = new Int32Array(arenaSab, 0, total * 4);

  while (true) {
    if (Atomics.load(ctrl, CTRL.ERROR_FLAG) !== 0) return;
    const seq = Atomics.add(ctrl, CTRL.QUEUE_CURSOR, 1);
    if (seq >= total) break;
    const itemIdx = order ? order[seq] : seq;
    const ok = executeBatchItem(batchKind, items[itemIdx], opts, ctrl, arenaSab, headerI32, itemIdx);
    if (!ok) return;
  }
}

// @section run_worker_loop | 持久化工作线程主等待与任务分发循环
function runWorkerLoop() {
  const { workerIdx, ctrlSab, payloadSab, arenaSab } = workerData;
  const ctrl = new Int32Array(ctrlSab);
  const shardId = workerIdx + 1;
  const myGenSlot = CTRL.WORKER_GEN_BASE + workerIdx * WORKER_GEN_STRIDE;

  let inJob = false;
  let crashed = false;
  let shuttingDown = false;

  const signalWorkerAbort = () => {
    if (crashed || shuttingDown) return;
    crashed = true;
    Atomics.store(ctrl, CTRL.POOL_DEAD, 1);
    Atomics.store(ctrl, CTRL.ERROR_FLAG, 1);
    if (inJob) {
      inJob = false;
      Atomics.sub(ctrl, CTRL.PENDING, 1);
    }
    Atomics.notify(ctrl, CTRL.PENDING);
    Atomics.notify(ctrl, CTRL.WORKER_READY);
    wakeAllBarriers(ctrl);
  };

  process.on("uncaughtException", () => {
    signalWorkerAbort();
    process.exit(1);
  });

  process.on("exit", () => {
    signalWorkerAbort();
  });

  // Initialize doorbell generation BEFORE signaling WORKER_READY to prevent boot missed-wakeup
  let lastGen = Atomics.load(ctrl, myGenSlot);

  // Pre-warm default built-in registry once at worker boot
  getWorkerDefaultRegistry();

  // Signal ready to main thread
  Atomics.add(ctrl, CTRL.WORKER_READY, 1);
  Atomics.notify(ctrl, CTRL.WORKER_READY);

  while (true) {
    Atomics.wait(ctrl, myGenSlot, lastGen);
    const nextGen = Atomics.load(ctrl, myGenSlot);
    if (nextGen === lastGen) continue;
    lastGen = nextGen;

    const cmd = Atomics.load(ctrl, CTRL.CMD);
    if (cmd === CMD.SHUTDOWN) {
      shuttingDown = true;
      break;
    }

    inJob = true;
    try {
      if (cmd === CMD.CLIP_SLICE || cmd === CMD.FRAMES_SLICE) {
        const projectId = Atomics.load(ctrl, CTRL.PROJECT_ID);
        const payloadLen = Atomics.load(ctrl, CTRL.PAYLOAD_LEN);
        const cachedEntry = resolveCachedProject(projectId, payloadSab, payloadLen);
        executeClipOrFramesShard(shardId, ctrl, arenaSab, cachedEntry, cmd === CMD.FRAMES_SLICE);
      } else if (cmd === CMD.BATCH_SYNC) {
        executeBatchQueue(ctrl, payloadSab, arenaSab);
      }
    } catch {
      Atomics.store(ctrl, CTRL.ERROR_FLAG, 1);
      wakeAllBarriers(ctrl);
    } finally {
      if (inJob) {
        inJob = false;
        if (Atomics.sub(ctrl, CTRL.PENDING, 1) === 1) {
          Atomics.notify(ctrl, CTRL.PENDING);
        }
      }
    }
  }
}

if (!isMainThread && workerData?.vfxWorkerPool === true) {
  runWorkerLoop();
}
