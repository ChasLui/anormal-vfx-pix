/**
 * Browser-safe zero-dependency WebMCP 100x Accelerator:
 * - Deterministic 64-bit FNV-1a hashing & deep-frozen WeakMap structural hashing
 * - Fast chunked Base64 encoding (zero Buffer / zero node:*)
 * - Bounded byte-aware LRU caches for registries, catalogs, validation, compile,
 *   clips, single frames, audio, inspection reports, remixes, and encoded artifacts
 * - Single-flight promise coalescing & per-tool cold/warm speedup telemetry
 */
import { ASSET_TYPES, createRegistry } from "../assets/registry.js";
import { compileVfxFile, validateVfxFile, VFX_FILE_FORMAT } from "../core/vfx-file.js";
import {
  renderClip as renderClipSdk,
  renderClipFrame as renderClipFrameSdk,
  renderClipFrames as renderClipFramesSdk,
  TRAIT_STAGES,
  WHITE_BOX_PALETTE
} from "../core/pipeline.js";
import {
  ASSET_ROLE_LABELS,
  ELEMENTS,
  LAYER_NODE_TYPES,
  PIXEL_NODE_TYPES
} from "../core/categories.js";
import { PALETTE_DERIVE_PRESETS } from "../core/palette-derive.js";

const FNV_OFFSET_1 = 0x811c9dc5;
const FNV_OFFSET_2 = 0x9e3779b9;
const FNV_PRIME_1 = 0x01000193;
const FNV_PRIME_2 = 0x85ebca6b;

const _f64Buf = new Float64Array(1);
const _u32View = new Uint32Array(_f64Buf.buffer);
const _frozenHashCache = new WeakMap();

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_CHUNK_BYTES = 12288; // 4096 * 3: multiple of 3, safe under every engine's apply stack limit

const CATALOG_TYPES = new Set([
  "all", "node", "texture", "body", "trait", "element", "palette", "mc_shader", "mc_postfx", "preset"
]);
const REGISTRY_ASSET_TYPE_SET = new Set(ASSET_TYPES);

const PRESET_IDS = Object.freeze([
  "curve", "blank", "projectile", "beam", "emitter", "status", "body", "impact", "aoe",
  "mc3d_slash", "mc3d_ink", "mc3d_beam"
]);

const EXPORT_FORMATS = new Set(["png", "gif", "apng", "atlas", "mc3d", "wav"]);

// @section mix_word | 向双字 FNV-1a 哈希状态混入单个 32 位整型字
function mixWord(state, word) {
  let h1 = state.h1 ^ (word & 0xffff);
  h1 = Math.imul(h1, FNV_PRIME_1);
  h1 ^= (word >>> 16) & 0xffff;
  h1 = Math.imul(h1, FNV_PRIME_1);

  let h2 = state.h2 ^ ((word >>> 0) + 0x7f4a7c15);
  h2 = Math.imul(h2, FNV_PRIME_2);
  h2 ^= h1 >>> 13;
  h2 = Math.imul(h2, FNV_PRIME_1);

  state.h1 = h1;
  state.h2 = h2;
}

// @section mix_string | 向双字 FNV-1a 哈希状态直接混入字符串编码单元
function mixString(state, str) {
  let h1 = state.h1;
  let h2 = state.h2;
  const len = str.length;
  h1 ^= len;
  h1 = Math.imul(h1, FNV_PRIME_1);
  h2 ^= len + 0x517cc1b7;
  h2 = Math.imul(h2, FNV_PRIME_2);
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, FNV_PRIME_1);
    h2 ^= c + ((i & 0xff) << 1) + 1;
    h2 = Math.imul(h2, FNV_PRIME_2);
  }
  state.h1 = h1;
  state.h2 = h2;
}

// @section finalize_hash_pair | 对双字 FNV-1a 状态执行雪崩混合并格式化为 16 位十六进制串
function finalizeHashHex(h1, h2) {
  h1 ^= h2 >>> 13;
  h1 = Math.imul(h1, FNV_PRIME_1);
  h2 ^= h1 >>> 16;
  h2 = Math.imul(h2, FNV_PRIME_2);
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

// @section fnv1a_64_hex | 计算字符串的确定性 64 位双字 FNV-1a 十六进制摘要
export function fnv1a64Hex(str) {
  const s = typeof str === "string" ? str : String(str ?? "");
  const state = { h1: FNV_OFFSET_1, h2: FNV_OFFSET_2 };
  mixString(state, s);
  return finalizeHashHex(state.h1, state.h2);
}

// @section hash_node_fast | 零分配高速递归哈希普通 JSON 结构，超深时回退循环检测
const _seenSet = new Set();
const _sharedHashState = { h1: 0, h2: 0 };
let _lastSub1 = 0;
let _lastSub2 = 0;

function hashNodeFast(node, state, depth, seen) {
  if (node === null) {
    mixWord(state, 0x01);
    return;
  }
  const t = typeof node;
  if (t === "string") {
    mixWord(state, 0x06);
    mixString(state, node);
    return;
  }
  if (t === "number") {
    mixWord(state, 0x05);
    if (Number.isNaN(node)) {
      mixWord(state, 0x7ff80000);
      mixWord(state, 0x00000000);
    } else if ((node | 0) === node && (node !== 0 || 1 / node > 0)) {
      mixWord(state, node | 0);
      mixWord(state, 0x1a2b3c4d);
    } else {
      _f64Buf[0] = node;
      mixWord(state, _u32View[0]);
      mixWord(state, _u32View[1]);
    }
    return;
  }
  if (t === "boolean") {
    mixWord(state, node ? 0x03 : 0x04);
    return;
  }
  if (t === "undefined") {
    mixWord(state, 0x02);
    return;
  }
  if (t === "bigint") {
    mixWord(state, 0x07);
    mixString(state, node.toString(16));
    return;
  }
  if (t === "symbol" || t === "function") {
    mixWord(state, 0x08);
    mixString(state, String(node));
    return;
  }

  // @section hash_node_object | 处理数组、类型化数组、日期与交换律无序对象累积哈希
  const cached = _frozenHashCache.get(node);
  if (cached !== undefined) {
    mixWord(state, cached[0]);
    mixWord(state, cached[1]);
    return;
  }

  const nextDepth = depth + 1;
  let activeSeen = seen;
  if (nextDepth > 32) {
    if (activeSeen === null) activeSeen = _seenSet;
    if (activeSeen.has(node)) {
      mixWord(state, 0x0f0f0f0f);
      return;
    }
    activeSeen.add(node);
  }

  if (Array.isArray(node)) {
    const len = node.length;
    const prevH1 = state.h1;
    const prevH2 = state.h2;
    state.h1 = FNV_OFFSET_1;
    state.h2 = FNV_OFFSET_2;
    mixWord(state, 0x10);
    mixWord(state, len);
    for (let i = 0; i < len; i++) {
      hashNodeFast(node[i], state, nextDepth, activeSeen);
    }
    const sub1 = state.h1;
    const sub2 = state.h2;
    _lastSub1 = sub1;
    _lastSub2 = sub2;
    if (activeSeen !== null) activeSeen.delete(node);
    state.h1 = prevH1;
    state.h2 = prevH2;
    mixWord(state, sub1);
    mixWord(state, sub2);
    return;
  }

  const proto = Object.getPrototypeOf(node);
  if (proto === Object.prototype || proto === null) {
    const prevH1 = state.h1;
    const prevH2 = state.h2;
    let accXor1 = 0x243f6a88;
    let accSum2 = 0x85a308d3;
    let accMix = 0x13198a2e;
    let activeCount = 0;
    for (const k in node) {
      if (proto !== null && !Object.prototype.hasOwnProperty.call(node, k)) continue;
      const v = node[k];
      if (v === undefined) continue;
      activeCount++;
      state.h1 = FNV_OFFSET_1;
      state.h2 = FNV_OFFSET_2;
      mixString(state, k);
      mixWord(state, 0x3a);
      hashNodeFast(v, state, nextDepth, activeSeen);
      let e1 = Math.imul(state.h1 ^ (state.h2 >>> 13), FNV_PRIME_1);
      let e2 = Math.imul(state.h2 ^ (e1 >>> 16), FNV_PRIME_2);
      e1 = Math.imul(e1 ^ (e1 >>> 15), 0x2c1b3c6d);
      e2 = Math.imul(e2 ^ (e2 >>> 12), 0x297a2d39);
      accXor1 ^= e1;
      accSum2 = (accSum2 + e2) | 0;
      accMix = (accMix + Math.imul(e1 ^ 0x9e3779b9, e2 | 1)) | 0;
    }
    if (activeSeen !== null) activeSeen.delete(node);
    state.h1 = FNV_OFFSET_1;
    state.h2 = FNV_OFFSET_2;
    mixWord(state, 0x13);
    mixWord(state, activeCount);
    mixWord(state, accXor1);
    mixWord(state, accSum2);
    mixWord(state, accMix);
    const sub1 = state.h1;
    const sub2 = state.h2;
    _lastSub1 = sub1;
    _lastSub2 = sub2;
    state.h1 = prevH1;
    state.h2 = prevH2;
    mixWord(state, sub1);
    mixWord(state, sub2);
    return;
  }

  if (node instanceof Date) {
    if (activeSeen !== null) activeSeen.delete(node);
    mixWord(state, 0x09);
    const ms = node.getTime();
    _f64Buf[0] = Number.isNaN(ms) ? NaN : ms;
    mixWord(state, _u32View[0]);
    mixWord(state, _u32View[1]);
    return;
  }

  if (node instanceof RegExp) {
    if (activeSeen !== null) activeSeen.delete(node);
    mixWord(state, 0x0a);
    mixString(state, node.source);
    mixString(state, node.flags);
    return;
  }

  if (ArrayBuffer.isView(node)) {
    if (activeSeen !== null) activeSeen.delete(node);
    mixWord(state, 0x0b);
    mixString(state, node.constructor?.name || "View");
    const u8 = new Uint8Array(node.buffer, node.byteOffset, node.byteLength);
    mixWord(state, u8.length);
    for (let i = 0; i < u8.length; i++) {
      state.h1 = Math.imul(state.h1 ^ u8[i], FNV_PRIME_1);
      state.h2 = Math.imul(state.h2 ^ (u8[i] + ((i & 0xff) << 1) + 1), FNV_PRIME_2);
    }
    return;
  }

  if (node instanceof ArrayBuffer) {
    if (activeSeen !== null) activeSeen.delete(node);
    mixWord(state, 0x0c);
    const u8 = new Uint8Array(node);
    mixWord(state, u8.length);
    for (let i = 0; i < u8.length; i++) {
      state.h1 = Math.imul(state.h1 ^ u8[i], FNV_PRIME_1);
      state.h2 = Math.imul(state.h2 ^ (u8[i] + ((i & 0xff) << 1) + 1), FNV_PRIME_2);
    }
    return;
  }

  const prevH1 = state.h1;
  const prevH2 = state.h2;
  state.h1 = FNV_OFFSET_1;
  state.h2 = FNV_OFFSET_2;
  if (node instanceof Set) {
    mixWord(state, 0x11);
    mixWord(state, node.size);
    for (const v of node) hashNodeFast(v, state, nextDepth, activeSeen);
  } else if (node instanceof Map) {
    mixWord(state, 0x12);
    mixWord(state, node.size);
    for (const [k, v] of node) {
      hashNodeFast(k, state, nextDepth, activeSeen);
      hashNodeFast(v, state, nextDepth, activeSeen);
    }
  } else {
    let accXor1 = 0x243f6a88;
    let accSum2 = 0x85a308d3;
    let accMix = 0x13198a2e;
    let activeCount = 0;
    for (const k in node) {
      if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
      const v = node[k];
      if (v === undefined) continue;
      activeCount++;
      state.h1 = FNV_OFFSET_1;
      state.h2 = FNV_OFFSET_2;
      mixString(state, k);
      mixWord(state, 0x3a);
      hashNodeFast(v, state, nextDepth, activeSeen);
      let e1 = Math.imul(state.h1 ^ (state.h2 >>> 13), FNV_PRIME_1);
      let e2 = Math.imul(state.h2 ^ (e1 >>> 16), FNV_PRIME_2);
      e1 = Math.imul(e1 ^ (e1 >>> 15), 0x2c1b3c6d);
      e2 = Math.imul(e2 ^ (e2 >>> 12), 0x297a2d39);
      accXor1 ^= e1;
      accSum2 = (accSum2 + e2) | 0;
      accMix = (accMix + Math.imul(e1 ^ 0x9e3779b9, e2 | 1)) | 0;
    }
    state.h1 = FNV_OFFSET_1;
    state.h2 = FNV_OFFSET_2;
    mixWord(state, 0x13);
    mixWord(state, activeCount);
    mixWord(state, accXor1);
    mixWord(state, accSum2);
    mixWord(state, accMix);
  }
  const sub1 = state.h1;
  const sub2 = state.h2;
  _lastSub1 = sub1;
  _lastSub2 = sub2;
  if (activeSeen !== null) activeSeen.delete(node);
  state.h1 = prevH1;
  state.h2 = prevH2;
  mixWord(state, sub1);
  mixWord(state, sub2);
}

// @section check_deep_frozen | 按需检测已冻结根节点是否全子树不可变以启用 WeakMap O(1) 缓存
function isDeeplyFrozen(node, depth = 0) {
  if (node === null || typeof node !== "object") return true;
  if (depth > 32) return false;
  if (!Object.isFrozen(node)) return false;
  if (node instanceof Date || node instanceof RegExp || node instanceof Set || node instanceof Map || ArrayBuffer.isView(node) || node instanceof ArrayBuffer) {
    return false;
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      if (!isDeeplyFrozen(node[i], depth + 1)) return false;
    }
    return true;
  }
  for (const k in node) {
    if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
    if (!isDeeplyFrozen(node[k], depth + 1)) return false;
  }
  return true;
}

// @section stable_hash_object | 计算对象或值的规范确定性 64 位结构哈希
export function stableHashObject(obj) {
  const state = _sharedHashState;
  state.h1 = FNV_OFFSET_1;
  state.h2 = FNV_OFFSET_2;
  if (obj !== null && typeof obj === "object") {
    const cached = _frozenHashCache.get(obj);
    if (cached !== undefined) {
      mixWord(state, cached[0]);
      mixWord(state, cached[1]);
      return finalizeHashHex(state.h1, state.h2);
    }
  }
  _seenSet.clear();
  hashNodeFast(obj, state, 0, null);
  const h1 = state.h1;
  const h2 = state.h2;
  if (obj !== null && typeof obj === "object" && Object.isFrozen(obj) && isDeeplyFrozen(obj)) {
    _frozenHashCache.set(obj, [_lastSub1, _lastSub2]);
  }
  return finalizeHashHex(h1, h2);
}

const _frozenJsonKeyCache = new WeakMap();
const _frozenRenderKeyCache = new WeakMap();

// @section cache_frozen_key_if_immutable | 仅在缓存未命中时检测深冻结对象并写入 WeakMap 快表
function maybeCacheFrozenKey(weakMap, obj, key) {
  if (obj !== null && typeof obj === "object" && Object.isFrozen(obj) && isDeeplyFrozen(obj)) {
    weakMap.set(obj, key);
  }
}

// @section fast_content_key | 利用引擎原生 C++ JSON 序列化生成零预热高速且原地变更安全的全量缓存键
function fastContentKey(obj) {
  if (obj !== null && typeof obj === "object") {
    const cached = _frozenJsonKeyCache.get(obj);
    if (cached !== undefined) return cached;
  }
  try {
    const key = JSON.stringify(obj);
    if (typeof key === "string") return key;
  } catch {
    // Circular or BigInt fallback to deterministic structural hash
  }
  return stableHashObject(obj);
}

// @section hash_render_semantic | 利用标量拼接与原生序列化生成仅含渲染语义字段的高速内容寻址键
function hashRenderSemantic(fileObj) {
  if (!fileObj || typeof fileObj !== "object") {
    return fastContentKey(fileObj);
  }
  const cached = _frozenRenderKeyCache.get(fileObj);
  if (cached !== undefined) return cached;
  try {
    const st = fileObj.stage;
    const pb = fileObj.playback;
    const an = fileObj.anchor;
    const els = fileObj.elements;
    const cps = fileObj.customPalettes;
    const head = `${fileObj.format || ""}|${fileObj.pipeline || "pixel"}|${st ? `${st.width}x${st.height}:${st.scene || ""}:${st.view || ""}:${st.camera || ""}:${st.mcEnv || ""}:${st.debugPass || ""}:${st.groundY ?? ""}:${st.scale ?? ""}` : ""}|${pb ? `${pb.fps}:${pb.frames ?? pb.frameCount}:${pb.mode || ""}:${pb.hold ?? ""}:${pb.speed ?? ""}` : ""}|${an ? `${an.type || ""}:${an.x ?? ""}:${an.y ?? ""}:${an.targetX ?? ""}:${an.targetY ?? ""}` : ""}|${Array.isArray(els) ? els.join(",") : ""}|${cps ? JSON.stringify(cps) : ""}|`;
    const graphStr = JSON.stringify(fileObj.graph ?? null);
    if (typeof graphStr === "string") return head + graphStr;
  } catch {
    // Circular or BigInt fallback
  }
  const state = _sharedHashState;
  state.h1 = FNV_OFFSET_1;
  state.h2 = FNV_OFFSET_2;
  _seenSet.clear();
  mixWord(state, 0x52454e44);
  hashNodeFast(fileObj.format ?? null, state, 0, null);
  hashNodeFast(fileObj.pipeline ?? "pixel", state, 0, null);
  hashNodeFast(fileObj.stage ?? null, state, 0, null);
  hashNodeFast(fileObj.playback ?? null, state, 0, null);
  hashNodeFast(fileObj.anchor ?? null, state, 0, null);
  hashNodeFast(fileObj.elements ?? null, state, 0, null);
  hashNodeFast(fileObj.customPalettes ?? null, state, 0, null);
  hashNodeFast(fileObj.graph ?? null, state, 0, null);
  return finalizeHashHex(state.h1, state.h2);
}

// @section encode_base64_table | 纯脚本查表法 Base64 编码器（无 btoa 与 Buffer 依赖）
function encodeBase64Lookup(bytes) {
  const len = bytes.length;
  if (len === 0) return "";
  const parts = [];
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    parts.push(
      BASE64_ALPHABET[(n >>> 18) & 63]
      + BASE64_ALPHABET[(n >>> 12) & 63]
      + BASE64_ALPHABET[(n >>> 6) & 63]
      + BASE64_ALPHABET[n & 63]
    );
  }
  const rem = len - i;
  if (rem === 1) {
    const n = bytes[i] << 16;
    parts.push(BASE64_ALPHABET[(n >>> 18) & 63] + BASE64_ALPHABET[(n >>> 12) & 63] + "==");
  } else if (rem === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    parts.push(
      BASE64_ALPHABET[(n >>> 18) & 63]
      + BASE64_ALPHABET[(n >>> 12) & 63]
      + BASE64_ALPHABET[(n >>> 6) & 63]
      + "="
    );
  }
  return parts.join("");
}

// @section encode_base64_fast | 浏览器安全分块 Base64 高速编码器
export function encodeBase64Fast(uint8) {
  let bytes;
  if (uint8 instanceof Uint8Array) {
    bytes = uint8;
  } else if (ArrayBuffer.isView(uint8)) {
    bytes = new Uint8Array(uint8.buffer, uint8.byteOffset, uint8.byteLength);
  } else if (uint8 instanceof ArrayBuffer) {
    bytes = new Uint8Array(uint8);
  } else {
    throw new TypeError("encodeBase64Fast expects a Uint8Array, ArrayBufferView, or ArrayBuffer");
  }
  const len = bytes.length;
  if (len === 0) return "";
  if (typeof btoa === "function") {
    if (len <= BASE64_CHUNK_BYTES) {
      return btoa(String.fromCharCode.apply(null, bytes));
    }
    const parts = [];
    for (let i = 0; i < len; i += BASE64_CHUNK_BYTES) {
      const end = Math.min(len, i + BASE64_CHUNK_BYTES);
      parts.push(btoa(String.fromCharCode.apply(null, bytes.subarray(i, end))));
    }
    return parts.join("");
  }
  return encodeBase64Lookup(bytes);
}

// @section lru_cache_class | 支持条目数与字节数双上限的确定性 LRU 缓存容器
export class LruCache {
  // @section lru_cache_ctor | 初始化双上限配置与命中统计计数器
  constructor({ maxEntries = 64, maxBytes = 16 * 1024 * 1024 } = {}) {
    this._maxEntries = Number.isFinite(maxEntries) && maxEntries >= 0 ? Math.floor(maxEntries) : 64;
    this._maxBytes = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : 0;
    this._map = new Map();
    this._lastKey = undefined;
    this._totalBytes = 0;
    this._hits = 0;
    this._misses = 0;
    this._evictions = 0;
  }

  // @section lru_cache_get | 读取缓存并刷新最近使用顺序（热尾键零变更快路径）
  get(key) {
    const entry = this._map.get(key);
    if (entry === undefined) {
      this._misses++;
      return undefined;
    }
    this._hits++;
    if (key !== this._lastKey && this._map.size > 1) {
      this._map.delete(key);
      this._map.set(key, entry);
      this._lastKey = key;
    }
    return entry.value;
  }

  // @section lru_cache_set | 写入缓存并按条目与字节上限淘汰最久未用项
  set(key, value, bytes = 0) {
    const safeBytes = Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes) : 0;
    if (this._maxEntries <= 0) return false;
    if (this._maxBytes > 0 && safeBytes > this._maxBytes) return false;

    const existing = this._map.get(key);
    if (existing !== undefined) {
      this._totalBytes -= existing.bytes;
      this._map.delete(key);
    }

    this._map.set(key, { value, bytes: safeBytes });
    this._lastKey = key;
    this._totalBytes += safeBytes;

    while (
      this._map.size > this._maxEntries
      || (this._maxBytes > 0 && this._totalBytes > this._maxBytes)
    ) {
      const oldestKey = this._map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this._map.get(oldestKey);
      this._map.delete(oldestKey);
      if (oldest) this._totalBytes -= oldest.bytes;
      this._evictions++;
    }
    if (this._totalBytes < 0) this._totalBytes = 0;
    return true;
  }

  // @section lru_cache_has | 检查键是否存在于缓存中而不改变淘汰顺序
  has(key) {
    return this._map.has(key);
  }

  // @section lru_cache_delete | 删除指定缓存项并回收其字节计数
  delete(key) {
    const existing = this._map.get(key);
    if (existing === undefined) return false;
    this._map.delete(key);
    if (this._lastKey === key) this._lastKey = undefined;
    this._totalBytes = Math.max(0, this._totalBytes - existing.bytes);
    return true;
  }

  // @section lru_cache_clear | 清空全部缓存项并归零已用字节统计
  clear() {
    this._map.clear();
    this._lastKey = undefined;
    this._totalBytes = 0;
  }

  // @section lru_cache_stats | 导出当前缓存容量、字节占用与命中率统计
  stats() {
    const total = this._hits + this._misses;
    return {
      entries: this._map.size,
      maxEntries: this._maxEntries,
      bytes: this._totalBytes,
      maxBytes: this._maxBytes,
      hits: this._hits,
      misses: this._misses,
      evictions: this._evictions,
      hitRate: total > 0 ? Number((this._hits / total).toFixed(4)) : 0
    };
  }
}

// @section parse_bg_rgb | 将十六进制颜色或三元组解析为标准 RGB 背景数组
function parseBgRgb(bg) {
  if (bg === null || bg === undefined || bg === "") return null;
  if (Array.isArray(bg) && bg.length >= 3) {
    return [
      Math.max(0, Math.min(255, Math.round(Number(bg[0]) || 0))),
      Math.max(0, Math.min(255, Math.round(Number(bg[1]) || 0))),
      Math.max(0, Math.min(255, Math.round(Number(bg[2]) || 0)))
    ];
  }
  if (typeof bg === "string") {
    const clean = bg.trim().replace(/^#/, "");
    if (/^[0-9a-fA-F]{6}$/.test(clean)) {
      return [
        parseInt(clean.slice(0, 2), 16),
        parseInt(clean.slice(2, 4), 16),
        parseInt(clean.slice(4, 6), 16)
      ];
    }
    if (/^[0-9a-fA-F]{3}$/.test(clean)) {
      return [
        parseInt(clean[0] + clean[0], 16),
        parseInt(clean[1] + clean[1], 16),
        parseInt(clean[2] + clean[2], 16)
      ];
    }
  }
  return null;
}

// @section trim_underscores | 以线性时间裁剪字符串首尾下划线避免正则回溯
function trimUnderscores(str) {
  let start = 0;
  let end = str.length;
  while (start < end && str.charCodeAt(start) === 95) start++;
  while (end > start && str.charCodeAt(end - 1) === 95) end--;
  return (start === 0 && end === str.length) ? str : str.slice(start, end);
}

// @section sanitize_slug | 规范化导出文件名前缀为安全小写标识符
function sanitizeSlug(raw) {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const cleaned = trimUnderscores(s.replace(/[^a-z0-9_-]+/g, "_"));
  return cleaned || "vfx";
}

// @section apply_whitebox_project | 生成所有图层强制使用白模单色板的编译副本
function toWhiteboxProject(compiled) {
  return {
    ...compiled,
    layers: (compiled.layers || []).map(layer => ({
      ...layer,
      paletteId: WHITE_BOX_PALETTE,
      elementPaletteId: null,
      paletteTransform: undefined,
      elementPaletteDerive: undefined,
      traits: Array.isArray(layer.traits)
        ? layer.traits.map(t => ({ ...t, paletteId: null, paletteDerive: undefined }))
        : []
    }))
  };
}

// @section normalize_vary_options | 将变体变异维度数组或字典规范化为 remix 参数
function normalizeVaryOptions(vary) {
  if (!vary) return { varySeed: true, varyPalette: true };
  if (Array.isArray(vary)) {
    const set = new Set(vary.map(v => String(v).toLowerCase()));
    return {
      varySeed: set.has("seed") || set.has("varyseed"),
      varyPalette: set.has("palette") || set.has("varypalette"),
      varyElement: set.has("element") || set.has("varyelement"),
      varyTrait: set.has("trait") || set.has("varytrait"),
      varySymmetry: set.has("symmetry") || set.has("varysymmetry"),
      varyTiming: set.has("timing") || set.has("varytiming")
    };
  }
  if (typeof vary === "object") {
    const out = {};
    if (vary.seed !== undefined || vary.varySeed !== undefined) out.varySeed = Boolean(vary.varySeed ?? vary.seed);
    if (vary.palette !== undefined || vary.varyPalette !== undefined) out.varyPalette = Boolean(vary.varyPalette ?? vary.palette);
    if (vary.element !== undefined || vary.varyElement !== undefined) out.varyElement = Boolean(vary.varyElement ?? vary.element);
    if (vary.trait !== undefined || vary.varyTrait !== undefined) out.varyTrait = Boolean(vary.varyTrait ?? vary.trait);
    if (vary.symmetry !== undefined || vary.varySymmetry !== undefined) out.varySymmetry = Boolean(vary.varySymmetry ?? vary.symmetry);
    if (vary.timing !== undefined || vary.varyTiming !== undefined) out.varyTiming = Boolean(vary.varyTiming ?? vary.timing);
    if (Number.isFinite(vary.hueShift)) out.hueShift = vary.hueShift;
    if (Array.isArray(vary.palettes)) out.palettes = vary.palettes;
    if (Array.isArray(vary.elements)) out.elements = vary.elements;
    if (Array.isArray(vary.traits)) out.traits = vary.traits;
    return out;
  }
  return { varySeed: true, varyPalette: true };
}

// @section sample_preview_indices | 计算预览接触表的帧索引采样列表
function resolvePreviewIndices(frameCount, frameIndex, frames) {
  const clampIdx = idx => Math.max(0, Math.min(frameCount - 1, Math.floor(Number.isFinite(idx) ? idx : 0)));
  if (frameIndex !== null && frameIndex !== undefined) {
    return [clampIdx(frameIndex)];
  }
  if (Array.isArray(frames) && frames.length > 0) {
    return frames.slice(0, 64).map(clampIdx);
  }
  const limit = (typeof frames === "number" && Number.isFinite(frames) && frames >= 1)
    ? Math.max(1, Math.min(64, Math.round(frames)))
    : 8;
  if (frameCount <= limit) {
    const all = new Array(frameCount);
    for (let i = 0; i < frameCount; i++) all[i] = i;
    return all;
  }
  if (limit === 1) {
    return [Math.floor(frameCount / 2)];
  }
  const picked = [];
  const seen = new Set();
  for (let i = 0; i < limit; i++) {
    const idx = Math.round((i * (frameCount - 1)) / (limit - 1));
    if (!seen.has(idx)) {
      seen.add(idx);
      picked.push(idx);
    }
  }
  return picked;
}

// @section pack_preview_grid_rgba | 将多帧 RGBA 像素按网格拼装为预览接触表缓冲
function packPreviewGridRgba(rgbaFrames, frameW, frameH, cols) {
  const count = rgbaFrames.length;
  if (count === 1) {
    return { rgba: rgbaFrames[0], width: frameW, height: frameH };
  }
  const effCols = Math.max(1, Math.min(cols, count));
  const rows = Math.ceil(count / effCols);
  const gridW = effCols * frameW;
  const gridH = rows * frameH;
  const out = new Uint8Array(gridW * gridH * 4);
  const rowBytes = frameW * 4;
  const gridStride = gridW * 4;
  for (let i = 0; i < count; i++) {
    const col = i % effCols;
    const row = Math.floor(i / effCols);
    const dstX = col * rowBytes;
    const dstBaseY = row * frameH;
    const src = rgbaFrames[i];
    for (let y = 0; y < frameH; y++) {
      const sOff = y * rowBytes;
      const dOff = (dstBaseY + y) * gridStride + dstX;
      out.set(src.subarray(sOff, sOff + rowBytes), dOff);
    }
  }
  return { rgba: out, width: gridW, height: gridH };
}

// @section round_num | 将遥测指标数值四舍五入到指定小数位
function roundNum(v, digits = 3) {
  if (!Number.isFinite(v)) return 0;
  const factor = Math.pow(10, digits);
  return Math.round(v * factor) / factor;
}

// @section merge_curated_custom_webmcp | 合并精选内置节点与自定义/生成节点以控制全量目录体积
function mergeCuratedAndCustomAssets(reg, assetType) {
  const curated = reg.listCurated(assetType);
  const custom = reg.listCustom(assetType);
  if (!custom.length) return curated;
  const seen = new Set(curated.map(item => item.id));
  const out = curated.slice();
  for (let i = 0; i < custom.length; i++) {
    const item = custom[i];
    if (!seen.has(item.id)) {
      out.push(item);
      seen.add(item.id);
    }
  }
  return out;
}

// @section format_webmcp_asset | 按紧凑或完整模式格式化单条 WebMCP 目录资产
function formatWebMcpAsset(assetType, item, compact) {
  if (assetType === "texture") {
    return compact
      ? { id: item.id, name: item.name, material: item.audio?.material || null, family: item.family, curated: Boolean(item.curated) }
      : { id: item.id, name: item.name, material: item.audio?.material || null, family: item.family, curated: Boolean(item.curated), description: item.description || "", ...(item.aiGenerated ? { aiGenerated: true } : {}) };
  }
  if (assetType === "body") {
    return compact
      ? { id: item.id, name: item.name, archetype: item.archetype, durationSec: item.durationSec, family: item.family, curated: Boolean(item.curated) }
      : { id: item.id, name: item.name, archetype: item.archetype, durationSec: item.durationSec, family: item.family, curated: Boolean(item.curated), description: item.description || "", ...(item.aiGenerated ? { aiGenerated: true } : {}) };
  }
  if (assetType === "trait") {
    return compact
      ? { id: item.id, name: item.name, stage: item.stage, family: item.family, curated: Boolean(item.curated) }
      : { id: item.id, name: item.name, stage: item.stage, family: item.family, curated: Boolean(item.curated), params: item.params || {}, ...(item.aiGenerated ? { aiGenerated: true } : {}) };
  }
  if (assetType === "element") {
    return compact
      ? { id: item.id, name: item.name, palette: item.palette, audioKit: item.audioKit, family: item.family, curated: Boolean(item.curated) }
      : { id: item.id, name: item.name, palette: item.palette, audioKit: item.audioKit, motion: item.motion, family: item.family, curated: Boolean(item.curated), ...(item.aiGenerated ? { aiGenerated: true } : {}) };
  }
  if (assetType === "palette") {
    return {
      id: item.id,
      name: item.name,
      colors: item.palette || item.colors,
      custom: Boolean(item.custom),
      family: item.family,
      curated: Boolean(item.curated)
    };
  }
  if (assetType === "mc_shader") {
    return compact
      ? { id: item.id, name: item.name, shaderKind: item.shaderKind, blendMode: item.blendMode, family: item.family, curated: Boolean(item.curated) }
      : { id: item.id, name: item.name, tag: item.tag, shaderKind: item.shaderKind, blendMode: item.blendMode, family: item.family, curated: Boolean(item.curated), description: item.description || "", params: item.params || {} };
  }
  if (assetType === "mc_postfx") {
    return compact
      ? { id: item.id, name: item.name, stage: item.stage, family: item.family, curated: Boolean(item.curated) }
      : { id: item.id, name: item.name, tag: item.tag, stage: item.stage, family: item.family, curated: Boolean(item.curated), description: item.description || "", params: item.params || {} };
  }
  return { id: item.id, name: item.name };
}

// @section assign_webmcp_asset_field | 将单类型资产数组写入 WebMCP 快照标准属性键
function assignWebMcpAssetField(data, assetType, list) {
  if (assetType === "texture") data.textures = list;
  else if (assetType === "body") data.bodies = list;
  else if (assetType === "trait") data.traits = list;
  else if (assetType === "element") {
    data.elements = list;
    data.elementAssets = list;
  } else if (assetType === "palette") data.palettes = list;
  else if (assetType === "mc_shader") data.mcShaders = list;
  else if (assetType === "mc_postfx") data.mcPostFx = list;
}

// @section webmcp_accelerator_class | WebMCP 多级缓存、并发合并与懒加载加速引擎
export class WebMcpAccelerator {
  // @section accelerator_ctor | 初始化各级 LRU 缓存、并发去重映射与性能遥测状态
  constructor({
    maxClipEntries = 24,
    maxClipBytes = 48 * 1024 * 1024,
    maxArtifactEntries = 48,
    maxArtifactBytes = 32 * 1024 * 1024,
    maxMetaEntries = 256,
    bakeProvider = null
  } = {}) {
    this._bakeProvider = bakeProvider || null;
    this._defaultRegistry = createRegistry();

    this._registryCache = new LruCache({ maxEntries: 32, maxBytes: 0 });
    this._catalogCache = new LruCache({ maxEntries: 64, maxBytes: 0 });
    this._validateCache = new LruCache({ maxEntries: maxMetaEntries, maxBytes: 0 });
    this._compileCache = new LruCache({ maxEntries: maxMetaEntries, maxBytes: 0 });
    this._clipCache = new LruCache({ maxEntries: maxClipEntries, maxBytes: maxClipBytes });
    this._frameCache = new LruCache({
      maxEntries: Math.max(64, maxClipEntries * 4),
      maxBytes: Math.max(8 * 1024 * 1024, Math.floor(maxClipBytes / 2))
    });
    this._audioCache = new LruCache({
      maxEntries: maxClipEntries,
      maxBytes: Math.max(16 * 1024 * 1024, Math.floor(maxClipBytes / 2))
    });
    this._inspectCache = new LruCache({ maxEntries: maxMetaEntries, maxBytes: 0 });
    this._remixCache = new LruCache({ maxEntries: Math.max(32, Math.floor(maxMetaEntries / 2)), maxBytes: 0 });
    this._artifactCache = new LruCache({ maxEntries: maxArtifactEntries, maxBytes: maxArtifactBytes });

    this._inFlight = new Map();
    this._initMetrics();
  }

  // @section accelerator_init_metrics | 初始化全局与分工具调用耗时及命中统计
  _initMetrics() {
    this._metrics = {
      calls: 0,
      cacheHits: 0,
      cacheMisses: 0,
      coalescedHits: 0,
      errors: 0,
      totalMs: 0,
      coldCalls: 0,
      coldTotalMs: 0,
      warmCalls: 0,
      warmTotalMs: 0,
      perTool: Object.create(null)
    };
  }

  // @section accelerator_effective_registry | 合并工程内嵌自定义色板与调用方扩展并获取注册表
  _resolveRegistryForFile(fileObj, customPalettes = [], extraAssets = null) {
    const callerPals = Array.isArray(customPalettes) ? customPalettes : [];
    const inlinePals = Array.isArray(fileObj?.customPalettes) ? fileObj.customPalettes : [];
    const mergedPals = inlinePals.length > 0
      ? (callerPals.length > 0 ? [...callerPals, ...inlinePals] : inlinePals)
      : callerPals;
    const extraList = Array.isArray(extraAssets) ? extraAssets : [];
    return {
      registry: this.getRegistry(mergedPals, extraList),
      mergedPalettes: mergedPals,
      extraList
    };
  }

  // @section accelerator_get_registry | 获取缓存复用或按内容哈希实例化的资产注册表
  getRegistry(customPalettes = [], extraAssets = null) {
    const pals = Array.isArray(customPalettes) ? customPalettes : [];
    const extras = Array.isArray(extraAssets) ? extraAssets : [];
    if (pals.length === 0 && extras.length === 0) {
      return this._defaultRegistry;
    }
    const key = `reg:${stableHashObject(pals)}:${stableHashObject(extras)}`;
    const cached = this._registryCache.get(key);
    if (cached) return cached;
    const reg = createRegistry(pals, extras);
    this._registryCache.set(key, reg, 0);
    return reg;
  }

  // @section accelerator_catalog_snapshot | 构建并缓存预序列化冻结的资产目录快照（支持 8,200+ 节点检索分页）
  getCatalogSnapshot(type = "all", opts = {}) {
    const resolvedType = type || "all";
    if (!CATALOG_TYPES.has(resolvedType)) {
      throw new RangeError(`Invalid catalog type "${resolvedType}". Expected one of: ${[...CATALOG_TYPES].join(", ")}`);
    }
    const {
      compact = true,
      customPalettes = [],
      extraAssets = null,
      q = "",
      family = "",
      tag = "",
      curatedOnly = false,
      offset = 0,
      limit = 50
    } = opts || {};
    const reg = this.getRegistry(customPalettes, extraAssets);
    const isAssetType = REGISTRY_ASSET_TYPE_SET.has(resolvedType);
    let cacheKey;
    let cleanQ = "";
    let cleanFamily = "";
    let cleanTag = "";
    let cleanCurated;
    let safeOffset = 0;
    let safeLimit = 50;
    if (isAssetType) {
      cleanQ = typeof q === "string" ? q.trim() : "";
      cleanFamily = typeof family === "string" ? family.trim() : "";
      cleanTag = typeof tag === "string" ? tag.trim() : "";
      cleanCurated = curatedOnly === true ? true : undefined;
      const hasOffset = opts && opts.offset !== undefined && opts.offset !== null && opts.offset !== "";
      const parsedOff = hasOffset ? Number(offset) : 0;
      safeOffset = parsedOff === Infinity
        ? Number.MAX_SAFE_INTEGER
        : (Number.isFinite(parsedOff) && parsedOff >= 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(parsedOff)) : 0);
      const hasLimit = opts && opts.limit !== undefined && opts.limit !== null && opts.limit !== "";
      const parsedLim = hasLimit ? Number(limit) : Number.NaN;
      safeLimit = Number.isFinite(parsedLim) ? Math.max(0, Math.min(200, Math.floor(parsedLim))) : 50;
    }
    cacheKey = JSON.stringify([
      "cat",
      resolvedType,
      compact ? 1 : 0,
      reg.cacheKey,
      isAssetType ? cleanQ : "",
      isAssetType ? cleanFamily : "",
      isAssetType ? cleanTag : "",
      isAssetType && cleanCurated ? 1 : 0,
      isAssetType ? safeOffset : 0,
      isAssetType ? safeLimit : 0
    ]);

    const hit = this._catalogCache.get(cacheKey);
    if (hit) {
      return { data: hit.data, json: hit.json, cacheKey, cached: true };
    }

    const assetStats = reg.getStats();
    const all = resolvedType === "all";
    const pick = k => all || resolvedType === k;
    const data = {
      format: VFX_FILE_FORMAT,
      pipeline: "pixel",
      presets: PRESET_IDS,
      traitStages: TRAIT_STAGES,
      paletteDerivePresets: Object.keys(PALETTE_DERIVE_PRESETS),
      elementTags: ELEMENTS,
      assetCount: assetStats.total,
      assetStats
    };

    if (pick("node")) {
      data.nodeTypes = [...PIXEL_NODE_TYPES].map(id => ({
        id,
        label: ASSET_ROLE_LABELS[id] || id,
        layer: LAYER_NODE_TYPES.has(id)
      }));
    }

    if (all) {
      for (let i = 0; i < ASSET_TYPES.length; i++) {
        const assetType = ASSET_TYPES[i];
        const items = mergeCuratedAndCustomAssets(reg, assetType)
          .map(item => formatWebMcpAsset(assetType, item, compact));
        assignWebMcpAssetField(data, assetType, items);
      }
    } else if (isAssetType) {
      const page = reg.query(resolvedType, {
        ...(cleanQ ? { q: cleanQ } : {}),
        ...(cleanFamily ? { family: cleanFamily } : {}),
        ...(cleanTag ? { tag: cleanTag } : {}),
        ...(cleanCurated ? { curated: true } : {}),
        offset: safeLimit === 0 ? 0 : safeOffset,
        limit: safeLimit === 0 ? 1 : safeLimit
      });
      const effectiveOffset = safeLimit === 0 ? Math.min(safeOffset, page.total) : page.offset;
      const rawItems = safeLimit === 0
        ? []
        : page.items
          .map(meta => reg.get(resolvedType, meta.id))
          .filter(Boolean);
      const items = rawItems.map(item => formatWebMcpAsset(resolvedType, item, compact));
      const typeTotal = assetStats.byType[resolvedType].total;
      const hasMore = effectiveOffset + items.length < page.total;
      assignWebMcpAssetField(data, resolvedType, items);
      data.total = typeTotal;
      data.filtered = page.total;
      data.offset = effectiveOffset;
      data.limit = safeLimit;
      data.hasMore = hasMore;
      data.facets = page.facets;
      data.assetPagination = {
        total: typeTotal,
        filtered: page.total,
        offset: effectiveOffset,
        limit: safeLimit,
        hasMore
      };
    }

    const frozenData = Object.freeze(data);
    const json = JSON.stringify(frozenData);
    this._catalogCache.set(cacheKey, { data: frozenData, json }, 0);
    return { data: frozenData, json, cacheKey, cached: false };
  }

  // @section accelerator_validate | 校验工程结构并按内容键缓存校验结果与冻结 W3C 信封
  validate(fileObj, { customPalettes = [], extraAssets = null } = {}) {
    const fileHash = fastContentKey(fileObj);
    const { registry } = this._resolveRegistryForFile(fileObj, customPalettes, extraAssets);
    const cacheKey = `val:${registry.cacheKey}:${fileHash}`;
    const hit = this._validateCache.get(cacheKey);
    if (hit) return { result: hit.result, json: hit.cachedJson, envelope: hit.cachedEnvelope, cached: true };
    const result = validateVfxFile(fileObj, registry);
    const errors = result.errors || [];
    const warnings = result.warnings || [];
    const ok = Boolean(result.ok);
    const payloadMiss = { ok, errors, warnings, cached: false };
    const payloadHit = Object.freeze({ ok, errors, warnings, cached: true });
    const missJson = JSON.stringify(payloadMiss);
    const cachedJson = JSON.stringify(payloadHit);
    const cachedEnvelope = Object.freeze({
      content: Object.freeze([Object.freeze({ type: "text", text: cachedJson })]),
      structuredContent: payloadHit
    });
    const entry = { result, missJson, cachedJson, cachedEnvelope };
    this._validateCache.set(cacheKey, entry, 0);
    maybeCacheFrozenKey(_frozenJsonKeyCache, fileObj, fileHash);
    return { result, json: missJson, envelope: null, cached: false };
  }

  // @section accelerator_compile | 编译工程节点图并按渲染语义哈希缓存编译结果
  compile(fileObj, { customPalettes = [], extraAssets = null, _renderHash = null, _registry = null } = {}) {
    const renderHash = _renderHash || hashRenderSemantic(fileObj);
    const registry = _registry || this._resolveRegistryForFile(fileObj, customPalettes, extraAssets).registry;
    const cacheKey = `cmp:${renderHash}:${registry.cacheKey}`;
    const hit = this._compileCache.get(cacheKey);
    if (hit) return { compiled: hit, cached: true, renderHash };
    const compiled = compileVfxFile(fileObj, registry);
    this._compileCache.set(cacheKey, compiled, 0);
    maybeCacheFrozenKey(_frozenRenderKeyCache, fileObj, renderHash);
    return { compiled, cached: false, renderHash };
  }

  // @section accelerator_coalesce | 对相同键的并发异步计算执行单飞去重合并
  coalesce(key, fn) {
    const existing = this._inFlight.get(key);
    if (existing) return existing;
    const promise = Promise.resolve()
      .then(() => fn())
      .finally(() => {
        if (this._inFlight.get(key) === promise) {
          this._inFlight.delete(key);
        }
      });
    this._inFlight.set(key, promise);
    return promise;
  }

  // @section accelerator_coalesce_flagged | 执行单飞去重并返回是否命中并发合并标记
  async _coalesceWithFlag(key, fn) {
    const coalesced = this._inFlight.has(key);
    const value = await this.coalesce(key, fn);
    return { value, coalesced };
  }

  // @section accelerator_render_frame | 优先复用全片缓存否则走单帧渲染快路径
  renderFrame(fileObj, frameIndex = 0, { customPalettes = [], extraAssets = null, whitebox = false, _renderHash = null, _registry = null, _compiled = null } = {}) {
    const renderHash = _renderHash || hashRenderSemantic(fileObj);
    const registry = _registry || this._resolveRegistryForFile(fileObj, customPalettes, extraAssets).registry;
    const compiled = _compiled || this.compile(fileObj, { customPalettes, extraAssets, _renderHash: renderHash, _registry: registry }).compiled;
    const width = compiled.stage.width;
    const height = compiled.stage.height;
    const frameCount = compiled.clip.frameCount;
    const fps = compiled.clip.fps;
    const fIdx = Math.max(0, Math.min(frameCount - 1, Math.floor(Number.isFinite(frameIndex) ? frameIndex : 0)));
    const wbFlag = whitebox ? 1 : 0;

    // Fast path 1: full clip already cached
    const clipKey = `clip:${renderHash}:${registry.cacheKey}:${wbFlag}`;
    const cachedClip = this._clipCache.get(clipKey);
    if (cachedClip && cachedClip.frames && cachedClip.frames[fIdx]) {
      return {
        frame: cachedClip.frames[fIdx],
        width: cachedClip.width,
        height: cachedClip.height,
        fps: cachedClip.fps,
        frameCount: cachedClip.frameCount,
        frameIndex: fIdx,
        cached: true
      };
    }

    // Fast path 2: individual frame already cached
    const frameKey = `frm:${renderHash}:${registry.cacheKey}:${wbFlag}:${fIdx}`;
    const cachedFrame = this._frameCache.get(frameKey);
    if (cachedFrame) {
      return {
        frame: cachedFrame,
        width,
        height,
        fps,
        frameCount,
        frameIndex: fIdx,
        cached: true
      };
    }

    const renderProject = whitebox ? toWhiteboxProject(compiled) : compiled;
    const frame = renderClipFrameSdk(renderProject, registry, fIdx);
    this._frameCache.set(frameKey, frame, width * height * 4 * 2);
    return {
      frame,
      width,
      height,
      fps,
      frameCount,
      frameIndex: fIdx,
      cached: false
    };
  }

  // @section accelerator_render_clip | 带 LRU 缓存、并发单飞与懒加载音频的全片渲染
  async renderClip(fileObj, { customPalettes = [], extraAssets = null, whitebox = false, includeAudio = false, _renderHash = null, _registry = null } = {}) {
    const renderHash = _renderHash || hashRenderSemantic(fileObj);
    const registry = _registry || this._resolveRegistryForFile(fileObj, customPalettes, extraAssets).registry;
    const { compiled } = this.compile(fileObj, { customPalettes, extraAssets, _renderHash: renderHash, _registry: registry });
    const wbFlag = whitebox ? 1 : 0;
    const clipKey = `clip:${renderHash}:${registry.cacheKey}:${wbFlag}`;
    const audioKey = `aud:${renderHash}:${registry.cacheKey}`;

    const cachedRender = this._clipCache.get(clipKey);
    const cachedAudio = includeAudio ? this._audioCache.get(audioKey) : null;
    if (cachedRender && (!includeAudio || cachedAudio)) {
      return {
        render: cachedRender,
        audio: cachedAudio,
        compiled,
        cached: true,
        coalesced: false
      };
    }

    const flightKey = `${clipKey}:a${includeAudio ? 1 : 0}`;
    const { value, coalesced } = await this._coalesceWithFlag(flightKey, async () => {
      const renderProject = whitebox ? toWhiteboxProject(compiled) : compiled;
      let render = this._clipCache.get(clipKey);
      let audio = includeAudio ? this._audioCache.get(audioKey) : null;

      if (!render) {
        if (this._bakeProvider && typeof this._bakeProvider.renderClipAsync === "function") {
          const provRes = await this._bakeProvider.renderClipAsync(renderProject, registry, {
            fileObj,
            whitebox: Boolean(whitebox),
            includeAudio: Boolean(includeAudio)
          });
          if (provRes && Array.isArray(provRes.frames)) {
            render = provRes;
          } else if (provRes && provRes.render && Array.isArray(provRes.render.frames)) {
            render = provRes.render;
            if (includeAudio && provRes.audio && !audio) {
              audio = provRes.audio;
            }
          }
        }
        if (!render) {
          render = renderClipSdk(renderProject, registry);
        }
        const clipBytes = (render.width || 128) * (render.height || 128) * 4 * 2 * (render.frames?.length || 1);
        this._clipCache.set(clipKey, render, clipBytes);
      }

      if (includeAudio && !audio) {
        const { bakeClipAudio } = await import("../audio/clip-audio.js");
        audio = bakeClipAudio(render, compiled, registry);
        const audioBytes = ((audio?.wetL?.byteLength || 0)
          + (audio?.wetR?.byteLength || 0)
          + (audio?.dryL?.byteLength || 0)
          + (audio?.dryR?.byteLength || 0)) || 65536;
        this._audioCache.set(audioKey, audio, audioBytes);
      }

      return { render, audio };
    });

    return {
      render: value.render,
      audio: value.audio,
      compiled,
      cached: false,
      coalesced
    };
  }

  // @section accelerator_inspect | 复用剪辑与音频缓存执行快速或精确质量遥测检查
  async inspect(
    fileObj,
    { mode = "fast", includeAudio = false, perFrame = false, exactLevels, customPalettes = [], extraAssets = null } = {}
  ) {
    const resolvedMode = mode === "full" ? "full" : "fast";
    const useExact = exactLevels !== undefined ? Boolean(exactLevels) : (resolvedMode === "full");
    const renderHash = hashRenderSemantic(fileObj);
    const { registry } = this._resolveRegistryForFile(fileObj, customPalettes, extraAssets);
    const cacheKey = `insp:${renderHash}:${registry.cacheKey}:${resolvedMode}:${includeAudio ? 1 : 0}:${perFrame ? 1 : 0}:${useExact ? 1 : 0}`;

    const hit = this._inspectCache.get(cacheKey);
    if (hit) {
      return { report: hit.report, json: hit.cachedJson, cached: true, coalesced: false };
    }

    const { value: entry, coalesced } = await this._coalesceWithFlag(cacheKey, async () => {
      const { render, audio, compiled } = await this.renderClip(fileObj, {
        customPalettes,
        extraAssets,
        includeAudio,
        _renderHash: renderHash,
        _registry: registry
      });
      const { inspectVfxRender } = await import("../core/inspector.js");
      // In fast mode (exactLevels=false), pass metadata-only project without layers so inspector skips second full render
      const inspectProject = useExact
        ? compiled
        : {
            id: compiled.id,
            name: compiled.name,
            stage: compiled.stage,
            clip: compiled.clip,
            playback: compiled.playback
          };
      const nextReport = inspectVfxRender(render, {
        audio: includeAudio ? audio : null,
        project: inspectProject,
        registry: useExact ? registry : null,
        perFrame: Boolean(perFrame)
      });
      const cachedJson = JSON.stringify({
        ok: true,
        mode: resolvedMode,
        cached: true,
        coalesced: false,
        report: nextReport
      });
      const built = { report: nextReport, cachedJson };
      this._inspectCache.set(cacheKey, built, 0);
      return built;
    });

    return { report: entry.report, json: null, cached: false, coalesced };
  }

  // @section accelerator_preview | 按单帧或稀疏子集快速生成并缓存 PNG 预览图
  async preview(
    fileObj,
    {
      frameIndex = null,
      frames = null,
      cols = 4,
      scale = 1,
      includeBase64 = false,
      whitebox = false,
      customPalettes = [],
      extraAssets = null
    } = {}
  ) {
    const renderHash = hashRenderSemantic(fileObj);
    const { registry } = this._resolveRegistryForFile(fileObj, customPalettes, extraAssets);
    const { compiled } = this.compile(fileObj, { customPalettes, extraAssets, _renderHash: renderHash, _registry: registry });
    const W = compiled.stage.width;
    const H = compiled.stage.height;
    const frameCount = compiled.clip.frameCount;
    const fps = compiled.clip.fps;
    const safeScale = Math.max(1, Math.min(4, Math.round(Number.isFinite(scale) ? scale : 1)));
    const safeCols = Math.max(1, Math.min(16, Math.round(Number.isFinite(cols) ? cols : 4)));
    const indices = resolvePreviewIndices(frameCount, frameIndex, frames);
    const wbFlag = whitebox ? 1 : 0;

    const cacheKey = `prv:${renderHash}:${registry.cacheKey}:${wbFlag}:${safeScale}:${safeCols}:${indices.join(",")}`;
    const cached = this._artifactCache.get(cacheKey);
    if (cached) {
      if (includeBase64 && !cached.base64) {
        cached.base64 = encodeBase64Fast(cached.bytes);
      }
      let preJson = null;
      if (includeBase64) {
        if (!cached.jsonWithB64) {
          cached.jsonWithB64 = JSON.stringify({
            ok: true,
            width: cached.width,
            height: cached.height,
            frameCount: cached.frameCount,
            fps: cached.fps,
            renderedFrames: cached.renderedFrames,
            mimeType: cached.mimeType,
            byteLength: cached.bytes.byteLength,
            base64: cached.base64,
            cached: true,
            coalesced: false
          });
        }
        preJson = cached.jsonWithB64;
      } else {
        if (!cached.jsonNoB64) {
          cached.jsonNoB64 = JSON.stringify({
            ok: true,
            width: cached.width,
            height: cached.height,
            frameCount: cached.frameCount,
            fps: cached.fps,
            renderedFrames: cached.renderedFrames,
            mimeType: cached.mimeType,
            byteLength: cached.bytes.byteLength,
            cached: true,
            coalesced: false
          });
        }
        preJson = cached.jsonNoB64;
      }
      return {
        width: cached.width,
        height: cached.height,
        frameCount: cached.frameCount,
        fps: cached.fps,
        renderedFrames: cached.renderedFrames,
        mimeType: cached.mimeType,
        bytes: cached.bytes,
        ...(includeBase64 ? { base64: cached.base64 } : {}),
        json: preJson,
        cached: true,
        coalesced: false
      };
    }

    const { value: entry, coalesced } = await this._coalesceWithFlag(cacheKey, async () => {
      const clipKey = `clip:${renderHash}:${registry.cacheKey}:${wbFlag}`;
      const cachedClip = this._clipCache.get(clipKey);
      let rawFrames;

      if (cachedClip && Array.isArray(cachedClip.frames)) {
        rawFrames = indices.map(i => cachedClip.frames[i]);
      } else if (indices.length === 1) {
        const one = this.renderFrame(fileObj, indices[0], {
          customPalettes,
          extraAssets,
          whitebox,
          _renderHash: renderHash,
          _registry: registry,
          _compiled: compiled
        });
        rawFrames = [one.frame];
      } else {
        const renderProject = whitebox ? toWhiteboxProject(compiled) : compiled;
        const missing = [];
        const resolved = new Map();
        for (let i = 0; i < indices.length; i++) {
          const idx = indices[i];
          const fk = `frm:${renderHash}:${registry.cacheKey}:${wbFlag}:${idx}`;
          const fHit = this._frameCache.get(fk);
          if (fHit) resolved.set(idx, fHit);
          else if (!missing.includes(idx)) missing.push(idx);
        }
        if (missing.length > 0) {
          const sub = renderClipFramesSdk(renderProject, registry, missing);
          const frameBytes = W * H * 4 * 2;
          for (let i = 0; i < missing.length; i++) {
            const idx = missing[i];
            const fr = sub.frames[i];
            resolved.set(idx, fr);
            this._frameCache.set(`frm:${renderHash}:${registry.cacheKey}:${wbFlag}:${idx}`, fr, frameBytes);
          }
        }
        rawFrames = indices.map(idx => resolved.get(idx));
      }

      const [{ composeRenderFramesRgba }, { encodePngRgba }] = await Promise.all([
        import("../export/gif.js"),
        import("../export/apng.js")
      ]);
      const rgbaFrames = composeRenderFramesRgba({ width: W, height: H, frames: rawFrames });
      const packed = packPreviewGridRgba(rgbaFrames, W, H, safeCols);
      const bytes = encodePngRgba(packed.rgba, packed.width, packed.height, { scale: safeScale });
      const built = {
        width: packed.width * safeScale,
        height: packed.height * safeScale,
        frameCount,
        fps,
        renderedFrames: indices,
        mimeType: "image/png",
        bytes,
        base64: includeBase64 ? encodeBase64Fast(bytes) : null,
        jsonWithB64: null,
        jsonNoB64: null
      };
      this._artifactCache.set(cacheKey, built, bytes.byteLength);
      return built;
    });

    if (includeBase64 && !entry.base64) {
      entry.base64 = encodeBase64Fast(entry.bytes);
    }
    return {
      width: entry.width,
      height: entry.height,
      frameCount: entry.frameCount,
      fps: entry.fps,
      renderedFrames: entry.renderedFrames,
      mimeType: entry.mimeType,
      bytes: entry.bytes,
      ...(includeBase64 ? { base64: entry.base64 } : {}),
      json: null,
      cached: false,
      coalesced
    };
  }

  // @section accelerator_remix | 懒加载变体引擎并缓存确定性多变体生成结果
  async remix(fileObj, { count = 6, seed = 1, vary, customPalettes = [], extraAssets = null } = {}) {
    const safeCount = Math.max(1, Math.min(24, Math.round(Number.isFinite(count) ? count : 6)));
    const safeSeed = Number.isFinite(seed) ? (seed >>> 0) : 1;
    const varyOpts = normalizeVaryOptions(vary);
    const fileHash = stableHashObject(fileObj);
    const { registry } = this._resolveRegistryForFile(fileObj, customPalettes, extraAssets);
    const cacheKey = `rmx:${fileHash}:${registry.cacheKey}:${safeCount}:${safeSeed}:${stableHashObject(varyOpts)}`;

    const hit = this._remixCache.get(cacheKey);
    if (hit) {
      return { variants: hit, cached: true };
    }

    const { remixVfxFile } = await import("../core/remix.js");
    const res = remixVfxFile(fileObj, registry, {
      count: safeCount,
      seed: safeSeed,
      ...varyOpts
    });
    const variants = Array.isArray(res?.variants) ? res.variants : [];
    this._remixCache.set(cacheKey, variants, 0);
    return { variants, cached: false };
  }

  // @section accelerator_export_artifact | 复用剪辑缓存懒加载导出多格式二进制产物
  async exportArtifact(
    fileObj,
    {
      format = "gif",
      scale = 1,
      trim = false,
      bg = null,
      engine = "aseprite",
      includeBase64 = true,
      customPalettes = [],
      extraAssets = null
    } = {}
  ) {
    const fmt = String(format || "gif").toLowerCase();
    if (!EXPORT_FORMATS.has(fmt)) {
      throw new RangeError(`Unsupported export format "${format}". Expected one of: png, gif, apng, atlas, mc3d, wav`);
    }
    const safeScale = Math.max(1, Math.min(4, Math.round(Number.isFinite(scale) ? scale : 1)));
    const bgRgb = parseBgRgb(bg);
    const engineKey = Array.isArray(engine) ? engine.join(",") : String(engine || "aseprite");
    const renderHash = fmt === "mc3d" ? fastContentKey(fileObj) : hashRenderSemantic(fileObj);
    const { registry, mergedPalettes, extraList } = this._resolveRegistryForFile(fileObj, customPalettes, extraAssets);
    const slug = sanitizeSlug(fileObj?.id || fileObj?.name || "vfx");

    const cacheKey = `exp:${renderHash}:${registry.cacheKey}:${fmt}:${safeScale}:${trim ? 1 : 0}:${bgRgb ? bgRgb.join(",") : "none"}:${engineKey}:${fmt === "atlas" || fmt === "mc3d" ? slug : ""}`;
    const cached = this._artifactCache.get(cacheKey);
    if (cached) {
      if (includeBase64 && !cached.base64) {
        cached.base64 = encodeBase64Fast(cached.bytes);
      }
      const outFilename = fmt === "mc3d" ? cached.filename : (
        fmt === "wav" ? `${slug}_sfx.wav`
          : fmt === "atlas" ? `${slug}_atlas.png`
            : `${slug}.${fmt}`
      );
      let preJson = null;
      if (outFilename === cached.filename) {
        if (includeBase64) {
          if (!cached.jsonWithB64) {
            cached.jsonWithB64 = JSON.stringify({
              ok: true,
              format: cached.format,
              mimeType: cached.mimeType,
              filename: cached.filename,
              byteLength: cached.bytes.byteLength,
              ...(cached.manifest !== undefined ? { manifest: cached.manifest } : {}),
              base64: cached.base64,
              cached: true,
              coalesced: false
            });
          }
          preJson = cached.jsonWithB64;
        } else {
          if (!cached.jsonNoB64) {
            cached.jsonNoB64 = JSON.stringify({
              ok: true,
              format: cached.format,
              mimeType: cached.mimeType,
              filename: cached.filename,
              byteLength: cached.bytes.byteLength,
              ...(cached.manifest !== undefined ? { manifest: cached.manifest } : {}),
              cached: true,
              coalesced: false
            });
          }
          preJson = cached.jsonNoB64;
        }
      }
      return {
        format: cached.format,
        mimeType: cached.mimeType,
        filename: outFilename,
        bytes: cached.bytes,
        ...(cached.manifest !== undefined ? { manifest: cached.manifest } : {}),
        ...(includeBase64 ? { base64: cached.base64 } : {}),
        json: preJson,
        cached: true,
        coalesced: false
      };
    }

    const { value: entry, coalesced } = await this._coalesceWithFlag(cacheKey, async () => {
      let bytes;
      let mimeType;
      let filename;
      let manifest;

      if (fmt === "mc3d") {
        const { exportMc3dPackZip } = await import("../mc3d/pack-builder.js");
        const res = exportMc3dPackZip(fileObj, {
          registry,
          customPalettes: mergedPalettes,
          extraAssets: extraList
        });
        bytes = res.bytes;
        mimeType = "application/zip";
        filename = res.filename || `${slug}_mc3d.zip`;
        manifest = res.summary;
      } else if (fmt === "wav") {
        const { audio } = await this.renderClip(fileObj, {
          customPalettes,
          extraAssets,
          includeAudio: true,
          _renderHash: renderHash,
          _registry: registry
        });
        const { encodeWavPcm16Bytes } = await import("../mc3d/pack-builder.js");
        bytes = encodeWavPcm16Bytes(audio.wetL, audio.wetR, audio.sr || 44100);
        mimeType = "audio/wav";
        filename = `${slug}_sfx.wav`;
      } else {
        const { render, compiled } = await this.renderClip(fileObj, {
          customPalettes,
          extraAssets,
          _renderHash: renderHash,
          _registry: registry
        });
        const exp = await import("../export/index.js");
        let rgbaFrames;
        if (!bgRgb && render._cachedRgbaFrames) {
          rgbaFrames = render._cachedRgbaFrames;
        } else {
          rgbaFrames = exp.composeRenderFramesRgba(render, { bgRgb });
          if (!bgRgb && render && typeof render === "object") {
            render._cachedRgbaFrames = rgbaFrames;
          }
        }

        if (fmt === "gif") {
          bytes = exp.encodeGifRgbaFrames(rgbaFrames, render.width, render.height, {
            fps: render.fps,
            scale: safeScale,
            bgRgb,
            transparentBg: !bgRgb
          });
          mimeType = "image/gif";
          filename = `${slug}.gif`;
        } else if (fmt === "apng") {
          bytes = exp.encodeApngRgbaFrames(rgbaFrames, render.width, render.height, {
            fps: render.fps,
            scale: safeScale
          });
          mimeType = "image/apng";
          filename = `${slug}.apng`;
        } else if (fmt === "png") {
          const packed = exp.packSpriteSheet(rgbaFrames, render.width, render.height, {
            trim: Boolean(trim),
            scale: safeScale
          });
          bytes = exp.encodePngRgba(packed.rgba, packed.sheetWidth, packed.sheetHeight, { scale: 1 });
          mimeType = "image/png";
          filename = `${slug}.png`;
        } else {
          // fmt === "atlas"
          const packed = exp.packSpriteSheet(rgbaFrames, render.width, render.height, {
            trim: Boolean(trim),
            scale: safeScale
          });
          bytes = exp.encodePngRgba(packed.rgba, packed.sheetWidth, packed.sheetHeight, { scale: 1 });
          mimeType = "image/png";
          filename = `${slug}_atlas.png`;
          const formats = Array.isArray(engine)
            ? engine
            : String(engine || "aseprite").split(",").map(s => s.trim()).filter(Boolean);
          manifest = exp.buildEngineExports(packed, {
            formats: formats.length > 0 ? formats : ["aseprite"],
            imageName: filename,
            fps: render.fps,
            name: slug,
            loop: compiled.playback?.mode === "loop",
            anchor: compiled.anchor || null
          });
        }
      }

      const built = {
        format: fmt,
        mimeType,
        filename,
        bytes,
        manifest,
        base64: includeBase64 ? encodeBase64Fast(bytes) : null,
        jsonWithB64: null,
        jsonNoB64: null
      };
      this._artifactCache.set(cacheKey, built, bytes.byteLength);
      return built;
    });

    if (includeBase64 && !entry.base64) {
      entry.base64 = encodeBase64Fast(entry.bytes);
    }
    return {
      format: entry.format,
      mimeType: entry.mimeType,
      filename: entry.filename,
      bytes: entry.bytes,
      ...(entry.manifest !== undefined ? { manifest: entry.manifest } : {}),
      ...(includeBase64 ? { base64: entry.base64 } : {}),
      json: null,
      cached: false,
      coalesced
    };
  }

  // @section accelerator_acquire_tool_stats | 预分配单工具统计槽位以消除热路径字典查找
  acquireToolStats(toolName) {
    const key = typeof toolName === "string" && toolName ? toolName : "unknown";
    let pt = this._metrics.perTool[key];
    if (!pt) {
      pt = {
        calls: 0,
        cacheHits: 0,
        cacheMisses: 0,
        coalescedHits: 0,
        errors: 0,
        totalMs: 0,
        coldCalls: 0,
        coldTotalMs: 0,
        warmCalls: 0,
        warmTotalMs: 0,
        lastMs: 0
      };
      this._metrics.perTool[key] = pt;
    }
    return pt;
  }

  // @section accelerator_record_call_direct | 使用预绑定统计槽位零查找记录单次调用遥测
  recordCallDirect(toolName, ptRef, durationMs, cacheHit, coalesced, error) {
    const ms = durationMs >= 0 ? durationMs : 0;
    const m = this._metrics;
    m.calls += 1;
    m.totalMs += ms;
    if (error) m.errors += 1;
    if (cacheHit) {
      m.cacheHits += 1;
      m.warmCalls += 1;
      m.warmTotalMs += ms;
    } else if (coalesced) {
      m.warmCalls += 1;
      m.warmTotalMs += ms;
    } else {
      m.cacheMisses += 1;
      m.coldCalls += 1;
      m.coldTotalMs += ms;
    }
    if (coalesced) m.coalescedHits += 1;

    let pt = ptRef;
    if (!pt || m.perTool[toolName] !== pt) {
      pt = this.acquireToolStats(toolName);
    }
    pt.calls += 1;
    pt.totalMs += ms;
    pt.lastMs = ms;
    if (error) pt.errors += 1;
    if (cacheHit) {
      pt.cacheHits += 1;
      pt.warmCalls += 1;
      pt.warmTotalMs += ms;
    } else if (coalesced) {
      pt.warmCalls += 1;
      pt.warmTotalMs += ms;
    } else {
      pt.cacheMisses += 1;
      pt.coldCalls += 1;
      pt.coldTotalMs += ms;
    }
    if (coalesced) pt.coalescedHits += 1;
    return pt;
  }

  // @section accelerator_record_call | 记录单次工具调用的延迟、冷热命中与合并统计
  recordCall(toolName, durationMs, { cacheHit = false, coalesced = false, error = false } = {}) {
    const ms = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
    const key = typeof toolName === "string" && toolName ? toolName : "unknown";
    this.recordCallDirect(key, this._metrics.perTool[key], ms, Boolean(cacheHit), Boolean(coalesced), Boolean(error));
  }

  // @section accelerator_get_metrics | 聚合输出全局延迟、冷热加速比与各缓存遥测快照
  getMetrics() {
    const m = this._metrics;
    const avgMs = m.calls > 0 ? roundNum(m.totalMs / m.calls, 3) : 0;
    const coldAvgMs = m.coldCalls > 0 ? roundNum(m.coldTotalMs / m.coldCalls, 3) : 0;
    const warmAvgMs = m.warmCalls > 0 ? roundNum(m.warmTotalMs / m.warmCalls, 3) : 0;
    const speedupEstimate = (coldAvgMs > 0 && warmAvgMs > 0)
      ? roundNum(coldAvgMs / warmAvgMs, 2)
      : (coldAvgMs > 0 && m.warmCalls > 0 ? roundNum(coldAvgMs / 0.005, 2) : 1);

    const perTool = {};
    for (const [name, pt] of Object.entries(m.perTool)) {
      perTool[name] = {
        calls: pt.calls,
        cacheHits: pt.cacheHits,
        cacheMisses: pt.cacheMisses,
        coalescedHits: pt.coalescedHits,
        errors: pt.errors,
        hitRate: pt.calls > 0 ? roundNum(pt.cacheHits / pt.calls, 4) : 0,
        avgMs: pt.calls > 0 ? roundNum(pt.totalMs / pt.calls, 3) : 0,
        coldAvgMs: pt.coldCalls > 0 ? roundNum(pt.coldTotalMs / pt.coldCalls, 3) : 0,
        warmAvgMs: pt.warmCalls > 0 ? roundNum(pt.warmTotalMs / pt.warmCalls, 3) : 0,
        lastMs: roundNum(pt.lastMs, 3)
      };
    }

    return {
      calls: m.calls,
      cacheHits: m.cacheHits,
      cacheMisses: m.cacheMisses,
      coalescedHits: m.coalescedHits,
      errors: m.errors,
      hitRate: m.calls > 0 ? roundNum(m.cacheHits / m.calls, 4) : 0,
      avgMs,
      coldAvgMs,
      warmAvgMs,
      speedupEstimate,
      perTool,
      caches: {
        registry: this._registryCache.stats(),
        catalog: this._catalogCache.stats(),
        validate: this._validateCache.stats(),
        compile: this._compileCache.stats(),
        clip: this._clipCache.stats(),
        frame: this._frameCache.stats(),
        audio: this._audioCache.stats(),
        inspect: this._inspectCache.stats(),
        remix: this._remixCache.stats(),
        artifact: this._artifactCache.stats()
      }
    };
  }

  // @section accelerator_clear_caches | 清空全部多级 LRU 缓存释放内存
  clearCaches() {
    this._registryCache.clear();
    this._catalogCache.clear();
    this._validateCache.clear();
    this._compileCache.clear();
    this._clipCache.clear();
    this._frameCache.clear();
    this._audioCache.clear();
    this._inspectCache.clear();
    this._remixCache.clear();
    this._artifactCache.clear();
  }

  // @section accelerator_reset_metrics | 重置全部工具调用延迟与命中遥测计数器
  resetMetrics() {
    this._initMetrics();
  }
}
