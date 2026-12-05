/**
 * Minimal cross-process file lock for local runtime JSON (catalog, etc.).
 * Zero dependencies; stale locks are reclaimed after `staleMs`.
 */
import fs from "node:fs";
import path from "node:path";

const SLEEP = new Int32Array(new SharedArrayBuffer(4));
let _lockSeq = 0;

// @section with_file_lock | 跨进程排他文件锁（含原子过期回收与令牌校验释放）
export function withFileLock(lockPath, fn, { timeoutMs = 3000, staleMs = 10000 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const started = Date.now();
  const token = `${process.pid}:${started}:${++_lockSeq}`;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, token, "utf8");
      } catch (writeErr) {
        try { fs.closeSync(fd); } catch { }
        try { fs.unlinkSync(lockPath); } catch { }
        throw writeErr;
      }
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > staleMs) {
          // Atomically claim the stale lock via rename so concurrent reclaimers cannot unlink a newly acquired lock
          const staleTmp = `${lockPath}.reclaim.${process.pid}.${++_lockSeq}`;
          try {
            fs.renameSync(lockPath, staleTmp);
            try { fs.unlinkSync(staleTmp); } catch { }
          } catch { }
          continue;
        }
      } catch { }
      if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for lock: ${lockPath}`);
      Atomics.wait(SLEEP, 0, 0, 10);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { }
    try {
      if (fs.readFileSync(lockPath, "utf8") === token) {
        fs.unlinkSync(lockPath);
      }
    } catch { }
  }
}
