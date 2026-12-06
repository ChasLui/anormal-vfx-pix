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
 *     index.html / site.css / site.js / webmcp-bridge.js / sw.js
 *     assets/*                     (from docs/assets/)
 *     studio/*                     (from vfx-studio/app/, full browser VFX Studio)
 *     sdk/{assets,audio,character,core,export,preview,schema,stage,storage,templates,webmcp}/
 *     sdk/mc3d/{compiler,glsl-templates,mesh-builder,pack-builder,python-templates}.js
 *     sdk/templates/index.json     (generated manifest of built-in templates)
 *     sdk/templates/bundle.json    (single-fetch bundle of all built-in templates)
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRegistry } from "../vfx-studio/sdk/assets/registry.js";
import { validateVfxFile } from "../vfx-studio/sdk/core/vfx-file.js";
import {
  CURATED_TEMPLATE_FILES,
  getTemplateById,
  getTemplateStats,
  iterateAllTemplates,
  listTemplateMeta
} from "../vfx-studio/sdk/templates/index.js";
import {
  NODE_IMPORT_RX,
  stripCommentsOnly,
  stripCommentsAndStrings,
  hasUnguardedBufferRef
} from "./check-repo.mjs";

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPTS_DIR, "..");

const BROWSER_SDK_SUBDIRS = ["assets", "audio", "character", "core", "export", "preview", "schema", "stage", "storage", "templates", "webmcp"];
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

const REGEX_AFTER_KEYWORDS = new Set([
  "return", "case", "throw", "delete", "void", "typeof", "yield", "await",
  "in", "instanceof", "new", "of", "else", "do", "export", "default"
]);
const STMT_COND_KEYWORDS = new Set(["if", "while", "for", "with"]);
const PUNCT_4 = new Set([">>>="]);
const PUNCT_3 = new Set(["===", "!==", ">>>", "<<=", ">>=", "**=", "&&=", "||=", "??=", "..."]);
const PUNCT_2 = new Set([
  "<=", ">=", "==", "!=", "++", "--", "<<", ">>", "**", "&&", "||", "??",
  "?.", "=>", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^="
]);
const MERGEABLE_PUNCT_PAIRS = new Set([
  "++", "--", "//", "/*", "<=", ">=", "==", "!=", "<<", ">>", "**", "&&",
  "||", "??", "?.", "=>", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", ".."
]);

// @section is_js_ident_start | 判断字符是否可作为 JS 标识符首字符
function isJsIdentStart(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || code === 95
    || code === 36
    || code === 35
    || code > 127
  );
}

// @section is_js_ident_part | 判断字符是否可作为 JS 标识符或数字续接字符
function isJsIdentPart(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57)
    || (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || code === 95
    || code === 36
    || code > 127
  );
}

// @section can_start_regex | 依据前一有效词元上下文判定斜杠是否为正则字面量
function canStartRegex(prevNonNl, prevPrevNonNl, lastClosedParenWasStmtCond) {
  if (!prevNonNl) return true;
  if (prevNonNl.type === "tpl_chunk") {
    return prevNonNl.value.endsWith("${");
  }
  if (prevNonNl.type === "ident") {
    const precededByDot = Boolean(prevPrevNonNl && prevPrevNonNl.type === "punct" && prevPrevNonNl.value === ".");
    return !precededByDot && REGEX_AFTER_KEYWORDS.has(prevNonNl.value);
  }
  if (prevNonNl.type === "num" || prevNonNl.type === "str" || prevNonNl.type === "regex") {
    return false;
  }
  if (prevNonNl.type === "punct") {
    if (prevNonNl.value === ")") return lastClosedParenWasStmtCond;
    if (prevNonNl.value === "]" || prevNonNl.value === "++" || prevNonNl.value === "--" || prevNonNl.value === ".") {
      return false;
    }
    return true;
  }
  return false;
}

// @section scan_template_chunk | 扫描模板字符串字面量片段并保留原样空白与插值边界
function scanTemplateChunk(src, startIdx, openPrefix) {
  const n = src.length;
  let i = startIdx;
  while (i < n) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      i += 1;
      return { value: openPrefix + src.slice(startIdx, i), nextIdx: i, entersExpr: false };
    }
    if (ch === "$" && src[i + 1] === "{") {
      i += 2;
      return { value: openPrefix + src.slice(startIdx, i), nextIdx: i, entersExpr: true };
    }
    i += 1;
  }
  return { value: openPrefix + src.slice(startIdx, n), nextIdx: n, entersExpr: false };
}

// @section tokenize_js | 零依赖词法分析 JS 源码并准确区分注释字符串模板与正则
function tokenizeJs(src) {
  const tokens = [];
  const n = src.length;
  let i = 0;
  let prevNonNl = null;
  let prevPrevNonNl = null;
  let lastClosedParenWasStmtCond = false;
  const parenStack = [];
  const braceStack = [];

  const pushTok = tok => {
    tokens.push(tok);
    if (tok.type !== "nl") {
      prevPrevNonNl = prevNonNl;
      prevNonNl = tok;
    }
  };

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    // Newlines (preserved for ASI safety)
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && next === "\n") i += 2;
      else i += 1;
      pushTok({ type: "nl", value: "\n" });
      continue;
    }

    // Horizontal whitespace
    if (ch === " " || ch === "\t" || ch === "\f" || ch === "\v" || ch === "\u00a0" || ch === "\ufeff") {
      i += 1;
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && src[i] !== "\n" && src[i] !== "\r") i += 1;
      continue;
    }

    // Block comment (preserve newline if comment spans multiple lines for ASI)
    if (ch === "/" && next === "*") {
      i += 2;
      let hasNewline = false;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n" || src[i] === "\r") hasNewline = true;
        i += 1;
      }
      i = Math.min(n, i + 2);
      if (hasNewline) pushTok({ type: "nl", value: "\n" });
      continue;
    }

    // Single or double quoted string literal
    if (ch === "'" || ch === "\"") {
      const start = i;
      const quote = ch;
      i += 1;
      while (i < n) {
        if (src[i] === "\\") {
          if (src[i + 1] === "\r" && src[i + 2] === "\n") i += 3;
          else i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      pushTok({ type: "str", value: src.slice(start, i) });
      continue;
    }

    // Template literal start
    if (ch === "`") {
      const chunk = scanTemplateChunk(src, i + 1, "`");
      i = chunk.nextIdx;
      pushTok({ type: "tpl_chunk", value: chunk.value });
      if (chunk.entersExpr) braceStack.push("tpl");
      continue;
    }

    // Closing brace: either ends template ${...} expression or normal block/object
    if (ch === "}") {
      const top = braceStack.pop();
      if (top === "tpl") {
        const chunk = scanTemplateChunk(src, i + 1, "}");
        i = chunk.nextIdx;
        pushTok({ type: "tpl_chunk", value: chunk.value });
        if (chunk.entersExpr) braceStack.push("tpl");
        continue;
      }
      i += 1;
      pushTok({ type: "punct", value: "}" });
      continue;
    }

    // Regex literal vs division operator
    if (ch === "/" && canStartRegex(prevNonNl, prevPrevNonNl, lastClosedParenWasStmtCond)) {
      let j = i + 1;
      let inClass = false;
      let validRegex = false;
      while (j < n) {
        const rc = src[j];
        if (rc === "\n" || rc === "\r") break;
        if (rc === "\\") {
          if (j + 1 < n && src[j + 1] !== "\n" && src[j + 1] !== "\r") {
            j += 2;
            continue;
          }
          break;
        }
        if (rc === "[") {
          inClass = true;
          j += 1;
          continue;
        }
        if (rc === "]" && inClass) {
          inClass = false;
          j += 1;
          continue;
        }
        if (rc === "/" && !inClass) {
          j += 1;
          while (j < n && /[a-zA-Z]/.test(src[j])) j += 1;
          validRegex = true;
          break;
        }
        j += 1;
      }
      if (validRegex) {
        pushTok({ type: "regex", value: src.slice(i, j) });
        i = j;
        continue;
      }
    }

    // Number literal (including .5, 0xff, 1.2e-3, 1_000n)
    if ((ch >= "0" && ch <= "9") || (ch === "." && next >= "0" && next <= "9")) {
      const start = i;
      if (ch === "0" && (next === "x" || next === "X" || next === "b" || next === "B" || next === "o" || next === "O")) {
        i += 2;
        while (i < n && /[0-9a-fA-F_]/.test(src[i])) i += 1;
      } else {
        while (i < n && /[0-9_]/.test(src[i])) i += 1;
        if (src[i] === ".") {
          i += 1;
          while (i < n && /[0-9_]/.test(src[i])) i += 1;
        }
        if (src[i] === "e" || src[i] === "E") {
          i += 1;
          if (src[i] === "+" || src[i] === "-") i += 1;
          while (i < n && /[0-9_]/.test(src[i])) i += 1;
        }
      }
      if (src[i] === "n") i += 1;
      pushTok({ type: "num", value: src.slice(start, i) });
      continue;
    }

    // Identifier or keyword
    if (isJsIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < n && isJsIdentPart(src[i])) i += 1;
      pushTok({ type: "ident", value: src.slice(start, i) });
      continue;
    }

    // Punctuators (longest match first)
    const s4 = src.slice(i, i + 4);
    if (PUNCT_4.has(s4)) {
      i += 4;
      pushTok({ type: "punct", value: s4 });
      continue;
    }
    const s3 = src.slice(i, i + 3);
    if (PUNCT_3.has(s3)) {
      i += 3;
      pushTok({ type: "punct", value: s3 });
      continue;
    }
    const s2 = src.slice(i, i + 2);
    if (PUNCT_2.has(s2)) {
      i += 2;
      pushTok({ type: "punct", value: s2 });
      continue;
    }

    if (ch === "{") {
      braceStack.push("brace");
    } else if (ch === "(") {
      const precededByDot = Boolean(prevPrevNonNl && prevPrevNonNl.type === "punct" && prevPrevNonNl.value === ".");
      const isStmtCond = Boolean(!precededByDot && prevNonNl && prevNonNl.type === "ident" && STMT_COND_KEYWORDS.has(prevNonNl.value));
      parenStack.push(isStmtCond);
    } else if (ch === ")") {
      lastClosedParenWasStmtCond = Boolean(parenStack.pop());
    }
    i += 1;
    pushTok({ type: "punct", value: ch });
  }

  return tokens;
}

// @section needs_js_space | 判断相邻两个 JS 词元拼接时是否必须保留分隔空格
function needsJsSpace(prev, curr) {
  if (!prev || !curr) return false;
  if (prev.type === "tpl_chunk" && prev.value.endsWith("${")) return false;
  if (curr.type === "tpl_chunk" && curr.value.startsWith("}")) return false;

  const lastCh = prev.value[prev.value.length - 1];
  const firstCh = curr.value[0];

  if (isJsIdentPart(lastCh) && isJsIdentPart(firstCh)) return true;
  if (prev.type === "num" && firstCh === ".") return true;
  if (prev.type === "ident" && curr.type === "regex") return true;
  if (lastCh === "+" && firstCh === "+") return true;
  if (lastCh === "-" && firstCh === "-") return true;
  if (lastCh === "/" && (firstCh === "/" || firstCh === "*")) return true;
  if (lastCh === "<" && firstCh === "!") return true;
  if (prev.value === "--" && firstCh === ">") return true;
  if (prev.type === "punct" && curr.type === "punct" && MERGEABLE_PUNCT_PAIRS.has(lastCh + firstCh)) {
    return true;
  }
  return false;
}

// @section minify_js_source | 安全压缩 JS 源码去除注释缩进与空行并保留 ASI 换行
export function minifyJsSource(src) {
  const tokens = tokenizeJs(src);
  const parts = [];
  let prevOnLine = null;
  let pendingNewline = false;

  for (const tok of tokens) {
    if (tok.type === "nl") {
      if (prevOnLine !== null) {
        pendingNewline = true;
        prevOnLine = null;
      }
      continue;
    }
    if (pendingNewline) {
      parts.push("\n");
      pendingNewline = false;
    } else if (prevOnLine !== null && needsJsSpace(prevOnLine, tok)) {
      parts.push(" ");
    }
    parts.push(tok.value);
    prevOnLine = tok;
  }
  if (parts.length > 0) parts.push("\n");
  return parts.join("");
}

// @section minify_css_source | 安全压缩 CSS 源码去除注释与冗余空白并保留字符串和算式
export function minifyCssSource(src) {
  const n = src.length;
  let out = "";
  let i = 0;
  let pendingSpace = false;

  const isTrimAround = ch => ch === "{" || ch === "}" || ch === ";" || ch === ",";

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    // CSS comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      i = Math.min(n, i + 2);
      if (out.length > 0) pendingSpace = true;
      continue;
    }

    // Quoted string literal
    if (ch === "\"" || ch === "'") {
      const quote = ch;
      const start = i;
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
      if (pendingSpace) {
        const last = out[out.length - 1];
        if (last && !isTrimAround(last) && last !== ":" && last !== "(") out += " ";
        pendingSpace = false;
      }
      out += src.slice(start, i);
      continue;
    }

    // Unquoted url(...) preserved verbatim so data: URIs are never altered
    if ((ch === "u" || ch === "U") && /^url\(/i.test(src.slice(i, i + 4))) {
      let j = i + 4;
      while (j < n && /\s/.test(src[j])) j += 1;
      if (src[j] !== "\"" && src[j] !== "'") {
        const urlStart = j;
        while (j < n && src[j] !== ")") {
          if (src[j] === "\\") j += 2;
          else j += 1;
        }
        const rawUrl = src.slice(urlStart, j).trim();
        if (pendingSpace) {
          const last = out[out.length - 1];
          if (last && !isTrimAround(last) && last !== ":" && last !== "(") out += " ";
          pendingSpace = false;
        }
        out += `url(${rawUrl})`;
        i = Math.min(n, j + 1);
        continue;
      }
    }

    // Collapse whitespace
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      while (i < n && (src[i] === " " || src[i] === "\t" || src[i] === "\n" || src[i] === "\r" || src[i] === "\f")) {
        i += 1;
      }
      if (out.length > 0) pendingSpace = true;
      continue;
    }

    // Drop redundant semicolon right before closing brace
    if (ch === "}" && out.endsWith(";")) {
      out = out.slice(0, -1);
      pendingSpace = false;
      out += "}";
      i += 1;
      continue;
    }

    if (pendingSpace) {
      const last = out[out.length - 1];
      const keepEmptyPropSpace = last === ":" && (ch === ";" || ch === "}");
      const dropBefore = (!keepEmptyPropSpace && isTrimAround(ch)) || ch === ")";
      const dropAfter = isTrimAround(last) || last === "(" || (last === ":" && !keepEmptyPropSpace);
      if (!dropBefore && !dropAfter) out += " ";
      pendingSpace = false;
    }

    out += ch;
    i += 1;
  }

  return out.trim() + (out.trim().length > 0 ? "\n" : "");
}

// @section unquote_js_string | 解包静态 ESM 模块路径字符串字面量
function unquoteJsString(raw) {
  if (!raw || raw.length < 2) return "";
  const quote = raw[0];
  if ((quote !== "\"" && quote !== "'") || raw[raw.length - 1] !== quote) return "";
  return raw.slice(1, -1);
}

// @section extract_static_esm_specifiers | 基于词法流提取静态 ESM import 与 export from 相对路径
function extractStaticEsmSpecifiers(jsSrc) {
  const tokens = tokenizeJs(jsSrc).filter(t => t.type !== "nl");
  const specs = [];
  const seen = new Set();

  const record = rawStr => {
    const spec = unquoteJsString(rawStr).trim();
    if (!spec || (!spec.startsWith("./") && !spec.startsWith("../"))) return;
    if (!seen.has(spec)) {
      seen.add(spec);
      specs.push(spec);
    }
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    if (prev && prev.type === "punct" && prev.value === ".") continue;

    if (tok.type === "ident" && tok.value === "import") {
      const next = tokens[i + 1];
      if (!next) break;
      if (next.type === "punct" && (next.value === "(" || next.value === ".")) continue;
      if (next.type === "str") {
        record(next.value);
        i += 1;
        continue;
      }
      let j = i + 1;
      while (j < tokens.length) {
        if (tokens[j].type === "punct" && tokens[j].value === ";") break;
        if (tokens[j].type === "ident" && tokens[j].value === "from" && tokens[j + 1]?.type === "str") {
          record(tokens[j + 1].value);
          i = j + 1;
          break;
        }
        j += 1;
      }
      continue;
    }

    if (tok.type === "ident" && tok.value === "export") {
      const next = tokens[i + 1];
      if (!next || next.type !== "punct" || (next.value !== "*" && next.value !== "{")) continue;
      let j = i + 1;
      if (next.value === "{") {
        while (j < tokens.length && !(tokens[j].type === "punct" && tokens[j].value === "}")) j += 1;
        j += 1;
      } else {
        j += 1;
        if (tokens[j]?.type === "ident" && tokens[j].value === "as") j += 2;
      }
      if (tokens[j]?.type === "ident" && tokens[j].value === "from" && tokens[j + 1]?.type === "str") {
        record(tokens[j + 1].value);
        i = j + 1;
      }
    }
  }
  return specs;
}

// @section trace_static_esm_graph | 广度优先追踪入口脚本的静态 ESM 依赖图并生成相对路径
function traceStaticEsmGraph(entryAbsPath, outDir, htmlDir) {
  const visited = new Set();
  const ordered = [];
  const queue = [{ abs: path.resolve(entryAbsPath), depth: 0 }];
  let maxDepth = 0;

  while (queue.length > 0) {
    const { abs, depth } = queue.shift();
    if (visited.has(abs)) continue;
    const relOut = path.relative(outDir, abs);
    if (relOut.startsWith("..") || path.isAbsolute(relOut)) continue;
    let src;
    let fd = -1;
    try {
      const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
      fd = fs.openSync(abs, openFlags);
      if (!fs.fstatSync(fd).isFile()) continue;
      src = fs.readFileSync(fd, "utf8");
    } catch {
      continue;
    } finally {
      if (fd !== -1) {
        try { fs.closeSync(fd); } catch {}
      }
    }

    visited.add(abs);
    if (depth > maxDepth) maxDepth = depth;
    let relFromHtml = path.relative(htmlDir, abs).split(path.sep).join("/");
    if (!relFromHtml.startsWith(".")) relFromHtml = `./${relFromHtml}`;
    ordered.push(relFromHtml);

    const specs = extractStaticEsmSpecifiers(src);
    for (const spec of specs) {
      const cleanSpec = spec.split(/[?#]/)[0];
      if (!cleanSpec) continue;
      const depAbs = path.resolve(path.dirname(abs), cleanSpec);
      if (!visited.has(depAbs)) {
        queue.push({ abs: depAbs, depth: depth + 1 });
      }
    }
  }

  return { hrefs: ordered, maxDepth };
}

// @section inject_preload_links | 向发布 HTML 头部自动注入 modulepreload 与数据预加载标签
function injectPreloadLinks(htmlPath, { modulePreloads = [], fetchPreloads = [] }, issues) {
  let html;
  try {
    html = fs.readFileSync(htmlPath, "utf8");
  } catch (err) {
    issues.push(`Failed to read HTML for preload injection (${path.basename(htmlPath)}): ${err.message}`);
    return 0;
  }

  const tags = [];
  for (const href of fetchPreloads) {
    const tag = `  <link rel="preload" href="${href}" as="fetch" crossorigin="anonymous" />`;
    if (!html.includes(`href="${href}"`)) tags.push(tag);
  }
  for (const href of modulePreloads) {
    const tag = `  <link rel="modulepreload" href="${href}" />`;
    if (!html.includes(`rel="modulepreload" href="${href}"`)) tags.push(tag);
  }
  if (tags.length === 0) return 0;

  const closeHeadRx = /<\/head>/i;
  if (!closeHeadRx.test(html)) {
    issues.push(`Missing </head> tag in ${path.basename(htmlPath)} for preload injection`);
    return 0;
  }
  const updated = html.replace(closeHeadRx, `${tags.join("\n")}\n</head>`);
  fs.writeFileSync(htmlPath, updated, "utf8");
  return tags.length;
}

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

// @section collect_files_by_ext | 递归收集发布目录中指定扩展名集合的文件路径
function collectFilesByExt(rootDir, extRx, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(rootDir, ent.name);
    if (ent.isDirectory()) {
      collectFilesByExt(full, extRx, out);
    } else if (ent.isFile() && extRx.test(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

// @section collect_all_dist_files | 递归收集发布目录全部文件的规范相对路径列表
function collectAllDistFiles(rootDir, baseDir = rootDir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(rootDir, ent.name);
    if (ent.isDirectory()) {
      collectAllDistFiles(full, baseDir, out);
    } else if (ent.isFile()) {
      const rel = path.relative(baseDir, full).split(path.sep).join("/");
      out.push({ rel, full });
    }
  }
  return out;
}

// @section compute_dist_content_hash | 基于排序后的发布目录文件内容计算确定性版本哈希
function computeDistContentHash(absOut) {
  const files = collectAllDistFiles(absOut).sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hash = crypto.createHash("sha256");
  for (const { rel, full } of files) {
    if (rel === "sw.js") continue;
    hash.update(rel);
    hash.update("\0");
    if (rel === "sdk/templates/index.json") {
      const text = fs.readFileSync(full, "utf8").replace(/"generatedAt"\s*:\s*"[^"]*"/, '"generatedAt":""');
      hash.update(text);
    } else {
      hash.update(fs.readFileSync(full));
    }
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

// @section stamp_service_worker | 将确定性缓存版本号与预热清单写入发布版 sw.js
function stampServiceWorker(absOut, cacheVersion, precachePaths, issues) {
  const swPath = path.join(absOut, "sw.js");
  let src;
  try {
    src = fs.readFileSync(swPath, "utf8");
  } catch (err) {
    issues.push(`Missing Service Worker dist-pages/sw.js: ${err.message}`);
    return false;
  }
  const versionRx = /const\s+CACHE_VERSION\s*=\s*"[^"]*"\s*;/;
  if (!versionRx.test(src)) {
    issues.push("Failed to locate CACHE_VERSION constant in sw.js");
    return false;
  }
  let stamped = src.replace(versionRx, `const CACHE_VERSION = "${cacheVersion}";`);
  const precacheRx = /const\s+PRECACHE_PATHS\s*=\s*\[[\s\S]*?\]\s*;/;
  if (precacheRx.test(stamped)) {
    stamped = stamped.replace(precacheRx, `const PRECACHE_PATHS = ${JSON.stringify(precachePaths)};`);
  }
  fs.writeFileSync(swPath, stamped, "utf8");
  return true;
}

// @section minify_dist_assets | 对发布目录内的 JS 与 CSS 副本执行无损压缩并统计字节数
function minifyDistAssets(absOut, { skipSw = false } = {}) {
  const stats = {
    jsFiles: 0,
    jsBytesBefore: 0,
    jsBytesAfter: 0,
    cssFiles: 0,
    cssBytesBefore: 0,
    cssBytesAfter: 0
  };
  const swAbs = path.join(absOut, "sw.js");
  const jsFiles = collectFilesByExt(absOut, /\.m?js$/).sort();
  for (const fp of jsFiles) {
    if (skipSw && fp === swAbs) continue;
    const raw = fs.readFileSync(fp, "utf8");
    const min = minifyJsSource(raw);
    stats.jsFiles += 1;
    stats.jsBytesBefore += Buffer.byteLength(raw, "utf8");
    stats.jsBytesAfter += Buffer.byteLength(min, "utf8");
    fs.writeFileSync(fp, min, "utf8");
  }

  const cssFiles = collectFilesByExt(absOut, /\.css$/).sort();
  for (const fp of cssFiles) {
    const raw = fs.readFileSync(fp, "utf8");
    const min = minifyCssSource(raw);
    stats.cssFiles += 1;
    stats.cssBytesBefore += Buffer.byteLength(raw, "utf8");
    stats.cssBytesAfter += Buffer.byteLength(min, "utf8");
    fs.writeFileSync(fp, min, "utf8");
  }
  return stats;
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

// @section read_html_attr | 从单个 HTML 标签属性串中提取指定属性值
function readHtmlAttr(attrText, attrName) {
  const rx = new RegExp(`(?:^|[\\s/])${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const m = attrText.match(rx);
  if (!m) return null;
  return (m[1] !== undefined ? m[1] : m[2] || "").trim();
}

// @section collect_html_local_refs | 线性扫描 HTML 校验严格 CSP 与本地及预加载资源引用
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
    if (tagName === "link") {
      const relAttr = (readHtmlAttr(attrText, "rel") || "").toLowerCase();
      const relTokens = relAttr.split(/\s+/).filter(Boolean);
      if (relTokens.includes("modulepreload") || relTokens.includes("preload")) {
        const href = readHtmlAttr(attrText, "href") || "";
        const cleanHref = href.split(/[?#]/)[0];
        if (!cleanHref) {
          issues.push(`Empty href in <link rel="${relAttr}"> inside ${relHtml}`);
        } else if (cleanHref.startsWith("/") || /^(?:https?:|data:|blob:)/i.test(cleanHref)) {
          issues.push(`Non-relative preload href "${href}" in ${relHtml} breaks subpath hosting`);
        } else {
          const resolved = path.resolve(path.dirname(htmlPath), cleanHref);
          const relTarget = path.relative(outDir, resolved);
          let okFile = false;
          if (!relTarget.startsWith("..") && !path.isAbsolute(relTarget)) {
            try {
              okFile = fs.statSync(resolved).isFile();
            } catch {
              okFile = false;
            }
          }
          if (!okFile) {
            issues.push(`Broken preload reference "${href}" in ${relHtml}`);
          }
        }
      }
    }
    i = j + 1;
  }

  const refRx = /\b(?:src|href)=(?:"([^"]+)"|'([^']+)')/gi;
  let match;
  while ((match = refRx.exec(html)) !== null) {
    const raw = (match[1] !== undefined ? match[1] : match[2] || "").trim();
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

// @section deep_equal_json | 递归校验磁盘核心模板与目录内嵌数据是否结构一致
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

// @section build_pages | 生成 GitHub Pages 静态发布目录、预加载图、压缩产物与版本化 SW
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

  // Generate compact 2,600+ template manifest (index.json) and lightweight 26-curated bundle.json (~36 KB)
  const templatesDir = path.join(absOut, "sdk", "templates");
  let templateFiles = [];
  try {
    templateFiles = fs.readdirSync(templatesDir).filter(f => f.endsWith(".vfx.json")).sort();
  } catch {
    templateFiles = [];
  }
  const registry = createRegistry([]);
  const templateBundleMap = {};

  for (const file of templateFiles) {
    const fp = path.join(templatesDir, file);
    try {
      const obj = JSON.parse(fs.readFileSync(fp, "utf8"));
      if (check) {
        const res = validateVfxFile(obj, registry);
        if (!res.ok) issues.push(`Invalid curated template ${file}: ${res.errors.join("; ")}`);
        const catalogObj = getTemplateById(file);
        if (!catalogObj || !deepEqualJson(obj, catalogObj)) {
          issues.push(`Curated template parity mismatch between disk and catalog: ${file}`);
        }
      }
      templateBundleMap[file] = obj;
    } catch (err) {
      issues.push(`Failed to parse template ${file}: ${err.message}`);
    }
  }

  const tplStats = getTemplateStats();
  const allTemplates = listTemplateMeta().templates;
  if (check) {
    const seenIds = new Set();
    const seenDataIds = new Set();
    const seenNames = new Set();
    let validatedCount = 0;
    for (const { meta, data } of iterateAllTemplates()) {
      validatedCount++;
      if (seenIds.has(meta.id)) issues.push(`Duplicate template id in catalog: ${meta.id}`);
      seenIds.add(meta.id);
      if (seenDataIds.has(meta.dataId)) issues.push(`Duplicate template dataId in catalog: ${meta.dataId}`);
      seenDataIds.add(meta.dataId);
      if (seenNames.has(meta.name)) issues.push(`Duplicate template name in catalog: ${meta.name}`);
      seenNames.add(meta.name);
      const res = validateVfxFile(data, registry);
      if (!res.ok) issues.push(`Invalid catalog template ${meta.id}: ${res.errors.join("; ")}`);
    }
    if (validatedCount !== allTemplates.length) {
      issues.push(`Catalog metadata count (${allTemplates.length}) != iterated count (${validatedCount})`);
    }
  }

  let pkgVersion = "1.0.0";
  try {
    const pkgObj = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    if (pkgObj?.version) pkgVersion = pkgObj.version;
  } catch { /* fallback to default version */ }
  const assetStats = registry.getStats();
  const manifest = {
    version: pkgVersion,
    generatedAt: new Date().toISOString(),
    counts: {
      templates: tplStats.total,
      pixelTemplates: tplStats.pixel,
      mc3dTemplates: tplStats.mc3d,
      curatedTemplates: tplStats.curated,
      assets: assetStats.total,
      curatedAssets: assetStats.curated,
      bodies: assetStats.byType.body.total,
      textures: assetStats.byType.texture.total,
      traits: assetStats.byType.trait.total,
      elements: assetStats.byType.element.total,
      palettes: assetStats.byType.palette.total,
      mcShaders: assetStats.byType.mc_shader.total,
      mcPostFx: assetStats.byType.mc_postfx.total
    },
    facets: tplStats.facets,
    templates: allTemplates.map(t => ({
      file: t.file,
      id: t.id,
      ...(t.dataId && t.dataId !== t.id ? { dataId: t.dataId } : {}),
      name: t.name,
      pipeline: t.pipeline,
      category: t.category,
      subtype: t.subtype,
      elements: t.elements,
      paletteId: t.paletteId,
      playback: t.playback,
      nodes: t.nodes,
      ...(t.curated ? { curated: true } : {})
    }))
  };
  fs.writeFileSync(path.join(templatesDir, "index.json"), JSON.stringify(manifest) + "\n", "utf8");
  fs.writeFileSync(
    path.join(templatesDir, "bundle.json"),
    JSON.stringify({ version: pkgVersion, templates: templateBundleMap }),
    "utf8"
  );
  fs.writeFileSync(path.join(absOut, ".nojekyll"), "", "utf8");
  copiedFiles += 3;

  // Trace static ESM import graphs and inject modulepreload (templates load via sdk/templates/index.js ESM)
  const siteGraph = traceStaticEsmGraph(path.join(absOut, "site.js"), absOut, absOut);
  const studioGraph = traceStaticEsmGraph(path.join(studioOutDir, "main.js"), absOut, studioOutDir);

  injectPreloadLinks(
    path.join(absOut, "index.html"),
    {
      modulePreloads: siteGraph.hrefs,
      fetchPreloads: []
    },
    issues
  );
  injectPreloadLinks(
    studioIndexPath,
    {
      modulePreloads: studioGraph.hrefs,
      fetchPreloads: []
    },
    issues
  );

  // Minify emitted JS and CSS files (excluding sw.js until version hash is stamped)
  const minifyStats = minifyDistAssets(absOut, { skipSw: true });

  // Compute deterministic content hash across dist-pages and stamp versioned sw.js
  const contentHash = computeDistContentHash(absOut);
  const cacheVersion = `vfx-pages-${contentHash}`;
  const precacheSet = new Set([
    "./",
    "./index.html",
    "./site.css",
    "./studio/",
    "./studio/index.html",
    "./studio/styles.css",
    "./studio/bake-worker.js",
    "./sdk/storage/opfs-worker.js"
  ]);
  for (const href of siteGraph.hrefs) precacheSet.add(href);
  for (const href of studioGraph.hrefs) {
    const absTarget = path.resolve(studioOutDir, href);
    const relFromOut = path.relative(absOut, absTarget).split(path.sep).join("/");
    if (relFromOut && !relFromOut.startsWith("..")) precacheSet.add(`./${relFromOut}`);
  }
  const siteWebMcpPath = path.join(absOut, "webmcp-bridge.js");
  if (fs.existsSync(siteWebMcpPath)) {
    const siteWebMcpGraph = traceStaticEsmGraph(siteWebMcpPath, absOut, absOut);
    for (const href of siteWebMcpGraph.hrefs) precacheSet.add(href);
  }
  const studioWebMcpPath = path.join(studioOutDir, "webmcp-bridge.js");
  if (fs.existsSync(studioWebMcpPath)) {
    const studioWebMcpGraph = traceStaticEsmGraph(studioWebMcpPath, absOut, studioOutDir);
    for (const href of studioWebMcpGraph.hrefs) {
      const absTarget = path.resolve(studioOutDir, href);
      const relFromOut = path.relative(absOut, absTarget).split(path.sep).join("/");
      if (relFromOut && !relFromOut.startsWith("..")) precacheSet.add(`./${relFromOut}`);
    }
  }
  const swStamped = stampServiceWorker(absOut, cacheVersion, [...precacheSet], issues);
  if (swStamped) {
    const swPath = path.join(absOut, "sw.js");
    const rawSw = fs.readFileSync(swPath, "utf8");
    const minSw = minifyJsSource(rawSw);
    minifyStats.jsFiles += 1;
    minifyStats.jsBytesBefore += Buffer.byteLength(rawSw, "utf8");
    minifyStats.jsBytesAfter += Buffer.byteLength(minSw, "utf8");
    fs.writeFileSync(swPath, minSw, "utf8");
  }

  if (check) {
    if (templateFiles.length < CURATED_TEMPLATE_FILES.length) {
      issues.push(`Expected at least ${CURATED_TEMPLATE_FILES.length} curated template files on disk, found ${templateFiles.length}`);
    }
    if (tplStats.total < 2600) {
      issues.push(`Expected at least 2600 built-in templates, found ${tplStats.total}`);
    }
    if (tplStats.pixel < 2200) {
      issues.push(`Expected at least 2200 built-in 2D pixel templates, found ${tplStats.pixel}`);
    }
    if (tplStats.mc3d < 400) {
      issues.push(`Expected at least 400 built-in MC3D templates, found ${tplStats.mc3d}`);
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
    issues.push(...inspectHtmlFile(studioIndexPath, absOut));

    // Verify EVERY minified JS/MJS file in dist-pages passes `node --check`
    const allDistJsFiles = collectFilesByExt(absOut, /\.m?js$/).sort();
    for (const jsPath of allDistJsFiles) {
      checkSyntaxFile(absOut, jsPath, issues);
    }

    issues.push(...scanBrowserSdkNodeImports(path.join(absOut, "sdk"), [...BROWSER_SDK_SUBDIRS, "mc3d"], "sdk/"));
    issues.push(...scanBrowserSdkNodeImports(studioOutDir, [""], "studio/"));
    for (const requiredFile of ["webmcp-bridge.js", "sdk/webmcp/index.js", "sdk/storage/index.js", "sdk/storage/opfs-worker.js"]) {
      try {
        if (!fs.statSync(path.join(absOut, requiredFile)).isFile()) {
          issues.push(`Missing required browser runtime asset in dist-pages: ${requiredFile}`);
        }
      } catch {
        issues.push(`Missing required browser runtime asset in dist-pages: ${requiredFile}`);
      }
    }
    for (const rootScript of ["site.js", "webmcp-bridge.js", "sw.js"]) {
      const rootJsPath = path.join(absOut, rootScript);
      try {
        const rootSrc = fs.readFileSync(rootJsPath, "utf8");
        if (NODE_IMPORT_RX.test(stripCommentsOnly(rootSrc))) {
          issues.push(`Browser-copied ${rootScript} must not import node:* built-in modules`);
        }
        if (hasUnguardedBufferRef(stripCommentsAndStrings(rootSrc))) {
          issues.push(`Browser-copied ${rootScript} has unguarded Buffer reference (guard with typeof Buffer !== "undefined")`);
        }
        if (rootScript === "sw.js" && !/vfx-pages-[0-9a-f]{12}/.test(rootSrc)) {
          issues.push("Browser-copied sw.js is missing deterministic stamped CACHE_VERSION");
        }
      } catch { /* already reported by checkSyntaxFile / stampServiceWorker */ }
    }
  }

  return {
    ok: issues.length === 0,
    outDir: absOut,
    files: copiedFiles,
    studioFiles,
    mc3dFiles,
    templates: tplStats.total,
    curatedTemplates: templateFiles.length,
    cacheVersion,
    preloads: {
      site: siteGraph.hrefs.length,
      siteMaxDepth: siteGraph.maxDepth,
      studio: studioGraph.hrefs.length,
      studioMaxDepth: studioGraph.maxDepth
    },
    minify: minifyStats,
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
