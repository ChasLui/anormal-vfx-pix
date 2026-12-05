#!/usr/bin/env node
/**
 * Cross-platform zero-dependency repository hygiene & syntax gate.
 * - Verifies ESM syntax (`node --check`) across all source .js/.mjs files
 * - Blocks non-deterministic `Math.random()` in runtime SDK/app/site/scripts modules
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPTS_DIR, "..");

const SCAN_ROOTS = ["vfx-studio", "site", "scripts"];
const SKIP_DIRS = new Set(["projects", "node_modules", ".git", "dist-pages"]);
const DETERMINISM_SKIP_RX = /\.test\.m?js$/;

// @section collect_js_files | 递归收集需要校验的源 JS 与 MJS 文件
export function collectJsFiles(rootDir, out = []) {
  if (!fs.existsSync(rootDir)) return out;
  for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (ent.name.startsWith(".") || SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(rootDir, ent.name);
    if (ent.isDirectory()) collectJsFiles(full, out);
    else if (ent.isFile() && (ent.name.endsWith(".js") || ent.name.endsWith(".mjs"))) out.push(full);
  }
  return out;
}

// @section strip_comments_and_strings | 词法级剔除注释与单多行字符串字面量以精准扫描
function stripCommentsAndStrings(src) {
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
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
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

// @section check_repo_files | 执行全仓语法检查与确定性随机规范扫描
export function checkRepoFiles(repoRoot = REPO_ROOT) {
  const files = [];
  for (const rel of SCAN_ROOTS) {
    collectJsFiles(path.join(repoRoot, rel), files);
  }
  files.sort();
  const issues = [];
  for (const fp of files) {
    const rel = path.relative(repoRoot, fp).split(path.sep).join("/");
    const syntax = spawnSync(process.execPath, ["--check", fp], { encoding: "utf8" });
    if (syntax.status !== 0) {
      issues.push(`Syntax error in ${rel}: ${(syntax.stderr || syntax.stdout || "").trim()}`);
      continue;
    }
    if (!DETERMINISM_SKIP_RX.test(rel)) {
      const src = fs.readFileSync(fp, "utf8");
      const stripped = stripCommentsAndStrings(src);
      if (/\bMath\.random\s*\(/.test(stripped)) {
        issues.push(`Non-deterministic Math.random() found in ${rel}`);
      }
    }
  }
  return {
    ok: issues.length === 0,
    checkedFiles: files.length,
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
