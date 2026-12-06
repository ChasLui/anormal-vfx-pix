/**
 * Persistent SharedArrayBuffer + Atomics Worker Pool for Anormal VFX Pix.
 * - Lazy worker spawning (0ms import overhead)
 * - Every worker is `.unref()`'d so CLI and `node --test` exit immediately
 * - Main thread participates as shard 0 for full N-way parallelism
 * - Ultra-low-latency sync dispatch (~0.05–0.12ms roundtrip) with zero-deadlock guarantee
 */
import os from "node:os";
import { Worker, isMainThread } from "node:worker_threads";
import { performance } from "node:perf_hooks";
import { createRegistry, isBuiltinAssetRef } from "../assets/registry.js";
import { DEFAULT_TEXTURE, WHITE_BOX_PALETTE, prepareLayer } from "../core/pipeline.js";
import {
  ARENA_BYTES,
  BATCH_KIND,
  CMD,
  CTRL,
  CTRL_BYTES,
  EXEC_MODE,
  MAX_BARRIERS,
  MAX_SHARDS,
  MAX_TARGET_FRAMES,
  PAYLOAD_BYTES,
  TELE_KEYS,
  TELE_STRIDE,
  WORKER_GEN_STRIDE,
  align8,
  executeBatchQueue,
  executeClipOrFramesShard,
  wakeAllBarriers
} from "./render-worker.mjs";

const WORKER_SCRIPT_URL = new URL("./render-worker.mjs", import.meta.url);
const MIN_PIXEL_FRAME_WORK = 196608;
const MIN_PARALLEL_FRAMES = 4;
const BOOT_TIMEOUT_MS = 4000;
const JOB_TIMEOUT_MS = 30000;
const MAIN_CACHE_LIMIT = 48;
const WORKER_LRU_SAFE_WINDOW = 60;

let _defaultBuiltinReg = null;
// @section get_default_builtin_reg | 惰性获取内置注册表单例避免启动期全量物化
function getDefaultBuiltinReg() {
  if (!_defaultBuiltinReg) _defaultBuiltinReg = createRegistry();
  return _defaultBuiltinReg;
}

let _pool = null;
let _poolBroken = false;
let _dispatching = false;
let _nextProjectId = 1;
let _nextPoolId = 1;

// Main-thread project serialization & prepared-layer cache (48-entry LRU < worker 64-entry LRU)
const _projWeakCache = new WeakMap();
const _projLru = new Map();

// @section resolve_worker_count | 解析环境变量与硬件核心数确定工作线程数量
export function resolveWorkerCount() {
  if (!isMainThread) return 0;
  if (typeof SharedArrayBuffer === "undefined" || typeof Atomics === "undefined") return 0;
  const rawEnv = process.env.VFX_WORKERS;
  if (rawEnv !== undefined && rawEnv !== null && String(rawEnv).trim() !== "") {
    const norm = String(rawEnv).trim().toLowerCase();
    if (norm === "0" || norm === "false" || norm === "off" || norm === "no") return 0;
    const parsed = Number(norm);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(MAX_SHARDS - 1, Math.floor(parsed));
    }
  }
  const cpus = typeof os.availableParallelism === "function"
    ? os.availableParallelism()
    : (os.cpus()?.length || 1);
  return Math.max(1, Math.min(7, cpus - 1));
}

// @section notify_workers | 仅唤醒指定数量工作线程的独立门铃槽
function notifyWorkers(ctrl, count) {
  for (let w = 0; w < count; w++) {
    const slot = CTRL.WORKER_GEN_BASE + w * WORKER_GEN_STRIDE;
    Atomics.add(ctrl, slot, 1);
    Atomics.notify(ctrl, slot, 1);
  }
}

// @section shutdown_worker_pool | 安全通知并关闭全部持久化工作线程
export function shutdownWorkerPool() {
  const p = _pool;
  _pool = null;
  _poolBroken = false;
  _projLru.clear();
  if (!p) return;
  p.shuttingDown = true;
  try {
    Atomics.store(p.ctrl, CTRL.ERROR_FLAG, 1);
    Atomics.store(p.ctrl, CTRL.CMD, CMD.SHUTDOWN);
    notifyWorkers(p.ctrl, p.workerCount);
    wakeAllBarriers(p.ctrl);
  } catch {}
  for (let i = 0; i < p.workers.length; i++) {
    try { p.workers[i].terminate(); } catch {}
  }
}

// @section ensure_worker_pool | 惰性初始化共享内存区与工作线程池
export function ensureWorkerPool() {
  const targetWorkers = resolveWorkerCount();
  if (targetWorkers <= 0 || _poolBroken) return null;
  if (_pool && !_pool.dead && _pool.workerCount === targetWorkers) return _pool;
  if (_pool) shutdownWorkerPool();

  const ctrlSab = new SharedArrayBuffer(CTRL_BYTES);
  const payloadSab = new SharedArrayBuffer(PAYLOAD_BYTES);
  const arenaSab = new SharedArrayBuffer(ARENA_BYTES);
  const ctrl = new Int32Array(ctrlSab);
  const workers = new Array(targetWorkers);

  const pool = {
    poolId: ++_nextPoolId,
    workerCount: targetWorkers,
    workerEpoch: new Float64Array(targetWorkers),
    ctrlSab,
    payloadSab,
    arenaSab,
    ctrl,
    workers,
    dead: false,
    shuttingDown: false
  };

  const handleWorkerFailure = () => {
    if (pool.shuttingDown || pool.dead) return;
    pool.dead = true;
    Atomics.store(ctrl, CTRL.POOL_DEAD, 1);
    Atomics.store(ctrl, CTRL.ERROR_FLAG, 1);
    Atomics.store(ctrl, CTRL.PENDING, 0);
    Atomics.notify(ctrl, CTRL.PENDING);
    Atomics.notify(ctrl, CTRL.WORKER_READY);
    wakeAllBarriers(ctrl);
  };

  try {
    for (let i = 0; i < targetWorkers; i++) {
      const w = new Worker(WORKER_SCRIPT_URL, {
        execArgv: [],
        workerData: {
          vfxWorkerPool: true,
          workerIdx: i,
          ctrlSab,
          payloadSab,
          arenaSab
        }
      });
      w.unref();
      w.on("error", handleWorkerFailure);
      w.on("exit", code => {
        if (!pool.shuttingDown && code !== 0) handleWorkerFailure();
      });
      workers[i] = w;
    }
  } catch {
    pool.dead = true;
    _poolBroken = true;
    for (let i = 0; i < workers.length; i++) {
      try { workers[i]?.terminate(); } catch {}
    }
    return null;
  }

  // Wait for all workers to import modules and enter their Atomics.wait loop
  const deadline = performance.now() + BOOT_TIMEOUT_MS;
  while (true) {
    const ready = Atomics.load(ctrl, CTRL.WORKER_READY);
    if (ready >= targetWorkers) break;
    if (pool.dead || Atomics.load(ctrl, CTRL.POOL_DEAD) !== 0 || Atomics.load(ctrl, CTRL.ERROR_FLAG) !== 0) {
      pool.dead = true;
      _poolBroken = true;
      for (let i = 0; i < workers.length; i++) {
        try { workers[i].terminate(); } catch {}
      }
      return null;
    }
    const rem = deadline - performance.now();
    if (rem <= 0) {
      pool.dead = true;
      _poolBroken = true;
      for (let i = 0; i < workers.length; i++) {
        try { workers[i].terminate(); } catch {}
      }
      return null;
    }
    Atomics.wait(ctrl, CTRL.WORKER_READY, ready, Math.min(25, rem));
  }

  _pool = pool;
  return _pool;
}

// @section warmup_worker_pool | 预热工作线程池并返回可用并发度信息
export function warmupWorkerPool() {
  const pool = ensureWorkerPool();
  return {
    enabled: Boolean(pool),
    workerCount: pool ? pool.workerCount : 0,
    threads: pool ? pool.workerCount + 1 : 1
  };
}

// @section get_worker_pool_info | 查询当前工作线程池配置与运行状态
export function getWorkerPoolInfo() {
  const configured = resolveWorkerCount();
  return {
    isMainThread,
    configuredWorkers: configured,
    active: Boolean(_pool && !_pool.dead),
    workerCount: _pool && !_pool.dead ? _pool.workerCount : 0,
    threads: _pool && !_pool.dead ? _pool.workerCount + 1 : 1
  };
}

// @section is_strictly_serializable | 校验对象树严格可序列化且无非有限数
function isStrictlySerializable(val, seen = new Set()) {
  if (val === null || val === undefined) return true;
  const t = typeof val;
  if (t === "boolean" || t === "string") return true;
  if (t === "number") return Number.isFinite(val);
  if (t !== "object") return false;
  if (ArrayBuffer.isView(val) || val instanceof ArrayBuffer) return false;
  if (seen.has(val)) return false;
  seen.add(val);
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      if (!(i in val) || val[i] === undefined || !isStrictlySerializable(val[i], seen)) return false;
    }
    seen.delete(val);
    return true;
  }
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Object.keys(val);
  for (let i = 0; i < keys.length; i++) {
    if (!isStrictlySerializable(val[keys[i]], seen)) return false;
  }
  seen.delete(val);
  return true;
}

// @section check_builtin_asset | 校验资产引用是否为未篡改的内置资产对象
function isUnmodifiedBuiltin(type, id, registry) {
  const cleanId = typeof id === "string" ? id.trim() : "";
  if (!cleanId) return true;
  if (typeof registry.listCustom === "function") {
    const customs = registry.listCustom(type);
    for (let i = 0; i < customs.length; i++) {
      if (customs[i]?.id === cleanId) return false;
    }
    const defReg = getDefaultBuiltinReg();
    const hasBi = defReg.has(type, cleanId);
    const hasReg = typeof registry.has === "function" ? registry.has(type, cleanId) : Boolean(registry.get(type, cleanId));
    return hasBi === hasReg;
  }
  const regVal = registry.get(type, cleanId);
  if (regVal === null || regVal === undefined) {
    return !getDefaultBuiltinReg().has(type, cleanId);
  }
  return isBuiltinAssetRef(regVal) && regVal.type === type && regVal.id === cleanId;
}

// @section collect_custom_palette | 校验并提取可序列化的自定义七阶色板数据
function collectCustomPalette(pid, registry, outMap) {
  const cleanPid = typeof pid === "string" ? pid.trim() : "";
  if (!cleanPid || outMap.has(cleanPid)) return true;
  if (typeof registry.listCustom === "function") {
    const customs = registry.listCustom("palette");
    let customPal = null;
    for (let i = 0; i < customs.length; i++) {
      if (customs[i]?.id === cleanPid) { customPal = customs[i]; break; }
    }
    if (!customPal) return true;
    if (Array.isArray(customPal.palette)) {
      outMap.set(cleanPid, { id: cleanPid, ...(typeof customPal.name === "string" ? { name: customPal.name } : {}), ...(customPal.derive ? { derive: customPal.derive } : {}), palette: customPal.palette, custom: true });
      return true;
    }
    if (Array.isArray(customPal.colors)) {
      outMap.set(cleanPid, { id: cleanPid, ...(typeof customPal.name === "string" ? { name: customPal.name } : {}), ...(customPal.derive ? { derive: customPal.derive } : {}), colors: customPal.colors, custom: true });
      return true;
    }
    return false;
  }
  const regPal = registry.get("palette", cleanPid);
  if (!regPal) return true;
  if (isBuiltinAssetRef(regPal) && regPal.type === "palette" && regPal.id === cleanPid) return true;
  if (Array.isArray(regPal.palette)) {
    outMap.set(cleanPid, { id: cleanPid, ...(typeof regPal.name === "string" ? { name: regPal.name } : {}), ...(regPal.derive ? { derive: regPal.derive } : {}), palette: regPal.palette, custom: true });
    return true;
  }
  if (Array.isArray(regPal.colors)) {
    outMap.set(cleanPid, { id: cleanPid, ...(typeof regPal.name === "string" ? { name: regPal.name } : {}), ...(regPal.derive ? { derive: regPal.derive } : {}), colors: regPal.colors, custom: true });
    return true;
  }
  return false;
}

// @section check_registry_builtin_all | 检查注册表非色板资产均为内置资产
export function extractAllBuiltinPalettes(registry) {
  if (!registry || typeof registry.get !== "function" || typeof registry.list !== "function") {
    return null;
  }
  const ck = registry.cacheKey;
  if (typeof ck === "string" && ck.endsWith(":0")) {
    return [];
  }
  const nonPalTypes = ["texture", "body", "trait", "element", "mc_shader", "mc_postfx"];
  if (typeof registry.listCustom === "function") {
    for (let ti = 0; ti < nonPalTypes.length; ti++) {
      if (registry.listCustom(nonPalTypes[ti]).length > 0) return null;
    }
    const customPals = [];
    const palList = registry.listCustom("palette");
    for (let i = 0; i < palList.length; i++) {
      const p = palList[i];
      if (!p) continue;
      if (Array.isArray(p.palette)) {
        customPals.push({
          id: p.id,
          ...(typeof p.name === "string" ? { name: p.name } : {}),
          ...(p.derive ? { derive: p.derive } : {}),
          palette: p.palette,
          custom: true
        });
      } else if (Array.isArray(p.colors)) {
        customPals.push({
          id: p.id,
          ...(typeof p.name === "string" ? { name: p.name } : {}),
          ...(p.derive ? { derive: p.derive } : {}),
          colors: p.colors,
          custom: true
        });
      } else return null;
    }
    return customPals;
  }
  const defReg = getDefaultBuiltinReg();
  for (let ti = 0; ti < nonPalTypes.length; ti++) {
    const type = nonPalTypes[ti];
    const list = registry.list(type);
    const biList = defReg.list(type);
    if (list.length !== biList.length) return null;
    const seenIds = new Set();
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (!a || !isBuiltinAssetRef(a) || a.type !== type || seenIds.has(a.id)) return null;
      seenIds.add(a.id);
    }
  }
  const customPals = [];
  const palList = registry.list("palette");
  for (let i = 0; i < palList.length; i++) {
    const p = palList[i];
    if (!p) continue;
    if (isBuiltinAssetRef(p) && p.type === "palette") continue;
    if (Array.isArray(p.palette)) {
      customPals.push({
        id: p.id,
        ...(typeof p.name === "string" ? { name: p.name } : {}),
        ...(p.derive ? { derive: p.derive } : {}),
        palette: p.palette,
        custom: true
      });
    } else if (Array.isArray(p.colors)) {
      customPals.push({
        id: p.id,
        ...(typeof p.name === "string" ? { name: p.name } : {}),
        ...(p.derive ? { derive: p.derive } : {}),
        colors: p.colors,
        custom: true
      });
    } else return null;
  }
  return customPals;
}

// @section inspect_project_registry | 校验工程引用资产是否可分发工作线程
function extractProjectCustomPalettes(project, layers, registry) {
  if (!registry || typeof registry.get !== "function") return null;
  const ck = registry.cacheKey;
  if (typeof ck === "string" && ck.endsWith(":0")) {
    return [];
  }
  const palMap = new Map();
  if (!collectCustomPalette(WHITE_BOX_PALETTE, registry, palMap)) return null;
  if (!isUnmodifiedBuiltin("texture", DEFAULT_TEXTURE, registry)) return null;

  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    const kind = layer.kind || "ribbon";
    if (!collectCustomPalette(layer.paletteId, registry, palMap)) return null;
    if (!collectCustomPalette(layer.elementPaletteId, registry, palMap)) return null;
    if (!isUnmodifiedBuiltin("element", layer.elementId, registry)) return null;
    if (kind === "body" && !isUnmodifiedBuiltin("body", layer.bodyId, registry)) return null;
    if ((kind === "ribbon" || kind === "curve" || kind === "projectile" || kind === "beam") && layer.textureId) {
      if (!isUnmodifiedBuiltin("texture", layer.textureId, registry)) return null;
    }
    if (kind === "custom_shape") {
      const curves = layer.curves || layer.customShape?.curves || [];
      for (let c = 0; c < curves.length; c++) {
        if (curves[c]?.brushId && !isUnmodifiedBuiltin("texture", curves[c].brushId, registry)) return null;
      }
    }
    const traits = layer.traits || [];
    for (let t = 0; t < traits.length; t++) {
      const slot = traits[t];
      if (!isUnmodifiedBuiltin("trait", slot.traitId, registry)) return null;
      if (!isUnmodifiedBuiltin("element", slot.elementId, registry)) return null;
      if (!collectCustomPalette(slot.paletteId, registry, palMap)) return null;
    }
  }
  return [...palMap.values()];
}

// @section get_or_cache_project | 获取或更新跨线程共享工程缓存条目
function getOrCacheProject(project, layers, registry, customPalettes) {
  if (!isStrictlySerializable(project)) return null;
  let projJson;
  try {
    projJson = JSON.stringify(project);
  } catch {
    return null;
  }
  const regKey = typeof registry.cacheKey === "string" ? registry.cacheKey : "";
  const palKey = customPalettes.length > 0 ? JSON.stringify(customPalettes) : "";
  const sig = `${projJson}|${regKey}|${palKey}`;

  let entry = _projWeakCache.get(project);
  if (entry && entry.sig === sig && _projLru.has(entry.projectId)) {
    _projLru.delete(entry.projectId);
    _projLru.set(entry.projectId, entry);
    return entry;
  }

  const payloadJson = JSON.stringify({ project, customPalettes });
  const payloadBytes = Buffer.byteLength(payloadJson, "utf8");
  if (payloadBytes > PAYLOAD_BYTES) return null;

  const projectId = ++_nextProjectId;
  const preps = layers.map(l => prepareLayer(l, registry));
  entry = {
    projectId,
    sig,
    payloadJson,
    payloadBytes,
    poolId: 0,
    workerLastEpoch: new Float64Array(MAX_SHARDS),
    cachedEntry: { project, registry, layers, preps }
  };
  _projWeakCache.set(project, entry);
  _projLru.set(projectId, entry);
  if (_projLru.size > MAIN_CACHE_LIMIT) {
    _projLru.delete(_projLru.keys().next().value);
  }
  return entry;
}

// @section classify_exec_mode | 根据图层状态依赖特征选择无锁并行调度模式
function classifyExecMode(preps) {
  let hasShock = false;
  let hasAfterimage = false;
  let maxGhosts = 0;
  let barriersNeeded = 0;

  for (let i = 0; i < preps.length; i++) {
    const p = preps[i];
    if (!p.hasStateful) continue;
    if (p.seamlessLoop || (Number.isFinite(p.timeScale) && p.timeScale !== 1)) {
      return null;
    }
    if (p.shockRingsOnlyWarmup) {
      hasShock = true;
      if (p.isBody || p.kind === "custom_shape") barriersNeeded++;
    } else if (p.afterimageOnlyWarmup) {
      if (p.isBody) return null;
      hasAfterimage = true;
      if (p.warmupFrames > maxGhosts) maxGhosts = p.warmupFrames;
    } else {
      return null;
    }
  }

  if (hasShock && hasAfterimage) return null;
  if (barriersNeeded > MAX_BARRIERS) return null;
  if (hasShock) return { mode: EXEC_MODE.STRIDED_SHOCK, barriersNeeded, maxGhosts: 0 };
  if (hasAfterimage) return { mode: EXEC_MODE.CONTIGUOUS_AFTERIMAGE, barriersNeeded: 0, maxGhosts };
  return { mode: EXEC_MODE.STATELESS_STEAL, barriersNeeded: 0, maxGhosts: 0 };
}

// @section wait_workers_done | 有界等待工作线程完成并检查异常标志
function waitWorkersDone(pool) {
  const ctrl = pool.ctrl;
  const deadline = performance.now() + JOB_TIMEOUT_MS;
  while (true) {
    const pending = Atomics.load(ctrl, CTRL.PENDING);
    if (pending <= 0) break;
    if (pool.dead || Atomics.load(ctrl, CTRL.POOL_DEAD) !== 0) {
      pool.dead = true;
      Atomics.store(ctrl, CTRL.ERROR_FLAG, 1);
      wakeAllBarriers(ctrl);
      return false;
    }
    const rem = deadline - performance.now();
    if (rem <= 0) {
      pool.dead = true;
      _poolBroken = true;
      Atomics.store(ctrl, CTRL.ERROR_FLAG, 1);
      wakeAllBarriers(ctrl);
      return false;
    }
    Atomics.wait(ctrl, CTRL.PENDING, pending, Math.min(20, rem));
  }
  if (Atomics.load(ctrl, CTRL.POOL_DEAD) !== 0) {
    pool.dead = true;
    return false;
  }
  return Atomics.load(ctrl, CTRL.ERROR_FLAG) === 0 && !pool.dead;
}

// @section unpack_clip_results | 从共享内存还原独立帧缓冲与有序遥测
function unpackClipResults(arenaSab, frontBase, backBase, teleOffset, layers, totalSlots, frameBytes, targetFrames) {
  const L = layers.length;
  const teleF64 = new Float64Array(arenaSab, teleOffset, L * totalSlots * TELE_STRIDE);
  const arenaU8 = new Uint8Array(arenaSab);
  const slotFrames = new Array(totalSlots);
  const telemetry = [];

  for (let slot = 0; slot < totalSlots; slot++) {
    let anyActive = false;
    let anyBack = false;
    for (let li = 0; li < L; li++) {
      const base = (li * totalSlots + slot) * TELE_STRIDE;
      if ((teleF64[base] | 0) & 1) anyActive = true;
      if (teleF64[base + 15] === 1) anyBack = true;
    }
    const front = new Uint8ClampedArray(frameBytes);
    if (anyActive) {
      const fOff = frontBase + slot * frameBytes;
      front.set(arenaU8.subarray(fOff, fOff + frameBytes));
    }

    const back = new Uint8ClampedArray(frameBytes);
    if (anyBack) {
      const bOff = backBase + slot * frameBytes;
      back.set(arenaU8.subarray(bOff, bOff + frameBytes));
    }
    slotFrames[slot] = { front, back };
  }

  for (let li = 0; li < L; li++) {
    const layerId = layers[li].id;
    const layerBase = li * totalSlots * TELE_STRIDE;
    for (let slot = 0; slot < totalSlots; slot++) {
      const base = layerBase + slot * TELE_STRIDE;
      const flags = teleF64[base] | 0;
      if ((flags & 1) === 0) continue;
      const f = targetFrames ? targetFrames[slot] : slot;
      const obj = { layerId, frame: f };
      for (let k = 0; k < 14; k++) {
        if (flags & (1 << (k + 1))) obj[TELE_KEYS[k]] = teleF64[base + 1 + k];
      }
      telemetry.push(obj);
    }
  }

  return { slotFrames, telemetry };
}

// @section dispatch_clip_internal | 统一调度全片或稀疏帧同步并行渲染任务
function dispatchClipInternal(project, registry, layers, W, H, N, fps, isSparse, uniqueSorted) {
  if (_dispatching) return null;
  const totalSlots = isSparse ? uniqueSorted.length : N;
  if (totalSlots < MIN_PARALLEL_FRAMES) return null;
  if (isSparse && totalSlots > MAX_TARGET_FRAMES) return null;
  if (W * H * totalSlots * layers.length < MIN_PIXEL_FRAME_WORK) return null;

  const L = layers.length;
  const frameBytes = W * H * 4;
  const frontBackBytes = totalSlots * frameBytes * 2;
  if (!Number.isSafeInteger(frameBytes) || !Number.isSafeInteger(frontBackBytes) || frontBackBytes > ARENA_BYTES) {
    return null;
  }

  const pool = ensureWorkerPool();
  if (!pool) return null;

  const customPalettes = extractProjectCustomPalettes(project, layers, registry);
  if (customPalettes === null) return null;

  const cacheEntry = getOrCacheProject(project, layers, registry, customPalettes);
  if (!cacheEntry) return null;

  const execInfo = classifyExecMode(cacheEntry.cachedEntry.preps);
  if (!execInfo) return null;

  const frontBase = 0;
  const backBase = totalSlots * frameBytes;
  const teleOffset = align8(frontBackBytes);
  const teleBytes = L * totalSlots * TELE_STRIDE * 8;
  const p1Offset = align8(teleOffset + teleBytes);
  const p1Bytes = execInfo.mode === EXEC_MODE.STRIDED_SHOCK ? (L * N * 4 * 8) : 0;
  const totalArenaNeeded = p1Offset + p1Bytes;
  if (!Number.isSafeInteger(totalArenaNeeded) || totalArenaNeeded > ARENA_BYTES) {
    return null;
  }

  const maxThreads = pool.workerCount + 1;
  let numShards = Math.min(maxThreads, totalSlots);
  if (execInfo.mode === EXEC_MODE.CONTIGUOUS_AFTERIMAGE) {
    const minChunk = Math.max(6, execInfo.maxGhosts * 2 + 2);
    numShards = Math.min(4, numShards, Math.max(1, Math.floor(totalSlots / minChunk)));
  }
  if (numShards < 2) return null;
  const activeWorkers = numShards - 1;

  const ctrl = pool.ctrl;
  let needsPayload = cacheEntry.poolId !== pool.poolId;
  if (needsPayload) {
    cacheEntry.workerLastEpoch.fill(0);
    cacheEntry.poolId = pool.poolId;
  } else {
    for (let w = 0; w < activeWorkers; w++) {
      const last = cacheEntry.workerLastEpoch[w];
      if (last <= 0 || (pool.workerEpoch[w] - last) >= WORKER_LRU_SAFE_WINDOW) {
        needsPayload = true;
        break;
      }
    }
  }
  let sendPayloadLen = 0;
  if (needsPayload) {
    Buffer.from(pool.payloadSab, 0, cacheEntry.payloadBytes).write(cacheEntry.payloadJson, 0, "utf8");
    sendPayloadLen = cacheEntry.payloadBytes;
  }

  _dispatching = true;
  try {
    Atomics.store(ctrl, CTRL.ERROR_FLAG, 0);
    Atomics.store(ctrl, CTRL.CMD, isSparse ? CMD.FRAMES_SLICE : CMD.CLIP_SLICE);
    Atomics.store(ctrl, CTRL.ACTIVE_WORKERS, activeWorkers);
    Atomics.store(ctrl, CTRL.PENDING, activeWorkers);
    Atomics.store(ctrl, CTRL.PROJECT_ID, cacheEntry.projectId);
    Atomics.store(ctrl, CTRL.PAYLOAD_LEN, sendPayloadLen);
    Atomics.store(ctrl, CTRL.WIDTH, W);
    Atomics.store(ctrl, CTRL.HEIGHT, H);
    Atomics.store(ctrl, CTRL.FRAME_COUNT, N);
    Atomics.store(ctrl, CTRL.NUM_SHARDS, numShards);
    Atomics.store(ctrl, CTRL.NUM_LAYERS, L);
    Atomics.store(ctrl, CTRL.TARGET_COUNT, totalSlots);
    Atomics.store(ctrl, CTRL.QUEUE_CURSOR, 0);
    Atomics.store(ctrl, CTRL.OUT_OFFSET, frontBase);
    Atomics.store(ctrl, CTRL.TELE_OFFSET, teleOffset);
    Atomics.store(ctrl, CTRL.P1_OFFSET, p1Offset);
    Atomics.store(ctrl, CTRL.EXEC_MODE, execInfo.mode);
    Atomics.store(ctrl, CTRL.MAX_TARGET_FRAME, isSparse ? uniqueSorted[totalSlots - 1] : (N - 1));

    for (let b = 0; b < execInfo.barriersNeeded; b++) {
      Atomics.store(ctrl, CTRL.BARRIER_BASE + b, 0);
    }

    if (execInfo.mode === EXEC_MODE.CONTIGUOUS_AFTERIMAGE) {
      const baseChunk = Math.floor(totalSlots / numShards);
      const rem = totalSlots % numShards;
      let cursor = 0;
      for (let s = 0; s < numShards; s++) {
        const len = baseChunk + (s < rem ? 1 : 0);
        Atomics.store(ctrl, CTRL.SHARD_START_BASE + s, cursor);
        Atomics.store(ctrl, CTRL.SHARD_END_BASE + s, cursor + len);
        cursor += len;
      }
    }

    if (isSparse) {
      for (let i = 0; i < totalSlots; i++) {
        Atomics.store(ctrl, CTRL.TARGET_BASE + i, uniqueSorted[i]);
      }
    }

    notifyWorkers(ctrl, activeWorkers);

    // Main thread participates as shard 0
    try {
      executeClipOrFramesShard(0, ctrl, pool.arenaSab, cacheEntry.cachedEntry, isSparse);
    } catch {
      Atomics.store(ctrl, CTRL.ERROR_FLAG, 1);
      wakeAllBarriers(ctrl);
    }

    const ok = waitWorkersDone(pool);
    for (let w = 0; w < activeWorkers; w++) {
      pool.workerEpoch[w] += 1;
    }
    if (!ok) {
      cacheEntry.workerLastEpoch.fill(0);
      return null;
    }

    cacheEntry.poolId = pool.poolId;
    for (let w = 0; w < activeWorkers; w++) {
      cacheEntry.workerLastEpoch[w] = pool.workerEpoch[w];
    }

    return unpackClipResults(
      pool.arenaSab, frontBase, backBase, teleOffset, layers, totalSlots, frameBytes, isSparse ? uniqueSorted : null
    );
  } finally {
    _dispatching = false;
  }
}

// @section render_clip_parallel | 全片同步并行渲染钩子与安全回退
export function renderClipParallel(project, registry, layers, W, H, N, fps) {
  const res = dispatchClipInternal(project, registry, layers, W, H, N, fps, false, null);
  if (!res) return null;
  return {
    width: W,
    height: H,
    frameCount: N,
    fps,
    frames: res.slotFrames,
    telemetry: res.telemetry
  };
}

// @section render_clip_frames_parallel | 稀疏帧子集同步并行渲染钩子实现
export function renderClipFramesParallel(project, registry, layers, W, H, N, fps, normalized, uniqueSorted) {
  const res = dispatchClipInternal(project, registry, layers, W, H, N, fps, true, uniqueSorted);
  if (!res) return null;

  const byFrame = new Map();
  for (let i = 0; i < uniqueSorted.length; i++) {
    byFrame.set(uniqueSorted[i], res.slotFrames[i]);
  }
  const used = new Set();
  const frames = normalized.map(f => {
    const slot = byFrame.get(f);
    if (!used.has(f)) {
      used.add(f);
      return slot;
    }
    return { front: slot.front.slice(), back: slot.back.slice() };
  });

  return {
    width: W,
    height: H,
    frameCount: N,
    fps,
    frameIndices: normalized,
    frames,
    telemetry: res.telemetry
  };
}

// @section dispatch_batch_sync | 跨核原子窃取同步批处理直读调度器
export function dispatchBatchSync(batchKind, items, opts = {}, order = null, onMainBeforeSteal = null, unpacker = null) {
  if (_dispatching || !Array.isArray(items) || items.length < 2) return null;
  if (!isStrictlySerializable(items) || !isStrictlySerializable(opts) || !isStrictlySerializable(order)) {
    return null;
  }
  const pool = ensureWorkerPool();
  if (!pool) return null;

  const batchObj = { items, order, opts };
  let payloadJson;
  try {
    payloadJson = JSON.stringify(batchObj);
  } catch {
    return null;
  }
  const payloadBytes = Buffer.byteLength(payloadJson, "utf8");
  if (payloadBytes > PAYLOAD_BYTES) return null;

  const total = items.length;
  const headerBytes = align8(total * 16);
  if (!Number.isSafeInteger(headerBytes) || headerBytes >= ARENA_BYTES) return null;

  const maxThreads = pool.workerCount + 1;
  const activeWorkers = Math.min(pool.workerCount, onMainBeforeSteal ? total : Math.max(1, total - 1));
  if (activeWorkers <= 0) return null;

  const ctrl = pool.ctrl;
  Buffer.from(pool.payloadSab, 0, payloadBytes).write(payloadJson, 0, "utf8");

  _dispatching = true;
  try {
    Atomics.store(ctrl, CTRL.ERROR_FLAG, 0);
    Atomics.store(ctrl, CTRL.CMD, CMD.BATCH_SYNC);
    Atomics.store(ctrl, CTRL.ACTIVE_WORKERS, activeWorkers);
    Atomics.store(ctrl, CTRL.PENDING, activeWorkers);
    Atomics.store(ctrl, CTRL.PAYLOAD_LEN, payloadBytes);
    Atomics.store(ctrl, CTRL.BATCH_KIND, batchKind);
    Atomics.store(ctrl, CTRL.BATCH_COUNT, total);
    Atomics.store(ctrl, CTRL.QUEUE_CURSOR, 0);
    Atomics.store(ctrl, CTRL.RES_WRITE_OFF, headerBytes);

    notifyWorkers(ctrl, activeWorkers);

    try {
      if (typeof onMainBeforeSteal === "function") onMainBeforeSteal();
      if (maxThreads > 1) {
        executeBatchQueue(ctrl, pool.payloadSab, pool.arenaSab, JSON.parse(payloadJson));
      }
    } catch {
      Atomics.store(ctrl, CTRL.ERROR_FLAG, 1);
    }

    const ok = waitWorkersDone(pool);
    if (!ok) return null;

    const headerI32 = new Int32Array(pool.arenaSab, 0, total * 4);
    const arenaU8 = new Uint8Array(pool.arenaSab);
    const results = new Array(total);
    for (let i = 0; i < total; i++) {
      const hBase = i * 4;
      const metaOff = headerI32[hBase];
      const metaLen = headerI32[hBase + 1];
      const binOff = headerI32[hBase + 2];
      const binLen = headerI32[hBase + 3];
      const meta = JSON.parse(Buffer.from(pool.arenaSab, metaOff, metaLen).toString("utf8"));
      if (typeof unpacker === "function") {
        results[i] = unpacker(meta, pool.arenaSab, arenaU8, binOff, binLen, i);
      } else {
        const bin = binLen > 0 ? Buffer.from(arenaU8.subarray(binOff, binOff + binLen)) : Buffer.alloc(0);
        results[i] = { meta, bin };
      }
    }
    return results;
  } finally {
    _dispatching = false;
  }
}

export { BATCH_KIND };
