#!/usr/bin/env node
/**
 * Compiles scripts/wasm-src/audio.c into a self-contained browser+Node ESM module
 * at vfx-studio/sdk/audio/wasm-audio.js (zero node:* imports, embedded base64 WASM).
 *
 * Usage:
 *   node scripts/build-wasm-audio.mjs
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPTS_DIR, "..");
const SRC_PATH = path.join(SCRIPTS_DIR, "wasm-src", "audio.c");
const OUT_PATH = path.join(REPO_ROOT, "vfx-studio", "sdk", "audio", "wasm-audio.js");

// @section compile_wasm_audio | 编译音频核心源码为精简字节码
function compileWasmAudio(srcPath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vfx-wasm-audio-"));
  const wasmPath = path.join(tmpDir, "audio.wasm");
  try {
    const args = [
      "cc",
      "-target", "wasm32-freestanding",
      "-O3",
      "-msimd128",
      "-nostdlib",
      "-Wall",
      "-Wextra",
      "-Wl,--no-entry",
      "-Wl,--export-dynamic",
      "-Wl,--strip-all",
      "-Wl,-z,stack-size=65536",
      srcPath,
      "-o", wasmPath
    ];
    const res = spawnSync("zig", args, { encoding: "utf8" });
    if (res.status !== 0) {
      throw new Error(`zig cc failed (status ${res.status}):\n${res.stderr || res.stdout}`);
    }
    if (res.stderr && res.stderr.trim()) {
      console.warn(res.stderr.trim());
    }
    return fs.readFileSync(wasmPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// @section render_wasm_audio_module | 生成零依赖自包含音频包装模块
function renderWasmAudioModule(wasmBytes) {
  const b64 = wasmBytes.toString("base64");
  return `/**
 * Auto-generated WebAssembly SIMD128 Audio DSP Kernel + Zero-Copy Arena Wrapper.
 * Built from scripts/wasm-src/audio.c via scripts/build-wasm-audio.mjs (${wasmBytes.length} bytes .wasm).
 * Browser & Node compatible: ZERO node:* imports, safe pure-JS fallback, respects VFX_NO_WASM=1.
 */

const WASM_B64 = "${b64}";
export const WASM_BYTE_LENGTH = ${wasmBytes.length};

const ALIGN = 64;
const ARENA_SLOTS = 24;
const SLOT_COUNT = 30;
const MIN_SLOT_STRIDE = 131072; // 2.97s @ 44100 Hz (512KB/slot)
const MAX_ARENA_LEN = 0x01000000;
const MAX_WASM_BYTES = 0x7FFF0000;
const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;
const MAX_EARLY_TAP = 0x3FFFFFFF;
const PTS_MAX = 4096;

// Fixed LUT & control layout sizes (in bytes, 64-byte aligned)
const TANH_LUT_BYTES = 4096 * 4;
const SIN_LUT_BYTES = 4096 * 4;
const HASH1_LUT_BYTES = 4096 * 8;
const POW_LUT_BYTES = 2056 * 8; // 2050 doubles, padded to 64B
const COMB_BYTES = 4 * 2048 * 4;
const STATE_BYTES = 16 * 8;
const STATS_BYTES = 16 * 8;
const PEAKS_BYTES = 1024 * 4;
const PTS_BYTES = 4 * PTS_MAX * 8;

let _exports = null;
let _memory = null;
let _memBuf = null;
let _f32 = null;
let _f64 = null;
let _i16 = null;
let _u8 = null;

let _tanhOff = 0;
let _sinOff = 0;
let _hash1Off = 0;
let _pow072Off = 0;
let _pow082Off = 0;
let _combOff = 0;
let _stateOff = 0;
let _statsOff = 0;
let _peaksOff = 0;
let _ptsOff = 0;
let _arenaOff = 0;

let _slotStride = 0;
let _arenaPinCount = 0;
let _lutsBound = false;
let _cachedLoopRef = null;
let _cachedLoopLen = 0;

// @section align_up | 按字节边界向上对齐内存偏移量
function alignUp(v, align = ALIGN) {
  return Math.ceil(v / align) * align;
}

// @section decode_base64_bytes | 跨平台解码内嵌音频字节码数组
function decodeBase64(str) {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(str, "base64");
  }
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// @section refresh_wasm_views | 扩容后刷新线性内存全部数组视图
function refreshViews() {
  _memBuf = _memory.buffer;
  _f32 = new Float32Array(_memBuf);
  _f64 = new Float64Array(_memBuf);
  _i16 = new Int16Array(_memBuf);
  _u8 = new Uint8Array(_memBuf);
}

// @section grow_memory_to | 按需安全扩展线性内存并刷新视图
function growMemoryTo(minBytes) {
  if (!Number.isSafeInteger(minBytes) || minBytes < 0 || minBytes > MAX_WASM_BYTES) return false;
  const curBytes = _memory.buffer.byteLength;
  if (minBytes <= curBytes) return true;
  const needPages = Math.ceil((minBytes - curBytes) / 65536);
  try {
    _memory.grow(needPages);
    refreshViews();
    return true;
  } catch {
    return false;
  }
}

// @section init_wasm_audio | 同步实例化音频模块并布置查找表
function initWasmAudio() {
  if (typeof process !== "undefined" && process.env?.VFX_NO_WASM === "1") return false;
  if (typeof WebAssembly !== "object" || typeof WebAssembly.Module !== "function") return false;
  try {
    const bytes = decodeBase64(WASM_B64);
    const mod = new WebAssembly.Module(bytes);
    const inst = new WebAssembly.Instance(mod);
    _exports = inst.exports;
    _memory = _exports.memory;
    const base = alignUp(_exports.heap_base());
    let off = base;
    _tanhOff = off; off += TANH_LUT_BYTES;
    _sinOff = off; off += SIN_LUT_BYTES;
    _hash1Off = off; off += HASH1_LUT_BYTES;
    _pow072Off = off; off += POW_LUT_BYTES;
    _pow082Off = off; off += POW_LUT_BYTES;
    _combOff = off; off += COMB_BYTES;
    _stateOff = off; off += STATE_BYTES;
    _statsOff = off; off += STATS_BYTES;
    _peaksOff = off; off += PEAKS_BYTES;
    _ptsOff = off; off += PTS_BYTES;
    _arenaOff = alignUp(off);
    if (!growMemoryTo(_arenaOff)) {
      _exports = null;
      _memory = null;
      return false;
    }
    refreshViews();
    _exports.set_luts(
      _tanhOff, _sinOff, _hash1Off, _pow072Off, _pow082Off,
      _combOff, _stateOff, _statsOff
    );
    return true;
  } catch {
    _exports = null;
    _memory = null;
    return false;
  }
}

export const HAS_WASM_AUDIO = initWasmAudio();

// @section bind_audio_luts | 一次性拷贝精确查找表至线性内存
export function bindAudioLuts(tanhLut, sinLut, hash1Lut, pow072Lut, pow082Lut) {
  if (!HAS_WASM_AUDIO || _lutsBound) return;
  _f32.set(tanhLut, _tanhOff >>> 2);
  _f32.set(sinLut, _sinOff >>> 2);
  _f64.set(hash1Lut, _hash1Off >>> 3);
  _f64.set(pow072Lut, _pow072Off >>> 3);
  _f64.set(pow082Lut, _pow082Off >>> 3);
  _lutsBound = true;
}

// @section pin_wasm_arena | 锁定内存槽位防止重入扩容失效
export function pinWasmArena(len) {
  if (!HAS_WASM_AUDIO) return false;
  if (!Number.isSafeInteger(len) || len < 0 || len > MAX_ARENA_LEN) return false;
  if (_arenaPinCount === 0) {
    if (!ensureWasmArena(len)) return false;
  } else if (len > _slotStride) {
    return false;
  }
  _arenaPinCount++;
  return true;
}

// @section unpin_wasm_arena | 释放当前内存槽位锁定计数
export function unpinWasmArena() {
  if (_arenaPinCount > 0) _arenaPinCount--;
}

// @section ensure_wasm_arena | 确保线性内存槽位容量覆盖目标长度
export function ensureWasmArena(minLen) {
  if (!HAS_WASM_AUDIO) return false;
  if (!Number.isSafeInteger(minLen) || minLen < 0 || minLen > MAX_ARENA_LEN) return false;
  const need = minLen > MIN_SLOT_STRIDE ? alignUp(minLen, 64) : MIN_SLOT_STRIDE;
  if (need <= _slotStride) return true;
  if (_arenaPinCount > 0) return false;
  const totalBytes = _arenaOff + SLOT_COUNT * need * 4;
  if (!Number.isSafeInteger(totalBytes) || totalBytes > MAX_WASM_BYTES) return false;
  if (!growMemoryTo(totalBytes)) return false;
  _slotStride = need;
  _cachedLoopRef = null;
  _cachedLoopLen = 0;
  return true;
}

// @section get_wasm_scratch_f32 | 获取线性内存零拷贝临时浮点槽位
export function getWasmScratchF32(slot, len, zero = false) {
  if (!HAS_WASM_AUDIO) return null;
  if (!Number.isInteger(slot) || slot < 0 || slot >= ARENA_SLOTS) return null;
  if (!Number.isInteger(len) || len < 0 || !ensureWasmArena(len) || len > _slotStride) return null;
  const f32Start = (_arenaOff >>> 2) + slot * _slotStride;
  const view = _f32.subarray(f32Start, f32Start + len);
  if (zero) view.fill(0);
  return view;
}

// @section slot_byte_offset | 计算指定槽位在线性内存字节偏移
function slotByteOff(slot) {
  return _arenaOff + slot * _slotStride * 4;
}

// @section wasm_ptr_or_stage | 返回零拷贝指针或暂存外部数组
function ptrOrStage(arr, stageSlot, s0, s1, copyIn) {
  if (arr.buffer === _memBuf) return arr.byteOffset;
  const off = slotByteOff(stageSlot);
  if (copyIn && s0 < s1) {
    _f32.set(arr.subarray(s0, s1), (off >>> 2) + s0);
  }
  if (stageSlot === 26 || stageSlot === 27) { _cachedLoopRef = null; _cachedLoopLen = 0; }
  return off;
}

// @section copy_out_if_staged | 将暂存区处理结果写回外部数组
function copyOutIfStaged(arr, ptr, s0, s1) {
  if (arr.buffer === _memBuf || s0 >= s1) return;
  const fOff = ptr >>> 2;
  arr.set(_f32.subarray(fOff + s0, fOff + s1), s0);
}

// @section valid_range | 校验样本索引范围合法且在边界内
function validRange(s0, s1, len) {
  return Number.isInteger(s0) && Number.isInteger(s1) && s0 >= 0 && s0 <= s1 && s1 <= len;
}

// @section is_int32 | 校验数值在有符号三十二位整数范围内
function isInt32(v) {
  return Number.isInteger(v) && v >= INT32_MIN && v <= INT32_MAX;
}

// @section valid_early_taps | 校验早期反射六路抽头延迟参数合法性
function validEarlyTaps(tL0, tL1, tL2, tR0, tR1, tR2) {
  return (
    Number.isInteger(tL0) && tL0 >= 0 && tL0 <= MAX_EARLY_TAP &&
    Number.isInteger(tL1) && tL1 >= tL0 && tL1 <= MAX_EARLY_TAP &&
    Number.isInteger(tL2) && tL2 >= tL1 && tL2 <= MAX_EARLY_TAP &&
    Number.isInteger(tR0) && tR0 >= 0 && tR0 <= MAX_EARLY_TAP &&
    Number.isInteger(tR1) && tR1 >= tR0 && tR1 <= MAX_EARLY_TAP &&
    Number.isInteger(tR2) && tR2 >= tR1 && tR2 >= tL2 && tR2 <= MAX_EARLY_TAP
  );
}

// @section views_overlap | 检测两个类型化数组视图是否存在重叠
function viewsOverlap(a, b) {
  if (a === b) return true;
  if (a.buffer !== b.buffer) return false;
  return a.byteOffset < b.byteOffset + b.byteLength && b.byteOffset < a.byteOffset + a.byteLength;
}

// @section force_stage | 强制拷贝输入切片至非别名暂存槽位
function forceStage(arr, stageSlot, s0, s1) {
  const off = slotByteOff(stageSlot);
  if (s0 < s1) _f32.set(arr.subarray(s0, s1), (off >>> 2) + s0);
  if (stageSlot === 26 || stageSlot === 27) { _cachedLoopRef = null; _cachedLoopLen = 0; }
  return off;
}

// @section wasm_early_space_dc_block | 融合早期反射空间直流阻断与峰值扫描
export function wasmEarlySpaceAndDcBlock(srcL, srcR, dstL, dstR, s0, s1, wetGain, tL0, tL1, tL2, tR0, tR1, tR2, b0, b1, b2, a1, a2) {
  const minLen = Math.min(srcL.length, srcR.length, dstL.length, dstR.length);
  if (!HAS_WASM_AUDIO || !_lutsBound || !validRange(s0, s1, minLen)) return -1;
  if (!validEarlyTaps(tL0, tL1, tL2, tR0, tR1, tR2)) return -1;
  if (s0 === s1) return 0;
  if (!ensureWasmArena(s1)) return -1;
  const alias = viewsOverlap(srcL, dstL) || viewsOverlap(srcR, dstR) || viewsOverlap(srcL, dstR) || viewsOverlap(srcR, dstL);
  const pSrcL = alias ? forceStage(srcL, 24, s0, s1) : ptrOrStage(srcL, 24, s0, s1, true);
  const pSrcR = alias ? forceStage(srcR, 25, s0, s1) : ptrOrStage(srcR, 25, s0, s1, true);
  const pDstL = ptrOrStage(dstL, 28, s0, s1, false);
  const pDstR = ptrOrStage(dstR, 29, s0, s1, false);
  const peak = _exports.early_space_dc_block_f32(
    pSrcL, pSrcR, pDstL, pDstR, s0, s1, wetGain,
    tL0, tL1, tL2, tR0, tR1, tR2, b0, b1, b2, a1, a2
  );
  copyOutIfStaged(dstL, pDstL, s0, s1);
  copyOutIfStaged(dstR, pDstR, s0, s1);
  return peak;
}

// @section wasm_early_space_and_limit | 单次零外拷融合早期反射与母带限幅
export function wasmEarlySpaceAndMasterLimit(
  srcL, srcR, dstL, dstR, n, dry0, dryEnd, wetGain,
  tL0, tL1, tL2, tR0, tR1, tR2, b0, b1, b2, a1, a2,
  ceil, envHop, envFrames, peaksBars
) {
  const minLen = Math.min(srcL.length, srcR.length, dstL.length, dstR.length);
  if (!HAS_WASM_AUDIO || !_lutsBound || !Number.isInteger(n) || n < 0 || n > minLen || !validRange(dry0, dryEnd, n)) return null;
  if (!validEarlyTaps(tL0, tL1, tL2, tR0, tR1, tR2)) return null;
  if (!Number.isInteger(envHop) || envHop <= 0 || !Number.isInteger(envFrames) || envFrames < 1) return null;
  if (!Number.isInteger(peaksBars) || peaksBars < 0 || peaksBars > 1024) return null;
  if (n === 0) {
    return {
      envArr: new Float32Array(envFrames),
      envPeak: 1e-6,
      peaks: peaksBars > 0 ? new Float32Array(peaksBars) : null
    };
  }
  if (!ensureWasmArena(n) || envFrames > _slotStride) return null;
  const pSrcL = ptrOrStage(srcL, 24, dry0, dryEnd, true);
  const pSrcR = ptrOrStage(srcR, 25, dry0, dryEnd, true);
  const pMidL = slotByteOff(28);
  const pMidR = slotByteOff(29);
  const peak = _exports.early_space_dc_block_f32(
    pSrcL, pSrcR, pMidL, pMidR, dry0, dryEnd, wetGain,
    tL0, tL1, tL2, tR0, tR1, tR2, b0, b1, b2, a1, a2
  );
  const pEnv = slotByteOff(26);
  _cachedLoopRef = null; _cachedLoopLen = 0;
  const envPeak = _exports.master_limit_pass2_f32(
    pMidL, pMidR, n, peak, ceil, dry0, dryEnd,
    1, envHop, pEnv, envFrames,
    peaksBars > 0 ? 1 : 0, peaksBars, _peaksOff
  );
  const fL = pMidL >>> 2, fR = pMidR >>> 2;
  dstL.set(_f32.subarray(fL + dry0, fL + dryEnd), dry0);
  dstR.set(_f32.subarray(fR + dry0, fR + dryEnd), dry0);
  const envArr = new Float32Array(envFrames);
  const fEnv = pEnv >>> 2;
  envArr.set(_f32.subarray(fEnv, fEnv + envFrames));
  let peaks = null;
  if (peaksBars > 0) {
    peaks = new Float32Array(peaksBars);
    const fPk = _peaksOff >>> 2;
    peaks.set(_f32.subarray(fPk, fPk + peaksBars));
  }
  return { envArr, envPeak, peaks };
}

// @section wasm_master_limit_dc_scan | 执行母带直流阻断与安全峰值扫描
export function wasmMasterLimitDcScan(L, R, n) {
  if (!HAS_WASM_AUDIO || !_lutsBound || !Number.isInteger(n) || n < 0 || n > L.length || n > R.length) return -1;
  if (n === 0) return 0;
  if (!ensureWasmArena(n)) return -1;
  const pL = ptrOrStage(L, 24, 0, n, true);
  const pR = ptrOrStage(R, 25, 0, n, true);
  const peak = _exports.master_limit_dc_scan_f32(pL, pR, n);
  copyOutIfStaged(L, pL, 0, n);
  copyOutIfStaged(R, pR, 0, n);
  return peak;
}

// @section wasm_master_limit_pass2 | 向量化九次多项式软限幅与统计融合
export function wasmMasterLimitPass2(L, R, n, peak, ceil, act0, act1, wantEnv, envHop, envArr, envFrames, wantPeaks, peaksBars, peaks) {
  if (!HAS_WASM_AUDIO || !_lutsBound || !Number.isInteger(n) || n < 0 || n > L.length || n > R.length || !validRange(act0, act1, n)) return null;
  if (wantEnv && (!Number.isInteger(envHop) || envHop <= 0 || !Number.isInteger(envFrames) || envFrames < 1 || (envArr && envArr.length < envFrames))) return null;
  if (wantPeaks && (!Number.isInteger(peaksBars) || peaksBars < 1 || peaksBars > 1024 || (peaks && peaks.length < peaksBars))) return null;
  if (n === 0) {
    if (wantEnv && envArr) envArr.fill(0, 0, envFrames);
    if (wantPeaks && peaks) peaks.fill(0, 0, peaksBars);
    return 1e-6;
  }
  if (!ensureWasmArena(n)) return null;
  if (wantEnv && envFrames > _slotStride) return null;
  const pL = ptrOrStage(L, 24, act0, act1, true);
  const pR = ptrOrStage(R, 25, act0, act1, true);
  const pEnv = wantEnv ? slotByteOff(26) : 0;
  if (wantEnv) { _cachedLoopRef = null; _cachedLoopLen = 0; }
  const envPeak = _exports.master_limit_pass2_f32(
    pL, pR, n, peak, ceil, act0, act1,
    wantEnv ? 1 : 0, envHop, pEnv, envFrames,
    wantPeaks ? 1 : 0, peaksBars, _peaksOff
  );
  copyOutIfStaged(L, pL, act0, act1);
  copyOutIfStaged(R, pR, act0, act1);
  if (wantEnv && envArr) {
    const fEnv = pEnv >>> 2;
    envArr.set(_f32.subarray(fEnv, fEnv + envFrames));
  }
  if (wantPeaks && peaks) {
    const fPk = _peaksOff >>> 2;
    peaks.set(_f32.subarray(fPk, fPk + peaksBars));
  }
  return envPeak;
}

// @section wasm_mix_and_limit_dry_subboost | 单次融合干声低频混音与母带限幅
export function wasmMixDrySubBoostAndLimit(dryL, dryR, busL, busR, outL, outR, n, wet0, wet1, comp, hasBus, aLp, bLp, ceil, peaksBars) {
  if (!HAS_WASM_AUDIO || !_lutsBound || !Number.isInteger(n) || n < 0 || !validRange(wet0, wet1, n)) return null;
  if (wet1 > dryL.length || wet1 > dryR.length || wet1 > outL.length || wet1 > outR.length) return null;
  if (hasBus && (!busL || !busR || wet1 > busL.length || wet1 > busR.length)) return null;
  if (!Number.isInteger(peaksBars) || peaksBars < 0 || peaksBars > 1024) return null;
  if (n === 0) return peaksBars > 0 ? new Float32Array(peaksBars) : null;
  if (!ensureWasmArena(n)) return null;
  const pDryL = ptrOrStage(dryL, 24, wet0, wet1, true);
  const pDryR = ptrOrStage(dryR, 25, wet0, wet1, true);
  const pBusL = hasBus ? ptrOrStage(busL, 26, wet0, wet1, true) : 0;
  const pBusR = hasBus ? ptrOrStage(busR, 27, wet0, wet1, true) : 0;
  const pDstL = slotByteOff(28);
  const pDstR = slotByteOff(29);
  const peak = _exports.mix_dry_subboost_dc_stereo_f32(
    pDryL, pDryR, pBusL, pBusR, pDstL, pDstR,
    wet0, wet1, comp, hasBus ? 1 : 0, aLp, bLp
  );
  _exports.master_limit_pass2_f32(
    pDstL, pDstR, n, peak, ceil, wet0, wet1,
    0, 441, 0, 0,
    peaksBars > 0 ? 1 : 0, peaksBars, _peaksOff
  );
  const fL = pDstL >>> 2, fR = pDstR >>> 2;
  outL.set(_f32.subarray(fL + wet0, fL + wet1), wet0);
  outR.set(_f32.subarray(fR + wet0, fR + wet1), wet0);
  let peaks = null;
  if (peaksBars > 0) {
    peaks = new Float32Array(peaksBars);
    const fPk = _peaksOff >>> 2;
    peaks.set(_f32.subarray(fPk, fPk + peaksBars));
  }
  return peaks;
}

// @section wasm_mix_and_limit_sub_core_bus | 单次融合三路总线混音与母带限幅
export function wasmMixSubCoreBusAndLimit(subL, subR, coreL, coreR, busL, busR, outL, outR, n, wet0, wet1, comp, hasBus, ceil, peaksBars) {
  if (!HAS_WASM_AUDIO || !_lutsBound || !Number.isInteger(n) || n < 0 || !validRange(wet0, wet1, n)) return null;
  if (wet1 > subL.length || wet1 > subR.length || wet1 > coreL.length || wet1 > coreR.length || wet1 > outL.length || wet1 > outR.length) return null;
  if (hasBus && (!busL || !busR || wet1 > busL.length || wet1 > busR.length)) return null;
  if (!Number.isInteger(peaksBars) || peaksBars < 0 || peaksBars > 1024) return null;
  if (n === 0) return peaksBars > 0 ? new Float32Array(peaksBars) : null;
  if (!ensureWasmArena(n)) return null;
  const pSubL = ptrOrStage(subL, 24, wet0, wet1, true);
  const pSubR = ptrOrStage(subR, 25, wet0, wet1, true);
  let pCoreL, pCoreR;
  if (coreL.buffer === _memBuf && coreR.buffer === _memBuf) {
    pCoreL = coreL.byteOffset;
    pCoreR = coreR.byteOffset;
  } else {
    // Stage core into 26/27 only when bus is already in WASM or absent
    if (hasBus && (busL.buffer !== _memBuf || busR.buffer !== _memBuf)) return null;
    pCoreL = ptrOrStage(coreL, 26, wet0, wet1, true);
    pCoreR = ptrOrStage(coreR, 27, wet0, wet1, true);
  }
  const pBusL = hasBus ? ptrOrStage(busL, 26, wet0, wet1, true) : 0;
  const pBusR = hasBus ? ptrOrStage(busR, 27, wet0, wet1, true) : 0;
  const pDstL = slotByteOff(28);
  const pDstR = slotByteOff(29);
  const peak = _exports.mix_sub_core_bus_dc_stereo_f32(
    pSubL, pSubR, pCoreL, pCoreR, pBusL, pBusR, pDstL, pDstR,
    wet0, wet1, comp, hasBus ? 1 : 0
  );
  _exports.master_limit_pass2_f32(
    pDstL, pDstR, n, peak, ceil, wet0, wet1,
    0, 441, 0, 0,
    peaksBars > 0 ? 1 : 0, peaksBars, _peaksOff
  );
  const fL = pDstL >>> 2, fR = pDstR >>> 2;
  outL.set(_f32.subarray(fL + wet0, fL + wet1), wet0);
  outR.set(_f32.subarray(fR + wet0, fR + wet1), wet0);
  let peaks = null;
  if (peaksBars > 0) {
    peaks = new Float32Array(peaksBars);
    const fPk = _peaksOff >>> 2;
    peaks.set(_f32.subarray(fPk, fPk + peaksBars));
  }
  return peaks;
}

// @section wasm_crossover_split | 立体声双极点相位一致分频处理器
export function wasmCrossoverSplit(L, R, lowL, lowR, highL, highR, s0, s1, a, b) {
  const n = Math.min(L.length, R.length, lowL.length, lowR.length, highL.length, highR.length);
  if (!HAS_WASM_AUDIO || !_lutsBound || !validRange(s0, s1, n)) return false;
  if (s0 === s1) return true;
  if (!ensureWasmArena(s1)) return false;
  const pL = ptrOrStage(L, 24, s0, s1, true);
  const pR = ptrOrStage(R, 25, s0, s1, true);
  const pLowL = ptrOrStage(lowL, 26, s0, s1, false);
  const pLowR = ptrOrStage(lowR, 27, s0, s1, false);
  const pHighL = ptrOrStage(highL, 28, s0, s1, false);
  const pHighR = ptrOrStage(highR, 29, s0, s1, false);
  _exports.crossover_split_f32(pL, pR, pLowL, pLowR, pHighL, pHighR, s0, s1, a, b);
  copyOutIfStaged(lowL, pLowL, s0, s1);
  copyOutIfStaged(lowR, pLowR, s0, s1);
  copyOutIfStaged(highL, pHighL, s0, s1);
  copyOutIfStaged(highR, pHighR, s0, s1);
  return true;
}

// @section wasm_biquad_stereo | 调用 WASM 立体声双二阶滤波器
export function wasmBiquadStereo(L, R, dstL, dstR, s0, s1, b0, b1, b2, a1, a2) {
  const n = Math.min(L.length, R.length, dstL.length, dstR.length);
  if (!HAS_WASM_AUDIO || !_lutsBound || !validRange(s0, s1, n)) return false;
  if (s0 === s1) return true;
  if (!ensureWasmArena(s1)) return false;
  const inPlace = dstL === L && dstR === R;
  const pL = ptrOrStage(L, 24, s0, s1, true);
  const pR = ptrOrStage(R, 25, s0, s1, true);
  const pDstL = inPlace ? pL : ptrOrStage(dstL, 28, s0, s1, false);
  const pDstR = inPlace ? pR : ptrOrStage(dstR, 29, s0, s1, false);
  _exports.biquad_stereo_f32(pL, pR, pDstL, pDstR, s0, s1, b0, b1, b2, a1, a2);
  copyOutIfStaged(dstL, pDstL, s0, s1);
  copyOutIfStaged(dstR, pDstR, s0, s1);
  return true;
}

// @section wasm_biquad_mono | 调用 WASM 单声道双二阶滤波器
export function wasmBiquadMono(input, out, n, b0, b1, b2, a1, a2) {
  if (!HAS_WASM_AUDIO || !_lutsBound || !Number.isInteger(n) || n < 0 || n > input.length || n > out.length) return false;
  if (n === 0) return true;
  if (!ensureWasmArena(n)) return false;
  const inPlace = out === input;
  const pIn = ptrOrStage(input, 24, 0, n, true);
  const pOut = inPlace ? pIn : ptrOrStage(out, 28, 0, n, false);
  _exports.biquad_mono_f32(pIn, pOut, n, b0, b1, b2, a1, a2);
  copyOutIfStaged(out, pOut, 0, n);
  return true;
}

// @section wasm_comb_stereo | 调用 WASM 立体声梳状谐振器
export function wasmCombStereo(L, R, dstL, dstR, n, dL, dR, fb, wMix) {
  if (!HAS_WASM_AUDIO || !_lutsBound || !Number.isInteger(n) || n < 0 || n > L.length || n > R.length || n > dstL.length || n > dstR.length) return false;
  if (!Number.isInteger(dL) || dL < 1 || dL > 2048 || !Number.isInteger(dR) || dR < 1 || dR > 2048) return false;
  if (n === 0) return true;
  if (!ensureWasmArena(n)) return false;
  const inPlace = dstL === L && dstR === R;
  const pL = ptrOrStage(L, 24, 0, n, true);
  const pR = ptrOrStage(R, 25, 0, n, true);
  const pDstL = inPlace ? pL : ptrOrStage(dstL, 28, 0, n, false);
  const pDstR = inPlace ? pR : ptrOrStage(dstR, 29, 0, n, false);
  _exports.comb_stereo_f32(pL, pR, pDstL, pDstR, n, dL, dR, fb, wMix);
  copyOutIfStaged(dstL, pDstL, 0, n);
  copyOutIfStaged(dstR, pDstR, 0, n);
  return true;
}

// @section wasm_mix_stamp | 向量化立体声贴片混音与变调重采样
export function wasmMixStamp(dstL, dstR, srcL, srcR, dstLen, fullSrcLen, start, sStart, sEnd, gL, gR, pitch) {
  if (!HAS_WASM_AUDIO || !_lutsBound || !(pitch > 0) || !Number.isFinite(pitch) || !isInt32(start)) return false;
  if (!Number.isInteger(dstLen) || dstLen < 0 || dstLen > dstL.length || dstLen > dstR.length) return false;
  if (!Number.isInteger(fullSrcLen) || fullSrcLen < 0 || fullSrcLen > srcL.length || fullSrcLen > srcR.length) return false;
  if (!validRange(sStart, sEnd, fullSrcLen)) return false;
  if (sStart === sEnd || dstLen === 0 || fullSrcLen === 0) return true;
  if (viewsOverlap(dstL, srcL) || viewsOverlap(dstL, srcR) || viewsOverlap(dstR, srcL) || viewsOverlap(dstR, srcR)) return false;
  if (!ensureWasmArena(Math.max(dstLen, fullSrcLen))) return false;
  const d0 = Math.max(0, start + (pitch === 1 ? sStart : Math.floor((sStart > 0 ? sStart - 1 : 0) / pitch)));
  const d1 = Math.min(dstLen, start + (pitch === 1 ? sEnd : Math.ceil(sEnd / pitch) + 2));
  if (d0 >= d1) return true;
  const pDstL = ptrOrStage(dstL, 24, d0, d1, true);
  const pDstR = ptrOrStage(dstR, 25, d0, d1, true);
  const pSrcL = ptrOrStage(srcL, 28, sStart, sEnd, true);
  const pSrcR = ptrOrStage(srcR, 29, sStart, sEnd, true);
  _exports.mix_stamp_f32(pDstL, pDstR, pSrcL, pSrcR, dstLen, fullSrcLen, start, sStart, sEnd, gL, gR, pitch);
  copyOutIfStaged(dstL, pDstL, d0, d1);
  copyOutIfStaged(dstR, pDstR, d0, d1);
  return true;
}

// @section wasm_synth_layer_dry | 四条带向量化整层干声物理合成器
export function wasmSynthLayerDry(
  bL, bR, s0, s1,
  ptsT, ptsAdv, ptsPan, ptsErode, nPts,
  fps, invMaxAdv, t0Pts, rngA,
  fLo, fSpan, f2Lo, f2Span, invQ1, invQ2, matGain141, mixType, flags
) {
  const minLen = Math.min(bL.length, bR.length);
  if (!HAS_WASM_AUDIO || !_lutsBound || !validRange(s0, s1, minLen) || !Number.isInteger(nPts) || nPts <= 0 || nPts > PTS_MAX) return null;
  if (ptsT.length < nPts || ptsAdv.length < nPts || ptsPan.length < nPts || ptsErode.length < nPts) return null;
  if (!ensureWasmArena(s1)) return null;
  const dOff = _ptsOff >>> 3;
  _f64.set(ptsT.subarray(0, nPts), dOff);
  _f64.set(ptsAdv.subarray(0, nPts), dOff + PTS_MAX);
  _f64.set(ptsPan.subarray(0, nPts), dOff + PTS_MAX * 2);
  _f64.set(ptsErode.subarray(0, nPts), dOff + PTS_MAX * 3);
  const pL = ptrOrStage(bL, 24, s0, s1, true);
  const pR = ptrOrStage(bR, 25, s0, s1, true);
  _exports.synth_layer_dry_f32(
    pL, pR, s0, s1,
    _ptsOff, _ptsOff + PTS_MAX * 8, _ptsOff + PTS_MAX * 16, _ptsOff + PTS_MAX * 24,
    nPts, fps, invMaxAdv, t0Pts, rngA >>> 0,
    fLo, fSpan, f2Lo, f2Span, invQ1, invQ2, matGain141, mixType, flags
  );
  copyOutIfStaged(bL, pL, s0, s1);
  copyOutIfStaged(bR, pR, s0, s1);
  const st = _statsOff >>> 3;
  return [_f64[st] | 0, _f64[st + 1] | 0];
}

// @section wasm_duck_region | 调用 WASM 撞击前真空闪避包络
export function wasmDuckRegion(L, R, s0, s1, depth) {
  const minLen = Math.min(L.length, R.length);
  if (!HAS_WASM_AUDIO || !_lutsBound || !validRange(s0, s1, minLen)) return false;
  if (s0 === s1) return true;
  if (!ensureWasmArena(s1)) return false;
  const pL = ptrOrStage(L, 24, s0, s1, true);
  const pR = ptrOrStage(R, 25, s0, s1, true);
  _exports.duck_region_f32(pL, pR, s0, s1, depth);
  copyOutIfStaged(L, pL, s0, s1);
  copyOutIfStaged(R, pR, s0, s1);
  return true;
}

// @section wasm_add_chest_kick | 调用 WASM 重击胸腔低频瞬态合成
export function wasmAddChestKick(L, R, nBuf, s0, len, fStart, fEnd, gain, drive, pan, sr) {
  if (!HAS_WASM_AUDIO || !_lutsBound || !Number.isInteger(nBuf) || nBuf < 0 || nBuf > L.length || nBuf > R.length) return false;
  if (!isInt32(s0) || !isInt32(len) || len <= 0 || !Number.isFinite(sr) || sr <= 0) return false;
  const r0 = Math.max(0, s0), r1 = Math.min(nBuf, s0 + len);
  if (r0 >= r1) return true;
  if (!ensureWasmArena(nBuf)) return false;
  const pL = ptrOrStage(L, 24, r0, r1, true);
  const pR = ptrOrStage(R, 25, r0, r1, true);
  _exports.add_chest_kick_f32(pL, pR, nBuf, s0, len, fStart, fEnd, gain, drive, pan, sr);
  copyOutIfStaged(L, pL, r0, r1);
  copyOutIfStaged(R, pR, r0, r1);
  return true;
}

// @section wasm_add_sub_cannon | 调用 WASM 超低音冲击炮合成
export function wasmAddSubCannon(L, R, nBuf, s0, len, fStart, fEnd, gain, sr) {
  if (!HAS_WASM_AUDIO || !_lutsBound || !Number.isInteger(nBuf) || nBuf < 0 || nBuf > L.length || nBuf > R.length) return false;
  if (!isInt32(s0) || !isInt32(len) || len <= 0 || !Number.isFinite(sr) || sr <= 0) return false;
  const r0 = Math.max(0, s0), r1 = Math.min(nBuf, s0 + len);
  if (r0 >= r1) return true;
  if (!ensureWasmArena(nBuf)) return false;
  const pL = ptrOrStage(L, 24, r0, r1, true);
  const pR = ptrOrStage(R, 25, r0, r1, true);
  _exports.add_sub_cannon_f32(pL, pR, nBuf, s0, len, fStart, fEnd, gain, sr);
  copyOutIfStaged(L, pL, r0, r1);
  copyOutIfStaged(R, pR, r0, r1);
  return true;
}

// @section wasm_add_transient_crack | 调用 WASM 高频裂空瞬态合成
export function wasmAddTransientCrack(L, R, nBuf, s0, len, gain, seed, pan, sr) {
  if (!HAS_WASM_AUDIO || !_lutsBound || !Number.isInteger(nBuf) || nBuf < 0 || nBuf > L.length || nBuf > R.length) return false;
  if (!isInt32(s0) || !isInt32(len) || len <= 0 || !Number.isFinite(sr) || sr <= 0) return false;
  const r0 = Math.max(0, s0), r1 = Math.min(nBuf, s0 + len);
  if (r0 >= r1) return true;
  if (!ensureWasmArena(nBuf)) return false;
  const pL = ptrOrStage(L, 24, r0, r1, true);
  const pR = ptrOrStage(R, 25, r0, r1, true);
  _exports.add_transient_crack_f32(pL, pR, nBuf, s0, len, gain, seed >>> 0, pan, sr);
  copyOutIfStaged(L, pL, r0, r1);
  copyOutIfStaged(R, pR, r0, r1);
  return true;
}

// @section wasm_add_swept_whoosh | 调用 WASM 扫频带通破风声合成
export function wasmAddSweptWhoosh(L, R, nBuf, s0, len, safeF0, safeF1, Q, gain, pan0, pan1, seed, sr) {
  if (!HAS_WASM_AUDIO || !_lutsBound || !Number.isInteger(nBuf) || nBuf < 0 || nBuf > L.length || nBuf > R.length) return false;
  if (!isInt32(s0) || !isInt32(len) || len <= 0 || !Number.isFinite(sr) || sr <= 0 || !(safeF0 > 0) || !(safeF1 > 0)) return false;
  const r0 = Math.max(0, s0), r1 = Math.min(nBuf, s0 + len);
  if (r0 >= r1) return true;
  if (!ensureWasmArena(nBuf)) return false;
  const pL = ptrOrStage(L, 24, r0, r1, true);
  const pR = ptrOrStage(R, 25, r0, r1, true);
  _exports.add_swept_whoosh_f32(pL, pR, nBuf, s0, len, safeF0, safeF1, Q, gain, pan0, pan1, seed >>> 0, sr);
  copyOutIfStaged(L, pL, r0, r1);
  copyOutIfStaged(R, pR, r0, r1);
  return true;
}

// @section wasm_add_modal_ring | 多模态金属与晶体阻尼共振合成器
export function wasmAddModalRing(L, R, nBuf, s0, len, hz, ratios, gain, pan, decayBase, sr) {
  if (!HAS_WASM_AUDIO || !_lutsBound || !ratios || ratios.length > 8 || !Number.isInteger(nBuf) || nBuf < 0 || nBuf > L.length || nBuf > R.length) return false;
  if (!isInt32(s0) || !isInt32(len) || len <= 0 || !Number.isFinite(sr) || sr <= 0) return false;
  const r0 = Math.max(0, s0), r1 = Math.min(nBuf, s0 + len);
  if (r0 >= r1 || ratios.length === 0) return true;
  if (!ensureWasmArena(nBuf)) return false;
  const dOff = _stateOff >>> 3;
  for (let k = 0; k < ratios.length; k++) _f64[dOff + k] = ratios[k];
  const pL = ptrOrStage(L, 24, r0, r1, true);
  const pR = ptrOrStage(R, 25, r0, r1, true);
  _exports.add_modal_ring_f32(pL, pR, nBuf, s0, len, hz, _stateOff, ratios.length, gain, pan, decayBase, sr);
  copyOutIfStaged(L, pL, r0, r1);
  copyOutIfStaged(R, pR, r0, r1);
  return true;
}

// @section wasm_color_fire | 火元素垂直向量双二阶过载染色器
export function wasmColorFire(L, R, dstL, dstR, s0, s1, b0, b1, b2, a1, a2, drive, bias, biasTanh, dryKeep, wetScale) {
  const n = Math.min(L.length, R.length, dstL.length, dstR.length);
  if (!HAS_WASM_AUDIO || !_lutsBound || !validRange(s0, s1, n)) return false;
  if (s0 === s1) return true;
  if (!ensureWasmArena(s1)) return false;
  const inPlace = dstL === L && dstR === R;
  const pL = ptrOrStage(L, 24, s0, s1, true);
  const pR = ptrOrStage(R, 25, s0, s1, true);
  const pDstL = inPlace ? pL : ptrOrStage(dstL, 28, s0, s1, false);
  const pDstR = inPlace ? pR : ptrOrStage(dstR, 29, s0, s1, false);
  _exports.color_fire_f32(pL, pR, pDstL, pDstR, s0, s1, b0, b1, b2, a1, a2, drive, bias, biasTanh, dryKeep, wetScale);
  copyOutIfStaged(dstL, pDstL, s0, s1);
  copyOutIfStaged(dstR, pDstR, s0, s1);
  return true;
}

// @section wasm_color_ice | 冰元素双梳高架垂直向量染色器
export function wasmColorIce(L, R, dstL, dstR, s0, s1, fb1, w1, dry1, d1L, d1R, fb2, w2, dry2, d2L, d2R, b0, b1, b2, a1, a2, outBlend) {
  const n = Math.min(L.length, R.length, dstL.length, dstR.length);
  if (!HAS_WASM_AUDIO || !_lutsBound || !validRange(s0, s1, n)) return false;
  if (!Number.isInteger(d1L) || d1L < 1 || d1L > 2048 || !Number.isInteger(d1R) || d1R < 1 || d1R > 2048) return false;
  if (!Number.isInteger(d2L) || d2L < 1 || d2L > 2048 || !Number.isInteger(d2R) || d2R < 1 || d2R > 2048) return false;
  if (s0 === s1) return true;
  if (!ensureWasmArena(s1)) return false;
  const inPlace = dstL === L && dstR === R;
  const pL = ptrOrStage(L, 24, s0, s1, true);
  const pR = ptrOrStage(R, 25, s0, s1, true);
  const pDstL = inPlace ? pL : ptrOrStage(dstL, 28, s0, s1, false);
  const pDstR = inPlace ? pR : ptrOrStage(dstR, 29, s0, s1, false);
  _exports.color_ice_f32(pL, pR, pDstL, pDstR, s0, s1, fb1, w1, dry1, d1L, d1R, fb2, w2, dry2, d2L, d2R, b0, b1, b2, a1, a2, outBlend);
  copyOutIfStaged(dstL, pDstL, s0, s1);
  copyOutIfStaged(dstR, pDstR, s0, s1);
  return true;
}

// @section wasm_color_thunder | 雷元素垂直向量斩波过载染色器
export function wasmColorThunder(L, R, dstL, dstR, s0, s1, b0, b1, b2, a1, a2, drv, mix, oneMinusMix, amDepth, sr) {
  const n = Math.min(L.length, R.length, dstL.length, dstR.length);
  if (!HAS_WASM_AUDIO || !_lutsBound || !validRange(s0, s1, n) || !Number.isFinite(sr) || sr <= 0) return false;
  if (s0 === s1) return true;
  if (!ensureWasmArena(s1)) return false;
  const inPlace = dstL === L && dstR === R;
  const pL = ptrOrStage(L, 24, s0, s1, true);
  const pR = ptrOrStage(R, 25, s0, s1, true);
  const pDstL = inPlace ? pL : ptrOrStage(dstL, 28, s0, s1, false);
  const pDstR = inPlace ? pR : ptrOrStage(dstR, 29, s0, s1, false);
  _exports.color_thunder_f32(pL, pR, pDstL, pDstR, s0, s1, b0, b1, b2, a1, a2, drv, mix, oneMinusMix, amDepth, sr);
  copyOutIfStaged(dstL, pDstL, s0, s1);
  copyOutIfStaged(dstR, pDstR, s0, s1);
  return true;
}

// @section wasm_color_venom | 毒元素带通移相融合染色处理器
export function wasmColorVenom(L, R, dstL, dstR, s0, s1, dryKeep, wetBp, sr) {
  const n = Math.min(L.length, R.length, dstL.length, dstR.length);
  if (!HAS_WASM_AUDIO || !_lutsBound || !validRange(s0, s1, n) || !Number.isFinite(sr) || sr <= 0) return false;
  if (s0 === s1) return true;
  if (!ensureWasmArena(s1)) return false;
  const inPlace = dstL === L && dstR === R;
  const pL = ptrOrStage(L, 24, s0, s1, true);
  const pR = ptrOrStage(R, 25, s0, s1, true);
  const pDstL = inPlace ? pL : ptrOrStage(dstL, 28, s0, s1, false);
  const pDstR = inPlace ? pR : ptrOrStage(dstR, 29, s0, s1, false);
  _exports.color_venom_f32(pL, pR, pDstL, pDstR, s0, s1, dryKeep, wetBp, sr);
  copyOutIfStaged(dstL, pDstL, s0, s1);
  copyOutIfStaged(dstR, pDstR, s0, s1);
  return true;
}

// @section wasm_color_void | 虚空元素环调降调垂直向量染色器
export function wasmColorVoid(srcL, srcR, dstL, dstR, s0, s1, b0, b1, b2, a1, a2, dryBase, rmScale, downScale, outBlend, sr) {
  const n = Math.min(srcL.length, srcR.length, dstL.length, dstR.length);
  if (!HAS_WASM_AUDIO || !_lutsBound || !validRange(s0, s1, n) || !Number.isFinite(sr) || sr <= 0) return false;
  if (s0 === s1) return true;
  if (!ensureWasmArena(s1)) return false;
  const alias = viewsOverlap(srcL, dstL) || viewsOverlap(srcL, dstR) || viewsOverlap(srcR, dstL) || viewsOverlap(srcR, dstR);
  const pSrcL = alias ? forceStage(srcL, 24, s0, s1) : ptrOrStage(srcL, 24, s0, s1, true);
  const pSrcR = alias ? forceStage(srcR, 25, s0, s1) : ptrOrStage(srcR, 25, s0, s1, true);
  const pDstL = ptrOrStage(dstL, 28, s0, s1, false);
  const pDstR = ptrOrStage(dstR, 29, s0, s1, false);
  _exports.color_void_f32(pSrcL, pSrcR, pDstL, pDstR, s0, s1, b0, b1, b2, a1, a2, dryBase, rmScale, downScale, outBlend, sr);
  copyOutIfStaged(dstL, pDstL, s0, s1);
  copyOutIfStaged(dstR, pDstR, s0, s1);
  return true;
}

// @section wasm_color_holy | 圣光元素泛音梳状垂直向量染色器
export function wasmColorHoly(srcL, srcR, dstL, dstR, n, fb, wMix, dry, dL, dR, b0, b1, b2, a1, a2, g5, g8, outBlend) {
  if (!HAS_WASM_AUDIO || !_lutsBound || !Number.isInteger(n) || n < 0 || n > srcL.length || n > srcR.length || n > dstL.length || n > dstR.length) return false;
  if (!Number.isInteger(dL) || dL < 1 || dL > 2048 || !Number.isInteger(dR) || dR < 1 || dR > 2048) return false;
  if (n === 0) return true;
  if (!ensureWasmArena(n)) return false;
  const alias = viewsOverlap(srcL, dstL) || viewsOverlap(srcL, dstR) || viewsOverlap(srcR, dstL) || viewsOverlap(srcR, dstR);
  const pSrcL = alias ? forceStage(srcL, 24, 0, n) : ptrOrStage(srcL, 24, 0, n, true);
  const pSrcR = alias ? forceStage(srcR, 25, 0, n) : ptrOrStage(srcR, 25, 0, n, true);
  const pDstL = ptrOrStage(dstL, 28, 0, n, false);
  const pDstR = ptrOrStage(dstR, 29, 0, n, false);
  _exports.color_holy_f32(pSrcL, pSrcR, pDstL, pDstR, n, fb, wMix, dry, dL, dR, b0, b1, b2, a1, a2, g5, g8, outBlend);
  copyOutIfStaged(dstL, pDstL, 0, n);
  copyOutIfStaged(dstR, pDstR, 0, n);
  return true;
}

// @section wasm_add_env_bed | 包络跟随元素循环底噪向量化混音
export function wasmAddEnvelopeFollowedBed(dstL, dstR, n, loopL, loopR, loopLen, envData, envLen, hop, gain, initLi) {
  if (!HAS_WASM_AUDIO || !_lutsBound || !Number.isInteger(n) || n < 0 || n > dstL.length || n > dstR.length) return false;
  if (!Number.isInteger(loopLen) || loopLen <= 0 || loopLen > loopL.length || loopLen > loopR.length) return false;
  if (!Number.isInteger(envLen) || envLen < 0 || (envLen > 0 && (!envData || envLen > envData.length))) return false;
  if (!Number.isInteger(hop) || hop <= 0) return false;
  if (n === 0 || envLen === 0) return true;
  if (!ensureWasmArena(Math.max(n, loopLen, envLen))) return false;
  const pDstL = ptrOrStage(dstL, 24, 0, n, true);
  const pDstR = ptrOrStage(dstR, 25, 0, n, true);
  const pLoopL = slotByteOff(26);
  const pLoopR = slotByteOff(27);
  if (_cachedLoopRef !== loopL || _cachedLoopLen !== loopLen) {
    _f32.set(loopL.subarray(0, loopLen), pLoopL >>> 2);
    _f32.set(loopR.subarray(0, loopLen), pLoopR >>> 2);
    _cachedLoopRef = loopL;
    _cachedLoopLen = loopLen;
  }
  const pEnv = slotByteOff(28);
  _f32.set(envData.subarray(0, envLen), pEnv >>> 2);
  _exports.add_env_bed_f32(pDstL, pDstR, n, pLoopL, pLoopR, loopLen, pEnv, envLen, hop, gain, initLi | 0);
  copyOutIfStaged(dstL, pDstL, 0, n);
  copyOutIfStaged(dstR, pDstR, 0, n);
  return true;
}

// @section wasm_trait_edge_crackle | 轮廓爬电高频微弧特性合成处理器
export function wasmTraitEdgeCrackle(outL, outR, n, envData, envLen, hop, sparkCount, sparkLen, seed, sr) {
  if (!HAS_WASM_AUDIO || !_lutsBound || !Number.isInteger(n) || n < 0 || n > outL.length || n > outR.length) return null;
  if (!Number.isInteger(envLen) || envLen < 0 || (envLen > 0 && (!envData || envLen > envData.length))) return null;
  if (!Number.isInteger(sparkCount) || sparkCount < 0 || !Number.isInteger(sparkLen) || sparkLen < 0 || !Number.isFinite(sr) || sr <= 0) return null;
  if (!ensureWasmArena(Math.max(n, envLen))) return null;
  const pOutL = ptrOrStage(outL, 24, 0, n, true);
  const pOutR = ptrOrStage(outR, 25, 0, n, true);
  const pEnv = slotByteOff(28);
  if (envLen > 0) _f32.set(envData.subarray(0, envLen), pEnv >>> 2);
  _exports.trait_edge_crackle_f32(pOutL, pOutR, n, pEnv, envLen, hop | 0, sparkCount, sparkLen, seed >>> 0, sr);
  const st = _statsOff >>> 3;
  const a0 = _f64[st] | 0, a1 = _f64[st + 1] | 0;
  if (a0 < a1) {
    copyOutIfStaged(outL, pOutL, a0, a1);
    copyOutIfStaged(outR, pOutR, a0, a1);
  }
  return [a0, a1];
}

// @section wasm_trait_cross_flare | 三重阻尼复振荡器金属星芒清鸣
export function wasmTraitCrossFlare(outL, outR, n, s0, iEnd, base, gL, gR, dStep, sr) {
  if (!HAS_WASM_AUDIO || !_lutsBound || !Number.isInteger(n) || n < 0 || n > outL.length || n > outR.length) return false;
  if (!Number.isInteger(s0) || !Number.isInteger(iEnd) || s0 < 0 || iEnd < 0 || s0 + iEnd > n || !Number.isFinite(sr) || sr <= 0) return false;
  if (iEnd === 0) return true;
  if (!ensureWasmArena(n)) return false;
  const pOutL = ptrOrStage(outL, 24, s0, s0 + iEnd, true);
  const pOutR = ptrOrStage(outR, 25, s0, s0 + iEnd, true);
  _exports.trait_cross_flare_f32(pOutL, pOutR, s0, iEnd, base, gL, gR, dStep, sr);
  copyOutIfStaged(outL, pOutL, s0, s0 + iEnd);
  copyOutIfStaged(outR, pOutR, s0, s0 + iEnd);
  return true;
}

// @section wasm_trait_fbm_erosion | 向量化分块分形噪波门控啃蚀处理
export function wasmTraitFbmErosion(coreL, coreR, a0, a1, thresh, invThresh, rateOverSr, seedOff) {
  const n = Math.min(coreL.length, coreR.length);
  if (!HAS_WASM_AUDIO || !_lutsBound || !validRange(a0, a1, n)) return false;
  if (a0 === a1) return true;
  if (!ensureWasmArena(a1)) return false;
  const pL = ptrOrStage(coreL, 24, a0, a1, true);
  const pR = ptrOrStage(coreR, 25, a0, a1, true);
  _exports.trait_fbm_erosion_f32(pL, pR, a0, a1, thresh, invThresh, rateOverSr, seedOff);
  copyOutIfStaged(coreL, pL, a0, a1);
  copyOutIfStaged(coreR, pR, a0, a1);
  return true;
}

// @section wasm_trait_light_bend | 立体声相位弯折镶边特性处理器
export function wasmTraitLightBend(midL, midR, outL, outR, a0, a1, midDelay, halfSpan, wStep) {
  const n = Math.min(midL.length, midR.length, outL.length, outR.length);
  if (!HAS_WASM_AUDIO || !_lutsBound || !validRange(a0, a1, n)) return false;
  if (a0 === a1) return true;
  if (!ensureWasmArena(a1)) return false;
  const alias = viewsOverlap(midL, outL) || viewsOverlap(midL, outR) || viewsOverlap(midR, outL) || viewsOverlap(midR, outR);
  const pMidL = alias ? forceStage(midL, 24, 0, a1) : ptrOrStage(midL, 24, 0, a1, true);
  const pMidR = alias ? forceStage(midR, 25, 0, a1) : ptrOrStage(midR, 25, 0, a1, true);
  const pOutL = ptrOrStage(outL, 28, a0, a1, false);
  const pOutR = ptrOrStage(outR, 29, a0, a1, false);
  _exports.trait_light_bend_f32(pMidL, pMidR, pOutL, pOutR, a0, a1, midDelay, halfSpan, wStep);
  copyOutIfStaged(outL, pOutL, a0, a1);
  copyOutIfStaged(outR, pOutR, a0, a1);
  return true;
}

// @section wasm_trait_power_outline | 霸气次八度谐波过载厚壁合成器
export function wasmTraitPowerOutline(midL, midR, outL, outR, n, envData, envLen, hop, drive, subGain, pulse35) {
  if (!HAS_WASM_AUDIO || !_lutsBound || !Number.isInteger(n) || n < 0 || n > midL.length || n > midR.length || n > outL.length || n > outR.length) return false;
  if (!Number.isInteger(envLen) || envLen < 0) return false;
  if (envLen > 0 && (!Number.isInteger(hop) || hop <= 0 || !envData || envLen > envData.length)) return false;
  if (n === 0) return true;
  if (!ensureWasmArena(Math.max(n, envLen))) return false;
  const alias = viewsOverlap(midL, outL) || viewsOverlap(midL, outR) || viewsOverlap(midR, outL) || viewsOverlap(midR, outR);
  const pMidL = alias ? forceStage(midL, 24, 0, n) : ptrOrStage(midL, 24, 0, n, true);
  const pMidR = alias ? forceStage(midR, 25, 0, n) : ptrOrStage(midR, 25, 0, n, true);
  const pOutL = ptrOrStage(outL, 28, 0, n, false);
  const pOutR = ptrOrStage(outR, 29, 0, n, false);
  const pEnv = slotByteOff(26);
  if (envLen > 0) {
    _cachedLoopRef = null; _cachedLoopLen = 0;
    _f32.set(envData.subarray(0, envLen), pEnv >>> 2);
  }
  _exports.trait_power_outline_f32(pMidL, pMidR, pOutL, pOutR, n, pEnv, envLen, hop | 0, drive, subGain, pulse35);
  copyOutIfStaged(outL, pOutL, 0, n);
  copyOutIfStaged(outR, pOutR, 0, n);
  return true;
}

// @section wasm_trait_chromatic_split | 左右声道哈斯延迟与微失谐色散
export function wasmTraitChromaticSplit(coreL, coreR, outL, outR, n, delaySamps, upRate, dnRate, mix) {
  if (!HAS_WASM_AUDIO || !_lutsBound || !Number.isInteger(n) || n < 2 || n > coreL.length || n > coreR.length || n > outL.length || n > outR.length) return false;
  if (!Number.isFinite(upRate) || upRate < 0 || !Number.isFinite(dnRate) || dnRate < 0) return false;
  if (!ensureWasmArena(n)) return false;
  const alias = viewsOverlap(coreL, outL) || viewsOverlap(coreL, outR) || viewsOverlap(coreR, outL) || viewsOverlap(coreR, outR);
  const pCoreL = alias ? forceStage(coreL, 24, 0, n) : ptrOrStage(coreL, 24, 0, n, true);
  const pCoreR = alias ? forceStage(coreR, 25, 0, n) : ptrOrStage(coreR, 25, 0, n, true);
  const pOutL = ptrOrStage(outL, 28, 0, n, false);
  const pOutR = ptrOrStage(outR, 29, 0, n, false);
  _exports.trait_chromatic_split_f32(pCoreL, pCoreR, pOutL, pOutR, n, delaySamps | 0, upRate, dnRate, mix);
  copyOutIfStaged(outL, pOutL, 0, n);
  copyOutIfStaged(outR, pOutR, 0, n);
  return true;
}

// @section wasm_vec_add_scaled_stereo | 向量化立体声总线缩放累加混音
export function wasmVecAddScaledStereo(dstL, dstR, srcL, srcR, s0, s1, g) {
  const n = Math.min(dstL.length, dstR.length, srcL.length, srcR.length);
  if (!HAS_WASM_AUDIO || !validRange(s0, s1, n)) return false;
  if (s0 === s1) return true;
  if (!ensureWasmArena(s1)) return false;
  const pDstL = ptrOrStage(dstL, 24, s0, s1, true);
  const pDstR = ptrOrStage(dstR, 25, s0, s1, true);
  const pSrcL = ptrOrStage(srcL, 28, s0, s1, true);
  const pSrcR = ptrOrStage(srcR, 29, s0, s1, true);
  _exports.vec_add_scaled_stereo_f32(pDstL, pDstR, pSrcL, pSrcR, s0, s1, g);
  copyOutIfStaged(dstL, pDstL, s0, s1);
  copyOutIfStaged(dstR, pDstR, s0, s1);
  return true;
}

// @section wasm_vec_mix2_stereo | 向量化双路立体声加权线性混合
export function wasmVecMix2Stereo(dstL, dstR, aL, aR, bL, bR, s0, s1, wa, wb) {
  const n = Math.min(dstL.length, dstR.length, aL.length, aR.length, bL.length, bR.length);
  if (!HAS_WASM_AUDIO || !validRange(s0, s1, n)) return false;
  if (s0 === s1) return true;
  if (!ensureWasmArena(s1)) return false;
  const pAL = ptrOrStage(aL, 24, s0, s1, true);
  const pAR = ptrOrStage(aR, 25, s0, s1, true);
  const pBL = ptrOrStage(bL, 26, s0, s1, true);
  const pBR = ptrOrStage(bR, 27, s0, s1, true);
  const pDstL = ptrOrStage(dstL, 28, s0, s1, false);
  const pDstR = ptrOrStage(dstR, 29, s0, s1, false);
  _exports.vec_mix2_stereo_f32(pDstL, pDstR, pAL, pAR, pBL, pBR, s0, s1, wa, wb);
  copyOutIfStaged(dstL, pDstL, s0, s1);
  copyOutIfStaged(dstR, pDstR, s0, s1);
  return true;
}

// @section encode_pcm16_stereo | 向量化立体声浮点转交错有符号编码
export function encodePcm16Stereo(L, R, outInt16 = null) {
  const n = Math.min(L.length, R.length);
  const dst = outInt16 || new Int16Array(n * 2);
  if (n === 0) return dst;
  if (HAS_WASM_AUDIO && ensureWasmArena(n)) {
    const pL = ptrOrStage(L, 24, 0, n, true);
    const pR = ptrOrStage(R, 25, 0, n, true);
    const pOut = slotByteOff(28);
    _exports.encode_pcm16_stereo_f32(pL, pR, pOut, n);
    const i16Start = pOut >>> 1;
    dst.set(_i16.subarray(i16Start, i16Start + n * 2));
    return dst;
  }
  for (let i = 0, o = 0; i < n; i++, o += 2) {
    let sL = L[i];
    if (!(sL >= -1)) sL = sL < -1 ? -1 : 0; else if (sL > 1) sL = 1;
    let sR = R[i];
    if (!(sR >= -1)) sR = sR < -1 ? -1 : 0; else if (sR > 1) sR = 1;
    dst[o] = Math.round(sL < 0 ? sL * 32768 : sL * 32767);
    dst[o + 1] = Math.round(sR < 0 ? sR * 32768 : sR * 32767);
  }
  return dst;
}
`;
}

// @section main | 编译音频字节码并写出自包含模块
function main() {
  const wasmBytes = compileWasmAudio(SRC_PATH);
  const moduleSrc = renderWasmAudioModule(wasmBytes);
  fs.writeFileSync(OUT_PATH, moduleSrc, "utf8");
  console.log(JSON.stringify({
    ok: true,
    src: path.relative(REPO_ROOT, SRC_PATH),
    out: path.relative(REPO_ROOT, OUT_PATH),
    wasmBytes: wasmBytes.length,
    jsBytes: Buffer.byteLength(moduleSrc, "utf8")
  }, null, 2));
}

main();
