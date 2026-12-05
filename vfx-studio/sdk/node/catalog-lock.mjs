/**
 * Minimal cross-process file lock for local runtime JSON (catalog, etc.).
 * Zero dependencies; stale locks are reclaimed after `staleMs`.
 */
import fs from "node:fs";
import path from "node:path";

const SLEEP = new Int32Array(new SharedArrayBuffer(4));

export function withFileLock(lockPath, fn, { timeoutMs = 3000, staleMs = 10000 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const started = Date.now();
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, "wx");
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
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
    try { fs.unlinkSync(lockPath); } catch { }
  }
}
