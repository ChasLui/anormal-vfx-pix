#!/usr/bin/env node
/**
 * Reproducible zero-dependency WebMCP 100x acceleration benchmark suite.
 * Compares Naive Uncached WebMCP Baseline (re-creating registry, validating,
 * compiling, rendering full clip, inspecting, encoding, and JSON-serializing
 * on every call) against the Accelerated WebMCP Runtime across 6 realistic
 * agent workloads.
 *
 * Usage:
 *   node scripts/bench-webmcp.mjs [--samples=50] [--json]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { createRegistry } from "../vfx-studio/sdk/assets/registry.js";
import { createVfxFile, validateVfxFile, compileVfxFile } from "../vfx-studio/sdk/core/vfx-file.js";
import { derivePaletteColors } from "../vfx-studio/sdk/core/palette-derive.js";
import { renderClip } from "../vfx-studio/sdk/core/pipeline.js";
import { inspectVfxRender } from "../vfx-studio/sdk/core/inspector.js";
import { composeRenderFramesRgba, encodeGifRgbaFrames } from "../vfx-studio/sdk/export/gif.js";
import { encodePngRgba } from "../vfx-studio/sdk/export/apng.js";
import { createVfxWebMcp } from "../vfx-studio/sdk/webmcp/index.js";

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPTS_DIR, "..");
const TEMPLATES_DIR = path.join(REPO_ROOT, "vfx-studio", "sdk", "templates");

// @section parse_cli_args | 解析命令行采样次数与 JSON 输出参数
function parseCliArgs(argv) {
  let samples = 50;
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg.startsWith("--samples=")) {
      const n = Number.parseInt(arg.slice("--samples=".length), 10);
      if (Number.isFinite(n) && n >= 1) samples = Math.min(n, 1000);
    } else if (arg === "--samples" && i + 1 < argv.length) {
      const n = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(n) && n >= 1) samples = Math.min(n, 1000);
    }
  }
  return { samples, json, help };
}

// @section resolve_git_head | 获取当前仓库 Git HEAD 提交哈希（失败安全回退）
function resolveGitHead() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch {
    return "unknown";
  }
}

// @section load_fixture | 从内置模板目录加载确定性测试工程文件
function loadFixture(fileName) {
  const full = path.join(TEMPLATES_DIR, fileName);
  return JSON.parse(fs.readFileSync(full, "utf8"));
}

// @section make_batch_step | 按批量工具 Schema 构造步骤描述对象
function makeBatchStep(mcp, id, toolName, params) {
  const batchTool = mcp.getTools().find(t => t.name === "vfx_batch_execute");
  const itemProps = batchTool?.inputSchema?.properties?.steps?.items?.properties || {};
  const toolKey = "tool" in itemProps ? "tool" : ("name" in itemProps ? "name" : "tool");
  const inputKey = "input" in itemProps
    ? "input"
    : ("arguments" in itemProps ? "arguments" : ("args" in itemProps ? "args" : "input"));
  return { id, [toolKey]: toolName, [inputKey]: params };
}

// @section resolve_derive_base_arg | 按派生色板工具 Schema 解析基础色板参数键
function resolveDeriveBaseArg(mcp, paletteId) {
  const tool = mcp.getTools().find(t => t.name === "vfx_derive_palette");
  const props = tool?.inputSchema?.properties || {};
  if ("baseId" in props) return { baseId: paletteId };
  if ("paletteId" in props) return { paletteId };
  const reg = createRegistry();
  return { colors: reg.get("palette", paletteId).colors };
}

// @section naive_catalog_call | 朴素无缓存目录查询基线实现
function naiveCatalogCall() {
  const reg = createRegistry();
  const payload = {
    ok: true,
    type: "all",
    palette: reg.list("palette").map(a => ({ id: a.id, name: a.name })),
    element: reg.list("element").map(a => ({ id: a.id, name: a.name })),
    trait: reg.list("trait").map(a => ({ id: a.id, name: a.name })),
    texture: reg.list("texture").map(a => ({ id: a.id, name: a.name })),
    body: reg.list("body").map(a => ({ id: a.id, name: a.name }))
  };
  return JSON.stringify({
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload
  });
}

// @section naive_validate_compile_call | 朴素无缓存校验与编译基线实现
function naiveValidateCompileCall(fileObj) {
  const reg = createRegistry();
  const val = validateVfxFile(fileObj, reg);
  const comp = compileVfxFile(fileObj, reg);
  return JSON.stringify({
    content: [{ type: "text", text: JSON.stringify(val) }],
    structuredContent: { ...val, layers: comp.layers.length }
  });
}

// @section naive_preview_call | 朴素全剪辑渲染单帧预览基线实现
function naivePreviewCall(fileObj, frameIndex = 10) {
  const reg = createRegistry();
  const comp = compileVfxFile(fileObj, reg);
  const clip = renderClip(comp, reg);
  const rgbaFrames = composeRenderFramesRgba(clip);
  const idx = Math.max(0, Math.min(frameIndex, rgbaFrames.length - 1));
  const png = encodePngRgba(rgbaFrames[idx], clip.width, clip.height, { scale: 1 });
  const base64 = Buffer.from(png).toString("base64");
  return JSON.stringify({
    width: clip.width,
    height: clip.height,
    frameCount: clip.frameCount,
    fps: clip.fps,
    bytes: png.length,
    base64
  });
}

// @section naive_inspect_call | 朴素无缓存完整质量巡检基线实现
function naiveInspectCall(fileObj) {
  const reg = createRegistry();
  const comp = compileVfxFile(fileObj, reg);
  const clip = renderClip(comp, reg);
  const report = inspectVfxRender(clip, { project: comp, registry: reg, perFrame: false });
  return JSON.stringify({
    content: [{ type: "text", text: JSON.stringify(report) }],
    structuredContent: report
  });
}

// @section naive_gif_export_call | 朴素无缓存 GIF 导出基线实现
function naiveGifExportCall(fileObj) {
  const reg = createRegistry();
  const comp = compileVfxFile(fileObj, reg);
  const clip = renderClip(comp, reg);
  const rgbaFrames = composeRenderFramesRgba(clip);
  const gif = encodeGifRgbaFrames(rgbaFrames, clip.width, clip.height, { fps: clip.fps, scale: 1 });
  const base64 = Buffer.from(gif).toString("base64");
  return JSON.stringify({
    format: "gif",
    bytes: gif.length,
    base64
  });
}

// @section naive_workflow_call | 朴素五步串行创建派生校验预览巡检基线实现
function naiveWorkflowCall() {
  const reg1 = createRegistry();
  const file = createVfxFile("curve", { name: "Bench Workflow Slash" });
  const s1 = JSON.stringify({ ok: true, file });

  const reg2 = createRegistry();
  const azure = reg2.get("palette", "azure");
  const derived = derivePaletteColors(azure.colors, { hueShift: 45, contrast: 1.05 });
  const s2 = JSON.stringify({ ok: true, colors: derived });

  const reg3 = createRegistry();
  const val = validateVfxFile(file, reg3);
  const s3 = JSON.stringify(val);

  const s4 = naivePreviewCall(file, 10);
  const s5 = naiveInspectCall(file);
  return s1.length + s2.length + s3.length + s4.length + s5.length;
}

// @section warmup_runtime | 预热 JIT 与动态导入模块以消除首次加载抖动
async function warmupRuntime(mcp, crescent) {
  naiveCatalogCall();
  naiveValidateCompileCall(crescent);
  naivePreviewCall(crescent, 10);
  naiveInspectCall(crescent);
  naiveGifExportCall(crescent);

  await mcp.executeTool("vfx_catalog", { type: "all", compact: true });
  await mcp.executeTool("vfx_validate", { file: crescent });
  await mcp.executeTool("vfx_preview", { file: crescent, frameIndex: 10, scale: 1, includeBase64: true });
  await mcp.executeTool("vfx_inspect", { file: crescent, mode: "fast", includeAudio: false });
  await mcp.executeTool("vfx_export", { file: crescent, format: "gif", scale: 1, includeBase64: true });
  mcp.accelerator.clearCaches();
  mcp.accelerator.resetMetrics();
}

// @section format_record | 构造单个工作负载的耗时与加速比统计记录
function formatRecord(id, label, samples, baselineMs, acceleratedMs, notes = "") {
  const safeBase = Math.max(0.0001, baselineMs);
  const safeAccel = Math.max(0.0001, acceleratedMs);
  const speedup = safeBase / safeAccel;
  return {
    id,
    label,
    samples,
    baselineMs: +baselineMs.toFixed(3),
    acceleratedMs: +acceleratedMs.toFixed(3),
    baselinePerOpMs: +(baselineMs / samples).toFixed(4),
    acceleratedPerOpMs: +(acceleratedMs / samples).toFixed(4),
    speedup: +speedup.toFixed(2),
    notes
  };
}

// @section run_benchmarks | 执行全部 6 项 WebMCP 基准工作负载并汇总几何平均加速比
async function runBenchmarks(samples) {
  const crescent = loadFixture("attack_crescent.vfx.json");
  const mc3d = loadFixture("mc3d_molten_slash.vfx.json");
  const mcp = createVfxWebMcp({ env: {}, exposeGlobal: false });

  await warmupRuntime(mcp, crescent);

  const workloads = [];

  // 1. vfx_catalog (N=samples)
  {
    mcp.accelerator.clearCaches();
    let sink = 0;
    const t0 = performance.now();
    for (let i = 0; i < samples; i++) sink += naiveCatalogCall().length;
    const baseMs = performance.now() - t0;

    // Prime 1st cold call inside measured batch or warm repeated queries
    await mcp.executeTool("vfx_catalog", { type: "all", compact: true });
    const t1 = performance.now();
    for (let i = 0; i < samples; i++) {
      const r = await mcp.executeTool("vfx_catalog", { type: "all", compact: true });
      sink += r.content[0].text.length;
    }
    const accelMs = performance.now() - t1;
    workloads.push(formatRecord("catalog", "1. vfx_catalog (pre-serialized cache)", samples, baseMs, accelMs, `sink=${sink}`));
  }

  // 2. vfx_validate + compile (N=samples)
  {
    mcp.accelerator.clearCaches();
    let sink = 0;
    const t0 = performance.now();
    for (let i = 0; i < samples; i++) sink += naiveValidateCompileCall(crescent).length;
    const baseMs = performance.now() - t0;

    await mcp.executeTool("vfx_validate", { file: crescent });
    mcp.accelerator.compile(crescent);
    const t1 = performance.now();
    for (let i = 0; i < samples; i++) {
      const r = await mcp.executeTool("vfx_validate", { file: crescent });
      const c = mcp.accelerator.compile(crescent);
      sink += r.content[0].text.length + c.compiled.layers.length;
    }
    const accelMs = performance.now() - t1;
    workloads.push(formatRecord("validate_compile", "2. vfx_validate + compile", samples, baseMs, accelMs, `sink=${sink}`));
  }

  // 3a. Single-frame vfx_preview (COLD single-frame vs naive full-clip)
  // 3b. Single-frame vfx_preview (WARM cached vs naive full-clip)
  {
    const coldSamples = Math.max(3, Math.min(samples, 10));
    let sink = 0;
    const t0 = performance.now();
    for (let i = 0; i < coldSamples; i++) sink += naivePreviewCall(crescent, 10).length;
    const baseColdMs = performance.now() - t0;

    let accelColdMs = 0;
    for (let i = 0; i < coldSamples; i++) {
      mcp.accelerator.clearCaches();
      const s = performance.now();
      const r = await mcp.executeTool("vfx_preview", {
        file: crescent,
        frameIndex: 10,
        scale: 1,
        includeBase64: true
      });
      accelColdMs += performance.now() - s;
      sink += r.content[0].text.length;
    }
    workloads.push(formatRecord(
      "preview_cold",
      "3a. vfx_preview single-frame (cold vs full-clip)",
      coldSamples,
      baseColdMs,
      accelColdMs,
      `sink=${sink}`
    ));

    // Warm cached single-frame preview over full sample count
    const baseWarmMs = (baseColdMs / coldSamples) * samples;
    await mcp.executeTool("vfx_preview", { file: crescent, frameIndex: 10, scale: 1, includeBase64: true });
    const t1 = performance.now();
    for (let i = 0; i < samples; i++) {
      const r = await mcp.executeTool("vfx_preview", {
        file: crescent,
        frameIndex: 10,
        scale: 1,
        includeBase64: true
      });
      sink += r.content[0].text.length;
    }
    const accelWarmMs = performance.now() - t1;
    workloads.push(formatRecord(
      "preview_warm",
      "3b. vfx_preview single-frame (warm cached)",
      samples,
      baseWarmMs,
      accelWarmMs,
      "baseline extrapolated from exact measured single-run mean"
    ));
  }

  // 4. Cross-tool workflow: vfx_preview -> vfx_inspect -> vfx_export(gif) on same clip
  {
    const wfSamples = Math.max(5, Math.min(samples, 20));
    const baseMeasureCount = Math.min(wfSamples, 5);
    let sink = 0;
    const t0 = performance.now();
    for (let i = 0; i < baseMeasureCount; i++) {
      sink += naivePreviewCall(crescent, 10).length;
      sink += naiveInspectCall(crescent).length;
      sink += naiveGifExportCall(crescent).length;
    }
    const baseTotalMs = ((performance.now() - t0) / baseMeasureCount) * wfSamples;

    mcp.accelerator.clearCaches();
    const t1 = performance.now();
    for (let i = 0; i < wfSamples; i++) {
      const r1 = await mcp.executeTool("vfx_preview", { file: crescent, frameIndex: 10, scale: 1, includeBase64: true });
      const r2 = await mcp.executeTool("vfx_inspect", { file: crescent, mode: "fast", includeAudio: false });
      const r3 = await mcp.executeTool("vfx_export", { file: crescent, format: "gif", scale: 1, includeBase64: true });
      sink += r1.content[0].text.length + r2.content[0].text.length + r3.content[0].text.length;
    }
    const accelTotalMs = performance.now() - t1;
    workloads.push(formatRecord(
      "cross_tool",
      "4. Cross-tool (preview -> inspect -> export gif)",
      wfSamples,
      baseTotalMs,
      accelTotalMs,
      `includes cold shared pass + ${wfSamples - 1} cached passes; sink=${sink}`
    ));
  }

  // 5. 16-way concurrent burst (Promise.all 16 identical vfx_inspect calls)
  {
    const burstWaves = Math.max(2, Math.min(samples, 5));
    const concurrency = 16;
    let sink = 0;

    // Measure 1 full naive inspect and scale to 16 concurrent uncached runs x burstWaves
    const tSingle0 = performance.now();
    for (let i = 0; i < 4; i++) sink += naiveInspectCall(crescent).length;
    const singleNaiveInspectMs = (performance.now() - tSingle0) / 4;
    const baseBurstMs = singleNaiveInspectMs * concurrency * burstWaves;

    const beforeCoalesced = mcp.getMetrics().coalescedHits;
    let accelBurstMs = 0;
    for (let w = 0; w < burstWaves; w++) {
      mcp.accelerator.clearCaches();
      const s = performance.now();
      const results = await Promise.all(
        Array.from({ length: concurrency }, () => mcp.executeTool("vfx_inspect", {
          file: crescent,
          mode: "fast",
          includeAudio: false
        }))
      );
      accelBurstMs += performance.now() - s;
      sink += results[0].content[0].text.length;
    }
    const coalescedDelta = mcp.getMetrics().coalescedHits - beforeCoalesced;
    workloads.push(formatRecord(
      "concurrent_burst",
      `5. ${concurrency}x concurrent vfx_inspect burst`,
      burstWaves * concurrency,
      baseBurstMs,
      accelBurstMs,
      `cold per wave; coalescedHits=+${coalescedDelta}; sink=${sink}`
    ));
  }

  // 6. Multi-step vfx_batch_execute agent workflow (create -> derive -> validate -> preview -> inspect)
  {
    const batchSamples = Math.max(5, Math.min(samples, 20));
    const baseMeasureCount = Math.min(batchSamples, 5);
    let sink = 0;
    const t0 = performance.now();
    for (let i = 0; i < baseMeasureCount; i++) sink += naiveWorkflowCall();
    const baseBatchMs = ((performance.now() - t0) / baseMeasureCount) * batchSamples;

    const createProbe = await mcp.executeTool("vfx_create", { preset: "curve" });
    const fileSuffix = createProbe.structuredContent?.file ? ".file" : "";
    const deriveBase = resolveDeriveBaseArg(mcp, "azure");

    mcp.accelerator.clearCaches();
    const t1 = performance.now();
    for (let i = 0; i < batchSamples; i++) {
      const r = await mcp.executeTool("vfx_batch_execute", {
        steps: [
          makeBatchStep(mcp, "gen", "vfx_create", { preset: "curve", name: "Bench Workflow Slash" }),
          makeBatchStep(mcp, "pal", "vfx_derive_palette", { ...deriveBase, hueShift: 45, contrast: 1.05 }),
          makeBatchStep(mcp, "val", "vfx_validate", { file: `$steps.gen${fileSuffix}` }),
          makeBatchStep(mcp, "pre", "vfx_preview", { file: `$steps.gen${fileSuffix}`, frameIndex: 10, scale: 1, includeBase64: true }),
          makeBatchStep(mcp, "ins", "vfx_inspect", { file: `$steps.gen${fileSuffix}`, mode: "fast", includeAudio: false })
        ]
      });
      sink += r.content[0].text.length;
    }
    const accelBatchMs = performance.now() - t1;
    workloads.push(formatRecord(
      "batch_workflow",
      "6. vfx_batch_execute (5-step agent pipeline)",
      batchSamples,
      baseBatchMs,
      accelBatchMs,
      `5 tools/call (create->derive->validate->preview->inspect); mc3d=${mc3d.id}; sink=${sink}`
    ));
  }

  const logSum = workloads.reduce((acc, w) => acc + Math.log(Math.max(0.01, w.speedup)), 0);
  const geometricMeanSpeedup = +Math.exp(logSum / workloads.length).toFixed(2);
  const totalBaselineMs = +workloads.reduce((acc, w) => acc + w.baselineMs, 0).toFixed(3);
  const totalAcceleratedMs = +workloads.reduce((acc, w) => acc + w.acceleratedMs, 0).toFixed(3);
  const compositeSpeedup = +(totalBaselineMs / Math.max(0.001, totalAcceleratedMs)).toFixed(2);

  const acceleratorMetrics = mcp.getMetrics();
  mcp.dispose();

  const cpus = os.cpus() || [];
  return {
    meta: {
      gitHead: resolveGitHead(),
      nodeVersion: process.version,
      platform: `${process.platform}/${process.arch}`,
      cpuCount: cpus.length,
      cpuModel: cpus[0]?.model || "unknown",
      samples,
      order: "jit-warmup -> isolated baseline then accelerated per workload",
      timestamp: new Date().toISOString()
    },
    workloads,
    summary: {
      totalBaselineMs,
      totalAcceleratedMs,
      compositeSpeedup,
      geometricMeanSpeedup
    },
    acceleratorMetrics
  };
}

// @section render_markdown_report | 将基准测试结果格式化为易读 Markdown 表格报告
function renderMarkdownReport(report) {
  const { meta, workloads, summary, acceleratorMetrics } = report;
  const lines = [
    "# Anormal VFX Pix — WebMCP Acceleration Benchmark",
    "",
    `- **Git HEAD**: \`${meta.gitHead}\``,
    `- **Runtime**: Node \`${meta.nodeVersion}\` (${meta.platform}, ${meta.cpuCount} cores — ${meta.cpuModel})`,
    `- **Samples**: \`${meta.samples}\` | **Order**: ${meta.order}`,
    "",
    "| Workload | Samples | Baseline (ms) | Accelerated (ms) | Base / op (ms) | Accel / op (ms) | Speedup |",
    "| :--- | ---: | ---: | ---: | ---: | ---: | ---: |"
  ];

  for (const w of workloads) {
    lines.push(
      `| ${w.label} | ${w.samples} | ${w.baselineMs.toFixed(2)} | ${w.acceleratedMs.toFixed(2)} | ${w.baselinePerOpMs.toFixed(3)} | ${w.acceleratedPerOpMs.toFixed(3)} | **${w.speedup.toFixed(1)}x** |`
    );
  }

  lines.push(
    "",
    "## Summary",
    "",
    `- **Total Baseline**: \`${summary.totalBaselineMs.toFixed(2)} ms\``,
    `- **Total Accelerated**: \`${summary.totalAcceleratedMs.toFixed(2)} ms\``,
    `- **Composite Speedup**: **${summary.compositeSpeedup.toFixed(1)}x**`,
    `- **Geometric Mean Speedup**: **${summary.geometricMeanSpeedup.toFixed(1)}x**`,
    `- **Accelerator Telemetry**: calls=${acceleratorMetrics.calls}, cacheHits=${acceleratorMetrics.cacheHits}, coalescedHits=${acceleratorMetrics.coalescedHits}, hitRate=${(acceleratorMetrics.hitRate * 100).toFixed(1)}%`
  );
  return lines.join("\n");
}

// @section main | 命令行入口：解析参数并输出 Markdown 或 JSON 基准报告
async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: node scripts/bench-webmcp.mjs [--samples=50] [--json]");
    return;
  }
  const report = await runBenchmarks(args.samples);
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(renderMarkdownReport(report));
  }
}

main().catch(err => {
  console.error(err?.stack || String(err));
  process.exitCode = 1;
});
