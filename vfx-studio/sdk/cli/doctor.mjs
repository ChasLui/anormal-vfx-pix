/**
 * Cross-platform Environment Doctor & Auto-Setup CLI (Zero Dependencies · Windows / macOS / Linux)
 * Usage:
 *   node vfx-studio/sdk/cli/vfx.mjs doctor [--fix] [--install-cli=claude|codex|gemini] [--port=4180] [--json]
 *   npm run doctor
 *   npm run setup
 */
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRegistry } from "../assets/registry.js";
import { CURATED_TEMPLATE_FILES, getTemplateStats } from "../templates/index.js";
import { isWasmPixelReady } from "../core/wasm-pixel.js";
import { getWasmNoisePng } from "../core/wasm-noise.js";
import { HAS_WASM_AUDIO } from "../audio/wasm-audio.js";
import * as exportSdk from "../export/index.js";
import { getWorkerPoolInfo } from "../node/worker-pool.mjs";
import { readFileIfExists } from "../node/fs-safe.mjs";
import { skillSyncState, syncSkill } from "./sync-skill.mjs";

const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
const CMD_NAME_RE = /^[a-z0-9._-]+$/i;

const CLI_NPM_PACKAGES = Object.freeze({
  claude: "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  gemini: "@google/gemini-cli"
});

// @section find_command_path | 跨平台查询可执行命令绝对路径
export function findCommandPath(cmd) {
  if (typeof cmd !== "string" || !CMD_NAME_RE.test(cmd)) return "";
  const locator = IS_WIN ? "where" : "which";
  try {
    const raw = execFileSync(locator, [cmd], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      windowsHide: true
    });
    const lines = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (!lines.length) return "";
    if (!IS_WIN) return lines[0];
    for (const ext of [".exe", ".cmd", ".bat", ".com"]) {
      const hit = lines.find(p => p.toLowerCase().endsWith(ext));
      if (hit) return hit;
    }
    return lines[0];
  } catch {
    return "";
  }
}

// @section find_ffmpeg | 定位本机 ffmpeg 可执行文件（含环境变量与常见安装路径）
export function findFfmpegExecutable() {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) {
    return process.env.FFMPEG_PATH;
  }
  const onPath = findCommandPath("ffmpeg");
  if (onPath) return onPath;

  const extraCandidates = IS_WIN
    ? [
        path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Links", "ffmpeg.exe"),
        path.join(os.homedir(), "scoop", "shims", "ffmpeg.exe"),
        path.join(process.env.ProgramData || "C:\\ProgramData", "chocolatey", "bin", "ffmpeg.exe"),
        "C:\\ffmpeg\\bin\\ffmpeg.exe"
      ]
    : ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"];

  for (const p of extraCandidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return "";
}

// @section probe_ffmpeg | 探测 ffmpeg 版本与视频编码器支持能力
function probeFfmpeg(binPath) {
  try {
    const verOut = execFileSync(binPath, ["-version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 8000,
      windowsHide: true
    });
    const firstLine = (verOut.split(/\r?\n/)[0] || "").trim();
    const version = (firstLine.match(/ffmpeg version\s+(\S+)/i) || [])[1] || "detected";
    const encOut = execFileSync(binPath, ["-hide_banner", "-encoders"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 8000,
      windowsHide: true
    });
    return {
      ok: true,
      version,
      hasHevcAlpha: /\bhevc_videotoolbox\b/.test(encOut),
      hasH264: /\blibx264\b/.test(encOut)
    };
  } catch {
    return { ok: false, version: "", hasHevcAlpha: false, hasH264: false };
  }
}

// @section run_installer | 跨平台执行系统包管理器或 npm 安装命令
function runInstaller(bin, args, { quiet = false } = {}) {
  const needsShell = IS_WIN && !/\.(exe|com)$/i.test(bin);
  const res = spawnSync(needsShell ? path.basename(bin) : bin, args, {
    stdio: quiet ? ["ignore", "pipe", "pipe"] : "inherit",
    shell: needsShell,
    windowsHide: quiet
  });
  return {
    ok: res.status === 0,
    status: res.status,
    error: res.error?.message || (quiet ? String(res.stderr || "").trim() : "")
  };
}

// @section auto_install_ffmpeg | 根据操作系统自动调用包管理器安装 ffmpeg
function tryAutoInstallFfmpeg({ quiet = false } = {}) {
  if (IS_WIN) {
    if (findCommandPath("winget")) {
      const cmd = ["install", "-e", "--id", "Gyan.FFmpeg", "--accept-package-agreements", "--accept-source-agreements"];
      if (!quiet) console.log("  -> 正在通过 winget 自动安装 ffmpeg (Gyan.FFmpeg)...");
      return { manager: "winget", ...runInstaller("winget", cmd, { quiet }) };
    }
    if (findCommandPath("scoop")) {
      if (!quiet) console.log("  -> 正在通过 scoop 自动安装 ffmpeg...");
      return { manager: "scoop", ...runInstaller("scoop", ["install", "ffmpeg"], { quiet }) };
    }
    if (findCommandPath("choco")) {
      if (!quiet) console.log("  -> 正在通过 Chocolatey 自动安装 ffmpeg...");
      return { manager: "choco", ...runInstaller("choco", ["install", "ffmpeg", "-y"], { quiet }) };
    }
    return {
      manager: "none",
      ok: false,
      error: "未检测到 winget / scoop / choco，请手动安装 ffmpeg 或执行 winget install Gyan.FFmpeg"
    };
  }

  if (IS_MAC) {
    const brew = findCommandPath("brew") || (fs.existsSync("/opt/homebrew/bin/brew") ? "/opt/homebrew/bin/brew" : "");
    if (brew) {
      if (!quiet) console.log("  -> 正在通过 Homebrew 自动安装 ffmpeg...");
      return { manager: "brew", ...runInstaller(brew, ["install", "ffmpeg"], { quiet }) };
    }
    return { manager: "none", ok: false, error: "未检测到 Homebrew，请先安装 brew 后执行 brew install ffmpeg" };
  }

  // Linux
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  if (findCommandPath("apt-get")) {
    if (!isRoot) return { manager: "apt-get", ok: false, error: "请运行: sudo apt-get update && sudo apt-get install -y ffmpeg" };
    runInstaller("apt-get", ["update"], { quiet });
    return { manager: "apt-get", ...runInstaller("apt-get", ["install", "-y", "ffmpeg"], { quiet }) };
  }
  if (findCommandPath("dnf")) {
    if (!isRoot) return { manager: "dnf", ok: false, error: "请运行: sudo dnf install -y ffmpeg" };
    return { manager: "dnf", ...runInstaller("dnf", ["install", "-y", "ffmpeg"], { quiet }) };
  }
  if (findCommandPath("pacman")) {
    if (!isRoot) return { manager: "pacman", ok: false, error: "请运行: sudo pacman -S --noconfirm ffmpeg" };
    return { manager: "pacman", ...runInstaller("pacman", ["-S", "--noconfirm", "ffmpeg"], { quiet }) };
  }
  return { manager: "none", ok: false, error: "请使用系统包管理器安装 ffmpeg" };
}

// @section install_local_cli | 安全校验白名单并通过 npm 全局安装本机 AI CLI
export function tryInstallLocalCli(cliId, { quiet = false } = {}) {
  if (typeof cliId !== "string" || !Object.prototype.hasOwnProperty.call(CLI_NPM_PACKAGES, cliId)) {
    return { ok: false, error: `不支持的 CLI 名称 "${cliId}"，可选: claude | codex | gemini` };
  }
  const pkg = CLI_NPM_PACKAGES[cliId];
  const npmBin = findCommandPath("npm");
  if (!npmBin) return { ok: false, error: "未检测到 npm，无法自动安装 CLI" };
  if (!quiet) console.log(`  -> 正在全局安装 ${cliId} (${pkg})...`);
  const res = runInstaller(npmBin, ["install", "-g", pkg], { quiet });
  return { ...res, pkg };
}

// @section parse_valid_port | 校验 TCP 端口号范围并返回合法整数或 null
function parseValidPort(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return null;
  const num = Number.parseInt(text, 10);
  if (!Number.isInteger(num) || num < 1 || num > 65535) return null;
  return num;
}

// @section check_port_available | 探测本机回环地址端口是否空闲可用
export function checkPortAvailable(port) {
  return new Promise(resolve => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      resolve({ free: false, code: "ERR_SOCKET_BAD_PORT" });
      return;
    }
    const srv = net.createServer();
    srv.unref();
    srv.once("error", err => resolve({ free: false, code: err?.code || "ERR" }));
    srv.once("listening", () => {
      srv.close(() => resolve({ free: true, code: "" }));
    });
    try {
      srv.listen(port, "127.0.0.1");
    } catch (err) {
      resolve({ free: false, code: err?.code || "ERR" });
    }
  });
}

// @section classify_port_check | 分类端口探测结果并生成跨平台诊断建议
export function classifyPortCheck(port, portCheck, platform = process.platform) {
  const isWin = platform === "win32";
  if (portCheck?.free) {
    return { status: "OK", detail: `127.0.0.1:${port} 空闲可用` };
  }
  const code = portCheck?.code || "ERR";
  if (code === "EADDRINUSE") {
    return {
      status: "OK",
      detail: `127.0.0.1:${port} 已有服务监听（若已是 VFX Studio 可直接访问 http://127.0.0.1:${port}/app/，否则 npm start 会自动切换可用端口）`
    };
  }
  if (code === "EACCES") {
    if (isWin) {
      return {
        status: "WARN",
        detail: `127.0.0.1:${port} 被系统保留 (EACCES，常见于 Windows Hyper-V / WSL2 / Docker 排除端口段)`,
        hint: "直接运行 npm start 会自动切换至高位可用端口；也可手动指定（PowerShell: $env:PORT=14180; npm start）"
      };
    }
    const privNote = Number.isInteger(port) && port < 1024 ? "，1024 以下特权端口需管理员权限" : "";
    return {
      status: "WARN",
      detail: `127.0.0.1:${port} 权限受限 (EACCES${privNote})`,
      hint: "直接运行 npm start 会自动切换至高位可用端口；也可手动指定（PORT=14180 npm start）"
    };
  }
  return {
    status: "WARN",
    detail: `端口探测返回 ${code}，可通过 PORT=14180 指定其他端口`,
    hint: isWin ? "PowerShell: $env:PORT=14180; npm start" : "PORT=14180 npm start"
  };
}

// @section write_json_atomic | 临时文件原子写入 JSON 并在异常时清理残留
function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    try {
      fs.renameSync(tmp, filePath);
    } catch (err) {
      if (IS_WIN && (err?.code === "EPERM" || err?.code === "EACCES" || err?.code === "EEXIST")) {
        fs.copyFileSync(tmp, filePath);
      } else {
        throw err;
      }
    }
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
  }
}

// @section ensure_package_esm | 安全检查与修复仓库 package.json 的 ESM 声明，不覆盖无关或损坏配置
export function ensurePackageJsonEsm({ pkgPath, hasStudioServer, fix = false }) {
  const rawText = readFileIfExists(pkgPath, "utf8");
  let parsed = null;
  let parseError = "";

  if (rawText !== null) {
    try {
      const raw = JSON.parse(rawText);
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        parsed = raw;
      } else {
        parseError = "package.json 顶层必须为 JSON 对象";
      }
    } catch (err) {
      parseError = err?.message || "JSON parse error";
    }
  }

  if (parseError) {
    return {
      status: "FAIL",
      detail: `package.json 解析失败 (${parseError})，已跳过自动修复以防覆盖用户配置`,
      hint: "请手动修正 package.json 语法错误后重试"
    };
  }

  if (parsed?.type === "module") {
    return { status: "OK", detail: 'package.json 已声明 "type": "module"' };
  }

  if (parsed && typeof parsed.type === "string" && parsed.type !== "module") {
    return {
      status: "WARN",
      detail: `package.json 已显式声明 "type": "${parsed.type}"，已跳过自动覆盖`,
      hint: '如需直接以 ESM 运行本工具，请手动确认或切换 "type": "module"'
    };
  }

  if (!hasStudioServer) {
    return {
      status: "WARN",
      detail: '独立 SDK 模式下不自动修改外部目录 package.json（当前未声明 "type": "module"）',
      hint: '如需在外部项目中直接导入 ESM，请手动为该项目 package.json 添加 "type": "module"'
    };
  }

  if (fix) {
    try {
      const next = parsed
        ? { ...parsed, type: "module" }
        : { name: "anormal-vfx-pix", private: true, type: "module" };
      writeJsonAtomic(pkgPath, next);
      return { status: "FIXED", detail: '已安全写入 package.json ("type": "module")' };
    } catch (err) {
      return { status: "FAIL", detail: `写入 package.json 失败: ${err.message}` };
    }
  }

  return {
    status: "WARN",
    detail: '缺少 package.json 的 "type": "module"（Node 20 LTS 下会报错）',
    hint: "运行 npm run setup 自动修复"
  };
}

// @section parse_doctor_args | 解析 doctor 子命令参数并校验端口值合法性
export function parseDoctorArgs(argv) {
  let fix = false;
  let json = false;
  let installCli = "";
  let port = parseValidPort(process.env.PORT) ?? 4180;
  let portError = "";

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--fix" || a === "--install" || a === "-y") fix = true;
    else if (a === "--json") json = true;
    else if (a.startsWith("--install-cli=")) installCli = a.slice("--install-cli=".length).trim().toLowerCase();
    else if (a === "--install-cli" && argv[i + 1]) installCli = String(argv[++i]).trim().toLowerCase();
    else if (a.startsWith("--port=")) {
      const rawPort = a.slice("--port=".length);
      const parsedPort = parseValidPort(rawPort);
      if (parsedPort === null) portError = `无效端口号 "${rawPort}"，必须为 1-65535 整数`;
      else port = parsedPort;
    } else if (a === "--port" && argv[i + 1] && !argv[i + 1].startsWith("--")) {
      const rawPort = argv[++i];
      const parsedPort = parseValidPort(rawPort);
      if (parsedPort === null) portError = `无效端口号 "${rawPort}"，必须为 1-65535 整数`;
      else port = parsedPort;
    }
  }
  return { fix, json, installCli, port, portError };
}

// @section run_doctor | 执行跨平台运行环境诊断与安全自动修复流程
export async function runDoctor(argv = []) {
  const opts = parseDoctorArgs(argv);
  const cliDir = path.dirname(fileURLToPath(import.meta.url));
  const sdkRoot = path.resolve(cliDir, "..");
  const studioDir = path.resolve(sdkRoot, "..");
  const hasStudioServer = fs.existsSync(path.join(studioDir, "server.mjs"));
  const repoRoot = hasStudioServer ? path.resolve(studioDir, "..") : process.cwd();

  const checks = [];
  const add = (id, label, status, detail, hint = "") => {
    checks.push({ id, label, status, detail, ...(hint ? { hint } : {}) });
  };

  // 1. Node.js Runtime (>= 20)
  const nodeVer = process.versions.node;
  const nodeMajor = Number(nodeVer.split(".")[0]) || 0;
  if (nodeMajor >= 20) {
    add("node", "Node.js 运行时", "OK", `v${nodeVer} (${process.platform}/${process.arch})`);
  } else {
    const hint = IS_WIN
      ? "winget install -e --id OpenJS.NodeJS.LTS"
      : (IS_MAC ? "brew install node@22" : "nvm install 22");
    add("node", "Node.js 运行时", "FAIL", `当前 v${nodeVer}，需要 >= 20.0.0`, `升级命令: ${hint}`);
  }

  // 2. Root package.json ESM module type (safe non-destructive fix)
  const pkgPath = path.join(repoRoot, "package.json");
  const pkgCheck = ensurePackageJsonEsm({ pkgPath, hasStudioServer, fix: opts.fix });
  add("esm", "ESM 模块声明", pkgCheck.status, pkgCheck.detail, pkgCheck.hint || "");

  // 3. Projects runtime directory & write permission
  if (hasStudioServer) {
    const projectsDir = path.join(studioDir, "projects");
    if (!fs.existsSync(projectsDir)) {
      if (opts.fix) {
        try {
          fs.mkdirSync(projectsDir, { recursive: true });
          add("projects_dir", "工程数据目录", "FIXED", `已创建 ${path.relative(repoRoot, projectsDir)}`);
        } catch (err) {
          add("projects_dir", "工程数据目录", "FAIL", `创建 ${projectsDir} 失败: ${err.message}`);
        }
      } else {
        add("projects_dir", "工程数据目录", "WARN", "vfx-studio/projects 尚未初始化（启动服务时会自动创建）");
      }
    } else {
      try {
        fs.accessSync(projectsDir, fs.constants.W_OK);
        add("projects_dir", "工程数据目录", "OK", `${path.relative(repoRoot, projectsDir)} 可读写`);
      } catch {
        add("projects_dir", "工程数据目录", "FAIL", `${projectsDir} 无写入权限`);
      }
    }
  }

  // 4. SDK Registry & Sub-Skills Integrity
  try {
    const reg = createRegistry();
    const counts = {
      bodies: reg.list("body").length,
      textures: reg.list("texture").length,
      traits: reg.list("trait").length,
      elements: reg.list("element").length,
      palettes: reg.list("palette").length,
      mcShaders: (reg.list?.("mc_shader") || []).length,
      mcPostfx: (reg.list?.("mc_postfx") || []).length
    };
    const mcSummary = counts.mcShaders || counts.mcPostfx
      ? ` / ${counts.mcShaders} MC着色器 / ${counts.mcPostfx} MC后处理`
      : "";
    add(
      "sdk_registry",
      "核心引擎资产库",
      "OK",
      `零外部依赖就绪 (${counts.bodies} 主体 / ${counts.textures} 笔触 / ${counts.traits} 修饰 / ${counts.elements} 元素 / ${counts.palettes} 色板${mcSummary})`
    );
  } catch (err) {
    add("sdk_registry", "核心引擎资产库", "FAIL", `加载失败: ${err.message}`);
  }

  // 4b. V9 Runtime Checks: Templates, Export SDK, WASM SIMD128, Worker Pool, Git Hooks
  try {
    const tplDir = path.join(sdkRoot, "templates");
    const diskCount = fs.readdirSync(tplDir).filter(f => f.endsWith(".vfx.json")).length;
    const stats = getTemplateStats();
    if (stats.total >= 2600 && diskCount >= CURATED_TEMPLATE_FILES.length) {
      add("templates", "内置特效模板", "OK", `${stats.total} 套内置模板就绪 (${stats.pixel} 2D + ${stats.mc3d} MC3D · 含 ${diskCount} 套核心磁盘模板)`);
    } else {
      add(
        "templates",
        "内置特效模板",
        "WARN",
        `检测到 ${stats.total} 套目录模板 / ${diskCount} 套核心磁盘模板（预期 >= 2600 套目录模板与 >= ${CURATED_TEMPLATE_FILES.length} 套磁盘模板）`,
        "请确认 vfx-studio/sdk/templates/ 目录与目录索引模块完整"
      );
    }
  } catch (err) {
    add("templates", "内置特效模板", "FAIL", `读取模板目录失败: ${err.message}`);
  }

  const requiredExportFns = [
    "encodeGifRgbaFrames",
    "encodeApngRgbaFrames",
    "encodePngRgba",
    "packSpriteSheet",
    "buildEngineExports",
    "normalizeAnchor",
    "composeRenderFramesRgba"
  ];
  const missingExportFns = requiredExportFns.filter(fn => typeof exportSdk?.[fn] !== "function");
  if (!missingExportFns.length) {
    add("sdk_export", "浏览器安全导出 SDK", "OK", "sdk/export/ 完整就绪 (GIF89a / APNG / PNG / 5 引擎 Atlas)");
  } else {
    add("sdk_export", "浏览器安全导出 SDK", "FAIL", `sdk/export/ 缺少导出函数: ${missingExportFns.join(", ")}`);
  }

  const rawNoWasm = String(process.env.VFX_NO_WASM || "").trim();
  const wasmDisabled = rawNoWasm === "1" || rawNoWasm.toLowerCase() === "true";
  const wasmPixelOk = isWasmPixelReady();
  const wasmNoiseOk = Boolean(getWasmNoisePng());
  const wasmAudioOk = Boolean(HAS_WASM_AUDIO);
  const wasmReadyCount = [wasmPixelOk, wasmNoiseOk, wasmAudioOk].filter(Boolean).length;
  if (wasmDisabled) {
    add("wasm_simd", "WASM SIMD128 加速核", "OK", `VFX_NO_WASM=${rawNoWasm} 已主动关闭，当前使用纯 JS 确定性回退路径`);
  } else if (wasmReadyCount === 3) {
    add("wasm_simd", "WASM SIMD128 加速核", "OK", "3/3 加速核就绪 (wasm-pixel / wasm-noise / wasm-audio)");
  } else {
    const missing = [
      !wasmPixelOk ? "wasm-pixel" : null,
      !wasmNoiseOk ? "wasm-noise" : null,
      !wasmAudioOk ? "wasm-audio" : null
    ].filter(Boolean);
    add(
      "wasm_simd",
      "WASM SIMD128 加速核",
      "WARN",
      `${wasmReadyCount}/3 加速核就绪（未启用: ${missing.join(", ")}，已自动回退纯 JS）`,
      "可使用 Node >= 20 标准环境或清除 VFX_NO_WASM 环境变量启用 SIMD128 加速"
    );
  }

  const poolInfo = getWorkerPoolInfo();
  const workersEnv = process.env.VFX_WORKERS;
  if (poolInfo.configuredWorkers > 0) {
    add(
      "worker_pool",
      "Node 多核并行池",
      "OK",
      `就绪 (configuredWorkers=${poolInfo.configuredWorkers}, threads=${poolInfo.configuredWorkers + 1}${workersEnv !== undefined ? `, VFX_WORKERS=${workersEnv}` : ""})`
    );
  } else {
    add(
      "worker_pool",
      "Node 多核并行池",
      "OK",
      `单线程串行模式 (VFX_WORKERS=${workersEnv ?? "0"} 或非主线程，确定性串行回退)`
    );
  }

  if (hasStudioServer && fs.existsSync(path.join(repoRoot, ".githooks"))) {
    try {
      const hooksPath = execFileSync("git", ["config", "--get", "core.hooksPath"], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3000,
        windowsHide: true
      }).trim();
      if (hooksPath === ".githooks") {
        add("git_hooks", "Git 提交前钩子", "OK", "core.hooksPath = .githooks");
      } else {
        add(
          "git_hooks",
          "Git 提交前钩子",
          "WARN",
          `core.hooksPath=${hooksPath || "(未配置)"}，未指向 .githooks`,
          "建议运行: git config core.hooksPath .githooks"
        );
      }
    } catch {
      add(
        "git_hooks",
        "Git 提交前钩子",
        "WARN",
        "git core.hooksPath 未配置（可选本地质量钩子未启用）",
        "建议运行: git config core.hooksPath .githooks"
      );
    }
  }

  const subskillsDir = path.join(repoRoot, ".agents", "skills", "craft-pixel-vfx-composable", "subskills");
  const requiredSkills = ["body-design", "texture-design", "trait-design", "element-design", "audio-design"];
  if (!fs.existsSync(subskillsDir)) {
    add("subskills", "AI Sub-Skills 规范", "OK", "可选子规范未启用（由可执行 lint/validate/types 兜底）");
  } else {
    const missingSkills = requiredSkills.filter(s => !fs.existsSync(path.join(subskillsDir, s, "SKILL.md")));
    if (!missingSkills.length) {
      add("subskills", "AI Sub-Skills 规范", "OK", `全部 ${requiredSkills.length} 套子规范完整`);
    } else {
      add("subskills", "AI Sub-Skills 规范", "WARN", `缺少子规范: ${missingSkills.join(", ")}`, "请确认仓库已完整克隆 (.agents/skills/)");
    }
  }

  const skillSdk = skillSyncState({ includeClaude: true });
  if (!skillSdk.exists) {
    add("skill_sdk", "Skill 内置 SDK", "OK", "独立 SDK 部署模式（未发现 .agents Skill 副本）");
  } else if (skillSdk.ok) {
    add("skill_sdk", "Skill 内置 SDK", "OK", `已与 vfx-studio/sdk 同步 (${skillSdk.files} 个文件，含 .claude 副本)`);
  } else if (opts.fix && hasStudioServer) {
    try {
      const synced = syncSkill({ includeClaude: true });
      if (synced.ok) {
        add("skill_sdk", "Skill 内置 SDK", "FIXED", `已重新同步 Skill 与 .claude 运行时副本 (${synced.files} 个文件)`);
      } else {
        add("skill_sdk", "Skill 内置 SDK", "WARN", "同步完成后校验仍未通过", "请手动执行 npm run skill:sync && npm run skill:check");
      }
    } catch (err) {
      add("skill_sdk", "Skill 内置 SDK", "WARN", `自动同步失败: ${err.message}`, "运行 npm run skill:sync 重新生成 Skill 运行时副本");
    }
  } else {
    const claudeDetail = skillSdk.claude && !skillSdk.claude.ok
      ? `；.claude 副本缺失 ${skillSdk.claude.missing.length} / 变更 ${skillSdk.claude.stale.length} / 多余 ${skillSdk.claude.extra.length}`
      : "";
    add(
      "skill_sdk",
      "Skill 内置 SDK",
      "WARN",
      `Skill 内 SDK 副本过期（缺失 ${skillSdk.missing.length} / 变更 ${skillSdk.stale.length} / 多余 ${skillSdk.extra.length}${claudeDetail}）`,
      "运行 npm run skill:sync 重新生成 Skill 运行时副本"
    );
  }

  // 5. ffmpeg (Optional: for 1024px MP4 export; auto-installable with --fix)
  let ffmpegBin = findFfmpegExecutable();
  if (!ffmpegBin && opts.fix) {
    const inst = tryAutoInstallFfmpeg({ quiet: opts.json });
    ffmpegBin = findFfmpegExecutable();
    if (ffmpegBin) {
      const info = probeFfmpeg(ffmpegBin);
      const codecNote = IS_MAC
        ? (info.hasHevcAlpha ? "支持 HEVC Alpha 透明 MP4" : "支持 H.264 MP4")
        : (info.hasH264 ? "支持 H.264 高清 MP4（透明素材推荐 PNG 序列帧）" : "已安装");
      add("ffmpeg", "ffmpeg (MP4 导出)", "FIXED", `已通过 ${inst.manager} 自动安装 (${info.version || ffmpegBin}) · ${codecNote}`);
    } else {
      add(
        "ffmpeg",
        "ffmpeg (MP4 导出)",
        "WARN",
        `自动安装未完成: ${inst.error || "安装后请重启终端再试"}`,
        "PNG 序列帧与 WAV 导出无需 ffmpeg；如需 MP4 可手动安装 ffmpeg 并加入 PATH"
      );
    }
  } else if (ffmpegBin) {
    const info = probeFfmpeg(ffmpegBin);
    if (info.ok) {
      const codecNote = IS_MAC
        ? (info.hasHevcAlpha ? "支持 HEVC Alpha 透明 MP4" : "支持 H.264 MP4")
        : (info.hasH264 ? "Windows/Linux 自动适配 H.264 高清 MP4（透明素材请导出 PNG 序列帧）" : "可用");
      add("ffmpeg", "ffmpeg (MP4 导出)", "OK", `${info.version} (${ffmpegBin}) · ${codecNote}`);
    } else {
      add("ffmpeg", "ffmpeg (MP4 导出)", "WARN", `找到 ${ffmpegBin} 但无法执行`, "请检查 ffmpeg 安装是否完整");
    }
  } else {
    add(
      "ffmpeg",
      "ffmpeg (MP4 导出)",
      "WARN",
      "未检测到 ffmpeg（仅影响导出 1024px MP4，PNG 序列帧与 WAV 导出不受影响）",
      "运行 npm run setup 可自动安装 ffmpeg"
    );
  }

  // 6. AI Generation Channel (Local CLI + OpenAI/Anthropic-compatible HTTP API)
  if (opts.installCli) {
    if (!Object.prototype.hasOwnProperty.call(CLI_NPM_PACKAGES, opts.installCli)) {
      add("ai_cli_install", `安装 ${opts.installCli} CLI`, "FAIL", `不支持的 CLI 名称 "${opts.installCli}"，可选: claude | codex | gemini`);
    } else {
      const res = tryInstallLocalCli(opts.installCli, { quiet: opts.json });
      if (!res.ok) {
        add("ai_cli_install", `安装 ${opts.installCli} CLI`, "WARN", res.error || `安装失败 (退出码 ${res.status})`);
      } else {
        add("ai_cli_install", `安装 ${opts.installCli} CLI`, "FIXED", `已全局安装 ${res.pkg}，请按提示完成登录`);
      }
    }
  }

  const foundClis = ["claude", "codex", "gemini"]
    .map(id => ({ id, path: findCommandPath(id) }))
    .filter(x => Boolean(x.path));

  let hasOpenAiKey = false;
  let hasAnthropicKey = false;
  let aiProvider = "";
  let aiModel = "";
  let anthropicModel = "";
  let aiConfigError = "";
  const aiCfgPath = path.join(studioDir, "projects", ".ai-config.json");
  const aiCfgRaw = readFileIfExists(aiCfgPath, "utf8");
  if (aiCfgRaw !== null) {
    try {
      const cfg = JSON.parse(aiCfgRaw);
      hasOpenAiKey = Boolean(cfg?.apiKey && String(cfg.apiKey).trim());
      hasAnthropicKey = Boolean(cfg?.anthropicApiKey && String(cfg.anthropicApiKey).trim());
      aiProvider = cfg?.provider || "";
      aiModel = cfg?.model || "";
      anthropicModel = cfg?.anthropicModel || "";
    } catch (err) {
      aiConfigError = err?.message || "JSON parse error";
    }
  }

  if (aiConfigError) {
    add(
      "ai_channel",
      "AI 文生特效通道",
      "WARN",
      `vfx-studio/projects/.ai-config.json 解析失败 (${aiConfigError})${foundClis.length ? ` | 本机 CLI: ${foundClis.map(c => c.id).join(", ")}` : ""}`,
      "请修正或重新在工作室「AI 配置」中保存配置"
    );
  } else if (foundClis.length || hasOpenAiKey || hasAnthropicKey) {
    const parts = [];
    if (foundClis.length) parts.push(`本机 CLI: ${foundClis.map(c => c.id).join(", ")}`);
    if (hasOpenAiKey) parts.push(`OpenAI 兼容 API: 已配置 (${aiModel || "custom"}${aiProvider === "openai" ? ", 当前启用" : ""})`);
    if (hasAnthropicKey) parts.push(`Anthropic 兼容 API: 已配置 (${anthropicModel || "custom"}${aiProvider === "anthropic" ? ", 当前启用" : ""})`);
    add("ai_channel", "AI 文生特效通道", "OK", parts.join(" | "));
  } else {
    add(
      "ai_channel",
      "AI 文生特效通道",
      "WARN",
      "未检测到本机 CLI 且尚未配置 OpenAI / Anthropic API（节点编排/预览/导出不受影响）",
      "启动后点击顶部「AI 配置」填写 OpenAI/Anthropic 兼容 API，或运行 npm run setup -- --install-cli=claude"
    );
  }

  // 7. Local Studio Port Check
  if (opts.portError) {
    add("port", "工作室端口", "FAIL", opts.portError, "请使用 1-65535 范围内的端口号，例如 --port=4180");
  } else {
    const portCheck = await checkPortAvailable(opts.port);
    const diag = classifyPortCheck(opts.port, portCheck);
    add("port", `工作室端口 (${opts.port})`, diag.status, diag.detail, diag.hint || "");
  }

  const failed = checks.filter(c => c.status === "FAIL").length;
  const warned = checks.filter(c => c.status === "WARN").length;
  const fixed = checks.filter(c => c.status === "FIXED").length;
  const ok = failed === 0;
  const report = { ok, platform: process.platform, node: nodeVer, fixed, warned, failed, checks };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    if (!ok) process.exitCode = 1;
    return report;
  }

  console.log("");
  console.log(`Anormal VFX Pix 环境检查 (${process.platform} · Node v${nodeVer})`);
  console.log("------------------------------------------------------------------------");
  for (const c of checks) {
    const tag = `[${c.status.padEnd(5, " ")}]`;
    console.log(`${tag} ${c.label}: ${c.detail}`);
    if (c.hint) console.log(`        -> ${c.hint}`);
  }
  console.log("------------------------------------------------------------------------");
  if (failed > 0) {
    console.log(`结果: 存在 ${failed} 项阻塞问题，请先按上方提示修复。`);
    process.exitCode = 1;
  } else if (warned > 0) {
    console.log(`结果: 核心环境就绪（${fixed ? `已自动修复 ${fixed} 项，` : ""}${warned} 项可选建议）。`);
    console.log(`下一步: 运行 npm start 启动工作室，或运行 npm run setup 自动补全可选依赖。`);
  } else {
    console.log(`结果: 全部检查通过${fixed ? `（已自动适配 ${fixed} 项）` : ""}，运行 npm start 即可启动 http://127.0.0.1:${opts.port}/app/`);
  }
  console.log("");
  return report;
}
