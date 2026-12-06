#!/usr/bin/env node
/**
 * Unified zero-dependency WebAssembly SIMD128 kernel build script.
 * Compiles all C kernels in `scripts/wasm-src/` via `zig cc` and regenerates
 * self-contained browser+Node ESM modules under `vfx-studio/sdk/`.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUILDERS = [
  "build-wasm-noise-png.mjs",
  "build-wasm-pixel.mjs",
  "build-wasm-audio.mjs"
];

// @section run_wasm_builders | 依次调用核心与音频 WASM 构建脚本
export function buildAllWasm() {
  for (const script of BUILDERS) {
    const fp = path.join(SCRIPTS_DIR, script);
    const res = spawnSync(process.execPath, [fp], { stdio: "inherit" });
    if (res.status !== 0) {
      throw new Error(`WASM build failed in ${script} (exit ${res.status})`);
    }
  }
}

// @section is_main_entry | 判断当前脚本是否作为主入口直接执行
function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isMainEntry()) {
  buildAllWasm();
}
