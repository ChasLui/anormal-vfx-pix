# Agent 工程契约 — Anormal VFX Pix

本文件面向所有 AI agent。项目是**零依赖纯 ESM**（Node >= 20）的像素特效引擎 + VFX Studio + DSP 音效。
特效锻造 SOP 的权威来源是 `.agents/skills/craft-pixel-vfx-composable/SKILL.md`；本文件只补充工程入口与硬门禁。

## 1. 核心事实

- 无构建步骤、无 `npm install`；所有源码直接以 ESM 运行。
- 内置三大自包含便携 **WASM SIMD128** 加速核（`sdk/core/wasm-pixel.js` ~80 KB / `isWasmPixelReady()`、`sdk/core/wasm-noise.js` ~46.5 KB / `getWasmNoisePng()`、`sdk/audio/wasm-audio.js` ~107 KB / `HAS_WASM_AUDIO`），支持自动纯 JS 回退，可用 `VFX_NO_WASM=1` 关闭；Node 多核并行由 `sdk/node/parallel.mjs` 提供（`VFX_WORKERS=0|N`，默认 `min(7, cpus - 1)` worker + 主线程）。
- 四层正交：`palette`（23 套内置 + 程序化派生 `sdk/core/palette-derive.js`，唯一着色权）→ `element`（11 种 + DSP）→ `trait`（13 种 + DSP）→ `shape`（9 笔触 + 14 主体，内置 **2,600 套模板**：2,200 套 2D + 400 套 MC 3D，含 26 套核心磁盘 `.vfx.json` + 2,574 套确定性目录模板，由 `sdk/templates/index.js` 统一索引）。颜色绝不写进 shape/trait/element。
- 核心管线倍增器（`sdk/core/pipeline.js`）：图层支持 `transform`（`mirrorX` / `mirrorY` / `radialSymmetry`）、`blend`（`over/max/add/subtract/mask`）、`opacity`、`timeOffset` / `timeScale` / `seamlessLoop` 及 `paletteTransform` / `palette.data.derive`。
- 零依赖浏览器安全导出 SDK（`sdk/export/`）：支持 GIF89a、APNG、PNG、ZIP（`sdk/export/zip.js`，WASM SIMD128 CRC32 加速）、紧致雪碧图打包与 Aseprite / Godot 4 `.tres` / Phaser 3 / Unity / CSS `@keyframes` 清单；浏览器安全 MC 3D 资源包构建器位于 `sdk/mc3d/pack-builder.js`（纯前端直出完整 RP+BP `.zip`）；质量遥测与程序化变体分别在 `sdk/core/inspector.js` 与 `sdk/core/remix.js`。
- 双模式 VFX Studio（`vfx-studio/app/`）：`project-fs.js` 自动探测本地 Node 服务或静默切换至浏览器独立后端（`browser-fs.js` IndexedDB 持久化 + `browser-ai.js` 离线/BYOK 声明式合成 + 浏览器原生 WebM/GIF/APNG/Atlas/MC3D ZIP 直出），静态托管于 `https://chaslui.github.io/anormal-vfx-pix/studio/`。
- `.vfx.json` 是唯一工程格式（`vfx-file/1`），schema 在 `vfx-studio/sdk/schema/vfx-file.schema.json`。
- 白模层级 `lv` 只能取 `0..6`；暗影收边用 `lv=1` / `surf.addDarkRim()`，`lv=6` 只给刃口与命中核心。
- 确定性：禁止 `Math.random()`；用 `mulberry32` / `hash2` / `ctx.rng`。
- `vfx-studio/projects/` 是本地运行时数据（gitignored），不要提交。

## 2. 三个 Agent 入口（优先用高阶入口，别手搓管道）

| 场景 | 入口 |
| :--- | :--- |
| tool-call agent | MCP：`node vfx-studio/agent/mcp.mjs`（stdio，仓库根 `.mcp.json` 已注册） |
| 可执行代码 agent | Code Mode：`import * as vfx from "./vfx-studio/agent/api.mjs"`（亦支持 `"anormal-vfx-pix/agent"`） |
| shell agent | CLI：`node vfx-studio/sdk/cli/vfx.mjs <cmd>`（或 `npm run` 脚本） |

MCP 工具（16 项）：`vfx_catalog` / `vfx_validate` / `vfx_create` / `vfx_render` / `vfx_export_mc3d` / `vfx_preview` / `vfx_inspect` / `vfx_remix` / `vfx_batch` / `vfx_derive_palette` / `vfx_check_asset` / `vfx_install_asset` / `vfx_install_palette` / `vfx_generate` / `vfx_job` / `vfx_run`。
MCP resources：`vfx://skill`、5 个子 Skill、schema、postfx 文档、`vfx://docs/minecraft-bridge`、`vfx://agent-api`、`vfx://agents`。先读 `vfx://skill` 再动手。

其他 MCP 客户端注册示例（Claude Code 已由仓库根 `.mcp.json` 自动注册）：

```json
{"mcpServers":{"vfx-studio":{"command":"node","args":["/abs/path/to/vfx-studio/agent/mcp.mjs"]}}}
```

## 3. 标准工作流

```text
组合已有资产:  vfx_catalog → vfx_create → vfx_validate → vfx_inspect / vfx_preview → vfx_render
批量变体探索:  vfx_remix（确定性多变体生成）→ vfx_inspect → vfx_batch（多核批量导出）
色板程序派生:  vfx_derive_palette（色相/色温/对比度/反相/6 预设）→ vfx_install_palette
新增原子资产:  读对应子 Skill → 写 export default 插件 → vfx_check_asset → vfx_install_asset / 注册 → npm run validate
文生特效:      vfx_generate（走本机 CLI 或 OpenAI/Anthropic 兼容 API）
生成色板:      vfx_generate targetKind=palette → vfx_install_palette → 在 palette 节点引用 id
长生成:        vfx_generate {background:true} → vfx_job 轮询/取消/手动接管（handoff）
多曲线分镜:    vfx-sketch-request/1 文件；CLI 用 generate --sketch=<file>，MCP 用 vfx_generate.sketchPath（或 sketchContext 对象）
```

- `vfx_preview` 返回 PNG contact sheet，`vfx_inspect` 返回视觉/音频量化质量报告（S..D 等级、覆盖率、白模 0..6 分布与告警码）；交付前必须核验。
- `vfx_render` 默认产出 `*_front.png` / `*_back.png` / `*_sfx.wav` / `*_meta.json`，并支持 `--gif` / `--apng` / `--atlas=aseprite,godot,phaser,unity,css` / `--trim` 多格式直出。
- 新增 CLI 子命令：`inspect [--no-audio] [--per-frame]` / `remix` / `batch` / `palette derive|list` / `render --gif --apng --atlas --trim`。
- 新增资产必须同步声纹：`audio.material` 指向 `sdk/audio/clip-audio.js` 的 `MATERIALS`；trait 在 `trait_fx.js` 注册；element 在 `element_kits.js` 注册。

## 4. 硬门禁

- 提交或大改动前运行完整门禁 `npm run check`（依次执行 `skill:sync` → `skill:check` → `lint:syntax` → `validate:all` → `test` [175 项测试] → `pages:build -- --check`）。
- 改动 SDK / 资产后运行 `npm run validate:all`：必须 `ok: true`、`audioParityChecked: true`、`issues: []`。
- Agent 层或核心/并行/浏览器后端改动后运行 `npm test`（API / MCP / CLI / server / browser-studio / core / export 自检）。
- 改动 `scripts/wasm-src/{noise_png,pixel,audio}.c` 后必须运行 `npm run wasm:build`（经 `zig cc -target wasm32-freestanding -O3 -msimd128 -nostdlib` 重新生成嵌入式 WASM 模块），再运行 `npm run check`。
- 生成与安装的插件先过静态安全扫描，再过独立受限 Node 沙箱（权限模型 + 非特权子进程）；两者都通过才算完成。
- 每个顶层函数与 `draw/sample/apply/decorate/audioFx` 内每个逻辑段上方写一行
  `// @section <id> | <8-20 字中文描述>`。**这是本项目的强制约定，覆盖全局“禁止注释”规则。**

## 5. Skills 与副本

- 主 Skill：`.agents/skills/craft-pixel-vfx-composable/`；子 Skill 路由见其 SKILL.md。
- Skill 内的 `sdk/` 与 `.claude/skills/` 都是**生成副本**（gitignored）。改完 `vfx-studio/sdk` 后运行 `npm run skill:sync`。
- 校验副本：`npm run skill:check`。

## 6. 目录速查

```text
vfx-studio/sdk/core/       渲染内核（index-surface / pipeline 倍增器 / palette-derive / inspector / remix / wasm-pixel / wasm-noise ...）
vfx-studio/sdk/export/     零依赖浏览器安全导出（gif / apng / zip / 紧致雪碧图 + aseprite / godot / phaser / unity / css）
vfx-studio/sdk/assets/     23 色板 / 11 元素 / 13 修饰 / 9 笔触 / 14 主体 / 6+6 MC3D 着色器与后处理
vfx-studio/sdk/audio/      遥测驱动 DSP 音效（含 wasm-audio SIMD128 核）
vfx-studio/sdk/mc3d/       MC 3D 编译器/网格/GLSL/Python/pack-builder（浏览器安全子集）与 Node 落盘 exporter/validator
vfx-studio/sdk/node/       Node 渲染、PNG/WAV/GIF/APNG/Atlas 编码与多核并行后端（worker-pool / render-worker / parallel.mjs）
vfx-studio/sdk/cli/        vfx CLI（render / inspect / remix / batch / palette / mc / mc3d / doctor）
vfx-studio/ai/             文生特效、代码索引、沙箱（权限子进程 / Worker 回退）
vfx-studio/agent/          Agent API、MCP server（16 工具）、code-mode worker
vfx-studio/app/            双模式浏览器 Studio（project-fs / browser-fs IndexedDB / browser-ai / 节点画布 / 曲线画板 / 舞台 / 变体矩阵）
scripts/wasm-src/          WASM SIMD128 C 源码（pixel.c / noise_png.c / audio.c，由 npm run wasm:build 构建）
```

## 7. 工程约束

- 浏览器安全边界：`vfx-studio/sdk/{assets,audio,character,core,export,preview,schema,stage,templates}`、浏览器安全 `vfx-studio/sdk/mc3d/{compiler,glsl-templates,mesh-builder,pack-builder,python-templates}.js`、`vfx-studio/app/` 与 `site/` 会直接运行于浏览器 / GitHub Pages，**严禁导入任何 `node:*` 模块或使用未经 `typeof Buffer !== "undefined"` 保护的 `Buffer` 引用**（由 `npm run lint:syntax` 与 `npm run pages:build -- --check` 自动门禁校验）；Node 专用能力（`worker_threads`、文件 I/O、编码落盘）只放 `vfx-studio/sdk/node/`、`sdk/mc3d/{exporter,validator}.js`、`cli/`、`agent/` 或 `server.mjs`。
- 跨平台：路径一律 `node:path`；Windows 下避免 symlink 与 shell 字符串拼接。
- 性能与回退开关：`VFX_NO_WASM=1` 可强制走纯 JS 回退路径；`VFX_WORKERS=0|N` 可关闭或限定 Node `worker_threads` 线程数。
- 不引入 npm 依赖；Node 标准库足够。
- 修改既有资产时保持 `id` 稳定；新增资产用 `snake_case`。
- 不重排既有文件格式，不顺手重构无关代码。
