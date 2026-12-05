# 更新与 Bug 修复日志 (Changelog)

按时间倒序记录 **Anormal VFX Pix** 的核心缺陷修复、跨平台兼容加固与功能迭代。

---

## 2026-12-04

### Agent 工程化：MCP server、Code Mode API、CLI 扩展与 Skill 同步
- **新增**：零依赖 MCP stdio server `vfx-studio/agent/mcp.mjs`，暴露 `vfx_catalog / vfx_validate / vfx_create / vfx_render / vfx_preview / vfx_check_asset / vfx_install_asset / vfx_install_palette / vfx_generate / vfx_job / vfx_run` 十一个工具，以及 `vfx://skill`、5 个子 Skill、`vfx-file/1` schema、postfx 文档资源；`vfx_preview` 直接返回 contact sheet PNG 供 agent 看图验收。仓库根新增 `.mcp.json`。
- **新增**：`vfx_install_palette` 将生成的 7 阶色板写入 `projects/.catalog.json`；agent API / CLI / MCP 在 validate / compile / render 时自动加载自定义色板；`vfx_preview` 新增 `layer: front|back`。
- **增强**：MCP 支持 `notifications/cancelled` 中止进行中的 `vfx_generate`；stdin 断开时自动 abort 全部在途生成。
- **增强**：`vfx_generate` 在客户端提供 `progressToken` 时发送 `notifications/progress`（250ms 节流；重试、安全扫描与沙箱阶段强制发送）。
- **新增**：`vfx_generate` 支持 `background:true` + `vfx_job` 轮询/取消，长生成不再受单次 tool call 超时约束。
- **加固**：`.catalog.json` 读写走跨进程文件锁（agent API 与 Studio server 共用）；agent 测试快照并恢复 manifest 与 catalog，避免污染 runtime 数据。
- **新增**：Code Mode API `vfx-studio/agent/api.mjs`，把 catalog / create / validate / compile / render / preview / checkAsset / installAsset / generate / runCode 收口为 JSON-in / JSON-out 函数；`vfx_run` 在独立 Worker 中执行并绑定该 API，带 512MB 内存与超时限制。
- **重构**：`compileVfxFile` 从 CLI 迁入 `sdk/core/vfx-file.js`；PNG/WAV 编码与离线渲染迁入 `sdk/node/render.mjs`，CLI 与 agent 入口共用同一管线。`persistGeneratedAsset` 统一生成资产的落盘与 manifest 更新。
- **新增**：CLI `create` / `check` / `generate` / `palette install` / `mcp` 命令与 `--prefix` / `--out` / `--sketch` / `--edit-*` 参数；`generate` 对 palette 结果可直接 `--out` 为 JSON；`package.json` 增加 `bin: vfx` 与 `mcp` / `test` / `skill:sync` / `skill:check` 脚本。
- **新增**：`AGENTS.md` 工程契约（三层 agent 入口、标准工作流与硬门禁）、`CLAUDE.md` 导入、`vfx-studio/agent/README.md` API 参考；主 Skill 增加「Agent 集成入口」章节。
- **新增**：`sync-skill.mjs` 将 `vfx-studio/sdk` 同步到 `.agents` 与 `.claude` Skill 副本；doctor 新增 `skill_sdk` 完整性检查；新增 `node --test` agent / server / CLI / core 自检套件。
- **加固**：MCP 后台生成最多 4 个并行 job，超出返回 `ok:false`；JSON-RPC `id` 仅接受 string / number / null；`vfx_job` 的取消与终态语义有端到端测试。
- **加固**：Studio 静态文件只允许 `/app/` 与 `/sdk/`，拒绝 dotfile、路径穿越与符号链接；新增 Host / Origin 校验、CSP、`nosniff`、`X-Frame-Options`，畸形 URL 返回 400 不再崩溃；请求体接收超时恢复为 60s。
- **加固**：生成资产 manifest 的读改写统一走跨进程文件锁；`deleteGeneratedAsset` 校验 kind / id；CLI 拒绝未知 flag 与缺失参数值；测试套件新增 server / CLI 覆盖并用跨进程锁串行化共享 runtime 状态。
- **加固**：生成资产沙箱改为权限受限 Node 子进程（只读 SDK/ai 目录、空 env、无 worker/child_process 权限），结果用 nonce 校验；静态扫描补充 constructor / prototype / Reflect / WebAssembly / import.meta / worker API 拦截。

## 2026-12-03

### 15:55 — 沙箱视觉质量门禁、一键取消与多厂商快速思考加速
- **增强**：`vfx-studio/ai/sandbox-worker.mjs` 将主体沙箱验收从 3 帧升级为 5 关键帧（实测耗时 ~26ms），新增峰值轮廓面积（`>= 220px`）、高光对比度（`lv >= 5 >= 24px`）、动画跨度（有效帧 `>= 2/5` 且帧差 `>= 40px`）与画布越界质心检测，拦截残缺或隐身输出并自动回喂重画。
- **新增**：打通前端至上游 API / CLI 子进程 / 沙箱 Worker 的全链路 `AbortSignal` 级联取消。右键文生特效弹窗（`gen-popover.js`）与多曲线画板（`sketch-shape-modal.js`）在生成中自动展示「取消」按钮；服务端 `server.mjs` 监听 `res.on("close")` 在客户端取消或刷新时立即中止上游请求与子进程（含 Windows `taskkill /T /F`）。
- **优化**：`vfx-studio/ai/generator.mjs` 快速模式思考控制扩展至多厂商模型：DeepSeek / 智谱 `GLM-4.5+` 自动下发 `thinking: { type: "disabled" }`、`Qwen3` 下发 `enable_thinking: false`、`o3/o4/gpt-5/Gemini-2.5+` 下发 `reasoning_effort: "low"`，不兼容中转站遇到 `HTTP 400` 时自动剔除字段无缝重试。

### 15:38 — 修复 DeepSeek Flash 慢响应与生成质量回退
- **修复**：`deepseek-flash` 默认启用思考链且思考 token 计入 `max_tokens`，此前未将其纳入思考模型识别且 `max_tokens` 限制过低导致频繁触发截断续写；已将 `deepseek-flash` / `deepseek-v3.2` 纳入推理模型列表，深度模式开放 `max_tokens: 32768`，快速模式自动下发 `thinking: { type: "disabled" }`（实测单次生成从 50s+ 降至 12.9s，首字节 1.4s）。
- **修复**：移除快速模式中过度压缩代码行数（65–120 行）的提示约束，避免模型偷工减料或写出错误侵蚀闭包导致主斩击层隐身；强化具象主体（巨剑、龙、爪痕、法阵等）解剖轮廓与明暗层次雕刻规范。

### 15:27 — 修复前端「一直跑沙箱」假进度显示
- **修复**：原 `gen-popover.js` 与 `sketch-shape-modal.js` 使用固定 12 秒硬切换文案的定时器，导致模型思考/生成/重试阶段被误显示为「正在沙箱实跑 3 帧验收」。
- **新增**：`POST /api/generate` 支持 `application/x-ndjson` 实时阶段事件流，前端实时展示「等待模型响应 / 思考字数 / 正在接收代码字数 / 静态安全扫描 / 沙箱验收 / 自动重试原因」，完成后在提示条展示模型与沙箱真实耗时拆分。

### 15:15 — 统一 AI 通道配置弹窗、Anthropic 兼容协议与连通性测试
- **新增**：顶部工具栏新增常驻「AI 配置」按钮（带就绪状态圆点与当前通道标签），统一收口顶部、右键文生弹窗与多曲线画板的 AI 配置入口（`vfx-studio/app/ai-config-modal.js`）。
- **新增**：完整支持 **Anthropic 兼容 Messages API**（`POST /v1/messages`、`x-api-key` + `anthropic-version`、中转站 `Authorization: Bearer` 自动兜底、SSE 流式解析、`stop_reason: max_tokens` 自动续写与 `HTTP 400` 参数自适应），并与 OpenAI 兼容配置独立持久化存储。
- **新增**：自动检测本机可用 `claude` / `codex` / `gemini` CLI 与可执行路径，支持界面内一键「重新检测」与「测试连通性」（`POST /api/ai/test`，无需先保存即可验证草稿配置并显示真实延迟与回复）。

### 14:52 — 补齐 ESM 配置与跨平台环境检测/自动适配命令行
- **修复**：新增根目录 `package.json`（声明 `"type": "module"`，零第三方依赖），修复 Windows/Linux 在 Node 20 LTS 下导入 `.js` 报 `SyntaxError: Cannot use import statement outside a module` 的问题，并消除 Node 24 启动告警。
- **新增**：`.gitattributes` 统一源码为 LF 换行、媒体资源为 `binary`，避免 Windows Git `autocrlf` 引发换行差异。
- **新增**：零依赖环境检测与自动适配命令行 `vfx-studio/sdk/cli/doctor.mjs`（支持 `npm run doctor` / `npm run setup` / `--install-cli=<name>` / `--json`），覆盖 Node 版本、ESM 声明、目录权限、资产与 Sub-Skill 完整性、`ffmpeg` 自动安装与编码器探测、AI 通道与端口检测；服务端同步复用 Windows WinGet / Scoop / Chocolatey 默认 `ffmpeg` 寻路。

### 14:32 — OpenAI 兼容 API 流式保活、截断自动续写与健壮性加固
- **修复**：解决使用 OpenAI 兼容 API 时频繁出现输出截断与 `Failed to fetch` 断连的问题。
- **改造**：`callOpenAiCompatible` 全面升级为 **SSE 流式传输（`stream: true`）+ 90s 单块空闲超时 + JSON 自动回退**；新增 `finish_reason === "length"` 最多 2 轮去重续写、`HTTP 400` 参数自动协商（`max_completion_tokens` / `max_tokens` 上限 / `temperature` / `stream`）、`401/402/403/404` 快速失败与 `408/429/5xx` 退避重试，外层生成与局部编辑循环全量接管重试容错。
- **改造**：`server.mjs` 关闭 Node 默认 5 分钟 `requestTimeout` 并为 `/api/generate` 增加 10s 心跳保活，避免浏览器与本地服务间长连接超时断开。

### 14:00 — Windows 跨平台路径、CLI 探测与 MP4 导出兼容修复
- **修复**：`vfx-studio/sdk/cli/vfx.mjs` 将 `new URL(import.meta.url).pathname` 改为 `fileURLToPath(import.meta.url)`，彻底修复 Windows 下拼出重复盘符 `C:\C:\...` 导致 `validate` / `render` 报错的问题；同步加固导出文件名非法字符过滤与 `preview` 静态路径越界校验。
- **修复**：`vfx-studio/ai/generator.mjs` 本机 CLI 探测在 Windows 下改用 `where` 并按 `.exe > .cmd > .bat > .com` 优先挑选可执行文件；`callLocalCli` 适配 Windows `.cmd` 的 `shell: true`、`windowsHide: true`、`claude --tools ""` 空参数转义、`gemini` 改走 `stdin` 防命令行截断，以及超时 `taskkill /T /F` 清理子进程树。
- **修复**：`vfx-studio/server.mjs` 修复 Windows 盘符大小写导致 `isMain` 判定失败静默退出的问题；非 macOS 系统导出 MP4 自动从 `hevc_videotoolbox` 回退至 `libx264` 高清编码并提示前端；路径越界判定统一改为 `path.relative`，原子写文件增加 Windows 占锁兜底。

---

## 2026-12-02

### 旗舰 Boss 级白模主体与元素/修饰粒子升级
- **新增**：`vfx-studio/sdk/assets/bodies/flagships.js` 新增 5 套 Boss 级白模主体（`celestial_sword_array` 太虚万剑归宗、`heavenly_thunder_dragon` 九霄雷龙降世、`dragon_flame_cleave` / `dragon_flame_cleave_pro` 赤莲龙炎破、`singularity_eclipse` 奇点蚀日）及配套程序化 DSP 音效。
- **优化**：升级元素粒子（`ice` / `thunder` / `venom` / `void` / `holy`）与动态修饰（`edge_crackle` / `shock_rings` / `cross_flare`）的视觉密度与高光层次。
