/**
 * Isolated worker for `vfx_run` (MCP code mode).
 * The code receives a frozen facade of the agent API as `vfx` (without nested
 * `runCode`) and must return a JSON-serializable value.
 * Local trusted execution: same trust as a shell.
 */
import { parentPort, workerData } from "node:worker_threads";
import * as vfxModule from "./api.mjs";

const AsyncFunction = Object.getPrototypeOf(async function() { }).constructor;

// @section format_error | 安全格式化任意抛出值为字符串错误
function formatError(err) {
  if (err instanceof Error) return err.stack || err.message || err.name;
  if (typeof err === "string") return err;
  try {
    const serialized = JSON.stringify(err);
    if (serialized !== undefined) return serialized;
  } catch {}
  try {
    return Object.prototype.toString.call(err);
  } catch {
    return "Unknown error";
  }
}

// @section normalize_result | 校验并规范化返回值为可 JSON 序列化数据
function normalizeResult(value) {
  if (value === undefined) return undefined;
  if (typeof value === "function" || typeof value === "symbol") {
    throw new TypeError(`Result of type "${typeof value}" is not JSON-serializable`);
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) {
    throw new TypeError("Result is not JSON-serializable");
  }
  return JSON.parse(encoded);
}

// @section safe_post | 安全回传 worker 结果防止结构化克隆异常
function safePost(payload) {
  try {
    parentPort.postMessage(payload);
  } catch (err) {
    parentPort.postMessage({ ok: false, error: formatError(err) });
  }
}

// @section worker_facade | 构造禁用嵌套 runCode 的只读 API 门面
const safeVfx = Object.freeze({
  ...vfxModule,
  runCode() {
    throw new Error("Nested runCode() is not permitted inside vfx_run");
  }
});

// @section worker_exec | 执行代码模式脚本并回传规范化结果
try {
  const code = typeof workerData?.code === "string" ? workerData.code : "";
  const fn = new AsyncFunction("vfx", `"use strict";\n${code}\n`);
  const rawResult = await fn(safeVfx);
  const result = normalizeResult(rawResult);
  safePost({ ok: true, result });
} catch (err) {
  safePost({ ok: false, error: formatError(err) });
}
