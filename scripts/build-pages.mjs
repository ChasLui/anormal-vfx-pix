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
 *     studio/*                     (from vfx-studio/app/, full browser VFX Studio)
 *     sdk/{assets,audio,character,core,export,preview,schema,stage,templates}/
 *     sdk/mc3d/{compiler,glsl-templates,mesh-builder,pack-builder,python-templates}.js
 *     sdk/templates/index.json     (generated manifest of built-in templates)
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRegistry } from "../vfx-studio/sdk/assets/registry.js";
import { validateVfxFile } from "../vfx-studio/sdk/core/vfx-file.js";
import {
  NODE_IMPORT_RX,
  stripCommentsOnly,
  stripCommentsAndStrings,
  hasUnguardedBufferRef
} from "./check-repo.mjs";

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPTS_DIR, "..");

const BROWSER_SDK_SUBDIRS = ["assets", "audio", "character", "core", "export", "preview", "schema", "stage", "templates"];
const BROWSER_MC3D_FILES = [
  "compiler.js",
  "glsl-templates.js",
  "mesh-builder.js",
  "pack-builder.js",
  "python-templates.js"
];
const EXCLUDED_MC3D_FILES = ["exporter.js", "validator.js"];
const IGNORED_NAMES = new Set([".DS_Store", "Thumbs.db"]);
const TEST_FILE_RX = /\.test\.m?js$/;

// @section copy_tree | 递归复制目录并过滤测试文件与系统垃圾文件
function copyTree(srcDir, dstDir) {
  let count = 0;
  let entries;
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return count;
  }
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of entries) {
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

// @section copy_selected_files | 按白名单复制浏览器安全模块文件并记录缺失告警
function copySelectedFiles(srcDir, dstDir, fileNames, issues) {
  let count = 0;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const name of fileNames) {
    const srcPath = path.join(srcDir, name);
    const dstPath = path.join(dstDir, name);
    try {
      fs.copyFileSync(srcPath, dstPath);
      count += 1;
    } catch (err) {
      issues.push(`Failed to copy browser-safe module ${name}: ${err.message}`);
    }
  }
  return count;
}

// @section collect_bundle_js_files | 递归收集发布目录内的 JS 与 MJS 脚本路径
function collectBundleJsFiles(rootDir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(rootDir, ent.name);
    if (ent.isDirectory()) {
      collectBundleJsFiles(full, out);
    } else if (ent.isFile() && /\.m?js$/.test(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

// @section scan_browser_sdk_node_imports | 递归检查浏览器发布目录零 node 导入与受保护 Buffer
function scanBrowserSdkNodeImports(baseOutDir, subdirs, labelPrefix = "sdk/") {
  const issues = [];
  const walk = dir => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && /\.m?js$/.test(ent.name)) {
        const src = fs.readFileSync(full, "utf8");
        const rel = path.relative(baseOutDir, full).split(path.sep).join("/");
        const displayPath = `${labelPrefix}${rel}`;
        if (NODE_IMPORT_RX.test(stripCommentsOnly(src))) {
          issues.push(`Browser-copied ${displayPath} must not import node:* built-in modules`);
        }
        if (hasUnguardedBufferRef(stripCommentsAndStrings(src))) {
          issues.push(`Browser-copied ${displayPath} has unguarded Buffer reference (guard with typeof Buffer !== "undefined")`);
        }
      }
    }
  };
  for (const sub of subdirs) {
    walk(sub ? path.join(baseOutDir, sub) : baseOutDir);
  }
  return issues;
}

// @section strip_quoted_attr_values | 线性清空 HTML 标签属性引号内容以避免回溯正则
function stripQuotedAttrValues(attrText) {
  let out = "";
  let quote = "";
  for (let i = 0; i < attrText.length; i++) {
    const ch = attrText[i];
    if (quote) {
      if (ch === quote) {
        quote = "";
        out += ch;
      }
    } else if (ch === "\"" || ch === "'") {
      quote = ch;
      out += ch;
    } else {
      out += ch;
    }
  }
  return out;
}

// @section collect_html_local_refs | 线性扫描 HTML 校验严格 CSP 与本地相对资源引用
function inspectHtmlFile(htmlPath, outDir) {
  const issues = [];
  const relHtml = path.relative(outDir, htmlPath).split(path.sep).join("/");
  let html;
  try {
    html = fs.readFileSync(htmlPath, "utf8");
  } catch {
    return [`Missing HTML file: ${relHtml}`];
  }

  let hasInlineScript = false;
  let hasInlineHandler = false;
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;
    if (html.startsWith("<!--", lt)) {
      const endComment = html.indexOf("-->", lt + 4);
      i = endComment === -1 ? n : endComment + 3;
      continue;
    }
    const nextCh = html[lt + 1] || "";
    if (!/[a-z]/i.test(nextCh)) {
      i = lt + 1;
      continue;
    }
    let j = lt + 1;
    let quote = "";
    while (j < n) {
      const ch = html[j];
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === "\"" || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      j++;
    }
    if (j >= n) break;
    const tagInner = html.slice(lt + 1, j);
    let nameEnd = 0;
    while (nameEnd < tagInner.length && /[a-z0-9:-]/i.test(tagInner[nameEnd])) nameEnd++;
    const tagName = tagInner.slice(0, nameEnd).toLowerCase();
    const attrText = tagInner.slice(nameEnd);
    const attrsOnly = stripQuotedAttrValues(attrText);

    if (tagName === "script" && !hasInlineScript && !/(?:^|[\s/])src\s*=/i.test(attrsOnly)) {
      hasInlineScript = true;
      issues.push(`Inline <script> tag found in ${relHtml} (violates strict script-src 'self' CSP)`);
    }
    if (!hasInlineHandler && /(?:^|[\s/])on[a-z]+\s*=/i.test(attrsOnly)) {
      hasInlineHandler = true;
      issues.push(`Inline event handler attribute found in ${relHtml} (violates strict CSP)`);
    }
    i = j + 1;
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
    if (relTarget.startsWith("..") || path.isAbsolute(relTarget)) {
      issues.push(`Broken local reference "${raw}" in ${relHtml}`);
      continue;
    }
    let st;
    try {
      st = fs.statSync(resolved);
    } catch {
      issues.push(`Broken local reference "${raw}" in ${relHtml}`);
      continue;
    }
    if (st.isDirectory()) {
      try {
        if (!fs.statSync(path.join(resolved, "index.html")).isFile()) {
          issues.push(`Directory reference "${raw}" in ${relHtml} is missing index.html`);
        }
      } catch {
        issues.push(`Directory reference "${raw}" in ${relHtml} is missing index.html`);
      }
    }
  }
  return issues;
}

// @section check_syntax_file | 调用 Node 语法检查器校验单个发布脚本语法
function checkSyntaxFile(absOut, jsPath, issues) {
  const rel = path.relative(absOut, jsPath).split(path.sep).join("/");
  try {
    if (!fs.statSync(jsPath).isFile()) {
      issues.push(`Missing script: ${rel}`);
      return;
    }
  } catch {
    issues.push(`Missing script: ${rel}`);
    return;
  }
  const syn = spawnSync(process.execPath, ["--check", jsPath], { encoding: "utf8" });
  if (syn.status !== 0) {
    issues.push(`Syntax error in ${rel}: ${(syn.stderr || syn.stdout || "").trim()}`);
  }
}

// @section build_pages | 生成 GitHub Pages 静态发布目录、在线 Studio 与模板清单
export function buildPages({ repoRoot = REPO_ROOT, outDir = path.join(REPO_ROOT, "dist-pages"), check = false } = {}) {
  const absOut = path.resolve(outDir);
  const siteDir = path.join(repoRoot, "site");
  const sdkDir = path.join(repoRoot, "vfx-studio", "sdk");
  const studioSrcDir = path.join(repoRoot, "vfx-studio", "app");
  const assetsDir = path.join(repoRoot, "docs", "assets");
  const issues = [];

  fs.rmSync(absOut, { recursive: true, force: true });
  fs.mkdirSync(absOut, { recursive: true });

  let copiedFiles = 0;
  copiedFiles += copyTree(siteDir, absOut);
  copiedFiles += copyTree(assetsDir, path.join(absOut, "assets"));
  for (const sub of BROWSER_SDK_SUBDIRS) {
    copiedFiles += copyTree(path.join(sdkDir, sub), path.join(absOut, "sdk", sub));
  }
  const mc3dOutDir = path.join(absOut, "sdk", "mc3d");
  const mc3dFiles = copySelectedFiles(path.join(sdkDir, "mc3d"), mc3dOutDir, BROWSER_MC3D_FILES, issues);
  copiedFiles += mc3dFiles;

  const studioOutDir = path.join(absOut, "studio");
  const studioFiles = copyTree(studioSrcDir, studioOutDir);
  copiedFiles += studioFiles;

  // Stamp static browser mode meta so GitHub Pages Studio skips /api/catalog 404 probes
  const studioIndexPath = path.join(studioOutDir, "index.html");
  try {
    const studioHtml = fs.readFileSync(studioIndexPath, "utf8");
    if (!studioHtml.includes('name="vfx-studio-mode"')) {
      const stamped = studioHtml.replace(
        /<head>/i,
        '<head>\n  <meta name="vfx-studio-mode" content="browser" />'
      );
      fs.writeFileSync(studioIndexPath, stamped, "utf8");
    }
  } catch (err) {
    issues.push(`Failed to stamp studio/index.html mode meta: ${err.message}`);
  }

  // Generate sorted template manifest for browser playground & online studio
  const templatesDir = path.join(absOut, "sdk", "templates");
  let templateFiles = [];
  try {
    templateFiles = fs.readdirSync(templatesDir).filter(f => f.endsWith(".vfx.json")).sort();
  } catch {
    templateFiles = [];
  }
  const registry = createRegistry([]);
  const templates = [];
  const templateBundleMap = {};

  for (const file of templateFiles) {
    const fp = path.join(templatesDir, file);
    try {
      const obj = JSON.parse(fs.readFileSync(fp, "utf8"));
      if (check) {
        const res = validateVfxFile(obj, registry);
        if (!res.ok) issues.push(`Invalid template ${file}: ${res.errors.join("; ")}`);
      }
      templateBundleMap[file] = obj;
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

  let pkgVersion = "1.0.0";
  try {
    const pkgObj = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    if (pkgObj?.version) pkgVersion = pkgObj.version;
  } catch { /* fallback to default version */ }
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
  fs.writeFileSync(
    path.join(templatesDir, "bundle.json"),
    JSON.stringify({ version: pkgVersion, templates: templateBundleMap }),
    "utf8"
  );
  fs.writeFileSync(path.join(absOut, ".nojekyll"), "", "utf8");
  copiedFiles += 3;

  if (check) {
    if (templates.length < 26) {
      issues.push(`Expected at least 26 built-in templates, found ${templates.length}`);
    }
    if (studioFiles === 0) {
      issues.push("Missing studio bundle files under dist-pages/studio/");
    }
    for (const excluded of EXCLUDED_MC3D_FILES) {
      try {
        fs.statSync(path.join(mc3dOutDir, excluded));
        issues.push(`Node-only MC3D module sdk/mc3d/${excluded} must not be copied into dist-pages`);
      } catch { /* expected absent */ }
    }

    issues.push(...inspectHtmlFile(path.join(absOut, "index.html"), absOut));
    issues.push(...inspectHtmlFile(path.join(absOut, "sdk", "preview", "viewer.html"), absOut));
    issues.push(...inspectHtmlFile(path.join(studioOutDir, "index.html"), absOut));

    const syntaxTargets = [
      path.join(absOut, "site.js"),
      path.join(absOut, "sdk", "preview", "viewer.js"),
      ...collectBundleJsFiles(studioOutDir).sort(),
      ...collectBundleJsFiles(mc3dOutDir).sort()
    ];
    for (const jsPath of syntaxTargets) {
      checkSyntaxFile(absOut, jsPath, issues);
    }

    issues.push(...scanBrowserSdkNodeImports(path.join(absOut, "sdk"), [...BROWSER_SDK_SUBDIRS, "mc3d"], "sdk/"));
    issues.push(...scanBrowserSdkNodeImports(studioOutDir, [""], "studio/"));
    const siteJsPath = path.join(absOut, "site.js");
    try {
      const siteSrc = fs.readFileSync(siteJsPath, "utf8");
      if (NODE_IMPORT_RX.test(stripCommentsOnly(siteSrc))) {
        issues.push("Browser-copied site.js must not import node:* built-in modules");
      }
      if (hasUnguardedBufferRef(stripCommentsAndStrings(siteSrc))) {
        issues.push("Browser-copied site.js has unguarded Buffer reference (guard with typeof Buffer !== \"undefined\")");
      }
    } catch { /* already reported by checkSyntaxFile */ }
  }

  return {
    ok: issues.length === 0,
    outDir: absOut,
    files: copiedFiles,
    studioFiles,
    mc3dFiles,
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
