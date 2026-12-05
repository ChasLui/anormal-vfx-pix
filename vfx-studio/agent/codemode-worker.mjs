/**
 * Isolated worker for `vfx_run` (MCP code mode).
 * The code receives the agent API as its `vfx` argument and must return a
 * JSON-serializable value. Local trusted execution: same trust as a shell.
 */
import { parentPort, workerData } from "node:worker_threads";
import * as vfx from "./api.mjs";

const AsyncFunction = Object.getPrototypeOf(async function() { }).constructor;

try {
  const fn = new AsyncFunction("vfx", `"use strict";\n${workerData.code}\n`);
  const result = await fn(vfx);
  parentPort.postMessage({ ok: true, result });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err?.stack || err?.message || String(err) });
}
