#!/usr/bin/env node
/**
 * Zero-dependency MCP (Model Context Protocol) stdio server for VFX Studio (16 tools).
 *
 * Tools:  vfx_catalog / vfx_validate / vfx_create / vfx_render / vfx_export_mc3d /
 *         vfx_preview / vfx_inspect / vfx_remix / vfx_batch / vfx_derive_palette /
 *         vfx_check_asset / vfx_install_asset / vfx_install_palette /
 *         vfx_generate (with resumeThinking/resumeCode) / vfx_job (poll/handoff/cancel) /
 *         vfx_run (code mode)
 * Resources: skill SOP, subskills, vfx-file schema, postfx principles,
 *            minecraft-bridge guide (vfx://docs/minecraft-bridge),
 *            agent-api README, AGENTS.md contract.
 *
 * Transport: JSON-RPC 2.0 on stdin/stdout supporting both newline-delimited
 * JSON (NDJSON) and Content-Length header framing. stdout is protocol-only;
 * logs go to stderr.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CATALOG_TYPES,
  GENERATED_ASSET_KINDS,
  MAX_RESUME_CODE,
  MAX_RESUME_THINKING,
  PRESETS,
  batchRender,
  checkAsset,
  createFile,
  derivePalette,
  exportMc3dFile,
  generateAsset,
  getCatalog,
  getPaths,
  inspectFile,
  installAsset,
  installPalette,
  loadGeneratedAssets,
  remixFile,
  renderFile,
  renderPreviewFile,
  runCode,
  validateFile
} from "./api.mjs";
import { PALETTE_DERIVE_PRESETS } from "../sdk/core/palette-derive.js";
import { readFileIfExists, validateSafeDir, writeFileAtomic } from "../sdk/node/fs-safe.mjs";

const SERVER_NAME = "vfx-studio";
const SERVER_VERSION = "1.1.0";
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_HEADER_BYTES = 16 * 1024;
const CRLF2 = Buffer.from("\r\n\r\n");
const LF2 = Buffer.from("\n\n");
const HEADER_LINE_RE = /^(?:content-length|content-type)\s*:/i;
const CANCELLABLE_TOOLS = new Set(["vfx_generate", "vfx_check_asset", "vfx_install_asset", "vfx_run", "vfx_batch"]);
const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;
const PALETTE_DERIVE_PRESET_NAMES = Object.keys(PALETTE_DERIVE_PRESETS);

const FILE_INPUT_PROPS = {
  file: { type: "object", description: "A vfx-file/1 object." },
  path: { type: "string", description: "Path to a .vfx.json file or `template:<id>` built-in template reference (alternative to `file`)." }
};

const TOOLS = [
  {
    name: "vfx_catalog",
    description: "List 8,200+ built-in VFX nodes (textures, bodies, traits, elements, palettes, MC3D shaders/postfx), node types, presets, generated assets, and 2,600+ built-in templates (2,200 2D + 400 MC 3D) with search, family/tag filter, and pagination support. Call this before composing or authoring.",
    inputSchema: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: CATALOG_TYPES,
          default: "all"
        },
        q: { type: "string", description: "Optional search text for assets or templates (matches name, id, description, family, category, subtype, tags)." },
        family: { type: "string", description: "Optional asset family/baseId filter (e.g. azure, hit_burst, fire, mc_bloom) when querying a specific asset type." },
        tag: { type: "string", description: "Optional asset or template tag filter (e.g. curated, variant, razor, 3d)." },
        pipeline: { type: "string", enum: ["pixel", "mc3d"], description: "Optional template pipeline filter." },
        category: { type: "string", description: "Optional template category filter." },
        element: { type: "string", description: "Optional template element filter." },
        palette: { type: "string", description: "Optional template palette filter." },
        trait: { type: "string", description: "Optional template trait filter." },
        shapeKind: { type: "string", description: "Optional template shapeKind filter." },
        playbackMode: { type: "string", description: "Optional template playbackMode filter." },
        curatedOnly: { type: "boolean", description: "Return only curated legacy assets (for asset types) or curated flagship templates." },
        offset: { type: "integer", minimum: 0, default: 0, description: "Pagination offset for assets or templates." },
        limit: { type: "integer", minimum: 0, maximum: 200, default: 50, description: "Max items returned per call (0..200; default 50)." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: "vfx_validate",
    description: "Validate a vfx-file/1 object or .vfx.json path against the schema and asset registry. Returns { ok, errors, warnings }.",
    inputSchema: {
      type: "object",
      properties: FILE_INPUT_PROPS,
      anyOf: [{ required: ["file"] }, { required: ["path"] }],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: "vfx_create",
    description: "Create a valid vfx-file/1 graph from a preset (curve/projectile/beam/emitter/status/body/impact/aoe/blank/mc3d_slash/mc3d_ink/mc3d_beam) or any of the 2,600 built-in templates (`template`). Optionally write it to a .vfx.json path.",
    inputSchema: {
      type: "object",
      properties: {
        preset: { type: "string", enum: PRESETS, default: "curve" },
        template: { type: "string", description: "Optional built-in template id, dataId, or filename to instantiate instead of preset." },
        id: { type: "string" },
        name: { type: "string" },
        category: { type: "string" },
        subtype: { type: "string" },
        pipeline: { type: "string", enum: ["pixel", "mc3d"] },
        prompt: { type: "string" },
        source: { type: "string" },
        elements: { type: "array", items: { type: "string" } },
        playback: { type: "object" },
        anchor: { type: "object" },
        stage: { type: "object" },
        graph: { type: "object" },
        writePath: { type: "string", description: "Optional output path ending in .vfx.json." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: false }
  },
  {
    name: "vfx_render",
    description: "Headless render: lossless horizontal PNG sheets (front/back), 16-bit WAV, meta.json, plus optional GIF89a, APNG, trimmed atlas PNG, and engine manifests (Aseprite/Godot/Phaser/Unity/CSS).",
    inputSchema: {
      type: "object",
      properties: {
        ...FILE_INPUT_PROPS,
        outDir: { type: "string", description: "Output directory (created if missing)." },
        prefix: { type: "string", description: "Output filename prefix." },
        gif: { type: "boolean", default: false, description: "Also export animated GIF89a (<prefix>_anim.gif)." },
        apng: { type: "boolean", default: false, description: "Also export full-alpha APNG (<prefix>_anim.png)." },
        atlas: { type: "string", description: "Engine atlas format(s): aseprite | godot | phaser | unity | css | all (or comma-separated)." },
        trim: { type: "boolean", default: false, description: "Trim transparent borders when packing atlas PNG." },
        fps: { type: "number", minimum: 1, maximum: 120, description: "Optional FPS override for animated/atlas outputs." },
        scale: { type: "integer", minimum: 1, maximum: 4, default: 1, description: "Nearest-neighbor pixel scale (1..4) for GIF/APNG/atlas." }
      },
      required: ["outDir"],
      anyOf: [{ required: ["file"] }, { required: ["path"] }],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false }
  },
  {
    name: "vfx_export_mc3d",
    description: "Export a vfx-file/1 graph into a validated NetEase Minecraft 3D Mesh + GLSL + 5-pass PostFX + Python 2.7 ModSDK resource/behavior pack.",
    inputSchema: {
      type: "object",
      properties: {
        ...FILE_INPUT_PROPS,
        outDir: { type: "string", description: "Output pack directory (created if missing)." },
        namespace: { type: "string", default: "pixvfx", description: "Minecraft addon namespace (lowercase a-z, 0-9, _)." },
        includeManifests: { type: "boolean", default: true }
      },
      required: ["outDir"],
      anyOf: [{ required: ["file"] }, { required: ["path"] }],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false }
  },
  {
    name: "vfx_preview",
    description: "Render a contact sheet PNG of evenly spaced frames and return it as an image. Use this to visually verify the effect before delivering.",
    inputSchema: {
      type: "object",
      properties: {
        ...FILE_INPUT_PROPS,
        frames: { type: "number", minimum: 1, maximum: 24, default: 8 },
        scale: { type: "number", minimum: 1, maximum: 4, default: 2 },
        layer: { type: "string", enum: ["front", "back"], default: "front", description: "Back layer shows z-split rear halves." }
      },
      anyOf: [{ required: ["file"] }, { required: ["path"] }],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: "vfx_check_asset",
    description: "Gate a candidate ESM asset plugin: static safety scan + isolated permissioned child sandbox render (Worker fallback). kind = texture | body | trait | element. Returns { ok, meta } or issues.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: GENERATED_ASSET_KINDS },
        code: { type: "string", description: "Full module source with `export default { ... }`." },
        customAudio: { type: "boolean", default: false, description: "Require an audioFx() implementation." },
        timeoutMs: { type: "number", minimum: 500, maximum: 10000, default: 2500 }
      },
      required: ["kind", "code"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: "vfx_install_asset",
    description: "Check then persist an ESM asset plugin into projects/.generated so VFX Studio hot-loads it without restart. Exported asset id must equal `id`.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: GENERATED_ASSET_KINDS },
        id: { type: "string", description: "Lowercase snake/kebab id, must match the exported asset id." },
        code: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        prompt: { type: "string" },
        customAudio: { type: "boolean", default: false },
        timeoutMs: { type: "number", minimum: 500, maximum: 10000, default: 2500 }
      },
      required: ["kind", "id", "code"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false }
  },
  {
    name: "vfx_install_palette",
    description: "Persist a 7-step palette into projects/.catalog.json so vfx-file graphs can reference it by id. Pass the `data` object returned by vfx_generate with targetKind=palette.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Palette id, referenced by palette nodes." },
        name: { type: "string" },
        description: { type: "string" },
        colors: { type: "array", items: { type: "string" }, minItems: 7, maxItems: 7, description: "Seven monotonic hex colors, dark to bright." }
      },
      required: ["id", "name", "colors"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false }
  },
  {
    name: "vfx_generate",
    description: "Text-to-VFX through the configured AI channel (local claude/codex/gemini CLI or OpenAI/Anthropic-compatible API). Includes static scan + 5-frame sandbox + auto-retry.",
    inputSchema: {
      type: "object",
      properties: {
        targetKind: { type: "string", enum: ["body", "texture", "trait", "element", "palette"], default: "body" },
        prompt: { type: "string" },
        mode: { type: "string", enum: ["fast", "deep"], default: "fast" },
        customAudio: { type: "boolean", default: false },
        sketchContext: { type: "object", description: "Optional vfx-sketch-request/1 curve blueprint." },
        sketchPath: { type: "string", description: "Path to a vfx-sketch-request/1 JSON file (alternative to sketchContext)." },
        editAsset: { type: "object", description: "Optional { kind, id } to surgically edit an existing generated asset." },
        regenerateWithSketch: { type: "boolean", default: false },
        resumeThinking: {
          type: "string",
          maxLength: MAX_RESUME_THINKING,
          description: "Optional saved thinking notes (max 64KB) to skip rethinking and jump directly into code generation."
        },
        resumeCode: {
          type: "string",
          maxLength: MAX_RESUME_CODE,
          description: "Optional partial code draft (max 128KB) preserved alongside resumeThinking."
        },
        background: { type: "boolean", default: false, description: "Return a jobId immediately; poll, handoff, or cancel with vfx_job." }
      },
      anyOf: [{ required: ["prompt"] }, { required: ["sketchContext"] }, { required: ["sketchPath"] }],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false }
  },
  {
    name: "vfx_job",
    description: "Poll, hand off thinking to code, or cancel a background vfx_generate job (started with background:true). Returns status, progress, and the final result.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string" },
        cancel: { type: "boolean", default: false },
        handoff: {
          type: "boolean",
          default: false,
          description: "End thinking early and switch directly to code generation while the job is running."
        }
      },
      required: ["jobId"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false }
  },
  {
    name: "vfx_run",
    description: "Code mode: run JS (no import statements) in an isolated worker with the agent API bound as `vfx` (e.g. `return vfx.getCatalog(\"body\")`). Return a JSON-serializable value. Local trusted execution.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Async function body receiving `vfx`; use `return` for the result." },
        timeoutMs: { type: "number", minimum: 1000, maximum: 60000, default: 10000 }
      },
      required: ["code"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true }
  },
  {
    name: "vfx_inspect",
    description: "Inspect a vfx-file/1 project for visual coverage, clipping, 0..6 white-box histogram, rim-to-core contrast, loop continuity, audio headroom/sync, score (0..100), grade (S..D), and diagnostic warnings.",
    inputSchema: {
      type: "object",
      properties: {
        ...FILE_INPUT_PROPS,
        includeAudio: { type: "boolean", default: true, description: "Include DSP audio synthesis and acoustic telemetry." },
        perFrame: { type: "boolean", default: false, description: "Include per-frame coverage, centroid, and bounding box stats." }
      },
      anyOf: [{ required: ["file"] }, { required: ["path"] }],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: "vfx_remix",
    description: "Generate deterministic procedural variants (palette/element/trait/symmetry/timing/hueShift/seed) from a vfx-file/1 project. Optionally writes variant .vfx.json files to outDir.",
    inputSchema: {
      type: "object",
      properties: {
        ...FILE_INPUT_PROPS,
        count: { type: "integer", minimum: 1, maximum: 24, default: 6 },
        seed: { type: "integer", default: 1337 },
        palettes: { type: "array", items: { type: "string" } },
        elements: { type: "array", items: { type: "string" } },
        traits: { type: "array", items: { type: "string" } },
        varySeed: { type: "boolean", default: true },
        varyPalette: { type: "boolean", default: true },
        varyElement: { type: "boolean", default: false },
        varyTrait: { type: "boolean", default: false },
        varySymmetry: { type: "boolean", default: false },
        varyTiming: { type: "boolean", default: false },
        hueShift: { type: "number", minimum: -180, maximum: 180, default: 0 },
        outDir: { type: "string", description: "Optional directory to write generated variant .vfx.json files." },
        prefix: { type: "string", description: "Optional filename prefix when writing to outDir." }
      },
      anyOf: [{ required: ["file"] }, { required: ["path"] }],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false }
  },
  {
    name: "vfx_batch",
    description: "Multi-core matrix batch render across inputs x palettes x elements x seeds (max 64 items). Writes per-variant outputs, batch-manifest.json, and peak-frame batch_contact_sheet.png (returned inline when <= 2MB).",
    inputSchema: {
      type: "object",
      properties: {
        ...FILE_INPUT_PROPS,
        inputs: { type: "array", minItems: 1, description: "Array of .vfx.json paths, directories, or vfx-file/1 objects." },
        outDir: { type: "string", description: "Output directory (created if missing)." },
        prefix: { type: "string", description: "Optional variant slug prefix." },
        palettes: { type: "array", items: { type: "string" } },
        elements: { type: "array", items: { type: "string" } },
        seeds: { type: "array", items: { type: "integer" } },
        contactSheet: { type: "boolean", default: true },
        scale: { type: "integer", minimum: 1, maximum: 4, default: 1 },
        gif: { type: "boolean", default: false },
        apng: { type: "boolean", default: false },
        atlas: { type: "string", description: "Engine atlas format(s): aseprite | godot | phaser | unity | css | all." },
        trim: { type: "boolean", default: false },
        fps: { type: "number", minimum: 1, maximum: 120 },
        inspect: { type: "boolean", default: false, description: "Include visual/audio quality scores and summary." },
        maxItems: { type: "integer", minimum: 1, maximum: 64, default: 64 }
      },
      required: ["outDir"],
      anyOf: [{ required: ["inputs"] }, { required: ["file"] }, { required: ["path"] }],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false }
  },
  {
    name: "vfx_derive_palette",
    description: "Deterministically derive a 7-step monotonic palette from a base palette id or 7 hex colors via hueShift, saturation, temperature, contrast, invert, or preset. Optionally installs into projects/.catalog.json.",
    inputSchema: {
      type: "object",
      properties: {
        baseId: { type: "string", description: "Built-in or custom base palette id." },
        colors: { type: "array", items: { type: "string" }, minItems: 7, maxItems: 7, description: "Seven base hex colors (alternative to baseId)." },
        id: { type: "string", description: "Optional target palette id." },
        name: { type: "string", description: "Optional display name." },
        description: { type: "string" },
        preset: { type: "string", enum: PALETTE_DERIVE_PRESET_NAMES },
        hueShift: { type: "number", minimum: -360, maximum: 360, default: 0 },
        saturation: { type: "number", minimum: 0, maximum: 4, default: 1 },
        temperature: { type: "number", minimum: -1, maximum: 1, default: 0 },
        contrast: { type: "number", minimum: 0.1, maximum: 4, default: 1 },
        lightShift: { type: "number", minimum: -1, maximum: 1, default: 0 },
        invert: { type: "boolean", default: false },
        monotonic: { type: "boolean", default: true },
        install: { type: "boolean", default: false, description: "Persist derived palette into projects/.catalog.json." }
      },
      anyOf: [{ required: ["baseId"] }, { required: ["colors"] }],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false }
  }
];

const TOOL_MAP = new Map(TOOLS.map(t => [t.name, t]));

// @section resource_defs | 枚举可读取的 Skill、Schema 与契约文档资源
function resourceDefs() {
  const { skill, sdk, repoRoot, schema } = getPaths();
  return [
    { uri: "vfx://skill", name: "craft-pixel-vfx-composable SKILL", description: "Authoritative four-layer VFX forging SOP.", mimeType: "text/markdown", file: path.join(skill, "SKILL.md") },
    { uri: "vfx://skill/body-design", name: "body-design subskill", mimeType: "text/markdown", file: path.join(skill, "subskills", "body-design", "SKILL.md") },
    { uri: "vfx://skill/texture-design", name: "texture-design subskill", mimeType: "text/markdown", file: path.join(skill, "subskills", "texture-design", "SKILL.md") },
    { uri: "vfx://skill/trait-design", name: "trait-design subskill", mimeType: "text/markdown", file: path.join(skill, "subskills", "trait-design", "SKILL.md") },
    { uri: "vfx://skill/element-design", name: "element-design subskill", mimeType: "text/markdown", file: path.join(skill, "subskills", "element-design", "SKILL.md") },
    { uri: "vfx://skill/audio-design", name: "audio-design subskill", mimeType: "text/markdown", file: path.join(skill, "subskills", "audio-design", "SKILL.md") },
    { uri: "vfx://schema/vfx-file", name: "vfx-file/1 JSON Schema", mimeType: "application/json", file: schema },
    { uri: "vfx://types", name: "SDK TypeScript contracts", mimeType: "text/typescript", file: path.join(sdk, "types.d.ts") },
    { uri: "vfx://docs/postfx", name: "Fullscreen post-FX principles", mimeType: "text/markdown", file: path.join(repoRoot, "vfx-studio", "docs", "fullscreen_postfx_principles.md") },
    { uri: "vfx://docs/minecraft-bridge", name: "Minecraft 2D/3D bridge guide", mimeType: "text/markdown", file: path.join(repoRoot, "vfx-studio", "docs", "minecraft-bridge.md") },
    { uri: "vfx://agent-api", name: "Agent API (code mode)", mimeType: "text/markdown", file: path.join(repoRoot, "vfx-studio", "agent", "README.md") },
    { uri: "vfx://agents", name: "AGENTS.md project contract", mimeType: "text/markdown", file: path.join(repoRoot, "AGENTS.md") }
  ].filter(r => fs.existsSync(r.file));
}

// @section json_result | 包装工具结构化 JSON 响应内容
function jsonResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload
  };
}

// @section tool_error | 包装 MCP 工具级错误响应
function toolError(message) {
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

// @section is_plain_object | 校验值是否为非数组普通对象
function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// @section validate_tool_args | 按工具 JSON Schema 严格校验调用参数
function validateToolArgs(toolDef, args) {
  const schema = toolDef.inputSchema;
  if (!isPlainObject(args)) {
    return "Tool arguments must be a JSON object";
  }
  const props = schema.properties || {};
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!Object.prototype.hasOwnProperty.call(props, key)) {
        return `Unknown argument "${key}" for tool ${toolDef.name}`;
      }
    }
  }
  if (Array.isArray(schema.required)) {
    for (const req of schema.required) {
      if (args[req] === undefined) {
        return `Missing required argument "${req}" for tool ${toolDef.name}`;
      }
    }
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length) {
    const matched = schema.anyOf.some(branch =>
      Array.isArray(branch.required) && branch.required.every(req => args[req] !== undefined)
    );
    if (!matched) {
      if (toolDef.name === "vfx_generate") {
        return 'Missing required argument "prompt" for tool vfx_generate (or provide sketchContext / sketchPath)';
      }
      const options = schema.anyOf.map(b => (b.required || []).join("+")).join(" or ");
      return `Provide at least one of: ${options}`;
    }
  }
  for (const [key, spec] of Object.entries(props)) {
    const val = args[key];
    if (val === undefined) continue;
    if (spec.type === "string") {
      if (typeof val !== "string") return `Argument "${key}" must be a string`;
      if (spec.maxLength !== undefined && val.length > spec.maxLength) {
        return `Argument "${key}" exceeds maximum length of ${spec.maxLength}`;
      }
    } else if (spec.type === "number") {
      if (typeof val !== "number" || !Number.isFinite(val)) return `Argument "${key}" must be a finite number`;
      if (spec.minimum !== undefined && val < spec.minimum) return `Argument "${key}" must be >= ${spec.minimum}`;
      if (spec.maximum !== undefined && val > spec.maximum) return `Argument "${key}" must be <= ${spec.maximum}`;
    } else if (spec.type === "integer") {
      if (typeof val !== "number" || !Number.isInteger(val)) return `Argument "${key}" must be an integer`;
      if (spec.minimum !== undefined && val < spec.minimum) return `Argument "${key}" must be >= ${spec.minimum}`;
      if (spec.maximum !== undefined && val > spec.maximum) return `Argument "${key}" must be <= ${spec.maximum}`;
    } else if (spec.type === "boolean") {
      if (typeof val !== "boolean") return `Argument "${key}" must be a boolean`;
    } else if (spec.type === "object") {
      if (!isPlainObject(val)) return `Argument "${key}" must be an object`;
    } else if (spec.type === "array") {
      if (!Array.isArray(val)) return `Argument "${key}" must be an array`;
      if (spec.minItems !== undefined && val.length < spec.minItems) return `Argument "${key}" must have at least ${spec.minItems} items`;
      if (spec.maxItems !== undefined && val.length > spec.maxItems) return `Argument "${key}" must have at most ${spec.maxItems} items`;
      if (spec.items?.type === "string" && !val.every(item => typeof item === "string")) {
        return `Argument "${key}" items must be strings`;
      }
      if (spec.items?.type === "number" && !val.every(item => typeof item === "number" && Number.isFinite(item))) {
        return `Argument "${key}" items must be finite numbers`;
      }
      if (spec.items?.type === "integer" && !val.every(item => typeof item === "number" && Number.isInteger(item))) {
        return `Argument "${key}" items must be integers`;
      }
      if (spec.items?.type === "object" && !val.every(item => isPlainObject(item))) {
        return `Argument "${key}" items must be objects`;
      }
    }
    if (Array.isArray(spec.enum) && !spec.enum.includes(val)) {
      return `Argument "${key}" must be one of: ${spec.enum.join(", ")}`;
    }
  }
  if (toolDef.name === "vfx_generate") {
    const hasPrompt = typeof args.prompt === "string" && args.prompt.trim().length > 0;
    const hasSketch = Boolean(
      (isPlainObject(args.sketchContext) && Array.isArray(args.sketchContext.curves) && args.sketchContext.curves.length > 0)
      || (typeof args.sketchPath === "string" && args.sketchPath.trim().length > 0)
    );
    if (!hasPrompt && !hasSketch) {
      return 'Argument "prompt" must be a non-empty string unless sketchPath or sketchContext with curves is provided';
    }
  }
  if (toolDef.name === "vfx_job" && !args.jobId.trim()) {
    return 'Argument "jobId" must be a non-empty string';
  }
  if (toolDef.name === "vfx_job" && args.cancel === true && args.handoff === true) {
    return 'Arguments "cancel" and "handoff" cannot both be true';
  }
  if (toolDef.name === "vfx_run" && !args.code.trim()) {
    return 'Argument "code" must be a non-empty string';
  }
  return "";
}

// @section pick_file | 提取工具参数中的 vfx 文件对象或路径
function pickFile(args) {
  if (isPlainObject(args?.file)) return args.file;
  if (typeof args?.path === "string" && args.path.trim()) return args.path;
  throw new Error("Provide either `file` (vfx-file object) or `path` (.vfx.json path)");
}

const inFlight = new Map();

const jobs = new Map();
let jobSeq = 0;
let pruneTimer = null;
const JOB_TTL_MS = 10 * 60 * 1000;
const JOB_PRUNE_INTERVAL_MS = 60 * 1000;
const MAX_JOBS = 32;
const MAX_RUNNING_JOBS = 4;

// @section stop_prune_timer | 停止后台任务定期清理定时器
function stopPruneTimer() {
  if (pruneTimer) {
    clearInterval(pruneTimer);
    pruneTimer = null;
  }
}

// @section ensure_prune_timer | 按需启动非阻塞后台任务 TTL 清理定时器
function ensurePruneTimer() {
  if (pruneTimer || jobs.size === 0) return;
  pruneTimer = setInterval(() => {
    pruneJobs();
  }, JOB_PRUNE_INTERVAL_MS);
  pruneTimer.unref?.();
}

// @section prune_jobs | 清理过期及超出容量上限的已完成后台任务
function pruneJobs(now = Date.now()) {
  for (const [id, job] of jobs) {
    if (job.finishedAt && now - job.finishedAt > JOB_TTL_MS) jobs.delete(id);
  }
  if (jobs.size > MAX_JOBS) {
    const finished = [...jobs.values()]
      .filter(job => job.finishedAt)
      .sort((a, b) => a.finishedAt - b.finishedAt);
    while (jobs.size > MAX_JOBS && finished.length) jobs.delete(finished.shift().id);
  }
  if (jobs.size === 0) stopPruneTimer();
}

// @section start_generate_job | 启动带并发上限与接管支持的后台任务
function startGenerateJob(args = {}) {
  pruneJobs();
  const running = [...jobs.values()].filter(job => job.status === "running").length;
  if (running >= MAX_RUNNING_JOBS) {
    return { ok: false, error: `Too many running jobs (max ${MAX_RUNNING_JOBS}); poll or cancel existing jobs first` };
  }
  const { background, ...generateArgs } = args;
  const jobId = `gen_${Date.now().toString(36)}_${(++jobSeq).toString(36)}`;
  const controller = new AbortController();
  const handoffController = new AbortController();
  const job = {
    id: jobId,
    status: "running",
    createdAt: Date.now(),
    finishedAt: null,
    cancelRequested: false,
    handoffRequested: false,
    progress: { step: 0, stage: "queued", message: "queued" },
    result: null,
    error: null,
    controller,
    handoffController
  };
  jobs.set(jobId, job);
  ensurePruneTimer();
  const run = async () => generateAsset({
    ...generateArgs,
    signal: controller.signal,
    handoffSignal: handoffController.signal,
    onProgress: event => {
      if (job.finishedAt) return;
      const ev = event && typeof event === "object" ? event : {};
      const stage = typeof ev.stage === "string" && ev.stage ? ev.stage : (job.progress.stage || "progress");
      job.progress = {
        step: job.progress.step + 1,
        stage,
        message: ev.text || `${stage}${ev.attempt ? ` #${ev.attempt}` : ""}`
      };
    }
  });
  run().then(result => {
    const cancelled = Boolean(result?.cancelled || (controller.signal.aborted && result?.ok === false));
    job.result = result;
    job.status = cancelled ? "cancelled" : (result?.ok ? "done" : "failed");
    job.error = result?.ok === false ? (result.error || "generation failed") : null;
    job.finishedAt = Date.now();
    job.controller = null;
    job.handoffController = null;
  }).catch(err => {
    const cancelled = Boolean(controller.signal.aborted || err?.code === "CANCELLED" || err?.name === "AbortError");
    job.status = cancelled ? "cancelled" : "failed";
    job.error = err?.message || String(err);
    job.result = { ok: false, ...(cancelled ? { cancelled: true } : {}), error: job.error };
    job.finishedAt = Date.now();
    job.controller = null;
    job.handoffController = null;
  });
  return { ok: true, jobId, status: "running" };
}

// @section get_job | 查询接管或取消指定后台生成任务状态
function getJob(jobId, { cancel = false, handoff = false } = {}) {
  pruneJobs();
  if (cancel && handoff) {
    return { ok: false, error: 'Cannot set both "cancel" and "handoff" to true' };
  }
  const job = jobs.get(jobId);
  if (!job) return { ok: false, error: `Unknown jobId: ${jobId}` };
  const wasRunning = job.status === "running";
  if (cancel && wasRunning) {
    job.cancelRequested = true;
    job.controller?.abort();
  } else if (handoff && wasRunning) {
    job.handoffRequested = true;
    job.handoffController?.abort();
  }
  return {
    ok: true,
    jobId: job.id,
    status: job.status,
    progress: job.progress,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
    ...(job.handoffRequested && !handoff ? { handoffRequested: true } : {}),
    ...(job.status === "done" ? { result: job.result } : {}),
    ...(job.status === "failed" ? { error: job.error, result: job.result } : {}),
    ...(job.status === "cancelled" ? { result: job.result } : {}),
    ...(cancel ? { cancelRequested: wasRunning } : {}),
    ...(handoff ? { handoffRequested: wasRunning, ...(wasRunning ? {} : { handoffIgnored: true }) } : {})
  };
}

// @section make_progress_notifier | 创建带节流与关闭保护的 MCP 进度通知器
export function makeProgressNotifier(notify, progressToken) {
  let step = 0;
  let lastAt = 0;
  let closed = false;
  const emit = event => {
    if (closed) return;
    const ev = event && typeof event === "object" ? event : {};
    const now = Date.now();
    const important = ev.stage === "retry" || ev.stage === "sandbox" || ev.stage === "safety" || ev.stage === "handoff";
    if (!important && now - lastAt < 250) return;
    lastAt = now;
    step += 1;
    try {
      notify({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: {
          progressToken,
          progress: step,
          message: ev.text || `${ev.stage || "progress"}${ev.attempt ? ` #${ev.attempt}` : ""}`
        }
      });
    } catch {}
  };
  emit.close = () => {
    closed = true;
  };
  return emit;
}

// @section call_tool | 分发已校验的 MCP 工具调用到 Agent API
async function callTool(name, args = {}, signal = null, onProgress = null) {
  switch (name) {
    case "vfx_catalog":
      return jsonResult(getCatalog(args.type || "all", {
        q: args.q,
        family: args.family,
        tag: args.tag,
        pipeline: args.pipeline,
        category: args.category,
        element: args.element,
        palette: args.palette,
        trait: args.trait,
        shapeKind: args.shapeKind,
        playbackMode: args.playbackMode,
        curatedOnly: args.curatedOnly,
        offset: args.offset,
        limit: args.limit,
        extraAssets: await loadGeneratedAssets()
      }));
    case "vfx_validate":
      return jsonResult(validateFile(pickFile(args), { extraAssets: await loadGeneratedAssets() }));
    case "vfx_create": {
      const { writePath, ...createArgs } = args;
      if (writePath !== undefined) {
        if (typeof writePath !== "string" || !writePath.trim() || writePath.includes("\0")) {
          throw new Error("writePath must be a valid .vfx.json path");
        }
        const resolved = path.resolve(writePath);
        if (!resolved.endsWith(".vfx.json")) throw new Error("writePath must end with .vfx.json");
      }
      const created = createFile({ ...createArgs, extraAssets: await loadGeneratedAssets() });
      if (created.ok && writePath) {
        const resolved = path.resolve(writePath);
        validateSafeDir(path.dirname(resolved));
        const out = writeFileAtomic(resolved, JSON.stringify(created.file, null, 2) + "\n", "utf8");
        created.writtenTo = out;
      }
      return jsonResult(created);
    }
    case "vfx_render":
      return jsonResult(renderFile(pickFile(args), {
        outDir: args.outDir,
        prefix: args.prefix || "",
        gif: Boolean(args.gif),
        apng: Boolean(args.apng),
        atlas: args.atlas || "",
        trim: Boolean(args.trim),
        fps: args.fps,
        scale: args.scale ?? 1,
        extraAssets: await loadGeneratedAssets()
      }));
    case "vfx_export_mc3d":
      return jsonResult(exportMc3dFile(pickFile(args), {
        outDir: args.outDir,
        namespace: args.namespace || "pixvfx",
        includeManifests: args.includeManifests !== false,
        extraAssets: await loadGeneratedAssets()
      }));
    case "vfx_preview": {
      const preview = renderPreviewFile(pickFile(args), {
        frameLimit: args.frames,
        scale: args.scale ?? 2,
        layer: args.layer,
        extraAssets: await loadGeneratedAssets()
      });
      const { png, ...meta } = preview;
      return {
        content: [
          { type: "image", data: png, mimeType: "image/png" },
          { type: "text", text: JSON.stringify(meta, null, 2) }
        ],
        structuredContent: meta
      };
    }
    case "vfx_check_asset":
      return jsonResult(await checkAsset({ ...args, signal }));
    case "vfx_install_asset":
      return jsonResult(await installAsset({ ...args, signal }));
    case "vfx_install_palette":
      return jsonResult(installPalette(args));
    case "vfx_generate":
      return jsonResult(await generateAsset({
        targetKind: args.targetKind || "body",
        prompt: (typeof args.prompt === "string" && args.prompt.trim())
          ? args.prompt
          : (args.sketchContext?.name || "自定义曲线特效主体"),
        mode: args.mode,
        customAudio: args.customAudio,
        sketchContext: args.sketchContext,
        sketchPath: args.sketchPath,
        editAsset: args.editAsset,
        regenerateWithSketch: args.regenerateWithSketch,
        resumeThinking: args.resumeThinking,
        resumeCode: args.resumeCode,
        signal,
        onProgress
      }));
    case "vfx_run":
      return jsonResult(await runCode(args.code, { timeoutMs: args.timeoutMs, signal }));
    case "vfx_job":
      return jsonResult(getJob(args.jobId, { cancel: Boolean(args.cancel), handoff: Boolean(args.handoff) }));
    case "vfx_inspect":
      return jsonResult(inspectFile(pickFile(args), {
        includeAudio: args.includeAudio !== false,
        perFrame: Boolean(args.perFrame),
        extraAssets: await loadGeneratedAssets()
      }));
    case "vfx_remix":
      return jsonResult(remixFile(pickFile(args), {
        count: args.count ?? 6,
        seed: args.seed ?? 1337,
        palettes: args.palettes ?? null,
        elements: args.elements ?? null,
        traits: args.traits ?? null,
        varySeed: args.varySeed !== false,
        varyPalette: args.varyPalette !== false,
        varyElement: Boolean(args.varyElement),
        varyTrait: Boolean(args.varyTrait),
        varySymmetry: Boolean(args.varySymmetry),
        varyTiming: Boolean(args.varyTiming),
        hueShift: args.hueShift ?? 0,
        outDir: args.outDir ?? null,
        prefix: args.prefix || "",
        extraAssets: await loadGeneratedAssets()
      }));
    case "vfx_batch": {
      const inputs = Array.isArray(args.inputs) && args.inputs.length > 0 ? args.inputs : [pickFile(args)];
      const result = batchRender({
        inputs,
        outDir: args.outDir,
        prefix: args.prefix || "",
        palettes: args.palettes ?? null,
        elements: args.elements ?? null,
        seeds: args.seeds ?? null,
        contactSheet: args.contactSheet !== false,
        scale: args.scale ?? 1,
        gif: Boolean(args.gif),
        apng: Boolean(args.apng),
        atlas: args.atlas || "",
        trim: Boolean(args.trim),
        fps: args.fps,
        inspect: Boolean(args.inspect),
        maxItems: args.maxItems ?? 64,
        extraAssets: await loadGeneratedAssets(),
        signal
      });
      if (result.contactSheetPath) {
        const pngBuf = readFileIfExists(result.contactSheetPath, null);
        if (pngBuf && pngBuf.length > 0 && pngBuf.length <= MAX_INLINE_IMAGE_BYTES) {
          return {
            content: [
              { type: "image", data: pngBuf.toString("base64"), mimeType: "image/png" },
              { type: "text", text: JSON.stringify(result, null, 2) }
            ],
            structuredContent: result
          };
        }
      }
      return jsonResult(result);
    }
    case "vfx_derive_palette":
      return jsonResult(derivePalette(args));
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const SERVER_INSTRUCTIONS = [
  "VFX Studio agent surface (16 tools). Read vfx://types and vfx://schema/vfx-file for exact contracts.",
  "Compose: vfx_create -> vfx_validate -> vfx_inspect (telemetry/score) -> vfx_preview (visual check) -> vfx_render (PNG/WAV/GIF/APNG/Atlas).",
  "Variants & Batch: vfx_remix (procedural variants) -> vfx_batch (multi-core matrix render + peak contact sheet).",
  "Palettes: vfx_derive_palette (deterministic 7-step derivation) or vfx_install_palette, then reference palette id in palette nodes.",
  "Minecraft 3D export: vfx_export_mc3d (validates ES100/ES300 GLSL, materials, and Python 2.7 ModSDK output).",
  "Author assets: follow vfx://types -> vfx_check_asset -> vfx_install_asset.",
  "Long generations: vfx_generate {background:true} (supports resumeThinking/resumeCode drafts), then poll, handoff thinking early ({handoff:true}), or cancel ({cancel:true}) with vfx_job.",
  "Hard rules (enforced by check-repo/validate): white-box levels 1..6 only, palette-only colors, deterministic PRNG, // @section anchors."
].join("\n");

// @section is_valid_id | 校验 JSON-RPC 2.0 标量请求 ID
function isValidRpcId(id) {
  return id === null || typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
}

// @section handle_request | 处理单条 JSON-RPC 2.0 MCP 请求或通知
export async function handleRequest(message, { notify = null } = {}) {
  if (!isPlainObject(message) || typeof message.method !== "string" || !message.method) {
    const id = isPlainObject(message) && Object.prototype.hasOwnProperty.call(message, "id") && isValidRpcId(message.id)
      ? message.id
      : null;
    return { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } };
  }
  if (message.jsonrpc !== "2.0") {
    const id = Object.prototype.hasOwnProperty.call(message, "id") && isValidRpcId(message.id) ? message.id : null;
    return { jsonrpc: "2.0", id, error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0"' } };
  }
  const hasId = Object.prototype.hasOwnProperty.call(message, "id");
  const id = hasId ? message.id : undefined;
  if (hasId && !isValidRpcId(id)) {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: id must be a string, finite number, or null" } };
  }
  if (message.params !== undefined && !isPlainObject(message.params)) {
    if (!hasId) return null;
    return { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params: expected an object" } };
  }
  const params = message.params || {};
  if (message.method === "notifications/cancelled") {
    if (params.requestId !== undefined) {
      const controller = inFlight.get(params.requestId);
      if (controller) controller.abort();
    }
    return null;
  }
  if (!hasId) return null;

  try {
    switch (message.method) {
      case "initialize": {
        const requested = params.protocolVersion;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
            capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
            instructions: SERVER_INSTRUCTIONS
          }
        };
      }
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
      case "tools/call": {
        if (typeof params.name !== "string" || !params.name) {
          return { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params: tool name must be a non-empty string" } };
        }
        const toolDef = TOOL_MAP.get(params.name);
        if (!toolDef) {
          return { jsonrpc: "2.0", id, result: toolError(`Unknown tool: ${params.name}`) };
        }
        const toolArgs = params.arguments === undefined ? {} : params.arguments;
        const validationError = validateToolArgs(toolDef, toolArgs);
        if (validationError) {
          return { jsonrpc: "2.0", id, result: toolError(validationError) };
        }
        if (params.name === "vfx_generate" && toolArgs.background === true) {
          return { jsonrpc: "2.0", id, result: jsonResult(startGenerateJob(toolArgs)) };
        }
        const controller = CANCELLABLE_TOOLS.has(params.name) ? new AbortController() : null;
        if (controller) inFlight.set(id, controller);
        const progressToken = params._meta?.progressToken;
        const validToken = typeof progressToken === "string" || (typeof progressToken === "number" && Number.isFinite(progressToken));
        const onProgress = notify && validToken ? makeProgressNotifier(notify, progressToken) : null;
        try {
          const result = await callTool(params.name, toolArgs, controller?.signal || null, onProgress);
          return { jsonrpc: "2.0", id, result };
        } catch (err) {
          return { jsonrpc: "2.0", id, result: toolError(err?.message || String(err)) };
        } finally {
          onProgress?.close();
          if (controller && inFlight.get(id) === controller) inFlight.delete(id);
        }
      }
      case "resources/list":
        return {
          jsonrpc: "2.0",
          id,
          result: { resources: resourceDefs().map(({ file, ...r }) => r) }
        };
      case "resources/read": {
        const uri = params.uri;
        if (typeof uri !== "string" || !uri.trim()) {
          return { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params: uri must be a non-empty string" } };
        }
        const def = resourceDefs().find(r => r.uri === uri);
        if (!def) {
          return { jsonrpc: "2.0", id, error: { code: -32002, message: `Resource not found: ${uri}` } };
        }
        return {
          jsonrpc: "2.0",
          id,
          result: { contents: [{ uri, mimeType: def.mimeType, text: fs.readFileSync(def.file, "utf8") }] }
        };
      }
      default:
        return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${message.method}` } };
    }
  } catch (err) {
    return { jsonrpc: "2.0", id, error: { code: -32603, message: err?.message || "Internal error" } };
  }
}

// @section parse_headers | 解析 Content-Length 帧头并校验字节长度
function parseContentLengthHeaders(headerText) {
  let contentLength = null;
  const lines = headerText.split(/\r?\n/);
  for (const rawLine of lines) {
    if (!rawLine) continue;
    const colon = rawLine.indexOf(":");
    if (colon <= 0) return { ok: false, error: "Malformed header line" };
    const name = rawLine.slice(0, colon).trim().toLowerCase();
    const value = rawLine.slice(colon + 1).trim();
    if (name === "content-length") {
      if (!/^\d+$/.test(value)) return { ok: false, error: "Invalid Content-Length value" };
      const parsed = Number.parseInt(value, 10);
      if (!Number.isSafeInteger(parsed) || parsed < 0) return { ok: false, error: "Invalid Content-Length range" };
      if (contentLength !== null && contentLength !== parsed) {
        return { ok: false, error: "Conflicting Content-Length headers" };
      }
      contentLength = parsed;
    }
  }
  if (contentLength === null) return { ok: false, error: "Missing Content-Length header" };
  return { ok: true, contentLength };
}

// @section start_mcp_server | 启动支持双帧格式的 MCP stdio 服务
export function startMcpServer({
  input = process.stdin,
  output = process.stdout,
  maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES
} = {}) {
  const limitBytes = Math.max(256, Number(maxMessageBytes) || DEFAULT_MAX_MESSAGE_BYTES);
  let framing = "ndjson";
  let closed = false;
  let buffer = Buffer.alloc(0);
  let discardBytes = 0;
  let discardLine = false;

  const writePayload = payload => {
    if (closed || output.destroyed || output.writableEnded) return;
    try {
      const json = JSON.stringify(payload);
      if (framing === "content-length") {
        const bytes = Buffer.byteLength(json, "utf8");
        output.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
      } else {
        output.write(json + "\n");
      }
    } catch {}
  };

  const emitError = (code, message, id = null) => {
    writePayload({ jsonrpc: "2.0", id, error: { code, message } });
  };

  const dispatchRaw = rawText => {
    let message;
    try {
      message = JSON.parse(rawText);
    } catch {
      emitError(-32700, "Parse error");
      return;
    }
    handleRequest(message, { notify: writePayload })
      .then(response => {
        if (response) writePayload(response);
      })
      .catch(err => {
        emitError(-32603, err?.message || "Internal error");
      });
  };

  const abortAll = () => {
    for (const controller of inFlight.values()) controller.abort();
    for (const job of jobs.values()) job.controller?.abort();
  };

  const onData = chunk => {
    if (closed) return;
    const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    buffer = buffer.length ? Buffer.concat([buffer, chunkBuf]) : chunkBuf;

    while (buffer.length > 0 && !closed) {
      if (discardBytes > 0) {
        const drop = Math.min(discardBytes, buffer.length);
        buffer = buffer.subarray(drop);
        discardBytes -= drop;
        continue;
      }
      if (discardLine) {
        const nl = buffer.indexOf(0x0a);
        if (nl < 0) {
          buffer = Buffer.alloc(0);
          break;
        }
        buffer = buffer.subarray(nl + 1);
        discardLine = false;
        continue;
      }

      let lead = 0;
      while (lead < buffer.length && (buffer[lead] === 0x0d || buffer[lead] === 0x0a)) lead++;
      if (lead > 0) buffer = buffer.subarray(lead);
      if (buffer.length === 0) break;

      const nl = buffer.indexOf(0x0a);
      if (nl < 0) {
        if (buffer.length > limitBytes) {
          emitError(-32700, `Message exceeds maximum size of ${limitBytes} bytes`);
          buffer = Buffer.alloc(0);
          discardLine = true;
        }
        break;
      }

      const firstLine = buffer.subarray(0, nl).toString("utf8").replace(/\r$/, "");
      if (HEADER_LINE_RE.test(firstLine)) {
        const crlfIdx = buffer.indexOf(CRLF2);
        const lfIdx = buffer.indexOf(LF2);
        let sepIdx = -1;
        let sepLen = 0;
        if (crlfIdx >= 0 && (lfIdx < 0 || crlfIdx <= lfIdx)) {
          sepIdx = crlfIdx;
          sepLen = 4;
        } else if (lfIdx >= 0) {
          sepIdx = lfIdx;
          sepLen = 2;
        }
        if (sepIdx < 0) {
          if (buffer.length > MAX_HEADER_BYTES) {
            emitError(-32700, `Header exceeds maximum size of ${MAX_HEADER_BYTES} bytes`);
            buffer = Buffer.alloc(0);
          }
          break;
        }
        if (sepIdx > MAX_HEADER_BYTES) {
          emitError(-32700, `Header exceeds maximum size of ${MAX_HEADER_BYTES} bytes`);
          buffer = buffer.subarray(sepIdx + sepLen);
          continue;
        }
        const headerText = buffer.subarray(0, sepIdx).toString("utf8");
        const parsed = parseContentLengthHeaders(headerText);
        if (!parsed.ok) {
          emitError(-32700, parsed.error);
          buffer = buffer.subarray(sepIdx + sepLen);
          continue;
        }
        framing = "content-length";
        const bodyStart = sepIdx + sepLen;
        if (parsed.contentLength > limitBytes) {
          emitError(-32700, `Message size ${parsed.contentLength} exceeds maximum of ${limitBytes} bytes`);
          buffer = buffer.subarray(bodyStart);
          discardBytes = parsed.contentLength;
          continue;
        }
        if (buffer.length < bodyStart + parsed.contentLength) {
          break;
        }
        const body = buffer.subarray(bodyStart, bodyStart + parsed.contentLength).toString("utf8");
        buffer = buffer.subarray(bodyStart + parsed.contentLength);
        dispatchRaw(body);
        continue;
      }

      if (nl > limitBytes) {
        emitError(-32700, `Message exceeds maximum size of ${limitBytes} bytes`);
        buffer = buffer.subarray(nl + 1);
        continue;
      }
      const line = firstLine.trim();
      buffer = buffer.subarray(nl + 1);
      if (line) dispatchRaw(line);
    }
  };

  const onEnd = () => {
    abortAll();
  };

  const onOutputError = () => {
    abortAll();
  };

  input.on("data", onData);
  input.on("end", onEnd);
  input.on("close", onEnd);
  output.on("error", onOutputError);

  const close = () => {
    if (closed) return;
    closed = true;
    abortAll();
    stopPruneTimer();
    input.off?.("data", onData);
    input.off?.("end", onEnd);
    input.off?.("close", onEnd);
    output.off?.("error", onOutputError);
  };

  return { close };
}

// @section is_main_module | 兼容符号链接与大小写路径判断是否为直接入口执行
function isMainEntry() {
  if (!process.argv[1]) return false;
  const resolveReal = p => {
    try { return fs.realpathSync(p); } catch { return path.resolve(p); }
  };
  const entry = resolveReal(process.argv[1]);
  const self = resolveReal(fileURLToPath(import.meta.url));
  return process.platform === "win32" ? entry.toLowerCase() === self.toLowerCase() : entry === self;
}

if (isMainEntry()) {
  const srv = startMcpServer();
  const shutdown = () => {
    srv.close();
    process.stdin.pause();
    process.exit(0);
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
