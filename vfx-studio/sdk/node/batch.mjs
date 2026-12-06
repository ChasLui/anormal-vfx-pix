/**
 * Node-only deterministic matrix batch renderer for Anormal VFX Pix.
 * Expands inputs x palettes x elements x seeds (capped at 64), reuses multi-core
 * worker pool via renderPipelineBatchParallel (auto-fallback for extraAssets),
 * writes per-variant outputs + optional GIF/APNG/atlas + peak-frame contact sheet
 * + batch-manifest.json with optional quality inspection summary.
 */
import fs from "node:fs";
import path from "node:path";
import { createRegistry } from "../assets/registry.js";
import { ELEMENT_IDS, LAYER_NODE_TYPES } from "../core/categories.js";
import { compileVfxFile, validateVfxFile, VFX_FILE_FORMAT } from "../core/vfx-file.js";
import { inspectVfxRender } from "../core/inspector.js";
import { composeRenderFramesRgba } from "../export/index.js";
import {
  collectImpactEvents,
  encodePng,
  loadVfxInput,
  parseAtlasFormats,
  writeExtraExports
} from "./render.mjs";
import { renderPipelineBatchParallel } from "./parallel.mjs";
import { assertPathWithinRoot, validateSafeDir, writeFileAtomic } from "./fs-safe.mjs";

const ELEMENT_TAG_MAP = {
  fire: "fire",
  ice: "ice",
  thunder: "lightning",
  venom: "poison",
  void: "dark",
  holy: "holy",
  wind: "wind",
  water: "water",
  earth: "earth",
  blood: "blood",
  arcane: "arcane"
};

const MAX_BATCH_ITEMS_HARD = 64;

// @section sanitize_slug | 清洗目录与文件名前缀为安全标识符
function sanitizeSlug(raw, fallback = "vfx") {
  const replaced = String(raw || fallback)
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "_");
  let start = 0;
  let end = replaced.length;
  while (start < end && replaced.charCodeAt(start) === 95) start++;
  while (end > start && replaced.charCodeAt(end - 1) === 95) end--;
  return replaced.slice(start, end).slice(0, 64) || fallback;
}

// @section alloc_unique_id | 在现有节点或连线标识集合外确定性分配新标识
function allocUniqueId(existingSet, prefix) {
  let k = 1;
  while (existingSet.has(`${prefix}_${k}`)) k++;
  const id = `${prefix}_${k}`;
  existingSet.add(id);
  return id;
}

// @section collect_vfx_files_dir | 无竞态递归收集目录下所有非隐藏 vfx.json 文件
function collectVfxFilesDir(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return out;
    throw err;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (let i = 0; i < entries.length; i++) {
    const ent = entries[i];
    if (ent.name.startsWith(".") || ent.isSymbolicLink()) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) collectVfxFilesDir(full, out);
    else if (ent.isFile() && ent.name.endsWith(".vfx.json")) out.push(full);
  }
  return out;
}

// @section resolve_batch_inputs | 展开单文件、目录或数组形式的批量特效输入
function resolveBatchInputs(inputs) {
  const rawList = Array.isArray(inputs) ? inputs : (inputs != null ? [inputs] : []);
  if (rawList.length === 0) {
    throw new Error("batchRenderMatrix requires at least one input (.vfx.json path, directory, or vfx-file object)");
  }
  const resolved = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (typeof item === "string") {
      if (!item.trim() || item.includes("\0")) {
        throw new Error(`Invalid input path at index ${i}`);
      }
      const abs = path.resolve(item);
      let isDir = false;
      try {
        fs.readdirSync(abs, { withFileTypes: true });
        isDir = true;
      } catch (err) {
        if (err?.code === "ENOTDIR") {
          isDir = false;
        } else {
          throw new Error(`Failed to access input "${item}": ${err.message}`);
        }
      }
      if (isDir) {
        const files = collectVfxFilesDir(abs);
        for (const fp of files) {
          const obj = loadVfxInput(fp);
          const base = path.basename(fp).replace(/\.vfx\.json$/i, "").replace(/\.json$/i, "");
          resolved.push({ source: fp, baseSlug: sanitizeSlug(base, `input_${resolved.length + 1}`), fileObj: obj });
        }
      } else {
        const obj = loadVfxInput(abs);
        const base = path.basename(abs).replace(/\.vfx\.json$/i, "").replace(/\.json$/i, "");
        resolved.push({ source: abs, baseSlug: sanitizeSlug(base, `input_${resolved.length + 1}`), fileObj: obj });
      }
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const base = item.id || item.name || `input_${resolved.length + 1}`;
      resolved.push({ source: `memory:${base}`, baseSlug: sanitizeSlug(base, `input_${resolved.length + 1}`), fileObj: item });
    } else {
      throw new TypeError(`Invalid batch input at index ${i}: expected path string or vfx-file object`);
    }
  }
  if (resolved.length === 0) {
    throw new Error("No .vfx.json files found in batch inputs");
  }
  return resolved;
}

// @section normalize_dimension_list | 校验并规范化矩阵维度数组
function normalizeStringDim(list, label) {
  if (list === undefined || list === null) return [null];
  if (!Array.isArray(list)) {
    throw new TypeError(`${label} must be an array of strings`);
  }
  const clean = list.map(x => String(x ?? "").trim()).filter(Boolean);
  return clean.length > 0 ? [...new Set(clean)] : [null];
}

// @section normalize_seed_dim | 校验并规范化矩阵种子整数数组
function normalizeSeedDim(seeds) {
  if (seeds === undefined || seeds === null) return [null];
  if (!Array.isArray(seeds)) {
    throw new TypeError("seeds must be an array of integers");
  }
  if (seeds.length === 0) return [null];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < seeds.length; i++) {
    const n = Number(seeds[i]);
    if (!Number.isInteger(n)) {
      throw new RangeError(`Invalid seed at index ${i}: expected an integer, got ${seeds[i]}`);
    }
    if (!seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

// @section apply_matrix_overrides | 深拷贝工程并注入色板、元素与随机种子覆盖项
function applyMatrixOverrides(sourceFile, { palette, element, seed }, registry) {
  if (sourceFile?.format !== VFX_FILE_FORMAT) {
    throw new Error(`Batch matrix requires vfx-file/1 input, got format "${sourceFile?.format}"`);
  }
  const variant = structuredClone(sourceFile);
  if (!variant.graph || typeof variant.graph !== "object") {
    variant.graph = { nodes: [], wires: [] };
  }
  if (!Array.isArray(variant.graph.nodes)) variant.graph.nodes = [];
  if (!Array.isArray(variant.graph.wires)) variant.graph.wires = [];

  const nodes = variant.graph.nodes;
  const wires = variant.graph.wires;
  const nodeIds = new Set(nodes.map(n => n?.id).filter(Boolean));
  const wireIds = new Set(wires.map(w => w?.id).filter(Boolean));
  const layerNodes = nodes.filter(n => n && !n.bypass && LAYER_NODE_TYPES.has(n.type));

  // @section apply_matrix_overrides:palette | 覆写或挂载指定色板节点
  if (palette !== null) {
    if (!registry.get("palette", palette)) {
      throw new Error(`Unknown palette "${palette}"`);
    }
    const palNodes = nodes.filter(n => n && !n.bypass && n.type === "palette");
    if (palNodes.length > 0) {
      for (let i = 0; i < palNodes.length; i++) {
        if (!palNodes[i].data || typeof palNodes[i].data !== "object") palNodes[i].data = {};
        palNodes[i].data.assetId = palette;
        delete palNodes[i].data.custom;
      }
    } else if (layerNodes.length > 0) {
      const pid = allocUniqueId(nodeIds, "n_bat_pal");
      nodes.push({ id: pid, type: "palette", x: 70, y: 240, bypass: false, data: { assetId: palette } });
      for (let i = 0; i < layerNodes.length; i++) {
        wires.push({ id: allocUniqueId(wireIds, "w_bat_pal"), from: pid, to: layerNodes[i].id, port: "palette" });
      }
    }
  }

  // @section apply_matrix_overrides:element | 覆写或挂载指定元素粒子节点
  if (element !== null) {
    if (!registry.get("element", element)) {
      throw new Error(`Unknown element "${element}"`);
    }
    const elNodes = nodes.filter(n => n && !n.bypass && n.type === "element");
    if (elNodes.length > 0) {
      for (let i = 0; i < elNodes.length; i++) {
        if (!elNodes[i].data || typeof elNodes[i].data !== "object") elNodes[i].data = {};
        elNodes[i].data.assetId = element;
      }
    } else if (layerNodes.length > 0) {
      const eid = allocUniqueId(nodeIds, "n_bat_el");
      nodes.push({ id: eid, type: "element", x: 70, y: 360, bypass: false, data: { assetId: element } });
      wires.push({ id: allocUniqueId(wireIds, "w_bat_el"), from: eid, to: layerNodes[0].id, port: "element" });
    }
    const tag = ELEMENT_TAG_MAP[element];
    if (tag && ELEMENT_IDS.includes(tag)) {
      variant.elements = [tag];
    }
  }

  // @section apply_matrix_overrides:seed | 为所有激活图层写入指定确定性随机种子
  if (seed !== null) {
    for (let i = 0; i < layerNodes.length; i++) {
      if (!layerNodes[i].data || typeof layerNodes[i].data !== "object") layerNodes[i].data = {};
      layerNodes[i].data.seed = seed;
    }
  }

  const check = validateVfxFile(variant, registry);
  if (!check.ok) {
    throw new Error(`Invalid batch variant: ${check.errors.join("; ")}`);
  }
  return variant;
}

// @section pick_peak_frame | 从合成后 RGBA 帧序列选出视觉能量峰值帧索引
function pickPeakFrame(rgbaFrames, width, height) {
  let bestIdx = 0;
  let bestEnergy = -1;
  const totalBytes = width * height * 4;
  for (let f = 0; f < rgbaFrames.length; f++) {
    const buf = rgbaFrames[f];
    let energy = 0;
    for (let i = 0; i < totalBytes; i += 4) {
      const a = buf[i + 3];
      if (a === 0) continue;
      energy += (0.2126 * buf[i] + 0.7152 * buf[i + 1] + 0.0722 * buf[i + 2]) * a;
    }
    if (energy > bestEnergy) {
      bestEnergy = energy;
      bestIdx = f;
    }
  }
  return bestIdx;
}

// @section compose_batch_contact_sheet | 将全部变体峰值帧按网格合成为总览联系表 PNG
function composeBatchContactSheet(peakEntries, scale) {
  const count = peakEntries.length;
  let maxW = 1;
  let maxH = 1;
  for (let i = 0; i < count; i++) {
    if (peakEntries[i].width > maxW) maxW = peakEntries[i].width;
    if (peakEntries[i].height > maxH) maxH = peakEntries[i].height;
  }
  const cellW = maxW * scale;
  const cellH = maxH * scale;
  const pad = 2;
  const cols = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  const sheetW = cols * cellW + Math.max(0, cols - 1) * pad;
  const sheetH = rows * cellH + Math.max(0, rows - 1) * pad;
  const rgba = new Uint8Array(sheetW * sheetH * 4);
  const dstStride = sheetW * 4;

  for (let idx = 0; idx < count; idx++) {
    const entry = peakEntries[idx];
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const cellX = col * (cellW + pad);
    const cellY = row * (cellH + pad);
    const offX = cellX + Math.floor((cellW - entry.width * scale) * 0.5);
    const offY = cellY + Math.floor((cellH - entry.height * scale) * 0.5);
    const src = entry.rgba;
    const srcW = entry.width;
    const srcH = entry.height;
    const srcStride = srcW * 4;

    for (let y = 0; y < srcH; y++) {
      const sRow = y * srcStride;
      const dRowBase = (offY + y * scale) * dstStride + offX * 4;
      for (let x = 0; x < srcW; x++) {
        const si = sRow + (x << 2);
        const a = src[si + 3];
        if (a === 0) continue;
        const r = src[si];
        const g = src[si + 1];
        const b = src[si + 2];
        let di = dRowBase + x * scale * 4;
        for (let kx = 0; kx < scale; kx++, di += 4) {
          rgba[di] = r;
          rgba[di + 1] = g;
          rgba[di + 2] = b;
          rgba[di + 3] = a;
        }
      }
      if (scale > 1) {
        const span = srcW * scale * 4;
        const firstRow = rgba.subarray(dRowBase, dRowBase + span);
        for (let ky = 1; ky < scale; ky++) {
          rgba.set(firstRow, dRowBase + ky * dstStride);
        }
      }
    }
  }

  return {
    width: sheetW,
    height: sheetH,
    cols,
    rows,
    png: encodePng(sheetW, sheetH, rgba)
  };
}

// @section check_abort | 检查外部取消信号并在已取消时抛出中止异常
function checkAbort(signal) {
  if (signal?.aborted) {
    throw Object.assign(new Error("Batch render cancelled"), { code: "CANCELLED", name: "AbortError" });
  }
}

// @section batch_render_matrix | 展开参数矩阵并多核批量渲染变体、峰值总览图与清单
export function batchRenderMatrix({
  inputs,
  palettes = null,
  elements = null,
  seeds = null,
  outDir,
  prefix = "",
  contactSheet = true,
  scale = 1,
  gif = false,
  apng = false,
  atlas = "",
  trim = false,
  fps = undefined,
  inspect = false,
  maxItems = 64,
  allowedRoot = null,
  customPalettes = [],
  extraAssets = [],
  registry = null,
  signal = null
} = {}) {
  checkAbort(signal);

  // @section batch_render_matrix:validate | 校验目录边界、前缀与批量上限参数
  const absOut = validateSafeDir(outDir, { allowedRoot, label: "outDir" });
  if (typeof prefix !== "string") {
    throw new TypeError("batchRenderMatrix prefix must be a string");
  }
  if (prefix && (/[\\/\0]/.test(prefix) || prefix === "." || prefix === ".." || prefix.includes(".."))) {
    throw new Error("batchRenderMatrix prefix must not contain path separators or traversal segments");
  }
  if (!Number.isInteger(scale) || scale < 1 || scale > 4) {
    throw new RangeError(`batchRenderMatrix scale must be an integer in 1..4, got ${scale}`);
  }
  let overrideFps = null;
  if (fps !== undefined && fps !== null) {
    const numFps = Number(fps);
    if (!Number.isFinite(numFps) || numFps < 1 || numFps > 120) {
      throw new RangeError(`batchRenderMatrix fps must be a number in 1..120, got ${fps}`);
    }
    overrideFps = numFps;
  }
  if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > MAX_BATCH_ITEMS_HARD) {
    throw new RangeError(`batchRenderMatrix maxItems must be an integer in 1..${MAX_BATCH_ITEMS_HARD}, got ${maxItems}`);
  }
  const atlasFormats = parseAtlasFormats(atlas);

  const resolvedInputs = resolveBatchInputs(inputs);
  const palList = normalizeStringDim(palettes, "palettes");
  const elList = normalizeStringDim(elements, "elements");
  const seedList = normalizeSeedDim(seeds);

  const totalCount = resolvedInputs.length * palList.length * elList.length * seedList.length;
  if (totalCount > maxItems) {
    throw new RangeError(`Batch matrix expands to ${totalCount} items, exceeding maxItems limit (${maxItems})`);
  }

  // @section batch_render_matrix:expand | 展开全部组合并构造校验通过的变体工程列表
  const extraAssetList = Array.isArray(extraAssets) ? extraAssets : [];
  const mergedCustomPalettes = Array.isArray(customPalettes) ? customPalettes.slice() : [];
  const seenPalIds = new Set(mergedCustomPalettes.map(p => p?.id).filter(Boolean));
  for (const inp of resolvedInputs) {
    if (Array.isArray(inp.fileObj?.customPalettes)) {
      for (const cp of inp.fileObj.customPalettes) {
        if (cp?.id && !seenPalIds.has(cp.id)) {
          seenPalIds.add(cp.id);
          mergedCustomPalettes.push(cp);
        }
      }
    }
  }
  const reg = registry || createRegistry(mergedCustomPalettes, extraAssetList);

  const jobs = [];
  const usedSlugs = new Set();
  const safePrefix = prefix ? sanitizeSlug(prefix, "") : "";
  for (let ii = 0; ii < resolvedInputs.length; ii++) {
    const inp = resolvedInputs[ii];
    for (let pi = 0; pi < palList.length; pi++) {
      for (let ei = 0; ei < elList.length; ei++) {
        for (let si = 0; si < seedList.length; si++) {
          const idx = jobs.length;
          const palette = palList[pi];
          const element = elList[ei];
          const seed = seedList[si];
          const variantFile = applyMatrixOverrides(inp.fileObj, { palette, element, seed }, reg);
          const compiledProject = compileVfxFile(variantFile, reg);
          const parts = [
            String(idx + 1).padStart(2, "0"),
            safePrefix || null,
            inp.baseSlug,
            palette ? `pal_${sanitizeSlug(palette, "p")}` : null,
            element ? `el_${sanitizeSlug(element, "e")}` : null,
            seed !== null ? `s_${seed}` : null
          ].filter(Boolean);
          let slug = sanitizeSlug(parts.join("_"), `item_${idx + 1}`);
          if (usedSlugs.has(slug)) {
            let n = 2;
            while (usedSlugs.has(`${slug}_${n}`)) n++;
            slug = `${slug}_${n}`;
          }
          usedSlugs.add(slug);
          jobs.push({
            index: idx,
            slug,
            source: inp.source,
            palette,
            element,
            seed,
            file: variantFile,
            project: compiledProject
          });
        }
      }
    }
  }

  // @section batch_render_matrix:render | 复用多核渲染池并发渲染全矩阵并自动处理插件回退
  checkAbort(signal);
  const rendered = renderPipelineBatchParallel(
    jobs.map(j => j.file),
    {
      includeFrames: true,
      includeAudioPcm: Boolean(inspect),
      customPalettes: mergedCustomPalettes,
      extraAssets: extraAssetList,
      registry: registry || null
    }
  );
  checkAbort(signal);

  // @section batch_render_matrix:write | 落盘单变体产物、附加导出与质量检查结果
  fs.mkdirSync(absOut, { recursive: true });
  const peakEntries = [];
  const items = [];
  const gradeCounts = { S: 0, A: 0, B: 0, C: 0, D: 0 };
  let scoreSum = 0;
  let inspectFailCount = 0;

  for (let i = 0; i < jobs.length; i++) {
    checkAbort(signal);
    const job = jobs[i];
    const r = rendered[i];
    const exportFps = overrideFps ?? r.fps;
    const itemDir = assertPathWithinRoot(absOut, path.join(absOut, job.slug));
    fs.mkdirSync(itemDir, { recursive: true });
    const base = job.slug;

    const files = {
      front: path.join(itemDir, `${base}_front.png`),
      back: path.join(itemDir, `${base}_back.png`),
      sfx: path.join(itemDir, `${base}_sfx.wav`),
      meta: path.join(itemDir, `${base}_meta.json`)
    };
    writeFileAtomic(files.front, r.frontPng);
    writeFileAtomic(files.back, r.backPng);
    writeFileAtomic(files.sfx, r.wav);
    writeFileAtomic(files.meta, JSON.stringify({
      frameWidth: r.width,
      frameHeight: r.height,
      frameCount: r.frameCount,
      fps: exportFps,
      bakeMs: r.bakeMs,
      telemetry: r.telemetry
    }, null, 2) + "\n", "utf8");

    let atlasInfo = null;
    if (gif || apng || trim || atlasFormats.length > 0) {
      const events = collectImpactEvents(r.telemetry, Array.isArray(r.impacts) ? r.impacts : [], exportFps);
      const loop = Boolean(
        job.file?.playback?.mode === "loop"
        || job.project?.playback?.mode === "loop"
        || (Array.isArray(job.project?.layers) && job.project.layers.some(l => l && !l.hidden && (l.seamlessLoop || l.kind === "emitter")))
      );
      const extra = writeExtraExports({
        absOut: itemDir,
        base,
        frames: r.frames,
        width: r.width,
        height: r.height,
        fps: exportFps,
        loop,
        anchor: job.file?.anchor || job.project?.anchor || null,
        events,
        gif: Boolean(gif),
        apng: Boolean(apng),
        atlasFormats,
        trim: Boolean(trim),
        scale
      });
      Object.assign(files, extra.extraFiles);
      atlasInfo = extra.atlasInfo;
    }

    const rgbaFrames = composeRenderFramesRgba({ width: r.width, height: r.height, frames: r.frames });
    const peakFrame = pickPeakFrame(rgbaFrames, r.width, r.height);
    if (contactSheet) {
      peakEntries.push({ rgba: rgbaFrames[peakFrame], width: r.width, height: r.height });
    }

    let inspectReport = null;
    if (inspect) {
      const audioStub = r.wetL && r.wetR
        ? {
          wetL: r.wetL,
          wetR: r.wetR,
          sr: 44100,
          durationSec: r.wetL.length / 44100,
          impacts: Array.isArray(r.impacts) ? r.impacts : []
        }
        : null;
      const fullReport = inspectVfxRender(
        { width: r.width, height: r.height, frameCount: r.frameCount, fps: exportFps, frames: r.frames, telemetry: r.telemetry, name: job.slug },
        { audio: audioStub, project: { ...job.project, playback: job.file?.playback || job.project?.playback || null }, registry: reg, perFrame: false }
      );
      inspectReport = {
        ok: fullReport.ok,
        score: fullReport.score,
        grade: fullReport.grade,
        warnings: fullReport.warnings,
        peakFrame: fullReport.visual.peakFrame,
        peakCoverage: fullReport.visual.peakCoverage,
        loopSeamlessScore: fullReport.visual.loopSeamlessScore
      };
      scoreSum += fullReport.score;
      if (Object.prototype.hasOwnProperty.call(gradeCounts, fullReport.grade)) {
        gradeCounts[fullReport.grade]++;
      }
      if (!fullReport.ok) inspectFailCount++;
    }

    items.push({
      index: job.index,
      slug: job.slug,
      source: job.source,
      palette: job.palette,
      element: job.element,
      seed: job.seed,
      width: r.width,
      height: r.height,
      frameCount: r.frameCount,
      fps: exportFps,
      bakeMs: +r.bakeMs.toFixed(1),
      peakFrame,
      outDir: itemDir,
      files,
      ...(atlasInfo ? { atlas: atlasInfo } : {}),
      ...(inspectReport ? { inspect: inspectReport } : {})
    });
  }

  // @section batch_render_matrix:finalize | 生成峰值总览联系表并原子写入批量清单
  let contactSheetPath = null;
  let contactSheetMeta = null;
  if (contactSheet && peakEntries.length > 0) {
    const sheet = composeBatchContactSheet(peakEntries, scale);
    contactSheetPath = assertPathWithinRoot(absOut, path.join(absOut, "batch_contact_sheet.png"));
    writeFileAtomic(contactSheetPath, sheet.png);
    contactSheetMeta = {
      path: contactSheetPath,
      width: sheet.width,
      height: sheet.height,
      cols: sheet.cols,
      rows: sheet.rows,
      scale
    };
  }

  const inspectSummary = inspect
    ? {
      averageScore: items.length > 0 ? +(scoreSum / items.length).toFixed(2) : 0,
      failedCount: inspectFailCount,
      grades: gradeCounts
    }
    : null;

  const manifestPath = assertPathWithinRoot(absOut, path.join(absOut, "batch-manifest.json"));
  const manifest = {
    ok: true,
    generatedBy: "anormal-vfx-pix/batch",
    outDir: absOut,
    count: items.length,
    contactSheet: contactSheetMeta,
    ...(inspectSummary ? { inspectSummary } : {}),
    items
  };
  writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  return {
    ok: true,
    outDir: absOut,
    count: items.length,
    contactSheetPath,
    contactSheet: contactSheetMeta,
    manifestPath,
    ...(inspectSummary ? { inspectSummary } : {}),
    items
  };
}
