/**
 * Zero-dependency Context Engineering module for AI VFX Surgical Editing:
 * 1. `indexModuleSections(source)`: Splits any generated ESM VFX plugin into semantic sections
 *    (imports/header, helper functions, export default metadata, draw/sample/apply/decorate sub-phases, audioFx sub-phases).
 * 2. `formatOutline(sections)`: Produces a compact ~30-50 line structural map (~500 tokens) for fast LLM targeting.
 * 3. `extractFocusedContext(source, sections, selectedIds)`: Extracts ONLY targeted sections (+ imports/meta & 4-line buffer),
 *    collapsing unrelated sections (like 270-line `audioFx` during visual edits) into 1-line placeholders.
 * 4. `parseAndApplyPatches(source, llmText)`: Applies `<<<SEARCH ... === ... >>>` incremental patches deterministically
 *    with exact match first and line-trimmed indentation-tolerant fallback.
 */

// @section scan_line_braces | 忽略注释与字符串扫描单行花括号净深度变化
function scanLineBraces(line, state) {
  let delta = 0;
  let hasOpen = false;
  let inSingle = false;
  let inDouble = false;
  let inBlock = Boolean(state?.inBlockComment);
  let inTemplate = Boolean(state?.inTemplate);

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];

    if (inBlock) {
      if (ch === "*" && next === "/") {
        inBlock = false;
        i++;
      }
      continue;
    }

    if (inSingle) {
      if (ch === "\\") { i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }

    if (inDouble) {
      if (ch === "\\") { i++; continue; }
      if (ch === "\"") inDouble = false;
      continue;
    }

    if (inTemplate) {
      if (ch === "\\") { i++; continue; }
      if (ch === "`") inTemplate = false;
      continue;
    }

    if (ch === "/" && next === "/") break;
    if (ch === "/" && next === "*") {
      inBlock = true;
      i++;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === "\"") { inDouble = true; continue; }
    if (ch === "`") { inTemplate = true; continue; }

    if (ch === "{") {
      delta++;
      hasOpen = true;
    } else if (ch === "}") {
      delta--;
    }
  }

  if (state) {
    state.inBlockComment = inBlock;
    state.inTemplate = inTemplate;
  }
  return { delta, hasOpen };
}

// @section find_block_end | 追踪代码块闭合花括号并返回结束行索引
function findBlockEnd(lines, startIdx) {
  let depth = 0;
  let seenOpen = false;
  const state = { inBlockComment: false, inTemplate: false };
  for (let i = startIdx; i < lines.length; i++) {
    const { delta, hasOpen } = scanLineBraces(lines[i], state);
    if (hasOpen) seenOpen = true;
    depth += delta;
    if (seenOpen && depth <= 0) return i;
  }
  return lines.length - 1;
}

const AT_SECTION_RX = /^\s*\/\/\s*@section\s+([a-zA-Z0-9_.:-]+)(?:\s*\|\s*(.+?))?\s*$/;

// @section split_method_subsections | 按锚点注释或长度切分方法内部语义子区段
function splitMethodSubsections(lines, methodName, startIdx, endIdx) {
  // Priority 1: Explicit `// @section <id> | <brief description>` anchors
  const atMarkers = [];
  for (let i = startIdx + 1; i < endIdx; i++) {
    const m = lines[i].match(AT_SECTION_RX);
    if (m) {
      const id = m[1].trim();
      const desc = (m[2] || id).trim().slice(0, 64);
      atMarkers.push({ lineIdx: i, id, desc });
    }
  }
  if (atMarkers.length >= 1) {
    const subs = [];
    if (atMarkers[0].lineIdx > startIdx + 1) {
      subs.push({
        id: `${methodName}:init`,
        label: `${methodName} 初始化`,
        kind: methodName,
        startLine: startIdx + 1,
        endLine: atMarkers[0].lineIdx,
        preview: lines[startIdx].trim()
      });
    }
    for (let k = 0; k < atMarkers.length; k++) {
      const s = (k === 0 && atMarkers[0].lineIdx === startIdx + 1) ? startIdx : atMarkers[k].lineIdx;
      const e = k + 1 < atMarkers.length ? atMarkers[k + 1].lineIdx - 1 : endIdx;
      const secId = atMarkers[k].id.includes(":") ? atMarkers[k].id : `${methodName}:${atMarkers[k].id}`;
      subs.push({
        id: secId,
        label: atMarkers[k].desc,
        kind: methodName,
        startLine: s + 1,
        endLine: e + 1,
        preview: ""
      });
    }
    return subs;
  }

  // Priority 2: Legacy `// === PHASE ... ===` headings
  const headingRx = /^\s*\/\/\s*(?:={3,}|-{3,}|PHASE\s*\d+|段\s*\d+|Step\s*\d+|PART\s*\d+)\s*(.*?)\s*(?:={3,}|-{3,})?\s*$/i;
  const markers = [];

  for (let i = startIdx + 1; i < endIdx; i++) {
    const m = lines[i].match(headingRx);
    if (m) {
      const rawTitle = (m[1] || lines[i].replace(/^\s*\/\/\s*/, "")).replace(/[=-]{2,}/g, "").trim();
      if (rawTitle.length >= 2) {
        markers.push({ lineIdx: i, title: rawTitle.slice(0, 36) });
      }
    }
  }

  // If method has clear comment phase headings, split by them
  if (markers.length >= 2) {
    const subs = [];
    if (markers[0].lineIdx > startIdx + 1) {
      subs.push({
        id: `${methodName}:init`,
        label: `${methodName} 初始化`,
        kind: methodName,
        startLine: startIdx + 1,
        endLine: markers[0].lineIdx,
        preview: lines[startIdx].trim()
      });
    }
    for (let k = 0; k < markers.length; k++) {
      const s = markers[k].lineIdx;
      const e = k + 1 < markers.length ? markers[k + 1].lineIdx - 1 : endIdx;
      subs.push({
        id: `${methodName}:${markers[k].title}`,
        label: `${methodName} · ${markers[k].title}`,
        kind: methodName,
        startLine: s + 1,
        endLine: e + 1,
        preview: lines[s].trim()
      });
    }
    return subs;
  }

  // Fallback: if method is long (> 90 lines) without headings, split into ~65-line chunks
  const len = endIdx - startIdx + 1;
  if (len > 90) {
    const subs = [];
    let part = 1;
    for (let s = startIdx; s <= endIdx; s += 65) {
      const e = Math.min(endIdx, s + 64);
      subs.push({
        id: `${methodName}:part${part}`,
        label: `${methodName} 第${part}段`,
        kind: methodName,
        startLine: s + 1,
        endLine: e + 1,
        preview: lines[s].trim().slice(0, 72)
      });
      part++;
    }
    return subs;
  }

  return [{
    id: methodName,
    label: `${methodName}()`,
    kind: methodName,
    startLine: startIdx + 1,
    endLine: endIdx + 1,
    preview: lines[startIdx].trim().slice(0, 72)
  }];
}

// @section index_module_sections | 解析生成模块源码为不重叠的语义区块列表
/**
 * Parse a generated ESM VFX file into non-overlapping semantic sections (1-based inclusive line numbers).
 */
export function indexModuleSections(source) {
  const raw = typeof source === "string" ? source : "";
  if (!raw.trim()) return [];
  const lines = raw.split(/\r?\n/);
  const sections = [];
  let i = 0;

  const TOP_FN_RX = /^(?:export\s+)?(?:async\s+)?function\s+([a-zA-Z0-9_$]+)\s*\(/;
  const EXPORT_DEFAULT_RX = /^export\s+default\s*(?:\(?\s*\{|$)/;

  // 1. Collect leading imports / top-level constants before first function or export default
  const firstDeclIdx = lines.findIndex(l => EXPORT_DEFAULT_RX.test(l) || TOP_FN_RX.test(l));
  const firstIsFn = firstDeclIdx >= 0 && TOP_FN_RX.test(lines[firstDeclIdx]);
  const headerEndIdx = (firstIsFn && firstDeclIdx > 0 && AT_SECTION_RX.test(lines[firstDeclIdx - 1]))
    ? firstDeclIdx - 1
    : firstDeclIdx;
  if (headerEndIdx > 0) {
    sections.push({
      id: "imports_and_header",
      label: "导入与顶部常量",
      kind: "header",
      startLine: 1,
      endLine: headerEndIdx,
      preview: lines[0]?.trim().slice(0, 80) || ""
    });
    i = firstDeclIdx;
  }

  // 2. Scan top-level functions & `export default { ... }`
  while (i < lines.length) {
    const line = lines[i];

    const fnMatch = line.match(TOP_FN_RX);
    if (fnMatch) {
      const endIdx = findBlockEnd(lines, i);
      // Check if line immediately above has `// @section <id> | <desc>`
      const prevAt = i > 0 ? lines[i - 1].match(AT_SECTION_RX) : null;
      const secStart = prevAt ? i - 1 : i;
      const atId = prevAt ? prevAt[1].trim() : `fn:${fnMatch[1]}`;
      const atDesc = prevAt ? (prevAt[2] || atId).trim().slice(0, 64) : `辅助函数 ${fnMatch[1]}()`;
      sections.push({
        id: atId,
        label: atDesc,
        kind: "helper",
        startLine: secStart + 1,
        endLine: endIdx + 1,
        preview: prevAt ? "" : line.trim().slice(0, 84)
      });
      i = endIdx + 1;
      continue;
    }

    if (/^export\s+default\s*\(?\s*\{/.test(line)
      || (/^export\s+default\s*$/.test(line) && i + 1 < lines.length && /^\s*\{/.test(lines[i + 1]))) {
      const exportEnd = findBlockEnd(lines, i);
      // Scan methods inside `export default { ... }`
      const methodStarts = [];
      let depth = 0;
      const braceState = { inBlockComment: false, inTemplate: false };
      for (let j = i; j <= exportEnd; j++) {
        const l = lines[j];
        if (depth === 1 && !braceState.inBlockComment && !braceState.inTemplate) {
          const mm = l.match(/^\s*(draw|sample|apply|decorate|audioFx|timeline)\s*(?:\(|:\s*(?:async\s+)?function\b|:\s*\([^)]*\)\s*=>\s*\{)/);
          if (mm) {
            const probeState = { inBlockComment: false, inTemplate: false };
            const firstScan = scanLineBraces(l, probeState);
            const nextHasBrace = !firstScan.hasOpen && j + 1 <= exportEnd && /^\s*\{/.test(lines[j + 1]);
            if (firstScan.hasOpen || nextHasBrace) {
              const mEnd = findBlockEnd(lines, j);
              methodStarts.push({ name: mm[1], startIdx: j, endIdx: mEnd });
              j = mEnd;
              continue;
            }
          }
        }
        depth += scanLineBraces(l, braceState).delta;
      }

      // Metadata block (export default { id, name, description, ... } before first method)
      const firstMethodStart = methodStarts.length ? methodStarts[0].startIdx : exportEnd;
      if (firstMethodStart > i) {
        sections.push({
          id: "meta",
          label: "资产元数据 (id/name/description/durationSec/audio)",
          kind: "meta",
          startLine: i + 1,
          endLine: firstMethodStart,
          preview: lines.slice(i, Math.min(i + 5, firstMethodStart)).map(s => s.trim()).join(" ").slice(0, 90)
        });
      }

      for (const m of methodStarts) {
        const subs = splitMethodSubsections(lines, m.name, m.startIdx, m.endIdx);
        sections.push(...subs);
      }

      i = exportEnd + 1;
      continue;
    }

    i++;
  }

  if (!sections.length) {
    sections.push({
      id: "module",
      label: "完整模块源码",
      kind: "module",
      startLine: 1,
      endLine: lines.length,
      preview: lines[0]?.trim().slice(0, 80) || ""
    });
  }

  // Deduplicate section IDs if any collision occurred
  const seen = new Map();
  for (const s of sections) {
    s.lineCount = Math.max(1, s.endLine - s.startLine + 1);
    const n = seen.get(s.id) || 0;
    seen.set(s.id, n + 1);
    if (n > 0) s.id = `${s.id}#${n + 1}`;
  }
  return sections;
}

// @section format_outline | 将区块列表格式化为供定位模型阅读的紧凑大纲
/**
 * Format compact structural outline (~30-50 lines) for Pass A LLM locator.
 */
export function formatOutline(sections) {
  if (!Array.isArray(sections)) return "";
  return sections
    .map(s => `[${s.id}] L${s.startLine}-L${s.endLine} (${s.lineCount}L) | ${s.label}${s.preview ? ` :: ${s.preview}` : ""}`)
    .join("\n");
}

// @section extract_focused_context | 仅提取选中区块并折叠无关代码段落以节省上下文
/**
 * Build focused source context containing ONLY selected sections (+ imports & meta),
 * collapsing all unselected sections into 1-line placeholders.
 */
export function extractFocusedContext(source, sections, selectedIds = []) {
  const raw = String(source || "");
  if (!raw || !Array.isArray(sections) || !sections.length) return raw;
  const lines = raw.split(/\r?\n/);
  const wanted = new Set(["imports_and_header", "meta", ...(Array.isArray(selectedIds) ? selectedIds : [])]);

  // Expand line ranges with 3-line safety margin around each wanted section
  const keep = new Uint8Array(lines.length);
  for (const s of sections) {
    if (!wanted.has(s.id)) continue;
    const s0 = Math.max(0, s.startLine - 1 - 2);
    const s1 = Math.min(lines.length - 1, s.endLine - 1 + 2);
    for (let k = s0; k <= s1; k++) keep[k] = 1;
  }

  const out = [];
  let skipping = false;
  let skipStart = 0;

  const flushSkip = endIdx => {
    if (!skipping) return;
    const skippedSec = sections
      .filter(s => s.startLine - 1 >= skipStart && s.endLine - 1 <= endIdx)
      .map(s => s.id);
    const tag = skippedSec.length ? ` (${skippedSec.join(", ")})` : "";
    out.push(`// ... [L${skipStart + 1}-L${endIdx + 1} omitted: ${endIdx - skipStart + 1} lines${tag}] ...`);
    skipping = false;
  };

  for (let idx = 0; idx < lines.length; idx++) {
    if (keep[idx]) {
      flushSkip(idx - 1);
      out.push(lines[idx]);
    } else if (!skipping) {
      skipping = true;
      skipStart = idx;
    }
  }
  flushSkip(lines.length - 1);
  return out.join("\n");
}

// @section extract_line_window | 提取指定行号上下邻域代码用于精准排错修复
/**
 * Extract ±radius lines around a 1-based line number for focused error repair.
 */
export function extractLineWindow(source, centerLine, radius = 25) {
  const lines = String(source || "").split(/\r?\n/);
  const safeRadius = Math.max(0, Math.floor(Number.isFinite(Number(radius)) ? Number(radius) : 25));
  const c = Math.max(1, Math.min(lines.length, Math.floor(Number(centerLine)) || 1));
  const a = Math.max(1, c - safeRadius);
  const b = Math.min(lines.length, c + safeRadius);
  return lines.slice(a - 1, b).map((l, idx) => `${a + idx}: ${l}`).join("\n");
}

// @section parse_and_apply_patches | 解析并确定性应用搜索替换增量补丁块
/**
 * Parse `<<<SEARCH ... === ... >>>` patch blocks from LLM output and apply them to `source`.
 * Supports exact substring match first, then LF-normalized match, then line-trimmed indentation-tolerant match.
 */
export function parseAndApplyPatches(source, llmText) {
  const orig = String(source ?? "");
  const eol = orig.includes("\r\n") ? "\r\n" : "\n";
  const text = String(llmText || "");
  const rx = /<<<SEARCH[ \t]*\r?\n([\s\S]*?)\r?\n===[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?>>>/g;
  const patches = [];
  let m;
  while ((m = rx.exec(text)) !== null) {
    patches.push({ search: m[1], replace: m[2] ?? "" });
  }
  if (!patches.length) {
    return {
      ok: false,
      code: orig,
      appliedCount: 0,
      error: "No valid <<<SEARCH ... === ... >>> patch blocks found in model output"
    };
  }

  let current = orig;
  const failed = [];

  for (let pIdx = 0; pIdx < patches.length; pIdx++) {
    const { search, replace } = patches[pIdx];
    if (!search.trim()) {
      failed.push(`Patch #${pIdx + 1}: empty SEARCH block`);
      continue;
    }

    // 1. Exact match
    const exactPos = current.indexOf(search);
    if (exactPos !== -1) {
      current = current.slice(0, exactPos) + replace + current.slice(exactPos + search.length);
      continue;
    }

    // 2. Line-ending normalized exact match (handles CRLF vs LF mismatch)
    const normCurrent = current.replace(/\r\n/g, "\n");
    const normSearch = search.replace(/\r\n/g, "\n");
    const normPos = normCurrent.indexOf(normSearch);
    if (normPos !== -1) {
      const normReplace = replace.replace(/\r\n/g, "\n");
      const patched = normCurrent.slice(0, normPos) + normReplace + normCurrent.slice(normPos + normSearch.length);
      current = eol === "\r\n" ? patched.replace(/\n/g, "\r\n") : patched;
      continue;
    }

    // 3. Line-trimmed indentation-tolerant match
    const srcLines = current.split(/\r?\n/);
    const patLines = search.split(/\r?\n/).map(l => l.trim());
    let matchStart = -1;
    for (let i = 0; i <= srcLines.length - patLines.length; i++) {
      let ok = true;
      for (let j = 0; j < patLines.length; j++) {
        if (srcLines[i + j].trim() !== patLines[j]) { ok = false; break; }
      }
      if (ok) { matchStart = i; break; }
    }

    if (matchStart !== -1) {
      const repLines = replace === "" ? [] : replace.split(/\r?\n/);
      srcLines.splice(matchStart, patLines.length, ...repLines);
      current = srcLines.join(eol);
      continue;
    }

    failed.push(`Patch #${pIdx + 1}: SEARCH text did not match source ("${search.split(/\r?\n/)[0].trim().slice(0, 60)}...")`);
  }

  if (failed.length) {
    return {
      ok: false,
      code: current,
      appliedCount: patches.length - failed.length,
      error: failed.join("; ")
    };
  }

  return { ok: true, code: current, appliedCount: patches.length };
}
