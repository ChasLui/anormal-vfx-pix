#!/usr/bin/env node
/**
 * VFX Studio SDK Executable CLI (Zero External Dependencies · Node 20+/24+)
 * Commands:
 *   vfx doctor [--fix] [--install-cli=claude|codex|gemini] [--port=<p>] [--json]
 *                                                                   — Check environment & auto-install adapters
 *   vfx setup [--install-cli=claude|codex|gemini]                   — Alias for `doctor --fix`
 *   vfx list                                                        — List registered assets, node types, and templates (JSON)
 *   vfx validate [file.vfx.json | --all]                            — Verify SDK audio-visual parity & .vfx.json files
 *   vfx create <preset> <out.vfx.json> [--name=<name>]              — Scaffold a valid vfx-file/1 graph
 *   vfx render <file.vfx.json|proj.json> <outDir> [--prefix=<p>]    — Headless render to PNG sheets + WAV + meta.json
 *   vfx check <kind> <asset.js> [--audio]                           — Static safety scan + permissioned child sandbox (Worker fallback)
 *   vfx generate <kind> "<prompt>" [--mode=fast|deep] [--audio] [--out=<file>] [--sketch=<req.json>] [--edit-kind=<k> --edit-id=<id>] [--regenerate]
 *                                                                   — Text-to-VFX through the configured AI channel
 *   vfx palette install <palette.json>                              — Install a 7-step palette into projects/.catalog.json
 *   vfx preview [port]                                              — Built-in zero-dependency loopback live preview server
 *   vfx mcp                                                         — Start the MCP stdio server (agent tool surface)
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRegistry } from "../assets/registry.js";
import { PIXEL_NODE_TYPES } from "../core/categories.js";
import { createVfxFile, validateVfxFile } from "../core/vfx-file.js";
import { MATERIALS } from "../audio/clip-audio.js";
import { TRAIT_AUDIO_FX } from "../audio/trait_fx.js";
import { getElementKit } from "../audio/element_kits.js";
import { renderToDir } from "../node/render.mjs";
import { runDoctor } from "./doctor.mjs";

const PRESETS = ["curve", "blank", "projectile", "beam", "emitter", "status", "body", "impact", "aoe"];
const CHECK_KINDS = ["texture", "body", "trait", "element"];
const GENERATE_KINDS = ["body", "texture", "trait", "element", "palette"];
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const VALID_ID_RE = /^[a-z0-9_-]{1,64}$/i;

const USAGE = [
  "VFX Studio SDK CLI",
  "  doctor [--fix] [--install-cli=claude|codex|gemini] [--port=<p>] [--json]",
  "  setup [--install-cli=claude|codex|gemini] [--port=<p>] [--json]",
  "  list",
  "  validate [file.vfx.json | --all]",
  "  create <preset> <out.vfx.json> [--name=<name>]",
  "  render <file.vfx.json|proj.json> <outDir> [--prefix=<p>]",
  "  check <texture|body|trait|element> <asset.js> [--audio]",
  "  generate <body|texture|trait|element|palette> \"<prompt>\" [--mode=fast|deep] [--audio] [--out=<file>] [--sketch=<req.json>] [--edit-kind=<k> --edit-id=<id>] [--regenerate]",
  "  palette install <palette.json>",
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
    "Usage: vfx list",
    "Prints registered node types, textures, bodies, traits, elements, palettes, and templates as JSON."
  ].join("\n"),
  validate: [
    "VFX Studio SDK CLI — validate",
    "Usage: vfx validate [file.vfx.json | --all]",
    "Options:",
    "  --all                        Validate SDK parity plus all templates and projects/*.vfx.json"
  ].join("\n"),
  create: [
    "VFX Studio SDK CLI — create",
    "Usage: vfx create <preset> <out.vfx.json> [--name=<name>]",
    `Presets: ${PRESETS.join(" | ")}`,
    "Options:",
    "  --name=<name>                Display name for the generated vfx-file/1 graph"
  ].join("\n"),
  render: [
    "VFX Studio SDK CLI — render",
    "Usage: vfx render <file.vfx.json|project.json> <outDir> [--prefix=<p>]",
    "Options:",
    "  --prefix=<name>              Output filename prefix (no path separators)"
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
    "Usage: vfx palette install <palette.json>",
    "Installs a 7-step hex color palette into projects/.catalog.json."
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
  list: new Set(),
  validate: new Set(["all"]),
  create: new Set(["name"]),
  render: new Set(["prefix"]),
  check: new Set(["audio"]),
  generate: new Set(["mode", "audio", "out", "sketch", "edit-kind", "edit-id", "regenerate"]),
  palette: new Set(),
  preview: new Set(),
  mcp: new Set(),
  help: new Set()
};
const VALUE_FLAGS = new Set(["name", "prefix", "mode", "out", "sketch", "edit-kind", "edit-id", "install-cli", "port"]);
const BOOLEAN_FLAGS = new Set(["all", "audio", "fix", "json", "install", "regenerate", "y", "help"]);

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
        } else if (i + 1 < args.length && !args[i + 1].startsWith("-")) {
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
    console.error("Standalone SDK bundles support: list / validate / create / render / preview.");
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

// @section load_catalog_palettes | 严格校验并加载项目目录中的自定义七阶色板
export function loadCatalogPalettes(sdkRoot) {
  const catalogPath = path.join(sdkRoot, "..", "projects", ".catalog.json");
  if (!fs.existsSync(catalogPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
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

// @section print_help | 输出顶层或指定子命令的帮助说明
function printHelp(cmd) {
  if (cmd && Object.prototype.hasOwnProperty.call(COMMAND_HELP, cmd)) {
    console.log(COMMAND_HELP[cmd]);
  } else {
    console.log(USAGE);
  }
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
    const extraAssets = await loadOptionalGeneratedAssets();
    const reg = createRegistry(loadCatalogPalettes(sdkRoot), extraAssets);
    const templatesDir = path.join(sdkRoot, "templates");
    console.log(JSON.stringify({
      nodeTypes: [...PIXEL_NODE_TYPES],
      textures: reg.list("texture").map(x => ({ id: x.id, name: x.name, material: x.audio?.material, ...(x.aiGenerated ? { aiGenerated: true } : {}) })),
      bodies: reg.list("body").map(x => ({ id: x.id, name: x.name, archetype: x.archetype, durationSec: x.durationSec, ...(x.aiGenerated ? { aiGenerated: true } : {}) })),
      traits: reg.list("trait").map(x => ({ id: x.id, name: x.name, stage: x.stage, ...(x.aiGenerated ? { aiGenerated: true } : {}) })),
      elements: reg.list("element").map(x => ({ id: x.id, name: x.name, motion: x.motion, ...(x.aiGenerated ? { aiGenerated: true } : {}) })),
      palettes: reg.list("palette").map(x => ({ id: x.id, name: x.name, custom: Boolean(x.custom) })),
      templates: fs.existsSync(templatesDir)
        ? fs.readdirSync(templatesDir).filter(f => f.endsWith(".vfx.json")).sort()
        : []
    }, null, 2));
  } else if (cmd === "validate") {
    const customPalettes = loadCatalogPalettes(sdkRoot);
    const reg = createRegistry(customPalettes);
    const extraAssets = await loadOptionalGeneratedAssets();
    const fileReg = extraAssets.length ? createRegistry(customPalettes, extraAssets) : reg;
    const target = rest[1];
    const issues = [];
    const bodyIds = reg.list("body").map(b => b.id);
    const texIds = reg.list("texture").map(t => t.id);
    const traitDir = path.join(sdkRoot, "assets", "traits");
    for (const file of fs.readdirSync(traitDir).filter(f => f.endsWith(".js"))) {
      const src = fs.readFileSync(path.join(traitDir, file), "utf8");
      for (const bid of [...bodyIds, ...texIds]) {
        if (src.includes(`"${bid}"`) || src.includes(`'${bid}'`)) issues.push(`Trait ${file} references asset ID ${bid}`);
      }
      if (src.includes("Math.random")) issues.push(`Trait ${file} uses non-deterministic Math.random`);
    }
    const lum = hex => {
      const h = hex.replace("#", "");
      return 0.2126 * parseInt(h.slice(0, 2), 16) + 0.7152 * parseInt(h.slice(2, 4), 16) + 0.0722 * parseInt(h.slice(4, 6), 16);
    };
    for (const el of reg.list("element")) {
      const ls = el.palette.map(lum);
      for (let i = 1; i < ls.length; i++) if (ls[i] < ls[i - 1] - 2) issues.push(`Element ${el.id} ramp not monotonic at index ${i}`);
      const kit = getElementKit(el.audioKit || el.id);
      if (!kit || typeof kit.colorAudio !== "function" || !kit.loopL?.length || !kit.hits?.length) {
        issues.push(`Element ${el.id} missing complete acoustic kit in sdk/audio/element_kits.js`);
      }
    }
    for (const tr of reg.list("trait")) {
      const fx = TRAIT_AUDIO_FX[tr.id];
      if (!fx || typeof fx.apply !== "function") issues.push(`Trait ${tr.id} missing DSP processor in sdk/audio/trait_fx.js`);
    }
    for (const tex of reg.list("texture")) {
      const mat = tex.audio?.material;
      if (!mat || !MATERIALS[mat]) issues.push(`Texture ${tex.id} references unknown audio material "${mat}"`);
    }
    for (const bd of reg.list("body")) {
      const mat = bd.audio?.material;
      if (!mat || !MATERIALS[mat]) issues.push(`Body ${bd.id} references unknown audio material "${mat}"`);
    }

    let checkedFiles = 0;
    if (flags.all) {
      const targets = [
        ...collectVfxFiles(path.join(sdkRoot, "templates")),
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
    } else if (target) {
      checkedFiles = 1;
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

    console.log(JSON.stringify({
      ok: issues.length === 0,
      checkedTextures: reg.list("texture").length,
      checkedBodies: reg.list("body").length,
      checkedTraits: reg.list("trait").length,
      checkedElements: reg.list("element").length,
      checkedVfxFiles: checkedFiles,
      audioParityChecked: true,
      issues
    }, null, 2));
    if (issues.length) process.exitCode = 1;
  } else if (cmd === "create") {
    const preset = rest[1];
    const outFile = rest[2];
    if (!preset || !outFile) {
      console.error(COMMAND_HELP.create);
      process.exitCode = 1;
      return;
    }
    if (!PRESETS.includes(preset)) {
      failJson(`Invalid preset "${preset}". Expected one of: ${PRESETS.join(", ")}`);
      return;
    }
    const reg = createRegistry(loadCatalogPalettes(sdkRoot));
    const file = createVfxFile(preset, { preset, name: typeof flags.name === "string" ? flags.name : "新建特效", source: "agent" });
    const check = validateVfxFile(file, reg);
    if (!check.ok) {
      console.error(JSON.stringify({ ok: false, errors: check.errors }, null, 2));
      process.exitCode = 1;
      return;
    }
    try {
      const out = path.resolve(outFile);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, JSON.stringify(file, null, 2) + "\n", "utf8");
      console.log(JSON.stringify({ ok: true, path: out, name: file.name, preset, nodes: file.graph.nodes.length }, null, 2));
    } catch (err) {
      failJson(`Failed to write ${outFile}: ${err.message}`);
    }
  } else if (cmd === "render") {
    if (!rest[1] || !rest[2]) {
      console.error(COMMAND_HELP.render);
      process.exitCode = 1;
      return;
    }
    const prefix = typeof flags.prefix === "string" ? flags.prefix : "";
    if (prefix && (/[\\/\0]/.test(prefix) || prefix === "." || prefix === "..")) {
      failJson("Option --prefix must not contain path separators or traversal segments");
      return;
    }
    try {
      const result = renderToDir(rest[1], rest[2], {
        prefix,
        customPalettes: loadCatalogPalettes(sdkRoot),
        extraAssets: await loadOptionalGeneratedAssets()
      });
      console.log(JSON.stringify(result, null, 2));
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
    let sketchContext = null;
    if (typeof flags.sketch === "string") {
      if (!flags.sketch.trim()) {
        failJson("Option --sketch requires a non-empty file path");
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
    const file = rest[2];
    if (action !== "install" || !file) {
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
