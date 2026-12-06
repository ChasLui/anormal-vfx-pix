/**
 * Sync the SDK into the Agent Skill copies (generated, gitignored):
 *   .agents/skills/craft-pixel-vfx-composable/sdk   (canonical skill runtime)
 *   .claude/skills/craft-pixel-vfx-composable       (Claude Code discovery)
 *
 * Usage: node vfx-studio/sdk/cli/sync-skill.mjs [--check] [--no-claude] [--help]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLI_DIR = path.dirname(fileURLToPath(import.meta.url));
const SDK_ROOT = path.resolve(CLI_DIR, "..");
const STUDIO_DIR = path.resolve(SDK_ROOT, "..");
const REPO_ROOT = path.resolve(STUDIO_DIR, "..");
const SKILL_SRC = path.join(REPO_ROOT, ".agents", "skills", "craft-pixel-vfx-composable");
const AGENTS_SDK = path.join(SKILL_SRC, "sdk");
const CLAUDE_SKILL = path.join(REPO_ROOT, ".claude", "skills", "craft-pixel-vfx-composable");

const IGNORED_NAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
const USAGE = [
  "Sync VFX Studio SDK into Agent Skill runtime copies.",
  "Usage: node vfx-studio/sdk/cli/sync-skill.mjs [--check] [--no-claude] [--help]",
  "  --check      Compare trees without modifying files (exit 1 if out of sync)",
  "  --no-claude  Skip .claude/skills/craft-pixel-vfx-composable copy",
  "  --help, -h   Show this help message"
].join("\n");

// @section is_ignored_name | 判断文件名是否为测试、系统垃圾或同步临时文件
function isIgnoredName(name) {
  return (
    !name
    || IGNORED_NAMES.has(name)
    || name.endsWith(".test.mjs")
    || name.startsWith(".vfx-sync-")
    || name.includes(".tmp.")
  );
}

// @section is_runtime_path | 过滤无需同步的测试文件、符号链接与临时项
function isRuntimePath(sourcePath) {
  const base = path.basename(sourcePath);
  if (isIgnoredName(base)) return false;
  try {
    if (fs.lstatSync(sourcePath).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  return true;
}

// @section to_posix_rel | 将相对路径规范化为跨平台正斜杠格式
function toPosixRel(base, full) {
  return path.relative(base, full).split(path.sep).join("/");
}

// @section walk_runtime_files | 递归枚举目录下所有有效运行时文件
function walk(dir, base = dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return out;
    throw err;
  }
  for (const ent of entries) {
    if (isIgnoredName(ent.name) || ent.isSymbolicLink()) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, base, out);
    else if (ent.isFile()) out.push(toPosixRel(base, full));
  }
  return out;
}

// @section compare_tree | 精确比对源目录与目标目录的文件完整性
export function compareTree(sourceDir, targetDir) {
  const sourceFiles = walk(sourceDir).sort();
  const targetFiles = walk(targetDir).sort();
  const sourceSet = new Set(sourceFiles);
  const missing = [];
  const stale = [];
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  for (const rel of sourceFiles) {
    const target = path.join(targetDir, rel);
    let fd = -1;
    let targetBuf;
    try {
      fd = fs.openSync(target, openFlags);
      if (!fs.fstatSync(fd).isFile()) {
        stale.push(rel);
        continue;
      }
      targetBuf = fs.readFileSync(fd);
    } catch (err) {
      if (err?.code === "ENOENT") missing.push(rel);
      else stale.push(rel);
      continue;
    } finally {
      if (fd >= 0) {
        try { fs.closeSync(fd); } catch {}
      }
    }
    try {
      if (!fs.readFileSync(path.join(sourceDir, rel)).equals(targetBuf)) {
        stale.push(rel);
      }
    } catch {
      stale.push(rel);
    }
  }
  const extra = targetFiles.filter(rel => !sourceSet.has(rel));
  return {
    ok: missing.length === 0 && stale.length === 0 && extra.length === 0,
    missing,
    stale,
    extra,
    files: sourceFiles.length
  };
}

// @section sync_directory_atomic | 临时目录暂存并原子替换目标目录，失败自动回滚
export function syncDirectoryAtomic(sourceDir, targetDir) {
  const parent = path.dirname(targetDir);
  const base = path.basename(targetDir);
  fs.mkdirSync(parent, { recursive: true });
  const stamp = `${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const staging = path.join(parent, `.vfx-sync-tmp-${base}-${stamp}`);
  const backup = path.join(parent, `.vfx-sync-bak-${base}-${stamp}`);
  let movedOld = false;
  let swappedNew = false;
  try {
    fs.cpSync(sourceDir, staging, { recursive: true, filter: isRuntimePath });
    try {
      fs.renameSync(targetDir, backup);
      movedOld = true;
    } catch (renameErr) {
      if (renameErr?.code !== "ENOENT") throw renameErr;
    }
    fs.renameSync(staging, targetDir);
    swappedNew = true;
    if (movedOld) {
      fs.rmSync(backup, { recursive: true, force: true });
    }
  } catch (err) {
    if (movedOld && !swappedNew) {
      try { fs.renameSync(backup, targetDir); } catch {}
    }
    throw err;
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch {}
  }
}

// @section has_skill_manifest | 校验技能源目录下是否存在主 SKILL.md 文件
function hasSkillManifest(skillSrc) {
  try {
    return fs.statSync(path.join(skillSrc, "SKILL.md")).isFile();
  } catch {
    return false;
  }
}

// @section skill_sync_state | 检查 Skill 运行时副本与 SDK 源目录同步状态
export function skillSyncState({
  includeClaude = false,
  sdkRoot = SDK_ROOT,
  skillSrc = SKILL_SRC,
  claudeSkill = CLAUDE_SKILL
} = {}) {
  if (!hasSkillManifest(skillSrc)) {
    return { exists: false, ok: true, skipped: true, missing: [], stale: [], extra: [], files: 0 };
  }
  const agentsSdk = path.join(skillSrc, "sdk");
  const state = { exists: true, ...compareTree(sdkRoot, agentsSdk) };
  if (includeClaude) {
    state.claude = compareTree(skillSrc, claudeSkill);
    state.ok = state.ok && state.claude.ok;
  }
  return state;
}

// @section sync_skill | 安全同步 SDK 至 Agent 与 Claude Skill 运行时副本
export function syncSkill({
  includeClaude = true,
  sdkRoot = SDK_ROOT,
  skillSrc = SKILL_SRC,
  claudeSkill = CLAUDE_SKILL
} = {}) {
  if (!hasSkillManifest(skillSrc)) {
    if (includeClaude) {
      try { fs.rmSync(claudeSkill, { recursive: true, force: true }); } catch {}
    }
    return { ok: true, skipped: true, files: 0, syncedTo: [] };
  }
  const agentsSdk = path.join(skillSrc, "sdk");
  syncDirectoryAtomic(sdkRoot, agentsSdk);
  const syncedTo = [agentsSdk];

  if (includeClaude) {
    syncDirectoryAtomic(skillSrc, claudeSkill);
    syncedTo.push(claudeSkill);
  }

  const state = skillSyncState({ includeClaude, sdkRoot, skillSrc, claudeSkill });
  return { ok: state.ok, files: state.files, syncedTo, ...(state.claude ? { claude: state.claude.ok } : {}) };
}

// @section parse_sync_cli_args | 校验 sync-skill 命令行参数并拒绝未知选项
function parseCliArgs(args) {
  let checkOnly = false;
  let includeClaude = true;
  let help = false;
  for (const arg of args) {
    if (arg === "--check") checkOnly = true;
    else if (arg === "--no-claude") includeClaude = false;
    else if (arg === "--help" || arg === "-h") help = true;
    else return { ok: false, error: `Unknown option: ${arg}` };
  }
  return { ok: true, checkOnly, includeClaude, help };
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
  const parsed = parseCliArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(JSON.stringify({ ok: false, error: parsed.error }, null, 2));
    console.error(`\n${USAGE}`);
    process.exit(1);
  }
  if (parsed.help) {
    console.log(USAGE);
    process.exit(0);
  }
  try {
    if (parsed.checkOnly) {
      const state = skillSyncState({ includeClaude: parsed.includeClaude });
      console.log(JSON.stringify(state, null, 2));
      if (!state.ok) process.exit(1);
    } else {
      const result = syncSkill({ includeClaude: parsed.includeClaude });
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exit(1);
    }
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
    process.exit(1);
  }
}
