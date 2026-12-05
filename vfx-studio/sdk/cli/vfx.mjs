#!/usr/bin/env node
/**
 * VFX Studio SDK Executable CLI (Zero External Dependencies · Node 20+/24+)
 * Commands:
 *   vfx doctor [--fix] [--install-cli=claude|codex|gemini] [--json] — Check environment & auto-install adapters
 *   vfx setup [--install-cli=claude|codex|gemini]                   — Alias for `doctor --fix`
 *   vfx list                                                        — List registered assets, node types, and templates (JSON)
 *   vfx validate [file.vfx.json | --all]                            — Verify SDK audio-visual parity & .vfx.json files
 *   vfx create <preset> <out.vfx.json> [--name=<name>]              — Scaffold a valid vfx-file/1 graph
 *   vfx render <file.vfx.json|proj.json> <outDir> [--prefix=<p>]    — Headless render to PNG sheets + WAV + meta.json
 *   vfx check <kind> <asset.js> [--audio]                           — Static safety scan + Worker sandbox for an asset plugin
 *   vfx generate <kind> "<prompt>" [--mode=fast|deep] [--audio] [--out=<asset.js>] [--sketch=<req.json>]
 *                                                                   — Text-to-VFX through the configured AI channel
 *   vfx preview [port]                                              — Built-in zero-dependency live preview server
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

const USAGE = [
  "VFX Studio SDK CLI",
  "  doctor [--fix] [--install-cli=claude|codex|gemini] [--json]",
  "  setup [--install-cli=claude|codex|gemini]",
  "  list",
  "  validate [file.vfx.json | --all]",
  "  create <preset> <out.vfx.json> [--name=<name>]",
  "  render <file.vfx.json|proj.json> <outDir> [--prefix=<p>]",
  "  check <texture|body|trait|element> <asset.js> [--audio]",
  "  generate <body|texture|trait|element|palette> \"<prompt>\" [--mode=fast|deep] [--audio] [--out=<file>] [--sketch=<req.json>] [--edit-kind=<k> --edit-id=<id>]",
  "  palette install <palette.json>",
  "  preview [port]",
  "  mcp",
  "",
  "Presets: curve | blank | projectile | beam | emitter | status | body | impact | aoe"
].join("\n");

function parseArgs(args) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      rest.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq >= 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (i + 1 < args.length && !args[i + 1].startsWith("--")) flags[a.slice(2)] = args[++i];
      else flags[a.slice(2)] = true;
    } else {
      rest.push(a);
    }
  }
  return { flags, rest };
}

const COMMAND_FLAGS = {
  doctor: new Set(["fix", "json", "install-cli", "port", "install"]),
  setup: new Set(["fix", "json", "install-cli", "port", "install"]),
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
const BOOLEAN_FLAGS = new Set(["all", "audio", "fix", "json", "install", "regenerate"]);

function validateFlags(cmd, flags) {
  const allowed = COMMAND_FLAGS[cmd];
  if (!allowed) return "";
  for (const [name, value] of Object.entries(flags)) {
    if (!allowed.has(name)) return `Unknown option: --${name}`;
    if (value === true && VALUE_FLAGS.has(name)) return `Option --${name} requires a value`;
    if (typeof value === "string" && BOOLEAN_FLAGS.has(name)) return `Option --${name} does not take a value`;
  }
  return "";
}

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

async function loadStudioAgent() {
  try {
    return await import("../../agent/api.mjs");
  } catch (err) {
    console.error(`This command requires the full repository checkout (vfx-studio/agent): ${err.message}`);
    console.error("Standalone SDK bundles support: list / validate / create / render / preview.");
    process.exit(1);
  }
}

const argv = process.argv.slice(2);
const { flags, rest } = parseArgs(argv);
const cmd = rest[0] || "";
if (flags.help) {
  console.log(USAGE);
  process.exit(0);
}
const flagError = validateFlags(cmd, flags);
if (flagError) {
  console.error(`${flagError}\n\n${USAGE}`);
  process.exit(1);
}
const sdkRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadCatalogPalettes() {
  const catalogPath = path.join(sdkRoot, "../projects/.catalog.json");
  if (!fs.existsSync(catalogPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
    return Array.isArray(parsed?.customPalettes)
      ? parsed.customPalettes.filter(p => p && typeof p.id === "string" && Array.isArray(p.colors) && p.colors.length === 7)
      : [];
  } catch {
    return [];
  }
}

if (cmd === "doctor" || cmd === "setup") {
  await runDoctor(cmd === "setup" ? ["--fix", ...argv.slice(1)] : argv.slice(1));
} else if (cmd === "list") {
  const reg = createRegistry(loadCatalogPalettes());
  const templatesDir = path.join(sdkRoot, "templates");
  console.log(JSON.stringify({
    nodeTypes: [...PIXEL_NODE_TYPES],
    textures: reg.list("texture").map(x => ({ id: x.id, name: x.name, material: x.audio?.material })),
    bodies: reg.list("body").map(x => ({ id: x.id, name: x.name, archetype: x.archetype, durationSec: x.durationSec })),
    traits: reg.list("trait").map(x => ({ id: x.id, name: x.name, stage: x.stage })),
    elements: reg.list("element").map(x => ({ id: x.id, name: x.name, motion: x.motion })),
    palettes: reg.list("palette").map(x => ({ id: x.id, name: x.name, custom: Boolean(x.custom) })),
    templates: fs.existsSync(templatesDir)
      ? fs.readdirSync(templatesDir).filter(f => f.endsWith(".vfx.json")).sort()
      : []
  }, null, 2));
} else if (cmd === "validate") {
  const reg = createRegistry(loadCatalogPalettes());
  const target = rest[1];
  const issues = [];
  const bodyIds = reg.list("body").map(b => b.id);
  const texIds = reg.list("texture").map(t => t.id);
  const traitDir = path.join(sdkRoot, "assets/traits");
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
      ...collectVfxFiles(path.resolve(sdkRoot, "../projects"))
    ];
    for (const fp of targets) {
      checkedFiles++;
      try {
        const obj = JSON.parse(fs.readFileSync(fp, "utf8"));
        const res = validateVfxFile(obj, reg);
        if (!res.ok) issues.push(`${fp}: ${res.errors.join("; ")}`);
      } catch (e) {
        issues.push(`${fp}: JSON parse error (${e.message})`);
      }
    }
  } else if (target && target.endsWith(".vfx.json")) {
    checkedFiles = 1;
    try {
      const obj = JSON.parse(fs.readFileSync(target, "utf8"));
      const res = validateVfxFile(obj, reg);
      if (!res.ok) issues.push(`${target}: ${res.errors.join("; ")}`);
    } catch (e) {
      issues.push(`${target}: JSON parse error (${e.message})`);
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
  const preset = rest[1] || "curve";
  const outFile = rest[2];
  if (!outFile) {
    console.error("Usage: vfx create <preset> <out.vfx.json> [--name=<name>]");
    process.exit(1);
  }
  const reg = createRegistry(loadCatalogPalettes());
  const file = createVfxFile(preset, { preset, name: typeof flags.name === "string" ? flags.name : "新建特效", source: "agent" });
  const check = validateVfxFile(file, reg);
  if (!check.ok) {
    console.error(JSON.stringify({ ok: false, errors: check.errors }, null, 2));
    process.exit(1);
  }
  const out = path.resolve(outFile);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(file, null, 2) + "\n", "utf8");
  console.log(JSON.stringify({ ok: true, path: out, name: file.name, preset, nodes: file.graph.nodes.length }, null, 2));
} else if (cmd === "render") {
  if (!rest[1] || !rest[2]) {
    console.error("Usage: vfx render <file.vfx.json|project.json> <outDir> [--prefix=<p>]");
    process.exit(1);
  }
  const result = renderToDir(rest[1], rest[2], {
    prefix: typeof flags.prefix === "string" ? flags.prefix : "",
    customPalettes: loadCatalogPalettes()
  });
  console.log(JSON.stringify(result, null, 2));
} else if (cmd === "check") {
  const kind = rest[1];
  const file = rest[2];
  if (!kind || !file) {
    console.error("Usage: vfx check <texture|body|trait|element> <asset.js> [--audio]");
    process.exit(1);
  }
  const { checkAsset } = await loadStudioAgent();
  const result = await checkAsset({
    kind,
    code: fs.readFileSync(file, "utf8"),
    customAudio: Boolean(flags.audio)
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
} else if (cmd === "generate") {
  const kind = rest[1];
  const prompt = rest[2];
  if (!kind || !prompt) {
    console.error("Usage: vfx generate <kind> \"<prompt>\" [--mode=fast|deep] [--audio] [--out=<asset.js>] [--sketch=<req.json>]");
    process.exit(1);
  }
  const { generateAsset, getGeneratedModuleSource } = await loadStudioAgent();
  const sketchContext = typeof flags.sketch === "string"
    ? JSON.parse(fs.readFileSync(flags.sketch, "utf8"))
    : null;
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
} else if (cmd === "palette") {
  const action = rest[1];
  const file = rest[2];
  if (action !== "install" || !file) {
    console.error("Usage: vfx palette install <palette.json>");
    process.exit(1);
  }
  const { installPalette } = await loadStudioAgent();
  const result = installPalette(JSON.parse(fs.readFileSync(file, "utf8")));
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
} else if (cmd === "preview") {
  const port = Math.max(1024, parseInt(rest[1], 10) || 4190);
  const MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".wav": "audio/wav"
  };
  const server = http.createServer((req, res) => {
    let clean = "/";
    try {
      clean = decodeURIComponent((req.url || "/").split("?")[0]);
    } catch {
      res.writeHead(400); res.end("Bad request"); return;
    }
    const rel = (clean === "/" ? "preview/viewer.html" : clean.replace(/^\/+/, ""));
    const fp = path.resolve(sdkRoot, rel);
    const relCheck = path.relative(sdkRoot, fp);
    if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
      res.writeHead(404); res.end("Not found"); return;
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(fp).toLowerCase()] || "application/octet-stream" });
    fs.createReadStream(fp).pipe(res);
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`VFX SDK Previewer running at: http://127.0.0.1:${port}/preview/viewer.html`);
  });
} else if (cmd === "mcp") {
  try {
    const { startMcpServer } = await import("../../agent/mcp.mjs");
    startMcpServer();
  } catch (err) {
    console.error(`MCP server requires the full repository checkout (vfx-studio/agent): ${err.message}`);
    process.exitCode = 1;
  }
} else if (cmd === "help" || cmd === "--help" || cmd === "-h") {
  console.log(USAGE);
} else if (!cmd) {
  console.log(USAGE);
} else {
  console.error(`Unknown command: ${cmd}\n\n${USAGE}`);
  process.exit(1);
}
