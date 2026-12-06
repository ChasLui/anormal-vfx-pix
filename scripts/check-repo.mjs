#!/usr/bin/env node
/**
 * Cross-platform zero-dependency repository hygiene & contract gate.
 * - Verifies ESM syntax (`node --check`) across all source .js/.mjs files
 * - Blocks non-deterministic `Math.random()` in runtime SDK/app/site/scripts modules
 * - Enforces browser-safe boundary (zero `node:*` imports & unguarded `Buffer` refs)
 * - Verifies JSON Schema <-> categories.js enum parity and `customPalettes` declaration
 * - Checks local relative Markdown links across root docs, agent README, and Skill docs
 * - Enforces `// @section` anchor coverage across core SDK and agent modules
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as categories from "../vfx-studio/sdk/core/categories.js";

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPTS_DIR, "..");

const SCAN_ROOTS = ["vfx-studio", "site", "scripts"];
const SKIP_DIRS = new Set(["projects", "node_modules", ".git", "dist-pages"]);
const DETERMINISM_SKIP_RX = /\.test\.m?js$/;

const BROWSER_SAFE_PREFIXES = [
  "vfx-studio/sdk/assets/",
  "vfx-studio/sdk/audio/",
  "vfx-studio/sdk/character/",
  "vfx-studio/sdk/core/",
  "vfx-studio/sdk/export/",
  "vfx-studio/sdk/preview/",
  "vfx-studio/sdk/schema/",
  "vfx-studio/sdk/stage/",
  "vfx-studio/sdk/storage/",
  "vfx-studio/sdk/templates/",
  "vfx-studio/sdk/webmcp/",
  "vfx-studio/app/",
  "site/"
];

export const BROWSER_SAFE_MC3D_FILES = new Set([
  "vfx-studio/sdk/mc3d/compiler.js",
  "vfx-studio/sdk/mc3d/glsl-templates.js",
  "vfx-studio/sdk/mc3d/mesh-builder.js",
  "vfx-studio/sdk/mc3d/pack-builder.js",
  "vfx-studio/sdk/mc3d/python-templates.js"
]);

const SECTION_REQUIRED_PREFIXES = [
  "vfx-studio/sdk/core/",
  "vfx-studio/sdk/export/",
  "vfx-studio/sdk/assets/",
  "vfx-studio/sdk/mc3d/",
  "vfx-studio/sdk/audio/",
  "vfx-studio/sdk/character/",
  "vfx-studio/sdk/stage/",
  "vfx-studio/sdk/storage/",
  "vfx-studio/sdk/webmcp/",
  "vfx-studio/sdk/cli/",
  "vfx-studio/agent/"
];
const STRICT_ASSET_SECTION_PREFIXES = [
  "vfx-studio/sdk/assets/bodies/",
  "vfx-studio/sdk/assets/textures/",
  "vfx-studio/sdk/assets/traits/",
  "vfx-studio/sdk/assets/elements/"
];
const FORBIDDEN_TRACKED_PREFIXES = [
  "vfx-studio/projects/",
  "dist-pages/",
  ".claude/skills/",
  ".agents/skills/craft-pixel-vfx-composable/sdk/",
  "node_modules/"
];
const CHILD_PROCESS_EXEC_IMPORT_RX = /\bimport\s*\{[^}]*\bexec(?:Sync)?\b[^}]*\}\s*from\s*[\x22\x27]node:child_process[\x22\x27]/;
const STRICT_SECTION_MARKER_RX = /\/\/\s*@section\s+[A-Za-z0-9_:-]+\s*\|\s*\S/;

const MARKDOWN_ROOT_FILES = [
  "README.md",
  "AGENTS.md",
  "CONTRIBUTING.md",
  "vfx-studio/agent/README.md"
];

const SKILL_REL_DIR = ".agents/skills/craft-pixel-vfx-composable";
export const NODE_IMPORT_RX = /(?:^|[^\w$])(?:from\s+|import\s+|import\s*\(\s*)["'`]node:/;
const BUFFER_REF_RX = /\bBuffer\s*(?:\.|\()/;
const BUFFER_GUARD_RX = /\btypeof\s+Buffer\b/;
const FUNCTION_OR_CLASS_RX = /\b(?:async\s+)?function\s+[\w$]|\bclass\s+[\w$]|\bexport\s+(?:default\s+)?(?:async\s+)?function\b/;
const SECTION_MARKER_RX = /\/\/\s*@section\b/;

// @section collect_js_files | 递归收集需要校验的源 JS 与 MJS 文件
export function collectJsFiles(rootDir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (ent.name.startsWith(".") || SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(rootDir, ent.name);
    if (ent.isDirectory()) collectJsFiles(full, out);
    else if (ent.isFile() && (ent.name.endsWith(".js") || ent.name.endsWith(".mjs"))) out.push(full);
  }
  return out;
}

// @section collect_markdown_files | 递归收集技能文档与根目录 Markdown 文件
function collectMarkdownFiles(repoRoot) {
  const files = [];
  for (const rel of MARKDOWN_ROOT_FILES) {
    const full = path.join(repoRoot, rel);
    try {
      if (fs.statSync(full).isFile()) files.push(full);
    } catch { /* ignore missing optional root markdown */ }
  }
  const skillRoot = path.join(repoRoot, SKILL_REL_DIR);
  const walkMd = dir => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".") || ent.name === "sdk") continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkMd(full);
      else if (ent.isFile() && ent.name.endsWith(".md")) files.push(full);
    }
  };
  walkMd(skillRoot);
  files.sort();
  return files;
}

// @section strip_comments_only | 词法级剔除单多行注释并保留字符串字面量与换行
export function stripCommentsOnly(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      out += " ";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      out += " ";
    } else if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += quote;
      i += 1;
      while (i < n) {
        if (src[i] === "\\") {
          out += src.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += src[i];
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

// @section strip_comments_and_strings | 词法级剔除注释与单多行字符串字面量以精准扫描
export function stripCommentsAndStrings(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      out += " ";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      out += " ";
    } else if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < n) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === "\n") out += "\n";
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out += " ";
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

// @section has_unguarded_buffer_ref | 检测浏览器安全模块中未经 typeof 保护的 Buffer 引用
export function hasUnguardedBufferRef(strippedSrc) {
  if (!BUFFER_REF_RX.test(strippedSrc)) return false;
  const lines = strippedSrc.split("\n");
  let braceDepth = 0;
  const guardDepths = [];
  let nextLineGuarded = false;

  for (const line of lines) {
    const trimmed = line.trim();
    const hasGuard = BUFFER_GUARD_RX.test(line);
    const inGuardBlock = guardDepths.length > 0 && braceDepth >= guardDepths[guardDepths.length - 1];
    const lineGuarded = hasGuard || inGuardBlock || nextLineGuarded;

    if (BUFFER_REF_RX.test(line) && !lineGuarded) {
      return true;
    }

    let opened = 0;
    let closed = 0;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === "{") opened++;
      else if (line[i] === "}") closed++;
    }

    const prevDepth = braceDepth;
    braceDepth = Math.max(0, braceDepth + opened - closed);

    if (hasGuard && opened > closed) {
      guardDepths.push(prevDepth + 1);
      nextLineGuarded = false;
    } else if (hasGuard && /\bif\s*\(/.test(line) && opened === 0) {
      nextLineGuarded = true;
    } else if (trimmed.length > 0) {
      nextLineGuarded = false;
    }

    while (guardDepths.length > 0 && braceDepth < guardDepths[guardDepths.length - 1]) {
      guardDepths.pop();
    }
  }
  return false;
}

// @section compare_string_sets | 比对两个字符串集合并返回缺失或多余项提示
function compareStringSets(label, actualArr, expectedArr) {
  const actual = new Set(Array.isArray(actualArr) ? actualArr : []);
  const expected = new Set(Array.isArray(expectedArr) ? expectedArr : []);
  const missing = [...expected].filter(x => !actual.has(x));
  const extra = [...actual].filter(x => !expected.has(x));
  if (missing.length === 0 && extra.length === 0) return null;
  const parts = [];
  if (missing.length) parts.push(`missing [${missing.join(", ")}]`);
  if (extra.length) parts.push(`extra [${extra.join(", ")}]`);
  return `Schema parity mismatch for ${label}: ${parts.join("; ")}`;
}

// @section check_schema_parity | 校验 vfx-file JSON Schema 与核心分类枚举及字段一致性
function checkSchemaParity(repoRoot) {
  const schemaPath = path.join(repoRoot, "vfx-studio", "sdk", "schema", "vfx-file.schema.json");
  const issues = [];
  let schema;
  try {
    schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    return [`Failed to parse vfx-file.schema.json: ${err.message}`];
  }

  const elementIds = Array.isArray(categories.ELEMENT_IDS)
    ? categories.ELEMENT_IDS
    : (Array.isArray(categories.ELEMENTS) ? categories.ELEMENTS.map(e => e.id) : []);

  const checks = [
    ["elements.items.enum", schema?.properties?.elements?.items?.enum, elementIds],
    ["pipeline.enum", schema?.properties?.pipeline?.enum, categories.PIPELINE_MODES],
    [
      "graph.nodes[].type.enum",
      schema?.properties?.graph?.properties?.nodes?.items?.properties?.type?.enum,
      [...categories.PIXEL_NODE_TYPES]
    ],
    ["anchor.type.enum", schema?.properties?.anchor?.properties?.type?.enum, Object.keys(categories.ANCHOR_LABELS)],
    ["playback.mode.enum", schema?.properties?.playback?.properties?.mode?.enum, Object.keys(categories.PLAYBACK_LABELS)]
  ];

  for (const [label, actual, expected] of checks) {
    const err = compareStringSets(label, actual, expected);
    if (err) issues.push(err);
  }

  if (!schema?.properties?.category) {
    issues.push("Schema parity error: vfx-file.schema.json must declare properties.category");
  } else if (Array.isArray(categories.CATEGORIES)) {
    const categoryIds = categories.CATEGORIES.map(c => (typeof c === "string" ? c : c.id));
    const catErr = compareStringSets("category.enum", schema.properties.category.enum, categoryIds);
    if (catErr) issues.push(catErr);
  }

  if (!schema?.properties?.customPalettes || schema.properties.customPalettes.type !== "array") {
    issues.push("Schema parity error: vfx-file.schema.json must declare properties.customPalettes as type \"array\"");
  }

  return issues;
}

// @section strip_markdown_code | 剔除 Markdown 围栏代码块与行内代码以避免误报链接
function stripMarkdownCode(md) {
  const lines = md.split("\n");
  const kept = [];
  let fence = null;
  for (const line of lines) {
    const m = line.match(/^\s*(`{3,}|~{3,})/);
    if (m) {
      if (!fence) {
        fence = m[1][0];
      } else if (m[1][0] === fence) {
        fence = null;
      }
      kept.push("");
      continue;
    }
    if (fence) {
      kept.push("");
      continue;
    }
    kept.push(line.replace(/`[^`]*`/g, ""));
  }
  return kept.join("\n");
}

// @section path_exists_stat | 通过单次 statSync 判断路径是否存在以避免 TOCTOU
function pathExistsStat(targetPath) {
  try {
    fs.statSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

// @section check_markdown_links | 校验根目录与 Skill 文档中的本地相对文件路径链接
function checkMarkdownLinks(repoRoot) {
  const mdFiles = collectMarkdownFiles(repoRoot);
  const issues = [];
  const linkRx = /!?\[[^\]]*\]\(([^)]+)\)/g;
  const skillSdkAbs = path.resolve(repoRoot, SKILL_REL_DIR, "sdk");
  const canonicalSdkAbs = path.resolve(repoRoot, "vfx-studio", "sdk");

  for (const fp of mdFiles) {
    const relDoc = path.relative(repoRoot, fp).split(path.sep).join("/");
    const text = stripMarkdownCode(fs.readFileSync(fp, "utf8"));
    let match;
    while ((match = linkRx.exec(text)) !== null) {
      const rawTarget = match[1].trim().replace(/^<|>$/g, "").split(/\s+/)[0];
      if (!rawTarget || rawTarget.startsWith("#") || /^(?:https?:|mailto:|vfx:|data:)/i.test(rawTarget)) {
        continue;
      }
      const clean = rawTarget.split(/[?#]/)[0];
      if (!clean) continue;
      const resolved = path.resolve(path.dirname(fp), clean);
      if (pathExistsStat(resolved)) continue;

      // Allow links to generated Skill sdk/ copy to validate against canonical vfx-studio/sdk/
      // when checked before `npm run skill:sync` populates the gitignored copy.
      const relToSkillSdk = path.relative(skillSdkAbs, resolved);
      if (
        !relToSkillSdk.startsWith("..")
        && !path.isAbsolute(relToSkillSdk)
        && pathExistsStat(path.join(canonicalSdkAbs, relToSkillSdk))
      ) {
        continue;
      }
      issues.push(`Broken relative Markdown link "${rawTarget}" in ${relDoc}`);
    }
  }
  return { checkedMarkdown: mdFiles.length, issues };
}

// @section check_zero_dependencies | 校验 package.json 零外部依赖且无锁文件提交
export function checkZeroDependencies(repoRoot) {
  const issues = [];
  const pkgPath = path.join(repoRoot, "package.json");
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      const deps = pkg?.[field];
      if (deps && typeof deps === "object" && Object.keys(deps).length > 0) {
        issues.push(`Zero-dependency contract violated: package.json declares ${field} [${Object.keys(deps).join(", ")}]`);
      }
    }
  } catch (err) {
    if (err?.code !== "ENOENT") issues.push(`Failed to read package.json: ${err.message}`);
  }
  for (const lockName of ["package-lock.json", "yarn.lock", "pnpm-lock.yaml"]) {
    if (pathExistsStat(path.join(repoRoot, lockName))) {
      issues.push(`Zero-dependency contract violated: unexpected lockfile ${lockName}`);
    }
  }
  return issues;
}

// @section check_no_tracked_runtime_paths | 校验运行时与生成副本路径未被纳入 Git 跟踪
export function checkNoTrackedRuntimePaths(repoRoot) {
  if (!pathExistsStat(path.join(repoRoot, ".git"))) return [];
  const res = spawnSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" });
  if (res.status !== 0 || !res.stdout) return [];
  const issues = [];
  for (const rel of res.stdout.split("\0")) {
    if (!rel) continue;
    if (FORBIDDEN_TRACKED_PREFIXES.some(prefix => rel.startsWith(prefix))) {
      issues.push(`Runtime/generated path must not be git-tracked: ${rel}`);
    }
  }
  return issues;
}

// @section check_no_adhoc_asset_html | 禁止在资产目录中存放手写 HTML 预览页
export function checkNoAdhocAssetHtml(repoRoot) {
  const assetsDir = path.join(repoRoot, "vfx-studio", "sdk", "assets");
  const issues = [];
  const walk = dir => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && /\.html?$/i.test(ent.name)) {
        const rel = path.relative(repoRoot, full).split(path.sep).join("/");
        issues.push(`Ad-hoc preview HTML is forbidden in asset directory: ${rel}`);
      }
    }
  };
  walk(assetsDir);
  return issues;
}

// @section check_audio_entry_sections | 校验音频特性处理器与元素声学包每个条目均含分区锚点
export function checkAudioEntrySections(repoRoot) {
  const issues = [];
  const targets = [
    { rel: "vfx-studio/sdk/audio/trait_fx.js", entryRx: /^  ([a-z][a-z0-9_]*):\s*\{/gm },
    { rel: "vfx-studio/sdk/audio/element_kits.js", entryRx: /^  ([a-z][a-z0-9_]*)\(\)\s*\{/gm }
  ];
  for (const { rel, entryRx } of targets) {
    const fp = path.join(repoRoot, rel);
    let src;
    try {
      src = fs.readFileSync(fp, "utf8");
    } catch {
      continue;
    }
    const entries = [...src.matchAll(entryRx)].map(m => ({ id: m[1], idx: m.index }));
    for (let i = 0; i < entries.length; i++) {
      const start = entries[i].idx;
      const end = i + 1 < entries.length ? entries[i + 1].idx : src.length;
      const block = src.slice(Math.max(0, start - 200), end);
      if (!STRICT_SECTION_MARKER_RX.test(block)) {
        issues.push(`Audio entry "${entries[i].id}" in ${rel} must include "// @section <id> | <description>" anchor marker`);
      }
    }
  }
  return issues;
}

// @section check_repo_files | 执行全仓语法、确定性、浏览器边界、Schema、链接与分区锚点校验
export function checkRepoFiles(repoRoot = REPO_ROOT) {
  const files = [];
  for (const rel of SCAN_ROOTS) {
    collectJsFiles(path.join(repoRoot, rel), files);
  }
  files.sort();
  const issues = [];
  let browserSafeChecked = 0;
  let sectionChecked = 0;

  for (const fp of files) {
    const rel = path.relative(repoRoot, fp).split(path.sep).join("/");
    const syntax = spawnSync(process.execPath, ["--check", fp], { encoding: "utf8" });
    if (syntax.status !== 0) {
      issues.push(`Syntax error in ${rel}: ${(syntax.stderr || syntax.stdout || "").trim()}`);
      continue;
    }
    if (DETERMINISM_SKIP_RX.test(rel)) continue;

    const src = fs.readFileSync(fp, "utf8");
    const stripped = stripCommentsAndStrings(src);
    const noComments = stripCommentsOnly(src);
    if (/\bMath\.random\s*\(/.test(stripped)) {
      issues.push(`Non-deterministic Math.random() found in ${rel}`);
    }
    if (CHILD_PROCESS_EXEC_IMPORT_RX.test(noComments)) {
      issues.push(`Shell-string child_process exec/execSync import forbidden in ${rel} (use execFile/spawn with arg arrays)`);
    }

    if (BROWSER_SAFE_PREFIXES.some(prefix => rel.startsWith(prefix)) || BROWSER_SAFE_MC3D_FILES.has(rel)) {
      browserSafeChecked++;
      if (NODE_IMPORT_RX.test(noComments)) {
        issues.push(`Browser-safe module ${rel} must not import node:* built-in modules`);
      }
      if (hasUnguardedBufferRef(stripped)) {
        issues.push(`Browser-safe module ${rel} has unguarded Buffer reference (guard with typeof Buffer !== "undefined")`);
      }
    }

    if (SECTION_REQUIRED_PREFIXES.some(prefix => rel.startsWith(prefix))) {
      sectionChecked++;
      if (STRICT_ASSET_SECTION_PREFIXES.some(prefix => rel.startsWith(prefix))) {
        if (!STRICT_SECTION_MARKER_RX.test(src)) {
          issues.push(`Asset module ${rel} must contain "// @section <id> | <description>" anchor marker`);
        }
      } else if (FUNCTION_OR_CLASS_RX.test(stripped) && !SECTION_MARKER_RX.test(src)) {
        issues.push(`Missing // @section anchor marker in ${rel}`);
      }
    }
  }

  issues.push(...checkZeroDependencies(repoRoot));
  issues.push(...checkNoTrackedRuntimePaths(repoRoot));
  issues.push(...checkNoAdhocAssetHtml(repoRoot));
  issues.push(...checkAudioEntrySections(repoRoot));
  issues.push(...checkSchemaParity(repoRoot));
  const mdReport = checkMarkdownLinks(repoRoot);
  issues.push(...mdReport.issues);

  return {
    ok: issues.length === 0,
    checkedFiles: files.length,
    browserSafeChecked,
    sectionChecked,
    checkedMarkdown: mdReport.checkedMarkdown,
    issues
  };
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
  const result = checkRepoFiles(REPO_ROOT);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}
