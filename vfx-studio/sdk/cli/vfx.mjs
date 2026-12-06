#!/usr/bin/env node
/**
 * VFX Studio SDK Executable CLI (Zero External Dependencies · Node 20+/24+)
 * Commands:
 *   vfx doctor [--fix] [--install-cli=claude|codex|gemini] [--port=<p>] [--json]
 *                                                                   — Check environment & auto-install adapters
 *   vfx setup [--install-cli=claude|codex|gemini]                   — Alias for `doctor --fix`
 *   vfx list                                                        — List registered assets, node types, and templates (JSON)
 *   vfx validate [file.vfx.json | --all] [--json]                   — Verify SDK audio-visual parity & .vfx.json files
 *   vfx create <preset> <out.vfx.json> [--name=<name>]              — Scaffold a valid vfx-file/1 graph
 *   vfx render <file.vfx.json|proj.json> <outDir> [--prefix=<p>] [--gif] [--apng] [--atlas=<fmt>] [--trim] [--fps=<n>] [--scale=<1..4>]
 *                                                                   — Headless render to PNG sheets + WAV + meta + optional GIF/APNG/Atlas
 *   vfx inspect <file.vfx.json> [--audio] [--no-audio] [--per-frame]
 *                                                                   — Quality telemetry report (0..6 histogram, score, grade S..D)
 *   vfx remix <file.vfx.json> [outDir] [--count=<1..24>] [--seed=<int>] [--palettes=...] [--elements=...] [--traits=...] [--no-vary-seed] [--no-vary-palette] [--vary-element] [--vary-trait] [--vary-symmetry] [--vary-timing] [--hue-shift=<deg>] [--prefix=<p>] [--stdout]
 *                                                                   — Generate deterministic procedural variants
 *   vfx batch <file|dir> <outDir> [--palettes=...] [--elements=...] [--seeds=...] [--gif] [--apng] [--atlas=<fmt>] [--trim] [--inspect] [--no-contact] [--max=<1..64>]
 *                                                                   — Multi-core matrix batch render with peak contact sheet & manifest
 *   vfx mc <file.vfx.json|dir> <outDir> [--pack=<RP>] [--ns=<ns>]   — Export 2D flipbook particles + WAV to MC RP
 *   vfx mc3d <file.vfx.json|dir> <outDir> [--ns=<ns>] [--no-manifest]
 *                                                                   — Export 3D Mesh + ES100 GLSL + 5-Pass PostProcess RP+BP
 *   vfx check <kind> <asset.js> [--audio]                           — Static safety scan + permissioned child sandbox (Worker fallback)
 *   vfx generate <kind> "<prompt>" [--mode=fast|deep] [--audio] [--out=<file>] [--sketch=<req.json>] [--edit-kind=<k> --edit-id=<id>] [--regenerate]
 *                                                                   — Text-to-VFX through the configured AI channel
 *   vfx palette <install <palette.json> | list | derive <baseId|--colors=...> [options]>
 *                                                                   — List, deterministically derive, or install 7-step palettes
 *   vfx preview [port]                                              — Built-in zero-dependency loopback live preview server
 *   vfx mcp                                                         — Start the MCP stdio server (agent tool surface)
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ASSET_TYPES, createRegistry } from "../assets/registry.js";
import {
  CURATED_TEMPLATE_FILES,
  getTemplateById,
  getTemplateStats,
  iterateAllTemplates,
  listTemplateMeta
} from "../templates/index.js";
import { PIXEL_NODE_TYPES } from "../core/categories.js";
import { createVfxFile, validateVfxFile } from "../core/vfx-file.js";
import { inspectVfxRender } from "../core/inspector.js";
import { remixVfxFile } from "../core/remix.js";
import { buildDerivedPalette, PALETTE_DERIVE_PRESETS } from "../core/palette-derive.js";
import { renderClip } from "../core/pipeline.js";
import { IndexSurface } from "../core/index-surface.js";
import { mulberry32 } from "../core/math.js";
import { biquadStereo } from "../audio/dsp_core.js";
import { bakeClipAudio, MATERIALS } from "../audio/clip-audio.js";
import { TRAIT_AUDIO_FX } from "../audio/trait_fx.js";
import { getElementKit } from "../audio/element_kits.js";
import { encodePng, encodeWav, parseAtlasFormats, prepareProject, renderToDir } from "../node/render.mjs";
import { batchRenderMatrix } from "../node/batch.mjs";
import { assertPathWithinRoot, readFileIfExists, validateSafeDir, writeFileAtomic } from "../node/fs-safe.mjs";
import { runDoctor } from "./doctor.mjs";

const PRESETS = [
  "curve", "blank", "projectile", "beam", "emitter", "status", "body", "impact", "aoe",
  "mc3d_slash", "mc3d_ink", "mc3d_beam"
];
const CHECK_KINDS = ["texture", "body", "trait", "element"];
const GENERATE_KINDS = ["body", "texture", "trait", "element", "palette"];
const MC_ANCHOR_MODES = ["auto", "head", "centroid", "none"];
const MC_MAX_FRAME_MODES = ["count", "index"];
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const VALID_ID_RE = /^[a-z0-9_-]{1,64}$/i;
const VALID_MATERIAL_RE = /^[A-Za-z0-9_.-]{1,64}$/;

const USAGE = [
  "VFX Studio SDK CLI",
  "  doctor [--fix] [--install-cli=claude|codex|gemini] [--port=<p>] [--json]",
  "  setup [--install-cli=claude|codex|gemini] [--port=<p>] [--json]",
  "  list [--type=<assetType>] [--q=<text>] [--family=<id>] [--curated] [--offset=<n>] [--limit=<n>] [--all]",
  "  validate [file.vfx.json | --all] [--json]",
  "  create <preset> <out.vfx.json> [--name=<name>] | create --template=<id> <out.vfx.json> [--name=<name>]",
  "  render <file.vfx.json|proj.json|template:id> <outDir> [--prefix=<p>] [--gif] [--apng] [--atlas=<fmt>] [--trim] [--fps=<1..120>] [--scale=<1..4>]",
  "  inspect <file.vfx.json|template:id> [--audio] [--no-audio] [--per-frame]",
  "  remix <file.vfx.json|template:id> [outDir] [--count=<1..24>] [--seed=<int>] [--palettes=a,b] [--elements=a,b] [--traits=a,b] [--no-vary-seed] [--no-vary-palette] [--vary-element] [--vary-trait] [--vary-symmetry] [--vary-timing] [--hue-shift=<-180..180>] [--prefix=<p>] [--stdout]",
  "  batch <file|dir> <outDir> [--palettes=...] [--elements=...] [--seeds=...] [--prefix=<p>] [--gif] [--apng] [--atlas=<fmt>] [--trim] [--fps=<n>] [--scale=<1..4>] [--inspect] [--no-contact] [--max=<1..64>]",
  "  mc <file.vfx.json|dir> <outDir> [--pack=<RP>] [--ns=<ns>] [--name=<n>] [--frame=<8..128>] [--size=<num>] [--fps=<num>] [--material=<m>] [--anchor=auto|head|centroid|none] [--max-frame=count|index] [--split]",
  "  mc3d <file.vfx.json|dir> <outDir> [--ns=<ns>] [--no-manifest]",
  "  check <texture|body|trait|element> <asset.js> [--audio]",
  "  generate <body|texture|trait|element|palette> \"<prompt>\" [--mode=fast|deep] [--audio] [--out=<file>] [--sketch=<req.json>] [--edit-kind=<k> --edit-id=<id>] [--regenerate]",
  "  palette <install <palette.json> | list [--q=<text>] [--family=<id>] [--curated] [--offset=<n>] [--limit=<n>] [--all] | derive <baseId|--colors=...> [options]>",
  "  preview [port]",
  "  mcp",
  "",
  "Run `vfx <command> --help` for subcommand details.",
  `Presets: ${PRESETS.join(" | ")}`
].join("\n");

const COMMAND_HELP = {
  doctor: [
    "VFX Studio SDK CLI — doctor",
    "Usage: vfx doctor [--fix] [--install-cli=claude|codex|gemini] [--port=<p>] [--json]",
    "Options:",
    "  --fix, --install, -y         Auto-repair safe repo checks and optional dependencies",
    "  --install-cli=<id>           Globally install claude | codex | gemini CLI via npm",
    "  --port=<1..65535>            Studio port to probe (default: PORT env or 4180)",
    "  --json                       Print machine-readable JSON report"
  ].join("\n"),
  setup: [
    "VFX Studio SDK CLI — setup",
    "Usage: vfx setup [--install-cli=claude|codex|gemini] [--port=<p>] [--json]",
    "Alias for `vfx doctor --fix`."
  ].join("\n"),
  list: [
    "VFX Studio SDK CLI — list",
    "Usage: vfx list [--type=<assetType>] [--q=<text>] [--family=<id>] [--curated] [--offset=<n>] [--limit=<n>] [--all]",
    "Prints registered node types, textures, bodies, traits, elements, palettes, mcShaders, mcPostFx, assetStats (8,200+ built-in nodes), and templates as JSON.",
    "Options:",
    `  --type=<kind>                Filter & paginate one asset type (${ASSET_TYPES.join(" | ")})`,
    "  --q=<text>                   Search text across asset id, name, description, family, and tags",
    "  --family=<id>                Filter assets by curated family/baseId",
    "  --curated                    Include only curated legacy assets",
    "  --offset=<n>                 Pagination offset (default: 0)",
    "  --limit=<0..5000>            Pagination limit (default: 50 when filtering)",
    "  --all                        Include all 8,200+ built-in assets in full summary output"
  ].join("\n"),
  validate: [
    "VFX Studio SDK CLI — validate",
    "Usage: vfx validate [file.vfx.json | --all] [--json]",
    "Options:",
    "  --all                        Validate SDK parity plus all templates and projects/*.vfx.json",
    "  --json                       Explicit JSON output (default format)"
  ].join("\n"),
  create: [
    "VFX Studio SDK CLI — create",
    "Usage:",
    "  vfx create <preset> <out.vfx.json> [--name=<name>]",
    "  vfx create --template=<id> <out.vfx.json> [--name=<name>]",
    `Presets: ${PRESETS.join(" | ")}`,
    "Options:",
    "  --template=<id>              Instantiate any of the 2,600 built-in templates by id, dataId, or filename",
    "  --name=<name>                Display name for the generated vfx-file/1 graph"
  ].join("\n"),
  render: [
    "VFX Studio SDK CLI — render",
    "Usage: vfx render <file.vfx.json|project.json> <outDir> [options]",
    "Options:",
    "  --prefix=<name>              Output filename prefix (no path separators)",
    "  --gif                        Also export animated GIF89a (<prefix>_anim.gif)",
    "  --apng                       Also export full-alpha APNG (<prefix>_anim.png)",
    "  --atlas=<fmt>                Export engine atlas: aseprite | godot | unity | phaser | css | all (comma-separated)",
    "  --trim                       Trim transparent borders when packing atlas PNG",
    "  --fps=<1..120>               Override playback FPS for animated/atlas outputs",
    "  --scale=<1..4>               Integer nearest-neighbor pixel scale for GIF/APNG/atlas (default: 1)"
  ].join("\n"),
  inspect: [
    "VFX Studio SDK CLI — inspect",
    "Usage: vfx inspect <file.vfx.json> [--audio] [--no-audio] [--per-frame]",
    "Computes deterministic visual/audio quality telemetry, 0..6 white-box histogram, score (0..100), and grade (S..D).",
    "Options:",
    "  --audio                      Explicitly enable audio synthesis and acoustic telemetry (default)",
    "  --no-audio                   Skip audio synthesis and acoustic telemetry",
    "  --per-frame                  Include per-frame coverage, centroid, and bbox metrics"
  ].join("\n"),
  remix: [
    "VFX Studio SDK CLI — remix",
    "Usage: vfx remix <file.vfx.json> [outDir] [options]",
    "Generates deterministic procedural variants of a vfx-file/1 graph.",
    "Options:",
    "  --count=<1..24>              Number of variants to generate (default: 6)",
    "  --seed=<int>                 Deterministic PRNG seed (default: 1337)",
    "  --palettes=a,b               Comma-separated candidate palette ids",
    "  --elements=a,b               Comma-separated candidate element ids (enables element variation)",
    "  --traits=a,b                 Comma-separated candidate trait ids (enables trait variation)",
    "  --no-vary-seed               Keep original layer seeds across variants",
    "  --no-vary-palette            Keep original palette assignments across variants",
    "  --vary-element               Enable element variation across registry candidates",
    "  --vary-trait                 Enable trait variation across registry candidates",
    "  --hue-shift=<-180..180>      Progressive hue shift per variant in degrees",
    "  --vary-symmetry              Vary mirror / radial symmetry transforms",
    "  --vary-timing                Vary layer timeScale and timeOffset",
    "  --prefix=<name>              Optional output filename prefix",
    "  --stdout                     Print full variant JSON payloads to stdout"
  ].join("\n"),
  batch: [
    "VFX Studio SDK CLI — batch",
    "Usage: vfx batch <file|dir> <outDir> [options]",
    "Expands inputs x palettes x elements x seeds into a multi-core batch render with peak contact sheet and manifest.",
    "Options:",
    "  --palettes=a,b               Comma-separated palette ids to expand across",
    "  --elements=a,b               Comma-separated element ids to expand across",
    "  --seeds=1,2                  Comma-separated integer seeds to expand across",
    "  --prefix=<name>              Optional variant slug prefix",
    "  --gif                        Also export GIF89a per variant",
    "  --apng                       Also export APNG per variant",
    "  --atlas=<fmt>                Export engine atlas format(s) per variant",
    "  --trim                       Trim transparent borders on atlas PNGs",
    "  --fps=<1..120>               Override FPS for exports",
    "  --scale=<1..4>               Pixel scale for contact sheet / GIF / APNG / atlas (default: 1)",
    "  --inspect                    Attach visual/audio quality scores and summary to batch-manifest.json",
    "  --no-contact                 Skip writing batch_contact_sheet.png",
    "  --max=<1..64>                Maximum matrix combinations allowed (default: 64)"
  ].join("\n"),
  mc: [
    "VFX Studio SDK CLI — mc",
    "Usage: vfx mc <file.vfx.json|dir> <outDir> [options]",
    "Export 2D flipbook particles (vertical PNG strip, particle JSON, WAV, sound_definitions) to a Minecraft RP.",
    "Options:",
    "  --pack=<RP dir>              Target Resource Pack root (overrides <outDir>)",
    "  --ns=<namespace>             Particle/texture/sound namespace (default: pixel)",
    "  --name=<name>                Override output short name (single-file export only)",
    "  --frame=<8..128>             Square frame side in pixels (default: 64)",
    "  --size=<0.05..64>            Billboard size in blocks (default: 1.0)",
    "  --fps=<1..120>               Flipbook playback FPS (default: project fps)",
    "  --material=<name>            Bedrock particle material (default: particles_alpha)",
    "  --anchor=<mode>              Frame alignment: auto | head | centroid | none (default: auto)",
    "  --max-frame=<mode>           Flipbook max_frame semantics: count | index (default: count)",
    "  --split                      Also export individual PNG frames under <name>_frames/"
  ].join("\n"),
  mc3d: [
    "VFX Studio SDK CLI — mc3d",
    "Usage: vfx mc3d <file.vfx.json|dir> <outDir> [--ns=<namespace>] [--no-manifest]",
    "Export 3D Mesh + ES100 GLSL + 5-Pass PostProcess RP+BP package for Minecraft / NetEase.",
    "Options:",
    "  --ns=<namespace>             Resource/behavior pack namespace (default: pixvfx)",
    "  --no-manifest                Skip generating pack manifest.json files"
  ].join("\n"),
  check: [
    "VFX Studio SDK CLI — check",
    "Usage: vfx check <texture|body|trait|element> <asset.js> [--audio]",
    "Options:",
    "  --audio                      Require a custom audioFx() implementation"
  ].join("\n"),
  generate: [
    "VFX Studio SDK CLI — generate",
    "Usage: vfx generate <body|texture|trait|element|palette> \"<prompt>\" [options]",
    "Options:",
    "  --mode=fast|deep             Generation mode (default: fast)",
    "  --audio                      Request custom audioFx() synthesis",
    "  --out=<file>                 Export generated module or palette JSON to path",
    "  --sketch=<req.json>          Attach a vfx-sketch-request/1 curve blueprint",
    "  --edit-kind=<kind>           Asset kind when editing an existing generated asset",
    "  --edit-id=<id>               Existing generated asset id to edit",
    "  --regenerate                 Force full regeneration with sketch context"
  ].join("\n"),
  palette: [
    "VFX Studio SDK CLI — palette",
    "Usage:",
    "  vfx palette install <palette.json>",
    "  vfx palette list [--q=<text>] [--family=<id>] [--curated] [--offset=<n>] [--limit=<n>] [--all]",
    "  vfx palette derive <baseId> [--id=<id>] [--name=<name>] [--description=<text>] [--hue=<deg>] [--sat=<n>] [--temp=<n>] [--contrast=<n>] [--light-shift=<-1..1>] [--invert] [--no-monotonic] [--preset=<name>] [--out=<file>] [--install]",
    "  vfx palette derive --colors=#c0,#c1,#c2,#c3,#c4,#c5,#c6 [options]",
    "List options:",
    "  --q=<text>                   Search palettes by id, name, description, family, or tag",
    "  --family=<id>                Filter palettes by curated family/baseId",
    "  --curated                    Include only curated palettes",
    "  --offset=<n>                 Pagination offset (default: 0)",
    "  --limit=<0..5000>            Pagination limit (default: 50 when filtering)",
    "  --all                        Return all 2,300+ built-in and custom palettes",
    `Derive presets: ${Object.keys(PALETTE_DERIVE_PRESETS).join(" | ")}`
  ].join("\n"),
  preview: [
    "VFX Studio SDK CLI — preview",
    "Usage: vfx preview [port]",
    "Starts a loopback-only (127.0.0.1) live preview server (default port: 4190; 0 for ephemeral)."
  ].join("\n"),
  mcp: [
    "VFX Studio SDK CLI — mcp",
    "Usage: vfx mcp",
    "Starts the JSON-RPC 2.0 MCP stdio server."
  ].join("\n")
};

const COMMAND_FLAGS = {
  doctor: new Set(["fix", "json", "install-cli", "port", "install", "y"]),
  setup: new Set(["fix", "json", "install-cli", "port", "install", "y"]),
  list: new Set(["type", "q", "family", "curated", "offset", "limit", "all"]),
  validate: new Set(["all", "json"]),
  create: new Set(["name", "template"]),
  render: new Set(["prefix", "gif", "apng", "atlas", "trim", "fps", "scale"]),
  inspect: new Set(["audio", "no-audio", "per-frame"]),
  remix: new Set(["count", "seed", "palettes", "elements", "traits", "no-vary-seed", "no-vary-palette", "vary-element", "vary-trait", "hue-shift", "vary-symmetry", "vary-timing", "prefix", "stdout"]),
  batch: new Set(["palettes", "elements", "seeds", "prefix", "gif", "apng", "atlas", "trim", "fps", "scale", "inspect", "no-contact", "max"]),
  mc: new Set(["pack", "ns", "name", "frame", "size", "fps", "material", "anchor", "max-frame", "split"]),
  mc3d: new Set(["ns", "no-manifest"]),
  check: new Set(["audio"]),
  generate: new Set(["mode", "audio", "out", "sketch", "edit-kind", "edit-id", "regenerate"]),
  palette: new Set(["id", "name", "description", "colors", "hue", "sat", "temp", "contrast", "light-shift", "invert", "no-monotonic", "preset", "out", "install", "q", "family", "curated", "offset", "limit", "all"]),
  preview: new Set(),
  mcp: new Set(),
  help: new Set()
};
const VALUE_FLAGS = new Set([
  "name", "template", "description", "colors", "prefix", "mode", "out", "sketch", "edit-kind", "edit-id", "install-cli", "port",
  "pack", "ns", "frame", "size", "fps", "material", "anchor", "max-frame",
  "atlas", "scale", "count", "seed", "palettes", "elements", "traits", "hue-shift", "seeds", "max",
  "id", "hue", "sat", "temp", "contrast", "light-shift", "preset",
  "type", "q", "family", "offset", "limit"
]);
const BOOLEAN_FLAGS = new Set([
  "all", "audio", "fix", "json", "install", "regenerate", "y", "help", "split", "no-manifest",
  "gif", "apng", "trim", "no-audio", "per-frame", "no-vary-seed", "no-vary-palette", "vary-element", "vary-trait",
  "vary-symmetry", "vary-timing", "stdout", "inspect", "no-contact", "invert", "no-monotonic", "curated"
]);

// @section parse_args | 解析 CLI 位置参数与长短选项并防止布尔选项吞噬参数
export function parseArgs(args) {
  const flags = {};
  const rest = [];
  const unknownShort = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      rest.push(...args.slice(i + 1));
      break;
    }
    if (a === "-h") {
      flags.help = true;
      continue;
    }
    if (a === "-y") {
      flags.y = true;
      continue;
    }
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      if (eq >= 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const name = a.slice(2);
        if (BOOLEAN_FLAGS.has(name)) {
          flags[name] = true;
        } else if (i + 1 < args.length && (!args[i + 1].startsWith("-") || (VALUE_FLAGS.has(name) && /^-\d+(?:\.\d+)?$/.test(args[i + 1])))) {
          flags[name] = args[++i];
        } else {
          flags[name] = true;
        }
      }
    } else if (a.startsWith("-") && a.length > 1) {
      unknownShort.push(a);
    } else {
      rest.push(a);
    }
  }
  return { flags, rest, unknownShort };
}

// @section validate_flags | 校验子命令选项名及取值类型是否合法
export function validateFlags(cmd, flags, unknownShort = []) {
  if (unknownShort.length) return `Unknown option: ${unknownShort[0]}`;
  const allowed = COMMAND_FLAGS[cmd];
  if (!allowed) return "";
  for (const [name, value] of Object.entries(flags)) {
    if (name === "help") continue;
    if (!allowed.has(name)) return `Unknown option: --${name}`;
    if (value === true && VALUE_FLAGS.has(name)) return `Option --${name} requires a value`;
    if (typeof value === "string" && BOOLEAN_FLAGS.has(name)) return `Option --${name} does not take a value`;
  }
  return "";
}

// @section deep_equal_json | 递归比较两个纯 JSON 值是否结构等价
function deepEqualJson(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqualJson(a[k], b[k])) return false;
  }
  return true;
}

// @section load_cli_vfx_input | 解析 CLI 文件路径或 template:<id> 内置模板引用
function loadCliVfxInput(rawArg) {
  if (typeof rawArg === "string" && rawArg.startsWith("template:")) {
    const tplId = rawArg.slice("template:".length).trim();
    const tpl = getTemplateById(tplId);
    if (!tpl) throw new Error(`Unknown built-in template "${tplId}"`);
    return tpl;
  }
  return JSON.parse(fs.readFileSync(path.resolve(rawArg), "utf8"));
}

// @section collect_vfx_files | 递归收集目录下所有非隐藏的 vfx.json 工程文件
function collectVfxFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith(".")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) collectVfxFiles(full, out);
    else if (ent.isFile() && ent.name.endsWith(".vfx.json")) out.push(full);
  }
  return out;
}

// @section load_studio_agent | 按需加载完整仓库内的 Agent API 模块
async function loadStudioAgent() {
  try {
    return await import("../../agent/api.mjs");
  } catch (err) {
    console.error(`This command requires the full repository checkout (vfx-studio/agent): ${err.message}`);
    console.error("Standalone SDK bundles support: list / validate / create / render / mc / mc3d / preview.");
    process.exit(1);
  }
}

// @section load_optional_generated_assets | 按需安全加载完整仓库内已安装的生成资产
async function loadOptionalGeneratedAssets() {
  try {
    const { loadGeneratedAssets } = await import("../../ai/generator.mjs");
    return await loadGeneratedAssets();
  } catch {
    return [];
  }
}

// @section load_mc3d_exporter | 按需懒加载 MC3D 导出模块以保持 CLI 独立可用
async function loadMc3dExporter() {
  try {
    const mod = await import("../mc3d/exporter.js");
    if (typeof mod?.exportVfxToMc3d !== "function") {
      throw new Error("exportVfxToMc3d export missing");
    }
    return mod.exportVfxToMc3d;
  } catch (err) {
    throw new Error(`MC3D exporter module (sdk/mc3d/exporter.js) is unavailable: ${err.message}`);
  }
}

// @section validate_path_arg | 校验命令行文件路径参数不含空字节或空白
function validatePathArg(raw, label) {
  if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) {
    return `${label} must be a valid non-empty path without null bytes`;
  }
  return "";
}

// @section validate_safe_segment | 校验名称或命名空间参数不含路径分隔与穿越段
export function validateSafeSegment(raw, optName) {
  if (typeof raw !== "string" || !raw.trim()) {
    return `Option --${optName} must be a non-empty identifier`;
  }
  if (/[\\/\0]/.test(raw) || raw === "." || raw === ".." || raw.includes("..")) {
    return `Option --${optName} must not contain path separators or traversal segments`;
  }
  return "";
}

// @section sanitize_mc_identifier | 清洗并校验 Minecraft 命名空间与短名标识
function sanitizeMcIdentifier(raw, optName) {
  const err = validateSafeSegment(raw, optName);
  if (err) return { ok: false, error: err };
  const cleaned = raw.trim().replace(/[^A-Za-z0-9_]/g, "_");
  if (!cleaned || !/[A-Za-z0-9]/.test(cleaned) || cleaned.length > 64) {
    return { ok: false, error: `Option --${optName} must contain 1-64 valid identifier characters` };
  }
  return { ok: true, value: cleaned };
}

// @section mc_composite | 前后双图层直通透明度合成（back 在下、front 在上）
export function compositeOver(front, back, W, H) {
  const out = new Uint8Array(W * H * 4);
  const total = W * H;
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const fa = front[o + 3] / 255;
    const ba = back[o + 3] / 255;
    const a = fa + ba * (1 - fa);
    out[o + 3] = Math.round(a * 255);
    if (a <= 0) continue;
    const bWeight = ba * (1 - fa);
    const invA = 1 / a;
    out[o] = Math.round((front[o] * fa + back[o] * bWeight) * invA);
    out[o + 1] = Math.round((front[o + 1] * fa + back[o + 1] * bWeight) * invA);
    out[o + 2] = Math.round((front[o + 2] * fa + back[o + 2] * bWeight) * invA);
  }
  return out;
}

// @section mc_downsample | 预乘透明度盒式降采样以避免边缘黑晕
export function downsampleBox(src, W, H, outW, outH) {
  if (outW === W && outH === H) return src;
  const out = new Uint8Array(outW * outH * 4);
  const sx = W / outW;
  const sy = H / outH;
  for (let y = 0; y < outH; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < outW; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let n = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const o = (yy * W + xx) * 4;
          const sa = src[o + 3] / 255;
          r += src[o] * sa;
          g += src[o + 1] * sa;
          b += src[o + 2] * sa;
          a += sa;
          n++;
        }
      }
      const o = (y * outW + x) * 4;
      out[o + 3] = n ? Math.round((a / n) * 255) : 0;
      if (a > 0) {
        out[o] = Math.round(r / a);
        out[o + 1] = Math.round(g / a);
        out[o + 2] = Math.round(b / a);
      }
    }
  }
  return out;
}

// @section mc_stack_vertical | 将方帧序列纵向拼接为垂直条带图集
function stackVertical(frames, F) {
  const out = new Uint8Array(F * (F * frames.length) * 4);
  const frameBytes = F * F * 4;
  for (let i = 0; i < frames.length; i++) out.set(frames[i], i * frameBytes);
  return out;
}

// @section mc_alpha_centroid | 计算图像透明度质心作为无遥测时的兜底锚点
function alphaCentroid(rgba, W, H) {
  let sx = 0;
  let sy = 0;
  let sw = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const a = rgba[(y * W + x) * 4 + 3];
      if (!a) continue;
      sx += x * a;
      sy += y * a;
      sw += a;
    }
  }
  return sw ? { x: sx / sw, y: sy / sw } : null;
}

// @section mc_translate_frame | 整数像素平移帧图像以保持像素锐利
function translateFrame(rgba, W, H, dx, dy) {
  const ix = Math.round(dx);
  const iy = Math.round(dy);
  if (!ix && !iy) return rgba;
  const out = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    const sy = y - iy;
    if (sy < 0 || sy >= H) continue;
    for (let x = 0; x < W; x++) {
      const sx = x - ix;
      if (sx < 0 || sx >= W) continue;
      const so = (sy * W + sx) * 4;
      const o = (y * W + x) * 4;
      out[o] = rgba[so];
      out[o + 1] = rgba[so + 1];
      out[o + 2] = rgba[so + 2];
      out[o + 3] = rgba[so + 3];
    }
  }
  return out;
}

// @section mc_apply_anchor | 按遥测弹头或质心模式将帧内容对齐到画布中心
function applyAnchor(mode, frameIdx, comp, W, H, targets) {
  if (mode === "none") return comp;
  let target = null;
  if (mode === "head" || mode === "auto") target = targets[frameIdx] || null;
  if (!target && (mode === "centroid" || mode === "head")) target = alphaCentroid(comp, W, H);
  if (!target) return comp;
  return translateFrame(comp, W, H, W / 2 - target.x, H / 2 - target.y);
}

// @section mc_build_anchor_targets | 对弹道遥测执行前后填充以生成逐帧锚点
function buildAnchorTargets(headMap, frameCount) {
  const raw = new Array(frameCount).fill(null);
  for (let i = 0; i < frameCount; i++) {
    const list = headMap.get(i + 1);
    if (!list || !list.length) continue;
    raw[i] = {
      x: list.reduce((s, t) => s + t.headX, 0) / list.length,
      y: list.reduce((s, t) => s + t.headY, 0) / list.length
    };
  }
  const firstIdx = raw.findIndex(Boolean);
  if (firstIdx < 0) return raw;
  const out = new Array(frameCount).fill(null);
  let last = raw[firstIdx];
  for (let i = 0; i < frameCount; i++) {
    if (raw[i]) last = raw[i];
    out[i] = i < firstIdx ? raw[firstIdx] : last;
  }
  return out;
}

// @section mc_particle_json | 生成基岩与网易版实机规范翻转书粒子定义
export function buildFlipbookParticle({ ns, name, frameSize, frameCount, fps, size, material, texturePath, maxFrameMode }) {
  const duration = frameCount / fps;
  return {
    format_version: "1.10.0",
    particle_effect: {
      description: {
        identifier: `${ns}:${name}`,
        basic_render_parameters: { material, texture: texturePath }
      },
      components: {
        "minecraft:emitter_local_space": { position: false, rotation: false, velocity: false },
        "minecraft:emitter_rate_instant": { num_particles: 1 },
        "minecraft:emitter_lifetime_once": { active_time: +duration.toFixed(4) },
        "minecraft:emitter_shape_point": { offset: [0, 0, 0] },
        "minecraft:particle_lifetime_expression": { max_lifetime: +duration.toFixed(4) },
        "minecraft:particle_initial_speed": 0,
        "minecraft:particle_motion_dynamic": { linear_acceleration: [0, 0, 0], linear_drag_coefficient: 0 },
        "minecraft:particle_appearance_billboard": {
          size: [size, size],
          facing_camera_mode: "rotate_xyz",
          uv: {
            texture_width: frameSize,
            texture_height: frameSize * frameCount,
            flipbook: {
              base_UV: [0, 0],
              size_UV: [frameSize, frameSize],
              step_UV: [0, frameSize],
              frames_per_second: fps,
              max_frame: maxFrameMode === "index" ? Math.max(1, frameCount - 1) : frameCount,
              stretch_to_lifetime: true,
              loop: false
            }
          }
        },
        "minecraft:particle_appearance_tinting": { color: [1, 1, 1, 1] }
      }
    }
  };
}

// @section mc_sound_definitions | 原子合并写入音效定义并备份损坏文件
function mergeSoundDefinition(root, ns, name, durationSec) {
  const dir = path.join(root, "sounds");
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, "sound_definitions.json");
  let doc = { format_version: "1.14.0", sound_definitions: {} };
  const warnings = [];
  let existingRaw = null;
  try {
    existingRaw = fs.readFileSync(fp, "utf8");
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (existingRaw !== null) {
    const text = existingRaw.replace(/^\uFEFF/, "");
    try {
      const cur = JSON.parse(text);
      if (cur && typeof cur === "object" && !Array.isArray(cur)) {
        const defs = cur.sound_definitions;
        if (defs !== undefined && (!defs || typeof defs !== "object" || Array.isArray(defs))) {
          throw new Error("sound_definitions must be an object");
        }
        doc = {
          format_version: typeof cur.format_version === "string" && cur.format_version ? cur.format_version : "1.14.0",
          sound_definitions: defs ? { ...defs } : {}
        };
      } else {
        throw new Error("root is not an object");
      }
    } catch (err) {
      const bak = `${fp}.bak-${Date.now()}`;
      fs.writeFileSync(bak, existingRaw, "utf8");
      warnings.push(`sound_definitions.json 解析失败（${err.message}），已备份到 ${path.basename(bak)} 后重建`);
    }
  }
  const key = `${ns}.${name}`;
  doc.sound_definitions[key] = {
    category: "player",
    sounds: [{ name: `sounds/${ns}/${name}`, stream: false, volume: 1.0 }]
  };
  const tmp = `${fp}.tmp.${process.pid}.${randomUUID()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", "utf8");
    try {
      fs.renameSync(tmp, fp);
    } catch (err) {
      if (process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES" || err?.code === "EEXIST")) {
        fs.copyFileSync(tmp, fp);
      } else {
        throw err;
      }
    }
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
  }
  return { key, path: "sounds/sound_definitions.json", durationSec, warnings };
}

// @section mc_convert_one | 将单个特效工程渲染并导出为 Minecraft 2D 翻转书资源
function convertVfxToMc({ srcFile, root, opts, customPalettes, extraAssets }) {
  const raw = JSON.parse(fs.readFileSync(srcFile, "utf8"));
  const { project: proj, registry: r2 } = prepareProject(raw, { customPalettes, extraAssets });
  const res = renderClip(proj, r2);

  const W = res.width;
  const H = res.height;
  const N = res.frameCount;
  const frameSize = opts.frameSize;
  const fps = opts.fps || res.fps;
  const rawBase = opts.name || path.basename(srcFile).replace(/\.vfx\.json$/i, "").replace(/\.json$/i, "");
  const baseName = rawBase.replace(/[^A-Za-z0-9_]/g, "_").replace(/^_+|_+$/g, "") || "vfx";
  const ns = opts.ns;

  const headKinds = new Set(
    (proj.layers || []).filter(l => l.kind === "projectile" || l.kind === "beam").map(l => l.id)
  );
  const headMap = new Map();
  for (const t of res.telemetry || []) {
    if (t.headX == null || t.headY == null) continue;
    if (!headKinds.has(t.layerId)) continue;
    if (!headMap.has(t.frame)) headMap.set(t.frame, []);
    headMap.get(t.frame).push(t);
  }
  const anchorTargets = buildAnchorTargets(headMap, N);

  const frames = res.frames.map((f, i) => {
    let comp = compositeOver(f.front, f.back, W, H);
    comp = applyAnchor(opts.anchor, i, comp, W, H, anchorTargets);
    return downsampleBox(comp, W, H, frameSize, frameSize);
  });

  const texRel = `textures/particle/${ns}/${baseName}`;
  const texDir = path.join(root, "textures", "particle", ns);
  fs.mkdirSync(texDir, { recursive: true });
  fs.writeFileSync(
    path.join(texDir, `${baseName}.png`),
    encodePng(frameSize, frameSize * N, stackVertical(frames, frameSize))
  );

  const splitFiles = [];
  if (opts.split) {
    const splitDir = path.join(texDir, `${baseName}_frames`);
    fs.mkdirSync(splitDir, { recursive: true });
    frames.forEach((buf, i) => {
      const fn = `frame_${String(i).padStart(2, "0")}.png`;
      const framePath = path.join(splitDir, fn);
      fs.writeFileSync(framePath, encodePng(frameSize, frameSize, buf));
      splitFiles.push(path.relative(root, framePath).replace(/\\/g, "/"));
    });
  }

  const particle = buildFlipbookParticle({
    ns,
    name: baseName,
    frameSize,
    frameCount: N,
    fps,
    size: opts.size,
    material: opts.material,
    texturePath: texRel,
    maxFrameMode: opts.maxFrameMode
  });
  const particleDir = path.join(root, "particles");
  fs.mkdirSync(particleDir, { recursive: true });
  const particleFile = path.join(particleDir, `${ns}_${baseName}.particle.json`);
  fs.writeFileSync(particleFile, JSON.stringify(particle, null, 2) + "\n", "utf8");

  const audio = bakeClipAudio(res, proj, r2);
  const soundDir = path.join(root, "sounds", ns);
  fs.mkdirSync(soundDir, { recursive: true });
  fs.writeFileSync(path.join(soundDir, `${baseName}.wav`), encodeWav(audio.wetL, audio.wetR));
  const sound = mergeSoundDefinition(root, ns, baseName, N / fps);

  return {
    source: srcFile,
    particleId: `${ns}:${baseName}`,
    frameSize,
    frameCount: N,
    fps,
    durationSec: +(N / fps).toFixed(4),
    texture: `${texRel}.png`,
    textureSize: [frameSize, frameSize * N],
    particleFile: path.relative(root, particleFile).replace(/\\/g, "/"),
    soundFile: `sounds/${ns}/${baseName}.wav`,
    soundKey: sound.key,
    splitFrames: splitFiles.length,
    audioBakeMs: +audio.bakeMs.toFixed(1),
    warnings: sound.warnings
  };
}

// @section load_catalog_palettes | 严格校验并加载项目目录中的自定义七阶色板
export function loadCatalogPalettes(sdkRoot) {
  const catalogPath = path.join(sdkRoot, "..", "projects", ".catalog.json");
  const raw = readFileIfExists(catalogPath, "utf8");
  if (raw === null) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.customPalettes)
      ? parsed.customPalettes.filter(p =>
        Boolean(
          p
          && typeof p.id === "string"
          && VALID_ID_RE.test(p.id)
          && typeof p.name === "string"
          && p.name.trim().length > 0
          && Array.isArray(p.colors)
          && p.colors.length === 7
          && p.colors.every(c => typeof c === "string" && HEX_COLOR_RE.test(c))
        ))
      : [];
  } catch {
    return [];
  }
}

// @section print_json_error | 输出结构化 JSON 错误到 stderr 并设置非零退出码
function failJson(message) {
  console.error(JSON.stringify({ ok: false, error: message }, null, 2));
  process.exitCode = 1;
}

// @section resolve_preview_port | 校验预览服务器监听端口号参数
export function resolvePreviewPort(raw) {
  if (raw === undefined) return 4190;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid preview port "${raw}". Expected 0 or an integer between 1024 and 65535`);
  }
  const port = Number.parseInt(text, 10);
  if (port !== 0 && (port < 1024 || port > 65535)) {
    throw new Error(`Invalid preview port "${raw}". Expected 0 or an integer between 1024 and 65535`);
  }
  return port;
}

// @section is_local_host | 校验 HTTP Host 头仅允许本机回环主机名
function isLocalHostHeader(hostHeader) {
  if (!hostHeader) return true;
  const raw = String(hostHeader).trim().toLowerCase();
  const host = raw.startsWith("[")
    ? raw.slice(1, raw.indexOf("]"))
    : raw.split(":")[0];
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

// @section create_preview_server | 创建仅绑定回环且防路径穿越与符号链接逃逸的预览服务
export function createPreviewServer(rootDir) {
  const realRoot = fs.realpathSync(rootDir);
  const MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".wav": "audio/wav"
  };
  return http.createServer((req, res) => {
    if (!isLocalHostHeader(req.headers?.host)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }
    const method = req.method || "GET";
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method not allowed");
      return;
    }
    let clean = "/";
    try {
      clean = decodeURIComponent((req.url || "/").split("?")[0]);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad request");
      return;
    }
    if (clean.includes("\0")) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad request");
      return;
    }
    const rel = clean === "/" ? "preview/viewer.html" : clean.replace(/^\/+/, "");
    const candidate = path.resolve(realRoot, rel);
    const lexicalRel = path.relative(realRoot, candidate);
    if (!lexicalRel || lexicalRel.startsWith("..") || path.isAbsolute(lexicalRel)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    let realFp;
    let stat;
    try {
      realFp = fs.realpathSync(candidate);
      const realRel = path.relative(realRoot, realFp);
      if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not found");
        return;
      }
      stat = fs.statSync(realFp);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    if (!stat.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(realFp).toLowerCase()] || "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store"
    });
    if (method === "HEAD") {
      res.end();
      return;
    }
    const stream = fs.createReadStream(realFp);
    stream.on("error", () => {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      if (!res.writableEnded) res.end("Read error");
    });
    stream.pipe(res);
  });
}

// @section parse_cli_int_range | 解析并校验指定整数闭区间的命令行数值选项
function parseCliIntRange(raw, optName, min, max) {
  const text = String(raw).trim();
  if (!/^-?\d+$/.test(text)) {
    throw new Error(`Invalid --${optName} "${raw}". Expected an integer between ${min} and ${max}`);
  }
  const n = Number.parseInt(text, 10);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Invalid --${optName} "${raw}". Expected an integer between ${min} and ${max}`);
  }
  return n;
}

// @section parse_cli_num_range | 解析并校验指定浮点闭区间的命令行数值选项
function parseCliNumRange(raw, optName, min, max) {
  const text = String(raw).trim();
  const n = text ? Number(text) : NaN;
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`Invalid --${optName} "${raw}". Expected a number between ${min} and ${max}`);
  }
  return n;
}

// @section parse_cli_csv | 解析逗号分隔的非空字符串参数列表
function parseCliCsv(raw, optName) {
  const list = String(raw ?? "").split(",").map(s => s.trim()).filter(Boolean);
  if (!list.length) {
    throw new Error(`Option --${optName} requires at least one non-empty value`);
  }
  return [...new Set(list)];
}

// @section parse_cli_csv_ints | 解析逗号分隔的整数种子参数列表
function parseCliCsvInts(raw, optName) {
  const parts = parseCliCsv(raw, optName);
  const out = [];
  for (const p of parts) {
    if (!/^-?\d+$/.test(p)) {
      throw new Error(`Invalid integer "${p}" in --${optName}`);
    }
    const n = Number.parseInt(p, 10);
    if (!Number.isSafeInteger(n)) {
      throw new Error(`Out-of-range integer "${p}" in --${optName}`);
    }
    out.push(n);
  }
  return out;
}

// @section print_help | 输出顶层或指定子命令的帮助说明
function printHelp(cmd) {
  if (cmd && Object.prototype.hasOwnProperty.call(COMMAND_HELP, cmd)) {
    console.log(COMMAND_HELP[cmd]);
  } else {
    console.log(USAGE);
  }
}

// @section validate_builtin_assets | 执行内置资产命名、颜色解耦、白模契约、隔离性与声纹全量校验
export function validateBuiltInAssets(reg, sdkRoot) {
  const issues = [];
  const SNAKE_ID_RE = /^[a-z][a-z0-9_]*$/;
  const HEX_LITERAL_RE = /#[0-9a-f]{6}\b/i;
  const COLOR_FUNC_RE = /\b(?:rgb|rgba|hsl|hsla)\s*\(|["'`]#[0-9a-f]{3}\b["'`]/i;
  const VALID_ARCHETYPES = new Set(["detached", "impact"]);
  const VALID_STAGES = new Set(["trail", "surface", "deform", "overlay"]);
  const VALID_TRAIT_AUDIO_KINDS = new Set(["insert", "send"]);
  const VALID_MC_SHADER_KINDS = new Set([
    "mc_energy_mesh", "mc_ink_gold", "mc_plasma_volumetric", "mc_hex_shield", "mc_magic_sigil", "mc_pixel_relief"
  ]);
  const VALID_MC_BLEND_MODES = new Set(["dual_body_glow", "dual_ink_gold", "additive", "alpha_glow"]);
  const VALID_MC_POSTFX_STAGES = new Set(["bloom", "lighting", "outline", "exposure", "warp", "impact"]);

  // 1. Snake-case IDs & uniqueness across built-in asset categories
  for (const type of ["texture", "body", "trait", "element", "palette", "mc_shader", "mc_postfx"]) {
    const seen = new Set();
    for (const item of reg.list(type)) {
      if (item.custom || item.aiGenerated) continue;
      if (typeof item.id !== "string" || !SNAKE_ID_RE.test(item.id)) {
        issues.push(`Built-in ${type} asset id "${item.id}" must be lowercase snake_case`);
      }
      if (seen.has(item.id)) {
        issues.push(`Duplicate built-in ${type} asset id "${item.id}"`);
      }
      seen.add(item.id);
    }
  }

  // 2. Source-level decoupling & hardcoded color bans
  const bodyIds = reg.list("body").map(b => b.id);
  const texIds = reg.list("texture").map(t => t.id);
  const elementIds = reg.list("element").map(e => e.id);
  const traitDir = path.join(sdkRoot, "assets", "traits");
  for (const file of fs.readdirSync(traitDir).filter(f => f.endsWith(".js"))) {
    const src = fs.readFileSync(path.join(traitDir, file), "utf8");
    for (const bid of [...bodyIds, ...texIds, ...elementIds]) {
      if (src.includes(`"${bid}"`) || src.includes(`'${bid}'`)) issues.push(`Trait ${file} references asset ID ${bid}`);
    }
    if (src.includes("Math.random")) issues.push(`Trait ${file} uses non-deterministic Math.random`);
  }
  const traitFxPath = path.join(sdkRoot, "audio", "trait_fx.js");
  if (fs.existsSync(traitFxPath)) {
    const tfxSrc = fs.readFileSync(traitFxPath, "utf8");
    for (const bid of [...bodyIds, ...texIds]) {
      if (tfxSrc.includes(`"${bid}"`) || tfxSrc.includes(`'${bid}'`)) {
        issues.push(`Audio trait_fx.js references body/texture asset ID ${bid}`);
      }
    }
  }
  for (const sub of ["bodies", "textures", "traits"]) {
    const subDir = path.join(sdkRoot, "assets", sub);
    for (const file of fs.readdirSync(subDir).filter(f => f.endsWith(".js"))) {
      const src = fs.readFileSync(path.join(subDir, file), "utf8");
      if (HEX_LITERAL_RE.test(src) || COLOR_FUNC_RE.test(src)) {
        issues.push(`Asset ${sub}/${file} contains hardcoded color literal (colors belong in palettes only)`);
      }
    }
  }

  // 3. Palette Rec.709 luminance monotonicity
  const lum = hex => {
    const h = hex.replace("#", "");
    return 0.2126 * parseInt(h.slice(0, 2), 16) + 0.7152 * parseInt(h.slice(2, 4), 16) + 0.0722 * parseInt(h.slice(4, 6), 16);
  };
  for (const pal of reg.list("palette")) {
    const colors = pal.palette || pal.colors || [];
    if (colors.length !== 7 || !colors.every(c => typeof c === "string" && HEX_COLOR_RE.test(c))) {
      issues.push(`Palette ${pal.id} must define 7 valid #rrggbb colors`);
      continue;
    }
    const ls = colors.map(lum);
    for (let i = 1; i < ls.length; i++) {
      if (ls[i] < ls[i - 1] - 2) issues.push(`Palette ${pal.id} ramp not monotonic at index ${i}`);
    }
  }

  // 4. Runtime white-box, determinism, isolation & audio contracts
  const surf = new IndexSurface(128, 128);
  const checkSurfaceLv = (label) => {
    let lit = 0;
    for (let i = 0; i < surf.level.length; i++) {
      const v = surf.level[i];
      if (v > 6) {
        issues.push(`${label} wrote out-of-range white-box level ${v} (must be 0..6)`);
        return lit;
      }
      if (v > 0) lit++;
    }
    return lit;
  };
  const isFiniteStereo = (L, R) => {
    if (!(L instanceof Float32Array) || !(R instanceof Float32Array) || L.length !== R.length || L.length === 0) return false;
    for (let i = 0; i < L.length; i++) {
      if (!Number.isFinite(L[i]) || !Number.isFinite(R[i])) return false;
    }
    return true;
  };

  const verifiedAcousticKits = new Set();
  for (const el of reg.list("element")) {
    const ls = el.palette.map(lum);
    for (let i = 1; i < ls.length; i++) if (ls[i] < ls[i - 1] - 2) issues.push(`Element ${el.id} ramp not monotonic at index ${i}`);
    const m = el.motion;
    if (!m || !Number.isFinite(m.rise) || !Number.isFinite(m.jitter) || !Number.isFinite(m.breakup) || typeof m.hollowCore !== "boolean") {
      issues.push(`Element ${el.id} motion must define finite { rise, jitter, breakup } and boolean hollowCore`);
    }
    const runElem = () => {
      surf.clear();
      surf.disk(64, 64, 14, 5, 1, 0);
      surf.computeFields(10);
      el.decorate(surf, surf.edgePoints, {
        frame: 6, life: 0.5, impact: 0.6, seed: 101,
        tele: { headX: 74, headY: 64 }, stage: { width: 128, height: 128 },
        rng: mulberry32(101)
      });
      return surf.level.slice();
    };
    const e1 = runElem();
    checkSurfaceLv(`Element ${el.id}`);
    const e2 = runElem();
    if (!e1.every((v, i) => v === e2[i])) {
      issues.push(`Element ${el.id} decorate() is non-deterministic`);
    }
    const kitId = el.audioKit || el.id;
    const kit = getElementKit(kitId);
    if (!kit || typeof kit.colorAudio !== "function" || !kit.loopL?.length || !kit.hits?.length) {
      issues.push(`Element ${el.id} missing complete acoustic kit in sdk/audio/element_kits.js`);
      continue;
    }
    const kitKey = kit.id || kitId;
    if (verifiedAcousticKits.has(kitKey)) continue;
    verifiedAcousticKits.add(kitKey);
    if (typeof kit.audioTag !== "string" || !kit.audioTag.trim() || !Number.isFinite(kit.pitchDrift)) {
      issues.push(`Element ${el.id} acoustic kit must define non-empty audioTag and finite pitchDrift`);
    }
    if (!isFiniteStereo(kit.loopL, kit.loopR)) {
      issues.push(`Element ${el.id} acoustic kit loopL/loopR contains non-finite samples`);
    } else {
      const sub = biquadStereo(kit.loopL, kit.loopR, "lowpass", 180, 0.7);
      let eFull = 0, eSub = 0;
      for (let i = 0; i < kit.loopL.length; i++) {
        eFull += kit.loopL[i] * kit.loopL[i] + kit.loopR[i] * kit.loopR[i];
        eSub += sub.L[i] * sub.L[i] + sub.R[i] * sub.R[i];
      }
      const subRatio = eSub / Math.max(1e-12, eFull);
      if (subRatio >= 0.30) {
        issues.push(`Element ${el.id} acoustic loop exceeds <180Hz sub-bass protection budget (ratio=${subRatio.toFixed(3)}, max 0.30)`);
      }
    }
    if (kit.hits.length < 3) {
      issues.push(`Element ${el.id} acoustic kit must provide at least 3 transient hits`);
    } else {
      for (let hi = 0; hi < kit.hits.length; hi++) {
        const h = kit.hits[hi];
        const dur = (h?.L?.length || 0) / 44100;
        if (!isFiniteStereo(h?.L, h?.R) || dur < 0.20 || dur > 0.45) {
          issues.push(`Element ${el.id} acoustic hit[${hi}] must be finite stereo audio of 0.20..0.45s (got ${dur.toFixed(2)}s)`);
        }
      }
    }
    const testInL = new Float32Array(2048);
    const testInR = new Float32Array(2048);
    for (let i = 0; i < testInL.length; i++) {
      testInL[i] = Math.sin(i * 0.08) * 0.25;
      testInR[i] = Math.cos(i * 0.08) * 0.25;
    }
    const colored = kit.colorAudio(testInL, testInR, 0.8);
    if (!isFiniteStereo(colored?.L, colored?.R)) {
      issues.push(`Element ${el.id} acoustic kit colorAudio() returned non-finite stereo buffers`);
    }
  }

  for (const tr of reg.list("trait")) {
    if (!VALID_STAGES.has(tr.stage)) {
      issues.push(`Trait ${tr.id} has invalid stage "${tr.stage}" (expected trail|surface|deform|overlay)`);
    }
    const params = Object.fromEntries(Object.entries(tr.params || {}).map(([k, spec]) => [k, spec?.value ?? 1]));
    const runTrait = (state, seed) => {
      surf.clear();
      surf.disk(64, 64, 14, 5, 1, 0);
      surf.computeFields(10);
      tr.apply(surf, {
        frame: 5, life: 0.5, impact: 0.9, seed,
        tele: { headX: 74, headY: 64 }, stage: { width: 128, height: 128 },
        element: null, state, rng: mulberry32(seed)
      }, params);
      return surf.level.slice();
    };
    const t1 = runTrait({}, 101);
    checkSurfaceLv(`Trait ${tr.id}`);
    runTrait({}, 999); // interleaved second instance with different seed
    const t2 = runTrait({}, 101);
    if (!t1.every((v, i) => v === t2[i])) {
      issues.push(`Trait ${tr.id} leaked mutable state across instances or is non-deterministic (store state in ctx.state)`);
    }

    const fx = TRAIT_AUDIO_FX[tr.id] || TRAIT_AUDIO_FX[tr.audioTraitId || tr.baseTraitId];
    if (!fx || typeof fx.apply !== "function") {
      issues.push(`Trait ${tr.id} missing DSP processor in sdk/audio/trait_fx.js`);
      continue;
    }
    if (!VALID_TRAIT_AUDIO_KINDS.has(fx.kind) || typeof fx.audioTag !== "string" || !fx.audioTag.trim()) {
      issues.push(`Trait ${tr.id} DSP processor must declare kind ("insert"|"send") and non-empty audioTag`);
    }
    const nAud = 4410;
    const midL = new Float32Array(nAud), midR = new Float32Array(nAud);
    const coreL = new Float32Array(nAud), coreR = new Float32Array(nAud);
    const subL = new Float32Array(nAud), subR = new Float32Array(nAud);
    const env = new Float32Array(20).fill(0.6);
    for (let i = 0; i < nAud; i++) {
      const s = Math.sin(i * 0.05) * 0.2;
      midL[i] = coreL[i] = s;
      midR[i] = coreR[i] = s;
      subL[i] = subR[i] = s * 0.25;
    }
    const midLBefore = midL.slice();
    const midRBefore = midR.slice();
    const res = fx.apply({
      midL, midR, coreL, coreR, subL, subR,
      meta: { env, impacts: [{ t: 0.04, strength: 0.9, pan: 0 }], peakSec: 0.04, durationSec: 0.1, seed: 101 },
      elemKit: null, params, act0: 0, act1: nAud
    });
    if (fx.kind === "send") {
      if (!res || !isFiniteStereo(res.L, res.R) || !Number.isFinite(res.gain)) {
        issues.push(`Trait ${tr.id} send DSP processor must return finite { L, R, gain }`);
      }
      for (let i = 0; i < nAud; i++) {
        if (midL[i] !== midLBefore[i] || midR[i] !== midRBefore[i]) {
          issues.push(`Trait ${tr.id} send DSP processor must not mutate shared input midL/midR buffers`);
          break;
        }
      }
    } else if (!isFiniteStereo(coreL, coreR) || !isFiniteStereo(subL, subR)) {
      issues.push(`Trait ${tr.id} insert DSP processor produced non-finite samples in coreL/coreR/subL/subR`);
    }
  }

  for (const tex of reg.list("texture")) {
    const mat = tex.audio?.material;
    if (!mat || !MATERIALS[mat]) issues.push(`Texture ${tex.id} references unknown audio material "${mat}"`);
    const tl = tex.timeline?.(0.45, 0.5);
    if (!tl || typeof tl !== "object" || !Number.isFinite(tl.head) || !Number.isFinite(tl.tail) || !Number.isFinite(tl.erode)) {
      issues.push(`Texture ${tex.id} timeline() must return finite { head, tail, erode }`);
    }
    let lit = 0;
    for (let si = 0; si <= 10; si++) {
      for (let vi = 0; vi <= 10; vi++) {
        const arg = { s: si / 10, v: vi / 10, rel: si / 10, cross: vi / 10, life: 0.45, erode: 0.1, reveal: 1, seed: 7 };
        const lv1 = tex.sample(arg);
        const lv2 = tex.sample(arg);
        if (!Number.isFinite(lv1) || lv1 < 0 || lv1 > 6) {
          issues.push(`Texture ${tex.id} sample() returned out-of-range level ${lv1} (must be 0..6)`);
          si = 11;
          break;
        }
        if (lv1 !== lv2) {
          issues.push(`Texture ${tex.id} sample() is non-deterministic`);
          si = 11;
          break;
        }
        if (lv1 > 0) lit++;
      }
    }
    if (lit === 0) issues.push(`Texture ${tex.id} sample() produced 0 lit samples`);
  }

  for (const bd of reg.list("body")) {
    const mat = bd.audio?.material;
    if (!mat || !MATERIALS[mat]) issues.push(`Body ${bd.id} references unknown audio material "${mat}"`);
    if (!VALID_ARCHETYPES.has(bd.archetype)) {
      issues.push(`Body ${bd.id} has invalid archetype "${bd.archetype}" (expected detached|impact)`);
    }
    if (!Number.isFinite(bd.durationSec) || bd.durationSec <= 0) {
      issues.push(`Body ${bd.id} must define positive finite durationSec`);
      continue;
    }
    surf.clear();
    const tele1 = bd.draw(surf, bd.durationSec * 0.45);
    const midLit = checkSurfaceLv(`Body ${bd.id}`);
    const snap1 = surf.level.slice();
    surf.clear();
    bd.draw(surf, bd.durationSec * 0.45);
    if (!snap1.every((v, i) => v === surf.level[i])) {
      issues.push(`Body ${bd.id} draw() is non-deterministic`);
    }
    if (midLit === 0) {
      issues.push(`Body ${bd.id} draw() rendered 0 pixels at mid-life`);
    }
    if (!tele1 || !Number.isFinite(tele1.impact) || !Number.isFinite(tele1.energy) || !Number.isFinite(tele1.headX) || !Number.isFinite(tele1.headY)) {
      issues.push(`Body ${bd.id} draw() must return finite telemetry { impact, energy, headX, headY }`);
    }
    surf.clear();
    bd.draw(surf, bd.durationSec + 0.05);
    const endLit = checkSurfaceLv(`Body ${bd.id} (post-end)`);
    if (endLit > 0) {
      issues.push(`Body ${bd.id} draw() left ${endLit} lingering pixels past durationSec (${bd.durationSec}s)`);
    }
  }

  const checkParamSpecs = (label, params) => {
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      issues.push(`${label} must declare a params object`);
      return;
    }
    for (const [key, spec] of Object.entries(params)) {
      if (!spec || typeof spec !== "object") {
        issues.push(`${label} param "${key}" must be an object`);
        continue;
      }
      if (spec.type === "range") {
        if (!Number.isFinite(spec.value) || !Number.isFinite(spec.min) || !Number.isFinite(spec.max) || spec.min > spec.max) {
          issues.push(`${label} range param "${key}" has non-finite or inverted bounds`);
        } else if (spec.value < spec.min - 1e-6 || spec.value > spec.max + 1e-6) {
          issues.push(`${label} range param "${key}" value ${spec.value} out of [${spec.min}, ${spec.max}]`);
        }
      } else if (spec.type === "select") {
        if (!Array.isArray(spec.options) || spec.options.length === 0 || !spec.options.some(o => o && o.value === spec.value)) {
          issues.push(`${label} select param "${key}" value "${spec.value}" not in declared options`);
        }
      }
    }
  };

  for (const sh of reg.list("mc_shader")) {
    if (!VALID_MC_SHADER_KINDS.has(sh.shaderKind)) {
      issues.push(`MC shader ${sh.id} has invalid shaderKind "${sh.shaderKind}"`);
    }
    if (!VALID_MC_BLEND_MODES.has(sh.blendMode)) {
      issues.push(`MC shader ${sh.id} has invalid blendMode "${sh.blendMode}"`);
    }
    checkParamSpecs(`MC shader ${sh.id}`, sh.params);
  }

  for (const pf of reg.list("mc_postfx")) {
    if (!VALID_MC_POSTFX_STAGES.has(pf.stage)) {
      issues.push(`MC postfx ${pf.id} has invalid stage "${pf.stage}"`);
    }
    checkParamSpecs(`MC postfx ${pf.id}`, pf.params);
  }

  return issues;
}

// @section cli_asset_helpers | 合并精选与自定义资产并按类型格式化 CLI 输出项
function mergeCuratedAndCustomCli(reg, type) {
  const curated = typeof reg.listCurated === "function" ? reg.listCurated(type) : reg.list(type);
  const custom = typeof reg.listCustom === "function" ? reg.listCustom(type) : [];
  if (!custom.length) return curated;
  const seen = new Set(curated.map(item => item.id));
  const out = curated.slice();
  for (const item of custom) {
    if (!seen.has(item.id)) {
      out.push(item);
      seen.add(item.id);
    }
  }
  return out;
}

function formatCliAsset(type, x) {
  if (type === "texture") {
    return { id: x.id, name: x.name, material: x.audio?.material, family: x.family, curated: Boolean(x.curated), ...(x.aiGenerated ? { aiGenerated: true } : {}) };
  }
  if (type === "body") {
    return { id: x.id, name: x.name, archetype: x.archetype, durationSec: x.durationSec, family: x.family, curated: Boolean(x.curated), ...(x.aiGenerated ? { aiGenerated: true } : {}) };
  }
  if (type === "trait") {
    return { id: x.id, name: x.name, stage: x.stage, family: x.family, curated: Boolean(x.curated), ...(x.aiGenerated ? { aiGenerated: true } : {}) };
  }
  if (type === "element") {
    return { id: x.id, name: x.name, motion: x.motion, family: x.family, curated: Boolean(x.curated), ...(x.aiGenerated ? { aiGenerated: true } : {}) };
  }
  if (type === "palette") {
    return { id: x.id, name: x.name, custom: Boolean(x.custom), family: x.family, curated: Boolean(x.curated) };
  }
  if (type === "mc_shader") {
    return { id: x.id, name: x.name, shaderKind: x.shaderKind, blendMode: x.blendMode, family: x.family, curated: Boolean(x.curated), ...(x.aiGenerated ? { aiGenerated: true } : {}) };
  }
  if (type === "mc_postfx") {
    return { id: x.id, name: x.name, stage: x.stage, family: x.family, curated: Boolean(x.curated), ...(x.aiGenerated ? { aiGenerated: true } : {}) };
  }
  return { id: x.id, name: x.name };
}

function queryCliAssets(reg, type, { q, family, curated, offset, limit, formatItem = null }) {
  const safeOffset = offset === Infinity
    ? Number.MAX_SAFE_INTEGER
    : (Number.isFinite(offset) ? Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(offset))) : 0);
  const safeLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 50;
  const page = reg.query(type, {
    ...(q ? { q } : {}),
    ...(family ? { family } : {}),
    ...(curated === true ? { curated: true } : {}),
    offset: safeLimit === 0 ? 0 : safeOffset,
    limit: safeLimit === 0 ? 1 : safeLimit
  });
  const effectiveOffset = safeLimit === 0 ? Math.min(safeOffset, page.total) : page.offset;
  const rawItems = safeLimit === 0
    ? []
    : page.items.map(meta => reg.get(type, meta.id)).filter(Boolean);
  const mapper = formatItem || (item => formatCliAsset(type, item));
  const items = rawItems.map(mapper);
  return {
    filtered: page.total,
    offset: effectiveOffset,
    limit: safeLimit,
    hasMore: effectiveOffset + items.length < page.total,
    facets: page.facets,
    items
  };
}

// @section run_cli | 执行主命令行路由与异常处理
async function runCli(argv) {
  const { flags, rest, unknownShort } = parseArgs(argv);
  const cmd = rest[0] || "";
  if (flags.help) {
    printHelp(cmd === "help" ? rest[1] : cmd);
    return;
  }
  if (cmd === "help") {
    printHelp(rest[1]);
    return;
  }
  const flagError = validateFlags(cmd, flags, unknownShort);
  if (flagError) {
    const helpText = Object.prototype.hasOwnProperty.call(COMMAND_HELP, cmd) ? COMMAND_HELP[cmd] : USAGE;
    console.error(`${flagError}\n\n${helpText}`);
    process.exitCode = 1;
    return;
  }
  const sdkRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  if (cmd === "doctor" || cmd === "setup") {
    const cmdIdx = argv.indexOf(cmd);
    const forward = cmdIdx >= 0 ? [...argv.slice(0, cmdIdx), ...argv.slice(cmdIdx + 1)] : argv;
    await runDoctor(cmd === "setup" ? ["--fix", ...forward] : forward);
  } else if (cmd === "list") {
    try {
      const extraAssets = await loadOptionalGeneratedAssets();
      const reg = createRegistry(loadCatalogPalettes(sdkRoot), extraAssets);
      const assetStats = reg.getStats();
      const q = typeof flags.q === "string" ? flags.q.trim() : "";
      const family = typeof flags.family === "string" ? flags.family.trim() : "";
      const curated = Boolean(flags.curated);
      const hasOffset = flags.offset !== undefined;
      const hasLimit = flags.limit !== undefined;
      const offset = hasOffset ? parseCliIntRange(flags.offset, "offset", 0, 1000000) : 0;
      const limit = hasLimit ? parseCliIntRange(flags.limit, "limit", 0, 5000) : (flags.all ? 5000 : 50);

      if (flags.type !== undefined) {
        const assetType = String(flags.type).trim();
        if (!ASSET_TYPES.includes(assetType)) {
          failJson(`Invalid --type "${flags.type}". Expected one of: ${ASSET_TYPES.join(", ")}`);
          return;
        }
        const page = queryCliAssets(reg, assetType, { q, family, curated, offset, limit });
        console.log(JSON.stringify({
          type: assetType,
          assetCount: assetStats.total,
          assetStats,
          total: assetStats.byType[assetType].total,
          filtered: page.filtered,
          offset: page.offset,
          limit: page.limit,
          hasMore: page.hasMore,
          facets: page.facets,
          items: page.items
        }, null, 2));
        return;
      }

      const hasQuery = Boolean(q || family || curated || hasOffset || hasLimit);
      const pickList = type => {
        if (hasQuery) {
          return queryCliAssets(reg, type, { q, family, curated, offset, limit }).items;
        }
        const source = flags.all ? reg.list(type) : mergeCuratedAndCustomCli(reg, type);
        return source.map(x => formatCliAsset(type, x));
      };
      const tplStats = getTemplateStats();
      const tplList = listTemplateMeta().templates.map(t => t.file);
      console.log(JSON.stringify({
        nodeTypes: [...PIXEL_NODE_TYPES],
        textures: pickList("texture"),
        bodies: pickList("body"),
        traits: pickList("trait"),
        elements: pickList("element"),
        palettes: pickList("palette"),
        mcShaders: pickList("mc_shader"),
        mcPostFx: pickList("mc_postfx"),
        assetCount: assetStats.total,
        assetStats,
        templateCount: tplStats.total,
        templateStats: tplStats,
        templates: tplList
      }, null, 2));
    } catch (err) {
      failJson(err.message);
    }
  } else if (cmd === "validate") {
    const customPalettes = loadCatalogPalettes(sdkRoot);
    const reg = createRegistry(customPalettes);
    const extraAssets = await loadOptionalGeneratedAssets();
    const fileReg = extraAssets.length ? createRegistry(customPalettes, extraAssets) : reg;
    const target = rest[1];
    const issues = validateBuiltInAssets(reg, sdkRoot);

    let checkedFiles = 0;
    let checkedTemplates = 0;
    let checkedPixelTemplates = 0;
    let checkedMc3dTemplates = 0;
    if (flags.all) {
      const templatesDir = path.join(sdkRoot, "templates");
      const targets = [
        ...collectVfxFiles(templatesDir),
        ...collectVfxFiles(path.resolve(sdkRoot, "..", "projects"))
      ];
      for (const fp of targets) {
        checkedFiles++;
        try {
          const obj = JSON.parse(fs.readFileSync(fp, "utf8"));
          const res = validateVfxFile(obj, fileReg);
          if (!res.ok) issues.push(`${fp}: ${res.errors.join("; ")}`);
        } catch (e) {
          issues.push(`${fp}: JSON parse error (${e.message})`);
        }
      }
      for (const fileName of CURATED_TEMPLATE_FILES) {
        const diskPath = path.join(templatesDir, fileName);
        if (!fs.existsSync(diskPath)) {
          issues.push(`Missing curated template file on disk: ${fileName}`);
          continue;
        }
        try {
          const diskObj = JSON.parse(fs.readFileSync(diskPath, "utf8"));
          const catObj = getTemplateById(fileName);
          if (!catObj || !deepEqualJson(diskObj, catObj)) {
            issues.push(`Curated template parity mismatch between disk and catalog: ${fileName}`);
          }
        } catch (e) {
          issues.push(`Curated template parity read error (${fileName}): ${e.message}`);
        }
      }
      const seenIds = new Set();
      const seenDataIds = new Set();
      const seenFiles = new Set();
      const seenNames = new Set();
      for (const { meta, data } of iterateAllTemplates()) {
        checkedTemplates++;
        if (meta.pipeline === "mc3d") checkedMc3dTemplates++;
        else checkedPixelTemplates++;
        if (seenIds.has(meta.id)) issues.push(`Duplicate template id: ${meta.id}`);
        seenIds.add(meta.id);
        if (seenDataIds.has(meta.dataId)) issues.push(`Duplicate template dataId: ${meta.dataId}`);
        seenDataIds.add(meta.dataId);
        if (seenFiles.has(meta.fileName)) issues.push(`Duplicate template fileName: ${meta.fileName}`);
        seenFiles.add(meta.fileName);
        if (seenNames.has(meta.name)) issues.push(`Duplicate template name: ${meta.name}`);
        seenNames.add(meta.name);
        const res = validateVfxFile(data, fileReg);
        if (!res.ok) issues.push(`template:${meta.id}: ${res.errors.join("; ")}`);
      }
      if (checkedTemplates < 2600) {
        issues.push(`Expected at least 2600 built-in templates, found ${checkedTemplates}`);
      }
      if (checkedPixelTemplates < 2200) {
        issues.push(`Expected at least 2200 built-in 2D pixel templates, found ${checkedPixelTemplates}`);
      }
      if (checkedMc3dTemplates < 400) {
        issues.push(`Expected at least 400 built-in MC3D templates, found ${checkedMc3dTemplates}`);
      }
    } else if (target) {
      checkedFiles = 1;
      if (target.startsWith("template:")) {
        const tplId = target.slice("template:".length).trim();
        const obj = getTemplateById(tplId);
        if (!obj) {
          issues.push(`${target}: template not found`);
        } else {
          const res = validateVfxFile(obj, fileReg);
          if (!res.ok) issues.push(`${target}: ${res.errors.join("; ")}`);
        }
      } else {
        const targetPath = path.resolve(target);
        if (!fs.existsSync(targetPath)) {
          issues.push(`${target}: file not found`);
        } else {
          try {
            const obj = JSON.parse(fs.readFileSync(targetPath, "utf8"));
            const res = validateVfxFile(obj, fileReg);
            if (!res.ok) issues.push(`${target}: ${res.errors.join("; ")}`);
          } catch (e) {
            issues.push(`${target}: JSON parse error (${e.message})`);
          }
        }
      }
    }

    console.log(JSON.stringify({
      ok: issues.length === 0,
      checkedTextures: reg.list("texture").length,
      checkedBodies: reg.list("body").length,
      checkedTraits: reg.list("trait").length,
      checkedElements: reg.list("element").length,
      checkedPalettes: reg.list("palette").length,
      checkedMcShaders: reg.list("mc_shader").length,
      checkedMcPostFx: reg.list("mc_postfx").length,
      checkedTemplates,
      checkedPixelTemplates,
      checkedMc3dTemplates,
      checkedVfxFiles: checkedFiles,
      audioParityChecked: true,
      issues
    }, null, 2));
    if (issues.length) process.exitCode = 1;
  } else if (cmd === "create") {
    const templateFlag = typeof flags.template === "string" ? flags.template.trim() : "";
    const preset = templateFlag ? "" : rest[1];
    const outFile = templateFlag ? (rest[1] || rest[2]) : rest[2];
    if ((!templateFlag && !preset) || !outFile) {
      console.error(COMMAND_HELP.create);
      process.exitCode = 1;
      return;
    }
    const outErr = validatePathArg(outFile, "Output path");
    if (outErr) {
      failJson(outErr);
      return;
    }
    const extraAssets = await loadOptionalGeneratedAssets();
    const reg = createRegistry(loadCatalogPalettes(sdkRoot), extraAssets);
    let file;
    if (templateFlag) {
      const base = getTemplateById(templateFlag);
      if (!base) {
        failJson(`Unknown built-in template "${templateFlag}"`);
        return;
      }
      file = structuredClone(base);
      if (typeof flags.name === "string" && flags.name.trim()) file.name = flags.name.trim();
      file.meta = { ...(file.meta || {}), source: "agent", updatedAt: new Date().toISOString() };
    } else {
      if (!PRESETS.includes(preset)) {
        failJson(`Invalid preset "${preset}". Expected one of: ${PRESETS.join(", ")}`);
        return;
      }
      file = createVfxFile(preset, { preset, name: typeof flags.name === "string" ? flags.name : "新建特效", source: "agent" });
    }
    const check = validateVfxFile(file, reg);
    if (!check.ok) {
      console.error(JSON.stringify({ ok: false, errors: check.errors }, null, 2));
      process.exitCode = 1;
      return;
    }
    try {
      const out = writeFileAtomic(path.resolve(outFile), JSON.stringify(file, null, 2) + "\n", "utf8");
      console.log(JSON.stringify({
        ok: true,
        path: out,
        name: file.name,
        ...(templateFlag ? { template: templateFlag } : { preset }),
        nodes: file.graph.nodes.length
      }, null, 2));
    } catch (err) {
      failJson(`Failed to write ${outFile}: ${err.message}`);
    }
  } else if (cmd === "render") {
    if (!rest[1] || !rest[2]) {
      console.error(COMMAND_HELP.render);
      process.exitCode = 1;
      return;
    }
    const srcErr = validatePathArg(rest[1], "Input path");
    if (srcErr) {
      failJson(srcErr);
      return;
    }
    const outErr = validatePathArg(rest[2], "Output directory");
    if (outErr) {
      failJson(outErr);
      return;
    }
    const prefix = typeof flags.prefix === "string" ? flags.prefix : "";
    if (prefix) {
      const prefixErr = validateSafeSegment(prefix, "prefix");
      if (prefixErr) {
        failJson(prefixErr);
        return;
      }
    }
    try {
      const fps = flags.fps !== undefined ? parseCliNumRange(flags.fps, "fps", 1, 120) : undefined;
      const scale = flags.scale !== undefined ? parseCliIntRange(flags.scale, "scale", 1, 4) : 1;
      const atlas = typeof flags.atlas === "string" ? flags.atlas : "";
      if (atlas) parseAtlasFormats(atlas);
      const renderSrc = rest[1].startsWith("template:") ? loadCliVfxInput(rest[1]) : rest[1];
      const result = renderToDir(renderSrc, rest[2], {
        prefix,
        gif: Boolean(flags.gif),
        apng: Boolean(flags.apng),
        atlas,
        trim: Boolean(flags.trim),
        fps,
        scale,
        customPalettes: loadCatalogPalettes(sdkRoot),
        extraAssets: await loadOptionalGeneratedAssets()
      });
      console.log(JSON.stringify(result, null, 2));
    } catch (err) {
      failJson(err.message);
    }
  } else if (cmd === "inspect") {
    const srcArg = rest[1];
    if (!srcArg) {
      console.error(COMMAND_HELP.inspect);
      process.exitCode = 1;
      return;
    }
    const srcErr = validatePathArg(srcArg, "Input path");
    if (srcErr) {
      failJson(srcErr);
      return;
    }
    try {
      const raw = loadCliVfxInput(srcArg);
      const { project, registry } = prepareProject(raw, {
        customPalettes: loadCatalogPalettes(sdkRoot),
        extraAssets: await loadOptionalGeneratedAssets()
      });
      const res = renderClip(project, registry);
      const audio = flags["no-audio"] ? null : bakeClipAudio(res, project, registry);
      const report = inspectVfxRender(res, {
        audio,
        project: { ...project, playback: raw.playback || null },
        registry,
        perFrame: Boolean(flags["per-frame"])
      });
      console.log(JSON.stringify(report, null, 2));
      if (!report.ok) process.exitCode = 1;
    } catch (err) {
      failJson(err.message);
    }
  } else if (cmd === "remix") {
    const srcArg = rest[1];
    const outDirArg = rest[2];
    const toStdout = Boolean(flags.stdout);
    if (!srcArg || (!outDirArg && !toStdout)) {
      console.error(COMMAND_HELP.remix);
      process.exitCode = 1;
      return;
    }
    const srcErr = validatePathArg(srcArg, "Input path");
    if (srcErr) {
      failJson(srcErr);
      return;
    }
    if (outDirArg) {
      const outErr = validatePathArg(outDirArg, "Output directory");
      if (outErr) {
        failJson(outErr);
        return;
      }
    }
    const prefix = typeof flags.prefix === "string" ? flags.prefix : "";
    if (prefix) {
      const prefixErr = validateSafeSegment(prefix, "prefix");
      if (prefixErr) {
        failJson(prefixErr);
        return;
      }
    }
    try {
      const count = flags.count !== undefined ? parseCliIntRange(flags.count, "count", 1, 24) : 6;
      const seed = flags.seed !== undefined ? parseCliIntRange(flags.seed, "seed", -2147483648, 2147483647) : 1337;
      const hueShift = flags["hue-shift"] !== undefined ? parseCliNumRange(flags["hue-shift"], "hue-shift", -180, 180) : 0;
      const palettes = flags.palettes !== undefined ? parseCliCsv(flags.palettes, "palettes") : null;
      const elements = flags.elements !== undefined ? parseCliCsv(flags.elements, "elements") : null;
      const traits = flags.traits !== undefined ? parseCliCsv(flags.traits, "traits") : null;
      const raw = loadCliVfxInput(srcArg);
      const customPalettes = loadCatalogPalettes(sdkRoot);
      const extraAssets = await loadOptionalGeneratedAssets();
      const reg = createRegistry(
        [...(Array.isArray(raw.customPalettes) ? raw.customPalettes : []), ...customPalettes],
        extraAssets
      );
      const check = validateVfxFile(raw, reg);
      if (!check.ok) {
        failJson(`Invalid VFX file: ${check.errors.join("; ")}`);
        return;
      }
      const remixed = remixVfxFile(raw, reg, {
        count,
        seed,
        palettes,
        elements,
        traits,
        varySeed: !flags["no-vary-seed"],
        varyPalette: !flags["no-vary-palette"],
        varyElement: Boolean(flags["vary-element"] || (elements && elements.length > 0)),
        varyTrait: Boolean(flags["vary-trait"] || (traits && traits.length > 0)),
        varySymmetry: Boolean(flags["vary-symmetry"]),
        varyTiming: Boolean(flags["vary-timing"]),
        hueShift
      });
      const writtenFiles = [];
      let absOut = null;
      if (outDirArg) {
        absOut = validateSafeDir(outDirArg, { label: "outDir" });
        fs.mkdirSync(absOut, { recursive: true });
        for (let i = 0; i < remixed.variants.length; i++) {
          const v = remixed.variants[i];
          const safeId = String(v.file?.id || `variant_${i + 1}`)
            .replace(/[^a-zA-Z0-9_-]+/g, "_")
            .replace(/^_+|_+$/g, "") || `variant_${i + 1}`;
          const fname = `${prefix ? `${prefix}_` : ""}${safeId}.vfx.json`;
          const fp = assertPathWithinRoot(absOut, path.join(absOut, fname));
          writeFileAtomic(fp, JSON.stringify(v.file, null, 2) + "\n", "utf8");
          writtenFiles.push(fp);
        }
      }
      if (toStdout) {
        console.log(JSON.stringify({
          ...remixed,
          ...(absOut ? { outDir: absOut, files: writtenFiles } : {})
        }, null, 2));
      } else {
        console.log(JSON.stringify({
          ok: remixed.ok,
          sourceId: remixed.sourceId,
          seed: remixed.seed,
          count: remixed.count,
          outDir: absOut,
          files: writtenFiles,
          variants: remixed.variants.map((v, idx) => ({
            index: v.index,
            id: v.file.id,
            name: v.file.name,
            label: v.label,
            seed: v.seed,
            changes: v.changes,
            valid: v.valid,
            path: writtenFiles[idx]
          }))
        }, null, 2));
      }
      if (!remixed.ok) process.exitCode = 1;
    } catch (err) {
      failJson(err.message);
    }
  } else if (cmd === "batch") {
    const srcArg = rest[1];
    const outArg = rest[2];
    if (!srcArg || !outArg) {
      console.error(COMMAND_HELP.batch);
      process.exitCode = 1;
      return;
    }
    const srcErr = validatePathArg(srcArg, "Input path");
    if (srcErr) {
      failJson(srcErr);
      return;
    }
    const outErr = validatePathArg(outArg, "Output directory");
    if (outErr) {
      failJson(outErr);
      return;
    }
    const prefix = typeof flags.prefix === "string" ? flags.prefix : "";
    if (prefix) {
      const prefixErr = validateSafeSegment(prefix, "prefix");
      if (prefixErr) {
        failJson(prefixErr);
        return;
      }
    }
    try {
      const palettes = flags.palettes !== undefined ? parseCliCsv(flags.palettes, "palettes") : null;
      const elements = flags.elements !== undefined ? parseCliCsv(flags.elements, "elements") : null;
      const seeds = flags.seeds !== undefined ? parseCliCsvInts(flags.seeds, "seeds") : null;
      const fps = flags.fps !== undefined ? parseCliNumRange(flags.fps, "fps", 1, 120) : undefined;
      const scale = flags.scale !== undefined ? parseCliIntRange(flags.scale, "scale", 1, 4) : 1;
      const maxItems = flags.max !== undefined ? parseCliIntRange(flags.max, "max", 1, 64) : 64;
      const atlas = typeof flags.atlas === "string" ? flags.atlas : "";
      if (atlas) parseAtlasFormats(atlas);
      const batchInputs = srcArg.startsWith("template:") ? loadCliVfxInput(srcArg) : srcArg;
      const result = batchRenderMatrix({
        inputs: batchInputs,
        palettes,
        elements,
        seeds,
        outDir: outArg,
        prefix,
        contactSheet: !flags["no-contact"],
        scale,
        gif: Boolean(flags.gif),
        apng: Boolean(flags.apng),
        atlas,
        trim: Boolean(flags.trim),
        fps,
        inspect: Boolean(flags.inspect),
        maxItems,
        customPalettes: loadCatalogPalettes(sdkRoot),
        extraAssets: await loadOptionalGeneratedAssets()
      });
      console.log(JSON.stringify(result, null, 2));
    } catch (err) {
      failJson(err.message);
    }
  } else if (cmd === "mc") {
    const srcArg = rest[1];
    const outArg = rest[2];
    const packArg = typeof flags.pack === "string" ? flags.pack : "";
    if (!srcArg || (!outArg && !packArg)) {
      console.error(COMMAND_HELP.mc);
      process.exitCode = 1;
      return;
    }
    const srcPathErr = validatePathArg(srcArg, "Input path");
    if (srcPathErr) {
      failJson(srcPathErr);
      return;
    }
    const rootRaw = packArg || outArg;
    const outPathErr = validatePathArg(rootRaw, packArg ? "Option --pack" : "Output directory");
    if (outPathErr) {
      failJson(outPathErr);
      return;
    }
    const nsRes = sanitizeMcIdentifier(flags.ns ?? "pixel", "ns");
    if (!nsRes.ok) {
      failJson(nsRes.error);
      return;
    }
    let customName = null;
    if (flags.name !== undefined) {
      const nameRes = sanitizeMcIdentifier(flags.name, "name");
      if (!nameRes.ok) {
        failJson(nameRes.error);
        return;
      }
      customName = nameRes.value;
    }
    let frameSize = 64;
    if (flags.frame !== undefined) {
      const text = String(flags.frame).trim();
      const parsed = /^\d+$/.test(text) ? Number.parseInt(text, 10) : NaN;
      if (!Number.isInteger(parsed) || parsed < 8 || parsed > 128) {
        failJson(`Invalid --frame "${flags.frame}". Expected an integer between 8 and 128`);
        return;
      }
      frameSize = parsed;
    }
    let size = 1.0;
    if (flags.size !== undefined) {
      const parsed = Number(flags.size);
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 64) {
        failJson(`Invalid --size "${flags.size}". Expected a finite number between 0 and 64`);
        return;
      }
      size = parsed;
    }
    let fps = 0;
    if (flags.fps !== undefined) {
      const text = String(flags.fps).trim();
      const parsed = /^\d+$/.test(text) ? Number.parseInt(text, 10) : NaN;
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 120) {
        failJson(`Invalid --fps "${flags.fps}". Expected an integer between 1 and 120`);
        return;
      }
      fps = parsed;
    }
    const material = flags.material !== undefined ? String(flags.material).trim() : "particles_alpha";
    if (!VALID_MATERIAL_RE.test(material)) {
      failJson(`Invalid --material "${flags.material}". Expected 1-64 characters matching /^[A-Za-z0-9_.-]+$/`);
      return;
    }
    const anchor = flags.anchor !== undefined ? String(flags.anchor).trim() : "auto";
    if (!MC_ANCHOR_MODES.includes(anchor)) {
      failJson(`Invalid --anchor "${flags.anchor}". Expected one of: ${MC_ANCHOR_MODES.join(", ")}`);
      return;
    }
    const maxFrameMode = flags["max-frame"] !== undefined ? String(flags["max-frame"]).trim() : "count";
    if (!MC_MAX_FRAME_MODES.includes(maxFrameMode)) {
      failJson(`Invalid --max-frame "${flags["max-frame"]}". Expected one of: ${MC_MAX_FRAME_MODES.join(", ")}`);
      return;
    }

    const srcAbs = path.resolve(srcArg);
    let stat;
    try {
      stat = fs.statSync(srcAbs);
    } catch (err) {
      failJson(`Failed to access "${srcArg}": ${err.message}`);
      return;
    }
    const files = stat.isDirectory() ? collectVfxFiles(srcAbs) : [srcAbs];
    if (!files.length) {
      failJson(`No .vfx.json found under ${srcAbs}`);
      return;
    }
    if (files.length > 1 && customName) {
      failJson("Option --name cannot be used when exporting multiple .vfx.json files");
      return;
    }

    const root = path.resolve(rootRaw);
    const customPalettes = loadCatalogPalettes(sdkRoot);
    const extraAssets = await loadOptionalGeneratedAssets();
    const opts = {
      ns: nsRes.value,
      name: customName,
      frameSize,
      size,
      fps,
      material,
      anchor,
      maxFrameMode,
      split: Boolean(flags.split)
    };

    const results = [];
    const failed = [];
    for (const f of files) {
      try {
        results.push(convertVfxToMc({ srcFile: f, root, opts, customPalettes, extraAssets }));
      } catch (err) {
        failed.push({ file: f, error: err.message });
      }
    }

    try {
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, "mc-manifest.json"), JSON.stringify({
        generatedBy: "anormal-vfx-pix/vfx.mjs mc",
        namespace: opts.ns,
        packRoot: root,
        converted: results,
        failed
      }, null, 2) + "\n", "utf8");
    } catch (err) {
      failJson(`Failed to write mc-manifest.json: ${err.message}`);
      return;
    }

    console.log(JSON.stringify({
      ok: failed.length === 0,
      packRoot: root,
      namespace: opts.ns,
      converted: results.length,
      failed,
      items: results.map(x => ({
        id: x.particleId,
        tex: `${x.texture} (${x.textureSize[0]}x${x.textureSize[1]}, ${x.frameCount}f @ ${x.fps}fps)`,
        sound: x.soundKey
      })),
      spawnHint: results.map(x => `/particle ${x.particleId}`)
    }, null, 2));
    if (failed.length) process.exitCode = 1;
  } else if (cmd === "mc3d") {
    const srcArg = rest[1];
    const outArg = rest[2];
    if (!srcArg || !outArg) {
      console.error(COMMAND_HELP.mc3d);
      process.exitCode = 1;
      return;
    }
    const srcPathErr = validatePathArg(srcArg, "Input path");
    if (srcPathErr) {
      failJson(srcPathErr);
      return;
    }
    const outPathErr = validatePathArg(outArg, "Output directory");
    if (outPathErr) {
      failJson(outPathErr);
      return;
    }
    const nsRes = sanitizeMcIdentifier(flags.ns ?? "pixvfx", "ns");
    if (!nsRes.ok) {
      failJson(nsRes.error);
      return;
    }
    const srcAbs = path.resolve(srcArg);
    let stat;
    try {
      stat = fs.statSync(srcAbs);
    } catch (err) {
      failJson(`Failed to access "${srcArg}": ${err.message}`);
      return;
    }
    const files = stat.isDirectory() ? collectVfxFiles(srcAbs) : [srcAbs];
    if (!files.length) {
      failJson(`No .vfx.json found under ${srcAbs}`);
      return;
    }
    const fileObjs = [];
    for (const fp of files) {
      try {
        fileObjs.push(JSON.parse(fs.readFileSync(fp, "utf8")));
      } catch (err) {
        failJson(`Failed to parse "${fp}": ${err.message}`);
        return;
      }
    }
    let exportVfxToMc3d;
    try {
      exportVfxToMc3d = await loadMc3dExporter();
    } catch (err) {
      failJson(err.message);
      return;
    }
    try {
      const extraAssets = await loadOptionalGeneratedAssets();
      const inlinePalettes = fileObjs.flatMap(f => (Array.isArray(f?.customPalettes) ? f.customPalettes : []));
      const reg = createRegistry([...inlinePalettes, ...loadCatalogPalettes(sdkRoot)], extraAssets);
      for (let i = 0; i < fileObjs.length; i++) {
        const check = validateVfxFile(fileObjs[i], reg);
        if (!check.ok) {
          failJson(`Invalid VFX file "${files[i]}": ${check.errors.join("; ")}`);
          return;
        }
      }
      const res = exportVfxToMc3d(fileObjs, reg, {
        outDir: path.resolve(outArg),
        namespace: nsRes.value,
        includeManifests: !flags["no-manifest"]
      });
      console.log(JSON.stringify({
        ok: res.ok,
        outDir: res.outDir,
        namespace: res.namespace,
        pkgName: res.pkgName,
        effectCount: res.effects.length,
        manifestPath: res.manifestPath,
        validation: res.validation,
        effects: res.effects.map(e => ({
          slug: e.slug,
          entityId: e.entityId,
          shaderKind: e.shaderKind,
          meshMode: e.meshMode,
          postName: e.postName,
          soundName: e.soundName
        }))
      }, null, 2));
      if (!res.ok) process.exitCode = 1;
    } catch (err) {
      failJson(err.message);
    }
  } else if (cmd === "check") {
    const kind = rest[1];
    const file = rest[2];
    if (!kind || !file) {
      console.error(COMMAND_HELP.check);
      process.exitCode = 1;
      return;
    }
    if (!CHECK_KINDS.includes(kind)) {
      failJson(`Invalid asset kind "${kind}". Expected one of: ${CHECK_KINDS.join(", ")}`);
      return;
    }
    let code;
    try {
      code = fs.readFileSync(path.resolve(file), "utf8");
    } catch (err) {
      failJson(`Failed to read ${file}: ${err.message}`);
      return;
    }
    const { checkAsset } = await loadStudioAgent();
    const result = await checkAsset({
      kind,
      code,
      customAudio: Boolean(flags.audio)
    });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } else if (cmd === "generate") {
    const kind = rest[1];
    const prompt = rest[2];
    if (!kind || !prompt) {
      console.error(COMMAND_HELP.generate);
      process.exitCode = 1;
      return;
    }
    if (!GENERATE_KINDS.includes(kind)) {
      failJson(`Invalid generate kind "${kind}". Expected one of: ${GENERATE_KINDS.join(", ")}`);
      return;
    }
    if (flags.mode !== undefined && flags.mode !== "fast" && flags.mode !== "deep") {
      failJson(`Invalid --mode "${flags.mode}". Expected "fast" or "deep"`);
      return;
    }
    if (flags.out !== undefined) {
      const outErr = validatePathArg(flags.out, "Option --out");
      if (outErr) {
        failJson(outErr);
        return;
      }
    }
    let sketchContext = null;
    if (typeof flags.sketch === "string") {
      const sketchErr = validatePathArg(flags.sketch, "Option --sketch");
      if (sketchErr) {
        failJson(sketchErr);
        return;
      }
      try {
        sketchContext = JSON.parse(fs.readFileSync(path.resolve(flags.sketch), "utf8"));
      } catch (err) {
        failJson(`Failed to load sketch file "${flags.sketch}": ${err.message}`);
        return;
      }
    }
    const { generateAsset, getGeneratedModuleSource } = await loadStudioAgent();
    try {
      const result = await generateAsset({
        targetKind: kind,
        prompt,
        mode: flags.mode === "deep" ? "deep" : "fast",
        customAudio: Boolean(flags.audio),
        sketchContext,
        regenerateWithSketch: Boolean(flags.regenerate),
        editAsset: typeof flags["edit-id"] === "string"
          ? { kind: typeof flags["edit-kind"] === "string" ? flags["edit-kind"] : kind, id: flags["edit-id"] }
          : null
      });
      if (result.ok && typeof flags.out === "string") {
        const out = path.resolve(flags.out);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        if (result.isJson) {
          fs.writeFileSync(out, JSON.stringify(result.data, null, 2) + "\n", "utf8");
          result.exportedTo = out;
        } else {
          const src = getGeneratedModuleSource(result.entry.kind, result.entry.id);
          if (src) {
            fs.writeFileSync(out, src, "utf8");
            result.exportedTo = out;
          }
        }
      }
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exitCode = 1;
    } catch (err) {
      failJson(err.message);
    }
  } else if (cmd === "palette") {
    const action = rest[1];
    const providedFlags = Object.keys(flags).filter(k => k !== "help");
    const PALETTE_LIST_FLAGS = new Set(["q", "family", "curated", "offset", "limit", "all"]);
    const PALETTE_DERIVE_FLAGS = new Set(["id", "name", "description", "colors", "hue", "sat", "temp", "contrast", "light-shift", "invert", "no-monotonic", "preset", "out", "install"]);
    if (action === "list") {
      const badListFlag = providedFlags.find(k => !PALETTE_LIST_FLAGS.has(k));
      if (badListFlag) {
        failJson(`Option --${badListFlag} is only supported by 'palette derive', not 'palette list'`);
        return;
      }
      try {
        const reg = createRegistry(loadCatalogPalettes(sdkRoot));
        const palStats = reg.getStats().byType.palette;
        const formatPaletteItem = p => ({
          id: p.id,
          name: p.name,
          colors: p.palette || p.colors,
          custom: Boolean(p.custom),
          family: p.family,
          curated: Boolean(p.curated)
        });
        const q = typeof flags.q === "string" ? flags.q.trim() : "";
        const family = typeof flags.family === "string" ? flags.family.trim() : "";
        const curated = Boolean(flags.curated);
        const hasOffset = flags.offset !== undefined;
        const hasLimit = flags.limit !== undefined;
        const hasQuery = Boolean(q || family || curated || hasOffset || hasLimit);
        if (hasQuery) {
          const offset = hasOffset ? parseCliIntRange(flags.offset, "offset", 0, 1000000) : 0;
          const limit = hasLimit ? parseCliIntRange(flags.limit, "limit", 0, 5000) : (flags.all ? 5000 : 50);
          const page = queryCliAssets(reg, "palette", {
            q,
            family,
            curated,
            offset,
            limit,
            formatItem: formatPaletteItem
          });
          console.log(JSON.stringify({
            ok: true,
            count: page.items.length,
            total: palStats.total,
            curated: palStats.curated,
            filtered: page.filtered,
            offset: page.offset,
            limit: page.limit,
            hasMore: page.hasMore,
            facets: page.facets,
            presets: Object.keys(PALETTE_DERIVE_PRESETS),
            palettes: page.items
          }, null, 2));
        } else if (flags.all) {
          const palettes = reg.list("palette").map(formatPaletteItem);
          console.log(JSON.stringify({
            ok: true,
            count: palettes.length,
            total: palStats.total,
            curated: palStats.curated,
            filtered: palettes.length,
            offset: 0,
            limit: palettes.length,
            hasMore: false,
            presets: Object.keys(PALETTE_DERIVE_PRESETS),
            palettes
          }, null, 2));
        } else {
          const palettes = mergeCuratedAndCustomCli(reg, "palette").map(formatPaletteItem);
          console.log(JSON.stringify({
            ok: true,
            count: palettes.length,
            total: palStats.total,
            curated: palStats.curated,
            filtered: palettes.length,
            offset: 0,
            limit: palettes.length,
            hasMore: palettes.length < palStats.total,
            presets: Object.keys(PALETTE_DERIVE_PRESETS),
            palettes
          }, null, 2));
        }
      } catch (err) {
        failJson(err.message);
      }
    } else if (action === "derive") {
      const badDeriveFlag = providedFlags.find(k => !PALETTE_DERIVE_FLAGS.has(k));
      if (badDeriveFlag) {
        failJson(`Option --${badDeriveFlag} is only supported by 'palette list', not 'palette derive'`);
        return;
      }
      const baseId = rest[2] || "";
      const hasColorsFlag = flags.colors !== undefined;
      if ((!baseId && !hasColorsFlag) || (baseId && hasColorsFlag)) {
        if (baseId && hasColorsFlag) {
          failJson("Provide either <baseId> or --colors, not both");
        } else {
          console.error(COMMAND_HELP.palette);
          process.exitCode = 1;
        }
        return;
      }
      try {
        const reg = createRegistry(loadCatalogPalettes(sdkRoot));
        let baseObj = null;
        if (hasColorsFlag) {
          const parsedColors = parseCliCsv(flags.colors, "colors");
          if (parsedColors.length !== 7 || !parsedColors.every(c => HEX_COLOR_RE.test(c))) {
            failJson("Option --colors must be 7 comma-separated #rrggbb hex colors");
            return;
          }
          baseObj = parsedColors;
        } else {
          baseObj = reg.get("palette", baseId);
          if (!baseObj) {
            failJson(`Unknown base palette "${baseId}". Run \`vfx palette list\` to inspect available palettes`);
            return;
          }
        }
        if (flags.preset !== undefined && !Object.prototype.hasOwnProperty.call(PALETTE_DERIVE_PRESETS, flags.preset)) {
          failJson(`Unknown --preset "${flags.preset}". Expected one of: ${Object.keys(PALETTE_DERIVE_PRESETS).join(", ")}`);
          return;
        }
        if (flags.id !== undefined && !VALID_ID_RE.test(String(flags.id))) {
          failJson('Invalid --id: must be a 1-64 char string matching /^[a-z0-9_-]+$/i');
          return;
        }
        if (flags.out !== undefined) {
          const outErr = validatePathArg(flags.out, "Option --out");
          if (outErr) {
            failJson(outErr);
            return;
          }
        }
        const hueShift = flags.hue !== undefined ? parseCliNumRange(flags.hue, "hue", -360, 360) : 0;
        const saturation = flags.sat !== undefined ? parseCliNumRange(flags.sat, "sat", 0, 4) : 1;
        const temperature = flags.temp !== undefined ? parseCliNumRange(flags.temp, "temp", -1, 1) : 0;
        const contrast = flags.contrast !== undefined ? parseCliNumRange(flags.contrast, "contrast", 0.1, 4) : 1;
        const lightShift = flags["light-shift"] !== undefined ? parseCliNumRange(flags["light-shift"], "light-shift", -1, 1) : 0;
        const derived = buildDerivedPalette(
          baseObj,
          {
            preset: typeof flags.preset === "string" ? flags.preset : undefined,
            hueShift,
            saturation,
            temperature,
            contrast,
            lightShift,
            invert: Boolean(flags.invert),
            monotonic: !flags["no-monotonic"]
          },
          {
            id: typeof flags.id === "string" ? flags.id : undefined,
            name: typeof flags.name === "string" ? flags.name : undefined,
            description: typeof flags.description === "string" ? flags.description : undefined
          }
        );
        const paletteOut = {
          id: derived.id,
          name: derived.name,
          description: derived.description,
          colors: derived.colors
        };
        let writtenTo = null;
        if (typeof flags.out === "string") {
          writtenTo = writeFileAtomic(path.resolve(flags.out), JSON.stringify(paletteOut, null, 2) + "\n", "utf8");
        }
        let installed = false;
        if (flags.install) {
          const { installPalette } = await loadStudioAgent();
          const res = installPalette(paletteOut);
          if (!res.ok) {
            failJson(res.error || "Failed to install derived palette");
            return;
          }
          installed = true;
        }
        console.log(JSON.stringify({
          ok: true,
          baseId: baseId || null,
          palette: paletteOut,
          ...(writtenTo ? { writtenTo } : {}),
          ...(installed ? { installed: true } : {})
        }, null, 2));
      } catch (err) {
        failJson(err.message);
      }
    } else if (action === "install") {
      if (providedFlags.length > 0) {
        failJson(`'palette install' does not accept --${providedFlags[0]}`);
        return;
      }
      const file = rest[2];
      if (!file) {
        console.error(COMMAND_HELP.palette);
        process.exitCode = 1;
        return;
      }
      let payload;
      try {
        payload = JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
      } catch (err) {
        failJson(`Failed to read palette file "${file}": ${err.message}`);
        return;
      }
      const { installPalette } = await loadStudioAgent();
      const result = installPalette(payload);
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exitCode = 1;
    } else {
      console.error(COMMAND_HELP.palette);
      process.exitCode = 1;
      return;
    }
  } else if (cmd === "preview") {
    let port;
    try {
      port = resolvePreviewPort(rest[1]);
    } catch (err) {
      failJson(err.message);
      return;
    }
    const server = createPreviewServer(sdkRoot);
    server.on("error", err => {
      failJson(`Preview server failed on 127.0.0.1:${port}: ${err.message}`);
    });
    const shutdown = () => {
      server.close(() => process.exit(0));
      server.closeAllConnections?.();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    server.listen(port, "127.0.0.1", () => {
      const boundPort = server.address()?.port ?? port;
      console.log(`VFX SDK Previewer running at: http://127.0.0.1:${boundPort}/preview/viewer.html`);
    });
  } else if (cmd === "mcp") {
    try {
      const { startMcpServer } = await import("../../agent/mcp.mjs");
      const srv = startMcpServer();
      const shutdown = () => {
        srv.close();
        process.stdin.pause();
        process.exit(0);
      };
      process.once("SIGTERM", shutdown);
      process.once("SIGINT", shutdown);
    } catch (err) {
      console.error(`MCP server requires the full repository checkout (vfx-studio/agent): ${err.message}`);
      process.exitCode = 1;
    }
  } else if (!cmd) {
    console.log(USAGE);
  } else {
    console.error(`Unknown command: ${cmd}\n\n${USAGE}`);
    process.exitCode = 1;
  }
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
  await runCli(process.argv.slice(2));
}
