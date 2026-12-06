/**
 * Public entry point for Anormal VFX Pix W3C WebMCP SDK (zero-dependency, browser-safe).
 * Re-exports accelerator, runtime, and core tools, plus the one-call createVfxWebMcp factory.
 */
// @section reexport_accelerator | 统一导出哈希、Base64、LRU 缓存与加速引擎
export {
  fnv1a64Hex,
  stableHashObject,
  encodeBase64Fast,
  LruCache,
  WebMcpAccelerator
} from "./accelerator.js";

// @section reexport_runtime | 统一导出宿主探测、校验器、结果封装与 WebMCP 运行时
export {
  detectModelContextHost,
  formatToolResult,
  validateInputAgainstSchema,
  WebMcpRuntime
} from "./runtime.js";

// @section reexport_tools | 统一导出 10 项核心 W3C WebMCP 工具工厂
export { createCoreWebMcpTools } from "./tools.js";

import { WebMcpAccelerator } from "./accelerator.js";
import { WebMcpRuntime } from "./runtime.js";
import { createCoreWebMcpTools } from "./tools.js";

// @section create_vfx_webmcp | 一键初始化加速器、运行时并注册核心与扩展 WebMCP 工具
export function createVfxWebMcp(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const accelerator = opts.accelerator instanceof WebMcpAccelerator
    ? opts.accelerator
    : new WebMcpAccelerator({
        maxClipEntries: opts.maxClipEntries,
        maxClipBytes: opts.maxClipBytes,
        maxArtifactEntries: opts.maxArtifactEntries,
        maxArtifactBytes: opts.maxArtifactBytes,
        maxMetaEntries: opts.maxMetaEntries,
        bakeProvider: opts.bakeProvider ?? null,
        ...(opts.acceleratorOptions && typeof opts.acceleratorOptions === "object" ? opts.acceleratorOptions : {})
      });

  const runtime = new WebMcpRuntime({
    host: opts.host ?? null,
    env: opts.env ?? globalThis,
    accelerator,
    exposeGlobal: opts.exposeGlobal !== undefined ? Boolean(opts.exposeGlobal) : true,
    namespace: opts.namespace || "vfx"
  });

  const coreTools = createCoreWebMcpTools({
    accelerator,
    runtime,
    getCustomPalettes: opts.getCustomPalettes ?? null,
    getExtraAssets: opts.getExtraAssets ?? null,
    getTemplateByFile: opts.getTemplateByFile ?? null
  });
  runtime.registerTools(coreTools);

  if (Array.isArray(opts.extraTools) && opts.extraTools.length > 0) {
    runtime.registerTools(opts.extraTools);
  }

  return {
    runtime,
    accelerator,
    hostInfo: runtime.getHostInfo(),
    registerTool: descriptor => runtime.registerTool(descriptor),
    unregisterTool: name => runtime.unregisterTool(name),
    getTools: () => runtime.getTools(),
    executeTool: (name, input = {}, clientOrSignal = null) => runtime.executeTool(name, input, clientOrSignal),
    getMetrics: () => runtime.getMetrics(),
    dispose: () => runtime.dispose()
  };
}
