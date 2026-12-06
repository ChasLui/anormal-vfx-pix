/**
 * Zero-dependency browser-safe pure ESM ZIP (STORE / method 0) archiver & reader.
 * - UTF-8 filenames (general purpose bit flag 0x0800)
 * - IEEE 802.3 CRC32 (uses WASM SIMD128 accelerator when available with pure JS fallback)
 * - Strict path sanitization: strips leading slashes and rejects `..` traversal / null bytes
 * - Deterministic default DOS timestamp (2025-01-01 00:00:00 UTC) when mtime is omitted
 */
import { wasmCrc32Bytes } from "../core/wasm-noise.js";

const SIG_LOCAL_FILE = 0x04034b50;
const SIG_CENTRAL_DIR = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const ZIP_VERSION = 20;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_METHOD_STORE = 0;
const MAX_U16 = 0xffff;
const MAX_U32 = 0xffffffff;
const DEFAULT_DOS_TIME = 0x0000; // 00:00:00 UTC
const DEFAULT_DOS_DATE = ((2025 - 1980) << 9) | (1 << 5) | 1; // 2025-01-01

const _textEncoder = new TextEncoder();
const _textDecoder = new TextDecoder("utf-8");
let _crc32Table = null;

// @section zip_crc32_js | 纯脚本查表计算标准 IEEE 802.3 CRC32 校验值
function jsCrc32(bytes) {
  if (!_crc32Table) {
    _crc32Table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      _crc32Table[i] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  const tbl = _crc32Table;
  for (let i = 0; i < bytes.length; i++) {
    c = tbl[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// @section zip_crc32 | 优先加速核计算字节流 CRC32 并支持纯脚本回退
function crc32Bytes(bytes) {
  if (bytes.length === 0) return 0;
  const wCrc = wasmCrc32Bytes(bytes);
  if (wCrc >= 0) return wCrc >>> 0;
  return jsCrc32(bytes);
}

// @section zip_date_to_dos | 将日期对象按 UTC 编码为确定性 DOS 时间与日期字段
function encodeDosDateTime(mtime) {
  if (mtime === undefined || mtime === null) {
    return { dosTime: DEFAULT_DOS_TIME, dosDate: DEFAULT_DOS_DATE };
  }
  if (!(mtime instanceof Date) || !Number.isFinite(mtime.getTime())) {
    throw new TypeError("ZIP entry mtime must be a valid Date when provided");
  }
  const year = Math.max(1980, Math.min(2107, mtime.getUTCFullYear()));
  const month = mtime.getUTCMonth() + 1;
  const day = mtime.getUTCDate();
  const hours = mtime.getUTCHours();
  const minutes = mtime.getUTCMinutes();
  const seconds = mtime.getUTCSeconds() >> 1;
  return {
    dosTime: ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f),
    dosDate: (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f)
  };
}

// @section zip_sanitize_name | 清洗 ZIP 条目路径并拒绝目录穿越与非法字符
function sanitizeZipEntryName(rawName) {
  if (typeof rawName !== "string") {
    throw new TypeError("ZIP entry name must be a non-empty string");
  }
  if (rawName.includes("\0")) {
    throw new Error(`Invalid ZIP entry name (null byte rejected): ${rawName}`);
  }
  // Normalize backslashes to POSIX forward slashes in a single O(n) pass
  let norm = rawName.indexOf("\\") >= 0 ? rawName.replace(/\\/g, "/") : rawName;
  // Strip leading slashes using O(n) char scan (zero backtracking)
  let start = 0;
  while (start < norm.length && norm.charCodeAt(start) === 47) start++;
  norm = norm.slice(start);
  if (!norm) {
    throw new Error(`Invalid ZIP entry name (empty after trimming): "${rawName}"`);
  }
  if (norm.charCodeAt(norm.length - 1) === 47) {
    throw new Error(`Invalid ZIP file entry name (trailing slash rejected): "${rawName}"`);
  }
  const rawParts = norm.split("/");
  const cleanParts = [];
  for (let i = 0; i < rawParts.length; i++) {
    const seg = rawParts[i];
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      throw new Error(`Unsafe ZIP entry path (path traversal '..' rejected): "${rawName}"`);
    }
    if (cleanParts.length === 0 && seg.length >= 2 && seg.charCodeAt(1) === 58) {
      const ch = seg.charCodeAt(0);
      const isAlpha = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
      if (isAlpha) {
        throw new Error(`Unsafe ZIP entry path (drive prefix rejected): "${rawName}"`);
      }
    }
    cleanParts.push(seg);
  }
  if (cleanParts.length === 0) {
    throw new Error(`Invalid ZIP entry name (no valid path segments): "${rawName}"`);
  }
  return cleanParts.join("/");
}

// @section zip_normalize_data | 将字符串或二进制视图规范化为 Uint8Array 字节载荷
function normalizeEntryData(data, name) {
  if (typeof data === "string") {
    return _textEncoder.encode(data);
  }
  if (data instanceof Uint8Array) {
    return data;
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  throw new TypeError(`ZIP entry "${name}" data must be a string, Uint8Array, ArrayBufferView, or ArrayBuffer`);
}

// @section zip_encode | 将多文件条目无压缩打包为标准 UTF-8 ZIP 字节流
export function encodeZip(entries, opts = {}) {
  if (!Array.isArray(entries)) {
    throw new TypeError("encodeZip expects an array of { name, data, mtime? } entries");
  }
  if (opts !== null && opts !== undefined && (typeof opts !== "object" || Array.isArray(opts))) {
    throw new TypeError("encodeZip options must be an object");
  }
  if (entries.length > MAX_U16) {
    throw new RangeError(`ZIP entry count (${entries.length}) exceeds 16-bit ZIP limit (${MAX_U16})`);
  }

  const options = opts || {};
  const defaultMtime = options.mtime !== undefined ? options.mtime : null;
  const commentBytes = typeof options.comment === "string" && options.comment.length > 0
    ? _textEncoder.encode(options.comment)
    : new Uint8Array(0);
  if (commentBytes.length > MAX_U16) {
    throw new RangeError(`ZIP archive comment length (${commentBytes.length}) exceeds ${MAX_U16} bytes`);
  }

  // @section zip_prepare_records | 预计算条目校验和、偏移与总字节长度
  const seenNames = new Set();
  const prepared = new Array(entries.length);
  let localAreaSize = 0;
  let centralDirSize = 0;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new TypeError(`ZIP entry at index ${i} must be an object`);
    }
    const rawName = entry.name !== undefined ? entry.name : entry.path;
    const cleanName = sanitizeZipEntryName(rawName);
    if (seenNames.has(cleanName)) {
      throw new Error(`Duplicate ZIP entry name: "${cleanName}"`);
    }
    seenNames.add(cleanName);

    const nameBytes = _textEncoder.encode(cleanName);
    if (nameBytes.length > MAX_U16) {
      throw new RangeError(`ZIP entry name too long (${nameBytes.length} bytes): "${cleanName}"`);
    }
    const dataBytes = normalizeEntryData(entry.data, cleanName);
    if (dataBytes.length > MAX_U32) {
      throw new RangeError(`ZIP entry "${cleanName}" exceeds 32-bit size limit`);
    }
    const crc = crc32Bytes(dataBytes);
    const { dosTime, dosDate } = encodeDosDateTime(entry.mtime !== undefined ? entry.mtime : defaultMtime);

    const localOffset = localAreaSize;
    if (localOffset > MAX_U32) {
      throw new RangeError("ZIP archive offset exceeds 32-bit ZIP limit");
    }
    localAreaSize += 30 + nameBytes.length + dataBytes.length;
    centralDirSize += 46 + nameBytes.length;

    prepared[i] = {
      nameBytes,
      dataBytes,
      crc,
      dosTime,
      dosDate,
      localOffset
    };
  }

  if (localAreaSize > MAX_U32 || centralDirSize > MAX_U32) {
    throw new RangeError("ZIP archive size exceeds 32-bit ZIP limit");
  }

  // @section zip_write_archive | 单缓冲顺序写入本地文件头、中央目录与 EOCD 记录
  const totalBytes = localAreaSize + centralDirSize + 22 + commentBytes.length;
  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let off = 0;

  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i];
    const nameLen = item.nameBytes.length;
    const dataLen = item.dataBytes.length;

    dv.setUint32(off, SIG_LOCAL_FILE, true);
    dv.setUint16(off + 4, ZIP_VERSION, true);
    dv.setUint16(off + 6, ZIP_FLAG_UTF8, true);
    dv.setUint16(off + 8, ZIP_METHOD_STORE, true);
    dv.setUint16(off + 10, item.dosTime, true);
    dv.setUint16(off + 12, item.dosDate, true);
    dv.setUint32(off + 14, item.crc, true);
    dv.setUint32(off + 18, dataLen, true);
    dv.setUint32(off + 22, dataLen, true);
    dv.setUint16(off + 26, nameLen, true);
    dv.setUint16(off + 28, 0, true);
    off += 30;

    out.set(item.nameBytes, off);
    off += nameLen;

    if (dataLen > 0) {
      out.set(item.dataBytes, off);
      off += dataLen;
    }
  }

  const cdStart = off;
  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i];
    const nameLen = item.nameBytes.length;
    const dataLen = item.dataBytes.length;

    dv.setUint32(off, SIG_CENTRAL_DIR, true);
    dv.setUint16(off + 4, ZIP_VERSION, true);
    dv.setUint16(off + 6, ZIP_VERSION, true);
    dv.setUint16(off + 8, ZIP_FLAG_UTF8, true);
    dv.setUint16(off + 10, ZIP_METHOD_STORE, true);
    dv.setUint16(off + 12, item.dosTime, true);
    dv.setUint16(off + 14, item.dosDate, true);
    dv.setUint32(off + 16, item.crc, true);
    dv.setUint32(off + 20, dataLen, true);
    dv.setUint32(off + 24, dataLen, true);
    dv.setUint16(off + 28, nameLen, true);
    dv.setUint16(off + 30, 0, true);
    dv.setUint16(off + 32, 0, true);
    dv.setUint16(off + 34, 0, true);
    dv.setUint16(off + 36, 0, true);
    dv.setUint32(off + 38, 0, true);
    dv.setUint32(off + 42, item.localOffset, true);
    off += 46;

    out.set(item.nameBytes, off);
    off += nameLen;
  }

  dv.setUint32(off, SIG_EOCD, true);
  dv.setUint16(off + 4, 0, true);
  dv.setUint16(off + 6, 0, true);
  dv.setUint16(off + 8, prepared.length, true);
  dv.setUint16(off + 10, prepared.length, true);
  dv.setUint32(off + 12, centralDirSize, true);
  dv.setUint32(off + 16, cdStart, true);
  dv.setUint16(off + 20, commentBytes.length, true);
  off += 22;

  if (commentBytes.length > 0) {
    out.set(commentBytes, off);
  }

  return out;
}

// @section zip_find_eocd | 从文件尾反向定位并校验 ZIP 中央目录结束记录
function findEocdOffset(bytes, dv) {
  const len = bytes.length;
  if (len < 22) {
    throw new Error(`Invalid ZIP archive: truncated (${len} bytes < 22)`);
  }
  const minPos = Math.max(0, len - 22 - MAX_U16);
  for (let pos = len - 22; pos >= minPos; pos--) {
    if (dv.getUint32(pos, true) === SIG_EOCD) {
      const commentLen = dv.getUint16(pos + 20, true);
      if (pos + 22 + commentLen === len) {
        return pos;
      }
    }
  }
  throw new Error("Invalid ZIP archive: End of Central Directory (EOCD) signature not found");
}

// @section zip_decode_entries | 轻量解析 STORE 压缩 ZIP 字节流并校验每项 CRC32
export function decodeZipEntries(bytes) {
  let u8;
  if (bytes instanceof Uint8Array) {
    u8 = bytes;
  } else if (ArrayBuffer.isView(bytes)) {
    u8 = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  } else if (bytes instanceof ArrayBuffer) {
    u8 = new Uint8Array(bytes);
  } else {
    throw new TypeError("decodeZipEntries expects a Uint8Array, ArrayBufferView, or ArrayBuffer");
  }

  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const eocdOff = findEocdOffset(u8, dv);
  const entryCount = dv.getUint16(eocdOff + 10, true);
  const cdSize = dv.getUint32(eocdOff + 12, true);
  const cdOffset = dv.getUint32(eocdOff + 16, true);

  if (cdOffset + cdSize > eocdOff) {
    throw new Error(`Invalid ZIP central directory bounds (offset=${cdOffset}, size=${cdSize}, eocd=${eocdOff})`);
  }

  // @section zip_parse_central_dir | 顺序读取中央目录记录并提取对应本地文件数据
  const out = new Array(entryCount);
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > cdEnd) {
      throw new Error(`Truncated ZIP central directory entry at index ${i}`);
    }
    const sig = dv.getUint32(pos, true);
    if (sig !== SIG_CENTRAL_DIR) {
      throw new Error(`Invalid ZIP central directory signature at index ${i}: 0x${sig.toString(16)}`);
    }
    const method = dv.getUint16(pos + 10, true);
    const crc = dv.getUint32(pos + 16, true);
    const compSize = dv.getUint32(pos + 20, true);
    const uncompSize = dv.getUint32(pos + 24, true);
    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    const localOffset = dv.getUint32(pos + 42, true);

    if (pos + 46 + nameLen + extraLen + commentLen > cdEnd) {
      throw new Error(`Truncated ZIP central directory metadata at index ${i}`);
    }
    const name = _textDecoder.decode(u8.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    if (method !== ZIP_METHOD_STORE) {
      throw new Error(`Unsupported ZIP compression method ${method} for entry "${name}" (only STORE=0 supported)`);
    }
    if (compSize !== uncompSize) {
      throw new Error(`Corrupt STORE ZIP entry "${name}": compressed (${compSize}) != uncompressed (${uncompSize})`);
    }
    if (localOffset + 30 > cdOffset) {
      throw new Error(`Invalid local header offset for ZIP entry "${name}"`);
    }
    const localSig = dv.getUint32(localOffset, true);
    if (localSig !== SIG_LOCAL_FILE) {
      throw new Error(`Invalid ZIP local file header signature for "${name}": 0x${localSig.toString(16)}`);
    }
    const localNameLen = dv.getUint16(localOffset + 26, true);
    const localExtraLen = dv.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > cdOffset) {
      throw new Error(`Truncated ZIP payload for entry "${name}"`);
    }

    const data = u8.slice(dataStart, dataStart + compSize);
    const actualCrc = crc32Bytes(data);
    if (actualCrc !== crc) {
      throw new Error(`ZIP CRC32 mismatch for "${name}": expected 0x${crc.toString(16)}, got 0x${actualCrc.toString(16)}`);
    }

    out[i] = {
      name,
      data,
      crc32: crc,
      size: uncompSize
    };
  }

  return out;
}
