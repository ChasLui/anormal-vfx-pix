#!/usr/bin/env node
/**
 * Zero-dependency GitHub Pages static bundle builder & integrity verifier.
 *
 * Usage:
 *   node scripts/build-pages.mjs [--out=dist-pages] [--check]
 *
 * Output layout (100% relative paths, subpath-safe for /<repo>/):
 *   <out>/
 *     .nojekyll
 *     index.html / site.css / site.js
 *     assets/*                     (from docs/assets/)
 *     sdk/{assets,audio,character,core,export,preview,schema,stage,templates}/
 *     sdk/templates/index.json     (generated manifest of built-in templates)
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRegistry } from "../vfx-studio/sdk/assets/registry.js";
import { validateVfxFile } from "../vfx-studio/sdk/core/vfx-file.js";

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPTS_DIR, "..");

const BROWSER_SDK_SUBDIRS = ["assets", "audio", "character", "core", "export", "preview", "schema", "stage", "templates"];
const IGNORED_NAMES = new Set([".DS_Store", "Thumbs.db"]);
const TEST_FILE_RX = /\.test\.m?js$/;

// @section copy_tree | 递归复制目录并过滤测试文件与系统垃圾文件
function copyTree(srcDir, dstDir) {
  let count = 0;
  if (!fs.existsSync(srcDir)) return count;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (IGNORED_NAMES.has(ent.name) || ent.name.startsWith("._")) continue;
    if (ent.isFile() && TEST_FILE_RX.test(ent.name)) continue;
    const srcPath = path.join(srcDir, ent.name);
    const dstPath = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      count += copyTree(srcPath, dstPath);
    } else if (ent.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
      count += 1;
    }
  }
  return count;
}

// @section scan_browser_sdk_node_imports | 递归检查浏览器 SDK 零 node 导入
function scanBrowserSdkNodeImports(sdkOutDir, subdirs) {
  const issues = [];
  const nodeImportRx = /(?:^|[^\w$])(?:from\s+|import\s+|import\s*\(\s*)["'`]node:/;
  const walk = dir => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && /\.m?js$/.test(ent.name)) {
        const src = fs.readFileSync(full, "utf8");
        if (nodeImportRx.test(src)) {
          const rel = path.relative(sdkOutDir, full).split(path.sep).join("/");
          issues.push(`Browser-copied sdk/${rel} must not import node:* built-in modules`);
        }
      }
    }
  };
  for (const sub of subdirs) {
    walk(path.join(sdkOutDir, sub));
  }
  return issues;
}

// @section collect_html_local_refs | 提取 HTML 中的本地相对资源引用并校验无内联脚本
function inspectHtmlFile(htmlPath, outDir) {
  const issues = [];
  const relHtml = path.relative(outDir, htmlPath).split(path.sep).join("/");
  if (!fs.existsSync(htmlPath)) {
    return [`Missing HTML file: ${relHtml}`];
  }
  const html = fs.readFileSync(htmlPath, "utf8");
  const inlineScriptRx = /<script(?![^>]*\bsrc=)[^>]*>/gi;
  if (inlineScriptRx.test(html)) {
    issues.push(`Inline <script> tag found in ${relHtml} (violates strict script-src 'self' CSP)`);
  }
  const tagRx = /<[a-z][a-z0-9:-]*((?:\s+|\/+)(?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  let tagMatch;
  while ((tagMatch = tagRx.exec(html)) !== null) {
    const attrsOnly = tagMatch[1].replace(/"[^"]*"|'[^']*'/g, '""');
    if (/(?:^|[\s/])on[a-z]+\s*=/i.test(attrsOnly)) {
      issues.push(`Inline event handler attribute found in ${relHtml} (violates strict CSP)`);
      break;
    }
  }
  const refRx = /\b(?:src|href)="([^"]+)"/gi;
  let match;
  while ((match = refRx.exec(html)) !== null) {
    const raw = match[1].trim();
    if (!raw || raw.startsWith("#") || /^(?:https?:|mailto:|data:|blob:)/i.test(raw)) continue;
    const clean = raw.split(/[?#]/)[0];
    if (!clean) continue;
    if (clean.startsWith("/")) {
      issues.push(`Root-absolute reference "${raw}" in ${relHtml} breaks GitHub Pages subpath hosting`);
      continue;
    }
    const resolved = path.resolve(path.dirname(htmlPath), clean);
    const relTarget = path.relative(outDir, resolved);
    if (relTarget.startsWith("..") || path.isAbsolute(relTarget) || !fs.existsSync(resolved)) {
      issues.push(`Broken local reference "${raw}" in ${relHtml}`);
    }
  }
  return issues;
}

// @section build_pages | 生成 GitHub Pages 静态发布目录与模板清单
export function buildPages({ repoRoot = REPO_ROOT, outDir = path.join(REPO_ROOT, "dist-pages"), check = false } = {}) {
  const absOut = path.resolve(outDir);
  const siteDir = path.join(repoRoot, "site");
  const sdkDir = path.join(repoRoot, "vfx-studio", "sdk");
  const assetsDir = path.join(repoRoot, "docs", "assets");

  fs.rmSync(absOut, { recursive: true, force: true });
  fs.mkdirSync(absOut, { recursive: true });

  let copiedFiles = 0;
  copiedFiles += copyTree(siteDir, absOut);
  copiedFiles += copyTree(assetsDir, path.join(absOut, "assets"));
  for (const sub of BROWSER_SDK_SUBDIRS) {
    copiedFiles += copyTree(path.join(sdkDir, sub), path.join(absOut, "sdk", sub));
  }

  // Generate sorted template manifest for browser playground
  const templatesDir = path.join(absOut, "sdk", "templates");
  const templateFiles = fs.existsSync(templatesDir)
    ? fs.readdirSync(templatesDir).filter(f => f.endsWith(".vfx.json")).sort()
    : [];
  const registry = createRegistry([]);
  const templates = [];
  const issues = [];

  for (const file of templateFiles) {
    const fp = path.join(templatesDir, file);
    try {
      const obj = JSON.parse(fs.readFileSync(fp, "utf8"));
      if (check) {
        const res = validateVfxFile(obj, registry);
        if (!res.ok) issues.push(`Invalid template ${file}: ${res.errors.join("; ")}`);
      }
      templates.push({
        file,
        id: obj.id,
        name: obj.name,
        pipeline: obj.pipeline || "pixel",
        category: obj.category || "",
        subtype: obj.subtype || "",
        elements: Array.isArray(obj.elements) ? obj.elements : [],
        playback: obj.playback || null,
        nodes: Array.isArray(obj.graph?.nodes) ? obj.graph.nodes.length : 0
      });
    } catch (err) {
      issues.push(`Failed to parse template ${file}: ${err.message}`);
    }
  }

  const pkgPath = path.join(repoRoot, "package.json");
  const pkgVersion = fs.existsSync(pkgPath) ? (JSON.parse(fs.readFileSync(pkgPath, "utf8")).version || "1.0.0") : "1.0.0";
  const manifest = {
    version: pkgVersion,
    generatedAt: new Date().toISOString(),
    counts: {
      templates: templates.length,
      bodies: registry.list("body").length,
      textures: registry.list("texture").length,
      traits: registry.list("trait").length,
      elements: registry.list("element").length,
      palettes: registry.list("palette").length,
      mcShaders: registry.list("mc_shader").length,
      mcPostFx: registry.list("mc_postfx").length
    },
    templates
  };
  fs.writeFileSync(path.join(templatesDir, "index.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(absOut, ".nojekyll"), "", "utf8");
  copiedFiles += 2;

  if (check) {
    if (templates.length < 26) {
      issues.push(`Expected at least 26 built-in templates, found ${templates.length}`);
    }
    issues.push(...inspectHtmlFile(path.join(absOut, "index.html"), absOut));
    issues.push(...inspectHtmlFile(path.join(absOut, "sdk", "preview", "viewer.html"), absOut));
    for (const jsRel of ["site.js", path.join("sdk", "preview", "viewer.js")]) {
      const jsPath = path.join(absOut, jsRel);
      if (!fs.existsSync(jsPath)) {
        issues.push(`Missing script: ${jsRel}`);
      } else {
        const syn = spawnSync(process.execPath, ["--check", jsPath], { encoding: "utf8" });
        if (syn.status !== 0) {
          issues.push(`Syntax error in ${jsRel}: ${(syn.stderr || syn.stdout || "").trim()}`);
        }
      }
    }
    issues.push(...scanBrowserSdkNodeImports(path.join(absOut, "sdk"), BROWSER_SDK_SUBDIRS));
  }

  return {
    ok: issues.length === 0,
    outDir: absOut,
    files: copiedFiles,
    templates: templates.length,
    checked: Boolean(check),
    issues
  };
}

// @section parse_cli_args | 解析 build-pages 命令行参数
function parseCliArgs(argv) {
  let outDir = path.join(REPO_ROOT, "dist-pages");
  let check = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") {
      check = true;
    } else if (a.startsWith("--out=")) {
      outDir = a.slice("--out=".length);
    } else if (a === "--out" && i + 1 < argv.length) {
      outDir = argv[++i];
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  return { outDir, check };
}

// @section is_main_module | 判断是否作为命令行入口直接运行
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
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const report = buildPages({ repoRoot: REPO_ROOT, ...opts });
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
    process.exitCode = 1;
  }
}
