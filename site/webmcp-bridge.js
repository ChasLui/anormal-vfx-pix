/**
 * Lazy-loaded W3C WebMCP bridge for the GitHub Pages interactive playground.
 * Shares site.js's hydrated templateBundle, LRU clipCache, live overrides,
 * telemetry inspection, and browser WASM/JS benchmark runner with zero
 * first-paint overhead.
 */
import { createVfxWebMcp, formatToolResult } from "./sdk/webmcp/index.js";

// @section extract_abort_signal | 从 WebMCP 客户端或信号参数中安全提取 AbortSignal
function extractAbortSignal(clientOrSignal) {
  if (!clientOrSignal || typeof clientOrSignal !== "object") return null;
  if (typeof clientOrSignal.aborted === "boolean") return clientOrSignal;
  if (clientOrSignal.signal && typeof clientOrSignal.signal.aborted === "boolean") {
    return clientOrSignal.signal;
  }
  return null;
}

// @section summarize_telemetry | 将完整质量检查报告精简为紧凑可序列化的摘要对象
function summarizeTelemetry(report) {
  if (!report || typeof report !== "object") return null;
  const visual = report.visual || {};
  const audio = report.audio || null;
  return {
    grade: report.grade || null,
    score: Number.isFinite(report.score) ? report.score : null,
    peakCoverage: Number.isFinite(visual.peakCoverage) ? Number(visual.peakCoverage.toFixed(4)) : null,
    peakFrame: Number.isInteger(visual.peakFrame) ? visual.peakFrame : null,
    audioPeakDb: Number.isFinite(audio?.peakDb) ? Number(audio.peakDb.toFixed(2)) : null,
    warningCount: Array.isArray(report.warnings) ? report.warnings.length : 0,
    warnings: Array.isArray(report.warnings)
      ? report.warnings.map(w => ({ code: w.code, severity: w.severity, message: w.message }))
      : []
  };
}

// @section build_site_bake_provider | 将演练台缓存渲染与惰性音频能力适配为 WebMCP 烘焙提供器
function buildSiteBakeProvider(siteApi) {
  if (!siteApi || typeof siteApi.renderClipAsync !== "function") return null;
  return {
    async renderClipAsync(project, registry, options = {}) {
      return siteApi.renderClipAsync(project, registry, options);
    }
  };
}

// @section create_site_webmcp_tools | 构建演练台专属的五个实时交互 WebMCP 工具描述符
export function createSiteWebMcpTools(siteApi) {
  const api = siteApi && typeof siteApi === "object" ? siteApi : {};

  return [
    {
      name: "site_get_state",
      title: "Get Playground State",
      description: "Read the live playground state: active template, template count, active overrides (palette, hue, sat, light, element, speed, whitebox), WASM capabilities, and latest telemetry summary.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false
      },
      outputSchema: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          activeTemplate: { type: ["object", "null"] },
          templatesCount: { type: "integer" },
          clipReady: { type: "boolean" },
          playing: { type: "boolean" },
          dimensions: { type: ["object", "null"] },
          overrides: { type: "object" },
          engine: { type: "object" },
          telemetry: { type: ["object", "null"] },
          cache: { type: "object" },
          benchmarkRunning: { type: "boolean" },
          hasLastBenchmark: { type: "boolean" }
        },
        required: ["ok", "templatesCount", "overrides", "engine"]
      },
      annotations: {
        readOnlyHint: true,
        consequentialHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      async execute() {
        const snapshot = typeof api.getState === "function" ? api.getState() : null;
        if (!snapshot) {
          return formatToolResult(
            { ok: false, error: "Playground state provider is unavailable" },
            { text: "Playground state provider is unavailable", isError: true }
          );
        }
        const data = {
          ok: true,
          ...snapshot,
          telemetry: summarizeTelemetry(snapshot.telemetry)
        };
        const tplName = data.activeTemplate?.name || data.activeTemplate?.file || "none";
        const text = `Playground template=${tplName} (${data.templatesCount} available), engine=${data.engine?.label || "unknown"}, whitebox=${Boolean(data.overrides?.whitebox)}.`;
        return formatToolResult(data, { text });
      }
    },

    {
      name: "site_list_templates",
      title: "List Playground Templates",
      description: "List built-in showcase templates (2,600+ catalog) with compact metadata and pagination (default limit 50, max 200). Filter by pipeline, category, element, palette, curatedOnly, or keyword.",
      inputSchema: {
        type: "object",
        properties: {
          pipeline: {
            type: "string",
            enum: ["pixel", "mc3d"],
            description: "Optional rendering pipeline filter (pixel or mc3d)."
          },
          category: {
            type: "string",
            description: "Optional category filter (e.g. attack, aoe, status, attack_melee)."
          },
          element: {
            type: "string",
            description: "Optional element filter (e.g. fire, ice, lightning, dark)."
          },
          palette: {
            type: "string",
            description: "Optional palette id filter."
          },
          featuredOnly: {
            type: "boolean",
            description: "If true, restrict results to the 26 curated featured templates."
          },
          curatedOnly: {
            type: "boolean",
            description: "Alias of featuredOnly: restrict results to the 26 curated featured templates."
          },
          query: {
            type: "string",
            description: "Optional case-insensitive substring filter over file, name, id, category, and elements."
          },
          offset: {
            type: "integer",
            minimum: 0,
            description: "Pagination offset (default 0)."
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 200,
            description: "Maximum templates to return per call (default 50, max 200)."
          }
        },
        additionalProperties: false
      },
      outputSchema: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          total: { type: "integer" },
          filtered: { type: "integer" },
          count: { type: "integer" },
          offset: { type: "integer" },
          limit: { type: "integer" },
          hasMore: { type: "boolean" },
          templates: {
            type: "array",
            items: {
              type: "object",
              properties: {
                file: { type: "string" },
                id: { type: "string" },
                dataId: { type: "string" },
                name: { type: "string" },
                category: { type: "string" },
                pipeline: { type: "string" },
                elements: { type: "array", items: { type: "string" } },
                frames: { type: ["integer", "null"] },
                curated: { type: "boolean" }
              }
            }
          }
        },
        required: ["ok", "total", "count", "templates"]
      },
      annotations: {
        readOnlyHint: true,
        consequentialHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      async execute(input = {}) {
        const rawList = typeof api.listTemplates === "function" ? api.listTemplates() : [];
        const all = Array.isArray(rawList) ? rawList : [];
        const pipelineFilter = typeof input.pipeline === "string" ? input.pipeline.trim().toLowerCase() : "";
        const categoryFilter = typeof input.category === "string" ? input.category.trim().toLowerCase() : "";
        const elementFilter = typeof input.element === "string" ? input.element.trim().toLowerCase() : "";
        const paletteFilter = typeof input.palette === "string" ? input.palette.trim().toLowerCase() : "";
        const queryFilter = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
        const featuredOnly = Boolean(input.featuredOnly || input.curatedOnly);
        const offset = Number.isInteger(input.offset) && input.offset >= 0 ? input.offset : 0;
        const limit = Number.isInteger(input.limit) && input.limit >= 1 ? Math.min(200, input.limit) : 50;

        const matched = [];
        for (const tpl of all) {
          const pipeline = String(tpl.pipeline || "pixel").toLowerCase();
          const category = String(tpl.category || "").toLowerCase();
          const palette = String(tpl.paletteId || tpl.palette || "").toLowerCase();
          if (pipelineFilter && pipeline !== pipelineFilter) continue;
          if (categoryFilter && category !== categoryFilter) continue;
          if (paletteFilter && palette !== paletteFilter) continue;
          if (featuredOnly && !tpl.curated && !tpl.featured) continue;
          const elements = Array.isArray(tpl.elements) ? tpl.elements : [];
          if (elementFilter && !elements.some(e => String(e).toLowerCase() === elementFilter)) continue;
          if (queryFilter) {
            const haystack = [
              tpl.file || "",
              tpl.id || "",
              tpl.dataId || "",
              tpl.name || "",
              category,
              pipeline,
              palette,
              ...elements,
              ...(Array.isArray(tpl.tags) ? tpl.tags : [])
            ].join(" ").toLowerCase();
            if (!haystack.includes(queryFilter)) continue;
          }
          const rawFrames = tpl.frames ?? tpl.playback?.frames ?? tpl.playback?.frameCount ?? null;
          matched.push({
            file: String(tpl.file || ""),
            id: String(tpl.id || ""),
            dataId: String(tpl.dataId || tpl.id || ""),
            name: String(tpl.name || tpl.file || ""),
            category: String(tpl.category || ""),
            pipeline: String(tpl.pipeline || "pixel"),
            elements,
            frames: Number.isInteger(rawFrames) ? rawFrames : null,
            curated: Boolean(tpl.curated)
          });
        }

        const paged = matched.slice(offset, offset + limit);
        const hasMore = offset + paged.length < matched.length;
        const data = {
          ok: true,
          total: all.length,
          filtered: matched.length,
          count: paged.length,
          offset,
          limit,
          hasMore,
          templates: paged
        };
        return formatToolResult(data, {
          text: `Returned ${paged.length} of ${matched.length} matching (${all.length} total) playground templates.`
        });
      }
    },

    {
      name: "site_select_template",
      title: "Select Playground Template",
      description: "Switch the live interactive playground to a built-in template by filename or id, wait for the cached/WASM render, and return dimensions, frameCount, fps, and telemetry.",
      inputSchema: {
        type: "object",
        properties: {
          file: {
            type: "string",
            minLength: 1,
            description: "Template filename (e.g. attack_crescent.vfx.json) or template id."
          },
          includeTelemetry: {
            type: "boolean",
            description: "Include quality inspection telemetry after rendering (default true)."
          }
        },
        required: ["file"],
        additionalProperties: false
      },
      outputSchema: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          file: { type: "string" },
          id: { type: "string" },
          name: { type: "string" },
          pipeline: { type: "string" },
          width: { type: "integer" },
          height: { type: "integer" },
          frameCount: { type: "integer" },
          fps: { type: "number" },
          cached: { type: "boolean" },
          telemetry: { type: ["object", "null"] }
        },
        required: ["ok"]
      },
      annotations: {
        readOnlyHint: false,
        consequentialHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      async execute(input = {}, clientOrSignal = null) {
        const signal = extractAbortSignal(clientOrSignal);
        if (signal?.aborted) {
          return formatToolResult(
            { ok: false, aborted: true, error: "Template selection aborted" },
            { text: "Template selection aborted", isError: true }
          );
        }
        if (typeof api.selectTemplate !== "function") {
          return formatToolResult(
            { ok: false, error: "Playground template selector is unavailable" },
            { text: "Playground template selector is unavailable", isError: true }
          );
        }
        const res = await api.selectTemplate(input.file, {
          includeTelemetry: input.includeTelemetry !== false
        });
        if (!res?.ok) {
          const msg = res?.error || `Failed to select template "${input.file}"`;
          return formatToolResult({ ok: false, error: msg }, { text: msg, isError: true });
        }
        const data = {
          ...res,
          telemetry: summarizeTelemetry(res.telemetry)
        };
        const text = `Loaded ${data.file} (${data.width}x${data.height}, ${data.frameCount} frames @ ${data.fps} fps, cached=${Boolean(data.cached)}).`;
        return formatToolResult(data, { text });
      }
    },

    {
      name: "site_set_overrides",
      title: "Set Playground Overrides",
      description: "Update live playground overrides (paletteId, hueShift, satScale, lightShift, elementId, whitebox, speed, or reset) and re-bake through site.js's LRU-cached pipeline.",
      inputSchema: {
        type: "object",
        properties: {
          paletteId: {
            type: "string",
            description: "Built-in palette id, or empty string to restore template default palette."
          },
          hueShift: {
            type: "number",
            minimum: -180,
            maximum: 180,
            description: "Hue rotation in degrees (-180..180)."
          },
          satScale: {
            type: "number",
            minimum: 0,
            maximum: 4,
            description: "Saturation multiplier (0..4, default 1)."
          },
          lightShift: {
            type: "number",
            minimum: -1,
            maximum: 1,
            description: "Lightness offset (-1..1, default 0)."
          },
          elementId: {
            type: "string",
            description: "Element id, empty string for no element, or \"__keep__\" to keep template default."
          },
          whitebox: {
            type: "boolean",
            description: "Toggle monochrome white-box preview mode."
          },
          speed: {
            type: "number",
            minimum: 0.1,
            maximum: 4,
            description: "Playback speed multiplier (0.1..4, default 1)."
          },
          reset: {
            type: "boolean",
            description: "Reset all overrides to defaults before applying any supplied values."
          },
          includeTelemetry: {
            type: "boolean",
            description: "Include quality inspection telemetry after re-baking (default true)."
          }
        },
        additionalProperties: false
      },
      outputSchema: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          overrides: { type: "object" },
          width: { type: ["integer", "null"] },
          height: { type: ["integer", "null"] },
          frameCount: { type: ["integer", "null"] },
          fps: { type: ["number", "null"] },
          cached: { type: "boolean" },
          rebaked: { type: "boolean" },
          telemetry: { type: ["object", "null"] }
        },
        required: ["ok"]
      },
      annotations: {
        readOnlyHint: false,
        consequentialHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      async execute(input = {}, clientOrSignal = null) {
        const signal = extractAbortSignal(clientOrSignal);
        if (signal?.aborted) {
          return formatToolResult(
            { ok: false, aborted: true, error: "Override update aborted" },
            { text: "Override update aborted", isError: true }
          );
        }
        if (typeof api.setOverrides !== "function") {
          return formatToolResult(
            { ok: false, error: "Playground override controller is unavailable" },
            { text: "Playground override controller is unavailable", isError: true }
          );
        }
        const res = await api.setOverrides(input);
        if (!res?.ok) {
          const msg = res?.error || "Failed to update playground overrides";
          return formatToolResult({ ok: false, error: msg }, { text: msg, isError: true });
        }
        const data = {
          ...res,
          telemetry: summarizeTelemetry(res.telemetry)
        };
        const ov = data.overrides || {};
        const text = `Updated overrides (palette=${ov.palette || "default"}, hue=${ov.hue ?? 0}, sat=${ov.sat ?? 1}, light=${ov.light ?? 0}, element=${ov.element ?? "__keep__"}, speed=${ov.speed ?? 1}, whitebox=${Boolean(ov.whitebox)}).`;
        return formatToolResult(data, { text });
      }
    },

    {
      name: "site_run_benchmark",
      title: "Run Browser Benchmark",
      description: "Run the live browser WASM/JS compile, render, and DSP audio benchmark across built-in 2D templates, or return the cached summary from the last run.",
      inputSchema: {
        type: "object",
        properties: {
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 64,
            description: "Optional cap on number of 2D templates to benchmark to avoid long main-thread runs."
          },
          cached: {
            type: "boolean",
            description: "If true and a previous benchmark summary is cached, return it immediately without re-running."
          }
        },
        additionalProperties: false
      },
      outputSchema: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          engine: { type: "string" },
          capabilities: { type: "object" },
          count: { type: "integer" },
          totalTemplates: { type: "integer" },
          totalFrames: { type: "integer" },
          totalMs: { type: "number" },
          compileMs: { type: "number" },
          pixelMs: { type: "number" },
          audioMs: { type: "number" },
          avgMsPerTemplate: { type: "number" },
          fpsThroughput: { type: "integer" },
          cached: { type: "boolean" }
        },
        required: ["ok"]
      },
      annotations: {
        readOnlyHint: true,
        consequentialHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      async execute(input = {}, clientOrSignal = null) {
        const signal = extractAbortSignal(clientOrSignal);
        if (signal?.aborted) {
          return formatToolResult(
            { ok: false, aborted: true, error: "Benchmark aborted" },
            { text: "Benchmark aborted", isError: true }
          );
        }
        if (typeof api.runBenchmark !== "function") {
          return formatToolResult(
            { ok: false, error: "Playground benchmark runner is unavailable" },
            { text: "Playground benchmark runner is unavailable", isError: true }
          );
        }
        const res = await api.runBenchmark({
          limit: input.limit,
          cached: Boolean(input.cached),
          signal
        });
        if (!res?.ok) {
          const msg = res?.error || "Benchmark could not complete";
          return formatToolResult({ ok: false, error: msg }, { text: msg, isError: true });
        }
        const text = `Benchmark (${res.engine}): ${res.count} templates, ${res.totalFrames} frames in ${res.totalMs} ms (${res.fpsThroughput} fps, cached=${Boolean(res.cached)}).`;
        return formatToolResult(res, { text });
      }
    }
  ];
}

// @section init_site_webmcp | 初始化演练台 WebMCP 运行时并注册核心与演练台实时工具
export function initSiteWebMcp(siteApi, options = {}) {
  const api = siteApi && typeof siteApi === "object" ? siteApi : {};
  const extraTools = createSiteWebMcpTools(api);
  const userExtra = Array.isArray(options.extraTools) ? options.extraTools : [];

  return createVfxWebMcp({
    env: options.env ?? globalThis,
    bakeProvider: options.bakeProvider ?? buildSiteBakeProvider(api),
    getTemplateByFile: options.getTemplateByFile ?? (
      typeof api.getTemplateByFile === "function"
        ? fileName => api.getTemplateByFile(fileName)
        : undefined
    ),
    extraTools: [...extraTools, ...userExtra],
    exposeGlobal: options.exposeGlobal ?? true,
    namespace: options.namespace ?? "vfx-site"
  });
}
