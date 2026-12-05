/**
 * Sync the SDK into the Agent Skill copies (generated, gitignored):
 *   .agents/skills/craft-pixel-vfx-composable/sdk   (canonical skill runtime)
 *   .claude/skills/craft-pixel-vfx-composable       (Claude Code discovery)
 *
 * Usage: node vfx-studio/sdk/cli/sync-skill.mjs [--check] [--no-claude]
 */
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

function isRuntimeFile(source) {
  return !source.endsWith(".test.mjs");
}

function walk(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, base, out);
    else if (ent.isFile() && isRuntimeFile(ent.name)) out.push(path.relative(base, full));
  }
  return out;
}

function compareTree(sourceDir, targetDir) {
  const sourceFiles = walk(sourceDir);
  const targetFiles = walk(targetDir);
  const sourceSet = new Set(sourceFiles);
  const missing = [];
  const stale = [];
  for (const rel of sourceFiles) {
    const target = path.join(targetDir, rel);
    if (!fs.existsSync(target)) {
      missing.push(rel);
      continue;
    }
    if (!fs.readFileSync(path.join(sourceDir, rel)).equals(fs.readFileSync(target))) stale.push(rel);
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

export function skillSyncState({ includeClaude = false } = {}) {
  if (!fs.existsSync(path.join(SKILL_SRC, "SKILL.md"))) {
    return { exists: false, ok: false, missing: [], stale: [], extra: [], files: 0 };
  }
  const state = { exists: true, ...compareTree(SDK_ROOT, AGENTS_SDK) };
  if (includeClaude) {
    state.claude = fs.existsSync(path.join(CLAUDE_SKILL, "SKILL.md"))
      ? compareTree(SKILL_SRC, CLAUDE_SKILL)
      : { ok: false, missing: ["SKILL.md"], stale: [], extra: [], files: 0 };
    state.ok = state.ok && state.claude.ok;
  }
  return state;
}

export function syncSkill({ includeClaude = true } = {}) {
  if (!fs.existsSync(path.join(SKILL_SRC, "SKILL.md"))) {
    throw new Error(`Skill source not found: ${SKILL_SRC}`);
  }
  fs.rmSync(AGENTS_SDK, { recursive: true, force: true });
  fs.cpSync(SDK_ROOT, AGENTS_SDK, { recursive: true, filter: isRuntimeFile });
  const syncedTo = [AGENTS_SDK];

  if (includeClaude) {
    fs.rmSync(CLAUDE_SKILL, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(CLAUDE_SKILL), { recursive: true });
    fs.cpSync(SKILL_SRC, CLAUDE_SKILL, { recursive: true, filter: isRuntimeFile });
    syncedTo.push(CLAUDE_SKILL);
  }

  const state = skillSyncState({ includeClaude });
  return { ok: state.ok, files: state.files, syncedTo, ...(state.claude ? { claude: state.claude.ok } : {}) };
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const selfPath = fileURLToPath(import.meta.url);
const isMain = Boolean(entryPath) && (process.platform === "win32" ? entryPath.toLowerCase() === selfPath.toLowerCase() : entryPath === selfPath);
if (isMain) {
  const args = process.argv.slice(2);
  const checkOnly = args.includes("--check");
  try {
    if (checkOnly) {
      const state = skillSyncState({ includeClaude: !args.includes("--no-claude") });
      console.log(JSON.stringify(state, null, 2));
      if (!state.ok) process.exit(1);
    } else {
      const result = syncSkill({ includeClaude: !args.includes("--no-claude") });
      console.log(JSON.stringify(result, null, 2));
    }
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
    process.exit(1);
  }
}
