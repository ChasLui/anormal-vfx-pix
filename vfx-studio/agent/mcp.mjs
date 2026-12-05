#!/usr/bin/env node
/**
 * Zero-dependency MCP (Model Context Protocol) stdio server for VFX Studio.
 *
 * Tools:  catalog / validate / create / render / preview / check_asset /
 *         install_asset / generate / run (code mode)
 * Resources: skill SOP, subskills, vfx-file schema, postfx principles.
 *
 * Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout.
 * stdout is protocol-only; logs go to stderr.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  GENERATED_ASSET_KINDS,
  PRESETS,
  checkAsset,
  createFile,
  generateAsset,
  getCatalog,
  getPaths,
  installAsset,
  installPalette,
  renderFile,
  renderPreviewFile,
  runCode,
  validateFile
} from "./api.mjs";
const SERVER_NAME = "vfx-studio";
const SERVER_VERSION = "1.1.0";
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const FILE_INPUT_PROPS = {
  file: { type: "object", description: "A vfx-file/1 object." },
  path: { type: "string", description: "Path to a .vfx.json file (alternative to `file`)." }
};

const TOOLS = [
  {
    name: "vfx_catalog",
    description: "List VFX assets, node types, palettes, elements, templates, presets, and generated assets. Call this before composing or authoring.",
    inputSchema: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: ["all", "node", "texture", "body", "trait", "element", "palette", "template", "generated"],
          default: "all"
        }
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
    description: "Create a valid vfx-file/1 graph from a preset (curve/projectile/beam/emitter/body/impact/aoe/blank). Optionally write it to a .vfx.json path.",
    inputSchema: {
      type: "object",
      properties: {
        preset: { type: "string", enum: PRESETS, default: "curve" },
        name: { type: "string" },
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
    description: "Headless render: lossless horizontal PNG sheets (front/back), 16-bit WAV, and meta.json written to outDir. Returns file paths and timing.",
    inputSchema: {
      type: "object",
      properties: {
        ...FILE_INPUT_PROPS,
        outDir: { type: "string", description: "Output directory (created if missing)." },
        prefix: { type: "string", description: "Output filename prefix." }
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
        customAudio: { type: "boolean", default: false }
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
        background: { type: "boolean", default: false, description: "Return a jobId immediately; poll with vfx_job." }
      },
      required: ["prompt"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false }
  },
  {
    name: "vfx_job",
    description: "Poll or cancel a background vfx_generate job (started with background:true). Returns status, progress, and the final result.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string" },
        cancel: { type: "boolean", default: false }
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
  }
];

function resourceDefs() {
  const { skill } = getPaths();
  return [
    { uri: "vfx://skill", name: "craft-pixel-vfx-composable SKILL", description: "Authoritative four-layer VFX forging SOP.", mimeType: "text/markdown", file: path.join(skill, "SKILL.md") },
    { uri: "vfx://skill/body-design", name: "body-design subskill", mimeType: "text/markdown", file: path.join(skill, "subskills/body-design/SKILL.md") },
    { uri: "vfx://skill/texture-design", name: "texture-design subskill", mimeType: "text/markdown", file: path.join(skill, "subskills/texture-design/SKILL.md") },
    { uri: "vfx://skill/trait-design", name: "trait-design subskill", mimeType: "text/markdown", file: path.join(skill, "subskills/trait-design/SKILL.md") },
    { uri: "vfx://skill/element-design", name: "element-design subskill", mimeType: "text/markdown", file: path.join(skill, "subskills/element-design/SKILL.md") },
    { uri: "vfx://skill/audio-design", name: "audio-design subskill", mimeType: "text/markdown", file: path.join(skill, "subskills/audio-design/SKILL.md") },
    { uri: "vfx://schema/vfx-file", name: "vfx-file/1 JSON Schema", mimeType: "application/json", file: getPaths().schema },
    { uri: "vfx://docs/postfx", name: "Fullscreen post-FX principles", mimeType: "text/markdown", file: path.join(getPaths().repoRoot, "vfx-studio/docs/fullscreen_postfx_principles.md") },
    { uri: "vfx://agent-api", name: "Agent API (code mode)", mimeType: "text/markdown", file: path.join(getPaths().repoRoot, "vfx-studio/agent/README.md") },
    { uri: "vfx://agents", name: "AGENTS.md project contract", mimeType: "text/markdown", file: path.join(getPaths().repoRoot, "AGENTS.md") }
  ].filter(r => fs.existsSync(r.file));
}

function jsonResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload
  };
}

function toolError(message) {
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

function pickFile(args) {
  if (args?.file && typeof args.file === "object") return args.file;
  if (args?.path) return args.path;
  throw new Error("Provide either `file` (vfx-file object) or `path` (.vfx.json path)");
}

const inFlight = new Map();

const jobs = new Map();
let jobSeq = 0;
const JOB_TTL_MS = 10 * 60 * 1000;
const MAX_JOBS = 32;
const MAX_RUNNING_JOBS = 4;

function pruneJobs() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (job.finishedAt && now - job.finishedAt > JOB_TTL_MS) jobs.delete(id);
  }
  if (jobs.size <= MAX_JOBS) return;
  const finished = [...jobs.values()]
    .filter(job => job.finishedAt)
    .sort((a, b) => a.finishedAt - b.finishedAt);
  while (jobs.size > MAX_JOBS && finished.length) jobs.delete(finished.shift().id);
}

function startGenerateJob(args = {}) {
  pruneJobs();
  const running = [...jobs.values()].filter(job => job.status === "running").length;
  if (running >= MAX_RUNNING_JOBS) {
    return { ok: false, error: `Too many running jobs (max ${MAX_RUNNING_JOBS}); poll or cancel existing jobs first` };
  }
  const { background, ...generateArgs } = args;
  const jobId = `gen_${Date.now().toString(36)}_${(++jobSeq).toString(36)}`;
  const controller = new AbortController();
  const job = {
    id: jobId,
    status: "running",
    createdAt: Date.now(),
    finishedAt: null,
    progress: { step: 0, message: "queued" },
    result: null,
    error: null,
    controller
  };
  jobs.set(jobId, job);
  const run = async () => generateAsset({
    ...generateArgs,
    signal: controller.signal,
    onProgress: event => {
      job.progress = {
        step: job.progress.step + 1,
        message: event.text || `${event.stage || "progress"}${event.attempt ? ` #${event.attempt}` : ""}`
      };
    }
  });
  run().then(result => {
    job.result = result;
    job.status = result?.cancelled ? "cancelled" : (result?.ok ? "done" : "failed");
    job.error = result?.ok === false ? (result.error || "generation failed") : null;
    job.finishedAt = Date.now();
    job.controller = null;
  }).catch(err => {
    job.status = "failed";
    job.error = err?.message || String(err);
    job.finishedAt = Date.now();
    job.controller = null;
  });
  return { ok: true, jobId, status: "running" };
}

function getJob(jobId, cancel = false) {
  pruneJobs();
  const job = jobs.get(jobId);
  if (!job) return { ok: false, error: `Unknown jobId: ${jobId}` };
  if (cancel && job.status === "running") job.controller?.abort();
  return {
    ok: true,
    jobId: job.id,
    status: job.status,
    progress: job.progress,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
    ...(job.status === "done" ? { result: job.result } : {}),
    ...(job.status === "failed" ? { error: job.error, result: job.result } : {}),
    ...(job.status === "cancelled" ? { result: job.result } : {}),
    ...(cancel ? { cancelRequested: job.status === "running" } : {})
  };
}

export function makeProgressNotifier(notify, progressToken) {
  let step = 0;
  let lastAt = 0;
  return event => {
    const now = Date.now();
    const important = event.stage === "retry" || event.stage === "sandbox" || event.stage === "safety";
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
          message: event.text || `${event.stage || "progress"}${event.attempt ? ` #${event.attempt}` : ""}`
        }
      });
    } catch {}
  };
}
async function callTool(name, args = {}, signal = null, onProgress = null) {
  switch (name) {
    case "vfx_catalog":
      return jsonResult(getCatalog(args.type || "all"));
    case "vfx_validate":
      return jsonResult(validateFile(pickFile(args)));
    case "vfx_create": {
      const { writePath, ...createArgs } = args;
      const created = createFile(createArgs);
      if (created.ok && writePath) {
        const out = path.resolve(writePath);
        if (!out.endsWith(".vfx.json")) throw new Error("writePath must end with .vfx.json");
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, JSON.stringify(created.file, null, 2) + "\n", "utf8");
        created.writtenTo = out;
      }
      return jsonResult(created);
    }
    case "vfx_render":
      return jsonResult(renderFile(pickFile(args), { outDir: args.outDir, prefix: args.prefix || "" }));
    case "vfx_preview": {
      const preview = renderPreviewFile(pickFile(args), { frameLimit: args.frames, scale: args.scale ?? 2, layer: args.layer });
      const { png, ...meta } = preview;
      return {
        content: [
          { type: "image", data: png, mimeType: "image/png" },
          { type: "text", text: JSON.stringify(meta, null, 2) }
        ]
      };
    }
    case "vfx_check_asset":
      return jsonResult(await checkAsset(args));
    case "vfx_install_asset":
      return jsonResult(await installAsset(args));
    case "vfx_install_palette":
      return jsonResult(installPalette(args));
    case "vfx_generate":
      return jsonResult(await generateAsset({
        targetKind: args.targetKind || "body",
        prompt: args.prompt,
        mode: args.mode,
        customAudio: args.customAudio,
        sketchContext: args.sketchContext,
        sketchPath: args.sketchPath,
        editAsset: args.editAsset,
        regenerateWithSketch: args.regenerateWithSketch,
        signal,
        onProgress
      }));
    case "vfx_run":
      return jsonResult(await runCode(args.code, { timeoutMs: args.timeoutMs }));
    case "vfx_job":
      return jsonResult(getJob(args.jobId, Boolean(args.cancel)));
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const SERVER_INSTRUCTIONS = [
  "VFX Studio agent surface. Read resource vfx://skill before authoring effects.",
  "Compose: vfx_create -> vfx_validate -> vfx_preview (visual check) -> vfx_render.",
  "Author assets: read the matching subskill -> vfx_check_asset -> vfx_install_asset.",
  "Generated palettes: vfx_install_palette, then reference the palette id in a palette node.",
  "Long generations: vfx_generate {background:true}, then poll/cancel with vfx_job.",
  "Hard rules: white-box levels 1..6 only, color comes from palettes, deterministic PRNG, // @section anchors."
].join("\n");

export async function handleRequest(message, { notify = null } = {}) {
  if (!message || typeof message !== "object" || typeof message.method !== "string") {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  }
  if (message.jsonrpc !== "2.0") {
    const id = Object.prototype.hasOwnProperty.call(message, "id") ? message.id : null;
    return { jsonrpc: "2.0", id, error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0"' } };
  }
  const params = message.params || {};
  if (message.method === "notifications/cancelled") {
    const controller = inFlight.get(params.requestId);
    if (controller) controller.abort();
    return null;
  }
  const hasId = Object.prototype.hasOwnProperty.call(message, "id");
  if (!hasId) return null;
  const id = message.id;
  if (id !== null && typeof id !== "string" && typeof id !== "number") {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: id must be a string, number, or null" } };
  }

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
        if (params.name === "vfx_generate" && params.arguments?.background === true) {
          return { jsonrpc: "2.0", id, result: jsonResult(startGenerateJob(params.arguments)) };
        }
        const controller = params.name === "vfx_generate" ? new AbortController() : null;
        if (controller) inFlight.set(id, controller);
        const progressToken = params._meta?.progressToken;
        const onProgress = notify && progressToken !== undefined ? makeProgressNotifier(notify, progressToken) : null;
        try {
          const result = await callTool(params.name, params.arguments || {}, controller?.signal || null, onProgress);
          return { jsonrpc: "2.0", id, result };
        } catch (err) {
          return { jsonrpc: "2.0", id, result: toolError(err?.message || String(err)) };
        } finally {
          if (controller) inFlight.delete(id);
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

async function handleLine(line, output) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    output.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n");
    return;
  }
  const response = await handleRequest(message, {
    notify: event => {
      if (!output.destroyed && !output.writableEnded) output.write(JSON.stringify(event) + "\n");
    }
  });
  if (response) output.write(JSON.stringify(response) + "\n");
}

export function startMcpServer({ input = process.stdin, output = process.stdout } = {}) {
  input.setEncoding?.("utf8");
  const abortInFlight = () => {
    for (const controller of inFlight.values()) controller.abort();
    for (const job of jobs.values()) job.controller?.abort();
  };
  input.on("end", abortInFlight);
  input.on("close", abortInFlight);
  let buffer = "";
  input.on("data", chunk => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) handleLine(line, output).catch(err => {
        output.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: err?.message || "Internal error" } }) + "\n");
      });
    }
  });
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const selfPath = fileURLToPath(import.meta.url);
const isMain = Boolean(entryPath) && (process.platform === "win32" ? entryPath.toLowerCase() === selfPath.toLowerCase() : entryPath === selfPath);
if (isMain) {
  startMcpServer();
}
