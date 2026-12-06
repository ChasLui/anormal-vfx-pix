/**
 * 10 Core W3C WebMCP Tools for Anormal VFX Pix (zero-dependency, strictly browser-safe):
 * vfx_catalog, vfx_validate, vfx_create, vfx_derive_palette, vfx_preview,
 * vfx_inspect, vfx_remix, vfx_export, vfx_batch_execute, vfx_webmcp_stats.
 */
import { createVfxFile } from "../core/vfx-file.js";
import {
  buildDerivedPalette,
  derivePaletteColors,
  PALETTE_DERIVE_PRESETS
} from "../core/palette-derive.js";
import {
  getTemplateById,
  getTemplateStats,
  listTemplateMeta
} from "../templates/index.js";
import { formatToolResult } from "./runtime.js";

const CATALOG_TYPE_ENUM = [
  "all", "node", "texture", "body", "trait", "element", "palette", "mc_shader", "mc_postfx", "preset", "template"
];

const PRESET_ENUM = [
  "curve", "blank", "projectile", "beam", "emitter", "status", "body", "impact", "aoe",
  "mc3d_slash", "mc3d_ink", "mc3d_beam"
];

const DERIVE_PRESET_ENUM = Object.keys(PALETTE_DERIVE_PRESETS);
const EXPORT_FORMAT_ENUM = ["png", "gif", "apng", "atlas", "mc3d", "wav"];
const FORBIDDEN_PATH_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_BATCH_STEPS = 32;

// @section extract_exec_signal | 从 W3C ModelContextClient 或 AbortSignal 提取中止信号
function extractExecSignal(clientOrSignal) {
  if (!clientOrSignal || typeof clientOrSignal !== "object") return null;
  if (typeof clientOrSignal.aborted === "boolean") return clientOrSignal;
  if (clientOrSignal.signal && typeof clientOrSignal.signal.aborted === "boolean") {
    return clientOrSignal.signal;
  }
  return null;
}

// @section resolve_dot_path | 安全解析点分路径并拦截原型链危险键名
function resolveDotPath(root, dotPath) {
  if (!dotPath) return root;
  const parts = dotPath.split(".");
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg || FORBIDDEN_PATH_KEYS.has(seg)) {
      throw new Error(`Forbidden reference path segment "${seg}"`);
    }
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return undefined;
    }
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(seg)) return undefined;
      cur = cur[Number(seg)];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
      cur = cur[seg];
    }
  }
  return cur;
}

// @section has_batch_ref | 快速检测入参对象中是否包含 $prev 或 $steps 动态引用
function hasBatchRef(value) {
  if (typeof value === "string") {
    return value === "$prev" || value.startsWith("$prev.") || value.startsWith("$steps.");
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (hasBatchRef(value[i])) return true;
    }
    return false;
  }
  if (value !== null && typeof value === "object") {
    for (const k in value) {
      if (Object.prototype.hasOwnProperty.call(value, k) && hasBatchRef(value[k])) return true;
    }
  }
  return false;
}

// @section substitute_batch_refs | 递归替换批处理步骤入参中的 $prev 与 $steps 引用
function substituteBatchRefs(value, prevData, stepResults) {
  if (!hasBatchRef(value)) return value;
  if (typeof value === "string") {
    if (value === "$prev") return prevData;
    if (value.startsWith("$prev.")) {
      return resolveDotPath(prevData, value.slice(6));
    }
    if (value.startsWith("$steps.")) {
      const rest = value.slice(7);
      const dot = rest.indexOf(".");
      if (dot < 0) {
        if (!rest || FORBIDDEN_PATH_KEYS.has(rest)) {
          throw new Error(`Forbidden step reference "${rest}"`);
        }
        return stepResults.get(rest);
      }
      const stepId = rest.slice(0, dot);
      if (!stepId || FORBIDDEN_PATH_KEYS.has(stepId)) {
        throw new Error(`Forbidden step reference "${stepId}"`);
      }
      return resolveDotPath(stepResults.get(stepId), rest.slice(dot + 1));
    }
    return value;
  }

  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      out[i] = substituteBatchRefs(value[i], prevData, stepResults);
    }
    return out;
  }

  if (value !== null && typeof value === "object") {
    const out = {};
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (FORBIDDEN_PATH_KEYS.has(k)) continue;
      out[k] = substituteBatchRefs(value[k], prevData, stepResults);
    }
    return out;
  }

  return value;
}

// @section create_core_webmcp_tools | 构建 10 项核心 W3C WebMCP 像素特效工具定义集合
export function createCoreWebMcpTools({
  accelerator,
  runtime = null,
  getCustomPalettes = null,
  getExtraAssets = null,
  getTemplateByFile = null
} = {}) {
  if (!accelerator) {
    throw new TypeError("createCoreWebMcpTools requires an accelerator instance");
  }

  // @section resolve_dynamic_context | 动态读取宿主自定义色板与扩展资产列表
  const resolveContext = () => {
    const customPalettes = typeof getCustomPalettes === "function" ? (getCustomPalettes() || []) : [];
    const extraAssets = typeof getExtraAssets === "function" ? (getExtraAssets() || []) : [];
    return { customPalettes, extraAssets };
  };

  const _catalogEnvelopeCache = new Map();
  const _derivePaletteCache = new Map();

  // @section tool_vfx_catalog | 定义内置与自定义像素特效资产目录查询工具
  const catalogTool = {
    name: "vfx_catalog",
    title: "VFX Asset Catalog",
    description: "List built-in and custom pixel VFX assets (8,200+ built-in nodes across textures, bodies, traits, elements, palettes, MC3D shaders/postfx, plus presets and 2,600+ templates) with search, family/tag filter, and pagination. Call before creating or editing a vfx-file/1 project.",
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string", enum: CATALOG_TYPE_ENUM },
        compact: { type: "boolean" },
        q: { type: "string" },
        family: { type: "string" },
        tag: { type: "string" },
        pipeline: { type: "string", enum: ["pixel", "mc3d"] },
        category: { type: "string" },
        element: { type: "string" },
        palette: { type: "string" },
        trait: { type: "string" },
        shapeKind: { type: "string" },
        playbackMode: { type: "string" },
        curatedOnly: { type: "boolean" },
        featuredOnly: { type: "boolean" },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 0, maximum: 200 }
      },
      additionalProperties: false
    },
    outputSchema: {
      type: "object",
      required: ["ok", "type", "compact", "cached", "catalog"],
      properties: {
        ok: { type: "boolean" },
        type: { type: "string" },
        compact: { type: "boolean" },
        cached: { type: "boolean" },
        catalog: { type: "object" }
      }
    },
    annotations: {
      readOnlyHint: true,
      consequentialHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    execute: input => {
      const type = input.type || "all";
      const compact = input.compact !== undefined ? Boolean(input.compact) : true;
      const buildTemplateSlice = () => {
        const offset = Number.isInteger(input.offset) && input.offset >= 0 ? input.offset : 0;
        const limit = Number.isInteger(input.limit) && input.limit >= 0 ? Math.min(input.limit, 200) : 50;
        const queryOpts = {
          ...(typeof input.q === "string" && input.q.trim() ? { q: input.q.trim() } : {}),
          ...(typeof input.tag === "string" && input.tag.trim() ? { tag: input.tag.trim() } : {}),
          ...(typeof input.pipeline === "string" && input.pipeline ? { pipeline: input.pipeline } : {}),
          ...(typeof input.category === "string" && input.category.trim() ? { category: input.category.trim() } : {}),
          ...(typeof input.element === "string" && input.element.trim() ? { element: input.element.trim() } : {}),
          ...(typeof input.palette === "string" && input.palette.trim() ? { palette: input.palette.trim() } : {}),
          ...(typeof input.trait === "string" && input.trait.trim() ? { trait: input.trait.trim() } : {}),
          ...(typeof input.shapeKind === "string" && input.shapeKind.trim() ? { shapeKind: input.shapeKind.trim() } : {}),
          ...(typeof input.playbackMode === "string" && input.playbackMode.trim() ? { playbackMode: input.playbackMode.trim() } : {}),
          ...(input.curatedOnly ? { curatedOnly: true } : {}),
          ...(input.featuredOnly ? { featuredOnly: true } : {}),
          offset,
          limit
        };
        return { queryOpts, queryKey: JSON.stringify(queryOpts) };
      };
      const materializeTemplatePayload = queryOpts => {
        const stats = getTemplateStats();
        const page = listTemplateMeta(queryOpts);
        const templates = compact
          ? page.templates.map(t => ({
            id: t.id,
            dataId: t.dataId,
            fileName: t.fileName,
            name: t.name,
            pipeline: t.pipeline,
            category: t.category,
            elements: t.elements,
            paletteId: t.paletteId,
            curated: t.curated
          }))
          : page.templates;
        return {
          templateCount: stats.total,
          templateStats: stats,
          templatePagination: {
            total: page.total,
            filtered: page.filtered,
            offset: page.offset,
            limit: page.limit,
            hasMore: page.hasMore
          },
          total: page.total,
          filtered: page.filtered,
          offset: page.offset,
          limit: page.limit,
          hasMore: page.hasMore,
          templates
        };
      };

      if (type === "template") {
        const { queryOpts, queryKey } = buildTemplateSlice();
        const cacheKey = JSON.stringify(["tpl", compact ? 1 : 0, queryKey]);
        const hitEnv = _catalogEnvelopeCache.get(cacheKey);
        if (hitEnv) return hitEnv;
        const catalogData = materializeTemplatePayload(queryOpts);
        const text = JSON.stringify(catalogData);
        const env = formatToolResult(
          { ok: true, type: "template", compact, cached: false, catalog: catalogData },
          { text }
        );
        const cachedEnv = Object.freeze({
          content: Object.freeze([Object.freeze({ type: "text", text })]),
          structuredContent: Object.freeze({ ok: true, type: "template", compact, cached: true, catalog: catalogData })
        });
        if (_catalogEnvelopeCache.size > 64) _catalogEnvelopeCache.clear();
        _catalogEnvelopeCache.set(cacheKey, cachedEnv);
        return env;
      }

      const { customPalettes, extraAssets } = resolveContext();
      const snap = accelerator.getCatalogSnapshot(type, {
        compact,
        customPalettes,
        extraAssets,
        q: input.q,
        family: input.family,
        tag: input.tag,
        curatedOnly: input.curatedOnly,
        offset: input.offset,
        limit: input.limit
      });
      const snapKey = snap.cacheKey || snap.json;
      if (type === "all") {
        const { queryOpts, queryKey } = buildTemplateSlice();
        const cacheKey = JSON.stringify(["all", compact ? 1 : 0, snapKey, queryKey]);
        if (snap.cached) {
          const hitEnv = _catalogEnvelopeCache.get(cacheKey);
          if (hitEnv) return hitEnv;
        }
        const tplSlice = materializeTemplatePayload(queryOpts);
        const mergedData = {
          ...snap.data,
          templateCount: tplSlice.templateCount,
          templateStats: tplSlice.templateStats,
          templatePagination: tplSlice.templatePagination,
          templates: tplSlice.templates
        };
        const text = JSON.stringify(mergedData);
        const cachedEnv = Object.freeze({
          content: Object.freeze([Object.freeze({ type: "text", text })]),
          structuredContent: Object.freeze({ ok: true, type, compact, cached: true, catalog: mergedData })
        });
        if (_catalogEnvelopeCache.size > 64) _catalogEnvelopeCache.clear();
        _catalogEnvelopeCache.set(cacheKey, cachedEnv);
        return formatToolResult(
          { ok: true, type, compact, cached: false, catalog: mergedData },
          { text }
        );
      }
      if (snap.cached) {
        let hitEnv = _catalogEnvelopeCache.get(snapKey);
        if (!hitEnv) {
          hitEnv = Object.freeze({
            content: Object.freeze([Object.freeze({ type: "text", text: snap.json })]),
            structuredContent: Object.freeze({ ok: true, type, compact, cached: true, catalog: snap.data })
          });
          if (_catalogEnvelopeCache.size > 64) _catalogEnvelopeCache.clear();
          _catalogEnvelopeCache.set(snapKey, hitEnv);
        }
        return hitEnv;
      }
      return formatToolResult(
        { ok: true, type, compact, cached: false, catalog: snap.data },
        { text: snap.json }
      );
    }
  };

  // @section tool_vfx_validate | 定义 vfx-file/1 节点图与参数合法性校验工具
  const validateTool = {
    name: "vfx_validate",
    title: "Validate VFX Project",
    description: "Validate a vfx-file/1 project object against schema rules, asset registry IDs, value ranges, and node-graph wire topology. Call after creating or mutating a project before rendering or exporting.",
    inputSchema: {
      type: "object",
      required: ["file"],
      properties: {
        file: { type: "object" }
      },
      additionalProperties: false
    },
    outputSchema: {
      type: "object",
      required: ["ok", "errors", "warnings", "cached"],
      properties: {
        ok: { type: "boolean" },
        errors: { type: "array", items: { type: "string" } },
        warnings: { type: "array", items: { type: "string" } },
        cached: { type: "boolean" }
      }
    },
    annotations: {
      readOnlyHint: true,
      consequentialHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    execute: input => {
      const { customPalettes, extraAssets } = resolveContext();
      const { result, json, envelope, cached } = accelerator.validate(input.file, { customPalettes, extraAssets });
      if (cached && envelope) return envelope;
      return formatToolResult(
        {
          ok: Boolean(result.ok),
          errors: result.errors || [],
          warnings: result.warnings || [],
          cached
        },
        json ? { text: json } : undefined
      );
    }
  };

  // @section tool_vfx_create | 定义基于预设或模板创建标准 vfx-file/1 工程的工具
  const createTool = {
    name: "vfx_create",
    title: "Create VFX Project",
    description: "Create a valid vfx-file/1 pixel or MC3D VFX project from a preset or template with optional graph, playback, anchor, and customPalettes overrides. Call to scaffold a new effect.",
    inputSchema: {
      type: "object",
      properties: {
        preset: { type: "string", enum: PRESET_ENUM },
        template: { type: "string", minLength: 1 },
        id: { type: "string", minLength: 1, maxLength: 64 },
        name: { type: "string", minLength: 1, maxLength: 120 },
        category: { type: "string" },
        subtype: { type: "string" },
        elements: { type: "array", items: { type: "string" } },
        pipeline: { type: "string", enum: ["pixel", "mc3d"] },
        playback: { type: "object" },
        anchor: { type: "object" },
        stage: { type: "object" },
        graph: { type: "object" },
        customPalettes: { type: "array", items: { type: "object" } }
      },
      additionalProperties: false
    },
    outputSchema: {
      type: "object",
      required: ["ok", "file", "validation"],
      properties: {
        ok: { type: "boolean" },
        file: { type: "object" },
        validation: { type: "object" }
      }
    },
    annotations: {
      readOnlyHint: true,
      consequentialHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    execute: async input => {
      let file;
      if (input.template) {
        let loaded = null;
        if (typeof getTemplateByFile === "function") {
          loaded = await getTemplateByFile(input.template);
        }
        if (!loaded || typeof loaded !== "object") {
          loaded = getTemplateById(input.template);
        }
        if (!loaded || typeof loaded !== "object") {
          return formatToolResult(
            { ok: false, error: `Template "${input.template}" not found` },
            { isError: true }
          );
        }
        file = structuredClone(loaded);
        if (input.id) file.id = input.id;
        if (input.name) file.name = input.name;
        if (input.category !== undefined) file.category = input.category;
        if (input.subtype !== undefined) file.subtype = input.subtype;
        if (Array.isArray(input.elements)) file.elements = [...input.elements];
        if (input.pipeline) file.pipeline = input.pipeline;
        if (input.playback) file.playback = { ...(file.playback || {}), ...input.playback };
        if (input.anchor) file.anchor = { ...(file.anchor || {}), ...input.anchor };
        if (input.stage) file.stage = { ...(file.stage || {}), ...input.stage };
        if (input.graph) file.graph = structuredClone(input.graph);
      } else {
        file = createVfxFile(input.preset || "curve", {
          id: input.id,
          name: input.name,
          category: input.category,
          subtype: input.subtype,
          elements: input.elements,
          pipeline: input.pipeline,
          playback: input.playback,
          anchor: input.anchor,
          stage: input.stage,
          graph: input.graph,
          source: "agent"
        });
      }
      if (Array.isArray(input.customPalettes) && input.customPalettes.length > 0) {
        file.customPalettes = structuredClone(input.customPalettes);
      }
      const { customPalettes, extraAssets } = resolveContext();
      const { result: validation } = accelerator.validate(file, { customPalettes, extraAssets });
      return formatToolResult({
        ok: Boolean(validation.ok),
        file,
        validation
      });
    }
  };

  // @section tool_vfx_derive_palette | 定义确定性七阶色板程序化派生工具
  const derivePaletteTool = {
    name: "vfx_derive_palette",
    title: "Derive 7-Step Palette",
    description: "Deterministically derive a 7-step pixel VFX color palette via hue shift, saturation, temperature, contrast, invert, or built-in presets. Call when creating custom recolors without breaking luminance hierarchy.",
    inputSchema: {
      type: "object",
      properties: {
        basePaletteId: { type: "string", minLength: 1 },
        colors: { type: "array", items: { type: "string" } },
        preset: { type: "string", enum: DERIVE_PRESET_ENUM },
        hueShift: { type: "number", minimum: -360, maximum: 360 },
        saturation: { type: "number", minimum: 0, maximum: 4 },
        temperature: { type: "number", minimum: -1, maximum: 1 },
        contrast: { type: "number", minimum: 0.1, maximum: 4 },
        lightShift: { type: "number", minimum: -1, maximum: 1 },
        invert: { type: "boolean" },
        monotonic: { type: "boolean" },
        id: { type: "string", minLength: 1, maxLength: 64 },
        name: { type: "string", minLength: 1, maxLength: 120 },
        description: { type: "string" }
      },
      additionalProperties: false
    },
    outputSchema: {
      type: "object",
      required: ["ok", "palette", "colors", "presets"],
      properties: {
        ok: { type: "boolean" },
        palette: { type: "object" },
        colors: { type: "array", items: { type: "string" } },
        presets: { type: "array", items: { type: "string" } }
      }
    },
    annotations: {
      readOnlyHint: true,
      consequentialHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    execute: input => {
      const { customPalettes, extraAssets } = resolveContext();
      const reg = accelerator.getRegistry(customPalettes, extraAssets);
      const deriveKey = JSON.stringify([
        "drv",
        reg.cacheKey,
        input.basePaletteId || "",
        Array.isArray(input.colors) ? input.colors : null,
        input.preset || "",
        input.hueShift ?? null,
        input.saturation ?? null,
        input.temperature ?? null,
        input.contrast ?? null,
        input.lightShift ?? null,
        input.invert ? 1 : 0,
        input.monotonic === false ? 0 : 1,
        input.id || "",
        input.name || "",
        input.description || ""
      ]);
      const hit = _derivePaletteCache.get(deriveKey);
      if (hit) return hit;

      let baseSource;
      if (Array.isArray(input.colors) && input.colors.length > 0) {
        baseSource = input.colors;
      } else {
        const refId = input.basePaletteId || "azure";
        const found = reg.get("palette", refId);
        if (!found) {
          return formatToolResult(
            { ok: false, error: `Unknown basePaletteId "${refId}"` },
            { isError: true }
          );
        }
        baseSource = found;
      }
      const deriveOpts = {
        preset: input.preset,
        hueShift: input.hueShift,
        saturation: input.saturation,
        temperature: input.temperature,
        contrast: input.contrast,
        lightShift: input.lightShift,
        invert: input.invert,
        monotonic: input.monotonic
      };
      const baseColors = Array.isArray(baseSource) ? baseSource : (baseSource.colors || baseSource.palette);
      const colors = derivePaletteColors(baseColors, deriveOpts);
      const palette = buildDerivedPalette(baseSource, deriveOpts, {
        id: input.id,
        name: input.name,
        description: input.description
      });
      const env = formatToolResult({
        ok: true,
        palette,
        colors,
        presets: DERIVE_PRESET_ENUM
      });
      if (_derivePaletteCache.size > 128) _derivePaletteCache.clear();
      _derivePaletteCache.set(deriveKey, env);
      return env;
    }
  };

  // @section tool_vfx_preview | 定义单帧或稀疏采样 PNG 预览图渲染工具
  const previewTool = {
    name: "vfx_preview",
    title: "Render VFX Preview",
    description: "Render a single frame or sampled contact-sheet PNG preview of a vfx-file/1 project using cached single-frame fast paths. Call to visually verify silhouette, framing, or whitebox hierarchy.",
    inputSchema: {
      type: "object",
      required: ["file"],
      properties: {
        file: { type: "object" },
        frameIndex: { type: "integer", minimum: 0, maximum: 239 },
        frames: { type: ["integer", "array"], minimum: 1, maximum: 64, items: { type: "integer", minimum: 0, maximum: 239 } },
        cols: { type: "integer", minimum: 1, maximum: 16 },
        scale: { type: "integer", minimum: 1, maximum: 4 },
        includeBase64: { type: "boolean" },
        whitebox: { type: "boolean" }
      },
      additionalProperties: false
    },
    outputSchema: {
      type: "object",
      required: ["ok", "width", "height", "frameCount", "fps", "renderedFrames", "mimeType", "byteLength", "cached"],
      properties: {
        ok: { type: "boolean" },
        width: { type: "integer" },
        height: { type: "integer" },
        frameCount: { type: "integer" },
        fps: { type: "number" },
        renderedFrames: { type: "array", items: { type: "integer" } },
        mimeType: { type: "string" },
        byteLength: { type: "integer" },
        base64: { type: "string" },
        cached: { type: "boolean" },
        coalesced: { type: "boolean" }
      }
    },
    annotations: {
      readOnlyHint: true,
      consequentialHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    execute: async input => {
      const { customPalettes, extraAssets } = resolveContext();
      const res = await accelerator.preview(input.file, {
        frameIndex: input.frameIndex ?? null,
        frames: input.frames ?? null,
        cols: input.cols ?? 4,
        scale: input.scale ?? 1,
        includeBase64: Boolean(input.includeBase64),
        whitebox: Boolean(input.whitebox),
        customPalettes,
        extraAssets
      });
      return formatToolResult(
        {
          ok: true,
          width: res.width,
          height: res.height,
          frameCount: res.frameCount,
          fps: res.fps,
          renderedFrames: res.renderedFrames,
          mimeType: res.mimeType,
          byteLength: res.bytes.byteLength,
          ...(res.base64 !== undefined ? { base64: res.base64 } : {}),
          cached: res.cached,
          coalesced: res.coalesced
        },
        res.json ? { text: res.json } : undefined
      );
    }
  };

  // @section tool_vfx_inspect | 定义视觉与音频量化质量遥测评分工具
  const inspectTool = {
    name: "vfx_inspect",
    title: "Inspect VFX Quality",
    description: "Run deterministic visual and optional audio quality telemetry (S-D grade, coverage, bbox, clipping, whitebox 0-6 levels, warnings) on a vfx-file/1 project. Use mode='fast' for rapid iteration or 'full' for exact level histograms.",
    inputSchema: {
      type: "object",
      required: ["file"],
      properties: {
        file: { type: "object" },
        mode: { type: "string", enum: ["fast", "full"] },
        includeAudio: { type: "boolean" },
        perFrame: { type: "boolean" },
        exactLevels: { type: "boolean" }
      },
      additionalProperties: false
    },
    outputSchema: {
      type: "object",
      required: ["ok", "mode", "cached", "report"],
      properties: {
        ok: { type: "boolean" },
        mode: { type: "string" },
        cached: { type: "boolean" },
        coalesced: { type: "boolean" },
        report: { type: "object" }
      }
    },
    annotations: {
      readOnlyHint: true,
      consequentialHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    execute: async input => {
      const mode = input.mode === "full" ? "full" : "fast";
      const { customPalettes, extraAssets } = resolveContext();
      const res = await accelerator.inspect(input.file, {
        mode,
        includeAudio: Boolean(input.includeAudio),
        perFrame: Boolean(input.perFrame),
        exactLevels: input.exactLevels,
        customPalettes,
        extraAssets
      });
      return formatToolResult(
        {
          ok: true,
          mode,
          cached: res.cached,
          coalesced: res.coalesced,
          report: res.report
        },
        res.json ? { text: res.json } : undefined
      );
    }
  };

  // @section tool_vfx_remix | 定义确定性程序化多变体探索生成工具
  const remixTool = {
    name: "vfx_remix",
    title: "Remix VFX Variants",
    description: "Deterministically generate 1-24 valid procedural variants of a vfx-file/1 project by mutating seed, palette, element, trait, symmetry, or timing. Call to explore style variations quickly.",
    inputSchema: {
      type: "object",
      required: ["file"],
      properties: {
        file: { type: "object" },
        count: { type: "integer", minimum: 1, maximum: 24 },
        seed: { type: "integer" },
        vary: { type: ["array", "object"] }
      },
      additionalProperties: false
    },
    outputSchema: {
      type: "object",
      required: ["ok", "count", "seed", "cached", "variants"],
      properties: {
        ok: { type: "boolean" },
        count: { type: "integer" },
        seed: { type: "integer" },
        cached: { type: "boolean" },
        variants: { type: "array", items: { type: "object" } }
      }
    },
    annotations: {
      readOnlyHint: true,
      consequentialHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    execute: async input => {
      const count = input.count ?? 6;
      const seed = input.seed ?? 1;
      const { customPalettes, extraAssets } = resolveContext();
      const res = await accelerator.remix(input.file, {
        count,
        seed,
        vary: input.vary,
        customPalettes,
        extraAssets
      });
      return formatToolResult({
        ok: true,
        count: res.variants.length,
        seed,
        cached: res.cached,
        variants: res.variants
      });
    }
  };

  // @section tool_vfx_export | 定义浏览器安全多格式二进制特效产物导出工具
  const exportTool = {
    name: "vfx_export",
    title: "Export VFX Artifact",
    description: "Encode and cache browser-safe VFX export artifacts (png, gif, apng, atlas with engine manifests, mc3d zip, or wav audio) directly in memory. Call when delivering final downloadable assets.",
    inputSchema: {
      type: "object",
      required: ["file"],
      properties: {
        file: { type: "object" },
        format: { type: "string", enum: EXPORT_FORMAT_ENUM },
        scale: { type: "integer", minimum: 1, maximum: 4 },
        trim: { type: "boolean" },
        bg: { type: ["string", "array", "null"] },
        engine: { type: ["string", "array"] },
        includeBase64: { type: "boolean" }
      },
      additionalProperties: false
    },
    outputSchema: {
      type: "object",
      required: ["ok", "format", "mimeType", "filename", "byteLength", "cached"],
      properties: {
        ok: { type: "boolean" },
        format: { type: "string" },
        mimeType: { type: "string" },
        filename: { type: "string" },
        byteLength: { type: "integer" },
        manifest: { type: "object" },
        base64: { type: "string" },
        cached: { type: "boolean" },
        coalesced: { type: "boolean" }
      }
    },
    annotations: {
      readOnlyHint: true,
      consequentialHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    execute: async input => {
      const { customPalettes, extraAssets } = resolveContext();
      const res = await accelerator.exportArtifact(input.file, {
        format: input.format || "gif",
        scale: input.scale ?? 1,
        trim: Boolean(input.trim),
        bg: input.bg ?? null,
        engine: input.engine ?? "aseprite",
        includeBase64: input.includeBase64 !== undefined ? Boolean(input.includeBase64) : true,
        customPalettes,
        extraAssets
      });
      return formatToolResult(
        {
          ok: true,
          format: res.format,
          mimeType: res.mimeType,
          filename: res.filename,
          byteLength: res.bytes.byteLength,
          ...(res.manifest !== undefined ? { manifest: res.manifest } : {}),
          ...(res.base64 !== undefined ? { base64: res.base64 } : {}),
          cached: res.cached,
          coalesced: res.coalesced
        },
        res.json ? { text: res.json } : undefined
      );
    }
  };

  // @section tool_vfx_batch_execute | 定义支持串并行与步骤引用的批量工具编排执行器
  const batchExecuteTool = {
    name: "vfx_batch_execute",
    title: "Batch Execute VFX Tools",
    description: "Execute up to 32 VFX tool calls in one round-trip sequentially or in parallel while sharing the accelerator cache. Supports $prev and $steps.<id>.<path> input substitution; blocks recursive batch calls.",
    inputSchema: {
      type: "object",
      required: ["steps"],
      properties: {
        steps: {
          type: "array",
          minItems: 1,
          maxItems: MAX_BATCH_STEPS,
          items: {
            type: "object",
            required: ["tool"],
            properties: {
              id: { type: "string", minLength: 1, maxLength: 64 },
              tool: { type: "string", minLength: 1, maxLength: 64 },
              input: { type: "object" }
            },
            additionalProperties: false
          }
        },
        parallel: { type: "boolean" },
        stopOnError: { type: "boolean" }
      },
      additionalProperties: false
    },
    outputSchema: {
      type: "object",
      required: ["ok", "parallel", "totalSteps", "completedSteps", "results"],
      properties: {
        ok: { type: "boolean" },
        parallel: { type: "boolean" },
        totalSteps: { type: "integer" },
        completedSteps: { type: "integer" },
        results: { type: "array", items: { type: "object" } }
      }
    },
    annotations: {
      readOnlyHint: false,
      consequentialHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    execute: async (input, clientOrSignal) => {
      const targetRuntime = runtime;
      const execSignal = extractExecSignal(clientOrSignal);
      if (!targetRuntime || typeof targetRuntime.executeTool !== "function") {
        return formatToolResult(
          { ok: false, error: "Batch execution requires an active WebMcpRuntime" },
          { isError: true }
        );
      }

      const steps = input.steps;
      if (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_BATCH_STEPS) {
        return formatToolResult(
          { ok: false, error: `steps must contain between 1 and ${MAX_BATCH_STEPS} entries` },
          { isError: true }
        );
      }

      for (let i = 0; i < steps.length; i++) {
        if (steps[i]?.tool === "vfx_batch_execute") {
          return formatToolResult(
            { ok: false, error: "Recursive vfx_batch_execute calls are forbidden" },
            { isError: true }
          );
        }
      }

      const isParallel = Boolean(input.parallel);
      const stopOnError = input.stopOnError !== undefined ? Boolean(input.stopOnError) : true;
      const stepResults = new Map();

      // @section batch_parallel_branch | 并行调度所有步骤并共享单飞合并与缓存
      if (isParallel) {
        const results = await Promise.all(steps.map(async (step, idx) => {
          const stepId = step.id || `step_${idx + 1}`;
          try {
            const resolvedInput = substituteBatchRefs(step.input || {}, null, stepResults);
            const envRes = await targetRuntime.executeTool(step.tool, resolvedInput, execSignal);
            const ok = !envRes.isError && envRes.structuredContent?.ok !== false;
            return { id: stepId, tool: step.tool, ok, result: envRes.structuredContent };
          } catch (err) {
            return { id: stepId, tool: step.tool, ok: false, error: err?.message || String(err) };
          }
        }));
        const allOk = results.every(r => r.ok);
        return formatToolResult(
          { ok: allOk, parallel: true, totalSteps: steps.length, completedSteps: results.length, results },
          { isError: !allOk }
        );
      }

      // @section batch_sequential_branch | 顺序执行步骤并支持 $prev 与 $steps 链式数据传递
      const results = [];
      let prevData = null;
      let allOk = true;
      for (let i = 0; i < steps.length; i++) {
        if (execSignal?.aborted) {
          allOk = false;
          results.push({
            id: steps[i].id || `step_${i + 1}`,
            tool: steps[i].tool,
            ok: false,
            error: "Batch execution aborted"
          });
          break;
        }
        const step = steps[i];
        const stepId = step.id || `step_${i + 1}`;
        try {
          const resolvedInput = substituteBatchRefs(step.input || {}, prevData, stepResults);
          const envRes = await targetRuntime.executeTool(step.tool, resolvedInput, execSignal);
          const data = envRes.structuredContent;
          const stepOk = !envRes.isError && data?.ok !== false;
          prevData = data;
          stepResults.set(stepId, data);
          results.push({ id: stepId, tool: step.tool, ok: stepOk, result: data });
          if (!stepOk) {
            allOk = false;
            if (stopOnError) break;
          }
        } catch (err) {
          allOk = false;
          const errObj = { ok: false, error: err?.message || String(err) };
          prevData = errObj;
          stepResults.set(stepId, errObj);
          results.push({ id: stepId, tool: step.tool, ok: false, error: errObj.error });
          if (stopOnError) break;
        }
      }

      return formatToolResult(
        { ok: allOk, parallel: false, totalSteps: steps.length, completedSteps: results.length, results },
        { isError: !allOk }
      );
    }
  };

  // @section tool_vfx_webmcp_stats | 定义 WebMCP 运行时状态、缓存命中率与运维控制工具
  const statsTool = {
    name: "vfx_webmcp_stats",
    title: "WebMCP Runtime & Cache Metrics",
    description: "Inspect WebMCP host info, cache hit rates, cold/warm speedup telemetry, or clear caches / reset metrics. Call to monitor performance or reclaim browser cache memory.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["stats", "clear_caches", "reset_metrics"] }
      },
      additionalProperties: false
    },
    outputSchema: {
      type: "object",
      required: ["ok", "action", "metrics"],
      properties: {
        ok: { type: "boolean" },
        action: { type: "string" },
        host: { type: ["object", "null"] },
        metrics: { type: "object" }
      }
    },
    annotations: {
      readOnlyHint: true,
      consequentialHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    execute: async input => {
      const action = input.action || "stats";
      if (action === "clear_caches") {
        accelerator.clearCaches();
        _catalogEnvelopeCache.clear();
        _derivePaletteCache.clear();
      } else if (action === "reset_metrics") {
        accelerator.resetMetrics();
      }
      const activeRuntime = runtime;
      return formatToolResult({
        ok: true,
        action,
        host: activeRuntime ? activeRuntime.getHostInfo() : null,
        metrics: accelerator.getMetrics()
      });
    }
  };

  return [
    catalogTool,
    validateTool,
    createTool,
    derivePaletteTool,
    previewTool,
    inspectTool,
    remixTool,
    exportTool,
    batchExecuteTool,
    statsTool
  ];
}
