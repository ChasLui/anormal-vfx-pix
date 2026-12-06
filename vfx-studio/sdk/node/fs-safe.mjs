/**
 * Node-only filesystem safety & cross-platform atomic write helpers.
 * Shared by render.mjs, batch.mjs, api.mjs, and CLI tools.
 * - Blocks null bytes, `..` traversal segments, and symlink escapes
 * - Supports optional `allowedRoot` boundary with macOS `/var` -> `/private/var` realpath compatibility
 * - Zero `existsSync` + `readFileSync`/`unlinkSync` TOCTOU races (CodeQL js/file-system-race clean)
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const IS_WIN = process.platform === "win32";

// @section paths_equal | 兼容 Windows 大小写不敏感的规范路径等价比较
export function pathsEqual(a, b) {
  return IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// @section is_path_within | 判断目标规范路径是否等于或严格位于根目录之内
export function isPathWithin(rootPath, targetPath) {
  const rel = path.relative(rootPath, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

// @section resolve_canonical_path | 沿最近存在祖先解析真实路径以兼容符号链接根并拒绝悬空链接
export function resolveCanonicalPath(targetPath) {
  const resolved = path.resolve(targetPath);
  let cur = resolved;
  while (true) {
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    if (st) {
      let realAnc;
      try {
        realAnc = fs.realpathSync(cur);
      } catch {
        throw new Error(`Invalid path (dangling symlink): ${targetPath}`);
      }
      const tail = path.relative(cur, resolved);
      return tail ? path.resolve(realAnc, tail) : realAnc;
    }
    const parent = path.dirname(cur);
    if (pathsEqual(parent, cur)) return resolved;
    cur = parent;
  }
}

// @section check_symlink_below_root | 检查根目录之下目标路径各段是否包含非法符号链接
function hasSymlinkBelowRoot(resolvedRoot, resolvedTarget) {
  let cur = resolvedTarget;
  while (!pathsEqual(cur, resolvedRoot)) {
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return true;
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    const parent = path.dirname(cur);
    if (pathsEqual(parent, cur)) break;
    cur = parent;
  }
  return false;
}

// @section validate_safe_dir | 校验输出目录路径禁止空字节穿越与符号链接越界并返回绝对路径
export function validateSafeDir(rawDir, { allowedRoot = null, label = "outDir" } = {}) {
  if (typeof rawDir !== "string" || !rawDir.trim()) {
    throw new Error(`${label} must be a valid non-empty path`);
  }
  if (rawDir.includes("\0")) {
    throw new Error(`Invalid ${label}: null byte rejected`);
  }
  if (rawDir.split(/[\\/]+/).includes("..")) {
    throw new Error(`Invalid ${label} "${rawDir}": path traversal segment '..' rejected`);
  }

  const resolved = path.resolve(rawDir);
  const canonicalTarget = resolveCanonicalPath(resolved);

  if (allowedRoot !== undefined && allowedRoot !== null) {
    if (typeof allowedRoot !== "string" || !allowedRoot.trim() || allowedRoot.includes("\0")) {
      throw new Error("Invalid allowedRoot option");
    }
    if (allowedRoot.split(/[\\/]+/).includes("..")) {
      throw new Error(`Invalid allowedRoot "${allowedRoot}": path traversal segment '..' rejected`);
    }
    const resolvedRoot = path.resolve(allowedRoot);
    const canonicalRoot = resolveCanonicalPath(resolvedRoot);
    if (!isPathWithin(canonicalRoot, canonicalTarget)) {
      throw new Error(`${label} "${resolved}" escapes allowedRoot "${resolvedRoot}"`);
    }
    if (hasSymlinkBelowRoot(resolvedRoot, resolved) || hasSymlinkBelowRoot(canonicalRoot, canonicalTarget)) {
      throw new Error(`${label} "${resolved}" contains a forbidden symbolic link`);
    }
  }

  return resolved;
}

// @section assert_path_within_root | 校验子路径严格位于输出根目录内且不含符号链接逃逸
export function assertPathWithinRoot(rootPath, targetPath) {
  const canonicalRoot = resolveCanonicalPath(rootPath);
  const resolvedTarget = path.resolve(targetPath);
  const canonicalTarget = resolveCanonicalPath(resolvedTarget);
  if (!isPathWithin(canonicalRoot, canonicalTarget)) {
    throw new Error(`Target path "${targetPath}" escapes root "${rootPath}"`);
  }
  if (hasSymlinkBelowRoot(canonicalRoot, canonicalTarget)) {
    throw new Error(`Target path "${targetPath}" traverses a symbolic link`);
  }
  return resolvedTarget;
}

// @section read_file_if_exists | 无竞态读取可选文件并在不存在时返回空值
export function readFileIfExists(filePath, encoding = "utf8") {
  try {
    return encoding === null ? fs.readFileSync(filePath) : fs.readFileSync(filePath, encoding);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

// @section write_file_atomic | 跨平台临时文件原子写入并在异常与结束后强制清理
export function writeFileAtomic(filePath, content, encoding = undefined) {
  const absPath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmp = `${absPath}.tmp.${process.pid}.${crypto.randomUUID()}`;
  try {
    if (typeof content === "string") {
      fs.writeFileSync(tmp, content, encoding || "utf8");
    } else {
      fs.writeFileSync(tmp, content);
    }
    try {
      fs.renameSync(tmp, absPath);
    } catch (err) {
      if (IS_WIN && (err?.code === "EPERM" || err?.code === "EACCES" || err?.code === "EEXIST")) {
        fs.copyFileSync(tmp, absPath);
      } else {
        throw err;
      }
    }
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
  }
  return absPath;
}
