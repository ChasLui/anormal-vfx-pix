/**
 * Agent-first programmatic surface for VFX Studio (Code Mode).
 *
 * Stable JSON-in / JSON-out helpers over the SDK, generator, and sandbox.
 * Importable from any Node >= 20 process, and used by the CLI + MCP server.
 *
 * Example:
 *   import * as vfx from "./vfx-studio/agent/api.mjs";
 *   const { file } = vfx.createFile({ preset: "impact", name: "雷霆坠击" });
 *   const preview = vfx.renderPreview(file);
 *   const out = vfx.renderFile(file, { outDir: "out/thunder" });
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { createRegistry, ASSET_TYPES } from "../sdk/assets/registry.js";
import {
  ASSET_ROLE_LABELS,
  ELEMENTS,
  LAYER_NODE_TYPES,
  PIXEL_NODE_TYPES
} from "../sdk/core/categories.js";
import {
  compileVfxFile,
  createVfxFile,
  validateVfxFile,
  VFX_FILE_FORMAT
} from "../sdk/core/vfx-file.js";
import { TRAIT_STAGES } from "../sdk/core/pipeline.js";
import { MATERIALS } from "../sdk/audio/clip-audio.js";
import { renderPreview, renderToDir } from "../sdk/node/render.mjs";
import {
  generateVfxAsset,
  getGeneratedModuleSource,
  normalizeImportsToSdkWeb,
  persistGeneratedAsset,
  readGeneratedManifest,
  runSandboxTest,
  staticSafetyCheck
} from "../ai/generator.mjs";
import { withFileLock } from "../sdk/node/catalog-lock.mjs";

const AGENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = path.resolve(AGENT_DIR, "..");
const REPO_ROOT = path.resolve(STUDIO_DIR, "..");
const SDK_DIR = path.join(STUDIO_DIR, "sdk");
const SKILL_DIR = path.join(REPO_ROOT, ".agents", "skills", "craft-pixel-vfx-composable");
const CATALOG_PATH = path.join(STUDIO_DIR, "projects", ".catalog.json");

export const GENERATED_ASSET_KINDS = ["texture", "body", "trait", "element"];
export const PRESETS = ["curve", "blank", "projectile", "beam", "emitter", "status", "body", "impact", "aoe"];

export function getPaths() {
  return {
    repoRoot: REPO_ROOT,
    sdk: SDK_DIR,
    skill: SKILL_DIR,
    schema: path.join(SDK_DIR, "schema", "vfx-file.schema.json"),
    templates: path.join(SDK_DIR, "templates"),
    generated: path.join(STUDIO_DIR, "projects", ".generated"),
    catalog: CATALOG_PATH
  };
}

export function getSchema() {
  return JSON.parse(fs.readFileSync(getPaths().schema, "utf8"));
}

function isHexColor(value) {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
}

function isValidPalette(palette) {
  return Boolean(
    palette
    && typeof palette.id === "string"
    && palette.id
    && typeof palette.name === "string"
    && palette.name
    && Array.isArray(palette.colors)
    && palette.colors.length === 7
    && palette.colors.every(isHexColor)
  );
}

function readCatalog() {
  if (!fs.existsSync(CATALOG_PATH)) return { hidden: [], customPalettes: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
    return {
      hidden: Array.isArray(parsed?.hidden) ? parsed.hidden.filter(x => typeof x === "string") : [],
      customPalettes: Array.isArray(parsed?.customPalettes) ? parsed.customPalettes.filter(isValidPalette) : []
    };
  } catch {
    return { hidden: [], customPalettes: [] };
  }
}

export function getCustomPalettes() {
  return readCatalog().customPalettes;
}

function writeCatalog(catalog) {
  fs.mkdirSync(path.dirname(CATALOG_PATH), { recursive: true });
  const tmp = `${CATALOG_PATH}.tmp.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(catalog, null, 2) + "\n", "utf8");
  try {
    fs.renameSync(tmp, CATALOG_PATH);
  } catch {
    fs.copyFileSync(tmp, CATALOG_PATH);
    fs.unlinkSync(tmp);
  }
}

export function installPalette({ id, name, colors } = {}) {
  if (!/^[a-z0-9_-]+$/i.test(id || "")) {
    return { ok: false, error: "id must match /^[a-z0-9_-]+$/i" };
  }
  if (typeof name !== "string" || !name.trim()) {
    return { ok: false, error: "name must be a non-empty string" };
  }
  if (!Array.isArray(colors) || colors.length !== 7 || !colors.every(isHexColor)) {
    return { ok: false, error: "colors must be an array of 7 hex strings like #aabbcc" };
  }
  const palette = { id, name: name.trim(), colors: colors.map(c => c.toLowerCase()) };
  const catalog = withFileLock(`${CATALOG_PATH}.lock`, () => {
    const current = readCatalog();
    current.customPalettes = [palette, ...current.customPalettes.filter(p => p.id !== id)];
    writeCatalog(current);
    return current;
  });
  return { ok: true, palette, catalog };
}

function listTemplates() {
  const dir = getPaths().templates;
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(f => f.endsWith(".vfx.json"))
    .sort()
    .map(file => {
      try {
        const obj = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
        return {
          file,
          id: obj.id,
          name: obj.name,
          category: obj.category || "",
          subtype: obj.subtype || "",
          elements: obj.elements || [],
          playback: obj.playback || null,
          nodes: obj.graph?.nodes?.length || 0
        };
      } catch {
        return { file, error: "invalid JSON" };
      }
    });
}

export function getCatalog(type = "all") {
  const reg = createRegistry(getCustomPalettes());
  const all = type === "all" || !type;
  const pick = key => all || type === key;
  const catalog = {
    format: VFX_FILE_FORMAT,
    pipeline: "pixel",
    presets: PRESETS,
    paths: getPaths(),
    customPalettes: getCustomPalettes(),
    traitStages: TRAIT_STAGES,
    audioMaterials: Object.keys(MATERIALS),
    elements: ELEMENTS
  };
  if (pick("node")) {
    catalog.nodeTypes = [...PIXEL_NODE_TYPES].map(id => ({
      id,
      label: ASSET_ROLE_LABELS[id] || id,
      layer: LAYER_NODE_TYPES.has(id)
    }));
  }
  if (pick("texture")) {
    catalog.textures = reg.list("texture").map(t => ({ id: t.id, name: t.name, material: t.audio?.material }));
  }
  if (pick("body")) {
    catalog.bodies = reg.list("body").map(b => ({
      id: b.id, name: b.name, archetype: b.archetype,
      durationSec: b.durationSec, description: b.description
    }));
  }
  if (pick("trait")) {
    catalog.traits = reg.list("trait").map(t => ({ id: t.id, name: t.name, stage: t.stage, params: t.params }));
  }
  if (pick("element")) {
    catalog.elementAssets = reg.list("element").map(e => ({
      id: e.id, name: e.name, audioKit: e.audioKit, motion: e.motion, palette: e.palette
    }));
  }
  if (pick("palette")) {
    catalog.palettes = reg.list("palette").map(p => ({ id: p.id, name: p.name, colors: p.palette || p.colors, custom: Boolean(p.custom) }));
  }
  if (pick("template")) catalog.templates = listTemplates();
  if (pick("generated")) catalog.generated = readGeneratedManifest().assets;
  return catalog;
}

function loadInput(input) {
  if (typeof input === "string") return JSON.parse(fs.readFileSync(path.resolve(input), "utf8"));
  if (!input || typeof input !== "object") {
    throw new Error("Expected a vfx-file object or a path to a .vfx.json file");
  }
  return input;
}

export function validateFile(input) {
  try {
    const file = loadInput(input);
    const result = validateVfxFile(file, createRegistry(getCustomPalettes()));
    return { ok: result.ok, errors: result.errors, warnings: result.warnings };
  } catch (err) {
    return { ok: false, errors: [err.message], warnings: [] };
  }
}

export function compileFile(input) {
  const check = validateFile(input);
  if (!check.ok) return { ok: false, errors: check.errors, warnings: check.warnings };
  const file = loadInput(input);
  const project = compileVfxFile(file, createRegistry(getCustomPalettes()));
  return {
    ok: true,
    project,
    summary: {
      name: project.name,
      frameCount: project.clip.frameCount,
      fps: project.clip.fps,
      layers: project.layers.map(l => ({ id: l.id, kind: l.kind, name: l.name }))
    }
  };
}

export function createFile(options = {}) {
  const preset = PRESETS.includes(options.preset) ? options.preset : "curve";
  const file = createVfxFile(preset, { ...options, preset, source: options.source || "agent" });
  const check = validateVfxFile(file, createRegistry(getCustomPalettes()));
  return { ok: check.ok, file, errors: check.errors, warnings: check.warnings };
}

export function renderFile(input, { outDir, prefix = "" } = {}) {
  if (!outDir) throw new Error("renderFile requires an outDir");
  return renderToDir(input, outDir, { prefix, customPalettes: getCustomPalettes() });
}

export function renderPreviewFile(input, options = {}) {
  const customPalettes = [...getCustomPalettes(), ...(Array.isArray(options.customPalettes) ? options.customPalettes : [])];
  return renderPreview(input, { ...options, customPalettes });
}

export async function checkAsset({ kind, code, customAudio = false, timeoutMs = 2500 } = {}) {
  if (!GENERATED_ASSET_KINDS.includes(kind)) {
    return { ok: false, stage: "input", error: `kind must be one of: ${GENERATED_ASSET_KINDS.join(", ")}` };
  }
  const normalized = normalizeImportsToSdkWeb(String(code || ""));
  const safety = staticSafetyCheck(normalized);
  if (!safety.ok) return { ok: false, kind, stage: "static", issues: safety.issues };
  const sandbox = await runSandboxTest(normalized, kind, timeoutMs, Boolean(customAudio));
  if (sandbox.cancelled) return { ok: false, kind, stage: "sandbox", error: "cancelled" };
  if (!sandbox.ok) return { ok: false, kind, stage: "sandbox", error: sandbox.error };
  return { ok: true, kind, stage: "sandbox", meta: sandbox.meta };
}

export async function installAsset({ kind, id, code, name = "", description = "", prompt = "", customAudio = false, timeoutMs = 2500 } = {}) {
  if (!GENERATED_ASSET_KINDS.includes(kind)) {
    return { ok: false, error: `kind must be one of: ${GENERATED_ASSET_KINDS.join(", ")}` };
  }
  if (!/^[a-z0-9_-]+$/i.test(id || "")) {
    return { ok: false, error: "id must match /^[a-z0-9_-]+$/i" };
  }
  const checked = await checkAsset({ kind, code, customAudio, timeoutMs });
  if (!checked.ok) return checked;
  if (checked.meta.id !== id) {
    return { ok: false, stage: "contract", error: `Exported asset id "${checked.meta.id}" must equal install id "${id}"` };
  }
  const entry = persistGeneratedAsset({
    kind,
    id,
    code: normalizeImportsToSdkWeb(String(code || "")),
    name: name || checked.meta.name,
    description: description || checked.meta.description,
    prompt,
    mode: "manual"
  });
  return { ok: true, kind, id, entry, meta: checked.meta };
}

export function generateAsset(options = {}) {
  const { sketchPath, ...rest } = options;
  const sketchContext = sketchPath
    ? JSON.parse(fs.readFileSync(path.resolve(sketchPath), "utf8"))
    : rest.sketchContext;
  return generateVfxAsset({ ...rest, sketchContext });
}

export { getGeneratedModuleSource };

export function runCode(code, { timeoutMs = 10000 } = {}) {
  const limit = Math.min(Math.max(1000, Number(timeoutMs) || 10000), 60000);
  return new Promise(resolve => {
    const worker = new Worker(new URL("./codemode-worker.mjs", import.meta.url), {
      workerData: { code: String(code || "") },
      resourceLimits: { maxOldGenerationSizeMb: 512 },
      execArgv: [],
      stdout: true,
      stderr: true
    });
    worker.stdout?.resume();
    worker.stderr?.resume();
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate();
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, error: `Code timed out after ${limit}ms` });
    }, limit);
    worker.on("message", finish);
    worker.on("error", err => finish({ ok: false, error: err?.message || String(err) }));
    worker.on("exit", exitCode => {
      if (!settled) finish({ ok: false, error: `Code worker exited with code ${exitCode}` });
    });
  });
}
