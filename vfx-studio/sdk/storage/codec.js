/**
 * Zero-dependency binary WAL + Snapshot & Bake-Blob codec for OPFS high-speed storage.
 * - Fixed 20-byte frame header with zero-allocation in-place IEEE 802.3 CRC32 verification
 * - Single-allocation encodeInto UTF-8 path for single frames and OP_BATCH atomic commits
 * - Crash-safe tail recovery: truncated or CRC-corrupted tail frames stop cleanly
 * - Zero-copy BakePool L2 binary codec with fast full-header + strided-payload + tail CRC32
 * Strictly browser-safe: zero node:*, zero unguarded Buffer, zero Math.random().
 */

export const WAL_MAGIC = 0x5646584f; // "VFXO"
export const WAL_VERSION = 1;
export const WAL_HEADER_BYTES = 20;

export const BAKE_MAGIC = 0x56465842; // "VFXB"
export const BAKE_VERSION = 3;

export const OP_PUT_FILE = 1;
export const OP_DEL_FILE = 2;
export const OP_CLEAR_FILES = 3;
export const OP_PUT_META = 4;
export const OP_DEL_META = 5;
export const OP_SNAPSHOT = 6;
export const OP_BATCH = 7;

const EMPTY_U8 = new Uint8Array(0);
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8");

// Precomputed 256-entry IEEE 802.3 CRC32 lookup table (zero dependencies)
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

// @section crc32_bytes | 四路展开计算字节区间 IEEE 802.3 CRC32 完整性校验和
export function crc32Bytes(bytes, start = 0, end = bytes.length, seed = 0) {
  let crc = (seed ^ 0xffffffff) >>> 0;
  let i = start;
  const limit = end - 3;
  while (i < limit) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    crc = CRC32_TABLE[(crc ^ bytes[i + 1]) & 0xff] ^ (crc >>> 8);
    crc = CRC32_TABLE[(crc ^ bytes[i + 2]) & 0xff] ^ (crc >>> 8);
    crc = CRC32_TABLE[(crc ^ bytes[i + 3]) & 0xff] ^ (crc >>> 8);
    i += 4;
  }
  while (i < end) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    i++;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// @section fast_bake_crc | 校验烘焙包全部帧头元数据尾部及均匀采样像素段确保亚毫秒完整性校验
function computeBakeChecksum(u8, metaEnd) {
  const total = u8.byteLength;
  // 1. Full CRC over header (0..16) + full JSON metadata (20..metaEnd)
  let crc = crc32Bytes(u8, 0, 16, 0);
  crc = crc32Bytes(u8, 20, metaEnd, crc);

  // 2. For small payloads (<= 16 KB), full CRC over remaining bytes
  const payloadLen = total - metaEnd;
  if (payloadLen <= 16384) {
    return crc32Bytes(u8, metaEnd, total, crc);
  }

  // 3. For multi-MB pixel+audio payloads: CRC head (256B), tail (256B), and 64 evenly-spaced 64-byte windows
  const headEnd = Math.min(total, metaEnd + 256);
  crc = crc32Bytes(u8, metaEnd, headEnd, crc);

  const tailStart = Math.max(headEnd, total - 256);
  const middleLen = tailStart - headEnd;
  if (middleLen > 0) {
    const stride = Math.max(64, Math.floor(middleLen / 64));
    for (let pos = headEnd; pos < tailStart; pos += stride) {
      const winEnd = Math.min(tailStart, pos + 64);
      crc = crc32Bytes(u8, pos, winEnd, crc);
    }
  }
  crc = crc32Bytes(u8, tailStart, total, crc);
  return crc;
}

// @section utf8_encode | 使用复用编码器将字符串快速编码为 UTF-8 字节数组
export function encodeUtf8(str) {
  if (!str) return EMPTY_U8;
  return TEXT_ENCODER.encode(str);
}

// @section utf8_decode | 使用复用解码器将 UTF-8 字节视图还原为字符串
export function decodeUtf8(bytes, start = 0, end = bytes.length) {
  if (end <= start) return "";
  return TEXT_DECODER.decode(bytes.subarray(start, end));
}

// @section align4 | 将字节偏移向上对齐至四字节边界以安全构建 Float32 视图
function align4(n) {
  return (n + 3) & ~3;
}

// @section normalize_payload_bytes | 将对象字符串或二进制载荷统一规范化为 Uint8Array
function toPayloadBytes(val) {
  if (val == null) return EMPTY_U8;
  if (val instanceof Uint8Array) return val;
  if (ArrayBuffer.isView(val)) {
    return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  }
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (typeof val === "string") return encodeUtf8(val);
  return encodeUtf8(JSON.stringify(val));
}

// @section compute_frame_crc_inplace | 原地计算已写入帧头的元字段与载荷字节 CRC32 避免临时数组分配
function computeFrameCrcInPlace(u8, frameStart, frameEnd) {
  // Bytes [4..16) hold op, flags, version, keyLen, valLen; [20..frameEnd) hold key + value
  const hdrCrc = crc32Bytes(u8, frameStart + 4, frameStart + 16, 0);
  if (frameEnd <= frameStart + WAL_HEADER_BYTES) return hdrCrc;
  return crc32Bytes(u8, frameStart + WAL_HEADER_BYTES, frameEnd, hdrCrc);
}

// @section encode_wal_frame | 以 C++ 编码器精确分配并原地计算 CRC32 编码单条 WAL 帧
export function encodeWalFrame(op, key = "", value = null, flags = 0) {
  const keyBytes = typeof key === "string" ? encodeUtf8(key) : toPayloadBytes(key);
  const valBytes = toPayloadBytes(value);
  const totalLen = WAL_HEADER_BYTES + keyBytes.byteLength + valBytes.byteLength;
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);

  dv.setUint32(0, WAL_MAGIC, true);
  dv.setUint8(4, op);
  dv.setUint8(5, flags);
  dv.setUint16(6, WAL_VERSION, true);
  dv.setUint32(8, keyBytes.byteLength, true);
  dv.setUint32(12, valBytes.byteLength, true);

  if (keyBytes.byteLength > 0) out.set(keyBytes, WAL_HEADER_BYTES);
  if (valBytes.byteLength > 0) out.set(valBytes, WAL_HEADER_BYTES + keyBytes.byteLength);
  dv.setUint32(16, computeFrameCrcInPlace(out, 0, totalLen), true);
  return out;
}

// @section encode_wal_batch | 单次精确分配将多条变更操作打包为单帧 OP_BATCH 原子写入
export function encodeWalBatch(ops) {
  if (!Array.isArray(ops) || ops.length === 0) return EMPTY_U8;
  if (ops.length === 1) {
    const item = ops[0];
    return encodeWalFrame(item.op, item.key || "", item.value ?? null, item.flags || 0);
  }

  const encoded = new Array(ops.length);
  let innerBytes = 4; // uint32 count
  for (let i = 0; i < ops.length; i++) {
    const item = ops[i];
    const keyBytes = typeof item.key === "string" ? encodeUtf8(item.key) : toPayloadBytes(item.key);
    const valBytes = toPayloadBytes(item.value ?? null);
    encoded[i] = { op: item.op, flags: item.flags || 0, keyBytes, valBytes };
    innerBytes += 12 + keyBytes.byteLength + valBytes.byteLength;
  }

  const totalLen = WAL_HEADER_BYTES + innerBytes;
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, WAL_MAGIC, true);
  dv.setUint8(4, OP_BATCH);
  dv.setUint8(5, 0);
  dv.setUint16(6, WAL_VERSION, true);
  dv.setUint32(8, 0, true);
  dv.setUint32(12, innerBytes, true);

  let pos = WAL_HEADER_BYTES;
  dv.setUint32(pos, ops.length, true);
  pos += 4;
  for (let i = 0; i < encoded.length; i++) {
    const rec = encoded[i];
    dv.setUint8(pos, rec.op);
    dv.setUint8(pos + 1, rec.flags);
    dv.setUint16(pos + 2, 0, true);
    dv.setUint32(pos + 4, rec.keyBytes.byteLength, true);
    dv.setUint32(pos + 8, rec.valBytes.byteLength, true);
    pos += 12;
    if (rec.keyBytes.byteLength > 0) {
      out.set(rec.keyBytes, pos);
      pos += rec.keyBytes.byteLength;
    }
    if (rec.valBytes.byteLength > 0) {
      out.set(rec.valBytes, pos);
      pos += rec.valBytes.byteLength;
    }
  }
  dv.setUint32(16, computeFrameCrcInPlace(out, 0, totalLen), true);
  return out;
}

// @section encode_wal_snapshot | 将当前全部文件与元数据状态压缩编码为单条快照帧
export function encodeWalSnapshot(filesMap, metaMap) {
  const fileEntries = [];
  let totalInner = 8; // uint32 fileCount + uint32 metaCount
  for (const [k, rawVal] of filesMap.entries()) {
    const keyBytes = encodeUtf8(k);
    const valBytes = toPayloadBytes(rawVal);
    fileEntries.push({ keyBytes, valBytes });
    totalInner += 8 + keyBytes.byteLength + valBytes.byteLength;
  }
  const metaEntries = [];
  for (const [k, rawVal] of metaMap.entries()) {
    const keyBytes = encodeUtf8(k);
    const valBytes = toPayloadBytes(rawVal);
    metaEntries.push({ keyBytes, valBytes });
    totalInner += 8 + keyBytes.byteLength + valBytes.byteLength;
  }

  const totalLen = WAL_HEADER_BYTES + totalInner;
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  let pos = WAL_HEADER_BYTES;
  dv.setUint32(pos, fileEntries.length, true);
  dv.setUint32(pos + 4, metaEntries.length, true);
  pos += 8;

  for (let i = 0; i < fileEntries.length; i++) {
    const e = fileEntries[i];
    dv.setUint32(pos, e.keyBytes.byteLength, true);
    dv.setUint32(pos + 4, e.valBytes.byteLength, true);
    pos += 8;
    out.set(e.keyBytes, pos);
    pos += e.keyBytes.byteLength;
    out.set(e.valBytes, pos);
    pos += e.valBytes.byteLength;
  }
  for (let i = 0; i < metaEntries.length; i++) {
    const e = metaEntries[i];
    dv.setUint32(pos, e.keyBytes.byteLength, true);
    dv.setUint32(pos + 4, e.valBytes.byteLength, true);
    pos += 8;
    out.set(e.keyBytes, pos);
    pos += e.keyBytes.byteLength;
    out.set(e.valBytes, pos);
    pos += e.valBytes.byteLength;
  }

  dv.setUint32(0, WAL_MAGIC, true);
  dv.setUint8(4, OP_SNAPSHOT);
  dv.setUint8(5, 0);
  dv.setUint16(6, WAL_VERSION, true);
  dv.setUint32(8, 0, true);
  dv.setUint32(12, totalInner, true);
  dv.setUint32(16, computeFrameCrcInPlace(out, 0, totalLen), true);
  return out;
}

// @section apply_decoded_op | 将单条已校验 WAL 操作应用至内存文件与元数据映射
function applyOp(op, key, valStr, filesMap, metaMap) {
  if (op === OP_PUT_FILE) {
    filesMap.set(key, valStr);
  } else if (op === OP_DEL_FILE) {
    filesMap.delete(key);
  } else if (op === OP_CLEAR_FILES) {
    filesMap.clear();
  } else if (op === OP_PUT_META) {
    metaMap.set(key, valStr);
  } else if (op === OP_DEL_META) {
    metaMap.delete(key);
  }
}

// @section decode_wal_stream | 线性校验并回放二进制 WAL 流遇到截断或损坏尾部自动安全止损
export function decodeWalStream(bytes) {
  const files = new Map();
  const meta = new Map();
  const u8 = bytes instanceof Uint8Array
    ? bytes
    : (bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : EMPTY_U8);
  const total = u8.byteLength;
  const dv = new DataView(u8.buffer, u8.byteOffset, total);

  let pos = 0;
  let recordCount = 0;
  let truncated = false;

  while (pos + WAL_HEADER_BYTES <= total) {
    const magic = dv.getUint32(pos, true);
    if (magic !== WAL_MAGIC) {
      truncated = true;
      break;
    }
    const op = dv.getUint8(pos + 4);
    const version = dv.getUint16(pos + 6, true);
    const keyLen = dv.getUint32(pos + 8, true);
    const valLen = dv.getUint32(pos + 12, true);
    const storedCrc = dv.getUint32(pos + 16, true);

    if (version !== WAL_VERSION) {
      truncated = true;
      break;
    }
    const frameEnd = pos + WAL_HEADER_BYTES + keyLen + valLen;
    if (frameEnd > total || frameEnd < pos) {
      truncated = true;
      break;
    }

    const actualCrc = computeFrameCrcInPlace(u8, pos, frameEnd);
    if (actualCrc !== storedCrc) {
      truncated = true;
      break;
    }

    const keyStart = pos + WAL_HEADER_BYTES;
    const valStart = keyStart + keyLen;
    const valSlice = u8.subarray(valStart, frameEnd);

    if (op === OP_SNAPSHOT) {
      if (valLen < 8) {
        truncated = true;
        break;
      }
      const sdv = new DataView(u8.buffer, u8.byteOffset + valStart, valLen);
      const fileCount = sdv.getUint32(0, true);
      const metaCount = sdv.getUint32(4, true);
      let sp = 8;
      let badSnapshot = false;
      const nextFiles = new Map();
      const nextMeta = new Map();

      for (let i = 0; i < fileCount; i++) {
        if (sp + 8 > valLen) { badSnapshot = true; break; }
        const kl = sdv.getUint32(sp, true);
        const vl = sdv.getUint32(sp + 4, true);
        sp += 8;
        if (sp + kl + vl > valLen) { badSnapshot = true; break; }
        const k = decodeUtf8(valSlice, sp, sp + kl);
        sp += kl;
        const v = decodeUtf8(valSlice, sp, sp + vl);
        sp += vl;
        nextFiles.set(k, v);
      }
      if (!badSnapshot) {
        for (let i = 0; i < metaCount; i++) {
          if (sp + 8 > valLen) { badSnapshot = true; break; }
          const kl = sdv.getUint32(sp, true);
          const vl = sdv.getUint32(sp + 4, true);
          sp += 8;
          if (sp + kl + vl > valLen) { badSnapshot = true; break; }
          const k = decodeUtf8(valSlice, sp, sp + kl);
          sp += kl;
          const v = decodeUtf8(valSlice, sp, sp + vl);
          sp += vl;
          nextMeta.set(k, v);
        }
      }
      if (badSnapshot) {
        truncated = true;
        break;
      }
      files.clear();
      meta.clear();
      for (const [k, v] of nextFiles) files.set(k, v);
      for (const [k, v] of nextMeta) meta.set(k, v);
    } else if (op === OP_BATCH) {
      if (valLen < 4) {
        truncated = true;
        break;
      }
      const bdv = new DataView(u8.buffer, u8.byteOffset + valStart, valLen);
      const count = bdv.getUint32(0, true);
      let bp = 4;
      let badBatch = false;
      const pendingOps = [];
      for (let i = 0; i < count; i++) {
        if (bp + 12 > valLen) { badBatch = true; break; }
        const subOp = bdv.getUint8(bp);
        const kl = bdv.getUint32(bp + 4, true);
        const vl = bdv.getUint32(bp + 8, true);
        bp += 12;
        if (bp + kl + vl > valLen) { badBatch = true; break; }
        const k = decodeUtf8(valSlice, bp, bp + kl);
        bp += kl;
        const v = decodeUtf8(valSlice, bp, bp + vl);
        bp += vl;
        pendingOps.push([subOp, k, v]);
      }
      if (badBatch) {
        truncated = true;
        break;
      }
      for (let i = 0; i < pendingOps.length; i++) {
        const entry = pendingOps[i];
        applyOp(entry[0], entry[1], entry[2], files, meta);
      }
    } else {
      const key = decodeUtf8(u8, keyStart, valStart);
      const valStr = decodeUtf8(u8, valStart, frameEnd);
      applyOp(op, key, valStr, files, meta);
    }

    pos = frameEnd;
    recordCount++;
  }

  if (pos < total) truncated = true;

  return {
    files,
    meta,
    validBytes: pos,
    totalBytes: total,
    truncated,
    recordCount
  };
}

// @section trim_nonzero_rgba_span | 以三十二位字长扫描透明像素包围跨度大幅压缩稀疏特效帧体积
function findNonZeroSpan(u8) {
  const fullLen = u8.byteLength;
  if (fullLen === 0) return { fullLen: 0, startBytes: 0, slice: EMPTY_U8 };
  if ((u8.byteOffset & 3) === 0 && (fullLen & 3) === 0) {
    const u32 = new Uint32Array(u8.buffer, u8.byteOffset, fullLen >>> 2);
    const n = u32.length;
    let first = 0;
    while (first < n && u32[first] === 0) first++;
    if (first === n) {
      return { fullLen, startBytes: 0, slice: EMPTY_U8 };
    }
    let last = n - 1;
    while (last > first && u32[last] === 0) last--;
    const startBytes = first << 2;
    const endBytes = (last + 1) << 2;
    return { fullLen, startBytes, slice: u8.subarray(startBytes, endBytes) };
  }
  return { fullLen, startBytes: 0, slice: u8 };
}

// @section encode_bake_binary | 对稀疏 RGBA 帧执行透明跨度裁剪并四字节对齐编码像素与立体声音频包
export function encodeBakeBinary(sig, render, baked = null) {
  const frames = Array.isArray(render?.frames) ? render.frames : [];
  const frameCount = frames.length;
  const frameHeaders = new Array(frameCount);
  let pixelBytesTotal = 0;

  for (let i = 0; i < frameCount; i++) {
    const fr = frames[i];
    const frontRaw = fr?.front instanceof Uint8ClampedArray
      ? new Uint8Array(fr.front.buffer, fr.front.byteOffset, fr.front.byteLength)
      : (fr?.front instanceof Uint8Array ? fr.front : EMPTY_U8);
    const backRaw = fr?.back instanceof Uint8ClampedArray
      ? new Uint8Array(fr.back.buffer, fr.back.byteOffset, fr.back.byteLength)
      : (fr?.back instanceof Uint8Array ? fr.back : EMPTY_U8);
    const frontSpan = findNonZeroSpan(frontRaw);
    const backSpan = findNonZeroSpan(backRaw);
    frameHeaders[i] = { frontSpan, backSpan };
    pixelBytesTotal += 24 + frontSpan.slice.byteLength + backSpan.slice.byteLength;
  }

  const audioMeta = baked
    ? {
        sampleRate: baked.sampleRate || 44100,
        duration: baked.duration || 0,
        samples: baked.samples || (baked.dryL?.length || 0),
        hasDryL: Boolean(baked.dryL?.byteLength),
        hasDryR: Boolean(baked.dryR?.byteLength),
        hasWetL: Boolean(baked.wetL?.byteLength),
        hasWetR: Boolean(baked.wetR?.byteLength),
        meta: baked.meta || null
      }
    : null;

  const headerObj = {
    sig: String(sig || ""),
    width: render?.width || 128,
    height: render?.height || 128,
    frameCount: render?.frameCount || frameCount,
    fps: render?.fps || 24,
    telemetry: Array.isArray(render?.telemetry) ? render.telemetry : [],
    audio: audioMeta
  };
  const metaBytes = encodeUtf8(JSON.stringify(headerObj));

  const dryL = baked?.dryL instanceof Float32Array ? baked.dryL : null;
  const dryR = baked?.dryR instanceof Float32Array ? baked.dryR : null;
  const wetL = baked?.wetL instanceof Float32Array ? baked.wetL : null;
  const wetR = baked?.wetR instanceof Float32Array ? baked.wetR : null;

  const pixelSectionStart = 20 + metaBytes.byteLength;
  const audioSectionStart = align4(pixelSectionStart + pixelBytesTotal);
  const audioChannelBytes =
    (dryL ? dryL.byteLength : 0)
    + (dryR ? dryR.byteLength : 0)
    + (wetL ? wetL.byteLength : 0)
    + (wetR ? wetR.byteLength : 0);
  const totalBytes = audioSectionStart + (baked ? 16 + audioChannelBytes : 0);

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, BAKE_MAGIC, true);
  dv.setUint16(4, BAKE_VERSION, true);
  dv.setUint16(6, baked ? 1 : 0, true);
  dv.setUint32(8, metaBytes.byteLength, true);
  dv.setUint32(12, frameCount, true);

  out.set(metaBytes, 20);
  let pos = pixelSectionStart;
  for (let i = 0; i < frameCount; i++) {
    const { frontSpan, backSpan } = frameHeaders[i];
    dv.setUint32(pos, frontSpan.fullLen, true);
    dv.setUint32(pos + 4, frontSpan.startBytes, true);
    dv.setUint32(pos + 8, frontSpan.slice.byteLength, true);
    dv.setUint32(pos + 12, backSpan.fullLen, true);
    dv.setUint32(pos + 16, backSpan.startBytes, true);
    dv.setUint32(pos + 20, backSpan.slice.byteLength, true);
    pos += 24;
    if (frontSpan.slice.byteLength > 0) {
      out.set(frontSpan.slice, pos);
      pos += frontSpan.slice.byteLength;
    }
    if (backSpan.slice.byteLength > 0) {
      out.set(backSpan.slice, pos);
      pos += backSpan.slice.byteLength;
    }
  }

  if (baked) {
    pos = audioSectionStart;
    dv.setUint32(pos, dryL ? dryL.length : 0, true);
    dv.setUint32(pos + 4, dryR ? dryR.length : 0, true);
    dv.setUint32(pos + 8, wetL ? wetL.length : 0, true);
    dv.setUint32(pos + 12, wetR ? wetR.length : 0, true);
    pos += 16;
    const writeF32 = arr => {
      if (!arr || arr.byteLength === 0) return;
      out.set(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength), pos);
      pos += arr.byteLength;
    };
    writeF32(dryL);
    writeF32(dryR);
    writeF32(wetL);
    writeF32(wetR);
  }

  dv.setUint32(16, computeBakeChecksum(out, pixelSectionStart), true);
  return out;
}

// @section decode_bake_binary | 校验并高速解码稀疏裁剪二进制烘焙包还原完整 RGBA 帧与立体声音频
export function decodeBakeBinary(bytes, expectedSig = null, { zeroCopy = true } = {}) {
  const u8 = bytes instanceof Uint8Array
    ? bytes
    : (bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : null);
  if (!u8 || u8.byteLength < 20) return null;

  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint32(0, true) !== BAKE_MAGIC) return null;
  if (dv.getUint16(4, true) !== BAKE_VERSION) return null;

  const hasAudio = (dv.getUint16(6, true) & 1) === 1;
  const metaLen = dv.getUint32(8, true);
  const frameCount = dv.getUint32(12, true);
  const storedCrc = dv.getUint32(16, true);
  const metaEnd = 20 + metaLen;
  if (metaEnd > u8.byteLength) return null;

  if (computeBakeChecksum(u8, metaEnd) !== storedCrc) return null;

  let header;
  try {
    header = JSON.parse(decodeUtf8(u8, 20, metaEnd));
  } catch {
    return null;
  }
  if (!header || typeof header !== "object") return null;
  if (expectedSig !== null && header.sig !== expectedSig) return null;

  const canZeroCopy = Boolean(zeroCopy);
  const canZeroCopyF32 = canZeroCopy && (u8.byteOffset % 4 === 0);
  let pos = metaEnd;
  const frames = new Array(frameCount);
  const zeroLayerPool = new Map();
  const getZeroLayer = fullLen => {
    if (fullLen === 0) return new Uint8ClampedArray(0);
    let z = zeroLayerPool.get(fullLen);
    if (!z) {
      z = new Uint8ClampedArray(fullLen);
      zeroLayerPool.set(fullLen, z);
    }
    return z;
  };

  for (let i = 0; i < frameCount; i++) {
    if (pos + 24 > u8.byteLength) return null;
    const fFull = dv.getUint32(pos, true);
    const fStart = dv.getUint32(pos + 4, true);
    const fData = dv.getUint32(pos + 8, true);
    const bFull = dv.getUint32(pos + 12, true);
    const bStart = dv.getUint32(pos + 16, true);
    const bData = dv.getUint32(pos + 20, true);
    pos += 24;
    if (fStart + fData > fFull || bStart + bData > bFull || pos + fData + bData > u8.byteLength) {
      return null;
    }

    let front;
    if (fData === 0) {
      front = getZeroLayer(fFull);
    } else if (fStart === 0 && fData === fFull && canZeroCopy) {
      front = new Uint8ClampedArray(u8.buffer, u8.byteOffset + pos, fFull);
    } else {
      front = new Uint8ClampedArray(fFull);
      front.set(u8.subarray(pos, pos + fData), fStart);
    }
    pos += fData;

    let back;
    if (bData === 0) {
      back = getZeroLayer(bFull);
    } else if (bStart === 0 && bData === bFull && canZeroCopy) {
      back = new Uint8ClampedArray(u8.buffer, u8.byteOffset + pos, bFull);
    } else {
      back = new Uint8ClampedArray(bFull);
      back.set(u8.subarray(pos, pos + bData), bStart);
    }
    pos += bData;

    frames[i] = { front, back };
  }

  let baked = null;
  if (hasAudio && header.audio) {
    pos = align4(pos);
    if (pos + 16 > u8.byteLength) return null;
    const dryLLen = dv.getUint32(pos, true);
    const dryRLen = dv.getUint32(pos + 4, true);
    const wetLLen = dv.getUint32(pos + 8, true);
    const wetRLen = dv.getUint32(pos + 12, true);
    pos += 16;

    const readF32 = len => {
      if (!len) return null;
      const byteLen = len * 4;
      if (pos + byteLen > u8.byteLength) return null;
      const outArr = canZeroCopyF32
        ? new Float32Array(u8.buffer, u8.byteOffset + pos, len)
        : new Float32Array(u8.buffer.slice(u8.byteOffset + pos, u8.byteOffset + pos + byteLen));
      pos += byteLen;
      return outArr;
    };

    const dryL = readF32(dryLLen);
    const dryR = readF32(dryRLen);
    const wetL = readF32(wetLLen);
    const wetR = readF32(wetRLen);
    if ((dryLLen && !dryL) || (dryRLen && !dryR) || (wetLLen && !wetL) || (wetRLen && !wetR)) {
      return null;
    }
    baked = {
      sampleRate: header.audio.sampleRate || 44100,
      duration: header.audio.duration || 0,
      samples: header.audio.samples || (dryL?.length || 0),
      dryL,
      dryR,
      wetL,
      wetR,
      ...(header.audio.meta ? { meta: header.audio.meta } : {})
    };
  }

  return {
    sig: header.sig,
    render: {
      width: header.width,
      height: header.height,
      frameCount: header.frameCount,
      fps: header.fps,
      frames,
      telemetry: Array.isArray(header.telemetry) ? header.telemetry : []
    },
    baked
  };
}
