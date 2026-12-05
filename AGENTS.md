# Agent 工程契约 — Anormal VFX Pix

本文件面向所有 AI agent。项目是**零依赖纯 ESM**（Node >= 20）的像素特效引擎 + VFX Studio + DSP 音效。
特效锻造 SOP 的权威来源是 `.agents/skills/craft-pixel-vfx-composable/SKILL.md`；本文件只补充工程入口与硬门禁。

## 1. 核心事实

- 无构建步骤、无 `npm install`；所有源码直接以 ESM 运行。
- 四层正交：`palette`（唯一着色权）→ `element` → `trait` → `shape`。颜色绝不写进 shape/trait/element。
- `.vfx.json` 是唯一工程格式（`vfx-file/1`），schema 在 `vfx-studio/sdk/schema/vfx-file.schema.json`。
- 白模层级 `lv` 只能取 `0..6`；暗影收边用 `lv=1` / `surf.addDarkRim()`，`lv=6` 只给刃口与命中核心。
- 确定性：禁止 `Math.random()`；用 `mulberry32` / `hash2` / `ctx.rng`。
- `vfx-studio/projects/` 是本地运行时数据（gitignored），不要提交。

## 2. 三个 Agent 入口（优先用高阶入口，别手搓管道）

| 场景 | 入口 |
| :--- | :--- |
| tool-call agent | MCP：`node vfx-studio/agent/mcp.mjs`（stdio，仓库根 `.mcp.json` 已注册） |
| 可执行代码 agent | Code Mode：`import * as vfx from "vfx-studio/agent/api.mjs"` |
| shell agent | CLI：`node vfx-studio/sdk/cli/vfx.mjs <cmd>`（或 `npm run` 脚本） |

MCP 工具：`vfx_catalog` / `vfx_validate` / `vfx_create` / `vfx_render` / `vfx_preview` / `vfx_check_asset` / `vfx_install_asset` / `vfx_install_palette` / `vfx_generate` / `vfx_job` / `vfx_run`。
MCP resources：`vfx://skill`、5 个子 Skill、schema、postfx 文档、`vfx://agent-api`、`vfx://agents`。先读 `vfx://skill` 再动手。

其他 MCP 客户端注册示例（Claude Code 已由仓库根 `.mcp.json` 自动注册）：

```json
{"mcpServers":{"vfx-studio":{"command":"node","args":["/abs/path/to/vfx-studio/agent/mcp.mjs"]}}}
```

## 3. 标准工作流

```text
组合已有资产:  vfx_catalog → vfx_create → vfx_validate → vfx_preview → vfx_render
新增原子资产:  读对应子 Skill → 写 export default 插件 → vfx_check_asset → vfx_install_asset / 注册 → npm run validate
文生特效:      vfx_generate（走本机 CLI 或 OpenAI/Anthropic 兼容 API）
生成色板:      vfx_generate targetKind=palette → vfx_install_palette → 在 palette 节点引用 id
长生成:        vfx_generate {background:true} → vfx_job 轮询/取消
多曲线分镜:    vfx-sketch-request/1 文件；CLI 用 generate --sketch=<file>，MCP 用 vfx_generate.sketchPath（或 sketchContext 对象）
```

- `vfx_preview` 返回 PNG contact sheet；交付前必须看一眼像素结果。
- `vfx_render` 产出 `*_front.png` / `*_back.png` / `*_sfx.wav` / `*_meta.json`。
- 新增资产必须同步声纹：`audio.material` 指向 `sdk/audio/clip-audio.js` 的 `MATERIALS`；trait 在 `trait_fx.js` 注册；element 在 `element_kits.js` 注册。

## 4. 硬门禁

- 改动 SDK / 资产后运行 `npm run validate:all`：必须 `ok: true`、`audioParityChecked: true`、`issues: []`。
- Agent 层改动后运行 `npm test`（API / MCP / CLI / server / core / render 自检）。
- 生成与安装的插件先过静态安全扫描，再过独立受限 Node 沙箱（权限模型 + 非特权子进程）；两者都通过才算完成。
- 每个顶层函数与 `draw/sample/apply/decorate/audioFx` 内每个逻辑段上方写一行
  `// @section <id> | <8-20 字中文描述>`。**这是本项目的强制约定，覆盖全局“禁止注释”规则。**

## 5. Skills 与副本

- 主 Skill：`.agents/skills/craft-pixel-vfx-composable/`；子 Skill 路由见其 SKILL.md。
- Skill 内的 `sdk/` 与 `.claude/skills/` 都是**生成副本**（gitignored）。改完 `vfx-studio/sdk` 后运行 `npm run skill:sync`。
- 校验副本：`npm run skill:check`。

## 6. 目录速查

```text
vfx-studio/sdk/core/       渲染内核（index-surface / pipeline / bezier / ribbon ...）
vfx-studio/sdk/assets/     色板 / 元素 / 修饰 / 笔触 / 主体
vfx-studio/sdk/audio/      遥测驱动 DSP 音效
vfx-studio/sdk/node/       Node 渲染与 PNG/WAV 编码
vfx-studio/sdk/cli/        vfx CLI 与 doctor
vfx-studio/ai/             文生特效、代码索引、沙箱（权限子进程 / Worker 回退）
vfx-studio/agent/          Agent API、MCP server、code-mode worker
vfx-studio/app/            浏览器 Studio（节点画布 / 曲线画板 / 舞台）
```

## 7. 工程约束

- 跨平台：路径一律 `node:path`；Windows 下避免 symlink 与 shell 字符串拼接。
- 不引入 npm 依赖；Node 标准库足够。
- 修改既有资产时保持 `id` 稳定；新增资产用 `snake_case`。
- 不重排既有文件格式，不顺手重构无关代码。
